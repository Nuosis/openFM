#!/usr/bin/env node
// Wave U3C offline eval: native chart decoding (src/native/charts.ts decodeChartSpec), chart evaluation with
// authorization (evaluateChartData) and the SVG renderer (src/client/chart-view.ts renderChartSvg under a DOM shim).
//
// Input: fixtures/originals/Charts-fmapp.fmp12 (read-only; opened through Snapshot and the vendored reader). It holds
// 50 chart objects on 15 layouts (docs/client-c1b-compatibility.md B6: 44 current record, 5 found set, 1 related).
//
// Scenarios:
//   DECODE    every chart object: decodes or is refused; counts per type / data source; slot-mapping spot checks
//             (Demo 5/12 title, axis titles, categories, series name; scatter x; bubble sizes; related occurrence;
//             summarized found set); 33/61 (undecoded ⟨fn:c7⟩ token) is refused, never invented
//   EVAL      delimited Demo 5/12, 5/14, 5/15, 5/16 and 12/11; found set 39/40 US Population; summarized 51/46 Congress;
//             related 45/32 NW SalespersonCustomers: non-empty categories and numeric series values (or a named 501)
//   RANDOM    a chart using Random (15/23) is refused 501, never rendered with invented values
//   SECURITY  denying a referenced field / table / nested unstored-calculation input gives 403 'field-no-access' and
//             the result carries no values; the record view predicate filters related records
//   RENDER    all 9 chart types and empty data render an <svg class="fm-chart-svg" role="img"> inside .fm-chart-wrap
//             with the expected rect/path/polyline/circle marks, title, legend and <title> tooltips; no innerHTML
//             or raw HTML anywhere (shim throws on innerHTML/outerHTML/insertAdjacentHTML; source text scan)
//
// Usage: node --no-warnings --experimental-strip-types evals/u3-charts-renderer.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { createHash } from 'node:crypto';
import { fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree, readLayoutDesigns } from '../vendor/fmp12-reader/src/index.ts';
import { Snapshot } from '../src/native/snapshot.ts';
import { prepare } from '../src/calc/capabilities.ts';
import { resolverFor } from '../src/read/relationships.ts';
import { decodeChartSpec, evaluateChartData, MAX_CHART_POINTS } from '../src/native/charts.ts';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/u3-charts-renderer-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const J = (v) => JSON.stringify(v);
const CANCEL = { deadline: Number.MAX_SAFE_INTEGER, check() {} };

async function section(name, fn) {
  try {
    await fn();
  } catch (e) {
    report.check(name, 'section ran without throwing', false, { error: String(e?.stack ?? e) });
  }
}

// ---- fixture -----------------------------------------------------------------------------------------------------
const FIXTURE = join(REPO, 'fixtures/originals/Charts-fmapp.fmp12');
const buf = readFileSync(FIXTURE);
const fd = openSync(FIXTURE, 'r');
const st = fstatSync(fd);
const gen = { seq: 1, sha256: createHash('sha256').update(buf).digest('hex'), dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, openedAt: new Date().toISOString(), token: 'eval' };
const snap = new Snapshot('Charts-fmapp', fd, gen);
const db = new FmpDatabase(bufferSource(buf));
const schema = db.schema;
const layoutNodes = buildTree(db.file, () => true, db.file.chunks(undefined, [4, 5])).child(4, 5);
const designs = readLayoutDesigns(db.file, schema).layouts;
const resolver = resolverFor(snap);
const scanAll = (tableId) => [...snap.scan(tableId, CANCEL)];

const charts = [];
const walk = (os, f) => { for (const o of os ?? []) { f(o); walk(o.children, f); } };
for (const L of designs) walk(L.objects, (o) => { if (o.kind === 'chart') charts.push({ layoutId: L.id, layout: L.name, occ: L.tableOccurrenceId, objectId: o.id }); });
const nodeOf = (layoutId, objectId) => layoutNodes?.child(layoutId, 5, objectId);
const specOf = (layoutId, objectId) => {
  const c = charts.find((x) => x.layoutId === layoutId && x.objectId === objectId);
  return c ? { c, spec: decodeChartSpec(nodeOf(layoutId, objectId), schema, c.occ) } : { c: undefined, spec: undefined };
};

const allowAll = { isTableAllowed: () => true, isFieldAllowed: () => true };
function run(layoutId, objectId, extra = {}) {
  const { c, spec } = specOf(layoutId, objectId);
  if (!spec) return { decoded: false };
  const tableId = resolver.tableOf(c.occ);
  const records = extra.records ?? scanAll(tableId);
  const res = evaluateChartData({
    spec, resolver, occurrenceId: c.occ, records, currentRecord: extra.currentRecord ?? records[0],
    host: { accountPrivilegeSetName: '[Full Access]', windowMode: 0 }, evaluationTime: '2026-12-15T12:00:00Z',
    cancel: CANCEL, budget: { visits: 5_000_000 }, steps: { left: 2_000_000 }, ...allowAll, ...extra.auth,
  });
  return { decoded: true, spec, res };
}
const numeric = (s) => s.values.some((v) => typeof v === 'number' && Number.isFinite(v));

// ---- DECODE ------------------------------------------------------------------------------------------------------
await section('DECODE', () => {
  const decoded = [], refused = [];
  const byType = {}, bySource = {};
  for (const c of charts) {
    const spec = decodeChartSpec(nodeOf(c.layoutId, c.objectId), schema, c.occ);
    if (spec) {
      decoded.push(`${c.layoutId}/${c.objectId}`);
      byType[spec.chartType] = (byType[spec.chartType] ?? 0) + 1;
      bySource[spec.dataSource] = (bySource[spec.dataSource] ?? 0) + 1;
    } else refused.push(`${c.layoutId}/${c.objectId}`);
  }
  const layouts = new Set(charts.map((c) => c.layoutId)).size;
  report.check('DECODE', 'fixture has 50 chart objects on 15 layouts', charts.length === 50 && layouts === 15, { charts: charts.length, layouts });
  report.check('DECODE', 'every chart decodes except 33/61 (undecoded function token)', decoded.length === 49 && J(refused) === J(['33/61']), { decoded: decoded.length, refused });
  const types = ['column', 'stacked-column', 'bar', 'stacked-bar', 'line', 'area', 'pie', 'scatter', 'bubble'];
  report.check('DECODE', 'all 9 chart types appear among decoded charts', types.every((t) => byType[t] > 0), { byType });
  report.check('DECODE', 'data sources: delimited, found-set and related', bySource.delimited === 43 && bySource['found-set'] === 5 && bySource.related === 1, { bySource });
  report.check('DECODE', 'undefined node gives undefined', decodeChartSpec(undefined, schema) === undefined);

  const demo = specOf(5, 12).spec;
  report.check('DECODE', 'Demo 5/12 slots 128..134: title, axis titles, categories, series data and name', demo?.chartType === 'column' && demo.dataSource === 'delimited'
    && demo.titleFormula === '"Revenue"' && demo.xAxisTitleFormula === '"Products"' && demo.yAxisTitleFormula === '"Revenue"'
    && demo.xFormula === '"A¶B¶C"' && demo.series.length === 1 && demo.series[0].yFormula === '"30¶15¶70"' && demo.series[0].nameFormula === '"Series 1"', { demo });
  const scatter = specOf(5, 16).spec;
  report.check('DECODE', 'scatter 5/16: per-series x at 133 + 2n + 2i', scatter?.chartType === 'scatter' && scatter.series.length === 2 && scatter.series.every((s) => s.xFormula === 'Demo::SeriesY1')
    && scatter.series[0].yFormula === 'Demo::SeriesY2' && scatter.series[1].yFormula === 'Demo::SeriesY3', { scatter });
  const bubble = specOf(33, 58).spec;
  report.check('DECODE', 'bubble 33/58: x and radius formulas per series', bubble?.chartType === 'bubble' && bubble.series.length >= 2 && bubble.series.every((s) => s.xFormula && s.radiusFormula), { series: bubble?.series.map((s) => ({ name: s.nameFormula, x: s.xFormula })) });
  const rel = specOf(45, 32).spec;
  const relTo = schema.tableOccurrences.find((t) => t.name === 'NW SalespersonCustomers')?.id;
  report.check('DECODE', 'related 45/32: occurrence id from the descriptor', rel?.dataSource === 'related' && rel.relatedOccurrenceId === relTo && rel.chartType === 'pie', { relatedOccurrenceId: rel?.relatedOccurrenceId, expected: relTo });
  const cong = specOf(51, 46).spec;
  report.check('DECODE', 'Congress 51/46: summarized found set', cong?.dataSource === 'found-set' && cong.summarized === true && cong.series[0]?.yFormula === 'Congress::Comp_C_Average', { cong });
  report.check('DECODE', 'no decoded formula keeps an undecoded placeholder', charts.every((c) => {
    const s = decodeChartSpec(nodeOf(c.layoutId, c.objectId), schema, c.occ);
    return !s || !/⟨|Missing>/.test(J(s));
  }));
});

// ---- EVAL --------------------------------------------------------------------------------------------------------
await section('EVAL', () => {
  const r12 = run(5, 12);
  report.check('EVAL', 'delimited 5/12 column: A/B/C and 30/15/70', r12.res?.ok && J(r12.res.data.categories) === J(['A', 'B', 'C']) && J(r12.res.data.series[0].values) === J([30, 15, 70])
    && r12.res.data.title === 'Revenue' && r12.res.data.xAxisTitle === 'Products' && r12.res.data.series[0].name === 'Series 1', { res: r12.res });
  const r14 = run(5, 14);
  report.check('EVAL', 'delimited 5/14 line: thousands-comma numbers parse ("5,402" -> 5402)', r14.res?.ok && r14.res.data.series.length === 2 && r14.res.data.series[0].values[0] === 5402 && r14.res.data.categories.length === 4, { res: r14.res });
  for (const [l, o, what] of [[5, 15, 'pie Demo::SeriesX / SeriesY1'], [5, 16, 'scatter SeriesY1 x SeriesY2/3'], [12, 11, 'stacked column three field series']]) {
    const r = run(l, o);
    const xy = r.spec?.chartType === 'scatter';
    const ok = r.res?.ok && r.res.data.series.length > 0 && r.res.data.series.some(numeric) && (xy ? r.res.data.series.every((s) => s.xValues?.length) : r.res.data.categories.length > 0);
    report.check('EVAL', `delimited ${l}/${o} ${what}: categories and numeric values`, !!ok, { res: r.res });
  }
  const pop = run(39, 40);
  const popRows = scanAll(resolver.tableOf(specOf(39, 40).c.occ)).length;
  report.check('EVAL', 'found set 39/40 US Population: one point per record (capped)', pop.res?.ok && pop.res.data.categories.length === Math.min(popRows, MAX_CHART_POINTS)
    && pop.res.data.series[0].values.length === pop.res.data.categories.length && numeric(pop.res.data.series[0]), { rows: popRows, points: pop.res?.ok ? pop.res.data.categories.length : null, first: pop.res?.ok ? [pop.res.data.categories[0], pop.res.data.series[0].values[0]] : pop.res });
  // Congress: grouped by State over a found set sorted by State (FileMaker requires the sort for grouping).
  const cRows = scanAll(resolver.tableOf(specOf(51, 46).c.occ));
  const stateId = resolver.snapshot.catalog().tables.find((t) => t.name === 'Congress').fields.find((f) => f.name === 'State').id;
  const stateOf = (r) => (r.values.get(stateId)?.[0]?.v ?? '');
  const sorted = [...cRows].sort((a, b) => stateOf(a).localeCompare(stateOf(b)));
  const cong = run(51, 46, { records: sorted });
  const states = new Set(cRows.map(stateOf)).size;
  if (cong.res?.ok) report.check('EVAL', 'summarized 51/46 Congress: one point per state with numeric averages', cong.res.data.categories.length === Math.min(states, MAX_CHART_POINTS) && numeric(cong.res.data.series[0]), { states, points: cong.res.data.categories.length, sample: cong.res.data.series[0].values.slice(0, 5) });
  else report.check('EVAL', 'summarized 51/46 Congress: a named 501 summary refusal (e.g. non-terminating average), never invented values', cong.res?.status === 501 && /summary|text|average/i.test(cong.res.reason), { res: cong.res });
  // Related: the first NW Customers record with related salesperson rows.
  const relSpec = specOf(45, 32);
  const custRows = scanAll(resolver.tableOf(relSpec.c.occ));
  const parent = custRows.find((r) => resolver.related(relSpec.c.occ, r, relSpec.spec.relatedOccurrenceId, CANCEL, { visits: 1e7 }).length > 0);
  const rel = parent ? run(45, 32, { currentRecord: parent, records: custRows }) : { res: undefined };
  if (rel.res?.ok) report.check('EVAL', 'related 45/32 pie: salespeople and numeric totals', rel.res.data.categories.length > 0 && numeric(rel.res.data.series[0]), { data: rel.res.data });
  else report.check('EVAL', 'related 45/32 pie: evaluates (or names its 501)', false, { parentFound: !!parent, res: rel.res });
});

// ---- RANDOM ------------------------------------------------------------------------------------------------------
await section('RANDOM', () => {
  const r = run(15, 23);
  report.check('RANDOM', 'Random-based chart 15/23 is refused 501 with no data', r.decoded && r.res?.ok === false && r.res.status === 501 && !('data' in r.res), { res: r.res });
});

// ---- SECURITY ----------------------------------------------------------------------------------------------------
await section('SECURITY', () => {
  const demoTable = schema.tables.find((t) => t.name === 'Demo');
  const y1 = demoTable.fields.find((f) => f.name === 'SeriesY1').id;
  const deny = (tid, fid) => ({ isFieldAllowed: (t, f) => !(t === tid && f === fid), isTableAllowed: () => true });
  const r15 = run(5, 15, { auth: deny(demoTable.id, y1) });
  report.check('SECURITY', 'denied series field (Demo::SeriesY1) -> 403 field-no-access, no values', r15.res?.ok === false && r15.res.status === 403 && r15.res.reason === 'field-no-access' && !('data' in r15.res), { res: r15.res });
  const x = demoTable.fields.find((f) => f.name === 'SeriesX').id;
  const rx = run(12, 11, { auth: deny(demoTable.id, x) });
  report.check('SECURITY', 'denied category field (Demo::SeriesX) -> 403', rx.res?.ok === false && rx.res.status === 403, { res: rx.res });
  const scat = run(5, 16, { auth: deny(demoTable.id, y1) });
  report.check('SECURITY', 'denied scatter x field -> 403', scat.res?.ok === false && scat.res.status === 403, { res: scat.res });
  const rt = run(5, 15, { auth: { isFieldAllowed: () => true, isTableAllowed: (t) => t !== demoTable.id } });
  report.check('SECURITY', 'denied layout table -> 403', rt.res?.ok === false && rt.res.status === 403, { res: rt.res });

  // Related: deny the related table, the series field, and an input of its unstored calculation (Total Sales).
  const relSpec = specOf(45, 32);
  const relTable = resolver.tableOf(relSpec.spec.relatedOccurrenceId);
  const custRows = scanAll(resolver.tableOf(relSpec.c.occ));
  const parent = custRows.find((r) => resolver.related(relSpec.c.occ, r, relSpec.spec.relatedOccurrenceId, CANCEL, { visits: 1e7 }).length > 0) ?? custRows[0];
  const relT = run(45, 32, { currentRecord: parent, records: custRows, auth: { isFieldAllowed: () => true, isTableAllowed: (t) => t !== relTable } });
  report.check('SECURITY', 'related: denied related table -> 403', relT.res?.ok === false && relT.res.status === 403, { res: relT.res });
  const totalId = resolver.snapshot.catalog().tables.find((t) => t.id === relTable).fields.find((f) => f.name === 'Total Sales').id;
  const relF = run(45, 32, { currentRecord: parent, records: custRows, auth: deny(relTable, totalId) });
  report.check('SECURITY', 'related: denied series field (Total Sales) -> 403', relF.res?.ok === false && relF.res.status === 403, { res: relF.res });
  const def = resolver.snapshot.fieldDefinitions().get(relTable)?.get(totalId)?.calculation;
  if (def?.text) {
    const inner = prepare(resolver.snapshot, def.text, def.contextOccurrenceId ?? relSpec.spec.relatedOccurrenceId);
    const dep = inner.status === 'supported' ? inner.dependencies[0] : undefined;
    if (dep) {
      const relN = run(45, 32, { currentRecord: parent, records: custRows, auth: deny(dep.tableId, dep.fieldId) });
      report.check('SECURITY', 'related: denied input of the nested unstored calculation -> 403', relN.res?.ok === false && relN.res.status === 403, { dep: { tableId: dep.tableId, fieldId: dep.fieldId }, res: relN.res });
    } else report.notAssessed('SECURITY', 'nested unstored calculation input denial', `Total Sales definition not supported by the evaluator: ${inner.reason ?? 'no dependencies'}`);
  } else report.notAssessed('SECURITY', 'nested unstored calculation input denial', 'Total Sales has no calculation definition');
  // Record view predicate: hide every related record -> no slices.
  const relR = run(45, 32, { currentRecord: parent, records: custRows, auth: { ...allowAll, isRecordAllowed: (t) => t !== relTable } });
  report.check('SECURITY', 'related: records hidden by the view predicate are not charted', relR.res?.ok === true ? relR.res.data.categories.length === 0 && relR.res.data.series[0].values.length === 0 : relR.res?.status === 501, { res: relR.res });
});

// ---- RENDER ------------------------------------------------------------------------------------------------------
const created = [];
class El {
  constructor(tag, ns) {
    this.tagName = tag;
    this.namespaceURI = ns ?? 'http://www.w3.org/1999/xhtml';
    this.attrs = new Map();
    this.children = [];
    this._text = '';
    this.className = '';
    created.push(this);
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  addEventListener() {}
  append(...cs) { for (const c of cs) { if (typeof c === 'string') throw new Error('raw string child'); this.children.push(c); c.parent = this; } }
  appendChild(c) { this.append(c); return c; }
  remove() {}
  get firstChild() { return this.children[0] ?? null; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set innerHTML(_) { throw new Error('innerHTML used'); }
  set outerHTML(_) { throw new Error('outerHTML used'); }
  insertAdjacentHTML() { throw new Error('insertAdjacentHTML used'); }
  get style() { return {}; }
  all(tag) { const out = []; const w = (e) => { for (const c of e.children) { if (c.tagName === tag) out.push(c); w(c); } }; w(this); return out; }
}
globalThis.document = { createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t, ns) };
const { renderChartSvg, formatCompact, niceTicks } = await import('../src/client/chart-view.ts');

const PAL = ['#4e79a7', '#f28e2b', '#e15759'];
const cats = ['Apple', 'Banana', 'Cherry', 'Date'];
const ser = (k) => Array.from({ length: k }, (_, i) => ({ name: `S${i + 1}`, values: [3 + i, 7, null, 2 * (i + 1)], color: PAL[i] }));
const base = (chartType, extra = {}) => ({ chartType, title: `${chartType} title`, categories: cats, series: ser(2), showLegend: true, showDataLabels: false, ...extra });
const xyS = (bubble) => [0, 1].map((i) => ({ name: `P${i}`, values: [1, 5, 9], xValues: [10, 20, 30], ...(bubble ? { rValues: [1, 4, 9] } : {}), color: PAL[i] }));
const CASES = [
  ['column', base('column'), { rect: 6 }],
  ['stacked-column', base('stacked-column'), { rect: 6 }],
  ['bar', base('bar', { xAxisTitle: 'Fruit', yAxisTitle: 'Count' }), { rect: 6 }],
  ['stacked-bar', base('stacked-bar'), { rect: 6 }],
  ['line', base('line'), { polyline: 4, circle: 6 }],
  ['area', base('area'), { path: 4, polyline: 4 }],
  ['pie', base('pie', { series: [{ name: 'S', values: [5, 3, 2, 0], color: PAL[0] }] }), { path: 3 }],
  ['scatter', base('scatter', { categories: [], series: xyS(false) }), { circle: 6 }],
  ['bubble', base('bubble', { categories: [], series: xyS(true) }), { circle: 6 }],
];
await section('RENDER', () => {
  for (const [name, data, expect] of CASES) {
    created.length = 0;
    const wrap = renderChartSvg(data, 480, 320);
    const svgEl = wrap.children[0];
    const counts = Object.fromEntries(Object.keys(expect).map((t) => [t, wrap.all(t).length]));
    const marks = wrap.all('g').find((g) => g.attrs.get('class') === 'fm-chart-marks');
    const markCounts = Object.fromEntries(Object.keys(expect).map((t) => [t, marks ? marks.all(t).length : 0]));
    const tooltips = marks ? marks.children.filter((c) => c.all('title').length === 1).length : 0;
    const hasLegend = wrap.all('g').some((g) => g.attrs.get('class') === 'fm-chart-legend');
    const titleShown = wrap.all('text').some((t) => t.textContent === `${name} title`);
    const ok = wrap.className === 'fm-chart-wrap' && svgEl?.tagName === 'svg' && svgEl.namespaceURI === 'http://www.w3.org/2000/svg'
      && svgEl.attrs.get('class') === 'fm-chart-svg' && svgEl.attrs.get('role') === 'img' && /title/.test(svgEl.attrs.get('aria-label') ?? '')
      && svgEl.attrs.get('viewBox') === '0 0 480 320'
      && Object.entries(expect).every(([t, n]) => markCounts[t] >= n) && tooltips > 0 && hasLegend && titleShown;
    report.check('RENDER', `${name}: svg, marks, title, legend and tooltips`, ok, { counts, markCounts, tooltips, hasLegend, titleShown });
  }
  // Single-slice pie: a full circle labelled 100%.
  const one = renderChartSvg(base('pie', { series: [{ name: 'S', values: [7, null, 0], color: PAL[0] }] }), 300, 300);
  const marks = one.all('g').find((g) => g.attrs.get('class') === 'fm-chart-marks');
  report.check('RENDER', 'pie with one positive slice renders a full circle at 100%', marks?.all('circle').length === 1 && marks.all('path').length === 0 && marks.all('text').some((t) => t.textContent === '100%'));
  for (const [what, data] of [['no series', base('column', { series: [] })], ['all values empty', base('line', { series: [{ name: 'S', values: [null, null], color: PAL[0] }] })], ['pie of zeros', base('pie', { series: [{ name: 'S', values: [0, 0], color: PAL[0] }] })], ['scatter without x', base('scatter', { categories: [], series: [{ name: 'S', values: [1, 2], color: PAL[0] }] })]]) {
    const w = renderChartSvg(data, 200, 120);
    report.check('RENDER', `empty data (${what}) shows "No chart data"`, w.all('text').some((t) => t.textContent === 'No chart data') && !w.all('rect').some((r) => r.parent?.attrs?.get('class') === 'fm-chart-marks'));
  }
  // Hostile text stays text.
  const evil = '<img src=x onerror=alert(1)>';
  const w = renderChartSvg(base('column', { title: evil, categories: [evil, 'b'], series: [{ name: evil, values: [1, 2], color: PAL[0] }] }), 400, 300);
  report.check('RENDER', 'markup in titles/categories/names is carried as textContent only', w.all('img').length === 0 && w.all('text').some((t) => t.textContent.includes('<img')));
  const src = readFileSync(join(REPO, 'src/client/chart-view.ts'), 'utf8');
  report.check('RENDER', 'renderer source uses no innerHTML / outerHTML / insertAdjacentHTML / DOMParser', !/innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment/.test(src));
  report.check('RENDER', 'compact number formatting', formatCompact(1_234_567) === '1.2M' && formatCompact(45_000) === '45k' && formatCompact(12.5) === '12.5' && formatCompact(2_500_000_000) === '2.5B' && formatCompact(0) === '0',
    { got: [formatCompact(1_234_567), formatCompact(45_000), formatCompact(12.5), formatCompact(2_500_000_000), formatCompact(0)] });
  const t = niceTicks(0, 73);
  report.check('RENDER', 'nice ticks span the data', t[0] <= 0 && t[t.length - 1] >= 73 && t.length >= 3 && t.length <= 12, { ticks: t });
  // Real fixture data renders: Demo 5/12 evaluated above.
  const r = run(5, 12);
  if (r.res?.ok) {
    const fw = renderChartSvg(r.res.data, 400, 260);
    report.check('RENDER', 'evaluated Demo 5/12 renders 3 bars', fw.all('g').find((g) => g.attrs.get('class') === 'fm-chart-marks')?.all('rect').length === 3);
  } else report.notAssessed('RENDER', 'evaluated Demo 5/12 renders', `evaluation failed: ${J(r.res)}`);
});

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const [k, v] of Object.entries(summary.scenarios)) console.log(`${k}: ${v.result} (${v.PASS} pass, ${v.FAIL} fail, ${v['NOT ASSESSED']} not assessed)`);
process.exit(report.failed ? 1 : 0);
