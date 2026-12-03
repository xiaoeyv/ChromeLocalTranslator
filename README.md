# ChromeLocalTranslator

轻量、本地优先、隐私优先的浏览器内置 AI 翻译扩展（Chrome MV3）。

翻译在设备端完成，网页文本不会上传到任何服务器；扩展不含遥测、广告、远程脚本，也不申请任何站点权限。
首次使用某个语言对时，Chrome 需要联网下载该语言模型（由浏览器完成），之后翻译全程离线。

> 当前版本：**1.0.0（首个正式版）**
> 引擎封装、划词翻译、整页双语对照、跨会话缓存、设置与清理均已完成，测试矩阵与隐私审计脚本齐备。

## 功能

- **划词翻译**：右键菜单触发，浮动卡片三态（加载 / 译文 / 错误），一键复制，边界自动翻转，滚动跟随，连点去抖与竞态取消。
- **整页双语对照**：保留原文插入译文，跳过代码块、内联代码、`script/style`、`translate="no"`、隐藏节点、SVG/Math；一键恢复原文。
- **双模式渲染**：阅读区「原文 + 插入译文」双语对照；导航、菜单、按钮、面包屑等控件区改为**原地替换文本节点**，不动链接/按钮/事件，也不挤乱横向布局；一键恢复两者都还原。
- **站点框架保护**：Tooltip、视觉隐藏节点、`translate="no"`、隐藏元素与纯图标文本不翻译；横向 flex/grid 行内不插入块级节点。
- **跨会话缓存**：IndexedDB（扩展 origin），按「语言对 + 原文哈希」命中，LRU 淘汰，设置页可统计与清空。
- **模型管理**：真实下载进度、可用性矩阵、失败分类（需要用户手势 / 网络 / 存储）。

## 界面预览

| Popup 控制面板 | 划词入口（右键菜单） |
|---|---|
| ![](docs/ScreenShot1.png) | ![](docs/ScreenShot2.png) |

| 整页双语 · GitHub 首页 | 深色模式 · 划词浮层 |
|---|---|
| ![](docs/ScreenShot3.png) | ![](docs/ScreenShot5.png) |

| Options：环境检测 / 语言模型 / 翻译缓存 |
|---|
| ![](docs/ScreenShot4.png) |

## 安装（开发者模式）

1. Chrome 138+ 桌面版，打开 `chrome://extensions/`。
2. 右上角开启 **开发者模式**。
3. 点 **加载已解压的扩展程序**，选择本仓库根目录（含 `manifest.json` 的那一层）。
4. 工具栏出现扩展图标，点击打开 Popup。

## 首次使用：先下载语言模型

模型下载必须由**扩展页面里的真实点击**触发（用户激活要求），入口固定在 Options：

1. 打开设置页（Popup 右上角图标 / 页脚链接）。
2. 「语言模型」里选语言对（默认 `English → 简体中文`），点 **下载模型**，等进度条到 100%。
3. 需要「自动检测」源语言时，另外下载 **语言检测模型**。
4. 之后在任意 HTTPS 页面选中文本 → 右键 →「翻译选中文本（ChromeLocal）」即可离线翻译。

> 跳过这一步直接划词，卡片会提示「语言模型尚未下载」——这是预期行为，不是 bug。

## 使用

| 场景 | 操作 |
|---|---|
| 划词 | 选中文本 → 右键「翻译选中文本」 |
| 整页 | 点扩展图标 →「翻译当前页面」，Popup 显示 `已处理 n/m` |
| 恢复原文 | Popup「恢复原文」（译文全部移除，原文从未被修改） |
| 缓存管理 | Options →「翻译缓存」查看条数/体积、改上限、清空 |

## 运行机制与架构

Chrome 扩展有四个上下文，**它们的生命周期与能力完全不同**，本项目按"谁该做什么"严格分工：

| 上下文 | 生命周期 | 职责 | 明确不做 |
|---|---|---|---|
| Service Worker | 事件驱动，空闲约 30s 被终止 | 注册右键菜单、消息校验与路由、按需注入内容脚本、设置与 IndexedDB 缓存读写 | **绝不持有翻译引擎**（AI API 只在 `window` 上暴露，SW 是 `WorkerGlobalScope`） |
| Content Script | 随页面 | 调用 `Translator` / `LanguageDetector`、DOM 收集与插入、划词浮层 | 不读写 `storage`（页面 origin 的 IndexedDB 不能用来存扩展缓存） |
| Popup | 失焦即销毁 | 状态展示、触发整页翻译、轮询进度 | 不做模型下载（下载会被 Popup 关闭打断） |
| Options | 常驻标签页 | **唯一的模型下载入口**（需要用户激活）、设置与缓存管理 | 不做页面翻译 |

消息链路：

```
Popup ──page.start{tabId,src,tgt}──► SW ──校验+注入──► CS ──► 引擎
   ▲                                  │                   │
   └────── page.state 轮询（500ms）────┴──── 缓存读写 ──────┘
```

三条关键约束（详见 `docs/PHASE0-DESIGN.md`）：

1. `Translator` / `LanguageDetector` 是 `[Exposed=Window, SecureContext]`，所以引擎只能活在 `window` 上下文。
2. 首次下载需要 sticky activation，只有扩展页面能给；页面内遇到 `NotAllowedError` 一律映射为 `E_NEED_USER_GESTURE` 并引导去设置。
3. 整页翻译的单元级调度放在 Content Script，因此 **Popup 关闭、SW 休眠都不影响任务推进**。

### 为什么全部用经典脚本

`chrome.scripting.executeScript({ files })` 只支持经典脚本，遇到 `import/export` 直接抛 `SyntaxError`；
内容脚本走 ESM 必须引入 `web_accessible_resources`，等于把源码暴露给任意网页。
因此全项目使用「经典脚本 + `globalThis.CLT` 命名空间」：SW 用 `importScripts`（绝对 URL），
扩展页按顺序 `<script>`，注入按有序 `files` 数组——一份 `constants.js` 全上下文共用，且零构建。

## 权限与隐私

```jsonc
"permissions": ["contextMenus", "storage", "scripting", "activeTab"],
"host_permissions": []
```

| 权限 | 用途 |
|---|---|
| `contextMenus` | 划词入口 |
| `storage` | 设置持久化与跨上下文同步 |
| `scripting` | 用户点击后按需注入内容脚本（替代全站 host 权限） |
| `activeTab` | 点击图标/右键菜单时临时获得当前标签页操作权 |

**未申请**：`host_permissions`（空）、`tabs`、`clipboardWrite`、`history`、`cookies`、`webRequest`、`debugger`、`offscreen`、`unlimitedStorage`。
**未使用**：`web_accessible_resources`、远程脚本、`eval`、`innerHTML`。

- 联网边界、存储内容、数据删除方式：见 [PRIVACY.md](PRIVACY.md)。
- 无痕模式：**不支持**（未申请 `incognito: split`），扩展在无痕窗口不读写任何数据。

## 缓存

- 位置：扩展 origin 的 IndexedDB（库名 `clt-cache`），不写任何网站的存储。
- 主键：`v1|源语言|目标语言|原文 SHA-256`；同一句英文翻成中文与日文是两条记录。
- 内容：译文 + 原文哈希 + 80 字符预览（**不存完整原文**）。
- 容量：默认 5000 条 / 8 MB，超限按最久未使用淘汰到 90%；`count()` 快路径避免频繁全表扫描。
- 版本化：内置模型升级时提升 `CLT.CACHE_VERSION`，旧键前缀不再命中，旧记录在维护扫描时清理。
- 容错：读写失败一律降级为"未命中"，不影响翻译。

## 开发与自检

零构建、零运行时依赖。自检脚本不需要浏览器：

```bash
node tools/audit.cjs                  # 发布前审计：权限/隐私/危险 API/资源完整性
node tools/smoke-engine.cjs           # 引擎层 48 项
node tools/smoke-sw.cjs               # SW 路由 19 项
node tools/smoke-card.cjs             # 浮层定位 9 项
node tools/smoke-page.cjs             # 整页规则 38 项
node tools/smoke-page-translator.cjs  # 整页调度 41 项（自带 DOM 桩）
node tools/smoke-cache.cjs            # 缓存逻辑 24 项
node tools/make-icons.mjs             # 重新生成图标
```

DOM 遍历、插入与恢复无法用纯函数覆盖，手动验证用 `tools/test-page.html`
（本地打开，需在扩展详情页开启「允许访问文件网址」），逐项清单见 [docs/TEST-MATRIX.md](docs/TEST-MATRIX.md)。

## 目录

```
manifest.json
src/
  shared/          constants.js（常量/协议）  messages.js（信封/校验/发送封装）
  background/      service-worker.js  router.js  injector.js  menus.js  settings.js
    cache/         idb.js（IndexedDB 封装）  cache-store.js（键/批量/LRU/统计）
  content/
    engine/        lang.js  errors.js  queue.js  detector.js  engine.js
    page/          dom-rules.js  collector.js  styles.js  page-translator.js
    selection/     card.js
    cache-client.js 缓存读写（按体积装箱，走消息交给 SW）
    content.js     入口（单例守卫 / 消息处理 / 划词流程 / 整页委托）
  ui/              popup/  options/
assets/icons/      由 tools/make-icons.mjs 生成
docs/              PHASE0-DESIGN.md（架构决策）  TEST-MATRIX.md（测试矩阵）
tools/             audit.cjs  smoke-*.cjs  make-icons.mjs  test-page.html
```

## 已知限制

- 仅桌面版 Chrome 138+；`http://` 页面无安全上下文，内置 API 不可用。
- 不处理 iframe 与 Shadow DOM（含 `open`）内部内容；`pre` / `code` 整棵子树跳过。
- 系统页面（`chrome://`）、Chrome 应用商店、部分 PDF 阅读器禁止注入。
- 无痕模式不支持。
- 已翻译页面再点「翻译当前页面」会先恢复再重译（幂等，但有重建开销）；`paused` 状态同理。
- 动态内容每批最多 200 段，且只在主流程结束后开始监听；页面框架整棵替换译文节点时不自动补齐。
- 缓存不区分页面来源：同一句话在任何站点都算命中（这是有意为之，用于跨站复用）。
- 修改扩展代码后，已打开页面里的旧内容脚本会失效，刷新页面即可恢复。

## 文档

| 文档 | 内容 |
|---|---|
| [PRIVACY.md](PRIVACY.md) | 联网边界、本地存储、权限理由、数据删除 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更与发布说明 |
| [docs/PHASE0-DESIGN.md](docs/PHASE0-DESIGN.md) | 官方文档核查、上下文可用性分析、协议与 DOM 策略、风险登记 |
| [docs/TEST-MATRIX.md](docs/TEST-MATRIX.md) | 自动化覆盖、手动功能/异常/兼容性矩阵、发布 Checklist |

## 许可证

[MIT](LICENSE)
