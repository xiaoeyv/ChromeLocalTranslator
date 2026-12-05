/**
 * 发布前审计：权限、隐私、危险 API、资源完整性
 * 运行：node tools/audit.cjs
 *
 * 这个脚本替代"人工对着 manifest 看一遍"：
 * 权限是否最小、有没有偷偷引入网络请求 / eval / innerHTML、manifest 引用的文件是否都在。
 * 任何一项 FAIL 都不应发布。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const issues = [];
const notes = [];

function fail(name, detail) {
  issues.push({ name, detail });
}
function pass(name) {
  notes.push(name);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}

/* ---------------- 1. manifest ---------------- */

const manifest = readJson('manifest.json');

const ALLOWED_PERMISSIONS = new Set(['contextMenus', 'storage', 'scripting', 'activeTab']);
const declared = manifest.permissions || [];

const extra = declared.filter((name) => !ALLOWED_PERMISSIONS.has(name));
if (extra.length) {
  fail('权限申请超出白名单', extra.join(', '));
} else {
  pass(`permissions 最小化（${declared.join(', ')}）`);
}

if (Array.isArray(manifest.host_permissions) && manifest.host_permissions.length > 0) {
  fail('存在 host_permissions', JSON.stringify(manifest.host_permissions));
} else {
  pass('host_permissions 为空（按需 activeTab）');
}

if (manifest.optional_permissions && manifest.optional_permissions.length) {
  fail('存在 optional_permissions', JSON.stringify(manifest.optional_permissions));
}
if (manifest.web_accessible_resources && manifest.web_accessible_resources.length) {
  fail('存在 web_accessible_resources（会把源码暴露给网页）');
} else {
  pass('无 web_accessible_resources');
}
if (manifest.content_security_policy) {
  fail('改写了 CSP', JSON.stringify(manifest.content_security_policy));
} else {
  pass('CSP 未放宽（沿用 MV3 默认）');
}
if (manifest.externally_connectable) {
  fail('声明了 externally_connectable（网页可直连扩展）');
}

if (manifest.minimum_chrome_version !== '128') {
  fail('minimum_chrome_version 应为 128', String(manifest.minimum_chrome_version));
} else {
  pass('minimum_chrome_version = 128');
}

/* ---------------- 2. manifest 引用完整性 ---------------- */

const referenced = [
  manifest.background && manifest.background.service_worker,
  manifest.action && manifest.action.default_popup,
  manifest.options_page,
  ...Object.values(manifest.icons || {}),
  ...Object.values((manifest.action && manifest.action.default_icon) || {})
].filter(Boolean);

const missing = referenced.filter((file) => !fs.existsSync(path.join(ROOT, file)));
if (missing.length) fail('manifest 引用的文件缺失', missing.join(', '));
else pass(`manifest 引用的 ${referenced.length} 个文件均存在`);

/* ---------------- 3. 注入列表完整性 ---------------- */

const injector = fs.readFileSync(path.join(ROOT, 'src/background/injector.js'), 'utf8');
const listed = [...injector.matchAll(/'(src\/[^']+\.js)'/g)].map((match) => match[1]);
const missingContent = listed.filter((file) => !fs.existsSync(path.join(ROOT, file)));
if (missingContent.length) fail('内容脚本注入列表里有不存在的文件', missingContent.join(', '));
else pass(`内容脚本注入列表 ${listed.length} 个文件均存在`);

/* ---------------- 4. 源码静态检查 ---------------- */

const FORBIDDEN = [
  { pattern: /\beval\s*\(/, name: 'eval()' },
  { pattern: /new\s+Function\s*\(/, name: 'new Function()' },
  { pattern: /\.innerHTML\s*=/, name: 'innerHTML 赋值' },
  { pattern: /\.outerHTML\s*=/, name: 'outerHTML 赋值' },
  { pattern: /insertAdjacentHTML\s*\(/, name: 'insertAdjacentHTML()' },
  { pattern: /document\.write\s*\(/, name: 'document.write()' },
  { pattern: /\bfetch\s*\(/, name: 'fetch()' },
  { pattern: /new\s+XMLHttpRequest/, name: 'XMLHttpRequest' },
  { pattern: /new\s+WebSocket/, name: 'WebSocket' },
  { pattern: /new\s+EventSource/, name: 'EventSource' },
  { pattern: /navigator\.sendBeacon/, name: 'sendBeacon()' },
  { pattern: /\bimport\s*\(/, name: '动态 import()' },
  // 只有 api.js 允许引用旧版 AI 命名空间做兜底；其他文件必须走统一抽象层
  {
    pattern: /\bwindow\.ai\b/,
    name: '旧版 AI 命名空间出现在抽象层之外',
    allowFiles: ['src/content/engine/api.js']
  }
];

const sourceFiles = walk('src', []).filter((file) => file.endsWith('.js'));

for (const file of sourceFiles) {
  const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
  lines.forEach((line, index) => {
    const text = line.trim();
    // 跳过注释行：本项目里的 "永不使用 innerHTML" 之类说明不算违规
    if (text.startsWith('//') || text.startsWith('*') || text.startsWith('/*')) return;

    for (const rule of FORBIDDEN) {
      if (rule.allowFiles && rule.allowFiles.includes(file)) continue;
      if (rule.pattern.test(line)) fail(`${rule.name} 出现在 ${file}:${index + 1}`, text.slice(0, 120));
    }
  });
}
if (!issues.some((issue) => /出现在/.test(issue.name))) {
  pass(`扫描 ${sourceFiles.length} 个脚本：无 eval / 远程代码 / 网络请求 / innerHTML`);
}

/* ---------------- 5. 语法可编译 ---------------- */

let syntaxBad = 0;
for (const file of sourceFiles) {
  try {
    new vm.Script(fs.readFileSync(path.join(ROOT, file), 'utf8'), { filename: file });
  } catch (err) {
    syntaxBad += 1;
    fail(`语法错误 ${file}`, err.message);
  }
}
if (!syntaxBad) pass(`${sourceFiles.length} 个脚本语法通过`);

/* ---------------- 6. 隐私文档与代码一致性 ---------------- */

const privacyPath = path.join(ROOT, 'PRIVACY.md');
if (!fs.existsSync(privacyPath)) {
  fail('缺少 PRIVACY.md');
} else {
  const privacy = fs.readFileSync(privacyPath, 'utf8');
  const required = ['不会', 'Telemetry'];
  const missingWords = required.filter((word) => !privacy.includes(word));
  if (missingWords.length) fail('PRIVACY.md 内容不完整', missingWords.join(', '));
  else pass('PRIVACY.md 存在且包含联网边界说明');
}

/* ---------------- 7. 版本一致性 ---------------- */

const version = manifest.version;
if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
  fail('manifest.version 不是语义化版本', String(version));
}

const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
if (!changelog.includes(`## [${version}]`)) {
  fail('CHANGELOG 缺少当前版本条目（版本号会与发布说明不一致）', version);
} else {
  pass(`CHANGELOG 含 ${version} 条目`);
}

const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
if (!readme.includes(version)) {
  fail('README 未标注当前版本号', version);
} else {
  pass(`README 版本号与 manifest 一致（${version}）`);
}

/* ---------------- 8. 设置项三处一致性 ---------------- */

/**
 * 设置链路有三段，任何一段漏掉都会表现为"改了没保存"：
 *   DEFAULT_SETTINGS（默认值）→ settings.js（校验器）→ Options 表单（可编辑）
 * 这里做静态交叉核对，避免再出现"新加了字段但忘了接线"。
 */
function sliceBlock(source, marker) {
  const start = source.indexOf(marker);
  if (start < 0) return '';
  const end = source.indexOf('});', start);
  return end < 0 ? source.slice(start) : source.slice(start, end);
}

/** 按花括号配对截取一个函数体（只用于结构简单、无字符串花括号的目标） */
function sliceFunction(source, marker) {
  const start = source.indexOf(marker);
  if (start < 0) return '';
  const open = source.indexOf('{', start);
  if (open < 0) return '';

  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return source.slice(open);
}

const constantsSrc = fs.readFileSync(path.join(ROOT, 'src/shared/constants.js'), 'utf8');
const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/background/settings.js'), 'utf8');
const optionsSrc = fs.readFileSync(path.join(ROOT, 'src/ui/options/options.js'), 'utf8');

const settingsKeys = new Set(
  [...sliceBlock(constantsSrc, 'CLT.DEFAULT_SETTINGS').matchAll(/^\s{4}([A-Za-z]+):/gm)].map(
    (match) => match[1]
  )
);
const validatorKeys = new Set(
  [...settingsSrc.matchAll(/^\s{4}([A-Za-z]+):\s*\(v\)/gm)].map((match) => match[1])
);
const formKeys = new Set(
  [...sliceFunction(optionsSrc, 'function readForm()').matchAll(/^\s{6}([A-Za-z]+):/gm)].map(
    (match) => match[1]
  )
);

if (!settingsKeys.size || !validatorKeys.size || !formKeys.size) {
  fail('设置项核对失败（解析不到 DEFAULT_SETTINGS / 校验器 / 表单字段）');
} else {
  // version/theme 不进表单：前者是结构版本，后者目前由系统外观决定
  const FORM_EXEMPT = new Set(['version', 'theme']);
  const missingInForm = [...settingsKeys].filter((key) => !FORM_EXEMPT.has(key) && !formKeys.has(key));
  const missingValidator = [...formKeys].filter((key) => !validatorKeys.has(key));

  if (missingInForm.length) {
    fail('设置项没有暴露在 Options 表单里', missingInForm.join(', '));
  } else if (missingValidator.length) {
    fail('表单字段缺少校验器（改动会被静默丢弃）', missingValidator.join(', '));
  } else {
    pass(`设置链路一致：${settingsKeys.size} 项默认值 / ${formKeys.size} 项表单 / ${validatorKeys.size} 个校验器`);
  }
}

/* ---------------- 输出 ---------------- */

console.log('=== 发布前审计 ===\n');
for (const item of notes) console.log(`PASS  ${item}`);
for (const item of issues) console.log(`FAIL  ${item.name}${item.detail ? `  -> ${item.detail}` : ''}`);

console.log(
  issues.length === 0
    ? `\nALL_PASS (${notes.length} 项)`
    : `\n${issues.length} 项需要处理`
);
process.exitCode = issues.length === 0 ? 0 : 1;
