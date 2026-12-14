// Selective per-table, per-field, and record-calculation privilege enforcement (S3).
// Single authority shared across OData metadata/read/query/write, Client API/read/write, and transact().
import { prepare, type Prepared } from '../calc/capabilities.ts';
import { LIMITS, type CalcContext } from '../calc/context.ts';
import { CalcRefusal, evaluate, truthy } from '../calc/evaluate.ts';
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';
import { cancellation, type Cancellation, type NativeRecord } from '../native/types.ts';
import { Resolver } from '../read/relationships.ts';
import type { Principal } from './accounts.ts';
import { recordProfile, type FieldAccess, type Profile, type RecordOpAccess, type TablePolicy } from './policy.ts';

const ALL_RECORDS_TABLE: TablePolicy = Object.freeze({
  create: 'yes',
  view: Object.freeze({ kind: 'yes' }),
  edit: Object.freeze({ kind: 'yes' }),
  delete: Object.freeze({ kind: 'yes' }),
  defaultField: 'modifiable',
  fields: Object.freeze({}),
  raw: '5503',
});

const VIEW_RECORDS_TABLE: TablePolicy = Object.freeze({
  create: 'no',
  view: Object.freeze({ kind: 'yes' }),
  edit: Object.freeze({ kind: 'no' }),
  delete: Object.freeze({ kind: 'no' }),
  defaultField: 'viewable',
  fields: Object.freeze({}),
  raw: '1003',
});

/** Resolve the effective TablePolicy for `tableId` from an admitted Profile. */
export function tablePolicyOf(profile: Exclude<Profile, { kind: 'unsupported' }>, tableId: number): TablePolicy {
  if (profile.kind === 'all-records') return ALL_RECORDS_TABLE;
  if (profile.kind === 'view-records') return VIEW_RECORDS_TABLE;
  return profile.tables[String(tableId)] ?? profile.defaultTable;
}

/** Resolve the effective TablePolicy directly from snapshot raw bytes (re-verified, never trusts caller-only state). */
export function liveTablePolicy(snapshot: Snapshot, principal: Principal, tableId: number): TablePolicy | { unsupported: true; reason: string } {
  const sec = snapshot.security();
  const set = sec.privilegeSets?.child(principal.privilegeSetId);
  const prof = recordProfile(set, snapshot);
  if (prof.kind === 'unsupported') return { unsupported: true, reason: prof.reason };
  return tablePolicyOf(prof, tableId);
}

/** Effective field access for `fieldId` under `tp`. */
export function fieldAccessOf(tp: TablePolicy, fieldId: number): FieldAccess {
  if (tp.view.kind === 'no' && tp.create === 'no' && tp.edit.kind === 'no' && tp.delete.kind === 'no') {
    return 'no-access';
  }
  return tp.fields[String(fieldId)] ?? tp.defaultField;
}

/** Whether a field is readable (viewable or modifiable) when the table itself is viewable. */
export function isFieldReadable(tp: TablePolicy, fieldId: number): boolean {
  if (tp.view.kind === 'no' || tp.view.kind === 'unsupported-calc') return false;
  return fieldAccessOf(tp, fieldId) !== 'no-access';
}

/** Whether a field is modifiable (write-capable) for create/update. */
export function isFieldModifiable(tp: TablePolicy, fieldId: number): boolean {
  return fieldAccessOf(tp, fieldId) === 'modifiable';
}

/** Check whether a table's record-operation access has a statically supported calc (or unconditional yes/no). */
export function prepareOpCalc(
  snapshot: Snapshot,
  op: RecordOpAccess,
): { kind: 'no' } | { kind: 'yes' } | { kind: 'calc'; prepared: Prepared; contextOccurrenceId: number } | { kind: 'unsupported'; reason: string } {
  if (op.kind === 'no') return { kind: 'no' };
  if (op.kind === 'yes') return { kind: 'yes' };
  if (op.kind === 'unsupported-calc') return { kind: 'unsupported', reason: op.reason };
  const prep = prepare(snapshot, op.calc.formula, op.calc.contextOccurrenceId, { allowPolicyExtras: true });
  if (prep.status !== 'supported') return { kind: 'unsupported', reason: prep.reason };
  return { kind: 'calc', prepared: prep, contextOccurrenceId: op.calc.contextOccurrenceId };
}

export type RecordAccessResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly unsupported?: true };

const resolverCache = new WeakMap<Snapshot, Resolver>();
function resolverFor(snapshot: Snapshot): Resolver {
  let r = resolverCache.get(snapshot);
  if (!r) {
    r = new Resolver(snapshot);
    resolverCache.set(snapshot, r);
  }
  return r;
}

function resolveAccountIdentity(snapshot: Snapshot, principal: Principal): { accountName: string; privilegeSetName: string } {
  const sec = snapshot.security();
  const accountName = principal.accountName ?? sec.accounts?.child(principal.accountId)?.name ?? '';
  const privilegeSetName = principal.privilegeSetName ?? sec.privilegeSets?.child(principal.privilegeSetId)?.name ?? '';
  return { accountName, privilegeSetName };
}

/**
 * Evaluate per-record view/edit/delete access in the principal's exact account/session context.
 * - Statically unsupported policy expressions return `{ allowed: false, unsupported: true }` (fail closed).
 * - Runtime calculation errors (e.g. division by zero) evaluate to `{ allowed: false }` (record denied, matching FileMaker).
 * - Dependency fields are read directly from the native record (system read access), even when the user cannot view them.
 */
export function evaluateRecordAccess(
  snapshot: Snapshot,
  principal: Principal,
  tableId: number,
  op: 'view' | 'edit' | 'delete',
  record: NativeRecord,
  cancel?: Cancellation,
): RecordAccessResult {
  const tp = liveTablePolicy(snapshot, principal, tableId);
  if ('unsupported' in tp) return { allowed: false, reason: `unsupported-policy:${tp.reason}`, unsupported: true };
  const opAccess = op === 'view' ? tp.view : op === 'edit' ? tp.edit : tp.delete;
  const prep = prepareOpCalc(snapshot, opAccess);
  if (prep.kind === 'no') return { allowed: false, reason: `table-${op}-denied` };
  if (prep.kind === 'yes') return { allowed: true };
  if (prep.kind === 'unsupported') return { allowed: false, reason: `unsupported-policy-calc:${prep.reason}`, unsupported: true };

  const { accountName, privilegeSetName } = resolveAccountIdentity(snapshot, principal);
  const ctx: CalcContext = {
    resolver: resolverFor(snapshot),
    occurrenceId: prep.contextOccurrenceId,
    tableId,
    record,
    host: {
      accountName,
      accountPrivilegeSetName: privilegeSetName,
      windowMode: 0,
    },
    evaluationTime: new Date().toISOString(),
    cancel: cancel ?? cancellation(30_000),
    budget: { left: 100_000 },
    steps: { left: LIMITS.stepsPerRequest },
    active: new Set<string>(),
    depth: 0,
  };
  try {
    const val = evaluate(ctx, prep.prepared);
    return truthy(val) ? { allowed: true } : { allowed: false, reason: `record-${op}-calc-false` };
  } catch (e) {
    if (e instanceof CalcRefusal) {
      // Static unsupported features are caught by prepare(); runtime data errors (e.g. division-by-zero) evaluate false.
      return { allowed: false, reason: `record-${op}-calc-error:${e.reason}` };
    }
    return { allowed: false, reason: `record-${op}-calc-failed`, unsupported: true };
  }
}

/**
 * Create a fast per-request record visibility predicate for a principal, or undefined when the principal
 * has unconditional view access across all tables (zero overhead for S1/S2 unconditional profiles).
 */
export function makeRecordViewFilter(
  snapshot: Snapshot,
  principal: Principal,
  cancel: Cancellation,
): ((tableId: number, record: NativeRecord) => boolean) | undefined {
  if (principal.profile.kind !== 'custom') return undefined;
  const prepCache = new Map<number, ReturnType<typeof prepareOpCalc>>();
  const { accountName, privilegeSetName } = resolveAccountIdentity(snapshot, principal);
  const resolver = resolverFor(snapshot);
  const evalTime = new Date().toISOString();

  return (tableId: number, record: NativeRecord): boolean => {
    let prep = prepCache.get(tableId);
    if (!prep) {
      const tp = tablePolicyOf(principal.profile, tableId);
      prep = prepareOpCalc(snapshot, tp.view);
      prepCache.set(tableId, prep);
    }
    if (prep.kind === 'yes') return true;
    if (prep.kind !== 'calc') return false;
    const ctx: CalcContext = {
      resolver,
      occurrenceId: prep.contextOccurrenceId,
      tableId,
      record,
      host: {
        accountName,
        accountPrivilegeSetName: privilegeSetName,
        windowMode: 0,
      },
      evaluationTime: evalTime,
      cancel,
      budget: { left: 100_000 },
      steps: { left: LIMITS.stepsPerRequest },
      active: new Set<string>(),
      depth: 0,
    };
    try {
      return truthy(evaluate(ctx, prep.prepared));
    } catch {
      return false;
    }
  };
}

export interface WriteFieldAndRecordAuth {
  readonly allowed: boolean;
  readonly category?: 'auth-denied' | 'evidence-refusal';
  readonly code?: string;
  readonly fieldId?: number;
}

/**
 * Enforce selective table, field, and record-calculation write privileges under the exclusive write lock
 * (called inside transact() before planWrite()). Zero-TOCTOU guarantee across OData and Client API/MCP.
 */
export function authorizeWriteDetails(
  snapshot: Snapshot,
  principal: Principal,
  op: { kind: 'insert'; tableId: number; values: Record<string, string | null> } | { kind: 'update'; tableId: number; recordId: number; set: Record<string, string | null> } | { kind: 'delete'; tableId: number; recordId: number },
): WriteFieldAndRecordAuth {
  const tp = liveTablePolicy(snapshot, principal, op.tableId);
  if ('unsupported' in tp) {
    return { allowed: false, category: 'evidence-refusal', code: `unsupported-write-policy:${tp.reason}` };
  }

  if (op.kind === 'insert') {
    if (tp.create !== 'yes') {
      return { allowed: false, category: 'auth-denied', code: 'table-create-denied' };
    }
    for (const rawFid of Object.keys(op.values)) {
      const fid = Number(rawFid);
      if (!Number.isInteger(fid) || fid <= 0) continue;
      const fa = fieldAccessOf(tp, fid);
      if (fa === 'no-access') {
        return { allowed: false, category: 'auth-denied', code: 'field-no-access', fieldId: fid };
      }
      if (fa !== 'modifiable') {
        return { allowed: false, category: 'auth-denied', code: 'field-not-modifiable', fieldId: fid };
      }
    }
    return { allowed: true };
  }

  if (op.kind === 'update') {
    const prep = prepareOpCalc(snapshot, tp.edit);
    if (prep.kind === 'no') {
      return { allowed: false, category: 'auth-denied', code: 'table-edit-denied' };
    }
    if (prep.kind === 'unsupported') {
      return { allowed: false, category: 'evidence-refusal', code: `unsupported-policy-calc:${prep.reason}` };
    }
    for (const rawFid of Object.keys(op.set)) {
      const fid = Number(rawFid);
      if (!Number.isInteger(fid) || fid <= 0) continue;
      const fa = fieldAccessOf(tp, fid);
      if (fa === 'no-access') {
        return { allowed: false, category: 'auth-denied', code: 'field-no-access', fieldId: fid };
      }
      if (fa !== 'modifiable') {
        return { allowed: false, category: 'auth-denied', code: 'field-not-modifiable', fieldId: fid };
      }
    }
    if (prep.kind === 'calc') {
      const cancel = cancellation(30_000);
      const rec = snapshot.record(op.tableId, op.recordId, cancel);
      if (!rec) return { allowed: true }; // Let planWrite emit standard record-not-found / version-conflict
      const check = evaluateRecordAccess(snapshot, principal, op.tableId, 'edit', rec, cancel);
      if (!check.allowed) {
        return {
          allowed: false,
          category: check.unsupported ? 'evidence-refusal' : 'auth-denied',
          code: check.reason,
        };
      }
    }
    return { allowed: true };
  }

  // delete
  const prep = prepareOpCalc(snapshot, tp.delete);
  if (prep.kind === 'no') {
    return { allowed: false, category: 'auth-denied', code: 'table-delete-denied' };
  }
  if (prep.kind === 'unsupported') {
    return { allowed: false, category: 'evidence-refusal', code: `unsupported-policy-calc:${prep.reason}` };
  }
  if (prep.kind === 'calc') {
    const cancel = cancellation(30_000);
    const rec = snapshot.record(op.tableId, op.recordId, cancel);
    if (!rec) return { allowed: true };
    const check = evaluateRecordAccess(snapshot, principal, op.tableId, 'delete', rec, cancel);
    if (!check.allowed) {
      return {
        allowed: false,
        category: check.unsupported ? 'evidence-refusal' : 'auth-denied',
        code: check.reason,
      };
    }
  }
  return { allowed: true };
}
