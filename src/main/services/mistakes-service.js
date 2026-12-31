'use strict';

/**
 * 错题与错因记录服务（轻量版：表单 + 列表 + 搜索 + 筛选 + 1/3/7 天间隔复习）。
 */

const { todayStr, nowISO, addDays } = require('../time-utils');
const { safeParseJSON } = require('../database');

function parseIntervals(val) {
  if (Array.isArray(val)) {
    const arr = val.map(Number).filter((n) => Number.isFinite(n) && n > 0);
    return arr.length ? arr : [1, 3, 7];
  }
  if (typeof val === 'string' && val.trim()) {
    const trimmed = val.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parseIntervals(parsed);
      } catch (_) {}
    }
    const fromStr = trimmed.replace(/[\[\]]/g, '').split(/[,\s，、]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0);
    if (fromStr.length) return fromStr;
  }
  return [1, 3, 7];
}

function listMistakes(db, filter = {}, nowMs = Date.now()) {
  const today = todayStr(nowMs);
  const rows = db.all('SELECT * FROM mistakes ORDER BY next_review_date IS NULL ASC, next_review_date ASC, id DESC');
  const kw = String(filter.keyword || '').trim().toLowerCase();
  const chapterKw = String(filter.chapter || '').trim().toLowerCase();
  const subject = filter.subject && filter.subject !== 'all' ? filter.subject : null;

  return rows
    .map((m) => ({
      ...m,
      mastered: !!m.mastered,
      intervals: parseIntervals(m.intervals),
      isDue: !m.mastered && m.next_review_date && m.next_review_date <= today,
      isOverdue: !m.mastered && m.next_review_date && m.next_review_date < today,
    }))
    .filter((m) => {
      if (subject && m.subject !== subject) return false;
      if (filter.dueOnly && !m.isDue) return false;
      if (!filter.includeMastered && m.mastered) return false;
      if (chapterKw && !m.chapter.toLowerCase().includes(chapterKw)) return false;
      if (kw) {
        const hay = `${m.chapter} ${m.description} ${m.solution} ${m.subject}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
}

function saveMistake(db, input, nowMs = Date.now()) {
  const subject = String(input.subject || '').trim();
  const description = String(input.description || '').trim();
  if (!subject) throw new Error('请选择或填写科目');
  if (!description) throw new Error('请填写题目或错因描述');

  const ts = nowISO(nowMs);
  const id = input.id ? Number(input.id) : null;
  const existing = id ? db.get('SELECT * FROM mistakes WHERE id = ?', [id]) : null;
  const intervals = parseIntervals(input.intervals || (existing ? safeParseJSON(existing.intervals, [1, 3, 7]) : [1, 3, 7]));

  if (existing) {
    let nextReview = input.next_review_date !== undefined ? (input.next_review_date || null) : existing.next_review_date;
    db.run(
      `UPDATE mistakes SET date = ?, subject = ?, chapter = ?, description = ?, solution = ?, next_review_date = ?, intervals = ?, mastered = ?, updated_at = ? WHERE id = ?`,
      [
        input.date || existing.date,
        subject,
        String(input.chapter || ''),
        description,
        String(input.solution || ''),
        nextReview,
        JSON.stringify(intervals),
        input.mastered !== undefined ? (input.mastered ? 1 : 0) : existing.mastered,
        ts,
        existing.id,
      ]
    );
    db.saveNow();
    return db.get('SELECT * FROM mistakes WHERE id = ?', [existing.id]);
  }

  const date = input.date || todayStr(nowMs);
  const nextReview = input.next_review_date || addDays(date, intervals[0] || 1);
  const newId = db.insert(
    `INSERT INTO mistakes (date, subject, chapter, description, solution, review_count, next_review_date, intervals, mastered, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?)`,
    [date, subject, String(input.chapter || ''), description, String(input.solution || ''), nextReview, JSON.stringify(intervals), ts, ts]
  );
  db.saveNow();
  return db.get('SELECT * FROM mistakes WHERE id = ?', [newId]);
}

function reviewMistake(db, id, nowMs = Date.now()) {
  const m = db.get('SELECT * FROM mistakes WHERE id = ?', [id]);
  if (!m) throw new Error('错题记录不存在');
  const intervals = parseIntervals(safeParseJSON(m.intervals, [1, 3, 7]));
  const newCount = Number(m.review_count || 0) + 1;
  const interval = intervals[Math.min(newCount, intervals.length - 1)] || intervals[intervals.length - 1] || 7;
  const baseDate = todayStr(nowMs);
  const next = addDays(baseDate, interval);
  db.run(
    'UPDATE mistakes SET review_count = ?, next_review_date = ?, updated_at = ? WHERE id = ?',
    [newCount, next, nowISO(nowMs), id]
  );
  db.saveNow();
  return { ...db.get('SELECT * FROM mistakes WHERE id = ?', [id]), nextIntervalDays: interval };
}

function deleteMistake(db, id) {
  db.run('DELETE FROM mistakes WHERE id = ?', [id]);
  db.saveNow();
}

function getMistakeMeta(db, nowMs = Date.now()) {
  const today = todayStr(nowMs);
  const subjects = db.all('SELECT DISTINCT subject FROM mistakes ORDER BY subject').map((r) => r.subject);
  const dueCount = db.get('SELECT COUNT(*) AS c FROM mistakes WHERE mastered = 0 AND next_review_date IS NOT NULL AND next_review_date <= ?', [today]).c;
  const totalCount = db.get('SELECT COUNT(*) AS c FROM mistakes WHERE mastered = 0').c;
  return { subjects, dueCount, totalUnmastered: totalCount };
}

module.exports = {
  listMistakes,
  saveMistake,
  reviewMistake,
  deleteMistake,
  getMistakeMeta,
};
