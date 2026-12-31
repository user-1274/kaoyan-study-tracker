'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Database } = require('../src/main/database');
const blocksSvc = require('../src/main/services/blocks-service');
const timerSvc = require('../src/main/services/timer-service');

// 使用固定日期 2026-12-28（周一，工作日模板）避免真实日期影响
const DATE = '2026-12-28';
function msAt(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(`${DATE}T00:00:00`);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

async function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoyan-autostart-'));
  const db = await Database.open({ dataDir: dir });
  blocksSvc.ensureDay(db, DATE, msAt('08:00'));
  return { db, cleanup: () => { try { db.close(); } catch (_) {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} } };
}

test('自动开始计时：默认开启，到计划时间自动启动对应学习区块且幂等', async () => {
  const { db, cleanup } = await makeDb();
  try {
    // 默认模板英语二词汇 09:30 开始（category=exam）
    const before = timerSvc.evaluateAutoStart(db, msAt('09:29'));
    assert.equal(before, null, '09:29 尚未到点不应触发');

    const started = timerSvc.evaluateAutoStart(db, msAt('09:30'));
    assert.ok(started, '09:30 应自动开始学习区块');
    assert.equal(started.block_name, '英语二词汇');
    assert.equal(started.status, 'running');
    assert.ok(started.timer_running_since !== null);

    const again = timerSvc.evaluateAutoStart(db, msAt('09:31'));
    assert.equal(again, null, '已在计时，下一秒不应重复触发');
  } finally { cleanup(); }
});

test('自动开始计时：吃饭/休息/复盘（life 类）不自动开始，但学习类（final 期末复习）自动开始', async () => {
  const { db, cleanup } = await makeDb();
  try {
    // 11:30 午饭午休（life）-> 不触发
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('11:45')), null);
    // 15:35 休息（life）-> 不触发
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('15:35')), null);
    // 13:40 期末复习（final，13:30-15:30）-> 触发
    const s = timerSvc.evaluateAutoStart(db, msAt('13:40'));
    assert.ok(s);
    assert.equal(s.block_name, '期末复习（阶段性）');

    // 21:55 每日复盘（life）-> 不触发
    timerSvc.pauseTimer(db, msAt('13:50'), s.id);
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('21:56')), null);
  } finally { cleanup(); }
});

test('自动开始计时：手动暂停/结束/跳过/补录后的区块绝不自动重启', async () => {
  const { db, cleanup } = await makeDb();
  try {
    // 1. 手动暂停：408 16:00-18:00
    let s = timerSvc.evaluateAutoStart(db, msAt('16:00'));
    assert.ok(s && s.block_name === '408');
    timerSvc.pauseTimer(db, msAt('16:15'), s.id);
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('16:16')), null, '手动暂停后不可自动重启');
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('17:00')), null, '暂停后整天内都不可自动重启该区块');

    // 2. 已手动结束/完成的区块不会触发（18:45 数学二手动标记跳过）
    const math = db.get("SELECT * FROM study_sessions WHERE date = ? AND block_name = '数学二'", [DATE]);
    timerSvc.skipSession(db, math.id, msAt('18:45'));
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('19:00')), null, '跳过后不可自动开始');

    // 3. 补录过时长（actual_seconds > 0）的未开始区块不触发
    const engNight = db.get("SELECT * FROM study_sessions WHERE date = ? AND block_name = '英语二'", [DATE]);
    db.run("UPDATE study_sessions SET actual_seconds = 600, is_manual = 1 WHERE id = ?", [engNight.id]);
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('21:00')), null, '已补录时长的区块不可自动开始');
  } finally { cleanup(); }
});

test('自动开始计时：已有其它区块正在计时时绝不抢占当前计时', async () => {
  const { db, cleanup } = await makeDb();
  try {
    // 09:30 英语词汇开始计时
    const vocab = timerSvc.evaluateAutoStart(db, msAt('09:30'));
    assert.ok(vocab);
    // 到 13:30 期末复习时间，但词汇一直在手动延长计时（未结束）-> 不抢占
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('13:35')), null);
    const running = timerSvc.getRunningSession(db);
    assert.equal(running.id, vocab.id, '仍在运行原来的计时器');
    assert.equal(running.timer_running_since, vocab.timer_running_since, '原计时器起始锚点未被篡改');
  } finally { cleanup(); }
});

test('自动开始计时：设置关闭后不触发，重新开启后恢复；软件重启（重新打开数据库）状态不丢', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoyan-autostart-db-'));
  try {
    let db = await Database.open({ dataDir: dir });
    blocksSvc.ensureDay(db, DATE, msAt('08:00'));
    db.updateSettings({ auto_start_timer: false });
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('09:30')), null, '开关关闭时不触发');
    assert.equal(db.get("SELECT status FROM study_sessions WHERE date = ? AND planned_start = '09:30'", [DATE]).status, 'pending');

    db.updateSettings({ auto_start_timer: true });
    db.close();

    // 模拟软件重启后重新打开数据库：09:31 打开，仍处于 09:30-11:30 计划窗口内 -> 自动开始
    db = await Database.open({ dataDir: dir });
    const s = timerSvc.evaluateAutoStart(db, msAt('09:31'));
    assert.ok(s && s.block_name === '英语二词汇');
    db.saveNow();
    db.close();

    db = await Database.open({ dataDir: dir });
    const running = timerSvc.getRunningSession(db);
    assert.ok(running, '重启后自动开始的计时仍在运行');
    // 再次运行自动开始检查幂等
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('09:32')), null);
    db.close();
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('自动开始计时：时间窗口结束后不补触发（如 11:35 打开已不属于词汇 09:30-11:30 窗口？窗口内触发，超过计划结束不触发）', async () => {
  const { db, cleanup } = await makeDb();
  try {
    // 自定义一个 plan_minutes=60 的学习区块（比如 08:00-09:00）验证超过计划结束不触发
    const b = blocksSvc.createBlock ? blocksSvc.createBlock(db, { template: 'weekday', name: '早读测试', subject: '英语二', category: 'exam', start_time: '07:00', plan_minutes: 30 }) : null;
    void b;
    // 直接用现有英语词汇窗口：09:30 计划开始，plan_minutes=120 -> 11:29:59 内有效，11:30 已属下一生活区块窗口，不在词汇窗口内
    // 09:30-11:30 窗口外（11:31）若词汇还是 pending：看是否有其它学习区块在窗口内，11:31 处于午饭 life 区间 -> 返回 null
    assert.equal(timerSvc.evaluateAutoStart(db, msAt('11:31')), null);
  } finally { cleanup(); }
});
