'use strict';

/**
 * 本地视频目录扫描、缓存与文件夹监听服务（纯 Node fs + SQLite，可单元测试）
 * - 支持递归子文件夹扫描（开关）
 * - 常见视频格式：mp4, mkv, mov, avi, flv, webm, ts, m4v, mpg, mpeg, wmv
 * - 扫描结果缓存于 <userData>/tools/library-cache.json；目录与监听设置持久化在 watched_folders 表
 * - fs.watch 监听新放入的视频：自动出现在列表但不自动开始转录（需用户勾选确认）
 * - 文件被移动/删除/不可读时标记 missing 与原因，不抛出导致程序崩溃
 */

const fs = require('fs');
const path = require('path');
const { nowISO } = require('./time-utils');

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.avi', '.flv', '.webm', '.ts', '.m4v', '.mpg', '.mpeg', '.wmv']);
const SKIP_DIR_NAMES = new Set(['$recycle.bin', 'system volume information', 'node_modules', '.git', '__pycache__']);

const watchers = new Map(); // key: resolved folder path -> { watcher, pending:Set, timer }

function normKey(p) {
  return path.resolve(String(p)).toLowerCase();
}

function isVideoFile(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return VIDEO_EXTS.has(ext);
}

function cacheFilePath(userDataDir) {
  return path.join(userDataDir, 'tools', 'library-cache.json');
}

function readCache(userDataDir) {
  try {
    const fp = cacheFilePath(userDataDir);
    if (!fs.existsSync(fp)) return { files: {} };
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!obj || typeof obj.files !== 'object' || !obj.files) return { files: {} };
    return obj;
  } catch (_) {
    return { files: {} };
  }
}

function writeCache(userDataDir, cache) {
  try {
    const fp = cacheFilePath(userDataDir);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = fp + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache), 'utf8');
    fs.renameSync(tmp, fp);
  } catch (e) {
    console.warn('[library] write cache failed:', e.message);
  }
}

/** 纯扫描目录（不读缓存、不探测时长），返回磁盘上发现的视频文件条目 */
function scanDirectory(dirPath, { recursive = true, maxDepth = 8 } = {}) {
  const results = [];
  const errors = [];

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      errors.push({ dir, reason: '无法读取目录：' + (e.message || e.code) });
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      try {
        if (ent.isDirectory()) {
          if (ent.name.startsWith('.') || SKIP_DIR_NAMES.has(ent.name.toLowerCase())) continue;
          if (recursive) walk(full, depth + 1);
        } else if (ent.isFile() || ent.isSymbolicLink()) {
          if (!isVideoFile(ent.name)) continue;
          results.push(makeDiskItem(full));
        }
      } catch (e) {
        results.push({
          path: full, name: ent.name, dir,
          ext: path.extname(ent.name).toLowerCase(),
          size: 0, mtimeMs: 0, readable: false, missing: true,
          errorReason: '无法访问文件：' + (e.message || e.code),
        });
      }
    }
  }

  if (!dirPath || !fs.existsSync(dirPath)) {
    throw new Error('所选文件夹不存在：' + String(dirPath || ''));
  }
  const st = fs.statSync(dirPath);
  if (!st.isDirectory()) throw new Error('所选路径不是一个文件夹：' + dirPath);

  walk(dirPath, 0);
  results.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return { items: results, errors };
}

function makeDiskItem(full) {
  let size = 0;
  let mtimeMs = 0;
  let readable = true;
  let errorReason = '';
  try {
    const st = fs.statSync(full);
    size = st.size;
    mtimeMs = Math.floor(st.mtimeMs);
    if (size <= 0) {
      readable = false;
      errorReason = '文件大小为 0（可能仍在复制中或文件为空）';
    }
    fs.accessSync(full, fs.constants.R_OK);
  } catch (e) {
    readable = false;
    errorReason = '文件已移动、删除或无法读取：' + (e.code || e.message);
  }
  return {
    path: full,
    name: path.basename(full),
    dir: path.dirname(full),
    ext: path.extname(full).toLowerCase(),
    size,
    mtimeMs,
    readable,
    missing: !readable,
    errorReason,
  };
}

/** 合并磁盘最新状态、缓存元数据（时长/缩略图/编码）与数据库中的转录笔记状态 */
function decorateLibraryItems(db, userDataDir, rawList, filter = {}) {
  const cache = readCache(userDataDir);
  // 每个文件路径对应最近一篇未删除笔记（用于显示转录状态与已关联科目）
  const noteByPath = new Map();
  const rows = db.all('SELECT id, video_path, title, status, progress, subject, updated_at FROM video_notes WHERE video_path != ? ORDER BY updated_at DESC', ['']);
  for (const r of rows) {
    const k = normKey(r.video_path);
    if (!noteByPath.has(k)) noteByPath.set(k, r);
  }

  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const k = normKey(item.path);
    if (seen.has(k)) continue;
    seen.add(k);

    const disk = makeDiskItem(item.path);
    const cached = cache.files[k] || {};
    const note = noteByPath.get(k) || null;

    let transState = 'not_transcribed';
    let stateLabel = '未转录';
    let stateReason = '';
    if (disk.missing) {
      transState = 'missing';
      stateLabel = '文件失效';
      stateReason = disk.errorReason || cached.errorReason || '文件已移动或删除';
    } else if (note) {
      if (note.status === 'done') { transState = 'done'; stateLabel = '已完成笔记'; }
      else if (note.status === 'transcribed') { transState = 'transcribed'; stateLabel = '已转录（待总结）'; }
      else if (['queued', 'extracting', 'transcribing', 'summarizing', 'downloading'].includes(note.status)) { transState = 'active'; stateLabel = '处理中 ' + Math.round((note.progress || 0) * 100) + '%'; }
      else if (note.status === 'paused') { transState = 'paused'; stateLabel = '已暂停（可续转）'; }
      else { transState = 'error'; stateLabel = '上次未完成（可重试）'; }
    }

    const groupBy = filter.groupBy || 'none';
    let groupLabel = '';
    if (groupBy === 'folder') groupLabel = path.basename(disk.dir) || disk.dir;
    else if (groupBy === 'subject') groupLabel = (note && note.subject) || '未指定科目';

    out.push({
      ...disk,
      size: disk.size || Number(cached.fileSize || 0),
      mtimeMs: disk.mtimeMs || Number(cached.mtimeMs || 0),
      duration: cached.duration != null ? Number(cached.duration) : null,
      codec: cached.codec || '',
      width: Number(cached.width || 0),
      height: Number(cached.height || 0),
      thumbPath: cached.thumbPath || '',
      probed: cached.duration != null || !!cached.probedAt,
      probeError: cached.probeError || '',
      noteId: note ? note.id : null,
      noteTitle: note ? note.title : '',
      noteSubject: note ? note.subject : '',
      noteStatus: note ? note.status : '',
      noteProgress: note ? Number(note.progress || 0) : 0,
      transState,
      stateLabel,
      stateReason,
      groupLabel,
    });
  }

  // 过滤
  const kw = String(filter.keyword || '').trim().toLowerCase();
  const statusFilter = filter.statusFilter || 'all';
  const filtered = out.filter((it) => {
    if (kw && !it.name.toLowerCase().includes(kw) && !it.dir.toLowerCase().includes(kw)) return false;
    if (statusFilter !== 'all') {
      if (statusFilter === 'not_done' && (it.transState === 'done' || it.transState === 'transcribed')) return false;
      else if (statusFilter !== 'not_done' && it.transState !== statusFilter) return false;
    }
    if (filter.dirPrefix && !it.dir.toLowerCase().startsWith(String(filter.dirPrefix).toLowerCase())) return false;
    return true;
  });

  const groupMap = new Map();
  if (filter.groupBy && filter.groupBy !== 'none') {
    for (const it of filtered) {
      const g = it.groupLabel || '其它';
      if (!groupMap.has(g)) groupMap.set(g, []);
      groupMap.get(g).push(it);
    }
  }
  return { items: filtered, groups: groupMap.size ? Object.fromEntries(groupMap) : null, total: out.length };
}

function mergePathsIntoCache(userDataDir, filePaths) {
  const cache = readCache(userDataDir);
  let added = 0;
  for (const p of filePaths || []) {
    if (!p || !isVideoFile(p)) continue;
    const k = normKey(p);
    if (!cache.files[k]) {
      cache.files[k] = { path: path.resolve(p), fileSize: 0, mtimeMs: 0, addedAt: nowISO() };
      added++;
    } else {
      cache.files[k].path = path.resolve(p);
    }
  }
  if (added) writeCache(userDataDir, cache);
  return added;
}

function addFolderToLibrary(db, userDataDir, folderPath, { recursive = true, watchEnabled = false } = {}) {
  const resolved = path.resolve(folderPath);
  const { items, errors } = scanDirectory(resolved, { recursive });
  const ts = nowISO();
  const existing = db.get('SELECT id FROM watched_folders WHERE path = ?', [resolved]);
  let folderId = existing ? existing.id : 'wf_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  if (existing) {
    db.run('UPDATE watched_folders SET recursive = ?, watch_enabled = ?, last_scanned_at = ?, updated_at = ? WHERE id = ?', [recursive ? 1 : 0, watchEnabled ? 1 : 0, ts, ts, folderId]);
  } else {
    db.run('INSERT INTO watched_folders (id, path, recursive, watch_enabled, last_scanned_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [folderId, resolved, recursive ? 1 : 0, watchEnabled ? 1 : 0, ts, ts, ts]);
  }

  // 合并进缓存（保留已有探测元数据）
  const cache = readCache(userDataDir);
  let newCount = 0;
  for (const it of items) {
    const k = normKey(it.path);
    if (!cache.files[k]) {
      cache.files[k] = { path: it.path, duration: null, thumbPath: '', addedAt: ts };
      newCount++;
    }
  }
  writeCache(userDataDir, cache);
  db.saveNow();
  return { folderId, foundCount: items.length, newCount, scanErrors: errors, paths: items.map((x) => x.path) };
}

function addManualFiles(db, userDataDir, filePaths) {
  const ts = nowISO();
  const cache = readCache(userDataDir);
  let newCount = 0;
  const paths = [];
  for (const p of filePaths || []) {
    if (!p || !isVideoFile(p)) continue;
    const resolved = path.resolve(p);
    const k = normKey(resolved);
    if (!cache.files[k]) {
      cache.files[k] = { path: resolved, duration: null, thumbPath: '', addedAt: ts };
      newCount++;
    }
    paths.push(resolved);
  }
  writeCache(userDataDir, cache);
  return { newCount, totalPicked: paths.length, paths };
}

function listWatchedFolders(db) {
  return db.all('SELECT * FROM watched_folders ORDER BY created_at ASC').map((r) => ({
    ...r,
    recursive: r.recursive !== 0,
    watch_enabled: r.watch_enabled !== 0,
  }));
}

function removeFolderFromLibrary(db, userDataDir, folderId, alsoRemoveFiles = false) {
  const row = db.get('SELECT * FROM watched_folders WHERE id = ?', [folderId]);
  if (!row) return { removed: false };
  // 先关闭该目录监听（即便表行稍后删除，立即释放句柄）
  closeWatcherForPath(row.path);
  db.run('DELETE FROM watched_folders WHERE id = ?', [folderId]);
  db.saveNow();
  if (alsoRemoveFiles) {
    const cache = readCache(userDataDir);
    const prefix = row.path.toLowerCase() + path.sep;
    for (const k of Object.keys(cache.files)) {
      const p = String(cache.files[k].path || '').toLowerCase();
      if (p.startsWith(prefix) || p === row.path.toLowerCase()) delete cache.files[k];
    }
    writeCache(userDataDir, cache);
  }
  return { removed: true, folderPath: row.path };
}

function setFolderSettings(db, folderId, { recursive, watchEnabled }, userDataDir, onFilesAdded) {
  const row = db.get('SELECT * FROM watched_folders WHERE id = ?', [folderId]);
  if (!row) throw new Error('目录记录不存在');
  const rec = recursive !== undefined ? (recursive ? 1 : 0) : row.recursive;
  const we = watchEnabled !== undefined ? (watchEnabled ? 1 : 0) : row.watch_enabled;
  const ts = nowISO();
  db.run('UPDATE watched_folders SET recursive = ?, watch_enabled = ?, updated_at = ? WHERE id = ?', [rec, we, ts, folderId]);
  db.saveNow();
  return syncWatchers(db, userDataDir, onFilesAdded);
}

function closeWatcherForPath(p) {
  const key = path.resolve(p);
  const entry = watchers.get(key);
  if (entry) {
    try { entry.watcher.close(); } catch (_) {}
    if (entry.timer) clearTimeout(entry.timer);
    watchers.delete(key);
  }
}

function closeAllWatchers() {
  for (const key of [...watchers.keys()]) closeWatcherForPath(key);
}

/** 同步 fs.watch：只监听 watch_enabled=1 的目录；新视频自动进列表但不自动开始转录 */
function syncWatchers(db, userDataDir, onFilesAdded) {
  const rows = db.all('SELECT * FROM watched_folders WHERE watch_enabled = 1');
  const keep = new Set();

  for (const r of rows) {
    const folderPath = path.resolve(r.path);
    keep.add(folderPath);
    if (watchers.has(folderPath)) continue;
    if (!fs.existsSync(folderPath)) continue;
    const recursive = r.recursive !== 0;
    const pending = new Set();
    let timer = null;
    try {
      const w = fs.watch(folderPath, { recursive }, (_eventType, filename) => {
        if (filename) {
          const fn = String(filename);
          if (isVideoFile(fn)) {
            pending.add(path.resolve(folderPath, fn));
          } else if (fn.includes('*') || fn.includes('?')) {
            // 某些编辑器临时文件名异常，忽略
          } else if (!path.extname(fn)) {
            // 可能是新建子文件夹，稍后整目录轻扫一次
            pending.add('__RESCAN__');
          }
        } else {
          pending.add('__RESCAN__');
        }
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          const batch = [...pending];
          pending.clear();
          timer = null;
          const foundNew = [];
          const toScanAll = batch.includes('__RESCAN__');
          try {
            if (toScanAll) {
              const scanned = scanDirectory(folderPath, { recursive });
              const cache = readCache(userDataDir);
              for (const it of scanned.items) {
                const k = normKey(it.path);
                if (!cache.files[k]) {
                  cache.files[k] = { path: it.path, duration: null, thumbPath: '', addedAt: nowISO() };
                  foundNew.push(it.path);
                }
              }
              writeCache(userDataDir, cache);
            } else {
              const cache = readCache(userDataDir);
              let changed = false;
              for (const fp of batch) {
                if (!isVideoFile(fp) || !fs.existsSync(fp)) continue;
                const k = normKey(fp);
                if (!cache.files[k]) {
                  cache.files[k] = { path: fp, duration: null, thumbPath: '', addedAt: nowISO() };
                  foundNew.push(fp);
                  changed = true;
                }
              }
              if (changed) writeCache(userDataDir, cache);
            }
          } catch (e) {
            console.warn('[library] watch scan error:', e.message);
          }
          if (foundNew.length && typeof onFilesAdded === 'function') {
            onFilesAdded(foundNew.map((p) => path.resolve(p)));
          }
        }, 1500);
      });
      w.on('error', (err) => {
        console.warn('[library] fs.watch error on', folderPath, err.message);
        closeWatcherForPath(folderPath);
      });
      watchers.set(folderPath, { watcher: w, pending, timer });
    } catch (e) {
      console.warn('[library] cannot watch folder:', folderPath, e.message);
    }
  }

  for (const key of [...watchers.keys()]) {
    if (!keep.has(key)) closeWatcherForPath(key);
  }
  return { watchingCount: watchers.size };
}

/** 供外部查询（用于测试或检查监听是否生效） */
function getWatchingPaths() {
  return [...watchers.keys()];
}

/** 更新缓存中的媒体探测结果（时长/编码/缩略图/大小） */
function applyProbeResults(userDataDir, results) {
  const cache = readCache(userDataDir);
  for (const r of results || []) {
    if (!r || !r.path) continue;
    const k = normKey(r.path);
    const cur = cache.files[k] || { path: r.path };
    cur.path = r.path;
    if (r.ok) {
      if (r.duration != null) cur.duration = r.duration;
      if (r.codec !== undefined) cur.codec = r.codec;
      if (r.width) cur.width = r.width;
      if (r.height) cur.height = r.height;
      if (r.size) cur.fileSize = r.size;
      if (r.mtimeMs) cur.mtimeMs = r.mtimeMs;
      if (r.thumbPath) cur.thumbPath = r.thumbPath;
      cur.probedAt = nowISO();
      cur.probeError = r.thumbError || '';
    } else {
      cur.probeError = r.error || '媒体解析失败（文件可能损坏或格式不受支持）';
    }
    cache.files[k] = cur;
  }
  writeCache(userDataDir, cache);
}

module.exports = {
  VIDEO_EXTS,
  isVideoFile,
  scanDirectory,
  decorateLibraryItems,
  mergePathsIntoCache,
  addFolderToLibrary,
  addManualFiles,
  listWatchedFolders,
  removeFolderFromLibrary,
  setFolderSettings,
  syncWatchers,
  closeAllWatchers,
  getWatchingPaths,
  applyProbeResults,
  readCache,
};

function removePathsFromCache(userDataDir, paths) {
  const cache = readCache(userDataDir);
  const keys = new Set((paths || []).map((p) => normKey(p)));
  let removed = 0;
  for (const k of Object.keys(cache.files)) {
    if (keys.has(k)) { delete cache.files[k]; removed++; }
  }
  writeCache(userDataDir, cache);
  return { removed };
}
module.exports.removePathsFromCache = removePathsFromCache;
