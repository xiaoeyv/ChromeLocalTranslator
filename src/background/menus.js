/**
 * 右键菜单：注册 + 点击路由
 *
 * 注册时机：onInstalled / onStartup。
 * 不在 SW 每次唤醒时 removeAll+create —— 若唤醒原因恰好是菜单点击，
 * 重建菜单存在影响本次事件投递的风险，且无实际收益（菜单在会话内持久）。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { MENU_IDS, MSG_TYPES } = CLT;

  function createMenus() {
    chrome.contextMenus.removeAll(() => {
      // 忽略 removeAll 的 lastError（首次安装时无菜单可删）
      void chrome.runtime.lastError;

      chrome.contextMenus.create(
        {
          id: MENU_IDS.TRANSLATE_SELECTION,
          title: '翻译选中文本（ChromeLocal）',
          contexts: ['selection']
        },
        () => {
          // 重复 id 等情况会写 lastError，读取以消费它，避免控制台噪音
          if (chrome.runtime.lastError) {
            console.warn('[CLT] 创建右键菜单失败：', chrome.runtime.lastError.message);
          }
        }
      );
    });
  }

  function setupContextMenus() {
    chrome.runtime.onInstalled.addListener(createMenus);
    chrome.runtime.onStartup.addListener(createMenus);
  }

  async function handleMenuClick(info, tab) {
    if (info.menuItemId !== MENU_IDS.TRANSLATE_SELECTION) return;
    if (!tab || !Number.isInteger(tab.id)) return;

    const selectedText = typeof info.selectionText === 'string' ? info.selectionText : '';

    // 语言对由 SW 统一注入：内容脚本不读 storage，避免在页面里暴露设置
    const settings = await CLT.bg.getSettings();
    const request = CLT.messages.createRequest(MSG_TYPES.SELECTION_TRANSLATE, {
      text: selectedText,
      src: settings.sourceLang,
      tgt: settings.targetLang
    });

    const res = await CLT.bg.sendToTab(tab.id, request);
    if (!res || res.ok !== true) {
      console.warn('[CLT] 划词翻译请求失败：', res && res.error);
    }
  }

  CLT.bg = CLT.bg || {};
  CLT.bg.setupContextMenus = setupContextMenus;
  CLT.bg.handleMenuClick = handleMenuClick;
})();
