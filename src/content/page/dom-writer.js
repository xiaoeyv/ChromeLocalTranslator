/**
 * DOM 写入帧预算调度（对齐 Google 整页翻译的 Gx 机制）
 *
 * 为什么需要它：整页翻译会在很短时间内产生成百上千次 DOM 写入
 * （插入译文节点、恢复原文、清标记）。逐个同步提交时，主线程会被切成
 * 一串超长任务，滚动和大页面的输入响应都会明显卡顿。
 *
 * 这里把写入拆成"任务"放进队列，用 requestAnimationFrame 按每帧时间预算
 * （默认 10ms）分片执行；预算用完就等下一帧，而不是把这一帧继续占满。
 *
 * 关键降级：没有 requestAnimationFrame（Node 测试桩、非常老的内核）时同步直写，
 * 行为与改造前完全一致——测试与兼容性都不依赖帧调度。
 * 后台标签页（`document.hidden`）里 rAF 会被浏览器挂起，此时改用 0ms 定时器推进队列，
 * 否则切到别的标签页期间译文会一直停在队列里不落盘。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;

  function defaultNow() {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  function frameApi() {
    if (typeof globalThis.requestAnimationFrame !== 'function') return null;
    return {
      request: globalThis.requestAnimationFrame.bind(globalThis),
      cancel:
        typeof globalThis.cancelAnimationFrame === 'function'
          ? globalThis.cancelAnimationFrame.bind(globalThis)
          : null
    };
  }

  /**
   * 后台标签页里 requestAnimationFrame 会被浏览器挂起（可能几分钟才回调一次）。
   * 此时必须换一条推进路径，否则切走再切回来之前，译文一直停在队列里没落盘。
   */
  function framesSuspended() {
    return typeof document !== 'undefined' && !!document && document.hidden === true;
  }

  function hasTimers() {
    return typeof globalThis.setTimeout === 'function';
  }

  class FrameWriter {
    /**
     * @param {{budgetMs?:number, now?:() => number, name?:string}} [options]
     */
    constructor(options) {
      const opts = options || {};
      this.name = typeof opts.name === 'string' ? opts.name : 'write';
      this.budgetMs = Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0 ? opts.budgetMs : 10;
      this.clock = typeof opts.now === 'function' ? opts.now : defaultNow;
      this.queue = [];
      this.handle = null;
      /** handle 是 setTimeout 句柄（后台标签页 / 无 rAF 降级），取消时要用 clearTimeout */
      this.timerHandle = false;
      this.writes = 0;
      this.frames = 0;
      this.dropped = 0;
    }

    /** 是否有真正的帧调度（无 rAF 时调用方可以选择同步语义） */
    get canDefer() {
      return frameApi() !== null;
    }

    get pending() {
      return this.queue.length;
    }

    /** 入队一次写入；没有 rAF 时立即同步执行 */
    push(task) {
      if (typeof task !== 'function') return;
      this.queue.push(task);
      this.schedule();
    }

    /** 这一帧是否还能按预算分片（有帧或有定时器都可以，纯同步环境不行） */
    canSlice() {
      if (frameApi() && !framesSuspended()) return true;
      return hasTimers();
    }

    schedule() {
      if (this.handle !== null) return;
      const api = frameApi();
      if (api && !framesSuspended()) {
        this.timerHandle = false;
        this.handle = api.request(() => {
          this.handle = null;
          this.flush();
        });
        return;
      }
      // 后台标签页（rAF 被挂起）或没有 rAF：用 0ms 定时器继续推进，绝不让写入永远卡住
      if (hasTimers()) {
        this.timerHandle = true;
        this.handle = setTimeout(() => {
          this.handle = null;
          this.flush();
        }, 0);
        return;
      }
      this.flush();
    }

    /** 执行到预算用完为止；剩余任务留到下一帧 */
    flush() {
      if (!this.queue.length) return 0;
      const start = this.clock();
      let runs = 0;

      while (this.queue.length) {
        const task = this.queue.shift();
        try {
          task();
        } catch (err) {
          // 单个节点被框架移除属于预期情况：一次写入失败不能拖垮其余写入
          this.dropped += 1;
        }
        runs += 1;

        if (this.canSlice() && this.clock() - start >= this.budgetMs && this.queue.length) {
          this.schedule();
          break;
        }
      }

      if (runs) {
        this.writes += runs;
        this.frames += 1;
      }
      return runs;
    }

    /** 忽略预算，把队列里的任务全部同步执行（restore 前后需要确定顺序时使用） */
    flushAll() {
      let runs = 0;
      while (this.queue.length) {
        const task = this.queue.shift();
        try {
          task();
        } catch (err) {
          this.dropped += 1;
        }
        runs += 1;
      }
      if (runs) {
        this.writes += runs;
        this.frames += 1;
      }
      return runs;
    }

    /** 丢弃未执行的写入（离开页面 / 取消任务时，迟到的写入不能再落盘） */
    cancel() {
      const dropped = this.queue.length;
      this.queue.length = 0;
      if (this.handle !== null) {
        if (this.timerHandle) {
          if (hasTimers() && typeof globalThis.clearTimeout === 'function') {
            globalThis.clearTimeout(this.handle);
          }
        } else {
          const api = frameApi();
          if (api && api.cancel) api.cancel(this.handle);
        }
        this.handle = null;
      }
      this.timerHandle = false;
      this.dropped += dropped;
      return dropped;
    }

    stats() {
      return {
        name: this.name,
        pending: this.queue.length,
        writes: this.writes,
        frames: this.frames,
        dropped: this.dropped
      };
    }
  }

  CLT.pageWriter = CLT.pageWriter || {};
  CLT.pageWriter.FrameWriter = FrameWriter;
})();
