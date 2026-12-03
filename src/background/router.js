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
      console.warn('[CLT] 响应通道已关闭：', err && err.message);
    }
  }

  function isValidLang(value) {
    return typeof value === 'string' && CLT.LANGUAGES.some((item) => item.code === value);
  }

  /** 把扩展页发来的页面任务转给具体标签页的 CS */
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
      // 动态内容 / 缓存 / 默认展示模式以 SW 读到的设置为准，内容脚本不碰 storage
      const settings = await CLT.bg.getSettings();
      const requestedMode = message.payload?.mode;
      forwardPayload = {
        src,
        tgt,
        dynamic: settings.dynamicContent !== false,
        cache: settings.cacheEnabled !== false,
        // Popup 传的是「当前页临时模式」；没传或非法就回落到设置里的默认模式
        mode: CLT.isRenderMode(requestedMode) ? requestedMode : settings.defaultMode || 'bilingual',
        // 已在翻译/已翻译的页面上切换模式时，允许内容脚本先恢复再按新模式重应用
        restart: message.payload?.restart === true
      };
    }

    // 只读命令先探活：页面里没有 CS 时不必为了「什么都没发生」而注入脚本
    if (message.type === MSG_TYPES.PAGE_STATE || message.type === MSG_TYPES.PAGE_RESTORE) {
      const alive = await CLT.bg.pingTab(tabId);
      if (!alive) {
        safeSend(
          sendResponse,
          CLT.messages.createSuccessResponse(message.id, {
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
          })
        );
        return;
      }
    }

    const csRequest = CLT.messages.createRequest(message.type, forwardPayload);
    const csResponse = await CLT.bg.sendToTab(tabId, csRequest);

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
        safeSend(sendResponse, CLT.messages.createSuccessResponse(message.id, result));
        return;
      }

      case MSG_TYPES.PAGE_START:
      case MSG_TYPES.PAGE_RESTORE:
      case MSG_TYPES.PAGE_STATE: {
        await forwardPageCommand(message, sender, sendResponse);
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
