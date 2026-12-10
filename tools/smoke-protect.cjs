/**
 * 划词保护模式冒烟测试（node tools/smoke-protect.cjs）
 * 用最小 DOM 桩验证：捕获拦截 / 拖拽放行 / 扩展 UI 放行 / 关闭恢复 / 重复注入幂等。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FILE = path.resolve(__dirname, '../src/content/protect/protector.js');
const results = [];
function check(name, cond, actual) {
  results.push({ name, ok: !!cond, actual });
}

function fakeElement(selectors) {
  return {
    nodeType: 1,
    selectors,
    closest(query) {
      const wanted = query.split(',').map((item) => item.trim());
      return selectors.some((item) => wanted.includes(item)) ? this : null;
    }
  };
}

function buildContext() {
  const listeners = new Map();
  const attributes = new Map();
  const styles = new Map();

  const documentElement = {
    setAttribute(name, value) {
      attributes.set(name, value);
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    removeAttribute(name) {
      attributes.delete(name);
    }
  };

  const document = {
    documentElement,
    head: { appendChild(node) { styles.set(node.id, node.textContent); } },
    getElementById(id) { return styles.has(id) ? { id } : null; },
    createElement() { return { id: '', textContent: '' }; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
  };

  const context = { document, console };
  context.globalThis = context;
  vm.createContext(context);
  return { context, listeners, attributes, styles, documentElement };
}

function makeEvent(pathNodes, x, y) {
  let prevented = false;
  let stopped = false;
  return {
    target: pathNodes[0],
    clientX: x || 0,
    clientY: y || 0,
    composedPath() { return pathNodes; },
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
    stopImmediatePropagation() { stopped = true; },
    prevented() { return prevented; },
    stopped() { return stopped; }
  };
}

function fire(ctx, listeners, type, pathNodes, x, y) {
  const event = makeEvent(pathNodes, x, y);
  for (const fn of listeners.get(type) || []) fn(event);
  return event;
}

const { context, listeners, attributes, styles, documentElement } = buildContext();
const source = fs.readFileSync(FILE, 'utf8');
const script = new vm.Script(source, { filename: FILE });

script.runInContext(context);
script.runInContext(context);

const CLT = context.CLT;
check('重复注入仍然只有一个 protector 实例', !!CLT && typeof CLT.protector.state === 'function');
check('初始状态为关闭', CLT.protector.state().enabled === false);

const result = CLT.protector.enable();
check('enable 返回已开启', result.enabled === true);
check('重复注入不会重复注册监听器', (listeners.get('click') || []).length === 1);
check('页面根节点写入保护标记', documentElement.getAttribute('data-clt-protect') === '1');
check('注入了 cursor:text 样式', /cursor:\s*text\s*!important/.test(styles.get('clt-protect-style') || ''));
check('样式为扩展浮层预留放行', styles.get('clt-protect-style').includes('#clt-selection-card-root'));

const link = fakeElement(['a[href]']);
const button = fakeElement(['button']);
const allowed = fakeElement(['[data-clt-protect-allow]']);
const plain = fakeElement([]);

const normalClick = fire(context, listeners, 'click', [link, documentElement], 10, 10);
check('点击 a[href] 被拦截', normalClick.prevented() && normalClick.stopped());

const buttonClick = fire(context, listeners, 'click', [button, documentElement], 10, 10);
check('点击 button 被拦截', buttonClick.prevented());

const onclickClick = fire(context, listeners, 'click', [fakeElement(['[onclick]']), documentElement], 10, 10);
check('点击内联 onclick 元素被拦截', onclickClick.prevented());

fire(context, listeners, 'pointerdown', [plain, documentElement], 10, 10);
const dragClick = fire(context, listeners, 'click', [link, documentElement], 60, 60);
check('划词拖拽后的 click 放行', !dragClick.prevented());

const allowedClick = fire(context, listeners, 'click', [allowed, documentElement], 10, 10);
check('扩展 UI 放行标识不被拦截', !allowedClick.prevented());

const submitEvent = fire(context, listeners, 'submit', [plain, documentElement], 10, 10);
check('表单提交被拦截', submitEvent.prevented());

const mousedown = fire(context, listeners, 'mousedown', [button, documentElement], 10, 10);
check('mousedown 只掐冒泡不 preventDefault', mousedown.stopped() && !mousedown.prevented());

const textClick = fire(context, listeners, 'click', [plain, documentElement], 10, 10);
check('普通文本点击不影响划词', !textClick.prevented());

check('未注册 contextmenu 监听（右键翻译不受影响）', !listeners.has('contextmenu'));

CLT.protector.disable();
check('disable 后移除页面标记', documentElement.getAttribute('data-clt-protect') === null);
check('disable 状态回读正确', CLT.protector.state().enabled === false);

const afterDisable = fire(context, listeners, 'click', [link, documentElement], 10, 10);
check('关闭后 a[href] 恢复正常', !afterDisable.prevented());
check('关闭后按钮恢复正常', !fire(context, listeners, 'click', [button, documentElement], 10, 10).prevented());

CLT.protector.set(true);
check('set(true) 可重新开启', CLT.protector.state().enabled === true);
CLT.protector.set(false);
check('set(false)/undefined 一律关闭', CLT.protector.state().enabled === false);

let failed = 0;
for (const item of results) {
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}`);
  if (!item.ok) failed += 1;
}
console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} 项失败`);
process.exitCode = failed === 0 ? 0 : 1;
