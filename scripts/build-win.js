'use strict';

/**
 * Windows 打包脚本（封装 electron-builder，自动处理镜像加速、环境变量、latest.json 更新清单与 SHA-256）
 * 用法：
 *   node scripts/build-win.js                 # 便携版 + NSIS 安装版 + 更新 latest.json / latest.yml
 *   node scripts/build-win.js portable        # 只打便携版 exe
 *   node scripts/build-win.js nsis            # 只打 NSIS 安装程序
 *   node scripts/build-win.js dir             # 只生成未压缩的 win-unpacked 目录（不更新 latest.json）
 *
 * 可选环境变量：GITHUB_OWNER、GITHUB_REPO（打包时覆盖 latest.yml 指向的 GitHub 仓库）
 */

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const mode = process.argv[2] || 'all';
const cwd = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));

// 1. 写入构建元数据（打包后软件读取此文件定位默认本地更新目录）
const buildInfoPath = path.join(cwd, 'src', 'main', 'build-info.json');
let prevBuildInfo = {};
if (fs.existsSync(buildInfoPath)) {
  try { prevBuildInfo = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8')); } catch (_) {}
}
fs.writeFileSync(buildInfoPath, JSON.stringify({
  ...prevBuildInfo,
  workspaceRoot: cwd,
  version: pkg.version,
  builtAt: new Date().toISOString(),
}, null, 2), 'utf8');

const env = {
  ...process.env,
  CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/',
};
delete env.ELECTRON_RUN_AS_NODE;

const builderBin = path.join(cwd, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
let args = [builderBin, '--win'];
if (mode === 'portable') args.push('portable');
else if (mode === 'nsis') args.push('nsis');
else if (mode === 'dir') args.push('--dir');
else args.push('portable', 'nsis');

// 本地打包只生成文件与 latest.yml，绝不自动上传到 GitHub（上传由 npm run github:sync 显式执行）
args.push('--publish', 'never');
if (process.env.GITHUB_OWNER) args.push(`-c.publish.owner=${process.env.GITHUB_OWNER}`);
if (process.env.GITHUB_REPO) args.push(`-c.publish.repo=${process.env.GITHUB_REPO}`);

console.log(`[build-win] 开始打包模式：${mode}，版本 v${pkg.version}...`);
const res = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit' });
if (res.status !== 0) {
  console.error(`[build-win] 打包失败，退出码 ${res.status}`);
  process.exit(res.status || 1);
}

function sha256File(p) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(p));
  return h.digest('hex');
}

// 2. 更新 dist/latest.json（本地更新源清单）
if (mode !== 'dir') {
  const distDir = path.join(cwd, 'dist');
  const ljPath = path.join(distDir, 'latest.json');
  let manifest = { app: 'kaoyan-study-tracker', version: pkg.version };
  if (fs.existsSync(ljPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(ljPath, 'utf8'));
      if (prev && prev.version === pkg.version) manifest = { ...prev };
    } catch (_) {}
  }

  // 从 CHANGELOG.md 提取当前版本段落作为更新说明
  let notes = '';
  try {
    const cl = fs.readFileSync(path.join(cwd, 'CHANGELOG.md'), 'utf8');
    const verEsc = String(pkg.version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = cl.match(new RegExp('(?:^|\\n)##\\s*\\[?v?' + verEsc + '\\]?[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)'));
    if (m) notes = m[1].trim();
  } catch (_) {}

  manifest.version = pkg.version;
  manifest.buildTime = new Date().toISOString();
  if (notes) manifest.notes = notes;

  const nsisFile = path.join(distDir, `kaoyan-tracker-setup-${pkg.version}.exe`);
  const portableFile = path.join(distDir, `kaoyan-tracker-portable-${pkg.version}.exe`);

  if (mode === 'all' || mode === 'nsis' || mode === 'portable') {
    // 如果本次版本号对应的目标类型没有产出（例如只打一种类型但产物是新版），只在文件存在且版本匹配时写入
    if ((mode === 'all' || mode === 'nsis') && fs.existsSync(nsisFile)) {
      const st = fs.statSync(nsisFile);
      manifest.nsis = { filename: path.basename(nsisFile), size: st.size, sha256: sha256File(nsisFile) };
    }
    if ((mode === 'all' || mode === 'portable') && fs.existsSync(portableFile)) {
      const st = fs.statSync(portableFile);
      manifest.portable = { filename: path.basename(portableFile), size: st.size, sha256: sha256File(portableFile) };
    }
    // 若是只打了一种模式但 version 已升级，清理掉旧版本残留 target 字段避免误用
    if (manifest.nsis && manifest.nsis.filename && manifest.nsis.filename.includes('-') && !manifest.nsis.filename.includes(pkg.version) && manifest.version !== pkg.version) {
      delete manifest.nsis;
    }
  }

  fs.writeFileSync(ljPath, JSON.stringify(manifest, null, 2), 'utf8');
  console.log('[build-win] 已生成更新清单 dist/latest.json：', JSON.stringify({
    version: manifest.version,
    nsis: manifest.nsis && manifest.nsis.filename,
    portable: manifest.portable && manifest.portable.filename,
  }));
}

console.log('[build-win] 打包完成！产物位于 dist/ 目录。');
