/**
 * Content Script 按需注入 + 幂等守卫 + 错误归一化
 *
 * 关键点：
 * 1. 只注入顶层 frame（frameId 0），避免每个 iframe 各起一份实例；
 * 2. 注入前先 ping，已存在则跳过（activeTab 每次点击都会走到这里）；
 * 3. 同一 tab 的并发注入请求用 in-flight Map 合并，防止连点造成重复执行；
 * 4. executeScript 失败（chrome:// / Web Store / 未授权）统一归一化为 E_RESTRICTED_PAGE。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { MSG_TYPES, ERROR_CODES } = CLT;

  /** 顺序敏感：被依赖的模块必须排在 content.js 之前 */
  const CONTENT_FILES = Object.freeze([
    'src/shared/constants.js',
    'src/shared/messages.js',
    'src/content/engine/lang.js',
    'src/content/engine/api.js',
    'src/content/engine/errors.js',
    'src/content/engine/queue.js',
    'src/content/engine/detector.js',
    'src/content/engine/engine.js',
    'src/content/cache-client.js',
    'src/content/page/dom-rules.js',
    'src/content/page/styles.js',
    'src/content/page/collector.js',
    'src/content/page/page-translator.js',
    'src/content/selection/card.js',
    'src/content/content.js'
  ]);

  const inFlight = new Map();

  async function ping(tabId) {
    try {
      const res = await chrome.tabs.sendMessage(
        tabId,
        CLT.messages.createRequest(MSG_TYPES.PING),
        { frameId: 0 }
      );
      return !!(res && res.ok);
    } catch {
      return false;
    }
  }

  async function injectFiles(tabId) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: CONTENT_FILES.slice()
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: err && err.message ? err.message : String(err) };
    }
  }

  /**
   * @returns {Promise<{ok:true, injected:boolean} | {ok:false, error:object}>}
   */
  async function ensureContentScript(tabId) {
    if (!Number.isInteger(tabId) || tabId <= 0) {
      return {
        ok: false,
        error: CLT.messages.createErrorResponse('inject', ERROR_CODES.BAD_REQUEST, '缺少合法的 tabId')
      };
    }

    if (inFlight.has(tabId)) return inFlight.get(tabId);

    const task = (async () => {
      if (await ping(tabId)) return { ok: true, injected: false };

      const injected = await injectFiles(tabId);
      if (!injected.ok) {
        return {
          ok: false,
          error: CLT.messages.createErrorResponse(
            'inject',
            ERROR_CODES.RESTRICTED_PAGE,
            CLT.ERROR_MESSAGES.E_RESTRICTED_PAGE,
            false,
            { tabId, reason: injected.detail }
          )
        };
      }

      if (await ping(tabId)) return { ok: true, injected: true };

      return {
        ok: false,
        error: CLT.messages.createErrorResponse(
          'inject',
          ERROR_CODES.INTERNAL,
          '脚本已注入但未响应，请刷新页面后重试',
          true,
          { tabId }
        )
      };
    })();

    inFlight.set(tabId, task);
    try {
      return await task;
    } finally {
      inFlight.delete(tabId);
    }
  }

  /**
   * 确保注入并转发一条请求给 CS；响应/错误都保持信封格式。
   */
  async function sendToTab(tabId, request) {
    const ready = await ensureContentScript(tabId);
    if (!ready.ok) return ready.error;

    try {
      const res = await chrome.tabs.sendMessage(tabId, request, { frameId: 0 });
      if (!res) {
        return CLT.messages.createErrorResponse(
          request.id,
          ERROR_CODES.INTERNAL,
          '内容脚本未返回响应',
          true
        );
      }
      return res;
    } catch (err) {
      const normalized = CLT.messages.normalizeError(err);
      return CLT.messages.createErrorResponse(
        request.id,
        normalized.code,
        normalized.message,
        normalized.retryable,
        normalized.detail
      );
    }
  }

  CLT.bg = CLT.bg || {};
  CLT.bg.ensureContentScript = ensureContentScript;
  CLT.bg.sendToTab = sendToTab;
  CLT.bg.pingTab = ping;
  CLT.bg.CONTENT_FILES = CONTENT_FILES;
})();
