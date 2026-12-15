// Lossless native layout protobuf blob 7 patcher (`upsert_layout_object`, `update_layout_object`, `delete_layout_object`).
//
// Supports both inline segment 7 (`[4, 5, L]` segment 7, <= 3800B) and FileMaker's multi-segment
// blob 7 (`[4, 5, L, 7]` kv[0] length + 1000-byte parts 1..N) while preserving all untouched protobuf
// wire bytes, parts, theme/style references, portals, groups, and tab order.

import type { Node } from '../../vendor/fmp12-reader/src/index.ts';
import { pbParse, Pb } from '../../vendor/fmp12-reader/src/proto.ts';
import { catalogCollationWeights, encodeToSeg, type CatalogEdit } from './catalog-chunks.ts';
import { CalcCompileError, compileCalcFormula, type CalcCompileContext } from './design-calc.ts';
import {
  randomUuid16,
  readNode,
  registerDesignExtension,
  u32be,
  type DesignExtensionOperation,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import { decodeSerialKey, encodeSerialKey, encodeText } from './encode.ts';
import { encPathInt } from './split.ts';

/** Real FileMaker encodes Perform Script button parameter slot 128 as 2-byte [0x00, 0x00]. */
const BUTTON_PARAM_SLOT_128 = Buffer.from([0x00, 0x00]);
const BLOB7_CHUNK_SIZE = 1000;
const CONTAINER_OBJECT_TYPES = new Set([8, 9, 11, 12, 14, 15, 16, 17, 18]);

interface RawPbField {
  readonly field: number;
  readonly wire: number;
  readonly start: number;
  readonly end: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly varint?: number;
  readonly raw: Buffer;
}

function readVarintAt(buf: Uint8Array, pos: number): [number, number] {
  let val = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    val += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [val, pos];
    shift += 7;
    if (shift > 56) throw new Error('protobuf varint overflow');
  }
  throw new Error('truncated protobuf varint');
}

function slicePbFields(buf: Buffer): RawPbField[] {
  const out: RawPbField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const [tag, p1] = readVarintAt(buf, pos);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      const [v, p2] = readVarintAt(buf, p1);
      out.push({ field, wire, start, end: p2, valueStart: p1, valueEnd: p2, varint: v, raw: buf.subarray(start, p2) });
      pos = p2;
    } else if (wire === 1) {
      if (p1 + 8 > buf.length) throw new Error('truncated protobuf fixed64');
      out.push({ field, wire, start, end: p1 + 8, valueStart: p1, valueEnd: p1 + 8, raw: buf.subarray(start, p1 + 8) });
      pos = p1 + 8;
    } else if (wire === 2) {
      const [len, p2] = readVarintAt(buf, p1);
      if (p2 + len > buf.length) throw new Error('truncated protobuf bytes');
      out.push({ field, wire, start, end: p2 + len, valueStart: p2, valueEnd: p2 + len, raw: buf.subarray(start, p2 + len) });
      pos = p2 + len;
    } else if (wire === 5) {
      if (p1 + 4 > buf.length) throw new Error('truncated protobuf fixed32');
      out.push({ field, wire, start, end: p1 + 4, valueStart: p1, valueEnd: p1 + 4, raw: buf.subarray(start, p1 + 4) });
      pos = p1 + 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return out;
}

/** Losslessly replaces the first occurrence of `fieldNum` (or appends it if absent) in a protobuf message. */
function replacePbField(msg: Buffer, fieldNum: number, replacementRecord: Buffer): Buffer {
  const fields = slicePbFields(msg);
  let replaced = false;
  const parts: Buffer[] = [];
  for (const f of fields) {
    if (!replaced && f.field === fieldNum) {
      parts.push(replacementRecord);
      replaced = true;
    } else {
      parts.push(f.raw);
    }
  }
  if (!replaced) parts.push(replacementRecord);
  return Buffer.concat(parts);
}

interface LayoutBlobState {
  blob: Buffer;
  mode: 'inline' | 'chunked';
  parts: Map<number, { kind: 'kv' | 'segment'; data: Buffer }>;
  modCount: number;
  maxObjId: number;
  /** Tracks each object's latest planned name within the current transaction (undefined = unnamed). */
  objectNames: Map<number, string | undefined>;
}

function getCurrentObjectName(state: LayoutBlobState, layNode: Node, objectId: number): string | undefined {
  if (state.objectNames.has(objectId)) return state.objectNames.get(objectId);
  return layNode.child(5)?.child(objectId)?.text(16);
}

const LAYOUT_BLOB_STATES = new WeakMap<DesignPlanningContext, Map<number, LayoutBlobState>>();

function getLayoutBlobState(ctx: DesignPlanningContext, layoutId: number, layNode: Node): LayoutBlobState {
  let byLayout = LAYOUT_BLOB_STATES.get(ctx);
  if (!byLayout) {
    byLayout = new Map();
    LAYOUT_BLOB_STATES.set(ctx, byLayout);
  }
  const cached = byLayout.get(layoutId);
  if (cached) return cached;

  let mode: 'inline' | 'chunked';
  let blob: Buffer;
  const parts = new Map<number, { kind: 'kv' | 'segment'; data: Buffer }>();

  const inlineSeg7 = layNode.segments.get(7);
  const child7 = layNode.child(7);
  if (inlineSeg7) {
    mode = 'inline';
    blob = Buffer.from(inlineSeg7);
  } else if (child7) {
    mode = 'chunked';
    const assembled: Buffer[] = [];
    for (let idx = 1; ; idx++) {
      const seg = child7.segments.get(idx);
      const kv = seg ? undefined : child7.kv.get(idx);
      const chunk = seg ?? kv;
      if (!chunk) break;
      const buf = Buffer.from(chunk);
      parts.set(idx, { kind: seg ? 'segment' : 'kv', data: buf });
      assembled.push(buf);
    }
    if (assembled.length === 0) {
      ctx.fail('unsupported', 'unsupported-layout-blob-envelope', `layout ${layoutId} blob 7 child node has no numbered parts`);
    }
    blob = Buffer.concat(assembled);
    const k0 = child7.kv.get(0);
    if (k0 && k0.length === 4 && Buffer.from(k0).readUInt32BE(0) !== blob.length) {
      ctx.fail('unsupported', 'invalid-layout-blob7', `layout ${layoutId} chunked blob 7 length mismatch (${blob.length} vs ${Buffer.from(k0).readUInt32BE(0)})`);
    }
  } else {
    ctx.fail('unsupported', 'unsupported-layout-blob-envelope', `layout ${layoutId} does not store blob 7 as an inline or chunked segment`);
  }

  const parsedBlob = pbParse(blob);
  if (!parsedBlob) {
    ctx.fail('unsupported', 'invalid-layout-blob7', `layout ${layoutId} blob 7 failed protobuf parse`);
  }

  let maxObjId = 0;
  const objTreeK0 = layNode.child(5)?.kv.get(0);
  if (objTreeK0) maxObjId = Math.max(maxObjId, decodeSerialKey(objTreeK0));
  for (const f of parsedBlob) {
    if (f.n === 2 && f.wire === 2) {
      const idVal = Pb.parse(f.value as Uint8Array)?.num(2);
      if (idVal !== undefined) maxObjId = Math.max(maxObjId, idVal);
    }
  }
  const modCount = layNode.kv.get(252) ? decodeSerialKey(layNode.kv.get(252)!) : 1;

  const state: LayoutBlobState = { blob, mode, parts, modCount, maxObjId, objectNames: new Map() };
  byLayout.set(layoutId, state);
  return state;
}

function emitLayoutBlobEdits(
  ctx: DesignPlanningContext,
  L: Buffer,
  state: LayoutBlobState,
  newBlob: Buffer,
  blobChanged: boolean,
): void {
  if (blobChanged) {
    if (!pbParse(newBlob)) {
      ctx.fail('validation-error', 'layout-blob7-corrupt', 'patched layout blob 7 failed protobuf verification');
    }
    if (state.mode === 'inline') {
      if (newBlob.length > 3800) {
        ctx.fail('unsupported', 'layout-blob7-too-large', `patched layout blob 7 (${newBlob.length} bytes) exceeds inline segment limit (3800 bytes)`);
      }
      ctx.edits.push({ op: 'put', path: [Buffer.of(4), Buffer.of(5), L], key: { kind: 'segment', index: 7 }, data: newBlob });
    } else {
      const newCount = Math.ceil(newBlob.length / BLOB7_CHUNK_SIZE);
      if (newCount === 0 || newCount > 255) {
        ctx.fail('unsupported', 'layout-blob7-too-large', `chunked layout blob 7 part count (${newCount}) out of supported 1..255 range`);
      }
      const blob7Path = [Buffer.of(4), Buffer.of(5), L, Buffer.of(7)];
      for (let idx = 1; idx <= newCount; idx++) {
        const slice = Buffer.from(newBlob.subarray((idx - 1) * BLOB7_CHUNK_SIZE, idx * BLOB7_CHUNK_SIZE));
        const newKind: 'kv' | 'segment' = slice.length <= 255 ? 'kv' : 'segment';
        const prev = state.parts.get(idx);
        if (prev && prev.kind === newKind && prev.data.equals(slice)) continue;
        if (prev && prev.kind !== newKind) {
          ctx.edits.push({
            op: 'delete',
            path: blob7Path,
            key: prev.kind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx },
          });
        }
        ctx.edits.push({
          op: 'put',
          path: blob7Path,
          key: newKind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx },
          data: slice,
        });
        state.parts.set(idx, { kind: newKind, data: slice });
      }
      for (const idx of [...state.parts.keys()].sort((a, b) => a - b)) {
        if (idx > newCount) {
          const prev = state.parts.get(idx)!;
          ctx.edits.push({
            op: 'delete',
            path: blob7Path,
            key: prev.kind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx },
          });
          state.parts.delete(idx);
        }
      }
      if (newBlob.length !== state.blob.length) {
        ctx.edits.push({ op: 'put', path: blob7Path, key: { kind: 'kv', key: 0 }, data: u32be(newBlob.length) });
      }
    }
    state.blob = newBlob;
  }

  state.modCount += 1;
  ctx.edits.push(
    { op: 'put', path: [Buffer.of(4), Buffer.of(5), L], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(state.modCount) },
    { op: 'put', path: [Buffer.of(4), Buffer.of(5), L], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
    { op: 'put', path: [Buffer.of(4), Buffer.of(5), L], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

function buildLayoutCalcContext(ctx: DesignPlanningContext, occurrenceId: number | undefined): CalcCompileContext {
  if (occurrenceId === undefined) return {};
  const occ = ctx.occurrences.get(occurrenceId);
  if (!occ) return {};
  const table = ctx.tables.get(occ.tableId);
  if (!table) return {};
  const localFields = new Map<string, { id: number; name: string }>();
  for (const f of table.fields.values()) {
    localFields.set(f.name.toLowerCase(), { id: f.id, name: f.name });
  }
  return {
    contextOccurrenceId: occ.id,
    contextOccurrenceName: occ.name,
    localFields,
  };
}

function validateBounds(bounds: unknown, ctx: DesignPlanningContext): { top: number; left: number; bottom: number; right: number } {
  const b = bounds as { top?: unknown; left?: unknown; bottom?: unknown; right?: unknown } | undefined;
  if (
    !b ||
    typeof b !== 'object' ||
    ![b.top, b.left, b.bottom, b.right].every((v) => typeof v === 'number' && Number.isFinite(v)) ||
    (b.right as number) <= (b.left as number) ||
    (b.bottom as number) <= (b.top as number)
  ) {
    ctx.fail('validation-error', 'invalid-bounds', 'bounds must have finite top < bottom and left < right');
  }
  return { top: b.top as number, left: b.left as number, bottom: b.bottom as number, right: b.right as number };
}

function encodeVarint(value: number): Buffer {
  let n = BigInt(value);
  if (n < 0n) n = (1n << 64n) + n;
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Buffer.from(out);
}

function pbVarint(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function pbDouble(field: number, value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(value, 0);
  return Buffer.concat([encodeVarint((field << 3) | 1), b]);
}

function pbBytes(field: number, value: Uint8Array): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(value.length), value]);
}

function encodeBounds(bounds: { top: number; left: number; bottom: number; right: number }): Buffer {
  return Buffer.concat([
    pbDouble(1, bounds.top),
    pbDouble(2, bounds.left),
    pbDouble(3, bounds.bottom),
    pbDouble(4, bounds.right),
  ]);
}

/**
 * Finds an existing field or button style protobuf message (field 5) on the target layout so the new
 * object inherits the layout's own theme defaults instead of injecting a donor theme ID.
 */
function findDefaultStyleBytes(blob7: Buffer, wantType: number): Buffer {
  const top = pbParse(blob7);
  if (top) {
    for (const f of top) {
      if (f.n === 2 && f.wire === 2) {
        const obj = Pb.parse(f.value as Uint8Array);
        if (obj && obj.num(1) === wantType) {
          const st = obj.bytes(5);
          if (st && st.length > 0) return Buffer.from(st);
        }
      }
    }
    // Fallback: clone style prefix from any existing object's theme ref (field 5 -> sub 1)
    for (const f of top) {
      if (f.n === 2 && f.wire === 2) {
        const obj = Pb.parse(f.value as Uint8Array);
        const st = obj?.bytes(5);
        if (st && st.length > 0) {
          const stPb = Pb.parse(st);
          const themePart = stPb?.bytes(1);
          if (themePart) {
            return Buffer.concat([pbBytes(1, themePart), pbVarint(3, wantType === 10 ? 0x50 : 0x3d)]);
          }
        }
      }
    }
  }
  // Minimal default theme style fallback observed in PortalSec
  return Buffer.from(wantType === 10 ? '0a0f0a0d080110011a070a0508e50418001850' : '0a0f0a0d080110011a070a0508e5041800183d', 'hex');
}

export interface UpsertLayoutObjectOperation extends DesignExtensionOperation {
  readonly op: 'upsert_layout_object';
  readonly handle?: string;
  readonly layoutId: IdOrHandle;
  readonly kind: 'field' | 'button';
  readonly name?: string;
  readonly bounds: {
    readonly top: number;
    readonly left: number;
    readonly bottom: number;
    readonly right: number;
  };
  // For kind === 'field'
  readonly occurrenceId?: IdOrHandle;
  readonly fieldId?: IdOrHandle;
  // For kind === 'button'
  readonly label?: string;
  readonly scriptId?: IdOrHandle;
  readonly scriptParameterFormula?: string;
}

function handleUpsertLayoutObject(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as UpsertLayoutObjectOperation;
  const layoutId = ctx.resolveId(op.layoutId, 'layoutId');
  const layoutSummaries = ctx.snapshot.presentation().catalog().layouts;
  const layoutInfo = layoutSummaries.find((l) => l.id === layoutId);
  if (!layoutInfo) {
    ctx.fail('validation-error', 'unknown-layout', `layout ${layoutId} does not exist`);
  }
  if (op.kind !== 'field' && op.kind !== 'button') {
    ctx.fail('unsupported', 'unsupported-layout-object-kind', `layout object kind "${String(op.kind)}" is not supported (supported: field, button)`);
  }
  const bounds = validateBounds(op.bounds, ctx);

  const objName = op.name !== undefined ? op.name : '';
  if (objName.length > 0) {
    if (typeof objName !== 'string' || objName.trim() !== objName || objName.length > 64) {
      ctx.fail('validation-error', 'invalid-object-name', 'object name must be 1..64 trimmed characters');
    }
    try {
      encodeText(objName);
      catalogCollationWeights(objName);
    } catch (err) {
      ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : 'unsupported object name');
    }
  }

  const L = encPathInt(layoutId);
  const layNode = readNode(ctx.db, 4, 5, layoutId);
  if (!layNode) {
    ctx.fail('validation-error', 'layout-node-missing', `native layout node [4,5,${layoutId}] not found`);
  }

  const edits: CatalogEdit[] = ctx.edits;
  const state = getLayoutBlobState(ctx, layoutId, layNode);
  const blob7 = state.blob;

  const objId = ++state.maxObjId;
  ctx.registerHandle(op.handle, objId);

  const O = encPathInt(objId);
  const SO = encodeSerialKey(objId);
  const companionPath = [Buffer.of(4), Buffer.of(5), L, Buffer.of(5), O];
  const companionEdits: CatalogEdit[] = [];
  let newObjMsg: Buffer;

  if (op.kind === 'field') {
    if (op.fieldId === undefined) {
      ctx.fail('validation-error', 'missing-field-id', 'field layout object requires fieldId');
    }
    const occId = op.occurrenceId !== undefined ? ctx.resolveId(op.occurrenceId, 'occurrenceId') : layoutInfo.occurrenceId;
    if (occId === undefined) ctx.fail('validation-error', 'missing-occurrence-id', 'layout has no base occurrence; specify occurrenceId');
    const occ = ctx.occurrences.get(occId);
    if (!occ) ctx.fail('validation-error', 'unknown-occurrence', `occurrence ${occId} does not exist`);
    const table = ctx.tables.get(occ.tableId);
    const fieldId = ctx.resolveId(op.fieldId, 'fieldId');
    const field = table?.fields.get(fieldId);
    if (!field) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist on table "${table?.name ?? occ.tableId}"`);

    const styleBytes = findDefaultStyleBytes(blob7, 1);
    const fieldRefMsg = Buffer.concat([
      pbVarint(1, 0x104000 + occId),
      pbVarint(2, fieldId),
      pbVarint(3, 1), // repetition 1
    ]);
    const fieldObjMsg = Buffer.concat([
      pbVarint(1, 131296), // enter in browse + find (observed on existing PortalSec fields)
      pbBytes(2, fieldRefMsg),
      pbVarint(3, 1),
      pbVarint(4, 0),
      pbVarint(5, 0), // Edit Box
      pbVarint(7, 1),
      pbVarint(8, 1),
    ]);
    newObjMsg = Buffer.concat([
      pbVarint(1, 1), // type 1 = Field
      pbVarint(2, objId),
      pbVarint(3, 1879195648),
      pbBytes(4, encodeBounds(bounds)),
      pbBytes(5, styleBytes),
      pbBytes(8, fieldObjMsg),
    ]);

    companionEdits.push(
      { op: 'put', path: companionPath, key: { kind: 'kv', key: 13 }, data: Buffer.of(0x00, 0x00) },
      { op: 'put', path: companionPath, key: { kind: 'kv', key: 216 }, data: randomUuid16() },
      { op: 'put', path: companionPath, key: { kind: 'kv', key: 217 }, data: randomUuid16() },
    );
    if (objName.length > 0) {
      companionEdits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 16 }, data: encodeText(objName) });
    }
    // Add object id to layout field-reference index [4, 5, L, 1, D(occId), P(fieldId)] data => P(objId)
    companionEdits.push({
      op: 'put',
      path: [Buffer.of(4), Buffer.of(5), L, Buffer.of(1), encodeToSeg(occId), encPathInt(fieldId)],
      key: { kind: 'data', matchData: O },
      data: O,
    });
  } else {
    // kind === 'button' (Perform Script)
    if (op.scriptId === undefined) {
      ctx.fail('validation-error', 'missing-script-id', 'button layout object requires scriptId');
    }
    const scriptId = ctx.resolveId(op.scriptId, 'scriptId');
    // Confirm script exists either in current snapshot OR in an earlier upsert_script in this same batch
    const scriptExists =
      (ctx.snapshot.designSchema().scripts ?? []).some((s) => s.id === scriptId) ||
      ctx.results.some((r) => r.op === 'upsert_script' && r.scriptId === scriptId);
    if (!scriptExists) {
      ctx.fail('validation-error', 'unknown-script', `script ${scriptId} does not exist`);
    }

    const labelText = typeof op.label === 'string' && op.label.length > 0 ? op.label : objName || 'Run Script';
    let labelCompiled;
    let paramCompiled;
    const calcCtx = buildLayoutCalcContext(ctx, layoutInfo.occurrenceId);
    try {
      labelCompiled = compileCalcFormula(JSON.stringify(labelText), {});
      if (op.scriptParameterFormula !== undefined) {
        paramCompiled = compileCalcFormula(op.scriptParameterFormula, calcCtx);
      }
    } catch (err) {
      if (err instanceof CalcCompileError) {
        ctx.fail('unsupported', err.code, `button formula: ${err.message}`);
      }
      throw err;
    }

    const styleBytes = findDefaultStyleBytes(blob7, 10);
    // Action step f4 bytes (14 bytes): [sSer.length][serialKey(scriptId)][zeros...]
    const sSer = encodeSerialKey(scriptId);
    const paramBytes = Buffer.alloc(14);
    paramBytes[0] = sSer.length;
    sSer.copy(paramBytes, 1);

    const actionStepMsg = Buffer.concat([
      pbVarint(1, 1), // step id 1 = Perform Script
      pbVarint(2, 0),
      pbVarint(3, paramCompiled ? 16450 : 64),
      pbBytes(4, paramBytes),
    ]);
    const btnMsg = Buffer.concat([
      pbVarint(1, 0),
      pbVarint(2, 0),
      pbBytes(3, actionStepMsg),
      pbVarint(5, 8),
      pbVarint(6, 0),
    ]);
    newObjMsg = Buffer.concat([
      pbVarint(1, 10), // type 10 = Button
      pbVarint(2, objId),
      pbVarint(3, 805306368),
      pbBytes(4, encodeBounds(bounds)),
      pbBytes(5, styleBytes),
      pbBytes(16, btnMsg),
    ]);

    companionEdits.push(
      { op: 'put', path: [...companionPath, Buffer.of(2)], key: { kind: 'kv', key: 4 }, data: labelCompiled.k4 },
      { op: 'put', path: [...companionPath, Buffer.of(2)], key: { kind: 'kv', key: 5 }, data: labelCompiled.k5 },
      { op: 'put', path: [...companionPath, Buffer.of(2)], key: { kind: 'kv', key: 6 }, data: labelCompiled.k6 },
      { op: 'put', path: companionPath, key: { kind: 'kv', key: 13 }, data: Buffer.of(0x00, 0x00) },
      { op: 'put', path: companionPath, key: { kind: 'kv', key: 216 }, data: randomUuid16() },
      { op: 'put', path: companionPath, key: { kind: 'kv', key: 217 }, data: randomUuid16() },
    );
    if (objName.length > 0) {
      companionEdits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 16 }, data: encodeText(objName) });
    }
    if (paramCompiled) {
      companionEdits.push(
        { op: 'put', path: [...companionPath, Buffer.of(17), BUTTON_PARAM_SLOT_128, Buffer.of(5)], key: { kind: 'kv', key: 4 }, data: paramCompiled.k4 },
        { op: 'put', path: [...companionPath, Buffer.of(17), BUTTON_PARAM_SLOT_128, Buffer.of(5)], key: { kind: 'kv', key: 5 }, data: paramCompiled.k5 },
        { op: 'put', path: [...companionPath, Buffer.of(17), BUTTON_PARAM_SLOT_128, Buffer.of(5)], key: { kind: 'kv', key: 6 }, data: paramCompiled.k6 },
        { op: 'put', path: [...companionPath, Buffer.of(17)], key: { kind: 'kv', key: 129, wide: true }, data: Buffer.alloc(4) },
      );
    }
  }

  // Losslessly splice blob 7: insert the new field-1 z-order entry right after existing field-1 entries,
  // and append the new field-2 object message at the end (preserving EVERY existing byte verbatim!).
  // Find byte offset right after the leading field-1 varints in blob7.
  let zEnd = 0;
  while (zEnd < blob7.length && blob7[zEnd] === 0x08) {
    zEnd++;
    while (zEnd < blob7.length && (blob7[zEnd] & 0x80) !== 0) zEnd++;
    zEnd++;
  }
  const newBlob7 = Buffer.concat([
    blob7.subarray(0, zEnd),
    pbVarint(1, objId),
    blob7.subarray(zEnd),
    pbBytes(2, newObjMsg),
  ]);

  edits.push(
    { op: 'put', path: [Buffer.of(4), Buffer.of(5), L, Buffer.of(5)], key: { kind: 'kv', key: 0 }, data: SO },
    ...companionEdits,
  );
  if (objName.length > 0) {
    const cw = catalogCollationWeights(objName);
    edits.push({
      op: 'put',
      path: [Buffer.of(4), Buffer.of(5), L, Buffer.of(8)],
      key: { kind: 'kvlong', key: Buffer.concat([cw, Buffer.of(0, 0, 0)]) },
      data: SO,
    });
  }
  state.objectNames.set(objId, objName.length > 0 ? objName : undefined);
  emitLayoutBlobEdits(ctx, L, state, newBlob7, true);

  ctx.results.push({
    op: 'upsert_layout_object',
    ...(op.handle ? { handle: op.handle } : {}),
    id: objId,
    layoutId,
    objectId: objId,
    ...(objName ? { name: objName } : {}),
  });
}

export interface UpdateLayoutObjectOperation extends DesignExtensionOperation {
  readonly op: 'update_layout_object';
  readonly layoutId: IdOrHandle;
  readonly objectId: IdOrHandle;
  readonly name?: string;
  readonly bounds?: {
    readonly top: number;
    readonly left: number;
    readonly bottom: number;
    readonly right: number;
  };
  readonly label?: string;
  readonly scriptId?: IdOrHandle;
  readonly scriptParameterFormula?: string;
}

function handleUpdateLayoutObject(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as UpdateLayoutObjectOperation;
  const layoutId = ctx.resolveId(op.layoutId, 'layoutId');
  const objectId = ctx.resolveId(op.objectId, 'objectId');
  const layoutInfo = ctx.snapshot.presentation().catalog().layouts.find((l) => l.id === layoutId);
  if (!layoutInfo) {
    ctx.fail('validation-error', 'unknown-layout', `layout ${layoutId} does not exist`);
  }
  if (
    op.name === undefined &&
    op.bounds === undefined &&
    op.label === undefined &&
    op.scriptId === undefined &&
    op.scriptParameterFormula === undefined
  ) {
    ctx.fail('validation-error', 'empty-layout-object-update', 'update_layout_object requires at least one of name, bounds, label, scriptId, or scriptParameterFormula');
  }

  const L = encPathInt(layoutId);
  const layNode = readNode(ctx.db, 4, 5, layoutId);
  if (!layNode) {
    ctx.fail('validation-error', 'layout-node-missing', `native layout node [4,5,${layoutId}] not found`);
  }

  const state = getLayoutBlobState(ctx, layoutId, layNode);
  const topFields = slicePbFields(state.blob);
  const targetIdx = topFields.findIndex((f) => {
    if (f.field !== 2 || f.wire !== 2) return false;
    return Pb.parse(state.blob.subarray(f.valueStart, f.valueEnd))?.num(2) === objectId;
  });
  if (targetIdx < 0) {
    ctx.fail('validation-error', 'unknown-layout-object', `object ${objectId} does not exist on layout ${layoutId}`);
  }

  const targetRec = topFields[targetIdx];
  let objMsg = Buffer.from(state.blob.subarray(targetRec.valueStart, targetRec.valueEnd));
  const objPb = Pb.parse(objMsg);
  const objType = objPb?.num(1) ?? 0;
  let blobChanged = false;

  const O = encPathInt(objectId);
  const SO = encodeSerialKey(objectId);
  const companionPath = [Buffer.of(4), Buffer.of(5), L, Buffer.of(5), O];
  const companionNode = layNode.child(5)?.child(objectId);

  if (op.bounds !== undefined) {
    const bounds = validateBounds(op.bounds, ctx);
    objMsg = replacePbField(objMsg, 4, pbBytes(4, encodeBounds(bounds)));
    blobChanged = true;
  }

  if (op.scriptId !== undefined || op.scriptParameterFormula !== undefined) {
    const actionFieldNum = objType === 10 ? 16 : objType === 8 ? 12 : objType === 14 ? 17 : 0;
    if (!actionFieldNum) {
      ctx.fail('unsupported', 'unsupported-layout-object-action', `object ${objectId} (type ${objType}) is not a button`);
    }
    const actionRaw = objPb?.bytes(actionFieldNum);
    const actionPb = actionRaw ? Pb.parse(actionRaw) : undefined;
    const stepRaw = actionPb?.bytes(3);
    const stepPb = stepRaw ? Pb.parse(stepRaw) : undefined;
    if (!actionRaw || !stepRaw || stepPb?.num(1) !== 1) {
      ctx.fail('unsupported', 'unsupported-button-action', `object ${objectId} does not have a Perform Script button action`);
    }

    let newStepMsg = Buffer.from(stepRaw);
    let stepChanged = false;

    if (op.scriptId !== undefined) {
      if (companionNode?.child(17)?.kv.has(32)) {
        ctx.fail('unsupported', 'external-script-button-unsupported', `object ${objectId} targets an external-file script; updating scriptId is only supported for local scripts`);
      }
      const scriptId = ctx.resolveId(op.scriptId, 'scriptId');
      const scriptExists =
        (ctx.snapshot.designSchema().scripts ?? []).some((s) => s.id === scriptId) ||
        ctx.results.some((r) => r.op === 'upsert_script' && r.scriptId === scriptId);
      if (!scriptExists) {
        ctx.fail('validation-error', 'unknown-script', `script ${scriptId} does not exist`);
      }
      const oldF4 = stepPb.bytes(4);
      const sSer = encodeSerialKey(scriptId);
      const paramBytes = Buffer.alloc(Math.max(14, oldF4?.length ?? 14));
      if (1 + sSer.length > paramBytes.length) {
        ctx.fail('unsupported', 'script-id-too-large', `scriptId ${scriptId} exceeds button action parameter buffer`);
      }
      paramBytes[0] = sSer.length;
      sSer.copy(paramBytes, 1);
      newStepMsg = replacePbField(newStepMsg, 4, pbBytes(4, paramBytes));
      stepChanged = true;
    }

    if (op.scriptParameterFormula !== undefined) {
      const calcCtx = buildLayoutCalcContext(ctx, layoutInfo.occurrenceId);
      let paramCompiled;
      try {
        paramCompiled = compileCalcFormula(op.scriptParameterFormula, calcCtx);
      } catch (err) {
        if (err instanceof CalcCompileError) {
          ctx.fail('unsupported', err.code, `button formula: ${err.message}`);
        }
        throw err;
      }
      ctx.edits.push(
        { op: 'put', path: [...companionPath, Buffer.of(17), BUTTON_PARAM_SLOT_128, Buffer.of(5)], key: { kind: 'kv', key: 4 }, data: paramCompiled.k4 },
        { op: 'put', path: [...companionPath, Buffer.of(17), BUTTON_PARAM_SLOT_128, Buffer.of(5)], key: { kind: 'kv', key: 5 }, data: paramCompiled.k5 },
        { op: 'put', path: [...companionPath, Buffer.of(17), BUTTON_PARAM_SLOT_128, Buffer.of(5)], key: { kind: 'kv', key: 6 }, data: paramCompiled.k6 },
      );
      if (!companionNode?.child(17)?.kv.has(129)) {
        ctx.edits.push({ op: 'put', path: [...companionPath, Buffer.of(17)], key: { kind: 'kv', key: 129, wide: true }, data: Buffer.alloc(4) });
      }
      const existingF3 = stepPb.num(3) ?? 64;
      if ((existingF3 & 0x4000) === 0) {
        newStepMsg = replacePbField(newStepMsg, 3, pbVarint(3, existingF3 | 0x4000));
        stepChanged = true;
      }
    }

    if (stepChanged) {
      const newActionMsg = replacePbField(Buffer.from(actionRaw), 3, pbBytes(3, newStepMsg));
      objMsg = replacePbField(objMsg, actionFieldNum, pbBytes(actionFieldNum, newActionMsg));
      blobChanged = true;
    }
  }

  if (op.label !== undefined) {
    if (typeof op.label !== 'string' || op.label.length === 0 || op.label.length > 200) {
      ctx.fail('validation-error', 'invalid-button-label', 'label must be a non-empty string (<= 200 chars)');
    }
    if (objType !== 2 && objType !== 8 && objType !== 10 && objType !== 14) {
      ctx.fail('unsupported', 'unsupported-label-object-type', `object ${objectId} (type ${objType}) does not support label updates`);
    }
    if (companionNode?.children.has(1)) {
      ctx.fail('unsupported', 'long-text-label-unsupported', `object ${objectId} stores long text under child 1, which is not supported by label updates`);
    }
    if (objType === 2 || companionNode?.kv.has(1)) {
      let encodedLabel: Buffer;
      try {
        encodedLabel = encodeText(op.label);
      } catch (err) {
        ctx.fail('unsupported', 'unsupported-label-characters', err instanceof Error ? err.message : 'unsupported label characters');
      }
      if (encodedLabel.length > 255) {
        ctx.fail('unsupported', 'label-too-large', 'encoded label exceeds 255 bytes');
      }
      ctx.edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 1 }, data: encodedLabel });
    } else {
      let labelCompiled;
      try {
        labelCompiled = compileCalcFormula(JSON.stringify(op.label), {});
      } catch (err) {
        if (err instanceof CalcCompileError) {
          ctx.fail('unsupported', err.code, `button label: ${err.message}`);
        }
        throw err;
      }
      ctx.edits.push(
        { op: 'put', path: [...companionPath, Buffer.of(2)], key: { kind: 'kv', key: 4 }, data: labelCompiled.k4 },
        { op: 'put', path: [...companionPath, Buffer.of(2)], key: { kind: 'kv', key: 5 }, data: labelCompiled.k5 },
        { op: 'put', path: [...companionPath, Buffer.of(2)], key: { kind: 'kv', key: 6 }, data: labelCompiled.k6 },
      );
    }
  }

  if (op.name !== undefined) {
    if (typeof op.name !== 'string' || op.name.trim() !== op.name || op.name.length > 64) {
      ctx.fail('validation-error', 'invalid-object-name', 'object name must be 0..64 trimmed characters');
    }
    const oldName = getCurrentObjectName(state, layNode, objectId);
    if (oldName && oldName !== op.name) {
      try {
        const oldCw = catalogCollationWeights(oldName);
        ctx.edits.push({
          op: 'delete',
          path: [Buffer.of(4), Buffer.of(5), L, Buffer.of(8)],
          key: { kind: 'kvlong', key: Buffer.concat([oldCw, Buffer.of(0, 0, 0)]) },
        });
      } catch {
        // Non-ASCII legacy object name cannot be encoded in ASCII collation weights; skip index cleanup.
      }
    }
    if (op.name.length === 0) {
      ctx.edits.push({ op: 'delete', path: companionPath, key: { kind: 'kv', key: 16 } });
      state.objectNames.set(objectId, undefined);
    } else {
      let encodedName: Buffer;
      let cw: Buffer;
      try {
        encodedName = encodeText(op.name);
        cw = catalogCollationWeights(op.name);
      } catch (err) {
        ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : 'unsupported object name');
      }
      ctx.edits.push(
        { op: 'put', path: companionPath, key: { kind: 'kv', key: 16 }, data: encodedName },
        {
          op: 'put',
          path: [Buffer.of(4), Buffer.of(5), L, Buffer.of(8)],
          key: { kind: 'kvlong', key: Buffer.concat([cw, Buffer.of(0, 0, 0)]) },
          data: SO,
        },
      );
      state.objectNames.set(objectId, op.name);
    }
  }

  let newBlob = state.blob;
  if (blobChanged) {
    const newParts = topFields.map((f, idx) => (idx === targetIdx ? pbBytes(2, objMsg) : f.raw));
    newBlob = Buffer.concat(newParts);
  }
  emitLayoutBlobEdits(ctx, L, state, newBlob, blobChanged);

  ctx.results.push({
    op: 'update_layout_object',
    id: objectId,
    layoutId,
    objectId,
    ...(op.name !== undefined ? { name: op.name } : {}),
  });
}

export interface DeleteLayoutObjectOperation extends DesignExtensionOperation {
  readonly op: 'delete_layout_object';
  readonly layoutId: IdOrHandle;
  readonly objectId: IdOrHandle;
}

function handleDeleteLayoutObject(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as DeleteLayoutObjectOperation;
  const layoutId = ctx.resolveId(op.layoutId, 'layoutId');
  const objectId = ctx.resolveId(op.objectId, 'objectId');
  const layoutInfo = ctx.snapshot.presentation().catalog().layouts.find((l) => l.id === layoutId);
  if (!layoutInfo) {
    ctx.fail('validation-error', 'unknown-layout', `layout ${layoutId} does not exist`);
  }

  const L = encPathInt(layoutId);
  const layNode = readNode(ctx.db, 4, 5, layoutId);
  if (!layNode) {
    ctx.fail('validation-error', 'layout-node-missing', `native layout node [4,5,${layoutId}] not found`);
  }

  const state = getLayoutBlobState(ctx, layoutId, layNode);
  const topFields = slicePbFields(state.blob);
  const hasTopZOrder = topFields.some((f) => f.field === 1 && f.wire === 0 && f.varint === objectId);
  const targetRec = topFields.find(
    (f) => f.field === 2 && f.wire === 2 && Pb.parse(state.blob.subarray(f.valueStart, f.valueEnd))?.num(2) === objectId,
  );
  if (!targetRec) {
    ctx.fail('validation-error', 'unknown-layout-object', `object ${objectId} does not exist on layout ${layoutId}`);
  }
  const objPb = Pb.parse(state.blob.subarray(targetRec.valueStart, targetRec.valueEnd));
  const objType = objPb?.num(1) ?? 0;
  if (CONTAINER_OBJECT_TYPES.has(objType)) {
    ctx.fail('unsupported', 'delete-container-object-unsupported', `cannot delete container layout object ${objectId} (type ${objType})`);
  }
  const hasAnyZOrder = topFields.some((f) => f.field === 1 && f.wire === 0);
  if (hasAnyZOrder && !hasTopZOrder) {
    ctx.fail('unsupported', 'delete-nested-object-unsupported', `object ${objectId} is nested inside a group/portal/panel and cannot be deleted directly`);
  }

  const kept: Buffer[] = [];
  for (const f of topFields) {
    if (f.field === 1 && f.wire === 0 && f.varint === objectId) continue;
    if (f === targetRec) continue;
    kept.push(f.raw);
  }
  const newBlob = Buffer.concat(kept);
  const O = encPathInt(objectId);

  // If this was a field object (type 1), remove its entry from the layout field-reference index [4, 5, L, 1, D(occId), P(fieldId)].
  if (objType === 1) {
    const fieldRef = objPb?.msg(8)?.msg(2);
    const rawOcc = fieldRef?.num(1);
    const fieldId = fieldRef?.num(2);
    if (rawOcc !== undefined && fieldId !== undefined) {
      const occId = rawOcc >= 0x104080 ? rawOcc - 0x104000 : rawOcc;
      ctx.edits.push({
        op: 'delete',
        path: [Buffer.of(4), Buffer.of(5), L, Buffer.of(1), encodeToSeg(occId), encPathInt(fieldId)],
        key: { kind: 'data', matchData: O },
      });
    }
  }

  // If the object had a registered name in [4, 5, L, 8], clean up its latest planned name index entry too.
  const oldName = getCurrentObjectName(state, layNode, objectId);
  if (oldName) {
    try {
      const oldCw = catalogCollationWeights(oldName);
      ctx.edits.push({
        op: 'delete',
        path: [Buffer.of(4), Buffer.of(5), L, Buffer.of(8)],
        key: { kind: 'kvlong', key: Buffer.concat([oldCw, Buffer.of(0, 0, 0)]) },
      });
    } catch {
      // Skip non-ASCII index cleanup
    }
  }
  state.objectNames.set(objectId, undefined);

  // Delete the entire companion subtree [4, 5, L, 5, O].
  ctx.edits.push({
    op: 'delete',
    path: [Buffer.of(4), Buffer.of(5), L, Buffer.of(5), O],
    key: { kind: 'subtree' },
  });

  emitLayoutBlobEdits(ctx, L, state, newBlob, true);

  ctx.results.push({
    op: 'delete_layout_object',
    id: objectId,
    layoutId,
    objectId,
  });
}

registerDesignExtension('upsert_layout_object', handleUpsertLayoutObject);
registerDesignExtension('update_layout_object', handleUpdateLayoutObject);
registerDesignExtension('delete_layout_object', handleDeleteLayoutObject);
