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
  onClicked: [],
  onUpdated: [],
  createdTabs: [],
  /** 自动提示用：可选站点权限是否已授予 */
  hostAccess: false,
  /** action.openPopup 调用次数 */
  popups: 0,
  /** 自动提示用：executeScript 注入函数返回的页面信息 */
  pageInfo: null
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
    onUpdated: { addListener: (fn) => state.onUpdated.push(fn) },
    create: (props, cb) => {
      state.createdTabs.push(props);
      if (cb) cb({ id: 42 });
    },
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
  permissions: {
    contains: async () => state.hostAccess === true,
    request: async () => state.hostAccess === true,
    remove: async () => {
      state.hostAccess = false;
      return true;
    }
  },
  action: {
    openPopup: async () => {
      state.popups += 1;
    }
  },
  scripting: {
    executeScript: async () => {
      if (state.injectFails) {
        throw new Error('Cannot access contents of the page. Extension manifest must request permission.');
      }
      state.injected = true;
      // 自动提示的注入函数返回对象；page.lang 的注入函数返回字符串
      if (state.pageInfo) return [{ result: state.pageInfo }];
      return [{ result: state.documentLang || '' }];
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
  Number,
  Map,
  Set,
  RegExp,
  Error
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

  const savedBeforeMigration = state.saved;
  state.saved = { version: 1, defaultMode: 'bilingual', targetLang: 'en' };
  const migrated = await dispatch(CLT.messages.createRequest('settings.get'), EXTENSION_SENDER);
  check(
    'v1 默认双语设置一次性迁移为沉浸式',
    migrated.ok &&
      migrated.data.defaultMode === 'immersive' &&
      migrated.data.version === 2 &&
      state.saved.defaultMode === 'immersive',
    migrated.data
  );
  state.saved = savedBeforeMigration;

  state.documentLang = 'id-ID';
  const pageLang = await dispatch(
    CLT.messages.createRequest('page.lang', { tabId: 1 }),
    EXTENSION_SENDER
  );
  check(
    'page.lang 读取 DOM lang 并判断支持',
    pageLang.ok &&
      pageLang.data.raw === 'id-ID' &&
      pageLang.data.code === 'id' &&
      pageLang.data.label === 'Bahasa Indonesia' &&
      pageLang.data.extensionSupported === true &&
      pageLang.data.apiSupported === true,
    pageLang.data
  );
  state.documentLang = '';
  state.injected = false;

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
    state.forwarded[0] && state.forwarded[0].payload.mode === 'immersive',
    state.forwarded[0] && state.forwarded[0].payload
  );
  check(
    'restart 标记透传给内容脚本',
    state.forwarded[0] && state.forwarded[0].payload.restart === true
  );

  // 限流设置：PAGE_START 与右键划词都要把最新设置带给内容脚本
  const savedBeforeRate = state.saved;
  state.saved = {
    ...CLT.DEFAULT_SETTINGS,
    rateLimitEnabled: false,
    rateLimitRefill: 16,
    rateLimitCapacity: 32
  };
  state.forwarded.length = 0;
  await dispatch(
    CLT.messages.createRequest('page.start', { tabId: 1, src: 'en', tgt: 'zh-Hans' }),
    EXTENSION_SENDER
  );
  const ratePayload = state.forwarded[0] && state.forwarded[0].payload;
  check(
    'page.start 透传限流设置',
    ratePayload &&
      ratePayload.rateLimitEnabled === false &&
      ratePayload.rateLimitRefill === 16 &&
      ratePayload.rateLimitCapacity === 32,
    ratePayload
  );
  state.forwarded.length = 0;
  await CLT.bg.handleMenuClick(
    { menuItemId: CLT.MENU_IDS.TRANSLATE_SELECTION, selectionText: 'hello world' },
    { id: 1 }
  );
  const selectionMsg = state.forwarded.find((item) => item.type === 'selection.translate');
  check(
    'selection.translate 携带限流设置',
    !!(
      selectionMsg &&
      selectionMsg.payload &&
      selectionMsg.payload.rateLimitEnabled === false &&
      selectionMsg.payload.rateLimitRefill === 16 &&
      selectionMsg.payload.rateLimitCapacity === 32
    ),
    selectionMsg && selectionMsg.payload
  );
  const setRateLimit = await dispatch(
    CLT.messages.createRequest('settings.set', {
      rateLimitEnabled: true,
      rateLimitRefill: 32,
      rateLimitCapacity: 64
    }),
    EXTENSION_SENDER
  );
  check(
    '限流设置可通过校验并持久化',
    setRateLimit.ok &&
      setRateLimit.data.settings.rateLimitEnabled === true &&
      setRateLimit.data.settings.rateLimitRefill === 32 &&
      setRateLimit.data.settings.rateLimitCapacity === 64 &&
      setRateLimit.data.rejected.length === 0,
    setRateLimit.data
  );
  const badRateLimit = await dispatch(
    CLT.messages.createRequest('settings.set', { rateLimitRefill: 7, rateLimitCapacity: 3 }),
    EXTENSION_SENDER
  );
  check(
    '非法限流档位被校验拒绝',
    badRateLimit.ok && badRateLimit.data.rejected.length === 2,
    badRateLimit.data
  );
  state.saved = savedBeforeRate;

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

  const downloadReq = CLT.messages.createRequest('ui.downloadModels', {
    models: [
      { kind: 'pair', source: 'en', target: 'zh-Hans' },
      { kind: 'detector' },
      { kind: 'pair', source: 'en', target: 'zh-Hans' }
    ]
  });
  const downloadRes = await dispatch(downloadReq, EXTENSION_SENDER);
  check('一键下载消息返回去重后的模型数', downloadRes.ok && downloadRes.data.count === 2, downloadRes);
  check(
    '一键下载打开带编码参数的 Options',
    state.createdTabs.length === 1 &&
      state.createdTabs[0].url ===
        `${EXT}src/ui/options/options.html?download=${encodeURIComponent('en>zh-Hans,d')}`,
    state.createdTabs
  );

  /* ---------- 自动提示：页面语言 ≠ 目标语言时打开面板 ---------- */

  const setAutoPrompt = await dispatch(
    CLT.messages.createRequest('settings.set', { autoPrompt: true }),
    EXTENSION_SENDER
  );
  check(
    'autoPrompt 可通过设置校验并持久化',
    setAutoPrompt.ok && setAutoPrompt.data.settings.autoPrompt === true,
    setAutoPrompt.data
  );
  const badAutoPrompt = await dispatch(
    CLT.messages.createRequest('settings.set', { autoPrompt: 'yes' }),
    EXTENSION_SENDER
  );
  check(
    'autoPrompt 非布尔值被拒绝',
    badAutoPrompt.ok && badAutoPrompt.data.rejected.some((item) => item.key === 'autoPrompt'),
    badAutoPrompt.data
  );

  check('SW 注册了 tabs.onUpdated（自动提示）', state.onUpdated.length === 1);
  state.injectFails = false;
  state.popups = 0;
  state.hostAccess = true;
  state.saved = { ...CLT.DEFAULT_SETTINGS, targetLang: 'zh-Hans', autoPrompt: true };

  state.pageInfo = { lang: 'en-US', translated: false, sample: '' };
  const autoOpened = await CLT.bg.maybePromptForTab(7, 'https://example.com/docs');
  check('语言不同 → 打开 Popup', autoOpened.prompted === true && state.popups === 1, {
    autoOpened,
    popups: state.popups
  });

  state.pageInfo = { lang: 'zh-CN', translated: false, sample: '' };
  const sameLang = await CLT.bg.maybePromptForTab(7, 'https://example.com/zh');
  check('已是目标语言 → 不打开', sameLang.prompted === false && state.popups === 1, sameLang);

  state.pageInfo = { lang: 'en', translated: true, sample: '' };
  const alreadyTranslated = await CLT.bg.maybePromptForTab(7, 'https://example.com/done');
  check(
    '已翻译页面 → 不打开',
    alreadyTranslated.prompted === false && alreadyTranslated.reason === 'target-language',
    alreadyTranslated
  );

  state.hostAccess = false;
  state.pageInfo = { lang: 'en', translated: false, sample: '' };
  const noPermission = await CLT.bg.maybePromptForTab(7, 'https://example.com/no-perm');
  check(
    '未授权站点权限 → 不注入也不打开',
    noPermission.prompted === false && noPermission.reason === 'no-permission' && state.popups === 1,
    noPermission
  );

  state.hostAccess = true;
  state.saved = { ...CLT.DEFAULT_SETTINGS, targetLang: 'zh-Hans', autoPrompt: false };
  const disabled = await CLT.bg.maybePromptForTab(7, 'https://example.com/off');
  check('设置关闭 → 不打开', disabled.prompted === false && disabled.reason === 'disabled', disabled);

  state.saved = { ...CLT.DEFAULT_SETTINGS, targetLang: 'zh-Hans', autoPrompt: true };
  const badUrl = await CLT.bg.maybePromptForTab(7, 'chrome://settings');
  check('非网页 URL → 不打开', badUrl.prompted === false && badUrl.reason === 'url', badUrl);

  state.pageInfo = { lang: '', translated: false, sample: 'Dear support team, I cannot log in.' };
  const sampledLatin = await CLT.bg.maybePromptForTab(7, 'https://example.com/no-lang');
  check(
    '无 lang 的英文页面（目标中文）→ 打开',
    sampledLatin.prompted === true && state.popups === 2,
    { sampledLatin, popups: state.popups }
  );

  state.pageInfo = { lang: '', translated: false, sample: '这是一段中文正文，用来验证不会重复提示。' };
  const sampledZh = await CLT.bg.maybePromptForTab(7, 'https://example.com/zh-no-lang');
  check('无 lang 的中文页面 → 不打开', sampledZh.prompted === false, sampledZh);

  state.pageInfo = { lang: 'fr', translated: false, sample: '' };
  const beforeEvents = state.popups;
  CLT.bg.handleTabUpdated(8, { status: 'complete' }, { active: false, url: 'https://example.com/bg' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  check('后台标签页完成加载时不弹', state.popups === beforeEvents, state.popups);

  CLT.bg.handleTabUpdated(
    9,
    { status: 'complete', url: 'https://example.com/a' },
    { active: true, url: 'https://example.com/a' }
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  CLT.bg.handleTabUpdated(
    9,
    { status: 'complete', url: 'https://example.com/a' },
    { active: true, url: 'https://example.com/a' }
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  check('同一次导航只弹一次（去重）', state.popups === beforeEvents + 1, state.popups);

  state.hostAccess = false;
  state.pageInfo = null;
  state.saved = { ...CLT.DEFAULT_SETTINGS, targetLang: 'en' };

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}`);
  }
  console.log(failed === 0 ? '\nALL_PASS' : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})();
