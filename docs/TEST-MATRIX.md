# 测试矩阵

> 适用版本：1.2.0
> 结构：自动化（无浏览器）→ 手动功能 → 异常与边界 → 兼容性 → 隐私与权限 → 发布 Checklist
> 约定：`[auto]` 表示已被脚本覆盖，`[manual]` 必须真机确认。

---

## 1. 自动化（无浏览器，可进 CI）

```bash
node tools/audit.cjs                  # 发布前审计：权限/隐私/危险 API/资源完整性
node tools/smoke-engine.cjs           # 107 项
node tools/smoke-scheduler.cjs        # 38 项
node tools/smoke-sw.cjs               # 45 项
node tools/smoke-card.cjs             # 13 项
node tools/smoke-page.cjs             # 217 项
node tools/smoke-page-translator.cjs  # 461 项
node tools/smoke-cache.cjs            # 23 项
node tools/smoke-protect.cjs          # 22 项
node tools/smoke-options.cjs          # 14 项
```

合计 **940 项**自动化断言（不含审计的 13 项静态检查）。

| 脚本 | 覆盖的关键行为 |
|---|---|
| `smoke-engine` | 语言映射（`zh-Hans→zh`、`zh-TW→zh-Hant`、`en-US→en`、`eng→null`）、四种 availability、下载进度单调性、并发只 create 一次、串行度恒为 1、`NotAllowedError→E_NEED_USER_GESTURE`、下载/翻译失败分类、超时后仍串行、Abort→`E_CANCELLED`、`dispose` 释放、检测器阈值与 ASCII 兜底、语言对参数别名、`engine.configure` 限流参数更新 |
| `smoke-scheduler` | cost 估算（短文本浮点折算）与长文本加权、clamp 到桶容量、user > visible > background、并发恒为 1、同文去重共用一次推理、超时不释放并发槽、取消排队任务不执行、令牌桶按补充速率等待、排队上限 `E_BUSY`、统计字段、**取消队头大任务后小任务立即唤醒**、**已 abort 的在途任务不参与去重**、**令牌耗尽时 user 预支令牌立即执行**、**LimitedQueue 超时/外部取消联动批次 signal**、**运行时限流 configure（容量/速率更新、容量下调节省 cost 避免死等、关闭限流后不再等令牌）** |
| `smoke-sw` | 设置读写与非法键拒绝、内容脚本不能改设置/驱动页面、`page.state` 未注入时不注入、`page.start` 注入+转发、受限页归一化、缓存四个消息在 IndexedDB 不可用时降级、伪造来源/未知类型/非法协议版本拒绝、**自动提示判定**（语言不同弹 / 同语言不弹 / 已翻译不弹 / 未授权不弹 / 开关关闭不弹 / 后台标签页不弹 / 同导航去重，`autoPrompt` 校验与持久化）、**限流设置校验与 `page.start` / 右键划词 payload 透传** |
| `smoke-card` | 定位：默认下置、下方不足翻转、上下都不够夹取、左右贴边收敛、卡片高于视口、整数像素 |
| `smoke-page` | 硬跳过（`pre/code/script/svg/textarea/input/select/translate=no/notranslate/contenteditable/aria-hidden/hidden/自身节点/popover/Tooltip/VisuallyHidden/KeybindingHint/sr-only`）、**控件区判定**（`nav`/`header`/`button`/`role=navigation,banner,toolbar,menu`/`a[role=button]`/`data-component`/toolbar 与 breadcrumb 类名，且文章内 `header` 不算控件区）、**短标签判定**（≤4 词 / ≤48 字符 / 含链接按钮）、横向 flex/grid 判定与插入模式降级、插入模式（`p/h*`→兄弟，`li/td/...`→内部）、空白规范化、`<br>→\n`、内联拼接、句子切分、**取块文本排除 `<style>/<script>`/内联 `code`/`button`、祖先链阻断**、**同级项整组模式投票（全短→原地 / 有正文→双语）**、**页面根 `<html>`/`<body>` 的 translate=no / .notranslate 不阻断显式翻译（后代元素仍阻断）**、**同语言文字占比判定** |
| `smoke-page-translator` | 块收集数量、兄弟/内部插入、flex 行内卡片内部插入、自身 flex 容器不作为单元、**双语对照全局统一（表格整行、控件区、短标签、叶子 span 一律保留原文并插入译文；沉浸式仍原地替换）**、**同语言段落不进模型（中文原样保留、引擎只收到英文）**、控件区双语行内插入（保留原文、译文插在控件内部、不插到控件外）、restore 还原控件原文且节点失效时不抛错、`pre` 零译文、原文不被修改、记忆命中、缓存命中不调模型、缓存写回、恢复原文（节点/属性/样式全清）、致命错误中止、非致命错误继续、取消后不插入迟到译文、二次翻译全命中缓存、零处理必须报错、**短句合并（一次请求翻多段、分隔符切回、结构损坏退回逐段）、首屏 visible / 动态 background 优先级**、**动态内容（characterData/attributes 新值重翻、块自身改写替换旧译文、大容器末尾新增不被预算截断、no-units 早退后补做语言检测、并发触发只跑一轮、动态根超限合并、后台标签页写入降级）**、**懒加载卡片（`hidden`/`aria-hidden`/`style`/`sr-only` 显隐切换触发补翻、`data-clt-state` 卡片内部追加/改写仍补翻且不重复、待翻单元节点重建/多单元/模式变化不被吞更新、`inplace-run` 局部追加只增量补翻、`display:contents` 与非 `LI` 子项不被 peers 逻辑吞掉、动态大批量按视口分流）**、**批次超时后 runBatch 收到 abort 并停止后续推理/DOM 写入（processed 不超 total，无僵尸记账）**、**已翻块内联改写/追加提升整块重翻、目标语言窗口续排、动态懒加载预算预留与落地计数、沉浸式显隐快照、懒加载属性不串属性、跨 ShadowRoot 共同祖先、嵌套自定义元素延迟 attachShadow 补挂、合并组部分失败按实际落地计数、离屏改写后旧译文快照校验、语义化显隐展开大容器、迟挂 ShadowRoot 的既有/动态宿主持久候选补挂、ShadowRoot 直挂文本原地替换、页面根 translate=no 下首屏与动态补翻链路一致、双语模式全链路无原地替换（动态新增控件/叶子同样行内双语且 restore 无残留）、沉浸式对照仍原地替换** |
| `smoke-cache` | 主键含版本、同文本不同目标语言不冲突、SHA-256 稳定性、体积估算、LRU 淘汰到 90%、超体积淘汰、上限为 0 全清、消息装箱（条数/字符双维）、**旧版本键判定与清理** |
| `audit` | 权限白名单、`host_permissions` 为空、无 `web_accessible_resources`/CSP 放宽/`externally_connectable`、manifest 引用文件存在、注入列表文件存在、无 `eval`/`new Function`/`innerHTML`/网络 API/动态 import、全部脚本可编译、`PRIVACY.md` 存在 |

---

## 2. 手动功能矩阵

前置：`chrome://extensions` → 开发者模式 → 加载已解压扩展；首次使用前在 Options 下载目标语言对模型。

| ID | 场景 | 步骤 | 期望 | |
|---|---|---|---|---|
| F1 | 扩展加载 | 加载根目录 | 无错误、图标正常、SW 控制台打印初始化完成 | `[auto]`+`[manual]` |
| F2 | 划词翻译 | 选中英文段落 → 右键「翻译选中文本」 | 先「正在翻译…」后中文译文，原文选区不受影响 | `[manual]` |
| F3 | 复制 | 点「复制」→ 粘贴到编辑器 | 内容为译文；按钮短暂显示「已复制」 | `[manual]` |
| F4 | 边界定位 | 页面最底部划词；页面最右侧划词 | 卡片翻到选区上方 / 左移收敛，不溢出视口 | `[auto]`+`[manual]` |
| F5 | 长译文 | 划选 800+ 字符段落 | 卡片内滚动，滚轮不穿透页面 | `[manual]` |
| F6 | 滚动跟随 | 划词后滚动 | 卡片跟随选区；选区滚出视口后自动收起 | `[manual]` |
| F7 | 整页翻译 | `tools/test-page.html` → Popup「翻译当前页面」 | 段落下方出现译文，原文保留；进度 `n/m` 递增 | `[manual]` |
| F8 | 结构保护 | 同上，检查代码块 / 内联代码 / `translate="no"` / `contenteditable` / 隐藏 / SVG | 均无译文 | `[auto]`+`[manual]` |
| F9 | 列表与表格 | 同上，检查 `ul/li` 与 `table/td` | 译文在 `li`/`td` 内部，列表符号与表格边框正常 | `[auto]`+`[manual]` |
| F10 | `<br>` 换行 | 页面含 `<br>` 的两行段落 | 译文按分行呈现，不粘连成一句 | `[auto]`+`[manual]` |
| F11 | 恢复原文 | 点「恢复原文」 | 译文全部消失，页面与翻译前一致（DevTools 比对 `outerHTML`） | `[auto]`+`[manual]` |
| F12 | 缓存命中 | 「恢复原文」→ 再翻译同页 | 状态行显示 `已处理 n/n 段 · 推理 0 段 · 缓存 n 段`，几乎瞬时 | `[auto]`+`[manual]` |
| F13 | 跨会话缓存 | 关闭标签页 → 重开同页 → 翻译 | 仍然命中缓存（IndexedDB 持久化） | `[manual]` |
| F14 | 缓存统计 | Options「翻译缓存」 | 条数/体积/语言对数/使用率随翻译增长 | `[manual]` |
| F15 | 清空缓存 | 点「清空缓存」 | 提示已清空 N 条，条数归零；再翻译恢复慢速 | `[manual]` |
| F16 | 关闭缓存 | 关掉「启用缓存」→ 翻译 | 不再写入；已有条目保留 | `[manual]` |
| F17 | 设置持久化 | 改目标语言 → 重开 Popup | 显示新语言；语言对随之变化 | `[manual]` |
| F18 | 模型下载 | Options 选未下载语言对 → 下载 | 进度条单调到 100%，期间按钮禁用；完成后徽章「已就绪」 | `[manual]` |
| F19 | 动态内容 | 测试页点「Add a paragraph」 | 约 0.5s 后新段落自动出译文 | `[manual]` |
| F20 | Popup 状态 | 翻译中打开/关闭 Popup | 重开后状态与进度恢复，按钮保持禁用 | `[manual]` |
| F21 | 自动提示（可选） | Options 勾选「页面不是目标语言时自动打开面板」→ 同意站点授权 → 新标签打开非目标语言页面 | 页面加载完成后 Popup 自动弹出；同语言页面、已翻译页面不弹；取消勾选后 Popup 不再自动出现 | `[auto]`+`[manual]` |
| F22 | 自动提示撤销 | 勾选并授权后取消勾选 → `chrome://extensions` 查看站点访问 | 授权被撤销（`chrome.permissions.contains` 为 false）；页面翻译功能不受影响 | `[manual]` |
| F23 | 推理调度 | 长页面整页翻译过程中打开 Options 底部引擎统计，并同时划词 | 统计显示队列/令牌/去重；划词译文明显优先于后台段落返回 | `[manual]` |
| F21 | 站点框架保护 | 在 GitHub Issue 页整页翻译 | 顶栏/导航/工具栏/按钮/Tooltip 均无插入节点；正文描述与评论正常双语；顶栏仍是单行 | `[auto]`（规则）+`[manual]` |
| F22 | 横向布局保护 | 指标卡/按钮组等 flex 行内翻译 | 译文出现在卡片内部，该行不新增列、不换行 | `[auto]`+`[manual]` |
| F23 | 控件区双语行内译文 | 测试页顶部导航/面包屑/按钮 | 双语模式下原文保留、译文插在控件内部（`data-clt-mode="inline"`）；`<a>`/`<button>` 仍在、点击仍生效；顶栏仍单行 | `[auto]`+`[manual]` |
| F24 | 控件区恢复 | 上一步后点「恢复原文」 | 行内译文节点移除，原文完整保留，双语段落同时消失 | `[auto]`+`[manual]` |
| F25 | 短标签双语化 | 含链接的短行（如面包屑） | 双语模式同样保留原文并插入译文，不走原地替换；沉浸式才原地替换 | `[auto]`+`[manual]` |
| F26 | 内联 CSS/JS 不泄漏 | 在 Google 首页或含内联 `<style>` 的页面整页翻译 | 页面中**不存在**含 CSS 属性名/值的 `.clt-tr`；译文只含正文 | `[auto]`+`[manual]` |
| F27 | 整行模式统一 | 翻译含表格/卡片行的页面 | 双语模式下整行统一保留原文并插入译文（不再混入原地替换）；行高不被单独撑开 | `[auto]`+`[manual]` |
| F28 | 同语言段落跳过 | 中英混排页面（源语言 en，目标 zh） | 中文段落原样保留、无译文、无模型调用；统计显示「已是目标语言 N 段」 | `[auto]`+`[manual]` |
| F29 | 沉浸式模式 | Popup 切到「沉浸式」→ 翻译 | 阅读区与控件区原文都被译文替换、无 `.clt-tr` 节点；含链接段落仍可点击 | `[auto]`+`[manual]` |
| F30 | 模式热切换 | 已翻译页面在 Popup 切换双语 ↔ 沉浸 | 先恢复再重应用，无残留节点、无重复译文，切换接近瞬时（memo/缓存命中） | `[auto]`+`[manual]` |
| F31 | 临时模式不落盘 | Popup 切换后重开 Popup / 重开 Options | Popup 记住当前页模式；Options 默认模式未被改写 | `[auto]`+`[manual]` |
| F32 | 两种模式都能恢复 | 分别用两种模式翻译后点「恢复原文」 | 文本还原、节点移除、标记清空；沉浸式下原文逐字一致 | `[auto]`+`[manual]` |

---

## 3. 异常与边界矩阵

| ID | 场景 | 期望 | 覆盖 |
|---|---|---|---|
| E1 | 非支持浏览器（Firefox/Safari） | Popup 显示「环境不支持」，按钮禁用，无未捕获异常 | `[manual]` |
| E2 | Chrome 移动端 | 同 E1（桌面版限定） | `[manual]` |
| E3 | 目标语言对 `unavailable` | 明确提示「该语言对不可用」，建议换语言 | `[auto]`+`[manual]` |
| E4 | 模型未下载 + 无手势（页面内划词） | 卡片提示 + 「打开设置」按钮（`E_NEED_USER_GESTURE`） | `[auto]`+`[manual]` |
| E5 | 下载中断网 | `E_DOWNLOAD_FAILED`，可重试，无半初始化状态 | `[auto]`+`[manual]` |
| E6 | 模型被移除（45 天未用 / 磁盘 < 10 GB） | 表现为 `downloadable` → 引导重新下载，不崩溃 | `[manual]` |
| E7 | `chrome://settings` / 应用商店 / PDF | `E_RESTRICTED_PAGE` + 友好文案，按钮可用性正确 | `[auto]`+`[manual]` |
| E8 | `http://` 页面 | 可注入但引擎不可用 → `E_INSECURE_CONTEXT` 说明原因 | `[auto]`+`[manual]` |
| E9 | 空选区 / 纯空白 | `E_NO_SELECTION` | `[manual]` |
| E10 | 连点「翻译页面」 | `E_BUSY` + 当前进度，不重复启动 | `[auto]`+`[manual]` |
| E11 | 翻译中「恢复原文」 | 队列中止，已插入节点移除，无迟到译文 | `[auto]`+`[manual]` |
| E12 | 翻译中刷新页面 | 无残留（CS 随页面销毁） | `[manual]` |
| E13 | 单段超 `inputQuota` | 自动降块；仍失败则计 `failed` 并继续 | `[auto]`+`[manual]` |
| E14 | 恶意/畸形消息 | `E_BAD_REQUEST`，无副作用 | `[auto]` |
| E15 | 模型输出含 `<script>`/HTML | 以文本显示，不执行 | `[auto]`（无 innerHTML）+`[manual]` |
| E16 | 超长页面（1 万+ 节点） | 触发预算 → `paused`，首屏优先，可取消，UI 不卡 | `[manual]` |
| E17 | 目标语言 = 页面语言 | 提示「原文已是目标语言」，不发起翻译 | `[auto]`+`[manual]` |
| E18 | 断网 + 模型已就绪 | 翻译正常（本地推理的反向验证） | `[manual]` |
| E19 | 连续划两段不同文本 | 只有后一次结果留在浮层 | `[auto]`+`[manual]` |
| E20 | 缓存超上限 | 按 LRU 淘汰到 90%，无报错，Options 数字回落 | `[auto]`+`[manual]` |
| E21 | 缓存键版本升级 | 旧译文不再命中（`v0|…` 不匹配 `v1|…`），旧记录在维护扫描时清理 | `[auto]` |
| E22 | IndexedDB 不可用（隐私模式/配额） | 缓存降级为未命中，翻译仍可用 | `[auto]` |
| E23 | 页面 `Permissions-Policy: translator=()` | 归一化为环境不支持，页面不白屏 | `[manual]` |
| E24 | SPA 路由切换后翻译 | 视为新页面重新收集，状态正确 | `[manual]` |
| E25 | 同一页面重复翻译 3 次 | 每次先恢复再重译，无叠加、无泄漏 | `[manual]` |
| E26 | 源语言判不出 | 选中极短拉丁文本（如 `café`）划词 | 卡片提示「无法可靠识别源语言」，并给「手动指定源语言」按钮跳设置 | `[auto]`+`[manual]` |
| E27 | 非 ASCII 但文字可判 | 选中中日韩/泰/阿拉伯等文本，源语言 auto | 不报错：按文字种类判定并正常翻译 | `[auto]`+`[manual]` |
| E28 | 文本已是目标语言 | 目标 zh，选中中文 | 不调用模型，原文原样展示，文案「原文已是目标语言」 | `[auto]`+`[manual]` |
| E29 | 混排页面逐段判定 | 中英混排页面（目标 zh）整页翻译 | 中文段落跳过、英文段落翻译；不再整页提示「已是目标语言」 | `[auto]`+`[manual]` |
| E30 | 反向混排 | 英文页面中夹一段中文（目标 en） | 英文段落跳过、中文段落翻成英文，每段用自己的源语言 | `[auto]`+`[manual]` |
| E31 | 整页同语言快路径 | 纯中文页面（目标 zh） | 直接提示无需翻译，**一次模型调用都没有** | `[auto]`+`[manual]` |
| E32 | 行内有复杂单元格 | 表格一行：一格是短链接、一格内嵌 `<div>` | 整行都走双语插入，不会一格里插节点、另一格改文本 | `[auto]`+`[manual]` |
| E33 | 短标识与元信息 | 页面含 `PRIVACY.md`、`zh-Hans`、`<relative-time>` | 均不翻译，页面保持干净 | `[auto]`+`[manual]` |
| E34 | 混合痕迹恢复 | 同页既有控件行内双语译文、又有块级双语插入 | 一次恢复全部清空：文本还原、节点移除、标记清空、无半截译文 | `[auto]`+`[manual]` |

---

## 4. 兼容性矩阵

| 维度 | 取值 | 期望 |
|---|---|---|
| Chrome 版本 | 138（最低）、最新稳定版 | 使用官方全局 `Translator` / `LanguageDetector`；低于 138 无法安装（`minimum_chrome_version`） |
| 平台 | Windows / macOS / Linux 桌面版 | 一致 |
| 平台 | Android / iOS / 非 Plus ChromeOS | 不支持，UI 明示 |
| 页面协议 | https / file（需开启文件访问） | 可翻译 |
| 页面协议 | http | 注入成功但引擎不可用，给出说明 |
| 页面类型 | 普通文章、SPA（React/Vue）、长文档（MDN/Wikipedia）、论坛（Stack Overflow）、GitHub | 结构保护正确，长页不卡 |
| 页面类型 | `chrome://`、Chrome 应用商店、PDF 阅读器 | 受限页提示，不崩溃 |
| 页面类型 | 含 iframe | 默认只翻顶层文档；开启 `translateIframes` 后逐帧翻译可访问 iframe，不可达帧跳过不报错 |
| 页面类型 | 含 `open` Shadow DOM | 递归收集组件内段落并翻译；恢复原文时清理干净 |
| 深色模式 | 系统浅色/深色 | Popup、卡片、Options 均正确切换 |
| 缩放 | 80% / 100% / 150% / 200% | 卡片不溢出、文字不截断 |
| 窗口尺寸 | 窄窗口（320–400px） | Popup 正常；卡片宽度自适应 |
| 无痕窗口 | — | **不支持**（未申请 `incognito: split`），README 与 PRIVACY 已说明 |

---

## 5. 隐私与权限核对（发布前必跑）

```bash
node tools/audit.cjs      # 期望 ALL_PASS
```

人工复核项：

- [ ] `manifest.json` 仅含 `contextMenus / storage / scripting / activeTab`，`host_permissions` 为空。
- [ ] `optional_host_permissions` 只有 `<all_urls>`，默认未授予；关闭设置页「自动提示」后 `chrome.permissions.contains` 应回到 false。
- [ ] 无 `web_accessible_resources`、无 `content_security_policy` 改写、无 `externally_connectable`。
- [ ] 源码无 `fetch` / `XMLHttpRequest` / `WebSocket` / `sendBeacon`（`audit` 已覆盖）。
- [ ] `chrome://net-export` 录制：划词 + 整页翻译期间**无外部请求**。
- [ ] `PRIVACY.md` 的联网表述与 README 一致（模型下载 ≠ 扩展联网）。
- [ ] Options 的「清空缓存」可用，清空后条数为 0。
- [ ] 卸载扩展后 `storage` 与 IndexedDB 被清除（重装后条数为 0）。

---

## 6. 发布 Checklist

**代码与仓库**

- [ ] `node tools/audit.cjs` → `ALL_PASS`
- [ ] 全部 `tools/smoke-*.cjs` 全绿
- [ ] `manifest.json` 版本号与 `CHANGELOG.md` 顶端一致
- [ ] 无调试遗留（`console.log` 仅保留信息性日志，无临时打印）
- [ ] `LICENSE` / `PRIVACY.md` / `README.md` / `CHANGELOG.md` 齐备
- [ ] 仓库无 `node_modules`、无大文件（`docs/` 只放文档）

**素材（放 `docs/`，已交付 5 张 1280×800 PNG）**

- [x] `docs/ScreenShot1.png` — Xlate-X Popup 主界面（真实网页背景）
- [x] `docs/ScreenShot2.png` — Wikipedia 整页双语翻译
- [x] `docs/ScreenShot3.png` — Wikipedia 划词翻译浮层
- [x] `docs/ScreenShot4.png` — Options：环境检测 / 语言模型准备
- [x] `docs/ScreenShot5.png` — Mozilla Manifesto 长页双语翻译
- 旧版截图备份在 `docs/legacy-screenshots/`；截图均在 Chrome for Testing 159（Chromium）中真实加载当前扩展拍摄，无个人信息。

**商店信息**

- [ ] 名称、摘要（≤132 字符）、详细描述
- [ ] 分类：生产力工具；语言：简体中文
- [ ] 截图 3–5 张 + 1280×800 宣传图（可选）
- [ ] 权限说明：解释 `activeTab` / `scripting` 的用途，强调零 host 权限
- [ ] 隐私实践问卷：不向开发者或第三方传输数据；本地处理页面文本/选中文本、DOM 属性与本地缓存的情况如实说明，模型下载由浏览器完成
- [ ] 支持链接（Issues）与隐私政策链接（`PRIVACY.md` 的公开 URL）

**发布后**

- [ ] 在真实用户环境（非开发者模式）安装验证一次
- [ ] 检查 CWS 审核反馈与权限警告文案是否与预期一致
- [ ] 记录版本 tag 与发布说明（`CHANGELOG.md` 同步）
