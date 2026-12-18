/**
 * 设置读写（仅在 SW 中运行；SW 无状态，设置永远从 storage 读）
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const STORAGE_KEY = 'settings';

  /** 字段级白名单校验：非法值直接丢弃，不写入 storage */
  const FIELD_VALIDATORS = {
    language: (v) => v === 'en' || v === 'zh',
    targetLang: (v) => typeof v === 'string' && CLT.LANGUAGES.some((item) => item.code === v),
    sourceLang: (v) => v === 'auto' || (typeof v === 'string' && CLT.LANGUAGES.some((item) => item.code === v)),
    theme: (v) => v === 'auto' || v === 'light' || v === 'dark',
    dynamicContent: (v) => typeof v === 'boolean',
    pageBudgetUnits: (v) => Number.isInteger(v) && CLT.LIMITS.PAGE_BUDGET_UNIT_OPTIONS.includes(v),
    cacheEnabled: (v) => typeof v === 'boolean',
    cacheMaxEntries: (v) => Number.isInteger(v) && CLT.LIMITS.CACHE_MAX_ENTRY_OPTIONS.includes(v),
    rateLimitEnabled: (v) => typeof v === 'boolean',
    rateLimitRefill: (v) => Number.isInteger(v) && CLT.LIMITS.ENGINE_BUCKET_REFILL_OPTIONS.includes(v),
    rateLimitCapacity: (v) => Number.isInteger(v) && CLT.LIMITS.ENGINE_BUCKET_CAPACITY_OPTIONS.includes(v),
    defaultMode: (v) => v === 'bilingual' || v === 'immersive',
    translateIframes: (v) => typeof v === 'boolean',
    autoPrompt: (v) => typeof v === 'boolean',
    debug: (v) => typeof v === 'boolean'
  };

  function sanitize(partial) {
    const applied = {};
    const rejected = [];
    if (!partial || typeof partial !== 'object') {
      return { applied, rejected };
    }
    for (const [key, value] of Object.entries(partial)) {
      const validator = FIELD_VALIDATORS[key];
      if (!validator) {
        rejected.push({ key, reason: 'unknown-key' });
        continue;
      }
      if (!validator(value)) {
        rejected.push({ key, reason: 'invalid-value' });
        continue;
      }
      applied[key] = value;
    }
    return { applied, rejected };
  }

  async function getSettings() {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      const saved = stored && stored[STORAGE_KEY] ? stored[STORAGE_KEY] : {};
      const merged = { ...CLT.DEFAULT_SETTINGS, ...saved };
      // New installs use English except for users whose browser locale is Chinese.
      // An explicit saved choice always wins.
      if (!Object.prototype.hasOwnProperty.call(saved, 'language') && CLT.getDefaultUiLanguage) {
        merged.language = CLT.getDefaultUiLanguage();
      }

      // v1 的 defaultMode 默认值是 bilingual，且任何一次设置写入都会把它存进 storage，
      // 无法区分「用户主动选了双语」与「只是沿用旧默认值」。这里按发布决定一次性迁移到沉浸；
      // 用户之后仍可在设置页改回双语，version=2 后不会再次被迁移。
      const savedVersion = Number(saved.version) || 1;
      if (savedVersion < CLT.DEFAULT_SETTINGS.version) {
        if (merged.defaultMode === 'bilingual') merged.defaultMode = 'immersive';
        merged.version = CLT.DEFAULT_SETTINGS.version;
        try {
          await chrome.storage.local.set({ [STORAGE_KEY]: merged });
        } catch (err) {
          // 持久化失败不影响本次返回，下次读取会再试
        }
      }

      return merged;
    } catch (err) {
      console.warn('[CLT] 读取设置失败，回退默认值：', err);
      return { ...CLT.DEFAULT_SETTINGS };
    }
  }

  async function updateSettings(partial) {
    const current = await getSettings();
    const { applied, rejected } = sanitize(partial);
    const updated = { ...current, ...applied };
    await chrome.storage.local.set({ [STORAGE_KEY]: updated });
    return { settings: updated, applied: Object.keys(applied), rejected };
  }

  CLT.bg = CLT.bg || {};
  CLT.bg.getSettings = getSettings;
  CLT.bg.updateSettings = updateSettings;
})();
