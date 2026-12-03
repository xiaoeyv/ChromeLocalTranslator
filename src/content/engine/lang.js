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

  /**
   * 非拉丁文字的目标语言 → 文字区间
   * 只对这类语言启用"是否已是目标文字"的启发式：拉丁语言之间（en/fr/de…）靠字符集分不出来，
   * 硬猜会误杀，交给 LanguageDetector 与 isSameLanguage 处理。
   */
  const TARGET_SCRIPT = {
    zh: /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g,
    ja: /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff]/g,
    ko: /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/g,
    ru: /[\u0400-\u04ff]/g,
    uk: /[\u0400-\u04ff]/g,
    ar: /[\u0600-\u06ff]/g,
    he: /[\u0590-\u05ff]/g,
    th: /[\u0e00-\u0e7f]/g,
    hi: /[\u0900-\u097f]/g,
    mr: /[\u0900-\u097f]/g,
    bn: /[\u0980-\u09ff]/g,
    el: /[\u0370-\u03ff]/g,
    ta: /[\u0b80-\u0bff]/g,
    te: /[\u0c00-\u0c7f]/g,
    kn: /[\u0c80-\u0cff]/g
  };

  /** 目标文字占比达到该比例即认为"这段已经是目标语言" */
  const TARGET_SCRIPT_RATIO = 0.2;

  /**
   * 这段文本是否已经是目标语言（廉价启发式，不调用模型）
   *
   * 为什么需要它：整页翻译的语言判定是**页面级**的（取前几段做样本），
   * 混合语言页面里那些「本来就是中文」的段落仍会进模型，被"再创作"一遍；
   * 用户把源语言写死成 en 时更明显。这里按文字占比逐段兜一层。
   *
   * 局限：不区分简繁——目标 `zh` 时繁体段落也会被判定为"已是目标语言"。
   * 这是刻意的：宁可保留一段繁体，也不要让模型把中文重写一遍。
   */
  function looksLikeTarget(text, target) {
    const api = toApiCode(target);
    if (!api) return false;

    const family = api.split('-')[0].toLowerCase();
    const pattern = TARGET_SCRIPT[family];
    if (!pattern) return false;

    const value = typeof text === 'string' ? text : '';
    const compact = value.replace(/\s+/g, '');
    if (!compact) return false;

    const hits = (compact.match(pattern) || []).length;
    return hits / compact.length >= TARGET_SCRIPT_RATIO;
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
    looksLikeTarget,
    pairKey,
    label,
    selectableCodes
  });
})();
