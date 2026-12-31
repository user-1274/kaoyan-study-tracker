'use strict';

/**
 * 一键同步源码与 Release 到 GitHub（纯 GitHub REST API 通道，绕过 github.com 网页域名限制）
 *
 * 背景：本机网络实测 github.com 网页/git push 域名被代理拦截超时，而 api.github.com 与
 * uploads.github.com 均正常连通。因此本脚本不执行 git push / gh 上传子命令，而是：
 *   - 源码：通过 api.github.com 的 Git Data API（blobs -> tree -> commit -> refs）增量上传 git 跟踪文件
 *   - 安装包：通过 uploads.github.com 上传 Release 二进制附件（.exe / latest.yml / latest.json）
 *
 * 授权方式（任选其一，脚本绝不把 Token 写入任何文件或日志）：
 *   1. 环境变量 GH_TOKEN（或 GITHUB_TOKEN）：set GH_TOKEN=xxx && npm run github:sync
 *   2. 已登录 gh CLI：先运行 gh auth login，脚本自动执行 `gh auth token` 读取登录态
 *
 * 用法：
 *   node scripts/github-api-sync.js                       # 默认同步到 <当前用户>/kaoyan-study-tracker（私有仓库）
 *   node scripts/github-api-sync.js --public              # 建公开仓库（默认私有！）
 *   node scripts/github-api-sync.js --repo owner/repo     # 指定已有仓库
 *   node scripts/github-api-sync.js --skip-release        # 只同步源码，不发 Release 不上传 exe
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function maskToken(str, token) {
  const s = String(str || '');
  return token ? s.split(token).join('***TOKEN***') : s;
}

function gitBlobSha(buf) {
  const len = Buffer.isBuffer(buf) ? buf.length : Buffer.byteLength(buf);
  return crypto.createHash('sha1').update(`blob ${len}\0`).update(buf).digest('hex');
}

function extractNotesForVersion(changelogText, version) {
  const text = String(changelogText || '');
  const escaped = String(version || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?:^|\\n)##\\s*\\[?v?' + escaped + '\\]?[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)');
  const m = text.match(re);
  return m ? m[1].trim() : `考研学习进度助手 v${version} 自动构建版本。`;
}

function parseArgs(argv) {
  const opts = { isPublic: true, skipRelease: false, repo: '', name: 'kaoyan-study-tracker', version: PKG.version };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--public') opts.isPublic = true;
    else if (a === '--private') opts.isPublic = false;
    else if (a === '--skip-release') opts.skipRelease = true;
    else if (a === '--repo') opts.repo = argv[++i];
    else if (a === '--name') opts.name = argv[++i];
    else if (a === '--version') opts.version = argv[++i];
  }
  return opts;
}

// 使用 Python（OpenSSL）常驻桥进程发送 HTTPS 请求，规避 Windows curl.exe (Schannel) 在代理 TLS 重协商下的 curl=43 缺陷
class PyHttpBridge {
  constructor() {
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
  }

  ensureChild() {
    if (this.child && this.child.exitCode === null) return;
    const script = path.join(__dirname, 'py-http-bridge.py');
    this.child = spawn('python', ['-u', script], { cwd: ROOT, windowsHide: true });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
        } catch (_) {}
      }
    });
    const failAll = (reason) => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('HTTP bridge process exited: ' + reason));
      }
      this.pending.clear();
      this.child = null;
    };
    this.child.on('error', (e) => failAll(e.message));
    this.child.on('close', (code) => failAll('code=' + code));
  }

  send(payload, timeoutMs) {
    this.ensureChild();
    const id = this.nextId++;
    payload.id = id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`HTTP bridge request timeout after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify(payload) + '\n', 'utf8');
    });
  }

  close() {
    if (this.child) {
      try { this.child.kill(); } catch (_) {}
      this.child = null;
    }
  }
}

const globalBridge = new PyHttpBridge();
process.on('exit', () => globalBridge.close());

class GitHubApiClient {
  constructor(token) {
    this.token = token;
  }

  baseHeaders(extraObj = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'kaoyan-tracker-github-sync',
      ...extraObj,
    };
  }

  close() { globalBridge.close(); }

  async request(method, url, bodyObj = null, opts = {}) {
    const headers = this.baseHeaders(opts.headersObj || {});
    let bodyBase64 = null;
    if (opts.filePath) {
      headers['Content-Type'] = 'application/octet-stream';
    } else if (bodyObj !== null && bodyObj !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyBase64 = Buffer.from(JSON.stringify(bodyObj), 'utf8').toString('base64');
    }
    const timeoutMs = opts.timeoutMs || (opts.filePath ? 900000 : 60000);
    const r = await globalBridge.send({
      method,
      url,
      headers,
      bodyBase64,
      uploadFile: opts.filePath || null,
      timeoutSec: Math.ceil(timeoutMs / 1000),
    }, timeoutMs + 10000);

    const httpStatus = r.status || 0;
    const bodyText = r.bodyBase64 ? Buffer.from(r.bodyBase64, 'base64').toString('utf8') : '';
    let json = null;
    try { json = JSON.parse(bodyText); } catch (_) {}

    if (httpStatus < 200 || httpStatus >= 300 || r.error) {
      const msg = r.error || (json && json.message ? json.message : bodyText.slice(0, 300));
      const err = new Error(maskToken(`GitHub API ${method} ${url.replace('https://api.github.com', '')} 失败 (HTTP ${httpStatus || '网络错误'})：${msg}`, this.token));
      err.status = httpStatus || 0;
      throw err;
    }
    return json !== null ? json : bodyText;
  }

  async requestAllow404(method, url, bodyObj = null) {
    try {
      return await this.request(method, url, bodyObj);
    } catch (e) {
      if (e.status === 404) return null;
      // GitHub 对新建无任何提交的空仓库，查询 git ref 返回 409 "Git Repository is empty."
      if (e.status === 409 && /Git Repository is empty|Reference does not exist/i.test(e.message)) return null;
      throw e;
    }
  }
}

function listLocalGitFiles() {
  const { execFileSync } = require('child_process');
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  const files = out.split('\0').filter(Boolean).filter((rel) => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return false;
    const st = fs.statSync(abs);
    return st.size < 90 * 1024 * 1024; // GitHub 单 blob API 建议 <50MB，超过 90MB 跳过
  });
  return files.map((rel) => {
    const abs = path.join(ROOT, rel);
    const buf = fs.readFileSync(abs);
    return { path: rel.replace(/\\/g, '/'), absPath: abs, sha: gitBlobSha(buf), buf };
  });
}

async function mapLimit(items, limit, fn) {
  let idx = 0;
  async function worker() { while (idx < items.length) { const i = idx++; await fn(items[i], i); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function getToken() {
  let t = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  if (t) return t;
  try {
    const { execFileSync } = require('child_process');
    t = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
  } catch (_) {}
  return t;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const token = await getToken();
  if (!token) {
    console.error([
      '【需要先完成 GitHub 授权】脚本没有找到 GitHub Token。',
      '',
      '方式一（推荐，最简单）：在本机打开终端运行一次 gh auth login（按提示用浏览器登录），登录成功后重新执行本脚本即可（脚本会自动读取 gh 登录态）。',
      '方式二：创建一个 GitHub Token（需要 repo 权限）后在终端执行：',
      '  PowerShell: $env:GH_TOKEN="你的token"; npm run github:sync',
      '  CMD/GitBash: set GH_TOKEN=你的token && npm run github:sync',
      '',
      '说明：Token 不会被写入任何文件或日志。仓库默认创建为【私有】（如需公开加 --public）。',
    ].join('\n'));
    process.exit(2);
  }

  const api = new GitHubApiClient(token);
  console.log('1. 验证 GitHub 身份…');
  const me = await api.request('GET', 'https://api.github.com/user');
  console.log(`   已登录账号：${me.login}`);

  let owner = me.login;
  let repoName = opts.name;
  if (opts.repo) {
    const parts = opts.repo.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').split('/').filter(Boolean);
    if (parts.length !== 2) throw new Error('--repo 参数格式应为 owner/repo');
    [owner, repoName] = parts;
  }

  // 更新 build-info.json 与 package.json publish.owner/repo 使软件内更新源自动识别仓库
  const buildInfoPath = path.join(ROOT, 'src', 'main', 'build-info.json');
  const bi = fs.existsSync(buildInfoPath) ? JSON.parse(fs.readFileSync(buildInfoPath, 'utf8')) : {};
  bi.githubRepo = `${owner}/${repoName}`;
  fs.mkdirSync(path.dirname(buildInfoPath), { recursive: true });
  fs.writeFileSync(buildInfoPath, JSON.stringify(bi, null, 2), 'utf8');

  // 配置 origin remote（仅写本地 git 配置，不执行 push）
  try {
    const { execFileSync } = require('child_process');
    const remotes = execFileSync('git', ['remote'], { cwd: ROOT, encoding: 'utf8' }).split(/\r?\n/);
    const url = `https://github.com/${owner}/${repoName}.git`;
    if (remotes.includes('origin')) execFileSync('git', ['remote', 'set-url', 'origin', url], { cwd: ROOT });
    else execFileSync('git', ['remote', 'add', 'origin', url], { cwd: ROOT });
  } catch (_) {}

  // 更新 package.json 里的 publish owner/repo，之后打包 latest.yml 指向正确仓库
  try {
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    if (Array.isArray(p.build && p.build.publish) && p.build.publish.length) {
      p.build.publish[0].owner = owner;
      p.build.publish[0].repo = repoName;
      fs.writeFileSync(path.join(ROOT, 'package.json'), JSON.stringify(p, null, 2) + '\n', 'utf8');
    }
  } catch (e) {
    console.warn('更新 package.json publish 配置失败（不影响本次同步）：', e.message);
  }

  console.log(`2. 检查仓库 ${owner}/${repoName}（目标可见性：${opts.isPublic ? '公开 public' : '私有 private'}）…`);
  let repo = await api.requestAllow404('GET', `https://api.github.com/repos/${owner}/${repoName}`);
  if (!repo) {
    if (owner !== me.login) throw new Error(`仓库 ${owner}/${repoName} 不存在，且 owner 与当前登录账号不一致，请先在 GitHub 创建该仓库或确认 Token 权限。`);
    repo = await api.request('POST', 'https://api.github.com/user/repos', {
      name: repoName,
      private: !opts.isPublic,
      description: '纯本地考研学习进度助手（数二/英二/408 + 视频笔记 + 自动更新）',
      auto_init: false,
    });
    console.log('   已创建仓库：' + repo.html_url);
  } else {
    console.log('   使用已有仓库：' + repo.html_url);
  }

  // 读取远程分支最新状态
  let branch = repo.default_branch || 'main';
  let baseRef = await api.requestAllow404('GET', `https://api.github.com/repos/${owner}/${repoName}/git/ref/heads/${branch}`);
  if (!baseRef && branch !== 'main') {
    branch = 'main';
    baseRef = await api.requestAllow404('GET', `https://api.github.com/repos/${owner}/${repoName}/git/ref/heads/main`);
  }

  // GitHub 限制：零提交的空仓库调用 Git Data API（如 POST /git/blobs）会报 409 "Git Repository is empty"
  // 必须先通过 Contents API 提交一个初始文件激活仓库，再进行增量 Tree/Commit 推送
  if (!baseRef) {
    console.log('   远程为零提交空仓库，先通过 Contents API 写入 README.md 初始化首个提交…');
    const localReadme = path.join(ROOT, 'README.md');
    const contentB64 = fs.existsSync(localReadme)
      ? fs.readFileSync(localReadme).toString('base64')
      : Buffer.from('# kaoyan-study-tracker\n').toString('base64');
    await api.request('PUT', `https://api.github.com/repos/${owner}/${repoName}/contents/README.md`, {
      message: 'chore: initial commit (initialize repository)',
      content: contentB64,
      branch,
    });
    baseRef = await api.request('GET', `https://api.github.com/repos/${owner}/${repoName}/git/ref/heads/${branch}`);
  }

  async function buildAndPushCommit(parentSha, baseTreeSha) {
    const localFiles = listLocalGitFiles();
    console.log(`3. 本地待同步文件共 ${localFiles.length} 个（已自动排除 node_modules / dist 等）…`);

    let remoteBlobs = new Map();
    if (baseTreeSha) {
      const tree = await api.request('GET', `https://api.github.com/repos/${owner}/${repoName}/git/trees/${baseTreeSha}?recursive=1`);
      for (const item of tree.tree || []) {
        if (item.type === 'blob') remoteBlobs.set(item.path, item.sha);
      }
    }

    const localMap = new Map(localFiles.map((f) => [f.path, f]));
    const toUpload = localFiles.filter((f) => remoteBlobs.get(f.path) !== f.sha);
    const deleted = [...remoteBlobs.keys()].filter((p) => !localMap.has(p));
    console.log(`   新增/变更 ${toUpload.length} 个文件，删除 ${deleted.length} 个远程文件（相同哈希文件自动跳过上传）`);

    if (baseTreeSha && toUpload.length === 0 && deleted.length === 0) {
      console.log('   远程文件树与本地完全一致，无需创建新提交。');
      return { sha: parentSha, unchanged: true };
    }

    let done = 0;
    await mapLimit(toUpload, 2, async (f) => {
      await api.request('POST', `https://api.github.com/repos/${owner}/${repoName}/git/blobs`, {
        content: f.buf.toString('base64'),
        encoding: 'base64',
      });
      done++;
      if (done % 10 === 0 || done === toUpload.length) process.stdout.write(`\r   上传文件内容：${done}/${toUpload.length}   `);
    });
    if (toUpload.length) process.stdout.write('\n');

    // 增量树：只提交变更文件和删除标记（无 base_tree 时提交全量）
    const treeItems = [];
    for (const f of toUpload) {
      treeItems.push({ path: f.path, mode: '100644', type: 'blob', sha: f.sha });
    }
    for (const p of deleted) treeItems.push({ path: p, mode: '100644', type: 'blob', sha: null });

    const treeRes = await api.request('POST', `https://api.github.com/repos/${owner}/${repoName}/git/trees`, {
      base_tree: baseTreeSha || undefined,
      tree: treeItems,
    });
    const newTreeSha = treeRes.sha;

    const { execFileSync } = require('child_process');
    let localSubject = `release: v${opts.version} 同步源码`;
    try { localSubject = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: ROOT, encoding: 'utf8' }).trim() || localSubject; } catch (_) {}

    const commit = await api.request('POST', `https://api.github.com/repos/${owner}/${repoName}/git/commits`, {
      message: `[API-Sync] ${localSubject}`,
      tree: newTreeSha || baseTreeSha,
      parents: parentSha ? [parentSha] : [],
    });
    console.log('   已创建提交：' + commit.sha.slice(0, 10));

    if (!parentSha) {
      await api.request('POST', `https://api.github.com/repos/${owner}/${repoName}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha: commit.sha,
      });
    } else {
      await api.request('PATCH', `https://api.github.com/repos/${owner}/${repoName}/git/refs/heads/${branch}`, {
        sha: commit.sha,
        force: false,
      });
    }
    return { sha: commit.sha, unchanged: false };
  }

  let commitSha;
  const getParentTree = async (pSha) => {
    const c = await api.request('GET', `https://api.github.com/repos/${owner}/${repoName}/git/commits/${pSha}`);
    return c.tree.sha;
  };

  try {
    const pSha = baseRef ? baseRef.object.sha : null;
    const baseTreeSha = pSha ? await getParentTree(pSha) : null;
    const res = await buildAndPushCommit(pSha, baseTreeSha);
    commitSha = res.sha;
  } catch (e) {
    // 分支并发非快进时刷新父提交重试一次（不强制覆盖）
    if (/non-fast-forward|force|422|reference update/i.test(e.message) && baseRef) {
      console.warn('   检测到远程分支有更新，正在基于最新远程提交重新合并…');
      const freshRef = await api.request('GET', `https://api.github.com/repos/${owner}/${repoName}/git/ref/heads/${branch}`);
      const freshCommit = await api.request('GET', `https://api.github.com/repos/${owner}/${repoName}/git/commits/${freshRef.object.sha}`);
      commitSha = (await buildAndPushCommit(freshCommit.sha, freshCommit.tree.sha)).sha;
    } else {
      throw e;
    }
  }

  console.log(`   分支 ${branch} 已同步到提交 ${commitSha.slice(0, 10)}`);

  if (opts.skipRelease) {
    console.log('已按参数 --skip-release 跳过 Release 创建与安装包上传。');
    return;
  }

  console.log(`4. 创建/更新 GitHub Release v${opts.version} 并上传安装包附件…`);
  const tag = `v${opts.version}`;
  let rel = await api.requestAllow404('GET', `https://api.github.com/repos/${owner}/${repoName}/releases/tags/${tag}`);
  let notes = `考研学习进度助手 v${opts.version}`;
  try { notes = extractNotesForVersion(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'), opts.version); } catch (_) {}
  if (!rel) {
    rel = await api.request('POST', `https://api.github.com/repos/${owner}/${repoName}/releases`, {
      tag_name: tag,
      target_commitish: branch,
      name: `考研学习进度助手 v${opts.version}`,
      body: notes,
      draft: false,
      prerelease: false,
    });
    console.log('   已创建 Release：' + rel.html_url);
  } else {
    await api.request('PATCH', `https://api.github.com/repos/${owner}/${repoName}/releases/${rel.id}`, { body: notes });
    console.log('   更新已有 Release：' + rel.html_url);
  }

  const candidates = [
    path.join(ROOT, 'dist', `kaoyan-tracker-setup-${opts.version}.exe`),
    path.join(ROOT, 'dist', `kaoyan-tracker-portable-${opts.version}.exe`),
    path.join(ROOT, 'dist', 'latest.yml'),
    path.join(ROOT, 'dist', 'latest.json'),
  ].filter((p) => fs.existsSync(p));

  if (!candidates.length) console.warn('   警告：dist 目录未找到 v' + opts.version + ' 安装包，请先运行 npm run dist 打包！');

  const existingAssets = await api.request('GET', `https://api.github.com/repos/${owner}/${repoName}/releases/${rel.id}/assets`);
  const uploadBase = `https://uploads.github.com/repos/${owner}/${repoName}/releases/${rel.id}/assets`;

  for (const file of candidates) {
    const name = path.basename(file);
    const old = (existingAssets || []).find((a) => a.name === name);
    if (old) {
      await api.request('DELETE', `https://api.github.com/repos/${owner}/${repoName}/releases/assets/${old.id}`);
    }
    const sizeMB = (fs.statSync(file).size / 1048576).toFixed(1);
    const t0 = Date.now();
    process.stdout.write(`   正在上传 ${name}（${sizeMB} MB）…`);
    await api.request('POST', `${uploadBase}?name=${encodeURIComponent(name)}`, null, {
      filePath: file,
      timeoutMs: 900000,
    });
    process.stdout.write(` 完成（${((Date.now() - t0) / 1000).toFixed(1)}s）\n`);
  }

  console.log([
    '',
    '✅ GitHub 同步完成！',
    `仓库地址：${repo.html_url}`,
    `Release：${rel.html_url}`,
    `以后在软件内「设置 → 软件更新」选择「GitHub Releases 仓库」，默认仓库已识别为 ${owner}/${repoName}。`,
    '注意：如果本机网络代理仍拦截 GitHub Release 附件下载，软件内下载安装包会失败，可切回「本地文件夹更新源」（本地更新源在本机始终稳定可用）。',
  ].join('\n'));
  api.close();
}

module.exports = { gitBlobSha, extractNotesForVersion, parseArgs, maskToken };

if (require.main === module) {
  main().catch((e) => {
    console.error('\n同步失败：', e.message);
    process.exit(1);
  });
}
