/**
 * Service Worker 入口
 *
 * 三条硬规则：
 * 1. 所有监听器必须在**顶层同步注册**（SW 会被冷启动唤醒，异步注册会漏事件）；
 * 2. 不保存任何跨事件的内存状态（30 秒空闲即被终止）；
 * 3. 本文件不持有翻译引擎实例（AI API 只在 window 上下文可用）。
 *
 * importScripts 使用 chrome.runtime.getURL 的绝对地址，避免相对路径基准（脚本 URL vs 扩展根）
 * 在不同 Chrome 版本上产生歧义。
 */
const CLT_FILE_BASE = chrome.runtime.getURL('src/');

importScripts(
  `${CLT_FILE_BASE}shared/constants.js`,
  `${CLT_FILE_BASE}shared/i18n.js`,
  `${CLT_FILE_BASE}shared/messages.js`,
  `${CLT_FILE_BASE}content/engine/lang.js`,
  `${CLT_FILE_BASE}background/settings.js`,
  `${CLT_FILE_BASE}background/cache/idb.js`,
  `${CLT_FILE_BASE}background/cache/cache-store.js`,
  `${CLT_FILE_BASE}background/injector.js`,
  `${CLT_FILE_BASE}background/menus.js`,
  `${CLT_FILE_BASE}background/router.js`,
  `${CLT_FILE_BASE}background/auto-prompt.js`
);

(function () {
  'use strict';

  const CLT = globalThis.CLT;

  CLT.bg.setupContextMenus();
  // 页面语言 ≠ 目标语言时自动打开面板（需用户在设置页显式授予可选站点权限）
  CLT.bg.setupAutoPrompt();
  chrome.runtime.onMessage.addListener(CLT.bg.handleMessage);
  chrome.contextMenus.onClicked.addListener(CLT.bg.handleMenuClick);

  chrome.runtime.onInstalled.addListener((details) => {
    console.info(`[CLT] onInstalled: ${details.reason} @ v${chrome.runtime.getManifest().version}`);
  });

  console.info('[CLT] Service Worker 初始化完成');
})();
