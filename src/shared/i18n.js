(function () {
  'use strict';

  const CLT = (globalThis.CLT = globalThis.CLT || {});

  const DICTIONARY = {
    en: {
      'ui.settings': 'Settings',
      'ui.moreSettings': 'More settings',
      'ui.readingPageLanguage': 'Reading page language…',
      'ui.displayMode': 'Display mode',
      'ui.immersive': 'Immersive',
      'ui.bilingual': 'Bilingual',
      'ui.selectionProtection': 'Selection protection',
      'ui.preferencesModels': 'Preferences & model management',
      'ui.translatePage': 'Translate this page',
      'ui.restore': 'Restore original',
      'ui.missingModels': 'Missing language models',
      'ui.notReady': 'Not ready',
      'ui.downloadInSettings': 'Download in settings',
      'ui.language': 'Language',
      'ui.languageAutoHint': 'English by default; users in China default to Simplified Chinese.',
      'ui.environment': 'Environment',
      'ui.languageModels': 'Language models',
      'ui.translationCache': 'Translation cache',
      'ui.translationPreferences': 'Translation preferences',
      'ui.advanced': 'Advanced',
      'ui.save': 'Saved',
      'ui.auto': 'Auto detect',
      'ui.targetLanguage': 'Target language',
      'ui.sourceLanguage': 'Source language',
      'ui.defaultMode': 'Default display mode',
      'ui.optionEnglish': 'English',
      'ui.optionChinese': '简体中文'
    },
    zh: {
      'ui.settings': '设置',
      'ui.moreSettings': '更多设置',
      'ui.readingPageLanguage': '读取页面语言…',
      'ui.displayMode': '展示模式',
      'ui.immersive': '沉浸式',
      'ui.bilingual': '双语对照',
      'ui.selectionProtection': '划词保护',
      'ui.preferencesModels': '偏好设置与模型管理',
      'ui.translatePage': '翻译当前页面',
      'ui.restore': '恢复原文',
      'ui.missingModels': '缺少语言模型',
      'ui.notReady': '未就绪',
      'ui.downloadInSettings': '去设置页下载',
      'ui.language': '界面语言',
      'ui.languageAutoHint': '默认使用英语；中国用户默认使用简体中文。',
      'ui.environment': '环境检测',
      'ui.languageModels': '语言模型',
      'ui.translationCache': '翻译缓存',
      'ui.translationPreferences': '翻译偏好',
      'ui.advanced': '高级',
      'ui.save': '已保存',
      'ui.auto': '自动检测',
      'ui.targetLanguage': '目标语言',
      'ui.sourceLanguage': '源语言',
      'ui.defaultMode': '默认展示模式',
      'ui.optionEnglish': 'English',
      'ui.optionChinese': '简体中文'
    }
  };

  function isChineseUser() {
    const locales = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language || ''];
    return locales.some((locale) => /^(zh(?:-|$))/i.test(String(locale))) &&
      locales.some((locale) => /^(zh-(?:cn|hans|sg|my)|zh$)/i.test(String(locale)));
  }

  function normalize(value) {
    return value === 'zh' || value === 'en' ? value : 'en';
  }

  function t(key, language) {
    const lang = normalize(language || CLT.currentLanguage);
    return (DICTIONARY[lang] && DICTIONARY[lang][key]) || DICTIONARY.en[key] || key;
  }

  function apply(root, language) {
    const lang = normalize(language || CLT.currentLanguage);
    CLT.currentLanguage = lang;
    if (document.documentElement) document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    for (const node of (root || document).querySelectorAll('[data-i18n]')) {
      node.textContent = t(node.dataset.i18n, lang);
    }
    for (const node of (root || document).querySelectorAll('[data-i18n-attr]')) {
      const [attr, key] = node.dataset.i18nAttr.split(':');
      if (attr && key) node.setAttribute(attr, t(key, lang));
    }
  }

  CLT.I18N = Object.freeze({ t, apply, isChineseUser, normalize });
  CLT.currentLanguage = 'en';
  CLT.getDefaultUiLanguage = () => isChineseUser() ? 'zh' : 'en';
})();
