'use strict';
/* 应用主控脚本：页面路由、侧边栏角标、主题/字号、全局时钟、主进程事件订阅、提醒呈现 */

window.App = window.App || {};

(function () {
  App.api = window.api;
  App.subjectPresets = ['数学二', '408', '英语二', '期末复习', '政治', '数据结构', '计算机组成原理', '操作系统', '计算机网络', '复盘', '休息', '非学习', '其他'];
  App.subjectColors = {
    数学二: '#3b82f6', '408': '#8b5cf6', 英语二: '#10b981', 期末复习: '#f59e0b',
    复盘: '#14b8a6', 休息: '#64748b', 非学习: '#475569', 政治: '#ef4444', 其他: '#a855f7',
  };
  App.subjectColor = (s) => App.subjectColors[s] || '#6366f1';

  App.state = {
    page: 'today',
    today: '',
    viewDate: null,
    settings: {},
    settingsTab: 'schedule',
    scheduleTemplate: 'weekday',
    selectedSessionId: null,
    streak: 0,
    sleepReminderEnabled: true,
    _overtimeNotifiedFor: {},
  };

  const PAGE_TITLES = {
    today: ['今日计划', '按时间表推进，专注当前任务与倒计时'],
    checkin: ['打卡复盘', '记录今日得失，写下明天第一个任务'],
    stats: ['统计分析', '基于本机数据的真实学习统计，绝不上传'],
    mistakes: ['错题本', '记录错因与正确思路，1-3-7 天间隔复习'],
    videos: ['视频笔记', '本地视频语音转写为逐字稿，再用本地规则或 AI 整理成复习笔记'],
    phases: ['阶段计划', '基础 · 强化 · 冲刺，清晰掌握备考节奏'],
    settings: ['设置', '时间表、提醒、外观、自启与数据备份'],
  };

  const ui = () => App.ui;

  // 注入全局科目候选 datalist
  const dl = document.createElement('datalist');
  dl.id = 'subject-list-global';
  dl.innerHTML = App.subjectPresets.map((s) => `<option value="${ui().esc(s)}">`).join('');
  document.body.appendChild(dl);

  App.applyTheme = function (theme) {
    let resolved = theme || 'dark';
    if (resolved === 'system') {
      resolved = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    document.documentElement.setAttribute('data-theme', resolved);
  };

  App.applyFontScale = function (scale) {
    const v = Number(scale) || 1;
    document.documentElement.style.fontSize = (14 * v) + 'px';
  };

  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
      if (App.state.settings && App.state.settings.theme === 'system') App.applyTheme('system');
    });
  }

  window.appDebugSwitchTheme = function (t) {
    document.documentElement.setAttribute('data-theme', t);
  };

  function computeDaysUntil(dateStr, todayStr) {
    if (!dateStr || !todayStr) return null;
    const a = new Date(todayStr + 'T00:00:00').getTime();
    const b = new Date(dateStr + 'T00:00:00').getTime();
    return Math.round((b - a) / 86400000);
  }

  async function refreshSidebarOnly() {
    try {
      const boot = await apiSafe('getBootstrap', App.state.today || undefined);
      if (!boot) return;
      App.state.today = boot.today;
      App.state.settings = boot.settings;
      App.state.streak = boot.streak.streak;
      App.state.bootSystem = boot.system;
      App.state.sleepReminderEnabled = boot.sleepReminderEnabled;

      const cd = computeDaysUntil(boot.settings.exam_date, boot.today);
      document.getElementById('cd-days').textContent = cd !== null && cd >= 0 ? cd : (cd !== null ? '已过' : '--');
      document.getElementById('cd-target').textContent = boot.settings.target_school
        ? `${boot.settings.target_school} · ${boot.settings.exam_date || ''}`
        : `${boot.settings.target_year || ''} 考研 · ${boot.settings.exam_date || '未设日期'}`;

      document.getElementById('sidebar-streak').textContent = `${boot.streak.streak} 天`;
      document.getElementById('checkin-dot').style.display = boot.streak.checkedToday ? 'none' : 'inline-block';

      const due = boot.mistakeMeta ? boot.mistakeMeta.dueCount : 0;
      const mBadge = document.getElementById('mistake-badge');
      mBadge.style.display = due > 0 ? 'inline-block' : 'none';
      mBadge.textContent = due > 99 ? '99+' : due;

      document.getElementById('dnd-pill').style.display = boot.isDndActive ? 'inline-flex' : 'none';
      App.applyTheme(boot.settings.theme);
      App.applyFontScale(boot.settings.font_scale);
    } catch (err) {
      console.error('刷新侧边栏失败：', err);
    }
  }

  async function apiSafe(method, ...args) {
    return App.api[method](...args);
  }

  async function refreshTodaySoft() {
    const date = App.state.viewDate || App.state.today;
    const d = await App.api.getDay(date);
    App.state.todayData = d;
    const dayNum = new Date(date + 'T00:00:00').getDay();
    App.state.templateType = (dayNum === 0 || dayNum === 6) ? 'weekend' : 'weekday';
    if (App.state.page === 'today') {
      App.pages.today.render(document.getElementById('page-content'));
    }
  }

  App.refreshTodaySoft = refreshTodaySoft;
  App.refreshSidebarOnly = refreshSidebarOnly;

  App.refreshAll = async function (renderCurrent = true) {
    await refreshSidebarOnly();
    if (renderCurrent && App.state.page === 'today') {
      await refreshTodaySoft();
    }
  };

  window.refreshAll = App.refreshAll;

  App.switchPage = async function (page) {
    if (!App.pages[page]) return;
    App.state.page = page;
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-page') === page);
    });
      const [title, sub] = PAGE_TITLES[page] || [page, ''];
    document.getElementById('page-title').textContent = title;
    document.getElementById('page-subtitle').textContent = sub;
    document.title = `${title} - 考研学习进度助手`;

    const container = document.getElementById('page-content');
    container.scrollTop = 0;
    try {
      await App.pages[page].mount(container);
      if (page === 'today' && App.state._openManualOnNextToday) {
        App.state._openManualOnNextToday = false;
        // 触发补录弹窗（复用首页按钮）
        setTimeout(() => { const b = container.querySelector('[data-act="manual-new"]'); if (b) b.click(); }, 80);
      }
      refreshSidebarOnly();
    } catch (err) {
      console.error(`页面 ${page} 加载失败：`, err);
      container.innerHTML = `<div class="alert alert-danger">页面加载失败：${ui().esc(err.message || String(err))}<br/><button class="btn btn-sm btn-outline mt-8" onclick="window.switchPage('${page}')">重试</button></div>`;
    }
  };

  window.switchPage = App.switchPage;

  App.triggerTestReminder = async function () {
    try {
      const res = await App.api.testNotification();
      // 声音与横幅由主进程回推 'app:reminder' 统一播放/显示，避免双响
      setTimeout(() => {
        if (!res.notifySystemEnabled) {
          ui().toast('提示：系统桌面通知开关当前已关闭', '本次已播放提示音并显示应用内横幅。若需最小化到托盘也能收到通知，请到「设置 → 提醒与免打扰」开启「发送系统桌面通知」。', 'amber', 8000);
        } else if (!res.notificationSupported) {
          ui().toast('当前系统不支持原生通知', '已用声音 + 应用内横幅提醒你，Windows 通知需系统支持。', 'amber', 7000);
        } else {
          ui().toast('测试提醒已发送 ✓', '已尝试同时触发：Windows 系统通知 + 提示音 + 应用内横幅。若右下角没看到系统通知，请点「打开 Windows 通知设置」检查权限。', 'green', 6500, {
            label: '打开 Windows 通知设置',
            onClick: () => App.api.openWindowsNotificationSettings(),
          });
        }
      }, 150);
      return res;
    } catch (err) {
      ui().handleErr(err);
    }
  };

  /* ================= 主进程事件订阅 ================= */
  function setupIpcListeners() {
    App.api.onTick((data) => {
      // 主进程每 2 秒对齐一次本地显示，无额外 DOM 重建
      if (data && typeof data.nowMs === 'number') updateClock(new Date());
    });

    App.api.onReminder((ev) => {
      window.__reminderReceived = (window.__reminderReceived || 0) + 1;
      document.getElementById('bell-dot').style.display = 'block';

      const s = ev.settingsSnapshot || App.state.settings || {};
      // 1. 提示音（免打扰且非测试时不响）
      if (!ev.dnd && s.sound_enabled !== false) {
        App.sound.playForReminder(s.sound_type || 'chime', s.volume ?? 0.7, ev.kind);
      }

      // 2. 应用内右上角横幅（非阻塞，不遮挡屏幕中央）
      const wantBanner = s.notify_banner !== false || ev.dnd;
      if (wantBanner) {
        ui().toast(
          ev.title + (ev.dnd ? '（免打扰静音）' : ''),
          ev.body,
          ev.kind === 'finish' ? 'green' : (ev.kind === 'start' ? 'accent' : 'amber'),
          ev.kind === 'test' ? 12000 : 28000,
          { label: '查看今日计划', onClick: () => { App.state.viewDate = App.state.today; App.state.selectedSessionId = ev.sessionId || null; App.switchPage('today'); } }
        );
      }

      // 3. 应用内居中弹窗（可配置；若用户正在填写弹窗表单则降级为横幅，绝不冲掉表单）
      const inFullscreen = !!document.fullscreenElement;
      if (!ev.dnd && (s.notify_modal || (ev.forceModal && s.notify_modal)) && !(inFullscreen && s.allow_fullscreen === false)) {
        if (!ui().isModalOpen()) {
          ui().openModal({
            title: ev.title,
            body: `<div style="font-size:1.02rem;line-height:1.7;color:var(--text)">${ui().esc(ev.body)}</div>`,
            footer: `
              <button class="btn" data-close="1">知道了</button>
              <button class="btn btn-primary" id="rm-go-today">前往今日计划</button>
            `,
            onMount(root) {
              root.querySelector('#rm-go-today').addEventListener('click', () => {
                ui().closeModal();
                App.state.viewDate = App.state.today;
                App.state.selectedSessionId = ev.sessionId || null;
                App.switchPage('today');
              });
            },
          });
        }
      }
    });

    let refreshTimer = null;
    App.api.onDataChanged((info) => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        if (info && info.settings) {
          const prevTheme = App.state.settings.theme;
          App.state.settings = info.settings;
          if (info.settings.theme !== prevTheme) App.applyTheme(info.settings.theme);
        }
        // 不打断用户正在输入或打开的弹窗
        if (isUserTypingOrModal()) return;
        refreshSidebarOnly();
        if (App.state.page === 'today') {
          refreshTodaySoft().catch(() => {});
        }
      }, 320);
    });

    // 软件更新状态推送（只更新侧边栏按钮与软件更新页的状态区，绝不重绘输入框）
    if (App.api.onUpdateEvent) {
      App.api.onUpdateEvent((st) => {
        updateSidebarUpdateButton(st);
        if (App.state.page === 'settings' && App.state.settingsTab === 'update' && typeof App.refreshUpdateStatusBox === 'function') {
          try { App.refreshUpdateStatusBox(st); } catch (e) { console.error(e); }
        }
      });
    }

    // 视频笔记后台事件（转写进度、逐字稿实时片段、安装日志）
    if (App.api.onVideoNotesEvent) {
      App.api.onVideoNotesEvent((type, payload) => {
        if (App.pages.videos && typeof App.pages.videos.handleEvent === 'function') {
          try { App.pages.videos.handleEvent(type, payload); } catch (e) { console.error(e); }
        }
      });
    }

    App.api.onDataReloaded(async () => {
      App.state.selectedSessionId = null;
      App.state.viewDate = null;
      await App.switchPage('today');
    });

    App.api.onNavigate((data) => {
      if (data && data.page) {
        App.state.viewDate = App.state.today;
        if (data.sessionId) App.state.selectedSessionId = data.sessionId;
        App.switchPage(data.page);
      }
    });
  }

  function isUserTypingOrModal() {
    if (ui().isModalOpen()) return true;
    const el = document.activeElement;
    if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button'].includes(el.type)))) return true;
    return false;
  }

  /* ================= 通知记录抽屉 ================= */
  async function openDrawer() {
    const mask = document.getElementById('drawer-mask');
    mask.style.display = 'block';
    document.getElementById('bell-dot').style.display = 'none';
    const body = document.getElementById('drawer-body');
    body.innerHTML = '<p class="text-muted">正在加载…</p>';
    try {
      const list = await App.api.getNotificationHistory(null);
      body.innerHTML = list.length ? list.map((n) => `
        <div class="notif-item">
          <div class="notif-item-title">${ui().esc(n.title)}</div>
          <div class="notif-item-body">${ui().esc(n.body)}</div>
          <div class="notif-item-time">${ui().esc(n.fired_at.replace('T', ' '))} · 类型 ${ui().esc(n.kind)}</div>
        </div>
      `).join('') : '<p class="text-muted">暂无提醒记录。可以点击顶部「🔔 测试提醒」立即测试一次。</p>';
    } catch (e) {
      body.innerHTML = `<p class="text-red">加载失败：${ui().esc(e.message)}</p>`;
    }
  }

  function closeDrawer() {
    document.getElementById('drawer-mask').style.display = 'none';
  }

  function updateSidebarUpdateButton(st) {
    const btn = document.getElementById('btn-sidebar-update');
    if (!btn || !st) return;
    App.state.updateInfo = st;
    btn.classList.remove('btn-green', 'btn-outline');
    if (st.status === 'available' || st.status === 'downloaded') {
      btn.textContent = `🔄 新版本 v${st.latestVersion} 可更新`;
      btn.classList.add('btn-green');
    } else if (st.status === 'downloading') {
      btn.textContent = `🔄 下载更新中 ${Math.round((st.progress || 0) * 100)}%`;
      btn.classList.add('btn-outline');
    } else {
      btn.textContent = '🔄 检查更新';
      btn.classList.add('btn-outline');
    }
  }

  function updateClock(d) {
    const weeks = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
    document.getElementById('topbar-clock').textContent = ui().padClockFromDate(d);
    document.getElementById('topbar-date').textContent = `${d.getFullYear()}-${ui().pad(d.getMonth() + 1)}-${ui().pad(d.getDate())} ${weeks[d.getDay()]}`;
  }

  /* ================= 启动 ================= */
  async function boot() {
    // 绑定导航与全局按钮
    document.getElementById('nav-list').addEventListener('click', (e) => {
      const item = e.target.closest('.nav-item');
      if (item) App.switchPage(item.getAttribute('data-page'));
    });
    document.getElementById('btn-sidebar-tray').addEventListener('click', () => App.api.minimizeToTray());
    document.getElementById('btn-sidebar-update').addEventListener('click', async () => {
      App.state.settingsTab = 'update';
      await App.switchPage('settings');
      const st = App.state.updateInfo;
      if (!st || ['idle', 'up-to-date', 'error'].includes(st.status)) {
        try { await App.api.updateCheck(true); } catch (_) {}
      }
    });
    document.getElementById('btn-test-remind-top').addEventListener('click', () => App.triggerTestReminder());
    document.getElementById('btn-notif-drawer').addEventListener('click', openDrawer);
    document.getElementById('btn-close-drawer').addEventListener('click', closeDrawer);
    document.getElementById('drawer-mask').addEventListener('click', (e) => {
      if (e.target.id === 'drawer-mask') closeDrawer();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (ui().isModalOpen()) ui().closeModal();
        else closeDrawer();
      }
    });

    setupIpcListeners();

    await refreshSidebarOnly();
    try { updateSidebarUpdateButton(await App.api.updateGetState()); } catch (_) {}
    App.applyTheme(App.state.settings.theme);
    App.applyFontScale(App.state.settings.font_scale);

    await App.switchPage('today');

    // 每秒更新时钟与首页计时文字（backgroundThrottling:false 保证切后台也精准）
    setInterval(() => {
      const now = new Date();
      updateClock(now);
      if (App.state.page === 'today' && App.pages.today && App.pages.today.tick) {
        App.pages.today.tick(now.getTime());
      }
      // 跨午夜自动刷新侧边栏与新一天时间表
      const ds = ui().localDateStr(now);
      if (App.state.today && ds !== App.state.today) {
        App.state.today = ds;
        App.state.viewDate = ds;
        refreshSidebarOnly().then(() => {
          if (App.state.page === 'today') refreshTodaySoft().catch(() => {});
        });
      }
    }, 1000);

    window.__appErrors = [];
    window.addEventListener('error', (e) => window.__appErrors.push(String(e.message || e)));
    window.addEventListener('unhandledrejection', (e) => window.__appErrors.push(String(e.reason)));
  }

  document.addEventListener('DOMContentLoaded', () => {
    boot().catch((err) => {
      console.error('启动失败：', err);
      document.getElementById('page-content').innerHTML = `<div class="alert alert-danger">程序初始化失败：${ui().esc(err.message || String(err))}</div>`;
    });
  });
})();
