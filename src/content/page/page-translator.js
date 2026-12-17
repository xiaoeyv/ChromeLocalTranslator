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
  const uiText = (value) =>
    CLT && CLT.I18N && typeof CLT.I18N.translateText === 'function'
      ? CLT.I18N.translateText(value)
      : value;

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

  /**
   * 显隐 / 状态类属性：电商页的折叠规格、Tab、抽屉、骨架屏都靠它们切换可见性，
   * DOM 节点本身一个都不增删，只监听 ATTRIBUTE_NAMES 完全感知不到这类懒加载。
   *
   * 这些属性不产生"可翻译属性"快照，走 trackVisibilityChange 独立判定：
   * 只有元素**当前可见且确有内容**时才登记变更根，避免 hover 改 class 就整棵重扫。
   */
  const VISIBILITY_ATTRIBUTES = new Set(['hidden', 'aria-hidden', 'popover', 'style', 'class']);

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
   * 文本节点是否挂在一个可写父节点下：ShadowRoot 直挂的文本节点没有 parentElement，
   * 但 nodeValue 仍可原地改写，不能因为 parentElement 为 null 就判成失效。
   */
  function hasWritableParent(node) {
    if (!node || node.nodeType !== 3) return false;
    if (node.parentElement) return true;
    const parent = node.parentNode;
    return !!(parent && parent.nodeType === 11);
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
      /** 双语行内插入数量（控件区、叶子文案等保留原文、在文本节点后插译文） */
      inline: 0,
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
      /** 双语行内插入快照：WeakMap<Text, {original, applied, span}>，原文节点不改写 */
      this.inlineTranslations = new WeakMap();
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
      /** observe() 用的固定选项：补挂新 Shadow DOM 监听时复用 */
      this.observerOptions = null;
      /** 已挂过监听的渲染根（WeakSet 去重，避免同一 root 反复 observe） */
      this.observedRoots = null;
      this.dynamicTimer = null;
      /** 待处理的变更根节点（只扫这些子树，不重扫全文） */
      this.dynamicRoots = [];
      /** 主流程运行期间到达的变更：标记为待处理，finish 后补翻 */
      this.dynamicPending = false;
      /** 动态补翻的并发锁：多路同时触发时只有一路真正执行，其余合并进队列 */
      this.dynamicRunning = false;
      /** 第一笔待处理变更的时间，用于给防抖设置最大等待 */
      this.dynamicFirstQueuedAt = 0;
      this.dynamicEnabled = true;
      /**
       * 已翻译块对应的原文快照：WeakMap<Element, {id, original}>。
       * 框架把整块文字换掉时，靠它判断"旧译文已过期"，从而清掉旧 .clt-tr 与状态标记；
       * 只存原文与单元 id，不存译文，节点被回收即可 GC。
       */
      this.blockTexts = new WeakMap();
      /** 已翻/已跳过内容的文本快照：显隐属性抖动时据此跳过重复扫描 */
      this.settledTexts = new WeakMap();
      /** 已判定为目标语言、无需翻译的节点/块/属性（文本变化即失效） */
      this.skippedTexts = new WeakMap();
      this.skippedBlocks = new WeakMap();
      this.skippedAttributes = new WeakMap();
      /** 已挂懒加载、尚未落地的动态单元数：计入动态预算预留 */
      this.dynamicLazyPending = 0;
      /** 本轮动态补翻只产生懒加载分流时，收尾交给 flushLazyQueue 接手 */
      this.dynamicWaitLazy = false;
      /**
       * 已排进 FrameWriter、但还没真正写入 DOM 的元素。
       * 帧调度下 data-clt-state 要等 commit 才打上，这段空窗期不能再被动态补翻重复收集。
       */
      this.pendingApply = new WeakSet();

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
      /** 后补 attachShadow 的自定义元素：MutationObserver 不跨边界，延迟补挂监听 */
      this.shadowSweepRoots = [];
      this.shadowSweepTimer = null;
      /**
       * 仍未挂载 shadowRoot 的候选宿主（自定义元素 / 带 is 的定制内置元素）。
       * attachShadow 不产生任何 MutationObserver 记录，宿主在首次扫描时已存在、
       * 或者插入很久之后才挂载时，一次性延迟队列会漏掉；这里持续保留候选直到
       * shadowRoot 出现或宿主断开，再用轻量复查补挂监听。
       */
      this.shadowCandidates = new Set();
      this.shadowPollTimer = null;
      /** 已挂过 customElements.whenDefined 的标签，避免重复订阅 */
      this.shadowDefinedTags = new Set();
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
      // 新一轮运行：旧块快照与帧排队标记全部作废（节点可能已被框架重建）
      this.blockTexts = new WeakMap();
      this.inlineTranslations = new WeakMap();
      this.settledTexts = new WeakMap();
      this.skippedTexts = new WeakMap();
      this.skippedBlocks = new WeakMap();
      this.skippedAttributes = new WeakMap();
      this.dynamicLazyPending = 0;
      this.dynamicWaitLazy = false;
      this.pendingApply = new WeakSet();
      this.missingModels.clear();
      this.needsPageActivation = false;
      this.hideActivationHint();
      this.processed = 0;
      this.finishedAt = 0;

      let collected = CLT.pageCollector.collect(document.body, {
        maxUnits: this.maxUnits,
        maxChars: this.maxChars,
        mode,
        // 页面上可能残留上一次注入的 data-clt-state（扩展重载 / CS 重新注入后旧实例的标记）。
        // 这类块已经翻过、译文节点也还在，不能再插一条；只跳过"这块自身"，子树照常下钻。
        isSkipped: (unit) => this.isForeignTranslatedBlock(unit)
      });
      let fallbackUsed = false;
      const normalSkips = collected.skips || null;

      // 正常规则为 0 不代表页面没文字：布局启发式（隐藏/横向容器/无 rect）可能误杀。
      // 这时退回"只按文本节点"的保守收集，宁可原地替换也不报 no-units。
      if (collected.units.length === 0) {
        collected = CLT.pageCollector.collectTextFallback(document.body, {
          maxUnits: this.maxUnits,
          maxChars: this.maxChars,
          mode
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
        inline: this.units.filter((unit) => unit.mode === 'inline').length,
        block: this.units.filter((unit) => unit.mode !== 'inplace' && unit.mode !== 'inline').length,
        frames: typeof window !== 'undefined' && window.frames ? window.frames.length : 0
      });

      // 早退（no-units / same-language）也必须先挂上观察器：
      // SPA 常在点击翻译之后才渲染正文，旧实现只在 run() 里启动观察器，
      // 这两条早退路径导致后续内容永远不会被补翻。
      this.startObserver();

      // 样式也要在早退前注入：SPA 在这之后才渲染正文时，动态补翻插入的双语节点
      // 需要已有 .clt-tr 规则，否则会失去缩进/行高，看起来"没有翻译样式"。
      CLT.pageStyles.inject();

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
      // 帧队列里排着的译文会被 runToken 判为迟到写入而丢弃，
      // 对应的"排队中"标记也一并作废，避免元素被永久当成"已处理"。
      this.pendingApply = new WeakSet();
      this.dynamicWaitLazy = false;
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
      // 已翻译块的原文快照：页面已还原，旧快照不能再用来判断"内容是否变过"
      this.blockTexts = new WeakMap();
      this.inlineTranslations = new WeakMap();
      this.settledTexts = new WeakMap();
      this.skippedTexts = new WeakMap();
      this.skippedBlocks = new WeakMap();
      this.skippedAttributes = new WeakMap();
      this.dynamicLazyPending = 0;
      this.dynamicWaitLazy = false;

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
        unit.mode !== 'inline' &&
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
          // 早退前到达的变更不能就这么丢掉：观察器已经把根节点攒起来了，
          // 这里补一次调度，SPA 后续渲染的新内容才会继续被翻译。
          if (this.dynamicPending && this.dynamicRoots.length) this.scheduleDynamic(0);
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

        // 3) 分批调度：每批 ≤20 单元 / ≤1000 字符，批间并发取 1（引擎本身串行，
        //    并发 >1 只会让排队的批次提前开始计时）；单批超时只放弃该批，其余批次继续。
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
          // LimitedQueue 的批次 signal 已联动整页 signal：批超时或整页取消都会 abort，
          // runBatch 必须拿着它才能真停下来（而不是变成继续灌请求的僵尸批次）。
          return this.batchQueue
            .run((batchSignal) => this.runBatch(batch, token, progress, batchSignal), {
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

    /**
     * 单批：批内保持文档顺序串行，避免同一段落组被并发改写。
     *
     * @param {AbortSignal} [batchSignal] LimitedQueue 为这一批创建的 signal（已联动整页 signal）。
     *   超时/取消时必须立即停手：否则批次在调用方已经超时后还会继续往调度器塞请求、
     *   写 DOM、累加 translated/processed，出现僵尸写盘与重复记账。
     */
    async runBatch(batch, token, progress, batchSignal) {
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
        // 批次已被队列判定超时/取消：立刻停手，不再塞请求、不再写 DOM
        if (batchSignal && batchSignal.aborted) return;
        // 主流程只认 running；懒加载批次发生在 finish() 之后，done/paused 都允许继续
        if (lazy) {
          if (this.status !== STATUS.DONE && this.status !== STATUS.PAUSED) return;
        } else if (this.status !== STATUS.RUNNING) {
          return;
        }
        if (!this.controller || this.controller.signal.aborted) return;

        const group = groupOf.get(unit);
        const landedBefore = this.stats.translated + this.stats.cacheHits;
        if (group) {
          if (handledGroups.has(group)) continue;
          handledGroups.add(group);
          await this.translateGroup(group, token, priority, batchSignal);
          progress.done += group.units.length;
          this.processed += group.units.length;
          if (lazy) this.lazyQueued = Math.max(0, this.lazyQueued - group.units.length);
        } else {
          await this.translateUnit(unit, token, priority, batchSignal);
          progress.done += 1;
          this.processed += 1;
          if (lazy) this.lazyQueued = Math.max(0, this.lazyQueued - 1);
        }

        // 动态补翻分流到懒加载的单元：落地时才计入动态预算，失败/跳过的只释放预留
        if (lazy) {
          const dynamicUnits = group
            ? group.units.filter((item) => item && item.__cltDynamic)
            : unit && unit.__cltDynamic
              ? [unit]
              : [];
          if (dynamicUnits.length) {
            const landed = Math.max(0, this.stats.translated + this.stats.cacheHits - landedBefore);
            let credit = landed;
            for (const dynamicUnit of dynamicUnits) {
              this.releaseDynamicLazyUnit(dynamicUnit);
              if (credit > 0) {
                this.stats.dynamicUnits += 1;
                credit -= 1;
              }
            }
          }
        }

        if (this.processed % LIMITS.PAGE_YIELD_EVERY === 0) await yieldToMain();
        // 让出主线程期间批次可能已经超时：下一轮不再开始新的单元
        if (batchSignal && batchSignal.aborted) return;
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
    async translateGroup(group, token, priority, batchSignal) {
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
        output = await this.translateText(merged, source, priority, batchSignal);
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
        for (const unit of units) {
          if (batchSignal && batchSignal.aborted) return;
          await this.translateUnit(unit, token, priority, batchSignal);
        }
        return;
      }

      if (
        token !== this.runToken ||
        !this.controller ||
        this.controller.signal.aborted ||
        (batchSignal && batchSignal.aborted)
      ) {
        throw CLT.engineErrors.create(ERROR_CODES.CANCELLED);
      }

      const parts = CLT.domRules.splitByPlaceholders(output, separators);
      if (!parts || parts.length !== units.length || parts.some((part) => !part.trim())) {
        this.stats.mergeFallbacks += 1;
        for (const unit of units) {
          if (batchSignal && batchSignal.aborted) return;
          await this.translateUnit(unit, token, priority, batchSignal);
        }
        return;
      }

      this.stats.mergeGroups += 1;
      for (let i = 0; i < units.length; i += 1) {
        // 合并批次超时：剩下的片段不再落地，避免"超时后还在写页"
        if (batchSignal && batchSignal.aborted) return;
        await this.commitUnitOutput(units[i], parts[i].trim(), source, token, priority, batchSignal);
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

      this.releasePendingDynamicUnits(batch);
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

      // 复用已有观察器：动态补翻会把屏外新卡片重新挂进来，
      // 每次新建一份会让旧观察器继续触发、completeLazy 也只断得掉最后一个。
      if (!this.lazyObserver) {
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

      // 累加而不是覆盖：动态补翻也会把屏外新卡片挂进来，覆盖会把已经在等的单元
      // 从计数里抹掉（进度里 pending 直接归零、完成判定提前触发）。
      this.lazyWaiting += waiting;
      this.mark('lazy-observe', {
        units: waiting,
        waiting: this.lazyWaiting,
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
      // 动态补翻正在占用引擎与 DOM：让出这一轮，等 translateDynamic 的 finally 唤醒
      if (this.dynamicRunning) {
        this.lazyDeferred = true;
        return;
      }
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
              .run((batchSignal) => this.runBatch(batch, token, progress, batchSignal), {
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
          // 动态补翻正在跑时不要再排一次：它结束时会把新的待办接过去
          if (!this.dynamicRunning && this.dynamicPending && this.dynamicRoots.length) {
            this.scheduleDynamic(0);
          }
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
      for (const unit of this.lazyUnits) {
        if (unit && unit.__cltDynamic) unit.__cltDynamic = false;
      }
      for (const unit of this.lazyQueueUnits) {
        if (unit && unit.__cltDynamic) unit.__cltDynamic = false;
      }
      this.lazyUnits.clear();
      this.lazyByElement.clear();
      this.lazyQueueUnits.length = 0;
      this.lazyWaiting = 0;
      this.lazyQueued = 0;
      this.lazyRunning = false;
      this.lazyDeferred = false;
      this.dynamicLazyPending = 0;
      this.dynamicWaitLazy = false;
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
      if (node && node.isConnected && hasWritableParent(node)) return true;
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

    /** 快照里的译文是否仍原样停留在文本节点上（节点离屏期间可能被框架改写） */
    isTranslationApplied(node) {
      const record = this.replacedTexts.get(node);
      if (!record) return false;
      const current = typeof node.nodeValue === 'string' ? node.nodeValue : '';
      return current === record.applied;
    }

    /** 丢弃文本节点上已失效的译文快照（框架在观察器看不到的时候改写了节点） */
    discardStaleTranslation(node) {
      if (!node || !this.replacedTexts.has(node)) return false;
      if (this.isTranslationApplied(node)) return false;
      this.replacedTexts.delete(node);
      this.originalTexts.delete(node);
      return true;
    }

    /** 该文本节点是否已经挂上仍然存活的双语行内译文（原文节点未被改写） */
    isInlineTranslated(node) {
      if (!node) return false;
      const record = this.inlineTranslations.get(node);
      return !!(
        record &&
        record.span &&
        record.span.isConnected &&
        record.original === node.nodeValue
      );
    }

    /** 双语行内插入的前置检查：节点还活着、原文未变、且没被块级译文覆盖 */
    canInsertInline(unit) {
      if (!unit) return false;
      if (!this.rebindInPlaceNode(unit)) return false;
      const node = unit.node;
      if (!node || node.nodeType !== 3 || !node.isConnected || !hasWritableParent(node)) return false;
      if (this.translatedBlockOwnerOf(node)) return false;
      if (CLT.domRules.normalizeText(node.nodeValue || '') !== unit.text) return false;
      return true;
    }

    /** 双语模式下子单元（整句片段 / 外语内联片段）的呈现方式：保留原文行内插译文 */
    textSubUnitMode() {
      return this.mode === 'immersive' ? 'inplace' : 'inline';
    }

    /** 原地替换的前置检查：节点还活着、且没被我们替换过 */
    canReplaceInPlace(unit) {
      if (unit.mode === 'inplace-run') {
        const items = unit.runNodes;
        if (!Array.isArray(items) || !items.length) return false;
        for (const item of items) {
          const node = item && item.node;
          if (!node || node.nodeType !== 3 || !node.isConnected || !hasWritableParent(node)) return false;
          if (this.isTranslationApplied(node)) return false;
          this.discardStaleTranslation(node);
          // 框架在推理期间改写了这段文字：译文已经对应不上，交给动态补翻重收
          if (CLT.domRules.normalizeText(node.nodeValue || '') !== item.text) return false;
        }
        return true;
      }

      if (!this.rebindInPlaceNode(unit)) return false;
      const node = unit.node;
      if (!node || node.nodeType !== 3) return false;
      if (!node.isConnected) return false;
      if (!hasWritableParent(node)) return false;
      if (this.isTranslationApplied(node)) return false;
      this.discardStaleTranslation(node);
      if (unit.mode === 'inplace-group' && (!Array.isArray(unit.nodes) || !unit.nodes.length)) return false;
      return true;
    }

    /**
     * 整句连译是否「翻了一部分」：部分 runNodes 已进 replacedTexts，另有存活的未翻节点。
     *
     * 典型场景：卡片原本 node1 + node2 已作为 inplace-run 翻完，之后框架追加 node3。
     * 这时整组重翻会覆盖已有译文（canReplaceInPlace/applyRun 都会整组放弃），
     * 但直接跳过又会让 node3 永久漏翻 —— 必须走增量补翻。
     */
    hasPartialRun(unit) {
      const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
      if (items.length < 2) return false;
      let replaced = 0;
      let pending = 0;
      for (const item of items) {
        const node = item && item.node;
        if (!node || node.nodeType !== 3) continue;
        if (this.isTranslationApplied(node)) replaced += 1;
        else if (node.isConnected && hasWritableParent(node)) pending += 1;
      }
      return replaced > 0 && pending > 0;
    }

    /**
     * 整句连译的增量补翻：只翻还没落地的片段，已翻片段保持原样。
     * 片段文本按**节点当前值**取（框架可能在水合时改写过），不信任收集时的快照。
     *
     * @returns {Promise<boolean>} 是否至少处理了一个片段
     */
    async translateRunIncremental(unit, token, priority, batchSignal) {
      const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
      let handled = 0;

      for (let i = 0; i < items.length; i += 1) {
        if (token !== this.runToken) return handled > 0;
        if (batchSignal && batchSignal.aborted) return handled > 0;

        const node = items[i] && items[i].node;
        if (!node || node.nodeType !== 3 || !node.isConnected || !hasWritableParent(node)) continue;
        if (this.isTranslationApplied(node)) continue;
        if (this.isInlineTranslated(node)) continue;
        this.discardStaleTranslation(node);

        const raw = typeof node.nodeValue === 'string' ? node.nodeValue : '';
        const text = CLT.domRules.normalizeText(raw);
        if (!text) continue;
        if (CLT.domRules.classifyText(text, { minChars: 2 }) !== null) continue;

        const subUnit = {
          id: `${unit.id}-p${i + 1}`,
          mode: this.textSubUnitMode(),
          node,
          el: node.parentElement || unit.el,
          nodeIndex: -1,
          lead: (raw.match(/^\s*/) || [''])[0],
          trail: (raw.match(/\s*$/) || [''])[0],
          text,
          chars: text.length
        };
        await this.translateUnit(subUnit, token, priority, batchSignal);
        if (subUnit.__cltSkipped) unit.__cltSkipped = true;
        handled += 1;
      }

      if (!handled) this.stats.skipped += 1;
      return handled > 0;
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
      text.textContent = uiText('本地模型已下载，但 Chrome 要求在当前页面点击一次才能启用。');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = uiText('启用并重试翻译');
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
      button.textContent = uiText('正在准备模型…');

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

    async translateUnit(unit, token, priority, batchSignal) {
      if (batchSignal && batchSignal.aborted) {
        throw CLT.engineErrors.create(ERROR_CODES.CANCELLED);
      }
      if (unit.mode === 'attribute' || unit.mode === 'placeholder') {
        const element = unit.el;
        const attr = unit.attr || 'placeholder';
        const current = element && typeof element.getAttribute === 'function' ? element.getAttribute(attr) : null;
        const records = element ? this.attributeTexts.get(element) : null;
        const snapshot = records ? records.get(attr) : null;
        const snapshotMatches =
          !!snapshot && (current === snapshot.applied || current === snapshot.original);
        if (
          !element ||
          !element.isConnected ||
          current === null ||
          (current !== unit.text && !snapshotMatches)
        ) {
          this.stats.skipped += 1;
          return;
        }
      } else if (unit.mode === 'inline') {
        if (!this.canInsertInline(unit)) {
          this.stats.skipped += 1;
          return;
        }
      } else if (
        unit.mode === 'inplace' ||
        unit.mode === 'inplace-group' ||
        unit.mode === 'inplace-run'
      ) {
        // 卡片里追加了新文本节点：已翻片段不能重写、未翻片段也不能整组放弃，
        // 只对还没落地的节点走逐节点原地补翻。
        if (unit.mode === 'inplace-run' && this.hasPartialRun(unit)) {
          await this.translateRunIncremental(unit, token, priority, batchSignal);
          return;
        }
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
          this.markUnitSkipped(unit);
          this.stats.skipped += 1;
          this.stats.skippedSameLanguage += 1;
          return;
        }
        if (distinct.size === 1 && foreign.length === plan.length) {
          unitSource = foreign[0];
        } else {
          await this.translateRunItems(unit, plan, token, priority, batchSignal);
          return;
        }
      } else {
        unitSource = await this.getUnitSource(unit);
      }

      if (!unitSource) {
        // 整块是目标语言，不代表块内没有外语：中文段落里的英文链接、英文段落里的
        // 中文引用都很常见。双语模式整块跳过后这些内联文字会永久漏翻，
        // 这里只补翻明确属于外语的内联文本节点（不动段落自身文字）。
        if (await this.translateForeignInline(unit, token, priority, batchSignal)) return;
        this.markUnitSkipped(unit);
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
        output = await this.translateText(unit.text, unitSource, priority, batchSignal);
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
      await this.commitUnitOutput(unit, output, unitSource, token, priority, batchSignal);
    }

    /**
     * 译文落地与记账（逐段翻译与短句合并共用）
     *
     * 合并请求会把一个译文拆成多段，每段仍要独立走记忆/缓存/插入/统计；
     * 抽成同一个入口，避免两条链路各写一份、慢慢出现统计或缓存差异。
     */
    async commitUnitOutput(unit, output, source, token, priority, batchSignal) {
      if (
        token !== this.runToken ||
        !this.controller ||
        this.controller.signal.aborted ||
        (batchSignal && batchSignal.aborted)
      ) {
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
        } else if (unit.mode === 'inline') {
          this.stats.inline += 1;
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
        await this.translateRunPerNode(unit, source, token, priority, batchSignal);
      }
      // 未落地不逐条 console.warn：SPA 上这类失效可能成百上千，会刷屏并掩盖真正的问题。
      // 计数已进 stats.applySkipped，诊断出口 diag.apply / finish.note=no-apply 都能看到。
    }

    /**
     * 整句连译失败时的安全网：逐文本节点单独翻译并回填。
     * 质量不如整句，但保证不会因为模型弄丢占位符就整段漏翻。
     */
    async translateRunPerNode(unit, source, token, priority, batchSignal) {
      const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
      for (const item of items) {
        if (token !== this.runToken) return;
        if (batchSignal && batchSignal.aborted) return;
        const node = item.node;
        if (!node || !node.isConnected) continue;
        if (this.isTranslationApplied(node)) continue;
        if (this.isInlineTranslated(node)) continue;
        this.discardStaleTranslation(node);
        const raw = typeof node.nodeValue === 'string' ? node.nodeValue : '';
        const text = CLT.domRules.normalizeText(raw);
        if (!text) continue;
        if (CLT.domRules.classifyText(text, { minChars: 2 }) !== null) continue;

        await this.translateUnit(
          {
            id: `${unit.id}-n${items.indexOf(item) + 1}`,
            mode: this.textSubUnitMode(),
            node,
            el: node.parentElement || unit.el,
            nodeIndex: -1,
            lead: item.lead || '',
            trail: item.trail || '',
            text,
            chars: text.length
          },
          token,
          priority,
          batchSignal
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
    async translateRunItems(unit, plan, token, priority, batchSignal) {
      const items = Array.isArray(unit.runNodes) ? unit.runNodes : [];
      for (let i = 0; i < items.length; i += 1) {
        if (token !== this.runToken) return;
        if (batchSignal && batchSignal.aborted) return;
        const item = items[i];
        if (!plan[i]) {
          const skippedNode = item && item.node;
          if (skippedNode && skippedNode.nodeType === 3 && typeof skippedNode.nodeValue === 'string') {
            this.skippedTexts.set(skippedNode, skippedNode.nodeValue);
          }
          continue;
        }
        const node = item.node;
        if (!node || !node.isConnected) continue;
        if (this.isTranslationApplied(node)) continue;
        if (this.isInlineTranslated(node)) continue;
        this.discardStaleTranslation(node);

        await this.translateUnit(
          {
            id: `${unit.id}-m${i + 1}`,
            mode: this.textSubUnitMode(),
            node,
            el: node.parentElement || unit.el,
            nodeIndex: -1,
            lead: item.lead || '',
            trail: item.trail || '',
            text: item.text,
            chars: item.text.length
          },
          token,
          priority,
          batchSignal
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
    async translateForeignInline(unit, token, priority, batchSignal) {
      if (
        !unit.el ||
        unit.mode === 'inplace' ||
        unit.mode === 'inplace-group' ||
        unit.mode === 'inplace-run' ||
        unit.mode === 'inline' ||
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
        if (batchSignal && batchSignal.aborted) return handled > 0;
        if (this.isTranslationApplied(node)) continue;
        if (this.isInlineTranslated(node)) continue;
        this.discardStaleTranslation(node);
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
          mode: this.textSubUnitMode(),
          node,
          el: node.parentElement || null,
          nodeIndex: -1,
          lead: (raw.match(/^\s*/) || [''])[0],
          trail: (raw.match(/\s*$/) || [''])[0],
          text,
          chars: text.length
        };
        await this.translateUnit(subUnit, token, priority, batchSignal);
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

    /**
     * 超长段落按句子切分后串行翻译，再拼回去。
     * batchSignal 来自 LimitedQueue，用于批次超时后中止后续切块。
     */
    async translateText(text, source, priority, batchSignal) {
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
        if (batchSignal && batchSignal.aborted) {
          throw CLT.engineErrors.create(ERROR_CODES.CANCELLED);
        }
        parts.push(await this.translateChunk(chunk, pair, joiner, priority, batchSignal));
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
    async translateChunk(text, pair, joiner, priority, batchSignal) {
      if (batchSignal && batchSignal.aborted) {
        throw CLT.engineErrors.create(ERROR_CODES.CANCELLED);
      }
      // 批次 signal 由 LimitedQueue 创建并联动整页 controller.signal：
      // 批超时/整页取消都会 abort，模型请求本身也因此被取消，而不是放任它在后台跑完。
      const signal = batchSignal || (this.controller ? this.controller.signal : undefined);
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
        if (batchSignal && batchSignal.aborted) {
          throw CLT.engineErrors.create(ERROR_CODES.CANCELLED);
        }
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
      if (unit.mode === 'inline') {
        return this.applyInlineBilingual(unit, translation);
      }
      if (
        unit.mode === 'inplace' ||
        unit.mode === 'inplace-group' ||
        unit.mode === 'inplace-run'
      ) {
        const applied = this.applyInPlace(unit, translation);
        if (applied && unit.el) this.rememberSettledText(unit.el);
        return applied;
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
        // 队列里的任务到此为止：无论成功还是丢弃，"排队中"标记都要撤销
        this.pendingApply.delete(element);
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
            this.blockTexts.set(element, { id: unit.id, original: unit.text });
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
        // 记下这块的原文：框架之后把整块文字换掉时，靠它判断旧译文已经过期
        this.blockTexts.set(element, { id: unit.id, original: unit.text });
        // 刚插入的节点会立刻产生一条 addedNodes 记录：提前清掉，避免自激补翻
        this.drainSelfRecords();
      };

      if (this.writer && this.writer.canDefer) {
        // 帧调度下只能乐观返回：真正的写入会在下一帧提交，失败会计入 applySkipped。
        // 这段空窗期先用内存标记占位，动态补翻不会重复收集同一块。
        this.pendingApply.add(element);
        this.writer.push(commit);
        return true;
      }
      commit();
      return applied;
    }

    /**
     * 双语行内插入：原文文本节点一字不动，把译文节点插到它后面。
     * 用于控件区、叶子文案、与块级后代混排的直接文本等，保证双语模式全局保留原文。
     */
    applyInlineBilingual(unit, translation) {
      const node = unit.node;
      if (!node || node.nodeType !== 3 || !node.isConnected) {
        this.stats.applySkipped += 1;
        return false;
      }
      const parent = node.parentNode;
      if (!parent || typeof parent.insertBefore !== 'function') {
        this.stats.applySkipped += 1;
        return false;
      }
      const original = typeof node.nodeValue === 'string' ? node.nodeValue : '';
      if (!translation || translation.trim() === unit.text.trim()) {
        this.stats.applySkipped += 1;
        return false;
      }

      let record = this.inlineTranslations.get(node);
      if (record && record.span && record.span.isConnected) {
        if (record.original === original) {
          // 同一节点再次落盘（缓存命中/重试）：只刷新已有译文，不重复插入
          record.applied = translation;
          record.span.textContent = translation;
          if (unit.el) this.rememberSettledText(unit.el);
          return true;
        }
        // 原文已被框架改写：先清掉过期译文
        try {
          record.span.remove();
        } catch (err) {
          // 节点可能已被框架移除
        }
        this.inlineTranslations.delete(node);
        record = null;
      }

      const span = document.createElement('span');
      span.className = 'clt-tr';
      span.setAttribute('data-clt', 'tr');
      span.setAttribute('data-clt-for', unit.id);
      span.setAttribute('data-clt-mode', 'inline');
      const langTag = CLT.lang.toApiCode(this.pairInfo.tgt);
      if (langTag) span.setAttribute('lang', langTag);
      // 只写文本，永不使用 innerHTML：模型输出必须视为不可信内容
      span.textContent = translation;
      CLT.pageStyles.ensureForNode(node);
      if (parent.nodeType === 11 && typeof CLT.pageStyles.injectInto === 'function') {
        CLT.pageStyles.injectInto(parent);
      }

      // 插到原文文本节点紧后面（按 childNodes 定位，兼容不支持 nextSibling 的 DOM 桩）
      const siblings = CLT.domRules.toArray(parent.childNodes || []);
      const index = siblings.indexOf(node);
      const reference = index >= 0 && index + 1 < siblings.length ? siblings[index + 1] : null;
      try {
        parent.insertBefore(span, reference);
      } catch (err) {
        this.stats.applySkipped += 1;
        return false;
      }
      this.inlineTranslations.set(node, { original, applied: translation, span });
      if (unit.el) this.rememberSettledText(unit.el);
      this.drainSelfRecords();
      return true;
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
      if (records.has(attr)) {
        const existing = records.get(attr);
        const existingCurrent = element.getAttribute(attr);
        // 快照里的译文仍在才直接复用；属性在观察器看不到时被改写，旧快照作废
        if (existing && existingCurrent === existing.applied) return true;
        records.delete(attr);
      }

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
      const skipped = this.skippedAttributes.get(element);
      if (skipped) skipped.delete(attr);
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
        if (!node || node.nodeType !== 3 || !node.isConnected || !hasWritableParent(node)) {
          this.stats.applySkipped += 1;
          return false;
        }
        if (this.isTranslationApplied(node)) {
          this.stats.applySkipped += 1;
          return false;
        }
        this.discardStaleTranslation(node);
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
      if (this.isTranslationApplied(target)) return true;
      this.discardStaleTranslation(target);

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
        if (!textParts.length || this.isTranslationApplied(textParts[0].node)) {
          this.stats.applySkipped += 1;
          return false;
        }
        for (const part of textParts) this.discardStaleTranslation(part.node);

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
      if (typeof MutationObserver === 'undefined') return;
      const observeBase = document.documentElement || document.body;
      if (!observeBase) return;
      if (this.observer) return;

      this.observer = new MutationObserver((records) => {
        this.onMutations(records);
      });
      // attributes 监听两类：
      // 1. 可翻译属性（title/alt/placeholder/aria-*）：SPA 常把属性写回原文，需要即时贴回译文；
      // 2. 显隐/状态属性（hidden/aria-hidden/popover/style/class）：折叠规格、Tab、抽屉、
      //    骨架屏靠它们切换可见性，DOM 节点不增删，只靠 childList 根本收不到。
      const observedAttributes = Array.from(CLT.domRules.ATTRIBUTE_NAMES);
      for (const attr of VISIBILITY_ATTRIBUTES) {
        if (observedAttributes.indexOf(attr) === -1) observedAttributes.push(attr);
      }
      this.observerOptions = {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: observedAttributes
      };
      this.observedRoots = new WeakSet();
      // 监听 documentElement 而不是 body：SPA / 服务端渲染在启动阶段整体替换 <body>
      // 时，挂在旧 body 上的观察器会随之失去作用；html 作为子树根始终稳定。
      this.observeRoot(observeBase);

      // MutationObserver 不跨 Shadow 边界：组件内的文本覆写要单独挂观察器；
      // 同一趟遍历顺便登记「首次扫描时已存在、但还没挂 shadowRoot」的自定义元素宿主——
      // 页面骨架先出现、数据返回后才 attachShadow 的组件（电商 SPA 常见）就靠它们
      // 在 attach 之后被补挂监听，否则 shadow 内部之后的所有改写都没有任何记录。
      let shadowCandidatesSeen = 0;
      const shadowCandidateLimit = LIMITS.PAGE_SHADOW_CANDIDATE_LIMIT || 100;
      const roots = CLT.domRules.allRenderRoots(document, (element) => {
        if (shadowCandidatesSeen >= shadowCandidateLimit) return;
        if (!this.isShadowHostCandidate(element)) return;
        if (element.shadowRoot) return;
        this.trackShadowCandidate(element);
        shadowCandidatesSeen += 1;
      });
      for (const root of roots) {
        if (root !== document && root.nodeType === 11 && typeof root.childNodes !== 'undefined') {
          this.observeRoot(root);
        }
      }
    }

    /**
     * 给一个渲染根（document.body 或 open ShadowRoot）挂监听。
     * 用 WeakSet 去重：同一根反复 observe 会重复收到记录，动态补翻会白跑好几遍。
     */
    observeRoot(root) {
      if (!this.observer || !root) return false;
      if (this.observedRoots && this.observedRoots.has(root)) return false;
      try {
        this.observer.observe(root, this.observerOptions || { childList: true, subtree: true });
      } catch (err) {
        return false;
      }
      if (this.observedRoots) this.observedRoots.add(root);
      return true;
    }

    /**
     * 动态内容可能新建自定义组件（open shadowRoot）：新根不在 document.body 的
     * 监听范围内，必须补挂，否则组件内部后续的改写永远收不到。
     *
     * @returns {number} 本次新增挂上的根数量
     */
    observeShadowRootsIn(root) {
      if (!this.observer || !root) return 0;
      let added = 0;

      const visit = (node) => {
        if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) return;
        if (node.nodeType === 1 && node.shadowRoot) {
          if (this.observeRoot(node.shadowRoot)) added += 1;
          visit(node.shadowRoot);
        }
        const children = node.children || [];
        for (let i = 0; i < children.length; i += 1) visit(children[i]);
      };

      visit(root);
      return added;
    }

    /** 自定义元素（标签带 -）或带 is 的定制内置元素才可能 attachShadow */
    isShadowHostCandidate(element) {
      if (!element || element.nodeType !== 1) return false;
      const tag = String(element.tagName || '');
      if (!tag) return false;
      if (tag.indexOf('-') !== -1) return true;
      return typeof element.hasAttribute === 'function' && element.hasAttribute('is');
    }

    /**
     * 把宿主登记进持久候选表。
     *
     * attachShadow 不产生 DOM 变更，MutationObserver 感知不到；宿主若在首次扫描时
     * 已存在，或插入后超过一拍（PAGE_SHADOW_SWEEP_DELAY_MS）才挂载 shadowRoot，
     * 一次性延迟队列会永远错过它，之后 shadow 内部的渲染同样没有任何记录。
     * 这里持续保留候选直到 shadowRoot 出现或宿主断开，再由轻量复查补挂监听。
     */
    trackShadowCandidate(element) {
      if (!this.observer || !this.isShadowHostCandidate(element)) return false;
      if (element.shadowRoot) return false;
      if (this.shadowCandidates.has(element)) return false;
      const limit = LIMITS.PAGE_SHADOW_CANDIDATE_LIMIT || 100;
      if (this.shadowCandidates.size >= limit) return false;
      this.shadowCandidates.add(element);

      const tag = String(element.tagName || '').toLowerCase();
      const registry =
        typeof globalThis !== 'undefined' && globalThis.customElements
          ? globalThis.customElements
          : null;
      if (
        tag &&
        tag.indexOf('-') !== -1 &&
        registry &&
        typeof registry.whenDefined === 'function' &&
        !this.shadowDefinedTags.has(tag)
      ) {
        this.shadowDefinedTags.add(tag);
        try {
          const pending = registry.whenDefined(tag);
          if (pending && typeof pending.then === 'function') {
            pending.then(
              () => {
                if (!this.observer) return;
                this.sweepShadowCandidates();
              },
              () => {}
            );
          }
        } catch (err) {
          // whenDefined 不可用或被页面篡改时仍由轮询兜底
        }
      }

      this.scheduleShadowPoll(LIMITS.PAGE_SHADOW_SWEEP_DELAY_MS);
      return true;
    }

    scheduleShadowPoll(delay) {
      if (!this.observer || !this.shadowCandidates.size) return;
      if (this.shadowPollTimer !== null) return;
      const fallback = LIMITS.PAGE_SHADOW_POLL_MS || 500;
      const wait = Number.isFinite(delay) && delay >= 0 ? delay : fallback;
      this.shadowPollTimer = setTimeout(() => {
        this.shadowPollTimer = null;
        this.sweepShadowCandidates();
        if (this.observer && this.shadowCandidates.size) {
          // 只复查已知候选宿主的 shadowRoot 属性，不是全页扫描
          this.scheduleShadowPoll(fallback);
        }
      }, wait);
    }

    /**
     * 轻量复查候选宿主：只读 shadowRoot 属性。
     * 发现后补挂观察器并把宿主登记为变更根，把挂载前已经渲染好的内容补翻一次。
     */
    sweepShadowCandidates() {
      if (!this.observer || !this.shadowCandidates.size) return 0;
      let adopted = 0;
      for (const host of Array.from(this.shadowCandidates)) {
        if (!host || host.isConnected === false) {
          this.shadowCandidates.delete(host);
          continue;
        }
        if (!host.shadowRoot) continue;
        const observed = this.observeShadowRootsIn(host);
        this.shadowCandidates.delete(host);
        if (!observed) continue;
        adopted += 1;
        this.addDynamicRoot(host);
        // 新 shadow 内部可能还有候选自定义元素（嵌套组件先渲染壳、后挂 shadow）
        this.watchLateShadowRoots(host.shadowRoot);
      }
      if (adopted) {
        this.mark('shadow-adopt', { hosts: adopted });
        if (this.dynamicEnabled) this.scheduleDynamic(0);
      }
      return adopted;
    }

    /**
     * 自定义元素常「先插入 light DOM、后异步 attachShadow」。
     *
     * attachShadow 本身不产生 MutationObserver 记录，宿主也不会再发生 childList/characterData
     * 变更，于是 shadow 内部的内容既不补挂监听、也不进入动态补翻。这里把新插入的元素
     * 排进一个小队列，延迟一拍补挂：补挂成功说明这段时间里确实新建了渲染根，
     * 把它当作变更根补翻一次（内部内容在监听建立前就已渲染完，不会再有记录）。
     * 仍没挂载的宿主保留在持久候选表里，由后续复查继续跟进。
     */
    queueShadowSweepCandidate(element) {
      if (!this.observer || !this.isShadowHostCandidate(element)) return;
      this.trackShadowCandidate(element);
      if (this.shadowSweepRoots.indexOf(element) !== -1) return;
      const max = LIMITS.PAGE_SHADOW_SWEEP_MAX_ROOTS || 50;
      if (this.shadowSweepRoots.length >= max) return;
      this.shadowSweepRoots.push(element);
      if (this.shadowSweepTimer !== null) return;
      this.shadowSweepTimer = setTimeout(() => {
        this.shadowSweepTimer = null;
        const roots = this.shadowSweepRoots.splice(0, this.shadowSweepRoots.length);
        let adopted = 0;
        for (const candidate of roots) {
          if (!candidate || candidate.isConnected === false) {
            this.shadowCandidates.delete(candidate);
            continue;
          }
          if (!candidate.shadowRoot) continue; // 仍没挂：留给 shadowPoll 继续复查
          this.shadowCandidates.delete(candidate);
          if (!this.observeShadowRootsIn(candidate)) continue;
          adopted += 1;
          this.addDynamicRoot(candidate);
          this.watchLateShadowRoots(candidate.shadowRoot);
        }
        if (adopted) {
          this.mark('shadow-adopt', { hosts: adopted });
          if (this.dynamicEnabled) this.scheduleDynamic(0);
        }
      }, LIMITS.PAGE_SHADOW_SWEEP_DELAY_MS);
    }

    watchLateShadowRoots(root) {
      if (!this.observer || !root) return;
      // 一次插入的往往是一整棵包装子树（MutationObserver 只报最外层节点），
      // 必须下钻收集内部的自定义元素，否则嵌套组件稍后 attachShadow 时永远不会被补挂。
      const visit = (node) => {
        if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) return;
        if (node.nodeType === 1) this.queueShadowSweepCandidate(node);
        const children = node.children || [];
        for (let i = 0; i < children.length; i += 1) visit(children[i]);
        if (node.nodeType === 1 && node.shadowRoot) visit(node.shadowRoot);
      };
      visit(root);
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
      if (this.shadowSweepTimer) {
        clearTimeout(this.shadowSweepTimer);
        this.shadowSweepTimer = null;
      }
      if (this.shadowPollTimer) {
        clearTimeout(this.shadowPollTimer);
        this.shadowPollTimer = null;
      }
      this.shadowSweepRoots.length = 0;
      this.shadowCandidates.clear();
      this.shadowDefinedTags.clear();
      this.dynamicRoots.length = 0;
      this.dynamicPending = false;
      this.dynamicFirstQueuedAt = 0;
      this.dynamicWaitLazy = false;
    }

    onMutations(records) {
      let changed = false;

      for (const record of records) {
        if (!record) continue;
        // head 里的脚本/样式插入与我们无关（监听 documentElement 后也会收到）
        if (
          document.head &&
          record.target &&
          typeof document.head.contains === 'function' &&
          document.head.contains(record.target)
        ) {
          continue;
        }

        // 文本节点内容变化：要么框架把译文写回原文（贴回译文），
        // 要么写进了全新的文字（旧快照作废 + 触发重翻），两种都必须处理。
        if (record.type === 'characterData') {
          if (this.trackCharacterData(record)) changed = true;
          continue;
        }

        // 属性同理：写回原文则贴回译文，写成新值则清掉旧快照并重翻
        if (record.type === 'attributes') {
          if (this.trackAttributeChange(record)) changed = true;
          continue;
        }

        // 框架重渲染可能删掉我们插入的译文节点：只处理 addedNodes 会让这段永远
        // 停在"已翻译"（data-clt-state 还在，动态补翻又会被这个标记过滤掉）。
        for (const node of record.removedNodes || []) {
          if (!this.isOurNode(node)) continue;
          const cltMode =
            typeof node.getAttribute === 'function' ? node.getAttribute('data-clt-mode') : null;
          if (cltMode === 'inline') {
            // 行内译文被框架删掉/连带重写：把宿主元素重新排进动态根，重新补一条译文
            const host =
              record.target && record.target.nodeType === 1
                ? record.target
                : (record.target && record.target.host) || null;
            if (host && this.addDynamicRoot(host)) changed = true;
            continue;
          }
          const inside = cltMode === 'inside';
          const host = inside ? record.target : record.previousSibling;
          if (!host || host.nodeType !== 1) continue;
          if (typeof host.removeAttribute === 'function' && host.hasAttribute('data-clt-state')) {
            host.removeAttribute('data-clt-state');
          }
          this.blockTexts.delete(host);
          if (this.addDynamicRoot(host)) changed = true;
        }

        for (const node of record.addedNodes || []) {
          if (!node) continue;
          // 元素节点直接作为根；纯文本节点用它的父元素——
          // 框架常用 `el.textContent = '...'` 更新内容，此时 addedNodes 里只有 Text，
          // 老实现直接 `nodeType !== 1` 跳过，这类更新永远不会被翻译。
          // 直挂在 ShadowRoot 下的 Text 没有 parentElement，必须经 parentNode.host 落到宿主。
          const root = this.dynamicRootForNode(node);
          if (!root) continue;
          if (this.isOurNode(root)) continue; // 自己插入的节点会触发 mutation，排除掉避免自激
          if (node.nodeType === 1) {
            // 新插入的子树里可能有新的自定义组件：补挂 shadowRoot 监听
            if (this.observeShadowRootsIn(node)) changed = true;
            // 异步 attachShadow（插入时还没有 shadowRoot）靠延迟补挂兜住
            this.watchLateShadowRoots(node);
          }
          if (this.addDynamicRoot(root)) changed = true;
        }
      }

      // attachShadow 本身不会出现在 records 里：任何可观察的页面变更都是复查候选宿主的好时机，
      // 宿主可能刚在同一任务里挂载了 shadowRoot 并把首批内容写了进去。
      if (!changed) {
        if (this.shadowCandidates.size) this.sweepShadowCandidates();
        return;
      }
      // 关闭动态内容时仍记录变更根（便于诊断），但不触发补翻
      if (this.dynamicEnabled) this.scheduleDynamic();
      if (this.shadowCandidates.size) this.sweepShadowCandidates();
    }

    /**
     * 文本节点内容变化的处理。
     *
     * 三种情况必须分开：
     * 1. 变回快照里的原文 → 框架把译文写回原文，贴回译文；
     * 2. 仍是我们写进去的译文 → 自己的写入，忽略（防止自激）；
     * 3. 变成全新文字 → 旧快照作废，否则这个节点会被永远当成"已翻译"，
     *    新内容既不翻也还原不回来。
     *
     * @returns {boolean} 是否登记了新的变更根
     */
    trackCharacterData(record) {
      const node = record.target;
      if (!node) return false;
      const current = typeof node.nodeValue === 'string' ? node.nodeValue : '';
      const snapshot = this.replacedTexts.get(node);

      if (snapshot && snapshot.applied !== snapshot.original) {
        if (current === snapshot.original) {
          node.nodeValue = snapshot.applied;
          return false;
        }
        if (current === snapshot.applied) return false;
        // 页面把这段改成了新内容：旧快照必须清掉，否则新内容永远翻不了
        this.replacedTexts.delete(node);
        this.originalTexts.delete(node);
      }

      // 双语行内译文：原文被框架改写时先清掉过期译文，再登记动态根重翻
      const inlineRecord = this.inlineTranslations.get(node);
      if (inlineRecord) {
        if (current === inlineRecord.original) return false;
        if (inlineRecord.span && inlineRecord.span.isConnected) {
          try {
            inlineRecord.span.remove();
          } catch (err) {
            // 节点可能已被框架移除
          }
        }
        this.inlineTranslations.delete(node);
      }

      if (!CLT.domRules.normalizeText(current)) return false;
      const root = this.dynamicRootForNode(node);
      return root ? this.addDynamicRoot(root) : false;
    }

    /**
     * 可翻译属性变化的处理：与文本节点同构——
     * 写回原文则贴回译文，写成新值（或新增属性）则作废旧快照并重翻。
     *
     * @returns {boolean} 是否登记了新的变更根
     */
    trackAttributeChange(record) {
      const element = record.target;
      const attr = record.attributeName;
      if (!element || !attr || typeof element.getAttribute !== 'function') return false;
      // 我们自己的状态标记不参与翻译判定（也不在 attributeFilter 里，防御性跳过）
      if (attr === 'data-clt' || attr === 'data-clt-state' || attr === 'data-clt-mode') return false;
      // 显隐/状态属性和可翻译属性是两套语义：前者没有快照、不贴回译文，
      // 只判断"元素现在是否重新可见"，见 trackVisibilityChange。
      if (VISIBILITY_ATTRIBUTES.has(attr)) return this.trackVisibilityChange(element, attr);

      const records = this.attributeTexts.get(element);
      const snapshot = records ? records.get(attr) : null;
      const current = element.getAttribute(attr);

      if (snapshot && snapshot.applied !== snapshot.original) {
        if (current === snapshot.original) {
          element.setAttribute(attr, snapshot.applied);
          return false;
        }
        if (current === snapshot.applied) return false;
        records.delete(attr);
        if (!records.size) this.attributeTexts.delete(element);
      }

      if (!CLT.domRules.normalizeText(current || '')) return false;
      return this.addDynamicRoot(element);
    }

    /**
     * 显隐 / 状态属性变化（hidden / aria-hidden / popover / style / class）。
     *
     * 电商页的折叠规格、Tab、抽屉、骨架屏都是"同一批节点换可见性"，DOM 没有新增，
     * 旧实现只监听 childList + 可翻译属性，这类懒加载内容永远不会被翻译。
     *
     * 但 class/style 在 hover、动画里变化极频繁，不能每次无脑扫子树：
     * - 元素当前仍被跳过（hidden 还在 / aria-hidden="true" / popover / display:none）→ 不排；
     * - 页面级大容器（直接子元素过多）不跟着抖动重扫，交给内部真正的变更自己上报；
     * - 已翻过且文字没变、也没有新增子元素的卡片不重扫（isVisibilitySettled）。
     */
    trackVisibilityChange(element, attr) {
      if (!element || element.nodeType !== 1) return false;
      if (element.isConnected === false) return false;
      if (typeof element.hasAttribute === 'function' && element.hasAttribute('data-clt')) return false;
      if (this.isOurNode(element)) return false;
      // 主题切换会给 html/body 换 class：那是整页重扫，交给内部真正变化的子树
      const tag = String(element.tagName || '').toUpperCase();
      if (tag === 'HTML' || tag === 'BODY') return false;

      const current = typeof element.getAttribute === 'function' ? element.getAttribute(attr) : null;
      // 变成隐藏：这次切换不会带来可翻译内容（内容可能在别的分支里随后出现）
      if (attr === 'hidden' && current !== null) return false;
      if (attr === 'aria-hidden' && current === 'true') return false;
      if (attr === 'popover' && current !== null) return false;
      // 现在仍然命中硬跳过（translate=no / contenteditable / tooltip 类名等）
      if (CLT.domRules.shouldSkipElement(element)) return false;

      const children = element.children || [];
      // hover / 轮播动画会高频改 class、style：页面级容器不跟着重扫；
      // hidden / aria-hidden / popover 是语义化显隐切换（折叠规格、Tab、抽屉），不受此限
      const semanticVisibility = attr === 'hidden' || attr === 'aria-hidden' || attr === 'popover';
      if (!semanticVisibility && children.length > LIMITS.PAGE_VISIBILITY_MAX_CHILDREN) return false;

      // 只有真的"有内容"才排一轮：空壳占位、纯图标容器不值得扫
      const text = CLT.domRules.normalizeText(CLT.domRules.textOfBlock(element), {
        preserveNewlines: true
      });
      if (!text && !children.length) return false;

      if (this.isVisibilitySettled(element, text)) return false;
      return this.addDynamicRoot(element);
    }

    /**
     * 该元素是否"已经翻完且内容没变"——显隐切换时不必再扫一遍。
     *
     * 双语模式下译文是兄弟节点（data-clt），textOfBlock 会跳过它们，
     * 因此原文块翻过之后 textOfBlock 仍等于 blockTexts 里记的原文。
     */
    isVisibilitySettled(element, text) {
      if (!element || typeof element.hasAttribute !== 'function') return false;
      const current =
        typeof text === 'string'
          ? text
          : CLT.domRules.normalizeText(CLT.domRules.textOfBlock(element), {
              preserveNewlines: true
            });
      if (typeof current !== 'string') return false;

      // 沉浸式/动态补翻落盘后记录过的文本快照：相同即无需再扫（覆盖无 data-clt-state 的块）
      const settled = this.settledTexts.get(element);
      if (typeof settled === 'string' && settled === current) return true;

      if (element.hasAttribute('data-clt-state')) {
        const record = this.blockTexts.get(element);
        if (record && typeof record.original === 'string' && record.original === current) return true;
      }

      const skipped = this.skippedBlocks.get(element);
      return typeof skipped === 'string' && skipped === current;
    }

    /** 记录元素当前可见文本，用于显隐属性抖动时跳过重复扫描 */
    rememberSettledText(element, text) {
      if (!element || element.nodeType !== 1 || element.isConnected === false) return;
      const value =
        typeof text === 'string'
          ? text
          : CLT.domRules.normalizeText(CLT.domRules.textOfBlock(element), {
              preserveNewlines: true
            });
      if (value) this.settledTexts.set(element, value);
    }

    /** 记录一批动态根在本轮处理后的文本快照（未收完的 leftover 不记） */
    rememberSettledRoots(roots, leftover) {
      if (!roots || !roots.length) return;
      const blocked = leftover && leftover.length ? new Set(leftover) : null;
      for (const root of roots) {
        if (!root || !root.isConnected) continue;
        if (blocked && blocked.has(root)) continue;
        this.rememberSettledText(root);
      }
    }

    /** 变更记录里的节点对应的收集根：元素自身 → 父元素 → ShadowRoot 宿主 */
    dynamicRootForNode(node) {
      if (!node) return null;
      if (node.nodeType === 1) return node;
      if (node.parentElement) return node.parentElement;
      const parent = node.parentNode;
      if (parent && parent.nodeType === 11) return parent.host || null;
      return null;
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
      this.compactDynamicRoots();
      return true;
    }

    /**
     * 根节点队列超限时**合并**而不是丢弃。
     *
     * 旧实现 `splice(0, ...)` 直接扔掉最早到达的根：在高频追加的页面（信息流、
     * 聊天窗口）上，最先出现的新内容恰恰会被丢掉，而且无从察觉。
     * 这里改成把超限部分合并到它们的最近公共祖先——一次扫描覆盖全部，
     * 已经被翻过的节点由 isSkipped 提前滤掉，不会重复占预算。
     */
    compactDynamicRoots() {
      const max = LIMITS.PAGE_DYNAMIC_MAX_ROOTS;
      if (!Number.isInteger(max) || max <= 0) return;
      if (this.dynamicRoots.length <= max) return;

      const overflow = this.dynamicRoots.splice(0, this.dynamicRoots.length - max);
      const ancestor = this.commonAncestorOf(overflow);
      if (!ancestor) {
        // 找不到公共祖先（多见于节点已被框架移除）：保留超限队列，下一轮分批处理
        this.dynamicRoots.unshift(...overflow);
        this.dynamicPending = true;
        return;
      }

      // 这个祖先已经覆盖了超限的全部根，与它重复的条目可以顺手去掉
      this.dynamicRoots = this.dynamicRoots.filter(
        (node) => node !== ancestor && !(typeof ancestor.contains === 'function' && ancestor.contains(node))
      );
      this.dynamicRoots.unshift(ancestor);
      this.mark('dynamic-compact', {
        overflow: overflow.length,
        ancestor: ancestor.tagName || 'node',
        roots: this.dynamicRoots.length
      });
    }

    /** 组合树上的父节点：跨 ShadowRoot 时落到宿主元素，便于求共同祖先 */
    composedParent(node) {
      if (!node) return null;
      if (node.nodeType === 11) return node.host || null;
      if (node.parentElement) return node.parentElement;
      const parent = node.parentNode;
      if (!parent) return null;
      if (parent.nodeType === 11) return parent.host || null;
      if (parent.nodeType === 1 || parent.nodeType === 9) return parent;
      return null;
    }

    ancestorChain(node) {
      const chain = [];
      let current = node && node.nodeType === 11 ? node.host || null : node;
      let guard = 0;
      while (current && guard < 4096) {
        chain.push(current);
        current = this.composedParent(current);
        guard += 1;
      }
      return chain;
    }

    /** 一组节点的最近公共祖先（含自身）；跨 shadow 边界时退回宿主元素 */
    commonAncestorOf(nodes) {
      if (!nodes || !nodes.length) return null;
      let candidates = null;
      for (const raw of nodes) {
        if (!raw) continue;
        const node = raw.nodeType === 11 ? raw.host || null : raw;
        if (!node) continue;
        const chain = this.ancestorChain(node);
        if (!chain.length) continue;
        if (!candidates) {
          candidates = chain;
          continue;
        }
        const targetSet = new Set(chain);
        let common = null;
        for (const candidate of candidates) {
          if (targetSet.has(candidate)) {
            common = candidate;
            break;
          }
        }
        if (!common) return null;
        candidates = chain.slice(chain.indexOf(common));
      }
      if (!candidates || !candidates.length) return null;
      let ancestor = candidates[0];
      // 合并到 documentElement 及以上没有意义（等于整页重扫），改用 body 兜住
      if (ancestor && ancestor.nodeType === 9) ancestor = ancestor.body || ancestor.documentElement;
      return ancestor && ancestor.isConnected ? ancestor : null;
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
     *
     * 并发：同一时刻只允许一路真正执行（dynamicRunning）。多路同时触发时只置
     * dynamicPending，由正在执行的那一路在 finally 里接棒，绝不会出现两路同时
     * 推进 dynamicUnits/total/processed 把计数踩乱的情况。
     */
    async translateDynamic() {
      if (!this.dynamicRoots.length) return;

      // 已经有一路在跑：合并进待办，等它结束后接棒
      if (this.dynamicRunning) {
        this.dynamicPending = true;
        return;
      }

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

      const token = this.runToken;
      this.dynamicRunning = true;
      try {
        await this.runDynamicPass(token);
      } catch (err) {
        const code = err && err.code;
        if (code === ERROR_CODES.CANCELLED) return;
        if (FATAL_CODES.has(code)) {
          this.fail(err);
          this.disconnectObserver();
          return;
        }
        console.warn('[CLT] 动态补翻失败：', err && err.message ? err.message : err);
      } finally {
        this.dynamicRunning = false;
        // 不足 10 条的动态译文也必须落库：否则刷新后同样的内容又要重新推理一遍
        try {
          await this.flushWrites();
        } catch (err) {
          // 缓存写入失败不影响页面，静默忽略
        }
        // 只允许同一轮任务收尾：恢复原文/重新开始会换 token
        if (token === this.runToken) {
          if (this.dynamicRoots.length) {
            if (this.dynamicWaitLazy) {
              // 本轮只是把工作分流给懒加载：保留待办，由 flushLazyQueue 结束后接手
              this.dynamicPending = true;
            } else {
              // 运行期又攒下了新的变更：立刻接着处理（防抖会让它们多等 400ms）
              this.dynamicPending = false;
              this.scheduleDynamic(0);
            }
          } else if (this.dynamicPending) {
            this.dynamicPending = false;
          }
          this.dynamicWaitLazy = false;
          // 反方向唤醒：动态补翻让位期间攒下的懒加载队列由这里接手
          if (!this.lazyRunning && this.lazyQueueUnits.length && this.lazyObserver) {
            this.scheduleLazyFlush();
          }
        }
      }
    }

    /** 单轮动态补翻：收集变更子树 → 过滤已处理 → 按批翻译（与主流程共用预算与合并策略） */
    async runDynamicPass(token) {
      this.dynamicWaitLazy = false;
      const remaining =
        this.maxDynamicUnits - this.stats.dynamicUnits - this.dynamicLazyPending;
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
      /** 本轮没能收完的根（截断）：有真实进展时留回队列，下一轮从"已翻前缀之后"继续 */
      const leftover = [];
      const visitedRoots = [];
      const failedBefore = this.stats.failed;

      const seenRoots = new Set();
      for (let index = 0; index < roots.length; index += 1) {
        let root = roots[index];
        if (!root || !root.isConnected) continue;
        if (token !== this.runToken) return;

        // 变更根落在已翻双语块内部：提升到该块统一重翻，避免块内 inplace 单元被跳过
        const blockOwner = this.translatedBlockOwnerOf(root);
        if (blockOwner && blockOwner.isConnected) root = blockOwner;
        if (seenRoots.has(root)) continue;
        seenRoots.add(root);

        // 块自身文字已被改写：先清掉过期译文和状态标记，再整块收集
        if (this.isBlockTextStale(root)) this.dropStaleBlockTranslation(root);

        // 变更子树里可能出现新的自定义组件：补挂 shadowRoot 监听
        this.observeShadowRootsIn(root);
        // 异步 attachShadow 的元素也要再兜一次（补挂成功会自己排一轮）
        this.watchLateShadowRoots(root);

        // 注意：不再临时摘掉 root 的 data-clt-state。
        // 收集阶段已经不会因这个标记整棵剪枝（见 domRules.shouldSkipAttributes），
        // 摘掉反而会让 isUnitHandled 认不出"这块已经翻过"，导致同一容器被反复重翻。
        if (CLT.domRules.shouldSkipElement(root)) continue;
        visitedRoots.push(root);

        const collected = CLT.pageCollector.collect(root, {
          maxUnits: Math.max(1, remaining - collectedUnits.length),
          maxChars: LIMITS.PAGE_DYNAMIC_MAX_CHARS,
          // 必须带上当前模式：漏传会退回 collector 的默认值 bilingual，
          // 于是沉浸式页面里新插入的内容仍然冒出 .clt-tr 块（节点混搭）。
          mode: this.mode,
          // 已翻译过的节点直接丢弃且不占预算：沉浸式下重扫父容器时，
          // 前面成百上千段旧译文会把窗口吃光，末尾的新段落永远收集不到。
          isSkipped: (unit) => this.isUnitHandled(unit)
        });

        for (const unit of collected.units) {
          // 块自身文字被改写：旧译文与标记先清掉，否则这一块会被当成"已翻译"
          // 永远跳过，页面上还留着过期译文。
          const staleOwner = this.staleBlockOwner(unit);
          if (staleOwner) this.dropStaleBlockTranslation(staleOwner);
          collectedUnits.push(unit);
        }

        const hitUnitBudget = collectedUnits.length >= remaining;
        if (collected.truncated || hitUnitBudget) {
          // 截断：该根与尚未遍历的兄弟根都留回队列（保持原有文档顺序）
          leftover.push(root);
          for (let rest = index + 1; rest < roots.length; rest += 1) {
            if (roots[rest]) leftover.push(roots[rest]);
          }
          break;
        }
      }

      const fresh = [];
      let deferred = 0;
      for (const unit of collectedUnits) {
        if (this.isUnitHandled(unit)) continue;
        // 还在懒加载队列里等视口：把待翻文本同步成最新内容，交给懒加载那一轮处理，
        // 避免同一段内容被两条链路各翻一遍。
        if (this.syncLazyPending(unit)) {
          deferred += 1;
          continue;
        }
        // 已经排进 FrameWriter、还没落盘：data-clt-state 要等 commit 才打上
        const element = unitElement(unit);
        if (element && this.pendingApply.has(element)) continue;
        fresh.push(unit);
      }

      // 截断后必须真有进展才续排，否则同一个超预算容器会在 0ms 定时器上原地死循环
      // （已翻前缀不占预算，下一轮自然会从剩下的新内容开始收集）。
      const requeue = () => {
        if (!leftover.length) return;
        const alive = leftover.filter((root) => root && root.isConnected);
        if (!alive.length) return;
        this.dynamicRoots.unshift(...alive);
        this.dynamicPending = true;
        this.mark('dynamic-requeue', { roots: alive.length });
      };

      if (!fresh.length) {
        this.rememberSettledRoots(visitedRoots, leftover);
        if (leftover.length && deferred > 0) {
          requeue();
          this.dynamicWaitLazy = true;
        }
        return;
      }

      // 自动模式下页面级源语言可能仍是 'auto'（no-units / 同语言早退的页面后来才渲染正文）：
      // 必须在预取之前补一次检测，否则这批外语段落会被判定为"已是目标语言"全部跳过。
      if (this.autoSource && (!this.pairInfo.src || this.pairInfo.src === 'auto')) {
        await this.resolveDynamicSource(fresh, token);
        if (token !== this.runToken) return;
      }

      // 动态卡片流常常一次就新增几十张卡：与主流程一致地按视口分流，
      // 屏外的挂回 lazyObserver 等滚动再翻（dynamicRunning 因此不会长时间占锁）。
      const ready = await this.splitDynamicByViewport(fresh, token);
      if (token !== this.runToken) return;

      if (this.cacheEnabled) await this.prefetchCache(ready);
      if (token !== this.runToken) return;

      const result = await this.runDynamicUnits(ready, token, remaining);
      if (token !== this.runToken) return;
      const handled = result.handled;
      const skippedUnits = result.skipped;

      if (this.stats.failed === failedBefore) {
        this.rememberSettledRoots(visitedRoots, leftover);
      }
      if (handled > 0 || skippedUnits > 0) {
        requeue();
      } else if (leftover.length > 0) {
        const lazySplit = fresh.length - ready.length;
        if (deferred > 0 || lazySplit > 0) {
          requeue();
          this.dynamicWaitLazy = true;
        }
      }

      const budgetUsed = this.stats.dynamicUnits;
      const budgetExhausted = budgetUsed >= this.maxDynamicUnits;
      this.mark('dynamic', {
        collected: fresh.length,
        ready: ready.length,
        deferred,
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

    /**
     * 动态补翻的视口分流：单元数量达到懒加载阈值时，只立即翻屏内/预热内容，
     * 屏外的挂回持久观察器。返回本轮立即翻译的单元。
     *
     * 复用了主流程的 measureViewport / observeLazyUnits：一个元素可能同时承载
     * 属性与正文单元，observeLazyUnits 的按元素分组逻辑正好适用。
     */
    async splitDynamicByViewport(units, token) {
      if (!units.length) return units;
      if (typeof IntersectionObserver === 'undefined') return units;
      if (units.length < LIMITS.PAGE_LAZY_MIN_UNITS) return units;

      const visible = await this.measureViewport(units);
      if (token !== this.runToken) return [];

      const eager = [];
      const lazy = [];
      let prewarm = 0;

      for (const unit of units) {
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

      if (!lazy.length) return eager;

      const unobserved = this.observeLazyUnits(lazy);
      const unobservedSet = new Set(unobserved);
      let reserved = 0;
      for (const unit of lazy) {
        if (!unit || unobservedSet.has(unit)) continue;
        unit.__cltDynamic = true;
        reserved += 1;
      }
      this.dynamicLazyPending += reserved;
      if (unobserved.length) eager.push(...unobserved);
      // 没观测到的单元立刻翻，所以只有真正挂上的才计入"待滚入视口"
      this.total += reserved;
      this.lazyEnabled = this.lazyWaiting + this.lazyQueued > 0 || !!this.lazyObserver;

      this.mark('viewport', {
        strategy: 'dynamic-lazy',
        eager: eager.length,
        lazy: lazy.length,
        unobserved: unobserved.length,
        prewarm,
        rootMargin: LIMITS.PAGE_LAZY_ROOT_MARGIN
      });
      return eager;
    }

    /**
     * 动态补翻的落盘循环：按批 + 短句合并（与主流程同一套 makeBatches / planMergeGroups）。
     *
     * 只有真正产出译文（推理或缓存命中）才推进动态预算与进度：
     * 失败/缺模型/未落地的单元不占配额，否则几个坏段落就能把预算吃光。
     *
     * @returns {Promise<{handled:number, skipped:number}>}
     *   handled = 真正落地的单元数；skipped = 本轮确认无需翻译（目标语言）的单元数
     */
    async runDynamicUnits(units, token, remaining) {
      let handled = 0;
      let skippedUnits = 0;
      const finish = () => ({ handled, skipped: skippedUnits });
      if (!units.length) return finish();

      const batches = makeBatches(units, {
        maxNodes: LIMITS.PAGE_BATCH_MAX_NODES,
        maxChars: LIMITS.PAGE_BATCH_MAX_CHARS
      });

      for (const batch of batches) {
        if (token !== this.runToken) return finish();
        if (!this.controller || this.controller.signal.aborted) return finish();
        if (handled >= remaining) return finish();

        // 短句合并只在这批内进行：卡片标题/价格/标签常常是连续短块，
        // 合并后一次请求翻完，信息流页面的吞吐提升最明显。
        const groups = await this.planMergeGroups(batch);
        const groupOf = new Map();
        for (const group of groups) {
          for (const unit of group.units) groupOf.set(unit, group);
        }
        const handledGroups = new Set();

        for (const unit of batch) {
          if (token !== this.runToken) return finish();
          if (!this.controller || this.controller.signal.aborted) return finish();
          if (handled >= remaining) return finish();

          const group = groupOf.get(unit);
          if (group) {
            if (handledGroups.has(group)) continue;
            handledGroups.add(group);
          }

          const landedBefore = this.stats.translated + this.stats.cacheHits;
          try {
            if (group) await this.translateGroup(group, token, 'background');
            else await this.translateUnit(unit, token, 'background');
          } catch (err) {
            const code = err && err.code;
            if (code === ERROR_CODES.CANCELLED) return finish();
            if (FATAL_CODES.has(code)) {
              // 致命错误不能静默吞掉：整页已不可能继续翻译，必须显式失败并停掉观察器
              this.fail(err);
              this.disconnectObserver();
              return finish();
            }
            this.stats.failed += 1;
          }

          // 只按真正落地的增量计数：合并组部分失败/跳过时不能整组消耗配额
          const landed = Math.max(0, this.stats.translated + this.stats.cacheHits - landedBefore);
          if (landed > 0) {
            const count = group ? Math.min(group.units.length, landed) : 1;
            handled += count;
            this.stats.dynamicUnits += count;
            this.total += count;
            this.processed += count;
          }
          const groupUnits = group ? group.units : [unit];
          skippedUnits += groupUnits.filter((item) => item && item.__cltSkipped).length;
          await yieldToMain();
        }
      }

      return finish();
    }

    /**
     * 该块是否"上一次注入留下的已翻块"（本实例没有它的原文快照）。
     *
     * 只影响块级单元：收集阶段不再因 data-clt-state 整棵剪枝，但整页首次收集时
     * 命中这种残留标记要跳过，否则会在旧译文旁边再插一条。
     * 动态补翻走 isUnitHandled（带 blockTexts 判定），不能用这条规则。
     */
    isForeignTranslatedBlock(unit) {
      if (!unit || !unit.el) return false;
      if (unit.mode !== 'sibling' && unit.mode !== 'inside' && unit.mode !== 'block') return false;
      const element = unit.el;
      if (typeof element.hasAttribute !== 'function' || !element.hasAttribute('data-clt-state')) {
        return false;
      }
      return !this.blockTexts.has(element);
    }

    /**
     * 该单元是否已经处理过。
     *
     * 动态收集时用它做两件事：不做重复翻译，也不让已完成的节点占用字符/单元预算。
     * 注意「块自身文字被改写」必须返回 false——否则新内容会被当成已翻译永久跳过。
     */
    isUnitHandled(unit) {
      if (!unit) return true;

      if (unit.mode === 'attribute' || unit.mode === 'placeholder') {
        const element = unit.el;
        const attr = unit.attr || 'placeholder';
        const records = element ? this.attributeTexts.get(element) : null;
        const snapshot = records ? records.get(attr) : null;
        const current =
          typeof element.getAttribute === 'function' ? element.getAttribute(attr) : null;
        if (snapshot && current === snapshot.applied) return true;
        const skipped = element ? this.skippedAttributes.get(element) : null;
        return !!(skipped && skipped.has(attr) && skipped.get(attr) === current);
      }

      if (unit.mode === 'inline') {
        const node = unit.node;
        if (!node) return true;
        if (this.translatedBlockOwnerOf(node)) return true;
        if (
          this.isInlineTranslated(node) &&
          CLT.domRules.normalizeText(node.nodeValue || '') === unit.text
        ) {
          return true;
        }
        const skippedValue = this.skippedTexts.get(node);
        return typeof skippedValue === 'string' && skippedValue === node.nodeValue;
      }

      if (unit.mode === 'inplace' || unit.mode === 'inplace-group' || unit.mode === 'inplace-run') {
        let nodes = [];
        if (unit.mode === 'inplace-run') {
          nodes = Array.isArray(unit.runNodes) ? unit.runNodes.map((item) => item && item.node) : [];
        } else if (unit.mode === 'inplace-group') {
          nodes = Array.isArray(unit.nodes) ? unit.nodes : [];
        } else if (unit.node) {
          nodes = [unit.node];
        }
        // 文本节点落在"已经整块翻译过"的原文块里（控件区重扫、祖先容器合并后）：
        // 这块由块级单元负责，不能再用原地替换把原文覆盖一遍。
        if (nodes.length && this.translatedBlockOwnerOf(nodes[0])) return true;
        let live = 0;
        for (const node of nodes) {
          if (!node) continue;
          live += 1;
          if (this.isTranslationApplied(node)) continue;
          this.discardStaleTranslation(node);
          const skippedValue = this.skippedTexts.get(node);
          if (typeof skippedValue === 'string' && skippedValue === node.nodeValue) continue;
          return false;
        }
        return live > 0;
      }

      const element = unit.el;
      if (!element || typeof element.hasAttribute !== 'function') return true;
      if (element.hasAttribute('data-clt-state')) {
        const record = this.blockTexts.get(element);
        // 记过原文且内容已变：不是"已处理"，需要重翻（旧译文由 dropStaleBlockTranslation 清掉）
        if (record && typeof record.original === 'string' && record.original !== unit.text) {
          return false;
        }
        return true;
      }
      const skipped = this.skippedBlocks.get(element);
      return typeof skipped === 'string' && skipped === unit.text;
    }

    /**
     * 记录本轮已判定为"目标语言/无需翻译"的单元。
     * 动态补翻的收集预算只跳过真正已处理的单元；没有这层快照，目标语言前缀会
     * 反复占满动态字符窗口，导致窗口之后的内容永远收不到。
     */
    markUnitSkipped(unit) {
      if (!unit || typeof unit !== 'object') return;
      unit.__cltSkipped = true;
      if (unit.mode === 'attribute' || unit.mode === 'placeholder') {
        const element = unit.el;
        const attr = unit.attr || 'placeholder';
        if (element && typeof element.getAttribute === 'function') {
          const current = element.getAttribute(attr);
          if (typeof current === 'string') {
            let records = this.skippedAttributes.get(element);
            if (!records) {
              records = new Map();
              this.skippedAttributes.set(element, records);
            }
            records.set(attr, current);
          }
        }
        return;
      }
      if (unit.mode === 'inline') {
        const node = unit.node;
        if (node && node.nodeType === 3 && typeof node.nodeValue === 'string') {
          this.skippedTexts.set(node, node.nodeValue);
        }
        if (unit.el) this.rememberSettledText(unit.el);
        return;
      }
      if (unit.mode === 'inplace' || unit.mode === 'inplace-group' || unit.mode === 'inplace-run') {
        let nodes = [];
        if (unit.mode === 'inplace-run') {
          nodes = Array.isArray(unit.runNodes) ? unit.runNodes.map((item) => item && item.node) : [];
        } else if (unit.mode === 'inplace-group') {
          nodes = Array.isArray(unit.nodes) ? unit.nodes : [];
        } else if (unit.node) {
          nodes = [unit.node];
        }
        for (const node of nodes) {
          if (node && node.nodeType === 3 && typeof node.nodeValue === 'string') {
            this.skippedTexts.set(node, node.nodeValue);
          }
        }
        if (unit.el) this.rememberSettledText(unit.el);
        return;
      }
      const element = unit.el;
      if (element && element.nodeType === 1 && typeof unit.text === 'string') {
        this.skippedBlocks.set(element, unit.text);
      }
    }

    /** 已翻双语块自身文字是否已被框架改写（旧译文已过期） */
    isBlockTextStale(element) {
      if (!element || element.nodeType !== 1 || typeof element.hasAttribute !== 'function') return false;
      if (!element.hasAttribute('data-clt-state')) return false;
      const record = this.blockTexts.get(element);
      if (!record || typeof record.original !== 'string') return false;
      const current = CLT.domRules.normalizeText(CLT.domRules.textOfBlock(element), {
        preserveNewlines: true
      });
      return current !== record.original;
    }

    /** 释放一个动态懒加载单元的预算预留（落地/失败/丢弃都走这里） */
    releaseDynamicLazyUnit(unit) {
      if (!unit || !unit.__cltDynamic) return false;
      unit.__cltDynamic = false;
      this.dynamicLazyPending = Math.max(0, this.dynamicLazyPending - 1);
      return true;
    }

    /** 批次失败/取消时，释放该批仍挂着的动态懒加载预留 */
    releasePendingDynamicUnits(units) {
      for (const unit of units || []) this.releaseDynamicLazyUnit(unit);
    }

    /**
     * 节点是否落在本实例已翻译的原文块里（data-clt-state + blockTexts 记录）。
     * 只用来阻止"块级译文已经渲染，走原地替换再覆盖一遍原文"的重复收集。
     */
    translatedBlockOwnerOf(node) {
      let element = node && node.nodeType === 3 ? node.parentElement : node;
      let guard = 0;
      while (element && guard < 512) {
        if (
          typeof element.hasAttribute === 'function' &&
          element.hasAttribute('data-clt-state') &&
          this.blockTexts.has(element)
        ) {
          return element;
        }
        element = element.parentElement || (element.parentNode && element.parentNode.host) || null;
        guard += 1;
      }
      return null;
    }

    /**
     * 块单元对应的元素是否"旧译文已过期"（自身文字被框架整块换掉）。
     * @returns {Element|null} 过期块的元素
     */
    staleBlockOwner(unit) {
      if (!unit) return null;
      if (
        unit.mode === 'inplace' ||
        unit.mode === 'inplace-group' ||
        unit.mode === 'inplace-run' ||
        unit.mode === 'inline' ||
        unit.mode === 'attribute' ||
        unit.mode === 'placeholder'
      ) {
        return null;
      }
      const element = unit.el;
      if (!element || typeof element.hasAttribute !== 'function') return null;
      const record = this.blockTexts.get(element);
      if (!record || typeof record.original !== 'string') return null;
      if (record.original === unit.text) return null;
      return element;
    }

    /**
     * 清掉一个已过期块的旧译文：兄弟位置的双语节点 + 内部插入节点 + 状态标记 + 快照。
     * 只按 data-clt-for 匹配，绝不误删相邻段落的译文。
     */
    dropStaleBlockTranslation(element) {
      if (!element) return;
      const record = this.blockTexts.get(element);
      const id = record && record.id ? record.id : null;

      const parent = element.parentNode;
      if (parent && parent.childNodes) {
        const kids = parent.childNodes;
        for (let i = kids.length - 1; i >= 0; i -= 1) {
          const node = kids[i];
          if (!this.isOurNode(node)) continue;
          const forId =
            typeof node.getAttribute === 'function' ? node.getAttribute('data-clt-for') : null;
          if (id) {
            if (forId !== id) continue;
          } else if (element.nextElementSibling !== node) {
            // 没有快照（旧版本留下的痕迹）：只敢动紧跟在元素后面的那一个
            continue;
          }
          node.remove();
        }
      }

      const own = element.childNodes || [];
      for (let i = own.length - 1; i >= 0; i -= 1) {
        const node = own[i];
        if (!this.isOurNode(node)) continue;
        node.remove();
      }

      if (typeof element.removeAttribute === 'function') element.removeAttribute('data-clt-state');
      this.blockTexts.delete(element);
    }

    /**
     * 该元素是否还有等待懒加载的单元。
     *
     * 有就把本轮新收集到的内容同步给待翻单元，交给滚入视口后的懒加载批次处理——
     * 否则同一段内容会翻两遍、进度也会重复计数。
     *
     * 注意"不能吞掉更新"：待翻单元只是**在等视口**，框架仍会继续水合它
     * （替换文本节点、增加子标签、从 inplace 变成 inplace-run）。这时只改 text
     * 不够——滚动进视口后按已脱离文档的旧 node 写入会整段失败。
     *
     * @returns {boolean} true = 已由懒加载链路接管（本轮动态补翻不要再处理）
     */
    syncLazyPending(unit) {
      const element = unitElement(unit);
      if (!element) return false;

      const waiting = this.lazyByElement.get(element);
      if (!waiting && !this.lazyQueueUnits.length) return false;

      const pending = waiting ? waiting.slice() : [];
      let queued = 0;
      for (const candidate of this.lazyQueueUnits) {
        if (unitElement(candidate) === element) {
          pending.push(candidate);
          queued += 1;
        }
      }
      if (!pending.length) return false;

      // 只有「同一元素上正好一个待翻单元、模式没变、且还没进批」时才能就地换内容：
      // 多单元（title + 正文）或模式变化（inplace → inplace-run）时替换字段会让
      // 另一份单元绑错节点，所以一律作废旧单元、交给本轮动态补翻重收。
      if (queued === 0 && pending.length === 1 && pending[0].mode === unit.mode) {
        const sameAttr =
          unit.mode !== 'attribute' && unit.mode !== 'placeholder'
            ? true
            : (pending[0].attr || 'placeholder') === (unit.attr || 'placeholder');
        if (sameAttr) {
          this.adoptLazyUnit(pending[0], unit);
          return true;
        }
        // 不同属性（如已有 title 待翻时新增 aria-label）：保留旧属性等待懒加载，
        // 新属性继续走本轮动态补翻，不能把旧单元顶掉后丢掉。
        return false;
      }

      this.dropLazyPending(element, pending);
      return false;
    }

    /**
     * 用新收集到的单元覆盖旧的待翻单元：id 保持不变（FrameWriter 的 data-clt-for 仍对得上），
     * 但所有"指向 DOM"的字段必须一起换新，否则会写到已经脱离文档的旧节点上。
     */
    adoptLazyUnit(target, unit) {
      if (!target || !unit) return;
      target.text = unit.text;
      target.chars = typeof unit.chars === 'number' ? unit.chars : (unit.text || '').length;
      if (unit.node !== undefined) target.node = unit.node;
      if (unit.nodes !== undefined) target.nodes = unit.nodes;
      if (unit.runNodes !== undefined) target.runNodes = unit.runNodes;
      if (unit.runSeparators !== undefined) target.runSeparators = unit.runSeparators;
      if (unit.groupParts !== undefined) target.groupParts = unit.groupParts;
      if (unit.lead !== undefined) target.lead = unit.lead;
      if (unit.trail !== undefined) target.trail = unit.trail;
      if (unit.nodeIndex !== undefined) target.nodeIndex = unit.nodeIndex;
      if (unit.el !== undefined) target.el = unit.el;
      if (unit.attr !== undefined) target.attr = unit.attr;
      // 之前的源语言判定是针对旧文本做的，必须重判
      target.__cltSourceResolved = false;
      target.__cltSource = null;
    }

    /**
     * 精确摘掉某元素上的待翻单元，并同步 lazyWaiting / lazyQueued 计数。
     * 只动与这个元素相关的条目：全局清空会把别的卡片一起丢掉。
     */
    dropLazyPending(element, pending) {
      const drop = new Set(pending);
      let removedQueued = 0;
      for (let i = this.lazyQueueUnits.length - 1; i >= 0; i -= 1) {
        if (!drop.has(this.lazyQueueUnits[i])) continue;
        this.lazyQueueUnits.splice(i, 1);
        removedQueued += 1;
      }

      let removedWaiting = 0;
      const waiting = this.lazyByElement.get(element);
      if (waiting) {
        const kept = waiting.filter((item) => !drop.has(item));
        removedWaiting = waiting.length - kept.length;
        if (kept.length) {
          this.lazyByElement.set(element, kept);
        } else {
          this.lazyByElement.delete(element);
          if (this.lazyObserver) {
            try {
              this.lazyObserver.unobserve(element);
            } catch (err) {
              // 元素可能已经被框架移除，忽略
            }
          }
        }
      }
      for (const item of drop) {
        this.releaseDynamicLazyUnit(item);
        this.lazyUnits.delete(item);
      }

      this.lazyWaiting = Math.max(0, this.lazyWaiting - removedWaiting);
      this.lazyQueued = Math.max(0, this.lazyQueued - removedQueued);
      if (removedWaiting || removedQueued) {
        this.mark('lazy-drop', { waiting: removedWaiting, queued: removedQueued });
      }
      return removedWaiting + removedQueued;
    }

    /**
     * 自动模式下补做页面级源语言检测（主要用于 no-units / same-language 早退之后
     * 才渲染出正文的 SPA：页面没有 <html lang>，逐单元判定又无从下手）。
     *
     * @returns {Promise<string|null>} 解析出的源语言；无法判定时返回 null
     */
    async resolveDynamicSource(units, token) {
      const target = this.pairInfo.tgt;

      // 页面在 no-units / same-language 早退之后才渲染正文时，<html lang> 往往已经就位。
      // 直接采信比检测模型可靠得多：短商品标题、品牌词会让检测置信度低到无法采信，
      // 检测模型也可能还没下载（NEED_USER_GESTURE）——结果整页停在 'auto' 永不翻译。
      const htmlLang = documentLanguage();
      if (htmlLang && !CLT.lang.isSameLanguage(htmlLang, target)) {
        return this.applyDynamicSource(units, htmlLang, 'html-lang', 1);
      }

      const sample = this.sampleFromUnits(units, target) || this.sampleText(target);
      if (!sample) return null;

      let detection;
      try {
        detection = await CLT.detector.resolveSource(sample, {
          target,
          timeoutMs: LIMITS.PAGE_DETECT_TIMEOUT_MS
        });
      } catch (err) {
        return null;
      }
      if (token !== this.runToken) return null;
      if (!detection || !detection.ok) {
        const code = detection && detection.error ? detection.error.code : null;
        if (code === ERROR_CODES.NEED_USER_GESTURE) this.recordMissingModel({ kind: 'detector' });
        return null;
      }

      const lang = detection.data && detection.data.lang;
      if (!lang || CLT.lang.isSameLanguage(lang, target)) return null;

      return this.applyDynamicSource(
        units,
        lang,
        `dynamic:${(detection.data && detection.data.strategy) || 'detected'}`,
        Number(detection.data && detection.data.confidence) || 0
      );
    }

    /** 落定页面级源语言，并作废本轮单元此前按 'auto'/旧页面语言做的判定 */
    applyDynamicSource(units, lang, strategy, confidence) {
      const target = this.pairInfo.tgt;
      this.pairInfo = { src: lang, tgt: target };
      this.enginePair = { source: lang, target };
      this.sourceStrategy = strategy;
      this.sourceConfidence = Number(confidence) || 0;
      // 之前的单元级判定都是在"源语言未知"下做的（结果多为 null），必须整体作废
      this.unitLang.clear();
      for (const unit of units || []) {
        if (!unit || typeof unit !== 'object') continue;
        unit.__cltSourceResolved = false;
        unit.__cltSource = null;
      }
      this.mark('resolve-dynamic', {
        source: lang,
        strategy,
        confidence: this.sourceConfidence
      });
      return lang;
    }

    /** 用一批待翻单元取样（页面级 sampleText 依赖 this.units，动态场景下可能是空的） */
    sampleFromUnits(units, target) {
      const parts = [];
      let chars = 0;
      for (const unit of units || []) {
        if (!unit || typeof unit.text !== 'string' || !unit.text) continue;
        if (CLT.lang.looksLikeTarget(unit.text, target)) continue;
        parts.push(unit.text);
        chars += unit.text.length;
        if (chars >= 500) break;
      }
      return parts.join(' ').slice(0, 600);
    }
  }

  CLT.content = CLT.content || {};
  CLT.content.PageTranslator = PageTranslator;
  CLT.content.PAGE_STATUS = STATUS;
})();
