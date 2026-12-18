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
    language: $('ui-language'),
    translator: $('env-translator'),
    detector: $('env-detector'),
    secure: $('env-secure'),
    browser: $('env-browser'),
    note: $('env-note'),
    source: $('source-lang'),
    target: $('target-lang'),
    defaultMode: $('default-mode'),
    autoPrompt: $('auto-prompt'),
    autoPromptNote: $('auto-prompt-note'),
    dynamic: $('dynamic-content'),
    pageBudget: $('page-budget'),
    translateIframes: $('translate-iframes'),
    debug: $('debug'),
    toast: $('settings-toast'),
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
    rateLimitEnabled: $('rate-limit-enabled'),
    rateLimitRefill: $('rate-limit-refill'),
    rateLimitCapacity: $('rate-limit-capacity'),
    clearCache: $('btn-clear-cache'),
    batchPanel: $('batch-download'),
    batchList: $('batch-list'),
    batchBtn: $('btn-batch-download'),
    batchProgress: $('batch-progress'),
    batchProgressBar: $('batch-progress-bar'),
    batchNote: $('batch-note')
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
    pairBusy: false,
    /** Popup/划词卡片带过来的缺失模型；只有这里能在用户点击时驱动 create() */
    batchModels: [],
    batchItems: new Map(),
    batchBusy: false
  };

  /** 自动提示用到的可选站点权限（与 manifest.optional_host_permissions 一致） */
  const HOST_ORIGINS = ['<all_urls>'];
  const AUTO_PROMPT_BASE_NOTE =
    '需要授权读取页面语言（只读取 <html lang> 与一小段正文样本，不离开本机，也不上传）。未授权时该功能保持关闭，其他行为不变。';
  const AUTO_PROMPT_ON_NOTE =
    '已授权：页面语言与目标语言不同时会自动打开面板；可随时关闭，关闭时会撤销站点授权。';
  const AUTO_PROMPT_OFF_NOTE = '已关闭自动提示，其他功能不受影响。';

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

  function showToast(text, tone) {
    ui.toast.textContent = CLT.I18N ? CLT.I18N.translateText(text) : text;
    ui.toast.dataset.tone = tone || 'ok';
    ui.toast.className = 'toast is-visible';
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      ui.toast.className = 'toast';
      ui.toast.textContent = '';
    }, tone === 'danger' ? 6000 : 3000);
  }

  function renderStats() {
    const stats = CLT.engine.stats();
    const queue = stats.queue || {};
    const tokens =
      queue.rateLimitEnabled === false
        ? ' · 限流关闭'
        : typeof queue.tokens === 'number' && queue.capacity
          ? ` · 令牌 ${queue.tokens}/${queue.capacity}（${queue.refillPerSec}/s）`
          : '';
    const dedupe = queue.dedupeHits ? ` · 去重 ${queue.dedupeHits}` : '';
    ui.engineStats.textContent = `engine: ${stats.poolSize} 个实例 · 队列 ${queue.pending || 0} 待处理${tokens}${dedupe} · 已创建 ${stats.created} / 已释放 ${stats.destroyed}`;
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
      const enough = major >= 138;
      setText(ui.browser, `Chrome ${major}`, enough ? 'ok' : 'warn');
    } else {
      setText(ui.browser, '未知', 'warn');
    }

    if (!capabilities.translator && !capabilities.detector) {
      ui.note.textContent = '当前环境无法使用：需要桌面版 Chrome 138+。';
    } else {
      ui.note.textContent = 'API 可用。在下方「语言模型」下载模型使用。';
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

    for (const value of CLT.LIMITS.PAGE_BUDGET_UNIT_OPTIONS) {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = value.toLocaleString('en-US');
      ui.pageBudget.appendChild(option);
    }

    for (const value of CLT.LIMITS.ENGINE_BUCKET_REFILL_OPTIONS) {
      const option = document.createElement('option');
      option.value = String(value);
      const isDefault = value === CLT.LIMITS.ENGINE_BUCKET_REFILL;
      option.textContent = `${value} 令牌/秒（约 ${value * CLT.LIMITS.ENGINE_COST_CHARS} 字符/秒${isDefault ? '，默认' : ''}）`;
      ui.rateLimitRefill.appendChild(option);
    }

    for (const value of CLT.LIMITS.ENGINE_BUCKET_CAPACITY_OPTIONS) {
      const option = document.createElement('option');
      option.value = String(value);
      const isDefault = value === CLT.LIMITS.ENGINE_BUCKET_CAPACITY;
      option.textContent = `${value} 令牌（约 ${value * CLT.LIMITS.ENGINE_COST_CHARS} 字符${isDefault ? '，默认' : ''}）`;
      ui.rateLimitCapacity.appendChild(option);
    }
  }

  function syncRateLimitControls() {
    if (!ui.rateLimitEnabled) return;
    const disabled = !ui.rateLimitEnabled.checked;
    if (ui.rateLimitRefill) ui.rateLimitRefill.disabled = disabled;
    if (ui.rateLimitCapacity) ui.rateLimitCapacity.disabled = disabled;
  }

  function applyRateLimitToEngine(settings) {
    if (!settings || typeof CLT.engine.configure !== 'function') return;
    CLT.engine.configure({
      rateLimitEnabled: settings.rateLimitEnabled !== false,
      rateLimitRefill: settings.rateLimitRefill,
      rateLimitCapacity: settings.rateLimitCapacity
    });
  }

  function applySettings(settings) {
    if (ui.language) ui.language.value = settings.language === 'zh' ? 'zh' : 'en';
    if (CLT.I18N) CLT.I18N.apply(document, settings.language);
    ui.source.value = settings.sourceLang || 'auto';
    if (ui.source.value !== (settings.sourceLang || 'auto')) ui.source.value = 'auto';

    ui.target.value = settings.targetLang;
    if (!ui.target.value) ui.target.value = CLT.DEFAULT_SETTINGS.targetLang;

    ui.defaultMode.value = CLT.isRenderMode(settings.defaultMode)
      ? settings.defaultMode
      : CLT.DEFAULT_SETTINGS.defaultMode;

    ui.dynamic.checked = !!settings.dynamicContent;
    ui.pageBudget.value = String(CLT.LIMITS.PAGE_BUDGET_UNIT_OPTIONS.includes(settings.pageBudgetUnits)
      ? settings.pageBudgetUnits : CLT.DEFAULT_SETTINGS.pageBudgetUnits);
    ui.translateIframes.checked = settings.translateIframes === true;
    ui.autoPrompt.checked = settings.autoPrompt === true;
    ui.debug.checked = !!settings.debug;
    ui.cacheEnabled.checked = settings.cacheEnabled !== false;
    ui.cacheMax.value = String(settings.cacheMaxEntries || CLT.DEFAULT_SETTINGS.cacheMaxEntries);

    ui.rateLimitEnabled.checked = settings.rateLimitEnabled !== false;
    const refillOptions = CLT.LIMITS.ENGINE_BUCKET_REFILL_OPTIONS;
    const capacityOptions = CLT.LIMITS.ENGINE_BUCKET_CAPACITY_OPTIONS;
    const refillValue = Number(settings.rateLimitRefill);
    const capacityValue = Number(settings.rateLimitCapacity);
    ui.rateLimitRefill.value = String(
      refillOptions.includes(refillValue) ? refillValue : CLT.DEFAULT_SETTINGS.rateLimitRefill
    );
    ui.rateLimitCapacity.value = String(
      capacityOptions.includes(capacityValue) ? capacityValue : CLT.DEFAULT_SETTINGS.rateLimitCapacity
    );
    syncRateLimitControls();
    applyRateLimitToEngine(settings);

    // 模型面板需要「具体」源语言：auto 不是一个可下载的语言对
    ui.modelTarget.value = ui.target.value;
    ui.modelSource.value =
      settings.sourceLang && settings.sourceLang !== 'auto' ? settings.sourceLang : 'en';
  }

  function readForm() {
    return {
      language: ui.language ? ui.language.value : 'en',
      sourceLang: ui.source.value,
      targetLang: ui.target.value,
      defaultMode: ui.defaultMode.value,
      autoPrompt: ui.autoPrompt.checked,
      dynamicContent: ui.dynamic.checked,
      pageBudgetUnits: Number(ui.pageBudget.value),
      translateIframes: ui.translateIframes.checked,
      cacheEnabled: ui.cacheEnabled.checked,
      cacheMaxEntries: Number(ui.cacheMax.value),
      rateLimitEnabled: ui.rateLimitEnabled.checked,
      rateLimitRefill: Number(ui.rateLimitRefill.value),
      rateLimitCapacity: Number(ui.rateLimitCapacity.value),
      debug: ui.debug.checked
    };
  }

  async function persist() {
    const res = await send(MSG_TYPES.SETTINGS_SET, readForm());
    if (!res.ok) {
      showToast(res.error ? res.error.message : '保存失败，请重试', 'danger');
      return;
    }
    if (res.data.rejected && res.data.rejected.length > 0) {
      showToast(`部分设置被拒绝：${res.data.rejected.map((item) => item.key).join(', ')}`, 'danger');
      return;
    }
    ctx.settings = res.data.settings;
    if (CLT.I18N) CLT.I18N.apply(document, ctx.settings.language);
    applyRateLimitToEngine(ctx.settings);
    renderStats();
    showToast('已保存');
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
      ui.pairNote.textContent = `${CLT.lang.label(pair.source)} → ${CLT.lang.label(pair.target)}：模型已就绪`;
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

  /* ---------- 缺失模型批量下载 ---------- */

  function setBatchProgress(value) {
    const percent = Math.round(Math.min(1, Math.max(0, value)) * 100);
    ui.batchProgress.hidden = false;
    ui.batchProgressBar.style.width = `${percent}%`;
  }

  function hideBatchProgress() {
    ui.batchProgress.hidden = true;
    ui.batchProgressBar.style.width = '0%';
  }

  /**
   * 读取 Popup / 划词卡片经 SW 传来的缺失列表。
   * 解码函数只接受白名单语言码，所以 URL 参数即使被手改也不会变成任意内容。
   */
  function readBatchRequest() {
    try {
      const raw = new URLSearchParams(location.search).get('download');
      return CLT.decodeMissingModels(raw);
    } catch (err) {
      return [];
    }
  }

  function setupBatchDownload() {
    const models = readBatchRequest();
    if (!models.length) return;

    ctx.batchModels = models;
    ui.batchPanel.hidden = false;
    ui.batchList.textContent = '';
    ctx.batchItems.clear();

    for (const model of models) {
      const item = document.createElement('li');
      item.textContent = `${CLT.missingModelLabel(model)} · 待下载`;
      ui.batchList.appendChild(item);
      ctx.batchItems.set(CLT.missingModelKey(model), item);
    }

    // 让下方的单语言对面板也指向列表里的第一个语言对，方便核对状态
    const firstPair = models.find((model) => model.kind === 'pair');
    if (firstPair) {
      ui.modelSource.value = firstPair.source;
      ui.modelTarget.value = firstPair.target;
    }

    ui.batchBtn.addEventListener('click', () => {
      downloadAllMissing().catch((err) => {
        ui.batchNote.textContent = `批量下载中断：${String((err && err.message) || err)}`;
        ctx.batchBusy = false;
        ui.batchBtn.disabled = false;
        ui.batchBtn.textContent = '重新下载';
      });
    });
  }

  function readableError(err) {
    if (!err) return '未知错误';
    if (typeof err === 'string') return err;
    if (err.code) return `${err.code}: ${err.message || err.detail || ''}`.trim();
    if (err.message) return err.message;
    return String(err);
  }

  /**
   * 必须在点击回调的同步部分调用：Chrome 要的是 transient user activation，
   * 不是 sticky activation。前面任何 await 都可能把它耗尽。
   */
  function primeOne(model, onProgress) {
    const report = (event) => {
      if (event.phase === 'downloading') onProgress(event.loaded);
      if (event.phase === 'ready') onProgress(1);
    };
    try {
      if (model.kind === 'detector') {
        return CLT.detector.prime({ onProgress: report });
      }
      return CLT.engine.prime(
        { source: model.source, target: model.target },
        { onProgress: report }
      );
    } catch (err) {
      return Promise.resolve({ ok: false, error: { message: readableError(err) } });
    }
  }

  /**
   * 单个用户点击驱动整批下载：先同步 prime 全部模型，再等待结果。
   * 旧实现串行 await prepare()，第二个及之后的 create() 已失去 transient activation，
   * 直接抛 NotAllowedError —— 表现为「第一项秒成功，后面的秒失败」。
   */
  async function downloadAllMissing() {
    if (ctx.batchBusy || !ctx.batchModels.length) return;
    ctx.batchBusy = true;
    ui.batchBtn.disabled = true;
    ui.batchBtn.textContent = '下载中…';
    setBatchProgress(0);

    const total = ctx.batchModels.length;
    const loaded = new Array(total).fill(0);
    const labelOf = (index) => CLT.missingModelLabel(ctx.batchModels[index]);
    const itemOf = (index) => ctx.batchItems.get(CLT.missingModelKey(ctx.batchModels[index]));
    const updateProgress = () =>
      setBatchProgress(loaded.reduce((sum, value) => sum + value, 0) / total);

    for (let i = 0; i < total; i += 1) {
      const item = itemOf(i);
      if (item) {
        item.dataset.tone = 'warn';
        item.textContent = `${labelOf(i)} · 下载中`;
      }
    }
    ui.batchNote.textContent = `正在准备 ${total} 个模型…`;

    // 关键：这个 map 必须在同一个同步任务里跑完，不能夹任何 await
    const pending = ctx.batchModels.map((model, index) =>
      primeOne(model, (value) => {
        loaded[index] = Math.min(1, Math.max(0, Number(value) || 0));
        updateProgress();
      })
    );

    let done = 0;
    let failed = 0;
    const failures = [];

    const succeed = (index) => {
      done += 1;
      loaded[index] = 1;
      const item = itemOf(index);
      if (item) {
        item.dataset.tone = 'ok';
        item.textContent = `${labelOf(index)} · 已完成`;
      }
    };
    const failItem = (index, err) => {
      failed += 1;
      const reason = readableError(err);
      failures.push(`${labelOf(index)}：${reason}`);
      const item = itemOf(index);
      if (item) {
        item.dataset.tone = 'danger';
        item.textContent = `${labelOf(index)} · 失败`;
        item.title = reason;
      }
      console.warn('[CLT] 缺失模型下载失败：', labelOf(index), reason);
    };

    await Promise.all(
      pending.map((promise, index) =>
        Promise.resolve(promise).then(
          (result) => (result && result.ok ? succeed(index) : failItem(index, result && result.error)),
          (err) => failItem(index, err)
        )
      )
    );

    updateProgress();
    ctx.batchBusy = false;
    ui.batchBtn.disabled = false;
    ui.batchBtn.textContent = failed ? '重新下载失败项' : '已全部下载';
    ui.batchNote.textContent = failures.length
      ? `已完成 ${done}/${total}，失败：${failures.join('；')}。进度也可在下方「语言模型」面板查看。`
      : `已完成 ${done}/${total}。进度也可在下方「语言模型」面板查看。`;
    if (done === total) setBatchProgress(1);

    await refreshDetector();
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
      // ui.manageNote.textContent = '已在新标签页打开 Chrome 语言管理。';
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

    if (ui.rateLimitEnabled) {
      ui.rateLimitEnabled.addEventListener('change', () => {
        syncRateLimitControls();
      });
    }
  }

  /* ---------- 自动提示（可选站点权限） ---------- */

  function hasPermissionsApi() {
    return !!chrome.permissions && typeof chrome.permissions.contains === 'function';
  }

  async function hostAccessGranted() {
    if (!hasPermissionsApi()) return false;
    try {
      return (await chrome.permissions.contains({ origins: HOST_ORIGINS })) === true;
    } catch (err) {
      return false;
    }
  }

  /** 回读权限：设置里开着但权限被撤销时，UI 必须回到"关闭"，避免显示一个不会生效的开关 */
  async function refreshAutoPrompt() {
    const granted = await hostAccessGranted();
    if (!ui.autoPrompt.checked) {
      ui.autoPromptNote.textContent = granted ? AUTO_PROMPT_OFF_NOTE : AUTO_PROMPT_BASE_NOTE;
      return;
    }
    if (!granted) {
      ui.autoPrompt.checked = false;
      ui.autoPromptNote.textContent =
        '授权已失效（可能在 chrome://extensions 里被撤销），请重新勾选并允许访问站点。';
      return;
    }
    ui.autoPromptNote.textContent = AUTO_PROMPT_ON_NOTE;
  }

  /**
   * 勾选时才申请站点权限
   *
   * chrome.permissions.request 必须落在用户手势的同一个同步任务里：
   * 这里在 change 回调中直接调用，前面不能夹 await，否则请求会被拒绝。
   * 拒绝后把复选框回滚，绝不把 autoPrompt=true 存进去。
   */
  function setupAutoPrompt() {
    if (!ui.autoPrompt) return;

    ui.autoPrompt.addEventListener('change', async () => {
      if (ui.autoPrompt.checked) {
        let granted = false;
        if (hasPermissionsApi() && typeof chrome.permissions.request === 'function') {
          try {
            granted = (await chrome.permissions.request({ origins: HOST_ORIGINS })) === true;
          } catch (err) {
            granted = false;
          }
        }
        if (!granted) {
          ui.autoPrompt.checked = false;
          ui.autoPromptNote.textContent = '未获得站点授权，自动提示保持关闭；下次勾选时可以再试。';
          showToast('未授权，已保持关闭', 'danger');
          return;
        }
        ui.autoPromptNote.textContent = AUTO_PROMPT_ON_NOTE;
      } else {
        if (hasPermissionsApi() && typeof chrome.permissions.remove === 'function') {
          try {
            await chrome.permissions.remove({ origins: HOST_ORIGINS });
          } catch (err) {
            // 撤销失败不影响关闭：SW 会先看 autoPrompt 开关
          }
        }
        ui.autoPromptNote.textContent = '已关闭自动提示，并撤销了站点授权。';
      }
      await persist();
    });

    refreshAutoPrompt().catch(() => {});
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
  /** 自动提示开关要等权限申请结果，自己负责保存，不能被通用绑定抢先写进 true */
  const PERMISSION_ONLY = new Set([ui.autoPrompt]);

  function bindPersistControls() {
    for (const node of Object.values(ui)) {
      if (!node || typeof node.addEventListener !== 'function') continue;
      if (MODEL_ONLY.has(node) || PERMISSION_ONLY.has(node)) continue;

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
    bindSectionNavigation();
    populateSelects();
    detectEnvironment();
    setupModelPanel();

    const res = await send(MSG_TYPES.SETTINGS_GET);
    ctx.settings = res.ok ? { ...CLT.DEFAULT_SETTINGS, ...res.data } : { ...CLT.DEFAULT_SETTINGS };
    applySettings(ctx.settings);
    // 必须在 applySettings 之后：它会重置模型下拉，批量入口要覆盖成缺失列表里的语言对
    setupBatchDownload();

    bindPersistControls();
    if (ui.language) {
      ui.language.addEventListener('change', () => {
        CLT.I18N.apply(document, ui.language.value);
      });
    }
    setupAutoPrompt();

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

  function bindSectionNavigation() {
    if (!document || typeof document.querySelectorAll !== 'function') return;
    const links = Array.from(document.querySelectorAll('.section-nav a[href^="#"]'));
    for (const link of links) {
      link.addEventListener('click', (event) => {
        const id = link.getAttribute('href');
        const target = id ? document.querySelector(id) : null;
        if (!target) return;
        event.preventDefault();
        const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
        history.replaceState(null, '', id);
      });
    }
  }

  init().catch((err) => {
    console.error('[CLT] Options 初始化失败：', err);
    showToast('设置页初始化失败，请刷新重试', 'danger');
  });
})();
