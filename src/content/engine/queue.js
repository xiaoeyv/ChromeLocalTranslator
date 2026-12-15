/**
 * 串行调度队列
 *
 * 为什么必须串行：官方明确 Translator 的翻译请求是**顺序处理**的，
 * 同时灌入大量文本只会互相阻塞并抬高内存峰值。所以这里并发度恒为 1。
 *
 * 关键设计：调用方的超时 / 取消**不会打断串行链**。
 * 超时只是让调用方提前拿到 E_TIMEOUT，底层任务仍在跑；
 * 下一个任务必须等它真正结束才开始，否则「串行」就名存实亡。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { ERROR_CODES, LIMITS } = CLT;

  class SerialQueue {
    constructor(options) {
      const opts = options || {};
      this.name = opts.name || 'queue';
      this.maxPending = Number.isInteger(opts.maxPending) ? opts.maxPending : LIMITS.QUEUE_MAX_PENDING;
      this.defaultTimeoutMs = Number.isInteger(opts.defaultTimeoutMs)
        ? opts.defaultTimeoutMs
        : LIMITS.TRANSLATE_TIMEOUT_MS;

      this._tail = Promise.resolve();
      this._pending = 0;
      this._running = 0;
      this._started = 0;
      this._open = true;
    }

    /**
     * @param {() => Promise<*>} taskFactory
     * @param {{signal?: AbortSignal, timeoutMs?: number, label?: string}} [options]
     * @returns {Promise<*>} 成功返回任务结果，失败 reject 一个 EngineError
     */
    run(taskFactory, options) {
      const opts = options || {};
      const { create } = CLT.engineErrors;
      const signal = opts.signal;

      if (typeof taskFactory !== 'function') {
        return Promise.reject(create(ERROR_CODES.BAD_REQUEST, null, '任务必须是函数'));
      }
      if (!this._open) {
        return Promise.reject(create(ERROR_CODES.CANCELLED, { queue: this.name }, '队列已关闭'));
      }
      if (this._pending >= this.maxPending) {
        return Promise.reject(
          create(ERROR_CODES.BUSY, { queue: this.name, pending: this._pending }, '翻译队列已满，请稍后重试')
        );
      }
      if (signal && signal.aborted) {
        return Promise.reject(create(ERROR_CODES.CANCELLED, { queue: this.name }));
      }

      this._pending += 1;

      const raw = this._tail.then(() => {
        if (!this._open) {
          throw create(ERROR_CODES.CANCELLED, { queue: this.name }, '队列已关闭');
        }
        if (signal && signal.aborted) {
          throw create(ERROR_CODES.CANCELLED, { queue: this.name });
        }
        this._running += 1;
        this._started += 1;
        return Promise.resolve()
          .then(taskFactory)
          .finally(() => {
            this._running -= 1;
          });
      });

      // 串行链只关心「何时结束」，不传播错误，也不因调用方超时而提前放行
      this._tail = raw.then(
        () => undefined,
        () => undefined
      );

      const timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : this.defaultTimeoutMs;
      const queueName = this.name;

      const guarded = new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;

        const cleanup = () => {
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
        };
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          cleanup();
          fn(value);
        };
        const onAbort = () => finish(reject, create(ERROR_CODES.CANCELLED, { queue: queueName }));

        timer = setTimeout(() => {
          finish(reject, create(ERROR_CODES.TIMEOUT, { queue: queueName, timeoutMs }));
        }, timeoutMs);

        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        raw.then(
          (value) => finish(resolve, value),
          (err) => finish(reject, CLT.engineErrors.toEngineError(err, 'translate'))
        );
      });

      return guarded.finally(() => {
        this._pending -= 1;
      });
    }

    /** 关闭后：未开始的任务在轮到自己时立即失败；已在跑的任务不受影响 */
    close() {
      this._open = false;
    }

    open() {
      this._open = true;
    }

    stats() {
      return {
        name: this.name,
        pending: this._pending,
        running: this._running,
        started: this._started,
        open: this._open
      };
    }
  }

  /**
   * 并发受限队列（整页分批专用）
   *
   * 与 SerialQueue 的区别：
   * - concurrency 可配置，批与批之间允许乱序完成；
   * - 单个任务失败只 reject 自己，不污染队列，也不阻塞后续任务；
   * - 但与 SerialQueue 不同：批次是自己的调度单位，超时/取消必须**真正停下**，
   *   否则 runBatch 会继续往调度器灌请求并写 DOM。因此 taskFactory 会收到一个
   *   与外部 signal 联动的批次 AbortSignal，超时瞬间即 abort。
   *
   * 注意：Chrome Translator 内部仍是串行推理，concurrency 只限制「同时挂起的批次数」，
   * 不是让模型真并行。整页批次默认 1（见 LIMITS.PAGE_BATCH_CONCURRENCY）：
   * >1 只会让后面的批次"已在队列里排队却已开始计时"，更容易在真正推理前就被判超时。
   */
  class LimitedQueue {
    constructor(options) {
      const opts = options || {};
      this.name = opts.name || 'limited';
      this.concurrency = Math.max(1, Number.isInteger(opts.concurrency) ? opts.concurrency : 1);
      this.maxPending = Number.isInteger(opts.maxPending) ? opts.maxPending : LIMITS.QUEUE_MAX_PENDING;
      this.defaultTimeoutMs = Number.isInteger(opts.defaultTimeoutMs)
        ? opts.defaultTimeoutMs
        : LIMITS.TRANSLATE_TIMEOUT_MS;
      this._jobs = [];
      this._running = 0;
      this._pending = 0;
      this._started = 0;
      this._open = true;
    }

    /**
     * @param {(signal:AbortSignal) => Promise<*>} taskFactory 批次任务；signal 在超时/取消时 abort
     * @param {{signal?:AbortSignal, timeoutMs?: number, label?: string}} [options]
     */
    run(taskFactory, options) {
      const opts = options || {};
      const { create } = CLT.engineErrors;
      if (typeof taskFactory !== 'function') {
        return Promise.reject(create(ERROR_CODES.BAD_REQUEST, null, '任务必须是函数'));
      }
      if (!this._open) {
        return Promise.reject(create(ERROR_CODES.CANCELLED, { queue: this.name }, '队列已关闭'));
      }
      if (this._pending >= this.maxPending) {
        return Promise.reject(create(ERROR_CODES.BUSY, { queue: this.name }, '翻译队列已满，请稍后重试'));
      }
      if (opts.signal && opts.signal.aborted) {
        return Promise.reject(create(ERROR_CODES.CANCELLED, { queue: this.name }));
      }

      this._pending += 1;
      const promise = new Promise((resolve, reject) => {
        this._jobs.push({ taskFactory, opts, resolve, reject });
        this._drain();
      });
      return promise.finally(() => {
        this._pending -= 1;
      });
    }

    _drain() {
      if (!this._open) {
        const rejected = this._jobs.splice(0, this._jobs.length);
        for (const job of rejected) {
          job.reject(CLT.engineErrors.create(ERROR_CODES.CANCELLED, { queue: this.name }, '队列已关闭'));
        }
        return;
      }
      while (this._running < this.concurrency && this._jobs.length) {
        const job = this._jobs.shift();
        this._running += 1;
        this._started += 1;
        this._execute(job).finally(() => {
          this._running -= 1;
          this._drain();
        });
      }
    }

    _execute(job) {
      const { create, toEngineError } = CLT.engineErrors;
      const timeoutMs = Number.isInteger(job.opts.timeoutMs) ? job.opts.timeoutMs : this.defaultTimeoutMs;
      const external = job.opts.signal;
      /**
       * 批次自己的取消开关。
       *
       * 只 reject 调用方 Promise 是不够的：taskFactory（runBatch）还在继续循环，
       * 会不断往调度器塞请求、改 DOM、重复累加 translated/processed，形成"僵尸批次"。
       * 所以这里给每次执行单独建一个 AbortController，联动外部 signal，
       * 超时瞬间 abort 并把该子 signal 传给 taskFactory，让批次自己停下来。
       */
      const batchController = new AbortController();
      let timer = null;
      let settled = false;

      const abortBatch = () => {
        try {
          batchController.abort();
        } catch (err) {
          // 忽略
        }
      };

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (external) external.removeEventListener('abort', onExternalAbort);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const onExternalAbort = () => {
        abortBatch();
        finish(job.reject, create(ERROR_CODES.CANCELLED, { queue: this.name }));
      };

      if (external && external.aborted) {
        onExternalAbort();
        return Promise.resolve();
      }

      timer = setTimeout(() => {
        abortBatch();
        finish(job.reject, create(ERROR_CODES.TIMEOUT, { queue: this.name, timeoutMs }));
      }, timeoutMs);
      if (external) external.addEventListener('abort', onExternalAbort, { once: true });

      return Promise.resolve()
        .then(() => job.taskFactory(batchController.signal))
        .then(
          (value) => finish(job.resolve, value),
          (err) => finish(job.reject, toEngineError(err, 'translate'))
        );
    }

    close() {
      this._open = false;
      this._drain();
    }

    open() {
      this._open = true;
    }

    stats() {
      return {
        name: this.name,
        pending: this._pending,
        running: this._running,
        started: this._started,
        open: this._open,
        concurrency: this.concurrency
      };
    }
  }

  CLT.queues = CLT.queues || {};
  CLT.queues.SerialQueue = SerialQueue;
  CLT.queues.LimitedQueue = LimitedQueue;
})();
