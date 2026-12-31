'use strict';
/* 错题与错因记录页：表单 + 列表 + 搜索 + 科目/章节/待复习筛选 + 1/3/7 天间隔复习 */

window.App = window.App || {};
App.pages = App.pages || {};

(function () {
  const ui = () => App.ui;
  const api = () => App.api;

  function getFilter() {
    return App.state.mistakeFilter || (App.state.mistakeFilter = {
      subject: 'all', chapter: '', keyword: '', dueOnly: false, includeMastered: false,
    });
  }

  async function loadAndRender() {
    const f = getFilter();
    const [list, meta] = await Promise.all([api().listMistakes(f), api().getMistakeMeta()]);
    App.state.mistakeList = list;
    App.state.mistakeMeta = meta;
    render(document.getElementById('page-content'));
    App.refreshSidebarOnly && App.refreshSidebarOnly();
  }

  function render(container) {
    const list = App.state.mistakeList || [];
    const meta = App.state.mistakeMeta || { subjects: [], dueCount: 0 };
    const f = getFilter();
    const subjectOptions = ['all', ...new Set([...App.subjectPresets, ...(meta.subjects || [])])];

    container.innerHTML = `
      ${meta.dueCount > 0 && !f.dueOnly ? `
        <div class="alert alert-warn flex space-between flex-wrap">
          <span>📌 今天有 <strong>${meta.dueCount}</strong> 道错题到了复习日期，趁热打铁效果最好！</span>
          <button class="btn btn-sm btn-primary" id="mk-only-due">只看今天要复习的</button>
        </div>` : ''}

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">📕 错题与错因本 <span class="card-sub">共 ${meta.totalUnmastered} 道未掌握 · 今日待复习 ${meta.dueCount} 道</span></h3>
          <button class="btn btn-primary" id="mk-add">＋ 新增错题</button>
        </div>

        <div class="form-row-3">
          <div class="field">
            <label>按科目筛选</label>
            <select id="mk-f-subject">
              ${subjectOptions.map((s) => `<option value="${ui().esc(s)}" ${f.subject === s ? 'selected' : ''}>${s === 'all' ? '全部科目' : ui().esc(s)}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>按章节 / 知识点筛选</label>
            <input type="text" id="mk-f-chapter" placeholder="例如：极限、链表、操作系统…" value="${ui().esc(f.chapter)}" />
          </div>
          <div class="field">
            <label>全局搜索（错因 / 思路 / 描述）</label>
            <input type="text" id="mk-f-keyword" placeholder="输入关键词搜索…" value="${ui().esc(f.keyword)}" />
          </div>
        </div>
        <div class="flex flex-wrap" style="gap:20px">
          <label class="flex" style="cursor:pointer;font-size:0.88rem"><input type="checkbox" id="mk-f-due" ${f.dueOnly ? 'checked' : ''} style="width:auto;accent-color:var(--accent)" /> 只看待复习（已到复习日期）</label>
          <label class="flex" style="cursor:pointer;font-size:0.88rem"><input type="checkbox" id="mk-f-mastered" ${f.includeMastered ? 'checked' : ''} style="width:auto;accent-color:var(--accent)" /> 显示已掌握的错题</label>
          <button class="btn btn-sm btn-ghost" id="mk-reset-filter">清空筛选条件</button>
        </div>
      </div>

      <div id="mk-list">
        ${list.length ? list.map(renderMistakeCard).join('') : `
          <div class="card" style="text-align:center;padding:40px 20px">
            <div style="font-size:2rem">📚</div>
            <h3 class="mt-8">没有符合条件的错题</h3>
            <p class="text-muted">记录错题时写清「错因」和「正确思路」，比只抄题目有效得多。支持 1 / 3 / 7 天间隔复习提醒。</p>
          </div>`}
      </div>
    `;
    bindOnce();
  }

  function renderMistakeCard(m) {
    const statusBadge = m.mastered
      ? '<span class="pill pill-green">已掌握</span>'
      : (m.isOverdue ? `<span class="pill pill-red">已逾期复习（${ui().esc(m.next_review_date)}）</span>`
        : (m.isDue ? '<span class="pill pill-amber">今天该复习了</span>' : `<span class="pill pill-blue">下次复习：${ui().esc(m.next_review_date || '未设置')}</span>`));
    const color = App.subjectColor(m.subject);

    return `
      <div class="card mistake-card">
        <div class="mistake-head">
          <div class="flex flex-wrap">
            <span class="pill" style="background:${color}22;color:${color}">${ui().esc(m.subject)}</span>
            <strong style="font-size:1.05rem">${ui().esc(m.chapter || '未填写章节')}</strong>
            ${statusBadge}
          </div>
          <span class="text-muted" style="font-size:0.82rem">记录日期：${ui().esc(m.date)}</span>
        </div>
        <div class="mistake-body">
          <div class="mistake-box"><div class="mistake-label">题目 / 错因描述</div>${ui().esc(m.description)}</div>
          ${m.solution ? `<div class="mistake-box mistake-sol"><div class="mistake-label">正确思路</div>${ui().esc(m.solution)}</div>` : ''}
        </div>
        <div class="mistake-foot">
          <div class="text-muted" style="font-size:0.83rem">
            已复习 <strong>${m.review_count}</strong> 次 · 复习间隔 ${ui().esc((m.intervals || [1, 3, 7]).join(' → '))} 天 · 下次复习：<strong>${ui().esc(m.next_review_date || '无')}</strong>
          </div>
          <div class="action-row">
            ${!m.mastered ? `<button class="btn btn-sm btn-green" data-mk-review="${m.id}">✓ 复习完成（+1）</button>` : ''}
            <button class="btn btn-sm btn-outline" data-mk-edit="${m.id}">编辑</button>
            <button class="btn btn-sm btn-ghost" data-mk-master="${m.id}" data-master="${m.mastered ? '0' : '1'}">${m.mastered ? '取消掌握标记' : '标记已掌握'}</button>
            <button class="btn btn-sm btn-danger-outline" data-mk-del="${m.id}">删除</button>
          </div>
        </div>
      </div>
    `;
  }

  function openMistakeModal(existing) {
    const today = App.state.today;
    const m = existing || {
      date: today, subject: '数学二', chapter: '', description: '', solution: '',
      next_review_date: '', intervals: [1, 3, 7], mastered: false,
    };
    const tomorrow = (() => {
      const d = new Date(today + 'T00:00:00');
      d.setDate(d.getDate() + 1);
      return ui().localDateStr(d);
    })();

    ui().openModal({
      title: existing ? '编辑错题记录' : '新增错题与错因',
      body: `
        <div class="form-row-3">
          <div class="field"><label>记录日期</label><input type="date" id="mf-date" value="${ui().esc(m.date)}" /></div>
          <div class="field"><label>科目 *</label><input type="text" id="mf-subject" list="subject-list-global" value="${ui().esc(m.subject)}" placeholder="数学二 / 408 / 英语二…" /></div>
          <div class="field"><label>下次复习日期（留空按间隔自动算）</label><input type="date" id="mf-next" value="${ui().esc(m.next_review_date || '')}" placeholder="${tomorrow}" /></div>
        </div>
        <div class="form-row">
          <div class="field"><label>章节 / 知识点</label><input type="text" id="mf-chapter" value="${ui().esc(m.chapter || '')}" placeholder="例如：高数-中值定理 / 计组-Cache映射" /></div>
          <div class="field"><label>间隔复习天数（逗号分隔）</label><input type="text" id="mf-intervals" value="${ui().esc((m.intervals || [1, 3, 7]).join(','))}" placeholder="默认 1,3,7" /></div>
        </div>
        <div class="field">
          <label>题目或错因描述 *</label>
          <textarea id="mf-desc" placeholder="描述题目考点和你当时为什么做错（例如：把等价无穷小用在加减项里导致漏项）…">${ui().esc(m.description || '')}</textarea>
        </div>
        <div class="field">
          <label>正确思路</label>
          <textarea id="mf-sol" placeholder="写下正确的切入点、关键步骤和以后要避免的坑…">${ui().esc(m.solution || '')}</textarea>
        </div>
      `,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="mf-save">保存错题</button>`,
      onMount(root) {
        root.querySelector('#mf-save').addEventListener('click', async () => {
          try {
            await api().saveMistake({
              id: existing ? existing.id : null,
              date: root.querySelector('#mf-date').value,
              subject: root.querySelector('#mf-subject').value,
              chapter: root.querySelector('#mf-chapter').value,
              description: root.querySelector('#mf-desc').value,
              solution: root.querySelector('#mf-sol').value,
              next_review_date: root.querySelector('#mf-next').value || null,
              intervals: root.querySelector('#mf-intervals').value || '1,3,7',
              mastered: m.mastered,
            });
            ui().closeModal();
            await loadAndRender();
            ui().toast('错题已保存', '已按间隔规则安排好下次复习日期。', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function bindOnce() {
    if (App.state._mkBound) return;
    App.state._mkBound = true;
    const root = document.getElementById('page-content');

    // 搜索输入防抖
    let searchTimer = null;
    const debounceApply = () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadAndRender().catch(ui().handleErr), 250);
    };

    root.addEventListener('click', async (e) => {
      if (App.state.page !== 'mistakes') return;
      try {
        if (e.target.id === 'mk-add') return openMistakeModal(null);
        if (e.target.id === 'mk-only-due') {
          const f = getFilter();
          f.dueOnly = true;
          await loadAndRender();
          return;
        }
        if (e.target.id === 'mk-reset-filter') {
          App.state.mistakeFilter = { subject: 'all', chapter: '', keyword: '', dueOnly: false, includeMastered: false };
          await loadAndRender();
          return;
        }
        const rev = e.target.closest('[data-mk-review]');
        if (rev) {
          const r = await api().reviewMistake(Number(rev.getAttribute('data-mk-review')));
          await loadAndRender();
          ui().toast('复习打卡 +1 ✓', `下次复习日期已顺延至 ${r.next_review_date}（间隔 ${r.nextIntervalDays} 天）。`, 'green');
          return;
        }
        const edit = e.target.closest('[data-mk-edit]');
        if (edit) {
          const id = Number(edit.getAttribute('data-mk-edit'));
          const m = (App.state.mistakeList || []).find((x) => x.id === id);
          if (m) openMistakeModal(m);
          return;
        }
        const master = e.target.closest('[data-mk-master]');
        if (master) {
          const id = Number(master.getAttribute('data-mk-master'));
          const flag = master.getAttribute('data-master') === '1';
          const m = (App.state.mistakeList || []).find((x) => x.id === id);
          if (m) {
            await api().saveMistake({ id: m.id, subject: m.subject, description: m.description, mastered: flag });
            await loadAndRender();
            ui().toast(flag ? '已标记为掌握 🎉' : '已恢复为待复习', '', 'green');
          }
          return;
        }
        const del = e.target.closest('[data-mk-del]');
        if (del) {
          const id = Number(del.getAttribute('data-mk-del'));
          const m = (App.state.mistakeList || []).find((x) => x.id === id);
          const ok = await ui().confirmDialog({
            title: '删除这道错题记录？',
            message: `确定删除「${m ? (m.chapter || m.subject) : ''}」这条错题吗？`,
            detail: m ? `描述：${m.description.slice(0, 90)}` : '',
            confirmText: '确认删除',
            danger: true,
          });
          if (!ok) return;
          await api().deleteMistake(id);
          await loadAndRender();
          ui().toast('错题已删除', '', 'amber');
        }
      } catch (err) { ui().handleErr(err); }
    });

    root.addEventListener('change', async (e) => {
      if (App.state.page !== 'mistakes') return;
      try {
        if (e.target.id === 'mk-f-subject') { getFilter().subject = e.target.value; await loadAndRender(); }
        if (e.target.id === 'mk-f-due') { getFilter().dueOnly = e.target.checked; await loadAndRender(); }
        if (e.target.id === 'mk-f-mastered') { getFilter().includeMastered = e.target.checked; await loadAndRender(); }
      } catch (err) { ui().handleErr(err); }
    });

    root.addEventListener('input', (e) => {
      if (App.state.page !== 'mistakes') return;
      if (e.target.id === 'mk-f-chapter') { getFilter().chapter = e.target.value; debounceApply(); }
      if (e.target.id === 'mk-f-keyword') { getFilter().keyword = e.target.value; debounceApply(); }
    });
  }

  async function mount(container) {
    await loadAndRender();
  }

  App.pages.mistakes = { mount, reload: loadAndRender };
})();
