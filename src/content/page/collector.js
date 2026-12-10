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

  /**
   * 是否是一个可翻译的纯文本块（会强制布局，只对块级候选调用）
   *
   * 块级判定优先用计算样式（styleCache 复用单次遍历的 getComputedStyle），
   * 因此 <div style="display:inline"> 不会再被当块，<span style="display:block"> 也能成为单元。
   * white-space:pre 的容器整体作为一个单元，避免把预格式化文本按节点切碎。
   */
  function isTextBlock(element, styleCache) {
    if (!rules.isBlockLike(element, styleCache)) return false;
    // 有 shadowRoot 的元素是组件壳，不是正文块：下钻到 shadow 内部让真正的段落成为单元，
    // 否则译文会插到组件外面，既错位又不受组件样式约束。
    if (element.shadowRoot) return false;

    const preformatted = rules.isPreformatted(element, styleCache);
    if (!preformatted) {
      if (element.querySelector(rules.BLOCK_DESC_SELECTOR)) return false;
      // 静态标签表看不到 <span style="display:block">，用行内 style 探测补上
      if (rules.hasBlockLikeDescendant(element, styleCache)) return false;
    }

    if (element.getClientRects().length === 0) return false;
    // 自身是横向 flex/grid（按钮组、工具栏、键值对）：插兄弟多一列、插内部再折行，都不安全
    if (rules.isHorizontalContainer(element, styleCache)) return false;

    const text = rules.normalizeText(rules.textOfBlock(element), { preserveNewlines: true });
    if (!text) return false;
    if (rules.classifyText(text, { minChars: 2 }) !== null) return false;

    return true;
  }

  function makeBlockUnit(element, text, styleCache) {
    return {
      id: nextId(),
      mode: rules.insertModeFor(element, styleCache),
      el: element,
      text,
      chars: text.length
    };
  }

  /** 文本节点在父节点 childNodes 里的索引：重绑时优先按位置，避免重复文本串绑 */
  function nodeIndexOf(node) {
    const parent = node && node.parentNode;
    if (!parent || !parent.childNodes) return -1;
    return Array.prototype.indexOf.call(parent.childNodes, node);
  }

  function makeInPlaceUnit(node, text) {
    const raw = node && typeof node.nodeValue === 'string' ? node.nodeValue : '';
    return {
      id: nextId(),
      mode: 'inplace',
      node,
      el: node.parentElement || null,
      nodeIndex: nodeIndexOf(node),
      lead: (raw.match(/^\s*/) || [''])[0],
      trail: (raw.match(/\s*$/) || [''])[0],
      text,
      chars: text.length
    };
  }

  /**
   * 整句组：按 DOM 顺序记录文本节点与被跳过的内联元素。
   * text 部分用私有区占位符代表内联元素，模型译完整句后按占位符切段写回，
   * 内联元素本身原封不动留在原位 —— 这是语顺不被打乱的关键。
   */
  function makeInPlaceGroupUnit(element, parts, text) {
    const textParts = parts.filter((part) => part.type === 'text');
    const first = textParts[0] && textParts[0].node;
    const last = textParts[textParts.length - 1] && textParts[textParts.length - 1].node;
    const firstRaw = first && typeof first.nodeValue === 'string' ? first.nodeValue : '';
    const lastRaw = last && typeof last.nodeValue === 'string' ? last.nodeValue : '';
    return {
      id: nextId(),
      mode: 'inplace-group',
      node: first,
      nodes: textParts.map((part) => part.node),
      groupParts: parts,
      el: element,
      nodeIndex: nodeIndexOf(first),
      lead: (firstRaw.match(/^\s*/) || [''])[0],
      trail: (lastRaw.match(/\s*$/) || [''])[0],
      text,
      chars: text.length
    };
  }

  /**
   * 按 DOM 顺序展开元素内容：
   * - 文本节点 → {type:'text', node}
   * - 硬跳过元素（code/kbd/var/math…）→ {type:'inline', el, placeholder}
   * - 其余内联元素（strong/a/span…）→ 递归展开，里面的文字照常参与整句翻译
   *
   * enabled 跟踪 translate 状态：translate="no" 容器只有显式 translate="yes"/.translate
   * 的子树才重新参与整句，容器自身的文本（以及未声明的后继文本）保持不翻。
   */
  function buildGroupParts(element) {
    const parts = [];
    let inlineId = 0;
    const walk = (node, enabled) => {
      const children = rules.toArray(node.childNodes || []);
      for (const child of children) {
        if (child.nodeType === 3) {
          if (enabled && rules.normalizeText(child.nodeValue || '')) {
            parts.push({ type: 'text', node: child, nodeIndex: nodeIndexOf(child) });
          }
          continue;
        }
        if (child.nodeType !== 1) continue;

        const intent = rules.translateIntentOf(child);
        const nextEnabled = intent === 'yes' ? true : intent === 'no' ? false : enabled;
        const skip = rules.shouldSkipElement(child);
        if (skip) {
          // translate="no" 里显式标了 translate="yes" 的子树仍参与整句（Google Uo 同款语义）
          if (rules.isTranslateOptOutSkip(skip) && rules.hasTranslateOverride(child)) {
            walk(child, false);
            continue;
          }
          if (!enabled) continue;
          const own = typeof child.textContent === 'string' ? child.textContent : '';
          if (!rules.normalizeText(own)) continue;
          inlineId += 1;
          parts.push({
            type: 'inline',
            el: child,
            placeholder: rules.makeInlinePlaceholder(inlineId)
          });
          continue;
        }
        walk(child, nextEnabled);
      }
    };
    walk(element, true);
    return parts;
  }

  function makeAttributeUnit(element, attr, text) {
    return {
      id: nextId(),
      mode: 'attribute',
      el: element,
      attr,
      text,
      chars: text.length
    };
  }

  /**
   * 收集 Google 桌面翻译同样会翻的属性：title / alt / placeholder / aria-*。
   * 只改属性，不碰 value、事件或 DOM 结构；密码框、日期模板、纯数字/符号一律跳过。
   */
  function collectAttributes(element, push) {
    const tag = element.tagName;

    if (tag === 'INPUT') {
      const type = String(
        (typeof element.getAttribute === 'function' && element.getAttribute('type')) || element.type || ''
      ).toLowerCase();
      if (type === 'password') return;
    }

    for (const attr of rules.ATTRIBUTE_NAMES) {
      if (attr === 'placeholder' && tag !== 'INPUT' && tag !== 'TEXTAREA') continue;
      const raw = typeof element.getAttribute === 'function' ? element.getAttribute(attr) : null;
      if (raw === null) continue;
      const text = rules.normalizeText(raw);
      if (!text) continue;
      if (rules.classifyText(text, { minChars: 2 }) !== null) continue;
      if (attr === 'placeholder' && rules.isDateFormatTemplate(text)) continue;
      push(makeAttributeUnit(element, attr, text));
    }
  }

  /**
   * 取出子树里的文本节点（跳过硬跳过节点），包含 open shadow root。
   *
   * 用 childNodes 递归而不是 TreeWalker：真实 DOM 与测试桩都支持索引访问；
   * TreeWalker 默认也不跨 shadow root，必须手工进入 shadowRoot。
   * translate 状态随递归下传，translate="no" 内只有显式 yes 子树会被收集。
   */
  function textNodesOf(root) {
    const out = [];

    const walk = (element, enabled) => {
      const children = element.childNodes || [];
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];

        if (child.nodeType === 3) {
          if (enabled) out.push(child);
          continue;
        }
        if (child.nodeType !== 1) continue;

        const intent = rules.translateIntentOf(child);
        const nextEnabled = intent === 'yes' ? true : intent === 'no' ? false : enabled;
        const skip = rules.shouldSkipElement(child);
        if (skip) {
          if (rules.isTranslateOptOutSkip(skip) && rules.hasTranslateOverride(child)) {
            walk(child, false);
          }
          continue;
        }
        walk(child, nextEnabled);
      }

      // closed shadow root 浏览器不暴露，无法递归；open 的按普通子树处理
      if (element.shadowRoot) walk(element.shadowRoot, enabled);
    };

    walk(root, true);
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
   * 元素自身的直接文本节点（不含后代）
   *
   * 块级容器同时含直接文本与块级后代时（<div>说明<p>…</p></div>、<li>标题<ul>…</ul></li>、
   * 横向 flex 行里的裸文本），isTextBlock 为 false，递归又只走 element.children，
   * 这些文本节点没有任何入口。这里按原地替换收集：不新增节点，布局安全。
   */
  function collectDirectText(element, push) {
    const nodes = element.childNodes || [];
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!node || node.nodeType !== 3) continue;
      const text = rules.normalizeText(node.nodeValue || '');
      if (!text) continue;
      if (rules.classifyText(text, { minChars: 2 }) !== null) continue;
      push(makeInPlaceUnit(node, text));
    }
  }

  /**
   * 整句连译单元（Google compound 的等价实现）
   *
   * 同一阅读块里的文本节点按 DOM 顺序串成一个整句，节点之间插入私有区占位符。
   * 模型因此能看到完整句子与词序；译文回来后按占位符切成 n 段，分别写回原来的
   * 文本节点 —— <a>/<strong>/<em> 等内联标签原位不动，链接仍然可点。
   *
   * 这是对旧「逐文本节点翻译」的替代：旧逻辑遇到 <a> 就把句子切成
   * "See" / "docs" / "for details" 三次送翻，语序与上下文都会丢失。
   */
  function makeRunUnit(element, nodes) {
    const items = [];
    for (const node of nodes) {
      const raw = typeof node.nodeValue === 'string' ? node.nodeValue : '';
      const text = rules.normalizeText(raw);
      if (!text) continue;
      if (rules.classifyText(text, { minChars: 2 }) !== null) continue;
      items.push({
        node,
        text,
        lead: (raw.match(/^\s*/) || [''])[0],
        trail: (raw.match(/\s*$/) || [''])[0]
      });
    }
    if (items.length < 2) return null;

    const separators = [];
    let joined = items[0].text;
    for (let i = 1; i < items.length; i += 1) {
      const separator = rules.makeRunSeparator(i);
      separators.push(separator);
      joined += ` ${separator} ${items[i].text}`;
    }

    const first = items[0];
    const last = items[items.length - 1];
    return {
      id: nextId(),
      mode: 'inplace-run',
      node: first.node,
      nodes: items.map((item) => item.node),
      runNodes: items,
      runSeparators: separators,
      el: element,
      nodeIndex: nodeIndexOf(first.node),
      lead: first.lead,
      trail: last.trail,
      text: joined,
      chars: joined.length
    };
  }

  /**
   * 原地替换一个阅读块
   *
   * 只有一个文本节点时，把整段作为一个单元替换 —— 翻译质量与"整段送模型"一致；
   * 含内联元素（链接、强调、`<br>`）时优先整句连译，保住上下文与标记结构。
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

    // 多个文本节点且夹着「会被整棵跳过」的内联元素（code/kbd/var/math…）时，
    // 用占位符把内联元素嵌进整句一起送翻，写回时按占位符切段贴回对应文本节点。
    //
    // 必须严格满足「n 个内联元素夹出 n+1 段文本」：切段时文本片段的编号等于它前面
    // 的内联元素个数，多出来的片段没有独立下标，旧实现会把它们写成空串（直接清空文字）。
    // 结构不匹配时改走整句连译，宁可少一点语序连贯，也不能丢内容。
    const parts = buildGroupParts(element);
    const inlineCount = parts.filter((part) => part.type === 'inline').length;
    const textCount = parts.filter((part) => part.type === 'text').length;
    if (inlineCount > 0 && textCount === inlineCount + 1) {
      const raw = parts
        .map((part) => (part.type === 'text' ? part.node.nodeValue || '' : part.placeholder))
        .join('');
      const joined = raw.replace(/\s+/g, ' ').trim();
      if (joined && rules.classifyText(joined, { minChars: 2 }) === null) {
        push(makeInPlaceGroupUnit(element, parts, joined));
        return;
      }
    }

    // 链接/强调等未跳过内联元素：整句连译，而不是逐节点拆开送翻
    const run = makeRunUnit(element, nodes);
    if (run) {
      push(run);
      return;
    }

    collectInPlace(element, push);
  }

  /**
   * 整块只产出一个单元时不会再下钻访问子元素，但子元素上的 title/alt/aria-*
   * 仍有阅读价值（图片说明、图标按钮标签）。这里单独补收一遍后代属性。
   */
  function collectDescendantAttributes(element, push) {
    const walk = (node) => {
      const children = node.children || [];
      for (const child of children) {
        const skip = rules.shouldSkipElement(child);
        if (skip) {
          // translate="no" 内显式标了 yes 的子树，属性也要继续收
          if (rules.isTranslateOptOutSkip(skip) && rules.hasTranslateOverride(child)) walk(child);
          continue;
        }
        collectAttributes(child, push);
        walk(child);
      }
    };
    walk(element);
  }

  /** 这些容器的直接子元素是「同级项」，必须整组统一模式 */
  const PEER_TAGS = {
    TR: ['TD', 'TH'],
    UL: ['LI'],
    OL: ['LI'],
    DL: ['DT', 'DD']
  };

  /** 找出需要整组判定的同级项；不足 2 项时无需统一 */
  function peerElementsOf(element, styleCache) {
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
    } else if (rules.isHorizontalContainer(element, styleCache)) {
      // 卡片行 / 指标行：横向排布的直接子项
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (rules.shouldSkipElement(child)) continue;
        if (!rules.isBlockLike(child, styleCache) && !rules.isControlRegion(child)) continue;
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
  function emitGroup(peers, push, visit, forceBlock, immersive, styleCache) {
    const simple = [];
    const complex = [];

    for (const peer of peers) {
      if (rules.isControlRegion(peer)) {
        simple.push({ el: peer, control: true, text: '' });
        continue;
      }
      if (isTextBlock(peer, styleCache)) {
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
      // 同级项没有经过 visit，属性要在这里补收
      collectAttributes(item.el, push);
      collectDescendantAttributes(item.el, push);
      // 控件项始终原地替换：往导航/按钮里塞块级节点本来就是错的
      if (item.control) collectInPlace(item.el, push);
      else if (mode === 'inplace') emitInPlaceBlock(item.el, item.text, push);
      else push(makeBlockUnit(item.el, item.text, styleCache));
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
    /** 单次收集复用同一份计算样式：getComputedStyle 不应该对同一节点反复调用 */
    const styleCache = rules.createStyleCache();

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
      const skipReason = rules.shouldSkipElement(element);

      // 1) translate="no" / .notranslate：若子树里有显式 translate="yes"/.translate，
      //    跳过容器自身（含它的属性）继续下钻；子节点各自还会再过一遍跳过规则。
      //    必须排在 hasBlockedAncestor 之前：容器自身就命中祖先规则，先判会整棵剪掉。
      if (skipReason && rules.isTranslateOptOutSkip(skipReason)) {
        if (rules.hasTranslateOverride(element)) {
          const children = element.children;
          for (let i = 0; i < children.length; i += 1) {
            if (truncated) return;
            visit(children[i], forceBlock);
          }
          if (element.shadowRoot && !truncated) {
            const shadowChildren = element.shadowRoot.children || [];
            for (let i = 0; i < shadowChildren.length; i += 1) {
              if (truncated) return;
              visit(shadowChildren[i], forceBlock);
            }
          }
          return;
        }
        skips.hidden += 1;
        return;
      }

      if (skipReason && !(placeholderHost && skipReason === `tag:${element.tagName.toLowerCase()}`)) {
        skips.hidden += 1;
        return;
      }

      // 2) 祖先阻断：translate=no 里的普通子节点、pre/code 里的节点都在这里被拦住
      if (rules.hasBlockedAncestor(ancestorProbe)) {
        skips.blockedAncestor += 1;
        return;
      }

      if (placeholderHost) {
        if (rules.shouldSkipAttributes(element)) {
          skips.hidden += 1;
          return;
        }
        collectAttributes(element, push);
        return;
      }

      // 图标按钮、图片、表单控件唯一的可读文案在属性里，与正文一起收
      collectAttributes(element, push);

      // 控件/导航优先：整体进入原地替换模式，不再做块级判断
      // （控件区不受 forceBlock 影响：往导航/按钮里塞块级节点本来就会破版）
      if (rules.isControlRegion(element)) {
        collectDescendantAttributes(element, push);
        collectInPlace(element, push);
        return;
      }

      // 表格一行 / 一个列表 / 卡片行：先整组统一模式，避免同一行里两种策略并存
      const peers = peerElementsOf(element, styleCache);
      if (peers) {
        // 整组只处理同级项，容器自身的裸文本（flex 行里的 "Total" 等）也要收
        collectDirectText(element, push);
        emitGroup(peers, push, visit, !!forceBlock, immersive, styleCache);
        return;
      }

      if (isTextBlock(element, styleCache)) {
        const text = rules.normalizeText(rules.textOfBlock(element), { preserveNewlines: true });
        collectDescendantAttributes(element, push);
        if (immersive) {
          emitInPlaceBlock(element, text, push);
          return;
        }
        if (!forceBlock && rules.isShortLabelRegion(element, text)) {
          emitInPlaceBlock(element, text, push);
          return;
        }
        push(makeBlockUnit(element, text, styleCache));
        return;
      }

      // 非块级叶子（span/a/strong/small/label…）兜底：
      // Tokopedia 这类电商 SPA 的商品标题几乎都在 <span>/<a> 里，外层 div 又含块级后代，
      // 旧逻辑只递归 element.children，纯文本节点永远到不了 push —— 收集结果为空。
      // 这里按「文本节点原地替换」收集，既不插块也不破版。
      //
      // 注意：只看元素自身是否为横向容器，不看父级。
      // 会议名录这类 <li style="display:flex"><span class="name"><a>…</a></span>
      // <span class="affiliation">…</span></li>，若因父级 flex 而拒绝 span，
      // 递归到 <a> 时它的父级是普通 inline span 又会通过 —— 结果就只翻了人名、漏了单位。
      // 原地替换只改 textNode.nodeValue，不新增 flex item，父级布局从来不是拒绝理由。
      if (
        !rules.isBlockLike(element, styleCache) &&
        !rules.isHorizontalContainer(element, styleCache) &&
        typeof element.querySelector === 'function' &&
        !element.querySelector(rules.BLOCK_DESC_SELECTOR) &&
        !rules.hasBlockLikeDescendant(element, styleCache)
      ) {
        const leafText = rules.normalizeText(rules.textOfBlock(element));
        if (leafText && rules.classifyText(leafText, { minChars: 2 }) === null) {
          collectDescendantAttributes(element, push);
          collectInPlace(element, push);
          return;
        }
      }

      // 容器自身的直接文本：递归 children 之前先收，避免 <div>说明<p>…</p></div> 丢正文
      collectDirectText(element, push);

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

  CLT.pageCollector = Object.freeze({ collect, collectTextFallback, isTextBlock, buildGroupParts });
})();
