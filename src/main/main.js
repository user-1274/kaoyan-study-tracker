'use strict';

/**
 * Electron 主进程入口：考研学习进度助手
 * - 本地 SQLite（sql.js）持久化，数据保存在 userData 目录（默认 %APPDATA%\kaoyan-study-tracker\kaoyan.db）
 * - 计时与提醒心跳全部在主进程运行：页面刷新、切后台、最小化到托盘均不间断
 * - 支持系统托盘、开机自启、关闭询问/托盘运行/退出、Windows 原生通知
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  app, BrowserWindow, Tray, Menu, Notification, ipcMain, dialog, shell, nativeImage,
} = require('electron');

const { Database } = require('./database');
const blocksSvc = require('./services/blocks-service');
const timerSvc = require('./services/timer-service');
const reminderSvc = require('./services/reminder-engine');
const statsSvc = require('./services/stats-service');
const mistakesSvc = require('./services/mistakes-service');
const phasesSvc = require('./services/phases-service');
const backupSvc = require('./services/backup-service');
const vnSvc = require('./services/video-notes-service');
const aiSvc = require('./services/ai-summary-service');
const tplSvc = require('./services/note-template-service');
const pdfSvc = require('./services/pdf-export');
const { AsrManager } = require('./asr-manager');
const { DownloadManager } = require('./download-manager');
const librarySvc = require('./local-library-service');
const { UpdaterManager } = require('./updater-manager');
const tu = require('./time-utils');

const IS_SMOKE = process.argv.includes('--smoke-test');
const argUserData = process.argv.find((a) => a.startsWith('--user-data-dir='));

// 固定应用内部名称，保证数据目录为纯英文路径（兼容各类 SQLite 工具），窗口与快捷方式仍显示中文名
app.setName('kaoyan-study-tracker');
try { app.setAppUserModelId('com.kaoyan.tracker'); } catch (_) {}
if (argUserData) {
  app.setPath('userData', argUserData.slice('--user-data-dir='.length));
} else if (IS_SMOKE) {
  app.setPath('userData', path.join(os.tmpdir(), `kaoyan-smoke-${process.pid}`));
}

let mainWindow = null;
let tray = null;
let db = null;
let asrManager = null;
let downloadManager = null;
let updaterManager = null;
let isQuitting = false;
let tickCount = 0;
let lastKnownDate = null;
const runtime = { startedAt: Date.now(), reminderCount: 0, lastTickError: null };

function iconPath() {
  return path.join(__dirname, 'assets', 'icon.png');
}

function trayIconPath() {
  return path.join(__dirname, 'assets', 'tray.png');
}

function getWasmPath() {
  let p = require.resolve('sql.js/dist/sql-wasm.wasm');
  if (app.isPackaged) p = p.replace('app.asar', 'app.asar.unpacked');
  return p;
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function fmtClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

function getLiveSnapshot(nowMs = Date.now()) {
  const today = tu.todayStr(nowMs);
  const { sessions, current, running } = timerSvc.getDayAndTimerState(db, today, nowMs);
  return { today, nowMs, sessions, current, running, settings: db.getAllSettings() };
}

function updateTrayMenu() {
  if (!tray || !db) return;
  try {
    const now = Date.now();
    const runningRow = timerSvc.getRunningSession(db);
    let statusLabel = '当前：未在计时';
    if (runningRow) {
      const elapsed = blocksSvc.effectiveElapsed(runningRow, now);
      const mode = db.getSetting('timer_display_mode', 'countdown');
      const planSec = runningRow.plan_minutes ? Number(runningRow.plan_minutes) * 60 : null;
      const display = mode === 'countdown' && planSec ? fmtClock(Math.max(0, planSec - elapsed)) : fmtClock(elapsed);
      statusLabel = `计时中：${runningRow.block_name}（已用 ${fmtClock(elapsed)}）`;
      tray.setToolTip(`考研学习进度助手 · ${runningRow.block_name} ${display}`);
    } else {
      tray.setToolTip('考研学习进度助手 · 待机中');
    }

    const menuItems = [
      { label: '打开主窗口', click: () => showMainWindow() },
      { type: 'separator' },
      { label: statusLabel, enabled: false },
    ];

    if (runningRow) {
      menuItems.push(
        { label: `暂停「${runningRow.block_name}」`, click: () => { timerSvc.pauseTimer(db); afterDataMutation(); } },
        { label: `结束并记录「${runningRow.block_name}」`, click: () => { timerSvc.stopTimer(db); afterDataMutation(); } },
        { label: `标记完成「${runningRow.block_name}」`, click: () => { timerSvc.markComplete(db, runningRow.id); afterDataMutation(); } },
      );
    } else {
      const snap = getLiveSnapshot(now);
      const next = snap.current && snap.current.status !== 'completed' && snap.current.status !== 'skipped'
        ? snap.current
        : snap.sessions.find((s) => s.status === 'pending');
      if (next) {
        menuItems.push({
          label: `▶ 开始 ${next.block_name}`,
          click: () => { timerSvc.startTimer(db, next.id); afterDataMutation(); },
        });
      }
    }

    menuItems.push(
      { type: 'separator' },
      { label: '打开数据目录', click: () => shell.openPath(db.dataDir) },
      { label: '退出程序（保存计时进度）', click: () => quitAppCleanly() },
    );
    tray.setContextMenu(Menu.buildFromTemplate(menuItems));
  } catch (err) {
    console.error('[tray] update menu failed:', err);
  }
}

function afterDataMutation() {
  updateTrayMenu();
  sendToRenderer('app:data-changed', { ts: Date.now() });
}

function dispatchReminder(ev) {
  const settings = db.getAllSettings();
  const dnd = reminderSvc.isDndActive(settings, ev.ts || Date.now()) && !ev.bypassDnd;
  runtime.reminderCount++;
  runtime.lastReminderAt = ev.firedAt;

  // 1. 系统桌面通知（不抢焦点；若用户开启了静音时段/免打扰则跳过）
  if (settings.notify_system && !dnd && Notification.isSupported()) {
    try {
      const n = new Notification({
        title: ev.title,
        body: ev.body,
        icon: iconPath(),
        silent: true, // 提示音统一由渲染端 Web Audio 播放可选音色与音量，避免双声重叠
        urgency: ev.kind === 'finish' ? 'normal' : 'normal',
      });
      n.on('click', () => {
        showMainWindow();
        sendToRenderer('app:navigate', { page: 'today', sessionId: ev.sessionId || null });
      });
      n.show();
      ev._osNotified = true;
    } catch (e) {
      ev._osNotified = false;
      ev._osError = e.message;
    }
  } else {
    ev._osNotified = false;
  }

  // 2. 转发给渲染进程播放提示音、显示横幅/弹窗（不主动 show/focus 窗口，不遮挡其它软件）
  sendToRenderer('app:reminder', {
    ...ev,
    dnd,
    settingsSnapshot: {
      notify_banner: settings.notify_banner,
      notify_modal: settings.notify_modal,
      sound_enabled: settings.sound_enabled,
      sound_type: settings.sound_type,
      volume: settings.volume,
      allow_fullscreen: settings.allow_fullscreen,
    },
  });
  updateTrayMenu();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1060,
    minHeight: 700,
    show: false,
    backgroundColor: '#0b1220',
    title: '考研学习进度助手',
    icon: iconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false, // 切后台/隐藏到托盘时保持计时与提醒全速运行
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (!IS_SMOKE) mainWindow.show();
  });

  mainWindow.on('close', (e) => {
    if (isQuitting || IS_SMOKE) return;
    const settings = db.getAllSettings();
    const action = settings.close_action || 'ask';
    const running = timerSvc.getRunningSession(db);

    if (action === 'tray') {
      e.preventDefault();
      mainWindow.hide();
      return;
    }
    if (action === 'quit') {
      if (running) {
        e.preventDefault();
        handleQuitWhileRunning();
      } else {
        isQuitting = true;
      }
      return;
    }

    // action === 'ask'
    e.preventDefault();
    dialog.showMessageBox(mainWindow, {
      type: 'question',
      title: '关闭窗口',
      message: running ? `「${running.block_name}」正在计时中，关闭窗口后如何处理？` : '关闭窗口后，程序如何运行？',
      detail: '选择「最小化到托盘」：计时、分段提醒和系统通知会在后台继续运行。\n选择「退出程序」：若正在计时，会自动保存已学时长并暂停计时，下次打开可一键继续，进度不会丢失。',
      buttons: ['最小化到托盘后台运行', '退出程序', '取消'],
      defaultId: 0,
      cancelId: 2,
      checkboxLabel: '记住我的选择，下次直接执行',
      checkboxChecked: false,
      noLink: true,
    }).then(({ response, checkboxChecked }) => {
      if (response === 0) {
        if (checkboxChecked) db.updateSettings({ close_action: 'tray' });
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
      } else if (response === 1) {
        if (checkboxChecked) db.updateSettings({ close_action: 'quit' });
        quitAppCleanly();
      }
    }).catch(() => {});
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function quitAppCleanly() {
  if (asrManager) { try { asrManager.shutdown(); } catch (_) {} }
  if (downloadManager) { try { downloadManager.shutdown(); } catch (_) {} }
  try { librarySvc.closeAllWatchers(); } catch (_) {}
  if (!db) { isQuitting = true; app.quit(); return; }
  try {
    // 退出前把正在运行的计时提交为已暂停，保留累计时长不丢失
    const running = timerSvc.getRunningSession(db);
    if (running) timerSvc.pauseTimer(db, Date.now(), running.id);
    db.saveNow();
  } catch (err) {
    console.error('[quit] save failed:', err);
  }
  isQuitting = true;
  app.quit();
}

async function handleQuitWhileRunning() {
  if (!mainWindow) return quitAppCleanly();
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: '计时正在进行',
    message: '当前有正在计时（或已暂停保留进度）的学习记录，确定退出程序吗？',
    detail: '退出时会自动保存已学时长并将本次计时设为「已暂停」，下次打开程序可点击「继续」接着学，已学时长一秒都不会丢。',
    buttons: ['保存并退出程序', '最小化到托盘继续', '取消'],
    defaultId: 1,
    cancelId: 2,
    noLink: true,
  });
  if (response === 0) quitAppCleanly();
  else if (response === 1 && mainWindow) mainWindow.hide();
}

function createTray() {
  try {
    const img = nativeImage.createFromPath(trayIconPath());
    tray = new Tray(img);
    tray.setToolTip('考研学习进度助手');
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
    updateTrayMenu();
  } catch (err) {
    console.error('[tray] create failed:', err);
  }
}

function applyLoginItem() {
  if (!db || IS_SMOKE) return;
  try {
    const enabled = !!db.getSetting('launch_at_login', false);
    app.setLoginItemSettings({ openAtLogin: enabled });
  } catch (err) {
    console.error('[login-item]', err);
  }
}

function wrapHandler(channel, fn) {
  ipcMain.handle(channel, async (_event, payload) => {
    try {
      const data = await fn(payload || {});
      return { ok: true, data: data === undefined ? null : data };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  });
}

function buildBootstrap(dateInput) {
  const now = Date.now();
  const date = dateInput || tu.todayStr(now);
  const { sessions, current, running } = timerSvc.getDayAndTimerState(db, date, now);
  const settings = db.getAllSettings();
  return {
    nowMs: now,
    today: tu.todayStr(now),
    date,
    weekdayText: tu.weekdayCN(date),
    templateType: tu.templateTypeForDate(date),
    settings,
    sessions,
    current,
    running,
    summary: statsSvc.computeRangeStats(db, date, date, now),
    streak: statsSvc.computeStreak(db, now),
    mistakeMeta: mistakesSvc.getMistakeMeta(db, now),
    notifications: reminderSvc.getNotificationHistory(db, null, 50),
    sleepReminderEnabled: blocksSvc.getSleepReminderEnabled(db),
    isDndActive: reminderSvc.isDndActive(settings, now),
    system: {
      version: app.getVersion(),
      dbPath: db.dbPath,
      dataDir: db.dataDir || path.dirname(db.dbPath || ''),
      dbSize: db.getDbFileSize(),
      backupsDir: db.dataDir ? path.join(db.dataDir, 'backups') : '',
      lastSavedAt: db.lastSavedAt,
      notificationSupported: Notification.isSupported(),
      platform: process.platform,
      isPackaged: app.isPackaged,
      runningTimerId: running ? running.id : null,
    },
  };
}

function registerIpc() {
  wrapHandler('getBootstrap', ({ date }) => buildBootstrap(date));
  wrapHandler('getDay', ({ date }) => {
    const now = Date.now();
    const d = date || tu.todayStr(now);
    const { sessions, current, running } = timerSvc.getDayAndTimerState(db, d, now);
    return {
      date: d,
      nowMs: now,
      sessions,
      current,
      running,
      summary: statsSvc.computeRangeStats(db, d, d, now),
      settings: db.getAllSettings(),
    };
  });

  // 设置
  wrapHandler('settings:get', () => db.getAllSettings());
  wrapHandler('settings:update', (patch) => {
    const next = db.updateSettings(patch);
    if (patch.launch_at_login !== undefined) applyLoginItem();
    sendToRenderer('app:data-changed', { reason: 'settings', settings: next });
    updateTrayMenu();
    return next;
  });

  // 区块模板
  wrapHandler('blocks:list', ({ template }) => blocksSvc.listBlocks(db, template));
  wrapHandler('blocks:save', (block) => {
    const saved = blocksSvc.saveBlock(db, block);
    sendToRenderer('app:data-changed', { reason: 'blocks' });
    return saved;
  });
  wrapHandler('blocks:delete', ({ id }) => {
    blocksSvc.deleteBlock(db, id);
    sendToRenderer('app:data-changed', { reason: 'blocks' });
    return true;
  });
  wrapHandler('blocks:reorder', ({ template, ids }) => {
    blocksSvc.reorderBlocks(db, template, ids);
    return blocksSvc.listBlocks(db, template);
  });
  wrapHandler('blocks:reset', ({ template }) => {
    blocksSvc.resetTemplate(db, template);
    sendToRenderer('app:data-changed', { reason: 'blocks' });
    return blocksSvc.listBlocks(db, template);
  });
  wrapHandler('blocks:copy', ({ from, to }) => {
    blocksSvc.copyTemplate(db, from, to);
    sendToRenderer('app:data-changed', { reason: 'blocks' });
    return blocksSvc.listBlocks(db, to);
  });
  wrapHandler('blocks:syncToday', () => {
    const today = tu.todayStr();
    const n = blocksSvc.syncTemplateToPending(db, today);
    afterDataMutation();
    return n;
  });
  wrapHandler('sleep:set', ({ enabled }) => {
    blocksSvc.setSleepReminderEnabled(db, enabled);
    return blocksSvc.getSleepReminderEnabled(db);
  });

  // 计时器
  wrapHandler('timer:start', ({ sessionId, switchMode }) => {
    const r = timerSvc.startTimer(db, sessionId, Date.now(), switchMode || 'end');
    afterDataMutation();
    return r;
  });
  wrapHandler('timer:pause', ({ sessionId }) => {
    const r = timerSvc.pauseTimer(db, Date.now(), sessionId || null);
    afterDataMutation();
    return r;
  });
  wrapHandler('timer:stop', ({ sessionId, explicitStatus }) => {
    const r = timerSvc.stopTimer(db, Date.now(), sessionId || null, explicitStatus || null);
    afterDataMutation();
    return r;
  });
  wrapHandler('timer:complete', ({ sessionId }) => {
    const r = timerSvc.markComplete(db, sessionId);
    afterDataMutation();
    return r;
  });
  wrapHandler('timer:skip', ({ sessionId }) => {
    const r = timerSvc.skipSession(db, sessionId);
    afterDataMutation();
    return r;
  });
  wrapHandler('timer:reset', ({ sessionId }) => {
    const r = timerSvc.resetToPending(db, sessionId);
    afterDataMutation();
    return r;
  });

  // 记录与任务
  wrapHandler('session:update', ({ id, patch }) => {
    const r = blocksSvc.updateSession(db, id, patch);
    afterDataMutation();
    return r;
  });
  wrapHandler('session:createManual', (input) => {
    const r = blocksSvc.createManualSession(db, input);
    afterDataMutation();
    return r;
  });
  wrapHandler('session:delete', ({ id }) => {
    blocksSvc.deleteSession(db, id);
    afterDataMutation();
    return true;
  });
  wrapHandler('task:add', ({ sessionId, content }) => {
    const id = blocksSvc.addTask(db, sessionId, content);
    sendToRenderer('app:data-changed', { reason: 'tasks' });
    return id;
  });
  wrapHandler('task:toggle', ({ taskId, completed }) => {
    blocksSvc.toggleTask(db, taskId, completed);
    sendToRenderer('app:data-changed', { reason: 'tasks' });
    return true;
  });
  wrapHandler('task:edit', ({ taskId, content }) => {
    blocksSvc.editTask(db, taskId, content);
    sendToRenderer('app:data-changed', { reason: 'tasks' });
    return true;
  });
  wrapHandler('task:delete', ({ taskId }) => {
    blocksSvc.deleteTask(db, taskId);
    sendToRenderer('app:data-changed', { reason: 'tasks' });
    return true;
  });

  // 提醒
  wrapHandler('reminder:test', ({ customText }) => {
    const ev = reminderSvc.fireTestReminder(db, Date.now(), customText);
    dispatchReminder(ev);
    return {
      event: ev,
      notificationSupported: Notification.isSupported(),
      notifySystemEnabled: !!db.getSetting('notify_system', true),
    };
  });
  wrapHandler('reminder:history', ({ date }) => reminderSvc.getNotificationHistory(db, date || null, 80));

  // 统计与打卡
  wrapHandler('stats:overview', () => statsSvc.getStatsOverview(db, Date.now()));
  wrapHandler('checkin:get', ({ date }) => statsSvc.getCheckin(db, date || tu.todayStr(), Date.now()));
  wrapHandler('checkin:save', (input) => {
    const r = statsSvc.saveCheckin(db, input, Date.now());
    sendToRenderer('app:data-changed', { reason: 'checkin' });
    return r;
  });
  wrapHandler('checkin:delete', ({ date }) => {
    statsSvc.deleteCheckin(db, date);
    sendToRenderer('app:data-changed', { reason: 'checkin' });
    return true;
  });
  wrapHandler('checkin:calendar', ({ year, month }) => statsSvc.getMonthCalendar(db, year, month, Date.now()));

  // 错题
  wrapHandler('mistakes:list', (filter) => mistakesSvc.listMistakes(db, filter, Date.now()));
  wrapHandler('mistakes:save', (input) => {
    const r = mistakesSvc.saveMistake(db, input, Date.now());
    sendToRenderer('app:data-changed', { reason: 'mistakes' });
    return r;
  });
  wrapHandler('mistakes:review', ({ id }) => {
    const r = mistakesSvc.reviewMistake(db, id, Date.now());
    sendToRenderer('app:data-changed', { reason: 'mistakes' });
    return r;
  });
  wrapHandler('mistakes:delete', ({ id }) => {
    mistakesSvc.deleteMistake(db, id);
    sendToRenderer('app:data-changed', { reason: 'mistakes' });
    return true;
  });
  wrapHandler('mistakes:meta', () => mistakesSvc.getMistakeMeta(db, Date.now()));

  // 阶段
  wrapHandler('phases:list', () => phasesSvc.listPhases(db, Date.now()));
  wrapHandler('phases:savePhase', (input) => {
    const r = phasesSvc.savePhase(db, input);
    sendToRenderer('app:data-changed', { reason: 'phases' });
    return r;
  });
  wrapHandler('phases:deletePhase', ({ id }) => {
    phasesSvc.deletePhase(db, id);
    sendToRenderer('app:data-changed', { reason: 'phases' });
    return true;
  });
  wrapHandler('phases:saveMilestone', (input) => phasesSvc.saveMilestone(db, input));
  wrapHandler('phases:toggleMilestone', ({ id, completed }) => {
    phasesSvc.toggleMilestone(db, id, completed);
    sendToRenderer('app:data-changed', { reason: 'phases' });
    return true;
  });
  wrapHandler('phases:deleteMilestone', ({ id }) => {
    phasesSvc.deleteMilestone(db, id);
    return true;
  });
  wrapHandler('phases:reset', () => {
    phasesSvc.resetDefaultPhases(db);
    return phasesSvc.listPhases(db, Date.now());
  });

  // 数据与备份
  wrapHandler('backup:exportJSON', async () => {
    const data = backupSvc.exportJSONData(db, Date.now());
    const stamp = tu.nowISO().replace(/[:T]/g, '').slice(0, 12);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出 JSON 备份',
      defaultPath: path.join(app.getPath('documents'), `考研学习助手备份-${stamp}.json`),
      filters: [{ name: 'JSON 备份文件', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    fs.writeFileSync(res.filePath, JSON.stringify(data, null, 2), 'utf8');
    db.setSetting('lastBackupAt', new Date().toISOString());
    db.saveNow();
    return { canceled: false, path: res.filePath, counts: data.counts };
  });

  wrapHandler('backup:pickJSON', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 JSON 备份文件',
      filters: [{ name: 'JSON 备份文件', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const filePath = res.filePaths[0];
    const rawText = fs.readFileSync(filePath, 'utf8');
    let parsed;
    try { parsed = JSON.parse(rawText); } catch { throw new Error('文件不是有效的 JSON 格式'); }
    backupSvc.validateBackupPayload(parsed);
    return {
      canceled: false,
      path: filePath,
      exportedAt: parsed.exportedAt || '',
      counts: parsed.counts || {},
      rawText,
    };
  });

  wrapHandler('backup:restoreJSON', ({ rawText }) => {
    const parsed = JSON.parse(rawText);
    const r = backupSvc.importJSONData(db, parsed, Date.now());
    applyLoginItem();
    sendToRenderer('app:data-reloaded', { reason: 'restore-json' });
    updateTrayMenu();
    return r;
  });

  wrapHandler('backup:exportCSV', async ({ kind }) => {
    const csv = kind === 'mistakes' ? backupSvc.exportMistakesCSV(db) : backupSvc.exportSessionsCSV(db, {});
    const label = kind === 'mistakes' ? '错题记录' : '学习记录';
    const stamp = tu.nowISO().slice(0, 10);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: `导出${label} CSV`,
      defaultPath: path.join(app.getPath('documents'), `${label}-${stamp}.csv`),
      filters: [{ name: 'CSV 表格文件', extensions: ['csv'] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    fs.writeFileSync(res.filePath, csv, 'utf8');
    return { canceled: false, path: res.filePath };
  });

  wrapHandler('sys:openDataDir', async () => {
    db.saveNow();
    return shell.openPath(db.dataDir);
  });
  wrapHandler('sys:openBackupsDir', async () => {
    const dir = path.join(db.dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir);
  });
  wrapHandler('sys:openWinNotifySettings', async () => {
    try { await shell.openExternal('ms-settings:notifications'); return true; } catch { return false; }
  });
  wrapHandler('backup:createSnapshot', () => db.createSnapshot('manual'));
  wrapHandler('backup:listSnapshots', () => db.listSnapshots());
  wrapHandler('backup:restoreSnapshot', async ({ snapshotPath }) => {
    await db.restoreSnapshot(snapshotPath);
    applyLoginItem();
    sendToRenderer('app:data-reloaded', { reason: 'restore-snapshot' });
    updateTrayMenu();
    return true;
  });
  wrapHandler('backup:clearRecords', () => {
    const snap = backupSvc.clearStudyRecords(db);
    sendToRenderer('app:data-reloaded', { reason: 'clear-records' });
    updateTrayMenu();
    return snap;
  });
  wrapHandler('backup:factoryReset', () => {
    const snap = backupSvc.factoryReset(db);
    applyLoginItem();
    sendToRenderer('app:data-reloaded', { reason: 'factory-reset' });
    updateTrayMenu();
    return snap;
  });
  wrapHandler('win:minimizeToTray', () => { if (mainWindow) mainWindow.hide(); return true; });
  wrapHandler('win:quitApp', () => { quitAppCleanly(); return true; });
  wrapHandler('sys:ping', () => 'pong');

  // ================= 视频笔记与 AI 总结 =================
  wrapHandler('videos:list', ({ filter }) => vnSvc.listVideoNotes(db, filter || {}));
  wrapHandler('videos:get', ({ id }) => vnSvc.getVideoNote(db, id));
  wrapHandler('videos:create', (input) => {
    const note = vnSvc.createVideoNote(db, {
      ...input,
      initialStatus: input.startNow === false || input.videoPath === '' ? 'transcribed' : 'queued',
      initialStageText: input.startNow === false || input.videoPath === '' ? '文字稿已录入，可开始整理笔记' : '排队等待转写…',
    });
    if (input.pastedSegments && Array.isArray(input.pastedSegments) && input.pastedSegments.length) {
      const saved = vnSvc.updateVideoNote(db, note.id, { segments: input.pastedSegments, status: 'transcribed' });
      if (input.autoSummary === 'local') return asrManager.performLocalSummary(saved.id);
      return saved;
    }
    if (input.startNow !== false && input.videoPath) {
      try { asrManager.enqueueTranscription(note.id); } catch (e) {
        return vnSvc.updateVideoNote(db, note.id, { status: 'error', error: e.message, stage_text: '启动失败' });
      }
    }
    return vnSvc.getVideoNote(db, note.id);
  });
  wrapHandler('videos:update', ({ id, patch }) => vnSvc.updateVideoNote(db, id, patch || {}));
  wrapHandler('videos:delete', ({ id }) => {
    asrManager.cancelTask(id);
    vnSvc.deleteVideoNote(db, id);
    return true;
  });
  wrapHandler('videos:startTranscribe', ({ id, resume, forceFresh }) => asrManager.enqueueTranscription(id, { resume, forceFresh }));
  wrapHandler('videos:cancel', ({ id }) => asrManager.cancelTask(id));
  wrapHandler('videos:localSummary', ({ id }) => asrManager.performLocalSummary(id));
  wrapHandler('videos:aiSummary', ({ id, confirmed, mode, templateId, compressedOnly }) => asrManager.performAiSummary(id, { confirmed, mode, templateId, compressedOnly }));
  wrapHandler('videos:promptPack', ({ id }) => {
    const n = vnSvc.getVideoNote(db, id);
    if (!n) throw new Error('笔记不存在');
    const text = vnSvc.segmentsToTimestampedText(n.segments) || n.note_markdown;
    if (!text.trim()) throw new Error('还没有逐字稿内容可打包。');
    return vnSvc.buildExternalPromptPack({ title: n.title, subject: n.subject, chapter: n.chapter, transcriptText: text });
  });
  wrapHandler('videos:importExternalNote', ({ id, markdown }) => {
    if (!String(markdown || '').trim()) throw new Error('粘贴的笔记内容为空');
    return vnSvc.updateVideoNote(db, id, {
      note_markdown: String(markdown),
      summary_mode: 'external',
      status: 'done',
      progress: 1,
      stage_text: '已归档外部 AI 生成的笔记',
      error: '',
    });
  });
  wrapHandler('videos:pasteTranscript', ({ id, text }) => {
    const segs = vnSvc.parsePastedTranscript(text);
    if (!segs.length) throw new Error('没有解析到有效文字内容');
    return vnSvc.updateVideoNote(db, id, { segments: segs, status: 'transcribed', progress: 1, stage_text: '已录入文字稿，可开始整理', error: '' });
  });
  wrapHandler('videos:exportMarkdown', async ({ id }) => {
    const n = vnSvc.getVideoNote(db, id);
    if (!n || !n.note_markdown.trim()) throw new Error('笔记内容为空，无法导出');
    const safeName = n.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出 Markdown 笔记',
      defaultPath: path.join(app.getPath('documents'), `${safeName}.md`),
      filters: [{ name: 'Markdown 笔记', extensions: ['md'] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };
    fs.writeFileSync(res.filePath, n.note_markdown, 'utf8');
    return { canceled: false, path: res.filePath };
  });
  wrapHandler('videos:pickFile', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地视频或音频文件',
      properties: ['openFile'],
      filters: [
        { name: '视频文件', extensions: ['mp4', 'mkv', 'avi', 'mov', 'flv', 'wmv', 'webm', 'm4v', 'ts'] },
        { name: '音频文件', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const p = res.filePaths[0];
    return { canceled: false, path: p, name: path.basename(p).replace(/\.[^.]+$/, '') };
  });
  wrapHandler('videos:revealVideo', ({ id }) => {
    const n = vnSvc.getVideoNote(db, id);
    if (!n || !n.video_path || !fs.existsSync(n.video_path)) return '视频文件不在原位置';
    shell.showItemInFolder(n.video_path);
    return null;
  });
  wrapHandler('videos:components', async ({ force }) => asrManager.detectComponents(!!force));
  wrapHandler('videos:installComponents', ({ modelSize, pythonPathOverride }) => asrManager.installComponents({ modelSize, pythonPathOverride }));
  wrapHandler('videos:cancelInstall', () => { asrManager.cancelInstall(); return true; });
  wrapHandler('videos:openToolsDir', async () => {
    fs.mkdirSync(asrManager.modelsDir, { recursive: true });
    return shell.openPath(asrManager.toolsDir);
  });
  wrapHandler('ai:presets', () => aiSvc.AI_PRESETS);
  wrapHandler('ai:test', ({ settings }) => aiSvc.testAIConnection(settings || db.getAllSettings()));

  // ================= 视频笔记 v3 扩展 IPC =================

  // 软删除、回收站与彻底删除
  wrapHandler('videos:softDelete', ({ id }) => {
    asrManager.cancelTask(id);
    if (downloadManager) downloadManager.cancelDownload(id);
    asrManager.stopStreamingSummary(id);
    vnSvc.softDeleteVideoNote(db, id);
    sendToRenderer('app:data-changed', {});
    return true;
  });
  wrapHandler('videos:restore', ({ id }) => { vnSvc.restoreVideoNote(db, id); return true; });
  wrapHandler('videos:purge', ({ id }) => { vnSvc.purgeVideoNote(db, id); return true; });
  wrapHandler('videos:emptyTrash', () => ({ removed: vnSvc.emptyRecycleBin(db) }));

  // 自动保存草稿（编辑停顿后写入 note_markdown 并同步 word_count，刷新/重启不丢失）
  wrapHandler('videos:saveDraft', ({ id, markdown }) => {
    const md = String(markdown == null ? '' : markdown);
    const ts = tu.nowISO();
    db.run('UPDATE video_notes SET note_markdown = ?, draft_markdown = ?, word_count = ?, is_edited = 1, updated_at = ? WHERE id = ?', [md, md, vnSvc.countWords(md), ts, id]);
    // 防抖落盘由 scheduleSave 机制处理（db.run 内部已调 scheduleSave），这里每 2 秒强制 saveNow 一次由心跳兜底
    const nowWc = vnSvc.countWords(md);
    return { saved: true, savedAt: ts, wordCount: nowWc };
  });

  // 统一多格式导出（md / md_time / html / pdf / srt / vtt / txt）
  wrapHandler('videos:export', async ({ id, format = 'md', withTranscript = false }) => {
    const n = vnSvc.getVideoNote(db, id);
    if (!n) throw new Error('笔记不存在');
    const safeName = (n.title || '笔记').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    const docDir = app.getPath('documents');
    const presets = {
      md: { ext: 'md', name: 'Markdown 笔记', title: '导出 Markdown 笔记' },
      md_time: { ext: 'md', name: '带时间戳笔记', title: '导出带时间戳笔记' },
      html: { ext: 'html', name: 'HTML 网页', title: '导出 HTML' },
      pdf: { ext: 'pdf', name: 'PDF 文档', title: '导出 PDF 笔记' },
      srt: { ext: 'srt', name: 'SRT 字幕', title: '导出 SRT 字幕文件' },
      vtt: { ext: 'vtt', name: 'WebVTT 字幕', title: '导出 VTT 字幕文件' },
      txt: { ext: 'txt', name: '带时间戳文本', title: '导出 TXT 文稿' },
    };
    const p = presets[format] || presets.md;
    if (['srt', 'vtt', 'txt'].includes(format) && (!n.segments || !n.segments.length)) {
      throw new Error('该笔记还没有逐字稿片段，无法导出字幕/文稿。');
    }
    const res = await dialog.showSaveDialog(mainWindow, {
      title: p.title,
      defaultPath: path.join(docDir, `${safeName}.${p.ext}`),
      filters: [{ name: p.name, extensions: [p.ext] }],
    });
    if (res.canceled || !res.filePath) return { canceled: true };

    if (format === 'pdf') {
      await pdfSvc.exportNoteToPdf(n, res.filePath, { BrowserWindowClass: BrowserWindow, includeTranscript: withTranscript });
    } else {
      let content = '';
      if (format === 'md') content = (n.note_markdown || n.draft_markdown || '');
      else if (format === 'md_time') content = vnSvc.buildTimestampedNoteMarkdown(n, { withFullTranscript: true });
      else if (format === 'html') content = vnSvc.buildNoteExportHtml(n, { includeTranscript: withTranscript, autoPrint: true });
      else if (format === 'srt') content = '﻿' + vnSvc.buildSrt(n.segments);
      else if (format === 'vtt') content = vnSvc.buildVtt(n.segments);
      else if (format === 'txt') content = '﻿' + vnSvc.buildTimestampedTxt(n.segments);
      fs.writeFileSync(res.filePath, content, 'utf8');
    }
    return { canceled: false, path: res.filePath };
  });

  // 获取可供 <video> 播放的 file:// 地址（优先已生成的预览 MP4）
  wrapHandler('videos:getPlayableUrl', ({ id }) => {
    const n = vnSvc.getVideoNote(db, id);
    if (!n) return { ok: false, reason: '笔记不存在' };
    const pathMod = require('path');
    let playPath = '';
    let usingPreview = false;
    if (n.preview_path && fs.existsSync(n.preview_path)) { playPath = n.preview_path; usingPreview = true; }
    else if (n.video_path && fs.existsSync(n.video_path)) { playPath = n.video_path; }
    if (!playPath) {
      return {
        ok: false,
        reason: n.source_type === 'url' && !n.video_path
          ? '视频尚未下载完成，或下载的临时文件已被自动清理；笔记与文字稿不受影响。'
          : '本地视频文件不存在（可能已被移动或删除）；笔记与文字稿仍可正常查看和编辑。',
      };
    }
    const { pathToFileURL } = require('url');
    return {
      ok: true, url: pathToFileURL(playPath).href, path: playPath, usingPreview,
      codecHint: '若浏览器内核不支持该视频编码（如 HEVC/H.265 或部分 MKV/FLV），可点击下方「生成流畅预览版」。',
    };
  });

  // 后台生成可播放预览 MP4（PyAV 转码 H.264/mpeg4 + AAC，不改原视频）
  wrapHandler('videos:buildPreview', ({ id }) => {
    const n = vnSvc.getVideoNote(db, id);
    if (!n || !n.video_path || !fs.existsSync(n.video_path)) throw new Error('原视频文件不存在，无法生成预览版');
    startPreviewTranscodeTask(id, n.video_path);
    return { started: true };
  });

  // 队列控制与状态
  wrapHandler('videos:pauseTask', ({ id }) => asrManager.pauseTask(id));
  wrapHandler('videos:resumeTask', ({ id }) => asrManager.resumeTask(id));
  wrapHandler('videos:retryTask', ({ id, fromFresh }) => asrManager.retryTask(id, !!fromFresh));
  wrapHandler('videos:queueInfo', () => ({
    queue: [...asrManager.queue],
    activeIds: [...asrManager.activeTasks.keys()],
    streamingIds: asrManager.getStreamingNoteIds(),
    concurrency: asrManager.getConcurrency(),
    activeDownloads: downloadManager ? downloadManager.getActiveDownloads() : [],
  }));
  wrapHandler('videos:taskHistory', ({ id }) => asrManager.getTaskHistory(id));

  // 本地目录扫描与监听
  wrapHandler('videos:pickFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, { title: '选择视频所在文件夹', properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    return { canceled: false, path: res.filePaths[0] };
  });
  wrapHandler('videos:pickFiles', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择一个或多个视频文件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '视频文件', extensions: ['mp4', 'mkv', 'mov', 'avi', 'flv', 'webm', 'ts', 'm4v', 'mpg', 'mpeg', 'wmv'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    return { canceled: false, paths: res.filePaths };
  });

  wrapHandler('videos:libraryList', ({ filter }) => {
    const f = filter || {};
    const cache = librarySvc.readCache(app.getPath('userData'));
    const res = librarySvc.decorateLibraryItems(db, app.getPath('userData'), Object.values(cache.files), f);
    // 异步补齐尚未探测过时长/缩略图的条目
    const needProbe = res.items.filter((it) => !it.missing && !it.probed).map((it) => it.path);
    if (needProbe.length) probeLibraryPathsAsync(needProbe.slice(0, 60));
    return { ...res, folders: librarySvc.listWatchedFolders(db) };
  });

  wrapHandler('videos:scanFolder', ({ folderPath, recursive = true, watchEnabled = false, filter = {} }) => {
    const r = librarySvc.addFolderToLibrary(db, app.getPath('userData'), folderPath, { recursive, watchEnabled });
    librarySvc.syncWatchers(db, app.getPath('userData'), onLibraryWatchFilesAdded);
    probeLibraryPathsAsync(r.paths);
    const cache = librarySvc.readCache(app.getPath('userData'));
    const res = librarySvc.decorateLibraryItems(db, app.getPath('userData'), Object.values(cache.files), { groupBy: 'none', ...filter });
    return { ...r, ...res, folders: librarySvc.listWatchedFolders(db) };
  });

  wrapHandler('videos:libraryAddFiles', ({ filePaths }) => {
    const r = librarySvc.addManualFiles(db, app.getPath('userData'), filePaths || []);
    probeLibraryPathsAsync(r.paths);
    const cache = librarySvc.readCache(app.getPath('userData'));
    return librarySvc.decorateLibraryItems(db, app.getPath('userData'), Object.values(cache.files), {});
  });

  wrapHandler('videos:libraryRemoveItems', ({ paths }) => librarySvc.removePathsFromCache(app.getPath('userData'), paths || []));
  wrapHandler('videos:watchedFolders', () => librarySvc.listWatchedFolders(db));
  wrapHandler('videos:updateFolderSetting', ({ folderId, recursive, watchEnabled }) => {
    const r = librarySvc.setFolderSettings(db, folderId, { recursive, watchEnabled }, app.getPath('userData'), onLibraryWatchFilesAdded);
    return { ...r, folders: librarySvc.listWatchedFolders(db) };
  });
  wrapHandler('videos:removeFolder', ({ folderId, alsoRemoveFiles }) => {
    const r = librarySvc.removeFolderFromLibrary(db, app.getPath('userData'), folderId, !!alsoRemoveFiles);
    librarySvc.syncWatchers(db, app.getPath('userData'), onLibraryWatchFilesAdded);
    return r;
  });

  // 批量把勾选的视频加入转录队列
  wrapHandler('videos:batchTranscribe', ({ paths = [], subject = '408', modelSize = '', autoSummary = 'local', chapter = '' }) => {
    if (!Array.isArray(paths) || !paths.length) throw new Error('请先勾选至少一个视频文件');
    const defaultModel = modelSize || db.getSetting('asr_model_size', 'base') || 'base';
    const created = [];
    const errors = [];
    for (const p of paths) {
      try {
        // 如果同一文件已有正在队列/运行中的笔记则跳过重复添加
        const exist = db.get("SELECT id FROM video_notes WHERE video_path = ? AND deleted_at IS NULL AND status IN ('queued','extracting','transcribing') LIMIT 1", [p]);
        if (exist) { errors.push(`${path.basename(p)}：已在转写队列中`); continue; }
        const n = vnSvc.createVideoNote(db, {
          videoPath: p, subject: subject || '408', chapter,
          modelSize: defaultModel, autoSummary: ['local', 'ai', 'none'].includes(autoSummary) ? autoSummary : 'local',
          initialStatus: 'queued',
        });
        asrManager.enqueueTranscription(n.id, { forceFresh: true });
        created.push(n.id);
      } catch (e) { errors.push(`${path.basename(p)}：${e.message}`); }
    }
    sendToRenderer('app:data-changed', {});
    return { queuedIds: created, count: created.length, errors };
  });

  // 在线视频 yt-dlp
  wrapHandler('videos:ytdlpStatus', () => downloadManager.checkYtDlp());
  wrapHandler('videos:installYtDlp', () => downloadManager.installYtDlp());
  wrapHandler('videos:onlineParse', ({ url }) => downloadManager.parseInfo(url));
  wrapHandler('videos:onlineDownload', ({ url, quality, subject, title, autoSummary, autoClean, autoTranscribe }) => downloadManager.startDownload({
    url, quality, subject: subject || '408', title: title || '', autoSummary: autoSummary || 'local',
    meta: { autoClean, autoTranscribe },
  }));
  wrapHandler('videos:onlineCancel', ({ id }) => downloadManager.cancelDownload(id));
  wrapHandler('videos:onlineRetry', ({ id }) => downloadManager.retryDownload(id));
  wrapHandler('videos:openDownloadsDir', async () => {
    const dir = downloadManager ? downloadManager.downloadsDir : path.join(app.getPath('userData'), 'downloads');
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir);
  });

  // 笔记模板 CRUD
  wrapHandler('templates:list', () => tplSvc.listTemplates(db));
  wrapHandler('templates:save', (tpl) => tplSvc.saveTemplate(db, tpl));
  wrapHandler('templates:delete', ({ id }) => tplSvc.deleteTemplate(db, id));
  wrapHandler('templates:resetBuiltins', () => { tplSvc.seedBuiltinTemplates(db); return tplSvc.listTemplates(db); });

  // 流式总结、停止、单章节重生成与本地接口连接测试
  wrapHandler('videos:streamSummary', ({ id, mode, confirmed, templateId, compressedOnly, resumeFromCheckpoint }) => {
    const resumeCheckpoints = resumeFromCheckpoint ? asrManager.getResumeSummaryCheckpoints(id) : null;
    return asrManager.performStreamingSummary(id, {
      mode: mode || 'cloud_ai', confirmed: confirmed === true,
      templateId: templateId || '', compressedOnly: !!compressedOnly,
      resumeCheckpoints,
    });
  });
  wrapHandler('videos:regenerateSection', ({ id, heading, mode, confirmed, templateId }) => asrManager.regenerateNoteSection(id, { heading, mode, confirmed, templateId }));
  wrapHandler('videos:stopSummary', ({ id }) => asrManager.stopStreamingSummary(id));
  wrapHandler('ai:testLocal', async ({ settings }) => {
    const s = { ...(db ? db.getAllSettings() : {}), ...(settings || {}) };
    const t0 = Date.now();
    // 本地 OpenAI 兼容接口测试（允许空 Key，自动使用占位 ollama）
    const text = await aiSvc.callChatCompletion({
      baseUrl: s.local_llm_base_url,
      apiKey: (s.local_llm_api_key && s.local_llm_api_key.trim()) || 'ollama',
      model: s.local_llm_model,
      messages: [{ role: 'user', content: '请只回复四个字：连接成功' }],
      timeoutMs: 45000, maxTokens: 30, temperature: 0,
    });
    return { ok: true, latencyMs: Date.now() - t0, reply: text };
  });

  // 模型规格与下载/删除管理
  wrapHandler('videos:models', () => ({
    models: asrManager.getModelsStatus().map((m) => ({ ...m, downloadState: asrManager.modelDownloads.get(m.size) || null })),
    modelsDir: asrManager.modelsDir,
  }));
  wrapHandler('videos:downloadModel', ({ size }) => asrManager.downloadModelStandalone(size));
  wrapHandler('videos:cancelModelDownload', ({ size }) => asrManager.cancelModelDownload(size));
  wrapHandler('videos:deleteModel', ({ size }) => asrManager.deleteModel(size));

  // 与考研学习记录、错题本集成
  wrapHandler('videos:listStudySessions', ({ date }) => {
    const d = date || tu.todayStr();
    return db.all('SELECT id, date, block_name, subject, category, planned_start, plan_minutes, actual_seconds, status FROM study_sessions WHERE date = ? ORDER BY planned_start ASC, created_at ASC', [d]);
  });
  wrapHandler('videos:addDurationToSession', ({ id, minutes, sessionId }) => {
    const row = vnSvc.addNoteDurationToSession(db, id, minutes, sessionId || null);
    sendToRenderer('app:data-changed', {});
    return row;
  });
  wrapHandler('videos:questionsToMistakes', ({ id }) => {
    const r = vnSvc.importQuestionsToMistakes(db, id);
    sendToRenderer('app:data-changed', {});
    return r;
  });

  // ================= 软件更新 =================
  wrapHandler('updates:getState', () => updaterManager.getState());
  wrapHandler('updates:getSettings', () => updaterManager.getSettingsSummary());
  wrapHandler('updates:saveSettings', (patch) => updaterManager.saveUpdateSettings(patch || {}));
  wrapHandler('updates:check', ({ manual }) => updaterManager.check({ manual: manual !== false }));
  wrapHandler('updates:download', () => updaterManager.download());
  wrapHandler('updates:cancelDownload', () => { updaterManager.cancelDownload(); return true; });
  wrapHandler('updates:ignore', () => updaterManager.ignoreThisVersion());
  wrapHandler('updates:install', ({ silent }) => updaterManager.install({ silent: silent !== false }));
  wrapHandler('updates:pickLocalDir', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地更新目录',
      defaultPath: updaterManager.getDefaultLocalDir(),
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    return { canceled: false, path: res.filePaths[0] };
  });
  wrapHandler('updates:openLocalDir', async () => {
    const dir = updaterManager.getDefaultLocalDir();
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir);
  });
  wrapHandler('updates:openDownloadDir', async () => {
    const dir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir);
  });
}

// ================= 本地视频目录元数据异步探测 / 监听 / 预览转码辅助 =================
function unpackedMainPy(name) {
  let p = path.join(__dirname, name);
  if (p.includes('app.asar')) p = p.replace('app.asar', 'app.asar.unpacked');
  return p;
}

const probingPathsSet = new Set();
let probeRunning = false;
const probeQueuePaths = [];

function probeLibraryPathsAsync(paths) {
  for (const p of paths || []) {
    if (!p || probingPathsSet.has(p)) continue;
    // 跳过已探测过且在 5 分钟内的（libraryList 已过滤 probed，这里去重防并发重复入队）
    probingPathsSet.add(p);
    probeQueuePaths.push(p);
  }
  pumpProbeQueue();
}

function pumpProbeQueue() {
  if (probeRunning || !probeQueuePaths.length || !db) return;
  probeRunning = true;
  const batch = probeQueuePaths.splice(0, 25);

  (async () => {
    try {
      const pyInfo = await asrManager.resolveAsrPython();
      if (!pyInfo || !pyInfo.ok) return;
      const thumbDir = path.join(app.getPath('userData'), 'tools', 'thumbs');
      const tmpJson = path.join(app.getPath('userData'), 'tools', `probe-task-${Date.now()}-${Math.random().toString(36).slice(2, 5)}.json`);
      fs.mkdirSync(path.dirname(tmpJson), { recursive: true });
      fs.writeFileSync(tmpJson, JSON.stringify({ files: batch, thumbDir, makeThumbs: true }), 'utf8');

      const results = await new Promise((resolve) => {
        const child = require('child_process').spawn(pyInfo.pythonExe, [unpackedMainPy('media_probe.py'), '--input-json', tmpJson], {
          env: asrManager.childEnv(), windowsHide: true, cwd: app.getPath('userData'),
        });
        const items = [];
        let buf = '';
        child.stdout.on('data', (c) => {
          buf += c.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const obj = JSON.parse(line);
              if (obj.path) items.push(obj);
            } catch (_) {}
          }
        });
        child.on('error', () => resolve(items));
        child.on('close', () => resolve(items));
      });

      try { fs.unlinkSync(tmpJson); } catch (_) {}
      if (results.length && db) {
        librarySvc.applyProbeResults(app.getPath('userData'), results);
        sendToRenderer('video-notes:event', { type: 'library-probed', count: results.length });
      }
    } catch (_) {}
  })().finally(() => {
    for (const p of batch) probingPathsSet.delete(p);
    probeRunning = false;
    pumpProbeQueue();
  });
}

function onLibraryWatchFilesAdded(newPaths) {
  probeLibraryPathsAsync(newPaths);
  sendToRenderer('video-notes:event', { type: 'library-files-added', paths: newPaths });
}

const previewJobs = new Map();
function startPreviewTranscodeTask(noteId, inputPath) {
  if (previewJobs.has(noteId)) return;
  previewJobs.set(noteId, true);

  (async () => {
    try {
      const pyInfo = await asrManager.resolveAsrPython();
      if (!pyInfo || !pyInfo.ok) throw new Error('未找到可用的 Python 环境');
      const outDir = path.join(app.getPath('userData'), 'preview-cache');
      fs.mkdirSync(outDir, { recursive: true });
      const outPath = path.join(outDir, `preview_${noteId}.mp4`);
      const tmpJson = path.join(outDir, `transcode-task-${Date.now()}.json`);
      fs.writeFileSync(tmpJson, JSON.stringify({ mode: 'transcode', input: inputPath, output: outPath, maxWidth: 960 }), 'utf8');

      const res = await new Promise((resolve) => {
        const child = require('child_process').spawn(pyInfo.pythonExe, [unpackedMainPy('media_probe.py'), '--input-json', tmpJson], {
          env: asrManager.childEnv(), windowsHide: true,
        });
        let buf = '';
        let errMsg = '';
        child.stdout.on('data', (c) => {
          buf += c.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const obj = JSON.parse(line);
              if (obj.type === 'progress') sendToRenderer('video-notes:event', { type: 'preview-progress', noteId, percent: obj.percent || 0 });
              else if (obj.type === 'error') errMsg = obj.message || '';
            } catch (_) {}
          }
        });
        child.on('error', (e) => resolve({ code: -1, err: e.message }));
        child.on('close', (code) => resolve({ code, err: errMsg }));
      });
      try { fs.unlinkSync(tmpJson); } catch (_) {}
      if (res.code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 1000) {
        vnSvc.updateVideoNote(db, noteId, { previewPath: outPath });
        sendToRenderer('video-notes:event', { type: 'preview-done', noteId, previewPath: outPath });
      } else {
        sendToRenderer('video-notes:event', { type: 'preview-error', noteId, message: res.err || '视频转码预览失败（原文件可能损坏）' });
      }
    } catch (e) {
      sendToRenderer('video-notes:event', { type: 'preview-error', noteId, message: e.message });
    } finally {
      previewJobs.delete(noteId);
    }
  })();
}

function startHeartbeat() {
  lastKnownDate = tu.todayStr();
  setInterval(() => {
    try {
      const now = Date.now();
      tickCount++;
      const today = tu.todayStr(now);
      if (today !== lastKnownDate) {
        lastKnownDate = today;
        blocksSvc.ensureDay(db, today, now);
        sendToRenderer('app:data-changed', { reason: 'new-day' });
        updateTrayMenu();
      }
      // 到点自动开始计时（学习类区块；手动暂停/结束/正在计时其它区块时不触发）
      try {
        const autoStarted = timerSvc.evaluateAutoStart(db, now);
        if (autoStarted) {
          afterDataMutation();
          const fireKey = `auto-start:${today}:${autoStarted.id}`;
          const title = `已自动开始计时：${autoStarted.block_name}`;
          const body = `到达 ${autoStarted.planned_start} 计划学习时间，已自动开始计时。如需暂停或结束可点击首页按钮。`;
          db.run(
            'INSERT OR IGNORE INTO reminder_log (fire_key, title, body, kind, date, fired_at) VALUES (?, ?, ?, ?, ?, ?)',
            [fireKey, title, body, 'auto-start', today, tu.nowISO(now)]
          );
          // 首次插入（changes > 0）才发横幅与声音，防止任何情况下重复提醒
          if (db.db.getRowsModified() > 0) {
            dispatchReminder({
              id: Date.now(),
              fireKey,
              kind: 'auto-start',
              title,
              body,
              date: today,
              sessionId: autoStarted.id,
              ts: now,
              firedAt: now,
            });
          }
        }
      } catch (autoErr) {
        console.error('[auto-start] error:', autoErr);
      }

      // 每秒运行提醒引擎
      const events = reminderSvc.evaluateReminders(db, now);
      for (const ev of events) dispatchReminder(ev);

      // 每 2 秒向渲染端同步时钟（渲染端自身也有本地插值，睡眠唤醒后能快速对齐）
      if (tickCount % 2 === 0 || events.length) {
        sendToRenderer('app:tick', { nowMs: now, today });
      }
      // 每 15 秒兜底保存一次（防止异常断电丢失未落盘的防抖写入）
      if (tickCount % 15 === 0) db.saveNow();
    } catch (err) {
      runtime.lastTickError = String(err && err.stack ? err.stack : err);
      console.error('[heartbeat] error:', err);
    }
  }, 1000);
}

async function bootstrapApp() {
  await app.whenReady();
  db = await Database.open({ dataDir: app.getPath('userData'), wasmPath: getWasmPath() });
  db.autoDailySnapshot();
  blocksSvc.ensureDay(db, tu.todayStr()); // 启动即固化今日计划快照
  applyLoginItem();

  asrManager = new AsrManager({
    db,
    userDataDir: app.getPath('userData'),
    onEvent: (type, payload) => sendToRenderer('video-notes:event', { type, payload }),
    onNotify: (info) => {
      try {
        const settings = db.getAllSettings();
        if (settings.notify_system && Notification.isSupported()) {
          const n = new Notification({ title: info.title, body: info.body, icon: iconPath(), silent: true });
          n.on('click', () => {
            showMainWindow();
            sendToRenderer('app:navigate', { page: 'videos' });
          });
          n.show();
        }
        // 转发给渲染端播放提示音与显示横幅（不弹强弹窗）
        sendToRenderer('app:reminder', {
          kind: 'video-note',
          title: info.title,
          body: info.body,
          dnd: false,
          settingsSnapshot: {
            notify_banner: settings.notify_banner,
            notify_modal: false,
            sound_enabled: settings.sound_enabled,
            sound_type: settings.sound_type,
            volume: settings.volume,
          },
        });
      } catch (_) {}
    },
  });

  // 在线视频下载管理器（yt-dlp），下载完成后自动入转写队列
  downloadManager = new DownloadManager({
    db,
    userDataDir: app.getPath('userData'),
    onEvent: (type, payload) => sendToRenderer('video-notes:event', { type, payload }),
    onNotify: (info) => {
      try {
        const settings = db.getAllSettings();
        if (settings.notify_system && Notification.isSupported()) {
          const n = new Notification({ title: info.title, body: info.body, icon: iconPath(), silent: true });
          n.on('click', () => { showMainWindow(); sendToRenderer('app:navigate', { page: 'videos' }); });
          n.show();
        }
        sendToRenderer('app:reminder', {
          kind: 'video-note', title: info.title, body: info.body, dnd: false,
          settingsSnapshot: {
            notify_banner: settings.notify_banner, notify_modal: false,
            sound_enabled: settings.sound_enabled, sound_type: settings.sound_type, volume: settings.volume,
          },
        });
      } catch (_) {}
    },
    onDownloaded: (noteId) => {
      asrManager.enqueueTranscription(noteId);
    },
  });
  asrManager.downloadManager = downloadManager;
  // 恢复上次开启了「监听文件夹」的目录监听（新文件只进列表，不自动转录）
  try { librarySvc.syncWatchers(db, app.getPath('userData'), onLibraryWatchFilesAdded); } catch (_) {}

  updaterManager = new UpdaterManager({
    db,
    userDataDir: app.getPath('userData'),
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    portableExePath: process.env.PORTABLE_EXECUTABLE_FILE || '',
    appExePath: process.execPath,
    onEvent: (state) => sendToRenderer('app:update-event', state),
    onQuitForInstall: () => {
      try { isQuitting = true; } catch (_) {}
      try {
        const running = timerSvc.getRunningSession(db);
        if (running) timerSvc.pauseTimer(db, Date.now(), running.id);
        db.saveNow();
      } catch (_) {}
      try { if (asrManager) asrManager.shutdown(); } catch (_) {}
      try { if (downloadManager) downloadManager.shutdown(); } catch (_) {}
      try { librarySvc.closeAllWatchers(); } catch (_) {}
      try { if (updaterManager) updaterManager.cancelDownload(); } catch (_) {}
      try { if (tray) tray.destroy(); } catch (_) {}
      try { if (db) db.close(); } catch (_) {}
      isQuitting = true;
    },
  });

  registerIpc();
  createWindow();
  createTray();
  startHeartbeat();

  // 启动 20 秒后静默自动检查一次更新（仅侧边栏提示，绝不弹窗打断学习）
  setTimeout(() => {
    if (!IS_SMOKE && updaterManager && db.getSetting('auto_check_updates', true)) {
      updaterManager.check({ manual: false }).catch(() => {});
    }
  }, 20000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showMainWindow();
  });

  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('before-quit', (event) => {
    isQuitting = true;
    try {
      if (db) {
        const running = timerSvc.getRunningSession(db);
        if (running) timerSvc.pauseTimer(db, Date.now(), running.id);
        db.saveNow();
      }
    } catch (_) {}
    event.preventDefault();
    try { if (asrManager) asrManager.shutdown(); } catch (_) {}
    // 关闭窗口和托盘后真正退出
    setImmediate(() => {
      try { if (tray) tray.destroy(); } catch (_) {}
      try { if (db) db.close(); } catch (_) {}
      app.exit(0);
    });
  });

  if (IS_SMOKE) {
    runSmokeTest().catch((err) => {
      console.error('SMOKE FAILED:', err);
      try {
        const p = app.isPackaged ? path.join(app.getPath('userData'), 'smoke-report.json') : path.join(app.getAppPath(), 'smoke-report.json');
        fs.writeFileSync(p, JSON.stringify({ pass: false, error: String(err.stack || err) }, null, 2));
      } catch (_) {}
      app.exit(1);
    });
  }
}

/** 冒烟测试：真实渲染 Electron 页面、校验 IPC/计时/提醒，截图并生成 smoke-report.json */
async function runSmokeTest() {
  const report = { pass: false, checks: [], consoleErrors: [], screenshots: [] };
  const assert = (cond, msg) => {
    report.checks.push({ msg, pass: !!cond });
    if (!cond) throw new Error('冒烟断言失败：' + msg);
  };

  await new Promise((resolve) => {
    if (mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', resolve);
    else resolve();
  });
  mainWindow.show();
  await new Promise((r) => setTimeout(r, 1200));

  mainWindow.webContents.on('console-message', (...args) => {
    // 兼容 Electron 新版单对象参数与旧版 (event, level, message) 参数，避免触发旧签名弃用警告
    let level = null;
    let msg = '';
    if (args[0] && typeof args[0] === 'object' && args[0].level !== undefined) {
      level = args[0].level;
      msg = String(args[0].message || '');
    } else if (args[1] && typeof args[1] === 'object') {
      level = args[1].level;
      msg = String(args[1].message || '');
    } else {
      level = args[1];
      msg = String(args[2] || '');
    }
    const isErr = level === 'error' || level >= 3;
    if (isErr) {
      if (msg.includes('AudioContext encountered an error')) return; // 无扬声器测试环境日志
      report.consoleErrors.push(msg);
    }
  });

  const reportFilePath = app.isPackaged
    ? path.join(app.getPath('userData'), 'smoke-report.json')
    : path.join(app.getAppPath(), 'smoke-report.json');
  const shotsDir = app.isPackaged
    ? path.join(app.getPath('userData'), 'smoke-screenshots')
    : path.join(__dirname, '..', '..', 'docs', 'screenshots');
  fs.mkdirSync(shotsDir, { recursive: true });

  async function shot(name, keepToasts = false) {
    if (!keepToasts) {
      await mainWindow.webContents.executeJavaScript(`(document.getElementById('toast-stack') || {innerHTML:''}).innerHTML = ''`);
    }
    await new Promise((r) => setTimeout(r, 650));
    const img = await mainWindow.webContents.capturePage();
    const file = path.join(shotsDir, name);
    fs.writeFileSync(file, img.toPNG());
    report.screenshots.push(file);
    report.screenshotMeta = report.screenshotMeta || [];
    const meta = await mainWindow.webContents.executeJavaScript(`({
      file: ${JSON.stringify(name)},
      activeNav: (document.querySelector('.nav-item.active') || {}).getAttribute && document.querySelector('.nav-item.active').getAttribute('data-page'),
      statePage: window.App && App.state && App.state.page,
      title: document.getElementById('page-title').textContent,
      toastCount: document.querySelectorAll('#toast-stack .toast').length,
      remindersReceived: window.__reminderReceived || 0,
    })`).catch((e) => ({ file: name, error: String(e) }));
    report.screenshotMeta.push(meta);
  }

  // 1. 注入全局错误收集 & 基础检查
  const baseCheck = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      window.__smokeErrors = [];
      window.addEventListener('error', e => window.__smokeErrors.push(String(e.message || e)));
      window.addEventListener('unhandledrejection', e => window.__smokeErrors.push(String(e.reason)));
      const boot = await window.api.getBootstrap();
      return {
        hasApi: typeof window.api === 'object',
        sessions: boot.sessions.length,
        timelineRows: document.querySelectorAll('#timeline-list .timeline-item').length,
        settingsTheme: boot.settings.theme,
        dbPath: boot.system.dbPath,
      };
    })()
  `);
  assert(baseCheck.hasApi, 'preload window.api 可用');
  assert(baseCheck.sessions === 12, `今日生成 12 个默认区块（实际 ${baseCheck.sessions}）`);
  assert(baseCheck.timelineRows === 12, '首页时间轴渲染 12 个区块');
  assert(tray !== null, '系统托盘图标已创建');

  // 2. 造一点演示数据用于截图与验证（只在隔离的临时数据目录中）
  await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const b0 = await window.api.getBootstrap();
      const today = b0.today;
      // 构造近 12 天的学习记录与打卡（供热力图与折线图验证）
      for (let i = 1; i <= 12; i++) {
        const d = new Date(today + 'T00:00:00');
        d.setDate(d.getDate() - i);
        const ds = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        const mMath = 120 + ((i * 37) % 110);
        const m408 = 100 + ((i * 53) % 90);
        const mEng = 60 + ((i * 29) % 50);
        await window.api.createManual({ date: ds, blockName: '数学二', subject: '数学二', category: 'exam', actualMinutes: mMath });
        await window.api.createManual({ date: ds, blockName: '408', subject: '408', category: 'exam', actualMinutes: m408 });
        await window.api.createManual({ date: ds, blockName: '英语二词汇', subject: '英语二', category: 'exam', actualMinutes: mEng });
        await window.api.saveCheckin({ date: ds, gains: '完成基础练习', mistake_count: 2 + (i % 4) });
      }
      // 今日：完成起床洗漱（手动调整其实际分钟数），英语二词汇用真实计时器运行
      const b = await window.api.getBootstrap(today);
      const wash = b.sessions[0];
      await window.api.updateSession(wash.id, { actualMinutes: 28, status: 'completed' });
      const firstVocab = b.sessions.find(s => s.block_name === '英语二词汇');
      await window.api.updateSession(firstVocab.id, { actualMinutes: 76, status: 'running', isManual: false });
      const cur = (await window.api.getBootstrap()).sessions.find(s => s.block_name === '英语二词汇');
      await window.api.startTimer(cur.id, 'pause');
      await window.api.toggleTask(cur.tasks[0].id, true);
      await window.api.toggleTask(cur.tasks[1].id, true);
      await window.api.saveMistake({ subject: '数学二', chapter: '高等数学 · 极限', description: '等价无穷小替换在非乘除因子中误用', solution: '加减项不能直接等价替换，先通分或泰勒展开' });
      await window.api.saveMistake({ subject: '408', chapter: '数据结构 · 链表', description: '双链表删除结点时忘记处理前驱指针', solution: '先修改前驱 next，再修改后继 prior，注意边界' });
      await window.api.updateSettings({ theme: 'dark' });
    })()
  `);
  await mainWindow.webContents.executeJavaScript(`window.switchPage('today')`);
  await shot('01-今日计划-深色.png');
  // 向下滚动截图时间轴
  await mainWindow.webContents.executeJavaScript(`document.getElementById('page-content').scrollTop = 900`);
  await shot('02-今日时间轴.png');
  // 浅色主题截图（恢复滚动到顶部）
  await mainWindow.webContents.executeJavaScript(`(async () => { document.getElementById('page-content').scrollTop = 0; await window.api.updateSettings({ theme: 'light' }); window.appDebugSwitchTheme('light'); })()`);
  await shot('03-今日计划-浅色.png');
  await mainWindow.webContents.executeJavaScript(`(async () => { await window.api.updateSettings({ theme: 'dark' }); window.appDebugSwitchTheme('dark'); })()`);

  // 逐页截图
  for (const [page, file] of [
    ['checkin', '04-打卡复盘.png'],
    ['stats', '05-统计分析.png'],
    ['mistakes', '06-错题本.png'],
    ['videos', '06b-视频笔记工作台.png'],
    ['phases', '07-阶段计划.png'],
    ['settings', '08-设置-时间表.png'],
  ]) {
    await mainWindow.webContents.executeJavaScript(`window.switchPage && window.switchPage('${page}')`);
    await new Promise((r) => setTimeout(r, 600));
    await shot(file);
    if (page === 'stats') {
      await mainWindow.webContents.executeJavaScript(`document.getElementById('page-content').scrollTop = 760`);
      await shot('05b-统计趋势折线.png');
    }
  }

  // 软件更新页 UI 检查（仅检查更新与显示，绝不执行安装！）
  const updSmoke = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const tmpRoot = (await window.api.updateGetSettings()).update_local_dir;
      // 在 userData 临时目录下建一个虚拟 9.9.9 更新目录
      return { tmpRoot };
    })()
  `);
  void updSmoke;
  const fakeUpdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ky-fake-upd-'));
  fs.writeFileSync(path.join(fakeUpdDir, '考研学习进度助手-9.9.9-x64.exe'), 'fake-exe-bytes');
  const fakeBuf = fs.readFileSync(path.join(fakeUpdDir, '考研学习进度助手-9.9.9-x64.exe'));
  const fakeSha = require('crypto').createHash('sha256').update(fakeBuf).digest('hex');
  fs.writeFileSync(path.join(fakeUpdDir, 'latest.json'), JSON.stringify({
    version: '9.9.9', notes: '- 测试自动更新流程\n- 此版本仅用于界面测试，不会安装',
    nsis: { filename: '考研学习进度助手-9.9.9-x64.exe', size: fakeBuf.length, sha256: fakeSha },
  }));
  await mainWindow.webContents.executeJavaScript(`
    (async () => {
      await window.api.updateSaveSettings({ update_source_type: 'local', update_local_dir: ${JSON.stringify(fakeUpdDir)} });
      App.state.settingsTab = 'update';
      await window.switchPage('settings');
    })()
  `);
  await new Promise((r) => setTimeout(r, 500));
  await mainWindow.webContents.executeJavaScript(`
    (async () => { await window.api.updateCheck(true); })()
  `);
  await new Promise((r) => setTimeout(r, 1200));
  await mainWindow.webContents.executeJavaScript(`(async () => { const s = await window.api.updateGetState(); if (window.App && App.refreshUpdateStatusBox) App.refreshUpdateStatusBox(s); })()`);
  const updDom = await mainWindow.webContents.executeJavaScript(`({
    hasStatusBox: !!document.getElementById('upd-status-area'),
    textHas999: (document.getElementById('upd-status-area') || {textContent:''}).textContent.includes('9.9.9'),
    sidebarGreen: document.getElementById('btn-sidebar-update').classList.contains('btn-green'),
  })`);
  assert(updDom.hasStatusBox && updDom.textHas999, '软件更新页正确显示发现 v9.9.9 新版本');
  assert(updDom.sidebarGreen, '侧边栏检查更新按钮在新版本可用时变绿提示');
  await shot('08b-软件更新页面.png');
  await mainWindow.webContents.executeJavaScript(`window.api.updateSaveSettings({ update_source_type: 'local', update_local_dir: '' })`);
  await mainWindow.webContents.executeJavaScript(`window.api.updateIgnore()`);
  try { fs.rmSync(fakeUpdDir, { recursive: true, force: true }); } catch (_) {}

  // 提醒横幅效果截图（测试通知 -> 横幅显示）
  await mainWindow.webContents.executeJavaScript(`window.switchPage('today')`);
  await new Promise((r) => setTimeout(r, 400));
  await mainWindow.webContents.executeJavaScript(`window.api.testNotification('分段提醒示例：停止看课，开始动手写代码/画结构')`);
  await shot('09-提醒横幅效果.png', true);

  // 视频笔记：验证字幕解析、本地离线整理、Markdown 渲染与页面切换
  const vnCheck = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const created = await window.api.createVideoNote({ videoPath: '', title: '冒烟测试-泰勒公式笔记', subject: '数学二', chapter: '极限', startNow: false });
      await window.api.pasteVideoTranscript(created.id, '[00:10] 重点强调泰勒展开阶数一定要匹配分母阶数，否则精度不够。\\n[00:25] 注意等价无穷小只能在乘除因子中使用，加减项不能随便替换。\\n[00:45] 洛必达法则要求零比零或者无穷比无穷型未定式。');
      const summarized = await window.api.summarizeVideoLocal(created.id);
      App.state.vnSelectedId = summarized.id;
      App.state.vnTab = 'note';
      App.state.vnEditMode = false;
      await window.switchPage('videos');
      App.state.vnSelectedId = summarized.id;
      await window.App.pages.videos.mount(document.getElementById('page-content'));
      return {
        hasSummary: summarized.note_markdown.includes('核心知识点'),
        cardsRendered: document.querySelectorAll('[data-vn-id]').length,
        previewHtml: document.getElementById('vn-md-preview') ? document.getElementById('vn-md-preview').innerHTML.length : 0,
      };
    })()
  `);
  report.vnCheck = vnCheck;
  assert(vnCheck.hasSummary, '本地离线视频笔记整理生成成功');
  assert(vnCheck.cardsRendered >= 1 && vnCheck.previewHtml > 100, '视频笔记工作台与 Markdown 预览正常渲染');
  await shot('06b-视频笔记工作台-生成结果.png');

  // 视频笔记 v3 扩展冒烟：三入口、本地目录扫描、播放器+三视图联动、模板
  // 主进程准备本地目录扫描用的测试文件夹（隔离在 smoke 的 userData 下）
  const scanDir = path.join(app.getPath('userData'), 'smoke-videos');
  fs.mkdirSync(path.join(scanDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(scanDir, '数据结构-二叉树.mp4'), Buffer.from('fake mp4 header for scan test 1'));
  fs.writeFileSync(path.join(scanDir, '数学-极限.mkv'), Buffer.from('fake mkv header for scan test 2'));
  fs.writeFileSync(path.join(scanDir, '说明.txt'), 'not a video');
  fs.writeFileSync(path.join(scanDir, 'sub', '英语-长难句.flv'), Buffer.from('fake flv content'));
  // 若本机存在测试夹具 MP4，复制到隔离 userData 供真实播放器联动测试
  const fixtureSrc = path.resolve(__dirname, '..', '..', 'tests', 'fixtures', 'cs408-lecture.mp4');
  let realPlayablePath = '';
  if (fs.existsSync(fixtureSrc)) {
    realPlayablePath = path.join(app.getPath('userData'), 'real-lecture-play.mp4');
    fs.copyFileSync(fixtureSrc, realPlayablePath);
  }

  const vn3Res = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const realVideo = ${JSON.stringify(realPlayablePath)};
      const tpls = await window.api.noteTemplatesList();
      const scanPath = ${JSON.stringify(scanDir)};
      // 1. 递归扫描
      const scanned = await window.api.videoScanFolder({ folderPath: scanPath, recursive: true, watchEnabled: false, filter: {} });
      const scanCountOk = scanned.foundCount === 3; // 2 顶层 + 1 子目录（排除 .txt）
      // 2. 主页三 Tab 与合规提示
      window.App.state.vnSelectedId = null;
      await window.switchPage('videos');
      await window.App.pages.videos.mount(document.getElementById('page-content'));
      const has3Tabs = !!document.querySelector('[data-vn3-hometab="local"]') && !!document.querySelector('[data-vn3-hometab="online"]') && !!document.querySelector('[data-vn3-hometab="library"]');
      const localRowsCount = document.querySelectorAll('[data-lib-row-path]').length;
      document.querySelector('[data-vn3-hometab="online"]').click();
      await new Promise(r => setTimeout(r, 250));
      const hasCompliance = document.body.innerText.includes('请仅转录你拥有版权或已获授权的视频');
      document.querySelector('[data-vn3-hometab="local"]').click();
      await new Promise(r => setTimeout(r, 250));

      // 3. 构造带时间戳文稿与 7 节模板的笔记，测试详情联动视图
      const c = await window.api.createVideoNote({ videoPath: realVideo || '', title: 'v3联动详情测试笔记', subject: '408', chapter: '二叉树', startNow: false });
      await window.api.pasteVideoTranscript(c.id, '[00:05] 先序遍历是根左右，大家一定要记住顺序。\\n[00:20] 中序遍历是左根右，注意和先序区分。\\n[00:40] 易错点：非递归遍历时入栈后不要立即输出。\\n[01:05] 已知先序和中序可以唯一确定二叉树。');
      await window.api.summarizeVideoLocal(c.id);
      window.App.state.vnSelectedId = c.id;
      window.App.state.vnTab = 'note';
      await window.App.pages.videos.mount(document.getElementById('page-content'));
      await new Promise(r => setTimeout(r, realVideo ? 1200 : 500));

      const hasPlayerBox = !!document.getElementById('vn3-player-holder');
      const hasExportSel = !!document.getElementById('vn3-export-fmt');
      const secOptions = document.getElementById('vn3-sec-sel') ? document.getElementById('vn3-sec-sel').options.length : 0;
      const tsChips = document.querySelectorAll('.ts-chip[data-seek-sec]').length;

      // 切到全文转录与字幕视图测试
      document.querySelector('[data-vn3-dtab="transcript"]').click();
      await new Promise(r => setTimeout(r, 150));
      const segRows = document.querySelectorAll('#vn3-seg-list .seg-row[data-seg-start]').length;
      let playerDuration = 0;
      let seekJumpedTime = 0;
      if (realVideo) {
        const vid = document.getElementById('vn3-player');
        if (vid && vid.duration) playerDuration = vid.duration;
        const firstRow = document.querySelector('#vn3-seg-list .seg-row[data-seg-start]');
        if (firstRow) firstRow.click();
        await new Promise(r => setTimeout(r, 250));
        const vid2 = document.getElementById('vn3-player');
        if (vid2) seekJumpedTime = vid2.currentTime;
      }
      document.querySelector('[data-vn3-dtab="subtitle"]').click();
      await new Promise(r => setTimeout(r, 150));
      const subRows = document.querySelectorAll('#vn3-seg-list .seg-row').length;
      document.querySelector('[data-vn3-dtab="note"]').click();
      await new Promise(r => setTimeout(r, 150));

      // 关联学习区块与任务列表接口验证
      const qInfo = await window.api.videoQueueInfo();

      return {
        playerDuration, seekJumpedTime,
        tplOk: tpls.length >= 4,
        scanCountOk, localRowsCount, has3Tabs, hasCompliance,
        hasPlayerBox, hasExportSel, secOptions, tsChips, segRows, subRows,
        concurrencyOk: qInfo && qInfo.concurrency >= 1,
      };
    })()
  `);
  report.vn3Check = vn3Res;
  assert(vn3Res.tplOk, '笔记模板内置默认模板数量 >= 4');
  assert(vn3Res.scanCountOk && vn3Res.localRowsCount === 3, '本地目录递归扫描正确过滤视频文件（含子目录）');
  assert(vn3Res.has3Tabs && vn3Res.hasCompliance, '视频笔记主页三入口与版权合规提示正常显示');
  assert(vn3Res.hasPlayerBox && vn3Res.hasExportSel, '左右分栏工作台包含播放器容器与多格式导出控件');
  assert(vn3Res.tsChips >= 3 && vn3Res.secOptions >= 7, '笔记内时间戳跳转标签与单章节重生成下拉正常渲染');
  assert(vn3Res.segRows === 4 && vn3Res.subRows >= 4, '全文转录与字幕三视图切换及文稿渲染正确');
  assert(vn3Res.concurrencyOk, '任务队列信息接口正常（并发数默认 >= 1）');
  if (realPlayablePath) {
    assert(vn3Res.playerDuration > 50, `内嵌播放器成功加载本地 MP4 元数据（时长 ${vn3Res.playerDuration.toFixed(1)}s）`);
    assert(Math.abs(vn3Res.seekJumpedTime - 5) < 3, `点击文稿行使视频跳转到对应时间点播放（跳转至 ${vn3Res.seekJumpedTime.toFixed(2)}s）`);
  }
  await shot('06c-视频详情播放器文稿联动工作台.png');

  // 拍摄主页「本地视频」与「在线视频」入口截图用于验收
  await mainWindow.webContents.executeJavaScript(`
    (async () => {
      window.App.state.vnSelectedId = null;
      await window.switchPage('videos');
      await window.App.pages.videos.mount(document.getElementById('page-content'));
    })()
  `);
  await shot('06d-视频本地目录扫描列表.png');
  await mainWindow.webContents.executeJavaScript(`document.querySelector('[data-vn3-hometab="online"]') && document.querySelector('[data-vn3-hometab="online"]').click()`);
  await shot('06e-视频在线下载入口.png');

  // 切回首页验证后台计时持久化（刷新渲染进程后计时仍在）
  await mainWindow.webContents.executeJavaScript(`window.switchPage && window.switchPage('today')`);
  const beforeReload = await mainWindow.webContents.executeJavaScript(`(async () => { const b = await window.api.getBootstrap(); return b.running ? b.running.elapsedSeconds : -1; })()`);
  mainWindow.webContents.reload();
  await new Promise((r) => setTimeout(r, 1800));
  const afterReload = await mainWindow.webContents.executeJavaScript(`(async () => { if (!window.api) return -1; const b = await window.api.getBootstrap(); return b.running ? b.running.elapsedSeconds : -1; })()`);
  const elapsedAfter = afterReload;
  assert(typeof beforeReload === 'number' && beforeReload >= 0, `刷新前正在计时（已用 ${beforeReload}s）`);
  assert(typeof elapsedAfter === 'number' && elapsedAfter >= beforeReload, `刷新页面后计时未丢失（刷新前 ${beforeReload}s，刷新后 ${elapsedAfter}s）`);

  const testRes = await mainWindow.webContents.executeJavaScript(`window.api.testNotification('冒烟测试自动触发')`);
  assert(!!testRes && !!testRes.event, '测试通知调用成功');

  const dbSize = db.getDbFileSize();
  assert(dbSize > 0 && fs.existsSync(db.dbPath), 'SQLite 数据文件已写入磁盘');

  const errors = await mainWindow.webContents.executeJavaScript(`(window.__smokeErrors || []).concat(window.__appErrors || [])`).catch(() => []);
  report.rendererErrors = errors;
  report.consoleErrors = report.consoleErrors.filter((m) => !m.includes('Autofill') && !m.includes('GPU') && !m.includes('gpu'));
  report.dbSize = dbSize;
  report.pass = report.checks.every((c) => c.pass) && errors.length === 0 && report.consoleErrors.length === 0;
  if (!report.pass) throw new Error('存在控制台或运行时错误：' + JSON.stringify({ errors, consoleErrors: report.consoleErrors }));

  fs.writeFileSync(reportFilePath, JSON.stringify(report, null, 2), 'utf8');
  console.log('SMOKE PASS', reportFilePath, JSON.stringify(report.checks));
  isQuitting = true;
  try { db.saveNow(); db.close(); } catch (_) {}
  app.exit(0);
}

// 单实例锁
const gotLock = IS_SMOKE ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  bootstrapApp().catch((err) => {
    console.error('Fatal startup error:', err);
    dialog.showErrorBox('考研学习进度助手启动失败', String(err && err.stack ? err.stack : err));
    app.exit(1);
  });
}
