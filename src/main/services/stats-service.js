'use strict';

/**
 * 统计与打卡服务（只读本地 study_sessions / checkins，不上传任何数据）。
 * 口径说明：
 * - 学习总时长 studySeconds = category ∈ ('exam', 'final') 的实际有效时长之和（吃饭/午休/纯休息等 life 不计入学习时长）。
 * - 考研净学习 examSeconds = category = 'exam'（数学二、408、英语二等考研科目）的时长。
 * - 期末复习 finalSeconds = category = 'final' 的时长。
 */

const {
  todayStr, nowISO, startOfWeek, endOfWeek, startOfMonth, endOfMonth, addDays,
} = require('../time-utils');
const { effectiveElapsed } = require('./blocks-service');
const { SUBJECT_COLORS } = require('../defaults');

function computeRangeStats(db, fromDate, toDate, nowMs = Date.now()) {
  const rows = db.all('SELECT * FROM study_sessions WHERE date >= ? AND date <= ?', [fromDate, toDate]);
  let studySeconds = 0;
  let examSeconds = 0;
  let finalSeconds = 0;
  let lifeSeconds = 0;
  let manualSeconds = 0;
  let completedCount = 0;
  let skippedCount = 0;
  let overtimeCount = 0;
  let totalCount = rows.length;
  const subjectMap = {};

  for (const s of rows) {
    const sec = effectiveElapsed(s, nowMs);
    if (s.category === 'exam') {
      examSeconds += sec;
      studySeconds += sec;
      if (sec > 0) subjectMap[s.subject] = (subjectMap[s.subject] || 0) + sec;
    } else if (s.category === 'final') {
      finalSeconds += sec;
      studySeconds += sec;
      if (sec > 0) subjectMap[s.subject] = (subjectMap[s.subject] || 0) + sec;
    } else {
      lifeSeconds += sec;
    }
    if (s.is_manual) manualSeconds += sec;
    if (s.status === 'completed') completedCount++;
    if (s.status === 'skipped') skippedCount++;
    if (s.status === 'overtime' || (s.plan_minutes && sec > Number(s.plan_minutes) * 60)) overtimeCount++;
  }

  const completionRate = totalCount > 0 ? completedCount / totalCount : 0;
  return {
    fromDate,
    toDate,
    studySeconds,
    examSeconds,
    finalSeconds,
    lifeSeconds,
    manualSeconds,
    completedCount,
    skippedCount,
    overtimeCount,
    totalCount,
    completionRate,
    subjectMap,
  };
}

function getSubjectBreakdown(db, range = 'week', nowMs = Date.now()) {
  const today = todayStr(nowMs);
  let from = today;
  let to = today;
  if (range === 'week') { from = startOfWeek(today); to = today; }
  else if (range === 'month') { from = startOfMonth(today); to = today; }
  else if (range === '30d') { from = addDays(today, -29); to = today; }
  else if (range === 'all') { from = '2000-01-01'; to = today; }

  const st = computeRangeStats(db, from, to, nowMs);
  const total = Object.values(st.subjectMap).reduce((a, b) => a + b, 0);
  const list = Object.entries(st.subjectMap)
    .map(([subject, seconds]) => ({
      subject,
      seconds,
      percentage: total > 0 ? (seconds / total) * 100 : 0,
      color: SUBJECT_COLORS[subject] || '#a855f7',
    }))
    .sort((a, b) => b.seconds - a.seconds);
  return { fromDate: from, toDate: to, totalSeconds: total, items: list };
}

function getTrend30d(db, nowMs = Date.now()) {
  const today = todayStr(nowMs);
  const start = addDays(today, -29);
  const rows = db.all(
    "SELECT date, category, actual_seconds, timer_running_since, plan_minutes FROM study_sessions WHERE date >= ? AND date <= ?",
    [start, today]
  );
  const byDate = {};
  for (let i = 0; i < 30; i++) byDate[addDays(start, i)] = { exam: 0, study: 0 };
  for (const r of rows) {
    if (!byDate[r.date]) continue;
    const sec = effectiveElapsed(r, nowMs);
    if (r.category === 'exam') {
      byDate[r.date].exam += sec;
      byDate[r.date].study += sec;
    } else if (r.category === 'final') {
      byDate[r.date].study += sec;
    }
  }
  const settings = db.getAllSettings();
  const goalExamSec = Number(settings.daily_goal_exam_hours || 5) * 3600;
  const goalTotalSec = Number(settings.daily_goal_total_hours || 7.5) * 3600;
  return Object.entries(byDate).map(([date, v]) => ({
    date,
    label: date.slice(5),
    examSeconds: v.exam,
    studySeconds: v.study,
    examHours: Number((v.exam / 3600).toFixed(2)),
    studyHours: Number((v.study / 3600).toFixed(2)),
    goalExamSec,
    goalTotalSec,
  }));
}

function getOvertimeRanking(db, fromDate, toDate, nowMs = Date.now()) {
  const rows = db.all('SELECT * FROM study_sessions WHERE date >= ? AND date <= ?', [fromDate, toDate]);
  const map = {};
  for (const s of rows) {
    const sec = effectiveElapsed(s, nowMs);
    if (s.status === 'overtime' || (s.plan_minutes && sec > Number(s.plan_minutes) * 60)) {
      const key = s.block_name;
      if (!map[key]) map[key] = { blockName: key, count: 0, overtimeSeconds: 0 };
      map[key].count++;
      map[key].overtimeSeconds += s.plan_minutes ? Math.max(0, sec - s.plan_minutes * 60) : sec;
    }
  }
  return Object.values(map).sort((a, b) => b.count - a.count).slice(0, 8);
}

function getStatsOverview(db, nowMs = Date.now()) {
  const today = todayStr(nowMs);
  const settings = db.getAllSettings();
  const todayStats = computeRangeStats(db, today, today, nowMs);
  const weekStats = computeRangeStats(db, startOfWeek(today), endOfWeek(today), nowMs);
  const monthStats = computeRangeStats(db, startOfMonth(today), endOfMonth(today), nowMs);

  const goalExamSec = Number(settings.daily_goal_exam_hours || 5) * 3600;
  const goalTotalSec = Number(settings.daily_goal_total_hours || 7.5) * 3600;

  return {
    today: todayStats,
    week: weekStats,
    month: monthStats,
    goal: {
      examGoalSeconds: goalExamSec,
      totalGoalSeconds: goalTotalSec,
      examPercent: goalExamSec > 0 ? Math.min(100, (todayStats.examSeconds / goalExamSec) * 100) : 0,
      totalPercent: goalTotalSec > 0 ? Math.min(100, (todayStats.studySeconds / goalTotalSec) * 100) : 0,
      examAchieved: goalExamSec > 0 && todayStats.examSeconds >= goalExamSec,
      totalAchieved: goalTotalSec > 0 && todayStats.studySeconds >= goalTotalSec,
    },
    breakdown: {
      today: getSubjectBreakdown(db, 'today', nowMs),
      week: getSubjectBreakdown(db, 'week', nowMs),
      month: getSubjectBreakdown(db, 'month', nowMs),
      '30d': getSubjectBreakdown(db, '30d', nowMs),
    },
    trend30d: getTrend30d(db, nowMs),
    overtimeMonth: getOvertimeRanking(db, startOfMonth(today), endOfMonth(today), nowMs),
    generatedAt: nowMs,
  };
}

function computeStreak(db, nowMs = Date.now()) {
  const rows = db.all('SELECT date FROM checkins');
  const set = new Set(rows.map((r) => r.date));
  const today = todayStr(nowMs);
  const checkedToday = set.has(today);

  let cursor = checkedToday ? today : addDays(today, -1);
  let streak = 0;
  while (set.has(cursor)) {
    streak++;
    cursor = addDays(cursor, -1);
  }

  const sorted = [...set].sort();
  let longest = 0;
  let cur = 0;
  let prev = null;
  for (const d of sorted) {
    if (prev && addDays(prev, 1) === d) cur++;
    else cur = 1;
    longest = Math.max(longest, cur);
    prev = d;
  }

  return {
    streak,
    longestStreak: longest,
    checkedToday,
    totalCheckins: set.size,
  };
}

function heatLevel(studySeconds, goalTotalSec) {
  if (studySeconds <= 0) return 0;
  const ratio = goalTotalSec > 0 ? studySeconds / goalTotalSec : 0;
  if (ratio < 0.3) return 1;
  if (ratio < 0.6) return 2;
  if (ratio < 1) return 3;
  return 4;
}

function getMonthCalendar(db, year, month, nowMs = Date.now()) {
  const y = Number(year);
  const m = Number(month);
  const first = `${y}-${String(m).padStart(2, '0')}-01`;
  const startDow = (new Date(y, m - 1, 1).getDay() + 6) % 7; // 周一=0
  const daysInMonth = new Date(y, m, 0).getDate();
  const last = `${y}-${String(m).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;
  const today = todayStr(nowMs);
  const settings = db.getAllSettings();
  const goalTotalSec = Number(settings.daily_goal_total_hours || 7.5) * 3600;

  const sessRows = db.all('SELECT * FROM study_sessions WHERE date >= ? AND date <= ?', [first, last]);
  const secByDate = {};
  const examByDate = {};
  for (const s of sessRows) {
    const sec = effectiveElapsed(s, nowMs);
    if (s.category === 'exam') {
      secByDate[s.date] = (secByDate[s.date] || 0) + sec;
      examByDate[s.date] = (examByDate[s.date] || 0) + sec;
    } else if (s.category === 'final') {
      secByDate[s.date] = (secByDate[s.date] || 0) + sec;
    }
  }
  const checkinRows = db.all('SELECT date, total_seconds FROM checkins WHERE date >= ? AND date <= ?', [first, last]);
  const checkinSet = new Set(checkinRows.map((r) => r.date));
  const checkinSecByDate = {};
  for (const r of checkinRows) checkinSecByDate[r.date] = Number(r.total_seconds || 0);

  const cells = [];
  for (let i = 0; i < startDow; i++) cells.push({ date: '', day: null, inMonth: false, level: 0, hasCheckin: false });
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const studySec = Math.max(secByDate[date] || 0, checkinSecByDate[date] || 0);
    cells.push({
      date,
      day: d,
      inMonth: true,
      isToday: date === today,
      isFuture: date > today,
      studySeconds: studySec,
      examSeconds: examByDate[date] || 0,
      level: date > today ? 0 : heatLevel(studySec, goalTotalSec),
      hasCheckin: checkinSet.has(date),
    });
  }
  while (cells.length % 7 !== 0) cells.push({ date: '', day: null, inMonth: false, level: 0, hasCheckin: false });

  return { year: y, month: m, cells };
}

function prefillCheckin(db, date, nowMs = Date.now()) {
  const st = computeRangeStats(db, date, date, nowMs);
  const mCount = db.get('SELECT COUNT(*) AS c FROM mistakes WHERE date = ?', [date]).c;
  return {
    date,
    total_seconds: st.studySeconds,
    exam_seconds: st.examSeconds,
    completion_rate: st.completionRate,
    completed_blocks: st.completedCount,
    total_blocks: st.totalCount,
    mistake_count: mCount,
  };
}

function getCheckin(db, date, nowMs = Date.now()) {
  const row = db.get('SELECT * FROM checkins WHERE date = ?', [date]);
  const prefill = prefillCheckin(db, date, nowMs);
  const streak = computeStreak(db, nowMs);
  return {
    checkin: row ? { ...row, is_manual: !!row.is_manual } : null,
    prefill: { ...prefill, isManualDate: date < todayStr(nowMs) },
    streak,
  };
}

function saveCheckin(db, input, nowMs = Date.now()) {
  const date = input.date;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式不正确（YYYY-MM-DD）');
  const prefill = prefillCheckin(db, date, nowMs);
  const ts = nowISO(nowMs);
  const isPast = date < todayStr(nowMs);
  const isManual = input.is_manual !== undefined ? (input.is_manual ? 1 : 0) : (isPast ? 1 : 0);

  db.run(
    `INSERT OR REPLACE INTO checkins
     (date, total_seconds, exam_seconds, completion_rate, completed_blocks, total_blocks, mistake_count, unfinished_reason, gains, tomorrow_first_task, note, is_manual, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT created_at FROM checkins WHERE date = ?), ?), ?)`,
    [
      date,
      input.total_seconds !== undefined ? Math.max(0, Math.round(Number(input.total_seconds) || 0)) : prefill.total_seconds,
      input.exam_seconds !== undefined ? Math.max(0, Math.round(Number(input.exam_seconds) || 0)) : prefill.exam_seconds,
      input.completion_rate !== undefined ? Math.max(0, Math.min(1, Number(input.completion_rate) || 0)) : prefill.completion_rate,
      input.completed_blocks !== undefined ? Math.max(0, Number(input.completed_blocks) || 0) : prefill.completed_blocks,
      input.total_blocks !== undefined ? Math.max(0, Number(input.total_blocks) || 0) : prefill.total_blocks,
      input.mistake_count !== undefined ? Math.max(0, Math.round(Number(input.mistake_count) || 0)) : prefill.mistake_count,
      String(input.unfinished_reason || ''),
      String(input.gains || ''),
      String(input.tomorrow_first_task || ''),
      String(input.note || ''),
      isManual,
      date,
      ts,
      ts,
    ]
  );
  db.saveNow();
  return getCheckin(db, date, nowMs);
}

function deleteCheckin(db, date) {
  db.run('DELETE FROM checkins WHERE date = ?', [date]);
  db.saveNow();
}

module.exports = {
  computeRangeStats,
  getSubjectBreakdown,
  getTrend30d,
  getStatsOverview,
  computeStreak,
  getMonthCalendar,
  getCheckin,
  saveCheckin,
  deleteCheckin,
  prefillCheckin,
};
