// execute(snapshot, model, set, plan, limits, cancel, source?) -> Page. The caller authorizes before projection,
// count, sorting and expansion (every admitted S1 profile can view every table and field). Collections, keyed
// entities, navigation paths and $expand all run through the same filter -> order -> slice -> expand pipeline and
// the same page and expansion budgets.
import type { Snapshot } from '../native/snapshot.ts';
import type { Cancellation, NativeRecord, NativeValue } from '../native/types.ts';
import type { EntitySet, Model, NavProp } from '../odata/metadata.ts';
import { bad, QueryError, type Expansion, type QueryPlan } from './ast.ts';
import { decodeError, test, type EvalEnv } from './evaluate.ts';
import { recordComparator } from './order.ts';

export interface Row {
  record: NativeRecord;
  /** Expanded navigation property name -> related rows (at most one page). */
  expanded: Map<string, Row[]>;
  /** Expanded navigation property name -> offset of the next page, when the expansion has more rows. */
  expandedNext?: Map<string, number>;
}

export interface Page {
  rows: Row[];
  count?: number;
  generation: string;
  /** Offset for the next page, when more rows remain. */
  nextOffset?: number;
}

export interface ExecLimits {
  pageSize: number;
  /** Matching rows a sorted query may hold in memory. */
  maxSortRows: number;
  /** Related rows one response may carry. */
  maxExpandRows: number;
}

/**
 * Relationship match keys for one value: text matches case-insensitively, each return-separated line on its own
 * (NOT ASSESSED against FileMaker). Undecodable stored text is a decode error, not "no match".
 */
function keys(v: NativeValue | undefined, field: string, recordId: number): string[] {
  if (!v) return [];
  switch (v.t) {
    case 'null':
      return [];
    case 'unparsed':
      throw decodeError(field, v.type, recordId);
    case 'text':
      return v.v.split(/\r\n|\r|\n/).filter((x) => x !== '').map((x) => 't:' + x.toLocaleLowerCase('en'));
    case 'number':
      return ['n:' + v.v];
    default:
      return [v.t[0] + ':' + v.v];
  }
}

const fieldName = (set: EntitySet, id: number) => set.props.find((p) => p.fieldId === id)?.name ?? `field ${id}`;

export type RecordViewFilter = (tableId: number, record: NativeRecord) => boolean;

export function relatedIndex(snapshot: Snapshot, target: EntitySet, nav: NavProp, cancel: Cancellation, canView?: RecordViewFilter): Map<string, NativeRecord[]> {
  const idx = new Map<string, NativeRecord[]>();
  const [, firstTarget] = nav.pairs[0];
  for (const r of snapshot.scan(target.tableId, cancel)) {
    if (canView && !canView(target.tableId, r)) continue;
    for (const k of new Set(keys(r.values.get(firstTarget)?.[0], fieldName(target, firstTarget), r.id))) {
      let list = idx.get(k);
      if (!list) idx.set(k, (list = []));
      list.push(r);
    }
  }
  return idx;
}

/** Records related to `source` through `nav`: every predicate pair must share a key. Ascending ROWID. */
export function related(source: NativeRecord, sourceSet: EntitySet, target: EntitySet, nav: NavProp, idx: Map<string, NativeRecord[]>): NativeRecord[] {
  const [firstSource] = nav.pairs[0];
  const seen = new Map<number, NativeRecord>();
  for (const k of keys(source.values.get(firstSource)?.[0], fieldName(sourceSet, firstSource), source.id)) for (const r of idx.get(k) ?? []) seen.set(r.id, r);
  const rest = nav.pairs.slice(1);
  return [...seen.values()]
    .filter((r) => rest.every(([s, t]) => {
      const sk = new Set(keys(source.values.get(s)?.[0], fieldName(sourceSet, s), source.id));
      return keys(r.values.get(t)?.[0], fieldName(target, t), r.id).some((k) => sk.has(k));
    }))
    .sort((a, b) => a.id - b.id);
}

/** Lambda environment: related records through a navigation property, one index per (nav) per request. */
export function evalEnv(snapshot: Snapshot, model: Model, set: EntitySet, cancel: Cancellation, canView?: RecordViewFilter): EvalEnv {
  const cache = new Map<NavProp, { target: EntitySet; idx: Map<string, NativeRecord[]> }>();
  return {
    related(nav, r) {
      let c = cache.get(nav);
      if (!c) {
        const target = model.sets.find((s) => s.name === nav.target)!;
        c = { target, idx: relatedIndex(snapshot, target, nav, cancel, canView) };
        cache.set(nav, c);
      }
      const source = model.sets.find((s) => s.nav.includes(nav)) ?? set;
      return related(r, source, c.target, nav, c.idx);
    },
  };
}

/** Filter, order and slice a record stream. */
function select(records: Iterable<NativeRecord>, plan: Pick<QueryPlan, 'filter' | 'orderby'>, limits: ExecLimits, skip: number, take: number | undefined, wantCount: boolean, env?: EvalEnv) {
  const out: NativeRecord[] = [];
  let count = 0;
  let more = false;
  if (plan.orderby.length > 0) {
    const needsModId = plan.orderby.some((t) => t.rowmodid);
    for (const r of records) {
      if (plan.filter && !test(plan.filter, r, env)) continue;
      // A present but unrecognised key 252 has no ROWMODID: refuse the sort (501) rather than order it as 0, checked
      // for every matching record before sorting (absent key 252 is a real 0).
      if (needsModId && r.modId === undefined) throw decodeError('ROWMODID', 'number', r.id);
      if (out.length >= limits.maxSortRows) throw new QueryError(400, '8310', `$orderby over more than ${limits.maxSortRows} matching records is not supported; add a $filter`);
      out.push(r);
    }
    out.sort(recordComparator(plan.orderby));
    count = out.length;
    const end = take === undefined ? out.length : skip + take;
    more = end < out.length;
    return { rows: out.slice(skip, end), count, more };
  }
  for (const r of records) {
    if (plan.filter && !test(plan.filter, r, env)) continue;
    count++;
    if (count <= skip) continue;
    if (take !== undefined && out.length >= take) {
      more = true;
      if (!wantCount) break;
      continue;
    }
    out.push(r);
  }
  return { rows: out, count, more };
}

/**
 * Apply $expand to rows, recursively for nested $expand. As in FileMaker Server 21, every related record of an
 * expansion is returned inline (no per-expansion paging); one related-row budget (maxExpandRows) bounds the whole
 * response and is refused explicitly (400) when exceeded, never truncated.
 */
export function expandRows(snapshot: Snapshot, model: Model, set: EntitySet, rows: Row[], expand: Expansion[], limits: ExecLimits, budget: { left: number }, cancel: Cancellation, canView?: RecordViewFilter): void {
  for (const e of expand) {
    const target = model.sets.find((s) => s.name === e.nav.target);
    if (!target) throw bad(`$expand: ${e.nav.name} has no target`);
    const idx = relatedIndex(snapshot, target, e.nav, cancel, canView);
    const env = evalEnv(snapshot, model, target, cancel, canView);
    for (const row of rows) {
      cancel.check();
      const rel = related(row.record, set, target, e.nav, idx);
      const picked = select(rel, e.plan, limits, 0, undefined, false, env).rows;
      budget.left -= picked.length;
      if (budget.left < 0) throw new QueryError(400, '-1002', `$expand: more than ${limits.maxExpandRows} related records in one response; narrow the query`);
      const children: Row[] = picked.map((record) => ({ record, expanded: new Map() }));
      if (e.plan.expand.length) expandRows(snapshot, model, target, children, e.plan.expand, limits, budget, cancel, canView);
      row.expanded.set(e.nav.name, children);
    }
  }
}

function* filteredRecords(records: Iterable<NativeRecord>, tableId: number, canView?: RecordViewFilter): Iterable<NativeRecord> {
  if (!canView) {
    yield* records;
    return;
  }
  for (const r of records) {
    if (canView(tableId, r)) yield r;
  }
}

/** A collection page: the set's records, or a given source (navigation path). */
export function execute(snapshot: Snapshot, model: Model, set: EntitySet, plan: QueryPlan, limits: ExecLimits, cancel: Cancellation, source?: Iterable<NativeRecord>, canView?: RecordViewFilter): Page {
  const generation = snapshot.generation.token;
  if (plan.continuation && plan.continuation.generation !== generation) {
    throw new QueryError(410, '8310', 'this continuation belongs to an earlier generation of the file; start the query again');
  }
  const sent = plan.continuation?.offset ?? 0;
  const base = plan.skip + sent;
  const topLeft = plan.top === undefined ? undefined : Math.max(0, plan.top - sent);
  const take = Math.min(limits.pageSize, topLeft ?? Infinity);
  const records = filteredRecords(source ?? snapshot.scan(set.tableId, cancel), set.tableId, canView);
  const result = select(records, plan, limits, base, take, plan.count, evalEnv(snapshot, model, set, cancel, canView));
  const moreUnderTop = topLeft === undefined ? result.more : result.more && take < topLeft;
  const rows: Row[] = result.rows.map((record) => ({ record, expanded: new Map() }));
  expandRows(snapshot, model, set, rows, plan.expand, limits, { left: limits.maxExpandRows }, cancel, canView);
  return { rows, count: plan.count ? result.count : undefined, generation, nextOffset: moreUnderTop ? sent + rows.length : undefined };
}

/** One keyed entity with its expansions, under the same budgets as a collection. */
export function executeEntity(snapshot: Snapshot, model: Model, set: EntitySet, record: NativeRecord, plan: QueryPlan, limits: ExecLimits, cancel: Cancellation, canView?: RecordViewFilter): Row {
  const row: Row = { record, expanded: new Map() };
  expandRows(snapshot, model, set, [row], plan.expand, limits, { left: limits.maxExpandRows }, cancel, canView);
  return row;
}

/** Count only (for /$count): filter applied, no paging. */
export function countOnly(snapshot: Snapshot, model: Model, set: EntitySet, plan: QueryPlan, cancel: Cancellation, source?: Iterable<NativeRecord>, canView?: RecordViewFilter): number {
  const env = evalEnv(snapshot, model, set, cancel, canView);
  let n = 0;
  for (const r of filteredRecords(source ?? snapshot.scan(set.tableId, cancel), set.tableId, canView)) if (!plan.filter || test(plan.filter, r, env)) n++;
  return n;
}
