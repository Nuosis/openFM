// Wave U3C: native FileMaker chart objects. Decodes a layout chart object node ([4, 5, layoutId, 5, objectId]) into
// a server-side ChartSpec (formulas, never sent to the browser) and evaluates it into client-safe EvaluatedChartData.
//
// On-disk encoding (read off fixtures/originals/Charts-fmapp.fmp12, 50 chart objects on 22 layouts; FileMaker's XML
// export writes every <Chart> element empty, so this has native-reader evidence only, docs/client-c1b-compatibility.md):
// - Chart Setup descriptor: object child 139 -> child 138, a long value (kv 0 header, kv 1.. parts; 1110 + 25k bytes,
//   k = value-axis bound records). Big-endian: u32 @8 chart type (0 column, 1 bar, 2 line, 3 area, 4 pie,
//   6 stacked column, 7 stacked bar, 8 bubble, 9 scatter), u32 @117 data source (1 current record = delimited,
//   2 found set, 3 related records followed by a tagged occurrence id), u32 @113 = 3 summarized found-set groups,
//   series count = u32 164 bytes after the second font record (u32 13 marker, first found at or after byte 128).
// - Formula slots: object children 128.., each holding its calculation tokens one level deeper (child k -> child 5,
//   kv 5): 128 title, 129 x-axis title, 130 y-axis title, 131 categories (x data), then 133 + 2i data (y) and
//   134 + 2i name of series i of n; scatter/bubble x values at 133 + 2n + 2i; bubble sizes at 133 + 4n + 2i.
// - Not decoded (no independent evidence): series colours, legend visibility/placement, data labels, number formats.
//   showLegend is therefore modelled (more than one series, or a pie), showDataLabels is false and the palette is the
//   default below.
//
// Evaluation semantics (modelled, FileMaker parity NOT ASSESSED):
// - Every table and field dependency of every chart formula, recursively through unstored calculations (prepared in
//   def.calculation.contextOccurrenceId ?? dep.occurrenceId), and every table on a relationship path the chart reads,
//   is authorized before anything is evaluated; any denial is 403 'field-no-access' and no value is computed.
// - Formulas are prepared in script mode (as tooltips/placeholders are, src/read/object-formulas.ts). A formula outside
//   the evaluator's subset (Random, ExecuteSQL, ...) is 501. Budget exhaustion (ReadError 429) and cancellation
//   propagate to the caller, never a partial chart.
// - delimited: x and every series formula evaluated once on currentRecord ?? records[0] and split on CR/LF.
// - found-set: x and series formulas evaluated per record (first MAX_CHART_POINTS records). Summarized (grouped)
//   charts group consecutive records with the same category text (FileMaker expects the found set sorted by it) and
//   accept only series that are a bare summary field of the layout table, summarized over each group's records.
// - related: records related to currentRecord through the chart's occurrence (filtered by isRecordAllowed), with
//   x and series data formulas prepared in that occurrence's context and evaluated per related record.
// - Titles, axis titles and series names are evaluated once in the layout context on currentRecord ?? records[0].
import { calcTokens, decodeCalc, schemaFieldNamer, type Node, type Schema } from '../../vendor/fmp12-reader/src/index.ts';
import { readChart } from '../../vendor/fmp12-reader/src/layouts.ts';
import type { CalcContext, CalcValue } from '../calc/context.ts';
import { prepare, type FieldRef, type Prepared } from '../calc/capabilities.ts';
import { CalcRefusal, evaluate } from '../calc/evaluate.ts';
import { summarize } from '../calc/summary.ts';
import { ReadError } from '../read/errors.ts';
import type { Budget, Resolver } from '../read/relationships.ts';
import type { Cancellation, NativeRecord } from './types.ts';

export type ChartType = 'column' | 'stacked-column' | 'bar' | 'stacked-bar' | 'line' | 'area' | 'pie' | 'scatter' | 'bubble';
export type ChartDataSource = 'found-set' | 'delimited' | 'related';

export interface ChartSeriesSpec {
  readonly nameFormula?: string;
  readonly yFormula: string;
  readonly xFormula?: string; // for scatter/bubble
  readonly radiusFormula?: string; // for bubble
  readonly color?: string; // #rrggbb
}

export interface ChartSpec {
  readonly chartType: ChartType;
  readonly dataSource: ChartDataSource;
  readonly titleFormula?: string;
  readonly xAxisTitleFormula?: string;
  readonly yAxisTitleFormula?: string;
  readonly xFormula?: string;
  readonly series: readonly ChartSeriesSpec[];
  readonly showLegend: boolean;
  readonly showDataLabels: boolean;
  readonly palette?: readonly string[];
  /** related: the chart's related table occurrence (descriptor u32 @117 = 3, then the tagged id). */
  readonly relatedOccurrenceId?: number;
  /** found-set: one data point per run of records with the same category (descriptor u32 @113 = 3). */
  readonly summarized?: boolean;
}

export interface EvaluatedChartSeries {
  readonly name: string;
  readonly values: readonly (number | null)[];
  readonly xValues?: readonly (number | null)[];
  readonly rValues?: readonly (number | null)[];
  readonly color: string;
}

export interface EvaluatedChartData {
  readonly chartType: ChartType;
  readonly title: string;
  readonly xAxisTitle?: string;
  readonly yAxisTitle?: string;
  readonly categories: readonly string[];
  readonly series: readonly EvaluatedChartSeries[];
  readonly showLegend: boolean;
  readonly showDataLabels: boolean;
}

/** Most data points (records, related records, delimited values or groups) evaluated per chart. */
export const MAX_CHART_POINTS = 500;
/** Longest title / category / series name returned, in code points. */
export const MAX_CHART_TEXT = 256;
/** Default series palette (8 distinct colours) used when the chart specifies none. */
export const DEFAULT_CHART_PALETTE: readonly string[] = ['#4e79a7', '#f28e2b', '#e15759', '#76b7b2', '#59a14f', '#edc948', '#b07aa1', '#9c755f'];

class Undecodable extends Error {}

/** Decodes a layout chart object node; undefined when any part of it cannot be decoded. */
export function decodeChartSpec(objNode: Node | undefined, schema: Schema, layoutOccurrenceId?: number): ChartSpec | undefined {
  if (!objNode) return undefined;
  const namer = schemaFieldNamer(schema);
  const cfs = new Map(schema.customFunctions.map((c) => [c.id, c.name]));
  const formula = (n: Node | undefined): string | undefined => {
    const tokens = calcTokens(n);
    if (!tokens?.length) return undefined;
    const r = decodeCalc(tokens, namer, (id) => cfs.get(id) ?? '<Function Missing>');
    // An unknown token (e.g. Charts 33/61's series 5 name, ⟨fn:c7⟩) is a slot we cannot read: refuse the chart.
    if (r.unknown.length || /⟨[^⟩]*⟩|<(Field|Table|Function) Missing>/.test(r.text)) throw new Undecodable();
    return r.text;
  };
  let chart: ReturnType<typeof readChart>;
  try {
    chart = readChart({ schema, formula }, objNode);
  } catch {
    return undefined;
  }
  if (!chart || !chart.series.length) return undefined;
  const dataSource: ChartDataSource = chart.source === 'record' ? 'delimited' : chart.source;
  let relatedOccurrenceId: number | undefined;
  if (dataSource === 'related') {
    const matches = schema.tableOccurrences.filter((t) => t.name === chart!.occurrence);
    if (matches.length !== 1 || matches[0].dataSourceId) return undefined;
    relatedOccurrenceId = matches[0].id;
    if (layoutOccurrenceId !== undefined && relatedOccurrenceId === layoutOccurrenceId) return undefined;
  }
  const xy = chart.type === 'scatter' || chart.type === 'bubble';
  const series: ChartSeriesSpec[] = [];
  for (const s of chart.series) {
    if (xy && !s.x) return undefined;
    if (chart.type === 'bubble' && !s.sizes) return undefined;
    series.push({
      yFormula: s.data,
      ...(s.name ? { nameFormula: s.name } : {}),
      ...(xy && s.x ? { xFormula: s.x } : {}),
      ...(chart.type === 'bubble' && s.sizes ? { radiusFormula: s.sizes } : {}),
    });
  }
  return {
    chartType: chart.type,
    dataSource,
    ...(chart.title ? { titleFormula: chart.title } : {}),
    ...(chart.xTitle ? { xAxisTitleFormula: chart.xTitle } : {}),
    ...(chart.yTitle ? { yAxisTitleFormula: chart.yTitle } : {}),
    ...(chart.categories ? { xFormula: chart.categories } : {}),
    series,
    showLegend: series.length > 1 || chart.type === 'pie',
    showDataLabels: false,
    ...(relatedOccurrenceId !== undefined ? { relatedOccurrenceId } : {}),
    ...(chart.grouped ? { summarized: true } : {}),
  };
}

// ---- evaluation ------------------------------------------------------------------------------------------------

export interface EvaluateChartOptions {
  spec: ChartSpec;
  resolver: Resolver;
  occurrenceId: number;
  records: readonly NativeRecord[];
  currentRecord?: NativeRecord;
  host: CalcContext['host'];
  evaluationTime: string;
  cancel: Cancellation;
  budget: Budget;
  steps: { left: number };
  isTableAllowed: (tableId: number) => boolean;
  isFieldAllowed: (tableId: number, fieldId: number) => boolean;
  isRecordAllowed?: (tableId: number, rec: NativeRecord) => boolean;
}

export type EvaluateChartResult = { ok: true; data: EvaluatedChartData } | { ok: false; status: 403 | 501; reason: string };

class Denied extends Error {}
class Unsupported extends Error {}

/** A formula of the chart, prepared in its evaluation context. */
interface Slot {
  prep: Prepared;
  occ: number;
}

/** A bare summary field of the layout table used as a summarized series. */
interface SummarySlot {
  tableId: number;
  fieldId: number;
  def: { type: string; fieldId: number; running: boolean; restartFieldId?: number };
}

const clip = (s: string): string => {
  const cps = Array.from(s);
  return cps.length > MAX_CHART_TEXT ? cps.slice(0, MAX_CHART_TEXT - 1).join('') + '…' : s;
};

function textOf(v: CalcValue): string {
  switch (v.t) {
    case 'null': return '';
    case 'unparsed': throw new CalcRefusal('undecodable-stored-text');
    default: return v.v;
  }
}

/** A chart number from text: plain decimals, optionally with thousands commas ("5,402"); anything else is null. */
export function chartNumber(s: string): number | null {
  const t = s.trim();
  if (t === '') return null;
  const m = /^([+-]?)(\d{1,3}(?:,\d{3})+|\d*)(\.\d+)?(?:[eE][+-]?\d+)?$/.exec(t);
  if (!m || (m[2] === '' && !m[3])) return null;
  const n = Number(t.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function numberOf(v: CalcValue): number | null {
  if (v.t === 'number') {
    const n = Number(v.v);
    return Number.isFinite(n) ? n : null;
  }
  if (v.t === 'text') return chartNumber(v.v);
  if (v.t === 'unparsed') throw new CalcRefusal('undecodable-stored-text');
  return null;
}

const splitValues = (s: string): string[] => (s === '' ? [] : s.split(/\r\n|\r|\n/));

/** Tables on the relationship path from `fromOcc` to `toOcc`, plus both ends' tables. */
function pathTables(resolver: Resolver, fromOcc: number, toOcc: number): Set<number> {
  const tables = new Set<number>([resolver.tableOf(fromOcc), resolver.tableOf(toOcc)]);
  if (fromOcc === toOcc) return tables;
  for (const id of resolver.path(fromOcc, toOcc)) {
    const rel = resolver.relationships.get(id);
    if (!rel) throw new Unsupported(`relationship ${id} is unknown`);
    tables.add(resolver.tableOf(rel.left));
    tables.add(resolver.tableOf(rel.right));
  }
  return tables;
}

/** Throws Denied (any dependency not readable) or Unsupported (a nested calculation that cannot be inspected). */
function authorizeDeps(o: EvaluateChartOptions, deps: readonly FieldRef[], contextOcc: number, seen: Set<string>): void {
  const snapshot = o.resolver.snapshot;
  for (const dep of deps) {
    const tables = !dep.global && dep.occurrenceId !== contextOcc ? pathTables(o.resolver, contextOcc, dep.occurrenceId) : new Set([dep.tableId]);
    tables.add(dep.tableId);
    for (const t of tables) if (!o.isTableAllowed(t)) throw new Denied();
    if (!o.isFieldAllowed(dep.tableId, dep.fieldId)) throw new Denied();
    const f = o.resolver.field(dep.tableId, dep.fieldId);
    if (f?.kind === 'calculation' && !f.stored && !f.global) {
      const def = snapshot.fieldDefinitions().get(dep.tableId)?.get(dep.fieldId);
      if (!def?.calculation?.text) throw new Unsupported('calculation-definition-missing');
      const subOcc = def.calculation.contextOccurrenceId ?? dep.occurrenceId;
      const k = `${subOcc}:${dep.tableId}:${dep.fieldId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      // Nested calculations are evaluated with the ordinary allowlist (evaluateField), so they are prepared that way.
      const sub = prepare(snapshot, def.calculation.text, subOcc);
      if (sub.status !== 'supported') throw new Unsupported(sub.reason);
      authorizeDeps(o, sub.dependencies, subOcc, seen);
    }
  }
}

/** The bare summary field a formula names in the layout context (`TO::Field` or `Field`), if it is one. */
function bareSummary(o: EvaluateChartOptions, text: string, tableId: number): SummarySlot | undefined {
  const t = text.trim();
  const cat = o.resolver.snapshot.catalog();
  const occ = cat.occurrences.find((x) => x.id === o.occurrenceId);
  const table = cat.tables.find((x) => x.id === tableId);
  if (!occ || !table) return undefined;
  for (const f of table.fields) {
    if (f.kind !== 'summary') continue;
    if (t === `${occ.name}::${f.name}` || t === f.name) {
      const def = o.resolver.snapshot.fieldDefinitions().get(tableId)?.get(f.id)?.summary;
      if (!def) throw new Unsupported('summary-definition-missing');
      return { tableId, fieldId: f.id, def };
    }
  }
  return undefined;
}

/** The resolver with related records filtered by the record view predicate. */
function filteredResolver(base: Resolver, canView: ((tableId: number, rec: NativeRecord) => boolean) | undefined): Resolver {
  if (!canView) return base;
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'related') {
        return (fromOcc: number, rec: NativeRecord, toOcc: number, cancel: Cancellation, budget: Budget, path?: number[], calc?: unknown) => {
          const toTable = target.tableOf(toOcc);
          return (target.related as (...a: unknown[]) => NativeRecord[])(fromOcc, rec, toOcc, cancel, budget, path, calc).filter((r) => canView(toTable, r));
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/** Evaluates a chart spec into client-safe data (see header). */
export function evaluateChartData(o: EvaluateChartOptions): EvaluateChartResult {
  const { spec, resolver } = o;
  const unsupported = (reason: string): EvaluateChartResult => ({ ok: false, status: 501, reason });
  const denied: EvaluateChartResult = { ok: false, status: 403, reason: 'field-no-access' };
  let layoutTable: number;
  let dataOcc = o.occurrenceId;
  try {
    layoutTable = resolver.tableOf(o.occurrenceId);
    if (spec.dataSource === 'related') {
      if (spec.relatedOccurrenceId === undefined) return unsupported('chart-related-occurrence-missing');
      dataOcc = spec.relatedOccurrenceId;
      resolver.tableOf(dataOcc);
    }
  } catch (e) {
    if (e instanceof ReadError) return unsupported(e.message);
    throw e;
  }
  const xy = spec.chartType === 'scatter' || spec.chartType === 'bubble';

  // 1. Prepare every formula; nothing is evaluated until every dependency is authorized.
  const pending: string[] = [];
  const prep = (text: string | undefined, occ: number): Slot | undefined => {
    if (text === undefined || text.trim() === '') return undefined;
    const p = prepare(resolver.snapshot, text, occ, { scriptMode: true });
    if (p.status !== 'supported') {
      pending.push(p.reason);
      return undefined;
    }
    return { prep: p, occ };
  };
  const title = prep(spec.titleFormula, o.occurrenceId);
  const xTitle = prep(spec.xAxisTitleFormula, o.occurrenceId);
  const yTitle = prep(spec.yAxisTitleFormula, o.occurrenceId);
  const names = spec.series.map((s) => prep(s.nameFormula, o.occurrenceId));
  const xCat = xy ? undefined : prep(spec.xFormula, dataOcc);
  const summaries: (SummarySlot | undefined)[] = [];
  const ys: (Slot | undefined)[] = [];
  const xs: (Slot | undefined)[] = [];
  const rs: (Slot | undefined)[] = [];
  try {
    for (const s of spec.series) {
      const sum = spec.dataSource === 'found-set' && spec.summarized ? bareSummary(o, s.yFormula, layoutTable) : undefined;
      summaries.push(sum);
      if (spec.dataSource === 'found-set' && spec.summarized && !sum) return unsupported('chart-summarized-series-not-a-summary-field');
      ys.push(sum ? undefined : prep(s.yFormula, dataOcc));
      xs.push(xy ? prep(s.xFormula, dataOcc) : undefined);
      rs.push(spec.chartType === 'bubble' ? prep(s.radiusFormula, dataOcc) : undefined);
    }
  } catch (e) {
    if (e instanceof Unsupported) return unsupported(e.message);
    throw e;
  }

  // 2. Authorize: relationship path of a related chart, every prepared formula, every summary field.
  let nestedUnsupported: string | undefined;
  try {
    if (dataOcc !== o.occurrenceId) for (const t of pathTables(resolver, o.occurrenceId, dataOcc)) if (!o.isTableAllowed(t)) throw new Denied();
    if (!o.isTableAllowed(layoutTable)) throw new Denied();
    const seen = new Set<string>();
    for (const slot of [title, xTitle, yTitle, xCat, ...names, ...ys, ...xs, ...rs]) {
      if (!slot) continue;
      try {
        authorizeDeps(o, slot.prep.dependencies, slot.occ, seen);
      } catch (e) {
        // Keep looking for a denial in the other formulas before reporting the unsupported one.
        if (e instanceof Unsupported) nestedUnsupported ??= e.message;
        else throw e;
      }
    }
    for (const s of summaries) {
      if (!s) continue;
      if (!o.isFieldAllowed(s.tableId, s.fieldId) || !o.isFieldAllowed(s.tableId, s.def.fieldId)) throw new Denied();
    }
  } catch (e) {
    if (e instanceof Denied) return denied;
    if (e instanceof Unsupported) return unsupported(e.message);
    if (e instanceof ReadError && e.status === 403) return denied;
    if (e instanceof ReadError && e.status === 501) return unsupported(e.message);
    throw e;
  }
  if (pending.length) return unsupported(`chart formula: ${pending[0]}`);
  if (nestedUnsupported) return unsupported(`chart formula: ${nestedUnsupported}`);

  // 3. Evaluate.
  const view = filteredResolver(resolver, o.isRecordAllowed);
  const ctxFor = (occ: number, record: NativeRecord | undefined): CalcContext => ({
    resolver: view, occurrenceId: occ, tableId: view.tableOf(occ), record, host: o.host, evaluationTime: o.evaluationTime,
    cancel: o.cancel, budget: o.budget, steps: o.steps, active: new Set(), depth: 0,
  });
  const run = (slot: Slot, record: NativeRecord | undefined): CalcValue => evaluate(ctxFor(slot.occ, record), slot.prep);
  const canSee = (tableId: number, r: NativeRecord) => !o.isRecordAllowed || o.isRecordAllowed(tableId, r);
  try {
    const first = o.currentRecord ?? o.records.find((r) => canSee(layoutTable, r));
    const once = (slot: Slot | undefined): string | undefined => (slot ? clip(textOf(run(slot, first))) : undefined);
    const titleText = once(title) ?? '';
    const xTitleText = once(xTitle);
    const yTitleText = once(yTitle);
    const seriesNames = spec.series.map((_, i) => {
      const n = once(names[i]);
      return n !== undefined && n !== '' ? n : `Series ${i + 1}`;
    });
    let categories: string[] = [];
    const values: (number | null)[][] = spec.series.map(() => []);
    const xValues: (number | null)[][] = spec.series.map(() => []);
    const rValues: (number | null)[][] = spec.series.map(() => []);

    if (spec.dataSource === 'delimited') {
      // Without a record only formulas that read no record field evaluate (the evaluator refuses field reads).
      const list = (slot: Slot | undefined) => (slot ? splitValues(textOf(run(slot, first))).slice(0, MAX_CHART_POINTS) : []);
      categories = list(xCat).map(clip);
      spec.series.forEach((_, i) => {
        values[i] = list(ys[i]).map(chartNumber);
        if (xy) xValues[i] = list(xs[i]).map(chartNumber);
        if (spec.chartType === 'bubble') rValues[i] = list(rs[i]).map(chartNumber);
      });
    } else {
      let rows: NativeRecord[];
      if (spec.dataSource === 'related') {
        if (!o.currentRecord) return unsupported('chart-no-current-record');
        rows = view.related(o.occurrenceId, o.currentRecord, dataOcc, o.cancel, o.budget).slice(0, MAX_CHART_POINTS);
      } else {
        rows = o.records.filter((r) => canSee(layoutTable, r));
      }
      if (spec.dataSource === 'found-set' && spec.summarized) {
        // Runs of consecutive records with the same category; each run is one point (all records are grouped so
        // every summary covers its complete group; at most MAX_CHART_POINTS groups are returned).
        const groups: { key: string; rows: NativeRecord[] }[] = [];
        for (const r of rows) {
          o.cancel.check();
          const key = xCat ? textOf(run(xCat, r)) : '';
          const last = groups[groups.length - 1];
          if (last && last.key === key) last.rows.push(r);
          else groups.push({ key, rows: [r] });
        }
        const shown = groups.slice(0, MAX_CHART_POINTS);
        categories = shown.map((g) => clip(g.key));
        spec.series.forEach((_, i) => {
          const s = summaries[i]!;
          values[i] = shown.map((g) => numberOf(summarize(view, s.tableId, s.def, g.rows)));
        });
      } else {
        rows = rows.slice(0, MAX_CHART_POINTS);
        for (const r of rows) {
          o.cancel.check();
          if (xCat) categories.push(clip(textOf(run(xCat, r))));
          spec.series.forEach((_, i) => {
            values[i].push(ys[i] ? numberOf(run(ys[i]!, r)) : null);
            if (xy) xValues[i].push(xs[i] ? numberOf(run(xs[i]!, r)) : null);
            if (spec.chartType === 'bubble') rValues[i].push(rs[i] ? numberOf(run(rs[i]!, r)) : null);
          });
        }
      }
    }
    // Categories cover the longest series; a missing label is its 1-based position.
    const n = Math.max(categories.length, ...values.map((v) => v.length));
    if (!xy) for (let k = categories.length; k < n; k++) categories.push(String(k + 1));
    const palette = spec.palette?.length ? spec.palette : DEFAULT_CHART_PALETTE;
    const series: EvaluatedChartSeries[] = spec.series.map((s, i) => ({
      name: seriesNames[i],
      values: values[i],
      ...(xy ? { xValues: xValues[i] } : {}),
      ...(spec.chartType === 'bubble' ? { rValues: rValues[i] } : {}),
      color: s.color ?? palette[i % palette.length],
    }));
    return {
      ok: true,
      data: {
        chartType: spec.chartType,
        title: titleText,
        ...(xTitleText ? { xAxisTitle: xTitleText } : {}),
        ...(yTitleText ? { yAxisTitle: yTitleText } : {}),
        categories: xy ? [] : categories,
        series,
        showLegend: spec.showLegend,
        showDataLabels: spec.showDataLabels,
      },
    };
  } catch (e) {
    if (e instanceof CalcRefusal) return unsupported(`chart formula: ${e.message}`);
    if (e instanceof ReadError && e.status === 501) return unsupported(`chart formula: ${e.message}`);
    if (e instanceof ReadError && e.status === 403) return denied;
    throw e;
  }
}
