# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 的结构，版本号遵循语义化版本。

## [Unreleased]

### Changed

- **品牌适配**：Chrome Web Store 展示名称改为 `Xlate-X`（项目名称仍为 `ChromeLocalTranslator`；GitHub 仓库随后重命名为 `Xlate-X`）；manifest 的 `name` / `short_name` / `action.default_title`、Popup、Options、划词浮层与右键菜单统一使用新展示名称；README 与 PRIVACY 增加项目名/产品名映射说明。
- **仓库地址迁移**：GitHub 仓库由 `ChromeLocalTranslator` 重命名为 `Xlate-X`，同步更新 README CI 徽章与 CHANGELOG 发布链接等仓库地址引用；内部标识符、产物文件名与历史文档保持不变。
- **最低 Chrome 版本提升至 138**：`minimum_chrome_version` 由 128 调整为 138；移除 Chrome 128–137 的实验版 `window.ai` 兼容通道及 `capabilities()` / `canTranslate()` 旧分支，仅使用官方全局 `Translator` / `LanguageDetector` 的 `availability()` / `create()`；保留 API 能力检测与模型下载失败、用户手势、语言对不支持、取消等异常处理。
- **隐私文案与文档修正**：准确区分扩展自身不包含网络请求代码与 Chrome 浏览器自身模型下载行为；明确整页翻译只读取 `title` / `alt` / `placeholder` / `aria-*` 等 DOM 属性而不读取输入框用户输入的 `value`；明确缓存保存原文前 80 字符预览（原文不超过 80 字符时即完整原文）；补充当前标签页 URL 的本地判断用途、可选 iframe 翻译与自动提示授权说明。

## [1.2.1] — 2026-12-18

### Added

- 设置页可调整整页翻译段落上限，字符预算与动态内容预算同步调整。
- 设置保存结果改为在页面顶部显示 Toast。

## [1.2.0] — 2026-12-16

### Added

- Popup 精简：主界面只保留「翻译当前页面 / 恢复原文」两个按钮与状态行；语言对、展示模式、划词保护开关和「偏好设置与模型管理」入口统一收进右上角三点菜单，原来的独立设置齿轮按钮合并进菜单避免重复入口；移除环境检测卡片、页脚版本号与冗长统计明细，缺失模型卡片仍按需显示。宽度由 320px 收窄到 300px，收起时高度约 140px，不再遮挡页面视野。
- Options「推理限流」设置：可开关令牌桶限流、调整每秒补充令牌（2–32，1 令牌约 250 字符）与令牌桶容量（4–64）。设置保存后经 SW 随 `page.start` / 右键划词请求下发到内容脚本，调度器支持运行时 `configure()`：容量调小会截断排队任务 cost 避免死等、修改速率会立即重排等待中的任务、关闭限流后后台任务不再等令牌（划词始终最高优先级）。Options 统计栏同时显示当前令牌、补充速率或限流关闭状态。

本轮修两条链路：一是「动态新增/变更内容」——页面用框架改写文字、改属性、往已翻译容器里
追加内容时，旧实现经常既不补翻、也不清理过期译文，表现为「新内容永远是英文」或
「翻译过的段落被改回原文后再也不翻」；二是「推理调度与批次队列」——批次超时后仍继续
推理的僵尸批次、取消队头任务后后续小任务白等、已中止任务仍参与同文去重、用户划词被
后台令牌桶卡住等问题。

### Fixed

- `characterData` 只认「写回原文」一种情况：框架把已翻译的文本节点整段换成新文字时，旧快照仍在 `replacedTexts` 里，新内容既不会被翻译、`restore()` 也不会还原。现在只要新值既不等于原文也不等于译文，就清掉旧快照并把父元素（Shadow DOM 则用宿主）登记为动态根。
- `attributes` 同理：可翻译属性被写成新值（或新增属性）时清掉旧记录并重翻，不再因为「这条属性有快照」而被直接过滤。
- 双语模式下已打 `data-clt-state` 的块，自身文字被整块改写时不再被当成「已翻译」跳过：现在按块记录原文快照（`blockTexts`），内容一变就删掉旧 `.clt-tr`、清状态标记再重翻。
- 沉浸式下对父容器重扫时，已翻译的文本节点不再占用 `maxChars` 窗口（收集阶段用 `isSkipped` 提前滤掉），末尾新追加的段落不会再被前面成百上千段旧译文挤出预算。
- `translateDynamic()` 增加并发锁：并发触发只执行一路，不再重复推进 `dynamicUnits`/`total`/`processed`；与 `flushLazyQueue()` 互不抢占引擎，任意一方结束时都会唤醒另一方。
- 动态补翻结束（含异常退出）时补一次 `flushWrites()`：不足 10 条的动态译文也会落进跨会话缓存；遇到致命错误改为 `fail()` 并断开观察器，不再静默吞掉。
- `no-units` / `same-language` 早退也注入译文样式；页面随后渲染出正文时，自动模式会补做一次 `detector.resolveSource()` 并回填页面源语言，不再把整批新内容当「已是目标语言」跳过。
- 动态预算只对真正产出译文（推理或缓存命中）的单元计数，失败/缺模型/未落地的单元不再消耗配额。
- 动态根队列超限（`PAGE_DYNAMIC_MAX_ROOTS`）时改为合并到最近公共祖先，不再 `splice` 丢弃最早到达的节点。
- 动态内容里新建的开放 `shadowRoot` 会自动补挂 MutationObserver（`WeakSet` 去重）。
- 帧调度下译文在 rAF 前先打内存标记（`pendingApply`），避免同一元素在写入落盘前被重复收集；后台标签页 rAF 被挂起时，`FrameWriter` 改用 0ms 定时器继续推进，写入不再永久停滞。
- `LimitedQueue` 单批超时/外部取消时新建子 `AbortController` 并 `abort()`，把该 signal 传给 `taskFactory`；`runBatch` 及其 `translateUnit` / `translateGroup` / `translateText` 逐层检查，超时批次不再继续推理、写 DOM 或重复累加 `translated` / `processed`（消除 `processed > total` 的僵尸批次）。
- 调度器 `detach()` 取消排队中的队头大任务后立即 `bump()` 重算令牌与 `waitTimer`，后面已够令牌的小任务不再白等旧定时器。
- 已 `abort` 的在途任务立刻移出 `inFlight`，新到的同文请求不会再附着到它上面；`settle()` 删除共享表时也做身份校验，避免误删同键的新任务。
- `user` 优先级（划词）不再被后台整页翻译耗尽的令牌桶卡住：有空闲并发槽时允许预支（仍扣令牌、仍占槽），`visible` / `background` 的限速语义不变。
- 调用方超时改为从**真正开始推理**起算（排队等槽/等令牌不计入 `timeoutMs`），另加 `ENGINE_QUEUE_WAIT_TIMEOUT_MS` 总体兜底，排在长任务后面的批次不再「还没开始就超时」。
- 令牌桶改用 `performance.now()` 单调时钟，时钟回拨时重置基准，不再冻结。
- 短文本（< 250 字符）按比例折算负载单位（下限 0.2），沉浸式整页不再每条短文本都扣 1 个整单位，吞吐不再被压死在 8 条/秒。
- 整页批次配比改为「20 单元 / 1000 字符，批间并发 1，单批 45s」，与引擎串行推理和沉浸式单批最多 20 次推理的最坏耗时对齐。

### 懒加载卡片识别与翻译遗漏（电商信息流）

- 收集规则层不再用 `data-clt-state` 剪掉整棵子树：`shouldSkipAttributes` / `hasBlockedAncestor` 只把 `data-clt`（我们插入的译文节点）当硬跳过，`data-clt-state` 只是原文块的状态标记。已翻卡片内部追加的节点、被框架改写的文字都能收集到；是否重复翻译改由 `isSkipped`（`isUnitHandled` / `staleBlockOwner` / `blockTexts`）逐单元判定，整页收集时另用 `isForeignTranslatedBlock` 跳过上一次注入残留的已翻块。`runDynamicPass` 也不再临时摘掉根的标记，避免同一容器被反复重翻。
- `MutationObserver` 额外监听 `hidden` / `aria-hidden` / `popover` / `style` / `class`：折叠规格、Tab、抽屉、骨架屏这类「只切显隐、不增删节点」的懒加载内容现在会触发动态补翻。判定只在元素当前可见、确有内容、且直接子元素数量不超过 `PAGE_VISIBILITY_MAX_CHILDREN` 时登记变更根，已翻且文字未变的块不再重扫，hover 改类名不会引起整棵遍历。
- 懒加载待翻单元不再吞掉动态更新：同一元素只有一个单元且模式不变时，`text` / `node` / `nodes` / `runNodes` / `groupParts` / `lead` / `trail` / `nodeIndex` 一起同步；多单元冲突、模式变化（如 `inplace` → `inplace-run`）或已进批时，精确摘掉旧单元并同步 `lazyWaiting` / `lazyQueued`，交回本轮动态补翻处理。
- `inplace-run` 部分节点已翻、又追加新文本节点时不再整组跳过：只对尚未落地的片段走逐节点原地补翻，已翻片段保持不动。
- 动态补翻单轮字符窗口截断时，未收完的根会留回队列：目标语言跳过单元会记录跳过快照不再占窗口，确有译文落地或跳过进展时继续收集；仅发生懒加载分流时等懒加载完成后再接手，避免超预算容器死循环。
- 动态补翻新增的单元较多时按视口分流：屏内与页眉/导航预热单元立即翻译，屏外卡片挂回 `IntersectionObserver` 等滚动再翻；动态落盘复用 `makeBatches` + `planMergeGroups`（短句合并），信息流页面吞吐更高且不长时间占住 `dynamicRunning`。
- `peers` 之外的直接子元素（`display:contents` 包装层、非 `LI` 的说明项、横向容器里的非块级项）不再被整组逻辑吞掉，继续按原有规则下钻。
- 动态源语言解析优先采信 `<html lang>`（检测模型未就绪或短商品标题置信度低时不再停在 `auto`）；直挂 `ShadowRoot` 的文本节点经 `parentNode.host` 定位；自定义元素异步 `attachShadow` 时延迟补挂监听并把宿主登记为变更根，包装子树内的嵌套自定义元素会一并入队。
- 已翻双语块内部的文本改写/子元素追加会提升到块级统一重翻，先清理过期 `.clt-tr` 再收集新内容，不再被 `translatedBlockOwnerOf` 当成已处理跳过。
- 动态分流到懒加载的单元计入 `PAGE_DYNAMIC_MAX_UNITS` 预留并只在真正落地时计费；合并组按实际落地增量记账；沉浸式与动态补翻记录文本快照（`settledTexts`），hover/class/style 抖动不再反复登记已翻块。
- `commonAncestorOf` 按组合树回溯并跨 `ShadowRoot` 退回宿主；懒加载待翻单元同步时按 `attr` 匹配并复制，`title` / `aria-label` 等多属性不会互相覆盖。
- 已翻文本/属性快照在重新入队时校验当前值：节点离屏期间被框架改写后再插回 DOM（MutationObserver 收不到）也会丢弃旧快照并重新翻译，不再被 `replacedTexts` / `attributeTexts` 误判为已处理。
- 修复页面在 `<html translate="no">` / `<body translate="no">` 上声明页面级不翻译时动态补翻被整批阻断的问题（Tokopedia 的 `<html lang="id" translate="no">` 即属此类）：全页扫描曾靠文本兜底 `collectTextFallback` 意外绕过了文档根标记，因此表现为「首屏能翻、动态新增不翻、再点一次翻译又全翻」。现在 `translate="no"` / `.notranslate` 写在文档根时不再阻断用户主动触发的整页与动态翻译；普通后代元素上的同名标记仍按原语义跳过。
- 页面骨架先出现、数据返回后才 `attachShadow` 的自定义元素（首次扫描时已存在，或插入后超过一拍延迟队列才挂载的组件）此前完全收不到内部变更：现在会把尚未挂载 `shadowRoot` 的候选宿主登记进持久候选表，通过 `customElements.whenDefined`、观察器回调与仅读取候选宿主 `shadowRoot` 的轻量复查补挂监听，并把宿主登记为变更根补翻已渲染内容（诊断 `shadow-adopt`）。观察根提升到 `documentElement` 以覆盖 `<body>` 整体替换，记录 `head` 内节点变更会被忽略；ShadowRoot 直挂文本节点也能被收集并原地替换。
- `hidden` / `aria-hidden` / `popover` 这类语义化显隐切换不再受 `PAGE_VISIBILITY_MAX_CHILDREN` 限制，大列表/规格面板展开后仍会触发动态补翻；`class` / `style` 的 hover 抖动仍保留上限。

### 双语对照全局统一

- 双语对照模式下不再有部分区域走沉浸式原地替换：控件区（导航、菜单、按钮、面包屑）、短标签、全短表格行、叶子 `span`/`a`、块容器直接文本、ShadowRoot 直挂文本与兜底收集现在都保留原文并插入译文。阅读区/单元格/叶子元素插块级或内部译文（`sibling` / `inside`），没有独立块级宿主的文本节点插行内译文节点（新增 `inline` 模式，`<span class="clt-tr" data-clt-mode="inline">`，样式为 `display: inline` 紧贴原文）。
- 新增双语行内译文快照 `inlineTranslations`：支持动态去重与预算跳过（`isUnitHandled` / `markUnitSkipped`）、框架改写原文时清理过期译文并重翻、观察器删除行内译文后重新入队补回、`restore()` 统一移除并统计节点；诊断与统计新增 `inline` 计数，`inplace` 只会出现在沉浸式。
- 混合语言的整句片段与同语言块内的外语内联文本，在双语模式下同样走行内双语插入而不是覆盖原文；沉浸式路径（`emitInPlaceBlock` / `inplace-run` / `inplace-group` / 控件区原地替换）保持不变。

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

[1.2.1]: https://github.com/xiaoeyv/Xlate-X/releases/tag/v1.2.1
[1.2.0]: https://github.com/xiaoeyv/Xlate-X/releases/tag/v1.2.0
[1.1.0]: https://github.com/xiaoeyv/Xlate-X/releases/tag/v1.1.0
[1.0.3]: https://github.com/xiaoeyv/Xlate-X/releases/tag/v1.0.3
[1.0.2]: https://github.com/xiaoeyv/Xlate-X/releases/tag/v1.0.2
[1.0.1]: https://github.com/xiaoeyv/Xlate-X/releases/tag/v1.0.1
[1.0.0]: https://github.com/xiaoeyv/Xlate-X/releases/tag/v1.0.0
