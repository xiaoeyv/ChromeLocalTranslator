/**
 * 整页翻译器端到端冒烟测试（自带极简 DOM 桩）
 * 运行：node tools/smoke-page-translator.cjs
 *
 * 覆盖：块级收集 / 兄弟与内部插入 / 代码块跳过 / 记忆命中 / 恢复原文 /
 *      致命错误中止 / 非致命错误继续 / 取消后不再插入。
 * 注意：这是"逻辑级"验证，真实排版与滚动仍需用 tools/test-page.html 手测。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

/* ---------------- 极简 DOM 桩 ---------------- */

/** 文本节点：真实 DOM 里也有 parentElement，桩必须一致，否则原地替换的前置检查会误判 */
function makeTextNode(value, parent) {
  return {
    nodeType: 3,
    nodeValue: String(value),
    parentNode: parent || null,
    isConnected: true,
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
  };
}

/** 极简选择器：标签名 / [attr] / [attr="v"] / [attr*="v" i] / .class */
function matchesSimpleSelector(node, part) {
  if (!node || node.nodeType !== 1) return false;
  if (part.charAt(0) === '.' && part.length > 1) {
    const wanted = part.slice(1);
    return typeof node.className === 'string' && node.className.split(/\s+/).includes(wanted);
  }
  if (part.charAt(0) === '[') {
    const match = /^\[([\w-]+)(?:([*^$]?)="([^"]*)")?\s*(i)?\]$/.exec(part);
    if (!match) return false;
    const [, name, op, value, flag] = match;
    if (!node.hasAttribute(name)) return false;
    if (value === undefined) return true;
    let actual = String(node.getAttribute(name));
    let wanted = value;
    if (flag) {
      actual = actual.toLowerCase();
      wanted = value.toLowerCase();
    }
    if (op === '*') return actual.indexOf(wanted) >= 0;
    return actual === wanted;
  }
  return String(node.tagName || '').toUpperCase() === part.toUpperCase();
}

/** 真实 DOM 的 closest 子集：从自身开始沿 parentElement 找到第一个命中项 */
function closestMatching(node, selector) {
  const parts = String(selector)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  let current = node;
  while (current && current.nodeType === 1) {
    if (parts.some((part) => matchesSimpleSelector(current, part))) return current;
    current = current.parentElement;
  }
  return null;
}

class FakeElement {
  constructor(tag, options) {
    const opts = options || {};
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.attributes = new Map();
    this.parentNode = null;
    this.isConnected = true;
    this.isContentEditable = false;
    this.hidden = false;
    this.className = opts.className || '';
    this.classList = { contains: (name) => this.className.split(/\s+/).filter(Boolean).includes(name) };
    // 真实 DOM 里文本是文本节点，不是属性：否则 textOfBlock 这类按 childNodes 遍历的实现测不到
    if (opts.text) this.childNodes.push(makeTextNode(opts.text, this));
  }

  /** 断开时把子树标记为失效，模拟框架整棵重渲染 */
  markDisconnected() {
    this.isConnected = false;
    for (const kid of this.childNodes) {
      kid.isConnected = false;
      if (typeof kid.markDisconnected === 'function') kid.markDisconnected();
    }
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  get textContent() {
    return this.childNodes
      .map((node) => (node.nodeType === 3 ? node.nodeValue : node.textContent))
      .join('');
  }

  set textContent(value) {
    this.childNodes = [makeTextNode(value, this)];
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(node, reference) {
    const index = reference ? this.childNodes.indexOf(reference) : -1;
    node.parentNode = this;
    if (index === -1) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    return node;
  }

  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.childNodes.indexOf(this);
    if (index >= 0) this.parentNode.childNodes.splice(index, 1);
    this.parentNode = null;
    this.markDisconnected();
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[index + 1] || null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index > 0 ? this.parentNode.childNodes[index - 1] : null;
  }

  get nextElementSibling() {
    let node = this.nextSibling;
    while (node && node.nodeType !== 1) node = node.nextSibling;
    return node || null;
  }

  get lastElementChild() {
    const kids = this.children;
    return kids.length ? kids[kids.length - 1] : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  /** 与真实 DOM 一致：命中祖先链上的第一个选择器（translate/no、code、隐藏节点等的阻断依赖它） */
  closest(selector) {
    return closestMatching(this, selector);
  }

  getClientRects() {
    return [{ width: 100, height: 20 }];
  }

  /** 支持 [attr] / [attr="value"] / [attr*="value"] / .class（ShadowRoot 也复用这套桩） */
  querySelectorAll(selector) {
    const parts = selector.split(',').map((part) => part.trim()).filter(Boolean);
    return this.find((node) => parts.some((part) => matchesSimpleSelector(node, part)), []);
  }

  /** 支持标签名、[attr="value"]、.class 的逗号列表（与真实 DOM 的子集语义一致） */
  querySelector(selector) {
    const parts = selector.split(',').map((part) => part.trim()).filter(Boolean);
    const walk = (node) => {
      for (const kid of node.children) {
        if (parts.some((part) => matchesSimpleSelector(kid, part))) return kid;
        const found = walk(kid);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }

  find(predicate, out) {
    for (const kid of this.children) {
      if (predicate(kid)) out.push(kid);
      kid.find(predicate, out);
    }
    return out;
  }
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html');
    this.head = new FakeElement('head');
    this.body = new FakeElement('body');
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.readyState = 'complete';
  }

  createElement(tag) {
    return new FakeElement(tag);
  }

  getElementById(id) {
    return this.body.find((node) => node.getAttribute('id') === id, [])[0] || null;
  }

  /** 支持标签名 / [attr] / [attr="value"] / [attr*="value"] / .class（逗号分隔） */
  querySelectorAll(selector) {
    const parts = selector.split(',').map((part) => part.trim()).filter(Boolean);
    return this.body.find((node) => parts.some((part) => matchesSimpleSelector(node, part)), []);
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

/* ---------------- 沙箱 ---------------- */

const state = {
  createCalls: 0,
  translateCalls: 0,
  texts: [],
  pairs: [],
  failOn: null,
  failCode: null,
  /** 模拟「这些语言对的模型没下载」：值为 `source>target` 数组 */
  missingPairs: null,
  /** 页面内点击启用时调用 prime 的记录 */
  primeCalls: [],
  /** 自定义译文：用于验证带占位的整句切段写回 */
  translateImpl: null,
  /** 每次引擎调用收到的 priority（验证 user/visible/background 分级） */
  priorities: [],
  delay: 0
};

/** 合并请求的模拟：按私有区分隔符逐段加上译文前缀，模型只回一个字符串 */
const RUN_SEPARATOR_RE = /(\uE200\d+\uE201)/;
function translateWithRuns(text) {
  return String(text)
    .split(RUN_SEPARATOR_RE)
    .map((part) => (/^\uE200/.test(part) ? part : `译:${part}`))
    .join('');
}

const document = new FakeDocument();

/**
 * 计算样式桩：默认值与浏览器一致（块级标签 block、行内标签 inline），
 * 另外支持 __display / style="display:…" 覆写，用来验证动态块/行内边界。
 */
const STUB_INLINE_TAGS = new Set([
  'A', 'ABBR', 'B', 'BDI', 'BDO', 'BR', 'BUTTON', 'CITE', 'CODE', 'DATA', 'DFN', 'EM', 'I', 'IMG',
  'INPUT', 'KBD', 'LABEL', 'MARK', 'Q', 'S', 'SAMP', 'SELECT', 'SMALL', 'SPAN', 'STRONG', 'SUB',
  'SUP', 'TEXTAREA', 'TIME', 'U', 'VAR', 'WBR', 'RUBY', 'RT', 'RP'
]);

function styleDeclaration(element, property) {
  if (!element || typeof element.getAttribute !== 'function') return '';
  const inline = element.getAttribute('style');
  if (!inline) return '';
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, 'i').exec(inline);
  return match ? match[1].trim() : '';
}

function stubComputedStyle(element) {
  const el = element || {};
  const tag = el.tagName ? String(el.tagName).toUpperCase() : '';
  let display = el.__display || styleDeclaration(el, 'display');
  if (!display) display = STUB_INLINE_TAGS.has(tag) ? 'inline' : 'block';
  return {
    display,
    flexDirection: el.__flexDirection || 'row',
    gridTemplateColumns: el.__columns || 'none',
    whiteSpace: el.__whiteSpace || styleDeclaration(el, 'white-space') || 'normal'
  };
}

const sandbox = {
  console,
  Object,
  Number,
  Math,
  String,
  JSON,
  Array,
  Set,
  WeakMap,
  RegExp,
  Promise,
  setTimeout,
  clearTimeout,
  document,
  navigator: {},
  isSecureContext: true,
  AbortController,
  Error,
  getComputedStyle: stubComputedStyle
};
sandbox.globalThis = sandbox;
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.Translator = { availability: async () => 'available', create: async () => ({}) };
sandbox.LanguageDetector = { availability: async () => 'available', create: async () => ({}) };
vm.createContext(sandbox);

for (const file of [
  'src/shared/constants.js',
  'src/content/engine/lang.js',
  'src/content/engine/api.js',
  'src/content/engine/errors.js',
  'src/content/engine/queue.js',
  'src/content/engine/detector.js',
  'src/content/engine/engine.js',
  'src/content/page/dom-rules.js',
  'src/content/page/dom-writer.js',
  'src/content/page/styles.js',
  'src/content/page/collector.js',
  'src/content/page/page-translator.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}

const CLT = sandbox.CLT;

// 引擎打桩：绕开真实模型，只验证调度与 DOM 行为
CLT.engine = {
  isSupported: () => true,
  capabilities: () => ({ translator: true, detector: true, secureContext: true }),
  async availability() {
    return { ok: true, data: { status: 'available', identity: false, ready: true } };
  },
  async prepare() {
    return { ok: true, data: { status: 'available' } };
  },
  async prime(pair) {
    state.primeCalls.push(`${pair.source}>${pair.target}`);
    return { ok: true, data: { status: 'available' } };
  },
  async translate(text, pair, options) {
    state.translateCalls += 1;
    state.texts.push(text);
    state.pairs.push(pair);
    state.priorities.push(options && options.priority ? options.priority : null);
    if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
    if (state.failOn === text) {
      const err = CLT.engineErrors.create(state.failCode, null);
      return { ok: false, error: err.toJSON() };
    }
    if (Array.isArray(state.missingPairs) && state.missingPairs.includes(`${pair.source}>${pair.target}`)) {
      const err = CLT.engineErrors.create('E_NEED_USER_GESTURE', null);
      return { ok: false, error: err.toJSON() };
    }
    if (typeof state.translateImpl === 'function') {
      return { ok: true, data: { text: state.translateImpl(text, pair), identity: false } };
    }
    // 合并请求：每个分隔片段单独翻译，模拟"模型逐段翻译但只回一个字符串"
    return { ok: true, data: { text: translateWithRuns(text), identity: false } };
  },
  async dispose() {
    return { ok: true, data: { released: 0 } };
  },
  stats: () => ({})
};

CLT.detector = {
  async prime() {
    state.primeCalls.push('detector');
    return { ok: true, data: { status: 'available' } };
  },
  async resolveSource() {
    return { ok: true, data: { lang: 'en', confidence: 0.9, strategy: 'detected' } };
  },
  async dispose() {
    return true;
  }
};

// 缓存客户端打桩：记录写入、可预置命中
const cacheStub = { hits: {}, puts: [], gets: 0, getSources: [], putSources: [] };

function resultOf(src, text) {
  const key = `${src}|${text}`;
  return Object.prototype.hasOwnProperty.call(cacheStub.hits, key)
    ? cacheStub.hits[key]
    : cacheStub.hits[text];
}

CLT.cacheClient = {
  async getMany(src, tgt, texts) {
    cacheStub.gets += 1;
    cacheStub.getSources.push(src);
    const hits = {};
    for (const text of texts) {
      const value = resultOf(src, text);
      if (value !== undefined) hits[text] = value;
    }
    return { ok: true, hits };
  },
  async putMany(src, tgt, entries) {
    cacheStub.putSources.push(src);
    cacheStub.puts.push(...entries);
    return { ok: true, stored: entries.length };
  }
};

/* ---------------- 测试工具 ---------------- */

const results = [];

function check(name, cond, actual) {
  results.push({ name, pass: !!cond, actual });
}

function resetPage() {
  document.body.childNodes = [];
  state.translateCalls = 0;
  state.texts = [];
  state.pairs = [];
  state.failOn = null;
  state.failCode = null;
  state.missingPairs = null;
  state.primeCalls = [];
  state.translateImpl = null;
  state.priorities = [];
  state.delay = 0;
  cacheStub.hits = {};
  cacheStub.puts = [];
  cacheStub.gets = 0;
  cacheStub.getSources = [];
  cacheStub.putSources = [];
}

function makePage() {
  const p1 = new FakeElement('p', { text: 'First paragraph about local translation.' });
  const p2 = new FakeElement('p', { text: 'Second paragraph about privacy.' });
  const ul = new FakeElement('ul');
  const li = new FakeElement('li', { text: 'List item to translate.' });
  const dup = new FakeElement('p', { text: 'First paragraph about local translation.' });
  const pre = new FakeElement('pre');
  const code = new FakeElement('code', { text: 'const hidden = true;' });
  pre.appendChild(code);
  ul.appendChild(li);
  document.body.appendChild(p1);
  document.body.appendChild(p2);
  document.body.appendChild(ul);
  document.body.appendChild(dup);
  document.body.appendChild(pre);
  return { p1, p2, li, dup, pre, code };
}

async function waitIdle(translator, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 3000);
  while (Date.now() < deadline) {
    const status = translator.snapshot().status;
    if (status !== 'running') return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return translator.snapshot().status;
}

/** 轮询等待任意条件（懒加载批次不会改变 status，不能再用 waitIdle） */
async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 3000);
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return !!predicate();
}

/**
 * 可控的 IntersectionObserver 桩
 *
 * observe() 时按元素上的 __inViewport 立即回调一次（模拟首次测量）；
 * 之后的滚动由测试调用 trigger() 主动推进。这样既不依赖真实布局，
 * 又能完整走通"测量 → 挂观察器 → 滚动入队"的真实代码路径。
 */
class FakeIntersectionObserver {
  constructor(callback, options) {
    this.callback = callback;
    this.options = options || {};
    this.targets = new Set();
    this.disconnected = false;
    FakeIntersectionObserver.instances.push(this);
  }

  observe(target) {
    this.targets.add(target);
    if (target && target.__inViewport) {
      this.callback([{ target, isIntersecting: true, intersectionRatio: 1 }], this);
    }
  }

  unobserve(target) {
    this.targets.delete(target);
  }

  disconnect() {
    this.disconnected = true;
    this.targets.clear();
  }

  trigger(targets) {
    const list = targets || Array.from(this.targets);
    const entries = list.map((target) => ({
      target,
      isIntersecting: true,
      intersectionRatio: 1
    }));
    if (entries.length) this.callback(entries, this);
  }

  static last() {
    return FakeIntersectionObserver.instances[FakeIntersectionObserver.instances.length - 1] || null;
  }

  static reset() {
    FakeIntersectionObserver.instances = [];
  }
}
FakeIntersectionObserver.instances = [];

function spans() {
  return document.querySelectorAll('[data-clt="tr"]');
}

/** 该元素后面是否紧跟一条双语译文节点（块级插入模式） */
function hasTranslationAfter(element) {
  const next = element.nextElementSibling;
  return !!(next && typeof next.getAttribute === 'function' && next.getAttribute('data-clt') === 'tr');
}

/* ---------------- 用例 ---------------- */

(async () => {
  /* 1. 正常整页 */
  resetPage();
  const page = makePage();
  let translator = new CLT.content.PageTranslator();
  // 这里验证的是"逐单元去重/调用次数"，短句合并会改变请求粒度，单独用 merge:false 关掉
  let started = await translator.start({
    source: 'en',
    target: 'zh-Hans',
    dynamic: false,
    mode: 'bilingual',
    merge: false
  });
  check('start 立即返回首份快照', started.ok && started.data.progress.total === 4, started.data && started.data.progress);

  let status = await waitIdle(translator);
  let snap = translator.snapshot();
  check('跑完进入 done', status === 'done', status);
  check('跳过 pre/code，收集到 4 个单元', snap.progress.total === 4, snap.progress);
  check('3 段翻译 + 1 段记忆命中', snap.stats.translated === 3 && snap.stats.cacheHits === 1, snap.stats);
  check('引擎调用次数 = 3（重复文本不重复请求）', state.translateCalls === 3, state.translateCalls);
  check(
    '传给引擎的语言对键名是 {source,target}（回归：曾误传 {src,tgt} 导致"不支持的目标语言"）',
    state.pairs[0] && state.pairs[0].source === 'en' && state.pairs[0].target === 'zh-Hans',
    state.pairs[0]
  );
  check('插入 4 个译文节点', spans().length === 4, spans().length);

  const p1Span = page.p1.nextElementSibling;
  check('段落用兄弟节点插入', !!p1Span && p1Span.getAttribute('data-clt') === 'tr');
  check('兄弟节点紧跟在原文之后', !!p1Span && p1Span.previousSibling === page.p1);
  check('列表项插到内部', page.li.lastElementChild && page.li.lastElementChild.getAttribute('data-clt') === 'tr');
  check('pre/code 内没有任何译文', page.pre.find((n) => n.hasAttribute('data-clt'), []).length === 0);
  check('原文文本未被修改', page.p1.textContent === 'First paragraph about local translation.', page.p1.textContent);
  check('原文块被打上状态标记', page.p1.getAttribute('data-clt-state') === 'done');
  check('译文只含文本（无 innerHTML 痕迹）', p1Span && p1Span.textContent.startsWith('译:'));
  check('译文带 lang 属性', p1Span && p1Span.getAttribute('lang') === 'zh');

  check('翻译结果已写回缓存（3 条，命中记忆的不重复写）', cacheStub.puts.length === 3, cacheStub.puts.length);

  /* 2. 恢复原文 */
  const removed = translator.restore();
  check('restore 返回移除数量', removed === 4, removed);
  check('译文节点全部移除', spans().length === 0, spans().length);
  check('原文状态标记被清空', document.querySelectorAll('[data-clt-state]').length === 0);
  check('restore 后回到 idle', translator.snapshot().status === 'idle');
  check('样式节点被移除', document.getElementById('clt-page-style') === null);

  /* 3. 缺模型：不整体失败，去重记录后继续 */
  resetPage();
  makePage();
  state.failOn = 'Second paragraph about privacy.';
  state.failCode = 'E_NEED_USER_GESTURE';
  translator = new CLT.content.PageTranslator();
  started = await translator.start({
    source: 'en',
    target: 'zh-Hans',
    dynamic: false,
    mode: 'bilingual',
    merge: false
  });
  status = await waitIdle(translator);
  snap = translator.snapshot();
  check('缺模型时整体仍然 done', status === 'done', status);
  check('缺模型不再写入 error 状态', snap.error === null, snap.error);
  check('唯一语言对只调用一次引擎', state.translateCalls === 2, state.translateCalls);
  check(
    '缺失语言对进入汇总',
    snap.missingModels.length === 1 && snap.missingModels[0].source === 'en' &&
      snap.missingModels[0].target === 'zh-Hans',
    snap.missingModels
  );
  check('缺模型单元被计数', snap.stats.missingModelUnits === 2, snap.stats);
  check('已有译文的段落仍命中缓存', snap.stats.cacheHits === 1, snap.stats);
  check('部分成功时不使用 missing-models 总结', snap.note === null, snap.note);
  check('快照标记需要页面内激活', snap.needsPageActivation === true, snap.needsPageActivation);
  check(
    '页面内插入启用提示条',
    document.querySelectorAll('[data-clt="activation"]').length === 1,
    document.querySelectorAll('[data-clt="activation"]').length
  );

  /* 3.2 点击提示条：在手势里 prime，并自动重跑翻译 */
  state.failOn = null;
  state.failCode = null;
  const hintHost = document.querySelectorAll('[data-clt="activation"]')[0];
  const hintButton = hintHost.children.find((child) => child.tagName === 'BUTTON');
  check('提示条带有启用按钮', !!hintButton && typeof hintButton.onclick === 'function');
  if (hintButton && typeof hintButton.onclick === 'function') {
    hintButton.onclick();
    await waitIdle(translator);
    await new Promise((resolve) => setTimeout(resolve, 20));
    check('点击后 prime 了缺失语言对', state.primeCalls.includes('en>zh-Hans'), state.primeCalls);
    check('点击后提示条被移除', document.querySelectorAll('[data-clt="activation"]').length === 0);
    check('点击后自动重跑翻译', state.translateCalls > 2, state.translateCalls);
    check('重跑后不再标记缺模型', translator.snapshot().missingModels.length === 0, translator.snapshot().missingModels);
  }

  /* 3.5 多语言页面：两个缺失语言对都记录，其余语言照常翻译 */
  resetPage();
  const enOne = new FakeElement('p', { text: 'English paragraph one about models.' });
  enOne.setAttribute('lang', 'en');
  const enTwo = new FakeElement('p', { text: 'English paragraph two about models.' });
  enTwo.setAttribute('lang', 'en');
  const jaOne = new FakeElement('p', { text: 'Romanized Japanese sentence about models.' });
  jaOne.setAttribute('lang', 'ja');
  const frOne = new FakeElement('p', { text: 'French paragraph about privacy.' });
  frOne.setAttribute('lang', 'fr');
  document.body.appendChild(enOne);
  document.body.appendChild(enTwo);
  document.body.appendChild(jaOne);
  document.body.appendChild(frOne);
  state.missingPairs = ['en>zh-Hans', 'ja>zh-Hans'];
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  status = await waitIdle(translator);
  snap = translator.snapshot();
  check('多语言缺模型时整体仍 done', status === 'done', status);
  check(
    '两个缺失语言对都汇总且去重',
    snap.missingModels.length === 2 &&
      snap.missingModels.some((m) => m.source === 'en') &&
      snap.missingModels.some((m) => m.source === 'ja'),
    snap.missingModels
  );
  check('缺失模型带可读标签', snap.missingModels.some((m) => m.label === '日本語 → 简体中文'), snap.missingModels);
  check('未缺模型的语言对仍被翻译', snap.stats.translated === 1, snap.stats);
  check('每个缺失语言对只重试一次', state.translateCalls === 3, state.translateCalls);

  /* 4. 非致命错误：跳过该段继续 */
  resetPage();
  makePage();
  state.failOn = 'Second paragraph about privacy.';
  state.failCode = 'E_TRANSLATE_FAILED';
  translator = new CLT.content.PageTranslator();
  await translator.start({
    source: 'en',
    target: 'zh-Hans',
    dynamic: false,
    mode: 'bilingual',
    merge: false
  });
  status = await waitIdle(translator);
  snap = translator.snapshot();
  check('单段失败不影响整体 done', status === 'done', status);
  check('失败被计入 stats.failed', snap.stats.failed === 1, snap.stats);
  check('其余段落仍然翻译', snap.stats.translated === 2, snap.stats);
  check('失败段不插入节点', spans().length === 3, spans().length);

  /* 4.5 跨会话缓存命中：不调用模型 */
  resetPage();
  makePage();
  cacheStub.hits['Second paragraph about privacy.'] = '（缓存）第二段关于隐私。';
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  status = await waitIdle(translator);
  snap = translator.snapshot();
  check('缓存命中时整体仍然 done', status === 'done', status);
  check('命中项计入 cacheHits', snap.stats.cacheHits === 2, snap.stats);
  check('命中项没有调用模型', state.translateCalls === 2, state.translateCalls);
  check(
    '插入的是缓存里的译文',
    document.querySelectorAll('[data-clt="tr"]').some((n) => n.textContent === '（缓存）第二段关于隐私。')
  );

  /* 5. 取消：迟到的结果不能插入 */
  resetPage();
  makePage();
  state.delay = 60;
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  translator.cancel();
  await new Promise((resolve) => setTimeout(resolve, 200));
  check('cancel 后状态回到 idle', translator.snapshot().status === 'idle', translator.snapshot().status);
  check('cancel 后没有迟到的译文被插入', spans().length === 0, spans().length);

  /* 6. 二次翻译：全部命中页内记忆（真机症状：0 段 / 0.1s） */
  resetPage();
  makePage();
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const firstRun = translator.snapshot();
  translator.restore();
  const callsAfterFirst = state.translateCalls;

  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const secondRun = translator.snapshot();

  check('首次翻译走推理', firstRun.stats.translated === 3, firstRun.stats);
  check(
    '二次翻译仍处理全部段落（不是空转）',
    secondRun.progress.done === 4 && secondRun.progress.total === 4,
    secondRun.progress
  );
  check('二次翻译不再调用模型', state.translateCalls === callsAfterFirst, state.translateCalls);
  check(
    '二次翻译计入"缓存命中"而非"推理"（这正是 0 段文案的来源）',
    secondRun.stats.translated === 0 && secondRun.stats.cacheHits === 4,
    secondRun.stats
  );
  check('二次翻译仍然插入了 4 段译文', spans().length === 4, spans().length);

  /* 6.5 名录列表：<li display:flex> 里的 name/affiliation 必须都收集
   * 真实症状：只翻了 <a> 里的人名，<span class="affiliation"> 完全没翻。
   * 原因是叶子兜底误把「父级是横向容器」当成拒绝理由；它只做原地文本替换，
   * 不新增 flex item，父级布局与安全性无关。
   */
  resetPage();
  const roll = new FakeElement('ul', { className: 'roll' });
  const rollItem = new FakeElement('li');
  rollItem.__display = 'flex';
  const nameSpan = new FakeElement('span', { className: 'name' });
  const personLink = new FakeElement('a', { text: 'Divesh Aggarwal' });
  nameSpan.appendChild(personLink);
  rollItem.appendChild(nameSpan);
  const affiliation = new FakeElement('span', { className: 'affiliation', text: 'National University of Singapore' });
  rollItem.appendChild(affiliation);
  roll.appendChild(rollItem);
  document.body.appendChild(roll);

  const rollCollected = CLT.pageCollector.collect(document.body, { mode: 'bilingual' });
  const rollTexts = rollCollected.units.map((u) => u.text);
  check(
    'flex 名录行：<a> 人名与 <span.affiliation> 单位都被收集',
    rollTexts.includes('Divesh Aggarwal') && rollTexts.includes('National University of Singapore'),
    rollTexts
  );

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check(
    'flex 名录行：两处文本都被实际替换',
    roll.textContent.includes('译:Divesh Aggarwal') &&
      roll.textContent.includes('译:National University of Singapore'),
    roll.textContent
  );

  /* 6.6 脚注里的数学公式：<span class="math"> / <var> / <sup> 必须原样保留
   * 真实症状：放开行内 <span> 后，poly/log 被翻成"聚/日志"，公式彻底坏掉。
   */
  resetPage();
  const fn = new FakeElement('li', {
    text: 'Specifically, ignoring polynomial factors, the running time is '
  });
  fn.setAttribute('id', 'fn1');
  const mathA = new FakeElement('span', { className: 'math' });
  mathA.appendChild(new FakeElement('var', { text: 'n' }));
  mathA.appendChild(new FakeElement('sup', { text: 'poly(k) log(n)' }));
  fn.appendChild(mathA);
  fn.appendChild(makeTextNode(' for modules of rank ', fn));
  fn.appendChild(new FakeElement('var', { text: 'k' }));
  fn.appendChild(makeTextNode('; this is ', fn));
  const mathB = new FakeElement('span', { className: 'math' });
  mathB.appendChild(new FakeElement('var', { text: 'n' }));
  mathB.appendChild(new FakeElement('sup', { text: 'O(log n)' }));
  fn.appendChild(mathB);
  fn.appendChild(makeTextNode(' for fixed rank k. ', fn));
  // 注意：这里不再追加未跳过的内联元素（如 <a>↑</a>）。多余的内联会多切出一段文本，
  // 结构不满足「n 个内联夹出 n+1 段文本」，collector 会安全回退为逐节点翻译；
  // 该回退路径由 H1 的“片段数与内联不匹配”用例覆盖。
  document.body.appendChild(fn);

  const fnCollected = CLT.pageCollector.collect(document.body, { mode: 'immersive' });
  const fnTexts = fnCollected.units.map((u) => u.text);
  check(
    '脚注收集：公式片段不进翻译队列',
    !fnTexts.some((text) => /^k$|poly\(|log\(|O\(/.test(text)) &&
      fnTexts.some((text) => text.includes('running time')),
    fnTexts
  );

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  check(
    '脚注翻译：<sup> 里的 poly(k) log(n) 保持原样',
    mathA.textContent.includes('poly(k) log(n)') && !mathA.textContent.includes('译:'),
    mathA.textContent
  );
  check(
    '脚注翻译：<sup> 里的 O(log n) 保持原样',
    mathB.textContent.includes('O(log n)') && !mathB.textContent.includes('译:'),
    mathB.textContent
  );
  check(
    '脚注翻译：正文整句翻译，公式占位符原地保留',
    fn.textContent.includes('译:Specifically, ignoring polynomial factors, the running time is ') &&
      fn.textContent.includes(' for modules of rank ') &&
      fn.textContent.includes('npoly(k) log(n)'),
    fn.textContent
  );

  /* 6.5 整句组内联元素：占位符切段写回，内联标签留在原位、语序不乱 */
  resetPage();
  const fragmented = new FakeElement('p');
  fragmented.setAttribute('id', 'fragmented-sentence');
  fragmented.appendChild(makeTextNode('Use ', fragmented));
  const codeEl = new FakeElement('code', { text: 'x = 1' });
  fragmented.appendChild(codeEl);
  fragmented.appendChild(makeTextNode(' then press ', fragmented));
  const kbdEl = new FakeElement('kbd', { text: 'Enter' });
  fragmented.appendChild(kbdEl);
  fragmented.appendChild(makeTextNode(' and call the ', fragmented));
  const abbrEl = new FakeElement('abbr', { text: 'API' });
  abbrEl.setAttribute('translate', 'no');
  fragmented.appendChild(abbrEl);
  fragmented.appendChild(makeTextNode(' within ', fragmented));
  const timeEl = new FakeElement('time', { text: '10ms' });
  timeEl.setAttribute('translate', 'no');
  fragmented.appendChild(timeEl);
  fragmented.appendChild(makeTextNode('.', fragmented));
  document.body.appendChild(fragmented);

  const fragUnits = CLT.pageCollector.collect(document.body, { mode: 'immersive' }).units.filter(
    (unit) => unit.el === fragmented
  );
  check(
    '内联元素句子收集为一个整句组',
    fragUnits.length === 1 && fragUnits[0].mode === 'inplace-group',
    fragUnits.map((unit) => unit.mode)
  );
  check(
    '整句文本包含内联占位符',
    fragUnits.length === 1 && /[\uE100]/u.test(fragUnits[0].text),
    fragUnits[0] && fragUnits[0].text
  );

  state.translateImpl = (text) =>
    text
      .replace('Use', '使用')
      .replace('then press', '然后按')
      .replace('and call the', '并调用')
      .replace('within', '在');
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  const fragmentText = fragmented.textContent;
  check(
    '内联元素按原文顺序夹在译文片段之间',
    fragmentText.indexOf('使用') < fragmentText.indexOf('x = 1') &&
      fragmentText.indexOf('x = 1') < fragmentText.indexOf('然后按') &&
      fragmentText.indexOf('然后按') < fragmentText.indexOf('Enter') &&
      fragmentText.indexOf('Enter') < fragmentText.indexOf('并调用'),
    fragmentText
  );
  check(
    '内联元素文案原样保留',
    codeEl.textContent === 'x = 1' &&
      kbdEl.textContent === 'Enter' &&
      abbrEl.textContent === 'API' &&
      timeEl.textContent === '10ms',
    fragmentText
  );
  check('译文不再整段堆在标签前面', fragmentText.indexOf('译:') < 0, fragmentText);

  /* 6.6 double-dot 路径示例：strong 内文字也参与整句翻译 */
  resetPage();
  const pathLi = new FakeElement('li');
  const strongEl = new FakeElement('strong', { text: 'Note for paths:' });
  pathLi.appendChild(strongEl);
  pathLi.appendChild(makeTextNode(' Check config in ', pathLi));
  const pathA = new FakeElement('code', { text: 'src/../config.json' });
  pathLi.appendChild(pathA);
  pathLi.appendChild(makeTextNode(' or ', pathLi));
  const pathB = new FakeElement('code', { text: 'foo..bar' });
  pathLi.appendChild(pathB);
  pathLi.appendChild(makeTextNode('.', pathLi));
  document.body.appendChild(pathLi);

  state.translateImpl = (text) =>
    text.replace('Check config in', '检查配置').replace(/\bor\b/, '或');
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  const pathText = pathLi.textContent;
  check(
    'double-dot 示例：code 元素原位保留',
    pathA.textContent === 'src/../config.json' && pathB.textContent === 'foo..bar',
    pathText
  );
  check(
    'double-dot 示例：文本按节点翻译、code 前后语序不丢内容',
    pathText.includes('检查配置') &&
      pathText.indexOf('检查配置') < pathText.indexOf('src/../config.json') &&
      pathText.indexOf('src/../config.json') < pathText.indexOf(' 或 ') &&
      pathText.endsWith('.'),
    pathText
  );

  /* 7. 横向 flex 行：译文必须插到卡片内部，不能新增 flex item */
  resetPage();
  const flexRow = new FakeElement('div');
  flexRow.__display = 'flex';
  const flexCard = new FakeElement('div', { text: 'Card body text that should stay inside the card.' });
  flexRow.appendChild(flexCard);
  document.body.appendChild(flexRow);

  // 自身是 flex row 的容器（按钮组/工具栏）不应被当作翻译单元
  const toolbar = new FakeElement('div');
  toolbar.__display = 'flex';
  toolbar.appendChild(new FakeElement('a', { text: 'Sign in here' }));
  document.body.appendChild(toolbar);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const flexSnap = translator.snapshot();

  check('flex 行里的卡片被翻译', flexSnap.stats.translated === 2, flexSnap.stats);
  check(
    '译文插在卡片内部（不新增 flex item）',
    !!flexCard.lastElementChild && flexCard.lastElementChild.getAttribute('data-clt') === 'tr'
  );
  check('父级 flex 行仍然只有一个子项', flexRow.children.length === 1, flexRow.children.length);
  check(
    '自身是 flex row 的容器不作为单元',
    toolbar.find((node) => node.hasAttribute('data-clt'), []).length === 0
  );
  // 叶子兜底不因父级 flex 而拒绝：链接文案走安全的原地替换，不新增 flex item
  check(
    'flex row 内的链接文案原地替换（不插块、不新增 flex item）',
    toolbar.textContent.includes('译:Sign in here') && toolbar.children.length === 1,
    toolbar.textContent
  );

  /* 7.5 控件区原地替换 + 快照恢复 */
  resetPage();
  const nav = new FakeElement('nav');
  const navLink = new FakeElement('a', { text: 'Pull requests' });
  nav.appendChild(navLink);
  const navLink2 = new FakeElement('a', { text: 'Issues' });
  nav.appendChild(navLink2);
  const signIn = new FakeElement('button', { text: 'Sign in' });
  const body = new FakeElement('p', { text: 'Issue description body text for reading.' });
  document.body.appendChild(nav);
  document.body.appendChild(signIn);
  document.body.appendChild(body);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const inplaceSnap = translator.snapshot();

  check('导航链接文本被原地替换', navLink.textContent === '译:Pull requests', navLink.textContent);
  check('第二个链接同样替换', navLink2.textContent === '译:Issues', navLink2.textContent);
  check('按钮文本被原地替换', signIn.textContent === '译:Sign in', signIn.textContent);
  check(
    '控件区内没有任何插入节点',
    nav.find((node) => node.hasAttribute('data-clt'), []).length === 0
  );
  check('控件元素自身仍然存在', nav.tagName === 'NAV' && signIn.tagName === 'BUTTON');
  check(
    '正文段落仍走双语插入',
    !!body.nextElementSibling && body.nextElementSibling.getAttribute('data-clt') === 'tr'
  );
  check('统计里区分原地替换数量', inplaceSnap.stats.inplace === 3, inplaceSnap.stats);
  check('推理总数包含原地替换', inplaceSnap.stats.translated === 4, inplaceSnap.stats);

  const restoredCount = translator.restore();
  check('restore 还原链接原文', navLink.textContent === 'Pull requests', navLink.textContent);
  check('restore 还原按钮原文', signIn.textContent === 'Sign in', signIn.textContent);
  check('restore 同时移除双语节点', document.querySelectorAll('[data-clt="tr"]').length === 0);
  check('restore 返回的数量包含原地还原', restoredCount === 4, restoredCount);

  /* 7.6 框架重渲染：被替换的节点已失效，restore 不能抛错也不能写坏数据 */
  resetPage();
  const nav3 = new FakeElement('nav');
  const doomedLink = new FakeElement('a', { text: 'Will be removed' });
  nav3.appendChild(doomedLink);
  document.body.appendChild(nav3);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check('失效测试前已完成替换', doomedLink.textContent === '译:Will be removed', doomedLink.textContent);

  doomedLink.remove(); // 模拟框架把整棵子树换掉

  let threw = false;
  try {
    translator.restore();
  } catch (err) {
    threw = true;
  }
  check('节点失效后 restore 不抛错', threw === false);
  check('节点失效后状态仍回到 idle', translator.snapshot().status === 'idle');

  /* 7.7 内联 <style>/<script> 不得进入译文（Google 首页那类结构） */
  resetPage();
  const styledCard = new FakeElement('div');
  styledCard.appendChild(new FakeElement('style', { text: '.a{color:red;font-weight:700}' }));
  styledCard.appendChild(new FakeElement('script', { text: '{"props":{"color":"red"}}' }));
  styledCard.appendChild(new FakeElement('span', { text: 'Inline critical CSS should not leak.' }));
  document.body.appendChild(styledCard);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const leakSnap = translator.snapshot();
  const trNodes = document.querySelectorAll('[data-clt="tr"]');

  check('含 style/script 的块仍然只产生 1 条译文', leakSnap.stats.translated === 1, leakSnap.stats);
  check('译文节点数正确', trNodes.length === 1, trNodes.length);
  check(
    '译文里没有 CSS 属性名/值',
    trNodes.length === 1 && !/color|font-weight|props/.test(trNodes[0].textContent),
    trNodes.map((node) => node.textContent)
  );
  check(
    '送进模型的原文不含 CSS/JSON',
    state.texts.every((text) => !/color:red|font-weight|props/.test(text)),
    state.texts
  );

  /* 7.8 表格同一行必须整组统一模式（不能一半原地替换、一半插双语） */
  resetPage();
  const trShort = new FakeElement('tr');
  const cellName = new FakeElement('td', { text: 'Name' });
  const cellStatus = new FakeElement('td', { text: 'Status' });
  trShort.appendChild(cellName);
  trShort.appendChild(cellStatus);
  document.body.appendChild(trShort);

  const trMixed = new FakeElement('tr');
  const cellLabel = new FakeElement('td', { text: 'License' });
  const cellProse = new FakeElement('td', {
    text: 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software.'
  });
  trMixed.appendChild(cellLabel);
  trMixed.appendChild(cellProse);
  document.body.appendChild(trMixed);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const rowSnap = translator.snapshot();

  check('全短的一行：整行原地替换', cellName.textContent === '译:Name' && cellStatus.textContent === '译:Status', [
    cellName.textContent,
    cellStatus.textContent
  ]);
  check(
    '全短的一行没有插入任何双语节点',
    trShort.find((node) => node.hasAttribute('data-clt'), []).length === 0
  );
  check(
    '含正文的一行：整行双语插入（原文保留）',
    cellLabel.textContent.startsWith('License') && cellProse.textContent.startsWith('Permission'),
    [cellLabel.textContent.slice(0, 20), cellProse.textContent.slice(0, 20)]
  );
  check(
    '含正文的一行插入 2 个译文节点',
    trMixed.find((node) => node.hasAttribute('data-clt'), []).length === 2,
    trMixed.find((node) => node.hasAttribute('data-clt'), []).length
  );
  check('同一行内模式一致（不会混用）', cellLabel.textContent !== '译:License');
  check('整组统计正确（2 原地 + 2 双语）', rowSnap.stats.inplace === 2 && rowSnap.stats.translated === 4, rowSnap.stats);

  /* 7.9 同语言段落不进模型 */
  resetPage();
  const enPara = new FakeElement('p', { text: 'This paragraph is English and should be translated.' });
  const zhPara = new FakeElement('p', { text: '这一段已经是中文，不应该再送进模型。' });
  document.body.appendChild(enPara);
  document.body.appendChild(zhPara);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const sameLangSnap = translator.snapshot();

  check(
    '中文段落原样保留（不被再创作）',
    zhPara.textContent === '这一段已经是中文，不应该再送进模型。',
    zhPara.textContent
  );
  check('中文段落没有插入译文', zhPara.nextElementSibling === null);
  check('统计里记录「已是目标语言」', sameLangSnap.stats.skippedSameLanguage === 1, sameLangSnap.stats);
  check('英文段落照常翻译', !!enPara.nextElementSibling && enPara.nextElementSibling.getAttribute('data-clt') === 'tr');
  check(
    '引擎只收到英文（中文从未离开页面）',
    state.texts.every((text) => !/[\u4e00-\u9fff]/.test(text)),
    state.texts
  );

  /* 7.10 整页都是目标语言 → 仍然整页跳过（快路径） */
  resetPage();
  const zhOnly1 = new FakeElement('p', { text: '第一段中文内容，不需要任何翻译。' });
  const zhOnly2 = new FakeElement('p', { text: '第二段中文内容，同样不需要翻译。' });
  document.body.appendChild(zhOnly1);
  document.body.appendChild(zhOnly2);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  const allZhSnap = translator.snapshot();

  check(
    '整页都是目标语言 → 直接 done / same-language',
    allZhSnap.status === 'done' && allZhSnap.note === 'same-language',
    { status: allZhSnap.status, note: allZhSnap.note }
  );
  check('整页同语言时一次模型都没调用', state.translateCalls === 0, state.translateCalls);
  check('没有任何译文插入', document.querySelectorAll('[data-clt="tr"]').length === 0);

  /* 7.11 混合页面：中文段落跳过，英文段落照翻 */
  resetPage();
  const mixedZh = new FakeElement('p', { text: '页面主体是中文，这一段已经是中文了。' });
  const mixedEn = new FakeElement('p', { text: 'This English paragraph is mixed into a Chinese page.' });
  document.body.appendChild(mixedZh);
  document.body.appendChild(mixedEn);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const mixedSnap = translator.snapshot();

  check('混合页面不再整页跳过', mixedSnap.note !== 'same-language', mixedSnap.note);
  check(
    '中文段落原样保留、无译文',
    !hasTranslationAfter(mixedZh) && mixedZh.textContent === '页面主体是中文，这一段已经是中文了。',
    mixedZh.textContent
  );
  check('英文段落被翻译', hasTranslationAfter(mixedEn));
  check('英文段用 en 作为源语言', state.pairs[0] && state.pairs[0].source === 'en', state.pairs[0]);
  check('统计里 1 段被判为已是目标语言', mixedSnap.stats.skippedSameLanguage === 1, mixedSnap.stats);

  /* 7.12 目标语言是英文：英文段落跳过，中文段落翻成英文 */
  resetPage();
  const enTargetP = new FakeElement('p', { text: 'This page is mostly written in English already.' });
  const zhSourceP = new FakeElement('p', { text: '这一段是中文，需要被翻译成英文。' });
  document.body.appendChild(enTargetP);
  document.body.appendChild(zhSourceP);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'en', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const enTargetSnap = translator.snapshot();

  check(
    '目标英文时，英文段落被跳过（不重复插一条译文）',
    !hasTranslationAfter(enTargetP),
    enTargetP.textContent.slice(0, 24)
  );
  check('目标英文时，中文段落被翻译', hasTranslationAfter(zhSourceP));
  check('中文段的源语言按单元判定为 zh', state.pairs[0] && state.pairs[0].source === 'zh-Hans', state.pairs[0]);
  check('统计里记录了跳过的同语言段落', enTargetSnap.stats.skippedSameLanguage === 1, enTargetSnap.stats);

  /* 7.13 一行里有结构复杂的单元格 → 整行降级为双语，不出现混搭 */
  resetPage();
  const trComplex = new FakeElement('tr');
  const cellSimple = new FakeElement('td');
  cellSimple.appendChild(new FakeElement('a', { text: 'Name' })); // 短标签 + 含链接：单独出现时本该原地替换
  const cellNested = new FakeElement('td');
  cellNested.appendChild(new FakeElement('div', { text: 'Nested block content inside a cell.' }));
  trComplex.appendChild(cellSimple);
  trComplex.appendChild(cellNested);
  document.body.appendChild(trComplex);

  // 对照组：同样的短格子，但没有复杂同级项 → 应当原地替换
  const trSimple = new FakeElement('tr');
  const cellLinkA = new FakeElement('td');
  cellLinkA.appendChild(new FakeElement('a', { text: 'Status' }));
  const cellLinkB = new FakeElement('td');
  cellLinkB.appendChild(new FakeElement('a', { text: 'Owner' }));
  trSimple.appendChild(cellLinkA);
  trSimple.appendChild(cellLinkB);
  document.body.appendChild(trSimple);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);

  check(
    '同行有复杂单元格时，短单元格也走双语（不原地替换）',
    cellSimple.textContent.startsWith('Name') && cellSimple.textContent !== '译:Name',
    cellSimple.textContent
  );
  check(
    '复杂行插入 2 个双语节点（短格 + 嵌套块）',
    trComplex.find((node) => node.hasAttribute('data-clt'), []).length === 2,
    trComplex.find((node) => node.hasAttribute('data-clt'), []).length
  );
  check(
    '对照组：没有复杂项时整行仍走原地替换',
    cellLinkA.textContent === '译:Status' && cellLinkB.textContent === '译:Owner',
    [cellLinkA.textContent, cellLinkB.textContent]
  );

  /* 7.14 混合痕迹一次性清理：原地替换 + 双语插入同页并存 */
  resetPage();
  const mixNav = new FakeElement('nav');
  const mixLink = new FakeElement('a', { text: 'Pull requests' });
  mixNav.appendChild(mixLink);
  const mixBtn = new FakeElement('button', { text: 'Sign in' });
  const mixPara = new FakeElement('p', { text: 'A paragraph that needs bilingual translation.' });
  const mixRow = new FakeElement('tr');
  const mixTd1 = new FakeElement('td', { text: 'Name' });
  const mixTd2 = new FakeElement('td', { text: 'Status' });
  mixRow.appendChild(mixTd1);
  mixRow.appendChild(mixTd2);
  document.body.appendChild(mixNav);
  document.body.appendChild(mixBtn);
  document.body.appendChild(mixPara);
  document.body.appendChild(mixRow);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);

  check('控件已原地替换', mixLink.textContent === '译:Pull requests', mixLink.textContent);
  check('整行短文本已原地替换', mixTd1.textContent === '译:Name', mixTd1.textContent);
  check('正文已插入双语节点', hasTranslationAfter(mixPara));

  const cleaned = translator.restore();
  check('restore 返回值包含两类痕迹（4 处文本 + 1 个节点）', cleaned === 5, cleaned);
  check('链接文案已还原', mixLink.textContent === 'Pull requests', mixLink.textContent);
  check('按钮文案已还原', mixBtn.textContent === 'Sign in', mixBtn.textContent);
  check('单元格文案已还原', mixTd1.textContent === 'Name' && mixTd2.textContent === 'Status', [
    mixTd1.textContent,
    mixTd2.textContent
  ]);
  check('正文原文未被改写', mixPara.textContent === 'A paragraph that needs bilingual translation.');
  check('插入节点已全部移除（data-clt）', document.querySelectorAll('[data-clt]').length === 0);
  check('插入节点已全部移除（.clt-tr 兜底）', document.querySelectorAll('.clt-tr').length === 0);
  check('原文块标记已清空', document.querySelectorAll('[data-clt-state]').length === 0);
  check(
    '恢复统计可核对（1 个节点 / 4 处文本 / 0 处跳过）',
    translator.lastRestore.removed === 1 &&
      translator.lastRestore.restoredText === 4 &&
      translator.lastRestore.skippedText === 0,
    translator.lastRestore
  );

  /* 7.15 属性被页面剥掉时，靠 .clt-tr 兜底也能清干净 */
  resetPage();
  const stripPara = new FakeElement('p', { text: 'Paragraph whose translation node loses its attribute.' });
  document.body.appendChild(stripPara);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);

  const orphan = stripPara.nextElementSibling;
  check('翻译节点已插入', !!orphan && orphan.getAttribute('data-clt') === 'tr');
  if (orphan) orphan.removeAttribute('data-clt'); // 模拟页面框架剥掉自定义属性

  translator.restore();
  check(
    '属性丢失后仍能按类名清除，不留半截译文',
    document.querySelectorAll('.clt-tr').length === 0 && !hasTranslationAfter(stripPara)
  );

  /* 7.16 沉浸式：阅读区就地替换，不插入任何节点 */
  resetPage();
  const imm1 = new FakeElement('p', { text: 'Immersive paragraph one in English.' });
  const imm2 = new FakeElement('p', { text: 'Another immersive paragraph in English.' });
  document.body.appendChild(imm1);
  document.body.appendChild(imm2);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  const immSnap = translator.snapshot();

  check('snapshot 记录当前模式', immSnap.mode === 'immersive', immSnap.mode);
  check('沉浸式：段落文本被就地替换', imm1.textContent === '译:Immersive paragraph one in English.', imm1.textContent);
  check('沉浸式：第二段同样替换', imm2.textContent === '译:Another immersive paragraph in English.');
  check('沉浸式：页面里没有任何插入节点', document.querySelectorAll('[data-clt]').length === 0);
  check('沉浸式：统计计入原地替换', immSnap.stats.inplace === 2 && immSnap.stats.translated === 2, immSnap.stats);

  const immCleaned = translator.restore();
  check('沉浸式恢复：原文逐字还原', imm1.textContent === 'Immersive paragraph one in English.', imm1.textContent);
  check('沉浸式恢复：返回值计入还原数量', immCleaned === 2, immCleaned);
  check(
    '沉浸式恢复：无残留节点与标记',
    document.querySelectorAll('[data-clt]').length === 0 &&
      document.querySelectorAll('.clt-tr').length === 0 &&
      document.querySelectorAll('[data-clt-state]').length === 0
  );

  /* 7.17 沉浸式 + 内联元素：按文本节点替换，保住 <a> 结构 */
  resetPage();
  const richPara = new FakeElement('p');
  const richText1 = makeTextNode('Read the ', richPara);
  const richLink = new FakeElement('a', { text: 'documentation' });
  const richText2 = makeTextNode(' before continuing.', richPara);
  richPara.appendChild(richText1);
  richPara.appendChild(richLink);
  richPara.appendChild(richText2);
  document.body.appendChild(richPara);

  // 整句连译：三个文本节点作为一句话送翻，译文按占位符切回各自节点
  state.translateImpl = (text) =>
    text
      .replace('Read the', '阅读')
      .replace('documentation', '文档')
      .replace('before continuing.', '再继续。');

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);

  check('含链接的段落：链接内文本被替换', richLink.textContent === '文档', richLink.textContent);
  check('含链接的段落：链接元素本身仍在原位', richLink.parentNode === richPara && richPara.children.length === 1);
  check('含链接的段落：未插入块级译文', document.querySelectorAll('[data-clt]').length === 0);

  translator.restore();
  check('含链接的段落恢复：三段文本都还原', richText1.nodeValue === 'Read the ' && richText2.nodeValue === ' before continuing.', [
    richText1.nodeValue,
    richText2.nodeValue
  ]);
  check('含链接的段落恢复：链接文本还原', richLink.textContent === 'documentation', richLink.textContent);

  /* 7.18 已翻译/翻译中切换模式：restart 先恢复再重应用，不残留 */
  resetPage();
  const switchPara = new FakeElement('p', { text: 'Switch mode paragraph in English.' });
  document.body.appendChild(switchPara);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check('切换前：双语模式下有插入节点', document.querySelectorAll('[data-clt]').length === 1);

  // 翻译中：不带 restart 应返回 BUSY
  state.delay = 40;
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  const busyRes = await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  check('翻译中重复启动（无 restart）仍返回 BUSY', !busyRes.ok && busyRes.error.code === 'E_BUSY', busyRes);

  // 带 restart：允许切换
  const switched = await translator.start({
    source: 'en',
    target: 'zh-Hans',
    dynamic: false,
    mode: 'immersive',
    restart: true
  });
  state.delay = 0;
  check('翻译中切换模式（restart）被接受', switched.ok === true, switched);
  await waitIdle(translator);

  const switchedSnap = translator.snapshot();
  check('切换后模式为沉浸式', switchedSnap.mode === 'immersive', switchedSnap.mode);
  check(
    '切换后没有残留的双语节点',
    document.querySelectorAll('[data-clt]').length === 0,
    document.querySelectorAll('[data-clt]').length
  );
  check('切换后段落已被就地替换', switchPara.textContent === '译:Switch mode paragraph in English.', switchPara.textContent);

  translator.restore();
  check('切换后仍能完整恢复原文', switchPara.textContent === 'Switch mode paragraph in English.', switchPara.textContent);

  /* 7.19 动态新增内容必须沿用当前模式（回归：沉浸式下曾仍插双语节点） */
  resetPage();
  const dynBase = new FakeElement('p', { text: 'Base paragraph that is present at start.' });
  document.body.appendChild(dynBase);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  check(
    '沉浸式首屏已就地替换（前置条件）',
    dynBase.textContent === '译:Base paragraph that is present at start.',
    dynBase.textContent
  );

  const dynAdded = new FakeElement('p', { text: 'Dynamically added paragraph.' });
  document.body.appendChild(dynAdded);
  translator.dynamicRoots.push(dynAdded);
  await translator.translateDynamic();

  check(
    '沉浸式下动态新增内容是就地替换',
    dynAdded.textContent === '译:Dynamically added paragraph.',
    dynAdded.textContent
  );
  check(
    '沉浸式下动态内容不插入任何双语节点',
    document.querySelectorAll('[data-clt]').length === 0,
    document.querySelectorAll('[data-clt]').length
  );

  /* 对照组：双语模式下动态内容仍插节点（防止"一刀切"改坏原行为） */
  resetPage();
  const dynBase2 = new FakeElement('p', { text: 'Base paragraph that is present at start.' });
  document.body.appendChild(dynBase2);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);

  const dynAdded2 = new FakeElement('p', { text: 'Dynamically added paragraph.' });
  document.body.appendChild(dynAdded2);
  translator.dynamicRoots.push(dynAdded2);
  await translator.translateDynamic();

  check('对照：双语模式下动态内容仍插双语节点', hasTranslationAfter(dynAdded2));
  check(
    '对照：双语模式下动态内容保留原文',
    dynAdded2.textContent === 'Dynamically added paragraph.',
    dynAdded2.textContent
  );

  /* 7.20 只追加文本节点（框架用 textContent 更新）也要能翻译 */
  resetPage();
  const textHost = new FakeElement('p', { text: 'Placeholder.' });
  document.body.appendChild(textHost);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);

  // 模拟框架用 el.textContent = '...' 更新：addedNodes 里只有一个 Text
  const newText = makeTextNode('Fresh text written by the framework.', textHost);
  textHost.childNodes = [newText];
  translator.onMutations([{ addedNodes: [newText] }]);
  check(
    '文本节点新增被识别为变更根（父元素入队）',
    translator.dynamicRoots.length === 1 && translator.dynamicRoots[0] === textHost,
    translator.dynamicRoots.length
  );

  translator.dynamicRoots.length = 0;
  translator.dynamicRoots.push(textHost);
  await translator.translateDynamic();
  check(
    '纯文本更新也会被翻译',
    textHost.textContent === '译:Fresh text written by the framework.',
    textHost.textContent
  );

  /* 7.19 默认展示模式为沉浸式 */
  check(
    '默认展示模式为沉浸式',
    CLT.DEFAULT_SETTINGS.defaultMode === 'immersive' && new CLT.content.PageTranslator().mode === 'immersive'
  );
  resetPage();
  const defaultModePara = new FakeElement('p', { text: 'Default mode should replace the original text.' });
  document.body.appendChild(defaultModePara);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
  await waitIdle(translator);
  check(
    'start 未指定模式时按沉浸式就地替换',
    translator.snapshot().mode === 'immersive' &&
      defaultModePara.textContent === '译:Default mode should replace the original text.' &&
      document.querySelectorAll('[data-clt=tr]').length === 0,
    { mode: translator.snapshot().mode, text: defaultModePara.textContent }
  );

  /* 7.20a 动态预算/防抖/标记恢复三个边界 */
  check('动态预算与整页预算一致', CLT.LIMITS.PAGE_DYNAMIC_MAX_UNITS === CLT.LIMITS.PAGE_MAX_UNITS);

  const throttleProbe = new CLT.content.PageTranslator();
  throttleProbe.dynamicFirstQueuedAt = Date.now() - 5000;
  let throttleCalled = false;
  throttleProbe.translateDynamic = async () => {
    throttleCalled = true;
  };
  throttleProbe.scheduleDynamic(400);
  await new Promise((resolve) => setTimeout(resolve, 20));
  check('高频追加时防抖有最大等待', throttleCalled === true);

  const restoreMarkerRoot = new FakeElement('div');
  restoreMarkerRoot.setAttribute('data-clt-state', 'done');
  document.body.appendChild(restoreMarkerRoot);
  const throwCollector = CLT.pageCollector;
  CLT.pageCollector = Object.assign({}, throwCollector, {
    collect: () => {
      throw new Error('collector boom');
    }
  });
  const throwProbe = new CLT.content.PageTranslator();
  throwProbe.status = 'done';
  throwProbe.pairInfo = { src: 'en', tgt: 'zh-Hans' };
  throwProbe.enginePair = { source: 'en', target: 'zh-Hans' };
  throwProbe.controller = new AbortController();
  throwProbe.dynamicRoots.push(restoreMarkerRoot);
  await throwProbe.translateDynamic().catch(() => {});
  check(
    '下钻抛错时 data-clt-state 仍被 finally 恢复',
    restoreMarkerRoot.getAttribute('data-clt-state') === 'done',
    restoreMarkerRoot.getAttribute('data-clt-state')
  );
  CLT.pageCollector = throwCollector;

  const budgetRoot = new FakeElement('p', { text: 'Last paragraph before dynamic budget runs out.' });
  document.body.appendChild(budgetRoot);
  const budgetProbe = new CLT.content.PageTranslator();
  budgetProbe.status = 'done';
  budgetProbe.pairInfo = { src: 'en', tgt: 'zh-Hans' };
  budgetProbe.enginePair = { source: 'en', target: 'zh-Hans' };
  budgetProbe.controller = new AbortController();
  budgetProbe.stats.dynamicUnits = CLT.LIMITS.PAGE_DYNAMIC_MAX_UNITS - 1;
  budgetProbe.dynamicRoots.push(budgetRoot);
  await budgetProbe.translateDynamic();
  check(
    '动态预算中途耗尽时 note=dynamic-budget',
    budgetProbe.note === 'dynamic-budget' && budgetProbe.diag.dynamic.budgetUsed === CLT.LIMITS.PAGE_DYNAMIC_MAX_UNITS,
    { note: budgetProbe.note, diag: budgetProbe.diag.dynamic }
  );

  /* 7.20b 已标记原文容器里新增的段落仍要补翻（isOurNode 不能误伤 data-clt-state） */
  resetPage();
  const markedHost = new FakeElement('div');
  markedHost.setAttribute('data-clt-state', 'done');
  const freshInMarked = new FakeElement('p', {
    text: 'Fresh paragraph inside an already translated container.'
  });
  markedHost.appendChild(freshInMarked);
  document.body.appendChild(markedHost);

  const markedProbe = new CLT.content.PageTranslator();
  markedProbe.status = 'done';
  markedProbe.pairInfo = { src: 'en', tgt: 'zh-Hans' };
  markedProbe.enginePair = { source: 'en', target: 'zh-Hans' };
  markedProbe.mode = 'bilingual';
  markedProbe.controller = new AbortController();
  check('data-clt-state 容器不被误判为译文节点', markedProbe.isOurNode(markedHost) === false);
  markedProbe.dynamicRoots.push(markedHost);
  await markedProbe.translateDynamic();
  check(
    '已标记容器内的新段落仍被翻译',
    hasTranslationAfter(freshInMarked),
    freshInMarked.nextElementSibling && freshInMarked.nextElementSibling.textContent
  );

  /* 7.20c 部分完成必须显式标记，不再静默显示 done */
  const partialProbe = new CLT.content.PageTranslator();
  partialProbe.status = 'running';
  partialProbe.startedAt = Date.now();
  partialProbe.total = 100;
  partialProbe.processed = 16;
  partialProbe.stats.cacheHits = 16;
  partialProbe.finish();
  check(
    '部分处理完成时 note=partial 且诊断记录剩余数',
    partialProbe.snapshot().note === 'partial' && partialProbe.snapshot().diag.finish.remaining === 84,
    partialProbe.snapshot().diag.finish
  );

  /* 7.21 主流程运行期间到达的变更，finish 后补翻（旧实现直接丢弃） */
  resetPage();
  const slowBase = new FakeElement('p', { text: 'Base paragraph translated slowly.' });
  document.body.appendChild(slowBase);

  translator = new CLT.content.PageTranslator();
  state.delay = 40;
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });

  const latePara = new FakeElement('p', { text: 'Arrived while the main run was still going.' });
  document.body.appendChild(latePara);
  translator.dynamicRoots.push(latePara);
  await translator.translateDynamic(); // 主流程仍在跑 → 应挂起而非丢弃
  check('运行期变更被挂起而不是丢弃', translator.dynamicPending === true && translator.dynamicRoots.length === 1);

  state.delay = 0;
  await waitIdle(translator);
  await new Promise((resolve) => setTimeout(resolve, 30)); // 等 finish 里排的 0ms 补翻

  check(
    '主流程结束后补翻了运行期到达的内容',
    latePara.textContent === '译:Arrived while the main run was still going.',
    latePara.textContent
  );

  /* 7.22 已被跳过的单元不消耗动态预算 */
  resetPage();
  const budgetPara = new FakeElement('p', { text: 'Paragraph already translated once.' });
  document.body.appendChild(budgetPara);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);

  const beforeUnits = translator.snapshot().stats.dynamicUnits;
  translator.dynamicRoots.push(budgetPara); // 已翻译过的同一段再入队
  await translator.translateDynamic();
  check(
    '重复入队的已翻译内容不消耗动态预算',
    translator.snapshot().stats.dynamicUnits === beforeUnits,
    translator.snapshot().stats.dynamicUnits
  );
  check('原文没有被二次替换', budgetPara.textContent === '译:Paragraph already translated once.', budgetPara.textContent);

  /* 7.23 预算只剩很少时，新内容仍要优先于整页旧内容（旧实现会全文重扫把窗口吃光） */
  resetPage();
  for (let i = 0; i < 10; i += 1) {
    document.body.appendChild(new FakeElement('p', { text: `Old paragraph number ${i} already handled.` }));
  }
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);

  const lastPara = new FakeElement('p', { text: 'Brand new lazy loaded paragraph.' });
  document.body.appendChild(lastPara);
  translator.stats.dynamicUnits = CLT.LIMITS.PAGE_DYNAMIC_MAX_UNITS - 2; // 只剩 2 个配额
  translator.dynamicRoots.push(lastPara);
  await translator.translateDynamic();

  check(
    '配额紧张时新内容仍被翻译（不再被整页旧内容挤掉）',
    lastPara.textContent === '译:Brand new lazy loaded paragraph.',
    lastPara.textContent
  );

  /* 8.1 分批调度：25 段按 20 个节点切批，参数来自 LIMITS */
  resetPage();
  const OriginalLimitedQueue = CLT.queues.LimitedQueue;
  const queueOptions = [];
  let queueRunCalls = 0;
  CLT.queues.LimitedQueue = class extends OriginalLimitedQueue {
    constructor(options) {
      super(options);
      queueOptions.push({ ...options });
    }
    run(taskFactory, options) {
      queueRunCalls += 1;
      return super.run(taskFactory, options);
    }
  };
  for (let i = 0; i < 25; i += 1) {
    document.body.appendChild(new FakeElement('p', { text: `Batch paragraph number ${i} in English.` }));
  }
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator, 5000);
  const batchSnap = translator.snapshot();
  check(
    '批次队列只创建一次，并发与超时来自 LIMITS',
    queueOptions.length === 1 &&
      queueOptions[0].concurrency === CLT.LIMITS.PAGE_BATCH_CONCURRENCY &&
      queueOptions[0].defaultTimeoutMs === CLT.LIMITS.PAGE_BATCH_TIMEOUT_MS,
    queueOptions
  );
  check('25 段切成 2 批（20 + 5）', queueRunCalls === 2, queueRunCalls);
  check('分批后 25 段全部处理', batchSnap.progress.done === 25 && batchSnap.stats.translated === 25, batchSnap.progress);
  CLT.queues.LimitedQueue = OriginalLimitedQueue;

  /* 8.2 Shadow DOM：组件内部段落也要收集、翻译、恢复 */
  resetPage();
  const shadowHost = new FakeElement('div');
  const shadowRoot = new FakeElement('div');
  shadowRoot.appendChild(new FakeElement('p', { text: 'Shadow paragraph inside a component.' }));
  shadowHost.shadowRoot = shadowRoot;
  document.body.appendChild(shadowHost);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check(
    'Shadow DOM 内段落被翻译',
    shadowRoot.find((node) => node.hasAttribute('data-clt'), []).length === 1,
    shadowRoot.textContent
  );
  translator.restore();
  check(
    'restore 跨 Shadow DOM 清理译文',
    shadowRoot.find((node) => node.hasAttribute('data-clt'), []).length === 0,
    shadowRoot.textContent
  );

  /* 8.3 start 不再被慢检测卡住：首份快照立刻是 running */
  resetPage();
  makePage();
  const originalResolveSource = CLT.detector.resolveSource;
  CLT.detector.resolveSource = async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return { ok: true, data: { lang: 'en', confidence: 0.9 } };
  };
  const startedAt = Date.now();
  translator = new CLT.content.PageTranslator();
  const earlySnap = await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  const startElapsed = Date.now() - startedAt;
  check(
    '慢检测下 start 仍在 50ms 内返回 running',
    startElapsed < 50 && earlySnap.data.status === 'running',
    { startElapsed, status: earlySnap.data.status }
  );
  await waitIdle(translator, 3000);
  CLT.detector.resolveSource = originalResolveSource;

  /* 8.4 诊断打点：collect/resolve/batch/apply/finish 全链路可见 */
  resetPage();
  makePage();
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const diagSnap = translator.snapshot();
  check(
    '诊断覆盖四个卡点',
    ['collect', 'resolve', 'batch', 'apply', 'finish'].every((key) => diagSnap.diag[key]),
    Object.keys(diagSnap.diag)
  );
  check(
    '诊断出口写入 html[data-clt-diag]（控制台一行可读）',
    !!document.documentElement.getAttribute('data-clt-diag')
  );

  /* 8.5 全跳过 / 未落地 / 批次失败都要显式标记 */
  const skipProbe = new CLT.content.PageTranslator();
  skipProbe.total = 3;
  skipProbe.processed = 3;
  skipProbe.stats.skipped = 3;
  skipProbe.finish();
  check('全段落跳过 → note=all-skipped', skipProbe.snapshot().note === 'all-skipped', skipProbe.snapshot().note);

  const detached = new FakeElement('p', { text: 'Detached paragraph text.' });
  const applyProbe = new CLT.content.PageTranslator();
  const applied = applyProbe.applyTranslation({ mode: 'block', el: detached, id: 'x' }, '译文');
  check(
    '节点失效时 apply 返回 false 并计入未落地',
    applied === false && applyProbe.stats.applySkipped === 1,
    applyProbe.stats
  );

  const batchProbe = new CLT.content.PageTranslator();
  batchProbe.status = 'running';
  batchProbe.runToken = 1;
  batchProbe.controller = new AbortController();
  batchProbe.onBatchError([{ id: 'b' }], { done: 0 }, { code: 'E_TIMEOUT', message: 'timeout' }, 1, 0);
  const batchErrSnap = batchProbe.snapshot();
  check(
    '批次失败计数且诊断保留错误码',
    batchErrSnap.stats.batchFailures === 1 &&
      batchErrSnap.diag['batch-error'] &&
      batchErrSnap.diag['batch-error'].code === 'E_TIMEOUT',
    batchErrSnap.diag
  );

  /* 8.6 SPA 换掉 Text 节点：按原文重新绑定后仍能写入 */
  resetPage();
  const rebindHost = new FakeElement('div');
  const liveText = makeTextNode('Rebind me please.', rebindHost);
  rebindHost.appendChild(liveText);
  document.body.appendChild(rebindHost);
  const staleText = makeTextNode('Rebind me please.', null);
  const rebindUnit = { mode: 'inplace', node: staleText, el: rebindHost, text: 'Rebind me please.', id: 'r' };
  const rebindProbe = new CLT.content.PageTranslator();
  check(
    '失效节点按原文在同一父元素内重新绑定',
    rebindProbe.canReplaceInPlace(rebindUnit) === true && rebindUnit.node === liveText,
    rebindUnit.node === liveText
  );

  /* 8.7 Tokopedia 式卡片：正文在 a/span 叶子节点，外层含块级子元素 */
  resetPage();
  const productCard = new FakeElement('div');
  productCard.appendChild(new FakeElement('div', { text: 'Diskon' }));
  const productLink = new FakeElement('a');
  const productTitle = new FakeElement('span', { text: 'Sepatu pria original murah' });
  productLink.appendChild(productTitle);
  productCard.appendChild(productLink);
  document.body.appendChild(productCard);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'id', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const productSnap = translator.snapshot();
  check(
    '叶子 span 里的商品标题被收集并翻译',
    productTitle.textContent === '译:Sepatu pria original murah',
    productTitle.textContent
  );
  check('收集诊断区分 block/inplace', productSnap.diag.collect.inplace >= 1 && productSnap.diag.collect.units >= 2, productSnap.diag.collect);
  check('印尼电商价格不作为翻译单元', CLT.domRules.classifyText('Rp 129.000') === 'price');

  /* 8.8 <main> 内的正文必须照常翻译（回归：排除"MAIN 不翻译"的猜测） */
  resetPage();
  const mainRegion = new FakeElement('main');
  const mainPara = new FakeElement('p', { text: 'Paragraph inside the main landmark.' });
  mainRegion.appendChild(mainPara);
  document.body.appendChild(mainRegion);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check('main 内段落被收集并翻译', hasTranslationAfter(mainPara), mainPara.nextElementSibling && mainPara.nextElementSibling.textContent);
  check('main 本身不产生多余译文节点', document.querySelectorAll('[data-clt="tr"]').length === 1, document.querySelectorAll('[data-clt="tr"]').length);

  /* 8.10 常规 collect 为 0 时启用文本节点兜底，不再报 no-units */
  resetPage();
  document.body.appendChild(new FakeElement('p', { text: 'Fallback paragraph with real text.' }));
  const originalCollector = CLT.pageCollector;
  CLT.pageCollector = Object.assign({}, originalCollector, {
    collect: () => ({
      units: [],
      chars: 0,
      truncated: false,
      skips: { blockedAncestor: 0, hidden: 1, noText: 0, budget: 0 }
    })
  });
  translator = new CLT.content.PageTranslator();
  const fallbackStarted = await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check('兜底收集后不再 no-units', fallbackStarted.data.note !== 'no-units' && translator.snapshot().progress.total === 1, fallbackStarted.data);
  check('诊断标记 fallbackUsed 与跳过原因', translator.snapshot().diag.collect.fallbackUsed === true && !!translator.snapshot().diag.collect.skips, translator.snapshot().diag.collect);
  CLT.pageCollector = originalCollector;

  /* 8.9 源语言判定改为 HTML lang，不再读置信度 */
  const sampleProbe = new CLT.content.PageTranslator();
  const longIndonesian = 'Tokopedia merupakan salah satu situs jual beli online di Indonesia. '.repeat(4);
  sampleProbe.units = [
    { text: 'Download Tokopedia App', chars: 22 },
    { text: longIndonesian, chars: longIndonesian.length }
  ];
  check('取样优先长正文而非英文导航词', sampleProbe.sampleText('zh-Hans').startsWith('Tokopedia'));

  const originalDetector = CLT.detector;
  const originalHtmlLang = document.documentElement.getAttribute('lang');
  CLT.detector = {
    resolveSource: async () => {
      throw new Error('HTML lang 存在时不应调用检测器');
    },
    dispose: async () => true
  };
  document.documentElement.setAttribute('lang', 'id-ID');

  resetPage();
  document.body.appendChild(new FakeElement('p', { text: 'Tokopedia merupakan situs jual beli online.' }));
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const htmlLangSnap = translator.snapshot();
  check('页面级源语言来自 html lang', htmlLangSnap.pair.src === 'id', htmlLangSnap.pair);
  check('诊断策略为 html-lang', htmlLangSnap.diag.resolve.strategy === 'html-lang', htmlLangSnap.diag.resolve);

  const overrideEl = new FakeElement('p', { text: 'English paragraph with its own lang.' });
  overrideEl.setAttribute('lang', 'en-US');
  const unitProbe = new CLT.content.PageTranslator();
  unitProbe.pairInfo = { src: 'id', tgt: 'zh-Hans' };
  unitProbe.enginePair = { source: 'id', target: 'zh-Hans' };
  unitProbe.autoSource = true;
  const unitSource = await unitProbe.resolveUnitSource({
    text: 'English paragraph with its own lang.',
    el: overrideEl
  });
  check('单元 lang 覆盖页面 lang', unitSource === 'en', unitSource);
  check('单元 lang 计入逐段识别统计', unitProbe.stats.unitDetected === 1, unitProbe.stats);

  const manualProbe = new CLT.content.PageTranslator();
  manualProbe.pairInfo = { src: 'en', tgt: 'zh-Hans' };
  manualProbe.enginePair = { source: 'en', target: 'zh-Hans' };
  manualProbe.autoSource = false;
  const manualSource = await manualProbe.resolveUnitSource({ text: 'Tokopedia merupakan situs jual beli online.' });
  check('手动指定源语言时不按 lang 覆盖', manualSource === 'en', manualSource);

  CLT.detector = originalDetector;
  if (originalHtmlLang === null) document.documentElement.removeAttribute('lang');
  else document.documentElement.setAttribute('lang', originalHtmlLang);

  /* 8.11 input/textarea placeholder 翻译与恢复 */
  resetPage();
  const searchInput = new FakeElement('input');
  searchInput.setAttribute('placeholder', 'Cari produk di Tokopedia');
  const noteArea = new FakeElement('textarea');
  noteArea.setAttribute('placeholder', 'Masukan nomor telepon');
  const passwordInput = new FakeElement('input');
  passwordInput.setAttribute('type', 'password');
  passwordInput.setAttribute('placeholder', 'Kata sandi rahasia');
  const numericInput = new FakeElement('input');
  numericInput.setAttribute('placeholder', '12345678');
  const dateInput = new FakeElement('input');
  dateInput.setAttribute('placeholder', 'DD/MM/YYYY');
  const emptyInput = new FakeElement('input');
  emptyInput.setAttribute('placeholder', '   ');
  for (const element of [searchInput, noteArea, passwordInput, numericInput, dateInput, emptyInput]) {
    document.body.appendChild(element);
  }

  check('日期模板被分类为 date-template', CLT.domRules.classifyText('DD/MM/YYYY') === 'date-template');

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const placeholderSnap = translator.snapshot();
  check('只收集有效 placeholder（密码/数字/日期模板/空白被忽略）', placeholderSnap.progress.total === 2, placeholderSnap.progress);
  check(
    'input placeholder 翻译成功',
    searchInput.getAttribute('placeholder') === '译:Cari produk di Tokopedia',
    searchInput.getAttribute('placeholder')
  );
  check(
    'textarea placeholder 翻译成功',
    noteArea.getAttribute('placeholder') === '译:Masukan nomor telepon',
    noteArea.getAttribute('placeholder')
  );
  check('placeholder 翻译单独计数', placeholderSnap.stats.placeholder === 2 && placeholderSnap.diag.apply.placeholder === 2, placeholderSnap.stats);
  check('密码框 placeholder 未被改动', passwordInput.getAttribute('placeholder') === 'Kata sandi rahasia');

  // 框架把 placeholder 写回原文时，onMutations 只贴回我们翻译过的属性
  searchInput.setAttribute('placeholder', 'Cari produk di Tokopedia');
  translator.onMutations([{ type: 'attributes', target: searchInput, attributeName: 'placeholder' }]);
  check(
    '属性覆写为原文时自动贴回译文',
    searchInput.getAttribute('placeholder') === '译:Cari produk di Tokopedia',
    searchInput.getAttribute('placeholder')
  );
  searchInput.setAttribute('placeholder', 'Cari produk versi baru');
  translator.onMutations([{ type: 'attributes', target: searchInput, attributeName: 'placeholder' }]);
  check(
    '页面写入新 placeholder 时不被覆盖',
    searchInput.getAttribute('placeholder') === 'Cari produk versi baru',
    searchInput.getAttribute('placeholder')
  );

  translator.restore();
  check(
    'restore 还原 placeholder 原文',
    noteArea.getAttribute('placeholder') === 'Masukan nomor telepon' &&
      searchInput.getAttribute('placeholder') === 'Cari produk versi baru',
    { search: searchInput.getAttribute('placeholder'), note: noteArea.getAttribute('placeholder') }
  );

  /* 8.12 属性翻译：title / alt / aria-*（Google 桌面翻译同样会翻） */
  resetPage();
  const attrPara = new FakeElement('p');
  const iconBtn = new FakeElement('button');
  iconBtn.setAttribute('aria-label', 'Open settings');
  iconBtn.setAttribute('title', 'Settings');
  const logoImg = new FakeElement('img');
  logoImg.setAttribute('alt', 'Company logo');
  attrPara.appendChild(iconBtn);
  attrPara.appendChild(logoImg);
  document.body.appendChild(attrPara);

  const linkPara = new FakeElement('p');
  linkPara.appendChild(makeTextNode('Read the ', linkPara));
  const docLink = new FakeElement('a', { text: 'documentation' });
  docLink.setAttribute('title', 'Open documentation');
  linkPara.appendChild(docLink);
  document.body.appendChild(linkPara);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  const attrSnap = translator.snapshot();

  check('图标按钮 aria-label 被翻译', iconBtn.getAttribute('aria-label') === '译:Open settings');
  check('图标按钮 title 被翻译', iconBtn.getAttribute('title') === '译:Settings');
  check('图片 alt 被翻译', logoImg.getAttribute('alt') === '译:Company logo');
  check('正文链接的 title 也被翻译', docLink.getAttribute('title') === '译:Open documentation');
  check(
    '属性翻译单独计数（与 placeholder 区分）',
    attrSnap.stats.attribute === 4 && attrSnap.stats.placeholder === 0,
    attrSnap.stats
  );

  iconBtn.setAttribute('title', 'Settings');
  translator.onMutations([{ type: 'attributes', target: iconBtn, attributeName: 'title' }]);
  check(
    '框架把 title 写回原文时自动贴回译文',
    iconBtn.getAttribute('title') === '译:Settings',
    iconBtn.getAttribute('title')
  );

  translator.restore();
  check(
    'restore 还原全部属性原文',
    iconBtn.getAttribute('aria-label') === 'Open settings' &&
      iconBtn.getAttribute('title') === 'Settings' &&
      logoImg.getAttribute('alt') === 'Company logo' &&
      docLink.getAttribute('title') === 'Open documentation',
    {
      label: iconBtn.getAttribute('aria-label'),
      title: iconBtn.getAttribute('title'),
      alt: logoImg.getAttribute('alt'),
      link: docLink.getAttribute('title')
    }
  );

  /* 8.13 整句连译：链接内外作为一句话送翻，片段按位置写回 */
  resetPage();
  const runPara = new FakeElement('p');
  const runText1 = makeTextNode('Read ', runPara);
  const runLink = new FakeElement('a', { text: 'the docs' });
  const runText2 = makeTextNode(' now.', runPara);
  runPara.appendChild(runText1);
  runPara.appendChild(runLink);
  runPara.appendChild(runText2);
  document.body.appendChild(runPara);

  state.translateImpl = (text) =>
    text.replace('Read', '阅读').replace('the docs', '文档').replace('now', '现在');

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);

  const runInput = state.texts.find((text) => /Read/.test(text)) || '';
  check(
    '整句连译：链接文字与上下文一次送翻',
    state.translateCalls === 1 && /the docs/.test(runInput) && /[\uE200]/u.test(runInput),
    { calls: state.translateCalls, input: runInput }
  );
  check(
    '整句连译：译文片段按原文位置写回',
    runText1.nodeValue.includes('阅读') &&
      runLink.textContent === '文档' &&
      runText2.nodeValue.includes('现在'),
    [runText1.nodeValue, runLink.textContent, runText2.nodeValue]
  );
  check(
    '整句连译：链接元素仍在原位且未插入块级译文',
    runLink.parentNode === runPara && runPara.children.length === 1,
    runPara.children.length
  );

  /* 8.14 中文段落里的英文链接：整段判为目标语言后仍补翻外语片段 */
  resetPage();
  const mixedRun = new FakeElement('p');
  const mixedZh1 = makeTextNode('这是一段中文说明，链接：', mixedRun);
  const mixedEnLink = new FakeElement('a', { text: 'English documentation' });
  const mixedZh2 = makeTextNode('，请阅读。', mixedRun);
  mixedRun.appendChild(mixedZh1);
  mixedRun.appendChild(mixedEnLink);
  mixedRun.appendChild(mixedZh2);
  document.body.appendChild(mixedRun);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);

  check('中文段落里的英文链接被补翻', mixedEnLink.textContent === '译:English documentation', mixedEnLink.textContent);
  check(
    '中文段落自身的文字保持原样',
    mixedZh1.nodeValue === '这是一段中文说明，链接：' && mixedZh2.nodeValue === '，请阅读。',
    [mixedZh1.nodeValue, mixedZh2.nodeValue]
  );

  /* 8.14b 长中文段 + 短英文链接：不能因整段汉字占比高而提前退出 */
  resetPage();
  const longZhText = '这是一段很长的中文说明文字，用来模拟真实文章段落与上下文。'.repeat(8);
  const longZhPara = new FakeElement('p');
  const longZh1 = makeTextNode(`${longZhText}参考：`, longZhPara);
  const longZhLink = new FakeElement('a', { text: 'Documentation' });
  const longZh2 = makeTextNode('。', longZhPara);
  longZhPara.appendChild(longZh1);
  longZhPara.appendChild(longZhLink);
  longZhPara.appendChild(longZh2);
  document.body.appendChild(longZhPara);

  translator = new CLT.content.PageTranslator();
  const longZhStart = await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  check(
    '长中文段未被整页早退',
    longZhStart.data.note !== 'same-language' && translator.snapshot().note !== 'same-language',
    { startNote: longZhStart.data.note, endNote: translator.snapshot().note }
  );
  check('长中文段里的短英文链接仍被翻译', longZhLink.textContent === '译:Documentation', longZhLink.textContent);
  check('长中文段自身保持不变', longZh1.nodeValue.startsWith('这是一段很长的中文'), longZh1.nodeValue.slice(0, 20));

  /* 8.15 整句连译：二次运行命中页内记忆，刷新后命中片段缓存 */
  resetPage();
  const rerunPara = new FakeElement('p');
  rerunPara.appendChild(makeTextNode('Read ', rerunPara));
  const rerunLink = new FakeElement('a', { text: 'the docs' });
  rerunPara.appendChild(rerunLink);
  rerunPara.appendChild(makeTextNode(' now.', rerunPara));
  document.body.appendChild(rerunPara);

  state.translateImpl = (text) =>
    text.replace('Read', '阅读').replace('the docs', '文档').replace('now', '现在');

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  const callsAfterFirstRun = state.translateCalls;
  translator.restore();

  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  check(
    '整句连译二次运行命中页内记忆',
    state.translateCalls === callsAfterFirstRun && rerunLink.textContent === '文档',
    { calls: state.translateCalls, link: rerunLink.textContent }
  );

  resetPage();
  const cachedPara = new FakeElement('p');
  cachedPara.appendChild(makeTextNode('Read ', cachedPara));
  const cachedLink = new FakeElement('a', { text: 'the docs' });
  cachedPara.appendChild(cachedLink);
  cachedPara.appendChild(makeTextNode(' now.', cachedPara));
  document.body.appendChild(cachedPara);
  cacheStub.hits = {
    'en|Read': '阅读',
    'en|the docs': '文档',
    'en|now.': '现在。'
  };

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  check(
    '整句连译：片段缓存命中后拼回整句、不调模型',
    state.translateCalls === 0 && cachedLink.textContent === '文档',
    { calls: state.translateCalls, link: cachedLink.textContent }
  );

  /* 7b. 空转防御：收集到单元却一段没处理 */
  const guard = new CLT.content.PageTranslator();
  guard.total = 23;
  guard.processed = 0;
  guard.finish();
  check('零处理必须报错而不是报"完成"', guard.snapshot().status === 'error', guard.snapshot().status);
  check(
    '防御错误带明确错误码',
    guard.snapshot().error && guard.snapshot().error.code === 'E_INTERNAL',
    guard.snapshot().error
  );

  /* 9. token 占位保护：整句翻译，缩写/驼峰/单位原样回填 */
  resetPage();
  const tokenPara = new FakeElement('p', { text: 'Use the API with getUserName in 10ms.' });
  document.body.appendChild(tokenPara);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check(
    '句内 API / getUserName / 10ms 原样保留',
    state.texts.some((text) => text.includes('\uE0001\uE001') && text.includes('\uE0002\uE001') && text.includes('\uE0003\uE001')),
    state.texts
  );
  const tokenNode = document.querySelectorAll('[data-clt="tr"]')[0];
  check(
    '译文里占位符已回填为原 token',
    !!tokenNode && tokenNode.textContent.includes('API') && tokenNode.textContent.includes('getUserName') &&
      tokenNode.textContent.includes('10ms') && !tokenNode.textContent.includes('\uE000'),
    tokenNode && tokenNode.textContent
  );

  /* 10. 相邻文本节点：首尾空格保留、restore 还原 */
  resetPage();
  const spacesP = new FakeElement('p');
  const spaces1 = makeTextNode('foo ', spacesP);
  const spaces2 = makeTextNode(' bar', spacesP);
  spacesP.appendChild(spaces1);
  spacesP.appendChild(spaces2);
  document.body.appendChild(spacesP);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  check(
    '相邻文本节点首尾空白写回不丢',
    spaces1.nodeValue.startsWith(' ') === false &&
      spaces1.nodeValue.endsWith(' ') === true &&
      spaces2.nodeValue.startsWith(' ') === true,
    [spaces1.nodeValue, spaces2.nodeValue]
  );
  translator.restore();
  check('相邻文本节点 restore 精确还原', spaces1.nodeValue === 'foo ' && spaces2.nodeValue === ' bar', [spaces1.nodeValue, spaces2.nodeValue]);

  /* 11. 含被跳过内联元素的段落：整句翻译，内联元素保持原位 */
  resetPage();
  const inlineP = new FakeElement('p');
  inlineP.appendChild(makeTextNode('Use ', inlineP));
  inlineP.appendChild(new FakeElement('code', { text: 'x=1' }));
  inlineP.appendChild(makeTextNode(' then press ', inlineP));
  inlineP.appendChild(new FakeElement('kbd', { text: 'Enter' }));
  document.body.appendChild(inlineP);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  check(
    '内联 code/kbd 不进翻译队列',
    state.texts.every((text) => !text.includes('x=1') && !text.includes('Enter')),
    state.texts
  );
  check(
    '内联元素仍在原位且原文未变',
    inlineP.children.length === 2 && inlineP.children[0].textContent === 'x=1' && inlineP.children[1].textContent === 'Enter',
    inlineP.textContent
  );
  check('整句译文写入首节点', inlineP.childNodes[0].nodeValue.includes('译:Use'), inlineP.childNodes[0].nodeValue);
  translator.restore();
  check('整句组 restore 还原各节点', inlineP.childNodes[0].nodeValue === 'Use ' && inlineP.childNodes[2].nodeValue === ' then press ', inlineP.textContent);

  /* 11.5 译文与原文相同的片段不能进 replacedTexts，否则 observer 自激卡死 */
  resetPage();
  const sameP = new FakeElement('p');
  sameP.appendChild(makeTextNode('Same ', sameP));
  sameP.appendChild(new FakeElement('code', { text: 'x' }));
  sameP.appendChild(makeTextNode('.', sameP));
  document.body.appendChild(sameP);
  // 整句译文原样返回：两个文本片段都与原文相同
  state.translateImpl = (text) => text;
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  const unchangedNodes = sameP.childNodes.filter((node) => node.nodeType === 3);
  check(
    '相同译文不写入 replacedTexts（阻断 observer 自激）',
    unchangedNodes.every((node) => !translator.replacedTexts.has(node)),
    unchangedNodes.map((node) => node.nodeValue)
  );
  // 模拟 MutationObserver 对 characterData 的回调，不应该反复写回
  const beforeCallbacks = unchangedNodes.map((node) => node.nodeValue).join('|');
  for (let i = 0; i < 5; i += 1) {
    translator.onMutations(unchangedNodes.map((target) => ({ type: 'characterData', target })));
  }
  check(
    '重复 characterData 回调不改变节点（无死循环）',
    unchangedNodes.map((node) => node.nodeValue).join('|') === beforeCallbacks,
    unchangedNodes.map((node) => node.nodeValue)
  );

  /* 12. 缓存键带源语言 */
  resetPage();
  const cacheProbe = new CLT.content.PageTranslator();
  cacheProbe.cacheEnabled = true;
  cacheStub.hits = { 'en|Shared phrase': '英文译文', 'de|Shared phrase': '德文译文' };
  cacheProbe.prefetched.set('en|Shared phrase', '英文译文');
  cacheProbe.prefetched.set('de|Shared phrase', '德文译文');
  check(
    'prefetch 按 source|text 命中不同译文',
    cacheProbe.prefetched.get('en|Shared phrase') === '英文译文' &&
      cacheProbe.prefetched.get('de|Shared phrase') === '德文译文'
  );
  await cacheProbe.queueWrite('Shared phrase', '英文译文', 'en');
  await cacheProbe.queueWrite('Shared phrase', '德文译文', 'de');
  await cacheProbe.flushWrites();
  check(
    '缓存写入按源语言分组',
    cacheStub.putSources.includes('en') && cacheStub.putSources.includes('de') && cacheStub.puts.length === 2,
    cacheStub.putSources
  );

  /* 13. 中文分块拼接不加空格 */
  resetPage();
  const zhProbe = new CLT.content.PageTranslator();
  zhProbe.pairInfo = { src: 'en', tgt: 'zh-Hans' };
  zhProbe.enginePair = { source: 'en', target: 'zh-Hans' };
  zhProbe.controller = new AbortController();
  const zhResult = await zhProbe.translateText('第一句话。 第二句话。', 'en');
  check('中文分块之间不插空格', !zhResult.includes('  ') && zhResult.indexOf('第二句话') > 0, zhResult);

  /* 14. H1：片段数与内联元素不匹配时回退逐节点，且重复下标绝不写空串 */
  resetPage();
  const malformed = new FakeElement('p');
  malformed.appendChild(makeTextNode('Read ', malformed));
  const malformedCode = new FakeElement('code', { text: 'x = 1' });
  malformed.appendChild(malformedCode);
  malformed.appendChild(makeTextNode(' and open ', malformed));
  const malformedLink = new FakeElement('a', { text: 'the docs' });
  malformed.appendChild(malformedLink);
  document.body.appendChild(malformed);

  const malformedUnits = CLT.pageCollector.collect(document.body, { mode: 'immersive' }).units;
  check(
    '链接与代码混排 → 整句连译（不再逐节点拆开）',
    malformedUnits.length === 1 && malformedUnits[0].mode === 'inplace-run',
    malformedUnits.map((unit) => `${unit.mode}:${unit.text}`)
  );

  // 模型把分隔占位符吞掉：整句写回必须失败，并退回逐节点翻译
  state.translateImpl = (text) => `译:${text.replace(/[\uE200-\uE201]/g, '')}`;

  const malformedProbe = new CLT.content.PageTranslator();
  malformedProbe.status = 'running';
  malformedProbe.pairInfo = { src: 'en', tgt: 'zh-Hans' };
  malformedProbe.enginePair = { source: 'en', target: 'zh-Hans' };
  malformedProbe.controller = new AbortController();
  malformedProbe.runToken = 1;
  for (const unit of malformedUnits) await malformedProbe.translateUnit(unit, 1);
  check(
    '占位符损坏时回退逐节点翻译且链接文本不被清空',
    malformedLink.textContent === '译:the docs' &&
      malformed.childNodes[0].nodeValue.includes('译:Read'),
    [malformedLink.textContent, malformed.childNodes[0].nodeValue]
  );

  const guardProbe = new CLT.content.PageTranslator();
  const guardA = makeTextNode('A ', malformed);
  const guardB = makeTextNode('B ', malformed);
  const guardC = makeTextNode('C', malformed);
  const guardUnit = {
    id: 'guard',
    mode: 'inplace-group',
    node: guardA,
    el: malformed,
    text: 'A x B C',
    lead: '',
    trail: '',
    groupParts: [
      { type: 'text', node: guardA },
      { type: 'inline', el: malformedCode, placeholder: '\uE1001\uE101' },
      { type: 'text', node: guardB },
      { type: 'text', node: guardC }
    ]
  };
  const guardApplied = guardProbe.applyInPlace(guardUnit, '甲 \uE1001\uE101 乙 丙');
  check(
    '重复片段下标整段放弃、不清空非空原文',
    guardApplied === false &&
      guardA.nodeValue === 'A ' &&
      guardB.nodeValue === 'B ' &&
      guardC.nodeValue === 'C' &&
      guardProbe.stats.applySkipped === 1,
    [guardApplied, guardA.nodeValue, guardB.nodeValue, guardC.nodeValue, guardProbe.stats.applySkipped]
  );

  /* 15. H2：中文页翻日文不能被整页判成“已是目标语言”；日文段落翻中文不能被跳过 */
  resetPage();
  const zhForJa = new FakeElement('p', { text: '这是一段需要翻译成日文的中文内容。' });
  document.body.appendChild(zhForJa);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'ja', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const zhJaSnap = translator.snapshot();
  check(
    '中文页翻日文会真正进入翻译',
    state.translateCalls > 0 && hasTranslationAfter(zhForJa),
    { calls: state.translateCalls, note: zhJaSnap.note, text: zhForJa.textContent }
  );
  check(
    '中文页翻日文不会被判成同语言/全跳过',
    zhJaSnap.note !== 'same-language' && zhJaSnap.note !== 'all-skipped',
    zhJaSnap.note
  );
  check('中文段按文字判定为 zh 源语言', state.pairs[0] && state.pairs[0].source === 'zh-Hans', state.pairs[0]);

  resetPage();
  const jaForZh = new FakeElement('p', { text: '東京都内の飲食店における営業時間の短縮要請について' });
  document.body.appendChild(jaForZh);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check(
    '日文段落翻中文不会被判成已是目标语言',
    state.translateCalls > 0 && hasTranslationAfter(jaForZh) && state.pairs[0] && state.pairs[0].source === 'ja',
    { calls: state.translateCalls, pair: state.pairs[0], note: translator.snapshot().note }
  );

  /* 16. H3：检测模型缺失走 missing-models，而不是 TypeError/E_BAD_REQUEST */
  resetPage();
  document.documentElement.removeAttribute('lang');
  const noDetPara = new FakeElement('p', { text: 'This page has no html lang attribute at all.' });
  document.body.appendChild(noDetPara);
  const originalDetectorResolve = CLT.detector.resolveSource;
  CLT.detector.resolveSource = async () => ({
    ok: false,
    error: { code: 'E_NEED_USER_GESTURE', message: '缺检测模型', retryable: true, detail: null }
  });
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const noDetSnap = translator.snapshot();
  CLT.detector.resolveSource = originalDetectorResolve;
  check(
    '缺检测模型不再把整页判成错误',
    noDetSnap.status !== 'error' && (!noDetSnap.error || noDetSnap.error.code !== 'E_BAD_REQUEST'),
    { status: noDetSnap.status, error: noDetSnap.error }
  );
  check('缺检测模型被记录', noDetSnap.missingModels.some((model) => model.kind === 'detector'), noDetSnap.missingModels);
  check('缺检测模型走 missing-models', noDetSnap.note === 'missing-models', noDetSnap.note);

  /* 17. H4：块容器自身的直接文本不再丢失 */
  resetPage();
  const directHost = new FakeElement('div');
  directHost.appendChild(makeTextNode('Read the intro text before the list and keep reading.', directHost));
  const nestedPara = new FakeElement('p', { text: 'Nested paragraph that also needs translation.' });
  directHost.appendChild(nestedPara);
  const flexHost = new FakeElement('div');
  flexHost.__display = 'flex';
  flexHost.appendChild(makeTextNode('Flex row text without span wrappers.', flexHost));
  const flexPeers = new FakeElement('div');
  flexPeers.__display = 'flex';
  flexPeers.appendChild(makeTextNode('Total ', flexPeers));
  flexPeers.appendChild(new FakeElement('div', { text: 'First peer card text.' }));
  flexPeers.appendChild(new FakeElement('div', { text: 'Second peer card text.' }));
  document.body.appendChild(directHost);
  document.body.appendChild(flexHost);
  document.body.appendChild(flexPeers);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check(
    '块容器直接文本被原地翻译',
    directHost.childNodes[0].nodeValue.includes('译:Read the intro text'),
    directHost.childNodes[0].nodeValue
  );
  check('块内嵌套段落仍走双语插入', hasTranslationAfter(nestedPara));
  check(
    '横向 flex 容器的裸文本也被翻译',
    flexHost.childNodes[0].nodeValue.includes('译:Flex row text'),
    flexHost.childNodes[0].nodeValue
  );
  check(
    '整组收集时 flex 行自身的裸文本不丢',
    flexPeers.childNodes[0].nodeValue.includes('译:Total'),
    flexPeers.childNodes[0].nodeValue
  );

  /* 18. H5：no-units 早退仍启动观察器，后续内容可补翻 */
  resetPage();
  const earlyProbe = new CLT.content.PageTranslator();
  let observerStarts = 0;
  const earlyStartObserver = earlyProbe.startObserver.bind(earlyProbe);
  earlyProbe.startObserver = function startObserverSpy() {
    observerStarts += 1;
    return earlyStartObserver();
  };
  const emptyStart = await earlyProbe.start({ source: 'en', target: 'zh-Hans', dynamic: true, mode: 'bilingual' });
  const emptySnap = earlyProbe.snapshot();
  check(
    '空页面仍返回 done/no-units',
    emptyStart.ok && emptySnap.status === 'done' && emptySnap.note === 'no-units',
    { status: emptySnap.status, note: emptySnap.note }
  );
  check('早退路径也启动观察器', observerStarts >= 1, observerStarts);

  const lateDynPara = new FakeElement('p', { text: 'Content rendered after the first click.' });
  document.body.appendChild(lateDynPara);
  earlyProbe.dynamicRoots.push(lateDynPara);
  await earlyProbe.translateDynamic();
  check(
    '早退后新增内容可被补翻',
    hasTranslationAfter(lateDynPara),
    lateDynPara.nextElementSibling && lateDynPara.nextElementSibling.textContent
  );

  /* 19. M1：占位符被模型改坏 + 降级重译仍拿回原文 → 不插原文、不写缓存 */
  resetPage();
  const tokenLossPara = new FakeElement('p', { text: 'Install the API and retry the request.' });
  document.body.appendChild(tokenLossPara);
  // 模型把占位符全部删掉，且"不加占位重译"也原样返回：最终只能是跳过，不是已翻译
  state.translateImpl = (text) => text.replace(/\uE000\d+\uE001/gu, '');
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const tokenLostSnap = translator.snapshot();
  check(
    '占位符丢失后重译仍未产出译文：计入跳过/失败而不是已翻译',
    tokenLostSnap.stats.translated === 0 &&
      tokenLostSnap.stats.failed + tokenLostSnap.stats.skipped >= 1,
    tokenLostSnap.stats
  );
  check('占位符丢失不插入原文译文', tokenLossPara.nextElementSibling === null);
  check('占位符丢失不写缓存', cacheStub.puts.length === 0, cacheStub.puts);

  /* 19a. 长段落里模型弄丢一个占位符：只降级重译该块，整段仍然有译文 */
  resetPage();
  const longTokenPara = new FakeElement('p', {
    text:
      'Dear support team, I am encountering the CLI error again after reinstalling. ' +
      'The request fails with a timeout in VPN mode, and the OS version is Windows 11. ' +
      'Please review the API configuration and try the request again.'
  });
  document.body.appendChild(longTokenPara);
  state.translateImpl = (text) =>
    `译:${text.replace(/\uE000(\d+)\uE001/gu, (match, id) => (id === '1' ? '' : match))}`;
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const retriedSnap = translator.snapshot();
  check(
    '占位符丢失时降级重译，整段不再整块消失',
    retriedSnap.stats.translated === 1 && hasTranslationAfter(longTokenPara),
    {
      stats: retriedSnap.stats,
      next: longTokenPara.nextElementSibling && longTokenPara.nextElementSibling.textContent
    }
  );
  check('降级重译在诊断里可见', !!retriedSnap.diag['token-retry'], retriedSnap.diag['token-retry']);
  check('降级重译只重试该块一次', state.translateCalls === 2, state.translateCalls);

  /* 19b. 支持论坛长帖：<br> 分段 + 内联自定义元素 + 结尾裸域名，整块不能被判成 path */
  resetPage();
  const forumPost = new FakeElement('div', { className: 'child' });
  forumPost.appendChild(makeTextNode('Dear Google Support Team,', forumPost));
  forumPost.appendChild(new FakeElement('br'));
  forumPost.appendChild(
    makeTextNode('I am encountering this error when trying to use Antigravity CLI.', forumPost)
  );
  forumPost.appendChild(new FakeElement('br'));
  forumPost.appendChild(makeTextNode('⚠ You do not have a valid license of this product. (#3501)', forumPost));
  forumPost.appendChild(new FakeElement('br'));
  forumPost.appendChild(
    makeTextNode('Error ID: cc284804-3618-4bfe-8e81-3e4e2e268a4a-7-1001', forumPost)
  );
  forumPost.appendChild(new FakeElement('br'));
  const termsLink = new FakeElement('a');
  termsLink.setAttribute('href', 'http://policies.google.com/terms');
  const termsWidget = new FakeElement('b-external-hyperlink-widget');
  const termsInnerLink = new FakeElement('a');
  const termsText = new FakeElement('span', { text: 'policies.google.com/terms' });
  termsInnerLink.appendChild(termsText);
  termsWidget.appendChild(termsInnerLink);
  termsLink.appendChild(termsWidget);
  forumPost.appendChild(makeTextNode('Terms: ', forumPost));
  forumPost.appendChild(termsLink);
  document.body.appendChild(forumPost);

  const trailingDomainPara = new FakeElement('p', {
    text: 'Please read the terms at policies.google.com/terms'
  });
  document.body.appendChild(trailingDomainPara);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const forumSnap = translator.snapshot();
  check(
    '论坛长帖（以裸域名结尾）整块仍然被翻译',
    forumSnap.stats.translated === 2 && hasTranslationAfter(forumPost),
    {
      stats: forumSnap.stats,
      next: forumPost.nextElementSibling && forumPost.nextElementSibling.textContent.slice(0, 60)
    }
  );
  check(
    '以裸域名结尾的普通段落仍被翻译',
    hasTranslationAfter(trailingDomainPara),
    trailingDomainPara.nextElementSibling && trailingDomainPara.nextElementSibling.textContent
  );

  /* 19c. 同一帖子在沉浸式下也保留链接原文、只翻正文 */
  translator.restore();
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);
  check(
    '沉浸式：链接文本保持原文',
    termsText.textContent === 'policies.google.com/terms',
    termsText.textContent
  );
  check(
    '沉浸式：帖子正文被就地翻译',
    forumPost.textContent.startsWith('译:Dear Google Support Team,'),
    forumPost.textContent.slice(0, 60)
  );

  /* 19b. 旧缓存里的“原文译文”不得当作命中 */
  resetPage();
  const poisonedPara = new FakeElement('p', { text: 'Cached phrase that equals the source.' });
  document.body.appendChild(poisonedPara);
  cacheStub.hits = { 'en|Cached phrase that equals the source.': 'Cached phrase that equals the source.' };
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const poisonedSnap = translator.snapshot();
  check(
    '旧缓存里的原文译文按未命中处理并重新翻译',
    state.translateCalls === 1 &&
      !!poisonedPara.nextElementSibling &&
      poisonedPara.nextElementSibling.textContent === '译:Cached phrase that equals the source.',
    {
      calls: state.translateCalls,
      next: poisonedPara.nextElementSibling && poisonedPara.nextElementSibling.textContent,
      stats: poisonedSnap.stats
    }
  );

  /* 20. M6：全大写标签与常见连字符词不再被冻结 */
  resetPage();
  const upperButton = new FakeElement('button', { text: 'SIGN IN' });
  const hyphenPara = new FakeElement('p', { text: 'We offer multi-language support for AI-powered teams.' });
  document.body.appendChild(upperButton);
  document.body.appendChild(hyphenPara);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check('全大写按钮文案被翻译', upperButton.textContent === '译:SIGN IN', upperButton.textContent);
  check(
    '连字符复合词随整句进入模型',
    state.texts.some((text) => text.includes('multi-language') && text.includes('AI-powered')),
    state.texts
  );

  /* 21. M7：同一文本在不同 [lang] 下不共用源语言缓存 */
  resetPage();
  const frPara = new FakeElement('p', { text: 'Bonjour le monde' });
  frPara.setAttribute('lang', 'fr');
  const dePara = new FakeElement('p', { text: 'Bonjour le monde' });
  dePara.setAttribute('lang', 'de');
  document.body.appendChild(frPara);
  document.body.appendChild(dePara);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const unitSources = state.pairs.map((pair) => pair.source);
  check(
    '相同文本按元素 lang 分别判定源语言',
    unitSources.includes('fr') && unitSources.includes('de'),
    unitSources
  );

  /* 22. M9：restore 覆盖嵌套 shadow root */
  resetPage();
  const outerHost = new FakeElement('div');
  const outerShadow = new FakeElement('div');
  const innerHost = new FakeElement('div');
  const innerShadow = new FakeElement('div');
  innerShadow.appendChild(new FakeElement('p', { text: 'Nested shadow paragraph to translate.' }));
  innerHost.shadowRoot = innerShadow;
  outerShadow.appendChild(innerHost);
  outerHost.shadowRoot = outerShadow;
  document.body.appendChild(outerHost);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check(
    '嵌套 shadow 内段落被翻译',
    innerShadow.querySelectorAll('[data-clt="tr"]').length === 1,
    innerShadow.textContent
  );
  translator.restore();
  check(
    'restore 清理嵌套 shadow 内的译文',
    innerShadow.querySelectorAll('[data-clt="tr"]').length === 0,
    innerShadow.querySelectorAll('[data-clt="tr"]').length
  );

  /* 23. Reddit 相邻 <p>：链接标签不得稀释整段语言判定 */
  resetPage();
  document.documentElement.setAttribute('lang', 'en');
  const redditHost = new FakeElement('div');
  redditHost.setAttribute('dir', 'auto');
  redditHost.setAttribute('id', 't3_1y09i19-post-rtjson-content');

  const redditP1 = new FakeElement('p', {
    text: '据中国媒体《财经报》报道，DeepSeek正计划以华为的Ascend 950芯片作为培训其next-generation型号DeepSeekV5的主要硬件。'
  });
  const redditP2 = new FakeElement('p', {
    text: "If confirmed, this could mark a major milestone for China's AI industry: a flagship AI model trained entirely on domestically developed AI accelerators."
  });
  const redditP3 = new FakeElement('p');
  redditP3.appendChild(makeTextNode('这也与我在之前的帖子中介绍的内容有关： ', redditP3));
  const redditA3 = new FakeElement('a', {
    text: "DeepSeek and Huawei's efforts to build an alternative to CUDA"
  });
  redditA3.setAttribute('href', 'https://www.reddit.com/r/DeepSeek/comments/1wxjisj/');
  redditP3.appendChild(redditA3);
  redditP3.appendChild(makeTextNode('.', redditP3));
  const redditP4 = new FakeElement('p', {
    text: 'DeepSeek and Huawei have reportedly been working on adapting and optimizing the software stack for Ascend hardware, including low-level operators and custom optimizations. Their work on TileLang and other computing and inter-chip communication tools could be an important part of making this transition possible.'
  });
  const redditP5 = new FakeElement('p', {
    text: 'According to the report, V5 would be the first DeepSeek flagship model to use Ascend hardware for training, rather than limiting its role to inference as in previous deployments.'
  });
  const redditP6 = new FakeElement('p', {
    text: '培训仍处于准备和选择阶段，该模型可能会在明年到来。'
  });
  const redditP7 = new FakeElement('p');
  const redditStrong7 = new FakeElement('strong', {
    text: "Could Huawei's Ascend 950 actually handle the full training workload of a frontier AI model?"
  });
  redditP7.appendChild(redditStrong7);
  const redditP8 = new FakeElement('p');
  redditP8.appendChild(makeTextNode('来源： ', redditP8));
  const redditA8 = new FakeElement('a');
  const redditStrong8 = new FakeElement('strong', { text: 'https://tech.ifeng.com/c/8xj7jf0n9fW' });
  redditA8.appendChild(redditStrong8);
  redditP8.appendChild(redditA8);

  for (const para of [redditP1, redditP2, redditP3, redditP4, redditP5, redditP6, redditP7, redditP8]) {
    redditHost.appendChild(para);
  }
  document.body.appendChild(redditHost);

  const redditUnits = CLT.pageCollector.collect(document.body, { mode: 'bilingual' }).units;
  check(
    'Reddit 结构：8 个 <p> 全部收集，无一段被过滤',
    redditUnits.length === 8,
    redditUnits.map((unit) => `${unit.mode}:${unit.text.slice(0, 12)}`)
  );
  check(
    'Reddit 结构：前 7 段走块级 sibling，来源段因短标签 + 链接走 inplace',
    redditUnits.slice(0, 7).every((unit) => unit.mode === 'sibling') &&
      redditUnits[7].mode === 'inplace',
    redditUnits.map((unit) => unit.mode)
  );
  check(
    'Reddit 结构：含链接段落保留整段文本（含 <a> 标签文字）',
    redditUnits[2].text.includes("DeepSeek and Huawei's efforts") && redditUnits[2].text.startsWith('这也与'),
    redditUnits[2].text
  );
  check(
    'ownTextOf 只取段落自身文本、排除链接标签',
    CLT.domRules.ownTextOf(redditP3).startsWith('这也与') &&
      !CLT.domRules.ownTextOf(redditP3).includes('DeepSeek'),
    CLT.domRules.ownTextOf(redditP3)
  );

  /* 23.1 逐段语言判定：混排段落必须与纯中文兄弟一致 */
  const redditProbe = new CLT.content.PageTranslator();
  redditProbe.pairInfo = { src: 'en', tgt: 'zh-Hans' };
  redditProbe.autoSource = true;
  const redditZh3 = await redditProbe.resolveUnitSource(redditUnits[2]);
  const redditZh2 = await redditProbe.resolveUnitSource(redditUnits[1]);
  check('Reddit 结构：目标中文时混排段落按自身中文跳过', redditZh3 === null, redditZh3);
  check('Reddit 结构：目标中文时紧邻英文段落仍为 en', redditZh2 === 'en', redditZh2);

  redditProbe.pairInfo = { src: 'en', tgt: 'en' };
  redditProbe.unitLang.clear();
  const redditEn3 = await redditProbe.resolveUnitSource(redditUnits[2]);
  const redditEn2 = await redditProbe.resolveUnitSource(redditUnits[1]);
  check('Reddit 结构：目标英文时混排段落按中文翻译', redditEn3 === 'zh-Hans', redditEn3);
  check('Reddit 结构：目标英文时紧邻英文段落跳过', redditEn2 === null, redditEn2);

  /* 23.2 端到端：目标中文只翻英文段，目标英文只翻中文段，不再因链接标签分裂 */
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check('Reddit 结构：目标中文时英文段落有双语译文', hasTranslationAfter(redditP2));
  check('Reddit 结构：目标中文时混排中文段落不整段重翻', !hasTranslationAfter(redditP3));
  check(
    'Reddit 结构：混排段落里的英文链接被补翻',
    redditA3.textContent.startsWith('译:'),
    redditA3.textContent
  );
  check(
    'Reddit 结构：混排段落的中文引导句保持原样',
    redditP3.childNodes[0].nodeValue.startsWith('这也与'),
    redditP3.childNodes[0].nodeValue
  );
  check('Reddit 结构：目标中文时纯中文段落不翻', !hasTranslationAfter(redditP1) && !hasTranslationAfter(redditP6));

  translator.restore();
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'en', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check('Reddit 结构：目标英文时混排中文段落被翻译', hasTranslationAfter(redditP3));
  check('Reddit 结构：目标英文时纯中文段落被翻译', hasTranslationAfter(redditP1) && hasTranslationAfter(redditP6));
  check(
    'Reddit 结构：目标英文时英文段落不重复插译文',
    !hasTranslationAfter(redditP2) && !hasTranslationAfter(redditP4)
  );

  /* 23.3 整块同语言时，块内外语内联文字仍要补翻 */
  resetPage();
  const inlineHostP = new FakeElement('p');
  inlineHostP.appendChild(makeTextNode('这是中文说明，后面是英文链接： ', inlineHostP));
  const inlineForeignA = new FakeElement('a', { text: 'Read the full English documentation here' });
  inlineHostP.appendChild(inlineForeignA);
  document.body.appendChild(inlineHostP);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check(
    '同语言块内的英文链接被原地补翻',
    inlineForeignA.textContent.startsWith('译:'),
    inlineForeignA.textContent
  );
  check(
    '同语言块自身的文字不动',
    inlineHostP.childNodes[0].nodeValue.startsWith('这是中文说明'),
    inlineHostP.childNodes[0].nodeValue
  );
  check('同语言块不额外插双语节点', !hasTranslationAfter(inlineHostP));

  /* 24. 译文节点被页面框架删除后要能补回来 */
  resetPage();
  const rerenderPara = new FakeElement('p', { text: 'Framework may remove the inserted translation span.' });
  document.body.appendChild(rerenderPara);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: true, mode: 'bilingual' });
  await waitIdle(translator);
  const firstSpan = rerenderPara.nextElementSibling;
  check('框架重渲染前：译文已插入', !!firstSpan && firstSpan.getAttribute('data-clt') === 'tr');
  firstSpan.remove();
  check('译文被删后原文块仍有完成标记', rerenderPara.hasAttribute('data-clt-state'));
  translator.onMutations([
    {
      type: 'childList',
      target: rerenderPara.parentNode,
      removedNodes: [firstSpan],
      addedNodes: [],
      previousSibling: rerenderPara
    }
  ]);
  check(
    '检测到译文被删：清标记并重新入队',
    !rerenderPara.hasAttribute('data-clt-state') && translator.dynamicRoots.includes(rerenderPara),
    { marker: rerenderPara.hasAttribute('data-clt-state'), roots: translator.dynamicRoots.length }
  );
  const callsBeforeRerender = state.translateCalls;
  await translator.translateDynamic();
  check(
    '被删译文按记忆重新插入（不再调模型）',
    hasTranslationAfter(rerenderPara) && state.translateCalls === callsBeforeRerender,
    {
      calls: state.translateCalls,
      callsBefore: callsBeforeRerender,
      next: rerenderPara.nextElementSibling && rerenderPara.nextElementSibling.textContent
    }
  );

  /* 25. 计算样式边界：<div style="display:inline"> / <span style="display:block"> */
  resetPage();
  const inlineHost = new FakeElement('div');
  inlineHost.setAttribute('style', 'display:inline');
  inlineHost.appendChild(makeTextNode('Inline styled container text.', inlineHost));
  document.body.appendChild(inlineHost);

  const blockSpanHost = new FakeElement('p');
  blockSpanHost.appendChild(makeTextNode('Lead text before block span. ', blockSpanHost));
  const blockSpan = new FakeElement('span');
  blockSpan.setAttribute('style', 'display:block');
  blockSpan.appendChild(makeTextNode('Block styled span text.', blockSpan));
  blockSpanHost.appendChild(blockSpan);
  document.body.appendChild(blockSpanHost);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const styleSnap = translator.snapshot();

  check(
    'display:inline 的 div 走原地替换（不插块级节点）',
    inlineHost.textContent === '译:Inline styled container text.',
    inlineHost.textContent
  );
  check(
    'display:block 的 span 成为独立单元并插入兄弟译文',
    hasTranslationAfter(blockSpan),
    blockSpan.nextElementSibling && blockSpan.nextElementSibling.textContent
  );
  check(
    '段落自身文本没有被 span 的译文吞掉',
    blockSpanHost.childNodes[0].nodeValue.startsWith('译:Lead text before'),
    blockSpanHost.childNodes[0].nodeValue
  );
  check(
    '统计区分原地替换与双语插入',
    styleSnap.stats.inplace >= 1 && styleSnap.stats.translated >= 2,
    styleSnap.stats
  );

  /* 25b. 整页只有行内内容：body 不能被当成一个块单元（否则译文会插到 html 里） */
  resetPage();
  const inlineOnlySpan = new FakeElement('span', { text: 'An inline-only page body text.' });
  document.body.appendChild(inlineOnlySpan);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check(
    '行内页面按原地替换，不往 body 外插节点',
    inlineOnlySpan.textContent === '译:An inline-only page body text.' &&
      document.body.children.length === 1 &&
      document.querySelectorAll('[data-clt="tr"]').length === 0,
    { text: inlineOnlySpan.textContent, children: document.body.children.length }
  );

  /* 26. white-space:pre 容器整体作为一个单元，不被块级子元素切碎 */
  resetPage();
  const preStyled = new FakeElement('div');
  preStyled.setAttribute('style', 'white-space:pre');
  preStyled.appendChild(new FakeElement('div', { text: 'Line alpha in a preformatted block.' }));
  preStyled.appendChild(new FakeElement('div', { text: 'Line beta in a preformatted block.' }));
  document.body.appendChild(preStyled);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const preSnap = translator.snapshot();
  check('white-space:pre 容器整体作为一个单元', preSnap.progress.total === 1, preSnap.progress);
  check(
    '预格式化块只插入一条译文（不按子块切碎）',
    document.querySelectorAll('[data-clt="tr"]').length === 1,
    document.querySelectorAll('[data-clt="tr"]').length
  );

  /* 27. translate="yes" 局部覆写；硬跳过标签不可被放行 */
  resetPage();
  const translateOffHost = new FakeElement('div');
  translateOffHost.setAttribute('translate', 'no');
  const translateOffPara = new FakeElement('p', { text: 'This paragraph must stay untranslated.' });
  const translateOnPara = new FakeElement('p', { text: 'This overridden paragraph should be translated.' });
  translateOnPara.setAttribute('translate', 'yes');
  translateOffHost.appendChild(translateOffPara);
  translateOffHost.appendChild(translateOnPara);
  const preYesHost = new FakeElement('pre');
  preYesHost.setAttribute('translate', 'yes');
  preYesHost.appendChild(new FakeElement('code', { text: 'const hidden = 1;' }));
  document.body.appendChild(translateOffHost);
  document.body.appendChild(preYesHost);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  check('translate="no" 内的 translate="yes" 重新开启翻译', hasTranslationAfter(translateOnPara));
  check(
    'translate="no" 的其它子树仍不翻译',
    !hasTranslationAfter(translateOffPara) &&
      translateOffPara.textContent === 'This paragraph must stay untranslated.',
    translateOffPara.textContent
  );
  check(
    'translate="yes" 不能突破 <pre>/<code> 硬跳过',
    !hasTranslationAfter(preYesHost) && preYesHost.textContent === 'const hidden = 1;',
    preYesHost.textContent
  );
  check('覆写子树只产生一次推理', state.translateCalls === 1, state.translateCalls);

  /* 28. 纯分隔符节点不占用翻译预算 */
  resetPage();
  const separatorPara = new FakeElement('p', { text: '|' });
  const separatorMix = new FakeElement('p', { text: '« » ‹ ›' });
  const separatorReal = new FakeElement('p', { text: 'A real paragraph for the separator test.' });
  document.body.appendChild(separatorPara);
  document.body.appendChild(separatorMix);
  document.body.appendChild(separatorReal);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const separatorSnap = translator.snapshot();
  check(
    '纯分隔符节点不进入翻译单元',
    separatorSnap.progress.total === 1 && state.translateCalls === 1,
    { total: separatorSnap.progress.total, calls: state.translateCalls }
  );
  check('分隔符原文保持不动', separatorPara.textContent === '|' && separatorMix.textContent === '« » ‹ ›');

  /* 29. takeRecords：只丢弃自己的变更，页面并发变更仍进入动态补翻 */
  resetPage();
  const recordHost = new FakeElement('p', { text: 'Observer self record host paragraph.' });
  document.body.appendChild(recordHost);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);

  const ourSpan = recordHost.nextElementSibling;
  const pageAdded = new FakeElement('span', { text: 'Page added content' });
  translator.observer = {
    takeRecords: () => [
      { type: 'childList', target: recordHost.parentNode, addedNodes: [ourSpan], removedNodes: [] },
      { type: 'childList', target: recordHost.parentNode, addedNodes: [pageAdded], removedNodes: [] }
    ]
  };
  const drained = translator.drainSelfRecords();
  check('takeRecords 只清掉自己插入的译文记录', drained === 1, drained);
  check(
    '并发到达的页面变更仍交给 onMutations',
    translator.dynamicRoots.includes(pageAdded) && !translator.dynamicRoots.includes(ourSpan),
    translator.dynamicRoots.map((node) => node.tagName)
  );
  translator.observer = null;

  /* 30. 视口懒加载：首屏 + 页眉/导航预热，其余滚动时再翻 */
  resetPage();
  FakeIntersectionObserver.reset();
  sandbox.IntersectionObserver = FakeIntersectionObserver;
  try {
    const lazyParas = [];
    for (let i = 0; i < 12; i += 1) {
      const paragraph = new FakeElement('p', { text: `Paragraph number ${i} for viewport lazy loading.` });
      if (i < 2) paragraph.__inViewport = true;
      document.body.appendChild(paragraph);
      lazyParas.push(paragraph);
    }

    translator = new CLT.content.PageTranslator();
    const lazyStart = await translator.start({
      source: 'en',
      target: 'zh-Hans',
      dynamic: false,
      mode: 'bilingual'
    });
    check('懒加载启动快照仍是 running', lazyStart.data.status === 'running', lazyStart.data.status);

    const lazyStatus = await waitIdle(translator, 5000);
    const lazySnap = translator.snapshot();
    check('首屏只翻译可见单元', lazySnap.stats.translated === 2, lazySnap.stats);
    check('进度 total 仍是全部单元', lazySnap.progress.total === 12, lazySnap.progress);
    check('进度带 pending（视口外待翻）', lazySnap.progress.pending === 10, lazySnap.progress);
    check(
      '首屏结束进入 done/lazy',
      lazyStatus === 'done' && lazySnap.note === 'lazy',
      { status: lazyStatus, note: lazySnap.note }
    );
    check('视口外段落没有译文', !hasTranslationAfter(lazyParas[5]));

    const lazyObserver = FakeIntersectionObserver.last();
    check('懒加载使用独立观察器并带 rootMargin', !!lazyObserver && lazyObserver.options.rootMargin === CLT.LIMITS.PAGE_LAZY_ROOT_MARGIN,
      lazyObserver && lazyObserver.options);

    lazyObserver.trigger([lazyParas[2]]);
    await waitFor(() => translator.snapshot().progress.done >= 3, 3000);
    check('滚动进入视口后按批补翻', hasTranslationAfter(lazyParas[2]),
      lazyParas[2].nextElementSibling && lazyParas[2].nextElementSibling.textContent);
    check('未滚到的段落仍未翻译', !hasTranslationAfter(lazyParas[5]));
    check('pending 随滚动减少', translator.snapshot().progress.pending === 9, translator.snapshot().progress);

    lazyObserver.trigger();
    const allDoneInTime = await waitFor(
      () => translator.snapshot().progress.pending === 0 && translator.snapshot().note === null,
      5000
    );
    const allDoneSnap = translator.snapshot();
    check('全部进入视口后 pending 归零', allDoneInTime && allDoneSnap.progress.pending === 0, allDoneSnap.progress);
    check('全部单元翻译完成', allDoneSnap.progress.done === 12 && allDoneSnap.stats.translated === 12, allDoneSnap.stats);
    check('懒加载完成后清掉 lazy 备注', allDoneSnap.note === null, allDoneSnap.note);
    check('观察器在完成后断开', lazyObserver.disconnected === true);

    const lazyRestored = translator.restore();
    check('懒加载页面可完整恢复原文', lazyRestored === 12 && document.querySelectorAll('[data-clt="tr"]').length === 0, lazyRestored);
  } finally {
    delete sandbox.IntersectionObserver;
  }

  /* 30.1 无 IntersectionObserver：自动降级为全量顺序翻译 */
  resetPage();
  const fallbackParas = [];
  for (let i = 0; i < 12; i += 1) {
    const paragraph = new FakeElement('p', { text: `Fallback paragraph number ${i} without observer.` });
    document.body.appendChild(paragraph);
    fallbackParas.push(paragraph);
  }
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator, 5000);
  const fallbackSnap = translator.snapshot();
  check(
    '无 IntersectionObserver 时全量顺序翻译（降级路径）',
    fallbackSnap.progress.done === 12 &&
      fallbackSnap.progress.pending === 0 &&
      fallbackSnap.note === null,
    fallbackSnap.progress
  );
  check('降级路径不残留 lazy 状态', translator.lazyEnabled === false && translator.lazyObserver === null);

  /* 30.2 没有视口外单元时直接 done，不挂观察器 */
  resetPage();
  FakeIntersectionObserver.reset();
  sandbox.IntersectionObserver = FakeIntersectionObserver;
  try {
    const visibleParas = [];
    for (let i = 0; i < 10; i += 1) {
      const paragraph = new FakeElement('p', { text: `Visible paragraph number ${i} in the first screen.` });
      paragraph.__inViewport = true;
      document.body.appendChild(paragraph);
      visibleParas.push(paragraph);
    }
    translator = new CLT.content.PageTranslator();
    await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
    await waitIdle(translator, 5000);
    const visibleSnap = translator.snapshot();
    check(
      '全部单元在首屏时直接 done，不进入懒加载',
      visibleSnap.stats.translated === 10 && visibleSnap.note === null && translator.lazyObserver === null,
      { translated: visibleSnap.stats.translated, note: visibleSnap.note }
    );
  } finally {
    delete sandbox.IntersectionObserver;
  }

  /* 30.3 单元太少：不引入观察器调度，直接全量翻译 */
  resetPage();
  FakeIntersectionObserver.reset();
  sandbox.IntersectionObserver = FakeIntersectionObserver;
  try {
    for (let i = 0; i < 4; i += 1) {
      document.body.appendChild(new FakeElement('p', { text: `Few units paragraph number ${i}.` }));
    }
    translator = new CLT.content.PageTranslator();
    await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
    await waitIdle(translator);
    const fewSnap = translator.snapshot();
    check(
      '单元少于阈值时直接全量翻译',
      fewSnap.progress.done === 4 && fewSnap.note === null && translator.lazyObserver === null,
      fewSnap.progress
    );
    check('诊断记录降级原因', translator.diag.viewport.reason === 'below-min-units', translator.diag.viewport);
  } finally {
    delete sandbox.IntersectionObserver;
  }

  /* 30.4 首屏翻译期间滚进来的单元：挂起，等 finish() 后统一开闸 */
  resetPage();
  FakeIntersectionObserver.reset();
  sandbox.IntersectionObserver = FakeIntersectionObserver;
  state.delay = 60;
  try {
    const duringParas = [];
    for (let i = 0; i < 12; i += 1) {
      const paragraph = new FakeElement('p', { text: `During-run paragraph number ${i} for the queue.` });
      if (i < 5) paragraph.__inViewport = true;
      document.body.appendChild(paragraph);
      duringParas.push(paragraph);
    }

    translator = new CLT.content.PageTranslator();
    await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
    const observed = await waitFor(() => !!translator.lazyObserver, 3000);
    check('主流程运行期间已挂上视口观察器', observed && translator.status === 'running', {
      observed,
      status: translator.status
    });

    translator.lazyObserver.trigger([duringParas[8]]);
    check('运行期滚入的单元先挂起而不是抢跑', translator.lazyDeferred === true, {
      deferred: translator.lazyDeferred,
      status: translator.status
    });

    const translatedDeferred = await waitFor(
      () => hasTranslationAfter(duringParas[8]) && translator.snapshot().progress.done === 6,
      8000
    );
    check('挂起单元在 finish 后补翻', translatedDeferred, {
      pending: translator.snapshot().progress.pending,
      done: translator.snapshot().progress.done
    });

    translator.lazyObserver.trigger();
    const drained = await waitFor(() => translator.snapshot().progress.pending === 0, 8000);
    check(
      '运行期滚入的单元不丢计数',
      drained &&
        translator.snapshot().progress.done === 12 &&
        translator.snapshot().stats.translated === 12,
      translator.snapshot().progress
    );
    translator.restore();
  } finally {
    state.delay = 0;
    delete sandbox.IntersectionObserver;
  }

  /* 31. DOM 写入帧预算：rAF 可用时译文插入按帧提交 */
  resetPage();
  const frameQueue = [];
  sandbox.requestAnimationFrame = (callback) => {
    frameQueue.push(callback);
    return frameQueue.length;
  };
  sandbox.cancelAnimationFrame = () => {};
  try {
    const deferredParas = [];
    for (let i = 0; i < 10; i += 1) {
      const paragraph = new FakeElement('p', { text: `Deferred DOM write paragraph number ${i}.` });
      document.body.appendChild(paragraph);
      deferredParas.push(paragraph);
    }

    const runFrames = () => {
      let runs = 0;
      while (frameQueue.length && runs < 40) {
        const callback = frameQueue.shift();
        callback();
        runs += 1;
      }
      return runs;
    };

    translator = new CLT.content.PageTranslator();
    await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
    await waitIdle(translator, 5000);
    check(
      '帧调度下译文先入队、尚未落盘',
      !hasTranslationAfter(deferredParas[0]) && translator.writer.pending > 0,
      { pending: translator.writer.pending }
    );

    runFrames();
    check(
      '帧提交后译文全部落盘',
      deferredParas.every((paragraph) => hasTranslationAfter(paragraph)) && translator.writer.pending === 0,
      { pending: translator.writer.pending }
    );

    const restoredByWriter = translator.restore();
    check('大批量 restore 先计数', restoredByWriter === 10, restoredByWriter);
    runFrames();
    check(
      'restore 的删除同样按帧提交并清空',
      document.querySelectorAll('[data-clt="tr"]').length === 0,
      document.querySelectorAll('[data-clt="tr"]').length
    );
  } finally {
    delete sandbox.requestAnimationFrame;
    delete sandbox.cancelAnimationFrame;
  }

  /* 32. 短句合并：相邻短段落共用一个请求，分段写回 */
  resetPage();
  const mergeParas = [
    new FakeElement('p', { text: 'Short one.' }),
    new FakeElement('p', { text: 'Short two.' }),
    new FakeElement('p', { text: 'Short three.' })
  ];
  for (const paragraph of mergeParas) document.body.appendChild(paragraph);

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const mergeSnap = translator.snapshot();
  check('相邻短句合并为一次请求', state.translateCalls === 1, {
    calls: state.translateCalls,
    texts: state.texts
  });
  check(
    '合并请求用私有区分隔符串起各段',
    state.texts[0].includes('\uE2001\uE201') && state.texts[0].includes('\uE2002\uE201'),
    state.texts[0]
  );
  check(
    '合并后每一段各自插入译文',
    mergeParas.every((paragraph) => hasTranslationAfter(paragraph)),
    mergeParas.map((paragraph) => paragraph.nextElementSibling && paragraph.nextElementSibling.textContent)
  );
  check(
    '合并统计可见（组数/单元数）',
    mergeSnap.stats.mergeGroups === 1 && mergeSnap.stats.mergedUnits === 3,
    mergeSnap.stats
  );
  check('首屏批次使用 visible 优先级', state.priorities[0] === 'visible', state.priorities);

  /* 33. 合并结构被模型改坏 → 自动退回逐段，不影响落地 */
  resetPage();
  const mergeFallbackParas = [
    new FakeElement('p', { text: 'Fallback one.' }),
    new FakeElement('p', { text: 'Fallback two.' }),
    new FakeElement('p', { text: 'Fallback three.' })
  ];
  for (const paragraph of mergeFallbackParas) document.body.appendChild(paragraph);
  // 模型把分隔符全删掉：splitByPlaceholders 无法还原，必须退回逐段
  state.translateImpl = (text) => `译:${text.replace(/\uE200\d+\uE201/gu, '')}`;
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const mergeFallbackSnap = translator.snapshot();
  check(
    '合并失败时退回逐段翻译，仍然全部落地',
    mergeFallbackParas.every((paragraph) => hasTranslationAfter(paragraph)),
    mergeFallbackParas.map((paragraph) => paragraph.nextElementSibling && paragraph.nextElementSibling.textContent)
  );
  check('合并回退计数可见', mergeFallbackSnap.stats.mergeFallbacks === 1, mergeFallbackSnap.stats);
  check(
    '回退后调用次数 = 1 次合并 + 3 次逐段',
    state.translateCalls === 4,
    state.translateCalls
  );

  /* 34. 动态补翻走 background 优先级 */
  resetPage();
  const priorityBase = new FakeElement('p', { text: 'Base paragraph in English for priority test.' });
  document.body.appendChild(priorityBase);
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'bilingual' });
  await waitIdle(translator);
  const priorityNew = new FakeElement('p', { text: 'Later added paragraph in English.' });
  document.body.appendChild(priorityNew);
  translator.dynamicRoots.push(priorityNew);
  await translator.translateDynamic();
  check(
    '动态补翻使用 background 优先级',
    state.priorities[state.priorities.length - 1] === 'background',
    state.priorities
  );

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})();
