/**
 * DOM 判断规则库（纯函数 / 只读 DOM，不产生副作用）
 * Phase 4 的遍历与分块全部基于这里的规则，所以提前放在 Phase 1 并保持可单测。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;

  /**
   * 硬跳过：这些子树既不插入译文，也不做原地替换
   * 注意 button 不在此列——按钮文案要「原地替换」，见 isControlRegion
   */
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE',
    'SVG', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'TRACK',
    'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'OPTGROUP', 'DATALIST',
    'PRE', 'CODE', 'KBD', 'SAMP', 'VAR',
    // Google 的整页翻译同样把这些当边界：WBR 无文本；MAP/PARAM 是嵌入内容；
    // RUBY/RT/RP 是注音，翻译会破坏读音与排版
    'WBR', 'MAP', 'PARAM', 'RUBY', 'RT', 'RP',
    // MathJax v3 的输出根节点：内部结构里的 mrow/mi/mo 文本不是自然语言
    'MJX-CONTAINER',
    // 相对时间（GitHub 等站点用自定义元素）：翻出来既生硬又和双语对照搅在一起
    'RELATIVE-TIME'
  ]);

  /** 硬跳过（标签 + 属性 + 类名），由 SKIP_TAGS 派生，避免两处维护 */
  const SKIP_SELECTOR = [
    ...Array.from(SKIP_TAGS, (tag) => tag.toLowerCase()),
    '[translate="no"]',
    '.notranslate',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
    '[data-clt]',
    '[popover]',
    '[role="tooltip"]',
    // 公式容器：i 标志同时覆盖 .math / .MathJax / .katex 及其变体
    '[class*="math" i]',
    '.katex'
  ].join(',');

  const URL_LIKE = /^(https?:\/\/|ftp:\/\/|www\.)\S+$/i;
  const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const VERSION_LIKE = /^v?\d+(\.\d+){1,3}([-+][\w.]+)?$/i;
  /** 电商价格（Tokopedia: "Rp 129.000"）：含字母但翻了没有意义，白送模型请求 */
  const PRICE_LIKE = /^(?:Rp|IDR|\$|€|£|¥|USD)\s?[\d.,]+(?:\s?(?:,-|off|diskon|promo))?$/i;
  const HASH_LIKE = /^[0-9a-f]{7,64}$/i;
  const PATH_LIKE = /^(\/|\.\/|\.\.\/|~\/|[A-Za-z]:\\)[\w\-./\\]*$/;
  const HAS_LETTER = /\p{L}/u;

  /**
   * 纯分隔符 / 装饰符号（对齐 Google 的 Rv 正则）
   *
   * 面包屑的 "/"、表格的 "|"、引用块的 "« »"、项目符号 "·" 都经常被拆成独立文本节点。
   * 它们没有任何语义，送进本地模型只会白烧一次推理，还会污染译文顺序。
   */
  const SEPARATOR_ONLY = /^[|\uff5c\/\uff0f\u00b7\u30fb\u2022>\uff1e\u00ab\u00bb\u2039\u203a\s]+$/;

  function isSeparatorOnly(text) {
    return typeof text === 'string' && SEPARATOR_ONLY.test(text);
  }

  /**
   * 文件名（带已知扩展名）：翻译它只会得到"隐私.md"这种不自然的结果
   * 用扩展名白名单而不是"含点即算"，避免把 "This is a sentence." 误判成文件名
   */
  const FILE_EXT = [
    'md', 'markdown', 'json', 'jsonc', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'scss', 'sass', 'less',
    'html', 'htm', 'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'lock', 'txt', 'log', 'env',
    'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php',
    'sh', 'bash', 'zsh', 'bat', 'ps1', 'svg', 'png', 'jpe?g', 'gif', 'webp', 'ico',
    'pdf', 'zip', 'gz', 'tar', 'xz', 'mp[34]', 'wav', 'wasm'
  ].join('|');
  const FILE_LIKE = new RegExp(`^[\\w$][\\w$.-]*\\.(?:${FILE_EXT})$`, 'i');

  /**
   * 短标识（zh-Hans、data-component、relative-time、UTF-8…）
   *
   * 注意：连字符自然语言词组（state-of-the-art / up-to-date）不能在这里被误伤。
   * 识别办法：所有分段都在常见英文词表里，才当作自然语言放行；
   * 只要有一段是技术写法（zh、Hans、UTF、8、data-component 的 component），仍是标识符。
   */
  const IDENTIFIER_LIKE = /^[A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)+$/;
  const HYPHEN_NATURAL_WORDS = new Set([
    'a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'state', 'art', 'up', 'date',
    'well', 'known', 'real', 'time', 'full', 'stack', 'open', 'source', 'long', 'term',
    'high', 'low', 'performance', 'non', 'standard', 'user', 'friendly', 'based', 'first',
    'last', 'one', 'two', 'three', 'self', 'driven', 'depth', 'cross', 'platform', 'multi',
    'level', 'part', 'energy', 'star', 'ray', 'mail', 'world', 'class', 'life', 'size', 'data',
    // 常见正文复合词：allowlist 只覆盖自然语言，技术写法（zh-Hans/data-component）仍被保护
    'language', 'powered', 'ai', 'end', 'hosted', 'native', 'cloud', 'centric', 'aware',
    'ready', 'grade', 'scale', 'oriented', 'side', 'step', 'stage', 'all', 'out', 'off',
    'by', 'read', 'write', 'running', 'built', 'made', 'free', 'co', 'op'
  ]);

  function isHyphenNaturalPhrase(token) {
    const parts = String(token).split('-');
    if (parts.length < 2) return false;
    return parts.every((part) => part && HYPHEN_NATURAL_WORDS.has(part.toLowerCase()));
  }

  /** 连续大写缩写（API / GPU / OK / AI），2~6 个字母 */
  const ABBREV_LIKE = /^[A-Z]{2,6}$/;
  /** 驼峰 / 混合大小写标识符：aB（getUserName、iOS）或 XMLH（XMLHttpRequest） */
  const CAMEL_LIKE = /^[A-Za-z0-9]*(?:[a-z][A-Z]|[A-Z]{2,}[a-z])[A-Za-z0-9]*$/;
  /** 数字 + 常见单位；10ms、50MB、120px、3.14、100%、5s */
  const NUMBER_UNIT_LIKE = /^\d+(?:[.,]\d+)*(?:\s?)(?:%|ms|s|sec|px|em|rem|vh|vw|pt|kb|mb|gb|tb|hz|khz|k|m|g|kg|km|cm|mm|°c|°f)$/i;
  /**
   * 双点路径 / 相对路径符号串：foo..bar、src/../config.json
   *
   * 注意 `\.\.` 必须跟着词字符：否则 "I tried again.. still" 这类正文会被当成路径。
   * 这条正则还会被 classifyText 用在整段文本上（只有不含空白时才生效，见下），
   * 所以必须只匹配真正的路径形态，不能匹配自然语言里的省略号。
   */
  const DOT_PATH_LIKE = /\.\.[\w.-]|\/[\w.-]*\.\.|(?:^|\s)[\w.-]+\/[\w.-]+$/;

  /**
   * token 级“保持原样”判定。返回原因表示应保护，null 表示可正常翻译。
   * 只用于**独立 token**：整句英文不会被它整段跳过，句内 token 走占位保护。
   */
  function protectedTokenReason(raw) {
    if (typeof raw !== 'string') return null;
    const token = raw.trim().replace(/[.,;:!?)\]}]+$/u, '');
    if (!token) return null;
    // 句内 URL / 邮箱：翻译它们只会把地址改坏，必须原样保留
    if (URL_LIKE.test(token)) return 'url';
    if (EMAIL_LIKE.test(token)) return 'email';
    if (DOT_PATH_LIKE.test(token)) return 'path';
    if (ABBREV_LIKE.test(token)) return 'abbrev';
    if (CAMEL_LIKE.test(token)) return 'camel';
    if (NUMBER_UNIT_LIKE.test(token)) return 'unit';
    if (IDENTIFIER_LIKE.test(token) && !isHyphenNaturalPhrase(token)) return 'identifier';
    return null;
  }

  /** 把文本里的受保护 token 换成占位符；返回替换后的文本与占位映射 */
  function protectTextTokens(text, makePlaceholder) {
    const source = typeof text === 'string' ? text : '';
    const entries = [];
    // 整段没有小写字母时（SIGN IN / NEW ARRIVALS / GET STARTED），全大写词是正文，
    // 不是缩写。继续按 abbrev 保护会把整句冻成占位符，译文原样返回（等于没翻）。
    const hasLowercase = /[a-z]/.test(source);
    const replaced = source.replace(/[A-Za-z0-9_][A-Za-z0-9_./\\:@%+=?&#~-]*/gu, (token) => {
      const reason = protectedTokenReason(token);
      if (!reason) return token;
      if (reason === 'abbrev' && !hasLowercase) return token;
      const id = entries.length + 1;
      const placeholder = makePlaceholder(id);
      entries.push({ id, placeholder, original: token, reason });
      return placeholder;
    });
    return { text: replaced, entries };
  }

  /**
   * 内联元素占位符（整句组专用）。用私有区字符，且编号段与 protectTextTokens
   * 的 \uE000…\uE001 分开，避免两套占位互相替换。
   */
  function makeInlinePlaceholder(id) {
    return `\uE100${id}\uE101`;
  }

  /**
   * 文本节点之间的分隔占位符（整句连译专用）。
   *
   * Google 桌面翻译把同一块里的文本节点包成 <a data-i=N> 再整段送翻，
   * 译文回来时按 data-i 写回原节点；本地 Translate API 只吃纯文本，
   * 因此用一段独立的私有区标记承担同样的职责：模型看得到完整句子与词序，
   * 我们按标记把译文片段贴回对应文本节点，链接/强调标签原位不动。
   *
   * 编号段 \uE200…\uE201 与 token 保护、跳过元素占位符都错开。
   */
  function makeRunSeparator(id) {
    return `\uE200${id}\uE201`;
  }

  /**
   * 按占位符把译文切成片段。占位符缺失或重复都视为模型改坏了结构，返回 null。
   * 片段数恒为 placeholders.length + 1。
   */
  function splitByPlaceholders(text, placeholders) {
    if (typeof text !== 'string' || !Array.isArray(placeholders)) return null;
    const parts = [];
    let rest = text;
    for (const placeholder of placeholders) {
      const at = rest.indexOf(placeholder);
      if (at < 0 || rest.indexOf(placeholder, at + placeholder.length) >= 0) return null;
      parts.push(rest.slice(0, at));
      rest = rest.slice(at + placeholder.length);
    }
    parts.push(rest);
    return parts;
  }

  /** 回填占位符；任何占位缺失/重复都返回 null，由调用方安全降级（不应用译文） */
  function restoreTextTokens(text, entries) {
    if (!Array.isArray(entries) || !entries.length) return text;
    if (typeof text !== 'string') return null;
    let output = text;
    for (const entry of entries) {
      const parts = output.split(entry.placeholder);
      if (parts.length !== 2) return null; // 缺失或被拆开/重复
      output = parts[0] + entry.original + parts[1];
    }
    return output;
  }

  /**
   * 日期格式模板：DD/MM/YYYY、yyyy-mm-dd、jj/mm/aaaa 等。
   * 这类 placeholder 含字母但没有任何可翻译语义，单独拦掉，避免无意义模型调用。
   */
  const DATE_TEMPLATE_LIKE =
    /^(?:(?:dd+|mm+|yy+|yyyy+|jj+|aa+|d{1,2}|m{1,2}|y{2,4})(?:[\/.\-\s]+|$))+$/i;

  function isDateFormatTemplate(raw) {
    return typeof raw === 'string' && DATE_TEMPLATE_LIKE.test(raw.trim());
  }

  /**
   * NodeList / HTMLCollection → 真数组
   *
   * 真实 DOM 的 childNodes / children 没有 filter / some / map，
   * 只有索引和 length；测试桩用的是真数组，必须统一转成数组才能两端一致。
   */
  function toArray(value) {
    if (!value) return [];
    if (Array.isArray(value)) return value;
    return Array.prototype.slice.call(value);
  }

  /**
   * 数学表达式判定
   *
   * 背景：放开行内 <span> 收集后，公式被 <var> 切成 "poly(" / ") log(" / "O(" 这类碎片，
   * 它们含字母、长度够 2，旧规则会当普通句子送翻 —— 于是 poly→聚、log→日志。
   * 这里用「标记必须全是数学记号」来识别：函数名 / 短变量 / 数字 / 运算符，
   * 只要出现一个普通英文单词（running、time…）就放弃，绝不误杀整句自然语言。
   */
  const MATH_FUNC_RE = /^(?:poly|polylog|log|ln|lg|exp|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|max|min|argmax|argmin|sup|inf|lim|Pr|E|Var|det|tr|rank|deg|dim|gcd|mod|sgn|sqrt|O|o|Θ|Ω|θ|ω|Γ|Δ|Σ|Π)$/i;
  /** 单字母变量（含希腊字母）可带一个下标/上标/数字：n、k、x₁、α² */
  const SHORT_VAR_RE = /^[A-Za-z\u0370-\u03FF][\u2080-\u209F\u2070-\u207F\d]?$/u;
  /** 连续希腊变量：αβγ、λμν —— 排除常见希腊语虚词，避免误杀希腊语正文 */
  const GREEK_VAR_CLUSTER_RE = /^[αβγδθλμπρστφχψω]{2,5}$/u;
  const GREEK_WORD_STOP = new Set(['και', 'για', 'ναι', 'οχι', 'τοτε', 'εδω', 'επι', 'απο', 'προς']);
  /** 出现在公式语境里的常见虚词，不能当变量放行 */
  const MATH_STOPWORDS = new Set(['is', 'of', 'to', 'in', 'as', 'at', 'by', 'or', 'and', 'an', 'so', 'no', 'be', 'do', 'on', 'up', 'it', 'we', 'not', 'if', 'iff']);
  /**
   * 结构符：有它才可能是公式，避免把 "is (n)" 这类短句误判成表达式。
   * 包含 U+2212 减号、Unicode 上下标、组合音标（x̄），以及逻辑/集合/微积分算子。
   */
  const MATH_STRUCT_RE = /[()\[\]{}<>=+*/^|~−\-_≠≤≥≈≡∼∝⊕⊗⊙×÷·∙±∓∑∏∫∂∇∞∈∉⊂⊃⊆⊇∪∩∅∧∨¬∀∃→⇒⇔⟨⟩‖√∜∛\u2080-\u209F\u2070-\u207F\u00B2\u00B3\u00B9\u0300-\u036F]/u;
  /** 归一化时要抹掉的标记：它们只提供"这是公式"的信号，不构成 token */
  const MATH_MARK_RE = /[\u2080-\u209F\u2070-\u207F\u00B2\u00B3\u00B9\u0300-\u036F_]/gu;

  function isMathToken(token) {
    if (/^\d+$/u.test(token)) return true;
    if (MATH_FUNC_RE.test(token)) return true;
    const lower = token.toLowerCase();
    if (MATH_STOPWORDS.has(lower)) return false;
    if (SHORT_VAR_RE.test(token)) return true;
    if (/^[a-z]{2}$/u.test(token)) return true; // dx、dy、ab 这类微分/乘积变量
    if (GREEK_VAR_CLUSTER_RE.test(token) && !GREEK_WORD_STOP.has(lower)) return true;
    // iπ、δx 这类拉丁+希腊混合的短变量簇（必须含希腊字母，避免把 "The" 当变量）
    if (/^[A-Za-z\u0370-\u03FF]{2,3}$/u.test(token) && /[\u0370-\u03FF]/u.test(token) && !GREEK_WORD_STOP.has(lower)) {
      return true;
    }
    // 2k、3n 这类系数+变量
    const coeff = /^(\d{1,3})([A-Za-z\u0370-\u03FF])$/u.exec(token);
    if (coeff) return isMathToken(coeff[2]);
    return false;
  }

  function isMathExpression(raw) {
    if (typeof raw !== 'string') return false;
    const text = raw.trim();
    if (!text || text.length > 200) return false;
    // 纯字母连字符词组是自然语言（co-op / multi-language），不是变量差
    if (/^[A-Za-z]{2,}(?:-[A-Za-z]{2,})+$/u.test(text)) return false;
    const hasStruct = MATH_STRUCT_RE.test(text);

    // 下标/上标/组合符抹成空格：x₁₂→x、log_2→log 2、f⁻¹→f
    const tokens = text.replace(MATH_MARK_RE, ' ').match(/[\p{L}\p{N}_]+/gu) || [];
    if (!tokens.length) return hasStruct; // 纯符号串（∑≤∞ 之类）
    // 没有结构符时只放行「变量簇」：αβγ、λμ、iπ 这类连写变量；
    // 纯英文词（The / Privacy / Use）绝不在这里放行。
    if (!hasStruct) {
      return tokens.every((token) => {
        const lower = token.toLowerCase();
        if (MATH_STOPWORDS.has(lower) || GREEK_WORD_STOP.has(lower)) return false;
        if (GREEK_VAR_CLUSTER_RE.test(token)) return true;
        if (/^[A-Za-z\u0370-\u03FF]{2,3}$/u.test(token) && /[\u0370-\u03FF]/u.test(token)) return true;
        return false;
      });
    }
    return tokens.every(isMathToken);
  }

  /** @returns {string|null} 命中的跳过原因，null 表示可翻译 */
  function getSkipReason(element) {
    if (!element || typeof element.closest !== 'function') return 'no-element';
    let hit = null;
    try {
      hit = element.closest(SKIP_SELECTOR);
    } catch {
      return 'selector-error';
    }
    if (!hit) return null;
    // translate="yes"/.translate 可以重新开启被 translate="no" 关掉的子树
    if (!hasBlockedAncestor(element)) return null;
    const tag = hit.tagName ? hit.tagName.toLowerCase() : 'node';
    return `blocked:<${tag}>`;
  }

  /**
   * @param {string} raw 文本节点内容
   * @param {{minChars?: number}} [options]
   * @returns {string|null} 跳过原因；null 表示值得翻译
   */
  function classifyText(raw, options) {
    const minChars = options && Number.isInteger(options.minChars) ? options.minChars : 2;
    if (typeof raw !== 'string') return 'not-string';

    const text = raw.trim();
    if (!text) return 'empty';
    // 纯分隔符（"/" "|" "·" "« »"…）：没有语义，别白送一次模型推理
    if (SEPARATOR_ONLY.test(text)) return 'separator';
    if (text.length < minChars) return 'too-short';
    // 100% 这类无字母单位组合要在 no-letter 之前归到 unit
    const earlyTokenReason = protectedTokenReason(text);
    if (earlyTokenReason === 'unit') return earlyTokenReason;
    if (!HAS_LETTER.test(text)) return 'no-letter';
    if (isMathExpression(text)) return 'math';
    if (URL_LIKE.test(text)) return 'url';
    if (EMAIL_LIKE.test(text)) return 'email';
    if (VERSION_LIKE.test(text)) return 'version';
    if (PRICE_LIKE.test(text)) return 'price';
    if (HASH_LIKE.test(text)) return 'hash';
    if (PATH_LIKE.test(text)) return 'path';
    if (FILE_LIKE.test(text)) return 'filename';
    /**
     * token 级规则只适用于"整段就是一个 token"。
     *
     * 含空白时绝不能套用：`\.\.`、结尾 `word/word` 这类判断是为单个标识符写的，
     * 用在整句上会把 "Please read policies.google.com/terms"、
     * "I tried again.. still the same error" 判成路径而整段不翻。
     */
    const tokenReason = /\s/.test(text) ? null : protectedTokenReason(text);
    if (tokenReason) return tokenReason;
    if (isDateFormatTemplate(text)) return 'date-template';
    return null;
  }

  function isTranslatableText(raw, options) {
    return classifyText(raw, options) === null;
  }

  /**
   * 永不进入、永不翻译的子树（块级）
   * 说明：行内标签（code/kbd/samp/var）不在此列——它们自身不作为翻译单元，
   * 但段落整体翻译时其文本会被带上（读起来才自然），因此不影响结构安全。
   */
  /** 可作为翻译单元的块级标签 */
  const BLOCK_TAGS = new Set([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH', 'DD', 'DT', 'CAPTION',
    'BLOCKQUOTE', 'FIGCAPTION', 'ADDRESS', 'SUMMARY', 'DETAILS', 'LABEL', 'LEGEND',
    'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'MAIN', 'NAV', 'FORM'
  ]);

  /** 这些容器里插入兄弟节点会破坏内容模型，只能插到末尾 */
  const INSERT_INSIDE_TAGS = new Set([
    'LI', 'TD', 'TH', 'DD', 'DT', 'CAPTION', 'SUMMARY', 'LABEL', 'LEGEND', 'FIGCAPTION'
  ]);

  /** 判断「单元内是否还有块级后代」用的选择器（有则说明它不是纯文本段，需继续下钻） */
  const BLOCK_DESC_SELECTOR = Array.from(BLOCK_TAGS, (tag) => tag.toLowerCase()).join(',');

  function isBlockLevel(tagName) {
    return typeof tagName === 'string' && BLOCK_TAGS.has(tagName.toUpperCase());
  }

  /** @returns {'inside'|'sibling'} */
  function insertMode(tagName) {
    return INSERT_INSIDE_TAGS.has(String(tagName || '').toUpperCase()) ? 'inside' : 'sibling';
  }

  /**
   * 折叠空白并去首尾空格
   * @param {string} text
   * @param {{preserveNewlines?: boolean}} [options] 行内多行内容（含 <br>）需要保留换行时传 true
   */
  function normalizeText(text, options) {
    if (typeof text !== 'string') return '';
    const opts = options || {};

    if (!opts.preserveNewlines) return text.replace(/\s+/g, ' ').trim();

    return text
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
      .filter((line) => line.length > 0)
      .join('\n');
  }

  /**
   * 取文本时也不该读到的标签
   * = 硬跳过集合 + button（按钮文案是独立控件，不该并进周围段落）
   */
  const TEXT_SKIP_TAGS = new Set([...SKIP_TAGS, 'BUTTON']);

  /**
   * 取块内文本，把 <br> 变成换行符
   *
   * 为什么不能直接用 textContent：
   * 1. <br> 在 textContent 里**不产生任何字符**，"Line one<br>Line two" 会变成
   *    "Line oneLine two"——两个词直接粘连，模型既看不出换行也看不出分句；
   * 2. textContent 会把 <style>/<script> 里的 CSS、JSON 一起算进来。
   *    内联关键 CSS 很常见（如首页 <div><style>…</style>…</div>），
   *    一旦混进去，模型会把 CSS 属性名也翻成中文。
   *
   * 所以这里必须逐节点应用与收集阶段**同一套**跳过规则，而不是只认 data-clt。
   * 只做"分隔符"级别的修正，不试图让译文逐行对齐原文（响应式布局下不可靠）。
   */
  function textOfBlock(element) {
    if (!element) return '';

    let out = '';
    const walk = (node, enabled) => {
      if (!node) return;

      if (node.nodeType === 3) {
        if (enabled) out += node.nodeValue || '';
        return;
      }
      // ShadowRoot / DocumentFragment：自身没有标签，但子文本属于这个块
      if (node.nodeType === 11) {
        const shadowChildren = node.childNodes || [];
        for (let i = 0; i < shadowChildren.length; i += 1) walk(shadowChildren[i], enabled);
        return;
      }
      // 与 harvester 保持一致：open shadow root 内的正文也算这个块的文本
      if (node.shadowRoot) walk(node.shadowRoot, enabled);
      if (node.nodeType !== 1) return;
      if (node.tagName === 'BR') {
        if (enabled) out += '\n';
        return;
      }

      // 非渲染正文（style/script/svg/pre/code…）与控件标签：整棵不参与取文本
      if (TEXT_SKIP_TAGS.has(node.tagName)) return;
      // 其余硬跳过规则（translate=no / hidden / aria-hidden / popover / tooltip 类名 / 自身节点）
      const skip = shouldSkipElement(node);
      if (skip) {
        // translate="no" 容器里显式标了 translate="yes" 的子树仍算正文；
        // 容器自身的文本（以及未声明的后继文本）保持原文
        if (isTranslateOptOutSkip(skip) && hasTranslateOverride(node)) {
          const overridden = node.childNodes || [];
          for (let i = 0; i < overridden.length; i += 1) walk(overridden[i], false);
        }
        return;
      }

      const intent = translateIntentOf(node);
      const nextEnabled = intent === 'yes' ? true : intent === 'no' ? false : enabled;
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i += 1) walk(children[i], nextEnabled);
    };

    walk(element, true);
    return out;
  }

  /**
   * 元素自身的直接文本（只取直接子文本节点，不递归子元素）
   *
   * 语言判定专用：Reddit 这类混排段落会把大段英文放在 <a> 里，
   * 整段文本的汉字占比会被链接标签稀释（真实样本：整段 0.25、去掉链接后 0.95），
   * 使同一组同级 <p> 被判成不同语言。这里先取作者自己写的那部分文本。
   */
  function ownTextOf(element) {
    if (!element || !element.childNodes) return '';
    let out = '';
    const children = element.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      const node = children[i];
      if (node && node.nodeType === 3) out += node.nodeValue || '';
    }
    return normalizeText(out);
  }

  /* ---------- translate="yes" / .translate 局部覆写 ---------- */

  /** 元素自身的显式声明：'yes' / 'no' / null（未声明，继续看祖先） */
  function translateIntentOf(element) {
    if (!element || element.nodeType !== 1) return null;
    const attr = typeof element.getAttribute === 'function' ? element.getAttribute('translate') : null;
    const classList = element.classList;
    const hasClass = (name) =>
      !!classList && typeof classList.contains === 'function' && classList.contains(name);
    if (hasClass('notranslate') || attr === 'no') return 'no';
    if (hasClass('translate') || attr === 'yes') return 'yes';
    return null;
  }

  /**
   * 最近一次显式声明（对齐 Google 的 cx/Uo：由内向外找第一个非空声明）。
   * 返回 'yes' / 'no' / null。
   */
  function resolveTranslateIntent(element) {
    let node = element;
    let guard = 0;
    while (node && node.nodeType === 1 && guard < 512) {
      const intent = translateIntentOf(node);
      if (intent) return intent;
      node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
      guard += 1;
    }
    return null;
  }

  /**
   * 子树里是否有显式 translate="yes" / .translate。
   *
   * 只用于决定"要不要继续下钻 translate=no 容器"——没有这个标记就没必要进去，
   * 避免为每个 notranslate 容器做整棵遍历。
   */
  function hasTranslateOverride(element) {
    if (!element || typeof element.querySelector !== 'function') return false;
    try {
      return !!element.querySelector('[translate="yes"], .translate');
    } catch (err) {
      return false;
    }
  }

  /** skipReason 是否只是 translate 关闭（这种可以被更近的 translate="yes" 覆写） */
  function isTranslateOptOutSkip(reason) {
    return reason === 'translate=no' || reason === 'notranslate';
  }

  /**
   * 命中点是否"仅仅"是 translate=no / .notranslate。
   * 同时命中其他硬规则（script/pre/code/隐藏/我们自己的节点）时不允许被覆写。
   */
  function isTranslateOptOutNode(element) {
    if (!element || element.nodeType !== 1) return false;
    const attr = typeof element.getAttribute === 'function' ? element.getAttribute('translate') : null;
    const className = typeof element.className === 'string' ? element.className : '';
    const hasOffClass = element.classList && typeof element.classList.contains === 'function'
      ? element.classList.contains('notranslate')
      : /\bnotranslate\b/.test(className);
    if (attr !== 'no' && !hasOffClass) return false;

    if (SKIP_TAGS.has(element.tagName)) return false;
    if (element.hasAttribute && (element.hasAttribute('data-clt') || element.hasAttribute('data-clt-state'))) {
      return false;
    }
    if (element.isContentEditable) return false;
    if (element.hidden) return false;
    if (element.hasAttribute && element.hasAttribute('popover')) return false;
    if (element.getAttribute && element.getAttribute('aria-hidden') === 'true') return false;
    if (className && SKIP_CLASS_RE.test(className)) return false;
    if (className && /math|katex/i.test(className)) return false;
    return true;
  }

  /** 元素到命中点（不含）之间是否有显式 translate="yes"；更近的 no 会先截断 */
  function hasTranslateYesBetween(element, hit) {
    let node = element;
    let guard = 0;
    while (node && node !== hit && guard < 512) {
      const intent = translateIntentOf(node);
      if (intent === 'yes') return true;
      if (intent === 'no') return false;
      node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
      guard += 1;
    }
    return false;
  }

  /**
   * 自身或任意祖先是否命中硬跳过
   *
   * 收集是从 body 自顶向下剪枝的，正常情况下祖先链已经干净；
   * 这层兜底是为了任何"从子树开始收集"的入口（动态内容、按节点补翻）
   * 都不会把 <style>/<code>/<template> 里的文本当正文。
   *
   * translate="no" / .notranslate 是**可覆写**的：更近的 translate="yes" / .translate
   * 重新开启翻译（Google 的 Uo/cx 同款语义）。但覆写不能突破硬跳过——
   * script/pre/code、隐藏节点、我们自己的译文节点永远不参与翻译。
   */
  function hasBlockedAncestor(element) {
    if (!element || typeof element.closest !== 'function') return false;
    let hit = null;
    try {
      hit = element.closest(SKIP_SELECTOR);
    } catch (err) {
      return false;
    }
    if (!hit) return false;
    if (!isTranslateOptOutNode(hit)) return true;
    // 文档根上的 translate="no" / .notranslate 只用于拒绝自动翻译，不阻断用户主动触发的整页翻译
    if (isPageRootElement(hit)) return false;
    if (!hasTranslateYesBetween(element, hit)) return true;

    // 覆写点之上仍可能有硬跳过标签（<pre translate="no"><span class="translate">）
    let node = hit;
    let guard = 0;
    while (node && guard < 512) {
      if (node.nodeType === 1) {
        if (SKIP_TAGS.has(node.tagName)) return true;
        // data-clt 是我们插入的译文节点（硬跳过）；data-clt-state 只是原文块的状态标记，
        // 不能作为祖先阻断条件，否则已翻容器里显式 translate="yes" 的子树会被误杀。
        if (node.hasAttribute && node.hasAttribute('data-clt')) return true;
        if (node.hidden) return true;
        if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return true;
        if (node.hasAttribute && node.hasAttribute('popover')) return true;
        const ns = node.namespaceURI;
        if (ns && ns !== 'http://www.w3.org/1999/xhtml') return true;
      }
      node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
      guard += 1;
    }
    return false;
  }

  /**
   * 页眉 / 导航区域（Google 的预热范围）
   *
   * 这些位置的译文与首屏同样重要：用户往下滚时顶栏仍固定在视口里。
   * 但 article/main/dialog 内部的 header 是正文标题栏，不当导航处理。
   */
  function isPrewarmRegion(element) {
    let node = element;
    let guard = 0;
    let sawHeader = false;
    while (node && node.nodeType === 1 && guard < 512) {
      const tag = String(node.tagName || '').toUpperCase();
      const role =
        typeof node.getAttribute === 'function'
          ? String(node.getAttribute('role') || '').toLowerCase()
          : '';
      if (tag === 'NAV' || role === 'navigation') return true;
      if (tag === 'HEADER' || role === 'banner') sawHeader = true;
      if (tag === 'ARTICLE' || tag === 'MAIN' || tag === 'DIALOG') return false;
      node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
      guard += 1;
    }
    return sawHeader;
  }

  /**
   * 按句子边界切分超长文本
   * @param {string} text
   * @param {number} maxChars
   * @returns {string[]}
   */
  function splitForTranslation(text, maxChars) {
    const limit = Math.max(80, Number.isInteger(maxChars) ? maxChars : 900);
    const source = typeof text === 'string' ? text : '';
    if (source.length <= limit) return source ? [source] : [];

    // 换行本身也是天然断点（来自 <br>），但不能把译文切碎到丢失语义
    const sentences = source.split(/(?<=[.!?。！？；;\n])\s+/);
    const parts = [];
    let buffer = '';

    const flush = () => {
      const value = buffer.trim();
      if (value) parts.push(value);
      buffer = '';
    };

    for (const sentence of sentences) {
      if (!sentence) continue;

      if (sentence.length > limit) {
        flush();
        let rest = sentence.trim();
        while (rest.length > limit) {
          let cut = rest.lastIndexOf(' ', limit);
          if (cut < limit * 0.5) cut = limit;
          parts.push(rest.slice(0, cut).trim());
          rest = rest.slice(cut).trim();
        }
        if (rest) parts.push(rest);
        continue;
      }

      if (`${buffer} ${sentence}`.trim().length > limit) {
        flush();
        buffer = sentence;
      } else {
        buffer = buffer ? `${buffer} ${sentence}` : sentence;
      }
    }
    flush();

    return parts;
  }

  /**
   * 交互类 ARIA role：这类容器整体是控件，译文走原地替换而不是双语插入
   * 只列语义明确的角色，不做站点黑名单
   */
  const CONTROL_ROLES = new Set([
    'navigation',
    'banner',
    'toolbar',
    'menu',
    'menubar',
    'tablist',
    'search',
    'button',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'switch'
  ]);

  /** 组件库在 DOM 上留下的明确标记（GitHub/Primer 风格），属于"控件"而非正文 */
  const CONTROL_COMPONENTS = new Set(['IconButton', 'Button', 'ActionMenu.Button']);

  /** 工具栏 / 按钮组 / 面包屑：语义上就是控件容器 */
  const CONTROL_CLASS_RE = /(toolbar|button-?group|breadcrumb)/i;

  /** 视觉隐藏 / 提示气泡 / 快捷键提示：翻译它们没有任何阅读价值，却会撑破布局 */
  const SKIP_CLASS_RE = /(tooltip|visually-?hidden|sr-only|screen-?reader|keybinding)/i;

  /** 正文区域：这些容器内部的 header/nav 属于内容（如文章标题栏），不应被当作站点导航跳过 */
  const CONTENT_REGION_SELECTOR = 'article, main, [role="main"], [role="article"], dialog, [role="dialog"]';

  function isInsideContentRegion(element) {
    if (!element || typeof element.closest !== 'function') return false;
    try {
      return !!element.closest(CONTENT_REGION_SELECTOR);
    } catch (err) {
      return false;
    }
  }

  /* ---------- 计算样式：单次遍历缓存 ---------- */

  /**
   * 一次 collect / 一次动态补翻内复用同一份计算样式。
   *
   * getComputedStyle 会强制样式解析与布局收敛，逐节点反复调用是大页面收集阶段最大的
   * 隐性开销之一。WeakMap 只在本次遍历存活，节点被框架回收时自动释放，不会泄漏。
   */
  function createStyleCache() {
    return typeof WeakMap === 'function' ? new WeakMap() : null;
  }

  function getStyleOf(element, cache) {
    if (!element || typeof globalThis.getComputedStyle !== 'function') return null;
    if (cache && typeof cache.get === 'function') {
      const cached = cache.get(element);
      if (cached) return cached;
    }
    let style = null;
    try {
      style = globalThis.getComputedStyle(element);
    } catch (err) {
      style = null;
    }
    if (style && cache && typeof cache.set === 'function') cache.set(element, style);
    return style;
  }

  /**
   * 展示类型：'inline' / 'block' / 'none'；取不到样式返回 null。
   *
   * 与 Google 的 Zv() 对齐：只有 display:inline / contents 当作行内级；
   * inline-block / inline-flex 仍是"行内级盒子"——插兄弟节点不会多占一行，
   * 也不该作为整段翻译单元，因此一并归到 inline。
   */
  function displayKind(element, cache) {
    const style = getStyleOf(element, cache);
    if (!style) return null;
    const display = String(style.display || '').trim().toLowerCase();
    if (!display) return null;
    if (display === 'none') return 'none';
    if (display === 'inline' || display === 'contents') return 'inline';
    if (display.indexOf('inline-') === 0) return 'inline';
    return 'block';
  }

  /**
   * 动态块级判定：优先用计算样式，取不到时回退静态标签表。
   *
   * 修复的真实误判：
   * - <div style="display:inline"> 被当成块级 → 硬塞一条块级译文，撑乱行内排版；
   * - <span style="display:block"> 被当成行内 → 段落被整段合译，块内结构丢失。
   */
  function isBlockLike(element, cache) {
    if (!element) return false;
    const tag = String(element.tagName || '').toUpperCase();
    // body/html 永远是遍历根，不能当成翻译单元：否则整页只有一个单元，
    // 译文会被插到 <html> 里成为 body 的兄弟节点（结构非法）。
    if (tag === 'BODY' || tag === 'HTML') return false;
    const kind = displayKind(element, cache);
    if (kind === 'none' || kind === 'inline') return false;
    if (kind === 'block') return true;
    return isBlockLevel(element.tagName);
  }

  /**
   * 预格式化容器（white-space: pre / pre-wrap / pre-line，或 <pre>）
   *
   * 这类块里的换行与空格本身是内容（代码、ASCII 图、歌词），必须整体当一个单元，
   * 不能按内联文本节点切碎，也不能因为内部有块级子元素就继续下钻。
   */
  function isPreformatted(element, cache) {
    if (!element) return false;
    if (String(element.tagName || '').toUpperCase() === 'PRE') return true;
    const style = getStyleOf(element, cache);
    if (!style) return false;
    const whiteSpace = String(style.whiteSpace || '').trim().toLowerCase();
    return whiteSpace.indexOf('pre') === 0;
  }

  /**
   * 子树里是否有"被 CSS 改成块级"的元素（<span style="display:block"> 之类）
   *
   * 只用 [style*="display"] 这一个选择器探测：静态标签表查不到这类改写，
   * 但逐个 querySelectorAll('*') 在大页面上又太贵。真实站点里 display 改写
   * 绝大多数都写在行内 style 上，这个折中覆盖面足够且几乎零成本。
   */
  function hasBlockLikeDescendant(element, cache) {
    if (!element || typeof element.querySelectorAll !== 'function') return false;
    let styled = [];
    try {
      styled = element.querySelectorAll('[style*="display"]');
    } catch (err) {
      return false;
    }
    for (let i = 0; i < styled.length; i += 1) {
      if (isBlockLike(styled[i], cache)) return true;
    }
    return false;
  }

  /**
   * 是否是「横向排列」的 flex / grid 容器
   *
   * 为什么重要：往横向 flex 行的子项之间插入块级译文，会凭空多出一个 flex item
   * ——顶栏、按钮组、指标卡这类布局会被直接撑开/换行。
   * 取不到样式（无 getComputedStyle 的环境）时返回 false，走保守的默认行为。
   */
  function isHorizontalContainer(element, cache) {
    const style = getStyleOf(element, cache);
    if (!style) return false;

    const display = String(style.display || '');
    if (display === 'flex' || display === 'inline-flex') {
      const direction = String(style.flexDirection || 'row');
      return direction === 'row' || direction === 'row-reverse';
    }
    if (display === 'grid' || display === 'inline-grid') {
      const columns = String(style.gridTemplateColumns || '').trim();
      if (!columns || columns === 'none') return false;
      return columns.split(/\s+/).length > 1;
    }
    return false;
  }

  /**
   * 插入模式
   * 标签决定基础模式；若父容器是横向 flex/grid，则强制改成"插到元素内部"——
   * 这样译文成为该 flex item 的块级子节点，整行结构不变，只是该格变高。
   */
  function insertModeFor(element, cache) {
    const base = insertMode(element.tagName);
    if (base === 'inside') return 'inside';

    const parent = element.parentElement;
    if (parent && isHorizontalContainer(parent, cache)) return 'inside';
    return 'sibling';
  }

  /**
   * 需要翻译的属性，与 Google 桌面翻译的取词列表一致：
   * title / alt / placeholder / aria-label / aria-placeholder /
   * aria-roledescription / aria-valuetext。
   * 这些属性是图标按钮、图片、表单控件唯一的可读文案，漏翻等于控件失去语义。
   */
  const ATTRIBUTE_NAMES = Object.freeze([
    'title',
    'alt',
    'placeholder',
    'aria-label',
    'aria-placeholder',
    'aria-roledescription',
    'aria-valuetext'
  ]);

  /**
   * 页面文档根（<html> / <body>）。
   *
   * 有些站点会在文档根上写 translate="no" / .notranslate 来阻止浏览器自动翻译
   * （Tokopedia 的 <html lang="id" translate="no"> 就是这种情况）。用户点击扩展按钮
   * 属于显式翻译请求，不能因为页面级 opt-out 就把整页判成不可翻译——否则全页兜底收集
   * 能翻、动态补翻却不能翻，两条链路行为不一致。只忽略文档根，后代元素上的
   * translate="no" / .notranslate 仍按原语义跳过。
   */
  function isPageRootElement(element) {
    if (!element || element.nodeType !== 1) return false;
    const tag = String(element.tagName || '').toUpperCase();
    return tag === 'HTML' || tag === 'BODY';
  }

  /**
   * 属性层面的跳过判定：不含 SKIP_TAGS，也不做可见性检查。
   * placeholder 收集要复用这套规则，但 INPUT/TEXTAREA 标签本身不能作为跳过理由。
   */
  function shouldSkipAttributes(element) {
    if (!element || element.nodeType !== 1) return 'not-element';
    // 只跳过「我们插入的译文节点」。data-clt-state 是打在**原文块**上的状态标记，
    // 它只说明"这块文字翻过"，不代表子树里没有新内容：电商卡片/信息流容器被动态
    // 追加节点或改写文字后，整棵剪枝会让新内容永远收不到。是否重复翻译由收集阶段
    // 的 isSkipped（isUnitHandled / staleBlockOwner）逐单元判定，不在这里整棵拦。
    if (element.hasAttribute('data-clt')) return 'ours';
    if (!isPageRootElement(element)) {
      if (element.getAttribute('translate') === 'no') return 'translate=no';
      if (element.classList && element.classList.contains('notranslate')) return 'notranslate';
    }
    if (element.isContentEditable) return 'editable';
    if (element.getAttribute('aria-hidden') === 'true') return 'aria-hidden';
    if (element.hidden) return 'hidden';
    if (element.hasAttribute('popover')) return 'popover';

    const className = typeof element.className === 'string' ? element.className : '';
    if (className && SKIP_CLASS_RE.test(className)) return 'ui-class';
    return null;
  }

  /**
   * 上标 / 下标是否处在公式语境
   *
   * 两类情况要跳过：
   * 1. 内部含 <var> / <math> 等数学节点（层级已经说明它是公式）；
   * 2. 自身文本是 poly(k) log(n)、O(log n) 这类表达式。
   *
   * 普通正文里的上标（如 "2<sup>nd</sup>"）文本不含数学结构符，不会被误杀。
   */
  function isMathScriptContext(element) {
    const tag = element && element.tagName;
    if (tag !== 'SUP' && tag !== 'SUB') return false;

    // 子标签判定：不依赖 querySelector / textContent，测试桩与真实 DOM 行为一致
    const stack = [(element.childNodes || [])];
    let own = '';
    while (stack.length) {
      const children = stack.pop();
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (!child) continue;
        if (child.nodeType === 3) {
          own += child.nodeValue || '';
          continue;
        }
        if (child.nodeType !== 1) continue;
        const childTag = String(child.tagName || '').toUpperCase();
        if (SKIP_TAGS.has(childTag)) return true;
        const className = typeof child.className === 'string' ? child.className : '';
        if (/math|katex/i.test(className)) return true;
        stack.push(child.childNodes || []);
      }
    }

    const text = normalizeText(own);
    if (!text) return false;
    if (MATH_FUNC_RE.test(text) || SHORT_VAR_RE.test(text)) return true;
    return isMathExpression(text);
  }

  /** 标签 / 属性层面的跳过判定（不含可见性检查，那一步单独做，因为它会触发布局） */
  function shouldSkipElement(element) {
    if (!element || element.nodeType !== 1) return 'not-element';

    // SVG / MathML 的 tagName 是小写且不在 SKIP_TAGS 里（HTML 解析下 SVG 根是 "svg"），
    // 只靠标签白名单会漏；命名空间是唯一可靠信号。测试桩没有该字段，按 HTML 处理。
    const ns = element.namespaceURI;
    if (ns && ns !== 'http://www.w3.org/1999/xhtml') return 'non-html';

    const tag = element.tagName;
    if (SKIP_TAGS.has(tag)) return `tag:${tag.toLowerCase()}`;
    if (isMathScriptContext(element)) return `math:${tag.toLowerCase()}`;
    const attrs = shouldSkipAttributes(element);
    if (attrs) return attrs;
    const className = typeof element.className === 'string' ? element.className : '';
    if (className && /math|katex/i.test(className)) return 'math-class';
    return null;
  }

  /**
   * 是否属于「控件 / 导航 / 短标签」区域
   *
   * 这些位置几乎都是横向排布 + 带链接/事件，不能插块级兄弟节点；
   * 沉浸式下走原地替换文本节点，双语模式下改为在控件内部插入行内译文（保留原文）。
   */
  function isControlRegion(element) {
    if (!element || element.nodeType !== 1) return false;

    const tag = element.tagName;
    if (tag === 'BUTTON') return true;

    if (tag === 'NAV' || tag === 'HEADER') {
      // 正文区域里的 header/nav 是内容（文章标题栏、目录），仍走双语插入
      return !isInsideContentRegion(element);
    }

    const role = String(element.getAttribute('role') || '').toLowerCase();
    if (role && CONTROL_ROLES.has(role)) return true;

    const component = element.getAttribute('data-component');
    if (component && CONTROL_COMPONENTS.has(component)) return true;

    const className = typeof element.className === 'string' ? element.className : '';
    if (className && CONTROL_CLASS_RE.test(className)) return true;

    return false;
  }

  /**
   * 短标签区域：文本很短、且内部含链接/按钮（面包屑、登录注册行、标签列表…）
   * 这类块级候选同样不适合双语插入。
   */
  function isShortLabelRegion(element, text) {
    const value = typeof text === 'string' ? text : '';
    if (!value) return false;
    if (value.length > 48) return false;
    if (value.split(/\s+/).filter(Boolean).length > 4) return false;
    if (typeof element.querySelector !== 'function') return false;
    try {
      return !!element.querySelector('a, button, [role="button"]');
    } catch (err) {
      return false;
    }
  }

  /* ---------- 同级项（一行/一组）的模式统一 ---------- */

  /** 同一行/同一列表里，短文本的判定阈值 */
  const GROUP_SHORT_CHARS = 60;
  const GROUP_SHORT_WORDS = 10;

  function isShortText(text) {
    const value = typeof text === 'string' ? text : '';
    if (!value) return true;
    if (value.length > GROUP_SHORT_CHARS) return false;
    return value.split(/\s+/).filter(Boolean).length <= GROUP_SHORT_WORDS;
  }

  /**
   * 给一组同级项（表格一行、列表、卡片行）统一决定渲染模式
   *
   * 为什么必须"整组一致"：同一行里左边单元格原地替换、右边单元格插一条块级译文，
   * 行高会被撑开、对齐被打乱，看起来像渲染出错。
   *
   * 判定顺序：
   * 1. 组内有控件/短标签项（导航风格）→ 全组原地替换；
   * 2. 全组都是短文本（表格/卡片这类密集数据）→ 全组原地替换；
   * 3. 只要有一项是真正的正文 → 全组双语插入（保留原文优先）。
   *
   * @param {{hasControl?:boolean, texts?:string[]}} input
   * @returns {'inplace'|'block'}
   */
  function electGroupMode(input) {
    const opts = input || {};
    const texts = Array.isArray(opts.texts) ? opts.texts : [];
    if (opts.hasControl) return 'inplace';
    if (texts.length > 0 && texts.every(isShortText)) return 'inplace';
    return 'block';
  }

  /**
   * 收集 document + 所有 open shadow root（closed root 浏览器不给访问，只能放弃）。
   * 恢复原文 / 样式清理必须跨 shadow 边界，否则组件库内部的 .clt-tr 会残留。
   *
   * 可选 onElement 回调在遍历每个元素时触发（包括 shadow 内元素），
   * 让调用方复刻同一次遍历登记候选宿主，不用为了找自定义元素再扫一遍 DOM。
   */
  function allRenderRoots(root, onElement) {
    const out = [];
    const start = root || (typeof document !== 'undefined' ? document : null);
    if (!start) return out;
    out.push(start);
    const notify = typeof onElement === 'function' ? onElement : null;
    const visited = typeof WeakSet === 'function' ? new WeakSet() : null;

    const visit = (element) => {
      if (!element) return;
      if (visited) {
        if (visited.has(element)) return;
        visited.add(element);
      }
      const children = element.children || [];
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (notify && child) {
          try {
            notify(child);
          } catch (err) {
            // 回调异常不影响渲染根枚举
          }
        }
        if (child && child.shadowRoot) {
          if (out.indexOf(child.shadowRoot) === -1) out.push(child.shadowRoot);
          // 组件套组件：shadow root 内部还可能挂着自己的 shadow root
          visit(child.shadowRoot);
        }
        visit(child);
      }
    };
    visit(start);
    // 有些 DOM 桩的 document 没有 children，用 documentElement 再兜一次
    if (start.documentElement && start.documentElement !== start) visit(start.documentElement);
    return out;
  }

  /** 跨 shadow root 的 querySelectorAll（只读，不改变节点） */
  function queryAllDeep(root, selector) {
    const out = [];
    for (const renderRoot of allRenderRoots(root)) {
      if (typeof renderRoot.querySelectorAll !== 'function') continue;
      const found = renderRoot.querySelectorAll(selector);
      for (let i = 0; i < found.length; i += 1) out.push(found[i]);
    }
    return out;
  }

  CLT.domRules = Object.freeze({
    toArray,
    allRenderRoots,
    queryAllDeep,
    SKIP_SELECTOR,
    SKIP_TAGS,
    TEXT_SKIP_TAGS,
    ATTRIBUTE_NAMES,
    hasBlockedAncestor,
    CONTROL_ROLES,
    CONTROL_COMPONENTS,
    BLOCK_TAGS,
    INSERT_INSIDE_TAGS,
    BLOCK_DESC_SELECTOR,
    getSkipReason,
    classifyText,
    isSeparatorOnly,
    protectedTokenReason,
    protectTextTokens,
    restoreTextTokens,
    makeInlinePlaceholder,
    makeRunSeparator,
    splitByPlaceholders,
    isMathExpression,
    isDateFormatTemplate,
    isTranslatableText,
    isBlockLevel,
    isBlockLike,
    isPreformatted,
    hasBlockLikeDescendant,
    createStyleCache,
    getStyleOf,
    insertMode,
    insertModeFor,
    isHorizontalContainer,
    isInsideContentRegion,
    isPrewarmRegion,
    isControlRegion,
    isShortLabelRegion,
    isShortText,
    electGroupMode,
    normalizeText,
    ownTextOf,
    textOfBlock,
    splitForTranslation,
    shouldSkipElement,
    shouldSkipAttributes,
    isPageRootElement,
    translateIntentOf,
    resolveTranslateIntent,
    hasTranslateOverride,
    isTranslateOptOutSkip
  });
})();
