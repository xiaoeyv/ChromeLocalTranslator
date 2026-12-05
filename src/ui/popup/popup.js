/**
 * Popup 控制面板
 *
 * 通信路径：Popup -> SW -> Content Script（Popup 不直接注入、不直接操作页面）
 * 进度：整页翻译在 CS 里跑，Popup 用 PAGE_STATE 轮询取快照。
 *   不用 Port 的原因：Popup 失焦即销毁，长连接反而要处理重建；
 *   轮询 500ms 对一次性面板足够，且天然幂等。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  if (!CLT || !CLT.messages) {
    console.error('[CLT] 共享协议未加载，Popup 无法初始化');
    return;
  }

  const { MSG_TYPES, ERROR_CODES } = CLT;
  const $ = (id) => document.getElementById(id);

  const ui = {
    badge: $('engine-badge'),
    hint: $('engine-hint'),
    source: $('source-lang'),
    target: $('target-lang'),
    translate: $('btn-translate'),
    restore: $('btn-restore'),
    status: $('status'),
    version: $('version'),
    optionsLink: $('open-options'),
    optionsBtn: $('btn-options'),
    modeButtons: Array.from(document.querySelectorAll('.mode-btn'))
  };

  const ctx = {
    tabId: null,
    pageOk: false,
    settings: { ...CLT.DEFAULT_SETTINGS },
    busy: false,
    state: null,
    polling: null,
    /** 当前页临时模式：默认跟随设置，切换只作用于本页，不写回 storage */
    mode: CLT.DEFAULT_SETTINGS.defaultMode
  };

  const send = (type, payload) =>
    CLT.messages.sendRequest((message) => chrome.runtime.sendMessage(message), type, payload);

  /* ---------- 基础渲染 ---------- */

  function setBadge(text, tone) {
    ui.badge.textContent = text;
    if (tone) {
      ui.badge.dataset.tone = tone;
    } else {
      delete ui.badge.dataset.tone;
    }
  }

  function setStatus(text, tone) {
    ui.status.textContent = text || '';
    if (tone === 'danger') {
      ui.status.dataset.tone = 'danger';
    } else {
      delete ui.status.dataset.tone;
    }
  }

  function renderButtons() {
    const state = ctx.state;
    const running = !!(state && state.status === 'running');

    ui.translate.disabled = ctx.busy || running || !ctx.pageOk;
    ui.translate.textContent = ctx.busy
      ? '准备中…'
      : running
        ? `翻译中 ${state.progress.done}/${state.progress.total}`
        : '翻译当前页面';

    ui.restore.disabled = !state || state.status === 'idle';
  }

  /**
   * 统计摘要
   * 必须同时显示「已处理 / 总数」与「缓存命中」：
   * 只报"已翻译 N 段"时，一次全命中缓存的重译会显示成"已翻译 0 段"，看起来像没跑。
   */
  function summarizeStats(state) {
    const stats = state.stats || {};
    const progress = state.progress || { done: 0, total: 0 };
    const parts = [`已处理 ${progress.done}/${progress.total} 段`];

    parts.push(`推理 ${stats.translated || 0} 段`);
    if (stats.inplace) parts.push(`原地替换 ${stats.inplace} 处`);
    if (stats.cacheHits) parts.push(`缓存 ${stats.cacheHits} 段`);
    if (stats.placeholder) parts.push(`输入框提示 ${stats.placeholder} 处`);
    if (stats.unitDetected) parts.push(`逐段识别 ${stats.unitDetected} 段`);
    if (stats.unitDetectFallback) parts.push(`识别回退 ${stats.unitDetectFallback} 段`);
    if (stats.skippedSameLanguage) parts.push(`已是目标语言 ${stats.skippedSameLanguage} 段`);
    if (stats.skipped) parts.push(`跳过 ${stats.skipped} 段`);
    if (stats.failed) parts.push(`失败 ${stats.failed} 段`);
    if (stats.batchFailures) parts.push(`批次失败 ${stats.batchFailures}`);
    if (stats.applySkipped) parts.push(`未落地 ${stats.applySkipped} 段`);

    return parts.join(' · ');
  }

  function describeState(state) {
    if (!state) return '';
    switch (state.status) {
      case 'running':
        return `正在翻译 ${state.progress.done}/${state.progress.total} 段（${state.progress.chars} 字符）`;
      case 'done': {
        if (state.note === 'no-units') return '没有找到可翻译的段落（可能整页都是代码或被规则跳过）';
        if (state.note === 'same-language') return '页面内容都已是目标语言，无需翻译';
        if (state.note === 'all-skipped') return `没有内容被翻译：全部段落被判为目标语言或不可翻译 · ${summarizeStats(state)}`;
        if (state.note === 'all-failed') return `所有段落都翻译失败，请查看 Console 的 [CLT:DIAG] · ${summarizeStats(state)}`;
        if (state.note === 'no-apply') return `译文已生成但未写入页面（节点被框架替换）· ${summarizeStats(state)}`;
        if (state.note === 'batch-failed') return `部分批次失败，其余段落仍已处理 · ${summarizeStats(state)}`;
        return `${summarizeStats(state)} · ${(state.stats.elapsedMs / 1000).toFixed(1)}s`;
      }
      case 'paused':
        return `已达到页面预算：${summarizeStats(state)}，其余内容未处理`;
      case 'error':
        return state.error ? state.error.message : '翻译失败';
      default:
        return '';
    }
  }

  function renderMode() {
    for (const button of ui.modeButtons) {
      const active = button.dataset.mode === ctx.mode;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  /**
   * 切换当前页的展示模式
   * 只影响本页：不写 storage，也不改 Options 里的默认值。
   * 页面已翻译/正在翻译时，用 restart 让内容脚本先恢复再按新模式重应用（缓存命中，通常很快）。
   */
  async function setMode(mode) {
    if (!CLT.isRenderMode(mode) || mode === ctx.mode) return;

    const previous = ctx.mode;
    ctx.mode = mode;
    renderMode();

    const state = ctx.state;
    if (!state || state.status === 'idle') {
      setStatus(`展示模式：${CLT.RENDER_MODE_LABELS[mode]}（下次翻译生效）`);
      return;
    }

    if (!ctx.tabId || ctx.busy) {
      ctx.mode = previous;
      renderMode();
      setStatus('正在准备中，请稍后再切换模式', 'danger');
      return;
    }

    ctx.busy = true;
    renderButtons();
    setStatus(`正在切换为「${CLT.RENDER_MODE_LABELS[mode]}」…`);

    const res = await send(MSG_TYPES.PAGE_START, {
      tabId: ctx.tabId,
      src: ctx.settings.sourceLang,
      tgt: ctx.settings.targetLang,
      mode,
      restart: true
    });

    ctx.busy = false;

    if (!res.ok) {
      // 失败则回退 UI，避免"显示的"和"页面实际的"不一致
      ctx.mode = previous;
      renderMode();
      renderButtons();
      setStatus(res.error.message, 'danger');
      return;
    }

    applyState(res.data.state);
    if (res.data.state && res.data.state.status === 'running') startPolling();
  }

  function applyState(state) {
    ctx.state = state || null;

    // 页面实际使用的模式优先：重开 Popup 时控件要和页面一致
    if (state && CLT.isRenderMode(state.mode) && state.mode !== ctx.mode) {
      ctx.mode = state.mode;
      renderMode();
    }

    renderButtons();
    const text = describeState(state);
    if (text) setStatus(text, state && state.status === 'error' ? 'danger' : undefined);
  }

  function stopPolling() {
    if (ctx.polling) {
      clearInterval(ctx.polling);
      ctx.polling = null;
    }
  }

  function startPolling() {
    stopPolling();
    ctx.polling = setInterval(async () => {
      if (!ctx.tabId) {
        stopPolling();
        return;
      }
      const res = await send(MSG_TYPES.PAGE_STATE, { tabId: ctx.tabId });
      if (!res.ok) {
        stopPolling();
        return;
      }
      const state = res.data.state;
      applyState(state);
      if (!state || state.status !== 'running') stopPolling();
    }, 500);
  }

  /* ---------- 页面环境 ---------- */

  function describePage(url) {
    if (!url) {
      return { ok: true, text: '无法读取页面地址，仍可尝试注入', warn: true };
    }
    if (/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) {
      return { ok: false, text: 'Chrome 应用商店禁止扩展注入脚本' };
    }
    if (/^https?:\/\//i.test(url)) {
      const host = url.replace(/^https?:\/\//i, '').split('/')[0];
      const insecure = /^http:\/\//i.test(url);
      return {
        ok: true,
        text: insecure ? `${host}（http 页面，本地引擎不可用）` : host,
        warn: insecure
      };
    }
    if (/^file:\/\//i.test(url)) {
      return { ok: true, text: '本地文件（需开启「允许访问文件网址」）', warn: true };
    }
    return { ok: false, text: '系统页面或扩展页面不支持翻译' };
  }

  function probeEnvironment() {
    const hasTranslator = 'Translator' in self;
    const hasDetector = 'LanguageDetector' in self;

    if (hasTranslator && hasDetector) {
      setBadge('API 可用', 'ok');
      ui.hint.textContent = '本地引擎已就绪。语言模型按语言对下载，状态与下载入口在设置页。';
      return;
    }
    if (hasTranslator || hasDetector) {
      setBadge('部分可用', 'warn');
      ui.hint.textContent = `Translator：${hasTranslator ? '可用' : '不可用'}；LanguageDetector：${
        hasDetector ? '可用' : '不可用'
      }。`;
      return;
    }
    setBadge('环境不支持', 'danger');
    ui.hint.textContent = '未检测到内置 AI API。需要 Chrome 128+ 桌面版，且仅在安全上下文可用。';
  }

  async function loadSettings() {
    const res = await send(MSG_TYPES.SETTINGS_GET);
    if (res.ok) {
      ctx.settings = { ...CLT.DEFAULT_SETTINGS, ...res.data };
    }
    ui.source.textContent =
      ctx.settings.sourceLang === 'auto' ? '自动检测' : CLT.getLanguage(ctx.settings.sourceLang).label;
    ui.target.textContent = CLT.getLanguage(ctx.settings.targetLang).label;

    // 临时模式默认跟随设置；若页面已经翻译过，后面的 syncPageState 会用页面实际模式覆盖
    if (CLT.isRenderMode(ctx.settings.defaultMode)) {
      ctx.mode = ctx.settings.defaultMode;
    }
    renderMode();
  }

  async function loadActiveTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !Number.isInteger(tab.id)) {
        ctx.pageOk = false;
        renderButtons();
        setStatus('未找到当前标签页', 'danger');
        return;
      }
      ctx.tabId = tab.id;
      const support = describePage(tab.url);
      ctx.pageOk = support.ok;
      renderButtons();
      if (support.ok) {
        setStatus(`${support.text} · 可翻译`);
      } else {
        setStatus(support.text, 'danger');
      }
    } catch (err) {
      ctx.pageOk = false;
      renderButtons();
      setStatus('读取当前标签页失败', 'danger');
      console.warn('[CLT] tabs.query 失败：', err);
    }
  }

  async function syncPageState() {
    if (!ctx.tabId || !ctx.pageOk) return;
    const res = await send(MSG_TYPES.PAGE_STATE, { tabId: ctx.tabId });
    if (!res.ok) return;
    const state = res.data.state;
    if (state && state.status !== 'idle') {
      applyState(state);
      if (state.status === 'running') startPolling();
    }
  }

  /* ---------- 动作 ---------- */

  async function onTranslate() {
    if (!ctx.tabId || ctx.busy) return;

    ctx.busy = true;
    renderButtons();
    setStatus('正在收集可翻译段落…');

    const res = await send(MSG_TYPES.PAGE_START, {
      tabId: ctx.tabId,
      src: ctx.settings.sourceLang,
      tgt: ctx.settings.targetLang,
      mode: ctx.mode
    });

    ctx.busy = false;

    if (!res.ok) {
      renderButtons();
      const suffix = res.error.code === ERROR_CODES.RESTRICTED_PAGE ? '（请换一个普通网页后重试）' : '';
      setStatus(`${res.error.message}${suffix}`, 'danger');
      return;
    }

    applyState(res.data.state);
    if (res.data.state && res.data.state.status === 'running') startPolling();
  }

  async function onRestore() {
    if (!ctx.tabId) return;
    stopPolling();

    const res = await send(MSG_TYPES.PAGE_RESTORE, { tabId: ctx.tabId });
    if (!res.ok) {
      setStatus(res.error.message, 'danger');
      return;
    }

    applyState(res.data.state);
    setStatus(`已恢复原文（清理 ${res.data.restored} 处译文）`);
  }

  function openOptions(event) {
    if (event) event.preventDefault();
    chrome.runtime.openOptionsPage();
  }

  /* ---------- 启动 ---------- */

  async function init() {
    ui.version.textContent = `v${chrome.runtime.getManifest().version}`;

    ui.translate.addEventListener('click', () => {
      onTranslate();
    });
    ui.restore.addEventListener('click', () => {
      onRestore();
    });
    ui.optionsLink.addEventListener('click', openOptions);
    ui.optionsBtn.addEventListener('click', openOptions);
    for (const button of ui.modeButtons) {
      button.addEventListener('click', () => {
        setMode(button.dataset.mode);
      });
    }
    window.addEventListener('unload', stopPolling);

    probeEnvironment();
    renderButtons();
    renderMode();
    await loadSettings();
    await loadActiveTab();
    await syncPageState();
  }

  init().catch((err) => {
    console.error('[CLT] Popup 初始化失败：', err);
    setStatus('面板初始化失败，请重新打开', 'danger');
  });
})();
