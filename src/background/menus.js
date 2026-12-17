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
    chrome.contextMenus.removeAll(async () => {
      // 忽略 removeAll 的 lastError（首次安装时无菜单可删）
      void chrome.runtime.lastError;

      let language = CLT.getDefaultUiLanguage ? CLT.getDefaultUiLanguage() : 'en';
      try {
        const settings = await CLT.bg.getSettings();
        language = settings.language === 'zh' ? 'zh' : 'en';
      } catch (err) {
        // Keep the locale fallback when storage is unavailable during startup.
      }

      chrome.contextMenus.create(
        {
          id: MENU_IDS.TRANSLATE_SELECTION,
          title: language === 'zh' ? '翻译选中文本（Xlate-X）' : 'Translate selected text (Xlate-X)',
          contexts: ['selection']
        },
        () => {
          // lastError 必须读取以消费；重复 id 是重启/重装时的正常竞态，不当成错误。
          const message = chrome.runtime.lastError && chrome.runtime.lastError.message;
          if (!message) return;
          if (/duplicate/i.test(message)) {
            console.info('[CLT] 右键菜单已存在，跳过创建：', message);
          } else {
            console.warn('[CLT] 创建右键菜单失败：', message);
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
      tgt: settings.targetLang,
      language: settings.language,
      rateLimitEnabled: settings.rateLimitEnabled !== false,
      rateLimitRefill: Number.isInteger(settings.rateLimitRefill)
        ? settings.rateLimitRefill
        : CLT.DEFAULT_SETTINGS.rateLimitRefill,
      rateLimitCapacity: Number.isInteger(settings.rateLimitCapacity)
        ? settings.rateLimitCapacity
        : CLT.DEFAULT_SETTINGS.rateLimitCapacity
    });

    const res = await CLT.bg.sendToTab(tab.id, request);
    if (!res || res.ok !== true) {
      console.warn('[CLT] 划词翻译请求失败：', res && res.error);
    }
  }

  CLT.bg = CLT.bg || {};
  CLT.bg.setupContextMenus = setupContextMenus;
  CLT.bg.handleMenuClick = handleMenuClick;
  CLT.bg.refreshContextMenus = createMenus;
})();
