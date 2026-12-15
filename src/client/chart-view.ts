// Wave U3C: zero-dependency SVG renderer for evaluated FileMaker charts (EvaluatedChartData from
// src/native/charts.ts; formulas never reach the browser). Every element is built with createElementNS and every
// text goes through textContent; colours and sizes are SVG presentation attributes (the CSP forbids style attributes).
import { h } from './dom.ts';
import type { ChartType, EvaluatedChartData, EvaluatedChartSeries } from '../native/charts.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PIE_PALETTE = ['#4e79a7', '#f28e2b', '#e15759', '#76b7b2', '#59a14f', '#edc948', '#b07aa1', '#9c755f'];
const INK = '#3a3f45';
const MUTED = '#6b7280';
const GRID = '#e5e7eb';
const AXIS = '#9ca3af';
const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';

type Attrs = Record<string, string | number>;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Attrs = {}, text?: string): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}

function tip(el: SVGElement, text: string): SVGElement {
  el.append(svg('title', {}, text));
  return el;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Compact number text: 1.2B, 3.4M, 45k, 12.5, 0.25. */
export function formatCompact(n: number): string {
  if (!Number.isFinite(n)) return '';
  const a = Math.abs(n);
  const trim = (x: number, d: number) => String(Number(x.toFixed(d)));
  if (a >= 1e9) return trim(n / 1e9, 1) + 'B';
  if (a >= 1e6) return trim(n / 1e6, 1) + 'M';
  if (a >= 1e4) return trim(n / 1e3, 0) + 'k';
  if (a >= 1e3) return trim(n / 1e3, 1) + 'k';
  if (a >= 1 || a === 0) return trim(n, 1);
  return trim(n, 3);
}

/** Full-precision tooltip number (grouped thousands, up to 4 decimals). */
const formatFull = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 4 });

/** Rounded axis ticks spanning [min, max]. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min === max) {
    const d = min === 0 ? 1 : Math.abs(min) * 0.5;
    min -= d;
    max += d;
  }
  const raw = (max - min) / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const out: number[] = [];
  for (let v = lo, i = 0; v <= hi + step / 2 && i < 50; v += step, i++) out.push(Number(v.toPrecision(12)));
  return out;
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

function isEmpty(d: EvaluatedChartData): boolean {
  if (!d.series.length) return true;
  if (d.chartType === 'pie') return !(d.series[0]?.values ?? []).some((v) => finite(v) && v > 0);
  if (d.chartType === 'scatter' || d.chartType === 'bubble') return !d.series.some((s) => s.values.some((v, i) => finite(v) && finite(s.xValues?.[i])));
  return !d.series.some((s) => s.values.some(finite));
}

interface Box { x: number; y: number; w: number; h: number }

const text = (x: number, y: number, s: string, attrs: Attrs = {}) =>
  svg('text', { x: r2(x), y: r2(y), 'font-family': FONT, 'font-size': 11, fill: MUTED, ...attrs }, s);

/** Shortens a label to about `px` pixels (average 6.2px per character at 11px). */
const fit = (s: string, px: number) => {
  const max = Math.max(1, Math.floor(px / 6.2));
  const cps = Array.from(s);
  return cps.length > max ? cps.slice(0, Math.max(1, max - 1)).join('') + '…' : s;
};

function legend(root: SVGElement, items: { label: string; color: string }[], width: number, bottom: number): number {
  if (!items.length) return 0;
  const g = svg('g', { class: 'fm-chart-legend' });
  const rows: { label: string; color: string; w: number }[][] = [[]];
  let lineW = 0;
  for (const it of items.slice(0, 40)) {
    const label = fit(it.label, 160);
    const w = 18 + Array.from(label).length * 6.2 + 14;
    if (lineW + w > width - 20 && rows[rows.length - 1].length) {
      rows.push([]);
      lineW = 0;
    }
    rows[rows.length - 1].push({ label, color: it.color, w });
    lineW += w;
  }
  const lineH = 16;
  const top = bottom - rows.length * lineH;
  rows.forEach((row, ri) => {
    const total = row.reduce((a, b) => a + b.w, 0);
    let x = (width - total) / 2;
    const y = top + ri * lineH;
    for (const it of row) {
      g.append(svg('rect', { x: r2(x), y: r2(y + 3), width: 10, height: 10, rx: 2, fill: it.color }));
      g.append(text(x + 14, y + 12, it.label, { fill: INK }));
      x += it.w;
    }
  });
  root.append(g);
  return rows.length * lineH + 6;
}

function emptyState(root: SVGElement, w: number, h: number): void {
  root.append(text(w / 2, h / 2, 'No chart data', { 'text-anchor': 'middle', 'dominant-baseline': 'middle', 'font-size': 13 }));
}

// ---- category charts (column, bar, line, area and their stacked forms) -----------------------------------------

function categoryChart(root: SVGElement, d: EvaluatedChartData, plot: Box): void {
  const type = d.chartType;
  const horizontal = type === 'bar' || type === 'stacked-bar';
  const stacked = type === 'stacked-column' || type === 'stacked-bar';
  const n = Math.max(d.categories.length, ...d.series.map((s) => s.values.length));
  let lo = 0, hi = 0;
  if (stacked) {
    for (let i = 0; i < n; i++) {
      let pos = 0, neg = 0;
      for (const s of d.series) { const v = s.values[i]; if (finite(v)) (v >= 0 ? (pos += v) : (neg += v)); }
      hi = Math.max(hi, pos);
      lo = Math.min(lo, neg);
    }
  } else {
    for (const s of d.series) for (const v of s.values) if (finite(v)) { hi = Math.max(hi, v); lo = Math.min(lo, v); }
  }
  const ticks = niceTicks(lo, hi);
  const vMin = ticks[0], vMax = ticks[ticks.length - 1];
  const span = vMax - vMin || 1;
  // Value -> pixel along the value axis; category index -> band start along the category axis.
  const valueLen = horizontal ? plot.w : plot.h;
  const catLen = horizontal ? plot.h : plot.w;
  const vpx = (v: number) => ((v - vMin) / span) * valueLen;
  const band = catLen / Math.max(1, n);
  const grid = svg('g', { class: 'fm-chart-grid' });
  const axis = svg('g', { class: 'fm-chart-axis' });
  for (const t of ticks) {
    const p = vpx(t);
    if (horizontal) {
      const x = plot.x + p;
      grid.append(svg('line', { x1: r2(x), y1: plot.y, x2: r2(x), y2: plot.y + plot.h, stroke: GRID, 'stroke-width': 1 }));
      axis.append(text(x, plot.y + plot.h + 14, formatCompact(t), { 'text-anchor': 'middle' }));
    } else {
      const y = plot.y + plot.h - p;
      grid.append(svg('line', { x1: plot.x, y1: r2(y), x2: plot.x + plot.w, y2: r2(y), stroke: GRID, 'stroke-width': 1 }));
      axis.append(text(plot.x - 6, y + 4, formatCompact(t), { 'text-anchor': 'end' }));
    }
  }
  // Category labels: thinned so they do not overlap.
  const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(catLen / (horizontal ? 16 : 44)))));
  for (let i = 0; i < n; i += every) {
    const label = d.categories[i] ?? String(i + 1);
    if (horizontal) axis.append(text(plot.x - 6, plot.y + band * i + band / 2 + 4, fit(label, 70), { 'text-anchor': 'end' }));
    else axis.append(text(plot.x + band * i + band / 2, plot.y + plot.h + 14, fit(label, band * every - 4), { 'text-anchor': 'middle' }));
  }
  const zero = vpx(Math.min(Math.max(0, vMin), vMax));
  if (horizontal) axis.append(svg('line', { x1: r2(plot.x + zero), y1: plot.y, x2: r2(plot.x + zero), y2: plot.y + plot.h, stroke: AXIS, 'stroke-width': 1 }));
  else axis.append(svg('line', { x1: plot.x, y1: r2(plot.y + plot.h - zero), x2: plot.x + plot.w, y2: r2(plot.y + plot.h - zero), stroke: AXIS, 'stroke-width': 1 }));
  root.append(grid, axis);
  const marks = svg('g', { class: 'fm-chart-marks' });
  const label = (s: EvaluatedChartSeries, i: number, v: number) => `${s.name} • ${d.categories[i] ?? i + 1}: ${formatFull(v)}`;
  const dataLabel = (x: number, y: number, v: number, anchor = 'middle') => marks.append(text(x, y, formatCompact(v), { 'text-anchor': anchor, fill: INK, 'font-size': 10 }));

  if (type === 'line' || type === 'area') {
    const pt = (i: number, v: number) => ({ x: plot.x + band * i + band / 2, y: plot.y + plot.h - vpx(v) });
    const base = plot.y + plot.h - zero;
    d.series.forEach((s) => {
      // Empty values break the line into runs.
      const runs: { i: number; v: number }[][] = [];
      let cur: { i: number; v: number }[] = [];
      for (let i = 0; i < n; i++) {
        const v = s.values[i];
        if (finite(v)) cur.push({ i, v });
        else if (cur.length) { runs.push(cur); cur = []; }
      }
      if (cur.length) runs.push(cur);
      for (const run of runs) {
        const pts = run.map(({ i, v }) => pt(i, v));
        const line = pts.map((p) => `${r2(p.x)},${r2(p.y)}`).join(' ');
        if (type === 'area') {
          const first = pts[0], last = pts[pts.length - 1];
          marks.append(svg('path', { d: `M${r2(first.x)},${r2(base)} L${line.replace(/ /g, ' L')} L${r2(last.x)},${r2(base)} Z`, fill: s.color, 'fill-opacity': 0.25, stroke: 'none' }));
        }
        marks.append(svg('polyline', { points: line, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
        run.forEach(({ i, v }, k) => {
          const p = pts[k];
          marks.append(tip(svg('circle', { cx: r2(p.x), cy: r2(p.y), r: n > 60 ? 2 : 3.5, fill: '#fff', stroke: s.color, 'stroke-width': 2 }), label(s, i, v)));
          if (d.showDataLabels) dataLabel(p.x, p.y - 7, v);
        });
      }
    });
  } else {
    const groups = stacked ? 1 : d.series.length;
    const inner = band * 0.75;
    const thick = Math.max(1, inner / Math.max(1, groups));
    for (let i = 0; i < n; i++) {
      let pos = 0, neg = 0;
      d.series.forEach((s, si) => {
        const v = s.values[i];
        if (!finite(v)) return;
        let from: number, to: number;
        if (stacked) {
          from = v >= 0 ? pos : neg;
          to = from + v;
          if (v >= 0) pos = to; else neg = to;
        } else {
          from = 0;
          to = v;
        }
        const a = vpx(Math.min(Math.max(from, vMin), vMax)), b = vpx(Math.min(Math.max(to, vMin), vMax));
        const off = band * i + (band - inner) / 2 + (stacked ? 0 : si * thick);
        const len = Math.abs(b - a);
        const rect = horizontal
          ? svg('rect', { x: r2(plot.x + Math.min(a, b)), y: r2(plot.y + off), width: r2(len), height: r2(thick), fill: s.color })
          : svg('rect', { x: r2(plot.x + off), y: r2(plot.y + plot.h - Math.max(a, b)), width: r2(thick), height: r2(len), fill: s.color });
        marks.append(tip(rect, label(s, i, v)));
        if (d.showDataLabels) {
          if (horizontal) dataLabel(plot.x + Math.max(a, b) + 3, plot.y + off + thick / 2 + 4, v, 'start');
          else dataLabel(plot.x + off + thick / 2, plot.y + plot.h - Math.max(a, b) - 3, v);
        }
      });
    }
  }
  root.append(marks);
}

// ---- pie ---------------------------------------------------------------------------------------------------------

function pieChart(root: SVGElement, d: EvaluatedChartData, plot: Box): void {
  const s = d.series[0];
  const slices = s.values.map((v, i) => ({ v: finite(v) && v > 0 ? v : 0, label: d.categories[i] ?? String(i + 1), color: PIE_PALETTE[i % PIE_PALETTE.length] })).filter((x) => x.v > 0);
  const total = slices.reduce((a, b) => a + b.v, 0);
  const cx = plot.x + plot.w / 2, cy = plot.y + plot.h / 2;
  const r = Math.max(4, Math.min(plot.w, plot.h) / 2 - 4);
  const g = svg('g', { class: 'fm-chart-marks' });
  const pct = (v: number) => `${String(Number(((v / total) * 100).toFixed(1)))}%`;
  if (slices.length === 1) {
    const only = slices[0];
    g.append(tip(svg('circle', { cx: r2(cx), cy: r2(cy), r: r2(r), fill: only.color, stroke: '#fff', 'stroke-width': 1 }), `${only.label}: ${formatFull(only.v)} (100%)`));
    g.append(text(cx, cy + 4, '100%', { 'text-anchor': 'middle', fill: '#fff', 'font-size': 12 }));
  } else {
    let a0 = -Math.PI / 2;
    for (const sl of slices) {
      const a1 = a0 + (sl.v / total) * Math.PI * 2;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const p0 = { x: cx + r * Math.cos(a0), y: cy + r * Math.sin(a0) };
      const p1 = { x: cx + r * Math.cos(a1), y: cy + r * Math.sin(a1) };
      const path = `M${r2(cx)},${r2(cy)} L${r2(p0.x)},${r2(p0.y)} A${r2(r)},${r2(r)} 0 ${large} 1 ${r2(p1.x)},${r2(p1.y)} Z`;
      g.append(tip(svg('path', { d: path, fill: sl.color, stroke: '#fff', 'stroke-width': 1.5 }), `${sl.label}: ${formatFull(sl.v)} (${pct(sl.v)})`));
      if (sl.v / total >= 0.04) {
        const mid = (a0 + a1) / 2;
        const lr = r * 0.65;
        const shown = d.showDataLabels ? `${fit(sl.label, r * 0.6)} ${pct(sl.v)}` : pct(sl.v);
        g.append(text(cx + lr * Math.cos(mid), cy + lr * Math.sin(mid) + 4, shown, { 'text-anchor': 'middle', fill: '#fff', 'font-size': 11 }));
      }
      a0 = a1;
    }
  }
  root.append(g);
}

// ---- scatter and bubble ------------------------------------------------------------------------------------------

function xyChart(root: SVGElement, d: EvaluatedChartData, plot: Box): void {
  const pts: { s: EvaluatedChartSeries; x: number; y: number; r?: number }[] = [];
  for (const s of d.series) {
    s.values.forEach((y, i) => {
      const x = s.xValues?.[i];
      if (!finite(y) || !finite(x)) return;
      const r = s.rValues?.[i];
      if (d.chartType === 'bubble' && !(finite(r) && r > 0)) return;
      pts.push({ s, x, y, ...(d.chartType === 'bubble' ? { r: r as number } : {}) });
    });
  }
  const xt = niceTicks(Math.min(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.x)));
  const yt = niceTicks(Math.min(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.y)));
  const x0 = xt[0], x1 = xt[xt.length - 1], y0 = yt[0], y1 = yt[yt.length - 1];
  const px = (x: number) => plot.x + ((x - x0) / (x1 - x0 || 1)) * plot.w;
  const py = (y: number) => plot.y + plot.h - ((y - y0) / (y1 - y0 || 1)) * plot.h;
  const grid = svg('g', { class: 'fm-chart-grid' });
  const axis = svg('g', { class: 'fm-chart-axis' });
  for (const t of xt) {
    grid.append(svg('line', { x1: r2(px(t)), y1: plot.y, x2: r2(px(t)), y2: plot.y + plot.h, stroke: GRID, 'stroke-width': 1 }));
    axis.append(text(px(t), plot.y + plot.h + 14, formatCompact(t), { 'text-anchor': 'middle' }));
  }
  for (const t of yt) {
    grid.append(svg('line', { x1: plot.x, y1: r2(py(t)), x2: plot.x + plot.w, y2: r2(py(t)), stroke: GRID, 'stroke-width': 1 }));
    axis.append(text(plot.x - 6, py(t) + 4, formatCompact(t), { 'text-anchor': 'end' }));
  }
  axis.append(svg('line', { x1: plot.x, y1: plot.y + plot.h, x2: plot.x + plot.w, y2: plot.y + plot.h, stroke: AXIS, 'stroke-width': 1 }));
  axis.append(svg('line', { x1: plot.x, y1: plot.y, x2: plot.x, y2: plot.y + plot.h, stroke: AXIS, 'stroke-width': 1 }));
  root.append(grid, axis);
  const marks = svg('g', { class: 'fm-chart-marks' });
  const maxR = Math.max(1, ...pts.map((p) => p.r ?? 0));
  const bubbleMax = Math.max(6, Math.min(plot.w, plot.h) / 10);
  // Largest bubbles first so small ones stay visible on top.
  const ordered = d.chartType === 'bubble' ? [...pts].sort((a, b) => (b.r ?? 0) - (a.r ?? 0)) : pts;
  for (const p of ordered) {
    const radius = p.r !== undefined ? Math.max(2, Math.sqrt(p.r / maxR) * bubbleMax) : 4;
    const desc = `${p.s.name}: x ${formatFull(p.x)}, y ${formatFull(p.y)}${p.r !== undefined ? `, size ${formatFull(p.r)}` : ''}`;
    marks.append(tip(svg('circle', { cx: r2(px(p.x)), cy: r2(py(p.y)), r: r2(radius), fill: p.s.color, 'fill-opacity': p.r !== undefined ? 0.55 : 0.85, stroke: p.s.color, 'stroke-width': 1 }), desc));
    if (d.showDataLabels) marks.append(text(px(p.x), py(p.y) - radius - 3, formatCompact(p.y), { 'text-anchor': 'middle', fill: INK, 'font-size': 10 }));
  }
  root.append(marks);
}

// ---- entry -------------------------------------------------------------------------------------------------------

const TYPE_NAMES: Record<ChartType, string> = {
  column: 'Column', 'stacked-column': 'Stacked column', bar: 'Bar', 'stacked-bar': 'Stacked bar', line: 'Line', area: 'Area', pie: 'Pie', scatter: 'Scatter', bubble: 'Bubble',
};

/** Renders an evaluated chart as an SVG inside a `.fm-chart-wrap` container. */
export function renderChartSvg(data: EvaluatedChartData, width: number, height: number): HTMLElement {
  const W = Math.max(40, Math.round(Number.isFinite(width) ? width : 0));
  const H = Math.max(30, Math.round(Number.isFinite(height) ? height : 0));
  const wrap = h('div', { class: 'fm-chart-wrap' });
  const label = data.title ? `${TYPE_NAMES[data.chartType] ?? 'Chart'} chart: ${data.title}` : `${TYPE_NAMES[data.chartType] ?? 'Chart'} chart`;
  const root = svg('svg', { class: 'fm-chart-svg', role: 'img', 'aria-label': label, viewBox: `0 0 ${W} ${H}`, width: '100%', height: '100%', preserveAspectRatio: 'xMidYMid meet' });
  root.append(svg('title', {}, label));
  root.append(svg('rect', { x: 0, y: 0, width: W, height: H, fill: '#fff' }));
  let top = 8;
  if (data.title) {
    root.append(text(W / 2, top + 14, fit(data.title, W - 16), { 'text-anchor': 'middle', fill: INK, 'font-size': 14, 'font-weight': 600, class: 'fm-chart-title' }));
    top += 24;
  }
  if (isEmpty(data)) {
    emptyState(root, W, H);
    wrap.append(root);
    return wrap;
  }
  const pie = data.chartType === 'pie';
  const items = pie
    ? data.series[0].values.map((v, i) => ({ v, label: data.categories[i] ?? String(i + 1), color: PIE_PALETTE[i % PIE_PALETTE.length] })).filter((x) => finite(x.v) && x.v > 0)
    : data.series.map((s) => ({ label: s.name, color: s.color }));
  const legendH = data.showLegend ? legend(root, items, W, H - 4) : 0;
  let left = 12, right = 12, bottom = 8 + legendH;
  if (!pie) {
    const horizontal = data.chartType === 'bar' || data.chartType === 'stacked-bar';
    left = horizontal ? Math.min(90, Math.max(40, 8 + 6.2 * Math.max(...data.categories.map((c) => Math.min(12, Array.from(c).length)), 3))) : 46;
    bottom += 20;
    right = 16;
    if (data.yAxisTitle) left += 16;
    if (data.xAxisTitle) bottom += 16;
  }
  const plot: Box = { x: left, y: top + 4, w: Math.max(10, W - left - right), h: Math.max(10, H - top - 4 - bottom) };
  if (!pie && data.xAxisTitle) root.append(text(plot.x + plot.w / 2, plot.y + plot.h + 34, fit(data.xAxisTitle, plot.w), { 'text-anchor': 'middle', fill: INK, 'font-size': 12, class: 'fm-chart-axis-title' }));
  if (!pie && data.yAxisTitle) {
    const cy = plot.y + plot.h / 2;
    root.append(text(14, cy, fit(data.yAxisTitle, plot.h), { 'text-anchor': 'middle', fill: INK, 'font-size': 12, transform: `rotate(-90 14 ${r2(cy)})`, class: 'fm-chart-axis-title' }));
  }
  if (pie) pieChart(root, data, plot);
  else if (data.chartType === 'scatter' || data.chartType === 'bubble') xyChart(root, data, plot);
  else categoryChart(root, data, plot);
  wrap.append(root);
  return wrap;
}
