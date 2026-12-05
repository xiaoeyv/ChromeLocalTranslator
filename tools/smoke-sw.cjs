/**
 * 临时运行时冒烟测试：用最小 chrome API 桩在 Node 里跑通 SW 路由
 * 运行：node tools/_runtime-smoke.cjs
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const EXT = 'chrome-extension://testid/';

const state = {
  saved: null,
  injected: false,
  injectFails: false,
  forwarded: [],
  onMessage: [],
  onInstalled: [],
  onStartup: [],
  onClicked: []
};

const chrome = {
  runtime: {
    id: 'testid',
    lastError: undefined,
    getURL: (p) => EXT + (p || ''),
    getManifest: () => ({ version: '1.0.0' }),
    onMessage: { addListener: (fn) => state.onMessage.push(fn) },
    onInstalled: { addListener: (fn) => state.onInstalled.push(fn) },
    onStartup: { addListener: (fn) => state.onStartup.push(fn) }
  },
  contextMenus: {
    removeAll: (cb) => cb && cb(),
    create: (opts, cb) => cb && cb(),
    onClicked: { addListener: (fn) => state.onClicked.push(fn) }
  },
  storage: {
    local: {
      get: async () => ({ settings: state.saved || { targetLang: 'en', debug: true } }),
      set: async (obj) => {
        state.saved = obj.settings;
      }
    }
  },
  tabs: {
    sendMessage: async (tabId, msg) => {
      if (!state.injected) {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
      if (msg.type !== 'cs.ping') state.forwarded.push(msg);
      if (msg.type === 'cs.ping') {
        return { v: 1, id: msg.id, ok: true, data: { alive: true } };
      }
      return { v: 1, id: msg.id, ok: true, data: { state: { status: 'mock', stats: { candidates: 12 } } } };
    }
  },
  scripting: {
    executeScript: async () => {
      if (state.injectFails) {
        throw new Error('Cannot access contents of the page. Extension manifest must request permission.');
      }
      state.injected = true;
      return [{ result: null }];
    }
  }
};

const sandbox = {
  chrome,
  console,
  setTimeout,
  clearTimeout,
  TextEncoder,
  JSON,
  Date,
  Math,
  Promise,
  Object,
  Array,
  String,
  Number
};
sandbox.globalThis = sandbox;
sandbox.importScripts = (...files) => {
  for (const file of files) {
    const relative = file.startsWith(EXT) ? file.slice(EXT.length) : path.posix.join('src/background', file);
    const target = path.resolve(ROOT, relative);
    vm.runInContext(fs.readFileSync(target, 'utf8'), sandbox, { filename: target });
  }
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/background/service-worker.js'), 'utf8'), sandbox, {
  filename: 'service-worker.js'
});

const CLT = sandbox.CLT;
const EXTENSION_SENDER = { id: 'testid', url: EXT + 'src/ui/popup/popup.html' };
const CONTENT_SENDER = { id: 'testid', url: 'https://example.com/', tab: { id: 1 } };

function dispatch(request, sender) {
  return new Promise((resolve) => {
    const handled = state.onMessage[0](request, sender, resolve);
    if (handled === false) {
      // 同步响应已经通过 resolve 返回
    }
  });
}

const results = [];
function check(name, cond, extra) {
  results.push({ name, pass: !!cond, extra });
}

(async () => {
  check('SW 注册了 runtime.onMessage', state.onMessage.length === 1);
  check('SW 注册了 contextMenus.onClicked', state.onClicked.length === 1);

  const settings = await dispatch(CLT.messages.createRequest('settings.get'), EXTENSION_SENDER);
  check('settings.get 成功且合并默认值', settings.ok && settings.data.targetLang === 'en' && 'sourceLang' in settings.data);

  const setFromCs = await dispatch(
    CLT.messages.createRequest('settings.set', { targetLang: 'ja' }),
    CONTENT_SENDER
  );
  check('内容脚本不能改设置', !setFromCs.ok && setFromCs.error.code === 'E_BAD_REQUEST');

  const setFromUi = await dispatch(
    CLT.messages.createRequest('settings.set', { targetLang: 'ja', bogus: 1 }),
    EXTENSION_SENDER
  );
  check(
    '扩展页可改设置且拒绝非法键',
    setFromUi.ok && setFromUi.data.settings.targetLang === 'ja' && setFromUi.data.rejected.length === 1
  );

  const setIdLang = await dispatch(
    CLT.messages.createRequest('settings.set', { sourceLang: 'id', targetLang: 'id' }),
    EXTENSION_SENDER
  );
  check(
    '印尼语 id 可通过设置校验并持久化',
    setIdLang.ok &&
      setIdLang.data.settings.sourceLang === 'id' &&
      setIdLang.data.settings.targetLang === 'id' &&
      setIdLang.data.rejected.length === 0
  );

  const stateProbe = await dispatch(
    CLT.messages.createRequest('page.state', { tabId: 1 }),
    EXTENSION_SENDER
  );
  check(
    'page.state 在未注入时不触发注入',
    stateProbe.ok && stateProbe.data.injected === false && stateProbe.data.state.status === 'idle'
  );
  check('未注入时仍未执行 executeScript', state.injected === false);

  const start = await dispatch(
    CLT.messages.createRequest('page.start', { tabId: 1, src: 'auto', tgt: 'zh-Hans' }),
    EXTENSION_SENDER
  );
  check('page.start 走通注入 + 转发', start.ok && start.data.state.status === 'mock');
  check('page.start 触发了 executeScript', state.injected === true);

  const badLang = await dispatch(
    CLT.messages.createRequest('page.start', { tabId: 1, src: 'auto', tgt: 'klingon' }),
    EXTENSION_SENDER
  );
  check('非法目标语言被拒绝', !badLang.ok && badLang.error.code === 'E_BAD_REQUEST');

  // 展示模式：合法值透传，非法值回落到设置默认，restart 标记同样透传
  state.forwarded.length = 0;
  await dispatch(
    CLT.messages.createRequest('page.start', { tabId: 1, src: 'en', tgt: 'zh-Hans', mode: 'immersive' }),
    EXTENSION_SENDER
  );
  check(
    'page.start 透传展示模式',
    state.forwarded[0] && state.forwarded[0].payload.mode === 'immersive',
    state.forwarded[0] && state.forwarded[0].payload
  );
  check(
    'page.start 默认 restart=false',
    state.forwarded[0] && state.forwarded[0].payload.restart === false
  );

  state.forwarded.length = 0;
  await dispatch(
    CLT.messages.createRequest('page.start', {
      tabId: 1,
      src: 'en',
      tgt: 'zh-Hans',
      mode: 'bogus',
      restart: true
    }),
    EXTENSION_SENDER
  );
  check(
    '非法 mode 回落到设置默认模式',
    state.forwarded[0] && state.forwarded[0].payload.mode === 'bilingual',
    state.forwarded[0] && state.forwarded[0].payload
  );
  check(
    'restart 标记透传给内容脚本',
    state.forwarded[0] && state.forwarded[0].payload.restart === true
  );

  const startFromCs = await dispatch(
    CLT.messages.createRequest('page.start', { tabId: 1, src: 'auto', tgt: 'zh-Hans' }),
    CONTENT_SENDER
  );
  check('内容脚本不能驱动页面任务', !startFromCs.ok && startFromCs.error.code === 'E_BAD_REQUEST');

  state.injected = false;
  state.injectFails = true;
  const restricted = await dispatch(
    CLT.messages.createRequest('page.start', { tabId: 2, src: 'auto', tgt: 'zh-Hans' }),
    EXTENSION_SENDER
  );
  check(
    '受限页面归一化为 E_RESTRICTED_PAGE',
    !restricted.ok && restricted.error.code === 'E_RESTRICTED_PAGE' && !!restricted.error.detail
  );

  // 无 indexedDB 的沙箱里，缓存层必须静默降级而不是让翻译流程失败
  const cacheGet = await dispatch(
    CLT.messages.createRequest('cache.get', { src: 'en', tgt: 'zh-Hans', texts: ['hello world'] }),
    EXTENSION_SENDER
  );
  check(
    'cache.get 在 IndexedDB 不可用时降级为空命中',
    cacheGet.ok && Object.keys(cacheGet.data.hits).length === 0,
    cacheGet.data
  );

  const cachePut = await dispatch(
    CLT.messages.createRequest('cache.put', {
      src: 'en',
      tgt: 'zh-Hans',
      entries: [{ text: 'hello world', translation: '你好世界' }]
    }),
    EXTENSION_SENDER
  );
  check('cache.put 失败也不抛错（stored=0）', cachePut.ok && cachePut.data.stored === 0, cachePut.data);

  const cacheStats = await dispatch(CLT.messages.createRequest('cache.stats'), EXTENSION_SENDER);
  check(
    'cache.stats 结构完整（entries/bytes/limits）',
    cacheStats.ok &&
      typeof cacheStats.data.entries === 'number' &&
      typeof cacheStats.data.bytes === 'number' &&
      cacheStats.data.maxEntries > 0,
    cacheStats.data
  );

  const cacheClear = await dispatch(CLT.messages.createRequest('cache.clear'), EXTENSION_SENDER);
  check('cache.clear 可用', cacheClear.ok && typeof cacheClear.data.cleared === 'number');

  const unknown = await dispatch(CLT.messages.createRequest('nope.type'), EXTENSION_SENDER);
  check('未知类型被拒绝', !unknown.ok && unknown.error.code === 'E_BAD_REQUEST');

  const forged = await dispatch(
    CLT.messages.createRequest('settings.get'),
    { id: 'someone-else' }
  );
  check('非本扩展来源被拒绝', !forged.ok && forged.error.code === 'E_BAD_REQUEST');

  const badEnvelope = await dispatch({ v: 99, id: 'a', type: 'settings.get' }, EXTENSION_SENDER);
  check('非法协议版本被拒绝', !badEnvelope.ok && badEnvelope.error.code === 'E_BAD_REQUEST');

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}`);
  }
  console.log(failed === 0 ? '\nALL_PASS' : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})();
