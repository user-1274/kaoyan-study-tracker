'use strict';

/**
 * 默认时间表、默认设置、默认考研三阶段与科目配色。
 */

const SUBJECT_PRESETS = ['数学二', '408', '英语二', '期末复习', '复盘', '休息', '非学习', '政治', '其他'];

const SUBJECT_COLORS = {
  数学二: '#3b82f6',
  '408': '#8b5cf6',
  英语二: '#10b981',
  期末复习: '#f59e0b',
  复盘: '#14b8a6',
  休息: '#64748b',
  非学习: '#475569',
  政治: '#ef4444',
  其他: '#a855f7',
};

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function rule(type, value, message, enabled = true) {
  return { id: uid('r'), type, value, message, enabled };
}

const RAW_DEFAULT_BLOCKS = [
  {
    key: 'wash', name: '起床洗漱', subject: '非学习', category: 'life', start_time: '09:00', plan_minutes: 30,
    steps: ['起床洗漱、整理内务', '简单早餐，准备进入学习状态'],
    reminders: [rule('clock', '09:30', '准备开始背英语单词，进入上午学习状态！')],
  },
  {
    key: 'vocab', name: '英语二词汇', subject: '英语二', category: 'exam', start_time: '09:30', plan_minutes: 120,
    steps: ['第 1–60 分钟：新词学习 / 第一轮背诵', '第 60 分钟起：休息 5 分钟并换一组单词', '继续新一组词汇背诵', '剩余 30 分钟：标记不熟的词，只复习错词'],
    reminders: [
      rule('elapsed', 60, '休息 5 分钟并换一组单词'),
      rule('remaining', 30, '标记不熟的词，只复习错词'),
    ],
  },
  {
    key: 'lunch', name: '午饭午休', subject: '休息', category: 'life', start_time: '11:30', plan_minutes: 120,
    steps: ['午餐', '午休 30–40 分钟（不宜过久）', '放松眼睛、清醒一下'],
    reminders: [rule('clock', '13:20', '准备下午学习，洗把脸清醒一下')],
  },
  {
    key: 'final_exam', name: '期末复习（阶段性）', subject: '期末复习', category: 'final', start_time: '13:30', plan_minutes: 120,
    steps: ['第 1–70 分钟：看课 / 梳理章节框架', '第 70 分钟起：停止看课，转为做题/套卷', '剩余 30 分钟：整理错题和高频考点'],
    reminders: [
      rule('elapsed', 70, '停止看课，转为做题/套卷'),
      rule('remaining', 30, '整理错题和高频考点'),
    ],
  },
  {
    key: 'rest1', name: '休息', subject: '休息', category: 'life', start_time: '15:30', plan_minutes: 30,
    steps: ['走动放松、喝水、远眺'],
    reminders: [rule('clock', '15:55', '准备进入 408 学习')],
  },
  {
    key: 'cs408', name: '408', subject: '408', category: 'exam', start_time: '16:00', plan_minutes: 120,
    steps: ['看课 70 分钟（现阶段：数据结构）', '动手写代码/画结构 30 分钟', '做题对答案、记录错因 20 分钟'],
    reminders: [
      rule('elapsed', 70, '停止看课，开始动手写代码/画结构'),
      rule('remaining', 30, '做题对答案，记录错因'),
    ],
  },
  {
    key: 'dinner', name: '晚饭休息', subject: '休息', category: 'life', start_time: '18:00', plan_minutes: 45,
    steps: ['晚饭', '散步放松'],
    reminders: [rule('clock', '18:40', '准备进入数学二学习')],
  },
  {
    key: 'math2', name: '数学二', subject: '数学二', category: 'exam', start_time: '18:45', plan_minutes: 120,
    steps: ['高等数学基础：看课/看书 70 分钟', '限时刷题（第 70 分钟起）', '整理错题本，写清错因和对应知识点（剩余 30 分钟）'],
    reminders: [
      rule('elapsed', 70, '进入限时刷题'),
      rule('remaining', 30, '整理错题本，写清错因和对应知识点'),
    ],
  },
  {
    key: 'rest2', name: '休息', subject: '休息', category: 'life', start_time: '20:45', plan_minutes: 10,
    steps: ['起身活动、喝水'],
    reminders: [rule('clock', '20:50', '准备进入英语二学习')],
  },
  {
    key: 'eng2_night', name: '英语二', subject: '英语二', category: 'exam', start_time: '20:55', plan_minutes: 60,
    steps: ['语法/长难句学习（前 30 分钟）', '动手拆长难句或做阅读（第 30 分钟起）', '剩余 10 分钟：把当天生词放进句子复习'],
    reminders: [
      rule('elapsed', 30, '开始动手拆长难句或做阅读'),
      rule('remaining', 10, '把当天生词放进句子复习'),
    ],
  },
  {
    key: 'review', name: '每日复盘', subject: '复盘', category: 'life', start_time: '21:55', plan_minutes: 15,
    steps: ['核对今日完成情况与错题数量', '填写今日收获、未完成原因', '写下明天第一个任务并完成打卡'],
    reminders: [rule('clock', '21:55', '填写今日完成情况、错题和明天第一个任务')],
  },
  {
    key: 'free', name: '自由/洗漱', subject: '非学习', category: 'life', start_time: '22:10', plan_minutes: null,
    steps: ['自由安排 / 洗漱', '最晚 24:00 睡觉'],
    reminders: [rule('clock', '23:45', '睡觉提醒：最晚 24:00 睡觉，准备洗漱休息', true)],
  },
];

function buildDefaultBlocks(template) {
  const prefix = template === 'weekend' ? 'we' : 'wd';
  return RAW_DEFAULT_BLOCKS.map((b, i) => ({
    id: `${prefix}_${b.key}`,
    template,
    tpl_key: b.key,
    name: b.name,
    subject: b.subject,
    category: b.category,
    start_time: b.start_time,
    plan_minutes: b.plan_minutes,
    steps: JSON.stringify(b.steps),
    reminders: JSON.stringify(b.reminders.map((r) => ({ ...r, id: `${prefix}_${b.key}_${r.id}` }))),
    enabled: 1,
    color: SUBJECT_COLORS[b.subject] || '#6366f1',
    sort_order: i,
  }));
}

const DEFAULT_SETTINGS = {
  theme: 'dark', // dark | light | system
  font_scale: 1, // 0.9 | 1 | 1.1 | 1.2 | 1.3
  notify_system: true, // 系统桌面通知
  notify_banner: true, // 应用内横幅
  notify_modal: false, // 应用内弹窗（默认关，避免遮挡；可开启）
  sound_enabled: true, // 提示音
  sound_type: 'chime', // chime | bell | piano | beep
  volume: 0.7, // 0 ~ 1
  allow_fullscreen: true, // 全屏时仍弹窗
  auto_start_timer: true, // 到达学习区块计划开始时间自动开始计时
  dnd_enabled: false, // 免打扰时段
  dnd_start: '23:50',
  dnd_end: '08:00',
  timer_display_mode: 'countdown', // countdown | countup
  daily_goal_exam_hours: 5, // 考研科目净学习目标（小时）
  daily_goal_total_hours: 7.5, // 含期末复习每日学习目标（小时）
  close_action: 'ask', // ask | tray | quit
  minimize_to_tray: true,
  launch_at_login: false,
  target_school: '',
  target_year: 2028,
  exam_date: '2027-12-18', // 可在设置中修改；默认 2028 考研预估初试日（2027-12 第三个周六）
  auto_backup: true,
  // 视频笔记 AI 总结（可选）：Key 仅存本机，导出 JSON 备份时自动脱敏
  ai_base_url: 'https://api.deepseek.com/v1',
  ai_api_key: '',
  ai_model: 'deepseek-chat',
  // 本地语音识别模型（tiny / base / small）与自定义 Python 路径（留空自动查找）
  asr_model_size: 'base',
  asr_python_path: '',
  // 软件更新
  update_source_type: 'local', // local | http | github
  update_local_dir: '', // 留空自动使用打包时记录的项目 dist 目录
  update_url: '', // http 更新清单地址（latest.json 或 latest.yml）
  update_github_repo: '', // GitHub owner/repo（例如 myname/kaoyan-study-tracker）
  github_token: '', // 可选：私有仓库读取或绕过直链限制时填写的 GitHub Token（仅存本机，备份脱敏）
  auto_check_updates: true, // 启动后 20 秒自动静默检查
  auto_download_updates: false, // 发现新版本自动后台下载好（仍须用户确认才安装重启，绝不自动重启）
  ignored_update_version: '',
  // 视频转录笔记模块 v3 设置
  note_engine_mode: 'local_rule', // 笔记默认生成方式：local_rule 本地离线整理 | local_llm 本地模型（OpenAI 兼容接口） | cloud_ai 云端 API
  local_llm_base_url: 'http://127.0.0.1:11434/v1', // 本地大模型标准 OpenAI 兼容接口（如 Ollama/LM Studio/vLLM）
  local_llm_model: 'qwen2.5', // 本地模型名称
  local_llm_api_key: '', // 本地接口鉴权 Key（通常 Ollama 可留空，导出备份自动脱敏）
  note_template_id: '', // 默认笔记模板 ID（留空自动使用默认模板）
  transcribe_concurrency: 1, // 转录队列并发数（默认 1，避免 CPU 占满）
  transcribe_language: 'zh', // 识别语言：zh 中文 | auto 自动检测
  online_download_quality: 'low_video', // 在线下载默认档位：low_video 低清带画面MP4（推荐，可播放联动） | audio_only 纯音频最省空间 | hd_video 720p 视频
  online_auto_clean_temp: false, // 在线下载的临时视频在转录完成后是否自动删除
  auto_save_draft: true, // 笔记编辑自动保存草稿
};

function buildDefaultPhases() {
  return [
    {
      phase: { id: 'ph_base', name: '基础阶段', start_date: '2026-09-01', end_date: '2027-06-30', goal: '打牢数学与专业课基础，建立英语词汇与语法体系', color: '#3b82f6', sort_order: 0 },
      milestones: [
        '数学二：高等数学 + 线性代数基础过完一轮，完成基础习题',
        '408：数据结构完成（看课 + 动手写代码 + 章节题）',
        '408：计算机组成原理完成一轮',
        '408：操作系统完成一轮',
        '408：计算机网络完成一轮',
        '英语二：核心词汇过 2 遍，语法与长难句系统学完',
      ],
    },
    {
      phase: { id: 'ph_enhance', name: '强化阶段', start_date: '2027-07-01', end_date: '2027-09-30', goal: '大题突破、错题二刷、真题分类训练', color: '#8b5cf6', sort_order: 1 },
      milestones: [
        '数学二：强化讲义与大题专项刷题完成',
        '数学二：基础+强化错题二刷，整理高频错因',
        '408：四门真题按章节/题型分类训练完成',
        '英语二：阅读真题精刷（2010 年起），总结题型套路',
        '英语二：作文模板与句型初步积累',
      ],
    },
    {
      phase: { id: 'ph_sprint', name: '冲刺阶段', start_date: '2027-10-01', end_date: '2027-12-17', goal: '整套真题限时模拟、背诵与查漏补缺', color: '#f59e0b', sort_order: 2 },
      milestones: [
        '数学二：近 15 年整套真题限时训练完成并复盘',
        '408：整套真题限时模拟至少 8 套，错题回归课本',
        '英语二：整套真题限时模拟 + 作文背诵默写',
        '政治：背诵与模拟卷选择/分析题（如纳入计划可自行修改）',
        '考前全真模拟（按正式考试时间 8:30–11:30 / 14:00–17:00）至少 3 次',
      ],
    },
  ];
}

const SOUND_TYPES = [
  { id: 'chime', name: '清脆风铃（推荐）' },
  { id: 'bell', name: '深沉钟声' },
  { id: 'piano', name: '柔和钢琴' },
  { id: 'beep', name: '简洁提示音' },
];

module.exports = {
  SUBJECT_PRESETS,
  SUBJECT_COLORS,
  DEFAULT_SETTINGS,
  SOUND_TYPES,
  buildDefaultBlocks,
  buildDefaultPhases,
};
