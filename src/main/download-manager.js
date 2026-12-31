'use strict';

/**
 * 在线视频下载管理器（yt-dlp Python 库子进程封装；纯 Node 可单元测试，不依赖 Electron）
 * - yt-dlp 安装到隔离的 asr-venv（无需 GitHub 下载 yt-dlp.exe）
 * - 下载任务：并发（最多 2 个）、进度/速度/剩余时间、取消（保留 .part 断点）、重试（断点续传）、失败原因分类可读
 * - 下载完成后自动加入转录队列（通过 onDownloaded 回调）；临时文件清理严格限定 source_type='url' 且 task_meta 标记为临时下载的文件
 */

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const vn = require('./services/video-notes-service');

function nowISO() { return require('./time-utils').nowISO(); }

function uid(prefix = 'dt') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

class DownloadManager {
  constructor({ db, userDataDir, onEvent, onNotify, onDownloaded }) {
    this.db = db;
    this.userDataDir = userDataDir;
    this.toolsDir = path.join(userDataDir, 'tools');
    this.venvPython = path.join(this.toolsDir, 'asr-venv', 'Scripts', 'python.exe');
    this.downloadsDir = path.join(userDataDir, 'downloads');
    fs.mkdirSync(this.downloadsDir, { recursive: true });

    this.runnerPath = path.join(__dirname, 'download_manager.py');
    if (this.runnerPath.includes('app.asar')) this.runnerPath = this.runnerPath.replace('app.asar', 'app.asar.unpacked');

    this.onEvent = onEvent || (() => {});
    this.onNotify = onNotify || (() => {});
    this.onDownloaded = onDownloaded || null;

    this.jobs = new Map(); // noteId -> job { noteId, url, quality, taskRowId, child, cancelled, status }
    this.queue = []; // noteIds 排队等待下载
    this.maxConcurrent = 2;
    this.installJob = null; // { running, logs, child }
  }

  childEnv(extra = {}) {
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...extra };
    delete env.ELECTRON_RUN_AS_NODE;
    return env;
  }

  resolvePython() {
    if (fs.existsSync(this.venvPython)) return this.venvPython;
    return 'python';
  }

  runCapture(exe, args, timeoutMs = 30000) {
    return new Promise((resolve) => {
      execFile(exe, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: this.childEnv() }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), code: err ? (err.code || 1) : 0 });
      });
    });
  }

  async checkYtDlp() {
    const py = this.resolvePython();
    if (py !== 'python' && !fs.existsSync(py)) return { installed: false, pythonPath: py, reason: '隔离 Python 环境不存在' };
    const r = await this.runCapture(py, ['-c', 'import yt_dlp; print(yt_dlp.version.__version__)'], 20000);
    return {
      installed: r.ok && !!r.stdout.trim(),
      version: r.stdout.trim(),
      pythonPath: py,
      reason: r.ok ? '' : '未安装 yt-dlp',
    };
  }

  /** 一键安装 yt-dlp（PyPI 纯 Python 包，~3MB；优先腾讯云镜像 wheel + 离线 pip，失败回退 pip 源） */
  async installYtDlp() {
    if (this.installJob && this.installJob.running) return { started: false, alreadyRunning: true };
    this.installJob = { running: true, logs: [] };
    const log = (m) => {
      this.installJob.logs.push(m);
      this.onEvent('yt-dlp-install-log', { line: m });
    };

    (async () => {
      try {
        log('正在查询 yt-dlp 最新版本与 wheel 地址…');
        const py = this.resolvePython();
        if (py !== 'python' && !fs.existsSync(py)) throw new Error('未找到隔离 Python 环境，请先安装语音识别基础组件。');

        // 用 Python urllib 拉 JSON 与下载（避免 curl/Schannel 问题），再离线 pip 安装
        const dlCode = [
          'import urllib.request, json, zipfile, sys',
          'with urllib.request.urlopen("https://pypi.org/pypi/yt-dlp/json", timeout=25) as r: j=json.load(r)',
          'w=next(u for u in j["urls"] if u["filename"].endswith("py3-none-any.whl"))',
          'tail=urllib.parse.urlparse(w["url"]).path',
          'urls=["https://mirrors.cloud.tencent.com/pypi"+tail, w["url"]]',
          'import os; dest=sys.argv[1]',
          'ok=False',
          'for u in urls:',
          '  try:',
          '    print("尝试下载："+u[:70], flush=True)',
          '    urllib.request.urlretrieve(u, dest+".tmp")',
          '    z=zipfile.ZipFile(dest+".tmp"); assert z.testzip() is None; z.close()',
          '    os.replace(dest+".tmp", dest); print("下载校验通过："+w["filename"], flush=True); ok=True; break',
          '  except Exception as e:',
          '    print("源失败："+str(e), flush=True)',
          'if not ok: sys.exit(2)',
        ].join('\n');
        const wh = path.join(this.toolsDir, 'wheelhouse');
        fs.mkdirSync(wh, { recursive: true });
        const dest = path.join(wh, 'yt-dlp-latest.whl');
        const dl = await this.runCapture(py, ['-c', dlCode, dest], 180000);
        if (!dl.ok || !fs.existsSync(dest)) throw new Error('yt-dlp wheel 下载失败：' + (dl.stderr || dl.stdout).slice(-300));
        log('wheel 包下载与完整性校验完成，正在离线安装…');
        const ins = await this.runCapture(py, ['-m', 'pip', 'install', '--no-index', '--force-reinstall', dest, '--no-cache-dir'], 90000);
        log(ins.stdout.slice(-400) || ins.stderr.slice(-300));
        const chk = await this.checkYtDlp();
        if (!chk.installed) throw new Error('安装后导入 yt_dlp 仍失败');
        log(`✅ yt-dlp（v${chk.version}）安装完成，可以粘贴视频链接解析下载了！`);
        this.onEvent('yt-dlp-install-log', { level: 'done', line: 'DONE' });
      } catch (e) {
        log('安装失败：' + e.message);
        this.onEvent('yt-dlp-install-log', { level: 'error', line: e.message });
      } finally {
        if (this.installJob) this.installJob.running = false;
      }
    })();
    return { started: true };
  }

  /** 解析在线视频信息（标题/时长/清晰度选项），不下载文件 */
  parseInfo(url) {
    return new Promise(async (resolve, reject) => {
      const u = String(url || '').trim();
      if (!/^https?:\/\//i.test(u)) { reject(new Error('请输入以 http:// 或 https:// 开头的视频链接')); return; }
      const chk = await this.checkYtDlp();
      if (!chk.installed) {
        reject(Object.assign(new Error('尚未安装在线视频下载组件 yt-dlp，请点击「安装下载组件」（约 3MB，一键自动安装）'), { code: 'YTDLP_MISSING' }));
        return;
      }
      const py = chk.pythonPath;
      const child = spawn(py, [this.runnerPath, '--mode', 'info', '--url', u], { env: this.childEnv(), windowsHide: true });
      let buf = '';
      let errText = '';
      let errObj = null;
      const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, 90000);
      child.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const obj = JSON.parse(line);
            if (obj.type === 'video_info') { clearTimeout(timer); resolve(obj); try { child.kill(); } catch (_) {} }
            else if (obj.type === 'error') errObj = obj;
          } catch (_) {}
        }
      });
      child.stderr.on('data', (c) => { errText = (errText + c.toString('utf8')).slice(-2000); });
      child.on('error', (e) => { clearTimeout(timer); reject(new Error('启动下载解析器失败：' + e.message)); });
      child.on('close', (code) => {
        clearTimeout(timer);
        // 若已 resolve 则 reject 会被忽略，安全
        if (errObj) reject(Object.assign(new Error(errObj.message), { category: errObj.category }));
        else if (code !== 0) reject(new Error('解析未完成：' + (errText.split('\n').pop() || '链接无法访问或需要登录验证')));
      });
    });
  }

  /** 创建或更新对应的 video_notes 记录并加入下载队列 */
  startDownload({ url, quality = 'low_video', subject = '408', title = '', autoSummary = 'local', noteId = null, meta = {} }) {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) throw new Error('请输入合法的 http(s) 视频链接');

    let id = noteId;
    if (id) {
      const n = vn.getVideoNote(this.db, id);
      if (!n) throw new Error('关联笔记记录不存在');
      vn.updateVideoNote(this.db, id, {
        videoPath: '', sourceUrl: u, sourceType: 'url',
        status: 'downloading', progress: 0, error: '',
        stage_text: '加入下载队列，准备解析下载…',
      });
      const tm = n.task_meta_obj || {};
      tm.quality = quality;
      tm.is_temp_download = meta.autoClean !== undefined ? !!meta.autoClean : true;
      if (meta.autoTranscribe !== undefined) tm.autoTranscribe = !!meta.autoTranscribe;
      vn.updateVideoNote(this.db, id, { taskMeta: tm });
    } else {
      const tm = {
        quality,
        is_temp_download: meta.autoClean !== undefined ? !!meta.autoClean : true,
        autoTranscribe: meta.autoTranscribe !== undefined ? !!meta.autoTranscribe : true,
      };
      const n = vn.createVideoNote(this.db, {
        videoPath: '',
        title: title || u.slice(0, 60),
        subject,
        sourceType: 'url',
        sourceUrl: u,
        initialStatus: 'downloading',
        initialStageText: '加入下载队列，准备解析下载…',
        autoSummary: ['local', 'ai', 'none'].includes(autoSummary) ? autoSummary : 'local',
        modelSize: this.db.getAllSettings().asr_model_size || 'base',
      });
      vn.updateVideoNote(this.db, n.id, { taskMeta: tm });
      id = n.id;
    }

    const taskRowId = this.upsertTaskRow(id, {
      task_type: 'download', status: 'downloading', progress: 0, error: '',
      retry_count: (this.getRetryCount(id, 'download')),
    });

    this.jobs.set(id, {
      noteId: id, taskRowId, url: u, quality, child: null, cancelled: false, status: 'queued',
    });
    if (!this.queue.includes(id)) this.queue.push(id);
    this.pumpDownloadQueue();
    return vn.getVideoNote(this.db, id);
  }

  getRetryCount(noteId, taskType) {
    try {
      const r = this.db.get('SELECT retry_count FROM note_tasks WHERE video_note_id = ? AND task_type = ? ORDER BY created_at DESC LIMIT 1', [noteId, taskType]);
      return r ? Number(r.retry_count || 0) : 0;
    } catch (_) { return 0; }
  }

  upsertTaskRow(noteId, fields, existingId = null) {
    const ts = nowISO();
    if (existingId) {
      const cols = [];
      const params = [];
      for (const [k, v] of Object.entries(fields)) { cols.push(`${k} = ?`); params.push(v); }
      cols.push('updated_at = ?'); params.push(ts);
      this.db.run(`UPDATE note_tasks SET ${cols.join(', ')} WHERE id = ?`, [...params, existingId]);
      return existingId;
    }
    const id = 'nt_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const all = { id, video_note_id: noteId, task_type: 'transcribe', status: 'queued', progress: 0, speed_text: '', processed_sec: 0, checkpoint_json: '[]', retry_count: 0, error: '', started_at: ts, finished_at: null, created_at: ts, updated_at: ts, ...fields };
    const keys = Object.keys(all);
    this.db.run(`INSERT INTO note_tasks (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => all[k]));
    return id;
  }

  cancelDownload(noteId) {
    const job = this.jobs.get(noteId);
    if (!job) return { cancelled: false };
    job.cancelled = true;
    const qi = this.queue.indexOf(noteId);
    if (qi >= 0) {
      this.queue.splice(qi, 1);
      job.status = 'cancelled';
      vn.updateVideoNote(this.db, noteId, { status: 'cancelled', stage_text: '已取消排队下载' });
      this.upsertTaskRow(noteId, { status: 'cancelled', finished_at: nowISO() }, job.taskRowId);
      this.jobs.delete(noteId);
      this.onEvent('download-cancelled', { noteId });
      this.onEvent('notes-changed', { reason: 'download-cancelled' });
      return { cancelled: true };
    }
    if (job.child) { try { job.child.kill(); } catch (_) {} }
    return { cancelled: true };
  }

  retryDownload(noteId) {
    const n = vn.getVideoNote(this.db, noteId);
    if (!n || !n.source_url) throw new Error('该笔记没有保存在线视频链接，无法重试下载');
    const tm = n.task_meta_obj || {};
    const prevRetry = this.getRetryCount(noteId, 'download');
    const r = this.startDownload({
      url: n.source_url,
      quality: tm.quality || 'low_video',
      subject: n.subject,
      title: n.title,
      autoSummary: n.auto_summary,
      noteId: noteId,
      meta: { autoClean: tm.is_temp_download !== false, autoTranscribe: tm.autoTranscribe !== false },
    });
    // 记录累加的重试次数
    this.db.run('UPDATE note_tasks SET retry_count = ? WHERE id = (SELECT id FROM note_tasks WHERE video_note_id = ? AND task_type = ? ORDER BY created_at DESC LIMIT 1)', [prevRetry + 1, noteId, 'download']);
    return r;
  }

  pumpDownloadQueue() {
    const runningCount = [...this.jobs.values()].filter((j) => j.status === 'running').length;
    let slots = Math.max(0, this.maxConcurrent - runningCount);
    while (slots > 0 && this.queue.length) {
      const id = this.queue.shift();
      const job = this.jobs.get(id);
      if (!job || job.cancelled) continue;
      slots--;
      job.status = 'running';
      this.runDownloadJob(job).catch((e) => console.error('[download] job error:', e));
    }
    // 更新排队位置文案
    this.queue.forEach((qid, i) => {
      vn.updateProgressFast(this.db, qid, { stage_text: `等待下载中（队列第 ${i + 1} 位）…` });
    });
  }

  async runDownloadJob(job) {
    const db = this.db;
    const id = job.noteId;
    try {
      const chk = await this.checkYtDlp();
      if (!chk.installed) {
        if (!job.cancelled) {
          vn.updateVideoNote(db, id, { status: 'error', stage_text: '缺少下载组件 yt-dlp', error: '未安装 yt-dlp，请在「在线视频」页点击「安装下载组件」后重试。' });
          this.upsertTaskRow(id, { status: 'error', error: 'yt-dlp 未安装', finished_at: nowISO() }, job.taskRowId);
          this.onEvent('notes-changed', { reason: 'download-error', noteId: id });
        }
        return this.finishJob(job);
      }

      vn.updateVideoNote(db, id, { status: 'downloading', stage_text: '正在解析视频并连接下载服务器…', progress: 0.005, error: '' });
      this.onEvent('notes-changed', { reason: 'download-start', noteId: id });

      const res = await new Promise((resolve) => {
        const child = spawn(chk.pythonPath, [this.runnerPath, '--mode', 'download', '--url', job.url, '--out-dir', this.downloadsDir, '--quality', job.quality], {
          env: this.childEnv(), windowsHide: true, cwd: this.userDataDir,
        });
        job.child = child;
        let buf = '';
        let errObj = null;
        let doneObj = null;
        let lastProgressWrite = 0;

        child.stdout.on('data', (c) => {
          buf += c.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const obj = JSON.parse(line);
              if (obj.type === 'progress') {
                const pct = Number(obj.percent || 0);
                const txt = `下载中 ${Math.round(pct * 100)}%${obj.speedText ? ' · ' + obj.speedText : ''}${obj.etaText && obj.etaText !== '估算中' ? ' · 剩余 ' + obj.etaText : ''}`;
                vn.updateProgressFast(db, id, { status: 'downloading', progress: Math.min(0.99, pct), stage_text: txt });
                if (Date.now() - lastProgressWrite > 1000) {
                  lastProgressWrite = Date.now();
                  this.upsertTaskRow(id, { status: 'downloading', progress: pct, speed_text: obj.speedText || '' }, job.taskRowId);
                  db.saveNow();
                }
                this.onEvent('download-progress', { noteId: id, percent: pct, speedText: obj.speedText, etaText: obj.etaText, downloadedMB: obj.downloadedMB, totalMB: obj.totalMB, stageText: txt });
              } else if (obj.type === 'done') {
                doneObj = obj;
              } else if (obj.type === 'error') {
                errObj = obj;
              }
            } catch (_) {}
          }
        });
        child.on('error', (e) => { errObj = { message: '下载进程启动失败：' + e.message, category: 'other' }; });
        child.on('close', (code) => resolve({ code: code === null ? -1 : code, errObj, doneObj }));
      });

      if (job.cancelled) {
        vn.updateVideoNote(db, id, { status: 'cancelled', stage_text: '已取消下载（已下载部分保留在临时目录，重试可续传）' });
        this.upsertTaskRow(id, { status: 'cancelled', finished_at: nowISO() }, job.taskRowId);
        this.onEvent('notes-changed', { reason: 'download-cancelled', noteId: id });
        this.onNotify({ title: '下载已取消', body: '在线视频下载已取消。' });
        return this.finishJob(job);
      }

      if (res.code !== 0 || !res.doneObj || !fs.existsSync(res.doneObj.filePath)) {
        const msg = res.errObj ? res.errObj.message : (res.doneObj ? '下载文件未找到' : `下载失败（退出码 ${res.code}）`);
        const cat = (res.errObj && res.errObj.category) || 'other';
        vn.updateVideoNote(db, id, {
          status: 'error', stage_text: `下载失败（${cat === 'need_login' ? '需要登录/会员' : cat === 'network' ? '网络问题' : cat === 'unsupported' ? '平台限制或链接无效' : '下载异常'}），可点击「重试」`,
          error: msg,
        });
        this.upsertTaskRow(id, { status: 'error', error: msg, finished_at: nowISO() }, job.taskRowId);
        this.onEvent('notes-changed', { reason: 'download-error', noteId: id });
        this.onEvent('download-error', { noteId: id, message: msg, category: cat });
        this.onNotify({ title: '⚠️ 在线视频下载失败', body: msg.slice(0, 100) });
        return this.finishJob(job);
      }

      // 下载成功：绑定本地文件并转入转写队列
      const out = res.doneObj;
      const cur = vn.getVideoNote(db, id);
      const tm = cur.task_meta_obj || {};
      if (out.title) {
        // 若标题还是默认 URL 片段，自动替换为真实视频标题
        if (cur.title.startsWith('http://') || cur.title.startsWith('https://')) {
          db.run('UPDATE video_notes SET title = ? WHERE id = ?', [out.title, id]);
        }
      }
      vn.updateVideoNote(db, id, {
        videoPath: out.filePath,
        fileSize: out.fileSize || fs.statSync(out.filePath).size,
        taskMeta: { ...tm, fileName: path.basename(out.filePath), downloadedAt: nowISO() },
      });
      this.upsertTaskRow(id, { status: 'done', progress: 1, finished_at: nowISO() }, job.taskRowId);

      this.onEvent('download-complete', { noteId: id, filePath: out.filePath });
      this.onNotify({ title: '✅ 在线视频下载完成', body: `《${out.title || cur.title}》已下载完成，准备开始本地语音转写。` });

      // 释放下载任务记录并触发后续转写
      this.jobs.delete(id);
      if ((tm.autoTranscribe !== false) && this.onDownloaded) {
        vn.updateVideoNote(db, id, { status: 'queued', stage_text: '下载完成，已自动加入转写队列…' });
        try { this.onDownloaded(id, job.quality); } catch (e) { console.error('[download] enqueue asr failed:', e); }
      } else {
        vn.updateVideoNote(db, id, { status: 'pending', stage_text: '下载完成（未开启自动转录），可点「开始转写」' });
        this.onEvent('notes-changed', { reason: 'download-only-done', noteId: id });
      }
      this.pumpDownloadQueue();
    } catch (err) {
      vn.updateVideoNote(db, id, { status: 'error', stage_text: '下载异常', error: err.message });
      this.upsertTaskRow(id, { status: 'error', error: err.message, finished_at: nowISO() }, job.taskRowId);
      this.onEvent('notes-changed', { reason: 'download-error', noteId: id });
      this.finishJob(job);
    }
  }

  finishJob(job) {
    this.jobs.delete(job.noteId);
    this.db.saveNow();
    this.pumpDownloadQueue();
  }

  /** 转录完成后按用户设置清理「在线下载的临时视频」（严格限定来源为 url 且标记为临时下载） */
  cleanTempFileIfNeeded(noteId) {
    const n = vn.getVideoNote(this.db, noteId);
    if (!n || n.source_type !== 'url' || !n.video_path) return { cleaned: false, reason: '非在线下载来源，绝不清理本地用户视频' };
    const settings = this.db.getAllSettings();
    const tm = n.task_meta_obj || {};
    // 优先看任务级设置 tm.is_temp_download，未设置则看全局 online_auto_clean_temp
    const shouldClean = tm.is_temp_download === true || (tm.is_temp_download === undefined && settings.online_auto_clean_temp === true);
    if (!shouldClean || tm.cleaned) return { cleaned: false, reason: '未开启临时文件自动清理' };
    // 安全校验：只删除本程序 downloads 目录内的文件，绝不触碰目录外任何文件
    const full = path.resolve(n.video_path);
    const base = path.resolve(this.downloadsDir);
    if (!full.toLowerCase().startsWith(base.toLowerCase() + path.sep)) {
      return { cleaned: false, reason: '安全保护：文件不在临时下载目录内，跳过删除' };
    }
    try {
      if (fs.existsSync(full)) fs.unlinkSync(full);
      tm.cleaned = true;
      tm.cleanedAt = nowISO();
      vn.updateVideoNote(this.db, noteId, { taskMeta: tm, stage_text: (n.stage_text || '') + '（临时下载视频已按设置自动清理，笔记与文稿已保留）' });
      this.db.saveNow();
      return { cleaned: true };
    } catch (e) {
      return { cleaned: false, reason: '清理失败：' + e.message };
    }
  }

  getActiveDownloads() {
    return [...this.jobs.values()].map((j) => ({ noteId: j.noteId, status: j.status, quality: j.quality }));
  }

  shutdown() {
    for (const j of this.jobs.values()) {
      try { if (j.child) j.child.kill(); } catch (_) {}
    }
    this.jobs.clear();
    this.queue = [];
    if (this.installJob && this.installJob.child) { try { this.installJob.child.kill(); } catch (_) {} }
  }
}

module.exports = { DownloadManager };
