/**
 * Options 批量下载冒烟测试
 * 运行：node tools/smoke-options.cjs
 *
 * 重点盯住一个真实事故：旧实现串行 await prepare()，
 * 第二个及之后的模型 create() 因 transient user activation 耗尽而秒失败。
 * 这里用「点击返回后立刻检查」的方式验证所有 prime 都在同一个同步任务里发出。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const results = [];
function check(name, cond, actual) {
  results.push({ name, pass: !!cond, actual });
}

function makeElement(id, tag) {
  return {
    id,
    tagName: tag || 'DIV',
    textContent: '',
    title: '',
    className: '',
    hidden: false,
    disabled: false,
    value: '',
    checked: false,
    style: {},
    dataset: {},
    children: [],
    handlers: {},
    addEventListener(type, fn) {
      this.handlers[type] = fn;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    setAttribute(key, value) {
      this[key] = String(value);
    },
    getAttribute(key) {
      return this[key] === undefined ? null : this[key];
    },
    removeAttribute(key) {
      delete this[key];
    },
    querySelector() {
      return null;
    },
    classList: { contains: () => false }
  };
}

const ids = [
  'version', 'env-translator', 'env-detector', 'env-secure', 'env-browser', 'env-note',
  'source-lang', 'target-lang', 'default-mode', 'auto-prompt', 'auto-prompt-note',
  'dynamic-content', 'translate-iframes',
  'debug', 'save-state', 'model-source', 'model-target', 'detector-status', 'btn-detector',
  'detector-note', 'pair-status', 'btn-pair', 'pair-note', 'btn-manage-languages',
  'manage-note', 'pair-progress', 'pair-progress-bar', 'engine-stats', 'cache-status',
  'cache-note', 'cache-enabled', 'cache-max', 'btn-clear-cache', 'batch-download',
  'batch-list', 'btn-batch-download', 'batch-progress', 'batch-progress-bar', 'batch-note'
];
const elements = {};
for (const id of ids) {
  const tag = id.startsWith('btn-')
    ? 'BUTTON'
    : id.includes('-lang') || id === 'default-mode' || id === 'cache-max'
      ? 'SELECT'
      : id === 'auto-prompt' || id.includes('content') || id.includes('iframes') || id === 'debug' || id === 'cache-enabled'
        ? 'INPUT'
        : 'DIV';
  elements[id] = makeElement(id, tag);
}
elements['batch-download'].hidden = true;
elements['batch-progress'].hidden = true;

const requested = 'en>zh-Hans,d,de>zh-Hans';
const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  Date,
  Promise,
  Object,
  Array,
  String,
  Number,
  Map,
  Set,
  RegExp,
  JSON,
  Error,
  TextEncoder,
  URLSearchParams,
  document: {
    getElementById: (id) => elements[id] || makeElement(id),
    createElement: (tag) => makeElement('new', tag)
  },
  location: { search: `?download=${encodeURIComponent(requested)}` },
  navigator: { userAgent: 'Chrome/138' },
  chrome: {
    runtime: {
      getManifest: () => ({ version: '1.0.3' }),
      sendMessage: (message, cb) => {
        const data = message.type === 'settings.get' ? { ...sandbox.CLT.DEFAULT_SETTINGS } : {};
        const response = { ok: true, data };
        if (cb) Promise.resolve().then(() => cb(response));
        return Promise.resolve(response);
      }
    },
    tabs: { create: (props, cb) => cb && cb({ id: 2 }) },
    permissions: {
      contains: async () => false,
      request: async () => false,
      remove: async () => true
    }
  }
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
sandbox.addEventListener = () => {};
vm.createContext(sandbox);

for (const file of [
  'src/shared/constants.js',
  'src/shared/messages.js',
  'src/content/engine/lang.js',
  'src/content/engine/api.js',
  'src/content/engine/errors.js',
  'src/content/engine/queue.js',
  'src/content/engine/detector.js',
  'src/content/engine/engine.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}

const CLT = sandbox.CLT;
const calls = [];
let syncPrimeCount = 0;

CLT.cacheClient = {
  stats: async () => ({ ok: true, data: { entries: 0, bytes: 0, pairs: 0, maxEntries: 5000, enabled: true } }),
  getMany: async () => ({ ok: true, hits: {} }),
  putMany: async () => ({ ok: true, stored: 0 }),
  clear: async () => ({ ok: true, data: { cleared: 0 } })
};

CLT.detector = {
  availability: async () => ({ ok: true, data: { status: 'downloadable' } }),
  prime() {
    syncPrimeCount += 1;
    calls.push('detector');
    return Promise.resolve({ ok: true, data: { status: 'available' } });
  },
  prepare: async () => ({ ok: true, data: { status: 'available' } })
};

CLT.engine = {
  capabilities: () => ({ translator: true, detector: true, secureContext: true }),
  availability: async () => ({ ok: true, data: { status: 'downloadable', identity: false } }),
  prime(pair) {
    syncPrimeCount += 1;
    const key = `${pair.source}>${pair.target}`;
    calls.push(key);
    if (key === 'de>zh-Hans') {
      // 模拟用户看到的那次失败，验证错误码可读
      return Promise.resolve({
        ok: false,
        error: { code: 'E_NEED_USER_GESTURE', message: '需要用户手势', detail: null }
      });
    }
    return Promise.resolve({ ok: true, data: { status: 'available' } });
  },
  prepare: async () => ({ ok: true, data: { status: 'available' } }),
  stats: () => ({ poolSize: 0, queue: { pending: 0 }, created: 0, destroyed: 0 })
};

vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/ui/options/options.js'), 'utf8'), sandbox, {
  filename: 'options.js'
});

(async () => {
  await new Promise((resolve) => setTimeout(resolve, 60));

  check('带参数打开时显示批量面板', elements['batch-download'].hidden === false);
  check(
    '列表包含语言对与检测模型',
    elements['batch-list'].children.length === 3 &&
      elements['batch-list'].children.some((item) => item.textContent.includes('Deutsch → 简体中文')),
    elements['batch-list'].children.map((item) => item.textContent)
  );

  // 点击处理器是 async 的：调用返回后、任何 await 结算前，三个 prime 都必须已经发出
  elements['btn-batch-download'].handlers.click();
  check(
    '三个模型在点击的同一个同步任务里 prime',
    syncPrimeCount === 3,
    syncPrimeCount
  );
  check('同步派发顺序与列表一致', calls.join(',') === 'en>zh-Hans,detector,de>zh-Hans', calls);

  await new Promise((resolve) => setTimeout(resolve, 60));

  const failedItem = elements['batch-list'].children[2];
  check('失败项带可读错误码', String(failedItem.title).includes('E_NEED_USER_GESTURE'), failedItem.title);
  check(
    '汇总文案列出失败原因而不是 [object Object]',
    elements['batch-note'].textContent.includes('E_NEED_USER_GESTURE') &&
      !elements['batch-note'].textContent.includes('[object Object]'),
    elements['batch-note'].textContent
  );
  check('成功项与失败项分别标记',
    elements['batch-list'].children[0].dataset.tone === 'ok' &&
      failedItem.dataset.tone === 'danger',
    elements['batch-list'].children.map((item) => item.dataset.tone));

  /* 自动提示：勾选但用户拒绝授权时必须回滚，不能把 autoPrompt=true 存进去 */
  check('自动提示默认关闭', elements['auto-prompt'].checked === false);
  elements['auto-prompt'].checked = true;
  elements['auto-prompt'].handlers.change();
  await new Promise((resolve) => setTimeout(resolve, 30));
  check('未授权时勾选自动回滚', elements['auto-prompt'].checked === false, elements['auto-prompt'].checked);
  check(
    '回滚时给出可读提示',
    elements['auto-prompt-note'].textContent.includes('未获得站点授权'),
    elements['auto-prompt-note'].textContent
  );

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})().catch((err) => {
  console.error('[CLT] Options 冒烟测试异常：', err);
  process.exitCode = 1;
});
