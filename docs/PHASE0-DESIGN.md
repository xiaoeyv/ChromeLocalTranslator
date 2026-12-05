# ChromeLocalTranslator — Phase 0 技术设计文档

> 版本：v0.1（Phase 0 交付物）
> 范围：技术调研 + 架构设计。**本文档不含任何业务实现代码**，代码块均为契约 / 数据结构 / IDL 性描述。
> 适用阶段：Phase 0 结束 → Phase 1 启动前。

---

## 0. 结论摘要（先看这 10 条）

1. **API 归属已确认**：`Translator` 与 `LanguageDetector` 均为 `[Exposed=Window, SecureContext]`，Chrome 138+ 稳定版、仅桌面端。它们**不是**"任何上下文都能调"的 API。
2. **MV3 Service Worker 不能作为翻译引擎**：SW 是 `WorkerGlobalScope`，不在 `Exposed=Window` 范围内，且没有 `Document`。官方对 Web Worker 不可用的解释（需要每个 worker 的 responsible document 来检查 Permissions Policy）同样适用于 SW。工程上**不依赖** SW 里的 `Translator`。
3. **引擎承载层 = 页面内的 Content Script + 扩展页面（Popup / Options）**，不引入 Offscreen Document（原因见 §1.4：`Reason` 枚举无匹配项、无法获得用户激活）。
4. **首次模型下载必须有用户激活（sticky activation）**，只能由扩展页面（推荐 Options）里的真实点击触发；按规范推导（**B 级，需探针 P7 复验**），下载完成后 Content Script 应能无激活地 `create()` 实例。
5. **缓存必须放在扩展 origin**：Content Script 的 IndexedDB / localStorage 属于**网页 origin**，不能用来存扩展缓存。缓存统一由 Service Worker 的 IndexedDB 承担，SW 只做"路由 + 存储"，不做推理。
6. **整页翻译采用"原文零修改 + 插入兄弟节点"** 的双语对照策略：不修改任何原始文本节点，恢复原文 = 删除带标记的插入节点，可靠性远高于"替换文本再还原"。
7. **通信统一走消息通道**（短请求 `sendMessage`、长任务 `Port` 流式进度），所有入站消息做类型白名单 + schema 校验 + 发送方校验。
8. **最小权限**：`contextMenus` / `storage` / `scripting` / `activeTab`，**零 host_permissions**，按需注入而非常驻全站 Content Script。
9. **隐私叙事必须精确**：模型下载由 Chrome 组件机制完成（首次使用某语言对时联网），翻译推理全程本地，扩展自身**不发任何网络请求**。
10. **文档中所有"扩展上下文可用性"结论都标注了证据等级**（A 官方 / B 规范推导 / C 社区实测 / D 待实测），Phase 2 必须用 §6.2 的探针脚本在你本机复验后再定稿。

---

## 1. 官方文档核查结论

### 1.1 证据等级约定

| 等级 | 含义 | 本文用法 |
|---|---|---|
| **A** | 官方文档（developer.chrome.com / MDN / W3C 规范）原文明确 | 可直接作为设计依据 |
| **B** | 由官方规范 IDL / 平台规则**推导**得出 | 设计依据，但需在 Phase 2 用探针确认 |
| **C** | 社区实测 / 第三方项目报告，与官方文档存在张力 | 仅作风险提示，**不得作为架构依赖** |
| **D** | 当前无可靠来源，必须本机实测 | 进入 Phase 2 的探针清单 |

### 1.2 Translator API（核查日期：2026-12）

**版本与平台**

| 项 | 结论 | 等级 |
|---|---|---|
| 稳定版版本 | Chrome **138**（`Translator` 全局可见）；Firefox / Safari 不支持 | A |
| 平台 | **仅桌面版**，移动端不支持 | A |
| 安全上下文 | 需要 Secure Context（HTTPS / localhost / `chrome-extension://`） | A（IDL `SecureContext`） |
| Permissions Policy | 受控特性 `translator`，默认 allowlist `['self']`；跨源 iframe 需 `allow="translator"` | A |

**API 形态（以 W3C CG Draft 的 IDL 为准）**

```webidl
[Exposed=Window, SecureContext]
interface Translator {
  static Promise<Translator> create(TranslatorCreateOptions options);
  static Promise<Availability> availability(TranslatorCreateCoreOptions options);

  Promise<DOMString> translate(DOMString input, optional TranslatorTranslateOptions options = {});
  ReadableStream translateStreaming(DOMString input, optional TranslatorTranslateOptions options = {});

  readonly attribute DOMString sourceLanguage;
  readonly attribute DOMString targetLanguage;

  Promise<double> measureInputUsage(DOMString input, optional TranslatorTranslateOptions options = {});
  readonly attribute unrestricted double inputQuota;
};
Translator includes DestroyableModel;   // → destroy()

dictionary TranslatorCreateCoreOptions { required DOMString sourceLanguage; required DOMString targetLanguage; };
dictionary TranslatorCreateOptions : TranslatorCreateCoreOptions { AbortSignal signal; CreateMonitorCallback monitor; };
dictionary TranslatorTranslateOptions { AbortSignal signal; };
```

关键点（逐条对应需要确认的项）：

| 关注点 | 结论 | 等级 |
|---|---|---|
| 特性检测 | `'Translator' in self`（**不要**回退到已废弃的 `window.ai.translator`） | A |
| 可用性枚举 | `'available' \| 'downloadable' \| 'downloading' \| 'unavailable'` | A（共享基础设施定义） |
| `availability()` 参数 | 必填 `{sourceLanguage, targetLanguage}`；用 `LookupMatchingLocaleByBestFit` 做语言标签最佳匹配 | A |
| 身份翻译 | 同语言 / 互为 best-fit（如 `en-US`→`en-GB`）**永不返回 `unavailable`**，直接返回 `available` | A |
| 实例创建 | `Translator.create({sourceLanguage, targetLanguage, monitor, signal})` | A |
| 下载进度 | `monitor(m)` 收到的 `EventTarget` 上监听 `downloadprogress`，事件字段 **`e.loaded` = 0–1 的小数**（官方示例只用 `e.loaded`）；`e.total` 未在文档中出现，**不要依赖** | A |
| 下载失败 | `downloadprogress` 停止触发，`create()` 的 Promise **reject** | A |
| 用户激活 | 模型处于 `downloadable` / `downloading` 时，`create()` 前必须有用户激活（`navigator.userActivation.isActive`，sticky activation） | A |
| `destroy()` | 存在（来自 `DestroyableModel` 混入），释放实例资源并中止后续活动 | A（IDL） |
| 流式翻译 | `translateStreaming()` 返回 `ReadableStream`，对长文本更友好 | A |
| 配额 | `inputQuota`（可能为 `+∞`）+ `measureInputUsage(text)`，可做分块判据 | A |
| **执行顺序** | **翻译是串行处理的**：大量文本请求会阻塞后续请求。官方要求自行分块 + 提供加载反馈 | A |
| 隐私设计副作用 | 文档说明：为保护隐私，在某网站首次为某语言对创建翻译器之前，该语言对**可能一律报告为 `downloadable`** | A |
| 支持语言 | 静态列表：ar bg bn cs da de el en es fi fr he hi hr hu id it ja kn ko lt mr nl no pl pt ro ru sk sl sv ta te th tr uk vi **zh**、**zh-Hant**（无动态查询 API） | A |
| 硬件要求 | 官方**未针对专家模型（Translator / LanguageDetector）给出任何 RAM / VRAM / 磁盘阈值**；22 GB 磁盘、4 GB VRAM、16 GB RAM 等阈值属于**基础模型类 API**（Prompt/Summarizer/Writer/Rewriter/Proofreader） | A（反向确认：不要抄错） |
| 模型体积 | 文档未给数值；可在 `chrome://on-device-internals` 查看 | A |

> **推论 1（重要）**：`availability()` **不能当作"模型是否已下载"的硬门禁**。隐私策略可能把已下载的语言对报成 `downloadable`，而 `downloadable` 时 `create()` 又可能需要用户激活。正确姿势：**先尝试 `create()`，用 `NotAllowedError` 判定"需要用户手势"，再引导到扩展页面完成下载**。
>
> **推论 2**：语言列表里是 `zh` 和 `zh-Hant`，**没有 `zh-Hans`**。UI 默认目标语言用"简体中文"，内部需规范化 `zh-Hans → zh`、`zh-Hant → zh-Hant`，同时保留用户可见语义。
>
> **推论 3（版本适配）**：官方 138+ 稳定 API 是全局 `Translator` / `LanguageDetector`；138 之前是 `window.ai.translator` / `window.ai.languageDetector` 实验通道（`capabilities()` / `canTranslate()`）。`src/content/engine/api.js` 是唯一允许接触两种底层形态的抽象层，向上暴露统一的 availability / create / translate / detect / destroy 接口；上层业务严禁直接访问底层命名空间。发布审计只允许 `api.js` 引用旧版命名空间。Chrome 138 起 `QuotaExceededError` 从「带 name 的 DOMException」升级为 DOMException 派生接口，抽象层同时识别两种形态。抽象层还归一化三类真实差异：语言标签/方向（`languageTagCandidates`、`languageAvailable` 参数顺序兜底）、流式块（增量片段与累积全量统一为增量输出）、检测器字段（`language/lang/locale` + `confidence/score/probability`，按置信度重排）。

### 1.3 Language Detector API

| 项 | 结论 | 等级 |
|---|---|---|
| 版本 | Chrome 138+ 稳定版，仅桌面端（官方语言检测页标注 Edge 148+） | A |
| IDL 暴露 | `[Exposed=Window, SecureContext]`，特性检测 `'LanguageDetector' in self` | A |
| `availability()` | 参数**可选**：`{expectedInputLanguages?}` | A |
| `create()` | 参数**可选**：`{expectedInputLanguages?, monitor?, signal?}` | A |
| `detect(text)` | 返回**按置信度降序**的 `{detectedLanguage, confidence}[]`，`confidence ∈ [0,1]`；概率 < 1% 或低于 `unknown` 阈值的结果被省略，故总和可能 < 1；无法判定时 `detectedLanguage: "und"` | A |
| 短文本 | 官方明确警告：单词 / 极短短语准确率很低，需自设阈值并允许"未知" | A |
| 语言覆盖 | 模型只覆盖训练语言集；Chrome 132 起可查询某语言是否可被检测 | A |
| 模型下载 | `downloadable` 时同样监听 `downloadprogress`；模型"非常小"，官方未给数值 | A |
| 用户激活 | 同 Translator：下载前需要用户激活 | A |
| 权限策略 | 受控特性 `language-detector`，默认 `['self']` | A |

### 1.4 各扩展上下文的可用性分析

先讲清 Chrome 扩展的上下文边界（这部分是架构的地基）：

- **Service Worker**（`background.service_worker`）：无 DOM、无 `window`，是 `WorkerGlobalScope`；**约 30 秒空闲后被终止**，全局变量随时丢失。
- **Content Script**：注入网页，运行在**隔离世界（isolated world）**——共享页面 DOM，不共享页面 JS 变量；它是 `window` 的一个实例。**它的 storage（IndexedDB / localStorage）属于网页 origin**，不是扩展 origin。
- **Popup / Options**：`chrome-extension://` 页面，独立 origin，完整 `window`；Popup 失焦即销毁。
- **Offscreen Document**：隐藏的 `chrome-extension://` 页面，`window` 实例，但不可获得焦点、`opener` 恒为 `null`、**只允许 `chrome.runtime` API**，且同一扩展同时只能有一个。

可用性矩阵：

| 上下文 | `Translator` / `LanguageDetector` | 依据 | 等级 |
|---|---|---|---|
| Options / Popup 等扩展页面 | ✅ 可用（扩展 origin = Secure Context，自有 Permissions Policy） | `[Exposed=Window, SecureContext]` + 官方"所有内置 AI API 均可用于构建扩展" | A/B |
| Content Script（**HTTPS / localhost** 页面） | ✅ 可用 | 运行于页面 `window`，Secure Context 成立 | B/C |
| Content Script（**http:// 页面**） | ❌ 不可用（无 `Translator`） | SecureContext 不满足 | B/C |
| **MV3 Service Worker** | ❌ 规范上不可用 | `[Exposed=Window]`；官方"Web Worker 不支持，原因：需要为每个 worker 建立 responsible document 以检查 Permissions Policy 状态" | B（有 C 级反例，见下） |
| Web Worker / SharedWorker | ❌ 不可用 | 官方明确 | A |
| Offscreen Document | ⚠️ 技术上可用（`window` + 扩展 origin），**产品上不采用** | 规范推导 + 下方三个阻断项 | B |

> **⚠️ 关于"SW 到底能不能用"**：有社区项目（Chrome 156，macOS）报告 `Translator` 在 MV3 SW 中**实测可创建并翻译**，并自行标注这是**未文档化行为**。这与 IDL 的 `[Exposed=Window]` 冲突，属实现与规范的偏差，可能随版本消失。
> **架构决策：不依赖它。** 理由：(1) 一旦 Chrome 收紧，整个引擎层失效；(2) SW 无用户激活，首次下载仍须扩展页面；(3) 30 秒空闲终止让长任务与实例状态变得脆弱。§6.2 的探针会记录真实结果，但只用于诊断展示，不进主路径。

**为什么不用 Offscreen Document（尽管它是最直觉的"后台引擎"）**

| 阻断项 | 说明 | 等级 |
|---|---|---|
| ① 无匹配的 `Reason` | `chrome.offscreen` 的 15 个枚举（`TESTING`、`AUDIO_PLAYBACK`、`BLOBS`、`DOM_PARSER`、`DOM_SCRAPING`、`WORKERS`、`LOCAL_STORAGE`…）中**没有"设备端 AI 推理"**。填 `DOM_SCRAPING` / `DOM_PARSER` 属不实声明（CWS 审核风险），`TESTING` 仅测试构建有效 | A |
| ② 拿不到用户激活 | offscreen 文档**无法获得焦点**，不存在激活类事件 → 无法触发首次模型下载 | B |
| ③ 收益不足 | 真正优势（跨标签共享实例、导航后存活）只在模型下载完成后才成立，可由"每标签一个实例 + SW 侧缓存"近似获得 | — |

→ **Offscreen 列为"未来可选优化"**。若 Chrome 后续为该场景新增 `Reason`，只需实现 §2.3 的 `EngineHost` 适配器切换承载层，上层协议不变。这就是把"不确定"关进一个接口的做法。

### 1.5 引擎承载层方案对比与推荐

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| A. SW 内跑引擎 | 消息路径最短；跨标签天然共享 | **规范不允许**（C 级实测不可依赖）；无用户激活；30s 空闲被终止；实例与长任务状态脆弱 | ❌ 不采用 |
| B. Offscreen 内跑引擎 | 跨标签共享、导航后存活、扩展 origin | **无合法 `Reason`**；无用户激活；调试链路长 | ⏸ 暂缓（保留适配位） |
| C. **Content Script 内跑引擎** | 规范允许（Window + SecureContext）；就地处理 DOM，省一次跨上下文往返；页面导航自然清理；长任务不依赖 SW 存活 | 每标签一份实例；http 页面不可用；页面 `Permissions-Policy` 可禁用（极端）；需自建调度器 | ✅ **主承载层（页面 + 划词翻译）** |
| D. **扩展页面跑引擎** | 有用户激活（唯一下载入口）；可展示真实下载进度；调试最简单 | 生命周期短（Popup 关闭即销毁） | ✅ **主承载层（模型准备 / 状态 / 诊断）** |

**最终形态（混合）**：
- **Options**：唯一的"模型准备"入口（下载 + 进度 + 结果），兼排障面板。
- **Content Script**：执行实际 `translate()` / `detect()`，负责 DOM 与浮层。
- **Popup**：状态面板 + 触发动作；自己也能调 `availability()`（扩展页面，无需注入即可显示状态）。
- **Service Worker**：菜单注册、消息路由、缓存读写、设置读写。**永不持有引擎实例**。

### 1.6 联网边界（对外文案的唯一口径）

| 阶段 | 是否联网 | 由谁发起 |
|---|---|---|
| 首次使用某语言对（模型未下载） | **需要联网**（下载语言模型） | **Chrome 自身**（模型/组件下载通道），不是扩展发起的请求 |
| 模型就绪后的翻译与语言检测 | **完全本地**，不联网 | 设备端推理 |
| 扩展的其余一切行为 | **不联网** | 无 `fetch` / `XMLHttpRequest` / 远程脚本 / 遥测 |

对外文案禁止写"完全离线"，正确表述：
> "翻译在你的设备上完成，文本不会离开浏览器。首次使用某个语言对时，Chrome 需要联网下载该语言模型（一次性的，由浏览器完成）；下载完成后，翻译全程离线。"

应写进 README"限制"章节的补充事实：
- Chrome 160 起会自动移除**连续 45 天未使用**的内置模型；可用存储 **< 10 GB** 时模型也会被移除 → 再次使用会重新下载。
- 语言对可用性可能被隐私策略伪装成 `downloadable`（§1.2 推论 1）。

---

## 2. 系统架构与模块职责

### 2.1 上下文与生命周期（本项目相关的最小必要知识）

| 上下文 | 形态 | 生命周期 | 能做 | 不能做 |
|---|---|---|---|---|
| Service Worker | 无 DOM 的 worker | 事件驱动，~30s 空闲休眠；**全局变量随时丢** | 注册菜单、路由消息、读写 IndexedDB/`storage`、注入脚本 | 持有引擎、渲染 UI、长期状态 |
| Content Script | 网页里的隔离世界 `window` | 随页面/导航 | 调 AI API（HTTPS 页面）、改 DOM、渲染 Shadow DOM 浮层 | 访问扩展 origin 的 storage、访问页面 JS 变量 |
| Popup | `chrome-extension://` 页面 | 失焦即销毁 | 调 AI API（含激活）、读 `storage`、消息 | 承载长任务 |
| Options | 扩展页面（可常驻标签） | 用户关闭为止 | 调 AI API（含激活）、下载模型、读写缓存 | 假定用户一直开着 |

三条对架构有决定性影响的规则：
1. **上下文之间没有共享内存**，只有消息（`runtime.sendMessage` / `tabs.sendMessage` / `Port`）与存储（`storage` / IndexedDB）两种通道。
2. **只有 `window` 里才有这两个 AI API**（§1.2 IDL）。"引擎在哪"本质上等价于"哪个 window 活着"。
3. **长任务必须挂在生命周期足够长的上下文里**。整页翻译放在 Content Script，因此 Popup 关闭、SW 休眠都不影响任务推进——这是选择方案 C 的核心收益。

### 2.2 模块职责划分

```
┌───────────────────────────── 扩展 origin ─────────────────────────────┐
│  Popup (UI)                Options (UI + 模型准备)                     │
│   · 状态摘要                · 语言对/引擎状态矩阵                       │
│   · 触发整页翻译/恢复        · 一键下载模型（唯一激活入口）              │
│   · 打开设置                · 缓存管理 / 调试开关 / 诊断信息             │
│        │  runtime.sendMessage / Port          │                        │
│        ▼                                      ▼                        │
│  Service Worker（编排层，无引擎）                                       │
│   · contextMenus 注册与点击路由                                         │
│   · 消息校验 / 白名单 / 发送方校验 / 限流                                │
│   · 按需注入 Content Script（scripting + activeTab）                    │
│   · IndexedDB 翻译缓存（扩展 origin）+ LRU 淘汰                         │
│   · chrome.storage.local 设置读写                                      │
└───────────────────────────────┬───────────────────────────────────────┘
                                │ tabs.sendMessage / Port
┌───────────────────────────────▼───────────────────────────────────────┐
│  Content Script（页面内，隔离世界，per-tab）                            │
│   · engine/: Translator/Detector 实例池、串行队列、错误归一化            │
│   · page/: DOM 遍历 → 翻译单元 → 调度 → 插入译文 → 恢复原文             │
│   · selection/: 划词浮层（Shadow DOM）                                 │
│   · 向 SW 请求缓存读写；向 Popup 上报进度                               │
└───────────────────────────────────────────────────────────────────────┘
```

| 模块 | 职责 | 明确不做 |
|---|---|---|
| `background/service-worker.js` | 安装/更新钩子、菜单注册、消息入口 | 不做翻译、不操作 DOM |
| `background/router.js` | 消息类型分发、统一错误封装 | 不含业务规则 |
| `background/cache-store.js` | IndexedDB 打开/迁移、get/put、LRU 淘汰、清空 | 不认识翻译语义（只当 KV） |
| `background/settings.js` | 默认值、校验、迁移、变更广播 | 不直接读页面 |
| `content/engine/engine.js` | **引擎门面**：`ensureTranslator(pair)` / `translate()` / `detect()` / `probe()` / `dispose()` | 不碰 DOM |
| `content/engine/queue.js` | 串行队列、取消、超时、重试 | 不决定"翻译什么" |
| `content/page/dom-rules.js` | 跳过规则、块识别、可插入性判断（纯函数，最易单测） | 不发起翻译 |
| `content/page/page-translator.js` | 单元收集 → 分批 → 调度 → 插入 → 恢复 → MutationObserver | 不做消息校验 |
| `content/selection/card.js` | 浮层渲染、定位、复制、关闭、Esc | 不持有引擎 |
| `ui/popup/*` | 紧凑状态面板 | 不遍历页面 |
| `ui/options/*` | 设置、模型准备、缓存管理、诊断 | 不做整页翻译 |
| `shared/messages.js` | 类型常量、信封、schema 校验器 | 不含 UI / DOM 逻辑 |

### 2.3 `EngineHost` 适配器（为"承载层不确定"预留的接缝）

```
interface EngineHost {            // 只约束能力，不约束实现
  isSupported(): boolean          // 'Translator' in self
  availability(pair): Promise<'available'|'downloadable'|'downloading'|'unavailable'|'unsupported'>
  prepare(pair, onProgress): Promise<void>   // 可能抛 NEED_USER_GESTURE
  translate(text, pair, {signal}): Promise<string>
  detect(text): Promise<{lang, confidence}[]>
  dispose(): void
}
```

v0.1 只实现一个 `WindowEngineHost`（Content Script 与扩展页面共用）。若将来 Offscreen 合法化或 SW 行为被文档化，新增一个实现即可，`page-translator` 与协议层零改动。

### 2.4 关键数据流

**F1 划词翻译（右键菜单）**
```
用户在页面选中文本 → 右键 → 菜单项"翻译选中文本"
  → SW(menus.onClicked) 取得 info.selectionText 与 tabId
  → SW 确保 CS 已注入（scripting.executeScript，幂等）
  → SW → CS: selection.translate {text}
  → CS: detect(text)（或固定源语言）→ 命中缓存? 直接渲染
        → engine.ensureTranslator → queue 串行 translate
        → 渲染 Shadow DOM 卡片（复制 / 关闭）
  → CS → SW: cache.put（批量、异步、失败静默）
```
失败分支：`E_NEED_USER_GESTURE` → 卡片内显示"该语言对模型未下载" + "打开设置下载"（`runtime.openOptionsPage()`）。

**F2 整页双语翻译（Popup 触发）**
```
Popup 点击"翻译当前页面"
  → SW: 校验 tabId/url → 注入 CS（若未注入）→ 转发 page.start {src, tgt}
  → CS: 若已在运行 → 返回 BUSY + 当前状态（幂等，不重复启动）
        → 收集单元（跳过代码/URL/不可插入结构）
        → 批量问 SW 缓存 → 命中项直接插入
        → 未命中项：串行队列，concurrency=1，chunk≈900 字符，逐批 yield
        → 每批完成 → Port.postMessage(progress) → Popup 更新（Popup 关闭则丢弃）
        → 全部完成 → state=done，记录统计（单元数/字符数/命中率/耗时）
```
Popup 重新打开时用 `page.state` 拿快照（不靠 Port 续传）。

**F3 模型准备（唯一需要用户激活的流程）**
```
Options 打开 → probe() 列出候选语言对 × 4 种可用性
  → 用户点击"下载 en→zh"（真实点击 = 激活）
  → Translator.create({..., monitor}) → downloadprogress → 进度条
  → 成功：模型落盘（浏览器级持久化）→ 广播 MODEL_READY
  → 失败：区分 NotAllowedError / 网络失败 / 存储不足 / 不支持
注意：有社区实测报告"一次手势只能触发一次下载"（C 级，由 §6.2 的 P8 复验），因此设计上按"每个语言对（含语言检测模型）各需一次独立点击"处理。
```

### 2.5 并发与生命周期处理

| 场景 | 处理 |
|---|---|
| SW 30s 空闲被终止 | 状态全部外置：设置→`storage`，缓存→IndexedDB，任务进度→CS 内存；SW 随时可冷启动恢复 |
| Popup 关闭 / 重开 | 任务不依赖 Popup；重开时 `page.state` 拉快照 |
| 重复点击"翻译" | CS 内 `status === 'running'` → 返回 `E_BUSY` + 进度，不重复建实例 |
| 重复点击"下载" | Options 内 `preparing` 集合去重 + 按钮 disabled |
| 页面导航 / 关闭 | CS 随页面销毁，实例随之释放；无需清理 SW |
| 同一语言对多实例 | 每标签每语言对一个实例，`Map<pairKey, Promise<Translator>>`；缓存 **Promise** 而非实例（天然防并发创建） |
| 恢复原文 | 断开 MutationObserver → 移除插入节点 → `destroy()` 实例 → 清空单元表；缓存保留 |
| 语言对不可用 | 不静默失败，UI 明示"该语言对当前设备不支持" |

---

## 3. 通信协议设计

### 3.1 传输选型

| 需求 | 选型 | 理由 |
|---|---|---|
| 短请求（缓存、设置、状态查询、触发） | `chrome.runtime.sendMessage` / `chrome.tabs.sendMessage` + 统一响应信封 | 自动唤醒 SW；请求-响应语义天然匹配 |
| 长任务进度（整页翻译） | `chrome.runtime.connect`（Port，从 CS 连到扩展页） | 避免高频消息反复唤醒 SW |
| 设置变更广播 | `chrome.storage.onChanged` | 系统级广播，无需自建订阅表 |
| 大块数据（缓存批量） | 分页请求（单次 ≤ 64 条 / ≤ 64 KB） | 消息体有上限，避免巨型 payload |

### 3.2 信封与响应

```jsonc
// 请求
{ "v": 1, "id": "cs-7f3a-12", "type": "cache.get", "ts": 1767225600000,
  "payload": { "src": "en", "tgt": "zh", "texts": ["..."] } }

// 响应（成功）
{ "v": 1, "id": "cs-7f3a-12", "ok": true, "data": { "hits": { "<hash>": "..." } } }

// 响应（失败）
{ "v": 1, "id": "cs-7f3a-12", "ok": false,
  "error": { "code": "NEED_USER_GESTURE", "message": "模型未下载，需在设置页点击下载",
             "retryable": true, "detail": { "pair": "en→zh" } } }
```

规则：
- `v` 为协议版本；未知版本 → `E_BAD_REQUEST`（不猜测兼容）。
- `id` 由发起方生成（`<ctx>-<seq>`），响应必须回填；超时（默认 10s，翻译 30s）后本地 reject 并记日志。
- `error.detail` 仅在调试模式（设置项）下展示，正常模式只展示 `message`。

### 3.3 消息类型表

**扩展页 / CS → SW**

| type | payload | data | 说明 |
|---|---|---|---|
| `settings.get` | `{}` | `Settings` | 冷启动读设置 |
| `settings.set` | `Partial<Settings>` | `Settings` | 校验后写入 |
| `cache.get` | `{src,tgt,texts:string[]}` | `{hits:Record<hash,string>}` | 批量查，未命中不返回键 |
| `cache.put` | `{src,tgt,entries:[{text,translation}]}` | `{stored:number}` | 异步、失败不影响翻译 |
| `cache.stats` | `{}` | `{entries,bytes,quota}` | Options 展示 |
| `cache.clear` | `{}` | `{cleared:number}` | 用户显式操作 |
| `log` | `{level,event,data}` | `{}` | 调试模式结构化日志（仅内存，不做遥测） |

**SW → CS**

| type | payload | data | 说明 |
|---|---|---|---|
| `page.start` | `{src,tgt,options}` | `{state}` 或 `E_BUSY` | 幂等 |
| `page.restore` | `{}` | `{restored:number}` | 移除插入节点 |
| `page.state` | `{}` | `PageState` | 快照：`idle\|running\|paused\|done\|error` + 进度 + 统计 |
| `selection.translate` | `{text, sourceLang?}` | `{state}` | 右键菜单触发 |

**CS → 扩展页（Port 事件）**

| event | data |
|---|---|
| `page.progress` | `{done,total,phase:'collect'\|'cache'\|'translate'\|'render', chars, etaMs?}` |
| `page.done` | `{units, chars, cacheHits, elapsedMs}` |
| `page.error` | `{code, message, unitIndex}` |

### 3.4 `PageState` 与 `Settings`

```ts
type PageState = {
  status: 'idle' | 'running' | 'paused' | 'done' | 'error';
  pair: { src: string; tgt: string };
  progress: { done: number; total: number; chars: number };
  stats?: { units: number; cacheHits: number; elapsedMs: number };
  error?: { code: string; message: string };
};

type Settings = {
  version: 1;
  targetLang: string;            // 默认 'zh-Hans'（内部规范化为 'zh'）
  sourceLang: 'auto' | string;   // 默认 'auto'
  theme: 'auto' | 'light' | 'dark';
  dynamicContent: boolean;       // 是否处理动态新增内容，默认 true（有预算上限）
  cache: { enabled: boolean; maxEntries: number; maxBytes: number };
  debug: boolean;
};
```

### 3.5 错误码

| code | 触发条件 | 用户可见文案方向 | retryable |
|---|---|---|---|
| `E_UNSUPPORTED` | 现代/旧版 API 通道都不可用 | 需 Chrome 128+ 桌面版（138+ 原生 API） | ✗ |
| `E_INSECURE_CONTEXT` | 页面为 http:// | 该页面不支持本地翻译 | ✗ |
| `E_PAIR_UNAVAILABLE` | `availability() === 'unavailable'` | 该语言对不支持 | ✗ |
| `E_NEED_USER_GESTURE` | `create()` 抛 `NotAllowedError` | 去设置下载模型 | ✓（下载后） |
| `E_DOWNLOAD_FAILED` | 下载中途 reject | 网络/存储异常，稍后重试 | ✓ |
| `E_TRANSLATE_FAILED` | `translate()` reject | 翻译失败，可重试 | ✓ |
| `E_QUOTA_EXCEEDED` | 单块超出 `inputQuota` | 自动降块后仍失败才提示 | ✓（降块） |
| `E_RESTRICTED_PAGE` | `chrome://` / Web Store / PDF 等注入失败 | 该页面无法注入 | ✗ |
| `E_NO_SELECTION` | 无选区且无 `selectionText` | 请先选中文本 | ✗ |
| `E_BUSY` | 已有任务在跑 | 附带当前进度 | ✓ |
| `E_CANCELLED` | 用户取消 / 页面卸载 | — | ✓ |
| `E_BAD_REQUEST` | 类型未知 / schema 不符 / 发送方不合法 | 静默 + 调试日志 | ✗ |
| `E_TIMEOUT` | 请求超时 | 超时，请重试 | ✓ |
| `E_INTERNAL` | 未分类异常 | 未知错误（详情见调试模式） | ✓ |

### 3.6 安全校验（每个入口都做，不可省略）

1. **类型白名单**：`type` 必须命中 §3.3 表，否则丢弃并 `log`。
2. **schema 校验**：逐字段校验类型 / 长度（`text ≤ 8000`、`texts.length ≤ 64`、`payload ≤ 64 KB`）；拒绝额外字段。
3. **发送方校验**：
   - SW 侧：`sender.id === chrome.runtime.id`；对 `page.*` 只接受来自**扩展页面**的消息（`sender.url` 以 `chrome-extension://<id>/` 开头），不接受网页直接发来的消息。
   - CS 侧：只接受 `sender.id === chrome.runtime.id` 且 `sender.tab` 存在（来自 SW/扩展页）。
4. **不信任模型输出**：译文一律用 `textContent` / `createTextNode` 写入。**禁止** `innerHTML`、`insertAdjacentHTML`、`document.write`、`eval`、`new Function`（规范 §6.1 明确警告输出可能含 HTML 标记）。
5. **不做远程代码**：无 CDN、无动态 `import()`、无 `web_accessible_resources` 暴露给网页。
6. **限流**：CS 侧同一 pair 的 `translate` 队列串行 + 最大排队长度（如 500 单元）；SW 侧缓存写合并（debounce 200ms）。

---

## 4. 目录结构与最小权限清单

### 4.1 目录结构（v0.1，无构建步骤）

```
ChromeLocalTranslator/
├─ manifest.json                 # MV3，零 host_permissions
├─ README.md  LICENSE  PRIVACY.md  CHANGELOG.md
├─ docs/
│  └─ PHASE0-DESIGN.md           # 本文档
├─ src/
│  ├─ background/
│  │  ├─ service-worker.js       # 入口：onInstalled / onMessage / onClicked
│  │  ├─ router.js               # 类型分发 + 信封 + 错误封装
│  │  ├─ menus.js                # contextMenus 创建/更新
│  │  ├─ injector.js             # scripting.executeScript 幂等注入
│  │  ├─ settings.js             # 默认值/校验/迁移
│  │  └─ cache/
│  │     ├─ idb.js               # 极简 IndexedDB 封装（open/upgrade/tx）
│  │     └─ cache-store.js       # get/put/LRU/clear/stats
│  ├─ content/
│  │  ├─ content.js              # 引导：消息绑定、单例守卫
│  │  ├─ engine/
│  │  │  ├─ engine.js            # EngineHost 门面 + 实例池
│  │  │  ├─ queue.js             # 串行队列 / 取消 / 超时
│  │  │  ├─ detector.js          # 语言检测 + 阈值策略
│  │  │  ├─ lang.js              # BCP47 规范化与映射（zh-Hans→zh 等）
│  │  │  └─ errors.js            # 原生错误 → 错误码归一化
│  │  ├─ page/
│  │  │  ├─ dom-rules.js         # 纯函数：跳过/块识别/可插入性/URL 判定
│  │  │  ├─ collector.js         # TreeWalker → 翻译单元
│  │  │  ├─ page-translator.js   # 调度、插入、恢复、MutationObserver
│  │  │  └─ styles.js            # 注入 CSS（双语样式）
│  │  └─ selection/
│  │     └─ card.js              # Shadow DOM 浮层
│  ├─ ui/
│  │  ├─ popup/{popup.html,popup.js,popup.css}
│  │  └─ options/{options.html,options.js,options.css}
│  ├─ shared/
│  │  ├─ messages.js             # 类型常量 + 信封 + 校验器
│  │  ├─ constants.js            # 上限/阈值/超时集中管理
│  │  └─ log.js                  # 调试日志（内存环形缓冲）
│  └─ assets/icons/{16,32,48,128}.png
└─ tests/                        # Phase 6 引入，v0.1 不建
```

设计约束：**无打包器**（原生 ESM 直接加载）、**零依赖**、`shared/` 只放无副作用纯模块，便于后续直接上 Vitest。

### 4.2 权限清单（逐项理由）

```jsonc
{
  "manifest_version": 3,
  "minimum_chrome_version": "128",
  "permissions": ["contextMenus", "storage", "scripting", "activeTab"],
  "host_permissions": [],
  "optional_permissions": [],
  "web_accessible_resources": []
}
```

| 权限 | 为什么必须 | 为什么不能更少 | 用户可见警告 |
|---|---|---|---|
| `contextMenus` | 划词翻译的触发方式（`contexts: ["selection"]`） | 快捷键/命令拿不到选中文本 | 无 |
| `storage` | 设置持久化 + `storage.onChanged` 广播 | 用 IndexedDB 存设置会失去跨上下文同步便利 | 无 |
| `scripting` | 按需注入 Content Script（`executeScript`） | 静态 `content_scripts` 会要求全站 host 权限 | 无（配合 activeTab） |
| `activeTab` | 点击图标/右键菜单时临时获得当前标签页的注入与 `tabs.sendMessage` 能力 | 替代 `host_permissions: ["<all_urls>"]` + `tabs` | "在您点击扩展时读取当前页面"（轻） |
| `offscreen` | **不申请** | v0.1 不用 offscreen（§1.4） | — |
| `tabs` | **不申请** | `tabs.query({active,currentWindow})` 只取 `id` 无需该权限；url 判断靠 activeTab | — |
| `unlimitedStorage` | **不申请** | 缓存自设上限（8 MB） | — |
| `host_permissions` | **空** | 全部走 activeTab 按需授权 | 安装时无"读取所有网站数据"警告 |

`activeTab` 的授予时机（官方行为，Phase 1 需验证）：点击扩展图标（打开 Popup）、点击右键菜单项、快捷键。→ 两条主流程（Popup 触发整页翻译、右键触发划词）都能获得授权，**不需要常驻全站权限**。

代价（写进 README）：
- 首次点击后需注入脚本（约 10–30 ms 延迟），注入用单例守卫避免重复。
- 用户**从未点击过扩展**的标签页不能翻译（符合"用户主动触发"的隐私立场）。
- 页面导航后 activeTab 失效，需再次点击（页面本就要重新翻译，语义一致）。

---

## 5. 整页翻译：DOM 难点与策略

### 5.1 总体原则

1. **原文零修改**：绝不 `textContent = 译文`、绝不替换文本节点。译文以**新节点**插入，原文 DOM 保持不变。
2. **能跳过就跳过**：无法安全处理的结构优先跳过（记录原因），而不是"尽力破坏"。
3. **幂等**：任何节点最多有一次翻译结果；重复触发返回 `E_BUSY` 而非叠加。
4. **可预算**：整页有硬预算（单元数 / 字符数 / 耗时），超预算即停并告知，避免卡死标签页。

### 5.2 翻译单元（Unit）的收集

**遍历**：`TreeWalker`（`NodeFilter.SHOW_TEXT`）+ 前置剪枝（遇到被排除的子树直接 `FILTER_REJECT`，不要逐节点过滤）。

**排除规则（标签级）**
- 脚本/样式：`SCRIPT` `STYLE` `NOSCRIPT` `TEMPLATE` `LINK` `META`
- 代码：`CODE` `PRE` `KBD` `SAMP` `VAR`
- 表单：`TEXTAREA` `INPUT` `SELECT` `OPTION` `BUTTON`（按钮文案默认不翻，避免破坏操作语义）
- 富媒体/矢量：`SVG` `MATH` `CANVAS` `VIDEO` `AUDIO` `IFRAME` `OBJECT` `EMBED`
- 扩展自身：带 `data-clt-*` 的节点（含我们插入的译文）

**排除规则（属性/语义级）**
- `translate="no"`、`class` 含 `notranslate`（遵循网页作者意图）
- `contenteditable`（编辑态，改了会和用户输入打架）
- `aria-hidden="true"` 或 `display:none` / `visibility:hidden`（用 `getComputedStyle`，**限制调用次数**：先剪枝，再对候选块批量判断）
- `white-space: pre`（保留空白语义，通常是代码/ASCII 图）

**排除规则（文本级，纯函数，便于单测）**
- 空 / 仅空白 / 仅标点 / 仅数字
- 纯 URL：`^(https?|ftp)://`、`^www\.`
- 邮箱、文件路径、哈希值、版本号（`^v?\d+(\.\d+)+$`）
- 无任何字母（`/\p{L}/u` 不命中 → 跳过）
- 已是目标语言（源语言 = 目标语言，或检测置信度判定为目标语言）

**单元抽象**
```ts
type Unit = {
  id: string;                // 页面内递增，用于幂等与调试
  anchor: Element;           // 插入基准块
  nodes: Text[];             // 归属该单元的叶子文本节点（同块内相邻合并）
  text: string;              // 合并后的原文（trim 后）
  mode: 'block' | 'inline';  // 块内无内联子元素 → block；否则 inline（逐文本节点）
};
```

**分块策略（对应官方"串行处理"限制）**

| 情况 | 策略 | 原因 |
|---|---|---|
| 块内**只有**文本子节点（`element.children.length === 0`） | 整块 1 个 unit（`mode:'block'`） | 一次调用最省时、上下文最完整、插入最安全 |
| 块内含**安全内联元素**（`a em strong b i span small sup sub mark cite q`） | 每个叶子文本节点 1 个 unit（`mode:'inline'`） | 译文作为独立块插入，绝不重排内联结构；保住链接与强调 |
| 块内含**危险结构**（`table` `ul/ol` 内嵌 `pre` `svg` `math` `input`） | 只处理该块直接文本子节点，其余跳过 | 无法保证结构完整 |
| 表格 | `td`/`th` 内单文本 → 翻；含嵌套表格 → 跳过 | 插入到单元格内合法 |
| 超长单块（> 1500 字符） | 按句子边界切分（`[.!?。！？]`），保序拼接 | 逼近 `inputQuota` 与模型上下文上限 |
| 超短文本（< 2 字符或 1 个词） | 跳过（划词场景除外） | 质量差、噪声大 |

### 5.3 译文插入

**插入点规则**（避免破坏 HTML 内容模型）

| 锚点标签 | 插入方式 | 说明 |
|---|---|---|
| `p` `h1..h6` `blockquote` `figcaption` `dt` `dd` `div` `section` `article` `aside` | 作为 **兄弟节点** 插到锚点后 | 语义最干净，恢复最简单 |
| `li` `td` `th` | 作为 **块级 `<span>`** 追加到锚点内末尾 | `li` 的兄弟是 `li`、`td` 的兄弟是 `td`，插兄弟会破坏表格/列表结构 |
| 其他（未知块） | 追加块级 `<span>` 到锚点内末尾 | 保守策略 |

**节点形态**
```html
<span data-clt="tr" data-clt-for="u12" data-clt-src="en" data-clt-tgt="zh"
      class="clt-tr" lang="zh">译文</span>
```
- 一律 `createElement` + `textContent`，**不用** `innerHTML`（模型输出不可信）。
- 样式通过注入 CSS（`<style>` 或 `adoptedStyleSheets`）：`display:block; white-space:pre-wrap; margin-block:2px 6px; opacity:.92; font-size:.98em;`；选择器统一加 `[data-clt]` 前缀降低与页面冲突概率（少用 `!important`）。
- 颜色继承锚点即可，不猜页面主题（比亮度启发式更稳）。

**防重复插入**
- 内存 `Map<Element, Unit>` + DOM 上 `data-clt-for` 双保险。
- 插入前检查 `anchor.nextElementSibling?.dataset?.cltFor === unit.id`，存在则跳过（应对框架重渲染导致的重复）。

### 5.4 恢复原文

```
page.restore:
  1. disconnect MutationObserver（先停，避免自身变更被当成新内容）
  2. document.querySelectorAll('[data-clt]') → 逐个 remove()
  3. 清理锚点上的内部标记
  4. 清空单元表 / destroy() 实例池 / 清空队列
  5. status = idle
```
因为**从未修改原文**，恢复是 O(n) 纯删除，不存在"还原错位"这类经典 bug。缓存**不清**（下次翻译直接命中）。

### 5.5 动态内容

| 项 | 策略 |
|---|---|
| 监听 | `MutationObserver` 只观察 `childList`（不观察 `characterData`，避免与站点输入框/动画打架），`subtree: true` |
| 过滤 | 回调只取 `addedNodes`，用同一套 `dom-rules` 剪枝；忽略 `[data-clt]` 节点 |
| 节流 | 300 ms debounce + 单轮处理上限（如 100 个新 unit），超出进入下一轮 |
| 预算 | 全页累计上限（默认 1500 units / 120k 字符）；达到后暂停并提示"已翻译主要部分" |
| 开关 | `settings.dynamicContent`，默认开；无限滚动站点可关 |
| 重渲染 | 框架（React/Vue）替换子树会导致插入节点消失：可接受降级（不重复翻译、不报错），用户可再点一次补齐 |
| SPA 路由 | 监听 `popstate` + 包裹 `history.pushState/replaceState`（仅通知，不拦截行为）→ 视为新页面，重置状态 |

### 5.6 性能与配额保护

- **串行队列**（官方明确翻译串行）：并发度 = 1；不要 `Promise.all` 打一堆请求，只会互相阻塞并放大内存。
- **可视区优先**：`IntersectionObserver` 先翻视口内单元，滚动后再补；首屏感知速度显著提升。
- **让出主线程**：每批（如 20 个 unit）后 `await new Promise(r => setTimeout(r, 0))` 或 `requestIdleCallback`。
- **缓存优先**：先批量查缓存，命中项**不入队列**（长页二次访问几乎瞬时）。
- **配额**：`measureInputUsage` 超 `inputQuota` 时按句子再切；仍超则跳过并计入 `skipped`。
- **取消**：每个 `translate` 传 `AbortSignal`；`page.cancel` / 页面卸载 / 恢复原文时 abort。
- **结束文案**："已翻译 X 段，跳过 Y 段（代码/公式/不支持结构）"，让用户理解"没翻全"不是 bug。

### 5.7 划词浮层的 DOM 注意事项

- 宿主 `<div id="clt-root">` + **Shadow DOM**（推荐 `mode:'open'`，便于调试）+ `:host{all:initial}`，彻底隔离页面 CSS。
- `position:fixed` + 依据 `range.getBoundingClientRect()` 定位；空间不足自动翻转（下→上），贴边收敛。
- 事件只在卡片内部监听（`pointerdown` 上 `stopPropagation`），**不给 `document` 加捕获监听**，不 `preventDefault`，不阻断页面原有事件。
- 关闭：× 按钮、`Esc`（仅卡片聚焦时）、可选滚动阈值自动收起。
- 复制：`navigator.clipboard.writeText`（需页面聚焦；失败降级提示手动选中）。

---

## 6. 测试方案

### 6.1 分层策略

| 层 | 手段 | 覆盖对象 | 何时引入 |
|---|---|---|---|
| 纯函数单测 | Vitest（jsdom 环境，零运行时依赖） | `dom-rules` / `lang` / 消息校验器 / 队列 / LRU | Phase 4–5（`dom-rules` 先写先测） |
| 集成（mock 引擎） | Vitest + 假 `Translator` 全局 | `page-translator` 全流程：收集→调度→插入→恢复 | Phase 4 末 |
| 端到端 | Playwright + `--load-extension`（`channel:'chromium'`） | 注入、消息、Popup 交互、恢复原文 | Phase 6 |
| **AI 真机手测** | 真实 Chrome 138+ 桌面版 | 模型下载、真实译文质量、上下文可用性 | **Phase 2 起，每阶段必做** |

> ⚠️ 关键认知：Playwright 自带 Chromium **不含**内置 AI 模型，`Translator` 不存在。e2e 必须**注入 mock `Translator`**（`addInitScript`），真实 AI 路径只能靠真机手测清单。这点要在 Phase 6 之前就想清楚，否则会写出"永远跳过"的假测试。

### 6.2 Phase 2 探针（第一件事，先于任何 UI）

在真实 Chrome 里逐条跑，结果回填到 `docs/ARCHITECTURE.md` 的"实测记录"：

| # | 上下文 | 探针 | 期望 | 若不符 |
|---|---|---|---|---|
| P1 | HTTPS 页面控制台 | `'Translator' in self`；`await Translator.availability({sourceLanguage:'en',targetLanguage:'zh'})` | `true` / `available\|downloadable` | 记录，降级提示 |
| P2 | 扩展 Options 页控制台 | 同上 | 同上 | 阻断，重新设计承载层 |
| P3 | http:// 页面控制台 | `'Translator' in self` | `false`（预期） | 记录 |
| P4 | MV3 SW（SW DevTools） | `'Translator' in self` | `false`（规范预期） | **仅记录，不改架构** |
| P5 | 页面内 Content Script | 同上 | `true` | 若 `false` → 引擎迁 Options + 页面桥接 |
| P6 | Options 页 | 首次 `create()`（`downloadable`）且无点击 | 抛 `NotAllowedError` | 确认激活机制 |
| P7 | 普通页面 | 下载完成后 `create()`（无手势） | 成功 | 若失败 → 所有翻译须经扩展页面中转 |
| P8 | Options 页 | 一次点击内连续 `create()` 两个不同语言对 | 第二个可能失败 | 确认"一对一下载" |
| P9 | `chrome://on-device-internals` | 查看模型状态与体积 | 可见 | 作为排障入口写进文档 |

### 6.3 各阶段关键验证点

| 阶段 | 必测项 |
|---|---|
| Phase 1 骨架 | `chrome://extensions` 加载无错误；SW 唤醒/休眠后 `onMessage` 仍工作；Popup 打开/关闭；注入幂等（连点 3 次只有 1 个 CS 实例）；`contextMenus` 只在 `selection` 上下文出现 |
| Phase 2 引擎 | 4 种 availability 分支；下载进度单调递增至 1；断网下载失败被捕获；`NotAllowedError` 正确映射为 `E_NEED_USER_GESTURE`；重复点击不产生并发下载；`destroy()` 后调用被拦截；超长文本触发分块 |
| Phase 3 划词 | 卡片定位（四角/贴边/滚动）；复制成功与失败；`Esc` 关闭；卡片不遮挡选区；页面自身 `click`/`selectionchange` 未被破坏；无选区提示；`input`/`textarea` 内选中行为明确；长文本卡片可滚动 |
| Phase 4 整页 | 代码块/行内代码/`pre` 未被翻译；`script/style` 未被动；表格结构完好；列表项插入位置正确；双语样式不破版；二次点击返回 `E_BUSY`；恢复原文后 DOM 与翻译前 `outerHTML` 一致（快照对比）；长页（如 MDN 长文）不卡顿、可中断；SPA 路由切换后状态正确 |
| Phase 5 缓存/设置 | 命中率统计正确；同文本不同语言对不串；清理后重新翻译；达上限触发 LRU 且不报错；设置变更即时生效（`onChanged`）；调试开关只影响信息展示 |
| Phase 6 发布 | 权限清单与 `PRIVACY.md` 一致；无 `eval`/内联脚本/远程请求（用 `chrome://net-export` 验证零请求）；CSP 无放宽；README 文案符合 §1.6；商店素材与截图 |

### 6.4 异常用例矩阵（回归必跑）

| # | 场景 | 期望行为 |
|---|---|---|
| A1 | Firefox / Safari | Popup 显示"不支持"，翻译按钮禁用，无未捕获异常 |
| A2 | 语言对 `unavailable` | 明确提示"该语言对不支持"，建议换目标语言 |
| A3 | 移动端 Chrome | 同上（桌面限定） |
| A4 | 模型未下载 + 无手势 | `E_NEED_USER_GESTURE` + 一键跳设置 |
| A5 | 下载中断网 | `E_DOWNLOAD_FAILED`，可重试，不残留半初始化状态 |
| A6 | 磁盘 < 10 GB / 45 天未用导致模型被移除 | 表现为 `downloadable` → 引导重新下载，不崩溃 |
| A7 | `chrome://settings`、Web Store、PDF | `E_RESTRICTED_PAGE` + 友好文案 |
| A8 | http:// 页面 | `E_INSECURE_CONTEXT`，说明原因（不静默失败） |
| A9 | 空选区 / 纯空白 | `E_NO_SELECTION` |
| A10 | 连续点击"翻译页面" | `E_BUSY` + 当前进度，不重复启动 |
| A11 | 翻译中点"恢复原文" | 队列 abort，已插入节点被移除，status=idle |
| A12 | 翻译中刷新页面 | 无残留（CS 随页面销毁），不产生孤儿译文 |
| A13 | 单段超 `inputQuota` | 自动降块；仍失败则跳过并计入 skipped |
| A14 | 恶意/畸形消息（网页伪造 `postMessage`、错误 `type`） | `E_BAD_REQUEST`，记日志，无副作用 |
| A15 | 模型输出含 `<script>` 或 HTML | 纯文本显示，绝不执行 |
| A16 | 超长页面（1 万+ 节点） | 预算触发，首屏优先，UI 可响应，可取消 |
| A17 | 目标语言 = 页面语言 | 提示"已是目标语言，无需翻译"，不发请求 |
| A18 | 断网 + 模型已就绪 | 翻译正常（这也是隐私承诺的验证） |
| A19 | 无痕窗口 | v0.1 明确不支持（需 `incognito: split`），文档说明 |
| A20 | 页面 `Permissions-Policy: translator=()` | 归一化为 `E_UNSUPPORTED`，不白屏 |

---

## 7. 风险登记与 Phase 1 准入条件

### 7.1 风险清单

| 风险 | 影响 | 缓解 |
|---|---|---|
| SW 可用性存在规范/实现偏差 | 若依赖则随时失效 | 不依赖（§2.2）；探针 P4 只记录 |
| 语言对可用性被隐私策略伪装 | UI 误判"未下载" | 用 `NotAllowedError` 判定，不做硬门禁 |
| 首次下载必须手势、且"一次手势一次下载" | 首次体验差 | Options 做"语言包管理"面板，逐个显式下载 + 真实进度 |
| 翻译串行 + 大页 | 长页慢、像卡住 | 缓存优先 + 可视区优先 + 批次进度 + 硬预算 |
| 页面框架重渲染 | 译文节点消失/重复 | `data-clt-for` 幂等检查；允许降级，用户可重跑 |
| `zh-Hans` 不在支持列表 | 目标语言不可用 | `lang.js` 规范化 `zh-Hans → zh`，保留 UI 语义 |
| CWS 审核（权限/隐私） | 上架受阻 | 零 host 权限、零远程代码、`PRIVACY.md` 如实说明联网边界 |
| 无痕模式行为 | 用户困惑 | 文档明示，不申请 split 模式 |

### 7.2 Phase 1 准入条件（Definition of Ready）

- [ ] §6.2 的 P1–P9 已在本机跑过并回填结果（至少 P1/P2/P3/P5/P6/P7）。
- [ ] 确认本机 Chrome ≥ 128 桌面版（建议 138+），且 `chrome://on-device-internals` 中 `en→zh` 模型可下载。
- [ ] 确认目标语言内部用 `zh`（展示为"简体中文"）。
- [ ] 接受"Popup 不做模型下载、只做状态与跳转"的交互决策。
- [ ] 接受"零 host 权限 + activeTab 按需注入"的权限取舍（代价见 §4.2）。

### 7.3 明确不在 Phase 0 范围内的内容

- 任何 `manifest.json` / JS / HTML / CSS 实现（Phase 1 起）。
- UI Design Specification（颜色/字体/间距/组件/交互状态）——按约定在**进入 UI 开发阶段时基于 Apple Design Skill 单独产出**，届时再定 Popup 紧凑面板与浮层卡片的具体视觉规范。
- iframe / Shadow DOM 内部内容翻译、PDF 翻译、图片翻译、字幕翻译（v2 候选）。

---

## 附录 A：官方来源清单

| 主题 | 链接 |
|---|---|
| Translator API 指南 | https://developer.chrome.com/docs/ai/translator-api |
| Language Detector API 指南 | https://developer.chrome.com/docs/ai/language-detection |
| 内置 AI 入门（下载/用户激活/availability 枚举/平台要求） | https://developer.chrome.com/docs/ai/get-started |
| Translator / Language Detector 规范（IDL、权限策略、安全提示） | https://webmachinelearning.github.io/translation-api/ |
| `chrome.offscreen` 参考（Reason 枚举、生命周期、可用 API） | https://developer.chrome.com/docs/extensions/reference/api/offscreen |
| MDN `Translator` 接口 | https://developer.mozilla.org/en-US/docs/Web/API/Translator |
| 模型状态诊断面板 | `chrome://on-device-internals` |

## 附录 B：术语

- **sticky activation**：用户与页面发生过一次真实交互后持续为真的激活状态（`navigator.userActivation.isActive`）。
- **responsible document**：规范术语，指发起某能力调用的那个 `Document`；Worker 没有 Document，故无法承载 Permissions Policy 检查——这是"AI API 不进 Worker"的根因。
- **best-fit 匹配**：BCP 47 语言标签通过 `LookupMatchingLocaleByBestFit` 近似匹配（`zh-Hans` 可匹配到 `zh`）。
- **隔离世界**：Content Script 的 JS 执行环境，与页面共享 DOM、不共享变量。
