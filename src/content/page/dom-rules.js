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
    '[role="tooltip"]'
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
   * 单个 token、含分隔符且无空格：这类是标识符而不是自然语言，翻译只会更糟
   */
  const IDENTIFIER_LIKE = /^[A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)+$/;

  /**
   * 日期格式模板：DD/MM/YYYY、yyyy-mm-dd、jj/mm/aaaa 等。
   * 这类 placeholder 含字母但没有任何可翻译语义，单独拦掉，避免无意义模型调用。
   */
  const DATE_TEMPLATE_LIKE =
    /^(?:(?:dd+|mm+|yy+|yyyy+|jj+|aa+|d{1,2}|m{1,2}|y{2,4})(?:[\/.\-\s]+|$))+$/i;

  function isDateFormatTemplate(raw) {
    return typeof raw === 'string' && DATE_TEMPLATE_LIKE.test(raw.trim());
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
    if (text.length < minChars) return 'too-short';
    if (!HAS_LETTER.test(text)) return 'no-letter';
    if (URL_LIKE.test(text)) return 'url';
    if (EMAIL_LIKE.test(text)) return 'email';
    if (VERSION_LIKE.test(text)) return 'version';
    if (PRICE_LIKE.test(text)) return 'price';
    if (HASH_LIKE.test(text)) return 'hash';
    if (PATH_LIKE.test(text)) return 'path';
    if (FILE_LIKE.test(text)) return 'filename';
    if (IDENTIFIER_LIKE.test(text)) return 'identifier';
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
    const walk = (node) => {
      if (!node) return;

      if (node.nodeType === 3) {
        out += node.nodeValue || '';
        return;
      }
      // ShadowRoot / DocumentFragment：自身没有标签，但子文本属于这个块
      if (node.nodeType === 11) {
        const shadowChildren = node.childNodes || [];
        for (let i = 0; i < shadowChildren.length; i += 1) walk(shadowChildren[i]);
        return;
      }
      // 与 harvester 保持一致：open shadow root 内的正文也算这个块的文本
      if (node.shadowRoot) walk(node.shadowRoot);
      if (node.nodeType !== 1) return;
      if (node.tagName === 'BR') {
        out += '\n';
        return;
      }

      // 非渲染正文（style/script/svg/pre/code…）与控件标签：整棵不参与取文本
      if (TEXT_SKIP_TAGS.has(node.tagName)) return;
      // 其余硬跳过规则（translate=no / hidden / aria-hidden / popover / tooltip 类名 / 自身节点）
      if (shouldSkipElement(node)) return;

      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i += 1) walk(children[i]);
    };

    walk(element);
    return out;
  }

  /**
   * 自身或任意祖先是否命中硬跳过
   *
   * 收集是从 body 自顶向下剪枝的，正常情况下祖先链已经干净；
   * 这层兜底是为了任何"从子树开始收集"的入口（动态内容、按节点补翻）
   * 都不会把 <style>/<code>/<template> 里的文本当正文。
   */
  function hasBlockedAncestor(element) {
    if (!element || typeof element.closest !== 'function') return false;
    try {
      return !!element.closest(SKIP_SELECTOR);
    } catch (err) {
      return false;
    }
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

  function getStyleOf(element) {
    if (!element || typeof globalThis.getComputedStyle !== 'function') return null;
    try {
      return globalThis.getComputedStyle(element);
    } catch (err) {
      return null;
    }
  }

  /**
   * 是否是「横向排列」的 flex / grid 容器
   *
   * 为什么重要：往横向 flex 行的子项之间插入块级译文，会凭空多出一个 flex item
   * ——顶栏、按钮组、指标卡这类布局会被直接撑开/换行。
   * 取不到样式（无 getComputedStyle 的环境）时返回 false，走保守的默认行为。
   */
  function isHorizontalContainer(element) {
    const style = getStyleOf(element);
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
  function insertModeFor(element) {
    const base = insertMode(element.tagName);
    if (base === 'inside') return 'inside';

    const parent = element.parentElement;
    if (parent && isHorizontalContainer(parent)) return 'inside';
    return 'sibling';
  }

  /**
   * 属性层面的跳过判定：不含 SKIP_TAGS，也不做可见性检查。
   * placeholder 收集要复用这套规则，但 INPUT/TEXTAREA 标签本身不能作为跳过理由。
   */
  function shouldSkipAttributes(element) {
    if (!element || element.nodeType !== 1) return 'not-element';
    if (element.hasAttribute('data-clt') || element.hasAttribute('data-clt-state')) return 'ours';
    if (element.getAttribute('translate') === 'no') return 'translate=no';
    if (element.classList && element.classList.contains('notranslate')) return 'notranslate';
    if (element.isContentEditable) return 'editable';
    if (element.getAttribute('aria-hidden') === 'true') return 'aria-hidden';
    if (element.hidden) return 'hidden';
    if (element.hasAttribute('popover')) return 'popover';

    const className = typeof element.className === 'string' ? element.className : '';
    if (className && SKIP_CLASS_RE.test(className)) return 'ui-class';
    return null;
  }

  /** 标签 / 属性层面的跳过判定（不含可见性检查，那一步单独做，因为它会触发布局） */
  function shouldSkipElement(element) {
    if (!element || element.nodeType !== 1) return 'not-element';

    const tag = element.tagName;
    if (SKIP_TAGS.has(tag)) return `tag:${tag.toLowerCase()}`;
    return shouldSkipAttributes(element);
  }

  /**
   * 是否属于「控件 / 导航 / 短标签」区域 —— 这类区域的译文走**原地替换**，不走双语插入
   *
   * 判定理由：这些位置几乎都是横向排布 + 带链接/事件，插入块级节点必然挤乱布局；
   * 而它们的文案很短，双语对照也没有阅读价值，直接替换文本节点最稳。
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
   */
  function allRenderRoots(root) {
    const out = [];
    const start = root || (typeof document !== 'undefined' ? document : null);
    if (!start) return out;
    out.push(start);

    const visit = (element) => {
      const children = element.children || [];
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (child && child.shadowRoot && out.indexOf(child.shadowRoot) === -1) out.push(child.shadowRoot);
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
    allRenderRoots,
    queryAllDeep,
    SKIP_SELECTOR,
    SKIP_TAGS,
    TEXT_SKIP_TAGS,
    hasBlockedAncestor,
    CONTROL_ROLES,
    CONTROL_COMPONENTS,
    BLOCK_TAGS,
    INSERT_INSIDE_TAGS,
    BLOCK_DESC_SELECTOR,
    getSkipReason,
    classifyText,
    isDateFormatTemplate,
    isTranslatableText,
    isBlockLevel,
    insertMode,
    insertModeFor,
    isHorizontalContainer,
    isInsideContentRegion,
    isControlRegion,
    isShortLabelRegion,
    isShortText,
    electGroupMode,
    normalizeText,
    textOfBlock,
    splitForTranslation,
    shouldSkipElement,
    shouldSkipAttributes
  });
})();
