/**
 * 内置 AI API 抽象中间件（无入侵 / 可审计）
 *
 * 上层业务（engine.js / detector.js / content.js）只调用 CLT.aiApi 的统一接口，
 * 不直接访问任何底层命名空间。
 *
 * 两条通道：
 * 1. modern  : Chrome 138+ 全局 Translator / LanguageDetector（官方稳定 API）
 * 2. legacy  : Chrome 138 之前 window.ai.translator / window.ai.languageDetector
 *              （实验 API，capabilities()/canTranslate()，本文件是唯一允许引用点）
 *
 * 归一化内容：availability 状态、下载进度、流式/非流式翻译、检测结果、
 * destroy() 签名、QuotaExceededError 新旧类型。
 *
 * 本层不发起任何网络请求，也不改变引擎语义。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const root = globalThis;
  const win = root.window || root;
  const AVAILABILITY = new Set(['available', 'downloadable', 'downloading', 'unavailable']);

  function isObjectLike(value) {
    return !!value && (typeof value === 'object' || typeof value === 'function');
  }

  /** 只接受真实存在的接口对象，避免占位对象误判为支持 */
  function pickGlobal(name, methods) {
    let candidate = null;
    try {
      candidate = root[name];
    } catch (err) {
      candidate = null;
    }
    if (!isObjectLike(candidate)) return null;
    for (const method of methods) {
      if (typeof candidate[method] !== 'function') return null;
    }
    return candidate;
  }

  function pickLegacy(name) {
    let legacyRoot = null;
    try {
      legacyRoot = win && win.ai;
    } catch (err) {
      legacyRoot = null;
    }
    const candidate = legacyRoot && legacyRoot[name];
    return isObjectLike(candidate) && typeof candidate.create === 'function' ? candidate : null;
  }

  /**
   * 运行时底层 API 判定：modern 优先，legacy 兜底。
   * 返回 null 表示当前浏览器没有任何可用通道。
   */
  function getRawApi() {
    const modernTranslator = pickGlobal('Translator', ['create']);
    const modernDetector = pickGlobal('LanguageDetector', ['create']);
    const legacyTranslator = pickLegacy('translator');
    const legacyDetector = pickLegacy('languageDetector');

    const Translator = modernTranslator || legacyTranslator;
    const LanguageDetector = modernDetector || legacyDetector;
    if (!Translator && !LanguageDetector) return null;

    return {
      type: modernTranslator || modernDetector ? 'modern' : 'legacy',
      Translator,
      LanguageDetector,
      modernTranslator: !!modernTranslator,
      modernDetector: !!modernDetector
    };
  }

  function translatorAPI() {
    const api = getRawApi();
    return api ? api.Translator : null;
  }

  function detectorAPI() {
    const api = getRawApi();
    return api ? api.LanguageDetector : null;
  }

  function translatorSupported() {
    return translatorAPI() !== null;
  }

  function detectorSupported() {
    return detectorAPI() !== null;
  }

  /**
   * 状态归一化：modern 枚举 + legacy capabilities()/canTranslate() 的返回值
   * 统一成 available / downloadable / downloading / unavailable。
   */
  function normalizeAvailability(value) {
    if (typeof value === 'boolean') return value ? 'available' : 'unavailable';
    if (typeof value === 'string') {
      const status = value.toLowerCase();
      if (status === 'readily' || status === 'available') return 'available';
      if (status === 'after-download' || status === 'downloadable') return 'downloadable';
      if (status === 'downloading') return 'downloading';
      if (status === 'no' || status === 'unavailable') return 'unavailable';
      return null;
    }
    if (isObjectLike(value)) {
      const candidate =
        value.status !== undefined ? value.status : value.available !== undefined ? value.available : value.availability;
      return normalizeAvailability(candidate);
    }
    return null;
  }

  /** 语言标签候选：老版本可能用区域标签、下划线或旧代码（in/iw/nb…） */
  function languageTagCandidates(tag) {
    if (typeof tag !== 'string' || !tag.trim()) return [];
    const raw = tag.trim().replace(/_/g, '-');
    const candidates = [raw, raw.toLowerCase(), raw.split('-')[0].toLowerCase()];
    if (CLT.lang && typeof CLT.lang.toApiCode === 'function') {
      const normalized = CLT.lang.toApiCode(raw);
      if (normalized) candidates.push(normalized);
    }
    return Array.from(new Set(candidates.filter(Boolean)));
  }

  /** legacy capabilities().languageAvailable 可能接受对象或两个位置参数（顺序因版本而异） */
  async function probeLanguageAvailable(caps, source, target) {
    if (!caps || typeof caps.languageAvailable !== 'function') return null;
    const sourceTags = languageTagCandidates(source);
    const targetTags = languageTagCandidates(target);
    const attempts = [];
    for (const src of sourceTags) {
      for (const tgt of targetTags) {
        attempts.push([src, tgt]);
        attempts.push([tgt, src]); // 参数顺序兜底：不反转翻译方向，只兼容 API 签名
      }
    }

    for (const args of attempts) {
      try {
        const result = await caps.languageAvailable(args[0], args[1]);
        const status = normalizeAvailability(result);
        if (status && status !== 'unavailable') return status;
      } catch (err) {
        // 换下一组候选标签继续
      }
    }
    try {
      const result = await caps.languageAvailable({ sourceLanguage: source, targetLanguage: target });
      const status = normalizeAvailability(result);
      if (status) return status;
    } catch (err) {
      // 忽略：继续走 canTranslate / caps.available
    }
    return null;
  }

  /** 进度归一化：modern e.loaded ∈ [0,1]；legacy 可能给 loaded/total 或 progress */
  function normalizeProgressLoaded(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 0;
    return number > 1 ? number / 100 : Math.min(1, Math.max(0, number));
  }

  /**
   * 检测结果归一化：老版本可能用 language/lang/locale、score/probability 字段，
   * 顺序也可能不是按置信度降序。统一成 {detectedLanguage, confidence, raw}[]。
   */
  function normalizeDetectionResults(raw) {
    let list = [];
    if (Array.isArray(raw)) list = raw;
    else if (isObjectLike(raw)) {
      list = raw.results || raw.detections || raw.languages || [];
    }
    if (!Array.isArray(list)) return [];

    const normalized = [];
    for (const item of list) {
      if (!isObjectLike(item)) continue;

      let language = item.detectedLanguage;
      if (isObjectLike(language)) language = language.language || language.code || language.tag;
      if (!language) language = item.language || item.lang || item.locale;
      if (typeof language !== 'string') continue;

      let code = language;
      if (CLT.lang && typeof CLT.lang.toApiCode === 'function') {
        code = CLT.lang.toApiCode(language) || language;
      }

      const rawConfidence =
        item.confidence !== undefined
          ? item.confidence
          : item.score !== undefined
            ? item.score
            : item.probability !== undefined
              ? item.probability
              : 0;
      const confidence = Number(rawConfidence);

      normalized.push({
        detectedLanguage: code,
        confidence: Number.isFinite(confidence) ? confidence : 0,
        raw: item
      });
    }

    normalized.sort((a, b) => b.confidence - a.confidence);
    return normalized;
  }

  /** 把 onProgress / monitor 两种调用习惯收敛成一个 monitor 回调 */
  function makeMonitor(options) {
    const opts = options || {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const externalMonitor = typeof opts.monitor === 'function' ? opts.monitor : null;

    return function monitor(rawMonitor) {
      if (externalMonitor) {
        try {
          externalMonitor(rawMonitor);
        } catch (err) {
          // 外部 monitor 失败不能影响创建
        }
      }
      if (!onProgress || !rawMonitor || typeof rawMonitor.addEventListener !== 'function') return;

      rawMonitor.addEventListener('downloadprogress', (event) => {
        let progress = 0;
        if (event && typeof event.loaded === 'number' && typeof event.total === 'number' && event.total > 0) {
          progress = event.loaded / event.total;
        } else if (event && typeof event.progress === 'number') {
          progress = event.progress;
        } else {
          progress = normalizeProgressLoaded(event && event.loaded);
        }
        onProgress(Math.min(1, Math.max(0, progress)));
      });
    };
  }

  function unwrap(instance) {
    return instance && instance.__cltRaw ? instance.__cltRaw : instance;
  }

  /**
   * 流式块累加器：上层永远拿到「增量片段」，内部保留完整文本。
   * 某些实现产出累积全量（"你" → "你好" → "你好世界"），另一些产出增量（"你"/"好"/"世界"）；
   * 这里统一成增量，避免上层拼接时重复或截断。
   */
  function createChunkAccumulator(onDelta) {
    const emit = typeof onDelta === 'function' ? onDelta : () => {};
    let full = '';

    return {
      push(chunk) {
        const text = typeof chunk === 'string' ? chunk : chunk === undefined || chunk === null ? '' : String(chunk);
        if (!text || text === full) return;

        let delta = text;
        if (full && text.startsWith(full)) {
          delta = text.slice(full.length);
        } else if (full.startsWith(text)) {
          return; // 迟到的前缀块，忽略
        }
        if (!delta) return;

        full += delta;
        emit(delta);
      },
      value() {
        return full;
      }
    };
  }

  /** 统一翻译：wrapper / raw 实例都接受；无 translate() 时降级到 translateStreaming() */
  async function translate(instance, text, options) {
    const raw = unwrap(instance);
    if (!raw) throw new Error('Translator instance is missing');
    if (typeof raw.translate === 'function') {
      return raw.translate(text, options);
    }
    if (typeof raw.translateStreaming !== 'function') {
      throw new Error('Translator instance has no translate method');
    }

    const stream = raw.translateStreaming(text, options);
    if (!stream || typeof stream.getReader !== 'function') {
      throw new Error('translateStreaming() did not return a ReadableStream');
    }

    const reader = stream.getReader();
    const accumulator = createChunkAccumulator();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        accumulator.push(chunk.value);
      }
    } finally {
      if (typeof reader.releaseLock === 'function') reader.releaseLock();
    }
    return accumulator.value();
  }

  /** 统一流式翻译：没有流式能力时平滑降级为一次 translate() */
  async function translateStreaming(instance, text, onChunk, options) {
    const emit = typeof onChunk === 'function' ? onChunk : () => {};
    const accumulator = createChunkAccumulator(emit);
    const raw = unwrap(instance);

    if (raw && typeof raw.translateStreaming === 'function') {
      const stream = raw.translateStreaming(text, options);
      if (stream && typeof stream.getReader === 'function') {
        const reader = stream.getReader();
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            accumulator.push(chunk.value);
          }
        } finally {
          if (typeof reader.releaseLock === 'function') reader.releaseLock();
        }
        return;
      }
      if (stream) {
        try {
          for await (const chunk of stream) {
            accumulator.push(chunk);
          }
          return;
        } catch (err) {
          // 不是 async iterable 时继续走降级
        }
      }
    }

    emit(await translate(raw, text, options));
  }

  async function detect(instance, text, options) {
    const raw = unwrap(instance);
    if (!raw || typeof raw.detect !== 'function') {
      throw new Error('LanguageDetector instance has no detect method');
    }
    return raw.detect(text, options);
  }

  /** destroy() 签名不一，按存在性调用并吞掉重复释放异常 */
  function destroy(instance) {
    const raw = unwrap(instance);
    if (!raw || typeof raw.destroy !== 'function') return false;
    try {
      raw.destroy();
      return true;
    } catch (err) {
      return false;
    }
  }

  const STATUS_RANK = { unavailable: 0, downloading: 1, downloadable: 2, available: 3 };

  function betterStatus(current, candidate) {
    if (!candidate) return current;
    if (!current || STATUS_RANK[candidate] > STATUS_RANK[current]) return candidate;
    return current;
  }

  /** 生成有限的语言标签组合，避免老版本区域标签/旧代码导致整页探测失败 */
  function languagePairCandidates(source, target) {
    const pairs = [];
    const sources = languageTagCandidates(source);
    const targets = languageTagCandidates(target);
    for (const src of sources) {
      for (const tgt of targets) {
        pairs.push([src, tgt]);
        if (pairs.length >= 6) return pairs;
      }
    }
    return pairs;
  }

  /** Translator 可用性：modern availability() / legacy capabilities() 或 canTranslate() */
  async function checkAvailability(sourceLanguage, targetLanguage) {
    const api = getRawApi();
    const translator = api && api.Translator;
    if (!translator) return 'unavailable';

    let result = 'unavailable';
    const pairs = languagePairCandidates(sourceLanguage, targetLanguage);

    if (api.modernTranslator && typeof translator.availability === 'function') {
      for (const [source, target] of pairs) {
        try {
          const status = normalizeAvailability(
            await translator.availability({ sourceLanguage: source, targetLanguage: target })
          );
          result = betterStatus(result, status);
        } catch (err) {
          // 老版本可能对某些标签抛错，换候选标签继续
        }
      }
      if (result !== 'unavailable') return result;
    }

    if (typeof translator.capabilities === 'function') {
      try {
        const caps = await translator.capabilities();
        const byLanguage = await probeLanguageAvailable(caps, sourceLanguage, targetLanguage);
        result = betterStatus(result, byLanguage);
        result = betterStatus(
          result,
          normalizeAvailability(caps && caps.available !== undefined ? caps.available : caps)
        );
      } catch (err) {
        // 继续尝试 canTranslate
      }
      if (result !== 'unavailable') return result;
    }

    if (typeof translator.canTranslate === 'function') {
      for (const [source, target] of pairs) {
        try {
          const viaObject = await translator.canTranslate({ sourceLanguage: source, targetLanguage: target });
          result = betterStatus(result, normalizeAvailability(viaObject));
        } catch (err) {
          // 继续尝试位置参数
        }
        try {
          const viaArgs = await translator.canTranslate(source, target);
          result = betterStatus(result, normalizeAvailability(viaArgs));
        } catch (err) {
          // 换下一组候选
        }
      }
    }

    return result === 'unavailable' ? 'unavailable' : result;
  }

  /** LanguageDetector 可用性：modern availability() / legacy capabilities() */
  async function checkDetectorAvailability(expectedInputLanguages) {
    const api = getRawApi();
    const detector = api && api.LanguageDetector;
    if (!detector) return 'unavailable';

    let result = 'unavailable';

    if (api.modernDetector && typeof detector.availability === 'function') {
      const attempts = Array.isArray(expectedInputLanguages) && expectedInputLanguages.length
        ? [{ expectedInputLanguages }, undefined]
        : [undefined];
      for (const options of attempts) {
        try {
          result = betterStatus(result, normalizeAvailability(await detector.availability(options)));
        } catch (err) {
          // 老版本可能不接受参数，退回无参调用
        }
      }
      if (result !== 'unavailable') return result;
    }

    if (typeof detector.capabilities === 'function') {
      try {
        const caps =
          Array.isArray(expectedInputLanguages) && expectedInputLanguages.length
            ? await detector.capabilities({ expectedInputLanguages })
            : await detector.capabilities();
        result = betterStatus(
          result,
          normalizeAvailability(caps && caps.available !== undefined ? caps.available : caps)
        );

        // 老版本 capabilities().languageAvailable(lang) 粒度到单个语言
        if (caps && typeof caps.languageAvailable === 'function') {
          const languages = Array.isArray(expectedInputLanguages) && expectedInputLanguages.length
            ? expectedInputLanguages
            : [];
          for (const language of languages) {
            for (const tag of languageTagCandidates(language)) {
              try {
                result = betterStatus(result, normalizeAvailability(await caps.languageAvailable(tag)));
              } catch (err) {
                // 换候选标签
              }
            }
          }
        }
      } catch (err) {
        // 继续走兜底
      }
    }

    // 有 create() 但探测接口缺失时，认为模型可下载，由用户手势阶段再确认
    return result === 'unavailable' && typeof detector.create === 'function' ? 'downloadable' : result;
  }

  /** 创建统一 Translator wrapper；上层只拿到这个 wrapper */
  async function createTranslator(options) {
    const opts = options || {};
    const api = getRawApi();
    if (!api || !api.Translator) throw new Error('E_API_NOT_SUPPORTED');

    const normalizedOptions = Object.assign({}, opts, { monitor: makeMonitor(opts) });
    let createOptions = normalizedOptions;
    if (api.type === 'legacy') {
      createOptions = {
        sourceLanguage: opts.sourceLanguage,
        targetLanguage: opts.targetLanguage,
        monitor: normalizedOptions.monitor
      };
    }
    if (opts.signal) createOptions.signal = opts.signal;

    const rawInstance = await api.Translator.create(createOptions);
    return {
      __cltRaw: rawInstance,
      async translate(text, translateOptions) {
        return translate(rawInstance, text, translateOptions);
      },
      async translateStreaming(text, onChunk, translateOptions) {
        return translateStreaming(rawInstance, text, onChunk, translateOptions);
      },
      destroy() {
        return destroy(rawInstance);
      }
    };
  }

  /** 创建统一 LanguageDetector wrapper */
  async function createDetector(options) {
    const opts = options || {};
    const api = getRawApi();
    if (!api || !api.LanguageDetector) throw new Error('E_API_NOT_SUPPORTED');

    const createOptions = Object.assign({}, opts, { monitor: makeMonitor(opts) });
    const rawInstance = await api.LanguageDetector.create(createOptions);
    return {
      __cltRaw: rawInstance,
      async detect(text, detectOptions) {
        return detect(rawInstance, text, detectOptions);
      },
      destroy() {
        return destroy(rawInstance);
      }
    };
  }

  /**
   * QuotaExceededError：modern DOMException 派生类 / 旧式 name+code / 字符串消息
   * 三种形态都识别。
   */
  function isQuotaExceededError(err) {
    if (!err) return false;

    if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'QuotaExceededError') {
      return true;
    }
    const Ctor = root.QuotaExceededError;
    if (typeof Ctor === 'function' && err instanceof Ctor) return true;
    if (err.name === 'QuotaExceededError' || err.code === 22) return true;
    return typeof err.message === 'string' && err.message.includes('QuotaExceeded');
  }

  CLT.aiApi = Object.freeze({
    AVAILABILITY,
    getRawApi,
    translatorAPI,
    detectorAPI,
    translatorSupported,
    detectorSupported,
    normalizeAvailability,
    normalizeProgressLoaded,
    normalizeDetectionResults,
    languageTagCandidates,
    createChunkAccumulator,
    checkAvailability,
    checkDetectorAvailability,
    createTranslator,
    createDetector,
    translate,
    translateStreaming,
    detect,
    destroy,
    isQuotaExceededError,
    isQuotaError: isQuotaExceededError
  });
})();
