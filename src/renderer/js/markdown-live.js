'use strict';

/**
 * 流式 Markdown 渲染与文稿联动辅助（挂在 App.markdownLive）
 * - 流式生成期间使用 textContent 增量渲染纯文本（防 XSS、O(n) 无卡顿、无 HTML 标签闪烁），结束后一次性渲染 Markdown
 * - 文稿二分查找当前播放片段索引 + 时间戳解析工具
 */
(function () {
  function renderStreamText(el, text) {
    if (!el) return;
    el.textContent = text || '';
    const parent = el.closest('.vn3-right-body') || el.parentElement;
    if (parent) parent.scrollTop = parent.scrollHeight;
  }

  function parseTsSec(str) {
    const m = String(str || '').trim().match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
    if (!m) return 0;
    return m[3] !== undefined ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2]);
  }

  /** 在按 start 升序排列的 segments 中找当前播放时间 cur 所在的片段下标 */
  function findActiveIndex(segments, cur) {
    if (!segments || !segments.length || cur == null || isNaN(cur)) return -1;
    let lo = 0;
    let hi = segments.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((segments[mid].start || 0) <= cur) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (ans >= 0 && cur <= (segments[ans].end || segments[ans].start + 5) + 1.2) return ans;
    // 间隔空隙时返回最近刚播过的前一条
    return ans >= 0 && cur - (segments[ans].end || 0) < 4 ? ans : -1;
  }

  /** 提取 Markdown 中出现的所有 [mm:ss] 时间点（秒数组），供「只看重点」模式过滤文稿 */
  function extractTimestampsFromMarkdown(md) {
    const set = new Set();
    const re = /\[(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?\]/g;
    let m;
    while ((m = re.exec(String(md || '')))) {
      const sec = m[3] !== undefined ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2]);
      set.add(sec);
    }
    // 也兼容 **04:15 – 05:00** 这类粗体时间范围（未带方括号）
    const re2 = /(?<![:\d])(\d{1,2}):(\d{2})(?![:\d])/g;
    while ((m = re2.exec(String(md || '')))) {
      const sec = Number(m[1]) * 60 + Number(m[2]);
      if (sec < 24 * 3600) set.add(sec);
    }
    return [...set].sort((a, b) => a - b);
  }

  window.App.markdownLive = { renderStreamText, parseTsSec, findActiveIndex, extractTimestampsFromMarkdown };
})();
