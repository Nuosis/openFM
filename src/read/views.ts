// Ephemeral, account-bound layout views: typed find, multi-key sort, found sets and signed continuations (CP2).
//
// Find model (CLIENT-PLAN §3): {and|or: [criterion | group]}, criterion = {occurrenceId, fieldId, op, value?}.
// Text ops: 'equals' (FileMaker ==, whole value, case-insensitive), 'contains', 'begins', 'word-starts' (FileMaker's
// default find), 'empty', 'not-empty'. Number/date/time/timestamp ops: '=', '≠', '<', '<=', '>', '>=', 'empty',
// 'not-empty'. A criterion on another occurrence matches when any related record (any repetition) matches.
// Sort: [{occurrenceId, fieldId, direction}] up to 8 keys; related keys use the first related record; empty sorts
// first ascending; ties always break by ascending record id. Text uses ICU 'en' (src/query/order.ts collator).
// FileMaker find/sort parity is NOT ASSESSED (CP0 blocker B4).
import { createHmac, randomBytes } from 'node:crypto';
import type { NativeRecord, NativeValue } from '../native/types.ts';
import { canonicalDecimal, compareDecimal } from '../native/values.ts';
import { collator } from '../query/order.ts';
import { temporalKey } from '../query/evaluate.ts';
import { gone, invalid, limit, notFound, ReadError, unsupported } from './errors.ts';
import { decodeError, type Budget, type Resolver } from './relationships.ts';
import type { Cancellation } from '../native/types.ts';

export type TextOp = 'equals' | 'contains' | 'begins' | 'word-starts' | 'empty' | 'not-empty';
export type ValueOp = '=' | '≠' | '<' | '<=' | '>' | '>=' | 'empty' | 'not-empty';
export interface Criterion { occurrenceId: number; fieldId: number; op: TextOp | ValueOp; value?: string }
export type FindGroup = { and: FindNode[] } | { or: FindNode[] };
export type FindNode = Criterion | FindGroup;
export interface SortKey { occurrenceId: number; fieldId: number; direction: 'ascending' | 'descending' }

export const VIEW_LIMITS = {
  maxPageSize: 500,
  defaultPageSize: 50,
  maxCriteria: 32,
  maxFindDepth: 4,
  maxSortKeys: 8,
  maxValueLength: 1000,
  maxViewsPerScope: 32,
  maxViews: 2000,
  viewTtlMs: 30 * 60_000,
  visitsPerRequest: 5_000_000,
};

const TEXT_OPS = new Set(['equals', 'contains', 'begins', 'word-starts', 'empty', 'not-empty']);
const VALUE_OPS = new Set(['=', '≠', '<', '<=', '>', '>=', 'empty', 'not-empty']);
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;

/** Validate the request's find tree shape (types and limits only; field checks happen against the catalog). */
export function parseFind(raw: unknown): FindGroup | undefined {
  if (raw === undefined || raw === null) return undefined;
  let count = 0;
  const node = (x: unknown, depth: number): FindNode => {
    if (depth > VIEW_LIMITS.maxFindDepth) throw invalid('find nests too deeply');
    if (typeof x !== 'object' || x === null || Array.isArray(x)) throw invalid('find entries must be objects');
    const o = x as Record<string, unknown>;
    const keys = Object.keys(o);
    if ((keys.length === 1 && (keys[0] === 'and' || keys[0] === 'or'))) {
      const list = o[keys[0]];
      if (!Array.isArray(list) || !list.length) throw invalid(`find ${keys[0]} needs a non-empty array`);
      const items = list.map((y) => node(y, depth + 1));
      return keys[0] === 'and' ? { and: items } : { or: items };
    }
    if (++count > VIEW_LIMITS.maxCriteria) throw invalid('too many find criteria');
    if (keys.some((k) => !['occurrenceId', 'fieldId', 'op', 'value'].includes(k))) throw invalid('unknown key in find criterion');
    if (!isInt(o.occurrenceId) || !isInt(o.fieldId) || typeof o.op !== 'string') throw invalid('a criterion needs occurrenceId, fieldId and op');
    if (!TEXT_OPS.has(o.op) && !VALUE_OPS.has(o.op)) throw unsupported('find-operator', `find operator ${o.op.slice(0, 20)} is not supported`);
    const needsValue = o.op !== 'empty' && o.op !== 'not-empty';
    if (needsValue && (typeof o.value !== 'string' || o.value.length > VIEW_LIMITS.maxValueLength)) throw invalid('criterion value must be a string');
    return { occurrenceId: o.occurrenceId, fieldId: o.fieldId, op: o.op as Criterion['op'], ...(needsValue ? { value: o.value as string } : {}) };
  };
  const root = node(raw, 0);
  return 'and' in root || 'or' in root ? (root as FindGroup) : { and: [root] };
}

export function parseSort(raw: unknown): SortKey[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > VIEW_LIMITS.maxSortKeys) throw invalid(`sort must be an array of at most ${VIEW_LIMITS.maxSortKeys} keys`);
  return raw.map((k) => {
    const o = k as Record<string, unknown>;
    if (typeof o !== 'object' || o === null || !isInt(o.occurrenceId) || !isInt(o.fieldId)) throw invalid('a sort key needs occurrenceId and fieldId');
    const d = o.direction ?? 'ascending';
    if (d !== 'ascending' && d !== 'descending') throw invalid('direction must be ascending or descending');
    return { occurrenceId: o.occurrenceId, fieldId: o.fieldId, direction: d };
  });
}

export function criteria(f: FindGroup | undefined): Criterion[] {
  const out: Criterion[] = [];
  const walk = (n: FindNode) => ('and' in n ? n.and.forEach(walk) : 'or' in n ? n.or.forEach(walk) : out.push(n));
  if (f) walk(f);
  return out;
}

// ---- validation (before any record is read; review CP2-6) ----

const ISO = {
  date: /^\d{4}-\d{2}-\d{2}$/,
  time: /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/,
  timestamp: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/,
} as const;

/**
 * Check one criterion against its field's type, independent of data and evaluation order: text fields take text
 * operators; number/date/time/timestamp fields take value operators (and 'equals' as '='); operands must parse.
 */
export function validateCriterion(c: Criterion, type: string): void {
  if (c.op === 'empty' || c.op === 'not-empty') return;
  if (type === 'text') {
    if (!TEXT_OPS.has(c.op)) throw invalid(`operator ${c.op} does not apply to a text field`);
    return;
  }
  if (type === 'number') {
    if (!VALUE_OPS.has(c.op) && c.op !== 'equals') throw invalid(`operator ${c.op} does not apply to a number field`);
    if (canonicalDecimal(c.value!) === undefined) throw invalid('number criteria need a decimal value');
    return;
  }
  if (type === 'date' || type === 'time' || type === 'timestamp') {
    if (!VALUE_OPS.has(c.op) && c.op !== 'equals') throw invalid(`operator ${c.op} does not apply to a ${type} field`);
    if (!ISO[type].test(c.value!) || !realTemporal(c.value!)) throw invalid(`${type} criteria need a valid ISO ${type} value`);
    return;
  }
  throw unsupported('find', `find on ${type} fields is not supported`);
}

/** Calendar/clock check: real month/day (leap years), hours 0-23, minutes and seconds 0-59. */
export function realTemporal(v: string): boolean {
  const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (d) {
    const y = Number(d[1]), m = Number(d[2]), day = Number(d[3]);
    if (m < 1 || m > 12 || day < 1) return false;
    const days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
    if (day > days || y < 1) return false;
  }
  const t = /(?:^|T)(\d{2}):(\d{2})(?::(\d{2}))?/.exec(v);
  if (t && (Number(t[1]) > 23 || Number(t[2]) > 59 || Number(t[3] ?? '0') > 59)) return false;
  return true;
}

/**
 * Stored text in a number field that is not a clean decimal (Charts Congress: "AL", " *", "N/A*", "?", "*").
 * Rule (inferred, docs/client-compatibility.md §7): text with no digit has no numeric value, so it finds and sorts
 * like an empty value (FileMaker's number index keeps only numeric characters; such text gives no key). Text that
 * mixes digits with other characters ("v4.2") would need FileMaker's digit extraction, which is not established
 * here, so operations that need its numeric value are refused explicitly. No number is ever invented.
 */
export const noDigits = (raw: string) => !/[0-9]/.test(raw);

// ---- Quick Find ----

export const QUICK_FIND_LIMITS = { maxQueryLength: 256, maxTokens: 6 } as const;

/** Whitespace-separated tokens; a double-quoted run is one phrase token (an unclosed quote runs to the end). */
export function quickFindTokens(query: string): string[] {
  const q = query.trim();
  if (q.length > QUICK_FIND_LIMITS.maxQueryLength) throw invalid(`Quick Find text is limited to ${QUICK_FIND_LIMITS.maxQueryLength} characters`);
  const out: string[] = [];
  const re = /"([^"]*)"?|(\S+)/g;
  for (let m = re.exec(q); m; m = re.exec(q)) {
    const t = (m[1] ?? m[2] ?? '').trim();
    if (t) out.push(t);
  }
  if (out.length > QUICK_FIND_LIMITS.maxTokens) throw invalid(`Quick Find takes at most ${QUICK_FIND_LIMITS.maxTokens} words or phrases`);
  return out;
}

function quickCriterion(token: string, f: { occurrenceId: number; fieldId: number; type: string }): Criterion | undefined {
  const { occurrenceId, fieldId, type } = f;
  if (type === 'text') return { occurrenceId, fieldId, op: 'contains', value: token };
  if (type === 'number') return canonicalDecimal(token) !== undefined ? { occurrenceId, fieldId, op: '=', value: token } : undefined;
  if (type === 'date' || type === 'time' || type === 'timestamp') return ISO[type].test(token) && realTemporal(token) ? { occurrenceId, fieldId, op: '=', value: token } : undefined;
  return undefined;
}

/**
 * Quick Find over a layout's searchable fields (layout order): every token must match at least one field
 * ({and: [{or: ...} per token]}). Text fields use 'contains'; number fields '=' when the token is a decimal;
 * date/time/timestamp fields '=' when the token is a valid ISO value of that type. Each token's OR list is capped
 * at max(1, floor(maxCriteria / tokens)) applicable fields in layout order, so the result always passes parseFind.
 * A token no field can take matches no record (an empty/not-empty contradiction on the first field). Returns
 * undefined for an empty query (clears Quick Find).
 */
export function buildQuickFindGroup(
  query: string,
  searchableFields: ReadonlyArray<{ occurrenceId: number; fieldId: number; type: string }>,
): FindGroup | undefined {
  if (typeof query !== 'string') throw invalid('Quick Find text must be a string');
  const tokens = quickFindTokens(query);
  if (!tokens.length) return undefined;
  if (!searchableFields.length) throw invalid('This layout has no fields Quick Find can search');
  const cap = Math.max(1, Math.floor(VIEW_LIMITS.maxCriteria / tokens.length));
  const groups: FindNode[] = tokens.map((token) => {
    const or: Criterion[] = [];
    for (const f of searchableFields) {
      if (or.length >= cap) break;
      const c = quickCriterion(token, f);
      if (c) or.push(c);
    }
    if (or.length) return { or };
    const { occurrenceId, fieldId } = searchableFields[0];
    return { and: [{ occurrenceId, fieldId, op: 'empty' }, { occurrenceId, fieldId, op: 'not-empty' }] };
  });
  return { and: groups };
}

/** Record ids from `ids` (order kept) that are in `allowIds`: a GTRR / restricted found set. */
export function filterByRecordIds(ids: readonly number[], allowIds: ReadonlySet<number>): number[] {
  return ids.filter((id) => allowIds.has(id));
}

/** Show All on a candidate revision: drops find, Quick Find and any record-id restriction (the caller recomputes). */
export function clearViewFilters(candidate: View): View {
  delete candidate.find;
  delete candidate.quickFind;
  delete candidate.restrictRecordIds;
  delete candidate.restrictKind;
  delete candidate.multiFind;
  return candidate;
}

/** Offset of the page holding the 1-based record index (clamped to 1..foundCount); 0 when empty. */
export function pageOffsetForIndex(foundCount: number, pageSize: number, oneBasedIndex: number): number {
  if (foundCount <= 0 || pageSize <= 0) return 0;
  const i = Math.min(foundCount, Math.max(1, Math.trunc(Number.isFinite(oneBasedIndex) ? oneBasedIndex : 1)));
  return Math.floor((i - 1) / pageSize) * pageSize;
}

// ---- matching ----

function words(s: string): string[] {
  return s.toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);
}

function matchValue(v: NativeValue, c: Criterion, table: number, recordId: number): boolean {
  if (v.t === 'unparsed') {
    if (v.type !== 'number' || !noDigits(v.raw)) throw decodeError(table, c.fieldId, recordId);
    // Present but non-numeric: not empty, and never matches a numeric comparison.
    return c.op === 'not-empty';
  }
  const empty = v.t === 'null' || (v.t === 'text' && v.v === '');
  if (c.op === 'empty') return empty;
  if (c.op === 'not-empty') return !empty;
  if (empty) return false;
  const q = c.value!;
  if (v.t === 'text') {
    const s = v.v.toLowerCase(), x = q.toLowerCase();
    switch (c.op) {
      case 'equals': return s === x;
      case 'contains': return s.includes(x);
      case 'begins': return s.startsWith(x);
      case 'word-starts': { const qs = words(q); const ws = words(v.v); return qs.length > 0 && qs.every((w) => ws.some((y) => y.startsWith(w))); }
      default: throw unsupported('find-operator', `operator ${c.op} does not apply to text`);
    }
  }
  let cmp: number;
  if (v.t === 'number') {
    const d = canonicalDecimal(q);
    if (d === undefined) throw invalid('number criteria need a decimal value');
    cmp = compareDecimal(v.v, d);
  } else {
    if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?$|^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(q)) throw invalid(`${v.t} criteria need ISO values`);
    const a = temporalKey({ kind: v.t, v: v.v }), b = temporalKey({ kind: v.t, v: q });
    cmp = a === b ? 0 : a < b ? -1 : 1;
  }
  switch (c.op) {
    case '=': case 'equals': return cmp === 0;
    case '≠': return cmp !== 0;
    case '<': return cmp < 0;
    case '<=': return cmp <= 0;
    case '>': return cmp > 0;
    case '>=': return cmp >= 0;
    default: throw unsupported('find-operator', `operator ${c.op} does not apply to ${v.t}`);
  }
}

export interface FieldAccess {
  /** Values (all repetitions, all reached records) of the criterion/sort field for a found-set record. */
  reach(rec: NativeRecord, occurrenceId: number, fieldId: number): { table: number; values: NativeValue[][] };
}

export function matches(find: FindGroup, rec: NativeRecord, access: FieldAccess): boolean {
  const test = (n: FindNode): boolean => {
    if ('and' in n) return n.and.every(test);
    if ('or' in n) return n.or.some(test);
    const r = access.reach(rec, n.occurrenceId, n.fieldId);
    if (n.op === 'empty') return r.values.every((vs) => vs.every((v) => matchValue(v, n, r.table, rec.id))) || r.values.length === 0;
    return r.values.some((vs) => (vs.length ? vs : [{ t: 'null' } as NativeValue]).some((v) => matchValue(v, n, r.table, rec.id)));
  };
  return test(find);
}

/** Compare sort keys; `keyOf` returns the first value of the key for a record (first related record for related keys). */
export function sortRecords(recs: NativeRecord[], keys: SortKey[], keyOf: (rec: NativeRecord, k: SortKey) => { table: number; value: NativeValue }, cancel: Cancellation): NativeRecord[] {
  if (!keys.length) return recs;
  const cached = new Map<number, { table: number; value: NativeValue }[]>();
  // Number-field text without digits sorts as empty (rule above); anything else undecodable refuses the sort,
  // naming the real field and record.
  const norm = (k: { table: number; value: NativeValue }, fieldId: number, id: number): { table: number; value: NativeValue } => {
    const v = k.value;
    if (v.t !== 'unparsed') return k;
    if (v.type === 'number' && noDigits(v.raw)) return { table: k.table, value: { t: 'null' } };
    throw decodeError(k.table, fieldId, id);
  };
  for (const r of recs) { cancel.check(); cached.set(r.id, keys.map((k) => norm(keyOf(r, k), k.fieldId, r.id))); }
  const cmp = (a: NativeValue, b: NativeValue, table: number, ra: number, rb: number): number => {
    if (a.t === 'unparsed') throw decodeError(table, 0, ra);
    if (b.t === 'unparsed') throw decodeError(table, 0, rb);
    const ea = a.t === 'null', eb = b.t === 'null';
    if (ea || eb) return ea === eb ? 0 : ea ? -1 : 1;
    if (a.t === 'number' && b.t === 'number') return compareDecimal(a.v, b.v);
    if (a.t === 'text' && b.t === 'text') return collator.compare(a.v, b.v);
    if (a.t === b.t) { const x = temporalKey({ kind: a.t, v: a.v }), y = temporalKey({ kind: b.t, v: (b as { v: string }).v }); return x === y ? 0 : x < y ? -1 : 1; }
    throw unsupported('sort', 'mixed value types in a sort key');
  };
  return [...recs].sort((a, b) => {
    const ka = cached.get(a.id)!, kb = cached.get(b.id)!;
    for (let i = 0; i < keys.length; i++) {
      const c = cmp(ka[i].value, kb[i].value, ka[i].table, a.id, b.id);
      if (c) return keys[i].direction === 'descending' ? -c : c;
    }
    return a.id - b.id;
  });
}

// ---- view store and continuations ----

export interface View {
  id: string;
  scope: string;
  database: string;
  accountId: number;
  generation: number;
  layoutId: number;
  revision: number;
  /** Random identity of this revision; continuations are bound to it. */
  revisionId: string;
  /** For a staged revision: the revisionId it was staged from. */
  baseRevisionId?: string;
  find?: FindGroup;
  /** Quick Find text currently applied (its group is ANDed with `find` by the caller). */
  quickFind?: string;
  /** GTRR / restricted found set: only these record ids may appear in foundIds. Show All clears it. */
  restrictRecordIds?: readonly number[];
  /** Origin of `restrictRecordIds`: 'membership' (multi-find / omit / show-omitted) clears on replacement find; 'related' (GTRR) stays until Show All. */
  restrictKind?: 'related' | 'membership';
  /** Multi-request find / omit / constrain / extend metadata currently applied. */
  multiFind?: import('./multi-find.ts').MultiFindSpec;
  sort: SortKey[];
  pageSize: number;
  foundIds: number[];
  currentRecordId: number | null;
  totalCount: number;
  lastUsed: number;
}

export class ViewStore {
  private readonly views = new Map<string, View>();
  private readonly key = randomBytes(32);

  /** A new view, not yet visible to any request (publish with `commitNew`). */
  stageNew(v: Omit<View, 'id' | 'revision' | 'revisionId' | 'baseRevisionId' | 'lastUsed'>): View {
    if (this.views.size >= VIEW_LIMITS.maxViews) { this.sweep(); if (this.views.size >= VIEW_LIMITS.maxViews) throw limit('too many open views; close some and retry'); }
    return { ...v, id: randomBytes(18).toString('base64url'), revision: 1, revisionId: randomBytes(12).toString('base64url'), lastUsed: Date.now() };
  }

  /**
   * Publish a staged new view. Synchronous; returns false with no side effect when the store is full. On success the
   * scope's least recently used views beyond the per-scope limit are closed.
   */
  commitNew(view: View): boolean {
    if (this.views.has(view.id)) return false;
    const inScope = [...this.views.values()].filter((x) => x.scope === view.scope).sort((a, b) => a.lastUsed - b.lastUsed);
    const evict = Math.max(0, inScope.length - VIEW_LIMITS.maxViewsPerScope + 1);
    if (this.views.size - evict >= VIEW_LIMITS.maxViews) return false;
    for (const old of inScope.slice(0, evict)) this.views.delete(old.id);
    this.views.set(view.id, view);
    return true;
  }

  /**
   * A candidate next revision. It carries its own random revisionId (cursors are bound to it, so they can never
   * resolve to another revision) and the revisionId it was staged from (compare-and-swap base).
   */
  stageRevision(base: View): View {
    return { ...base, sort: [...base.sort], ...(base.restrictRecordIds ? { restrictRecordIds: [...base.restrictRecordIds] } : {}), revision: base.revision + 1, revisionId: randomBytes(12).toString('base64url'), baseRevisionId: base.revisionId, lastUsed: Date.now() };
  }

  /**
   * Compare-and-swap publication: succeeds only if the published view is still the exact revision the candidate was
   * staged from (first commit wins). Synchronous; returns false with no side effect otherwise (view closed, scope or
   * generation changed, or another revision already committed).
   */
  commitRevision(candidate: View): boolean {
    const cur = this.views.get(candidate.id);
    if (!cur || cur.scope !== candidate.scope || cur.generation !== candidate.generation) return false;
    if (cur.revisionId !== candidate.baseRevisionId) return false;
    this.views.set(candidate.id, candidate);
    return true;
  }

  get(id: string, scope: string, generation: number): View {
    this.sweep();
    const v = this.views.get(id);
    // A view of another scope (account/binding) is indistinguishable from a missing one.
    if (!v || v.scope !== scope) throw notFound('No such view');
    if (v.generation !== generation) { this.views.delete(id); throw gone('The file changed since this view was opened; open the view again'); }
    v.lastUsed = Date.now();
    return v;
  }

  discardScope(scope: string): void {
    for (const [id, v] of this.views) if (v.scope === scope) this.views.delete(id);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, v] of this.views) if (now - v.lastUsed > VIEW_LIMITS.viewTtlMs) this.views.delete(id);
  }

  /** Opaque, signed continuation bound to view, revision, scope and generation. */
  cursor(view: View, kind: string, offset: number, extra: Record<string, number> = {}): string {
    const body = Buffer.from(JSON.stringify({ v: view.id, r: view.revisionId, g: view.generation, k: kind, o: offset, ...extra })).toString('base64url');
    const mac = createHmac('sha256', this.key).update(view.scope).update('\u0000').update(body).digest('base64url').slice(0, 32);
    return `${body}.${mac}`;
  }

  /** Records cursor starting at `offset` (clamped into the found set), for jump-to-record and Last. */
  cursorForOffset(view: View, offset: number): string {
    if (!Number.isSafeInteger(offset) || offset < 0) throw invalid('offset must be a non-negative integer');
    return this.cursor(view, 'records', Math.min(offset, Math.max(0, view.foundIds.length - 1)));
  }

  /** Records cursor for the page holding the 1-based record index (clamped to 1..foundCount). */
  cursorForRecordIndex(view: View, oneBasedIndex: number): string {
    return this.cursor(view, 'records', pageOffsetForIndex(view.foundIds.length, view.pageSize, oneBasedIndex));
  }

  /** Records cursor for the page holding the last found record. */
  lastRecordCursor(view: View): string {
    return this.cursorForRecordIndex(view, view.foundIds.length);
  }

  readCursor(view: View, kind: string, cursor: string | undefined, extra: Record<string, number> = {}): number {
    if (cursor === undefined) return 0;
    const [body, mac] = cursor.split('.');
    const want = body ? createHmac('sha256', this.key).update(view.scope).update('\u0000').update(body).digest('base64url').slice(0, 32) : '';
    if (!body || !mac || mac !== want) throw invalid('invalid cursor');
    let c: Record<string, unknown>;
    try { c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { throw invalid('invalid cursor'); }
    if (c.v !== view.id || c.k !== kind || Object.entries(extra).some(([k, x]) => c[k] !== x)) throw invalid('cursor belongs to another view or object');
    if (c.g !== view.generation) throw gone('The file changed; open the view again');
    if (c.r !== view.revisionId) throw gone('The view changed since this cursor was issued');
    if (typeof c.o !== 'number' || !Number.isSafeInteger(c.o) || c.o < 0) throw invalid('invalid cursor');
    return c.o;
  }
}

export function newBudget(): Budget {
  return { visits: VIEW_LIMITS.visitsPerRequest };
}

export function assertResolvable(resolver: Resolver, occurrenceId: number, fieldId: number): void {
  const table = resolver.occurrenceTable.get(occurrenceId);
  if (table === undefined) throw notFound(`occurrence ${occurrenceId}`);
  if (!resolver.field(table, fieldId)) throw notFound(`field ${occurrenceId}/${fieldId}`);
}

export { ReadError };
