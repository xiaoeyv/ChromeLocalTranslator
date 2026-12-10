/**
 * 消息信封 / 校验 / 发送封装（经典脚本，挂载到 CLT.messages）
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { ERROR_CODES, ERROR_MESSAGES, LIMITS, PROTOCOL_VERSION } = CLT;

  let seq = 0;

  function nextId() {
    seq += 1;
    return `req_${Date.now().toString(36)}_${seq}`;
  }

  /**
   * frameId 是可选扩展字段：顶层（0）不写入信封，保持与旧版协议逐字节兼容；
   * 只有子帧消息才带上，便于路由层按帧分发与聚合。
   */
  function withFrameId(envelope, frameId) {
    if (Number.isInteger(frameId) && frameId > 0) envelope.frameId = frameId;
    return envelope;
  }

  function createRequest(type, payload, frameId) {
    return withFrameId(
      {
        v: PROTOCOL_VERSION,
        id: nextId(),
        type,
        ts: Date.now(),
        payload: payload === undefined ? {} : payload
      },
      frameId
    );
  }

  function createSuccessResponse(id, data, frameId) {
    return withFrameId(
      { v: PROTOCOL_VERSION, id, ok: true, data: data === undefined ? {} : data },
      frameId
    );
  }

  function createErrorResponse(id, code, message, retryable, detail, frameId) {
    return withFrameId(
      {
        v: PROTOCOL_VERSION,
        id,
        ok: false,
        error: {
          code,
          message: message || CLT.formatErrorMessage(code),
          retryable: !!retryable,
          detail: detail === undefined ? null : detail
        }
      },
      frameId
    );
  }

  function frameOf(msg) {
    return Number.isInteger(msg && msg.frameId) && msg.frameId >= 0 ? msg.frameId : 0;
  }

  /** 只做信封级校验；业务字段由各 handler 自行校验 */
  function isEnvelope(msg) {
    return (
      !!msg &&
      typeof msg === 'object' &&
      msg.v === PROTOCOL_VERSION &&
      typeof msg.id === 'string' &&
      msg.id.length > 0 &&
      typeof msg.type === 'string' &&
      msg.type.length > 0
    );
  }

  function isResponse(msg) {
    return isEnvelope(msg) && typeof msg.ok === 'boolean';
  }

  function byteLength(value) {
    try {
      return new TextEncoder().encode(JSON.stringify(value)).length;
    } catch {
      return Infinity;
    }
  }

  /**
   * 请求校验：信封 + 类型白名单 + payload 体积上限。
   * 返回 { ok: true } 或 { ok: false, code, message }
   */
  function validateRequest(msg, allowedTypes) {
    if (!isEnvelope(msg)) {
      return { ok: false, code: ERROR_CODES.BAD_REQUEST, message: '消息信封不合法' };
    }
    if (Array.isArray(allowedTypes) && !allowedTypes.includes(msg.type)) {
      return { ok: false, code: ERROR_CODES.BAD_REQUEST, message: `未知的消息类型：${msg.type}` };
    }
    if (
      msg.frameId !== undefined &&
      !(Number.isInteger(msg.frameId) && msg.frameId >= 0)
    ) {
      return { ok: false, code: ERROR_CODES.BAD_REQUEST, message: 'frameId 不合法' };
    }
    if (byteLength(msg.payload) > LIMITS.MAX_PAYLOAD_BYTES) {
      return { ok: false, code: ERROR_CODES.BAD_REQUEST, message: '消息体超出大小限制' };
    }
    return { ok: true };
  }

  /** 把原生异常归一化成错误码（调试信息放 detail，不外泄给普通用户） */
  function normalizeError(err) {
    const raw = err && err.message ? String(err.message) : String(err || '');
    if (/Receiving end does not exist|Could not establish connection/i.test(raw)) {
      return {
        code: ERROR_CODES.RESTRICTED_PAGE,
        message: ERROR_MESSAGES.E_RESTRICTED_PAGE,
        retryable: false,
        detail: raw
      };
    }
    if (/Extension context invalidated/i.test(raw)) {
      return {
        code: ERROR_CODES.INTERNAL,
        message: '扩展已更新，请刷新页面后重试',
        retryable: true,
        detail: raw
      };
    }
    return {
      code: ERROR_CODES.INTERNAL,
      message: ERROR_MESSAGES.E_INTERNAL,
      retryable: true,
      detail: raw
    };
  }

  /**
   * 统一发送封装：永不 throw，固定返回 { ok, data?, error? }。
   * @param {(msg:object)=>Promise<any>} sendFn 例如 (m)=>chrome.runtime.sendMessage(m)
   */
  async function sendRequest(sendFn, type, payload, timeoutMs) {
    const request = createRequest(type, payload);
    const timeout = timeoutMs || LIMITS.REQUEST_TIMEOUT_MS;

    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        resolve({
          ok: false,
          error: {
            code: ERROR_CODES.TIMEOUT,
            message: ERROR_MESSAGES.E_TIMEOUT,
            retryable: true,
            detail: `timeout after ${timeout}ms`
          }
        });
      }, timeout);
    });

    try {
      const raw = await Promise.race([
        Promise.resolve().then(() => sendFn(request)),
        timeoutPromise
      ]);

      if (!raw) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.INTERNAL,
            message: '接收方未返回响应',
            retryable: true,
            detail: null
          }
        };
      }
      if (raw.ok === true) {
        return { ok: true, data: raw.data === undefined ? {} : raw.data };
      }
      if (raw.ok === false && raw.error && raw.error.code) {
        return { ok: false, error: raw.error };
      }
      return {
        ok: false,
        error: { code: ERROR_CODES.BAD_REQUEST, message: '响应格式不合法', retryable: false, detail: null }
      };
    } catch (err) {
      return { ok: false, error: normalizeError(err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  CLT.messages = Object.freeze({
    createRequest,
    createSuccessResponse,
    createErrorResponse,
    isEnvelope,
    isResponse,
    validateRequest,
    normalizeError,
    frameOf,
    sendRequest
  });
})();
