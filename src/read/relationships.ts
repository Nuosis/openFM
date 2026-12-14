// Occurrence-aware relationship resolution over one snapshot (CP2).
//
// Semantics (modelled, FileMaker parity NOT ASSESSED; CP0 docs/client-compatibility.md §2):
// - Unsorted relationships give related records in creation order = ascending record id.
// - '=' matches keys as FileMaker's index does for the field type: text keys are case-insensitive, one key per
//   return-separated line, empty never matches; numbers by exact decimal value; dates/times/timestamps by value.
//   A multi-predicate relationship requires every predicate to match. '×' (cartesian) relates every record.
// - A global on the left side reads the session's saved global (C1a never edits globals). A global, unstored
//   calculation, summary or container used as a match key on the right side is refused (FileMaker cannot index it).
// - Stored text that cannot be typed as its field type is a decode error for any join that needs it.
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';
import type { Cancellation, CatalogField, NativeRecord, NativeValue } from '../native/types.ts';
import type { RelationshipSupport } from '../native/layouts.ts';
import { pathBetween } from '../native/layouts.ts';
import { ReadError, unsupported } from './errors.ts';

export interface Budget {
  /** Remaining record visits for this request; exhausting it is an explicit 429, never a partial answer. */
  visits: number;
}

export const DEFAULT_LIMITS = {
  maxTableRecords: 500_000,
  maxRelatedPerHop: 200_000,
};

const caches = new WeakMap<Snapshot, Resolver>();

/** The resolver for a snapshot (one per generation; caches table scans and key indexes). */
export function resolverFor(snapshot: Snapshot): Resolver {
  let r = caches.get(snapshot);
  if (!r) caches.set(snapshot, (r = new Resolver(snapshot)));
  return r;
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
  private readonly tables = new Map<number, NativeRecord[]>();
  private readonly byId = new Map<number, Map<number, NativeRecord>>();
  private readonly text = new Map<number, Map<number, Map<number, string[]>>>();
  private readonly indexes = new Map<string, Map<string, NativeRecord[]>>();
  readonly occurrenceTable: Map<number, number>;
  readonly relationships: Map<number, RelationshipSupport>;

  constructor(snapshot: Snapshot) {
    this.snapshot = snapshot;
    this.occurrenceTable = new Map(snapshot.catalog().occurrences.filter((o) => o.local).map((o) => [o.id, o.tableId]));
    this.relationships = snapshot.presentation().relationships;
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

  /** Values of a field on a record: saved globals for global fields, stored values otherwise. */
  values(tableId: number, fieldId: number, rec: NativeRecord | undefined): NativeValue[] {
    const f = this.field(tableId, fieldId);
    if (f?.global) {
      const g = this.snapshot.savedGlobals().get(tableId)?.get(fieldId);
      if (!g || g.capability.status !== 'supported') throw unsupported('global', `saved global ${tableId}/${fieldId} is not available`);
      return g.values;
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
