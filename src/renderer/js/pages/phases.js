'use strict';
/* 考研阶段计划页：三阶段框架 + 里程碑勾选 + 目标院校与初试倒计时 */

window.App = window.App || {};
App.pages = App.pages || {};

(function () {
  const ui = () => App.ui;
  const api = () => App.api;

  async function loadAndRender() {
    App.state.phases = await api().listPhases();
    render(document.getElementById('page-content'));
  }

  function calcExamInfo(settings) {
    const examDate = settings.exam_date || '';
    const school = settings.target_school || '未填写目标院校';
    const year = settings.target_year || '';
    let days = null;
    if (examDate) {
      const today = App.state.today;
      const a = new Date(today + 'T00:00:00').getTime();
      const b = new Date(examDate + 'T00:00:00').getTime();
      days = Math.round((b - a) / 86400000);
    }
    return { examDate, school, year, days };
  }

  function render(container) {
    const list = App.state.phases || [];
    const s = App.state.settings || {};
    const info = calcExamInfo(s);

    container.innerHTML = `
      <div class="card hero-card section-gap">
        <div class="flex space-between flex-wrap" style="gap:20px">
          <div>
            <div class="text-muted" style="font-size:0.86rem">${ui().esc(info.school)} · ${ui().esc(info.year)} 考研初试（${ui().esc(info.examDate || '未设置考试日期')}）</div>
            <div class="hero-name" style="margin:6px 0">
              ${info.days === null ? '请设置考试日期' : info.days > 0 ? `距离初试还有 <span class="text-accent" style="font-size:3.2rem">${info.days}</span> 天` : (info.days === 0 ? '🎯 今天就是初试日，稳住！' : `初试日期已过 ${Math.abs(info.days)} 天`)}
            </div>
            <div class="text-muted" style="font-size:0.84rem">阶段框架与里程碑均可自由编辑、增删；修改考试日期和目标院校可在右侧直接操作。</div>
          </div>
          <div class="action-row">
            <button class="btn btn-outline btn-sm" id="ph-edit-target">编辑目标院校 / 考试日期</button>
            <button class="btn btn-primary" id="ph-add-phase">＋ 新增阶段</button>
            <button class="btn btn-ghost btn-sm" id="ph-reset">恢复预置三阶段</button>
          </div>
        </div>
      </div>

      <div class="grid-3">
        ${list.map(renderPhaseCard).join('')}
      </div>
    `;
    bindOnce();
  }

  function renderPhaseCard(p) {
    const items = p.milestones || [];
    return `
      <div class="card phase-card ${p.isCurrent ? 'is-running hero-card' : ''}" style="border-top-color:${ui().esc(p.color || '#6366f1')}">
        <div class="card-header">
          <h3 class="card-title" style="font-size:1.15rem">${ui().esc(p.name)}</h3>
          ${p.isCurrent ? '<span class="pill pill-green">当前阶段</span>' : ''}
        </div>
        <div class="text-muted" style="font-size:0.84rem">${ui().esc(p.start_date || '未设开始')} ～ ${ui().esc(p.end_date || '未设结束')}</div>
        <p style="font-size:0.88rem;color:var(--text-2);margin:10px 0;line-height:1.5">${ui().esc(p.goal || '暂无阶段目标描述')}</p>
        <div class="flex space-between mb-8" style="font-size:0.83rem">
          <span>里程碑完成进度</span><strong>${p.milestoneDone}/${p.milestoneTotal}（${Math.round(p.progress)}%）</strong>
        </div>
        <div class="progress-track mb-12"><div class="progress-bar" style="width:${p.progress}%;background:${ui().esc(p.color || '#6366f1')}"></div></div>

        <div style="flex:1">
          ${items.map((m) => `
            <div class="milestone-item ${m.completed ? 'done' : ''}">
              <input type="checkbox" data-ms-id="${m.id}" ${m.completed ? 'checked' : ''} />
              <span style="flex:1">${ui().esc(m.content)}</span>
              <button type="button" class="btn btn-ghost btn-sm" data-ms-del="${m.id}" style="padding:0 4px" title="删除此里程碑">×</button>
            </div>
          `).join('')}
          <div class="flex mt-12" style="gap:6px">
            <input type="text" placeholder="添加里程碑…" data-ms-input="${ui().esc(p.id)}" />
            <button class="btn btn-sm btn-outline" data-ms-add="${ui().esc(p.id)}">添加</button>
          </div>
        </div>

        <div class="action-row mt-16">
          <button class="btn btn-sm btn-outline" data-ph-edit="${ui().esc(p.id)}">编辑阶段</button>
          <button class="btn btn-sm btn-danger-outline" data-ph-del="${ui().esc(p.id)}">删除</button>
        </div>
      </div>
    `;
  }

  function openPhaseModal(existing) {
    const p = existing || { name: '', start_date: App.state.today, end_date: '', goal: '', color: '#3b82f6' };
    ui().openModal({
      title: existing ? `编辑阶段：${p.name}` : '新增考研阶段',
      body: `
        <div class="field"><label>阶段名称 *</label><input type="text" id="pf-name" value="${ui().esc(p.name)}" placeholder="例如：基础阶段 / 真题二刷冲刺" /></div>
        <div class="form-row">
          <div class="field"><label>开始日期</label><input type="date" id="pf-start" value="${ui().esc(p.start_date)}" /></div>
          <div class="field"><label>结束日期</label><input type="date" id="pf-end" value="${ui().esc(p.end_date)}" /></div>
        </div>
        <div class="field"><label>阶段目标描述</label><textarea id="pf-goal">${ui().esc(p.goal || '')}</textarea></div>
        <div class="field"><label>主题色</label><input type="color" id="pf-color" value="${ui().esc(p.color || '#3b82f6')}" style="height:38px;padding:4px;width:90px" /></div>
      `,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="pf-save">保存阶段</button>`,
      onMount(root) {
        root.querySelector('#pf-save').addEventListener('click', async () => {
          try {
            await api().savePhase({
              id: existing ? existing.id : undefined,
              name: root.querySelector('#pf-name').value,
              start_date: root.querySelector('#pf-start').value,
              end_date: root.querySelector('#pf-end').value,
              goal: root.querySelector('#pf-goal').value,
              color: root.querySelector('#pf-color').value,
              sort_order: existing ? existing.sort_order : undefined,
            });
            ui().closeModal();
            await loadAndRender();
            ui().toast('阶段计划已保存', '', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function openTargetModal() {
    const s = App.state.settings;
    ui().openModal({
      title: '设置目标院校与考试日期',
      body: `
        <div class="field"><label>目标院校（选填）</label><input type="text" id="tg-school" value="${ui().esc(s.target_school || '')}" placeholder="例如：某某大学 计算机专硕" /></div>
        <div class="form-row">
          <div class="field"><label>报考年份</label><input type="number" id="tg-year" min="2026" max="2040" value="${ui().esc(s.target_year || 2028)}" /></div>
          <div class="field"><label>初试日期（按准考证为准）</label><input type="date" id="tg-date" value="${ui().esc(s.exam_date || '')}" /></div>
        </div>
        <button class="btn btn-sm btn-outline" id="tg-estimate">按报考年份自动估算初试日期</button>
        <p class="text-muted mt-12" style="font-size:0.82rem">估算规则：报考年份前一年的 12 月第三个周六（例如 2028 考研约为 2027-12-18）。最终请以研招网/准考证日期为准，可手动修改。</p>
      `,
      footer: `<button class="btn" data-close="1">取消</button><button class="btn btn-primary" id="tg-save">保存</button>`,
      onMount(root) {
        root.querySelector('#tg-estimate').addEventListener('click', () => {
          const y = Number(root.querySelector('#tg-year').value);
          if (!y) return;
          const examYear = y - 1;
          const first = new Date(examYear, 11, 1);
          const offset = (6 - first.getDay() + 7) % 7;
          const day = 1 + offset + 14;
          root.querySelector('#tg-date').value = `${examYear}-12-${ui().pad(day)}`;
        });
        root.querySelector('#tg-save').addEventListener('click', async () => {
          try {
            await api().updateSettings({
              target_school: root.querySelector('#tg-school').value.trim(),
              target_year: Number(root.querySelector('#tg-year').value) || 2028,
              exam_date: root.querySelector('#tg-date').value,
            });
            ui().closeModal();
            await App.refreshAll(true);
            await loadAndRender();
            ui().toast('目标信息已更新', '', 'green');
          } catch (e) { ui().handleErr(e); }
        });
      },
    });
  }

  function bindOnce() {
    if (App.state._phBound) return;
    App.state._phBound = true;
    const root = document.getElementById('page-content');

    root.addEventListener('click', async (e) => {
      if (App.state.page !== 'phases') return;
      try {
        if (e.target.id === 'ph-add-phase') return openPhaseModal(null);
        if (e.target.id === 'ph-edit-target') return openTargetModal();
        if (e.target.id === 'ph-reset') {
          const ok = await ui().confirmDialog({
            title: '恢复预置的三阶段框架？',
            message: '此操作会重置基础/强化/冲刺三阶段及里程碑为初始模板，并移除自定义阶段。',
            confirmText: '确认恢复默认',
            danger: true,
          });
          if (!ok) return;
          await api().resetDefaultPhases();
          await loadAndRender();
          ui().toast('已恢复预置三阶段', '', 'green');
          return;
        }
        const msAdd = e.target.closest('[data-ms-add]');
        if (msAdd) {
          const pid = msAdd.getAttribute('data-ms-add');
          const inp = root.querySelector(`[data-ms-input="${pid}"]`);
          const val = inp ? inp.value.trim() : '';
          if (!val) { inp && inp.focus(); return; }
          await api().saveMilestone({ phase_id: pid, content: val });
          await loadAndRender();
          return;
        }
        const msDel = e.target.closest('[data-ms-del]');
        if (msDel) {
          e.preventDefault();
          e.stopPropagation();
          const id = Number(msDel.getAttribute('data-ms-del'));
          const ok = await ui().confirmDialog({ title: '删除该里程碑？', message: '确定删除这一条里程碑事项吗？', confirmText: '删除', danger: true });
          if (!ok) return;
          await api().deleteMilestone(id);
          await loadAndRender();
          return;
        }
        const phEdit = e.target.closest('[data-ph-edit]');
        if (phEdit) {
          const id = phEdit.getAttribute('data-ph-edit');
          const p = (App.state.phases || []).find((x) => x.id === id);
          if (p) openPhaseModal(p);
          return;
        }
        const phDel = e.target.closest('[data-ph-del]');
        if (phDel) {
          const id = phDel.getAttribute('data-ph-del');
          const p = (App.state.phases || []).find((x) => x.id === id);
          const ok = await ui().confirmDialog({
            title: `删除阶段「${p ? p.name : ''}」？`,
            message: '删除阶段会同时删除该阶段下的所有里程碑。',
            confirmText: '确认删除阶段',
            danger: true,
          });
          if (!ok) return;
          await api().deletePhase(id);
          await loadAndRender();
          ui().toast('阶段已删除', '', 'amber');
        }
      } catch (err) { ui().handleErr(err); }
    });

    root.addEventListener('change', async (e) => {
      if (App.state.page !== 'phases') return;
      if (e.target.matches('[data-ms-id]')) {
        try {
          await api().toggleMilestone(Number(e.target.getAttribute('data-ms-id')), e.target.checked);
          await loadAndRender();
        } catch (err) { ui().handleErr(err); }
      }
    });

    root.addEventListener('keydown', (e) => {
      if (App.state.page !== 'phases') return;
      if (e.key === 'Enter' && e.target.matches('[data-ms-input]')) {
        e.preventDefault();
        const btn = root.querySelector(`[data-ms-add="${e.target.getAttribute('data-ms-input')}"]`);
        if (btn) btn.click();
      }
    });
  }

  async function mount(container) {
    await loadAndRender();
  }

  App.pages.phases = { mount };
})();
