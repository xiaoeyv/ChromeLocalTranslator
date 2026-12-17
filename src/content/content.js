/**
 * Content Script 入口（页面隔离世界）
 *
 * 职责：
 * - 单例守卫，防止 activeTab 多次注入导致重复绑定监听器；
 * - 接收并校验 SW 转发的请求，返回统一信封响应；
 * - 提供 ping 探活（注入器据此判断是否需要注入）；
 * - 划词：浮层三态 + 复制 + 竞态处理；
 * - 整页：委托给 PageTranslator（收集 / 调度 / 插入 / 恢复 / 动态内容）。
 *
 * 注意：内容脚本的 IndexedDB / localStorage 属于**网页 origin**，
 * 因此本文件不碰缓存与设置存储，全部通过消息交给 SW。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;

  if (
    !CLT ||
    !CLT.messages ||
    !CLT.domRules ||
    !CLT.lang ||
    !CLT.aiApi ||
    !CLT.engine ||
    !CLT.detector ||
    !CLT.pageCollector ||
    !CLT.pageStyles ||
    !CLT.cacheClient ||
    !CLT.content ||
    !CLT.protector ||
    !CLT.content.SelectionCard ||
    !CLT.content.PageTranslator
  ) {
    console.error('[CLT] 依赖未就绪，取消内容脚本初始化');
    return;
  }

  if (globalThis.__CLT_INJECTED__) {
    return;
  }
  globalThis.__CLT_INJECTED__ = true;

  const { MSG_TYPES, ERROR_CODES, LIMITS } = CLT;
  const PHASE = 4;

  function applyUiLanguage(payload) {
    if (payload && CLT.I18N && typeof payload.language === 'string') {
      CLT.currentLanguage = CLT.I18N.normalize(payload.language);
    }
  }

  const card = new CLT.content.SelectionCard();
  const pageTranslator = new CLT.content.PageTranslator();

  function bodyReady() {
    if (document.body) return Promise.resolve();
    if (document.readyState === 'loading') {
      return new Promise((resolve) => {
        document.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
      });
    }
    return new Promise((resolve) => setTimeout(resolve, 50));
  }

  /**
   * 把 SW 随请求下发的限流设置应用到本页调度器。
   * 内容脚本不读 storage，限流配置与其它设置一样由 SW 在 PAGE_START / 划词请求里携带。
   */
  function applyRateLimitSettings(payload) {
    if (!payload || typeof CLT.engine.configure !== 'function') return;
    const patch = {};
    if (typeof payload.rateLimitEnabled === 'boolean') patch.rateLimitEnabled = payload.rateLimitEnabled;
    if (Number.isInteger(payload.rateLimitRefill)) patch.rateLimitRefill = payload.rateLimitRefill;
    if (Number.isInteger(payload.rateLimitCapacity)) patch.rateLimitCapacity = payload.rateLimitCapacity;
    if (Object.keys(patch).length) CLT.engine.configure(patch);
  }

  /**
   * 当前选区锚点：同时保留 Range（滚动时重新定位）与初始 rect（选区已丢失时的兜底）。
   * 注意 cloneRange——右键菜单点击后页面可能改变选区，克隆的 Range 仍能给出稳定边界。
   */
  function currentAnchor() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!range || range.collapsed) return null;
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    return {
      range: range.cloneRange(),
      rect: { left: rect.left, top: rect.top, bottom: rect.bottom }
    };
  }

  function ok(sendResponse, id, data, frameId) {
    sendResponse(CLT.messages.createSuccessResponse(id, data, frameId));
  }

  function fail(sendResponse, id, code, message, retryable, detail, frameId) {
    sendResponse(
      CLT.messages.createErrorResponse(
        id,
        code,
        message || CLT.formatErrorMessage(code),
        retryable,
        detail,
        frameId
      )
    );
  }

  /** 子帧消息回显 frameId；顶层为 0 时不写入信封，保持旧协议兼容 */
  function replyFrame(message) {
    return CLT.messages.frameOf(message);
  }

  function pairLabel(source, target) {
    const from = source === 'auto' ? '自动检测' : CLT.lang.label(source);
    return `${from} → ${CLT.lang.label(target)}`;
  }

  /** 错误码 → 卡片脚注里的短标签 */
  const ERROR_TAG = {
    [ERROR_CODES.NEED_USER_GESTURE]: '需要下载模型',
    [ERROR_CODES.PAIR_UNAVAILABLE]: '语言对不可用',
    [ERROR_CODES.UNSUPPORTED]: '环境不支持',
    [ERROR_CODES.INSECURE_CONTEXT]: '非安全上下文',
    [ERROR_CODES.QUOTA_EXCEEDED]: '文本过长',
    [ERROR_CODES.TRANSLATE_FAILED]: '翻译失败',
    [ERROR_CODES.TIMEOUT]: '超时',
    [ERROR_CODES.CANCELLED]: '已取消'
  };

  function errorTag(error) {
    const code = error && error.code ? error.code : error;
    const reason = error && error.detail ? error.detail.reason : null;
    if (code === ERROR_CODES.PAIR_UNAVAILABLE && reason === 'unreliable-source') return '源语言未定';
    return ERROR_TAG[code] || '未完成';
  }

  /**
   * 只有「去设置页能解决」的错误才给动作按钮，其余情况给按钮只会制造噪音
   * - 模型未下载 → 打开设置去下载
   * - 源语言判不出 → 打开设置手动指定源语言
   */
  function actionFor(error, missingModel) {
    const code = error && error.code;
    if (code === ERROR_CODES.NEED_USER_GESTURE && missingModel) {
      return {
        label: '一键下载模型',
        onClick: () => requestDownloadModels([missingModel])
      };
    }
    if (code === ERROR_CODES.NEED_USER_GESTURE) {
      return { label: '打开设置', onClick: requestOpenOptions };
    }
    const reason = error && error.detail ? error.detail.reason : null;
    if (code === ERROR_CODES.PAIR_UNAVAILABLE && reason === 'unreliable-source') {
      return { label: '手动指定源语言', onClick: requestOpenOptions };
    }
    return null;
  }

  function requestOpenOptions() {
    // 内容脚本拿不到 chrome.runtime.openOptionsPage，交给 SW 执行
    CLT.messages.sendRequest((message) => chrome.runtime.sendMessage(message), MSG_TYPES.UI_OPEN_OPTIONS);
  }

  /** 带上具体缺失模型打开 Options：SW 会把列表编码进 URL，Options 显示批量下载面板 */
  function requestDownloadModels(models) {
    CLT.messages.sendRequest(
      (message) => chrome.runtime.sendMessage(message),
      MSG_TYPES.UI_DOWNLOAD_MODELS,
      { models }
    );
  }

  const selectionCtx = {
    token: 0,
    controller: null,
    lastSignature: '',
    lastAt: 0,
    memo: new Map()
  };

  const MEMO_LIMIT = 8;

  /**
   * 划词兜底时限
   *
   * 引擎的翻译本身有队列超时，但「创建实例」那一步（`Translator.create`）不受队列约束，
   * 极端情况下可能长时间不 settle。这里在 UI 层再兜一层：只要 30s 后卡片还停在 loading，
   * 就强制切到错误态，用户永远不会看到"永远正在翻译"。
   */
  const SELECTION_WATCHDOG_MS = 30000;

  function armSelectionWatchdog(text, token) {
    setTimeout(() => {
      // 已被更新的请求取代，或卡片已经给出结果 → 什么都不做
      if (token !== selectionCtx.token) return;
      if (card.state !== 'loading') return;

      console.warn('[CLT] 划词超时，强制结束加载态');
      card.renderError({
        source: text,
        message: '翻译超时，请重试',
        meta: '本机推理未在 30 秒内返回',
        action: null
      });
    }, SELECTION_WATCHDOG_MS);
  }

  /** 缓存读写都走 SW；失败一律当作未命中，绝不影响翻译 */
  async function readCache(source, target, text) {
    try {
      const result = await CLT.cacheClient.getMany(source, target, [text]);
      return result.ok && result.hits ? result.hits[text] || null : null;
    } catch (err) {
      return null;
    }
  }

  function writeCache(source, target, text, translation) {
    CLT.cacheClient.putMany(source, target, [{ text, translation }]).catch(() => {});
  }

  function rememberResult(signature, payload) {
    selectionCtx.memo.set(signature, payload);
    while (selectionCtx.memo.size > MEMO_LIMIT) {
      const oldest = selectionCtx.memo.keys().next().value;
      selectionCtx.memo.delete(oldest);
    }
  }

  /**
   * 划词翻译主流程：自动源语言 → 检测 → 引擎翻译。
   * 失败不抛异常：卡片就是错误展示位（Phase 3 会补复制与更细的交互）。
   */
  async function handleSelectionTranslate(message, sendResponse) {
    applyUiLanguage(message.payload);
    applyRateLimitSettings(message.payload);
    const payloadText = typeof message.payload?.text === 'string' ? message.payload.text : '';
    const liveText = (window.getSelection() || '').toString();
    const text = (liveText || payloadText).trim().slice(0, LIMITS.MAX_TEXT_CHARS);

    if (!text) {
      fail(sendResponse, message.id, ERROR_CODES.NO_SELECTION);
      return;
    }

    const source = typeof message.payload?.src === 'string' ? message.payload.src : 'auto';
    const target =
      typeof message.payload?.tgt === 'string' ? message.payload.tgt : pageTranslator.getPair().tgt;
    const signature = `${source}>${target}|${text}`;
    const now = Date.now();

    // 同一选区在 400ms 内被重复触发（连点右键菜单 / 双击）时直接吞掉，避免浮层闪一下
    if (signature === selectionCtx.lastSignature && now - selectionCtx.lastAt < 400) {
      ok(sendResponse, message.id, { status: 'selection-deduped' });
      return;
    }
    selectionCtx.lastSignature = signature;
    selectionCtx.lastAt = now;

    // 新请求立即取代旧请求：取消未完成的翻译，防止旧结果覆盖新卡片（典型竞态）
    const token = selectionCtx.token + 1;
    selectionCtx.token = token;
    if (selectionCtx.controller) selectionCtx.controller.abort();
    const controller = new AbortController();
    selectionCtx.controller = controller;

    await bodyReady();
    card.open(currentAnchor());
    card.renderLoading({ source: text, meta: `${pairLabel(source, target)} · 本机推理` });
    armSelectionWatchdog(text, token);

    // 会话内记忆：同一选区重复划词不再走引擎（Phase 5 的 IndexedDB 缓存是跨会话版本）
    const memo = selectionCtx.memo.get(signature);
    if (memo) {
      card.renderSuccess({ ...memo, source: text });
      ok(sendResponse, message.id, { status: 'selection-memo', chars: text.length });
      return;
    }

    let resolvedSource = source;
    if (source === 'auto') {
      // 带上 target：文本本来就是目标语言时，resolveSource 直接返回目标语言、不碰检测模型
      const detection = await CLT.detector.resolveSource(text, {
        signal: controller.signal,
        target
      });
      if (token !== selectionCtx.token) {
        ok(sendResponse, message.id, { status: 'selection-superseded' });
        return;
      }
      if (!detection.ok) {
        card.renderError({
          source: text,
          message: detection.error.message,
          meta: `${pairLabel(source, target)} · ${errorTag(detection.error)}`,
          action: actionFor(detection.error, { kind: 'detector' })
        });
        ok(sendResponse, message.id, {
          status: 'selection-error',
          code: detection.error.code,
          chars: text.length
        });
        return;
      }
      resolvedSource = detection.data.lang;
    }

    if (CLT.lang.isSameLanguage(resolvedSource, target)) {
      card.renderSuccess({
        source: text,
        translation: text,
        meta: `${pairLabel(resolvedSource, target)} · 原文已是目标语言`,
        copyable: false
      });
      ok(sendResponse, message.id, { status: 'selection-same-language', chars: text.length });
      return;
    }

    // 兜底：检测置信度不足或用户把源语言写死时，中文段落仍可能被送进中文模型。
    // 这里按文字占比直接判"已是目标语言"，不调用模型、不写缓存。
    if (CLT.lang.looksLikeTarget(text, target)) {
      card.renderSuccess({
        source: text,
        translation: text,
        meta: `${pairLabel(resolvedSource, target)} · 原文已是目标语言`,
        copyable: false
      });
      ok(sendResponse, message.id, { status: 'selection-same-language', chars: text.length });
      return;
    }

    // 划词与整页共用同一份 IndexedDB 缓存：先查，命中就不必再推理
    const cachedTranslation = await readCache(resolvedSource, target, text);
    if (cachedTranslation) {
      const payload = { translation: cachedTranslation, meta: `${pairLabel(resolvedSource, target)} · 缓存命中` };
      rememberResult(signature, payload);
      card.renderSuccess({ ...payload, source: text });
      ok(sendResponse, message.id, { status: 'selection-cached', chars: text.length });
      return;
    }

    const result = await CLT.engine.translate(
      text,
      { source: resolvedSource, target },
      { signal: controller.signal, priority: 'user' }
    );

    if (token !== selectionCtx.token) {
      ok(sendResponse, message.id, { status: 'selection-superseded' });
      return;
    }

    if (result.ok) {
      const payload = {
        translation: result.data.text,
        meta: `${pairLabel(resolvedSource, target)} · 本机推理 · ${text.length} 字符`
      };
      rememberResult(signature, payload);
      card.renderSuccess({ ...payload, source: text });
      writeCache(resolvedSource, target, text, result.data.text);
      ok(sendResponse, message.id, {
        status: 'selection-translated',
        chars: text.length,
        pair: { source: resolvedSource, target }
      });
      return;
    }

    card.renderError({
      source: text,
      message: result.error.message,
      meta: `${pairLabel(resolvedSource, target)} · ${errorTag(result.error)}`,
      action: actionFor(result.error, { kind: 'pair', source: resolvedSource, target })
    });
    ok(sendResponse, message.id, {
      status: 'selection-error',
      code: result.error.code,
      chars: text.length
    });
  }

  async function handlePageStart(message, sendResponse) {
    applyUiLanguage(message.payload);
    const src = message.payload?.src;
    const tgt = message.payload?.tgt;
    const frameId = replyFrame(message);
    if (typeof src !== 'string' || typeof tgt !== 'string') {
      fail(sendResponse, message.id, ERROR_CODES.BAD_REQUEST, '缺少源语言或目标语言', false, null, frameId);
      return;
    }

    await bodyReady();
    card.close();
    applyRateLimitSettings(message.payload);

    const result = await pageTranslator.start({
      source: src,
      target: tgt,
      dynamic: message.payload?.dynamic !== false,
      cache: message.payload?.cache !== false,
      mode: message.payload?.mode,
      restart: message.payload?.restart === true,
      maxUnits: message.payload?.maxUnits,
      maxChars: message.payload?.maxChars,
      maxDynamicUnits: message.payload?.maxDynamicUnits
    });

    if (!result.ok) {
      fail(
        sendResponse,
        message.id,
        result.error.code,
        result.error.message,
        result.error.retryable,
        result.error.detail,
        frameId
      );
      return;
    }

    ok(sendResponse, message.id, { state: result.data }, frameId);
  }

  function handlePageRestore(message, sendResponse) {
    card.close();
    const restored = pageTranslator.restore();
    ok(sendResponse, message.id, { restored, state: pageTranslator.snapshot() }, replyFrame(message));
  }

  function handlePing(message, sendResponse) {
    ok(
      sendResponse,
      message.id,
      {
        alive: true,
        phase: PHASE,
        href: location.href,
        secureContext: window.isSecureContext,
        hasTranslator: CLT.aiApi.translatorSupported(),
        hasLanguageDetector: CLT.aiApi.detectorSupported()
      },
      replyFrame(message)
    );
  }

  function handleProtectSet(message, sendResponse) {
    const enabled = CLT.protector.set(message.payload?.enabled === true);
    ok(sendResponse, message.id, enabled, replyFrame(message));
  }

  function handleProtectState(message, sendResponse) {
    ok(sendResponse, message.id, CLT.protector.state(), replyFrame(message));
  }

  function handleMessage(message, sender, sendResponse) {
    if (!sender || sender.id !== chrome.runtime.id) {
      return false;
    }

    const validation = CLT.messages.validateRequest(message, Object.values(MSG_TYPES));
    if (!validation.ok) {
      fail(sendResponse, message.id || 'unknown', validation.code, validation.message);
      return false;
    }

    try {
      switch (message.type) {
        case MSG_TYPES.PING:
          handlePing(message, sendResponse);
          return false;

        case MSG_TYPES.SELECTION_TRANSLATE:
          handleSelectionTranslate(message, sendResponse).catch((err) => {
            fail(sendResponse, message.id, ERROR_CODES.INTERNAL, null, true, String(err));
          });
          return true;

        case MSG_TYPES.PAGE_START:
          handlePageStart(message, sendResponse).catch((err) => {
            fail(sendResponse, message.id, ERROR_CODES.INTERNAL, null, true, String(err));
          });
          return true;

        case MSG_TYPES.PAGE_RESTORE:
          handlePageRestore(message, sendResponse);
          return false;

        case MSG_TYPES.PAGE_STATE:
          ok(sendResponse, message.id, { state: pageTranslator.snapshot() }, replyFrame(message));
          return false;

        case MSG_TYPES.PROTECT_SET:
          handleProtectSet(message, sendResponse);
          return false;

        case MSG_TYPES.PROTECT_STATE:
          handleProtectState(message, sendResponse);
          return false;

        default:
          fail(sendResponse, message.id, ERROR_CODES.BAD_REQUEST, `内容脚本不支持的消息：${message.type}`);
          return false;
      }
    } catch (err) {
      fail(sendResponse, message.id, ERROR_CODES.INTERNAL, null, true, String(err));
      return false;
    }
  }

  chrome.runtime.onMessage.addListener(handleMessage);

  // 页面卸载时释放底层模型实例（pagehide 比 unload 更可靠，且兼容 bfcache 语义）
  window.addEventListener(
    'pagehide',
    () => {
      if (selectionCtx.controller) selectionCtx.controller.abort();
      card.destroy();
      pageTranslator.cancel();
      CLT.engine.dispose().catch(() => {});
      CLT.detector.dispose().catch(() => {});
    },
    { once: true }
  );

  console.info(
    `[CLT] Content Script 已就绪（Phase ${PHASE}）· Translator=${CLT.aiApi.translatorSupported()} · Detector=${CLT.aiApi.detectorSupported()}`
  );
})();
