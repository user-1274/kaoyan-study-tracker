'use strict';
/* UI 通用工具：HTML 转义、时间格式化、Toast 横幅、通用弹窗与二次确认 */

window.App = window.App || {};

(function () {
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function fmtClock(sec) {
    const s = Math.max(0, Math.floor(Math.abs(sec || 0)));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
  }

  function fmtDur(sec, short = false) {
    const s = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0 && m > 0) return short ? `${h}h${m}m` : `${h}小时${m}分`;
    if (h > 0) return short ? `${h}h` : `${h}小时`;
    if (m > 0) return short ? `${m}m` : `${m}分钟`;
    return short ? `${s}s` : `${s}秒`;
  }

  function fmtMinText(sec) {
    return `${Math.round((sec || 0) / 60)} 分钟`;
  }

  const STATUS_META = {
    pending: { text: '未开始', cls: 'status-pending' },
    running: { text: '进行中', cls: 'status-running' },
    paused: { text: '已暂停', cls: 'status-paused' },
    completed: { text: '已完成', cls: 'status-completed' },
    skipped: { text: '跳过', cls: 'status-skipped' },
    overtime: { text: '超时', cls: 'status-overtime' },
  };

  function statusPill(st) {
    const m = STATUS_META[st] || STATUS_META.pending;
    return `<span class="pill ${m.cls}">${m.text}</span>`;
  }

  function categoryLabel(c) {
    return { exam: '考研科目', final: '期末复习', life: '休息/生活' }[c] || c;
  }

  function toast(title, body = '', type = 'accent', duration = 3600, action = null) {
    const stack = document.getElementById('toast-stack');
    if (!stack) return;
    // 普通操作提示最多同时保留 4 条，防止刷屏；提醒横幅也控制数量
    const simple = duration <= 5000 && !action;
    if (simple && stack.children.length > 6) stack.removeChild(stack.firstChild);

    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.innerHTML = `
      <div class="toast-header"><span>${esc(title)}</span><button class="toast-close" title="关闭">×</button></div>
      ${body ? `<div class="toast-body">${esc(body)}</div>` : ''}
      ${action ? `<div class="mt-8 action-row"><button class="btn btn-sm btn-primary" data-act="go">${esc(action.label)}</button></div>` : ''}
    `;
    el.querySelector('.toast-close').addEventListener('click', () => el.remove());
    if (action) {
      el.querySelector('[data-act="go"]').addEventListener('click', () => {
        try { action.onClick && action.onClick(); } catch (_) {}
        el.remove();
      });
    }
    stack.appendChild(el);
    if (duration > 0) setTimeout(() => { if (el.parentNode) el.remove(); }, duration);
  }

  let activeModalCloseCb = null;

  function isModalOpen() {
    return !!document.querySelector('#modal-root .modal-mask');
  }

  function closeModal() {
    const root = document.getElementById('modal-root');
    root.innerHTML = '';
    const cb = activeModalCloseCb;
    activeModalCloseCb = null;
    if (cb) { try { cb(); } catch (_) {} }
  }

  function openModal({ title, body, footer, wide, onMount, onClose, dismissable = true }) {
    closeModal();
    activeModalCloseCb = onClose || null;
    const root = document.getElementById('modal-root');
    root.innerHTML = `
      <div class="modal-mask">
        <div class="modal ${wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true">
          <div class="modal-header">
            <h3 class="modal-title">${esc(title)}</h3>
            <button class="btn btn-ghost btn-sm" data-close="1" title="关闭">✕</button>
          </div>
          <div class="modal-body" id="modal-body-inner"></div>
          ${footer !== null ? `<div class="modal-footer" id="modal-footer-inner"></div>` : ''}
        </div>
      </div>
    `;
    const bodyEl = root.querySelector('#modal-body-inner');
    if (typeof body === 'string') bodyEl.innerHTML = body;
    else if (body instanceof HTMLElement) bodyEl.appendChild(body);

    if (footer !== null) {
      const fEl = root.querySelector('#modal-footer-inner');
      if (typeof footer === 'string') fEl.innerHTML = footer;
      else if (footer instanceof HTMLElement) fEl.appendChild(footer);
    }

    root.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => closeModal()));
    if (dismissable) {
      root.querySelector('.modal-mask').addEventListener('mousedown', (e) => {
        if (e.target.classList.contains('modal-mask')) closeModal();
      });
    }
    if (onMount) onMount(root);
  }

  /** 二次确认弹窗：所有删除/清空/恢复均通过此函数确认 */
  function confirmDialog(opts = {}) {
    return new Promise((resolve) => {
      const {
        title = '请确认操作',
        message = '',
        detail = '',
        confirmText = '确认',
        cancelText = '取消',
        danger = false,
        requireCheck = null, // 字符串：勾选确认文字（危险操作额外保险）
      } = opts;

      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        closeModal();
        resolve(val);
      };

      openModal({
        title,
        dismissable: false,
        onClose: () => { if (!settled) { settled = true; resolve(false); } },
        body: `
          <div class="${danger ? 'danger-note' : 'alert alert-info'}">${esc(message)}</div>
          ${detail ? `<p class="text-muted" style="font-size:0.88rem;line-height:1.6;white-space:pre-wrap">${esc(detail)}</p>` : ''}
          ${requireCheck ? `
            <label class="flex" style="cursor:pointer;padding:8px 0">
              <input type="checkbox" id="confirm-extra-check" style="width:18px;height:18px;accent-color:var(--red)" />
              <span style="font-size:0.9rem">${esc(requireCheck)}</span>
            </label>` : ''}
        `,
        footer: `
          <button class="btn" id="cfm-cancel">${esc(cancelText)}</button>
          <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="cfm-ok" ${requireCheck ? 'disabled' : ''}>${esc(confirmText)}</button>
        `,
        onMount(root) {
          root.querySelector('#cfm-cancel').addEventListener('click', () => done(false));
          root.querySelector('#cfm-ok').addEventListener('click', () => done(true));
          const ck = root.querySelector('#confirm-extra-check');
          if (ck) ck.addEventListener('change', () => { root.querySelector('#cfm-ok').disabled = !ck.checked; });
          setTimeout(() => { const ok = root.querySelector('#cfm-ok'); if (ok && !requireCheck) ok.focus(); }, 30);
        },
      });
    });
  }

  function handleErr(err) {
    console.error(err);
    toast('操作未完成', (err && err.message) ? err.message : String(err), 'red', 5000);
  }

  function padClockFromDate(d) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function localDateStr(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function ruleTypeLabel(r) {
    if (r.type === 'elapsed') return `已进行 ${r.value} 分钟`;
    if (r.type === 'remaining') return `剩余 ${r.value} 分钟`;
    return `固定 ${r.value}`;
  }

  window.App.ui = {
    esc, pad, fmtClock, fmtDur, fmtMinText, statusPill, categoryLabel,
    toast, openModal, closeModal, isModalOpen, confirmDialog, handleErr,
    padClockFromDate, localDateStr, ruleTypeLabel,
  };
})();
