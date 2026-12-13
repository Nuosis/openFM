// Native record create/update/delete service shared by /api/client/v1 (browser) and /mcp (agent tools) (WO-2 / C1c).
// Every mutation goes through the exact same Host + transact() durable native pipeline as OData writes, enforces
// per-file native write authorization (all-records 5503 + native fmwebdirect/fmapp, never dev overrides),
// advances only the committing session binding's generation/scope on success, and reads back committed values
// directly from the newly published native snapshot.
import { randomUUID } from 'node:crypto';
import { authorizeWritePolicy, type WriteOperation } from '../auth/authorize.ts';
import { presentationAccess } from '../auth/presentation-policy.ts';
import { evaluateRecordAccess, isFieldReadable, tablePolicyOf } from '../auth/record-policy.ts';
import { newScope, type Binding } from '../auth/sessions.ts';
import { lookupCommittedReceipt, transact, type CommitReceipt, type TransactFailure } from '../native/transaction.ts';
import { TX_ID_RE } from '../native/recover.ts';
import type { CatalogField, CatalogTable, Cancellation, NativeRecord } from '../native/types.ts';
import { canonicalDecimal } from '../native/values.ts';
import type { ExpectedVersion, WriteOperationRequest } from '../native/write-plan.ts';
import { ClientError, denied, invalid, notFound, readOnly, stale, unsupported } from './errors.ts';
import type { Shared } from './router.ts';

export interface ClientWriteContext {
  requestId: string;
  db?: string;
  account?: string;
  generation?: number;
}

export interface ClientWriteResult {
  readonly recordId: number;
  readonly modId: number | null;
  readonly tableId: number;
  readonly generation: number;
  readonly transactionId: string;
  readonly replayed: boolean;
  readonly deleted?: true;
  readonly values?: Record<string, string | number | null>;
}

const PLAIN_NUMBER_RE = /^-?(?:\d+(?:\.\d+)?)$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 4000 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function formatNativeTimestamp(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:(Z)|([+-])(\d{2}):(\d{2}))?$/.exec(iso);
  if (!m) throw invalid('Timestamp must be ISO YYYY-MM-DDTHH:MM:SSZ');
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const hour = Number(m[4]), minute = Number(m[5]), second = Number(m[6]);
  const frac = m[7] ?? '';
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    throw invalid('Invalid timestamp value');
  }
  if (m[9] !== undefined && (Number(m[10]) !== 0 || Number(m[11]) !== 0)) {
    throw unsupported('timestamp-offset', 'Non-UTC timestamp offsets are not supported for writes');
  }
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${m[1]}-${m[2]}-${m[3]} ${h12}:${m[5]}:${m[6]}${frac} ${ampm}`;
}

function mapClientFields(
  rawValues: unknown,
  table: CatalogTable,
  mode: 'create' | 'update',
): Record<string, string | null> {
  if (!rawValues || typeof rawValues !== 'object' || Array.isArray(rawValues)) {
    throw invalid('values must be a JSON object mapping field ids or names to values');
  }
  const entries = Object.entries(rawValues as Record<string, unknown>);
  if (mode === 'update' && entries.length === 0) {
    throw invalid('update requires at least one field in values');
  }
  const byId = new Map<number, CatalogField>();
  const byName = new Map<string, CatalogField>();
  for (const f of table.fields) {
    byId.set(f.id, f);
    byName.set(f.name, f);
  }
  const out: Record<string, string | null> = Object.create(null);
  for (const [k, raw] of entries) {
    let field: CatalogField | undefined;
    if (/^[1-9]\d{0,8}$/.test(k)) field = byId.get(Number(k)) ?? byName.get(k);
    else field = byName.get(k);
    if (!field) throw invalid(`Unknown field '${k}' in table ${table.name}`);
    if (field.kind === 'calculation') throw new ClientError(400, 'field-not-writable', `Field '${field.name}' is a calculation and cannot be written`);
    if (field.kind !== 'normal' || field.global) throw unsupported('field-write', `Field '${field.name}' is not writable (${field.kind}${field.global ? '/global' : ''})`);
    if (field.repetitions > 1) throw unsupported('repeating-field', `Repeating field '${field.name}' is not supported for writes`);
    if (field.type === 'container') throw unsupported('container-field', `Container field '${field.name}' is not supported for writes`);

    const fieldKey = String(field.id);
    if (Object.prototype.hasOwnProperty.call(out, fieldKey)) {
      throw invalid(`Duplicate field '${field.name}' in values`);
    }
    if (raw === null) {
      out[fieldKey] = null;
      continue;
    }
    switch (field.type) {
      case 'text':
        if (typeof raw !== 'string') throw invalid(`Field '${field.name}' expects a string or null`);
        out[fieldKey] = raw;
        break;
      case 'number': {
        let s: string;
        if (typeof raw === 'number') {
          if (!Number.isFinite(raw)) throw invalid(`Field '${field.name}' expects a finite number`);
          s = String(raw);
        } else if (typeof raw === 'string') {
          s = raw.trim();
          if (s === '') {
            out[fieldKey] = null;
            break;
          }
        } else {
          throw invalid(`Field '${field.name}' expects a number, decimal string, or null`);
        }
        const canon = canonicalDecimal(s);
        if (canon === undefined) throw invalid(`Field '${field.name}' has an invalid numeric value`);
        out[fieldKey] = PLAIN_NUMBER_RE.test(s) ? s : canon;
        break;
      }
      case 'date': {
        if (typeof raw !== 'string') throw invalid(`Field '${field.name}' expects an ISO date string (YYYY-MM-DD) or null`);
        if (raw === '') { out[fieldKey] = null; break; }
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
        if (!m || !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
          throw invalid(`Field '${field.name}' expects a valid ISO date (YYYY-MM-DD)`);
        }
        out[fieldKey] = raw;
        break;
      }
      case 'time': {
        if (typeof raw !== 'string') throw invalid(`Field '${field.name}' expects an ISO time string (HH:MM:SS) or null`);
        if (raw === '') { out[fieldKey] = null; break; }
        const m = /^(\d{2}):(\d{2}):(\d{2})(\.\d+)?$/.exec(raw);
        if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3]) > 59) {
          throw invalid(`Field '${field.name}' expects a valid time (HH:MM:SS)`);
        }
        out[fieldKey] = raw;
        break;
      }
      case 'timestamp': {
        if (typeof raw !== 'string') throw invalid(`Field '${field.name}' expects an ISO timestamp string or null`);
        if (raw === '') { out[fieldKey] = null; break; }
        out[fieldKey] = formatNativeTimestamp(raw);
        break;
      }
      default:
        throw unsupported('field-type', `Field '${field.name}' of type '${field.type}' is not supported for writes`);
    }
  }
  return out;
}

function mapFailure(f: TransactFailure, txId: string): ClientError {
  switch (f.category) {
    case 'auth-denied':
      if (f.code === 'stale-generation') return stale('The file changed before this write could commit; reload and retry');
      return denied(`Write denied (${f.code})`);
    case 'validation-rejected':
      if (f.code === 'caller-cannot-supply-calculated-field' || f.code === 'field-prohibit-modification') {
        return new ClientError(400, 'field-not-writable', `Field is not writable (${f.code})`);
      }
      if (f.code === 'validation-required-empty') return new ClientError(400, 'validation-required', 'A required field cannot be empty');
      if (f.code === 'validation-unique-duplicate') return new ClientError(400, 'validation-unique', 'Value must be unique');
      return new ClientError(400, 'validation-failed', `Validation rejected (${f.code})`);
    case 'version-conflict':
      if (f.code === 'record-not-found') return notFound('Record not found');
      return new ClientError(409, 'record-version-conflict', `Record was modified concurrently (${f.code})`);
    case 'conflict':
      return new ClientError(409, 'transaction-conflict', `Transaction conflict (${f.code})`);
    case 'evidence-refusal':
    case 'write-gate-closed':
      if (f.code === 'caller-cannot-override-autoenter-serial') {
        return new ClientError(400, 'field-not-writable', 'Auto-enter serial field cannot be overridden');
      }
      return unsupported('write-profile', `Write not supported for this field or table (${f.code})`);
    case 'host-unavailable':
      if (f.code === 'cancelled') return new ClientError(503, 'cancelled', 'Request stopped');
      return new ClientError(503, 'file-unavailable', `File unavailable (${f.code})`);
    case 'stage-failed':
    case 'commit-failed':
      return new ClientError(503, 'commit-failed', `Transaction failed before publication (${f.code})`);
    case 'candidate-build-failed':
      return unsupported('write-build', `Candidate build refused (${f.code})`);
    case 'commit-uncertain':
      return new ClientError(503, 'commit-uncertain', `Transaction outcome is uncertain; retry with transactionId ${txId}`);
    default:
      return new ClientError(500, 'internal', `Write failed (${f.code})`);
  }
}

function readCommittedValues(table: CatalogTable, rec: NativeRecord, principal: Binding['principal']): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  const tp = tablePolicyOf(principal.profile, table.id);
  for (const f of table.fields) {
    if (!f.read.supported || f.repetitions > 1 || f.global) continue;
    if (!isFieldReadable(tp, f.id)) continue;
    const v = rec.values.get(f.id)?.[0];
    if (!v || v.t === 'null') out[f.name] = null;
    else if (v.t === 'number') {
      const n = Number(v.v);
      out[f.name] = Number.isSafeInteger(n) || String(n) === v.v ? n : v.v;
    } else if (v.t === 'text' || v.t === 'date' || v.t === 'time') {
      out[f.name] = v.v;
    } else if (v.t === 'timestamp') {
      out[f.name] = v.v.endsWith('Z') ? v.v : `${v.v}Z`;
    }
  }
  return out;
}

function parseIntParam(v: unknown, label: string, min = 1): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < min) throw invalid(`${label} must be an integer >= ${min}`);
  return n;
}

function parseOptionalTxId(raw: unknown): { txId: string; clientSupplied: boolean } {
  if (raw === undefined || raw === null || raw === '') return { txId: randomUUID(), clientSupplied: false };
  if (typeof raw !== 'string' || !TX_ID_RE.test(raw)) throw invalid('Invalid transactionId format');
  return { txId: raw, clientSupplied: true };
}

function advanceBindingAfterCommit(
  s: Shared,
  binding: Binding,
  receipt: CommitReceipt,
  op: WriteOperation,
  tableId: number,
  cancel: Cancellation,
  drop: () => void,
): { table?: CatalogTable; record?: NativeRecord; nextGen: number } {
  const nextLease = s.host.acquire(binding.database);
  try {
    const nextSnap = nextLease.snapshot;
    const updatedPrincipal = { ...binding.principal, generation: nextSnap.generation.seq };
    // Re-verify policy and presentation access on the new generation before advancing the binding.
    const auth = authorizeWritePolicy(nextSnap, updatedPrincipal, op, tableId);
    const pres = presentationAccess(nextSnap, updatedPrincipal);
    if (auth.effect !== 'allow' || !pres.ok) {
      drop();
      throw stale('Permissions changed on the new generation; sign in again');
    }
    const oldScope = binding.scope;
    binding.generation = nextSnap.generation.seq;
    binding.principal = updatedPrincipal;
    binding.scope = newScope();
    s.ops.discardScope(oldScope);

    const table = nextSnap.catalog().tables.find((t) => t.id === tableId);
    let record = op === 'delete' ? undefined : nextSnap.record(tableId, receipt.recordId, cancel);
    if (record && updatedPrincipal.profile.kind === 'custom') {
      const canSee = evaluateRecordAccess(nextSnap, updatedPrincipal, tableId, 'view', record, cancel);
      if (!canSee.allowed) record = undefined;
    }
    return { table, record, nextGen: nextSnap.generation.seq };
  } finally {
    nextLease.release();
  }
}

export async function executeClientWrite(
  s: Shared,
  binding: Binding,
  op: WriteOperation,
  body: Record<string, unknown>,
  ctx: ClientWriteContext,
  cancel: Cancellation,
  drop: () => void,
  pathRecordId?: number,
): Promise<ClientWriteResult> {
  if (s.config.readOnly === true || s.host.config(binding.database)?.readOnly === true) {
    throw readOnly();
  }
  const tableId = parseIntParam(body.tableId, 'tableId', 1);
  const recordId = op === 'create' ? undefined : parseIntParam(pathRecordId ?? body.recordId, 'recordId', 1);
  const expectedModId =
    op === 'create'
      ? undefined
      : body.expectedModId !== undefined
        ? parseIntParam(body.expectedModId, 'expectedModId', 0)
        : undefined;
  const { txId, clientSupplied } = parseOptionalTxId(body.transactionId);
  const requestKey = op === 'create' ? `client:t:${tableId}:insert` : `client:t:${tableId}:rid:${recordId}`;

  ctx.db = binding.dbId;
  ctx.account = s.logs.id('account', binding.database.toLowerCase(), binding.principal.accountId);

  let operation: WriteOperationRequest;
  let expectedVersion: ExpectedVersion;
  let table: CatalogTable;
  let mappedFields: Record<string, string | null> | undefined;

  const lease = s.host.acquire(binding.database);
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      lease.release();
    }
  };
  try {
    const snap = lease.snapshot;
    ctx.generation = snap.generation.seq;
    if (snap.generation.seq !== binding.generation) {
      drop();
      throw stale();
    }
    const auth = authorizeWritePolicy(snap, binding.principal, op, tableId);
    s.logs.audit({
      requestId: ctx.requestId,
      db: ctx.db,
      account: ctx.account,
      stage: 'authorize',
      decision: auth.effect === 'allow' ? 'allow' : 'deny',
      reason: auth.effect === 'allow' ? `client-${op}` : auth.reason,
      operation: op,
      table: s.logs.id('db', binding.database.toLowerCase(), 'table', tableId).replace(/^db_/, 'tbl_'),
      generation: ctx.generation,
    });
    if (auth.effect !== 'allow') {
      throw denied(auth.effect === 'deny' ? 'This account does not have write permission' : `Write policy not supported (${auth.reason})`);
    }
    const foundTable = snap.catalog().tables.find((t) => t.id === tableId);
    if (!foundTable) throw notFound(`Table ${tableId} not found`);
    table = foundTable;
    if (op !== 'delete') {
      mappedFields = mapClientFields(body.values, table, op === 'create' ? 'create' : 'update');
    }

    // Check committed receipt first when client supplied a transactionId (consistent with OData B1/B2).
    if (clientSupplied) {
      releaseOnce();
      const prior = await lookupCommittedReceipt(s.host, binding.database, binding.principal, op, tableId, txId);
      if (prior) {
        const wantOp = op === 'create' ? 'insert' : op === 'update' ? 'update' : 'delete';
        if (prior.operation !== wantOp || prior.tableId !== tableId) {
          throw new ClientError(409, 'transaction-conflict', 'Transaction ID was already committed with a different operation or table');
        }
        if (expectedModId !== undefined && prior.expectedRecordModId !== null && expectedModId !== prior.expectedRecordModId) {
          throw new ClientError(409, 'transaction-conflict', 'Transaction ID was already committed with a different expectedModId');
        }
        const replayOp: WriteOperationRequest =
          op === 'create'
            ? { kind: 'insert', tableId, values: mappedFields! }
            : op === 'delete'
              ? { kind: 'delete', tableId, recordId: prior.recordId }
              : { kind: 'update', tableId, recordId: prior.recordId, set: mappedFields! };
        const replayExpected: ExpectedVersion = {
          generation: prior.previousGeneration,
          sourceSha256: prior.previousSha256,
          ...(prior.expectedRecordModId !== null ? { recordModId: prior.expectedRecordModId } : {}),
        };
        const replayRes = await transact(s.host, binding.database, binding.principal, replayExpected, [replayOp], {
          transactionId: txId,
          allowSplit: op !== 'delete',
          reconcileByReceiptVersion: true,
          requestKey,
        });
        if (!replayRes.ok) throw mapFailure(replayRes, txId);
        const post = advanceBindingAfterCommit(s, binding, replayRes, op, tableId, cancel, drop);
        ctx.generation = post.nextGen;
        return {
          recordId: replayRes.recordId,
          modId: post.record?.modId ?? replayRes.nextRecordModId,
          tableId,
          generation: post.nextGen,
          transactionId: replayRes.transactionId,
          replayed: true,
          ...(op === 'delete' ? { deleted: true as const } : { values: post.table && post.record ? readCommittedValues(post.table, post.record, binding.principal) : undefined }),
        };
      }
      // Not previously committed: re-acquire lease for current snapshot validation.
      const fresh = s.host.acquire(binding.database);
      try {
        const freshSnap = fresh.snapshot;
        if (freshSnap.generation.seq !== binding.generation) {
          drop();
          throw stale();
        }
        if (op === 'create') {
          operation = { kind: 'insert', tableId, values: mappedFields! };
          expectedVersion = { generation: freshSnap.generation.seq, sourceSha256: freshSnap.generation.sha256 };
        } else {
          const rec = freshSnap.record(tableId, recordId!, cancel);
          if (!rec) throw notFound(`Record ${recordId} not found`);
          const curMod = rec.modId ?? 0;
          if (expectedModId !== undefined && expectedModId !== curMod) {
            throw new ClientError(409, 'record-version-conflict', `Expected modId ${expectedModId} does not match current ${curMod}`);
          }
          expectedVersion = { generation: freshSnap.generation.seq, sourceSha256: freshSnap.generation.sha256, recordModId: curMod };
          operation = op === 'delete' ? { kind: 'delete', tableId, recordId: rec.id } : { kind: 'update', tableId, recordId: rec.id, set: mappedFields! };
        }
      } finally {
        fresh.release();
      }
    } else {
      if (op === 'create') {
        operation = { kind: 'insert', tableId, values: mappedFields! };
        expectedVersion = { generation: snap.generation.seq, sourceSha256: snap.generation.sha256 };
      } else {
        const rec = snap.record(tableId, recordId!, cancel);
        if (!rec) throw notFound(`Record ${recordId} not found`);
        const curMod = rec.modId ?? 0;
        if (expectedModId !== undefined && expectedModId !== curMod) {
          throw new ClientError(409, 'record-version-conflict', `Expected modId ${expectedModId} does not match current ${curMod}`);
        }
        expectedVersion = { generation: snap.generation.seq, sourceSha256: snap.generation.sha256, recordModId: curMod };
        operation = op === 'delete' ? { kind: 'delete', tableId, recordId: rec.id } : { kind: 'update', tableId, recordId: rec.id, set: mappedFields! };
      }
    }
  } finally {
    releaseOnce();
  }

  const res = await transact(s.host, binding.database, binding.principal, expectedVersion, [operation], {
    transactionId: txId,
    allowSplit: op !== 'delete',
    requestKey,
    ...(clientSupplied ? { reconcileByReceiptVersion: true } : {}),
  });

  if (!res.ok) {
    s.logs.audit({
      requestId: ctx.requestId,
      db: ctx.db,
      account: ctx.account,
      stage: 'commit',
      decision: 'deny',
      reason: `${res.category}:${res.code}`,
      operation: op,
      table: s.logs.id('db', binding.database.toLowerCase(), 'table', tableId).replace(/^db_/, 'tbl_'),
      generation: ctx.generation,
    });
    throw mapFailure(res, txId);
  }

  const post = advanceBindingAfterCommit(s, binding, res, op, tableId, cancel, drop);
  ctx.generation = post.nextGen;
  s.logs.audit({
    requestId: ctx.requestId,
    db: ctx.db,
    account: ctx.account,
    stage: 'commit',
    decision: 'allow',
    reason: res.replayed ? 'committed-replayed' : 'committed',
    operation: op,
    table: s.logs.id('db', binding.database.toLowerCase(), 'table', tableId).replace(/^db_/, 'tbl_'),
    generation: post.nextGen,
  });

  return {
    recordId: res.recordId,
    modId: post.record?.modId ?? res.nextRecordModId,
    tableId,
    generation: post.nextGen,
    transactionId: res.transactionId,
    replayed: res.replayed,
    ...(op === 'delete' ? { deleted: true as const } : { values: post.table && post.record ? readCommittedValues(post.table, post.record, binding.principal) : undefined }),
  };
}
