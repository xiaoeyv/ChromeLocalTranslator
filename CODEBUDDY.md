# CODEBUDDY.md This file provides guidance to CodeBuddy when working with code in this repository.

## 常用命令

项目是**零构建、零运行时依赖**的原生 Manifest V3 扩展：没有 `package.json`、没有 npm scripts，也没有需要执行的构建步骤。Node 20 与 CI 使用同一套脚本。

- **跑全部冒烟测试**（CI 做法，逐个执行，不依赖 shell 通配符展开）：
  ```bash
  for file in tools/smoke-*.cjs; do node "$file"; done
  ```
  PowerShell 可用：`Get-ChildItem tools/smoke-*.cjs | ForEach-Object { node $_.FullName }`。

- **跑单个测试**：`node tools/smoke-page-translator.cjs`。把文件名换成 `smoke-engine.cjs` / `smoke-sw.cjs` / `smoke-card.cjs` / `smoke-page.cjs` / `smoke-cache.cjs` / `smoke-protect.cjs` 即可。断言失败会设置 `process.exitCode=1`。

- **静态审计（兼作 lint）**：`node tools/audit.cjs`。检查权限白名单、`host_permissions` 为空、无 `web_accessible_resources` / CSP 放宽 / `externally_connectable`、无 `eval` / `new Function` / `innerHTML` / 网络 API / 动态 `import()`、全部脚本可编译、设置链路三处一致、版本号与文档一致。任何 FAIL 都不应发布。

- **重新生成图标**：`node tools/make-icons.mjs`（`assets/icons/` 由此脚本产出）。

- **打包发布**（不要用 PowerShell `Compress-Archive`，会写出反斜杠路径）：
  ```bash
  tar -a -c -f dist/ChromeLocalTranslator-<version>.zip \
    manifest.json src assets LICENSE PRIVACY.md CHANGELOG.md
  node tools/make-release-notes.cjs
  ```

- **手动验证**：`chrome://extensions` 开发者模式加载仓库根目录；首次使用先在 Options 下载语言模型；DOM 插入/恢复类行为用 `tools/test-page.html` 配合「允许访问文件网址」，清单见 `docs/TEST-MATRIX.md`。

## 架构与关键约束

### 四个上下文严格分工

| 上下文 | 生命周期 | 职责 | 明确不做 |
|---|---|---|---|
| Service Worker | 事件驱动，空闲约 30s 终止 | 注册右键菜单、消息校验路由、按需注入 CS、设置与 IndexedDB 缓存读写 | 绝不持有翻译引擎：`Translator` / `LanguageDetector` 只暴露在 `window`，SW 是 WorkerGlobalScope |
| Content Script | 随页面 | 调用内置 AI API、DOM 收集与插入、划词浮层、划词保护 | 不碰 `storage`：页面 origin 的 IndexedDB 不能当扩展缓存 |
| Popup | 失焦即销毁 | 状态展示、触发整页翻译、500ms 轮询进度、划词保护开关 | 不做模型下载（Popup 关闭会打断） |
| Options | 常驻标签页 | **唯一的模型下载入口**（需要用户激活）、设置与缓存管理 | 不做页面翻译 |

因为整页调度在 CS 内推进，Popup 关闭和 SW 休眠都不会中断任务。

### 经典脚本 + 全局命名空间

`chrome.scripting.executeScript({files})` 只接受经典脚本，`import/export` 会直接 `SyntaxError`；走 ESM 又必须加 `web_accessible_resources`，等于把源码暴露给网页。因此所有 `src/**/*.js` 都是经典脚本，共用 `globalThis.CLT` 命名空间：SW 用 `importScripts()` 且地址由 `chrome.runtime.getURL('src/')` 拼绝对 URL；扩展页按序 `<script>`；注入按有序 `files` 数组。新增内容脚本必须加入 `src/background/injector.js` 的 `CONTENT_FILES`，顺序上被依赖者在前，且 `audit.cjs` 会校验该数组中每个文件真实存在。

### 消息协议与路由

请求信封 `{v,id,type,ts,payload}`，响应 `{v,id,ok,data}` 或 `{v,id,ok:false,error:{code,message,retryable,detail}}`，类型集中在 `CLT.MSG_TYPES`（`src/shared/constants.js`）。`CLT.messages.sendRequest()` 用 `Promise.race` 加超时且**永不 throw**，调用方只判断 `res.ok`。

主链路：`Popup → SW（校验 sender.url / sender.id，剥离或补齐 tabId）→ injector.sendToTab → CS`；CS 只有**一个** `chrome.runtime.onMessage` 监听器，按 `message.type` 分派，新消息类型加进 `MSG_TYPES` 和该 switch 即可，不要再注册独立监听器。`page.lang` 是例外，SW 直接用 `executeScript({func})` 读 DOM lang。

默认只处理顶层 frame（`frameId: 0`）：`injector.js` 的 `ping()`、`sendToTab()` 显式传 `{frameId:0}`，`executeScript` 传 `frameIds:[0]`。开启 `translateIframes` 后由 `injector.js` 枚举可访问子帧，`router.js` 按帧下发并聚合结果（信封可选 `frameId` 字段，顶层不写入以保持协议兼容）；iframe 元素仍在 `dom-rules.js` 的 `SKIP_TAGS` 中，子文档由独立内容脚本实例处理，预算按可达帧数等分，单帧失败不阻断其他帧。

### 内容脚本注入与幂等

`injector.ensureContentScript(tabId)` 先 `ping`，已存在则跳过；同 tab 并发请求用 `inFlight` Map 合并；`executeScript` 失败统一归一化为 `E_RESTRICTED_PAGE`。`content.js` 用 `globalThis.__CLT_INJECTED__` 做单例守卫；`protector.js` 用 `globalThis.__CLT_PROTECTOR__`，因为重复注入会整包重放文件列表。`PROTECT_STATE` 等只读命令先 ping，未注入时返回未锁定快照而不主动注入。

### 引擎兼容与语言策略

`src/content/engine/api.js` 是唯一的 AI API 兼容层：仅使用 Chrome 138+ 官方全局 `Translator` / `LanguageDetector`（`availability()` / `create()`），不再包含 Chrome 128–137 实验版 `window.ai` 通道；`audit.cjs` 禁止任何源码引用 `window.ai`。引擎只能活在 window 上下文且要求安全上下文，`http://` 会得到 `E_INSECURE_CONTEXT`。首次模型下载需要 sticky activation，只能在 Options 触发；页面内 `NotAllowedError` 归为 `E_NEED_USER_GESTURE` 并引导到设置页。`CLT.LANGUAGES` 是扩展支持语言的唯一来源，新增语言必须在此登记（Options/Popup/校验/下载面板自动跟随）。整页自动源语言优先读 `<html lang>` / 最近 `[lang]`，只有页面没声明才回退检测模型；划词始终用检测模型。

### 整页翻译

`collector.js` 收集文本节点、块单元与 `title`/`alt`/`placeholder`/`aria-*` 属性单元；`dom-rules.js` 负责硬跳过、控件区判定、短标签判定与布局启发式；`page-translator.js` 调度分批队列（每批 ≤20 单元 / ≤1000 字符，批间并发 1，单批 45s 超时；批次超时会 abort 该批 `runBatch`，不会留下继续推理的僵尸批次），用 Map/WeakMap 保存原文快照，支持双语插入与沉浸式原地替换（双语对照全局统一保留原文并插入译文：阅读区插译文块，控件区/行内片段插 `data-clt-mode="inline"` 行内译文；只有沉浸式才原地替换文本节点）、`MutationObserver` 动态补翻和 SPA 重写后的原文贴回，并能完整 `restore()`。阅读块内多个文本节点会用私有区占位符串成整句（`inplace-run`，对齐 Google 桌面翻译的 compound 拆分），译文按标记切回原文本节点，`<a>`/`<strong>`/`<br>` 原位保留；占位符损坏时自动退回逐节点翻译。预算常量集中在 `CLT.LIMITS`。诊断输出 `[CLT:DIAG] collect/resolve/batch/apply/finish/fatal` 并写入 `<html data-clt-diag>`，一行读取：`copy(JSON.parse(document.documentElement.dataset.cltDiag))`。

### 划词与保护模式

划词由 `contextMenus` 的 selection 菜单触发，`selection.translate` 经 SW 转发给顶层 CS，结果渲染到 `data-clt="card-host"` 的 Shadow DOM 浮层（三态、复制、边界翻转、滚动跟随、去抖与竞态取消）。`src/content/protect/protector.js` 实现划词保护：在 document 捕获阶段拦截 `click`/`auxclick`/`dblclick`/`submit`，不碰 `contextmenu`（右键翻译入口），`mousedown` 只掐冒泡不 `preventDefault` 以保留划词；通过 `composedPath()` 放行浮层与 `[data-clt-protect-allow]`；用 `data-clt-protect` 与 `cursor:text` 样式标记页面。状态存在页面内，Popup 每次打开都回读，不依赖 SW 内存。

### 设置与缓存

设置链路是三处一致性约束：`CLT.DEFAULT_SETTINGS`（`constants.js`）→ `settings.js` 的 `FIELD_VALIDATORS` → Options 的 `readForm()`；`audit.cjs` 会静态交叉核对，漏一处就 FAIL。`settings.set` 只允许扩展页发起。缓存位于扩展 origin 的 IndexedDB，键为 `v1|源|目标|原文 SHA-256`，只存完整译文、哈希和原文前 80 字符预览（短文本预览可能等于完整原文），按 LRU 淘汰；读写失败一律降级为未命中，不影响翻译。`CLT.CACHE_VERSION` 提升即整体失效旧键。

### 发布同步

改动代码后，已打开页面里的旧 CS 会失效，刷新即可。发版需要同步 `manifest.json` 版本、`CHANGELOG.md`、`README.md` 徽标、`docs/TEST-MATRIX.md`，再提交并打 tag；`audit.cjs` 会校验版本在 CHANGELOG/README 中出现。README 与 TEST-MATRIX 中的断言数量是历史快照，新增 `smoke-*.cjs` 后以实际运行输出为准。
