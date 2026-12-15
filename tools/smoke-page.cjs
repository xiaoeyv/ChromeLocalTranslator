/**
 * 整页翻译「规则层」冒烟测试
 * 运行：node tools/smoke-page.cjs
 *
 * 只用纯函数 + 极简元素桩，不依赖 DOM：
 * 跳过规则、插入模式、文本规范化、句子切分——这几处一旦算错，
 * 后果是"代码块被翻了"或"DOM 结构被破坏"，靠肉眼很难覆盖全。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const sandbox = { console, Object, Number, Math, String, JSON, Array, Set, RegExp, WeakMap };
sandbox.globalThis = sandbox;
sandbox.window = sandbox;

/**
 * 计算样式桩：默认值与浏览器一致（块级标签 block、行内标签 inline），
 * 支持 __display / __whiteSpace 与行内 style 覆写。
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

sandbox.getComputedStyle = stubComputedStyle;
vm.createContext(sandbox);

for (const file of [
  'src/shared/constants.js',
  'src/content/engine/lang.js',
  'src/content/page/dom-rules.js',
  'src/content/page/dom-writer.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}

const rules = sandbox.CLT.domRules;
const results = [];

function check(name, cond, actual) {
  results.push({ name, pass: !!cond, actual });
}

function el(tag, attrs, opts) {
  const map = new Map(Object.entries(attrs || {}));
  const options = opts || {};
  const classes = options.classes || [];
  return {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    className: classes.join(' '),
    hasAttribute: (name) => map.has(name),
    getAttribute: (name) => (map.has(name) ? map.get(name) : null),
    classList: { contains: (name) => classes.includes(name) },
    closest: (selector) => {
      if (options.blockedAncestor) return {}; // 模拟祖先命中 style/script 等
      if (options.closestHit) return options.closestHit;
      return options.insideContent && /article|main|dialog/.test(selector) ? {} : null;
    },
    querySelector: (selector) => {
      if (options.hasControl && /a, button/.test(selector)) return {};
      // 模拟子树里存在 translate="yes"/.translate（先不看真正的孩子节点）
      if (options.translateOverride && /translate/i.test(selector)) return {};
      return null;
    },
    parentElement: options.parent || null,
    isContentEditable: !!options.editable,
    hidden: !!options.hidden
  };
}

/* ---------- 1. 跳过规则 ---------- */

check('普通段落不跳过', rules.shouldSkipElement(el('p')) === null, rules.shouldSkipElement(el('p')));
check('行内 span 不跳过', rules.shouldSkipElement(el('span')) === null);
check('pre 整棵子树跳过', rules.shouldSkipElement(el('pre')) === 'tag:pre');
check('code 跳过', rules.shouldSkipElement(el('code')) === 'tag:code');
check(
  'script / svg / canvas / 表单控件硬跳过',
  ['script', 'svg', 'canvas', 'iframe', 'textarea', 'input', 'select'].every(
    (tag) => rules.shouldSkipElement(el(tag))
  )
);
check('translate=no 跳过', rules.shouldSkipElement(el('p', { translate: 'no' })) === 'translate=no');
check('aria-hidden 跳过', rules.shouldSkipElement(el('div', { 'aria-hidden': 'true' })) === 'aria-hidden');
check('notranslate 类名跳过', rules.shouldSkipElement(el('div', null, { classes: ['notranslate'] })) === 'notranslate');
check('contenteditable 跳过', rules.shouldSkipElement(el('div', null, { editable: true })) === 'editable');
check('hidden 属性跳过', rules.shouldSkipElement(el('div', null, { hidden: true })) === 'hidden');
check('自身插入的译文节点跳过', rules.shouldSkipElement(el('span', { 'data-clt': 'tr' })) === 'ours');
// data-clt-state 是原文块的状态标记，不是译文节点：不能再整棵剪掉，
// 否则动态追加到已翻卡片里的新内容永远收不到。防重复翻译交给收集阶段的 isSkipped。
check('已翻译的原文块不再整棵跳过', rules.shouldSkipElement(el('p', { 'data-clt-state': 'done' })) === null);

// 与 Google 桌面翻译对齐的边界：注音、软换行、嵌入内容、非 HTML 命名空间
check('ruby/rt/rp 注音整棵跳过', ['ruby', 'rt', 'rp'].every((tag) => rules.shouldSkipElement(el(tag))));
check('wbr / map / param 跳过', ['wbr', 'map', 'param'].every((tag) => rules.shouldSkipElement(el(tag))));
const svgNode = el('g');
svgNode.namespaceURI = 'http://www.w3.org/2000/svg';
check('非 HTML 命名空间（SVG/MathML）整棵跳过', rules.shouldSkipElement(svgNode) === 'non-html');

/* ---------- 1b. 硬跳过：浮层 UI / 视觉隐藏 ---------- */

check('popover 浮层跳过', rules.shouldSkipElement(el('div', { popover: 'auto' })) === 'popover');
check('Tooltip 类名跳过', rules.shouldSkipElement(el('div', null, { classes: ['Tooltip'] })) === 'ui-class');
check(
  'VisuallyHidden 类名跳过',
  rules.shouldSkipElement(el('span', null, { classes: ['VisuallyHidden'] })) === 'ui-class'
);
check(
  'KeybindingHint 类名跳过',
  rules.shouldSkipElement(el('span', null, { classes: ['KeybindingHint'] })) === 'ui-class'
);
check('sr-only 类名跳过', rules.shouldSkipElement(el('span', null, { classes: ['sr-only'] })) === 'ui-class');

/* ---------- 1c. 控件区：不再硬跳过，改走「原地替换」 ---------- */

check('nav 不再硬跳过', rules.shouldSkipElement(el('nav')) === null);
check('nav 判为控件区', rules.isControlRegion(el('nav')) === true);
check('header 判为控件区', rules.isControlRegion(el('header')) === true);
check(
  '文章内的 header 属于正文，不当作控件区',
  rules.isControlRegion(el('header', null, { insideContent: true })) === false
);
check(
  '文章内的 nav（目录）也不当作控件区',
  rules.isControlRegion(el('nav', null, { insideContent: true })) === false
);
check('button 不再硬跳过', rules.shouldSkipElement(el('button')) === null);
check('button 判为控件区', rules.isControlRegion(el('button')) === true);
check('role=navigation → 控件区', rules.isControlRegion(el('div', { role: 'navigation' })) === true);
check('role=banner → 控件区', rules.isControlRegion(el('div', { role: 'banner' })) === true);
check('role=toolbar → 控件区', rules.isControlRegion(el('div', { role: 'toolbar' })) === true);
check('role=menu → 控件区', rules.isControlRegion(el('div', { role: 'menu' })) === true);
check('a[role=button] → 控件区', rules.isControlRegion(el('a', { role: 'button' })) === true);
check(
  'data-component=IconButton → 控件区',
  rules.isControlRegion(el('button', { 'data-component': 'IconButton' })) === true
);
check(
  'div[data-component=ActionMenu.Button] → 控件区',
  rules.isControlRegion(el('div', { 'data-component': 'ActionMenu.Button' })) === true
);
check('toolbar 类名 → 控件区', rules.isControlRegion(el('div', null, { classes: ['toolbar'] })) === true);
check(
  'breadcrumb 类名 → 控件区',
  rules.isControlRegion(el('div', null, { classes: ['breadcrumb'] })) === true
);
check('普通段落不是控件区', rules.isControlRegion(el('p')) === false);
check(
  '未登记的 data-component 不当作控件区',
  rules.isControlRegion(el('div', { 'data-component': 'Card' })) === false
);

/* ---------- 1d. 短标签区域 ---------- */

const shortWithLink = el('div', null, { hasControl: true });
check('短标签 + 含链接 → 走原地替换', rules.isShortLabelRegion(shortWithLink, 'Home / Docs') === true);
check(
  '长文本不算短标签',
  rules.isShortLabelRegion(shortWithLink, 'This is a much longer paragraph that clearly belongs to the reading area.') ===
    false
);
check(
  '超过 4 个词不算短标签',
  rules.isShortLabelRegion(shortWithLink, 'one two three four five') === false
);
check(
  '不含链接/按钮不算短标签',
  rules.isShortLabelRegion(el('div'), 'Home / Docs') === false
);

/* ---------- 1e. 同一行/同一组的模式必须统一 ---------- */

check('isShortText：短标签为真', rules.isShortText('Name') === true);
check('isShortText：空串视为短', rules.isShortText('') === true);
check('isShortText：长正文为假', rules.isShortText('x'.repeat(80)) === false);
check('isShortText：超过 10 个词为假', rules.isShortText('a b c d e f g h i j k') === false);

check(
  '全组短文本 → 整组原地替换（表格/卡片这类密集数据）',
  rules.electGroupMode({ hasControl: false, texts: ['Name', 'Status'] }) === 'inplace'
);
check(
  '组内有控件 → 整组原地替换',
  rules.electGroupMode({ hasControl: true, texts: ['Name', 'A'.repeat(200)] }) === 'inplace'
);
check(
  '组内有正文 → 整组双语插入（保留原文）',
  rules.electGroupMode({ hasControl: false, texts: ['Name', 'y'.repeat(200)] }) === 'block'
);
check('空组默认双语', rules.electGroupMode({}) === 'block');

/* ---------- 1f. 同语言判定（不进模型） ---------- */

const lang = sandbox.CLT.lang;

check('中文段落判定为已是目标语言', lang.looksLikeTarget('这是一个中文段落，用来测试。', 'zh-Hans') === true);
check('英文段落不误判', lang.looksLikeTarget('This is an English paragraph.', 'zh-Hans') === false);
check(
  '中英混排但以英文为主 → 仍要翻译',
  lang.looksLikeTarget('使用 Chrome API', 'zh-Hans') === false,
  lang.looksLikeTarget('使用 Chrome API', 'zh-Hans')
);
check('目标语言是拉丁文时不做文字启发', lang.looksLikeTarget('中文段落', 'en') === false);
check('日文假名命中 ja', lang.looksLikeTarget('こんにちは世界', 'ja') === true);
check('西里尔字母命中 ru', lang.looksLikeTarget('Привет мир', 'ru') === true);
check('繁体段落对 zh 目标同样跳过', lang.looksLikeTarget('這是一段繁體中文，用來測試。', 'zh-Hans') === true);
check(
  '日文段落（含假名）不会被判成中文目标语言',
  lang.looksLikeTarget('日本語のページです', 'zh-Hans') === false
);
check(
  '中文段落不会被判成日文目标语言',
  lang.looksLikeTarget('中文内容', 'ja') === false
);
check('纯汉字不再被当作“已是日文”', lang.looksLikeTarget('東京', 'ja') === false);
check(
  '目标文字占比阈值与 scriptLanguage 对齐（30% 汉字不再算目标语言）',
  lang.looksLikeTarget('中文日abcdefg', 'zh-Hans') === false,
  lang.looksLikeTarget('中文日abcdefg', 'zh-Hans')
);

check('文字判定：纯汉字 → zh', lang.scriptLanguage('这是一段中文文本') === 'zh');
check('文字判定：出现假名 → ja（即使含汉字）', lang.scriptLanguage('日本語のテスト') === 'ja');
check('文字判定：谚文 → ko', lang.scriptLanguage('한국어 테스트') === 'ko');
check('文字判定：希腊文 → el', lang.scriptLanguage('Ελληνικό κείμενο') === 'el');
check('文字判定：泰文 → th', lang.scriptLanguage('ข้อความภาษาไทย') === 'th');
check('文字判定：阿拉伯文 → ar', lang.scriptLanguage('نص عربي') === 'ar');
check('文字判定：西里尔文不作判定（ru/uk 无法区分）', lang.scriptLanguage('Привет мир') === null);
check('文字判定：拉丁文不作判定', lang.scriptLanguage('Hello world') === null);
check('文字判定：中英混排以拉丁为主 → null', lang.scriptLanguage('使用 Chrome API') === null);
check('文字判定：空文本 → null', lang.scriptLanguage('   ') === null);

/* ---------- 1c. 横向 flex / grid 保护 ---------- */

const flexRow = { __display: 'flex', __flexDirection: 'row' };
const flexColumn = { __display: 'flex', __flexDirection: 'column' };
const gridTwo = { __display: 'grid', __columns: '120px 1fr' };
const gridOne = { __display: 'grid', __columns: '1fr' };

check('flex row 判为横向容器', rules.isHorizontalContainer(flexRow) === true);
check('flex column 不是横向容器', rules.isHorizontalContainer(flexColumn) === false);
check('grid 两列判为横向容器', rules.isHorizontalContainer(gridTwo) === true);
check('grid 单列不是横向容器', rules.isHorizontalContainer(gridOne) === false);

check(
  '父容器是 flex row → 译文插到元素内部（不新增 flex item）',
  rules.insertModeFor(el('div', null, { parent: flexRow })) === 'inside'
);
check(
  '父容器是 block → 仍用兄弟节点',
  rules.insertModeFor(el('div')) === 'sibling'
);
check(
  'li 在 flex row 里依旧是内部插入',
  rules.insertModeFor(el('li', null, { parent: flexRow })) === 'inside'
);

/* ---------- 2. 块级与插入模式 ---------- */

check('P 是块级', rules.isBlockLevel('P') === true);
check('SPAN 不是块级', rules.isBlockLevel('SPAN') === false);
check('P 用兄弟节点插入', rules.insertMode('P') === 'sibling');
check('H2 用兄弟节点插入', rules.insertMode('h2') === 'sibling');
check('LI 只能插到内部（兄弟会是 li）', rules.insertMode('LI') === 'inside');
check('TD 只能插到内部（兄弟会是 td）', rules.insertMode('td') === 'inside');
check('TH / DD / CAPTION 插到内部', 
  ['TH', 'DD', 'DT', 'CAPTION', 'SUMMARY'].every((tag) => rules.insertMode(tag) === 'inside'));

/* ---------- 3. 文本规范化 ---------- */

check('折叠多余空白与换行', rules.normalizeText('  hello\n\n   world\t!  ') === 'hello world !');
check('非字符串容错', rules.normalizeText(null) === '' && rules.normalizeText(undefined) === '');
check('保留换行模式只折叠行内空白', rules.normalizeText('  a   b \n\n  c  ', { preserveNewlines: true }) === 'a b\nc');

/* ---------- 3b. <br> → 换行 ---------- */

function textNode(value) {
  return { nodeType: 3, nodeValue: value };
}

function branch(tag, childNodes, attrs) {
  const map = new Map(Object.entries(attrs || {}));
  return {
    nodeType: 1,
    tagName: tag,
    childNodes,
    className: '',
    hasAttribute: (name) => map.has(name),
    getAttribute: (name) => (map.has(name) ? map.get(name) : null),
    classList: { contains: () => false },
    isContentEditable: false,
    hidden: false
  };
}

const withBr = branch('P', [
  textNode('Line one'),
  branch('BR', []),
  textNode('Line two')
]);
check(
  'textOfBlock 把 <br> 变成换行（避免两行粘连）',
  rules.textOfBlock(withBr) === 'Line one\nLine two',
  JSON.stringify(rules.textOfBlock(withBr))
);

check(
  'textOfBlock 结果经保留换行规范化后仍可读',
  rules.normalizeText(rules.textOfBlock(withBr), { preserveNewlines: true }) === 'Line one\nLine two'
);

const inlineMixed = branch('P', [
  textNode('Hello '),
  branch('STRONG', [textNode('bold')]),
  textNode(' world')
]);
check('textOfBlock 正确拼接内联元素', rules.textOfBlock(inlineMixed) === 'Hello bold world', rules.textOfBlock(inlineMixed));

const withOurNode = branch('P', [
  textNode('Source text'),
  branch('SPAN', [textNode('译文')], { 'data-clt': 'tr' })
]);
check('textOfBlock 跳过自己插入的译文节点', rules.textOfBlock(withOurNode) === 'Source text', rules.textOfBlock(withOurNode));

/* ---------- 3c. 非渲染正文（style/script/code）不得进入译文 ---------- */

const withStyleAndScript = branch('DIV', [
  branch('STYLE', [textNode('.a{color:red}body{margin:0}')]),
  textNode('Inline critical CSS should not leak.'),
  branch('SCRIPT', [textNode('{"props":{"color":"red"}}')])
]);
const extracted = rules.textOfBlock(withStyleAndScript);
check('textOfBlock 排除 <style> 内的 CSS', !/color|margin/.test(extracted), extracted);
check('textOfBlock 排除 <script> 内的 JSON', !/props/.test(extracted), extracted);
check('textOfBlock 仍保留正文', extracted === 'Inline critical CSS should not leak.', extracted);

const withInlineCode = branch('P', [
  textNode('Use '),
  branch('CODE', [textNode('x=1')]),
  textNode(' here')
]);
check('textOfBlock 排除内联 code 文本', rules.textOfBlock(withInlineCode) === 'Use  here', rules.textOfBlock(withInlineCode));
check(
  '排除后经规范化不留多余空格',
  rules.normalizeText(rules.textOfBlock(withInlineCode)) === 'Use here'
);

const withButton = branch('P', [textNode('Read '), branch('BUTTON', [textNode('more')])]);
check('textOfBlock 不把按钮文案并进段落', rules.textOfBlock(withButton) === 'Read ', rules.textOfBlock(withButton));

check(
  'TEXT_SKIP_TAGS 覆盖 style/script/button',
  ['STYLE', 'SCRIPT', 'BUTTON', 'PRE', 'CODE', 'SVG'].every((tag) => rules.TEXT_SKIP_TAGS.has(tag))
);

/* ---------- 3d. 祖先链阻断 ---------- */

check('祖先命中跳过标签时阻断', rules.hasBlockedAncestor(el('p', null, { blockedAncestor: true })) === true);
check('普通元素不阻断', rules.hasBlockedAncestor(el('p')) === false);
check('无 closest 的元素不阻断', rules.hasBlockedAncestor({ nodeType: 1, tagName: 'P' }) === false);

/* ---------- 4. 句子切分 ---------- */

let chunks = rules.splitForTranslation('Short paragraph.', 900);
check('短文本不切分', chunks.length === 1 && chunks[0] === 'Short paragraph.');

check('空文本返回空数组', rules.splitForTranslation('', 900).length === 0);

const sentence = 'This is a reasonably long sentence used to verify chunking behaviour. ';
const longText = sentence.repeat(40).trim(); // ≈ 2920 字符
chunks = rules.splitForTranslation(longText, 900);
check('长文本被切成多块', chunks.length >= 3);
check('每块都不超过上限', chunks.every((chunk) => chunk.length <= 900));
check('切分不丢句子（句号数量一致）', 
  chunks.join(' ').split('.').length === longText.split('.').length);

const noSpace = 'x'.repeat(3000);
chunks = rules.splitForTranslation(noSpace, 900);
check('无空格长串也能硬切', chunks.length >= 4 && chunks.every((chunk) => chunk.length <= 900));
check('硬切不丢字符', chunks.join('').length === 3000);

chunks = rules.splitForTranslation('你好世界。'.repeat(200), 300);
check('中文句号同样作为切分点', chunks.length > 1 && chunks.every((chunk) => chunk.length <= 300));

/* ---------- 5. 文本分类（回归） ---------- */

check('文件名不翻译（PRIVACY.md）', rules.classifyText('PRIVACY.md') === 'filename');
check('配置文件名不翻译（eslint.config.js）', rules.classifyText('eslint.config.js') === 'filename');
check('普通句子不会被当成文件名', rules.classifyText('This is a file.') === null);
check('短标识不翻译（zh-Hans）', rules.classifyText('zh-Hans') === 'identifier');
check('自定义元素名不翻译（relative-time）', rules.classifyText('relative-time') === 'identifier');
check('普通单词仍然翻译', rules.classifyText('Privacy') === null);
check('多词短句仍然翻译', rules.classifyText('Privacy first') === null);
check('relative-time 元素整棵跳过', rules.shouldSkipElement(el('relative-time')) === 'tag:relative-time');
check('纯 URL 跳过', rules.classifyText('https://example.com/a/b') === 'url');
check('纯数字跳过', rules.classifyText('12345') === 'no-letter');
check('正常句子可翻译', rules.classifyText('Hello world') === null);
check('单个字符跳过', rules.classifyText('a') === 'too-short');

/* ---------- 5b. 数学公式：容器与表达式都不能翻 ---------- */

check('math / mjx-container / var 整棵跳过',
  ['math', 'mjx-container', 'var'].every((tag) => rules.shouldSkipElement(el(tag)) !== null));
check('.math 容器跳过', rules.shouldSkipElement(el('span', null, { classes: ['math'] })) === 'math-class');
check('.katex 容器跳过', rules.shouldSkipElement(el('span', null, { classes: ['katex'] })) === 'math-class');
check('.MathJax 容器跳过（大小写不敏感由 class 规则覆盖）',
  rules.shouldSkipElement(el('span', null, { classes: ['MathJax'] })) === 'math-class');
check('SKIP_SELECTOR 带 class*=math', /class\*="math" i/.test(rules.SKIP_SELECTOR));

const formulaFragments = ['poly(', ') log(', 'O(', 'log(n)', 'n^k', 'O(log n)', '∑i=0^n', 'α+β≤γ'];
check('公式碎片全部判为 math',
  formulaFragments.every((text) => rules.classifyText(text) === 'math'),
  formulaFragments.map((text) => rules.classifyText(text)));
check('isMathExpression 直接可判定', rules.isMathExpression('poly(k) log(n)') === true);
check('纯字母连字符词组（co-op）不是公式', rules.isMathExpression('co-op') === false);
check('co-op 是可翻译的自然词', rules.classifyText('co-op') === null, rules.classifyText('co-op'));
check('单字母变量差（x-y）仍按公式处理', rules.isMathExpression('x-y') === true);
check('含普通英文单词的句子不算公式',
  ['The running time is O(n).', 'Use log(n) to compute the value.', 'Privacy first'].every(
    (text) => rules.classifyText(text) === null));

const supWithVar = branch('SUP', [branch('VAR', [textNode('k')])]);
supWithVar.className = '';
check('含 <var> 的 <sup> 整棵跳过', rules.shouldSkipElement(supWithVar) !== null, rules.shouldSkipElement(supWithVar));
const supFormula = branch('SUP', [textNode('poly(k) log(n)')]);
supFormula.className = '';
check('上标里的公式文本被跳过', rules.shouldSkipElement(supFormula) !== null, rules.shouldSkipElement(supFormula));
const supOrdinal = branch('SUP', [textNode('2nd place here')]);
supOrdinal.className = '';
check('正文里的普通上标不误杀', rules.shouldSkipElement(supOrdinal) === null, rules.shouldSkipElement(supOrdinal));

/* ---------- 5c. 数学边界：希腊字母 / 算子 / 上下标组合 ---------- */

const extremeMath = [
  'α+β≤γ', 'αβγ', 'λμ', 'iπ',                       // 希腊变量（含连写与拉丁混写）
  '∑i=1^n i', '∏_{i=1}^n x_i', '∫₀^∞ f(x)dx',        // 大算子 + 上下标
  'x−y', 'x - y', 'x≥y', 'x∧y', 'x∨y', 'S⊆T', 'A∪B∩C', // 减号/关系/逻辑/集合算子
  '√n', '∜x', '∃y', '∀x∈S',                          // 根号与量词
  'log₂n', 'log_2 n', 'x₁₂', 'n²', 'n^{2k}', 'f⁻¹(x)', // 下标/上标/系数变量
  'lim_{n→∞}', 'e^{iπ}=-1', 'x̄', '‖x‖',              // 极限/恒等式/组合符
  'E[X] ≤ Var[Y]', 'Pr[X≥n]'
];
const extremeLeaks = extremeMath.filter((text) => rules.classifyText(text) !== 'math');
check('极端数学表达式全部判为 math（含希腊/算子/上下标）', extremeLeaks.length === 0, extremeLeaks);
check('纯符号串判为 math', rules.isMathExpression('≤∞∑') === true);
check('希腊语虚词不误杀', rules.isMathExpression('και') === false && rules.isMathExpression('για') === false);

const proseWithFormula = [
  'The running time is O(n).',
  'Algorithm A costs poly(k) space.',
  'Use log(n) to compute the value.',
  'We use O(n) memory in practice.',
  'The value of x is important.',
  'a = b is an equation here.'
];
const proseKilled = proseWithFormula.filter((text) => rules.classifyText(text) !== null);
check('含公式短语的完整英文句子仍可翻译', proseKilled.length === 0, proseKilled);

const supSubscript = branch('SUP', [textNode('x₁₂')]);
supSubscript.className = '';
check('带长下标的 <sup> 整棵跳过', rules.shouldSkipElement(supSubscript) !== null);
const supGreek = branch('SUP', [textNode('αβγ')]);
supGreek.className = '';
check('希腊变量簇的 <sup> 整棵跳过', rules.shouldSkipElement(supGreek) !== null);
const supPlainWord = branch('SUP', [textNode('Algorithm A costs poly')]);
supPlainWord.className = '';
check('含普通英文的上标不误杀', rules.shouldSkipElement(supPlainWord) === null);

/* ---------- 5d. 缩写 / 驼峰 / 单位 / 连字符词组 ---------- */

const protectedTokens = [
  'API', 'GPU', 'CLI', 'HTTP', 'ETH', 'MIT', 'URL', 'CSS', 'HTML', 'JSON', 'OK', 'AI',
  'getUserName', 'camelCase', 'XMLHttpRequest', 'iOS', 'onClick', 'useState',
  '10ms', '50MB', '120px', '16px', '3.14', '100%', '2GB', '5s',
  'foo..bar', 'src/../config.json', 'zh-Hans', 'data-component'
];
const tokenLeaks = protectedTokens.filter((text) => rules.classifyText(text) === null);
check('缩写/驼峰/单位/双点路径整段跳过', tokenLeaks.length === 0, tokenLeaks);
check('缩写原因正确', rules.classifyText('API') === 'abbrev' && rules.classifyText('OK') === 'abbrev');
check('驼峰原因正确', rules.classifyText('getUserName') === 'camel' && rules.classifyText('XMLHttpRequest') === 'camel');
check('单位原因正确', rules.classifyText('10ms') === 'unit' && rules.classifyText('100%') === 'unit');

/*
 * token 规则只能作用于"整段就是一个 token"的文本：
 * 含空白的句子即使以裸域名结尾、或含省略号，也必须照常翻译
 * （否则支持论坛长帖会被整段判成 path 而不翻）。
 */
check('以裸域名结尾的整句仍然翻译',
  rules.classifyText('Please read the terms at policies.google.com/terms') === null,
  rules.classifyText('Please read the terms at policies.google.com/terms'));
check('正文里的双点省略号不被当成路径',
  rules.classifyText('I tried again.. still the same error') === null,
  rules.classifyText('I tried again.. still the same error'));
check('单独的双点路径仍被保护', rules.classifyText('foo..bar') === 'path');
check('单独的裸域名仍被保护', rules.classifyText('policies.google.com/terms') === 'path');
check('单句里的省略号不会被判成数学表达式',
  rules.classifyText('Waiting..') === null, rules.classifyText('Waiting..'));

const naturalPhrases = [
  'state-of-the-art', 'up-to-date', 'well-known', 'The running time is O(n).',
  'Algorithm A costs poly(k) space.', 'Use the API here', 'This is a file.',
  'Privacy first', 'We use O(n) memory in practice.'
];
const phraseKills = naturalPhrases.filter((text) => rules.classifyText(text) !== null);
check('连字符词组与含缩写的正常英文句仍可翻译', phraseKills.length === 0, phraseKills);

const protectedText = 'Use the API and getUserName with 10ms and state-of-the-art.';
const protection = rules.protectTextTokens(protectedText, (id) => `\uE000${id}\uE001`);
check('句内 token 被占位保护且词组不保护',
  protection.entries.map((e) => e.original).join(',') === 'API,getUserName,10ms' &&
    protection.text.includes('state-of-the-art'), protection);
const restoredText = rules.restoreTextTokens(
  '使用 \uE0001\uE001 和 \uE0002\uE001 用 \uE0003\uE001 和 state-of-the-art。', protection.entries
);
check('占位回填保留原文 token',
  restoredText === '使用 API 和 getUserName 用 10ms 和 state-of-the-art。', restoredText);
check('占位缺失时安全降级返回 null',
  rules.restoreTextTokens('使用 \uE0001\uE001', protection.entries) === null);

const upperLabelProtection = rules.protectTextTokens('SIGN IN', (id) => `\uE000${id}\uE001`);
check(
  '全大写标签不再被整句冻结',
  upperLabelProtection.entries.length === 0 && upperLabelProtection.text === 'SIGN IN',
  upperLabelProtection
);
check(
  '全大写标题不再被整句冻结',
  rules.protectTextTokens('GET STARTED', (id) => `\uE000${id}\uE001`).entries.length === 0
);
const mixedCaseProtection = rules.protectTextTokens('Use the API', (id) => `\uE000${id}\uE001`);
check(
  '大小写混排里的缩写仍然保护',
  mixedCaseProtection.entries.length === 1 && mixedCaseProtection.entries[0].original === 'API',
  mixedCaseProtection
);
const hyphenProtection = rules.protectTextTokens(
  'multi-language support for AI-powered teams',
  (id) => `\uE000${id}\uE001`
);
check('常见连字符复合词不再被冻结', hyphenProtection.entries.length === 0, hyphenProtection);
const literalProtection = rules.protectTextTokens(
  'See https://example.com/a?b=1 or user@example.com now',
  (id) => `\uE000${id}\uE001`
);
check(
  '句内 URL / 邮箱被占位保护',
  literalProtection.entries.map((entry) => entry.reason).join(',') === 'url,email',
  literalProtection
);
const literalRestored = rules.restoreTextTokens(literalProtection.text, literalProtection.entries);
check(
  '句内 URL / 邮箱占位可回填',
  literalRestored.includes('https://example.com/a?b=1') && literalRestored.includes('user@example.com'),
  literalRestored
);

/* ---------- 5e. 真实 DOM 集合没有数组方法 ---------- */

const listLike = { 0: 'a', 1: 'b', length: 2 };
check('toArray 把 NodeList/HTMLCollection 形状转成真数组',
  Array.isArray(rules.toArray(listLike)) && rules.toArray(listLike).join('') === 'ab' &&
    rules.toArray(null).length === 0);
check('toArray 对真数组保持不变', rules.toArray(['x']) [0] === 'x');

/* ---------- 5f. 缺失模型列表的编解码 ---------- */

const CLT = sandbox.CLT;
const mmDetector = { kind: 'detector' };
const mmPairEn = { kind: 'pair', source: 'en', target: 'zh-Hans' };
const mmPairJa = { kind: 'pair', source: 'ja', target: 'zh-Hans' };

check('缺失模型 key 对相同语言对一致', CLT.missingModelKey(mmPairEn) === CLT.missingModelKey({ ...mmPairEn }));
check('缺失模型显示语言名', CLT.missingModelLabel(mmPairEn) === 'English → 简体中文', CLT.missingModelLabel(mmPairEn));
check('检测模型显示为「语言检测」', CLT.missingModelLabel(mmDetector) === '语言检测');

const encodedMissing = CLT.encodeMissingModels([
  mmPairEn,
  mmDetector,
  mmPairEn,
  mmPairJa,
  { kind: 'pair', source: 'xx', target: 'zh-Hans' }
]);
check('编码去重并过滤非法语言码', encodedMissing === 'en>zh-Hans,d,ja>zh-Hans', encodedMissing);
const decodedMissing = CLT.decodeMissingModels(encodedMissing);
check(
  '解码顺序与条目类型保持一致',
  decodedMissing.length === 3 &&
    decodedMissing[0].kind === 'pair' &&
    decodedMissing[1].kind === 'detector' &&
    decodedMissing[2].source === 'ja',
  decodedMissing
);
check('解码拒绝伪造语言码', CLT.decodeMissingModels('xx>zh-Hans,en>xx,d').length === 1);
check('空输入返回空列表', CLT.decodeMissingModels('').length === 0 && CLT.encodeMissingModels(null) === '');

/* ---------- 6. 计算样式：动态块/行内边界 ---------- */

check('普通 div 是块级（计算样式默认 block）', rules.isBlockLike(el('div')) === true);
check('普通 span 是行内（计算样式默认 inline）', rules.isBlockLike(el('span')) === false);
check('body/html 永远不作为块级单元',
  rules.isBlockLike(el('body')) === false && rules.isBlockLike(el('html')) === false);
check(
  'div[style=display:inline] 不再被当成块级',
  rules.isBlockLike(el('div', { style: 'display:inline' })) === false
);
check(
  'span[style=display:block] 动态识别为块级',
  rules.isBlockLike(el('span', { style: 'display:block' })) === true
);
check('display:contents 视为行内级（继续下钻）',
  rules.isBlockLike(el('div', { style: 'display:contents' })) === false);
check('inline-flex 视为行内级盒子',
  rules.isBlockLike(el('div', { style: 'display:inline-flex' })) === false);
check('display:none 不作为块级单元',
  rules.isBlockLike(el('div', { style: 'display:none' })) === false);

const savedComputedStyle = sandbox.getComputedStyle;
delete sandbox.getComputedStyle;
try {
  check('无 getComputedStyle 时回退静态表：div 是块级', rules.isBlockLike(el('div')) === true);
  check('无 getComputedStyle 时回退静态表：span 是行内', rules.isBlockLike(el('span')) === false);
} finally {
  sandbox.getComputedStyle = savedComputedStyle;
}

let styleCalls = 0;
sandbox.getComputedStyle = (element) => {
  styleCalls += 1;
  return stubComputedStyle(element);
};
const styleCache = rules.createStyleCache();
const cachedNode = el('div', { style: 'display:flex', __columns: '1fr 2fr' });
rules.isHorizontalContainer(cachedNode, styleCache);
rules.isBlockLike(cachedNode, styleCache);
rules.isPreformatted(cachedNode, styleCache);
sandbox.getComputedStyle = stubComputedStyle;
check('单次遍历缓存：同一节点只调用一次 getComputedStyle', styleCalls === 1, styleCalls);

check('white-space:pre-wrap 的 div 判为预格式化',
  rules.isPreformatted(el('div', { style: 'white-space:pre-wrap' })) === true);
check('普通 div 不是预格式化', rules.isPreformatted(el('div')) === false);
check('<pre> 永远判为预格式化', rules.isPreformatted(el('pre')) === true);

const styledProbeSpan = el('span', { style: 'display:block' });
const styledProbeHost = {
  nodeType: 1,
  tagName: 'P',
  querySelectorAll: (selector) => (selector === '[style*="display"]' ? [styledProbeSpan] : [])
};
check('hasBlockLikeDescendant 能发现 <span style=display:block>',
  rules.hasBlockLikeDescendant(styledProbeHost) === true);
check('hasBlockLikeDescendant 对普通子树返回 false',
  rules.hasBlockLikeDescendant({ nodeType: 1, tagName: 'P', querySelectorAll: () => [] }) === false);

/* ---------- 6b. 纯分隔符过滤（Google Rv 同款） ---------- */

check('竖线被判为 separator', rules.classifyText('|') === 'separator', rules.classifyText('|'));
check('全角竖线 / 斜杠 / 间隔号被判为 separator',
  ['｜', '/', '·', '・', '•', '«', '»', '‹', '›'].every((text) => rules.classifyText(text) === 'separator'));
check('装饰符号组合（含空白）被判为 separator',
  rules.isSeparatorOnly(' « » ‹ › ') === true);
check('含文字的分隔串仍要翻译', rules.classifyText('Home | Docs') === null,
  rules.classifyText('Home | Docs'));
check('普通句子里单个符号不影响可翻',
  rules.classifyText('Home / Docs') === null, rules.classifyText('Home / Docs'));

/* ---------- 6c. translate="yes" / .translate 局部覆写 ---------- */

const translateOffDiv = el('div', { translate: 'no' }, { translateOverride: true });
const translateOnSpan = el('span', { translate: 'yes' }, { parent: translateOffDiv });
const underOverride = el('p', null, { parent: translateOnSpan, closestHit: translateOffDiv });
check('translate=no 内的 translate=yes 重新开启翻译',
  rules.hasBlockedAncestor(underOverride) === false);
check('translate=no 内未声明 yes 的节点仍被阻断',
  rules.hasBlockedAncestor(el('p', null, { parent: translateOffDiv, closestHit: translateOffDiv })) === true);
check('自身 translate=no 仍被阻断',
  rules.hasBlockedAncestor(el('p', { translate: 'no' }, { closestHit: el('p', { translate: 'no' }) })) === true);
check('translateIntentOf 识别显式声明',
  rules.translateIntentOf(translateOnSpan) === 'yes' && rules.translateIntentOf(translateOffDiv) === 'no');
check('resolveTranslateIntent 取最近的显式声明',
  rules.resolveTranslateIntent(underOverride) === 'yes' &&
    rules.resolveTranslateIntent(translateOffDiv) === 'no');

const notranslateDiv = el('div', null, { classes: ['notranslate'], translateOverride: true });
const classTranslateSpan = el('span', null, { classes: ['translate'], parent: notranslateDiv });
check('.notranslate 内的 .translate 可以重新开启',
  rules.hasBlockedAncestor(el('p', null, { parent: classTranslateSpan, closestHit: notranslateDiv })) === false);

const preOff = el('pre', { translate: 'no' });
const preYes = el('span', { translate: 'yes' }, { parent: preOff });
check('translate=yes 不能救 <pre> 子树',
  rules.hasBlockedAncestor(el('span', null, { parent: preYes, closestHit: preOff })) === true);

const nestedOff = el('span', { translate: 'no' }, { parent: translateOnSpan });
check('更近的 translate=no 覆盖外层 yes', rules.resolveTranslateIntent(nestedOff) === 'no');

/* 页面级 opt-out（Tokopedia 的 <html lang="id" translate="no">）：显式点击翻译时忽略文档根，
   后代元素上的 translate=no / .notranslate 语义保持不变。 */
const rootTranslateNo = el('html', { translate: 'no' });
const bodyUnderRoot = el('body', null, { parent: rootTranslateNo, closestHit: rootTranslateNo });
check('html translate=no 不再阻断用户主动触发的整页翻译',
  rules.hasBlockedAncestor(bodyUnderRoot) === false);
check('文档根 translate=no 不再被 shouldSkipElement 判为跳过',
  rules.shouldSkipElement(rootTranslateNo) === null);
const bodyTranslateNo = el('body', { translate: 'no' });
check('body translate=no 也不再阻断显式翻译',
  rules.hasBlockedAncestor(el('p', null, { parent: bodyTranslateNo, closestHit: bodyTranslateNo })) === false &&
    rules.shouldSkipElement(bodyTranslateNo) === null);
const htmlNotranslate = el('html', null, { classes: ['notranslate'] });
check('html.notranslate 同样不阻断显式翻译',
  rules.hasBlockedAncestor(el('p', null, { closestHit: htmlNotranslate })) === false);
const innerTranslateNo = el('div', { translate: 'no' });
check('普通后代元素上的 translate=no 仍按原语义阻断',
  rules.hasBlockedAncestor(el('p', null, { parent: innerTranslateNo, closestHit: innerTranslateNo })) === true);
check('子树存在显式 yes 时才值得下钻',
  rules.hasTranslateOverride(translateOffDiv) === true && rules.hasTranslateOverride(notranslateDiv) === true);

/* ---------- 6d. 页眉/导航预热区 ---------- */

check('nav 内的元素属于预热区',
  rules.isPrewarmRegion(el('a', null, { parent: el('nav') })) === true);
check('header 内的元素属于预热区',
  rules.isPrewarmRegion(el('a', null, { parent: el('header') })) === true);
check('文章内 header 不算预热区（正文标题栏）',
  rules.isPrewarmRegion(el('a', null, { parent: el('header', null, { parent: el('article') }) })) === false);
check('普通正文不在预热区', rules.isPrewarmRegion(el('p')) === false);

/* ---------- 7. DOM 写入帧预算 ---------- */

const syncWriter = new CLT.pageWriter.FrameWriter({ budgetMs: 10 });
const syncOrder = [];
syncWriter.push(() => syncOrder.push('a'));
syncWriter.push(() => syncOrder.push('b'));
check('无 rAF：写入同步直写、队列不残留',
  syncOrder.join('') === 'ab' && syncWriter.pending === 0,
  { order: syncOrder, pending: syncWriter.pending });
check('无 rAF：canDefer 为 false（调用方走同步语义）', syncWriter.canDefer === false);

let frameClock = 0;
const frameQueue = [];
sandbox.requestAnimationFrame = (callback) => {
  frameQueue.push(callback);
  return frameQueue.length;
};
sandbox.cancelAnimationFrame = () => {};
try {
  const frameWriter = new CLT.pageWriter.FrameWriter({ budgetMs: 10, now: () => frameClock });
  const ran = [];
  for (const name of ['a', 'b', 'c']) {
    frameWriter.push(() => {
      ran.push(name);
      frameClock += 6;
    });
  }
  check('rAF 下写入先排到下一帧', frameQueue.length === 1 && ran.length === 0, {
    frames: frameQueue.length,
    ran
  });
  frameQueue.shift()();
  check('第一帧只执行预算内的任务（10ms 分片）',
    ran.join('') === 'ab' && frameWriter.pending === 1,
    { ran, pending: frameWriter.pending });
  check('超预算的任务留到下一帧', frameQueue.length === 1, frameQueue.length);
  frameQueue.shift()();
  check('下一帧把剩余写入执行完', ran.join('') === 'abc' && frameWriter.pending === 0, {
    ran,
    pending: frameWriter.pending
  });

  const cancelWriter = new CLT.pageWriter.FrameWriter({ budgetMs: 0, now: () => frameClock });
  let cancelledRuns = 0;
  cancelWriter.push(() => {
    cancelledRuns += 1;
    frameClock += 1;
  });
  cancelWriter.push(() => {
    cancelledRuns += 1;
  });
  frameQueue.shift()(); // 第一帧执行第一个任务，第二个任务已排到下一帧
  cancelWriter.cancel();
  check('cancel 丢弃未执行的写入',
    cancelledRuns === 1 && cancelWriter.pending === 0,
    { cancelledRuns, pending: cancelWriter.pending });
} finally {
  delete sandbox.requestAnimationFrame;
  delete sandbox.cancelAnimationFrame;
}

let failed = 0;
for (const item of results) {
  if (!item.pass) failed += 1;
  console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
}
console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
