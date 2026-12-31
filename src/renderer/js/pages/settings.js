'use strict';
/* 设置页：每日时间表（双模板） / 提醒与免打扰 / 外观与目标 / 系统与自启 / 数据与备份 / 关于 */

window.App = window.App || {};
App.pages = App.pages || {};

(function () {
  const ui = () => App.ui;
  const api = () => App.api;

  const TABS = [
    ['schedule', '每日时间表'],
    ['remind', '提醒与免打扰'],
    ['appearance', '外观与目标'],
    ['system', '系统与自启'],
    ['update', '软件更新'],
    ['backup', '数据与备份'],
    ['about', '关于与说明'],
  ];

  function getTab() { return App.state.settingsTab || 'schedule'; }

  async function mount(container) {
    App.state.settingsTab = getTab();
    await App.refreshAll(false);
    await renderCurrent(container || document.getElementById('page-content'));
  }

  async function renderCurrent(container) {
    const target = container || document.getElementById('page-content');
    const tab = getTab();
    if (tab === 'schedule') await renderSchedule(target);
    else if (tab === 'remind') renderRemind(target);
    else if (tab === 'appearance') renderAppearance(target);
    else if (tab === 'system') renderSystem(target);
    else if (tab === 'update') await renderUpdate(target);
    else if (tab === 'backup') await renderBackup(target);
    else renderAbout(target);
    bindOnce();
  }

  function headerTabsHtml() {
    const cur = getTab();
    return `
      <div class="flex space-between mb-16 flex-wrap">
        <div class="tabs">
          ${TABS.map(([k, label]) => `<button class="tab-btn ${cur === k ? 'active' : ''}" data-setting-tab="${k}">${label}</button>`).join('')}
        </div>
        <span class="text-muted" id="auto-save-tip" style="font-size:0.82rem">设置修改即时自动保存 ✓</span>
      </div>
    `;
  }

  function renderShell(container, innerHtml) {
    container.innerHTML = headerTabsHtml() + `<div id="settings-tab-body">${innerHtml}</div>`;
  }

  function flashSaved() {
    const tip = document.getElementById('auto-save-tip');
    if (!tip) return;
    tip.textContent = '✓ 已自动保存 ' + new Date().toTimeString().slice(0, 8);
    tip.className = 'text-green';
  }

  async function patchSettings(patch) {
    try {
      const next = await api().updateSettings(patch);
      App.state.settings = next;
      App.applyTheme(next.theme);
      App.applyFontScale(next.font_scale);
      flashSaved();
    } catch (e) { ui().handleErr(e); }
  }

  /* ================= 1. 每日时间表 ================= */
  async function renderSchedule(container, overrideBlocks = null) {
    const tpl = App.state.scheduleTemplate || 'weekday';
    const blocks = overrideBlocks || await api().listBlocks(tpl);
    App.state.scheduleBlocks = blocks;
    const expanded = App.state.expandedBlocks || (App.state.expandedBlocks = new Set());

    const inner = `
      <div class="alert alert-info">
        <strong>模板生效规则：</strong>修改模板后，<strong>明天及以后</strong>会自动按新模板生成，<strong>绝不影响历史记录</strong>；今天已经生成的区块默认保持不变。若想今天也立即应用新配置，点击「立即同步到今日未开始区块」（仅影响尚未开始、未计时、未补录的区块）。
      </div>

      <div class="card">
        <div class="flex space-between flex-wrap">
          <div class="tabs">
            <button class="tab-btn ${tpl === 'weekday' ? 'active' : ''}" data-tpl-tab="weekday">工作日模板（周一至周五）</button>
            <button class="tab-btn ${tpl === 'weekend' ? 'active' : ''}" data-tpl-tab="weekend">周末模板（周六、周日）</button>
          </div>
          <div class="action-row">
            <button class="btn btn-sm btn-primary" id="sch-add-block">＋ 新增区块</button>
            <button class="btn btn-sm btn-outline" id="sch-sync-today">立即同步到今日未开始区块</button>
            <button class="btn btn-sm btn-outline" id="sch-copy-other">将${tpl === 'weekday' ? '工作日' : '周末'}模板复制到${tpl === 'weekday' ? '周末' : '工作日'}</button>
            <button class="btn btn-sm btn-danger-outline" id="sch-reset-tpl">恢复本模板默认</button>
          </div>
        </div>
      </div>

      ${blocks.map((b) => renderBlockEditorCard(b, expanded.has(b.id) || b._isNew)).join('')}

      <datalist id="schedule-subject-list">
        ${App.subjectPresets.map((s) => `<option value="${ui().esc(s)}">`).join('')}
      </datalist>
    `;
    renderShell(container, inner);
    bindBlockEditorEvents();
  }

  function renderBlockEditorCard(b, isOpen) {
    const stepsText = (b.steps || []).join('\n');
    const ruleRows = b.reminders.map((r, i) => ui().renderRuleRowHtml(r, i)).join('');
    return `
      <div class="card blk-card" data-blk-card="${ui().esc(b.id)}" style="${!b.enabled ? 'opacity:0.68' : ''}">
        <div class="blk-summary">
          <div class="tl-bar" style="background:${ui().esc(b.color || '#6366f1')};height:40px;min-height:40px;width:5px"></div>
          <div class="blk-summary-main">
            <div class="blk-summary-title">
              <span>${ui().esc(b.start_time)} – ${ui().esc(b.planned_end || '之后')}</span>
              <span>· ${ui().esc(b.name)}</span>
              <span class="pill pill-muted">${ui().esc(b.subject)}</span>
              ${b.category === 'final' ? '<span class="pill pill-amber">阶段性 · 结束后可停用</span>' : ''}
              ${!b.enabled ? '<span class="pill pill-red">已停用</span>' : ''}
            </div>
            <div class="blk-summary-sub">
              计划 ${b.plan_minutes ? b.plan_minutes + ' 分钟' : '开放（不限时）'} · ${ui().categoryLabel(b.category)} · ${(b.steps || []).length} 个任务步骤 · ${(b.reminders || []).length} 条分段提醒
            </div>
          </div>
          <div class="action-row">
            <button class="btn btn-sm btn-ghost" data-blk-move="up" data-blk-id="${ui().esc(b.id)}" title="上移">↑</button>
            <button class="btn btn-sm btn-ghost" data-blk-move="down" data-blk-id="${ui().esc(b.id)}" title="下移">↓</button>
            <button class="btn btn-sm btn-outline" data-blk-toggle="${ui().esc(b.id)}">${isOpen ? '收起' : '编辑区块'}</button>
            <button class="btn btn-sm btn-danger-outline" data-blk-del="${ui().esc(b.id)}">删除</button>
          </div>
        </div>

        <div class="mt-12" data-blk-editor="${ui().esc(b.id)}" style="display:${isOpen ? 'block' : 'none'};border-top:1px solid var(--border);padding-top:14px">
          <input type="hidden" data-f="id" value="${ui().esc(b.id)}" />
          <div class="form-row-3">
            <div class="field"><label>区块名称 *</label><input type="text" data-f="name" value="${ui().esc(b.name)}" /></div>
            <div class="field"><label>开始时间</label><input type="time" data-f="start_time" value="${ui().esc(b.start_time)}" /></div>
            <div class="field"><label>计划时长（分钟，留空为开放）</label><input type="number" min="1" max="1440" data-f="plan_minutes" value="${b.plan_minutes ?? ''}" placeholder="如 120，自由区块可留空" /></div>
          </div>
          <div class="form-row">
            <div class="field"><label>科目</label><input type="text" list="schedule-subject-list" data-f="subject" value="${ui().esc(b.subject)}" /></div>
            <div class="field">
              <label>统计归类</label>
              <select data-f="category">
                <option value="exam" ${b.category === 'exam' ? 'selected' : ''}>考研科目（计入考研净学习，如数学二/408/英语二）</option>
                <option value="final" ${b.category === 'final' ? 'selected' : ''}>期末复习（计入含期末总学习，不计入考研净学习）</option>
                <option value="life" ${b.category === 'life' ? 'selected' : ''}>生活/休息/复盘（不计入学习时长）</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label>任务步骤清单（每行一条，自动成为可勾选任务）</label>
            <textarea rows="4" data-f="steps" placeholder="每行写一步，例如：&#10;看课 70 分钟&#10;动手写代码 30 分钟&#10;做题对答案 20 分钟">${ui().esc(stepsText)}</textarea>
          </div>
          <div class="field">
            <label>分段提醒规则（可配置任意多条）</label>
            <div data-rules-container="${ui().esc(b.id)}">${ruleRows}</div>
            <div class="action-row mt-8">
              <button type="button" class="btn btn-sm btn-outline" data-add-rule="${ui().esc(b.id)}">＋ 添加一条提醒规则</button>
              <button type="button" class="btn btn-sm btn-ghost" data-quick-rule="${ui().esc(b.id)}" data-qr-type="elapsed" data-qr-val="70">+ 常用：第 70 分钟切换动作</button>
              <button type="button" class="btn btn-sm btn-ghost" data-quick-rule="${ui().esc(b.id)}" data-qr-type="remaining" data-qr-val="30">+ 常用：剩余 30 分钟收尾</button>
            </div>
          </div>
          <div class="flex space-between flex-wrap mt-12">
            <div class="flex flex-wrap" style="gap:14px">
              <label class="flex" style="cursor:pointer;font-size:0.88rem"><input type="checkbox" data-f="enabled" ${b.enabled ? 'checked' : ''} style="width:auto" /> 启用此区块（停用时次日不再生成）</label>
              <label class="flex" style="font-size:0.85rem">主题色 <input type="color" data-f="color" value="${ui().esc(b.color || '#6366f1')}" style="width:36px;height:28px;padding:2px" /></label>
            </div>
            <div class="action-row">
              <button type="button" class="btn btn-primary" data-save-blk="${ui().esc(b.id)}">保存此区块</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function bindBlockEditorEvents() {
    const bodyEl = document.getElementById('settings-tab-body');
    if (!bodyEl) return;

    bodyEl.querySelectorAll('[data-blk-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-blk-toggle');
        const expanded = App.state.expandedBlocks || (App.state.expandedBlocks = new Set());
        const ed = bodyEl.querySelector(`[data-blk-editor="${id}"]`);
        const open = ed.style.display === 'none';
        ed.style.display = open ? 'block' : 'none';
        btn.textContent = open ? '收起' : '编辑区块';
        if (open) expanded.add(id); else expanded.delete(id);
        ui().bindRuleRows(ed);
      });
    });

    bodyEl.querySelectorAll('[data-save-blk]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const id = btn.getAttribute('data-save-blk');
          const card = bodyEl.querySelector(`[data-blk-card="${id}"]`);
          const get = (f) => card.querySelector(`[data-f="${f}"]`);
          const rulesEl = card.querySelector(`[data-rules-container="${id}"]`);
          const planRaw = get('plan_minutes').value;
          const saved = await api().saveBlock({
            id: get('id').value.startsWith('new_') ? undefined : get('id').value,
            template: App.state.scheduleTemplate || 'weekday',
            name: get('name').value,
            start_time: get('start_time').value,
            plan_minutes: planRaw === '' ? null : Number(planRaw),
            subject: get('subject').value,
            category: get('category').value,
            steps: get('steps').value.split(/\r?\n/),
            reminders: ui().readRulesFromContainer(rulesEl),
            enabled: get('enabled').checked,
            color: get('color').value,
          });
          // 新增区块保存后移除临时占位
          App.state.scheduleBlocks = App.state.scheduleBlocks.filter((x) => x.id !== id || x.id === saved.id);
          App.state.expandedBlocks.delete(id);
          ui().toast(`已保存「${saved.name}」`, '明天起自动生效；如需今天未开始区块立即更新，可点上方「立即同步」。', 'green');
          await renderSchedule(document.getElementById('page-content'));
        } catch (e) { ui().handleErr(e); }
      });
    });

    bodyEl.querySelectorAll('[data-blk-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-blk-del');
        const b = (App.state.scheduleBlocks || []).find((x) => x.id === id);
        const ok = await ui().confirmDialog({
          title: `删除模板区块「${b ? b.name : ''}」？`,
          message: '确定从每日时间表模板中删除这个区块吗？',
          detail: '历史日期的学习记录不受影响（它们是独立快照）；明天的计划中将不再出现此区块。',
          confirmText: '确认删除模板区块',
          danger: true,
        });
        if (!ok) return;
        try {
          if (b && !b._isNew) await api().deleteBlock(id);
          App.state.expandedBlocks.delete(id);
          await renderSchedule(document.getElementById('page-content'));
          ui().toast('模板区块已删除', '', 'amber');
        } catch (e) { ui().handleErr(e); }
      });
    });

    bodyEl.querySelectorAll('[data-add-rule], [data-quick-rule]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-add-rule') || btn.getAttribute('data-quick-rule');
        const containerEl = bodyEl.querySelector(`[data-rules-container="${id}"]`);
        const isQuick = btn.hasAttribute('data-quick-rule');
        const r = isQuick
          ? { type: btn.getAttribute('data-qr-type'), value: Number(btn.getAttribute('data-qr-val')), message: btn.getAttribute('data-qr-type') === 'elapsed' ? '已进行 ' + btn.getAttribute('data-qr-val') + ' 分钟，请切换学习动作' : '剩余 ' + btn.getAttribute('data-qr-val') + ' 分钟，进入收尾阶段', enabled: true }
          : { type: 'elapsed', value: 30, message: '', enabled: true };
        const tmp = document.createElement('div');
        tmp.innerHTML = ui().renderRuleRowHtml(r, Date.now());
        containerEl.appendChild(tmp.firstElementChild);
        ui().bindRuleRows(containerEl);
      });
    });

    bodyEl.querySelectorAll('[data-blk-move]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const dir = btn.getAttribute('data-blk-move');
          const id = btn.getAttribute('data-blk-id');
          const list = App.state.scheduleBlocks || [];
          const idx = list.findIndex((x) => x.id === id);
          const swap = dir === 'up' ? idx - 1 : idx + 1;
          if (idx < 0 || swap < 0 || swap >= list.length) return;
          const nextOrder = [...list];
          [nextOrder[idx], nextOrder[swap]] = [nextOrder[swap], nextOrder[idx]];
          await api().reorderBlocks(App.state.scheduleTemplate || 'weekday', nextOrder.map((x) => x.id));
          await renderSchedule(document.getElementById('page-content'));
        } catch (e) { ui().handleErr(e); }
      });
    });
  }

  /* ================= 2. 提醒与免打扰 ================= */
  function renderRemind(container) {
    const s = App.state.settings || {};
    const supported = App.state.bootSystem ? App.state.bootSystem.notificationSupported : true;

    const inner = `
      ${!s.notify_system || !supported ? `
        <div class="alert alert-danger">
          <strong>⚠️ 系统桌面通知不可用或未开启，最小化到托盘时你将收不到系统弹窗提醒！</strong><br/>
          请按以下步骤排查开启：<br/>
          1. 在下方勾选「发送系统桌面通知」并打开「显示应用内弹窗/横幅」作为补充。<br/>
          2. Windows 10/11：打开「设置 → 系统 → 通知」，确认总开关为「开」，并在应用列表中找到「考研学习进度助手」（开发模式下可能显示为 Electron）允许通知。<br/>
          3. 若专注助手 / 免打扰模式（Windows 系统级）开启，Windows 可能静默通知。<br/>
          <div class="action-row mt-8">
            <button class="btn btn-sm btn-primary" id="rem-open-win-set">打开 Windows 通知设置</button>
            <button class="btn btn-sm btn-outline" id="rem-test-now">测试桌面通知</button>
          </div>
        </div>` : `
        <div class="alert alert-success">
          ✓ 系统桌面通知、提示音和应用内横幅/弹窗均已就绪。点击「测试全部提醒」可以验证当前电脑的显示与声音效果。
          <div class="action-row mt-8">
            <button class="btn btn-sm btn-primary" id="rem-test-now">🔔 测试全部提醒</button>
            <button class="btn btn-sm btn-outline" id="rem-open-win-set">打开 Windows 通知设置</button>
          </div>
        </div>`}

      <div class="grid-2">
        <div class="card">
          <h3 class="card-title mb-12">计时自动化</h3>
          ${switchRow('auto_start_timer', '到点自动开始计时（推荐开启）', '到达学习类区块（如英语、408、数学、期末复习）的计划时间且尚未开始时，自动开始计时，无需手动点「开始」。吃饭/休息/复盘不自动计时。保护规则：你手动暂停、结束、跳过或补录过该区块后不会再次自动开始；当前已有区块在计时也不会被打断。', s.auto_start_timer !== false)}
        </div>

        <div class="card">
          <h3 class="card-title mb-12">通知与提醒方式</h3>
          ${switchRow('notify_system', '发送系统桌面通知（推荐开启）', 'Windows 右下角原生通知，最小化到托盘/切后台也能收到，不遮挡正在看的窗口。', s.notify_system)}
          ${switchRow('notify_banner', '显示应用内横幅', '在程序窗口右上角显示非阻塞提醒条，自动消失。', s.notify_banner)}
          ${switchRow('notify_modal', '显示应用内弹窗', '提醒出现时弹出居中确认框（更醒目，适合开启，不开启也不会遮挡）。', s.notify_modal)}
          ${switchRow('allow_fullscreen', '全屏时仍允许提醒弹窗', '关闭后，当你全屏看电影/游戏时仅保留应用内记录。', s.allow_fullscreen !== false)}

          <h3 class="card-title mt-16 mb-8">免打扰时段</h3>
          ${switchRow('dnd_enabled', '启用免打扰时段', '免打扰期间不发声、不弹系统通知与弹窗，提醒内容仍会记录在右上角「通知记录」中。「测试提醒」不受免打扰限制。', s.dnd_enabled)}
          <div class="form-row mt-12">
            <div class="field"><label>免打扰开始时间</label><input type="time" data-set-time="dnd_start" value="${ui().esc(s.dnd_start || '23:50')}" /></div>
            <div class="field"><label>免打扰结束时间</label><input type="time" data-set-time="dnd_end" value="${ui().esc(s.dnd_end || '08:00')}" /></div>
          </div>
          <label class="flex mt-8" style="cursor:pointer;font-size:0.9rem">
            <input type="checkbox" id="sleep-remind-chk" ${App.state.sleepReminderEnabled !== false ? 'checked' : ''} style="width:18px;height:18px;accent-color:var(--accent)" />
            <span>启用 23:45 睡觉提醒（最晚 24:00 睡觉）</span>
          </label>
        </div>

        <div class="card">
          <h3 class="card-title mb-12">提示音设置</h3>
          ${switchRow('sound_enabled', '播放提醒提示音', '使用内置合成的柔和提示音，无需联网下载音频文件。', s.sound_enabled)}
          <div class="field mt-12">
            <label>提示音音色</label>
            <div class="flex">
              <select id="sound-type-sel" style="flex:1">
                <option value="chime" ${s.sound_type === 'chime' ? 'selected' : ''}>清脆风铃（推荐）</option>
                <option value="bell" ${s.sound_type === 'bell' ? 'selected' : ''}>深沉钟声</option>
                <option value="piano" ${s.sound_type === 'piano' ? 'selected' : ''}>柔和钢琴</option>
                <option value="beep" ${s.sound_type === 'beep' ? 'selected' : ''}>简洁提示音</option>
              </select>
              <button class="btn btn-outline" id="btn-preview-sound">试听音色</button>
            </div>
          </div>
          <div class="field">
            <label>提示音量：<strong id="vol-label">${Math.round((s.volume ?? 0.7) * 100)}%</strong></label>
            <input type="range" id="sound-vol-range" min="0" max="100" step="5" value="${Math.round((s.volume ?? 0.7) * 100)}" style="accent-color:var(--accent)" />
          </div>
          <button class="btn btn-primary btn-block mt-12" id="btn-preview-sound-big">🔔 试听当前音色与音量</button>
          <div class="alert alert-info mt-16" style="font-size:0.84rem">
            小提示：如果你戴着耳机学习，建议开启「应用内弹窗」，并把提示音量调低一些；倒计时结束会有温和的双组完成提示音，不会刺耳。
          </div>
        </div>
      </div>
    `;
    renderShell(container, inner);

    const root = document.getElementById('settings-tab-body');
    root.querySelector('#rem-test-now').addEventListener('click', () => App.triggerTestReminder());
    root.querySelector('#rem-open-win-set').addEventListener('click', () => api().openWindowsNotificationSettings());
    root.querySelector('#btn-preview-sound').addEventListener('click', previewCurrentSound);
    root.querySelector('#btn-preview-sound-big').addEventListener('click', previewCurrentSound);
    root.querySelector('#sound-type-sel').addEventListener('change', (e) => {
      patchSettings({ sound_type: e.target.value });
      setTimeout(previewCurrentSound, 120);
    });
    root.querySelector('#sound-vol-range').addEventListener('input', (e) => {
      document.getElementById('vol-label').textContent = e.target.value + '%';
      App.state.settings.volume = Number(e.target.value) / 100;
    });
    root.querySelector('#sound-vol-range').addEventListener('change', (e) => {
      patchSettings({ volume: Number(e.target.value) / 100 });
      previewCurrentSound();
    });
    root.querySelector('#sleep-remind-chk').addEventListener('change', async (e) => {
      App.state.sleepReminderEnabled = await api().setSleepReminder(e.target.checked);
      flashSaved();
    });

    root.querySelectorAll('[data-set-time]').forEach((inp) => {
      inp.addEventListener('change', () => patchSettings({ [inp.getAttribute('data-set-time')]: inp.value }));
    });
  }

  function previewCurrentSound() {
    const s = App.state.settings || {};
    App.sound.playPreset(s.sound_type || 'chime', s.volume ?? 0.7);
  }

  function switchRow(key, title, desc, checked) {
    return `
      <div class="switch-row">
        <div class="switch-left"><strong>${ui().esc(title)}</strong><span>${ui().esc(desc)}</span></div>
        <input type="checkbox" data-set-bool="${key}" ${checked ? 'checked' : ''} />
      </div>
    `;
  }

  /* ================= 3. 外观与目标 ================= */
  function renderAppearance(container) {
    const s = App.state.settings || {};
    const inner = `
      <div class="grid-2">
        <div class="card">
          <h3 class="card-title mb-12">外观个性化</h3>
          <div class="field">
            <label>主题模式</label>
            <div class="tabs">
              ${[['dark', '深色模式（护眼）'], ['light', '浅色模式'], ['system', '跟随系统']].map(([v, label]) =>
                `<button class="tab-btn ${s.theme === v ? 'active' : ''}" data-theme-pick="${v}">${label}</button>`).join('')}
            </div>
          </div>
          <div class="field mt-12">
            <label>全局字号大小</label>
            <div class="tabs">
              ${[[0.9, '90%'], [1, '100%'], [1.1, '110%'], [1.2, '120%'], [1.3, '130%']].map(([v, label]) =>
                `<button class="tab-btn ${Math.abs(Number(s.font_scale || 1) - v) < 0.01 ? 'active' : ''}" data-font-pick="${v}">${label}</button>`).join('')}
            </div>
          </div>
        </div>

        <div class="card">
          <h3 class="card-title mb-12">每日学习目标</h3>
          <div class="form-row">
            <div class="field">
              <label>考研科目净学习（小时/天）</label>
              <input type="number" step="0.5" min="0.5" max="20" data-num-setting="daily_goal_exam_hours" value="${s.daily_goal_exam_hours}" />
            </div>
            <div class="field">
              <label>含期末复习总目标（小时/天）</label>
              <input type="number" step="0.5" min="0.5" max="20" data-num-setting="daily_goal_total_hours" value="${s.daily_goal_total_hours}" />
            </div>
          </div>
          <p class="text-muted" style="font-size:0.84rem;line-height:1.55">
            默认考研科目净学习 <strong>5 小时</strong>（数学二、408、英语二），期末复习期间含期末复习总目标约 <strong>7.5 小时</strong>。期末结束后可把「期末复习（阶段性）」区块停用，并调整这两个目标。
          </p>
        </div>
      </div>
    `;
    renderShell(container, inner);

    const root = document.getElementById('settings-tab-body');
    root.querySelectorAll('[data-theme-pick]').forEach((b) => b.addEventListener('click', () => {
      patchSettings({ theme: b.getAttribute('data-theme-pick') }).then(() => renderAppearance(document.getElementById('page-content')));
    }));
    root.querySelectorAll('[data-font-pick]').forEach((b) => b.addEventListener('click', () => {
      patchSettings({ font_scale: Number(b.getAttribute('data-font-pick')) }).then(() => renderAppearance(document.getElementById('page-content')));
    }));
    root.querySelectorAll('[data-num-setting]').forEach((inp) => inp.addEventListener('change', () => {
      patchSettings({ [inp.getAttribute('data-num-setting')]: Number(inp.value) || 5 });
    }));
  }

  /* ================= 4. 系统与自启 ================= */
  function renderSystem(container) {
    const s = App.state.settings || {};
    const inner = `
      <div class="card">
        <h3 class="card-title mb-12">后台运行、托盘与自启</h3>
        ${switchRow('launch_at_login', '开机自动启动', '登录 Windows 后自动启动本程序（建议使用打包后的 exe 程序时开启）。', s.launch_at_login)}
        ${switchRow('minimize_to_tray', '最小化时允许驻留系统托盘', '计时器与提醒引擎位于主进程，最小化到托盘后照常计时和提醒。', s.minimize_to_tray !== false)}
        <div class="field mt-12" style="max-width:420px">
          <label>点击窗口右上角「关闭 X」时的行为</label>
          <select id="close-action-sel">
            <option value="ask" ${s.close_action === 'ask' ? 'selected' : ''}>每次询问我（默认）</option>
            <option value="tray" ${s.close_action === 'tray' ? 'selected' : ''}>最小化到系统托盘继续后台运行</option>
            <option value="quit" ${s.close_action === 'quit' ? 'selected' : ''}>直接退出程序（自动保存并暂停当前计时）</option>
          </select>
        </div>
        <div class="action-row mt-16">
          <button class="btn btn-outline" id="btn-hide-tray-now">立即最小化到系统托盘</button>
          <button class="btn btn-danger-outline" id="btn-quit-now">退出程序（保存所有进度）</button>
        </div>
      </div>
      <div class="alert alert-info">
        <strong>计时可靠性说明：</strong><br/>
        • 刷新页面、切换到其他软件、最小化或关闭到托盘：<strong>计时完全不中断</strong>。<br/>
        • 程序异常关闭后重开：正在运行的计时器按系统时钟精确恢复，不丢秒数。<br/>
        • 主动退出程序：自动把已学时长写入数据库并设为「已暂停」，下次打开点「继续」即可接着学，已学时长一秒不丢。<br/>
        • 退出托盘驻留：右键点击右下角托盘图标，选择「退出程序」。
      </div>
    `;
    renderShell(container, inner);
    const root = document.getElementById('settings-tab-body');
    root.querySelector('#close-action-sel').addEventListener('change', (e) => patchSettings({ close_action: e.target.value }));
    root.querySelector('#btn-hide-tray-now').addEventListener('click', () => api().minimizeToTray());
    root.querySelector('#btn-quit-now').addEventListener('click', async () => {
      const ok = await ui().confirmDialog({ title: '退出考研学习进度助手？', message: '退出前会自动保存所有数据；若正在计时，将保存已学时长并设为暂停。', confirmText: '保存并退出' });
      if (ok) api().quitApp();
    });
  }

  /* ================= 软件更新 ================= */
  function renderUpdateStatusHtml(st) {
    st = st || App.state.updateInfo || { status: 'idle', currentVersion: '1.1.0' };
    const checkingOrDl = ['checking', 'downloading', 'installing'].includes(st.status);

    let body = '';
    if (st.status === 'checking') {
      body = `<div class="alert alert-info">⏳ 正在检查新版本，请稍候…</div>`;
    } else if (st.status === 'up-to-date') {
      body = `<div class="alert alert-success">✓ ${ui().esc(st.stageText || '当前已是最新版本')}<br/><span class="text-muted" style="font-size:.8rem">检查来源：${ui().esc(st.sourceDesc || '本地更新目录')} · 最近检查：${st.checkedAt ? new Date(st.checkedAt).toLocaleTimeString('zh-CN') : '刚刚'}</span></div>`;
    } else if (st.status === 'error') {
      body = `<div class="alert alert-danger">
        <strong>未完成更新操作：</strong>${ui().esc(st.error || st.stageText || '未知错误')}
        <div class="action-row mt-8">
          <button class="btn btn-sm btn-primary" data-upd-act="switch-local">切回「本地目录」更新源并检查</button>
          <button class="btn btn-sm btn-ghost" data-upd-act="open-local">打开本地更新目录</button>
        </div>
      </div>`;
    } else if (st.status === 'available') {
      body = `
        <div class="alert alert-success" style="padding:14px 16px">
          <div class="flex space-between flex-wrap">
            <strong style="font-size:1.08rem">🎉 发现新版本 v${ui().esc(st.latestVersion)}</strong>
            <span class="pill pill-blue">当前版本 v${ui().esc(st.currentVersion)}</span>
          </div>
          <div class="text-muted mt-8" style="font-size:.82rem">
            ${st.buildTime ? '发布时间：' + ui().esc(String(st.buildTime).replace('T', ' ').slice(0, 19)) + ' · ' : ''}更新来源：${ui().esc(st.sourceDesc || '')}
          </div>
          ${st.notes ? `<div class="mt-12" style="background:var(--surface);padding:10px 13px;border-radius:8px;font-size:.86rem;line-height:1.6;white-space:pre-wrap">${ui().esc(st.notes)}</div>` : ''}
          <div class="action-row mt-12">
            <button class="btn btn-green btn-lg" data-upd-act="install-auto">🚀 一键更新并自动重启</button>
            <button class="btn btn-outline" data-upd-act="download-only">仅先下载安装包</button>
            <button class="btn btn-ghost btn-sm" data-upd-act="ignore">忽略此版本</button>
          </div>
        </div>`;
    } else if (st.status === 'downloading') {
      const mb = ((st.downloadedBytes || 0) / 1048576).toFixed(1);
      const totalMb = ((st.totalBytes || 0) / 1048576).toFixed(1);
      body = `
        <div class="alert alert-info">
          <div class="flex space-between"><strong>⏳ ${ui().esc(st.stageText || '正在下载更新包…')}</strong><strong>${Math.round((st.progress || 0) * 100)}%</strong></div>
          <div class="progress-track mt-8"><div class="progress-bar" style="width:${Math.max(2, Math.round((st.progress || 0) * 100))}%"></div></div>
          <div class="text-muted mt-8 flex space-between" style="font-size:.82rem">
            <span>${totalMb !== '0.0' ? `${mb} MB / ${totalMb} MB` : `已下载 ${mb} MB`}</span>
            <button class="btn btn-sm btn-danger-outline" data-upd-act="cancel-dl">取消下载</button>
          </div>
        </div>`;
    } else if (st.status === 'downloaded') {
      body = `
        <div class="alert alert-success">
          <strong>✓ ${ui().esc(st.stageText || '更新包已下载并校验通过')}</strong>
          <div class="action-row mt-12">
            <button class="btn btn-green btn-lg" data-upd-act="install-now">🚀 立即安装并重启</button>
            ${st.prepared && st.prepared.isInstaller ? `<button class="btn btn-outline" data-upd-act="install-wizard">打开安装向导手动安装</button>` : ''}
            <button class="btn btn-ghost btn-sm" data-upd-act="open-dl-dir">打开安装包目录</button>
          </div>
        </div>`;
    } else if (st.status === 'installing') {
      body = `<div class="alert alert-success" style="padding:16px"><strong>🔄 正在自动更新，请不要操作…</strong><br/>正在保存学习数据并退出程序，后台将自动完成安装并重新打开新版（全程约 5~20 秒）。如果长时间没有自动打开，可手动双击桌面快捷方式。</div>`;
    } else {
      body = `<div class="alert alert-info" style="font-size:.88rem">点击「立即检查更新」手动检查；默认每次启动软件后 20 秒也会自动静默检查一次，有新版本时左下角的「🔄 检查更新」按钮会变成绿色提示。</div>`;
    }

    return `
      <div class="card-header">
        <h3 class="card-title">🔄 版本状态：当前 v${ui().esc(st.currentVersion)} <span class="pill pill-muted">${ui().esc(st.runtimeKind || '桌面版')}</span></h3>
        <div class="action-row">
          <button class="btn btn-outline btn-sm" data-upd-act="open-local">📂 本地更新目录</button>
          <button class="btn btn-primary" data-upd-act="check" ${checkingOrDl ? 'disabled' : ''}>${st.status === 'checking' ? '检查中…' : '立即检查更新'}</button>
        </div>
      </div>
      ${body}
    `;
  }

  async function renderUpdate(container) {
    const [st, cfg] = await Promise.all([api().updateGetState(), api().updateGetSettings()]);
    App.state.updateInfo = st;
    const srcType = cfg.update_source_type || 'local';

    const inner = `
      <div id="upd-status-area" class="card">${renderUpdateStatusHtml(st)}</div>

      <div class="card" id="upd-config-card">
        <h3 class="card-title mb-12">⚙️ 更新来源与自动检查设置</h3>
        <div class="tabs mb-12">
          ${[
            ['local', '本地文件夹更新源（默认）'],
            ['github', 'GitHub Releases 仓库'],
            ['http', '自定义在线清单 URL'],
          ].map(([v, label]) => `<button class="tab-btn ${srcType === v ? 'active' : ''}" data-upd-source="${v}">${label}</button>`).join('')}
        </div>

        ${srcType === 'local' ? `
          <div class="field">
            <label>本地更新目录（新版本 exe 和 latest.json 所在文件夹）</label>
            <div class="flex">
              <input type="text" id="upd-local-dir" value="${ui().esc(cfg.custom_local_dir || cfg.update_local_dir)}" />
              <button class="btn btn-outline" id="upd-pick-dir" style="white-space:nowrap">选择文件夹…</button>
              <button class="btn btn-ghost" data-upd-act="open-local">打开</button>
            </div>
            <div class="field-hint">原理：每次在项目里执行打包（npm run dist）会自动更新该目录里的 latest.json 和带版本号的安装包，软件对比版本号更高即提示更新。也可以手动把新版安装包放进这个文件夹（文件名含版本号即可，无清单也能识别）。</div>
          </div>
        ` : ''}

        ${srcType === 'github' ? `
          <div class="form-row">
            <div class="field">
              <label>GitHub 仓库（格式：用户名/仓库名）</label>
              <input type="text" id="upd-gh-repo" value="${ui().esc(cfg.update_github_repo || '')}" placeholder="例如 myname/kaoyan-study-tracker" />
            </div>
            <div class="field">
              <label>GitHub Token（私有仓库才需要；公开仓库留空）</label>
              <input type="password" id="upd-gh-token" placeholder="${cfg.has_github_token ? '已保存 Token（留空则保持不变）' : '可选：ghp_xxxx / github_pat_xxxx'}" />
            </div>
          </div>
          <div class="alert alert-warn" style="font-size:.82rem">提示：GitHub 在线更新会访问 GitHub API 及下载 Release 附件。如果你当前网络/代理拦截了 GitHub 附件下载导致下载失败，随时可点上方「本地文件夹更新源」切回本地自动更新（本地源完全不受网络影响）。</div>
        ` : ''}

        ${srcType === 'http' ? `
          <div class="field">
            <label>在线更新清单 URL（支持本项目 latest.json 或标准 latest.yml）</label>
            <input type="text" id="upd-http-url" value="${ui().esc(cfg.update_url || '')}" placeholder="https://your-server.com/updates/latest.json" />
            <div class="field-hint">URL 使用 curl 自动跟随系统代理下载；下载后自动进行文件大小与 SHA-256/SHA-512 完整性校验。</div>
          </div>
        ` : ''}

        <div class="mt-12">
          ${switchRow('auto_check_updates', '启动软件时自动检查更新（推荐）', '启动 20 秒后静默检查一次。若有新版本，只在左侧「🔄 检查更新」按钮显示绿色提示，绝不弹窗打断你学习。', cfg.auto_check_updates !== false)}
          ${switchRow('auto_download_updates', '发现新版本时自动后台下载好安装包', '开启后自动把新版安装包下载并校验好，但仍需你手动点「立即安装并重启」才会安装——绝不会未经确认自动重启打断计时。', !!cfg.auto_download_updates)}
        </div>

        <div class="action-row mt-16">
          <button class="btn btn-primary" data-upd-act="save-cfg">保存更新源配置</button>
          <span class="text-muted" style="font-size:.8rem">切换上方来源标签后，点这里保存并生效</span>
        </div>
      </div>
    `;
    renderShell(container, inner);

    App.refreshUpdateStatusBox = (s) => {
      App.state.updateInfo = s;
      const box = document.getElementById('upd-status-area');
      if (box && App.state.page === 'settings' && getTab() === 'update') {
        box.innerHTML = renderUpdateStatusHtml(s);
      }
    };
  }

  /* ================= 5. 数据与备份 ================= */
  async function renderBackup(container) {
    const sys = App.state.bootSystem || {};
    const snaps = await api().listSnapshots();
    const lastBackup = App.state.lastBackupAt || '（本次运行还未导出过 JSON，建议立即导出一份）';

    const inner = `
      <div class="card">
        <h3 class="card-title mb-12">📁 本地数据位置</h3>
        <div class="path-box mb-8">
          <div class="text-muted" style="font-size:0.78rem">数据库文件（标准 SQLite 格式，可用 DB Browser for SQLite 直接打开）</div>
          <div class="mono">${ui().esc(sys.dbPath || '')}</div>
        </div>
        <div class="path-box mb-12">
          <div class="text-muted" style="font-size:0.78rem">数据目录（备份快照也保存在该目录下的 backups 文件夹中）</div>
          <div class="mono">${ui().esc(sys.dataDir || '')}</div>
        </div>
        <div class="action-row">
          <button class="btn btn-sm btn-outline" id="bk-open-dir">📂 打开数据目录</button>
          <button class="btn btn-sm btn-outline" id="bk-open-bk-dir">📂 打开备份文件夹</button>
          <span class="text-muted" style="font-size:0.82rem">当前数据库大小：${((sys.dbSize || 0) / 1024).toFixed(1)} KB</span>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">💾 导出与恢复</h3>
          <span class="card-sub">上次导出 JSON：${ui().esc(lastBackup)}</span>
        </div>
        <div class="grid-2">
          <div class="alert alert-info" style="margin:0">
            <strong>一键备份（推荐）</strong>
            <p class="mb-12 mt-8" style="font-size:0.84rem">导出全部数据（时间表、学习记录、打卡、错题、阶段、设置）为单个 JSON 文件。可拷到 U 盘或另一台电脑恢复。</p>
            <div class="action-row">
              <button class="btn btn-primary" id="bk-export-json">导出 JSON 备份</button>
              <button class="btn btn-outline" id="bk-import-json">从 JSON 恢复备份</button>
            </div>
          </div>
          <div class="alert alert-info" style="margin:0">
            <strong>导出 Excel 可读表格（CSV）</strong>
            <p class="mb-12 mt-8" style="font-size:0.84rem">导出为带 UTF-8 BOM 的 CSV 文件，双击可直接用 Excel 打开且中文不乱码。</p>
            <div class="action-row">
              <button class="btn btn-outline" id="bk-csv-sessions">导出学习记录 CSV</button>
              <button class="btn btn-outline" id="bk-csv-mistakes">导出错题 CSV</button>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">🛡 本地 SQLite 快照备份（防误删/防覆盖）</h3>
          <div class="action-row">
            <button class="btn btn-sm btn-primary" id="bk-create-snap">立即创建本地快照</button>
            <button class="btn btn-sm btn-ghost" id="bk-refresh-snap">刷新列表</button>
          </div>
        </div>
        <p class="text-muted" style="font-size:0.84rem">程序每天首次启动会自动保留一份日备份（最多 14 天）；执行「从 JSON 恢复 / 清空记录 / 恢复出厂」之前也会自动生成安全快照。你可以随时从这里一键回滚。</p>
        ${snaps.length ? `
          <div style="max-height:240px;overflow-y:auto">
            <table class="simple-table">
              <thead><tr><th>快照文件</th><th>大小</th><th>操作</th></tr></thead>
              <tbody>
                ${snaps.slice(0, 20).map((sn) => `
                  <tr>
                    <td class="mono">${ui().esc(sn.name)}</td>
                    <td>${(sn.size / 1024).toFixed(1)} KB</td>
                    <td><button class="btn btn-sm btn-outline" data-restore-snap="${ui().esc(sn.path)}">从此快照恢复</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        ` : '<p class="text-muted">暂无快照文件。</p>'}
      </div>

      <div class="card" style="border-color:rgba(239,68,68,0.35)">
        <h3 class="card-title mb-12 text-red">⚠️ 危险操作区（均需二次确认，执行前自动备份）</h3>
        <div class="action-row">
          <button class="btn btn-danger-outline" id="bk-clear-records">清空所有学习记录与打卡</button>
          <button class="btn btn-danger" id="bk-factory-reset">恢复出厂设置（清空全部数据）</button>
        </div>
        <p class="text-muted mt-8" style="font-size:0.8rem">「清空学习记录」保留你的时间表模板、错题本与设置；「恢复出厂设置」会将一切恢复为初始状态。两者执行前都会自动在 backups 目录创建快照文件。</p>
      </div>
    `;
    renderShell(container, inner);
    const root = document.getElementById('settings-tab-body');

    root.querySelector('#bk-open-dir').addEventListener('click', () => api().openDataDir());
    root.querySelector('#bk-open-bk-dir').addEventListener('click', () => api().openBackupsDir());
    root.querySelector('#bk-export-json').addEventListener('click', async () => {
      try {
        const r = await api().exportJSON();
        if (r.canceled) return;
        App.state.lastBackupAt = new Date().toLocaleString('zh-CN');
        ui().toast('备份导出成功 ✓', `已保存到：${r.path}`, 'green', 6000);
        renderBackup(document.getElementById('page-content'));
      } catch (e) { ui().handleErr(e); }
    });

    root.querySelector('#bk-import-json').addEventListener('click', async () => {
      try {
        const pick = await api().pickJSONBackup();
        if (pick.canceled) return;
        const counts = pick.counts || {};
        // 二次确认第一步：文件信息确认
        const step1 = await ui().confirmDialog({
          title: '从 JSON 备份恢复（第 1 步：核对备份）',
          message: '即将用所选备份文件覆盖本机当前数据，确认继续？',
          detail: [
            `备份文件：${pick.path}`,
            `导出时间：${pick.exportedAt || '未知'}`,
            `包含数据：学习记录 ${counts.study_sessions ?? '?'} 条，错题 ${counts.mistakes ?? '?'} 条，打卡 ${counts.checkins ?? '?'} 天，模板区块 ${counts.blocks ?? '?'} 个`,
            '',
            '恢复前，程序会自动把「当前本机数据」备份为快照，恢复错了还能找回！',
          ].join('\n'),
          confirmText: '核对无误，下一步',
        });
        if (!step1) return;

        // 二次确认第二步：勾选知晓覆盖
        const step2 = await ui().confirmDialog({
          title: '从 JSON 备份恢复（第 2 步：最终确认覆盖）',
          message: '此操作将覆盖当前本机的全部数据（不可直接撤销，但可从刚才自动生成的快照回滚）。',
          confirmText: '确认覆盖并恢复',
          danger: true,
          requireCheck: '我已核对备份时间与内容，了解将覆盖当前本机数据',
        });
        if (!step2) return;

        const res = await api().restoreJSON(pick.rawText);
        await App.refreshAll(true);
        ui().toast('数据恢复成功 ✓', `学习记录已恢复为 ${res.summary.study_sessions} 条。恢复前的快照已保存在 backups 目录。`, 'green', 7000);
        App.switchPage('today');
      } catch (e) { ui().handleErr(e); }
    });

    root.querySelector('#bk-csv-sessions').addEventListener('click', async () => {
      try { const r = await api().exportCSV('sessions'); if (!r.canceled) ui().toast('导出 CSV 成功', r.path, 'green', 5000); } catch (e) { ui().handleErr(e); }
    });
    root.querySelector('#bk-csv-mistakes').addEventListener('click', async () => {
      try { const r = await api().exportCSV('mistakes'); if (!r.canceled) ui().toast('导出 CSV 成功', r.path, 'green', 5000); } catch (e) { ui().handleErr(e); }
    });
    root.querySelector('#bk-create-snap').addEventListener('click', async () => {
      try {
        const p = await api().createSnapshot();
        ui().toast('已创建本地快照', p, 'green', 5000);
        await renderBackup(document.getElementById('page-content'));
      } catch (e) { ui().handleErr(e); }
    });
    root.querySelector('#bk-refresh-snap').addEventListener('click', () => renderBackup(document.getElementById('page-content')));

    root.querySelectorAll('[data-restore-snap]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const p = btn.getAttribute('data-restore-snap');
        const ok = await ui().confirmDialog({
          title: '从此本地快照恢复数据库？',
          message: '当前数据将被快照内容替换（替换前会先自动备份当前状态）。',
          detail: p,
          confirmText: '确认恢复快照',
          danger: true,
          requireCheck: '我确认使用该快照覆盖当前数据',
        });
        if (!ok) return;
        try {
          await api().restoreSnapshot(p);
          await App.refreshAll(true);
          ui().toast('快照恢复成功', '', 'green');
          App.switchPage('today');
        } catch (e) { ui().handleErr(e); }
      });
    });

    root.querySelector('#bk-clear-records').addEventListener('click', async () => {
      const ok = await ui().confirmDialog({
        title: '清空所有学习记录与打卡？',
        message: '将删除全部计时/学习记录、任务勾选、打卡复盘与提醒日志。',
        detail: '保留时间表模板、错题本、阶段计划与外观/提醒设置。执行前会自动保存一份数据库快照到 backups 目录。',
        confirmText: '确认清空学习记录',
        danger: true,
        requireCheck: '我确认清空全部学习记录与打卡（已了解会自动备份）',
      });
      if (!ok) return;
      try {
        const snap = await api().clearStudyRecords();
        await App.refreshAll(true);
        ui().toast('学习记录已清空', `清空前快照：${snap}`, 'amber', 7000);
        await renderBackup(document.getElementById('page-content'));
      } catch (e) { ui().handleErr(e); }
    });

    root.querySelector('#bk-factory-reset').addEventListener('click', async () => {
      const ok = await ui().confirmDialog({
        title: '恢复出厂设置（清空全部数据）？',
        message: '这将清空所有学习记录、错题、打卡、模板修改、阶段和设置，恢复为刚安装时的状态！',
        detail: '执行前会在 backups 目录自动创建一份完整数据库快照。如后悔，可在「从此快照恢复」中找回。',
        confirmText: '确认恢复出厂设置',
        danger: true,
        requireCheck: '我确认清空本程序的全部数据并恢复出厂设置',
      });
      if (!ok) return;
      try {
        const snap = await api().factoryReset();
        await App.refreshAll(true);
        ui().toast('已恢复出厂设置', `重置前数据已自动备份至：${snap}`, 'amber', 8000);
        App.switchPage('today');
      } catch (e) { ui().handleErr(e); }
    });
  }

  /* ================= 6. 关于 ================= */
  function renderAbout(container) {
    const sys = App.state.bootSystem || {};
    const inner = `
      <div class="card">
        <h3 class="card-title mb-12">考研学习进度助手 v${ui().esc(sys.version || '1.0.0')}</h3>
        <p style="line-height:1.7;color:var(--text-2)">
          一款<strong>纯本地、零联网、零账号</strong>的桌面学习管理工具，专为计算机专硕考生（数学二、英语二、408）设计。<br/>
          技术栈：Electron + SQLite（sql.js WebAssembly）+ 原生 HTML/CSS/JavaScript，所有数据保存在你的电脑上，绝不上传。
        </p>
        <table class="simple-table">
          <tbody>
            <tr><th style="width:150px">本地数据库</th><td class="mono">${ui().esc(sys.dbPath || '')}</td></tr>
            <tr><th>自动/手动快照目录</th><td class="mono">${ui().esc(sys.backupsDir || '')}</td></tr>
            <tr><th>当前平台</th><td>${ui().esc(sys.platform || '')} · ${sys.isPackaged ? '已打包 exe' : '源码开发模式'}</td></tr>
          </tbody>
        </table>
        <div class="alert alert-info mt-16" style="font-size:0.85rem">
          <strong>学习小建议：</strong>计时开始后切到看课/刷题窗口即可，本程序在后台和托盘里照样计时、到点用 Windows 通知提醒你切换动作；回家或睡前花 2 分钟在「打卡复盘」写一句「明日第一个任务」，第二天直接高效开局。
        </div>
      </div>
    `;
    renderShell(container, inner);
  }

  async function handleUpdateAction(act) {
    try {
      if (act === 'check') {
        await api().updateCheck(true);
      } else if (act === 'open-local') {
        await api().updateOpenLocalDir();
      } else if (act === 'open-dl-dir') {
        await api().updateOpenDownloadDir();
      } else if (act === 'cancel-dl') {
        await api().updateCancelDownload();
      } else if (act === 'ignore') {
        await api().updateIgnore();
        ui().toast('已忽略此版本', '以后自动检查不再提示此版本；手动点「检查更新」仍可看到。', 'amber');
      } else if (act === 'download-only') {
        await api().updateDownload();
      } else if (act === 'save-cfg') {
        const patch = {};
        const dirEl = document.getElementById('upd-local-dir');
        if (dirEl) patch.update_local_dir = dirEl.value.trim();
        const urlEl = document.getElementById('upd-http-url');
        if (urlEl) patch.update_url = urlEl.value.trim();
        const repoEl = document.getElementById('upd-gh-repo');
        if (repoEl) patch.update_github_repo = repoEl.value.trim();
        const tokEl = document.getElementById('upd-gh-token');
        if (tokEl && tokEl.value.trim()) patch.github_token = tokEl.value.trim();
        await api().updateSaveSettings(patch);
        ui().toast('更新源设置已保存', '', 'green');
      } else if (act === 'switch-local') {
        await api().updateSaveSettings({ update_source_type: 'local' });
        await renderUpdate(document.getElementById('page-content'));
        await api().updateCheck(true);
      } else if (act === 'install-auto' || act === 'install-now') {
        const st = App.state.updateInfo || {};
        const isAuto = act === 'install-auto';
        const ok = await ui().confirmDialog({
          title: `确认更新到 v${st.latestVersion || ''} 并自动重启？`,
          message: isAuto ? '软件将自动下载并校验新版本，随后自动退出、覆盖安装并重新打开。' : '将使用已下载并校验好的更新包自动安装并重启软件。',
          detail: [
            '• 若正在计时：先自动保存已学时长并设为「已暂停」，进度一秒不丢；',
            '• 所有学习记录、错题、打卡、设置和已下载语音模型都存在独立数据目录，覆盖安装不会清除；',
            '• 软件会关闭约 5~20 秒，安装完成后自动重新打开新版（期间请勿手动重复打开旧程序）；',
            '• 若希望看着安装界面一步步点「下一步」，可改选「打开安装向导手动安装」。',
          ].join('\n'),
          confirmText: '确认更新并自动重启',
        });
        if (!ok) return;
        App.state.updateInfo = { ...st, status: 'installing', stageText: isAuto ? '正在下载并校验新版本…' : '正在准备安装…' };
        if (App.refreshUpdateStatusBox) App.refreshUpdateStatusBox(App.state.updateInfo);
        try {
          if (isAuto) await api().updateDownload();
          await api().updateInstall(true);
        } catch (e) {
          // 进程退出前 IPC 可能中断；若非退出异常则恢复显示错误
          const cur = await api().updateGetState().catch(() => null);
          if (cur && cur.status === 'installing') {
            ui().toast('正在执行自动更新', '软件即将关闭并自动重启完成安装，请勿重复操作。', 'green', 15000);
          } else {
            ui().handleErr(e);
          }
        }
      } else if (act === 'install-wizard') {
        const ok = await ui().confirmDialog({
          title: '使用安装向导手动更新？',
          message: '软件会先保存数据并关闭，然后弹出安装向导窗口，请你按提示点击完成安装（安装完成后会自动重新打开软件）。',
          confirmText: '打开安装向导',
        });
        if (!ok) return;
        try { await api().updateInstall(false); } catch (_) {}
      }
    } catch (err) { ui().handleErr(err); }
  }

  /* ================= 事件绑定 ================= */
  function bindOnce() {
    if (App.state._setBound) return;
    App.state._setBound = true;
    const root = document.getElementById('page-content');

    root.addEventListener('click', async (e) => {
      if (App.state.page !== 'settings') return;
      const tabBtn = e.target.closest('[data-setting-tab]');
      if (tabBtn) {
        App.state.settingsTab = tabBtn.getAttribute('data-setting-tab');
        App.state.settings = await api().getSettings();
        await renderCurrent();
        return;
      }
      const srcBtn = e.target.closest('[data-upd-source]');
      if (srcBtn) {
        try {
          await api().updateSaveSettings({ update_source_type: srcBtn.getAttribute('data-upd-source') });
          await renderUpdate(document.getElementById('page-content'));
        } catch (err) { ui().handleErr(err); }
        return;
      }
      if (e.target.id === 'upd-pick-dir') {
        try {
          const r = await api().updatePickLocalDir();
          if (!r.canceled && r.path) {
            const inp = document.getElementById('upd-local-dir');
            if (inp) inp.value = r.path;
          }
        } catch (err) { ui().handleErr(err); }
        return;
      }
      const updActBtn = e.target.closest('[data-upd-act]');
      if (updActBtn) {
        await handleUpdateAction(updActBtn.getAttribute('data-upd-act'));
        return;
      }

      try {
        const tplTab = e.target.closest('[data-tpl-tab]');
        if (tplTab) {
          App.state.scheduleTemplate = tplTab.getAttribute('data-tpl-tab');
          await renderSchedule(document.getElementById('page-content'));
          return;
        }
        if (e.target.id === 'sch-add-block') {
          const list = App.state.scheduleBlocks || [];
          const lastStart = list.length ? list[list.length - 1].start_time : '08:00';
          const newId = `new_${Date.now()}`;
          const nb = {
            id: newId, _isNew: true, template: App.state.scheduleTemplate || 'weekday',
            name: '新学习区块', subject: '408', category: 'exam',
            start_time: lastStart, plan_minutes: 60,
            steps: ['第一步任务', '第二步任务'], reminders: [{ id: `r_${Date.now()}`, type: 'elapsed', value: 45, message: '已进行 45 分钟，注意休息调整', enabled: true }],
            enabled: true, color: '#6366f1', planned_end: null,
          };
          const nextList = [...list, nb];
          if (!App.state.expandedBlocks) App.state.expandedBlocks = new Set();
          App.state.expandedBlocks.add(newId);
          await renderSchedule(document.getElementById('page-content'), nextList);
          ui().bindRuleRows(document.getElementById('settings-tab-body'));
          setTimeout(() => {
            const el = document.querySelector(`[data-blk-card="${newId}"]`);
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }, 50);
          return;
        }
        if (e.target.id === 'sch-sync-today') {
          const n = await api().syncTodayPending();
          ui().toast('已同步到今日未开始区块', `本次更新了 ${n} 个未开始区块（正在计时/已完成/手动补录的未改动）。`, 'green');
          return;
        }
        if (e.target.id === 'sch-copy-other') {
          const from = App.state.scheduleTemplate || 'weekday';
          const to = from === 'weekday' ? 'weekend' : 'weekday';
          const ok = await ui().confirmDialog({
            title: `将${from === 'weekday' ? '工作日' : '周末'}模板复制到${to === 'weekday' ? '工作日' : '周末'}？`,
            message: `这会覆盖${to === 'weekday' ? '工作日' : '周末'}模板的全部区块为当前模板的副本。`,
            confirmText: '确认复制',
          });
          if (!ok) return;
          await api().copyTemplate(from, to);
          ui().toast('模板复制完成', '', 'green');
          return;
        }
        if (e.target.id === 'sch-reset-tpl') {
          const tpl = App.state.scheduleTemplate || 'weekday';
          const ok = await ui().confirmDialog({
            title: '恢复当前模板为默认值？',
            message: `将重置${tpl === 'weekday' ? '工作日' : '周末'}模板下的全部区块（名称、时间、时长、步骤、提醒）为初始默认时间表。`,
            detail: '历史学习记录不会受影响。',
            confirmText: '确认恢复默认模板',
            danger: true,
          });
          if (!ok) return;
          await api().resetTemplate(tpl);
          await renderSchedule(document.getElementById('page-content'));
          ui().toast('已恢复默认时间表模板', '', 'green');
          return;
        }
      } catch (err) { ui().handleErr(err); }
    });

    root.addEventListener('change', async (e) => {
      if (App.state.page !== 'settings') return;
      const key = e.target.getAttribute('data-set-bool');
      if (key) {
        await patchSettings({ [key]: e.target.checked });
        // 若改变的是通知开关，顺带重绘提醒页顶部提示状态
        if (key === 'notify_system' && getTab() === 'remind') {
          await renderRemind(document.getElementById('page-content'));
        }
      }
    });
  }

  App.pages.settings = { mount };
})();
