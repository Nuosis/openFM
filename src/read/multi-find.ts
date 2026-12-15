// Multi-request find with Omit requests, Constrain / Extend Found Set, Omit Record and Show Omitted Only.
//
// Request model: {requests: [{criteria: [criterion], omit?}], mode?}. Criteria inside one request are ANDed; requests
// are walked in order: an include request adds every record (of all records) matching all of its criteria to the
// result; an omit request removes the records in the result that match all of its criteria. A leading omit request
// starts from all records. Constrain intersects that match set with the current found set (current order kept);
// Extend unions it with the current found set (all-records order kept). Criterion shape and limits reuse parseFind.
// FileMaker parity of the request walk is NOT ASSESSED against a live server.
import type { Cancellation, NativeRecord } from '../native/types.ts';
import { invalid } from './errors.ts';
import { criteria as flatCriteria, parseFind, VIEW_LIMITS, type Criterion } from './views.ts';

export type FindMode = 'replace' | 'constrain' | 'extend';
export interface FindRequestSpec {
  readonly criteria: readonly Criterion[];
  readonly omit?: boolean;
}
export interface MultiFindSpec {
  readonly requests: readonly FindRequestSpec[];
  readonly mode?: FindMode;
}

export const MAX_FIND_REQUESTS = 16;
const MODES = new Set<string>(['replace', 'constrain', 'extend']);

/** Validate a multi-request find (types and limits only; field checks happen against the catalog). */
export function parseMultiFind(raw: unknown): MultiFindSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('multi-request find must be an object');
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'requests' && k !== 'mode')) throw invalid('unknown key in multi-request find');
  if (o.mode !== undefined && (typeof o.mode !== 'string' || !MODES.has(o.mode))) throw invalid('mode must be replace, constrain or extend');
  if (!Array.isArray(o.requests) || !o.requests.length) throw invalid('find requests need a non-empty array');
  if (o.requests.length > MAX_FIND_REQUESTS) throw invalid(`at most ${MAX_FIND_REQUESTS} find requests`);
  let total = 0;
  const requests: FindRequestSpec[] = o.requests.map((r) => {
    if (typeof r !== 'object' || r === null || Array.isArray(r)) throw invalid('each find request must be an object');
    const q = r as Record<string, unknown>;
    if (Object.keys(q).some((k) => k !== 'criteria' && k !== 'omit')) throw invalid('unknown key in find request');
    if (q.omit !== undefined && typeof q.omit !== 'boolean') throw invalid('omit must be a boolean');
    if (!Array.isArray(q.criteria) || !q.criteria.length) throw invalid('each find request needs a non-empty criteria array');
    total += q.criteria.length;
    if (total > VIEW_LIMITS.maxCriteria) throw invalid('too many find criteria');
    // Every entry must be a plain criterion (no nested groups): parseFind checks shape, operator and value.
    for (const c of q.criteria) {
      if (typeof c === 'object' && c !== null && ('and' in c || 'or' in c)) throw invalid('find request criteria cannot be groups');
    }
    const list = flatCriteria(parseFind({ and: q.criteria }));
    return q.omit === true ? { criteria: list, omit: true } : { criteria: list };
  });
  return o.mode === undefined ? { requests } : { requests, mode: o.mode as FindMode };
}

/** Every criterion of every request, in order (for catalog checks before evaluation). */
export function multiFindCriteria(spec: MultiFindSpec): Criterion[] {
  return spec.requests.flatMap((r) => [...r.criteria]);
}

/** Records matched by the request walk (in allRecords order), then constrained or extended per mode. */
export function applyMultiFind(opts: {
  allRecords: readonly NativeRecord[];
  currentFoundIds?: readonly number[];
  spec: MultiFindSpec;
  matchCriterion: (rec: NativeRecord, c: Criterion) => boolean;
  cancel: Cancellation;
}): NativeRecord[] {
  const { allRecords, spec, matchCriterion, cancel } = opts;
  const hit = (rec: NativeRecord, r: FindRequestSpec) => r.criteria.every((c) => matchCriterion(rec, c));
  const includes = spec.requests.filter((r) => r.omit !== true);
  const omits = spec.requests.filter((r) => r.omit === true);
  const result = new Set<number>();
  if (includes.length === 0) {
    for (const rec of allRecords) {
      cancel.check();
      result.add(rec.id);
    }
  } else {
    for (const r of includes) {
      for (const rec of allRecords) {
        cancel.check();
        if (!result.has(rec.id) && hit(rec, r)) result.add(rec.id);
      }
    }
  }
  for (const r of omits) {
    for (const rec of allRecords) {
      cancel.check();
      if (result.has(rec.id) && hit(rec, r)) result.delete(rec.id);
    }
  }
  const mode = spec.mode ?? 'replace';
  if (mode === 'replace') return allRecords.filter((rec) => result.has(rec.id));
  const byId = new Map(allRecords.map((rec) => [rec.id, rec]));
  const current = opts.currentFoundIds ?? [];
  if (mode === 'constrain') {
    const out: NativeRecord[] = [];
    for (const id of current) {
      const rec = byId.get(id);
      if (rec && result.has(id)) out.push(rec);
    }
    return out;
  }
  const keep = new Set(current);
  return allRecords.filter((rec) => keep.has(rec.id) || result.has(rec.id));
}

/** Omit Record / Omit Multiple: the found set without the given ids (order kept). */
export function omitRecordIds(currentFoundIds: readonly number[], omitIds: ReadonlySet<number>): number[] {
  return currentFoundIds.filter((id) => !omitIds.has(id));
}

/** Show Omitted Only: every record id (allRecordIds order) not in the current found set. */
export function showOmittedOnly(allRecordIds: readonly number[], currentFoundIds: readonly number[]): number[] {
  const found = new Set(currentFoundIds);
  return allRecordIds.filter((id) => !found.has(id));
}
