// Occurrence-aware relationship resolution over one snapshot (CP2).
//
// Semantics (modelled, FileMaker parity NOT ASSESSED; CP0 docs/client-compatibility.md §2):
// - Unsorted relationships give related records in creation order = ascending record id.
// - '=' matches keys as FileMaker's index does for the field type: text keys are case-insensitive, one key per
//   return-separated line, empty never matches; numbers by exact decimal value; dates/times/timestamps by value.
//   A multi-predicate relationship requires every predicate to match. '×' (cartesian) relates every record.
// - A global on the left side reads the session's value: the scope's session global (U1-2) when the resolver is scoped
//   and the scope set one, else the file's saved global. A global, unstored
//   calculation, summary or container used as a match key on the right side is refused (FileMaker cannot index it).
// - Stored text that cannot be typed as its field type is a decode error for any join that needs it.
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';
import type { Cancellation, CatalogField, NativeRecord, NativeValue } from '../native/types.ts';
import type { RelationshipSupport } from '../native/layouts.ts';
import { pathBetween } from '../native/layouts.ts';
import { ReadError, unsupported } from './errors.ts';
import { overlayGlobalValues, sessionGlobals, type SessionGlobalStore } from './session-globals.ts';

export interface Budget {
  /** Remaining record visits for this request; exhausting it is an explicit 429, never a partial answer. */
  visits: number;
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
      this.occurrenceTable = b.occurrenceTable;
      this.relationships = b.relationships;
      this.scope = scoped.scope;
      this.globalsStore = scoped.globalsStore;
    } else {
      this.tables = new Map();
      this.byId = new Map();
      this.text = new Map();
      this.indexes = new Map();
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
    if (f.kind === 'calculation' && !f.stored && !f.global) throw unsupported('relationship', `match field ${f.name} is an unstored calculation`);
    if (side === 'right' && f.global) throw unsupported('relationship', `match field ${f.name} is a global on the related side`);
  }

  /**
   * Records of the next occurrence related to `from` (records of occurrence `fromOcc`) through relationship `relId`.
   * Returns the target occurrence and its related records (deduplicated, ascending id).
   */
  hop(fromOcc: number, from: NativeRecord[], relId: number, cancel: Cancellation, budget: Budget): { occ: number; recs: NativeRecord[] } {
    const rel = this.relationships.get(relId);
    if (!rel) throw unsupported('relationship', `relationship ${relId} is unknown`);
    if (rel.capability.status !== 'supported') throw unsupported('relationship', `relationship ${relId}: ${rel.capability.reason}`);
    const forward = rel.left === fromOcc;
    if (!forward && rel.right !== fromOcc) throw unsupported('relationship', `relationship ${relId} does not touch occurrence ${fromOcc}`);
    const toOcc = forward ? rel.right : rel.left;
    const fromTable = this.tableOf(fromOcc);
    const toTable = this.tableOf(toOcc);
    const all = this.records(toTable, cancel);
    const preds = this.snapshot.catalog().relationships.find((r) => r.id === relId)?.predicates ?? [];
    if (preds.length !== rel.operators.length) throw unsupported('relationship', `relationship ${relId} predicates not decoded`);
    const eq: { mine: number; other: number; idx: Map<string, NativeRecord[]> }[] = [];
    for (let i = 0; i < preds.length; i++) {
      if (rel.operators[i] === '×') continue;
      const mine = forward ? preds[i].leftFieldId : preds[i].rightFieldId;
      const other = forward ? preds[i].rightFieldId : preds[i].leftFieldId;
      this.checkKeyField(fromTable, mine, 'left');
      this.checkKeyField(toTable, other, 'right');
      const a = this.field(fromTable, mine)!, b = this.field(toTable, other)!;
      if (a.type !== b.type) throw unsupported('relationship', `relationship ${relId} matches ${a.type} with ${b.type}`);
      eq.push({ mine, other, idx: this.index(toTable, other, cancel) });
    }
    let recs: NativeRecord[];
    if (!eq.length) recs = from.length ? all : [];
    else {
      // Every predicate must hold for the same source record; the related set is the union over source records.
      const union = new Set<NativeRecord>();
      for (const r of from) {
        cancel.check();
        let cand: Set<NativeRecord> | undefined;
        for (const p of eq) {
          const hit = new Set<NativeRecord>();
          for (const k of matchKeys(this.values(fromTable, p.mine, r), fromTable, p.mine, r.id)) for (const t of p.idx.get(k) ?? []) hit.add(t);
          cand = cand ? new Set([...cand].filter((x) => hit.has(x))) : hit;
          if (!cand.size) break;
        }
        for (const t of cand ?? []) union.add(t);
      }
      recs = [...union].sort((x, y) => x.id - y.id);
    }
    budget.visits -= recs.length + from.length;
    if (budget.visits < 0) throw new ReadError(429, 'resource-limit', 'relationship work budget exceeded');
    if (recs.length > DEFAULT_LIMITS.maxRelatedPerHop) throw new ReadError(429, 'resource-limit', 'too many related records');
    return { occ: toOcc, recs };
  }

  /** Records of `targetOcc` related to one record of `fromOcc` along the unique relationship path. */
  related(fromOcc: number, rec: NativeRecord, targetOcc: number, cancel: Cancellation, budget: Budget, path?: number[]): NativeRecord[] {
    if (fromOcc === targetOcc) return [rec];
    const p = path ?? this.path(fromOcc, targetOcc);
    let occ = fromOcc;
    let recs = [rec];
    for (const id of p) ({ occ, recs } = this.hop(occ, recs, id, cancel, budget));
    if (occ !== targetOcc) throw unsupported('relationship', `path does not reach occurrence ${targetOcc}`);
    return recs;
  }

  path(fromOcc: number, toOcc: number): number[] {
    const p = pathBetween(fromOcc, toOcc, this.relationships);
    if (!p.path || p.capability.status !== 'supported') throw unsupported('relationship', `no supported path from ${fromOcc} to ${toOcc}: ${p.capability.status === 'supported' ? 'none' : p.capability.reason}`);
    return p.path;
  }
}
