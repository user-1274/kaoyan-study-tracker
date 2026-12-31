'use strict';

/**
 * 暂停 -> 断点续传 真实集成测试（不进入默认 npm test，用本机已装的 venv + base 模型实测）
 * 验证：
 *  1. 转写中途调用 pauseTask 能安全停止子进程、保留已识别片段并记录断点秒数（status = 'paused'）
 *  2. 调用 resumeTask 后从断点继续识别剩余语音（不从 0 重跑）
 *  3. 拼接后的完整文稿无重复片段、覆盖完整内容、最终正常生成笔记
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { Database } = require('../src/main/database');
const { AsrManager } = require('../src/main/asr-manager');
const vn = require('../src/main/services/video-notes-service');

async function main() {
  const home = process.env.USERPROFILE;
  const realTools = path.join(home, 'AppData', 'Roaming', 'kaoyan-study-tracker', 'tools');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ky-pause-e2e-'));
  fs.mkdirSync(path.join(tmpDir, 'tools'), { recursive: true });
  fs.symlinkSync(path.join(realTools, 'asr-venv'), path.join(tmpDir, 'tools', 'asr-venv'), 'junction');
  fs.symlinkSync(path.join(realTools, 'models'), path.join(tmpDir, 'tools', 'models'), 'junction');

  const db = await Database.open({ dataDir: tmpDir });
  const manager = new AsrManager({ db, userDataDir: tmpDir, onEvent: () => {}, onNotify: () => {} });
  manager.pyCheckCache = null;

  try {
    // 合成一段约 75 秒的中文讲课 MP4 测试素材（通过 comtypes 调 SAPI 或拼接现有两段）
    const outMp4 = path.join(tmpDir, 'long-lecture.mp4');
    // 使用 PyAV 把现有 cs408 + math2 两段音频首尾拼接为一个 164 秒视频（方便模拟长视频暂停）
    const makeCmd = [
      'import av, numpy as np',
      `paths = [r"${path.resolve(__dirname, '..', 'tests', 'fixtures', 'cs408-lecture.mp4')}", r"${path.resolve(__dirname, '..', 'tests', 'fixtures', 'math2-lecture.mp4')}"]`,
      `out = av.open(r"${outMp4}", "w")`,
      'vs = out.add_stream("mpeg4", rate=5); vs.width=320; vs.height=180; vs.pix_fmt="yuv420p"',
      'as_ = out.add_stream("aac", rate=16000)',
      'import av.audio',
      'from fractions import Fraction',
      'total_a = 0',
      'v_pts = 0',
      'from av import AudioResampler',
      'rs = AudioResampler(format="fltp", layout="mono", rate=16000)',
      'for p in paths:',
      '    c = av.open(p)',
      '    for pkt in c.demux():',
      '        for f in pkt.decode():',
      '            if isinstance(f, av.AudioFrame):',
      '                for rf in rs.resample(f):',
      '                    rf.pts = total_a; rf.time_base = Fraction(1,16000); total_a += rf.samples',
      '                    for op in as_.encode(rf): out.mux(op)',
      '            elif isinstance(f, av.VideoFrame):',
      '                vf = f.reformat(width=320, height=180, format="yuv420p"); vf.pts = v_pts; vf.time_base = Fraction(1,5); v_pts += 1',
      '                for op in vs.encode(vf): out.mux(op)',
      '    c.close()',
      'for rf in rs.resample(None):',
      '    rf.pts = total_a; rf.time_base = Fraction(1,16000); total_a += rf.samples',
      '    for op in as_.encode(rf): out.mux(op)',
      'for op in vs.encode(None): out.mux(op)',
      'for op in as_.encode(None): out.mux(op)',
      'out.close()',
      'print("MADE", round(total_a/16000, 2))',
    ].join('\n');
    const { execFileSync } = require('child_process');
    const makeOut = execFileSync(path.join(tmpDir, 'tools', 'asr-venv', 'Scripts', 'python.exe'), ['-c', makeCmd], { encoding: 'utf8' }).trim();
    console.log('Long fixture:', makeOut, outMp4);

    const note = vn.createVideoNote(db, {
      videoPath: outMp4, title: '暂停续传测试视频', subject: '数学二', chapter: '综合测试',
      modelSize: 'base', autoSummary: 'local',
    });

    manager.enqueueTranscription(note.id, { forceFresh: true });

    // 等待识别出至少 3 个片段后暂停
    const pausedState = await new Promise((resolve, reject) => {
      const t0 = Date.now();
      let pauseRequested = false;
      const timer = setInterval(() => {
        const n = vn.getVideoNote(db, note.id);
        if (n.segments.length >= 3 && !pauseRequested) {
          pauseRequested = true;
          manager.pauseTask(note.id);
        }
        if (n.status === 'paused') {
          clearInterval(timer);
          resolve(n);
        } else if (n.status === 'done' || n.status === 'error') {
          clearInterval(timer);
          reject(new Error('在触发暂停前就已完成或失败：status=' + n.status));
        } else if (Date.now() - t0 > 60000) {
          clearInterval(timer);
          reject(new Error('暂停超时'));
        }
      }, 120);
    });

    console.log(`PAUSED OK -> segments kept: ${pausedState.segments.length}, resume_from_sec: ${pausedState.resume_from_sec}s, stage: ${pausedState.stage_text}`);
    if (pausedState.segments.length < 1) throw new Error('暂停后未保留任何片段');
    if (pausedState.resume_from_sec <= 0) throw new Error('未记录断点秒数');

    // 等待 1 秒确认暂停后不会自己又启动（防自动重启保护）
    await new Promise((r) => setTimeout(r, 1000));
    const stillPaused = vn.getVideoNote(db, note.id);
    if (stillPaused.status !== 'paused') throw new Error('手动暂停后被自动重启了！status=' + stillPaused.status);

    // 继续转写（从断点）
    manager.resumeTask(note.id);
    await new Promise((resolve, reject) => {
      const t0 = Date.now();
      const timer = setInterval(() => {
        const n = vn.getVideoNote(db, note.id);
        if (n.status === 'done' || n.status === 'error') {
          clearInterval(timer);
          if (n.status === 'error') reject(new Error('续传失败：' + n.error));
          else resolve(n);
        } else if (Date.now() - t0 > 120000) {
          clearInterval(timer);
          reject(new Error('续传超时'));
        }
      }, 300);
    });

    const finalN = vn.getVideoNote(db, note.id);
    console.log(`RESUME DONE -> total segments: ${finalN.segments.length} (was ${pausedState.segments.length}), duration: ${finalN.duration_seconds}s`);
    if (finalN.status !== 'done') throw new Error('最终状态不是 done');
    if (finalN.segments.length <= pausedState.segments.length) throw new Error('续传后片段数没有增加');

    // 验证时间单调且无大段重复文本
    for (let i = 1; i < finalN.segments.length; i++) {
      const prev = finalN.segments[i - 1];
      const cur = finalN.segments[i];
      if (cur.start < prev.end - 1.5) throw new Error(`第 ${i} 段与前段重叠过大：prev.end=${prev.end}, cur.start=${cur.start}`);
      if (cur.text === prev.text) throw new Error(`第 ${i} 段与前段文本完全重复：${cur.text}`);
    }
    if (!finalN.note_markdown.includes('一句话总结')) throw new Error('未生成笔记');
    console.log('✅ 暂停保留片段 + 防自动重启 + 断点继续拼接去重 集成测试全部通过！');
  } finally {
    manager.shutdown();
    try { db.close(); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((e) => { console.error('FAIL:', e.message || e); process.exit(1); });
