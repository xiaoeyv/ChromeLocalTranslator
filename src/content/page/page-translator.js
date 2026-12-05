/**
 * 整页双语翻译调度器
 *
 * 三条不变量：
 * 1. **原文只读**：只在原文块旁边/末尾插入新节点，从不修改、不替换、不删除原文；
 *    因此"恢复原文"只是删除带标记的节点 + 清掉属性，不存在还原错位。
 * 2. **可中断**：所有请求共享一个 AbortSignal，恢复原文 / 页面卸载 / 重新开始都会立即中止。
 * 3. **有预算**：单元数、字符数、动态内容都有硬上限；超预算就停在 paused，而不是把标签页拖死。
 *
 * 调度策略上刻意选择「文档顺序 + 分批 yield」，而不是把全部单元一次性灌进队列：
 * 引擎本身是串行的，一次性入队只会让内存暴涨、进度不可解释。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { ERROR_CODES, LIMITS } = CLT;

  const STATUS = {
    IDLE: 'idle',
    RUNNING: 'running',
    PAUSED: 'paused',
    DONE: 'done',
    ERROR: 'error'
  };

  /** 这些错误继续翻下一页没有意义，必须整体终止并提示用户 */
  const FATAL_CODES = new Set([
    ERROR_CODES.NEED_USER_GESTURE,
    ERROR_CODES.UNSUPPORTED,
    ERROR_CODES.INSECURE_CONTEXT,
    ERROR_CODES.PAIR_UNAVAILABLE
  ]);

  function yieldToMain() {
    return new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }

  /**
   * 从元素最近的 [lang] / [xml:lang] 读取源语言，返回 UI 语义标签。
   * 支持 Shadow DOM 宿主边界；没有 lang 时返回 null，不猜。
   */
  function langFromElement(element) {
    let node = element && element.nodeType === 3 ? element.parentElement : element;
    while (node) {
      if (typeof node.getAttribute === 'function') {
        const raw = node.getAttribute('lang') || node.getAttribute('xml:lang');
        if (raw) {
          const api = CLT.lang.toApiCode(raw);
          return api ? CLT.lang.toUiCode(api) : null;
        }
      }
      node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
    }
    return null;
  }

  /** 页面语言：优先 <html lang>，其次 <body lang>；只做归一化，不做置信度判断 */
  function documentLanguage() {
    if (typeof document === 'undefined') return null;
    return langFromElement(document.documentElement) || langFromElement(document.body) || null;
  }

  /**
   * 把单元切成批次：节点数或字符数任一先到上限就切。
   * 单个单元超长时独占一批，内部再由 splitForTranslation 按句子切块——
   * 批次的职责是限制「在途请求数」，不是重新定义翻译语义。
   */
  function makeBatches(units, options) {
    const opts = options || {};
    const maxNodes = Math.max(1, Number.isInteger(opts.maxNodes) ? opts.maxNodes : LIMITS.PAGE_BATCH_MAX_NODES);
    const maxChars = Math.max(1, Number.isInteger(opts.maxChars) ? opts.maxChars : LIMITS.PAGE_BATCH_MAX_CHARS);

    const batches = [];
    let current = [];
    let chars = 0;

    for (const unit of units) {
      if (current.length && (current.length >= maxNodes || chars + unit.chars > maxChars)) {
        batches.push(current);
        current = [];
        chars = 0;
      }
      current.push(unit);
      chars += unit.chars || 0;
    }
    if (current.length) batches.push(current);
    return batches;
  }

  function emptyStats() {
    return {
      translated: 0,
      inplace: 0,
      /** placeholder 属性翻译落地数量 */
      placeholder: 0,
      skipped: 0,
      skippedSameLanguage: 0,
      failed: 0,
      cacheHits: 0,
      /** 自动模式下逐段检测/回退次数，用来核对多语言页面是否真的逐段判定 */
      unitDetected: 0,
      unitDetectFallback: 0,
      /** 译文生成了但节点已失效/无法写入：真站"看似没跑"的主要原因 */
      applySkipped: 0,
      batchFailures: 0,
      dynamicUnits: 0,
      truncated: false
    };
  }

  class PageTranslator {
    constructor() {
      this.status = STATUS.IDLE;
      /** 'bilingual' | 'immersive'：阅读区是「插译文」还是「就地换掉原文」 */
      this.mode = 'bilingual';
      this.pairInfo = { src: 'auto', tgt: 'zh-Hans' };
      this.enginePair = { source: 'auto', target: 'zh-Hans' };
      this.units = [];
      this.total = 0;
      this.totalChars = 0;
      this.processed = 0;
      this.stats = emptyStats();
      this.error = null;
      this.note = null;
      this.truncated = false;

      this.memo = new Map();
      /** 单元级源语言缓存（同一段文本只判一次，避免重复调检测器） */
      this.unitLang = new Map();
      /** 页面级检测的可信度（仅作诊断与兜底，自动模式不再据此跳过逐段判定） */
      this.sourceConfidence = 0;
      this.sourceStrategy = 'configured';
      /** 源语言为 auto 时，每个单元都重新检测；手动指定源语言时尊重用户设置 */
      this.autoSource = false;
      /** 原地替换的快照：Map<Text, {original, applied}>，restore 时逐条还原 */
      this.replacedTexts = new Map();
      /** placeholder 属性快照：Map<Element, {attr, original, applied}> */
      this.placeholderTexts = new Map();
      /** 同一快照的 WeakMap 视图：节点被框架回收时可被 GC，不阻止释放 */
      this.originalTexts = new WeakMap();
      /** 当前批次队列；cancel/restore 时 close，避免迟到任务继续写 DOM */
      this.batchQueue = null;
      /** 来自 IndexedDB 的命中（text -> translation），启动时批量预取 */
      this.prefetched = new Map();
      /** 待落库的 {text, translation}，攒够一批再写 */
      this.pendingWrites = [];
      this.cacheEnabled = true;

      this.controller = null;
      /**
       * 运行代际：每次 start/restore/cancel 都 +1。
       * 旧 run 恢复执行时发现代际不符就直接退出，绝不写 stats、绝不 finish ——
       * 否则"切换模式"时会出现在旧 run 的 finish 把 status 置为 done、把新 run 顶掉的情况。
       */
      this.runToken = 0;
      this.observer = null;
      this.dynamicTimer = null;
      /** 待处理的变更根节点（只扫这些子树，不重扫全文） */
      this.dynamicRoots = [];
      /** 主流程运行期间到达的变更：标记为待处理，finish 后补翻 */
      this.dynamicPending = false;
      this.dynamicEnabled = true;

      this.startedAt = 0;
      this.finishedAt = 0;
      this.runPromise = null;
      /** 分阶段诊断：只存计数/错误码，绝不存正文，避免把用户文本写进 DOM 属性 */
      this.diag = Object.create(null);
    }

    /* ---------- 对外 ---------- */

    getPair() {
      return { ...this.pairInfo };
    }

    snapshot() {
      const elapsed = this.startedAt ? (this.finishedAt || Date.now()) - this.startedAt : 0;
      return {
        status: this.status,
        phase: 4,
        pair: { ...this.pairInfo },
        progress: { done: this.processed, total: this.total, chars: this.totalChars },
        stats: { ...this.stats, elapsedMs: elapsed, truncated: this.truncated },
        error: this.error ? { code: this.error.code, message: this.error.message } : null,
        note: this.note,
        mode: this.mode,
        diag: { ...this.diag }
      };
    }

    /**
     * 真站诊断打点：只记录阶段计数与错误码，不记录任何原文/译文。
     * 同时写入 <html data-clt-diag>，DevTools 控制台一行即可读到最后一帧：
     *   copy(JSON.parse(document.documentElement.dataset.cltDiag))
     */
    mark(stage, payload) {
      const entry = Object.assign({ atMs: this.startedAt ? Date.now() - this.startedAt : 0 }, payload || {});
      this.diag[stage] = entry;
      console.info(`[CLT:DIAG] ${stage}`, entry);

      if (typeof document === 'undefined' || !document.documentElement) return;
      try {
        document.documentElement.setAttribute(
          'data-clt-diag',
          JSON.stringify({
            status: this.status,
            pair: this.pairInfo,
            progress: { done: this.processed, total: this.total },
            stats: this.stats,
            error: this.error ? { code: this.error.code, message: this.error.message } : null,
            note: this.note,
            frames: typeof window !== 'undefined' && window.frames ? window.frames.length : 0,
            diag: this.diag
          })
        );
      } catch (err) {
        // 诊断写入失败绝不影响翻译
      }
    }

    /**
     * 启动整页翻译：收集 + 语言判定是同步完成的，真正的翻译在后台跑，
     * 因此这里会很快返回首份快照（进度由 PAGE_STATE 轮询）。
     */
    async start(options) {
      const opts = options || {};
      const source = typeof opts.source === 'string' ? opts.source : 'auto';
      const target = typeof opts.target === 'string' ? opts.target : 'zh-Hans';
      const mode = CLT.isRenderMode(opts.mode) ? opts.mode : 'bilingual';

      if (this.status === STATUS.RUNNING) {
        if (!opts.restart) {
          return { ok: false, error: CLT.engineErrors.create(ERROR_CODES.BUSY).toJSON() };
        }
        // 切换展示模式：先彻底恢复（原文与节点都回滚），再按新模式重来
        this.restore();
      } else if (this.status !== STATUS.IDLE) {
        this.restore();
      }

      this.pairInfo = { src: source, tgt: target };
      this.enginePair = { source, target };
      this.mode = mode;
      this.dynamicEnabled = opts.dynamic !== false;
      this.cacheEnabled = opts.cache !== false;
      this.prefetched.clear();
      this.pendingWrites.length = 0;
      this.unitLang.clear();
      this.sourceConfidence = 0;
      this.sourceStrategy = 'configured';
      this.autoSource = source === 'auto';
      this.dynamicRoots.length = 0;
      this.dynamicPending = false;
      this.error = null;
      this.note = null;
      this.diag = Object.create(null);
      this.stats = emptyStats();
      this.processed = 0;
      this.finishedAt = 0;

      let collected = CLT.pageCollector.collect(document.body, {
        maxUnits: LIMITS.PAGE_MAX_UNITS,
        maxChars: LIMITS.PAGE_MAX_CHARS,
        mode
      });
      let fallbackUsed = false;
      const normalSkips = collected.skips || null;

      // 正常规则为 0 不代表页面没文字：布局启发式（隐藏/横向容器/无 rect）可能误杀。
      // 这时退回"只按文本节点"的保守收集，宁可原地替换也不报 no-units。
      if (collected.units.length === 0) {
        collected = CLT.pageCollector.collectTextFallback(document.body, {
          maxUnits: LIMITS.PAGE_MAX_UNITS,
          maxChars: LIMITS.PAGE_MAX_CHARS
        });
        fallbackUsed = true;
        if (collected.units.length) {
          console.warn('[CLT] 常规收集为 0，已启用文本节点兜底收集');
        }
      }

      this.units = collected.units;
      this.total = collected.units.length;
      this.totalChars = collected.chars;
      this.truncated = collected.truncated;
      this.stats.truncated = collected.truncated;

      console.info(
        `[CLT] 收集完成：${this.total} 段 / ${this.totalChars} 字符${this.truncated ? '（已达预算上限）' : ''}`
      );
      this.mark('collect', {
        units: this.total,
        chars: this.totalChars,
        truncated: this.truncated,
        fallbackUsed,
        skips: collected.skips || normalSkips,
        inplace: this.units.filter((unit) => unit.mode === 'inplace').length,
        block: this.units.filter((unit) => unit.mode !== 'inplace').length,
        frames: typeof window !== 'undefined' && window.frames ? window.frames.length : 0
      });

      if (this.total === 0) {
        this.status = STATUS.DONE;
        this.note = 'no-units';
        this.finishedAt = Date.now();
        this.mark('early-exit', { reason: 'no-units' });
        return { ok: true, data: this.snapshot() };
      }

      // 快路径：**每一段**都已是目标语言，才整页不翻。
      // 只要还夹着一段外语，就必须继续走（按单元逐段判定），不能因为样本是中文就整页放弃。
      const targetLike = this.units.filter((unit) => CLT.lang.looksLikeTarget(unit.text, target));
      // 再加一层「没有明确外语文字」：纯汉字占比≥0.2 的日文段落也会被 looksLikeTarget
      // 判成中文，早退会把整页日文误判为「已是目标语言」而什么都不翻。
      if (targetLike.length === this.units.length && !this.hasForeignUnits(target)) {
        this.status = STATUS.DONE;
        this.note = 'same-language';
        this.finishedAt = Date.now();
        this.mark('early-exit', { reason: 'same-language', targetLike: targetLike.length });
        return { ok: true, data: this.snapshot() };
      }

      CLT.pageStyles.inject();

      // 首份快照必须立刻返回：Popup 的 PAGE_START 只有 10s 超时。
      // 源语言检测（可能要下载/加载检测模型）放到后台 run() 里做，
      // 否则检测一卡住，Popup 超时后不再轮询，页面明明在跑却显示「毫无反应」。
      this.controller = new AbortController();
      this.status = STATUS.RUNNING;
      this.startedAt = Date.now();
      this.runToken += 1;
      this.runPromise = this.run(this.runToken, source);

      return { ok: true, data: this.snapshot() };
    }

    /** 中止当前任务（不清理已插入的译文） */
    cancel() {
      // 作废代际：在途的 run 恢复后会自行退出，不会再写统计或 finish
      this.runToken += 1;
      if (this.batchQueue) {
        this.batchQueue.close();
        this.batchQueue = null;
      }
      if (this.controller) {
        try {
          this.controller.abort();
        } catch (err) {
          // 忽略
        }
        this.controller = null;
      }
      this.disconnectObserver();
      if (this.status === STATUS.RUNNING) this.status = STATUS.IDLE;
    }

    /** 恢复原文：还原原地替换的文本 → 删插入节点 → 清标记 → 去样式 → 断开监听 */
    restore() {
      this.cancel();

      // 1) 先还原被原地替换的文本节点（同一行里可能同时存在"改文本"和"插节点"两种痕迹）
      let restoredText = 0;
      let skippedText = 0;

      for (const [node, record] of this.replacedTexts) {
        try {
          if (!node || !node.isConnected) {
            skippedText += 1; // 框架重渲染后节点已失效，没什么可还原的
            continue;
          }
          if (node.nodeValue !== record.applied) {
            skippedText += 1; // 页面自己改过，不能覆盖用户看到的新内容
            continue;
          }
          node.nodeValue = record.original;
          restoredText += 1;
        } catch (err) {
          skippedText += 1;
        }
      }
      this.replacedTexts.clear();

      // 1b) 还原 placeholder 属性：只认我们写进去的译文，页面/用户改过的不覆盖
      let restoredPlaceholders = 0;
      let skippedPlaceholders = 0;
      for (const [element, record] of this.placeholderTexts) {
        try {
          if (!element || !element.isConnected) {
            skippedPlaceholders += 1;
            continue;
          }
          const current = element.getAttribute(record.attr);
          if (current !== record.applied && current !== record.original) {
            skippedPlaceholders += 1; // 框架或用户写了新 placeholder，保留新内容
            continue;
          }
          element.setAttribute(record.attr, record.original);
          restoredPlaceholders += 1;
        } catch (err) {
          skippedPlaceholders += 1;
        }
      }
      this.placeholderTexts.clear();

      // 2) 再删除双语插入节点；两条选择器都跑一遍：
      //    正常情况靠 data-clt，万一页面框架把属性剥掉了，还有 .clt-tr 类名兜底
      let removed = 0;
      const deepAll = (selector) => CLT.domRules.queryAllDeep(document, selector);
      const translatedNodes = new Set([
        ...deepAll('[data-clt="tr"]'),
        ...deepAll('.clt-tr')
      ]);
      for (const node of translatedNodes) {
        node.remove();
        removed += 1;
      }

      for (const element of deepAll('[data-clt-state]')) {
        element.removeAttribute('data-clt-state');
      }
      CLT.pageStyles.remove();
      this.originalTexts = new WeakMap();

      this.lastRestore = {
        removed,
        restoredText,
        skippedText,
        restoredPlaceholders,
        skippedPlaceholders
      };
      if (skippedText || skippedPlaceholders) {
        console.warn(
          `[CLT] 恢复原文时跳过 ${skippedText} 处文本替换、${skippedPlaceholders} 处 placeholder（节点失效或页面已改写）`
        );
      }
      console.info(
        `[CLT] 恢复原文：移除 ${removed} 个译文节点，还原 ${restoredText} 处文本、${restoredPlaceholders} 处 placeholder`
      );

      removed += restoredText + restoredPlaceholders;

      this.units = [];
      this.prefetched.clear();
      this.pendingWrites.length = 0;
      this.total = 0;
      this.totalChars = 0;
      this.processed = 0;
      this.stats = emptyStats();
      this.truncated = false;
      this.error = null;
      this.note = null;
      this.status = STATUS.IDLE;
      this.startedAt = 0;
      this.finishedAt = 0;
      this.runPromise = null;

      return removed;
    }

    /* ---------- 内部：主循环 ---------- */

    /**
     * 取样：只取"不是目标语言"的单元做源语言判定
     * 混合页面里如果拿中文段落当样本，会把整页判成中文，外语段落就永远翻不了。
     */
    sampleText(target) {
      const parts = [];
      let chars = 0;

      // 先取长文本：电商/SPA 的首屏导航常是英文品牌词（"Download App"、"Sign in"），
      // 按文档顺序取样会把整页判成 en；正文长段才是源语言的可靠证据。
      const eligible = this.units.filter((unit) => !CLT.lang.looksLikeTarget(unit.text, target));
      const longUnits = eligible.filter((unit) => unit.text.length >= 120);
      const shortUnits = eligible.filter((unit) => unit.text.length < 120);

      for (const unit of longUnits.concat(shortUnits)) {
        if (chars >= 500) break;
        parts.push(unit.text);
        chars += unit.text.length;
      }

      // 兜底：全都像目标语言时退回全文取样（此时上层已走同样的快路径，正常不会到这里）
      if (!parts.length) {
        for (const unit of this.units) {
          if (chars >= 500) break;
          parts.push(unit.text);
          chars += unit.text.length;
        }
      }

      return parts.join(' ').slice(0, 600);
    }

    /**
     * 页面里是否存在"明确属于别的文字"的单元
     * 目标是中文这类文字可判的语言时，凡不是目标文字的都算外语；
     * 目标是拉丁语系时，只能靠"明显是另一种文字"（如中文单元）来判断。
     */
    hasForeignUnits(target) {
      const targetScript = CLT.lang.scriptedTarget(target);

      return this.units.some((unit) => {
        const scripted = CLT.lang.scriptLanguage(unit.text);
        if (scripted) return !CLT.lang.isSameLanguage(scripted, target);
        return !!targetScript && !CLT.lang.looksLikeTarget(unit.text, target);
      });
    }

    /**
     * 单元级源语言：返回 null 表示"这段已经是目标语言，直接跳过"。
     *
     * 自动模式不再用模型置信度，只读 HTML lang：
     * 单元最近的 [lang] 优先，其次是 <html lang>/<body lang>，都没有才用页面级结论。
     */
    async resolveUnitSource(unit) {
      const target = this.pairInfo.tgt;
      const text = unit.text;

      if (CLT.lang.looksLikeTarget(text, target)) return null;

      const scripted = CLT.lang.scriptLanguage(text);
      if (scripted) {
        return CLT.lang.isSameLanguage(scripted, target) ? null : CLT.lang.toUiCode(scripted);
      }

      if (this.unitLang.has(text)) return this.unitLang.get(text);

      const pageSource = this.pairInfo.src;
      const usablePageSource =
        pageSource && pageSource !== 'auto' && !CLT.lang.isSameLanguage(pageSource, target)
          ? pageSource
          : null;

      // 手动指定源语言时尊重用户选择
      if (!this.autoSource) return usablePageSource;

      // 自动模式只读 HTML lang：最近 [lang] 优先，避免模型置信度误判。
      const htmlLang = langFromElement(unit.el || unit.node);
      let resolved = usablePageSource;
      if (htmlLang) {
        resolved = CLT.lang.isSameLanguage(htmlLang, target) ? null : htmlLang;
        this.stats.unitDetected += 1;
      } else {
        this.stats.unitDetectFallback += 1;
      }

      this.unitLang.set(text, resolved);
      return resolved;
    }

    async run(token, source) {
      const stale = () => token !== this.runToken;
      const signal = this.controller ? this.controller.signal : undefined;

      try {
        // 1) 源语言判定：优先 HTML lang，完全确定，不读置信度。
        //    只有页面没写 lang 时才回退到旧的文本检测，避免完全不可用。
        let resolvedSource = source;
        if (source === 'auto') {
          const htmlLang = documentLanguage();
          if (htmlLang) {
            resolvedSource = htmlLang;
            this.sourceStrategy = 'html-lang';
            this.sourceConfidence = 1;
          } else {
            const detection = await CLT.detector.resolveSource(this.sampleText(this.pairInfo.tgt), {
              target: this.pairInfo.tgt,
              signal,
              timeoutMs: LIMITS.PAGE_DETECT_TIMEOUT_MS
            });
            if (stale()) return;
            if (!detection.ok) {
              throw CLT.engineErrors.create(detection.error.code, detection.error.detail, detection.error.message);
            }
            resolvedSource = detection.data.lang;
            this.sourceStrategy = `fallback:${detection.data.strategy || 'detected'}`;
            this.sourceConfidence = Number(detection.data.confidence) || 0;
          }
        } else {
          this.sourceStrategy = 'configured';
          this.sourceConfidence = 1;
        }

        // 两套命名各司其职：pairInfo 是 UI 契约，enginePair 是引擎入参
        this.pairInfo = { src: resolvedSource, tgt: this.pairInfo.tgt };
        this.enginePair = { source: resolvedSource, target: this.pairInfo.tgt };
        this.mark('resolve', {
          source: resolvedSource,
          strategy: this.sourceStrategy,
          confidence: this.sourceConfidence
        });

        // 观察器提前启动：长任务期间框架重绘也能把译文贴回去（finish() 里再启动就太晚了）
        this.startObserver();

        if (
          CLT.lang.isSameLanguage(resolvedSource, this.pairInfo.tgt) &&
          !this.hasForeignUnits(this.pairInfo.tgt)
        ) {
          this.status = STATUS.DONE;
          this.note = 'same-language';
          this.finishedAt = Date.now();
          this.mark('early-exit', { reason: 'same-language-after-resolve' });
          return;
        }

        // 2) 缓存预取 + 可视区优先
        if (this.cacheEnabled) await this.prefetchCache(this.units);
        if (stale()) return;

        const ordered = await this.orderByViewport();
        if (stale()) return;

        // 3) 分批调度：每批 ≤20 单元 / ≤1000 字符，批间并发上限 3，
        //    单批超时只放弃该批，其余批次继续。
        const batches = makeBatches(ordered, {
          maxNodes: LIMITS.PAGE_BATCH_MAX_NODES,
          maxChars: LIMITS.PAGE_BATCH_MAX_CHARS
        });
        this.batchQueue = new CLT.queues.LimitedQueue({
          name: 'page-batch',
          concurrency: LIMITS.PAGE_BATCH_CONCURRENCY,
          maxPending: batches.length,
          defaultTimeoutMs: LIMITS.PAGE_BATCH_TIMEOUT_MS
        });
        this.mark('batch', {
          count: batches.length,
          units: ordered.length,
          concurrency: LIMITS.PAGE_BATCH_CONCURRENCY
        });

        const jobs = batches.map((batch, index) => {
          const progress = { done: 0 };
          return this.batchQueue
            .run(() => this.runBatch(batch, token, progress), {
              signal,
              timeoutMs: LIMITS.PAGE_BATCH_TIMEOUT_MS
            })
            .catch((err) => this.onBatchError(batch, progress, err, token, index));
        });
        await Promise.all(jobs);
        this.batchQueue = null;
        this.mark('apply', {
          translated: this.stats.translated,
          cacheHits: this.stats.cacheHits,
          placeholder: this.stats.placeholder,
          skipped: this.stats.skipped,
          failed: this.stats.failed,
          applySkipped: this.stats.applySkipped,
          batchFailures: this.stats.batchFailures
        });
      } catch (err) {
        if (stale() || (err && err.code === ERROR_CODES.CANCELLED)) return;
        this.fail(err);
        return;
      }

      if (stale() || this.status !== STATUS.RUNNING) return;
      this.finish();
    }

    /** 单批：批内保持文档顺序串行，避免同一段落组被并发改写 */
    async runBatch(batch, token, progress) {
      for (const unit of batch) {
        if (token !== this.runToken || this.status !== STATUS.RUNNING) return;
        if (!this.controller || this.controller.signal.aborted) return;

        await this.translateUnit(unit, token);
        progress.done += 1;
        this.processed += 1;

        if (this.processed % LIMITS.PAGE_YIELD_EVERY === 0) await yieldToMain();
      }
    }

    /** 批次失败隔离：只有致命错误整体终止；超时/普通失败记为 failed 后继续 */
    onBatchError(batch, progress, err, token, index) {
      if (token !== this.runToken || (err && err.code === ERROR_CODES.CANCELLED)) return;

      const code = err && err.code;
      const message = err && err.message ? err.message : String(err || '');
      if (FATAL_CODES.has(code)) {
        this.mark('batch-error', { index: index + 1, code, message, fatal: true });
        this.fail(err);
        if (this.controller) this.controller.abort();
        return;
      }

      const pending = Math.max(0, batch.length - progress.done);
      this.stats.failed += pending;
      this.stats.batchFailures += 1;
      this.processed += pending;
      this.mark('batch-error', { index: index + 1, code, message, pending });
      console.warn(`[CLT] 第 ${index + 1} 批翻译失败（${pending} 段未处理）：`, code || err);
    }

    finish() {
      const accounted =
        this.stats.translated +
        this.stats.cacheHits +
        this.stats.skipped +
        this.stats.failed +
        this.stats.applySkipped;

      // 防御：收集到了单元却一段都没处理，说明流程在某处空转，绝不能报"完成"
      if (this.total > 0 && this.processed === 0) {
        this.status = STATUS.ERROR;
        this.error = CLT.engineErrors.create(
          ERROR_CODES.INTERNAL,
          { total: this.total, accounted },
          '翻译流程未启动（未处理任何段落）'
        );
        this.finishedAt = Date.now();
        console.warn('[CLT] 整页翻译异常：收集到', this.total, '段但未处理任何段落');
        return;
      }

      if (accounted < this.processed) {
        console.warn(
          '[CLT] 段落统计不一致：processed =',
          this.processed,
          'accounted =',
          accounted,
          this.stats
        );
      }

      const visible = this.stats.translated + this.stats.cacheHits;
      const reason = this.truncated
        ? 'budget-exceeded'
        : visible === 0 && this.stats.batchFailures > 0
          ? 'batch-failed'
          : visible === 0 && this.stats.failed > 0
            ? 'all-failed'
            : visible === 0 && this.stats.applySkipped > 0
              ? 'no-apply'
              : visible === 0 && this.stats.skipped > 0
                ? 'all-skipped'
                : null;

      this.status = this.truncated ? STATUS.PAUSED : STATUS.DONE;
      this.note = reason;
      this.finishedAt = Date.now();
      this.mark('finish', {
        status: this.status,
        note: reason,
        visible,
        skipped: this.stats.skipped,
        failed: this.stats.failed,
        applySkipped: this.stats.applySkipped,
        batchFailures: this.stats.batchFailures
      });
      this.flushWrites();
      this.startObserver();

      // 主流程期间到达的变更被挂起了，这里补翻（旧实现直接丢弃，内容就永久漏翻）
      if (this.dynamicPending && this.dynamicRoots.length) this.scheduleDynamic(0);

      console.info(
        `[CLT] 整页翻译结束：推理 ${this.stats.translated} 段（原地替换 ${this.stats.inplace} 处）· 缓存 ${this.stats.cacheHits} 段 · 跳过 ${this.stats.skipped} 段 · 失败 ${this.stats.failed} 段`
      );
    }

    fail(err) {
      const normalized = CLT.engineErrors.isEngineError(err)
        ? err
        : CLT.engineErrors.toEngineError(err, 'translate');
      this.status = STATUS.ERROR;
      this.error = normalized;
      this.finishedAt = Date.now();
      this.mark('fatal', { code: normalized.code, message: normalized.message });
    }

    /** 可视区优先：先翻当前屏幕上/附近的内容，其余按文档顺序补齐 */
    async orderByViewport() {
      if (this.units.length < 8 || typeof IntersectionObserver === 'undefined') {
        return this.units.slice();
      }

      const visible = new Set();
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) visible.add(entry.target);
          }
        },
        { rootMargin: '250px 0px' }
      );

      for (const unit of this.units) {
        if (unit.el && unit.el.isConnected) observer.observe(unit.el);
      }

      await new Promise((resolve) => {
        setTimeout(resolve, 80);
      });
      observer.disconnect();

      if (visible.size === 0) return this.units.slice();

      const first = [];
      const rest = [];
      for (const unit of this.units) {
        (visible.has(unit.el) ? first : rest).push(unit);
      }
      return first.concat(rest);
    }

    /* ---------- 内部：单元级 ---------- */

    /**
     * 框架在收集与落盘之间换掉了 Text 节点时，尝试在仍存活的父元素里按原文找回同一段。
     * 真站 SPA 里这是"inference 成功但页面没变化"的高频原因。
     */
    rebindInPlaceNode(unit) {
      const node = unit.node;
      if (node && node.isConnected && node.parentElement) return true;
      const parent = unit.el;
      if (!parent || !parent.isConnected) return false;

      const wanted = CLT.domRules.normalizeText(unit.text);
      const children = parent.childNodes || [];
      for (let i = 0; i < children.length; i += 1) {
        const candidate = children[i];
        if (candidate.nodeType !== 3) continue;
        if (CLT.domRules.normalizeText(candidate.nodeValue || '') !== wanted) continue;
        unit.node = candidate;
        return true;
      }
      return false;
    }

    /** 原地替换的前置检查：节点还活着、且没被我们替换过 */
    canReplaceInPlace(unit) {
      if (!this.rebindInPlaceNode(unit)) return false;
      const node = unit.node;
      if (!node || node.nodeType !== 3) return false;
      if (!node.isConnected) return false;
      if (!node.parentElement) return false;
      if (this.replacedTexts.has(node)) return false;
      return true;
    }

    async translateUnit(unit, token) {
      if (unit.mode === 'placeholder') {
        const element = unit.el;
        const attr = unit.attr || 'placeholder';
        const current = element && typeof element.getAttribute === 'function' ? element.getAttribute(attr) : null;
        const snapshot = element ? this.placeholderTexts.get(element) : null;
        if (
          !element ||
          !element.isConnected ||
          current === null ||
          (current !== unit.text && !(snapshot && current === snapshot.applied))
        ) {
          this.stats.skipped += 1;
          return;
        }
      } else if (unit.mode === 'inplace') {
        if (!this.canReplaceInPlace(unit)) {
          this.stats.skipped += 1;
          return;
        }
      } else {
        const element = unit.el;
        if (!element || !element.isConnected) {
          this.stats.skipped += 1;
          return;
        }
        if (element.hasAttribute('data-clt-state')) {
          this.stats.skipped += 1;
          return;
        }
      }

      // 逐段判定：已是目标语言的跳过，外语段落用它自己的源语言翻译
      const unitSource = await this.resolveUnitSource(unit);
      if (!unitSource) {
        this.stats.skipped += 1;
        this.stats.skippedSameLanguage += 1;
        return;
      }

      const key = `${this.pairInfo.tgt}|${unit.text}`;
      if (this.memo.has(key)) {
        if (this.applyTranslation(unit, this.memo.get(key))) this.stats.cacheHits += 1;
        return;
      }

      // 跨会话缓存命中：直接复用译文，不进队列
      const persisted = this.cacheEnabled ? this.prefetched.get(unit.text) : undefined;
      if (persisted) {
        this.prefetched.delete(unit.text);
        this.remember(key, persisted);
        if (this.applyTranslation(unit, persisted)) this.stats.cacheHits += 1;
        return;
      }

      let output;
      try {
        output = await this.translateText(unit.text, unitSource);
      } catch (err) {
        const code = err && err.code;
        if (FATAL_CODES.has(code) || code === ERROR_CODES.CANCELLED) throw err;
        this.stats.failed += 1;
        return;
      }

      // 恢复原文 / 页面卸载 / 切换模式可能发生在 await 期间：此时绝不能再插入新节点，
      // 否则"已恢复"的页面上会残留一个迟到的译文块。
      if (token !== this.runToken || !this.controller || this.controller.signal.aborted) {
        throw CLT.engineErrors.create(ERROR_CODES.CANCELLED);
      }

      if (!output) {
        this.stats.failed += 1;
        return;
      }

      this.remember(key, output);
      const applied = this.applyTranslation(unit, output);
      if (applied) {
        this.stats.translated += 1;
        if (unit.mode === 'placeholder') this.stats.placeholder += 1;
        else if (unit.mode === 'inplace') this.stats.inplace += 1;
        await this.queueWrite(unit.text, output);
      }
      // 未落地不逐条 console.warn：SPA 上这类失效可能成百上千，会刷屏并掩盖真正的问题。
      // 计数已进 stats.applySkipped，诊断出口 diag.apply / finish.note=no-apply 都能看到。
    }

    /* ---------- 内部：缓存 ---------- */

    async prefetchCache(units) {
      const texts = [];
      for (const unit of units) {
        if (unit && unit.text) texts.push(unit.text);
      }
      if (!texts.length) return;

      const result = await CLT.cacheClient.getMany(
        this.enginePair.source,
        this.enginePair.target,
        texts
      );
      if (!result.ok) return;

      const hitCount = Object.keys(result.hits).length;
      for (const text of Object.keys(result.hits)) {
        this.prefetched.set(text, result.hits[text]);
      }
      if (hitCount) console.info(`[CLT] 缓存命中 ${hitCount}/${texts.length} 段，跳过推理`);
    }

    async queueWrite(text, translation) {
      if (!this.cacheEnabled || !text || !translation) return;
      this.pendingWrites.push({ text, translation });
      if (this.pendingWrites.length >= 10) await this.flushWrites();
    }

    async flushWrites() {
      if (!this.pendingWrites.length) return;
      const entries = this.pendingWrites.splice(0, this.pendingWrites.length);
      try {
        await CLT.cacheClient.putMany(this.enginePair.source, this.enginePair.target, entries);
      } catch (err) {
        // 缓存写入失败不影响翻译结果，静默丢弃这一批
      }
    }

    /** 超长段落按句子切分后串行翻译，再拼回去 */
    async translateText(text, source) {
      const chunks = CLT.domRules.splitForTranslation(text, LIMITS.PAGE_CHUNK_CHARS);
      const parts = [];
      // 混合页面里每段可能有自己的源语言，不能统一用页面级语言对
      const pair = {
        source: source || this.enginePair.source,
        target: this.pairInfo.tgt
      };

      for (const chunk of chunks) {
        const result = await CLT.engine.translate(chunk, pair, {
          signal: this.controller ? this.controller.signal : undefined
        });
        if (!result.ok) {
          throw CLT.engineErrors.create(result.error.code, result.error.detail, result.error.message);
        }
        parts.push(result.data.text);
      }

      return parts.join(' ').trim();
    }

    remember(key, value) {
      this.memo.set(key, value);
      while (this.memo.size > LIMITS.PAGE_MEMO_LIMIT) {
        const oldest = this.memo.keys().next().value;
        this.memo.delete(oldest);
      }
    }

    /** @returns {boolean} 是否真正改到了页面可见文本/属性 */
    applyTranslation(unit, translation) {
      if (unit.mode === 'placeholder') {
        return this.applyPlaceholder(unit, translation);
      }
      if (unit.mode === 'inplace') {
        return this.applyInPlace(unit, translation);
      }

      const element = unit.el;
      if (!element || !element.isConnected) {
        this.stats.applySkipped += 1;
        return false;
      }

      const node = document.createElement('span');
      node.className = 'clt-tr';
      node.setAttribute('data-clt', 'tr');
      node.setAttribute('data-clt-for', unit.id);
      const langTag = CLT.lang.toApiCode(this.pairInfo.tgt);
      if (langTag) node.setAttribute('lang', langTag);
      // 只写文本，永不使用 innerHTML：模型输出必须视为不可信内容
      node.textContent = translation;
      CLT.pageStyles.ensureForNode(element);

      if (unit.mode === 'inside') {
        node.setAttribute('data-clt-mode', 'inside');
        element.appendChild(node);
      } else {
        const next = element.nextElementSibling;
        if (next && next.getAttribute('data-clt-for') === unit.id) return true;
        const parent = element.parentNode;
        if (!parent) {
          this.stats.applySkipped += 1;
          return false;
        }
        parent.insertBefore(node, element.nextSibling);
      }

      element.setAttribute('data-clt-state', 'done');
      return true;
    }

    /**
     * placeholder 属性替换：只改属性，不碰 value、事件、DOM 结构。
     * 快照里记录原文，restore 只回滚到我们写进去的译文，不覆盖框架/用户的新值。
     */
    applyPlaceholder(unit, translation) {
      const element = unit.el;
      const attr = unit.attr || 'placeholder';
      if (
        !element ||
        !element.isConnected ||
        typeof element.getAttribute !== 'function' ||
        typeof element.setAttribute !== 'function'
      ) {
        this.stats.applySkipped += 1;
        return false;
      }
      if (this.placeholderTexts.has(element)) return true;

      const current = element.getAttribute(attr);
      if (current === null || (current !== unit.text && current !== translation)) {
        this.stats.applySkipped += 1;
        return false;
      }
      if (!translation || translation === unit.text) {
        this.stats.applySkipped += 1;
        return false;
      }

      element.setAttribute(attr, translation);
      this.placeholderTexts.set(element, { attr, original: unit.text, applied: translation });
      return true;
    }

    /**
     * 原地替换：只写 textNode.nodeValue，外层元素、事件、样式一律不动。
     * 两份快照：WeakMap 供 O(1) 查原文且不阻止 GC；Map 供 restore 遍历精确回滚。
     */
    applyInPlace(unit, translation) {
      const node = unit.node;

      if (!node || !node.isConnected) {
        this.stats.applySkipped += 1;
        return false;
      }
      // 可能在上一次 apply 与本次之间被重新绑定；先再确认一次
      if (!this.rebindInPlaceNode(unit)) {
        this.stats.applySkipped += 1;
        return false;
      }
      const target = unit.node;
      if (this.replacedTexts.has(target)) return true;

      const original = typeof target.nodeValue === 'string' ? target.nodeValue : '';
      if (!translation || original === translation) {
        this.stats.applySkipped += 1;
        return false;
      }

      this.originalTexts.set(target, original);
      this.replacedTexts.set(target, { original, applied: translation });
      target.nodeValue = translation;
      return true;
    }

    /* ---------- 内部：动态内容 ---------- */

    startObserver() {
      // 即使关闭动态内容，也要监听 characterData 才能挡住框架把译文写回原文
      if (typeof MutationObserver === 'undefined' || !document.body) return;
      if (this.observer) return;

      this.observer = new MutationObserver((records) => {
        this.onMutations(records);
      });
      // attributes 只监听 placeholder：SPA 框架常把属性写回原文，需要即时贴回译文
      const options = {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['placeholder']
      };
      this.observer.observe(document.body, options);

      // MutationObserver 不跨 Shadow 边界：组件内的文本覆写要单独挂观察器
      for (const root of CLT.domRules.allRenderRoots(document)) {
        if (root !== document && root.nodeType === 11 && typeof root.childNodes !== 'undefined') {
          this.observer.observe(root, options);
        }
      }
    }

    disconnectObserver() {
      if (this.observer) {
        this.observer.disconnect();
        this.observer = null;
      }
      if (this.dynamicTimer) {
        clearTimeout(this.dynamicTimer);
        this.dynamicTimer = null;
      }
      this.dynamicRoots.length = 0;
      this.dynamicPending = false;
    }

    onMutations(records) {
      let changed = false;

      for (const record of records) {
        // 框架把 textContent 写回原文时，节点还在、只是内容被覆盖。
        // 只认「原文 → 我们改过的节点」这一种情况，不覆盖用户/框架真正的新内容。
        if (record.type === 'characterData') {
          const snapshot = this.replacedTexts.get(record.target);
          if (snapshot && record.target.nodeValue === snapshot.original) {
            record.target.nodeValue = snapshot.applied;
          }
          continue;
        }

        // 框架把 placeholder 写回原文时贴回译文；写了新值则保留新值，不覆盖用户/框架
        if (record.type === 'attributes') {
          if (record.attributeName !== 'placeholder') continue;
          const snapshot = this.placeholderTexts.get(record.target);
          if (snapshot && record.target.getAttribute(snapshot.attr) === snapshot.original) {
            record.target.setAttribute(snapshot.attr, snapshot.applied);
          }
          continue;
        }

        for (const node of record.addedNodes) {
          // 元素节点直接作为根；纯文本节点用它的父元素——
          // 框架常用 `el.textContent = '...'` 更新内容，此时 addedNodes 里只有 Text，
          // 老实现直接 `nodeType !== 1` 跳过，这类更新永远不会被翻译。
          const root =
            node.nodeType === 1 ? node : node.nodeType === 3 ? node.parentElement : null;
          if (!root) continue;
          if (this.isOurNode(root)) continue; // 自己插入的节点会触发 mutation，排除掉避免自激
          if (this.addDynamicRoot(root)) changed = true;
        }
      }

      if (!changed) return;
      // 关闭动态内容时仍记录变更根（便于诊断），但不触发补翻
      if (this.dynamicEnabled) this.scheduleDynamic();
    }

    /** 译文节点 / 已处理块：都不是"新内容" */
    isOurNode(node) {
      if (!node || node.nodeType !== 1) return false;
      if (typeof node.closest === 'function') {
        try {
          if (node.closest('[data-clt]')) return true;
        } catch (err) {
          // 忽略选择器异常，退回属性判断
        }
      }
      return (
        typeof node.hasAttribute === 'function' &&
        (node.hasAttribute('data-clt') || node.hasAttribute('data-clt-state'))
      );
    }

    /** 维护待处理根节点列表：去掉祖先/后代重复，并限制数量防止无限增长 */
    addDynamicRoot(root) {
      if (!root || !root.isConnected) return false;

      for (let i = this.dynamicRoots.length - 1; i >= 0; i -= 1) {
        const existing = this.dynamicRoots[i];
        if (existing === root) return false;
        const existingContainsRoot =
          typeof existing.contains === 'function' && existing.contains(root);
        if (existingContainsRoot) return false;
        const rootContainsExisting =
          typeof root.contains === 'function' && root.contains(existing);
        if (rootContainsExisting) this.dynamicRoots.splice(i, 1);
      }

      this.dynamicRoots.push(root);
      if (this.dynamicRoots.length > LIMITS.PAGE_DYNAMIC_MAX_ROOTS) {
        this.dynamicRoots.splice(0, this.dynamicRoots.length - LIMITS.PAGE_DYNAMIC_MAX_ROOTS);
      }
      return true;
    }

    scheduleDynamic(delay) {
      if (this.dynamicTimer) clearTimeout(this.dynamicTimer);
      this.dynamicTimer = setTimeout(
        () => {
          this.dynamicTimer = null;
          this.translateDynamic();
        },
        Number.isInteger(delay) ? delay : 400
      );
    }

    /**
     * 翻译动态新增内容
     *
     * 只扫描**发生变化的子树**，不再全文重扫：
     * 旧实现是 `collect(document.body, { maxUnits: remaining })`，而沉浸式下原地替换不留标记，
     * 已翻译的段落会被重新收集并占满 maxUnits 窗口 —— 新内容通常在页面底部，
     * 于是永远轮不到、永远不翻译。这是"有时候动态内容不翻译"的主因。
     */
    async translateDynamic() {
      if (!this.dynamicRoots.length) return;

      // 主流程还在跑：保留根节点，等 finish() 之后再处理（旧实现直接 return 且不重试，内容就此丢失）
      if (this.status !== STATUS.DONE && this.status !== STATUS.PAUSED) {
        this.dynamicPending = true;
        return;
      }

      const remaining = LIMITS.PAGE_DYNAMIC_MAX_UNITS - this.stats.dynamicUnits;
      if (remaining <= 0) {
        this.dynamicRoots.length = 0;
        this.dynamicPending = false;
        if (this.note !== 'dynamic-budget') {
          this.note = 'dynamic-budget';
          console.info('[CLT] 动态内容已达上限，后续新增内容不再翻译');
        }
        return;
      }

      const roots = this.dynamicRoots.splice(0, this.dynamicRoots.length);
      this.dynamicPending = false;

      if (!this.controller || this.controller.signal.aborted) {
        this.controller = new AbortController();
      }

      const collectedUnits = [];
      for (const root of roots) {
        if (!root || !root.isConnected) continue;
        if (CLT.domRules.shouldSkipElement(root)) continue;

        const collected = CLT.pageCollector.collect(root, {
          maxUnits: remaining - collectedUnits.length,
          maxChars: 20000,
          // 必须带上当前模式：漏传会退回 collector 的默认值 bilingual，
          // 于是沉浸式页面里新插入的内容仍然冒出 .clt-tr 块（节点混搭）。
          mode: this.mode
        });
        collectedUnits.push(...collected.units);
        if (collectedUnits.length >= remaining) break;
      }

      const fresh = collectedUnits.filter((unit) => {
        if (unit.mode === 'inplace') return !this.replacedTexts.has(unit.node);
        return !(unit.el && unit.el.hasAttribute('data-clt-state'));
      });
      if (!fresh.length) return;

      if (this.cacheEnabled) await this.prefetchCache(fresh);

      let handled = 0;
      for (const unit of fresh) {
        if (!this.controller || this.controller.signal.aborted) return;
        if (handled >= remaining) break;

        const skippedBefore = this.stats.skipped;
        try {
          await this.translateUnit(unit, this.runToken);
        } catch (err) {
          return;
        }

        // 只统计真正处理过的单元：被跳过的（已翻译/同语言）不该消耗动态预算
        if (this.stats.skipped === skippedBefore) {
          handled += 1;
          this.stats.dynamicUnits += 1;
          this.total += 1;
          this.processed += 1;
        }
        await yieldToMain();
      }
    }
  }

  CLT.content = CLT.content || {};
  CLT.content.PageTranslator = PageTranslator;
  CLT.content.PAGE_STATUS = STATUS;
})();
