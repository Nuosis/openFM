// Native FileMaker script catalog & straight-line step writer (`upsert_script`) (WO-4 / R7 / C3).
//
// Supported straight-line script steps (empirically verified against FMUpgradeTool 26 / FMDeveloperTool 21.1.1):
//   - set_field          (step id 76, 0x4c): Set Field [ TO::Field ; formula ]
//   - commit_records     (step id 75, 0x4b): Commit Records/Requests [ With dialog: Off ]
//   - go_to_layout       (step id  6, 0x06): Go to Layout [ named layoutId ]
//   - show_custom_dialog (step id 87, 0x57): Show Custom Dialog [ titleFormula ; messageFormula ; buttonLabel ]
//   - exit_script        (step id 103, 0x67): Exit Script [ resultFormula? ]
// Any unsupported step type or unsupported formula inside a step is refused cleanly before mutation.

import { createHash } from 'node:crypto';
import { decodeText } from '../../vendor/fmp12-reader/src/scsu.ts';
import { catalogCollationWeights, encodeToRef, type CatalogEdit } from './catalog-chunks.ts';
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

export type SupportedScriptStepSpec =
  | {
      readonly type: 'set_field';
      readonly occurrenceId: IdOrHandle;
      readonly fieldId: IdOrHandle;
      readonly valueFormula: string;
    }
  | {
      readonly type: 'commit_records';
      readonly noDialog?: boolean;
    }
  | {
      readonly type: 'go_to_layout';
      readonly layoutId: IdOrHandle;
    }
  | {
      readonly type: 'show_custom_dialog';
      readonly titleFormula: string;
      readonly messageFormula: string;
      readonly buttonLabel?: string;
    }
  | {
      readonly type: 'exit_script';
      readonly resultFormula?: string;
    };

export interface UpsertScriptOperation extends DesignExtensionOperation {
  readonly op: 'upsert_script';
  readonly handle?: string;
  readonly scriptId?: IdOrHandle;
  readonly name: string;
  readonly steps: readonly SupportedScriptStepSpec[];
}

function encodeStepInstanceRef(instanceId: number): Buffer {
  const s = encodeSerialKey(instanceId);
  if (s.length !== 2) {
    throw new Error(`step instance id ${instanceId} out of 1-byte serial range (1..127)`);
  }
  return Buffer.concat([Buffer.of(0x02), s]);
}

function buildStepCalcContext(ctx: DesignPlanningContext, occurrenceId?: number): CalcCompileContext {
  if (occurrenceId === undefined) return {};
  const occ = ctx.occurrences.get(occurrenceId);
  if (!occ) return {};
  const table = ctx.tables.get(occ.tableId);
  if (!table) return {};
  const localFields = new Map<string, { id: number; name: string; kind: string; type: string }>();
  for (const f of table.fields.values()) {
    localFields.set(f.name.toLowerCase(), { id: f.id, name: f.name, kind: f.kind, type: f.type });
  }
  return { contextOccurrenceId: occ.id, contextOccurrenceName: occ.name, localFields };
}

interface ScriptCatalogMember {
  readonly id: number;
  readonly rawId: Buffer;
  name: string;
  readonly privateFlags: bigint;
}

interface ScriptBatchState {
  members: Map<number, ScriptCatalogMember>;
  nextId: number;
  count: number;
  modCount: number;
}

const scriptBatchStates = new WeakMap<DesignPlanningContext, ScriptBatchState>();

/**
 * Computes the 16-byte ScriptCatalog integrity digest stored at `[17, 1] k8`.
 * Matches FileMaker's `Draco::M_ScriptIndexList::RecalculateCRC`:
 * MD5 over every member of `[17, 5]` in raw B-tree key order (`encPathInt(id)`),
 * hashing `uint64_be(privateMemberFlags)` followed by `UTF-16BE(name)` per member.
 */
export function computeScriptCatalogHash(members: Iterable<ScriptCatalogMember>): Buffer {
  const ordered = [...members].sort((a, b) => Buffer.compare(a.rawId, b.rawId));
  const hash = createHash('md5');
  const flagBuf = Buffer.alloc(8);
  for (const m of ordered) {
    flagBuf.writeBigUInt64BE(m.privateFlags, 0);
    hash.update(flagBuf);
    const nameUtf16 = Buffer.alloc(m.name.length * 2);
    for (let i = 0; i < m.name.length; i++) {
      nameUtf16.writeUInt16BE(m.name.charCodeAt(i), i * 2);
    }
    hash.update(nameUtf16);
  }
  return hash.digest();
}

function getScriptBatchState(ctx: DesignPlanningContext): ScriptBatchState {
  let state = scriptBatchStates.get(ctx);
  if (state) return state;

  const hdr = readNode(ctx.db, 17, 1);
  const data = readNode(ctx.db, 17, 5);
  const members = new Map<number, ScriptCatalogMember>();
  if (data) {
    for (const [id, node] of data.children) {
      const nameRaw = node.kv.get(16);
      const name = nameRaw ? decodeText(nameRaw) : '';
      members.set(id, { id, rawId: encPathInt(id), name, privateFlags: 0n });
    }
  }
  const existingK8 = hdr?.kv.get(8);
  if (existingK8 && existingK8.length > 0) {
    const computed = computeScriptCatalogHash(members.values());
    if (!computed.equals(Buffer.from(existingK8))) {
      ctx.fail(
        'unsupported',
        'unsupported-script-catalog-integrity-flags',
        'existing script catalog contains unsupported private member flags in its integrity digest',
      );
    }
  }

  const maxId = Math.max(
    hdr?.kv.get(0) ? decodeSerialKey(hdr.kv.get(0)!) : 0,
    ...members.keys(),
  );
  const count = hdr?.kv.get(4)?.length === 4 ? Buffer.from(hdr.kv.get(4)!).readUInt32BE(0) : members.size;
  const modCount = hdr?.kv.get(252) ? decodeSerialKey(hdr.kv.get(252)!) : 1;

  state = { members, nextId: maxId + 1, count, modCount };
  scriptBatchStates.set(ctx, state);
  return state;
}

function handleUpsertScript(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as UpsertScriptOperation;
  if (typeof op.name !== 'string' || op.name.trim().length === 0 || op.name.length > 64 || op.name.trim() !== op.name) {
    ctx.fail('validation-error', 'invalid-script-name', 'script name must be 1..64 trimmed characters');
  }
  const scriptName = op.name;
  try {
    encodeText(scriptName);
    catalogCollationWeights(scriptName);
  } catch (err) {
    ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : 'unsupported script name');
  }
  if (!Array.isArray(op.steps) || op.steps.length === 0 || op.steps.length > 9) {
    ctx.fail('validation-error', 'invalid-script-steps', 'script must contain 1..9 supported steps');
  }

  const state = getScriptBatchState(ctx);
  const isUpdate = op.scriptId !== undefined;
  let scriptId: number;

  if (isUpdate) {
    scriptId = ctx.resolveId(op.scriptId!, 'scriptId');
    const existing = state.members.get(scriptId);
    if (!existing) ctx.fail('validation-error', 'unknown-script', `script ${scriptId} does not exist`);
    if (existing.name !== scriptName) {
      ctx.fail('unsupported', 'unsupported-script-rename', 'renaming an existing script is not supported in C3');
    }
    const existingStepTree = readNode(ctx.db, 17, 5, scriptId, 5);
    if (existingStepTree && existingStepTree.children.size > 0) {
      ctx.fail('unsupported', 'unsupported-script-step-replacement', 'replacing steps on an existing script with parameter subnodes is not supported in C3');
    }
  } else {
    for (const s of state.members.values()) {
      if (s.name.toLowerCase() === scriptName.toLowerCase()) {
        ctx.fail('conflict', 'duplicate-script-name', `script "${scriptName}" already exists`);
      }
    }
    scriptId = state.nextId++;
    state.count += 1;
    state.members.set(scriptId, { id: scriptId, rawId: encPathInt(scriptId), name: scriptName, privateFlags: 0n });
  }
  state.modCount += 1;
  const scriptCount = state.count;
  const modCount = state.modCount;
  const catalogHash = computeScriptCatalogHash(state.members.values());

  ctx.registerHandle(op.handle, scriptId);

  const S = encPathInt(scriptId);
  const SS = encodeSerialKey(scriptId);
  const edits: CatalogEdit[] = ctx.edits;
  const stepRecords: Buffer[] = [];
  const existingLayouts = ctx.snapshot.presentation().catalog().layouts;

  // Compile & validate EVERY step before emitting chunks
  const stepParamEdits: CatalogEdit[] = [];
  let scriptContextOccId: number | undefined;

  for (let idx = 0; idx < op.steps.length; idx++) {
    const step = op.steps[idx];
    if (!step || typeof step !== 'object' || typeof step.type !== 'string') {
      ctx.fail('validation-error', 'invalid-script-step', `step ${idx} must be an object with a type`);
    }
    const instId = idx + 1;
    const I = encPathInt(instId);
    const rec = Buffer.alloc(28);
    encodeStepInstanceRef(instId).copy(rec, 0);

    // Every step instance carries UUID + SourceUUID
    stepParamEdits.push(
      { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I], key: { kind: 'kv', key: 216 }, data: randomUuid16() },
      { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I], key: { kind: 'kv', key: 217 }, data: randomUuid16() },
    );

    if (step.type === 'set_field') {
      const occId = ctx.resolveId(step.occurrenceId, 'occurrenceId');
      scriptContextOccId = occId;
      const fieldId = ctx.resolveId(step.fieldId, 'fieldId');
      const occ = ctx.occurrences.get(occId);
      if (!occ) ctx.fail('validation-error', 'unknown-occurrence', `occurrence ${occId} does not exist`);
      const table = ctx.tables.get(occ.tableId);
      const field = table?.fields.get(fieldId);
      if (!field) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist on table "${table?.name ?? occ.tableId}"`);
      if (field.kind !== 'normal' || (field.type !== 'text' && field.type !== 'number')) {
        ctx.fail('unsupported', 'unsupported-script-target-field', `Set Field target "${field.name}" (${field.kind}/${field.type}) is not supported`);
      }

      let valCompiled;
      let repCompiled;
      try {
        valCompiled = compileCalcFormula(step.valueFormula, buildStepCalcContext(ctx, occId));
        repCompiled = compileCalcFormula('1', {});
      } catch (err) {
        if (err instanceof CalcCompileError) {
          ctx.fail('unsupported', err.code, `Set Field step ${idx}: ${err.message}`);
        }
        throw err;
      }

      // Observed Set Field (id 76 = 0x4c): bytes 6..10 = 04 <toRef>, byte 11 = 0c, bytes 12..14 = 02 <S(fieldId)>, byte 19 = 1, bytes 20..21 = 00 4c, bytes 24..27 = 00 00 40 01
      const toRef = encodeToRef(occId);
      const fSer = encodeSerialKey(fieldId);
      if (fSer.length > 3) ctx.fail('unsupported', 'unsupported-field-id-width', 'field id exceeds 2-byte serial form');
      rec[6] = 0x04;
      toRef.copy(rec, 7);
      rec[11] = 0x0c;
      rec[12] = fSer.length;
      fSer.copy(rec, 13);
      rec[19] = 0x01; // repetition 1
      rec.writeUInt16BE(76, 20);
      rec.writeUInt32BE(0x4001, 24);

      // Value formula at slot 0x0000 (wide segment 00 00) and repetition 1 at slot 0x000a (00 0a)
      // Note: observed in PortalSec g1.fmp12: 11.05.01.05.01.0000.05 and 11.05.01.05.01.000a.05
      const slot0 = Buffer.of(0x00, 0x00);
      const slot10 = Buffer.of(0x00, 0x0a);
      stepParamEdits.push(
        { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slot0, Buffer.of(5)], key: { kind: 'kv', key: 4 }, data: valCompiled.k4 },
        { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slot0, Buffer.of(5)], key: { kind: 'kv', key: 5 }, data: valCompiled.k5 },
        { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slot0, Buffer.of(5)], key: { kind: 'kv', key: 6 }, data: valCompiled.k6 },
        { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slot10, Buffer.of(5)], key: { kind: 'kv', key: 4 }, data: repCompiled.k4 },
        { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slot10, Buffer.of(5)], key: { kind: 'kv', key: 5 }, data: repCompiled.k5 },
        { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slot10, Buffer.of(5)], key: { kind: 'kv', key: 6 }, data: repCompiled.k6 },
      );
    } else if (step.type === 'commit_records') {
      // Observed Commit Records/Requests (id 75 = 0x4b): bytes 20..21 = 00 4b, bytes 24..27 = 00 00 00 80 (With dialog: Off)
      rec.writeUInt16BE(75, 20);
      rec.writeUInt32BE(step.noDialog === false ? 0 : 0x80, 24);
    } else if (step.type === 'go_to_layout') {
      const layoutId = ctx.resolveId(step.layoutId, 'layoutId');
      if (!existingLayouts.some((l) => l.id === layoutId)) {
        ctx.fail('validation-error', 'unknown-layout', `layout ${layoutId} does not exist`);
      }
      const lSer = encodeSerialKey(layoutId);
      rec[6] = lSer.length;
      lSer.copy(rec, 7);
      rec[7 + lSer.length] = 0x6f;
      rec.writeUInt16BE(6, 20);
      rec.writeUInt16BE(5, 22); // named layout destination
      rec.writeUInt32BE(8, 24);
      stepParamEdits.push({
        op: 'put',
        path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I],
        key: { kind: 'kv', key: 134, wide: true },
        data: Buffer.alloc(4),
      });
    } else if (step.type === 'show_custom_dialog') {
      const dlgOcc = (step as { occurrenceId?: IdOrHandle }).occurrenceId !== undefined
        ? ctx.resolveId((step as { occurrenceId?: IdOrHandle }).occurrenceId!, 'occurrenceId')
        : scriptContextOccId;
      const dlgCtx = buildStepCalcContext(ctx, dlgOcc);
      let titleC;
      let msgC;
      let btnC;
      try {
        titleC = compileCalcFormula(step.titleFormula, dlgCtx);
        msgC = compileCalcFormula(step.messageFormula, dlgCtx);
        btnC = compileCalcFormula(JSON.stringify(step.buttonLabel ?? 'OK'), {});
      } catch (err) {
        if (err instanceof CalcCompileError) {
          ctx.fail('unsupported', err.code, `Show Custom Dialog step ${idx}: ${err.message}`);
        }
        throw err;
      }
      // Step id 87 (0x57); slots 128 (title), 129 (message), 133 (button 1)
      rec.writeUInt16BE(87, 20);
      rec.writeUInt32BE(0, 24);
      for (const [slotNum, comp] of [
        [128, titleC],
        [129, msgC],
        [133, btnC],
      ] as const) {
        const slotSeg = Buffer.of(slotNum);
        stepParamEdits.push(
          { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slotSeg, Buffer.of(5)], key: { kind: 'kv', key: 4 }, data: comp.k4 },
          { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slotSeg, Buffer.of(5)], key: { kind: 'kv', key: 5 }, data: comp.k5 },
          { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slotSeg, Buffer.of(5)], key: { kind: 'kv', key: 6 }, data: comp.k6 },
        );
      }
    } else if (step.type === 'exit_script') {
      rec.writeUInt16BE(103, 20);
      if (step.resultFormula !== undefined) {
        const exitOcc = (step as { occurrenceId?: IdOrHandle }).occurrenceId !== undefined
          ? ctx.resolveId((step as { occurrenceId?: IdOrHandle }).occurrenceId!, 'occurrenceId')
          : scriptContextOccId;
        let resC;
        try {
          resC = compileCalcFormula(step.resultFormula, buildStepCalcContext(ctx, exitOcc));
        } catch (err) {
          if (err instanceof CalcCompileError) {
            ctx.fail('unsupported', err.code, `Exit Script step ${idx}: ${err.message}`);
          }
          throw err;
        }
        rec.writeUInt32BE(0x4000, 24);
        const slot0 = Buffer.of(0x00, 0x00);
        stepParamEdits.push(
          { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slot0, Buffer.of(5)], key: { kind: 'kv', key: 4 }, data: resC.k4 },
          { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slot0, Buffer.of(5)], key: { kind: 'kv', key: 5 }, data: resC.k5 },
          { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5), I, slot0, Buffer.of(5)], key: { kind: 'kv', key: 6 }, data: resC.k6 },
        );
      }
    } else {
      ctx.fail('unsupported', 'unsupported-script-step', `script step type "${String((step as { type?: unknown }).type)}" is not supported in C3`);
    }

    stepRecords.push(rec);
  }

  const allStepsBuf = Buffer.concat(stepRecords);
  if (allStepsBuf.length > 255) {
    // 16 steps * 28B = 448B -> kv max is 255B (9 steps fit in kv; >9 use segment)
    ctx.fail('unsupported', 'too-many-script-steps-inline', 'at most 9 steps (252 bytes) are supported inline in C3');
  }

  const cw = catalogCollationWeights(scriptName);

  // Script catalog header [17, 1] + name/ordinal/display-order indexes + integrity digest k8
  if (!isUpdate) {
    edits.push(
      { op: 'put', path: [Buffer.of(17), Buffer.of(1)], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(scriptId) },
      { op: 'put', path: [Buffer.of(17), Buffer.of(1)], key: { kind: 'kv', key: 4 }, data: u32be(scriptCount) },
      {
        op: 'put',
        path: [Buffer.of(17), Buffer.of(1), Buffer.of(1)],
        key: { kind: 'kvlong', key: Buffer.concat([cw, Buffer.of(0, 0, 0)]) },
        data: SS,
      },
      {
        op: 'put',
        path: [Buffer.of(17), Buffer.of(1), Buffer.of(3)],
        key: { kind: 'kvlong', key: u32be(scriptCount) },
        data: SS,
      },
      { op: 'put', path: [Buffer.of(17), Buffer.of(1), Buffer.of(7), S], key: { kind: 'kv', key: 16 }, data: encodeText(scriptName) },
    );
  }
  edits.push(
    { op: 'put', path: [Buffer.of(17), Buffer.of(1)], key: { kind: 'kv', key: 8 }, data: catalogHash },
    { op: 'put', path: [Buffer.of(17), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(modCount) },
    { op: 'put', path: [Buffer.of(17), Buffer.of(1)], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
    // Script definition [17, 5, S]
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S], key: { kind: 'kv', key: 4 }, data: allStepsBuf },
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S, Buffer.of(5)], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(op.steps.length) },
    ...stepParamEdits,
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S], key: { kind: 'kv', key: 16 }, data: encodeText(scriptName) },
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S], key: { kind: 'kv', key: 19 }, data: Buffer.alloc(4) },
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S], key: { kind: 'kv', key: 216 }, data: randomUuid16() },
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S], key: { kind: 'kv', key: 217 }, data: randomUuid16() },
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(2) },
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S], key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
    { op: 'put', path: [Buffer.of(17), Buffer.of(5), S], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );

  ctx.results.push({
    op: 'upsert_script',
    ...(op.handle ? { handle: op.handle } : {}),
    id: scriptId,
    scriptId,
    name: scriptName,
  });
}

registerDesignExtension('upsert_script', handleUpsertScript);
