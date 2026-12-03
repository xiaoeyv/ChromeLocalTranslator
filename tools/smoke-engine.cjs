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
  Error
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
  async create() {
    return {
      async detect(text) {
        return state.detectImpl(text);
      },
      destroy() {
        state.detectorDestroyed = true;
      }
    };
  }
};

vm.createContext(sandbox);

const FILES = [
  'src/shared/constants.js',
  'src/content/engine/lang.js',
  'src/content/engine/errors.js',
  'src/content/engine/queue.js',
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

  /* ---------- 7. 销毁 ---------- */
  const before = state.destroyed;
  res = await engine.dispose({ source: 'en', target: 'ja' });
  check('dispose 释放实例', res.ok && res.data.released === 1 && state.destroyed === before + 1);
  check('dispose 后池内不再包含该语言对', !engine.stats().pairs.includes('en>ja'));

  res = await engine.dispose();
  check('dispose 全部清空', res.ok && engine.stats().poolSize === 0);

  /* ---------- 8. 检测器 ---------- */
  const detector = CLT.detector;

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

  state.detectImpl = () => [{ detectedLanguage: 'zh', confidence: 0.93 }];
  source = await detector.resolveSource('这是一段中文');
  check('高置信度走检测结果', source.ok && source.data.lang === 'zh-Hans' && source.data.strategy === 'detected');

  await detector.dispose();
  check('检测器 dispose 调用 destroy', state.detectorDestroyed === true);

  /* ---------- 9. 环境不支持 ---------- */
  delete sandbox.Translator;
  const unsupported = await engine.availability({ source: 'en', target: 'zh-Hans' });
  check('无 Translator 全局 → E_UNSUPPORTED', !unsupported.ok && unsupported.error.code === 'E_UNSUPPORTED');

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.extra)}`}`);
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})();
