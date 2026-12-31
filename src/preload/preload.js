'use strict';

/**
 * 预加载桥接：向渲染进程暴露最小、明确的 API（contextIsolation = true，nodeIntegration = false）。
 * 主进程所有 IPC handler 统一返回 { ok: true, data } 或 { ok: false, error }，这里负责解包并把错误转为 Error。
 */

const { contextBridge, ipcRenderer } = require('electron');

async function invoke(channel, payload) {
  const res = await ipcRenderer.invoke(channel, payload);
  if (res && typeof res === 'object' && 'ok' in res) {
    if (res.ok) return res.data;
    throw new Error(res.error || '操作失败');
  }
  return res;
}

contextBridge.exposeInMainWorld('api', {
  // 启动与总览
  getBootstrap: (date) => invoke('getBootstrap', { date }),
  getDay: (date) => invoke('getDay', { date }),

  // 设置
  getSettings: () => invoke('settings:get'),
  updateSettings: (patch) => invoke('settings:update', patch),

  // 区块模板
  listBlocks: (template) => invoke('blocks:list', { template }),
  saveBlock: (block) => invoke('blocks:save', block),
  deleteBlock: (id) => invoke('blocks:delete', { id }),
  reorderBlocks: (template, ids) => invoke('blocks:reorder', { template, ids }),
  resetTemplate: (template) => invoke('blocks:reset', { template }),
  copyTemplate: (from, to) => invoke('blocks:copy', { from, to }),
  syncTodayPending: () => invoke('blocks:syncToday'),
  setSleepReminder: (enabled) => invoke('sleep:set', { enabled }),

  // 计时器
  startTimer: (sessionId, switchMode = 'end') => invoke('timer:start', { sessionId, switchMode }),
  pauseTimer: (sessionId) => invoke('timer:pause', { sessionId }),
  stopTimer: (sessionId, explicitStatus = null) => invoke('timer:stop', { sessionId, explicitStatus }),
  markComplete: (sessionId) => invoke('timer:complete', { sessionId }),
  skipSession: (sessionId) => invoke('timer:skip', { sessionId }),
  resetToPending: (sessionId) => invoke('timer:reset', { sessionId }),

  // 学习记录与任务
  updateSession: (id, patch) => invoke('session:update', { id, patch }),
  createManual: (input) => invoke('session:createManual', input),
  deleteSession: (id) => invoke('session:delete', { id }),
  addTask: (sessionId, content) => invoke('task:add', { sessionId, content }),
  toggleTask: (taskId, completed) => invoke('task:toggle', { taskId, completed }),
  editTask: (taskId, content) => invoke('task:edit', { taskId, content }),
  deleteTask: (taskId) => invoke('task:delete', { taskId }),

  // 提醒
  testNotification: (customText) => invoke('reminder:test', { customText }),
  getNotificationHistory: (date) => invoke('reminder:history', { date }),

  // 统计与打卡
  getStatsOverview: () => invoke('stats:overview'),
  getCheckin: (date) => invoke('checkin:get', { date }),
  saveCheckin: (input) => invoke('checkin:save', input),
  deleteCheckin: (date) => invoke('checkin:delete', { date }),
  getMonthCalendar: (year, month) => invoke('checkin:calendar', { year, month }),

  // 错题本
  listMistakes: (filter) => invoke('mistakes:list', filter || {}),
  saveMistake: (input) => invoke('mistakes:save', input),
  reviewMistake: (id) => invoke('mistakes:review', { id }),
  deleteMistake: (id) => invoke('mistakes:delete', { id }),
  getMistakeMeta: () => invoke('mistakes:meta'),

  // 阶段计划
  listPhases: () => invoke('phases:list'),
  savePhase: (input) => invoke('phases:savePhase', input),
  deletePhase: (id) => invoke('phases:deletePhase', { id }),
  saveMilestone: (input) => invoke('phases:saveMilestone', input),
  toggleMilestone: (id, completed) => invoke('phases:toggleMilestone', { id, completed }),
  deleteMilestone: (id) => invoke('phases:deleteMilestone', { id }),
  resetDefaultPhases: () => invoke('phases:reset'),

  // 数据备份与系统
  exportJSON: () => invoke('backup:exportJSON'),
  pickJSONBackup: () => invoke('backup:pickJSON'),
  restoreJSON: (rawText) => invoke('backup:restoreJSON', { rawText }),
  exportCSV: (kind) => invoke('backup:exportCSV', { kind }),
  openDataDir: () => invoke('sys:openDataDir'),
  openBackupsDir: () => invoke('sys:openBackupsDir'),
  openWindowsNotificationSettings: () => invoke('sys:openWinNotifySettings'),
  createSnapshot: () => invoke('backup:createSnapshot'),
  listSnapshots: () => invoke('backup:listSnapshots'),
  restoreSnapshot: (snapshotPath) => invoke('backup:restoreSnapshot', { snapshotPath }),
  clearStudyRecords: () => invoke('backup:clearRecords'),
  factoryReset: () => invoke('backup:factoryReset'),
  minimizeToTray: () => invoke('win:minimizeToTray'),
  quitApp: () => invoke('win:quitApp'),
  notifyContentHeight: () => invoke('sys:ping'),

  // 视频笔记与本地转写、AI 总结
  listVideoNotes: (filter) => invoke('videos:list', { filter }),
  getVideoNote: (id) => invoke('videos:get', { id }),
  createVideoNote: (input) => invoke('videos:create', input),
  updateVideoNote: (id, patch) => invoke('videos:update', { id, patch }),
  deleteVideoNote: (id) => invoke('videos:delete', { id }),
  startVideoTranscribe: (id) => invoke('videos:startTranscribe', { id }),
  cancelVideoTask: (id) => invoke('videos:cancel', { id }),
  summarizeVideoLocal: (id) => invoke('videos:localSummary', { id }),
  summarizeVideoAI: (id) => invoke('videos:aiSummary', { id }),
  videoPromptPack: (id) => invoke('videos:promptPack', { id }),
  importExternalNote: (id, markdown) => invoke('videos:importExternalNote', { id, markdown }),
  pasteVideoTranscript: (id, text) => invoke('videos:pasteTranscript', { id, text }),
  exportVideoMarkdown: (id) => invoke('videos:exportMarkdown', { id }),
  revealVideoFile: (id) => invoke('videos:revealVideo', { id }),
  pickVideoFile: () => invoke('videos:pickFile'),
  videoComponents: (force) => invoke('videos:components', { force: !!force }),
  installVideoComponents: (opts) => invoke('videos:installComponents', opts || {}),
  cancelVideoInstall: () => invoke('videos:cancelInstall'),
  openVideoToolsDir: () => invoke('videos:openToolsDir'),
  aiPresets: () => invoke('ai:presets'),
  testAISettings: (settings) => invoke('ai:test', { settings }),

  // 视频笔记 v3 扩展接口
  softDeleteVideoNote: (id) => invoke('videos:softDelete', { id }),
  restoreVideoNote: (id) => invoke('videos:restore', { id }),
  purgeVideoNote: (id) => invoke('videos:purge', { id }),
  emptyVideoTrash: () => invoke('videos:emptyTrash'),
  saveVideoDraft: (id, markdown) => invoke('videos:saveDraft', { id, markdown }),
  exportVideoNote: (id, format, withTranscript = false) => invoke('videos:export', { id, format, withTranscript }),
  getVideoPlayableUrl: (id) => invoke('videos:getPlayableUrl', { id }),
  buildVideoPreview: (id) => invoke('videos:buildPreview', { id }),
  startVideoTranscribeOpts: (id, opts) => invoke('videos:startTranscribe', { id, ...(opts || {}) }),
  pauseVideoTask: (id) => invoke('videos:pauseTask', { id }),
  resumeVideoTask: (id) => invoke('videos:resumeTask', { id }),
  retryVideoTask: (id, fromFresh = false) => invoke('videos:retryTask', { id, fromFresh }),
  videoQueueInfo: () => invoke('videos:queueInfo'),
  videoTaskHistory: (id) => invoke('videos:taskHistory', { id }),
  pickVideoFolder: () => invoke('videos:pickFolder'),
  pickVideoFiles: () => invoke('videos:pickFiles'),
  videoLibraryList: (filter) => invoke('videos:libraryList', filter || {}),
  videoScanFolder: (opts) => invoke('videos:scanFolder', opts || {}),
  videoLibraryAddFiles: (filePaths) => invoke('videos:libraryAddFiles', { filePaths }),
  videoLibraryRemoveItems: (paths) => invoke('videos:libraryRemoveItems', { paths }),
  videoWatchedFolders: () => invoke('videos:watchedFolders'),
  videoUpdateFolderSetting: (opts) => invoke('videos:updateFolderSetting', opts || {}),
  videoRemoveFolder: (opts) => invoke('videos:removeFolder', opts || {}),
  videoBatchTranscribe: (opts) => invoke('videos:batchTranscribe', opts || {}),
  videoOnlineYtdlpStatus: () => invoke('videos:ytdlpStatus'),
  videoOnlineInstallYtdlp: () => invoke('videos:installYtDlp'),
  videoOnlineParse: (url) => invoke('videos:onlineParse', { url }),
  videoOnlineDownload: (opts) => invoke('videos:onlineDownload', opts || {}),
  videoOnlineCancel: (id) => invoke('videos:onlineCancel', { id }),
  videoOnlineRetry: (id) => invoke('videos:onlineRetry', { id }),
  noteTemplatesList: () => invoke('templates:list'),
  noteTemplatesSave: (tpl) => invoke('templates:save', tpl),
  noteTemplatesDelete: (id) => invoke('templates:delete', { id }),
  noteTemplatesResetBuiltins: () => invoke('templates:resetBuiltins'),
  streamVideoSummary: (opts) => invoke('videos:streamSummary', opts || {}),
  regenerateNoteSection: (opts) => invoke('videos:regenerateSection', opts || {}),
  stopVideoSummary: (id) => invoke('videos:stopSummary', { id }),
  testLocalLLM: (settings) => invoke('ai:testLocal', { settings }),
  videoModelsStatus: () => invoke('videos:models'),
  videoDownloadModel: (size) => invoke('videos:downloadModel', { size }),
  videoCancelModelDownload: (size) => invoke('videos:cancelModelDownload', { size }),
  videoDeleteModel: (size) => invoke('videos:deleteModel', { size }),
  videoStudySessions: (date) => invoke('videos:listStudySessions', { date }),
  videoAddDurationToSession: (opts) => invoke('videos:addDurationToSession', opts || {}),
  videoQuestionsToMistakes: (id) => invoke('videos:questionsToMistakes', { id }),
  openVideoDownloadsDir: () => invoke('videos:openDownloadsDir'),
  onVideoNotesEvent: (cb) => {
    const fn = (_e, msg) => cb(msg.type, msg.payload);
    ipcRenderer.on('video-notes:event', fn);
    return () => ipcRenderer.removeListener('video-notes:event', fn);
  },

  // 软件更新
  updateGetState: () => invoke('updates:getState'),
  updateGetSettings: () => invoke('updates:getSettings'),
  updateSaveSettings: (patch) => invoke('updates:saveSettings', patch),
  updateCheck: (manual = true) => invoke('updates:check', { manual }),
  updateDownload: () => invoke('updates:download'),
  updateCancelDownload: () => invoke('updates:cancelDownload'),
  updateIgnore: () => invoke('updates:ignore'),
  updateInstall: (silent = true) => invoke('updates:install', { silent }),
  updatePickLocalDir: () => invoke('updates:pickLocalDir'),
  updateOpenLocalDir: () => invoke('updates:openLocalDir'),
  updateOpenDownloadDir: () => invoke('updates:openDownloadDir'),
  onUpdateEvent: (cb) => {
    const fn = (_e, state) => cb(state);
    ipcRenderer.on('app:update-event', fn);
    return () => ipcRenderer.removeListener('app:update-event', fn);
  },

  // 主进程推送订阅
  onTick: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('app:tick', fn);
    return () => ipcRenderer.removeListener('app:tick', fn);
  },
  onReminder: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('app:reminder', fn);
    return () => ipcRenderer.removeListener('app:reminder', fn);
  },
  onDataChanged: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('app:data-changed', fn);
    return () => ipcRenderer.removeListener('app:data-changed', fn);
  },
  onDataReloaded: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('app:data-reloaded', fn);
    return () => ipcRenderer.removeListener('app:data-reloaded', fn);
  },
  onNavigate: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('app:navigate', fn);
    return () => ipcRenderer.removeListener('app:navigate', fn);
  },
  // 测试辅助（冒烟测试注入错误收集器用）
  _isElectron: true,
});
