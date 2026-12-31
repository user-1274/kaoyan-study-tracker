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
  tiny: { label: 'tiny（极速预览）', approxMB: 75, hint: '最快，适合先测试流程；中文专业词错误较多' },
  base: { label: 'base（均衡推荐）', approxMB: 145, hint: '速度与准确率均衡，日常网课推荐' },
  small: { label: 'small（高准确率）', approxMB: 460, hint: '中文更准、专业术语识别更好，耗时约多 1 倍' },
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
    this.current = null; // { noteId, child, cancelled, segments }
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

  enqueueTranscription(noteId) {
    const note = vn.getVideoNote(this.db, noteId);
    if (!note) throw new Error('视频笔记不存在');
    if (!note.video_path || !fs.existsSync(note.video_path)) {
      throw new Error('找不到原始视频文件（可能已被移动或删除）：\n' + (note.video_path || '空路径'));
    }

    if (this.current && this.current.noteId === noteId) return { queued: false, running: true };
    if (this.queue.includes(noteId)) return { queued: true, position: this.queue.indexOf(noteId) + 1 };

    this.queue.push(noteId);
    vn.updateVideoNote(this.db, noteId, {
      status: 'queued',
      progress: 0,
      error: '',
      stage_text: this.current ? `排队等待中（第 ${this.queue.length} 位）…` : '准备开始转写…',
    });
    this.emitNotesChanged('enqueue');
    this.pumpQueue();
    return { queued: true };
  }

  cancelTask(noteId) {
    const qIdx = this.queue.indexOf(noteId);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
      vn.updateVideoNote(this.db, noteId, { status: 'cancelled', stage_text: '已取消排队' });
      this.emitNotesChanged('cancel-queue');
      return { cancelled: true };
    }
    if (this.current && this.current.noteId === noteId) {
      this.current.cancelled = true;
      try { if (this.current.child) this.current.child.kill(); } catch (_) {}
      return { cancelled: true };
    }
    return { cancelled: false };
  }

  /** 串行泵：一次只运行一个转写任务 */
  pumpQueue() {
    if (this.current) return;
    while (this.queue.length > 0) {
      const nextId = this.queue.shift();
      const note = vn.getVideoNote(this.db, nextId);
      if (!note) continue;
      // 更新剩余排队位置
      this.queue.forEach((qid, idx) => {
        vn.updateProgressFast(this.db, qid, { stage_text: `排队等待中（第 ${idx + 1} 位）…` });
      });
      this.current = { noteId: nextId, child: null, cancelled: false, segments: Array.isArray(note.segments) ? [...note.segments] : [] };
      this.runTranscriptionTask(this.current, note).catch((err) => {
        console.error('[asr] task error:', err);
      });
      return;
    }
  }

  spawnAsrRunner(pyExe, args, onJson, onStderrLine) {
    return new Promise((resolve) => {
      const child = spawn(pyExe, args, {
        cwd: this.userDataDir,
        env: this.childEnv(),
        windowsHide: true,
      });
      if (this.current) this.current.child = child;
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
          } catch (_) {
            // 非 JSON 行忽略（例如三方库杂项输出）
          }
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
        resolve({ code: code === null ? -1 : code, errorText: errBuf.trim().slice(-1200) });
      });
    });
  }

  async runTranscriptionTask(task, note) {
    const db = this.db;
    const id = note.id;
    const finishUp = () => {
      if (this.current === task) {
        this.current = null;
        this.pumpQueue();
      }
    };

    try {
      const py = await this.resolveAsrPython();
      if (task.cancelled) return finishUp();
      if (!py.ok) {
        vn.updateVideoNote(db, id, {
          status: 'error',
          stage_text: '缺少转写组件',
          error: '未检测到可用的本地语音识别环境（faster-whisper）。请点击本页右上角「转写组件 / 安装」一键安装（约 150MB，仅安装一次），或在 AI/组件设置中指定已装 faster-whisper 的 Python 路径。',
        });
        this.emitNotesChanged('error');
        return finishUp();
      }

      // 若本地模型目录还没下载好，自动下载所选模型
      const modelDir = path.join(this.modelsDir, note.model_size);
      if (!fs.existsSync(path.join(modelDir, 'model.bin'))) {
        vn.updateVideoNote(db, id, {
          status: 'transcribing',
          stage_text: `首次使用 ${note.model_size} 模型，正在下载模型文件（约 ${MODEL_SPECS[note.model_size]?.approxMB || ''}MB）…`,
          progress: 0,
        });
        this.emitNotesChanged('download-model');
        const dl = await this.downloadModelForTask(note.model_size, modelDir, task);
        if (!dl.ok) {
          if (task.cancelled) vn.updateVideoNote(db, id, { status: 'cancelled', stage_text: '已取消模型下载' });
          else vn.updateVideoNote(db, id, { status: 'error', stage_text: '模型下载失败', error: dl.error || '模型下载失败，请检查网络后重试' });
          this.emitNotesChanged('error');
          db.saveNow();
          return finishUp();
        }
      }

      // 如果当前笔记已有部分逐字稿（如上次中断保留的）且是重新转写，清空重新识别；若是 queued 但 segments 非空且标记重新转写，默认重新转写干净版本
      if (task.isFresh !== false) task.segments = [];
      db.run("UPDATE video_notes SET segments = '[]', progress = 0 WHERE id = ?", [id]);
      vn.updateVideoNote(db, id, {
        status: 'transcribing',
        progress: 0.01,
        error: '',
        stage_text: '启动本地识别引擎…',
      });
      this.emitNotesChanged('transcribe-start');

      let lastDbProgressWrite = 0;
      let lastErrorMsg = '';
      let mediaDuration = null;

      const args = [
        this.runnerPath,
        '--mode', 'transcribe',
        '--input', note.video_path,
        '--model', note.model_size,
        '--model-dir', modelDir,
        '--cache-dir', path.join(this.modelsDir, '_hf_cache'),
        '--language', 'zh',
        '--start', String(note.start_offset || 0),
        '--duration', String(note.duration_limit || 0),
        '--subject', note.subject || '',
      ];

      const res = await this.spawnAsrRunner(py.pythonExe, args, (obj) => {
        if (obj.type === 'status') {
          const st = obj.stage === 'extracting' ? 'extracting' : 'transcribing';
          vn.updateProgressFast(db, id, { status: st, stage_text: obj.text || '' });
          this.emitProgress(id);
        } else if (obj.type === 'info') {
          mediaDuration = obj.totalDuration || mediaDuration;
          vn.updateProgressFast(db, id, { duration_seconds: obj.totalDuration || null });
        } else if (obj.type === 'segment') {
          const seg = { index: task.segments.length + 1, start: obj.start, end: obj.end, text: obj.text };
          task.segments.push(seg);
          vn.appendSegmentFast(db, id, task.segments, seg);
          this.emitSegment(id, seg);
        } else if (obj.type === 'progress') {
          const now = Date.now();
          if (now - lastDbProgressWrite > 900) {
            lastDbProgressWrite = now;
            vn.updateProgressFast(db, id, { progress: obj.percent });
            this.emitProgress(id);
          }
        } else if (obj.type === 'error') {
          lastErrorMsg = obj.message || '';
        }
      });

      if (task.cancelled) {
        const cnt = task.segments.length;
        vn.updateVideoNote(db, id, {
          status: cnt > 0 ? 'transcribed' : 'cancelled',
          progress: cnt > 0 ? 1 : 0,
          stage_text: cnt > 0 ? `已取消转写（保留了已识别的 ${cnt} 段逐字稿，可继续总结）` : '已取消转写',
        });
        this.emitNotesChanged('cancelled');
        db.saveNow();
        return finishUp();
      }

      if (res.code !== 0) {
        const errText = (lastErrorMsg || res.errorText || '语音识别进程异常退出').slice(0, 600);
        vn.updateVideoNote(db, id, {
          status: task.segments.length > 0 ? 'transcribed' : 'error',
          stage_text: task.segments.length > 0 ? '转写中途出错，已保留部分逐字稿' : '转写失败',
          error: errText,
        });
        this.emitNotesChanged('error');
        db.saveNow();
        return finishUp();
      }

      // 转写成功 -> 自动总结处理
      vn.updateVideoNote(db, id, {
        progress: 1,
        stage_text: `语音转写完成（共 ${task.segments.length} 段）`,
        duration_seconds: mediaDuration,
      });
      this.emitNotesChanged('transcribed');

      const freshNote = vn.getVideoNote(db, id);
      if (freshNote.auto_summary === 'local') {
        const summary = vn.buildLocalSummary({
          title: freshNote.title,
          subject: freshNote.subject,
          chapter: freshNote.chapter,
          segments: freshNote.segments,
        });
        vn.updateVideoNote(db, id, {
          note_markdown: summary.markdown,
          summary_mode: 'local',
          status: 'done',
          stage_text: '转写完成，已本地离线整理笔记',
        });
        this.emitNotesChanged('done');
        this.onNotify({
          title: '✅ 视频笔记已生成（本地离线整理）',
          body: `《${freshNote.title}》已完成语音转写与笔记整理，共 ${freshNote.segments.length} 段。`,
        });
      } else if (freshNote.auto_summary === 'ai') {
        const settings = db.getAllSettings();
        if (!settings.ai_api_key) {
          vn.updateVideoNote(db, id, {
            status: 'transcribed',
            stage_text: '转写完成（未配置 API Key，已保留逐字稿，可点「本地整理」或配置 Key 后点「AI 总结」）',
          });
          this.emitNotesChanged('transcribed');
          this.onNotify({ title: '✅ 视频语音转写完成', body: `《${freshNote.title}》逐字稿已生成，可在软件内继续总结成笔记。` });
        } else {
          try {
            await this.performAiSummary(freshNote.id);
            this.onNotify({ title: '✅ AI 视频笔记已生成', body: `《${freshNote.title}》已完成 AI 结构化笔记整理。` });
          } catch (e) {
            vn.updateVideoNote(db, id, { status: 'transcribed', stage_text: 'AI 自动总结失败，逐字稿已保留，可手动重试', error: e.message });
          }
        }
      } else {
        vn.updateVideoNote(db, id, { status: 'transcribed', stage_text: '转写完成（未自动总结），请选择「本地整理」或「AI 总结」' });
        this.emitNotesChanged('transcribed');
        this.onNotify({ title: '✅ 视频语音转写完成', body: `《${freshNote.title}》逐字稿已生成，可打开查看。` });
      }

      db.saveNow();
      this.emitProgress(id);
      finishUp();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      vn.updateVideoNote(db, id, { status: 'error', stage_text: '任务出错', error: msg });
      this.emitNotesChanged('error');
      db.saveNow();
      finishUp();
    }
  }

  async downloadModelForTask(modelSize, modelDir, task) {
    const pyExe = this.venvPythonPath();
    for (const endpoint of HF_ENDPOINTS) {
      let lastErr = '';
      const res = await new Promise((resolve) => {
        const args = [
          this.runnerPath, '--mode', 'download', '--model', modelSize,
          '--model-dir', modelDir, '--hf-endpoint', endpoint,
        ];
        // 复用 venvPython 若存在，否则用当前解析到的 python
        const exe = fs.existsSync(pyExe) ? pyExe : (this.pyCheckCache && this.pyCheckCache.pythonExe) || 'python';
        const child = spawn(exe, args, { cwd: this.userDataDir, env: this.childEnv(), windowsHide: true });
        task.child = child;
        let errText = '';
        child.stdout.on('data', () => {}); // 排空管道防阻塞
        child.stderr.on('data', (c) => {
          const s = c.toString('utf8');
          errText = (errText + s).slice(-3000);
          // 解析 HF 进度百分比用于阶段提示
          const m = s.match(/model\.bin[^\n]*?(\d{1,3})%/);
          if (m) {
            vn.updateProgressFast(this.db, task.noteId, { stage_text: `正在下载 ${modelSize} 模型权重（${m[1]}%）…` });
            this.emitProgress(task.noteId);
          }
        });
        child.on('close', (code) => resolve({ code, errText }));
        child.on('error', (e) => resolve({ code: -1, errText: e.message }));
      });
      if (res.code === 0 && fs.existsSync(path.join(modelDir, 'model.bin'))) return { ok: true };
      lastErr = res.errText;
      if (task.cancelled) break;
      console.warn('[asr] model download failed from', endpoint, lastErr.slice(-200));
    }
    return { ok: false, error: '模型下载失败：' + endpoint + ' 无法访问。请检查网络，或手动下载 Systran/faster-whisper-' + modelSize + ' 模型文件放入：' + modelDir };
  }

  /** AI 总结（仅基于文字稿；失败时不覆盖原有笔记） */
  async performAiSummary(noteId) {
    const db = this.db;
    const note = vn.getVideoNote(db, noteId);
    if (!note) throw new Error('笔记不存在');
    const settings = db.getAllSettings();

    const prevStatus = note.status;
    vn.updateVideoNote(db, noteId, {
      status: 'summarizing',
      stage_text: '正在请求 AI 大模型总结文字稿…',
      progress: 0.2,
      error: '',
    });
    this.emitNotesChanged('ai-start');

    try {
      const markdown = await ai.summarizeWithAI({
        settings,
        note,
        onProgress: (text, pct) => {
          vn.updateProgressFast(db, noteId, { status: 'summarizing', stage_text: text, progress: Number(pct) || 0.5 });
          this.emitProgress(noteId);
        },
      });
      const updated = vn.updateVideoNote(db, noteId, {
        note_markdown: markdown,
        summary_mode: 'ai',
        status: 'done',
        progress: 1,
        stage_text: 'AI 笔记已生成（内容由大模型根据讲稿整理，请结合课程核对公式细节）',
        error: '',
      });
      this.emitNotesChanged('ai-done');
      db.saveNow();
      return updated;
    } catch (err) {
      vn.updateVideoNote(db, noteId, {
        status: prevStatus === 'summarizing' ? 'transcribed' : prevStatus,
        stage_text: 'AI 总结未完成（逐字稿已保留）',
        error: err.message,
      });
      this.emitNotesChanged('ai-error');
      db.saveNow();
      throw err;
    }
  }

  performLocalSummary(noteId) {
    const note = vn.getVideoNote(this.db, noteId);
    if (!note) throw new Error('笔记不存在');
    if (!note.segments || note.segments.length === 0) {
      // 允许没有 segments 但粘贴了文本的情况：若无 segments 也无法整理
      throw new Error('还没有逐字稿内容，请先转写或在逐字稿中输入文字。');
    }
    const { markdown } = vn.buildLocalSummary({
      title: note.title,
      subject: note.subject,
      chapter: note.chapter,
      segments: note.segments,
    });
    const updated = vn.updateVideoNote(this.db, noteId, {
      note_markdown: markdown,
      summary_mode: 'local',
      status: 'done',
      progress: 1,
      stage_text: '已用本地离线规则重新整理（未联网）',
    });
    this.emitNotesChanged('local-done');
    return updated;
  }

  shutdown() {
    if (this.current && this.current.child) {
      try { this.current.child.kill(); } catch (_) {}
    }
    if (this.install && this.install.child) {
      try { this.install.child.kill(); } catch (_) {}
    }
  }
}

module.exports = { AsrManager, MODEL_SPECS };
