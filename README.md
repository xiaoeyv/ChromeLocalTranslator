# ChromeLocalTranslator

> **命名说明**：ChromeLocalTranslator 是项目名称；Xlate-X 是 Chrome Web Store 展示名称，也是 GitHub 仓库名称。ChromeLocalTranslator is the project name. Xlate-X is the product name used in the Chrome Web Store and the GitHub repository name.

### ✨ 本地优先、隐私优先的 Chrome 内置 AI 翻译扩展：划词即时翻译、整页双语对照、跨会话缓存，翻译在设备端完成，模型由 Chrome 管理 🔒

![Platform](https://img.shields.io/badge/Chrome-138%2B-4285F4?logo=googlechrome&logoColor=white)
![Manifest](https://img.shields.io/badge/Manifest-V3-blue)
![Version](https://img.shields.io/badge/version-1.2.0-blue)
![ZIP](https://img.shields.io/badge/ZIP-208%20KB-informational)
![Dependencies](https://img.shields.io/badge/dependencies-0-orange)
![Host permissions](https://img.shields.io/badge/host%20permissions-0-brightgreen)
![Tests](https://img.shields.io/badge/tests-940%20passed-success)
![License](https://img.shields.io/badge/license-MIT-green)
![CI](https://github.com/xiaoeyv/Xlate-X/actions/workflows/ci.yml/badge.svg)

纯原生 JavaScript（Manifest V3）+ **零构建、零第三方依赖**，安装包约 208 KB。
翻译调用浏览器内置 `Translator` / `LanguageDetector`，不接入任何云端翻译 API。

支持桌面版 Chrome 138+（`minimum_chrome_version` 已写入 manifest），使用 Chrome 官方全局 `Translator` / `LanguageDetector` API。Chrome 128–137 的实验版 `window.ai` 兼容通道已移除。

🛠️ **Active development / 持续迭代中**

> **Warning**
>
> **首次使用某个语言对时，Chrome 浏览器可能需要联网下载该语言模型。** 下载由 Chrome 自身的模型分发机制发起和管理，扩展不包含网络请求代码，也不会把待翻译文本发送给第三方。
> 下载完成后，该语言对的翻译在设备端进行；扩展自身无遥测、无分析、无广告、无远程脚本。默认不申请任何站点权限；
> 仅「页面语言自动提示」可选开启，开启时需你在设置页单独同意站点授权，可随时关闭并撤销。

## 功能

- **划词翻译**：右键菜单触发，浮动卡片三态（加载 / 译文 / 错误），一键复制，边界自动翻转，滚动跟随，连点去抖与竞态取消。
- **整页双语对照**：保留原文插入译文，跳过代码块、内联代码、`script/style`、`translate="no"`、隐藏节点、SVG/Math；一键恢复原文。
- **双模式渲染**：**双语对照**全局统一保留原文并插入译文（阅读区插入译文块，导航、菜单、按钮、面包屑等控件区插行内译文，不动链接/按钮/事件，也不挤乱横向布局）；**沉浸式**才把阅读区与控件文本节点就地替换；一键恢复两类痕迹。
- **整句连译（对齐 Google 桌面翻译）**：同一段里的 `<a>`、`<strong>`、`<br>` 等内联内容合并成一句送翻，译文按占位标记回填到原文本节点，链接与格式原位保留；`title`、`alt`、`aria-label` 等属性文案一并翻译。
- **站点框架保护**：Tooltip、视觉隐藏节点、`translate="no"`、隐藏元素与纯图标文本不翻译；横向 flex/grid 行内不插入块级节点。
- **跨会话缓存**：IndexedDB（扩展 origin），按「语言对 + 原文哈希」命中，LRU 淘汰，设置页可统计与清空。
- **推理调度**：所有请求走同一个调度器——优先级（划词/用户操作 > 首屏 > 后台增量）、同文去重（相同原文共用一次推理）、按文本量计费的令牌桶（每 250 字符 1 个单位，允许小突发），并保留超时/取消；默认串行（Chrome 内部顺序推理），并发上限与桶参数集中在 `CLT.LIMITS`。
- **短句合并**：同一批里相邻的阅读区短段落合并成一次请求，用私有区分隔符切回各段；模型改坏结构时自动退回逐段翻译，不破坏"一段失败只影响一段"的隔离。
- **模型管理**：真实下载进度、可用性矩阵、失败分类（需要用户手势 / 网络 / 存储）。
- **多帧翻译（可选）**：默认只处理顶层页面；设置开启「翻译 iframe 内部内容」后逐帧注入并翻译可访问的 iframe，跨域受限或沙箱帧自动跳过。
- **页面语言自动提示（可选）**：开启并在设置页同意站点授权后，导航完成时读取 `<html lang>`（缺失时用一小段正文样本），页面语言与目标语言不同就自动弹出 Popup；已是目标语言、已翻译或无法判断的页面不打扰。

## 界面预览

| 主界面：Xlate-X Popup | 整页双语翻译 · Wikipedia |
|---|---|
| ![](docs/ScreenShot1.png) | ![](docs/ScreenShot2.png) |

| 划词翻译浮层 · Wikipedia | Options：环境检测 / 语言模型 |
|---|---|
| ![](docs/ScreenShot3.png) | ![](docs/ScreenShot4.png) |

| 长页双语翻译 · Mozilla Manifesto |
|---|
| ![](docs/ScreenShot5.png) |

> 截图由真实浏览器加载当前扩展并操作内置 Translator API 生成（Chrome for Testing 159 / Chromium，1280×800 PNG）；旧版历史截图已备份到 `docs/legacy-screenshots/`。

## 安装（开发者模式）

1. 桌面版 Chrome 138+，打开 `chrome://extensions/`。
2. 右上角开启 **开发者模式**。
3. 点 **加载已解压的扩展程序**，选择本仓库根目录（含 `manifest.json` 的那一层）。
4. 工具栏出现扩展图标，点击打开 Popup。

## 首次使用：先下载语言模型

模型下载必须由**扩展页面里的真实点击**触发（用户激活要求），入口固定在 Options：

1. 打开设置页（Popup 右上角三点菜单 →「偏好设置与模型管理」）。
2. 「语言模型」里选语言对（默认 `English → 简体中文`），点 **下载模型**，等进度条到 100%。
3. 整页翻译的「自动检测」优先读取页面的 `<html lang>` / 单元 `[lang]`，不依赖置信度；只有页面未声明语言时才回退到 **语言检测模型**（划词翻译仍用检测模型）。
4. 之后在任意 HTTPS 页面选中文本 → 右键 →「翻译选中文本（Xlate-X）」即可离线翻译。

> 跳过这一步直接划词，卡片会提示「语言模型尚未下载」——这是预期行为，不是 bug。

## 使用

| 场景 | 操作 |
|---|---|
| 划词 | 选中文本 → 右键「翻译选中文本」 |
| 整页 | 点扩展图标 →「翻译当前页面」，默认按**沉浸式**就地替换正文；Popup 可临时切回双语对照 |
| 恢复原文 | Popup「恢复原文」（译文全部移除，原文与 `placeholder` 属性均还原） |
| 缓存管理 | Options →「翻译缓存」查看条数/体积、改上限、清空 |

整页翻译会一并处理 `<input>` / `<textarea>` 的 `placeholder` 与 `title` / `alt` / `aria-*` 等属性文本，只读取这些 DOM 属性，不读取输入框用户的 `value`；密码框、纯数字/符号、日期格式模板（如 `DD/MM/YYYY`）自动跳过。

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
"host_permissions": [],
"optional_host_permissions": ["<all_urls>"] // 仅「页面语言自动提示」可选启用
```

| 权限 | 用途 |
|---|---|
| `contextMenus` | 划词入口 |
| `storage` | 设置持久化与跨上下文同步 |
| `scripting` | 用户点击后按需注入内容脚本（替代全站 host 权限） |
| `activeTab` | 点击图标/右键菜单时临时获得当前标签页操作权 |
| `optional_host_permissions` | **默认未授予**。仅在设置页开启「页面不是目标语言时自动打开面板」并同意后授予，用于读取 `<html lang>` 与最多 300 字符正文样本；关闭开关即撤销 |

**未申请**：安装时的 `host_permissions`（空）、`tabs`、`clipboardWrite`、`history`、`cookies`、`webRequest`、`debugger`、`offscreen`、`unlimitedStorage`。
**未使用**：`web_accessible_resources`、远程脚本、`eval`、`innerHTML`。

- 数据边界：整页翻译只读取可翻译 DOM 属性（`title` / `alt` / `placeholder` / `aria-*`），不读取 `input` / `textarea` 的用户输入 `value`；当前标签页 URL 仅用于本地判断页面类型与提示，不存储、不上传。
- 多帧：默认只处理顶层页面；iframe 翻译（`translateIframes`）默认关闭，需在设置页手动开启。
- 联网边界、存储内容、数据删除方式：见 [PRIVACY.md](PRIVACY.md)。
- 无痕模式：**不支持**（未申请 `incognito: split`），扩展在无痕窗口不读写任何数据。

## 缓存

- 位置：扩展 origin 的 IndexedDB（库名 `clt-cache`），不写任何网站的存储。
- 主键：`v1|源语言|目标语言|原文 SHA-256`；同一句英文翻成中文与日文是两条记录。
- 内容：完整译文 + 原文哈希 + 原文前 80 字符预览（原文不超过 80 字符时预览即完整原文；不单独保存完整原文字段）。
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

每次 push 与 PR 都会跑同一套自检与审计（`.github/workflows/ci.yml`）。

### 打包发布

```bash
# 只打包运行时文件：manifest + 源码 + 图标 + LICENSE/PRIVACY/CHANGELOG
# 注意：不要用 PowerShell 的 Compress-Archive —— 它会写出反斜杠路径，跨平台解压会压平目录
tar -a -c -f dist/ChromeLocalTranslator-<version>.zip \
  manifest.json src assets LICENSE PRIVACY.md CHANGELOG.md

node tools/make-release-notes.cjs     # 从实际 ZIP 读取体积与 SHA-256，生成发布说明
gh release create v<version> dist/ChromeLocalTranslator-<version>.zip \
  --title "ChromeLocalTranslator <version>" \
  --notes-file "dist/RELEASE-NOTES-<version>.md"
```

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

- 仅支持桌面版 Chrome 138+；`http://` 页面不是安全上下文，内置 API 不可用；移动端不支持。
- 默认只处理顶层页面；可在 Options 开启「翻译 iframe 内部内容」逐帧翻译可访问的 iframe，跨域受限或沙箱帧会跳过；支持 `open` Shadow DOM（`closed` 浏览器不暴露，无法访问）；`pre` / `code` 整棵子树跳过。
- 系统页面（`chrome://`）、Chrome 应用商店、部分 PDF 阅读器禁止注入。
- 无痕模式不支持。
- 已翻译页面再点「翻译当前页面」会先恢复再重译（幂等，但有重建开销）；`paused` 状态同理。
- 动态内容每批最多 200 段，且只在主流程结束后开始监听；页面框架整棵替换译文节点时不自动补齐。
- 缓存不区分页面来源：同一句话在任何站点都算命中（这是有意为之，用于跨站复用）。
- 目标语言是中文时，已是中文的段落（含繁体）会原样跳过、不做简繁转换——宁可保留一段繁体，也不要让模型把中文重写一遍。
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
