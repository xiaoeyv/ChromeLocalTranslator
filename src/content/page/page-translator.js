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

  function emptyStats() {
    return {
      translated: 0,
      inplace: 0,
      skipped: 0,
      skippedSameLanguage: 0,
      failed: 0,
      cacheHits: 0,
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
      /** 原地替换的快照：Map<Text, {original, applied}>，restore 时逐条还原 */
      this.replacedTexts = new Map();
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
        mode: this.mode
      };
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
      this.dynamicRoots.length = 0;
      this.dynamicPending = false;
      this.error = null;
      this.note = null;
      this.stats = emptyStats();
      this.processed = 0;
      this.finishedAt = 0;

      const collected = CLT.pageCollector.collect(document.body, {
        maxUnits: LIMITS.PAGE_MAX_UNITS,
        maxChars: LIMITS.PAGE_MAX_CHARS,
        mode
      });

      this.units = collected.units;
      this.total = collected.units.length;
      this.totalChars = collected.chars;
      this.truncated = collected.truncated;
      this.stats.truncated = collected.truncated;

      console.info(
        `[CLT] 收集完成：${this.total} 段 / ${this.totalChars} 字符${this.truncated ? '（已达预算上限）' : ''}`
      );

      if (this.total === 0) {
        this.status = STATUS.DONE;
        this.note = 'no-units';
        this.finishedAt = Date.now();
        return { ok: true, data: this.snapshot() };
      }

      // 快路径：**每一段**都已是目标语言，才整页不翻。
      // 只要还夹着一段外语，就必须继续走（按单元逐段判定），不能因为样本是中文就整页放弃。
      const targetLike = this.units.filter((unit) => CLT.lang.looksLikeTarget(unit.text, target));
      if (targetLike.length === this.units.length) {
        this.status = STATUS.DONE;
        this.note = 'same-language';
        this.finishedAt = Date.now();
        return { ok: true, data: this.snapshot() };
      }

      let resolvedSource = source;
      if (source === 'auto') {
        // 样本只取"非目标语言"的单元：否则混合页面会被中文样本带偏，判成整页中文
        const detection = await CLT.detector.resolveSource(this.sampleText(target), { target });
        if (!detection.ok) {
          this.status = STATUS.ERROR;
          this.error = detection.error;
          return { ok: false, error: detection.error };
        }
        resolvedSource = detection.data.lang;
      }

      // 两套命名各司其职：pairInfo 是 UI 契约（PageState.pair = {src,tgt}），
      // enginePair 是引擎入参（{source,target}）。混用会让引擎拿到 undefined 目标语言。
      this.pairInfo = { src: resolvedSource, tgt: target };
      this.enginePair = { source: resolvedSource, target };

      // 页面语言 == 目标语言，且没有任何"明确属于别的文字"的单元 → 才算整页无需翻译
      if (CLT.lang.isSameLanguage(resolvedSource, target) && !this.hasForeignUnits(target)) {
        this.status = STATUS.DONE;
        this.note = 'same-language';
        this.finishedAt = Date.now();
        return { ok: true, data: this.snapshot() };
      }

      CLT.pageStyles.inject();

      this.controller = new AbortController();
      this.status = STATUS.RUNNING;
      this.startedAt = Date.now();
      this.runToken += 1;
      this.runPromise = this.run(this.runToken);

      return { ok: true, data: this.snapshot() };
    }

    /** 中止当前任务（不清理已插入的译文） */
    cancel() {
      // 作废代际：在途的 run 恢复后会自行退出，不会再写统计或 finish
      this.runToken += 1;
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

      // 2) 再删除双语插入节点；两条选择器都跑一遍：
      //    正常情况靠 data-clt，万一页面框架把属性剥掉了，还有 .clt-tr 类名兜底
      let removed = 0;
      document.querySelectorAll('[data-clt="tr"]').forEach((node) => {
        node.remove();
        removed += 1;
      });
      document.querySelectorAll('.clt-tr').forEach((node) => {
        node.remove();
        removed += 1;
      });

      document.querySelectorAll('[data-clt-state]').forEach((element) => {
        element.removeAttribute('data-clt-state');
      });
      CLT.pageStyles.remove();

      this.lastRestore = { removed, restoredText, skippedText };
      if (skippedText) {
        console.warn(
          `[CLT] 恢复原文时跳过 ${skippedText} 处原地替换（节点已失效或页面已改写）`
        );
      }
      console.info(
        `[CLT] 恢复原文：移除 ${removed} 个译文节点，还原 ${restoredText} 处原地替换`
      );

      removed += restoredText;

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

      for (const unit of this.units) {
        if (CLT.lang.looksLikeTarget(unit.text, target)) continue;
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
     * 单元级源语言：返回 null 表示"这段已经是目标语言，直接跳过"
     *
     * 阶梯：文字占比已是目标语言 → 文字种类可判 → 沿用页面级源语言 → 问检测器（按文本缓存）
     */
    async resolveUnitSource(unit) {
      const target = this.pairInfo.tgt;
      const text = unit.text;

      if (CLT.lang.looksLikeTarget(text, target)) return null;

      const scripted = CLT.lang.scriptLanguage(text);
      if (scripted) {
        return CLT.lang.isSameLanguage(scripted, target) ? null : CLT.lang.toUiCode(scripted);
      }

      const pageSource = this.pairInfo.src;
      if (pageSource && pageSource !== 'auto' && !CLT.lang.isSameLanguage(pageSource, target)) {
        return pageSource;
      }

      // 页面语言 == 目标语言，但这段不是目标文字 → 只能问检测器（同一段文本只问一次）
      if (this.unitLang.has(text)) return this.unitLang.get(text);

      let resolved = pageSource;
      const detection = await CLT.detector.resolveSource(text, { target });
      if (detection.ok) {
        const same =
          detection.data.sameLanguage || CLT.lang.isSameLanguage(detection.data.lang, target);
        resolved = same ? null : detection.data.lang;
      }
      this.unitLang.set(text, resolved);
      return resolved;
    }

    async run(token) {
      const stale = () => token !== this.runToken;

      try {
        // 先批量预取：二次访问同一页面时几乎全部命中，等于跳过推理
        if (this.cacheEnabled) await this.prefetchCache(this.units);
        if (stale()) return;

        const ordered = await this.orderByViewport();
        if (stale()) return;

        for (let i = 0; i < ordered.length; i += 1) {
          if (stale() || this.status !== STATUS.RUNNING) return;
          if (!this.controller || this.controller.signal.aborted) return;

          await this.translateUnit(ordered[i], token);
          if (stale()) return;

          this.processed = i + 1;

          if (this.processed % LIMITS.PAGE_YIELD_EVERY === 0) await yieldToMain();
        }
      } catch (err) {
        if (stale() || (err && err.code === ERROR_CODES.CANCELLED)) return;
        this.fail(err);
        return;
      }

      if (stale() || this.status !== STATUS.RUNNING) return;
      this.finish();
    }

    finish() {
      const accounted =
        this.stats.translated + this.stats.cacheHits + this.stats.skipped + this.stats.failed;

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

      this.status = this.truncated ? STATUS.PAUSED : STATUS.DONE;
      this.note = this.truncated ? 'budget-exceeded' : null;
      this.finishedAt = Date.now();
      this.flushWrites();
      if (this.dynamicEnabled) this.startObserver();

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

    /** 原地替换的前置检查：节点还活着、且没被我们替换过 */
    canReplaceInPlace(unit) {
      const node = unit.node;
      if (!node || node.nodeType !== 3) return false;
      if (!node.isConnected) return false;
      if (!node.parentElement) return false;
      if (this.replacedTexts.has(node)) return false;
      return true;
    }

    async translateUnit(unit, token) {
      if (unit.mode === 'inplace') {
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
        this.applyTranslation(unit, this.memo.get(key));
        this.stats.cacheHits += 1;
        return;
      }

      // 跨会话缓存命中：直接复用译文，不进队列
      const persisted = this.cacheEnabled ? this.prefetched.get(unit.text) : undefined;
      if (persisted) {
        this.prefetched.delete(unit.text);
        this.remember(key, persisted);
        this.applyTranslation(unit, persisted);
        this.stats.cacheHits += 1;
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
      this.applyTranslation(unit, output);
      this.stats.translated += 1;
      if (unit.mode === 'inplace') this.stats.inplace += 1;
      await this.queueWrite(unit.text, output);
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

    applyTranslation(unit, translation) {
      if (unit.mode === 'inplace') {
        this.applyInPlace(unit, translation);
        return;
      }

      const element = unit.el;
      if (!element || !element.isConnected) {
        this.stats.skipped += 1;
        return;
      }

      const node = document.createElement('span');
      node.className = 'clt-tr';
      node.setAttribute('data-clt', 'tr');
      node.setAttribute('data-clt-for', unit.id);
      const langTag = CLT.lang.toApiCode(this.pairInfo.tgt);
      if (langTag) node.setAttribute('lang', langTag);
      // 只写文本，永不使用 innerHTML：模型输出必须视为不可信内容
      node.textContent = translation;

      if (unit.mode === 'inside') {
        node.setAttribute('data-clt-mode', 'inside');
        element.appendChild(node);
      } else {
        const next = element.nextElementSibling;
        if (next && next.getAttribute('data-clt-for') === unit.id) return;
        const parent = element.parentNode;
        if (!parent) {
          this.stats.skipped += 1;
          return;
        }
        parent.insertBefore(node, element.nextSibling);
      }

      element.setAttribute('data-clt-state', 'done');
    }

    /**
     * 原地替换：只写文本节点，绝不动外层元素
     * 替换前把 {original, applied} 存进 Map —— 既防重复替换，也供 restore 精确还原。
     */
    applyInPlace(unit, translation) {
      const node = unit.node;

      if (!node || !node.isConnected) {
        this.stats.skipped += 1;
        return;
      }
      if (this.replacedTexts.has(node)) return;

      const original = typeof node.nodeValue === 'string' ? node.nodeValue : '';
      if (!translation || original === translation) return;

      this.replacedTexts.set(node, { original, applied: translation });
      node.nodeValue = translation;
    }

    /* ---------- 内部：动态内容 ---------- */

    startObserver() {
      if (!this.dynamicEnabled || typeof MutationObserver === 'undefined' || !document.body) return;
      if (this.observer) return;

      this.observer = new MutationObserver((records) => {
        this.onMutations(records);
      });
      this.observer.observe(document.body, { childList: true, subtree: true });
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
      this.scheduleDynamic();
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
