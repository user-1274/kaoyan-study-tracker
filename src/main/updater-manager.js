'use strict';

/**
 * 更新管理器（主进程状态机）
 * 原则：默认只自动检查并提醒；可选自动下载好安装包；安装重启必须经用户确认，绝不后台擅自重启打断学习。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const svc = require('./services/update-service');

class UpdaterManager {
  constructor({ db, userDataDir, appVersion, isPackaged, portableExePath, appExePath, onEvent, onQuitForInstall }) {
    this.db = db;
    this.userDataDir = userDataDir;
    this.appVersion = appVersion;
    this.isPackaged = isPackaged;
    this.portableExePath = portableExePath || ''; // electron-builder 便携版环境变量指向原始便携 exe 路径
    this.appExePath = appExePath; // process.execPath（安装版重启后要启动的 exe）
    this.onEvent = onEvent || (() => {});
    this.onQuitForInstall = onQuitForInstall || (() => {});

    this.info = null;
    this.cancelToken = null;
    this.state = {
      status: 'idle',
      currentVersion: this.appVersion,
      runtimeKind: this.portableExePath ? '便携版' : (isPackaged ? '安装版' : '源码运行'),
      latestVersion: '',
      notes: '',
      buildTime: '',
      sourceDesc: '',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      stageText: '',
      error: '',
      prepared: null,
      hasPrepared: false,
      canAutoUpdate: true,
    };
  }

  emit() {
    this.onEvent({ ...this.state });
  }

  getState() {
    return { ...this.state };
  }

  getDefaultLocalDir() {
    const settings = this.db.getAllSettings();
    if (settings.update_local_dir && settings.update_local_dir.trim()) return settings.update_local_dir.trim();
    try {
      const infoPath = path.join(__dirname, 'build-info.json');
      if (fs.existsSync(infoPath)) {
        const bi = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        if (bi.workspaceRoot) {
          const d = path.join(bi.workspaceRoot, 'dist');
          if (fs.existsSync(d)) return d;
        }
      }
    } catch (_) {}
    return path.join(process.cwd(), 'dist');
  }

  getDefaultGithubRepo() {
    try {
      const infoPath = path.join(__dirname, 'build-info.json');
      if (fs.existsSync(infoPath)) {
        const bi = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        if (bi.githubRepo) return bi.githubRepo;
      }
    } catch (_) {}
    return '';
  }

  getSettingsSummary() {
    const s = this.db.getAllSettings();
    return {
      update_source_type: s.update_source_type || 'local',
      update_local_dir: this.getDefaultLocalDir(),
      custom_local_dir: s.update_local_dir || '',
      update_url: s.update_url || '',
      update_github_repo: s.update_github_repo || this.getDefaultGithubRepo(),
      has_github_token: !!s.github_token,
      auto_check_updates: s.auto_check_updates !== false,
      auto_download_updates: !!s.auto_download_updates,
    };
  }

  saveUpdateSettings(patch) {
    const allowed = {};
    for (const k of ['update_source_type', 'update_local_dir', 'update_url', 'update_github_repo', 'github_token', 'auto_check_updates', 'auto_download_updates']) {
      if (patch[k] !== undefined) allowed[k] = patch[k];
    }
    if (allowed.update_source_type && !['local', 'http', 'github'].includes(allowed.update_source_type)) delete allowed.update_source_type;
    this.db.updateSettings(allowed);
    this.state.prepared = null;
    this.state.hasPrepared = false;
    if (this.state.status === 'downloaded') this.state.status = this.info && this.info.hasUpdate ? 'available' : 'idle';
    this.emit();
    return this.getSettingsSummary();
  }

  pickTargetEntry(info) {
    const isPortableRuntime = !!this.portableExePath;
    if (isPortableRuntime) {
      const p = info.portable;
      const n = info.nsis;
      return p || n || null;
    }
    return info.nsis || info.portable || null;
  }

  isInstallerPath(p, entry) {
    if (entry && entry.isPortable) return false;
    const f = String((entry && entry.filename) || p || '').toLowerCase();
    return f.endsWith('.exe') && !f.includes('便携') && !f.includes('portable');
  }

  async check({ manual = true } = {}) {
    if (['checking', 'downloading', 'installing'].includes(this.state.status)) return this.getState();
    const settings = this.db.getAllSettings();
    this.state.status = 'checking';
    this.state.error = '';
    this.state.stageText = '正在检查新版本…';
    this.emit();

    try {
      const info = await svc.checkUpdates({
        currentVersion: this.appVersion,
        sourceType: settings.update_source_type || 'local',
        localDir: this.getDefaultLocalDir(),
        url: settings.update_url,
        githubRepo: settings.update_github_repo || this.getDefaultGithubRepo(),
        githubToken: settings.github_token || '',
      });
      this.info = info;

      // 自动检查命中用户“忽略此版本”时保持安静
      if (!manual && info.hasUpdate && settings.ignored_update_version === info.latestVersion) {
        this.state.status = 'idle';
        this.state.stageText = '';
        this.emit();
        return this.getState();
      }

      this.state.checkedAt = Date.now();
      this.state.latestVersion = info.latestVersion;
      this.state.notes = info.notes;
      this.state.buildTime = info.buildTime;
      this.state.sourceDesc = info.sourceDesc;

      if (info.hasUpdate) {
        this.state.status = 'available';
        this.state.progress = 0;
        this.state.stageText = '发现新版本 v' + info.latestVersion;
        const target = this.pickTargetEntry(info);
        this.state.prepared = null;
        this.state.hasPrepared = false;
        this.state.canAutoUpdate = !!target;
        if (!target) this.state.stageText = '发现新版本，但清单里未找到可安装包';
      } else {
        this.state.status = 'up-to-date';
        this.state.prepared = null;
        this.state.hasPrepared = false;
        this.state.progress = 1;
        this.state.stageText = '当前已是最新版本（v' + this.appVersion + '）';
      }
      this.emit();

      if (this.state.status === 'available' && settings.auto_download_updates) {
        this.download().catch(() => {});
      }
      return this.getState();
    } catch (err) {
      this.state.status = 'error';
      this.state.error = err && err.message ? err.message : String(err);
      this.state.stageText = '检查更新失败';
      this.emit();
      return this.getState();
    }
  }

  async download() {
    if (!this.info || !this.info.hasUpdate) throw new Error('请先点击「检查更新」');
    if (['downloading', 'installing'].includes(this.state.status)) return this.getState();

    const entry = this.pickTargetEntry(this.info);
    if (!entry) throw new Error('更新清单中没有找到对应本程序的安装包（nsis/portable）');

    const isInstaller = this.isInstallerPath(entry.localPath || entry.filename, entry);
    this.state.prepared = null;
    this.state.hasPrepared = false;
    this.state.error = '';

    try {
      // 本地更新源：直接校验本地安装包，无需复制 100MB 大文件
      if (entry.localPath) {
        if (!fs.existsSync(entry.localPath)) throw new Error('本地更新包文件不存在：' + entry.localPath);
        this.state.status = 'downloading';
        this.state.progress = 0.3;
        this.state.stageText = '正在校验本地更新包完整性（SHA-256）…';
        this.emit();

        if (entry.sha256) {
          const ok = await svc.verifySha256(entry.localPath, entry.sha256);
          if (!ok) throw new Error('本地更新包 SHA-256 校验不一致，可能打包未完成或被修改，请重新打包后再试');
        }
        const st = fs.statSync(entry.localPath);
        this.state.progress = 1;
        this.state.downloadedBytes = st.size;
        this.state.totalBytes = st.size;
        this.state.prepared = { path: entry.localPath, isInstaller, sha256: entry.sha256 || '' };
        this.state.hasPrepared = true;
        this.state.status = 'downloaded';
        this.state.stageText = '更新包已就绪并通过校验（点击「立即安装并重启」即可完成更新）';
        this.emit();
        return this.getState();
      }

      // 在线更新源：curl.exe 下载并校验
      if (!entry.url) throw new Error('更新清单缺少下载地址');
      const ext = '.exe';
      const fname = entry.filename ? path.basename(entry.filename).replace(/[\\/:*?"<>|]/g, '_') : `update-${this.info.latestVersion}${ext}`;
      const dest = path.join(this.userDataDir, 'updates', fname);
      this.cancelToken = { cancelled: false };
      this.state.status = 'downloading';
      this.state.progress = 0;
      this.state.downloadedBytes = 0;
      this.state.totalBytes = entry.size || 0;
      this.state.stageText = '正在后台下载新版本安装包…';
      this.emit();

      let lastEmit = 0;
      const res = await svc.downloadWithCurl({
        url: entry.url,
        destPath: dest,
        expectedSize: entry.size || 0,
        expectedSha256: entry.sha256 || '',
        expectedSha512: entry.sha512 || '',
        headers: entry.headers || [],
        cancelToken: this.cancelToken,
        onProgress: (p) => {
          const now = Date.now();
          if (now - lastEmit < 200 && p.percent < 1) return;
          lastEmit = now;
          this.state.progress = p.percent || 0;
          this.state.downloadedBytes = p.downloadedBytes || 0;
          this.state.totalBytes = p.totalBytes || entry.size || 0;
          this.state.stageText = p.stageText || `正在下载新版本（${(this.state.progress * 100).toFixed(0)}%）…`;
          this.emit();
        },
      });

      this.state.prepared = { path: res.path, isInstaller, sha256: entry.sha256 || '' };
      this.state.hasPrepared = true;
      this.state.status = 'downloaded';
      this.state.progress = 1;
      this.state.stageText = `新版本 v${this.info.latestVersion} 已下载并校验完成（用时 ${res.seconds.toFixed(0)} 秒），随时可以安装`;
      this.emit();
      return this.getState();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      const cancelled = /取消/.test(msg);
      this.state.status = cancelled ? (this.info ? 'available' : 'idle') : 'error';
      this.state.error = cancelled ? '' : msg;
      this.state.stageText = cancelled ? '已取消下载' : '下载/校验失败';
      this.emit();
      if (!cancelled) throw err;
      return this.getState();
    }
  }

  cancelDownload() {
    if (this.cancelToken) this.cancelToken.cancelled = true;
  }

  ignoreThisVersion() {
    if (this.info && this.info.latestVersion) {
      this.db.setSetting('ignored_update_version', this.info.latestVersion);
      this.db.saveNow();
    }
    this.state.status = 'idle';
    this.state.stageText = '';
    this.emit();
    return this.getState();
  }

  async install({ silent = true } = {}) {
    if (!this.state.prepared || !this.state.hasPrepared) {
      // 若还没下载则先自动下载好再进入安装（简化用户为一次点击）
      await this.download();
    }
    if (!this.state.prepared) throw new Error('更新包未就绪，无法安装');

    // 执行前再次校验本地文件仍存在且哈希匹配（防下载后文件被改）
    const p = this.state.prepared;
    if (!fs.existsSync(p.path)) throw new Error('更新包文件已不在原位置：' + p.path);
    if (p.sha256) {
      const ok = await svc.verifySha256(p.path, p.sha256);
      if (!ok) throw new Error('安装前校验发现更新包哈希变化，已阻止安装，请重新下载');
    }

    this.state.status = 'installing';
    this.state.stageText = '正在保存学习数据与计时进度，随后自动关闭并安装重启…';
    this.emit();

    // 延迟一点让渲染端先渲染出提示文字
    await new Promise((r) => setTimeout(r, 900));

    // 主进程回调负责：保存并暂停计时、杀掉子任务、flush 数据库并关闭连接、关闭托盘
    this.onQuitForInstall();

    const updatesDir = path.join(this.userDataDir, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    const logPath = path.join(updatesDir, 'last-update.log');

    let script;
    if (!p.isInstaller && this.portableExePath && fs.existsSync(this.portableExePath)) {
      script = svc.buildPortablePsScript({
        pid: process.pid,
        newPortablePath: p.path,
        targetPortablePath: this.portableExePath,
        logPath,
      });
    } else {
      // 安装包模式（安装版更新；若便携版清单里没有便携版则自动安装为安装版，数据共用不受影响）
      script = svc.buildInstallerPsScript({
        pid: process.pid,
        installerPath: p.path,
        exePath: p.isInstaller ? this.resolveExeAfterInstall() : p.path,
        logPath,
        silent,
      });
    }

    const encoded = svc.encodePsCommand(script);
    const child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded,
    ], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();

    // 立即干净退出当前应用，把文件控制权交给接力脚本
    setTimeout(() => {
      try { require('electron').app.exit(0); } catch (_) { process.exit(0); }
    }, 150);
    return { started: true };
  }

  resolveExeAfterInstall() {
    // 若当前是安装版，process.execPath 即为安装后 exe 完整路径（原位覆盖不变）
    if (this.isPackaged && !this.portableExePath) return this.appExePath;
    // 若当前是源码/便携版被安装为安装版，从默认安装路径推断
    const localAppData = process.env.LOCALAPPDATA || '';
    return path.join(localAppData, 'Programs', 'kaoyan-study-tracker', '考研学习进度助手.exe');
  }
}

module.exports = { UpdaterManager };
