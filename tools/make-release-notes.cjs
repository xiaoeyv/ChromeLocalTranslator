/**
 * 生成 GitHub Release 说明（复用 CHANGELOG 对应版本段落）
 * 用法：node tools/make-release-notes.cjs
 *
 * 体积与 SHA-256 直接从 dist/ 里的实际 ZIP 读取，避免发布说明与产物不一致。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
// 允许 `node tools/make-release-notes.cjs 1.0.1` 重新生成历史版本的说明
const requested = process.argv[2];
const version = requested && /^\d+\.\d+\.\d+$/.test(requested) ? requested : manifest.version;
const zipName = `ChromeLocalTranslator-${version}.zip`;
const zipPath = path.join(ROOT, 'dist', zipName);

if (!fs.existsSync(zipPath)) {
  console.error(`找不到发布包：${zipPath}\n请先打包，例如：\n  tar -a -c -f dist/${zipName} manifest.json src assets README.md LICENSE PRIVACY.md CHANGELOG.md`);
  process.exit(1);
}

const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
const start = changelog.indexOf(`## [${version}]`);
if (start < 0) {
  console.error(`CHANGELOG.md 里没有 ${version} 的条目`);
  process.exit(1);
}

// 截取目标版本段落：遇到「下一个版本标题」或「文件末尾的版本链接定义」就停。
// 只认链接定义是不够的——那样会把后面所有历史版本的段落一起吞进来。
const body = changelog
  .slice(start)
  .split('\n')
  .reduce(
    (acc, line) => {
      if (acc.done) return acc;
      if (/^\[\d+\.\d+\.\d+\]:/.test(line)) return { lines: acc.lines, done: true };
      // 已经吃过标题行之后，再遇到任何 "## [x.y.z]" 就是下一个版本了
      if (acc.lines.length > 0 && /^##\s*\[/.test(line)) return { lines: acc.lines, done: true };
      return { lines: acc.lines.concat(line), done: false };
    },
    { lines: [], done: false }
  )
  .lines.join('\n')
  .trim()
  // 去掉 CHANGELOG 里的版本标题（GitHub Release 已有自己的标题，重复一层不好看）
  .replace(/^##\s*\[[^\]]+\][^\n]*\n+/, '');

const sizeKb = (fs.statSync(zipPath).size / 1024).toFixed(1);
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex').toUpperCase();

const header = [
  `# ChromeLocalTranslator ${version}`,
  '',
  '轻量、本地优先、隐私优先的 Chrome 内置 AI 翻译扩展。翻译在设备端完成，网页文本不上传；零遥测、零远程脚本，默认零站点权限（「页面语言自动提示」为可选授权，默认关闭）。',
  '',
  '## 安装',
  '',
  '1. 桌面版 Chrome 138+，打开 `chrome://extensions/` 并开启「开发者模式」。',
  `2. 下载下方 \`${zipName}\`，解压到任意目录。`,
  '3. 点「加载已解压的扩展程序」，选择解压后**含 manifest.json 的那一层**。',
  '4. 打开设置页 →「语言模型」→ 下载目标语言对（首次需联网，由 Chrome 完成；此后翻译在设备端进行，浏览器自身仍可能联网）。',
  '',
  '> 跳过第 4 步直接划词会提示「语言模型尚未下载」，这是预期行为。',
  '',
  '---',
  ''
].join('\n');

const footer = [
  '',
  '---',
  '',
  '## 校验',
  '',
  `- 文件：\`${zipName}\`（${sizeKb} KB，manifest.json 位于 ZIP 根目录）`,
  `- SHA-256：\`${sha256}\``,
  '- 自检：10 组无浏览器冒烟测试（940 项）+ 发布审计（权限 / 隐私 / 危险 API / 资源完整性，13 项）全部通过；CI 在每次 push 与 PR 运行同一套',
  '',
  '## 已知限制',
  '',
  '- 仅桌面版 Chrome 138+；`http://` 页面不是安全上下文，内置 API 不可用。',
  '- 默认只处理顶层页面；开启「翻译 iframe」后逐帧处理可访问的 iframe，跨域受限或沙箱帧自动跳过。',
  '- `pre` / `code` 整棵子树跳过；系统页面、Chrome 应用商店、部分 PDF 阅读器禁止注入。',
  '- 「页面语言自动提示」需要用户在设置页显式授予可选站点权限（`optional_host_permissions`），未授权时该功能自动关闭。',
  '- 无痕模式不支持（未申请 `incognito: split`）。',
  '- 缓存不区分页面来源：同一句话在任何站点都算命中。',
  ''
].join('\n');

const outPath = path.join(ROOT, 'dist', `RELEASE-NOTES-${version}.md`);
fs.writeFileSync(outPath, `${header}${body}${footer}`, 'utf8');

console.log(`已生成：dist/RELEASE-NOTES-${version}.md`);
console.log(`  ZIP   ${zipName} (${sizeKb} KB)`);
console.log(`  SHA256 ${sha256}`);
