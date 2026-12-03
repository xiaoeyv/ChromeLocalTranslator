/**
 * 浮层定位纯函数冒烟测试
 * 运行：node tools/smoke-card.cjs
 *
 * computePlacement 不碰 DOM，因此可以脱离浏览器验证翻转与贴边逻辑
 * （这类"算错 1px 就飞出屏幕"的问题，靠手点很难覆盖全）。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const sandbox = { console, Object, Number, Math, String, JSON };
sandbox.globalThis = sandbox;
sandbox.window = sandbox;
vm.createContext(sandbox);

for (const file of ['src/shared/constants.js', 'src/content/selection/card.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}

const place = sandbox.CLT.content.computePlacement;
const results = [];

function check(name, cond, actual) {
  results.push({ name, pass: !!cond, actual });
}

const VP = { viewportWidth: 1200, viewportHeight: 800 };

let r = place({ ...VP, anchor: null, width: 320, height: 140 });
check('无锚点 → 左上角 margin', r.left === 12 && r.top === 12 && r.flipped === false, r);

r = place({ ...VP, anchor: { left: 200, top: 300, bottom: 320 }, width: 320, height: 140 });
check('默认落在选区下方（gap=8）', r.left === 200 && r.top === 328 && r.flipped === false, r);

r = place({ ...VP, anchor: { left: 200, top: 680, bottom: 760 }, width: 320, height: 150 });
check('下方空间不足 → 翻到上方', r.top === 522 && r.flipped === true, r);

r = place({ ...VP, anchor: { left: 200, top: 300, bottom: 700 }, width: 320, height: 400 });
check('上下都放不下 → 夹取到视口内，不溢出', r.top === 388 && r.top + 400 <= 788, r);

r = place({ ...VP, anchor: { left: 1000, top: 100, bottom: 120 }, width: 320, height: 140 });
check('右侧越界 → 贴右边收敛', r.left === 1200 - 320 - 12, r);

r = place({ ...VP, anchor: { left: -50, top: 100, bottom: 120 }, width: 320, height: 140 });
check('左侧越界 → 贴左边收敛', r.left === 12, r);

r = place({ viewportWidth: 800, viewportHeight: 600, anchor: { left: 100, top: 100, bottom: 120 }, width: 320, height: 900 });
check('卡片高于视口 → 顶部贴边而非负坐标', r.top === 12, r);

r = place({ viewportWidth: 300, viewportHeight: 600, anchor: { left: 120, top: 100, bottom: 120 }, width: 276, height: 140 });
check('窄视口（元素已按 CSS 压缩宽度）→ 仍在边界内', r.left === 12 && r.left + 276 <= 300 - 12, r);

r = place({ ...VP, anchor: { left: 500, top: 100, bottom: 120 }, width: 320, height: 140 });
check('输出为整数像素（避免模糊渲染）', Number.isInteger(r.left) && Number.isInteger(r.top), r);

/* ---------- 状态机：hidden 必须真的隐藏 ---------- */

const card = new sandbox.CLT.content.SelectionCard();
card.parts = {
  status: { style: {} },
  body: { style: {} },
  copyBtn: { style: {} },
  actionBtn: { style: {} },
  meta: { textContent: '' },
  source: { style: {} },
  statusText: { textContent: '' }
};

card.state = 'loading';
card.render();
check(
  'loading：状态行可见、正文隐藏',
  card.parts.status.style.display !== 'none' && card.parts.body.style.display === 'none',
  { status: card.parts.status.style.display, body: card.parts.body.style.display }
);

card.state = 'success';
card.render();
check(
  'success：状态行被真正隐藏（否则会一直显示"正在翻译…"）',
  card.parts.status.style.display === 'none',
  card.parts.status.style.display
);
check('success：正文可见', card.parts.body.style.display !== 'none', card.parts.body.style.display);

card.state = 'error';
card.render();
check(
  'error：状态行隐藏、正文可见',
  card.parts.status.style.display === 'none' && card.parts.body.style.display !== 'none',
  { status: card.parts.status.style.display, body: card.parts.body.style.display }
);

let failed = 0;
for (const item of results) {
  if (!item.pass) failed += 1;
  console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
}
console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;
