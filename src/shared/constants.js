/**
 * 全局常量（经典脚本，挂载到 globalThis.CLT）
 *
 * 为什么不是 ES Module：内容脚本由 chrome.scripting.executeScript({files}) 注入，
 * 该 API 只支持经典脚本，遇到 import/export 会直接抛 SyntaxError。
 * 为了让 SW / 内容脚本 / 扩展页共用同一份协议常量（且不引入构建步骤、
 * 不新增 web_accessible_resources），全项目统一使用「命名空间 + 经典脚本」。
 */
(function () {
  'use strict';

  const CLT = (globalThis.CLT = globalThis.CLT || {});

  CLT.PROTOCOL_VERSION = 1;

  /**
   * 缓存键版本
   * 内置模型或语言列表随 Chrome 升级而变化时，把这个数字 +1：
   * 旧键前缀不再匹配，等价于"缓存整体失效"，不会拿旧模型的译文糊弄用户。
   */
  CLT.CACHE_VERSION = 1;

  CLT.MSG_TYPES = Object.freeze({
    // 探活：SW -> CS
    PING: 'cs.ping',

    // 设置：扩展页/CS -> SW
    SETTINGS_GET: 'settings.get',
    SETTINGS_SET: 'settings.set',

    // 翻译缓存（IndexedDB，扩展 origin）：任意上下文 -> SW
    CACHE_GET: 'cache.get',
    CACHE_PUT: 'cache.put',
    CACHE_STATS: 'cache.stats',
    CACHE_CLEAR: 'cache.clear',

    // 页面任务：扩展页 -> SW -> CS
    PAGE_START: 'page.start',
    PAGE_RESTORE: 'page.restore',
    PAGE_STATE: 'page.state',
    PAGE_LANG: 'page.lang',

    // 划词：SW -> CS（由右键菜单触发）
    SELECTION_TRANSLATE: 'selection.translate',

    // 划词保护模式：扩展页 -> SW -> CS（状态只存在页面内，不写 storage）
    PROTECT_SET: 'protect.set',
    PROTECT_STATE: 'protect.state',

    // 诊断日志：任意上下文 -> SW
    LOG: 'log',

    // UI 动作：内容脚本不能直接调 chrome.runtime.openOptionsPage，统一交给 SW
    UI_OPEN_OPTIONS: 'ui.openOptions',
    /** 带上缺失模型列表打开 Options 的批量下载面板 */
    UI_DOWNLOAD_MODELS: 'ui.downloadModels'
  });

  CLT.ERROR_CODES = Object.freeze({
    UNSUPPORTED: 'E_UNSUPPORTED',
    INSECURE_CONTEXT: 'E_INSECURE_CONTEXT',
    PAIR_UNAVAILABLE: 'E_PAIR_UNAVAILABLE',
    NEED_USER_GESTURE: 'E_NEED_USER_GESTURE',
    DOWNLOAD_FAILED: 'E_DOWNLOAD_FAILED',
    TRANSLATE_FAILED: 'E_TRANSLATE_FAILED',
    QUOTA_EXCEEDED: 'E_QUOTA_EXCEEDED',
    RESTRICTED_PAGE: 'E_RESTRICTED_PAGE',
    NO_SELECTION: 'E_NO_SELECTION',
    BUSY: 'E_BUSY',
    CANCELLED: 'E_CANCELLED',
    BAD_REQUEST: 'E_BAD_REQUEST',
    TIMEOUT: 'E_TIMEOUT',
    INTERNAL: 'E_INTERNAL'
  });

  /** 面向用户的中文文案（UI 只展示 message，调试模式才展开 detail） */
  CLT.ERROR_MESSAGES = Object.freeze({
    E_UNSUPPORTED: '当前浏览器不支持内置 AI 翻译，需要桌面版 Chrome 138+',
    E_INSECURE_CONTEXT: '该页面不是安全上下文（http），无法调用本地翻译',
    E_PAIR_UNAVAILABLE: '当前设备不支持该语言对',
    E_NEED_USER_GESTURE: '语言模型 %s 尚未下载，请在设置页「语言模型」中下载对应语言对',
    /** 拿不到语言信息时的兜底文案，避免把 %s 原样显示给用户 */
    E_NEED_USER_GESTURE_PLAIN: '语言模型尚未下载，请在设置页「语言模型」中下载对应语言对',
    E_DOWNLOAD_FAILED: '语言模型下载失败，请检查网络或磁盘空间后重试',
    E_TRANSLATE_FAILED: '翻译失败，请重试',
    E_QUOTA_EXCEEDED: '文本过长，超出当前模型可处理的长度',
    E_RESTRICTED_PAGE: '当前页面禁止扩展注入脚本（系统页面、应用商店或未授权页面）',
    E_NO_SELECTION: '请先在页面上选中要翻译的文本',
    E_BUSY: '已有翻译任务正在进行中',
    E_CANCELLED: '操作已取消',
    E_BAD_REQUEST: '请求格式不合法',
    E_TIMEOUT: '请求超时，请重试',
    E_INTERNAL: '发生未知错误，请稍后重试'
  });

  /**
   * 生成面向用户的文案：E_NEED_USER_GESTURE 带语言标签时填进 %s，
   * 没有标签时用无占位符的兜底，绝不让字面 "%s" 出现在 UI 上。
   * @param {string} code
   * @param {string} [langLabel] 例如「英语 → 简体中文」或「语言检测」
   */
  function formatErrorMessage(code, langLabel) {
    if (code === CLT.ERROR_CODES.NEED_USER_GESTURE) {
      const label = typeof langLabel === 'string' ? langLabel.trim() : '';
      return label
        ? CLT.ERROR_MESSAGES.E_NEED_USER_GESTURE.replace('%s', label)
        : CLT.ERROR_MESSAGES.E_NEED_USER_GESTURE_PLAIN;
    }
    return CLT.ERROR_MESSAGES[code] || CLT.ERROR_MESSAGES.E_INTERNAL;
  }

  CLT.formatErrorMessage = formatErrorMessage;

  CLT.MENU_IDS = Object.freeze({
    TRANSLATE_SELECTION: 'clt_translate_selection'
  });

  /** 整页翻译的展示模式 */
  CLT.RENDER_MODES = Object.freeze({
    BILINGUAL: 'bilingual',
    IMMERSIVE: 'immersive'
  });

  CLT.RENDER_MODE_LABELS = Object.freeze({
    bilingual: '双语对照',
    immersive: '沉浸式'
  });

  CLT.isRenderMode = function isRenderMode(value) {
    return value === 'bilingual' || value === 'immersive';
  };

  /** 所有硬上限集中在此，避免散落到各模块里 */
  CLT.LIMITS = Object.freeze({
    MAX_TEXT_CHARS: 8000,
    MAX_PAYLOAD_BYTES: 64 * 1024,
    REQUEST_TIMEOUT_MS: 10000,
    TRAVERSE_LIMIT: 5000,
    /** 单次 translate() 的超时（模型冷启动可能较慢） */
    TRANSLATE_TIMEOUT_MS: 20000,
    /**
     * 页面内创建 Translator 实例的超时
     * 注意：这个值只用于 translate 路径（模型已下载，create 应该很快）；
     * Options 的下载路径不设超时，因为首次下载模型可能持续数分钟。
     */
    CREATE_TIMEOUT_MS: 15000,
    /** 串行队列允许排队的任务数上限 */
    QUEUE_MAX_PENDING: 400,
    /** 语言检测的置信度门槛，低于该值视为无法判定 */
    DETECT_MIN_CONFIDENCE: 0.5,

    /**
     * 推理调度（优先级 + 令牌桶）
     *
     * Chrome 的 Translator 内部是顺序推理：并发调到 2 不会真的更快，
     * 只是允许一个任务在推理时另一个排队。默认 1，上限硬编码为 2。
     */
    ENGINE_CONCURRENCY: 1,
    ENGINE_MAX_CONCURRENCY: 2,
    /** 负载单位：约 250 字符 = 1 个单位 */
    ENGINE_COST_CHARS: 250,
    /** 超过该长度的文本额外加权（长段落更占本地推理） */
    ENGINE_LONG_TEXT_CHARS: 900,
    /** 令牌桶：容量 16 个单位（约 4000 字符的突发），每秒补充 8 个单位（约 2000 字符/秒） */
    ENGINE_BUCKET_CAPACITY: 16,
    ENGINE_BUCKET_REFILL: 8,
    /** Options 可选的令牌桶参数（设置页下拉选项，也是 settings 校验白名单） */
    ENGINE_BUCKET_REFILL_OPTIONS: [2, 4, 8, 16, 32],
    ENGINE_BUCKET_CAPACITY_OPTIONS: [4, 8, 16, 32, 64],
    /**
     * 排队兜底：调用方的 timeoutMs 只从**真正开始推理**算起，排队等并发槽/等令牌
     * 不计入模型推理超时；这个上限防止底层任务卡死时调用方无限等待。
     * 40s 推理 + 60s 排队 ≈ 100s，远大于任何一批（≤20 单元）的正常排队时间。
     */
    ENGINE_QUEUE_WAIT_TIMEOUT_MS: 60000,

    /**
     * 短句合并（仅阅读区 block/inside 单元）
     *
     * 相邻短单元合并成一次请求，减少重复 prompt 开销；
     * 单元数/总字符数都设上限，确保合并后的文本仍远低于单次上下文安全阈值。
     * 合并失败（模型打乱分隔符）会自动退回逐单元翻译，保持"一段失败只影响一段"的隔离。
     */
    ENGINE_MERGE_SHORT_UNITS: true,
    ENGINE_MERGE_UNIT_CHARS: 80,
    ENGINE_MERGE_MAX_UNITS: 4,
    ENGINE_MERGE_MAX_CHARS: 600,

    /** 整页翻译：单元数与总字符预算，超出即停（保护标签页） */
    PAGE_MAX_UNITS: 1200,
    PAGE_MAX_CHARS: 120000,
    /** 设置页可选的整页段落预算；每个单元对应的总字符预算比例保持一致。 */
    PAGE_BUDGET_UNIT_OPTIONS: [600, 1200, 2400, 4800, 9600, 19200],
    PAGE_CHARS_PER_BUDGET_UNIT: 100,
    /** 单次送进模型的字符上限（超长段落按句子切分） */
    PAGE_CHUNK_CHARS: 900,
    /**
     * 页面批次：每批最多 20 个单元 / 1000 字符（先到者为准）。
     * 批内仍按文档顺序串行，所以一批的最坏耗时是「单元数 × 单段推理时间」。
     *
     * 并发与超时的配比依据（沉浸式为默认模式）：
     * - 沉浸式 inplace 单元一条一批只能各自串行推理，1 批 = 最多 20 次推理；
     *   短句合并只覆盖 sibling/inside，帮不到 inplace，所以必须按 20 次算最坏情况；
     * - 本地模型单段 20~60 字通常 0.5~1.5s，长段落切块后单块上限 900 字；
     *   取 1.5s/段 + 令牌桶补充等待，20 段 ≈ 30s，再留 50% 余量 → 45s；
     * - 并发取 1：Chrome Translator 内部就是串行，>1 只会让后面的批次
     *   「已在队列里排队却已开始计时」，更容易在真正推理前就被判超时；
     *   页面批次的吞吐由调度器令牌桶与单批单元数决定，不靠批间并发。
     * 因此：20 单元 × 1.5s × 1.5 ≈ 45s，并发 1 时批间超时互相独立、不会叠加排队。
     */
    PAGE_BATCH_MAX_NODES: 20,
    PAGE_BATCH_MAX_CHARS: 1000,
    PAGE_BATCH_CONCURRENCY: 1,
    /** 单批兜底时限：超时只放弃这一批，不拖垮整页 */
    PAGE_BATCH_TIMEOUT_MS: 45000,
    /** 自动检测源语言的兜底时限（create 可能无响应） */
    PAGE_DETECT_TIMEOUT_MS: 15000,
    /**
     * 动态内容累计翻译上限：与整页预算一致，避免大页面的懒加载内容
     * 因为旧值 200 被静默截断（表现为"识别到了但不翻"）。
     */
    PAGE_DYNAMIC_MAX_UNITS: 1200,
    /** 动态内容待处理根节点队列上限（防止高频变更把队列撑爆） */
    PAGE_DYNAMIC_MAX_ROOTS: 60,
    /**
     * 单次动态补翻的字符窗口。
     *
     * 与整页预算不同，动态补翻只扫变更子树，窗口是"这一次最多读多少字"。
     * 已经翻过的节点会被 isSkipped 提前滤掉、不占窗口，否则沉浸式下
     * 父容器里成百上千段旧译文会把窗口吃光，末尾新追加的段落永远轮不到。
     */
    PAGE_DYNAMIC_MAX_CHARS: 20000,
    /** 高频追加时动态补翻的最大等待：防止 400ms 防抖被不断重置而一直延后 */
    PAGE_DYNAMIC_MAX_WAIT_MS: 1200,
    /**
     * 显隐切换（hidden / aria-hidden / popover / style / class）触发重扫时的容器上限。
     * hover、动画会高频改 class/style，页面级大容器不跟着重扫，
     * 否则每次抖动都要遍历整棵子树。
     */
    PAGE_VISIBILITY_MAX_CHILDREN: 80,
    /**
     * 异步 attachShadow 的补挂延迟：自定义元素先插入 light DOM、后建 shadowRoot 时，
     * MutationObserver 不跨边界也收不到 attachShadow 本身，只能延迟一拍主动补挂。
     */
    PAGE_SHADOW_SWEEP_DELAY_MS: 250,
    /** 延迟补挂队列上限：一次异步 attachShadow 可能新增大量自定义组件，防止遍历失控 */
    PAGE_SHADOW_SWEEP_MAX_ROOTS: 50,
    /**
     * 未挂载 shadowRoot 的候选宿主复查间隔：attachShadow 不产生任何 DOM 变化，
     * 首次扫描已存在的自定义元素或插入后很久才挂载的组件只能靠这次轻量复查发现。
     * 只读候选宿主的 shadowRoot 属性，不是全页扫描。
     */
    PAGE_SHADOW_POLL_MS: 500,
    /** 持久候选宿主上限：避免组件库一页几百个自定义元素时无界增长 */
    PAGE_SHADOW_CANDIDATE_LIMIT: 100,
    /** 每处理多少个单元让出一次主线程 */
    PAGE_YIELD_EVERY: 6,
    /** 页内译文记忆条数上限（跨会话缓存由 IndexedDB 承担） */
    PAGE_MEMO_LIMIT: 2000,

    /**
     * 视口懒加载（对齐 Google 整页翻译的 IntersectionObserver 机制）
     *
     * 首屏（含 rootMargin）与页眉/导航立即翻译，其余单元挂观察器，
     * 用户滚动接近视口时才入队。ROOT_MARGIN 与 Google 一致取 200px，
     * 让译文在真正进入屏幕前就绪，滚动时几乎无感。
     */
    PAGE_LAZY_ROOT_MARGIN: '200px 0px',
    /** 首屏之外预热翻译的页眉/导航单元上限（总得有个头，避免导航有上千项时又变成全量） */
    PAGE_LAZY_PREWARM_UNITS: 40,
    /** 单元太少时不值得挂观察器，直接全量顺序翻译（同时保证旧测试行为不变） */
    PAGE_LAZY_MIN_UNITS: 8,
    /** 首屏一次性测量的等待时间：与旧版 orderByViewport 的 80ms 对齐 */
    PAGE_LAZY_MEASURE_WAIT_MS: 80,

    /**
     * DOM 写入帧预算：每帧最多占用约 10ms（Google Gx 的分片阈值）。
     * 批量插入译文/恢复原文时按这个预算切片，避免大页面出现长任务。
     * 没有 requestAnimationFrame 的环境（Node 测试桩）同步直写。
     */
    PAGE_WRITE_FRAME_BUDGET_MS: 10,
    /** 少于这个数量的写入不值得排到下一帧，直接同步提交 */
    PAGE_WRITE_BULK_MIN: 8,

    /** 缓存：单批查询/写入条数、体积上限、可选条目上限 */
    CACHE_BATCH: 64,
    CACHE_MAX_BYTES: 8 * 1024 * 1024,
    CACHE_MAX_ENTRY_OPTIONS: [1000, 2000, 5000, 10000, 20000],
    CACHE_MAX_ENTRIES: 5000
  });

  /**
   * code = UI/设置里使用的语义化标签；api = 传给 Translator API 的 BCP 47 标签。
   * 这是扩展「可选语言」的唯一来源：Options/Popup 下拉、settings 校验、SW 路由校验、
   * 模型下载面板都读它；引擎层 API_LANGS 只是 Chrome 能力上限，不能代替这里登记。
   * 注意：Chrome 实现的支持列表只有 zh 与 zh-Hant，没有 zh-Hans，
   * 因此 zh-Hans 在调用引擎前必须规范化为 zh（Phase 2 生效）。
   */
  CLT.LANGUAGES = Object.freeze([
    { code: 'zh-Hans', api: 'zh', label: '简体中文' },
    { code: 'zh-Hant', api: 'zh-Hant', label: '繁體中文' },
    { code: 'en', api: 'en', label: 'English' },
    { code: 'ja', api: 'ja', label: '日本語' },
    { code: 'ko', api: 'ko', label: '한국어' },
    { code: 'fr', api: 'fr', label: 'Français' },
    { code: 'de', api: 'de', label: 'Deutsch' },
    { code: 'es', api: 'es', label: 'Español' },
    { code: 'ru', api: 'ru', label: 'Русский' },
    { code: 'id', api: 'id', label: 'Bahasa Indonesia' }
  ]);

  CLT.getLanguage = function getLanguage(code) {
    return CLT.LANGUAGES.find((item) => item.code === code) || { code, api: code, label: code };
  };

  /**
   * 缺失模型条目统一形状：
   *   { kind: 'detector' }                       语言检测模型
   *   { kind: 'pair', source, target }           翻译语言对
   *
   * CS / Popup 只产出这两个形状；跨消息与 URL 传递时用下面的紧凑编码，
   * 解码端再按 LANGUAGES 白名单校验，避免把任意字符串拼进 options.html 的查询参数。
   */
  function missingModelKey(model) {
    if (!model || typeof model !== 'object') return '';
    if (model.kind === 'detector') return 'detector';
    if (
      model.kind === 'pair' &&
      typeof model.source === 'string' &&
      typeof model.target === 'string' &&
      model.source &&
      model.target
    ) {
      return `pair:${model.source}>${model.target}`;
    }
    return '';
  }

  function missingModelLabel(model) {
    if (!model || typeof model !== 'object') return '未知模型';
    if (model.kind === 'detector') return '语言检测';
    if (model.kind === 'pair') {
      return `${CLT.getLanguage(model.source).label} → ${CLT.getLanguage(model.target).label}`;
    }
    return '未知模型';
  }

  /** 去重 + 紧凑编码：'d,en>zh-Hans,ja>zh-Hans' */
  function encodeMissingModels(models) {
    if (!Array.isArray(models)) return '';
    const validLang = (code) => CLT.LANGUAGES.some((item) => item.code === code);
    const seen = new Set();
    const parts = [];
    for (const model of models) {
      const key = missingModelKey(model);
      if (!key || seen.has(key)) continue;
      if (
        model.kind === 'pair' &&
        (!validLang(model.source) || !validLang(model.target))
      ) {
        continue;
      }
      seen.add(key);
      parts.push(model.kind === 'detector' ? 'd' : `${model.source}>${model.target}`);
    }
    return parts.join(',');
  }

  /** 解码并过滤非法条目；同样的 key 只保留第一次 */
  function decodeMissingModels(encoded) {
    if (typeof encoded !== 'string' || !encoded.trim()) return [];
    const seen = new Set();
    const models = [];
    for (const raw of encoded.split(',')) {
      const part = raw.trim();
      if (!part) continue;
      let model = null;
      if (part === 'd') {
        model = { kind: 'detector' };
      } else {
        const bits = part.split('>');
        if (bits.length !== 2) continue;
        const [source, target] = bits;
        const valid = (code) => CLT.LANGUAGES.some((item) => item.code === code);
        if (!valid(source) || !valid(target)) continue;
        model = { kind: 'pair', source, target };
      }
      const key = missingModelKey(model);
      if (seen.has(key)) continue;
      seen.add(key);
      models.push(model);
    }
    return models;
  }

  CLT.missingModelKey = missingModelKey;
  CLT.missingModelLabel = missingModelLabel;
  CLT.encodeMissingModels = encodeMissingModels;
  CLT.decodeMissingModels = decodeMissingModels;

  CLT.DEFAULT_SETTINGS = Object.freeze({
    version: 2,
    language: 'en',
    targetLang: 'zh-Hans',
    sourceLang: 'auto',
    theme: 'auto',
    dynamicContent: true,
    pageBudgetUnits: 1200,
    cacheEnabled: true,
    cacheMaxEntries: 5000,
    /** 推理限流（令牌桶）：Options 可调；关闭后不再按令牌桶等待 */
    rateLimitEnabled: true,
    rateLimitRefill: 8,
    rateLimitCapacity: 16,
    defaultMode: 'immersive',
    /** 多帧支持默认关闭：未开启时完全保持 frame 0 的既有行为 */
    translateIframes: false,
    /**
     * 页面语言不是目标语言时自动打开 Popup
     * 依赖用户显式授予的可选站点权限（optional_host_permissions），默认关闭：
     * 未授权时 SW 读不到页面语言，功能自动失效，行为与旧版完全一致。
     */
    autoPrompt: false,
    debug: false
  });
})();
