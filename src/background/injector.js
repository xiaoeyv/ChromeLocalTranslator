/**
 * Content Script 按需注入 + 幂等守卫 + 错误归一化 + 多帧枚举
 *
 * 关键点：
 * 1. 默认只处理顶层 frame（frameId 0）；只有设置开启 translateIframes 时才枚举子帧。
 * 2. 注入前先 ping，已存在则跳过（activeTab 每次点击都会走到这里）。
 * 3. 同一 tab+frame 的并发注入请求用 in-flight Map 合并，防止连点造成重复执行。
 * 4. executeScript 失败（chrome:// / Web Store / 未授权 / 严格 sandbox）统一归一化为 E_RESTRICTED_PAGE。
 * 5. 帧列表用 allFrames 的轻量 func 注入获取 InjectionResult.frameId，不新增 webNavigation 权限。
 *    每帧独立 try/catch：单帧失败只记入 skipped，不阻断顶层与其他可达帧。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { MSG_TYPES, ERROR_CODES } = CLT;

  /** 顺序敏感：被依赖的模块必须排在 content.js 之前 */
  const CONTENT_FILES = Object.freeze([
    'src/shared/constants.js',
    'src/shared/i18n.js',
    'src/shared/messages.js',
    'src/content/engine/lang.js',
    'src/content/engine/api.js',
    'src/content/engine/errors.js',
    'src/content/engine/queue.js',
    'src/content/engine/scheduler.js',
    'src/content/engine/detector.js',
    'src/content/engine/engine.js',
    'src/content/cache-client.js',
    'src/content/page/dom-rules.js',
    'src/content/page/dom-writer.js',
    'src/content/page/styles.js',
    'src/content/page/collector.js',
    'src/content/page/page-translator.js',
    'src/content/selection/card.js',
    'src/content/protect/protector.js',
    'src/content/content.js'
  ]);

  const inFlight = new Map();
  const frameCache = new Map();
  const FRAME_CACHE_TTL_MS = 1500;

  function frameIdOf(options) {
    return options && Number.isInteger(options.frameId) && options.frameId >= 0 ? options.frameId : 0;
  }

  function flightKey(tabId, frameId) {
    return `${tabId}:${frameId}`;
  }

  async function ping(tabId, options) {
    const frameId = frameIdOf(options);
    try {
      const res = await chrome.tabs.sendMessage(
        tabId,
        CLT.messages.createRequest(MSG_TYPES.PING),
        { frameId }
      );
      return !!(res && res.ok);
    } catch {
      return false;
    }
  }

  async function injectFiles(tabId, options) {
    const frameId = frameIdOf(options);
    try {
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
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
  async function ensureContentScript(tabId, options) {
    const frameId = frameIdOf(options);
    if (!Number.isInteger(tabId) || tabId <= 0) {
      return {
        ok: false,
        error: CLT.messages.createErrorResponse('inject', ERROR_CODES.BAD_REQUEST, '缺少合法的 tabId')
      };
    }

    const key = flightKey(tabId, frameId);
    if (inFlight.has(key)) return inFlight.get(key);

    const task = (async () => {
      if (await ping(tabId, { frameId })) return { ok: true, injected: false };

      const injected = await injectFiles(tabId, { frameId });
      if (!injected.ok) {
        return {
          ok: false,
          error: CLT.messages.createErrorResponse(
            'inject',
            ERROR_CODES.RESTRICTED_PAGE,
            CLT.ERROR_MESSAGES.E_RESTRICTED_PAGE,
            false,
            { tabId, frameId, reason: injected.detail }
          )
        };
      }

      if (await ping(tabId, { frameId })) return { ok: true, injected: true };

      return {
        ok: false,
        error: CLT.messages.createErrorResponse(
          'inject',
          ERROR_CODES.INTERNAL,
          '脚本已注入但未响应，请刷新页面后重试',
          true,
          { tabId, frameId }
        )
      };
    })();

    inFlight.set(key, task);
    try {
      return await task;
    } finally {
      inFlight.delete(key);
    }
  }

  /**
   * 枚举当前标签页里可注入的帧。
   * 使用 executeScript 的 InjectionResult.frameId，避免申请 webNavigation 权限。
   * 任何异常都回退为「只有顶层帧」，与既有行为完全一致。
   */
  async function listFrames(tabId, forceRefresh) {
    const top = { frameId: 0, top: true, href: '' };
    if (!Number.isInteger(tabId) || tabId <= 0) return [top];

    const cached = frameCache.get(tabId);
    if (!forceRefresh && cached && Date.now() - cached.at < FRAME_CACHE_TTL_MS) {
      return cached.frames;
    }

    let frames = [top];
    try {
      const results = await chrome.scripting.executeScript({
        // allFrames 是 InjectionTarget 的字段，放在 injection 顶层会被 Chrome 判为未知属性
        target: { tabId, allFrames: true },
        func: () => {
          let top = false;
          try {
            top = window.top === window.self;
          } catch (err) {
            top = false;
          }
          return {
            href: typeof location === 'object' && location.href ? String(location.href) : '',
            top
          };
        }
      });

      const found = (results || [])
        .filter(
          (entry) =>
            entry &&
            Number.isInteger(entry.frameId) &&
            entry.frameId >= 0 &&
            entry.result &&
            typeof entry.result === 'object'
        )
        .map((entry) => ({
          frameId: entry.frameId,
          top: entry.frameId === 0 || entry.result.top === true,
          href: String(entry.result.href || '')
        }));

      if (found.length) {
        const unique = new Map(found.map((item) => [item.frameId, item]));
        if (!unique.has(0)) unique.set(0, top);
        frames = Array.from(unique.values()).sort((a, b) => a.frameId - b.frameId);
      }
    } catch (err) {
      // 受限页面 / 桩环境：保持顶层兜底，不阻断翻译主流程
      console.info('[CLT] 帧列表枚举失败，回退顶层：', err && err.message ? err.message : String(err));
    }

    frameCache.set(tabId, { at: Date.now(), frames });
    return frames;
  }

  /**
   * 确定一次页面命令要发往哪些帧。
   * readOnly=true 时只 ping、不注入（PAGE_STATE / PAGE_RESTORE / PROTECT_STATE 的既有语义）。
   */
  async function ensureFrames(tabId, enabled, options) {
    const opts = options || {};
    const top = { frameId: 0, top: true, href: '' };

    if (!enabled) {
      if (opts.readOnly) {
        const alive = await ping(tabId, { frameId: 0 });
        return { ok: true, frames: alive ? [top] : [], skipped: [] };
      }
      const ready = await ensureContentScript(tabId, { frameId: 0 });
      if (!ready.ok) return { ok: false, error: ready.error };
      return { ok: true, frames: [top], skipped: [] };
    }

    const listed = await listFrames(tabId, opts.refresh === true);
    const frames = [];
    const skipped = [];

    for (const item of listed) {
      try {
        if (opts.readOnly) {
          const alive = await ping(tabId, { frameId: item.frameId });
          if (!alive) {
            skipped.push({ ...item, reason: 'not-injected' });
            continue;
          }
          frames.push({ ...item, injected: false });
          continue;
        }

        const ready = await ensureContentScript(tabId, { frameId: item.frameId });
        if (!ready.ok) {
          skipped.push({
            ...item,
            reason: ready.error && ready.error.code ? ready.error.code : ERROR_CODES.INTERNAL,
            detail: ready.error && ready.error.detail ? ready.error.detail : null
          });
          continue;
        }
        frames.push({ ...item, injected: ready.injected });
      } catch (err) {
        skipped.push({
          ...item,
          reason: ERROR_CODES.INTERNAL,
          detail: String(err)
        });
      }
    }

    if (!frames.some((item) => item.frameId === 0)) {
      // 只读查询：没有任何帧存活时返回空列表，由路由层给出 idle / 未锁定快照
      if (opts.readOnly) return { ok: true, frames: [], skipped };

      // 写命令：顶层都不可用则沿用旧的受限页语义，不让子帧的局部成功掩盖整页失败
      const topSkip = skipped.find((item) => item.frameId === 0) || {
        frameId: 0,
        reason: ERROR_CODES.RESTRICTED_PAGE
      };
      return {
        ok: false,
        error: CLT.messages.createErrorResponse(
          'frames',
          ERROR_CODES.RESTRICTED_PAGE,
          CLT.ERROR_MESSAGES.E_RESTRICTED_PAGE,
          false,
          { tabId, frames: topSkip }
        )
      };
    }

    return { ok: true, frames, skipped };
  }

  /**
   * 确保注入并转发一条请求给指定帧的 CS；响应/错误都保持信封格式。
   */
  async function sendToTab(tabId, request, options) {
    const frameId = frameIdOf(options);
    const ready = await ensureContentScript(tabId, { frameId });
    if (!ready.ok) return ready.error;

    try {
      const res = await chrome.tabs.sendMessage(tabId, request, { frameId });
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
  CLT.bg.listFrames = listFrames;
  CLT.bg.ensureFrames = ensureFrames;
  CLT.bg.CONTENT_FILES = CONTENT_FILES;
})();
