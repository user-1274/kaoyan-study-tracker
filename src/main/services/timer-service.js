'use strict';

/**
 * 计时器服务：全局同时最多一个运行中的计时器（timer_running_since 非空）。
 * 状态变化立即落盘，保证刷新/切后台/最小化到托盘/重启均不丢失。
 */

const { nowISO } = require('../time-utils');
const { effectiveElapsed, getSession, ensureDay } = require('./blocks-service');

function pauseRow(db, s, nowMs, ts) {
  const elapsed = effectiveElapsed(s, nowMs);
  db.run(
    "UPDATE study_sessions SET actual_seconds = ?, timer_running_since = NULL, status = 'paused', updated_at = ? WHERE id = ?",
    [elapsed, ts, s.id]
  );
  return elapsed;
}

function endRow(db, s, nowMs, ts, explicitStatus) {
  const elapsed = effectiveElapsed(s, nowMs);
  let status = explicitStatus;
  if (!status) {
    status = s.plan_minutes && elapsed > Number(s.plan_minutes) * 60 ? 'overtime' : 'completed';
  }
  db.run(
    'UPDATE study_sessions SET actual_seconds = ?, timer_running_since = NULL, end_time = ?, status = ?, updated_at = ? WHERE id = ?',
    [elapsed, ts, status, ts, s.id]
  );
  return elapsed;
}

function getRunningSession(db) {
  return db.get('SELECT * FROM study_sessions WHERE timer_running_since IS NOT NULL ORDER BY timer_running_since DESC LIMIT 1');
}

/** 开始 / 继续计时。switchMode: 当已有其它区块在计时时的处理方式：'end'（结束当前并保存） | 'pause'（暂停当前） */
function startTimer(db, sessionId, nowMs = Date.now(), switchMode = 'end') {
  const target = db.get('SELECT * FROM study_sessions WHERE id = ?', [sessionId]);
  if (!target) throw new Error('目标学习区块不存在');
  const ts = nowISO(nowMs);

  db.transaction(() => {
    const running = db.get('SELECT * FROM study_sessions WHERE timer_running_since IS NOT NULL AND id != ?', [sessionId]);
    if (running) {
      if (switchMode === 'pause') pauseRow(db, running, nowMs, ts);
      else endRow(db, running, nowMs, ts);
    }

    if (target.timer_running_since !== null && target.timer_running_since !== undefined) return; // 已在运行，幂等返回

    const planSec = target.plan_minutes ? Number(target.plan_minutes) * 60 : null;
    const finishNotified = planSec && target.actual_seconds >= planSec ? 1 : 0;
    db.run(
      "UPDATE study_sessions SET status = 'running', timer_running_since = ?, start_time = COALESCE(start_time, ?), end_time = NULL, finish_notified = ?, updated_at = ? WHERE id = ?",
      [nowMs, ts, finishNotified, ts, sessionId]
    );
  });
  db.saveNow();
  return getSession(db, sessionId, nowMs);
}

function pauseTimer(db, nowMs = Date.now(), sessionId = null) {
  const running = sessionId
    ? db.get('SELECT * FROM study_sessions WHERE id = ? AND timer_running_since IS NOT NULL', [sessionId])
    : getRunningSession(db);
  if (!running) return null;
  const ts = nowISO(nowMs);
  pauseRow(db, running, nowMs, ts);
  db.saveNow();
  return getSession(db, running.id, nowMs);
}

/** 结束并记录（explicitStatus 可传 'completed' 强制记为已完成；不传则超时记为 overtime） */
function stopTimer(db, nowMs = Date.now(), sessionId = null, explicitStatus = null) {
  const target = sessionId
    ? db.get('SELECT * FROM study_sessions WHERE id = ?', [sessionId])
    : getRunningSession(db);
  if (!target) return null;
  const ts = nowISO(nowMs);
  endRow(db, target, nowMs, ts, explicitStatus);
  db.saveNow();
  return getSession(db, target.id, nowMs);
}

/** 标记完成（未开始也可直接标记完成；若正在计时则结束计时） */
function markComplete(db, sessionId, nowMs = Date.now()) {
  const s = db.get('SELECT * FROM study_sessions WHERE id = ?', [sessionId]);
  if (!s) throw new Error('学习区块不存在');
  const ts = nowISO(nowMs);
  endRow(db, s, nowMs, ts, 'completed');
  db.saveNow();
  return getSession(db, sessionId, nowMs);
}

function skipSession(db, sessionId, nowMs = Date.now()) {
  const s = db.get('SELECT * FROM study_sessions WHERE id = ?', [sessionId]);
  if (!s) throw new Error('学习区块不存在');
  const ts = nowISO(nowMs);
  const elapsed = effectiveElapsed(s, nowMs);
  db.run(
    "UPDATE study_sessions SET actual_seconds = ?, timer_running_since = NULL, end_time = CASE WHEN start_time IS NOT NULL OR ? > 0 THEN ? ELSE end_time END, status = 'skipped', updated_at = ? WHERE id = ?",
    [elapsed, elapsed, ts, ts, sessionId]
  );
  db.saveNow();
  return getSession(db, sessionId, nowMs);
}

/** 重置回未开始（已产生的时长保留在 actual_seconds 中不丢失，状态回到未开始） */
function resetToPending(db, sessionId, nowMs = Date.now()) {
  const s = db.get('SELECT * FROM study_sessions WHERE id = ?', [sessionId]);
  if (!s) throw new Error('学习区块不存在');
  const elapsed = effectiveElapsed(s, nowMs);
  db.run(
    "UPDATE study_sessions SET actual_seconds = ?, timer_running_since = NULL, status = 'pending', updated_at = ? WHERE id = ?",
    [elapsed, nowISO(nowMs), sessionId]
  );
  db.saveNow();
  return getSession(db, sessionId, nowMs);
}

/** 决定首页「当前应关注的区块」：优先正在计时 -> 时间轴落在区间内的未完成区块 -> 下一个未开始区块 */
function pickCurrentSession(sessions, nowMs) {
  const running = sessions.find((s) => s.isRunning);
  if (running) return running;

  const d = new Date(nowMs);
  const nowSecOfDay = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
  const secOf = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 3600 + m * 60;
  };

  const inWindow = sessions.find((s) => {
    if (!s.planned_start || ['completed', 'skipped'].includes(s.status)) return false;
    const st = secOf(s.planned_start);
    const en = s.plan_minutes ? st + s.plan_minutes * 60 : st + 1800;
    return nowSecOfDay >= st && nowSecOfDay < en;
  });
  if (inWindow) return inWindow;

  const next = sessions.find((s) => s.status === 'pending' && s.planned_start && secOf(s.planned_start) >= nowSecOfDay);
  if (next) return next;

  // 今天计划都结束了，返回最后一个非跳过区块或空
  const active = [...sessions].reverse().find((s) => s.status !== 'skipped');
  return active || null;
}

function getDayAndTimerState(db, date, nowMs = Date.now()) {
  const sessions = getDaySessionsSafe(db, date, nowMs);
  return {
    sessions,
    current: pickCurrentSession(sessions, nowMs),
    running: sessions.find((s) => s.isRunning) || null,
  };
}

function getDaySessionsSafe(db, date, nowMs) {
  ensureDay(db, date, nowMs);
  const blocksService = require('./blocks-service');
  return blocksService.getDaySessions(db, date, nowMs, false);
}

/**
 * 到点自动开始计时（供主进程每秒心跳调用；纯函数便于单元测试）。
 * 安全规则：
 * 1. 受设置项 auto_start_timer 控制（默认开启；显式为 false 时关闭）。
 * 2. 只对学习类区块（category 为 exam / final）生效；吃饭、休息、复盘（life）不自动计时。
 * 3. 只自动开始「从未开始过」的区块：status === 'pending' 且未在计时且 actual_seconds === 0。
 *    —— 手动暂停（paused）、结束（completed/overtime）、跳过（skipped）、补录过时长的一律不再自动开始。
 * 4. 若当前已有任何区块正在计时（timer_running_since 非空），绝不抢占、不切换。
 * 5. 触发时间窗口：当前时间落在 [planned_start, planned_start + plan_minutes*60) 内（无时长默认 30 分钟窗口）；
 *    若时间重叠，选「计划开始时间最晚（最接近现在）」的那个学习区块。
 * @returns {object|null} 成功启动后的会话对象，未触发返回 null
 */
function evaluateAutoStart(db, nowMs = Date.now()) {
  const settings = db.getAllSettings ? db.getAllSettings() : {};
  if (settings.auto_start_timer === false || settings.auto_start_timer === 0 || settings.auto_start_timer === 'false') {
    return null;
  }
  // 已有正在计时的区块：不抢占
  if (getRunningSession(db)) return null;

  const { todayStr } = require('../time-utils');
  const today = todayStr(nowMs);
  ensureDay(db, today, nowMs);
  const rows = db.all('SELECT * FROM study_sessions WHERE date = ?', [today]);

  const d = new Date(nowMs);
  const nowSec = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
  const toSec = (hhmm) => {
    const [h, m] = String(hhmm).split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return NaN;
    return h * 3600 + m * 60;
  };

  const candidates = rows.filter((s) => {
    if (s.category !== 'exam' && s.category !== 'final') return false;
    if (s.status !== 'pending') return false;
    if (s.timer_running_since !== null && s.timer_running_since !== undefined) return false;
    if (Number(s.actual_seconds || 0) !== 0) return false;
    if (!s.planned_start) return false;
    const st = toSec(s.planned_start);
    if (!Number.isFinite(st)) return false;
    const en = Math.min(86400, st + (s.plan_minutes ? Number(s.plan_minutes) * 60 : 1800));
    return nowSec >= st && nowSec < en;
  });

  if (!candidates.length) return null;
  // 计划开始时间最晚（离当前时刻最近）的优先
  candidates.sort((a, b) => toSec(b.planned_start) - toSec(a.planned_start));
  const chosen = candidates[0];
  return startTimer(db, chosen.id, nowMs, 'end');
}

module.exports = {
  startTimer,
  pauseTimer,
  stopTimer,
  markComplete,
  skipSession,
  resetToPending,
  getRunningSession,
  pickCurrentSession,
  getDayAndTimerState,
  evaluateAutoStart,
};
