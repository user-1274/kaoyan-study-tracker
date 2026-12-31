'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Database } = require('../src/main/database');
const aiSvc = require('../src/main/services/ai-summary-service');
const tplSvc = require('../src/main/services/note-template-service');
const vn = require('../src/main/services/video-notes-service');

/** 启动一个可编程的本地 SSE 服务器 */
function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        handler(req, res, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}/v1` });
    });
  });
}

function writeSse(res, pieces, intervalMs = 0, signal = null) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  let i = 0;
  const sendNext = () => {
    if (res.destroyed || res.writableEnded) return;
    if (i >= pieces.length) {
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: pieces[i] } }] })}\n\n`);
    i++;
    if (intervalMs > 0) setTimeout(sendNext, intervalMs);
    else setImmediate(sendNext);
  };
  sendNext();
}

test('流式生成：本地兼容接口（无 Key 允许）SSE 实时回调与标签自动提取', async () => {
  const { server, url } = await startMockServer((req, res, body) => {
    assert.equal(body.stream, true);
    assert.ok(body.model === 'qwen2.5');
    writeSse(res, ['# 二叉树笔记\n', '## 一、一句话总结\n讲解二叉树遍历。\n## 七、考研科目关联标签\n`408-数据结构-二叉树`\n\n关联标签：408-数据结构-二叉树, 408-遍历', ''], 0);
  });
  try {
    const chunks = [];
    const settings = { local_llm_base_url: url, local_llm_model: 'qwen2.5', local_llm_api_key: '' };
    const note = {
      title: '二叉树测试', subject: '408', chapter: '二叉树',
      segments: [{ start: 0, end: 10, text: '先序遍历是根左右' }],
      note_markdown: '',
    };
    const r = await aiSvc.summarizeStreaming({
      settings, note, mode: 'local_llm', templatePrompt: tplSvc.BUILTIN_TEMPLATES[0].prompt,
      onChunk: (piece, full) => chunks.push({ piece, len: full.length }),
    });
    assert.ok(chunks.length >= 2, '应收到多次流式增量回调');
    assert.ok(r.markdown.includes('一句话总结'));
    assert.deepEqual(r.tags, ['408-数据结构-二叉树', '408-遍历']);
  } finally { server.close(); if (server.closeAllConnections) server.closeAllConnections(); }
});

test('流式生成：用户主动中止时保留已生成的部分内容，不丢失已生成文字', async () => {
  const { server, url } = await startMockServer((_req, res) => {
    // 大量分片慢速发送，客户端收到约 4 个分片后 abort
    writeSse(res, Array.from({ length: 200 }, (_, i) => `段落${i}：这是第${i}条要点内容。\n`), 15);
  });
  try {
    const controller = new AbortController();
    let callbackCount = 0;
    const r = await aiSvc.summarizeStreaming({
      settings: { local_llm_base_url: url, local_llm_model: 'qwen2.5' },
      note: { title: '中止测试', subject: '408', segments: [{ start: 0, end: 5, text: '测试内容' }] },
      mode: 'local_llm',
      signal: controller.signal,
      onChunk: () => {
        callbackCount++;
        if (callbackCount >= 4) controller.abort();
      },
    });
    assert.ok(r.markdown.includes('段落0'), '中止后保留的开头内容必须存在');
    assert.ok(r.markdown.includes('段落2'), '中止前已收到的片段保留');
    assert.ok(r.markdown.length < 2000, '确实在中途停止而非跑完 200 段');
  } finally { server.close(); if (server.closeAllConnections) server.closeAllConnections(); }
});

test('长文 map-reduce checkpoint：中途故障后重试跳过已完成块，绝不重复请求/扣费', async () => {
  let callIndex = 0;
  const receivedPrompts = [];
  const { server, url } = await startMockServer((_req, res, body) => {
    callIndex++;
    const prompt = body.messages[1].content;
    receivedPrompts.push(prompt);
    // 模拟第一次运行的第 3 次 API 调用发生服务端 500 故障
    if (callIndex === 3) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '模拟服务器内部故障' } }));
      return;
    }
    if (prompt.includes('分段要点汇总') || prompt.includes('## 一、一句话总结')) {
      writeSse(res, ['## 一、一句话总结\n合并完成\n关联标签：408-测试, 408-复盘']);
    } else {
      writeSse(res, [`[块摘要-${callIndex}] 关键要点`]);
    }
  });

  try {
    // 构造长文稿：块大小对非 8k 模型为 8500 字，构造 26000 字 -> 4 块
    const segs = [];
    for (let i = 0; i < 2600; i++) {
      segs.push({ start: i * 2, end: i * 2 + 2, text: `第${i}句：极限与导数的重要结论。` });
    }
    const settings = { ai_base_url: url, ai_api_key: 'sk-test-key-123456', ai_model: 'deepseek-chat' };
    const note = { title: '长文测试', subject: '数学二', segments: segs };

    let savedCheckpoints = [];
    let firstError = null;
    try {
      await aiSvc.summarizeStreaming({
        settings, note, mode: 'cloud_ai',
        onCheckpoint: (arr) => { savedCheckpoints = arr; },
      });
    } catch (e) {
      firstError = e;
    }
    assert.ok(firstError, '第一次运行应在第 3 个请求模拟故障失败');
    assert.ok(savedCheckpoints.length >= 2, '前 2 个已完成块已通过 onCheckpoint 保存');
    assert.ok(savedCheckpoints[0].includes('块摘要'), 'checkpoint 有实际内容');
    const firstRunCallCount = callIndex; // 应为 3 次（2 成功 + 1 失败）

    // 第二次重试：传入 savedCheckpoints，模拟服务端恢复正常（全部返回成功）
    let secondPhaseMapCalls = 0;
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const prompt = body.messages[1].content;
        if (prompt.includes('分段要点汇总')) {
          writeSse(res, ['## 一、一句话总结\n恢复后合并成功\n关联标签：数学二-极限']);
        } else {
          secondPhaseMapCalls++;
          writeSse(res, [`[重试补上的块摘要]`]);
        }
      });
    });

    const r2 = await aiSvc.summarizeStreaming({
      settings, note, mode: 'cloud_ai',
      resumeCheckpoints: savedCheckpoints,
    });
    // 总块数为 4（26000/8500 -> 4 块），已完成 2 块，第二次只应补跑 2 个未完成的 map 块，绝不重跑前 2 块
    const totalChunks = vn.chunkTranscriptText(segs.map(s => `[${Math.floor(s.start/60)}:${String(Math.floor(s.start%60)).padStart(2,"0")}] ${s.text}`).join("\n"), 8500).length;
    assert.equal(secondPhaseMapCalls, Math.max(0, totalChunks - savedCheckpoints.filter(Boolean).length), `重试只补跑了未完成的 ${totalChunks - 2} 个 map 块（实际请求 ${secondPhaseMapCalls} 个，总块数 ${totalChunks}）`);
    assert.ok(r2.markdown.includes('恢复后合并成功'));
    assert.ok(firstRunCallCount >= 3);
  } finally { server.close(); if (server.closeAllConnections) server.closeAllConnections(); }
});

test('单章节重生成：局部替换指定章节，其它章节保持不变，且只发送相关区间文稿', async () => {
  let lastPrompt = '';
  const { server, url } = await startMockServer((_req, res, body) => {
    lastPrompt = body.messages[1].content;
    writeSse(res, ['## 五、易错点与容易混淆的概念\n- 新版易错点：等价无穷小仅限乘除因子 [02:00]']);
  });
  try {
    const origMd = '# 标题\n\n## 二、本节核心知识点\n- 核心知识点A保持不变\n\n## 五、易错点与容易混淆的概念\n- 旧易错点 [02:00]\n\n## 七、考研科目关联标签\n关联标签：数学二-极限';
    const segs = [
      { start: 120, end: 135, text: '注意等价无穷小只能在乘除用' },
      { start: 140, end: 150, text: '加减要用泰勒展开' },
      { start: 500, end: 520, text: '这是五十分钟之后的其它无关内容' },
    ];
    const note = { title: '数学', subject: '数学二', segments: segs, note_markdown: origMd, tags: [] };
    const oldSection = vn.splitMarkdownSections(origMd).sections.find((s) => s.heading.includes('五、'));

    const r = await aiSvc.summarizeStreaming({
      settings: { local_llm_base_url: url, local_llm_model: 'qwen2.5' },
      note, mode: 'local_llm', sectionMarkdownTarget: oldSection.text,
    });
    assert.ok(r.markdown.includes('核心知识点A保持不变'), '其它章节完全未动');
    assert.ok(r.markdown.includes('新版易错点：等价无穷小仅限乘除'), '目标章节已替换为新内容');
    assert.ok(!r.markdown.includes('旧易错点'), '旧章节内容已被替换');
    assert.ok(lastPrompt.includes('等价无穷小只能在乘除用'), '请求中带了该章节相关的文稿');
    assert.ok(!lastPrompt.includes('五十分钟之后的其它无关内容'), '不应把全文无关片段发给模型浪费 token');
  } finally { server.close(); if (server.closeAllConnections) server.closeAllConnections(); }
});

test('笔记模板 CRUD：内置种子、设默认唯一、占位符替换与缺占位符自动附文稿', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoyan-tpl-test-'));
  const db = await Database.open({ dataDir: dir });
  try {
    const list = tplSvc.listTemplates(db);
    assert.ok(list.length >= 4);
    assert.equal(list[0].is_default, 1);

    const custom = tplSvc.saveTemplate(db, { name: '我的无占位符模板', prompt: '请总结标题为{{title}}的课程', subject: '数学二', isDefault: true });
    assert.equal(custom.is_default, 1);
    const list2 = tplSvc.listTemplates(db);
    assert.equal(list2.filter((t) => t.is_default === 1).length, 1, '默认模板全局唯一');

    const rendered = tplSvc.renderPromptTemplate(custom.prompt, { title: '泰勒公式', transcriptText: '逐字稿正文内容' });
    assert.ok(rendered.includes('泰勒公式'));
    assert.ok(rendered.includes('逐字稿正文内容'), '用户模板没写 {{transcript}} 时自动追加逐字稿');

    tplSvc.deleteTemplate(db, custom.id);
    const list3 = tplSvc.listTemplates(db);
    assert.ok(list3.some((t) => t.is_default === 1), '删除默认模板后自动补一个新默认');
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
