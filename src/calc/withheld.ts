// C1b B5: read-only evaluation of an EXISTING calculation field for one record with its own persisted value withheld
// (fidelity diagnosis; contract in evals/client/README.md "B5"). Called by the `inspect/calculation/{fieldId}/evaluate`
// route and the `evaluate_stored_calculation` MCP tool only after design admission and request validation (W1).
// It accepts no formula text or replacement values, never writes and never returns the persisted target value.
//
// Withholding: the evaluator context carries the target cell; every field read goes through evaluate.ts fieldValues,
// which refuses that field on that record (any repetition, any relationship path, any cycle back to the target). A
// relationship that would match on the target field is refused before evaluation, since joins read key values
// directly. Legitimate dependencies, including other stored calculations, are ordinary inputs. There is no view
// state, so Get ( RecordNumber / FoundCount ) is refused as in any context without a found set.
import { createHash } from 'node:crypto';
import type { PresentationAccess } from '../auth/presentation-policy.ts';
import { authorize } from '../auth/authorize.ts';
import type { NativeValue } from '../native/types.ts';
import { ReadError, notFound } from '../read/errors.ts';
import { resolverFor, type Resolver } from '../read/relationships.ts';
import type { ReadRequestContext } from '../read/service.ts';
import { newBudget } from '../read/views.ts';
import { prepare, type FieldRef } from './capabilities.ts';
import { LIMITS, type CalcContext } from './context.ts';
import { CalcRefusal, evaluateField } from './evaluate.ts';

export interface WithheldRef { tableId: number; fieldId: number; recordId: number; occurrenceId?: number; repetition: number }

export interface WithheldResult {
  status: 'value' | 'unsupported' | 'error';
  reason?: string;
  value: null | { type: 'text' | 'number' | 'date' | 'time' | 'timestamp'; value: string };
  display: string | null;
  formulaDigest: string;
  dependencyIds: { tableId: number; occurrenceId: number; fieldId: number }[];
  evaluationContext: {
    tableId: number; fieldId: number; recordId: number; occurrenceId: number; repetition: number;
    generation: number; evaluationTime: string; withheld: { tableId: number; fieldId: number; recordId: number };
  };
}

/** Refusal reasons that mean the formula cannot be evaluated honestly here (as opposed to an unsupported shape). */
const ERRORS = new Set(['withheld-target-referenced', 'calculation-cycle', 'nesting-depth', 'evaluation-step-budget', 'undecodable-stored-text']);

const bad = (code: string, what: string) => new ReadError(400, code, what);

/**
 * Every reference reachable from the target formula, through unstored calculations (bounded), with the relationship
 * paths it follows. Used to authorize dependency tables and to refuse joins keyed on the withheld field.
 */
function closure(resolver: Resolver, text: string, occ: number): { refs: FieldRef[]; occs: Map<FieldRef, number> } | { refusal: string } {
  const refs: FieldRef[] = [];
  const occs = new Map<FieldRef, number>();
  const seen = new Set<string>();
  const visit = (t: string, o: number, depth: number): string | undefined => {
    if (depth > LIMITS.maxDepth) return 'nesting-depth';
    const p = prepare(resolver.snapshot, t, o);
    if (p.status !== 'supported') return p.reason;
    for (const r of p.dependencies) {
      refs.push(r);
      occs.set(r, o);
      const f = resolver.field(r.tableId, r.fieldId);
      const key = `${r.tableId}:${r.fieldId}`;
      if (f?.kind === 'calculation' && !f.stored && !f.global && !seen.has(key)) {
        seen.add(key);
        const def = resolver.snapshot.fieldDefinitions().get(r.tableId)?.get(r.fieldId)?.calculation;
        if (!def) return 'calculation-definition-missing';
        const ctxOcc = def.contextOccurrenceId !== undefined && resolver.occurrenceTable.get(def.contextOccurrenceId) === r.tableId ? def.contextOccurrenceId : r.occurrenceId;
        const why = visit(def.text, ctxOcc, depth + 1);
        if (why) return why;
      }
    }
    return undefined;
  };
  const why = visit(text, occ, 0);
  return why ? { refusal: why } : { refs, occs };
}

export function evaluateFieldWithheld(ctx: ReadRequestContext, access: PresentationAccess, ref: WithheldRef): WithheldResult {
  void access; // admission is decided by the caller; dependency reads are authorized below for the same principal
  const snapshot = ctx.snapshot;
  const resolver = resolverFor(snapshot);
  const cat = snapshot.catalog();
  const table = cat.tables.find((t) => t.id === ref.tableId);
  if (!table) throw notFound('No such table');
  const field = table.fields.find((f) => f.id === ref.fieldId);
  if (!field) throw notFound('No such field');
  const def = snapshot.fieldDefinitions().get(ref.tableId)?.get(ref.fieldId)?.calculation;
  if (field.kind !== 'calculation' || !def) throw bad('not-a-calculation', 'The field is not a calculation');
  if (!Number.isSafeInteger(ref.repetition) || ref.repetition < 1 || ref.repetition > Math.max(1, field.repetitions)) throw bad('repetition-out-of-range', 'repetition is outside the field\'s repetitions');
  const local = (o: number | undefined) => o !== undefined && resolver.occurrenceTable.get(o) === ref.tableId;
  if (ref.occurrenceId !== undefined) {
    if (!cat.occurrences.some((o) => o.id === ref.occurrenceId)) throw notFound('No such occurrence');
    if (!local(ref.occurrenceId)) throw bad('invalid-request', 'occurrenceId must be a local occurrence of tableId');
  }
  ctx.cancellation.check();
  const rec = resolver.record(ref.tableId, ref.recordId, ctx.cancellation);
  if (!rec) throw notFound('No such record');

  // The calculation's own context occurrence when it is a local occurrence of the table; otherwise the requested one,
  // else the table's first local occurrence (a formula without field references does not depend on it).
  const firstLocal = cat.occurrences.filter((o) => o.local && o.tableId === ref.tableId).map((o) => o.id).sort((a, b) => a - b)[0];
  const occurrenceId = local(def.contextOccurrenceId) ? def.contextOccurrenceId! : ref.occurrenceId ?? firstLocal;
  if (occurrenceId === undefined) throw notFound('No local occurrence of this table');
  const evaluationTime = new Date().toISOString();
  const withheld = { tableId: ref.tableId, fieldId: ref.fieldId, recordId: ref.recordId };
  const digest = 'sha256:' + createHash('sha256').update(def.text, 'utf8').digest('hex');
  const top = prepare(snapshot, def.text, occurrenceId);
  const dependencyIds = top.status === 'supported'
    ? [...new Map(top.dependencies.map((d) => [`${d.tableId}:${d.occurrenceId}:${d.fieldId}`, { tableId: d.tableId, occurrenceId: d.occurrenceId, fieldId: d.fieldId }])).values()]
    : [];
  const base = {
    formulaDigest: digest, dependencyIds,
    evaluationContext: { tableId: ref.tableId, fieldId: ref.fieldId, recordId: ref.recordId, occurrenceId, repetition: ref.repetition, generation: snapshot.generation.seq, evaluationTime, withheld },
  };
  const refuse = (reason: string): WithheldResult => ({ status: ERRORS.has(reason) ? 'error' : 'unsupported', reason, value: null, display: null, ...base });

  if (field.repetitions > 1) return refuse('repeating-calculation-not-supported');
  const c = closure(resolver, def.text, occurrenceId);
  if ('refusal' in c) return refuse(c.refusal);
  // Dependency access before evaluation: every table read and every table on a relationship path.
  const tables = new Set<number>([ref.tableId]);
  const rels = new Set<number>();
  for (const r of c.refs) {
    tables.add(r.tableId);
    for (const id of r.path) rels.add(id);
  }
  for (const id of rels) {
    const rel = cat.relationships.find((x) => x.id === id);
    if (!rel) return refuse('relationship-path-not-supported');
    const lt = resolver.occurrenceTable.get(rel.leftOccurrenceId), rt = resolver.occurrenceTable.get(rel.rightOccurrenceId);
    if (lt !== undefined) tables.add(lt);
    if (rt !== undefined) tables.add(rt);
    // A join keyed on the withheld field would read its stored value directly.
    if (rel.predicates.some((p) => (lt === ref.tableId && p.leftFieldId === ref.fieldId) || (rt === ref.tableId && p.rightFieldId === ref.fieldId))) return refuse('withheld-target-referenced');
  }
  for (const t of tables) {
    if (authorize(ctx.principal, 'read', { database: snapshot.database, tableId: t }).effect !== 'allow') return refuse('dependency-denied');
  }

  const set = snapshot.security().privilegeSets?.child(ctx.principal.privilegeSetId);
  const cctx: CalcContext = {
    resolver, occurrenceId, tableId: ref.tableId, record: rec, host: { accountPrivilegeSetName: set?.name ?? '', windowMode: 0 },
    withheld, evaluationTime, cancel: ctx.cancellation, budget: newBudget(), steps: { left: LIMITS.stepsPerRequest }, active: new Set(), depth: 0,
  };
  let v: NativeValue;
  try {
    v = evaluateField(cctx, occurrenceId, ref.tableId, ref.fieldId, rec);
  } catch (e) {
    if (e instanceof CalcRefusal) return refuse(e.reason);
    if (e instanceof ReadError && e.status === 501) return refuse(e.code.replace(/^unsupported:/, ''));
    if (e instanceof ReadError && e.status === 403) return refuse('dependency-denied');
    throw e; // cancellation (deadline), resource limits (429) and internal errors propagate
  }
  switch (v.t) {
    case 'null': return { status: 'value', value: null, display: '', ...base };
    case 'text': case 'number': return { status: 'value', value: { type: v.t, value: v.v }, display: v.v, ...base };
    case 'date': case 'time': case 'timestamp': return { status: 'value', value: { type: v.t, value: v.v }, display: null, ...base };
    default: return refuse('result-type-not-supported');
  }
}
