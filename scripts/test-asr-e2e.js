'use strict';

/**
 * 端到端集成验证脚本（不放入默认 npm test，避免依赖本机已下载的模型）：
 * 使用真实 AsrManager 类 + 真实 faster-whisper venv + 本地 MP4 视频文件，验证：
 *   - AsrManager 子进程队列调度
 *   - 逐字稿增量写入 SQLite
 *   - 本地离线笔记自动生成
 * 运行：node scripts/test-asr-e2e.js
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { Database } = require('../src/main/database');
const { AsrManager } = require('../src/main/asr-manager');

async function main() {
  const home = process.env.USERPROFILE;
  const realTools = path.join(home, 'AppData', 'Roaming', 'kaoyan-study-tracker', 'tools');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ky-asr-mgr-e2e-'));
  // 在临时 userData 下建 tools 目录，并把真实 venv / models 通过目录联接(junction)挂接，避免复制几百 MB 文件
  fs.mkdirSync(path.join(tmpDir, 'tools'), { recursive: true });
  fs.symlinkSync(path.join(realTools, 'asr-venv'), path.join(tmpDir, 'tools', 'asr-venv'), 'junction');
  fs.symlinkSync(path.join(realTools, 'models'), path.join(tmpDir, 'tools', 'models'), 'junction');

  const db = await Database.open({ dataDir: tmpDir });
  const events = [];
  const manager = new AsrManager({
    db,
    userDataDir: tmpDir,
    onEvent: (type, payload) => {
      events.push({ type, payload });
    },
    onNotify: (info) => console.log('[notify]', info.title),
  });

  try {
    const comps = await manager.detectComponents(true);
    console.log('Components pythonReady:', comps.pythonReady, 'models downloaded:', comps.models.filter((m) => m.downloaded).map((m) => m.size));
    if (!comps.pythonReady) throw new Error('预期转写环境就绪，实际未就绪');

    const videoPath = path.resolve(__dirname, '..', 'tests', 'fixtures', 'cs408-lecture.mp4');
    const vn = require('../src/main/services/video-notes-service');
    const note = vn.createVideoNote(db, {
      videoPath,
      title: '集成测试-二叉树遍历',
      subject: '408',
      chapter: '二叉树遍历',
      modelSize: 'base',
      autoSummary: 'local',
    });

    const t0 = Date.now();
    manager.enqueueTranscription(note.id);

    // 等待完成（最多 120 秒）
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('转写超时')), 120000);
      const check = setInterval(() => {
        const n = vn.getVideoNote(db, note.id);
        if (n.status === 'done' || n.status === 'error') {
          clearInterval(check);
          clearTimeout(timer);
          resolve(n);
        }
      }, 300);
    });

    const finalNote = vn.getVideoNote(db, note.id);
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`Final status: ${finalNote.status}, segments: ${finalNote.segments.length}, markdown length: ${finalNote.note_markdown.length}, elapsed: ${elapsedSec}s`);
    const segEvents = events.filter((e) => e.type === 'note-segment').length;
    console.log(`Streamed segment events to renderer: ${segEvents}`);
    if (finalNote.status !== 'done') throw new Error('转写未成功完成: ' + finalNote.error);
    if (finalNote.segments.length === 0 || !finalNote.note_markdown.includes('核心知识点')) throw new Error('逐字稿或笔记内容不完整');
    if (finalNote.segments.length !== segEvents) throw new Error(`逐字稿段落数与流式事件数不一致（重复入库）：DB=${finalNote.segments.length} 事件=${segEvents}`);

    console.log('✅ AsrManager 端到端集成测试全部通过！');
    manager.shutdown();
    db.close();
  } finally {
    manager.shutdown();
    try { db.close(); } catch (_) {}
  }
}

main().catch((e) => {
  console.error('集成测试失败：', e);
  process.exit(1);
});
