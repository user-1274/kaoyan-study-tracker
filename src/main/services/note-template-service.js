'use strict';

/**
 * 笔记提示词模板服务（note_templates 表）
 * - 首次自动内置 4 套考研模板（默认 7 节考研精讲为默认模板）
 * - 支持自定义提示词、适用科目匹配、设默认；占位符 {{title}} {{subject}} {{chapter}} {{transcript}} {{format_guide}} 自动替换
 */

const { nowISO } = require('../time-utils');

const SEVEN_SECTION_FORMAT_GUIDE = `请严格按以下 7 个小节输出 Markdown 笔记（一级标题用「## 一、一句话总结」~「## 七、考研科目关联标签」格式）：
## 一、一句话总结
（用 20~60 字一句话精准概括本节讲了什么、解决什么问题）
## 二、本节核心知识点
（分条列出核心定义、原理、定理、性质与关键术语；公式用 LaTeX $...$ 或清晰文本公式表示并说明适用条件；关键处标注时间戳 [mm:ss]）
## 三、按时间顺序的要点提纲
（严格按讲课时间顺序列出提纲，每一条都必须带可点击的时间戳格式 [mm:ss] 或 [h:mm:ss]，例如：- [04:15] 讲解了...）
## 四、例题/算法/公式/代码片段
（若视频中出现了例题、算法步骤、公式推导或代码，完整提炼题干/算法步骤/公式/代码块（代码用 \`\`\` 代码块）与解题思路；若本视频确实没有，明确写「本节以概念讲解为主，无具体例题或代码片段」，不要编造）
## 五、易错点与容易混淆的概念
（老师强调过的易错点、陷阱、适用前提，以及容易混淆概念的对比，可用表格或分条对比）
## 六、待复习问题或自测题
（出 5~8 道检验掌握程度的自测题，必须用「1. 」「2. 」编号列表逐条列出问题本身，方便直接导入错题本；简要参考答案统一放在列表下方以「### 参考答案」开头的小节中，每行以「- 」开头）
## 七、考研科目关联标签
（给出 3~5 个形如「408-数据结构-树与二叉树」「数学二-极限」「英语二-长难句」格式的三级科目标签，每行用 \`标签\` 包裹；并在本节最后一行单独写一行纯文本：关联标签：标签1, 标签2, 标签3）`;

const BUILTIN_TEMPLATES = [
  {
    id: 'tpl_builtin_7s',
    name: '默认：考研 7 节结构化精讲',
    subject: '',
    is_default: 1,
    prompt: `你是一位资深考研辅导名师与笔记专家。请将下面的视频讲课语音转写文字稿整理成一份高质量、可直接背诵复习的考研笔记。
笔记标题：{{title}}
关联科目：{{subject}}
章节/主题：{{chapter}}
（注意：文字稿来自语音识别，可能存在少量同音错别字，请根据学科常识智能纠正如“变例”->“遍历”、“接数”->“阶数”等，但不要臆造原讲稿没有的知识点；保留关键时间戳 [mm:ss]。）

{{format_guide}}

以下是视频文字稿：
{{transcript}}`,
  },
  {
    id: 'tpl_builtin_408',
    name: '408 专业课（代码/算法/复杂度/易混对比）',
    subject: '408',
    is_default: 0,
    prompt: `你是计算机考研 408（数据结构、计算机组成原理、操作系统、计算机网络）辅导专家。请把下面的 408 课程讲稿整理为便于背诵与上机复盘的笔记。
标题：{{title}} ｜ 章节：{{chapter}}

${SEVEN_SECTION_FORMAT_GUIDE}

额外要求：
- 「核心知识点」中数据结构类需写清逻辑结构、存储结构与操作步骤；算法必须给出时间/空间复杂度分析（如 O(n)）。
- 「例题/算法/公式/代码片段」中若涉及算法或代码，请用 C/C++ 代码块整理核心伪代码或代码，并用注释标出关键行。
- 「易错点」重点对比易混概念（如栈与队列、进程与线程、分页与分段等）。

讲稿如下：
{{transcript}}`,
  },
  {
    id: 'tpl_builtin_math',
    name: '数学二（公式条件/推导/题型步骤版）',
    subject: '数学二',
    is_default: 0,
    prompt: `你是考研数学二（高等数学、线性代数）名师。请把下面的数学课语音文字稿整理成严谨的复习笔记（注意修正语音识别把数学符号听错的文字表述，公式用 LaTeX 表达）。
标题：{{title}} ｜ 章节：{{chapter}}

${SEVEN_SECTION_FORMAT_GUIDE}

额外要求：
- 每个公式/定理必须注明【使用前提/条件】（如洛必达法则的 0/0 或 ∞/∞ 型、泰勒展开的阶数要求）。
- 若出现典型题型，请写出「题型识别 → 标准解题步骤 → 关键公式」三段式。

讲稿如下：
{{transcript}}`,
  },
  {
    id: 'tpl_builtin_quick',
    name: '快速精简版（5 分钟回顾一页纸）',
    subject: '',
    is_default: 0,
    prompt: `请将下面的视频讲稿浓缩为一页纸速记笔记，不要长篇大论，输出 Markdown：
标题：{{title}} ｜ 科目：{{subject}}

## 一、一句话总结
（一句话说清本节核心）
## 二、本节核心知识点
（最多 6 条最重要的考点）
## 三、按时间顺序的要点提纲
（按时间顺序 6~10 条，每条带 [mm:ss] 时间戳）
## 四、例题/算法/公式/代码片段
（只放最关键的公式或结论，无则略写）
## 五、易错点与容易混淆的概念
（最多 3 条）
## 六、待复习问题或自测题
（3 道编号问题，参考答案放在「### 参考答案」下）
## 七、考研科目关联标签
关联标签：标签1, 标签2

讲稿如下：
{{transcript}}`,
  },
];

function ensureSeedTemplates(db) {
  const row = db.get('SELECT COUNT(*) AS c FROM note_templates');
  if (row && Number(row.c) > 0) return false;
  seedBuiltinTemplates(db);
  return true;
}

function seedBuiltinTemplates(db) {
  const ts = nowISO();
  for (const t of BUILTIN_TEMPLATES) {
    const exist = db.get('SELECT id FROM note_templates WHERE id = ?', [t.id]);
    if (exist) {
      db.run('UPDATE note_templates SET name = ?, prompt = ?, is_default = ?, subject = ?, is_builtin = 1, updated_at = ? WHERE id = ?', [t.name, t.prompt, t.is_default, t.subject, ts, t.id]);
    } else {
      db.run('INSERT INTO note_templates (id, name, prompt, is_default, subject, is_builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', [t.id, t.name, t.prompt, t.is_default, t.subject, ts, ts]);
    }
  }
  db.saveNow();
}

function listTemplates(db) {
  ensureSeedTemplates(db);
  return db.all('SELECT * FROM note_templates ORDER BY is_default DESC, is_builtin DESC, created_at ASC');
}

function getTemplate(db, id) {
  return db.get('SELECT * FROM note_templates WHERE id = ?', [id]);
}

function saveTemplate(db, input) {
  const name = String(input.name || '').trim();
  const prompt = String(input.prompt || '').trim();
  if (!name) throw new Error('模板名称不能为空');
  if (!prompt) throw new Error('提示词内容不能为空');
  const ts = nowISO();
  const id = input.id ? String(input.id) : 'tpl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  const isDefault = input.is_default || input.isDefault ? 1 : 0;
  if (isDefault) db.run('UPDATE note_templates SET is_default = 0');

  const exist = getTemplate(db, id);
  if (exist) {
    db.run('UPDATE note_templates SET name = ?, prompt = ?, is_default = ?, subject = ?, updated_at = ? WHERE id = ?', [name, prompt, isDefault, String(input.subject || ''), ts, id]);
  } else {
    db.run('INSERT INTO note_templates (id, name, prompt, is_default, subject, is_builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', [id, name, prompt, isDefault, String(input.subject || ''), ts, ts]);
  }
  db.saveNow();
  return getTemplate(db, id);
}

function deleteTemplate(db, id) {
  const t = getTemplate(db, id);
  if (!t) return { deleted: false };
  db.run('DELETE FROM note_templates WHERE id = ?', [id]);
  // 若删掉的是默认模板，自动把另一个内置默认模板设为默认
  if (t.is_default) {
    const next = db.get('SELECT id FROM note_templates ORDER BY is_builtin DESC LIMIT 1');
    if (next) db.run('UPDATE note_templates SET is_default = 1 WHERE id = ?', [next.id]);
  }
  db.saveNow();
  return { deleted: true };
}

function resolveTemplate(db, { templateId = '', subject = '' } = {}) {
  ensureSeedTemplates(db);
  if (templateId) {
    const t = getTemplate(db, templateId);
    if (t) return t;
  }
  const all = db.all('SELECT * FROM note_templates');
  if (!all.length) {
    // 兜底用内存中的内置模板（不依赖表）
    return { ...BUILTIN_TEMPLATES[0] };
  }
  if (subject) {
    const subMatch = all.find((t) => t.is_default && t.subject === subject) || all.find((t) => t.subject === subject);
    if (subMatch) return subMatch;
  }
  return all.find((t) => t.is_default) || all[0];
}

/** 渲染模板占位符；若用户自定义模板未写 {{transcript}}，自动在末尾附上逐字稿避免模型收不到正文 */
function renderPromptTemplate(tpl, vars) {
  let out = String(tpl || '');
  const formatGuide = vars.formatGuide || SEVEN_SECTION_FORMAT_GUIDE;
  const map = {
    title: vars.title || '',
    subject: vars.subject || '',
    chapter: vars.chapter || '',
    keywords: (vars.keywords || []).join('、'),
    transcript: vars.transcriptText || '',
    format_guide: formatGuide,
  };
  let hadTranscript = /\{\{\s*transcript\s*\}\}/.test(out);
  for (const [k, v] of Object.entries(map)) {
    out = out.replace(new RegExp('\\{\\{\\s*' + k + '\\s*\\}\\}', 'g'), String(v));
  }
  if (!hadTranscript && vars.transcriptText) {
    out = out.trimEnd() + `\n\n请按上述要求整理笔记。以下是视频逐字稿：\n\n${vars.transcriptText}`;
  }
  return out;
}

module.exports = {
  SEVEN_SECTION_FORMAT_GUIDE,
  BUILTIN_TEMPLATES,
  ensureSeedTemplates,
  seedBuiltinTemplates,
  listTemplates,
  getTemplate,
  saveTemplate,
  deleteTemplate,
  resolveTemplate,
  renderPromptTemplate,
};
