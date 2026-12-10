'use strict';

// Hand-drawn SVG charts (D15: no chart library). Built at the container's
// pixel width so text stays legible on a phone; the caller redraws on resize.
(function (root) {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const { fmtTokens } = root.OrgCore;

  function s(tag, attrs, children) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    for (const child of children || []) if (child) el.append(child);
    return el;
  }

  function text(x, y, value, cls, anchor) {
    const t = s('text', { x, y, class: cls, 'text-anchor': anchor || 'start' });
    t.textContent = value;
    return t;
  }

  /** A "nice" axis maximum: 1, 2, 2.5 or 5 × 10^n at or above value. */
  function niceMax(value) {
    if (!(value > 0)) return 1;
    const exp = Math.pow(10, Math.floor(Math.log10(value)));
    for (const step of [1, 2, 2.5, 5, 10]) if (step * exp >= value) return step * exp;
    return 10 * exp;
  }

  function shortDate(iso) {
    const d = new Date(`${iso}T12:00:00`);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  /**
   * Daily history: token bars on top, the weekly/included limit's daily peak
   * as a line below, 5-hour cap hits as marks on the bars.
   * @param {Array<{ date: string, tokens?: number, maxPrimaryPercent?: number, sessionCapHits?: number }>} days
   * @param {{ width: number, primaryName: string, onFocus: (day: any) => void }} options
   */
  function dailyChart(days, { width, primaryName, onFocus }) {
    const w = Math.max(280, Math.round(width));
    const left = 44;
    const right = 8;
    const barTop = 22;
    const barH = 132;
    const gap = 30;
    const lineTop = barTop + barH + gap;
    const lineH = 56;
    const axisY = lineTop + lineH + 18;
    const h = axisY + 4;
    const plotW = w - left - right;
    const n = Math.max(1, days.length);
    const slot = plotW / n;
    const barW = Math.max(2, Math.min(22, slot * 0.68));
    const maxTokens = niceMax(Math.max(...days.map((d) => d.tokens || 0)));

    const svg = s('svg', {
      class: 'chart', width: w, height: h, viewBox: `0 0 ${w} ${h}`, role: 'img',
      'aria-label': `Daily tokens and ${primaryName.toLowerCase()} for the last ${days.length} days`
    });

    // Token gridlines and axis labels.
    for (const f of [0, 0.5, 1]) {
      const y = barTop + barH - f * barH;
      svg.append(s('line', { x1: left, x2: w - right, y1: y, y2: y, class: f === 0 ? 'axis' : 'grid' }));
      svg.append(text(left - 6, y + 4, fmtTokens(maxTokens * f), 'tick', 'end'));
    }
    svg.append(text(left, barTop - 10, 'Tokens / day', 'chart-label'));

    // Limit-peak panel.
    for (const f of [0, 0.5, 1]) {
      const y = lineTop + lineH - f * lineH;
      svg.append(s('line', { x1: left, x2: w - right, y1: y, y2: y, class: f === 0 ? 'axis' : 'grid' }));
      svg.append(text(left - 6, y + 4, `${f * 100}%`, 'tick', 'end'));
    }
    svg.append(text(left, lineTop - 6, `${primaryName} · daily peak`, 'chart-label'));

    const points = [];
    const hits = [];
    days.forEach((d, i) => {
      const cx = left + slot * i + slot / 2;
      const tokens = d.tokens || 0;
      const bh = (tokens / maxTokens) * barH;
      const weekend = [0, 6].includes(new Date(`${d.date}T12:00:00`).getDay());
      svg.append(s('rect', {
        x: cx - barW / 2, y: barTop + barH - bh, width: barW, height: Math.max(0, bh), rx: Math.min(3, barW / 3),
        class: `bar${weekend ? ' weekend' : ''}${i === days.length - 1 ? ' today' : ''}`
      }));
      if (typeof d.maxPrimaryPercent === 'number') {
        points.push([cx, lineTop + lineH - (Math.min(100, Math.max(0, d.maxPrimaryPercent)) / 100) * lineH]);
      } else {
        points.push(null);
      }
      if (d.sessionCapHits > 0) hits.push([cx, barTop + barH - bh - 7, d.sessionCapHits]);
    });

    // Line segments, broken where a day has no reading.
    let run = [];
    const flush = () => {
      if (run.length > 1) svg.append(s('polyline', { points: run.map((p) => p.join(',')).join(' '), class: 'line' }));
      if (run.length === 1) svg.append(s('circle', { cx: run[0][0], cy: run[0][1], r: 2, class: 'dot' }));
      run = [];
    };
    for (const p of points) { if (p) run.push(p); else flush(); }
    flush();

    for (const [cx, cy] of hits) svg.append(s('circle', { cx, cy, r: 3, class: 'cap-hit' }));

    // X labels: about one every 70 px, always the last day.
    const every = Math.max(1, Math.ceil(70 / slot));
    days.forEach((d, i) => {
      if ((days.length - 1 - i) % every !== 0) return;
      const cx = left + slot * i + slot / 2;
      svg.append(text(cx, axisY, shortDate(d.date), 'tick', i === days.length - 1 ? 'end' : 'middle'));
    });

    // Hover / focus targets.
    const cursor = s('line', { x1: 0, x2: 0, y1: barTop, y2: lineTop + lineH, class: 'cursor', visibility: 'hidden' });
    svg.append(cursor);
    days.forEach((d, i) => {
      const x = left + slot * i;
      const hit = s('rect', { x, y: 0, width: slot, height: axisY - 10, class: 'hit' });
      const focus = () => {
        cursor.setAttribute('x1', String(x + slot / 2));
        cursor.setAttribute('x2', String(x + slot / 2));
        cursor.setAttribute('visibility', 'visible');
        onFocus(d);
      };
      hit.addEventListener('pointerenter', focus);
      hit.addEventListener('click', focus);
      svg.append(hit);
    });
    svg.addEventListener('pointerleave', () => {
      cursor.setAttribute('visibility', 'hidden');
      onFocus(days[days.length - 1]);
    });
    return svg;
  }

  root.OrgCharts = { dailyChart, shortDate };
})(globalThis);
