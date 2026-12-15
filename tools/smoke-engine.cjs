/**
 * 引擎层冒烟测试（用假的 Translator / LanguageDetector 在 Node 里跑）
 * 运行：node tools/smoke-engine.cjs
 *
 * 覆盖：语言规范化、availability、下载进度、并发去重、串行化、
 *      NotAllowedError / 下载失败 / 超时 / 取消 / 配额 / 销毁、检测与源语言推断。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const state = {
  availability: 'available',
  createCalls: 0,
  createError: null,
  hangCreate: false,
  /** 创建是否尊重 options.signal：模拟真实 API 对共享实例创建传入 signal 时的行为 */
  createHonorsSignal: false,
  translateError: null,
  translateDelay: 4,
  concurrent: 0,
  maxConcurrent: 0,
  translateCalls: 0,
  starts: [],
  destroyed: 0,
  detectorStatus: 'available',
  detectorDestroyed: false,
  detectImpl: (text) => [
    { detectedLanguage: 'zh', confidence: 0.97 },
    { detectedLanguage: 'en', confidence: 0.015 }
  ]
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTranslatorInstance() {
  return {
    async translate(text, options) {
      state.translateCalls += 1;
      state.starts.push({ text, at: Date.now(), signal: options && options.signal });
      state.concurrent += 1;
      state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent);
      try {
        if (options && options.signal && options.signal.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        await sleep(state.translateDelay);
        if (state.translateError) throw state.translateError;
        return `译文:${text}`;
      } finally {
        state.concurrent -= 1;
      }
    },
    destroy() {
      state.destroyed += 1;
    }
  };
}

const sandbox = {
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
  AbortController,
  Error,
  DOMException
};

sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
sandbox.isSecureContext = true;

sandbox.Translator = {
  async availability() {
    return state.availability;
  },
  create(options) {
    state.createCalls += 1;
    return new Promise((resolve, reject) => {
      if (state.hangCreate) return; // 模拟 create 永远不 settle
      if (state.createHonorsSignal && options && options.signal && options.signal.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      if (state.createError) {
        reject(state.createError);
        return;
      }
      if (typeof options.monitor === 'function') {
        const listeners = [];
        options.monitor({
          addEventListener(type, handler) {
            if (type === 'downloadprogress') listeners.push(handler);
          }
        });
        for (const loaded of [0.05, 0.4, 0.85, 1]) {
          for (const handler of listeners) handler({ loaded });
        }
      }
      resolve(makeTranslatorInstance());
    });
  }
};

sandbox.LanguageDetector = {
  async availability() {
    return state.detectorStatus;
  },
  create(options) {
    if (state.createHonorsSignal && options && options.signal && options.signal.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    if (state.detectorCreateDeferred) {
      return new Promise((resolve, reject) => {
        state.detectorCreateResolve = () => {
          if (state.createHonorsSignal && options && options.signal && options.signal.aborted) {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
            return;
          }
          resolve({
            async detect(text, options) {
              if (options && options.signal && options.signal.aborted) {
                const err = new Error('aborted');
                err.name = 'AbortError';
                throw err;
              }
              return state.detectImpl(text);
            },
            destroy() {
              state.detectorDestroyed = true;
            }
          });
        };
      });
    }
    return Promise.resolve({
      async detect(text, options) {
        if (options && options.signal && options.signal.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        return state.detectImpl(text);
      },
      destroy() {
        state.detectorDestroyed = true;
      }
    });
  }
};

vm.createContext(sandbox);

const FILES = [
  'src/shared/constants.js',
  'src/content/engine/lang.js',
  'src/content/engine/api.js',
  'src/content/engine/errors.js',
  'src/content/engine/queue.js',
  'src/content/engine/scheduler.js',
  'src/content/engine/detector.js',
  'src/content/engine/engine.js'
];

for (const file of FILES) {
  const target = path.join(ROOT, file);
  vm.runInContext(fs.readFileSync(target, 'utf8'), sandbox, { filename: file });
}

const CLT = sandbox.CLT;
const results = [];

function check(name, cond, extra) {
  results.push({ name, pass: !!cond, extra });
}

function namedError(name, message) {
  const err = new Error(message || name);
  err.name = name;
  return err;
}

(async () => {
  /* ---------- 1. 语言规范化 ---------- */
  const lang = CLT.lang;
  check('zh-Hans → zh', lang.toApiCode('zh-Hans') === 'zh');
  check('zh-CN → zh', lang.toApiCode('zh-CN') === 'zh');
  check('zh-TW → zh-Hant', lang.toApiCode('zh-TW') === 'zh-Hant');
  check('en-US → en', lang.toApiCode('en-US') === 'en');
  check('fr_CA → fr（下划线容错）', lang.toApiCode('fr_CA') === 'fr');
  check('auto → null', lang.toApiCode('auto') === null);
  check('不支持的语言 → null', lang.toApiCode('xx-YY') === null);
  check('eng → null（不做 ISO639-2 猜测）', lang.toApiCode('eng') === null);
  check('toUiCode(zh) → zh-Hans', lang.toUiCode('zh') === 'zh-Hans');
  check('pairKey 稳定', lang.pairKey('zh-Hans', 'en-US') === 'zh>en');
  check('同语言判定', lang.isSameLanguage('zh-Hans', 'zh-Hant') === false && lang.isSameLanguage('zh-CN', 'zh-Hans') === true);
  check('CLT.LANGUAGES 包含印尼语 id', CLT.LANGUAGES.some((item) => item.code === 'id' && item.api === 'id'));
  check('toApiCode(id) → id', lang.toApiCode('id') === 'id');
  check('label(id) → Bahasa Indonesia', lang.label('id') === 'Bahasa Indonesia');

  /* ---------- 2. availability ---------- */
  const engine = CLT.engine;

  let res = await engine.availability({ source: 'en', target: 'zh-Hans' });
  check('availability=available', res.ok && res.data.status === 'available' && res.data.ready === true);

  state.availability = 'downloadable';
  res = await engine.availability({ source: 'en', target: 'zh-Hans' });
  check('availability=downloadable（ready=false）', res.ok && res.data.status === 'downloadable' && res.data.ready === false);
  state.availability = 'available';

  res = await engine.availability({ source: 'zh-Hans', target: 'zh' });
  check('同语言对直接返回 identity', res.ok && res.data.identity === true);

  res = await engine.availability({ source: 'en', target: 'klingon' });
  check('不支持的目标语言 → PAIR_UNAVAILABLE', !res.ok && res.error.code === 'E_PAIR_UNAVAILABLE');

  /* ---------- 3. prepare：进度与单次 create ---------- */
  const progress = [];
  res = await engine.prepare({ source: 'en', target: 'ja' }, { onProgress: (evt) => progress.push(evt) });
  check('prepare 成功', res.ok && res.data.status === 'available');
  check('prepare 发出 checking/availability/downloading/ready', 
    ['checking', 'availability', 'downloading', 'ready'].every((phase) => progress.some((e) => e.phase === phase)));
  const loaded = progress.filter((e) => e.phase === 'downloading').map((e) => e.loaded);
  check('进度单调不减且落在 [0,1]', loaded.every((v, i) => v >= 0 && v <= 1 && (i === 0 || v >= loaded[i - 1])));
  check('prepare 只调用一次 create', state.createCalls === 1);

  /* ---------- 3.5 prime：点击回调里同步进入 create ---------- */
  state.createCalls = 0;
  let primeSyncCalls = -1;
  const primeInClick = () => {
    const before = state.createCalls;
    const promise = engine.prime({ source: 'en', target: 'fr' });
    // 必须在同一个同步任务里已经调用 create，否则用户激活已经耗尽
    primeSyncCalls = state.createCalls - before;
    return promise;
  };
  const primePromise = primeInClick();
  check('prime 在点击回调内同步触发 create', primeSyncCalls === 1, primeSyncCalls);
  const primeRes = await primePromise;
  check('prime 返回可用结果', primeRes.ok && primeRes.data.status === 'available', primeRes);

  /* ---------- 4. 并发去重 + 串行 ---------- */
  state.createCalls = 0;
  state.translateCalls = 0;
  state.maxConcurrent = 0;
  state.translateDelay = 8;

  const concurrentCalls = await Promise.all([
    engine.translate('one', { source: 'fr', target: 'zh-Hans' }),
    engine.translate('two', { source: 'fr', target: 'zh-Hans' }),
    engine.translate('three', { source: 'fr', target: 'zh-Hans' })
  ]);
  check('3 个并发翻译全部成功', concurrentCalls.every((r) => r.ok));
  check('同一语言对只创建一次实例', state.createCalls === 1);
  check('3 次 translate 都执行了', state.translateCalls === 3);
  check('并发度恒为 1（串行）', state.maxConcurrent === 1);
  check('译文正确回传', concurrentCalls[0].data.text === '译文:one');

  /* ---------- 5. 错误归一化 ---------- */
  state.createError = namedError('NotAllowedError', 'requires user activation');
  res = await engine.translate('hello', { source: 'de', target: 'zh-Hans' });
  check('NotAllowedError → E_NEED_USER_GESTURE', !res.ok && res.error.code === 'E_NEED_USER_GESTURE');
  check('NEED_USER_GESTURE 可重试', res.error.retryable === true);
  check(
    '未下载提示带语言对（%s 已填）',
    res.error.message === '语言模型 Deutsch → 简体中文 尚未下载，请在设置页「语言模型」中下载对应语言对',
    res.error.message
  );
  check('提示里不残留字面 %s', !res.error.message.includes('%s'), res.error.message);
  state.createError = null;

  state.createError = namedError('NotSupportedError', 'pair not supported');
  state.availability = 'unavailable';
  res = await engine.translate('hello', { source: 'vi', target: 'zh-Hans' });
  check(
    'NotSupportedError + availability=unavailable → E_PAIR_UNAVAILABLE（设备层面）',
    !res.ok && res.error.code === 'E_PAIR_UNAVAILABLE'
  );
  state.availability = 'available';
  state.createError = namedError('NotSupportedError', 'translator disabled');
  res = await engine.translate('hello', { source: 'th', target: 'zh-Hans' });
  check(
    'NotSupportedError + availability=available → E_UNSUPPORTED（浏览器层面）',
    !res.ok && res.error.code === 'E_UNSUPPORTED'
  );
  state.createError = null;

  state.createError = new Error('network down');
  res = await engine.translate('hello', { source: 'it', target: 'zh-Hans' });
  check('创建期普通异常 → E_DOWNLOAD_FAILED', !res.ok && res.error.code === 'E_DOWNLOAD_FAILED');
  state.createError = null;

  state.translateError = new Error('inference failed');
  res = await engine.translate('hello', { source: 'ru', target: 'zh-Hans' });
  check('翻译期异常 → E_TRANSLATE_FAILED', !res.ok && res.error.code === 'E_TRANSLATE_FAILED');
  state.translateError = null;

  res = await engine.translate('   ', { source: 'en', target: 'zh-Hans' });
  check('空文本 → E_BAD_REQUEST', !res.ok && res.error.code === 'E_BAD_REQUEST');

  res = await engine.translate('x'.repeat(CLT.LIMITS.MAX_TEXT_CHARS + 1), { source: 'en', target: 'zh-Hans' });
  check('超长文本 → E_QUOTA_EXCEEDED', !res.ok && res.error.code === 'E_QUOTA_EXCEEDED');

  res = await engine.translate('hi', { source: 'en', target: 'en-US' });
  check('同语言直接返回原文（不调用模型）', res.ok && res.data.identity === true);

  state.hangCreate = true;
  res = await engine.translate('hang', { source: 'ko', target: 'zh-Hans' }, { createTimeoutMs: 60 });
  check('创建实例卡住时按超时返回（浮层不会永远转圈）', !res.ok && res.error.code === 'E_TIMEOUT', res.error);
  check('超时后清空实例池占位，允许下次重建', !engine.stats().pairs.includes('ko>zh'), engine.stats().pairs);
  state.hangCreate = false;

  res = await engine.translate('hi', { src: 'en', tgt: 'zh-Hans' });
  check('兼容 {src,tgt} 别名（回归）', res.ok && res.data.text === '译文:hi');

  res = await engine.translate('hi', { source: 'en' });
  check('缺少目标语言 → 内参错误而非误导性文案', !res.ok && res.error.code === 'E_BAD_REQUEST', res.error);

  /* ---------- 6. 超时与取消 ---------- */
  const t0 = Date.now();
  state.translateDelay = 120;
  const slow = await engine.translate('slow', { source: 'es', target: 'zh-Hans' }, { timeoutMs: 25 });
  const slowElapsed = Date.now() - t0;
  check('慢任务按超时返回 E_TIMEOUT', !slow.ok && slow.error.code === 'E_TIMEOUT');
  check('超时及时返回（<100ms）', slowElapsed < 100);

  const startedAt = Date.now();
  const next = await engine.translate('next', { source: 'es', target: 'zh-Hans' }, { timeoutMs: 2000 });
  const nextWaited = Date.now() - startedAt;
  check('超时后下一个任务仍成功', next.ok);
  check('下一任务等到前一个真正结束（串行未被破坏）', nextWaited >= 100);

  state.translateDelay = 4;
  const controller = new AbortController();
  controller.abort();
  const aborted = await engine.translate('bye', { source: 'es', target: 'zh-Hans' }, { signal: controller.signal });
  check('已取消的 signal → E_CANCELLED', !aborted.ok && aborted.error.code === 'E_CANCELLED');

  /*
   * 划词竞态回归：新请求取代旧请求时会 abort 旧 controller。
   * 旧 controller 的 signal 绝不能进入共享的实例创建 Promise，
   * 否则后一个请求复用它时会莫名拿到 E_CANCELLED（卡片显示「操作已取消」）。
   */
  state.createHonorsSignal = true;
  let createResolve = null;
  const savedCreate = sandbox.Translator.create;
  sandbox.Translator.create = function delayedCreate(options) {
    return new Promise((resolve, reject) => {
      // 真实 API 在 create() 结算时才检查 signal；必须在这里检查才能覆盖竞态
      createResolve = () => {
        if (state.createHonorsSignal && options && options.signal && options.signal.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        resolve(makeTranslatorInstance());
      };
    });
  };

  const firstCtrl = new AbortController();
  const first = engine.translate('old', { source: 'nl', target: 'zh-Hans' }, { signal: firstCtrl.signal });
  await sleep(2);
  firstCtrl.abort(); // 新划词取代旧划词
  const secondCtrl = new AbortController();
  const second = engine.translate('new', { source: 'nl', target: 'zh-Hans' }, { signal: secondCtrl.signal });
  await sleep(2);
  createResolve();
  const [oldRes, newRes] = await Promise.all([first, second]);
  check('被取代的旧划词请求仍被取消', !oldRes.ok && oldRes.error.code === 'E_CANCELLED', oldRes);
  check('新划词请求不被旧请求的取消污染（不显示「操作已取消」）', newRes.ok, newRes.error);
  sandbox.Translator.create = savedCreate;
  state.createHonorsSignal = false;

  /* ---------- 7. 销毁 ---------- */
  const before = state.destroyed;
  res = await engine.dispose({ source: 'en', target: 'ja' });
  check('dispose 释放实例', res.ok && res.data.released === 1 && state.destroyed === before + 1);
  check('dispose 后池内不再包含该语言对', !engine.stats().pairs.includes('en>ja'));

  res = await engine.dispose();
  check('dispose 全部清空', res.ok && engine.stats().poolSize === 0);

  /* ---------- 8. 检测器 ---------- */
  const detector = CLT.detector;

  // prime 必须在点击回调里同步调用 create，否则 transient activation 已经耗尽
  const savedDetectorCreate = sandbox.LanguageDetector.create;
  let detectorCreateSync = -1;
  sandbox.LanguageDetector.create = function wrappedCreate() {
    detectorCreateSync += 1;
    return savedDetectorCreate.apply(this, arguments);
  };
  detectorCreateSync = 0;
  const detectorPrimePromise = detector.prime();
  check('detector.prime 同步触发 create', detectorCreateSync === 1, detectorCreateSync);
  const detectorPrimeRes = await detectorPrimePromise;
  check('detector.prime 返回可用', detectorPrimeRes.ok && detectorPrimeRes.data.status === 'available', detectorPrimeRes);
  sandbox.LanguageDetector.create = savedDetectorCreate;

  check(
    '无语言标签时兜底文案不带字面 %s',
    CLT.formatErrorMessage('E_NEED_USER_GESTURE') ===
      '语言模型尚未下载，请在设置页「语言模型」中下载对应语言对',
    CLT.formatErrorMessage('E_NEED_USER_GESTURE')
  );
  check(
    '其它错误码文案不受影响',
    CLT.formatErrorMessage('E_TIMEOUT') === CLT.ERROR_MESSAGES.E_TIMEOUT
  );

  let detected = await detector.detect('这是一段中文文本，用于测试。');
  check('检测 zh 并映射到 zh-Hans', detected.ok && detected.data.lang === 'zh-Hans' && detected.data.reliable === true);

  state.detectImpl = () => [{ detectedLanguage: 'en', confidence: 0.21 }];
  detected = await detector.detect('Hmm ok');
  check('低置信度 → und 且 reliable=false', detected.ok && detected.data.lang === 'und' && detected.data.reliable === false);

  let source = await detector.resolveSource('Hmm ok');
  check('低置信度 ASCII → 兜底 en', source.ok && source.data.lang === 'en' && source.data.strategy === 'ascii-fallback');

  source = await detector.resolveSource('这是一段中文');
  check(
    '低置信度但文字可判 → 按文字判 zh，而不是报错',
    source.ok && source.data.lang === 'zh-Hans' && source.data.strategy === 'script',
    source.data || source.error
  );

  source = await detector.resolveSource('これはテストです');
  check('假名 → ja', source.ok && source.data.lang === 'ja' && source.data.strategy === 'script');

  source = await detector.resolveSource('Привет мир');
  check(
    '西里尔文短句判不出（ru/uk 无法区分）→ 仍然报错',
    !source.ok && source.error.code === 'E_PAIR_UNAVAILABLE',
    source.error
  );
  check('报错带可识别的原因，便于 UI 给「手动指定源语言」按钮', source.error.detail.reason === 'unreliable-source');

  source = await detector.resolveSource('café');
  check('极短拉丁文本 → 报错（不瞎猜）', !source.ok && source.error.code === 'E_PAIR_UNAVAILABLE');

  state.detectImpl = () => [{ detectedLanguage: 'de', confidence: 0.32 }];
  source = await detector.resolveSource('Größe und Länge der Datei im Verzeichnis');
  check(
    '低置信度但文本够长 → 采信模型首选',
    source.ok && source.data.lang === 'de' && source.data.strategy === 'detected-weak',
    source.data || source.error
  );

  source = await detector.resolveSource('这是中文', { target: 'zh-Hans' });
  check(
    '文本已是目标语言 → 直接返回目标语言且不调检测',
    source.ok && source.data.lang === 'zh-Hans' && source.data.sameLanguage === true && source.data.strategy === 'target',
    source.data || source.error
  );

  state.detectImpl = () => [{ detectedLanguage: 'ja', confidence: 0.93 }];
  source = await detector.resolveSource('日本語のページです', { target: 'zh-Hans' });
  check(
    '假名文本对中文目标不再判为同语言',
    source.ok && source.data.lang === 'ja' && source.data.sameLanguage !== true,
    source.data || source.error
  );

  state.detectImpl = () => [{ detectedLanguage: 'zh', confidence: 0.93 }];
  source = await detector.resolveSource('中文内容', { target: 'ja' });
  check(
    '中文文本对日文目标不再判为同语言',
    source.ok && source.data.lang === 'zh-Hans' && source.data.sameLanguage !== true,
    source.data || source.error
  );

  state.detectImpl = () => [{ detectedLanguage: 'zh', confidence: 0.93 }];
  source = await detector.resolveSource('这是一段中文');
  check('高置信度走检测结果', source.ok && source.data.lang === 'zh-Hans' && source.data.strategy === 'detected');

  // 划词检测竞态：共享的检测器创建 Promise 不能被前一次请求的 signal 取消
  await detector.dispose(); // 清掉上面测试留下的实例，重新走创建路径
  state.createHonorsSignal = true;
  state.detectorCreateDeferred = true;
  const detFirstCtrl = new AbortController();
  const detFirst = detector.detect('old text', { signal: detFirstCtrl.signal });
  await sleep(2);
  detFirstCtrl.abort();
  const detSecondCtrl = new AbortController();
  const detSecond = detector.detect('new text', { signal: detSecondCtrl.signal });
  await sleep(2);
  state.detectorCreateResolve();
  const [detOldRes, detNewRes] = await Promise.all([detFirst, detSecond]);
  check('被取代的旧检测请求仍被取消', !detOldRes.ok && detOldRes.error.code === 'E_CANCELLED', detOldRes);
  check(
    '新划词检测不被旧请求取消污染',
    detNewRes.ok && detNewRes.data.reliable === true,
    detNewRes.error || detNewRes.data
  );
  state.detectorCreateDeferred = false;
  state.createHonorsSignal = false;

  state.detectorDestroyed = false;
  await detector.dispose();
  check('检测器 dispose 调用 destroy', state.detectorDestroyed === true);

  /* ---------- 8.5 页面批次队列（并发 / 失败隔离 / 超时） ---------- */
  const LimitedQueue = CLT.queues.LimitedQueue;
  let running = 0;
  let maxRunning = 0;
  const limited = new LimitedQueue({ name: 'test-batch', concurrency: 3, defaultTimeoutMs: 1000 });
  const limitedJobs = [];
  for (let i = 0; i < 6; i += 1) {
    limitedJobs.push(
      limited.run(async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await sleep(8);
        running -= 1;
        return i;
      })
    );
  }
  const limitedValues = await Promise.all(limitedJobs);
  check('LimitedQueue 并发不超过上限 3', maxRunning <= 3 && maxRunning > 1, maxRunning);
  check('LimitedQueue 全部任务完成', limitedValues.length === 6 && limitedValues[5] === 5);

  const isolated = new LimitedQueue({ name: 'test-isolate', concurrency: 2, defaultTimeoutMs: 1000 });
  const mixed = await Promise.all([
    isolated.run(async () => {
      throw new Error('batch boom');
    }).catch((err) => err),
    isolated.run(async () => 'ok')
  ]);
  check('单批失败不影响同队列其他任务', !!mixed[0].code && mixed[1] === 'ok', mixed);

  const timed = new LimitedQueue({ name: 'test-timeout', concurrency: 1, defaultTimeoutMs: 20 });
  const timeoutRes = await timed.run(() => sleep(200)).catch((err) => err);
  check('单批超时 → E_TIMEOUT', !!timeoutRes && timeoutRes.code === 'E_TIMEOUT', timeoutRes);
  const afterTimeout = await timed.run(async () => 'still-alive');
  check('超时后队列仍可用', afterTimeout === 'still-alive', afterTimeout);

  /* ---------- 8.6 官方全局 API 兼容层 ---------- */
  const aiApi = CLT.aiApi;
  check('只认官方全局 Translator', aiApi.translatorSupported() === true && !!aiApi.translatorAPI());
  check('availability 字符串归一化', aiApi.normalizeAvailability('downloadable') === 'downloadable');
  check('availability 对象包装归一化', aiApi.normalizeAvailability({ status: 'available' }) === 'available');
  check('未知 availability 返回 null', aiApi.normalizeAvailability('mystery') === null);
  check('下载进度 0-1 与 0-100 都归一到 0-1', aiApi.normalizeProgressLoaded(0.4) === 0.4 && aiApi.normalizeProgressLoaded(40) === 0.4);
  check('检测结果数组/包装都能归一', aiApi.normalizeDetectionResults([{ detectedLanguage: 'en' }]).length === 1 && aiApi.normalizeDetectionResults({ results: [{ detectedLanguage: 'id' }] }).length === 1);

  const streamingOnly = {
    translateStreaming() {
      let sent = false;
      return {
        getReader() {
          return {
            async read() {
              if (sent) return { done: true };
              sent = true;
              return { done: false, value: '流式' };
            },
            releaseLock() {}
          };
        }
      };
    }
  };
  check('仅有 translateStreaming 的实例也能翻译', (await aiApi.translate(streamingOnly, 'x')) === '流式');
  check(
    'QuotaExceededError 旧式 name 仍被识别',
    aiApi.isQuotaError({ name: 'QuotaExceededError' }) === true &&
      aiApi.isQuotaError({ name: 'TypeError' }) === false
  );

  /* ---------- 8.7 Mock A/B：现代通道与旧版实验通道 ---------- */
  const savedTranslator = sandbox.Translator;
  const savedDetector = sandbox.LanguageDetector;

  state.availability = 'downloadable';
  check('现代 availability() 走统一接口', (await aiApi.checkAvailability('en', 'zh')) === 'downloadable');
  state.availability = 'available';

  delete sandbox.Translator;
  delete sandbox.LanguageDetector;
  sandbox.ai = {
    translator: {
      capabilities: async () => ({ available: 'after-download' }),
      create: async () => ({
        translate: async (text) => `旧:${text}`,
        destroy() {}
      })
    },
    languageDetector: {
      capabilities: async () => ({ available: 'readily' }),
      create: async () => ({
        detect: async () => [{ detectedLanguage: 'id', confidence: 0.9 }],
        destroy() {}
      })
    }
  };

  check('旧版窗口对象被识别为 legacy 通道', aiApi.getRawApi().type === 'legacy');
  check('legacy 支持检测', aiApi.translatorSupported() && aiApi.detectorSupported());
  check('legacy capabilities(after-download) → downloadable', (await aiApi.checkAvailability('id', 'zh')) === 'downloadable');
  check('legacy capabilities(readily) → available', (await aiApi.checkDetectorAvailability()) === 'available');

  const progressValues = [];
  const legacyWrapper = await aiApi.createTranslator({
    sourceLanguage: 'id',
    targetLanguage: 'zh',
    onProgress: (loaded) => progressValues.push(loaded)
  });
  check('legacy wrapper.translate 可用', (await legacyWrapper.translate('halo')) === '旧:halo');
  const streamed = [];
  await legacyWrapper.translateStreaming('dunia', (chunk) => streamed.push(chunk));
  check('无流式能力时降级为单次 translate', streamed.length === 1 && streamed[0] === '旧:dunia');

  const legacyDetector = await aiApi.createDetector({});
  const legacyDetection = aiApi.normalizeDetectionResults(await legacyDetector.detect('halo dunia'));
  check('legacy detector.detect 结果归一化', legacyDetection[0].detectedLanguage === 'id');

  /* ---------- 8.8 真实环境小坑：方向 / 流式块 / 检测字段 ---------- */
  check('旧区域标签 id_ID 归一为 id', aiApi.languageTagCandidates('id_ID').includes('id'));

  sandbox.ai.translator.capabilities = async () => ({
    available: 'no',
    languageAvailable: async (a, b) => (a === 'zh' && b === 'id' ? 'after-download' : 'no')
  });
  check(
    'legacy languageAvailable 参数顺序兜底',
    (await aiApi.checkAvailability('id', 'zh')) === 'downloadable'
  );

  const cumulativeRaw = {
    translateStreaming() {
      const chunks = ['你', '你好', '你好世界'];
      let index = 0;
      return {
        getReader() {
          return {
            async read() {
              if (index >= chunks.length) return { done: true };
              return { done: false, value: chunks[index++] };
            },
            releaseLock() {}
          };
        }
      };
    }
  };
  const cumulativeDeltas = [];
  await aiApi.translateStreaming(cumulativeRaw, 'x', (chunk) => cumulativeDeltas.push(chunk));
  check(
    '累积全量块被归一为增量片段',
    JSON.stringify(cumulativeDeltas) === JSON.stringify(['你', '好', '世界']),
    cumulativeDeltas
  );
  check(
    '非流式消费方拿到的完整文本不重复',
    (await aiApi.translate(cumulativeRaw, 'x')) === '你好世界'
  );

  const legacyDetections = aiApi.normalizeDetectionResults([
    { language: 'in', score: 0.8 },
    { lang: 'en', probability: 0.9 }
  ]);
  check(
    '旧版检测字段与排序归一化',
    legacyDetections[0].detectedLanguage === 'en' && legacyDetections[1].detectedLanguage === 'id',
    legacyDetections
  );

  sandbox.ai.languageDetector.capabilities = async () => ({
    available: 'no',
    languageAvailable: async (tag) => (tag === 'id' ? 'readily' : 'no')
  });
  check(
    'legacy detector languageAvailable 兜底',
    (await aiApi.checkDetectorAvailability(['id'])) === 'available'
  );

  sandbox.ai.translator.capabilities = undefined;
  sandbox.ai.translator.canTranslate = async () => true;
  check('legacy canTranslate(true) → available', (await aiApi.checkAvailability('id', 'zh')) === 'available');

  check('DOMException 形态的 QuotaExceededError', aiApi.isQuotaExceededError(new DOMException('', 'QuotaExceededError')) === true);
  check('name 形态的 QuotaExceededError', aiApi.isQuotaExceededError({ name: 'QuotaExceededError' }) === true);
  check('code=22 的旧式配额错误', aiApi.isQuotaExceededError({ code: 22 }) === true);

  delete sandbox.ai;
  sandbox.Translator = savedTranslator;
  sandbox.LanguageDetector = savedDetector;

  /* ---------- 9. 环境不支持 ---------- */
  delete sandbox.Translator;
  const unsupported = await engine.availability({ source: 'en', target: 'zh-Hans' });
  check('无 Translator 全局 → E_UNSUPPORTED', !unsupported.ok && unsupported.error.code === 'E_UNSUPPORTED');

  /* ---------- 10. 运行时限流配置 ---------- */
  const configured = engine.configure({
    rateLimitEnabled: false,
    rateLimitRefill: 16,
    rateLimitCapacity: 32
  });
  const configuredQueue = engine.stats().queue || {};
  check(
    'engine.configure 更新调度器限流参数',
    configured.ok &&
      configuredQueue.rateLimitEnabled === false &&
      configuredQueue.refillPerSec === 16 &&
      configuredQueue.capacity === 32,
    { configured, queue: configuredQueue }
  );

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.extra)}`}`);
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})();
