/**
 * 自动提示：页面语言不是目标语言时自动打开扩展面板
 *
 * 为什么必须有"可选站点授权"：扩展默认只有 activeTab，只能在用户点击后临时访问当前页。
 * `chrome.action.openPopup()` 在 Chrome 127+ 可以无手势调用，但它**不会**授予 activeTab，
 * 所以 SW 想在导航完成时读 `<html lang>` 就必须先拿到站点权限。
 * 这里使用 manifest 的 optional_host_permissions，仅在用户于设置页勾选并允许后才生效；
 * 没有授权时所有分支都静默跳过，行为与旧版完全一致。
 *
 * 触发规则（用户选择"每次导航都提示"）：
 * - 只处理顶层 frame、当前聚焦窗口的激活标签页、http(s)/file 页面；
 * - 已翻译过的页面（有 data-clt="tr" 或 data-clt-state）不再弹；
 * - 页面语言等于目标语言（按 BCP 47 归一化）不弹；
 * - 没有声明 lang 时用一小段正文样本做 CJK 启发式；拉丁语系目标无法可靠区分，宁可不弹。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;

  /** 可选站点授权的 origin 集合（与 manifest.optional_host_permissions 一致） */
  const HOST_ORIGINS = ['<all_urls>'];
  /** 同一次导航里 onUpdated 可能连续触发：同 tab + URL 在这个窗口内只处理一次 */
  const PROMPT_DEDUPE_MS = 1500;
  const recent = new Map();

  function isPromptableUrl(url) {
    if (typeof url !== 'string' || !url) return false;
    if (!/^(https?|file):\/\//i.test(url)) return false;
    if (/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) return false;
    return true;
  }

  async function hasHostAccess() {
    if (!chrome.permissions || typeof chrome.permissions.contains !== 'function') return false;
    try {
      return (await chrome.permissions.contains({ origins: HOST_ORIGINS })) === true;
    } catch (err) {
      return false;
    }
  }

  /**
   * 读取页面语言 / 是否已翻译 / 一小段正文样本。
   * 任何一步失败（受限页面、权限被撤销、frame 不在）都返回 null，由调用方静默跳过。
   */
  async function readPageInfo(tabId) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: () => {
          const root = document.documentElement;
          const body = document.body;
          const lang = String(
            (root && (root.getAttribute('lang') || root.lang)) ||
              (body && (body.getAttribute('lang') || body.lang)) ||
              ''
          ).trim();

          // 双语模式留译文节点，双语/部分原地替换都会给原文块打 data-clt-state；
          // 不用 [data-clt] 通配，避免把划词浮层（data-clt="card-host"）当成已翻译
          const translated = !!(
            document.querySelector('[data-clt="tr"]') || document.querySelector('[data-clt-state]')
          );

          let sample = '';
          if (!lang && body) {
            // 有界采样：只走前 120 个元素 / 300 字符，避免为整页 textContent 付代价
            const queue = [body];
            let seen = 0;
            while (queue.length && sample.length < 300 && seen < 120) {
              const node = queue.shift();
              seen += 1;
              const children = node.childNodes || [];
              for (let i = 0; i < children.length; i += 1) {
                const child = children[i];
                if (child.nodeType === 3) {
                  sample += ` ${child.nodeValue || ''}`;
                  if (sample.length >= 300) break;
                } else if (child.nodeType === 1) {
                  const tag = String(child.tagName || '').toUpperCase();
                  if (
                    tag === 'SCRIPT' ||
                    tag === 'STYLE' ||
                    tag === 'NOSCRIPT' ||
                    tag === 'TEMPLATE' ||
                    tag === 'SVG'
                  ) {
                    continue;
                  }
                  queue.push(child);
                }
              }
            }
            sample = sample.replace(/\s+/g, ' ').trim().slice(0, 300);
          }

          return { lang, translated, sample };
        }
      });
      const result = results && results[0] ? results[0].result : null;
      return result && typeof result === 'object' ? result : null;
    } catch (err) {
      return null;
    }
  }

  /**
   * 是否值得提示：已翻译 / 已是目标语言 / 判不出来 都不提示。
   * @param {{lang?:string, translated?:boolean, sample?:string}} page
   * @param {string} target 目标语言 code（zh-Hans / en / …）
   */
  function shouldPromptPage(page, target) {
    if (!page || page.translated) return false;
    if (typeof target !== 'string' || !target) return false;

    const lang = typeof page.lang === 'string' ? page.lang.trim() : '';
    if (lang) {
      // isSameLanguage 内部会按 BCP 47 归一化（zh-CN / zh-Hans / zh 视为同一目标）
      return !CLT.lang.isSameLanguage(lang, target);
    }

    const sample = typeof page.sample === 'string' ? page.sample.trim() : '';
    if (!sample) return false;
    if (CLT.lang.looksLikeTarget(sample, target)) return false;
    // 目标语言是 CJK 时，样本里没有对应文字就能确定不是目标语言；
    // 拉丁/西里尔等目标无法只靠文字区分（en/fr/de…），宁可不打扰用户。
    const family = CLT.lang.scriptedTarget(target);
    return family === 'zh' || family === 'ja' || family === 'ko';
  }

  /**
   * @returns {Promise<{prompted:boolean, reason:string}>}
   */
  async function maybePromptForTab(tabId, url) {
    if (!Number.isInteger(tabId) || tabId <= 0) return { prompted: false, reason: 'bad-tab' };

    const settings = await CLT.bg.getSettings();
    if (settings.autoPrompt !== true) return { prompted: false, reason: 'disabled' };
    if (!isPromptableUrl(url)) return { prompted: false, reason: 'url' };
    if (!(await hasHostAccess())) return { prompted: false, reason: 'no-permission' };

    const page = await readPageInfo(tabId);
    if (!page) return { prompted: false, reason: 'unreachable' };
    if (!shouldPromptPage(page, settings.targetLang)) return { prompted: false, reason: 'target-language' };

    try {
      await chrome.action.openPopup();
    } catch (err) {
      // 窗口没有焦点 / Popup 已打开 / 平台不支持：静默失败，下一次导航再试
      return { prompted: false, reason: 'open-failed' };
    }

    console.info(
      `[CLT] 页面语言 ${page.lang || '未声明'} ≠ 目标语言，已自动打开面板（可再次点击图标翻译）`
    );
    return { prompted: true, reason: 'opened' };
  }

  /**
   * 只有"当前聚焦窗口里的激活标签页"才值得弹：openPopup() 永远打开聚焦窗口的面板，
   * 后台窗口的标签页完成加载时弹出来会指错页面。
   */
  async function isTabInFocusedWindow(tab) {
    if (!chrome.windows || typeof chrome.windows.getLastFocused !== 'function') return true;
    try {
      const focused = await chrome.windows.getLastFocused({ populate: false });
      return !focused || focused.id === tab.windowId;
    } catch (err) {
      return true;
    }
  }

  /** tabs.onUpdated 回调：只在页面加载完成且是当前激活标签页时处理 */
  function handleTabUpdated(tabId, changeInfo, tab) {
    if (!changeInfo || changeInfo.status !== 'complete') return;
    if (!tab || tab.active !== true) return;

    const url = changeInfo.url || tab.url || '';
    if (!isPromptableUrl(url)) return;

    const now = Date.now();
    const last = recent.get(tabId);
    if (last && last.url === url && now - last.at < PROMPT_DEDUPE_MS) return;
    recent.set(tabId, { url, at: now });

    if (recent.size > 50) {
      for (const [key, value] of recent) {
        if (now - value.at > 10000) recent.delete(key);
      }
    }

    // 事件回调不能阻塞浏览器：错误一律吞掉，绝不影响其他监听器
    isTabInFocusedWindow(tab)
      .then((focused) => {
        if (!focused) return;
        return maybePromptForTab(tabId, url);
      })
      .catch(() => {});
  }

  function setupAutoPrompt() {
    if (!chrome.tabs || !chrome.tabs.onUpdated || typeof chrome.tabs.onUpdated.addListener !== 'function') {
      return;
    }
    chrome.tabs.onUpdated.addListener(handleTabUpdated);
  }

  CLT.bg = CLT.bg || {};
  CLT.bg.setupAutoPrompt = setupAutoPrompt;
  CLT.bg.maybePromptForTab = maybePromptForTab;
  CLT.bg.shouldPromptPage = shouldPromptPage;
  CLT.bg.handleTabUpdated = handleTabUpdated;
})();
