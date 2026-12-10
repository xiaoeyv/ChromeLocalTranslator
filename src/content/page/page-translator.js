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

  /**
   * 这些错误继续翻下一页没有意义，必须整体终止并提示用户。
   * NEED_USER_GESTURE 不在其中：缺模型只让对应用户单元跳过，记入 missingModels 后继续，
   * 最后由 Popup 汇总展示并一键下载，避免第一段就中断整页。
   */
  const FATAL_CODES = new Set([
    ERROR_CODES.UNSUPPORTED,
    ERROR_CODES.INSECURE_CONTEXT,
    ERROR_CODES.PAIR_UNAVAILABLE
  ]);

  function yieldToMain() {
    return new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }

  /** 路由层按帧数分摊预算可能给出任意正整数；非法值一律回落到全局上限 */
  function positiveInt(value, fallback) {
    return Number.isInteger(value) && value > 0 ? value : fallback;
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

  /**
   * 单元对应的观测元素：块/属性单元用 el，原地替换回退到文本节点的父元素。
   * IntersectionObserver 只能 observe 元素，拿不到元素时该单元只能走立即翻译。
   */
  function unitElement(unit) {
    if (!unit) return null;
    if (unit.el && unit.el.nodeType === 1) return unit.el;
    const node = unit.node;
    return node && node.parentElement ? node.parentElement : null;
  }

  function emptyStats() {
    return {
      translated: 0,
      inplace: 0,
      /** placeholder 属性翻译落地数量 */
      placeholder: 0,
      /** title / alt / aria-* 等属性翻译落地数量 */
      attribute: 0,
      skipped: 0,
      skippedSameLanguage: 0,
      failed: 0,
      /** 因模型未下载而跳过的单元数（与 missingModels 的去重条目区分） */
      missingModelUnits: 0,
      cacheHits: 0,
      /** 自动模式下逐段检测/回退次数，用来核对多语言页面是否真的逐段判定 */
      unitDetected: 0,
      unitDetectFallback: 0,
      /** 译文生成了但节点已失效/无法写入：真站"看似没跑"的主要原因 */
      applySkipped: 0,
      batchFailures: 0,
      dynamicUnits: 0,
      /** 短句合并：实际合并的组数 / 通过合并请求翻译的单元数 / 合并失败退回逐段次数 */
      mergeGroups: 0,
      mergedUnits: 0,
      mergeFallbacks: 0,
      truncated: false
    };
  }

  class PageTranslator {
    constructor() {
      this.status = STATUS.IDLE;
      /** 'bilingual' | 'immersive'：阅读区是「插译文」还是「就地换掉原文」 */
      this.mode = CLT.DEFAULT_SETTINGS.defaultMode;
      /** 本次运行的预算：多帧时由 SW 按可达帧数分摊，单帧时等于全局上限 */
      this.maxUnits = LIMITS.PAGE_MAX_UNITS;
      this.maxChars = LIMITS.PAGE_MAX_CHARS;
      this.maxDynamicUnits = LIMITS.PAGE_DYNAMIC_MAX_UNITS;
      /** 短句合并：相邻 block/inside 短单元合并成一次请求（可被 start({merge:false}) 关闭） */
      this.mergeEnabled = LIMITS.ENGINE_MERGE_SHORT_UNITS !== false;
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
      /** 本次运行遇到的缺失模型：key -> {kind,source,target,label}，跨单元自动去重 */
      this.missingModels = new Map();
      /** Chrome 在网页 origin 上要求用户手势才能 create()，首次遇到时提示用户在页面点一下 */
      this.needsPageActivation = false;
      this.activationNode = null;
      this.activationBusy = false;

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
      /** 属性快照：Map<Element, Map<attr, {original, applied}>> */
      this.attributeTexts = new Map();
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
      /** 第一笔待处理变更的时间，用于给防抖设置最大等待 */
      this.dynamicFirstQueuedAt = 0;
      this.dynamicEnabled = true;

      this.startedAt = 0;
      this.finishedAt = 0;
      this.runPromise = null;
      /** 分阶段诊断：只存计数/错误码，绝不存正文，避免把用户文本写进 DOM 属性 */
      this.diag = Object.create(null);

      /* ---------- 视口懒加载 ---------- */
      /** 是否进入懒加载调度（首屏之外还有单元且环境支持 IntersectionObserver） */
      this.lazyEnabled = false;
      this.lazyObserver = null;
      /** 仍在等待进入视口的单元（Set 去重 + 计数） */
      this.lazyUnits = new Set();
      /** 观测目标 → 单元数组（一个元素可能承载多个单元，如同时有 title 与正文） */
      this.lazyByElement = new Map();
      /** 已进入视口、等待成批的单元 */
      this.lazyQueueUnits = [];
      this.lazyWaiting = 0;
      this.lazyQueued = 0;
      this.lazyQueue = null;
      this.lazyRunning = false;
      this.lazyTimer = null;
      /** 主流程还在跑时滚进来的单元：等 finish() 再统一开闸，避免和首屏批次抢引擎 */
      this.lazyDeferred = false;
      this.lazyRuns = 0;

      /* ---------- DOM 写入帧预算 ---------- */
      /** 批量插入/删除按 10ms/帧 分片；无 rAF 时 canDefer=false，走同步直写 */
      this.writer = CLT.pageWriter
        ? new CLT.pageWriter.FrameWriter({
            name: 'page-write',
            budgetMs: LIMITS.PAGE_WRITE_FRAME_BUDGET_MS
          })
        : null;
      /** restore 已排队但还没执行的译文节点：防止连续两次 restore 重复计数 */
      this.pendingRemoval = new WeakSet();
      /** 被 takeRecords() 提前清掉的自激变更条数（诊断用） */
      this.selfRecords = 0;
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
        progress: {
          done: this.processed,
          total: this.total,
          chars: this.totalChars,
          /**
           * 懒加载待办：仍在等待滚入视口 + 已入队未完成的单元数。
           * 全部处理完回到 0；非懒加载路径恒为 0，旧的 Popup 逻辑不受影响。
           */
          pending: this.lazyWaiting + this.lazyQueued
        },
        stats: { ...this.stats, elapsedMs: elapsed, truncated: this.truncated },
        error: this.error ? { code: this.error.code, message: this.error.message } : null,
        missingModels: Array.from(this.missingModels.values()),
        needsPageActivation: this.needsPageActivation,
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
            missingModels: Array.from(this.missingModels.values()),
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
      const mode = CLT.isRenderMode(opts.mode) ? opts.mode : CLT.DEFAULT_SETTINGS.defaultMode;
      this.maxUnits = positiveInt(opts.maxUnits, LIMITS.PAGE_MAX_UNITS);
      this.maxChars = positiveInt(opts.maxChars, LIMITS.PAGE_MAX_CHARS);
      this.maxDynamicUnits = positiveInt(opts.maxDynamicUnits, LIMITS.PAGE_DYNAMIC_MAX_UNITS);
      // 短句合并默认开启；测试或排障可用 start({ merge: false }) 关闭
      this.mergeEnabled = opts.merge !== false && LIMITS.ENGINE_MERGE_SHORT_UNITS !== false;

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
      this.dynamicFirstQueuedAt = 0;
      this.resetLazy();
      this.error = null;
      this.note = null;
      this.diag = Object.create(null);
      this.stats = emptyStats();
      this.missingModels.clear();
      this.needsPageActivation = false;
      this.hideActivationHint();
      this.processed = 0;
      this.finishedAt = 0;

      let collected = CLT.pageCollector.collect(document.body, {
        maxUnits: this.maxUnits,
        maxChars: this.maxChars,
        mode
      });
      let fallbackUsed = false;
      const normalSkips = collected.skips || null;

      // 正常规则为 0 不代表页面没文字：布局启发式（隐藏/横向容器/无 rect）可能误杀。
      // 这时退回"只按文本节点"的保守收集，宁可原地替换也不报 no-units。
      if (collected.units.length === 0) {
        collected = CLT.pageCollector.collectTextFallback(document.body, {
          maxUnits: this.maxUnits,
          maxChars: this.maxChars
        });
        fallbackUsed = true;
        if (collected.units.length) {
          // 这是预期内的降级路径，不是错误：用普通信息日志，避免 DevTools 里显示成警告。
          console.info('[CLT] 常规收集为 0，已启用文本节点兜底收集');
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

      // 早退（no-units / same-language）也必须先挂上观察器：
      // SPA 常在点击翻译之后才渲染正文，旧实现只在 run() 里启动观察器，
      // 这两条早退路径导致后续内容永远不会被补翻。
      this.startObserver();

      if (this.total === 0) {
        this.status = STATUS.DONE;
        this.note = 'no-units';
        this.finishedAt = Date.now();
        this.mark('early-exit', { reason: 'no-units' });
        return { ok: true, data: this.snapshot() };
      }

      // 快路径：**每一段**都已是目标语言，才整页不翻。
      // 只要还夹着一段外语，就必须继续走（按单元逐段判定），不能因为样本是中文就整页放弃。
      // 整句连译单元按片段判定：长中文段里夹一个短英文链接，整段占比会掩盖外语片段。
      const targetLike = this.units.filter((unit) => this.unitIsTargetLike(unit, target));
      // 再加一层「没有明确外语文字」：looksLikeTarget 只看目标文字占比，
      // 必须排除「中文页面里夹日文/韩文」这种整页被同语言早退的情况。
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
      // 视口懒加载：断开观察器、清空未翻队列；在途批次靠 runToken/abort 自行退出
      this.disconnectLazy();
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

      // 1b) 还原属性（placeholder / title / alt / aria-*）：只认我们写进去的译文，
      //     页面/用户改过的不覆盖
      let restoredAttributes = 0;
      let skippedAttributes = 0;
      for (const [element, records] of this.attributeTexts) {
        for (const [attr, record] of records) {
          try {
            if (!element || !element.isConnected) {
              skippedAttributes += 1;
              continue;
            }
            const current = element.getAttribute(attr);
            if (current !== record.applied && current !== record.original) {
              skippedAttributes += 1; // 框架或用户写了新值，保留新内容
              continue;
            }
            element.setAttribute(attr, record.original);
            restoredAttributes += 1;
          } catch (err) {
            skippedAttributes += 1;
          }
        }
      }
      this.attributeTexts.clear();

      // 2) 再删除双语插入节点；两条选择器都跑一遍：
      //    正常情况靠 data-clt，万一页面框架把属性剥掉了，还有 .clt-tr 类名兜底
      const deepAll = (selector) => CLT.domRules.queryAllDeep(document, selector);
      const translatedNodes = new Set([
        ...deepAll('[data-clt="tr"]'),
        ...deepAll('.clt-tr')
      ]);
      const nodes = [];
      for (const node of translatedNodes) {
        // 连续两次 restore 时，已在队列里的节点不重复计数
        if (this.pendingRemoval.has(node)) continue;
        this.pendingRemoval.add(node);
        nodes.push(node);
      }
      let removed = nodes.length;

      const commitRemoval = () => {
        for (const node of nodes) {
          try {
            node.remove();
          } catch (err) {
            // 框架已经移除过：忽略
          }
          this.pendingRemoval.delete(node);
        }
        CLT.pageStyles.remove();
      };

      // 大批量删除按帧预算分片（Google Gx 同款）；无 rAF 或节点很少时同步提交
      if (this.writer && this.writer.canDefer && nodes.length >= LIMITS.PAGE_WRITE_BULK_MIN) {
        this.writer.push(commitRemoval);
      } else {
        commitRemoval();
      }

      for (const element of deepAll('[data-clt-state]')) {
        element.removeAttribute('data-clt-state');
      }
      this.originalTexts = new WeakMap();

      this.lastRestore = {
        removed,
        restoredText,
        skippedText,
        restoredAttributes,
        skippedAttributes
      };
      if (skippedText || skippedAttributes) {
        // SPA 重绘导致节点失效是预期情况：跳过是为了不覆盖页面新内容，不是错误。
        console.info(
          `[CLT] 恢复原文时跳过 ${skippedText} 处文本替换、${skippedAttributes} 处属性（节点失效或页面已改写）`
        );
      }
      console.info(
        `[CLT] 恢复原文：移除 ${removed} 个译文节点，还原 ${restoredText} 处文本、${restoredAttributes} 处属性`
      );

      removed += restoredText + restoredAttributes;

      this.units = [];
      this.prefetched.clear();
      this.pendingWrites.length = 0;
      this.lazyEnabled = false;
      this.total = 0;
      this.totalChars = 0;
      this.processed = 0;
      this.stats = emptyStats();
      this.missingModels.clear();
      this.truncated = false;
      this.error = null;
      this.note = null;
      this.status = STATUS.IDLE;
      this.needsPageActivation = false;
      this.hideActivationHint();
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
     * 单元是否整体已是目标语言。
     * 整句连译单元要求每个片段都是目标语言——否则"长中文段 + 短英文链接"会因为
     * 汉字占比高而被误判成整段中文，链接永远不进模型。
     */
    unitIsTargetLike(unit, target) {
      if (unit.mode === 'inplace-run') {
        const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
        return items.length > 0 && items.every((item) => CLT.lang.looksLikeTarget(item.text, target));
      }
      return CLT.lang.looksLikeTarget(unit.text, target);
    }

    /**
     * 页面里是否存在"明确属于别的文字"的单元
     * 目标是中文这类文字可判的语言时，凡不是目标文字的都算外语；
     * 目标是拉丁语系时，只能靠"明显是另一种文字"（如中文单元）来判断。
     */
    hasForeignUnits(target) {
      const targetScript = CLT.lang.scriptedTarget(target);
      const isForeignText = (text) => {
        const scripted = CLT.lang.scriptLanguage(text);
        if (scripted) return !CLT.lang.isSameLanguage(scripted, target);
        return !!targetScript && !CLT.lang.looksLikeTarget(text, target);
      };

      return this.units.some((unit) => {
        if (unit.mode === 'inplace-run') {
          const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
          return items.some((item) => isForeignText(item.text));
        }
        return isForeignText(unit.text);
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

      // 先判文字语种：zh / ja 共用汉字，日文段落（含假名）不能被目标中文的
      // 文字占比启发式判成"已是目标语言"，反向同理。
      //
      // 块级单元优先用「自身直接文本」：<a> 里的大段外语会把整段汉字占比稀释
      // （Reddit 混排段落：整段 0.25、去掉链接后 0.95），否则同一组同级 <p>
      // 会一个按中文跳过、一个按 <html lang> 的英文送翻。
      const element = unit.el || null;
      // 只对“整块”单元做自身文本探测：inplace 单元只代表一个文本节点，
      // inplace-group 是控件区短标签（链接文字往往就是全部语义），都不能排除内联文字。
      const useOwnText =
        !!element &&
        unit.mode !== 'inplace' &&
        unit.mode !== 'inplace-group' &&
        unit.mode !== 'inplace-run' &&
        unit.mode !== 'attribute' &&
        unit.mode !== 'placeholder';
      const ownText = useOwnText ? CLT.domRules.ownTextOf(element) : '';
      const scripted =
        (ownText ? CLT.lang.scriptLanguage(ownText) : null) || CLT.lang.scriptLanguage(text);
      if (scripted) {
        return CLT.lang.isSameLanguage(scripted, target) ? null : CLT.lang.toUiCode(scripted);
      }

      if (CLT.lang.looksLikeTarget(text, target)) return null;

      // 同一段文本在不同 [lang] 上下文里可能属于不同语言，缓存键必须带上下文
      const htmlLang = langFromElement(unit.el || unit.node);
      const cacheKey = `${htmlLang || ''}|${text}`;
      if (this.unitLang.has(cacheKey)) return this.unitLang.get(cacheKey);

      const pageSource = this.pairInfo.src;
      const usablePageSource =
        pageSource && pageSource !== 'auto' && !CLT.lang.isSameLanguage(pageSource, target)
          ? pageSource
          : null;

      // 手动指定源语言时尊重用户选择
      if (!this.autoSource) return usablePageSource;

      // 自动模式只读 HTML lang：最近 [lang] 优先，避免模型置信度误判。
      let resolved = usablePageSource;
      if (htmlLang) {
        resolved = CLT.lang.isSameLanguage(htmlLang, target) ? null : htmlLang;
        this.stats.unitDetected += 1;
      } else {
        this.stats.unitDetectFallback += 1;
      }

      this.unitLang.set(cacheKey, resolved);
      return resolved;
    }

    /**
     * 单元源语言只判定一次：预取、短句合并规划、真正翻译都会用到，
     * 重复调用会把 unitDetected / unitDetectFallback 统计放大，也白白多跑判定。
     */
    async getUnitSource(unit) {
      if (unit && unit.__cltSourceResolved) return unit.__cltSource;
      const source = await this.resolveUnitSource(unit);
      if (unit && typeof unit === 'object') {
        unit.__cltSourceResolved = true;
        unit.__cltSource = source;
      }
      return source;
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
              if (detection.error.code === ERROR_CODES.NEED_USER_GESTURE) {
                // 检测模型没下载：记下来交给 Popup 汇总，不中断整页。
                // 有 [lang] 的单元仍会在 resolveUnitSource 里按标签翻译。
                this.recordMissingModel({ kind: 'detector' });
                this.sourceStrategy = 'fallback:detector-missing';
                this.sourceConfidence = 0;
              } else {
                throw CLT.engineErrors.create(detection.error.code, detection.error.detail, detection.error.message);
              }
            } else {
              resolvedSource = detection.data.lang;
              this.sourceStrategy = `fallback:${detection.data.strategy || 'detected'}`;
              this.sourceConfidence = Number(detection.data.confidence) || 0;
            }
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

        // 2) 视口调度 + 缓存预取
        //    首屏（含 200px 预取边界）与页眉/导航立即翻译；其余单元挂 IntersectionObserver，
        //    滚动接近视口时才按批入队。没有 IntersectionObserver 时 planViewport 返回全量，
        //    走改造前的顺序翻译路径（Node 测试桩、旧内核都保持原行为）。
        const plan = await this.planViewport();
        if (stale()) return;

        const ordered = plan.eager;
        this.lazyEnabled = plan.lazy.length > 0;
        if (this.lazyEnabled) {
          // 观测不到的元素立刻翻译，避免"既不在首屏、也没进观察器"的静默漏翻
          const unobserved = this.observeLazyUnits(plan.lazy);
          if (unobserved.length) ordered.push(...unobserved);
          if (this.lazyWaiting === 0) {
            this.lazyEnabled = false;
            this.disconnectLazy();
          }
        }

        if (this.cacheEnabled) await this.prefetchCache(ordered);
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
          attribute: this.stats.attribute,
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
      const lazy = !!(progress && progress.lazy);
      // 首屏/用户主动触发的批次优先级高于懒加载与动态补翻
      const priority = lazy ? 'background' : 'visible';

      // 短句合并只在这批内进行：相邻短单元共用一个请求，失败时自动退回逐单元
      const groups = await this.planMergeGroups(batch);
      const groupOf = new Map();
      for (const group of groups) {
        for (const unit of group.units) groupOf.set(unit, group);
      }
      const handledGroups = new Set();

      for (const unit of batch) {
        if (token !== this.runToken) return;
        // 主流程只认 running；懒加载批次发生在 finish() 之后，done/paused 都允许继续
        if (lazy) {
          if (this.status !== STATUS.DONE && this.status !== STATUS.PAUSED) return;
        } else if (this.status !== STATUS.RUNNING) {
          return;
        }
        if (!this.controller || this.controller.signal.aborted) return;

        const group = groupOf.get(unit);
        if (group) {
          if (handledGroups.has(group)) continue;
          handledGroups.add(group);
          await this.translateGroup(group, token, priority);
          progress.done += group.units.length;
          this.processed += group.units.length;
          if (lazy) this.lazyQueued = Math.max(0, this.lazyQueued - group.units.length);
        } else {
          await this.translateUnit(unit, token, priority);
          progress.done += 1;
          this.processed += 1;
          if (lazy) this.lazyQueued = Math.max(0, this.lazyQueued - 1);
        }

        if (this.processed % LIMITS.PAGE_YIELD_EVERY === 0) await yieldToMain();
      }
    }

    /* ---------- 短句合并 ---------- */

    isMergeCandidate(unit) {
      if (!unit || typeof unit.text !== 'string') return false;
      // sibling = 块级兄弟插入，inside = 只能在容器末尾插入；两者都是阅读区段落
      if (unit.mode !== 'sibling' && unit.mode !== 'inside') return false;
      if (!unit.text || unit.text.length > LIMITS.ENGINE_MERGE_UNIT_CHARS) return false;
      const element = unit.el;
      if (!element || element.isConnected === false) return false;
      if (typeof element.hasAttribute === 'function' && element.hasAttribute('data-clt-state')) {
        return false;
      }
      return true;
    }

    /** 命中页内记忆或跨会话缓存的单元不参与合并：逐段路径会直接复用，合并只会白跑一次推理 */
    hasCachedUnit(unit, source) {
      const memoKey = `${source}|${this.pairInfo.tgt}|${unit.text}`;
      const memo = this.memo.get(memoKey);
      if (memo && memo.trim() !== unit.text.trim()) return true;
      if (this.cacheEnabled && this.prefetched.has(`${source}|${unit.text}`)) return true;
      return false;
    }

    /**
     * 把批内相邻的短单元分组成合并请求。
     *
     * 约束：同一源语言、每组 ≤4 个单元 / ≤600 字符、每个单元 ≤80 字符。
     * 只处理阅读区（block/inside）；控件区、属性、整句连译保持原路径，
     * 因为它们的失败隔离/缓存粒度比"少一次请求"更重要。
     */
    async planMergeGroups(batch) {
      if (!this.mergeEnabled || !batch || batch.length < 2) return [];

      const maxUnits = LIMITS.ENGINE_MERGE_MAX_UNITS;
      const maxChars = LIMITS.ENGINE_MERGE_MAX_CHARS;
      const groups = [];
      const seenTexts = new Set();
      let current = [];
      let currentSource = null;
      let chars = 0;

      const flush = () => {
        if (current.length >= 2) groups.push({ units: current, source: currentSource });
        current = [];
        currentSource = null;
        chars = 0;
      };

      for (const unit of batch) {
        // 批内重复文本交给逐段路径：第一份翻译后记忆立刻生效，第二份直接命中缓存。
        // 若把它们一起合并，反而会让同一段文本被模型翻译两次。
        const repeated = seenTexts.has(unit.text);
        seenTexts.add(unit.text);

        if (repeated || !this.isMergeCandidate(unit)) {
          flush();
          continue;
        }

        const source = await this.getUnitSource(unit);
        if (!source || this.hasMissingPair(source, this.pairInfo.tgt) || this.hasCachedUnit(unit, source)) {
          flush();
          continue;
        }
        if (current.length && source !== currentSource) flush();
        if (current.length >= maxUnits) flush();
        if (current.length && chars + unit.text.length > maxChars) flush();

        current.push(unit);
        currentSource = source;
        chars += unit.text.length;
      }
      flush();

      if (groups.length) {
        this.mark('merge', {
          groups: groups.length,
          units: groups.reduce((sum, group) => sum + group.units.length, 0)
        });
      }
      return groups;
    }

    /**
     * 合并翻译：用一个请求翻多段短文本，再按分隔占位符切回各单元。
     * 任何结构异常（占位符丢失/重复、片段为空）都退回逐单元翻译，
     * 保证"一段失败只影响一段"的既有语义不被合并破坏。
     */
    async translateGroup(group, token, priority) {
      const units = group.units;
      const source = group.source;
      const separators = [];
      let merged = units[0].text;

      for (let i = 1; i < units.length; i += 1) {
        const separator = CLT.domRules.makeRunSeparator(i);
        separators.push(separator);
        merged += ` ${separator} ${units[i].text}`;
      }

      let output;
      try {
        output = await this.translateText(merged, source, priority);
      } catch (err) {
        const code = err && err.code;
        if (code === ERROR_CODES.CANCELLED || FATAL_CODES.has(code)) throw err;
        if (code === ERROR_CODES.NEED_USER_GESTURE) {
          this.skipForMissingModel({ kind: 'pair', source, target: this.pairInfo.tgt });
          // skipForMissingModel 只记了 1 段，剩下的合并单元也要计入
          this.stats.missingModelUnits += units.length - 1;
          return;
        }
        this.stats.mergeFallbacks += 1;
        for (const unit of units) await this.translateUnit(unit, token, priority);
        return;
      }

      if (token !== this.runToken || !this.controller || this.controller.signal.aborted) {
        throw CLT.engineErrors.create(ERROR_CODES.CANCELLED);
      }

      const parts = CLT.domRules.splitByPlaceholders(output, separators);
      if (!parts || parts.length !== units.length || parts.some((part) => !part.trim())) {
        this.stats.mergeFallbacks += 1;
        for (const unit of units) await this.translateUnit(unit, token, priority);
        return;
      }

      this.stats.mergeGroups += 1;
      for (let i = 0; i < units.length; i += 1) {
        await this.commitUnitOutput(units[i], parts[i].trim(), source, token, priority);
        this.stats.mergedUnits += 1;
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
        this.disconnectLazy();
        if (this.controller) this.controller.abort();
        return;
      }

      const pending = Math.max(0, batch.length - progress.done);
      if (progress && progress.lazy) {
        this.lazyQueued = Math.max(0, this.lazyQueued - pending);
      }
      if (code === ERROR_CODES.NEED_USER_GESTURE) {
        // 批次级兜底：正常情况下 translateUnit 已逐段记录；这里覆盖队列层直接抛出的情况。
        const source = this.enginePair.source;
        if (source && source !== 'auto') {
          this.recordMissingModel({ kind: 'pair', source, target: this.pairInfo.tgt });
          this.stats.missingModelUnits += pending;
        }
      }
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

      const pendingLazy = this.lazyWaiting + this.lazyQueued;

      // 防御：收集到了单元却一段都没处理，说明流程在某处空转，绝不能报"完成"。
      // 懒加载下"首屏没有单元、全部在视口外"是合法的，此时交给完成回调而不是报错。
      if (this.total > 0 && this.processed === 0 && pendingLazy === 0) {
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
      const remaining = Math.max(0, this.total - this.processed);
      const reason = this.truncated
        ? 'budget-exceeded'
        : visible === 0 && this.missingModels.size > 0
          ? 'missing-models'
          : visible === 0 && this.stats.batchFailures > 0
            ? 'batch-failed'
            : visible === 0 && this.stats.failed > 0
              ? 'all-failed'
              : visible === 0 && this.stats.applySkipped > 0
                ? 'no-apply'
                : visible === 0 && this.stats.skipped > 0
                  ? 'all-skipped'
                  : remaining > 0 && pendingLazy > 0
                    ? 'lazy'
                    : remaining > 0 && this.stats.dynamicUnits >= this.maxDynamicUnits
                      ? 'dynamic-budget'
                      : remaining > 0
                        ? 'partial'
                        : null;

      this.status = this.truncated ? STATUS.PAUSED : STATUS.DONE;
      this.note = reason;
      this.finishedAt = Date.now();
      this.mark('finish', {
        status: this.status,
        note: reason,
        visible,
        remaining,
        lazyPending: pendingLazy,
        skipped: this.stats.skipped,
        failed: this.stats.failed,
        applySkipped: this.stats.applySkipped,
        batchFailures: this.stats.batchFailures
      });
      this.flushWrites();
      this.startObserver();

      // 主流程期间滚进来的懒加载单元：现在统一开闸（批内并发仍受 PAGE_BATCH_CONCURRENCY 限制）
      if (this.lazyDeferred) this.scheduleLazyFlush();

      // 主流程期间到达的变更被挂起了，这里补翻（旧实现直接丢弃，内容就永久漏翻）
      if (this.dynamicPending && this.dynamicRoots.length) this.scheduleDynamic(0);

      console.info(
        `[CLT] 整页翻译结束：推理 ${this.stats.translated} 段（原地替换 ${this.stats.inplace} 处）· 缓存 ${this.stats.cacheHits} 段 · 跳过 ${this.stats.skipped} 段 · 失败 ${this.stats.failed} 段 · 剩余 ${remaining} 段${
          pendingLazy > 0 ? `（其中 ${pendingLazy} 段等待滚入视口）` : ''
        }`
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

    /* ---------- 内部：视口懒加载调度 ---------- */

    /** 是否具备懒加载条件：环境支持 IntersectionObserver，且单元数足够多 */
    canLazyTranslate() {
      if (typeof IntersectionObserver === 'undefined') return false;
      return this.units.length >= LIMITS.PAGE_LAZY_MIN_UNITS;
    }

    /**
     * 划分「首屏立即翻译」与「滚动时再翻译」
     *
     * 与 Google 的 gx() 对齐：
     * - 用一次性 IntersectionObserver（rootMargin 200px）测出首屏及附近单元；
     * - header/nav/[role=navigation] 额外预热有限数量（PAGE_LAZY_PREWARM_UNITS），
     *   因为固定顶栏在页面滚动时始终可见；
     * - 其余单元交给持久观察器，滚入 200px 预取边界后才入队。
     *
     * 无 IntersectionObserver 或单元太少时返回全量 —— 调用方无需分支。
     */
    async planViewport() {
      const all = this.units;
      if (!this.canLazyTranslate()) {
        // 降级路径也要留一条诊断：区分"环境不支持"和"单元太少"
        this.mark('viewport', {
          strategy: 'all',
          eager: all.length,
          lazy: 0,
          reason:
            typeof IntersectionObserver === 'undefined'
              ? 'no-intersection-observer'
              : 'below-min-units'
        });
        return { eager: all.slice(), lazy: [] };
      }

      const visible = await this.measureViewport(all);
      if (!this.units.length) return { eager: [], lazy: [] };

      const eager = [];
      const lazy = [];
      let prewarm = 0;

      for (const unit of all) {
        const element = unitElement(unit);
        if (!element) {
          eager.push(unit); // 观测不了的元素只能立即翻
          continue;
        }
        if (visible.has(element)) {
          eager.push(unit);
          continue;
        }
        if (prewarm < LIMITS.PAGE_LAZY_PREWARM_UNITS && CLT.domRules.isPrewarmRegion(element)) {
          eager.push(unit);
          prewarm += 1;
          continue;
        }
        lazy.push(unit);
      }

      this.mark('viewport', {
        strategy: lazy.length ? 'lazy' : 'eager',
        eager: eager.length,
        lazy: lazy.length,
        visible: visible.size,
        prewarm,
        rootMargin: LIMITS.PAGE_LAZY_ROOT_MARGIN
      });

      return { eager, lazy };
    }

    /** 一次性视口测量：只收集"当前是否可见"，随后断开，不承担后续调度 */
    async measureViewport(units) {
      const visible = new Set();
      if (typeof IntersectionObserver === 'undefined') return visible;

      let observer = null;
      try {
        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry && entry.isIntersecting) visible.add(entry.target);
            }
          },
          { rootMargin: LIMITS.PAGE_LAZY_ROOT_MARGIN }
        );
      } catch (err) {
        return visible;
      }

      const observed = new Set();
      for (const unit of units) {
        const element = unitElement(unit);
        if (!element || observed.has(element) || element.isConnected === false) continue;
        observed.add(element);
        try {
          observer.observe(element);
        } catch (err) {
          // 单个元素不可观测不影响其他单元
        }
      }

      await new Promise((resolve) => {
        setTimeout(resolve, LIMITS.PAGE_LAZY_MEASURE_WAIT_MS);
      });
      try {
        observer.disconnect();
      } catch (err) {
        // 忽略
      }
      return visible;
    }

    /**
     * 挂上持久观察器：滚到 200px 预取边界内就把该元素承载的单元入队。
     * 观察器只负责"叫醒"，批量与并发仍由 flushLazyQueue 统一控制。
     *
     * @returns {Array} 无法观测的单元（交给调用方立即翻译，不能静默丢弃）
     */
    observeLazyUnits(units) {
      const unobserved = [];
      if (typeof IntersectionObserver === 'undefined' || !units.length) {
        return units.slice();
      }

      try {
        this.lazyObserver = new IntersectionObserver(
          (entries) => this.onLazyIntersect(entries),
          { rootMargin: LIMITS.PAGE_LAZY_ROOT_MARGIN }
        );
      } catch (err) {
        // 观察器创建失败（受限宿主/测试桩异常）：退回全量即时翻译，不能静默丢单元
        this.lazyObserver = null;
        return units.slice();
      }

      let waiting = 0;
      for (const unit of units) {
        const element = unitElement(unit);
        if (!element) {
          unobserved.push(unit);
          continue;
        }
        const list = this.lazyByElement.get(element);
        if (list) {
          list.push(unit);
        } else {
          this.lazyByElement.set(element, [unit]);
          try {
            this.lazyObserver.observe(element);
          } catch (err) {
            this.lazyByElement.delete(element);
            unobserved.push(unit);
            continue;
          }
        }
        this.lazyUnits.add(unit);
        waiting += 1;
      }

      this.lazyWaiting = waiting;
      this.mark('lazy-observe', {
        units: waiting,
        unobserved: unobserved.length,
        rootMargin: LIMITS.PAGE_LAZY_ROOT_MARGIN
      });
      return unobserved;
    }

    onLazyIntersect(entries) {
      if (!this.lazyObserver) return;
      const ready = [];

      for (const entry of entries || []) {
        if (!entry || !entry.isIntersecting) continue;
        const list = this.lazyByElement.get(entry.target);
        if (!list) continue;
        this.lazyByElement.delete(entry.target);
        try {
          this.lazyObserver.unobserve(entry.target);
        } catch (err) {
          // 忽略
        }
        for (const unit of list) {
          if (!this.lazyUnits.has(unit)) continue;
          this.lazyUnits.delete(unit);
          ready.push(unit);
        }
      }

      if (!ready.length) return;
      this.lazyWaiting = Math.max(0, this.lazyWaiting - ready.length);
      this.lazyQueued += ready.length;
      this.lazyQueueUnits.push(...ready);
      this.mark('lazy-intersect', { units: ready.length, waiting: this.lazyWaiting });
      this.scheduleLazyFlush();
    }

    scheduleLazyFlush() {
      if (this.lazyTimer || this.lazyRunning) return;
      // 主流程正在跑：先把单元留在队列里，等 finish() 统一开闸。
      // 不能在这里直接跑批次——runBatch 只认 done/paused 状态，会白跑一遍还丢计数。
      if (this.status === STATUS.RUNNING) {
        this.lazyDeferred = true;
        return;
      }
      this.lazyDeferred = false;
      this.lazyTimer = setTimeout(() => {
        this.lazyTimer = null;
        this.flushLazyQueue().catch((err) => {
          console.warn('[CLT] 懒加载翻译失败：', err && err.message ? err.message : err);
        });
      }, 0);
    }

    /**
     * 懒加载批次：与主流程共用 runBatch / onBatchError，预算与并发完全一致。
     * 只翻"已滚入视口"的单元，所以长页面启动时不会把所有预算灌进队列。
     */
    async flushLazyQueue() {
      if (this.lazyRunning) return;
      const token = this.runToken;
      const signal = this.controller ? this.controller.signal : undefined;
      this.lazyRunning = true;

      try {
        while (this.lazyQueueUnits.length) {
          if (token !== this.runToken) break;
          if (!this.controller || this.controller.signal.aborted) break;

          const units = this.lazyQueueUnits.splice(0, this.lazyQueueUnits.length);
          if (this.cacheEnabled) {
            await this.prefetchCache(units);
            if (token !== this.runToken) break;
          }

          const batches = makeBatches(units, {
            maxNodes: LIMITS.PAGE_BATCH_MAX_NODES,
            maxChars: LIMITS.PAGE_BATCH_MAX_CHARS
          });
          const queue = new CLT.queues.LimitedQueue({
            name: 'page-lazy',
            concurrency: LIMITS.PAGE_BATCH_CONCURRENCY,
            maxPending: batches.length,
            defaultTimeoutMs: LIMITS.PAGE_BATCH_TIMEOUT_MS
          });
          this.lazyQueue = queue;

          const jobs = batches.map((batch, index) => {
            const progress = { done: 0, lazy: true };
            return queue
              .run(() => this.runBatch(batch, token, progress), {
                signal,
                timeoutMs: LIMITS.PAGE_BATCH_TIMEOUT_MS
              })
              .catch((err) => this.onBatchError(batch, progress, err, token, index));
          });
          await Promise.all(jobs);
          this.lazyQueue = null;
          this.lazyRuns += 1;
          this.mark('lazy-apply', {
            run: this.lazyRuns,
            units: units.length,
            translated: this.stats.translated,
            pending: this.lazyWaiting + this.lazyQueued
          });
        }
      } finally {
        this.lazyRunning = false;
        this.lazyQueue = null;
        // 只允许"同一轮任务"的收尾：恢复原文/重新开始会换 token，
        // 老任务不能在最后把新一轮的观察器关掉。
        if (token === this.runToken) {
          if (this.lazyQueueUnits.length && this.lazyObserver) this.scheduleLazyFlush();
          if (this.lazyWaiting === 0 && this.lazyQueued === 0 && this.lazyObserver) this.completeLazy();
          if (this.dynamicPending && this.dynamicRoots.length) this.scheduleDynamic(0);
        }
      }
    }

    /** 懒加载全部完成：断开观察器、清掉 lazy 备注，但保持 done 状态（内容已全部处理） */
    completeLazy() {
      this.disconnectLazy();
      if (this.note === 'lazy') this.note = null;
      this.mark('lazy-done', { runs: this.lazyRuns, translated: this.stats.translated });
      console.info(`[CLT] 视口懒加载完成：${this.lazyRuns} 批`);
    }

    /** 断开观察器并清空未翻队列（cancel / restore / 重新开始都走这里） */
    disconnectLazy() {
      if (this.lazyObserver) {
        try {
          this.lazyObserver.disconnect();
        } catch (err) {
          // 忽略
        }
        this.lazyObserver = null;
      }
      if (this.lazyTimer) {
        clearTimeout(this.lazyTimer);
        this.lazyTimer = null;
      }
      if (this.lazyQueue) {
        this.lazyQueue.close();
        this.lazyQueue = null;
      }
      this.lazyUnits.clear();
      this.lazyByElement.clear();
      this.lazyQueueUnits.length = 0;
      this.lazyWaiting = 0;
      this.lazyQueued = 0;
      this.lazyRunning = false;
      this.lazyDeferred = false;
    }

    /** 开始新一轮翻译前重置懒加载状态（不动 observer —— 由 cancel 负责断开） */
    resetLazy() {
      this.disconnectLazy();
      this.lazyEnabled = false;
      this.lazyRuns = 0;
    }

    /* ---------- 内部：单元级 ---------- */

    /**
     * 框架在收集与落盘之间换掉了 Text 节点时，尝试在仍存活的父元素里按原文找回同一段。
     * 真站 SPA 里这是"inference 成功但页面没变化"的高频原因。
     */
    rebindInPlaceNode(unit) {
      // 整句连译绑定多个文本节点，单个节点重绑会让片段与节点错位；
      // 任一节点失效就直接走逐节点回退，不做部分重绑。
      if (unit.mode === 'inplace-run') return false;

      const node = unit.node;
      if (node && node.isConnected && node.parentElement) return true;
      const parent = unit.el;
      if (!parent || !parent.isConnected) return false;
      const children = CLT.domRules.toArray(parent.childNodes);

      // 优先按收集时记录的索引重绑：同一父元素下重复文本不会串绑
      if (Number.isInteger(unit.nodeIndex) && unit.nodeIndex >= 0) {
        const candidate = children[unit.nodeIndex];
        if (candidate && candidate.nodeType === 3 && candidate.isConnected) {
          unit.node = candidate;
          if (unit.mode === 'inplace-group' && unit.el && typeof CLT.pageCollector.buildGroupParts === 'function') {
            // 重新按 DOM 顺序生成 parts：占位符编号只取决于顺序，译文切段仍然对得上
            unit.groupParts = CLT.pageCollector.buildGroupParts(unit.el);
            unit.nodes = unit.groupParts.filter((item) => item.type === 'text').map((item) => item.node);
          }
          return true;
        }
      }

      const wanted = CLT.domRules.normalizeText(unit.text);
      for (let i = 0; i < children.length; i += 1) {
        const candidate = children[i];
        if (candidate.nodeType !== 3) continue;
        if (CLT.domRules.normalizeText(candidate.nodeValue || '') !== wanted) continue;
        unit.node = candidate;
        unit.nodeIndex = i;
        if (unit.mode === 'inplace-group' && unit.el && typeof CLT.pageCollector.buildGroupParts === 'function') {
          unit.groupParts = CLT.pageCollector.buildGroupParts(unit.el);
          unit.nodes = unit.groupParts.filter((item) => item.type === 'text').map((item) => item.node);
        }
        return true;
      }
      return false;
    }

    /** 原地替换的前置检查：节点还活着、且没被我们替换过 */
    canReplaceInPlace(unit) {
      if (unit.mode === 'inplace-run') {
        const items = unit.runNodes;
        if (!Array.isArray(items) || !items.length) return false;
        for (const item of items) {
          const node = item && item.node;
          if (!node || node.nodeType !== 3 || !node.isConnected || !node.parentElement) return false;
          if (this.replacedTexts.has(node)) return false;
          // 框架在推理期间改写了这段文字：译文已经对应不上，交给动态补翻重收
          if (CLT.domRules.normalizeText(node.nodeValue || '') !== item.text) return false;
        }
        return true;
      }

      if (!this.rebindInPlaceNode(unit)) return false;
      const node = unit.node;
      if (!node || node.nodeType !== 3) return false;
      if (!node.isConnected) return false;
      if (!node.parentElement) return false;
      if (this.replacedTexts.has(node)) return false;
      if (unit.mode === 'inplace-group' && (!Array.isArray(unit.nodes) || !unit.nodes.length)) return false;
      return true;
    }

    /**
     * 记录一次「模型未下载」。用 Map 按 key 去重：
     * 同一语言对/检测模型在几百个段落里反复遇到，Popup 只展示一条。
     */
    recordMissingModel(model) {
      const key = CLT.missingModelKey(model);
      if (!key) return;
      if (this.missingModels.has(key)) return;
      this.missingModels.set(key, {
        kind: model.kind,
        source: model.source || null,
        target: model.target || null,
        label: CLT.missingModelLabel(model)
      });
      this.needsPageActivation = true;
      this.showActivationHint();
      console.info(`[CLT] 记录缺失模型：${CLT.missingModelLabel(model)}`);
    }

    /**
     * Chrome 的 availability() 会按 origin 隐藏已安装的语言包（反指纹），
     * 网页里看到 downloadable 时 create() 必须有 transient user activation。
     * 在 Options 下载成功只解决"模型存在"，不能替网页拿到这次激活——
     * 所以需要页面内一条可点击的提示，让 create() 发生在真实点击回调里。
     */
    showActivationHint() {
      if (this.activationNode) return;
      if (typeof document === 'undefined' || !document.body || !document.createElement) return;

      const host = document.createElement('div');
      host.setAttribute('data-clt', 'activation');
      host.setAttribute(
        'style',
        'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:320px;padding:12px 14px;' +
          'border-radius:10px;background:#1c1c1e;color:#fff;box-shadow:0 6px 24px rgba(0,0,0,.28);' +
          'font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;'
      );

      const text = document.createElement('div');
      text.textContent = '本地模型已下载，但 Chrome 要求在当前页面点击一次才能启用。';
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '启用并重试翻译';
      button.setAttribute(
        'style',
        'margin-top:8px;width:100%;padding:7px 10px;border:0;border-radius:7px;background:#0a84ff;' +
          'color:#fff;font:inherit;cursor:pointer;'
      );
      button.onclick = () => this.activateModels(button);

      host.appendChild(text);
      host.appendChild(button);
      document.body.appendChild(host);
      this.activationNode = host;
    }

    hideActivationHint() {
      if (!this.activationNode) return;
      try {
        this.activationNode.remove();
      } catch (err) {
        // 页面框架可能已经移除节点，忽略
      }
      this.activationNode = null;
    }

    /**
     * 点击回调里同步调用 prime()：create() 必须留在同一个任务，不能先 await 任何东西。
     * prime 会直接复用/创建实例并放进本页 engine.pool，后续 translate() 不再需要 create。
     */
    async activateModels(button) {
      if (this.activationBusy) return;
      this.activationBusy = true;
      button.disabled = true;
      button.textContent = '正在准备模型…';

      const models = Array.from(this.missingModels.values());
      const source = this.pairInfo.src;
      const target = this.pairInfo.tgt;
      const mode = this.mode;
      const dynamic = this.dynamicEnabled;
      const cache = this.cacheEnabled;

      const pending = [];
      for (const model of models) {
        try {
          if (model.kind === 'detector' && typeof CLT.detector.prime === 'function') {
            pending.push(CLT.detector.prime());
          } else if (model.kind === 'pair' && model.source && model.target && typeof CLT.engine.prime === 'function') {
            pending.push(CLT.engine.prime({ source: model.source, target: model.target }));
          }
        } catch (err) {
          console.warn('[CLT] 页面内启用模型失败：', err);
        }
      }

      try {
        await Promise.all(pending.map((item) => item.catch(() => null)));
      } finally {
        this.activationBusy = false;
        this.hideActivationHint();
      }

      // 实例已在本页缓存，重新跑一次整页翻译即可；不需要再碰 Popup
      await this.start({ source, target, mode, dynamic, cache, restart: true });
    }

    hasMissingPair(source, target) {
      return this.missingModels.has(CLT.missingModelKey({ kind: 'pair', source, target }));
    }

    /** 缺模型只影响当前单元；其余语言对继续翻译 */
    skipForMissingModel(model) {
      this.recordMissingModel(model);
      this.stats.failed += 1;
      this.stats.missingModelUnits += 1;
    }

    async translateUnit(unit, token, priority) {
      if (unit.mode === 'attribute' || unit.mode === 'placeholder') {
        const element = unit.el;
        const attr = unit.attr || 'placeholder';
        const current = element && typeof element.getAttribute === 'function' ? element.getAttribute(attr) : null;
        const records = element ? this.attributeTexts.get(element) : null;
        const snapshot = records ? records.get(attr) : null;
        if (
          !element ||
          !element.isConnected ||
          current === null ||
          (current !== unit.text && !(snapshot && current === snapshot.applied))
        ) {
          this.stats.skipped += 1;
          return;
        }
      } else if (
        unit.mode === 'inplace' ||
        unit.mode === 'inplace-group' ||
        unit.mode === 'inplace-run'
      ) {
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
      let unitSource;
      if (unit.mode === 'inplace-run') {
        // 整句连译必须逐片段判语言：中文段里夹英文链接时，直接套页面级 en
        // 会把整段中文也当成英文送翻（输出"译:这是..."）。只有整段同源时才整句送翻，
        // 混合语言则只补翻外语片段，目标语言片段保持原样。
        const plan = this.resolveRunPlan(unit);
        const foreign = plan.filter(Boolean);
        const distinct = new Set(foreign);
        if (!foreign.length) {
          this.stats.skipped += 1;
          this.stats.skippedSameLanguage += 1;
          return;
        }
        if (distinct.size === 1 && foreign.length === plan.length) {
          unitSource = foreign[0];
        } else {
          await this.translateRunItems(unit, plan, token, priority);
          return;
        }
      } else {
        unitSource = await this.getUnitSource(unit);
      }

      if (!unitSource) {
        // 整块是目标语言，不代表块内没有外语：中文段落里的英文链接、英文段落里的
        // 中文引用都很常见。双语模式整块跳过后这些内联文字会永久漏翻，
        // 这里只补翻明确属于外语的内联文本节点（不动段落自身文字）。
        if (await this.translateForeignInline(unit, token, priority)) return;
        this.stats.skipped += 1;
        this.stats.skippedSameLanguage += 1;
        return;
      }

      // 整句连译的 text 含分隔占位符：页内记忆可以按整句键复用（结构一致时片段映射一致），
      // 跨会话缓存则以「片段」为单位，在下面单独拼接。
      const isRun = unit.mode === 'inplace-run';
      const key = `${unitSource}|${this.pairInfo.tgt}|${unit.text}`;
      if (this.memo.has(key)) {
        const memoized = this.memo.get(key);
        // 旧版本可能把原文当成"译文"记进缓存：读到这种条目按未命中处理，
        // 否则双语模式会再贴一段原文、看起来像没翻译。
        if (memoized && memoized.trim() !== unit.text.trim()) {
          if (this.applyTranslation(unit, memoized)) this.stats.cacheHits += 1;
          return;
        }
        this.memo.delete(key);
      }

      // 跨会话缓存命中：直接复用译文，不进队列（键带源语言，避免多语言串译）
      const prefetchKey = `${unitSource}|${unit.text}`;
      const persisted = !isRun && this.cacheEnabled ? this.prefetched.get(prefetchKey) : undefined;
      if (persisted) {
        this.prefetched.delete(prefetchKey);
        // 旧缓存里的"原文译文"直接丢弃，继续走模型重新翻译
        if (persisted.trim() !== unit.text.trim()) {
          this.remember(key, persisted);
          if (this.applyTranslation(unit, persisted)) this.stats.cacheHits += 1;
          return;
        }
      }

      // 整句连译：跨会话缓存按片段存，全部片段命中时拼回带分隔符的整句直接写回
      if (isRun) {
        const composed = this.composeCachedRun(unit, unitSource);
        if (composed && this.applyTranslation(unit, composed)) {
          this.stats.cacheHits += 1;
          return;
        }
      }

      // 已知缺模型的语言对不再重复 create()：既避免几百次无意义的失败，
      // 也确保总结里的条目是去重的。放在缓存命中之后——已有译文就不需要模型。
      if (this.hasMissingPair(unitSource, this.pairInfo.tgt)) {
        this.stats.failed += 1;
        this.stats.missingModelUnits += 1;
        return;
      }

      let output;
      try {
        output = await this.translateText(unit.text, unitSource, priority);
      } catch (err) {
        const code = err && err.code;
        if (code === ERROR_CODES.NEED_USER_GESTURE) {
          this.skipForMissingModel({
            kind: 'pair',
            source: unitSource,
            target: this.pairInfo.tgt
          });
          return;
        }
        if (FATAL_CODES.has(code) || code === ERROR_CODES.CANCELLED) throw err;
        this.stats.failed += 1;
        return;
      }

      // 恢复原文 / 页面卸载 / 切换模式可能发生在 await 期间：此时绝不能再插入新节点，
      // 否则"已恢复"的页面上会残留一个迟到的译文块。
      await this.commitUnitOutput(unit, output, unitSource, token, priority);
    }

    /**
     * 译文落地与记账（逐段翻译与短句合并共用）
     *
     * 合并请求会把一个译文拆成多段，每段仍要独立走记忆/缓存/插入/统计；
     * 抽成同一个入口，避免两条链路各写一份、慢慢出现统计或缓存差异。
     */
    async commitUnitOutput(unit, output, source, token, priority) {
      if (token !== this.runToken || !this.controller || this.controller.signal.aborted) {
        throw CLT.engineErrors.create(ERROR_CODES.CANCELLED);
      }

      const isRun = unit.mode === 'inplace-run';
      const key = `${source}|${this.pairInfo.tgt}|${unit.text}`;

      if (!output) {
        this.stats.failed += 1;
        return;
      }

      // 模型原样返回（全大写缩写、纯品牌词等）：既不是可用译文，也不能写进缓存，
      // 否则双语模式会在原文下面再贴一段原文，并且永久命中这条"译文"。
      if (output.trim() === unit.text.trim()) {
        this.stats.skipped += 1;
        return;
      }

      this.remember(key, output);
      const applied = this.applyTranslation(unit, output);
      if (applied) {
        this.stats.translated += 1;
        if (unit.mode === 'attribute' || unit.mode === 'placeholder') {
          if ((unit.attr || 'placeholder') === 'placeholder') this.stats.placeholder += 1;
          else this.stats.attribute += 1;
        } else if (
          unit.mode === 'inplace' ||
          unit.mode === 'inplace-group' ||
          unit.mode === 'inplace-run'
        ) {
          this.stats.inplace += 1;
        }

        if (isRun && Array.isArray(unit.appliedWrites)) {
          // 整句连译：按文本节点逐条落库，键是片段原文，复用同一套缓存
          for (const write of unit.appliedWrites) {
            if (write.translation && write.translation !== write.original) {
              await this.queueWrite(write.original, write.translation, source);
            }
          }
        } else if (!isRun) {
          await this.queueWrite(unit.text, output, source);
        }
      } else if (isRun) {
        // 模型打乱/吞掉分隔符：退回逐文本节点翻译，保证这段至少能翻出来
        await this.translateRunPerNode(unit, source, token, priority);
      }
      // 未落地不逐条 console.warn：SPA 上这类失效可能成百上千，会刷屏并掩盖真正的问题。
      // 计数已进 stats.applySkipped，诊断出口 diag.apply / finish.note=no-apply 都能看到。
    }

    /**
     * 整句连译失败时的安全网：逐文本节点单独翻译并回填。
     * 质量不如整句，但保证不会因为模型弄丢占位符就整段漏翻。
     */
    async translateRunPerNode(unit, source, token, priority) {
      const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
      for (const item of items) {
        if (token !== this.runToken) return;
        const node = item.node;
        if (!node || !node.isConnected) continue;
        const raw = typeof node.nodeValue === 'string' ? node.nodeValue : '';
        const text = CLT.domRules.normalizeText(raw);
        if (!text) continue;
        if (CLT.domRules.classifyText(text, { minChars: 2 }) !== null) continue;

        await this.translateUnit(
          {
            id: `${unit.id}-n${items.indexOf(item) + 1}`,
            mode: 'inplace',
            node,
            el: node.parentElement || unit.el,
            nodeIndex: -1,
            lead: item.lead || '',
            trail: item.trail || '',
            text,
            chars: text.length
          },
          token,
          priority
        );
      }
    }

    /**
     * 整句连译的逐片段源语言计划：null 表示该片段已是目标语言，不翻。
     *
     * 优先级与 resolveUnitSource 一致：文字语种 → [lang] → 页面级结论；
     * 手动指定源语言时，非文字可判的片段统一用它。
     */
    resolveRunPlan(unit) {
      const target = this.pairInfo.tgt;
      const pageSource = this.pairInfo.src;
      const usablePageSource =
        pageSource && pageSource !== 'auto' && !CLT.lang.isSameLanguage(pageSource, target)
          ? pageSource
          : null;
      const manualSource = !this.autoSource ? usablePageSource : null;

      return (unit.runNodes || []).map((item) => {
        const text = item.text;
        const scripted = CLT.lang.scriptLanguage(text);
        if (scripted) return CLT.lang.isSameLanguage(scripted, target) ? null : CLT.lang.toUiCode(scripted);
        if (CLT.lang.looksLikeTarget(text, target)) return null;
        if (manualSource) return manualSource;
        const htmlLang = langFromElement(item.node && item.node.parentElement);
        if (htmlLang) return CLT.lang.isSameLanguage(htmlLang, target) ? null : htmlLang;
        return usablePageSource;
      });
    }

    /**
     * 把跨会话缓存里命中的片段拼回整句译文（含分隔占位符）。
     * 只有全部片段都命中才返回，避免半缓存半推理导致片段错位。
     */
    composeCachedRun(unit, source) {
      if (!this.cacheEnabled) return null;
      const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
      const separators = Array.isArray(unit.runSeparators) ? unit.runSeparators : [];
      if (!items.length || items.length !== separators.length + 1) return null;

      const parts = [];
      for (const item of items) {
        const hit = this.prefetched.get(`${source}|${item.text}`);
        if (!hit || hit.trim() === item.text.trim()) return null;
        parts.push(hit);
      }

      let out = parts[0];
      for (let i = 0; i < separators.length; i += 1) {
        out += ` ${separators[i]} ${parts[i + 1]}`;
      }
      return out;
    }

    /**
     * 混合语言整句：只翻 plan 中非 null 的片段，目标语言片段保持原样。
     */
    async translateRunItems(unit, plan, token, priority) {
      const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
      for (let i = 0; i < items.length; i += 1) {
        if (token !== this.runToken) return;
        const item = items[i];
        if (!plan[i]) continue;
        const node = item.node;
        if (!node || !node.isConnected || this.replacedTexts.has(node)) continue;

        await this.translateUnit(
          {
            id: `${unit.id}-m${i + 1}`,
            mode: 'inplace',
            node,
            el: node.parentElement || unit.el,
            nodeIndex: -1,
            lead: item.lead || '',
            trail: item.trail || '',
            text: item.text,
            chars: item.text.length
          },
          token,
          priority
        );
      }
    }

    /**
     * 整块已被判为目标语言时，补翻块内明确属于外语的内联文本节点。
     *
     * 背景：Reddit 的「中文引导句 + 英文链接」段落整段判定为中文后会被跳过，
     * 双语模式下链接文字就永远不翻（immersive 模式因为按文本节点拆分，本来就会翻）。
     * 这里只处理行内元素（<a>/<strong>/<em>…）里的文本，段落自身的文字保持不动。
     *
     * @returns {Promise<boolean>} 是否真的处理了至少一个内联片段
     */
    async translateForeignInline(unit, token, priority) {
      if (
        !unit.el ||
        unit.mode === 'inplace' ||
        unit.mode === 'inplace-group' ||
        unit.mode === 'inplace-run' ||
        unit.mode === 'attribute' ||
        unit.mode === 'placeholder'
      ) {
        return false;
      }

      const target = this.pairInfo.tgt;
      const pageSource = this.pairInfo.src && this.pairInfo.src !== 'auto' ? this.pairInfo.src : null;
      const nodes = [];

      const walk = (element) => {
        const children = element.childNodes || [];
        for (let i = 0; i < children.length; i += 1) {
          const child = children[i];
          if (!child || child.nodeType !== 1) continue;
          if (CLT.domRules.isBlockLike(child)) continue;
          if (CLT.domRules.shouldSkipElement(child)) continue;
          const inner = child.childNodes || [];
          for (let j = 0; j < inner.length; j += 1) {
            if (inner[j] && inner[j].nodeType === 3) nodes.push(inner[j]);
          }
          walk(child);
        }
      };
      walk(unit.el);

      let handled = 0;
      for (const node of nodes) {
        if (this.replacedTexts.has(node)) continue;
        const text = CLT.domRules.normalizeText(node.nodeValue || '');
        if (!text) continue;
        if (CLT.domRules.classifyText(text, { minChars: 2 }) !== null) continue;

        const scripted = CLT.lang.scriptLanguage(text);
        const source = scripted
          ? CLT.lang.toUiCode(scripted)
          : langFromElement(node.parentElement) || pageSource;
        if (!source || CLT.lang.isSameLanguage(source, target)) continue;
        if (CLT.lang.looksLikeTarget(text, target)) continue;

        const raw = node.nodeValue || '';
        const subUnit = {
          id: `${unit.id}-i${handled + 1}`,
          mode: 'inplace',
          node,
          el: node.parentElement || null,
          nodeIndex: -1,
          lead: (raw.match(/^\s*/) || [''])[0],
          trail: (raw.match(/\s*$/) || [''])[0],
          text,
          chars: text.length
        };
        await this.translateUnit(subUnit, token, priority);
        handled += 1;
      }

      return handled > 0;
    }

    /* ---------- 内部：缓存 ---------- */

    async prefetchCache(units) {
      const bySource = new Map();
      const add = (source, text) => {
        if (!source || !text) return;
        if (!bySource.has(source)) bySource.set(source, []);
        bySource.get(source).push(text);
      };

      for (const unit of units) {
        if (!unit || !unit.text) continue;
        // 整句连译按片段预取，命中后由 composeCachedRun 拼回整句
        if (unit.mode === 'inplace-run') {
          const plan = this.resolveRunPlan(unit);
          const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
          for (let i = 0; i < items.length; i += 1) add(plan[i], items[i].text);
          continue;
        }
        const source = await this.getUnitSource(unit);
        add(source, unit.text);
      }
      if (!bySource.size) return;

      let hitCount = 0;
      let total = 0;
      for (const [source, texts] of bySource) {
        total += texts.length;
        const result = await CLT.cacheClient.getMany(source, this.pairInfo.tgt, texts);
        if (!result.ok) continue;
        for (const text of Object.keys(result.hits)) {
          this.prefetched.set(`${source}|${text}`, result.hits[text]);
          hitCount += 1;
        }
      }
      if (hitCount) console.info(`[CLT] 缓存命中 ${hitCount}/${total} 段，跳过推理`);
    }

    async queueWrite(text, translation, source) {
      if (!this.cacheEnabled || !text || !translation) return;
      this.pendingWrites.push({ text, translation, source: source || this.enginePair.source });
      if (this.pendingWrites.length >= 10) await this.flushWrites();
    }

    async flushWrites() {
      if (!this.pendingWrites.length) return;
      const entries = this.pendingWrites.splice(0, this.pendingWrites.length);
      const bySource = new Map();
      for (const entry of entries) {
        const source = entry.source || this.enginePair.source;
        if (!bySource.has(source)) bySource.set(source, []);
        bySource.get(source).push({ text: entry.text, translation: entry.translation });
      }
      try {
        for (const [source, group] of bySource) {
          await CLT.cacheClient.putMany(source, this.enginePair.target, group);
        }
      } catch (err) {
        // 缓存写入失败不影响翻译结果，静默丢弃这一批
      }
    }

    /** 超长段落按句子切分后串行翻译，再拼回去 */
    async translateText(text, source, priority) {
      // 混合页面里每段可能有自己的源语言，不能统一用页面级语言对
      const pair = {
        source: source || this.enginePair.source,
        target: this.pairInfo.tgt
      };

      // 中日韩目标不加空格；拉丁语系按句子边界补空格
      const family = CLT.lang.scriptedTarget(this.pairInfo.tgt);
      const joiner = family === 'zh' || family === 'ja' || family === 'ko' ? '' : ' ';

      // 先切块再逐块做 token 保护：某一块的占位符被模型改坏时只重试这一块，
      // 不会把整段（支持论坛长帖常见上千字符）一起判失败。
      const chunks = CLT.domRules.splitForTranslation(text, LIMITS.PAGE_CHUNK_CHARS);
      const parts = [];
      for (const chunk of chunks) {
        parts.push(await this.translateChunk(chunk, pair, joiner, priority));
      }
      return parts.join(joiner).trim();
    }

    /**
     * 单块翻译 + token 占位保护
     *
     * 缩写 / 驼峰 / URL 等 token 先占位，模型译完整句后原样回填。
     * 如果模型弄丢/改写了占位符（本地小模型在"长段落 + 多个技术 token"时很常见），
     * 不再把整段判失败，而是对这一块做一次**不加占位**的重译：
     * 宁可个别缩写被译坏，也不能让整段正文彻底消失。
     */
    async translateChunk(text, pair, joiner, priority) {
      const signal = this.controller ? this.controller.signal : undefined;
      const protection = CLT.domRules.protectTextTokens(text, (id) => `\uE000${id}\uE001`);
      const preparedChunks = CLT.domRules.splitForTranslation(protection.text, LIMITS.PAGE_CHUNK_CHARS);

      const outputs = [];
      for (const chunk of preparedChunks) {
        const result = await CLT.engine.translate(chunk, pair, { signal, priority });
        if (!result.ok) {
          throw CLT.engineErrors.create(result.error.code, result.error.detail, result.error.message);
        }
        outputs.push(result.data.text);
      }

      const restored = CLT.domRules.restoreTextTokens(outputs.join(joiner), protection.entries);
      if (restored !== null) return restored;

      this.mark('token-retry', { chars: text.length, protected: protection.entries.length });

      const retried = [];
      for (const chunk of CLT.domRules.splitForTranslation(text, LIMITS.PAGE_CHUNK_CHARS)) {
        const result = await CLT.engine.translate(chunk, pair, { signal, priority });
        if (!result.ok) {
          throw CLT.engineErrors.create(result.error.code, result.error.detail, result.error.message);
        }
        retried.push(result.data.text);
      }
      return retried.join(joiner).trim();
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
      if (unit.mode === 'attribute' || unit.mode === 'placeholder') {
        return this.applyAttribute(unit, translation);
      }
      if (
        unit.mode === 'inplace' ||
        unit.mode === 'inplace-group' ||
        unit.mode === 'inplace-run'
      ) {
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

      const inside = unit.mode === 'inside';
      if (inside) node.setAttribute('data-clt-mode', 'inside');
      const token = this.runToken;
      let applied = false;

      /**
       * 真正的 DOM 提交。大批量落盘时由 FrameWriter 按 10ms/帧切片，
       * 单条写入仍同步执行（无 rAF 环境完全同步，语义与旧版一致）。
       */
      const commit = () => {
        // 恢复原文 / 取消之后迟到的写入：直接丢弃，绝不在已还原的页面上留节点
        if (token !== this.runToken) return;
        if (!element.isConnected) {
          this.stats.applySkipped += 1;
          return;
        }
        if (inside) {
          element.appendChild(node);
          applied = true;
        } else {
          const next = element.nextElementSibling;
          if (next && next.getAttribute('data-clt-for') === unit.id) {
            applied = true;
            return;
          }
          const parent = element.parentNode;
          if (!parent) {
            this.stats.applySkipped += 1;
            return;
          }
          parent.insertBefore(node, element.nextSibling);
          applied = true;
        }
        element.setAttribute('data-clt-state', 'done');
        // 刚插入的节点会立刻产生一条 addedNodes 记录：提前清掉，避免自激补翻
        this.drainSelfRecords();
      };

      if (this.writer && this.writer.canDefer) {
        // 帧调度下只能乐观返回：真正的写入会在下一帧提交，失败会计入 applySkipped
        this.writer.push(commit);
        return true;
      }
      commit();
      return applied;
    }

    /**
     * 属性替换（placeholder / title / alt / aria-*）：只改属性，不碰 value、事件、DOM 结构。
     * 快照里记录原文，restore 只回滚到我们写进去的译文，不覆盖框架/用户的新值。
     */
    applyAttribute(unit, translation) {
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

      let records = this.attributeTexts.get(element);
      if (!records) {
        records = new Map();
        this.attributeTexts.set(element, records);
      }
      if (records.has(attr)) return true;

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
      records.set(attr, { original: unit.text, applied: translation });
      this.drainSelfRecords();
      return true;
    }

    /**
     * 整句连译写回：按分隔占位符把译文切成 n 段，写回 n 个原文本节点。
     *
     * 与 Google 桌面翻译的 data-i 包装是同一套思路：语序由模型整句决定，
     * 内联标签（链接/强调/代码）原位不动。分隔符缺失、重复或片段数不匹配时
     * 返回 false，由上层退回逐节点翻译，绝不把错位内容写进页面。
     */
    applyRun(unit, translation) {
      const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
      if (!items.length) {
        this.stats.applySkipped += 1;
        return false;
      }

      for (const item of items) {
        const node = item && item.node;
        if (!node || node.nodeType !== 3 || !node.isConnected || !node.parentElement) {
          this.stats.applySkipped += 1;
          return false;
        }
        if (this.replacedTexts.has(node)) {
          this.stats.applySkipped += 1;
          return false;
        }
      }

      const fragments = CLT.domRules.splitByPlaceholders(translation, unit.runSeparators || []);
      if (!fragments || fragments.length !== items.length) {
        this.stats.applySkipped += 1;
        return false;
      }

      const writes = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const node = item.node;
        const original = typeof node.nodeValue === 'string' ? node.nodeValue : '';
        const fragment = String(fragments[i] || '').trim();
        // 有内容的原文被译成空串 = 模型丢内容，宁可回退也不能清空
        if (!fragment && original.trim()) {
          this.stats.applySkipped += 1;
          return false;
        }
        const value = `${item.lead || ''}${fragment}${item.trail || ''}`;
        if (value === original) continue;
        writes.push({ node, original, value, fragment });
      }

      if (!writes.length) {
        this.stats.applySkipped += 1;
        return false;
      }

      for (const write of writes) {
        this.originalTexts.set(write.node, write.original);
        this.replacedTexts.set(write.node, { original: write.original, applied: write.value });
        write.node.nodeValue = write.value;
      }
      // 同一批写入的 characterData 记录没必要再走一遍 onMutations
      this.drainSelfRecords();

      // 供 translateUnit 逐片段写缓存；原文取归一化结果，避免空白差异造成重复键
      unit.appliedWrites = writes.map((write) => ({
        original: CLT.domRules.normalizeText(write.original),
        translation: write.fragment
      }));
      return true;
    }

    /**
     * 原地替换：只写 textNode.nodeValue，外层元素、事件、样式一律不动。
     * 两份快照：WeakMap 供 O(1) 查原文且不阻止 GC；Map 供 restore 遍历精确回滚。
     */
    applyInPlace(unit, translation) {
      if (unit.mode === 'inplace-run') return this.applyRun(unit, translation);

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
      if (!translation) {
        this.stats.applySkipped += 1;
        return false;
      }

      // 整句组：按占位符把译文切成片段，逐段写回对应文本节点；
      // 被跳过的内联元素（code/kbd/abbr/time…）原位不动，语序与标记结构都保留。
      if (unit.mode === 'inplace-group') {
        const parts = Array.isArray(unit.groupParts) ? unit.groupParts : null;
        const placeholders = parts ? parts.filter((p) => p.type === 'inline').map((p) => p.placeholder) : [];
        const fragments = parts && placeholders.length
          ? CLT.domRules.splitByPlaceholders(translation, placeholders)
          : null;
        if (!parts || !fragments) {
          // 模型弄丢/重复了占位符：整段不应用，绝不把错乱语序写进页面
          this.stats.applySkipped += 1;
          return false;
        }

        // 先确认所有目标节点仍然存活，避免写一半
        for (const part of parts) {
          const target = part.type === 'text' ? part.node : part.el;
          if (!target || !target.isConnected) {
            this.stats.applySkipped += 1;
            return false;
          }
        }
        const textParts = parts.filter((p) => p.type === 'text');
        if (!textParts.length || this.replacedTexts.has(textParts[0].node)) {
          this.stats.applySkipped += 1;
          return false;
        }

        // 每个文本片段的编号 = 它前面出现过的内联元素个数。
        // 先算出全部写回值并校验，确认无误后再落盘，避免写一半。
        let inlineSeen = 0;
        const used = new Set();
        const writes = [];
        for (const part of parts) {
          if (part.type === 'inline') {
            inlineSeen += 1;
            continue;
          }
          const index = inlineSeen;
          // 下标重复/越界说明结构在中途变了：继续写只会把某一段文本写成空串，
          // 整段放弃并计入未落地，绝不覆盖非空原文。
          if (used.has(index) || index >= fragments.length) {
            this.stats.applySkipped += 1;
            return false;
          }
          used.add(index);
          const node = part.node;
          let value = fragments[index] || '';
          if (part === textParts[0]) value = `${unit.lead || ''}${value}`;
          if (part === textParts[textParts.length - 1]) value = `${value}${unit.trail || ''}`;
          writes.push({ node, original: typeof node.nodeValue === 'string' ? node.nodeValue : '', value });
        }

        // 没被任何文本节点消费的片段必须为空（相邻内联元素之间本来就夹着空文本）
        for (let i = 0; i < fragments.length; i += 1) {
          if (!used.has(i) && fragments[i].trim()) {
            this.stats.applySkipped += 1;
            return false;
          }
        }

        for (const write of writes) {
          // 关键：译文与原文相同的片段绝不能记进 replacedTexts。
          // 否则 observer 看到 nodeValue === original 会反复贴回 applied（相同值也触发
          // characterData），形成自激死循环 —— 表现为点翻译后整页卡死。
          if (write.value === write.original) continue;
          this.originalTexts.set(write.node, write.original);
          this.replacedTexts.set(write.node, { original: write.original, applied: write.value });
          write.node.nodeValue = write.value;
        }
        this.drainSelfRecords();
        return writes.some((write) => write.value !== write.original);
      }

      if (original === translation) {
        this.stats.applySkipped += 1;
        return false;
      }

      const applied = `${unit.lead || ''}${translation}${unit.trail || ''}`;
      this.originalTexts.set(target, original);
      this.replacedTexts.set(target, { original, applied });
      target.nodeValue = applied;
      this.drainSelfRecords();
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
      // attributes 只监听可翻译属性：SPA 框架常把属性写回原文，需要即时贴回译文
      const options = {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: Array.from(CLT.domRules.ATTRIBUTE_NAMES)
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
      this.dynamicFirstQueuedAt = 0;
    }

    onMutations(records) {
      let changed = false;

      for (const record of records) {
        // 框架把 textContent 写回原文时，节点还在、只是内容被覆盖。
        // 只认「原文 → 我们改过的节点」这一种情况，不覆盖用户/框架真正的新内容。
        if (record.type === 'characterData') {
          const snapshot = this.replacedTexts.get(record.target);
          if (
            snapshot &&
            snapshot.applied !== snapshot.original &&
            record.target.nodeValue === snapshot.original
          ) {
            record.target.nodeValue = snapshot.applied;
          }
          continue;
        }

        // 框架把属性写回原文时贴回译文；写了新值则保留新值，不覆盖用户/框架
        if (record.type === 'attributes') {
          const attr = record.attributeName;
          if (!attr) continue;
          const records = this.attributeTexts.get(record.target);
          const snapshot = records ? records.get(attr) : null;
          if (snapshot && record.target.getAttribute(attr) === snapshot.original) {
            record.target.setAttribute(attr, snapshot.applied);
          }
          continue;
        }

        // 框架重渲染可能删掉我们插入的译文节点：只处理 addedNodes 会让这段永远
        // 停在"已翻译"（data-clt-state 还在，动态补翻又会被这个标记过滤掉）。
        for (const node of record.removedNodes || []) {
          if (!this.isOurNode(node)) continue;
          const inside =
            typeof node.getAttribute === 'function' && node.getAttribute('data-clt-mode') === 'inside';
          const host = inside ? record.target : record.previousSibling;
          if (!host || host.nodeType !== 1) continue;
          if (typeof host.removeAttribute === 'function' && host.hasAttribute('data-clt-state')) {
            host.removeAttribute('data-clt-state');
          }
          if (this.addDynamicRoot(host)) changed = true;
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

    /**
     * 只把「我们插入的译文节点」当成自激节点。
     * data-clt-state 是打在原文块上的状态标记，不是译文节点；
     * 框架往这种已翻译容器里追加新段落时，仍必须作为动态根处理。
     */
    isOurNode(node) {
      if (!node || node.nodeType !== 1) return false;
      if (typeof node.getAttribute === 'function' && node.getAttribute('data-clt') === 'tr') return true;
      if (node.classList && typeof node.classList.contains === 'function') {
        return node.classList.contains('clt-tr');
      }
      return false;
    }

    /**
     * 这条变更记录是不是我们自己刚写出来的（Google Gx 的 takeRecords 思路）
     *
     * 判定只认"值/节点正好等于我们写入的快照"，页面并发写入的新内容一律算外部变更。
     */
    isSelfMutation(record) {
      if (!record) return true;

      if (record.type === 'characterData') {
        const snapshot = this.replacedTexts.get(record.target);
        return (
          !!snapshot &&
          snapshot.applied !== snapshot.original &&
          record.target.nodeValue === snapshot.applied
        );
      }

      if (record.type === 'attributes') {
        const attr = record.attributeName;
        const records = this.attributeTexts.get(record.target);
        const snapshot = attr && records ? records.get(attr) : null;
        return !!snapshot && record.target.getAttribute(attr) === snapshot.applied;
      }

      const added = record.addedNodes || [];
      const removed = record.removedNodes || [];
      if (!added.length && !removed.length) return false;

      let ours = 0;
      for (let i = 0; i < added.length; i += 1) {
        if (this.isOurNode(added[i])) ours += 1;
      }
      for (let i = 0; i < removed.length; i += 1) {
        if (this.isOurNode(removed[i])) ours += 1;
      }
      return ours === added.length + removed.length;
    }

    /**
     * 批量写入结束后清掉"自己触发"的 mutation 记录。
     *
     * 不能直接丢弃全部记录：主流程写页面的同时，框架也可能插入新内容。
     * 这里只丢弃 isSelfMutation 命中的记录，其余照常交给 onMutations，
     * 所以 replacedTexts / isOurNode 的兜底仍然有效，不会漏掉并发到达的真实变更。
     *
     * @returns {number} 被提前清掉的记录数
     */
    drainSelfRecords() {
      if (!this.observer || typeof this.observer.takeRecords !== 'function') return 0;
      let records = [];
      try {
        records = this.observer.takeRecords() || [];
      } catch (err) {
        return 0;
      }
      if (!records.length) return 0;

      const foreign = [];
      for (const record of records) {
        if (!this.isSelfMutation(record)) foreign.push(record);
      }
      this.selfRecords += records.length - foreign.length;
      if (foreign.length) this.onMutations(foreign);
      return records.length - foreign.length;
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

      if (!this.dynamicRoots.length) this.dynamicFirstQueuedAt = Date.now();
      this.dynamicRoots.push(root);
      if (this.dynamicRoots.length > LIMITS.PAGE_DYNAMIC_MAX_ROOTS) {
        this.dynamicRoots.splice(0, this.dynamicRoots.length - LIMITS.PAGE_DYNAMIC_MAX_ROOTS);
      }
      return true;
    }

    scheduleDynamic(delay) {
      if (this.dynamicTimer) clearTimeout(this.dynamicTimer);

      let wait = Number.isInteger(delay) ? delay : 400;
      // 高频追加会不断重置 400ms 防抖；给第一笔变更一个硬上限，避免永远延后。
      if (wait > 0 && this.dynamicFirstQueuedAt) {
        const elapsed = Date.now() - this.dynamicFirstQueuedAt;
        wait = Math.max(0, Math.min(wait, LIMITS.PAGE_DYNAMIC_MAX_WAIT_MS - elapsed));
      }

      this.dynamicTimer = setTimeout(
        () => {
          this.dynamicTimer = null;
          this.dynamicFirstQueuedAt = 0;
          this.translateDynamic();
        },
        wait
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

      // 懒加载批次正在写页面：让出引擎与 DOM，等 flushLazyQueue 结束后再补翻，
      // 避免两条链路同时跑批次把引擎队列和进度计数搅在一起。
      // 不在这里重排定时器：flushLazyQueue 的 finally 会再调度一次，避免空转。
      if (this.lazyRunning) {
        this.dynamicPending = true;
        return;
      }

      const remaining = this.maxDynamicUnits - this.stats.dynamicUnits;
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

        // 原文块上的 data-clt-state 只表示"这段文字翻过"，不代表整个子树过期。
        // 框架往这种容器里追加新段落时，要临时去掉标记后下钻，结束后再恢复。
        const restoreMarker =
          typeof root.getAttribute === 'function' && typeof root.removeAttribute === 'function'
            ? root.getAttribute('data-clt-state')
            : null;
        if (restoreMarker !== null) root.removeAttribute('data-clt-state');

        try {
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
        } finally {
          if (restoreMarker !== null && typeof root.setAttribute === 'function') {
            root.setAttribute('data-clt-state', restoreMarker);
          }
        }
      }

      const fresh = collectedUnits.filter((unit) => {
        if (unit.mode === 'attribute' || unit.mode === 'placeholder') {
          const records = this.attributeTexts.get(unit.el);
          return !(records && records.has(unit.attr || 'placeholder'));
        }
        if (unit.mode === 'inplace') return !this.replacedTexts.has(unit.node);
        if (unit.mode === 'inplace-run') {
          const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
          return !items.some((item) => this.replacedTexts.has(item.node));
        }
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
          await this.translateUnit(unit, this.runToken, 'background');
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

      const budgetUsed = this.stats.dynamicUnits;
      const budgetExhausted = budgetUsed >= this.maxDynamicUnits;
      this.mark('dynamic', {
        collected: fresh.length,
        handled,
        skipped: this.stats.skipped,
        budgetUsed,
        budget: this.maxDynamicUnits
      });

      // 预算可能在循环中途耗尽（旧实现只在这轮之后再次触发时才提示）。
      // 必须在这里就标出来，否则 finish() 只看到 remaining > 0，误报为普通 partial。
      if (budgetExhausted) {
        this.note = 'dynamic-budget';
        console.info('[CLT] 动态内容已达上限，后续新增内容不再翻译');
      }
    }
  }

  CLT.content = CLT.content || {};
  CLT.content.PageTranslator = PageTranslator;
  CLT.content.PAGE_STATUS = STATUS;
})();
