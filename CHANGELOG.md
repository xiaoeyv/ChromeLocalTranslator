# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 的结构，版本号遵循语义化版本。

## [Unreleased]

### Fixed

- **同一行/同一列表的模式不再混用**：表格一行、一个 `ul`/`ol`/`dl`、一条横向卡片行，先整组投票决定模式，再统一产出单元。此前同一行里「短标签单元格原地替换、正文单元格插块级译文」会撑开行高、打乱对齐。
  投票规则：组内有控件/短标签 → 全组原地替换；全组都是短文本（≤60 字符且 ≤10 词）→ 全组原地替换；只要有一项是正文 → 全组双语插入（优先保留原文）。
- **已是目标语言的段落不再进模型**：页面级语言判定只看样本，混合语言页面里本来就是中文的段落会被送进 `en→zh` 模型"再创作"一遍。现在逐段按目标文字占比（≥20%）兜底跳过，不调用模型、不写缓存，并在统计里单列「已是目标语言 N 段」。
  局限：不区分简繁——目标为 `zh` 时繁体段落也会被跳过（宁可保留繁体，也不要让模型重写中文）。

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

[1.0.0]: https://github.com/xiaoeyv/ChromeLocalTranslator/releases/tag/v1.0.0
