'use strict';
/* 统计分析页：今日/本周/本月、目标达成、科目占比（环形图+柱状条）、近 30 天折线、超时统计 */

window.App = window.App || {};
App.pages = App.pages || {};

(function () {
  const ui = () => App.ui;
  const api = () => App.api;

  function rangeCard(title, icon, s, goalExamH) {
    return `
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">${icon} ${title}</h3>
          <span class="card-sub">${ui().esc(s.fromDate.slice(5))}${s.fromDate !== s.toDate ? ' ~ ' + ui().esc(s.toDate.slice(5)) : ''}</span>
        </div>
        <div class="stat-list">
          <div class="stat-line"><span>学习总时长（含期末）</span><strong class="text-accent" style="font-size:1.3rem">${ui().fmtDur(s.studySeconds)}</strong></div>
          <div class="stat-line"><span>考研科目净学习</span><strong class="text-green">${ui().fmtDur(s.examSeconds)}</strong></div>
          <div class="stat-line"><span>期末复习时长</span><strong>${ui().fmtDur(s.finalSeconds)}</strong></div>
          <div class="stat-line"><span>完成区块 / 总区块</span><strong>${s.completedCount} / ${s.totalCount}</strong></div>
          <div class="progress-track"><div class="progress-bar" style="width:${(s.completionRate * 100).toFixed(1)}%"></div></div>
          <div class="stat-line"><span>完成率 / 跳过</span><strong>${Math.round(s.completionRate * 100)}% <span class="text-muted" style="font-size:0.8rem">/ 跳过 ${s.skippedCount}</span></strong></div>
          <div class="stat-line"><span>超时区块次数</span><strong class="${s.overtimeCount ? 'text-amber' : ''}">${s.overtimeCount} 次</strong></div>
          ${title === '今日' ? `<div class="stat-note">考研净学习目标参考：${goalExamH} 小时/天</div>` : ''}
          ${s.manualSeconds > 0 ? `<div class="stat-note">其中手动补录/修改时长：${ui().fmtDur(s.manualSeconds)}</div>` : ''}
        </div>
      </div>
    `;
  }

  function renderBreakdownSection(container, bd) {
    const items = bd.items || [];
    const hours = (bd.totalSeconds / 3600).toFixed(1) + 'h';
    const wrap = container.querySelector('#bd-content');
    if (!wrap) return;
    wrap.innerHTML = items.length ? `
      <div class="flex flex-wrap" style="gap:28px;align-items:center">
        <div style="flex-shrink:0;margin:0 auto">${App.charts.donut(items, { size: 220, centerTop: '学习时长', centerVal: hours })}</div>
        <div class="breakdown-list" style="min-width:260px">
          ${items.map((it) => `
            <div>
              <div class="bd-item-row">
                <span><span class="legend-dot" style="background:${ui().esc(it.color)}"></span><strong>${ui().esc(it.subject)}</strong></span>
                <span>${ui().fmtDur(it.seconds)} · <strong>${it.percentage.toFixed(1)}%</strong></span>
              </div>
              <div class="progress-track"><div class="progress-bar" style="width:${it.percentage.toFixed(1)}%;background:${ui().esc(it.color)}"></div></div>
            </div>
          `).join('')}
        </div>
      </div>
    ` : '<p class="text-muted" style="padding:20px 0">该时间段还没有计入学习科目的记录（吃饭、休息等不计入学习时长）。开始计时或手动补录后即可看到占比分析。</p>';
  }

  function render(container) {
    const ov = App.state.statsOverview;
    if (!ov) {
      container.innerHTML = '<div class="loading-placeholder">正在计算统计数据…</div>';
      return;
    }
    const g = ov.goal;
    const s = App.state.settings || {};
    const goalExamH = s.daily_goal_exam_hours || 5;
    const goalTotalH = s.daily_goal_total_hours || 7.5;
    const curRange = App.state.breakdownRange || 'week';
    const bd = ov.breakdown[curRange] || ov.breakdown.week;

    container.innerHTML = `
      <div class="grid-2 section-gap">
        <div class="card ${g.examAchieved ? 'hero-card is-running' : ''}">
          <div class="card-header">
            <h3 class="card-title">🎯 今日考研科目净学习目标</h3>
            ${g.examAchieved ? '<span class="pill pill-green">🎉 已达成！太棒了</span>' : `<span class="pill pill-blue">${Math.round(g.examPercent)}%</span>`}
          </div>
          <div class="flex space-between mb-8">
            <strong style="font-size:1.5rem">${ui().fmtDur(ov.today.examSeconds)}</strong>
            <span class="text-muted">目标 ${goalExamH} 小时（数学二 / 408 / 英语二等考研科目）</span>
          </div>
          <div class="progress-track" style="height:12px"><div class="progress-bar ${g.examAchieved ? 'green' : ''}" style="width:${g.examPercent}%"></div></div>
          ${g.examAchieved ? '<div class="mt-8 text-green" style="font-size:0.88rem">✨ 今日净学习时长已达标！可以适当放松，或巩固一下错题。</div>' : `<div class="mt-8 text-muted" style="font-size:0.86rem">距离考研净学习目标还差 ${ui().fmtDur(Math.max(0, g.examGoalSeconds - ov.today.examSeconds))}，加油！</div>`}
        </div>

        <div class="card ${g.totalAchieved ? 'hero-card is-running' : ''}">
          <div class="card-header">
            <h3 class="card-title">📚 含期末复习每日总学习目标</h3>
            ${g.totalAchieved ? '<span class="pill pill-green">🎉 已达成！</span>' : `<span class="pill pill-amber">${Math.round(g.totalPercent)}%</span>`}
          </div>
          <div class="flex space-between mb-8">
            <strong style="font-size:1.5rem">${ui().fmtDur(ov.today.studySeconds)}</strong>
            <span class="text-muted">目标 ${goalTotalH} 小时（考研科目 + 期末复习）</span>
          </div>
          <div class="progress-track" style="height:12px"><div class="progress-bar ${g.totalAchieved ? 'green' : 'amber'}" style="width:${g.totalPercent}%"></div></div>
          ${g.totalAchieved ? '<div class="mt-8 text-green" style="font-size:0.88rem">✨ 含期末复习的总学习时长已达标！</div>' : `<div class="mt-8 text-muted" style="font-size:0.86rem">距离总学习目标还差 ${ui().fmtDur(Math.max(0, g.totalGoalSeconds - ov.today.studySeconds))}。期末结束后可在设置里调整目标。</div>`}
        </div>
      </div>

      <div class="grid-3 section-gap">
        ${rangeCard('今日', '📅', ov.today, goalExamH)}
        ${rangeCard('本周', '📆', ov.week, goalExamH)}
        ${rangeCard('本月', '🗓', ov.month, goalExamH)}
      </div>

      <div class="card section-gap">
        <div class="card-header">
          <h3 class="card-title">📊 各科时长占比</h3>
          <div class="tabs" id="bd-range-tabs">
            ${[['today', '今日'], ['week', '本周'], ['month', '本月'], ['30d', '近 30 天']].map(([k, label]) =>
              `<button class="tab-btn ${curRange === k ? 'active' : ''}" data-bd-range="${k}">${label}</button>`).join('')}
          </div>
        </div>
        <div id="bd-content"></div>
      </div>

      <div class="card section-gap">
        <div class="card-header">
          <h3 class="card-title">📈 近 30 天学习时长趋势</h3>
          <div class="legend-row">
            <span><span class="legend-dot" style="background:#3b82f6"></span>考研科目净学习</span>
            <span><span class="legend-dot" style="background:#f59e0b"></span>含期末总学习</span>
            <span><span class="legend-dot" style="background:#10b981"></span>考研净学习目标线（${goalExamH}h）</span>
          </div>
        </div>
        ${App.charts.line30d(ov.trend30d, Number(goalExamH))}
        <p class="text-muted" style="font-size:0.8rem;margin-bottom:0">鼠标悬停在数据圆点上可查看当天具体学习小时数。口径：学习总时长包含期末复习，不包含吃饭、午休和纯休息。</p>
      </div>

      <div class="card">
        <div class="card-header"><h3 class="card-title">⏱ 本月超时情况</h3><span class="card-sub">实际时长超过计划时长或结束时标记为超时的区块</span></div>
        ${ov.overtimeMonth.length ? `
          <table class="simple-table">
            <thead><tr><th>区块名称</th><th>超时次数</th><th>累计超出时长</th></tr></thead>
            <tbody>
              ${ov.overtimeMonth.map((x) => `<tr><td><strong>${ui().esc(x.blockName)}</strong></td><td>${x.count} 次</td><td>${ui().fmtDur(x.overtimeSeconds)}</td></tr>`).join('')}
            </tbody>
          </table>
        ` : '<p class="text-green" style="margin:6px 0">本月暂无超时记录，时间掌控得很好！</p>'}
      </div>
    `;

    renderBreakdownSection(container, bd);
    bindOnce();
  }

  function bindOnce() {
    if (App.state._statsBound) return;
    App.state._statsBound = true;
    const root = document.getElementById('page-content');
    root.addEventListener('click', (e) => {
      if (App.state.page !== 'stats') return;
      const btn = e.target.closest('[data-bd-range]');
      if (btn) {
        App.state.breakdownRange = btn.getAttribute('data-bd-range');
        root.querySelectorAll('[data-bd-range]').forEach((b) => b.classList.toggle('active', b === btn));
        renderBreakdownSection(root, App.state.statsOverview.breakdown[App.state.breakdownRange]);
      }
    });
  }

  async function mount(container) {
    App.state.statsOverview = await api().getStatsOverview();
    render(container);
  }

  App.pages.stats = { mount };
})();
