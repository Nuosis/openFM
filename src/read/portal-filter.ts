// Portal filters, portal row creation and current-table portals (Wave U2A).
//
// Semantics (modelled, FileMaker parity NOT ASSESSED):
// - A portal filter formula is evaluated once per portal row. FileMaker evaluates it in the layout's (parent's)
//   context, where unqualified names are the parent's fields and `Portal::Field` reads the current portal row (and
//   occurrences reached through the portal occurrence are reached from that row). The formula is prepared in the
//   parent occurrence first; when it does not bind there it is prepared in the portal occurrence, where unqualified
//   names are the row's fields and references to the parent occurrence read the parent record. A row is kept when
//   the result is truthy (non-zero number; empty or text that is not a number drops the row).
// - Every field the formula reads (including the inputs of unstored calculations it reads, recursively) and every
//   table on its relationship paths is authorized first; any denial refuses the whole filter (403), so a denied value
//   can never decide which rows are shown. A formula outside the admitted calculation subset is 501.
// - Row creation through a portal is offered only for a single-hop relationship whose target side allows creation
//   and whose predicates are all '=': the new row's key fields take the parent's key values (FileMaker sets them on
//   commit). Target key fields must be normal, non-global, non-repeating, non-container fields.
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import type { Cancellation, NativeRecord, NativeValue } from '../native/types.ts';
import type { CalcContext, CalcValue } from '../calc/context.ts';
import { prepare, type FieldRef, type Prepared } from '../calc/capabilities.ts';
import { CalcRefusal, evaluate, truthy } from '../calc/evaluate.ts';
import { ReadError } from './errors.ts';
import { resolverFor, type Budget, type RelationshipEdge, type Resolver } from './relationships.ts';

export type PortalFilterResult = { ok: true; rows: NativeRecord[] } | { ok: false; reason: string; status: 403 | 501 };

export interface PortalFilterOptions {
  resolver: Resolver;
  formula: string;
  parentOccurrenceId: number;
  parentRecord: NativeRecord;
  portalOccurrenceId: number;
  rows: readonly NativeRecord[];
  host: CalcContext['host'];
  evaluationTime: string;
  cancel: Cancellation;
  budget: Budget;
  steps: { left: number };
  isFieldAllowed: (tableId: number, fieldId: number) => boolean;
  isTableAllowed: (tableId: number) => boolean;
}

const startsWith = (p: readonly number[], prefix: readonly number[]) => prefix.length <= p.length && prefix.every((id, i) => p[i] === id);

/**
 * Authorize every reference of a prepared formula: its field, the tables of every occurrence on its path, and the
 * inputs of unstored calculations it reads (recursively, each calculation once). Returns the denial reason or
 * undefined.
 */
function authorize(resolver: Resolver, p: Prepared, opts: Pick<PortalFilterOptions, 'isFieldAllowed' | 'isTableAllowed'>, seen: Set<string>, contextOcc: number): string | undefined {
  const check = (ref: FieldRef): string | undefined => {
    let occ = contextOcc;
    const tables = new Set<number>();
    const ctxTable = resolver.occurrenceTable.get(contextOcc);
    if (ctxTable !== undefined) tables.add(ctxTable);
    for (const relId of ref.path) {
      const rel = resolver.relationships.get(relId);
      if (!rel) return `relationship ${relId} is unknown`;
      occ = rel.left === occ ? rel.right : rel.left;
      const t = resolver.occurrenceTable.get(occ);
      if (t === undefined) return `occurrence ${occ} is not local`;
      tables.add(t);
    }
    tables.add(ref.tableId);
    for (const t of tables) if (!opts.isTableAllowed(t)) return `table ${t} is not available to this account`;
    if (!opts.isFieldAllowed(ref.tableId, ref.fieldId)) return `field ${ref.tableId}/${ref.fieldId} is not available to this account`;
    const f = resolver.field(ref.tableId, ref.fieldId);
    if (f && f.kind === 'calculation' && !f.stored && !f.global) {
      const key = `${ref.tableId}:${ref.fieldId}`;
      if (seen.has(key)) return undefined;
      seen.add(key);
      const def = resolver.snapshot.fieldDefinitions().get(ref.tableId)?.get(ref.fieldId)?.calculation;
      if (!def) return undefined; // evaluation refuses it (calculation-definition-missing -> 501)
      const occOfCalc = def.contextOccurrenceId !== undefined && resolver.occurrenceTable.get(def.contextOccurrenceId) === ref.tableId ? def.contextOccurrenceId : ref.occurrenceId;
      const inner = prepare(resolver.snapshot, def.text, occOfCalc);
      if (inner.status !== 'supported') return undefined; // evaluation refuses it (501)
      return authorize(resolver, inner, opts, seen, occOfCalc);
    }
    return undefined;
  };
  for (const ref of p.dependencies) {
    const denied = check(ref);
    if (denied) return denied;
  }
  return undefined;
}

/**
 * A view of `base` for one portal row: navigation from the parent record into the portal occurrence (and beyond it)
 * starts from `row`; navigation from the row back to the parent occurrence gives the parent record.
 */
function rowResolver(base: Resolver, parentOcc: number, parent: NativeRecord, portalOcc: number, portalPath: readonly number[], row: NativeRecord): Resolver {
  const view = Object.create(base) as Resolver;
  const related = base.related;
  view.related = function (fromOcc, rec, targetOcc, cancel, budget, path, calc) {
    if (fromOcc === parentOcc && rec === parent && targetOcc !== parentOcc) {
      const p = path ?? base.path(fromOcc, targetOcc);
      if (startsWith(p, portalPath)) {
        const rest = p.slice(portalPath.length);
        return rest.length ? related.call(view, portalOcc, row, targetOcc, cancel, budget, rest, calc) : [row];
      }
    }
    if (fromOcc === portalOcc && rec === row && targetOcc === parentOcc) return [parent];
    return related.call(view, fromOcc, rec, targetOcc, cancel, budget, path, calc);
  };
  return view;
}

/** Boolean value of a filter result: non-zero number; empty and text that is not a number are false. */
function keepRow(v: CalcValue): boolean {
  try {
    return truthy(v);
  } catch (e) {
    if (e instanceof CalcRefusal && e.reason === 'text-to-number-conversion') return false;
    throw e;
  }
}

/** Rows of a portal kept by its filter formula (see header). */
export function evaluatePortalFilter(opts: PortalFilterOptions): PortalFilterResult {
  const { resolver, formula, parentOccurrenceId: parentOcc, portalOccurrenceId: portalOcc, parentRecord } = opts;
  if (formula.trim() === '') return { ok: true, rows: [...opts.rows] };
  let parentTable: number, portalTable: number;
  try {
    parentTable = resolver.tableOf(parentOcc);
    portalTable = resolver.tableOf(portalOcc);
  } catch (e) {
    if (e instanceof ReadError) return { ok: false, status: 501, reason: e.message };
    throw e;
  }
  // Prepare in the layout (parent) context, FileMaker's; fall back to the portal context.
  let contextOcc = parentOcc;
  let p = prepare(resolver.snapshot, formula, parentOcc);
  if (p.status !== 'supported' && portalOcc !== parentOcc) {
    const q = prepare(resolver.snapshot, formula, portalOcc);
    if (q.status === 'supported') {
      p = q;
      contextOcc = portalOcc;
    }
  }
  if (p.status !== 'supported') return { ok: false, status: 501, reason: `portal filter: ${p.reason}` };
  const prepared = p;
  const denied = authorize(resolver, prepared, opts, new Set(), contextOcc);
  if (denied) return { ok: false, status: 403, reason: `portal filter: ${denied}` };
  let portalPath: number[] = [];
  try {
    portalPath = parentOcc === portalOcc ? [] : resolver.path(parentOcc, portalOcc);
  } catch (e) {
    // No unique path: only a parent-context formula that never reaches the portal occurrence can still evaluate.
    if (!(e instanceof ReadError)) throw e;
    if (contextOcc === parentOcc && prepared.dependencies.some((d) => d.occurrenceId === portalOcc)) return { ok: false, status: 501, reason: `portal filter: ${e.message}` };
  }
  const kept: NativeRecord[] = [];
  try {
    for (const row of opts.rows) {
      opts.cancel.check();
      const view = rowResolver(resolver, parentOcc, parentRecord, portalOcc, portalPath, row);
      const inParent = contextOcc === parentOcc;
      const ctx: CalcContext = {
        resolver: view,
        occurrenceId: contextOcc,
        tableId: inParent ? parentTable : portalTable,
        record: inParent ? parentRecord : row,
        host: opts.host,
        evaluationTime: opts.evaluationTime,
        cancel: opts.cancel,
        budget: opts.budget,
        steps: opts.steps,
        active: new Set(),
        depth: 0,
      };
      // A portal row of the parent's own occurrence (self portal) is the row itself in parent context.
      if (inParent && parentOcc === portalOcc) ctx.record = row;
      if (keepRow(evaluate(ctx, prepared))) kept.push(row);
    }
  } catch (e) {
    if (e instanceof CalcRefusal) return { ok: false, status: 501, reason: `portal filter: ${e.message}` };
    if (e instanceof ReadError && e.status === 501) return { ok: false, status: 501, reason: `portal filter: ${e.message}` };
    if (e instanceof ReadError && e.status === 403) return { ok: false, status: 403, reason: `portal filter: ${e.message}` };
    throw e;
  }
  return { ok: true, rows: kept };
}

export type PortalCreateInfo =
  | { allowed: true; tableId: number; foreignKeys: Record<string, string | number | null> }
  | { allowed: false; reason: string };

const keyText = (v: NativeValue | undefined): string | null => {
  if (!v || v.t === 'null') return null;
  if (v.t === 'unparsed') return v.raw;
  return v.v;
};

/**
 * Whether a portal may create a row for `parentRecord`, and the key values the new row takes. `foreignKeys` is keyed
 * by the target field id (decimal text, as the record write API takes values); a parent key that is empty gives null.
 */
export function portalCreateInfo(snapshot: ReadSnapshot, parentOccurrenceId: number, portalOccurrenceId: number, parentRecord: NativeRecord): PortalCreateInfo {
  const resolver = resolverFor(snapshot);
  const refuse = (reason: string): PortalCreateInfo => ({ allowed: false, reason });
  if (parentOccurrenceId === portalOccurrenceId) return refuse('current-table-portal');
  const rels = [...resolver.relationships.values()].filter((r) => (r.left === parentOccurrenceId && r.right === portalOccurrenceId) || (r.right === parentOccurrenceId && r.left === portalOccurrenceId));
  if (rels.length !== 1) return refuse(rels.length ? 'ambiguous-relationship' : 'not-a-single-hop-relationship');
  let edge: RelationshipEdge;
  try {
    edge = resolver.edge(rels[0].id);
  } catch (e) {
    if (e instanceof ReadError) return refuse(e.message);
    throw e;
  }
  const forward = edge.left === parentOccurrenceId;
  if (!(forward ? edge.allowCreateRight : edge.allowCreateLeft)) return refuse('relationship-does-not-allow-creation');
  if (!edge.predicates.every((p) => p.operator === '=')) return refuse('non-equality-predicate');
  let parentTable: number, tableId: number;
  try {
    parentTable = resolver.tableOf(parentOccurrenceId);
    tableId = resolver.tableOf(portalOccurrenceId);
  } catch (e) {
    if (e instanceof ReadError) return refuse(e.message);
    throw e;
  }
  const foreignKeys: Record<string, string | number | null> = {};
  for (const p of edge.predicates) {
    const mine = forward ? p.leftFieldId : p.rightFieldId;
    const other = forward ? p.rightFieldId : p.leftFieldId;
    const target = resolver.field(tableId, other);
    if (!target) return refuse(`target key field ${tableId}/${other} is missing`);
    if (target.kind !== 'normal' || target.global || target.repetitions !== 1 || target.type === 'container' || target.type === 'unknown') return refuse(`target key field ${target.name} is not writable`);
    if (!resolver.field(parentTable, mine)) return refuse(`parent key field ${parentTable}/${mine} is missing`);
    let values: NativeValue[];
    try {
      values = resolver.matchValues(parentOccurrenceId, parentTable, mine, parentRecord, { deadline: Number.MAX_SAFE_INTEGER, check() {} }, { visits: 100_000 });
    } catch (e) {
      if (e instanceof ReadError) return refuse(e.message);
      throw e;
    }
    const key = String(other);
    const v = keyText(values[0]);
    if (key in foreignKeys && foreignKeys[key] !== v) return refuse(`target key field ${target.name} takes two different parent values`);
    foreignKeys[key] = v;
  }
  return { allowed: true, tableId, foreignKeys };
}

/**
 * Rows of a current-table portal (the portal's occurrence is the layout's own): the view's found set in found-set
 * order, optionally filtered. Ids that no longer exist are skipped.
 */
export function currentTablePortalRows(foundIds: readonly number[], resolver: Resolver, tableId: number, cancel: Cancellation, filter?: (r: NativeRecord) => boolean): NativeRecord[] {
  const out: NativeRecord[] = [];
  for (const id of foundIds) {
    cancel.check();
    const r = resolver.record(tableId, id, cancel);
    if (r && (!filter || filter(r))) out.push(r);
  }
  return out;
}
