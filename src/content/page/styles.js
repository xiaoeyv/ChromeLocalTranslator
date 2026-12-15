/**
 * 整页双语样式
 *
 * 只用低特异度选择器 + 少量声明：目的是「不破坏原网页排版」，
 * 所以不重置 font-family、不写死颜色、不用 !important。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const STYLE_ID = 'clt-page-style';

  const CSS = `
    .clt-tr[data-clt="tr"] {
      display: block;
      margin: 4px 0 8px;
      padding: 1px 0 1px 10px;
      border-left: 2px solid rgba(0, 122, 255, 0.35);
      font-size: 0.95em;
      font-weight: 400;
      line-height: 1.6;
      color: inherit;
      white-space: pre-wrap;
      overflow-wrap: break-word;
      opacity: 0.95;
    }
    .clt-tr[data-clt-mode="inside"] {
      margin: 4px 0 0;
      padding-left: 8px;
    }
    .clt-tr[data-clt-mode="inline"] {
      display: inline;
      margin: 0 0 0 0.35em;
      padding: 0;
      border-left: none;
      font-size: 0.92em;
      opacity: 0.85;
    }
    @media (prefers-color-scheme: dark) {
      .clt-tr[data-clt="tr"] {
        border-left-color: rgba(10, 132, 255, 0.45);
      }
    }
  `;

  function findStyle(root) {
    if (!root) return null;
    if (typeof root.getElementById === 'function') return root.getElementById(STYLE_ID);
    if (typeof root.querySelector === 'function') return root.querySelector(`#${STYLE_ID}`);
    return null;
  }

  function injectInto(root) {
    if (!root) return null;
    const existing = findStyle(root);
    if (existing) return existing;

    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (root.head || root.documentElement || root).appendChild(style);
    return style;
  }

  function inject() {
    return injectInto(document);
  }

  /** 译文节点落在 shadow root 里时，样式也要跟着进到那个 root（外部 style 不穿透） */
  function ensureForNode(node) {
    if (!node || typeof node.getRootNode !== 'function') return;
    const root = node.getRootNode();
    if (root && root.nodeType === 11) injectInto(root);
  }

  function remove() {
    for (const root of CLT.domRules.allRenderRoots(document)) {
      const node = findStyle(root);
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }
  }

  CLT.pageStyles = Object.freeze({ inject, injectInto, ensureForNode, remove });
})();
