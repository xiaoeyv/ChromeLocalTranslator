/**
 * Options：环境检测 + 语言模型管理 + 偏好设置
 *
 * 为什么模型下载必须在这里：只有扩展页面在用户点击时具备 sticky activation，
 * Content Script / SW 都拿不到，强行 create() 只会得到 NotAllowedError。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  if (!CLT || !CLT.messages || !CLT.engine || !CLT.detector) {
    console.error('[CLT] 共享协议或引擎未加载，Options 无法初始化');
    return;
  }

  const { MSG_TYPES } = CLT;
  const $ = (id) => document.getElementById(id);

  const ui = {
    version: $('version'),
    translator: $('env-translator'),
    detector: $('env-detector'),
    secure: $('env-secure'),
    browser: $('env-browser'),
    note: $('env-note'),
    source: $('source-lang'),
    target: $('target-lang'),
    defaultMode: $('default-mode'),
    dynamic: $('dynamic-content'),
    debug: $('debug'),
    saveState: $('save-state'),
    modelSource: $('model-source'),
    modelTarget: $('model-target'),
    detectorStatus: $('detector-status'),
    detectorBtn: $('btn-detector'),
    detectorNote: $('detector-note'),
    pairStatus: $('pair-status'),
    pairBtn: $('btn-pair'),
    pairNote: $('pair-note'),
    manageBtn: $('btn-manage-languages'),
    manageNote: $('manage-note'),
    progress: $('pair-progress'),
    progressBar: $('pair-progress-bar'),
    engineStats: $('engine-stats'),
    cacheStatus: $('cache-status'),
    cacheNote: $('cache-note'),
    cacheEnabled: $('cache-enabled'),
    cacheMax: $('cache-max'),
    clearCache: $('btn-clear-cache')
  };

  const send = (type, payload) =>
    CLT.messages.sendRequest((message) => chrome.runtime.sendMessage(message), type, payload);

  const STATUS_LABEL = {
    available: '已就绪',
    downloadable: '需下载',
    downloading: '下载中',
    unavailable: '不支持'
  };

  const STATUS_TONE = {
    available: 'ok',
    downloadable: 'warn',
    downloading: 'warn',
    unavailable: 'danger'
  };

  const ctx = {
    settings: { ...CLT.DEFAULT_SETTINGS },
    detectorBusy: false,
    pairBusy: false
  };

  let saveTimer = null;
  let flashTimer = null;

  /* ---------- 通用 UI ---------- */

  function setText(node, text, tone) {
    node.textContent = text;
    node.className = tone ? `tone-${tone}` : '';
  }

  function setBadge(node, status) {
    node.textContent = STATUS_LABEL[status] || status || '未知';
    if (STATUS_TONE[status]) {
      node.dataset.tone = STATUS_TONE[status];
    } else {
      delete node.dataset.tone;
    }
  }

  function setProgress(value) {
    const percent = Math.round(Math.min(1, Math.max(0, value)) * 100);
    ui.progress.hidden = false;
    ui.progressBar.style.width = `${percent}%`;
  }

  function hideProgress() {
    ui.progress.hidden = true;
    ui.progressBar.style.width = '0%';
  }

  function flashSave(text, tone) {
    ui.saveState.textContent = text;
    ui.saveState.dataset.tone = tone || '';
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      ui.saveState.textContent = '';
      ui.saveState.dataset.tone = '';
    }, 1800);
  }

  function renderStats() {
    const stats = CLT.engine.stats();
    ui.engineStats.textContent = `engine: ${stats.poolSize} 个实例 · 队列 ${stats.queue ? stats.queue.pending : 0} 待处理 · 已创建 ${stats.created} / 已释放 ${stats.destroyed}`;
  }

  /* ---------- 缓存 ---------- */

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function refreshCache() {
    const res = await CLT.cacheClient.stats();
    if (!res.ok) {
      ui.cacheStatus.textContent = '不可用';
      ui.cacheStatus.dataset.tone = 'danger';
      ui.cacheNote.textContent = res.error ? res.error.message : '缓存统计不可用';
      return;
    }

    const data = res.data;
    ui.cacheStatus.textContent = data.entries ? `${data.entries} 条` : '空';
    ui.cacheStatus.dataset.tone = data.entries ? 'ok' : '';
    const usage = data.maxEntries ? Math.round((data.entries / data.maxEntries) * 100) : 0;
    const staleNote = data.stale ? ` · 另有 ${data.stale} 条旧版本缓存待清理` : '';
    ui.cacheNote.textContent = data.enabled
      ? `约 ${formatBytes(data.bytes)} · 覆盖 ${data.pairs} 个语言对 · 上限 ${data.maxEntries} 条（已用 ${usage}%）${staleNote}`
      : '缓存已在下方关闭：不会读写，也不会淘汰已有条目。';
  }

  async function clearCache() {
    ui.clearCache.disabled = true;
    const res = await CLT.cacheClient.clear();
    ui.clearCache.disabled = false;

    if (!res.ok) {
      ui.cacheNote.textContent = res.error ? res.error.message : '清空失败';
      return;
    }

    ui.cacheNote.textContent = `已清空 ${res.data.cleared} 条缓存`;
    await refreshCache();
  }

  /* ---------- 环境 ---------- */

  function detectEnvironment() {
    const capabilities = CLT.engine.capabilities();

    setText(ui.translator, capabilities.translator ? '可用' : '不可用', capabilities.translator ? 'ok' : 'danger');
    setText(ui.detector, capabilities.detector ? '可用' : '不可用', capabilities.detector ? 'ok' : 'danger');
    setText(
      ui.secure,
      capabilities.secureContext ? '是（chrome-extension://）' : '否',
      capabilities.secureContext ? 'ok' : 'danger'
    );

    const match = navigator.userAgent.match(/Chrome\/(\d+)/);
    const major = match ? Number(match[1]) : 0;
    if (major) {
      const enough = major >= 128;
      setText(ui.browser, `Chrome ${major}`, enough ? 'ok' : 'warn');
    } else {
      setText(ui.browser, '未知', 'warn');
    }

    if (!capabilities.translator && !capabilities.detector) {
      ui.note.textContent = '当前环境未暴露内置 AI API：需要 Chrome 128+ 桌面版（138+ 原生 API，128–137 实验 API）。';
    } else {
      ui.note.textContent = 'API 可用性已确认。模型按语言对独立下载，见下方「语言模型」。';
    }
  }

  /* ---------- 设置 ---------- */

  function populateSelects() {
    const autoOption = document.createElement('option');
    autoOption.value = 'auto';
    autoOption.textContent = '自动检测';
    ui.source.appendChild(autoOption);

    for (const lang of CLT.LANGUAGES) {
      const option = document.createElement('option');
      option.value = lang.code;
      option.textContent = lang.label;
      ui.source.appendChild(option);

      const targetOption = document.createElement('option');
      targetOption.value = lang.code;
      targetOption.textContent = lang.label;
      ui.target.appendChild(targetOption);

      const modelSource = document.createElement('option');
      modelSource.value = lang.code;
      modelSource.textContent = lang.label;
      ui.modelSource.appendChild(modelSource);

      const modelTarget = document.createElement('option');
      modelTarget.value = lang.code;
      modelTarget.textContent = lang.label;
      ui.modelTarget.appendChild(modelTarget);
    }

    for (const value of CLT.LIMITS.CACHE_MAX_ENTRY_OPTIONS) {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = `${value} 条`;
      ui.cacheMax.appendChild(option);
    }
  }

  function applySettings(settings) {
    ui.source.value = settings.sourceLang || 'auto';
    if (ui.source.value !== (settings.sourceLang || 'auto')) ui.source.value = 'auto';

    ui.target.value = settings.targetLang;
    if (!ui.target.value) ui.target.value = CLT.DEFAULT_SETTINGS.targetLang;

    ui.defaultMode.value = CLT.isRenderMode(settings.defaultMode)
      ? settings.defaultMode
      : CLT.DEFAULT_SETTINGS.defaultMode;

    ui.dynamic.checked = !!settings.dynamicContent;
    ui.debug.checked = !!settings.debug;
    ui.cacheEnabled.checked = settings.cacheEnabled !== false;
    ui.cacheMax.value = String(settings.cacheMaxEntries || CLT.DEFAULT_SETTINGS.cacheMaxEntries);

    // 模型面板需要「具体」源语言：auto 不是一个可下载的语言对
    ui.modelTarget.value = ui.target.value;
    ui.modelSource.value =
      settings.sourceLang && settings.sourceLang !== 'auto' ? settings.sourceLang : 'en';
  }

  function readForm() {
    return {
      sourceLang: ui.source.value,
      targetLang: ui.target.value,
      defaultMode: ui.defaultMode.value,
      dynamicContent: ui.dynamic.checked,
      cacheEnabled: ui.cacheEnabled.checked,
      cacheMaxEntries: Number(ui.cacheMax.value),
      debug: ui.debug.checked
    };
  }

  async function persist() {
    const res = await send(MSG_TYPES.SETTINGS_SET, readForm());
    if (!res.ok) {
      flashSave(res.error.message, 'danger');
      return;
    }
    if (res.data.rejected && res.data.rejected.length > 0) {
      flashSave(`部分设置被拒绝：${res.data.rejected.map((item) => item.key).join(', ')}`, 'danger');
      return;
    }
    ctx.settings = res.data.settings;
    flashSave('已保存');
  }

  function schedulePersist() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      persist();
    }, 250);
  }

  /* ---------- 语言模型 ---------- */

  function currentModelPair() {
    return { source: ui.modelSource.value || 'en', target: ui.modelTarget.value || 'zh-Hans' };
  }

  async function refreshDetector() {
    const res = await CLT.detector.availability();

    if (!res.ok) {
      setBadge(ui.detectorStatus, 'unavailable');
      ui.detectorBtn.disabled = true;
      ui.detectorBtn.textContent = '不可用';
      ui.detectorNote.textContent = res.error.message;
      return;
    }

    const status = res.data.status;
    setBadge(ui.detectorStatus, status);

    if (status === 'available') {
      ui.detectorBtn.disabled = true;
      ui.detectorBtn.textContent = '已就绪';
      ui.detectorNote.textContent = '检测模型已就绪，「自动检测」源语言可直接使用。';
      return;
    }
    if (status === 'unavailable') {
      ui.detectorBtn.disabled = true;
      ui.detectorBtn.textContent = '不支持';
      ui.detectorNote.textContent = '当前设备不支持语言检测，请在偏好设置中手动指定源语言。';
      return;
    }

    ui.detectorBtn.disabled = false;
    ui.detectorBtn.textContent = '下载模型';
    ui.detectorNote.textContent =
      status === 'downloading' ? '检测模型正在下载，等待其完成即可。' : '点击下载检测模型（需要联网，约一次即可）。';
  }

  async function refreshPair() {
    const pair = currentModelPair();
    const res = await CLT.engine.availability(pair);

    if (!res.ok) {
      setBadge(ui.pairStatus, 'unavailable');
      ui.pairBtn.disabled = true;
      ui.pairBtn.textContent = '不可用';
      ui.pairNote.textContent = `${CLT.lang.label(pair.source)} → ${CLT.lang.label(pair.target)}：${res.error.message}`;
      return;
    }

    if (res.data.identity) {
      setBadge(ui.pairStatus, 'available');
      ui.pairBtn.disabled = true;
      ui.pairBtn.textContent = '无需模型';
      ui.pairNote.textContent = '源语言与目标语言相同，不需要翻译模型。';
      return;
    }

    const status = res.data.status;
    setBadge(ui.pairStatus, status);

    if (status === 'available') {
      ui.pairBtn.disabled = true;
      ui.pairBtn.textContent = '已就绪';
      ui.pairNote.textContent = `${CLT.lang.label(pair.source)} → ${CLT.lang.label(pair.target)}：模型已就绪，网页内可直接划词翻译。`;
      return;
    }
    if (status === 'unavailable') {
      ui.pairBtn.disabled = true;
      ui.pairBtn.textContent = '不支持';
      ui.pairNote.textContent = '当前设备不支持该语言对，请更换目标语言。';
      return;
    }

    ui.pairBtn.disabled = false;
    ui.pairBtn.textContent = '下载模型';
    ui.pairNote.textContent =
      status === 'downloading'
        ? '该语言对正在下载，保持本页打开直到完成。'
        : '点击后由 Chrome 下载该语言对模型，期间请保持本页打开。';
  }

  async function downloadDetector() {
    if (ctx.detectorBusy) return;
    ctx.detectorBusy = true;
    ui.detectorBtn.disabled = true;
    ui.detectorBtn.textContent = '下载中…';
    setProgress(0);

    const res = await CLT.detector.prepare({
      onProgress: (event) => {
        if (event.phase === 'downloading') setProgress(event.loaded);
        if (event.phase === 'ready') setProgress(1);
      }
    });

    ctx.detectorBusy = false;
    hideProgress();

    if (!res.ok) {
      ui.detectorNote.textContent = res.error.message;
      ui.detectorBtn.disabled = false;
      ui.detectorBtn.textContent = '重试';
      return;
    }

    await refreshDetector();
    renderStats();
  }

  async function downloadPair() {
    if (ctx.pairBusy) return;
    const pair = currentModelPair();

    ctx.pairBusy = true;
    ui.pairBtn.disabled = true;
    ui.pairBtn.textContent = '下载中…';
    setProgress(0);

    const res = await CLT.engine.prepare(pair, {
      onProgress: (event) => {
        if (event.phase === 'downloading') setProgress(event.loaded);
        if (event.phase === 'ready') setProgress(1);
      }
    });

    ctx.pairBusy = false;
    hideProgress();

    if (!res.ok) {
      ui.pairNote.textContent = res.error.message;
      ui.pairBtn.disabled = false;
      ui.pairBtn.textContent = '重试';
      return;
    }

    await refreshPair();
    renderStats();
  }

  /**
   * tabs.create 不需要 "tabs" 权限：该权限只用于读取 Tab 的 url/title 等敏感属性。
   * 用回调形式包一层，保证能捕获 chrome.runtime.lastError 并给用户明确反馈。
   */
  function createTab(properties) {
    return new Promise((resolve, reject) => {
      chrome.tabs.create(properties, (tab) => {
        const lastError = chrome.runtime && chrome.runtime.lastError;
        if (lastError) reject(new Error(lastError.message));
        else resolve(tab);
      });
    });
  }

  async function openLanguageManager() {
    ui.manageBtn.disabled = true;
    try {
      await createTab({ url: 'chrome://on-device-translation-internals/' });
      ui.manageNote.textContent = '已在新标签页打开 Chrome 语言管理。';
    } catch (err) {
      ui.manageNote.textContent = `无法打开，请手动访问 chrome://on-device-translation-internals/（${err && err.message ? err.message : '浏览器拒绝'}）`;
    } finally {
      ui.manageBtn.disabled = false;
    }
  }

  function setupModelPanel() {
    ui.detectorBtn.addEventListener('click', () => {
      downloadDetector();
    });
    ui.pairBtn.addEventListener('click', () => {
      downloadPair();
    });
    ui.manageBtn.addEventListener('click', () => {
      openLanguageManager();
    });

    for (const node of [ui.modelSource, ui.modelTarget]) {
      node.addEventListener('change', () => {
        hideProgress();
        refreshPair();
      });
    }

    ui.clearCache.addEventListener('click', () => {
      clearCache();
    });

    // 缓存面板的副作用：开关/上限变化后要刷新统计（持久化由上面的统一绑定负责）
    for (const node of [ui.cacheEnabled, ui.cacheMax]) {
      node.addEventListener('change', async () => {
        await refreshCache();
      });
    }
  }

  /**
   * 统一绑定持久化
   *
   * 之前这里是手写数组（[ui.source, ui.target, ui.dynamic, ui.debug]），
   * 新增「默认展示模式」时忘了加进去 —— 表现为"改它不保存，改别的字段才顺带保存"。
   * 改成按控件类型自动覆盖 ui 表里的所有表单元素，以后新增字段不可能再漏。
   *
   * 模型面板的两个下拉不在持久化范围内（它们只决定"下载哪个语言对"），
   * 通过 MODEL_ONLY 显式排除，并由各自的 change 处理刷新模型状态。
   */
  const MODEL_ONLY = new Set([ui.modelSource, ui.modelTarget]);

  function bindPersistControls() {
    for (const node of Object.values(ui)) {
      if (!node || typeof node.addEventListener !== 'function') continue;
      if (MODEL_ONLY.has(node)) continue;

      const tag = String(node.tagName || '').toUpperCase();
      if (tag !== 'SELECT' && tag !== 'INPUT') continue;
      if (tag === 'INPUT' && !['checkbox', 'text', 'number', 'radio'].includes(node.type)) continue;

      node.addEventListener('change', schedulePersist);
      if (tag === 'INPUT' && node.type !== 'checkbox') node.addEventListener('input', schedulePersist);
    }
  }

  /* ---------- 启动 ---------- */

  async function init() {
    ui.version.textContent = `v${chrome.runtime.getManifest().version}`;
    populateSelects();
    detectEnvironment();
    setupModelPanel();

    const res = await send(MSG_TYPES.SETTINGS_GET);
    ctx.settings = res.ok ? { ...CLT.DEFAULT_SETTINGS, ...res.data } : { ...CLT.DEFAULT_SETTINGS };
    applySettings(ctx.settings);

    bindPersistControls();

    ui.target.addEventListener('change', () => {
      ui.modelTarget.value = ui.target.value;
      hideProgress();
      refreshPair();
    });

    await refreshDetector();
    await refreshPair();
    await refreshCache();
    renderStats();
  }

  init().catch((err) => {
    console.error('[CLT] Options 初始化失败：', err);
    flashSave('设置页初始化失败，请刷新重试', 'danger');
  });
})();
