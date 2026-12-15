/**
 * Translator 引擎门面
 *
 * 对外统一返回 { ok, data } / { ok:false, error }，不向调用方抛异常 ——
 * 这样 content.js 可以直接把 error 塞进卡片、Options 可以直接渲染进度与状态。
 *
 * 三条不变量：
 * 1. 同一语言对永远只有一个创建中的 Promise（防重复下载 / 并发冲突）；
 * 2. 所有 translate 走同一个串行队列（官方语义是顺序处理）；
 * 3. 首次下载需要用户激活，这里不伪造激活，只把 NotAllowedError 翻译成 E_NEED_USER_GESTURE。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { ERROR_CODES, LIMITS } = CLT;
  const errs = CLT.engineErrors;
  const lang = CLT.lang;

  /** pairKey -> { promise, apiSource, apiTarget } */
  const pool = new Map();

  const queue =
    CLT.queues && CLT.queues.SerialQueue
      ? new CLT.queues.SerialQueue({
          name: 'translate',
          maxPending: LIMITS.QUEUE_MAX_PENDING,
          defaultTimeoutMs: LIMITS.TRANSLATE_TIMEOUT_MS
        })
      : null;

  /**
   * 推理调度器：优先级 + 令牌桶 + 同文去重。
   * 没加载 scheduler（旧测试桩 / 极端裁剪）时退回原来的 SerialQueue。
   */
  const scheduler =
    CLT.translateScheduler && CLT.translateScheduler.TranslateScheduler
      ? new CLT.translateScheduler.TranslateScheduler({
          name: 'translate',
          concurrency: LIMITS.ENGINE_CONCURRENCY,
          maxPending: LIMITS.QUEUE_MAX_PENDING,
          defaultTimeoutMs: LIMITS.TRANSLATE_TIMEOUT_MS
        })
      : null;

  const counters = { created: 0, destroyed: 0 };

  function isSupported() {
    return CLT.aiApi.translatorSupported();
  }

  function capabilities() {
    return {
      translator: isSupported(),
      detector: CLT.aiApi.detectorSupported(),
      secureContext: window.isSecureContext !== false
    };
  }

  /** 环境层面的前置检查：不支持 / 非安全上下文，比逐个 API 报错更早、更准确 */
  function assertUsable() {
    if (window.isSecureContext === false) {
      throw errs.create(ERROR_CODES.INSECURE_CONTEXT);
    }
    if (!isSupported()) {
      throw errs.create(ERROR_CODES.UNSUPPORTED, { api: 'Translator' });
    }
  }

  /**
   * 语言对参数取键：优先 {source,target}，兼容项目 UI 契约里的 {src,tgt}。
   * 两套命名共存时，静默取到 undefined 会让用户看到"不支持的目标语言"这种误导性文案，
   * 所以这里同时接受别名，并在两者都缺失时给出明确的内参错误。
   */
  function pickLanguage(pair, key, alias) {
    if (!pair || typeof pair !== 'object') return undefined;
    if (pair[key] !== undefined && pair[key] !== null) return pair[key];
    return pair[alias];
  }

  /** 把 {source,target} 规范化成引擎可用的语言对 */
  function resolvePair(pair) {
    const target = pickLanguage(pair, 'target', 'tgt');
    const source = pickLanguage(pair, 'source', 'src');

    if (target === undefined || target === null || target === '') {
      throw errs.create(
        ERROR_CODES.BAD_REQUEST,
        { keys: pair && typeof pair === 'object' ? Object.keys(pair) : null },
        '内部调用缺少目标语言'
      );
    }

    const apiTarget = lang.toApiCode(target);
    if (!apiTarget) {
      throw errs.create(ERROR_CODES.PAIR_UNAVAILABLE, { target }, '不支持的目标语言，请更换目标语言');
    }

    if (source === undefined || source === null || source === '') {
      throw errs.create(ERROR_CODES.BAD_REQUEST, { target }, '内部调用缺少源语言');
    }

    const apiSource = lang.toApiCode(source);
    if (!apiSource) {
      throw errs.create(ERROR_CODES.BAD_REQUEST, { source }, '源语言未知或不受支持');
    }

    return {
      apiSource,
      apiTarget,
      key: lang.pairKey(apiSource, apiTarget),
      ui: { source: lang.toUiCode(apiSource), target: lang.toUiCode(apiTarget) }
    };
  }

  function ok(data) {
    return { ok: true, data };
  }

  function fail(err, context) {
    return { ok: false, error: errs.toEngineError(err, context).toJSON() };
  }

  async function availability(pair) {
    try {
      assertUsable();
      const resolved = resolvePair(pair);

      if (resolved.apiSource === resolved.apiTarget) {
        return ok({
          status: 'available',
          identity: true,
          ready: true,
          key: resolved.key,
          pair: resolved.ui
        });
      }

      const status = await CLT.aiApi.checkAvailability(resolved.apiSource, resolved.apiTarget);

      if (!CLT.aiApi.AVAILABILITY.has(status)) {
        throw errs.create(ERROR_CODES.INTERNAL, { status }, '引擎返回了未知的可用性状态');
      }

      return ok({
        status,
        identity: false,
        ready: status === 'available',
        key: resolved.key,
        pair: resolved.ui
      });
    } catch (err) {
      return fail(err, 'availability');
    }
  }

  /**
   * 取得（或开始创建）某语言对的 Translator 实例。
   * 并发调用共享同一个 Promise，因此不会重复触发下载。
   *
   * 关键：这个 Promise 放在 pool 里跨请求共享，绝不能绑定单次划词的 signal。
   * 否则「新请求取代旧请求 → abort 旧 signal」会连带取消共享的创建 Promise，
   * 后一个请求复用它时就直接拿到 E_CANCELLED（浮层显示「操作已取消」）。
   * 取消只作用于单次 translate 调用；创建的兜底是超时与 dispose()。
   */
  function ensureTranslator(pair, options) {
    const opts = options || {};
    const resolved = resolvePair(pair);
    const existing = pool.get(resolved.key);
    if (existing) {
      return { key: resolved.key, pair: resolved.ui, promise: existing.promise, reused: true };
    }

    const task = (async () => {
      assertUsable();

      const instance = await CLT.aiApi.createTranslator({
        sourceLanguage: resolved.apiSource,
        targetLanguage: resolved.apiTarget,
        signal: opts.signal,
        onProgress:
          typeof opts.onProgress === 'function'
            ? (loaded) => {
                try {
                  opts.onProgress({ phase: 'downloading', loaded, pair: resolved.ui });
                } catch (err) {
                  console.warn('[CLT] prepare onProgress 回调抛错：', err);
                }
              }
            : undefined
      });
      counters.created += 1;
      return instance;
    })().catch(async (err) => {
      // 创建失败必须把池里的占位清掉，否则后续调用会一直复用这个失败的 Promise
      pool.delete(resolved.key);

      // NotSupportedError 可能是「设备不支持这个语言对」，也可能是浏览器层面的能力被禁用
      // （如 Permissions-Policy）。再探一次 availability 只用于错误分类，
      // 不拿它当下载门禁——隐私策略会把已下载的语言对伪装成 downloadable。
      if (err && err.name === 'NotSupportedError') {
        let pairUnavailable = false;
        try {
          const probeStatus = await CLT.aiApi.checkAvailability(resolved.apiSource, resolved.apiTarget);
          pairUnavailable = probeStatus === 'unavailable';
        } catch (probeErr) {
          // 探测失败时保留原始分类，避免把浏览器级故障误报成语言对问题
        }
        if (pairUnavailable) {
          throw errs.create(
            ERROR_CODES.PAIR_UNAVAILABLE,
            { name: err.name, message: String(err.message || err), status: 'unavailable' },
            '当前设备不支持该语言对，请更换语言对'
          );
        }
      }

      // 把语言对写进 NotAllowedError 的提示：用户要下载的是这一对模型
      throw errs.toEngineError(
        err,
        'prepare',
        `${lang.label(resolved.ui.source)} → ${lang.label(resolved.ui.target)}`
      );
    });

    pool.set(resolved.key, {
      promise: task,
      apiSource: resolved.apiSource,
      apiTarget: resolved.apiTarget
    });

    // 页面内创建实例不该无限等待：卡住时清掉占位，让下一次调用可以重建
    let promise = task;
    if (Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0) {
      promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pool.delete(resolved.key);
          reject(
            errs.create(
              ERROR_CODES.TIMEOUT,
              { stage: 'create', key: resolved.key },
              '模型加载超时，请重试'
            )
          );
        }, opts.timeoutMs);

        task.then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          }
        );
      });
    }

    return { key: resolved.key, pair: resolved.ui, promise, reused: false };
  }

  /**
   * 主动准备模型（唯一需要用户激活的入口，应在 Options 的点击回调里调用）
   * @param {{source:string,target:string}} pair
   * @param {{onProgress?: (evt:{phase:string, loaded?:number, status?:string}) => void}} [options]
   */
  async function prepare(pair, options) {
    const opts = options || {};
    const emit = (payload) => {
      if (typeof opts.onProgress === 'function') {
        try {
          opts.onProgress(payload);
        } catch (err) {
          console.warn('[CLT] prepare 进度回调抛错：', err);
        }
      }
    };

    try {
      assertUsable();
      const resolved = resolvePair(pair);
      emit({ phase: 'checking', pair: resolved.ui });

      const probe = await availability(pair);
      if (!probe.ok) {
        throw errs.create(probe.error.code, probe.error.detail, probe.error.message);
      }
      emit({ phase: 'availability', status: probe.data.status, pair: resolved.ui });

      if (probe.data.status === 'unavailable') {
        throw errs.create(ERROR_CODES.PAIR_UNAVAILABLE, { key: resolved.key });
      }

      if (probe.data.identity) {
        emit({ phase: 'ready', loaded: 1 });
        return ok({ status: 'available', identity: true, key: resolved.key, pair: resolved.ui });
      }

      const entry = ensureTranslator(pair, {
        onProgress: (event) => emit(event)
      });
      await entry.promise;
      emit({ phase: 'ready', loaded: 1 });

      return ok({
        status: 'available',
        identity: false,
        key: resolved.key,
        pair: resolved.ui,
        reused: entry.reused
      });
    } catch (err) {
      return fail(err, 'prepare');
    }
  }

  /**
   * 在用户手势回调里直接创建并缓存实例。
   *
   * 与 prepare() 的关键区别：不先 await availability()。
   * Chrome 为防跨站指纹识别，会在网页 origin 上把「已下载的语言对」伪装成 downloadable，
   * 并要求 transient user activation 才能 create()。任何前置 await 都可能耗尽这段激活，
   * 所以这里同步进入 ensureTranslator()，让 create() 出现在点击回调的同一个任务里。
   * 返回 Promise 供调用方等待结果，但创建动作本身不延迟。
   */
  function prime(pair, options) {
    try {
      assertUsable();
      const resolved = resolvePair(pair);
      if (resolved.apiSource === resolved.apiTarget) {
        return Promise.resolve(
          ok({ status: 'available', identity: true, key: resolved.key, pair: resolved.ui })
        );
      }
      const entry = ensureTranslator(pair, {
        onProgress: options && typeof options.onProgress === 'function' ? options.onProgress : undefined
      });
      return entry.promise.then(
        () =>
          ok({
            status: 'available',
            identity: false,
            key: resolved.key,
            pair: resolved.ui,
            reused: entry.reused
          }),
        (err) => fail(err, 'prepare')
      );
    } catch (err) {
      return Promise.resolve(fail(err, 'prepare'));
    }
  }

  /**
   * @param {string} text
   * @param {{source:string,target:string}} pair
   * @param {{signal?:AbortSignal, timeoutMs?:number, priority?:number|string}} [options]
   *   priority: 'user' | 'visible' | 'background'（或 0/1/2）。整页翻译按"首屏/后台"分级，
   *   划词与用户主动操作走 user，永远排在后台增量前面。
   */
  async function translate(text, pair, options) {
    const opts = options || {};
    try {
      assertUsable();

      if (typeof text !== 'string') {
        throw errs.create(ERROR_CODES.BAD_REQUEST, null, '待翻译内容必须是字符串');
      }
      const value = text.trim();
      if (!value) {
        throw errs.create(ERROR_CODES.BAD_REQUEST, null, '待翻译内容为空');
      }
      if (value.length > LIMITS.MAX_TEXT_CHARS) {
        throw errs.create(ERROR_CODES.QUOTA_EXCEEDED, { length: value.length, limit: LIMITS.MAX_TEXT_CHARS });
      }

      const resolved = resolvePair(pair);
      if (resolved.apiSource === resolved.apiTarget) {
        return ok({ text: value, identity: true, key: resolved.key, pair: resolved.ui });
      }

      // 页面内 create 应该很快（模型已下载），卡住就按超时处理，避免浮层永远转圈。
      // signal 只传给本次翻译；实例创建是共享的，不能绑定单次请求。
      const entry = ensureTranslator(pair, {
        timeoutMs: Number.isInteger(opts.createTimeoutMs) ? opts.createTimeoutMs : LIMITS.CREATE_TIMEOUT_MS
      });
      const instance = await entry.promise;

      // 底层任务只接收调度器自己的 signal：调用方取消时由 waiter 层处理，
      // 多个调用方共享同一段原文时不会因为其中一个取消就打断其他人。
      const runner = (signal) =>
        CLT.aiApi.translate(instance, value, signal ? { signal } : undefined);

      let output;
      if (scheduler) {
        output = await scheduler.schedule(runner, {
          // 同文去重键：语言对 + 原文。整页里重复出现的短句只推理一次
          key: `${resolved.key}|${value}`,
          text: value,
          priority: opts.priority,
          signal: opts.signal,
          timeoutMs: opts.timeoutMs
        });
      } else {
        output = await queue.run(
          () => CLT.aiApi.translate(instance, value, opts.signal ? { signal: opts.signal } : undefined),
          { signal: opts.signal, timeoutMs: opts.timeoutMs }
        );
      }

      if (typeof output !== 'string' || !output.trim()) {
        throw errs.create(ERROR_CODES.TRANSLATE_FAILED, null, '模型返回了空结果');
      }

      return ok({ text: output, identity: false, key: resolved.key, pair: resolved.ui });
    } catch (err) {
      return fail(err, 'translate');
    }
  }

  /**
   * 运行时更新推理限流参数（Options 保存后在页面 / 划词请求里下发）。
   * 字段缺省时保持当前配置；调度器未加载时安全 no-op。
   */
  function configure(options) {
    const opts = options || {};
    const patch = {};
    if (typeof opts.rateLimitEnabled === 'boolean') patch.rateLimitEnabled = opts.rateLimitEnabled;
    if (opts.rateLimitRefill !== undefined) patch.refillPerSec = Number(opts.rateLimitRefill);
    if (opts.rateLimitCapacity !== undefined) patch.capacity = Number(opts.rateLimitCapacity);
    if (scheduler && typeof scheduler.configure === 'function' && Object.keys(patch).length) {
      scheduler.configure(patch);
    }
    return ok({ queue: scheduler && typeof scheduler.stats === 'function' ? scheduler.stats() : null });
  }

  /** 释放实例：传 pair 只释放该语言对，不传则全部释放 */
  async function dispose(pair) {
    const targets = [];

    if (pair) {
      try {
        const resolved = resolvePair(pair);
        const entry = pool.get(resolved.key);
        if (entry) targets.push([resolved.key, entry]);
      } catch (err) {
        return { ok: false, error: errs.toEngineError(err, 'prepare').toJSON() };
      }
    } else {
      for (const [key, entry] of pool.entries()) targets.push([key, entry]);
    }

    let released = 0;
    for (const [key, entry] of targets) {
      pool.delete(key);
      try {
        const instance = await entry.promise;
        CLT.aiApi.destroy(instance);
        counters.destroyed += 1;
        released += 1;
      } catch (err) {
        // 创建失败的实例本身无需销毁
      }
    }

    if (!pair && queue) queue.open();
    return ok({ released });
  }

  function stats() {
    return {
      supported: isSupported(),
      secureContext: window.isSecureContext !== false,
      pairs: Array.from(pool.keys()),
      poolSize: pool.size,
      created: counters.created,
      destroyed: counters.destroyed,
      queue: scheduler ? scheduler.stats() : queue ? queue.stats() : null
    };
  }

  CLT.engine = Object.freeze({
    isSupported,
    capabilities,
    availability,
    ensureTranslator,
    prepare,
    prime,
    translate,
    configure,
    dispose,
    stats
  });
})();
