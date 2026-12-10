/**
 * 推理调度器：优先级 + 令牌桶 + 同文去重 + 超时/取消
 *
 * 为什么需要它：
 * - Chrome 的 Translator 在内部是**顺序推理**，同时灌入大量文本只会互相阻塞；
 * - 整页翻译、懒加载、动态补翻、划词、Options 探测会同时产生请求，
 *   没有优先级时"用户刚划的词"会排在几百个后台段落后面；
 * - 长段落连击会瞬间把几百 KB 文本压进队列，纯靠并发度挡不住。
 *
 * 设计要点：
 * 1. 并发默认 1（Chrome 内部串行，调到 2 只是上限，不会真的更快）；
 * 2. 优先级：user(0) > visible(1) > background(2)，同级 FIFO；
 * 3. 令牌桶：按字符折算 cost（每 250 字符 1 个单位，长文本加权），
 *    限制单位时间送入模型的总文本量，允许一次小突发；
 * 4. 同文去重：相同 key（语言对 + 原文）共用同一个底层任务；
 * 5. 超时/取消只作用于**调用方**，底层任务会跑完再释放并发槽——
 *    这与旧 SerialQueue 的语义一致，避免"调用方超时了，下一个请求又并发压进模型"。
 *
 * 关键坑：并发槽必须在底层 Promise settle 时释放，而不是在调用方超时时释放。
 * 否则超时后的下一个请求会和仍在推理的模型重叠。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  if (!CLT || !CLT.engineErrors) {
    console.error('[CLT] scheduler 依赖未就绪');
    return;
  }

  const { ERROR_CODES, LIMITS } = CLT;

  const PRIORITY = Object.freeze({
    USER: 0,
    VISIBLE: 1,
    BACKGROUND: 2
  });

  const PRIORITY_BY_NAME = Object.freeze({
    user: PRIORITY.USER,
    visible: PRIORITY.VISIBLE,
    background: PRIORITY.BACKGROUND
  });

  function normalizePriority(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.max(PRIORITY.USER, Math.min(PRIORITY.BACKGROUND, Math.floor(value)));
    }
    if (typeof value === 'string' && Object.prototype.hasOwnProperty.call(PRIORITY_BY_NAME, value)) {
      return PRIORITY_BY_NAME[value];
    }
    return PRIORITY.VISIBLE;
  }

  function positiveInt(value, fallback) {
    return Number.isInteger(value) && value > 0 ? value : fallback;
  }

  function positiveNumber(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
  }

  /**
   * 文本 → 负载单位。
   *
   * 基础：每 ~250 字符 1 个单位；超过 900 字符的长文本额外加权，
   * 因为长段落对本地推理的占用明显更高（也更容易触发模型截断）。
   * 结果会被限制在桶容量以内，保证单条超大请求最终一定能被放行（不会死等）。
   */
  function estimateCost(text, capacity) {
    const chars = typeof text === 'string' ? text.length : 0;
    if (chars <= 0) return 1;

    const unitChars = LIMITS.ENGINE_COST_CHARS;
    const longChars = LIMITS.ENGINE_LONG_TEXT_CHARS;
    let units = Math.ceil(chars / unitChars);
    if (chars > longChars) {
      units += Math.ceil((chars - longChars) / longChars);
    }
    const cap = capacity || LIMITS.ENGINE_BUCKET_CAPACITY;
    return Math.max(1, Math.min(units, cap));
  }

  class TranslateScheduler {
    constructor(options) {
      const opts = options || {};
      this.name = typeof opts.name === 'string' ? opts.name : 'translate';
      this.concurrency = Math.max(
        1,
        Math.min(
          LIMITS.ENGINE_MAX_CONCURRENCY,
          positiveInt(opts.concurrency, LIMITS.ENGINE_CONCURRENCY)
        )
      );
      this.maxPending = positiveInt(opts.maxPending, LIMITS.QUEUE_MAX_PENDING);
      this.defaultTimeoutMs = positiveInt(opts.defaultTimeoutMs, LIMITS.TRANSLATE_TIMEOUT_MS);

      this.capacity = positiveNumber(opts.capacity, LIMITS.ENGINE_BUCKET_CAPACITY);
      this.refillPerSec = positiveNumber(opts.refillPerSec, LIMITS.ENGINE_BUCKET_REFILL);

      /** 待调度任务：按 priority、seq 升序 */
      this.pending = [];
      this.running = 0;
      this.seq = 0;
      this.tokens = this.capacity;
      this.lastRefillAt = Date.now();
      this.waitTimer = null;
      /** key -> job（含排队中与执行中） */
      this.inFlight = new Map();

      this.counters = {
        started: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        dedupeHits: 0,
        rejected: 0
      };
    }

    /* ---------- 令牌桶 ---------- */

    refillTokens() {
      const now = Date.now();
      const elapsed = (now - this.lastRefillAt) / 1000;
      if (elapsed <= 0) return;
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
      this.lastRefillAt = now;
    }

    waitForTokens(needed) {
      if (this.waitTimer) return;
      const ms = Math.max(16, Math.ceil((needed / this.refillPerSec) * 1000));
      this.waitTimer = setTimeout(() => {
        this.waitTimer = null;
        this.drain();
      }, ms);
    }

    /* ---------- 队列 ---------- */

    sortPending() {
      this.pending.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    }

    /** 新任务/优先级变化后重新评估：先取消旧的"等令牌"定时器，避免高优先级任务被拖住 */
    bump() {
      if (this.waitTimer) {
        clearTimeout(this.waitTimer);
        this.waitTimer = null;
      }
      this.drain();
    }

    drain() {
      while (this.running < this.concurrency && this.pending.length) {
        this.refillTokens();
        const job = this.pending[0];
        if (job.cost > this.tokens) {
          this.waitForTokens(job.cost - this.tokens);
          return;
        }
        this.pending.shift();
        this.start(job);
      }
    }

    start(job) {
      this.running += 1;
      this.tokens = Math.max(0, this.tokens - job.cost);
      job.started = true;
      job.startedAt = Date.now();
      this.counters.started += 1;

      let result;
      try {
        result = Promise.resolve(job.run(job.controller.signal));
      } catch (err) {
        result = Promise.reject(err);
      }

      result.then(
        (value) => this.settle(job, true, value),
        (err) => this.settle(job, false, err)
      );
    }

    settle(job, ok, value) {
      if (job.settled) return;
      job.settled = true;
      this.running = Math.max(0, this.running - 1);
      if (job.key) this.inFlight.delete(job.key);

      if (ok) {
        this.counters.completed += 1;
        job.resolve(value);
      } else {
        if (job.aborted) this.counters.cancelled += 1;
        else this.counters.failed += 1;
        job.reject(value);
      }

      this.drain();
    }

    /**
     * 入队并返回一个"只属于调用方"的 Promise。
     *
     * @param {(signal:AbortSignal) => Promise<*>} run 真正的推理任务
     * @param {{priority?:number|string, key?:string, signal?:AbortSignal, timeoutMs?:number}} [options]
     */
    schedule(run, options) {
      const opts = options || {};
      const { create } = CLT.engineErrors;

      if (typeof run !== 'function') {
        return Promise.reject(create(ERROR_CODES.BAD_REQUEST, null, '调度任务必须是函数'));
      }
      if (opts.signal && opts.signal.aborted) {
        return Promise.reject(create(ERROR_CODES.CANCELLED, { queue: this.name }));
      }

      const priority = normalizePriority(opts.priority);
      const timeoutMs = positiveInt(opts.timeoutMs, this.defaultTimeoutMs);
      const key = typeof opts.key === 'string' && opts.key ? opts.key : '';

      if (key) {
        const existing = this.inFlight.get(key);
        if (existing) {
          this.counters.dedupeHits += 1;
          // 同文请求可能来自后台后又来了一个用户请求：优先级取更高的那个
          if (priority < existing.priority && !existing.settled) {
            existing.priority = priority;
            if (!existing.started) this.sortPending();
            this.bump();
          }
          return this.attach(existing, { signal: opts.signal, timeoutMs });
        }
      }

      if (this.pending.length >= this.maxPending) {
        this.counters.rejected += 1;
        return Promise.reject(
          create(
            ERROR_CODES.BUSY,
            { queue: this.name, pending: this.pending.length },
            '翻译队列已满，请稍后重试'
          )
        );
      }

      const job = {
        run,
        key,
        priority,
        cost: estimateCost(opts.text, this.capacity),
        seq: this.seq++,
        waiters: 0,
        started: false,
        settled: false,
        aborted: false,
        controller: new AbortController(),
        startedAt: 0,
        resolve: null,
        reject: null,
        promise: null
      };

      job.promise = new Promise((resolve, reject) => {
        job.resolve = resolve;
        job.reject = reject;
      });
      // 所有 waiter 都退出时 job.promise 可能无人 await：挂一个空 catch，避免 unhandled rejection
      job.promise.catch(() => {});

      if (key) this.inFlight.set(key, job);
      this.pending.push(job);
      this.sortPending();
      this.bump();

      return this.attach(job, { signal: opts.signal, timeoutMs });
    }

    /** 调用方视角的等待：超时/取消只影响自己，不打断共享的底层任务 */
    attach(job, options) {
      const opts = options || {};
      const { create } = CLT.engineErrors;
      const signal = opts.signal;
      const timeoutMs = opts.timeoutMs;

      job.waiters += 1;

      return new Promise((resolve, reject) => {
        let done = false;
        let timer = null;

        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (signal) signal.removeEventListener('abort', onAbort);
        };

        const finish = (ok, value) => {
          if (done) return;
          done = true;
          cleanup();
          if (ok) resolve(value);
          else reject(value);
        };

        const onAbort = () => {
          if (done) return;
          finish(false, create(ERROR_CODES.CANCELLED, { queue: this.name }));
          this.detach(job);
        };

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            if (done) return;
            finish(false, create(ERROR_CODES.TIMEOUT, { queue: this.name, timeoutMs }));
            this.detach(job);
          }, timeoutMs);
        }

        job.promise.then(
          (value) => finish(true, value),
          (err) => finish(false, err)
        );
      });
    }

    /**
     * 一个调用方不再等待：如果没人等了，就取消任务（排队中直接移除，执行中 abort）。
     * 注意不能因为"某个调用方超时"就释放并发槽——槽由 settle 释放。
     */
    detach(job) {
      job.waiters = Math.max(0, job.waiters - 1);
      if (job.waiters > 0 || job.settled) return;

      job.aborted = true;

      if (!job.started) {
        const index = this.pending.indexOf(job);
        if (index >= 0) this.pending.splice(index, 1);
        job.settled = true;
        if (job.key) this.inFlight.delete(job.key);
        job.reject(CLT.engineErrors.create(ERROR_CODES.CANCELLED, { queue: this.name }));
        return;
      }

      try {
        job.controller.abort();
      } catch (err) {
        // 忽略
      }
    }

    stats() {
      return {
        name: this.name,
        concurrency: this.concurrency,
        pending: this.pending.length,
        running: this.running,
        open: true,
        started: this.counters.started,
        completed: this.counters.completed,
        failed: this.counters.failed,
        cancelled: this.counters.cancelled,
        dedupeHits: this.counters.dedupeHits,
        rejected: this.counters.rejected,
        tokens: Math.round(this.tokens * 100) / 100,
        capacity: this.capacity,
        refillPerSec: this.refillPerSec
      };
    }
  }

  CLT.translateScheduler = CLT.translateScheduler || {};
  CLT.translateScheduler.PRIORITY = PRIORITY;
  CLT.translateScheduler.TranslateScheduler = TranslateScheduler;
  CLT.translateScheduler.estimateCost = estimateCost;
})();
