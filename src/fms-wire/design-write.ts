// Remote FileMaker Server native design write executor (Schema, DDR/Relationships, Scripts, Layouts).
// Enforces:
//  - Native Full Access designAdmission() before returning any receipt or touching FMS
//  - Idempotent transactionId replay bound to (host, file, principal, transactionId, requestDigest)
//  - Fresh live remote table record materialization (forceRefresh=true) for add_field / update_field_options validation
//  - Optional dry run (`dryRun: true`): admission, generation check, planning and wire compilation only;
//    no FMS upload/delete/updateTable and no idempotency receipt
//  - Non-destructive, crash-proof wire upload via compileSafeWirePlan:
//      1. Surgical leaf puts via RCUploadWithLock(actionMode=1: HBPosition::Put -> InsertAt),
//         creating brand-new hierarchy nodes automatically and updating existing leaves non-destructively
//      2. Surgical leaf/subtree deletes via RCUploadWithLock(actionMode=0: HBPosition::Delete)
//      3. Catalog header counters ([..., 1]) written last via actionMode=1
//      4. RCUpdateTable (0x49) for touched base tables
//    (Never emits actionMode=2 or actionMode=3 S_SlotUnpack/PutAnchor uploads, both of which crashed fmserverd on FMS 26.0.3.)
//  - Live FMS snapshot refresh verifying BOTH all pre-existing catalog objects remain intact AND all new objects persist.
//  - Snapshot-diff compensating rollback: FMS port 5003 has no multi-key commit envelope (each put/delete commits on its
//    own HSubTxn; see SECURITY_AND_TX_SPEC.md §2.3), so the pre-state of every touched key is captured before the first
//    upload and, if any upload/delete/updateTable or the readback verification fails, the applied operations are inverted
//    in reverse order.
import { createHash, randomUUID } from 'node:crypto';
import { Node, readLayoutDesignsFromTree, segmentOf, type Chunk } from '../../vendor/fmp12-reader/src/index.ts';
import { designAdmission } from '../auth/presentation-policy.ts';
import { reconcilePrincipalAfterSecurityChange } from '../auth/read-access.ts';
import type { Binding } from '../auth/sessions.ts';
import { encodeWideKey } from '../native/catalog-chunks.ts';
import {
  planDesignEdits,
  type DesignOperation,
  type DesignOperationResult,
  type RemoteTableRecordSample,
} from '../native/design-write.ts';
import { cancellation, type Catalog } from '../native/types.ts';
import { ClientError, denied, invalid, stale, unsupported } from '../client-api/errors.ts';
import type { FmsWireClient } from './client.ts';
import {
  compileSafeWirePlan,
  downloadCompleteSubtree,
  encodeHbamKey,
  encodePathInt,
  opsToChunks,
  type SafeWirePlan,
} from './hbam.ts';
import type { FmsWireSource } from './read-source.ts';
import type { FmsWireSnapshot } from './snapshot.ts';
import { MAX_LOCKED_UPLOAD_KEY_BYTES } from './transactions.ts';

export interface RemoteDesignWriteResult {
  readonly database: string;
  readonly generation: number;
  readonly previousGeneration: number;
  readonly transactionId: string;
  readonly replayed: boolean;
  readonly results: readonly DesignOperationResult[];
  readonly handles: Readonly<Record<string, number>>;
}

export interface RemoteDesignDryRunResult {
  readonly database: string;
  readonly dryRun: true;
  readonly generation: number;
  readonly transactionId: string;
  readonly replayed: false;
  readonly results: readonly DesignOperationResult[];
  readonly handles: Readonly<Record<string, number>>;
  readonly touchedTableIds: readonly number[];
  readonly editCount: number;
  readonly wirePlanSummary: {
    readonly leafPutCount: number;
    readonly deleteCount: number;
    readonly maxKeyBytes: number;
    readonly usesUnLockedHostUpload: boolean;
  };
}

export interface RemoteDesignWriteOptions {
  readonly transactionId?: string;
  readonly expectedGeneration?: number;
  readonly dryRun?: boolean;
}

function canonicalRequestDigest(operations: readonly DesignOperation[]): string {
  return createHash('sha256').update(JSON.stringify(operations)).digest('hex');
}

// =============================================================================================
// Snapshot-diff compensating rollback
// =============================================================================================

/** A leaf that existed before the transaction, with its exact raw HBAM key and value. */
export interface PriorLeaf {
  readonly targetKey: Buffer;
  readonly value: Buffer;
}

/** Pre-state of a key the plan will put. */
export interface RollbackPutEntry {
  readonly kind: 'put';
  readonly targetKey: Buffer;
  readonly existed: boolean;
  /** Exact raw leaf bytes before the transaction (present when `existed`). */
  readonly priorValue?: Buffer;
}

/** Pre-state of a key or subtree the plan will delete. */
export interface RollbackDeleteEntry {
  readonly kind: 'delete';
  readonly targetKey: Buffer;
  readonly subtree: boolean;
  /** Every leaf at or below `targetKey` before the transaction. */
  readonly priorLeaves: readonly PriorLeaf[];
  /** Where `priorLeaves` came from: the live FMS subtree (exact raw keys) or the cached snapshot tree. */
  readonly capturedFrom: 'tree-walk' | 'wire-download';
}

export interface RollbackUpdateTableEntry {
  readonly kind: 'update-table';
  readonly tableId: number;
  readonly tableKey: Buffer;
}

export interface RollbackPlan {
  readonly puts: ReadonlyMap<string, RollbackPutEntry>;
  readonly deletes: ReadonlyMap<string, RollbackDeleteEntry>;
}

/**
 * One mutation actually sent to FMS, in execution order. `inFlight` marks the operation that threw: FMS may or may not
 * have committed it (each op commits on its own HSubTxn before the reply), so its inverse is attempted but a failure to
 * invert it does not by itself mean the rollback failed.
 */
export type AppliedOp = (RollbackPutEntry | RollbackDeleteEntry | RollbackUpdateTableEntry) & { readonly inFlight?: boolean };

export interface RollbackTelemetry {
  readonly attempted: true;
  readonly succeeded: boolean;
  /** Applied operations whose inverse completed. */
  readonly restoredOps: number;
  readonly failures: string[];
  /** Inverse failures on the in-flight op (it may never have been applied); informational. */
  readonly inFlightNotes: string[];
}

/** Error thrown when a remote design write fails after FMS mutations began; carries compensating-rollback telemetry. */
export class RemoteDesignRollbackError extends ClientError {
  readonly rollback: RollbackTelemetry;
  readonly original: unknown;
  constructor(status: number, code: string, message: string, rollback: RollbackTelemetry, original: unknown) {
    super(status, code, message);
    this.rollback = rollback;
    this.original = original;
  }
}

/** Minimal client surface used by rollback (lets evals inject a fault-injecting in-memory store). */
export type RollbackWireClient = Pick<FmsWireClient, 'uploadLeaf' | 'deleteKey'> & Partial<Pick<FmsWireClient, 'updateTable'>>;

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** Decode the numeric key of a raw kv/segment leaf key segment (1-byte, or 2-byte pathInt2 wide form). */
function leafKeyNumber(seg: Uint8Array): number | undefined {
  if (seg.length === 1) return seg[0];
  if (seg.length === 2) return 0x80 + ((seg[0] & 0x7f) << 8) + seg[1];
  return undefined;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));
}

function nodeAt(root: Node, path: readonly Uint8Array[]): Node | undefined {
  let cur: Node | undefined = root;
  for (const seg of path) {
    cur = cur?.children.get(segmentOf(seg));
    if (!cur) return undefined;
  }
  return cur;
}

/**
 * Exact pre-existing raw leaf bytes at `fullPath` (container path + final leaf key segment) in a design tree,
 * or undefined when no leaf exists there. Data chunks (stored as key bytes with an empty value) return an empty Buffer.
 */
export function readExistingLeafValue(existingRoot: Node, fullPath: readonly Uint8Array[]): Buffer | undefined {
  if (fullPath.length === 0) return undefined;
  const node = nodeAt(existingRoot, fullPath.slice(0, -1));
  if (!node) return undefined;
  const last = fullPath[fullPath.length - 1];
  const long = node.kvLong.find((e) => bytesEqual(e.key, last));
  if (long) return Buffer.from(long.data);
  const n = leafKeyNumber(last);
  if (n !== undefined) {
    const v = node.kv.get(n) ?? node.segments.get(n);
    if (v !== undefined) return Buffer.from(v);
  }
  if (node.data.some((d) => bytesEqual(d, last))) return Buffer.alloc(0);
  return undefined;
}

/** Raw HBAM bytes for a tree child segment (number -> path integer, `0x..` string -> its bytes). */
function rawChildSegment(seg: number | string): Buffer {
  if (typeof seg === 'string' && seg.startsWith('0x')) return Buffer.from(seg.slice(2), 'hex');
  return Buffer.from(encodePathInt(Number(seg)));
}

/** Raw leaf key for a kv/segment numeric key, mirroring catalogEntryKeySegment (1 byte up to 255, wide above). */
function rawLeafKey(n: number): Buffer {
  return n <= 0xff ? Buffer.of(n) : encodeWideKey(n);
}

/**
 * Every leaf at or below `node` as raw HBAM keys rooted at `prefix`.
 * Note: the cached Node tree does not retain the raw encoding of numeric segments, so path integers are re-encoded
 * canonically; `captureRemoteSubtreeLeaves` downloads exact raw keys from FMS when a client is available.
 */
export function enumerateTreeLeaves(node: Node, prefix: readonly Buffer[]): PriorLeaf[] {
  const out: PriorLeaf[] = [];
  const walk = (n: Node, path: Buffer[]) => {
    for (const [k, v] of n.kv) out.push({ targetKey: encodeHbamKey([...path, rawLeafKey(k)]), value: Buffer.from(v) });
    for (const [k, v] of n.segments) {
      if (n.kv.has(k)) continue; // same HBAM key on the wire; kv wins
      out.push({ targetKey: encodeHbamKey([...path, rawLeafKey(k)]), value: Buffer.from(v) });
    }
    for (const e of n.kvLong) out.push({ targetKey: encodeHbamKey([...path, Buffer.from(e.key)]), value: Buffer.from(e.data) });
    for (const d of n.data) {
      if (d.length > 0 && d.length <= 255) out.push({ targetKey: encodeHbamKey([...path, Buffer.from(d)]), value: Buffer.alloc(0) });
    }
    for (const [seg, child] of n.children) walk(child, [...path, rawChildSegment(seg)]);
  };
  walk(node, [...prefix]);
  return out;
}

function leavesBelow(existingRoot: Node, fullPath: readonly Buffer[], subtree: boolean): PriorLeaf[] {
  const out: PriorLeaf[] = [];
  if (!subtree) {
    const v = readExistingLeafValue(existingRoot, fullPath);
    if (v !== undefined) out.push({ targetKey: encodeHbamKey(fullPath), value: v });
  }
  // HBPosition::Delete at a key also removes any hierarchy below that key.
  const child = nodeAt(existingRoot, fullPath);
  if (child) out.push(...enumerateTreeLeaves(child, fullPath));
  return out;
}

/** Capture the pre-transaction state of every key a SafeWirePlan will touch (pure; reads `existingRoot` only). */
export function captureRollbackPlan(
  existingRoot: Node,
  plan: Pick<SafeWirePlan, 'leafPuts' | 'deletes'>,
  wireSubtrees?: ReadonlyMap<string, readonly PriorLeaf[]>,
): RollbackPlan {
  const puts = new Map<string, RollbackPutEntry>();
  for (const leaf of plan.leafPuts) {
    const priorValue = readExistingLeafValue(existingRoot, leaf.fullPath);
    puts.set(hex(leaf.targetKey), {
      kind: 'put',
      targetKey: Buffer.from(leaf.targetKey),
      existed: priorValue !== undefined,
      ...(priorValue !== undefined ? { priorValue } : {}),
    });
  }
  const deletes = new Map<string, RollbackDeleteEntry>();
  for (const del of plan.deletes) {
    const key = hex(del.targetKey);
    const fromWire = wireSubtrees?.get(key);
    deletes.set(key, {
      kind: 'delete',
      targetKey: Buffer.from(del.targetKey),
      subtree: del.subtree === true,
      priorLeaves: fromWire ?? leavesBelow(existingRoot, del.fullPath, del.subtree === true),
      capturedFrom: fromWire ? 'wire-download' : 'tree-walk',
    });
  }
  return { puts, deletes };
}

const ROLLBACK_CAPTURE_MAX_BYTES = 8 * 1024 * 1024;

export function rawLeafKeyForChunk(chunk: Chunk): Buffer | undefined {
  switch (chunk.type) {
    case 'kv':
      return chunk.wide ? encodeWideKey(chunk.key) : Buffer.of(chunk.key);
    case 'segment':
      return chunk.wide ? encodeWideKey(chunk.index) : Buffer.of(chunk.index);
    case 'kvlong':
      return Buffer.from(chunk.key);
    case 'data':
      return chunk.data.length > 0 && chunk.data.length <= 255 ? Buffer.from(chunk.data) : undefined;
    default:
      return undefined;
  }
}

/**
 * Download the exact raw leaves under every planned delete target from live FMS (read-only RCDownloadWithLock),
 * so rollback restores keys byte-for-byte even where the cached tree cannot preserve a segment's raw encoding.
 * Targets that cannot be downloaded fall back to the cached tree walk in `captureRollbackPlan`.
 */
export async function captureRemoteSubtreeLeaves(
  client: Pick<FmsWireClient, 'downloadSubtree'>,
  plan: Pick<SafeWirePlan, 'deletes'>,
  existingRoot: Node,
): Promise<Map<string, PriorLeaf[]>> {
  const out = new Map<string, PriorLeaf[]>();
  for (const del of plan.deletes) {
    try {
      const leaves: PriorLeaf[] = [];
      if (!del.subtree) {
        const v = readExistingLeafValue(existingRoot, del.fullPath);
        if (v !== undefined) leaves.push({ targetKey: encodeHbamKey(del.fullPath), value: v });
      }
      // RCDownloadWithLock (0x5a) shares DBLockPathObj's 31-byte HBKey<31> limit: never send keys > 31B
      // (e.g. collation-weight name-index kvlong deletes), and skip subtree downloads for pure leaf deletes
      // that have no child subtree in the cached snapshot.
      const hasSubtree = del.subtree === true || nodeAt(existingRoot, del.fullPath) !== undefined;
      if (!hasSubtree) {
        out.set(hex(del.targetKey), leaves);
        continue;
      }
      if (del.targetKey.length > MAX_LOCKED_UPLOAD_KEY_BYTES) {
        continue; // fall back to captureRollbackPlan's cached-tree walk
      }
      const dl = await downloadCompleteSubtree(client as FmsWireClient, del.targetKey, ROLLBACK_CAPTURE_MAX_BYTES);
      if (dl.status === 2) {
        for (const { path, chunk } of opsToChunks(del.fullPath, dl.opsBuffers)) {
          const keySeg = rawLeafKeyForChunk(chunk);
          if (!keySeg) continue;
          const value = chunk.type === 'data' ? Buffer.alloc(0) : Buffer.from((chunk as { data: Uint8Array }).data);
          leaves.push({ targetKey: encodeHbamKey([...path, keySeg]), value });
        }
      }
      out.set(hex(del.targetKey), leaves);
    } catch {
      /* fall back to the cached-tree walk for this target */
    }
  }
  return out;
}

/**
 * Invert applied operations in reverse execution order:
 *  - put over an existing leaf -> uploadLeaf(targetKey, priorValue)
 *  - put of a brand-new leaf   -> deleteKey(targetKey)
 *  - delete of existing leaf(s) -> uploadLeaf(leaf.targetKey, leaf.value) for every captured prior leaf
 *  - updateTable                -> re-issued after restoration so FMS refreshes table metadata
 * Never stops on the first failure; every failure is reported.
 */
export async function executeCompensatingRollback(
  client: RollbackWireClient,
  appliedOps: readonly AppliedOp[],
): Promise<RollbackTelemetry> {
  const failures: string[] = [];
  const inFlightNotes: string[] = [];
  let restoredOps = 0;
  const tablesToRefresh: RollbackUpdateTableEntry[] = [];
  const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));

  for (let i = appliedOps.length - 1; i >= 0; i--) {
    const op = appliedOps[i];
    const sink = op.inFlight ? inFlightNotes : failures;
    if (op.kind === 'update-table') {
      tablesToRefresh.push(op);
      restoredOps++;
      continue;
    }
    let ok = true;
    if (op.kind === 'put') {
      try {
        if (op.existed && op.priorValue !== undefined) await client.uploadLeaf(op.targetKey, op.priorValue);
        else await client.deleteKey(op.targetKey);
      } catch (e) {
        ok = false;
        sink.push(`${op.existed ? 'restore' : 'remove'} ${hex(op.targetKey)}: ${describe(e)}`);
      }
    } else {
      for (const leaf of op.priorLeaves) {
        try {
          await client.uploadLeaf(leaf.targetKey, leaf.value);
        } catch (e) {
          ok = false;
          sink.push(`re-put ${hex(leaf.targetKey)} (deleted under ${hex(op.targetKey)}): ${describe(e)}`);
        }
      }
    }
    if (ok) restoredOps++;
  }

  if (client.updateTable) {
    const seen = new Set<number>();
    for (const t of tablesToRefresh.reverse()) {
      if (seen.has(t.tableId)) continue;
      seen.add(t.tableId);
      try {
        await client.updateTable(t.tableKey);
      } catch (e) {
        failures.push(`updateTable ${t.tableId}: ${describe(e)}`);
      }
    }
  }

  return { attempted: true, succeeded: failures.length === 0, restoredOps, failures, inFlightNotes };
}

/** Compare a re-materialized tree against the captured pre-state; returns human-readable mismatches. */
export function diffRollbackReadback(freshRoot: Node, appliedOps: readonly AppliedOp[], plan: RollbackPlan): string[] {
  const mismatches: string[] = [];
  const touched = new Set(appliedOps.filter((o) => o.kind !== 'update-table').map((o) => hex(o.targetKey)));
  const decodeKey = (key: Buffer): Buffer[] => {
    const segs: Buffer[] = [];
    for (let at = 0; at < key.length; ) {
      const len = key[at];
      segs.push(key.subarray(at + 1, at + 1 + len));
      at += 1 + len;
    }
    return segs;
  };
  for (const [k, put] of plan.puts) {
    if (!touched.has(k)) continue;
    const now = readExistingLeafValue(freshRoot, decodeKey(put.targetKey));
    if (put.existed) {
      if (!now || !put.priorValue || !now.equals(put.priorValue)) mismatches.push(`${k}: prior value not restored`);
    } else if (now !== undefined) {
      mismatches.push(`${k}: new leaf still present`);
    }
  }
  for (const [k, del] of plan.deletes) {
    if (!touched.has(k)) continue;
    for (const leaf of del.priorLeaves) {
      const now = readExistingLeafValue(freshRoot, decodeKey(leaf.targetKey));
      if (!now || !now.equals(leaf.value)) mismatches.push(`${hex(leaf.targetKey)}: deleted leaf not restored`);
    }
  }
  return mismatches;
}

// =============================================================================================
// Executor
// =============================================================================================

export async function executeRemoteDesignWrite(
  fmsWire: FmsWireSource,
  binding: Binding,
  operations: readonly DesignOperation[],
  opts: RemoteDesignWriteOptions & { readonly dryRun: true },
): Promise<RemoteDesignDryRunResult>;
export async function executeRemoteDesignWrite(
  fmsWire: FmsWireSource,
  binding: Binding,
  operations: readonly DesignOperation[],
  opts: RemoteDesignWriteOptions & { readonly dryRun?: false },
): Promise<RemoteDesignWriteResult>;
export async function executeRemoteDesignWrite(
  fmsWire: FmsWireSource,
  binding: Binding,
  operations: readonly DesignOperation[],
  opts: RemoteDesignWriteOptions,
): Promise<RemoteDesignWriteResult | RemoteDesignDryRunResult>;
export async function executeRemoteDesignWrite(
  fmsWire: FmsWireSource,
  binding: Binding,
  operations: readonly DesignOperation[],
  opts: RemoteDesignWriteOptions,
): Promise<RemoteDesignWriteResult | RemoteDesignDryRunResult> {
  const handle = fmsWire.getBindingHandle(binding);
  if (!handle) {
    throw stale('Remote FileMaker Server session is disconnected or expired');
  }
  const releasePre = handle.snapshot.lease();
  try {
  const dryRun = opts.dryRun === true;

  const transactionId = opts.transactionId ?? `fms-des-${randomUUID()}`;
  const requestDigest = canonicalRequestDigest(operations);
  const receiptKey = `${handle.hostLabel}\0${handle.fileName.toLowerCase()}\0${binding.principal.accountId}\0${transactionId}`;

  // 1. Enforce current native Full Access design admission before returning any receipt or touching FMS.
  const admission = designAdmission(handle.snapshot, binding.principal);
  if (!admission.ok) {
    throw denied(admission.reason ?? 'Full Access privileges are required for design modifications');
  }

  // 2. Idempotent replay & conflict check (before expectedGeneration or any remote mutation). Dry runs never replay.
  const existing = dryRun ? undefined : fmsWire.getDesignReceipt(receiptKey);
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
  const existingRoot = handle.snapshot.rootNode();
  const planned = planDesignEdits(
    existingRoot,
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

  // 4. Compile CatalogEdits into a non-destructive, crash-proof wire upload plan:
  //  - All puts use surgical RCUploadWithLock(actionMode=1: HBPosition::Put -> InsertAt),
  //    with catalog header counters ([..., 1]) written last.
  //  - Deletes use RCUploadWithLock(actionMode=0: HBPosition::Delete).
  const plan = compileSafeWirePlan(planned.edits, existingRoot);

  if (dryRun) {
    let maxKeyBytes = 0;
    for (const l of plan.leafPuts) maxKeyBytes = Math.max(maxKeyBytes, l.targetKey.length);
    for (const d of plan.deletes) maxKeyBytes = Math.max(maxKeyBytes, d.targetKey.length);
    return {
      database: binding.database,
      dryRun: true,
      generation: previousGeneration,
      transactionId,
      replayed: false,
      results: planned.results,
      handles: planned.handles,
      touchedTableIds: planned.touchedTableIds,
      editCount: planned.edits.length,
      wirePlanSummary: {
        leafPutCount: plan.leafPuts.length,
        deleteCount: plan.deletes.length,
        maxKeyBytes,
        usesUnLockedHostUpload: maxKeyBytes > MAX_LOCKED_UPLOAD_KEY_BYTES,
      },
    };
  }

  const isHeaderLeaf = (fullPath: readonly Buffer[]) =>
    fullPath.length >= 3 && fullPath[fullPath.length - 2].length === 1 && fullPath[fullPath.length - 2][0] === 1;
  const memberLeaves = plan.leafPuts.filter((l) => !isHeaderLeaf(l.fullPath));
  const headerLeaves = plan.leafPuts.filter((l) => isHeaderLeaf(l.fullPath));

  // 4b. Capture the pre-transaction state of every key about to be touched (read-only).
  const wireSubtrees = await captureRemoteSubtreeLeaves(handle.client, plan, existingRoot);
  const rollbackPlan = captureRollbackPlan(existingRoot, plan, wireSubtrees);
  const appliedOps: AppliedOp[] = [];

  const rollbackAndThrow = async (err: unknown): Promise<never> => {
    const rollback = await executeCompensatingRollback(handle.client, appliedOps);
    let freshAfterRollback: FmsWireSnapshot | undefined;
    try {
      freshAfterRollback = await fmsWire.refreshBindingSnapshot(binding);
    } catch (refreshErr) {
      handle.snapshot.retire();
      rollback.failures.push(`snapshot refresh after rollback failed: ${refreshErr instanceof Error ? refreshErr.message : String(refreshErr)}`);
    }
    if (freshAfterRollback) {
      for (const m of diffRollbackReadback(freshAfterRollback.rootNode(), appliedOps, rollbackPlan)) rollback.failures.push(`readback: ${m}`);
    }
    const telemetry: RollbackTelemetry = { ...rollback, succeeded: rollback.failures.length === 0 };
    const original = err instanceof Error ? err.message : String(err);
    const status = err instanceof ClientError ? err.status : 502;
    const code =
      err instanceof ClientError ? err.code : typeof (err as { code?: unknown })?.code === 'string' ? `remote-design-write-failed:${(err as { code: string }).code}` : 'remote-design-write-failed';
    const outcome = telemetry.succeeded
      ? `compensating rollback succeeded (${telemetry.restoredOps} of ${appliedOps.length} applied operation(s) reverted; FMS design restored to its pre-transaction state)`
      : `compensating rollback FAILED (${telemetry.restoredOps} of ${appliedOps.length} applied operation(s) reverted; ${telemetry.failures.length} failure(s): ${telemetry.failures.slice(0, 3).join('; ')}) — the hosted file may be partially modified`;
    throw new RemoteDesignRollbackError(status, code, `${original} — ${outcome}`, telemetry, err);
  };

  const putEntry = (targetKey: Buffer): RollbackPutEntry =>
    rollbackPlan.puts.get(hex(targetKey)) ?? { kind: 'put', targetKey, existed: false };
  const deleteEntry = (targetKey: Buffer): RollbackDeleteEntry =>
    rollbackPlan.deletes.get(hex(targetKey)) ?? { kind: 'delete', targetKey, subtree: false, priorLeaves: [], capturedFrom: 'tree-walk' };

  // 5. Apply puts, deletes, header counters, then RCUpdateTable (0x49) for touched base tables.
  let inFlight: AppliedOp | undefined;
  try {
    for (const leaf of memberLeaves) {
      inFlight = { ...putEntry(leaf.targetKey), inFlight: true };
      await handle.client.uploadLeaf(leaf.targetKey, leaf.value);
      appliedOps.push(putEntry(leaf.targetKey));
      inFlight = undefined;
    }
    for (const del of plan.deletes) {
      inFlight = { ...deleteEntry(del.targetKey), inFlight: true };
      await handle.client.deleteKey(del.targetKey);
      appliedOps.push(deleteEntry(del.targetKey));
      inFlight = undefined;
    }
    for (const leaf of headerLeaves) {
      inFlight = { ...putEntry(leaf.targetKey), inFlight: true };
      await handle.client.uploadLeaf(leaf.targetKey, leaf.value);
      appliedOps.push(putEntry(leaf.targetKey));
      inFlight = undefined;
    }
    for (const tableId of planned.touchedTableIds) {
      const tableKey = encodeHbamKey([tableId]);
      await handle.client.updateTable(tableKey);
      appliedOps.push({ kind: 'update-table', tableId, tableKey });
    }
  } catch (err) {
    if (inFlight) appliedOps.push(inFlight);
    return rollbackAndThrow(err);
  }

  // 6. Live readback verification: re-materialize FmsWireSnapshot from FMS and verify BOTH
  //    (a) every non-deleted pre-existing table/TO/relationship is still intact (zero destructive overwrites)
  //    (b) every explicitly deleted object/cascade is absent and every created/updated object exists
  //    (c) every security catalog ([23]) put/delete leaf persisted byte-for-byte (including verifiers, status, CRCs).
  let fresh: FmsWireSnapshot;
  try {
    fresh = await fmsWire.refreshBindingSnapshot(binding);
    verifyRemoteReadback(planned.results, preExistingCatalog, fresh, plan);
  } catch (err) {
    return rollbackAndThrow(err);
  }

  const touchesSecurity = operations.some(
    (o) =>
      o.op === 'upsert_account' ||
      o.op === 'delete_account' ||
      o.op === 'upsert_privilege_set' ||
      o.op === 'delete_privilege_set' ||
      o.op === 'upsert_extended_privilege' ||
      o.op === 'delete_extended_privilege',
  );
  if (touchesSecurity) {
    const reconciled = reconcilePrincipalAfterSecurityChange(handle.snapshot, fresh, binding.principal, { remote: true });
    if (reconciled.ok) {
      binding.generation = fresh.generation.seq;
      binding.principal = reconciled.principal;
    } else {
      binding.generation = fresh.generation.seq;
      binding.principal = { ...binding.principal, generation: fresh.generation.seq, privilegeSetId: 0, layouts: undefined };
      fmsWire.disposeBinding(binding);
    }
  } else {
    binding.generation = fresh.generation.seq;
    binding.principal = { ...binding.principal, generation: fresh.generation.seq };
  }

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
  } finally {
    releasePre();
  }
}

/** Throws ClientError(502, 'remote-verify-failed') when the live readback does not match the committed plan. */
function verifyRemoteReadback(
  results: readonly DesignOperationResult[],
  preExistingCatalog: Catalog,
  fresh: FmsWireSnapshot,
  plan?: Pick<SafeWirePlan, 'leafPuts' | 'deletes'>,
): void {
  const preExistingTableIds = preExistingCatalog.tables.map((t) => t.id);
  const preExistingOccurrenceIds = preExistingCatalog.occurrences.map((o) => o.id);
  const preExistingRelationshipIds = preExistingCatalog.relationships.map((r) => r.id);
  const freshCatalog = fresh.catalog();

  const deletedTableIds = new Set<number>();
  const deletedOccurrenceIds = new Set<number>();
  const deletedRelationshipIds = new Set<number>();
  const deletedFieldKeys = new Set<string>();
  const deletedValueListIds = new Set<number>();
  for (const r of results) {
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
  const hasLayoutResult = results.some(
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
  const deletedAccountIds = new Set<number>();
  const deletedPrivilegeSetIds = new Set<number>();
  const deletedExtPrivIds = new Set<number>();
  const lastRelUpdateIdx = new Map<string, number>();
  const lastVlUpdateIdx = new Map<number, number>();
  const lastTableRenameIdx = new Map<number, number>();
  const lastOccRenameIdx = new Map<number, number>();
  const lastFieldUpdateIdx = new Map<string, number>();
  results.forEach((r, idx) => {
    const rec = r as Record<string, unknown>;
    if (r.op === 'delete_layout_object') deletedLayoutObjs.add(`${r.layoutId}:${r.objectId}`);
    if (r.op === 'delete_layout' && typeof r.layoutId === 'number') deletedLayoutIds.add(r.layoutId);
    if (r.op === 'delete_script' && typeof r.scriptId === 'number') deletedScriptIds.add(r.scriptId);
    if (r.op === 'delete_custom_function' && typeof rec.customFunctionId === 'number') deletedCfIds.add(rec.customFunctionId);
    if (r.op === 'delete_data_source' && typeof rec.dataSourceId === 'number') deletedDsIds.add(rec.dataSourceId);
    if (r.op === 'delete_account' && typeof rec.accountId === 'number') deletedAccountIds.add(rec.accountId);
    if (r.op === 'delete_privilege_set' && typeof rec.privilegeSetId === 'number') deletedPrivilegeSetIds.add(rec.privilegeSetId);
    if (r.op === 'delete_extended_privilege' && typeof rec.extendedPrivilegeId === 'number') deletedExtPrivIds.add(rec.extendedPrivilegeId);
    if (r.op === 'update_relationship') lastRelUpdateIdx.set(`${r.relationshipId}:${r.predicateIndex ?? 1}`, idx);
    if ((r.op === 'update_value_list' || r.op === 'upsert_value_list') && r.valueListId !== undefined) lastVlUpdateIdx.set(r.valueListId, idx);
    if (r.op === 'rename_table' && r.tableId !== undefined) lastTableRenameIdx.set(r.tableId, idx);
    if (r.op === 'update_table_occurrence' && r.occurrenceId !== undefined) lastOccRenameIdx.set(r.occurrenceId, idx);
    if ((r.op === 'create_field' || r.op === 'update_field') && r.tableId !== undefined && r.fieldId !== undefined) {
      lastFieldUpdateIdx.set(`${r.tableId}:${r.fieldId}`, idx);
    }
  });
  for (let idx = 0; idx < results.length; idx++) {
    const r = results[idx];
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
    } else if (r.op === 'upsert_account') {
      const accId = (r as Record<string, unknown>).accountId;
      if (typeof accId === 'number' && !deletedAccountIds.has(accId) && !freshSchema.accounts.some((x) => x.id === accId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: account ${accId} not found after commit`);
      }
    } else if (r.op === 'delete_account') {
      const accId = (r as Record<string, unknown>).accountId;
      if (typeof accId === 'number' && freshSchema.accounts.some((x) => x.id === accId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted account ${accId} still present`);
      }
    } else if (r.op === 'upsert_privilege_set') {
      const psId = (r as Record<string, unknown>).privilegeSetId;
      if (typeof psId === 'number' && !deletedPrivilegeSetIds.has(psId) && !freshSchema.privilegeSets.some((x) => x.id === psId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: privilege set ${psId} not found after commit`);
      }
    } else if (r.op === 'delete_privilege_set') {
      const psId = (r as Record<string, unknown>).privilegeSetId;
      if (typeof psId === 'number' && freshSchema.privilegeSets.some((x) => x.id === psId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted privilege set ${psId} still present`);
      }
    } else if (r.op === 'upsert_extended_privilege') {
      const epId = (r as Record<string, unknown>).extendedPrivilegeId;
      if (typeof epId === 'number' && !deletedExtPrivIds.has(epId) && !freshSchema.extendedPrivileges.some((x) => x.id === epId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: extended privilege ${epId} not found after commit`);
      }
    } else if (r.op === 'delete_extended_privilege') {
      const epId = (r as Record<string, unknown>).extendedPrivilegeId;
      if (typeof epId === 'number' && freshSchema.extendedPrivileges.some((x) => x.id === epId)) {
        throw new ClientError(502, 'remote-verify-failed', `FMS readback failed: deleted extended privilege ${epId} still present`);
      }
    }
  }

  // Exact byte-for-byte readback verification for every planned security catalog ([23]) put and delete leaf
  // (catches silently ignored renames, password verifier/status updates, record-access changes, memberships, and CRCs).
  if (plan) {
    const freshRoot = fresh.rootNode();
    const isSecurityPath = (fp: readonly Buffer[]) => fp.length >= 2 && fp[0].length === 1 && fp[0][0] === 23;
    for (const leaf of plan.leafPuts) {
      if (!isSecurityPath(leaf.fullPath)) continue;
      const got = readExistingLeafValue(freshRoot, leaf.fullPath);
      if (got === undefined || !bytesEqual(got, leaf.value)) {
        throw new ClientError(
          502,
          'remote-verify-failed',
          `FMS readback failed: security leaf ${hex(leaf.targetKey)} did not persist expected value`,
        );
      }
    }
    for (const del of plan.deletes) {
      if (!isSecurityPath(del.fullPath)) continue;
      if (del.subtree) {
        const node = nodeAt(freshRoot, del.fullPath);
        if (node && enumerateTreeLeaves(node, del.fullPath).length > 0) {
          throw new ClientError(
            502,
            'remote-verify-failed',
            `FMS readback failed: deleted security subtree ${hex(del.targetKey)} still has persisted leaves`,
          );
        }
      } else {
        const got = readExistingLeafValue(freshRoot, del.fullPath);
        if (got !== undefined) {
          throw new ClientError(
            502,
            'remote-verify-failed',
            `FMS readback failed: deleted security leaf ${hex(del.targetKey)} still present`,
          );
        }
      }
    }
  }

}
