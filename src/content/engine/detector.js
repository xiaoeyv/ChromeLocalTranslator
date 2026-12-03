/**
 * LanguageDetector 封装
 *
 * 与 Translator 不同，检测器没有语言对，全局一个实例即可；
 * 但它的模型同样可能需要下载，因此 create() 也可能需要用户激活。
 *
 * 检测结果不可靠是常态（官方明确警告短文本准确率很低），
 * 所以这里只把「高置信度」当作结果，其余一律降级处理，绝不猜测。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { ERROR_CODES, LIMITS } = CLT;
  const errs = CLT.engineErrors;

  let instancePromise = null;

  function isSupported() {
    return typeof LanguageDetector !== 'undefined';
  }

  function toResult(result, error) {
    return error ? { ok: false, error } : { ok: true, data: result };
  }

  function failure(err, context) {
    return { ok: false, error: errs.toEngineError(err, context || 'detect').toJSON() };
  }

  async function availability() {
    if (!isSupported()) {
      return failure(errs.create(ERROR_CODES.UNSUPPORTED, { api: 'LanguageDetector' }), 'availability');
    }
    try {
      const status = await LanguageDetector.availability();
      return toResult({ status, ready: status === 'available' });
    } catch (err) {
      return failure(err, 'availability');
    }
  }

  /**
   * 取得（或创建）检测器实例。并发调用复用同一个 Promise，避免重复下载。
   * @param {{onProgress?: (evt:{phase:string, loaded:number}) => void}} [options]
   */
  function ensure(options) {
    const opts = options || {};
    if (!isSupported()) {
      return Promise.reject(errs.create(ERROR_CODES.UNSUPPORTED, { api: 'LanguageDetector' }));
    }
    if (instancePromise) return instancePromise;

    const emit = (payload) => {
      if (typeof opts.onProgress === 'function') {
        try {
          opts.onProgress(payload);
        } catch (err) {
          console.warn('[CLT] detect onProgress 回调抛错：', err);
        }
      }
    };

    instancePromise = LanguageDetector.create({
      monitor(monitor) {
        monitor.addEventListener('downloadprogress', (event) => {
          emit({ phase: 'downloading', loaded: Number(event.loaded) || 0 });
        });
      }
    })
      .then((instance) => {
        emit({ phase: 'ready', loaded: 1 });
        return instance;
      })
      .catch((err) => {
        instancePromise = null;
        throw errs.toEngineError(err, 'prepare');
      });

    return instancePromise;
  }

  async function prepare(options) {
    try {
      await ensure(options);
      return toResult({ status: 'available' });
    } catch (err) {
      return failure(err, 'prepare');
    }
  }

  /**
   * @param {string} text
   * @param {{signal?: AbortSignal, minConfidence?: number}} [options]
   * @returns {Promise<{ok:true,data:{lang:string,raw:string,confidence:number,candidates:Array,reliable:boolean}}|{ok:false,error:object}>}
   */
  async function detect(text, options) {
    const opts = options || {};
    if (typeof text !== 'string' || !text.trim()) {
      return failure(errs.create(ERROR_CODES.BAD_REQUEST, null, '待检测文本为空'), 'detect');
    }

    try {
      const instance = await ensure();
      const raw = await instance.detect(text, opts.signal ? { signal: opts.signal } : undefined);

      const list = Array.isArray(raw) ? raw : [];
      const candidates = list.slice(0, 3).map((item) => ({
        raw: String(item.detectedLanguage || 'und'),
        lang: CLT.lang.toUiCode(item.detectedLanguage),
        confidence: Number(item.confidence) || 0
      }));

      const top = candidates[0];
      const threshold =
        typeof opts.minConfidence === 'number' ? opts.minConfidence : LIMITS.DETECT_MIN_CONFIDENCE;

      if (!top || top.confidence < threshold || top.lang === 'und') {
        return toResult({
          lang: 'und',
          raw: top ? top.raw : 'und',
          confidence: top ? top.confidence : 0,
          candidates,
          reliable: false
        });
      }

      return toResult({
        lang: top.lang,
        raw: top.raw,
        confidence: top.confidence,
        candidates,
        reliable: true
      });
    } catch (err) {
      return failure(err, 'detect');
    }
  }

  /**
   * 把「自动检测源语言」收敛成一个可用的源语言。
   * 策略（按顺序）：可靠检测 → ASCII 兜底判 en → 报错，绝不瞎猜非 ASCII 文本。
   */
  async function resolveSource(text, options) {
    const opts = options || {};
    const detection = await detect(text, opts);

    if (detection.ok && detection.data.reliable) {
      return toResult({
        lang: detection.data.lang,
        confidence: detection.data.confidence,
        strategy: 'detected'
      });
    }

    const ascii = /^[\x09\x0a\x0d\x20-\x7e]+$/;
    if (typeof text === 'string' && ascii.test(text.trim())) {
      return toResult({ lang: 'en', confidence: 0, strategy: 'ascii-fallback' });
    }

    if (!detection.ok) {
      return { ok: false, error: detection.error };
    }

    return failure(
      errs.create(
        ERROR_CODES.PAIR_UNAVAILABLE,
        { confidence: detection.data.confidence },
        '无法可靠识别源语言，请在设置中手动指定源语言'
      ),
      'detect'
    );
  }

  function dispose() {
    const pending = instancePromise;
    instancePromise = null;
    if (!pending) return Promise.resolve(false);
    return pending
      .then((instance) => {
        try {
          if (instance && typeof instance.destroy === 'function') instance.destroy();
        } catch (err) {
          console.warn('[CLT] 检测器销毁失败：', err);
        }
        return true;
      })
      .catch(() => false);
  }

  CLT.detector = Object.freeze({
    isSupported,
    availability,
    ensure,
    prepare,
    detect,
    resolveSource,
    dispose
  });
})();
