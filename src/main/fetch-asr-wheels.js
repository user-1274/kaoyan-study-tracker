'use strict';

/**
 * 并行下载 faster-whisper 所需 Windows wheel 包到本地 wheelhouse，再用 pip 离线安装。
 *
 * 为什么用 curl.exe 而不是 Node fetch？
 * - Node 内置 fetch（undici）默认【不读取】HTTP_PROXY / HTTPS_PROXY 环境变量，在代理网络下会绕过代理直连导致卡死；
 * - Windows 10/11 系统自带的 curl.exe 自动使用代理环境变量，稳定性好得多。
 * 可靠性保障：
 * - 下载先写 .tmp，完成后用 zipfile 校验完整性再改名（绝不残留半截坏 wheel）；
 * - 腾讯云镜像优先、官方源回退、阿里云备用；
 * - 解析版本约束（如 tokenizers<1,>=0.13 / hf-xet<2.0.0）与历史版本回退（如 av 最新版不支持 Python 3.11 时自动找 av 18.x）。
 */

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

function runCmd(exe, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    execFile(exe, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0), stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function curlJson(url, timeoutMs = 25000) {
  const r = await runCmd('curl', ['-sL', '--fail', '--max-time', String(Math.max(5, Math.floor(timeoutMs / 1000))), url], timeoutMs + 5000);
  if (!r.ok) throw new Error(`curl 失败 (code=${r.code})`);
  return JSON.parse(r.stdout);
}

function parseReq(req) {
  const m = String(req).match(/^([A-Za-z0-9._-]+)(.*)$/);
  if (!m) return null;
  const name = m[1].toLowerCase().replace(/_/g, '-');
  let rest = m[2] || '';
  const semi = rest.indexOf(';');
  let marker = '';
  if (semi >= 0) { marker = rest.slice(semi + 1); rest = rest.slice(0, semi); }
  marker = marker.trim();

  if (marker && /extra\s*==/.test(marker)) return null;
  if (marker && /sys_platform\s*==\s*['"](linux|darwin)['"]/.test(marker) && !/\bor\b/.test(marker)) return null;

  const ltMatch = rest.match(/(?<![<>!=])<\s*(\d+(?:\.\d+)*)/);
  const gtMatch = rest.match(/>=\s*(\d+(?:\.\d+)*)/);
  return {
    name,
    ltVersion: ltMatch ? ltMatch[1] : null,
    minVersion: gtMatch ? gtMatch[1] : null,
  };
}

function versionTuple(v) {
  return String(v).split('.').map((x) => parseInt(x, 10) || 0);
}
function cmpVer(a, b) {
  const ta = versionTuple(a), tb = versionTuple(b);
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    if ((ta[i] || 0) !== (tb[i] || 0)) return (ta[i] || 0) - (tb[i] || 0);
  }
  return 0;
}

function versionAllowed(v, constraint) {
  if (!constraint) return true;
  if (constraint.ltVersion && cmpVer(v, constraint.ltVersion) >= 0) return false;
  if (constraint.minVersion && cmpVer(v, constraint.minVersion) < 0) return false;
  return true;
}

function pickWheel(urls, pyTag) {
  const pyVer = Number(pyTag.replace('cp', ''));
  const candidates = [];
  for (const u of urls || []) {
    const fn = u.filename || '';
    if (!fn.endsWith('.whl')) continue;
    if (fn.includes('win32.whl') && !fn.includes('win_amd64')) continue;
    if (!fn.includes('win_amd64') && !fn.includes('none-any')) continue;

    if (fn.includes('py3-none-any') || fn.includes('py2.py3-none-any')) { candidates.push({ u, score: 100 }); continue; }
    if (/-py3-none-win_amd64\.whl$/.test(fn)) { candidates.push({ u, score: 85 }); continue; }
    const m = fn.match(/-cp(\d+)-(cp\d+|abi3)-win_amd64\.whl$/);
    if (m) {
      const base = Number(m[1]);
      const isAbi3 = m[2] === 'abi3';
      if ((isAbi3 && base <= pyVer) || (!isAbi3 && base === pyVer)) {
        candidates.push({ u, score: base === pyVer ? 90 : 80 });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].u : null;
}

function pyVersionTuple(pyTag) {
  const n = Number(pyTag.replace('cp', ''));
  return [Math.floor(n / 100), n % 100];
}
function satisfiesPython(reqPy, pyTag) {
  if (!reqPy) return true;
  const [maj, min] = pyVersionTuple(pyTag);
  const cur = maj * 100 + min;
  for (const p of String(reqPy).split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = p.match(/^(>=|<=|==|<|>|~=)\s*(\d+)\.(\d+)/);
    if (!m) continue;
    const target = Number(m[2]) * 100 + Number(m[3]);
    const op = m[1];
    if (op === '>=' && cur < target) return false;
    if (op === '<=' && cur > target) return false;
    if (op === '>' && cur <= target) return false;
    if (op === '<' && cur >= target) return false;
    if (op === '==' && cur !== target) return false;
  }
  return true;
}

async function findPackageRelease(name, constraint, pyTag) {
  const rootJson = await curlJson(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, 25000);
  if (satisfiesPython(rootJson.info.requires_python, pyTag) && versionAllowed(rootJson.info.version, constraint)) {
    const w = pickWheel(rootJson.urls, pyTag);
    if (w) return { chosen: w, info: rootJson.info };
  }
  const versions = Object.keys(rootJson.releases || {})
    .filter((v) => /^\d+(\.\d+)+$/.test(v) && versionAllowed(v, constraint))
    .sort((a, b) => -cmpVer(a, b))
    .slice(0, 12);
  const results = [];
  for (let i = 0; i < versions.length; i += 4) {
    const batch = await Promise.all(versions.slice(i, i + 4).map(async (v) => {
      try { return await curlJson(`https://pypi.org/pypi/${encodeURIComponent(name)}/${v}/json`, 20000); } catch (_) { return null; }
    }));
    results.push(...batch.filter(Boolean));
  }
  for (const j of results) {
    if (!j || !satisfiesPython(j.info.requires_python, pyTag)) continue;
    const w = pickWheel(j.urls, pyTag);
    if (w) return { chosen: w, info: j.info };
  }
  return null;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() { while (idx < items.length) { const i = idx++; out[i] = await fn(items[i], i); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function resolveWheels(seedSpecs, pyTag, onLog) {
  const resolved = new Map();
  const queue = seedSpecs.map(parseReq).filter(Boolean);
  const visited = new Set();

  while (queue.length) {
    const batch = [];
    while (queue.length && batch.length < 16) {
      const item = queue.shift();
      if (visited.has(item.name)) continue;
      visited.add(item.name);
      batch.push(item);
    }
    if (!batch.length) break;
    onLog(`正在解析依赖包（${batch.map((b) => b.name).join(', ')}）…`);
    const found = await mapLimit(batch, 4, async (item) => {
      try {
        const r = await findPackageRelease(item.name, item, pyTag);
        return { item, r };
      } catch (e) {
        onLog(`查询 ${item.name} 失败：${e.message}`, 'warn');
        return { item, r: null };
      }
    });

    for (const { item, r } of found) {
      if (!r) { onLog(`警告：未找到 ${item.name} 兼容 wheel，将由离线 pip 报告缺失`, 'warn'); continue; }
      resolved.set(item.name, { name: item.name, filename: r.chosen.filename, url: r.chosen.url, size: r.chosen.size });
      for (const rq of (r.info.requires_dist || [])) {
        const dep = parseReq(rq);
        if (dep && !visited.has(dep.name)) queue.push(dep);
      }
    }
  }
  return [...resolved.values()];
}

function mirrorCandidates(url) {
  const prefix = 'https://files.pythonhosted.org/packages/';
  if (!url.startsWith(prefix)) return [url];
  const tail = url.slice(prefix.length);
  return [
    'https://mirrors.cloud.tencent.com/pypi/packages/' + tail,
    url,
    'https://mirrors.aliyun.com/pypi/packages/' + tail,
  ];
}

function curlDownloadToTmp(url, tmpFile, timeoutSec) {
  return new Promise((resolve) => {
    const child = spawn('curl', ['-sL', '--fail', '--max-time', String(timeoutSec), '-o', tmpFile, url], { windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve(false); }, (timeoutSec + 8) * 1000);
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

async function verifyZipWithPython(pythonExe, filePath) {
  const r = await runCmd(pythonExe, ['-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;z.close()', filePath], 30000);
  return r.ok;
}

async function downloadWheelChecked(item, dir, pythonExe) {
  const dest = path.join(dir, item.filename);
  if (fs.existsSync(dest)) {
    if ((!item.size || fs.statSync(dest).size === item.size) && (await verifyZipWithPython(pythonExe, dest))) return dest;
    try { fs.unlinkSync(dest); } catch (_) {}
  }

  for (const u of mirrorCandidates(item.url)) {
    const tmp = dest + '.' + Math.random().toString(36).slice(2, 7) + '.tmp';
    const ok = await curlDownloadToTmp(u, tmp, 150);
    if (ok && (await verifyZipWithPython(pythonExe, tmp))) {
      fs.renameSync(tmp, dest);
      return dest;
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  }
  throw new Error('下载或校验失败：' + item.filename);
}

async function downloadAndInstall({ pythonExe, wheelhouseDir, onLog = () => {} }) {
  fs.mkdirSync(wheelhouseDir, { recursive: true });
  const pyTagRes = await runCmd(pythonExe, ['-c', 'import sys;print(f"cp{sys.version_info.major}{sys.version_info.minor}")'], 15000);
  const pyTag = pyTagRes.stdout.trim();

  onLog(`目标 Python ABI：${pyTag}，开始解析 faster-whisper 依赖…`);
  const wheels = await resolveWheels(['faster-whisper', 'opencc-python-reimplemented', 'av', 'tokenizers', 'numpy', 'ctranslate2', 'onnxruntime'], pyTag, onLog);
  onLog(`共解析出 ${wheels.length} 个 wheel 包（约 ${(wheels.reduce((s, w) => s + (w.size || 0), 0) / 1048576).toFixed(0)} MB），开始并发下载（6 路并发，自动校验完整性）…`);

  let doneCount = 0;
  const failed = [];
  await mapLimit(wheels, 6, async (w) => {
    try {
      await downloadWheelChecked(w, wheelhouseDir, pythonExe);
    } catch (e) {
      failed.push(w.filename);
      onLog(`下载未成功：${w.filename}（${e.message}）`, 'warn');
    }
    doneCount++;
    onLog(`下载进度：${doneCount}/${wheels.length}（最新：${w.filename}）`);
  });

  onLog('下载阶段结束，开始执行 pip 离线安装…');
  const ins = await runCmd(pythonExe, ['-m', 'pip', 'install', '--no-index', '--find-links', wheelhouseDir, 'faster-whisper', 'opencc-python-reimplemented', '--no-cache-dir'], 180000);
  if (!ins.ok) {
    throw new Error('离线 pip 安装未成功（未下载到的包：' + (failed.slice(0, 3).join(', ') || '未知') + '）：' + (ins.stderr || ins.stdout).slice(-400));
  }
  return { ok: true, count: wheels.length };
}

module.exports = { downloadAndInstall, resolveWheels, pickWheel, parseReq, versionAllowed };
