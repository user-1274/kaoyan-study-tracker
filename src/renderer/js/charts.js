'use strict';
/* 纯 SVG 图表：饼图/环形图、近 30 天趋势折线图（零第三方库、完全离线） */

window.App = window.App || {};

(function () {
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function polar(cx, cy, r, angleRad) {
    return { x: cx + r * Math.cos(angleRad), y: cy + r * Math.sin(angleRad) };
  }

  function arcPath(cx, cy, rOuter, rInner, a0, a1) {
    const p1 = polar(cx, cy, rOuter, a0);
    const p2 = polar(cx, cy, rOuter, a1);
    const p3 = polar(cx, cy, rInner, a1);
    const p4 = polar(cx, cy, rInner, a0);
    const large = a1 - a0 > Math.PI ? 1 : 0;
    return `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)} A ${rOuter} ${rOuter} 0 ${large} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)} L ${p3.x.toFixed(2)} ${p3.y.toFixed(2)} A ${rInner} ${rInner} 0 ${large} 0 ${p4.x.toFixed(2)} ${p4.y.toFixed(2)} Z`;
  }

  function donut(items, options = {}) {
    const size = options.size || 220;
    const cx = size / 2;
    const cy = size / 2;
    const rOuter = size / 2 - 8;
    const rInner = rOuter - (options.thickness || 30);
    const total = (items || []).reduce((s, it) => s + (it.seconds || 0), 0);
    const centerTop = options.centerTop || '总学习';
    const centerVal = options.centerVal || '0';

    if (!total) {
      return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">
        <circle cx="${cx}" cy="${cy}" r="${(rOuter + rInner) / 2}" fill="none" stroke="rgba(148,163,184,0.14)" stroke-width="${rOuter - rInner}" />
        <text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="13" fill="currentColor" opacity="0.6">${esc(centerTop)}</text>
        <text x="${cx}" y="${cy + 18}" text-anchor="middle" font-size="14" fill="currentColor" opacity="0.7">暂无数据</text>
      </svg>`;
    }

    let angle = -Math.PI / 2;
    let paths = '';
    for (const it of items) {
      const frac = (it.seconds || 0) / total;
      if (frac <= 0) continue;
      const a1 = angle + frac * Math.PI * 2;
      const label = `${it.subject}：${((it.seconds || 0) / 3600).toFixed(1)} 小时（${(frac * 100).toFixed(1)}%）`;
      if (frac >= 0.9999) {
        const rMid = (rOuter + rInner) / 2;
        paths += `<circle cx="${cx}" cy="${cy}" r="${rMid}" fill="none" stroke="${esc(it.color || '#6366f1')}" stroke-width="${rOuter - rInner}"><title>${esc(label)}</title></circle>`;
      } else {
        paths += `<path d="${arcPath(cx, cy, rOuter, rInner, angle, Math.max(angle + 0.002, a1 - 0.012))}" fill="${esc(it.color || '#6366f1')}"><title>${esc(label)}</title></path>`;
      }
      angle = a1;
    }

    return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" style="overflow:visible">
      ${paths}
      <text x="${cx}" y="${cy - 4}" text-anchor="middle" font-size="12" fill="currentColor" opacity="0.62">${esc(centerTop)}</text>
      <text x="${cx}" y="${cy + 18}" text-anchor="middle" font-size="18" font-weight="700" fill="currentColor">${esc(centerVal)}</text>
    </svg>`;
  }

  function line30d(data, goalExamHours = 5) {
    const W = 960;
    const H = 280;
    const pad = { l: 44, r: 22, t: 26, b: 38 };
    const innerW = W - pad.l - pad.r;
    const innerH = H - pad.t - pad.b;
    const maxData = Math.max(
      goalExamHours,
      ...data.map((d) => Math.max(d.examHours || 0, d.studyHours || 0)),
      1
    );
    const step = maxData <= 8 ? 2 : 5;
    const yMax = Math.ceil(maxData / step) * step;
    const xAt = (i) => pad.l + (data.length <= 1 ? innerW / 2 : (i / (data.length - 1)) * innerW);
    const yAt = (h) => pad.t + innerH - (Math.min(yMax, h) / yMax) * innerH;

    let grid = '';
    const rows = 4;
    for (let i = 0; i <= rows; i++) {
      const val = (yMax / rows) * i;
      const y = yAt(val);
      grid += `<line x1="${pad.l}" y1="${y}" x2="${W - pad.r}" y2="${y}" stroke="currentColor" stroke-opacity="0.09" />
        <text x="${pad.l - 8}" y="${y + 4}" text-anchor="end" font-size="11" fill="currentColor" opacity="0.6">${val}h</text>`;
    }

    let labels = '';
    data.forEach((d, i) => {
      if (i % 5 === 0 || i === data.length - 1) {
        labels += `<text x="${xAt(i)}" y="${H - 12}" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.6">${esc(d.label)}</text>`;
      }
    });

    const ptsStudy = data.map((d, i) => `${xAt(i).toFixed(1)},${yAt(d.studyHours).toFixed(1)}`).join(' ');
    const ptsExam = data.map((d, i) => `${xAt(i).toFixed(1)},${yAt(d.examHours).toFixed(1)}`).join(' ');
    const areaPts = `${pad.l},${yAt(0)} ${ptsStudy} ${xAt(data.length - 1).toFixed(1)},${yAt(0)}`;
    const goalY = yAt(goalExamHours);

    const dots = data.map((d, i) => {
      const title = `${d.date}：考研净学习 ${d.examHours}h，含期末总学习 ${d.studyHours}h`;
      return `<circle cx="${xAt(i)}" cy="${yAt(d.studyHours)}" r="3" fill="#f59e0b"><title>${esc(title)}</title></circle>
              <circle cx="${xAt(i)}" cy="${yAt(d.examHours)}" r="3" fill="#3b82f6"><title>${esc(title)}</title></circle>`;
    }).join('');

    return `<svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;height:auto">
      <defs>
        <linearGradient id="trendGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.24" />
          <stop offset="100%" stop-color="#f59e0b" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${grid}
      <polygon points="${areaPts}" fill="url(#trendGrad)" />
      <polyline points="${ptsStudy}" fill="none" stroke="#f59e0b" stroke-width="2.5" stroke-linejoin="round" />
      <polyline points="${ptsExam}" fill="none" stroke="#3b82f6" stroke-width="2.5" stroke-linejoin="round" />
      <line x1="${pad.l}" y1="${goalY}" x2="${W - pad.r}" y2="${goalY}" stroke="#10b981" stroke-width="1.5" stroke-dasharray="6,5" />
      <text x="${W - pad.r}" y="${goalY - 6}" text-anchor="end" font-size="11" fill="#10b981">考研净学习目标 ${goalExamHours}h</text>
      ${dots}
      ${labels}
    </svg>`;
  }

  window.App.charts = { donut, line30d };
})();
