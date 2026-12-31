'use strict';
/* 视频笔记工作台：本地语音转写 + 逐字稿管理 + 本地规则/AI 大模型/外部 AI 三种笔记生成方式 */

window.App = window.App || {};
App.pages = App.pages || {};

(function () {
  const ui = () => App.ui;
  const api = () => App.api;

  const STATUS_LABEL = {
    queued: { text: '排队中', cls: 'pill-blue' },
    extracting: { text: '解码音频中', cls: 'pill-blue' },
    transcribing: { text: '语音识别中', cls: 'pill-blue' },
    transcribed: { text: '待总结', cls: 'pill-amber' },
    summarizing: { text: 'AI 总结中', cls: 'pill-accent' },
    done: { text: '已完成', cls: 'pill-green' },
    error: { text: '转写失败', cls: 'pill-red' },
    cancelled: { text: '已取消', cls: 'pill-muted' },
  };

  function statusBadge(st) {
    const m = STATUS_LABEL[st] || STATUS_LABEL.queued;
    return `<span class="pill ${m.cls}">${m.text}</span>`;
  }

  function pad2(n) { return String(Math.max(0, Math.floor(n))).padStart(2, '0'); }
  function fmtTs(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return h > 0 ? `${h}:${pad2(m)}:${pad2(ss)}` : `${pad2(m)}:${pad2(ss)}`;
  }

  function getFilter() {
    return App.state.vnFilter || (App.state.vnFilter = { subject: 'all', statusGroup: 'all', keyword: '' });
  }

  /* ================= Markdown 渲染（先转义 HTML，防 XSS；支持标题/列表/表格/代码/公式框/时间点跳转） ================= */
  function renderMarkdown(mdText) {
    const esc = ui().esc(String(mdText || ''));
    const codeBlocks = [];

    // 提取围栏代码块（已转义）
    let text = esc.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.push(`<pre><code>${code.replace(/\n$/, '')}</code></pre>`) - 1;
      return `\n@@CODEBLK${idx}@@\n`;
    });
    // 块级 LaTeX $$...$$
    text = text.replace(/\$\$([\s\S]*?)\$\$/g, (_m, inner) => `<div class="md-math">${inner.trim()}</div>`);

    function inline(s) {
      let out = s;
      // 行内 LaTeX $...$
      out = out.replace(/\$([^$\n]+)\$/g, '<code class="math-inline">$1</code>');
      out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
      out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
      // [mm:ss] 或 [HH:MM:SS] 变成可点击跳转逐字稿的小标签
      out = out.replace(/\[(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?\]/g, (match, a, b, c) => {
        const sec = c !== undefined ? Number(a) * 3600 + Number(b) * 60 + Number(c) : Number(a) * 60 + Number(b);
        return `<button class="ts-chip" data-seek-sec="${sec}" title="跳到逐字稿 ${match}">▶ ${a}:${b}${c !== undefined ? ':' + c : ''}</button>`;
      });
      return out;
    }

    const lines = text.split(/\n/);
    const html = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) { i++; continue; }

      const mCode = trimmed.match(/^@@CODEBLK(\d+)@@$/);
      if (mCode) { html.push(codeBlocks[Number(mCode[1])]); i++; continue; }

      if (/^<div class="md-math">/.test(trimmed)) { html.push(line); i++; continue; }

      const h = trimmed.match(/^(#{1,4})\s+(.*)$/);
      if (h) {
        const lv = h[1].length;
        html.push(`<h${lv}>${inline(h[2])}</h${lv}>`);
        i++; continue;
      }
      if (/^(-{3,}|\*{3,})$/.test(trimmed)) { html.push('<hr />'); i++; continue; }

      // 表格
      if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()) && lines[i + 1].includes('-')) {
        const parseRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        const headers = parseRow(trimmed);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim().startsWith('|')) {
          bodyRows.push(parseRow(lines[i]));
          i++;
        }
        html.push('<table><thead><tr>' + headers.map((x) => `<th>${inline(x)}</th>`).join('') + '</tr></thead><tbody>' +
          bodyRows.map((r) => '<tr>' + r.map((x) => `<td>${inline(x)}</td>`).join('') + '</tr>').join('') + '</tbody></table>');
        continue;
      }

      if (trimmed.startsWith('&gt;')) {
        const qs = [];
        while (i < lines.length && lines[i].trim().startsWith('&gt;')) {
          qs.push(inline(lines[i].trim().replace(/^&gt;\s?/, '')));
          i++;
        }
        html.push(`<blockquote>${qs.join('<br />')}</blockquote>`);
        continue;
      }

      if (/^[-*]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          items.push(`<li>${inline(lines[i].replace(/^\s*[-*]\s+/, ''))}</li>`);
          i++;
        }
        html.push('<ul>' + items.join('') + '</ul>');
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(`<li>${inline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
          i++;
        }
        html.push('<ol>' + items.join('') + '</ol>');
        continue;
      }

      html.push(`<p>${inline(trimmed)}</p>`);
      i++;
    }
    return html.join('\n');
  }

  function isEditingText() {
    const el = document.activeElement;
    if (!el) return false;
    if (el.id === 'vn-note-editor' || el.id === 'vn-transcript-editor') return true;
    if (App.state.vnEditMode) {
      const ed = document.getElementById('vn-note-editor');
      if (ed && document.contains(ed)) return true;
    }
    return false;
  }

  /* ================= 数据加载与渲染 ================= */
  async function mount(container) {
    await Promise.all([loadList(), loadComponents()]);
    if (!App.state.vnSelectedId || !(App.state.vnList || []).some((n) => n.id === App.state.vnSelectedId)) {
      App.state.vnSelectedId = App.state.vnList && App.state.vnList.length ? App.state.vnList[0].id : null;
    }
    if (App.state.vnSelectedId) {
      App.state.vnDetail = await api().getVideoNote(App.state.vnSelectedId);
    } else {
      App.state.vnDetail = null;
    }
    render(container || document.getElementById('page-content'));
    updateBadge();
    bindOnce();
  }

  async function loadList() {
    App.state.vnList = await api().listVideoNotes(getFilter());
  }

  async function loadComponents() {
    try {
      App.state.vnComponents = await api().videoComponents(false);
    } catch (_) {}
  }

  let badgeThrottle = null;
  function updateBadge() {
    if (badgeThrottle) return;
    badgeThrottle = setTimeout(async () => {
      badgeThrottle = null;
      try {
        const active = await api().listVideoNotes({ statusGroup: 'active' });
        const b = document.getElementById('video-badge');
        if (!b) return;
        b.style.display = active.length > 0 ? 'inline-block' : 'none';
        b.textContent = active.length;
      } catch (_) {}
    }, 250);
  }

  function renderListCol() {
    const list = App.state.vnList || [];
    const f = getFilter();
    const comps = App.state.vnComponents || {};
    const pyOk = !!comps.pythonReady;

    return `
      <div class="vn-list-col">
        <div class="card" style="margin-bottom:2px;padding:12px 13px">
          <button class="btn btn-primary btn-block mb-8" id="vn-new-btn">＋ 新建视频转写笔记</button>
          <div class="action-row" style="gap:6px">
            <button class="btn btn-outline btn-sm" style="flex:1" id="vn-paste-new-btn" title="粘贴已有字幕/讲稿直接生成笔记">粘贴文字稿</button>
            <button class="btn btn-outline btn-sm" style="flex:1" id="vn-components-btn" title="安装或管理本地语音识别组件与模型">转写组件</button>
            <button class="btn btn-outline btn-sm" id="vn-ai-settings-btn" title="配置 AI 大模型 API Key">AI 设置</button>
          </div>
          <div class="mt-8" style="font-size:.76rem">
            ${pyOk
              ? `<span class="text-green">✓ 本地语音识别组件已就绪</span> <span class="text-muted">（视频不上传）</span>`
              : `<span class="text-amber">⚠ 转写组件未安装</span> <button class="btn btn-ghost btn-sm" id="vn-quick-install" style="padding:0 4px;color:var(--accent)">一键安装</button>`}
          </div>
        </div>

        <div class="card" style="margin-bottom:2px;padding:10px 12px">
          <div class="flex" style="gap:6px;margin-bottom:6px">
            <select id="vn-f-subject" style="padding:5px 7px;font-size:.8rem">
              ${['all', '408', '数学二', '英语二', '期末复习', '其他'].map((s) => `<option value="${s}" ${f.subject === s ? 'selected' : ''}>${s === 'all' ? '全部科目' : s}</option>`).join('')}
            </select>
            <select id="vn-f-status" style="padding:5px 7px;font-size:.8rem">
              ${[['all', '全部状态'], ['active', '转写/总结中'], ['done', '已完成'], ['error', '失败/取消']].map(([v, t]) => `<option value="${v}" ${f.statusGroup === v ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
          </div>
          <input type="text" id="vn-f-kw" placeholder="搜索标题/章节/笔记内容…" value="${ui().esc(f.keyword)}" style="padding:6px 9px;font-size:.8rem" />
        </div>

        ${list.length ? list.map((n) => `
          <div class="vn-card ${n.id === App.state.vnSelectedId ? 'active' : ''}" data-vn-id="${ui().esc(n.id)}">
            <div class="vn-card-title" title="${ui().esc(n.title)}">${ui().esc(n.title)}</div>
            <div class="flex flex-wrap" style="gap:5px">
              <span class="pill pill-muted">${ui().esc(n.subject)}</span>
              ${statusBadge(n.status)}
              ${n.chapter ? `<span class="text-muted" style="font-size:.75rem">${ui().esc(n.chapter)}</span>` : ''}
            </div>
            ${n.isActive ? `
              <div class="progress-track mt-8" style="height:5px"><div class="progress-bar" style="width:${Math.round(n.progress * 100)}%"></div></div>
              <div class="vn-card-meta">${Math.round(n.progress * 100)}% · ${ui().esc(n.stage_text || '')}</div>
            ` : `
              <div class="vn-card-meta">
                <span>${ui().esc((n.created_at || '').slice(5, 16).replace('T', ' '))}</span>
                ${n.duration_seconds ? `<span>时长 ${Math.round(n.duration_seconds / 60)} 分钟</span>` : ''}
                ${n.segments && n.segments.length ? `<span>${n.segments.length} 段</span>` : ''}
              </div>
            `}
          </div>
        `).join('') : '<div class="card text-muted" style="text-align:center;padding:28px 12px;font-size:.85rem">还没有视频笔记<br/><br/>点击上方「＋ 新建视频转写笔记」选择网课视频开始吧</div>'}
      </div>
    `;
  }

  function renderDetailCol() {
    const n = App.state.vnDetail;
    if (!n) {
      return `
        <div class="vn-detail-col">
          <div class="card" style="text-align:center;padding:60px 30px">
            <div style="font-size:2.6rem">🎬</div>
            <h3 class="mt-12">视频笔记工作台</h3>
            <p class="text-muted" style="line-height:1.8;max-width:560px;margin:12px auto">
              把网盘下载的本地网课视频（MP4/MKV 等）拖进学习流程：<br/>
              <strong>1. 本地离线语音识别</strong>把老师讲课转成带时间戳的逐字稿（视频文件绝不离开你的电脑）<br/>
              <strong>2. 生成结构化复习笔记</strong>：可用本地规则离线整理（免费不联网），或填入 API Key 调用 DeepSeek/Kimi 生成精炼笔记，也可复制提示词包给豆包/DeepSeek 网页版<br/>
              <strong>3. 归档复习</strong>：支持 Markdown 导出、一键复制，时间点可跳转核对原话
            </p>
            <div class="action-row" style="justify-content:center;margin-top:18px">
              <button class="btn btn-primary btn-lg" id="vn-empty-new">＋ 新建视频转写笔记</button>
              <button class="btn btn-outline btn-lg" id="vn-empty-paste">粘贴字幕/讲稿建笔记</button>
            </div>
          </div>
        </div>`;
    }

    const tab = App.state.vnTab || 'note';
    const modeLabel = { local: '本地离线整理', ai: 'AI 大模型总结', external: '外部 AI 整理' }[n.summary_mode] || '未总结';

    return `
      <div class="vn-detail-col">
        <div class="card vn-detail-card">
          <div class="card-header" style="margin-bottom:8px">
            <div style="min-width:0">
              <h3 class="card-title" style="font-size:1.15rem;word-break:break-word">${ui().esc(n.title)}</h3>
              <div class="flex flex-wrap mt-8" style="gap:6px;font-size:.8rem;color:var(--muted)">
                <span class="pill pill-muted">${ui().esc(n.subject)}</span>
                ${statusBadge(n.status)}
                ${n.chapter ? `<span>章节：${ui().esc(n.chapter)}</span>` : ''}
                ${n.note_markdown ? `<span>· 整理方式：${modeLabel}</span>` : ''}
              </div>
            </div>
          </div>

          ${renderStatusBar(n)}

          <div class="tabs mb-12">
            <button class="tab-btn ${tab === 'note' ? 'active' : ''}" data-vn-tab="note">📝 总结笔记</button>
            <button class="tab-btn ${tab === 'transcript' ? 'active' : ''}" data-vn-tab="transcript">📜 逐字稿（${(n.segments || []).length} 段）</button>
            <button class="tab-btn ${tab === 'info' ? 'active' : ''}" data-vn-tab="info">⚙️ 笔记信息与操作</button>
          </div>

          <div id="vn-tab-body" style="flex:1;min-height:0;overflow-y:auto;padding-right:8px">
            ${tab === 'note' ? renderNoteTab(n) : (tab === 'transcript' ? renderTranscriptTab(n) : renderInfoTab(n))}
          </div>
        </div>
      </div>
    `;
  }

  function renderStatusBar(n) {
    if (n.isActive) {
      return `
        <div class="alert alert-info mb-12" style="padding:10px 13px">
          <div class="flex space-between flex-wrap" style="gap:8px">
            <span id="vn-stage-text">⏳ ${ui().esc(n.stage_text || '正在处理…')}</span>
            <span class="flex">
              <strong id="vn-pct-text">${Math.round(n.progress * 100)}%</strong>
              <button class="btn btn-sm btn-danger-outline" data-vn-act="cancel" style="margin-left:8px">取消任务</button>
            </span>
          </div>
          <div class="progress-track mt-8"><div class="progress-bar" id="vn-progress-bar" style="width:${Math.max(2, Math.round(n.progress * 100))}%"></div></div>
          <div class="text-muted mt-8" style="font-size:.76rem">转写在后台主进程运行，你可以切换到其它页面继续学习，完成后会弹通知提醒你。</div>
        </div>`;
    }
    if (n.status === 'error') {
      return `
        <div class="alert alert-danger mb-12" style="padding:10px 13px">
          <strong>任务失败：</strong>${ui().esc(n.error || n.stage_text || '未知错误')}
          <div class="action-row mt-8">
            <button class="btn btn-sm btn-outline" data-vn-act="open-components">检查转写组件</button>
            ${n.video_path ? `<button class="btn btn-sm btn-primary" data-vn-act="retranscribe">重新转写视频</button>` : ''}
          </div>
        </div>`;
    }
    return '';
  }

  function renderNoteTab(n) {
    const hasKey = !!(App.state.settings && App.state.settings.ai_api_key);
    const hasNote = !!(n.note_markdown && n.note_markdown.trim());
    const editMode = !!App.state.vnEditMode;
    const hasTranscript = (n.segments || []).length > 0;

    return `
      <div class="md-toolbar">
        <button class="btn btn-primary btn-sm" data-vn-act="ai-summary" ${n.status === 'summarizing' ? 'disabled' : ''}>✨ AI 总结${!hasKey ? '（未填 Key）' : ''}</button>
        <button class="btn btn-outline btn-sm" data-vn-act="local-summary" ${!hasTranscript ? 'disabled' : ''} title="不联网，本地提取关键词与关键句">🧩 本地整理</button>
        <button class="btn btn-outline btn-sm" data-vn-act="copy-prompt" ${!hasTranscript ? 'disabled' : ''} title="复制给豆包/DeepSeek 网页版的提示词+逐字稿">复制外部 AI 提示词包</button>
        <button class="btn btn-outline btn-sm" data-vn-act="paste-note">粘贴外部 AI 结果</button>
        <span style="flex:1"></span>
        <div class="tabs">
          <button class="tab-btn ${!editMode ? 'active' : ''}" data-vn-act="view-preview">预览</button>
          <button class="tab-btn ${editMode ? 'active' : ''}" data-vn-act="view-edit">编辑</button>
        </div>
        <button class="btn btn-ghost btn-sm" data-vn-act="copy-md" ${!hasNote ? 'disabled' : ''}>复制</button>
        <button class="btn btn-ghost btn-sm" data-vn-act="export-md" ${!hasNote ? 'disabled' : ''}>导出 .md</button>
      </div>
      ${App.state.vnStatusHint ? `<div class="alert alert-info mb-12" style="font-size:.82rem">${ui().esc(App.state.vnStatusHint)}</div>` : ''}
      ${editMode
        ? `<textarea id="vn-note-editor" style="min-height:calc(100vh - 360px);font-family:inherit;line-height:1.65">${ui().esc(n.note_markdown || '')}</textarea>
           <div class="action-row mt-8"><button class="btn btn-primary btn-sm" data-vn-act="save-md">保存笔记修改</button><button class="btn btn-sm btn-ghost" data-vn-act="cancel-edit">取消</button></div>`
        : (hasNote
          ? `<div class="md-preview" id="vn-md-preview">${renderMarkdown(n.note_markdown)}</div>`
          : `<div style="padding:36px 20px;text-align:center;color:var(--muted)">
               <div style="font-size:2rem">📝</div>
               <p class="mt-8">还没有生成总结笔记${hasTranscript ? '（逐字稿已就绪）' : ''}。</p>
               ${hasTranscript ? `
                 <p style="font-size:.85rem;line-height:1.7">
                   方式一：点上方「✨ AI 总结」${hasKey ? '（已配置 Key，一键生成高质量笔记）' : '（需先在「AI 设置」填 Key）'}<br/>
                   方式二：点「🧩 本地整理」立即离线提取要点（无需 Key、不联网）<br/>
                   方式三：点「复制外部 AI 提示词包」去 DeepSeek / 豆包网页生成，再「粘贴外部 AI 结果」归档
                 </p>` : '<p style="font-size:.85rem">请等待转写完成，或切到「逐字稿」标签手动粘贴讲稿。</p>'}
             </div>`)
      }
    `;
  }

  function renderTranscriptTab(n) {
    const segs = n.segments || [];
    const editing = !!App.state.vnTranscriptEditing;
    const kw = String(App.state.vnSegKw || '').trim().toLowerCase();
    const shown = kw ? segs.filter((s) => s.text.toLowerCase().includes(kw) || fmtTs(s.start).includes(kw)) : segs;
    const tsText = segs.map((s) => `[${fmtTs(s.start)}] ${s.text}`).join('\n');

    return `
      <div class="md-toolbar">
        <input type="text" id="vn-seg-kw" placeholder="在逐字稿内搜索…" value="${ui().esc(App.state.vnSegKw || '')}" style="width:230px;padding:5px 10px" />
        <button class="btn btn-sm ${editing ? 'btn-primary' : 'btn-outline'}" data-vn-act="toggle-transcript-edit">${editing ? '完成编辑' : '编辑/修正文字稿'}</button>
        <button class="btn btn-sm btn-outline" data-vn-act="paste-transcript">粘贴字幕/讲稿替换</button>
        <span class="text-muted" style="font-size:.8rem;margin-left:auto">共 ${segs.length} 段${kw ? `（匹配 ${shown.length} 段）` : ''} · 点击笔记里的时间点标签可跳回这里</span>
      </div>
      ${editing
        ? `<textarea id="vn-transcript-editor" style="min-height:420px;font-family:Consolas,'Microsoft YaHei',monospace;font-size:.85rem">${ui().esc(tsText)}</textarea>
           <div class="flex mt-8"><button class="btn btn-primary btn-sm" data-vn-act="save-transcript">保存逐字稿修改</button><span class="text-muted" style="font-size:.78rem">格式：[mm:ss] 内容，每行一条</span></div>`
        : (segs.length
          ? `<div class="seg-list" id="seg-list">
               ${shown.map((s) => `
                 <div class="seg-row" data-seg-start="${s.start}">
                   <span class="seg-ts" data-copy-ts="${fmtTs(s.start)}" title="点击复制时间点">${fmtTs(s.start)}</span>
                   <span>${ui().esc(s.text)}</span>
                 </div>`).join('')}
             </div>`
          : '<p class="text-muted" style="padding:30px;text-align:center">暂无逐字稿。可先转写视频，或点上方「粘贴字幕/讲稿替换」手动导入。</p>')
      }
    `;
  }

  function renderInfoTab(n) {
    const mode = n.auto_summary || 'local';
    return `
      <div class="form-row">
        <div class="field"><label>笔记标题</label><input type="text" id="vi-title" value="${ui().esc(n.title)}" /></div>
        <div class="field"><label>科目</label><input type="text" id="vi-subject" list="subject-list-global" value="${ui().esc(n.subject)}" /></div>
      </div>
      <div class="form-row">
        <div class="field"><label>章节 / 知识点标签</label><input type="text" id="vi-chapter" value="${ui().esc(n.chapter || '')}" placeholder="例如：数据结构-二叉树遍历 / 高数-泰勒公式" /></div>
        <div class="field">
          <label>重新转写时自动执行</label>
          <select id="vi-auto-summary">
            <option value="local" ${mode === 'local' ? 'selected' : ''}>本地规则整理（离线不联网）</option>
            <option value="ai" ${mode === 'ai' ? 'selected' : ''}>AI 大模型自动总结（需已填 Key）</option>
            <option value="none" ${mode === 'none' ? 'selected' : ''}>只转文字稿，不自动总结</option>
          </select>
        </div>
      </div>
      <div class="field"><label>关联时间表区块（选填）</label>
        <input type="text" id="vi-block-id" value="${ui().esc(n.block_id || '')}" placeholder="模板区块 ID（可留空，例如 wd_cs408）" style="font-size:.8rem" />
      </div>

      <div class="card" style="background:var(--surface-2);box-shadow:none;padding:12px 14px">
        <div style="font-size:.84rem;line-height:1.75;color:var(--text-2)">
          <div><strong>视频文件：</strong><span class="mono">${ui().esc(n.video_path || '（手动录入文字稿，无视频文件）')}</span></div>
          <div><strong>转写范围：</strong>从 ${fmtTs(n.start_offset || 0)} 开始 · ${n.duration_limit ? '截取 ' + Math.round(n.duration_limit / 60) + ' 分钟' : '一直到结束'} · 媒体总长 ${n.duration_seconds ? Math.round(n.duration_seconds / 60) + ' 分 ' + Math.round(n.duration_seconds % 60) + ' 秒' : '未知'}</div>
          <div><strong>识别模型：</strong>${ui().esc(n.model_size || 'base')}</div>
        </div>
      </div>

      <div class="action-row mt-16">
        <button class="btn btn-primary" data-vn-act="save-info">保存笔记信息</button>
        ${n.video_path ? `<button class="btn btn-outline" data-vn-act="retranscribe">重新转写此视频</button>` : ''}
        ${n.video_path ? `<button class="btn btn-ghost" data-vn-act="reveal-file">打开视频所在文件夹</button>` : ''}
        <button class="btn btn-danger-outline" style="margin-left:auto" data-vn-act="delete-note">删除此笔记</button>
      </div>
    `;
  }

  function render(container) {
    container.innerHTML = `
      <div class="vn-layout" id="vn-workbench">
        ${renderListCol()}
        ${renderDetailCol()}
      </div>
    `;
  }

  /* ================= 事件处理（主进程推送） ================= */
  async function handleEvent(type, payload) {
    updateBadge();

    if (type === 'install-progress' && payload && payload.line !== '__START__') {
      document.querySelectorAll('.install-log-console').forEach((box) => {
        if (payload.level === 'done' || payload.level === 'error') {
          const div = document.createElement('div');
          div.style.color = payload.level === 'done' ? '#34d399' : '#f87171';
          div.textContent = payload.level === 'done' ? '====== 安装完成 ======' : ('====== 错误：' + payload.line + ' ======');
          box.appendChild(div);
        } else {
          const div = document.createElement('div');
          if (payload.level === 'error') div.style.color = '#f87171';
          if (payload.level === 'warn') div.style.color = '#fbbf24';
          div.textContent = payload.line;
          box.appendChild(div);
        }
        box.scrollTop = box.scrollHeight;
      });
      if (payload.level === 'done' || payload.level === 'error') {
        await loadComponents();
        if (App.state._onInstallFinished) {
          const cb = App.state._onInstallFinished;
          App.state._onInstallFinished = null;
          cb(payload.level === 'done');
        }
      }
      return;
    }

    if (App.state.page !== 'videos') return;

    if (type === 'notes-changed') {
      await loadList();
      const n = App.state.vnSelectedId ? await api().getVideoNote(App.state.vnSelectedId) : null;
      const oldDetail = App.state.vnDetail;
      App.state.vnDetail = n;
      // 用户正在编辑文本时不整页重绘，仅更新顶部进度条与列表选中态
      if (isEditingText() && document.getElementById('vn-workbench')) {
        const bar = document.getElementById('vn-progress-bar');
        const pct = document.getElementById('vn-pct-text');
        if (bar && n) bar.style.width = Math.round(n.progress * 100) + '%';
        if (pct && n) pct.textContent = Math.round(n.progress * 100) + '%';
        return;
      }
      render(document.getElementById('page-content'));
      void oldDetail;
      return;
    }

    if (type === 'note-progress' && payload && payload.note) {
      const note = payload.note;
      if (App.state.vnDetail && App.state.vnDetail.id === note.id) {
        const wasActive = App.state.vnDetail.isActive;
        App.state.vnDetail = note;
        if (!wasActive && note.isActive) {
          render(document.getElementById('page-content'));
          return;
        }
        if (!note.isActive) return; // notes-changed 会处理最终重绘
        const bar = document.getElementById('vn-progress-bar');
        const pct = document.getElementById('vn-pct-text');
        const st = document.getElementById('vn-stage-text');
        if (bar) bar.style.width = Math.max(2, Math.round(note.progress * 100)) + '%';
        if (pct) pct.textContent = Math.round(note.progress * 100) + '%';
        if (st) st.textContent = '⏳ ' + (note.stage_text || '正在处理…');
      }
      // 左侧列表卡片进度条轻量更新
      const card = document.querySelector(`[data-vn-id="${note.id}"]`);
      if (card && App.state.page === 'videos') {
        loadList().then(() => {
          if (App.state.page !== 'videos') return;
          const col = document.querySelector('.vn-list-col');
          if (col) col.outerHTML = renderListCol();
        }).catch(() => {});
      }
    }

    if (type === 'note-segment' && payload && payload.noteId === App.state.vnSelectedId && App.state.vnDetail) {
      const seg = payload.segment;
      App.state.vnDetail.segments = [...(App.state.vnDetail.segments || []), seg];
      if (App.state.page === 'videos' && (App.state.vnTab || 'note') === 'transcript' && !App.state.vnTranscriptEditing) {
        const list = document.getElementById('seg-list');
        if (list) {
          const kw = String(App.state.vnSegKw || '').trim().toLowerCase();
          if (!kw || seg.text.toLowerCase().includes(kw)) {
            const row = document.createElement('div');
            row.className = 'seg-row';
            row.setAttribute('data-seg-start', seg.start);
            row.innerHTML = `<span class="seg-ts">${fmtTs(seg.start)}</span><span>${ui().esc(seg.text)}</span>`;
            list.appendChild(row);
            list.scrollTop = list.scrollHeight;
          }
        }
      }
    }
  }

  /* ================= 弹窗 ================= */

  function openAIModal() {
    const s = App.state.settings || {};
    api().aiPresets().then((presets) => {
      ui().openModal({
        title: 'AI 大模型设置（可选功能）',
        wide: true,
        body: `
          <div class="alert alert-info" style="font-size:.85rem">
            🔒 <strong>隐私与扣费说明：</strong>API Key 只保存在你本机的数据库里（导出 JSON 备份时会自动抹除 Key，不会泄露）。只有当你点击「AI 总结」时，程序才会把<strong>当前这一条视频的逐字稿文字</strong>发送给服务商接口（按 token 计费，DeepSeek 总结一节课通常几分钱）；不会上传其它学习记录、错题或文件。
          </div>
          <div class="field">
            <label>服务商预设</label>
            <select id="ai-preset">
              ${presets.map((p) => `<option value="${p.id}" ${s.ai_base_url === p.baseUrl && p.baseUrl ? 'selected' : ''}>${p.name}${p.hint ? ' — ' + p.hint : ''}</option>`).join('')}
            </select>
          </div>
          <div class="form-row">
            <div class="field"><label>API Base URL</label><input type="text" id="ai-base" value="${ui().esc(s.ai_base_url || '')}" placeholder="https://api.deepseek.com/v1" /></div>
            <div class="field"><label>模型名称 Model</label><input type="text" id="ai-model" value="${ui().esc(s.ai_model || '')}" placeholder="deepseek-chat" /></div>
          </div>
          <div class="field">
            <label>API Key</label>
            <div class="flex">
              <input type="password" id="ai-key" value="${ui().esc(s.ai_api_key || '')}" placeholder="sk-xxxxxxxxxxxxxxxx（只保存在本机）" style="flex:1" />
              <button class="btn btn-outline" id="ai-toggle-key">显示</button>
            </div>
          </div>
          <div id="ai-test-result" class="mt-8" style="font-size:.88rem"></div>
        `,
        footer: `
          <button class="btn btn-outline" id="ai-test-btn" style="margin-right:auto">🔌 测试连接</button>
          <button class="btn" data-close="1">取消</button>
          <button class="btn btn-primary" id="ai-save-btn">保存设置</button>
        `,
        onMount(root) {
          const presetSel = root.querySelector('#ai-preset');
          presetSel.addEventListener('change', () => {
            const p = presets.find((x) => x.id === presetSel.value);
            if (p && p.baseUrl) {
              root.querySelector('#ai-base').value = p.baseUrl;
              root.querySelector('#ai-model').value = p.model;
            }
          });
          root.querySelector('#ai-toggle-key').addEventListener('click', () => {
            const inp = root.querySelector('#ai-key');
            const isPw = inp.type === 'password';
            inp.type = isPw ? 'text' : 'password';
            root.querySelector('#ai-toggle-key').textContent = isPw ? '隐藏' : '显示';
          });
          const readForm = () => ({
            ai_base_url: root.querySelector('#ai-base').value.trim(),
            ai_model: root.querySelector('#ai-model').value.trim(),
            ai_api_key: root.querySelector('#ai-key').value.trim(),
          });
          root.querySelector('#ai-test-btn').addEventListener('click', async () => {
            const resEl = root.querySelector('#ai-test-result');
            resEl.innerHTML = '<span class="text-muted">正在测试连接…</span>';
            try {
              const r = await api().testAISettings(readForm());
              resEl.innerHTML = `<span class="text-green">✓ 连接成功（耗时 ${(r.latencyMs / 1000).toFixed(1)} 秒），模型回复：${ui().esc(r.reply)}</span>`;
            } catch (e) {
              resEl.innerHTML = `<span class="text-red">✗ 测试失败：${ui().esc(e.message)}</span>`;
            }
          });
          root.querySelector('#ai-save-btn').addEventListener('click', async () => {
            try {
              App.state.settings = await api().updateSettings(readForm());
              ui().closeModal();
              if (App.state.page === 'videos') render(document.getElementById('page-content'));
              ui().toast('AI 设置已保存', '', 'green');
            } catch (e) { ui().handleErr(e); }
          });
        },
      });
    });
  }

  function openComponentsModal() {
    const renderBody = () => {
      const c = App.state.vnComponents || {};
      const models = c.models || [];
      return `
        <div class="alert ${c.pythonReady ? 'alert-success' : 'alert-warn'}" style="font-size:.86rem">
          ${c.pythonReady
            ? `✓ 本地语音识别环境已就绪（${ui().esc(c.pythonLabel || '')}：<span class="mono">${ui().esc(c.pythonPath || '')}</span>）。模型是否下载见下方列表，未下载的模型也可以开始转写（首次自动下载）。`
            : '尚未安装语音识别运行环境。点击下方「一键安装组件与模型」即可自动完成全部配置（基于 Python 虚拟环境隔离安装，不影响你电脑原有 Python）。'}
        </div>
        <div class="flex mb-8 flex-wrap" style="gap:8px">
          <label class="flex" style="font-size:.86rem">安装时同时下载模型：
            <select id="cm-model-size" style="width:auto;padding:5px 10px">
              ${models.map((m) => `<option value="${m.size}" ${m.size === 'base' ? 'selected' : ''}>${m.label}</option>`).join('')}
            </select>
          </label>
          <button class="btn btn-primary" id="cm-install-btn" ${c.installRunning ? 'disabled' : ''}>${c.installRunning ? '正在安装中…' : '一键安装组件与模型'}</button>
          <button class="btn btn-danger-outline btn-sm" id="cm-cancel-install" ${c.installRunning ? '' : 'disabled'}>取消安装</button>
        </div>
        <details class="mb-12">
          <summary class="text-muted" style="font-size:.8rem;cursor:pointer">高级选项：手动指定已有 Python 路径（已装过 faster-whisper 的环境）</summary>
          <div class="flex mt-8">
            <input type="text" id="cm-py-path" placeholder="例如 C:\\Users\\xxx\\AppData\\Local\\Programs\\Python\\Python311\\python.exe" value="${ui().esc((App.state.settings && App.state.settings.asr_python_path) || '')}" />
            <button class="btn btn-outline btn-sm" id="cm-save-py" style="white-space:nowrap">保存路径</button>
          </div>
        </details>

        <h4 style="margin:12px 0 8px">本地语音模型（存于本机，转写完全离线）</h4>
        ${models.map((m) => `
          <div class="model-card">
            <div>
              <strong>${m.label}</strong> · 权重约 ${m.actualMB} MB
              <div class="text-muted" style="font-size:.78rem;margin-top:3px">${m.hint}</div>
            </div>
            ${m.downloaded
              ? '<span class="pill pill-green">✓ 已下载到本地</span>'
              : `<button class="btn btn-sm btn-outline" data-dl-model="${m.size}" ${c.installRunning ? 'disabled' : ''}>下载此模型</button>`}
          </div>
        `).join('')}

        <div class="mt-12 mb-8 flex space-between">
          <span class="text-muted" style="font-size:.8rem">安装实时日志（模型存放于数据目录 tools\\models）</span>
          <div class="flex"><button class="btn btn-sm btn-ghost" id="cm-open-dir">打开组件目录</button><button class="btn btn-sm btn-ghost" id="cm-refresh">刷新状态</button></div>
        </div>
        <div class="log-console install-log-console">${(c.installLogs || []).map((l) => ui().esc(l)).join('\n') || '（暂无安装日志）'}</div>
      `;
    };

    ui().openModal({
      title: '本地语音转写组件与模型管理',
      wide: true,
      body: `<div id="cm-body">${renderBody()}</div>`,
      footer: `<button class="btn" data-close="1">关闭</button>`,
      onMount(root) {
        const bindInner = () => {
          const body = root.querySelector('#cm-body');
          const startInstall = async (ms) => {
            try {
              const pyPath = body.querySelector('#cm-py-path') ? body.querySelector('#cm-py-path').value.trim() : '';
              const c = await api().videoComponents(true);
              App.state.vnComponents = c;
              body.innerHTML = renderBody();
              bindInner();
              const logBox = root.querySelector('.install-log-console');
              if (logBox) logBox.innerHTML = '';
              App.state._onInstallFinished = async (ok) => {
                App.state.vnComponents = await api().videoComponents(true);
                if (App.state.page === 'videos') {
                  await loadList();
                  render(document.getElementById('page-content'));
                }
                ui().toast(ok ? '转写组件安装完成' : '组件安装未完成', ok ? '现在可以新建视频笔记开始转写了。' : '请查看安装日志排查原因，或手动指定 Python 路径。', ok ? 'green' : 'amber', 6000);
                if (document.contains(body)) {
                  const b2 = document.getElementById('cm-body');
                  if (b2) { b2.innerHTML = renderBody(); bindInner(); }
                }
              };
              await api().installVideoComponents({ modelSize: ms, pythonPathOverride: pyPath });
            } catch (e) { ui().handleErr(e); }
          };

          const ib = body.querySelector('#cm-install-btn');
          if (ib) ib.addEventListener('click', () => startInstall(body.querySelector('#cm-model-size').value));
          body.querySelectorAll('[data-dl-model]').forEach((b) => b.addEventListener('click', () => startInstall(b.getAttribute('data-dl-model'))));
          const ci = body.querySelector('#cm-cancel-install');
          if (ci) ci.addEventListener('click', () => api().cancelVideoInstall());
          const od = body.querySelector('#cm-open-dir');
          if (od) od.addEventListener('click', () => api().openVideoToolsDir());
          const rf = body.querySelector('#cm-refresh');
          if (rf) rf.addEventListener('click', async () => {
            App.state.vnComponents = await api().videoComponents(true);
            const b2 = document.getElementById('cm-body');
            if (b2) { b2.innerHTML = renderBody(); bindInner(); }
          });
          const sp = body.querySelector('#cm-save-py');
          if (sp) sp.addEventListener('click', async () => {
            const p = body.querySelector('#cm-py-path').value.trim();
            App.state.settings = await api().updateSettings({ asr_python_path: p });
            App.state.vnComponents = await api().videoComponents(true);
            ui().toast('Python 路径已保存', App.state.vnComponents.pythonReady ? '✓ 检测到该环境已具备 faster-whisper' : '注意：该 Python 环境中尚未安装 faster-whisper，可点一键安装到隔离环境使用', App.state.vnComponents.pythonReady ? 'green' : 'amber', 5000);
          });
        };
        bindInner();
      },
    });
  }

  function openNewModal() {
    const comps = App.state.vnComponents || {};
    const models = comps.models || [];
    const defaultModel = (App.state.settings && App.state.settings.asr_model_size) || 'base';

    const bodyHtml = (mode) => `
      <div class="tabs mb-12">
        <button class="tab-btn ${mode === 'file' ? 'active' : ''}" data-nm-mode="file">🎬 本地视频/音频文件</button>
        <button class="tab-btn ${mode === 'paste' ? 'active' : ''}" data-nm-mode="paste">📝 直接粘贴字幕/讲稿</button>
      </div>
      ${mode === 'file' ? `
        <div class="field">
          <label>选择视频或音频文件（支持 MP4 / MKV / MOV / MP3 / WAV 等）*</label>
          <div class="flex">
            <input type="text" id="nm-path" placeholder="点击右侧按钮选择本地视频文件…" value="${ui().esc(App.state.vnDraft && App.state.vnDraft.videoPath || '')}" readonly />
            <button class="btn btn-outline" id="nm-pick-btn" style="white-space:nowrap">浏览文件…</button>
          </div>
          <div class="field-hint">文件只在本机读取解码，不会上传到任何地方。</div>
        </div>
        <div class="form-row">
          <div class="field"><label>笔记标题</label><input type="text" id="nm-title" value="${ui().esc(App.state.vnDraft && App.state.vnDraft.title || '')}" placeholder="默认使用视频文件名" /></div>
          <div class="field">
            <label>科目</label>
            <input type="text" id="nm-subject" list="subject-list-global" value="${ui().esc((App.state.vnDraft && App.state.vnDraft.subject) || '408')}" />
          </div>
        </div>
        <div class="form-row">
          <div class="field"><label>章节 / 知识点标签</label><input type="text" id="nm-chapter" value="${ui().esc(App.state.vnDraft && App.state.vnDraft.chapter || '')}" placeholder="例如：第3章 二叉树 / 泰勒公式求极限" /></div>
          <div class="field">
            <label>识别模型</label>
            <select id="nm-model">
              ${models.map((m) => `<option value="${m.size}" ${m.size === defaultModel ? 'selected' : ''}>${m.label} ${m.downloaded ? '（已下载）' : '（未下载，自动下载）'}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row-3">
          <div class="field"><label>从视频何处开始</label><input type="text" id="nm-start" value="${ui().esc((App.state.vnDraft && App.state.vnDraft.startTime) || '00:00')}" placeholder="如 05:30 或秒数" /></div>
          <div class="field"><label>转写时长（分钟）</label><input type="number" id="nm-dur" min="0" step="5" value="${ui().esc((App.state.vnDraft && App.state.vnDraft.durationMinutes) || '')}" placeholder="留空=到结尾" /></div>
          <div class="field">
            <label>转写后自动执行</label>
            <select id="nm-auto-summary">
              <option value="local">本地离线整理成笔记</option>
              <option value="ai">AI 大模型自动总结</option>
              <option value="none">只转文字稿</option>
            </select>
          </div>
        </div>
        ${!comps.pythonReady ? `
          <div class="alert alert-warn" style="font-size:.85rem">
            ⚠ 检测到你还没安装本地语音识别组件。<br/>
            点击下方「<strong>安装组件并立即转写</strong>」会自动在本软件数据目录里创建独立环境完成安装（只需一次，装好后下方会实时显示安装进度），完成后自动开始转写你选的视频！
            <div class="field-hint mt-8">需要本机已装 Python 3.10+（未装 Python 时会提示；也可点上方「📝 直接粘贴字幕/讲稿」或「取消」后先安装组件）。</div>
          </div>` : ''}
        <div id="nm-install-area" style="display:none">
          <div class="flex space-between mb-8"><strong id="nm-install-stage" style="font-size:.88rem">正在准备安装组件…</strong></div>
          <div class="log-console install-log-console" id="nm-install-log"></div>
        </div>
      ` : `
        <div class="field">
          <label>粘贴视频字幕 / 讲稿文字（支持 SRT 字幕、[mm:ss] 前缀或纯文本段落）*</label>
          <textarea id="nm-paste-text" style="min-height:200px" placeholder="把视频的字幕或讲义文字粘贴到这里，程序会自动切分并支持整理笔记。&#10;格式示例：&#10;[00:15] 大家好今天我们来看泰勒公式求极限…&#10;[01:20] 注意这个公式在加减项中的使用条件…"></textarea>
        </div>
        <div class="form-row">
          <div class="field"><label>笔记标题 *</label><input type="text" id="nm-ptitle" placeholder="例如：泰勒公式求极限-第2讲" /></div>
          <div class="field"><label>科目</label><input type="text" id="nm-psubject" list="subject-list-global" value="数学二" /></div>
        </div>
        <div class="field"><label>章节标签</label><input type="text" id="nm-pchapter" placeholder="例如：高等数学·极限" /></div>
      `}
    `;

    let currentMode = 'file';
    let draft = App.state.vnDraft || {};

    ui().openModal({
      title: '新建视频笔记',
      wide: true,
      body: `<div id="nm-body">${bodyHtml(currentMode)}</div>`,
      footer: `
        <button class="btn" data-close="1" id="nm-cancel">取消</button>
        <button class="btn btn-primary btn-lg" id="nm-submit">开始转写并生成笔记</button>
      `,
      onMount(root) {
        const bodyEl = root.querySelector('#nm-body');
        const submitBtn = root.querySelector('#nm-submit');

        function saveDraftFromDom() {
          if (currentMode !== 'file') return;
          draft = {
            videoPath: bodyEl.querySelector('#nm-path')?.value || '',
            title: bodyEl.querySelector('#nm-title')?.value || '',
            subject: bodyEl.querySelector('#nm-subject')?.value || '408',
            chapter: bodyEl.querySelector('#nm-chapter')?.value || '',
            modelSize: bodyEl.querySelector('#nm-model')?.value || defaultModel,
            startTime: bodyEl.querySelector('#nm-start')?.value || '00:00',
            durationMinutes: bodyEl.querySelector('#nm-dur')?.value || '',
            autoSummary: bodyEl.querySelector('#nm-auto-summary')?.value || 'local',
          };
          App.state.vnDraft = draft;
        }

        function bindBodyEvents() {
          bodyEl.querySelectorAll('[data-nm-mode]').forEach((b) => b.addEventListener('click', () => {
            saveDraftFromDom();
            currentMode = b.getAttribute('data-nm-mode');
            bodyEl.innerHTML = bodyHtml(currentMode);
            bindBodyEvents();
            submitBtn.textContent = currentMode === 'file' ? '开始转写并生成笔记' : '保存并生成笔记';
            syncSubmitLabel();
          }));
          const pick = bodyEl.querySelector('#nm-pick-btn');
          if (pick) pick.addEventListener('click', async () => {
            const r = await api().pickVideoFile();
            if (r.canceled) return;
            bodyEl.querySelector('#nm-path').value = r.path;
            const tEl = bodyEl.querySelector('#nm-title');
            if (!tEl.value.trim()) tEl.value = r.name;
          });
          const asSel = bodyEl.querySelector('#nm-auto-summary');
          if (asSel) asSel.addEventListener('change', () => { draft.autoSummary = asSel.value; syncSubmitLabel(); });
          syncSubmitLabel();
        }

        function syncSubmitLabel() {
          if (currentMode === 'paste') { submitBtn.textContent = '保存并生成笔记'; return; }
          if (App.state.vnComponents && !App.state.vnComponents.pythonReady) submitBtn.textContent = '安装组件并立即转写';
          else submitBtn.textContent = '开始转写并生成笔记';
        }

        bindBodyEvents();

        submitBtn.addEventListener('click', async () => {
          submitBtn.disabled = true;
          try {
            if (currentMode === 'paste') {
              const text = bodyEl.querySelector('#nm-paste-text').value.trim();
              if (!text) { ui().toast('请先粘贴文字内容', '', 'amber'); submitBtn.disabled = false; return; }
              const title = bodyEl.querySelector('#nm-ptitle').value.trim() || '字幕整理笔记';
              // 先创建笔记并保存解析后的文字稿（pastedSegments 在后端解析）
              const segs = parsePastedOnClient(text);
              if (!segs.length) { ui().toast('没有解析到有效文字', '', 'amber'); submitBtn.disabled = false; return; }
              const created = await api().createVideoNote({
                videoPath: '', title,
                subject: bodyEl.querySelector('#nm-psubject').value.trim(),
                chapter: bodyEl.querySelector('#nm-pchapter').value.trim(),
                startNow: false, autoSummary: 'none',
              });
              await api().pasteVideoTranscript(created.id, text);
              ui().closeModal();
              App.state.vnSelectedId = created.id;
              App.state.vnTab = 'note';
              await mount(document.getElementById('page-content'));
              ui().toast('文字稿已保存', '现在可以选择「本地整理」或「AI 总结」生成笔记。', 'green');
              return;
            }

            saveDraftFromDom();
            if (!draft.videoPath) { ui().toast('请先选择视频文件', '', 'amber'); submitBtn.disabled = false; return; }

            // 如果还没安装转写组件：先在弹窗内完成安装再自动创建任务
            const c0 = await api().videoComponents(true);
            App.state.vnComponents = c0;
            if (!c0.pythonReady) {
              const area = bodyEl.querySelector('#nm-install-area');
              area.style.display = 'block';
              const logBox = bodyEl.querySelector('#nm-install-log');
              logBox.innerHTML = '';
              submitBtn.textContent = '正在安装转写组件…';
              area.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

              await new Promise((resolve, reject) => {
                App.state._onInstallFinished = async (ok) => {
                  if (ok) resolve(true);
                  else reject(new Error('语音识别组件自动安装未完成。请查看上方安装日志（如提示缺少 Python 3.10+，请先安装 Python 3.11 后重试；或点「粘贴字幕/讲稿」模式手动导入）'));
                };
                api().installVideoComponents({ modelSize: draft.modelSize || defaultModel }).catch((e) => {
                  App.state._onInstallFinished = null;
                  reject(e);
                });
              });

              App.state.vnComponents = await api().videoComponents(true);
              logBox.innerHTML += '\n✅ 组件安装成功！正在启动视频转写任务…\n';
              await new Promise((r) => setTimeout(r, 600));
            }

            const created = await api().createVideoNote({
              videoPath: draft.videoPath,
              title: draft.title || undefined,
              subject: draft.subject,
              chapter: draft.chapter,
              modelSize: draft.modelSize,
              startTime: draft.startTime,
              durationMinutes: draft.durationMinutes,
              autoSummary: draft.autoSummary,
              startNow: true,
            });
            App.state.vnDraft = {};
            App.state.vnSelectedId = created.id;
            App.state.vnTab = draft.autoSummary === 'none' ? 'transcript' : 'note';
            ui().closeModal();
            await mount(document.getElementById('page-content'));
            ui().toast('已加入转写队列', `正在处理《${created.title}》，你可以切换去其它页面，完成后会通知你。`, 'green', 5000);
          } catch (e) {
            submitBtn.disabled = false;
            App.state.vnComponents = await api().videoComponents(false).catch(() => App.state.vnComponents);
            syncSubmitLabel();
            ui().handleErr(e);
          }
        });
      },
    });
  }

  function parsePastedOnClient(text) {
    // 仅用于快速判断非空；后端 pasteVideoTranscript 会做完整 SRT/时间戳解析
    return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !/^\d+$/.test(s));
  }

  function openPasteNoteModal() {
    ui().openModal({
      title: '粘贴外部 AI 生成的笔记并归档',
      wide: true,
      body: `
        <div class="field">
          <label>把豆包 / DeepSeek / Kimi 返回的 Markdown 笔记粘贴到这里</label>
          <textarea id="en-text" style="min-height:320px" placeholder="粘贴 AI 生成的完整 Markdown 内容…"></textarea>
        </div>
      `,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="en-save">保存到笔记</button>`,
      onMount(root) {
        root.querySelector('#en-save').addEventListener('click', async () => {
          try {
            const md = root.querySelector('#en-text').value;
            const updated = await api().importExternalNote(App.state.vnSelectedId, md);
            App.state.vnDetail = updated;
            App.state.vnTab = 'note';
            App.state.vnEditMode = false;
            ui().closeModal();
            await loadList();
            render(document.getElementById('page-content'));
            ui().toast('笔记已保存归档', '可以在「信息」页导出 .md 文件留存。', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function openPasteTranscriptModal() {
    ui().openModal({
      title: '粘贴字幕/讲稿替换逐字稿',
      wide: true,
      body: `<textarea id="pt-text" style="min-height:320px" placeholder="支持 SRT 字幕、[mm:ss] 时间戳文本或纯文本…"></textarea>`,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="pt-save">替换逐字稿</button>`,
      onMount(root) {
        root.querySelector('#pt-save').addEventListener('click', async () => {
          try {
            const n = await api().pasteVideoTranscript(App.state.vnSelectedId, root.querySelector('#pt-text').value);
            App.state.vnDetail = n;
            ui().closeModal();
            await loadList();
            render(document.getElementById('page-content'));
            ui().toast('逐字稿已更新', '可点击「本地整理」或「AI 总结」重新生成笔记。', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      ui().toast(okMsg, '', 'green');
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); ui().toast(okMsg, '', 'green'); } catch (e) { ui().toast('复制失败，请手动选择复制', '', 'red'); }
      ta.remove();
    }
  }

  /* ================= 动作分发 ================= */
  async function handleAction(act, el) {
    const id = App.state.vnSelectedId;
    const n = App.state.vnDetail;
    try {
      if (act === 'ai-summary') {
        if (!App.state.settings || !App.state.settings.ai_api_key) {
          ui().toast('尚未配置 API Key', '请在弹出的窗口中填入 Key 并保存，也可点「取消」后改用「本地整理」或「外部 AI 提示词包」。', 'amber', 5000);
          openAIModal();
          return;
        }
        App.state.vnEditMode = false;
        await api().summarizeVideoAI(id);
        App.state.vnDetail = await api().getVideoNote(id);
        await loadList();
        render(document.getElementById('page-content'));
        ui().toast('AI 笔记生成完成 ✨', '请核对公式与专业符号，可直接编辑微调后导出。', 'green');
      } else if (act === 'local-summary') {
        App.state.vnDetail = await api().summarizeVideoLocal(id);
        App.state.vnEditMode = false;
        App.state.vnTab = 'note';
        await loadList();
        render(document.getElementById('page-content'));
        ui().toast('已用本地离线规则整理完成', '', 'green');
      } else if (act === 'copy-prompt') {
        const pack = await api().videoPromptPack(id);
        await copyText(pack, '提示词包已复制！');
        ui().toast('下一步怎么用？', '1. 打开 DeepSeek / 豆包 / Kimi 网页 → 粘贴发送（内容长时分段发送）\n2. 复制 AI 生成的笔记回来 → 点「粘贴外部 AI 结果」归档', 'accent', 10000);
      } else if (act === 'paste-note') {
        openPasteNoteModal();
      } else if (act === 'view-preview') {
        App.state.vnEditMode = false;
        render(document.getElementById('page-content'));
      } else if (act === 'view-edit') {
        App.state.vnEditMode = true;
        render(document.getElementById('page-content'));
        setTimeout(() => { const ed = document.getElementById('vn-note-editor'); if (ed) ed.focus(); }, 30);
      } else if (act === 'save-md') {
        const val = document.getElementById('vn-note-editor').value;
        App.state.vnDetail = await api().updateVideoNote(id, { noteMarkdown: val });
        App.state.vnEditMode = false;
        await loadList();
        render(document.getElementById('page-content'));
        ui().toast('笔记已保存', '', 'green');
      } else if (act === 'cancel-edit') {
        App.state.vnEditMode = false;
        render(document.getElementById('page-content'));
      } else if (act === 'copy-md') {
        await copyText(n.note_markdown, '笔记内容已复制到剪贴板');
      } else if (act === 'export-md') {
        const r = await api().exportVideoMarkdown(id);
        if (!r.canceled) ui().toast('已导出 Markdown 文件', r.path, 'green', 5000);
      } else if (act === 'cancel') {
        await api().cancelVideoTask(id);
        ui().toast('已请求取消任务', '正在整理收尾（已识别的逐字稿会保留）…', 'amber');
      } else if (act === 'toggle-transcript-edit') {
        App.state.vnTranscriptEditing = !App.state.vnTranscriptEditing;
        render(document.getElementById('page-content'));
      } else if (act === 'save-transcript') {
        const text = document.getElementById('vn-transcript-editor').value;
        App.state.vnDetail = await api().pasteVideoTranscript(id, text);
        App.state.vnTranscriptEditing = false;
        render(document.getElementById('page-content'));
        ui().toast('逐字稿修改已保存', '', 'green');
      } else if (act === 'paste-transcript') {
        openPasteTranscriptModal();
      } else if (act === 'save-info') {
        const updated = await api().updateVideoNote(id, {
          title: document.getElementById('vi-title').value,
          subject: document.getElementById('vi-subject').value,
          chapter: document.getElementById('vi-chapter').value,
          blockId: document.getElementById('vi-block-id').value.trim() || null,
          autoSummary: document.getElementById('vi-auto-summary').value,
        });
        App.state.vnDetail = updated;
        await loadList();
        render(document.getElementById('page-content'));
        ui().toast('笔记信息已保存', '', 'green');
      } else if (act === 'retranscribe') {
        const ok = await ui().confirmDialog({
          title: '重新转写整个视频？',
          message: '将重新对原始视频文件做语音识别，当前保存的逐字稿会被新的转写结果替换（已生成的笔记正文不会被自动覆盖）。',
          confirmText: '确认重新转写',
        });
        if (!ok) return;
        await api().startVideoTranscribe(id);
        ui().toast('已加入转写队列', '', 'green');
      } else if (act === 'reveal-file') {
        const msg = await api().revealVideoFile(id);
        if (msg) ui().toast(msg, n.video_path, 'amber');
      } else if (act === 'delete-note') {
        const ok = await ui().confirmDialog({
          title: '删除这条视频笔记？',
          message: `确定删除《${n.title}》吗？`,
          detail: '只删除软件里保存的笔记与逐字稿数据，不会删除你电脑上的原始视频文件。',
          confirmText: '确认删除笔记',
          danger: true,
        });
        if (!ok) return;
        await api().deleteVideoNote(id);
        App.state.vnSelectedId = null;
        await mount(document.getElementById('page-content'));
        ui().toast('笔记已删除', '', 'amber');
      } else if (act === 'open-components') {
        openComponentsModal();
      }
    } catch (e) { ui().handleErr(e); }
  }

  /* ================= 事件绑定（委托一次） ================= */
  function bindOnce() {
    if (App.state._vnBound) return;
    App.state._vnBound = true;
    const root = document.getElementById('page-content');
    let searchTimer = null;

    root.addEventListener('click', async (e) => {
      if (App.state.page !== 'videos') return;

      if (e.target.id === 'vn-new-btn' || e.target.id === 'vn-empty-new') return openNewModal();
      if (e.target.id === 'vn-paste-new-btn' || e.target.id === 'vn-empty-paste') {
        // 打开新建弹窗后切到粘贴模式
        openNewModal();
        setTimeout(() => { const b = document.querySelector('[data-nm-mode="paste"]'); if (b) b.click(); }, 30);
        return;
      }
      if (e.target.id === 'vn-components-btn' || e.target.id === 'vn-quick-install') return openComponentsModal();
      if (e.target.id === 'vn-ai-settings-btn') return openAIModal();

      const tabBtn = e.target.closest('[data-vn-tab]');
      if (tabBtn) {
        App.state.vnTab = tabBtn.getAttribute('data-vn-tab');
        App.state.vnEditMode = false;
        render(document.getElementById('page-content'));
        return;
      }

      // 点击笔记中的时间戳 -> 跳到逐字稿对应位置
      const tsChip = e.target.closest('[data-seek-sec]');
      if (tsChip) {
        const sec = Number(tsChip.getAttribute('data-seek-sec'));
        App.state.vnTab = 'transcript';
        App.state.vnTranscriptEditing = false;
        App.state.vnSegKw = '';
        render(document.getElementById('page-content'));
        setTimeout(() => {
          const list = document.getElementById('seg-list');
          if (!list) return;
          const rows = [...list.querySelectorAll('[data-seg-start]')];
          let best = null;
          for (const r of rows) {
            if (Number(r.getAttribute('data-seg-start')) <= sec + 1) best = r;
            else break;
          }
          if (best) {
            best.classList.add('highlight');
            best.scrollIntoView({ behavior: 'smooth', block: 'center' });
            setTimeout(() => best.classList.remove('highlight'), 3000);
          }
        }, 50);
        return;
      }

      const copyTs = e.target.closest('[data-copy-ts]');
      if (copyTs) {
        copyText(copyTs.getAttribute('data-copy-ts'), '时间点已复制：' + copyTs.getAttribute('data-copy-ts'));
        return;
      }

      const card = e.target.closest('[data-vn-id]');
      if (card) {
        App.state.vnSelectedId = card.getAttribute('data-vn-id');
        App.state.vnEditMode = false;
        App.state.vnTranscriptEditing = false;
        App.state.vnStatusHint = '';
        try {
          App.state.vnDetail = await api().getVideoNote(App.state.vnSelectedId);
          render(document.getElementById('page-content'));
        } catch (err) { ui().handleErr(err); }
        return;
      }

      const actEl = e.target.closest('[data-vn-act]');
      if (actEl) {
        await handleAction(actEl.getAttribute('data-vn-act'), actEl);
      }
    });

    root.addEventListener('change', async (e) => {
      if (App.state.page !== 'videos') return;
      if (e.target.id === 'vn-f-subject') { getFilter().subject = e.target.value; await loadList(); render(document.getElementById('page-content')); }
      if (e.target.id === 'vn-f-status') { getFilter().statusGroup = e.target.value; await loadList(); render(document.getElementById('page-content')); }
    });

    root.addEventListener('input', (e) => {
      if (App.state.page !== 'videos') return;
      if (e.target.id === 'vn-f-kw') {
        getFilter().keyword = e.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(async () => {
          await loadList();
          if (App.state.page !== 'videos') return;
          const col = document.querySelector('.vn-list-col');
          if (col) col.outerHTML = renderListCol();
        }, 250);
      }
      if (e.target.id === 'vn-seg-kw') {
        App.state.vnSegKw = e.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          if (App.state.page !== 'videos') return;
          const body = document.getElementById('vn-tab-body');
          if (body && App.state.vnDetail) body.innerHTML = renderTranscriptTab(App.state.vnDetail);
          const inp = document.getElementById('vn-seg-kw');
          if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
        }, 200);
      }
    });
  }

  App.pages.videos = { mount, handleEvent, renderMarkdown };
})();
