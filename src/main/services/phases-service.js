'use strict';

/**
 * 考研阶段计划与里程碑服务。
 */

const { todayStr } = require('../time-utils');

function listPhases(db, nowMs = Date.now()) {
  const phases = db.all('SELECT * FROM phases ORDER BY sort_order ASC, start_date ASC');
  const today = todayStr(nowMs);
  return phases.map((p) => {
    const milestones = db.all('SELECT * FROM milestones WHERE phase_id = ? ORDER BY sort_order ASC, id ASC', [p.id])
      .map((m) => ({ ...m, completed: !!m.completed }));
    const done = milestones.filter((m) => m.completed).length;
    return {
      ...p,
      milestones,
      milestoneDone: done,
      milestoneTotal: milestones.length,
      progress: milestones.length ? (done / milestones.length) * 100 : 0,
      isCurrent: p.start_date && p.end_date && today >= p.start_date && today <= p.end_date,
    };
  });
}

function savePhase(db, input) {
  const name = String(input.name || '').trim();
  if (!name) throw new Error('阶段名称不能为空');
  const id = input.id || `ph_${Date.now().toString(36)}`;
  const existing = db.get('SELECT * FROM phases WHERE id = ?', [id]);
  const sortOrder = input.sort_order !== undefined && input.sort_order !== null
    ? Number(input.sort_order)
    : (existing ? existing.sort_order : (db.get('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM phases').n));

  db.run(
    'INSERT OR REPLACE INTO phases (id, name, start_date, end_date, goal, color, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [
      id,
      name,
      String(input.start_date ?? (existing ? existing.start_date : '')),
      String(input.end_date ?? (existing ? existing.end_date : '')),
      String(input.goal ?? (existing ? existing.goal : '')),
      input.color || (existing ? existing.color : '#3b82f6'),
      sortOrder,
    ]
  );
  db.saveNow();
  return listPhases(db).find((p) => p.id === id);
}

function deletePhase(db, id) {
  db.transaction(() => {
    db.run('DELETE FROM milestones WHERE phase_id = ?', [id]);
    db.run('DELETE FROM phases WHERE id = ?', [id]);
  });
  db.saveNow();
}

function saveMilestone(db, input) {
  const content = String(input.content || '').trim();
  if (!content) throw new Error('里程碑内容不能为空');
  if (input.id) {
    db.run('UPDATE milestones SET content = ?, completed = ? WHERE id = ?', [content, input.completed ? 1 : 0, input.id]);
    db.saveNow();
    return input.id;
  }
  const max = db.get('SELECT COALESCE(MAX(sort_order), -1) AS m FROM milestones WHERE phase_id = ?', [input.phase_id]).m;
  const id = db.insert('INSERT INTO milestones (phase_id, content, completed, sort_order) VALUES (?, ?, ?, ?)', [input.phase_id, content, input.completed ? 1 : 0, max + 1]);
  db.saveNow();
  return id;
}

function toggleMilestone(db, id, completed) {
  db.run('UPDATE milestones SET completed = ? WHERE id = ?', [completed ? 1 : 0, id]);
  db.saveNow();
}

function deleteMilestone(db, id) {
  db.run('DELETE FROM milestones WHERE id = ?', [id]);
  db.saveNow();
}

function resetDefaultPhases(db) {
  db.transaction(() => {
    db.run('DELETE FROM milestones');
    db.run('DELETE FROM phases');
    db.seedDefaultPhases();
  });
  db.saveNow();
}

module.exports = {
  listPhases,
  savePhase,
  deletePhase,
  saveMilestone,
  toggleMilestone,
  deleteMilestone,
  resetDefaultPhases,
};
