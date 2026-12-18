/**
 * 消息路由（SW 侧唯一入口）
 *
 * 安全模型：
 * - 只有本扩展的上下文能到达 chrome.runtime.onMessage（未注册 onMessageExternal）；
 * - 以 sender.url 前缀区分「扩展页面」与「内容脚本」；
 * - 改动设置、驱动页面任务属于特权操作，只允许扩展页面发起。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { MSG_TYPES, ERROR_CODES } = CLT;

  const EXTENSION_PREFIX = chrome.runtime.getURL('');

  function isExtensionPage(sender) {
    return typeof sender?.url === 'string' && sender.url.startsWith(EXTENSION_PREFIX);
  }

  function safeSend(sendResponse, response) {
    try {
      sendResponse(response);
    } catch (err) {
      // Popup/Options 关闭或页面跳转时响应通道会自然关闭，不是扩展故障。
      console.info('[CLT] 响应通道已关闭：', err && err.message);
    }
  }

  function isValidLang(value) {
    return typeof value === 'string' && CLT.LANGUAGES.some((item) => item.code === value);
  }

  /**
   * 读取当前页声明语言：Popup 用它替代「自动检测」展示，并提前判断支持情况。
   * 只在扩展页里调用；失败/受限页面返回空结果，不影响翻译按钮。
   */
  async function readPageLang(message, sender, sendResponse) {
    if (!isExtensionPage(sender)) {
      safeSend(
        sendResponse,
        CLT.messages.createErrorResponse(message.id, ERROR_CODES.BAD_REQUEST, '该操作仅允许扩展页面发起')
      );
      return;
    }

    const tabId = Number(message.payload?.tabId);
    if (!Number.isInteger(tabId) || tabId <= 0) {
      safeSend(
        sendResponse,
        CLT.messages.createErrorResponse(message.id, ERROR_CODES.BAD_REQUEST, '缺少合法的 tabId')
      );
      return;
    }

    const empty = { raw: '', code: null, label: '', extensionSupported: false, apiSupported: false };
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const root = document.documentElement || document.body;
          const body = document.body;
          return (
            (root && (root.getAttribute('lang') || root.lang)) ||
            (body && (body.getAttribute('lang') || body.lang)) ||
            ''
          );
        }
      });
      const raw = String((results && results[0] && results[0].result) || '').trim();
      if (!raw) {
        safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, empty));
        return;
      }

      const api = CLT.lang.toApiCode(raw);
      const code = api ? CLT.lang.toUiCode(api) : null;
      safeSend(
        sendResponse,
        CLT.messages.createSuccessResponse(message.id, {
          raw,
          code,
          label: code ? CLT.getLanguage(code).label : '',
          extensionSupported: !!code && CLT.LANGUAGES.some((item) => item.code === code),
          apiSupported: !!api
        })
      );
    } catch (err) {
      // 受限页面/无权限时静默降级为「自动检测」，不阻塞 Popup
      safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, empty));
    }
  }

  const READ_ONLY_PAGE_TYPES = new Set([
    MSG_TYPES.PAGE_STATE,
    MSG_TYPES.PAGE_RESTORE,
    MSG_TYPES.PROTECT_STATE
  ]);

  function idleSnapshot() {
    return {
      injected: false,
      restored: 0,
      state: {
        status: 'idle',
        pair: { src: 'auto', tgt: 'zh-Hans' },
        progress: { done: 0, total: 0, chars: 0 },
        stats: null,
        error: null,
        phase: 2
      }
    };
  }

  /** 单帧响应归一化为可聚合条目；局部失败不会污染其他帧 */
  function frameResult(frameId, csResponse) {
    if (csResponse && csResponse.ok === true) {
      return { frameId, ok: true, data: csResponse.data };
    }
    const error = csResponse && csResponse.error
      ? csResponse.error
      : { code: ERROR_CODES.INTERNAL, message: '内容脚本响应异常', retryable: true };
    return {
      frameId,
      ok: false,
      error: { code: error.code, message: error.message, retryable: !!error.retryable }
    };
  }

  /** 单帧路径保持与旧版逐字节一致，所有既有调用方与测试都不需要改 */
  function legacyResponse(message, sendResponse, csResponse) {
    if (csResponse && csResponse.ok === true) {
      safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, csResponse.data));
    } else if (csResponse && csResponse.ok === false) {
      safeSend(sendResponse, { ...csResponse, id: message.id });
    } else {
      safeSend(
        sendResponse,
        CLT.messages.createErrorResponse(message.id, ERROR_CODES.INTERNAL, '内容脚本响应异常')
      );
    }
  }

  /** 把扩展页发来的页面任务转给具体标签页（可选：所有可达 frame）的 CS */
  async function forwardPageCommand(message, sender, sendResponse) {
    if (!isExtensionPage(sender)) {
      safeSend(
        sendResponse,
        CLT.messages.createErrorResponse(message.id, ERROR_CODES.BAD_REQUEST, '该操作仅允许扩展页面发起')
      );
      return;
    }

    const tabId = Number(message.payload?.tabId);
    if (!Number.isInteger(tabId) || tabId <= 0) {
      safeSend(
        sendResponse,
        CLT.messages.createErrorResponse(message.id, ERROR_CODES.BAD_REQUEST, '缺少合法的 tabId')
      );
      return;
    }

    // 设置对所有页面命令都要读：多帧开关本身来自设置，且内容与模式也以 SW 为准
    const settings = await CLT.bg.getSettings();
    const useIframes = settings.translateIframes === true;

    let forwardPayload = {};
    if (message.type === MSG_TYPES.PAGE_START) {
      const src = message.payload?.src;
      const tgt = message.payload?.tgt;
      if (!(src === 'auto' || isValidLang(src))) {
        safeSend(
          sendResponse,
          CLT.messages.createErrorResponse(message.id, ERROR_CODES.BAD_REQUEST, '非法源语言')
        );
        return;
      }
      if (!isValidLang(tgt)) {
        safeSend(
          sendResponse,
          CLT.messages.createErrorResponse(message.id, ERROR_CODES.BAD_REQUEST, '非法目标语言')
        );
        return;
      }
      const requestedMode = message.payload?.mode;
      const budgetUnits = CLT.LIMITS.PAGE_BUDGET_UNIT_OPTIONS.includes(settings.pageBudgetUnits)
        ? settings.pageBudgetUnits
        : CLT.DEFAULT_SETTINGS.pageBudgetUnits;
      forwardPayload = {
        src,
        tgt,
        language: settings.language,
        dynamic: settings.dynamicContent !== false,
        cache: settings.cacheEnabled !== false,
        mode: CLT.isRenderMode(requestedMode)
          ? requestedMode
          : settings.defaultMode || CLT.DEFAULT_SETTINGS.defaultMode,
        restart: message.payload?.restart === true,
        maxUnits: budgetUnits,
        maxChars: budgetUnits * CLT.LIMITS.PAGE_CHARS_PER_BUDGET_UNIT,
        maxDynamicUnits: budgetUnits,
        rateLimitEnabled: settings.rateLimitEnabled !== false,
        rateLimitRefill: Number.isInteger(settings.rateLimitRefill)
          ? settings.rateLimitRefill
          : CLT.DEFAULT_SETTINGS.rateLimitRefill,
        rateLimitCapacity: Number.isInteger(settings.rateLimitCapacity)
          ? settings.rateLimitCapacity
          : CLT.DEFAULT_SETTINGS.rateLimitCapacity
      };
    } else if (message.type === MSG_TYPES.PROTECT_SET) {
      // 严格布尔：undefined 一律视为关闭，避免误开保护
      forwardPayload = { enabled: message.payload?.enabled === true };
    }

    // 只读命令先探活：页面里没有 CS 时不必为了「什么都没发生」而注入脚本
    const readOnly = READ_ONLY_PAGE_TYPES.has(message.type);
    const availability = await CLT.bg.ensureFrames(tabId, useIframes, {
      readOnly,
      refresh: message.type === MSG_TYPES.PAGE_START
    });

    if (!availability.ok) {
      safeSend(
        sendResponse,
        { ...availability.error, id: message.id }
      );
      return;
    }

    if (availability.frames.length === 0) {
      if (message.type === MSG_TYPES.PROTECT_STATE) {
        safeSend(
          sendResponse,
          CLT.messages.createSuccessResponse(message.id, {
            enabled: false,
            injected: false,
            frames: []
          })
        );
        return;
      }
      safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, idleSnapshot()));
      return;
    }

    /**
     * 跨帧配额口径：顶层预算按「本轮可达帧数」等分，向下取整且每帧至少 1。
     * 这是路由层的硬停止策略——各帧 CS 仍只收集自己的 document，不跨 contentDocument。
     * 单帧或开关关闭时使用完整预算。
     */
    if (
      message.type === MSG_TYPES.PAGE_START &&
      useIframes &&
      availability.frames.length > 1
    ) {
      const count = availability.frames.length;
      forwardPayload.maxUnits = Math.max(1, Math.floor(forwardPayload.maxUnits / count));
      forwardPayload.maxChars = Math.max(1, Math.floor(forwardPayload.maxChars / count));
      forwardPayload.maxDynamicUnits = Math.max(
        1,
        Math.floor(forwardPayload.maxDynamicUnits / count)
      );
    }

    const results = [];
    for (const frame of availability.frames) {
      try {
        const csRequest = CLT.messages.createRequest(message.type, forwardPayload, frame.frameId);
        const csResponse = await CLT.bg.sendToTab(tabId, csRequest, { frameId: frame.frameId });
        results.push({ frameId: frame.frameId, response: csResponse });
      } catch (err) {
        results.push({
          frameId: frame.frameId,
          response: CLT.messages.createErrorResponse(
            message.id,
            ERROR_CODES.INTERNAL,
            null,
            true,
            String(err)
          )
        });
      }
    }

    if (
      !useIframes ||
      (results.length === 1 && results[0].frameId === 0 && availability.skipped.length === 0)
    ) {
      legacyResponse(message, sendResponse, results[0].response);
      return;
    }

    const frames = results.map((item) => frameResult(item.frameId, item.response));
    for (const skipped of availability.skipped) {
      frames.push({
        frameId: skipped.frameId,
        ok: false,
        skipped: true,
        reason: skipped.reason,
        href: skipped.href
      });
    }
    frames.sort((a, b) => a.frameId - b.frameId);

    const succeeded = results.filter((item) => item.response && item.response.ok === true);
    const top = results.find((item) => item.frameId === 0);
    const principal =
      top && top.response && top.response.ok === true
        ? top.response.data
        : succeeded.length
          ? succeeded[0].response.data
          : null;

    if (!succeeded.length) {
      const first = top && top.response ? top.response : results[0] && results[0].response;
      safeSend(sendResponse, {
        ...(first ||
          CLT.messages.createErrorResponse(message.id, ERROR_CODES.INTERNAL, '内容脚本响应异常')),
        id: message.id,
        data: { ...((first && first.data) || {}), frames }
      });
      return;
    }

    // 多帧时每帧各自收集缺失模型；Popup 只看聚合后的 state，必须在这里合并去重。
    const missingModels = [];
    const seenMissing = new Set();
    for (const item of results) {
      const state = item.response && item.response.data && item.response.data.state;
      if (!state || !Array.isArray(state.missingModels)) continue;
      for (const model of state.missingModels) {
        const key = CLT.missingModelKey(model);
        if (!key || seenMissing.has(key)) continue;
        seenMissing.add(key);
        missingModels.push(model);
      }
    }

    let data;
    switch (message.type) {
      case MSG_TYPES.PAGE_START:
      case MSG_TYPES.PAGE_STATE:
        data = {
          state: principal && principal.state
            ? { ...principal.state, missingModels }
            : null,
          injected: true,
          frames
        };
        break;

      case MSG_TYPES.PAGE_RESTORE:
        data = {
          restored: succeeded.reduce(
            (sum, item) =>
              sum + (Number(item.response.data && item.response.data.restored) || 0),
            0
          ),
          state: principal && principal.state ? principal.state : null,
          injected: true,
          frames
        };
        break;

      case MSG_TYPES.PROTECT_SET:
      case MSG_TYPES.PROTECT_STATE:
        data = {
          enabled: succeeded.every(
            (item) => item.response.data && item.response.data.enabled === true
          ),
          injected: true,
          partial: frames.some((item) => !item.ok || item.skipped),
          frames
        };
        break;

      default:
        data = { frames };
    }

    safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, data));
  }

  async function dispatch(message, sender, sendResponse) {
    switch (message.type) {
      case MSG_TYPES.SETTINGS_GET: {
        const settings = await CLT.bg.getSettings();
        safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, settings));
        return;
      }

      case MSG_TYPES.SETTINGS_SET: {
        if (!isExtensionPage(sender)) {
          safeSend(
            sendResponse,
            CLT.messages.createErrorResponse(message.id, ERROR_CODES.BAD_REQUEST, '该操作仅允许扩展页面发起')
          );
          return;
        }
        const result = await CLT.bg.updateSettings(message.payload);
        if (result && result.settings && CLT.bg.refreshContextMenus) CLT.bg.refreshContextMenus();
        safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, result));
        return;
      }

      case MSG_TYPES.PAGE_START:
      case MSG_TYPES.PAGE_RESTORE:
      case MSG_TYPES.PAGE_STATE:
      case MSG_TYPES.PROTECT_SET:
      case MSG_TYPES.PROTECT_STATE: {
        await forwardPageCommand(message, sender, sendResponse);
        return;
      }

      case MSG_TYPES.PAGE_LANG: {
        await readPageLang(message, sender, sendResponse);
        return;
      }

      case MSG_TYPES.CACHE_GET: {
        const settings = await CLT.bg.getSettings();
        if (settings.cacheEnabled === false) {
          safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, { hits: {}, checked: 0, disabled: true }));
          return;
        }
        const data = await CLT.bg.cache.getMany(message.payload || {});
        safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, data));
        return;
      }

      case MSG_TYPES.CACHE_PUT: {
        const settings = await CLT.bg.getSettings();
        if (settings.cacheEnabled === false) {
          safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, { stored: 0, disabled: true }));
          return;
        }
        CLT.bg.cache.configure({ maxEntries: settings.cacheMaxEntries });
        const data = await CLT.bg.cache.putMany(message.payload || {});
        safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, data));
        return;
      }

      case MSG_TYPES.CACHE_STATS: {
        const settings = await CLT.bg.getSettings();
        CLT.bg.cache.configure({ maxEntries: settings.cacheMaxEntries });
        const data = await CLT.bg.cache.stats();
        safeSend(
          sendResponse,
          CLT.messages.createSuccessResponse(message.id, { ...data, enabled: settings.cacheEnabled !== false })
        );
        return;
      }

      case MSG_TYPES.CACHE_CLEAR: {
        const data = await CLT.bg.cache.clear();
        safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, data));
        return;
      }

      case MSG_TYPES.LOG: {
        // 仅本地控制台输出，不做任何持久化 / 上报
        console.debug('[CLT:log]', message.payload);
        safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, { accepted: true }));
        return;
      }

      case MSG_TYPES.UI_OPEN_OPTIONS: {
        // 内容脚本没有 openOptionsPage，必须由 SW 代劳；此动作无副作用，允许任意本扩展上下文
        await chrome.runtime.openOptionsPage();
        safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, { opened: true }));
        return;
      }

      case MSG_TYPES.UI_DOWNLOAD_MODELS: {
        // 只把白名单内的模型编码进 URL，避免任意字符串进入 options.html 查询参数。
        const encoded = CLT.encodeMissingModels(message.payload?.models);
        if (!encoded) {
          safeSend(
            sendResponse,
            CLT.messages.createErrorResponse(message.id, ERROR_CODES.BAD_REQUEST, '缺少合法的缺失模型')
          );
          return;
        }
        const url = `${chrome.runtime.getURL('src/ui/options/options.html')}?download=${encodeURIComponent(encoded)}`;
        try {
          // tabs.create 不需要 "tabs" 权限；回调形式用于捕获 chrome.runtime.lastError。
          await new Promise((resolve, reject) => {
            chrome.tabs.create({ url }, (tab) => {
              const lastError = chrome.runtime && chrome.runtime.lastError;
              if (lastError) reject(new Error(lastError.message));
              else resolve(tab);
            });
          });
          safeSend(
            sendResponse,
            CLT.messages.createSuccessResponse(message.id, {
              opened: true,
              count: CLT.decodeMissingModels(encoded).length
            })
          );
        } catch (err) {
          safeSend(
            sendResponse,
            CLT.messages.createErrorResponse(
              message.id,
              ERROR_CODES.INTERNAL,
              '打开设置页失败，请手动打开「偏好设置与模型管理」',
              true,
              String((err && err.message) || err)
            )
          );
        }
        return;
      }

      default: {
        safeSend(
          sendResponse,
          CLT.messages.createErrorResponse(
            message.id,
            ERROR_CODES.BAD_REQUEST,
            `未知的消息类型：${message.type}`
          )
        );
      }
    }
  }

  function handleMessage(message, sender, sendResponse) {
    const validation = CLT.messages.validateRequest(message);
    if (!validation.ok) {
      safeSend(
        sendResponse,
        CLT.messages.createErrorResponse(
          message && typeof message.id === 'string' ? message.id : 'unknown',
          validation.code,
          validation.message
        )
      );
      return false;
    }

    // 非本扩展来源直接拒绝（防御性：正常情况下到不了这里）
    if (sender?.id !== chrome.runtime.id) {
      safeSend(
        sendResponse,
        CLT.messages.createErrorResponse(message.id, ERROR_CODES.BAD_REQUEST, '未授权的发送方')
      );
      return false;
    }

    Promise.resolve(dispatch(message, sender, sendResponse)).catch((err) => {
      const normalized = CLT.messages.normalizeError(err);
      safeSend(
        sendResponse,
        CLT.messages.createErrorResponse(
          message.id,
          normalized.code,
          normalized.message,
          normalized.retryable,
          normalized.detail
        )
      );
    });

    return true;
  }

  CLT.bg = CLT.bg || {};
  CLT.bg.handleMessage = handleMessage;
})();
