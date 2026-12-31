'use strict';

/**
 * 软件更新服务（纯 Node 实现，不依赖 electron-updater / GitHub Releases / 代码签名证书）
 * - 支持本地目录更新源（读取 build-win.js 自动生成的 latest.json，或无清单时直接扫描 exe 文件名版本号）
 * - 支持 HTTP(S) 在线清单地址（兼容本工具自定义 latest.json 以及标准 electron-updater latest.yml）
 * - 大文件下载使用 Windows 自带 curl.exe（自动读取 HTTP_PROXY/HTTPS_PROXY 系统代理环境变量，避免 Node fetch 绕过代理）
 * - 完整性校验：文件大小 + SHA-256
 * - 安装执行：生成 PowerShell -EncodedCommand（UTF-16LE Base64，中文路径零乱码）后台接力脚本，
 *   等主程序 PID 退出后再静默覆盖安装/替换便携 exe，最后重新启动新版，异常时尽力恢复原程序
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

function padSemverParts(v) {
  const clean = String(v || '').trim().replace(/^v/i, '').split('+')[0];
  const [core, pre] = clean.split('-');
  const nums = core.split('.').map((x) => parseInt(x, 10) || 0);
  return { nums: [nums[0] || 0, nums[1] || 0, nums[2] || 0], pre: pre || '' };
}

function compareVersions(a, b) {
  const va = padSemverParts(a);
  const vb = padSemverParts(b);
  for (let i = 0; i < 3; i++) {
    if (va.nums[i] !== vb.nums[i]) return va.nums[i] > vb.nums[i] ? 1 : -1;
  }
  if (va.pre === vb.pre) return 0;
  if (!va.pre) return 1; // 正式版高于预发布版
  if (!vb.pre) return -1;
  return va.pre > vb.pre ? 1 : (va.pre < vb.pre ? -1 : 0);
}

function isValidVersion(v) {
  return /^v?\d+\.\d+\.\d+/.test(String(v || '').trim());
}

function normalizeManifestObj(obj, context) {
  if (!obj || typeof obj !== 'object' || !obj.version) return null;
  const version = String(obj.version).replace(/^v/i, '');
  const ctx = context || {};

  const normTarget = (t, isPortable) => {
    if (!t) return null;
    const out = { size: t.size ? Number(t.size) : 0, sha256: (t.sha256 || '').toLowerCase() };
    if (t.localPath) out.localPath = t.localPath;
    if (t.path) out.localPath = t.path;
    if (t.filename) {
      out.filename = path.basename(String(t.filename).replace(/\//g, '\\'));
      if (ctx.localDir && !out.localPath) out.localPath = path.join(ctx.localDir, out.filename);
    }
    if (t.url) {
      if (/^https?:\/\//i.test(t.url)) out.url = t.url;
      else if (ctx.baseUrl) {
        try { out.url = new URL(t.url, ctx.baseUrl).href; } catch (_) {}
      } else if (!out.localPath) {
        out.localPath = ctx.localDir ? path.join(ctx.localDir, t.url) : t.url;
      }
      if (ctx.baseUrl && /^https?:\/\//i.test(t.url)) out.url = t.url;
      if (!out.filename && out.localPath) out.filename = path.basename(out.localPath);
    }
    if (out.localPath) {
      out.exists = fs.existsSync(out.localPath);
      if (out.exists && !out.size) {
        try { out.size = fs.statSync(out.localPath).size; } catch (_) {}
      }
      if (!out.filename) out.filename = path.basename(out.localPath);
    }
    if (isPortable) out.isPortable = true;
    return out;
  };

  let nsis = normTarget(obj.nsis);
  let portable = normTarget(obj.portable);

  // 兼容自定义简化格式：{ version, url, sha256, size, type: 'nsis'|'portable' } 或 { files: [...] }
  if (!nsis && obj.url) {
    if (obj.type === 'portable') portable = normTarget({ url: obj.url, size: obj.size, sha256: obj.sha256 }, true);
    else nsis = normTarget({ url: obj.url, size: obj.size, sha256: obj.sha256 }, false);
  }
  if (Array.isArray(obj.files)) {
    for (const f of obj.files) {
      const name = f.url || f.filename || '';
      if (!nsis && /\.exe$/i.test(name)) nsis = normTarget({ url: name, filename: name, size: f.size, sha256: f.sha256 });
    }
  }

  return {
    version,
    notes: String(obj.notes || obj.releaseNotes || ''),
    buildTime: String(obj.buildTime || obj.releaseDate || ''),
    nsis,
    portable,
  };
}

/** 支持自定义 latest.json 与 electron-updater 标准 latest.yml */
function parseManifestText(text, context) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('更新清单内容为空');
  if (trimmed.startsWith('{')) {
    let obj;
    try { obj = JSON.parse(trimmed); } catch (e) { throw new Error('更新清单 JSON 格式错误：' + e.message); }
    const m = normalizeManifestObj(obj, context);
    if (!m) throw new Error('更新清单缺少 version 字段');
    return m;
  }
  // latest.yml 简易字段解析
  const vm = trimmed.match(/^\s*version:\s*['"]?([^\s'"]+)['"]?/m);
  if (!vm) throw new Error('无法识别的更新清单格式（既不是 JSON，也没有 version 字段）');
  const pm = trimmed.match(/^\s*path:\s*['"]?([^'"\r\n]+)['"]?/m) || trimmed.match(/^\s*-\s*url:\s*['"]?([^'"\r\n]+)['"]?/m);
  const sm = trimmed.match(/^\s*size:\s*(\d+)/m);
  const hm = trimmed.match(/^\s*sha512:\s*['"]?([A-Za-z0-9+/=]+)['"]?/m);
  const notesMatch = trimmed.match(/^releaseNotes:\s*\|?\s*\n([\s\S]*?)(?=\n[a-zA-Z_]+:|$)/m);
  const obj = {
    version: vm[1],
    notes: notesMatch ? notesMatch[1].split('\n').map((l) => l.trim()).join('\n').trim() : '',
  };
  if (pm) obj.url = pm[1].trim();
  if (sm) obj.size = Number(sm[1]);
  // sha512 记录下来作为额外信息（verify 支持 sha256 或 sha512）
  const m = normalizeManifestObj(obj, context);
  if (hm) m.nsis.sha512 = hm[1].replace(/\s+/g, '');
  return m;
}

function runCmd(exe, args, timeoutMs = 25000) {
  return new Promise((resolve) => {
    execFile(exe, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0), stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function curlGetText(url, headers = []) {
  const args = ['-sL', '--fail', '--max-time', '20'];
  for (const h of headers) args.push('-H', h);
  args.push(url);
  const r = await runCmd('curl', args, 25000);
  if (!r.ok) throw new Error('无法访问更新地址（curl code=' + r.code + '）：' + url);
  return r.stdout;
}

/** 扫描无 manifest 的目录里的安装包 exe 文件名版本号作为兜底 */
function scanLocalExes(dirPath, productName = '考研学习进度助手') {
  let files = [];
  try { files = fs.readdirSync(dirPath); } catch { return null; }
  const byVer = new Map();
  for (const f of files) {
    if (!f.toLowerCase().endsWith('.exe') || /uninstaller|__/.test(f)) continue;
    // 匹配 ...-1.2.3-x64.exe 或 ...-1.2.3-便携版.exe
    const m = f.match(/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)/);
    if (!m) continue;
    const ver = m[1];
    if (!isValidVersion(ver)) continue;
    const full = path.join(dirPath, f);
    const isPortable = f.includes('便携') || f.toLowerCase().includes('portable');
    const entry = byVer.get(ver) || { version: ver, notes: '自动从目录内安装包文件名识别（未找到 latest.json）', buildTime: '', nsis: null, portable: null };
    try {
      const st = fs.statSync(full);
      if (!entry.buildTime) entry.buildTime = st.mtime.toISOString();
      const t = { localPath: full, filename: f, exists: true, size: st.size };
      if (isPortable && !entry.portable) entry.portable = t;
      else if (!isPortable && !entry.nsis) entry.nsis = t;
    } catch (_) {}
    byVer.set(ver, entry);
  }
  const list = [...byVer.values()].sort((a, b) => -compareVersions(a.version, b.version));
  void productName;
  return list.length ? list[0] : null;
}

async function checkGitHubRelease({ repo, token = '' }) {
  const r = String(repo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
  if (!/^[^/\s]+\/[^/\s]+$/.test(r)) throw new Error('GitHub 仓库格式应为 owner/repo（例如 myname/kaoyan-study-tracker）');
  const apiUrl = `https://api.github.com/repos/${r}/releases/latest`;
  const headers = ['Accept: application/vnd.github+json', 'User-Agent: kaoyan-tracker-updater'];
  if (token) headers.push(`Authorization: Bearer ${token}`);
  let j;
  try {
    const txt = await curlGetText(apiUrl, headers);
    j = JSON.parse(txt);
  } catch (e) {
    throw new Error('查询 GitHub 最新 Release 失败（若仓库为私有需在下方填写有权限的 GitHub Token）：' + e.message);
  }
  const version = String(j.tag_name || '').replace(/^v/i, '');
  if (!isValidVersion(version)) throw new Error('GitHub 最新 Release 标签不是有效版本号（tag_name=' + j.tag_name + '）');
  const assets = Array.isArray(j.assets) ? j.assets : [];
  const mapAsset = (a, isPortable) => {
    if (!a) return null;
    return {
      url: token ? a.url : (a.browser_download_url || a.url), // 私有仓库必须用 API asset URL + Token 下载
      apiUrl: a.url,
      headers: token ? ['Authorization: Bearer ' + token, 'Accept: application/octet-stream'] : [],
      filename: a.name,
      size: Number(a.size || 0),
      sha256: '',
      isPortable: !!isPortable,
    };
  };
  const nsisAsset = assets.find((a) => /-x64\.exe$/i.test(a.name) && !/便携|uninstaller/i.test(a.name))
    || assets.find((a) => /\.exe$/i.test(a.name) && !/便携|uninstaller/i.test(a.name));
  const portableAsset = assets.find((a) => /便携版\.exe$/i.test(a.name) || /portable/i.test(a.name));
  return {
    version,
    notes: String(j.body || j.name || ''),
    buildTime: j.published_at || '',
    nsis: mapAsset(nsisAsset, false),
    portable: mapAsset(portableAsset, true),
  };
}

async function checkUpdates({ currentVersion, sourceType = 'local', localDir, url, githubRepo, githubToken }) {
  let manifest = null;
  let sourceDesc = '';
  if (sourceType === 'github') {
    const m = await checkGitHubRelease({ repo: githubRepo, token: githubToken });
    manifest = m;
    sourceDesc = 'GitHub: ' + githubRepo;
  } else if (sourceType === 'http') {
    const u = String(url || '').trim();
    if (!u) throw new Error('请先填写在线更新地址（latest.json 或 latest.yml 的完整 URL）');
    if (!/^https?:\/\//i.test(u)) throw new Error('在线更新地址必须以 http:// 或 https:// 开头');
    const text = await curlGetText(u);
    manifest = parseManifestText(text, { baseUrl: u });
    sourceDesc = u;
  } else {
    const dir = String(localDir || '').trim();
    if (!dir) throw new Error('请先设置本地更新目录路径');
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error('本地更新目录不存在：' + dir + '（若你以后不在本机开发打包，可在设置里切换到「在线更新地址」）');
    }
    const manifestPath = path.join(dir, 'latest.json');
    if (fs.existsSync(manifestPath)) {
      manifest = parseManifestText(fs.readFileSync(manifestPath, 'utf8'), { localDir: dir });
    } else {
      manifest = scanLocalExes(dir);
      if (!manifest) throw new Error('更新目录里既没有 latest.json 清单，也没有可识别的安装包 exe（文件名需含版本号，如 考研学习进度助手-1.2.0-x64.exe）');
    }
    sourceDesc = dir;
  }

  const hasUpdate = compareVersions(manifest.version, currentVersion) > 0;
  return {
    checkedAt: Date.now(),
    currentVersion,
    latestVersion: manifest.version,
    hasUpdate,
    notes: manifest.notes || '',
    buildTime: manifest.buildTime || '',
    sourceType,
    sourceDesc,
    nsis: manifest.nsis,
    portable: manifest.portable,
  };
}

function hashFile(filePath, algo = 'sha256') {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    const s = fs.createReadStream(filePath);
    s.on('data', (c) => h.update(c));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

function verifySha256(filePath, expectedHex) {
  return hashFile(filePath, 'sha256').then((hex) => hex.toLowerCase() === String(expectedHex).toLowerCase());
}

/** 用 curl.exe 下载在线安装包到 destPath，支持取消 token { cancelled: bool } 和进度回调 */
async function downloadWithCurl({ url, destPath, expectedSize = 0, expectedSha256 = '', expectedSha512 = '', headers = [], cancelToken = null, onProgress = () => {} }) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = destPath + '.download';
  try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}

  return new Promise((resolve, reject) => {
    const args = ['-sL', '--fail', '--retry', '2', '--connect-timeout', '20', '-o', tmpPath];
    for (const h of headers) args.push('-H', h);
    args.push(url);
    const child = spawn('curl', args, { windowsHide: true });
    let finished = false;
    const startAt = Date.now();

    const timer = setInterval(() => {
      if (cancelToken && cancelToken.cancelled) {
        if (!finished) {
          finished = true;
          clearInterval(timer);
          try { child.kill(); } catch (_) {}
          try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
          reject(new Error('下载已取消'));
        }
        return;
      }
      try {
        if (fs.existsSync(tmpPath)) {
          const bytes = fs.statSync(tmpPath).size;
          const percent = expectedSize > 0 ? Math.min(0.99, bytes / expectedSize) : 0;
          onProgress({ downloadedBytes: bytes, totalBytes: expectedSize, percent });
        }
      } catch (_) {}
    }, 500);

    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      reject(new Error('启动 curl 失败：' + err.message));
    });

    child.on('close', async (code) => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      if (code !== 0) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
        reject(new Error('下载安装包失败（curl code=' + code + '），请检查网络连接'));
        return;
      }
      try {
        const st = fs.statSync(tmpPath);
        if (expectedSize > 0 && st.size !== expectedSize) {
          throw new Error(`下载文件大小不符（期望 ${expectedSize} 字节，实际 ${st.size} 字节），文件可能不完整`);
        }
        if (expectedSha256) {
          onProgress({ downloadedBytes: st.size, totalBytes: expectedSize, percent: 1, stageText: '正在校验 SHA-256…' });
          const ok = await verifySha256(tmpPath, expectedSha256);
          if (!ok) throw new Error('SHA-256 完整性校验未通过，安装包可能已损坏或被篡改，已拒绝安装');
        } else if (expectedSha512) {
          const hex = await hashFile(tmpPath, 'sha512');
          if (hex.toLowerCase() !== String(expectedSha512).toLowerCase()) throw new Error('SHA-512 完整性校验未通过');
        }
        fs.renameSync(tmpPath, destPath);
        onProgress({ downloadedBytes: st.size, totalBytes: st.size, percent: 1, stageText: '下载并校验完成' });
        resolve({ path: destPath, size: st.size, seconds: (Date.now() - startAt) / 1000 });
      } catch (e) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
        reject(e);
      }
    });
  });
}

function psEscape(s) {
  return String(s).replace(/'/g, "''");
}

function encodePsCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** 安装版后台接力更新脚本：等 PID 退出 → 静默运行 NSIS 安装包 → 启动安装后的程序 */
function buildInstallerPsScript({ pid, installerPath, exePath, logPath, silent = true }) {
  const argLine = silent ? "-ArgumentList '/S' " : '';
  const modeText = silent ? '正在执行静默覆盖安装...' : '正在打开安装向导（请按提示完成后会自动重新打开软件）...';
  return `$ErrorActionPreference = 'Continue'
$log = '${psEscape(logPath)}'
function W($m) { try { Add-Content -Path $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $m) -Encoding UTF8 } catch {} }
W '=== 考研助手自动更新开始 ==='
for ($i = 0; $i -lt 90; $i++) {
  $p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue
  if (-not $p) { break }
  Start-Sleep -Milliseconds 500
}
Start-Sleep -Milliseconds 1000
W '${modeText}'
try {
  $proc = Start-Process -FilePath '${psEscape(installerPath)}' ${argLine}-PassThru -Wait
  W ('安装程序退出码: ' + $proc.ExitCode)
} catch {
  W ('安装异常: ' + $_.Exception.Message)
}
Start-Sleep -Seconds 2
$targetExe = '${psEscape(exePath)}'
if (-not (Test-Path $targetExe)) {
  # 回退：从当前用户卸载注册表项读取实际安装位置
  try {
    $keys = Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction SilentlyContinue
    foreach ($k in $keys) {
      $dn = (Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue).DisplayName
      $il = (Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue).InstallLocation
      if ($dn -and $dn.Contains('考研学习进度助手') -and $il) {
        $cand = Join-Path $il '考研学习进度助手.exe'
        if (Test-Path $cand) { $targetExe = $cand; break }
      }
    }
  } catch {}
}
if (Test-Path $targetExe) {
  W ('启动更新后的程序: ' + $targetExe)
  Start-Process -FilePath $targetExe
} else {
  W '警告：未在预期位置找到程序文件'
}
W '=== 更新流程结束 ==='
`;
}

/** 便携版原地更新脚本：等 PID 退出 → 备份旧便携 exe → 复制新便携 exe 到原路径 → 启动；失败自动回滚 */
function buildPortablePsScript({ pid, newPortablePath, targetPortablePath, logPath }) {
  return `$ErrorActionPreference = 'Continue'
$log = '${psEscape(logPath)}'
function W($m) { try { Add-Content -Path $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $m) -Encoding UTF8 } catch {} }
W '=== 便携版原地更新开始 ==='
for ($i = 0; $i -lt 90; $i++) {
  $p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue
  if (-not $p) { break }
  Start-Sleep -Milliseconds 500
}
Start-Sleep -Seconds 1
$bak = '${psEscape(targetPortablePath)}.old'
try {
  if (Test-Path $bak) { Remove-Item $bak -Force -ErrorAction SilentlyContinue }
  if (Test-Path '${psEscape(targetPortablePath)}') { Move-Item '${psEscape(targetPortablePath)}' $bak -Force }
  Copy-Item '${psEscape(newPortablePath)}' '${psEscape(targetPortablePath)}' -Force
  $sz = (Get-Item '${psEscape(targetPortablePath)}').Length
  W ('新文件已写入，大小: ' + $sz)
  if ($sz -lt 20000000) { throw '新文件大小异常，执行回滚' }
  Start-Process -FilePath '${psEscape(targetPortablePath)}'
  W '新版便携程序已启动'
} catch {
  W ('更新异常，尝试回滚旧文件: ' + $_.Exception.Message)
  if (Test-Path $bak) {
    Copy-Item $bak '${psEscape(targetPortablePath)}' -Force -ErrorAction SilentlyContinue
    Start-Process -FilePath '${psEscape(targetPortablePath)}'
  }
}
W '=== 更新流程结束 ==='
`;
}

module.exports = {
  compareVersions,
  isValidVersion,
  parseManifestText,
  scanLocalExes,
  checkUpdates,
  checkGitHubRelease,
  hashFile,
  verifySha256,
  downloadWithCurl,
  encodePsCommand,
  buildInstallerPsScript,
  buildPortablePsScript,
  runCmd,
};
