'use strict';

/**
 * 提醒引擎（在主进程每秒执行一次，与渲染窗口是否可见无关）：
 * 支持三类触发：
 *   1. 区块开始 / 结束（按计划表 wall-clock）
 *   2. 已进行到指定分钟（按实际计时器经过时间，暂停不计）
 *   3. 剩余指定分钟（按计划时长 - 实际计时经过时间）
 *   附加：固定时刻提醒（如 09:30 / 13:20 / 23:45）、倒计时归零完成提醒。
 * 去重：所有触发记录写入 reminder_log（fire_key UNIQUE），同一提醒终身只触发一次（跨重启有效）。
 */

const { todayStr, nowISO, hhmmToMinutes, formatDuration } = require('../time-utils');
const { safeParseJSON } = require('../database');
const { ensureDay, effectiveElapsed } = require('./blocks-service');

function isDndActive(settings, nowMs = Date.now()) {
  if (!settings || !settings.dnd_enabled) return false;
  const start = hhmmToMinutes(settings.dnd_start || '');
  const end = hhmmToMinutes(settings.dnd_end || '');
  if (start === null || end === null || start === end) return false;
  const d = new Date(nowMs);
  const now = d.getHours() * 60 + d.getMinutes();
  if (start < end) return now >= start && now < end;
  return now >= start || now < end;
}

function logAndCollect(db, events, item) {
  const exists = db.get('SELECT id FROM reminder_log WHERE fire_key = ?', [item.fireKey]);
  if (exists) return false;
  const ts = nowISO(item.nowMs);
  db.run(
    'INSERT OR IGNORE INTO reminder_log (fire_key, title, body, kind, date, fired_at) VALUES (?, ?, ?, ?, ?, ?)',
    [item.fireKey, item.title, item.body, item.kind, item.date, ts]
  );
  const inserted = db.get('SELECT id FROM reminder_log WHERE fire_key = ?', [item.fireKey]);
  events.push({
    id: inserted ? inserted.id : Date.now() + Math.random(),
    fireKey: item.fireKey,
    kind: item.kind,
    title: item.title,
    body: item.body,
    sessionId: item.sessionId || null,
    date: item.date,
    firedAt: ts,
    ts: item.nowMs,
    bypassDnd: !!item.bypassDnd,
    forceModal: !!item.forceModal,
  });
  return true;
}

function getEffectiveRules(db, s) {
  const own = safeParseJSON(s.reminders, []);
  if (Array.isArray(own) && own.length) return own;
  if (s.block_id) {
    const b = db.get('SELECT reminders FROM blocks WHERE id = ?', [s.block_id]);
    if (b) return safeParseJSON(b.reminders, []);
  }
  return [];
}

/** 每秒调用一次，返回本次新触发的提醒事件列表 */
function evaluateReminders(db, nowMs = Date.now()) {
  const events = [];
  const today = todayStr(nowMs);
  const nowDate = new Date(nowMs);
  const nowMinOfDay = nowDate.getHours() * 60 + nowDate.getMinutes();

  db.transaction(() => {
    // 1. 计时器驱动的分段提醒（正在计时区块；跨午夜也继续按实际计时判定）
    const runningRows = db.all('SELECT * FROM study_sessions WHERE timer_running_since IS NOT NULL');
    for (const s of runningRows) {
      const elapsed = effectiveElapsed(s, nowMs);
      const rules = getEffectiveRules(db, s);
      for (const r of rules) {
        if (!r || r.enabled === false) continue;
        if (r.type === 'elapsed' && elapsed >= Number(r.value) * 60) {
          logAndCollect(db, events, {
            fireKey: `timer:${s.id}:${r.id}`,
            kind: 'elapsed',
            title: `${s.block_name} · 分段提醒`,
            body: r.message || `已进行 ${r.value} 分钟`,
            sessionId: s.id,
            date: today,
            nowMs,
          });
        } else if (r.type === 'remaining' && s.plan_minutes && Number(r.value) < Number(s.plan_minutes)) {
          const remainingSec = Number(s.plan_minutes) * 60 - elapsed;
          if (remainingSec <= Number(r.value) * 60) {
            logAndCollect(db, events, {
              fireKey: `timer:${s.id}:${r.id}`,
              kind: 'remaining',
              title: `${s.block_name} · 收尾提醒`,
              body: r.message || `剩余 ${r.value} 分钟`,
              sessionId: s.id,
              date: today,
              nowMs,
            });
          }
        }
      }

      // 倒计时结束完成提示（只提示一次，之后继续正计时显示已超时）
      if (s.plan_minutes && !s.finish_notified) {
        const planSec = Number(s.plan_minutes) * 60;
        if (elapsed >= planSec) {
          const fired = logAndCollect(db, events, {
            fireKey: `timer:${s.id}:finish`,
            kind: 'finish',
            title: `✅ ${s.block_name} 计划时长已完成`,
            body: `本区块计划 ${s.plan_minutes} 分钟（已投入 ${formatDuration(elapsed)}），可点击「结束并记录」或继续巩固。`,
            sessionId: s.id,
            date: today,
            nowMs,
            forceModal: true,
          });
          db.run('UPDATE study_sessions SET finish_notified = 1, updated_at = ? WHERE id = ?', [nowISO(nowMs), s.id]);
          if (fired) events[events.length - 1].planCompleted = true;
        }
      }
    }

    // 2. 时间表 wall-clock 提醒（区块开始 / 结束 / 固定时刻）
    ensureDay(db, today, nowMs);
    const todaySessions = db.all('SELECT * FROM study_sessions WHERE date = ?', [today]);
    const dayBase = new Date(`${today}T00:00:00`).getTime();

    for (const s of todaySessions) {
      const activeStatus = !['completed', 'skipped'].includes(s.status);

      // 2.1 区块开始提醒：到点且尚未启动过计时（容忍迟到 3 小时内补提醒，避免深夜打开补弹早上的提醒）
      if (activeStatus && s.planned_start && !s.start_time && s.timer_running_since === null) {
        const startMin = hhmmToMinutes(s.planned_start);
        if (startMin !== null) {
          const diff = nowMinOfDay - startMin;
          if (diff >= 0 && diff <= 180) {
            logAndCollect(db, events, {
              fireKey: `sched:${today}:${s.id}:start`,
              kind: 'start',
              title: `⏰ 该开始「${s.block_name}」了`,
              body: `${s.planned_start} 计划开始${s.plan_minutes ? `（${s.plan_minutes} 分钟）` : ''} · 科目：${s.subject}。打开首页点击「开始 ${s.block_name}」即可计时。`,
              sessionId: s.id,
              date: today,
              nowMs,
            });
          }
        }
      }

      // 2.2 区块结束提醒：计划结束时间到（未完成/未跳过）
      if (activeStatus && s.planned_start && s.plan_minutes) {
        const startMs = dayBase + hhmmToMinutes(s.planned_start) * 60000;
        const endMs = startMs + Number(s.plan_minutes) * 60000;
        if (nowMs >= endMs && nowMs - endMs <= 4 * 3600 * 1000) {
          logAndCollect(db, events, {
            fireKey: `sched:${today}:${s.id}:end`,
            kind: 'end',
            title: `「${s.block_name}」计划时间已到`,
            body: `计划时段已结束。若正在计时且已完成任务，请点击「结束并记录」；若还在收尾可继续。`,
            sessionId: s.id,
            date: today,
            nowMs,
          });
        }
      }

      // 2.3 固定时刻提醒（clock 类型规则，如 09:30、13:20、23:45 睡觉提醒）
      const rules = getEffectiveRules(db, s);
      for (const r of rules) {
        if (!r || r.enabled === false || r.type !== 'clock') continue;
        const cm = hhmmToMinutes(String(r.value));
        if (cm === null) continue;
        const fireMs = dayBase + cm * 60000;
        if (nowMs >= fireMs && nowMs - fireMs <= 6 * 3600 * 1000) {
          logAndCollect(db, events, {
            fireKey: `sched:${today}:${s.id}:clock:${r.id}`,
            kind: 'clock',
            title: `🔔 ${s.name || s.block_name}提醒`,
            body: r.message || `${r.value} 提醒`,
            sessionId: s.id,
            date: today,
            nowMs,
          });
        }
      }
    }
  });

  if (events.length) db.saveNow();
  return events;
}

function fireTestReminder(db, nowMs = Date.now(), customText = '') {
  const events = [];
  const event = logAndCollect(db, events, {
    fireKey: `test:${nowMs}:${Math.random().toString(36).slice(2, 6)}`,
    kind: 'test',
    title: '🔔 测试通知：考研学习进度助手',
    body: customText || `这是一条测试提醒。如果你在 Windows 右下角看到了系统通知，说明桌面通知工作正常。（${nowISO(nowMs)}）`,
    date: todayStr(nowMs),
    nowMs,
    bypassDnd: true,
  }) ? events[0] : null;
  db.saveNow();
  return event;
}

function getNotificationHistory(db, date = null, limit = 60) {
  const rows = date
    ? db.all('SELECT * FROM reminder_log WHERE date = ? ORDER BY id DESC LIMIT ?', [date, limit])
    : db.all('SELECT * FROM reminder_log ORDER BY id DESC LIMIT ?', [limit]);
  return rows;
}

module.exports = {
  isDndActive,
  evaluateReminders,
  fireTestReminder,
  getNotificationHistory,
};
