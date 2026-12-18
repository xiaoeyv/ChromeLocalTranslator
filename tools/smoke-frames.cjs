/**
 * 多帧注入 / 按帧路由 / 聚合冒烟测试（node tools/smoke-frames.cjs）
 * 用最小 chrome API 桩验证：默认单帧兼容、逐帧降级、状态聚合、配额分摊与信封 frameId。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const EXT = 'chrome-extension://testid/';

const state = {
  settings: { targetLang: 'zh-Hans', translateIframes: false },
  frames: [0, 1, 2],
  failFrames: new Set([2]),
  injected: new Set(),
  protected: new Set(),
  sent: [],
  executeCalls: [],
  onMessage: []
};

function envelope(id, data) {
  return { v: 1, id, ok: true, data };
}

const chrome = {
  runtime: {
    id: 'testid',
    getURL: (p) => EXT + (p || ''),
    getManifest: () => ({ version: '1.0.0' }),
    onMessage: { addListener: (fn) => state.onMessage.push(fn) },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} }
  },
  contextMenus: {
    removeAll: (cb) => cb && cb(),
    create: (_opts, cb) => cb && cb(),
    onClicked: { addListener: () => {} }
  },
  storage: {
    local: {
      get: async () => ({ settings: state.settings }),
      set: async (obj) => {
        state.settings = obj.settings;
      }
    }
  },
  tabs: {
    sendMessage: async (_tabId, msg, options) => {
      const frameId = options && Number.isInteger(options.frameId) ? options.frameId : 0;
      if (msg.type === 'cs.ping') {
        if (!state.injected.has(frameId)) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return envelope(msg.id, { alive: true, frameId });
      }
      state.sent.push({ frameId, type: msg.type, payload: msg.payload });
      switch (msg.type) {
        case 'page.start':
          return envelope(msg.id, {
            state: {
              status: 'running',
              mode: msg.payload.mode,
              budget: msg.payload.maxUnits,
              missingModels:
                frameId === 0
                  ? [{ kind: 'pair', source: 'en', target: 'zh-Hans' }]
                  : [
                      { kind: 'pair', source: 'en', target: 'zh-Hans' },
                      { kind: 'detector' }
                    ]
            },
            frameId
          });
        case 'page.state':
          return envelope(msg.id, { state: { status: 'running' }, frameId });
        case 'page.restore':
          return envelope(msg.id, { restored: frameId + 1, state: { status: 'idle' }, frameId });
        case 'protect.set':
          if (msg.payload.enabled) state.protected.add(frameId);
          else state.protected.delete(frameId);
          return envelope(msg.id, { enabled: msg.payload.enabled, frameId });
        case 'protect.state':
          return envelope(msg.id, { enabled: state.protected.has(frameId), frameId });
        default:
          return envelope(msg.id, {}, frameId);
      }
    }
  },
  scripting: {
    executeScript: async (options) => {
      state.executeCalls.push(options);
      // 与真实 Chrome 一致：顶层出现 allFrames 直接报错，帧范围只能写在 target 里
      if (Object.prototype.hasOwnProperty.call(options, 'allFrames')) {
        throw new Error("Unexpected property: 'allFrames'");
      }
      if (options.target && options.target.allFrames === true && typeof options.func === 'function') {
        return state.frames.map((frameId) => ({
          frameId,
          result: { href: `https://example.com/${frameId}`, top: frameId === 0 }
        }));
      }
      const frameId =
        options.target && options.target.frameIds ? options.target.frameIds[0] : 0;
      if (state.failFrames.has(frameId)) {
        throw new Error('Cannot access contents of frame');
      }
      state.injected.add(frameId);
      return [{ frameId }];
    }
  }
};

const sandbox = { chrome, console, setTimeout, clearTimeout, TextEncoder };
sandbox.globalThis = sandbox;
sandbox.importScripts = (...files) => {
  for (const file of files) {
    const relative = file.startsWith(EXT) ? file.slice(EXT.length) : path.posix.join('src/background', file);
    vm.runInContext(fs.readFileSync(path.resolve(ROOT, relative), 'utf8'), sandbox, {
      filename: relative
    });
  }
};
vm.createContext(sandbox);
vm.runInContext(
  fs.readFileSync(path.join(ROOT, 'src/background/service-worker.js'), 'utf8'),
  sandbox,
  { filename: 'service-worker.js' }
);

const CLT = sandbox.CLT;
const SENDER = { id: 'testid', url: EXT + 'src/ui/popup/popup.html' };

function dispatch(request) {
  return new Promise((resolve) => {
    state.onMessage[0](request, SENDER, resolve);
  });
}

const results = [];
function check(name, cond, actual) {
  results.push({ name, ok: !!cond, actual });
}

(async () => {
  check(
    'frameId 只在子帧写入信封',
    CLT.messages.createRequest('page.start', {}, 3).frameId === 3 &&
      CLT.messages.createRequest('page.start', {}, 0).frameId === undefined,
    null
  );

  // 默认关闭：完全保持旧的单帧行为
  state.injected = new Set([0]);
  state.sent = [];
  state.executeCalls = [];
  let res = await dispatch(CLT.messages.createRequest('page.start', { tabId: 1, src: 'en', tgt: 'zh-Hans' }));
  check('默认关闭时 page.start 成功', res.ok && res.data.state.status === 'running', res);
  check('默认关闭时只发往 frame 0', state.sent.length === 1 && state.sent[0].frameId === 0, state.sent);
  check(
    '默认关闭时不枚举帧列表',
    !state.executeCalls.some((call) => call.target && call.target.allFrames === true),
    state.executeCalls
  );
  check('默认关闭时不返回 frames 聚合字段', res.data.frames === undefined, res.data);
  check(
    '单帧使用默认页面预算',
    state.sent[0].payload.maxUnits === 1200 && state.sent[0].payload.maxChars === 120000 &&
      state.sent[0].payload.maxDynamicUnits === 1200,
    state.sent[0].payload
  );

  // 开启多帧：枚举、逐帧降级、聚合
  state.settings = {
    targetLang: 'zh-Hans',
    translateIframes: true,
    defaultMode: 'immersive'
  };
  state.injected = new Set();
  state.sent = [];
  state.executeCalls = [];
  res = await dispatch(CLT.messages.createRequest('page.start', { tabId: 1, src: 'en', tgt: 'zh-Hans' }));
  check('多帧 page.start 成功', res.ok, res);
  check('枚举了全部帧', state.executeCalls.some((call) => call.target && call.target.allFrames === true), state.executeCalls);
  check('只向可达帧分发', state.sent.map((item) => item.frameId).join(',') === '0,1', state.sent);
  check(
    '聚合结果记录被跳过的帧',
    Array.isArray(res.data.frames) &&
      res.data.frames.length === 3 &&
      res.data.frames.find((item) => item.frameId === 2).skipped === true,
    res.data.frames
  );
  check('顶层状态仍在主 data.state', res.data.state && res.data.state.status === 'running', res.data.state);
  check(
    '跨帧缺失模型合并去重',
    res.data.state.missingModels.length === 2 &&
      res.data.state.missingModels.some((m) => m.kind === 'detector'),
    res.data.state.missingModels
  );
  check(
    '预算按可达帧数等分',
    state.sent.every((item) => item.payload.maxUnits === 600 && item.payload.maxChars === 60000),
    state.sent
  );

  const budgetUpdate = await dispatch(CLT.messages.createRequest('settings.set', { pageBudgetUnits: 4800 }));
  check('页面预算可保存', budgetUpdate.ok && budgetUpdate.data.settings.pageBudgetUnits === 4800 &&
    budgetUpdate.data.rejected.length === 0, budgetUpdate);
  state.sent = [];
  await dispatch(CLT.messages.createRequest('page.start', { tabId: 1, src: 'en', tgt: 'zh-Hans' }));
  check(
    '自定义预算同时应用于段落、字符和动态内容并按帧分配',
    state.sent.length === 2 && state.sent.every((item) => item.payload.maxUnits === 2400 &&
      item.payload.maxChars === 240000 && item.payload.maxDynamicUnits === 2400), state.sent
  );
  const invalidBudget = await dispatch(CLT.messages.createRequest('settings.set', { pageBudgetUnits: -1 }));
  check('非法页面预算被拒绝并保留原值', invalidBudget.ok &&
    invalidBudget.data.rejected.some((item) => item.key === 'pageBudgetUnits') &&
    invalidBudget.data.settings.pageBudgetUnits === 4800, invalidBudget);

  // 保护模式聚合
  state.sent = [];
  res = await dispatch(CLT.messages.createRequest('protect.set', { tabId: 1, enabled: true }));
  check(
    'protect.set 跨帧开启并返回 partial',
    res.ok && res.data.enabled === true && res.data.partial === true,
    res.data
  );
  check('protect.set 只发往可达帧', state.sent.map((item) => item.frameId).join(',') === '0,1', state.sent);

  state.sent = [];
  res = await dispatch(CLT.messages.createRequest('protect.state', { tabId: 1 }));
  check(
    'protect.state 聚合所有可达帧',
    res.ok && res.data.enabled === true && res.data.partial === true,
    res.data
  );

  // 恢复原文：跨帧累加
  state.sent = [];
  res = await dispatch(CLT.messages.createRequest('page.restore', { tabId: 1 }));
  check('page.restore 成功', res.ok, res);
  check('恢复计数跨帧累加（frame0=1, frame1=2）', res.data.restored === 3, res.data);
  check('恢复仍只发往可达帧', state.sent.map((item) => item.frameId).join(',') === '0,1', state.sent);

  // 没有可达帧：只读命令返回未锁定的空快照，不伪造注入
  state.injected = new Set();
  res = await dispatch(CLT.messages.createRequest('protect.state', { tabId: 1 }));
  check(
    '无注入帧时 protect.state 返回 enabled=false',
    res.ok && res.data.enabled === false && res.data.injected === false,
    res.data
  );

  // 非法 frameId 被信封校验拒绝
  const bad = CLT.messages.createRequest('page.state', { tabId: 1 });
  bad.frameId = -1;
  res = await dispatch(bad);
  check('非法 frameId 被拒绝', !res.ok && res.error.code === 'E_BAD_REQUEST', res);

  let failed = 0;
  for (const item of results) {
    console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}`);
    if (!item.ok) {
      failed += 1;
      if (item.actual !== undefined) console.log('      实际：', JSON.stringify(item.actual));
    }
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} 项失败`);
  process.exitCode = failed === 0 ? 0 : 1;
})();
