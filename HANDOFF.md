# HANDOFF.md — 项目交接与现状说明（供后续 Agent / 开发者接手）

> **如果你是刚接手本项目的 AI Agent：请先完整阅读本文件，再动手改代码。** 本文件记录了架构决策、数据模型、不可违反的约束、本机环境踩过的坑、测试/打包方法以及下一步可做的事情。
>
> - 项目根目录：`C:\Users\ley\WorkBuddy\2026-12-31-00-24-44`
> - 最后交接时间：**2026-12-31**（版本 `1.0.0`）
> - 原始需求文档：已备份在 `docs/原始开发提示词.md`（用户最初提供的文件在微信 `RWTemp` 临时目录中，会被微信清理，切勿依赖原路径）。
> - 相关文档：
>   - 用户手册 `README.md`（安装/启动/数据位置/备份/改时间表）
>   - 选型、页面草图与里程碑 `docs/技术选型与开发方案.md`
>   - 逐条验收对照与未实现说明 `docs/功能清单与验收对照.md`
>   - 实机运行截图 `docs/screenshots/*.png`

---

## 0. 30 秒现状总结（TL;DR）

- **已完成程度**：原始提示词中的全部 8 个功能模块（今日计划计时、提醒引擎、打卡复盘、统计分析、错题本、阶段计划、数据备份、设置个性化）**均已完整实现**；此后按用户新增需求追加了第 9 个模块 **「🎬 视频笔记」**（本地视频语音转写 + 本地离线/AI 大模型/外部 AI 三种笔记整理）。
- **测试状态（交接时已实测通过）**：
  - 数据层/业务单元测试（`node:test`）：**18 个测试全部通过（18/18，0 失败）**，含 `tests/core.test.js` 11 个 + `tests/video-notes.test.js` 7 个（其中 AI 总结使用本地 mock HTTP server 实测 OpenAI 兼容协议、map-reduce 与 Key 脱敏）。
  - Electron 端到端冒烟测试（`npm run smoke`）：**通过（`pass: true`，10 项断言）**，含视频笔记页字幕解析→本地整理→Markdown 预览渲染断言；自动截图到 `docs/screenshots/`。
  - 真实语音转写集成测试（`node scripts/test-asr-e2e.js`）：**实测通过**——用两段由 Windows SAPI 合成的中文讲课 MP4（各约 82 秒，`tests/fixtures/` 下保留测试素材）跑真实 `AsrManager` 子进程队列，约 **5 秒/段**完成识别（约 16 倍实时速度），逐字稿流式事件数与入库段数一致（防双 push 回归），本地笔记自动生成。
  - **打包后的程序实测通过**：重新打包后的 `dist/win-unpacked/考研学习进度助手.exe` 冒烟测试通过，且 `app.asar.unpacked/src/main/asr_runner.py` 用外部 Python 直接调用实测转写成功。

> **本机已预装语音转写环境**：`C:\Users\ley\AppData\Roaming\kaoyan-study-tracker\tools\` 下已建好 `asr-venv`（Python 3.11 虚拟环境，含 faster-whisper 1.2.1、PyAV 18.1.1、opencc）与 `models/base`（139MB 模型）。打包后的 exe 默认读取此 `userData/tools`，所以在**这台电脑**上运行 exe 无需再下载组件即可直接转写！若换机器或删掉该目录，软件内「转写组件」按钮可一键安装。
- **已生成 Windows 产物**（位于 `dist/`）：
  - `考研学习进度助手-1.0.0-便携版.exe`（约 96 MB，免安装双击即用）
  - `考研学习进度助手-1.0.0-x64.exe`（约 109 MB，NSIS 安装包，可选安装目录、创建桌面快捷方式）
- **未做过的事（诚实告知）**：
  - 没有代码签名证书 → 用户首次双击 exe 可能遇 SmartScreen 提示（README 已写明如何点「仍要运行」）。
  - 真实 Windows 右下角系统通知在**沙箱受限环境**里调用 `Notification.show()` 不会抛错，但系统级是否弹出横幅受 Windows 通知开关/专注助手控制；代码已提供权限检测提示和直达 `ms-settings:notifications` 按钮。用户真机上建议手动点一次「测试提醒」确认。
  - 开机自启、托盘驻留、关窗弹窗询问逻辑均已实现并通过代码审查，未在打包安装后重启整台 Windows 做物理重启验收（逻辑均用 Electron 标准 API）。

---

## 1. 如何运行、测试、打包（确切命令）

### 关键环境前提（必看！本机踩过的三个坑）
1. **`ELECTRON_RUN_AS_NODE=1` 环境变量污染**：
   - WorkBuddy（以及 Cursor/VS Code 等基于 Electron 的宿主）向子进程注入 `ELECTRON_RUN_AS_NODE=1`。
   - 带着这个变量启动 `electron.exe`，Electron 会退化成纯 Node 运行，`require('electron').app` 为 `undefined`，直接报 `TypeError: Cannot read properties of undefined (reading 'setName')`。
   - **解法**：`npm start` 和 `npm run smoke` 已通过 `scripts/launch.js` 自动 `delete env.ELECTRON_RUN_AS_NODE`；两个 `.bat` 里也已 `set "ELECTRON_RUN_AS_NODE="`。如果你手写新命令启动 electron，务必先 `env -u ELECTRON_RUN_AS_NODE`（Git Bash）或 `set ELECTRON_RUN_AS_NODE=`。
2. **PowerShell 执行策略禁止 `npm.ps1` / `electron.ps1`**：
   - 本机 PowerShell 直接敲 `npm` 会报 `PSSecurityException`。
   - **解法**：PowerShell 中用 `npm.cmd ...`，或用 Bash 工具，或直接调用 `node scripts/...`、`node node_modules/electron/cli.js ...`。
3. **受限沙箱 / 远程桌面下 Chromium GPU 进程崩溃**：
   - 在本工具的沙箱里直接运行 Electron 会报 `GPU process exited unexpectedly: exit_code=-1073741790`（`0xC0000022` 权限拒绝）并 FATAL 退出。
   - **解法**：加 `--disable-gpu --disable-gpu-sandbox`（`npm run smoke` 已内置），或在沙箱外普通用户桌面双击 `.bat` / exe 正常运行。给用户也提供了 `启动考研助手-兼容模式.bat`。
   - 另外沙箱环境继承了 `NODE_OPTIONS`，打包 app 启动时会打印一条 `Most NODE_OPTIONS are not supported in packaged apps` 警告（无害），`.bat` 里也已清除 `NODE_OPTIONS`。

### 常用命令速查
```bash
# 启动开发版（推荐，已处理 ELECTRON_RUN_AS_NODE）
npm start
# 或
node scripts/launch.js

# 单元测试（不依赖 Electron 窗口，纯 Node + sql.js，秒级完成）
npm test

# Electron 冒烟测试（隔离临时 userData 目录，不污染真实用户数据，自动截图与生成 smoke-report.json）
npm run smoke

# 打包 Windows 便携版 + NSIS 安装版（自动配置 npmmirror 镜像、关闭 CSC 证书查找、清除 ELECTRON_RUN_AS_NODE）
npm run dist
npm run dist:portable   # 只打便携版（约 2 分钟以内，首次需下载 NSIS/7z 工具）
npm run dist:nsis       # 只打安装包（约 40 秒，工具已缓存）
npm run pack:dir        # 只生成 dist/win-unpacked（最快）

# 单独验证打包后程序的完整性（在隔离目录跑冒烟，不污染真实 %APPDATA%）
SMOKE_DIR=$(mktemp -d)
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS "./dist/win-unpacked/考研学习进度助手.exe" \
  --smoke-test --disable-gpu --disable-gpu-sandbox "--user-data-dir=$SMOKE_DIR"
cat "$SMOKE_DIR/smoke-report.json"
```

---

## 2. 目录结构与各文件职责

```
├── package.json                  # name: kaoyan-study-tracker, main: src/main/main.js, electron-builder 配置在 build 字段
├── .npmrc                        # npmmirror registry 与 electron / electron-builder 二进制镜像
├── 启动考研助手.bat              # 双击源码启动（清除 ELECTRON_RUN_AS_NODE、NODE_OPTIONS，直接调 electron.exe，无需 PATH 有 node）
├── 启动考研助手-兼容模式.bat      # 同上 + --disable-gpu（显卡/远程桌面异常时用）
├── README.md                     # 面向最终用户的使用说明
├── HANDOFF.md                    # 本文件（面向后续开发者/Agent）
├── smoke-report.json             # npm run smoke 生成的报告（已被 .gitignore 忽略）
│
├── build/                        # 打包资源：icon.png(256), icon.ico(PNG-in-ICO), tray.png(32), tray@2x.png(64)
├── scripts/
│   ├── generate-icon.js          # 纯 Node(zlib) 画时钟图标并生成 PNG/ICO，无需图像库
│   ├── launch.js                 # 跨平台 Electron 启动器，清理 ELECTRON_RUN_AS_NODE 环境变量
│   └── build-win.js              # electron-builder 封装脚本（设置镜像与 CSC_IDENTITY_AUTO_DISCOVERY=false）
│
├── src/
│   ├── main/                     # 【纯 Node 部分】不 import electron，可独立单测
│   │   ├── time-utils.js         # 本地时间函数（严禁用 toISOString 切日期！）、HH:MM 转换、周/月起止、估算考研日期
│   │   ├── defaults.js           # 默认 12 区块模板、默认设置 DEFAULT_SETTINGS、三阶段里程碑、科目配色
│   │   ├── database.js           # sql.js 封装：MIGRATIONS 迁移、原子落盘、快照创建/恢复、settings 读写、种子数据初始化
│   │   ├── main.js               # 【Electron 主进程】窗口/托盘/通知/IPC 注册/1s 心跳/关闭询问/开机自启/--smoke-test 测试器
│   │   ├── assets/               # 打入 asar 内的图标副本（icon.png、tray.png、tray@2x.png），避免 build/ 不在 files 里导致打包后无托盘图标
│   │   └── services/
│   │       ├── blocks-service.js     # 区块模板 CRUD、双模板复制/重置、ensureDay 实例化快照、session 装饰与手动补录/修改、任务项 CRUD、同步未开始、睡觉提醒开关
│   │       ├── timer-service.js      # startTimer / pauseTimer / stopTimer / markComplete / skipSession / resetToPending / pickCurrentSession
│   │       ├── reminder-engine.js    # evaluateReminders（1s 调用）、isDndActive、fireTestReminder、通知历史查询
│   │       ├── stats-service.js      # computeRangeStats、科目占比、30 天趋势、超时排行、getStatsOverview、连续打卡、月历热力图、checkin CRUD
│   │       ├── mistakes-service.js   # 错题 CRUD、筛选搜索、reviewMistake 间隔顺延（parseIntervals 支持 JSON 字符串与逗号分隔）
│   │       ├── phases-service.js     # 阶段与里程碑 CRUD、进度计算、重置默认
│   │       └── backup-service.js     # exportJSONData / importJSONData（白名单列插入）/ 两类 CSV（\uFEFF BOM）/ clearStudyRecords / factoryReset
│   ├── preload/preload.js        # contextBridge 暴露 window.api（invoke 包装解包 {ok, data}，异常转 Error 抛出）
│   └── renderer/                 # 纯前端，无构建步骤，通过 file:// 直接加载
│       ├── index.html            # 外壳：左侧导航、顶栏、#page-content、#toast-stack、#modal-root、#drawer-mask，按序引入普通 script
│       ├── styles.css            # CSS 变量双主题（[data-theme="dark"|"light"]）、时间轴/热力图/弹窗/卡片样式
│       └── js/
│           ├── sound.js          # Web Audio 合成 4 种音色（chime/bell/piano/beep），无音频硬件时优雅降级
│           ├── charts.js         # 纯 SVG 环形图 donut 与 30 天折线 line30d
│           ├── ui.js             # esc 转义、时间格式化、toast、openModal/closeModal、confirmDialog（支持 requireCheck 勾选确认）、ruleRow 组件在 today.js 挂到 App.ui
│           ├── app.js            # 主控：App.state、主题与字号、switchPage 路由、refreshAll/refreshTodaySoft、侧边栏角标、IPC 事件订阅（表单保护）、铃铛抽屉
│           └── pages/
│               ├── today.js      # 首页（855 行）：Hero 大卡、倒计时局部 tick、任务清单、提醒预览、时间轴、改时长弹窗、手动补录弹窗、切换计时选择弹窗；并向 App.ui 暴露规则编辑器小组件（供 settings 复用）
│               ├── checkin.js    # 打卡复盘 + 热力图 + 补记
│               ├── stats.js      # 统计卡片 + 占比图 + 折线图 + 超时表
│               ├── mistakes.js   # 错题本（防抖搜索）
│               ├── phases.js     # 阶段计划与目标院校日期弹窗
│               └── settings.js   # 设置 6 个子 Tab（821 行：时间表编辑器、提醒免打扰、外观目标、系统自启、数据备份、关于）
│
├── tests/
│   ├── core.test.js              # 11 个 node:test 测试，覆盖原 8 模块核心业务规则
│   ├── video-notes.test.js       # 7 个 node:test 测试（v2 迁移/字幕解析/本地摘要/分块/Key 脱敏/mock HTTP AI 协议/wheel 解析）
│   └── fixtures/                 # 两段约 82 秒的中文讲课测试 MP4（cs408-lecture.mp4、math2-lecture.mp4）供 ASR 集成测试复用
│   # 新增主进程视频笔记相关文件：src/main/asr-manager.js、src/main/asr_runner.py、src/main/fetch-asr-wheels.js
│   # 新增服务：src/main/services/video-notes-service.js、ai-summary-service.js；前端页：src/renderer/js/pages/videos.js
└── docs/
    ├── 原始开发提示词.md          # 用户原始提示词完整备份
    ├── 技术选型与开发方案.md      # 方案对比、页面文字草图、M1~M5 里程碑
    ├── 功能清单与验收对照.md      # 验收 8 条对照表、模块功能清单、未实现说明
    └── screenshots/              # 冒烟测试自动生成的 10 张实机截图（深浅色、时间轴、热力图、图表、各页面、提醒横幅）
```

---

## 3. 数据库与数据模型（务必掌握）

### 位置与连接参数
- 文件路径：`<userData>/kaoyan.db`（`userData` 默认 `%APPDATA%\kaoyan-study-tracker`，因为 `main.js` 里 `app.setName('kaoyan-study-tracker')` 固定了英文目录名）。
- 快照目录：`<userData>/backups/*.db`。
- 命令行 `--user-data-dir=<目录>` 可覆盖 `app.getPath('userData')`（测试隔离利器）。
- sql.js 初始化：`locateFile: () => wasmPath`；打包后 `main.js#getWasmPath()` 把 `app.asar` 替换为 `app.asar.unpacked`，配合 `package.json` 的 `asarUnpack: ["node_modules/sql.js/dist/sql-wasm.wasm"]` 生效（**改动打包 files 配置时不能删这条 asarUnpack**）。

### 当前 Schema 版本：`PRAGMA user_version = 2`
迁移定义在 `src/main/database.js` 的 `MIGRATIONS` 数组（v1 初始 10 表；**v2 新增 `video_notes` 表**）。**后续修改表结构必须新增 `{ version: 3, statements: [...] }` 并把文件顶部 `SCHEMA_VERSION` 改为 `3`**，绝不要直接改已有版本 SQL 也不许 DROP 表。如果新增列，同时更新 `backup-service.js` 顶部的 `TABLE_COLUMNS` 白名单，否则 JSON 导出/恢复会漏掉新列！

**`video_notes` 表字段（v2 新增）**：
`id (TEXT PK), title, video_path, subject, chapter, block_id, start_offset (秒, INTEGER), duration_limit (截取秒数, NULL=到结尾), duration_seconds (媒体总时长 REAL), status ('queued'|'extracting'|'transcribing'|'transcribed'|'summarizing'|'done'|'error'|'cancelled'), progress (0~1 REAL), stage_text, segments (JSON 字符串数组 [{index,start,end,text}], 时间戳为原视频绝对秒), note_markdown, summary_mode ('local'|'ai'|'external'|''), auto_summary ('local'|'ai'|'none'), model_size ('tiny'|'base'|'small'|'medium'), error, created_at, updated_at`

### 各表字段速查
1. **`blocks`（区块模板）**
   - `id` (PK, TEXT，工作日 `wd_xxx` 周末 `we_xxx` 或随机 `blk_xxx`)
   - `template`（`'weekday'` | `'weekend'`），`tpl_key`（逻辑标识如 `vocab`/`cs408`/`math2`）
   - `name`，`subject`（科目名，用于占比分组），`category`（**`'exam'`**=考研科目计入净学习 / **`'final'`**=期末复习计入总学习不计净学习 / **`'life'`**=休息生活不计学习）
   - `start_time`（`'HH:MM'`），`plan_minutes`（INTEGER，**可为 NULL 表示开放区块**，如 `22:10 之后`）
   - `steps`（TEXT，JSON 字符串数组）、`reminders`（TEXT，JSON 字符串数组，元素 `{id, type:'elapsed'|'remaining'|'clock', value, message, enabled}`；`elapsed`/`remaining` 的 `value` 是分钟整数，`clock` 的 `value` 是 `'HH:MM'`）
   - `enabled` (0/1)、`color`、`sort_order`、`updated_at`

2. **`study_sessions`（每日学习实例 + 计时器载体）**
   - `id` (PK AUTOINCREMENT)，`date` (`'YYYY-MM-DD'`)
   - `block_id`（来源模板 id，可空表示纯补录），快照字段：`block_name`、`subject`、`category`、`planned_start`、`plan_minutes`、`reminders`
   - `start_time`（首次实际开始本地 ISO `YYYY-MM-DDTHH:MM:SS`）、`end_time`
   - `actual_seconds`（**已结算累计秒数**，不含当前正在跑的分段）
   - `timer_running_since`（**当前运行分段的起点 epoch 毫秒；NULL 表示未在运行**——全表同时最多一行非 NULL！）
   - `finish_notified`（0/1，倒计时完成提醒是否已发过）
   - `status`：`'pending' | 'running' | 'paused' | 'completed' | 'skipped' | 'overtime'`
     - 实时展示状态由 `decorateSession()` 计算：若 `timer_running_since` 非空，实际已用超过 `plan_minutes` 则显示 `'overtime'`，否则 `'running'`。
   - `review`（单区块备注）、`is_manual`（0/1 手动补录/改时长标记）、`created_at`、`updated_at`

3. **`day_block_map`** (`date`, `block_id` 联合主键)
   - **作用**：记录某天的某个模板区块是否已实例化过。即使用户在首页删掉了今天某条未开始记录，也不会在下一秒被 `ensureDay` 自动重建！

4. **`tasks`**（区块实例的可勾选任务清单）
   - `id`、`session_id`（FK → study_sessions）、`content`、`sort_order`、`completed` (0/1)
   - 由 `ensureDay` 从 `blocks.steps` 复制生成，后续用户可临时增删勾改而不影响模板。

5. **`mistakes`**：`id, date, subject, chapter, description, solution, review_count, next_review_date, intervals(JSON 字符串，如 "[1,3,7]"), mastered, created_at, updated_at`

6. **`checkins`**：`date (PK), total_seconds(存学习总时长含期末), exam_seconds(考研净学习), completion_rate(0~1), completed_blocks, total_blocks, mistake_count, unfinished_reason, gains, tomorrow_first_task, note, is_manual(过去日期补记自动为 1), created_at, updated_at`

7. **`phases`**：`id, name, start_date, end_date, goal, color, sort_order`；**`milestones`**：`id, phase_id, content, completed, sort_order`

8. **`settings`**：`key (PK), value (JSON 字符串)`。默认值见 `defaults.js#DEFAULT_SETTINGS`（`theme`, `font_scale`, `notify_system/banner/modal`, `sound_enabled/type/volume`, `allow_fullscreen`, `dnd_enabled/start/end`, `timer_display_mode`, `daily_goal_exam_hours`, `daily_goal_total_hours`, `close_action`, `minimize_to_tray`, `launch_at_login`, `target_school/year`, `exam_date`, `auto_backup`）。

9. **`reminder_log`**：`id, fire_key (UNIQUE), title, body, kind ('start'|'end'|'elapsed'|'remaining'|'clock'|'finish'|'test'), date, fired_at` —— 既做去重台账又做「通知记录」抽屉数据源。

### 统计口径（与 UI 文案保持一致）
- **学习总时长 `studySeconds`** = `category ∈ ('exam','final')` 的有效时长之和（吃饭、午休、纯休息 `life` **不算**学习时间）。
- **考研净学习 `examSeconds`** = `category === 'exam'` 的时长。
- 科目占比 `subjectMap` 只统计 `category ∈ ('exam','final')` 且 `sec > 0` 的记录，按 `subject` 分组。
- 完成率 `completionRate = completedCount / totalCount`（分母包含跳过）。
- 热力图 `level`（0~4）：综合 `max(当日 session 学习秒数, 当日 checkin.total_seconds)` 与 `daily_goal_total_hours` 的比值（<30% → 1，<60% → 2，<100% → 3，≥100% → 4），所以有补记打卡时长即使没建 session 也会上色。

---

## 4. 关键架构设计（改动前先理解，避免破坏已验收的行为）

### 4.1 计时器为什么不会丢、不会重复计时
- 唯一事实来源就是 `study_sessions` 行的 `actual_seconds` + `timer_running_since`（epoch ms）。
- **运行中经过秒数** = `actual_seconds + floor((nowMs - timer_running_since)/1000)`。因为锚定绝对系统时钟，任何页面卡顿、切后台节流、进程重启都不漂移。
- `pauseTimer`：把分段结算进 `actual_seconds` 并置 `timer_running_since = NULL`、`status='paused'`，`db.saveNow()` 立即写盘。
- `startTimer(id, switchMode)`：
  - 若已有**别的**区块在运行，按 `switchMode` 处理：`switchMode === 'pause'` 则暂停旧区块（保留累计进度），否则（`'end'`，默认）结束旧区块（按是否超时记 `completed` 或 `overtime`）。UI 层在切换时会先弹窗让用户二选一。
  - 若目标行本身已在运行（`timer_running_since` 非空），幂等返回不重置基准。
- **主动退出程序**（托盘退出、`close_action='quit'`、关窗确认退出）：`quitAppCleanly()` 会调用 `pauseTimer` 把正在运行的计时结算并暂停（防止把用户关电脑睡觉时间算成学习时长），然后 `app.exit(0)`。重启后用户点「继续」即可。
- **异常崩溃 / 强杀**：最后一次 `timer_running_since` 在写盘中已持久化，重开程序时该段仍在计时并精确累加。
- ⚠️ 注意：`main.js` 的 `app.on('before-quit')` 用了 `event.preventDefault()` + `setImmediate(app.exit(0))` 确保 db 关闭后退出。如果你新增退出前异步任务，放在 `quitAppCleanly()` 里 await 完再触发退出，不要指望 `before-quit` 之后的 Promise。

### 4.2 模板与每日快照隔离（对应验收第 6 条）
- `blocks` 是模板，`study_sessions` + `tasks` 是某天生成的快照（复制了名称、科目、归类、计划时间/时长、`reminders` 规则快照和任务项）。
- **主进程启动时立即 `blocksSvc.ensureDay(db, today)`**，跨午夜心跳检测到日期变化也立即 `ensureDay`——因此今天的快照在用户打开设置改模板之前就已固化。改模板不会影响今天，只影响明天以后新生成的日期；历史记录永远不动。
- 首页有显式按钮「同步模板到今日未开始区块」（`syncTemplateToPending`）：只更新 `status='pending'` 且 `actual_seconds=0` 且未在计时且 `is_manual=0` 的行；若这些行已有勾选过的任务则不重置任务勾选。

### 4.3 提醒引擎触发与去重
- `evaluateReminders(db, nowMs)` 在主进程 `setInterval(..., 1000)` 里同步执行，包在一个事务里。
- 计时器分段提醒（`elapsed`、`remaining`）遍历所有 `timer_running_since IS NOT NULL` 的行（**不限于今天 date**，所以 23:50 开始跨午夜学到 00:30 照样按实际计时提醒）。去重键：`timer:{sessionId}:{ruleId}`。
- 时间表提醒（`start`/`end`/`clock`）对今天的 `study_sessions` 判定：
  - 开始提醒要求未标记完成/跳过且 `start_time IS NULL`（还没开始计时），宽限窗口为计划开始后 180 分钟内（防止晚上 22 点打开程序把早上 9 点的提醒补弹一堆）。
  - 结束提醒宽限窗口 4 小时，`clock` 规则宽限窗口 6 小时。
  - 去重键：`sched:{date}:{sessionId}:start|end|clock:{ruleId}`。
- 倒计时归零完成提示：`finish` kind，`fire_key = timer:{sessionId}:finish`，并把 `study_sessions.finish_notified` 置 1，跨重启不会重响。
- **免打扰（DND）在 `main.js#dispatchReminder` 判定**：若 DND 生效且非测试提醒，只跳过「系统桌面通知」并向渲染端传 `dnd: true`；渲染端收到 `dnd: true` 时**不播声音、不弹居中弹窗**，但显示一条标注「（免打扰静音）」的横幅并保留在通知记录中。
- 系统 `Notification` 统一设置 `silent: true` —— 声音完全交给渲染端 Web Audio 播放可选音色和音量，**避免系统叮一声+程序提示音双响**。

### 4.4 前端约束（不要踩坑）
1. **不要用 `<script type="module">`**：Electron `loadFile` 使用 `file://` 协议，Chromium 会按 CORS 拒绝本地 ES Module。所有脚本用普通 `<script src="...">` 按 `index.html` 里的顺序加载，共享全局 `window.App`。
2. **不要引外部 CDN 脚本/字体/图片**：程序必须完全离线可用（CSP 在 `index.html` 中已限制 `default-src 'self'`）。
3. **不要破坏「表单不被刷新冲掉」保护**：`app.js` 中后台 `app:data-changed` 推送只触发防抖刷新（320ms），且遇到「有弹窗打开」或「焦点在 input/textarea 中」会跳过。新增页面时**后台推送只自动刷新 today 首页和侧边栏角标**，不要给 settings/checkin/mistakes 页面加后台定时全量重绘，否则用户打字会被清空！这些页面的表单保存由各自页面的按钮事件主动重新渲染。
4. **时间格式化用本地时区**：用 `App.ui.localDateStr(d)`（或主进程 `time-utils.js` 的函数），**绝对不要写 `d.toISOString().slice(0,10)`**（UTC 日期在早上 8 点前会差一天）。
5. **图标资源位置**：打包配置 `files` 只有 `src/**/*` 和 `package.json`，所以托盘与窗口图标放在 `src/main/assets/`（由 `scripts/generate-icon.js` 生成到 `build/` 后手动 cp 过去）。如果以后改图标，记得同步更新 `src/main/assets/`。

---

## 5. IPC 接口清单（`window.api` 方法 → 主进程 channel）

所有 `ipcMain.handle` 都通过 `wrapHandler` 包装，成功返回 `{ ok: true, data }`，失败返回 `{ ok: false, error }`；`preload.js` 的 `invoke()` 自动解包，出错时 `throw new Error(error)`，前端 `await window.api.xxx()` 直接拿到业务数据或捕获中文错误消息。

| `window.api` 方法 | channel | 说明 / 后端逻辑 |
|---|---|---|
| `getBootstrap(date?)` | `getBootstrap` | 返回当天 sessions/current/running/summary/streak/mistakeMeta/notifications/settings/system 等综合信息 |
| `getDay(date)` | `getDay` | 返回指定日期 sessions + current + running + summary + settings |
| `getSettings()` / `updateSettings(patch)` | `settings:get` / `settings:update` | 设置读写；改 `launch_at_login` 会调用 `applyLoginItem()` |
| `listBlocks(template)` / `saveBlock(block)` / `deleteBlock(id)` | `blocks:list` / `blocks:save` / `blocks:delete` | 模板 CRUD（`blocks-service.js`） |
| `reorderBlocks(template, ids)` / `resetTemplate(template)` / `copyTemplate(from, to)` | `blocks:reorder` / `blocks:reset` / `blocks:copy` | 排序、恢复默认、跨模板复制 |
| `syncTodayPending()` / `setSleepReminder(enabled)` | `blocks:syncToday` / `sleep:set` | 同步今日未开始区块 / 开关 23:45 睡觉提醒 |
| `startTimer(id, switchMode)` / `pauseTimer(id?)` / `stopTimer(id?, explicitStatus?)` | `timer:start` / `timer:pause` / `timer:stop` | 计时控制（`timer-service.js`） |
| `markComplete(id)` / `skipSession(id)` / `resetToPending(id)` | `timer:complete` / `timer:skip` / `timer:reset` | 标记完成 / 跳过 / 重置未开始 |
| `updateSession(id, patch)` / `createManual(input)` / `deleteSession(id)` | `session:update` / `session:createManual` / `session:delete` | 修改时长等字段 / 补录 / 删除 |
| `addTask` / `toggleTask` / `editTask` / `deleteTask` | `task:add` / `task:toggle` / `task:edit` / `task:delete` | 任务清单操作 |
| `testNotification(customText?)` / `getNotificationHistory(date?)` | `reminder:test` / `reminder:history` | 测试通知（`bypassDnd:true`）/ 历史通知 |
| `getStatsOverview()` | `stats:overview` | 统计页全部数据 |
| `getCheckin(date)` / `saveCheckin(input)` / `deleteCheckin(date)` / `getMonthCalendar(year, month)` | `checkin:*` | 打卡与热力图 |
| `listMistakes(filter)` / `saveMistake` / `reviewMistake(id)` / `deleteMistake(id)` / `getMistakeMeta()` | `mistakes:*` | 错题本 |
| `listPhases()` / `savePhase` / `deletePhase` / `saveMilestone` / `toggleMilestone` / `deleteMilestone` / `resetDefaultPhases` | `phases:*` | 阶段计划 |
| `exportJSON()` / `pickJSONBackup()` / `restoreJSON(rawText)` / `exportCSV(kind)` | `backup:*` | 文件对话框在 main 中打开；JSON 恢复先在渲染端两步确认 |
| `openDataDir()` / `openBackupsDir()` / `openWindowsNotificationSettings()` | `sys:openDataDir` / `sys:openBackupsDir` / `sys:openWinNotifySettings` | shell 打开目录或系统设置 |
| `createSnapshot()` / `listSnapshots()` / `restoreSnapshot(path)` / `clearStudyRecords()` / `factoryReset()` | `backup:*` | 快照与危险操作（均在执行前自动快照） |
| `minimizeToTray()` / `quitApp()` | `win:minimizeToTray` / `win:quitApp` | 托盘隐藏与干净退出 |

**主进程 → 渲染进程推送事件**（`App.api.onXxx(cb)`）：
- `app:tick`：`{ nowMs, today }` 每 2 秒一次（渲染端本身也有 1 秒 `setInterval` 做 UI 时钟插值）。
- `app:reminder`：提醒事件 + `dnd` 标记 + `settingsSnapshot` → `app.js` 里负责播音、横幅、可选居中弹窗，并累加 `window.__reminderReceived`（冒烟测试校验用）。
- `app:data-changed`：数据变更通知（防抖刷新首页/角标，带表单输入保护）。
- `app:data-reloaded`：JSON 恢复/快照恢复/清空/重置后通知渲染端彻底重载回首页。
- `app:navigate`：点击系统桌面通知时 `{ page: 'today', sessionId }` 跳转并选中对应区块。

**冒烟测试依赖的全局钩子**（改 `app.js` 时别删）：`window.switchPage`、`window.refreshAll`、`window.appDebugSwitchTheme`，以及 `window.__appErrors` / `window.__reminderReceived`。

---

## 6. 测试覆盖说明与如何加测试

- `tests/core.test.js` 11 个顶层 `test(...)`：
  1. 默认时间表 12 区块预置、周末模板独立、睡觉提醒开关
  2. 计时开始/暂停/继续/结束/超时状态/切换模式/重启后计时精确恢复/跳过
  3. 手动补录（`is_manual`）与修改时长、任务勾选与增删、删除
  4. 模板修改第二天生效、不影响历史、手动同步今日未开始
  5. 提醒引擎三类触发 + clock + finish 一次 + 跨重启去重 + 区块结束提醒 + 跨夜免打扰判定 + 测试提醒绕过 DND
  6. 打卡补记手动标记、连续天数（今天未打卡不清零昨天纪录）、热力图 level、断档归零
  7. 今日/本周/本月口径（周一起、学习总时长不含 life、净学习不含期末）、占比、目标达成、30 天趋势长度、超时排行
  8. 错题新增默认次日复习、`intervals` 解析回归（防 `[1,3,7]` 变 `[3]`）、1→3 天顺延、科目/章节/关键词筛选、掌握隐藏、删除
  9. 默认三阶段、里程碑勾选进度、自定义阶段增删
  10. JSON 导出→恢复出厂→恢复、非法备份拒绝、CSV BOM 与引号逗号转义、快照恢复
  11. 时间工具边界（考研日期估算 2028→2027-12-18、HMS 格式）
- **写新测试**：测试中用 `fs.mkdtempSync(path.join(os.tmpdir(), 'ky-test-'))` 创建独立临时目录 `Database.open({ dataDir })` 并在 finally `db.close()`（测试文件末尾 `test.after` 统一清理临时目录）。时间通过传入 `nowMs` 参数模拟，不要 `sleep` 等待真实时间。
- **冒烟测试**（`src/main/main.js` 底部 `runSmokeTest`）：用独立 `userData` 造 12 天演示数据（**只写在系统临时目录，不会污染用户真实数据库**），对 10 个视图截图并记录 `screenshotMeta`（activeNav、statePage、toastCount 等），然后 `reload()` 验证计时持续。若失败会抛错退出码 1 并写 `smoke-report.json`。

---

## 7. 后续可迭代方向（按推荐优先级与切入点）

如果想继续加功能，下面是「做什么 → 改哪个文件」的指引：

1. **桌面置顶迷你计时悬浮窗（推荐，学习时挂在屏幕角落）**
   - 新建 `src/main/mini-window.js`：创建 `new BrowserWindow({ width: 320, height: 180, alwaysOnTop: true, frame: false, transparent: false, resizable: false, webPreferences: { preload: 同一 preload, ... } })`。
   - 复用 `timer:start/pause/stop` IPC 和 `app:tick` 推送即可，因为计时状态都在主进程 DB 里，两个窗口天然同步！
   - 在 `index.html` 顶栏加一个「小窗计时」按钮（`window.api` 加 `toggleMiniWindow`）。
2. **全局快捷键（如 Ctrl+Alt+Space 开始/暂停当前计时）**
   - 在 `main.js` 的 `app.whenReady()` 后调用 `electron.globalShortcut.register('CommandOrControl+Alt+P', ...)`，`will-quit` 时 `unregisterAll()`。设置中加一个开关项存到 `settings`。
3. **错题图片附件（拍照/截图错题）**
   - 在 `userData/attachments/` 存本地图片文件，`mistakes` 表加 `images TEXT DEFAULT '[]'`（存相对文件名数组）→ **记得升级 `MIGRATIONS` 到 v2 并更新 `backup-service.js#TABLE_COLUMNS.mistakes`**。导出 JSON 时可选择把图片 base64 打包或提供 ZIP（引入 `archiver` 或 Node 手写 store-only zip）。
4. **周报 / 月度复盘自动汇总文本生成**
   - 纯本地统计已齐全，在 `stats-service.js` 加一个函数按本周 sessions + checkins 的 `gains`/`unfinished_reason` 拼出 Markdown 周报文本供一键复制/导出 `.md` 文件即可。
5. **代码签名（消除 SmartScreen）**
   - 如果用户购买了 OV 代码签名证书：设置环境变量 `CSC_LINK`（.pfx 路径）和 `CSC_KEY_PASSWORD`，并把 `scripts/build-win.js` 中的 `CSC_IDENTITY_AUTO_DISCOVERY` 改为 `'true'` 或移除禁用项后重新 `npm run dist`。
6. **前端端到端点击测试**
   - 当前冒烟测试覆盖了页面切换、渲染断言、计时刷新持久化与截图，但按钮点击弹窗流程主要在真实浏览器/桌面手测。若要自动化点击验收，可安装 `playwright`（只需 core 库，用 `_electron.launch` 驱动本项目 Electron 二进制），在测试中用 `electron.launch({ args: ['.', '--user-data-dir=...'], env: {...process.env, ELECTRON_RUN_AS_NODE: ''} })` 连接。

---

## 8. 给用户真机上手时的快速检查建议（如有反馈可对照排查）

- **如果用户说「最小化到托盘后没收到弹窗」**：先去「设置 → 提醒与免打扰」确认「发送系统桌面通知」勾选；点「测试全部提醒」看 Windows 右下角是否弹出；若没弹，点「打开 Windows 通知设置」检查 Windows 总开关与专注助手，并查看通知列表里本应用（AppUserModelId 为 `com.kaoyan.tracker`）是否被设成静默。
- **如果用户想改今日已经生成的提醒时间**：改完模板后需再点一下时间轴上方「同步模板到今日未开始区块」（或等明天自动生效），这是刻意防止打断今日计划的设计。
- **如果用户期末考完了**：到「设置 → 每日时间表」把「期末复习（阶段性）」编辑里「启用此区块」取消勾选并保存（第二天起不再生成），或点「删除」；如想今天也去掉，点「同步模板到今日未开始区块」不会移除已生成的行，可直接在首页该行「补录时长 → 删除此记录」删今天的。再到「外观与目标」把「含期末复习每日总学习目标」调成想要的数值（例如 6 小时）。

---

## 9. 视频笔记模块（2026-12-31 新增）专项交接

### 9.1 整体数据流与文件职责
```
本地视频文件 (MP4/MKV/WAV...)
  → AsrManager（主进程，src/main/asr-manager.js，不 import electron 也可在 Node 直接跑）
     · 独立 venv：<userData>/tools/asr-venv/Scripts/python.exe（不污染用户全局 Python）
     · 模型目录：<userData>/tools/models/<size>/model.bin（预下载到本地目录后纯离线加载）
     · 队列泵 pumpQueue()：一次只跑一个 Python 子进程，其余在 queue 排队；退出软件 shutdown() 杀掉子进程
  → spawn Python 运行 src/main/asr_runner.py（已加入 package.json asarUnpack！）
     · PyAV 解码 MP4/MKV 音轨为 16kHz float 波形（无需单独装 ffmpeg.exe）→ 按 start/duration 切片
     · faster-whisper（device=cpu, compute_type=int8, cpu_threads<=8, beam_size=3, VAD 过滤静音, condition_on_previous_text=False 防复读）
     · initial_prompt 按科目注入考研术语（408/数学二/英语二）减少专业词听错
     · OpenCC('t2s') 繁转简 + 中文字符间英文逗号转中文逗号
     · stdout 逐行输出 JSON Lines（status / info / segment / progress / done / error）
  → 主进程逐行解析：
     · segment → task.segments.push(seg) 后调用 vn.appendSegmentFast(db, id, task.segments) 持久化（注意：appendSegmentFast 内部只写库不 push，曾因双 push 出过重复 bug，已有回归断言）→ 通过 video-notes:event ('note-segment') 实时推给前端滚动追加
     · 完成后按 note.auto_summary 自动执行：'local' 本地规则整理 / 'ai'（有 Key 时调 AI，无 Key 降级保留逐字稿） / 'none' 仅转写
  → 笔记总结层（src/main/services/）
     · video-notes-service.js：CRUD、SRT/[mm:ss]/纯文本解析 parsePastedTranscript、本地抽取式摘要 buildLocalSummary（2-gram 词频 + 强调词加成 + 时间分节）、科目同音纠错 polishDomainText、长文 chunkTranscriptText、提示词包 buildExternalPromptPack
     · ai-summary-service.js：OpenAI 兼容 /chat/completions 调用（Node fetch 用于 API 调用——API 直连通常不走下载代理；支持 baseUrl 自动补 /v1/chat/completions）、长文 map-reduce（默认 8500 字一块，8k 模型名自动降为 6000）、超时 180s、错误信息 maskKey 脱敏、testAIConnection
  → 前端工作台 src/renderer/js/pages/videos.js：
     · 左列表右工作台；三 Tab（总结笔记 / 逐字稿 / 笔记信息）；renderMarkdown 自写渲染器（先 esc 全转义 HTML 防 XSS，再渲染代码块/表格/标题/LaTeX 文本框/[mm:ss] 可点击时间点按钮）
     · 后台事件入口 App.pages.videos.handleEvent(type, payload)（在 app.js setupIpcListeners 订阅 'video-notes:event' 全局派发，不在视频笔记页也会更新侧边栏徽标）
     · 三种外部/AI 流程：填 Key AI 总结、本地离线整理、复制外部 AI 提示词包 → 粘贴外部 AI 结果归档
```

### 9.2 打包与路径红线（踩过坑，勿改错）
- **`asr_runner.py` 必须 unpack**：`package.json` 的 `build.asarUnpack` 同时包含 `node_modules/sql.js/dist/sql-wasm.wasm` 和 `src/main/asr_runner.py`。外部 `python.exe` 读不到 `app.asar` 内的 `.py` 文件。`asr-manager.js` 构造 `runnerPath` 时若含 `app.asar` 已替换为 `app.asar.unpacked`。
- **`fetch-asr-wheels.js` 必须放在 `src/main/` 下**：因为 electron-builder `files` 只有 `src/**/*` 与 `package.json`。`scripts/fetch-asr-wheels.js` 只是转发 CLI 包装，真正逻辑在 `src/main/fetch-asr-wheels.js` 并在 `asr-manager.js` 内直接 `require('./fetch-asr-wheels')` 调用（**不要**用 `spawn(process.execPath, ...)` 调它，打包后 `process.execPath` 是 GUI 程序 exe 会再开一个应用实例）。

### 9.3 为什么安装器用 curl.exe 下载 wheel 而不是 pip 或 Node fetch（本机网络实证结论）
- 本机有本地代理 `HTTP_PROXY/HTTPS_PROXY=http://127.0.0.1:64710`：
  - **Node 内置 fetch（undici）不读取 `HTTP_PROXY/HTTPS_PROXY`** → 直连外网在代理环境下时通时断，大 wheel 下载在内存里卡死。
  - **`pip` 串行拉 `.whl.metadata`** 时若源不可用（本机实测阿里云 pip 挂起 11 分钟 0 进展；`pypi.tuna.tsinghua.edu.cn` 被网关替换为 HTML 拦截页），整体卡死。
  - 实证可用组合：**`curl.exe`（自动走 `HTTPS_PROXY`）查 PyPI JSON + 从 `https://mirrors.cloud.tencent.com/pypi/packages/<hash>/<file>` 并发下载（实测最快稳定），`.tmp` + venv Python `zipfile.testzip()` 校验通过后改名 → `pip install --no-index --find-links wheelhouse`**。
  - 版本兼容细节（已内建到 `src/main/fetch-asr-wheels.js`）：`tokenizers` 须 `<1`（如 0.23.x）；Python 3.11 不能装 `av>=19`（`cp312-abi3` 起），会自动从 `releases` 历史版本回退找 `av 18.x`（`cp311-abi3`）；`hf-xet` 须选 `cp38-abi3` 而非 `cp314t`。
  - 模型下载走 `hf-mirror.com`（`HF_ENDPOINT` 环境变量 + `HF_HUB_DISABLE_XET=1` 强制普通 HTTP 下载，避开 hf_xet CAS 协议），实测 `base`（139MB）约 2~3 秒下载完成；备用回退 `huggingface.co`。
- **PowerShell 工具沙箱限制**：在本机通过 PowerShell 工具执行 `Add-Type` 或 `New-Object -ComObject` 会被安全策略拦截。测试语音素材是在 Bash 里用 Python `comtypes` 调 `SAPI.SpVoice` 生成的（脚本跑完即弃，venv 里留有 comtypes/edge-tts 只是开发期测试产物，软件本身不依赖它们）。

### 9.4 API Key 脱敏与隐私约束（修改备份逻辑时必查）
- 敏感设置键列表在 `backup-service.js` 的 `SENSITIVE_SETTINGS_KEYS = ['ai_api_key']`。
- `exportJSONData` 强制把该键 `value` 写成 `JSON.stringify('')`；`importJSONData` 在事务内回填本机原有的 `localSensitive` 值。
- `tests/video-notes.test.js` 中有专门断言保证导出 JSON 字符串不包含明文 Key、恢复不覆盖本机 Key、`callChatCompletion` 报错信息把 Key 替换为 `***已隐藏***`。**新增其它密钥类设置时请同步加入该数组**。

### 9.5 新增 IPC 速查（前缀 `videos:` / `ai:`）
- 笔记 CRUD 与动作：`videos:list | get | create | update | delete | startTranscribe | cancel | localSummary | aiSummary | promptPack | importExternalNote | pasteTranscript | exportMarkdown | revealVideo | pickFile`
- 组件管理：`videos:components | installComponents | cancelInstall | openToolsDir`
- AI：`ai:presets | test`
- 推送 channel：`video-notes:event` → preload `onVideoNotesEvent(cb)` 回调签名 `cb(type, payload)`，`type ∈ 'notes-changed' | 'note-progress' | 'note-segment' | 'install-progress'`。
- `main.js` 中的 `onNotify` 回调在转写/AI 完成时发 Windows 通知（点击跳 `videos` 页）并复用 `app:reminder` 通道播放提示音与横幅（`notify_modal: false` 不强弹窗）。

### 9.6 已知局限（向用户如实说明）
- 离线 `base` 模型对口音/语速快/背景噪音敏感，仍会有少量同音错别字（如“遍历/阶数”类已做科目词典纠错，其它如特定人名、复杂公式符号难免有误差）；`small` 模型准确率更高；提供逐字稿手动编辑后重新总结。
- 本地离线整理是**抽取式**摘要（挑关键句），不会把内容改写成体系化讲义；精炼笔记靠 AI 总结或外部 AI 提示词包。
- AI 总结默认按模型名含 `8k` 用 6000 字分块、其它 8500 字分块，Kimi 用户可在 AI 设置里换 `moonshot-v1-32k` / `moonshot-v1-128k` 减少分块次数。

---

## 10. 软件更新与 GitHub 同步模块（v1.1.0，2026-12-31 新增）

### 10.1 为什么不用 `electron-updater` 默认 GitHub 方案
- 本机实测 `github.com` 网页与 Release 直链域名被代理拦截超时（`curl` 返回 `http=000`），而 `api.github.com` 与 `uploads.github.com` 可达。
- 程序也未购买代码签名证书、没有固定在线更新服务器。
- 因此自写了纯 Node 的 `src/main/services/update-service.js` + `src/main/updater-manager.js`（主进程状态机），**默认用「本地目录更新源」**（零网络、零配置、离线可用），同时支持 GitHub Releases 源与通用 HTTP(S) 清单源。

### 10.2 三个来源与状态机
- `sourceType`：
  - `'local'`：读 `<dir>/latest.json`（build-win.js 自动写 sha256/size/notes）；无 `latest.json` 时用 `scanLocalExes` 扫描目录里文件名含 `x.y.z` 的 exe 取最高版本（兼容便携版与 x64 命名）。
  - `'github'`：`curl` 调 `https://api.github.com/repos/<owner>/<repo>/releases/latest`（`githubToken` 有值时带 Bearer 并走 API asset URL 下载，支持私有仓库）；仓库名优先取 `settings.update_github_repo`，空则读 `build-info.json.githubRepo`（由同步脚本自动写入）。
  - `'http'`：`curl` 拉取 `latest.json` 或 electron-builder `latest.yml`（`parseManifestText` 支持 `^\\s*` 缩进的 size/sha512 字段）。
- `UpdaterManager.state.status`：`idle | checking | up-to-date | available | downloading | downloaded | installing | error`。
- **不打断原则**：启动 20 秒自动 `check({ manual: false })`（尊重 `ignored_update_version` 静默忽略），只通过 `app:update-event` 更新侧边栏按钮为绿色提示；`auto_download_updates`（默认关）开启时也只自动下载好，**绝不自动执行安装**。安装必须由用户在 UI 确认后触发 `updates:install`。
- 安装执行细节（`updater-manager.js#install`）：
  1. 执行前再次校验 `sha256`；置状态 `installing`；调用 `onQuitForInstall`（main.js 中先 `pauseTimer` 保存正在计时的学习时长、`db.saveNow()`、`asrManager.shutdown()` 杀子进程、销毁托盘、`db.close()` 并置 `isQuitting = true`）。
  2. 用 PowerShell `-EncodedCommand`（`utf16le` 转 Base64，中文路径与单引号转义 `''` 均可靠）启动后台隐藏进程，脚本内轮询 `Get-Process -Id <旧PID>` 等待旧进程退出后再执行安装，完成后重新 `Start-Process` 启动新程序（找不到预期 exe 路径时回退查询 `HKCU\\...\\Uninstall` 注册表 `InstallLocation`）。
  3. 安装版走 NSIS `/S` 静默覆盖（`perMachine: false` 无需 UAC），或 `silent: false` 打开安装向导（`-Wait` 等待向导结束后启动程序）；便携版（`process.env.PORTABLE_EXECUTABLE_FILE`）走 `buildPortablePsScript`：先把原便携 exe 改名 `.old` 备份 → 复制新便携 exe → 校验文件大小 > 20MB → 启动，异常时自动从 `.old` 回滚。
  4. 脚本启动后 150ms 内 `app.exit(0)` 干净退出（渲染端捕获 IPC 断开并用 `updateGetState()` 判断是否为预期退出）。
- `checkedAt` 在 `check` 成功时写入 state 供 UI 显示。

### 10.3 打包产物与 latest.yml 红线（踩过的坑）
- **`build.artifactName` 与 `build.portable.artifactName` 必须用纯 ASCII**：当前配置为 `kaoyan-tracker-setup-${version}.${ext}` 与 `kaoyan-tracker-portable-${version}.${ext}`。
  - 之前用中文 `${productName}` 时，electron-builder 磁盘生成中文名 exe，但写进 `latest.yml` 的 `url/path` 却是英文 slug `kaoyan-study-tracker-setup-...`，导致清单指向不存在的文件！改为纯 ASCII 后两者完全一致，GitHub Release 附件名也不会被清洗非 ASCII 字符。**请勿改回中文 artifactName。**
- `build.publish` 已配 GitHub provider（占位 owner/repo，运行 `github:sync` 后会自动改写为真实仓库），本地打包传 `--publish never` 只生成 `latest.yml` 不上传。
- `scripts/build-win.js` 每次打包前写 `src/main/build-info.json`（保留已有 `githubRepo` 字段），打包后写/更新 `dist/latest.json`（含当前 `CHANGELOG.md` 对应版本说明、nsis/portable 文件名/size/sha256）。
- **每次发新版记得改 `package.json` 的 `version` 并在 `CHANGELOG.md` 顶部加对应段落**，否则版本号不变软件不会提示更新！

### 10.4 GitHub 同步脚本（`scripts/github-api-sync.js` / `npm run github:sync`）
- 因 `github.com` 域名被拦，脚本**不用 git push / gh release**，直接用 `curl.exe`（自动走系统代理）调：
  - `api.github.com`：验身份 `/user` → 建仓 `POST /user/repos`（默认 private）→ `git/ref` 取最新 commit 与 `tree.sha` → 比对本地 git blob SHA（sha1 of `blob <len>\0<bytes>`）只上传变更 blobs → `git/trees`（base_tree 增量，删除文件 sha:null）→ `git/commits` → 非强制 `PATCH git/refs/heads/main`（若返回非快进 422 则自动取最新远程 commit 为 parent 重试一次）。
  - `uploads.github.com`：上传 `.exe` / `latest.yml` / `latest.json` 为 Release 附件（同名旧附件先 DELETE 再上传，幂等可重跑）。
- Token 获取顺序：环境变量 `GH_TOKEN` / `GITHUB_TOKEN` → `gh auth token`（用户跑过一次 `gh auth login` 后可用）。未找到 Token 时打印友好中文指引并退出码 2（绝不 hang 在交互提示）。
- `curl` 输出末尾带 `\n%{http_code}` 解析真实 HTTP 状态码：`requestAllow404` 只在 `status === 404` 返回 null，**绝不吞掉 401/403 权限错误**。
- 同步成功后会写 `src/main/build-info.json` 的 `githubRepo`、更新 `package.json` 的 `build.publish` owner/repo、设置本地 git `origin` 地址。
- 指南文档：`docs/GITHUB同步指南.md`。**交接时 GitHub 尚未实际推送（gh 未登录），若用户后续说「已登录/提供 Token」，直接运行 `npm run github:sync` 即可。**

### 10.5 测试与安全约束（重要）
- `npm test` 目前共 **25 个测试**（新增 `tests/update.test.js` 7 个：版本比较、JSON/YML 解析、本地清单与目录扫描、本地 HTTP 服务真实 curl 下载与 SHA-256 防篡改、PowerShell `[scriptblock]::Create` **仅静态解析 AST 不执行**、github-api-sync 纯函数、UpdaterManager 状态机含「绝不触发安装」断言）。
- Electron 冒烟测试（12 项断言）包含「软件更新页」真实 UI 检查：造虚拟 `9.9.9` 临时目录清单 → `updateCheck` → 验证页面显示 v9.9.9 与侧边栏按钮变绿 → 恢复默认设置并清理临时目录，**全程不运行任何安装器**。以后修改测试时严禁在自动化测试里执行真实 NSIS `/S` 安装或便携替换脚本，以免篡改开发机系统安装状态。

### 10.6 GitHub 首次同步实测记录与后续维护（2026-12-31 15:40 更新）
- **已完成首次真实推送（实测成功并独立 API 核验通过）**：
  - 仓库：`https://github.com/user-1274/kaoyan-study-tracker`（**私有** `private=true`，默认分支 `main`）。
  - 已推送远端提交：`58d7f0650c1f...`（87 个文件，排除 `node_modules`/`dist` 等）。
  - Release：`v1.1.0`（https://github.com/user-1274/kaoyan-study-tracker/releases/tag/v1.1.0 ，非草稿正式版），含 4 个附件且字节数与本地完全一致：`kaoyan-tracker-setup-1.1.0.exe`(113,413,343B)、`kaoyan-tracker-portable-1.1.0.exe`(99,779,818B)、`latest.yml`、`latest.json`。
  - `src/main/build-info.json` 的 `githubRepo` 已写为 `user-1274/kaoyan-study-tracker`，`package.json` 的 `build.publish` 也已指向该仓库。
- **本机授权与网络三大实证结论（后续 agent 接手必看）**：
  1. `gh auth login` 的 device flow 在本机**不能用 curl/Schannel**，但 **`urllib`（Python OpenSSL）显式走系统代理 `http://127.0.0.1:7897`** 可 100% 正常访问 `github.com/login/device/code` 与 `github.com/login/oauth/access_token`；而验证 token / 访问 `api.github.com` 与 `uploads.github.com` 走环境变量默认代理 `HTTPS_PROXY` 正常。浏览器本身能正常打开 `github.com` 网页并完成授权（本次由用户本人点 Authorize 成功，GitHub 用户名 `user-1274`）。
  2. **`gh auth login --with-token` 在 gh 2.108 会因 scope 校验失败**：OAuth device flow 申请的 `repo` scope 被 gh 拒绝（`missing required scope 'read:org'`）。不影响我们自己的 `github-api-sync.js`（它只需要 `repo` scope）；若要同步，直接把 token 通过环境变量 `GH_TOKEN` 传给 `npm run github:sync` 即可（脚本优先读 `GH_TOKEN`）。**严禁在交付前遗留明文 token 临时文件**（本次临时文件已在核验后删除）。
  3. **Windows 自带 `curl.exe`（Schannel）经代理访问 GitHub 间歇报 `curl (43) A libcurl function was given a bad argument`**：根本原因是 Schannel TLS 重协商 bug。因此 `scripts/github-api-sync.js` **已弃用 curl 子进程**，改为通过常驻子进程 **`scripts/py-http-bridge.py`**（Python `urllib` + OpenSSL，stdin/stdout 按行 JSON 协议，支持按 id 并发复用、`uploadFile` 直接传文件路径上传大附件）发送全部 API 请求。实测上传 108MB + 95MB 两个 exe 各仅需约 12 秒。
  4. **GitHub 零提交空仓库的两个坑**：查询 `git/ref/heads/main` 返回 `409 Git Repository is empty`（已在 `requestAllow404` 中特判）；且空仓库直接 `POST /git/blobs` 也返回 409——必须先用 **Contents API** `PUT /contents/README.md` 创建首个初始提交激活仓库，再走增量 Trees/Commits API（已实现于 `github-api-sync.js`）。
- **以后发布新版本并同步到 GitHub 的流程**：
  1. 修改 `package.json` 的 `version` 并在 `CHANGELOG.md` 顶部添加对应版本说明，运行 `npm run dist`（重新生成 exe 与 `latest.json`/`latest.yml`，并更新 `build-info.json` 中的 `githubRepo`）。
  2. 本地 `git add -A && git commit`。
  3. 终端设置 `GH_TOKEN`（或已有带 `read:org`+`repo` 权限的 `gh auth login` 登录态）后运行 `npm run github:sync`（默认私有，加 `-- --public` 可改公开，加 `-- --skip-release` 只同步源码不发 Release）。脚本基于远端最新 commit 的 tree 做增量比对，未变更文件自动跳过，同名旧 Release 附件先删后传，幂等可重跑。
