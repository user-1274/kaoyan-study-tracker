'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Database, SCHEMA_VERSION } = require('../src/main/database');
const vn = require('../src/main/services/video-notes-service');
const ai = require('../src/main/services/ai-summary-service');
const backup = require('../src/main/services/backup-service');
const blocksSvc = require('../src/main/services/blocks-service');

const tmpDirs = [];
async function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ky-vn-test-'));
  tmpDirs.push(dir);
  const db = await Database.open({ dataDir: dir });
  return { db, dir };
}

test.after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
  }
});

test('数据库 v1/v2 -> v3 增量迁移：保留原有学习记录与已有视频笔记，新增 v3 表与扩展列', async () => {
  const { db, dir } = await makeDb();
  try {
    const m = blocksSvc.createManualSession(db, { date: '2026-12-30', blockName: '高数', subject: '数学二', actualMinutes: 90 }, Date.now());
    // 先造一篇 v2 时代的老视频笔记
    const oldNote = vn.createVideoNote(db, { videoPath: 'D:/old/lecture.mp4', title: '老版本笔记保留测试', subject: '408', initialStatus: 'transcribed' });
    // 模拟 v2 老库：删掉 v3 新建的三张表，删掉 v3 新增列所在的表重建为 v2 结构代价大，直接用 v1 结构 + v2 表验证双路径
    db.db.run('DROP TABLE note_tasks');
    db.db.run('DROP TABLE note_templates');
    db.db.run('DROP TABLE watched_folders');
    // 用 v2 原始建表 SQL 重建一张带老数据的 video_notes（模拟真实 v2 表结构）
    db.db.run('DROP TABLE video_notes');
    db.db.run(`CREATE TABLE video_notes (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, video_path TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '408',
      chapter TEXT NOT NULL DEFAULT '', block_id TEXT, start_offset INTEGER NOT NULL DEFAULT 0, duration_limit INTEGER,
      duration_seconds REAL, status TEXT NOT NULL DEFAULT 'queued', progress REAL NOT NULL DEFAULT 0, stage_text TEXT NOT NULL DEFAULT '',
      segments TEXT NOT NULL DEFAULT '[]', note_markdown TEXT NOT NULL DEFAULT '', summary_mode TEXT NOT NULL DEFAULT '',
      auto_summary TEXT NOT NULL DEFAULT 'local', model_size TEXT NOT NULL DEFAULT 'base', error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    db.run("INSERT INTO video_notes (id, title, video_path, subject, status, note_markdown, created_at, updated_at) VALUES (?, ?, ?, ?, 'done', ?, ?, ?)", [oldNote.id, oldNote.title, oldNote.video_path, '408', '# 已保留的旧笔记', '2026-12-28T10:00:00', '2026-12-28T10:00:00']);
    db.db.run('PRAGMA user_version = 2');
    db.saveNow();
    db.close();

    const db2 = await Database.open({ dataDir: dir });
    try {
      const uv = Number(Object.values(db2.get('PRAGMA user_version'))[0]);
      assert.equal(uv, 3);
      assert.equal(SCHEMA_VERSION, 3);
      const s = blocksSvc.getSession(db2, m.id, Date.now());
      assert.equal(s.actual_seconds, 90 * 60);
      const kept = vn.getVideoNote(db2, oldNote.id);
      assert.ok(kept, '升级后 v2 老视频笔记仍在');
      assert.equal(kept.note_markdown, '# 已保留的旧笔记');
      assert.deepEqual(kept.tags, [], '新增 tags 列有默认值');
      assert.equal(kept.deleted_at, null);
      for (const t of ['video_notes', 'note_tasks', 'note_templates', 'watched_folders']) {
        assert.ok(db2.get('SELECT name FROM sqlite_master WHERE type = ? AND name = ?', ['table', t]), '表存在: ' + t);
      }
      const colNames = db2.all('PRAGMA table_info(video_notes)').map((r) => r.name);
      for (const c of ['tags', 'folder_name', 'study_session_id', 'word_count', 'is_edited', 'playback_pos', 'draft_markdown', 'deleted_at', 'resume_from_sec', 'source_type', 'source_url']) {
        assert.ok(colNames.includes(c), 'video_notes 含扩展列: ' + c);
      }
    } finally { db2.close(); }
  } finally { try { db.close(); } catch (_) {} }
});

test('视频笔记 CRUD 与 SRT / [mm:ss] / 纯文本字幕解析', async () => {
  const { db } = await makeDb();
  try {
    const n = vn.createVideoNote(db, {
      videoPath: 'D:\\courses\\408-第03讲.mp4', title: '第3讲 二叉树', subject: '408', chapter: '数据结构',
      startTime: '01:05', durationMinutes: 15, modelSize: 'base', autoSummary: 'local',
    });
    assert.equal(n.start_offset, 65);
    assert.equal(n.duration_limit, 900);
    assert.equal(n.status, 'queued');
    assert.ok(Array.isArray(n.segments));

    const srt = `1\n00:00:01,200 --> 00:00:04,500\n大家好今天我们讲二叉树的先序遍历\n\n2\n00:00:05,000 --> 00:00:09,000\n注意先序是先访问根节点\n`;
    const segsSrt = vn.parsePastedTranscript(srt);
    assert.equal(segsSrt.length, 2);
    assert.equal(segsSrt[0].start, 1.2);
    assert.equal(segsSrt[0].end, 4.5);
    assert.equal(segsSrt[1].text, '注意先序是先访问根节点');

    const br = `[02:10] 根左右顺序不能乱\n[03:00] 结合栈来理解非递归`;
    const segsBr = vn.parsePastedTranscript(br);
    assert.equal(segsBr.length, 2);
    assert.equal(segsBr[0].start, 130);

    const plain = vn.parsePastedTranscript('第一段讲解内容\n第二段讲解内容');
    assert.equal(plain.length, 2);

    const upd = vn.updateVideoNote(db, n.id, { noteMarkdown: '# 笔记', summaryMode: 'external', status: 'done' });
    assert.equal(upd.status, 'done');
    assert.equal(upd.summary_mode, 'external');
    assert.equal(upd.note_markdown, '# 笔记');

    vn.deleteVideoNote(db, n.id);
    assert.equal(vn.getVideoNote(db, n.id), null);
  } finally { db.close(); }
});

test('本地离线规则整理：提取高频关键词、重点句与分节时间轴', () => {
  const segments = [
    { start: 0, end: 12, text: '大家好我们开始今天的内容今天讲泰勒公式求极限。' },
    { start: 14, end: 28, text: '注意这是今天最重要的重点，泰勒公式的展开阶数一定要看分母的阶数。' },
    { start: 30, end: 45, text: '如果分母是三阶无穷小，分子展开也必须展到三阶，否则精度不够会算错。' },
    { start: 47, end: 62, text: '很多同学容易犯错的地方就是加减项随意等价无穷小替换，这点千万要注意。' },
    { start: 65, end: 80, text: '洛必达法则在求极限的时候使用条件是零比零或者无穷比无穷型。' },
    { start: 82, end: 98, text: '结论就是先判断未定式类型，再决定用泰勒展开还是洛必达法则。' },
  ];
  const r = vn.buildLocalSummary({ title: '泰勒公式求极限', subject: '数学二', chapter: '极限', segments });
  assert.ok(r.markdown.includes('# 泰勒公式求极限'));
  assert.ok(r.markdown.includes('一句话总结'));
  assert.ok(r.markdown.includes('本节核心知识点'));
  assert.ok(r.markdown.includes('要点提纲'));
  assert.ok(r.markdown.includes('易错点与容易混淆'));
  assert.ok(r.markdown.includes('待复习问题或自测题'));
  assert.ok(r.markdown.includes('考研科目关联标签'));
  assert.ok(r.markdown.includes('按时间顺序的要点提纲'));
  assert.ok(r.keywords.length > 0);
  assert.ok(r.markdown.includes('[00:') || r.markdown.includes('[0'));
  // 关键强调句应被抽取进要点
  assert.ok(r.markdown.includes('泰勒') || r.markdown.includes('展开'));

  const empty = vn.buildLocalSummary({ title: '空', segments: [] });
  assert.ok(empty.markdown.includes('暂无逐字稿'));
});

test('长文分块与外部提示词包、接口 URL 规范化', () => {
  const lines = [];
  for (let i = 0; i < 400; i++) lines.push(`[${Math.floor(i / 60)}:${i % 60}] 这是一段测试讲稿内容，编号 ${i}，讲解数据结构算法复杂度。`);
  const text = lines.join('\n');
  const chunks = vn.chunkTranscriptText(text, 3000);
  assert.ok(chunks.length >= 2);
  chunks.forEach((c) => assert.ok(c.length <= 3000, '分块不能超过上限: ' + c.length));
  assert.equal(chunks.join('\n'), text, '分块拼接不能丢字');

  const pack = vn.buildExternalPromptPack({ title: '算法复杂度', subject: '408', chapter: '绪论', transcriptText: text });
  assert.ok(pack.includes('算法复杂度') && pack.includes('核心知识点精讲'));

  assert.equal(ai.buildChatUrl('https://api.deepseek.com'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(ai.buildChatUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(ai.buildChatUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'), 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(ai.buildChatUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1/chat/completions');
  assert.equal(ai.buildChatUrl('https://example.com/v1/chat/completions'), 'https://example.com/v1/chat/completions');
});

test('API Key 安全：导出 JSON 不含 Key、恢复不覆盖本机 Key、接口报错抹除 Key', async () => {
  const { db } = await makeDb();
  try {
    db.updateSettings({ ai_api_key: 'sk-super-secret-key-abcdef123456', ai_base_url: 'https://api.deepseek.com/v1' });
    vn.createVideoNote(db, { videoPath: 'D:\\test.mp4', title: '测试笔记', subject: '408', startNow: false });

    const exported = JSON.stringify(backup.exportJSONData(db, Date.now()));
    assert.ok(!exported.includes('sk-super-secret-key-abcdef123456'), '导出的 JSON 绝不能包含 API Key！');

    // 本机换了一个新 Key，然后恢复一份旧备份 -> 本机新 Key 不能被覆盖
    db.updateSettings({ ai_api_key: 'sk-local-existing-key-999999' });
    backup.importJSONData(db, JSON.parse(exported), Date.now());
    assert.equal(db.getSetting('ai_api_key'), 'sk-local-existing-key-999999');
    assert.equal(db.all('SELECT * FROM video_notes').length, 1);

    // factoryReset 会清除 video_notes
    backup.factoryReset(db, Date.now());
    assert.equal(db.all('SELECT * FROM video_notes').length, 0);

    // 测试错误信息 Key 脱敏（使用 mock fetch）
    const secret = 'sk-secret-999888777';
    await assert.rejects(
      ai.callChatCompletion({
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: secret,
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: async () => ({
          ok: false, status: 401,
          text: async () => JSON.stringify({ error: { message: 'Auth failed for key ' + secret } }),
        }),
      }),
      (err) => {
        assert.ok(!err.message.includes(secret), '错误信息中不能包含明文 Key');
        assert.ok(err.message.includes('***已隐藏***'));
        return true;
      }
    );
  } finally { db.close(); }
});

test('wheel 解析器：版本约束、abi3 标签兼容与 Python 版本匹配', () => {
  const fw = require('../src/main/fetch-asr-wheels');
  const c1 = fw.parseReq('tokenizers<1,>=0.13');
  assert.equal(c1.name, 'tokenizers');
  assert.equal(c1.ltVersion, '1');
  assert.equal(c1.minVersion, '0.13');
  const c2 = fw.parseReq('hf-xet<2.0.0,>=1.8.0; platform_machine == "x86_64"');
  assert.equal(c2.name, 'hf-xet');
  assert.equal(c2.ltVersion, '2.0.0');
  assert.equal(fw.parseReq('pytest>=7; extra == "dev"'), null, 'extra 依赖应跳过');

  // av 19 的 cp312-abi3 不应匹配 Python 3.11(cp311)，而 av 18 的 cp311-abi3 应匹配
  const py311 = 'cp311';
  assert.equal(fw.pickWheel([{ filename: 'av-19.1.0-cp312-abi3-win_amd64.whl' }], py311), null);
  assert.equal(fw.versionAllowed('1.0.1', c1), false);
  assert.equal(fw.versionAllowed('0.23.3', c1), true);
  // 同一版本的多个 wheel 文件中优先精确 cp311 标签
  assert.ok(fw.pickWheel([
    { filename: 'tokenizers-0.23.3-cp310-abi3-win_amd64.whl' },
    { filename: 'tokenizers-0.23.3-cp311-cp311-win_amd64.whl' },
  ], py311).filename.includes('cp311-cp311'));
});

test('AI 总结端到端协议验证（本地 mock HTTP 服务）：单次总结 + 长文 map-reduce + Authorization 头', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = JSON.parse(body);
      requests.push({ url: req.url, auth: req.headers.authorization, body: json });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const isReduce = json.messages.some((m) => /合并、去重/.test(m.content));
      res.end(JSON.stringify({
        choices: [{ message: { content: isReduce ? '# 最终合并笔记\n结论正确。' : '## 一句话总结\n分段要点。' } }],
      }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  try {
    // 1. 短文字稿 -> 单次调用
    const shortNote = { title: '极限', subject: '数学二', chapter: '', segments: [{ start: 0, end: 10, text: '泰勒展开注意阶数。' }] };
    const out1 = await ai.summarizeWithAI({ settings: { ai_base_url: baseUrl, ai_api_key: 'sk-test-123', ai_model: 'test-model' }, note: shortNote });
    assert.ok(out1.includes('一句话总结'));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/v1/chat/completions');
    assert.equal(requests[0].auth, 'Bearer sk-test-123');
    assert.equal(requests[0].body.model, 'test-model');

    // 2. 超长文字稿 -> map-reduce 多次调用
    requests.length = 0;
    const bigText = '今天讲高等数学的泰勒公式求极限与线性代数矩阵特征值计算。'.repeat(1200); // > 18000 字
    const longNote = { title: '长课', subject: '数学二', chapter: '综合', segments: [{ start: 0, end: 600, text: bigText }] };
    const out2 = await ai.summarizeWithAI({
      settings: { ai_base_url: baseUrl, ai_api_key: 'sk-test-123', ai_model: 'deepseek-chat' },
      note: longNote,
    });
    assert.equal(out2, '# 最终合并笔记\n结论正确。');
    assert.ok(requests.length >= 3, '长文应触发多次 map 与一次 reduce，实际 ' + requests.length);
    assert.ok(!requests[requests.length - 1].body.messages[1].content.includes('第 1/'), '最后一次应为合并请求');
  } finally {
    server.close();
  }
});
