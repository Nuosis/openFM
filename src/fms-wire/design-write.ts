// Remote FileMaker Server native design write executor (Schema, DDR/Relationships, Scripts, Layouts).
// Enforces:
//  - Idempotent transactionId replay bound to (host, file, principal, transactionId, requestDigest)
//  - Native Full Access designAdmission()
//  - Live remote table record materialization for add_field / update_field_options constraint validation
//  - Single atomic root-anchored RCUploadWithLock (0x5b, targetKey=KNull, HSubTxn::Begin..Commit) + RCUpdateTable (0x49)
//  - Live FMS snapshot refresh and catalog readback verification
import { createHash, randomUUID } from 'node:crypto';
import { designAdmission } from '../auth/presentation-policy.ts';
import type { Binding } from '../auth/sessions.ts';
import {
  planDesignEdits,
  type DesignOperation,
  type DesignOperationResult,
  type RemoteTableRecordSample,
} from '../native/design-write.ts';
import { cancellation } from '../native/types.ts';
import { ClientError, denied, invalid, stale, unsupported } from '../client-api/errors.ts';
import { compileAtomicCatalogUploadForWire, encodeHbamKey } from './hbam.ts';
import type { FmsWireSource } from './read-source.ts';

export interface RemoteDesignWriteResult {
  readonly database: string;
  readonly generation: number;
  readonly previousGeneration: number;
  readonly transactionId: string;
  readonly replayed: boolean;
  readonly results: readonly DesignOperationResult[];
  readonly handles: Readonly<Record<string, number>>;
}

function canonicalRequestDigest(operations: readonly DesignOperation[]): string {
  return createHash('sha256').update(JSON.stringify(operations)).digest('hex');
}

export async function executeRemoteDesignWrite(
  fmsWire: FmsWireSource,
  binding: Binding,
  operations: readonly DesignOperation[],
  opts: { readonly transactionId?: string; readonly expectedGeneration?: number },
): Promise<RemoteDesignWriteResult> {
  const handle = fmsWire.getBindingHandle(binding);
  if (!handle) {
    throw stale('Remote FileMaker Server session is disconnected or expired');
  }

  const transactionId = opts.transactionId ?? `fms-des-${randomUUID()}`;
  const requestDigest = canonicalRequestDigest(operations);
  const receiptKey = `${handle.hostLabel}\0${handle.fileName.toLowerCase()}\0${binding.principal.accountId}\0${transactionId}`;

  // 1. Enforce current native Full Access design admission before returning any receipt or touching FMS.
  const admission = designAdmission(handle.snapshot, binding.principal);
  if (!admission.ok) {
    throw denied(admission.reason ?? 'Full Access privileges are required for design modifications');
  }

  // 2. Idempotent replay & conflict check (before expectedGeneration or any remote mutation)
  const existing = fmsWire.getDesignReceipt(receiptKey);
  if (existing) {
    if (existing.requestDigest !== requestDigest) {
      throw new ClientError(
        409,
        'transaction-id-conflict',
        `transactionId "${transactionId}" was already committed with different operations`,
      );
    }
    return {
      ...(existing.result as RemoteDesignWriteResult),
      replayed: true,
    };
  }

  const previousGeneration = handle.snapshot.generation.seq;
  if (opts.expectedGeneration !== undefined && opts.expectedGeneration !== previousGeneration) {
    throw new ClientError(409, 'stale-generation', `Expected generation ${opts.expectedGeneration}, current is ${previousGeneration}`);
  }

  // 3. Force-refresh live remote records for any existing base table targeted by add_field / update_field_options
  // so populated-table, required, unique, and index checks match local planner semantics against current FMS state.
  const tablesNeedingRecords = new Set<number>();
  for (const op of operations) {
    if ((op.op === 'add_field' || op.op === 'update_field_options') && typeof op.tableId === 'number') {
      tablesNeedingRecords.add(op.tableId);
    }
  }
  const remoteTableRecords = new Map<number, RemoteTableRecordSample[]>();
  const cancel = cancellation(30_000);
  for (const tid of tablesNeedingRecords) {
    await handle.snapshot.prepareTable(tid, true);
    const samples: RemoteTableRecordSample[] = [];
    for (const rec of handle.snapshot.scanText(tid, cancel)) {
      samples.push({ id: rec.id, values: rec.values });
    }
    remoteTableRecords.set(tid, samples);
  }

  const accountName = binding.principal.accountName ?? `#${binding.principal.accountId}`;
  const planned = planDesignEdits(
    handle.snapshot.rootNode(),
    handle.snapshot,
    operations,
    accountName,
    Buffer.alloc(0),
    remoteTableRecords,
  );
  if (!planned.ok) {
    if (planned.category === 'conflict') throw new ClientError(409, planned.code, planned.message);
    if (planned.category === 'unsupported') throw unsupported(planned.code, planned.message);
    if (planned.category === 'validation-error') throw invalid(planned.message);
    throw new ClientError(500, planned.code, planned.message);
  }

  // 4. Compile ALL CatalogEdits into ONE atomic root-anchored RCUploadWithLock (0x5b, targetKey=KNull)
  // passing the existing root tree so 0x80 (S_PutHierarchy) is ONLY emitted for brand-new nodes,
  // never overwriting existing catalog containers!
  const atomicUpload = compileAtomicCatalogUploadForWire(planned.edits, handle.snapshot.rootNode());
  await handle.client.uploadSubtree(atomicUpload.targetKey, atomicUpload.uploadOps, 'merge');

  // 5. Trigger RCUpdateTable (0x49) for any base tables created or modified so FMS updates table metadata/indexes.
  for (const tableId of planned.touchedTableIds) {
    await handle.client.updateTable(encodeHbamKey([tableId]));
  }

  // 6. Live readback verification: re-materialize FmsWireSnapshot from FMS and verify committed objects exist.
  const fresh = await fmsWire.refreshBindingSnapshot(binding);
  const freshCatalog = fresh.catalog();
  for (const r of planned.results) {
    if (r.op === 'add_table') {
      const t = freshCatalog.tables.find((x) => x.id === r.tableId);
      if (!t || t.name !== r.name) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: table ${r.tableId} (${r.name}) not found after commit`);
      }
    } else if (r.op === 'add_field') {
      const t = freshCatalog.tables.find((x) => x.id === r.tableId);
      const f = t?.fields.find((x) => x.id === r.fieldId);
      if (!f || f.name !== r.name) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: field ${r.fieldId} (${r.name}) not found on table ${r.tableId}`);
      }
    } else if (r.op === 'add_table_occurrence') {
      const occ = freshCatalog.occurrences.find((x) => x.id === r.occurrenceId);
      if (!occ || occ.name !== r.name || occ.tableId !== r.tableId) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: table occurrence ${r.occurrenceId} (${r.name}) not found`);
      }
    } else if (r.op === 'add_relationship') {
      const rel = freshCatalog.relationships.find((x) => x.id === r.relationshipId);
      if (!rel) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: relationship ${r.relationshipId} not found`);
      }
    }
  }

  binding.generation = fresh.generation.seq;
  binding.principal = { ...binding.principal, generation: fresh.generation.seq };

  const result: RemoteDesignWriteResult = {
    database: binding.database,
    generation: fresh.generation.seq,
    previousGeneration,
    transactionId,
    replayed: false,
    results: planned.results,
    handles: planned.handles,
  };
  fmsWire.setDesignReceipt(receiptKey, { requestDigest, result });
  return result;
}
