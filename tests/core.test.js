'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Database, SCHEMA_VERSION } = require('../src/main/database');
const blocksSvc = require('../src/main/services/blocks-service');
const timerSvc = require('../src/main/services/timer-service');
const reminderSvc = require('../src/main/services/reminder-engine');
const statsSvc = require('../src/main/services/stats-service');
const mistakesSvc = require('../src/main/services/mistakes-service');
const phasesSvc = require('../src/main/services/phases-service');
const backupSvc = require('../src/main/services/backup-service');
const tu = require('../src/main/time-utils');

// 固定参考时间：2026-12-28 是周一，09:00 开始（本地时区）
function msAt(dateStr, hhmm) {
  return new Date(`${dateStr}T${hhmm}:00`).getTime();
}

const tmpDirs = [];
async function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ky-test-'));
  tmpDirs.push(dir);
  const db = await Database.open({ dataDir: dir });
  return { db, dir };
}

test.after(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
});

test('默认时间表：工作日/周末模板预置与验收表一致，支持模板切换', async () => {
  const { db } = await makeDb();
  try {
    const wd = blocksSvc.listBlocks(db, 'weekday');
    assert.equal(wd.length, 12);
    assert.equal(wd[1].name, '英语二词汇');
    assert.equal(wd[1].start_time, '09:30');
    assert.equal(wd[1].plan_minutes, 120);
    const vocabRules = wd[1].reminders;
    assert.ok(vocabRules.some((r) => r.type === 'elapsed' && r.value === 60));
    assert.ok(vocabRules.some((r) => r.type === 'remaining' && r.value === 30));

    const cs = wd.find((b) => b.key === undefined && b.tpl_key === 'cs408');
    assert.deepEqual(cs.steps, ['看课 70 分钟（现阶段：数据结构）', '动手写代码/画结构 30 分钟', '做题对答案、记录错因 20 分钟']);

    // 2026-12-28 周一 => weekday；2026-12-26 周六 => weekend
    const monSessions = blocksSvc.getDaySessions(db, '2026-12-28', msAt('2026-12-28', '08:00'));
    assert.equal(monSessions.length, 12);
    assert.equal(monSessions[0].block_name, '起床洗漱');
    assert.equal(monSessions[11].block_name, '自由/洗漱');
    assert.equal(tu.templateTypeForDate('2026-12-28'), 'weekday');
    assert.equal(tu.templateTypeForDate('2026-12-26'), 'weekend');

    // 两套模板默认相同，周末独立修改不影响工作日
    blocksSvc.saveBlock(db, { ...blocksSvc.listBlocks(db, 'weekend')[5], name: '周末408强化' });
    assert.equal(blocksSvc.listBlocks(db, 'weekday')[5].name, '408');

    // 关闭睡觉提醒
    assert.equal(blocksSvc.getSleepReminderEnabled(db), true);
    blocksSvc.setSleepReminderEnabled(db, false);
    assert.equal(blocksSvc.getSleepReminderEnabled(db), false);
  } finally { db.close(); }
});

test('计时器：开始/暂停/继续/结束/跳过、超时状态与重启不丢失', async () => {
  const { db, dir } = await makeDb();
  const t0 = msAt('2026-12-28', '16:00');
  let cs;
  try {
    const day = blocksSvc.getDaySessions(db, '2026-12-28', t0);
    cs = day.find((s) => s.block_name === '408');
    assert.equal(cs.status, 'pending');
    assert.equal(cs.planned_end, '18:00');

    // 开始
    timerSvc.startTimer(db, cs.id, t0);
    let s = blocksSvc.getSession(db, cs.id, t0 + 10 * 60000);
    assert.equal(s.status, 'running');
    assert.equal(s.elapsedSeconds, 600);

    // 暂停 20 分钟，期间不计入
    timerSvc.pauseTimer(db, t0 + 10 * 60000, cs.id);
    s = blocksSvc.getSession(db, cs.id, t0 + 30 * 60000);
    assert.equal(s.status, 'paused');
    assert.equal(s.elapsedSeconds, 600);

    // 继续 15 分钟 => 累计 25 分钟
    timerSvc.startTimer(db, cs.id, t0 + 30 * 60000);
    s = blocksSvc.getSession(db, cs.id, t0 + 45 * 60000);
    assert.equal(s.elapsedSeconds, 25 * 60);

    // 重启进程（关闭数据库并重新打开文件），计时仍在精确推进
    db.close();
    const db2 = await Database.open({ dataDir: dir });
    try {
      s = blocksSvc.getSession(db2, cs.id, t0 + 55 * 60000);
      assert.equal(s.status, 'running');
      assert.equal(s.elapsedSeconds, 35 * 60);

      // 结束并记录（未超时 -> completed）
      timerSvc.stopTimer(db2, t0 + 55 * 60000, cs.id);
      s = blocksSvc.getSession(db2, cs.id, t0 + 55 * 60000);
      assert.equal(s.status, 'completed');
      assert.equal(s.actual_seconds, 35 * 60);
      assert.equal(s.timer_running_since, null);

      // 另一个区块跑到超时：数学二计划120分钟，跑了130分钟
      const math = blocksSvc.getDaySessions(db2, '2026-12-28', t0).find((x) => x.block_name === '数学二');
      timerSvc.startTimer(db2, math.id, t0);
      timerSvc.stopTimer(db2, t0 + 130 * 60000, math.id);
      const ms = blocksSvc.getSession(db2, math.id, t0 + 130 * 60000);
      assert.equal(ms.status, 'overtime');
      assert.equal(ms.isOvertime, true);

      // 切换计时：英语二中切换到 408，switchMode='pause' 会暂停英语二而不是丢失进度
      const eng = blocksSvc.getDaySessions(db2, '2026-12-28', t0).find((x) => x.block_name === '英语二');
      timerSvc.startTimer(db2, eng.id, t0 + 200 * 60000);
      timerSvc.startTimer(db2, cs.id, t0 + 210 * 60000, 'pause');
      const engAfter = blocksSvc.getSession(db2, eng.id, t0 + 210 * 60000);
      assert.equal(engAfter.status, 'paused');
      assert.equal(engAfter.elapsedSeconds, 10 * 60);
      assert.ok(blocksSvc.getSession(db2, cs.id, t0 + 210 * 60000).isRunning);

      // 跳过
      timerSvc.skipSession(db2, cs.id, t0 + 215 * 60000);
      assert.equal(blocksSvc.getSession(db2, cs.id, t0 + 215 * 60000).status, 'skipped');
      db.close();
    } finally {
      // ensure second close safe
      try { db2.close(); } catch (_) {}
    }
    // 重新赋值外部引用防止 finally 报错
    return;
  } finally {
    try { db.close(); } catch (_) {}
  }
});

test('手动补录与修改时长正确标记 is_manual 并保存', async () => {
  const { db } = await makeDb();
  try {
    const nowMs = msAt('2026-12-28', '20:00');
    const m = blocksSvc.createManualSession(db, {
      date: '2026-12-27', blockName: '408 补漏', subject: '408', category: 'exam',
      actualMinutes: 90, plannedStart: '10:00', steps: ['刷 30 道题'], review: '周末补记',
    }, nowMs);
    assert.equal(m.is_manual, true);
    assert.equal(m.actual_seconds, 90 * 60);
    assert.equal(m.status, 'completed');
    assert.equal(m.tasks.length, 1);

    // 修改实际时长
    const upd = blocksSvc.updateSession(db, m.id, { actualMinutes: 105, review: '核对后修改' }, nowMs);
    assert.equal(upd.actual_seconds, 105 * 60);
    assert.equal(upd.is_manual, true);
    assert.equal(upd.review, '核对后修改');

    // 任务勾选与新增
    blocksSvc.toggleTask(db, m.tasks[0].id, false);
    blocksSvc.addTask(db, m.id, '整理二叉树错题');
    const afterTasks = blocksSvc.getSession(db, m.id, nowMs);
    assert.equal(afterTasks.tasks.filter((t) => t.completed).length, 0);
    assert.equal(afterTasks.currentStep, '刷 30 道题');

    // 删除记录需删除干净
    blocksSvc.deleteSession(db, m.id);
    assert.equal(blocksSvc.getSession(db, m.id, nowMs), null);
  } finally { db.close(); }
});

test('修改时间表/提醒/任务步骤：第二天生效、不影响历史、可手动同步今日未开始', async () => {
  const { db } = await makeDb();
  try {
    const yesterday = '2026-12-27';
    const today = '2026-12-28';
    const yesterdayNow = msAt(yesterday, '18:00');
    // 昨天已完成一次 408
    const yDay = blocksSvc.getDaySessions(db, yesterday, yesterdayNow);
    const yCs = yDay.find((s) => s.block_name === '408');
    timerSvc.startTimer(db, yCs.id, msAt(yesterday, '16:00'));
    timerSvc.stopTimer(db, msAt(yesterday, '17:30'), yCs.id);

    // 模拟程序今日启动时已生成今日计划快照（主进程启动即 materialize）
    blocksSvc.getDaySessions(db, today, msAt(today, '08:00'));

    // 修改模板 408 开始时间、提醒与步骤
    const tplCs = blocksSvc.listBlocks(db, 'weekday').find((b) => b.tpl_key === 'cs408');
    blocksSvc.saveBlock(db, {
      ...tplCs,
      name: '408 强化刷题',
      start_time: '16:30',
      steps: ['真题限时 90 分钟', '订正 30 分钟'],
      reminders: [{ type: 'elapsed', value: 45, message: '45分钟提醒测试', enabled: true }],
    });

    // 今天 15:00 打开：今日未开始区块仍沿用旧模板（保证“第二天生效”的确定性）
    const todayNow = msAt(today, '15:00');
    const tCs = blocksSvc.getDaySessions(db, today, todayNow).find((s) => s.block_id === tplCs.id);
    assert.equal(tCs.block_name, '408');
    assert.equal(tCs.planned_start, '16:00');

    // 手动点击“立即同步到今日未开始区块”后更新
    const n = blocksSvc.syncTemplateToPending(db, today, todayNow);
    assert.ok(n >= 1);
    const tCs2 = blocksSvc.getSession(db, tCs.id, todayNow);
    assert.equal(tCs2.block_name, '408 强化刷题');
    assert.equal(tCs2.planned_start, '16:30');
    assert.equal(tCs2.tasks.length, 2);
    assert.equal(tCs2.reminders[0].value, 45);

    // 历史记录（昨天）完全不受影响
    const yAfter = blocksSvc.getSession(db, yCs.id, todayNow);
    assert.equal(yAfter.block_name, '408');
    assert.equal(yAfter.planned_start, '16:00');
    assert.equal(yAfter.actual_seconds, 90 * 60);

    // 明天自动使用新模板
    const tomorrowSessions = blocksSvc.getDaySessions(db, '2026-12-29', msAt('2026-12-29', '08:00'));
    const tomorrowCs = tomorrowSessions.find((s) => s.block_id === tplCs.id);
    assert.equal(tomorrowCs.block_name, '408 强化刷题');
    assert.equal(tomorrowCs.planned_start, '16:30');
  } finally { db.close(); }
});

test('提醒引擎：三类触发（开始/结束、已进行X分钟、剩余X分钟）+ 时钟提醒 + 完成提示 + 去重跨重启 + 免打扰', async () => {
  const { db, dir } = await makeDb();
  const t0 = msAt('2026-12-28', '00:00'); // 午夜零触发
  try {
    assert.deepEqual(reminderSvc.evaluateReminders(db, t0), []);

    // 16:00 区块开始提醒（408 计划 16:00 开始）
    let ev = reminderSvc.evaluateReminders(db, msAt('2026-12-28', '16:00'));
    assert.ok(ev.some((e) => e.kind === 'start' && e.title.includes('408')));
    // 再次 tick 不重复触发
    assert.deepEqual(reminderSvc.evaluateReminders(db, msAt('2026-12-28', '16:00', )).filter((e) => e.kind === 'start' && e.title.includes('408')), []);

    // 开始 408 计时（16:00:30 开始避免和上面同秒）
    const startMs = msAt('2026-12-28', '16:01');
    const cs = timerSvc.getDayAndTimerState(db, '2026-12-28', startMs).sessions.find((s) => s.block_name === '408');
    timerSvc.startTimer(db, cs.id, startMs);

    // 进行 69 分钟：还没有 elapsed 70 提醒
    ev = reminderSvc.evaluateReminders(db, startMs + 69 * 60000);
    assert.ok(!ev.some((e) => e.kind === 'elapsed'));

    // 进行 70 分钟：触发 elapsed 70「停止看课，开始动手写代码」
    ev = reminderSvc.evaluateReminders(db, startMs + 70 * 60000);
    assert.ok(ev.some((e) => e.kind === 'elapsed' && e.body.includes('停止看课')));
    // 再 tick 一次不重复
    assert.ok(!reminderSvc.evaluateReminders(db, startMs + 70 * 60000 + 1000).some((e) => e.kind === 'elapsed'));

    // 剩余 30 分钟 => 已进行 90 分钟
    ev = reminderSvc.evaluateReminders(db, startMs + 90 * 60000);
    assert.ok(ev.some((e) => e.kind === 'remaining' && e.body.includes('做题对答案')));

    // 重启数据库后继续跑到 120 分钟：之前的提醒不会重发，但会触发 finish 完成提醒
    db.close();
    const db2 = await Database.open({ dataDir: dir });
    try {
      ev = reminderSvc.evaluateReminders(db2, startMs + 120 * 60000);
      assert.ok(!ev.some((e) => e.kind === 'elapsed'));
      assert.ok(!ev.some((e) => e.kind === 'remaining'));
      assert.ok(ev.some((e) => e.kind === 'finish'));
      // finish 只提醒一次，且 nextReminder 正常返回 null
      assert.ok(!reminderSvc.evaluateReminders(db2, startMs + 121 * 60000).some((e) => e.kind === 'finish'));

      // 区块结束 wall-clock 提醒验证（数学二 20:45 计划结束）——注意需在 23:45 之前检查
      ev = reminderSvc.evaluateReminders(db2, msAt('2026-12-28', '20:45'));
      assert.ok(ev.some((e) => e.kind === 'end' && e.title.includes('数学二')));

      // 自定义 clock 规则（23:45 睡觉提醒）
      ev = reminderSvc.evaluateReminders(db2, msAt('2026-12-28', '23:45'));
      assert.ok(ev.some((e) => e.kind === 'clock' && e.body.includes('睡觉')));
    } finally { try { db2.close(); } catch (_) {} }

    // 重新打开句柄继续验证免打扰与测试提醒
    const db3 = await Database.open({ dataDir: dir });
    try {
      const dndSettings = { dnd_enabled: true, dnd_start: '23:50', dnd_end: '08:00' };
      assert.equal(reminderSvc.isDndActive(dndSettings, msAt('2026-12-28', '23:55')), true);
      assert.equal(reminderSvc.isDndActive(dndSettings, msAt('2026-12-28', '07:30')), true);
      assert.equal(reminderSvc.isDndActive(dndSettings, msAt('2026-12-28', '12:00')), false);
      assert.equal(reminderSvc.isDndActive({ ...dndSettings, dnd_enabled: false }, msAt('2026-12-28', '23:55')), false);

      const testEv = reminderSvc.fireTestReminder(db3, msAt('2026-12-28', '23:55'));
      assert.ok(testEv && testEv.bypassDnd === true);
    } finally { try { db3.close(); } catch (_) {} }
    return;
  } finally {
    try { db.close(); } catch (_) {}
  }
});

test('打卡复盘、补记手动标记、连续打卡天数与本月热力图', async () => {
  const { db } = await makeDb();
  try {
    const base = '2026-12-28'; // 周一
    // 12-25、12-26、12-27 三天打卡 -> 今天 12-28 未打卡仍保留连续 3 天
    statsSvc.saveCheckin(db, { date: '2026-12-25', gains: 'a' }, msAt(base, '10:00'));
    statsSvc.saveCheckin(db, { date: '2026-12-26', gains: 'b' }, msAt(base, '10:00'));
    const r3 = statsSvc.saveCheckin(db, { date: '2026-12-27', gains: 'c', total_seconds: 3600 * 3 }, msAt(base, '10:00'));
    assert.equal(r3.checkin.is_manual, true); // 过去日期补记标记为手动补录
    assert.equal(r3.streak.streak, 3);
    assert.equal(r3.streak.checkedToday, false);

    // 今天打卡 -> 连续 4 天
    const r4 = statsSvc.saveCheckin(db, { date: base, gains: '今天学习了高数极限', mistake_count: 5 }, msAt(base, '21:55'));
    assert.equal(r4.checkin.is_manual, false);
    assert.equal(r4.streak.streak, 4);
    assert.equal(r4.streak.checkedToday, true);
    assert.equal(r4.checkin.mistake_count, 5);

    // 热力图
    const cal = statsSvc.getMonthCalendar(db, 2026, 12, msAt(base, '22:00'));
    const c27 = cal.cells.find((c) => c.date === '2026-12-27');
    assert.equal(c27.hasCheckin, true);
    assert.ok(c27.level >= 1);

    // 断档验证：隔一天后未打卡则连续归零（基于今天的判断）
    const future = msAt('2026-12-30', '10:00');
    assert.equal(statsSvc.computeStreak(db, future).streak, 0);
  } finally { db.close(); }
});

test('统计分析：今日/本周/本月时长、科目占比、30天趋势、目标达成、超时统计', async () => {
  const { db } = await makeDb();
  try {
    const nowMs = msAt('2026-12-28', '20:00'); // 周一晚
    // 直接补录三条学习记录与一条休息记录
    blocksSvc.createManualSession(db, { date: '2026-12-28', blockName: '高数基础', subject: '数学二', category: 'exam', actualMinutes: 150 }, nowMs); // 2.5h 考研
    blocksSvc.createManualSession(db, { date: '2026-12-28', blockName: '英语阅读', subject: '英语二', category: 'exam', actualMinutes: 120 }, nowMs); // 2h 考研 -> 累计 4.5h 未达 5h
    blocksSvc.createManualSession(db, { date: '2026-12-28', blockName: '期末大物', subject: '期末复习', category: 'final', actualMinutes: 90 }, nowMs); // 1.5h 期末 -> 含期末 6h
    blocksSvc.createManualSession(db, { date: '2026-12-28', blockName: '午休', subject: '休息', category: 'life', actualMinutes: 120 }, nowMs); // 2h 休息不计学习
    // 昨天一条超时记录
    const m = blocksSvc.createManualSession(db, { date: '2026-12-27', blockName: '408超时', subject: '408', category: 'exam', actualMinutes: 150, planMinutes: 120 }, nowMs);
    assert.ok(m.actual_seconds > m.plan_minutes * 60);

    const ov = statsSvc.getStatsOverview(db, nowMs);
    assert.equal(ov.today.examSeconds, 270 * 60); // 数学150 + 英语120
    assert.equal(ov.today.studySeconds, 360 * 60); // + 期末90（不含午休120）
    assert.equal(ov.today.lifeSeconds, 120 * 60);
    assert.equal(ov.goal.examAchieved, false); // 4.5h < 5h
    assert.equal(ov.goal.totalAchieved, false); // 6h < 7.5h
    assert.ok(ov.goal.examPercent > 89 && ov.goal.examPercent < 91);

    // 占比
    const bd = ov.breakdown.today;
    const mathItem = bd.items.find((i) => i.subject === '数学二');
    assert.ok(mathItem);
    assert.ok(Math.abs(mathItem.percentage - (150 / 360) * 100) < 0.01);

    // 本周包含周日 12-27（周一作为一周开始则 12-27 属于上一周！验证口径）
    // 2026-12-28 是周一，startOfWeek 应为 2026-12-28，所以本周不含 12-27
    assert.equal(tu.startOfWeek('2026-12-28'), '2026-12-28');
    assert.equal(ov.week.examSeconds, 270 * 60);
    // 本月含 12-27 的 408 150 分钟
    assert.equal(ov.month.examSeconds, (270 + 150) * 60);
    assert.ok(ov.month.overtimeCount >= 1);
    assert.ok(ov.overtimeMonth.some((x) => x.blockName === '408超时'));

    // 再补 30 分钟数学达成 5h 目标
    blocksSvc.createManualSession(db, { date: '2026-12-28', blockName: '线代', subject: '数学二', category: 'exam', actualMinutes: 30 }, nowMs);
    const ov2 = statsSvc.getStatsOverview(db, nowMs);
    assert.equal(ov2.goal.examAchieved, true);
    assert.equal(ov2.trend30d.length, 30);
  } finally { db.close(); }
});

test('错题本：表单、间隔复习 1->3->7 天、筛选与搜索', async () => {
  const { db } = await makeDb();
  try {
    const nowMs = msAt('2026-12-28', '20:00');
    const m1 = mistakesSvc.saveMistake(db, { subject: '数学二', chapter: '极限', description: '洛必达法则误用, 含"未定型"', solution: '先检查是否为 0/0 型' }, nowMs);
    assert.equal(m1.next_review_date, '2026-12-29');
    // 回归测试：列表读取时 intervals 必须解析为 [1,3,7] 而不是 [3]
    const listed = mistakesSvc.listMistakes(db, {}, nowMs);
    assert.deepEqual(listed.find((x) => x.id === m1.id).intervals, [1, 3, 7]);
    mistakesSvc.saveMistake(db, { subject: '408', chapter: '链表', description: '头插法指针顺序写反' }, nowMs);

    // 到期复习筛选：今天还没有到期
    assert.equal(mistakesSvc.listMistakes(db, { dueOnly: true }, nowMs).length, 0);
    // 明天到期 2 条
    const tomorrowMs = msAt('2026-12-29', '09:00');
    assert.equal(mistakesSvc.listMistakes(db, { dueOnly: true }, tomorrowMs).length, 2);

    // 复习第 1 次 -> 间隔 3 天（12-29 + 3 = 01-01）
    const r1 = mistakesSvc.reviewMistake(db, m1.id, tomorrowMs);
    assert.equal(r1.review_count, 1);
    assert.equal(r1.next_review_date, '2027-01-01');

    // 筛选科目、章节、关键词
    assert.equal(mistakesSvc.listMistakes(db, { subject: '408' }, nowMs).length, 1);
    assert.equal(mistakesSvc.listMistakes(db, { chapter: '链' }, nowMs).length, 1);
    assert.equal(mistakesSvc.listMistakes(db, { keyword: '洛必达' }, nowMs).length, 1);

    // 标记已掌握后不再出现在默认列表
    mistakesSvc.saveMistake(db, { id: m1.id, subject: '数学二', description: m1.description, mastered: true }, nowMs);
    assert.equal(mistakesSvc.listMistakes(db, {}, nowMs).length, 1);
    assert.equal(mistakesSvc.listMistakes(db, { includeMastered: true }, nowMs).length, 2);

    mistakesSvc.deleteMistake(db, m1.id);
    assert.equal(mistakesSvc.listMistakes(db, { includeMastered: true }, nowMs).length, 1);
  } finally { db.close(); }
});

test('考研阶段计划：默认三阶段、里程碑勾选、编辑新增删除', async () => {
  const { db } = await makeDb();
  try {
    const list = phasesSvc.listPhases(db, msAt('2026-12-31', '12:00'));
    assert.equal(list.length, 3);
    assert.equal(list[0].name, '基础阶段');
    assert.ok(list[0].milestoneTotal >= 5);
    const m0 = list[0].milestones[0];
    phasesSvc.toggleMilestone(db, m0.id, true);
    const after = phasesSvc.listPhases(db).find((p) => p.id === list[0].id);
    assert.equal(after.milestoneDone, 1);
    assert.ok(after.progress > 0);

    const custom = phasesSvc.savePhase(db, { name: '期末突击周', start_date: '2027-01-04', end_date: '2027-01-15', goal: '通过期末' });
    phasesSvc.saveMilestone(db, { phase_id: custom.id, content: '复习完大物第1章' });
    assert.equal(phasesSvc.listPhases(db).length, 4);
    phasesSvc.deletePhase(db, custom.id);
    assert.equal(phasesSvc.listPhases(db).length, 3);
  } finally { db.close(); }
});

test('备份与恢复：JSON 导出 -> 恢复出厂/清空 -> 从 JSON 完整恢复；CSV 带 BOM 且转义正确；快照恢复可用', async () => {
  const { db } = await makeDb();
  try {
    const nowMs = msAt('2026-12-28', '20:00');
    blocksSvc.createManualSession(db, { date: '2026-12-28', blockName: '数学, "线代"', subject: '数学二', category: 'exam', actualMinutes: 45 }, nowMs);
    mistakesSvc.saveMistake(db, { subject: '英语二', chapter: '阅读', description: '主旨题错选细节' }, nowMs);
    statsSvc.saveCheckin(db, { date: '2026-12-28', gains: '不错' }, nowMs);
    db.updateSettings({ theme: 'light', daily_goal_exam_hours: 6 });

    const backupJson = JSON.stringify(backupSvc.exportJSONData(db, nowMs));
    const parsed = JSON.parse(backupJson);

    // 拒绝非法备份文件
    assert.throws(() => backupSvc.importJSONData(db, { hello: 'world' }), /不是本程序导出的备份/);

    // 恢复出厂（清空全部）
    backupSvc.factoryReset(db, nowMs);
    assert.equal(db.all('SELECT * FROM study_sessions').length, 0);
    assert.equal(db.all('SELECT * FROM mistakes').length, 0);
    assert.equal(db.getSetting('theme'), 'dark');

    // 从 JSON 恢复
    const res = backupSvc.importJSONData(db, JSON.parse(backupJson), nowMs);
    assert.ok(fs.existsSync(res.beforeSnapshot));
    assert.equal(db.all('SELECT * FROM study_sessions').length, 1);
    assert.equal(db.all('SELECT * FROM mistakes').length, 1);
    assert.equal(db.getSetting('theme'), 'light');
    assert.equal(db.getSetting('daily_goal_exam_hours'), 6);

    // CSV 导出带 BOM、引号逗号正确转义
    const csv = backupSvc.exportSessionsCSV(db, {});
    assert.equal(csv.charCodeAt(0), 0xFEFF);
    assert.ok(csv.includes('"数学, ""线代"""'));
    const mcsv = backupSvc.exportMistakesCSV(db);
    assert.equal(mcsv.charCodeAt(0), 0xFEFF);

    // 快照恢复：先造一份含 2 条记录的快照，再加 1 条，恢复快照应回到 2 条
    blocksSvc.createManualSession(db, { date: '2026-12-28', blockName: '临时记录', subject: '408', actualMinutes: 10 }, nowMs);
    assert.equal(db.all('SELECT * FROM study_sessions').length, 2);
    const snapPath = db.createSnapshot('test-point');
    blocksSvc.createManualSession(db, { date: '2026-12-28', blockName: '多余记录', subject: '408', actualMinutes: 5 }, nowMs);
    assert.equal(db.all('SELECT * FROM study_sessions').length, 3);
    await db.restoreSnapshot(snapPath);
    assert.equal(db.all('SELECT * FROM study_sessions').length, 2);

    // 检查 user_version 与表结构
    assert.equal(Number(Object.values(db.get('PRAGMA user_version'))[0]), SCHEMA_VERSION);
    assert.equal(db.getDbFileSize() > 0, true);
  } finally { db.close(); }
});

test('时间工具：考试日期估算、跨时区本地日期格式化', () => {
  assert.equal(tu.estimateExamDate(2028), '2027-12-18');
  assert.equal(tu.formatHMS(3661), '1:01:01');
  assert.equal(tu.formatHMS(65), '01:05');
  assert.equal(tu.formatDateLocal(new Date('2026-12-28T09:00:00')), '2026-12-28');
});
