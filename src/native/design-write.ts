// Native .fmp12 design write planner & candidate builder (WO-4 / R7: C2–C4).
//
// Builds a complete candidate `.fmp12` buffer purely from raw source bytes and typed design operations
// using `mutateCatalog()` in `catalog-chunks.ts`. Production code NEVER imports or executes `runtime/tools/`.
// Supports single-operation calls (C2/C3) and multi-operation atomic batches with transaction-local
// `$handle` references (C4). All operations are validated and verified by re-opening the candidate
// through the native reader before returning.

import { createHash, randomBytes } from 'node:crypto';
import { FmpDatabase, Node, bufferSource, buildTree, readLayoutDesigns, readRecords } from '../../vendor/fmp12-reader/src/index.ts';
import type { ReadSnapshot } from './read-snapshot.ts';
import { pathValue } from '../../vendor/fmp12-reader/src/chunks.ts';
import { NativeWriteError } from './blocks.ts';
import {
  catalogCollationWeights,
  decodeToSeg,
  encodeToRef,
  encodeToSeg,
  mutateCatalog,
  type CatalogEdit,
} from './catalog-chunks.ts';
import { decodeSerialKey, encodeSerialKey, encodeText } from './encode.ts';
import type { Snapshot } from './snapshot.ts';
import { encPathInt } from './split.ts';

export const R7_DESIGN_PROFILE_ID = 'r7-design/v1' as const;

export type IdOrHandle = number | string;

export interface AddTableFieldSpec {
  readonly handle?: string;
  readonly name: string;
  readonly type: 'text' | 'number';
  readonly index?: 'none' | 'minimal' | 'all';
}

export interface AddTableOperation {
  readonly op: 'add_table';
  readonly handle?: string;
  readonly name: string;
  readonly fields?: readonly AddTableFieldSpec[];
}

export interface AddFieldOperation {
  readonly op: 'add_field';
  readonly handle?: string;
  readonly tableId: IdOrHandle;
  readonly name: string;
  readonly type: 'text' | 'number';
  readonly index?: 'none' | 'minimal' | 'all';
  readonly required?: boolean;
  readonly unique?: boolean;
  readonly alwaysValidate?: boolean;
  // Unsupported options accepted on type level so runtime can refuse them with explicit error codes
  readonly strict?: boolean;
  readonly global?: boolean;
  readonly summary?: boolean;
  readonly repetitions?: number;
  readonly autoEnter?: unknown;
}

export interface UpdateFieldOptionsOperation {
  readonly op: 'update_field_options';
  readonly tableId: IdOrHandle;
  readonly fieldId: IdOrHandle;
  readonly required?: boolean;
  readonly unique?: boolean;
  readonly alwaysValidate?: boolean;
  readonly strict?: boolean;
  // Unsupported mutation fields explicitly refused if supplied
  readonly type?: unknown;
  readonly global?: unknown;
  readonly summary?: unknown;
  readonly repetitions?: unknown;
  readonly index?: unknown;
  readonly autoEnter?: unknown;
}

export interface AddTableOccurrenceOperation {
  readonly op: 'add_table_occurrence';
  readonly handle?: string;
  readonly name: string;
  readonly tableId: IdOrHandle;
  readonly bounds?: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
}

export interface AddRelationshipOperation {
  readonly op: 'add_relationship';
  readonly handle?: string;
  readonly leftOccurrenceId: IdOrHandle;
  readonly leftFieldId: IdOrHandle;
  readonly rightOccurrenceId: IdOrHandle;
  readonly rightFieldId: IdOrHandle;
  readonly operator?: string;
  readonly allowCreateLeft?: boolean;
  readonly allowCreateRight?: boolean;
  readonly deleteLeft?: boolean;
  readonly deleteRight?: boolean;
  readonly sortLeft?: boolean;
  readonly sortRight?: boolean;
}

export interface UpdateRelationshipOperation {
  readonly op: 'update_relationship';
  readonly relationshipId: IdOrHandle;
  readonly leftFieldId?: IdOrHandle;
  readonly rightFieldId?: IdOrHandle;
  readonly operator?: string;
  readonly predicateIndex?: number;
}

export interface UpdateValueListOperation {
  readonly op: 'update_value_list';
  readonly valueListId: IdOrHandle;
  readonly values: readonly string[];
}

// Extension hook type for C3+ operations registered by design-calc/design-script/design-layout/design-schema-ext/design-valuelist/etc.
export interface DesignExtensionOperation {
  readonly op: string;
  readonly handle?: string;
  readonly [k: string]: unknown;
}

export type DesignOperation =
  | AddTableOperation
  | AddFieldOperation
  | UpdateFieldOptionsOperation
  | AddTableOccurrenceOperation
  | AddRelationshipOperation
  | UpdateRelationshipOperation
  | UpdateValueListOperation
  | DesignExtensionOperation;

export interface DesignOperationResult {
  readonly op: string;
  readonly handle?: string;
  readonly id?: number;
  readonly tableId?: number;
  readonly fieldId?: number;
  readonly occurrenceId?: number;
  readonly relationshipId?: number;
  readonly leftFieldId?: number;
  readonly rightFieldId?: number;
  readonly operator?: string;
  readonly predicateIndex?: number;
  readonly valueListId?: number;
  readonly values?: readonly string[];
  readonly scriptId?: number;
  readonly layoutId?: number;
  readonly objectId?: number;
  readonly name?: string;
  readonly fields?: readonly { readonly id: number; readonly name: string; readonly handle?: string }[];
}

export type DesignPlanResult =
  | {
      readonly ok: true;
      readonly candidate: Buffer;
      readonly candidateSha256: string;
      readonly results: readonly DesignOperationResult[];
      readonly handles: Readonly<Record<string, number>>;
      readonly dirty: readonly number[];
      readonly newBlocks: readonly number[];
      readonly scn: number;
    }
  | {
      readonly ok: false;
      readonly category: 'validation-error' | 'conflict' | 'unsupported' | 'internal-error';
      readonly code: string;
      readonly message: string;
    };

export interface VirtualTableState {
  id: number;
  name: string;
  rowCount: number;
  /** False when planning against a remote tree whose records for this table have not been materialized. */
  recordsKnown: boolean;
  maxFieldId: number;
  fieldCount: number;
  fieldCatalogModCount: number;
  fields: Map<
    number,
    {
      id: number;
      name: string;
      kind: 'normal' | 'calculation' | 'summary';
      type: string;
      k2: Buffer;
      index: 'none' | 'minimal' | 'all';
    }
  >;
}

export interface VirtualOccurrenceState {
  id: number;
  name: string;
  tableId: number;
  modCount: number;
}

export interface VirtualRelationshipState {
  id: number;
  leftOccurrenceId: number;
  rightOccurrenceId: number;
  leftFieldId: number;
  rightFieldId: number;
  modCount: number;
  predicates: Map<number, { leftFieldId: number; rightFieldId: number; operator: string }>;
}

export type DesignTreeSource = FmpDatabase | Node;

export interface DesignPlanningContext {
  readonly db: DesignTreeSource;
  readonly source: Buffer;
  readonly snapshot: ReadSnapshot;
  readonly accountName: string;
  readonly timestampBytes: Buffer;
  readonly tables: Map<number, VirtualTableState>;
  readonly occurrences: Map<number, VirtualOccurrenceState>;
  readonly relationships: Map<number, VirtualRelationshipState>;
  readonly handles: Map<string, number>;
  readonly edits: CatalogEdit[];
  readonly results: DesignOperationResult[];
  resolveId(ref: IdOrHandle, label: string): number;
  registerHandle(handle: string | undefined, id: number): void;
  fail(category: 'validation-error' | 'conflict' | 'unsupported', code: string, message: string): never;
}

export type DesignExtensionHandler = (op: DesignExtensionOperation, ctx: DesignPlanningContext) => void;

const EXTENSION_HANDLERS = new Map<string, DesignExtensionHandler>();

export function registerDesignExtension(opName: string, handler: DesignExtensionHandler): void {
  EXTENSION_HANDLERS.set(opName, handler);
}

class DesignPlanFailure extends Error {
  readonly category: 'validation-error' | 'conflict' | 'unsupported';
  readonly code: string;
  constructor(category: 'validation-error' | 'conflict' | 'unsupported', code: string, message: string) {
    super(message);
    this.category = category;
    this.code = code;
  }
}

export function randomUuid16(): Buffer {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return b;
}

export function readNode(db: DesignTreeSource, ...prefix: number[]): Node | undefined {
  const root = db instanceof Node ? db : buildTree(db.file, () => true, db.file.chunks(undefined, prefix));
  let cur: Node | undefined = root;
  for (const seg of prefix) {
    cur = cur?.child(seg);
    if (!cur) return undefined;
  }
  return cur;
}

/**
 * Encodes current UTC time into FileMaker's 8-byte catalog timestamp (u64 BE: seconds since 0001-01-01
 * scaled/shifted — or copies a valid existing FileMaker catalog timestamp when present and advances by 1
 * tick so `FMDeveloperTool --saveAsXML` always renders a valid ISO timestamp).
 */
export function catalogTimestampBytes(db: DesignTreeSource): Buffer {
  const tablesNode = readNode(db, 3, 16, 5);
  if (tablesNode) {
    for (const child of tablesNode.children.values()) {
      const ts = child.kv.get(31875);
      if (ts && ts.length === 8) {
        const out = Buffer.from(ts);
        // Advance low u32 BE by 1 second so modification timestamp strictly moves forward
        const lo = out.readUInt32BE(4);
        out.writeUInt32BE((lo + 1) >>> 0, 4);
        return out;
      }
    }
  }
  return Buffer.from('079fab0d80042556', 'hex');
}

export function u32be(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function validateCatalogName(name: unknown, kind: string): string {
  if (typeof name !== 'string') {
    throw new DesignPlanFailure('validation-error', `invalid-${kind}-name`, `${kind} name must be a string`);
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    throw new DesignPlanFailure('validation-error', `invalid-${kind}-name`, `${kind} name must be 1..64 characters`);
  }
  if (trimmed !== name) {
    throw new DesignPlanFailure('validation-error', `invalid-${kind}-name`, `${kind} name must not have leading or trailing whitespace`);
  }
  // Ensure name encodes cleanly in FileMaker's SCSU default window and English collation weights
  try {
    encodeText(name);
    catalogCollationWeights(name);
  } catch (err) {
    throw new DesignPlanFailure(
      'unsupported',
      'unsupported-catalog-name-characters',
      err instanceof Error ? err.message : `unsupported ${kind} name characters`,
    );
  }
  return name;
}

function buildFieldK2(opts: {
  kind: 'normal' | 'calculation';
  type: 'text' | 'number';
  index: 'none' | 'minimal' | 'all';
  unstored?: boolean;
  required?: boolean;
  unique?: boolean;
  alwaysValidate?: boolean;
  strict?: boolean;
}): Buffer {
  const k2 = Buffer.alloc(26);
  k2[0] = opts.kind === 'calculation' ? 2 : 1;
  k2[1] = opts.type === 'number' ? 2 : 1;
  k2[7] = 0x15; // English language id 21
  if (opts.kind === 'normal') {
    if (opts.index === 'minimal') k2[8] = 0x80;
    else if (opts.index === 'all') k2[8] = opts.type === 'text' ? 0xa0 : 0x80;
    else k2[8] = 0x40; // no auto-index
  } else {
    k2[8] = 0x00;
    k2[9] = opts.unstored ? 0x02 : 0x00;
  }
  if (opts.alwaysValidate) k2[14] |= 0x04;
  if (opts.strict) k2[15] |= 0x04;
  if (opts.required) k2[15] |= 0x08;
  if (opts.unique) k2[15] |= 0x10;
  k2.writeUInt32BE(1, 16); // default serial increment 1 (matches FileMaker XML output)
  k2.writeUInt16BE(1, 24); // repetitions = 1
  return k2;
}

function fieldTypeTag(type: 'text' | 'number'): number {
  return type === 'number' ? 0x08 : 0x04;
}

function addFieldChunks(
  edits: CatalogEdit[],
  tableId: number,
  fieldId: number,
  name: string,
  kind: 'normal' | 'calculation',
  type: 'text' | 'number',
  k2: Buffer,
  index: 'none' | 'minimal' | 'all',
  isEmptyTable: boolean,
  accountName: string,
  timestampBytes: Buffer,
  ordinal = fieldId,
): void {
  const T = encPathInt(tableId);
  const F = encPathInt(fieldId);
  const SF = encodeSerialKey(fieldId);
  const cw = catalogCollationWeights(name);

  edits.push(
    {
      op: 'put',
      path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(1)],
      key: { kind: 'kvlong', key: Buffer.concat([cw, Buffer.of(0, 0, 0)]) },
      data: SF,
    },
    {
      op: 'put',
      path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(3)],
      key: { kind: 'kvlong', key: u32be(ordinal) },
      data: SF,
    },
    {
      op: 'put',
      path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(6)],
      key: { kind: 'kvlong', key: Buffer.concat([Buffer.of(kind === 'calculation' ? 2 : 1, fieldTypeTag(type)), cw, Buffer.of(0, 0)]) },
      data: SF,
    },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 2 }, data: k2 },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 16 }, data: encodeText(name) },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 216 }, data: randomUuid16() },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 217 }, data: randomUuid16() },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(accountName) },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 31875, wide: true }, data: timestampBytes },
  );

  // For empty tables with indexed fields, initialize empty value/word index counter chunks [T, 1, F]
  // matching FileMaker's schema-empty state so write-plan.ts admits first-row inserts immediately.
  if (isEmptyTable && kind === 'normal' && index !== 'none') {
    edits.push({
      op: 'put',
      path: [T, Buffer.of(1), F],
      key: { kind: 'kv', key: 16 },
      data: Buffer.alloc(16),
    });
    if (index === 'all' && type === 'text') {
      edits.push({
        op: 'put',
        path: [T, Buffer.of(1), F],
        key: { kind: 'kv', key: 17 },
        data: Buffer.alloc(16),
      });
    }
  }
}

/**
 * Rebuilds the undirected reachability routing table at `[03, 11, 01, 08, D(TO)]` for all
 * table occurrences connected by the new relationship (BFS first-hop pairs `<D(otherTO)> <S(firstRelId)>`).
 */
function emitReachabilityUpdates(
  edits: CatalogEdit[],
  occurrences: ReadonlyMap<number, VirtualOccurrenceState>,
  relationships: ReadonlyMap<number, VirtualRelationshipState>,
  touchedPair: readonly [number, number],
  db: FmpDatabase,
): void {
  // Build undirected adjacency list: toId -> Array<{ neighbor: number; relId: number }>
  const adj = new Map<number, { neighbor: number; relId: number }[]>();
  for (const id of occurrences.keys()) adj.set(id, []);
  for (const r of relationships.values()) {
    adj.get(r.leftOccurrenceId)?.push({ neighbor: r.rightOccurrenceId, relId: r.id });
    adj.get(r.rightOccurrenceId)?.push({ neighbor: r.leftOccurrenceId, relId: r.id });
  }

  // Find connected component containing touchedPair[0]
  const comp = new Set<number>();
  const q = [touchedPair[0]];
  comp.add(touchedPair[0]);
  while (q.length > 0) {
    const cur = q.shift()!;
    for (const e of adj.get(cur) ?? []) {
      if (!comp.has(e.neighbor)) {
        comp.add(e.neighbor);
        q.push(e.neighbor);
      }
    }
  }

  // For each node in the component, compute BFS first-hop relationship ID to every other node in the component
  for (const src of comp) {
    const firstHop = new Map<number, number>();
    const bfs: { node: number; firstRel: number }[] = [];
    for (const e of adj.get(src) ?? []) {
      if (!firstHop.has(e.neighbor)) {
        firstHop.set(e.neighbor, e.relId);
        bfs.push({ node: e.neighbor, firstRel: e.relId });
      }
    }
    while (bfs.length > 0) {
      const { node, firstRel } = bfs.shift()!;
      for (const e of adj.get(node) ?? []) {
        if (e.neighbor !== src && !firstHop.has(e.neighbor)) {
          firstHop.set(e.neighbor, firstRel);
          bfs.push({ node: e.neighbor, firstRel });
        }
      }
    }
    const existingNode = readNode(db, 3, 17, 1, 8)?.children.get(src);
    const existingHexes = new Set<string>([
      ...(existingNode?.data ?? []).map((d) => Buffer.from(d).toString('hex')),
      ...(existingNode?.kvLong ?? []).map((e) => Buffer.concat([e.key, e.data]).toString('hex')),
    ]);
    const srcSeg = encodeToSeg(src);
    for (const [dst, hopRel] of firstHop) {
      const dstSeg = encodeToSeg(dst);
      const hopSer = encodeSerialKey(hopRel);
      const payloadHex = Buffer.concat([dstSeg, hopSer]).toString('hex');
      if (!existingHexes.has(payloadHex)) {
        edits.push({
          op: 'put',
          path: [Buffer.of(3), Buffer.of(17), Buffer.of(1), Buffer.of(8), srcSeg],
          key: { kind: 'kvlong', key: dstSeg },
          data: hopSer,
        });
      }
    }
  }
}

function readSerialOrDefault(buf: Uint8Array | undefined, fallback: number): number {
  if (!buf || buf.length < 2) return fallback;
  try {
    return decodeSerialKey(buf);
  } catch {
    return fallback;
  }
}

function hasPathBetween(
  relationships: ReadonlyMap<number, VirtualRelationshipState>,
  start: number,
  target: number,
): boolean {
  const seen = new Set<number>([start]);
  const q = [start];
  while (q.length > 0) {
    const cur = q.shift()!;
    if (cur === target) return true;
    for (const r of relationships.values()) {
      const next = r.leftOccurrenceId === cur ? r.rightOccurrenceId : r.rightOccurrenceId === cur ? r.leftOccurrenceId : undefined;
      if (next !== undefined && !seen.has(next)) {
        seen.add(next);
        q.push(next);
      }
    }
  }
  return false;
}

export type DesignEditsPlanResult =
  | {
      readonly ok: true;
      readonly edits: readonly CatalogEdit[];
      readonly results: readonly DesignOperationResult[];
      readonly handles: Readonly<Record<string, number>>;
      readonly touchedTableIds: readonly number[];
    }
  | {
      readonly ok: false;
      readonly category: 'validation-error' | 'conflict' | 'unsupported' | 'internal-error';
      readonly code: string;
      readonly message: string;
    };

export interface RemoteTableRecordSample {
  readonly id: number;
  readonly values: ReadonlyMap<number, readonly unknown[]>;
}

/**
 * Plans typed design operations against either a local FmpDatabase or a remote FMS Node tree,
 * returning the canonical HBAM `CatalogEdit[]` batch without touching disk blocks.
 */
export function planDesignEdits(
  db: DesignTreeSource,
  snapshot: ReadSnapshot,
  operations: readonly DesignOperation[],
  accountName: string,
  source: Buffer = Buffer.alloc(0),
  remoteTableRecords?: ReadonlyMap<number, readonly RemoteTableRecordSample[]>,
): DesignEditsPlanResult {
  if (!Array.isArray(operations) || operations.length === 0) {
    return { ok: false, category: 'validation-error', code: 'empty-design-operations', message: 'at least one design operation is required' };
  }
  if (operations.length > 128) {
    return { ok: false, category: 'validation-error', code: 'too-many-design-operations', message: 'at most 128 design operations per transaction' };
  }

  const timestampBytes = catalogTimestampBytes(db);

  // Build mutable virtual catalog state from current native bytes
  const tables = new Map<number, VirtualTableState>();
  const catalog = snapshot.catalog();
  for (const t of catalog.tables) {
    const hdr = readNode(db, t.id, 3, 1);
    const defs = readNode(db, t.id, 3, 5);
    const maxFieldId = Math.max(
      readSerialOrDefault(hdr?.kv.get(0), 0),
      ...t.fields.map((f) => f.id),
    );
    const fieldCount = hdr?.kv.get(4)?.length === 4 ? Buffer.from(hdr.kv.get(4)!).readUInt32BE(0) : t.fields.length;
    const fieldCatalogModCount = readSerialOrDefault(hdr?.kv.get(252), 1);
    const fieldIdsSet = new Set(t.fields.map((f) => f.id));
    let rowCount: number;
    let recordsKnown: boolean;
    if (db instanceof Node) {
      const remoteRecs = remoteTableRecords?.get(t.id);
      recordsKnown = remoteRecs !== undefined;
      rowCount = remoteRecs ? remoteRecs.length : 0;
    } else {
      recordsKnown = true;
      rowCount = [...readRecords(db.file, t.id, fieldIdsSet)].length;
    }
    const fieldsMap = new Map<number, VirtualTableState['fields'] extends Map<number, infer V> ? V : never>();
    for (const f of t.fields) {
      const fNode = defs?.child(f.id);
      const rawK2 = fNode?.kv.get(2);
      const k2 = rawK2 ? Buffer.from(rawK2) : Buffer.alloc(26);
      const idxByte = k2[8] ?? 0;
      const idx: 'none' | 'minimal' | 'all' =
        (idxByte & 0x20) !== 0 ? 'all' : (idxByte & 0x80) !== 0 ? 'minimal' : 'none';
      const kind: 'normal' | 'calculation' | 'summary' =
        k2[0] === 2 ? 'calculation' : k2[0] === 3 ? 'summary' : 'normal';
      fieldsMap.set(f.id, {
        id: f.id,
        name: f.name,
        kind,
        type: f.type,
        k2,
        index: idx,
      });
    }
    tables.set(t.id, {
      id: t.id,
      name: t.name,
      rowCount,
      recordsKnown,
      maxFieldId,
      fieldCount,
      fieldCatalogModCount,
      fields: fieldsMap,
    });
  }

  const occurrences = new Map<number, VirtualOccurrenceState>();
  const toDefs = readNode(db, 3, 17, 5);
  for (const o of catalog.occurrences) {
    const oNode = toDefs?.children.get(o.id - 0x104000) ?? toDefs?.children.get(o.id);
    occurrences.set(o.id, {
      id: o.id,
      name: o.name,
      tableId: o.tableId,
      modCount: readSerialOrDefault(oNode?.kv.get(252), 1),
    });
  }

  const relationships = new Map<number, VirtualRelationshipState>();
  const relDefs = readNode(db, 3, 251, 5);
  for (const r of catalog.relationships) {
    const rNode = relDefs?.child(r.id);
    const predMap = new Map<number, { leftFieldId: number; rightFieldId: number; operator: string }>();
    const kvKeys = [...(rNode?.child(3)?.kv.keys() ?? [])].sort((a, b) => a - b);
    r.predicates.forEach((p, idx) => {
      const k = kvKeys[idx] ?? idx + 1;
      predMap.set(k, {
        leftFieldId: p.leftFieldId,
        rightFieldId: p.rightFieldId,
        operator: p.operator ?? '=',
      });
    });
    relationships.set(r.id, {
      id: r.id,
      leftOccurrenceId: r.leftOccurrenceId,
      rightOccurrenceId: r.rightOccurrenceId,
      leftFieldId: r.predicates[0]?.leftFieldId ?? 0,
      rightFieldId: r.predicates[0]?.rightFieldId ?? 0,
      modCount: readSerialOrDefault(rNode?.kv.get(252), 1),
      predicates: predMap,
    });
  }
  const valueListModCounts = new Map<number, number>();
  const vlDefs = readNode(db, 33, 5);
  for (const vl of snapshot.designSchema().valueLists ?? []) {
    valueListModCounts.set(vl.id, readSerialOrDefault(vlDefs?.child(vl.id)?.kv.get(252), 1));
  }
  const tableCatHdr = readNode(db, 3, 16, 1);
  let tableCount = tableCatHdr?.kv.get(4)?.length === 4 ? Buffer.from(tableCatHdr.kv.get(4)!).readUInt32BE(0) : tables.size;
  let maxTableId = Math.max(129, ...tables.keys());

  const toCatHdr = readNode(db, 3, 17, 1);
  let toCount = toCatHdr?.kv.get(4)?.length === 4 ? Buffer.from(toCatHdr.kv.get(4)!).readUInt32BE(0) : occurrences.size;
  let maxToId = Math.max(129, ...occurrences.keys());
  const toK0Raw = toCatHdr?.kv.get(0);
  if (toK0Raw && toK0Raw.length === 4 && toK0Raw[0] === 3) {
    const dec = decodeToSeg(toK0Raw.subarray(1));
    if (dec !== undefined) maxToId = Math.max(maxToId, dec);
  }

  const relCatHdr = readNode(db, 3, 251, 1);
  let relCount = relCatHdr?.kv.get(4)?.length === 4 ? Buffer.from(relCatHdr.kv.get(4)!).readUInt32BE(0) : relationships.size;
  let maxRelId = Math.max(
    readSerialOrDefault(relCatHdr?.kv.get(0), 0),
    ...relationships.keys(),
    ...(relDefs ? [...relDefs.children.keys()] : []),
  );

  const handles = new Map<string, number>();
  const edits: CatalogEdit[] = [];
  const results: DesignOperationResult[] = [];

  const ctx: DesignPlanningContext = {
    db,
    source,
    snapshot,
    accountName,
    timestampBytes,
    tables,
    occurrences,
    relationships,
    handles,
    edits,
    results,
    resolveId(ref: IdOrHandle, label: string): number {
      if (typeof ref === 'number') {
        if (!Number.isInteger(ref) || ref <= 0) {
          throw new DesignPlanFailure('validation-error', `invalid-${label}`, `${label} must be a positive integer`);
        }
        return ref;
      }
      if (typeof ref === 'string' && ref.startsWith('$') && ref.length > 1) {
        const key = ref.slice(1);
        const resolved = handles.get(key);
        if (resolved === undefined) {
          throw new DesignPlanFailure('validation-error', 'unknown-handle', `unresolved transaction handle ${ref} for ${label}`);
        }
        return resolved;
      }
      throw new DesignPlanFailure('validation-error', `invalid-${label}`, `${label} must be a positive integer or $handle`);
    },
    registerHandle(handle: string | undefined, id: number): void {
      if (handle === undefined) return;
      if (typeof handle !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(handle)) {
        throw new DesignPlanFailure('validation-error', 'invalid-handle', `invalid handle name ${JSON.stringify(handle)}`);
      }
      if (handles.has(handle)) {
        throw new DesignPlanFailure('conflict', 'duplicate-handle', `duplicate transaction handle "${handle}"`);
      }
      handles.set(handle, id);
    },
    fail(category, code, message): never {
      throw new DesignPlanFailure(category, code, message);
    },
  };

  try {
    for (const rawOp of operations) {
      if (!rawOp || typeof rawOp !== 'object' || typeof rawOp.op !== 'string') {
        ctx.fail('validation-error', 'invalid-design-operation', 'each design operation must be an object with an op string');
      }

      if (rawOp.op === 'add_table') {
        const op = rawOp as AddTableOperation;
        const name = validateCatalogName(op.name, 'table');
        for (const t of tables.values()) {
          if (t.name.toLowerCase() === name.toLowerCase()) {
            ctx.fail('conflict', 'duplicate-table-name', `table "${name}" already exists`);
          }
        }
        const initialFields = op.fields ?? [];
        if (!Array.isArray(initialFields)) {
          ctx.fail('validation-error', 'invalid-fields', 'fields must be an array');
        }
        const seenNames = new Set<string>();
        for (const f of initialFields) {
          if (!f || typeof f !== 'object') ctx.fail('validation-error', 'invalid-field', 'invalid field spec');
          const fname = validateCatalogName(f.name, 'field');
          if (seenNames.has(fname.toLowerCase())) {
            ctx.fail('conflict', 'duplicate-field-name', `duplicate field "${fname}" in table "${name}"`);
          }
          seenNames.add(fname.toLowerCase());
          if (f.type !== 'text' && f.type !== 'number') {
            ctx.fail('unsupported', 'unsupported-field-type', `field type "${String(f.type)}" is not supported in C2`);
          }
          if (f.index !== undefined && f.index !== 'none' && f.index !== 'minimal' && f.index !== 'all') {
            ctx.fail('unsupported', 'unsupported-field-index', `field index "${String(f.index)}" is not supported`);
          }
        }

        const tableId = ++maxTableId;
        tableCount = tables.size + 1;
        ctx.registerHandle(op.handle, tableId);

        const T = encPathInt(tableId);
        const ST = encodeSerialKey(tableId);
        const cw = catalogCollationWeights(name);

        // Update base table catalog header + name/ordinal indexes + definition
        const tblHdrMod = readSerialOrDefault(readNode(db, 3, 16, 1)?.kv.get(252), 0) + 1;
        edits.push(
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(1)], key: { kind: 'kv', key: 0 }, data: ST },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(1)], key: { kind: 'kv', key: 4 }, data: u32be(tableCount) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(tblHdrMod) },
          {
            op: 'put',
            path: [Buffer.of(3), Buffer.of(16), Buffer.of(1), Buffer.of(1)],
            key: { kind: 'kvlong', key: Buffer.concat([cw, Buffer.of(0, 0, 0)]) },
            data: ST,
          },
          {
            op: 'put',
            path: [Buffer.of(3), Buffer.of(16), Buffer.of(1), Buffer.of(3)],
            key: { kind: 'kvlong', key: u32be(tableCount) },
            data: ST,
          },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(5), T], key: { kind: 'kv', key: 16 }, data: encodeText(name) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(5), T], key: { kind: 'kv', key: 216 }, data: randomUuid16() },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(5), T], key: { kind: 'kv', key: 217 }, data: randomUuid16() },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(5), T], key: { kind: 'kv', key: 251 }, data: u32be(1) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(5), T], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(5), T], key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(5), T], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(accountName) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(16), Buffer.of(5), T], key: { kind: 'kv', key: 31875, wide: true }, data: timestampBytes },
        );

        // Initialize table field catalog header [T, 3, 1]
        const fieldsMap: VirtualTableState['fields'] = new Map();
        const createdFields: { id: number; name: string; handle?: string }[] = [];
        edits.push(
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(initialFields.length) },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 4 }, data: u32be(initialFields.length) },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 216 }, data: randomUuid16() },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(accountName) },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 31875, wide: true }, data: timestampBytes },
        );

        for (let i = 0; i < initialFields.length; i++) {
          const fSpec = initialFields[i];
          const fid = i + 1;
          const idx = fSpec.index ?? 'minimal';
          const k2 = buildFieldK2({ kind: 'normal', type: fSpec.type, index: idx });
          addFieldChunks(edits, tableId, fid, fSpec.name, 'normal', fSpec.type, k2, idx, true, accountName, timestampBytes);
          ctx.registerHandle(fSpec.handle, fid);
          fieldsMap.set(fid, { id: fid, name: fSpec.name, kind: 'normal', type: fSpec.type, k2, index: idx });
          createdFields.push({ id: fid, name: fSpec.name, ...(fSpec.handle ? { handle: fSpec.handle } : {}) });
        }

        tables.set(tableId, {
          id: tableId,
          name,
          rowCount: 0,
          recordsKnown: true,
          maxFieldId: initialFields.length,
          fieldCount: initialFields.length,
          fieldCatalogModCount: 1,
          fields: fieldsMap,
        });

        results.push({
          op: 'add_table',
          ...(op.handle ? { handle: op.handle } : {}),
          id: tableId,
          tableId,
          name,
          fields: createdFields,
        });
      } else if (rawOp.op === 'add_field') {
        const op = rawOp as AddFieldOperation;
        if (op.global) ctx.fail('unsupported', 'unsupported-field-option', 'global storage is not supported in C2');
        if (op.summary) ctx.fail('unsupported', 'unsupported-field-option', 'summary fields are not supported in C2');
        if (op.repetitions !== undefined && op.repetitions !== 1) {
          ctx.fail('unsupported', 'unsupported-field-option', 'repeating fields (repetitions != 1) are not supported');
        }
        if (op.autoEnter !== undefined && op.autoEnter !== null) {
          ctx.fail('unsupported', 'unsupported-field-option', 'auto-enter options are not supported in C2');
        }
        if (op.strict === false && (op.required || op.unique)) {
          ctx.fail('unsupported', 'unsupported-field-option', 'non-strict (allowOverride=true) validation is not supported by the active record writer profile');
        }
        if (op.required && op.type !== 'text') {
          ctx.fail('unsupported', 'unsupported-required-non-text', 'required (notEmpty) validation is supported only on text fields in the active record writer profile');
        }
        if (op.required && op.unique) {
          ctx.fail('unsupported', 'unsupported-field-option', 'combining required and unique on one field is not supported by the active record writer profile');
        }
        if (op.type !== 'text' && op.type !== 'number') {
          ctx.fail('unsupported', 'unsupported-field-type', `field type "${String(op.type)}" is not supported (supported: text, number)`);
        }

        const tableId = ctx.resolveId(op.tableId, 'tableId');
        const table = tables.get(tableId);
        if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);

        const name = validateCatalogName(op.name, 'field');
        for (const f of table.fields.values()) {
          if (f.name.toLowerCase() === name.toLowerCase()) {
            ctx.fail('conflict', 'duplicate-field-name', `field "${name}" already exists on table "${table.name}"`);
          }
        }

        if (!table.recordsKnown) {
          ctx.fail('unsupported', 'remote-records-not-materialized', `cannot add field "${name}" to table "${table.name}" because existing records are not materialized`);
        }
        if (op.required && table.rowCount > 0) {
          ctx.fail('conflict', 'existing-records-violate-required', `cannot add required field "${name}" to populated table "${table.name}" (${table.rowCount} existing rows have no value)`);
        }

        const requestedIndex = op.index ?? (table.rowCount === 0 ? 'minimal' : 'none');
        if (requestedIndex !== 'none' && requestedIndex !== 'minimal' && requestedIndex !== 'all') {
          ctx.fail('unsupported', 'unsupported-field-index', `field index "${String(requestedIndex)}" is not supported`);
        }
        if (table.rowCount > 0 && requestedIndex !== 'none') {
          ctx.fail('unsupported', 'index-rebuild-on-populated-table-unsupported', `adding an indexed field to populated table "${table.name}" requires an index rebuild (use index: "none")`);
        }

        const fieldId = ++table.maxFieldId;
        table.fieldCount = table.fields.size + 1;
        table.fieldCatalogModCount += 1;
        ctx.registerHandle(op.handle, fieldId);

        const k2 = buildFieldK2({
          kind: 'normal',
          type: op.type,
          index: requestedIndex,
          required: Boolean(op.required),
          unique: Boolean(op.unique),
          alwaysValidate: Boolean(op.alwaysValidate),
          strict: op.strict ?? Boolean(op.required || op.unique),
        });

        const T = encPathInt(tableId);
        edits.push(
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(table.maxFieldId) },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 4 }, data: u32be(table.fieldCount) },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(table.fieldCatalogModCount) },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 31875, wide: true }, data: timestampBytes },
        );
        addFieldChunks(edits, tableId, fieldId, name, 'normal', op.type, k2, requestedIndex, table.rowCount === 0, accountName, timestampBytes, table.fieldCount);

        table.fields.set(fieldId, { id: fieldId, name, kind: 'normal', type: op.type, k2, index: requestedIndex });
        results.push({
          op: 'add_field',
          ...(op.handle ? { handle: op.handle } : {}),
          id: fieldId,
          tableId,
          fieldId,
          name,
        });
      } else if (rawOp.op === 'update_field_options') {
        const op = rawOp as UpdateFieldOptionsOperation;
        if (op.type !== undefined) ctx.fail('unsupported', 'unsupported-field-option-change', 'changing field data type is not supported');
        if (op.global !== undefined) ctx.fail('unsupported', 'unsupported-field-option-change', 'changing global storage is not supported');
        if (op.summary !== undefined) ctx.fail('unsupported', 'unsupported-field-option-change', 'changing summary storage is not supported');
        if (op.repetitions !== undefined) ctx.fail('unsupported', 'unsupported-field-option-change', 'changing repetitions is not supported');
        if (op.index !== undefined) ctx.fail('unsupported', 'unsupported-field-option-change', 'changing field indexing on an existing field is not supported');
        if (op.autoEnter !== undefined) ctx.fail('unsupported', 'unsupported-field-option-change', 'changing auto-enter options is not supported');
        if (op.required === undefined && op.unique === undefined && op.alwaysValidate === undefined && op.strict === undefined) {
          ctx.fail('validation-error', 'no-options-specified', 'update_field_options requires at least one of required, unique, alwaysValidate, strict');
        }

        const tableId = ctx.resolveId(op.tableId, 'tableId');
        const fieldId = ctx.resolveId(op.fieldId, 'fieldId');
        const table = tables.get(tableId);
        if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);
        const field = table.fields.get(fieldId);
        if (!field) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist on table ${tableId}`);
        if (field.kind !== 'normal' || (field.type !== 'text' && field.type !== 'number')) {
          ctx.fail('unsupported', 'unsupported-field-for-options', `field "${field.name}" (${field.kind}/${field.type}) cannot have validation options updated`);
        }

        const nextK2 = Buffer.from(field.k2);
        if (op.alwaysValidate !== undefined) {
          if (op.alwaysValidate) nextK2[14] |= 0x04;
          else nextK2[14] &= ~0x04;
        }
        if (op.required !== undefined) {
          if (op.required) nextK2[15] |= 0x08;
          else nextK2[15] &= ~0x08;
        }
        if (op.unique !== undefined) {
          if (op.unique) nextK2[15] |= 0x10;
          else nextK2[15] &= ~0x10;
        }
        const willBeRequired = (nextK2[15] & 0x08) !== 0;
        const willBeUnique = (nextK2[15] & 0x10) !== 0;
        if (willBeRequired && field.type !== 'text') {
          ctx.fail('unsupported', 'unsupported-required-non-text', 'required (notEmpty) validation is supported only on text fields in the active record writer profile');
        }
        if (willBeRequired && willBeUnique) {
          ctx.fail('unsupported', 'unsupported-field-option', 'combining required and unique on one field is not supported by the active record writer profile');
        }
        if (op.strict === false && (willBeRequired || willBeUnique)) {
          ctx.fail('unsupported', 'unsupported-field-option', 'non-strict (allowOverride=true) validation is not supported by the active record writer profile');
        }
        const effectiveStrict = op.strict ?? (willBeRequired || willBeUnique);
        if (effectiveStrict) nextK2[15] |= 0x04;
        else nextK2[15] &= ~0x04;

        // Preflight existing records before strengthening constraints
        if (op.required === true || op.unique === true) {
          if (!table.recordsKnown) {
            ctx.fail('unsupported', 'remote-records-not-materialized', `cannot validate constraint on "${field.name}" because existing records on table "${table.name}" are not materialized`);
          }
          if (table.rowCount > 0) {
            const seen = new Set<string>();
            const fieldIdsSet = new Set(table.fields.keys());
            const recsIterable: Iterable<RemoteTableRecordSample> =
              db instanceof Node
                ? (remoteTableRecords?.get(tableId) ?? [])
                : readRecords(db.file, tableId, fieldIdsSet);
            for (const rec of recsIterable) {
              const rawVal = rec.values.get(fieldId)?.[0];
              const strVal = rawVal === undefined || rawVal === null ? '' : String(rawVal);
              if (op.required === true && strVal.length === 0) {
                ctx.fail(
                  'conflict',
                  'existing-records-violate-required',
                  `existing record ${rec.id} has an empty value for "${field.name}"`,
                );
              }
              if (op.unique === true && strVal.length > 0) {
                const norm = field.type === 'text' ? strVal.toLowerCase() : String(Number(strVal));
                if (seen.has(norm)) {
                  ctx.fail(
                    'conflict',
                    'existing-records-violate-unique',
                    `existing records contain duplicate value for "${field.name}"`,
                  );
                }
                seen.add(norm);
              }
            }
          }
        }

        field.k2 = nextK2;
        table.fieldCatalogModCount += 1;
        const T = encPathInt(tableId);
        const F = encPathInt(fieldId);
        edits.push(
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 2 }, data: nextK2 },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 31875, wide: true }, data: timestampBytes },
          { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(table.fieldCatalogModCount) },
        );
        results.push({ op: 'update_field_options', tableId, fieldId, name: field.name });
      } else if (rawOp.op === 'add_table_occurrence') {
        const op = rawOp as AddTableOccurrenceOperation;
        const name = validateCatalogName(op.name, 'table-occurrence');
        for (const o of occurrences.values()) {
          if (o.name.toLowerCase() === name.toLowerCase()) {
            ctx.fail('conflict', 'duplicate-occurrence-name', `table occurrence "${name}" already exists`);
          }
        }
        const tableId = ctx.resolveId(op.tableId, 'tableId');
        if (!tables.has(tableId)) {
          ctx.fail('validation-error', 'unknown-table', `base table ${tableId} does not exist`);
        }

        const toId = ++maxToId;
        toCount = occurrences.size + 1;
        ctx.registerHandle(op.handle, toId);

        const toSeg = encodeToSeg(toId);
        const toRef = encodeToRef(toId);
        const cw = catalogCollationWeights(name);

        const b = op.bounds ?? { left: 420 + (toCount - 1) * 40, top: 20, width: 160, height: 120 };
        for (const v of [b.left, b.top, b.width, b.height]) {
          if (typeof v !== 'number' || !Number.isFinite(v)) {
            ctx.fail('validation-error', 'invalid-bounds', 'occurrence bounds must be finite numbers');
          }
        }

        // k2 (35 bytes): 02 01 00 03 + S(tableId) + 4x float32BE (left, top, width, height) + RGBA/flags suffix
        const st = encodeSerialKey(tableId);
        if (st.length !== 3) {
          ctx.fail('unsupported', 'unsupported-table-id-encoding', `base table id ${tableId} serial key length ${st.length} not supported in TO k2`);
        }
        const k2 = Buffer.alloc(35);
        k2[0] = 0x02;
        k2[1] = 0x01;
        k2[2] = 0x00;
        k2[3] = 0x03;
        st.copy(k2, 4);
        k2.writeFloatBE(b.left, 7);
        k2.writeFloatBE(b.top, 11);
        k2.writeFloatBE(b.width, 15);
        k2.writeFloatBE(b.height, 19);
        // Observed suffix: 00 00 00 78 00 00 00 00 00 00 00 ff
        k2[26] = 0x78;
        k2[34] = 0xff;

        edits.push(
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(1)], key: { kind: 'kv', key: 0 }, data: toRef },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(1)], key: { kind: 'kv', key: 4 }, data: u32be(toCount) },
          {
            op: 'put',
            path: [Buffer.of(3), Buffer.of(17), Buffer.of(1), Buffer.of(1)],
            key: { kind: 'kvlong', key: Buffer.concat([cw, Buffer.of(0, 0, 0)]) },
            data: toRef,
          },
          {
            op: 'put',
            path: [Buffer.of(3), Buffer.of(17), Buffer.of(1), Buffer.of(3)],
            key: { kind: 'kvlong', key: u32be(toCount) },
            data: toRef,
          },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), toSeg], key: { kind: 'kv', key: 2 }, data: k2 },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), toSeg], key: { kind: 'kv', key: 16 }, data: encodeText(name) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), toSeg], key: { kind: 'kv', key: 216 }, data: randomUuid16() },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), toSeg], key: { kind: 'kv', key: 217 }, data: randomUuid16() },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), toSeg], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), toSeg], key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), toSeg], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(accountName) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), toSeg], key: { kind: 'kv', key: 31875, wide: true }, data: timestampBytes },
        );

        occurrences.set(toId, { id: toId, name, tableId, modCount: 1 });
        results.push({
          op: 'add_table_occurrence',
          ...(op.handle ? { handle: op.handle } : {}),
          id: toId,
          occurrenceId: toId,
          tableId,
          name,
        });
      } else if (rawOp.op === 'add_relationship') {
        const op = rawOp as AddRelationshipOperation;
        if (op.operator !== undefined && op.operator !== '=') {
          ctx.fail('unsupported', 'unsupported-relationship-operator', `relationship operator "${op.operator}" is not supported (only "=" equality is supported)`);
        }
        if (op.allowCreateLeft || op.allowCreateRight || op.deleteLeft || op.deleteRight || op.sortLeft || op.sortRight) {
          ctx.fail('unsupported', 'unsupported-relationship-option', 'relationship create/delete/sort options are not supported in C2');
        }

        const leftOccId = ctx.resolveId(op.leftOccurrenceId, 'leftOccurrenceId');
        const rightOccId = ctx.resolveId(op.rightOccurrenceId, 'rightOccurrenceId');
        const leftFieldId = ctx.resolveId(op.leftFieldId, 'leftFieldId');
        const rightFieldId = ctx.resolveId(op.rightFieldId, 'rightFieldId');

        if (leftOccId === rightOccId) {
          ctx.fail('unsupported', 'self-relationship-unsupported', 'self-join on the same table occurrence is not supported (create a second table occurrence first)');
        }
        const leftOcc = occurrences.get(leftOccId);
        const rightOcc = occurrences.get(rightOccId);
        if (!leftOcc) ctx.fail('validation-error', 'unknown-occurrence', `left table occurrence ${leftOccId} does not exist`);
        if (!rightOcc) ctx.fail('validation-error', 'unknown-occurrence', `right table occurrence ${rightOccId} does not exist`);

        const leftTable = tables.get(leftOcc.tableId);
        const rightTable = tables.get(rightOcc.tableId);
        const leftField = leftTable?.fields.get(leftFieldId);
        const rightField = rightTable?.fields.get(rightFieldId);
        if (!leftField) ctx.fail('validation-error', 'unknown-field', `left field ${leftFieldId} does not exist on table "${leftTable?.name ?? leftOcc.tableId}"`);
        if (!rightField) ctx.fail('validation-error', 'unknown-field', `right field ${rightFieldId} does not exist on table "${rightTable?.name ?? rightOcc.tableId}"`);
        if ((leftField.type !== 'text' && leftField.type !== 'number') || (rightField.type !== 'text' && rightField.type !== 'number')) {
          ctx.fail('unsupported', 'unsupported-relationship-field-type', 'relationship join fields must be text or number');
        }
        if (hasPathBetween(relationships, leftOccId, rightOccId)) {
          ctx.fail('conflict', 'relationship-graph-cycle', `table occurrences "${leftOcc.name}" and "${rightOcc.name}" are already connected (FileMaker relationship graphs must be acyclic)`);
        }

        const relId = ++maxRelId;
        relCount = relationships.size + 1;
        ctx.registerHandle(op.handle, relId);

        const R = encPathInt(relId);
        const SR = encodeSerialKey(relId);
        const leftSeg = encodeToSeg(leftOccId);
        const rightSeg = encodeToSeg(rightOccId);
        const leftRef = encodeToRef(leftOccId);
        const rightRef = encodeToRef(rightOccId);

        // Relationship k2 (22 bytes): 04 <leftRef(4B)> 04 <rightRef(4B)> + 12 zero bytes
        const k2 = Buffer.alloc(22);
        k2[0] = 0x04;
        leftRef.copy(k2, 1);
        k2[5] = 0x04;
        rightRef.copy(k2, 6);

        // Predicate [3, 251, 5, R, 3] k1: 00 (=) | <lfSer.length> <S(leftFieldId)> | <rfSer.length> <S(rightFieldId)>
        const lfSer = encodeSerialKey(leftFieldId);
        const rfSer = encodeSerialKey(rightFieldId);
        const pred = Buffer.concat([Buffer.of(0x00, lfSer.length), lfSer, Buffer.of(rfSer.length), rfSer]);

        leftOcc.modCount += 1;
        rightOcc.modCount += 1;

        const relHdrMod = readSerialOrDefault(readNode(db, 3, 251, 1)?.kv.get(252), 0) + 1;
        edits.push(
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(1)], key: { kind: 'kv', key: 0 }, data: SR },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(1)], key: { kind: 'kv', key: 4 }, data: u32be(relCount) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(relHdrMod) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 2 }, data: k2 },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R, Buffer.of(3)], key: { kind: 'kv', key: 1 }, data: pred },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 216 }, data: randomUuid16() },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 217 }, data: randomUuid16() },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(accountName) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 31875, wide: true }, data: timestampBytes },
          // Adjacency entries on both TOs (HBAM 0x12: 3-byte key = neighbor TO seg, 2-byte value = S(relId))
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), leftSeg, Buffer.of(251)], key: { kind: 'kvlong', key: rightSeg }, data: SR },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), leftSeg], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(leftOcc.modCount) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), rightSeg, Buffer.of(251)], key: { kind: 'kvlong', key: leftSeg }, data: SR },
          { op: 'put', path: [Buffer.of(3), Buffer.of(17), Buffer.of(5), rightSeg], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(rightOcc.modCount) },
        );

        relationships.set(relId, {
          id: relId,
          leftOccurrenceId: leftOccId,
          rightOccurrenceId: rightOccId,
          leftFieldId,
          rightFieldId,
          modCount: 1,
          predicates: new Map([[1, { leftFieldId, rightFieldId, operator: '=' }]]),
        });
        emitReachabilityUpdates(edits, occurrences, relationships, [leftOccId, rightOccId], db);

        results.push({
          op: 'add_relationship',
          ...(op.handle ? { handle: op.handle } : {}),
          id: relId,
          relationshipId: relId,
        });
      } else if (rawOp.op === 'update_relationship') {
        const op = rawOp as UpdateRelationshipOperation;
        const relId = ctx.resolveId(op.relationshipId, 'relationshipId');
        const rel = relationships.get(relId);
        if (!rel) {
          ctx.fail('validation-error', 'unknown-relationship', `relationship ${relId} does not exist`);
        }
        if (op.leftFieldId === undefined && op.rightFieldId === undefined && op.operator === undefined) {
          ctx.fail('validation-error', 'empty-relationship-update', 'update_relationship requires at least one of leftFieldId, rightFieldId, or operator');
        }
        const predIdx = op.predicateIndex ?? 1;
        if (!Number.isInteger(predIdx) || predIdx < 1 || predIdx > 255) {
          ctx.fail('validation-error', 'invalid-predicate-index', 'predicateIndex must be an integer between 1 and 255');
        }
        const existingPred = rel.predicates.get(predIdx);
        if (!existingPred) {
          ctx.fail('validation-error', 'unknown-relationship-predicate', `relationship ${relId} does not have predicate ${predIdx}`);
        }
        const opMap: Record<string, { byte: number; canonical: string }> = {
          '=': { byte: 0, canonical: '=' },
          '≠': { byte: 1, canonical: '≠' },
          '!=': { byte: 1, canonical: '≠' },
          '<': { byte: 2, canonical: '<' },
          '≤': { byte: 3, canonical: '≤' },
          '<=': { byte: 3, canonical: '≤' },
          '>': { byte: 4, canonical: '>' },
          '≥': { byte: 5, canonical: '≥' },
          '>=': { byte: 5, canonical: '≥' },
          '×': { byte: 6, canonical: '×' },
          x: { byte: 6, canonical: '×' },
        };
        const chosenOpRaw = op.operator ?? existingPred.operator;
        const mappedOp = opMap[chosenOpRaw];
        if (!mappedOp) {
          ctx.fail('unsupported', 'unsupported-relationship-operator', `relationship operator "${chosenOpRaw}" is not supported`);
        }
        const nextLeftFieldId = op.leftFieldId !== undefined ? ctx.resolveId(op.leftFieldId, 'leftFieldId') : existingPred.leftFieldId;
        const nextRightFieldId = op.rightFieldId !== undefined ? ctx.resolveId(op.rightFieldId, 'rightFieldId') : existingPred.rightFieldId;

        const leftOcc = occurrences.get(rel.leftOccurrenceId);
        const rightOcc = occurrences.get(rel.rightOccurrenceId);
        if (!leftOcc || !rightOcc) {
          ctx.fail('validation-error', 'unknown-occurrence', `table occurrence for relationship ${relId} not found`);
        }
        const leftTable = tables.get(leftOcc.tableId);
        const rightTable = tables.get(rightOcc.tableId);
        const leftField = leftTable?.fields.get(nextLeftFieldId);
        const rightField = rightTable?.fields.get(nextRightFieldId);
        if (!leftField) {
          ctx.fail('validation-error', 'unknown-field', `left field ${nextLeftFieldId} does not exist on table "${leftTable?.name ?? leftOcc.tableId}"`);
        }
        if (!rightField) {
          ctx.fail('validation-error', 'unknown-field', `right field ${nextRightFieldId} does not exist on table "${rightTable?.name ?? rightOcc.tableId}"`);
        }
        if (leftField.kind === 'summary' || leftField.type === 'container' || rightField.kind === 'summary' || rightField.type === 'container') {
          ctx.fail('unsupported', 'unsupported-relationship-field-type', 'summary and container fields cannot be used as relationship match fields');
        }

        const R = encPathInt(relId);
        const lfSer = encodeSerialKey(nextLeftFieldId);
        const rfSer = encodeSerialKey(nextRightFieldId);
        const pred = Buffer.concat([Buffer.of(mappedOp.byte, lfSer.length), lfSer, Buffer.of(rfSer.length), rfSer]);
        rel.modCount += 1;
        rel.predicates.set(predIdx, { leftFieldId: nextLeftFieldId, rightFieldId: nextRightFieldId, operator: mappedOp.canonical });
        if (predIdx === 1) {
          rel.leftFieldId = nextLeftFieldId;
          rel.rightFieldId = nextRightFieldId;
        }

        edits.push(
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R, Buffer.of(3)], key: { kind: 'kv', key: predIdx }, data: pred },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(rel.modCount) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(accountName) },
          { op: 'put', path: [Buffer.of(3), Buffer.of(251), Buffer.of(5), R], key: { kind: 'kv', key: 31875, wide: true }, data: timestampBytes },
        );

        results.push({
          op: 'update_relationship',
          id: relId,
          relationshipId: relId,
          predicateIndex: predIdx,
          leftFieldId: nextLeftFieldId,
          rightFieldId: nextRightFieldId,
          operator: mappedOp.canonical,
        });
      } else if (rawOp.op === 'update_value_list') {
        const op = rawOp as UpdateValueListOperation;
        const valueListId = ctx.resolveId(op.valueListId, 'valueListId');
        const vl = (snapshot.designSchema().valueLists ?? []).find((v) => v.id === valueListId);
        const vlNode = readNode(db, 33, 5, valueListId);
        if (!vl || !vlNode) {
          ctx.fail('validation-error', 'unknown-value-list', `value list ${valueListId} does not exist`);
        }
        if (vl.field || vl.external) {
          ctx.fail('unsupported', 'unsupported-value-list-kind', `value list "${vl.name}" is field-backed or external; only custom value lists can be updated`);
        }
        if (!Array.isArray(op.values) || op.values.length === 0) {
          ctx.fail('validation-error', 'invalid-value-list-values', 'values must be a non-empty array of strings');
        }
        for (const item of op.values) {
          if (typeof item !== 'string' || item.includes('\r') || item.includes('\n')) {
            ctx.fail('validation-error', 'invalid-value-list-values', 'each value list entry must be a single-line string without CR/LF');
          }
        }
        if (vlNode.children.has(3)) {
          ctx.fail('unsupported', 'long-value-list-unsupported', `value list "${vl.name}" uses multi-chunk long text storage which is not yet supported`);
        }
        let encoded: Buffer;
        try {
          encoded = encodeText(op.values.join('\r'));
        } catch (err) {
          ctx.fail('unsupported', 'unsupported-value-list-characters', err instanceof Error ? err.message : 'unsupported value list text characters');
        }
        if (encoded.length > 255) {
          ctx.fail('unsupported', 'value-list-too-large', `encoded value list (${encoded.length} bytes) exceeds inline kv limit (255 bytes)`);
        }

        const VL = encPathInt(valueListId);
        const nextMod = (valueListModCounts.get(valueListId) ?? 1) + 1;
        valueListModCounts.set(valueListId, nextMod);

        edits.push(
          { op: 'put', path: [Buffer.of(33), Buffer.of(5), VL], key: { kind: 'kv', key: 3 }, data: encoded },
          { op: 'put', path: [Buffer.of(33), Buffer.of(5), VL], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(nextMod) },
          { op: 'put', path: [Buffer.of(33), Buffer.of(5), VL], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(accountName) },
          { op: 'put', path: [Buffer.of(33), Buffer.of(5), VL], key: { kind: 'kv', key: 31875, wide: true }, data: timestampBytes },
        );

        results.push({
          op: 'update_value_list',
          id: valueListId,
          valueListId,
          name: vl.name,
          values: [...op.values],
        });
      } else {
        const handler = EXTENSION_HANDLERS.get(rawOp.op);
        if (!handler) {
          ctx.fail('unsupported', 'unsupported-design-operation', `design operation "${rawOp.op}" is not supported`);
        }
        handler(rawOp as DesignExtensionOperation, ctx);
      }
    }

    // Apply all catalog mutations in one pass
    const handleRecord: Record<string, number> = {};
    for (const [k, v] of handles) handleRecord[k] = v;
    const touchedTableIds = new Set<number>();
    for (const r of results) {
      if (r.tableId !== undefined) touchedTableIds.add(r.tableId);
    }

    return {
      ok: true,
      edits: Object.freeze(edits),
      results: Object.freeze(results),
      handles: Object.freeze(handleRecord),
      touchedTableIds: Object.freeze([...touchedTableIds]),
    };
  } catch (err) {
    if (err instanceof DesignPlanFailure) {
      return { ok: false, category: err.category, code: err.code, message: err.message };
    }
    if (err instanceof NativeWriteError) {
      return { ok: false, category: 'unsupported', code: 'native-catalog-write-error', message: err.message };
    }
    return {
      ok: false,
      category: 'internal-error',
      code: 'design-plan-failed',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function planDesignTransaction(
  source: Buffer,
  snapshot: Snapshot,
  operations: readonly DesignOperation[],
  accountName: string,
): DesignPlanResult {
  let db: FmpDatabase;
  try {
    db = new FmpDatabase(bufferSource(source));
  } catch (err) {
    return {
      ok: false,
      category: 'internal-error',
      code: 'source-open-failed',
      message: err instanceof Error ? err.message : 'failed to open source database',
    };
  }

  const planned = planDesignEdits(db, snapshot, operations, accountName, source);
  if (!planned.ok) return planned;

  try {
    const mutated = mutateCatalog(source, planned.edits);
    const candidate = mutated.file;
    const candidateSha256 = createHash('sha256').update(candidate).digest('hex');

    // Candidate verification readback through the native reader
    const verifyDb = new FmpDatabase(bufferSource(candidate));
    const hasLayoutOp = planned.results.some(
      (r) => r.op === 'upsert_layout_object' || r.op === 'update_layout_object' || r.op === 'delete_layout_object',
    );
    const verifiedLayouts = hasLayoutOp ? readLayoutDesigns(verifyDb.file, verifyDb.schema).layouts : [];
    const findObjRec = (objs: readonly { id: number; children?: readonly { id: number; children?: unknown[] }[] }[], oid: number): boolean => {
      for (const o of objs) {
        if (o.id === oid) return true;
        if (o.children && findObjRec(o.children as typeof objs, oid)) return true;
      }
      return false;
    };
    const deletedLayoutObjs = new Set<string>();
    const deletedTableIds = new Set<number>();
    const deletedOccurrenceIds = new Set<number>();
    const deletedRelationshipIds = new Set<number>();
    const deletedFieldKeys = new Set<string>();
    const deletedValueListIds = new Set<number>();
    const renamedTables = new Set<number>();
    const renamedOccurrences = new Set<number>();
    const updatedFields = new Set<string>();
    const lastRelUpdateIdx = new Map<string, number>();
    const lastVlUpdateIdx = new Map<number, number>();
    planned.results.forEach((r, idx) => {
      const rec = r as Record<string, unknown>;
      if (r.op === 'delete_layout_object') deletedLayoutObjs.add(`${r.layoutId}:${r.objectId}`);
      if (r.op === 'delete_table' && r.tableId !== undefined) {
        deletedTableIds.add(r.tableId);
        if (Array.isArray(rec.deletedOccurrenceIds)) {
          for (const oid of rec.deletedOccurrenceIds) if (typeof oid === 'number') deletedOccurrenceIds.add(oid);
        }
        if (Array.isArray(rec.deletedRelationshipIds)) {
          for (const rid of rec.deletedRelationshipIds) if (typeof rid === 'number') deletedRelationshipIds.add(rid);
        }
      }
      if (r.op === 'delete_table_occurrence' && r.occurrenceId !== undefined) {
        deletedOccurrenceIds.add(r.occurrenceId);
        if (Array.isArray(rec.deletedRelationshipIds)) {
          for (const rid of rec.deletedRelationshipIds) if (typeof rid === 'number') deletedRelationshipIds.add(rid);
        }
      }
      if (r.op === 'delete_relationship' && r.relationshipId !== undefined) deletedRelationshipIds.add(r.relationshipId);
      if (r.op === 'delete_field' && r.tableId !== undefined && r.fieldId !== undefined) deletedFieldKeys.add(`${r.tableId}:${r.fieldId}`);
      if (r.op === 'delete_value_list' && r.valueListId !== undefined) deletedValueListIds.add(r.valueListId);
      if (r.op === 'rename_table' && r.tableId !== undefined) renamedTables.add(r.tableId);
      if (r.op === 'update_table_occurrence' && r.occurrenceId !== undefined) renamedOccurrences.add(r.occurrenceId);
      if (r.op === 'update_field' && r.tableId !== undefined && r.fieldId !== undefined) updatedFields.add(`${r.tableId}:${r.fieldId}`);
      if (r.op === 'update_relationship') lastRelUpdateIdx.set(`${r.relationshipId}:${r.predicateIndex ?? 1}`, idx);
      if ((r.op === 'update_value_list' || r.op === 'upsert_value_list') && r.valueListId !== undefined) lastVlUpdateIdx.set(r.valueListId, idx);
    });
    for (let idx = 0; idx < planned.results.length; idx++) {
      const r = planned.results[idx];
      if (r.op === 'add_table') {
        if (deletedTableIds.has(r.tableId!)) continue;
        const t = verifyDb.schema.tables.find((x) => x.id === r.tableId);
        if (!t || (!renamedTables.has(r.tableId!) && t.name !== r.name)) {
          throw new NativeWriteError(`candidate verification failed: table ${r.tableId} missing or mismatched`);
        }
        for (const f of r.fields ?? []) {
          if (deletedFieldKeys.has(`${r.tableId}:${f.id}`)) continue;
          const vf = t.fields.find((x) => x.id === f.id);
          if (!vf || (!updatedFields.has(`${r.tableId}:${f.id}`) && vf.name !== f.name)) {
            throw new NativeWriteError(`candidate verification failed: initial field ${f.id} missing on table ${r.tableId}`);
          }
        }
      } else if (r.op === 'add_field') {
        if (deletedTableIds.has(r.tableId!) || deletedFieldKeys.has(`${r.tableId}:${r.fieldId}`)) continue;
        const t = verifyDb.schema.tables.find((x) => x.id === r.tableId);
        const f = t?.fields.find((x) => x.id === r.fieldId);
        if (!f || (!updatedFields.has(`${r.tableId}:${r.fieldId}`) && f.name !== r.name)) {
          throw new NativeWriteError(`candidate verification failed: field ${r.fieldId} missing on table ${r.tableId}`);
        }
      } else if (r.op === 'add_table_occurrence') {
        if (deletedOccurrenceIds.has(r.occurrenceId!)) continue;
        const occ = verifyDb.schema.tableOccurrences.find((x) => x.id === r.occurrenceId);
        if (!occ || (!renamedOccurrences.has(r.occurrenceId!) && occ.name !== r.name) || occ.baseTableId !== r.tableId) {
          throw new NativeWriteError(`candidate verification failed: table occurrence ${r.occurrenceId} missing or mismatched`);
        }
      } else if (r.op === 'add_relationship') {
        if (deletedRelationshipIds.has(r.relationshipId!)) continue;
        const rel = verifyDb.schema.relationships.find((x) => x.id === r.relationshipId);
        if (!rel || rel.predicates.length === 0) {
          throw new NativeWriteError(`candidate verification failed: relationship ${r.relationshipId} missing or empty`);
        }
      } else if (r.op === 'update_relationship') {
        if (deletedRelationshipIds.has(r.relationshipId!) || lastRelUpdateIdx.get(`${r.relationshipId}:${r.predicateIndex ?? 1}`) !== idx) continue;
        const rel = verifyDb.schema.relationships.find((x) => x.id === r.relationshipId);
        const matched = rel?.predicates.some(
          (p) => p.leftFieldId === r.leftFieldId && p.rightFieldId === r.rightFieldId && p.operator === r.operator,
        );
        if (!rel || !matched) {
          throw new NativeWriteError(`candidate verification failed: relationship ${r.relationshipId} predicate mismatch`);
        }
      } else if (r.op === 'update_value_list') {
        if (deletedValueListIds.has(r.valueListId!) || lastVlUpdateIdx.get(r.valueListId!) !== idx) continue;
        const vl = verifyDb.schema.valueLists.find((x) => x.id === r.valueListId);
        if (!vl || !vl.values || JSON.stringify(vl.values) !== JSON.stringify(r.values)) {
          throw new NativeWriteError(`candidate verification failed: value list ${r.valueListId} mismatch`);
        }
      } else if (r.op === 'update_layout_object') {
        if (deletedLayoutObjs.has(`${r.layoutId}:${r.objectId}`)) continue;
        const lay = verifiedLayouts.find((x) => x.id === r.layoutId);
        if (!lay || !findObjRec(lay.objects, r.objectId!)) {
          throw new NativeWriteError(`candidate verification failed: layout object ${r.objectId} missing on layout ${r.layoutId}`);
        }
      } else if (r.op === 'delete_layout_object') {
        const lay = verifiedLayouts.find((x) => x.id === r.layoutId);
        if (lay && findObjRec(lay.objects, r.objectId!)) {
          throw new NativeWriteError(`candidate verification failed: deleted layout object ${r.objectId} still present on layout ${r.layoutId}`);
        }
      }
    }

    return {
      ok: true,
      candidate,
      candidateSha256,
      results: planned.results,
      handles: planned.handles,
      dirty: Object.freeze(mutated.dirty),
      newBlocks: Object.freeze(mutated.newBlocks),
      scn: mutated.scn,
    };
  } catch (err) {
    if (err instanceof NativeWriteError) {
      return { ok: false, category: 'unsupported', code: 'native-catalog-write-error', message: err.message };
    }
    return {
      ok: false,
      category: 'internal-error',
      code: 'design-plan-failed',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export { pathValue };
