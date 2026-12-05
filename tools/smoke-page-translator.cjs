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

  getClientRects() {
    return [{ width: 100, height: 20 }];
  }

  /** 支持 [attr] / [attr="value"] / .class（ShadowRoot 也复用这套桩） */
  querySelectorAll(selector) {
    const attrMatch = selector.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const [, name, value] = attrMatch;
      return this.find((node) => {
        if (!node.hasAttribute(name)) return false;
        return value === undefined ? true : node.getAttribute(name) === value;
      }, []);
    }
    const classMatch = selector.match(/^\.([\w-]+)$/);
    if (classMatch) {
      const wanted = classMatch[1];
      return this.find(
        (node) => typeof node.className === 'string' && node.className.split(/\s+/).includes(wanted),
        []
      );
    }
    return [];
  }

  /** 只支持"逗号分隔的标签名"选择器 */
  querySelector(selector) {
    const tags = new Set(selector.split(',').map((part) => part.trim().toUpperCase()));
    const walk = (node) => {
      for (const kid of node.children) {
        if (tags.has(kid.tagName)) return kid;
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

  /** 支持 [attr] / [attr="value"] / .class 三种形式 */
  querySelectorAll(selector) {
    const attrMatch = selector.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const [, name, value] = attrMatch;
      return this.body.find((node) => {
        if (!node.hasAttribute(name)) return false;
        return value === undefined ? true : node.getAttribute(name) === value;
      }, []);
    }

    const classMatch = selector.match(/^\.([\w-]+)$/);
    if (classMatch) {
      const wanted = classMatch[1];
      return this.body.find(
        (node) => typeof node.className === 'string' && node.className.split(/\s+/).includes(wanted),
        []
      );
    }

    return [];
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
  delay: 0
};

const document = new FakeDocument();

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
  // 布局探测桩：只有显式设置 __display 的元素才被当作 flex/grid
  getComputedStyle: (element) => ({
    display: (element && element.__display) || 'block',
    flexDirection: (element && element.__flexDirection) || 'row',
    gridTemplateColumns: (element && element.__columns) || 'none'
  })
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
  async translate(text, pair) {
    state.translateCalls += 1;
    state.texts.push(text);
    state.pairs.push(pair);
    if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
    if (state.failOn === text) {
      const err = CLT.engineErrors.create(state.failCode, null);
      return { ok: false, error: err.toJSON() };
    }
    return { ok: true, data: { text: `译:${text}`, identity: false } };
  },
  async dispose() {
    return { ok: true, data: { released: 0 } };
  },
  stats: () => ({})
};

CLT.detector = {
  async resolveSource() {
    return { ok: true, data: { lang: 'en', confidence: 0.9, strategy: 'detected' } };
  },
  async dispose() {
    return true;
  }
};

// 缓存客户端打桩：记录写入、可预置命中
const cacheStub = { hits: {}, puts: [], gets: 0 };

CLT.cacheClient = {
  async getMany(src, tgt, texts) {
    cacheStub.gets += 1;
    const hits = {};
    for (const text of texts) {
      if (Object.prototype.hasOwnProperty.call(cacheStub.hits, text)) hits[text] = cacheStub.hits[text];
    }
    return { ok: true, hits };
  },
  async putMany(src, tgt, entries) {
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
  state.delay = 0;
  cacheStub.hits = {};
  cacheStub.puts = [];
  cacheStub.gets = 0;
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
  let started = await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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

  /* 3. 致命错误：立刻中止并保留错误码 */
  resetPage();
  makePage();
  state.failOn = 'Second paragraph about privacy.';
  state.failCode = 'E_NEED_USER_GESTURE';
  translator = new CLT.content.PageTranslator();
  started = await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
  status = await waitIdle(translator);
  snap = translator.snapshot();
  check('缺模型时整体进入 error', status === 'error', status);
  check('错误码被保留', snap.error && snap.error.code === 'E_NEED_USER_GESTURE', snap.error);
  check('致命错误后不再继续翻译', state.translateCalls === 2, state.translateCalls);

  /* 4. 非致命错误：跳过该段继续 */
  resetPage();
  makePage();
  state.failOn = 'Second paragraph about privacy.';
  state.failCode = 'E_TRANSLATE_FAILED';
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
  await new Promise((resolve) => setTimeout(resolve, 20));
  translator.cancel();
  await new Promise((resolve) => setTimeout(resolve, 200));
  check('cancel 后状态回到 idle', translator.snapshot().status === 'idle', translator.snapshot().status);
  check('cancel 后没有迟到的译文被插入', spans().length === 0, spans().length);

  /* 6. 二次翻译：全部命中页内记忆（真机症状：0 段 / 0.1s） */
  resetPage();
  makePage();
  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
  await waitIdle(translator);
  const firstRun = translator.snapshot();
  translator.restore();
  const callsAfterFirst = state.translateCalls;

  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
  await waitIdle(translator);
  const flexSnap = translator.snapshot();

  check('flex 行里的卡片被翻译', flexSnap.stats.translated === 1, flexSnap.stats);
  check(
    '译文插在卡片内部（不新增 flex item）',
    !!flexCard.lastElementChild && flexCard.lastElementChild.getAttribute('data-clt') === 'tr'
  );
  check('父级 flex 行仍然只有一个子项', flexRow.children.length === 1, flexRow.children.length);
  check(
    '自身是 flex row 的容器不作为单元',
    toolbar.find((node) => node.hasAttribute('data-clt'), []).length === 0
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'auto', target: 'en', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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

  translator = new CLT.content.PageTranslator();
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false, mode: 'immersive' });
  await waitIdle(translator);

  check('含链接的段落：链接内文本被替换', richLink.textContent === '译:documentation', richLink.textContent);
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  const earlySnap = await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'id', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  const fallbackStarted = await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'auto', target: 'zh-Hans', dynamic: false });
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
  await translator.start({ source: 'en', target: 'zh-Hans', dynamic: false });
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

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})();
