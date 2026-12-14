// Lossless native layout protobuf blob 7 patcher (`upsert_layout_object`) (WO-4 / R7 / C3).
//
// Appends field objects (type 1, local or related occurrence) and Perform Script button objects (type 10)
// to an existing layout's protobuf blob 7 (`[4, 5, L]` segment 7) while preserving all existing protobuf
// wire bytes, parts, theme/style references, portals, groups, and tab order.

import { pbParse, Pb } from '../../vendor/fmp12-reader/src/proto.ts';
import { catalogCollationWeights, encodeToSeg, type CatalogEdit } from './catalog-chunks.ts';
import { CalcCompileError, compileCalcFormula } from './design-calc.ts';
import {
  randomUuid16,
  readNode,
  registerDesignExtension,
  type DesignExtensionOperation,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import { decodeSerialKey, encodeSerialKey, encodeText } from './encode.ts';
import { encPathInt } from './split.ts';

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
  if (
    !op.bounds ||
    typeof op.bounds !== 'object' ||
    ![op.bounds.top, op.bounds.left, op.bounds.bottom, op.bounds.right].every((v) => typeof v === 'number' && Number.isFinite(v)) ||
    op.bounds.right <= op.bounds.left ||
    op.bounds.bottom <= op.bounds.top
  ) {
    ctx.fail('validation-error', 'invalid-bounds', 'bounds must have finite top < bottom and left < right');
  }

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

  // Check if an earlier op in this same C4 transaction already patched blob 7 or object allocator for this layout!
  const edits: CatalogEdit[] = ctx.edits;
  let blob7: Buffer | undefined;
  for (let i = edits.length - 1; i >= 0; i--) {
    const e = edits[i];
    if (e.op === 'put' && e.key.kind === 'segment' && e.key.index === 7 && e.path.length === 3 && e.path[0][0] === 4 && e.path[1][0] === 5 && e.path[2].equals(L)) {
      blob7 = Buffer.from(e.data!);
      break;
    }
  }
  if (!blob7) {
    const seg7 = layNode.segments.get(7);
    if (!seg7) {
      ctx.fail('unsupported', 'unsupported-layout-blob-envelope', `layout ${layoutId} does not store blob 7 as an inline segment 7`);
    }
    blob7 = Buffer.from(seg7);
  }

  const parsedBlob = pbParse(blob7);
  if (!parsedBlob) {
    ctx.fail('unsupported', 'invalid-layout-blob7', `layout ${layoutId} blob 7 failed protobuf parse`);
  }

  // Determine next object ID (accounting for any prior upsert_layout_object in this same batch!)
  let maxObjId = 0;
  const objTreeK0 = layNode.child(5)?.kv.get(0);
  if (objTreeK0) maxObjId = Math.max(maxObjId, decodeSerialKey(objTreeK0));
  for (const f of parsedBlob) {
    if (f.n === 2 && f.wire === 2) {
      const idVal = Pb.parse(f.value as Uint8Array)?.num(2);
      if (idVal !== undefined) maxObjId = Math.max(maxObjId, idVal);
    }
  }
  const objId = maxObjId + 1;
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
      pbBytes(4, encodeBounds(op.bounds)),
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
    try {
      labelCompiled = compileCalcFormula(JSON.stringify(labelText), {});
      if (op.scriptParameterFormula !== undefined) {
        paramCompiled = compileCalcFormula(op.scriptParameterFormula, {});
      }
    } catch (err) {
      if (err instanceof CalcCompileError) {
        ctx.fail('unsupported', err.code, `button formula: ${err.message}`);
      }
      throw err;
    }

    const styleBytes = findDefaultStyleBytes(blob7, 10);
    // Action step f4 bytes (14 bytes, observed in g1.fmp12): [len][serialKey(scriptId)][0x6f][zeros...]
    const sSer = encodeSerialKey(scriptId);
    const paramBytes = Buffer.alloc(14);
    paramBytes[0] = sSer.length;
    sSer.copy(paramBytes, 1);
    paramBytes[1 + sSer.length] = 0x6f;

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
      pbBytes(4, encodeBounds(op.bounds)),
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
      const slot128 = Buffer.of(0x80);
      companionEdits.push(
        { op: 'put', path: [...companionPath, Buffer.of(17), slot128, Buffer.of(5)], key: { kind: 'kv', key: 4 }, data: paramCompiled.k4 },
        { op: 'put', path: [...companionPath, Buffer.of(17), slot128, Buffer.of(5)], key: { kind: 'kv', key: 5 }, data: paramCompiled.k5 },
        { op: 'put', path: [...companionPath, Buffer.of(17), slot128, Buffer.of(5)], key: { kind: 'kv', key: 6 }, data: paramCompiled.k6 },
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

  if (newBlob7.length > 3800) {
    ctx.fail('unsupported', 'layout-blob7-too-large', `patched layout blob 7 (${newBlob7.length} bytes) exceeds inline segment limit (3800 bytes)`);
  }
  if (!pbParse(newBlob7)) {
    ctx.fail('validation-error', 'layout-blob7-corrupt', 'patched layout blob 7 failed protobuf verification');
  }

  const layModCount = layNode.kv.get(252) ? decodeSerialKey(layNode.kv.get(252)!) + 1 : 2;
  edits.push(
    { op: 'put', path: [Buffer.of(4), Buffer.of(5), L], key: { kind: 'segment', index: 7 }, data: newBlob7 },
    { op: 'put', path: [Buffer.of(4), Buffer.of(5), L, Buffer.of(5)], key: { kind: 'kv', key: 0 }, data: SO },
    ...companionEdits,
    { op: 'put', path: [Buffer.of(4), Buffer.of(5), L], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(layModCount) },
    { op: 'put', path: [Buffer.of(4), Buffer.of(5), L], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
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

  ctx.results.push({
    op: 'upsert_layout_object',
    ...(op.handle ? { handle: op.handle } : {}),
    id: objId,
    layoutId,
    objectId: objId,
    ...(objName ? { name: objName } : {}),
  });
}

registerDesignExtension('upsert_layout_object', handleUpsertLayoutObject);
