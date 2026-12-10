/**
 * 引擎错误归一化
 *
 * 目标：把 DOMException / TypeError / 下载中断 / 队列超时等五花八门的失败，
 * 收敛成 Phase 0 定义的错误码，让 UI 只处理一种形状。
 *
 * 注意 NotAllowedError 的语义：只有「模型尚未下载且当前上下文没有用户激活」才会抛它，
 * 这是引导用户去 Options 下载的唯一可靠信号（availability() 会被隐私策略伪装，不能当门禁）。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { ERROR_CODES, ERROR_MESSAGES } = CLT;

  class EngineError extends Error {
    constructor({ code, message, retryable, detail, langLabel }) {
      super(message || CLT.formatErrorMessage(code, langLabel));
      this.name = 'EngineError';
      this.code = code;
      this.retryable = !!retryable;
      this.detail = detail === undefined ? null : detail;
    }

    toJSON() {
      return { code: this.code, message: this.message, retryable: this.retryable, detail: this.detail };
    }
  }

  function isEngineError(value) {
    return value instanceof EngineError;
  }

  /**
   * @param {string} code
   * @param {*} [detail]
   * @param {string} [message] 覆盖默认文案
   * @param {string} [langLabel] 填入 NEED_USER_GESTURE 模板 %s 的语言标签
   */
  function create(code, detail, message, langLabel) {
    const retryableCodes = new Set([
      ERROR_CODES.NEED_USER_GESTURE,
      ERROR_CODES.DOWNLOAD_FAILED,
      ERROR_CODES.TRANSLATE_FAILED,
      ERROR_CODES.BUSY,
      ERROR_CODES.CANCELLED,
      ERROR_CODES.TIMEOUT,
      ERROR_CODES.INTERNAL
    ]);
    return new EngineError({
      code,
      message: message || CLT.formatErrorMessage(code, langLabel),
      retryable: retryableCodes.has(code),
      detail,
      langLabel
    });
  }

  function rawMessage(err) {
    if (!err) return '';
    if (typeof err === 'string') return err;
    return String(err.message || err.name || err);
  }

  /**
   * @param {*} err 原生异常
   * @param {'availability'|'prepare'|'translate'|'detect'} context 用于区分「下载失败」与「翻译失败」
   * @param {string} [langLabel] 语言标签，NotAllowedError 时填进提示文案
   * @returns {EngineError}
   */
  function toEngineError(err, context, langLabel) {
    if (isEngineError(err)) return err;

    const name = err && err.name ? String(err.name) : '';
    const message = rawMessage(err);

    // Chrome 138 起 QuotaExceededError 是 DOMException 派生接口；
    // 兼容层同时识别新类与旧式 {name} 形态，避免误归到 TRANSLATE_FAILED。
    if (CLT.aiApi && CLT.aiApi.isQuotaError(err)) {
      return create(ERROR_CODES.QUOTA_EXCEEDED, { name, message });
    }

    switch (name) {
      case 'AbortError':
        return create(ERROR_CODES.CANCELLED, { name, message });
      case 'NotAllowedError':
        return create(ERROR_CODES.NEED_USER_GESTURE, { name, message }, null, langLabel);
      case 'NotSupportedError':
        return create(ERROR_CODES.UNSUPPORTED, { name, message });
      case 'QuotaExceededError':
        return create(ERROR_CODES.QUOTA_EXCEEDED, { name, message });
      case 'InvalidStateError':
        return create(ERROR_CODES.INTERNAL, { name, message }, '引擎实例已释放，请重试');
      case 'TypeError':
        return create(ERROR_CODES.BAD_REQUEST, { name, message });
      default:
        break;
    }

    if (context === 'prepare') {
      return create(ERROR_CODES.DOWNLOAD_FAILED, { name, message });
    }
    if (context === 'translate') {
      return create(ERROR_CODES.TRANSLATE_FAILED, { name, message });
    }
    return create(ERROR_CODES.INTERNAL, { name, message });
  }

  /** 把 EngineError 转成协议错误对象（用于消息响应） */
  function toResponseError(err) {
    const normalized = isEngineError(err) ? err : toEngineError(err, 'translate');
    return {
      code: normalized.code,
      message: normalized.message,
      retryable: normalized.retryable,
      detail: normalized.detail
    };
  }

  CLT.engineErrors = Object.freeze({
    EngineError,
    isEngineError,
    create,
    toEngineError,
    toResponseError
  });
})();
