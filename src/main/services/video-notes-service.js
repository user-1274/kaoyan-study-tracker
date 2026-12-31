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

function countWords(markdown) {
  return String(markdown || '').replace(/\s+/g, '').length;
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
    tags: Array.isArray(row.tags) ? row.tags : safeParseJSON(row.tags, []),
    task_meta_obj: safeParseJSON(row.task_meta, {}),
    is_edited: Number(row.is_edited || 0),
    word_count: Number(row.word_count || 0),
    playback_pos: Number(row.playback_pos || 0),
    resume_from_sec: Number(row.resume_from_sec || 0),
    isActive: ACTIVE_STATUSES.includes(row.status),
  };
}

function listVideoNotes(db, filter = {}) {
  const inTrash = filter.trash === true;
  let sql = `SELECT * FROM video_notes WHERE ${inTrash ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL'}`;
  const params = [];
  if (filter.subject && filter.subject !== 'all') {
    sql += ' AND subject = ?';
    params.push(filter.subject);
  }
  if (filter.folder) {
    sql += ' AND folder_name = ?';
    params.push(filter.folder);
  }
  if (filter.dateFrom) {
    sql += ' AND substr(created_at, 1, 10) >= ?';
    params.push(filter.dateFrom);
  }
  if (filter.dateTo) {
    sql += ' AND substr(created_at, 1, 10) <= ?';
    params.push(filter.dateTo);
  }
  if (filter.statusGroup === 'active') {
    sql += " AND status IN ('queued','extracting','transcribing','summarizing')";
  } else if (filter.statusGroup === 'done') {
    sql += " AND status = 'done'";
  } else if (filter.statusGroup === 'error') {
    sql += " AND status IN ('error','cancelled')";
  }
  sql += ' ORDER BY updated_at DESC, created_at DESC, rowid DESC';
  let rows = db.all(sql, params).map(decorate);
  const kw = String(filter.keyword || '').trim().toLowerCase();
  if (kw) {
    rows = rows.filter((r) =>
      String(r.title || '').toLowerCase().includes(kw) ||
      String(r.chapter || '').toLowerCase().includes(kw) ||
      String(r.video_path || '').toLowerCase().includes(kw) ||
      String(r.source_url || '').toLowerCase().includes(kw) ||
      JSON.stringify(r.tags || []).toLowerCase().includes(kw) ||
      String(r.note_markdown || '').toLowerCase().includes(kw)
    );
  }
  if (filter.tag) {
    rows = rows.filter((r) => (r.tags || []).includes(filter.tag));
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
  // 写入扩展字段（v3 新增列）
  const extra = {};
  if (input.sourceType || input.source_type) extra.source_type = String(input.sourceType || input.source_type);
  if (input.sourceUrl || input.source_url) extra.source_url = String(input.sourceUrl || input.source_url);
  if (input.fileSize || input.file_size) extra.file_size = Number(input.fileSize || input.file_size);
  if (input.tags !== undefined) extra.tags = JSON.stringify(Array.isArray(input.tags) ? input.tags : String(input.tags).split(/[,，]/).map((s) => s.trim()).filter(Boolean));
  if (input.folderName || input.folder_name) extra.folder_name = String(input.folderName || input.folder_name);
  if (input.studySessionId || input.study_session_id) extra.study_session_id = String(input.studySessionId || input.study_session_id);
  if (input.language) extra.language = String(input.language);
  if (input.thumbnailPath || input.thumbnail_path) extra.thumbnail_path = String(input.thumbnailPath || input.thumbnail_path);
  if (input.durationSeconds || input.duration_seconds) extra.duration_seconds = Number(input.durationSeconds || input.duration_seconds);
  if (Object.keys(extra).length) {
    const { setSql, params } = patchFields(extra);
    db.run(`UPDATE video_notes SET ${setSql} WHERE id = ?`, [...params, id]);
  }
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
  if (patch.video_path !== undefined || patch.videoPath !== undefined) map.video_path = String(patch.video_path ?? patch.videoPath ?? '');
  if (patch.subject !== undefined) map.subject = String(patch.subject).trim() || '其他';
  if (patch.chapter !== undefined) map.chapter = String(patch.chapter || '');
  if (patch.block_id !== undefined || patch.blockId !== undefined) map.block_id = patch.block_id ?? patch.blockId ?? null;
  if (patch.note_markdown !== undefined || patch.noteMarkdown !== undefined) {
    map.note_markdown = String(patch.note_markdown ?? patch.noteMarkdown ?? '');
    map.draft_markdown = map.note_markdown;
    map.word_count = countWords(map.note_markdown);
    if (patch.isEdited !== false && patch.is_edited !== false && patch.fromStream !== true) map.is_edited = 1;
  }
  if (patch.isEdited !== undefined || patch.is_edited !== undefined) {
    map.is_edited = (patch.isEdited ?? patch.is_edited) ? 1 : 0;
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

  // v3 扩展字段映射（camelCase 与 snake_case 均兼容）
  const pick = (camel, snake) => (patch[camel] !== undefined ? patch[camel] : patch[snake]);
  const srcType = pick('sourceType', 'source_type');
  if (srcType !== undefined) map.source_type = String(srcType || 'local');
  const srcUrl = pick('sourceUrl', 'source_url');
  if (srcUrl !== undefined) map.source_url = String(srcUrl || '');
  const fSize = pick('fileSize', 'file_size');
  if (fSize !== undefined) map.file_size = Number(fSize || 0);
  const thumb = pick('thumbnailPath', 'thumbnail_path');
  if (thumb !== undefined) map.thumbnail_path = String(thumb || '');
  const prev = pick('previewPath', 'preview_path');
  if (prev !== undefined) map.preview_path = String(prev || '');
  const lang = patch.language;
  if (lang !== undefined) map.language = String(lang || 'zh');
  const srtP = pick('srtPath', 'srt_path');
  if (srtP !== undefined) map.srt_path = String(srtP || '');
  if (patch.tags !== undefined) {
    const arr = Array.isArray(patch.tags) ? patch.tags : String(patch.tags || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    map.tags = JSON.stringify([...new Set(arr.map((s) => String(s).trim()).filter(Boolean))]);
  }
  const fld = pick('folderName', 'folder_name');
  if (fld !== undefined) map.folder_name = String(fld || '');
  if (patch.studySessionId !== undefined || patch.study_session_id !== undefined) map.study_session_id = patch.studySessionId ?? patch.study_session_id ?? null;
  if (patch.templateId !== undefined || patch.template_id !== undefined) map.template_id = String(patch.templateId ?? patch.template_id ?? '');
  const pbPos = pick('playbackPos', 'playback_pos');
  if (pbPos !== undefined) map.playback_pos = Math.max(0, Number(pbPos) || 0);
  const draft = pick('draftMarkdown', 'draft_markdown');
  if (draft !== undefined) map.draft_markdown = String(draft || '');
  if (patch.resumeFromSec !== undefined || patch.resume_from_sec !== undefined) map.resume_from_sec = Math.max(0, Number(patch.resumeFromSec ?? patch.resume_from_sec) || 0);
  const devUsed = pick('deviceUsed', 'device_used');
  if (devUsed !== undefined) map.device_used = String(devUsed || '');
  if (patch.deletedAt !== undefined || patch.deleted_at !== undefined) map.deleted_at = patch.deletedAt ?? patch.deleted_at ?? null;
  if (patch.taskMeta !== undefined || patch.task_meta !== undefined) {
    const tm = patch.taskMeta ?? patch.task_meta;
    map.task_meta = typeof tm === 'string' ? tm : JSON.stringify(tm || {});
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
  // 程序重启后，上次未跑完的任务（子进程已死）恢复为可手动断点继续的状态，不丢失已产出的逐字稿
  const ts = nowISO();
  db.run(
    `UPDATE video_notes SET status = 'paused', stage_text = '程序重启，上次排队/下载任务已中断，可点「继续」重新加入队列', updated_at = ?
     WHERE status IN ('queued', 'extracting', 'downloading')`,
    [ts]
  );
  // 对转写中断的会话按已落盘 segments 最大 end 记录断点秒数，方便一键断点续转
  const partialRows = db.all("SELECT id, segments FROM video_notes WHERE status = 'transcribing'");
  for (const r of partialRows) {
    const segs = safeParseJSON(r.segments, []);
    const maxEnd = segs.reduce((m, s) => Math.max(m, Number(s.end) || 0), 0);
    db.run(
      "UPDATE video_notes SET status = 'paused', resume_from_sec = ?, stage_text = ?, updated_at = ? WHERE id = ?",
      [maxEnd, segs.length > 0 ? `上次转写中途退出，已保留前 ${maxEnd.toFixed(0)} 秒共 ${segs.length} 段文稿，点击「继续转写」从断点接着识别` : '上次转写中途退出（尚无完整片段），可点「重新转写」', ts, r.id]
    );
  }
  db.run(
    `UPDATE video_notes SET status = 'transcribed', progress = 1, stage_text = '上次生成笔记中途退出，逐字稿已完整保留，可重新生成笔记（不会丢失文稿）', updated_at = ?
     WHERE status = 'summarizing'`,
    [ts]
  );
  // 同步清理 note_tasks 中的假运行状态
  try {
    db.run("UPDATE note_tasks SET status = 'paused', updated_at = ? WHERE status IN ('queued','pending','downloading','extracting','transcribing','summarizing')", [ts]);
  } catch (_) {}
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
 * 纯本地抽取式笔记（7 节考研默认模板离线版）：严格输出提示词要求的 7 个标准小节
 * 离线抽取式原理：2-gram 词频 + 强调语气词权重 + 时间分节；不联网、不编造讲稿外内容
 */
function buildLocalSummary({ title = '视频笔记', subject = '', chapter = '', segments = [] }) {
  const segs = (segments || []).filter((s) => s.text && s.text.trim()).map((s) => ({ ...s, text: polishDomainText(s.text, subject) }));
  const fullText = segmentsToPlainText(segs);
  const globalFreq = extractTerms(fullText);

  const keywords = [...globalFreq.entries()]
    .filter(([, c]) => c >= 2.2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14)
    .map(([k]) => k);

  const tags = suggestLocalTags({ subject, chapter, keywords, fullText });

  if (!segs.length) {
    return {
      markdown: `# ${title}\n\n> 暂无逐字稿内容，请先完成视频转写或粘贴讲稿。\n\n## 七、考研科目关联标签\n${tags.map((t) => '`' + t + '`').join(' ')}\n关联标签：${tags.join(', ')}`,
      keywords: [],
      tags,
    };
  }

  // 候选句池（带出处时间与分数）
  const sentencePool = [];
  segs.forEach((s) => {
    const parts = splitSentences(s.text);
    const list = parts.length ? parts : [s.text.trim()];
    for (const sent of list) {
      sentencePool.push({ text: sent, start: s.start, end: s.end, score: scoreSentence(sent, globalFreq) });
    }
  });
  const byScore = (arr) => [...arr].sort((a, b) => b.score - a.score);
  const byTime = (arr) => [...arr].sort((a, b) => a.start - b.start);
  // 去重选取 N 条（内容高度相似的只留一条）
  const pickDistinct = (cands, limit) => {
    const picked = [];
    for (const c of cands) {
      if (picked.some((p) => p.text === c.text || (c.text.includes(p.text.slice(0, 10)) && p.text.length < 25) || (p.text.includes(c.text.slice(0, 10)) && c.text.length < 25))) continue;
      picked.push(c);
      if (picked.length >= limit) break;
    }
    return picked;
  };

  const topOverall = byTime(pickDistinct(byScore(sentencePool), 10));

  // 时间分段提纲（按 ~3 分钟或长停顿 >15s 分节）
  const chunks = [];
  let cur = null;
  for (const s of segs) {
    const prev = cur ? cur[cur.length - 1] : null;
    const gap = prev ? s.start - prev.end : 0;
    const span = cur ? s.end - cur[0].start : 0;
    if (!cur || gap > 15 || span > 200) { cur = [s]; chunks.push(cur); }
    else cur.push(s);
  }

  // 例题/公式/代码信号句
  const codeFormulaPool = sentencePool.filter((c) => /[＝=×÷±∫∑√π]|\d+\s*[+\-*/^]\s*\d+|公式|定理|例\s*\d*|例题|算法|复杂度|O\s*\(|代码|int\s+|for\s*\(|函数f|行列式|矩阵/.test(c.text));
  const formulaItems = pickDistinct(byScore(codeFormulaPool), 6);

  // 易错点信号句
  const trapPool = sentencePool.filter((c) => /易错|陷阱|混淆|注意|千万不要|不要|常错|误区|不能|不能.*就|只.*不能|前提|条件.*才/.test(c.text));
  const trapItems = pickDistinct(byScore(trapPool), 6);

  const md = [];
  md.push(`# ${title}`);
  const metaBits = [];
  if (subject) metaBits.push(`**科目**：${subject}`);
  if (chapter) metaBits.push(`**章节/知识点**：${chapter}`);
  metaBits.push(`**整理方式**：本地离线规则整理（未联网）`);
  md.push(metaBits.join(' ｜ '));

  md.push('\n## 一、一句话总结');
  const firstSummary = topOverall[0] ? topOverall[0].text.replace(/^[，。、\s]+/, '') : (fullText.slice(0, 60) + '…');
  md.push(`本节围绕${chapter || keywords.slice(0, 2).join('、') || '核心主题'}展开讲解：${firstSummary.slice(0, 90)}${firstSummary.length > 90 ? '…' : ''}（[${topOverall[0] ? fmtTimestamp(topOverall[0].start) : '00:00'}]）`);

  md.push('\n## 二、本节核心知识点');
  for (const item of pickDistinct(byScore(sentencePool), 8)) {
    md.push(`- [${fmtTimestamp(item.start)}] ${item.text}`);
  }
  if (keywords.length) {
    md.push(`\n**高频关键术语**：${keywords.slice(0, 10).map((k) => '`' + k + '`').join(' ')}`);
  }

  md.push('\n## 三、按时间顺序的要点提纲');
  chunks.forEach((ck) => {
    const from = fmtTimestamp(ck[0].start);
    const to = fmtTimestamp(ck[ck.length - 1].end);
    const cand = pickDistinct(byScore(ck.map((s) => ({ text: s.text, start: s.start, score: scoreSentence(s.text, globalFreq) }))), 3);
    md.push(`- **${from} – ${to}**（[${fmtTimestamp(ck[0].start)}]）`);
    for (const c of cand) md.push(`  - ${c.text}`);
  });

  md.push('\n## 四、例题 / 算法 / 公式 / 代码片段');
  if (formulaItems.length) {
    for (const it of formulaItems) md.push(`- [${fmtTimestamp(it.start)}] ${it.text}`);
  } else {
    md.push('- 本节以概念讲解为主，逐字稿中未检测到明确的例题步骤或公式片段（复杂公式符号建议核对视频画面）。');
  }

  md.push('\n## 五、易错点与容易混淆的概念');
  if (trapItems.length) {
    for (const it of trapItems) md.push(`- [${fmtTimestamp(it.start)}] ${it.text}`);
  } else {
    md.push('- 讲稿中未明确出现「易错/陷阱」提示语；复习时请重点核对上方核心知识点中的适用条件。');
  }

  md.push('\n## 六、待复习问题或自测题');
  const qWords = keywords.filter((w) => w.length >= 2).slice(0, 5);
  const fallbackQ = ['本节的核心定义与适用条件是什么？', '笔记中标注的关键结论在什么前提下成立？', '老师强调的易错点具体错在哪里？'];
  const questions = qWords.length
    ? qWords.map((w) => `请解释「${w}」的核心含义，并说明它在解题中的应用条件或易错点。`)
    : fallbackQ;
  questions.slice(0, 5).forEach((q, i) => md.push(`${i + 1}. ${q}`));

  md.push('\n## 七、考研科目关联标签');
  md.push(tags.map((t) => '`' + t + '`').join(' ') + '\n');
  md.push(`关联标签：${tags.join(', ')}`);

  return { markdown: md.join('\n'), keywords, tags };
}

/** 根据科目与高频词生成考研三级关联标签，如 408-数据结构-二叉树、数学二-高等数学-极限 */
function suggestLocalTags({ subject = '', chapter = '', keywords = [], fullText = '' } = {}) {
  const sub = subject || '考研';
  const domainMap = {
    '408': '专业课',
    '数学二': '高等数学',
    '英语二': '英语',
    '期末复习': '期末',
  };
  const subDomains = [
    ['二叉树', '数据结构'], ['链表', '数据结构'], ['栈', '数据结构'], ['队列', '数据结构'], ['图', '数据结构'], ['排序', '数据结构'], ['哈希', '数据结构'], ['查找', '数据结构'],
    ['进程', '操作系统'], ['线程', '操作系统'], ['死锁', '操作系统'], ['内存', '操作系统'], ['文件系统', '操作系统'],
    ['Cache', '计组'], ['指令', '计组'], ['存储器', '计组'], ['TCP', '计网'], ['IP', '计网'], ['网络', '计网'],
    ['极限', '高等数学'], ['无穷小', '高等数学'], ['洛必达', '高等数学'], ['导数', '高等数学'], ['泰勒', '高等数学'], ['积分', '高等数学'], ['微分', '高等数学'],
    ['行列式', '线性代数'], ['矩阵', '线性代数'], ['特征值', '线性代数'], ['向量', '线性代数'], ['二次型', '线性代数'],
    ['长难句', '语法'], ['词汇', '词汇'], ['词根', '词汇'], ['阅读', '阅读'],
  ];
  const domainHits = [];
  for (const [kw, dom] of subDomains) {
    if (fullText.includes(kw) && !domainHits.includes(dom)) domainHits.push(dom);
  }
  const mainDomain = domainHits[0] || domainMap[sub] || '综合';
  const tags = [];
  if (chapter) tags.push(`${sub}-${mainDomain}-${chapter.replace(/\s+/g, '').slice(0, 10)}`);
  for (const k of keywords) {
    if (k.length < 2 || /[的了是在我你他]/.test(k)) continue;
    const t = `${sub}-${mainDomain}-${k}`.slice(0, 30);
    if (!tags.includes(t)) tags.push(t);
    if (tags.length >= 4) break;
  }
  if (!tags.length) tags.push(`${sub}-${mainDomain}-复习`);
  return tags.slice(0, 4);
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

/* ================= v3 新增：软删除、导出（SRT/VTT/TXT/HTML/MD）、章节工具、考研集成 ================= */

function softDeleteVideoNote(db, id) {
  const ts = nowISO();
  db.run("UPDATE video_notes SET deleted_at = ?, updated_at = ? WHERE id = ?", [ts, ts, id]);
  db.saveNow();
}

function restoreVideoNote(db, id) {
  const ts = nowISO();
  db.run('UPDATE video_notes SET deleted_at = NULL, updated_at = ? WHERE id = ?', [ts, id]);
  db.saveNow();
}

function deleteTasksForNote(db, noteId) {
  try { db.run('DELETE FROM note_tasks WHERE video_note_id = ?', [noteId]); } catch (_) {}
}

function purgeVideoNote(db, id) {
  deleteTasksForNote(db, id);
  db.run('DELETE FROM video_notes WHERE id = ?', [id]);
  db.saveNow();
}

function emptyRecycleBin(db) {
  const rows = db.all('SELECT id FROM video_notes WHERE deleted_at IS NOT NULL');
  for (const r of rows) deleteTasksForNote(db, r.id);
  db.run('DELETE FROM video_notes WHERE deleted_at IS NOT NULL');
  db.saveNow();
  return rows.length;
}

function srtTimestamp(sec) {
  const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const ms = msTotal % 1000;
  const s = Math.floor(msTotal / 1000) % 60;
  const m = Math.floor(msTotal / 60000) % 60;
  const h = Math.floor(msTotal / 3600000);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${String(ms).padStart(3, '0')}`;
}

function vttTimestamp(sec) {
  return srtTimestamp(sec).replace(',', '.');
}

function buildSrt(segments) {
  return (segments || []).map((s, i) =>
    `${i + 1}\n${srtTimestamp(s.start)} --> ${srtTimestamp(Math.max(s.start + 0.1, s.end))}\n${String(s.text || '').trim()}\n`
  ).join('\n');
}

function buildVtt(segments) {
  const body = (segments || []).map((s) =>
    `${vttTimestamp(s.start)} --> ${vttTimestamp(Math.max(s.start + 0.1, s.end))}\n${String(s.text || '').trim()}\n`
  ).join('\n');
  return `WEBVTT\n\n${body}`;
}

function buildTimestampedTxt(segments) {
  return (segments || []).map((s) => {
    const a = srtTimestamp(s.start).slice(0, 8);
    const b = srtTimestamp(s.end).slice(0, 8);
    return `[${a} -> ${b}] ${String(s.text || '').trim()}`;
  }).join('\n');
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function inlineMd(s) {
  let out = s;
  out = out.replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`);
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  return out;
}

/** 纯 Node Markdown -> 排版良好的 HTML 子片段（先全量转义防注入，供导出 HTML / PDF 使用） */
function renderMarkdownToHtmlFragment(md) {
  const src = escapeHtml(md || '');
  const lines = src.split(/\r?\n/);
  const html = [];
  let inCode = false;
  let codeBuf = [];
  let listType = null;
  let inTable = false;

  const closeList = () => { if (listType) { html.push(`</${listType}>`); listType = null; } };
  const closeTable = () => { if (inTable) { html.push('</tbody></table>'); inTable = false; } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      if (inCode) {
        html.push(`<pre><code>${codeBuf.join('\n')}</code></pre>`);
        codeBuf = [];
        inCode = false;
      } else {
        closeList(); closeTable();
        inCode = true;
      }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }

    const t = line.trim();
    if (!t) { closeList(); closeTable(); continue; }

    // 表格行
    if (/^\|(.+)\|$/.test(t)) {
      const cells = t.slice(1, -1).split('|').map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue; // 分隔行跳过
      if (!inTable) {
        closeList();
        // 判断下一行是不是分隔行，是则当前行作为表头
        const nextLine = (lines[i + 1] || '').trim();
        const isHeader = /^\|(.+)\|$/.test(nextLine) && nextLine.slice(1, -1).split('|').every((c) => /^:?-{2,}:?$/.test(c.trim()));
        if (isHeader) {
          html.push('<table><thead><tr>' + cells.map((c) => `<th>${inlineMd(c)}</th>`).join('') + '</tr></thead><tbody>');
          inTable = 'with-thead';
          i++; // 跳过分隔行
          continue;
        } else {
          html.push('<table><tbody>');
          inTable = true;
        }
      }
      html.push('<tr>' + cells.map((c) => `<td>${inlineMd(c)}</td>`).join('') + '</tr>');
      continue;
    } else {
      closeTable();
    }

    const h = t.match(/^(#{1,4})\s+(.+)$/);
    if (h) {
      closeList();
      const lv = h[1].length;
      html.push(`<h${lv}>${inlineMd(h[2])}</h${lv}>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(t)) { closeList(); html.push('<hr/>'); continue; }
    if (t.startsWith('&gt;')) {
      closeList();
      html.push(`<blockquote>${inlineMd(t.replace(/^&gt;\s*/, ''))}</blockquote>`);
      continue;
    }
    const ul = t.match(/^[-*]\s+(.+)$/);
    if (ul) {
      closeTable();
      if (listType !== 'ul') { closeList(); html.push('<ul>'); listType = 'ul'; }
      html.push(`<li>${inlineMd(ul[1])}</li>`);
      continue;
    }
    const ol = t.match(/^\d+[.)]\s+(.+)$/);
    if (ol) {
      closeTable();
      if (listType !== 'ol') { closeList(); html.push('<ol>'); listType = 'ol'; }
      html.push(`<li>${inlineMd(ol[1])}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${inlineMd(t)}</p>`);
  }
  if (inCode) html.push(`<pre><code>${codeBuf.join('\n')}</code></pre>`);
  closeList();
  closeTable();
  return html.join('\n');
}

function buildNoteExportHtml(note, { includeTranscript = false, autoPrint = false } = {}) {
  const segsText = segmentsToTimestampedText(note.segments || []);
  const transcriptAppend = includeTranscript
    ? `<h2>附录：带时间戳完整文稿</h2><pre style="white-space:pre-wrap;line-height:1.65">${escapeHtml(segsText || '（无文稿）')}</pre>`
    : '';
  const bodyHtml = renderMarkdownToHtmlFragment(note.note_markdown || note.draft_markdown || '');
  const tagsStr = (note.tags || []).map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join(' ');
  const srcName = note.source_url ? escapeHtml(note.source_url) : escapeHtml(note.video_path || '');
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<title>${escapeHtml(note.title)}</title>
<style>
  body { font-family: "Microsoft YaHei", "PingFang SC", sans-serif; color: #1f2937; max-width: 860px; margin: 28px auto; padding: 0 26px; line-height: 1.75; font-size: 14px; }
  h1 { font-size: 24px; border-bottom: 2px solid #4f46e5; padding-bottom: 10px; }
  h2 { font-size: 19px; color: #4338ca; margin-top: 24px; border-left: 4px solid #4f46e5; padding-left: 10px; page-break-after: avoid; }
  h3 { font-size: 16px; margin-top: 16px; page-break-after: avoid; }
  table { width: 100%; border-collapse: collapse; margin: 12px 0; }
  th, td { border: 1px solid #cbd5e1; padding: 6px 10px; text-align: left; vertical-align: top; }
  th { background: #f1f5f9; }
  code { font-family: Consolas, monospace; background: #f1f5f9; padding: 1px 4px; border-radius: 3px; }
  pre { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px; overflow-x: auto; }
  pre code { background: transparent; padding: 0; }
  blockquote { border-left: 4px solid #f59e0b; background: #fffbeb; margin: 10px 0; padding: 8px 12px; color: #4b5563; }
  .meta { color: #6b7280; font-size: 12.5px; margin-bottom: 16px; }
  .tag { display: inline-block; background: #eef2ff; color: #4338ca; border-radius: 4px; padding: 1px 7px; margin-right: 5px; font-size: 12px; }
  @media print { body { margin: 0; } .no-print { display: none; } }
</style></head>
<body>
  ${autoPrint ? '<div class="no-print" style="background:#eef2ff;padding:8px 12px;border-radius:6px;margin-bottom:12px">提示：在浏览器按 Ctrl+P 可另存为 PDF，或在软件内直接点击「导出 PDF」。</div>' : ''}
  <h1>${escapeHtml(note.title)}</h1>
  <div class="meta">来源：${srcName || '手动粘贴文本'}<br/>科目：${escapeHtml(note.subject || '')} ${note.chapter ? ' ｜ 章节：' + escapeHtml(note.chapter) : ''} ｜ 字数：${note.word_count || countWords(note.note_markdown)} ｜ 导出时间：${nowISO().replace('T', ' ').slice(0, 19)}<br/>${tagsStr}</div>
  <hr/>
  ${bodyHtml || '<p><i>（暂无笔记正文）</i></p>'}
  ${transcriptAppend}
  ${autoPrint ? '<script>window.onload = function(){ setTimeout(function(){ window.print(); }, 300); };</script>' : ''}
</body></html>`;
}

function buildTimestampedNoteMarkdown(note, { withFullTranscript = true } = {}) {
  const body = note.note_markdown || note.draft_markdown || '';
  const extra = withFullTranscript ? `\n\n---\n\n## 附：完整带时间戳逐字稿\n\n\`\`\`text\n${segmentsToTimestampedText(note.segments || []) || '（无文稿）'}\n\`\`\`\n` : '';
  return `${body}${extra}`;
}

/** 按二级标题（## ）切分 Markdown（若没有二级标题则按三级 ### 切分） */
function splitMarkdownSections(markdown) {
  const lines = String(markdown || '').split('\n');
  let levelPrefix = '## ';
  if (!lines.some((l) => l.startsWith('## ')) && lines.some((l) => l.startsWith('### '))) levelPrefix = '### ';

  const sections = [];
  let introLines = [];
  let cur = null;

  for (const line of lines) {
    if (line.startsWith(levelPrefix)) {
      if (cur) sections.push(cur);
      cur = { heading: line.trim(), lines: [line] };
    } else {
      if (cur) cur.lines.push(line);
      else introLines.push(line);
    }
  }
  if (cur) sections.push(cur);
  return {
    intro: introLines.join('\n'),
    sections: sections.map((s, i) => ({ index: i, heading: s.heading, text: s.lines.join('\n').trim() })),
  };
}

/** 局部替换指定章节（index 或标题匹配），不改动其它章节 */
function replaceMarkdownSection(markdown, target, newSectionText) {
  const prefix = (() => {
    const lines = String(markdown || '').split('\n');
    if (!lines.some((l) => l.startsWith('## ')) && lines.some((l) => l.startsWith('### '))) return '### ';
    return '## ';
  })();
  const split = splitMarkdownSections(markdown);
  let idx = -1;
  if (typeof target === 'number') idx = target;
  else if (typeof target === 'string') {
    const tTrim = target.trim();
    const tFirstLine = tTrim.split('\n')[0].trim();
    idx = split.sections.findIndex((s) => s.text.trim() === tTrim)
      || split.sections.findIndex((s) => s.heading === tFirstLine || s.heading === tTrim || (tFirstLine.startsWith('#') && s.heading === tFirstLine));
    if (idx === undefined || idx === null) idx = -1;
    if (idx < 0 && tFirstLine) idx = split.sections.findIndex((s) => s.heading.includes(tFirstLine.replace(/^#+\s*/, '')) && tFirstLine.includes(s.heading.replace(/^#+\s*/, '')));
  }

  const cleanNew = String(newSectionText || '').trim();
  if (!cleanNew) throw new Error('重新生成的章节内容为空，已保留原章节未做替换。');

  if (idx < 0 || idx >= split.sections.length) {
    // 若章节不存在则追加为新章节
    const heading = cleanNew.startsWith('#') ? '' : prefix + String(target || '补充章节');
    return (String(markdown || '').trimEnd() + `\n\n${heading ? heading + '\n' : ''}${cleanNew.replace(new RegExp('^' + prefix.trim() + '\\s+'), '')}\n`);
  }
  const newBody = cleanNew.startsWith('#')
    ? cleanNew
    : `${split.sections[idx].heading}\n\n${cleanNew.replace(new RegExp('^' + prefix.trim() + '\\s+[^\\n]*\\n*'), '')}`;

  const parts = split.sections.map((s, i) => (i === idx ? newBody : s.text));
  const out = [split.intro.trim(), ...parts].filter((s) => s && s.trim()).join('\n\n');
  return out + '\n';
}

/** 为单章节重生成筛选相关文稿片段（优先该章节内出现的时间戳区间，其次关键词相关度） */
function pickTranscriptForSection(segments, sectionMarkdown) {
  const segs = segments || [];
  if (!segs.length) return [];
  const tsMatches = [...String(sectionMarkdown || '').matchAll(/(\d{1,2}):(\d{2})(?::(\d{2}))?/g)];
  const tsList = [];
  for (const m of tsMatches) {
    const sec = m[3] !== undefined ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2]);
    if (sec >= 0 && sec < 24 * 3600) tsList.push(sec);
  }
  if (tsList.length) {
    const minT = Math.max(0, Math.min(...tsList) - 20);
    const maxT = Math.max(...tsList) + 25;
    let near = segs.filter((s) => Number(s.end) >= minT && Number(s.start) <= maxT);
    if (!near.length) {
      // 窗口内暂无片段时适度扩大前后 60 秒，仍不回退到全文
      near = segs.filter((s) => Number(s.end) >= minT - 60 && Number(s.start) <= maxT + 60);
    }
    if (!near.length) {
      // 极端情况：按距离章节最早时间戳最近的最多 15 条片段
      const targetT = tsList[0];
      return [...segs].sort((a, b) => Math.abs(Number(a.start) - targetT) - Math.abs(Number(b.start) - targetT)).slice(0, 15).sort((a, b) => Number(a.start) - Number(b.start));
    }
    return near;
  }
  // 无时间戳：按章节内关键词匹配度挑选片段
  const freq = extractTerms(sectionMarkdown);
  const scored = segs.map((s) => {
    let sc = 0;
    for (const [k] of extractTerms(s.text).entries()) sc += freq.get(k) || 0;
    return { s, sc };
  });
  const pos = scored.filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc);
  if (pos.length < 5) return segs.slice(0, Math.min(segs.length, 80));
  const chosen = new Set(pos.slice(0, Math.max(20, Math.ceil(segs.length * 0.5))).map((x) => x.s));
  return segs.filter((s) => chosen.has(s));
}

/** 从 Markdown 解析标签（优先「关联标签：」行，其次第七节下反引号标签） */
function extractTagsFromMarkdown(markdown, subject = '') {
  const md = String(markdown || '');
  const m1 = md.match(/关联标签[：:]\s*([^\n]+)/);
  if (m1) {
    return m1[1].replace(/[`#*]/g, '').split(/[,，、\s]+/).map((s) => s.trim()).filter((s) => s && s.length <= 40).slice(0, 8);
  }
  const m2 = md.match(/(?:##\s*七[^\n]*关联标签[^\n]*\n)([\s\S]{0,500})/);
  if (m2) {
    const tick = [...m2[1].matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean);
    if (tick.length) return tick.slice(0, 8);
  }
  if (subject) {
    const { suggestLocalTags } = module.exports;
    const keywords = [...extractTerms(md.replace(/\s+/g, '')).entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
    return suggestLocalTags({ subject, keywords, fullText: md }).slice(0, 3);
  }
  return [];
}

/** 提取「待复习问题/自测题」章节的题目文本（自动跳过参考答案部分） */
function extractQuestionsFromNote(markdown) {
  const md = String(markdown || '');
  const sec = splitMarkdownSections(md).sections.find((s) => /(待复习|自测|复习问题|测试题)/.test(s.heading));
  if (!sec) return [];
  const lines = sec.text.split('\n');
  const qs = [];
  for (let line of lines) {
    line = line.trim();
    if (/^(#{1,4}\s*)?(参考)?答案|参考答案|解析[:：]?$/.test(line)) break;
    if (/^#{1,4}\s+/.test(line)) continue; // 跳过标题
    const m = line.match(/^(?:\d+[.、)]|[-*•])\s*(.+)$/);
    if (m) {
      let q = m[1].replace(/（?\(?答案[:：][\s\S]*$/, '').replace(/\*\*/g, '').trim();
      // 去掉自测题括号里的附带答案行
      if (q.length >= 6) qs.push(q);
    }
  }
  return [...new Set(qs)].slice(0, 30);
}

/** 将笔记待复习问题一键导入错题/复习清单 */
function importQuestionsToMistakes(db, noteId, options = {}) {
  const note = getVideoNote(db, noteId);
  if (!note) throw new Error('视频笔记不存在');
  const qs = extractQuestionsFromNote(note.note_markdown || '');
  if (!qs.length) throw new Error('未在当前笔记中识别到「待复习问题 / 自测题」条目（需在该小节用编号 1. 或 - 列出问题）');
  const mistakesSvc = require('./mistakes-service');
  const created = [];
  for (const q of qs) {
    const row = mistakesSvc.saveMistake(db, {
      subject: note.subject || '408',
      chapter: note.chapter || note.title,
      description: `[来自视频笔记自测] ${q}`,
      solution: `回看视频笔记《${note.title}》核对原话与推导。来源文件/链接：${note.video_path || note.source_url || '本地笔记'}`,
      intervals: options.intervals || [1, 3, 7],
    });
    created.push(row.id);
  }
  return { count: created.length, ids: created };
}

/** 把「看课/转录/整理笔记」耗时计入关联学习记录的实际学习时长 */
function addNoteDurationToSession(db, noteId, minutes, sessionId = null) {
  const note = getVideoNote(db, noteId);
  if (!note) throw new Error('视频笔记不存在');
  const sid = sessionId || note.study_session_id;
  if (!sid) throw new Error('请先在笔记中关联一个学习区块记录（study_session_id）');
  const mins = Number(minutes);
  if (!Number.isFinite(mins) || mins <= 0 || mins > 1440) throw new Error('计入时长需为 0~1440 之间的有效分钟数');
  const row = db.get('SELECT * FROM study_sessions WHERE id = ?', [sid]);
  if (!row) throw new Error('未找到所选学习记录，请重新关联');

  const ts = nowISO();
  const noteStr = `视频笔记《${note.title}》整理/看课计入 ${Math.round(mins)} 分钟`;
  const review = row.review ? `${row.review}；${noteStr}` : noteStr;
  db.run(
    "UPDATE study_sessions SET actual_seconds = ?, is_manual = 1, review = ?, updated_at = ? WHERE id = ?",
    [Number(row.actual_seconds || 0) + Math.round(mins * 60), review, ts, sid]
  );
  if (!note.study_session_id) db.run('UPDATE video_notes SET study_session_id = ?, updated_at = ? WHERE id = ?', [sid, ts, noteId]);
  db.saveNow();
  return db.get('SELECT * FROM study_sessions WHERE id = ?', [sid]);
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
  suggestLocalTags,
  chunkTranscriptText,
  buildAIPrompt,
  buildExternalPromptPack,
  countWords,
  softDeleteVideoNote,
  restoreVideoNote,
  purgeVideoNote,
  emptyRecycleBin,
  deleteTasksForNote,
  buildSrt,
  buildVtt,
  buildTimestampedTxt,
  srtTimestamp,
  vttTimestamp,
  escapeHtml,
  renderMarkdownToHtmlFragment,
  buildNoteExportHtml,
  buildTimestampedNoteMarkdown,
  splitMarkdownSections,
  replaceMarkdownSection,
  pickTranscriptForSection,
  extractTagsFromMarkdown,
  extractQuestionsFromNote,
  importQuestionsToMistakes,
  addNoteDurationToSession,
};
