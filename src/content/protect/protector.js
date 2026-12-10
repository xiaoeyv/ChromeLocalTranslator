/**
 * 划词保护模式（内容脚本模块，页面隔离世界）
 *
 * 目标：临时禁用页面上的点击/跳转/表单提交，让用户能安心划词，
 * 而不是一拖到链接上就跳走。再次关闭后完全恢复原有行为。
 *
 * 设计要点：
 * 1. 状态存在页面内的 CLT.protector 单例里（不存 SW 内存）：
 *    SW 随时可能被回收，页面才是唯一事实源；Popup 每次打开都经 SW 回读页面状态。
 * 2. 只在捕获阶段拦截 click/auxclick/dblclick/submit，绝不拦截 contextmenu
 *    （划词翻译靠右键菜单），也不拦截 mousedown 的默认行为（否则会破坏划词选中）。
 * 3. 放行扩展自身 UI：划词卡片是 Shadow DOM host（#clt-selection-card-root），
 *    另预留 [data-clt-protect-allow] 标记给以后新增的扩展浮层。
 * 4. 拖拽划词时释放鼠标可能被某些框架合成 click：用位移阈值识别并放行。
 */
(function () {
  'use strict';

  const CLT = (globalThis.CLT = globalThis.CLT || {});

  // 重复注入必须幂等：executeScript(files) 每次 ensureContentScript 都会整包重放。
  if (globalThis.__CLT_PROTECTOR__) return;
  globalThis.__CLT_PROTECTOR__ = true;

  const ATTR = 'data-clt-protect';
  const STYLE_ID = 'clt-protect-style';
  const ALLOW_SELECTOR =
    '[data-clt-protect-allow], #clt-selection-card-root, [data-clt="card-host"]';

  /** 需要临时失效的交互元素 */
  const INTERACTIVE_SELECTOR = [
    'a[href]',
    '[onclick]',
    'button',
    '[role="button"]',
    'input[type="submit"]',
    'input[type="button"]',
    'input[type="image"]',
    'input[type="reset"]',
    'select',
    'summary'
  ].join(',');

  /** CSS 不能给逗号列表统一加前缀，只能逐段拼 */
  const STYLE_TEXT =
    INTERACTIVE_SELECTOR.split(',')
      .map((selector) => `html[${ATTR}="1"] ${selector}`)
      .join(',\n') +
    ' {\n  cursor: text !important;\n}\n' +
    `html[${ATTR}="1"] ${ALLOW_SELECTOR} {\n  cursor: auto !important;\n}\n`;

  let enabled = false;
  let bound = false;
  let styleInjected = false;
  let pointerStart = null;

  function elementPath(event) {
    if (typeof event.composedPath === 'function') return event.composedPath();
    const path = [];
    let node = event.target;
    while (node) {
      path.push(node);
      node = node.parentNode;
    }
    return path;
  }

  /** 扩展自身 UI（含 Shadow DOM 内部）永远放行 */
  function isAllowed(event) {
    for (const node of elementPath(event)) {
      if (!node || node.nodeType !== 1) continue;
      if (typeof node.closest === 'function' && node.closest(ALLOW_SELECTOR)) return true;
    }
    return false;
  }

  function isInteractive(event) {
    for (const node of elementPath(event)) {
      if (!node || node.nodeType !== 1) continue;
      if (typeof node.closest === 'function' && node.closest(INTERACTIVE_SELECTOR)) return true;
    }
    return false;
  }

  /** 划词拖拽：mousedown 与 click 之间位移超过阈值就认为是在选文本 */
  function wasDrag(event) {
    if (!pointerStart) return false;
    const dx = Math.abs(event.clientX - pointerStart.x);
    const dy = Math.abs(event.clientY - pointerStart.y);
    return dx > 6 || dy > 6;
  }

  function onPointerDown(event) {
    pointerStart = { x: event.clientX, y: event.clientY };
  }

  /**
   * 捕获阶段吃掉点击。
   * preventDefault 阻止 a[href] 跳转 / button 默认提交；
   * stopImmediatePropagation 让目标阶段的 addEventListener 与内联 onclick 都收不到事件。
   */
  function onClick(event) {
    if (!enabled) return;
    if (isAllowed(event)) return;
    if (wasDrag(event)) return;
    if (!isInteractive(event)) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  /**
   * 有些框架把动作绑在 mousedown 上。
   * 这里只掐冒泡，不 preventDefault —— 原生文本选择依赖 mousedown 默认行为。
   */
  function onMouseDown(event) {
    if (!enabled) return;
    if (isAllowed(event)) return;
    if (!isInteractive(event)) return;
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function onSubmit(event) {
    if (!enabled) return;
    if (isAllowed(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function bind() {
    if (bound) return;
    bound = true;
    // passive 只用于记录坐标，不调用 preventDefault
    document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('auxclick', onClick, true);
    document.addEventListener('dblclick', onClick, true);
    document.addEventListener('submit', onSubmit, true);
  }

  function syncDom() {
    const root = document.documentElement;
    if (!root) return;
    if (enabled) root.setAttribute(ATTR, '1');
    else root.removeAttribute(ATTR);
  }

  function ensureStyle() {
    if (styleInjected || document.getElementById(STYLE_ID)) {
      styleInjected = true;
      return;
    }
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    (document.head || document.documentElement).appendChild(style);
    styleInjected = true;
  }

  function enable() {
    enabled = true;
    bind();
    ensureStyle();
    syncDom();
    return state();
  }

  function disable() {
    enabled = false;
    syncDom();
    return state();
  }

  function set(value) {
    return value === true ? enable() : disable();
  }

  /** 页面内状态即事实源；SW/Popup 每次打开都重新读取 */
  function state() {
    return {
      enabled,
      injected: true,
      attr: document.documentElement ? document.documentElement.getAttribute(ATTR) : null
    };
  }

  CLT.protector = Object.freeze({ enable, disable, set, state, isAllowed });
})();
