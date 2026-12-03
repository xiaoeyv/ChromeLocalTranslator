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
    @media (prefers-color-scheme: dark) {
      .clt-tr[data-clt="tr"] {
        border-left-color: rgba(10, 132, 255, 0.45);
      }
    }
  `;

  function inject() {
    if (document.getElementById(STYLE_ID)) return document.getElementById(STYLE_ID);
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
    return style;
  }

  function remove() {
    const node = document.getElementById(STYLE_ID);
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }

  CLT.pageStyles = Object.freeze({ inject, remove });
})();
