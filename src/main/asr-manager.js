'use strict';

/**
 * 本地语音识别与视频笔记任务管理器（运行在 Electron 主进程，非阻塞）
 * - 组件隔离：在 <userData>/tools/asr-venv 独立虚拟环境安装 faster-whisper，不动用户全局 Python
 * - 模型隔离：模型下载到 <userData>/tools/models/<size>，优先 hf-mirror.com 镜像，失败回退官方 HF
 * - 串行队列：一次只跑一个转写任务，其余排队；逐字稿分段增量写入 SQLite，支持中途取消保留已识别部分
 * - AI 总结仅在文字稿就绪后按用户选择触发，发送内容仅为文字稿本身
 */

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const vn = require('./services/video-notes-service');
const ai = require('./services/ai-summary-service');
const { downloadAndInstall } = require('./fetch-asr-wheels');

const MODEL_SPECS = {
  tiny: { label: 'tiny（极速预览）', approxMB: 78, hint: '最快，适合先测试流程；中文专业词错误较多' },
  base: { label: 'base（均衡推荐）', approxMB: 148, hint: '速度与准确率均衡，本机已预装推荐' },
  small: { label: 'small（高准确率推荐）', approxMB: 488, hint: '中文术语更准，CPU 转写速度约为 base 的一半，准确率提升明显' },
  medium: { label: 'medium（专业级精度）', approxMB: 1530, hint: '准确率高，模型约 1.5GB，纯 CPU 转写耗时较长（建议高配或多核 CPU）' },
  'large-v3': { label: 'large-v3（最高精度）', approxMB: 3090, hint: '最高准确率，模型约 3GB，无独立显卡时 CPU 转写较慢' },
};

const PIP_MIRRORS = [
  { name: 'PyPI 官方源', url: 'https://pypi.org/simple' },
  { name: '阿里云镜像', url: 'https://mirrors.aliyun.com/pypi/simple' },
  { name: '腾讯云镜像', url: 'https://mirrors.cloud.tencent.com/pypi/simple' },
];

const WHEELHOUSE_DIR_NAME = 'wheelhouse';

const HF_ENDPOINTS = ['https://hf-mirror.com', 'https://huggingface.co'];

class AsrManager {
  constructor({ db, userDataDir, onEvent, onNotify }) {
    this.db = db;
    this.userDataDir = userDataDir;
    this.toolsDir = path.join(userDataDir, 'tools');
    this.modelsDir = path.join(this.toolsDir, 'models');
    this.venvDir = path.join(this.toolsDir, 'asr-venv');
    let rp = path.join(__dirname, 'asr_runner.py');
    if (rp.includes('app.asar')) rp = rp.replace('app.asar', 'app.asar.unpacked');
    this.runnerPath = rp;

    this.onEvent = onEvent || (() => {});
    this.onNotify = onNotify || (() => {});

    this.queue = [];
    this.current = null; // 兼容保留：指向第一个正在执行的任务对象
    this.activeTasks = new Map(); // noteId -> task 对象（支持并发）
    this.queueOpts = new Map(); // noteId -> { resume, forceFresh }
    this.streamJobs = new Map(); // noteId -> { abortController, taskRowId }
    this.modelDownloads = new Map(); // modelSize -> { running, child, progress, percent, downloadedMB, approxMB, error }
    this.install = null; // { running: true, child, logs: [] }
    this.pyCheckCache = null;
    this.pyCheckCacheAt = 0;

    fs.mkdirSync(this.modelsDir, { recursive: true });

    // 上次异常退出遗留的状态恢复
    vn.markInterruptedOnStartup(db);
  }

  venvPythonPath() {
    return path.join(this.venvDir, 'Scripts', 'python.exe');
  }

  emitNotesChanged(reason, extra = {}) {
    this.onEvent('notes-changed', { reason, ...extra });
  }

  emitProgress(noteId) {
    this.onEvent('note-progress', { note: vn.getVideoNote(this.db, noteId) });
  }

  emitSegment(noteId, seg) {
    this.onEvent('note-segment', { noteId, segment: seg });
  }

  runCapture(exe, args, timeoutMs = 20000, extraEnv = {}) {
    return new Promise((resolve) => {
      execFile(exe, args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...extraEnv },
      }, (err, stdout, stderr) => {
        resolve({ ok: !err, code: err ? (err.code || 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  }

  /** 清理代理环境中的 Electron 污染并保证 Python 标准输出 UTF-8 */
  childEnv(extra = {}) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.PYTHONIOENCODING = 'utf-8';
    env.PYTHONUTF8 = '1';
    return { ...env, ...extra };
  }

  async checkPythonHasFasterWhisper(pythonExe, baseArgs = []) {
    if (!pythonExe || !fs.existsSync(pythonExe)) return false;
    const r = await this.runCapture(pythonExe, [...baseArgs, '-c', 'import faster_whisper, av; print("ok")'], 25000);
    return r.ok && r.stdout.includes('ok');
  }

  async resolveAsrPython(forceRefresh = false) {
    if (!forceRefresh && this.pyCheckCache && Date.now() - this.pyCheckCacheAt < 20000) {
      return this.pyCheckCache;
    }
    const settings = this.db.getAllSettings();
    const candidates = [];

    if (settings.asr_python_path && settings.asr_python_path.trim()) {
      candidates.push({ exe: settings.asr_python_path.trim(), args: [], label: '自定义 Python 路径' });
    }
    // 优先使用本程序自带隔离 venv
    candidates.push({ exe: this.venvPythonPath(), args: [], label: '内置隔离环境' });

    // 若用户全局 Python 已自行装过 faster-whisper 也自动兼容
    const home = process.env.USERPROFILE || '';
    const knownPy = path.join(home, 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe');
    if (fs.existsSync(knownPy)) candidates.push({ exe: knownPy, args: [], label: '本机 Python 3.11' });
    candidates.push({ exe: 'python', args: [], label: 'PATH python' });

    let found = { ok: false, pythonExe: '', reason: '未检测到可用的语音识别环境（faster-whisper），请先点击「安装转写组件」。' };
    for (const c of candidates) {
      if (c.exe !== 'python' && !fs.existsSync(c.exe)) continue;
      const ok = await this.checkPythonHasFasterWhisper(c.exe, c.args);
      if (ok) {
        found = { ok: true, pythonExe: c.exe, baseArgs: c.args, label: c.label };
        break;
      }
    }
    this.pyCheckCache = found;
    this.pyCheckCacheAt = Date.now();
    return found;
  }

  async findBasePython(preferred) {
    const home = process.env.USERPROFILE || '';
    const candidates = [];
    if (preferred && preferred.trim()) candidates.push({ exe: preferred.trim(), args: [] });
    const localPyDir = path.join(home, 'AppData', 'Local', 'Programs', 'Python');
    if (fs.existsSync(localPyDir)) {
      const dirs = fs.readdirSync(localPyDir).filter((d) => /^Python3/.test(d)).sort().reverse();
      for (const d of dirs) candidates.push({ exe: path.join(localPyDir, d, 'python.exe'), args: [] });
    }
    candidates.push({ exe: 'py', args: ['-3'] });
    candidates.push({ exe: 'python', args: [] });

    for (const c of candidates) {
      if (c.exe !== 'python' && c.exe !== 'py' && !fs.existsSync(c.exe)) continue;
      const r = await this.runCapture(c.exe, [...c.args, '-c', 'import sys, venv; print(sys.version_info.major*100+sys.version_info.minor)'], 15000);
      if (r.ok) {
        const ver = Number(r.stdout.trim());
        if (ver >= 310) return c; // Python >= 3.10
      }
    }
    throw new Error('未找到可用的 Python 3.10+ 解释器。请先安装 Python 3.11/3.12（python.org），或在下方手动指定 python.exe 完整路径。');
  }

  getModelsStatus() {
    return Object.entries(MODEL_SPECS).map(([size, spec]) => {
      const dir = path.join(this.modelsDir, size);
      const modelFile = path.join(dir, 'model.bin');
      const exists = fs.existsSync(modelFile);
      let mb = spec.approxMB;
      try { if (exists) mb = Math.round(fs.statSync(modelFile).size / 1048576); } catch (_) {}
      return { size, ...spec, dir, downloaded: exists, actualMB: mb };
    });
  }

  async detectComponents(forceRefresh = false) {
    const py = await this.resolveAsrPython(forceRefresh);
    return {
      pythonReady: py.ok,
      pythonPath: py.pythonExe || '',
      pythonLabel: py.label || '',
      reason: py.reason || '',
      models: this.getModelsStatus(),
      toolsDir: this.toolsDir,
      modelsDir: this.modelsDir,
      venvDir: this.venvDir,
      installRunning: !!(this.install && this.install.running),
      installLogs: this.install ? this.install.logs.slice(-200) : [],
      queue: [...this.queue],
      currentNoteId: this.current ? this.current.noteId : null,
    };
  }

  logInstall(line, level = 'info') {
    const clean = String(line || '').replace(/\r/g, '').trimEnd();
    if (!clean) return;
    if (this.install) {
      this.install.logs.push(clean);
      if (this.install.logs.length > 500) this.install.logs.shift();
    }
    this.onEvent('install-progress', { level, line: clean });
  }

  runStreaming(exe, args, opts = {}) {
    return new Promise((resolve) => {
      const child = spawn(exe, args, {
        cwd: this.userDataDir,
        env: this.childEnv(opts.env || {}),
        windowsHide: true,
      });
      if (this.install) this.install.child = child;
      let errTail = '';
      const handleData = (chunk, isErr) => {
        const text = chunk.toString('utf8');
        if (isErr) errTail = (errTail + text).slice(-3000);
        const lines = text.split(/\r?\n/);
        for (const l of lines) {
          if (!l.trim()) continue;
          if (opts.onLine) opts.onLine(l.trim(), isErr);
          else this.logInstall(l, isErr ? 'stderr' : 'info');
        }
      };
      child.stdout.on('data', (c) => handleData(c, false));
      child.stderr.on('data', (c) => handleData(c, true));
      child.on('error', (err) => {
        this.logInstall('进程启动失败：' + err.message, 'error');
        resolve({ code: -1, errTail: err.message });
      });
      child.on('close', (code) => {
        if (this.install) this.install.child = null;
        resolve({ code: code === null ? -1 : code, errTail });
      });
    });
  }

  async downloadModel(modelSize) {
    for (const endpoint of HF_ENDPOINTS) {
      const localDir = path.join(this.modelsDir, modelSize);
      fs.mkdirSync(localDir, { recursive: true });
      this.logInstall(`正在通过 ${endpoint} 下载 ${modelSize} 模型（约 ${MODEL_SPECS[modelSize]?.approxMB || ''}MB）…`);
      const r = await this.runStreaming(
        this.venvPythonPath(),
        [
          this.runnerPath,
          '--mode', 'download',
          '--model', modelSize,
          '--model-dir', localDir,
          '--hf-endpoint', endpoint,
        ],
        {
          onLine: (line) => {
            // 过滤过于冗长的模型内部加载进度百分比刷屏，保留有用下载日志
            if (/^\s*\d+%\|/.test(line) || line.includes('Downloading') || line.includes('%|')) {
              if (line.includes('model.bin')) this.logInstall('正在下载模型权重文件 model.bin…');
            } else {
              this.logInstall(line);
            }
          },
        }
      );
      if (r.code === 0 && fs.existsSync(path.join(localDir, 'model.bin'))) {
        return true;
      }
      this.logInstall(`从 ${endpoint} 下载未完成，尝试备用镜像…`, 'warn');
    }
    throw new Error('模型文件下载失败：请检查网络连接，或稍后点击重试（也支持手动把 model.bin、config.json、tokenizer.json 放到 models 目录下）。');
  }

  async installComponents({ modelSize = 'base', pythonPathOverride = '' } = {}) {
    if (this.install && this.install.running) return { started: false, alreadyRunning: true };
    if (!MODEL_SPECS[modelSize]) modelSize = 'base';

    this.install = { running: true, child: null, logs: [], startedAt: Date.now() };
    this.onEvent('install-progress', { level: 'status', line: '__START__', modelSize });

    (async () => {
      try {
        // 1. 找基础 Python
        this.logInstall('第 1 步：检测本机 Python 3.10+ 环境…');
        const basePy = await this.findBasePython(pythonPathOverride);
        const venvPy = this.venvPythonPath();
        if (!fs.existsSync(venvPy)) {
          this.logInstall(`创建独立虚拟环境：${this.venvDir}`);
          const r = await this.runStreaming(basePy.exe, [...basePy.args, '-m', 'venv', this.venvDir]);
          if (r.code !== 0 || !fs.existsSync(venvPy)) throw new Error('创建虚拟环境失败，请检查 Python 安装是否完整：' + (r.errTail || '').slice(-300));
        } else {
          this.logInstall('已存在独立虚拟环境，直接复用。');
        }

        // 2. 安装 faster-whisper（优先并发 wheel 下载 + 离线 pip 安装，避免 pip 串行元数据卡顿；失败回退常规 pip 多源）
        const pyOk = await this.checkPythonHasFasterWhisper(venvPy, []);
        if (!pyOk) {
          let installed = false;
          const wheelDir = path.join(this.toolsDir, WHEELHOUSE_DIR_NAME);
          this.logInstall('第 2 步：正在并发下载语音识别依赖包（faster-whisper 及 PyAV 解码器）…');

          try {
            await downloadAndInstall({
              pythonExe: venvPy,
              wheelhouseDir: wheelDir,
              onLog: (msg, lv) => this.logInstall(msg, lv || 'info'),
            });
          } catch (dlErr) {
            this.logInstall('并发 wheel 下载未全部完成：' + (dlErr && dlErr.message ? dlErr.message : String(dlErr)), 'warn');
          }

          if (await this.checkPythonHasFasterWhisper(venvPy, [])) {
            installed = true;
          } else {
            let lastErr = '';
            for (const m of PIP_MIRRORS) {
              this.logInstall(`尝试备用方式（常规 pip，${m.name}）安装 faster-whisper…`);
              const r = await this.runStreaming(venvPy, [
                '-m', 'pip', 'install', 'faster-whisper', 'opencc-python-reimplemented',
                '-i', m.url,
                '--progress-bar', 'off',
                '--timeout', '20',
                '--retries', '1',
              ], {
                onLine: (line) => {
                  if (/^(Downloading|Collecting|Installing|Successfully)/.test(line)) this.logInstall(line);
                },
              });
              if (r.code === 0 && (await this.checkPythonHasFasterWhisper(venvPy, []))) {
                installed = true;
                break;
              }
              lastErr = (r.errTail || '').slice(-300);
              this.logInstall(`「${m.name}」下载未完成，切换下一个源…`, 'warn');
            }
            if (!installed) throw new Error('faster-whisper 安装失败（已尝试并发下载与多个镜像源）。最后错误：' + lastErr);
          }
        } else {
          this.logInstall('faster-whisper 已安装，跳过依赖安装。');
        }

        // 3. 预下载模型
        this.logInstall(`第 3 步：准备 ${modelSize} 本地语音模型…`);
        const targetModel = path.join(this.modelsDir, modelSize, 'model.bin');
        if (!fs.existsSync(targetModel)) {
          await this.downloadModel(modelSize);
        } else {
          this.logInstall('所选模型已下载到本地。');
        }

        this.logInstall('✅ 本地语音识别组件安装完成！现在可以新建视频笔记开始离线转写了。', 'success');
        this.install.running = false;
        this.pyCheckCacheAt = 0;
        this.onEvent('install-progress', { level: 'done', line: '__DONE__' });
        this.emitNotesChanged('components-installed');
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        this.logInstall('安装失败：' + msg, 'error');
        this.install.running = false;
        this.onEvent('install-progress', { level: 'error', line: msg });
      }
    })();

    return { started: true };
  }

  cancelInstall() {
    if (this.install && this.install.running && this.install.child) {
      try { this.install.child.kill(); } catch (_) {}
      this.install.running = false;
      this.logInstall('用户取消了组件安装。', 'warn');
      this.onEvent('install-progress', { level: 'error', line: '安装已取消' });
    }
  }

  /* ================= 并发队列 / 暂停继续 / 断点保护（v3） ================= */

  getConcurrency() {
    const s = this.db.getAllSettings();
    const n = Number(s.transcribe_concurrency || 1);
    return Math.max(1, Math.min(4, Number.isFinite(n) ? Math.round(n) : 1));
  }

  upsertTaskRow(noteId, fields, existingId = null, taskType = 'transcribe') {
    const ts = require('./time-utils').nowISO();
    if (existingId) {
      const cols = [];
      const params = [];
      for (const [k, v] of Object.entries(fields)) { cols.push(`${k} = ?`); params.push(v); }
      cols.push('updated_at = ?'); params.push(ts);
      this.db.run(`UPDATE note_tasks SET ${cols.join(', ')} WHERE id = ?`, [...params, existingId]);
      return existingId;
    }
    const id = 'nt_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const all = { id, video_note_id: noteId, task_type: taskType, status: 'queued', progress: 0, speed_text: '', processed_sec: 0, checkpoint_json: '[]', retry_count: 0, error: '', started_at: ts, finished_at: null, created_at: ts, updated_at: ts, ...fields };
    const keys = Object.keys(all);
    this.db.run(`INSERT INTO note_tasks (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => all[k]));
    return id;
  }

  getTaskHistory(noteId) {
    try {
      return this.db.all('SELECT * FROM note_tasks WHERE video_note_id = ? ORDER BY created_at DESC LIMIT 20', [noteId]);
    } catch (_) { return []; }
  }

  enqueueTranscription(noteId, opts = {}) {
    const note = vn.getVideoNote(this.db, noteId);
    if (!note) throw new Error('视频笔记不存在');
    if (!note.video_path || !fs.existsSync(note.video_path)) {
      throw new Error('找不到本地视频文件（可能尚未下载完成、已被移动或删除）：\n' + (note.video_path || '空路径'));
    }

    if (this.activeTasks.has(noteId)) return { queued: false, running: true };
    if (this.queue.includes(noteId)) return { queued: true, position: this.queue.indexOf(noteId) + 1 };

    // 智能断点判断：暂停状态且有已识别片段默认从断点继续；forceFresh 则从头重转
    const wantResume = opts.resume !== undefined
      ? !!opts.resume
      : (note.status === 'paused' && Array.isArray(note.segments) && note.segments.length > 0);
    const forceFresh = !!opts.forceFresh;
    const willResume = wantResume && !forceFresh && note.segments.length > 0;

    const prevMaxEnd = willResume ? note.segments.reduce((m, s) => Math.max(m, Number(s.end) || 0), 0) : 0;
    const resumeSec = willResume ? Math.max(note.start_offset || 0, Number(note.resume_from_sec || prevMaxEnd) || 0) : (note.start_offset || 0);

    const taskRowId = this.upsertTaskRow(noteId, { task_type: 'transcribe', status: 'queued', progress: 0, processed_sec: resumeSec, error: '' }, null, 'transcribe');

    this.queue.push(noteId);
    this.queueOpts.set(noteId, { resume: willResume, resumeSec, forceFresh: forceFresh || !willResume, taskRowId, retryCount: Number(opts.retryCount || 0) });
    vn.updateVideoNote(this.db, noteId, {
      status: 'queued',
      progress: willResume ? (note.duration_seconds ? Math.min(0.99, resumeSec / note.duration_seconds) : 0) : 0,
      error: '',
      stage_text: willResume ? `已排队：将从断点 ${vn.fmtTimestamp(resumeSec)} 继续转写（前 ${note.segments.length} 段已保留）…` : (this.queue.length > 1 ? `排队等待中（第 ${this.queue.length} 位）…` : '准备开始转写…'),
    });
    this.emitNotesChanged('enqueue');
    this.pumpQueue();
    return { queued: true, resume: willResume, resumeSec };
  }

  pauseTask(noteId) {
    const qIdx = this.queue.indexOf(noteId);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
      const qOpt = this.queueOpts.get(noteId);
      this.queueOpts.delete(noteId);
      vn.updateVideoNote(this.db, noteId, { status: 'paused', stage_text: '已暂停排队（点「继续转写」可恢复）' });
      if (qOpt && qOpt.taskRowId) this.upsertTaskRow(noteId, { status: 'paused' }, qOpt.taskRowId);
      this.emitNotesChanged('paused');
      return { paused: true };
    }
    const task = this.activeTasks.get(noteId);
    if (task) {
      task.paused = true;
      try { if (task.child) task.child.kill(); } catch (_) {}
      vn.updateProgressFast(this.db, noteId, { stage_text: '正在保存断点并暂停转写…' });
      this.emitProgress(noteId);
      return { paused: true, killing: true };
    }
    return { paused: false };
  }

  resumeTask(noteId) {
    const note = vn.getVideoNote(this.db, noteId);
    if (!note) throw new Error('笔记不存在');
    if (note.video_path && fs.existsSync(note.video_path)) {
      return this.enqueueTranscription(noteId, { resume: true });
    }
    throw new Error('本地文件不存在，无法继续转写');
  }

  retryTask(noteId, fromFresh = false) {
    const history = this.getTaskHistory(noteId).filter((t) => t.task_type === 'transcribe');
    const prevRetry = history.length ? Number(history[0].retry_count || 0) : 0;
    const note = vn.getVideoNote(this.db, noteId);
    const useResume = !fromFresh && note && note.segments && note.segments.length > 0;
    return this.enqueueTranscription(noteId, { resume: useResume, forceFresh: fromFresh || !useResume, retryCount: prevRetry + 1 });
  }

  cancelTask(noteId) {
    const qIdx = this.queue.indexOf(noteId);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
      const qOpt = this.queueOpts.get(noteId);
      this.queueOpts.delete(noteId);
      vn.updateVideoNote(this.db, noteId, { status: 'cancelled', stage_text: '已取消排队' });
      if (qOpt && qOpt.taskRowId) this.upsertTaskRow(noteId, { status: 'cancelled' }, qOpt.taskRowId);
      this.emitNotesChanged('cancel-queue');
      return { cancelled: true };
    }
    const task = this.activeTasks.get(noteId);
    if (task) {
      task.cancelled = true;
      try { if (task.child) task.child.kill(); } catch (_) {}
      return { cancelled: true };
    }
    return { cancelled: false };
  }

  pumpQueue() {
    const maxC = this.getConcurrency();
    while (this.activeTasks.size < maxC && this.queue.length > 0) {
      const nextId = this.queue.shift();
      const note = vn.getVideoNote(this.db, nextId);
      if (!note) { this.queueOpts.delete(nextId); continue; }
      // 更新剩余排队位置
      this.queue.forEach((qid, idx) => {
        vn.updateProgressFast(this.db, qid, { stage_text: `排队等待中（第 ${idx + 1} 位）…` });
      });
      const qOpt = this.queueOpts.get(nextId) || { resume: false, resumeSec: note.start_offset || 0, forceFresh: true, taskRowId: null, retryCount: 0 };
      this.queueOpts.delete(nextId);
      const task = {
        noteId: nextId,
        taskRowId: qOpt.taskRowId || this.upsertTaskRow(nextId, { task_type: 'transcribe', status: 'queued' }, null, 'transcribe'),
        child: null,
        cancelled: false,
        paused: false,
        opts: qOpt,
        segments: Array.isArray(note.segments) ? [...note.segments] : [],
        lastProcessedAbsSec: qOpt.resumeSec || note.start_offset || 0,
      };
      this.activeTasks.set(nextId, task);
      this.current = this.activeTasks.values().next().value || null; // 兼容旧引用
      this.upsertTaskRow(nextId, { status: 'transcribing', retry_count: task.opts.retryCount || 0, started_at: require('./time-utils').nowISO() }, task.taskRowId);
      this.runTranscriptionTask(task, note).catch((err) => {
        console.error('[asr] task error:', err);
      });
    }
    this.current = this.activeTasks.values().next().value || null;
  }

  spawnAsrRunner(pyExe, args, taskOrOnJson, onJsonMaybe, onStderrLineMaybe) {
    // 兼容两种签名：spawnAsrRunner(py, args, task, onJson, onErr) 与旧式 spawnAsrRunner(py, args, onJson)
    let task = null;
    let onJson = null;
    let onStderrLine = null;
    if (typeof taskOrOnJson === 'function') {
      onJson = taskOrOnJson;
      onStderrLine = onJsonMaybe;
    } else {
      task = taskOrOnJson;
      onJson = onJsonMaybe;
      onStderrLine = onStderrLineMaybe;
    }
    return new Promise((resolve) => {
      const child = spawn(pyExe, args, {
        cwd: this.userDataDir,
        env: this.childEnv(),
        windowsHide: true,
      });
      if (task) task.child = child;
      let buf = '';
      let errBuf = '';

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const obj = JSON.parse(line);
            onJson(obj);
          } catch (_) {}
        }
      });
      child.stderr.on('data', (chunk) => {
        const t = chunk.toString('utf8');
        errBuf = (errBuf + t).slice(-4000);
        if (onStderrLine) onStderrLine(t);
      });
      child.on('error', (err) => {
        resolve({ code: -1, errorText: '启动 Python 进程失败：' + err.message });
      });
      child.on('close', (code) => {
        if (task && task.child === child) task.child = null;
        resolve({ code: code === null ? -1 : code, errorText: errBuf.trim().slice(-1200) });
      });
    });
  }

  async runTranscriptionTask(task, note) {
    const db = this.db;
    const id = note.id;
    const finishUp = () => {
      this.activeTasks.delete(id);
      this.current = this.activeTasks.values().next().value || null;
      this.pumpQueue();
    };

    try {
      const py = await this.resolveAsrPython();
      if (task.cancelled || task.paused) return this.finishStoppedTask(task, note, py.pythonExe && !py.ok);
      if (!py.ok) {
        vn.updateVideoNote(db, id, {
          status: 'error',
          stage_text: '缺少转写组件',
          error: '未检测到可用的本地语音识别环境（faster-whisper）。请点击「转写组件 / 安装」一键安装（仅一次），或在设置中指定 Python 路径。',
        });
        this.upsertTaskRow(id, { status: 'error', error: '缺少 faster-whisper 环境', finished_at: require('./time-utils').nowISO() }, task.taskRowId);
        this.emitNotesChanged('error');
        return finishUp();
      }

      // 本地模型目录未就绪则自动下载
      const modelDir = path.join(this.modelsDir, note.model_size);
      if (!fs.existsSync(path.join(modelDir, 'model.bin'))) {
        vn.updateVideoNote(db, id, {
          status: 'transcribing',
          stage_text: `首次使用 ${note.model_size} 模型，正在下载模型文件（约 ${MODEL_SPECS[note.model_size]?.approxMB || ''}MB）…`,
          progress: 0,
        });
        this.emitNotesChanged('download-model');
        const dl = await this.downloadModelForTask(note.modelSize || note.model_size, modelDir, task);
        if (!dl.ok) {
          if (task.paused) return this.finishStoppedTask(task, vn.getVideoNote(db, id));
          vn.updateVideoNote(db, id, { status: task.cancelled ? 'cancelled' : 'error', stage_text: task.cancelled ? '已取消模型下载' : '模型下载失败', error: dl.error || '模型下载失败，请检查网络后重试' });
          this.upsertTaskRow(id, { status: task.cancelled ? 'cancelled' : 'error', error: dl.error || '模型下载失败', finished_at: require('./time-utils').nowISO() }, task.taskRowId);
          this.emitNotesChanged('error');
          db.saveNow();
          return finishUp();
        }
      }

      const baseOffset = Number(note.start_offset || 0);
      const resumeMode = !!task.opts.resume && !task.opts.forceFresh;
      const resumeSec = resumeMode
        ? Math.max(baseOffset, Number(task.opts.resumeSec || note.resume_from_sec) || task.segments.reduce((m, s) => Math.max(m, Number(s.end) || 0), 0))
        : baseOffset;

      if (resumeMode) {
        task.segments = task.segments.filter((s) => Number(s.end) <= resumeSec + 0.3).map((s, i) => ({ index: i + 1, start: Number(s.start), end: Number(s.end), text: s.text }));
      } else {
        task.segments = [];
      }
      db.run('UPDATE video_notes SET segments = ?, progress = ?, resume_from_sec = ? WHERE id = ?', [JSON.stringify(task.segments), resumeMode && note.duration_seconds ? resumeSec / note.duration_seconds : 0, resumeSec, id]);

      vn.updateVideoNote(db, id, {
        status: 'transcribing',
        progress: resumeMode ? 0.05 : 0.01,
        error: '',
        stage_text: resumeMode ? `正在从断点 ${vn.fmtTimestamp(resumeSec)} 继续识别语音…` : '启动本地识别引擎…',
      });
      this.emitNotesChanged('transcribe-start');
      this.emitProgress(id);

      // 计算本次要识别的绝对时间范围（用于全局百分比显示）
      let sliceStartAbs = resumeSec;
      let sliceLenSec = 0;
      let totalMediaDur = Number(note.duration_seconds || 0) || null;
      const baseLimit = note.duration_limit ? Number(note.duration_limit) : null;
      const durArg = baseLimit !== null ? Math.max(0, baseLimit - (sliceStartAbs - baseOffset)) : 0;

      // 若指定截取窗口已全部转完则直接跳到笔记生成
      if (baseLimit !== null && (sliceStartAbs - baseOffset) >= baseLimit - 0.5 && task.segments.length > 0) {
        this.upsertTaskRow(id, { status: 'done', progress: 1, finished_at: require('./time-utils').nowISO() }, task.taskRowId);
        await this.runPostTranscribeSummary(vn.getVideoNote(db, id));
        return finishUp();
      }

      const lang = this.db.getAllSettings().transcribe_language || note.language || 'zh';
      const args = [
        this.runnerPath,
        '--mode', 'transcribe',
        '--input', note.video_path,
        '--model', note.model_size,
        '--model-dir', modelDir,
        '--cache-dir', path.join(this.modelsDir, '_hf_cache'),
        '--language', lang || 'zh',
        '--device', 'auto',
        '--start', String(sliceStartAbs),
        '--duration', String(durArg || 0),
        '--subject', note.subject || '',
      ];

      let lastDbProgressWrite = 0;
      let lastErrorMsg = '';
      const filterThreshold = resumeMode ? resumeSec + 0.3 : -1;

      const res = await this.spawnAsrRunner(py.pythonExe, args, task, (obj) => {
        if (task.cancelled || task.paused) return;
        if (obj.type === 'status') {
          const st = obj.stage === 'extracting' ? 'extracting' : 'transcribing';
          vn.updateProgressFast(db, id, { status: st, stage_text: obj.text || '' });
          this.emitProgress(id);
        } else if (obj.type === 'extract_progress') {
          vn.updateProgressFast(db, id, { stage_text: `正在解码音轨片段… ${Math.round((obj.percent || 0) * 100)}%` });
          this.emitProgress(id);
        } else if (obj.type === 'info') {
          totalMediaDur = obj.totalDuration || totalMediaDur;
          sliceLenSec = obj.sliceDuration || 0;
          db.run('UPDATE video_notes SET duration_seconds = ?, device_used = ? WHERE id = ?', [totalMediaDur, obj.device || 'cpu', id]);
        } else if (obj.type === 'segment') {
          // 断点续传时跳过与已保留片段重叠的部分（全新转写时 filterThreshold=-1 不过滤任何片段）
          if (Number(obj.end) <= filterThreshold) return;
          const seg = { index: task.segments.length + 1, start: obj.start, end: obj.end, text: obj.text };
          task.segments.push(seg);
          task.lastProcessedAbsSec = Math.max(task.lastProcessedAbsSec || 0, Number(obj.end) || 0);
          vn.appendSegmentFast(db, id, task.segments);
          this.emitSegment(id, seg);
        } else if (obj.type === 'progress') {
          const now = Date.now();
          if (now - lastDbProgressWrite > 800) {
            lastDbProgressWrite = now;
            let globalPct = obj.percent;
            if (totalMediaDur && totalMediaDur > 0 && sliceLenSec) {
              globalPct = Math.min(0.99, Math.max(0, (sliceStartAbs + (obj.percent || 0) * sliceLenSec) / totalMediaDur));
            } else {
              globalPct = Math.min(0.99, Math.max(0.01, obj.percent || 0));
            }
            vn.updateProgressFast(db, id, { progress: globalPct });
            this.upsertTaskRow(id, { status: 'transcribing', progress: globalPct, processed_sec: task.lastProcessedAbsSec || sliceStartAbs }, task.taskRowId);
            this.emitProgress(id);
            db.saveNow();
          }
        } else if (obj.type === 'error') {
          lastErrorMsg = obj.message || '';
        } else if (obj.type === 'done') {
          if (obj.language) db.run('UPDATE video_notes SET language = ? WHERE id = ?', [obj.language, id]);
        }
      });

      if (task.paused) return this.finishStoppedTask(task, vn.getVideoNote(db, id), false, true);

      if (task.cancelled) {
        vn.updateVideoNote(db, id, { status: 'cancelled', stage_text: `已取消转写（已识别的 ${task.segments.length} 段逐字稿已保留，可继续转写或总结）`, resumeFromSec: task.lastProcessedAbsSec || resumeSec });
        this.upsertTaskRow(id, { status: 'cancelled', processed_sec: task.lastProcessedAbsSec || resumeSec, finished_at: require('./time-utils').nowISO() }, task.taskRowId);
        this.emitNotesChanged('cancelled');
        db.saveNow();
        return finishUp();
      }

      if (res.code !== 0) {
        const errText = (lastErrorMsg || res.errorText || '语音识别进程异常退出').slice(0, 600);
        const hasPart = task.segments.length > 0;
        vn.updateVideoNote(db, id, {
          status: hasPart ? 'paused' : 'error',
          stage_text: hasPart ? `转写中断，已保留前 ${vn.fmtTimestamp(task.lastProcessedAbsSec)} 的 ${task.segments.length} 段文稿，可点「继续转写」接着识别` : '转写失败（可点「重试」）',
          error: errText,
          resumeFromSec: task.lastProcessedAbsSec || resumeSec,
        });
        this.upsertTaskRow(id, { status: hasPart ? 'paused' : 'error', error: errText, processed_sec: task.lastProcessedAbsSec || resumeSec, finished_at: require('./time-utils').nowISO() }, task.taskRowId);
        this.emitNotesChanged('error');
        this.onNotify({ title: '⚠️ 视频转写中断', body: hasPart ? `已保留部分逐字稿（${task.segments.length} 段），可在视频笔记中从断点继续。原因：${errText.slice(0, 80)}` : `《${note.title}》转写失败：${errText.slice(0, 80)}` });
        db.saveNow();
        return finishUp();
      }

      vn.updateVideoNote(db, id, {
        progress: 1,
        resumeFromSec: 0,
        stage_text: `语音转写完成（共 ${task.segments.length} 段）`,
        duration_seconds: totalMediaDur || note.duration_seconds,
      });
      this.upsertTaskRow(id, { status: 'done', progress: 1, processed_sec: totalMediaDur || 0, finished_at: require('./time-utils').nowISO() }, task.taskRowId);
      db.saveNow();
      this.emitNotesChanged('transcribed');

      await this.runPostTranscribeSummary(vn.getVideoNote(db, id));

      // 转写与总结结束后，若是「在线下载的临时文件」且开启了自动清理，安全删除临时视频
      if (this.downloadManager) {
        try { this.downloadManager.cleanTempFileIfNeeded(id); } catch (_) {}
      }

      db.saveNow();
      this.emitProgress(id);
      finishUp();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      vn.updateVideoNote(db, id, { status: 'error', stage_text: '任务出错', error: msg });
      this.upsertTaskRow(id, { status: 'error', error: msg, finished_at: require('./time-utils').nowISO() }, task.taskRowId);
      this.emitNotesChanged('error');
      db.saveNow();
      finishUp();
    }
  }

  finishStoppedTask(task, note, missingPy = false, isPaused = true) {
    const db = this.db;
    const id = note.id;
    const lastSec = task.segments.length ? task.segments.reduce((m, s) => Math.max(m, Number(s.end) || 0), 0) : (note.resume_from_sec || 0);
    if (!isPaused) {
      vn.updateVideoNote(db, id, { status: 'cancelled', stage_text: '已取消任务', resumeFromSec: lastSec });
      this.upsertTaskRow(id, { status: 'cancelled', processed_sec: lastSec, finished_at: require('./time-utils').nowISO() }, task.taskRowId);
    } else {
      vn.updateVideoNote(db, id, {
        status: 'paused',
        resumeFromSec: lastSec,
        stage_text: `已暂停（已保留 ${task.segments.length} 段文稿，识别至 ${vn.fmtTimestamp(lastSec)}，点「继续转写」接着识别）`,
        progress: note.duration_seconds ? Math.min(0.99, lastSec / note.duration_seconds) : note.progress,
      });
      this.upsertTaskRow(id, { status: 'paused', processed_sec: lastSec }, task.taskRowId);
    }
    db.saveNow();
    this.emitNotesChanged(isPaused ? 'paused' : 'cancelled');
    this.emitProgress(id);
    this.activeTasks.delete(id);
    this.current = this.activeTasks.values().next().value || null;
    this.pumpQueue();
  }

  async runPostTranscribeSummary(freshNote) {
    const id = freshNote.id;
    if (freshNote.auto_summary === 'local') {
      this.performLocalSummary(id);
      this.onNotify({ title: '✅ 视频笔记已生成（本地离线整理）', body: `《${freshNote.title}》已完成转写与 7 节模板笔记整理，共 ${freshNote.segments.length} 段。` });
    } else if (freshNote.auto_summary === 'ai') {
      const settings = this.db.getAllSettings();
      const mode = settings.note_engine_mode === 'local_llm' ? 'local_llm' : 'cloud_ai';
      if (mode === 'local_llm') {
        try {
          await this.performStreamingSummary(id, { mode: 'local_llm' });
          this.onNotify({ title: '✅ 本地大模型笔记已生成', body: `《${freshNote.title}》已通过本地模型接口完成笔记整理（数据未外发）。` });
        } catch (e) {
          vn.updateVideoNote(this.db, id, { status: 'transcribed', stage_text: '本地模型接口总结失败，逐字稿已完整保留，可重试或改用本地离线整理', error: e.message });
          this.emitNotesChanged('ai-error');
        }
      } else {
        // 合规红线：自动后台任务绝不未经二次确认把文字稿发往云端！
        if (freshNote.segments && freshNote.segments.length) {
          try { this.performLocalSummary(id); } catch (_) {}
        }
        vn.updateVideoNote(this.db, id, {
          status: 'transcribed',
          stage_text: '转写完成（按隐私规则未自动上传云端；已生成离线整理稿，可手动点击「AI 精讲」并确认后上传云端精修）',
        });
        this.emitNotesChanged('transcribed');
        this.onNotify({ title: '✅ 视频语音转写完成', body: `《${freshNote.title}》逐字稿已生成，已提供离线整理稿；需要云端精修请手动确认上传。` });
      }
    } else {
      vn.updateVideoNote(this.db, id, { status: 'transcribed', stage_text: '转写完成（未自动总结），请选择「本地整理」或「AI 总结」' });
      this.emitNotesChanged('transcribed');
      this.onNotify({ title: '✅ 视频语音转写完成', body: `《${freshNote.title}》逐字稿已生成，可打开查看。` });
    }
  }

  async downloadModelForTask(modelSize, modelDir, task) {
    const pyExe = this.venvPythonPath();
    for (const endpoint of HF_ENDPOINTS) {
      let lastErr = '';
      const args = [
        this.runnerPath, '--mode', 'download', '--model', modelSize,
        '--model-dir', modelDir, '--hf-endpoint', endpoint,
      ];
      const exe = fs.existsSync(pyExe) ? pyExe : (this.pyCheckCache && this.pyCheckCache.pythonExe) || 'python';
      const res = await this.spawnAsrRunner(exe, args, task, (obj) => {
        if (obj.type === 'download_progress' && task.noteId && task.noteId !== 'model-download') {
          const pctTxt = obj.percent ? `（已下载 ${obj.downloadedMB || 0}MB / 约 ${obj.approxMB || ''}MB，${Math.round(obj.percent * 100)}%）` : '';
          vn.updateProgressFast(this.db, task.noteId, { stage_text: `正在下载 ${modelSize} 模型权重${pctTxt}…` });
          this.emitProgress(task.noteId);
        }
      });
      lastErr = res.errorText || '';
      if (res.code === 0 && fs.existsSync(path.join(modelDir, 'model.bin'))) return { ok: true };
      if (task.cancelled || task.paused) return { ok: false, cancelled: true, error: '下载已中断' };
      console.warn('[asr] model download failed from', endpoint, lastErr.slice(-200));
    }
    return { ok: false, error: `模型下载失败：镜像站不可达。请检查网络后重试，或手动下载 Systran/faster-whisper-${modelSize} 模型文件放入：${modelDir}` };
  }

  /** 在组件设置面板手动下载某个模型规格（带进度事件） */
  downloadModelStandalone(modelSize) {
    if (!MODEL_SPECS[modelSize]) throw new Error('未知的模型规格');
    const cur = this.modelDownloads.get(modelSize);
    if (cur && cur.running) return { started: false, alreadyRunning: true };

    const state = { running: true, percent: 0, downloadedMB: 0, approxMB: MODEL_SPECS[modelSize].approxMB, error: '', cancelled: false };
    this.modelDownloads.set(modelSize, state);
    const modelDir = path.join(this.modelsDir, modelSize);

    (async () => {
      const py = await this.resolveAsrPython();
      const exe = fs.existsSync(this.venvPythonPath()) ? this.venvPythonPath() : (py.ok ? py.pythonExe : this.venvPythonPath());
      let lastErr = '';
      for (const endpoint of HF_ENDPOINTS) {
        if (state.cancelled) break;
        await new Promise((resolve) => {
          const args = [this.runnerPath, '--mode', 'download', '--model', modelSize, '--model-dir', modelDir, '--hf-endpoint', endpoint];
          const child = spawn(exe, args, { cwd: this.userDataDir, env: this.childEnv(), windowsHide: true });
          state.child = child;
          let buf = '';
          child.stdout.on('data', (c) => {
            buf += c.toString('utf8');
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              try {
                const obj = JSON.parse(line);
                if (obj.type === 'download_progress') {
                  state.percent = obj.percent || 0;
                  state.downloadedMB = obj.downloadedMB || 0;
                  this.onEvent('model-download-progress', { size: modelSize, ...state, status: 'running' });
                } else if (obj.type === 'model_ready') {
                  state.percent = 1;
                }
              } catch (_) {}
            }
          });
          child.stderr.on('data', (c) => { lastErr = (lastErr + c.toString('utf8')).slice(-2000); });
          child.on('close', (code) => resolve({ code, errText: lastErr }));
        });
        if (fs.existsSync(path.join(modelDir, 'model.bin'))) {
          state.running = false;
          state.percent = 1;
          this.onEvent('model-download-progress', { size: modelSize, ...state, status: 'done' });
          this.emitNotesChanged('model-downloaded');
          return;
        }
      }
      state.running = false;
      state.error = state.cancelled ? '已取消下载' : ('模型下载失败：' + (lastErr.split('\n').pop() || '请检查网络连接'));
      this.onEvent('model-download-progress', { size: modelSize, ...state, status: state.cancelled ? 'cancelled' : 'error' });
    })();

    return { started: true };
  }

  cancelModelDownload(modelSize) {
    const state = this.modelDownloads.get(modelSize);
    if (state && state.running) {
      state.cancelled = true;
      try { if (state.child) state.child.kill(); } catch (_) {}
      state.running = false;
      this.onEvent('model-download-progress', { size: modelSize, ...state, status: 'cancelled' });
      return { cancelled: true };
    }
    return { cancelled: false };
  }

  deleteModel(modelSize) {
    if (!MODEL_SPECS[modelSize]) throw new Error('未知模型规格');
    for (const t of this.activeTasks.values()) {
      const n = vn.getVideoNote(this.db, t.noteId);
      if (n && n.model_size === modelSize) throw new Error(`模型 ${modelSize} 正在被转写任务使用，请先暂停或取消该任务后再删除。`);
    }
    const dir = path.join(this.modelsDir, modelSize);
    if (!fs.existsSync(dir)) return { deleted: false, reason: '本地尚未下载该模型' };
    fs.rmSync(dir, { recursive: true, force: true });
    this.emitNotesChanged('model-deleted');
    return { deleted: true, modelSize };
  }

  /** AI 总结（兼容旧入口：走流式引擎非云端确认场景仅限内部；外部 UI 请用 performStreamingSummary） */
  async performAiSummary(noteId, opts = {}) {
    // 旧的直接云端非流式调用保留给无 opts 的内部兼容；为遵循合规，默认若走云端且 opts.confirmed !== true 则明确拦截
    return this.performStreamingSummary(noteId, { mode: opts.mode || 'cloud_ai', confirmed: opts.confirmed, templateId: opts.templateId, compressedOnly: opts.compressedOnly, sectionMarkdown: opts.sectionMarkdown });
  }

  /** 流式笔记生成（本地兼容接口 local_llm 或云端 cloud_ai；云端必须 confirmed=true 二次确认） */
  async performStreamingSummary(noteId, { mode = 'cloud_ai', confirmed = false, templateId = '', templatePrompt = '', compressedOnly = false, sectionMarkdown = null, resumeCheckpoints = null } = {}) {
    const db = this.db;
    const note = vn.getVideoNote(db, noteId);
    if (!note) throw new Error('笔记不存在');
    if (this.streamJobs.has(noteId)) throw new Error('该笔记正在生成中，请先等待完成或点击「停止生成」');

    const settings = db.getAllSettings();
    // 强制后端兜底：调用云端接口前必须经过用户确认（防止绕过 UI）
    if (mode === 'cloud_ai' && confirmed !== true) {
      throw new Error('调用云端大模型 API 前需要您确认文字稿上传（隐私保护：发送前必须二次确认）。');
    }
    // 同时检查：若 local_llm 接口被用户填成了非本地公网地址，同样要求确认上传
    if (mode === 'local_llm' && confirmed !== true) {
      const lb = settings.local_llm_base_url || '';
      const isLocal = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/i.test(lb);
      if (!isLocal) throw new Error('当前配置的模型接口地址不是本机/局域网地址，发送至该地址前需要您确认数据外发（confirmed=true）。');
    }

    const tplSvc = require('./services/note-template-service');
    const tpl = templatePrompt
      ? { prompt: templatePrompt }
      : tplSvc.resolveTemplate(db, { templateId: templateId || note.template_id || settings.note_template_id, subject: note.subject });

    const prevNote = vn.getVideoNote(db, noteId);
    const prevStatus = prevNote.status === 'summarizing' ? 'transcribed' : prevNote.status;
    const abortController = new AbortController();
    const taskRowId = this.upsertTaskRow(noteId, {
      task_type: 'summary', status: 'summarizing', progress: 0.05,
      checkpoint_json: JSON.stringify(resumeCheckpoints || []),
    }, null, 'summary');

    this.streamJobs.set(noteId, { abortController, taskRowId });
    vn.updateVideoNote(db, noteId, {
      status: 'summarizing', stage_text: mode === 'local_llm' ? `本地模型（${settings.local_llm_model || ''}）流式生成笔记中…` : `云端 AI（${settings.ai_model || ''}）流式生成笔记中…`, error: '',
      templateId: tpl.id || '',
    });
    this.emitNotesChanged('ai-start');

    let lastStreamSave = 0;
    let lastStreamFull = '';
    let checkpoints = Array.isArray(resumeCheckpoints) ? [...resumeCheckpoints] : [];

    try {
      const result = await ai.summarizeStreaming({
        settings,
        note: prevNote,
        mode,
        templatePrompt: tpl.prompt,
        compressedOnly: !!compressedOnly,
        resumeCheckpoints: resumeCheckpoints || (checkpoints.some(Boolean) ? checkpoints : null),
        sectionMarkdownTarget: sectionMarkdown || null,
        signal: abortController.signal,
        onChunk: (piece, full, showInEditor = true) => {
          if (!showInEditor) return;
          lastStreamFull = full;
          const now = Date.now();
          // 流式过程中每 800ms 落一次库防崩溃丢失，完成后统一精确写入
          if (now - lastStreamSave > 800) {
            lastStreamSave = now;
            try {
              db.run('UPDATE video_notes SET note_markdown = ?, updated_at = ? WHERE id = ?', [full, require('./time-utils').nowISO(), noteId]);
            } catch (_) {}
          }
          this.onEvent('note-stream', { noteId, delta: piece, text: full, done: false, sectionOnly: !!sectionMarkdown });
        },
        onProgress: (text, pct) => {
          vn.updateProgressFast(db, noteId, { status: 'summarizing', stage_text: text, progress: Number(pct) || 0.5 });
          this.emitProgress(noteId);
          this.onEvent('note-stream-status', { noteId, text, percent: pct });
        },
        onCheckpoint: (arr) => {
          checkpoints = arr;
          this.upsertTaskRow(noteId, { checkpoint_json: JSON.stringify(arr) }, taskRowId);
          db.saveNow();
        },
      });

      const mergedMarkdown = result.markdown || lastStreamFull || prevNote.note_markdown;
      const updatePatch = {
        note_markdown: mergedMarkdown,
        summary_mode: mode === 'local_llm' ? 'local_llm' : 'cloud_ai',
        isEdited: false, // 标记为 AI 生成内容（用户后续手动编辑会置 isEdited=true）
        status: 'done',
        progress: 1,
        stage_text: result.sectionOnly ? '已完成单章节重生成（其它章节保持不变）' : (mode === 'local_llm' ? '本地兼容接口流式笔记生成完成' : '云端 AI 流式笔记生成完成（内容由模型整理，请核对公式细节）'),
        error: '',
      };
      if (result.tags && result.tags.length && !result.sectionOnly) updatePatch.tags = result.tags;
      const updated = vn.updateVideoNote(db, noteId, updatePatch);
      this.upsertTaskRow(noteId, { status: 'done', progress: 1, checkpoint_json: '[]', finished_at: require('./time-utils').nowISO() }, taskRowId);
      this.streamJobs.delete(noteId);
      this.onEvent('note-stream', { noteId, done: true, text: mergedMarkdown, tags: updated.tags, sectionOnly: result.sectionOnly });
      this.emitNotesChanged('ai-done');
      db.saveNow();
      return updated;
    } catch (err) {
      // 失败或中止时：绝不覆盖/删除已保存逐字稿；已生成的部分正文（lastStreamFull）保留到 note_markdown（若用户原本有笔记且本次失败在 map 阶段未产新稿，则保留原稿）
      const keptNew = lastStreamFull && lastStreamFull.trim().length > 10 ? lastStreamFull : prevNote.note_markdown;
      const wasAborted = !!err.aborted || abortController.signal.aborted || (checkpoints.length > 0 && err.completedCheckpoints);
      vn.updateVideoNote(db, noteId, {
        note_markdown: keptNew,
        status: wasAborted ? prevStatus : prevStatus,
        stage_text: wasAborted
          ? (checkpoints.length ? `已停止生成（已完成 ${checkpoints.filter(Boolean).length} 个分段已保存，可点「继续生成」从断点接着做）` : '已停止生成（已保留已生成的部分笔记与原逐字稿）')
          : '笔记生成未完成（逐字稿已完整保留，可重试或改用本地整理）',
        error: err.aborted ? '' : err.message,
      });
      this.upsertTaskRow(noteId, {
        status: wasAborted ? 'paused' : 'error',
        error: err.message || '',
        checkpoint_json: JSON.stringify(err.completedCheckpoints || checkpoints),
        finished_at: require('./time-utils').nowISO(),
      }, taskRowId);
      this.streamJobs.delete(noteId);
      this.onEvent('note-stream', { noteId, done: true, aborted: !!err.aborted, error: err.aborted ? '' : err.message, text: keptNew });
      this.emitNotesChanged(err.aborted ? 'ai-aborted' : 'ai-error');
      db.saveNow();
      if (err.aborted) return vn.getVideoNote(db, noteId);
      throw err;
    }
  }

  /** 查询未完成 summary 任务的 checkpoint，用于断点继续生成（防重复扣费） */
  getResumeSummaryCheckpoints(noteId) {
    const rows = this.getTaskHistory(noteId).filter((t) => t.task_type === 'summary' && t.checkpoint_json && t.checkpoint_json !== '[]');
    if (!rows.length) return null;
    try {
      const arr = JSON.parse(rows[0].checkpoint_json);
      return Array.isArray(arr) && arr.some(Boolean) ? arr : null;
    } catch (_) { return null; }
  }

  stopStreamingSummary(noteId) {
    const job = this.streamJobs.get(noteId);
    if (!job) return { stopped: false };
    job.abortController.abort();
    return { stopped: true };
  }

  getStreamingNoteIds() {
    return [...this.streamJobs.keys()];
  }

  /** 为某个笔记单独重新生成一个章节（流式输出该章节后局部替换，其它章节不动） */
  async regenerateNoteSection(noteId, { heading, mode = 'cloud_ai', confirmed = false, templateId = '' } = {}) {
    const note = vn.getVideoNote(this.db, noteId);
    if (!note) throw new Error('笔记不存在');
    const split = vn.splitMarkdownSections(note.note_markdown || '');
    const sec = split.sections.find((s) => s.heading === heading || s.heading.includes(String(heading || '').replace(/^#+\s*/, '')));
    if (!sec) throw new Error('未找到指定的章节标题：' + heading);
    return this.performStreamingSummary(noteId, { mode, confirmed, templateId, sectionMarkdown: sec.text });
  }

  performLocalSummary(noteId) {
    const note = vn.getVideoNote(this.db, noteId);
    if (!note) throw new Error('笔记不存在');
    if (!note.segments || note.segments.length === 0) {
      throw new Error('还没有逐字稿内容，请先转写或在逐字稿中输入文字。');
    }
    const { markdown, tags } = vn.buildLocalSummary({
      title: note.title,
      subject: note.subject,
      chapter: note.chapter,
      segments: note.segments,
    });
    const updated = vn.updateVideoNote(this.db, noteId, {
      note_markdown: markdown,
      tags: tags && tags.length ? tags : note.tags,
      isEdited: false,
      summary_mode: 'local',
      status: 'done',
      progress: 1,
      stage_text: '已用本地离线规则按 7 节模板整理（未联网，文字稿未外发）',
    });
    this.emitNotesChanged('local-done');
    return updated;
  }

  shutdown() {
    for (const task of this.activeTasks.values()) {
      try { if (task.child) task.child.kill(); } catch (_) {}
    }
    this.activeTasks.clear();
    this.queue = [];
    this.current = null;
    for (const job of this.streamJobs.values()) {
      try { job.abortController.abort(); } catch (_) {}
    }
    this.streamJobs.clear();
    for (const m of this.modelDownloads.values()) {
      try { if (m.child) m.child.kill(); } catch (_) {}
    }
    if (this.install && this.install.child) {
      try { this.install.child.kill(); } catch (_) {}
    }
  }
}

module.exports = { AsrManager, MODEL_SPECS };
