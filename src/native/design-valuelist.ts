// Native .fmp12 value list writer (Wave 1B): `upsert_value_list`, `delete_value_list`.
//
// Inverts `readValueLists`, `valueListField` and `valueListExternal` in vendor/fmp12-reader/src/schema.ts.
// Storage (matched against Flicks, the only sample with value lists):
//   [33,1]        k0 last id (serial key), k4 count (u32), k252 modCount, k31875 timestamp
//   [33,1,1]      kvlong <collation weights>000000 -> S(id)               (name index)
//   [33,1,3]      kvlong u32(ordinal) -> S(id)                              (creation order, renumbered on delete)
//   [33,1,6]      kvlong 00 <kind> <weights> 0000 -> S(id)                  (kind 00 custom, 01 field; 02 external inferred)
//   [33,1,7]      data <path int id>                                         (one entry per list)
//   [33,5,VL]     k16 name, k216 uuid, k252 modCount, 31873..31875 stamps, and:
//                   custom:   k3 values joined by CR (inline <= MAX_INLINE_VALUE), else long child 3
//                             (k0 u32 length, parts 1..n of <= 1000 bytes)
//                   field:    k2 = 01 00 06 <TO ref><field ref> 00 01 <TO2 ref><field2 ref> 00 01 <related TO ref>
//                             02 01 00  02 01 00  01 7a
//                   external: k2 = 02 00 06, five zero refs in the same slots, <data source ref><list id ref> 01 7a
// Batched create -> rename -> delete within one transaction is tracked in a WeakMap keyed on the planning context.

import {
  randomUuid16,
  registerDesignExtension,
  u32be,
  type DesignExtensionOperation,
  type DesignOperationResult,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import { encodeToSeg } from './catalog-chunks.ts';
import {
  cachedNode,
  catalogHeader,
  decodeIdData,
  deleteNameIndexEntries,
  emitTextOrLong,
  encodeRef,
  encodeTextOrFail,
  plannedDataSet,
  plannedKv,
  removeOrdinal,
  serialOr,
  validateName,
  weightsOrUndefined,
} from './design-schema-ext.ts';
import { decodeText } from '../../vendor/fmp12-reader/src/scsu.ts';
import { encodeSerialKey, encodeText } from './encode.ts';
import { encPathInt } from './split.ts';

export type ValueListKindSpec =
  | { readonly kind: 'custom'; readonly values: readonly string[] }
  | {
      readonly kind: 'field';
      readonly primaryOccurrenceId: IdOrHandle;
      readonly primaryFieldId: IdOrHandle;
      readonly secondaryOccurrenceId?: IdOrHandle;
      readonly secondaryFieldId?: IdOrHandle;
      readonly showOnlySecond?: boolean;
      readonly sortBy?: 'first' | 'second';
      readonly relatedOnlyFromOccurrenceId?: IdOrHandle;
      readonly includeAllValues?: boolean;
    }
  | {
      readonly kind: 'external';
      readonly dataSourceId: IdOrHandle;
      /** The list's id in the other file: what schema.ts reads (valueListExternal). */
      readonly externalValueListId?: number;
      /** Accepted for callers that know the name; the file stores only the id, so the id is required. */
      readonly externalValueListName?: string;
    };

export type UpsertValueListOperation = {
  readonly op: 'upsert_value_list';
  readonly valueListId?: IdOrHandle;
  readonly handle?: string;
  readonly name?: string;
} & Partial<ValueListKindSpec>;

export interface DeleteValueListOperation {
  readonly op: 'delete_value_list';
  readonly valueListId: IdOrHandle;
}

type VlKind = 'custom' | 'field' | 'external';

interface VlMember {
  id: number;
  name: string;
  kind: VlKind;
  modCount: number;
}

interface VlBatchState {
  members: Map<number, VlMember>;
  lastId: number;
  count: number;
  modCount: number;
  ordinals: { key: Buffer; id: number }[];
}

const VL_STATES = new WeakMap<DesignPlanningContext, VlBatchState>();
const P33 = Buffer.of(33);
const P1 = Buffer.of(1);
const P5 = Buffer.of(5);
const KIND_BYTES: Record<VlKind, number> = { custom: 0, field: 1, external: 2 };
const ZERO_REF = Buffer.of(0x02, 0x01, 0x00);
const SEP = Buffer.of(0x00, 0x01);
const TRAILER = Buffer.of(0x01, 0x7a);

function kindOfNode(k2: Uint8Array | undefined, hasCustom: boolean): VlKind {
  if (hasCustom) return 'custom';
  if (k2?.[0] === 2) return 'external';
  if (k2?.[0] === 1) return 'field';
  return 'custom';
}

/**
 * Batch state: members are cached for the transaction (only these ops create or delete value lists); the header
 * count, last id, modCount and ordinal index are re-derived from the tree plus every pending edit on each call, so
 * other ops in the same transaction (design-write update_value_list, an earlier upsert/delete) are always counted.
 */
function vlState(ctx: DesignPlanningContext): VlBatchState {
  const cached = VL_STATES.get(ctx);
  if (cached) {
    resyncHeader(ctx, cached);
    return cached;
  }
  const hdr = cachedNode(ctx, 33, 1);
  const defs = cachedNode(ctx, 33, 5);
  const members = new Map<number, VlMember>();
  for (const [id, n] of defs?.numbered() ?? []) {
    const nameRaw = n.kv.get(16);
    members.set(id, {
      id,
      name: n.name ?? (nameRaw ? decodeText(nameRaw) : ''),
      kind: kindOfNode(n.kv.get(2), n.kv.has(3) || n.children.has(3)),
      modCount: serialOr(n.kv.get(252), 1),
    });
  }
  const k4 = hdr?.kv.get(4);
  const state: VlBatchState = {
    members,
    lastId: Math.max(serialOr(hdr?.kv.get(0), 0), 0, ...members.keys()),
    count: k4?.length === 4 ? Buffer.from(k4).readUInt32BE(0) : members.size,
    modCount: serialOr(hdr?.kv.get(252), 1),
    ordinals: (hdr?.child(3)?.kvLong ?? [])
      .map((e) => ({ key: Buffer.from(e.key), id: decodeIdData(e.data) ?? -1 }))
      .sort((a, b) => Buffer.compare(a.key, b.key)),
  };
  VL_STATES.set(ctx, state);
  resyncHeader(ctx, state);
  return state;
}

function resyncHeader(ctx: DesignPlanningContext, st: VlBatchState): void {
  const h = catalogHeader(ctx, [33, 1], [P33, P1], st.count);
  st.count = h.count;
  st.modCount = h.modCount;
  st.ordinals = h.ordinals;
  const k0 = plannedKv(ctx, [P33, P1], 0);
  if (k0) st.lastId = Math.max(st.lastId, serialOr(k0, 0));
}

function nameKey(name: string): Buffer | undefined {
  const cw = weightsOrUndefined(name);
  return cw ? Buffer.concat([cw, Buffer.of(0, 0, 0)]) : undefined;
}

function kindKey(kind: VlKind, name: string): Buffer | undefined {
  const cw = weightsOrUndefined(name);
  return cw ? Buffer.concat([Buffer.of(0, KIND_BYTES[kind]), cw, Buffer.of(0, 0)]) : undefined;
}

function headerEdits(ctx: DesignPlanningContext, st: VlBatchState, withLastId: boolean): void {
  if (withLastId) ctx.edits.push({ op: 'put', path: [P33, P1], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(st.lastId) });
  ctx.edits.push(
    { op: 'put', path: [P33, P1], key: { kind: 'kv', key: 4 }, data: u32be(st.count) },
    { op: 'put', path: [P33, P1], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(st.modCount) },
    { op: 'put', path: [P33, P1], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

function refId(id: number): Buffer {
  return encodeRef(encPathInt(id));
}

function refOcc(id: number): Buffer {
  return encodeRef(encodeToSeg(id));
}

function encodeCustom(ctx: DesignPlanningContext, values: unknown): { encoded: Buffer; values: string[] } {
  if (!Array.isArray(values) || values.length === 0) ctx.fail('validation-error', 'invalid-value-list-values', 'values must be a non-empty array of strings');
  for (const v of values) {
    if (typeof v !== 'string' || v.includes('\r') || v.includes('\n')) {
      ctx.fail('validation-error', 'invalid-value-list-values', 'each value list entry must be a single-line string without CR/LF');
    }
  }
  const list = values as string[];
  return { encoded: encodeTextOrFail(ctx, list.join('\r'), 'value list values'), values: [...list] };
}

function encodeFieldK2(ctx: DesignPlanningContext, spec: Extract<ValueListKindSpec, { kind: 'field' }>): { k2: Buffer; summary: Record<string, unknown> } {
  if (spec.showOnlySecond) {
    ctx.fail('unsupported', 'value-list-show-second-encoding-undecoded', '"show values only from second field" is not decoded by the native reader, so it cannot be written faithfully');
  }
  if (spec.sortBy !== undefined && spec.sortBy !== 'first') {
    if (spec.sortBy === 'second') {
      ctx.fail('unsupported', 'value-list-sort-encoding-undecoded', 'sorting by the second field is not decoded by the native reader, so it cannot be written faithfully');
    }
    ctx.fail('validation-error', 'invalid-value-list-sort', 'sortBy must be "first" or "second"');
  }
  const occId = ctx.resolveId(spec.primaryOccurrenceId, 'primaryOccurrenceId');
  const occ = ctx.occurrences.get(occId);
  if (!occ) ctx.fail('validation-error', 'unknown-occurrence', `table occurrence ${occId} does not exist`);
  const table = ctx.tables.get(occ.tableId);
  const fieldId = ctx.resolveId(spec.primaryFieldId, 'primaryFieldId');
  const field = table?.fields.get(fieldId);
  if (!field) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist in table occurrence "${occ.name}"`);
  if (field.type === 'container' || field.kind === 'summary') {
    ctx.fail('validation-error', 'invalid-value-list-field', `field "${field.name}" (${field.kind}/${field.type}) cannot supply value list values`);
  }
  let secondFieldId: number | undefined;
  if (spec.secondaryFieldId !== undefined) {
    const secondOcc = spec.secondaryOccurrenceId !== undefined ? ctx.resolveId(spec.secondaryOccurrenceId, 'secondaryOccurrenceId') : occId;
    if (secondOcc !== occId) {
      ctx.fail('validation-error', 'invalid-value-list-second-field', 'the second field must come from the same table occurrence as the first');
    }
    secondFieldId = ctx.resolveId(spec.secondaryFieldId, 'secondaryFieldId');
    const f2 = table!.fields.get(secondFieldId);
    if (!f2) ctx.fail('validation-error', 'unknown-field', `second field ${secondFieldId} does not exist in table occurrence "${occ.name}"`);
    if (f2.type === 'container' || f2.kind === 'summary') {
      ctx.fail('validation-error', 'invalid-value-list-field', `field "${f2.name}" (${f2.kind}/${f2.type}) cannot supply value list values`);
    }
  } else if (spec.secondaryOccurrenceId !== undefined) {
    ctx.fail('validation-error', 'invalid-value-list-second-field', 'secondaryOccurrenceId needs secondaryFieldId');
  }
  let relatedFrom: number | undefined;
  if (spec.relatedOnlyFromOccurrenceId !== undefined) {
    if (spec.includeAllValues === true) {
      ctx.fail('validation-error', 'conflicting-value-list-scope', 'includeAllValues and relatedOnlyFromOccurrenceId are mutually exclusive');
    }
    relatedFrom = ctx.resolveId(spec.relatedOnlyFromOccurrenceId, 'relatedOnlyFromOccurrenceId');
    if (!ctx.occurrences.has(relatedFrom)) ctx.fail('validation-error', 'unknown-occurrence', `table occurrence ${relatedFrom} does not exist`);
  }
  const k2 = Buffer.concat([
    Buffer.of(0x01, 0x00, 0x06),
    refOcc(occId),
    refId(fieldId),
    SEP,
    secondFieldId !== undefined ? refOcc(occId) : ZERO_REF,
    secondFieldId !== undefined ? refId(secondFieldId) : ZERO_REF,
    SEP,
    relatedFrom !== undefined ? refOcc(relatedFrom) : ZERO_REF,
    ZERO_REF,
    ZERO_REF,
    TRAILER,
  ]);
  return {
    k2,
    summary: {
      occurrenceId: occId,
      fieldId,
      ...(secondFieldId !== undefined ? { secondFieldId } : {}),
      ...(relatedFrom !== undefined ? { relatedFromId: relatedFrom } : {}),
    },
  };
}

function encodeExternalK2(ctx: DesignPlanningContext, spec: Extract<ValueListKindSpec, { kind: 'external' }>): { k2: Buffer; summary: Record<string, unknown> } {
  const dsId = ctx.resolveId(spec.dataSourceId, 'dataSourceId');
  const ds = (ctx.snapshot.designSchema().dataSources ?? []).find((d) => d.id === dsId);
  if (!ds) ctx.fail('validation-error', 'unknown-data-source', `external data source ${dsId} does not exist`);
  const remoteId = spec.externalValueListId;
  if (remoteId === undefined) {
    ctx.fail(
      'validation-error',
      'external-value-list-id-required',
      `the file stores the other file's value list id, not its name${spec.externalValueListName ? ` ("${spec.externalValueListName}")` : ''}; pass externalValueListId`,
    );
  }
  if (!Number.isInteger(remoteId) || remoteId < 1) ctx.fail('validation-error', 'invalid-external-value-list-id', 'externalValueListId must be a positive integer');
  const k2 = Buffer.concat([
    Buffer.of(0x02, 0x00, 0x06),
    ZERO_REF,
    ZERO_REF,
    SEP,
    ZERO_REF,
    ZERO_REF,
    SEP,
    ZERO_REF,
    refId(dsId),
    refId(remoteId),
    TRAILER,
  ]);
  return { k2, summary: { dataSourceId: dsId, valueListId: remoteId, ...(spec.externalValueListName ? { externalValueListName: spec.externalValueListName } : {}) } };
}

function handleUpsertValueList(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpsertValueListOperation;
  const st = vlState(ctx);
  const isUpdate = op.valueListId !== undefined;
  let member: VlMember | undefined;
  let id: number;
  if (isUpdate) {
    id = ctx.resolveId(op.valueListId!, 'valueListId');
    member = st.members.get(id);
    if (!member) ctx.fail('validation-error', 'unknown-value-list', `value list ${id} does not exist`);
  } else {
    if (op.name === undefined) ctx.fail('validation-error', 'invalid-value-list-name', 'name is required when creating a value list');
    if (op.kind === undefined) ctx.fail('validation-error', 'invalid-value-list-kind', 'kind is required when creating a value list');
    id = st.lastId + 1;
  }
  if (op.kind !== undefined && op.kind !== 'custom' && op.kind !== 'field' && op.kind !== 'external') {
    ctx.fail('validation-error', 'invalid-value-list-kind', 'kind must be custom, field or external');
  }
  if (isUpdate && op.name === undefined && op.kind === undefined) {
    ctx.fail('validation-error', 'empty-value-list-update', 'upsert_value_list on an existing list needs name or kind');
  }

  const oldName = member?.name;
  const name = op.name !== undefined ? validateName(ctx, op.name, 'value-list') : oldName!;
  for (const m of st.members.values()) {
    if (m.id !== id && m.name.toLowerCase() === name.toLowerCase()) ctx.fail('conflict', 'duplicate-value-list-name', `value list "${name}" already exists`);
  }

  // Encode the definition before touching any state.
  let content: { kind: VlKind; k2?: Buffer; custom?: Buffer; summary: Record<string, unknown> } | undefined;
  if (op.kind === 'custom') {
    const c = encodeCustom(ctx, (op as { values?: unknown }).values);
    content = { kind: 'custom', custom: c.encoded, summary: { values: c.values } };
  } else if (op.kind === 'field') {
    const f = encodeFieldK2(ctx, op as Extract<ValueListKindSpec, { kind: 'field' }>);
    content = { kind: 'field', k2: f.k2, summary: { field: f.summary } };
  } else if (op.kind === 'external') {
    const e = encodeExternalK2(ctx, op as Extract<ValueListKindSpec, { kind: 'external' }>);
    content = { kind: 'external', k2: e.k2, summary: { external: e.summary } };
  }

  const VL = encPathInt(id);
  const S = encodeSerialKey(id);
  const path = [P33, P5, VL];
  const node = cachedNode(ctx, 33, 5)?.child(id);
  const kind: VlKind = content?.kind ?? member!.kind;

  if (!isUpdate) {
    ctx.registerHandle(op.handle, id);
    st.lastId = id;
    st.count += 1;
    st.modCount += 1;
    const ordKey = u32be(st.count);
    st.ordinals.push({ key: ordKey, id });
    member = { id, name, kind, modCount: 1 };
    st.members.set(id, member);
    headerEdits(ctx, st, true);
    ctx.edits.push(
      { op: 'put', path: [P33, P1, P1], key: { kind: 'kvlong', key: nameKey(name)! }, data: S },
      { op: 'put', path: [P33, P1, Buffer.of(3)], key: { kind: 'kvlong', key: ordKey }, data: S },
      { op: 'put', path: [P33, P1, Buffer.of(6)], key: { kind: 'kvlong', key: kindKey(kind, name)! }, data: S },
      { op: 'put', path: [P33, P1, Buffer.of(7)], key: { kind: 'data', matchData: encPathInt(id) }, data: encPathInt(id) },
      { op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) },
      { op: 'put', path, key: { kind: 'kv', key: 216 }, data: randomUuid16() },
      { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
      { op: 'put', path, key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
      { op: 'put', path, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
      { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
    );
  } else {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    const m = member!;
    const renamed = name !== m.name;
    const kindChanged = kind !== m.kind;
    if (renamed) {
      deleteNameIndexEntries(ctx, [P33, P1, P1], cachedNode(ctx, 33, 1)?.child(1), S, nameKey(m.name));
      ctx.edits.push(
        { op: 'put', path: [P33, P1, P1], key: { kind: 'kvlong', key: nameKey(name)! }, data: S },
        { op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) },
      );
    }
    if (renamed || kindChanged) {
      deleteNameIndexEntries(ctx, [P33, P1, Buffer.of(6)], cachedNode(ctx, 33, 1)?.child(6), S, kindKey(m.kind, m.name));
      ctx.edits.push({ op: 'put', path: [P33, P1, Buffer.of(6)], key: { kind: 'kvlong', key: kindKey(kind, name)! }, data: S });
    }
    m.modCount += 1;
    st.modCount += 1;
    headerEdits(ctx, st, false);
    ctx.edits.push(
      { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(m.modCount) },
      { op: 'put', path, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
      { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
    );
    m.name = name;
    m.kind = kind;
  }

  if (content) {
    if (content.kind === 'custom') {
      // Values replace any field/external definition (k2) and stale inline/long storage of key 3.
      const k2Planned = plannedKv(ctx, path, 2);
      if (k2Planned || (k2Planned === undefined && node?.kv.has(2))) ctx.edits.push({ op: 'delete', path, key: { kind: 'kv', key: 2 } });
      emitTextOrLong(ctx, path, node, 3, content.custom);
    } else {
      emitTextOrLong(ctx, path, node, 3, undefined);
      ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 2 }, data: content.k2! });
    }
  }

  ctx.results.push({
    op: 'upsert_value_list',
    ...(op.handle ? { handle: op.handle } : {}),
    id,
    valueListId: id,
    name,
    kind,
    created: !isUpdate,
    ...(oldName !== undefined && oldName !== name ? { previousName: oldName } : {}),
    ...(content?.summary ?? {}),
  } as unknown as DesignOperationResult);
}

function handleDeleteValueList(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteValueListOperation;
  const st = vlState(ctx);
  const id = ctx.resolveId(op.valueListId, 'valueListId');
  const m = st.members.get(id);
  if (!m) ctx.fail('validation-error', 'unknown-value-list', `value list ${id} does not exist`);
  const S = encodeSerialKey(id);
  const hdr = cachedNode(ctx, 33, 1);
  deleteNameIndexEntries(ctx, [P33, P1, P1], hdr?.child(1), S, nameKey(m.name));
  deleteNameIndexEntries(ctx, [P33, P1, Buffer.of(6)], hdr?.child(6), S, kindKey(m.kind, m.name));
  removeOrdinal(ctx, [P33, P1, Buffer.of(3)], st.ordinals, id, encodeSerialKey);
  const p7 = [P33, P1, Buffer.of(7)];
  const idHex = encPathInt(id).toString('hex');
  if (plannedDataSet(ctx, p7, hdr?.child(7)?.data ?? []).has(idHex)) {
    ctx.edits.push({ op: 'delete', path: p7, key: { kind: 'data', matchData: encPathInt(id) } });
  }
  ctx.edits.push({ op: 'delete', path: [P33, P5, encPathInt(id)], key: { kind: 'subtree' } });
  st.members.delete(id);
  st.count = Math.max(0, st.count - 1);
  st.modCount += 1;
  headerEdits(ctx, st, false);
  ctx.results.push({ op: 'delete_value_list', id, valueListId: id, name: m.name } as DesignOperationResult);
}

registerDesignExtension('upsert_value_list', handleUpsertValueList);
registerDesignExtension('delete_value_list', handleDeleteValueList);
