/**
 * 划词浮层（Shadow DOM 隔离）
 *
 * 设计约束：
 * - 只监听浮层内部事件；document 上的监听是被动捕获，不 preventDefault、不 stopPropagation，
 *   因此不会破坏页面原有的点击与选中行为；
 * - 定位统一走 computePlacement（纯函数，可单测）：优先选区下方，空间不足翻到上方，再不行贴边收敛；
 * - 长译文在卡片内部滚动（不撑破视口），滚动不穿透页面；
 * - 三种状态显式建模：loading / success / error，避免 UI 处于含糊的中间态。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const uiText = (value) =>
    CLT && CLT.I18N && typeof CLT.I18N.translateText === 'function'
      ? CLT.I18N.translateText(value)
      : value;

  const MARGIN = 12;
  const GAP = 8;

  /**
   * 计算浮层落点（纯函数）
   * @param {{anchor:{left:number,top:number,bottom:number}|null, width:number, height:number,
   *          viewportWidth:number, viewportHeight:number, margin?:number, gap?:number}} input
   * @returns {{left:number, top:number, flipped:boolean}}
   */
  function computePlacement(input) {
    const margin = Number.isFinite(input.margin) ? input.margin : MARGIN;
    const gap = Number.isFinite(input.gap) ? input.gap : GAP;
    const vw = Math.max(1, input.viewportWidth);
    const vh = Math.max(1, input.viewportHeight);
    const width = Math.min(Math.max(1, input.width), Math.max(1, vw - margin * 2));
    const height = Math.max(1, input.height);
    const anchor = input.anchor;

    if (!anchor) {
      return { left: Math.round(margin), top: Math.round(margin), flipped: false };
    }

    let top;
    let flipped = false;
    const below = anchor.bottom + gap;
    const above = anchor.top - height - gap;

    if (below + height <= vh - margin) {
      top = below;
    } else if (above >= margin) {
      top = above;
      flipped = true;
    } else {
      top = below;
    }

    const maxLeft = vw - width - margin;
    const left = maxLeft < margin ? margin : Math.min(Math.max(margin, anchor.left), maxLeft);
    const maxTop = vh - height - margin;
    const clampedTop = maxTop < margin ? margin : Math.min(Math.max(margin, top), maxTop);

    return { left: Math.round(left), top: Math.round(clampedTop), flipped };
  }

  /**
   * 复制文本
   *
   * 只用 Web Clipboard API：它在"页面已聚焦 + 用户点击"的场景下即可工作，不需要任何扩展权限。
   * 备选的 document.execCommand('copy') 需要 clipboardWrite 权限，而该权限会带来
   * 「修改您复制和粘贴的数据」的安装警告——为一条降级路径付出这个代价不划算，
   * 所以失败时直接提示用户手动选中（译文本身可选中）。
   */
  async function copyText(text) {
    if (!text) return false;
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return false;
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      return false;
    }
  }

  const STYLE_TEXT = `
    :host {
      all: initial;
      position: fixed;
      top: 0;
      left: 0;
      z-index: 2147483647;
      display: block;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
      font-size: 13px;
      line-height: 1.45;
      color-scheme: light dark;
    }
    /* 兜底：凡是下面自带 display 的元素，hidden 属性也要真的能隐藏 */
    [hidden] {
      display: none !important;
    }
    .card {
      box-sizing: border-box;
      width: min(320px, calc(100vw - 24px));
      max-height: min(340px, calc(100vh - 24px));
      display: flex;
      flex-direction: column;
      overflow: hidden;
      padding: 12px;
      border-radius: 12px;
      border: 1px solid rgba(0, 0, 0, 0.08);
      background: rgba(255, 255, 255, 0.95);
      color: #1c1c1e;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.10);
      -webkit-backdrop-filter: saturate(180%) blur(20px);
      backdrop-filter: saturate(180%) blur(20px);
      overscroll-behavior: contain;
    }
    .head {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 8px;
    }
    .dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #007aff;
      flex: none;
    }
    .title {
      flex: 1;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      text-transform: uppercase;
      color: #8e8e93;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .close {
      appearance: none;
      border: none;
      background: transparent;
      color: #8e8e93;
      font-size: 13px;
      line-height: 1;
      padding: 2px 5px;
      border-radius: 6px;
      cursor: pointer;
    }
    .close:hover { background: rgba(142, 142, 147, 0.16); color: #1c1c1e; }
    .close:focus-visible { outline: 2px solid #007aff; outline-offset: 1px; }

    .source {
      flex: none;
      margin: 0 0 8px;
      padding: 8px;
      border-radius: 8px;
      background: rgba(242, 242, 247, 0.8);
      color: #3c3c43;
      font-size: 12px;
      max-height: 72px;
      overflow: auto;
      overscroll-behavior: contain;
      white-space: pre-wrap;
      word-break: break-word;
      user-select: text;
      -webkit-user-select: text;
    }
    .status {
      display: flex;
      align-items: center;
      gap: 7px;
      margin: 2px 0;
      color: #8e8e93;
      font-size: 12px;
    }
    .spinner {
      width: 12px;
      height: 12px;
      flex: none;
      border-radius: 50%;
      border: 1.5px solid rgba(142, 142, 147, 0.35);
      border-top-color: #007aff;
      animation: clt-spin 700ms linear infinite;
    }
    @keyframes clt-spin { to { transform: rotate(360deg); } }

    .body {
      flex: 1 1 auto;
      min-height: 18px;
      max-height: 200px;
      margin: 0;
      overflow: auto;
      overscroll-behavior: contain;
      color: #1c1c1e;
      word-break: break-word;
      white-space: pre-wrap;
      user-select: text;
      -webkit-user-select: text;
    }

    .foot {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px solid rgba(0, 0, 0, 0.08);
    }
    .meta {
      flex: 1;
      min-width: 0;
      font-size: 11px;
      color: #8e8e93;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .btn {
      appearance: none;
      flex: none;
      padding: 3px 9px;
      border: 1px solid rgba(0, 0, 0, 0.08);
      border-radius: 6px;
      background: rgba(242, 242, 247, 0.9);
      color: #1c1c1e;
      font-family: inherit;
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn:hover { background: rgba(142, 142, 147, 0.18); }
    .btn:focus-visible { outline: 2px solid #007aff; outline-offset: 1px; }
    .btn[data-tone="primary"] {
      border-color: transparent;
      background: #007aff;
      color: #ffffff;
    }
    .btn[data-tone="primary"]:hover { filter: brightness(0.94); background: #007aff; }
    .btn[data-tone="ok"] { color: #34c759; border-color: transparent; background: transparent; }

    @media (prefers-color-scheme: dark) {
      .card {
        background: rgba(28, 28, 30, 0.95);
        color: #f2f2f7;
        border-color: rgba(255, 255, 255, 0.1);
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
      }
      .dot { background: #0a84ff; }
      .source { background: rgba(44, 44, 46, 0.8); color: #d1d1d6; }
      .close:hover { background: rgba(255, 255, 255, 0.1); color: #f2f2f7; }
      .body { color: #f2f2f7; }
      .foot { border-top-color: rgba(255, 255, 255, 0.1); }
      .btn {
        border-color: rgba(255, 255, 255, 0.1);
        background: rgba(44, 44, 46, 0.9);
        color: #f2f2f7;
      }
      .btn:hover { background: rgba(255, 255, 255, 0.12); }
      .btn[data-tone="primary"] { background: #0a84ff; color: #ffffff; border-color: transparent; }
      .btn[data-tone="primary"]:hover { background: #0a84ff; }
      .btn[data-tone="ok"] { color: #30d158; background: transparent; }
    }

    @media (prefers-reduced-motion: reduce) {
      .spinner { animation: none; opacity: 0.7; }
    }
  `;

  class SelectionCard {
    constructor() {
      this.host = null;
      this.root = null;
      this.parts = null;
      this.visible = false;
      this.state = 'closed';
      this.anchor = null;
      this.translation = '';
      this.copyTimer = null;
      this.onPointerDown = this.onPointerDown.bind(this);
      this.onKeyDown = this.onKeyDown.bind(this);
      this.onViewportChange = this.onViewportChange.bind(this);
    }

    build() {
      if (this.host) return;

      const host = document.createElement('div');
      host.id = 'clt-selection-card-root';
      host.setAttribute('data-clt', 'card-host');
      const root = host.attachShadow({ mode: 'open' });

      const style = document.createElement('style');
      style.textContent = STYLE_TEXT;

      const card = document.createElement('div');
      card.className = 'card';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-label', uiText('划词翻译'));

      const head = document.createElement('div');
      head.className = 'head';
      const dot = document.createElement('span');
      dot.className = 'dot';
      const title = document.createElement('span');
      title.className = 'title';
      title.textContent = 'Xlate-X';
      const close = document.createElement('button');
      close.className = 'close';
      close.type = 'button';
      close.textContent = '✕';
      close.setAttribute('aria-label', uiText('关闭'));
      close.addEventListener('click', () => this.close());
      head.append(dot, title, close);

      const source = document.createElement('p');
      source.className = 'source';

      const status = document.createElement('div');
      status.className = 'status';
      const spinner = document.createElement('span');
      spinner.className = 'spinner';
      const statusText = document.createElement('span');
      status.append(spinner, statusText);

      const body = document.createElement('p');
      body.className = 'body';

      const foot = document.createElement('div');
      foot.className = 'foot';
      const meta = document.createElement('span');
      meta.className = 'meta';
      const copyBtn = document.createElement('button');
      copyBtn.className = 'btn';
      copyBtn.type = 'button';
      copyBtn.textContent = uiText('复制');
      copyBtn.addEventListener('click', () => this.handleCopy());
      const actionBtn = document.createElement('button');
      actionBtn.className = 'btn';
      actionBtn.type = 'button';
      actionBtn.dataset.tone = 'primary';
      actionBtn.addEventListener('click', () => {
        if (typeof this.actionHandler === 'function') this.actionHandler();
      });
      foot.append(meta, copyBtn, actionBtn);

      card.append(head, source, status, body, foot);
      root.append(style, card);

      this.host = host;
      this.root = root;
      this.parts = { card, source, status, statusText, body, foot, meta, copyBtn, actionBtn };
      this.actionHandler = null;
    }

    /* ---------- 对外状态 API ---------- */

    /** 打开浮层并进入 loading 态；anchor = {range, rect} 或 null */
    open(anchor) {
      this.build();
      this.anchor = anchor || null;
      this.state = 'loading';

      // 先复位成空白 loading，避免上一次的结果残留一帧
      this.translation = '';
      this.parts.source.textContent = '';
      this.setHidden(this.parts.source, true);
      this.parts.body.textContent = '';
      this.parts.statusText.textContent = uiText('正在翻译…');
      this.parts.meta.textContent = '';
      this.setHidden(this.parts.copyBtn, true);
      this.setHidden(this.parts.actionBtn, true);
      this.actionHandler = null;
      this.resetCopyLabel();

      if (!document.body) return;
      if (!document.body.contains(this.host)) document.body.appendChild(this.host);

      this.host.style.display = 'block';
      this.visible = true;
      this.render();
      this.bindGlobalListeners();
    }

    renderLoading(options) {
      const opts = options || {};
      this.state = 'loading';
      this.parts.source.textContent = opts.source ? this.clip(opts.source, 240) : '';
      this.setHidden(this.parts.source, !opts.source);
      this.parts.statusText.textContent = uiText(opts.message || '正在翻译…');
      this.render();
    }

    renderSuccess(options) {
      const opts = options || {};
      this.state = 'success';
      this.translation = typeof opts.translation === 'string' ? opts.translation : '';
      this.parts.source.textContent = opts.source ? this.clip(opts.source, 240) : '';
      this.setHidden(this.parts.source, !opts.source);
      this.parts.body.textContent = this.translation;
      this.parts.body.dataset.tone = 'result';
      this.parts.meta.textContent = uiText(opts.meta || '');
      this.setHidden(this.parts.copyBtn, opts.copyable === false);
      this.resetCopyLabel();
      this.render();
    }

    renderError(options) {
      const opts = options || {};
      this.state = 'error';
      this.translation = '';
      this.parts.source.textContent = opts.source ? this.clip(opts.source, 160) : '';
      this.setHidden(this.parts.source, !opts.source);
      this.parts.body.textContent = uiText(opts.message || '翻译失败');
      this.parts.body.dataset.tone = 'error';
      this.parts.meta.textContent = uiText(opts.meta || '');
      this.setHidden(this.parts.copyBtn, true);

      const action = opts.action;
      if (action && action.label) {
        this.parts.actionBtn.textContent = uiText(action.label);
        this.setHidden(this.parts.actionBtn, false);
        this.actionHandler = typeof action.onClick === 'function' ? action.onClick : null;
      } else {
        this.setHidden(this.parts.actionBtn, true);
        this.actionHandler = null;
      }

      this.render();
    }

    close() {
      if (!this.host) return;
      this.host.style.display = 'none';
      this.visible = false;
      this.state = 'closed';
      this.anchor = null;
      this.unbindGlobalListeners();
    }

    destroy() {
      this.close();
      if (this.copyTimer) clearTimeout(this.copyTimer);
      if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null;
      this.root = null;
      this.parts = null;
    }

    /* ---------- 内部 ---------- */

    /**
     * 显隐统一入口
     *
     * 只设 `hidden` 属性是不够的：它依赖 UA 样式表的 `[hidden] { display: none }`，
     * 而浮层里的 `.status` / `.foot` 自己写了 `display: flex`，作者样式会覆盖 UA 样式，
     * 于是 `hidden = true` 完全无效——表现就是译文明明已经出来，
     * 「正在翻译…」和 spinner 却一直挂在卡片上。
     * 这里再补一条内联 `display: none`（内联样式优先级最高，不依赖具体 CSS）。
     */
    setHidden(node, flag) {
      if (!node) return;
      node.hidden = !!flag;
      node.style.display = flag ? 'none' : '';
    }

    clip(text, limit) {
      const value = String(text);
      return value.length > limit ? `${value.slice(0, limit)}…` : value;
    }

    render() {
      if (!this.parts) return;
      const { status, body, copyBtn, actionBtn } = this.parts;

      this.setHidden(status, this.state !== 'loading');
      this.setHidden(body, this.state === 'loading');
      if (this.state !== 'success') this.setHidden(copyBtn, true);
      if (this.state !== 'error') this.setHidden(actionBtn, true);

      this.place();
    }

    /** 浮层锚定的选区矩形（滚动 / 尺寸变化后重新计算） */
    anchorRect() {
      if (!this.anchor) return null;
      if (this.anchor.range) {
        try {
          const rect = this.anchor.range.getBoundingClientRect();
          if (!rect || (rect.width === 0 && rect.height === 0)) return null;
          return { left: rect.left, top: rect.top, bottom: rect.bottom };
        } catch (err) {
          return null;
        }
      }
      return this.anchor.rect || null;
    }

    place() {
      if (!this.host || !this.parts) return;

      const box = this.parts.card.getBoundingClientRect();
      const rect = this.anchorRect();
      const placement = computePlacement({
        anchor: rect,
        width: box.width || 320,
        height: box.height || 120,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        margin: MARGIN,
        gap: GAP
      });

      this.host.style.left = `${placement.left}px`;
      this.host.style.top = `${placement.top}px`;
      this.host.dataset.flipped = placement.flipped ? '1' : '0';
    }

    async handleCopy() {
      if (!this.translation) return;
      const ok = await copyText(this.translation);

      const btn = this.parts.copyBtn;
      btn.textContent = uiText(ok ? '已复制' : '复制失败');
      btn.dataset.tone = ok ? 'ok' : '';
      btn.title = ok ? '' : uiText('剪贴板不可用，请手动选中译文复制');

      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => this.resetCopyLabel(), 1600);
    }

    resetCopyLabel() {
      if (!this.parts) return;
      this.parts.copyBtn.textContent = uiText('复制');
      this.parts.copyBtn.dataset.tone = '';
      this.parts.copyBtn.title = '';
    }

    bindGlobalListeners() {
      if (!this.host) return;
      document.addEventListener('pointerdown', this.onPointerDown, true);
      document.addEventListener('keydown', this.onKeyDown, true);
      window.addEventListener('scroll', this.onViewportChange, { passive: true });
      window.addEventListener('resize', this.onViewportChange, { passive: true });
    }

    unbindGlobalListeners() {
      document.removeEventListener('pointerdown', this.onPointerDown, true);
      document.removeEventListener('keydown', this.onKeyDown, true);
      window.removeEventListener('scroll', this.onViewportChange);
      window.removeEventListener('resize', this.onViewportChange);
    }

    onPointerDown(event) {
      if (!this.visible) return;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      if (path.includes(this.host)) return;
      this.close();
      // 不 preventDefault / 不 stopPropagation：页面原有交互必须保持原样
    }

    onKeyDown(event) {
      if (!this.visible) return;
      if (event.key === 'Escape') this.close();
    }

    onViewportChange() {
      if (!this.visible) return;

      if (this.anchor && this.anchor.range) {
        const rect = this.anchorRect();
        if (!rect) {
          this.close();
          return;
        }
        // 选区整个滚出视口时收起，避免浮层悬在无关内容旁边
        if (rect.bottom < 0 || rect.top > window.innerHeight) {
          this.close();
          return;
        }
      }

      this.place();
    }
  }

  CLT.content = CLT.content || {};
  CLT.content.SelectionCard = SelectionCard;
  CLT.content.computePlacement = computePlacement;
  CLT.content.copyText = copyText;
})();
