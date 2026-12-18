(function () {
  'use strict';

  const CLT = (globalThis.CLT = globalThis.CLT || {});

  const DICTIONARY = {
    en: {
      'ui.settings': 'Settings',
      'ui.moreSettings': 'More settings',
      'ui.readingPageLanguage': 'Reading page language…',
      'ui.displayMode': 'Display mode',
      'ui.immersive': 'Immersive',
      'ui.bilingual': 'Bilingual',
      'ui.selectionProtection': 'Selection protection',
      'ui.preferencesModels': 'Preferences & model management',
      'ui.translatePage': 'Translate this page',
      'ui.restore': 'Restore original',
      'ui.missingModels': 'Missing language models',
      'ui.notReady': 'Not ready',
      'ui.downloadInSettings': 'Download in settings',
      'ui.language': 'Language',
      'ui.languageAutoHint': 'English by default; users in China default to Simplified Chinese.',
      'ui.environment': 'Environment',
      'ui.languageModels': 'Language models',
      'ui.translationCache': 'Translation cache',
      'ui.translationPreferences': 'Translation preferences',
      'ui.advanced': 'Advanced',
      'ui.save': 'Saved',
      'ui.auto': 'Auto detect',
      'ui.targetLanguage': 'Target language',
      'ui.sourceLanguage': 'Source language',
      'ui.defaultMode': 'Default display mode',
      'ui.navTranslation': 'Translation',
      'ui.navModels': 'Models',
      'ui.navPerformance': 'Cache & performance',
      'ui.navAdvanced': 'Advanced',
      'ui.navEnvironment': 'Environment',
      'ui.inferenceRateLimit': 'Inference rate limit',
      'ui.pageBudget': 'Page translation segment limit',
      'ui.pageBudgetHint': 'The default is 1,200 segments. The total character limit is 100 times the segment limit. Dynamic content uses the same segment limit. Changes apply to the next page translation.',
      'ui.optionEnglish': 'English',
      'ui.optionChinese': '简体中文'
    },
    zh: {
      'ui.settings': '设置',
      'ui.moreSettings': '更多设置',
      'ui.readingPageLanguage': '读取页面语言…',
      'ui.displayMode': '展示模式',
      'ui.immersive': '沉浸式',
      'ui.bilingual': '双语对照',
      'ui.selectionProtection': '划词保护',
      'ui.preferencesModels': '偏好设置与模型管理',
      'ui.translatePage': '翻译当前页面',
      'ui.restore': '恢复原文',
      'ui.missingModels': '缺少语言模型',
      'ui.notReady': '未就绪',
      'ui.downloadInSettings': '去设置页下载',
      'ui.language': '界面语言',
      'ui.languageAutoHint': '默认使用英语；中国用户默认使用简体中文。',
      'ui.environment': '环境检测',
      'ui.languageModels': '语言模型',
      'ui.translationCache': '翻译缓存',
      'ui.translationPreferences': '翻译偏好',
      'ui.advanced': '高级',
      'ui.save': '已保存',
      'ui.auto': '自动检测',
      'ui.targetLanguage': '目标语言',
      'ui.sourceLanguage': '源语言',
      'ui.defaultMode': '默认展示模式',
      'ui.navTranslation': '翻译',
      'ui.navModels': '模型',
      'ui.navPerformance': '缓存与性能',
      'ui.navAdvanced': '高级',
      'ui.navEnvironment': '环境',
      'ui.inferenceRateLimit': '推理限流',
      'ui.pageBudget': '整页翻译段落上限',
      'ui.pageBudgetHint': '默认 1,200 段。总字符上限为段落上限的 100 倍，动态内容使用相同的段落上限。下次整页翻译时生效。',
      'ui.optionEnglish': 'English',
      'ui.optionChinese': '简体中文'
    }
  };

  // The existing UI contains a number of dynamically generated legacy strings.
  // Keep these replacements here so a language switch also covers text created
  // later by the model/cache panels, instead of leaving mixed-language screens.
  const LEGACY_REPLACEMENTS = [
    ['调用 Chrome 内置 API 翻译。首次使用某个语言时，由 Chrome 联网下载语言模型。', 'Translate with Chrome built-in APIs. Chrome downloads a language model the first time a language is used.'],
    ['检测中…', 'Checking…'], ['检测中', 'Checking…'], ['检查', 'Check'], ['用于「自动检测」源语言。', 'Used for automatic source-language detection.'],
    ['模型源语言', 'Model source language'], ['模型目标语言', 'Model target language'], ['翻译模型', 'Translation model'],
    ['语言检测模型', 'Language detection model'], ['待下载的缺失模型', 'Missing models to download'], ['一键下载全部', 'Download all'],
    ['Chrome 语言管理', 'Chrome language management'], ['管理语言', 'Manage languages'], ['查看、下载或清理语言包。', 'View, download, or remove language packs.'],
    ['本地缓存', 'Local cache'], ['统计中', 'Calculating…'], ['清空缓存', 'Clear cache'], ['缓存只保存在本机，用于跳过重复翻译。', 'Cache stays on this device and skips repeated translations.'],
    ['启用缓存', 'Enable cache'], ['条目上限', 'Entry limit'], ['源语言', 'Source language'], ['目标语言', 'Target language'],
    ['页面不是目标语言时自动打开面板', 'Open the panel automatically when the page is not in the target language'],
    ['默认展示模式', 'Default display mode'], ['沉浸式（译文直接替换原文）', 'Immersive (replace the original with the translation)'],
    ['双语对照（保留原文 + 插入译文）', 'Bilingual (keep the original and insert the translation)'], ['推理限流', 'Inference rate limit'],
    ['启用推理限流', 'Enable inference rate limit'], ['每秒补充令牌', 'Tokens replenished per second'], ['令牌桶容量（突发）', 'Token bucket capacity (burst)'],
    ['调试模式', 'Debug mode'], ['可用', 'Available'], ['不可用', 'Unavailable'], ['未知', 'Unknown'], ['是（chrome-extension://）', 'Yes (chrome-extension://)'], ['否', 'No'],
    ['自动检测', 'Auto detect'], ['已就绪', 'Ready'], ['需下载', 'Needs download'], ['下载中', 'Downloading'], ['不支持', 'Unsupported'],
    ['下载模型', 'Download model'], ['无需模型', 'No model needed'], ['重试', 'Retry'], ['已保存', 'Saved'], ['下载中…', 'Downloading…'],
    ['重新下载', 'Download again'], ['已全部下载', 'All downloaded'], ['重新下载失败项', 'Retry failed items'], ['待下载', 'Pending download'],
    ['失败', 'Failed'], ['已完成', 'Completed'], ['正在准备', 'Preparing'], ['缓存统计不可用', 'Cache statistics unavailable'], ['清空失败', 'Clear failed'],
    ['缓存已在下方关闭：不会读写，也不会淘汰已有条目。', 'Cache is disabled below: existing entries will not be read, written, or evicted.'],
    ['安全上下文', 'Secure context'], ['浏览器', 'Browser'], ['环境检测', 'Environment'], ['语言模型', 'Language models'],
    ['翻译缓存', 'Translation cache'], ['翻译偏好', 'Translation preferences'], ['高级', 'Advanced'], ['界面语言', 'Interface language'],
    ['简体中文', 'Simplified Chinese'], ['繁體中文', 'Traditional Chinese'], ['中文', 'Chinese'], ['语言检测', 'Language detection'],
    ['翻译当前页面', 'Translate this page'], ['恢复原文', 'Restore original'], ['缺少语言模型', 'Missing language models'], ['未就绪', 'Not ready'],
    ['去设置页下载', 'Download in settings'], ['读取页面语言…', 'Reading page language…'], ['展示模式', 'Display mode'], ['沉浸式', 'Immersive'],
    ['双语对照', 'Bilingual'], ['划词保护', 'Selection protection'], ['偏好设置与模型管理', 'Preferences & model management'],
    ['没有可翻译的内容', 'There is no translatable content'], ['页面已是目标语言', 'The page is already in the target language'], ['翻译失败', 'Translation failed'],
    ['正在准备中，请稍后再切换模式', 'Preparing, please try switching modes again shortly'], ['正在收集可翻译段落…', 'Collecting translatable text…'],
    ['未找到当前标签页', 'No active tab found'], ['读取当前标签页失败', 'Failed to read the active tab'], ['面板初始化失败，请重新打开', 'Panel initialization failed, please reopen it'],
    ['正在打开设置页…', 'Opening settings…'], ['请点击页面右下角的提示条启用模型，翻译会自动重试。', 'Click the prompt at the bottom right of the page to enable the model; translation will retry automatically.'],
    ['将在设置页打开下载列表。', 'The download list will open in settings.'], ['无法读取页面地址，仍可尝试注入', 'Cannot read the page address; injection can still be attempted'],
    ['Chrome 应用商店禁止扩展注入脚本', 'The Chrome Web Store does not allow extensions to inject scripts'], ['本地文件（需开启「允许访问文件网址」）', 'Local file (enable “Allow access to file URLs”)'],
    ['系统页面或扩展页面不支持翻译', 'System and extension pages cannot be translated'], ['请换一个普通网页后重试', 'Try again on a regular web page'],
    ['页面不是目标语言时自动打开面板', 'Open the panel automatically when the page is not in the target language'],
    ['划词翻译', 'Selection translation'], ['关闭', 'Close'], ['复制', 'Copy'], ['已复制', 'Copied'], ['复制失败', 'Copy failed'],
    ['剪贴板不可用，请手动选中译文复制', 'Clipboard unavailable; select and copy the translation manually'], ['正在翻译…', 'Translating…'],
    ['本机推理', 'On-device inference'], ['缓存命中', 'Cache hit'], ['原文已是目标语言', 'Original is already in the target language'],
    ['需要下载模型', 'Model download required'], ['语言对不可用', 'Language pair unavailable'], ['环境不支持', 'Environment unsupported'],
    ['非安全上下文', 'Insecure context'], ['文本过长', 'Text too long'], ['超时', 'Timed out'], ['已取消', 'Cancelled'], ['未完成', 'Not completed'],
    ['一键下载模型', 'Download model'], ['打开设置', 'Open settings'], ['手动指定源语言', 'Set source language manually'],
    ['翻译超时，请重试', 'Translation timed out; please try again'], ['本机推理未在 30 秒内返回', 'On-device inference did not return within 30 seconds'],
    ['缺少源语言或目标语言', 'Source or target language is missing'], ['翻译队列已满，请稍后重试', 'Translation queue is full; please try again later'],
    ['当前浏览器不支持内置 AI 翻译，需要桌面版 Chrome 138+', 'Built-in AI translation is not supported; desktop Chrome 138+ is required'],
    ['该页面不是安全上下文（http），无法调用本地翻译', 'This page is not a secure context (http); on-device translation is unavailable'],
    ['当前设备不支持该语言对', 'This device does not support this language pair'],
    ['语言模型尚未下载，请在设置页「语言模型」中下载对应语言对', 'The language model is not downloaded; download the language pair in Settings > Language models'],
    ['语言模型下载失败，请检查网络或磁盘空间后重试', 'Language model download failed; check your connection or disk space and try again'],
    ['文本过长，超出当前模型可处理的长度', 'The text is too long for the current model'],
    ['当前页面禁止扩展注入脚本（系统页面、应用商店或未授权页面）', 'This page does not allow extension scripts (system page, Web Store, or unauthorized page)'],
    ['请先在页面上选中要翻译的文本', 'Select text on the page first'], ['已有翻译任务正在进行中', 'A translation task is already in progress'],
    ['操作已取消', 'Operation cancelled'], ['请求格式不合法', 'Invalid request format'], ['请求超时，请重试', 'Request timed out; please try again'],
    ['发生未知错误，请稍后重试', 'An unknown error occurred; please try again later'], ['无法可靠识别源语言，请在设置中手动指定', 'The source language could not be identified reliably; choose it manually in Settings'],
    ['当前设备不支持该语言对，请更换语言对', 'This device does not support this language pair; choose another pair'], ['模型加载超时，请重试', 'Model loading timed out; please try again'],
    ['翻译队列已满，请稍后重试', 'Translation queue is full; please try again later'], ['扩展已更新，请刷新页面后重试', 'The extension was updated; refresh the page and try again'],
    ['接收方未返回响应', 'The receiver did not return a response'], ['响应格式不合法', 'Invalid response format'],
    ['脚本已注入但未响应，请刷新页面后重试', 'The script was injected but did not respond; refresh the page and try again'],
    ['内容脚本未返回响应', 'The content script did not return a response'], ['打开设置页失败，请手动打开「偏好设置与模型管理」', 'Could not open Settings; open Preferences & model management manually'],
    ['本地模型已下载，但 Chrome 要求在当前页面点击一次才能启用。', 'The local model is downloaded, but Chrome requires one click on this page to enable it.'],
    ['启用并重试翻译', 'Enable and retry translation'], ['正在准备模型…', 'Preparing model…'],
    ['当前页面不支持脚本注入', 'Script injection is not supported on this page'], ['已开启（部分 iframe 不可达）', 'Enabled (some iframes are unreachable)'],
    ['已开启：页面跳转与按钮已临时禁用', 'Enabled: page navigation and buttons are temporarily disabled'], ['关闭 · 点击后临时禁用页面跳转与按钮', 'Off · click to temporarily disable page navigation and buttons'],
    ['正在切换…', 'Switching…'],
    ['调用 Chrome 内置 API 翻译。', 'Translate with Chrome built-in APIs.'], ['当前环境无法使用：需要桌面版 Chrome 138+。', 'Unavailable in this environment: desktop Chrome 138+ is required.'],
    ['API 可用。在下方「语言模型」下载模型使用。', 'API available. Download models in the “Language models” section below.'],
    ['命中缓存时直接复用译文，不调用模型，也不产生新的推理开销。', 'Cached translations are reused directly without calling the model or using inference resources.'],
    ['需要授权读取页面语言（只读取 <html lang> 与一小段正文样本，不离开本机，也不上传）。未授权时该功能保持关闭，其他行为不变。', 'Permission is required to read the page language (only <html lang> and a small text sample are read locally and never uploaded). Without permission, this feature stays off.'],
    ['默认关闭，只处理顶层页面。开启后会逐帧注入并翻译可访问的 iframe；跨域受限或沙箱帧自动跳过。总预算按可达帧数等分，每个帧只读取自己的文档。', 'Off by default; only the top-level page is processed. When enabled, accessible iframes are injected and translated; cross-origin and sandboxed frames are skipped. The budget is divided across reachable frames.'],
    ['开启后会监听页面变化并翻译新增段落，受数量预算限制（Phase 4 生效）。', 'When enabled, page changes are watched and new paragraphs are translated within the unit budget.'],
    ['整页翻译时阅读区的呈现方式。两种模式都能一键恢复原文；Popup 里可以针对当前页临时切换，不会改动这里的默认值。', 'How the reading area is displayed during page translation. Both modes can restore the original; Popup changes apply only to the current page.'],
    ['开启后按令牌桶限制单位时间送入模型的文本量，避免整页/动态翻译把本地推理压满；划词（用户主动操作）始终优先，不受后台限流排队影响。关闭后仅受并发与模型本身速度限制。', 'Use a token bucket to limit text sent to the model per unit of time. User-initiated selection translation always takes priority. When off, only concurrency and model speed apply.'],
    ['1 个令牌约等于 250 字符（短文本最低按 0.2 个令牌计）。令牌补充越快，整页与动态翻译推进越快。', 'One token is about 250 characters (short text uses at least 0.2 tokens). Faster replenishment advances page and dynamic translation faster.'],
    ['短时间最多可累积的令牌数，决定可突发处理的文本量；单个长请求的折算上限也不会超过该容量。', 'The maximum tokens accumulated for bursts; a single long request is also capped at this capacity.'],
    ['设置在下一次整页翻译或划词请求时生效（已打开页面会收到新的限流配置）。', 'Changes take effect on the next page or selection translation request.'],
    ['在本地控制台显示原始错误详情。', 'Show raw error details in the local console.'],
    ['部分设置被拒绝：', 'Some settings were rejected: '], ['设置页初始化失败，请刷新重试', 'Settings initialization failed; refresh and try again'],
    ['检测模型已就绪，「自动检测」源语言可直接使用。', 'The detector model is ready; automatic source-language detection is available.'],
    ['当前设备不支持语言检测，请在偏好设置中手动指定源语言。', 'This device does not support language detection; choose a source language manually in preferences.'],
    ['检测模型正在下载，等待其完成即可。', 'The detector model is downloading; wait for it to finish.'], ['点击下载检测模型（需要联网，约一次即可）。', 'Click to download the detector model (requires an internet connection).'],
    ['源语言与目标语言相同，不需要翻译模型。', 'The source and target languages are the same; no translation model is needed.'],
    ['当前设备不支持该语言对，请更换目标语言。', 'This device does not support this language pair; choose another target language.'],
    ['该语言对正在下载，保持本页打开直到完成。', 'This language pair is downloading; keep this page open until it finishes.'],
    ['点击后由 Chrome 下载该语言对模型，期间请保持本页打开。', 'Chrome will download this language pair after you click; keep this page open during the download.'],
    ['批量下载中断：', 'Batch download interrupted: '], ['未知错误', 'Unknown error'], ['无法打开，请手动访问', 'Unable to open; visit manually'],
    ['已授权：页面语言与目标语言不同时会自动打开面板；可随时关闭，关闭时会撤销站点授权。', 'Authorized: the panel opens when the page language differs from the target language. Turn this off at any time to revoke site access.'],
    ['已关闭自动提示，其他功能不受影响。', 'Automatic prompts are off; all other features are unaffected.'],
    ['浏览器拒绝', 'the browser rejected the request'],
    ['授权已失效（可能在 chrome://extensions 里被撤销），请重新勾选并允许访问站点。', 'Permission expired (possibly revoked in chrome://extensions); check it again and allow site access.'],
    ['未获得站点授权，自动提示保持关闭；下次勾选时可以再试。', 'Site permission was not granted; automatic prompts remain off. Try again next time.'],
    ['未授权，已保持关闭', 'Not authorized; kept off'], ['已关闭自动提示，并撤销了站点授权。', 'Automatic prompts are off and site permission was revoked.'],
    ['已恢复原文', 'Original restored'], ['正在切换为', 'Switching to'], ['展示模式：', 'Display mode: '], ['下次翻译生效', 'effective next time'],
    ['正在开启划词保护…', 'Enabling selection protection…'], ['正在恢复页面交互…', 'Restoring page interaction…'], ['已恢复页面交互', 'Page interaction restored'],
    ['已打开设置页，可一键下载', 'Settings opened; you can download'], ['个缺失模型', ' missing models'], ['正在切换…', 'Switching…'],
    ['部分内容缺少模型未翻译', 'Some content was not translated because models are missing'], ['没有内容被翻译', 'No content was translated'],
    ['请查看诊断信息', 'check diagnostics'], ['译文未写入页面', 'Translation was not written to the page'], ['部分批次失败', 'Some batches failed'],
    ['动态内容已达上限', 'Dynamic content limit reached'], ['仅处理了部分内容', 'Only part of the content was processed'], ['已达到页面预算', 'Page budget reached'],
    ['正在翻译', 'Translating'], ['已处理', 'Processed'], ['已翻译', 'Translated'], ['待滚动', 'Waiting to scroll'], ['待处理', 'pending'],
    ['去重', 'deduplicated'], ['已创建', 'created'], ['已释放', 'released'], ['令牌', 'tokens'], ['限流关闭', 'rate limit off'],
    ['帧', 'frames'], ['段', 'segments'], ['条', 'entries'], ['约', 'about'], ['默认', 'default'],
    ['查看、下载或清理语言包。', 'View, download, or remove language packs.'],
    ['可用', 'Available'], ['不可用', 'Unavailable'], ['未知', 'Unknown'], ['是（chrome-extension://）', 'Yes (chrome-extension://)'], ['否', 'No'],
    ['空', 'Empty'], ['正在统计', 'Calculating'], ['清空缓存', 'Clear cache'], ['缓存统计不可用', 'Cache statistics unavailable'],
    ['清空失败', 'Clear failed'], ['缓存已在下方关闭：不会读写，也不会淘汰已有条目。', 'Cache is disabled below: existing entries will not be read, written, or evicted.'],
    ['Chrome 语言管理', 'Chrome language management'], ['管理语言', 'Manage languages'], ['一键下载全部', 'Download all'],
    ['当前设备不支持语言检测，请在偏好设置中手动指定源语言。', 'Language detection is not supported on this device. Choose a source language manually in Settings.'],
    ['检测模型正在下载，等待其完成即可。', 'The detection model is downloading. Please wait for it to finish.'],
    ['点击下载检测模型（需要联网，约一次即可）。', 'Click to download the detection model. An internet connection is required.'],
    ['源语言与目标语言相同，不需要翻译模型。', 'Source and target languages are the same; no translation model is needed.'],
    ['当前设备不支持该语言对，请更换目标语言。', 'This device does not support this language pair. Choose another target language.'],
    ['该语言对正在下载，保持本页打开直到完成。', 'This language pair is downloading. Keep this page open until it finishes.'],
    ['点击后由 Chrome 下载该语言对模型，期间请保持本页打开。', 'Chrome will download this language model after you click. Keep this page open during the download.'],
    ['重新下载失败项', 'Retry failed downloads'], ['批量下载中断：', 'Batch download interrupted: '], ['未知错误', 'Unknown error'],
    ['正在准备', 'Preparing'], ['批量下载中', 'Batch download in progress'], ['正在准备', 'Preparing'],
    ['已完成', 'Completed'], ['下载中', 'Downloading'], ['待下载', 'Pending'], ['失败', 'Failed'],
    ['正在打开设置页…', 'Opening Settings…'], ['去设置页下载', 'Download in Settings'],
    ['已打开设置页，可一键下载', 'Settings opened. You can download'], ['个缺失模型', ' missing models'],
    ['没有可翻译的内容', 'No translatable content'], ['页面已是目标语言', 'The page is already in the target language'],
    ['首屏已翻译，其余内容滚动时继续', 'The visible content is translated. More will translate as you scroll'],
    ['部分内容缺少模型未翻译', 'Some content was not translated because models are missing'],
    ['没有内容被翻译', 'No content was translated'], ['翻译失败，请查看诊断信息', 'Translation failed. Check diagnostics'],
    ['译文未写入页面', 'The translation could not be applied to the page'], ['部分批次失败', 'Some batches failed'],
    ['动态内容已达上限', 'Dynamic content limit reached'], ['仅处理了部分内容', 'Only part of the content was processed'],
    ['已达到页面预算', 'Page translation limit reached'], ['已处理', 'Processed'], ['已翻译', 'Translated'],
    ['待滚动', 'Waiting for scroll'], ['正在翻译', 'Translating'], ['准备中…', 'Preparing…'],
    ['翻译中', 'Translating'],
    ['展示模式：', 'Display mode: '], ['下次翻译生效', 'takes effect next time'], ['正在准备中，请稍后再切换模式', 'Still preparing. Try changing the mode again shortly.'],
    ['正在切换为', 'Switching to'], ['划词保护已开启：可放心划词，跳转与按钮已临时禁用', 'Selection protection is on. Page navigation and buttons are temporarily disabled.'],
    ['已恢复页面交互', 'Page interaction restored'], ['请点击页面右下角的提示条启用模型，翻译会自动重试。', 'Click the prompt at the bottom right of the page to enable the model. Translation will retry automatically.'],
    ['将在设置页打开下载列表。', 'The download list will open in Settings.'], ['无法读取页面地址，仍可尝试注入', 'Cannot read the page address. You can still try injecting the translator.'],
    ['Chrome 应用商店禁止扩展注入脚本', 'The Chrome Web Store does not allow extensions to inject scripts'],
    ['（http 页面，本地引擎不可用）', '(HTTP page; on-device translation is unavailable)'],
    ['本地文件（需开启「允许访问文件网址」）', 'Local file (enable “Allow access to file URLs”)'],
    ['系统页面或扩展页面不支持翻译', 'System and extension pages cannot be translated'],
    ['当前环境不支持内置翻译 API（需要桌面版 Chrome 138+）', 'Built-in translation is unavailable. Desktop Chrome 138+ is required.'],
    ['正在收集可翻译段落…', 'Collecting translatable text…'], ['请换一个普通网页后重试', 'Try again on a regular webpage'],
    ['已恢复原文（清理', 'Original restored (removed'], ['处译文）', ' translated items)'],
    ['正在开启划词保护…', 'Enabling selection protection…'], ['正在恢复页面交互…', 'Restoring page interaction…'],
    ['启用缓存', 'Enable cache'], ['命中缓存时直接复用译文，不调用模型，也不产生新的推理开销。', 'Cached translations are reused without calling the model or using inference resources.'],
    ['条目上限', 'Maximum entries'], ['页面不是目标语言时自动打开面板', 'Open the panel automatically when the page is not in the target language'],
    ['默认展示模式', 'Default display mode'], ['沉浸式（译文直接替换原文）', 'Immersive (replace the original with the translation)'],
    ['双语对照（保留原文 + 插入译文）', 'Bilingual (keep the original and insert the translation)'],
    ['处理动态新增内容', 'Translate dynamically added content'], ['翻译 iframe 内部内容', 'Translate content inside iframes'],
    ['推理限流', 'Inference rate limit'], ['启用推理限流', 'Enable inference rate limit'],
    ['每秒补充令牌', 'Tokens replenished per second'], ['令牌桶容量（突发）', 'Token bucket capacity (burst)'],
    ['调试模式', 'Debug mode'], ['在本地控制台显示原始错误详情。', 'Show detailed errors in the local console.'],
    ['Phase 2 · 引擎', 'Phase 2 · Engine'], ['Phase 4 生效', 'enabled in Phase 4'],
    ['令牌桶容量（突发）', 'Token bucket capacity (burst)'],
    ['Xlate-X · 设置', 'Xlate-X · Settings'], ['设置分类', 'Settings sections'], ['翻译失败，请重试', 'Translation failed; please try again'],
    ['无法可靠识别源语言，请在设置页「翻译偏好」中手动指定源语言', 'The source language could not be identified reliably. Set it manually in Settings > Translation preferences.'],
    ['无法可靠识别源语言，请在设置中手动指定', 'The source language could not be identified reliably. Set it manually in Settings.'],
    ['内部调用缺少目标语言', 'Internal call is missing a target language'], ['不支持的目标语言，请更换目标语言', 'Target language is unsupported. Choose another language.'],
    ['内部调用缺少源语言', 'Internal call is missing a source language'], ['源语言未知或不受支持', 'Source language is unknown or unsupported'],
    ['引擎返回了未知的可用性状态', 'The engine returned an unknown availability state'], ['待翻译内容必须是字符串', 'Text to translate must be a string'],
    ['待翻译内容为空', 'Text to translate is empty'], ['模型返回了空结果', 'The model returned an empty result'],
    ['引擎实例已释放，请重试', 'The engine instance was disposed. Please try again.'], ['任务必须是函数', 'Task must be a function'],
    ['队列已关闭', 'The queue is closed'], ['等令牌', 'Waiting for tokens'], ['调度任务必须是函数', 'Scheduled task must be a function'],
    ['真正开始执行', 'Starting execution'], ['这是公式', 'This is a formula'], ['控件', 'control'],
    ['翻译流程未启动（未处理任何段落）', 'Translation did not start (no paragraphs were processed)'],
    ['段落统计不一致：processed =', 'Paragraph count mismatch: processed ='], ['当前是否可见', 'Whether currently visible'],
    ['缺少合法的 tabId', 'Missing or invalid tab ID'], ['该操作仅允许扩展页面发起', 'This action can only be initiated by an extension page'],
    ['内容脚本响应异常', 'Unexpected content script response'], ['非法源语言', 'Invalid source language'], ['非法目标语言', 'Invalid target language'],
    ['缺少合法的缺失模型', 'Missing or invalid model list'], ['未授权的发送方', 'Unauthorized sender'], ['未声明', 'Not specified'],
    ['语言检测模型加载超时', 'Language detection model load timed out'], ['待检测文本为空', 'Text to detect is empty'], ['源语言未定', 'Source language not determined'],
    ['消息信封不合法', 'Invalid message envelope'], ['frameId 不合法', 'Invalid frame ID'], ['消息体超出大小限制', 'Message payload exceeds the size limit'],
    ['未知的消息类型：', 'Unknown message type: '], ['未知模型', 'Unknown model'], ['英语', 'English'], ['简体中文', 'Simplified Chinese'], ['繁體中文', 'Traditional Chinese']
  ];

  LEGACY_REPLACEMENTS.sort((a, b) => b[0].length - a[0].length);

  const originalText = new WeakMap();
  const originalAttributes = new WeakMap();
  let observer = null;
  let translating = false;

  function translateDynamicText(value) {
    let result = value;
    const patterns = [
      [/^(\d+) 条$/, '$1 entries'],
      [/^(\d+) 令牌\/秒（约 (\d[\d,]*) 字符\/秒(，默认)?）$/, (_, count, chars, isDefault) => `${count} tokens/sec (about ${chars} characters/sec${isDefault ? ', default' : ''})`],
      [/^(\d+) 令牌（约 (\d[\d,]*) 字符(，默认)?）$/, (_, count, chars, isDefault) => `${count} tokens (about ${chars} characters${isDefault ? ', default' : ''})`],
      [/^engine: (\d+) 个实例 · 队列 (\d+) 待处理(.*?) · 已创建 (\d+) \/ 已释放 (\d+)$/, (_, instances, pending, suffix, created, released) => {
        const detail = suffix.replace(' · 限流关闭', ' · rate limit off').replace(/ · 令牌 (\d+)\/(\d+)（([\d.]+)\/s）/, ' · tokens $1/$2 ($3/s)').replace(/ · 去重 (\d+)/, ' · deduplicated $1');
        return `Engine: ${instances} instances · Queue: ${pending} pending${detail} · Created ${created} / released ${released}`;
      }],
      [/^已清空 (\d+) 条缓存$/, '$1 cache entries cleared'],
      [/^已处理 (\d+)\/(\d+) 段$/, '$1/$2 segments processed'],
      [/^已翻译 (\d+) 段$/, '$1 segments translated'],
      [/^失败 (\d+) 段$/, '$1 segments failed'],
      [/^待滚动 (\d+) 段$/, '$1 segments waiting for scroll'],
      [/^正在翻译 (\d+)\/(\d+) 段$/, 'Translating $1/$2 segments'],
      [/^已完成 (\d+)\/(\d+)，失败：(.*)。进度也可在下方「语言模型」面板查看。$/, (_, done, total, failures) => `${done}/${total} completed; failed: ${failures}. See progress in the Language models panel below.`],
      [/^已完成 (\d+)\/(\d+)。进度也可在下方「语言模型」面板查看。$/, '$1/$2 completed. See progress in the Language models panel below.'],
      [/^已打开设置页，可一键下载 (\d+) 个缺失模型$/, '$1 missing models are ready to download in Settings'],
      [/^已恢复原文（清理 (\d+) 处译文）$/, 'Original restored (removed $1 translations)'],
      [/^约 (.+) · 覆盖 ([\d,]+) 个语言对 · 上限 ([\d,]+) 条（已用 (\d+)%）(?: · 另有 (\d+) 条旧版本缓存待清理)?$/, (_, size, pairs, max, used, stale) => `About ${size} · ${pairs} language pairs · limit ${max} entries (${used}% used)${stale ? ` · ${stale} old cache entries to clear` : ''}`],
      [/^语言模型 (.+) 尚未下载，请在设置页「语言模型」中下载对应语言对$/, (_, pair) => `The language model for ${pair} has not been downloaded. Download it in Settings > Language models.`],
      [/^正在准备 (\d+) 个模型…$/, 'Preparing $1 models…']
    ];
    const dynamicFragments = [
      [/(?:已处理) (\d+)\/(\d+) 段/g, (_, done, total) => `${done}/${total} segment${total === '1' ? '' : 's'} processed`],
      [/(?:已翻译) (\d+) 段/g, (_, count) => `${count} segment${count === '1' ? '' : 's'} translated`],
      [/(?:失败) (\d+) 段/g, (_, count) => `${count} segment${count === '1' ? '' : 's'} failed`],
      [/(?:待滚动) (\d+) 段/g, (_, count) => `${count} segment${count === '1' ? '' : 's'} pending scroll`],
      [/正在翻译 (\d+)\/(\d+) 段/g, 'Translating $1/$2 segments'],
      [/ · (\d+)\/(\d+) 帧/g, ' · $1/$2 frames'],
      [/ · 另有 (\d+) 条旧版本缓存待清理/g, ' · $1 outdated cache entries to clear']
    ];
    for (const [pattern, replacement] of patterns) result = result.replace(pattern, replacement);
    for (const [pattern, replacement] of dynamicFragments) result = result.replace(pattern, replacement);
    return result;
  }

  function replaceLegacyText(value, language) {
    if (language !== 'en' || typeof value !== 'string') return value;

    // HTML indentation and line wrapping must not prevent a whole sentence from matching.
    const leading = (value.match(/^\s*/) || [''])[0];
    const trailing = (value.match(/\s*$/) || [''])[0];
    const normalized = value.trim().replace(/\s+/g, ' ').replace(/([，。；：]) /g, (match, punctuation) => punctuation);
    let result = translateDynamicText(normalized);

    for (const [from, to] of LEGACY_REPLACEMENTS) {
      const source = from.trim().replace(/\s+/g, ' ').replace(/([，。；：]) /g, (match, punctuation) => punctuation);
      const cjkLength = (source.match(/[\u3400-\u9fff]/g) || []).length;
      if (cjkLength > 0 && cjkLength < 3) {
        if (result === source) result = to;
        continue;
      }
      result = result.split(source).join(to);
    }

    if (result === normalized) return value;
    result = result.replace(/[（）]/g, (punctuation) => punctuation === '（' ? '(' : ')').replace(/segments\(/g, 'segments (');
    return `${leading}${result}${trailing}`;
  }

  function translateLegacy(root, language) {
    if (!root || typeof document === 'undefined') return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) nodes.push(node);
    translating = true;
    for (const textNode of nodes) {
      if (textNode.parentElement && textNode.parentElement.closest('[data-i18n]')) continue;
      const entry = originalText.get(textNode);
      const current = textNode.nodeValue;
      const base = entry && current === entry.translated ? entry.original : current;
      if (!entry || current !== entry.translated) originalText.set(textNode, { original: base, translated: current });
      const next = language === 'en' ? replaceLegacyText(base, language) : base;
      const state = originalText.get(textNode);
      state.translated = next;
      if (current !== next) textNode.nodeValue = next;
    }
    const elements = root.querySelectorAll ? root.querySelectorAll('[title],[aria-label]') : [];
    for (const element of elements) {
      for (const attribute of ['title', 'aria-label']) {
        if (!element.hasAttribute(attribute) || element.hasAttribute('data-i18n-attr')) continue;
        let values = originalAttributes.get(element);
        if (!values) {
          values = {};
          originalAttributes.set(element, values);
        }
        if (!Object.prototype.hasOwnProperty.call(values, attribute)) values[attribute] = element.getAttribute(attribute);
        const original = values[attribute];
        const translated = language === 'en' ? replaceLegacyText(original, language) : original;
        if (element.getAttribute(attribute) !== translated) {
          element.setAttribute(attribute, translated);
        }
      }
    }
    translating = false;
  }

  function isChineseUser() {
    const nav = typeof navigator === 'object' && navigator ? navigator : {};
    const locales = Array.isArray(nav.languages) && nav.languages.length
      ? nav.languages
      : [nav.language || ''];
    return locales.some((locale) => /^(zh(?:-|$))/i.test(String(locale))) &&
      locales.some((locale) => /^(zh-(?:cn|hans|sg|my)|zh$)/i.test(String(locale)));
  }

  function normalize(value) {
    return value === 'zh' || value === 'en' ? value : 'en';
  }

  function t(key, language) {
    const lang = normalize(language || CLT.currentLanguage);
    return (DICTIONARY[lang] && DICTIONARY[lang][key]) || DICTIONARY.en[key] || key;
  }

  function apply(root, language) {
    const lang = normalize(language || CLT.currentLanguage);
    CLT.currentLanguage = lang;
    if (document.documentElement) document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    for (const node of (root || document).querySelectorAll('[data-i18n]')) {
      node.textContent = t(node.dataset.i18n, lang);
    }
    for (const node of (root || document).querySelectorAll('[data-i18n-attr]')) {
      const [attr, key] = node.dataset.i18nAttr.split(':');
      if (attr && key) node.setAttribute(attr, t(key, lang));
    }
    translateLegacy(root || document, lang);
    if (!observer && typeof MutationObserver === 'function' && root === document) {
      observer = new MutationObserver(() => {
        if (!translating) translateLegacy(document, CLT.currentLanguage);
      });
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['title', 'aria-label']
      });
    }
  }

  CLT.I18N = Object.freeze({ t, apply, isChineseUser, normalize, translateText: (value) => replaceLegacyText(value, CLT.currentLanguage) });
  CLT.currentLanguage = 'en';
  CLT.getDefaultUiLanguage = () => isChineseUser() ? 'zh' : 'en';
})();
