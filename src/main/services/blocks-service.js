'use strict';

/**
 * 区块模板 & 每日学习记录（study_sessions + tasks）服务。
 * 关键设计：
 * - 模板（blocks）与每日实例（study_sessions）快照分离：改模板不影响历史记录，默认次日生效。
 * - 进行中的计时直接锚定在 study_sessions.timer_running_since（epoch ms），配合 actual_seconds 累计值，
 *   刷新、切后台、最小化到托盘均不丢时间；程序重启后可精确恢复。
 */

const { safeParseJSON } = require('../database');
const {
  todayStr, nowISO, hhmmToMinutes, minutesToHHMM, templateTypeForDate, isValidHHMM,
} = require('../time-utils');
const { SUBJECT_COLORS, buildDefaultBlocks } = require('../defaults');

const VALID_STATUS = ['pending', 'running', 'paused', 'completed', 'skipped', 'overtime'];
const VALID_CATEGORY = ['exam', 'final', 'life'];
const VALID_RULE_TYPE = ['elapsed', 'remaining', 'clock'];

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeSteps(steps) {
  if (Array.isArray(steps)) return steps.map((s) => String(s).trim()).filter(Boolean);
  if (typeof steps === 'string') {
    const t = steps.trim();
    if (t.startsWith('[')) return normalizeSteps(safeParseJSON(t, []));
    return t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function normalizeReminders(reminders) {
  const arr = Array.isArray(reminders) ? reminders : safeParseJSON(reminders, []);
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const r of arr) {
    if (!r || typeof r !== 'object') continue;
    if (!VALID_RULE_TYPE.includes(r.type)) continue;
    let value = r.value;
    if (r.type === 'clock') {
      if (!isValidHHMM(String(value))) continue;
      value = String(value).padStart(5, '0');
    } else {
      value = Number(value);
      if (!Number.isFinite(value) || value <= 0 || value > 1440) continue;
      value = Math.round(value);
    }
    out.push({
      id: r.id ? String(r.id) : uid('r'),
      type: r.type,
      value,
      message: String(r.message || '').trim() || defaultRuleMessage(r.type, value),
      enabled: r.enabled === undefined ? true : !!r.enabled,
    });
  }
  return out;
}

function defaultRuleMessage(type, value) {
  if (type === 'elapsed') return `已进行 ${value} 分钟，注意切换学习动作`;
  if (type === 'remaining') return `剩余 ${value} 分钟，进入收尾阶段`;
  return `现在时间 ${value}，请留意计划安排`;
}

function listBlocks(db, template = 'weekday') {
  const rows = db.all('SELECT * FROM blocks WHERE template = ? ORDER BY sort_order ASC, start_time ASC', [template]);
  return rows.map(decorateBlock);
}

function decorateBlock(row) {
  return {
    ...row,
    enabled: !!row.enabled,
    plan_minutes: row.plan_minutes === null || row.plan_minutes === undefined ? null : Number(row.plan_minutes),
    steps: normalizeSteps(row.steps),
    reminders: normalizeReminders(row.reminders),
    planned_end: row.plan_minutes ? minutesToHHMM(hhmmToMinutes(row.start_time) + Number(row.plan_minutes)) : null,
  };
}

function saveBlock(db, input) {
  const template = input.template === 'weekend' ? 'weekend' : 'weekday';
  const name = String(input.name || '').trim();
  if (!name) throw new Error('区块名称不能为空');
  const subject = String(input.subject || '其他').trim() || '其他';
  const category = VALID_CATEGORY.includes(input.category) ? input.category : 'exam';
  const startTime = String(input.start_time || '').trim();
  if (!isValidHHMM(startTime)) throw new Error('开始时间格式不正确（应为 HH:MM）');
  let planMinutes = input.plan_minutes;
  if (planMinutes === '' || planMinutes === null || planMinutes === undefined) {
    planMinutes = null;
  } else {
    planMinutes = Math.round(Number(planMinutes));
    if (!Number.isFinite(planMinutes) || planMinutes <= 0 || planMinutes > 1440) {
      throw new Error('计划时长需为 1–1440 之间的分钟数，或留空表示开放区块');
    }
  }

  const id = input.id || uid('blk');
  const existing = db.get('SELECT * FROM blocks WHERE id = ?', [id]);
  if (existing && existing.template !== template) throw new Error('区块 ID 模板归属冲突');

  const sortOrder = input.sort_order !== undefined && input.sort_order !== null
    ? Number(input.sort_order)
    : (db.get('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM blocks WHERE template = ?', [template]).n);

  db.run(
    `INSERT OR REPLACE INTO blocks
     (id, template, tpl_key, name, subject, category, start_time, plan_minutes, steps, reminders, enabled, color, sort_order, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      template,
      input.tpl_key || (existing ? existing.tpl_key : id),
      name,
      subject,
      category,
      startTime.padStart(5, '0'),
      planMinutes,
      JSON.stringify(normalizeSteps(input.steps)),
      JSON.stringify(normalizeReminders(input.reminders)),
      input.enabled === undefined ? 1 : (input.enabled ? 1 : 0),
      input.color || SUBJECT_COLORS[subject] || '#6366f1',
      sortOrder,
      nowISO(),
    ]
  );
  db.saveNow();
  return decorateBlock(db.get('SELECT * FROM blocks WHERE id = ?', [id]));
}

function deleteBlock(db, id) {
  db.run('DELETE FROM blocks WHERE id = ?', [id]);
  db.saveNow();
}

function reorderBlocks(db, template, orderedIds) {
  db.transaction(() => {
    orderedIds.forEach((id, idx) => {
      db.run('UPDATE blocks SET sort_order = ?, updated_at = ? WHERE id = ? AND template = ?', [idx, nowISO(), id, template]);
    });
  });
  db.saveNow();
}

function resetTemplate(db, template) {
  if (template !== 'weekday' && template !== 'weekend') throw new Error('模板类型无效');
  db.transaction(() => {
    db.run('DELETE FROM blocks WHERE template = ?', [template]);
    for (const b of buildDefaultBlocks(template)) {
      db.run(
        `INSERT INTO blocks (id, template, tpl_key, name, subject, category, start_time, plan_minutes, steps, reminders, enabled, color, sort_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [b.id, b.template, b.tpl_key, b.name, b.subject, b.category, b.start_time, b.plan_minutes, b.steps, b.reminders, b.enabled, b.color, b.sort_order, nowISO()]
      );
    }
  });
  db.saveNow();
}

function copyTemplate(db, fromTemplate, toTemplate) {
  if (fromTemplate === toTemplate) return;
  const src = listBlocks(db, fromTemplate);
  const prefix = toTemplate === 'weekend' ? 'we' : 'wd';
  db.transaction(() => {
    db.run('DELETE FROM blocks WHERE template = ?', [toTemplate]);
    src.forEach((b, idx) => {
      const newId = `${prefix}_${b.tpl_key || b.id.replace(/^(wd|we)_/, '')}`;
      db.run(
        `INSERT INTO blocks (id, template, tpl_key, name, subject, category, start_time, plan_minutes, steps, reminders, enabled, color, sort_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [newId, toTemplate, b.tpl_key || newId, b.name, b.subject, b.category, b.start_time, b.plan_minutes, JSON.stringify(b.steps), JSON.stringify(b.reminders.map((r) => ({ ...r, id: uid('r') }))), b.enabled ? 1 : 0, b.color, idx, nowISO()]
      );
    });
  });
  db.saveNow();
}

/** 确保某天的计划区块已从对应模板实例化（每天首次打开或查询时自动调用） */
function ensureDay(db, date, nowMs = Date.now()) {
  const template = templateTypeForDate(date);
  const blocks = db.all('SELECT * FROM blocks WHERE template = ? AND enabled = 1 ORDER BY sort_order ASC, start_time ASC', [template]);
  const ts = nowISO(nowMs);
  db.transaction(() => {
    for (const b of blocks) {
      const mapped = db.get('SELECT block_id FROM day_block_map WHERE date = ? AND block_id = ?', [date, b.id]);
      if (mapped) continue;
      // 如果当天已经有同 block_id 的记录（例如手动创建但未登记 map），补登记即可
      const exists = db.get('SELECT id FROM study_sessions WHERE date = ? AND block_id = ?', [date, b.id]);
      if (!exists) {
        const sessionId = db.insert(
          `INSERT INTO study_sessions
           (date, block_id, block_name, subject, category, planned_start, plan_minutes, reminders, start_time, end_time, actual_seconds, timer_running_since, finish_notified, status, review, is_manual, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, 0, 'pending', '', 0, ?, ?)`,
          [date, b.id, b.name, b.subject, b.category, b.start_time, b.plan_minutes, b.reminders || '[]', ts, ts]
        );
        const steps = normalizeSteps(b.steps);
        steps.forEach((s, idx) => {
          db.run('INSERT INTO tasks (session_id, content, sort_order, completed) VALUES (?, ?, ?, 0)', [sessionId, s, idx]);
        });
      }
      db.run('INSERT OR IGNORE INTO day_block_map (date, block_id) VALUES (?, ?)', [date, b.id]);
    }
  });
}

function effectiveElapsed(session, nowMs) {
  const base = Number(session.actual_seconds || 0);
  if (session.timer_running_since) {
    return Math.max(0, base + Math.floor((Number(nowMs) - Number(session.timer_running_since)) / 1000));
  }
  return Math.max(0, base);
}

function decorateSession(db, s, nowMs) {
  const tasks = db.all('SELECT * FROM tasks WHERE session_id = ? ORDER BY sort_order ASC, id ASC', [s.id]).map((t) => ({ ...t, completed: !!t.completed }));
  const elapsed = effectiveElapsed(s, nowMs);
  const planSec = s.plan_minutes ? Number(s.plan_minutes) * 60 : null;
  const isRunning = s.timer_running_since !== null && s.timer_running_since !== undefined;
  let status = s.status;
  if (isRunning) status = elapsed > (planSec || Infinity) ? 'overtime' : 'running';
  else if (status === 'running') status = 'paused';
  else if (status === 'overtime' && planSec && elapsed <= planSec && s.end_time) {
    // 保留用户结束时的超时标记
  }
  const plannedStartMin = s.planned_start ? hhmmToMinutes(s.planned_start) : null;
  const plannedEndMin = plannedStartMin !== null && s.plan_minutes ? plannedStartMin + Number(s.plan_minutes) : null;
  const date = s.date;
  const dayStartMs = new Date(`${date}T00:00:00`).getTime();
  const nowMinOfDay = new Date(nowMs).getHours() * 60 + new Date(nowMs).getMinutes();

  let delayMinutes = 0;
  if (status === 'pending' && plannedStartMin !== null && nowMinOfDay > plannedStartMin) {
    delayMinutes = nowMinOfDay - plannedStartMin;
  }

  const firstOpenTask = tasks.find((t) => !t.completed);
  let currentStep = firstOpenTask ? firstOpenTask.content : (tasks.length ? '全部任务已完成，自由巩固或收尾' : '按分段提醒推进学习');

  const reminders = normalizeReminders(s.reminders);
  let nextReminder = null;
  if (isRunning) {
    for (const r of reminders) {
      if (!r.enabled || r.type === 'clock') continue;
      let inSec = null;
      if (r.type === 'elapsed') inSec = r.value * 60 - elapsed;
      if (r.type === 'remaining' && planSec !== null) inSec = (planSec - elapsed) - r.value * 60;
      if (inSec !== null && inSec > 0) {
        if (!nextReminder || inSec < nextReminder.inSeconds) nextReminder = { inSeconds: Math.ceil(inSec), message: r.message };
      }
    }
    // 若还有更晚的固定时刻提醒，也纳入比较
    for (const r of reminders) {
      if (!r.enabled || r.type !== 'clock') continue;
      const cm = hhmmToMinutes(r.value);
      if (cm !== null && cm > nowMinOfDay) {
        const inSec = (dayStartMs + cm * 60000 - nowMs) / 1000;
        if (inSec > 0 && (!nextReminder || inSec < nextReminder.inSeconds)) {
          nextReminder = { inSeconds: Math.ceil(inSec), message: r.message };
        }
      }
    }
  }

  return {
    ...s,
    status,
    isRunning,
    elapsedSeconds: elapsed,
    remainingSeconds: planSec !== null ? planSec - elapsed : null,
    plan_seconds: planSec,
    planned_end: plannedEndMin !== null ? minutesToHHMM(plannedEndMin) : null,
    isOvertime: planSec !== null ? elapsed > planSec : false,
    is_manual: !!s.is_manual,
    finish_notified: !!s.finish_notified,
    tasks,
    currentStep,
    reminders: normalizeReminders(reminders),
    nextReminder: nextReminder && nextReminder.inSeconds < 7200 ? nextReminder : null,
    delayMinutes,
  };
}

function getDaySessions(db, date, nowMs = Date.now(), materialize = true) {
  if (materialize) ensureDay(db, date, nowMs);
  const rows = db.all('SELECT * FROM study_sessions WHERE date = ?', [date]);
  const list = rows.map((s) => decorateSession(db, s, nowMs));
  list.sort((a, b) => {
    const am = a.planned_start ? hhmmToMinutes(a.planned_start) : 9999;
    const bm = b.planned_start ? hhmmToMinutes(b.planned_start) : 9999;
    if (am !== bm) return am - bm;
    return a.id - b.id;
  });
  return list;
}

function getSession(db, id, nowMs = Date.now()) {
  const s = db.get('SELECT * FROM study_sessions WHERE id = ?', [id]);
  return s ? decorateSession(db, s, nowMs) : null;
}

/** 将模板中尚未开始、未手动修改的今日区块同步为最新模板配置（第二天自动生效之外的即时同步入口） */
function syncTemplateToPending(db, date, nowMs = Date.now()) {
  ensureDay(db, date, nowMs);
  const template = templateTypeForDate(date);
  const blocks = db.all('SELECT * FROM blocks WHERE template = ? AND enabled = 1', [template]);
  const ts = nowISO(nowMs);
  let updated = 0;
  db.transaction(() => {
    const pendingRows = db.all(
      "SELECT * FROM study_sessions WHERE date = ? AND status = 'pending' AND actual_seconds = 0 AND timer_running_since IS NULL AND is_manual = 0",
      [date]
    );
    for (const s of pendingRows) {
      const b = blocks.find((x) => x.id === s.block_id);
      if (!b) continue;
      db.run(
        `UPDATE study_sessions SET block_name = ?, subject = ?, category = ?, planned_start = ?, plan_minutes = ?, reminders = ?, updated_at = ? WHERE id = ?`,
        [b.name, b.subject, b.category, b.start_time, b.plan_minutes, b.reminders || '[]', ts, s.id]
      );
      const checkedCount = db.get('SELECT COUNT(*) AS c FROM tasks WHERE session_id = ? AND completed = 1', [s.id]).c;
      if (checkedCount === 0) {
        db.run('DELETE FROM tasks WHERE session_id = ?', [s.id]);
        normalizeSteps(b.steps).forEach((step, idx) => {
          db.run('INSERT INTO tasks (session_id, content, sort_order, completed) VALUES (?, ?, ?, 0)', [s.id, step, idx]);
        });
      }
      updated++;
    }
  });
  db.saveNow();
  return updated;
}

function updateSession(db, id, patch, nowMs = Date.now()) {
  const s = db.get('SELECT * FROM study_sessions WHERE id = ?', [id]);
  if (!s) throw new Error('学习记录不存在');

  const fields = {};
  let markManual = false;

  if (patch.blockName !== undefined || patch.block_name !== undefined) {
    const name = String(patch.blockName ?? patch.block_name).trim();
    if (!name) throw new Error('区块名称不能为空');
    fields.block_name = name;
  }
  if (patch.subject !== undefined) fields.subject = String(patch.subject).trim() || '其他';
  if (patch.category !== undefined && VALID_CATEGORY.includes(patch.category)) fields.category = patch.category;
  if (patch.planMinutes !== undefined || patch.plan_minutes !== undefined) {
    const v = patch.planMinutes ?? patch.plan_minutes;
    if (v === null || v === '') fields.plan_minutes = null;
    else {
      const n = Math.round(Number(v));
      if (!Number.isFinite(n) || n <= 0 || n > 1440) throw new Error('计划时长无效');
      fields.plan_minutes = n;
    }
    markManual = true;
  }
  if (patch.actualMinutes !== undefined || patch.actualSeconds !== undefined) {
    const secs = patch.actualSeconds !== undefined
      ? Math.round(Number(patch.actualSeconds))
      : Math.round(Number(patch.actualMinutes) * 60);
    if (!Number.isFinite(secs) || secs < 0) throw new Error('实际时长不能为负数');
    fields.actual_seconds = secs;
    if (s.timer_running_since !== null && s.timer_running_since !== undefined) {
      fields.timer_running_since = nowMs; // 正在计时时改时长：以新累计值为基准继续计时
    }
    markManual = true;
  }
  if (patch.actualStart !== undefined || patch.startTime !== undefined) {
    fields.start_time = (patch.actualStart ?? patch.startTime) || null;
  }
  if (patch.actualEnd !== undefined || patch.endTime !== undefined) {
    fields.end_time = (patch.actualEnd ?? patch.endTime) || null;
  }
  if (patch.status !== undefined) {
    if (!VALID_STATUS.includes(patch.status)) throw new Error('状态无效');
    fields.status = patch.status;
  }
  if (patch.review !== undefined) fields.review = String(patch.review);
  if (patch.plannedStart !== undefined || patch.planned_start !== undefined) {
    const ps = patch.plannedStart ?? patch.planned_start;
    if (ps !== null && !isValidHHMM(String(ps))) throw new Error('计划开始时间格式不正确');
    fields.planned_start = ps ? String(ps).padStart(5, '0') : null;
  }
  if (patch.isManual !== undefined) markManual = markManual || !!patch.isManual;

  // 状态联动：未在计时器运行的情况下把状态设为 running -> 启动计时
  if (fields.status === 'running' && (s.timer_running_since === null || s.timer_running_since === undefined)) {
    fields.timer_running_since = nowMs;
    if (!fields.start_time && !s.start_time) fields.start_time = nowISO(nowMs);
  } else if (fields.status && fields.status !== 'running' && fields.timer_running_since === undefined && (s.timer_running_since !== null && s.timer_running_since !== undefined)) {
    fields.actual_seconds = effectiveElapsed(s, nowMs);
    fields.timer_running_since = null;
    if (!fields.end_time && !s.end_time && (fields.status === 'completed' || fields.status === 'overtime')) fields.end_time = nowISO(nowMs);
  }

  if (fields.status === 'completed' || fields.status === 'overtime') {
    if (!fields.end_time && !s.end_time) fields.end_time = nowISO(nowMs);
  }

  if (markManual && patch.isManual !== false) fields.is_manual = 1;
  fields.updated_at = nowISO(nowMs);

  const sql = `UPDATE study_sessions SET ${Object.keys(fields).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.run(sql, [...Object.keys(fields).map((k) => fields[k]), id]);
  db.saveNow();
  return getSession(db, id, nowMs);
}

function createManualSession(db, input, nowMs = Date.now()) {
  const date = input.date || todayStr(nowMs);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式应为 YYYY-MM-DD');
  const blockName = String(input.blockName || input.block_name || '').trim() || String(input.subject || '补录学习');
  const subject = String(input.subject || '数学二').trim();
  const category = VALID_CATEGORY.includes(input.category) ? input.category : 'exam';
  const minutes = Number(input.actualMinutes !== undefined ? input.actualMinutes : input.actual_minutes);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) throw new Error('请输入有效的实际学习分钟数（0–1440）');

  let startISO = input.startTime || null;
  let endISO = input.endTime || null;
  if (input.plannedStart && isValidHHMM(input.plannedStart)) {
    const base = new Date(`${date}T${String(input.plannedStart).padStart(5, '0')}:00`).getTime();
    startISO = nowISO(base);
    endISO = nowISO(base + Math.round(minutes * 60000));
  }
  if (!endISO) endISO = nowISO(nowMs);

  const planMinutes = input.planMinutes !== undefined && input.planMinutes !== null && input.planMinutes !== ''
    ? Math.round(Number(input.planMinutes))
    : null;

  const templateBlocks = db.all('SELECT reminders FROM blocks WHERE id = ?', [input.blockId || '']);
  const reminders = templateBlocks.length ? templateBlocks[0].reminders : '[]';
  const ts = nowISO(nowMs);

  const id = db.insert(
    `INSERT INTO study_sessions
     (date, block_id, block_name, subject, category, planned_start, plan_minutes, reminders, start_time, end_time, actual_seconds, timer_running_since, finish_notified, status, review, is_manual, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, 1, ?, ?)`,
    [
      date,
      input.blockId || null,
      blockName,
      subject,
      category,
      input.plannedStart || null,
      planMinutes,
      reminders || '[]',
      startISO,
      endISO,
      Math.round(minutes * 60),
      input.status && VALID_STATUS.includes(input.status) && input.status !== 'running' ? input.status : 'completed',
      String(input.review || ''),
      ts,
      ts,
    ]
  );

  const steps = normalizeSteps(input.steps);
  steps.forEach((s, idx) => {
    db.run('INSERT INTO tasks (session_id, content, sort_order, completed) VALUES (?, ?, ?, 1)', [id, s, idx]);
  });
  db.saveNow();
  return getSession(db, id, nowMs);
}

function deleteSession(db, id) {
  db.transaction(() => {
    db.run('DELETE FROM tasks WHERE session_id = ?', [id]);
    db.run('DELETE FROM study_sessions WHERE id = ?', [id]);
  });
  db.saveNow();
}

function addTask(db, sessionId, content) {
  const text = String(content || '').trim();
  if (!text) throw new Error('任务内容不能为空');
  const s = db.get('SELECT id FROM study_sessions WHERE id = ?', [sessionId]);
  if (!s) throw new Error('学习记录不存在');
  const max = db.get('SELECT COALESCE(MAX(sort_order), -1) AS m FROM tasks WHERE session_id = ?', [sessionId]).m;
  const id = db.insert('INSERT INTO tasks (session_id, content, sort_order, completed) VALUES (?, ?, ?, 0)', [sessionId, text, max + 1]);
  db.saveNow();
  return id;
}

function toggleTask(db, taskId, completed) {
  db.run('UPDATE tasks SET completed = ? WHERE id = ?', [completed ? 1 : 0, taskId]);
  db.saveNow();
}

function editTask(db, taskId, content) {
  const text = String(content || '').trim();
  if (!text) throw new Error('任务内容不能为空');
  db.run('UPDATE tasks SET content = ? WHERE id = ?', [text, taskId]);
  db.saveNow();
}

function deleteTask(db, taskId) {
  db.run('DELETE FROM tasks WHERE id = ?', [taskId]);
  db.saveNow();
}

/** 快速开关 23:45 睡觉提醒（联动两套模板的 23:45 clock 规则与今日未开始实例） */
function setSleepReminderEnabled(db, enabled) {
  const ts = nowISO();
  db.transaction(() => {
    const blocks = db.all('SELECT id, reminders FROM blocks');
    for (const b of blocks) {
      const rules = normalizeReminders(b.reminders).map((r) =>
        r.type === 'clock' && r.value === '23:45' ? { ...r, enabled: !!enabled } : r
      );
      db.run('UPDATE blocks SET reminders = ?, updated_at = ? WHERE id = ?', [JSON.stringify(rules), ts, b.id]);
    }
    const today = todayStr();
    const sessions = db.all('SELECT id, reminders FROM study_sessions WHERE date = ?', [today]);
    for (const s of sessions) {
      const rules = normalizeReminders(s.reminders).map((r) =>
        r.type === 'clock' && r.value === '23:45' ? { ...r, enabled: !!enabled } : r
      );
      db.run('UPDATE study_sessions SET reminders = ?, updated_at = ? WHERE id = ?', [JSON.stringify(rules), ts, s.id]);
    }
  });
  db.saveNow();
}

function getSleepReminderEnabled(db) {
  const blocks = db.all("SELECT reminders FROM blocks WHERE template = 'weekday'");
  for (const b of blocks) {
    const rules = normalizeReminders(b.reminders);
    const r = rules.find((x) => x.type === 'clock' && x.value === '23:45');
    if (r) return !!r.enabled;
  }
  return true;
}

module.exports = {
  setSleepReminderEnabled,
  getSleepReminderEnabled,
  VALID_STATUS,
  VALID_CATEGORY,
  listBlocks,
  saveBlock,
  deleteBlock,
  reorderBlocks,
  resetTemplate,
  copyTemplate,
  ensureDay,
  getDaySessions,
  getSession,
  effectiveElapsed,
  updateSession,
  createManualSession,
  deleteSession,
  syncTemplateToPending,
  addTask,
  toggleTask,
  editTask,
  deleteTask,
};
