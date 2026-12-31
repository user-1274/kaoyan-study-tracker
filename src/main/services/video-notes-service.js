'use strict';

/**
 * 视频笔记服务（纯 Node，不依赖 Electron，可单元测试）
 * - 管理 video_notes 表记录与逐字稿（segments JSON）
 * - 本地离线抽取式摘要（中文 2-gram 词频 + 强调词信号 + 位置权重，无需联网）
 * - 外部 AI 提示词包构建与长文分块
 */

const { safeParseJSON } = require('../database');
const { nowISO } = require('../time-utils');

const ACTIVE_STATUSES = ['queued', 'extracting', 'transcribing', 'summarizing'];

function uid(prefix = 'vn') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function pad2(n) { return String(Math.max(0, Math.floor(n))).padStart(2, '0'); }

function fmtTimestamp(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(ss)}` : `${pad2(m)}:${pad2(ss)}`;
}

function parseClockToSec(str) {
  const t = String(str || '').trim();
  if (!t) return 0;
  if (/^\d+(\.\d+)?$/.test(t)) return Math.max(0, Math.round(Number(t)));
  if (!/^\d+:\d{1,2}(:\d{1,2})?$/.test(t)) return null;
  const parts = t.split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return parts[0] * 60 + parts[1];
}

function decorate(row) {
  if (!row) return null;
  return {
    ...row,
    start_offset: Number(row.start_offset || 0),
    duration_limit: row.duration_limit === null || row.duration_limit === undefined ? null : Number(row.duration_limit),
    duration_seconds: row.duration_seconds === null || row.duration_seconds === undefined ? null : Number(row.duration_seconds),
    progress: Number(row.progress || 0),
    segments: safeParseJSON(row.segments, []),
    isActive: ACTIVE_STATUSES.includes(row.status),
  };
}

function listVideoNotes(db, filter = {}) {
  let sql = 'SELECT * FROM video_notes WHERE 1 = 1';
  const params = [];
  if (filter.subject && filter.subject !== 'all') {
    sql += ' AND subject = ?';
    params.push(filter.subject);
  }
  if (filter.statusGroup === 'active') {
    sql += " AND status IN ('queued','extracting','transcribing','summarizing')";
  } else if (filter.statusGroup === 'done') {
    sql += " AND status = 'done'";
  } else if (filter.statusGroup === 'error') {
    sql += " AND status IN ('error','cancelled')";
  }
  const kw = String(filter.keyword || '').trim().toLowerCase();
  sql += ' ORDER BY created_at DESC, rowid DESC';
  let rows = db.all(sql, params).map(decorate);
  if (kw) {
    rows = rows.filter((r) =>
      r.title.toLowerCase().includes(kw) ||
      (r.chapter || '').toLowerCase().includes(kw) ||
      (r.note_markdown || '').toLowerCase().includes(kw)
    );
  }
  return rows;
}

function getVideoNote(db, id) {
  const row = db.get('SELECT * FROM video_notes WHERE id = ?', [id]);
  return decorate(row);
}

function createVideoNote(db, input) {
  const videoPath = String(input.videoPath || '').trim();
  const id = input.id || uid('vn');
  const ts = nowISO();
  const startOffset = parseClockToSec(input.startTime || input.startOffset || 0);
  if (startOffset === null) throw new Error('起始时间格式不正确（支持秒数、MM:SS 或 HH:MM:SS）');
  let durLimit = null;
  if (input.durationMinutes !== undefined && input.durationMinutes !== null && input.durationMinutes !== '') {
    const m = Number(input.durationMinutes);
    if (!Number.isFinite(m) || m <= 0) throw new Error('截取时长需为正数分钟');
    durLimit = Math.round(m * 60);
  }
  const title = String(input.title || '').trim() || videoPath.split(/[\\/]/).pop().replace(/\.[^.]+$/, '') || '未命名视频笔记';
  const autoSummary = ['local', 'ai', 'none'].includes(input.autoSummary) ? input.autoSummary : 'local';

  db.run(
    `INSERT INTO video_notes
     (id, title, video_path, subject, chapter, block_id, start_offset, duration_limit, duration_seconds, status, progress, stage_text, segments, note_markdown, summary_mode, auto_summary, model_size, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, '[]', '', '', ?, ?, '', ?, ?)`,
    [
      id,
      title,
      videoPath,
      String(input.subject || '408'),
      String(input.chapter || ''),
      input.blockId || null,
      startOffset,
      durLimit,
      input.initialStatus || 'queued',
      input.initialStageText || '排队等待转写…',
      autoSummary,
      String(input.modelSize || 'base'),
      ts,
      ts,
    ]
  );
  db.saveNow();
  return getVideoNote(db, id);
}

function patchFields(updates) {
  const fields = [];
  const params = [];
  for (const [k, v] of Object.entries(updates)) {
    fields.push(`${k} = ?`);
    params.push(v);
  }
  return { setSql: fields.join(', '), params };
}

function updateVideoNote(db, id, patch) {
  const existing = db.get('SELECT id FROM video_notes WHERE id = ?', [id]);
  if (!existing) throw new Error('视频笔记不存在');

  const map = {};
  if (patch.title !== undefined) map.title = String(patch.title).trim() || '未命名笔记';
  if (patch.subject !== undefined) map.subject = String(patch.subject).trim() || '其他';
  if (patch.chapter !== undefined) map.chapter = String(patch.chapter || '');
  if (patch.block_id !== undefined || patch.blockId !== undefined) map.block_id = patch.block_id ?? patch.blockId ?? null;
  if (patch.note_markdown !== undefined || patch.noteMarkdown !== undefined) {
    map.note_markdown = String(patch.note_markdown ?? patch.noteMarkdown ?? '');
  }
  if (patch.summary_mode !== undefined || patch.summaryMode !== undefined) map.summary_mode = String(patch.summary_mode ?? patch.summaryMode);
  if (patch.auto_summary !== undefined || patch.autoSummary !== undefined) map.auto_summary = String(patch.auto_summary ?? patch.autoSummary);
  if (patch.model_size !== undefined || patch.modelSize !== undefined) map.model_size = String(patch.model_size ?? patch.modelSize);
  if (patch.status !== undefined) map.status = String(patch.status);
  if (patch.progress !== undefined) map.progress = Number(patch.progress);
  if (patch.stage_text !== undefined || patch.stageText !== undefined) map.stage_text = String(patch.stage_text ?? patch.stageText ?? '');
  if (patch.error !== undefined) map.error = String(patch.error || '');
  if (patch.duration_seconds !== undefined || patch.durationSeconds !== undefined) {
    const v = patch.duration_seconds ?? patch.durationSeconds;
    map.duration_seconds = v === null ? null : Number(v);
  }

  // 直接更新 segments（来自逐字稿人工修正）
  if (patch.segments !== undefined) {
    const segs = (Array.isArray(patch.segments) ? patch.segments : []).map((s, i) => ({
      index: i + 1,
      start: Math.max(0, Number(s.start) || 0),
      end: Math.max(0, Number(s.end) || 0),
      text: String(s.text || '').trim(),
    })).filter((s) => s.text);
    map.segments = JSON.stringify(segs);
  }

  map.updated_at = nowISO();
  const { setSql, params } = patchFields(map);
  db.run(`UPDATE video_notes SET ${setSql} WHERE id = ?`, [...params, id]);
  db.saveNow();
  return getVideoNote(db, id);
}

/** 内部高频轻量更新（转写中进度刷新）：不走全字段装饰，立即批量触发落盘由外层控制 */
function updateProgressFast(db, id, patch) {
  const map = {};
  if (patch.status !== undefined) map.status = patch.status;
  if (patch.progress !== undefined) map.progress = Number(patch.progress);
  if (patch.stage_text !== undefined) map.stage_text = String(patch.stage_text);
  if (patch.error !== undefined) map.error = String(patch.error || '');
  if (patch.duration_seconds !== undefined) map.duration_seconds = patch.duration_seconds;
  map.updated_at = nowISO();
  const { setSql, params } = patchFields(map);
  db.run(`UPDATE video_notes SET ${setSql} WHERE id = ?`, [...params, id]);
}

/** segmentsCache 由调用方（AsrManager）先 push 完毕传入；此函数只负责持久化，避免重复 push */
function appendSegmentFast(db, id, segmentsCache) {
  db.run('UPDATE video_notes SET segments = ?, updated_at = ? WHERE id = ?', [JSON.stringify(segmentsCache), nowISO(), id]);
}

function markInterruptedOnStartup(db) {
  // 程序重启后，上次未跑完的任务（进程已死）恢复为可手动继续的状态，不丢失已产出的逐字稿
  const ts = nowISO();
  db.run(
    `UPDATE video_notes SET status = 'cancelled', stage_text = '程序重启，上次任务已中断，可在「笔记信息与操作」点「重新转写此视频」', updated_at = ?
     WHERE status IN ('queued', 'extracting')`,
    [ts]
  );
  db.run(
    `UPDATE video_notes SET status = 'transcribed', progress = 1, stage_text = '上次转写中途退出，已保留已识别的逐字稿，可继续总结或重新转写', updated_at = ?
     WHERE status IN ('transcribing', 'summarizing')`,
    [ts]
  );
  db.saveNow();
}

function deleteVideoNote(db, id) {
  db.run('DELETE FROM video_notes WHERE id = ?', [id]);
  db.saveNow();
}

function segmentsToTimestampedText(segments) {
  return (segments || []).map((s) => `[${fmtTimestamp(s.start)}] ${s.text}`).join('\n');
}

function segmentsToPlainText(segments) {
  return (segments || []).map((s) => s.text).join(' ');
}

/* ================= 本地离线抽取式摘要 ================= */

const STOPWORDS = new Set([
  '我们', '你们', '这个', '那个', '就是', '然后', '什么', '怎么', '一个', '一下', '可以', '因为', '所以', '如果', '但是', '而且',
  '大家', '现在', '这里', '那里', '还是', '不是', '没有', '就是', '以及', '这样', '那样', '时候', '东西', '问题', '老师', '同学',
  'the', 'and', 'that', 'this', 'you', 'for', 'are', 'but', 'with', 'have', 'is', 'it', 'to', 'of', 'in',
]);

const EMPHASIS_WORDS = [
  '注意', '重点', '关键', '考点', '易错', '一定', '必须', '记住', '结论', '公式', '定理', '定义', '本质', '区别', '不要', '千万',
  '核心', '为什么', '原因', '步骤', '思路', '技巧', '考试', '真题', '证明', '充要', '充分', '必要',
];

function extractTerms(text) {
  const clean = String(text || '').replace(/\[[^\]]*\d{1,2}:\d{2}[^\]]*\]/g, ' ');
  // 英文单词 + 中文连续块切 2-gram
  const freq = new Map();
  const tokens = clean.match(/[A-Za-z][A-Za-z0-9_-]{2,}|[一-龥]{2,}/g) || [];
  for (const tok of tokens) {
    if (/^[A-Za-z]/.test(tok)) {
      const w = tok.toLowerCase();
      if (!STOPWORDS.has(w)) freq.set(w, (freq.get(w) || 0) + 2);
    } else {
      // 长度 2~6 的词直接计一次，同时计算 2-gram 提高鲁棒性
      if (tok.length <= 5) {
        if (!STOPWORDS.has(tok)) freq.set(tok, (freq.get(tok) || 0) + 2.2);
      }
      for (let i = 0; i < tok.length - 1; i++) {
        const g = tok.slice(i, i + 2);
        if (!STOPWORDS.has(g)) freq.set(g, (freq.get(g) || 0) + 1);
      }
    }
  }
  return freq;
}

function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[。！？!?；;])|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.replace(/[\s\p{P}]/gu, '').length >= 8);
}

function scoreSentence(sent, globalFreq) {
  const terms = extractTerms(sent);
  let overlap = 0;
  for (const [t, c] of terms.entries()) overlap += (globalFreq.get(t) || 0) * c;
  overlap = overlap / Math.sqrt(sent.length + 4);

  let bonus = 1;
  if (/[0-9＝=+\-*/^]/.test(sent)) bonus += 0.15; // 含公式/数字/符号（数学课常见）
  for (const w of EMPHASIS_WORDS) {
    if (sent.includes(w)) { bonus += 0.28; break; }
  }
  // 过短句或纯语气句降权
  const len = sent.length;
  const lenFactor = len >= 18 && len <= 90 ? 1.2 : (len < 14 ? 0.7 : 1);
  return overlap * bonus * lenFactor;
}

/**
 * 纯本地抽取式笔记：按时间窗口/话题切分 + 高频关键词 + 每节代表句提取 + 全文要点速览
 */
function buildLocalSummary({ title = '视频笔记', subject = '', chapter = '', segments = [] }) {
  const segs = (segments || []).filter((s) => s.text && s.text.trim()).map((s) => ({ ...s, text: polishDomainText(s.text, subject) }));
  const fullText = segmentsToPlainText(segs);
  const charCount = fullText.replace(/\s/g, '').length;
  const globalFreq = extractTerms(fullText);

  // 提取高频关键词
  const keywords = [...globalFreq.entries()]
    .filter(([, c]) => c >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14)
    .map(([k]) => k);

  if (!segs.length) {
    return {
      markdown: `# ${title}\n\n> 暂无逐字稿内容，请先完成视频转写或粘贴讲稿。\n`,
      keywords: [],
    };
  }

  // 按 ~4 分钟窗口或长停顿（>15s）分节
  const chunks = [];
  let cur = null;
  for (const s of segs) {
    const prev = cur ? cur[cur.length - 1] : null;
    const gap = prev ? s.start - prev.end : 0;
    const span = cur ? s.end - cur[0].start : 0;
    if (!cur || gap > 15 || span > 260) {
      cur = [s];
      chunks.push(cur);
    } else {
      cur.push(s);
    }
  }

  // 全文候选句（带出处时间）
  const sentencePool = [];
  segs.forEach((s) => {
    const parts = splitSentences(s.text);
    const list = parts.length ? parts : [s.text.trim()];
    for (const sent of list) {
      sentencePool.push({ text: sent, start: s.start, score: scoreSentence(sent, globalFreq) });
    }
  });
  const topOverall = [...sentencePool]
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .sort((a, b) => a.start - b.start);

  const md = [];
  md.push(`# ${title}`);
  const metaBits = [];
  if (subject) metaBits.push(`**科目**：${subject}`);
  if (chapter) metaBits.push(`**章节/知识点**：${chapter}`);
  metaBits.push(`**整理方式**：本地离线规则整理（未联网）`);
  md.push(metaBits.join(' ｜ '));
  md.push(`> 说明：本摘要由本地算法根据讲课高频词与强调语气自动抽取关键句生成，适合快速回顾框架。如需精炼成体系笔记，可点击「AI 总结」或复制提示词包给外部 AI。\n`);

  md.push('## 一、全文核心要点速览');
  if (topOverall.length) {
    for (const item of topOverall) md.push(`- [${fmtTimestamp(item.start)}] ${item.text}`);
  } else {
    md.push('- （逐字稿较短，可直接查看下方分段内容）');
  }

  if (keywords.length) {
    md.push('\n## 二、高频核心词');
    md.push(keywords.map((k) => `\`${k}\``).join('　'));
  }

  md.push('\n## 三、分段时间轴与要点');
  chunks.forEach((ck, idx) => {
    const from = fmtTimestamp(ck[0].start);
    const to = fmtTimestamp(ck[ck.length - 1].end);
    const cand = ck
      .flatMap((s) => {
        const parts = splitSentences(s.text);
        return (parts.length ? parts : [s.text]).map((t) => ({ text: t, score: scoreSentence(t, globalFreq) }));
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);
    md.push(`\n### ${idx + 1}. ${from} – ${to}`);
    if (cand.length) {
      for (const c of cand) md.push(`- ${c.text}`);
    } else {
      md.push('- ' + ck.map((s) => s.text).join(' '));
    }
  });

  return { markdown: md.join('\n'), keywords };
}

/** 按行贪心分块，不拆断句子行；单条超长行硬切 */
function chunkTranscriptText(text, maxChars = 7000) {
  const limit = Math.max(1000, Number(maxChars) || 7000);
  const lines = String(text || '').split(/\r?\n/);
  const chunks = [];
  let cur = '';
  for (let line of lines) {
    if (line.length > limit) {
      if (cur) { chunks.push(cur); cur = ''; }
      while (line.length > limit) {
        chunks.push(line.slice(0, limit));
        line = line.slice(limit);
      }
      if (line) cur = line;
      continue;
    }
    if (!cur) cur = line;
    else if (cur.length + 1 + line.length <= limit) cur += '\n' + line;
    else { chunks.push(cur); cur = line; }
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : [''];
}

const NOTE_FORMAT_GUIDE = `请严格用 Markdown 输出，包含以下小节（内容必须来自讲稿本身，不要编造讲稿里没有的考点）：
## 一句话总结
（20~50 字概括本节核心内容）
## 核心知识点精讲
（按逻辑分 3~8 个小节，每小节用 ### 三级标题；用清晰条目讲透原理、概念、公式推导直觉或算法步骤，关键时间用 [mm:ss] 标注方便回看原视频）
## 必背公式与结论
（用 Markdown 表格列出：| 名称/公式 | 含义与适用条件 |；数学公式用 $...$ 行内或 $$...$$ 块级 LaTeX；408 代码/结构用代码块）
## 易错点与避坑提醒
（讲稿中提到的易混概念、常见错误、出题陷阱，条列说明）
## 例题/思路拆解
（如讲稿有例题或典型题，写出题目要点与解题步骤；没有则写"本节以概念讲解为主"）
## 自测 5 题
（出 5 道检验本节掌握程度的简答题，并在下方折叠或分割线后给出简要参考答案）`;

function buildAIPrompt({ title, subject, chapter, transcriptText, partIndex, totalParts, mode = 'full' }) {
  const meta = `笔记标题：${title}\n科目：${subject || '考研'}${chapter ? `\n章节/知识点：${chapter}` : ''}`;
  if (mode === 'map') {
    return `${meta}\n\n这是视频课程逐字稿的第 ${partIndex}/${totalParts} 部分。请提炼这一部分里的【核心知识点、公式/结论、易错点、例题思路】，用精炼的 Markdown 要点列出（保留关键时间点 [mm:ss]），不需要客套话，不要写成文章。讲稿如下：\n\n${transcriptText}`;
  }
  if (mode === 'reduce') {
    return `${meta}\n\n下面是按时间顺序对一整节视频各分段提炼出的笔记要点。请将它们合并、去重、重新按知识逻辑（而非机械按时间）组织成一篇高质量考研复习笔记。\n\n${NOTE_FORMAT_GUIDE}\n\n分段要点汇总如下：\n\n${transcriptText}`;
  }
  return `${meta}\n\n你是一位资深考研辅导名师兼笔记整理专家。下面是这一节视频课程的语音转写逐字稿（含 [mm:ss] 时间戳）。请去除口语废话与重复寒暄，整理成一份可以直接拿来背诵和复习的结构化笔记。\n\n${NOTE_FORMAT_GUIDE}\n\n逐字稿全文如下：\n\n${transcriptText}`;
}

function buildExternalPromptPack({ title, subject, chapter, transcriptText }) {
  const chunks = chunkTranscriptText(transcriptText, 12000);
  if (chunks.length === 1) {
    return buildAIPrompt({ title, subject, chapter, transcriptText, mode: 'full' });
  }
  const header = `请帮我整理考研视频笔记。由于逐字稿较长，我会分 ${chunks.length} 条消息依次发给你。请先回复"收到，请继续发送第 2 部分"，等我全部发完并说明"发送完毕"后，再一次性按以下结构输出完整笔记：\n\n${NOTE_FORMAT_GUIDE}\n\n----------\n下面是笔记信息：\n笔记标题：${title}\n科目：${subject || '考研'}${chapter ? `\n章节：${chapter}` : ''}\n\n第 1/${chunks.length} 部分逐字稿：\n${chunks[0]}`;
  return header + '\n\n--- 如果发送后 AI 要求继续，请分次发送剩余部分： ---\n\n' + chunks.slice(1).map((c, i) => `【第 ${i + 2}/${chunks.length} 部分逐字稿】\n${c}`).join('\n\n');
}

/** 解析用户粘贴的字幕文本（支持 SRT 时间轴、[mm:ss] 前缀、纯文本分段） */
function parsePastedTranscript(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [];
  const lines = raw.split('\n');
  const segs = [];
  const tsRegex = /(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?[,.](\d{1,3})?\s*-->\s*(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?[,.](\d{1,3})?/;
  const bracketRegex = /^\[(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?\]\s*(.+)$/;

  const toSec = (a, b, c) => (c !== undefined ? a * 3600 + b * 60 + c : a * 60 + b);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    const mSrt = line.match(tsRegex);
    if (mSrt) {
      const ms0 = mSrt[4] ? Number(mSrt[4].padEnd(3, '0')) : 0;
      const ms1 = mSrt[8] ? Number(mSrt[8].padEnd(3, '0')) : 0;
      const s0 = toSec(Number(mSrt[1]), Number(mSrt[2]), mSrt[3] !== undefined ? Number(mSrt[3]) : undefined) + ms0 / 1000;
      const s1 = toSec(Number(mSrt[5]), Number(mSrt[6]), mSrt[7] !== undefined ? Number(mSrt[7]) : undefined) + ms1 / 1000;
      i++;
      const texts = [];
      while (i < lines.length && lines[i].trim() !== '') {
        if (!/^\d+$/.test(lines[i].trim())) texts.push(lines[i].trim());
        i++;
      }
      if (texts.length) segs.push({ index: segs.length + 1, start: s0, end: Math.max(s0, s1), text: texts.join(' ') });
      i++;
      continue;
    }
    const mBr = line.match(bracketRegex);
    if (mBr) {
      const s0 = mBr[3] !== undefined ? Number(mBr[1]) * 3600 + Number(mBr[2]) * 60 + Number(mBr[3]) : Number(mBr[1]) * 60 + Number(mBr[2]);
      segs.push({ index: segs.length + 1, start: s0, end: s0 + 10, text: mBr[4].trim() });
    } else if (line && !/^\d+$/.test(line)) {
      segs.push({ index: segs.length + 1, start: segs.length * 30, end: (segs.length + 1) * 30, text: line });
    }
    i++;
  }
  return segs;
}

/** 按科目对常见语音识别同音字错误做保守替换（仅用于笔记总结文本，不改动原始逐字稿记录） */
const DOMAIN_HOMOPHONES = {
  '408': [
    ['变例', '遍历'], ['变力', '遍历'], ['先续', '先序'], ['中续', '中序'], ['终续', '中序'], ['后续遍历', '后序遍历'],
    ['根捷点', '根结点'], ['纸征', '指针'], ['非地规', '非递归'], ['地规', '递归'], ['帝归', '递归'],
    ['二插术', '二叉树'], ['二插树', '二叉树'], ['作题', '做题'], ['入站', '入栈'], ['出站', '出栈'],
    ['一错点', '易错点'], ['异错点', '易错点'], ['异错', '易错'], ['一错', '易错'], ['真体', '真题'],
    ['飞空', '非空'], ['以之', '已知'], ['步重', '步骤'], ['子数', '子树'], ['画分', '划分'],
    ['哈西表', '哈希表'], ['时间负杂度', '时间复杂度'],
  ],
  '数学二': [
    ['接数', '阶数'], ['几间', '几阶'], ['三间', '三阶'], ['三接', '三阶'], ['二接', '二阶'], ['一接', '一阶'], ['立方接', '立方阶'],
    ['太乐公式', '泰勒公式'], ['泰乐公式', '泰勒公式'], ['太乐展开', '泰勒展开'], ['弱币打', '洛必达'], ['弱必达', '洛必达'],
    ['城厨因子', '乘除因子'], ['成除', '乘除'], ['含数', '函数'], ['寒术', '函数'], ['韩束', '函数'],
    ['求倒', '求导'], ['级线', '极限'], ['未定实', '未定式'], ['未定时', '未定式'], ['病化简', '并化简'], ['病化检球', '并化简求'],
    ['异错点', '易错点'], ['异错', '易错'], ['这捷克', '这节课'],
  ],
  '英语二': [],
};

function polishDomainText(text, subject) {
  let s = String(text || '');
  const rules = DOMAIN_HOMOPHONES[subject] || [];
  for (const [from, to] of rules) {
    if (from !== to) s = s.split(from).join(to);
  }
  return s;
}

module.exports = {
  polishDomainText,
  parsePastedTranscript,
  ACTIVE_STATUSES,
  fmtTimestamp,
  parseClockToSec,
  listVideoNotes,
  getVideoNote,
  createVideoNote,
  updateVideoNote,
  updateProgressFast,
  appendSegmentFast,
  markInterruptedOnStartup,
  deleteVideoNote,
  segmentsToTimestampedText,
  segmentsToPlainText,
  buildLocalSummary,
  chunkTranscriptText,
  buildAIPrompt,
  buildExternalPromptPack,
};
