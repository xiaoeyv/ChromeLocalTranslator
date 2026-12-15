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
 * 3. 令牌桶：按字符折算 cost（每 250 字符 1 个单位，短文本按比例、长文本加权），
 *    限制单位时间送入模型的总文本量，允许一次小突发；user 优先级可以预支令牌，
 *    避免用户主动划词被后台整页翻译耗尽的桶卡住；
 * 4. 同文去重：相同 key（语言对 + 原文）共用同一个底层任务；已 abort 的任务
 *    立刻退出共享表，新请求不会附着到它上面；
 * 5. 超时/取消只作用于**调用方**，底层任务会跑完再释放并发槽——
 *    这与旧 SerialQueue 的语义一致，避免"调用方超时了，下一个请求又并发压进模型"；
 *    但超时从真正开始执行起算，排队等槽/等令牌不计入推理超时。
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
   * 令牌桶时钟：优先单调时钟。
   *
   * Date.now() 会被 NTP 校时/休眠唤醒回拨，导致 elapsed 为负、lastRefillAt 停在"未来"，
   * 令牌桶会一直冻结到那个时刻。performance.now() 单调递增，天然免疫。
   */
  function clockNow() {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  /**
   * 文本 → 负载单位。
   *
   * 基础：每 ~250 字符 1 个单位；超过 900 字符的长文本额外加权，
   * 因为长段落对本地推理的占用明显更高（也更容易触发模型截断）。
   *
   * 短文本（< 250 字符）按比例折算并设 0.2 的下限，而不是一律 ceil 成 1：
   * 沉浸式整页里 10~50 字的文本节点占绝大多数，若每条都按 250 字扣 1 个整单位，
   * 8 单位/秒的补充速率会把吞吐压死在 8 条/秒（每块推理其实只用几十毫秒）。
   * 250 字符仍恰好是 1，251 字符仍是 ceil(251/250)=2，长文本加权逻辑不变。
   * 结果会被限制在桶容量以内，保证单条超大请求最终一定能被放行（不会死等）。
   */
  function estimateCost(text, capacity) {
    const chars = typeof text === 'string' ? text.length : 0;
    if (chars <= 0) return 1;

    const unitChars = LIMITS.ENGINE_COST_CHARS;
    const longChars = LIMITS.ENGINE_LONG_TEXT_CHARS;
    let units;
    if (chars < unitChars) {
      units = Math.max(0.2, chars / unitChars);
    } else {
      units = Math.ceil(chars / unitChars);
      if (chars > longChars) {
        units += Math.ceil((chars - longChars) / longChars);
      }
    }
    const cap = capacity || LIMITS.ENGINE_BUCKET_CAPACITY;
    return Math.max(0.2, Math.min(units, cap));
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
      /** 是否启用令牌桶限流；关闭后仅受并发与模型速度限制（user 优先级语义不变） */
      this.rateLimitEnabled = opts.rateLimitEnabled !== false;

      /** 待调度任务：按 priority、seq 升序 */
      this.pending = [];
      this.running = 0;
      this.seq = 0;
      this.tokens = this.capacity;
      this.lastRefillAt = clockNow();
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
      const now = clockNow();
      const elapsed = (now - this.lastRefillAt) / 1000;
      // 时钟回拨（或不一致的时钟源）会让 elapsed 为负：直接把基准挪到当前时刻，
      // 否则 lastRefillAt 停在"未来"，令牌桶会冻结到那时候。
      if (elapsed < 0) {
        this.lastRefillAt = now;
        return;
      }
      if (elapsed === 0) return;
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
        /**
         * user = 用户正在等结果（划词浮层等）：整页翻译把令牌桶用到 0 时，
         * 不能让用户跟着等桶补满。这里只跳过桶检查——仍然占用并发槽、
         * 仍然扣减令牌（扣到 0 为止），因此不会与后台批量任务并行压模型，
         * 也不会改变 background/visible 的令牌桶限速语义。
         */
        if (
          this.rateLimitEnabled &&
          job.priority !== PRIORITY.USER &&
          job.cost > this.tokens
        ) {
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

      // 开始执行的瞬间才启动推理超时：排队/等令牌期间不该消耗 timeoutMs
      if (job.startHooks) {
        const hooks = job.startHooks;
        job.startHooks = null;
        for (const hook of hooks) {
          try {
            hook();
          } catch (err) {
            // 计时钩子失败不影响调度
          }
        }
      }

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
      // 身份校验：被 abort 的旧任务 settle 时，inFlight 里可能已经是同键的新任务了，
      // 无脑 delete 会把新任务的去重条目一起删掉。
      if (job.key && this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);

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
        if (existing && (existing.aborted || existing.settled)) {
          // 已中止但底层任务还在收尾：它已经不该再接新的调用方（会带着中止的 signal 直接失败）
          if (this.inFlight.get(key) === existing) this.inFlight.delete(key);
        } else if (existing) {
          this.counters.dedupeHits += 1;
          // 同文请求可能来自后台后又来了一个用户请求：优先级取更高的那个
          if (priority < existing.priority) {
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
        /** attach() 注册的"真正开始执行"钩子：用于起算推理超时 */
        startHooks: null,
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
        let guard = null;

        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (guard) {
            clearTimeout(guard);
            guard = null;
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

        /**
         * 推理超时从 **start() 之后** 起算，而不是 attach 时就起算。
         *
         * 排队等并发槽、等令牌桶期间模型并没有在算这条请求；若按 attach 起算，
         * 后面排队的批次会"还没开始推理就 E_TIMEOUT"，把本来能翻的整批丢掉。
         * 排队本身另有总体兜底（timeoutMs + ENGINE_QUEUE_WAIT_TIMEOUT_MS）。
         */
        const armExecutionTimeout = () => {
          if (done || timer || !(timeoutMs > 0)) return;
          timer = setTimeout(() => {
            if (done) return;
            finish(false, create(ERROR_CODES.TIMEOUT, { queue: this.name, timeoutMs }));
            this.detach(job);
          }, timeoutMs);
        };

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        if (timeoutMs > 0) {
          const waitMs = timeoutMs + LIMITS.ENGINE_QUEUE_WAIT_TIMEOUT_MS;
          guard = setTimeout(() => {
            if (done) return;
            finish(
              false,
              create(ERROR_CODES.TIMEOUT, { queue: this.name, timeoutMs: waitMs, stage: 'wait' })
            );
            this.detach(job);
          }, waitMs);
        }

        if (job.started) {
          armExecutionTimeout();
        } else {
          (job.startHooks || (job.startHooks = [])).push(armExecutionTimeout);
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
        if (job.key && this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);
        job.reject(CLT.engineErrors.create(ERROR_CODES.CANCELLED, { queue: this.name }));
        /**
         * 被移除的可能是队头大任务：它排到时按"缺多少令牌"算出的 waitTimer
         * 对后面的小任务往往完全没必要（小任务现在就有足够令牌）。
         * 有空闲并发槽时必须立刻重排，否则小任务会白等一段为别人算的时间。
         */
        if (this.running < this.concurrency && this.pending.length) this.bump();
        return;
      }

      /**
       * 在途任务已中止：立刻从去重表移除。
       * 否则新到的同文请求会 attach 到一个已经 abort 的任务上，
       * 直接拿到 E_CANCELLED（或永远等不到结果）。
       */
      if (job.key && this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);

      try {
        job.controller.abort();
      } catch (err) {
        // 忽略
      }
    }

    /**
     * 运行时更新令牌桶参数（Options 保存限流设置后由页面/划词请求下发）。
     *
     * - 容量/速率/开关即时生效；按当前时刻先结算已补充的令牌，再截断到新容量；
     * - 已在排队的任务按新容量重算 cost 上限，避免容量调小后 job.cost > capacity
     *   永远等不到令牌；
     * - 清掉旧的 waitTimer 并立即重排，放宽限制时等待中的任务可以马上被放行。
     */
    configure(options) {
      const opts = options || {};
      let changed = false;

      if (opts.capacity !== undefined) {
        const nextCapacity = positiveNumber(opts.capacity, this.capacity);
        if (nextCapacity !== this.capacity) {
          this.capacity = nextCapacity;
          changed = true;
        }
      }
      if (opts.refillPerSec !== undefined) {
        const nextRefill = positiveNumber(opts.refillPerSec, this.refillPerSec);
        if (nextRefill !== this.refillPerSec) {
          this.refillPerSec = nextRefill;
          changed = true;
        }
      }
      if (opts.rateLimitEnabled !== undefined) {
        const nextEnabled = opts.rateLimitEnabled !== false;
        if (nextEnabled !== this.rateLimitEnabled) {
          this.rateLimitEnabled = nextEnabled;
          changed = true;
        }
      }

      const snapshot = {
        capacity: this.capacity,
        refillPerSec: this.refillPerSec,
        rateLimitEnabled: this.rateLimitEnabled
      };
      if (!changed) return snapshot;

      this.refillTokens();
      this.tokens = Math.min(this.tokens, this.capacity);
      this.lastRefillAt = clockNow();
      for (const job of this.pending) {
        if (!job.started && job.cost > this.capacity) job.cost = this.capacity;
      }
      this.bump();
      return snapshot;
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
        refillPerSec: this.refillPerSec,
        rateLimitEnabled: this.rateLimitEnabled
      };
    }
  }

  CLT.translateScheduler = CLT.translateScheduler || {};
  CLT.translateScheduler.PRIORITY = PRIORITY;
  CLT.translateScheduler.TranslateScheduler = TranslateScheduler;
  CLT.translateScheduler.estimateCost = estimateCost;
})();
