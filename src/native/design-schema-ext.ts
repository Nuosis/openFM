// Native .fmp12 non-calculation schema, relationship-graph and table writers (Wave 1B).
//
// Registers, through `registerDesignExtension`, the inverse of what `vendor/fmp12-reader/src/schema.ts` decodes for
// fields (`readFields`, `readOptions`), base tables, table occurrences (`readTableOccurrences`) and relationships
// (`readRelationships`):
//
//   create_field, update_field, delete_field,
//   rename_table, delete_table,
//   update_table_occurrence, delete_table_occurrence,
//   update_relationship_options, delete_relationship.
//
// Storage layout written (matched against FileMaker-written Flicks/Charts/NativeCore/PortalSec samples):
//   [T,3,1]            field catalog header: k0 last field id (serial key), k4 count (u32), k252 modCount
//   [T,3,1,1]          kvlong <collation weights>000000 -> S(fieldId)        (name index)
//   [T,3,1,3]          kvlong u32(ordinal) -> S(fieldId)                      (creation order)
//   [T,3,1,6]          kvlong <kind><typeTag>|<weights>0000 -> S(fieldId)    (typeTag = type*4 + global)
//   [T,3,5,F]          k2 26-byte definition, k3 comment, k7 member-of value list, k9 summary, k12 next serial,
//                      k13 auto-enter data (or long child 13), k16 name, k24 validation message (or long child 24),
//                      k33/k34 range, child 5 auto-enter calculation (k4 context TO ref, k5 tokens, k6 bytecode)
//   [3,16,1] / [3,17,1] / [3,251,1]   table / TO / relationship catalog headers (k0, k4 count, k252 modCount)
//   [3,16,1,1] [3,17,1,1]            name indexes (<weights>000000), [x,1,3] ordinal indexes
//   [3,17,1,8,D(TO)]   reachability routing data <D(other TO)><S(first-hop relationship)>
//   [3,17,5,D(TO),251] adjacency data <D(other TO)><S(relationship)>
//
// Byte meanings that the reader does not decode (summary running/restart, relationship sort records, TO collapsed
// state, serial "on commit") are refused with `unsupported` rather than guessed.

import { Node, decodeCalc, readRecords } from '../../vendor/fmp12-reader/src/index.ts';
import { pathValue } from '../../vendor/fmp12-reader/src/chunks.ts';
import { catalogCollationWeights, decodeToSeg, encodeToRef, encodeToSeg, type CatalogEdit } from './catalog-chunks.ts';
import {
  randomUuid16,
  readNode,
  registerDesignExtension,
  u32be,
  type DesignExtensionOperation,
  type DesignOperationResult,
  type DesignPlanningContext,
  type IdOrHandle,
  type VirtualTableState,
} from './design-write.ts';
import { MAX_INLINE_VALUE, decodeSerialKey, encodeSerialKey, encodeText } from './encode.ts';
import { encPathInt } from './split.ts';

// ---------------------------------------------------------------------------------------------------------------
// Operation shapes
// ---------------------------------------------------------------------------------------------------------------

export type ExtFieldType = 'text' | 'number' | 'date' | 'time' | 'timestamp' | 'container';
export type ExtIndex = 'none' | 'minimal' | 'all';
export type ExtSummaryType = 'total' | 'average' | 'count' | 'minimum' | 'maximum' | 'stdDev' | 'fractionOfTotal' | 'stdDevP' | 'list';

export interface ExtAutoEnterSpec {
  readonly creationDate?: boolean;
  readonly creationTime?: boolean;
  readonly creationTimestamp?: boolean;
  readonly creationName?: boolean;
  readonly creationAccountName?: boolean;
  readonly modificationDate?: boolean;
  readonly modificationTime?: boolean;
  readonly modificationTimestamp?: boolean;
  readonly modificationName?: boolean;
  readonly modificationAccountName?: boolean;
  readonly serial?: { readonly nextValue: string | number; readonly increment: number; readonly onCommit?: boolean };
  readonly uuid?: boolean;
  readonly uuidNumber?: boolean;
  readonly data?: string;
  readonly prohibitModification?: boolean;
}

export interface ExtValidationSpec {
  readonly required?: boolean;
  readonly unique?: boolean;
  readonly alwaysValidate?: boolean;
  readonly allowOverride?: boolean;
  readonly strictDataType?: boolean;
  readonly maxLength?: number;
  readonly range?: { readonly min?: string; readonly max?: string };
  readonly memberOfValueListId?: IdOrHandle;
  readonly message?: string;
}

export interface ExtSummarySpec {
  readonly type: ExtSummaryType;
  readonly fieldId: IdOrHandle;
  readonly running?: boolean;
  readonly restartByFieldId?: IdOrHandle;
}

export interface CreateFieldOperation {
  readonly op: 'create_field';
  readonly handle?: string;
  readonly tableId: IdOrHandle;
  readonly name: string;
  readonly type: ExtFieldType;
  readonly kind?: 'normal' | 'summary';
  readonly global?: boolean;
  readonly repetitions?: number;
  readonly index?: ExtIndex;
  readonly comment?: string;
  readonly autoEnter?: ExtAutoEnterSpec;
  readonly validation?: ExtValidationSpec;
  readonly summary?: ExtSummarySpec;
}

export interface UpdateFieldOperation {
  readonly op: 'update_field';
  readonly tableId: IdOrHandle;
  readonly fieldId: IdOrHandle;
  readonly name?: string;
  readonly comment?: string;
  readonly type?: ExtFieldType;
  readonly global?: boolean;
  readonly repetitions?: number;
  readonly index?: ExtIndex;
  readonly autoEnter?: ExtAutoEnterSpec | null;
  readonly validation?: ExtValidationSpec | null;
  readonly summary?: ExtSummarySpec;
}

export interface DeleteFieldOperation {
  readonly op: 'delete_field';
  readonly tableId: IdOrHandle;
  readonly fieldId: IdOrHandle;
  readonly force?: boolean;
}

export interface RenameTableOperation {
  readonly op: 'rename_table';
  readonly tableId: IdOrHandle;
  readonly name: string;
}

export interface DeleteTableOperation {
  readonly op: 'delete_table';
  readonly tableId: IdOrHandle;
  readonly force?: boolean;
}

export interface UpdateTableOccurrenceOperation {
  readonly op: 'update_table_occurrence';
  readonly occurrenceId: IdOrHandle;
  readonly name?: string;
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  /** #rrggbb */
  readonly color?: string;
  readonly collapsed?: boolean;
}

export interface DeleteTableOccurrenceOperation {
  readonly op: 'delete_table_occurrence';
  readonly occurrenceId: IdOrHandle;
  readonly force?: boolean;
}

export interface RelationshipSortSpec {
  readonly fieldId: IdOrHandle;
  readonly order: 'asc' | 'desc' | 'valueList';
  readonly valueListId?: IdOrHandle;
}

export interface UpdateRelationshipOptionsOperation {
  readonly op: 'update_relationship_options';
  readonly relationshipId: IdOrHandle;
  readonly leftAllowCreate?: boolean;
  readonly rightAllowCreate?: boolean;
  readonly leftCascadeDelete?: boolean;
  readonly rightCascadeDelete?: boolean;
  readonly leftSort?: readonly RelationshipSortSpec[];
  readonly rightSort?: readonly RelationshipSortSpec[];
}

export interface DeleteRelationshipOperation {
  readonly op: 'delete_relationship';
  readonly relationshipId: IdOrHandle;
}

// ---------------------------------------------------------------------------------------------------------------
// Constants decoded by schema.ts
// ---------------------------------------------------------------------------------------------------------------

const FIELD_TYPE_CODES: Record<ExtFieldType, number> = { text: 1, number: 2, date: 3, time: 4, timestamp: 5, container: 6 };
const FIELD_TYPE_NAMES: Record<number, ExtFieldType> = { 1: 'text', 2: 'number', 3: 'date', 4: 'time', 5: 'timestamp', 6: 'container' };
const SUMMARY_TYPE_CODES: Record<ExtSummaryType, number> = {
  total: 1, average: 2, count: 3, minimum: 4, maximum: 5, stdDev: 6, fractionOfTotal: 7, stdDevP: 8, list: 9,
};
const AUTO_ENTER_VALUE_KEYS = [
  'creationDate', 'creationTime', 'creationTimestamp', 'creationName', 'creationAccountName',
  'modificationDate', 'modificationTime', 'modificationTimestamp', 'modificationName', 'modificationAccountName',
] as const;
/** Get() function ids in the calc token stream (vendor calc.ts GET table): 0x65 UUID, 0x7a UUIDNumber. */
const GET_UUID = 0x65;
const GET_UUID_NUMBER = 0x7a;
/** Observed FileMaker summary definition tail after the summarized field reference (Charts summary fields). */
const SUMMARY_K9_TAIL = Buffer.from('0000000001020100' + '00841f' + '020100' + '00bccf' + '0001', 'hex');
const LONG_PART_SIZE = 1000;

const b = (...n: number[]): Buffer => Buffer.of(...n);

// ---------------------------------------------------------------------------------------------------------------
// Planned-state helpers shared by every op in one transaction
// ---------------------------------------------------------------------------------------------------------------

interface CatalogHeaderState {
  count: number;
  modCount: number;
  /** Ordinal index entries ([..,1,3]) as stored: original key bytes and decoded id, in key order. */
  ordinals: { key: Buffer; id: number }[];
}

interface SchemaExtState {
  nodeCache: Map<string, Node | undefined>;
}

const SCHEMA_EXT_STATES = new WeakMap<DesignPlanningContext, SchemaExtState>();

function stateOf(ctx: DesignPlanningContext): SchemaExtState {
  let s = SCHEMA_EXT_STATES.get(ctx);
  if (!s) {
    s = { nodeCache: new Map() };
    SCHEMA_EXT_STATES.set(ctx, s);
  }
  return s;
}

/** Cached `readNode` (building a prefix tree per op would rescan the file every time). */
export function cachedNode(ctx: DesignPlanningContext, ...prefix: number[]): Node | undefined {
  const s = stateOf(ctx);
  // Cache at the table level for fields ([T,3,5]) and at the catalog level otherwise, then walk down.
  const key = prefix.join('.');
  if (s.nodeCache.has(key)) return s.nodeCache.get(key);
  const n = readNode(ctx.db, ...prefix);
  s.nodeCache.set(key, n);
  return n;
}

const pathEq = (a: readonly Buffer[], p: readonly Buffer[]): boolean => a.length === p.length && a.every((s, i) => s.equals(p[i]));
const pathStarts = (a: readonly Buffer[], prefix: readonly Buffer[]): boolean =>
  a.length >= prefix.length && prefix.every((s, i) => s.equals(a[i]));

/**
 * Latest planned value of a kv at `path` within this transaction: Buffer when put, null when deleted (directly or by
 * a subtree delete of an ancestor), undefined when untouched.
 */
export function plannedKv(ctx: DesignPlanningContext, path: readonly Buffer[], key: number): Buffer | null | undefined {
  return plannedLeaf(ctx, path, 'kv', key);
}

/** As plannedKv, for a kv or a segment leaf. */
export function plannedLeaf(ctx: DesignPlanningContext, path: readonly Buffer[], kind: 'kv' | 'segment', key: number): Buffer | null | undefined {
  for (let i = ctx.edits.length - 1; i >= 0; i--) {
    const e = ctx.edits[i];
    if (e.op === 'delete' && e.key.kind === 'subtree' && pathStarts(path, e.path)) return null;
    if (!pathEq(e.path, path)) continue;
    const hit = kind === 'kv' ? e.key.kind === 'kv' && e.key.key === key : e.key.kind === 'segment' && e.key.index === key;
    if (hit) return e.op === 'put' ? e.data! : null;
  }
  return undefined;
}

/**
 * Effective kvlong entries at `path` after every pending edit in this transaction (base design-write ops included):
 * the tree's entries, then puts/deletes/subtree deletes applied in order. Sorted by raw key.
 */
export function plannedKvLong(ctx: DesignPlanningContext, path: readonly Buffer[], dbEntries: readonly { key: Uint8Array; data: Uint8Array }[]): { key: Buffer; data: Buffer }[] {
  const m = new Map<string, { key: Buffer; data: Buffer }>();
  for (const e of dbEntries) m.set(Buffer.from(e.key).toString('hex'), { key: Buffer.from(e.key), data: Buffer.from(e.data) });
  for (const e of ctx.edits) {
    if (e.op === 'delete' && e.key.kind === 'subtree' && pathStarts(path, e.path)) {
      m.clear();
      continue;
    }
    if (e.key.kind !== 'kvlong' || !pathEq(e.path, path)) continue;
    const hex = e.key.key.toString('hex');
    if (e.op === 'put') m.set(hex, { key: Buffer.from(e.key.key), data: Buffer.from(e.data!) });
    else m.delete(hex);
  }
  return [...m.values()].sort((x, y) => Buffer.compare(x.key, y.key));
}

/** Whether a subtree at `path` (or an ancestor) was deleted later than anything was written beneath it. */
export function plannedSubtreeTouched(ctx: DesignPlanningContext, path: readonly Buffer[]): 'deleted' | 'written' | undefined {
  for (let i = ctx.edits.length - 1; i >= 0; i--) {
    const e = ctx.edits[i];
    if (e.op === 'delete' && e.key.kind === 'subtree' && pathStarts(path as Buffer[], e.path)) return 'deleted';
    if (e.op === 'put' && pathStarts(e.path, path)) return 'written';
  }
  return undefined;
}

/** Planned data entries at `path`: db entries plus puts, minus deletes in this transaction. */
export function plannedDataSet(ctx: DesignPlanningContext, path: readonly Buffer[], dbData: readonly Uint8Array[]): Set<string> {
  const out = new Set(dbData.map((d) => Buffer.from(d).toString('hex')));
  for (const e of ctx.edits) {
    if (e.op === 'delete' && e.key.kind === 'subtree' && pathStarts(path as Buffer[], e.path)) out.clear();
    if (e.key.kind !== 'data' || !pathEq(e.path, path)) continue;
    if (e.op === 'put') out.add(e.data!.toString('hex'));
    else if (e.key.matchData) out.delete(e.key.matchData.toString('hex'));
  }
  return out;
}

function kvOf(ctx: DesignPlanningContext, encodedPath: readonly Buffer[], node: Node | undefined, key: number): Buffer | undefined {
  const planned = plannedKv(ctx, encodedPath, key);
  if (planned === null) return undefined;
  if (planned !== undefined) return Buffer.from(planned);
  const v = node?.kv.get(key);
  return v ? Buffer.from(v) : undefined;
}

export function serialOr(v: Uint8Array | undefined, fallback: number): number {
  if (!v || v.length < 2) return fallback;
  try {
    return decodeSerialKey(v);
  } catch {
    return fallback;
  }
}

export function decodeIdData(data: Uint8Array): number | undefined {
  if (data.length === 4 && data[0] === 3 && (data[1] & 0xf0) === 0xd0) return decodeToSeg(data.subarray(1));
  if (data.length >= 2 && data[0] === data.length - 1) {
    const v = serialOr(data, -1);
    return v >= 0 ? v : undefined;
  }
  return pathValue(data);
}

/**
 * Effective catalog header and ordinal index ([..,1] k4/k252, [..,1,3]) for this op, re-derived from the tree plus
 * every pending edit each time it is called, so base ops (add_table, add_table_occurrence, add_relationship,
 * add_field, ...) interleaved with extension ops in one transaction are counted. Callers mutate the returned copy
 * and emit it with catalogHeaderEdits / removeOrdinal; the next call sees those edits.
 */
export function catalogHeader(ctx: DesignPlanningContext, prefix: number[], encodedPath: Buffer[], fallbackCount: number): CatalogHeaderState {
  const hdr = cachedNode(ctx, ...prefix);
  const k4 = kvOf(ctx, encodedPath, hdr, 4);
  const ordinals = plannedKvLong(ctx, [...encodedPath, P3], hdr?.child(3)?.kvLong ?? []).map((e) => ({ key: e.key, id: decodeIdData(e.data) ?? -1 }));
  return {
    count: k4?.length === 4 ? k4.readUInt32BE(0) : fallbackCount,
    modCount: serialOr(kvOf(ctx, encodedPath, hdr, 252), 1),
    ordinals,
  };
}

/** Removes `id` from an ordinal index ([..,1,3]) and renumbers the entries after it (FileMaker keeps 1..n). */
export function removeOrdinal(
  ctx: DesignPlanningContext,
  path: Buffer[],
  ordinals: { key: Buffer; id: number }[],
  id: number,
  encodeId: (id: number) => Buffer,
): void {
  const at = ordinals.findIndex((o) => o.id === id);
  if (at < 0) return;
  const tail = ordinals.slice(at);
  for (const o of tail) ctx.edits.push({ op: 'delete', path, key: { kind: 'kvlong', key: o.key } });
  ordinals.splice(at, 1);
  for (let i = at; i < ordinals.length; i++) {
    const key = u32be(i + 1);
    ordinals[i] = { key, id: ordinals[i].id };
    ctx.edits.push({ op: 'put', path, key: { kind: 'kvlong', key }, data: encodeId(ordinals[i].id) });
  }
}

export function weightsOrUndefined(name: string): Buffer | undefined {
  try {
    return catalogCollationWeights(name);
  } catch {
    return undefined;
  }
}

/** Deletes every kvlong entry in a name index whose value is `idData`, plus the computed key for `name`. */
export function deleteNameIndexEntries(
  ctx: DesignPlanningContext,
  path: Buffer[],
  node: Node | undefined,
  idData: Buffer,
  computedKey: Buffer | undefined,
): void {
  const seen = new Set<string>();
  if (computedKey) {
    seen.add(computedKey.toString('hex'));
    ctx.edits.push({ op: 'delete', path, key: { kind: 'kvlong', key: computedKey } });
  }
  for (const e of plannedKvLong(ctx, path, node?.kvLong ?? [])) {
    const k = Buffer.from(e.key);
    if (!idData.equals(Buffer.from(e.data)) || seen.has(k.toString('hex'))) continue;
    seen.add(k.toString('hex'));
    ctx.edits.push({ op: 'delete', path, key: { kind: 'kvlong', key: k } });
  }
}

export function validateName(ctx: DesignPlanningContext, name: unknown, kind: string): string {
  if (typeof name !== 'string') ctx.fail('validation-error', `invalid-${kind}-name`, `${kind} name must be a string`);
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 100) ctx.fail('validation-error', `invalid-${kind}-name`, `${kind} name must be 1..100 characters`);
  if (trimmed !== name) ctx.fail('validation-error', `invalid-${kind}-name`, `${kind} name must not have leading or trailing whitespace`);
  try {
    encodeText(name);
    catalogCollationWeights(name);
  } catch (err) {
    ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : `unsupported ${kind} name characters`);
  }
  return name;
}

export function encodeTextOrFail(ctx: DesignPlanningContext, text: string, what: string): Buffer {
  try {
    return encodeText(text);
  } catch (err) {
    ctx.fail('unsupported', 'unsupported-text-characters', `${what}: ${err instanceof Error ? err.message : 'unsupported characters'}`);
  }
}

/** Tagged path-integer reference: <len+1><len><path int>, as `readRef` in schema.ts reads it. */
export function encodeRef(valueBytes: Buffer): Buffer {
  return Buffer.concat([b(valueBytes.length + 1, valueBytes.length), valueBytes]);
}

/**
 * Writes text that `Node.textOrLong(key)` reads: inline kv when it fits MAX_INLINE_VALUE, otherwise a long child node
 * `key` holding k0 = u32 total length and parts 1..n (<= 255 bytes as kv, otherwise segment). Removes stale storage
 * of the other form (and surplus long parts) for the same key.
 */
/** Effective leaves (kv and segment keys) of a long-value child node: tree leaves with pending edits applied. */
function plannedChildLeaves(ctx: DesignPlanningContext, childPath: readonly Buffer[], dbChild: Node | undefined): { kv: Set<number>; segment: Set<number> } {
  const kv = new Set<number>(dbChild ? [...dbChild.kv.keys()] : []);
  const segment = new Set<number>(dbChild ? [...dbChild.segments.keys()] : []);
  for (const e of ctx.edits) {
    if (e.op === 'delete' && e.key.kind === 'subtree' && pathStarts(childPath, e.path)) {
      kv.clear();
      segment.clear();
      continue;
    }
    if (!pathEq(e.path, childPath)) continue;
    if (e.key.kind === 'kv') (e.op === 'put' ? kv.add(e.key.key) : kv.delete(e.key.key));
    else if (e.key.kind === 'segment') (e.op === 'put' ? segment.add(e.key.index) : segment.delete(e.key.index));
  }
  return { kv, segment };
}

/**
 * Writes text that `Node.textOrLong(key)` reads: inline kv when it fits MAX_INLINE_VALUE, otherwise a long child node
 * `key` holding k0 = u32 total length and parts 1..n (<= 255 bytes as kv, otherwise segment).
 *
 * Only leaf puts and leaf deletes are emitted, and no delete ever targets a leaf that is also put here, so the result
 * is the same whether edits apply in order (mutateCatalog) or puts-before-deletes. Stale
 * storage of the other form, opposite-kind parts and surplus parts are removed leaf by leaf.
 */
export function emitTextOrLong(
  ctx: DesignPlanningContext,
  ownerPath: Buffer[],
  ownerNode: Node | undefined,
  key: number,
  encoded: Buffer | undefined,
): void {
  const childPath = [...ownerPath, encPathInt(key)];
  const leaves = plannedChildLeaves(ctx, childPath, ownerNode?.children.get(key));
  const inlineKv = (() => {
    const p = plannedLeaf(ctx, ownerPath, 'kv', key);
    return p === undefined ? ownerNode?.kv.has(key) ?? false : p !== null;
  })();
  const inlineSeg = (() => {
    const p = plannedLeaf(ctx, ownerPath, 'segment', key);
    return p === undefined ? ownerNode?.segments.has(key) ?? false : p !== null;
  })();
  const dropAllLeaves = () => {
    for (const k of leaves.kv) ctx.edits.push({ op: 'delete', path: childPath, key: { kind: 'kv', key: k } });
    for (const k of leaves.segment) ctx.edits.push({ op: 'delete', path: childPath, key: { kind: 'segment', index: k } });
  };

  if (inlineSeg) ctx.edits.push({ op: 'delete', path: ownerPath, key: { kind: 'segment', index: key } });
  if (encoded === undefined) {
    if (inlineKv) ctx.edits.push({ op: 'delete', path: ownerPath, key: { kind: 'kv', key } });
    dropAllLeaves();
    return;
  }
  if (encoded.length <= MAX_INLINE_VALUE) {
    ctx.edits.push({ op: 'put', path: ownerPath, key: { kind: 'kv', key }, data: encoded });
    dropAllLeaves();
    return;
  }
  if (inlineKv) ctx.edits.push({ op: 'delete', path: ownerPath, key: { kind: 'kv', key } });
  const parts = Math.ceil(encoded.length / LONG_PART_SIZE);
  if (parts > 255) ctx.fail('unsupported', 'long-text-too-large', `text of ${encoded.length} bytes exceeds the supported long-value size`);
  ctx.edits.push({ op: 'put', path: childPath, key: { kind: 'kv', key: 0 }, data: u32be(encoded.length) });
  if (leaves.segment.has(0)) ctx.edits.push({ op: 'delete', path: childPath, key: { kind: 'segment', index: 0 } });
  for (let i = 1; i <= parts; i++) {
    const slice = Buffer.from(encoded.subarray((i - 1) * LONG_PART_SIZE, i * LONG_PART_SIZE));
    const asKv = slice.length <= 255;
    ctx.edits.push({ op: 'put', path: childPath, key: asKv ? { kind: 'kv', key: i } : { kind: 'segment', index: i }, data: slice });
    if (asKv && leaves.segment.has(i)) ctx.edits.push({ op: 'delete', path: childPath, key: { kind: 'segment', index: i } });
    if (!asKv && leaves.kv.has(i)) ctx.edits.push({ op: 'delete', path: childPath, key: { kind: 'kv', key: i } });
  }
  for (const k of leaves.kv) if (k > parts) ctx.edits.push({ op: 'delete', path: childPath, key: { kind: 'kv', key: k } });
  for (const k of leaves.segment) if (k > parts) ctx.edits.push({ op: 'delete', path: childPath, key: { kind: 'segment', index: k } });
}

function pushResult(ctx: DesignPlanningContext, r: Record<string, unknown>): void {
  ctx.results.push(r as unknown as DesignOperationResult);
}

const P3 = b(3);
const P16 = b(16);
const P17 = b(17);
const P251 = b(251);
const P1 = b(1);
const P5 = b(5);

function fieldNode(ctx: DesignPlanningContext, tableId: number, fieldId: number): Node | undefined {
  return cachedNode(ctx, tableId, 3, 5)?.child(fieldId);
}

function fieldPath(tableId: number, fieldId: number): Buffer[] {
  return [encPathInt(tableId), P3, P5, encPathInt(fieldId)];
}

function typeTagOf(k2: Buffer): number {
  return ((k2[1] || 1) * 4) + (k2[9] & 1);
}

function fieldTypeIndexKey(k2: Buffer, name: string): Buffer | undefined {
  const cw = weightsOrUndefined(name);
  return cw ? Buffer.concat([b(k2[0] || 1, typeTagOf(k2)), cw, b(0, 0)]) : undefined;
}

function indexByte(type: ExtFieldType, index: ExtIndex): number {
  if (index === 'minimal') return 0x80;
  if (index === 'all') return type === 'text' ? 0xa0 : 0x80;
  return 0x40;
}

function indexOfK2(k2: Buffer): ExtIndex {
  return (k2[8] & 0x20) !== 0 ? 'all' : (k2[8] & 0x80) !== 0 ? 'minimal' : 'none';
}

function nextFieldModCount(ctx: DesignPlanningContext, tableId: number, fieldId: number): number {
  // Re-read through the pending edits each time, so earlier puts of k252 in this transaction are counted.
  return serialOr(kvOf(ctx, fieldPath(tableId, fieldId), fieldNode(ctx, tableId, fieldId), 252), 1) + 1;
}

/** Effective [T,3,1,3] ordinal entries including every pending edit (base add_field / set_field_calculation too). */
function fieldOrdinals(ctx: DesignPlanningContext, tableId: number): { key: Buffer; id: number }[] {
  return plannedKvLong(ctx, [encPathInt(tableId), P3, P1, P3], cachedNode(ctx, tableId, 3, 1)?.child(3)?.kvLong ?? []).map((e) => ({
    key: e.key,
    id: decodeIdData(e.data) ?? -1,
  }));
}

function fieldCatalogHeaderEdits(ctx: DesignPlanningContext, table: VirtualTableState, withMax = false): void {
  const T = encPathInt(table.id);
  if (withMax) ctx.edits.push({ op: 'put', path: [T, P3, P1], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(table.maxFieldId) });
  ctx.edits.push(
    { op: 'put', path: [T, P3, P1], key: { kind: 'kv', key: 4 }, data: u32be(table.fieldCount) },
    { op: 'put', path: [T, P3, P1], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(table.fieldCatalogModCount) },
    { op: 'put', path: [T, P3, P1], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

function stampEdits(ctx: DesignPlanningContext, path: Buffer[], modCount: number): CatalogEdit[] {
  return [
    { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(modCount) },
    { op: 'put', path, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
    { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// Record preflight (required / unique) — same rules as design-write update_field_options
// ---------------------------------------------------------------------------------------------------------------

function preflightRecords(
  ctx: DesignPlanningContext,
  table: VirtualTableState,
  fieldId: number,
  fieldName: string,
  fieldType: string,
  checks: { required?: boolean; unique?: boolean; maxLength?: number },
): void {
  if (!checks.required && !checks.unique) return;
  if (!table.recordsKnown) {
    ctx.fail('unsupported', 'remote-records-not-materialized', `cannot validate constraint on "${fieldName}" because existing records on table "${table.name}" are not materialized`);
  }
  if (table.rowCount === 0) return;
  if (ctx.db instanceof Node) {
    ctx.fail('unsupported', 'remote-records-not-materialized', `cannot validate constraint on "${fieldName}" against remote records from this module`);
  }
  const seen = new Set<string>();
  for (const rec of readRecords(ctx.db.file, table.id, new Set(table.fields.keys()))) {
    const raw = rec.values.get(fieldId)?.[0];
    const str = raw === undefined || raw === null ? '' : String(raw);
    if (checks.required && str.length === 0) {
      ctx.fail('conflict', 'existing-records-violate-required', `existing record ${rec.id} has an empty value for "${fieldName}"`);
    }
    if (checks.unique && str.length > 0) {
      const norm = fieldType === 'text' ? str.toLowerCase() : str;
      if (seen.has(norm)) ctx.fail('conflict', 'existing-records-violate-unique', `existing records contain duplicate value for "${fieldName}"`);
      seen.add(norm);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Field definition encoding
// ---------------------------------------------------------------------------------------------------------------

interface FieldEncodeInput {
  table: VirtualTableState;
  fieldId: number;
  type: ExtFieldType;
  kind: 'normal' | 'summary';
  global: boolean;
}

/** Applies an auto-enter spec to k2 (bytes 3, 10, 11, 16..19) and returns the companion kv/calc edits to make. */
function applyAutoEnter(
  ctx: DesignPlanningContext,
  k2: Buffer,
  spec: ExtAutoEnterSpec | null,
  input: FieldEncodeInput,
): { k12?: Buffer; k13?: Buffer; calc?: { k4: Buffer; k5: Buffer; k6: Buffer } } {
  k2[3] = 0;
  k2[10] &= ~0x01;
  k2[11] = 0;
  k2.writeUInt32BE(1, 16);
  if (!spec) return {};
  if (typeof spec !== 'object') ctx.fail('validation-error', 'invalid-auto-enter', 'autoEnter must be an object');
  if (input.kind === 'summary') ctx.fail('validation-error', 'invalid-auto-enter', 'summary fields cannot have auto-enter options');
  const values = AUTO_ENTER_VALUE_KEYS.filter((k) => spec[k] === true);
  const sources = values.length + (spec.serial ? 1 : 0) + (spec.data !== undefined ? 1 : 0) + (spec.uuid ? 1 : 0) + (spec.uuidNumber ? 1 : 0);
  if (sources > 1) {
    ctx.fail('validation-error', 'conflicting-auto-enter', 'choose one auto-enter value source: a creation/modification value, serial, data, uuid or uuidNumber');
  }
  if (input.type === 'container' && sources > 0) {
    ctx.fail('validation-error', 'invalid-auto-enter', 'container fields cannot auto-enter values');
  }
  const out: { k12?: Buffer; k13?: Buffer; calc?: { k4: Buffer; k5: Buffer; k6: Buffer } } = {};
  if (values.length === 1) {
    k2[3] = AUTO_ENTER_VALUE_KEYS.indexOf(values[0]);
    k2[11] |= 0x01;
  }
  if (spec.serial) {
    const s = spec.serial;
    if (typeof s !== 'object') ctx.fail('validation-error', 'invalid-serial', 'serial must be an object');
    if (s.onCommit) {
      ctx.fail('unsupported', 'serial-on-commit-encoding-undecoded', 'serial "on commit" is not decoded by the native reader, so it cannot be written faithfully');
    }
    const next = String(s.nextValue);
    if (next.length === 0 || next.length > 64) ctx.fail('validation-error', 'invalid-serial', 'serial nextValue must be 1..64 characters');
    if (!Number.isInteger(s.increment) || s.increment < 1 || s.increment > 0xffffffff) {
      ctx.fail('validation-error', 'invalid-serial', 'serial increment must be a positive integer');
    }
    k2[11] |= 0x02;
    k2.writeUInt32BE(s.increment, 16);
    out.k12 = encodeTextOrFail(ctx, next, 'serial nextValue');
  }
  if (spec.data !== undefined) {
    if (typeof spec.data !== 'string') ctx.fail('validation-error', 'invalid-auto-enter-data', 'autoEnter.data must be a string');
    k2[11] |= 0x04;
    out.k13 = encodeTextOrFail(ctx, spec.data, 'autoEnter.data');
  }
  if (spec.uuid || spec.uuidNumber) {
    const occ = [...ctx.occurrences.values()].find((o) => o.tableId === input.table.id);
    if (!occ) ctx.fail('validation-error', 'missing-context-occurrence', `no table occurrence found for table "${input.table.name}" (auto-enter calculations need one)`);
    const fn = spec.uuid ? GET_UUID : GET_UUID_NUMBER;
    // Observed FileMaker token stream for `Get ( UUID )` (NativeCore PrimaryKey): Get(9b), '(' 04, ')' 05, spaces 0c 13 01 7a 00.
    const sp = b(0x0c, 0x13, 0x01, 0x7a, 0x00);
    out.calc = {
      k4: encodeToRef(occ.id),
      k5: Buffer.concat([b(0x9b), sp, b(0x04), sp, b(0x9c, fn), sp, b(0x05)]),
      k6: b(0x9b, fn),
    };
    // 0x08 auto-enter calculation, 0x80 as FileMaker writes on its own UUID primary keys (NativeCore k2[11] = 0x88).
    k2[11] |= 0x88;
  }
  if (spec.prohibitModification) {
    if (sources === 0) ctx.fail('validation-error', 'invalid-auto-enter', 'prohibitModification requires an auto-enter value source');
    k2[10] |= 0x01;
  }
  return out;
}

/** Applies a validation spec to k2 bytes 14, 15, 20..23 and returns companion kvs. */
function applyValidation(
  ctx: DesignPlanningContext,
  k2: Buffer,
  spec: ExtValidationSpec | null,
  input: FieldEncodeInput,
): { k7?: Buffer; k24?: Buffer; k33?: Buffer; k34?: Buffer; required: boolean; unique: boolean } {
  k2[14] = 0;
  k2[15] = 0;
  k2.writeUInt32BE(0, 20);
  if (!spec) return { required: false, unique: false };
  if (typeof spec !== 'object') ctx.fail('validation-error', 'invalid-validation', 'validation must be an object');
  if (input.kind === 'summary') ctx.fail('validation-error', 'invalid-validation', 'summary fields cannot have validation options');
  if (input.global) ctx.fail('validation-error', 'invalid-validation', 'global fields cannot have validation options');
  const out: { k7?: Buffer; k24?: Buffer; k33?: Buffer; k34?: Buffer; required: boolean; unique: boolean } = {
    required: Boolean(spec.required),
    unique: Boolean(spec.unique),
  };
  if (spec.alwaysValidate) k2[14] |= 0x04;
  // Strict ("user cannot override"): explicit allowOverride wins; otherwise strict when required/unique, as design-write's
  // add_field / update_field_options default it.
  if (spec.allowOverride === false || (spec.allowOverride === undefined && (spec.required || spec.unique))) k2[15] |= 0x04;
  if (spec.required) k2[15] |= 0x08;
  if (spec.unique) k2[15] |= 0x10;
  if (spec.strictDataType) {
    if (input.type === 'number') k2[14] |= 0x10;
    else if (input.type === 'date' || input.type === 'timestamp') k2[14] |= 0x20;
    else if (input.type === 'time') k2[14] |= 0x40;
    else ctx.fail('validation-error', 'invalid-strict-data-type', `strict data type does not apply to ${input.type} fields`);
  }
  if (spec.maxLength !== undefined) {
    if (!Number.isInteger(spec.maxLength) || spec.maxLength < 1 || spec.maxLength > 0xffffffff) {
      ctx.fail('validation-error', 'invalid-max-length', 'maxLength must be a positive integer');
    }
    k2[14] |= 0x02;
    k2.writeUInt32BE(spec.maxLength, 20);
  }
  if (spec.range) {
    k2[15] |= 0x40;
    out.k33 = encodeTextOrFail(ctx, String(spec.range.min ?? ''), 'range min');
    out.k34 = encodeTextOrFail(ctx, String(spec.range.max ?? ''), 'range max');
    if (out.k33.length === 0) out.k33 = undefined;
    if (out.k34.length === 0) out.k34 = undefined;
  }
  if (spec.memberOfValueListId !== undefined) {
    const vlId = ctx.resolveId(spec.memberOfValueListId, 'memberOfValueListId');
    if (vlId > 0xffff) ctx.fail('unsupported', 'value-list-id-too-large', 'member-of value list ids above 65535 are not encodable in key 7');
    if (!valueListExists(ctx, vlId)) ctx.fail('validation-error', 'unknown-value-list', `value list ${vlId} does not exist`);
    k2[14] |= 0x01;
    // schema.ts reads the list id from bytes 4..5 of key 7; bytes 0..3 are not decoded (written as zero).
    out.k7 = b(0, 0, 0, 0, (vlId >> 8) & 0xff, vlId & 0xff);
  }
  if (spec.message !== undefined) {
    if (typeof spec.message !== 'string' || spec.message.length === 0) ctx.fail('validation-error', 'invalid-validation-message', 'message must be a non-empty string');
    k2[15] |= 0x80;
    out.k24 = encodeTextOrFail(ctx, spec.message, 'validation message');
  }
  return out;
}

function valueListExists(ctx: DesignPlanningContext, vlId: number): boolean {
  const VL = encPathInt(vlId);
  const t = plannedSubtreeTouched(ctx, [b(33), P5, VL]);
  if (t === 'written') return true;
  if (t === 'deleted') return false;
  return cachedNode(ctx, 33, 5)?.children.has(vlId) ?? false;
}

function encodeSummaryK9(ctx: DesignPlanningContext, table: VirtualTableState, fieldId: number, spec: ExtSummarySpec): Buffer {
  if (!spec || typeof spec !== 'object') ctx.fail('validation-error', 'invalid-summary', 'summary must be an object');
  const code = SUMMARY_TYPE_CODES[spec.type];
  if (!code) ctx.fail('validation-error', 'invalid-summary-type', `summary type "${String(spec.type)}" is not one of ${Object.keys(SUMMARY_TYPE_CODES).join(', ')}`);
  if (spec.running) {
    ctx.fail('unsupported', 'summary-running-encoding-undecoded', 'running summaries are not decoded by the native reader, so they cannot be written faithfully');
  }
  if (spec.restartByFieldId !== undefined) {
    ctx.fail('unsupported', 'summary-restart-encoding-undecoded', 'summary restart-by field is not decoded by the native reader, so it cannot be written faithfully');
  }
  const target = ctx.resolveId(spec.fieldId, 'summary.fieldId');
  if (target === fieldId) ctx.fail('validation-error', 'invalid-summary-field', 'a summary field cannot summarize itself');
  const f = table.fields.get(target);
  if (!f) ctx.fail('validation-error', 'unknown-field', `summarized field ${target} does not exist on table "${table.name}"`);
  if (f.kind === 'summary') ctx.fail('validation-error', 'invalid-summary-field', `field "${f.name}" is a summary field and cannot be summarized`);
  const numeric = ['total', 'average', 'stdDev', 'fractionOfTotal', 'stdDevP'].includes(spec.type);
  if (numeric && f.type !== 'number') ctx.fail('validation-error', 'invalid-summary-field', `${spec.type} summaries need a number field ("${f.name}" is ${f.type})`);
  if ((spec.type === 'minimum' || spec.type === 'maximum') && !['number', 'date', 'time', 'timestamp'].includes(f.type)) {
    ctx.fail('validation-error', 'invalid-summary-field', `${spec.type} summaries need a number, date, time or timestamp field`);
  }
  if (spec.type === 'list' && f.type === 'container') ctx.fail('validation-error', 'invalid-summary-field', 'list summaries cannot list container fields');
  // Layout (Charts summaries): type, 00 02 01 00 00 00 00, field ref at byte 8 (<len+1><len><id>), observed tail.
  return Buffer.concat([b(code, 0x00, 0x02, 0x01, 0x00, 0x00, 0x00, 0x00), encodeRef(encPathInt(target)), SUMMARY_K9_TAIL]);
}

function checkRepetitions(ctx: DesignPlanningContext, reps: unknown): number {
  if (!Number.isInteger(reps) || (reps as number) < 1 || (reps as number) > 32767) {
    ctx.fail('validation-error', 'invalid-repetitions', 'repetitions must be an integer 1..32767');
  }
  return reps as number;
}

function checkIndex(ctx: DesignPlanningContext, index: unknown, type: ExtFieldType, kind: 'normal' | 'summary', global: boolean): ExtIndex {
  if (index !== 'none' && index !== 'minimal' && index !== 'all') {
    ctx.fail('validation-error', 'invalid-field-index', `field index "${String(index)}" is not one of none, minimal, all`);
  }
  if (index !== 'none' && (kind === 'summary' || global || type === 'container')) {
    ctx.fail('validation-error', 'invalid-field-index', 'summary, global and container fields cannot be indexed');
  }
  return index as ExtIndex;
}

/** Puts every field-node companion kv, removing stale ones. */
function emitFieldCompanions(
  ctx: DesignPlanningContext,
  tableId: number,
  fieldId: number,
  node: Node | undefined,
  kvs: Map<number, Buffer | undefined>,
): void {
  const path = fieldPath(tableId, fieldId);
  for (const [key, data] of kvs) {
    if (key === 13 || key === 24) {
      emitTextOrLong(ctx, path, node, key, data);
      continue;
    }
    if (data !== undefined) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key }, data });
    else if (kvOf(ctx, path, node, key) !== undefined) ctx.edits.push({ op: 'delete', path, key: { kind: 'kv', key } });
  }
}

function emitAutoEnterCalc(
  ctx: DesignPlanningContext,
  tableId: number,
  fieldId: number,
  node: Node | undefined,
  calc: { k4: Buffer; k5: Buffer; k6: Buffer } | undefined,
  replaceExisting: boolean,
): void {
  const calcPath = [...fieldPath(tableId, fieldId), P5];
  if (calc) {
    ctx.edits.push(
      { op: 'put', path: calcPath, key: { kind: 'kv', key: 4 }, data: calc.k4 },
      { op: 'put', path: calcPath, key: { kind: 'kv', key: 5 }, data: calc.k5 },
      { op: 'put', path: calcPath, key: { kind: 'kv', key: 6 }, data: calc.k6 },
    );
    return;
  }
  if (!replaceExisting) return;
  const touched = plannedSubtreeTouched(ctx, calcPath);
  if (touched === 'written' || (touched !== 'deleted' && node?.children.has(5))) {
    ctx.edits.push({ op: 'delete', path: calcPath, key: { kind: 'subtree' } });
  }
}

function emitIndexCounters(ctx: DesignPlanningContext, tableId: number, fieldId: number, type: ExtFieldType, index: ExtIndex): void {
  if (index === 'none') return;
  const path = [encPathInt(tableId), P1, encPathInt(fieldId)];
  ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 16 }, data: Buffer.alloc(16) });
  if (index === 'all' && type === 'text') ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 17 }, data: Buffer.alloc(16) });
}

// ---------------------------------------------------------------------------------------------------------------
// create_field
// ---------------------------------------------------------------------------------------------------------------

function handleCreateField(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as CreateFieldOperation;
  const tableId = ctx.resolveId(op.tableId, 'tableId');
  const table = ctx.tables.get(tableId);
  if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);
  const name = validateName(ctx, op.name, 'field');
  for (const f of table.fields.values()) {
    if (f.name.toLowerCase() === name.toLowerCase()) ctx.fail('conflict', 'duplicate-field-name', `field "${name}" already exists on table "${table.name}"`);
  }
  const kind = op.kind ?? 'normal';
  if (kind !== 'normal' && kind !== 'summary') ctx.fail('validation-error', 'invalid-field-kind', `field kind "${String(kind)}" is not normal or summary`);
  const type = op.type ?? (kind === 'summary' ? 'number' : undefined);
  if (!type || !FIELD_TYPE_CODES[type]) ctx.fail('validation-error', 'invalid-field-type', `field type "${String(op.type)}" is not one of ${Object.keys(FIELD_TYPE_CODES).join(', ')}`);
  const global = Boolean(op.global);
  if (kind === 'summary' && global) ctx.fail('validation-error', 'invalid-field-option', 'summary fields cannot use global storage');
  if (kind === 'summary' && !op.summary) ctx.fail('validation-error', 'missing-summary', 'summary fields need a summary definition');
  if (kind === 'normal' && op.summary) ctx.fail('validation-error', 'invalid-summary', 'summary is only valid with kind "summary"');
  const repetitions = checkRepetitions(ctx, op.repetitions ?? 1);
  if (kind === 'summary' && repetitions !== 1) ctx.fail('validation-error', 'invalid-repetitions', 'summary fields cannot repeat');
  if (!table.recordsKnown) {
    ctx.fail('unsupported', 'remote-records-not-materialized', `cannot add field "${name}" to table "${table.name}" because existing records are not materialized`);
  }
  const defaultIndex: ExtIndex = kind === 'normal' && !global && type !== 'container' && table.rowCount === 0 ? 'minimal' : 'none';
  const index = checkIndex(ctx, op.index ?? defaultIndex, type, kind, global);
  if (table.rowCount > 0 && index !== 'none') {
    ctx.fail('unsupported', 'index-rebuild-on-populated-table-unsupported', `adding an indexed field to populated table "${table.name}" requires an index rebuild (use index: "none")`);
  }

  const fieldId = table.maxFieldId + 1;
  const input: FieldEncodeInput = { table, fieldId, type, kind, global };
  const k2 = Buffer.alloc(26);
  k2[0] = kind === 'summary' ? 3 : 1;
  k2[1] = FIELD_TYPE_CODES[type];
  if (kind === 'normal') {
    k2[7] = 0x15; // English, as FileMaker writes normal fields
    k2[8] = indexByte(type, index);
  }
  if (global) k2[9] |= 0x01;
  k2.writeUInt16BE(repetitions, 24);
  const ae = applyAutoEnter(ctx, k2, op.autoEnter ?? null, input);
  const val = applyValidation(ctx, k2, op.validation ?? null, input);
  if (val.required && table.rowCount > 0) {
    ctx.fail('conflict', 'existing-records-violate-required', `cannot add required field "${name}" to populated table "${table.name}" (${table.rowCount} existing rows have no value)`);
  }
  const k9 = kind === 'summary' ? encodeSummaryK9(ctx, table, fieldId, op.summary!) : undefined;
  let comment: Buffer | undefined;
  if (op.comment !== undefined && op.comment !== '') {
    comment = encodeTextOrFail(ctx, String(op.comment), 'comment');
    if (comment.length > 255) ctx.fail('unsupported', 'comment-too-long', 'field comments longer than 255 encoded bytes are not supported (schema.ts reads them inline only)');
  }

  table.maxFieldId = fieldId;
  table.fieldCount += 1;
  table.fieldCatalogModCount += 1;
  ctx.registerHandle(op.handle, fieldId);

  const T = encPathInt(tableId);
  const SF = encodeSerialKey(fieldId);
  const cw = catalogCollationWeights(name);
  const ordinals = fieldOrdinals(ctx, tableId);
  const ordKey = u32be(table.fieldCount);
  ordinals.push({ key: ordKey, id: fieldId });
  fieldCatalogHeaderEdits(ctx, table, true);
  const path = fieldPath(tableId, fieldId);
  ctx.edits.push(
    { op: 'put', path: [T, P3, P1, P1], key: { kind: 'kvlong', key: Buffer.concat([cw, b(0, 0, 0)]) }, data: SF },
    { op: 'put', path: [T, P3, P1, P3], key: { kind: 'kvlong', key: ordKey }, data: SF },
    { op: 'put', path: [T, P3, P1, b(6)], key: { kind: 'kvlong', key: Buffer.concat([b(k2[0], typeTagOf(k2)), cw, b(0, 0)]) }, data: SF },
    { op: 'put', path, key: { kind: 'kv', key: 2 }, data: k2 },
  );
  if (comment) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 3 }, data: comment });
  if (val.k7) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 7 }, data: val.k7 });
  if (k9) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 9 }, data: k9 });
  if (ae.k12) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 12 }, data: ae.k12 });
  if (ae.k13) emitTextOrLong(ctx, path, undefined, 13, ae.k13);
  ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) });
  if (val.k24) emitTextOrLong(ctx, path, undefined, 24, val.k24);
  if (val.k33) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 33 }, data: val.k33 });
  if (val.k34) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 34 }, data: val.k34 });
  ctx.edits.push(
    { op: 'put', path, key: { kind: 'kv', key: 216 }, data: randomUuid16() },
    { op: 'put', path, key: { kind: 'kv', key: 217 }, data: randomUuid16() },
    { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
    { op: 'put', path, key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
    { op: 'put', path, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
    { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
  emitAutoEnterCalc(ctx, tableId, fieldId, undefined, ae.calc, false);
  if (table.rowCount === 0 && kind === 'normal') emitIndexCounters(ctx, tableId, fieldId, type, index);

  table.fields.set(fieldId, { id: fieldId, name, kind, type, k2, index });
  pushResult(ctx, {
    op: 'create_field',
    ...(op.handle ? { handle: op.handle } : {}),
    id: fieldId,
    tableId,
    fieldId,
    name,
    kind,
    type,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// update_field
// ---------------------------------------------------------------------------------------------------------------

function handleUpdateField(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpdateFieldOperation;
  const tableId = ctx.resolveId(op.tableId, 'tableId');
  const fieldId = ctx.resolveId(op.fieldId, 'fieldId');
  const table = ctx.tables.get(tableId);
  if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);
  const field = table.fields.get(fieldId);
  if (!field) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist on table "${table.name}"`);
  const touchesSomething = ['name', 'comment', 'type', 'global', 'repetitions', 'index', 'autoEnter', 'validation', 'summary'].some(
    (k) => (op as unknown as Record<string, unknown>)[k] !== undefined,
  );
  if (!touchesSomething) ctx.fail('validation-error', 'empty-field-update', 'update_field needs at least one property to change');
  if (field.kind === 'calculation') {
    if (op.type !== undefined || op.global !== undefined || op.index !== undefined || op.autoEnter !== undefined || op.validation !== undefined || op.summary !== undefined) {
      ctx.fail('unsupported', 'calculation-field-options', 'calculation field options are changed with set_field_calculation; update_field only renames or comments them');
    }
  }
  const kind = field.kind === 'summary' ? 'summary' : 'normal';
  if (op.summary !== undefined && kind !== 'summary') ctx.fail('validation-error', 'invalid-summary', `field "${field.name}" is not a summary field`);

  const node = fieldNode(ctx, tableId, fieldId);
  const path = fieldPath(tableId, fieldId);
  const T = encPathInt(tableId);
  const SF = encodeSerialKey(fieldId);
  const oldK2 = Buffer.from(field.k2);
  const k2 = Buffer.from(field.k2.length >= 26 ? field.k2 : Buffer.concat([field.k2, Buffer.alloc(26 - field.k2.length)]));
  const oldName = field.name;
  const populated = !table.recordsKnown || table.rowCount > 0;

  // Type
  let type = (FIELD_TYPE_NAMES[k2[1]] ?? 'text') as ExtFieldType;
  if (op.type !== undefined) {
    if (!FIELD_TYPE_CODES[op.type]) ctx.fail('validation-error', 'invalid-field-type', `field type "${String(op.type)}" is not supported`);
    if (op.type !== type) {
      if (populated) ctx.fail('unsupported', 'field-type-change-on-populated-table', `changing the type of "${field.name}" needs an empty table with known records`);
      type = op.type;
      k2[1] = FIELD_TYPE_CODES[type];
    }
  }
  // Global
  if (op.global !== undefined && Boolean(op.global) !== Boolean(k2[9] & 1)) {
    if (kind === 'summary' && op.global) ctx.fail('validation-error', 'invalid-field-option', 'summary fields cannot use global storage');
    if (populated) ctx.fail('unsupported', 'global-change-on-populated-table', `changing global storage of "${field.name}" needs an empty table with known records`);
    if (op.global) k2[9] |= 0x01;
    else k2[9] &= ~0x01;
  }
  const global = (k2[9] & 1) !== 0;
  const input: FieldEncodeInput = { table, fieldId, type, kind, global };

  // Repetitions
  if (op.repetitions !== undefined) {
    const reps = checkRepetitions(ctx, op.repetitions);
    if (kind === 'summary' && reps !== 1) ctx.fail('validation-error', 'invalid-repetitions', 'summary fields cannot repeat');
    const cur = k2.readUInt16BE(24);
    if (reps < cur && populated) ctx.fail('unsupported', 'repetition-shrink-on-populated-table', `reducing repetitions of "${field.name}" would drop stored values`);
    k2.writeUInt16BE(reps, 24);
  }

  // Index
  const oldIndex = indexOfK2(oldK2);
  let index = oldIndex;
  if (op.index !== undefined || (global && oldIndex !== 'none') || type !== FIELD_TYPE_NAMES[oldK2[1]]) {
    const requested = op.index ?? (global || type === 'container' ? 'none' : oldIndex);
    index = checkIndex(ctx, requested, type, kind, global);
    if (index !== oldIndex && populated) {
      ctx.fail('unsupported', 'index-rebuild-on-populated-table-unsupported', `changing the index of "${field.name}" on populated table "${table.name}" requires an index rebuild`);
    }
    if (kind === 'normal') k2[8] = (k2[8] & ~0xe0) | indexByte(type, index);
  }

  // Auto-enter / validation / summary
  const companions = new Map<number, Buffer | undefined>();
  let calc: { k4: Buffer; k5: Buffer; k6: Buffer } | undefined;
  let replaceCalc = false;
  if (op.autoEnter !== undefined) {
    const ae = applyAutoEnter(ctx, k2, op.autoEnter, input);
    companions.set(12, ae.k12);
    companions.set(13, ae.k13);
    calc = ae.calc;
    replaceCalc = true;
  }
  if (op.validation !== undefined) {
    const val = applyValidation(ctx, k2, op.validation, input);
    const wasRequired = (oldK2[15] & 0x08) !== 0;
    const wasUnique = (oldK2[15] & 0x10) !== 0;
    preflightRecords(ctx, table, fieldId, field.name, type, { required: val.required && !wasRequired, unique: val.unique && !wasUnique });
    companions.set(7, val.k7);
    companions.set(24, val.k24);
    companions.set(33, val.k33);
    companions.set(34, val.k34);
  }
  if (op.summary !== undefined) companions.set(9, encodeSummaryK9(ctx, table, fieldId, op.summary));
  if (op.comment !== undefined) {
    let comment: Buffer | undefined;
    if (op.comment !== null && op.comment !== '') {
      comment = encodeTextOrFail(ctx, String(op.comment), 'comment');
      if (comment.length > 255) ctx.fail('unsupported', 'comment-too-long', 'field comments longer than 255 encoded bytes are not supported');
    }
    companions.set(3, comment);
  }

  // Name
  let name = oldName;
  if (op.name !== undefined && op.name !== oldName) {
    name = validateName(ctx, op.name, 'field');
    for (const f of table.fields.values()) {
      if (f.id !== fieldId && f.name.toLowerCase() === name.toLowerCase()) {
        ctx.fail('conflict', 'duplicate-field-name', `field "${name}" already exists on table "${table.name}"`);
      }
    }
  }

  // Name / type indexes ([T,3,1,1] and [T,3,1,6])
  const typeKeyChanged = typeTagOf(oldK2) !== typeTagOf(k2) || oldK2[0] !== k2[0];
  if (name !== oldName) {
    const hdrNode = cachedNode(ctx, tableId, 3, 1);
    const oldCw = weightsOrUndefined(oldName);
    deleteNameIndexEntries(ctx, [T, P3, P1, P1], hdrNode?.child(1), SF, oldCw ? Buffer.concat([oldCw, b(0, 0, 0)]) : undefined);
    ctx.edits.push({ op: 'put', path: [T, P3, P1, P1], key: { kind: 'kvlong', key: Buffer.concat([catalogCollationWeights(name), b(0, 0, 0)]) }, data: SF });
    companions.set(16, encodeText(name));
  }
  if (name !== oldName || typeKeyChanged) {
    const hdrNode = cachedNode(ctx, tableId, 3, 1);
    deleteNameIndexEntries(ctx, [T, P3, P1, b(6)], hdrNode?.child(6), SF, fieldTypeIndexKey(oldK2, oldName));
    ctx.edits.push({ op: 'put', path: [T, P3, P1, b(6)], key: { kind: 'kvlong', key: fieldTypeIndexKey(k2, name)! }, data: SF });
  }

  // Index counters on empty tables
  if (index !== oldIndex || (index !== 'none' && type !== FIELD_TYPE_NAMES[oldK2[1]])) {
    const idxPath = [T, P1, encPathInt(fieldId)];
    const t = plannedSubtreeTouched(ctx, idxPath);
    const exists = t === 'written' || (t !== 'deleted' && cachedNode(ctx, tableId, 1)?.children.has(fieldId));
    if (kind !== 'normal' || index === 'none') {
      // Nothing is re-put under [T,1,F], so a subtree delete cannot remove a replacement under any apply order.
      if (exists) ctx.edits.push({ op: 'delete', path: idxPath, key: { kind: 'subtree' } });
    } else {
      // Counters are re-put at this path: delete only the k17 word counter when it is no longer wanted (leaf delete,
      // never a subtree delete over leaves being written), matching emitTextOrLong's ordering guarantee.
      emitIndexCounters(ctx, tableId, fieldId, type, index);
      const wantsWord = index === 'all' && type === 'text';
      const k17 = plannedKv(ctx, idxPath, 17);
      const hasK17 = k17 === undefined ? Boolean(cachedNode(ctx, tableId, 1)?.child(fieldId)?.kv.has(17)) : k17 !== null;
      if (!wantsWord && hasK17) ctx.edits.push({ op: 'delete', path: idxPath, key: { kind: 'kv', key: 17 } });
    }
  }

  if (!k2.equals(oldK2)) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 2 }, data: k2 });
  emitFieldCompanions(ctx, tableId, fieldId, node, companions);
  emitAutoEnterCalc(ctx, tableId, fieldId, node, calc, replaceCalc);
  ctx.edits.push(...stampEdits(ctx, path, nextFieldModCount(ctx, tableId, fieldId)));
  table.fieldCatalogModCount += 1;
  fieldCatalogHeaderEdits(ctx, table);

  field.k2 = k2;
  field.name = name;
  field.type = type;
  field.index = index;
  pushResult(ctx, { op: 'update_field', id: fieldId, tableId, fieldId, name });
}

// ---------------------------------------------------------------------------------------------------------------
// Reference scans
// ---------------------------------------------------------------------------------------------------------------

function layoutsNode(ctx: DesignPlanningContext): Node | undefined {
  return cachedNode(ctx, 4, 5);
}

/** Layouts whose field index [4,5,L,1,D(TO),F] lists (occurrence, field). */
function layoutsUsingField(ctx: DesignPlanningContext, tableId: number, fieldId: number): number[] {
  const out: number[] = [];
  const occIds = new Set([...ctx.occurrences.values()].filter((o) => o.tableId === tableId).map((o) => o.id));
  for (const [layoutId, l] of layoutsNode(ctx)?.numbered() ?? []) {
    for (const [occId, n] of l.child(1)?.numbered() ?? []) {
      if (occIds.has(occId) && n.children.has(fieldId)) {
        out.push(layoutId);
        break;
      }
    }
  }
  return out;
}

/** Layouts based on, or listing fields through, a table occurrence. */
function layoutsUsingOccurrence(ctx: DesignPlanningContext, occId: number): number[] {
  const out = new Set<number>();
  for (const l of ctx.snapshot.designSchema().layouts ?? []) if (l.tableOccurrenceId === occId) out.add(l.id);
  for (const [layoutId, l] of layoutsNode(ctx)?.numbered() ?? []) {
    if (l.child(1)?.children.has(occId)) out.add(layoutId);
  }
  return [...out];
}

function valueListsUsingField(ctx: DesignPlanningContext, tableId: number, fieldId: number): number[] {
  const occIds = new Set([...ctx.occurrences.values()].filter((o) => o.tableId === tableId).map((o) => o.id));
  return (ctx.snapshot.designSchema().valueLists ?? [])
    .filter((v) => v.field && occIds.has(v.field.occurrenceId) && (v.field.fieldId === fieldId || v.field.secondFieldId === fieldId))
    .filter((v) => valueListExists(ctx, v.id))
    .map((v) => v.id);
}

function valueListsUsingOccurrence(ctx: DesignPlanningContext, occId: number): number[] {
  return (ctx.snapshot.designSchema().valueLists ?? [])
    .filter((v) => v.field && (v.field.occurrenceId === occId || v.field.relatedFromId === occId))
    .filter((v) => valueListExists(ctx, v.id))
    .map((v) => v.id);
}

function summariesUsingField(ctx: DesignPlanningContext, table: VirtualTableState, fieldId: number): number[] {
  const out: number[] = [];
  for (const f of table.fields.values()) {
    if (f.kind !== 'summary' || f.id === fieldId) continue;
    const k9 = kvOf(ctx, fieldPath(table.id, f.id), fieldNode(ctx, table.id, f.id), 9);
    if (k9 && k9.length > 10 && pathValue(k9.subarray(10, 10 + k9[9])) === fieldId) out.push(f.id);
  }
  return out;
}

/**
 * Effective kv and segment leaves of the node at `path`: the tree node's leaves with every pending edit applied in
 * order. A subtree delete of the node or an ancestor drops everything before it (tree leaves included), so a deleted
 * field or calc yields no leaves unless rewritten later in the batch.
 */
function plannedNodeLeaves(ctx: DesignPlanningContext, path: readonly Buffer[], dbNode: Node | undefined): { kv: Map<number, Buffer>; segment: Map<number, Buffer> } {
  const kv = new Map<number, Buffer>();
  const segment = new Map<number, Buffer>();
  for (const [k, v] of dbNode?.kv ?? []) kv.set(k, Buffer.from(v));
  for (const [k, v] of dbNode?.segments ?? []) segment.set(k, Buffer.from(v));
  for (const e of ctx.edits) {
    if (e.op === 'delete' && e.key.kind === 'subtree' && pathStarts(path, e.path)) {
      kv.clear();
      segment.clear();
      continue;
    }
    if (!pathEq(e.path, path)) continue;
    if (e.key.kind === 'kv') {
      if (e.op === 'put') kv.set(e.key.key, Buffer.from(e.data!));
      else kv.delete(e.key.key);
    } else if (e.key.kind === 'segment') {
      if (e.op === 'put') segment.set(e.key.index, Buffer.from(e.data!));
      else segment.delete(e.key.index);
    }
  }
  return { kv, segment };
}

/**
 * Pending-aware equivalent of the reader's `calcTokens(node)` for the calc node at `calcPath`: inline kv 5, else
 * inline segment 5, else the long child node 5 (parts 1..n from kv or segment leaves, concatenated in key order like
 * `Node.longBytes`, truncated to its k0 length when k0 is a u32).
 */
function effectiveCalcTokens(ctx: DesignPlanningContext, calcPath: readonly Buffer[], dbCalcNode: Node | undefined): Buffer | undefined {
  const own = plannedNodeLeaves(ctx, calcPath, dbCalcNode);
  const inline = own.kv.get(5) ?? own.segment.get(5);
  if (inline) return inline;
  const long = plannedNodeLeaves(ctx, [...calcPath, b(5)], dbCalcNode?.child(5));
  const parts = new Map<number, Buffer>();
  for (const [k, v] of long.kv) if (k >= 1) parts.set(k, v);
  for (const [k, v] of long.segment) if (k >= 1) parts.set(k, v);
  if (parts.size === 0) return undefined;
  const joined = Buffer.concat([...parts.keys()].sort((x, y) => x - y).map((k) => parts.get(k)!));
  const k0 = long.kv.get(0);
  return k0?.length === 4 && k0.readUInt32BE(0) < joined.length ? joined.subarray(0, k0.readUInt32BE(0)) : joined;
}

/** Field-node children that hold a calculation: 5 field/auto-enter calc, 25 validation calc, 32 message calc. */
const CALC_CHILDREN = [5, 25, 32] as const;

interface CalcRefScan {
  /** Where the calculation lives, e.g. "calculation Orders::Total (field 7, child 5)". */
  where: string;
  tableId: number;
  fieldId: number;
  contextOccurrenceId?: number;
  refs: { occurrenceId?: number; fieldId?: number }[];
}

/**
 * Every field calculation in every table, read through pending edits (calcs created or replaced earlier in this
 * transaction by set_field_calculation or create_field are included; deleted fields are skipped), with the
 * (occurrence, field) pairs its 0x16 field-reference tokens name.
 */
function scanFieldCalculations(ctx: DesignPlanningContext): CalcRefScan[] {
  const out: CalcRefScan[] = [];
  for (const table of ctx.tables.values()) {
    for (const field of table.fields.values()) {
      const node = fieldNode(ctx, table.id, field.id);
      for (const child of CALC_CHILDREN) {
        const path = [...fieldPath(table.id, field.id), b(child)];
        const tokens = effectiveCalcTokens(ctx, path, node?.child(child));
        if (!tokens?.length) continue;
        const k4 = kvOf(ctx, path, node?.child(child), 4);
        const contextOccurrenceId = k4 && k4.length === 4 && k4[0] === 3 ? decodeToSeg(k4.subarray(1)) : undefined;
        const refs: { occurrenceId?: number; fieldId?: number }[] = [];
        try {
          decodeCalc(tokens, (occurrenceId, fieldId) => {
            refs.push({ occurrenceId, fieldId });
            return 'f';
          });
        } catch {
          // Undecodable formula: nothing to report from it.
        }
        if (refs.length) out.push({ where: `calculation ${table.name}::${field.name} (field ${field.id}, child ${child})`, tableId: table.id, fieldId: field.id, contextOccurrenceId, refs });
      }
    }
  }
  return out;
}

function calculationsUsingField(ctx: DesignPlanningContext, tableId: number, fieldId: number): string[] {
  const occIds = new Set([...ctx.occurrences.values()].filter((o) => o.tableId === tableId).map((o) => o.id));
  return scanFieldCalculations(ctx)
    .filter((c) => !(c.tableId === tableId && c.fieldId === fieldId))
    .filter((c) => c.refs.some((r) => r.fieldId === fieldId && occIds.has(r.occurrenceId ?? c.contextOccurrenceId ?? -1)))
    .map((c) => c.where);
}

function calculationsUsingOccurrence(ctx: DesignPlanningContext, occId: number): string[] {
  return scanFieldCalculations(ctx)
    .filter((c) => c.contextOccurrenceId === occId || c.refs.some((r) => r.occurrenceId === occId))
    .map((c) => c.where);
}

// ---------------------------------------------------------------------------------------------------------------
// delete_field
// ---------------------------------------------------------------------------------------------------------------

function deleteFieldCore(ctx: DesignPlanningContext, table: VirtualTableState, fieldId: number): void {
  const field = table.fields.get(fieldId)!;
  const T = encPathInt(table.id);
  const SF = encodeSerialKey(fieldId);
  const hdrNode = cachedNode(ctx, table.id, 3, 1);
  const cw = weightsOrUndefined(field.name);
  deleteNameIndexEntries(ctx, [T, P3, P1, P1], hdrNode?.child(1), SF, cw ? Buffer.concat([cw, b(0, 0, 0)]) : undefined);
  deleteNameIndexEntries(ctx, [T, P3, P1, b(6)], hdrNode?.child(6), SF, fieldTypeIndexKey(field.k2, field.name));
  removeOrdinal(ctx, [T, P3, P1, P3], fieldOrdinals(ctx, table.id), fieldId, encodeSerialKey);
  ctx.edits.push({ op: 'delete', path: fieldPath(table.id, fieldId), key: { kind: 'subtree' } });
  const idxPath = [T, P1, encPathInt(fieldId)];
  const t = plannedSubtreeTouched(ctx, idxPath);
  if (t === 'written' || (t !== 'deleted' && cachedNode(ctx, table.id, 1)?.children.has(fieldId))) {
    ctx.edits.push({ op: 'delete', path: idxPath, key: { kind: 'subtree' } });
  }
  table.fields.delete(fieldId);
  table.fieldCount = Math.max(0, table.fieldCount - 1);
  table.fieldCatalogModCount += 1;
  fieldCatalogHeaderEdits(ctx, table);
}

function handleDeleteField(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteFieldOperation;
  const tableId = ctx.resolveId(op.tableId, 'tableId');
  const fieldId = ctx.resolveId(op.fieldId, 'fieldId');
  const table = ctx.tables.get(tableId);
  if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);
  const field = table.fields.get(fieldId);
  if (!field) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist on table "${table.name}"`);

  const occIds = new Set([...ctx.occurrences.values()].filter((o) => o.tableId === tableId).map((o) => o.id));
  const refs: string[] = [];
  for (const r of ctx.relationships.values()) {
    for (const p of r.predicates.values()) {
      if ((occIds.has(r.leftOccurrenceId) && p.leftFieldId === fieldId) || (occIds.has(r.rightOccurrenceId) && p.rightFieldId === fieldId)) {
        refs.push(`relationship ${r.id}`);
        break;
      }
    }
  }
  for (const s of summariesUsingField(ctx, table, fieldId)) refs.push(`summary field ${s}`);
  for (const l of layoutsUsingField(ctx, tableId, fieldId)) refs.push(`layout ${l}`);
  for (const v of valueListsUsingField(ctx, tableId, fieldId)) refs.push(`value list ${v}`);
  for (const c of calculationsUsingField(ctx, tableId, fieldId)) refs.push(c);
  if (refs.length > 0 && op.force !== true) {
    ctx.fail('validation-error', 'field-in-use', `field "${field.name}" is referenced by ${refs.join(', ')}; pass force: true to delete it anyway`);
  }
  const name = field.name;
  deleteFieldCore(ctx, table, fieldId);
  pushResult(ctx, { op: 'delete_field', id: fieldId, tableId, fieldId, name, ...(refs.length ? { danglingReferences: refs } : {}) });
}

// ---------------------------------------------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------------------------------------------

function tableHeader(ctx: DesignPlanningContext): CatalogHeaderState {
  return catalogHeader(ctx, [3, 16, 1], [P3, P16, P1], ctx.tables.size);
}

function nextTableModCount(ctx: DesignPlanningContext, tableId: number): number {
  return serialOr(kvOf(ctx, [P3, P16, P5, encPathInt(tableId)], cachedNode(ctx, 3, 16, 5)?.child(tableId), 252), 1) + 1;
}

function catalogHeaderEdits(ctx: DesignPlanningContext, path: Buffer[], h: CatalogHeaderState): void {
  ctx.edits.push(
    { op: 'put', path, key: { kind: 'kv', key: 4 }, data: u32be(h.count) },
    { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(h.modCount) },
    { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

function handleRenameTable(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as RenameTableOperation;
  const tableId = ctx.resolveId(op.tableId, 'tableId');
  const table = ctx.tables.get(tableId);
  if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);
  const name = validateName(ctx, op.name, 'table');
  for (const t of ctx.tables.values()) {
    if (t.id !== tableId && t.name.toLowerCase() === name.toLowerCase()) ctx.fail('conflict', 'duplicate-table-name', `table "${name}" already exists`);
  }
  const oldName = table.name;
  if (name !== oldName) {
    const T = encPathInt(tableId);
    const ST = encodeSerialKey(tableId);
    const oldCw = weightsOrUndefined(oldName);
    deleteNameIndexEntries(ctx, [P3, P16, P1, P1], cachedNode(ctx, 3, 16, 1)?.child(1), ST, oldCw ? Buffer.concat([oldCw, b(0, 0, 0)]) : undefined);
    ctx.edits.push(
      { op: 'put', path: [P3, P16, P1, P1], key: { kind: 'kvlong', key: Buffer.concat([catalogCollationWeights(name), b(0, 0, 0)]) }, data: ST },
      { op: 'put', path: [P3, P16, P5, T], key: { kind: 'kv', key: 16 }, data: encodeText(name) },
      ...stampEdits(ctx, [P3, P16, P5, T], nextTableModCount(ctx, tableId)),
    );
    const h = tableHeader(ctx);
    h.modCount += 1;
    catalogHeaderEdits(ctx, [P3, P16, P1], h);
    table.name = name;
  }
  pushResult(ctx, { op: 'rename_table', id: tableId, tableId, name, previousName: oldName });
}

function handleDeleteTable(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteTableOperation;
  const tableId = ctx.resolveId(op.tableId, 'tableId');
  const table = ctx.tables.get(tableId);
  if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);
  const occs = [...ctx.occurrences.values()].filter((o) => o.tableId === tableId);
  if (occs.length > 0 && op.force !== true) {
    ctx.fail('validation-error', 'table-in-use', `table "${table.name}" is used by table occurrence(s) ${occs.map((o) => `"${o.name}"`).join(', ')}; pass force: true to delete it and them`);
  }
  const cascaded: number[] = [];
  const cascadedRels: number[] = [];
  for (const o of occs) {
    cascadedRels.push(...deleteOccurrenceCore(ctx, o.id));
    cascaded.push(o.id);
  }
  const T = encPathInt(tableId);
  const ST = encodeSerialKey(tableId);
  const h = tableHeader(ctx);
  const cw = weightsOrUndefined(table.name);
  deleteNameIndexEntries(ctx, [P3, P16, P1, P1], cachedNode(ctx, 3, 16, 1)?.child(1), ST, cw ? Buffer.concat([cw, b(0, 0, 0)]) : undefined);
  removeOrdinal(ctx, [P3, P16, P1, P3], h.ordinals, tableId, encodeSerialKey);
  ctx.edits.push(
    { op: 'delete', path: [P3, P16, P5, T], key: { kind: 'subtree' } },
    { op: 'delete', path: [T], key: { kind: 'subtree' } },
  );
  h.count = Math.max(0, h.count - 1);
  h.modCount += 1;
  catalogHeaderEdits(ctx, [P3, P16, P1], h);
  ctx.tables.delete(tableId);
  pushResult(ctx, {
    op: 'delete_table',
    id: tableId,
    tableId,
    name: table.name,
    ...(cascaded.length ? { deletedOccurrenceIds: cascaded } : {}),
    ...(cascadedRels.length ? { deletedRelationshipIds: cascadedRels } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Table occurrences
// ---------------------------------------------------------------------------------------------------------------

function occHeader(ctx: DesignPlanningContext): CatalogHeaderState {
  return catalogHeader(ctx, [3, 17, 1], [P3, P17, P1], ctx.occurrences.size);
}

function occPath(occId: number): Buffer[] {
  return [P3, P17, P5, encodeToSeg(occId)];
}

function occK2(ctx: DesignPlanningContext, occId: number): Buffer | undefined {
  return kvOf(ctx, occPath(occId), cachedNode(ctx, 3, 17, 5)?.child(occId), 2);
}

function handleUpdateTableOccurrence(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpdateTableOccurrenceOperation;
  const occId = ctx.resolveId(op.occurrenceId, 'occurrenceId');
  const occ = ctx.occurrences.get(occId);
  if (!occ) ctx.fail('validation-error', 'unknown-occurrence', `table occurrence ${occId} does not exist`);
  if (op.collapsed !== undefined) {
    ctx.fail('unsupported', 'occurrence-collapsed-encoding-undecoded', 'the collapsed state of a table occurrence box is not decoded by the native reader, so it cannot be written faithfully');
  }
  const geometry = op.x !== undefined || op.y !== undefined || op.width !== undefined || op.height !== undefined;
  if (op.name === undefined && !geometry && op.color === undefined) {
    ctx.fail('validation-error', 'empty-occurrence-update', 'update_table_occurrence needs name, x, y, width, height or color');
  }
  const path = occPath(occId);
  const S = encodeToRef(occId);
  const oldName = occ.name;
  let name = oldName;
  if (op.name !== undefined && op.name !== oldName) {
    name = validateName(ctx, op.name, 'table-occurrence');
    for (const o of ctx.occurrences.values()) {
      if (o.id !== occId && o.name.toLowerCase() === name.toLowerCase()) ctx.fail('conflict', 'duplicate-occurrence-name', `table occurrence "${name}" already exists`);
    }
    const oldCw = weightsOrUndefined(oldName);
    deleteNameIndexEntries(ctx, [P3, P17, P1, P1], cachedNode(ctx, 3, 17, 1)?.child(1), S, oldCw ? Buffer.concat([oldCw, b(0, 0, 0)]) : undefined);
    ctx.edits.push(
      { op: 'put', path: [P3, P17, P1, P1], key: { kind: 'kvlong', key: Buffer.concat([catalogCollationWeights(name), b(0, 0, 0)]) }, data: S },
      { op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) },
    );
  }
  if (geometry || op.color !== undefined) {
    const cur = occK2(ctx, occId);
    if (!cur || cur.length < 23 || cur[4] !== 2) {
      ctx.fail('unsupported', 'occurrence-definition-unrecognised', `table occurrence ${occId} has no graph box in a form schema.ts reads`);
    }
    const k2 = Buffer.from(cur);
    const setF = (v: number | undefined, at: number, what: string, positive: boolean) => {
      if (v === undefined) return;
      if (typeof v !== 'number' || !Number.isFinite(v) || (positive && v <= 0) || Math.abs(v) > 1e7) {
        ctx.fail('validation-error', 'invalid-bounds', `${what} must be a finite${positive ? ' positive' : ''} number`);
      }
      k2.writeFloatBE(v, at);
    };
    setF(op.x, 7, 'x', false);
    setF(op.y, 11, 'y', false);
    setF(op.width, 15, 'width', true);
    setF(op.height, 19, 'height', true);
    if (op.color !== undefined) {
      if (typeof op.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(op.color)) ctx.fail('validation-error', 'invalid-color', 'color must be #rrggbb');
      if (k2.length < 35) ctx.fail('unsupported', 'occurrence-definition-unrecognised', `table occurrence ${occId} stores no colour (definition shorter than 35 bytes)`);
      Buffer.from(op.color.slice(1), 'hex').copy(k2, k2.length - 4);
    }
    ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 2 }, data: k2 });
  }
  occ.modCount += 1;
  ctx.edits.push(...stampEdits(ctx, path, occ.modCount));
  const h = occHeader(ctx);
  h.modCount += 1;
  catalogHeaderEdits(ctx, [P3, P17, P1], h);
  occ.name = name;
  pushResult(ctx, { op: 'update_table_occurrence', id: occId, occurrenceId: occId, tableId: occ.tableId, name });
}

/** Deletes a TO and every relationship touching it (callers check references first). */
function deleteOccurrenceCore(ctx: DesignPlanningContext, occId: number): number[] {
  const occ = ctx.occurrences.get(occId)!;
  const removedRels: number[] = [];
  for (const r of [...ctx.relationships.values()]) {
    if (r.leftOccurrenceId === occId || r.rightOccurrenceId === occId) {
      deleteRelationshipCore(ctx, r.id);
      removedRels.push(r.id);
    }
  }
  const D = encodeToSeg(occId);
  const S = encodeToRef(occId);
  const h = occHeader(ctx);
  const cw = weightsOrUndefined(occ.name);
  deleteNameIndexEntries(ctx, [P3, P17, P1, P1], cachedNode(ctx, 3, 17, 1)?.child(1), S, cw ? Buffer.concat([cw, b(0, 0, 0)]) : undefined);
  removeOrdinal(ctx, [P3, P17, P1, P3], h.ordinals, occId, encodeToRef);
  const hdr = cachedNode(ctx, 3, 17, 1);
  for (const sub of [8, 14]) {
    const p = [P3, P17, P1, b(sub), D];
    const t = plannedSubtreeTouched(ctx, p);
    if (t === 'written' || (t !== 'deleted' && hdr?.child(sub)?.children.has(occId))) ctx.edits.push({ op: 'delete', path: p, key: { kind: 'subtree' } });
  }
  ctx.edits.push({ op: 'delete', path: occPath(occId), key: { kind: 'subtree' } });
  h.count = Math.max(0, h.count - 1);
  h.modCount += 1;
  catalogHeaderEdits(ctx, [P3, P17, P1], h);
  ctx.occurrences.delete(occId);
  return removedRels;
}

function handleDeleteTableOccurrence(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteTableOccurrenceOperation;
  const occId = ctx.resolveId(op.occurrenceId, 'occurrenceId');
  const occ = ctx.occurrences.get(occId);
  if (!occ) ctx.fail('validation-error', 'unknown-occurrence', `table occurrence ${occId} does not exist`);
  const refs: string[] = [];
  for (const r of ctx.relationships.values()) {
    if (r.leftOccurrenceId === occId || r.rightOccurrenceId === occId) refs.push(`relationship ${r.id}`);
  }
  for (const l of layoutsUsingOccurrence(ctx, occId)) refs.push(`layout ${l}`);
  for (const v of valueListsUsingOccurrence(ctx, occId)) refs.push(`value list ${v}`);
  for (const c of calculationsUsingOccurrence(ctx, occId)) refs.push(c);
  if (refs.length > 0 && op.force !== true) {
    ctx.fail('validation-error', 'occurrence-in-use', `table occurrence "${occ.name}" is referenced by ${refs.join(', ')}; pass force: true to delete it (its relationships are deleted with it)`);
  }
  const name = occ.name;
  const removedRels = deleteOccurrenceCore(ctx, occId);
  pushResult(ctx, {
    op: 'delete_table_occurrence',
    id: occId,
    occurrenceId: occId,
    name,
    ...(removedRels.length ? { deletedRelationshipIds: removedRels } : {}),
    ...(refs.length ? { danglingReferences: refs.filter((r) => !r.startsWith('relationship')) } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Relationships
// ---------------------------------------------------------------------------------------------------------------

function relHeader(ctx: DesignPlanningContext): CatalogHeaderState {
  return catalogHeader(ctx, [3, 251, 1], [P3, P251, P1], ctx.relationships.size);
}

function relPath(relId: number): Buffer[] {
  return [P3, b(251), P5, encPathInt(relId)];
}

function componentOf(ctx: DesignPlanningContext, start: number): Set<number> {
  const seen = new Set([start]);
  const q = [start];
  while (q.length) {
    const cur = q.shift()!;
    for (const r of ctx.relationships.values()) {
      const next = r.leftOccurrenceId === cur ? r.rightOccurrenceId : r.rightOccurrenceId === cur ? r.leftOccurrenceId : undefined;
      if (next !== undefined && !seen.has(next)) {
        seen.add(next);
        q.push(next);
      }
    }
  }
  return seen;
}

/**
 * Rewrites the reachability routing table [3,17,1,8,D(src)] for `sources` from the current relationship set:
 * each entry is <D(dst)><S(first-hop relationship)> found by BFS (same algorithm as design-write add_relationship).
 */
function rebuildReachability(ctx: DesignPlanningContext, sources: Iterable<number>): void {
  const hdr = cachedNode(ctx, 3, 17, 1)?.child(8);
  for (const src of sources) {
    if (!ctx.occurrences.has(src)) continue;
    const firstHop = new Map<number, number>();
    const q: { node: number; rel: number }[] = [];
    for (const r of ctx.relationships.values()) {
      const n = r.leftOccurrenceId === src ? r.rightOccurrenceId : r.rightOccurrenceId === src ? r.leftOccurrenceId : undefined;
      if (n !== undefined && n !== src && !firstHop.has(n)) {
        firstHop.set(n, r.id);
        q.push({ node: n, rel: r.id });
      }
    }
    while (q.length) {
      const { node, rel } = q.shift()!;
      for (const r of ctx.relationships.values()) {
        const n = r.leftOccurrenceId === node ? r.rightOccurrenceId : r.rightOccurrenceId === node ? r.leftOccurrenceId : undefined;
        if (n !== undefined && n !== src && !firstHop.has(n)) {
          firstHop.set(n, rel);
          q.push({ node: n, rel });
        }
      }
    }
    const path = [P3, P17, P1, b(8), encodeToSeg(src)];
    const existingNode = hdr?.child(src);
    const existingMap = new Map<string, string>();
    for (const d of existingNode?.data ?? []) {
      if (d.length > 3) existingMap.set(Buffer.from(d.subarray(0, 3)).toString('hex'), Buffer.from(d.subarray(3)).toString('hex'));
    }
    for (const e of existingNode?.kvLong ?? []) {
      existingMap.set(Buffer.from(e.key).toString('hex'), Buffer.from(e.data).toString('hex'));
    }
    const wantedMap = new Map<string, { dstSeg: Buffer; hopSer: Buffer }>();
    for (const [dst, rel] of firstHop) {
      const dstSeg = encodeToSeg(dst);
      const hopSer = encodeSerialKey(rel);
      wantedMap.set(dstSeg.toString('hex'), { dstSeg, hopSer });
    }
    for (const dstHex of existingMap.keys()) {
      if (!wantedMap.has(dstHex)) {
        ctx.edits.push({ op: 'delete', path, key: { kind: 'kvlong', key: Buffer.from(dstHex, 'hex') } });
      }
    }
    for (const [dstHex, { dstSeg, hopSer }] of wantedMap) {
      if (existingMap.get(dstHex) !== hopSer.toString('hex')) {
        ctx.edits.push({ op: 'put', path, key: { kind: 'kvlong', key: dstSeg }, data: hopSer });
      }
    }
  }
}

function deleteRelationshipCore(ctx: DesignPlanningContext, relId: number): void {
  const rel = ctx.relationships.get(relId)!;
  const before = new Set([...componentOf(ctx, rel.leftOccurrenceId), ...componentOf(ctx, rel.rightOccurrenceId)]);
  const leftSeg = encodeToSeg(rel.leftOccurrenceId);
  const rightSeg = encodeToSeg(rel.rightOccurrenceId);
  ctx.edits.push(
    { op: 'delete', path: relPath(relId), key: { kind: 'subtree' } },
    { op: 'delete', path: [P3, P17, P5, leftSeg, P251], key: { kind: 'kvlong', key: rightSeg } },
    { op: 'delete', path: [P3, P17, P5, rightSeg, P251], key: { kind: 'kvlong', key: leftSeg } },
  );
  for (const id of [rel.leftOccurrenceId, rel.rightOccurrenceId]) {
    const o = ctx.occurrences.get(id);
    if (!o) continue;
    o.modCount += 1;
    ctx.edits.push({ op: 'put', path: occPath(id), key: { kind: 'kv', key: 252 }, data: encodeSerialKey(o.modCount) });
  }
  ctx.relationships.delete(relId);
  const h = relHeader(ctx);
  h.count = Math.max(0, h.count - 1);
  h.modCount += 1;
  catalogHeaderEdits(ctx, [P3, b(251), P1], h);
  rebuildReachability(ctx, before);
}

function handleDeleteRelationship(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteRelationshipOperation;
  const relId = ctx.resolveId(op.relationshipId, 'relationshipId');
  const rel = ctx.relationships.get(relId);
  if (!rel) ctx.fail('validation-error', 'unknown-relationship', `relationship ${relId} does not exist`);
  deleteRelationshipCore(ctx, relId);
  pushResult(ctx, {
    op: 'delete_relationship',
    id: relId,
    relationshipId: relId,
    leftOccurrenceId: rel.leftOccurrenceId,
    rightOccurrenceId: rel.rightOccurrenceId,
  });
}

function handleUpdateRelationshipOptions(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpdateRelationshipOptionsOperation;
  const relId = ctx.resolveId(op.relationshipId, 'relationshipId');
  const rel = ctx.relationships.get(relId);
  if (!rel) ctx.fail('validation-error', 'unknown-relationship', `relationship ${relId} does not exist`);
  const flags = ['leftAllowCreate', 'rightAllowCreate', 'leftCascadeDelete', 'rightCascadeDelete'] as const;
  if (flags.every((k) => op[k] === undefined) && op.leftSort === undefined && op.rightSort === undefined) {
    ctx.fail('validation-error', 'empty-relationship-update', 'update_relationship_options needs at least one option');
  }
  for (const k of flags) {
    if (op[k] !== undefined && typeof op[k] !== 'boolean') ctx.fail('validation-error', 'invalid-relationship-option', `${k} must be a boolean`);
  }
  const path = relPath(relId);
  const cur = kvOf(ctx, path, cachedNode(ctx, 3, 251, 5)?.child(relId), 2);
  if (!cur || cur[0] !== 4 || cur.length < 22) {
    ctx.fail('unsupported', 'relationship-definition-unrecognised', `relationship ${relId} has no definition in a form schema.ts reads`);
  }
  const k2 = Buffer.from(cur);
  const last = k2.length - 1;
  // Sort: readRelationships decodes only that a side is sorted (bits 0x80 left / 0x40 right, longer definition), not the
  // sort records, so a sort can be neither written nor removed faithfully. An empty array on an unsorted side is a no-op.
  for (const [side, spec, bit] of [['left', op.leftSort, 0x80], ['right', op.rightSort, 0x40]] as const) {
    if (spec === undefined) continue;
    if (!Array.isArray(spec)) ctx.fail('validation-error', 'invalid-relationship-sort', `${side}Sort must be an array`);
    if (spec.length > 0 || (k2[last] & bit) !== 0) {
      ctx.fail('unsupported', 'relationship-sort-encoding-undecoded', `relationship sort records are not decoded by the native reader (only the sorted flag is), so ${side}Sort cannot be written faithfully`);
    }
  }
  // Last byte: 0x20/0x10 allow creation left/right, 0x02/0x01 delete left/right (readRelationships).
  const setBit = (v: boolean | undefined, bit: number) => {
    if (v === undefined) return;
    if (v) k2[last] |= bit;
    else k2[last] &= ~bit;
  };
  setBit(op.leftAllowCreate, 0x20);
  setBit(op.rightAllowCreate, 0x10);
  setBit(op.leftCascadeDelete, 0x02);
  setBit(op.rightCascadeDelete, 0x01);
  rel.modCount += 1;
  ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 2 }, data: k2 }, ...stampEdits(ctx, path, rel.modCount));
  pushResult(ctx, {
    op: 'update_relationship_options',
    id: relId,
    relationshipId: relId,
    leftAllowCreate: (k2[last] & 0x20) !== 0,
    rightAllowCreate: (k2[last] & 0x10) !== 0,
    leftCascadeDelete: (k2[last] & 0x02) !== 0,
    rightCascadeDelete: (k2[last] & 0x01) !== 0,
  });
}

registerDesignExtension('create_field', handleCreateField);
registerDesignExtension('update_field', handleUpdateField);
registerDesignExtension('delete_field', handleDeleteField);
registerDesignExtension('rename_table', handleRenameTable);
registerDesignExtension('delete_table', handleDeleteTable);
registerDesignExtension('update_table_occurrence', handleUpdateTableOccurrence);
registerDesignExtension('delete_table_occurrence', handleDeleteTableOccurrence);
registerDesignExtension('update_relationship_options', handleUpdateRelationshipOptions);
registerDesignExtension('delete_relationship', handleDeleteRelationship);
