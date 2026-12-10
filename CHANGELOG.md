# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 的结构，版本号遵循语义化版本。

## [Unreleased]

（暂无）

## [1.1.0] — 2026-12-11

本次发布是**整页翻译与大页面稳定性**的一轮升级：参考 Google 桌面整页翻译重做送翻与写回，
新增视口懒加载、短句合并与推理调度器，并补齐多帧翻译、划词保护与可选的「页面语言自动提示」。

### Added

- **整句连译**：同一阅读块里的多个文本节点合并为一个整句送模型，节点之间用私有区占位符标记；译文回来后按标记切段写回原文本节点。`<a>`、`<strong>`、`<em>`、`<br>` 等内联元素原位保留，链接依旧可点，句子不再在标签处被拆成多次请求。
- `title`、`alt`、`aria-label`、`aria-placeholder`、`aria-roledescription`、`aria-valuetext` 进入翻译队列，与 Google 桌面翻译的属性取词列表一致；恢复原文、框架回写、动态内容补翻均覆盖属性。
- 跳过规则补齐 Google 的边界：`wbr`、`map`、`param`、`ruby`/`rt`/`rp`，以及 SVG/MathML 等非 HTML 命名空间。
- 新增「页面不是目标语言时自动打开面板」：在设置页显式同意可选站点授权后，导航完成时读取 `<html lang>`（缺失时用最多 300 字符正文样本），与目标语言不同且页面未翻译就通过 `chrome.action.openPopup()` 弹出面板；已是目标语言、已翻译、后台标签页与无法判断的页面不打扰。授权默认未授予，关闭开关会撤销 `optional_host_permissions`。
- 新增推理调度器 `src/content/engine/scheduler.js`：优先级（划词/用户 > 首屏 > 后台增量）、同文去重、按字符折算的令牌桶、调用方超时/取消；默认并发 1（上限 2），并发槽在底层推理真正结束后才释放。
- 整页首屏批次标记为 `visible`、懒加载与动态补翻标记为 `background`、划词标记为 `user`，用户主动操作永远排在后台增量前。
- 新增短句合并：相邻阅读区短段落合并为一次请求（≤4 段 / ≤600 字符），按私有区分隔符切回；结构异常自动退回逐段。统计新增 `mergeGroups / mergedUnits / mergeFallbacks`，Popup 显示「合并 n 段」。
- **多帧翻译**：设置开启 `translateIframes` 后逐帧注入并翻译可访问的 iframe，预算按可达帧数等分（每帧至少 1）；缺失模型列表跨帧合并去重，单帧失败不阻断其他帧；新增 `page.lang` 读取 DOM lang 供 Popup 展示。
- **划词保护模式**：`src/content/protect/protector.js` 在捕获阶段临时禁用点击/跳转/表单提交，保留右键翻译与划词；状态存在页面内，Popup 每次打开回读。
- **Popup / Options 完善**：当前页展示模式切换、缺失模型卡片与一键下载、页面语言展示；Options 增加缓存统计/上限/清空、模型批量下载与设置自动保存。

### Changed

- 混合语言段落按片段判定：整段同源才整句送翻；中文段里的英文链接只补翻链接，段落自身文字保持原样。
- 整句连译可命中页内记忆；跨会话缓存按片段保存，全部片段命中时拼回整句，避免重复推理。
- 模型弄丢/打乱分隔占位符时自动退回逐文本节点翻译，保证不会整段漏翻或写错位。

### Fixed

- `classifyText` 的 token 级规则（`..`、结尾 `域名/路径`）只作用于不含空白的单个 token，修复「以裸域名结尾或含省略号的长段落被整段判成 path 而不翻」。
- 长段落按块保护 token：某一块占位符被模型改坏时只对该块做一次无占位重译（`diag.token-retry`），不再让整段 1000+ 字符正文一起消失。
- 调度器的并发槽只在底层推理真正结束后释放，修复「调用方超时后下一个请求与仍在推理的模型重叠」。

## [1.0.3] — 2026-12-05

本次发布的主题是**「真站可用性与可观测性」**：补齐 Chrome 版本兼容、整页翻译诊断、多语言/多站点适配与输入框提示翻译，让"划词能翻但整页没反应"变成可定位、可解释的问题。

### Added

- 新增内置 AI API 抽象层 `src/content/engine/api.js`：同时支持 Chrome 138+ 全局 `Translator` / `LanguageDetector` 与 128–137 实验版 `window.ai` 通道，统一 availability、create、translate/detect、destroy、进度、错误与流式块语义。
- Options 新增「管理语言」按钮，直接打开 `chrome://on-device-translation-internals/`；该用途无需额外申请 `tabs` 权限。
- 整页翻译新增分阶段诊断：`[CLT:DIAG] collect / resolve / batch / apply / finish / fatal` 与 `html[data-clt-diag]`，控制台一行即可读取最后一帧；`diag.collect` 输出 `units / chars / fallbackUsed / skips / frames`，`diag.apply` 输出未落地与批次失败计数。
- 整页翻译支持 `<input>` / `<textarea>` 的 `placeholder` 属性：跳过密码框、纯数字/符号、日期格式模板与空白；翻译只改属性，不动 `value`、事件或 DOM 结构。
- `CLT.LANGUAGES` 新增 `Bahasa Indonesia (id)`；Options/Popup 下拉、设置校验、SW 路由校验与模型下载面板自动获得该语言。
- 整页自动源语言优先读取 `<html lang>` / 最近 `[lang]`；无 `lang` 时才回退到语言检测模型。手动指定源语言始终优先。

### Changed

- `minimum_chrome_version` 调整为 `128`（128+ 安装，138+ 原生 API，128–137 实验 API 兜底）。
- 整页调度重构为分批队列：每批 ≤20 单元 / ≤1000 字符，批间并发 3，单批 30s 超时且失败隔离；检测阶段 15s 超时，首帧状态立即返回，避免 Popup 轮询超时造成"毫无反应"。
- 文本收集支持 `open` Shadow DOM、文本节点兜底收集与布局启发式误杀恢复；`apply` 未落地不再虚报成功。
- Popup 统计新增「批次失败 / 未落地 / 逐段识别 / 识别回退 / 输入框提示」。

### Fixed

- 修复 Tokopedia 等电商 SPA 首屏英文导航词把整页源语言误判为 `en` 的问题：取样优先长正文，且自动模式按 `lang` 逐段判定。
- 修复 0 单元时直接报 `no-units`：常规收集为空会启用文本节点兜底，并把跳过原因写入诊断。
- 修复 SPA 框架重绘覆盖译文：`MutationObserver` 覆盖 `characterData` 与 `placeholder` 属性，只把"原文 → 我们写过的译文"贴回，不覆盖框架/用户的新内容。
- 修复节点在推理期间被替换导致译文未落地：按原文在同一父元素内重新绑定 `Text` 节点；`restore()` 同时还原文本与 `placeholder`。
- 修复低置信度/模型未下载提示无解：提示指向设置页「翻译偏好」与「语言模型」具体区块；`availability()=unavailable` 归为设备不支持语言对，浏览器能力缺失仍归为不支持。

## [1.0.2] — 2026-12-04

本次发布的主题是**「动态内容」**：1.0.1 里沉浸式模式在懒加载/无限滚动页面上会"漏翻"或"退化成双语"，本次把动态补翻这条链路上的四个缺陷一次修完。

### Fixed

- **动态内容"有时候"不翻译**，四个独立成因一并修掉：
  1. **全文重扫 + 预算窗口被旧内容吃光**（主因）：旧实现每次变更都 `collect(document.body, { maxUnits: remaining })`，而沉浸式原地替换**不留任何标记**，已翻译段落会被重新收集并占满窗口——新内容通常在页面底部，永远轮不到。改为**只扫描变更子树**（`dynamicRoots` 队列，含祖先/后代去重与数量上限）。
  2. **主流程运行期间的新增被丢弃**：`translateDynamic()` 在 `status !== done/paused` 时直接 `return` 且不重试。改为挂起（`dynamicPending`），由 `finish()` 结束后补翻。
  3. **只追加文本节点的更新被忽略**：旧实现 `if (node.nodeType !== 1) continue`，而框架常用 `el.textContent = '...'` 更新内容（addedNodes 里只有 Text）。现在文本节点会取其 `parentElement` 作为变更根。
  4. **动态预算被空转消耗**：被跳过（已翻译/同语言）的单元也会 `dynamicUnits += 1`，200 次配额被 no-op 吃光。改为只统计真正处理过的单元；配额耗尽时置 `note = 'dynamic-budget'` 并打日志，不再静默。

- **沉浸式模式下动态新增内容仍按双语插入**：`translateDynamic()` 调用 collector 时没有传 `mode`，collector 回落到默认的 `bilingual`，于是首屏是沉浸式、后续滚动加载出来的内容却冒出 `.clt-tr` 块——同一页出现两种渲染形态。
  改为透传 `this.mode`；顺带把 `fresh` 过滤里的 `unit.el` 加上空值保护（原地替换单元的 `el` 理论上可能为空，缺保护会在动态路径抛错中断）。

## [1.0.1] — 2026-12-04

本次发布的主题是**「同一段内容只用一种呈现方式」**：整页翻译不再因为取样判定就整页放弃，控件区与阅读区也终于有了两套明确的渲染策略可选。

### Added

**两种整页展示模式（`bilingual` / `immersive`）**

- `bilingual`（默认）：阅读区保留原文 + 插入译文节点，控件区原地替换——与 1.0.0 行为一致。
- `immersive`：阅读区改为**就地替换文本节点**，控件区行为不变。原文快照保存在内容脚本内存的 `Map<Text, {original, applied}>` 里，不写页面 origin 的 storage（否则等于污染被翻译站点）。
- 沉浸式下含内联元素的段落（链接、强调、`<br>`）退化为**逐文本节点**替换，保住标记结构与链接可点性；纯文本段落仍整段送翻，翻译质量不降。
- Options 新增「默认展示模式」，持久化到 `chrome.storage`；Popup 新增双语/沉浸切换，**只作用于当前页**，不覆盖默认设置。
- 已翻译或正在翻译时切换：以 `restart` 重新触发，先完整恢复（文本 + 节点 + 标记）再按新模式重应用；memo/IndexedDB 命中使切换接近瞬时。
- `PageState` 增加 `mode` 字段，重开 Popup 时控件与页面实际模式对齐。

**发布审计新增「设置链路一致性」检查**

- `DEFAULT_SETTINGS` / `settings.js` 校验器 / Options 表单三处静态交叉核对：设置项没暴露在表单、或表单字段缺校验器（改动会被静默丢弃）都会 FAIL。

### Changed

**整页翻译改为「逐单元」判定语言**

- 此前只要取样判定「页面语言 == 目标语言」，整页立即结束（提示「页面语言已是目标语言，无需翻译」），夹在中间的外语段落永远不会被翻译。
- 现在只有**每一段**都已是目标语言才整页跳过（快路径，不加载模型）；否则逐段判定：文字占比/文字种类能判的直接判，判不出的只对「页面语言恰好等于目标语言」的少数外语段调用检测器（按文本缓存，同一段只判一次）。
- 每段使用**自己的源语言**翻译，因此中英混排页面能同时处理两个方向；取样本时跳过已是目标语言的段落，避免中文样本把混排页面判成「整页中文」。

**整组渲染策略补强**

- 同一行里只要有一个结构复杂的单元格（单元格内再套块级容器、`li` 内嵌子列表），整组就降级为双语插入，并把「只用双语」的要求向下传递。此前这种情况会退回逐元素判定，于是同一行出现「这一格插节点、那一格改文本」的混搭。

### Fixed

- **设置页「默认展示模式」改完不保存**：Options 的持久化监听原是一个手写数组 `[ui.source, ui.target, ui.dynamic, ui.debug]`，新增的 `defaultMode` 下拉没加进去——单独改它不触发任何写入（改别的字段时才被顺带写进去，表现为「时好时坏」）。改为遍历 `ui` 表按控件类型自动绑定（`SELECT` / `INPUT`，模型面板的两个下拉显式排除），以后新增设置字段不可能再漏。
- **切换模式后译文丢失（并发缺陷）**：新增 `runToken` 代际控制。旧 run 在 `await` 之后若代际不符直接退出，不再写统计、不再 `finish()`——此前旧 run 的 `finish()` 会把新 run 顶掉，页面停在未翻译状态且统计全为 0。该缺陷同样影响「翻译中重复点击」「翻译中恢复原文」。
- **「无法可靠识别源语言」不再是死路**：原降级阶梯只有「可靠检测 → 纯 ASCII 判 en → 报错」三级，非 ASCII 文本只要置信度低就失败。现补成六级：
  1. 文本本身已是目标语言 → 直接跳过（不碰检测模型）；
  2. 高置信度检测；
  3. 纯 ASCII → `en`；
  4. **按文字种类判**（假名→`ja`、谚文→`ko`、汉字→`zh`、希腊/希伯来/阿拉伯/泰/天城文各自唯一；西里尔与拉丁不猜，避免 ru/uk、en/de 混淆）；
  5. 文本 ≥ 20 字符时采信模型首选（短文本的置信度没有参考价值）；
  6. 仍判不出（如 4 个字符的 `café`）才报错，并给出「手动指定源语言」按钮（错误详情带 `reason: 'unreliable-source'`）。
- **同一行/同一列表的模式不再混用**：表格一行、一个 `ul`/`ol`/`dl`、一条横向卡片行，先整组投票再统一产出单元。投票规则：组内有控件/短标签 → 全组原地替换；全组都是短文本（≤60 字符且 ≤10 词）→ 全组原地替换；只要有一项是正文 → 全组双语插入（优先保留原文）。
- **已是目标语言的段落不再进模型**：页面级判定只看样本，混合语言页面里本来就是中文的段落会被送进 `en→zh` 模型「再创作」一遍。现在逐段按目标文字占比（≥20%）兜底跳过，不调用模型、不写缓存，统计单列「已是目标语言 N 段」。
  局限：不区分简繁——目标为 `zh` 时繁体段落也会被跳过（宁可保留繁体，也不要让模型重写中文）。
- **短标识与元信息不再翻译**：新增 `filename` / `identifier` 两类过滤。
  - 文件名（`PRIVACY.md`、`eslint.config.js`）用扩展名白名单判定，不会把 `This is a file.` 误判；
  - 短标识（`zh-Hans`、`data-component`、`relative-time`、`UTF-8`）——单 token、含分隔符、无空格，属于标识符而非自然语言；
  - `<relative-time>` 自定义元素整棵跳过。
- **恢复原文的可验证性**：`restore()` 同时清理「原地替换的 `nodeValue`」与「插入的 `.clt-tr` 节点」，并额外按类名兜底（防止页面框架剥掉 `data-clt` 属性）；返回前记录 `lastRestore = {removed, restoredText, skippedText}` 并打印日志，便于核对是否留下半截译文。

### 自检

- 6 套无浏览器冒烟测试共 **354 项** + 发布审计 **13 项**，全部通过（CI 在每次 push/PR 运行同一套）。

## [1.0.0] — 2026-12-04

首个正式版。基于 Chrome 内置 `Translator` / `LanguageDetector`，桌面版 Chrome 138+。

### Added

**引擎层**
- 可用性探测：`available` / `downloadable` / `downloading` / `unavailable` 全分支处理，环境不支持与 http 页面单独归类。
- 模型准备：带 `monitor` 的真实下载进度（0–1），明确区分「需要用户手势」与「下载失败」。
- 实例复用：同一语言对只有一个创建中的 Promise，杜绝重复下载与并发冲突。
- 串行翻译队列：并发度 1，`AbortSignal` 取消，调用方超时不会破坏串行链。
- 语言标签规范化：`zh-Hans → zh`、`zh-TW → zh-Hant`、`en-US → en`，不支持的语言提前拦截。

**划词翻译**
- 右键菜单触发，浮动卡片三态（加载 / 译文 / 错误）。
- 一键复制译文与"已复制"反馈；剪贴板不可用时提示手动选中（不申请 `clipboardWrite`）。
- 视口内自动翻转与贴边收敛（纯函数 `computePlacement`），长译文卡片内滚动，滚动时跟随选区。
- 连续划词去抖（400ms 同签名）、前次请求取消 + token 校验，避免结果覆盖与浮层闪烁。
- 会话内 8 条记忆，重复划词不再走引擎。

**整页双语对照**
- 块级单元遍历，跳过代码块、内联代码、`script/style`、`translate="no"`、`contenteditable`、隐藏节点、SVG/Math 与 URL/纯符号文本。
- 站点框架保护：`<nav>` / `<header>`（正文区域内的除外）、`role=navigation/banner/toolbar/menu/tablist/search`、`[popover]`、`role=tooltip`、Tooltip / VisuallyHidden / sr-only / KeybindingHint 类名、`data-component="IconButton|Button|ActionMenu.Button"` 整棵子树跳过。
- 横向布局保护：父容器是横向 flex/grid 时译文改为插入元素内部（不新增 flex item）；元素自身是横向 flex/grid（按钮组、工具栏、键值对）时直接不作为翻译单元。
- **控件区原地替换**：导航、菜单、按钮、面包屑、短标签改为直接写回 `Text.nodeValue`，不动外层 `<a>`/`<button>`/图标与事件监听，也不在横向行内插入块级节点；替换前保存 `{original, applied}` 快照，`restore()` 逐条还原（节点已失效或页面自行改过则跳过）。
- 短标签判定：块级文本 ≤4 词、≤48 字符且内部含链接/按钮时，自动降级为原地替换（覆盖面包屑、登录注册行、标签列表）。
- 修复：内联 `<style>` / `<script>` 文本会混入块级单元（导致 CSS 属性名被翻译）。取块文本时逐节点应用与收集阶段同一套跳过规则，并新增祖先链阻断 `hasBlockedAncestor()`。
- 修复：划词卡片永远停在「正在翻译…」。原因是 `.status` 自带 `display:flex`，会覆盖 `hidden` 属性依赖的 UA 样式（`[hidden]{display:none}`），导致加载态永远可见。显隐统一改走 `setHidden()`（同时写内联 `display:none`）并加 `[hidden]` 兜底规则。
- 加固：划词增加 30s 看门狗（超时强制切错误态）；页面内创建 `Translator` 实例增加 15s 超时（`CREATE_TIMEOUT_MS`，仅 translate 路径，下载路径不设超时），杜绝"永远转圈"。
- 非破坏性插入：原文一字不改，段落用兄弟节点、列表与表格单元格用内部块级节点。
- 一键恢复原文（纯删除 + 清标记，无还原错位）。
- 分批调度、每批让出主线程、可视区优先、1200 段 / 12 万字符硬预算。
- 超长段落按句子切分（≤900 字符）后串行翻译再拼接。
- 动态内容：`childList` 观察 + 400ms 去抖 + 200 段预算，并过滤自身插入节点避免自激。
- `<br>` 转为换行符，避免两行文本粘连（`textContent` 下 `<br>` 不产生字符）。
- 三次可诊断日志（收集数量 / 缓存命中 / 结束统计）。

**缓存**
- IndexedDB（扩展 origin）跨会话缓存，主键 `v1|源语言|目标语言|原文SHA-256`。
- 批量查询（按条数与字符数二维装箱，规避 64KB 消息上限）、写入合并、命中即刷新 LRU。
- 条目数为主 + 8 MB 体积上限，超限按 `lastUsedAt` 淘汰到 90%，用 `count()` 快路径避免频繁全表扫描。
- 缓存键带版本号，模型升级时旧译文自动失效；旧版本记录在维护扫描时清理。
- 读写失败一律降级为"未命中"，不影响翻译。

**设置面板**
- 环境检测、语言对模型状态矩阵、真实下载进度、引擎统计。
- 翻译偏好（源/目标语言、动态内容、缓存开关与上限、调试模式）。
- 缓存统计（条数 / 体积 / 语言对数 / 使用率）与一键清空。

**工程**
- 无构建步骤、零运行时依赖、零 `host_permissions`，全部使用经典脚本 + `globalThis.CLT` 命名空间。
- 6 套无浏览器冒烟测试（231 项）与 1 套发布前审计脚本（权限/隐私/危险 API/资源完整性）。
- `docs/PHASE0-DESIGN.md`（技术调研与架构决策）、`docs/TEST-MATRIX.md`（测试矩阵）、`PRIVACY.md`。

### Known limitations

- 仅桌面版 Chrome 138+；移动端与 Firefox/Safari 不支持。
- 不处理 iframe 与 Shadow DOM 内部内容；PDF 阅读器与 `chrome://` 等受限页面不可注入。
- 无痕模式不支持。
- 已翻译页面再次翻译会先恢复再重译（幂等，但有重建开销）。

[1.1.0]: https://github.com/xiaoeyv/ChromeLocalTranslator/releases/tag/v1.1.0
[1.0.3]: https://github.com/xiaoeyv/ChromeLocalTranslator/releases/tag/v1.0.3
[1.0.2]: https://github.com/xiaoeyv/ChromeLocalTranslator/releases/tag/v1.0.2
[1.0.1]: https://github.com/xiaoeyv/ChromeLocalTranslator/releases/tag/v1.0.1
[1.0.0]: https://github.com/xiaoeyv/ChromeLocalTranslator/releases/tag/v1.0.0
