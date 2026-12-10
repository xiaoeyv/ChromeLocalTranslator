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
    return CLT.aiApi.detectorSupported();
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
      const status = await CLT.aiApi.checkDetectorAvailability();
      return toResult({ status, ready: status === 'available' });
    } catch (err) {
      return failure(err, 'availability');
    }
  }

  /**
   * 取得（或创建）检测器实例。并发调用复用同一个 Promise，避免重复下载。
   *
   * 关键：这个 Promise 是全局共享的，绝不能绑定单次划词请求的 signal。
   * 否则「新请求取代旧请求 → abort 旧 signal」会连带取消共享的创建 Promise，
   * 后一个请求复用它时就直接拿到 E_CANCELLED（浮层显示「操作已取消」）。
   * 取消只作用于单次 detect 调用；创建的兜底是超时与 dispose()。
   * @param {{onProgress?: Function, timeoutMs?: number}} [options]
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

    const task = CLT.aiApi.createDetector({
      onProgress: (loaded) => emit({ phase: 'downloading', loaded })
    })
      .then((instance) => {
        emit({ phase: 'ready', loaded: 1 });
        return instance;
      })
      .catch((err) => {
        instancePromise = null;
        // 检测器是全局单模型，没有语言对；用「语言检测」告诉用户要下载哪一个
        throw errs.toEngineError(err, 'prepare', '语言检测');
      });

    instancePromise = task;

    // create() 本身没有内建超时：卡住时整页会永远停在「检测源语言」，
    // 这里给调用方一个可控的兜底（下载路径不传 timeoutMs，允许等几分钟）
    const timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : 0;
    if (timeoutMs <= 0) return task;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          errs.create(ERROR_CODES.TIMEOUT, { stage: 'detector-create', timeoutMs }, '语言检测模型加载超时')
        );
      }, timeoutMs);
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

  async function prepare(options) {
    try {
      await ensure(options);
      return toResult({ status: 'available' });
    } catch (err) {
      return failure(err, 'prepare');
    }
  }

  /**
   * 在页面点击回调里直接创建检测模型。
   * 与 prepare() 一样不先 availability()：网页 origin 上可用性会被反指纹伪装，
   * create() 必须在用户手势的同一个任务里调用。
   */
  function prime(options) {
    try {
      if (!isSupported()) {
        return Promise.resolve(failure(errs.create(ERROR_CODES.UNSUPPORTED, { api: 'LanguageDetector' }), 'prepare'));
      }
      return ensure(options || {}).then(
        () => toResult({ status: 'available' }),
        (err) => failure(err, 'prepare')
      );
    } catch (err) {
      return Promise.resolve(failure(err, 'prepare'));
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
      const instance = await ensure(opts);
      const raw = await CLT.aiApi.detect(
        instance,
        text,
        opts.signal ? { signal: opts.signal } : undefined
      );

      const list = CLT.aiApi.normalizeDetectionResults(raw);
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

  /** 文本短于这个长度时，模型给出的低置信度没有参考价值 */
  const WEAK_MIN_CHARS = 20;

  /**
   * 把「自动检测源语言」收敛成一个可用的源语言
   *
   * 阶梯（前面的优先，越往后越保守）：
   * 1. 文字本身能判语种时先判文字；只有文字语种等于目标语言才算"已是目标语言"
   *    （文字分不出语种的拉丁/西里尔才退回目标文字占比）
   * 2. 高置信度检测结果
   * 3. 纯 ASCII → en
   * 4. 检测不可用时按文字种类兜底（假名/谚文/汉字/希腊/希伯来/阿拉伯/泰/天城文…）
   * 5. 文本足够长时采信模型首选（短文本的置信度没有意义）
   * 6. 仍无法判定 → 报错并引导手动指定源语言
   *
   * 第 4、5 步是为了不把"其实能判"的情况判死：短文本置信度天然低，
   * 但"这是中文/日文/韩文"本身就有文字学证据，不必依赖模型分数。
   */
  async function resolveSource(text, options) {
    const opts = options || {};
    const value = typeof text === 'string' ? text : '';

    // 1) 文字本身能判定语种时，以文字为准判断"是否已是目标语言"。
    //    zh / ja 共用汉字：日文段落在目标中文下会被 looksLikeTarget 误判成中文
    //    （中文段落对目标日文同理），必须先看假名再谈目标文字占比。
    const scripted = CLT.lang.scriptLanguage(value);
    if (scripted) {
      if (opts.target && CLT.lang.isSameLanguage(scripted, opts.target)) {
        return toResult({
          lang: CLT.lang.toUiCode(opts.target),
          confidence: 1,
          strategy: 'target',
          sameLanguage: true
        });
      }
    } else if (opts.target && CLT.lang.looksLikeTarget(value, opts.target)) {
      // 文字分不出语种（拉丁/西里尔）时，才退回目标文字占比启发式
      return toResult({
        lang: CLT.lang.toUiCode(opts.target),
        confidence: 1,
        strategy: 'target',
        sameLanguage: true
      });
    }

    const detection = await detect(value, opts);

    // 2) 可靠检测
    if (detection.ok && detection.data.reliable) {
      return toResult({
        lang: detection.data.lang,
        confidence: detection.data.confidence,
        strategy: 'detected'
      });
    }

    // 3) 纯 ASCII
    const ascii = /^[\x09\x0a\x0d\x20-\x7e]+$/;
    if (ascii.test(value.trim())) {
      return toResult({ lang: 'en', confidence: 0, strategy: 'ascii-fallback' });
    }

    // 4) 文字种类可判（不依赖检测模型）
    if (scripted) {
      return toResult({ lang: CLT.lang.toUiCode(scripted), confidence: 0, strategy: 'script' });
    }

    // 5) 文本够长时采信模型首选
    // 注意：detect() 在置信度不足时会把 lang 归一成 'und'，真正的首选语言在 candidates[0]，
    // 所以这里从候选里取，而不是看 lang。
    if (detection.ok) {
      const top = (detection.data.candidates || [])[0] || null;
      const weakLang =
        (top && top.lang && top.lang !== 'und' ? top.lang : null) ||
        (detection.data.lang && detection.data.lang !== 'und' ? detection.data.lang : null);

      const chars = value.replace(/\s+/g, '').length;
      if (weakLang && chars >= WEAK_MIN_CHARS) {
        return toResult({
          lang: weakLang,
          confidence: top ? top.confidence : detection.data.confidence,
          strategy: 'detected-weak'
        });
      }
    }

    // 检测本身失败（模型未下载等）优先于"判不出"
    if (!detection.ok) {
      return { ok: false, error: detection.error };
    }

    // 6) 真的判不出：例如很短的拉丁字母文本（"café" 之类），只能让用户指定
    return failure(
      errs.create(
        ERROR_CODES.PAIR_UNAVAILABLE,
        { confidence: detection.data.confidence, reason: 'unreliable-source' },
        '无法可靠识别源语言，请在设置页「翻译偏好」中手动指定源语言'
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
        CLT.aiApi.destroy(instance);
        return true;
      })
      .catch(() => false);
  }

  CLT.detector = Object.freeze({
    isSupported,
    availability,
    ensure,
    prepare,
    prime,
    detect,
    resolveSource,
    dispose
  });
})();
