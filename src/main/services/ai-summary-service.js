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
