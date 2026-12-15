// Remote FileMaker Server native design write executor (Schema, DDR/Relationships, Scripts, Layouts).
// Enforces:
//  - Native Full Access designAdmission() before returning any receipt or touching FMS
//  - Idempotent transactionId replay bound to (host, file, principal, transactionId, requestDigest)
//  - Fresh live remote table record materialization (forceRefresh=true) for add_field / update_field_options validation
//  - Non-destructive, crash-proof wire upload via compileSafeWirePlan:
//      1. Surgical leaf puts via RCUploadWithLock(actionMode=1: HBPosition::Put -> InsertAt),
//         creating brand-new hierarchy nodes automatically and updating existing leaves non-destructively
//      2. Surgical leaf/subtree deletes via RCUploadWithLock(actionMode=0: HBPosition::Delete)
//      3. Catalog header counters ([..., 1]) written last via actionMode=1
//      4. RCUpdateTable (0x49) for touched base tables
//    (Never emits actionMode=2 or actionMode=3 S_SlotUnpack/PutAnchor uploads, both of which crashed fmserverd on FMS 26.0.3.)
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

  // 3. Force-refresh live remote records for any existing base table targeted by field/calc mutations
  // so populated-table, required, unique, stored-calc, and index checks match local planner semantics against current FMS state.
  const tablesNeedingRecords = new Set<number>();
  for (const op of operations) {
    if (
      (op.op === 'add_field' ||
        op.op === 'update_field_options' ||
        op.op === 'create_field' ||
        op.op === 'update_field' ||
        op.op === 'set_field_calculation') &&
      typeof op.tableId === 'number'
    ) {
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

  // 4. Compile CatalogEdits into a non-destructive, crash-proof wire upload plan:
  //  - All puts use surgical RCUploadWithLock(actionMode=1: HBPosition::Put -> InsertAt),
  //    with catalog header counters ([..., 1]) written last.
  //  - Deletes use RCUploadWithLock(actionMode=0: HBPosition::Delete).
  const plan = compileSafeWirePlan(planned.edits, handle.snapshot.rootNode());
  const isHeaderLeaf = (fullPath: readonly Buffer[]) =>
    fullPath.length >= 3 && fullPath[fullPath.length - 2].length === 1 && fullPath[fullPath.length - 2][0] === 1;
  const memberLeaves = plan.leafPuts.filter((l) => !isHeaderLeaf(l.fullPath));
  const headerLeaves = plan.leafPuts.filter((l) => isHeaderLeaf(l.fullPath));

  try {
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
  //    (a) every non-deleted pre-existing table/TO/relationship is still intact (zero destructive overwrites)
  //    (b) every explicitly deleted object/cascade is absent and every created/updated object exists.
  const fresh = await fmsWire.refreshBindingSnapshot(binding);
  const freshCatalog = fresh.catalog();

  const deletedTableIds = new Set<number>();
  const deletedOccurrenceIds = new Set<number>();
  const deletedRelationshipIds = new Set<number>();
  const deletedFieldKeys = new Set<string>();
  const deletedValueListIds = new Set<number>();
  for (const r of planned.results) {
    const rec = r as Record<string, unknown>;
    if (r.op === 'delete_table' && typeof r.tableId === 'number') {
      deletedTableIds.add(r.tableId);
      if (Array.isArray(rec.deletedOccurrenceIds)) {
        for (const oid of rec.deletedOccurrenceIds) if (typeof oid === 'number') deletedOccurrenceIds.add(oid);
      }
      if (Array.isArray(rec.deletedRelationshipIds)) {
        for (const rid of rec.deletedRelationshipIds) if (typeof rid === 'number') deletedRelationshipIds.add(rid);
      }
    } else if (r.op === 'delete_table_occurrence' && typeof r.occurrenceId === 'number') {
      deletedOccurrenceIds.add(r.occurrenceId);
      if (Array.isArray(rec.deletedRelationshipIds)) {
        for (const rid of rec.deletedRelationshipIds) if (typeof rid === 'number') deletedRelationshipIds.add(rid);
      }
    } else if (r.op === 'delete_relationship' && typeof r.relationshipId === 'number') {
      deletedRelationshipIds.add(r.relationshipId);
    } else if (r.op === 'delete_field' && typeof r.tableId === 'number' && typeof r.fieldId === 'number') {
      deletedFieldKeys.add(`${r.tableId}:${r.fieldId}`);
    } else if (r.op === 'delete_value_list' && typeof r.valueListId === 'number') {
      deletedValueListIds.add(r.valueListId);
    }
  }
  // Account for cascading TO / relationship removals from deleted tables/TOs
  for (const occ of preExistingCatalog.occurrences) {
    if (deletedTableIds.has(occ.tableId)) deletedOccurrenceIds.add(occ.id);
  }
  for (const rel of preExistingCatalog.relationships) {
    if (deletedOccurrenceIds.has(rel.leftOccurrenceId) || deletedOccurrenceIds.has(rel.rightOccurrenceId)) {
      deletedRelationshipIds.add(rel.id);
    }
  }

  for (const tid of preExistingTableIds) {
    const present = freshCatalog.tables.some((t) => t.id === tid);
    if (deletedTableIds.has(tid)) {
      if (present) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted table ${tid} still present`);
      }
    } else if (!present) {
      throw new ClientError(502, 'remote-verify-failed', `FMS readback detected missing pre-existing table ${tid}`);
    }
  }
  for (const oid of preExistingOccurrenceIds) {
    const present = freshCatalog.occurrences.some((o) => o.id === oid);
    if (deletedOccurrenceIds.has(oid)) {
      if (present) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted table occurrence ${oid} still present`);
      }
    } else if (!present) {
      throw new ClientError(502, 'remote-verify-failed', `FMS readback detected missing pre-existing table occurrence ${oid}`);
    }
  }
  for (const rid of preExistingRelationshipIds) {
    const present = freshCatalog.relationships.some((r) => r.id === rid);
    if (deletedRelationshipIds.has(rid)) {
      if (present) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted relationship ${rid} still present`);
      }
    } else if (!present) {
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
  const deletedLayoutIds = new Set<number>();
  const deletedScriptIds = new Set<number>();
  const deletedCfIds = new Set<number>();
  const deletedDsIds = new Set<number>();
  const lastRelUpdateIdx = new Map<string, number>();
  const lastVlUpdateIdx = new Map<number, number>();
  const lastTableRenameIdx = new Map<number, number>();
  const lastOccRenameIdx = new Map<number, number>();
  const lastFieldUpdateIdx = new Map<string, number>();
  planned.results.forEach((r, idx) => {
    const rec = r as Record<string, unknown>;
    if (r.op === 'delete_layout_object') deletedLayoutObjs.add(`${r.layoutId}:${r.objectId}`);
    if (r.op === 'delete_layout' && typeof r.layoutId === 'number') deletedLayoutIds.add(r.layoutId);
    if (r.op === 'delete_script' && typeof r.scriptId === 'number') deletedScriptIds.add(r.scriptId);
    if (r.op === 'delete_custom_function' && typeof rec.customFunctionId === 'number') deletedCfIds.add(rec.customFunctionId);
    if (r.op === 'delete_data_source' && typeof rec.dataSourceId === 'number') deletedDsIds.add(rec.dataSourceId);
    if (r.op === 'update_relationship') lastRelUpdateIdx.set(`${r.relationshipId}:${r.predicateIndex ?? 1}`, idx);
    if ((r.op === 'update_value_list' || r.op === 'upsert_value_list') && r.valueListId !== undefined) lastVlUpdateIdx.set(r.valueListId, idx);
    if (r.op === 'rename_table' && r.tableId !== undefined) lastTableRenameIdx.set(r.tableId, idx);
    if (r.op === 'update_table_occurrence' && r.occurrenceId !== undefined) lastOccRenameIdx.set(r.occurrenceId, idx);
    if ((r.op === 'create_field' || r.op === 'update_field') && r.tableId !== undefined && r.fieldId !== undefined) {
      lastFieldUpdateIdx.set(`${r.tableId}:${r.fieldId}`, idx);
    }
  });
  for (let idx = 0; idx < planned.results.length; idx++) {
    const r = planned.results[idx];
    if (r.op === 'add_table') {
      if (deletedTableIds.has(r.tableId!)) continue;
      const t = freshCatalog.tables.find((x) => x.id === r.tableId);
      const renamed = lastTableRenameIdx.has(r.tableId!);
      if (!t || (!renamed && t.name !== r.name)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: table ${r.tableId} (${r.name}) not found after commit`);
      }
    } else if (r.op === 'rename_table') {
      if (deletedTableIds.has(r.tableId!) || lastTableRenameIdx.get(r.tableId!) !== idx) continue;
      const t = freshCatalog.tables.find((x) => x.id === r.tableId);
      if (!t || t.name !== r.name) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: renamed table ${r.tableId} (${r.name}) not observed`);
      }
    } else if (r.op === 'add_field' || r.op === 'create_field') {
      if (deletedTableIds.has(r.tableId!) || deletedFieldKeys.has(`${r.tableId}:${r.fieldId}`)) continue;
      const updatedLater = lastFieldUpdateIdx.get(`${r.tableId}:${r.fieldId}`) !== undefined && lastFieldUpdateIdx.get(`${r.tableId}:${r.fieldId}`)! > idx;
      const t = freshCatalog.tables.find((x) => x.id === r.tableId);
      const f = t?.fields.find((x) => x.id === r.fieldId);
      if (!f || (!updatedLater && f.name !== r.name)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: field ${r.fieldId} (${r.name}) not found on table ${r.tableId}`);
      }
    } else if (r.op === 'update_field') {
      if (deletedTableIds.has(r.tableId!) || deletedFieldKeys.has(`${r.tableId}:${r.fieldId}`)) continue;
      if (lastFieldUpdateIdx.get(`${r.tableId}:${r.fieldId}`) !== idx) continue;
      const t = freshCatalog.tables.find((x) => x.id === r.tableId);
      const f = t?.fields.find((x) => x.id === r.fieldId);
      if (!f || (r.name !== undefined && f.name !== r.name)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: updated field ${r.fieldId} not observed on table ${r.tableId}`);
      }
    } else if (r.op === 'delete_field') {
      if (deletedTableIds.has(r.tableId!)) continue;
      const t = freshCatalog.tables.find((x) => x.id === r.tableId);
      if (t?.fields.some((x) => x.id === r.fieldId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted field ${r.fieldId} still present on table ${r.tableId}`);
      }
    } else if (r.op === 'add_table_occurrence') {
      if (deletedOccurrenceIds.has(r.occurrenceId!)) continue;
      const occ = freshCatalog.occurrences.find((x) => x.id === r.occurrenceId);
      const renamed = lastOccRenameIdx.has(r.occurrenceId!);
      if (!occ || (!renamed && occ.name !== r.name) || occ.tableId !== r.tableId) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: table occurrence ${r.occurrenceId} (${r.name}) not found`);
      }
    } else if (r.op === 'update_table_occurrence') {
      if (deletedOccurrenceIds.has(r.occurrenceId!) || lastOccRenameIdx.get(r.occurrenceId!) !== idx) continue;
      const occ = freshCatalog.occurrences.find((x) => x.id === r.occurrenceId);
      if (!occ || (r.name !== undefined && occ.name !== r.name)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: updated table occurrence ${r.occurrenceId} not observed`);
      }
    } else if (r.op === 'add_relationship') {
      if (deletedRelationshipIds.has(r.relationshipId!)) continue;
      const rel = freshCatalog.relationships.find((x) => x.id === r.relationshipId);
      if (!rel) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: relationship ${r.relationshipId} not found`);
      }
    } else if (r.op === 'update_relationship') {
      if (deletedRelationshipIds.has(r.relationshipId!) || lastRelUpdateIdx.get(`${r.relationshipId}:${r.predicateIndex ?? 1}`) !== idx) continue;
      const rel = freshSchema.relationships.find((x) => x.id === r.relationshipId);
      const hasPred = rel?.predicates.some(
        (p) => p.leftFieldId === r.leftFieldId && p.rightFieldId === r.rightFieldId && p.operator === r.operator,
      );
      if (!rel || !hasPred) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: relationship ${r.relationshipId} predicate update not observed`);
      }
    } else if (r.op === 'update_value_list') {
      if (deletedValueListIds.has(r.valueListId!) || lastVlUpdateIdx.get(r.valueListId!) !== idx) continue;
      const vl = freshSchema.valueLists.find((x) => x.id === r.valueListId);
      if (!vl || !vl.values || JSON.stringify(vl.values) !== JSON.stringify(r.values)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: value list ${r.valueListId} update not observed`);
      }
    } else if (r.op === 'upsert_value_list') {
      if (deletedValueListIds.has(r.valueListId!) || lastVlUpdateIdx.get(r.valueListId!) !== idx) continue;
      const vl = freshSchema.valueLists.find((x) => x.id === r.valueListId);
      if (!vl || (r.name !== undefined && vl.name !== r.name)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: value list ${r.valueListId} upsert not observed`);
      }
    } else if (r.op === 'delete_value_list') {
      if (freshSchema.valueLists.some((x) => x.id === r.valueListId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted value list ${r.valueListId} still present`);
      }
    } else if (r.op === 'update_layout_object') {
      if (deletedLayoutIds.has(r.layoutId!) || deletedLayoutObjs.has(`${r.layoutId}:${r.objectId}`)) continue;
      const lay = freshLayouts.find((x) => x.id === r.layoutId);
      if (!lay || !findObjRec(lay.objects, r.objectId!)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: updated layout object ${r.objectId} missing on layout ${r.layoutId}`);
      }
    } else if (r.op === 'delete_layout_object') {
      if (deletedLayoutIds.has(r.layoutId!)) continue;
      const lay = freshLayouts.find((x) => x.id === r.layoutId);
      if (lay && findObjRec(lay.objects, r.objectId!)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted layout object ${r.objectId} still present on layout ${r.layoutId}`);
      }
    } else if (r.op === 'delete_layout') {
      if (freshSchema.layouts.some((x) => x.id === r.layoutId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted layout ${r.layoutId} still present`);
      }
    } else if (r.op === 'delete_script') {
      if (freshSchema.scripts.some((x) => x.id === r.scriptId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted script ${r.scriptId} still present`);
      }
    } else if (r.op === 'delete_custom_function') {
      const cfId = (r as Record<string, unknown>).customFunctionId;
      if (freshSchema.customFunctions.some((x) => x.id === cfId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted custom function ${cfId} still present`);
      }
    } else if (r.op === 'delete_data_source') {
      const dsId = (r as Record<string, unknown>).dataSourceId;
      if (freshSchema.dataSources.some((x) => x.id === dsId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted data source ${dsId} still present`);
      }
    } else if (r.op === 'upsert_layout') {
      if (deletedLayoutIds.has(r.layoutId!)) continue;
      if (!freshSchema.layouts.some((x) => x.id === r.layoutId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: layout ${r.layoutId} not found after commit`);
      }
    } else if (r.op === 'upsert_custom_function') {
      const cfId = (r as Record<string, unknown>).customFunctionId;
      if (typeof cfId === 'number' && !deletedCfIds.has(cfId) && !freshSchema.customFunctions.some((x) => x.id === cfId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: custom function ${cfId} not found after commit`);
      }
    } else if (r.op === 'upsert_data_source') {
      const dsId = (r as Record<string, unknown>).dataSourceId;
      if (typeof dsId === 'number' && !deletedDsIds.has(dsId) && !freshSchema.dataSources.some((x) => x.id === dsId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: data source ${dsId} not found after commit`);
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
