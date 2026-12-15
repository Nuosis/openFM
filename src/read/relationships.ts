// Occurrence-aware relationship resolution over one snapshot (CP2).
//
// Semantics (modelled, FileMaker parity NOT ASSESSED; CP0 docs/client-compatibility.md §2):
// - Unsorted relationships give related records in creation order = ascending record id.
// - '=' matches keys as FileMaker's index does for the field type: text keys are case-insensitive, one key per
//   return-separated line, empty never matches; numbers by exact decimal value; dates/times/timestamps by value.
//   A multi-predicate relationship requires every predicate to match. '×' (cartesian) relates every record.
// - Wave U2A: '≠', '<', '≤', '>', '≥' (aliases '<>', '!=', '<=', '>=') and '×' (aliases 'x', 'X') are evaluated by
//   comparison: a predicate holds when ANY non-empty left key line compares true against ANY non-empty right key line
//   (text case-insensitive by lower-cased code units, numbers by exact decimal, dates/times/timestamps by value). An
//   empty key never matches except under '×'. '=' predicates in a mixed relationship still narrow candidates through
//   the index. Every comparison is charged to `budget.visits` (and `budget.rows` when set) and checks cancellation;
//   `budget.related`, when set, caps the related records one hop may return (429 beyond it).
//   Operator bytes 1..5 are taken from the vendored reader's order ['=', '≠', '<', '≤', '>', '≥', '×']: only bytes 0
//   and 6 are labelled against FileMaker (src/native/layouts.ts JOIN_BYTES), so bytes 1..5 are NOT ASSESSED.
// - Wave U2A: an unstored calculation on the source (left) side is evaluated per record with evaluateField (cycle
//   guard, step budget, nesting bound) to give its keys. On the related side it stays refused.
// - Wave U2A: a relationship sort spec found on the edge (`sortLeft` / `sortRight` / `sort`, see
//   relationshipSortKeys) orders each hop's related records (src/read/views.ts sortRecords: empty first ascending,
//   ties by record id). A relationship that sorts but whose sort fields are not decoded stays refused
//   ('relationship-sort-undecoded'): an unsorted answer would give a wrong first related value.
// - A global on the left side reads the session's value: the scope's session global (U1-2) when the resolver is scoped
//   and the scope set one, else the file's saved global. A global, unstored
//   calculation, summary or container used as a match key on the right side is refused (FileMaker cannot index it).
// - Stored text that cannot be typed as its field type is a decode error for any join that needs it.
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';
import type { Cancellation, CatalogField, NativeRecord, NativeValue } from '../native/types.ts';
import type { RelationshipSupport } from '../native/layouts.ts';
import { pathBetween } from '../native/layouts.ts';
import { canonicalDecimal, compareDecimal } from '../native/values.ts';
import type { CalcContext } from '../calc/context.ts';
import { LIMITS as CALC_LIMITS } from '../calc/context.ts';
import { CalcRefusal, evaluateField } from '../calc/evaluate.ts';
import { temporalKey } from '../query/evaluate.ts';
import { ReadError, unsupported } from './errors.ts';
import { overlayGlobalValues, sessionGlobals, type SessionGlobalStore } from './session-globals.ts';
import { sortRecords, type SortKey } from './views.ts';

export interface Budget {
  /** Remaining record visits for this request; exhausting it is an explicit 429, never a partial answer. */
  visits: number;
  /** Optional cap on predicate comparisons (record pairs) left for non-'=' joins; 429 when exhausted. */
  rows?: number;
  /** Optional cap on related records one hop may return; 429 beyond it. */
  related?: number;
}

/** FileMaker join operators in canonical form. */
export type JoinOperator = '=' | '≠' | '<' | '≤' | '>' | '≥' | '×';

/** Raw predicate operator byte -> operator, in the vendored reader's order (bytes 1..5 NOT ASSESSED, see header). */
const RAW_OPERATORS: readonly JoinOperator[] = ['=', '≠', '<', '≤', '>', '≥', '×'];

/** Canonical operator for any FileMaker spelling ('<>' / '!=' -> '≠', '<=' -> '≤', 'x' -> '×', ...). */
export function normalizeJoinOperator(op: string): JoinOperator | undefined {
  switch (op.trim()) {
    case '=': case '==': return '=';
    case '≠': case '<>': case '!=': return '≠';
    case '<': return '<';
    case '≤': case '<=': return '≤';
    case '>': return '>';
    case '≥': case '>=': return '≥';
    case '×': case 'x': case 'X': return '×';
    default: return undefined;
  }
}

/** The operator seen from the other side: `a < b` is `b > a`. */
function flipOperator(op: JoinOperator): JoinOperator {
  switch (op) {
    case '<': return '>';
    case '>': return '<';
    case '≤': return '≥';
    case '≥': return '≤';
    default: return op;
  }
}

/** One sort field of a relationship side. */
export interface RelationshipSortSpec {
  fieldId: number;
  descending: boolean;
  /** Occurrence named by the spec, when given (must be the sorted side's occurrence). */
  occurrenceId?: number;
}

/** A relationship as the resolver evaluates it (operators normalised, sort specs decoded when present). */
export interface RelationshipEdge {
  id: number;
  left: number;
  right: number;
  predicates: { leftFieldId: number; rightFieldId: number; operator: JoinOperator }[];
  /** Order of left-side records (navigating right -> left); undefined when unsorted. */
  sortLeft?: RelationshipSortSpec[];
  /** Order of right-side records (navigating left -> right); undefined when unsorted. */
  sortRight?: RelationshipSortSpec[];
  /** "Allow creation of records in this table via this relationship", per side. */
  allowCreateLeft: boolean;
  allowCreateRight: boolean;
}

/**
 * Calculation context for evaluating unstored-calculation match keys. Callers that have a request context (host
 * values, step budget, active set) pass it; without one the resolver uses a host that refuses Get ( Account... ), a
 * fresh step budget per hop and its own shared cycle set.
 */
export type KeyCalcContext = Partial<Pick<CalcContext, 'host' | 'evaluationTime' | 'steps' | 'active' | 'depth' | 'variables'>>;

const NO_HOST: CalcContext['host'] = {
  get accountPrivilegeSetName(): string { throw new CalcRefusal('host-values-unavailable-for-match-key'); },
  windowMode: 0,
};

function specList(raw: unknown): RelationshipSortSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: RelationshipSortSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return undefined;
    const o = item as Record<string, unknown>;
    const fieldRef = o.field && typeof o.field === 'object' ? (o.field as Record<string, unknown>) : undefined;
    const fieldId = typeof o.fieldId === 'number' ? o.fieldId : typeof fieldRef?.id === 'number' ? fieldRef.id : typeof fieldRef?.fieldId === 'number' ? fieldRef.fieldId : undefined;
    if (fieldId === undefined || !Number.isSafeInteger(fieldId)) return undefined;
    const occ = typeof o.occurrenceId === 'number' ? o.occurrenceId : typeof fieldRef?.occurrenceId === 'number' ? fieldRef.occurrenceId : undefined;
    const descending = o.descending === true || o.order === 'descending' || o.direction === 'descending';
    out.push({ fieldId, descending, ...(occ !== undefined ? { occurrenceId: occ } : {}) });
  }
  return out.length ? out : undefined;
}

/**
 * Sort spec of the side a navigation arrives at: `leftToRight` orders right-side records (`sortRight`),
 * `rightToLeft` orders left-side records (`sortLeft`). Accepts any edge shape structurally: arrays of
 * `{ fieldId | field: { id }, descending? | order: 'descending' }` under `sortLeft` / `sortRight`, or `sort` as
 * `{ left?, right? }` or a bare array (taken as the right side). Boolean flags (`sortLeft: true`, reader
 * `sorted: true`) carry no fields and give undefined. Undefined means no decoded sort for that side.
 */
export function relationshipSortKeys(rel: unknown, direction: 'leftToRight' | 'rightToLeft'): RelationshipSortSpec[] | undefined {
  if (!rel || typeof rel !== 'object') return undefined;
  const r = rel as Record<string, unknown>;
  const side = direction === 'leftToRight' ? 'Right' : 'Left';
  const own = specList(r[`sort${side}`]);
  if (own) return own;
  const sort = r.sort;
  if (Array.isArray(sort)) return direction === 'leftToRight' ? specList(sort) : undefined;
  if (sort && typeof sort === 'object') return specList((sort as Record<string, unknown>)[side.toLowerCase()]);
  return undefined;
}

/** Whether an edge object declares that a side is sorted, decoded or not. */
function declaresSort(rel: unknown, side: 'Left' | 'Right' | 'any'): boolean {
  if (!rel || typeof rel !== 'object') return false;
  const r = rel as Record<string, unknown>;
  if (side === 'any') return r.sorted === true || !!r.sortLeft || !!r.sortRight || !!r.sort;
  return !!r[`sort${side}`];
}

/** A typed scalar match key: text lower-cased, numbers canonical decimal, temporal values as comparable keys. */
type Scalar = { k: 's'; v: string } | { k: 'n'; v: string } | { k: 't'; v: string };

/** Coerce a calculation result to its field's result type (so its keys compare with the related side's). */
function coerceToType(v: NativeValue, type: CatalogField['type']): NativeValue {
  if (v.t === 'null' || v.t === 'unparsed') return v;
  if (type === 'text') return v.t === 'text' ? v : { t: 'text', v: v.v };
  if (type === 'number') {
    if (v.t === 'number') return v;
    if (v.t === 'text') { const c = canonicalDecimal(v.v); return c === undefined ? { t: 'null' } : { t: 'number', v: c }; }
    return { t: 'null' };
  }
  if (type === 'date' || type === 'time' || type === 'timestamp') return v.t === type ? v : { t: 'null' };
  return v;
}

function scalars(values: NativeValue[], table: number, field: number, recordId: number): Scalar[] {
  const out: Scalar[] = [];
  for (const v of values) {
    switch (v.t) {
      case 'null': break;
      case 'unparsed': throw decodeError(table, field, recordId);
      case 'text': for (const line of v.v.split(/\r\n|\r|\n/)) if (line !== '') out.push({ k: 's', v: line.toLowerCase() }); break;
      case 'number': out.push({ k: 'n', v: canonicalDecimal(v.v) ?? v.v }); break;
      default: out.push({ k: 't', v: temporalKey({ kind: v.t, v: v.v } as never) });
    }
  }
  return out;
}

function compareScalar(a: Scalar, b: Scalar): number | undefined {
  if (a.k !== b.k) return undefined;
  if (a.k === 'n') return compareDecimal(a.v, b.v);
  return a.v === b.v ? 0 : a.v < b.v ? -1 : 1;
}

function holds(op: JoinOperator, c: number): boolean {
  switch (op) {
    case '=': return c === 0;
    case '≠': return c !== 0;
    case '<': return c < 0;
    case '≤': return c <= 0;
    case '>': return c > 0;
    case '≥': return c >= 0;
    case '×': return true;
  }
}

/** ANY left line `op` ANY right line; empty sides never match (callers handle '×' before this). */
function anyMatch(op: JoinOperator, left: Scalar[], right: Scalar[]): boolean {
  for (const a of left) for (const b of right) {
    const c = compareScalar(a, b);
    if (c !== undefined && holds(op, c)) return true;
  }
  return false;
}

export const DEFAULT_LIMITS = {
  maxTableRecords: 500_000,
  maxRelatedPerHop: 200_000,
};

const caches = new WeakMap<Snapshot, Resolver>();

/**
 * The resolver for a snapshot (one per generation; caches table scans and key indexes). With a scope, a view of that
 * resolver that reads the scope's session globals from `globalsStore` (default: the shared store) and shares the
 * snapshot resolver's scans and indexes. Without a scope, the snapshot resolver itself (saved globals only).
 */
export function resolverFor(snapshot: Snapshot, scope?: string, globalsStore: SessionGlobalStore = sessionGlobals): Resolver {
  let r = caches.get(snapshot);
  if (!r) caches.set(snapshot, (r = new Resolver(snapshot)));
  return scope === undefined ? r : r.forScope(scope, globalsStore);
}

/** Invalidate any cached Resolver for a snapshot whose underlying materialized tables were refreshed. */
export function invalidateResolver(snapshot: Snapshot): void {
  caches.delete(snapshot);
}

export function decodeError(table: number, field: number, recordId: number): ReadError {
  return new ReadError(501, 'unsupported:undecodable-stored-text', `field ${table}/${field} in record ${recordId} holds text that cannot be read as its type`);
}

/** Index/match keys of a value list (all repetitions), per the field type. */
export function matchKeys(values: NativeValue[], table: number, field: number, recordId: number): string[] {
  const out: string[] = [];
  for (const v of values) {
    switch (v.t) {
      case 'null': break;
      case 'unparsed': throw decodeError(table, field, recordId);
      case 'text': for (const line of v.v.split(/\r\n|\r|\n/)) if (line !== '') out.push('s:' + line.toLowerCase()); break;
      case 'number': out.push('n:' + v.v); break;
      default: out.push('t:' + v.v);
    }
  }
  return out;
}

export class Resolver {
  readonly snapshot: Snapshot;
  // Shared by a resolver and its scoped views. Indexes cover right-side (related) keys only, which are never globals,
  // so a scope's session globals cannot change them.
  private readonly tables: Map<number, NativeRecord[]>;
  private readonly byId: Map<number, Map<number, NativeRecord>>;
  private readonly text: Map<number, Map<number, Map<number, string[]>>>;
  private readonly indexes: Map<string, Map<string, NativeRecord[]>>;
  /** Evaluated relationship edges (operators, sort specs), shared with scoped views. */
  private readonly edges: Map<number, RelationshipEdge>;
  /** Cycle set and nesting depth for match-key calculations evaluated without a caller context (shared). */
  private readonly keyState: { active: Set<string>; nesting: number };
  readonly occurrenceTable: Map<number, number>;
  readonly relationships: Map<number, RelationshipSupport>;
  /** Set on a scoped view: whose session globals `values` reads. */
  readonly scope: string | undefined;
  private readonly globalsStore: SessionGlobalStore | undefined;

  constructor(snapshot: Snapshot, scoped?: { base: Resolver; scope: string; globalsStore: SessionGlobalStore }) {
    this.snapshot = snapshot;
    if (scoped) {
      const b = scoped.base;
      if (b.snapshot !== snapshot) throw new Error('a scoped resolver must share its base resolver\'s snapshot');
      this.tables = b.tables;
      this.byId = b.byId;
      this.text = b.text;
      this.indexes = b.indexes;
      this.edges = b.edges;
      this.keyState = b.keyState;
      this.occurrenceTable = b.occurrenceTable;
      this.relationships = b.relationships;
      this.scope = scoped.scope;
      this.globalsStore = scoped.globalsStore;
    } else {
      this.tables = new Map();
      this.byId = new Map();
      this.text = new Map();
      this.indexes = new Map();
      this.edges = new Map();
      this.keyState = { active: new Set(), nesting: 0 };
      this.occurrenceTable = new Map(snapshot.catalog().occurrences.filter((o) => o.local).map((o) => [o.id, o.tableId]));
      this.relationships = snapshot.presentation().relationships;
      this.scope = undefined;
      this.globalsStore = undefined;
    }
  }

  /** A view reading `scope`'s session globals; shares this resolver's scans and indexes (values are read live). */
  forScope(scope: string, globalsStore: SessionGlobalStore = sessionGlobals): Resolver {
    return new Resolver(this.snapshot, { base: this, scope, globalsStore });
  }

  field(tableId: number, fieldId: number): CatalogField | undefined {
    return this.snapshot.catalog().tables.find((t) => t.id === tableId)?.fields.find((f) => f.id === fieldId);
  }

  tableOf(occurrenceId: number): number {
    const t = this.occurrenceTable.get(occurrenceId);
    if (t === undefined) throw unsupported('occurrence', `occurrence ${occurrenceId} is not a local table occurrence`);
    return t;
  }

  /** All records of a base table in ascending id order (cached per generation). */
  records(tableId: number, cancel: Cancellation): NativeRecord[] {
    let rows = this.tables.get(tableId);
    if (!rows) {
      rows = [];
      for (const r of this.snapshot.scan(tableId, cancel)) {
        rows.push(r);
        if (rows.length > DEFAULT_LIMITS.maxTableRecords) throw new ReadError(429, 'resource-limit', `table ${tableId} exceeds ${DEFAULT_LIMITS.maxTableRecords} records`);
      }
      rows.sort((a, b) => a.id - b.id);
      const text = new Map<number, Map<number, string[]>>();
      for (const r of this.snapshot.scanText(tableId, cancel)) text.set(r.id, r.values);
      this.text.set(tableId, text);
      this.tables.set(tableId, rows);
      this.byId.set(tableId, new Map(rows.map((r) => [r.id, r])));
    }
    return rows;
  }

  record(tableId: number, id: number, cancel: Cancellation): NativeRecord | undefined {
    this.records(tableId, cancel);
    return this.byId.get(tableId)!.get(id);
  }

  /**
   * Values of a field on a record. Global fields: the scope's session values over the saved globals on a scoped view
   * (a session value needs no saved one), the saved globals otherwise. Other fields: stored values.
   */
  values(tableId: number, fieldId: number, rec: NativeRecord | undefined): NativeValue[] {
    const f = this.field(tableId, fieldId);
    if (f?.global) {
      const g = this.snapshot.savedGlobals().get(tableId)?.get(fieldId);
      const saved = g && g.capability.status === 'supported' ? g.values : undefined;
      const overrides = this.scope !== undefined ? this.globalsStore?.get(this.scope, tableId, fieldId) : undefined;
      if (overrides?.size) return overlayGlobalValues(saved ?? [], overrides, f.repetitions);
      if (!saved) throw unsupported('global', `saved global ${tableId}/${fieldId} is not available`);
      return saved;
    }
    return rec?.values.get(fieldId) ?? [];
  }

  /** Stored text of a record field as entered (undefined for globals and records not scanned). */
  storedText(tableId: number, fieldId: number, rec: NativeRecord | undefined): string[] | undefined {
    if (!rec) return undefined;
    return this.text.get(tableId)?.get(rec.id)?.get(fieldId);
  }

  private index(tableId: number, fieldId: number, cancel: Cancellation): Map<string, NativeRecord[]> {
    const key = `${tableId}:${fieldId}`;
    let idx = this.indexes.get(key);
    if (!idx) {
      idx = new Map();
      for (const r of this.records(tableId, cancel)) {
        for (const k of new Set(matchKeys(r.values.get(fieldId) ?? [], tableId, fieldId, r.id))) {
          const list = idx.get(k);
          if (list) list.push(r);
          else idx.set(k, [r]);
        }
      }
      this.indexes.set(key, idx);
    }
    return idx;
  }

  private checkKeyField(tableId: number, fieldId: number, side: 'left' | 'right'): void {
    const f = this.field(tableId, fieldId);
    if (!f) throw unsupported('relationship', `match field ${tableId}/${fieldId} is missing`);
    if (f.type === 'container' || f.kind === 'summary' || f.type === 'unknown') throw unsupported('relationship', `match field ${f.name} cannot be a key`);
    if (side === 'right' && f.kind === 'calculation' && !f.stored && !f.global) throw unsupported('relationship', `match field ${f.name} is an unstored calculation on the related side`);
    if (side === 'right' && f.global) throw unsupported('relationship', `match field ${f.name} is a global on the related side`);
  }

  /** Raw operator of each stored predicate ([3,251,5,rel].3 byte 0), or undefined when the raw tree is unavailable. */
  private rawOperators(relId: number): JoinOperator[] | undefined {
    const root = this.snapshot.rootNode?.();
    if (!root) return undefined;
    const preds = [...(root.child(3, 251, 5)?.child(relId)?.child(3)?.kv.values() ?? [])];
    return preds.map((p) => {
      const op = RAW_OPERATORS[p[0]];
      if (!op) throw unsupported('relationship', `relationship ${relId}: join-operator-byte-${(p[0] ?? 0).toString(16).padStart(2, '0')}`);
      return op;
    });
  }

  /**
   * The relationship as this resolver evaluates it. A relationship the presentation catalog refuses only because of
   * an operator byte 01..05 ('≠' '<' '≤' '>' '≥') or an undecoded sort is re-read here: operators from the raw
   * predicate bytes (the reader's decoded operators when the snapshot exposes no raw tree), sort specs from the edge
   * objects (relationshipSortKeys). Every other refusal stands.
   */
  edge(relId: number): RelationshipEdge {
    const hit = this.edges.get(relId);
    if (hit) return hit;
    const rel = this.relationships.get(relId);
    if (!rel) throw unsupported('relationship', `relationship ${relId} is unknown`);
    const schemaRel = this.snapshot.designSchema?.().relationships.find((r) => r.id === relId);
    const catRel = this.snapshot.catalog().relationships.find((r) => r.id === relId);
    const preds = catRel?.predicates ?? [];
    let ops: JoinOperator[];
    if (rel.capability.status === 'supported') {
      ops = rel.operators.map((o) => {
        const n = normalizeJoinOperator(String(o));
        if (!n) throw unsupported('relationship', `relationship ${relId}: operator ${String(o)}`);
        return n;
      });
    } else {
      const reason = rel.capability.reason;
      if (!/^join-operator-byte-0[1-5]$/.test(reason) && reason !== 'relationship-sort-undecoded') throw unsupported('relationship', `relationship ${relId}: ${reason}`);
      if (!schemaRel || !schemaRel.predicates.every((p) => p.leftField !== undefined && p.rightField !== undefined)) throw unsupported('relationship', `relationship ${relId}: join-field-missing`);
      const raw = this.rawOperators(relId);
      ops = raw ?? schemaRel.predicates.map((p) => normalizeJoinOperator(String(p.operator)) ?? (() => { throw unsupported('relationship', `relationship ${relId}: operator ${String(p.operator)}`); })());
    }
    if (preds.length !== ops.length || !preds.length) throw unsupported('relationship', `relationship ${relId} predicates not decoded`);
    const sortRight = relationshipSortKeys(rel, 'leftToRight') ?? relationshipSortKeys(catRel, 'leftToRight') ?? relationshipSortKeys(schemaRel, 'leftToRight');
    const sortLeft = relationshipSortKeys(rel, 'rightToLeft') ?? relationshipSortKeys(catRel, 'rightToLeft') ?? relationshipSortKeys(schemaRel, 'rightToLeft');
    const sorted = (rel.capability.status !== 'supported' && rel.capability.reason === 'relationship-sort-undecoded') || declaresSort(schemaRel, 'any') || declaresSort(rel, 'any') || declaresSort(catRel, 'any');
    if (sorted && !sortLeft && !sortRight) throw unsupported('relationship', `relationship ${relId}: relationship-sort-undecoded`);
    // A side flagged sorted (boolean) with no decoded fields stays refused for navigation into that side (hop()).
    const flagged = (side: 'Left' | 'Right') => declaresSort(rel, side) || declaresSort(catRel, side) || declaresSort(schemaRel, side);
    const e: RelationshipEdge & { undecodedSort?: { left: boolean; right: boolean } } = {
      id: relId,
      left: rel.left,
      right: rel.right,
      predicates: preds.map((p, i) => ({ leftFieldId: p.leftFieldId, rightFieldId: p.rightFieldId, operator: ops[i] })),
      ...(sortLeft ? { sortLeft } : {}),
      ...(sortRight ? { sortRight } : {}),
      allowCreateLeft: !!(schemaRel?.leftCreate ?? (catRel as unknown as { allowCreateLeft?: boolean } | undefined)?.allowCreateLeft),
      allowCreateRight: !!(schemaRel?.rightCreate ?? (catRel as unknown as { allowCreateRight?: boolean } | undefined)?.allowCreateRight),
      undecodedSort: { left: !sortLeft && flagged('Left'), right: !sortRight && flagged('Right') },
    };
    this.edges.set(relId, e);
    return e;
  }

  /** Whether `edge(relId)` admits the relationship (no throw). */
  private evaluable(relId: number): boolean {
    try {
      this.edge(relId);
      return true;
    } catch (e) {
      if (e instanceof ReadError) return false;
      throw e;
    }
  }

  /**
   * Values of a source-side match field on `rec` (a record of `fromOcc`, table `table`): stored/global values, or an
   * unstored calculation evaluated on the record (coerced to the field's result type). Calculation refusals become
   * 501 relationship refusals naming the field.
   */
  matchValues(fromOcc: number, table: number, fieldId: number, rec: NativeRecord, cancel: Cancellation, budget: Budget, calc?: KeyCalcContext): NativeValue[] {
    if (!this.field(table, fieldId)) throw unsupported('relationship', `match field ${table}/${fieldId} is missing`);
    return this.leftValues(fromOcc, table, fieldId, rec, cancel, budget, calc, calc?.steps ?? { left: CALC_LIMITS.stepsPerRequest });
  }

  private leftValues(fromOcc: number, table: number, fieldId: number, rec: NativeRecord, cancel: Cancellation, budget: Budget, calc: KeyCalcContext | undefined, steps: { left: number }): NativeValue[] {
    const f = this.field(table, fieldId)!;
    if (!(f.kind === 'calculation' && !f.stored && !f.global)) return this.values(table, fieldId, rec);
    const st = this.keyState;
    if (st.nesting >= CALC_LIMITS.maxDepth) throw unsupported('relationship', `match field ${f.name}: nesting-depth`);
    const ctx: CalcContext = {
      resolver: this,
      occurrenceId: fromOcc,
      tableId: table,
      record: rec,
      host: calc?.host ?? NO_HOST,
      evaluationTime: calc?.evaluationTime ?? new Date().toISOString(),
      cancel,
      budget,
      steps: calc?.steps ?? steps,
      active: calc?.active ?? st.active,
      depth: calc?.depth ?? st.nesting,
      ...(calc?.variables ? { variables: calc.variables } : {}),
    };
    st.nesting++;
    try {
      return [coerceToType(evaluateField(ctx, fromOcc, table, fieldId, rec), f.type)];
    } catch (e) {
      if (e instanceof CalcRefusal) throw unsupported('relationship', `match field ${f.name}: ${e.message}`);
      throw e;
    } finally {
      st.nesting--;
    }
  }

  /**
   * Records of the next occurrence related to `from` (records of occurrence `fromOcc`) through relationship `relId`.
   * Returns the target occurrence and its related records (deduplicated; ascending id, or the relationship's sort).
   * `calc` supplies the request's calculation context for unstored-calculation match keys (optional).
   */
  hop(fromOcc: number, from: NativeRecord[], relId: number, cancel: Cancellation, budget: Budget, calc?: KeyCalcContext): { occ: number; recs: NativeRecord[] } {
    const e = this.edge(relId);
    const forward = e.left === fromOcc;
    if (!forward && e.right !== fromOcc) throw unsupported('relationship', `relationship ${relId} does not touch occurrence ${fromOcc}`);
    const toOcc = forward ? e.right : e.left;
    const undecoded = (e as { undecodedSort?: { left: boolean; right: boolean } }).undecodedSort;
    if (forward ? undecoded?.right : undecoded?.left) throw unsupported('relationship', `relationship ${relId}: relationship-sort-undecoded`);
    const fromTable = this.tableOf(fromOcc);
    const toTable = this.tableOf(toOcc);
    const all = this.records(toTable, cancel);
    const steps = { left: CALC_LIMITS.stepsPerRequest };
    type Pred = { op: JoinOperator; mine: number; other: number; f: CatalogField };
    const eqs: (Pred & { idx: Map<string, NativeRecord[]> })[] = [];
    const rest: Pred[] = [];
    for (const p of e.predicates) {
      if (p.operator === '×') continue;
      const mine = forward ? p.leftFieldId : p.rightFieldId;
      const other = forward ? p.rightFieldId : p.leftFieldId;
      this.checkKeyField(fromTable, mine, 'left');
      this.checkKeyField(toTable, other, 'right');
      const a = this.field(fromTable, mine)!, b = this.field(toTable, other)!;
      if (a.type !== b.type) throw unsupported('relationship', `relationship ${relId} matches ${a.type} with ${b.type}`);
      // Seen from the source side: `mine op' other`, with op flipped when navigating right -> left.
      const op = forward ? p.operator : flipOperator(p.operator);
      if (op === '=') eqs.push({ op, mine, other, f: a, idx: this.index(toTable, other, cancel) });
      else rest.push({ op, mine, other, f: a });
    }
    const relatedCap = (n: number) => {
      if (budget.related !== undefined && n > budget.related) throw new ReadError(429, 'resource-limit', 'related record budget exceeded');
    };
    let recs: NativeRecord[];
    if (!eqs.length && !rest.length) {
      recs = from.length ? all : [];
      relatedCap(recs.length);
    } else {
      // Every predicate must hold for the same source record; the related set is the union over source records.
      const union = new Set<NativeRecord>();
      const rightKeys = rest.map(() => new Map<NativeRecord, Scalar[]>());
      for (const r of from) {
        cancel.check();
        let cand: Set<NativeRecord> | undefined;
        for (const p of eqs) {
          const hit = new Set<NativeRecord>();
          for (const k of matchKeys(this.leftValues(fromOcc, fromTable, p.mine, r, cancel, budget, calc, steps), fromTable, p.mine, r.id)) for (const t of p.idx.get(k) ?? []) hit.add(t);
          cand = cand ? new Set([...cand].filter((x) => hit.has(x))) : hit;
          if (!cand.size) break;
        }
        if (!rest.length) {
          for (const t of cand ?? []) union.add(t);
          relatedCap(union.size);
          continue;
        }
        if (cand && !cand.size) continue;
        const left = rest.map((p) => scalars(this.leftValues(fromOcc, fromTable, p.mine, r, cancel, budget, calc, steps), fromTable, p.mine, r.id));
        if (left.some((l) => !l.length)) continue; // an empty key never matches
        for (const t of cand ?? all) {
          cancel.check();
          budget.visits -= 1;
          if (budget.visits < 0) throw new ReadError(429, 'resource-limit', 'relationship work budget exceeded');
          if (budget.rows !== undefined && --budget.rows < 0) throw new ReadError(429, 'resource-limit', 'relationship comparison budget exceeded');
          if (union.has(t)) continue;
          let ok = true;
          for (let i = 0; i < rest.length && ok; i++) {
            const p = rest[i];
            let rk = rightKeys[i].get(t);
            if (!rk) rightKeys[i].set(t, (rk = scalars(t.values.get(p.other) ?? [], toTable, p.other, t.id)));
            ok = anyMatch(p.op, left[i], rk);
          }
          if (ok) {
            union.add(t);
            relatedCap(union.size);
          }
        }
      }
      recs = [...union].sort((x, y) => x.id - y.id);
    }
    budget.visits -= recs.length + from.length;
    if (budget.visits < 0) throw new ReadError(429, 'resource-limit', 'relationship work budget exceeded');
    if (recs.length > DEFAULT_LIMITS.maxRelatedPerHop) throw new ReadError(429, 'resource-limit', 'too many related records');
    const spec = forward ? e.sortRight : e.sortLeft;
    if (spec && recs.length > 1) recs = this.sortRelated(toOcc, toTable, recs, spec, cancel);
    return { occ: toOcc, recs };
  }

  /** Related records in a relationship side's sort order (stored, readable fields of the sorted table only). */
  private sortRelated(occ: number, table: number, recs: NativeRecord[], spec: RelationshipSortSpec[], cancel: Cancellation): NativeRecord[] {
    const keys: SortKey[] = spec.map((s) => {
      if (s.occurrenceId !== undefined && this.occurrenceTable.get(s.occurrenceId) !== table) throw unsupported('relationship', `relationship sort field ${s.fieldId} is not on the sorted table`);
      const f = this.field(table, s.fieldId);
      if (!f) throw unsupported('relationship', `relationship sort field ${table}/${s.fieldId} is missing`);
      if (!f.read.supported && !f.global) throw unsupported('relationship', `relationship sort field ${f.name}: ${f.read.reason ?? 'not readable'}`);
      return { occurrenceId: occ, fieldId: s.fieldId, direction: s.descending ? 'descending' : 'ascending' };
    });
    return sortRecords(recs, keys, (r, k) => ({ table, value: this.values(table, k.fieldId, r)[0] ?? { t: 'null' } }), cancel);
  }

  /** Records of `targetOcc` related to one record of `fromOcc` along the unique relationship path. */
  related(fromOcc: number, rec: NativeRecord, targetOcc: number, cancel: Cancellation, budget: Budget, path?: number[], calc?: KeyCalcContext): NativeRecord[] {
    if (fromOcc === targetOcc) return [rec];
    const p = path ?? this.path(fromOcc, targetOcc);
    let occ = fromOcc;
    let recs = [rec];
    for (const id of p) ({ occ, recs } = this.hop(occ, recs, id, cancel, budget, calc));
    if (occ !== targetOcc) throw unsupported('relationship', `path does not reach occurrence ${targetOcc}`);
    return recs;
  }

  /**
   * Unique relationship path between two occurrences. A path whose only refusal is a relationship this resolver can
   * evaluate (non-'=' operators, decoded sorts; see edge()) is admitted.
   */
  path(fromOcc: number, toOcc: number): number[] {
    const p = pathBetween(fromOcc, toOcc, this.relationships);
    if (p.path && (p.capability.status === 'supported' || p.path.every((id) => this.evaluable(id)))) return p.path;
    throw unsupported('relationship', `no supported path from ${fromOcc} to ${toOcc}: ${p.capability.status === 'supported' ? 'none' : p.capability.reason}`);
  }
}
