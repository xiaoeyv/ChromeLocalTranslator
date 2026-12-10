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

  /** 假名 / 谚文：用来把「汉字共享」的 zh 与 ja、以及韩文区分开 */
  const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff]/;
  const HANGUL_RE = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;

  /**
   * 目标文字占比达到该比例即认为"这段已经是目标语言"
   * 与 SCRIPT_MIN_RATIO 对齐：低于 40% 的混排不能再算"已经是目标语言"，
   * 否则「中文夹大量英文」会被整段跳过。
   */
  const SCRIPT_MIN_RATIO = 0.4;
  const TARGET_SCRIPT_RATIO = SCRIPT_MIN_RATIO;

  /**
   * 目标语言是否有可判定的文字（返回语言族，如 'zh' / 'ja'；拉丁语系返回 null）
   * 用来判断"能否只靠文字就把外语单元挑出来"
   */
  function scriptedTarget(target) {
    const api = toApiCode(target);
    if (!api) return null;
    const family = api.split('-')[0].toLowerCase();
    return TARGET_SCRIPT[family] ? family : null;
  }

  /**
   * 这段文本是否已经是目标语言（廉价启发式，不调用模型）
   *
   * 为什么需要它：整页翻译的语言判定是**页面级**的（取前几段做样本），
   * 混合语言页面里那些「本来就是中文」的段落仍会进模型，被"再创作"一遍；
   * 用户把源语言写死成 en 时更明显。这里按文字占比逐段兜一层。
   *
   * 注意：zh 与 ja 共用汉字，必须用假名做反向排除：
   * - 目标 zh：出现假名/谚文 → 不是中文（日文段落不能被判成"已是中文"）；
   * - 目标 ja：没有假名 → 不是日文（纯汉字不能当作"已是日文"）。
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
    if (family === 'zh' && (KANA_RE.test(value) || HANGUL_RE.test(value))) return false;
    if (family === 'ja' && !KANA_RE.test(value)) return false;

    const compact = value.replace(/\s+/g, '');
    if (!compact) return false;

    const hits = (compact.match(pattern) || []).length;
    return hits / compact.length >= TARGET_SCRIPT_RATIO;
  }

  /** 供 Options 的模型面板使用：可选的具体语言（不含 auto） */
  function selectableCodes() {
    return CLT.LANGUAGES.map((item) => item.code);
  }

  /* ---------- 按文字种类判语言（检测置信度不足时的确定性兜底） ---------- */

  const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

  /**
   * 只在单一语言中使用的文字
   * 故意不含 Cyrillic（ru / uk / bg 无法靠字符区分）与拉丁（en/fr/de/es 更不可能）
   */
  const UNIQUE_SCRIPTS = [
    { pattern: /[\u0370-\u03ff]/g, lang: 'el' },
    { pattern: /[\u0590-\u05ff]/g, lang: 'he' },
    { pattern: /[\u0600-\u06ff]/g, lang: 'ar' },
    { pattern: /[\u0e00-\u0e7f]/g, lang: 'th' },
    { pattern: /[\u0900-\u097f]/g, lang: 'hi' },
    { pattern: /[\u0980-\u09ff]/g, lang: 'bn' },
    { pattern: /[\u0b80-\u0bff]/g, lang: 'ta' },
    { pattern: /[\u0c00-\u0c7f]/g, lang: 'te' },
    { pattern: /[\u0c80-\u0cff]/g, lang: 'kn' }
  ];

  /**
   * 按文字种类推断语言（返回 API 标签，判不出时返回 null）
   *
   * 依据是"文字本身就是语言证据"：假名几乎只出现在日文，谚文只用于韩文，
   * 希腊/希伯来/阿拉伯/泰/天城文各自唯一。汉字除外——日文也会用汉字，
   * 所以先看假名，有假名一律判 ja；纯汉字才判 zh。
   *
   * 这是确定性规则，不是"猜"：判不出就返回 null，交给上层继续降级。
   */
  function scriptLanguage(text) {
    const value = typeof text === 'string' ? text : '';
    if (!value.trim()) return null;

    if (KANA_RE.test(value)) return 'ja';
    if (HANGUL_RE.test(value)) return 'ko';

    const visible = value.replace(/\s+/g, '');
    if (!visible) return null;

    const han = (visible.match(HAN) || []).length;
    if (han / visible.length >= SCRIPT_MIN_RATIO) return 'zh';

    for (const item of UNIQUE_SCRIPTS) {
      const hits = (visible.match(item.pattern) || []).length;
      if (hits / visible.length >= SCRIPT_MIN_RATIO) return item.lang;
    }

    return null;
  }

  CLT.lang = Object.freeze({
    API_LANGS,
    toApiCode,
    toUiCode,
    isSupported,
    isSameLanguage,
    looksLikeTarget,
    scriptedTarget,
    pairKey,
    label,
    selectableCodes,
    scriptLanguage
  });
})();
