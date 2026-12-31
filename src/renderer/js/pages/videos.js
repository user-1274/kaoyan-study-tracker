'use strict';
/**
 * 视频转录与学习笔记工作台（v3 完整版）
 * - 三入口主页：本地视频（目录递归扫描/文件夹监听/缩略图/多选批量入队）｜在线视频（yt-dlp 公开视频下载/进度/取消重试）｜笔记库（筛选/标签/文件夹/回收站/多格式导出）
 * - 笔记详情左右分栏：左侧内嵌播放器（倍速/全屏/音量/记忆位置/预览转码）+ 关联学习记录与错题本；右侧「笔记 / 全文转录 / 字幕」三视图 + 时间戳双向跳转 + 播放高亮跟随 + 选中插入笔记 + 只看重点
 * - 笔记生成：本地离线 7 节模板整理 / 本地 OpenAI 兼容接口（Ollama 等）流式生成 / 云端 API 流式生成（发送前二次确认 + 摘要压缩模式 + 单章节重生成 + 断点续生成不重复扣费 + 可中止保留部分结果）
 */

window.App = window.App || {};
App.pages = App.pages || {};

(function () {
  const ui = () => App.ui;
  const api = () => App.api;
  const ml = () => App.markdownLive;

  const SUBJECTS = ['408', '数学二', '英语二', '期末复习', '其他'];

  const STATUS_LABEL = {
    pending: { text: '待处理', cls: 'pill-muted' },
    queued: { text: '排队中', cls: 'pill-blue' },
    downloading: { text: '下载中', cls: 'pill-blue' },
    extracting: { text: '提取音频中', cls: 'pill-blue' },
    transcribing: { text: '转录中', cls: 'pill-blue' },
    transcribed: { text: '已转录（待笔记）', cls: 'pill-amber' },
    summarizing: { text: '生成笔记中', cls: 'pill-accent' },
    paused: { text: '已暂停', cls: 'pill-amber' },
    done: { text: '已完成', cls: 'pill-green' },
    error: { text: '失败', cls: 'pill-red' },
    cancelled: { text: '已取消', cls: 'pill-muted' },
  };

  function statusBadge(st, stageOverride) {
    const m = STATUS_LABEL[st] || STATUS_LABEL.queued;
    const label = stageOverride || m.text;
    return `<span class="pill ${m.cls}">${ui().esc(label)}</span>`;
  }

  function pad2(n) { return String(Math.max(0, Math.floor(n))).padStart(2, '0'); }
  function fmtTs(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return h > 0 ? `${h}:${pad2(m)}:${pad2(ss)}` : `${pad2(m)}:${pad2(ss)}`;
  }
  function fmtBytes(b) {
    const n = Number(b) || 0;
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }
  function fmtDateShort(ts) {
    if (!ts) return '—';
    return String(ts).slice(5, 16).replace('T', ' ');
  }

  /* ================= 模块状态 ================= */
  let view = 'home'; // home | detail
  let homeTab = 'local'; // local | online | library
  let notes = [];
  let libData = { items: [], groups: null, total: 0 };
  let libFilter = { keyword: '', groupBy: 'none', statusFilter: 'all', recursive: true, watchEnabled: false };
  let libSelected = new Set();
  let libBatch = { subject: '408', modelSize: '', autoSummary: 'local' };
  let watchedFolders = [];
  let compsInfo = null;

  let onlineState = {
    url: '', quality: 'low_video', subject: '408', autoSummary: 'local', autoClean: false, autoTranscribe: true,
    parsed: null, parsing: false, error: '',
    ytdlp: null, installing: false,
  };

  let filters = { keyword: '', subject: 'all', tag: '', folder: '', dateFrom: '', dateTo: '', trash: false };
  let curNote = null;
  let detailTab = 'note'; // note | transcript | subtitle
  let editMode = false;
  let onlyKeyPoints = false;
  let followScroll = true;
  let transcriptKeyword = '';
  let showAllSegments = false;
  let isStreaming = false;
  let streamTextCache = '';
  let streamStatusText = '';
  let taskStartedAt = 0;
  let templatesCache = [];
  let todaySessions = [];
  let sessionsDate = '';
  let modelsCache = [];
  let videoEl = null;
  let lastActiveSegIdx = -1;
  let lastPosSaveAt = 0;
  let autoSaveTimer = null;
  let pendingInsert = null;
  let refreshHomeTimer = null;
  let previewBusy = false;

  /* ================= Markdown 渲染（防 XSS，支持表格/代码/公式框/时间戳点击跳转播放） ================= */
  function renderMarkdown(mdText) {
    const esc = ui().esc(String(mdText || ''));
    const codeBlocks = [];
    let text = esc.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.push(`<pre><code>${code.replace(/\n$/, '')}</code></pre>`) - 1;
      return `\n@@CODEBLK${idx}@@\n`;
    });
    text = text.replace(/\$\$([\s\S]*?)\$\$/g, (_m, inner) => `<div class="md-math">${inner.trim()}</div>`);

    function inline(s) {
      let out = s;
      out = out.replace(/\$([^$\n]+)\$/g, '<code class="math-inline">$1</code>');
      out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
      out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
      out = out.replace(/\[(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?\]/g, (match, a, b, c) => {
        const sec = c !== undefined ? Number(a) * 3600 + Number(b) * 60 + Number(c) : Number(a) * 60 + Number(b);
        return `<button class="ts-chip" data-seek-sec="${sec}" title="点击播放视频 ${match}">▶ ${a}:${b}${c !== undefined ? ':' + c : ''}</button>`;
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
      if (h) { const lv = h[1].length; html.push(`<h${lv}>${inline(h[2])}</h${lv}>`); i++; continue; }
      if (/^(-{3,}|\*{3,})$/.test(trimmed)) { html.push('<hr />'); i++; continue; }
      if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()) && lines[i + 1].includes('-')) {
        const parseRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        const headers = parseRow(trimmed);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim().startsWith('|')) { bodyRows.push(parseRow(lines[i])); i++; }
        html.push('<table><thead><tr>' + headers.map((x) => `<th>${inline(x)}</th>`).join('') + '</tr></thead><tbody>' +
          bodyRows.map((r) => '<tr>' + r.map((x) => `<td>${inline(x)}</td>`).join('') + '</tr>').join('') + '</tbody></table>');
        continue;
      }
      if (trimmed.startsWith('&gt;')) {
        const qs = [];
        while (i < lines.length && lines[i].trim().startsWith('&gt;')) { qs.push(inline(lines[i].trim().replace(/^&gt;\s?/, ''))); i++; }
        html.push(`<blockquote>${qs.join('<br />')}</blockquote>`);
        continue;
      }
      if (/^[-*]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { items.push(`<li>${inline(lines[i].replace(/^\s*[-*]\s+/, ''))}</li>`); i++; }
        html.push('<ul>' + items.join('') + '</ul>');
        continue;
      }
      if (/^\d+[.)]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) { items.push(`<li>${inline(lines[i].replace(/^\s*\d+[.)]\s+/, ''))}</li>`); i++; }
        html.push('<ol>' + items.join('') + '</ol>');
        continue;
      }
      html.push(`<p>${inline(trimmed)}</p>`);
      i++;
    }
    return html.join('\n');
  }

  function isUserTypingOrModal() {
    const el = document.activeElement;
    if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type === 'text' && ['vn3-md-editor', 'vn3-title-inp', 'vn3-chapter-inp'].includes(el.id)))) return true;
    if (ui().isModalOpen()) return true;
    return false;
  }

  /* ================= 数据加载 ================= */
  async function loadNotesList() {
    try { notes = await api().listVideoNotes(filters.trash ? { trash: true } : {}); } catch (_) { notes = []; }
  }

  async function loadLibraryList() {
    try {
      libData = await api().videoLibraryList(libFilter);
      watchedFolders = libData.folders || [];
    } catch (e) { console.warn(e); }
  }

  async function loadMetaCaches() {
    try { templatesCache = await api().noteTemplatesList(); } catch (_) {}
    try { const m = await api().videoModelsStatus(); modelsCache = m.models || []; } catch (_) {}
    try { compsInfo = await api().videoComponents(false); } catch (_) {}
    try { onlineState.ytdlp = await api().videoOnlineYtdlpStatus(); } catch (_) {}
  }

  let badgeTimer = null;
  function updateBadge() {
    if (badgeTimer) return;
    badgeTimer = setTimeout(async () => {
      badgeTimer = null;
      try {
        const active = await api().listVideoNotes({ statusGroup: 'active' });
        const b = document.getElementById('video-badge');
        if (b) { b.style.display = active.length > 0 ? 'inline-block' : 'none'; b.textContent = active.length; }
      } catch (_) {}
    }, 300);
  }

  /* ================= 挂载入口 ================= */
  async function mount(container) {
    rootCleanupPlayerListeners();
    await Promise.all([loadNotesList(), loadMetaCaches()]);
    bindOnce();
    const preselect = App.state.vnSelectedId;
    if (preselect) {
      try {
        curNote = await api().getVideoNote(preselect);
        if (!curNote) throw new Error('gone');
        view = 'detail';
        detailTab = App.state.vnTab === 'transcript' ? 'transcript' : 'note';
        editMode = !!App.state.vnEditMode && detailTab === 'note';
        await prepareDetailAux();
        renderDetail();
      } catch (_) {
        App.state.vnSelectedId = null;
        view = 'home';
        await renderHome();
      }
    } else {
      view = 'home';
      if (App.state._vnHomeTab) { homeTab = App.state._vnHomeTab; App.state._vnHomeTab = null; }
      await renderHome();
    }
    updateBadge();
  }

  async function prepareDetailAux() {
    if (!curNote) return;
    const s = (App.state.settings || {});
    // 流式状态同步：检查队列中是否正在流式生成该笔记
    try {
      const q = await api().videoQueueInfo();
      if (q.streamingIds && q.streamingIds.includes(curNote.id)) isStreaming = true;
    } catch (_) {}
    if (!sessionsDate || sessionsDate === '') {
      sessionsDate = (curNote.created_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
    }
    try { todaySessions = await api().videoStudySessions(sessionsDate); } catch (_) { todaySessions = []; }
    void s;
  }

  async function goHome(tab) {
    await flushDraftSave();
    savePlaybackPosNow();
    rootCleanupPlayerListeners();
    removeFloatingInsertBtn();
    view = 'home';
    App.state.vnSelectedId = null;
    App.state.vnDetail = null;
    if (tab) homeTab = tab;
    await loadNotesList();
    if (homeTab === 'local') await loadLibraryList();
    await loadMetaCaches();
    renderHome();
  }

  async function openDetail(id, tabHint) {
    await flushDraftSave();
    savePlaybackPosNow();
    rootCleanupPlayerListeners();
    removeFloatingInsertBtn();
    App.state.vnSelectedId = id;
    App.state.vnEditMode = false;
    App.state.vnTab = tabHint || 'note';
    curNote = await api().getVideoNote(id);
    detailTab = tabHint || 'note';
    editMode = false;
    transcriptKeyword = '';
    showAllSegments = false;
    lastActiveSegIdx = -1;
    isStreaming = false;
    streamTextCache = '';
    streamStatusText = '';
    if (!curNote) { ui().toast('笔记不存在或已被删除', '', 'amber'); return goHome(); }
    // 首次以 progress 估算剩余时间：记录任务开始时间
    if (curNote.isActive) taskStartedAt = Date.now();
    view = 'detail';
    await prepareDetailAux();
    renderDetail();
  }

  /* ================= 主页渲染（本地视频 / 在线视频 / 笔记库） ================= */
  async function renderHome() {
    const container = document.getElementById('page-content');
    if (!container) return;
    if (homeTab === 'local' && !libData.items.length) await loadLibraryList();
    const s = App.state.settings || {};
    const pythonReady = !!(compsInfo && compsInfo.pythonReady);

    container.innerHTML = `
      <div class="vn3-home" id="vn3-home-root">
        <div class="vn-toolbar" style="margin-bottom:10px">
          <div class="vn3-tabs">
            <button class="tab-btn ${homeTab === 'local' ? 'active' : ''}" data-vn3-hometab="local">📁 本地视频</button>
            <button class="tab-btn ${homeTab === 'online' ? 'active' : ''}" data-vn3-hometab="online">🔗 在线视频</button>
            <button class="tab-btn ${homeTab === 'library' ? 'active' : ''}" data-vn3-hometab="library">📚 笔记库（${notes.length}）</button>
          </div>
          <div class="action-row" style="gap:7px;flex-wrap:wrap">
            <button class="btn btn-outline btn-sm" data-vn3-act="paste-new-note" title="直接粘贴 SRT/时间戳字幕或讲稿生成笔记">📝 粘贴字幕建笔记</button>
            <button class="btn btn-outline btn-sm" data-vn3-act="open-templates">⚙ 笔记模板</button>
            <button class="btn btn-outline btn-sm" data-vn3-act="open-components">🧩 转写组件与模型</button>
            <button class="btn btn-outline btn-sm" data-vn3-act="open-ai">🤖 模型接口与引擎</button>
          </div>
        </div>
        <div class="vn3-notice-bar">
          ⓵ 版权与合规提示：<strong>请仅转录你拥有版权或已获授权的视频，笔记仅供个人学习使用。</strong>　
          ⓶ 隐私保护：默认全部处理在本机离线完成（视频与音频绝不外发）；只有当你主动点击云端 AI 并<strong>二次确认</strong>后，文字稿（或压缩摘要）才会发送到云端接口。　
          ⓷ 环境状态：${pythonReady ? `<span class="text-green">✓ 语音识别已就绪</span>（默认模型 ${ui().esc(s.asr_model_size || 'base')} · 设备 CPU/CUDA 自动检测）` : '<span class="text-amber">⚠ 语音识别组件未安装</span> <button class="btn btn-ghost btn-sm" data-vn3-act="open-components" style="padding:0 4px;color:var(--accent)">一键安装</button>'}
        </div>
        <div id="vn3-home-tab-body">${homeTab === 'local' ? renderLocalTab() : (homeTab === 'online' ? renderOnlineTab() : renderLibraryTab())}</div>
      </div>
    `;
  }

  function renderFolderChips() {
    if (!watchedFolders.length) return '';
    return `
      <div class="vn3-folders-bar">
        <span class="text-muted" style="font-size:.8rem">已添加目录：</span>
        ${watchedFolders.map((f) => `
          <span class="vn3-folder-chip" title="${ui().esc(f.path)}">
            <span>📂 ${ui().esc(f.path.length > 34 ? '…' + f.path.slice(-32) : f.path)}</span>
            <label class="flex" style="gap:3px;cursor:pointer;font-size:.73rem;margin-left:3px" title="是否递归扫描子文件夹">
              <input type="checkbox" data-vn3-folder-rec="${ui().esc(f.id)}" ${f.recursive ? 'checked' : ''} /> 子目录
            </label>
            <label class="flex" style="gap:3px;cursor:pointer;font-size:.73rem" title="开启后，新放入此文件夹的视频会自动出现在下方列表中，但不会自动开始转录">
              <input type="checkbox" data-vn3-folder-watch="${ui().esc(f.id)}" ${f.watch_enabled ? 'checked' : ''} /> 监听
            </label>
            <button class="btn btn-ghost btn-sm" data-vn3-remove-folder="${ui().esc(f.id)}" style="padding:0 4px;color:var(--red)" title="移除目录记录并停止监听（不删除磁盘上的文件）">×</button>
          </span>`).join('')}
      </div>
    `;
  }

  function renderLocalRow(it) {
    const checked = libSelected.has(it.path) ? 'checked' : '';
    const dateStr = it.mtimeMs ? new Date(it.mtimeMs).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) + ' ' + new Date(it.mtimeMs).toTimeString().slice(0, 5) : '—';
    const thumbHtml = it.thumbPath
      ? `<img class="vn3-thumb" src="file:///${ui().esc(String(it.thumbPath).replace(/\\/g, '/'))}" loading="lazy" alt="" onerror="this.style.display='none'" />`
      : `<div class="vn3-thumb-placeholder">${it.ext === '.mp4' ? '🎞' : '🎬'}</div>`;
    const stateHtml = it.transState === 'missing'
      ? `<div class="text-red" style="font-size:.76rem;font-weight:700">失效</div><div class="text-muted" style="font-size:.69rem;line-height:1.3">${ui().esc(it.stateReason || '文件已移动或删除')}</div>`
      : `<div class="flex" style="gap:4px;flex-wrap:wrap">${statusBadge('', it.stateLabel)}</div>`;

    return `
      <div class="vn3-scan-row ${it.missing ? 'is-missing' : ''}" data-lib-row-path="${ui().esc(it.path)}">
        <input type="checkbox" data-lib-check="${ui().esc(it.path)}" ${checked} ${it.missing ? 'disabled' : ''} style="width:16px;height:16px;accent-color:var(--accent)" />
        ${thumbHtml}
        <div style="min-width:0">
          <div class="vn3-name" title="${ui().esc(it.name)}">${ui().esc(it.name)}</div>
          <div class="vn3-subpath" title="${ui().esc(it.dir)}">${ui().esc(it.dir)}${it.codec ? ' · ' + ui().esc(it.codec) : ''}</div>
        </div>
        <div style="font-size:.8rem" data-lib-dur="${ui().esc(it.path)}">${it.duration != null ? ui().fmtClock(it.duration) : (it.probed ? '—' : '解析中…')}</div>
        <div style="font-size:.8rem">${fmtBytes(it.size)}</div>
        <div style="font-size:.78rem;color:var(--muted)">${dateStr}</div>
        ${stateHtml}
        <div class="flex" style="gap:5px">
          <button class="btn btn-outline btn-sm" data-lib-play="${ui().esc(it.path)}" ${it.missing ? 'disabled' : ''} style="padding:3px 8px;font-size:.75rem" title="新建并播放转写此视频">▶ 转写</button>
          ${it.noteId ? `<button class="btn btn-ghost btn-sm" data-vn3-open-note="${ui().esc(it.noteId)}" style="padding:3px 6px;font-size:.74rem">笔记</button>` : ''}
        </div>
      </div>
    `;
  }

  function renderLocalTableInner() {
    const items = libData.items || [];
    if (!items.length) {
      return `<div style="padding:36px 20px;text-align:center;color:var(--muted);font-size:.88rem">尚未发现视频文件。点击上方「选择文件夹」扫描本地网课目录，或「多选视频文件」直接添加。</div>`;
    }
    if (libData.groups) {
      return Object.entries(libData.groups).map(([g, list]) => `
        <div style="background:var(--surface-2);padding:6px 12px;font-weight:700;font-size:.82rem;border-bottom:1px solid var(--border)">📁 ${ui().esc(g)}（${list.length} 个）</div>
        ${list.map(renderLocalRow).join('')}
      `).join('');
    }
    return items.map(renderLocalRow).join('');
  }

  function renderLocalTab() {
    const s = App.state.settings || {};
    const allChecked = (libData.items || []).length > 0 && (libData.items || []).filter((x) => !x.missing).every((x) => libSelected.has(x.path));
    return `
      ${renderFolderChips()}
      <div class="card" style="padding:13px 15px;margin-bottom:10px">
        <div class="vn3-toolbar-row">
          <button class="btn btn-primary" data-vn3-act="pick-folder-scan">📂 选择文件夹扫描</button>
          <button class="btn btn-outline" data-vn3-act="pick-files-add">🎬 多选视频文件</button>
          <label class="flex" style="font-size:.84rem;cursor:pointer"><input type="checkbox" id="lib-recursive" ${libFilter.recursive ? 'checked' : ''} /> 递归子文件夹</label>
          <label class="flex" style="font-size:.84rem;cursor:pointer" title="扫描后自动监听目录，新放入视频会出现在列表中，但不会自动开始转录"><input type="checkbox" id="lib-watch-default" ${libFilter.watchEnabled ? 'checked' : ''} /> 同时开启文件夹监听</label>
        </div>
        <div class="vn3-toolbar-row">
          <input type="text" id="lib-kw" placeholder="🔍 按文件名/路径搜索…" value="${ui().esc(libFilter.keyword)}" style="width:230px;padding:6px 10px;font-size:.84rem" />
          <select id="lib-group" style="padding:6px 8px;font-size:.84rem">
            ${[['none', '不分组'], ['folder', '按文件夹分组'], ['subject', '按关联科目分组']].map(([v, t]) => `<option value="${v}" ${libFilter.groupBy === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <select id="lib-status" style="padding:6px 8px;font-size:.84rem">
            ${[['all', '全部状态'], ['not_done', '未完成转录'], ['not_transcribed', '未转录'], ['done', '已完成笔记'], ['missing', '文件已失效']].map(([v, t]) => `<option value="${v}" ${libFilter.statusFilter === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <button class="btn btn-ghost btn-sm" data-vn3-act="lib-refresh">🔄 刷新列表</button>
          <span class="text-muted" style="font-size:.8rem;margin-left:auto">共 ${libData.total || 0} 个文件（当前显示 ${(libData.items || []).length} 个）</span>
        </div>
      </div>

      <div class="vn3-scan-list" id="lib-scan-list">
        <div class="vn3-scan-head">
          <input type="checkbox" id="lib-check-all" ${allChecked ? 'checked' : ''} style="width:16px;height:16px;accent-color:var(--accent)" title="全选/取消全选" />
          <span>缩略图</span><span>文件名 / 所在目录</span><span>时长</span><span>大小</span><span>修改时间</span><span>转录状态</span><span>操作</span>
        </div>
        <div id="lib-scan-rows">${renderLocalTableInner()}</div>
      </div>

      <div class="vn3-batch-bar">
        <div class="flex flex-wrap" style="gap:10px;align-items:center;font-size:.85rem">
          <strong>已勾选 <span id="lib-sel-count" class="text-accent">${libSelected.size}</span> 个视频</strong>
          <label>科目 <select id="lib-batch-subject" style="padding:4px 8px">${SUBJECTS.map((x) => `<option value="${x}" ${libBatch.subject === x ? 'selected' : ''}>${x}</option>`).join('')}</select></label>
          <label>模型 <select id="lib-batch-model" style="padding:4px 8px">
            ${['tiny', 'base', 'small', 'medium', 'large-v3'].map((m) => `<option value="${m}" ${(libBatch.modelSize || s.asr_model_size || 'base') === m ? 'selected' : ''}>${m}${m === (s.asr_model_size || 'base') ? '(默认)' : ''}</option>`).join('')}
          </select></label>
          <label>转写后 <select id="lib-batch-sum" style="padding:4px 8px">
            <option value="local" ${libBatch.autoSummary === 'local' ? 'selected' : ''}>本地离线整理笔记</option>
            <option value="ai" ${libBatch.autoSummary === 'ai' ? 'selected' : ''}>模型接口/AI 总结（云端需手动确认）</option>
            <option value="none" ${libBatch.autoSummary === 'none' ? 'selected' : ''}>仅转写逐字稿</option>
          </select></label>
        </div>
        <div class="action-row" style="gap:8px">
          <button class="btn btn-ghost btn-sm" data-vn3-act="lib-clear-sel">清空勾选</button>
          <button class="btn btn-primary btn-lg" data-vn3-act="lib-batch-submit">🚀 批量加入转录队列</button>
        </div>
      </div>
    `;
  }

  function renderOnlineActiveCards() {
    const list = (notes || []).filter((n) => n.source_type === 'url' || (n.video_path && n.video_path.includes('downloads')));
    if (!list.length) return '<div class="text-muted" style="font-size:.84rem;padding:12px">暂无在线视频处理记录。在左侧粘贴公开视频 URL 开始解析下载吧。</div>';
    return list.slice(0, 12).map((n) => {
      const isDl = n.status === 'downloading';
      return `
      <div class="card" style="padding:11px 13px;margin-bottom:8px;background:var(--surface-2)" id="online-card-${ui().esc(n.id)}">
        <div class="flex space-between" style="gap:8px;align-items:flex-start">
          <div style="min-width:0;flex:1">
            <div style="font-weight:600;font-size:.87rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${ui().esc(n.title)}</div>
            <div class="text-muted" style="font-size:.74rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${ui().esc(n.source_url || n.video_path)}">${ui().esc(n.source_url || n.video_path)}</div>
          </div>
          <div data-ol-badge="${ui().esc(n.id)}">${statusBadge(n.status)}</div>
        </div>
        <div class="prog-bar-track" style="display:${isDl || n.isActive ? 'block' : 'none'}" data-ol-track="${ui().esc(n.id)}"><div class="prog-bar-fill" data-ol-bar="${ui().esc(n.id)}" style="width:${Math.round((n.progress || 0) * 100)}%"></div></div>
        <div style="font-size:.77rem;color:var(--muted)" data-ol-stage="${ui().esc(n.id)}">${ui().esc(n.stage_text || '')}</div>
        ${n.error ? `<div class="text-red mt-8" style="font-size:.78rem;line-height:1.5">⚠ ${ui().esc(n.error)}</div>` : ''}
        <div class="flex mt-8" style="gap:6px;flex-wrap:wrap">
          <button class="btn btn-primary btn-sm" data-vn3-open-note="${ui().esc(n.id)}">查看笔记/文稿</button>
          ${isDl ? `<button class="btn btn-danger-outline btn-sm" data-vn3-online-cancel="${ui().esc(n.id)}">取消下载</button>` : ''}
          ${(n.status === 'error' || n.status === 'cancelled') && n.source_url ? `<button class="btn btn-outline btn-sm" data-vn3-online-retry="${ui().esc(n.id)}">重试下载（断点续传）</button>` : ''}
        </div>
      </div>`;
    }).join('');
  }

  function renderOnlineTab() {
    const y = onlineState.ytdlp;
    const s = App.state.settings || {};
    return `
      <div class="vn3-online-box">
        <div class="vn3-card-mini">
          <h3 class="card-title mb-12">🔗 在线视频链接解析与下载</h3>
          <div class="field">
            <label>公开视频 URL（单个视频链接，如 B 站 BV 链接）</label>
            <div class="flex" style="gap:8px">
              <input type="text" id="ol-url" value="${ui().esc(onlineState.url)}" placeholder="https://www.bilibili.com/video/BVxxxxxxxxxx/" style="flex:1" />
              <button class="btn btn-outline" data-vn3-act="ol-parse" ${onlineState.parsing ? 'disabled' : ''} style="white-space:nowrap">${onlineState.parsing ? '解析中…' : '🔍 解析视频'}</button>
            </div>
          </div>

          ${y && !y.installed ? `
            <div class="alert alert-warn mb-12" style="font-size:.85rem">
              尚未安装在线视频下载组件 <strong>yt-dlp</strong>（Python 版，仅约 3MB，无需外部 ffmpeg）。
              <div class="action-row mt-8">
                <button class="btn btn-primary btn-sm" data-vn3-act="ol-install-ytdlp" ${onlineState.installing ? 'disabled' : ''}>${onlineState.installing ? '正在安装…' : '⚡ 一键安装 yt-dlp'}</button>
                <span class="text-muted" style="font-size:.78rem" id="ytdlp-inst-msg">${onlineState.installing ? '正在后台下载与安装，请稍候…' : ''}</span>
              </div>
            </div>` : `
            <div class="text-green mb-12" style="font-size:.8rem">✓ yt-dlp 已就绪${y && y.version ? '（v' + ui().esc(y.version) + '）' : ''}</div>`}

          ${onlineState.error ? `<div class="alert alert-danger mb-12" style="font-size:.85rem;line-height:1.6">❌ ${ui().esc(onlineState.error)}</div>` : ''}

          ${onlineState.parsed ? `
            <div class="card" style="background:var(--surface-2);padding:12px;margin-bottom:12px;box-shadow:none">
              <div class="flex" style="gap:12px;align-items:flex-start">
                ${onlineState.parsed.thumbnail ? `<img src="${ui().esc(onlineState.parsed.thumbnail)}" style="width:120px;border-radius:8px;flex-shrink:0" onerror="this.style.display='none'" />` : ''}
                <div style="min-width:0;flex:1;font-size:.85rem;line-height:1.65">
                  <div style="font-weight:700;font-size:.94rem">${ui().esc(onlineState.parsed.title)}</div>
                  <div class="text-muted">UP主/来源：${ui().esc(onlineState.parsed.uploader || '—')} ｜ 时长：${ui().fmtClock(onlineState.parsed.duration || 0)} ｜ 平台：${ui().esc(onlineState.parsed.extractor || '')}</div>
                </div>
              </div>
            </div>
            <div class="form-row">
              <div class="field"><label>清晰度 / 音质（默认低清省流）</label>
                <select id="ol-quality">
                  ${(onlineState.parsed.options || []).map((o) => `<option value="${o.id}" ${onlineState.quality === o.id ? 'selected' : ''}>${ui().esc(o.label)}</option>`).join('')}
                </select>
              </div>
              <div class="field"><label>关联考研科目</label>
                <select id="ol-subject">${SUBJECTS.map((x) => `<option value="${x}" ${onlineState.subject === x ? 'selected' : ''}>${x}</option>`).join('')}</select>
              </div>
            </div>
            <div class="field"><label>转写完成后笔记方式</label>
              <select id="ol-auto-summary">
                <option value="local" ${onlineState.autoSummary === 'local' ? 'selected' : ''}>本地离线整理（推荐，完全离线）</option>
                <option value="ai" ${onlineState.autoSummary === 'ai' ? 'selected' : ''}>自动调用模型接口（本地模型可直接跑，云端安全起见先生成离线稿待确认）</option>
                <option value="none" ${onlineState.autoSummary === 'none' ? 'selected' : ''}>仅转录文字稿</option>
              </select>
            </div>
            <label class="flex mb-8" style="font-size:.84rem;cursor:pointer"><input type="checkbox" id="ol-auto-transcribe" ${onlineState.autoTranscribe ? 'checked' : ''} /> 下载完成后自动进入语音转录队列</label><br/>
            <label class="flex mb-12" style="font-size:.84rem;cursor:pointer"><input type="checkbox" id="ol-auto-clean" ${onlineState.autoClean ? 'checked' : ''} /> 转录完成后自动删除本地下载的临时视频（笔记与文稿保留，省磁盘空间）</label>
            <button class="btn btn-primary btn-lg btn-block" data-vn3-act="ol-start-download">⬇ 下载并${onlineState.autoTranscribe ? '加入转录队列' : '保存到列表'}</button>
          ` : ''}
        </div>

        <div>
          <div class="vn3-card-mini" style="margin-bottom:12px">
            <div class="flex space-between mb-8">
              <h3 class="card-title" style="margin:0">📥 下载与转录任务</h3>
              <button class="btn btn-ghost btn-sm" data-vn3-act="ol-open-dl-dir">打开下载目录</button>
            </div>
            <div id="ol-active-cards">${renderOnlineActiveCards()}</div>
          </div>
          <div class="alert alert-info" style="font-size:.79rem;line-height:1.65">
            <strong>合规与使用须知</strong><br/>
            • 本工具只处理你有权观看和转录的公开视频链接；<strong>不支持也不会尝试绕过登录、验证码、付费墙、大会员或 DRM 加密</strong>。遇到此类视频会给出明确提示，请自行使用合法方式获得本地文件后用「本地视频」导入。<br/>
            • 下载默认使用低清带画面 MP4（方便播放联动）；平台为分离流时，程序用内置解码器无损封装合并，无需额外安装 ffmpeg。
          </div>
        </div>
      </div>
    `;
  }

  function renderLibraryTab() {
    const allTags = [...new Set(notes.flatMap((n) => n.tags || []))].sort();
    const allFolders = [...new Set(notes.map((n) => n.folder_name || '').filter(Boolean))].sort();

    const list = (notes || []).filter((n) => {
      if (filters.keyword) {
        const kw = filters.keyword.toLowerCase();
        const hay = `${n.title} ${n.chapter} ${n.video_path} ${n.source_url} ${(n.tags || []).join(' ')} ${n.note_markdown}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      if (filters.subject !== 'all' && n.subject !== filters.subject) return false;
      if (filters.tag && !(n.tags || []).includes(filters.tag)) return false;
      if (filters.folder && (n.folder_name || '') !== filters.folder) return false;
      if (filters.dateFrom && (n.created_at || '').slice(0, 10) < filters.dateFrom) return false;
      if (filters.dateTo && (n.created_at || '').slice(0, 10) > filters.dateTo) return false;
      return true;
    });

    return `
      <div class="card" style="padding:12px 14px;margin-bottom:12px">
        <div class="vn3-toolbar-row">
          <input type="text" id="nl-kw" placeholder="🔍 关键词（标题/内容/来源）…" value="${ui().esc(filters.keyword)}" style="width:210px;padding:6px 10px;font-size:.84rem" />
          <select id="nl-subject" style="padding:6px 8px;font-size:.84rem">
            ${['all', ...SUBJECTS].map((s) => `<option value="${s}" ${filters.subject === s ? 'selected' : ''}>${s === 'all' ? '全部科目' : s}</option>`).join('')}
          </select>
          <select id="nl-tag" style="padding:6px 8px;font-size:.84rem">
            <option value="">全部标签</option>
            ${allTags.map((t) => `<option value="${ui().esc(t)}" ${filters.tag === t ? 'selected' : ''}>${ui().esc(t)}</option>`).join('')}
          </select>
          <select id="nl-folder" style="padding:6px 8px;font-size:.84rem">
            <option value="">全部文件夹</option>
            ${allFolders.map((t) => `<option value="${ui().esc(t)}" ${filters.folder === t ? 'selected' : ''}>${ui().esc(t)}</option>`).join('')}
          </select>
          <input type="date" id="nl-from" value="${ui().esc(filters.dateFrom)}" style="padding:5px 7px;font-size:.8rem" title="创建日期从" />
          <input type="date" id="nl-to" value="${ui().esc(filters.dateTo)}" style="padding:5px 7px;font-size:.8rem" title="创建日期到" />
          <label class="flex" style="font-size:.84rem;cursor:pointer;margin-left:auto"><input type="checkbox" id="nl-trash" ${filters.trash ? 'checked' : ''} /> 🗑 查看回收站</label>
          ${filters.trash ? `<button class="btn btn-danger-outline btn-sm" data-vn3-act="empty-trash">清空回收站</button>` : ''}
        </div>
      </div>

      ${list.length ? list.map((n) => `
        <div class="card" style="padding:12px 15px;margin-bottom:9px" data-vn3-card="${ui().esc(n.id)}">
          <div class="flex space-between flex-wrap" style="gap:10px">
            <div style="min-width:0;flex:1">
              <div style="font-weight:700;font-size:.96rem">${ui().esc(n.title)} ${n.is_edited ? '<span class="pill pill-amber" style="font-size:.68rem">已手动编辑</span>' : ''}</div>
              <div class="text-muted" style="font-size:.77rem;margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                来源：${ui().esc(n.source_url || n.video_path || '手动粘贴文稿')}　｜　创建：${fmtDateShort(n.created_at)}　更新：${fmtDateShort(n.updated_at)}
              </div>
              <div class="flex flex-wrap mt-8" style="gap:6px;align-items:center;font-size:.78rem">
                <span class="pill pill-muted">${ui().esc(n.subject || '未指定')}</span>
                ${statusBadge(n.status)}
                <span class="text-muted">字数 ${n.word_count || (n.note_markdown || '').length}</span>
                ${n.folder_name ? `<span class="pill pill-blue">📁 ${ui().esc(n.folder_name)}</span>` : ''}
                ${(n.tags || []).slice(0, 4).map((t) => `<span class="vn3-tag-chip" style="font-weight:500">${ui().esc(t)}</span>`).join('')}
              </div>
            </div>
            <div class="action-row" style="gap:6px;flex-wrap:wrap;align-items:center">
              ${filters.trash ? `
                <button class="btn btn-primary btn-sm" data-vn3-act="restore-note" data-id="${ui().esc(n.id)}">还原</button>
                <button class="btn btn-danger-outline btn-sm" data-vn3-act="purge-note" data-id="${ui().esc(n.id)}">彻底删除</button>
              ` : `
                <button class="btn btn-primary btn-sm" data-vn3-open-note="${ui().esc(n.id)}">打开工作台</button>
                <button class="btn btn-outline btn-sm" data-vn3-export-quick="md" data-id="${ui().esc(n.id)}">导出 .md</button>
                <button class="btn btn-outline btn-sm" data-vn3-export-quick="pdf" data-id="${ui().esc(n.id)}">导出 PDF</button>
                <button class="btn btn-ghost btn-sm" data-vn3-act="rename-note" data-id="${ui().esc(n.id)}" title="重命名笔记">改名</button>
                <button class="btn btn-danger-outline btn-sm" data-vn3-act="trash-note" data-id="${ui().esc(n.id)}" title="移入回收站（可还原）">删除</button>
              `}
            </div>
          </div>
        </div>`).join('') : `
        <div class="card text-muted" style="padding:38px;text-align:center;font-size:.9rem">
          ${filters.trash ? '回收站为空' : '没有符合筛选条件的笔记。可以到「本地视频」或「在线视频」创建笔记，或点击「粘贴字幕建笔记」。'}
        </div>`}
    `;
  }

  /* ================= 笔记详情工作台（左播放器 + 右文稿联动） ================= */
  function renderDetail() {
    const container = document.getElementById('page-content');
    if (!container || !curNote) return;
    rootCleanupPlayerListeners();
    const n = curNote;
    App.state.vnDetail = n;
    const s = App.state.settings || {};

    container.innerHTML = `
      <div class="vn3-workbench" data-vn-id="${ui().esc(n.id)}">
        <div class="vn3-detail-header">
          <div class="flex space-between flex-wrap" style="gap:8px;align-items:center">
            <div class="flex flex-wrap" style="gap:8px;align-items:center;min-width:0;flex:1">
              <button class="btn btn-outline btn-sm" data-vn3-act="back-home">← 返回列表</button>
              <input type="text" id="vn3-title-inp" value="${ui().esc(n.title)}" style="font-weight:700;font-size:1.02rem;padding:6px 10px;min-width:220px;max-width:420px;flex:1" title="修改后自动保存" />
              <select id="vn3-subject-sel" style="padding:5px 8px;font-size:.85rem">
                ${SUBJECTS.map((x) => `<option value="${x}" ${n.subject === x ? 'selected' : ''}>${x}</option>`).join('')}
              </select>
              <input type="text" id="vn3-chapter-inp" placeholder="章节/知识点标签" value="${ui().esc(n.chapter || '')}" style="padding:5px 9px;font-size:.82rem;width:160px" title="修改后自动保存" />
              <span id="vn3-detail-status">${statusBadge(n.status)}</span>
            </div>
            <div class="action-row" style="gap:6px;flex-wrap:wrap">
              <select id="vn3-export-fmt" style="padding:5px 7px;font-size:.8rem">
                <option value="md">导出 Markdown (.md)</option>
                <option value="md_time">导出带时间戳笔记 (.md)</option>
                <option value="html">导出 HTML (.html)</option>
                <option value="pdf">导出 PDF (.pdf)</option>
                <option value="srt">导出 SRT 字幕 (.srt)</option>
                <option value="vtt">导出 VTT 字幕 (.vtt)</option>
                <option value="txt">导出带时间戳文稿 (.txt)</option>
              </select>
              <button class="btn btn-outline btn-sm" data-vn3-act="export-format">📤 导出</button>
              <button class="btn btn-danger-outline btn-sm" data-vn3-act="delete-note">删除</button>
            </div>
          </div>
          <div class="flex space-between flex-wrap" style="gap:8px;align-items:center;font-size:.8rem">
            <div class="vn3-tags-wrap" id="vn3-tags-box">
              ${(n.tags || []).map((t) => `<span class="vn3-tag-chip">${ui().esc(t)} <span class="vn3-tag-del" data-vn3-del-tag="${ui().esc(t)}" title="删除标签">×</span></span>`).join('')}
              <input type="text" id="vn3-tag-inp" placeholder="+ 添加标签回车（如 408-树）" style="width:175px;padding:3px 8px;font-size:.76rem" />
              <label class="flex" style="margin-left:8px;gap:5px;color:var(--muted);font-size:.78rem">移动到文件夹 <input type="text" id="vn3-folder-inp" placeholder="如：408基础班" value="${ui().esc(n.folder_name || '')}" style="width:110px;padding:3px 7px;font-size:.76rem" /></label>
            </div>
            <div class="text-muted" style="font-size:.77rem" id="vn3-save-hint">${n.word_count ? `字数 ${n.word_count}` : ''} ${n.is_edited ? '· 手动编辑过' : ''}</div>
          </div>
        </div>

        <div class="vn3-detail-split">
          <div class="vn3-player-col">
            <div class="card" style="padding:12px">
              <div class="flex space-between mb-8" style="font-size:.8rem;color:var(--muted)">
                <span>🎬 视频播放与文稿联动</span>
                <span id="vn3-play-time">00:00</span>
              </div>
              <div class="vn3-player-wrap" id="vn3-player-wrap">
                <div id="vn3-player-holder"><div class="vn3-player-placeholder">正在加载视频播放源…</div></div>
              </div>
              <div id="vn3-player-err" style="display:none;padding:10px 12px;background:rgba(239,68,68,.12);border-radius:8px;margin-top:8px;font-size:.8rem;line-height:1.6"></div>
              <div class="vn3-player-bar">
                <label class="flex" style="gap:5px">倍速
                  <select id="vn3-speed-sel" style="padding:3px 6px;font-size:.8rem">
                    ${[0.75, 1, 1.25, 1.5, 1.75, 2].map((r) => `<option value="${r}" ${r === 1 ? 'selected' : ''}>${r}x</option>`).join('')}
                  </select>
                </label>
                <button class="btn btn-outline btn-sm" data-vn3-act="player-fullscreen">⛶ 全屏</button>
                <button class="btn btn-outline btn-sm" data-vn3-act="toggle-preview" ${n.video_path ? '' : 'disabled'} title="若视频编码（如 HEVC/MKV/FLV）浏览器放不了，可转码生成流畅 MP4 预览版">🎞 生成流畅预览版</button>
                <label class="flex" style="gap:4px;margin-left:auto;font-size:.79rem;cursor:pointer" title="播放时自动滚动高亮当前句子">
                  <input type="checkbox" id="vn3-follow-chk" ${followScroll ? 'checked' : ''} /> 跟随高亮
                </label>
              </div>
              ${previewBusy ? `<div id="vn3-preview-progress" style="padding:0 10px 10px;font-size:.8rem">正在生成流畅预览版… <strong id="vn3-preview-pct">0%</strong></div>` : ''}
              <div class="text-muted" style="font-size:.74rem;padding:0 4px">💡 点击右侧任意蓝色时间戳标签或文稿行，视频直接跳转到该处播放。记忆播放位置已开启。</div>
            </div>

            <div class="card" style="padding:12px 13px">
              <div class="flex space-between mb-8"><strong style="font-size:.88rem">⏱ 转写与任务控制</strong><span class="text-muted" style="font-size:.76rem">${ui().esc(n.model_size || 'base')}</span></div>
              <div id="vn3-task-box">${renderTaskControlBox(n)}</div>
            </div>

            <div class="card" style="padding:12px 13px">
              <strong style="font-size:.88rem">🎓 考研进度集成</strong>
              <div class="field mt-8" style="font-size:.82rem">
                <label style="font-size:.8rem">关联学习区块（${ui().esc(sessionsDate || '今天')}）</label>
                <div class="flex" style="gap:6px">
                  <select id="vn3-session-sel" style="flex:1;padding:5px 7px;font-size:.8rem">
                    <option value="">— 不关联具体学习区块 —</option>
                    ${todaySessions.map((ss) => `<option value="${ui().esc(ss.id)}" ${n.study_session_id === ss.id ? 'selected' : ''}>${ui().esc(ss.planned_start)} ${ui().esc(ss.block_name)}（已学 ${Math.round((ss.actual_seconds || 0) / 60)}分）</option>`).join('')}
                  </select>
                  <input type="date" id="vn3-session-date" value="${ui().esc(sessionsDate)}" style="padding:4px 6px;font-size:.78rem;width:132px" title="选择其它日期的学习区块" />
                </div>
              </div>
              <div class="action-row" style="gap:7px;flex-wrap:wrap;margin-top:9px">
                <button class="btn btn-primary btn-sm" data-vn3-act="add-note-duration">⏱ 计入学习时长</button>
                <button class="btn btn-outline btn-sm" data-vn3-act="push-mistakes">📕 自测题一键入错题本</button>
              </div>
              <div class="text-muted" style="font-size:.73rem;margin-top:7px">「计入学习时长」会把看课/整理笔记耗时累加到所选学习记录（统计页同步体现）；「入错题本」会把笔记第 6 节自测题导入复习清单。</div>
            </div>
          </div>

          <div class="card vn3-right-col" style="padding:12px 14px">
            <div class="flex space-between flex-wrap mb-8" style="gap:8px">
              <div class="tabs" style="margin:0">
                <button class="tab-btn ${detailTab === 'note' ? 'active' : ''}" data-vn3-dtab="note">📝 笔记</button>
                <button class="tab-btn ${detailTab === 'transcript' ? 'active' : ''}" data-vn3-dtab="transcript">📄 全文转录（${(n.segments || []).length}）</button>
                <button class="tab-btn ${detailTab === 'subtitle' ? 'active' : ''}" data-vn3-dtab="subtitle">💬 字幕</button>
              </div>
              <label class="flex" style="font-size:.8rem;cursor:pointer;gap:4px" title="只显示笔记提纲中提到的关键时间点附近的文稿">
                <input type="checkbox" id="vn3-only-key" ${onlyKeyPoints ? 'checked' : ''} /> 只看重点
              </label>
            </div>
            <div id="vn3-right-body" class="vn3-right-body">${renderRightBody()}</div>
          </div>
        </div>
      </div>
    `;

    setupPlayerAfterRender();
  }

  function renderTaskControlBox(n) {
    const s = n.status;
    const pct = Math.round((n.progress || 0) * 100);
    const eta = estimateEtaText(n);
    const canFile = n.video_path && !n.missing;
    return `
      ${s === 'paused' && (n.segments || []).length > 0 ? `
        <div class="text-amber mb-8" style="font-size:.8rem;line-height:1.5">${ui().esc(n.stage_text || '已暂停，可从断点继续')}</div>` : ''}
      ${(n.isActive || s === 'downloading') ? `
        <div style="font-size:.82rem;font-weight:600" id="vn3-task-stage">${ui().esc(n.stage_text || '正在处理…')}</div>
        <div class="prog-bar-track"><div class="prog-bar-fill" id="vn3-task-bar" style="width:${Math.max(2, pct)}%"></div></div>
        <div class="flex space-between text-muted" style="font-size:.76rem"><span id="vn3-task-pct">${pct}% · ${ui().esc((s === 'downloading' ? '下载中' : '已处理约') + (n.duration_seconds ? Math.round(n.duration_seconds * n.progress) + 's' : ''))}</span><span id="vn3-task-eta">${ui().esc(eta)}</span></div>
      ` : ''}
      ${s === 'error' && n.error ? `<div class="alert alert-danger" style="font-size:.8rem;padding:8px 10px;line-height:1.55">${ui().esc(n.error)}</div>` : ''}
      <div class="action-row" style="gap:6px;flex-wrap:wrap;margin-top:8px">
        ${n.source_url && (s === 'downloading') ? `<button class="btn btn-danger-outline btn-sm" data-vn3-act="online-cancel">取消下载</button>` : ''}
        ${n.source_url && (s === 'error' || s === 'cancelled') && !n.video_path ? `<button class="btn btn-primary btn-sm" data-vn3-online-retry="${ui().esc(n.id)}">重试下载</button>` : ''}
        ${s === 'paused' || (s === 'cancelled' && (n.segments || []).length > 0) ? `
          <button class="btn btn-primary btn-sm" data-vn3-act="resume-transcribe" ${canFile || n.video_path ? '' : 'disabled'}>▶ 继续转写（断点）</button>` : ''}
        ${s === 'queued' || s === 'transcribing' || s === 'extracting' ? `
          <button class="btn btn-amber btn-sm" data-vn3-act="pause-transcribe">⏸ 暂停并保留进度</button>
          <button class="btn btn-danger-outline btn-sm" data-vn3-act="cancel-transcribe">取消</button>` : ''}
        ${['done', 'transcribed', 'error', 'pending', 'paused'].includes(s) || s === 'cancelled' ? `
          <button class="btn ${(n.segments || []).length ? 'btn-outline' : 'btn-primary'} btn-sm" data-vn3-act="start-fresh-transcribe" ${n.video_path ? '' : 'disabled'}>🎙 ${(n.segments || []).length ? '从头重新转写' : '开始语音转写'}</button>` : ''}
        ${n.video_path ? `<button class="btn btn-ghost btn-sm" data-vn3-act="reveal-file">打开所在目录</button>` : ''}
      </div>
    `;
  }

  function estimateEtaText(n) {
    if (!n || !n.isActive || (n.progress || 0) < 0.03) return '估算剩余时间…';
    if (!taskStartedAt) taskStartedAt = Date.now() - 15000;
    const elapsed = Math.max(1, (Date.now() - taskStartedAt) / 1000);
    const p = Math.min(0.99, n.progress || 0.01);
    const est = Math.round((elapsed / p) * (1 - p));
    return est > 5 ? `预计剩余约 ${ui().fmtDur(est, true)}` : '即将完成';
  }

  function renderRightBody() {
    const n = curNote;
    if (!n) return '';
    if (detailTab === 'note') return renderNoteView(n);
    return renderTranscriptView(n, detailTab === 'subtitle');
  }

  function renderNoteView(n) {
    const hasTranscript = (n.segments || []).length > 0;
    const s = App.state.settings || {};
    const defaultMode = s.note_engine_mode || 'local_rule';
    const sections = splitSectionsClient(n.note_markdown || '');

    const toolHtml = `
      <div class="md-toolbar" style="flex-wrap:wrap;gap:6px;margin-bottom:10px">
        <select id="vn3-engine-sel" style="padding:5px 8px;font-size:.81rem">
          <option value="local_rule" ${defaultMode === 'local_rule' ? 'selected' : ''}>🧩 本地离线整理（免费不联网）</option>
          <option value="local_llm" ${defaultMode === 'local_llm' ? 'selected' : ''}>🏠 本地模型接口（OpenAI 兼容）</option>
          <option value="cloud_ai" ${defaultMode === 'cloud_ai' ? 'selected' : ''}>☁ 云端 AI 大模型（需确认）</option>
        </select>
        <select id="vn3-tpl-sel" style="padding:5px 8px;font-size:.81rem;max-width:205px" title="选择笔记提示词模板">
          ${templatesCache.map((t) => `<option value="${ui().esc(t.id)}" ${(n.template_id || s.note_template_id || templatesCache[0]?.id) === t.id ? 'selected' : ''}>${ui().esc(t.name)}</option>`).join('')}
        </select>
        <button class="btn btn-primary btn-sm" data-vn3-act="run-note-summary" ${isStreaming || !hasTranscript ? 'disabled' : ''} ${!hasTranscript ? 'title="请先转写或粘贴逐字稿"' : ''}>✨ 生成笔记</button>
        ${isStreaming ? `<button class="btn btn-danger btn-sm" data-vn3-act="stop-summary">⏹ 停止生成</button>` : ''}
        <button class="btn btn-outline btn-sm" data-vn3-act="copy-prompt" ${!hasTranscript ? 'disabled' : ''} title="复制提示词+逐字稿给豆包/DeepSeek 网页版">外部 AI 包</button>
        <button class="btn btn-outline btn-sm" data-vn3-act="paste-external">粘贴 AI 结果</button>
        <div style="flex-basis:100%"></div>
        <button class="btn btn-ghost btn-sm" data-vn3-act="toggle-md-edit" ${isStreaming ? 'disabled' : ''}>${editMode ? '👁 预览排版' : '✏ 直接编辑（自动保存）'}</button>
        <button class="btn btn-ghost btn-sm" data-vn3-act="copy-md" ${!n.note_markdown ? 'disabled' : ''}>复制全文</button>
        <label class="text-muted" style="font-size:.78rem;display:flex;align-items:center;gap:4px">单章节重生成
          <select id="vn3-sec-sel" style="padding:3px 6px;font-size:.78rem;max-width:190px">
            <option value="">选择章节…</option>
            ${sections.map((h) => `<option value="${ui().esc(h)}" data-sec-h="${ui().esc(h)}">${ui().esc(h.replace(/^#+\s*/, '').slice(0, 20))}</option>`).join('')}
          </select>
        </label>
        <button class="btn btn-outline btn-sm" data-vn3-act="regen-section" ${isStreaming || !sections.length || !hasTranscript ? 'disabled' : ''}>↻ 重生成此章节</button>
        <button class="btn btn-ghost btn-sm" data-vn3-act="resume-ai-checkpoint" ${isStreaming || !hasTranscript ? 'disabled' : ''} title="长文生成若中途停止，点这里跳过已完成段落继续合并（不重复扣费）">断点续生成</button>
      </div>
      ${streamStatusText && isStreaming ? `<div class="alert alert-info mb-8" style="font-size:.8rem;padding:7px 11px">${ui().esc(streamStatusText)}</div>` : ''}
    `;

    if (isStreaming) {
      return toolHtml + `<div class="stream-raw-box" id="vn3-stream-box">${ui().esc(streamTextCache || '')}</div><div class="text-muted mt-8" style="font-size:.78rem">正在流式生成笔记…点击「⏹ 停止生成」可随时中止，已生成部分会自动保留。</div>`;
    }

    if (editMode) {
      return toolHtml + `
        <textarea class="vn3-md-edit" id="vn3-md-editor" style="height:calc(100vh - 380px)">${ui().esc(n.note_markdown || '')}</textarea>
        <div class="text-muted mt-8" style="font-size:.76rem">输入停顿 0.8 秒自动保存到本地数据库，刷新或重启软件不丢失。支持 [mm:ss] 时间戳（预览时可点击跳视频）。</div>`;
    }

    const md = n.note_markdown || '';
    return toolHtml + (md.trim()
      ? `<div class="md-preview" id="vn-md-preview">${renderMarkdown(md)}</div>`
      : `<div style="padding:32px 20px;text-align:center;color:var(--muted);line-height:1.8;font-size:.88rem">
           <div style="font-size:2rem">📝</div>
           <div class="mt-8">${hasTranscript ? '逐字稿已就绪（' + n.segments.length + ' 段）。点击上方「✨ 生成笔记」按 7 节考研模板生成结构化笔记。' : '暂无笔记。请先完成视频语音转写，或切换到「全文转录」粘贴字幕文稿。'}</div>
           ${!hasTranscript ? `<div class="action-row mt-12" style="justify-content:center"><button class="btn btn-outline btn-sm" data-vn3-act="paste-transcript">📝 粘贴字幕/讲稿到本篇</button></div>` : ''}
         </div>`);
  }

  function splitSectionsClient(md) {
    const lines = String(md || '').split('\n');
    const pref = !lines.some((l) => l.startsWith('## ')) && lines.some((l) => l.startsWith('### ')) ? '### ' : '## ';
    return lines.filter((l) => l.startsWith(pref)).map((l) => l.trim());
  }

  function getFilteredSegments(n) {
    let segs = (n.segments || []).slice();
    const kw = transcriptKeyword.trim().toLowerCase();
    if (kw) segs = segs.filter((s) => String(s.text).toLowerCase().includes(kw) || fmtTs(s.start).includes(kw));
    if (onlyKeyPoints) {
      const tsList = ml().extractTimestampsFromMarkdown(n.note_markdown || '');
      if (tsList.length) {
        segs = segs.filter((s) => tsList.some((t) => Math.abs(Number(s.start) - t) <= 50));
      }
    }
    return segs;
  }

  function renderTranscriptView(n, isSubtitle) {
    const segs = n.segments || [];
    const filtered = getFilteredSegments(n);
    const tsListForKey = ml().extractTimestampsFromMarkdown(n.note_markdown || '');

    // 窗口化渲染防止长视频几千段卡顿
    let renderList = filtered;
    let topHidden = 0;
    let bottomHidden = 0;
    if (filtered.length > 400 && !showAllSegments && !transcriptKeyword) {
      const allIdxMap = new Map();
      segs.forEach((s, i) => allIdxMap.set(s, i));
      const curV = videoEl ? videoEl.currentTime : 0;
      const activeGlobalIdx = ml().findActiveIndex(segs, curV);
      let centerIdx = filtered.findIndex((s) => allIdxMap.get(s) >= (activeGlobalIdx >= 0 ? activeGlobalIdx : 0));
      if (centerIdx < 0) centerIdx = 0;
      const from = Math.max(0, centerIdx - 150);
      const to = Math.min(filtered.length, centerIdx + 200);
      renderList = filtered.slice(from, to);
      topHidden = from;
      bottomHidden = filtered.length - to;
    }

    return `
      <div class="md-toolbar" style="flex-wrap:wrap;gap:6px;margin-bottom:8px">
        <input type="text" id="vn3-seg-kw" placeholder="🔍 搜索文稿内容…" value="${ui().esc(transcriptKeyword)}" style="width:190px;padding:4px 9px;font-size:.8rem" />
        <button class="btn btn-outline btn-sm" data-vn3-act="toggle-seg-edit">编辑文稿</button>
        <button class="btn btn-outline btn-sm" data-vn3-act="paste-transcript">粘贴字幕替换</button>
        <button class="btn btn-outline btn-sm" data-vn3-act="export-srt-direct">导出 .srt</button>
        <span class="text-muted" style="font-size:.76rem;margin-left:auto">共 ${segs.length} 段 · 点击任意句子跳视频播放 · 选中文字可「插入到笔记」</span>
      </div>
      ${onlyKeyPoints ? `<div class="alert alert-info mb-8" style="font-size:.79rem;padding:7px 10px">🔍 「只看重点」已开启：只显示笔记提纲时间点附近的文稿片段（共匹配 ${filtered.length} 段）。${!tsListForKey.length ? '（当前笔记暂无时间点标记，生成提纲后可自动筛选）' : ''} <a href="javascript:;" id="vn3-off-key" style="margin-left:8px">关闭</a></div>` : ''}
      <div id="vn3-seg-editor-holder">
        <div class="seg-list" id="vn3-seg-list" style="max-height:none">
          ${topHidden > 0 ? `<div class="seg-row text-muted" style="justify-content:center;font-size:.8rem;cursor:pointer" data-vn3-act="show-all-seg">⬆ 展开前面省略的 ${topHidden} 段（点击显示全部）</div>` : ''}
          ${renderList.length ? renderList.map((s, i) => {
            const idx = segs.indexOf(s);
            const textHtml = transcriptKeyword
              ? ui().esc(s.text).split(new RegExp('(' + escapeReg(transcriptKeyword) + ')', 'gi')).map((part) => part.toLowerCase() === transcriptKeyword.toLowerCase() ? `<mark class="seg-hl-mark">${part}</mark>` : part).join('')
              : ui().esc(s.text);
            return `<div class="seg-row ${idx === lastActiveSegIdx ? 'playing' : ''} ${isSubtitle ? 'subtitle-mode' : ''}" data-seg-idx="${idx}" data-seg-start="${s.start}">
              <span class="seg-ts" title="点击跳转到此处播放">${isSubtitle ? `${fmtTs(s.start)} --> ${fmtTs(s.end)}` : fmtTs(s.start)}</span>
              <span style="flex:1">${textHtml}</span>
            </div>`;
          }).join('') : `<div class="text-muted" style="padding:26px;text-align:center">${segs.length ? '没有匹配的文稿片段（可调整搜索词或关闭「只看重点」）' : '暂无逐字稿。请先转写视频或点击上方「粘贴字幕替换」。'}</div>`}
          ${bottomHidden > 0 ? `<div class="seg-row text-muted" style="justify-content:center;font-size:.8rem;cursor:pointer" data-vn3-act="show-all-seg">⬇ 展开后面剩余的 ${bottomHidden} 段（点击显示全部）</div>` : ''}
        </div>
      </div>
    `;
  }

  function escapeReg(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  /* ================= 播放器逻辑与文稿联动 ================= */
  async function setupPlayerAfterRender() {
    const holder = document.getElementById('vn3-player-holder');
    if (!holder || !curNote) return;
    const noteId = curNote.id;
    try {
      const res = await api().getVideoPlayableUrl(noteId);
      if (!curNote || curNote.id !== noteId || !document.getElementById('vn3-player-holder')) return;
      if (!res.ok) {
        holder.innerHTML = `<div class="vn3-player-placeholder">${ui().esc(res.reason)}</div>`;
        return;
      }
      holder.innerHTML = `<video id="vn3-player" src="${ui().esc(res.url)}" controls preload="metadata"></video>`;
      videoEl = document.getElementById('vn3-player');
      const errBox = document.getElementById('vn3-player-err');
      const usePrev = !!res.usingPreview;

      videoEl.addEventListener('loadedmetadata', () => {
        if (!videoEl || !curNote) return;
        const pos = Number(curNote.playback_pos || 0);
        const dur = videoEl.duration || 0;
        if (pos > 3 && (!dur || pos < dur - 5)) {
          try { videoEl.currentTime = pos; } catch (_) {}
          ui().toast('已恢复上次播放位置', fmtTs(pos), 'accent', 2600);
        }
      });

      videoEl.addEventListener('timeupdate', () => {
        if (!videoEl || !curNote) return;
        const cur = videoEl.currentTime || 0;
        const tEl = document.getElementById('vn3-play-time');
        if (tEl) tEl.textContent = `${fmtTs(cur)}${videoEl.duration ? ' / ' + fmtTs(videoEl.duration) : ''}`;
        updatePlaybackHighlight(cur);
        if (Date.now() - lastPosSaveAt > 4000) {
          lastPosSaveAt = Date.now();
          api().updateVideoNote(curNote.id, { playbackPos: Math.floor(cur) }).catch(() => {});
        }
      });

      videoEl.addEventListener('pause', () => { savePlaybackPosNow(); });
      videoEl.addEventListener('error', () => {
        if (!errBox || usePrev) {
          if (errBox && usePrev) { errBox.style.display = 'block'; errBox.innerHTML = '⚠ 预览文件播放失败，原视频可能损坏。笔记与文字稿仍可正常使用。'; }
          return;
        }
        errBox.style.display = 'block';
        errBox.innerHTML = `⚠ 浏览器内核无法直接解码该视频格式/编码（如 MKV、FLV 容器或 HEVC/H.265 编码）。<br/>原视频不会被修改，可点击「🎞 生成流畅预览版」在后台转码一个 MP4 用于联动播放。<div class="mt-8"><button class="btn btn-primary btn-sm" data-vn3-act="toggle-preview">生成流畅预览版</button></div>`;
      });

      if (errBox) {
        errBox.style.display = 'none';
        errBox.innerHTML = '';
      }
    } catch (e) {
      holder.innerHTML = `<div class="vn3-player-placeholder">加载播放器失败：${ui().esc(e.message)}</div>`;
    }
  }

  function savePlaybackPosNow() {
    try {
      if (videoEl && curNote && !isNaN(videoEl.currentTime) && videoEl.currentTime > 0) {
        api().updateVideoNote(curNote.id, { playbackPos: Math.floor(videoEl.currentTime) }).catch(() => {});
      }
    } catch (_) {}
  }

  function rootCleanupPlayerListeners() {
    savePlaybackPosNow();
    if (videoEl) {
      try { videoEl.pause(); } catch (_) {}
      videoEl = null;
    }
    lastActiveSegIdx = -1;
    if (autoSaveTimer) { clearTimeout(autoSaveTimer); autoSaveTimer = null; }
  }

  function updatePlaybackHighlight(cur) {
    if (!curNote || !detailTab || detailTab === 'note') return;
    const segs = curNote.segments || [];
    const idx = ml().findActiveIndex(segs, cur);
    if (idx === lastActiveSegIdx) return;
    lastActiveSegIdx = idx;
    if (idx < 0) return;
    const list = document.getElementById('vn3-seg-list');
    if (!list) return;
    // 若目标片段不在当前窗口化 DOM 内，重绘一次窗口
    let row = list.querySelector(`[data-seg-idx="${idx}"]`);
    if (!row) {
      const rb = document.getElementById('vn3-right-body');
      if (rb && !transcriptKeyword) {
        rb.innerHTML = renderTranscriptView(curNote, detailTab === 'subtitle');
        row = document.getElementById('vn3-seg-list')?.querySelector(`[data-seg-idx="${idx}"]`);
      }
    }
    list.querySelectorAll('.seg-row.playing').forEach((el) => { if (el !== row) el.classList.remove('playing'); });
    if (row) {
      row.classList.add('playing');
      if (followScroll) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function seekVideoTo(sec) {
    sec = Math.max(0, Number(sec) || 0);
    if (!videoEl) { ui().toast('当前没有可播放的视频文件', '可能视频尚未下载、文件已移动或临时文件已自动清理；笔记与文稿仍可正常查看。', 'amber', 4500); return; }
    try {
      videoEl.currentTime = sec;
      videoEl.play().catch(() => {});
    } catch (e) { ui().toast('跳转播放失败', e.message, 'amber'); }
    // 同步在文稿视图高亮该位置
    if (detailTab !== 'note' && curNote) {
      lastActiveSegIdx = -1;
      updatePlaybackHighlight(sec);
    }
  }

  /* ================= 自动保存草稿 ================= */
  async function flushDraftSave() {
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    const ed = document.getElementById('vn3-md-editor');
    if (!ed || !curNote || !editMode) return;
    const md = ed.value;
    try {
      const r = await api().saveVideoDraft(curNote.id, md);
      curNote.note_markdown = md;
      curNote.draft_markdown = md;
      curNote.word_count = r.wordCount;
      curNote.is_edited = 1;
      const hint = document.getElementById('vn3-save-hint');
      if (hint) hint.textContent = `✓ 已保存 ${new Date().toTimeString().slice(0, 8)} ｜ 字数 ${r.wordCount}`;
    } catch (e) { console.warn('draft save failed:', e); }
  }

  function scheduleAutoSave() {
    const s = App.state.settings || {};
    if (s.auto_save_draft === false) return;
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    const hint = document.getElementById('vn3-save-hint');
    if (hint) hint.textContent = '正在输入… 将自动保存';
    autoSaveTimer = setTimeout(() => { autoSaveTimer = null; flushDraftSave(); }, 800);
  }

  /* ================= 流式笔记生成与二次确认 ================= */
  async function startSummaryFlow(opts = {}) {
    const n = curNote;
    if (!n || isStreaming) return;
    await flushDraftSave();
    // 重新拉取最新笔记确保文稿最新
    curNote = await api().getVideoNote(n.id);
    const hasTranscript = (curNote.segments || []).length > 0;
    if (!hasTranscript) { ui().toast('暂无逐字稿', '请先完成转写或在文稿视图粘贴字幕讲稿。', 'amber'); return; }

    const mode = opts.mode || document.getElementById('vn3-engine-sel')?.value || 'local_rule';
    const templateId = opts.templateId || document.getElementById('vn3-tpl-sel')?.value || '';
    const isSection = !!opts.sectionMarkdown || !!opts.sectionHeading;

    if (mode === 'local_rule' && !isSection) {
      try {
        isStreaming = true;
        editMode = false;
        detailTab = 'note';
        streamTextCache = '';
        streamStatusText = '正在用本地离线规则按 7 节模板抽取核心要点（全程离线不联网）…';
        renderRightBodyOnly();
        await new Promise((r) => setTimeout(r, 60));
        const updated = await api().summarizeVideoLocal(curNote.id);
        curNote = updated;
        if (updated.tags && updated.tags.length) { /* tags 已更新 */ }
      } catch (e) {
        ui().handleErr(e);
      } finally {
        isStreaming = false;
        streamStatusText = '';
        if (view === 'detail' && curNote) renderDetail();
      }
      ui().toast('本地离线整理完成', '已按 7 节模板生成结构化笔记（未联网）。如需更精炼可切换本地模型接口或云端 AI。', 'green', 4000);
      return;
    }

    // 本地模型接口或云端 API 的隐私确认判断
    const s = App.state.settings || {};
    const baseUrl = mode === 'local_llm' ? (s.local_llm_base_url || '') : (s.ai_base_url || '');
    const isLocalUrl = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/i.test(baseUrl);

    if (mode === 'local_llm' && !String(s.local_llm_model || '').trim()) {
      ui().toast('未填写本地模型名称', '请在「🤖 模型接口与引擎」中填写本地模型名（如 qwen2.5）与接口地址。', 'amber', 5000);
      openAISettingsModal('local');
      return;
    }
    if (mode === 'cloud_ai' && !String(s.ai_api_key || '').trim()) {
      ui().toast('尚未填写云端 API Key', '请在弹出的设置中填写 Key；也可切换「本地模型接口」或「本地离线整理」。', 'amber', 5000);
      openAISettingsModal('cloud');
      return;
    }

    const doConfirmPrompt = !isLocalUrl; // 非本机/局域网地址一律必须二次确认
    let compressedOnly = false;

    if (doConfirmPrompt) {
      const confirmRes = await new Promise((resolve) => {
        ui().openModal({
          title: '☁ 隐私确认：是否将文字稿发送到外部大模型接口？',
          dismissable: false,
          wide: false,
          body: `
            <div class="alert alert-warn" style="line-height:1.7;font-size:.88rem">
              你即将调用<strong>${mode === 'local_llm' ? '自定义兼容接口' : '云端 API'}</strong>生成笔记：<br/>
              • 接口地址：<code>${ui().esc(baseUrl)}</code><br/>
              • 模型名称：<code>${ui().esc(mode === 'local_llm' ? s.local_llm_model : s.ai_model)}</code><br/>
              • 数据说明：<strong>只发送文字稿文本，不上传视频文件</strong>。调用云端服务按服务商规则计费。
            </div>
            <div class="field mt-12">
              <label style="font-weight:700">选择发送内容范围</label>
              <label class="flex" style="cursor:pointer;margin:6px 0;font-size:.88rem"><input type="radio" name="cf-scope" value="full" checked /> <span>发送<strong>完整逐字稿</strong>（总结最全面准确）</span></label>
              <label class="flex" style="cursor:pointer;margin:6px 0;font-size:.88rem"><input type="radio" name="cf-scope" value="compressed" /> <span><strong>只发送本地提取的摘要要点</strong>（压缩至约 1/3，减少内容外发与 token 消耗）</span></label>
            </div>
          `,
          footer: `
            <button class="btn" id="cfs-cancel">取消（不外发）</button>
            <button class="btn btn-primary" id="cfs-ok">我已了解，确认发送并生成</button>
          `,
          onMount(root) {
            root.querySelector('#cfs-cancel').addEventListener('click', () => { ui().closeModal(); resolve(null); });
            root.querySelector('#cfs-ok').addEventListener('click', () => {
              const scope = root.querySelector('input[name="cf-scope"]:checked')?.value || 'full';
              ui().closeModal();
              resolve({ confirmed: true, compressedOnly: scope === 'compressed' });
            });
          },
        });
      });
      if (!confirmRes) return;
      compressedOnly = confirmRes.compressedOnly;
    }

    await runStreamingJob({
      mode, templateId, confirmed: doConfirmPrompt ? true : true,
      compressedOnly, resumeFromCheckpoint: !!opts.resumeFromCheckpoint,
      sectionHeading: opts.sectionHeading || '',
    });
  }

  async function runStreamingJob({ mode, templateId, confirmed, compressedOnly, resumeFromCheckpoint, sectionHeading }) {
    isStreaming = true;
    editMode = false;
    detailTab = 'note';
    streamTextCache = '';
    streamStatusText = sectionHeading ? `正在流式重新生成章节「${sectionHeading.replace(/^#+\s*/, '')}」…` : '正在连接模型接口，准备流式生成笔记…';
    renderRightBodyOnly();

    try {
      if (sectionHeading) {
        await api().regenerateNoteSection({ id: curNote.id, heading: sectionHeading, mode, confirmed, templateId });
      } else {
        await api().streamVideoSummary({ id: curNote.id, mode, confirmed, templateId, compressedOnly, resumeFromCheckpoint });
      }
      curNote = await api().getVideoNote(curNote.id);
      ui().toast(sectionHeading ? '章节重生成完成' : '笔记生成完成 ✨', sectionHeading ? '仅替换了所选章节，其它章节保持不变。' : '已流式生成结构化笔记并自动关联标签。', 'green', 3500);
    } catch (e) {
      // 错误详情：原逐字稿一定保留未丢
      curNote = await api().getVideoNote(curNote.id).catch(() => curNote);
      ui().toast('笔记生成未完成（逐字稿已保留）', e.message, 'red', 7000);
    } finally {
      isStreaming = false;
      streamStatusText = '';
      if (view === 'detail' && curNote) renderDetail();
    }
  }

  function renderRightBodyOnly() {
    const body = document.getElementById('vn3-right-body');
    if (body && curNote) body.innerHTML = renderRightBody();
  }

  /* ================= 事件推送处理（来自主进程） ================= */
  async function handleEvent(type, payload) {
    updateBadge();

    // 组件安装日志（兼容原有弹窗）
    if (type === 'install-progress' && payload) {
      document.querySelectorAll('.install-log-console').forEach((box) => {
        const div = document.createElement('div');
        if (payload.level === 'done') { div.style.color = '#34d399'; div.textContent = '====== 安装完成 ======'; }
        else if (payload.level === 'error') { div.style.color = '#f87171'; div.textContent = '====== 错误：' + payload.line + ' ======'; }
        else { if (payload.level === 'warn') div.style.color = '#fbbf24'; div.textContent = payload.line; }
        box.appendChild(div);
        box.scrollTop = box.scrollHeight;
      });
      if (payload.level === 'done' || payload.level === 'error') {
        if (App.state._onInstallFinished) {
          const cb = App.state._onInstallFinished;
          App.state._onInstallFinished = null;
          cb(payload.level === 'done');
        }
      }
      return;
    }

    // 模型单独下载进度（弹窗开着时实时更新）
    if (type === 'model-download-progress' && payload) {
      const bar = document.querySelector(`[data-mdl-bar="${payload.size}"]`);
      const txt = document.querySelector(`[data-mdl-text="${payload.size}"]`);
      if (bar) bar.style.width = Math.round((payload.percent || 0) * 100) + '%';
      if (txt) txt.textContent = payload.status === 'done'
        ? '✓ 已下载完成'
        : (payload.status === 'error' ? '❌ ' + (payload.error || '下载失败') : (payload.status === 'cancelled' ? '已取消' : `下载中 ${Math.round((payload.percent || 0) * 100)}%（${payload.downloadedMB || 0} MB / 约 ${payload.approxMB || ''} MB）`));
      if (payload.status === 'done') {
        modelsCache = (await api().videoModelsStatus()).models || modelsCache;
        refreshModelsModalDom();
      } else if (payload.status === 'error' || payload.status === 'cancelled') {
        refreshModelsModalDom();
      }
      return;
    }

    if (type === 'yt-dlp-install-log') {
      const msgEl = document.getElementById('ytdlp-inst-msg');
      if (msgEl) msgEl.textContent = payload.line || '';
      if (payload.level === 'done' || payload.level === 'error' || payload.line === 'DONE') {
        onlineState.installing = false;
        onlineState.ytdlp = await api().videoOnlineYtdlpStatus();
        if (App.state.page === 'videos' && view === 'home' && homeTab === 'online') renderHome();
      }
      return;
    }

    if (App.state.page !== 'videos') return;

    if (type === 'library-probed' || type === 'library-files-added') {
      if (type === 'library-files-added' && payload && payload.paths) {
        ui().toast(`📂 监听文件夹发现 ${payload.paths.length} 个新视频`, '已自动加入本地视频列表（按规则不会自动开始转录，请勾选确认后批量入队）。', 'accent', 6000);
      }
      clearTimeout(refreshHomeTimer);
      refreshHomeTimer = setTimeout(async () => {
        if (App.state.page !== 'videos' || view !== 'home' || homeTab !== 'local') return;
        await loadLibraryList();
        const rows = document.getElementById('lib-scan-rows');
        if (rows) rows.innerHTML = renderLocalTableInner();
      }, 350);
      return;
    }

    if (type === 'download-progress' && payload) {
      const id = payload.noteId;
      if (view === 'home' && homeTab === 'online') {
        const bar = document.querySelector(`[data-ol-bar="${id}"]`);
        const track = document.querySelector(`[data-ol-track="${id}"]`);
        const st = document.querySelector(`[data-ol-stage="${id}"]`);
        if (track) track.style.display = 'block';
        if (bar) bar.style.width = Math.max(2, Math.round((payload.percent || 0) * 100)) + '%';
        if (st) st.textContent = payload.stageText || `下载中 ${Math.round((payload.percent || 0) * 100)}%`;
      }
      if (view === 'detail' && curNote && curNote.id === id) {
        curNote.progress = payload.percent || 0;
        curNote.status = 'downloading';
        curNote.stage_text = payload.stageText || curNote.stage_text;
        const bar = document.getElementById('vn3-task-bar');
        const st = document.getElementById('vn3-task-stage');
        const pct = document.getElementById('vn3-task-pct');
        if (bar) bar.style.width = Math.max(2, Math.round(curNote.progress * 100)) + '%';
        if (st) st.textContent = curNote.stage_text;
        if (pct) pct.textContent = Math.round(curNote.progress * 100) + '%';
      }
      return;
    }

    if (type === 'preview-progress' && payload && curNote && payload.noteId === curNote.id) {
      previewBusy = true;
      const p = document.getElementById('vn3-preview-pct');
      if (p) p.textContent = Math.round((payload.percent || 0) * 100) + '%';
      return;
    }
    if ((type === 'preview-done' || type === 'preview-error') && payload && curNote && payload.noteId === curNote.id) {
      previewBusy = false;
      if (type === 'preview-done') {
        ui().toast('流畅预览版已生成', '正在为你加载可播放的预览视频（原文件未改动）。', 'green', 3500);
        curNote = await api().getVideoNote(curNote.id);
      } else {
        ui().toast('预览版生成失败', payload.message || '原文件可能损坏', 'red', 6000);
      }
      if (view === 'detail') renderDetail();
      return;
    }

    if (type === 'note-stream' && payload) {
      if (curNote && payload.noteId === curNote.id) {
        if (!payload.done) {
          streamTextCache = payload.text || '';
          const box = document.getElementById('vn3-stream-box');
          if (box) ml().renderStreamText(box, streamTextCache);
        } else {
          // 流式结束（完成或中止）：done 时 runStreamingJob 的 Promise 会 resolve 并刷新 UI；这里兜底同步文本
          if (payload.text) streamTextCache = payload.text;
        }
      }
      return;
    }

    if (type === 'note-stream-status' && payload && curNote && payload.noteId === curNote.id) {
      streamStatusText = payload.text || '';
      const alert = document.querySelector('#vn3-right-body .alert-info');
      if (alert) alert.textContent = streamStatusText;
      return;
    }

    if (type === 'note-progress' && payload && payload.note) {
      const note = payload.note;
      if (view === 'detail' && curNote && note.id === curNote.id) {
        // 只局部更新进度条，不重建页面（防打断输入）
        const pct = Math.round((note.progress || 0) * 100);
        const bar = document.getElementById('vn3-task-bar');
        const st = document.getElementById('vn3-task-stage');
        const pctEl = document.getElementById('vn3-task-pct');
        const etaEl = document.getElementById('vn3-task-eta');
        if (!taskStartedAt && note.isActive) taskStartedAt = Date.now();
        if (bar) bar.style.width = Math.max(2, pct) + '%';
        if (st) st.textContent = note.stage_text || '';
        if (pctEl) pctEl.textContent = `${pct}% · 已识别 ${(note.segments || []).length} 段`;
        if (etaEl) etaEl.textContent = estimateEtaText(note);
        curNote.progress = note.progress;
        curNote.stage_text = note.stage_text;
      }
      // 主页在线卡片进度更新
      if (view === 'home' && homeTab === 'online') {
        const st = document.querySelector(`[data-ol-stage="${note.id}"]`);
        const bar = document.querySelector(`[data-ol-bar="${note.id}"]`);
        if (st) st.textContent = note.stage_text || '';
        if (bar) bar.style.width = Math.round((note.progress || 0) * 100) + '%';
      }
      return;
    }

    if (type === 'note-segment' && payload && curNote && payload.noteId === curNote.id) {
      const seg = payload.segment;
      curNote.segments = [...(curNote.segments || []), seg];
      if (view === 'detail' && (detailTab === 'transcript' || detailTab === 'subtitle') && !document.getElementById('vn3-transcript-editor')) {
        const list = document.getElementById('vn3-seg-list');
        if (list) {
          const idx = curNote.segments.length - 1;
          const div = document.createElement('div');
          div.className = 'seg-row' + (detailTab === 'subtitle' ? ' subtitle-mode' : '');
          div.setAttribute('data-seg-idx', String(idx));
          div.setAttribute('data-seg-start', String(seg.start));
          div.innerHTML = `<span class="seg-ts">${detailTab === 'subtitle' ? fmtTs(seg.start) + ' --> ' + fmtTs(seg.end) : fmtTs(seg.start)}</span><span style="flex:1">${ui().esc(seg.text)}</span>`;
          list.appendChild(div);
          // 若用户在底部附近则自动跟随滚动
          const scroller = document.getElementById('vn3-right-body');
          if (scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 260) scroller.scrollTop = scroller.scrollHeight;
        }
      }
      return;
    }

    if (type === 'notes-changed') {
      await loadNotesList();
      // 列表卡片状态变了刷新在线卡片
      if (view === 'home') {
        if (homeTab === 'online' && !isUserTypingOrModal()) {
          const box = document.getElementById('ol-active-cards');
          if (box) box.innerHTML = renderOnlineActiveCards();
        } else if (homeTab === 'library' && !isUserTypingOrModal()) {
          const tb = document.getElementById('vn3-home-tab-body');
          if (tb) tb.innerHTML = renderLibraryTab();
        } else if (homeTab === 'local' && !isUserTypingOrModal()) {
          await loadLibraryList();
          const rows = document.getElementById('lib-scan-rows');
          if (rows) rows.innerHTML = renderLocalTableInner();
        }
        const cnt = document.querySelector('[data-vn3-hometab="library"]');
        if (cnt) cnt.textContent = `📚 笔记库（${notes.length}）`;
      } else if (view === 'detail' && curNote) {
        // 若笔记不在流式生成中且用户不在编辑文本，拉取最新状态更新
        if (!isStreaming && !(editMode && document.getElementById('vn3-md-editor'))) {
          try {
            const latest = await api().getVideoNote(curNote.id);
            if (latest && latest.id === curNote.id) {
              curNote = latest;
              renderDetail();
            }
          } catch (_) {}
        } else {
          const badge = document.getElementById('vn3-detail-status');
          const fresh = await api().getVideoNote(curNote.id).catch(() => null);
          if (badge && fresh) badge.innerHTML = statusBadge(fresh.status);
        }
      }
    }
  }

  /* ================= 弹窗组件 ================= */

  function openAISettingsModal(focusTab = 'local') {
    const s = { ...(App.state.settings || {}) };
    const presets = [
      { name: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
      { name: 'Kimi（月之暗面）', base: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
      { name: '通义千问', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
      { name: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    ];
    ui().openModal({
      title: '模型接口、引擎与队列设置',
      wide: true,
      body: `
        <div class="field">
          <label>默认笔记生成方式（新建笔记转写后 / 点生成按钮时的默认选项）</label>
          <select id="ns-mode">
            <option value="local_rule" ${s.note_engine_mode === 'local_rule' ? 'selected' : ''}>本地离线规则整理（零成本、不联网）</option>
            <option value="local_llm" ${s.note_engine_mode === 'local_llm' ? 'selected' : ''}>本地大模型（标准 OpenAI 兼容接口，隐私优先）</option>
            <option value="cloud_ai" ${s.note_engine_mode === 'cloud_ai' ? 'selected' : ''}>云端 API 大模型（发送文字稿前二次确认）</option>
          </select>
        </div>

        <div class="card" style="background:var(--surface-2);box-shadow:none;padding:13px 15px;margin-bottom:12px">
          <h4 style="margin:0 0 8px">🏠 本地模型接口（标准 OpenAI 兼容：Ollama / LM Studio / vLLM 等）</h4>
          <div class="text-muted mb-8" style="font-size:.8rem">如本机运行了 Ollama，接口地址填 <code>http://127.0.0.1:11434/v1</code>，模型名填已拉取的模型（如 <code>qwen2.5:7b</code>）。本地推理文字稿<strong>绝不出本机</strong>，无需云端二次确认。</div>
          <div class="form-row">
            <div class="field"><label>本地接口 Base URL</label><input type="text" id="ns-llm-base" value="${ui().esc(s.local_llm_base_url || 'http://127.0.0.1:11434/v1')}" /></div>
            <div class="field"><label>本地模型名称 Model</label><input type="text" id="ns-llm-model" value="${ui().esc(s.local_llm_model || '')}" placeholder="例如 qwen2.5:7b" /></div>
          </div>
          <div class="flex" style="gap:8px;align-items:center">
            <input type="password" id="ns-llm-key" value="${ui().esc(s.local_llm_api_key || '')}" placeholder="API Key（本地服务通常留空即可）" style="flex:1" />
            <button class="btn btn-outline btn-sm" id="ns-test-local">测试本地接口</button>
          </div>
          <div id="ns-test-local-res" class="mt-8" style="font-size:.82rem"></div>
        </div>

        <div class="card" style="background:var(--surface-2);box-shadow:none;padding:13px 15px;margin-bottom:12px">
          <h4 style="margin:0 0 8px">☁ 云端 API 接口（DeepSeek / Kimi / 通义 / OpenAI 兼容）</h4>
          <div class="flex mb-8" style="gap:6px;flex-wrap:wrap">
            ${presets.map((p, i) => `<button class="btn btn-ghost btn-sm" data-cloud-preset="${i}" style="border:1px solid var(--border)">${p.name}</button>`).join('')}
          </div>
          <div class="form-row">
            <div class="field"><label>云端 Base URL</label><input type="text" id="ns-ai-base" value="${ui().esc(s.ai_base_url || '')}" /></div>
            <div class="field"><label>云端模型名 Model</label><input type="text" id="ns-ai-model" value="${ui().esc(s.ai_model || '')}" /></div>
          </div>
          <div class="flex" style="gap:8px">
            <input type="password" id="ns-ai-key" value="${ui().esc(s.ai_api_key || '')}" placeholder="API Key（仅保存在本机，JSON 备份自动抹除）" style="flex:1" />
            <button class="btn btn-outline btn-sm" id="ns-test-cloud">测试云端连接</button>
          </div>
          <div id="ns-test-cloud-res" class="mt-8" style="font-size:.82rem"></div>
        </div>

        <div class="form-row-3">
          <div class="field"><label>语音识别语言</label>
            <select id="ns-lang"><option value="zh" ${(s.transcribe_language || 'zh') === 'zh' ? 'selected' : ''}>中文（默认）</option><option value="auto" ${s.transcribe_language === 'auto' ? 'selected' : ''}>自动检测语言（中英混/英文课）</option></select>
          </div>
          <div class="field"><label>转录队列并发数（默认 1）</label>
            <select id="ns-conc">${[1, 2, 3, 4].map((c) => `<option value="${c}" ${Number(s.transcribe_concurrency || 1) === c ? 'selected' : ''}>${c} 个同时跑${c === 1 ? '（推荐）' : ''}</option>`).join('')}</select>
          </div>
          <div class="field"><label>编辑笔记自动保存草稿</label>
            <select id="ns-autosave"><option value="1" ${s.auto_save_draft !== false ? 'selected' : ''}>开启自动保存</option><option value="0" ${s.auto_save_draft === false ? 'selected' : ''}>关闭（手动 Ctrl+S/保存）</option></select>
          </div>
        </div>
      `,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="ns-save">保存全部设置</button>`,
      onMount(root) {
        root.querySelectorAll('[data-cloud-preset]').forEach((b) => b.addEventListener('click', () => {
          const p = presets[Number(b.getAttribute('data-cloud-preset'))];
          root.querySelector('#ns-ai-base').value = p.base;
          root.querySelector('#ns-ai-model').value = p.model;
        }));
        const readForm = () => ({
          note_engine_mode: root.querySelector('#ns-mode').value,
          local_llm_base_url: root.querySelector('#ns-llm-base').value.trim(),
          local_llm_model: root.querySelector('#ns-llm-model').value.trim(),
          local_llm_api_key: root.querySelector('#ns-llm-key').value.trim(),
          ai_base_url: root.querySelector('#ns-ai-base').value.trim(),
          ai_model: root.querySelector('#ns-ai-model').value.trim(),
          ai_api_key: root.querySelector('#ns-ai-key').value.trim(),
          transcribe_language: root.querySelector('#ns-lang').value,
          transcribe_concurrency: Number(root.querySelector('#ns-conc').value),
          auto_save_draft: root.querySelector('#ns-autosave').value === '1',
          asr_model_size: s.asr_model_size || 'base',
        });
        root.querySelector('#ns-test-local').addEventListener('click', async () => {
          const el = root.querySelector('#ns-test-local-res');
          el.innerHTML = '<span class="text-muted">正在请求本地接口（最多等 45 秒）…</span>';
          try {
            const r = await api().testLocalLLM(readForm());
            el.innerHTML = `<span class="text-green">✓ 本地模型连接成功（${(r.latencyMs / 1000).toFixed(1)}s）：${ui().esc(r.reply)}</span>`;
          } catch (e) { el.innerHTML = `<span class="text-red">✗ ${ui().esc(e.message)}</span>`; }
        });
        root.querySelector('#ns-test-cloud').addEventListener('click', async () => {
          const el = root.querySelector('#ns-test-cloud-res');
          el.innerHTML = '<span class="text-muted">正在测试云端连接…</span>';
          try {
            const f = readForm();
            const r = await api().testAISettings({ ai_base_url: f.ai_base_url, ai_api_key: f.ai_api_key, ai_model: f.ai_model });
            el.innerHTML = `<span class="text-green">✓ 云端连接成功（${(r.latencyMs / 1000).toFixed(1)}s）：${ui().esc(r.reply)}</span>`;
          } catch (e) { el.innerHTML = `<span class="text-red">✗ ${ui().esc(e.message)}</span>`; }
        });
        root.querySelector('#ns-save').addEventListener('click', async () => {
          try {
            App.state.settings = await api().updateSettings(readForm());
            ui().closeModal();
            ui().toast('设置已保存', '', 'green');
            if (App.state.page === 'videos' && view === 'detail') renderDetail();
            else if (App.state.page === 'videos') renderHome();
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function openComponentsAndModelsModal() {
    loadMetaCaches().then(() => {
      const renderInner = () => {
        const c = compsInfo || {};
        return `
          <div class="alert ${c.pythonReady ? 'alert-success' : 'alert-warn'}" style="font-size:.85rem;margin-bottom:10px">
            ${c.pythonReady
              ? `✓ 本地语音识别环境已就绪（${ui().esc(c.pythonLabel || '内置隔离环境')}）。模型全部存放在用户数据目录，转写完全离线。`
              : '尚未安装语音识别 Python 环境。点击下方按钮在软件隔离目录自动安装 faster-whisper（不影响系统 Python）。'}
          </div>
          <div class="flex flex-wrap mb-12" style="gap:8px">
            <select id="cm-init-model" style="padding:5px 10px">${(modelsCache || []).map((m) => `<option value="${m.size}">${m.label}</option>`).join('')}</select>
            <button class="btn btn-primary btn-sm" id="cm-do-install" ${c.installRunning ? 'disabled' : ''}>${c.installRunning ? '正在安装中…' : '一键安装/补全转写环境'}</button>
            <button class="btn btn-ghost btn-sm" id="cm-open-dir">打开模型与工具目录</button>
          </div>

          <h4 style="margin:12px 0 8px">语音识别模型规格（首次使用大模型会显示大小与下载进度）</h4>
          ${(modelsCache || []).map((m) => {
            const ds = m.downloadState;
            const downloading = ds && ds.running;
            return `
            <div class="card" style="background:var(--surface-2);padding:11px 13px;margin-bottom:8px;box-shadow:none">
              <div class="flex space-between flex-wrap" style="gap:8px">
                <div>
                  <strong>${m.label}</strong> <span class="text-muted" style="font-size:.78rem">预计大小约 ${m.approxMB} MB</span>
                  ${(App.state.settings?.asr_model_size || 'base') === m.size ? '<span class="pill pill-green" style="margin-left:6px">当前默认</span>' : ''}
                  <div class="text-muted" style="font-size:.76rem;margin-top:3px">${m.hint}</div>
                </div>
                <div class="flex" style="gap:6px;flex-wrap:wrap">
                  ${m.downloaded ? `<button class="btn btn-ghost btn-sm" data-mdl-default="${m.size}">设为默认</button>` : ''}
                  ${downloading
                    ? `<button class="btn btn-amber btn-sm" data-mdl-cancel="${m.size}">取消下载</button>`
                    : `<button class="btn btn-outline btn-sm" data-mdl-dl="${m.size}">${m.downloaded ? '重新下载' : '下载此模型'}</button>`}
                  ${m.downloaded ? `<button class="btn btn-danger-outline btn-sm" data-mdl-del="${m.size}">删除</button>` : ''}
                </div>
              </div>
              <div class="prog-bar-track" style="display:${downloading || (ds && ds.status === 'running') ? 'block' : 'none'}"><div class="prog-bar-fill" data-mdl-bar="${m.size}" style="width:${Math.round((ds?.percent || 0) * 100)}%"></div></div>
              <div style="font-size:.76rem;margin-top:4px;color:${m.downloaded ? 'var(--green)' : 'var(--muted)'}" data-mdl-text="${m.size}">
                ${downloading ? `下载中 ${Math.round((ds.percent || 0) * 100)}%（${ds.downloadedMB || 0} MB）` : (m.downloaded ? `✓ 已下载到本地（model.bin 约 ${m.actualMB} MB）` : '未下载到本地（开始转写时会提示或自动下载）')}
              </div>
            </div>`;
          }).join('')}

          <div class="text-muted mt-8" style="font-size:.78rem">硬件加速说明：程序默认自动检测设备（若有 NVIDIA GPU 且 CUDA 运行环境可用则优先使用 CUDA，否则自动回退 CPU int8 并在界面上显示实际使用设备）。当前本机为 CPU 模式。模型文件存放在用户数据目录（${ui().esc(c.modelsDir || '')}）。</div>
          <details class="mt-8"><summary style="font-size:.8rem;color:var(--muted);cursor:pointer">组件安装日志</summary><div class="log-console install-log-console mt-8" style="margin-top:8px">${(c.installLogs || []).map((l) => ui().esc(l)).join('\n') || '（暂无）'}</div></details>
        `;
      };

      function refreshModelsModalDom() {
        const el = document.getElementById('cm-models-holder');
        if (el) {
          el.innerHTML = renderInner();
          bindInner(el);
        }
      }

      function bindInner(scope) {
        const rootEl = scope || document;
        const ib = rootEl.querySelector('#cm-do-install');
        if (ib) ib.addEventListener('click', async () => {
          try {
            const ms = rootEl.querySelector('#cm-init-model')?.value || 'base';
            App.state._onInstallFinished = async (ok) => {
              compsInfo = await api().videoComponents(true);
              await loadMetaCaches();
              refreshModelsModalDom();
              ui().toast(ok ? '语音识别环境安装完成' : '安装未完成', ok ? '现在可以开始离线转写视频了。' : '请展开下方日志查看原因。', ok ? 'green' : 'red', 5000);
              if (App.state.page === 'videos') renderHome();
            };
            await api().installVideoComponents({ modelSize: ms });
            ib.disabled = true;
            ib.textContent = '正在后台安装…';
          } catch (e) { ui().handleErr(e); }
        });
        rootEl.querySelector('#cm-open-dir')?.addEventListener('click', () => api().openVideoToolsDir());
        rootEl.querySelectorAll('[data-mdl-dl]').forEach((b) => b.addEventListener('click', async () => {
          try { await api().videoDownloadModel(b.getAttribute('data-mdl-dl')); refreshModelsModalDom(); } catch (e) { ui().handleErr(e); }
        }));
        rootEl.querySelectorAll('[data-mdl-cancel]').forEach((b) => b.addEventListener('click', async () => {
          await api().videoCancelModelDownload(b.getAttribute('data-mdl-cancel'));
          refreshModelsModalDom();
        }));
        rootEl.querySelectorAll('[data-mdl-default]').forEach((b) => b.addEventListener('click', async () => {
          App.state.settings = await api().updateSettings({ asr_model_size: b.getAttribute('data-mdl-default') });
          ui().toast('已设为默认识别模型', b.getAttribute('data-mdl-default'), 'green');
          refreshModelsModalDom();
        }));
        rootEl.querySelectorAll('[data-mdl-del]').forEach((b) => b.addEventListener('click', async () => {
          const size = b.getAttribute('data-mdl-del');
          const ok = await ui().confirmDialog({
            title: `删除本地模型 ${size}？`,
            message: `确定删除本地 ${size} 模型权重文件吗？`,
            detail: '删除只会移除模型缓存文件（释放磁盘空间），不会影响已生成的任何笔记。下次使用该模型时需要重新下载。',
            confirmText: '确认删除模型', danger: true,
          });
          if (!ok) return;
          try {
            await api().videoDeleteModel(size);
            modelsCache = (await api().videoModelsStatus()).models || [];
            refreshModelsModalDom();
            ui().toast('已删除模型 ' + size, '', 'green');
          } catch (e) { ui().handleErr(e); }
        }));
      }

      ui().openModal({
        title: '本地语音转写组件与模型管理',
        wide: true,
        body: `<div id="cm-models-holder">${renderInner()}</div>`,
        footer: `<button class="btn" data-close="1">关闭</button>`,
        onMount() { bindInner(document.getElementById('cm-models-holder')); },
      });
      App._refreshModelsModal = () => refreshModelsModalDom();
    });
  }

  function refreshModelsModalDom() {
    if (App._refreshModelsModal) App._refreshModelsModal();
    else {
      // 简单触发弹窗内更新（若闭包函数未设置则重开数据刷新由事件处理兜底）
      api().videoModelsStatus().then((m) => { modelsCache = m.models || []; }).catch(() => {});
    }
  }

  function openTemplatesModal(editId = null) {
    (async () => {
      templatesCache = await api().noteTemplatesList();
      const current = editId ? templatesCache.find((t) => t.id === editId) : (templatesCache[0] || null);
      ui().openModal({
        title: '笔记提示词模板管理',
        wide: true,
        body: `
          <div style="display:grid;grid-template-columns:260px minmax(0,1fr);gap:14px">
            <div>
              <button class="btn btn-primary btn-sm btn-block mb-8" id="tp-new">＋ 新建自定义模板</button>
              ${templatesCache.map((t) => `
                <div class="vn-card ${current && current.id === t.id ? 'active' : ''}" style="padding:9px 11px;margin-bottom:7px;cursor:pointer" data-tp-sel="${ui().esc(t.id)}">
                  <div style="font-weight:600;font-size:.84rem">${ui().esc(t.name)} ${t.is_default ? '<span class="pill pill-green" style="font-size:.66rem">默认</span>' : ''}</div>
                  <div class="text-muted" style="font-size:.72rem;margin-top:3px">${t.subject ? '适用：' + ui().esc(t.subject) : '通用科目'} ${t.is_builtin ? '· 内置' : '· 自定义'}</div>
                </div>`).join('')}
              <button class="btn btn-ghost btn-sm mt-8" id="tp-reset-builtin" style="font-size:.76rem">恢复内置默认模板</button>
            </div>
            <div id="tp-editor-box">${current ? renderTemplateForm(current) : ''}</div>
          </div>
        `,
        footer: `<button class="btn" data-close="1">关闭</button>`,
        onMount(root) {
          function bindEditor() {
            root.querySelectorAll('[data-tp-sel]').forEach((c) => c.addEventListener('click', () => {
              const id = c.getAttribute('data-tp-sel');
              ui().closeModal();
              openTemplatesModal(id);
            }));
            root.querySelector('#tp-new')?.addEventListener('click', () => {
              const box = document.getElementById('tp-editor-box');
              box.innerHTML = renderTemplateForm({ id: '', name: '', prompt: templatesCache[0] ? templatesCache[0].prompt : '', subject: '', is_default: 0 });
              bindEditor();
            });
            root.querySelector('#tp-insert-guide')?.addEventListener('click', () => {
              const ta = document.getElementById('tp-prompt');
              ta.value = ta.value.replace(/\{\{\s*format_guide\s*\}\}/g, '');
            });
            root.querySelector('#tp-save')?.addEventListener('click', async () => {
              try {
                const tpl = {
                  id: document.getElementById('tp-id').value || undefined,
                  name: document.getElementById('tp-name').value.trim(),
                  subject: document.getElementById('tp-subject').value.trim(),
                  isDefault: document.getElementById('tp-default').checked,
                  prompt: document.getElementById('tp-prompt').value,
                };
                await api().noteTemplatesSave(tpl);
                templatesCache = await api().noteTemplatesList();
                ui().toast('模板已保存', tpl.name, 'green');
                ui().closeModal();
                openTemplatesModal(tpl.id);
              } catch (e) { ui().handleErr(e); }
            });
            root.querySelector('#tp-del')?.addEventListener('click', async () => {
              const id = document.getElementById('tp-id').value;
              if (!id) return;
              const ok = await ui().confirmDialog({ title: '删除这个笔记模板？', message: '删除后使用此模板的笔记不受影响，新生成笔记将改用其它默认模板。', confirmText: '删除模板', danger: true });
              if (!ok) return;
              await api().noteTemplatesDelete(id);
              templatesCache = await api().noteTemplatesList();
              ui().closeModal();
              openTemplatesModal(templatesCache[0]?.id || null);
            });
            root.querySelector('#tp-default-btn')?.addEventListener('click', async () => {
              const id = document.getElementById('tp-id').value;
              if (!id) return;
              await api().noteTemplatesSave({ ...templatesCache.find((t) => t.id === id), isDefault: true });
              templatesCache = await api().noteTemplatesList();
              ui().toast('已设为默认模板', '', 'green');
              ui().closeModal();
              openTemplatesModal(id);
            });
          }
          root.querySelector('#tp-reset-builtin')?.addEventListener('click', async () => {
            const ok = await ui().confirmDialog({ title: '恢复内置默认模板？', message: '内置模板（默认 7 节精讲等）将恢复为初始提示词内容，你的自定义模板不会被删除。', confirmText: '确认恢复内置' });
            if (!ok) return;
            templatesCache = await api().noteTemplatesResetBuiltins();
            ui().toast('内置模板已恢复', '', 'green');
            ui().closeModal();
            openTemplatesModal(templatesCache[0]?.id || null);
          });
          bindEditor();
        },
      });
    })();
  }

  function renderTemplateForm(t) {
    return `
      <input type="hidden" id="tp-id" value="${ui().esc(t.id || '')}" />
      <div class="form-row">
        <div class="field"><label>模板名称</label><input type="text" id="tp-name" value="${ui().esc(t.name || '')}" placeholder="例如：我的错题精讲模板" /></div>
        <div class="field"><label>适用科目（留空为通用）</label><input type="text" id="tp-subject" value="${ui().esc(t.subject || '')}" placeholder="如 408 / 数学二 / 留空通用" /></div>
      </div>
      <div class="field">
        <label>提示词内容（支持占位符：{{title}} 标题、{{subject}} 科目、{{chapter}} 章节、{{transcript}} 逐字稿、{{format_guide}} 默认7节格式要求）</label>
        <textarea id="tp-prompt" style="min-height:260px;font-family:Consolas,'Microsoft YaHei',monospace;font-size:.83rem">${ui().esc(t.prompt || '')}</textarea>
      </div>
      <div class="text-muted" style="font-size:.77rem">提示：若你的自定义模板中未写 {{transcript}} 占位符，软件会自动在提示词末尾附上逐字稿，不用担心漏掉正文。</div>
      <div class="flex mt-12" style="gap:8px;flex-wrap:wrap">
        <button class="btn btn-primary btn-sm" id="tp-save">💾 保存模板</button>
        ${t.id ? `<button class="btn btn-outline btn-sm" id="tp-default-btn">设为默认模板</button><button class="btn btn-danger-outline btn-sm" id="tp-del">删除模板</button>` : ''}
      </div>
    `;
  }

  function openPasteNewNoteModal() {
    ui().openModal({
      title: '粘贴字幕 / 讲稿直接创建笔记',
      wide: true,
      body: `
        <div class="field"><label>粘贴字幕文字（支持 SRT 字幕、[mm:ss] 或 [hh:mm:ss] 前缀文本、纯文本段落）</label>
          <textarea id="pn-text" style="min-height:210px" placeholder="[00:15] 今天我们来看极限的泰勒展开…&#10;[01:20] 注意展开阶数要看分母阶数…"></textarea></div>
        <div class="form-row">
          <div class="field"><label>笔记标题 *</label><input type="text" id="pn-title" placeholder="例如：泰勒公式求极限" /></div>
          <div class="field"><label>科目</label><select id="pn-subject">${SUBJECTS.map((x) => `<option value="${x}">${x}</option>`).join('')}</select></div>
        </div>
        <div class="field"><label>生成方式</label><select id="pn-sum"><option value="local">立即本地离线整理生成笔记</option><option value="none">先保存逐字稿（稍后手动生成）</option></select></div>
      `,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="pn-save">创建并保存</button>`,
      onMount(root) {
        root.querySelector('#pn-save').addEventListener('click', async () => {
          try {
            const text = root.querySelector('#pn-text').value;
            if (!text.trim()) throw new Error('请先粘贴字幕或讲稿内容');
            const title = root.querySelector('#pn-title').value.trim() || '字幕整理笔记';
            const subject = root.querySelector('#pn-subject').value;
            const mode = root.querySelector('#pn-sum').value;
            const created = await api().createVideoNote({ videoPath: '', title, subject, startNow: false, autoSummary: 'none' });
            await api().pasteVideoTranscript(created.id, text);
            if (mode === 'local') await api().summarizeVideoLocal(created.id);
            ui().closeModal();
            await openDetail(created.id);
            ui().toast('笔记已创建', '', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function openPasteExternalModal() {
    ui().openModal({
      title: '粘贴外部 AI 生成的 Markdown 笔记',
      wide: true,
      body: `<textarea id="pe-md" style="min-height:300px" placeholder="把豆包 / DeepSeek 网页版生成的笔记内容粘贴到这里…"></textarea>`,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="pe-save">保存到本篇笔记</button>`,
      onMount(root) {
        root.querySelector('#pe-save').addEventListener('click', async () => {
          try {
            const updated = await api().importExternalNote(curNote.id, root.querySelector('#pe-md').value);
            curNote = updated;
            ui().closeModal();
            renderDetail();
            ui().toast('外部 AI 笔记已归档保存', '', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function openPasteTranscriptModal() {
    ui().openModal({
      title: '粘贴 / 替换本篇逐字稿',
      wide: true,
      body: `<div class="text-muted mb-8" style="font-size:.8rem">支持 SRT 字幕时间轴、[mm:ss] 前缀文本或纯文本行。</div><textarea id="pt-text" style="min-height:300px"></textarea>`,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="pt-save">保存逐字稿</button>`,
      onMount(root) {
        root.querySelector('#pt-save').addEventListener('click', async () => {
          try {
            curNote = await api().pasteVideoTranscript(curNote.id, root.querySelector('#pt-text').value);
            ui().closeModal();
            renderDetail();
            ui().toast('逐字稿已更新', '', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function openTranscriptEditorModal() {
    const tsText = (curNote.segments || []).map((s) => `[${fmtTs(s.start)}] ${s.text}`).join('\n');
    ui().openModal({
      title: '修正语音转写逐字稿（[mm:ss] 内容，每行一条）',
      wide: true,
      body: `<textarea id="te-text" style="min-height:340px;font-family:Consolas,monospace;font-size:.85rem">${ui().esc(tsText)}</textarea>`,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="te-save">保存修正后的逐字稿</button>`,
      onMount(root) {
        root.querySelector('#te-save').addEventListener('click', async () => {
          try {
            curNote = await api().pasteVideoTranscript(curNote.id, root.querySelector('#te-text').value);
            ui().closeModal();
            renderDetail();
            ui().toast('逐字稿修正已保存（可用它重新生成笔记）', '', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function openQuickTranscribeForPath(filePath) {
    ui().openModal({
      title: '开始转写此视频',
      wide: false,
      body: `
        <div class="field"><label>视频文件</label><div class="text-muted" style="font-size:.82rem;word-break:break-all">${ui().esc(filePath)}</div></div>
        <div class="field"><label>关联科目</label><select id="qt-subject">${SUBJECTS.map((x) => `<option value="${x}" ${libBatch.subject === x ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
        <div class="field"><label>章节/主题（选填）</label><input type="text" id="qt-chapter" placeholder="例如：二叉树的遍历" /></div>
        <div class="field"><label>转写后自动生成笔记方式</label>
          <select id="qt-sum"><option value="local">本地离线整理（离线免费）</option><option value="ai">本地模型接口/AI 总结（按设置）</option><option value="none">仅转写逐字稿</option></select>
        </div>
      `,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="qt-ok">加入转写队列</button>`,
      onMount(root) {
        root.querySelector('#qt-ok').addEventListener('click', async () => {
          try {
            const created = await api().createVideoNote({
              videoPath: filePath, subject: root.querySelector('#qt-subject').value,
              chapter: root.querySelector('#qt-chapter').value.trim(),
              modelSize: libBatch.modelSize || undefined,
              autoSummary: root.querySelector('#qt-sum').value, startNow: true,
            });
            ui().closeModal();
            ui().toast('已加入转写队列', `《${created.title}》正在后台排队/转写中，可离开页面，完成会通知你。`, 'green', 4500);
            await openDetail(created.id);
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  /* ================= 选中文字插入笔记浮标 ================= */
  function removeFloatingInsertBtn() {
    const b = document.getElementById('vn3-float-insert');
    if (b) b.remove();
    pendingInsert = null;
  }

  function setupSelectionInsertListener() {
    document.addEventListener('mouseup', (e) => {
      if (App.state.page !== 'videos' || view !== 'detail') { removeFloatingInsertBtn(); return; }
      const segList = document.getElementById('vn3-seg-list');
      if (!segList) return;
      setTimeout(() => {
        if (e.target && e.target.id === 'vn3-float-insert') return;
        const sel = window.getSelection();
        const txt = sel ? String(sel.toString() || '').trim() : '';
        if (!sel || sel.rangeCount === 0 || txt.length < 2 || !segList.contains(sel.anchorNode)) { removeFloatingInsertBtn(); return; }
        let row = null;
        let node = sel.anchorNode;
        while (node && node !== segList) {
          if (node.nodeType === 1 && node.classList && node.classList.contains('seg-row')) { row = node; break; }
          node = node.parentNode;
        }
        const startSec = row ? Number(row.getAttribute('data-seg-start') || 0) : 0;
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        removeFloatingInsertBtn();
        pendingInsert = { text: txt, start: startSec };
        const btn = document.createElement('button');
        btn.id = 'vn3-float-insert';
        btn.className = 'float-insert-btn';
        btn.textContent = '📌 插入到笔记（带时间戳）';
        btn.style.left = Math.max(12, Math.min(window.innerWidth - 210, rect.left + 20)) + 'px';
        btn.style.top = Math.max(64, rect.top - 42) + 'px';
        btn.addEventListener('mousedown', (ev) => ev.preventDefault()); // 防止点击按钮导致选区丢失
        btn.addEventListener('click', async (ev) => {
          ev.preventDefault();
          await insertSelectionToNote(pendingInsert);
          removeFloatingInsertBtn();
        });
        document.body.appendChild(btn);
      }, 15);
    });
    document.addEventListener('mousedown', (e) => {
      if (e.target && e.target.id === 'vn3-float-insert') return;
      // 点击别处收起浮标
      setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || !sel.toString().trim()) removeFloatingInsertBtn();
      }, 20);
    });
  }

  async function insertSelectionToNote(item) {
    if (!item || !curNote) return;
    const line = `- [${fmtTs(item.start)}] ${item.text.replace(/\s+/g, ' ').trim()}`;
    let md = curNote.note_markdown || '';
    // 优先插入到「要点提纲」章节末尾
    const re = /(##[^\n]*要点提纲[^\n]*\n[\s\S]*?)(?=\n##\s|$)/;
    if (re.test(md)) {
      md = md.replace(re, (_m, blk) => blk.trimEnd() + '\n' + line + '\n\n');
    } else {
      md = md.trimEnd() + `\n\n${line}\n`;
    }
    curNote = await api().updateVideoNote(curNote.id, { noteMarkdown: md });
    detailTab = 'note';
    editMode = false;
    renderDetail();
    ui().toast('已插入到笔记', '已带时间点加入笔记，点击时间戳可回放核对。', 'green', 2800);
  }

  async function copyText(text, msg) {
    try { await navigator.clipboard.writeText(text); ui().toast(msg || '已复制', '', 'green'); }
    catch (_) { ui().toast('复制失败，请手动选择复制', '', 'red'); }
  }

  /* ================= 事件委托绑定（仅绑定一次） ================= */
  function bindOnce() {
    if (App.state._vn3Bound) {
      setupSelectionInsertListenerOnce();
      return;
    }
    App.state._vn3Bound = true;
    setupSelectionInsertListenerOnce();

    const root = document.getElementById('page-content');
    let debounceTimer = null;

    root.addEventListener('click', async (e) => {
      if (App.state.page !== 'videos') return;

      // 时间点点击跳转播放（最高优先级）
      const tsChip = e.target.closest('[data-seek-sec]');
      if (tsChip) { e.preventDefault(); seekVideoTo(Number(tsChip.getAttribute('data-seek-sec'))); return; }

      // 主页三 Tab 切换
      const ht = e.target.closest('[data-vn3-hometab]');
      if (ht) {
        homeTab = ht.getAttribute('data-vn3-hometab');
        if (homeTab === 'local') await loadLibraryList();
        if (homeTab === 'online') { notes = await api().listVideoNotes({}); onlineState.ytdlp = await api().videoOnlineYtdlpStatus(); }
        if (homeTab === 'library') await loadNotesList();
        renderHome();
        return;
      }

      // 打开笔记
      const openBtn = e.target.closest('[data-vn3-open-note]');
      if (openBtn) { await openDetail(openBtn.getAttribute('data-vn3-open-note')); return; }
      const libNoteBtn = e.target.closest('[data-vn3-card]');
      if (libNoteBtn && !e.target.closest('button')) { await openDetail(libNoteBtn.getAttribute('data-vn3-card')); return; }

      // 快速导出（笔记库卡片按钮）
      const qExp = e.target.closest('[data-vn3-export-quick]');
      if (qExp) {
        try {
          const r = await api().exportVideoNote(qExp.getAttribute('data-id'), qExp.getAttribute('data-vn3-export-quick'));
          if (!r.canceled) ui().toast('导出成功', r.path, 'green', 5000);
        } catch (err) { ui().handleErr(err); }
        return;
      }

      // 本地文件转写按钮 / 删除标签 / 在线取消重试
      const lp = e.target.closest('[data-lib-play]');
      if (lp) { openQuickTranscribeForPath(lp.getAttribute('data-lib-play')); return; }

      const delTag = e.target.closest('[data-vn3-del-tag]');
      if (delTag && curNote) {
        const t = delTag.getAttribute('data-vn3-del-tag');
        curNote = await api().updateVideoNote(curNote.id, { tags: (curNote.tags || []).filter((x) => x !== t) });
        renderDetail();
        return;
      }

      const olCancel = e.target.closest('[data-vn3-online-cancel]');
      if (olCancel) {
        await api().videoOnlineCancel(olCancel.getAttribute('data-vn3-online-cancel'));
        ui().toast('已取消下载', '', 'amber');
        if (view === 'home') renderHome(); else renderDetail();
        return;
      }
      const olRetry = e.target.closest('[data-vn3-online-retry]');
      if (olRetry) {
        try {
          await api().videoOnlineRetry(olRetry.getAttribute('data-vn3-online-retry'));
          ui().toast('已重新加入下载队列（断点续传）', '', 'green');
          if (view === 'home') renderHome(); else renderDetail();
        } catch (err) { ui().handleErr(err); }
        return;
      }

      // 文件夹移除按钮
      const rmF = e.target.closest('[data-vn3-remove-folder]');
      if (rmF) {
        const fid = rmF.getAttribute('data-vn3-remove-folder');
        const ok = await ui().confirmDialog({
          title: '移除该扫描/监听目录？',
          message: '将停止对该目录的监听并从「已添加目录」中移除。',
          detail: '可选择是否同时从下方列表里移除来自该目录的条目（绝不会删除你磁盘上的视频文件）。',
          confirmText: '仅移除目录记录',
        });
        if (ok) {
          await api().videoRemoveFolder({ folderId: fid, alsoRemoveFiles: false });
        } else {
          const ok2 = await ui().confirmDialog({ title: '同时从列表移除文件条目？', message: '连同该目录下的文件一起从列表中移除（磁盘文件保持不动）？', confirmText: '移除目录并清理列表', danger: false });
          if (!ok2) return;
          await api().videoRemoveFolder({ folderId: fid, alsoRemoveFiles: true });
        }
        await loadLibraryList();
        renderHome();
        return;
      }

      // 详情页文稿点击跳播放
      const segRow = e.target.closest('.seg-row[data-seg-start]');
      if (segRow && !e.target.closest('[data-vn3-act]')) {
        seekVideoTo(Number(segRow.getAttribute('data-seg-start') || 0));
        return;
      }

      // 详情页内部 Tab（笔记 / 全文转录 / 字幕）
      const dt = e.target.closest('[data-vn3-dtab]');
      if (dt) {
        if (editMode && detailTab === 'note') await flushDraftSave();
        detailTab = dt.getAttribute('data-vn3-dtab');
        App.state.vnTab = detailTab;
        editMode = false;
        renderDetail();
        return;
      }

      // 带 data-vn3-act 的通用动作
      const actEl = e.target.closest('[data-vn3-act]');
      if (actEl) {
        const act = actEl.getAttribute('data-vn3-act');
        try { await handleAction(act, actEl); } catch (err) { ui().handleErr(err); }
      }
    });

    root.addEventListener('change', async (e) => {
      if (App.state.page !== 'videos') return;
      const id = e.target.id;

      // 本地库勾选与设置
      if (e.target.hasAttribute('data-lib-check')) {
        const p = e.target.getAttribute('data-lib-check');
        if (e.target.checked) libSelected.add(p); else libSelected.delete(p);
        const cnt = document.getElementById('lib-sel-count');
        if (cnt) cnt.textContent = libSelected.size;
        return;
      }
      if (id === 'lib-check-all') {
        libSelected.clear();
        if (e.target.checked) (libData.items || []).filter((x) => !x.missing).forEach((x) => libSelected.add(x.path));
        const rows = document.getElementById('lib-scan-rows');
        if (rows) rows.innerHTML = renderLocalTableInner();
        const cnt = document.getElementById('lib-sel-count');
        if (cnt) cnt.textContent = libSelected.size;
        return;
      }
      if (id === 'lib-recursive') { libFilter.recursive = e.target.checked; return; }
      if (id === 'lib-watch-default') { libFilter.watchEnabled = e.target.checked; return; }
      if (id === 'lib-group') { libFilter.groupBy = e.target.value; await refreshLibOnly(); return; }
      if (id === 'lib-status') { libFilter.statusFilter = e.target.value; await refreshLibOnly(); return; }
      if (id === 'lib-batch-subject') { libBatch.subject = e.target.value; return; }
      if (id === 'lib-batch-model') { libBatch.modelSize = e.target.value; return; }
      if (id === 'lib-batch-sum') { libBatch.autoSummary = e.target.value; return; }

      if (e.target.hasAttribute('data-vn3-folder-rec') || e.target.hasAttribute('data-vn3-folder-watch')) {
        const fid = e.target.getAttribute('data-vn3-folder-rec') || e.target.getAttribute('data-vn3-folder-watch');
        const f = watchedFolders.find((x) => x.id === fid);
        if (f) {
          const patch = {};
          if (e.target.hasAttribute('data-vn3-folder-rec')) patch.recursive = e.target.checked;
          else { patch.watchEnabled = e.target.checked; ui().toast(e.target.checked ? '已开启文件夹监听' : '已关闭文件夹监听', e.target.checked ? '新放入该目录的视频会自动出现在列表中，但不会自动开始转录。' : '', 'green', 3500); }
          await api().videoUpdateFolderSetting({ folderId: fid, ...patch });
          await loadLibraryList();
          renderHome();
        }
        return;
      }

      // 笔记库筛选
      if (id === 'nl-subject') { filters.subject = e.target.value; await renderLibraryFilterOnly(); return; }
      if (id === 'nl-tag') { filters.tag = e.target.value; await renderLibraryFilterOnly(); return; }
      if (id === 'nl-folder') { filters.folder = e.target.value; await renderLibraryFilterOnly(); return; }
      if (id === 'nl-from') { filters.dateFrom = e.target.value; await renderLibraryFilterOnly(); return; }
      if (id === 'nl-to') { filters.dateTo = e.target.value; await renderLibraryFilterOnly(); return; }
      if (id === 'nl-trash') {
        filters.trash = e.target.checked;
        notes = await api().listVideoNotes(filters.trash ? { trash: true } : {});
        renderHome();
        return;
      }

      // 详情页信息修改自动保存
      if (id === 'vn3-subject-sel' && curNote) {
        curNote = await api().updateVideoNote(curNote.id, { subject: e.target.value });
        ui().toast('科目已更新', e.target.value, 'green', 2000);
        return;
      }
      if (id === 'vn3-speed-sel' && videoEl) { videoEl.playbackRate = Number(e.target.value); return; }
      if (id === 'vn3-follow-chk') { followScroll = e.target.checked; return; }
      if (id === 'vn3-only-key') { onlyKeyPoints = e.target.checked; renderRightBodyOnly(); return; }
      if (id === 'vn3-session-date') {
        sessionsDate = e.target.value;
        todaySessions = await api().videoStudySessions(sessionsDate);
        renderDetail();
        return;
      }
      if (id === 'vn3-session-sel' && curNote) {
        curNote = await api().updateVideoNote(curNote.id, { studySessionId: e.target.value || null });
        ui().toast('学习区块关联已保存', e.target.value ? '已关联所选学习记录' : '已取消关联', 'green', 2000);
        return;
      }
      if (id === 'vn3-off-key') return;
    });

    root.addEventListener('input', (e) => {
      if (App.state.page !== 'videos') return;
      const id = e.target.id;
      clearTimeout(debounceTimer);

      if (id === 'lib-kw') {
        libFilter.keyword = e.target.value;
        debounceTimer = setTimeout(refreshLibOnly, 250);
        return;
      }
      if (id === 'nl-kw') {
        filters.keyword = e.target.value;
        debounceTimer = setTimeout(renderLibraryFilterOnly, 220);
        return;
      }
      if (id === 'vn3-title-inp' || id === 'vn3-chapter-inp') {
        debounceTimer = setTimeout(async () => {
          if (!curNote) return;
          const patch = id === 'vn3-title-inp' ? { title: document.getElementById('vn3-title-inp')?.value || curNote.title } : { chapter: document.getElementById('vn3-chapter-inp')?.value || '' };
          curNote = await api().updateVideoNote(curNote.id, patch);
          ui().toast('已保存修改', '', 'green', 1400);
        }, 900);
        return;
      }
      if (id === 'vn3-folder-inp') {
        debounceTimer = setTimeout(async () => {
          if (!curNote) return;
          curNote = await api().updateVideoNote(curNote.id, { folderName: document.getElementById('vn3-folder-inp')?.value || '' });
        }, 900);
        return;
      }
      if (id === 'vn3-seg-kw') {
        transcriptKeyword = e.target.value;
        debounceTimer = setTimeout(() => {
          renderRightBodyOnly();
          const inp = document.getElementById('vn3-seg-kw');
          if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
        }, 220);
        return;
      }
      if (id === 'vn3-md-editor') { scheduleAutoSave(); return; }
    });

    root.addEventListener('keydown', async (e) => {
      if (App.state.page !== 'videos') return;
      if (e.target.id === 'vn3-tag-inp' && e.key === 'Enter') {
        e.preventDefault();
        const v = e.target.value.trim();
        if (v && curNote) {
          const tags = [...new Set([...(curNote.tags || []), ...v.split(/[,，]/).map((s) => s.trim()).filter(Boolean)])];
          curNote = await api().updateVideoNote(curNote.id, { tags });
          renderDetail();
        }
        return;
      }
      if (e.target.id === 'vn3-md-editor' && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        await flushDraftSave();
        ui().toast('已手动保存', '', 'green', 1500);
      }
    });
  }

  function setupSelectionInsertListenerOnce() {
    if (App.state._vn3SelBound) return;
    App.state._vn3SelBound = true;
    setupSelectionInsertListener();
  }

  async function refreshLibOnly() {
    libData = await api().videoLibraryList(libFilter);
    watchedFolders = libData.folders || watchedFolders;
    const rows = document.getElementById('lib-scan-rows');
    if (rows) rows.innerHTML = renderLocalTableInner();
  }

  async function renderLibraryFilterOnly() {
    const tb = document.getElementById('vn3-home-tab-body');
    if (tb && homeTab === 'library') {
      const kw = document.activeElement && document.activeElement.id === 'nl-kw' ? document.activeElement.value : null;
      tb.innerHTML = renderLibraryTab();
      if (kw !== null) {
        const inp = document.getElementById('nl-kw');
        if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
      }
    }
  }

  /* ================= 动作处理 ================= */
  async function handleAction(act, el) {
    switch (act) {
      case 'back-home': await goHome('library'); break;
      case 'paste-new-note': openPasteNewNoteModal(); break;
      case 'open-templates': openTemplatesModal(); break;
      case 'open-components': openComponentsAndModelsModal(); break;
      case 'open-ai': openAISettingsModal(); break;

      // 本地扫描与批量
      case 'pick-folder-scan': {
        const r = await api().pickVideoFolder();
        if (r.canceled || !r.path) return;
        ui().toast('正在扫描文件夹…', r.path, 'accent', 3000);
        libData = await api().videoScanFolder({ folderPath: r.path, recursive: libFilter.recursive, watchEnabled: libFilter.watchEnabled, filter: libFilter });
        watchedFolders = libData.folders || [];
        renderHome();
        ui().toast('目录扫描完成', `发现 ${libData.foundCount} 个视频（新增 ${libData.newCount} 个）。时长与缩略图正在后台补齐。`, 'green', 4500);
        break;
      }
      case 'pick-files-add': {
        const r = await api().pickVideoFiles();
        if (r.canceled || !r.paths) return;
        await api().videoLibraryAddFiles(r.paths);
        await refreshLibOnly();
        ui().toast('已加入列表', `添加了 ${r.paths.length} 个视频文件`, 'green');
        break;
      }
      case 'lib-refresh': await refreshLibOnly(); ui().toast('列表已刷新', '', 'green', 1500); break;
      case 'lib-clear-sel': libSelected.clear(); renderHome(); break;
      case 'lib-batch-submit': {
        const paths = [...libSelected];
        if (!paths.length) { ui().toast('请先勾选要转写的视频', '可点击表头复选框全选。', 'amber'); return; }
        const r = await api().videoBatchTranscribe({ paths, ...libBatch });
        libSelected.clear();
        ui().toast(`已将 ${r.count} 个视频加入转写队列`, r.errors.length ? `部分跳过：${r.errors.slice(0, 2).join('；')}` : '任务在后台运行，完成后会发系统通知提醒你。', 'green', 6000);
        await loadLibraryList();
        renderHome();
        break;
      }
      case 'show-all-seg': showAllSegments = true; renderRightBodyOnly(); break;

      // 在线下载
      case 'ol-install-ytdlp':
        onlineState.installing = true;
        renderHome();
        await api().videoOnlineInstallYtdlp();
        break;
      case 'ol-parse': {
        onlineState.url = document.getElementById('ol-url')?.value || onlineState.url;
        onlineState.error = '';
        onlineState.parsing = true;
        renderHome();
        try {
          onlineState.parsed = await api().videoOnlineParse(onlineState.url);
          onlineState.quality = (onlineState.parsed.options && onlineState.parsed.options[0] && onlineState.parsed.options[0].id) || 'low_video';
        } catch (e) {
          onlineState.parsed = null;
          onlineState.error = e.message;
          if (/尚未安装/.test(e.message)) { onlineState.ytdlp = { installed: false }; }
        } finally {
          onlineState.parsing = false;
          renderHome();
        }
        break;
      }
      case 'ol-start-download': {
        const url = onlineState.url;
        try {
          await api().videoOnlineDownload({
            url, quality: document.getElementById('ol-quality')?.value || onlineState.quality,
            subject: document.getElementById('ol-subject')?.value || '408',
            title: onlineState.parsed ? onlineState.parsed.title : '',
            autoSummary: document.getElementById('ol-auto-summary')?.value || 'local',
            autoTranscribe: !!document.getElementById('ol-auto-transcribe')?.checked,
            autoClean: !!document.getElementById('ol-auto-clean')?.checked,
          });
          await loadNotesList();
          renderHome();
          ui().toast('已加入下载队列', '下载进度、速度与剩余时间会实时显示，下载完成后自动进入转写队列。', 'green', 4500);
        } catch (e) { ui().handleErr(e); }
        break;
      }
      case 'ol-open-dl-dir': await api().openVideoDownloadsDir(); break;

      // 笔记库操作
      case 'trash-note': {
        const id = el.getAttribute('data-id');
        const ok = await ui().confirmDialog({ title: '删除（移入回收站）？', message: '笔记会先移入回收站，可在「笔记库 → 查看回收站」中还原，不会删除你的原始视频文件。', confirmText: '移入回收站', danger: true });
        if (!ok) return;
        await api().softDeleteVideoNote(id);
        notes = await api().listVideoNotes({});
        renderHome();
        ui().toast('已移入回收站', '', 'amber');
        break;
      }
      case 'restore-note':
        await api().restoreVideoNote(el.getAttribute('data-id'));
        notes = await api().listVideoNotes({ trash: true });
        renderHome();
        ui().toast('已还原到笔记库', '', 'green');
        break;
      case 'purge-note': {
        const id = el.getAttribute('data-id');
        const ok = await ui().confirmDialog({ title: '彻底删除这条笔记？', message: '此操作不可恢复，将从本地数据库永久删除该笔记与逐字稿（不动原始视频文件）。', requireCheck: '我确认彻底删除这条笔记且无法恢复', confirmText: '永久删除', danger: true });
        if (!ok) return;
        await api().purgeVideoNote(id);
        notes = await api().listVideoNotes({ trash: true });
        renderHome();
        ui().toast('已永久删除', '', 'red');
        break;
      }
      case 'empty-trash': {
        const ok = await ui().confirmDialog({ title: '清空回收站？', message: '回收站中的所有笔记将被永久删除且不可恢复。', requireCheck: '确认清空回收站', confirmText: '清空回收站', danger: true });
        if (!ok) return;
        await api().emptyVideoTrash();
        notes = await api().listVideoNotes({ trash: true });
        renderHome();
        break;
      }
      case 'rename-note': {
        const id = el.getAttribute('data-id');
        const n = notes.find((x) => x.id === id);
        if (!n) return;
        ui().openModal({
          title: '重命名笔记',
          body: `<input type="text" id="rn-val" value="${ui().esc(n.title)}" style="width:100%" />`,
          footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="rn-ok">保存名称</button>`,
          onMount(r) {
            r.querySelector('#rn-ok').addEventListener('click', async () => {
              const v = r.querySelector('#rn-val').value.trim();
              if (!v) return;
              await api().updateVideoNote(id, { title: v });
              await loadNotesList();
              ui().closeModal();
              renderHome();
            });
          },
        });
        break;
      }

      // 详情页动作
      case 'export-format': {
        const fmt = document.getElementById('vn3-export-fmt')?.value || 'md';
        await flushDraftSave();
        const r = await api().exportVideoNote(curNote.id, fmt, true);
        if (!r.canceled) ui().toast('导出成功', r.path, 'green', 5500);
        break;
      }
      case 'delete-note': {
        await flushDraftSave();
        const ok = await ui().confirmDialog({ title: '删除此视频笔记？', message: `《${curNote.title}》将移入回收站（可在笔记库回收站还原）。`, detail: '不会删除你电脑上的原始视频文件。', confirmText: '移入回收站', danger: true });
        if (!ok) return;
        await api().softDeleteVideoNote(curNote.id);
        App.state.vnSelectedId = null;
        await goHome('library');
        ui().toast('已移入回收站', '', 'amber');
        break;
      }
      case 'export-srt-direct': {
        const r = await api().exportVideoNote(curNote.id, 'srt');
        if (!r.canceled) ui().toast('字幕已导出', r.path, 'green');
        break;
      }
      case 'player-fullscreen': {
        const wrap = document.getElementById('vn3-player-wrap');
        if (wrap && wrap.requestFullscreen) wrap.requestFullscreen().catch(() => {});
        break;
      }
      case 'toggle-preview':
        ui().toast('正在后台生成流畅预览 MP4', '转码期间原视频不受影响，生成完成后会自动为你加载预览版。', 'accent', 4000);
        await api().buildVideoPreview(curNote.id);
        break;
      case 'run-note-summary': await startSummaryFlow(); break;
      case 'stop-summary':
        await api().stopVideoSummary(curNote.id);
        ui().toast('已请求停止生成', '正在保留已生成内容…', 'amber');
        break;
      case 'resume-ai-checkpoint': {
        const mode = document.getElementById('vn3-engine-sel')?.value || 'cloud_ai';
        if (mode === 'local_rule') { ui().toast('本地离线整理无需断点续生成，直接点「生成笔记」即可', '', 'accent'); return; }
        const s = App.state.settings || {};
        const baseUrl = mode === 'local_llm' ? s.local_llm_base_url : s.ai_base_url;
        const isLocalUrl = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/i.test(baseUrl || '');
        let confirmed = isLocalUrl;
        if (!isLocalUrl) {
          confirmed = await ui().confirmDialog({ title: '继续生成并发送至云端接口？', message: '将从上次已完成的段落继续（已完成的段落不会重复请求、不会重复扣费），未完成的段落会发送给模型接口。', confirmText: '确认继续' });
        }
        if (!confirmed) return;
        await runStreamingJob({ mode, confirmed, templateId: document.getElementById('vn3-tpl-sel')?.value || '', resumeFromCheckpoint: true });
        break;
      }
      case 'regen-section': {
        const heading = document.getElementById('vn3-sec-sel')?.value || '';
        if (!heading) { ui().toast('请先在下拉框选择一个要重生成的章节', '', 'amber'); return; }
        const mode = document.getElementById('vn3-engine-sel')?.value || 'local_rule';
        if (mode === 'local_rule') { ui().toast('本地离线整理仅支持整篇整理；单章节重生成请使用本地模型接口或云端 AI', '', 'amber', 4500); return; }
        const s = App.state.settings || {};
        const baseUrl = mode === 'local_llm' ? s.local_llm_base_url : s.ai_base_url;
        const isLocalUrl = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/i.test(baseUrl || '');
        let confirmed = isLocalUrl;
        if (!isLocalUrl) {
          confirmed = await ui().confirmDialog({ title: '重新生成此章节（需发送相关文稿到云端）？', message: `目标章节：${heading}\n只会发送与该章节相关的时间区间文稿片段，生成成功后局部替换该章节，其它章节保持不变。`, confirmText: '确认并重新生成此章节' });
        }
        if (!confirmed) return;
        await runStreamingJob({ mode, confirmed, templateId: document.getElementById('vn3-tpl-sel')?.value || '', sectionHeading: heading });
        break;
      }
      case 'toggle-md-edit':
        if (editMode) { await flushDraftSave(); editMode = false; renderRightBodyOnly(); renderDetail(); }
        else { editMode = true; renderRightBodyOnly(); document.getElementById('vn3-md-editor')?.focus(); }
        break;
      case 'copy-md': await copyText(curNote.note_markdown || '', '笔记全文已复制'); break;
      case 'copy-prompt': {
        const pack = await api().videoPromptPack(curNote.id);
        await copyText(pack, '提示词包已复制到剪贴板');
        ui().toast('使用方法', '去 DeepSeek / 豆包 / Kimi 网页粘贴发送，得到笔记后点「粘贴 AI 结果」归档回来。', 'accent', 6000);
        break;
      }
      case 'paste-external': openPasteExternalModal(); break;
      case 'paste-transcript': openPasteTranscriptModal(); break;
      case 'toggle-seg-edit': openTranscriptEditorModal(); break;

      // 转写队列控制
      case 'pause-transcribe':
        await api().pauseVideoTask(curNote.id);
        ui().toast('正在暂停转写', '已识别的片段会保留在数据库中，稍后可从断点继续。', 'amber', 3500);
        break;
      case 'resume-transcribe':
        try {
          await api().resumeVideoTask(curNote.id);
          curNote = await api().getVideoNote(curNote.id);
          renderDetail();
          ui().toast('已从断点继续转写', '之前识别的片段已保留，不会重头再来。', 'green');
        } catch (e) { ui().handleErr(e); }
        break;
      case 'cancel-transcribe': await api().cancelVideoTask(curNote.id); ui().toast('已请求取消', '', 'amber'); break;
      case 'start-fresh-transcribe': {
        const hasSegs = (curNote.segments || []).length > 0;
        if (hasSegs) {
          const ok = await ui().confirmDialog({ title: '从头重新转写？', message: '将清空当前逐字稿片段并从头重新识别（已生成的笔记 Markdown 会保留）。如只想接着上次进度学，请点「继续转写（断点）」。', confirmText: '从头重转' });
          if (!ok) return;
        }
        await api().startVideoTranscribeOpts(curNote.id, { forceFresh: true, resume: false });
        curNote = await api().getVideoNote(curNote.id);
        renderDetail();
        ui().toast('已开始转写', '', 'green');
        break;
      }
      case 'online-cancel':
        await api().videoOnlineCancel(curNote.id);
        ui().toast('已取消下载', '', 'amber');
        break;
      case 'reveal-file': {
        const msg = await api().revealVideoFile(curNote.id);
        if (msg) ui().toast('文件不在原位置', msg, 'amber');
        break;
      }

      // 考研集成
      case 'add-note-duration': {
        const sid = document.getElementById('vn3-session-sel')?.value || curNote.study_session_id;
        if (!sid) { ui().toast('请先选择一个学习区块再计入', '可在上方下拉框选择今天的某个学习时段（如 16:00 408）。', 'amber'); return; }
        ui().openModal({
          title: '把看课/整理笔记时长计入学习记录',
          body: `
            <p style="font-size:.86rem;color:var(--muted)">将把指定分钟的时长累加到所选学习区块的「实际学习时长」中（计入统计页今日/本周学习时长，标记为手动补录调整）。</p>
            <div class="field mt-12"><label>计入分钟数</label><input type="number" id="add-min-inp" value="30" min="1" max="600" /></div>
          `,
          footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="add-min-ok">确认计入</button>`,
          onMount(r) {
            r.querySelector('#add-min-ok').addEventListener('click', async () => {
              try {
                const mins = Number(r.querySelector('#add-min-inp').value);
                await api().videoAddDurationToSession({ id: curNote.id, minutes: mins, sessionId: sid });
                todaySessions = await api().videoStudySessions(sessionsDate);
                ui().closeModal();
                renderDetail();
                ui().toast(`已计入 ${Math.round(mins)} 分钟学习时长`, '可在「统计分析」页查看今日学习时长变化。', 'green');
              } catch (e) { ui().handleErr(e); }
            });
          },
        });
        break;
      }
      case 'push-mistakes': {
        const ok = await ui().confirmDialog({
          title: '把笔记中的自测题导入错题/复习清单？',
          message: '程序会自动提取本篇笔记「待复习问题/自测题」小节的题目（编号列表），为每道题创建一条错题本复习记录，按 1-3-7 天间隔提醒你复习。',
          confirmText: '确认导入错题本',
        });
        if (!ok) return;
        try {
          const r = await api().videoQuestionsToMistakes(curNote.id);
          ui().toast(`已成功导入 ${r.count} 道自测题到错题本`, '到左侧「错题本」可查看与按间隔复习。', 'green', 6000, { label: '去错题本查看', onClick: () => window.switchPage('mistakes') });
        } catch (e) { ui().handleErr(e); }
        break;
      }
      default: break;
    }
  }

  App.pages.videos = { mount, handleEvent, renderMarkdown };
})();
