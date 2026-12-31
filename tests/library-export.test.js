'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Database } = require('../src/main/database');
const blocksSvc = require('../src/main/services/blocks-service');
const vn = require('../src/main/services/video-notes-service');
const lib = require('../src/main/local-library-service');
const pdfSvc = require('../src/main/services/pdf-export');
const { AsrManager } = require('../src/main/asr-manager');
const { DownloadManager } = require('../src/main/download-manager');

async function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoyan-lib-test-'));
  const db = await Database.open({ dataDir: dir });
  return { db, dir, cleanup: () => { try { db.close(); } catch (_) {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} } };
}

test('本地目录扫描：多格式识别、递归开关、隐藏目录跳过、不存在目录报错', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoyan-scan-'));
  try {
    fs.writeFileSync(path.join(root, '视频1.mp4'), 'fake1');
    fs.writeFileSync(path.join(root, '视频2.mkv'), 'fake2');
    fs.writeFileSync(path.join(root, '说明.txt'), 'not video');
    fs.mkdirSync(path.join(root, '子文件夹'));
    fs.writeFileSync(path.join(root, '子文件夹', '第三课.flv'), 'fake3');
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', '不应扫到.mp4'), 'fake');

    const all = lib.scanDirectory(root, { recursive: true });
    assert.equal(all.items.length, 3, '递归扫描应找到 3 个视频且跳过隐藏目录和非视频文件');
    const topOnly = lib.scanDirectory(root, { recursive: false });
    assert.equal(topOnly.items.length, 2, '关闭递归只返回顶层 2 个视频');
    assert.throws(() => lib.scanDirectory(path.join(root, '不存在目录123')), /文件夹不存在/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('本地库缓存与失效检测：文件被删除后标红 missing 并给原因，不崩溃；监听新文件进列表但不自动转录', async () => {
  const { db, dir, cleanup } = await makeDb();
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoyan-watch-'));
  try {
    fs.writeFileSync(path.join(watchDir, 'a.mp4'), 'content-a');
    const added = lib.addFolderToLibrary(db, dir, watchDir, { recursive: true, watchEnabled: true });
    assert.equal(added.foundCount, 1);

    // 文件被删除/移动后列表标红，不抛错
    fs.unlinkSync(path.join(watchDir, 'a.mp4'));
    const res1 = lib.decorateLibraryItems(db, dir, Object.values(lib.readCache(dir).files), {});
    assert.equal(res1.items[0].missing, true);
    assert.equal(res1.items[0].transState, 'missing');
    assert.ok(res1.items[0].stateReason.length > 3);

    // 开启监听后往目录里放一个新视频：应回调 onFilesAdded 自动进列表，且绝不自动在 video_notes 里开始转写
    let watchedNewPaths = [];
    lib.syncWatchers(db, dir, (paths) => { watchedNewPaths.push(...paths); });
    assert.ok(lib.getWatchingPaths().some((p) => p.toLowerCase() === path.resolve(watchDir).toLowerCase()), 'watch 句柄已生效');

    await new Promise((r) => setTimeout(r, 300));
    const newFile = path.join(watchDir, '新放入的课程.mp4');
    fs.writeFileSync(newFile, 'new-video-bytes');
    await new Promise((r) => setTimeout(r, 2600)); // 等 1.5s 去抖落盘

    lib.closeAllWatchers();
    assert.ok(watchedNewPaths.some((p) => path.basename(p) === '新放入的课程.mp4'), '监听回调收到了新放入的视频');
    const notesInDb = db.all('SELECT * FROM video_notes');
    assert.equal(notesInDb.length, 0, '监听发现的新视频绝不自动开始转录（需用户确认）');

    // 从缓存移除条目与移除目录（不动磁盘文件）
    lib.removePathsFromCache(dir, [newFile]);
    lib.removeFolderFromLibrary(db, dir, added.folderId, false);
    assert.equal(lib.listWatchedFolders(db).length, 0);
  } finally {
    lib.closeAllWatchers();
    cleanup();
    try { fs.rmSync(watchDir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('字幕导出：SRT、WebVTT、带时间戳 TXT 格式标准准确', () => {
  const segs = [
    { start: 65.2, end: 75.8, text: '第一行字幕：泰勒公式' },
    { start: 3661, end: 3665, text: '第二行字幕：展开阶数' },
  ];
  const srt = vn.buildSrt(segs);
  assert.ok(srt.startsWith('1\n00:01:05,200 --> 00:01:15,800\n第一行字幕：泰勒公式'));
  assert.ok(srt.includes('01:01:01,000 --> 01:01:05,000'), '超过 1 小时的时间格式为 HH:MM:SS');

  const vtt = vn.buildVtt(segs);
  assert.ok(vtt.startsWith('WEBVTT\n\n00:01:05.200 --> 00:01:15.800'));

  const txt = vn.buildTimestampedTxt(segs);
  assert.ok(txt.includes('[00:01:05 -> 00:01:15] 第一行字幕：泰勒公式'));
});

test('HTML 导出防 XSS 转义与标签/表格排版渲染', () => {
  const note = { title: '测试<script>alert(1)</script>', subject: '408', tags: ['408-树'], note_markdown: '# 标题\n\n| 名称 | 公式 |\n|---|---|\n| 泰勒 | $e^x$ |\n\n<script>alert("xss")</script>\n\n```js\nconst a = 1;\n```' };
  note.word_count = 50;
  const html = vn.buildNoteExportHtml(note, { includeTranscript: true });
  assert.ok(!html.includes('<script>alert'), '用户 Markdown 中的 script 标签必须被转义');
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<table>'), 'Markdown 表格渲染为 HTML 表格');
  assert.ok(html.includes('<pre><code>const a = 1;'), '代码块正确渲染');
});

test('章节切分与单章节替换：局部修改不影响其它章节与开头前言', () => {
  const md = '# 标题\n\n前言保留\n\n## 一、一句话总结\n旧总结\n\n## 二、核心知识点\n知识点A\n知识点B\n\n## 三、易错点\n旧易错\n';
  const sp = vn.splitMarkdownSections(md);
  assert.equal(sp.sections.length, 3);
  const replaced = vn.replaceMarkdownSection(md, '## 二、核心知识点', '全新的核心知识点条目 [01:20]');
  assert.ok(replaced.includes('前言保留'));
  assert.ok(replaced.includes('旧总结'));
  assert.ok(replaced.includes('旧易错'));
  assert.ok(replaced.includes('全新的核心知识点条目'));
  assert.ok(!replaced.includes('知识点A'), '被替换的旧章节内容已移除');
});

test('软删除与回收站还原/彻底删除、旧 JSON 备份恢复兼容（v2 备份无新列也能恢复到 v3）', async () => {
  const { db, cleanup } = await makeDb();
  try {
    const n = vn.createVideoNote(db, { videoPath: '', title: '待删除笔记', subject: '数学二', startNow: false });
    vn.softDeleteVideoNote(db, n.id);
    assert.equal(vn.listVideoNotes(db, {}).length, 0, '软删除后默认列表不显示');
    assert.equal(vn.listVideoNotes(db, { trash: true }).length, 1, '回收站里能看到');
    vn.restoreVideoNote(db, n.id);
    assert.equal(vn.listVideoNotes(db, {}).length, 1, '还原后回到正常列表');
    vn.softDeleteVideoNote(db, n.id);
    assert.equal(vn.emptyRecycleBin(db), 1, '清空回收站删除 1 条');
    assert.equal(vn.listVideoNotes(db, { trash: true }).length, 0);

    // 构造 v2 旧备份 JSON（不包含 tags 等 v3 新列，不包含新表）恢复测试
    const oldRow = {
      id: 'old_vn_1', title: 'v2老笔记', video_path: 'D:/a.mp4', subject: '408', chapter: '', block_id: null,
      start_offset: 0, duration_limit: null, duration_seconds: 100, status: 'done', progress: 1, stage_text: '完成',
      segments: '[]', note_markdown: '# 旧笔记', summary_mode: 'local', auto_summary: 'local', model_size: 'base',
      error: '', created_at: '2026-12-01T10:00:00', updated_at: '2026-12-01T10:00:00',
    };
    const backupSvc = require('../src/main/services/backup-service');
    const payload = backupSvc.exportJSONData(db);
    payload.schemaVersion = 2;
    payload.data.video_notes = [oldRow];
    delete payload.data.note_tasks;
    delete payload.data.note_templates;
    delete payload.data.watched_folders;
    // 去掉 video_notes 的 v3 新键模拟真实 v2 导出
    const v2Cols = backupSvc.TABLE_COLUMNS.video_notes.slice(0, 21);
    payload.data.video_notes = [Object.fromEntries(v2Cols.map((k) => [k, oldRow[k]]))];
    assert.doesNotThrow(() => backupSvc.importJSONData(db, payload), 'v2 旧备份可无损恢复到 v3');
    const restored = vn.getVideoNote(db, 'old_vn_1');
    assert.equal(restored.title, 'v2老笔记');
    assert.deepEqual(restored.tags, []);
  } finally { cleanup(); }
});

test('考研集成：笔记待复习问题一键入错题本（跳过参考答案）与累加学习记录时长', async () => {
  const { db, cleanup } = await makeDb();
  try {
    blocksSvc.ensureDay(db, '2026-12-31');
    const ss = db.get('SELECT * FROM study_sessions WHERE date = ? LIMIT 1', ['2026-12-31']);
    const md = `# 测试笔记\n\n## 六、待复习问题或自测题\n1. 洛必达法则的适用条件是什么？\n2. 为什么等价无穷小不能用于加减项？\n- 泰勒展开阶数怎么确定？\n\n### 参考答案\n- 答案是 0/0 型（这条是答案绝不应被当成题目导入）\n\n## 七、考研科目关联标签\n关联标签：数学二-极限`;
    const n = vn.createVideoNote(db, { videoPath: '', title: '极限自测', subject: '数学二', startNow: false });
    vn.updateVideoNote(db, n.id, { noteMarkdown: md });
    const qs = vn.extractQuestionsFromNote(md);
    assert.equal(qs.length, 3);
    assert.ok(!qs.some((q) => q.includes('这条是答案')), '参考答案绝不能被当成题目导入');

    const r = vn.importQuestionsToMistakes(db, n.id);
    assert.equal(r.count, 3);
    const mRows = db.all('SELECT * FROM mistakes');
    assert.equal(mRows.length, 3);
    assert.ok(mRows[0].next_review_date, '导入了间隔复习日期');

    // 计入学习时长
    const before = Number(ss.actual_seconds || 0);
    const upd = vn.addNoteDurationToSession(db, n.id, 45, ss.id);
    assert.equal(Number(upd.actual_seconds), before + 45 * 60);
    assert.equal(Number(upd.is_manual), 1);
  } finally { cleanup(); }
});

test('PDF 导出（注入 mock BrowserWindow）：生成有效 %PDF 文件头并清理临时 HTML 源文件', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoyan-pdf-test-'));
  let destroyed = false;
  class FakeBrowserWindow {
    constructor() { this.webContents = { printToPDF: async () => Buffer.from('%PDF-1.4\n' + 'A'.repeat(200) + '\n%%EOF') }; }
    async loadFile(filePath) { assert.ok(fs.existsSync(filePath), 'printToPDF 前临时 HTML 必须存在'); }
    destroy() { destroyed = true; }
  }
  try {
    const out = path.join(tmp, 'out.pdf');
    const r = await pdfSvc.exportNoteToPdf({ title: 'PDF测试', note_markdown: '## 一、一句话总结\n你好', tags: [] }, out, { BrowserWindowClass: FakeBrowserWindow });
    assert.ok(r.ok && destroyed);
    assert.ok(fs.existsSync(out));
    assert.equal(fs.readFileSync(out).slice(0, 5).toString(), '%PDF-');
    assert.equal(fs.readdirSync(tmp).filter((f) => f.endsWith('.html')).length, 0, '临时 HTML 文件已清理');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('安全红线：云端生成后端强制要求二次确认（confirmed=true）；临时文件清理绝不触碰本地非临时视频', async () => {
  const { db, dir, cleanup } = await makeDb();
  try {
    // 1. 云端未确认必须直接拒绝
    const n = vn.createVideoNote(db, { videoPath: '', title: '隐私测试', subject: '408', startNow: false });
    vn.updateVideoNote(db, n.id, { segments: [{ start: 0, end: 5, text: '讲稿内容' }] });
    const mgr = new AsrManager({ db, userDataDir: dir, onEvent: () => {}, onNotify: () => {} });
    await assert.rejects(
      mgr.performStreamingSummary(n.id, { mode: 'cloud_ai', confirmed: false }),
      /二次确认|确认/
    );
    const afterN = vn.getVideoNote(db, n.id);
    assert.equal(afterN.segments.length, 1, '被拒绝的云端调用不影响原有逐字稿');

    // 2. 临时下载文件清理：非 url 来源的本地用户视频绝不删除；非 downloads 目录的 url 文件也有路径白名单保护
    const userVideo = path.join(dir, '用户自己的重要课程.mp4');
    fs.writeFileSync(userVideo, 'important-user-data');
    const dm = new DownloadManager({ db, userDataDir: dir, onEvent: () => {}, onNotify: () => {} });

    const localN = vn.createVideoNote(db, { videoPath: userVideo, title: '本地视频', sourceType: 'local' });
    dm.cleanTempFileIfNeeded(localN.id);
    assert.ok(fs.existsSync(userVideo), '本地用户视频绝不删除！');

    // 伪造 url 来源但文件在 downloads 目录外 -> 白名单保护也不删
    const urlN2 = vn.createVideoNote(db, { videoPath: userVideo, title: '外链测试', sourceType: 'url', sourceUrl: 'https://example.com/v' });
    vn.updateVideoNote(db, urlN2.id, { taskMeta: { is_temp_download: true } });
    dm.cleanTempFileIfNeeded(urlN2.id);
    assert.ok(fs.existsSync(userVideo), '路径不在 downloads 目录内，安全白名单拒绝删除');

    // 真正的下载缓存文件在 downloads 目录内且开启清理 -> 删除视频但保留文稿
    const tempDl = path.join(dm.downloadsDir, 'temp-download.mp4');
    fs.writeFileSync(tempDl, 'temp');
    const urlN3 = vn.createVideoNote(db, { videoPath: tempDl, title: '临时下载', sourceType: 'url', sourceUrl: 'https://bilibili.com/video/BV1' });
    vn.updateVideoNote(db, urlN3.id, {
      taskMeta: { is_temp_download: true },
      segments: [{ start: 0, end: 5, text: '文稿保留' }], noteMarkdown: '笔记保留',
    });
    dm.cleanTempFileIfNeeded(urlN3.id);
    assert.ok(!fs.existsSync(tempDl), '开启自动清理后临时下载文件被安全删除');
    const keptN = vn.getVideoNote(db, urlN3.id);
    assert.equal(keptN.segments.length, 1);
    assert.equal(keptN.note_markdown, '笔记保留');
  } finally { cleanup(); }
});
