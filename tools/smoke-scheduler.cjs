/**
 * 推理调度器（优先级 / 令牌桶 / 同文去重 / 超时取消）冒烟测试
 * 运行：node tools/smoke-scheduler.cjs
 *
 * 这些行为决定了"用户刚划的词会不会排在几百个后台段落后面"，
 * 以及"调用方超时后会不会和仍在推理的模型重叠"，都是肉眼很难发现的问题。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  Date,
  Math,
  Promise,
  Object,
  Array,
  String,
  Number,
  JSON,
  Error,
  AbortController,
  WeakMap,
  Map,
  Set
};
sandbox.globalThis = sandbox;
sandbox.window = sandbox;
vm.createContext(sandbox);

for (const file of [
  'src/shared/constants.js',
  'src/content/engine/lang.js',
  'src/content/engine/errors.js',
  'src/content/engine/queue.js',
  'src/content/engine/scheduler.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}

const CLT = sandbox.CLT;
const { TranslateScheduler, estimateCost } = CLT.translateScheduler;
const PRIORITY = CLT.translateScheduler.PRIORITY;

const results = [];
function check(name, cond, actual) {
  results.push({ name, pass: !!cond, actual });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => sleep(0);
const textOf = (length) => 'x'.repeat(length);

(async () => {
  /* ---------- 1. cost 估算 ---------- */
  check('250 字符 = 1 个负载单位', estimateCost(textOf(250), 16) === 1, estimateCost(textOf(250), 16));
  check('251 字符 = 2 个负载单位', estimateCost(textOf(251), 16) === 2);
  check('900 字符 = 4 个负载单位', estimateCost(textOf(900), 16) === 4, estimateCost(textOf(900), 16));
  check(
    '长文本额外加权',
    estimateCost(textOf(1800), 16) > estimateCost(textOf(900), 16) + 2,
    { long: estimateCost(textOf(1800), 16), base: estimateCost(textOf(900), 16) }
  );
  check('cost 被限制在桶容量内（不会永远等不到令牌）', estimateCost(textOf(8000), 2) === 2);

  /* ---------- 2. 串行 + 优先级 ---------- */
  const scheduler = new TranslateScheduler({ name: 't', concurrency: 1, capacity: 64 });
  let running = 0;
  let maxRunning = 0;
  const makeRun = (label, delayMs, order) => (signal) => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    if (order) order.push(label);
    return sleep(delayMs).then(() => {
      running -= 1;
      return `out:${label}:${signal ? 'sig' : 'nosig'}`;
    });
  };

  let releaseBlocker = null;
  const blocker = scheduler.schedule(
    () => new Promise((resolve) => {
      releaseBlocker = resolve;
    }),
    { text: 'block', priority: 'user', key: 'block' }
  );
  await tick();
  check('首个任务立即开始（阻塞槽位）', typeof releaseBlocker === 'function');

  const order = [];
  const background = scheduler.schedule(makeRun('bg', 5, order), {
    text: 'bg text',
    priority: 'background'
  });
  const visible = scheduler.schedule(makeRun('visible', 5, order), {
    text: 'visible text',
    priority: 'visible'
  });
  const user = scheduler.schedule(makeRun('user', 5, order), {
    text: 'user text',
    priority: 'user'
  });

  releaseBlocker('blocker');
  await Promise.all([blocker, background, visible, user]);
  check('优先级：user > visible > background', order.join(',') === 'user,visible,bg', order);
  check('并发度恒为 1', maxRunning === 1, maxRunning);

  /* ---------- 3. 同文去重 ---------- */
  let dedupeRuns = 0;
  let releaseDedupe = null;
  const first = scheduler.schedule(
    () => {
      dedupeRuns += 1;
      return new Promise((resolve) => {
        releaseDedupe = resolve;
      });
    },
    { text: 'same text', priority: 'visible', key: 'pair|same text' }
  );
  await tick();
  const second = scheduler.schedule(makeRun('duplicate', 5), {
    text: 'same text',
    priority: 'user',
    key: 'pair|same text'
  });
  releaseDedupe('shared');
  const [a, b] = await Promise.all([first, second]);
  check('同文请求只跑一次底层任务', dedupeRuns === 1, dedupeRuns);
  check('同文请求共享同一个结果', a === 'shared' && b === 'shared', { a, b });
  check('去重计数可见', scheduler.stats().dedupeHits === 1, scheduler.stats().dedupeHits);

  /* ---------- 4. 超时不释放并发槽（避免与仍在推理的模型重叠） ---------- */
  const timeoutScheduler = new TranslateScheduler({ name: 'timeout', concurrency: 1, capacity: 64 });
  const slow = timeoutScheduler.schedule(
    () => sleep(120).then(() => 'slow-done'),
    { text: 'slow', timeoutMs: 25 }
  );
  const slowResult = await slow.then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, code: err.code })
  );
  check('调用方按超时返回 E_TIMEOUT', !slowResult.ok && slowResult.code === 'E_TIMEOUT', slowResult);

  const startedAt = Date.now();
  const next = await timeoutScheduler.schedule(
    () => sleep(10).then(() => 'next-done'),
    { text: 'next', timeoutMs: 2000 }
  );
  const waited = Date.now() - startedAt;
  check('下一任务仍成功', next === 'next-done', next);
  check('下一任务等前一个底层任务真正结束（串行未破坏）', waited >= 80, waited);

  /* ---------- 5. 取消排队中的任务：底层不执行 ---------- */
  const cancelScheduler = new TranslateScheduler({ name: 'cancel', concurrency: 1, capacity: 64 });
  let releaseCancelBlocker = null;
  const cancelBlocker = cancelScheduler.schedule(
    () => new Promise((resolve) => {
      releaseCancelBlocker = resolve;
    }),
    { text: 'hold', priority: 'user' }
  );
  await tick();

  let cancelledRan = false;
  const controller = new AbortController();
  const cancelled = cancelScheduler.schedule(
    () => {
      cancelledRan = true;
      return Promise.resolve('never');
    },
    { text: 'cancelled text', signal: controller.signal }
  );
  controller.abort();
  const cancelledResult = await cancelled.then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, code: err.code })
  );
  releaseCancelBlocker('done');
  await cancelBlocker;
  await tick();

  check('取消排队任务 → E_CANCELLED', !cancelledResult.ok && cancelledResult.code === 'E_CANCELLED', cancelledResult);
  check('被取消的排队任务不会真正执行', cancelledRan === false);
  check('取消后队列仍可继续工作', cancelScheduler.stats().running === 0);

  /* ---------- 6. 令牌桶按文本量限速 ---------- */
  const bucket = new TranslateScheduler({ name: 'bucket', concurrency: 1, capacity: 1, refillPerSec: 20 });
  await bucket.schedule(() => sleep(1).then(() => 'a'), { text: textOf(250) });

  const beforeSecond = Date.now();
  let secondStartedAt = 0;
  await bucket.schedule(
    () => {
      secondStartedAt = Date.now();
      return sleep(1).then(() => 'b');
    },
    { text: textOf(250) }
  );
  const bucketWait = secondStartedAt - beforeSecond;
  check('令牌不足时按补充速率等待', bucketWait >= 35, bucketWait);
  check('补充后任务继续执行', true);

  /* ---------- 7. 队列上限 ---------- */
  const busyScheduler = new TranslateScheduler({ name: 'busy', concurrency: 1, capacity: 64, maxPending: 1 });
  let releaseBusy = null;
  const busyBlocker = busyScheduler.schedule(
    () => new Promise((resolve) => {
      releaseBusy = resolve;
    }),
    { text: 'busy hold' }
  );
  await tick();
  const queued = busyScheduler.schedule(() => Promise.resolve('queued'), { text: 'queued' });
  const rejected = await busyScheduler
    .schedule(() => Promise.resolve('rejected'), { text: 'rejected' })
    .then(
      (value) => ({ ok: true, value }),
      (err) => ({ ok: false, code: err.code })
    );
  check('超出排队上限 → E_BUSY', !rejected.ok && rejected.code === 'E_BUSY', rejected);
  releaseBusy('ok');
  await Promise.all([busyBlocker, queued]);

  /* ---------- 8. 统计字段 ---------- */
  const stats = scheduler.stats();
  check(
    '统计包含调度关键指标',
    typeof stats.pending === 'number' &&
      typeof stats.running === 'number' &&
      typeof stats.dedupeHits === 'number' &&
      typeof stats.tokens === 'number' &&
      stats.concurrency === 1,
    stats
  );
  check('优先级常量稳定', PRIORITY.USER === 0 && PRIORITY.VISIBLE === 1 && PRIORITY.BACKGROUND === 2);

  /* ---------- 9. 取消排队中的队头大任务后，后面的小任务立刻被唤醒 ---------- */
  // 并发 2：一个槽被长任务占住，另一个槽空着；队头大任务的令牌不够，
  // 小任务其实足够。取消大任务后必须重算 waitTimer，而不是等完旧定时器。
  const wakeScheduler = new TranslateScheduler({
    name: 'wake',
    concurrency: 2,
    capacity: 1,
    refillPerSec: 0.2
  });
  let releaseWake = null;
  const wakeBlocker = wakeScheduler.schedule(
    () =>
      new Promise((resolve) => {
        releaseWake = resolve;
      }),
    { text: 'hold text', priority: 'background' }
  );
  await tick();

  let bigStarted = false;
  const bigController = new AbortController();
  const bigJob = wakeScheduler.schedule(
    () => {
      bigStarted = true;
      return Promise.resolve('big');
    },
    { text: textOf(250), priority: 'background', signal: bigController.signal }
  );
  let smallStartedAt = 0;
  const smallJob = wakeScheduler.schedule(
    () => {
      smallStartedAt = Date.now();
      return Promise.resolve('small');
    },
    { text: 'tiny', priority: 'background' }
  );

  const beforeAbort = Date.now();
  bigController.abort();
  const bigResult = await bigJob.then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, code: err.code })
  );
  const smallValue = await smallJob;
  check('取消排队中的大任务 → E_CANCELLED', !bigResult.ok && bigResult.code === 'E_CANCELLED', bigResult);
  check('被取消的大任务不会执行', bigStarted === false);
  check(
    '队头大任务取消后小任务立即执行（不白等旧 waitTimer）',
    smallValue === 'small' && smallStartedAt - beforeAbort < 200,
    { waitedMs: smallStartedAt - beforeAbort }
  );
  releaseWake('wake-done');
  await wakeBlocker;

  /* ---------- 10. 已 abort 的在途任务不再参与同文去重 ---------- */
  const abortDedupe = new TranslateScheduler({ name: 'abort-dedupe', concurrency: 1, capacity: 64 });
  let releaseOld = null;
  let oldRuns = 0;
  let freshRuns = 0;
  const oldController = new AbortController();
  const oldJob = abortDedupe.schedule(
    () => {
      oldRuns += 1;
      return new Promise((resolve) => {
        releaseOld = resolve;
      });
    },
    { text: 'shared text', key: 'pair|shared text', signal: oldController.signal }
  );
  await tick();

  oldController.abort();
  const oldResult = await oldJob.then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, code: err.code })
  );
  const dedupeHitsBefore = abortDedupe.stats().dedupeHits;

  const freshPromise = abortDedupe.schedule(
    () => {
      freshRuns += 1;
      return Promise.resolve('fresh');
    },
    { text: 'shared text', key: 'pair|shared text', timeoutMs: 2000 }
  );
  releaseOld('old-result');
  const freshValue = await freshPromise;

  check('唯一等待者取消在途任务 → E_CANCELLED', !oldResult.ok && oldResult.code === 'E_CANCELLED', oldResult);
  check(
    '同文新请求不会附着到已 abort 的旧任务',
    freshRuns === 1 && oldRuns === 1 && freshValue === 'fresh',
    { freshRuns, oldRuns, freshValue }
  );
  check(
    '已 abort 任务退出共享表，不算去重命中',
    abortDedupe.stats().dedupeHits === dedupeHitsBefore,
    abortDedupe.stats().dedupeHits
  );

  /* ---------- 11. 令牌桶被后台耗尽时 user 请求不被卡住 ---------- */
  const userScheduler = new TranslateScheduler({
    name: 'user-bypass',
    concurrency: 2,
    capacity: 1,
    refillPerSec: 0.2
  });
  let releaseBackground = null;
  const backgroundJob = userScheduler.schedule(
    () =>
      new Promise((resolve) => {
        releaseBackground = resolve;
      }),
    { text: textOf(250), priority: 'background' }
  );
  await tick();
  // 后台任务吃掉全部令牌；按 0.2 单位/秒补充，普通任务要等约 5 秒才有 1 个单位
  check('后台任务已耗尽令牌桶', userScheduler.stats().tokens === 0, userScheduler.stats().tokens);

  const userStart = Date.now();
  let userStartedAt = 0;
  const userJob = userScheduler.schedule(
    () => {
      userStartedAt = Date.now();
      return Promise.resolve('user-done');
    },
    { text: textOf(250), priority: 'user' }
  );
  const userValue = await userJob;
  check(
    'user 优先级预支令牌、无需等桶补充',
    userValue === 'user-done' && userStartedAt - userStart < 150,
    { waitedMs: userStartedAt - userStart }
  );
  releaseBackground('bg-done');
  await backgroundJob;

  /* ---------- 12. LimitedQueue 批次超时 / 取消 → 任务收到 abort ---------- */
  const LimitedQueue = CLT.queues.LimitedQueue;

  const abortQueue = new LimitedQueue({ name: 'abort-batch', concurrency: 1, defaultTimeoutMs: 20 });
  let batchSignal = null;
  let batchAbortedAt = 0;
  const batchStartedAt = Date.now();
  const batchResult = await abortQueue
    .run((signal) => {
      batchSignal = signal;
      signal.addEventListener('abort', () => {
        batchAbortedAt = Date.now();
      });
      return sleep(120);
    })
    .then(
      (value) => ({ ok: true, value }),
      (err) => ({ ok: false, code: err.code })
    );
  check('批次超时 → E_TIMEOUT', !batchResult.ok && batchResult.code === 'E_TIMEOUT', batchResult);
  check(
    '批次超时瞬间 abort 传给任务的 signal（批次必须自己停下）',
    !!batchSignal && batchSignal.aborted === true && batchAbortedAt - batchStartedAt < 100,
    { aborted: batchSignal && batchSignal.aborted, elapsed: batchAbortedAt - batchStartedAt }
  );

  const extQueue = new LimitedQueue({ name: 'abort-ext', concurrency: 1, defaultTimeoutMs: 500 });
  const extController = new AbortController();
  let extSignal = null;
  const extJob = extQueue.run(
    (signal) => {
      extSignal = signal;
      return sleep(80).then(() => 'never');
    },
    { signal: extController.signal }
  );
  await tick();
  extController.abort();
  const extResult = await extJob.then(
    (value) => ({ ok: true, value }),
    (err) => ({ ok: false, code: err.code })
  );
  check(
    '外部取消联动批次 signal',
    !extResult.ok && extResult.code === 'E_CANCELLED' && !!extSignal && extSignal.aborted === true,
    { extResult, aborted: extSignal && extSignal.aborted }
  );

  /* ---------- 13. 运行时限流配置（Options 下发） ---------- */
  const cfgScheduler = new TranslateScheduler({
    name: 'configure',
    concurrency: 1,
    capacity: 1,
    refillPerSec: 0.2
  });
  check('默认启用限流且统计可见', cfgScheduler.stats().rateLimitEnabled === true, cfgScheduler.stats());
  const cfgApplied = cfgScheduler.configure({ capacity: 8, refillPerSec: 16, rateLimitEnabled: true });
  const cfgStats = cfgScheduler.stats();
  check(
    'configure 更新容量与补充速率',
    cfgApplied.capacity === 8 &&
      cfgApplied.refillPerSec === 16 &&
      cfgStats.capacity === 8 &&
      cfgStats.refillPerSec === 16,
    { cfgApplied, cfgStats }
  );

  cfgScheduler.tokens = 0;
  let releaseCfgBlocker = null;
  const cfgBlocker = cfgScheduler.schedule(
    () =>
      new Promise((resolve) => {
        releaseCfgBlocker = resolve;
      }),
    { text: 'hold', priority: 'user' }
  );
  await tick();
  const cfgController = new AbortController();
  const cfgBig = cfgScheduler.schedule(() => Promise.resolve('big'), {
    text: textOf(2000),
    priority: 'background',
    signal: cfgController.signal
  });
  cfgScheduler.configure({ capacity: 2, refillPerSec: 20 });
  check(
    '容量调小后排队任务 cost 截断到新容量',
    cfgScheduler.pending.length === 1 && cfgScheduler.pending[0].cost === 2,
    cfgScheduler.pending.map((job) => job.cost)
  );
  releaseCfgBlocker('ok');
  await cfgBlocker;
  const cfgBigResult = await Promise.race([
    cfgBig.then((value) => ({ ok: true, value })),
    sleep(700).then(() => {
      cfgController.abort();
      return { ok: false, timeout: true };
    })
  ]);
  check('容量调小后排队任务不会因 cost > capacity 死等', cfgBigResult.ok && cfgBigResult.value === 'big', cfgBigResult);

  const offScheduler = new TranslateScheduler({
    name: 'limit-off',
    concurrency: 1,
    capacity: 1,
    refillPerSec: 0.2
  });
  offScheduler.tokens = 0;
  offScheduler.configure({ rateLimitEnabled: false });
  const offStart = Date.now();
  const offValue = await offScheduler.schedule(() => Promise.resolve('off'), {
    text: textOf(2000),
    priority: 'background'
  });
  check(
    '关闭限流后后台任务不再等待令牌',
    offValue === 'off' && Date.now() - offStart < 200 && offScheduler.stats().rateLimitEnabled === false,
    { elapsed: Date.now() - offStart, stats: offScheduler.stats() }
  );

  let failed = 0;
  for (const item of results) {
    if (!item.pass) failed += 1;
    console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}${item.pass ? '' : `  -> ${JSON.stringify(item.actual)}`}`);
  }
  console.log(failed === 0 ? `\nALL_PASS (${results.length})` : `\n${failed} FAILED`);
  process.exitCode = failed === 0 ? 0 : 1;
})().catch((err) => {
  console.error('[CLT] 调度器测试异常：', err);
  process.exitCode = 1;
});
