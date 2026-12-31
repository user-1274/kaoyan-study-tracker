'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');

const svc = require('../src/main/services/update-service');
const gh = require('../scripts/github-api-sync');

const tmpDirs = [];
function tempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ky-upd-test-'));
  tmpDirs.push(d);
  return d;
}

test.after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
  }
});

test('版本号语义化比较与有效性校验', () => {
  assert.equal(svc.compareVersions('1.1.0', '1.0.0'), 1);
  assert.equal(svc.compareVersions('1.0.9', '1.0.10'), -1);
  assert.equal(svc.compareVersions('v1.2.0', '1.2.0'), 0);
  assert.equal(svc.compareVersions('1.2.0', '1.2.0-beta.1'), 1, '正式版高于预发布版');
  assert.ok(svc.isValidVersion('1.2.3'));
  assert.ok(!svc.isValidVersion('latest'));
});

test('更新清单解析：JSON（相对路径解析）与 latest.yml 格式兼容', () => {
  const dir = tempDir();
  const json = JSON.stringify({ version: '2.0.0', notes: '测试更新', nsis: { filename: 'a-2.0.0-x64.exe', sha256: 'ABC' } });
  const m1 = svc.parseManifestText(json, { localDir: dir });
  assert.equal(m1.version, '2.0.0');
  assert.equal(m1.nsis.localPath, path.join(dir, 'a-2.0.0-x64.exe'));
  assert.equal(m1.nsis.sha256, 'abc');

  const yml = `version: 2.1.0\nfiles:\n  - url: test-setup.exe\n    sha512: abc==\n    size: 12345\npath: test-setup.exe\nsha512: abc==\nreleaseDate: '2026-12-31T10:00:00.000Z'\n`;
  const m2 = svc.parseManifestText(yml, { baseUrl: 'https://example.com/releases/download/v2.1.0/latest.yml' });
  assert.equal(m2.version, '2.1.0');
  assert.equal(m2.nsis.url, 'https://example.com/releases/download/v2.1.0/test-setup.exe');
  assert.equal(m2.nsis.size, 12345);
});

test('本地更新源检查：有清单精确匹配 + 无清单扫描 exe 文件名找最高版本', async () => {
  const dir = tempDir();
  // 无清单模式
  fs.writeFileSync(path.join(dir, '考研学习进度助手-1.2.0-x64.exe'), 'dummy-old');
  fs.writeFileSync(path.join(dir, '考研学习进度助手-1.3.0-x64.exe'), 'dummy-new-content');
  fs.writeFileSync(path.join(dir, '考研学习进度助手-1.5.0-便携版.exe'), 'dummy-portable');

  const r1 = await svc.checkUpdates({ currentVersion: '1.1.0', sourceType: 'local', localDir: dir });
  assert.equal(r1.hasUpdate, true);
  assert.equal(r1.latestVersion, '1.5.0', '应选最高版本 1.5.0');
  assert.ok(r1.portable && r1.portable.exists);

  // 写入 latest.json 优先按清单版本与精确文件名
  fs.writeFileSync(path.join(dir, '考研学习进度助手-1.3.0-x64.exe'), 'installer-bytes');
  const buf = fs.readFileSync(path.join(dir, '考研学习进度助手-1.3.0-x64.exe'));
  const sha = require('crypto').createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({
    version: '1.3.0',
    nsis: { filename: '考研学习进度助手-1.3.0-x64.exe', size: buf.length, sha256: sha },
  }));
  const r2 = await svc.checkUpdates({ currentVersion: '1.1.0', sourceType: 'local', localDir: dir });
  assert.equal(r2.latestVersion, '1.3.0');
  assert.ok(r2.nsis.localPath.endsWith('考研学习进度助手-1.3.0-x64.exe'));
  assert.equal(await svc.verifySha256(r2.nsis.localPath, sha), true);
  // 哈希错误时校验不通过
  assert.equal(await svc.verifySha256(r2.nsis.localPath, '0'.repeat(64)), false);
});

test('在线更新源端到端（本地 HTTP 服务 + 真实 curl.exe 下载）：下载成功 + 哈希篡改拒绝', async () => {
  const payload = Buffer.from('MZ-fake-installer-binary-content-for-hash-test-' + 'x'.repeat(200000));
  const crypto = require('crypto');
  const goodSha = crypto.createHash('sha256').update(payload).digest('hex');
  let shaInManifest = goodSha;

  const server = http.createServer((req, res) => {
    if (req.url === '/latest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: '9.9.9',
        notes: '在线更新测试',
        nsis: { url: 'pkg.exe', size: payload.length, sha256: shaInManifest },
      }));
    } else if (req.url === '/pkg.exe') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length });
      res.end(payload);
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const info = await svc.checkUpdates({ currentVersion: '1.0.0', sourceType: 'http', url: `http://127.0.0.1:${port}/latest.json` });
    assert.equal(info.hasUpdate, true);
    assert.equal(info.latestVersion, '9.9.9');
    assert.equal(info.nsis.url, `http://127.0.0.1:${port}/pkg.exe`);

    const dir = tempDir();
    const dest = path.join(dir, 'downloaded.exe');
    const res = await svc.downloadWithCurl({ url: info.nsis.url, destPath: dest, expectedSize: payload.length, expectedSha256: goodSha });
    assert.ok(fs.existsSync(res.path));
    assert.deepEqual(fs.readFileSync(res.path), payload);

    // 篡改 sha256 -> 拒绝且不生成最终文件
    shaInManifest = 'f'.repeat(64);
    const dest2 = path.join(dir, 'bad.exe');
    await assert.rejects(
      svc.downloadWithCurl({ url: info.nsis.url, destPath: dest2, expectedSize: payload.length, expectedSha256: shaInManifest }),
      /SHA-256 完整性校验未通过/
    );
    assert.equal(fs.existsSync(dest2), false);
    assert.equal(fs.existsSync(dest2 + '.download'), false);
  } finally {
    server.close();
  }
});

test('PowerShell 接力更新脚本：UTF-16 Base64 编码与 AST 语法静态解析通过（绝不执行安装命令）', async () => {
  const samplePid = process.pid; // 当前测试进程 PID（脚本只被解析不运行，不会操作该进程）
  const installerScript = svc.buildInstallerPsScript({
    pid: samplePid,
    installerPath: "C:\\测试'目录\\考研助手-1.2.0-x64.exe",
    exePath: 'C:\\Users\\测试用户\\安装目录\\考研助手.exe',
    logPath: 'C:\\Temp\\log.txt',
    silent: true,
  });
  const portableScript = svc.buildPortablePsScript({
    pid: samplePid,
    newPortablePath: 'C:\\临时\\新.exe',
    targetPortablePath: "C:\\用户桌面\\考研'助手.exe",
    logPath: 'C:\\Temp\\log2.txt',
  });

  for (const script of [installerScript, portableScript]) {
    const enc = svc.encodePsCommand(script);
    const checkCmd = `$s = [System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${enc}')); [scriptblock]::Create($s) | Out-Null; Write-Output 'PARSE_OK'`;
    const out = await new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-Command', checkCmd], { timeout: 30000, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(new Error('PowerShell 解析失败: ' + stderr + ' ' + err.message));
        else resolve(stdout);
      });
    });
    assert.ok(out.includes('PARSE_OK'));
  }
  // 验证单引号转义正确（PowerShell 内 '' 表示一个单引号，不存在未转义打断字符串）
  assert.ok(installerScript.includes("C:\\测试''目录\\考研助手-1.2.0-x64.exe"));
});

test('GitHub 同步脚本辅助函数：blob sha 一致性、Token 脱敏、参数解析', () => {
  // git hash-object 等价算法校验
  const sha = gh.gitBlobSha(Buffer.from('hello\n'));
  assert.equal(sha, 'ce013625030ba8dba906f756967f9e9ca394464a');
  assert.equal(gh.maskToken('Authorization: Bearer ghp_secret123', 'ghp_secret123'), 'Authorization: Bearer ***TOKEN***');
  const opts = gh.parseArgs(['--public', '--repo', 'foo/bar', '--skip-release']);
  assert.equal(opts.isPublic, true);
  assert.equal(opts.repo, 'foo/bar');
  assert.equal(opts.skipRelease, true);
  const clText = require('fs').readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  const notes = gh.extractNotesForVersion(clText, '1.1.0');
  assert.ok(notes.includes('视频笔记'));
  assert.ok(!notes.includes('1.2.0'), '不应混入其它版本段落');
  const notes12 = gh.extractNotesForVersion(clText, '1.2.0');
  assert.ok(notes12.includes('自动开始计时'));
  assert.ok(!notes12.includes('Cherry-pick-不存在'), '格式正常');
});

test('UpdaterManager 状态机：发现新版本 -> 本地包校验就绪 -> 忽略版本（不执行安装）', async () => {
  const { Database } = require('../src/main/database');
  const { UpdaterManager } = require('../src/main/updater-manager');
  const dbDir = tempDir();
  const db = await Database.open({ dataDir: dbDir });
  try {
    const pkgDir = tempDir();
    const exePath = path.join(pkgDir, '考研学习进度助手-2.2.2-x64.exe');
    const content = Buffer.from('fake-installer-for-manager-test');
    fs.writeFileSync(exePath, content);
    const sha = require('crypto').createHash('sha256').update(content).digest('hex');
    fs.writeFileSync(path.join(pkgDir, 'latest.json'), JSON.stringify({
      version: '2.2.2',
      notes: '管理器测试',
      nsis: { filename: '考研学习进度助手-2.2.2-x64.exe', size: content.length, sha256: sha },
    }));

    let pushedEvents = 0;
    const mgr = new UpdaterManager({
      db, userDataDir: dbDir, appVersion: '1.1.0', isPackaged: false,
      onEvent: () => { pushedEvents++; },
      onQuitForInstall: () => { throw new Error('测试中绝不应触发退出安装！'); },
    });
    db.updateSettings({ update_source_type: 'local', update_local_dir: pkgDir });

    const s1 = await mgr.check({ manual: true });
    assert.equal(s1.status, 'available');
    assert.equal(s1.latestVersion, '2.2.2');
    assert.ok(pushedEvents >= 2);

    const s2 = await mgr.download();
    assert.equal(s2.status, 'downloaded');
    assert.equal(s2.hasPrepared, true);
    assert.equal(s2.prepared.isInstaller, true);
    assert.equal(s2.prepared.path, exePath);

    // 忽略后自动检查不再提示
    mgr.ignoreThisVersion();
    const s3 = await mgr.check({ manual: false });
    assert.equal(s3.status, 'idle');
    // 手动检查仍会显示
    const s4 = await mgr.check({ manual: true });
    assert.equal(s4.status, 'available');
  } finally { db.close(); }
});
