/**
 * 翻译单元收集（DOM 遍历）
 *
 * 两种单元，分流处理：
 *
 * 1. `block` / `inside` —— 阅读区（段落、标题、列表项、单元格）
 *    以块级元素为单位整段送翻，译文作为**新节点**插入，原文一字不改。
 *    好处是保留链接与强调语境，且恢复原文只是删除节点。
 *
 * 2. `inplace` —— 控件区（导航、菜单、按钮、面包屑、短标签）
 *    以**文本节点**为单位，译文直接写回 `node.nodeValue`。
 *    这些位置几乎都是横向排布且带事件监听，插入块级节点必然挤乱布局；
 *    替换文本节点既不动 `<a>`/`<button>`/图标，也不影响事件绑定。
 *
 * 3. `placeholder` —— `<input>` / `<textarea>` 的 `placeholder` 属性
 *    只改属性，不碰 value、事件或结构；密码框与格式模板直接跳过。
 *
 * 遍历规则（保守优先）：
 * - 命中硬跳过（script/style/pre/code/隐藏/translate=no/tooltip…）→ 整棵子树丢弃；
 * - 命中控件区 → 走 inplace 收集，不再下钻块级判断；
 * - 块级且内部无块级后代 → 一个 block 单元；短标签含链接/按钮则退化为 inplace；
 * - 否则递归子元素（div / section / table 这类容器会被穿透）。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const rules = CLT.domRules;
  const { LIMITS } = CLT;

  let seq = 0;

  function nextId() {
    seq += 1;
    return `u${seq}`;
  }

  /** 是否是一个可翻译的纯文本块（会强制布局，只对块级候选调用） */
  function isTextBlock(element) {
    if (!rules.isBlockLevel(element.tagName)) return false;
    // 有 shadowRoot 的元素是组件壳，不是正文块：下钻到 shadow 内部让真正的段落成为单元，
    // 否则译文会插到组件外面，既错位又不受组件样式约束。
    if (element.shadowRoot) return false;
    if (element.querySelector(rules.BLOCK_DESC_SELECTOR)) return false;
    if (element.getClientRects().length === 0) return false;
    // 自身是横向 flex/grid（按钮组、工具栏、键值对）：插兄弟多一列、插内部再折行，都不安全
    if (rules.isHorizontalContainer(element)) return false;

    const text = rules.normalizeText(rules.textOfBlock(element), { preserveNewlines: true });
    if (!text) return false;
    if (rules.classifyText(text, { minChars: 2 }) !== null) return false;

    return true;
  }

  function makeBlockUnit(element, text) {
    return {
      id: nextId(),
      mode: rules.insertModeFor(element),
      el: element,
      text,
      chars: text.length
    };
  }

  function makeInPlaceUnit(node, text) {
    return {
      id: nextId(),
      mode: 'inplace',
      node,
      el: node.parentElement || null,
      text,
      chars: text.length
    };
  }

  function makePlaceholderUnit(element, text) {
    return {
      id: nextId(),
      mode: 'placeholder',
      el: element,
      attr: 'placeholder',
      text,
      chars: text.length
    };
  }

  /** 收集 input/textarea 的 placeholder；密码框、格式模板、纯数字/符号一律不进队列 */
  function collectPlaceholder(element, push) {
    const tag = element.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return;

    if (tag === 'INPUT') {
      const type = String(
        (typeof element.getAttribute === 'function' && element.getAttribute('type')) || element.type || ''
      ).toLowerCase();
      if (type === 'password') return;
    }

    const raw = typeof element.getAttribute === 'function' ? element.getAttribute('placeholder') : null;
    const text = rules.normalizeText(raw || '');
    if (!text) return;
    if (rules.classifyText(text, { minChars: 2 }) !== null) return;
    if (rules.isDateFormatTemplate(text)) return;

    push(makePlaceholderUnit(element, text));
  }

  /**
   * 取出子树里的文本节点（跳过硬跳过节点），包含 open shadow root。
   *
   * 用 childNodes 递归而不是 TreeWalker：真实 DOM 与测试桩都支持索引访问；
   * TreeWalker 默认也不跨 shadow root，必须手工进入 shadowRoot。
   */
  function textNodesOf(root) {
    const out = [];

    const walk = (element) => {
      const children = element.childNodes || [];
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];

        if (child.nodeType === 3) {
          out.push(child);
          continue;
        }
        if (child.nodeType !== 1) continue;
        if (rules.shouldSkipElement(child)) continue;
        walk(child);
      }

      // closed shadow root 浏览器不暴露，无法递归；open 的按普通子树处理
      if (element.shadowRoot) walk(element.shadowRoot);
    };

    walk(root);
    return out;
  }

  /** 在子树内逐个文本节点收集（控件区 / 复杂段落的原地替换） */
  function collectInPlace(root, push) {
    for (const node of textNodesOf(root)) {
      const text = rules.normalizeText(node.nodeValue || '');
      // classifyText 会顺手过滤纯符号（图标占位）、纯数字、URL 这类"无有效字母"文本
      if (!text) continue;
      if (rules.classifyText(text, { minChars: 2 }) !== null) continue;
      push(makeInPlaceUnit(node, text));
    }
  }

  /**
   * 原地替换一个阅读块
   *
   * 只有一个文本节点时，把整段作为一个单元替换 —— 翻译质量与"整段送模型"一致；
   * 含内联元素（链接、强调、`<br>`）时退化为逐文本节点替换，保住原有标记结构。
   */
  function emitInPlaceBlock(element, text, push) {
    const nodes = textNodesOf(element);

    if (nodes.length === 1) {
      const value = rules.normalizeText(nodes[0].nodeValue || '');
      if (value && rules.classifyText(value, { minChars: 2 }) === null) {
        push(makeInPlaceUnit(nodes[0], text));
        return;
      }
    }

    collectInPlace(element, push);
  }

  /** 这些容器的直接子元素是「同级项」，必须整组统一模式 */
  const PEER_TAGS = {
    TR: ['TD', 'TH'],
    UL: ['LI'],
    OL: ['LI'],
    DL: ['DT', 'DD']
  };

  /** 找出需要整组判定的同级项；不足 2 项时无需统一 */
  function peerElementsOf(element) {
    const allowed = PEER_TAGS[element.tagName];
    const children = element.children || [];
    const peers = [];

    if (allowed) {
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (allowed.indexOf(child.tagName) === -1) continue;
        if (rules.shouldSkipElement(child)) continue;
        peers.push(child);
      }
    } else if (rules.isHorizontalContainer(element)) {
      // 卡片行 / 指标行：横向排布的直接子项
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (rules.shouldSkipElement(child)) continue;
        if (!rules.isBlockLevel(child.tagName) && !rules.isControlRegion(child)) continue;
        peers.push(child);
      }
    }

    return peers.length >= 2 ? peers : null;
  }

  /**
   * 整组统一模式后一次性产出单元
   *
   * 同一行里混用「原地替换 + 双语插入」会撑开行高、破坏对齐，所以先整组投票。
   * 关键补充：只要有一个同级项**结构复杂**（单元格里再套块级容器、li 里嵌子列表），
   * 整组放弃"原地替换"，统一降级为双语插入 —— 否则那个复杂项只能递归处理，
   * 就会出现"这一格插译文、那一格改文本"的混搭。
   *
   * @param {boolean} forceBlock 上层已要求本子树只用双语模式
   */
  function emitGroup(peers, push, visit, forceBlock, immersive) {
    const simple = [];
    const complex = [];

    for (const peer of peers) {
      if (rules.isControlRegion(peer)) {
        simple.push({ el: peer, control: true, text: '' });
        continue;
      }
      if (isTextBlock(peer)) {
        simple.push({
          el: peer,
          control: false,
          text: rules.normalizeText(rules.textOfBlock(peer), { preserveNewlines: true })
        });
        continue;
      }
      complex.push(peer);
    }

    // 沉浸式下阅读区本来就是"全部原地替换"，不存在混搭问题，
    // 因此不再受 forceBlock / 复杂项影响（复杂项也会被递归成原地替换）
    const blocked = immersive ? false : forceBlock || complex.length > 0;
    const mode = blocked
      ? 'block'
      : immersive
        ? 'inplace'
        : rules.electGroupMode({
            hasControl: simple.some(
              (item) => item.control || rules.isShortLabelRegion(item.el, item.text)
            ),
            texts: simple.map((item) => item.text)
          });

    for (const item of simple) {
      // 控件项始终原地替换：往导航/按钮里塞块级节点本来就是错的
      if (item.control) collectInPlace(item.el, push);
      else if (mode === 'inplace') emitInPlaceBlock(item.el, item.text, push);
      else push(makeBlockUnit(item.el, item.text));
    }

    // 双语模式下：复杂项递归时强制双语，保证整组不出现混搭
    for (const peer of complex) visit(peer, mode === 'block');
  }

  /**
   * @param {Element} root 从该元素开始（包含自身）
   * @param {{maxUnits?:number, maxChars?:number}} [options]
   * @returns {{units:Array, chars:number, truncated:boolean}}
   */
  function collect(root, options) {
    const opts = options || {};
    const maxUnits = Number.isInteger(opts.maxUnits) ? opts.maxUnits : LIMITS.PAGE_MAX_UNITS;
    const maxChars = Number.isInteger(opts.maxChars) ? opts.maxChars : LIMITS.PAGE_MAX_CHARS;
    // 'bilingual'：阅读区插译文；'immersive'：阅读区就地替换文本
    const immersive = opts.mode === 'immersive';

    const units = [];
    let chars = 0;
    let truncated = false;
    const skips = { blockedAncestor: 0, hidden: 0, noText: 0, budget: 0 };

    const push = (unit) => {
      if (truncated) return;
      if (chars + unit.chars > maxChars) {
        truncated = true;
        skips.budget += 1;
        return;
      }
      units.push(unit);
      chars += unit.chars;
      if (units.length >= maxUnits) truncated = true;
    };

    const visit = (element, forceBlock) => {
      if (!element || element.nodeType !== 1) return;
      if (truncated) return;
      const placeholderHost = element.tagName === 'INPUT' || element.tagName === 'TEXTAREA';
      // INPUT/TEXTAREA 本身在 SKIP_SELECTOR 里，但 placeholder 正是要收集它们。
      // 因此这类元素只检查祖先，属性级隐藏规则在下一步单独判断。
      const ancestorProbe = placeholderHost && element.parentElement ? element.parentElement : element;
      if (rules.hasBlockedAncestor(ancestorProbe)) {
        skips.blockedAncestor += 1;
        return;
      }
      const skipReason = rules.shouldSkipElement(element);
      if (skipReason && !(placeholderHost && skipReason === `tag:${element.tagName.toLowerCase()}`)) {
        skips.hidden += 1;
        return;
      }

      if (placeholderHost) {
        if (rules.shouldSkipAttributes(element)) {
          skips.hidden += 1;
          return;
        }
        collectPlaceholder(element, push);
        return;
      }

      // 控件/导航优先：整体进入原地替换模式，不再做块级判断
      // （控件区不受 forceBlock 影响：往导航/按钮里塞块级节点本来就会破版）
      if (rules.isControlRegion(element)) {
        collectInPlace(element, push);
        return;
      }

      // 表格一行 / 一个列表 / 卡片行：先整组统一模式，避免同一行里两种策略并存
      const peers = peerElementsOf(element);
      if (peers) {
        emitGroup(peers, push, visit, !!forceBlock, immersive);
        return;
      }

      if (isTextBlock(element)) {
        const text = rules.normalizeText(rules.textOfBlock(element), { preserveNewlines: true });
        if (immersive) {
          emitInPlaceBlock(element, text, push);
          return;
        }
        if (!forceBlock && rules.isShortLabelRegion(element, text)) {
          emitInPlaceBlock(element, text, push);
          return;
        }
        push(makeBlockUnit(element, text));
        return;
      }

      // 非块级叶子（span/a/strong/small/label…）兜底：
      // Tokopedia 这类电商 SPA 的商品标题几乎都在 <span>/<a> 里，外层 div 又含块级后代，
      // 旧逻辑只递归 element.children，纯文本节点永远到不了 push —— 收集结果为空。
      // 这里按「文本节点原地替换」收集，既不插块也不破版。
      const leafParent = element.parentElement;
      if (
        !rules.isBlockLevel(element.tagName) &&
        !rules.isHorizontalContainer(element) &&
        !(leafParent && rules.isHorizontalContainer(leafParent)) &&
        typeof element.querySelector === 'function' &&
        !element.querySelector(rules.BLOCK_DESC_SELECTOR)
      ) {
        const leafText = rules.normalizeText(rules.textOfBlock(element));
        if (leafText && rules.classifyText(leafText, { minChars: 2 }) === null) {
          collectInPlace(element, push);
          return;
        }
      }

      const children = element.children;
      for (let i = 0; i < children.length; i += 1) {
        if (truncated) return;
        visit(children[i], forceBlock);
      }

      // Shadow DOM：宿主自身可能只是组件壳，正文在 shadowRoot 里
      if (element.shadowRoot && !truncated) {
        const shadowChildren = element.shadowRoot.children || [];
        for (let i = 0; i < shadowChildren.length; i += 1) {
          if (truncated) return;
          visit(shadowChildren[i], forceBlock);
        }
      }
    };

    if (root) visit(root, false);

    return { units, chars, truncated, skips };
  }

  /**
   * 兜底收集：正常 collect 为 0 但页面确有文字时，按文本节点原地替换收集。
   * 不做块级/横向布局判断，只保留硬跳过规则，避免整页翻译被布局启发式误杀。
   */
  function collectTextFallback(root, options) {
    const opts = options || {};
    const maxUnits = Number.isInteger(opts.maxUnits) ? opts.maxUnits : LIMITS.PAGE_MAX_UNITS;
    const maxChars = Number.isInteger(opts.maxChars) ? opts.maxChars : LIMITS.PAGE_MAX_CHARS;

    const units = [];
    let chars = 0;
    let truncated = false;

    for (const node of textNodesOf(root)) {
      if (truncated) break;
      const text = rules.normalizeText(node.nodeValue || '');
      if (!text || rules.classifyText(text, { minChars: 2 }) !== null) continue;
      if (chars + text.length > maxChars) {
        truncated = true;
        break;
      }
      units.push(makeInPlaceUnit(node, text));
      chars += text.length;
      if (units.length >= maxUnits) {
        truncated = true;
        break;
      }
    }

    return { units, chars, truncated };
  }

  CLT.pageCollector = Object.freeze({ collect, collectTextFallback, isTextBlock });
})();
