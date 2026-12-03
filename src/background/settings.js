/**
 * 设置读写（仅在 SW 中运行；SW 无状态，设置永远从 storage 读）
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const STORAGE_KEY = 'settings';

  /** 字段级白名单校验：非法值直接丢弃，不写入 storage */
  const FIELD_VALIDATORS = {
    targetLang: (v) => typeof v === 'string' && CLT.LANGUAGES.some((item) => item.code === v),
    sourceLang: (v) => v === 'auto' || (typeof v === 'string' && CLT.LANGUAGES.some((item) => item.code === v)),
    theme: (v) => v === 'auto' || v === 'light' || v === 'dark',
    dynamicContent: (v) => typeof v === 'boolean',
    cacheEnabled: (v) => typeof v === 'boolean',
    cacheMaxEntries: (v) => Number.isInteger(v) && CLT.LIMITS.CACHE_MAX_ENTRY_OPTIONS.includes(v),
    defaultMode: (v) => v === 'bilingual' || v === 'immersive',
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
      return { ...CLT.DEFAULT_SETTINGS, ...saved };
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
