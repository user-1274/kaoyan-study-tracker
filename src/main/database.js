'use strict';

/**
 * 本地 SQLite 持久化封装（sql.js WASM，零原生编译，Windows 免装数据库驱动）。
 * - 数据库文件为标准 SQLite 3 格式，可用任意 SQLite 工具直接打开。
 * - 写入策略：内存执行 + 防抖原子落盘（先写 .tmp 再 rename），事务提交后自动触发保存。
 * - 结构升级：PRAGMA user_version 迁移表，按版本递增执行，绝不清空已有数据。
 */

const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const { DEFAULT_SETTINGS, buildDefaultBlocks, buildDefaultPhases } = require('./defaults');
const { nowISO } = require('./time-utils');

const SCHEMA_VERSION = 3;

const MIGRATIONS = [
  {
    version: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS blocks (
        id TEXT PRIMARY KEY,
        template TEXT NOT NULL DEFAULT 'weekday',
        tpl_key TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        subject TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'exam',
        start_time TEXT NOT NULL DEFAULT '09:00',
        plan_minutes INTEGER,
        steps TEXT NOT NULL DEFAULT '[]',
        reminders TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        color TEXT NOT NULL DEFAULT '#6366f1',
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_blocks_tpl ON blocks(template, enabled, sort_order)`,
      `CREATE TABLE IF NOT EXISTS study_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        block_id TEXT,
        block_name TEXT NOT NULL,
        subject TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'exam',
        planned_start TEXT,
        plan_minutes INTEGER,
        reminders TEXT NOT NULL DEFAULT '[]',
        start_time TEXT,
        end_time TEXT,
        actual_seconds INTEGER NOT NULL DEFAULT 0,
        timer_running_since INTEGER,
        finish_notified INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        review TEXT NOT NULL DEFAULT '',
        is_manual INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_date ON study_sessions(date)`,
      `CREATE TABLE IF NOT EXISTS day_block_map (
        date TEXT NOT NULL,
        block_id TEXT NOT NULL,
        PRIMARY KEY (date, block_id)
      )`,
      `CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES study_sessions(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id)`,
      `CREATE TABLE IF NOT EXISTS mistakes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        subject TEXT NOT NULL,
        chapter TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL,
        solution TEXT NOT NULL DEFAULT '',
        review_count INTEGER NOT NULL DEFAULT 0,
        next_review_date TEXT,
        intervals TEXT NOT NULL DEFAULT '[1,3,7]',
        mastered INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_mistakes_review ON mistakes(next_review_date, mastered)`,
      `CREATE TABLE IF NOT EXISTS checkins (
        date TEXT PRIMARY KEY,
        total_seconds INTEGER NOT NULL DEFAULT 0,
        exam_seconds INTEGER NOT NULL DEFAULT 0,
        completion_rate REAL NOT NULL DEFAULT 0,
        completed_blocks INTEGER NOT NULL DEFAULT 0,
        total_blocks INTEGER NOT NULL DEFAULT 0,
        mistake_count INTEGER NOT NULL DEFAULT 0,
        unfinished_reason TEXT NOT NULL DEFAULT '',
        gains TEXT NOT NULL DEFAULT '',
        tomorrow_first_task TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        is_manual INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS phases (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        start_date TEXT NOT NULL DEFAULT '',
        end_date TEXT NOT NULL DEFAULT '',
        goal TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#6366f1',
        sort_order INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS milestones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phase_id TEXT NOT NULL,
        content TEXT NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS idx_milestones_phase ON milestones(phase_id, sort_order)`,
      `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS reminder_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fire_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'rule',
        date TEXT NOT NULL,
        fired_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_reminder_log_date ON reminder_log(date, id DESC)`,
    ],
  },
  {
    version: 2,
    statements: [
      `CREATE TABLE IF NOT EXISTS video_notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        video_path TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '408',
        chapter TEXT NOT NULL DEFAULT '',
        block_id TEXT,
        start_offset INTEGER NOT NULL DEFAULT 0,
        duration_limit INTEGER,
        duration_seconds REAL,
        status TEXT NOT NULL DEFAULT 'queued',
        progress REAL NOT NULL DEFAULT 0,
        stage_text TEXT NOT NULL DEFAULT '',
        segments TEXT NOT NULL DEFAULT '[]',
        note_markdown TEXT NOT NULL DEFAULT '',
        summary_mode TEXT NOT NULL DEFAULT '',
        auto_summary TEXT NOT NULL DEFAULT 'local',
        model_size TEXT NOT NULL DEFAULT 'base',
        error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_video_notes_status ON video_notes(status)`,
      `CREATE INDEX IF NOT EXISTS idx_video_notes_created ON video_notes(created_at DESC)`,
    ],
  },
  {
    version: 3,
    // 使用函数迁移，通过 PRAGMA table_info 幂等检查列是否存在，安全升级已上线 v2 的表
    statements: [
      `CREATE TABLE IF NOT EXISTS note_tasks (
        id TEXT PRIMARY KEY,
        video_note_id TEXT NOT NULL,
        task_type TEXT NOT NULL DEFAULT 'transcribe',
        status TEXT NOT NULL DEFAULT 'queued',
        progress REAL NOT NULL DEFAULT 0,
        speed_text TEXT DEFAULT '',
        processed_sec REAL NOT NULL DEFAULT 0,
        checkpoint_json TEXT DEFAULT '[]',
        retry_count INTEGER NOT NULL DEFAULT 0,
        error TEXT DEFAULT '',
        started_at TEXT,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_note_tasks_note ON note_tasks(video_note_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_note_tasks_status ON note_tasks(status)`,
      `CREATE TABLE IF NOT EXISTS note_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        subject TEXT NOT NULL DEFAULT '',
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS watched_folders (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        recursive INTEGER NOT NULL DEFAULT 1,
        watch_enabled INTEGER NOT NULL DEFAULT 0,
        last_scanned_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
    fn: (dbApi) => {
      // 为 video_notes 补充扩展列（允许 NULL 并设默认值，兼容旧 JSON 备份恢复）
      const existingCols = new Set(dbApi.all('PRAGMA table_info(video_notes)').map((r) => r.name));
      const addCols = [
        ['source_type', "TEXT DEFAULT 'local'"],
        ['source_url', "TEXT DEFAULT ''"],
        ['file_size', 'INTEGER DEFAULT 0'],
        ['thumbnail_path', "TEXT DEFAULT ''"],
        ['preview_path', "TEXT DEFAULT ''"],
        ['language', "TEXT DEFAULT 'zh'"],
        ['engine', "TEXT DEFAULT 'faster-whisper'"],
        ['srt_path', "TEXT DEFAULT ''"],
        ['tags', "TEXT DEFAULT '[]'"],
        ['folder_name', "TEXT DEFAULT ''"],
        ['study_session_id', 'TEXT'],
        ['word_count', 'INTEGER DEFAULT 0'],
        ['is_edited', 'INTEGER DEFAULT 0'],
        ['template_id', "TEXT DEFAULT ''"],
        ['playback_pos', 'REAL DEFAULT 0'],
        ['draft_markdown', "TEXT DEFAULT ''"],
        ['deleted_at', 'TEXT'],
        ['task_meta', "TEXT DEFAULT '{}'"],
        ['resume_from_sec', 'REAL DEFAULT 0'],
        ['device_used', "TEXT DEFAULT ''"],
      ];
      for (const [col, def] of addCols) {
        if (!existingCols.has(col)) {
          dbApi.db.run(`ALTER TABLE video_notes ADD COLUMN ${col} ${def}`);
        }
      }
    },
  },
];

function safeParseJSON(text, fallback) {
  try {
    const v = JSON.parse(text);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

function normalizeParams(params) {
  return (params || []).map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

class Database {
  constructor(SQL, db, options) {
    this.SQL = SQL;
    this.db = db;
    this.dataDir = options.dataDir || null;
    this.dbPath = options.dbPath || (this.dataDir ? path.join(this.dataDir, 'kaoyan.db') : null);
    this.saveTimer = null;
    this.closed = false;
    this.lastSavedAt = null;
    this.onAfterSave = null; // Electron 主进程可挂钩，用于通知外部变化
  }

  static async open(options = {}) {
    const wasmPath = options.wasmPath || require.resolve('sql.js/dist/sql-wasm.wasm');
    const SQL = await initSqlJs({
      locateFile: () => wasmPath,
    });

    let db;
    let existed = false;
    const dataDir = options.dataDir || null;

    if (options.memory || !dataDir) {
      db = new SQL.Database();
    } else {
      fs.mkdirSync(dataDir, { recursive: true });
      const dbPath = path.join(dataDir, 'kaoyan.db');
      if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0) {
        existed = true;
        try {
          db = new SQL.Database(new Uint8Array(fs.readFileSync(dbPath)));
          // 简单自检：确认能执行查询（若文件损坏则走 catch 备份并新建）
          db.exec('PRAGMA schema_version;');
        } catch (err) {
          const corruptPath = path.join(dataDir, `kaoyan-corrupt-${Date.now()}.db`);
          try { fs.copyFileSync(dbPath, corruptPath); } catch (_) {}
          db = new SQL.Database();
          existed = false;
        }
      } else {
        db = new SQL.Database();
      }
    }

    const instance = new Database(SQL, db, {
      dataDir,
      memory: !!options.memory || !dataDir,
    });

    // 迁移前若已有文件，先做一份安全快照
    if (existed && instance.dbPath) {
      try { instance.createSnapshot('pre-migrate'); } catch (_) {}
    }

    instance.migrate();

    if (existed && dataDir) {
      // 每天首次启动额外做一份日备份（独立命名避免和迁移前快照重复覆盖）
      instance.autoDailySnapshot();
    }

    return instance;
  }

  migrate() {
    this.db.run('PRAGMA foreign_keys = ON;');
    const row = this.get('PRAGMA user_version');
    let version = row ? Number(Object.values(row)[0]) : 0;
    for (const m of MIGRATIONS) {
      if (m.version > version) {
        this.transaction(() => {
          for (const sql of (m.statements || [])) this.db.run(sql);
          if (typeof m.fn === 'function') m.fn(this);
          this.db.run(`PRAGMA user_version = ${m.version}`);
        });
      }
    }
    version = SCHEMA_VERSION;

    // 初始化种子数据（仅在没有对应数据时插入，绝不覆盖用户已有配置）
    const now = nowISO();
    const blockCount = this.get('SELECT COUNT(*) AS c FROM blocks').c;
    if (blockCount === 0) {
      for (const tpl of ['weekday', 'weekend']) {
        for (const b of buildDefaultBlocks(tpl)) {
          this.run(
            `INSERT INTO blocks (id, template, tpl_key, name, subject, category, start_time, plan_minutes, steps, reminders, enabled, color, sort_order, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [b.id, b.template, b.tpl_key, b.name, b.subject, b.category, b.start_time, b.plan_minutes, b.steps, b.reminders, b.enabled, b.color, b.sort_order, now]
          );
        }
      }
    }

    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      if (!this.get('SELECT key FROM settings WHERE key = ?', [k])) {
        this.setSetting(k, v);
      }
    }

    const phaseCount = this.get('SELECT COUNT(*) AS c FROM phases').c;
    if (phaseCount === 0) this.seedDefaultPhases();

    this.saveNow();
    return version;
  }

  seedDefaultPhases() {
    const list = buildDefaultPhases();
    for (const item of list) {
      const p = item.phase;
      this.run(
        'INSERT OR REPLACE INTO phases (id, name, start_date, end_date, goal, color, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [p.id, p.name, p.start_date, p.end_date, p.goal, p.color, p.sort_order]
      );
      item.milestones.forEach((m, idx) => {
        this.run('INSERT INTO milestones (phase_id, content, completed, sort_order) VALUES (?, ?, 0, ?)', [p.id, m, idx]);
      });
    }
  }

  /** 底层执行：返回 { rows, changes } */
  exec(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(normalizeParams(params));
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      const changes = this.db.getRowsModified();
      return { rows, changes };
    } finally {
      stmt.free();
    }
  }

  all(sql, params = []) {
    return this.exec(sql, params).rows;
  }

  get(sql, params = []) {
    const r = this.exec(sql, params).rows;
    return r.length ? r[0] : null;
  }

  run(sql, params = []) {
    const res = this.exec(sql, params);
    this.scheduleSave();
    return res;
  }

  insert(sql, params = []) {
    const res = this.exec(sql, params);
    const idRow = this.get('SELECT last_insert_rowid() AS id');
    this.scheduleSave();
    return idRow ? Number(idRow.id) : res.changes;
  }

  transaction(fn) {
    if (!this.txDepth) this.txDepth = 0;
    if (this.txDepth > 0) {
      // 支持嵌套调用：内层复用外层事务，异常抛给外层统一回滚
      this.txDepth++;
      try {
        return fn();
      } finally {
        this.txDepth--;
      }
    }
    this.db.run('BEGIN IMMEDIATE;');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.run('COMMIT;');
      this.txDepth = 0;
      this.scheduleSave();
      return result;
    } catch (err) {
      this.txDepth = 0;
      try { this.db.run('ROLLBACK;'); } catch (_) {}
      throw err;
    }
  }

  scheduleSave(delayMs = 250) {
    if (!this.dbPath || this.closed) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try { this.saveNow(); } catch (e) { console.error('[db] save failed:', e); }
    }, delayMs);
  }

  saveNow() {
    if (!this.dbPath || this.closed) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const data = Buffer.from(this.db.export());
    const tmp = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmp, data);
    try {
      fs.renameSync(tmp, this.dbPath);
    } catch (err) {
      // Windows 下杀毒软件瞬时占用时降级直接覆盖
      fs.copyFileSync(tmp, this.dbPath);
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
    this.lastSavedAt = new Date().toISOString();
    if (this.onAfterSave) {
      try { this.onAfterSave(this.dbPath); } catch (_) {}
    }
  }

  createSnapshot(label = 'manual') {
    if (!this.dataDir) return null;
    this.saveNow();
    const backupsDir = path.join(this.dataDir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    const stamp = nowISO().replace(/[:T]/g, '').slice(0, 12); // YYYYMMDDHHmm
    const safeLabel = String(label).replace(/[^a-zA-Z0-9_-]/g, '');
    let file = path.join(backupsDir, `snapshot-${stamp}-${safeLabel}.db`);
    let n = 1;
    while (fs.existsSync(file)) {
      file = path.join(backupsDir, `snapshot-${stamp}-${safeLabel}-${n++}.db`);
    }
    fs.copyFileSync(this.dbPath, file);
    this.pruneSnapshots(40);
    return file;
  }

  autoDailySnapshot() {
    if (!this.dataDir || !this.dbPath || !fs.existsSync(this.dbPath)) return;
    if (!this.getSetting('auto_backup', true)) return;
    const backupsDir = path.join(this.dataDir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    const today = nowISO().slice(0, 10).replace(/-/g, '');
    const target = path.join(backupsDir, `auto-${today}.db`);
    if (!fs.existsSync(target)) {
      try {
        fs.copyFileSync(this.dbPath, target);
      } catch (_) {}
    }
    this.pruneAutoSnapshots(14);
  }

  pruneAutoSnapshots(keep) {
    if (!this.dataDir) return;
    const dir = path.join(this.dataDir, 'backups');
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir)
      .filter((f) => /^auto-\d{8}\.db$/.test(f))
      .sort();
    while (files.length > keep) {
      const f = files.shift();
      try { fs.unlinkSync(path.join(dir, f)); } catch (_) {}
    }
  }

  pruneSnapshots(keep) {
    if (!this.dataDir) return;
    const dir = path.join(this.dataDir, 'backups');
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir)
      .filter((f) => /^snapshot-.*\.db$/.test(f))
      .sort();
    while (files.length > keep) {
      const f = files.shift();
      try { fs.unlinkSync(path.join(dir, f)); } catch (_) {}
    }
  }

  listSnapshots() {
    if (!this.dataDir) return [];
    const dir = path.join(this.dataDir, 'backups');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.db'))
      .map((f) => {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        return { name: f, path: full, size: st.size, mtime: st.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  }

  /** 从磁盘快照恢复（会先备份当前库，然后重开连接） */
  async restoreSnapshot(snapshotPath) {
    if (!fs.existsSync(snapshotPath)) throw new Error('备份文件不存在：' + snapshotPath);
    this.createSnapshot('before-restore-snapshot');
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.db.close();
    this.closed = false;
    fs.copyFileSync(snapshotPath, this.dbPath);
    this.db = new this.SQL.Database(new Uint8Array(fs.readFileSync(this.dbPath)));
    this.migrate();
    this.saveNow();
  }

  getSetting(key, fallback = null) {
    const row = this.get('SELECT value FROM settings WHERE key = ?', [key]);
    if (!row) return fallback;
    return safeParseJSON(row.value, fallback);
  }

  setSetting(key, value) {
    this.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, JSON.stringify(value)]);
  }

  getAllSettings() {
    const out = { ...DEFAULT_SETTINGS };
    const rows = this.all('SELECT key, value FROM settings');
    for (const r of rows) out[r.key] = safeParseJSON(r.value, null);
    return out;
  }

  updateSettings(patch) {
    for (const [k, v] of Object.entries(patch || {})) {
      this.setSetting(k, v);
    }
    this.saveNow();
    return this.getAllSettings();
  }

  getDbFileSize() {
    try {
      if (this.dbPath && fs.existsSync(this.dbPath)) return fs.statSync(this.dbPath).size;
    } catch (_) {}
    return 0;
  }

  close() {
    if (this.closed) return;
    try { this.saveNow(); } catch (_) {}
    this.closed = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.db.close();
  }
}

module.exports = { Database, SCHEMA_VERSION, MIGRATIONS, safeParseJSON };
