/**
 * 语言标签规范化
 *
 * 三件事必须在调用引擎前做对：
 * 1. UI 用语义化标签（zh-Hans），API 只认 zh / zh-Hant —— 必须映射；
 * 2. 区域变体（en-US、en-GB）要折叠成基础语言（en）；
 * 3. 引擎不支持的语言要提前判定为 null，不要丢给 API 去撞 NotImplementedError。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;

  /** Chrome Translator / LanguageDetector 当前支持的语言（BCP 47 主标签） */
  const API_LANGS = new Set([
    'ar', 'bg', 'bn', 'cs', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'he', 'hi', 'hr',
    'hu', 'id', 'it', 'ja', 'kn', 'ko', 'lt', 'mr', 'nl', 'no', 'pl', 'pt', 'ro', 'ru',
    'sk', 'sl', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'vi', 'zh', 'zh-Hant'
  ]);

  /**
   * 任意语言标签 -> 引擎可接受的标签，无法映射时返回 null
   * @param {string} input
   * @returns {string|null}
   */
  function toApiCode(input) {
    if (typeof input !== 'string') return null;
    const raw = input.trim().replace(/_/g, '-');
    if (!raw) return null;

    const lower = raw.toLowerCase();
    if (lower === 'auto' || lower === 'und' || lower === 'unknown') return null;

    if (lower === 'zh-hant' || /^zh-(tw|hk|mo|hant)/.test(lower)) return 'zh-Hant';
    if (lower === 'zh' || /^zh-(cn|sg|my|hans)/.test(lower)) return 'zh';

    const primary = lower.split('-')[0];
    if (primary === 'zh') return 'zh';
    if (primary === 'iw') return 'he'; // 旧标签
    if (primary === 'in') return 'id';
    if (primary === 'nb' || primary === 'nn') return 'no';

    return API_LANGS.has(primary) ? primary : null;
  }

  /** 引擎返回的标签 -> UI 使用的语义化 code */
  function toUiCode(apiCode) {
    if (typeof apiCode !== 'string') return 'und';
    const code = toApiCode(apiCode);
    if (code === 'zh') return 'zh-Hans';
    return code || 'und';
  }

  function isSupported(code) {
    return toApiCode(code) !== null;
  }

  function isSameLanguage(a, b) {
    const left = toApiCode(a);
    const right = toApiCode(b);
    return left !== null && left === right;
  }

  /** 语言对的稳定键，用于实例池与后续缓存 */
  function pairKey(source, target) {
    const src = toApiCode(source);
    const tgt = toApiCode(target);
    return `${src || 'auto'}>${tgt || 'invalid'}`;
  }

  function label(code) {
    return CLT.getLanguage(toUiCode(code)).label;
  }

  /** 供 Options 的模型面板使用：可选的具体语言（不含 auto） */
  function selectableCodes() {
    return CLT.LANGUAGES.map((item) => item.code);
  }

  CLT.lang = Object.freeze({
    API_LANGS,
    toApiCode,
    toUiCode,
    isSupported,
    isSameLanguage,
    pairKey,
    label,
    selectableCodes
  });
})();
