'use strict';
/* 打卡复盘页：连续打卡、本月热力图、复盘表单、过去日期补记（自动标记手动补录） */

window.App = window.App || {};
App.pages = App.pages || {};

(function () {
  const ui = () => App.ui;
  const api = () => App.api;

  async function mount(container) {
    const today = App.state.today;
    if (!App.state.checkinDate) App.state.checkinDate = today;
    const d = new Date(App.state.checkinDate + 'T00:00:00');
    if (!App.state.calYear) {
      App.state.calYear = d.getFullYear();
      App.state.calMonth = d.getMonth() + 1;
    }
    await loadAndRender(container);
    bindOnce();
  }

  async function loadAndRender(container) {
    const target = container || document.getElementById('page-content');
    const date = App.state.checkinDate || App.state.today;
    const [info, cal] = await Promise.all([
      api().getCheckin(date),
      api().getMonthCalendar(App.state.calYear, App.state.calMonth),
    ]);
    App.state.checkinInfo = info;
    App.state.calendar = cal;
    render(target);
  }

  function render(container) {
    const date = App.state.checkinDate;
    const today = App.state.today;
    const info = App.state.checkinInfo;
    const cal = App.state.calendar;
    const existing = info.checkin;
    const p = info.prefill;
    const s = info.streak;
    const isPast = date < today;
    const isManual = isPast || (existing && existing.is_manual);

    const src = existing || p;
    const totalMin = Math.round((src.total_seconds || 0) / 60);
    const examMin = Math.round((src.exam_seconds || 0) / 60);
    const ratePct = Math.round((existing ? existing.completion_rate : p.completion_rate || 0) * 100);

    const dObj = new Date(cal.year, cal.month - 1, 1);
    const monthLabel = `${cal.year} 年 ${cal.month} 月`;

    container.innerHTML = `
      <div class="grid-3 section-gap">
        <div class="card" style="text-align:center">
          <div class="text-muted" style="font-size:0.85rem">🔥 当前连续打卡</div>
          <div style="font-size:2.5rem;font-weight:800;color:var(--amber);line-height:1.3">${s.streak} 天</div>
          <div class="text-muted" style="font-size:0.8rem">${s.checkedToday ? '今日已打卡，继续保持！' : '今日还未打卡，完成下方复盘即打卡'}</div>
        </div>
        <div class="card" style="text-align:center">
          <div class="text-muted" style="font-size:0.85rem">累计打卡天数</div>
          <div style="font-size:2.5rem;font-weight:800;color:var(--accent);line-height:1.3">${s.totalCheckins} 天</div>
          <div class="text-muted" style="font-size:0.8rem">所有数据仅保存在本机</div>
        </div>
        <div class="card" style="text-align:center">
          <div class="text-muted" style="font-size:0.85rem">最长连续记录</div>
          <div style="font-size:2.5rem;font-weight:800;color:var(--green);line-height:1.3">${s.longestStreak} 天</div>
          <div class="text-muted" style="font-size:0.8rem">${s.streak >= s.longestStreak && s.streak > 0 ? '🏆 正在刷新个人纪录' : '坚持就是胜利'}</div>
        </div>
      </div>

      <div class="grid-2" style="grid-template-columns:1.25fr 1fr">
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">📝 每日复盘与打卡
              ${isManual ? '<span class="pill pill-amber">手动补录</span>' : ''}
              ${existing ? '<span class="pill pill-green">已打卡</span>' : '<span class="pill pill-muted">未打卡</span>'}
            </h3>
          </div>

          <div class="form-row" style="grid-template-columns:1.2fr 1fr">
            <div class="field">
              <label>复盘日期</label>
              <input type="date" id="ci-date" value="${ui().esc(date)}" max="2099-12-31" />
            </div>
            <div class="field">
              <label>快捷切换</label>
              <div class="flex">
                <button class="btn btn-sm btn-outline" data-cd="${ui().esc(today)}">今天</button>
                <button class="btn btn-sm btn-outline" id="ci-yesterday">昨天</button>
              </div>
            </div>
          </div>

          ${isPast ? `<div class="alert alert-info">你正在补记过去日期（${ui().esc(date)}）的记录，保存后会自动标记为「手动补录」。${p.completed_blocks || p.total_blocks ? `当天本机已有 ${p.total_blocks} 条区块记录。` : '当天暂无计时记录，可直接填写学习总时长补记。'}</div>` : ''}

          <div class="flex space-between mb-12 flex-wrap">
            <span class="text-muted" style="font-size:0.82rem">系统根据计时记录预填（可随时手动修改）：</span>
            <button class="btn btn-sm btn-ghost" id="ci-autofill">↻ 从本机记录重新填充</button>
          </div>

          <div class="form-row-3">
            <div class="field">
              <label>学习总时长（分钟）<span class="field-hint">含期末</span></label>
              <input type="number" id="ci-total-min" min="0" max="1440" value="${totalMin}" />
              <div class="field-hint" id="ci-total-hint">≈ ${ui().fmtDur(totalMin * 60)}</div>
            </div>
            <div class="field">
              <label>考研科目净学习（分钟）</label>
              <input type="number" id="ci-exam-min" min="0" max="1440" value="${examMin}" />
              <div class="field-hint" id="ci-exam-hint">≈ ${ui().fmtDur(examMin * 60)}</div>
            </div>
            <div class="field">
              <label>今日错题数量（道）</label>
              <input type="number" id="ci-mistakes" min="0" max="999" value="${src.mistake_count || 0}" />
              <div class="field-hint">错题本当日记录：${p.mistake_count} 道</div>
            </div>
          </div>

          <div class="alert alert-info" style="padding:9px 12px;font-size:0.83rem">
            本机记录参考：完成区块 <strong>${p.completed_blocks}/${p.total_blocks}</strong>（完成率 ${Math.round((p.completion_rate || 0) * 100)}%），
            考研净学习 ${ui().fmtDur(p.exam_seconds)}，含期末学习总时长 ${ui().fmtDur(p.total_seconds)}。
          </div>

          <div class="field">
            <label>未完成原因（为什么没完成计划？）</label>
            <textarea id="ci-unfinished" placeholder="例如：下午期末实验耽误了一小时，408 计组第 3 章只看了课没做题…">${ui().esc(existing ? existing.unfinished_reason : '')}</textarea>
          </div>
          <div class="field">
            <label>今日收获</label>
            <textarea id="ci-gains" placeholder="今天学会了什么？哪些知识点终于搞懂了？">${ui().esc(existing ? existing.gains : '')}</textarea>
          </div>
          <div class="form-row">
            <div class="field">
              <label>明日第一个任务 <span class="pill pill-accent" style="margin-left:4px">强烈建议填写</span></label>
              <input type="text" id="ci-tomorrow" placeholder="例如：先背 80 个核心高频词（List 5）" value="${ui().esc(existing ? existing.tomorrow_first_task : '')}" />
            </div>
            <div class="field">
              <label>备注（选填）</label>
              <input type="text" id="ci-note" placeholder="心情、状态、特殊事项…" value="${ui().esc(existing ? existing.note : '')}" />
            </div>
          </div>
          <div class="field-hint mb-12">完成率参考：${ratePct}%（按完成区块数自动计算，保存时以本机记录同步）</div>

          <div class="action-row">
            <button class="btn btn-green btn-lg" id="ci-save">${existing ? '更新打卡与复盘' : '打卡并保存复盘'}</button>
            ${existing ? `<button class="btn btn-danger-outline btn-lg" id="ci-cancel-checkin">取消当天打卡</button>` : ''}
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <h3 class="card-title">📅 ${monthLabel}打卡热力图</h3>
            <div class="flex" style="gap:6px">
              <button class="btn btn-sm btn-ghost" id="cal-prev">◀</button>
              <button class="btn btn-sm btn-ghost" id="cal-next">▶</button>
            </div>
          </div>

          <div class="hm-grid mb-8">
            ${['一', '二', '三', '四', '五', '六', '日'].map((w) => `<div class="hm-head">${w}</div>`).join('')}
            ${cal.cells.map((c) => {
              if (!c.inMonth) return '<div class="hm-cell empty"></div>';
              const hrs = (c.studySeconds / 3600).toFixed(1);
              const title = `${c.date}：学习 ${hrs} 小时${c.hasCheckin ? '，已打卡' : '，未打卡'}`;
              return `
                <div class="hm-cell in-month lv-${c.level} ${c.isFuture ? 'future' : ''} ${c.date === date ? 'selected' : ''}"
                     data-hm-date="${c.date}" title="${ui().esc(title)}" style="${c.date === date ? 'box-shadow:0 0 0 2px var(--accent)' : ''}">
                  <span>${c.day}</span>
                  <span class="hm-dot ${c.hasCheckin ? '' : 'placeholder'}"></span>
                </div>`;
            }).join('')}
          </div>

          <div class="flex space-between mt-12 text-muted" style="font-size:0.78rem">
            <span>颜色深浅 = 当日学习时长（圆点 = 已打卡）</span>
            <div class="flex" style="gap:4px">
              <span>少</span>
              ${[0, 1, 2, 3, 4].map((lv) => `<span style="display:inline-block;width:14px;height:14px;border-radius:3px;background:var(--hm-${lv})"></span>`).join('')}
              <span>多</span>
            </div>
          </div>
          <p class="text-muted mt-12" style="font-size:0.82rem;line-height:1.55">
            点击任意日期格子即可查看或补记该日的复盘。过去日期未填写的会自动标记为「手动补录」；热力图颜色综合了计时记录与补记的学习时长。
          </p>
          <div class="alert alert-success mt-12" style="font-size:0.84rem">
            💡 每天「明日第一个任务」写下来，第二天坐到书桌前不用犹豫就能直接开始。
          </div>
          <button class="btn btn-outline btn-block" id="ci-add-past-session">为当前所选日期补录一条学习记录</button>
        </div>
      </div>
    `;
    void dObj;
  }

  function bindOnce() {
    if (App.state._checkinBound) return;
    App.state._checkinBound = true;
    const root = document.getElementById('page-content');

    root.addEventListener('click', async (e) => {
      if (App.state.page !== 'checkin') return;
      try {
        const hm = e.target.closest('[data-hm-date]');
        if (hm) {
          App.state.checkinDate = hm.getAttribute('data-hm-date');
          await loadAndRender();
          return;
        }
        const cdBtn = e.target.closest('[data-cd]');
        if (cdBtn) {
          const dt = new Date(cdBtn.getAttribute('data-cd') + 'T00:00:00');
          App.state.calYear = dt.getFullYear();
          App.state.calMonth = dt.getMonth() + 1;
          App.state.checkinDate = cdBtn.getAttribute('data-cd');
          await loadAndRender();
          return;
        }
        if (e.target.id === 'ci-yesterday') {
          const d = new Date(App.state.today + 'T00:00:00');
          d.setDate(d.getDate() - 1);
          App.state.calYear = d.getFullYear();
          App.state.calMonth = d.getMonth() + 1;
          App.state.checkinDate = `${d.getFullYear()}-${ui().pad(d.getMonth() + 1)}-${ui().pad(d.getDate())}`;
          await loadAndRender();
        } else if (e.target.id === 'cal-prev' || e.target.id === 'cal-next') {
          let m = App.state.calMonth + (e.target.id === 'cal-next' ? 1 : -1);
          let y = App.state.calYear;
          if (m < 1) { m = 12; y--; }
          if (m > 12) { m = 1; y++; }
          App.state.calYear = y;
          App.state.calMonth = m;
          await loadAndRender();
        } else if (e.target.id === 'ci-autofill') {
          const info = await api().getCheckin(App.state.checkinDate);
          fillNumbers(info.prefill.total_seconds, info.prefill.exam_seconds, info.prefill.mistake_count);
          ui().toast('已按本机计时记录重新填充数值', '', 'green');
        } else if (e.target.id === 'ci-save') {
          await saveCurrent();
        } else if (e.target.id === 'ci-cancel-checkin') {
          const ok = await ui().confirmDialog({
            title: '取消当天打卡记录？',
            message: `确定删除 ${App.state.checkinDate} 的打卡与复盘内容吗？`,
            detail: '打卡文字内容将被清除，计时器产生的学习时长记录不受影响。',
            confirmText: '确认取消打卡',
            danger: true,
          });
          if (!ok) return;
          await api().deleteCheckin(App.state.checkinDate);
          await loadAndRender();
          App.refreshSidebarOnly && App.refreshSidebarOnly();
          ui().toast('已取消当天打卡', '', 'amber');
        } else if (e.target.id === 'ci-add-past-session') {
          App.state.viewDate = App.state.checkinDate;
          App.state.page = 'today';
          App.state._openManualOnNextToday = true;
          App.switchPage('today');
        }
      } catch (err) { ui().handleErr(err); }
    });

    root.addEventListener('change', async (e) => {
      if (App.state.page !== 'checkin') return;
      if (e.target.id === 'ci-date') {
        const v = e.target.value;
        if (!v) return;
        const d = new Date(v + 'T00:00:00');
        App.state.calYear = d.getFullYear();
        App.state.calMonth = d.getMonth() + 1;
        App.state.checkinDate = v;
        await loadAndRender();
      }
    });

    root.addEventListener('input', (e) => {
      if (App.state.page !== 'checkin') return;
      if (e.target.id === 'ci-total-min') {
        const h = document.getElementById('ci-total-hint');
        if (h) h.textContent = '≈ ' + ui().fmtDur((Number(e.target.value) || 0) * 60);
      }
      if (e.target.id === 'ci-exam-min') {
        const h = document.getElementById('ci-exam-hint');
        if (h) h.textContent = '≈ ' + ui().fmtDur((Number(e.target.value) || 0) * 60);
      }
    });
  }

  function fillNumbers(totalSec, examSec, mistakes) {
    const t = document.getElementById('ci-total-min');
    const ex = document.getElementById('ci-exam-min');
    const m = document.getElementById('ci-mistakes');
    if (t) { t.value = Math.round(totalSec / 60); t.dispatchEvent(new Event('input')); }
    if (ex) { ex.value = Math.round(examSec / 60); ex.dispatchEvent(new Event('input')); }
    if (m) m.value = mistakes;
  }

  async function saveCurrent() {
    const date = App.state.checkinDate;
    const info = App.state.checkinInfo;
    const today = App.state.today;
    const totalMin = Number(document.getElementById('ci-total-min').value) || 0;
    const examMin = Number(document.getElementById('ci-exam-min').value) || 0;
    const mc = Number(document.getElementById('ci-mistakes').value) || 0;
    const gains = document.getElementById('ci-gains').value.trim();
    const tomorrow = document.getElementById('ci-tomorrow').value.trim();

    if (!gains && !tomorrow && !document.getElementById('ci-unfinished').value.trim() && totalMin === 0) {
      const ok = await ui().confirmDialog({
        title: '打卡内容基本为空',
        message: '今日收获、明日任务和时长都还是空的，确定直接打卡吗？',
        confirmText: '仍然打卡',
      });
      if (!ok) return;
    }

    await api().saveCheckin({
      date,
      total_seconds: totalMin * 60,
      exam_seconds: examMin * 60,
      completion_rate: info.prefill.completion_rate || 0,
      completed_blocks: info.prefill.completed_blocks || 0,
      total_blocks: info.prefill.total_blocks || 0,
      mistake_count: mc,
      unfinished_reason: document.getElementById('ci-unfinished').value,
      gains,
      tomorrow_first_task: tomorrow,
      note: document.getElementById('ci-note').value,
      is_manual: date < today ? true : (info.checkin ? info.checkin.is_manual : false),
    });

    await loadAndRender();
    if (App.refreshSidebarOnly) App.refreshSidebarOnly();
    ui().toast(date < today ? '补记打卡成功（已标记手动补录）' : '🎉 打卡成功！今日复盘已保存', tomorrow ? `明日第一个任务：${tomorrow}` : '', 'green', 4200);
  }

  App.pages.checkin = { mount };
})();
