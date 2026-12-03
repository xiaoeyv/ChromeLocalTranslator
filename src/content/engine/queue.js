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

  CLT.queues = CLT.queues || {};
  CLT.queues.SerialQueue = SerialQueue;
})();
