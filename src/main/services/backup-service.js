'use strict';

/**
 * 数据导出 / 恢复 / CSV 导出 / 清空重置服务。
 * 所有危险操作在写库前自动创建快照到 dataDir/backups/，并提供返回快照路径供 UI 提示。
 */

const { SCHEMA_VERSION, safeParseJSON } = require('../database');
const { nowISO, todayStr, minutesToHHMM } = require('../time-utils');
const { effectiveElapsed } = require('./blocks-service');

const TABLE_COLUMNS = {
  blocks: ['id', 'template', 'tpl_key', 'name', 'subject', 'category', 'start_time', 'plan_minutes', 'steps', 'reminders', 'enabled', 'color', 'sort_order', 'updated_at'],
  study_sessions: ['id', 'date', 'block_id', 'block_name', 'subject', 'category', 'planned_start', 'plan_minutes', 'reminders', 'start_time', 'end_time', 'actual_seconds', 'timer_running_since', 'finish_notified', 'status', 'review', 'is_manual', 'created_at', 'updated_at'],
  tasks: ['id', 'session_id', 'content', 'sort_order', 'completed'],
  day_block_map: ['date', 'block_id'],
  mistakes: ['id', 'date', 'subject', 'chapter', 'description', 'solution', 'review_count', 'next_review_date', 'intervals', 'mastered', 'created_at', 'updated_at'],
  checkins: ['date', 'total_seconds', 'exam_seconds', 'completion_rate', 'completed_blocks', 'total_blocks', 'mistake_count', 'unfinished_reason', 'gains', 'tomorrow_first_task', 'note', 'is_manual', 'created_at', 'updated_at'],
  phases: ['id', 'name', 'start_date', 'end_date', 'goal', 'color', 'sort_order'],
  milestones: ['id', 'phase_id', 'content', 'completed', 'sort_order'],
  reminder_log: ['id', 'fire_key', 'title', 'body', 'kind', 'date', 'fired_at'],
  settings: ['key', 'value'],
  video_notes: [
    'id', 'title', 'video_path', 'subject', 'chapter', 'block_id', 'start_offset', 'duration_limit', 'duration_seconds',
    'status', 'progress', 'stage_text', 'segments', 'note_markdown', 'summary_mode', 'auto_summary', 'model_size', 'error', 'created_at', 'updated_at',
    'source_type', 'source_url', 'file_size', 'thumbnail_path', 'preview_path', 'language', 'engine', 'srt_path',
    'tags', 'folder_name', 'study_session_id', 'word_count', 'is_edited', 'template_id', 'playback_pos', 'draft_markdown',
    'deleted_at', 'task_meta', 'resume_from_sec', 'device_used',
  ],
  note_tasks: ['id', 'video_note_id', 'task_type', 'status', 'progress', 'speed_text', 'processed_sec', 'checkpoint_json', 'retry_count', 'error', 'started_at', 'finished_at', 'created_at', 'updated_at'],
  note_templates: ['id', 'name', 'prompt', 'is_default', 'subject', 'is_builtin', 'created_at', 'updated_at'],
  watched_folders: ['id', 'path', 'recursive', 'watch_enabled', 'last_scanned_at', 'created_at', 'updated_at'],
};

// 删除/插入顺序考虑外键（tasks 依赖 study_sessions）；视频笔记相关表无外键强约束，按先主后子插入
const DELETE_ORDER = [
  'note_tasks', 'tasks', 'milestones', 'study_sessions', 'day_block_map', 'mistakes', 'checkins',
  'blocks', 'phases', 'reminder_log', 'video_notes', 'note_templates', 'watched_folders', 'settings',
];
const INSERT_ORDER = [
  'settings', 'blocks', 'phases', 'study_sessions', 'tasks', 'day_block_map', 'mistakes', 'checkins',
  'milestones', 'reminder_log', 'video_notes', 'note_tasks', 'note_templates', 'watched_folders',
];

// 敏感键：导出备份时强制置空，恢复备份时保留本机已有值
const SENSITIVE_SETTINGS_KEYS = ['ai_api_key', 'github_token', 'local_llm_api_key'];

function exportJSONData(db, nowMs = Date.now()) {
  const data = {};
  for (const table of Object.keys(TABLE_COLUMNS)) {
    data[table] = db.all(`SELECT * FROM ${table}`);
  }
  // 脱敏 API Key，防止分享/迁移备份文件时泄露密钥
  if (Array.isArray(data.settings)) {
    data.settings = data.settings.map((row) =>
      SENSITIVE_SETTINGS_KEYS.includes(row.key) ? { ...row, value: JSON.stringify('') } : row
    );
  }
  return {
    app: 'kaoyan-study-tracker',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: nowISO(nowMs),
    counts: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])),
    data,
  };
}

function validateBackupPayload(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('备份文件内容不是有效的 JSON 对象');
  if (payload.app !== 'kaoyan-study-tracker' || !payload.data) {
    throw new Error('这不是本程序导出的备份文件（缺少 app 标识或 data 字段）');
  }
  if (Number(payload.schemaVersion || 1) > SCHEMA_VERSION) {
    throw new Error(`备份文件的数据库版本（${payload.schemaVersion}）高于当前程序版本（${SCHEMA_VERSION}），请升级程序后再恢复`);
  }
  if (!Array.isArray(payload.data.blocks) || !Array.isArray(payload.data.study_sessions)) {
    throw new Error('备份文件缺少必要的表数据（blocks / study_sessions）');
  }
}

/** 覆盖式恢复（覆盖前自动备份当前数据库） */
function importJSONData(db, payload, nowMs = Date.now()) {
  validateBackupPayload(payload);
  // 恢复前记录本机已有敏感配置（如 API Key），避免被备份中的空值覆盖
  const localSensitive = {};
  for (const k of SENSITIVE_SETTINGS_KEYS) localSensitive[k] = db.getSetting(k, '');
  const beforeSnapshot = db.createSnapshot('before-json-restore');

  db.transaction(() => {
    for (const table of DELETE_ORDER) {
      db.run(`DELETE FROM ${table}`);
    }
    for (const table of INSERT_ORDER) {
      const rows = payload.data[table] || [];
      const cols = TABLE_COLUMNS[table];
      for (const row of rows) {
        // 仅插入该行实际包含的列：旧版本备份缺少的新列由数据库 DEFAULT 填充（向后兼容 v1/v2 备份）
        const presentCols = cols.filter((c) => Object.prototype.hasOwnProperty.call(row, c));
        if (!presentCols.length) continue;
        const placeholders = presentCols.map(() => '?').join(', ');
        const sql = `INSERT INTO ${table} (${presentCols.join(', ')}) VALUES (${placeholders})`;
        const vals = presentCols.map((c) => (row[c] === undefined ? null : row[c]));
        db.exec(sql, vals);
      }
    }
    // 恢复后把备份中处于“正在运行/排队”的任务标记为可手动继续的暂停状态，避免无进程却在跑
    db.run(
      "UPDATE note_tasks SET status = 'paused', updated_at = ? WHERE status IN ('queued','pending','downloading','extracting','transcribing','summarizing')",
      [nowISO(nowMs)]
    );
    db.run(
      "UPDATE video_notes SET status = 'paused', stage_text = '从备份恢复：上次任务未在运行，点击「继续转写」或重新生成', updated_at = ? WHERE status IN ('queued','extracting','transcribing','summarizing')",
      [nowISO(nowMs)]
    );
    // 恢复完成后回填本机原有 Key
    for (const [k, v] of Object.entries(localSensitive)) {
      if (v) db.setSetting(k, v);
    }
  });
  db.saveNow();

  const summary = {};
  for (const table of Object.keys(TABLE_COLUMNS)) summary[table] = db.get(`SELECT COUNT(*) AS c FROM ${table}`).c;
  return { beforeSnapshot, summary };
}

function csvEscape(val) {
  if (val === null || val === undefined) return '';
  const s = String(val);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function statusLabel(st) {
  return { pending: '未开始', running: '进行中', paused: '已暂停', completed: '已完成', skipped: '跳过', overtime: '超时' }[st] || st;
}

function categoryLabel(c) {
  return { exam: '考研科目', final: '期末复习', life: '生活/休息/复盘' }[c] || c;
}

function exportSessionsCSV(db, filter = {}, nowMs = Date.now()) {
  let sql = 'SELECT * FROM study_sessions WHERE 1 = 1';
  const params = [];
  if (filter.fromDate) { sql += ' AND date >= ?'; params.push(filter.fromDate); }
  if (filter.toDate) { sql += ' AND date <= ?'; params.push(filter.toDate); }
  sql += ' ORDER BY date ASC, planned_start ASC, id ASC';
  const rows = db.all(sql, params);
  const header = ['日期', '区块名称', '科目', '分类', '计划开始', '计划结束', '计划时长(分钟)', '实际开始', '实际结束', '实际时长(分钟)', '状态', '是否手动补录', '任务完成情况', '复盘备注'];
  const lines = [header.map(csvEscape).join(',')];

  for (const s of rows) {
    const sec = effectiveElapsed(s, nowMs);
    const pStart = s.planned_start || '';
    let pEnd = '';
    if (pStart && s.plan_minutes) {
      const [h, m] = pStart.split(':').map(Number);
      pEnd = minutesToHHMM(h * 60 + m + s.plan_minutes);
    }
    const tasks = db.all('SELECT content, completed FROM tasks WHERE session_id = ? ORDER BY sort_order, id', [s.id]);
    const taskSummary = tasks.length ? `${tasks.filter((t) => t.completed).length}/${tasks.length} (${tasks.filter((t) => t.completed).map((t) => t.content).join('；') || '无'})` : '';
    lines.push([
      s.date, s.block_name, s.subject, categoryLabel(s.category), pStart, pEnd,
      s.plan_minutes ?? '', s.start_time || '', s.end_time || '',
      (sec / 60).toFixed(1), statusLabel(s.status), s.is_manual ? '是' : '否', taskSummary, s.review || '',
    ].map(csvEscape).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

function exportMistakesCSV(db) {
    const rows = db.all('SELECT * FROM mistakes ORDER BY date DESC, id DESC');
  const header = ['日期', '科目', '章节/知识点', '题目或错因描述', '正确思路', '复习次数', '下次复习日期', '是否已掌握', '间隔规则(天)'];
  const lines = [header.map(csvEscape).join(',')];
  for (const m of rows) {
    lines.push([
      m.date, m.subject, m.chapter, m.description, m.solution,
      m.review_count, m.next_review_date || '', m.mastered ? '是' : '否',
      safeParseJSON(m.intervals, [1, 3, 7]).join('/'),
    ].map(csvEscape).join(','));
  }
  return '﻿' + lines.join('\r\n');
}

function clearStudyRecords(db, nowMs = Date.now()) {
  const snap = db.createSnapshot('before-clear-records');
  db.transaction(() => {
    db.run('DELETE FROM tasks');
    db.run('DELETE FROM study_sessions');
    db.run('DELETE FROM day_block_map');
    db.run('DELETE FROM checkins');
    db.run('DELETE FROM reminder_log');
  });
  db.saveNow();
  return snap;
}

function factoryReset(db, nowMs = Date.now()) {
  const snap = db.createSnapshot('before-factory-reset');
  db.transaction(() => {
    db.run('DELETE FROM tasks');
    db.run('DELETE FROM study_sessions');
    db.run('DELETE FROM day_block_map');
    db.run('DELETE FROM checkins');
    db.run('DELETE FROM mistakes');
    db.run('DELETE FROM note_tasks');
    db.run('DELETE FROM video_notes');
    db.run('DELETE FROM milestones');
    db.run('DELETE FROM phases');
    db.run('DELETE FROM reminder_log');
    db.run('DELETE FROM settings');
    db.run('DELETE FROM blocks');
    db.seedDefaultPhases();
  });
  // 重置 settings 与 blocks 种子
  const { DEFAULT_SETTINGS, buildDefaultBlocks } = require('../defaults');
  db.transaction(() => {
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) db.setSetting(k, v);
    const now = nowISO(nowMs);
    for (const tpl of ['weekday', 'weekend']) {
      for (const b of buildDefaultBlocks(tpl)) {
        db.run(
          `INSERT INTO blocks (id, template, tpl_key, name, subject, category, start_time, plan_minutes, steps, reminders, enabled, color, sort_order, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [b.id, b.template, b.tpl_key, b.name, b.subject, b.category, b.start_time, b.plan_minutes, b.steps, b.reminders, b.enabled, b.color, b.sort_order, now]
        );
      }
    }
  });
  db.saveNow();
  return snap;
}


module.exports = {
  TABLE_COLUMNS,
  exportJSONData,
  validateBackupPayload,
  importJSONData,
  exportSessionsCSV,
  exportMistakesCSV,
  clearStudyRecords,
  factoryReset,
};
