'use strict';

/**
 * AI 大模型总结服务（OpenAI 兼容接口：DeepSeek / Kimi / 通义千问 / OpenAI / 本地 Ollama 等均可接入）
 * - 纯 Node fetch（Node 22 / Electron 39 内置），默认超时 180 秒
 * - 只在用户主动点击「AI 总结」（或新建任务明确选择 AI 自动总结）时发送文字稿文本
 * - 错误信息中强制抹除 API Key，防止日志或弹窗泄露密钥
 */

const {
  buildAIPrompt, chunkTranscriptText, segmentsToTimestampedText, polishDomainText,
} = require('./video-notes-service');

const AI_PRESETS = [
  { id: 'deepseek', name: 'DeepSeek（深度求索）', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hint: '性价比高，适合中文长文总结' },
  { id: 'kimi', name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', hint: '长上下文支持好' },
  { id: 'qwen', name: '通义千问（阿里云百炼）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', hint: '阿里百炼兼容模式接口' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', hint: '需网络可访问 OpenAI' },
  { id: 'custom', name: '自定义 OpenAI 兼容接口', baseUrl: '', model: '', hint: '手动填写 Base URL 与模型名' },
];

function buildChatUrl(baseUrl) {
  let u = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!u) throw new Error('请填写 API Base URL');
  if (!/^https?:\/\//i.test(u)) throw new Error('API Base URL 必须以 http:// 或 https:// 开头');
  if (/\/chat\/completions$/i.test(u)) return u;
  if (/\/v1$/i.test(u)) return u + '/chat/completions';
  // 若用户填了 .../compatible-mode 之类的路径（非根路径），直接补 /chat/completions；否则补 /v1/chat/completions
  try {
    const parsed = new URL(u);
    if (parsed.pathname && parsed.pathname !== '/' && !parsed.pathname.endsWith('/v1')) {
      return u + '/chat/completions';
    }
  } catch (_) {}
  return u + '/v1/chat/completions';
}

function maskKey(text, apiKey) {
  let s = String(text == null ? '' : text);
  if (apiKey && apiKey.length >= 6) {
    s = s.split(apiKey).join('***已隐藏***');
  }
  return s.slice(0, 600);
}

async function callChatCompletion({ baseUrl, apiKey, model, messages, timeoutMs = 180000, maxTokens = 4000, fetchImpl = globalThis.fetch, temperature = 0.3 }) {
  if (!apiKey || !String(apiKey).trim()) throw new Error('尚未填写 API Key。请到「AI 设置」中填写，或改用本地离线整理。');
  const url = buildChatUrl(baseUrl);
  const modelName = String(model || '').trim();
  if (!modelName) throw new Error('请填写模型名称（Model）');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${String(apiKey).trim()}`,
      },
      body: JSON.stringify({
        model: modelName,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let json = null;
    try { json = JSON.parse(rawText); } catch (_) {}

    if (!res.ok) {
      const apiMsg = json && json.error && (json.error.message || json.error) ? (json.error.message || json.error) : rawText.slice(0, 200);
      let hint = '';
      if (res.status === 401 || res.status === 403) hint = '（API Key 无效或权限不足，请检查 Key 是否填对）';
      else if (res.status === 402) hint = '（账户余额不足，请到服务商平台充值或换用其他 Key）';
      else if (res.status === 404) hint = '（模型名或接口地址不存在，请检查模型名与 Base URL）';
      else if (res.status === 429) hint = '（触发速率限制，请稍等半分钟再试）';
      throw new Error(maskKey(`接口返回 HTTP ${res.status} ${hint}：${apiMsg}`, apiKey));
    }

    const content = json && json.choices && json.choices[0] && json.choices[0].message
      ? json.choices[0].message.content
      : null;
    if (!content) throw new Error('接口返回格式无法解析（未找到 choices[0].message.content）');
    return String(content).trim();
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('AI 请求超时（超过 ' + Math.round(timeoutMs / 1000) + ' 秒未返回），请检查网络或稍后重试，也可改用本地离线整理。');
    }
    if (err && /ENOTFOUND|ECONNREFUSED|ECONNRESET|fetch failed/i.test(String(err.message))) {
      throw new Error(maskKey(`网络连接失败：${err.message}。请检查电脑网络、代理设置或 Base URL 是否正确。`, apiKey));
    }
    throw new Error(maskKey(err && err.message ? err.message : String(err), apiKey));
  } finally {
    clearTimeout(timer);
  }
}

async function testAIConnection(settings, fetchImpl = globalThis.fetch) {
  const t0 = Date.now();
  const reply = await callChatCompletion({
    baseUrl: settings.ai_base_url,
    apiKey: settings.ai_api_key,
    model: settings.ai_model,
    messages: [{ role: 'user', content: '请只回复四个字：连接成功' }],
    timeoutMs: 30000,
    maxTokens: 20,
    fetchImpl,
  });
  return { ok: true, latencyMs: Date.now() - t0, reply };
}

const SYSTEM_PROMPT = '你是考研复习笔记专家。只输出用户要求的 Markdown 笔记正文，不要任何开场白或自我介绍。保持专业、准确、精炼，保留关键时间点标记 [mm:ss]。';

async function summarizeWithAI({ settings, note, onProgress, fetchImpl = globalThis.fetch }) {
  const segsPolished = (note.segments || []).map((s) => ({ ...s, text: polishDomainText(s.text, note.subject) }));
  const timestamped = segsPolished.length ? segmentsToTimestampedText(segsPolished) : (note.transcript || '');
  const text = (timestamped || '').trim();
  if (!text) throw new Error('还没有逐字稿内容，无法生成笔记。请先完成视频转写或在逐字稿页手动粘贴文字。');

  const base = { title: note.title, subject: note.subject, chapter: note.chapter };

  // 估算输入长度决定是否分块（按字符数，约 8000 中文字符 ≈ 8k~12k tokens，8k 上下文模型保守用 6000）
  const modelLower = String(settings.ai_model || '').toLowerCase();
  const chunkSize = modelLower.includes('8k') ? 6000 : 8500;
  const chunks = chunkTranscriptText(text, chunkSize);

  if (chunks.length === 1) {
    if (onProgress) onProgress('AI 正在生成结构化笔记…', 0.5);
    const userPrompt = buildAIPrompt({ ...base, transcriptText: text, mode: 'full' });
    const result = await callChatCompletion({
      baseUrl: settings.ai_base_url,
      apiKey: settings.ai_api_key,
      model: settings.ai_model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      timeoutMs: 180000,
      maxTokens: 5000,
      fetchImpl,
    });
    return result;
  }

  // 长文 map-reduce：分块提炼 -> 合并成统一笔记
  const partials = [];
  for (let i = 0; i < chunks.length; i++) {
    if (onProgress) onProgress(`AI 正在分段提炼长视频文字稿（第 ${i + 1}/${chunks.length} 段）…`, (i / (chunks.length + 1)));
    const prompt = buildAIPrompt({ ...base, transcriptText: chunks[i], partIndex: i + 1, totalParts: chunks.length, mode: 'map' });
    const part = await callChatCompletion({
      baseUrl: settings.ai_base_url,
      apiKey: settings.ai_api_key,
      model: settings.ai_model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      timeoutMs: 180000,
      maxTokens: 2200,
      fetchImpl,
    });
    partials.push(part);
  }

  if (onProgress) onProgress('AI 正在合并各段要点，生成最终笔记…', 0.92);
  const merged = await callChatCompletion({
    baseUrl: settings.ai_base_url,
    apiKey: settings.ai_api_key,
    model: settings.ai_model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildAIPrompt({ ...base, transcriptText: partials.join('\n\n---\n\n'), mode: 'reduce' }) },
    ],
    timeoutMs: 180000,
    maxTokens: 5000,
    fetchImpl,
  });
  return merged;
}

module.exports = {
  AI_PRESETS,
  buildChatUrl,
  maskKey,
  callChatCompletion,
  testAIConnection,
  summarizeWithAI,
};

/* ================= v3 新增：流式（SSE）生成、本地兼容接口、中止、checkpoint、单章节重生成 ================= */

const http = require('http');
const https = require('https');

function isLocalEndpoint(baseUrl) {
  const u = String(baseUrl || '').toLowerCase();
  return /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/.test(u);
}

function resolveChatUrl(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (/\/api\/chat\/?$/.test(raw)) return raw.replace(/\/+$/, ''); // Ollama 原生 /api/chat
  return buildChatUrl(baseUrl);
}

/**
 * 流式调用 OpenAI 兼容 /chat/completions（自动兼容 SSE `data: {...}` 与 Ollama 原生 JSON Lines）
 * - 基于 Node http/https（OpenSSL 栈，不使用 fetch，支持立即 req.destroy() 中止）
 * - 中止时抛出 err.aborted = true 且携带 err.partialText（已生成部分不丢失）
 */
function streamChatCompletion({
  baseUrl, apiKey, model, messages,
  timeoutMs = 600000, maxTokens = 6000, temperature = 0.3,
  allowEmptyKey = false, signal = null, onChunk = null,
}) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = resolveChatUrl(baseUrl); } catch (e) { reject(e); return; }
    const parsed = new URL(url);
    const isHttp = parsed.protocol === 'http:';
    const transport = isHttp ? http : https;

    if (!allowEmptyKey && (!apiKey || !String(apiKey).trim())) {
      reject(new Error('尚未填写云端 API Key。请在「AI 设置」填写 Key，或切换为「本地模型接口」或「本地离线整理」。'));
      return;
    }
    const modelName = String(model || '').trim();
    if (!modelName) { reject(new Error('请填写模型名称（Model）')); return; }

    const isOllamaNative = /\/api\/chat\/?$/.test(url);
    const bodyObj = isOllamaNative
      ? { model: modelName, messages, stream: true, options: { temperature } }
      : { model: modelName, messages, temperature, max_tokens: maxTokens, stream: true };
    const bodyStr = JSON.stringify(bodyObj);

    const headers = {
      'Content-Type': 'application/json',
      'Accept': isOllamaNative ? 'application/x-ndjson' : 'text/event-stream',
      'Content-Length': Buffer.byteLength(bodyStr),
    };
    if (apiKey && String(apiKey).trim()) headers.Authorization = `Bearer ${String(apiKey).trim()}`;
    else if (allowEmptyKey) headers.Authorization = 'Bearer ollama';

    let full = '';
    let settled = false;
    let timedOut = false;
    let abortedByUser = false;

    const req = transport.request({
      hostname: parsed.hostname,
      port: parsed.port || (isHttp ? 80 : 443),
      path: parsed.pathname + (parsed.search || ''),
      method: 'POST',
      headers,
      agent: false, // 每条流式请求独立 socket，关闭即释放，不残留空闲连接池
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          errCleanup();
          const raw = Buffer.concat(chunks).toString('utf8');
          let msg = raw.slice(0, 300);
          try {
            const j = JSON.parse(raw);
            if (j.error) msg = j.error.message || (typeof j.error === 'string' ? j.error : JSON.stringify(j.error));
          } catch (_) {}
          let hint = '';
          if (res.statusCode === 401 || res.statusCode === 403) hint = '（API Key 无效或权限不足）';
          else if (res.statusCode === 404) hint = '（接口路径或模型名不存在；本地 Ollama 请确认模型已拉取且地址形如 http://127.0.0.1:11434/v1）';
          else if (res.statusCode === 429) hint = '（请求频率超限或账户额度不足）';
          const err = new Error(maskKey(`大模型接口返回 HTTP ${res.statusCode} ${hint}：${msg}`, apiKey));
          err.partialText = full;
          reject(err);
        });
        return;
      }

      let buf = '';
      const handleLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        let payloadStr = line;
        if (line.startsWith('data:')) payloadStr = line.slice(5).trim();
        else if (!line.startsWith('{')) return; // 忽略 SSE event:/retry: 行或心跳

        if (payloadStr === '[DONE]') return;
        try {
          const obj = JSON.parse(payloadStr);
          let piece = '';
          if (obj.choices && obj.choices[0]) {
            const ch = obj.choices[0];
            piece = (ch.delta && ch.delta.content) || (ch.message && ch.message.content) || '';
          } else if (obj.message && obj.message.content) {
            piece = obj.message.content; // Ollama 原生
          } else if (obj.response) {
            piece = obj.response;
          } else if (obj.error) {
            throw new Error(typeof obj.error === 'string' ? obj.error : (obj.error.message || JSON.stringify(obj.error)));
          }
          if (piece) {
            full += piece;
            if (onChunk) onChunk(piece, full);
          }
        } catch (e) {
          if (e instanceof SyntaxError) return; // 半行/非标准行跳过（健壮容错）
          throw e; // 业务错误抛出由外层处理
        }
      };

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (settled) return;
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          try { handleLine(line); } catch (e) {
            clearTimeout(timer);
            settled = true;
            errCleanup();
            const err = new Error(maskKey('流式解析错误：' + e.message, apiKey));
            err.partialText = full;
            reject(err);
            try { req.destroy(); } catch (_) {}
            return;
          }
        }
      });
      res.on('end', () => {
        if (settled) return;
        if (buf.trim()) { try { handleLine(buf); } catch (_) {} }
        settled = true;
        clearTimeout(timer);
        errCleanup();
        if (!full.trim()) {
          const err = new Error('大模型接口未返回任何内容（可能上下文过长或模型未正常输出）');
          err.partialText = '';
          reject(err);
          return;
        }
        resolve(full.trim());
      });
      res.on('error', (e) => finishStreamError(e));
      res.on('aborted', () => finishStreamError(new Error('响应流意外中止（aborted）')));
      res.on('close', () => {
        if (!res.complete) finishStreamError(new Error('响应流在传输完成前关闭'));
      });
    });

    function errCleanup() {
      try { signal && signal.removeEventListener('abort', onAbort); } catch (_) {}
    }

    function finishStreamError(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      errCleanup();
      if (abortedByUser || (signal && signal.aborted)) {
        const e = new Error('用户手动停止了笔记生成');
        e.aborted = true;
        e.partialText = full;
        reject(e);
      } else if (timedOut) {
        const e = new Error(`大模型生成超时（超过 ${Math.round(timeoutMs / 1000)} 秒），已保留已生成部分。建议换更小模型或分章节生成。`);
        e.partialText = full;
        reject(e);
      } else {
        const msg = (err && err.message) ? err.message : '未知连接错误';
        let tip = msg;
        if (isLocalEndpoint(baseUrl)) {
          tip = `无法连接本地大模型接口（${baseUrl}）：${msg}。请确认本地模型服务（如 Ollama / LM Studio）已启动、端口正确且模型已拉取；也可改用「本地离线整理」。`;
        } else {
          tip = `网络连接失败：${msg}。请检查网络连接与接口地址（Base URL）是否正确。`;
        }
        const e = new Error(maskKey(tip, apiKey));
        e.partialText = full;
        reject(e);
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try { req.destroy(); } catch (_) {}
      finishStreamError(new Error('timeout'));
    }, timeoutMs);

    function onAbort() {
      abortedByUser = true;
      try { req.destroy(); } catch (_) {}
      finishStreamError(new Error('aborted'));
    }
    if (signal) {
      if (signal.aborted) { onAbort(); }
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => finishStreamError(err));

    req.write(bodyStr);
    req.end();
  });
}

/** 本地摘要压缩（只发摘要要点不发全文时使用：将逐字稿压缩为带时间戳的关键句） */
function compressTranscriptForCloud(note) {
  const { buildLocalSummary } = require('./video-notes-service');
  const s = buildLocalSummary({ title: note.title, subject: note.subject, chapter: note.chapter, segments: note.segments || [] });
  // 提取要点提纲部分 + 高频词，篇幅通常压缩到全文 25%~40%
  const lines = s.markdown.split('\n').filter((l) => /^[-\d]/.test(l.trim()) || l.startsWith('关联标签')).slice(0, 120).join('\n');
  return `（以下为本地提取的压缩讲稿要点，非完整逐字稿）\n${lines || segmentsToTimestampedText((note.segments || []).filter((_, i) => i % 2 === 0))}`;
}

/**
 * 流式笔记生成（支持本地兼容接口 local_llm / 云端 cloud_ai、中止、长文 checkpoint、单章节重生成）
 * @returns {Promise<{markdown: string, tags: string[], aborted?: boolean}>}
 */
async function summarizeStreaming({
  settings, note, mode = 'cloud_ai',
  templatePrompt = '', compressedOnly = false,
  resumeCheckpoints = null, sectionMarkdownTarget = null,
  signal = null, onChunk = null, onProgress = null, onCheckpoint = null,
}) {
  const vn = require('./video-notes-service');
  const tplSvc = require('./note-template-service');

  const segsPolished = (note.segments || []).map((s) => ({ ...s, text: vn.polishDomainText(s.text, note.subject) }));
  let fullTimestamped = segsPolished.length ? vn.segmentsToTimestampedText(segsPolished) : '';
  if (!fullTimestamped.trim() && note.transcript) fullTimestamped = note.transcript;
  if (!fullTimestamped.trim() && !sectionMarkdownTarget) throw new Error('还没有逐字稿内容，无法生成笔记。请先完成视频转写或粘贴讲稿。');

  let baseUrl, apiKey, modelName, allowEmptyKey, chunkSize;
  if (mode === 'local_llm') {
    baseUrl = settings.local_llm_base_url || 'http://127.0.0.1:11434/v1';
    apiKey = settings.local_llm_api_key || '';
    modelName = settings.local_llm_model || '';
    allowEmptyKey = true;
    chunkSize = 5200;
  } else {
    baseUrl = settings.ai_base_url;
    apiKey = settings.ai_api_key;
    modelName = settings.ai_model;
    allowEmptyKey = false;
    const ml = String(modelName || '').toLowerCase();
    chunkSize = ml.includes('8k') ? 6000 : 8500;
  }

  const systemMsg = {
    role: 'system',
    content: '你是考研复习笔记专家。只输出用户要求的 Markdown 笔记正文，不要任何开场白或自我介绍。保持专业、准确、精炼，保留关键时间点标记 [mm:ss]，并在第七节末尾按指定格式输出关联标签。',
  };
  const keywords = vn.buildLocalSummary({ title: note.title, subject: note.subject, chapter: note.chapter, segments: note.segments || [] }).keywords || [];

  // ---------- A. 单章节重新生成模式 ----------
  if (sectionMarkdownTarget) {
    const relevant = vn.pickTranscriptForSection(note.segments || [], sectionMarkdownTarget);
    const relText = vn.segmentsToTimestampedText(relevant.map((s) => ({ ...s, text: vn.polishDomainText(s.text, note.subject) })));
    const chunks = vn.chunkTranscriptText(relText, chunkSize);
    const relBody = chunks.length > 1 ? chunks.slice(0, 4).join('\n...\n') : relText;
    const prompt = `你正在为一篇考研笔记重新生成【其中一个章节】。
笔记标题：${note.title} ｜ 科目：${note.subject} ｜ 章节主题：${note.chapter || note.title}

当前该章节原文（供你参考结构并纠错补充）：
${sectionMarkdownTarget}

请从下面提供的相关文稿片段中提炼、核对并重新生成这一章节的内容。要求：
1. 只输出这一个章节的内容（可以保留原标题「${sectionMarkdownTarget.split('\n')[0]}」作为第一行，或直接输出正文列表，不要输出其它章节！）；
2. 内容必须来自提供的文稿片段，关键要点附带准确的 [mm:ss] 时间戳；
3. 与上下文笔记风格一致的 Markdown 格式（用 - 列表或必要的小标题/表格/代码块），精炼实用。

相关文稿片段：
${relBody}`;
    let streamed = '';
    const out = await streamChatCompletion({
      baseUrl, apiKey, model: modelName,
      messages: [systemMsg, { role: 'user', content: prompt }],
      allowEmptyKey, signal, maxTokens: 3000,
      onChunk: (piece, full) => { streamed = full; if (onChunk) onChunk(piece, full); },
    }).catch((err) => {
      if (err.aborted && err.partialText) return err.partialText;
      throw err;
    });
    const merged = vn.replaceMarkdownSection(note.note_markdown || '', sectionMarkdownTarget, out);
    return { markdown: merged, tags: note.tags || [], sectionOnly: true, partial: streamed !== out };
  }

  // ---------- B. 整篇生成（支持上传前二次确认摘要压缩模式） ----------
  const transcriptInput = compressedOnly ? compressTranscriptForCloud(note) : fullTimestamped;
  const chunks = vn.chunkTranscriptText(transcriptInput, chunkSize);

  if (chunks.length === 1) {
    const tplObj = templatePrompt
      ? { prompt: templatePrompt }
      : null;
    const userPrompt = tplObj
      ? tplSvc.renderPromptTemplate(tplObj.prompt, {
          title: note.title, subject: note.subject, chapter: note.chapter,
          transcriptText: chunks[0], keywords,
        })
      : vn.buildAIPrompt({ title: note.title, subject: note.subject, chapter: note.chapter, transcriptText: chunks[0], mode: 'full' }) +
        '\n\n额外排版要求：小节标题依次使用「## 一、一句话总结」「## 二、本节核心知识点」「## 三、按时间顺序的要点提纲」「## 四、例题 / 算法 / 公式 / 代码片段」「## 五、易错点与容易混淆的概念」「## 六、待复习问题或自测题（题目用 1. 编号列表，答案单独放在「### 参考答案」下）」「## 七、考研科目关联标签（最后一行写：关联标签：tag1, tag2）」。';

    const markdown = await streamChatCompletion({
      baseUrl, apiKey, model: modelName,
      messages: [systemMsg, { role: 'user', content: userPrompt }],
      allowEmptyKey, signal, maxTokens: 6000,
      onChunk: (piece, full) => { if (onChunk) onChunk(piece, full, true); },
    }).catch((err) => {
      if (err && (err.aborted || err.partialText !== undefined) && err.partialText && err.partialText.trim()) {
        return err.partialText; // 中止或超时时保留已生成部分，不丢失内容
      }
      throw err;
    });

    const tags = vn.extractTagsFromMarkdown(markdown, note.subject);
    return { markdown, tags, partial: false };
  }

  // ---------- C. 长文 map-reduce：分块 checkpoint（已完成块落盘，重试不重复请求不重复扣费） ----------
  const partials = Array.isArray(resumeCheckpoints) ? [...resumeCheckpoints] : [];
  let skippedCount = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (partials[i] && String(partials[i]).trim()) {
      skippedCount++;
      continue; // 已完成块直接复用，绝不重复调用 API
    }
    if (signal && signal.aborted) {
      const e = new Error('已停止生成（已完成的提炼段落已保存，再次点击可断点续生成）');
      e.aborted = true;
      e.completedCheckpoints = partials;
      throw e;
    }
    if (onProgress) onProgress(`正在分段提炼长文稿（第 ${i + 1}/${chunks.length} 段${skippedCount ? `，已复用 ${skippedCount} 个已完成段落` : ''}）…`, (i / (chunks.length + 1)));
    const prompt = vn.buildAIPrompt({
      title: note.title, subject: note.subject, chapter: note.chapter,
      transcriptText: chunks[i], partIndex: i + 1, totalParts: chunks.length, mode: 'map',
    });
    const part = await streamChatCompletion({
      baseUrl, apiKey, model: modelName,
      messages: [systemMsg, { role: 'user', content: prompt }],
      allowEmptyKey, signal, maxTokens: 2500,
    }).catch((err) => {
      // 长文 map 阶段中止/出错时保留部分 checkpoint
      if (err && (err.aborted || err.partialText !== undefined)) {
        err.completedCheckpoints = partials;
        throw err;
      }
      throw err;
    });
    partials[i] = part;
    if (onCheckpoint) onCheckpoint([...partials]); // 立即落库持久化
  }

  if (onProgress) onProgress('正在合并各段要点，生成最终结构化笔记…', 0.92);
  const tplObj = templatePrompt ? { prompt: templatePrompt } : null;
  const reduceInput = partials.join('\n\n---\n\n');
  const reducePrompt = tplObj
    ? tplSvc.renderPromptTemplate(tplObj.prompt, { title: note.title, subject: note.subject, chapter: note.chapter, transcriptText: reduceInput, keywords })
    : vn.buildAIPrompt({ title: note.title, subject: note.subject, chapter: note.chapter, transcriptText: reduceInput, mode: 'reduce' }) +
      '\n\n小节标题请依次使用「## 一、一句话总结」「## 二、本节核心知识点」「## 三、按时间顺序的要点提纲」（每条带原稿中的 [mm:ss] 时间戳）「## 四、例题 / 算法 / 公式 / 代码片段」「## 五、易错点与容易混淆的概念」「## 六、待复习问题或自测题（题目用 1. 编号列表，答案放在「### 参考答案」下）」「## 七、考研科目关联标签」（最后一行写「关联标签：tag1, tag2」）。';

  const markdown = await streamChatCompletion({
    baseUrl, apiKey, model: modelName,
    messages: [systemMsg, { role: 'user', content: reducePrompt }],
    allowEmptyKey, signal, maxTokens: 6000,
    onChunk: (piece, full) => { if (onChunk) onChunk(piece, full, true); },
  }).catch((err) => {
    if (err && err.partialText && err.partialText.trim()) return err.partialText;
    if (err && err.aborted) err.completedCheckpoints = partials;
    throw err;
  });

  const tags = vn.extractTagsFromMarkdown(markdown, note.subject);
  return { markdown, tags, partial: false };
}

module.exports = Object.assign(module.exports, {
  isLocalEndpoint,
  streamChatCompletion,
  compressTranscriptForCloud,
  summarizeStreaming,
});
