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

  // The existing UI contains a number of dynamically generated legacy strings.
  // Keep these replacements here so a language switch also covers text created
  // later by the model/cache panels, instead of leaving mixed-language screens.
  const LEGACY_REPLACEMENTS = [
    ['调用 Chrome 内置 API 翻译。首次使用某个语言时，由 Chrome 联网下载语言模型。', 'Translate with Chrome built-in APIs. Chrome downloads a language model the first time a language is used.'],
    ['检测中…', 'Checking…'], ['检查', 'Check'], ['用于「自动检测」源语言。', 'Used for automatic source-language detection.'],
    ['模型源语言', 'Model source language'], ['模型目标语言', 'Model target language'], ['翻译模型', 'Translation model'],
    ['语言检测模型', 'Language detection model'], ['待下载的缺失模型', 'Missing models to download'], ['一键下载全部', 'Download all'],
    ['Chrome 语言管理', 'Chrome language management'], ['管理语言', 'Manage languages'], ['查看、下载或清理语言包。', 'View, download, or remove language packs.'],
    ['本地缓存', 'Local cache'], ['统计中', 'Calculating…'], ['清空缓存', 'Clear cache'], ['缓存只保存在本机，用于跳过重复翻译。', 'Cache stays on this device and skips repeated translations.'],
    ['启用缓存', 'Enable cache'], ['条目上限', 'Entry limit'], ['源语言', 'Source language'], ['目标语言', 'Target language'],
    ['页面不是目标语言时自动打开面板', 'Open the panel automatically when the page is not in the target language'],
    ['默认展示模式', 'Default display mode'], ['沉浸式（译文直接替换原文）', 'Immersive (replace the original with the translation)'],
    ['双语对照（保留原文 + 插入译文）', 'Bilingual (keep the original and insert the translation)'], ['推理限流', 'Inference rate limit'],
    ['启用推理限流', 'Enable inference rate limit'], ['每秒补充令牌', 'Tokens replenished per second'], ['令牌桶容量（突发）', 'Token bucket capacity (burst)'],
    ['调试模式', 'Debug mode'], ['可用', 'Available'], ['不可用', 'Unavailable'], ['未知', 'Unknown'], ['是（chrome-extension://）', 'Yes (chrome-extension://)'], ['否', 'No'],
    ['自动检测', 'Auto detect'], ['已就绪', 'Ready'], ['需下载', 'Needs download'], ['下载中', 'Downloading'], ['不支持', 'Unsupported'],
    ['下载模型', 'Download model'], ['无需模型', 'No model needed'], ['重试', 'Retry'], ['已保存', 'Saved'], ['下载中…', 'Downloading…'],
    ['重新下载', 'Download again'], ['已全部下载', 'All downloaded'], ['重新下载失败项', 'Retry failed items'], ['待下载', 'Pending download'],
    ['失败', 'Failed'], ['已完成', 'Completed'], ['正在准备', 'Preparing'], ['缓存统计不可用', 'Cache statistics unavailable'], ['清空失败', 'Clear failed'],
    ['缓存已在下方关闭：不会读写，也不会淘汰已有条目。', 'Cache is disabled below: existing entries will not be read, written, or evicted.'],
    ['安全上下文', 'Secure context'], ['浏览器', 'Browser'], ['环境检测', 'Environment'], ['语言模型', 'Language models'],
    ['翻译缓存', 'Translation cache'], ['翻译偏好', 'Translation preferences'], ['高级', 'Advanced'], ['界面语言', 'Interface language'],
    ['简体中文', 'Simplified Chinese'], ['繁體中文', 'Traditional Chinese'], ['中文', 'Chinese'], ['语言检测', 'Language detection'],
    ['翻译当前页面', 'Translate this page'], ['恢复原文', 'Restore original'], ['缺少语言模型', 'Missing language models'], ['未就绪', 'Not ready'],
    ['去设置页下载', 'Download in settings'], ['读取页面语言…', 'Reading page language…'], ['展示模式', 'Display mode'], ['沉浸式', 'Immersive'],
    ['双语对照', 'Bilingual'], ['划词保护', 'Selection protection'], ['偏好设置与模型管理', 'Preferences & model management'],
    ['没有可翻译的内容', 'There is no translatable content'], ['页面已是目标语言', 'The page is already in the target language'], ['翻译失败', 'Translation failed'],
    ['正在准备中，请稍后再切换模式', 'Preparing, please try switching modes again shortly'], ['正在收集可翻译段落…', 'Collecting translatable text…'],
    ['未找到当前标签页', 'No active tab found'], ['读取当前标签页失败', 'Failed to read the active tab'], ['面板初始化失败，请重新打开', 'Panel initialization failed, please reopen it'],
    ['正在打开设置页…', 'Opening settings…'], ['请点击页面右下角的提示条启用模型，翻译会自动重试。', 'Click the prompt at the bottom right of the page to enable the model; translation will retry automatically.'],
    ['将在设置页打开下载列表。', 'The download list will open in settings.'], ['无法读取页面地址，仍可尝试注入', 'Cannot read the page address; injection can still be attempted'],
    ['Chrome 应用商店禁止扩展注入脚本', 'The Chrome Web Store does not allow extensions to inject scripts'], ['本地文件（需开启「允许访问文件网址」）', 'Local file (enable “Allow access to file URLs”)'],
    ['系统页面或扩展页面不支持翻译', 'System and extension pages cannot be translated'], ['请换一个普通网页后重试', 'Try again on a regular web page'],
    ['页面不是目标语言时自动打开面板', 'Open the panel automatically when the page is not in the target language']
  ];

  const originalText = new WeakMap();
  let observer = null;
  let translating = false;

  function replaceLegacyText(value, language) {
    if (language !== 'en' || typeof value !== 'string') return value;
    let result = value;
    for (const [from, to] of LEGACY_REPLACEMENTS) result = result.split(from).join(to);
    return result;
  }

  function translateLegacy(root, language) {
    if (!root || typeof document === 'undefined') return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) nodes.push(node);
    translating = true;
    for (const textNode of nodes) {
      if (textNode.parentElement && textNode.parentElement.closest('[data-i18n]')) continue;
      const entry = originalText.get(textNode);
      const current = textNode.nodeValue;
      const base = entry && current === entry.translated ? entry.original : current;
      if (!entry || current !== entry.translated) originalText.set(textNode, { original: base, translated: current });
      const next = language === 'en' ? replaceLegacyText(base, language) : base;
      const state = originalText.get(textNode);
      state.translated = next;
      if (current !== next) textNode.nodeValue = next;
    }
    translating = false;
  }

  function isChineseUser() {
    const nav = typeof navigator === 'object' && navigator ? navigator : {};
    const locales = Array.isArray(nav.languages) && nav.languages.length
      ? nav.languages
      : [nav.language || ''];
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
    translateLegacy(root || document, lang);
    if (!observer && typeof MutationObserver === 'function' && root === document) {
      observer = new MutationObserver(() => {
        if (!translating) translateLegacy(document, CLT.currentLanguage);
      });
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
    }
  }

  CLT.I18N = Object.freeze({ t, apply, isChineseUser, normalize });
  CLT.currentLanguage = 'en';
  CLT.getDefaultUiLanguage = () => isChineseUser() ? 'zh' : 'en';
})();
