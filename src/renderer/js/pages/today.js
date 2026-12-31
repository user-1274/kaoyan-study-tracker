'use strict';
/* 首页：今日计划（当前区块大卡 + 大计时器 + 任务清单 + 分段提醒 + 今日时间轴） */

window.App = window.App || {};
App.pages = App.pages || {};

(function () {
  const ui = () => App.ui;
  const api = () => App.api;

  function computeElapsed(s, nowMs) {
    const base = Number(s.actual_seconds || 0);
    if (s.timer_running_since) return Math.max(0, base + Math.floor((nowMs - Number(s.timer_running_since)) / 1000));
    return Math.max(0, base);
  }

  function timeDiffHM(hhmmA, hhmmB) {
    if (!hhmmA || !hhmmB) return null;
    const [h1, m1] = hhmmA.split(':').map(Number);
    const [h2, m2] = hhmmB.split(':').map(Number);
    return (h1 * 60 + m1) - (h2 * 60 + m2);
  }

  function isViewingToday() {
    return !App.state.viewDate || App.state.viewDate === App.state.today;
  }

  function renderHero(s, state) {
    if (!s) {
      return `<div class="card hero-card" id="hero-left">
        <div class="hero-name">今日暂无学习区块</div>
        <p class="text-muted">可以在设置中启用时间表区块，或点击下方按钮补录学习记录。</p>
        <div class="hero-actions"><button class="btn btn-primary btn-lg" data-act="manual-new">＋ 补录学习记录</button></div>
      </div>`;
    }
    const nowMs = Date.now();
    const mode = state.settings.timer_display_mode || 'countdown';
    const elapsed = computeElapsed(s, nowMs);
    const planSec = s.plan_minutes ? Number(s.plan_minutes) * 60 : null;
    const isRun = !!s.timer_running_since;
    const isPaused = !isRun && (s.status === 'paused' || (s.actual_seconds > 0 && !['completed', 'skipped', 'overtime'].includes(s.status)));

    let mainText = '--:--';
    let mainClass = '';
    if (s.status === 'skipped') {
      mainText = '已跳过';
    } else if (mode === 'countdown' && planSec !== null) {
      const rem = planSec - elapsed;
      if (rem < 0) { mainText = `+${ui().fmtClock(-rem)}`; mainClass = 'countdown-urgent'; }
      else mainText = ui().fmtClock(rem);
    } else {
      mainText = ui().fmtClock(elapsed);
    }

    const rangeText = s.planned_start ? `${s.planned_start} – ${s.planned_end || '开放'}` : '手动补录';
    let statusBadge = ui().statusPill(s.status);
    if (isRun) statusBadge = `<span class="pill status-running">● 正在计时</span>`;

    const startBtnLabel = (s.status === 'paused' || (s.actual_seconds > 0 && s.status !== 'completed' && s.status !== 'skipped'))
      ? `继续 ${s.block_name}` : `开始 ${s.block_name}`;

    let buttons = '';
    if (!isViewingToday()) {
      buttons = `<span class="pill pill-muted">正在查看历史/未来日期记录，计时请切换到「今天」</span>`;
    } else if (isRun) {
      buttons = `
        <button class="btn btn-amber btn-xl" data-act="pause" data-id="${s.id}">⏸ 暂停</button>
        <button class="btn btn-green btn-xl" data-act="stop" data-id="${s.id}">⏹ 结束并记录</button>
        <button class="btn btn-primary btn-lg" data-act="complete" data-id="${s.id}">✓ 标记完成</button>
        <button class="btn btn-outline btn-lg" data-act="skip" data-id="${s.id}">跳过本区块</button>
      `;
    } else {
      buttons = `
        <button class="btn btn-green btn-xl" data-act="start" data-id="${s.id}">▶ ${ui().esc(startBtnLabel)}</button>
        ${isPaused || s.actual_seconds > 0 ? `<button class="btn btn-outline btn-lg" data-act="stop" data-id="${s.id}">⏹ 结束并记录</button>` : ''}
        <button class="btn btn-primary btn-lg" data-act="complete" data-id="${s.id}">✓ 标记完成</button>
        <button class="btn btn-outline btn-lg" data-act="skip" data-id="${s.id}">跳过</button>
        <button class="btn btn-ghost btn-lg" data-act="edit-time" data-id="${s.id}">调整时长/补录</button>
      `;
    }

    const stepTasks = App.state.detailTasks;
    void stepTasks;

    return `
      <div class="card hero-card ${isRun ? 'is-running' : ''}" id="hero-left">
        <div class="hero-top">
          <div>
            <div class="flex flex-wrap">
              ${statusBadge}
              <span class="pill" style="background:${ui().esc(s.color || '#6366f1')}22;color:${ui().esc(s.color || '#6366f1')}">${ui().esc(s.subject)}</span>
              ${s.is_manual ? '<span class="pill pill-amber">手动补录</span>' : ''}
              <span class="text-muted" style="font-size:0.8rem">${ui().categoryLabel(s.category)}</span>
            </div>
            <div class="hero-name">${ui().esc(s.block_name)}</div>
            <div class="hero-meta">
              <span>计划时段：${ui().esc(rangeText)}</span>
              <span>计划时长：${s.plan_minutes ? s.plan_minutes + ' 分钟' : '不限时'}</span>
              ${s.delayMinutes >= 1 ? `<span class="pill pill-amber">已延迟 ${s.delayMinutes} 分钟</span>` : ''}
            </div>
          </div>
          <div class="tabs" title="切换倒计时 / 正计时显示方式">
            <button class="tab-btn ${mode === 'countdown' ? 'active' : ''}" data-act="mode" data-mode="countdown" ${planSec === null ? 'disabled' : ''}>倒计时</button>
            <button class="tab-btn ${mode === 'countup' ? 'active' : ''}" data-act="mode" data-mode="countup">正计时</button>
          </div>
        </div>

        <div class="timer-main ${mainClass}" id="hero-big-timer" data-session-id="${s.id}">${mainText}</div>
        <div class="timer-sub">
          <span>已用时间：<strong id="hero-elapsed">${ui().fmtClock(elapsed)}</strong>（${ui().fmtDur(elapsed)}）</span>
          ${planSec !== null ? `<span id="hero-plan-state">${planSec - elapsed >= 0 ? '距离计划结束：' + ui().fmtClock(planSec - elapsed) : '已超过计划：' + ui().fmtClock(elapsed - planSec)}</span>` : '<span>开放区块：按节奏自由安排</span>'}
        </div>

        <div id="hero-next-remind">${renderNextReminder(s, nowMs)}</div>

        <div class="step-highlight">
          <div class="step-highlight-label">当前应执行的步骤</div>
          <div class="step-highlight-text" id="hero-current-step">${ui().esc(s.currentStep || '按分段提醒推进')}</div>
        </div>

        <div class="hero-actions">${buttons}</div>
        ${isViewingToday() && !isRun && s.status === 'pending' && Number(s.actual_seconds || 0) === 0 && (s.category === 'exam' || s.category === 'final') && (App.state.settings || {}).auto_start_timer !== false
          ? `<div class="text-muted mt-8" style="font-size:0.8rem">⏱ 已开启到点自动计时：到达 ${ui().esc(s.planned_start || '计划')} 时间若未手动开始，将自动开始计时（手动暂停/结束后不再自动开始）</div>`
          : ''}
      </div>
    `;
  }

  function renderNextReminder(s, nowMs) {
    if (!s.timer_running_since) return '';
    const elapsed = computeElapsed(s, nowMs);
    const planSec = s.plan_minutes ? Number(s.plan_minutes) * 60 : null;
    let best = null;
    for (const r of (s.reminders || [])) {
      if (!r.enabled || r.type === 'clock') continue;
      let inSec = null;
      if (r.type === 'elapsed') inSec = r.value * 60 - elapsed;
      if (r.type === 'remaining' && planSec !== null) inSec = (planSec - elapsed) - r.value * 60;
      if (inSec !== null && inSec > 0 && (!best || inSec < best.inSec)) best = { inSec, msg: r.message };
    }
    if (best && best.inSec <= 7200) {
      const mm = Math.floor(best.inSec / 60);
      const ss = Math.floor(best.inSec % 60);
      return `<div class="next-remind-line">⏭ 下一分段提醒：约 ${mm} 分 ${ss} 秒后 · ${ui().esc(best.msg)}</div>`;
    }
    if (planSec !== null && elapsed < planSec) return '';
    return '';
  }

  function renderSummaryCard(bootDay) {
    const sum = bootDay.summary;
    const settings = bootDay.settings;
    const goalExamSec = Number(settings.daily_goal_exam_hours || 5) * 3600;
    const goalTotalSec = Number(settings.daily_goal_total_hours || 7.5) * 3600;
    const pct = goalExamSec ? Math.min(100, (sum.examSeconds / goalExamSec) * 100) : 0;
    const pctTotal = goalTotalSec ? Math.min(100, (sum.studySeconds / goalTotalSec) * 100) : 0;

    return `
      <div class="card" id="hero-summary">
        <div class="card-header">
          <h3 class="card-title">📌 ${isViewingToday() ? '今日' : ui().esc(bootDay.date)} 概览</h3>
          ${sum.studySeconds >= goalTotalSec && goalTotalSec > 0 ? '<span class="pill pill-green">🎉 已达成总目标</span>' : ''}
        </div>
        <div class="stat-list">
          <div class="stat-line"><span>学习总时长（含期末）</span><strong class="text-accent">${ui().fmtDur(sum.studySeconds)}</strong></div>
          <div class="progress-track"><div class="progress-bar ${sum.studySeconds >= goalTotalSec ? 'green' : ''}" style="width:${pctTotal}%"></div></div>
          <div class="stat-note">含期末目标 ${settings.daily_goal_total_hours} 小时（${Math.round(pctTotal)}%）</div>

          <div class="stat-line mt-8"><span>考研科目净学习</span><strong class="text-green">${ui().fmtDur(sum.examSeconds)}</strong></div>
          <div class="progress-track"><div class="progress-bar green" style="width:${pct}%"></div></div>
          <div class="stat-note">净学习目标 ${settings.daily_goal_exam_hours} 小时（${Math.round(pct)}%）</div>

          <div class="stat-line mt-8"><span>完成区块</span><strong>${sum.completedCount} / ${sum.totalCount}</strong></div>
          <div class="stat-line"><span>跳过 / 超时次数</span><strong>${sum.skippedCount} / <span class="${sum.overtimeCount ? 'text-amber' : ''}">${sum.overtimeCount}</span></strong></div>
          <div class="stat-line"><span>连续打卡</span><strong>🔥 ${App.state.streak} 天</strong></div>
        </div>
        <div class="action-row mt-16">
          <button class="btn btn-outline btn-sm" data-act="go-checkin">去复盘打卡</button>
          <button class="btn btn-ghost btn-sm" data-act="go-settings">修改时间表</button>
        </div>
      </div>
    `;
  }

  function renderDetail(detail) {
    if (!detail) {
      return `<div class="grid-2 section-gap">
        <div class="card"><h3 class="card-title">任务清单</h3><p class="text-muted mt-12">请选择下方区块。</p></div>
        <div class="card"><h3 class="card-title">分段提醒</h3><p class="text-muted mt-12">暂无</p></div>
      </div>`;
    }
    const tasks = detail.tasks || [];
    const doneCount = tasks.filter((t) => t.completed).length;
    const pct = tasks.length ? Math.round((doneCount / tasks.length) * 100) : 0;
    const heroId = (App.state.heroSessionId || '');
    const diff = detail.id !== Number(heroId);

    return `
      <div class="grid-2 section-gap">
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">✅ 任务清单：${ui().esc(detail.block_name)} <span class="card-sub">（已完成 ${doneCount}/${tasks.length}）</span></h3>
            ${diff ? `<button class="btn btn-ghost btn-sm" data-act="select-hero">跟随上方当前区块</button>` : ''}
          </div>
          <div class="progress-track mb-12"><div class="progress-bar green" style="width:${pct}%"></div></div>
          <div class="task-list" id="task-list">
            ${tasks.length ? tasks.map((t, idx) => `
              <label class="task-item ${t.completed ? 'done' : ''} ${!t.completed && tasks.find((x) => !x.completed) && tasks.find((x) => !x.completed).id === t.id ? 'is-current-step' : ''}">
                <input type="checkbox" data-task-id="${t.id}" ${t.completed ? 'checked' : ''} />
                <span class="task-text"><span class="task-index">${idx + 1}.</span>${ui().esc(t.content)}</span>
                <button type="button" class="btn btn-ghost btn-sm" data-del-task="${t.id}" title="删除此条任务">删除</button>
              </label>
            `).join('') : '<p class="text-muted">该区块还没有任务项，可在下方添加。</p>'}
          </div>
          <div class="flex mt-12" style="gap:8px">
            <input type="text" id="new-task-input" placeholder="添加一条临时任务，例如：再做 10 道二叉树选择题" />
            <button class="btn btn-outline" data-act="add-task" data-session-id="${detail.id}">添加任务</button>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <h3 class="card-title">🔔 分段提醒规则</h3>
            <span class="card-sub">计时开始后按实际进行时间触发</span>
          </div>
          <div class="rule-list">
            ${(detail.reminders || []).length ? detail.reminders.map((r) => `
              <div class="rule-item ${r.enabled === false ? 'disabled' : ''}">
                <span class="rule-tag">${ui().esc(ui().ruleTypeLabel(r))}</span>
                <span>${ui().esc(r.message)}</span>
                ${r.enabled === false ? '<span class="pill pill-muted">已关闭</span>' : ''}
              </div>
            `).join('') : '<p class="text-muted">暂无分段提醒规则。</p>'}
            <div class="rule-item" style="background:transparent;border-style:dashed">
              <span class="rule-tag">自动提醒</span>
              <span>区块到点（${ui().esc(detail.planned_start || '-')}）提醒开始；计划结束时间提醒收尾；倒计时归零提醒完成。</span>
            </div>
          </div>
          <div class="action-row mt-16">
            <button class="btn btn-outline btn-sm" data-act="edit-block-rules" data-block-id="${ui().esc(detail.block_id || '')}">编辑此区块的提醒规则</button>
            <button class="btn btn-ghost btn-sm" data-act="test-remind">🔔 测试提醒</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderRowActions(s) {
    const name = ui().esc(s.block_name);
    if (s.isRunning) {
      return `
        <button class="btn btn-amber btn-sm" data-act="pause" data-id="${s.id}">暂停</button>
        <button class="btn btn-green btn-sm" data-act="stop" data-id="${s.id}">结束并记录</button>
      `;
    }
    if (s.status === 'paused') {
      return `
        <button class="btn btn-primary btn-sm" data-act="start" data-id="${s.id}">继续 ${name}</button>
        <button class="btn btn-green btn-sm" data-act="stop" data-id="${s.id}">结束并记录</button>
        <button class="btn btn-outline btn-sm" data-act="edit-time" data-id="${s.id}">改时长</button>
      `;
    }
    if (s.status === 'pending') {
      return `
        <button class="btn btn-primary btn-sm" data-act="start" data-id="${s.id}">开始 ${name}</button>
        <button class="btn btn-ghost btn-sm" data-act="complete" data-id="${s.id}">标记完成</button>
        <button class="btn btn-ghost btn-sm" data-act="skip" data-id="${s.id}">跳过</button>
        <button class="btn btn-ghost btn-sm" data-act="edit-time" data-id="${s.id}">补录时长</button>
      `;
    }
    return `
      <button class="btn btn-ghost btn-sm" data-act="start" data-id="${s.id}">继续计时</button>
      <button class="btn btn-ghost btn-sm" data-act="edit-time" data-id="${s.id}">改时长</button>
      <button class="btn btn-ghost btn-sm" data-act="reset" data-id="${s.id}">重置状态</button>
    `;
  }

  function renderTimeline(sessions) {
    return `
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">🕒 今日时间轴
            <span class="card-sub">${ui().esc(App.state.viewDate || App.state.today)} · ${App.state.templateType === 'weekend' ? '周末模板' : '工作日模板'}</span>
          </h3>
          <div class="action-row">
            <button class="btn btn-outline btn-sm" data-act="sync-today" title="把最新时间表应用到今日尚未开始的区块">同步模板到今日未开始</button>
            <button class="btn btn-primary btn-sm" data-act="manual-new">＋ 手动补录学习记录</button>
          </div>
        </div>
        <div class="timeline-list" id="timeline-list">
          ${sessions.map((s) => {
            const sel = App.state.selectedSessionId === s.id;
            return `
              <div class="timeline-item ${s.isRunning ? 'running' : ''} ${sel ? 'selected' : ''} ${s.status === 'skipped' ? 'skipped' : ''}" data-row-id="${s.id}" style="cursor:pointer">
                <div class="tl-time">
                  <div class="tl-time-start">${ui().esc(s.planned_start || '补录')}</div>
                  <div class="tl-time-end">${ui().esc(s.planned_end || (s.plan_minutes ? '' : '之后'))}</div>
                </div>
                <div class="tl-bar" style="background:${ui().esc(s.color || '#6366f1')}"></div>
                <div class="tl-main">
                  <div class="tl-title-row">
                    <span class="tl-name">${ui().esc(s.block_name)}</span>
                    <span class="pill pill-muted">${ui().esc(s.subject)}</span>
                    ${ui().statusPill(s.status)}
                    ${s.is_manual ? '<span class="pill pill-amber">手动补录</span>' : ''}
                    ${s.delayMinutes >= 1 && s.status === 'pending' ? `<span class="pill pill-amber">已延迟 ${s.delayMinutes} 分钟</span>` : ''}
                    ${s.plan_minutes && s.elapsedSeconds > s.plan_minutes * 60 && s.status === 'running' ? '<span class="pill pill-amber">超时中</span>' : ''}
                  </div>
                  <div class="tl-tags">
                    <span class="tl-sub">计划 ${s.plan_minutes ? s.plan_minutes + ' 分钟' : '开放'} · 任务 ${s.tasks.filter((t) => t.completed).length}/${s.tasks.length}</span>
                    ${s.review ? `<span class="tl-sub">备注：${ui().esc(s.review)}</span>` : ''}
                  </div>
                </div>
                <div class="tl-right">
                  <div class="tl-dur">实际已用：<strong>${ui().fmtDur(s.elapsedSeconds, true)}</strong></div>
                  <div class="tl-actions" data-stop-click="1">
                    ${isViewingToday() ? renderRowActions(s) : `<button class="btn btn-ghost btn-sm" data-act="edit-time" data-id="${s.id}">查看/修改</button>`}
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  function render(container) {
    const d = App.state.todayData;
    if (!d) {
      container.innerHTML = '<div class="loading-placeholder">正在读取今日计划…</div>';
      return;
    }
    const sessions = d.sessions || [];
    // 计算焦点区块：优先正在计时 -> 选中 -> 当前推荐
    let selected = sessions.find((s) => s.id === App.state.selectedSessionId) || null;
    let hero = sessions.find((s) => s.isRunning) || selected || sessions.find((s) => s.id === d.current?.id) || d.current || sessions[0] || null;
    if (!selected) selected = hero;
    if (hero) App.state.heroSessionId = hero.id;

    container.innerHTML = `
      ${renderDndWarning()}
      <div class="flex space-between mb-12 flex-wrap">
        <div class="flex">
          <label class="text-muted" style="font-size:0.85rem">查看日期：</label>
          <input type="date" id="today-date-picker" value="${ui().esc(d.date)}" style="width:auto;padding:5px 10px" />
          ${!isViewingToday() ? `<button class="btn btn-sm btn-outline" data-act="back-today">回到今天</button>` : ''}
        </div>
        <div class="text-muted" style="font-size:0.84rem">提示：点击时间轴中的区块可查看/勾选它的任务清单；计时开始后顶部大卡锁定显示计时区块。</div>
      </div>
      <div class="grid-hero">
        <div id="hero-left-wrap">${renderHero(hero, { settings: d.settings })}</div>
        ${renderSummaryCard(d)}
      </div>
      <div id="detail-wrap">${renderDetail(selected)}</div>
      ${renderTimeline(sessions)}
    `;
  }

  function renderDndWarning() {
    const s = App.state.settings || {};
    if (!s.notify_system && !App.state.dismissedNoSysWarn) {
      return `<div class="alert alert-warn flex space-between flex-wrap">
        <span>⚠️ 系统桌面通知未开启：最小化到托盘后可能看不到提醒弹窗。建议开启系统通知并允许 Windows 通知权限。</span>
        <div class="flex"><button class="btn btn-sm btn-primary" data-act="go-remind-setting">去开启</button><button class="btn btn-sm btn-ghost" data-act="dismiss-sys-warn">知道了</button></div>
      </div>`;
    }
    return '';
  }

  // 每秒局部刷新计时文字，不重建 DOM、不打扰输入
  function tick(nowMs) {
    const d = App.state.todayData;
    if (!d || !d.sessions || App.state.page !== 'today') return;

    const timerEl = document.getElementById('hero-big-timer');
    if (timerEl) {
      const sid = Number(timerEl.getAttribute('data-session-id'));
      const s = d.sessions.find((x) => x.id === sid);
      if (s) {
        const elapsed = computeElapsed(s, nowMs);
        const planSec = s.plan_minutes ? Number(s.plan_minutes) * 60 : null;
        const mode = d.settings.timer_display_mode || 'countdown';
        const isRun = !!s.timer_running_since;
        const elEl = document.getElementById('hero-elapsed');
        if (elEl) elEl.textContent = ui().fmtClock(elapsed);
        const ps = document.getElementById('hero-plan-state');
        if (ps && planSec !== null) ps.textContent = planSec - elapsed >= 0 ? '距离计划结束：' + ui().fmtClock(planSec - elapsed) : '已超过计划：' + ui().fmtClock(elapsed - planSec);

        if (s.status === 'skipped') {
          timerEl.textContent = '已跳过';
        } else if (mode === 'countdown' && planSec !== null) {
          const rem = planSec - elapsed;
          timerEl.textContent = rem < 0 ? `+${ui().fmtClock(-rem)}` : ui().fmtClock(rem);
          timerEl.classList.toggle('countdown-urgent', isRun && rem < 0);
        } else {
          timerEl.textContent = ui().fmtClock(elapsed);
        }
        const nr = document.getElementById('hero-next-remind');
        if (nr && s.timer_running_since) nr.innerHTML = renderNextReminder(s, nowMs);
      }
    }

    // 检查状态是否发生变化（例如计时跨入超时）需要局部更新状态标签
    const run = d.sessions.find((x) => x.timer_running_since);
    if (run) {
      const elapsed = computeElapsed(run, nowMs);
      const planSec = run.plan_minutes ? run.plan_minutes * 60 : null;
      if (planSec && elapsed > planSec && !App.state._overtimeNotifiedFor?.[run.id]) {
        App.state._overtimeNotifiedFor = App.state._overtimeNotifiedFor || {};
        App.state._overtimeNotifiedFor[run.id] = true;
        // 状态从进行中进入超时：轻量刷新一次
        if (App.refreshTodaySoft) App.refreshTodaySoft();
      }
    }
  }

  async function handleAction(act, el) {
    const id = Number(el.getAttribute('data-id'));
    const todayData = App.state.todayData;
    try {
      if (act === 'start') {
        const target = todayData.sessions.find((s) => s.id === id);
        // 若已有别的区块在计时，让用户选择如何处理当前计时
        const running = todayData.sessions.find((s) => s.isRunning && s.id !== id);
        let switchMode = 'end';
        if (running) {
          switchMode = await chooseSwitchMode(running.block_name, target.block_name);
          if (!switchMode) return;
        }
        App.state.selectedSessionId = id;
        await api().startTimer(id, switchMode);
        await App.refreshAll(true);
        ui().toast(`已开始计时：${target.block_name}`, '计时由主进程保持，切后台/最小化到托盘不会停止。', 'green');
      } else if (act === 'pause') {
        await api().pauseTimer(id || null);
        await App.refreshAll(true);
        ui().toast('计时已暂停', '已学时长已保存，点击「继续」接着学。');
      } else if (act === 'stop') {
        const s = todayData.sessions.find((x) => x.id === id);
        const res = await api().stopTimer(id || null, null);
        await App.refreshAll(true);
        ui().toast('已结束并保存记录', `${s ? s.block_name : ''}：实际学习 ${ui().fmtDur(res ? res.actual_seconds : 0)}，状态：${res && res.status === 'overtime' ? '超时完成' : '已完成'}。`, 'green');
      } else if (act === 'complete') {
        await api().markComplete(id);
        await App.refreshAll(true);
        ui().toast('已标记完成 ✓', '', 'green');
      } else if (act === 'skip') {
        const ok = await ui().confirmDialog({
          title: '跳过此学习区块？',
          message: '确定跳过该区块吗？',
          detail: '跳过后今天不再提醒该区块开始/结束，统计完成率按未开始计入分母。误操作可在「改时长」中改回未开始。',
          confirmText: '确认跳过',
        });
        if (!ok) return;
        await api().skipSession(id);
        await App.refreshAll(true);
      } else if (act === 'reset') {
        await api().resetToPending(id);
        await App.refreshAll(true);
        ui().toast('已重置为未开始', '之前已产生的实际时长仍保留。');
      } else if (act === 'mode') {
        const mode = el.getAttribute('data-mode');
        await api().updateSettings({ timer_display_mode: mode });
        await App.refreshAll(true);
      } else if (act === 'edit-time') {
        openSessionEditModal(id);
      } else if (act === 'manual-new') {
        openManualModal();
      } else if (act === 'add-task') {
        const sid = Number(el.getAttribute('data-session-id'));
        const input = document.getElementById('new-task-input');
        const val = input ? input.value.trim() : '';
        if (!val) { input && input.focus(); return; }
        await api().addTask(sid, val);
        await App.refreshTodaySoft();
        setTimeout(() => { const i = document.getElementById('new-task-input'); if (i) i.focus(); }, 60);
      } else if (act === 'sync-today') {
        const ok = await ui().confirmDialog({
          title: '同步模板到今日未开始区块？',
          message: '将用当前时间表的最新配置覆盖「今日尚未开始且未计时」的区块（名称、时间、时长、提醒、未勾选的任务步骤）。',
          detail: '已经开始、正在计时、已完成或手动补录过的记录完全不受影响。',
          confirmText: '立即同步',
        });
        if (!ok) return;
        const n = await api().syncTodayPending();
        await App.refreshAll(true);
        ui().toast('同步完成', `已更新 ${n} 个未开始区块。`, 'green');
      } else if (act === 'edit-block-rules') {
        const bid = el.getAttribute('data-block-id');
        if (bid) {
          const block = await findTemplateBlock(bid);
          if (block) openBlockRulesQuickModal(block);
          else ui().toast('未找到对应模板区块', '该区块可能是手动补录的临时记录，可在设置→时间表中编辑模板提醒。', 'amber');
        } else {
          ui().toast('该记录无关联模板区块', '这是手动补录的记录；分段提醒基于模板区块生效。', 'amber');
        }
      } else if (act === 'test-remind') {
        App.triggerTestReminder();
      } else if (act === 'go-checkin') {
        App.switchPage('checkin');
      } else if (act === 'go-settings') {
        App.state.settingsTab = 'schedule';
        App.switchPage('settings');
      } else if (act === 'go-remind-setting') {
        App.state.settingsTab = 'remind';
        App.switchPage('settings');
      } else if (act === 'dismiss-sys-warn') {
        App.state.dismissedNoSysWarn = true;
        App.refreshTodaySoft();
      } else if (act === 'back-today') {
        App.state.viewDate = App.state.today;
        App.state.selectedSessionId = null;
        await App.refreshTodaySoft();
      } else if (act === 'select-hero') {
        App.state.selectedSessionId = App.state.heroSessionId;
        App.refreshTodaySoft();
      }
    } catch (err) { ui().handleErr(err); }
  }

  function chooseSwitchMode(oldName, newName) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; ui().closeModal(); resolve(v); };
      ui().openModal({
        title: '切换正在计时的区块',
        onClose: () => { if (!done) { done = true; resolve(null); } },
        body: `
          <p style="line-height:1.6">「<strong>${ui().esc(oldName)}</strong>」正在计时中。现在开始「<strong>${ui().esc(newName)}</strong>」，希望如何处理当前区块？</p>
        `,
        footer: `
          <button class="btn" id="sw-cancel">取消</button>
          <button class="btn btn-amber" id="sw-pause">暂停当前并切换（保留进度）</button>
          <button class="btn btn-primary" id="sw-end">结束当前并保存，开始新区块</button>
        `,
        onMount(root) {
          root.querySelector('#sw-cancel').addEventListener('click', () => finish(null));
          root.querySelector('#sw-pause').addEventListener('click', () => finish('pause'));
          root.querySelector('#sw-end').addEventListener('click', () => finish('end'));
        },
      });
    });
  }

  async function findTemplateBlock(blockId) {
    const wd = await api().listBlocks('weekday');
    const we = await api().listBlocks('weekend');
    return wd.find((b) => b.id === blockId) || we.find((b) => b.id === blockId) || null;
  }

  function openBlockRulesQuickModal(block) {
    const rowsHtml = block.reminders.map((r, i) => renderRuleRowHtml(r, i)).join('');
    ui().openModal({
      title: `编辑提醒规则：${block.name}`,
      wide: true,
      body: `
        <div class="alert alert-info">提示：此处编辑的是模板区块「${ui().esc(block.name)}」的默认提醒规则，保存后默认对之后新生成的日期生效（不影响今天已生成的实例；如需今天立即生效可点时间轴上方「同步模板到今日未开始」）。</div>
        <div id="qr-list">${rowsHtml}</div>
        <button type="button" class="btn btn-sm btn-outline mt-8" id="qr-add">＋ 添加提醒规则</button>
      `,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="qr-save">保存提醒规则</button>`,
      onMount(root) {
        const listEl = root.querySelector('#qr-list');
        bindRuleRowEvents(listEl);
        root.querySelector('#qr-add').addEventListener('click', () => {
          const div = document.createElement('div');
          div.innerHTML = renderRuleRowHtml({ type: 'elapsed', value: 30, message: '', enabled: true }, Date.now());
          const node = div.firstElementChild;
          listEl.appendChild(node);
          bindRuleRowEvents(listEl);
        });
        root.querySelector('#qr-save').addEventListener('click', async () => {
          try {
            const reminders = readRulesFromContainer(listEl);
            await api().saveBlock({
              ...block,
              steps: block.steps.join('\n'),
              reminders,
            });
            ui().closeModal();
            ui().toast('提醒规则已保存', '新规则将对后续新生成的日期生效。', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function renderRuleRowHtml(r, idx) {
    const isClock = r.type === 'clock';
    return `
      <div class="rule-editor-row" data-rule-row="${idx}">
        <select data-r-type>
          <option value="elapsed" ${r.type === 'elapsed' ? 'selected' : ''}>已进行 X 分钟</option>
          <option value="remaining" ${r.type === 'remaining' ? 'selected' : ''}>剩余 X 分钟</option>
          <option value="clock" ${isClock ? 'selected' : ''}>固定时刻 HH:MM</option>
        </select>
        <input ${isClock ? 'type="time"' : 'type="number" min="1" max="1440" step="1"'} data-r-value value="${ui().esc(r.value)}" />
        <input type="text" data-r-msg placeholder="提醒文案（留空自动生成）" value="${ui().esc(r.message || '')}" />
        <label class="flex" style="font-size:0.8rem;justify-content:center"><input type="checkbox" data-r-enabled ${r.enabled !== false ? 'checked' : ''} style="width:auto" />启用</label>
        <button type="button" class="btn btn-sm btn-ghost" data-r-del>删除</button>
      </div>
    `;
  }

  function bindRuleRowEvents(container) {
    container.querySelectorAll('[data-rule-row]').forEach((row) => {
      if (row.dataset.bound) return;
      row.dataset.bound = '1';
      const typeSel = row.querySelector('[data-r-type]');
      const valInput = row.querySelector('[data-r-value]');
      typeSel.addEventListener('change', () => {
        if (typeSel.value === 'clock') {
          valInput.type = 'time';
          valInput.removeAttribute('min'); valInput.removeAttribute('max');
          valInput.value = '20:00';
        } else {
          valInput.type = 'number';
          valInput.setAttribute('min', '1');
          valInput.setAttribute('max', '1440');
          valInput.value = typeSel.value === 'elapsed' ? '70' : '30';
        }
      });
      row.querySelector('[data-r-del]').addEventListener('click', () => row.remove());
    });
  }

  function readRulesFromContainer(container) {
    const out = [];
    container.querySelectorAll('[data-rule-row]').forEach((row) => {
      const type = row.querySelector('[data-r-type]').value;
      const rawVal = row.querySelector('[data-r-value]').value;
      const message = row.querySelector('[data-r-msg]').value.trim();
      const enabled = row.querySelector('[data-r-enabled]').checked;
      out.push({ type, value: type === 'clock' ? rawVal : Number(rawVal), message, enabled });
    });
    return out;
  }

  function openSessionEditModal(id) {
    const d = App.state.todayData;
    const s = d.sessions.find((x) => x.id === id);
    if (!s) return;
    ui().openModal({
      title: `修改学习记录：${s.block_name}`,
      body: `
        <div class="alert alert-info">修改「实际学习分钟数」会保存为手动调整记录（显示「手动补录/修改」标记）。</div>
        <div class="form-row">
          <div class="field"><label>区块名称</label><input type="text" id="es-name" value="${ui().esc(s.block_name)}" /></div>
          <div class="field"><label>科目</label><input type="text" id="es-subject" list="subject-list-global" value="${ui().esc(s.subject)}" /></div>
        </div>
        <div class="form-row-3">
          <div class="field">
            <label>分类（决定统计口径）</label>
            <select id="es-category">
              <option value="exam" ${s.category === 'exam' ? 'selected' : ''}>考研科目（计入净学习）</option>
              <option value="final" ${s.category === 'final' ? 'selected' : ''}>期末复习（计入总学习）</option>
              <option value="life" ${s.category === 'life' ? 'selected' : ''}>休息/生活（不计学习）</option>
            </select>
          </div>
          <div class="field"><label>计划时长（分钟，可空）</label><input type="number" id="es-plan" min="1" max="1440" value="${s.plan_minutes ?? ''}" /></div>
          <div class="field"><label>实际学习分钟数</label><input type="number" id="es-actual" min="0" max="1440" step="1" value="${Math.round(s.elapsedSeconds / 60)}" /></div>
        </div>
        <div class="form-row">
          <div class="field">
            <label>状态</label>
            <select id="es-status">
              ${['pending', 'running', 'paused', 'completed', 'skipped', 'overtime'].map((st) => {
                const labels = { pending: '未开始', running: '进行中（立即开始计时）', paused: '已暂停', completed: '已完成', skipped: '跳过', overtime: '超时' };
                return `<option value="${st}" ${s.status === st ? 'selected' : ''}>${labels[st]}</option>`;
              }).join('')}
            </select>
          </div>
          <div class="field"><label>复盘备注（选填）</label><input type="text" id="es-review" value="${ui().esc(s.review || '')}" placeholder="例如：二重积分还需巩固" /></div>
        </div>
      `,
      footer: `
        <button class="btn btn-danger-outline" id="es-delete" style="margin-right:auto">删除此记录</button>
        <button class="btn" data-close="1">取消</button>
        <button class="btn btn-primary" id="es-save">保存修改</button>
      `,
      onMount(root) {
        root.querySelector('#es-save').addEventListener('click', async () => {
          try {
            const planVal = root.querySelector('#es-plan').value;
            await api().updateSession(id, {
              blockName: root.querySelector('#es-name').value,
              subject: root.querySelector('#es-subject').value,
              category: root.querySelector('#es-category').value,
              planMinutes: planVal === '' ? null : Number(planVal),
              actualMinutes: Number(root.querySelector('#es-actual').value),
              status: root.querySelector('#es-status').value,
              review: root.querySelector('#es-review').value,
            });
            ui().closeModal();
            await App.refreshAll(true);
            ui().toast('学习记录已保存', '', 'green');
          } catch (e) { ui().handleErr(e); }
        });
        root.querySelector('#es-delete').addEventListener('click', async () => {
          const ok = await ui().confirmDialog({
            title: '删除这条学习记录？',
            message: `确定删除「${s.block_name}」（${s.date}，已用 ${ui().fmtDur(s.elapsedSeconds)}）吗？`,
            detail: '删除后该条记录将从统计和导出中移除。若只是不想今天做，建议点「跳过」而不是删除。',
            confirmText: '确认删除记录',
            danger: true,
          });
          if (!ok) return;
          try {
            await api().deleteSession(id);
            ui().closeModal();
            await App.refreshAll(true);
            ui().toast('记录已删除', '', 'amber');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function openManualModal() {
    const today = App.state.today;
    const defaultDate = App.state.viewDate || today;
    ui().openModal({
      title: '手动补录学习记录',
      body: `
        <div class="alert alert-info" id="mm-tip">${defaultDate < today ? '补记过去日期的学习记录会自动标记为「手动补录」。' : '手动补录的记录会标记「手动补录」，并计入统计与科目占比。'}</div>
        <div class="form-row">
          <div class="field"><label>学习日期</label><input type="date" id="mm-date" value="${ui().esc(defaultDate)}" /></div>
          <div class="field"><label>区块名称</label><input type="text" id="mm-name" placeholder="例如：数学真题补练" value="" /></div>
        </div>
        <div class="form-row-3">
          <div class="field"><label>科目</label><input type="text" id="mm-subject" list="subject-list-global" value="数学二" /></div>
          <div class="field">
            <label>分类</label>
            <select id="mm-category">
              <option value="exam">考研科目（计入净学习）</option>
              <option value="final">期末复习（计入总学习）</option>
              <option value="life">休息/生活（不计学习）</option>
            </select>
          </div>
          <div class="field"><label>实际学习时长（分钟）*</label><input type="number" id="mm-min" min="1" max="1440" value="60" /></div>
        </div>
        <div class="form-row">
          <div class="field"><label>对应计划时段（选填，如 09:30）</label><input type="time" id="mm-start" /></div>
          <div class="field"><label>计划时长（分钟，选填）</label><input type="number" id="mm-plan" min="1" placeholder="例如 120" /></div>
        </div>
        <div class="field"><label>复盘备注（选填）</label><textarea id="mm-review" placeholder="今天补练了哪些内容、掌握了什么…"></textarea></div>
      `,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="mm-save">保存补录记录</button>`,
      onMount(root) {
        const dateInput = root.querySelector('#mm-date');
        dateInput.addEventListener('change', () => {
          root.querySelector('#mm-tip').textContent = dateInput.value < today
            ? '补记过去日期的学习记录会自动标记为「手动补录」。'
            : '手动补录的记录会标记「手动补录」，并计入统计与科目占比。';
        });
        root.querySelector('#mm-save').addEventListener('click', async () => {
          try {
            const name = root.querySelector('#mm-name').value.trim();
            const subject = root.querySelector('#mm-subject').value.trim();
            await api().createManual({
              date: dateInput.value,
              blockName: name || `${subject}补录`,
              subject,
              category: root.querySelector('#mm-category').value,
              actualMinutes: Number(root.querySelector('#mm-min').value),
              plannedStart: root.querySelector('#mm-start').value || null,
              planMinutes: root.querySelector('#mm-plan').value ? Number(root.querySelector('#mm-plan').value) : null,
              review: root.querySelector('#mm-review').value,
            });
            ui().closeModal();
            if (dateInput.value !== App.state.viewDate) {
              App.state.viewDate = dateInput.value;
            }
            await App.refreshAll(true);
            ui().toast('补录成功', `已保存 ${dateInput.value} 的学习记录（标记为手动补录）。`, 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  async function mount(container) {
    await App.refreshTodaySoft(true);
    render(container);
    bindEvents(container);
  }

  let bound = false;
  function bindEvents(container) {
    if (bound) return;
    bound = true;

    // 事件委托挂在 page-content（容器内容变化不丢事件）
    const root = document.getElementById('page-content');
    root.addEventListener('click', async (e) => {
      if (App.state.page !== 'today') return;
      const taskDelBtn = e.target.closest('[data-del-task]');
      if (taskDelBtn) {
        e.preventDefault();
        e.stopPropagation();
        try {
          await api().deleteTask(Number(taskDelBtn.getAttribute('data-del-task')));
          await App.refreshTodaySoft();
        } catch (err) { ui().handleErr(err); }
        return;
      }

      const actEl = e.target.closest('[data-act]');
      if (actEl) {
        e.stopPropagation();
        await handleAction(actEl.getAttribute('data-act'), actEl);
        return;
      }

      // 点击时间轴某一行 -> 选中它查看任务清单
      const row = e.target.closest('[data-row-id]');
      if (row) {
        App.state.selectedSessionId = Number(row.getAttribute('data-row-id'));
        App.refreshTodaySoft();
      }
    });

    root.addEventListener('change', async (e) => {
      if (App.state.page !== 'today') return;
      if (e.target.id === 'today-date-picker') {
        App.state.viewDate = e.target.value || App.state.today;
        App.state.selectedSessionId = null;
        await App.refreshTodaySoft();
        return;
      }
      if (e.target.matches('[data-task-id]')) {
        const tid = Number(e.target.getAttribute('data-task-id'));
        try {
          await api().toggleTask(tid, e.target.checked);
          await App.refreshTodaySoft();
        } catch (err) { ui().handleErr(err); }
      }
    });

    root.addEventListener('keydown', (e) => {
      if (App.state.page !== 'today') return;
      if (e.key === 'Enter' && e.target && e.target.id === 'new-task-input') {
        e.preventDefault();
        const btn = root.querySelector('[data-act="add-task"]');
        if (btn) handleAction('add-task', btn);
      }
    });
  }

  App.pages.today = { mount, render, tick };
  // 暴露给时间轴设置页复用的小组件工具
  App.ui.buildRuleRowsHtml = (reminders) => reminders.map((r, i) => renderRuleRowHtml(r, i)).join('');
  App.ui.bindRuleRows = bindRuleRowEvents;
  App.ui.readRulesFromContainer = readRulesFromContainer;
  App.ui.renderRuleRowHtml = renderRuleRowHtml;
})();
