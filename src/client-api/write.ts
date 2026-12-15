// Native record create/update/delete service shared by /api/client/v1 (browser) and /mcp (agent tools) (WO-2 / C1c).
// Every mutation goes through the exact same Host + transact() durable native pipeline as OData writes, enforces
// per-file native write authorization (all-records 5503 + native fmwebdirect/fmapp, never dev overrides),
// advances only the committing session binding's generation/scope on success, and reads back committed values
// directly from the newly published native snapshot.
import { randomUUID } from 'node:crypto';
import { authorizeWritePolicy, type WriteOperation } from '../auth/authorize.ts';
import { presentationAccess } from '../auth/presentation-policy.ts';
import { evaluateRecordAccess, isFieldModifiable, isFieldReadable, tablePolicyOf } from '../auth/record-policy.ts';
import { newScope, type Binding } from '../auth/sessions.ts';
import { transactContainer } from '../native/host.ts';
import { buildDuplicateRecordValues, parseRepetitionKey } from '../native/record-duplicate.ts';
import { remoteClearContainer, remoteUploadContainer } from '../native/container-write.ts';
import { convertRemoteRecordsToNative, remoteFetchRecord } from '../fms-wire/remote-read.ts';
import { lookupCommittedReceipt, transact, type CommitReceipt, type TransactFailure } from '../native/transaction.ts';
import { TX_ID_RE } from '../native/recover.ts';
import type { CatalogField, CatalogTable, Cancellation, NativeRecord } from '../native/types.ts';
import { canonicalDecimal } from '../native/values.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import type { ExpectedVersion, WriteOperationRequest } from '../native/write-plan.ts';
import {
  odataCreateRecord,
  odataDeleteRecord,
  odataUpdateRecord,
  remoteCreateRecord,
  remoteDeleteRecord,
  remoteUpdateRecord,
  type FmsRemoteRuntimeConfig,
} from '../fms-wire/remote-runtime.ts';
import { ClientError, denied, invalid, notFound, readOnly, stale, unsupported } from './errors.ts';
import type { Shared } from './router.ts';
import { isRemoteBinding } from './source.ts';
import { sessionGlobals } from '../read/session-globals.ts';
import { uiBridgeOf } from '../agent/ui-bridge.ts';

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
    sessionGlobals.migrateScope(oldScope, binding.scope);
    uiBridgeOf(s).migrateScope(oldScope, binding.scope);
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
  if (isRemoteBinding(binding)) {
    return executeRemoteClientWrite(s, binding, op, body, ctx, cancel, drop, pathRecordId);
  }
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

// ---------------------------------------------------------------------------------------------
// Remote FileMaker Server bindings (sourceKind 'fms-wire')
// ---------------------------------------------------------------------------------------------
// Records are written through FMS's own Data API (layout-scoped) with an OData v4 (table-occurrence-scoped) fallback,
// so FileMaker Server applies the account's privileges, validation, auto-enter and triggers itself. openFM still
// re-checks native write policy and client presentation access from the bound snapshot before any request leaves.

interface RemoteFieldPayloads {
  /** Data API fieldData keyed by field name (US date/timestamp text; empty string clears). */
  dataApi: Record<string, string>;
  /** OData v4 entity keyed by field name (ISO dates/timestamps, JSON numbers, null clears). */
  odata: Record<string, string | number | null>;
}

const NATIVE_TS_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{1,2}):(\d{2}):(\d{2})(\.\d+)? (AM|PM)$/;

function usDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${m}/${d}/${y}`;
}

/** Native "YYYY-MM-DD h:mm:ss[.f] AM" (from formatNativeTimestamp) -> Data API "MM/DD/YYYY HH:MM:SS[.f]". */
function usTimestamp(native: string): string {
  const m = NATIVE_TS_RE.exec(native);
  if (!m) throw invalid('Invalid timestamp value');
  let hour = Number(m[4]) % 12;
  if (m[8] === 'PM') hour += 12;
  return `${m[2]}/${m[3]}/${m[1]} ${String(hour).padStart(2, '0')}:${m[5]}:${m[6]}${m[7] ?? ''}`;
}

function isoTimestamp(native: string): string {
  const m = NATIVE_TS_RE.exec(native);
  if (!m) throw invalid('Invalid timestamp value');
  let hour = Number(m[4]) % 12;
  if (m[8] === 'PM') hour += 12;
  return `${m[1]}-${m[2]}-${m[3]}T${String(hour).padStart(2, '0')}:${m[5]}:${m[6]}${m[7] ?? ''}Z`;
}

function mapRemoteFields(rawValues: unknown, table: CatalogTable, mode: 'create' | 'update'): RemoteFieldPayloads {
  if (!rawValues || typeof rawValues !== 'object' || Array.isArray(rawValues)) {
    throw invalid('values must be a JSON object mapping field ids or names to values');
  }
  const entries = Object.entries(rawValues as Record<string, unknown>);
  if (mode === 'update' && entries.length === 0) throw invalid('update requires at least one field in values');
  const byId = new Map<number, CatalogField>(table.fields.map((f) => [f.id, f]));
  const byName = new Map<string, CatalogField>(table.fields.map((f) => [f.name, f]));
  const dataApi: Record<string, string> = Object.create(null);
  const odata: Record<string, string | number | null> = Object.create(null);
  const scalarRaw: Record<string, unknown> = Object.create(null);
  let hasScalar = false;
  let hasRep = false;
  for (const [k, raw] of entries) {
    const repKey = parseRepetitionKey(k);
    const field = repKey ? byId.get(repKey.fieldId) : byName.get(k);
    if (field && field.repetitions > 1) {
      hasRep = true;
      const rep = repKey?.repetition ?? 1;
      if (rep < 1 || rep > field.repetitions) throw invalid(`Repetition ${rep} out of range for field '${field.name}'`);
      if (field.kind !== 'normal' || field.global || field.type === 'container') {
        throw unsupported('field-write', `Field '${field.name}' is not writable`);
      }
      const wireKey = rep > 1 ? `${field.name}(${rep})` : field.name;
      if (raw === null || raw === '') {
        dataApi[wireKey] = '';
        continue;
      }
      const str = typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : typeof raw === 'string' ? raw : (() => { throw invalid(`Field '${field.name}' expects a string, number, or null`); })();
      dataApi[wireKey] = field.type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(str) ? usDate(str) : str;
      continue;
    }
    scalarRaw[k] = raw;
    hasScalar = true;
  }
  if (hasScalar) {
    const byIdScalar = mapClientFields(scalarRaw, table, mode);
    for (const [key, value] of Object.entries(byIdScalar)) {
      const field = table.fields.find((f) => String(f.id) === key)!;
      if (value === null) {
        dataApi[field.name] = '';
        odata[field.name] = null;
        continue;
      }
      switch (field.type) {
        case 'number': {
          const n = Number(value);
          dataApi[field.name] = value;
          odata[field.name] = Number.isFinite(n) && String(n) === value ? n : value;
          break;
        }
        case 'date':
          dataApi[field.name] = usDate(value);
          odata[field.name] = value;
          break;
        case 'timestamp':
          dataApi[field.name] = usTimestamp(value);
          odata[field.name] = isoTimestamp(value);
          break;
        default:
          dataApi[field.name] = value;
          odata[field.name] = value;
      }
    }
  }
  if (hasRep && !hasScalar) {
    // OData does not support repeating-field syntax; keep odata empty so Data API handles it cleanly.
  }
  return { dataApi, odata };
}

interface RemoteTarget {
  layout?: string;
  odataTable?: string;
}

/** Layout for the Data API route (explicit name/id, else the first supported layout on the table) and OData entity set. */
function resolveRemoteTarget(snap: ReadSnapshot, table: CatalogTable, body: Record<string, unknown>): RemoteTarget {
  const layouts = snap.presentation().catalog().layouts;
  let layout: (typeof layouts)[number] | undefined;
  if (body.layout !== undefined) {
    if (typeof body.layout !== 'string' || body.layout === '') throw invalid('layout must be a non-empty string');
    layout = layouts.find((l) => l.name === body.layout);
    if (!layout) throw notFound(`Layout '${body.layout}' not found`);
  } else if (body.layoutId !== undefined) {
    const id = parseIntParam(body.layoutId, 'layoutId', 1);
    layout = layouts.find((l) => l.id === id);
    if (!layout) throw notFound(`Layout ${id} not found`);
  } else {
    layout = layouts.find((l) => l.tableId === table.id && l.capability.status === 'supported');
  }
  if (layout && layout.tableId !== table.id) {
    throw invalid(`Layout '${layout.name}' is not based on table ${table.name}`);
  }
  const occurrences = snap.catalog().occurrences.filter((o) => o.tableId === table.id && o.local);
  const occ =
    (layout?.occurrenceId !== undefined ? occurrences.find((o) => o.id === layout!.occurrenceId) : undefined) ??
    occurrences.find((o) => o.name === table.name) ??
    occurrences[0];
  return { ...(layout ? { layout: layout.name } : {}), ...(occ ? { odataTable: occ.name } : {}) };
}

function odataKeyOf(body: Record<string, unknown>): string | number | undefined {
  const k = body.key;
  if (typeof k === 'number' && Number.isFinite(k)) return k;
  if (typeof k === 'string' && k !== '') return k;
  return undefined;
}

const isFmrestDenied = (e: unknown) => e instanceof ClientError && e.status === 403 && e.code === 'remote-denied';

function numericOrNull(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) ? n : null;
}

async function executeRemoteClientWrite(
  s: Shared,
  binding: Binding,
  op: WriteOperation,
  body: Record<string, unknown>,
  ctx: ClientWriteContext,
  cancel: Cancellation,
  drop: () => void,
  pathRecordId?: number,
): Promise<ClientWriteResult> {
  if (s.config.readOnly === true) throw readOnly();
  if (!s.fmsWire) throw new ClientError(501, 'fms-wire-disabled', 'Remote FileMaker Server access is not configured');
  const tableId = parseIntParam(body.tableId, 'tableId', 1);
  const recordId = op === 'create' ? undefined : parseIntParam(pathRecordId ?? body.recordId, 'recordId', 1);
  const expectedModId =
    op === 'create' || body.expectedModId === undefined ? undefined : parseIntParam(body.expectedModId, 'expectedModId', 0);
  const { txId } = parseOptionalTxId(body.transactionId);

  ctx.db = binding.dbId;
  ctx.account = s.logs.id('account', binding.database.toLowerCase(), binding.principal.accountId);
  const tableLogId = s.logs.id('db', binding.database.toLowerCase(), 'table', tableId).replace(/^db_/, 'tbl_');

  const rtCfg: FmsRemoteRuntimeConfig | undefined = s.fmsWire.getRuntimeConfig(binding);
  const handle = s.fmsWire.getBindingHandle(binding);
  const lease = s.fmsWire.acquire(binding);
  if (!rtCfg || !handle || !lease) {
    lease?.release();
    throw new ClientError(409, 'stale-session', 'Remote FileMaker Server session is disconnected or expired; sign in again');
  }

  let table: CatalogTable;
  let fields: RemoteFieldPayloads | undefined;
  let target: RemoteTarget;
  try {
    const snap = lease.snapshot;
    ctx.generation = snap.generation.seq;
    if (snap.isRetired || snap.generation.seq !== binding.generation) {
      drop();
      throw stale('The remote file changed since you signed in; sign in again');
    }
    const auth = authorizeWritePolicy(snap, binding.principal, op, tableId);
    const pres = presentationAccess(snap, binding.principal);
    const allowed = auth.effect === 'allow' && pres.ok;
    s.logs.audit({
      requestId: ctx.requestId,
      db: ctx.db,
      account: ctx.account,
      stage: 'authorize',
      decision: allowed ? 'allow' : 'deny',
      reason: allowed ? `client-remote-${op}` : auth.effect !== 'allow' ? auth.reason : pres.ok ? 'presentation' : pres.reason,
      operation: op,
      table: tableLogId,
      generation: ctx.generation,
    });
    if (auth.effect !== 'allow') {
      throw denied(auth.effect === 'deny' ? 'This account does not have write permission' : `Write policy not supported (${auth.reason})`);
    }
    if (!pres.ok) {
      if (pres.status === 410) {
        drop();
        throw stale();
      }
      throw denied('This account cannot use the client on this file');
    }
    const found = snap.catalog().tables.find((t) => t.id === tableId);
    if (!found) throw notFound(`Table ${tableId} not found`);
    table = found;
    if (op !== 'delete') fields = mapRemoteFields(body.values, table, op === 'create' ? 'create' : 'update');
    target = resolveRemoteTarget(snap, table, body);
  } finally {
    lease.release();
  }
  if (!target.layout && !target.odataTable) {
    throw unsupported('remote-write-target', `No layout or table occurrence for table ${table.name} is available for remote writes`);
  }

  const auditCommit = (decision: 'allow' | 'deny', reason: string) =>
    s.logs.audit({ requestId: ctx.requestId, db: ctx.db, account: ctx.account, stage: 'commit', decision, reason, operation: op, table: tableLogId, generation: ctx.generation });

  // Data API delete and the OData route carry no modId precondition: check the caller's expectedModId against a fresh
  // read of the table first. (Data API update sends modId and FMS answers a mismatch with 409 remote-modid-conflict.)
  const freshModCheck = async (prefetched?: NativeRecord) => {
    if (expectedModId === undefined) return;
    let rec = prefetched;
    if (!rec) {
      await handle.snapshot.prepareTable(tableId, true);
      rec = handle.snapshot.record(tableId, recordId!, cancel);
    }
    if (!rec) throw notFound(`Record ${recordId} not found`);
    const cur = rec.modId ?? 0;
    if (cur !== expectedModId) {
      throw new ClientError(409, 'record-version-conflict', `Expected modId ${expectedModId} does not match current ${cur}`);
    }
  };

  let committedId: number | null = recordId ?? null;
  let committedMod: number | null = null;
  let route: 'data-api' | 'odata' = 'data-api';
  try {
    cancel.check();
    const viaOData = async (dataApiError?: unknown) => {
      if (!target.odataTable) throw dataApiError ?? unsupported('remote-write-target', `No table occurrence for ${table.name}`);
      route = 'odata';
      if (op === 'create') {
        const r = await odataCreateRecord(rtCfg, { table: target.odataTable, fieldData: fields!.odata });
        committedId = numericOrNull(r.entity?.ROWID);
        committedMod = numericOrNull(r.entity?.ROWMODID);
        return;
      }
      // Resolve the OData key explicitly from body.key, or from the live record on the server (first declared
      // keyCandidate field per FileMaker OData v4 metadata, else ROWID for keyless tables) so browser UI edits
      // and deletes work seamlessly when an account has fmodata without fmrest.
      let key = odataKeyOf(body);
      let freshRec: NativeRecord | undefined;
      if (key === undefined) {
        await handle.snapshot.prepareTable(tableId, true);
        freshRec = handle.snapshot.record(tableId, recordId!, cancel);
        if (freshRec) {
          if (binding.principal.profile.kind === 'custom') {
            const accessOp = op === 'delete' ? 'delete' : 'edit';
            if (!evaluateRecordAccess(handle.snapshot, binding.principal, tableId, accessOp, freshRec, cancel).allowed) {
              throw denied('This account does not have permission to modify this record');
            }
          }
          const keyField = table.fields.find((f) => f.keyCandidate && f.read.supported);
          if (keyField) {
            const v = freshRec.values.get(keyField.id)?.[0];
            if (v?.t === 'number') {
              const n = Number(v.v);
              key = Number.isSafeInteger(n) && String(n) === v.v ? n : v.v;
            } else if (v?.t === 'text' && v.v !== '') {
              key = v.v;
            }
          } else {
            key = recordId!;
          }
        }
      }
      if (key === undefined) {
        throw dataApiError ?? invalid('The OData route needs the record primary key in "key"');
      }
      await freshModCheck(freshRec);
      if (op === 'update') await odataUpdateRecord(rtCfg, { table: target.odataTable, key, fieldData: fields!.odata });
      else await odataDeleteRecord(rtCfg, { table: target.odataTable, key });
    };

    if (!target.layout) {
      await viaOData();
    } else {
      try {
        if (op === 'create') {
          const r = await remoteCreateRecord(rtCfg, { layout: target.layout, fieldData: fields!.dataApi });
          committedId = numericOrNull(r.recordId);
          committedMod = numericOrNull(r.modId);
        } else if (op === 'update') {
          const r = await remoteUpdateRecord(rtCfg, {
            layout: target.layout,
            recordId: recordId!,
            ...(expectedModId !== undefined ? { modId: expectedModId } : {}),
            fieldData: fields!.dataApi,
          });
          committedMod = numericOrNull(r.modId);
        } else {
          await freshModCheck();
          await remoteDeleteRecord(rtCfg, { layout: target.layout, recordId: recordId! });
        }
      } catch (e) {
        // fmrest disabled for this privilege set: retry over OData when the table occurrence is known.
        if (!isFmrestDenied(e)) throw e;
        await viaOData(e);
      }
    }
  } catch (e) {
    const err = e instanceof ClientError ? e : new ClientError(502, 'fms-remote-error', 'Remote FileMaker Server write failed');
    auditCommit('deny', `remote:${err.code}`);
    throw err;
  }
  auditCommit('allow', `remote-committed:${route}`);

  // Refresh the bound table so the next UI read shows the committed row; the write already succeeded, so a failed
  // refresh only drops the readback.
  let values: Record<string, string | number | null> | undefined;
  try {
    await handle.snapshot.prepareTable(tableId, true);
    if (committedId === null && op === 'create') {
      // OData create without ROWID: FileMaker record ids are monotonic, so the newest row is the created one.
      let max = 0;
      for (const r of handle.snapshot.scan(tableId, cancel)) if (r.id > max) max = r.id;
      committedId = max > 0 ? max : null;
    }
    if (op !== 'delete' && committedId !== null) {
      let rec = handle.snapshot.record(tableId, committedId, cancel);
      if (rec && binding.principal.profile.kind === 'custom') {
        if (!evaluateRecordAccess(handle.snapshot, binding.principal, tableId, 'view', rec, cancel).allowed) rec = undefined;
      }
      if (rec) {
        committedMod = rec.modId ?? committedMod;
        const t = handle.snapshot.catalog().tables.find((x) => x.id === tableId);
        if (t) values = readCommittedValues(t, rec, binding.principal);
      }
    }
  } catch {
    /* readback is best effort after a committed remote write */
  }

  return {
    recordId: committedId ?? 0,
    modId: committedMod,
    tableId,
    generation: binding.generation,
    transactionId: txId,
    replayed: false,
    ...(op === 'delete' ? { deleted: true as const } : { values }),
  };
}

/**
 * Duplicate an existing record into a newly created record (local or remote), skipping auto-enter generated fields
 * and enforcing read/write field permissions via buildDuplicateRecordValues.
 */
export async function executeDuplicateRecord(
  s: Shared,
  binding: Binding,
  body: Record<string, unknown>,
  ctx: ClientWriteContext,
  cancel: Cancellation,
  drop: () => void,
  recordId: number,
): Promise<ClientWriteResult & { duplicatedFromRecordId: number; skippedFields: string[] }> {
  if (s.config.readOnly === true || (!isRemoteBinding(binding) && s.host.config(binding.database)?.readOnly === true)) {
    throw readOnly();
  }
  const tableId = parseIntParam(body.tableId, 'tableId', 1);
  let table: CatalogTable | undefined;
  let sourceRec: NativeRecord | undefined;
  let autoEnterByField = new Map<number, unknown>();
  let targetLayout: string | undefined;
  let oversized = false;

  if (isRemoteBinding(binding)) {
    const lease = s.fmsWire?.acquire(binding);
    if (!lease) throw new ClientError(409, 'stale-session', 'Remote FileMaker Server session expired; sign in again');
    try {
      const snap = lease.snapshot;
      if (snap.isRetired || snap.generation.seq !== binding.generation) { drop(); throw stale(); }
      table = snap.catalog().tables.find((t) => t.id === tableId);
      if (!table) throw notFound(`Table ${tableId} not found`);
      const schemaTable = snap.designSchema().tables.find((t) => t.id === tableId);
      for (const sf of schemaTable?.fields ?? []) if (sf.options?.autoEnter) autoEnterByField.set(sf.id, sf.options.autoEnter);
      targetLayout = resolveRemoteTarget(snap, table, body).layout;
      oversized = snap.isTableOversized?.(tableId) === true;
      if (!oversized) sourceRec = snap.record(tableId, recordId, cancel);
    } finally {
      lease.release();
    }
    if (oversized && !sourceRec) {
      const rtCfg = s.fmsWire?.getRuntimeConfig(binding);
      if (!rtCfg || !targetLayout) throw unsupported('duplicate-oversized', 'Cannot read source record on oversized remote table');
      const rRec = await remoteFetchRecord(rtCfg, { layoutName: targetLayout, recordId });
      if (rRec && table) sourceRec = convertRemoteRecordsToNative(table, [rRec], 'MDY').records[0];
    }
  } else {
    const lease = s.host.acquire(binding.database);
    try {
      const snap = lease.snapshot;
      if (snap.generation.seq !== binding.generation) { drop(); throw stale(); }
      table = snap.catalog().tables.find((t) => t.id === tableId);
      if (!table) throw notFound(`Table ${tableId} not found`);
      const schemaTable = snap.designSchema().tables.find((t) => t.id === tableId);
      for (const sf of schemaTable?.fields ?? []) if (sf.options?.autoEnter) autoEnterByField.set(sf.id, sf.options.autoEnter);
      sourceRec = snap.record(tableId, recordId, cancel);
      if (sourceRec && binding.principal.profile.kind === 'custom') {
        if (!evaluateRecordAccess(snap, binding.principal, tableId, 'view', sourceRec, cancel).allowed) sourceRec = undefined;
      }
    } finally {
      lease.release();
    }
  }
  if (!table) throw notFound(`Table ${tableId} not found`);
  if (!sourceRec) throw notFound(`Record ${recordId} not found`);
  const isCustom = binding.principal.profile.kind === 'custom';
  const tp = isCustom ? tablePolicyOf(binding.principal.profile, tableId) : undefined;
  const dup = buildDuplicateRecordValues(table, sourceRec, {
    canReadField: (fid) => !tp || isFieldReadable(tp, fid),
    canWriteField: (fid) => !tp || isFieldModifiable(tp, fid),
    includeRepetitions: isRemoteBinding(binding),
    autoEnterOf: (fid) => autoEnterByField.get(fid) as any,
  });
  const created = await executeClientWrite(
    s,
    binding,
    'create',
    {
      tableId,
      values: dup.values,
      ...(body.layoutId !== undefined ? { layoutId: body.layoutId } : {}),
      ...(body.layout !== undefined ? { layout: body.layout } : {}),
      ...(body.transactionId !== undefined ? { transactionId: body.transactionId } : {}),
    },
    ctx,
    cancel,
    drop,
  );
  return { ...created, duplicatedFromRecordId: recordId, skippedFields: dup.skippedFields };
}

/**
 * Upload, replace, or clear a container cell on a local or remote binding.
 */
export async function executeContainerWrite(
  s: Shared,
  binding: Binding,
  params: {
    tableId: number;
    recordId: number;
    fieldId: number;
    repetition: number;
    layoutId?: number;
    payload: { filename: string; mime: string; bytes: Uint8Array } | null;
  },
  ctx: ClientWriteContext,
  cancel: Cancellation,
  drop: () => void,
): Promise<{ tableId: number; recordId: number; fieldId: number; repetition: number; generation: number; cleared?: true; filename?: string; mime?: string }> {
  if (s.config.readOnly === true || (!isRemoteBinding(binding) && s.host.config(binding.database)?.readOnly === true)) {
    throw readOnly();
  }
  if (isRemoteBinding(binding)) {
    if (!s.fmsWire) throw new ClientError(501, 'fms-wire-disabled', 'Remote FileMaker Server access is not configured');
    const rtCfg = s.fmsWire.getRuntimeConfig(binding);
    const handle = s.fmsWire.getBindingHandle(binding);
    const lease = s.fmsWire.acquire(binding);
    if (!rtCfg || !handle || !lease) { lease?.release(); throw stale('Remote session expired; sign in again'); }
    let fieldName: string;
    let layoutName: string;
    try {
      const snap = lease.snapshot;
      if (snap.isRetired || snap.generation.seq !== binding.generation) { drop(); throw stale(); }
      const auth = authorizeWritePolicy(snap, binding.principal, 'update', params.tableId);
      if (auth.effect !== 'allow') throw denied('This account does not have write permission');
      const table = snap.catalog().tables.find((t) => t.id === params.tableId);
      const field = table?.fields.find((f) => f.id === params.fieldId);
      if (!table || !field || field.type !== 'container' || field.kind !== 'normal' || field.global) {
        throw invalid('Target field is not a writable non-global container field');
      }
      if (params.repetition < 1 || params.repetition > Math.max(1, field.repetitions)) {
        throw invalid('Repetition out of bounds for container field');
      }
      if (binding.principal.profile.kind === 'custom' && !isFieldModifiable(tablePolicyOf(binding.principal.profile, params.tableId), params.fieldId)) {
        throw denied('This account cannot modify this container field');
      }
      fieldName = field.name;
      const target = resolveRemoteTarget(snap, table, params.layoutId !== undefined ? { layoutId: params.layoutId } : {});
      if (!target.layout) throw unsupported('remote-container-layout', `No layout for table ${table.name} is available for container upload`);
      layoutName = target.layout;
    } finally {
      lease.release();
    }
    if (params.payload) {
      await remoteUploadContainer(rtCfg, {
        layout: layoutName,
        recordId: params.recordId,
        fieldName,
        repetition: params.repetition,
        filename: params.payload.filename,
        mime: params.payload.mime,
        bytes: params.payload.bytes,
      });
    } else {
      await remoteClearContainer(rtCfg, {
        layout: layoutName,
        recordId: params.recordId,
        fieldName,
        repetition: params.repetition,
      });
    }
    try { await handle.snapshot.prepareTable(params.tableId, true); } catch { /* best-effort refresh */ }
    s.ops.discardScope(binding.scope);
    return {
      tableId: params.tableId,
      recordId: params.recordId,
      fieldId: params.fieldId,
      repetition: params.repetition,
      generation: binding.generation,
      ...(params.payload ? { filename: params.payload.filename, mime: params.payload.mime } : { cleared: true as const }),
    };
  }

  // Local .fmp12 atomic commit via Host write queue
  const res = await transactContainer(s.host, {
    database: binding.database,
    principal: binding.principal,
    tableId: params.tableId,
    recordId: params.recordId,
    fieldId: params.fieldId,
    repetition: params.repetition,
    payload: params.payload,
  });
  if (!res.ok) {
    if (res.status === 410) { drop(); throw stale(res.message); }
    throw new ClientError(res.status, res.code, res.message);
  }
  if (res.generation > binding.generation) {
    const oldScope = binding.scope;
    binding.generation = res.generation;
    binding.principal = { ...binding.principal, generation: res.generation };
    binding.scope = newScope();
    sessionGlobals.migrateScope(oldScope, binding.scope);
    uiBridgeOf(s).migrateScope(oldScope, binding.scope);
    s.ops.discardScope(oldScope);
  }
  return {
    tableId: params.tableId,
    recordId: params.recordId,
    fieldId: params.fieldId,
    repetition: params.repetition,
    generation: binding.generation,
    ...(params.payload ? { filename: params.payload.filename, mime: params.payload.mime } : { cleared: true as const }),
  };
}
