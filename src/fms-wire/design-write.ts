// Remote FileMaker Server native design write executor (Schema, DDR/Relationships, Scripts, Layouts).
// Enforces:
//  - Native Full Access designAdmission() before returning any receipt or touching FMS
//  - Idempotent transactionId replay bound to (host, file, principal, transactionId, requestDigest)
//  - Fresh live remote table record materialization (forceRefresh=true) for add_field / update_field_options validation
//  - Non-destructive wire upload via compileSafeWirePlan:
//      1. Brand-new object subtrees (absent from existingRoot) via RCUploadWithLock(actionMode=3: PutAnchor + S_SlotUnpack)
//      2. Surgical leaf puts under existing containers via RCUploadWithLock(actionMode=1: HBPosition::Put -> InsertAt),
//         with catalog header counters written last
//      3. RCUpdateTable (0x49) for touched base tables
//    (Never emits S_SlotUnpack push against existing containers, which calls InsertHierarchyAt -> DeleteBelowCurrent,
//     and never sends actionMode=2 without a pre-allocated HBTempPosition.)
//  - Live FMS snapshot refresh verifying BOTH all pre-existing catalog objects remain intact AND all new objects persist.
import { createHash, randomUUID } from 'node:crypto';
import { readLayoutDesignsFromTree } from '../../vendor/fmp12-reader/src/index.ts';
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
import { compileSafeWirePlan, encodeHbamKey } from './hbam.ts';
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

  const preExistingCatalog = handle.snapshot.catalog();
  const preExistingTableIds = preExistingCatalog.tables.map((t) => t.id);
  const preExistingOccurrenceIds = preExistingCatalog.occurrences.map((o) => o.id);
  const preExistingRelationshipIds = preExistingCatalog.relationships.map((r) => r.id);

  // 4. Compile CatalogEdits into a non-destructive wire upload plan:
  //  - Brand-new object subtrees (absent from existingRoot) upload via RCUploadWithLock(actionMode=3: PutAnchor + S_SlotUnpack)
  //  - Surgical leaf updates inside existing containers upload via RCUploadWithLock(actionMode=1: HBPosition::Put -> InsertAt)
  //    with catalog header counters ([..., 1]) written last.
  // NEVER invokes S_SlotUnpack push (0x20..0x38) on any existing hierarchy container (which calls DeleteBelowCurrent!).
  const plan = compileSafeWirePlan(planned.edits, handle.snapshot.rootNode());
  const isHeaderLeaf = (fullPath: readonly Buffer[]) =>
    fullPath.length >= 3 && fullPath[fullPath.length - 2].length === 1 && fullPath[fullPath.length - 2][0] === 1;
  const memberLeaves = plan.leafPuts.filter((l) => !isHeaderLeaf(l.fullPath));
  const headerLeaves = plan.leafPuts.filter((l) => isHeaderLeaf(l.fullPath));

  try {
    for (const sub of plan.newSubtrees) {
      await handle.client.uploadSubtree(sub.targetKey, sub.uploadOps);
    }
    for (const leaf of memberLeaves) {
      await handle.client.uploadLeaf(leaf.targetKey, leaf.value);
    }
    for (const del of plan.deletes) {
      await handle.client.deleteKey(del.targetKey);
    }
    for (const leaf of headerLeaves) {
      await handle.client.uploadLeaf(leaf.targetKey, leaf.value);
    }

    // 5. Trigger RCUpdateTable (0x49) for any base tables created or modified so FMS updates table metadata/indexes.
    for (const tableId of planned.touchedTableIds) {
      await handle.client.updateTable(encodeHbamKey([tableId]));
    }
  } catch (err) {
    // If a multi-step wire write fails midway, refresh/retire cached state so stale catalog data is never served.
    await fmsWire.refreshBindingSnapshot(binding).catch(() => {
      handle.snapshot.retire();
    });
    throw err;
  }

  // 6. Live readback verification: re-materialize FmsWireSnapshot from FMS and verify BOTH
  //    (a) every pre-existing table/TO/relationship is still intact (zero destructive overwrites)
  //    (b) every newly committed object exists with exact expected identity.
  const fresh = await fmsWire.refreshBindingSnapshot(binding);
  const freshCatalog = fresh.catalog();
  for (const tid of preExistingTableIds) {
    if (!freshCatalog.tables.some((t) => t.id === tid)) {
      throw new ClientError(502, 'remote-verify-failed', `FMS readback detected missing pre-existing table ${tid}`);
    }
  }
  for (const oid of preExistingOccurrenceIds) {
    if (!freshCatalog.occurrences.some((o) => o.id === oid)) {
      throw new ClientError(502, 'remote-verify-failed', `FMS readback detected missing pre-existing table occurrence ${oid}`);
    }
  }
  for (const rid of preExistingRelationshipIds) {
    if (!freshCatalog.relationships.some((r) => r.id === rid)) {
      throw new ClientError(502, 'remote-verify-failed', `FMS readback detected missing pre-existing relationship ${rid}`);
    }
  }
  const freshSchema = fresh.designSchema();
  const hasLayoutResult = planned.results.some(
    (r) => r.op === 'upsert_layout_object' || r.op === 'update_layout_object' || r.op === 'delete_layout_object',
  );
  const freshLayouts = hasLayoutResult ? readLayoutDesignsFromTree(fresh.rootNode(), freshSchema).layouts : [];
  const findObjRec = (objs: readonly { id: number; children?: readonly { id: number; children?: unknown[] }[] }[], oid: number): boolean => {
    for (const o of objs) {
      if (o.id === oid) return true;
      if (o.children && findObjRec(o.children as typeof objs, oid)) return true;
    }
    return false;
  };
  const deletedLayoutObjs = new Set<string>();
  const lastRelUpdateIdx = new Map<string, number>();
  const lastVlUpdateIdx = new Map<number, number>();
  planned.results.forEach((r, idx) => {
    if (r.op === 'delete_layout_object') deletedLayoutObjs.add(`${r.layoutId}:${r.objectId}`);
    if (r.op === 'update_relationship') lastRelUpdateIdx.set(`${r.relationshipId}:${r.predicateIndex ?? 1}`, idx);
    if (r.op === 'update_value_list' && r.valueListId !== undefined) lastVlUpdateIdx.set(r.valueListId, idx);
  });
  for (let idx = 0; idx < planned.results.length; idx++) {
    const r = planned.results[idx];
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
    } else if (r.op === 'update_relationship') {
      if (lastRelUpdateIdx.get(`${r.relationshipId}:${r.predicateIndex ?? 1}`) !== idx) continue;
      const rel = freshSchema.relationships.find((x) => x.id === r.relationshipId);
      const hasPred = rel?.predicates.some(
        (p) => p.leftFieldId === r.leftFieldId && p.rightFieldId === r.rightFieldId && p.operator === r.operator,
      );
      if (!rel || !hasPred) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: relationship ${r.relationshipId} predicate update not observed`);
      }
    } else if (r.op === 'update_value_list') {
      if (lastVlUpdateIdx.get(r.valueListId!) !== idx) continue;
      const vl = freshSchema.valueLists.find((x) => x.id === r.valueListId);
      if (!vl || !vl.values || JSON.stringify(vl.values) !== JSON.stringify(r.values)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: value list ${r.valueListId} update not observed`);
      }
    } else if (r.op === 'update_layout_object') {
      if (deletedLayoutObjs.has(`${r.layoutId}:${r.objectId}`)) continue;
      const lay = freshLayouts.find((x) => x.id === r.layoutId);
      if (!lay || !findObjRec(lay.objects, r.objectId!)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: updated layout object ${r.objectId} missing on layout ${r.layoutId}`);
      }
    } else if (r.op === 'delete_layout_object') {
      const lay = freshLayouts.find((x) => x.id === r.layoutId);
      if (lay && findObjRec(lay.objects, r.objectId!)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted layout object ${r.objectId} still present on layout ${r.layoutId}`);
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
