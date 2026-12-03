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

const sandbox = { console, Object, Number, Math, String, JSON, Array, Set, RegExp };
sandbox.globalThis = sandbox;
sandbox.window = sandbox;
// 布局探测桩：只有显式设置 __display 的元素才被当作 flex/grid
sandbox.getComputedStyle = (element) => ({
  display: (element && element.__display) || 'block',
  flexDirection: (element && element.__flexDirection) || 'row',
  gridTemplateColumns: (element && element.__columns) || 'none'
});
vm.createContext(sandbox);

for (const file of [
  'src/shared/constants.js',
  'src/content/engine/lang.js',
  'src/content/page/dom-rules.js'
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
      return options.insideContent && /article|main|dialog/.test(selector) ? {} : null;
    },
    querySelector: (selector) => (options.hasControl && /a, button/.test(selector) ? {} : null),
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
check('已翻译的原文块跳过（防重复翻译）', rules.shouldSkipElement(el('p', { 'data-clt-state': 'done' })) === 'ours');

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

let failed = 0;
for (const item of results) {
  if (!item.pass) failed += 1;
  console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
}
console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
