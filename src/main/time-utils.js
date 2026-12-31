'use strict';

/**
 * 本地时间工具（全部基于本地时区，严禁使用 toISOString 切片，避免 UTC 跨日偏差）。
 */

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDateLocal(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function todayStr(nowMs = Date.now()) {
  return formatDateLocal(new Date(nowMs));
}

function nowISO(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return `${formatDateLocal(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function parseDateLocal(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0);
}

function addDays(dateStr, delta) {
  const d = parseDateLocal(dateStr);
  d.setDate(d.getDate() + delta);
  return formatDateLocal(d);
}

function diffDays(fromDate, toDate) {
  const a = parseDateLocal(fromDate);
  const b = parseDateLocal(toDate);
  return Math.round((b - a) / 86400000);
}

/** 周一作为一周的开始，返回 'YYYY-MM-DD' */
function startOfWeek(dateStr) {
  const d = parseDateLocal(dateStr);
  const day = d.getDay(); // 0=周日 ... 6=周六
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return formatDateLocal(d);
}

function endOfWeek(dateStr) {
  return addDays(startOfWeek(dateStr), 6);
}

function startOfMonth(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  return `${y}-${pad2(m)}-01`;
}

function endOfMonth(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  return `${y}-${pad2(m)}-${pad2(last)}`;
}

/** 周六/周日返回 weekend，其余返回 weekday */
function templateTypeForDate(dateStr) {
  const day = parseDateLocal(dateStr).getDay();
  return day === 0 || day === 6 ? 'weekend' : 'weekday';
}

function isValidHHMM(str) {
  if (typeof str !== 'string' || !/^\d{1,2}:\d{2}$/.test(str)) return false;
  const [h, m] = str.split(':').map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function hhmmToMinutes(hhmm) {
  if (!isValidHHMM(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function minutesToHHMM(totalMin) {
  const m = ((Math.round(totalMin) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

function weekdayCN(dateStr) {
  const names = ['日', '一', '二', '三', '四', '五', '六'];
  return '星期' + names[parseDateLocal(dateStr).getDay()];
}

function formatDuration(seconds, compact = false) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (compact) {
    if (h > 0 && m > 0) return `${h}小时${m}分`;
    if (h > 0) return `${h}小时`;
    if (m > 0) return `${m}分钟`;
    return `${sec}秒`;
  }
  if (h > 0) return `${h}小时${pad2(m)}分`;
  return `${m}分钟`;
}

function formatHMS(seconds) {
  const sign = seconds < 0 ? '-' : '';
  const s = Math.abs(Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${sign}${h}:${pad2(m)}:${pad2(sec)}` : `${sign}${pad2(m)}:${pad2(sec)}`;
}

/** 估算某考研年份（如 2028 考研）初试日期：前一年 12 月第三个周六 */
function estimateExamDate(targetYear) {
  const year = Number(targetYear);
  if (!Number.isFinite(year)) return '';
  const examYear = year - 1;
  const first = new Date(examYear, 11, 1);
  const firstSaturdayOffset = (6 - first.getDay() + 7) % 7;
  const thirdSaturday = 1 + firstSaturdayOffset + 14;
  return `${examYear}-12-${pad2(thirdSaturday)}`;
}

module.exports = {
  pad2,
  formatDateLocal,
  todayStr,
  nowISO,
  parseDateLocal,
  addDays,
  diffDays,
  startOfWeek,
  endOfWeek,
  startOfMonth,
  endOfMonth,
  templateTypeForDate,
  isValidHHMM,
  hhmmToMinutes,
  minutesToHHMM,
  weekdayCN,
  formatDuration,
  formatHMS,
  estimateExamDate,
};
