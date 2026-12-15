// Native .fmp12 writers (Wave 2D) for file-level metadata catalogs:
//   upsert_custom_function / delete_custom_function           catalog 16
//   update_file_options                                        catalog 2, key 24
//   upsert_data_source / delete_data_source                    catalog 32
//   upsert_container_directory / delete_container_directory    catalog 38
//
// Inverts readCustomFunctions, readFileOptions, readDataSources and readContainerDirectories in
// vendor/fmp12-reader/src/schema.ts. Storage, matched against the Capps reference file (catalog 16), Flicks (32, 38),
// Charts / Charts-fmapp (38, 2.k24) and the fixtures/originals set (2.k24):
//
//   [C,1]          k0 last id (serial key), k4 count (u32), k252 modCount (serial), k31875 timestamp
//   [C,1,1]        kvlong <collation weights>000000 -> S(id)       name index (catalogs 16, 32; also 64, 65)
//   [C,1,3]        kvlong u32(ordinal) -> S(id)                       creation order, renumbered 1..n on delete
//   [C,1,7]        data <path int id>                                 one entry per item
//
//   [16,5,CF]      k16 name, k32 02 00 02, k33 parameters joined by ";", k36 01, k216 uuid, 31873..31875 stamps,
//                  child 35 the body: k5 tokens and k6 executable form (no k4: a custom function has no context).
//                  Parameters are local slots 0..n-1 of the body: k5 `0b n name 00 00`, k6 `18 u16(slot)`, exactly
//                  as Let variables, and a Let inside the body numbers its variables from n (Capps "Phone.Format").
//                  k32 and k36 were seen with one value only (a two-parameter function available to all accounts);
//                  their meaning is not decoded, so they are written as seen.
//   [2] k24        File Options: 6 header/flag bytes, then [n+1][n][id] (or 00) for the OnFirstWindowOpen script,
//                  the OnLastWindowClose script and the layout to open on, then trailing bytes kept as they are.
//   [32,5,DS]      k16 name, k130 XOR-0x5A paths: u32 count, then per path u8 type length, type, u16 path length,
//                  path ("file", "fmnet"; "odbc" sources carry extra keys and are not written here).
//   [38,1]         k0 = 04 u32(last id), k4 count, k252 modCount; no name or ordinal index.
//   [38,5,u32 id]  k16 path (XOR text, relative to the database folder), k240 01, k216, k252, stamps. Id 0 is the
//                  default directory.
//
// Batched create -> update -> delete within one transaction is tracked in WeakMaps keyed on the planning context;
// headers, ordinals and last ids are re-derived from the tree plus every pending edit on each call.

import {
  randomUuid16,
  registerDesignExtension,
  u32be,
  type DesignExtensionOperation,
  type DesignOperationResult,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import {
  cachedNode,
  catalogHeader,
  decodeIdData,
  deleteNameIndexEntries,
  encodeRef,
  encodeTextOrFail,
  plannedDataSet,
  plannedKv,
  plannedSubtreeTouched,
  serialOr,
  validateName,
  weightsOrUndefined,
} from './design-schema-ext.ts';
import {
  buildCalcContextFromPlanning,
  buildCalcNodeEdits,
  calcStorageStateOf,
  CalcCompileError,
  compileCalcFormula,
  type CalcCompileContext,
  type CalcCustomFunctionInfo,
  type CalcStorageState,
  type CompiledCalc,
} from './design-calc.ts';
import { decodeText } from '../../vendor/fmp12-reader/src/scsu.ts';
import { segmentOf, type Node } from '../../vendor/fmp12-reader/src/tree.ts';
import { pathValue } from '../../vendor/fmp12-reader/src/chunks.ts';
import { encodeSerialKey, encodeText } from './encode.ts';
import { encPathInt } from './split.ts';

// ---------------------------------------------------------------------------------------------------------------
// Shared catalog helpers (also used by design-menus.ts)
// ---------------------------------------------------------------------------------------------------------------

export const P1 = Buffer.of(1);
export const P3 = Buffer.of(3);
export const P5 = Buffer.of(5);
export const P7 = Buffer.of(7);

export interface CatMember {
  id: number;
  name: string;
}

export interface CatState<M extends CatMember> {
  readonly catalog: number;
  members: Map<number, M>;
  lastId: number;
  count: number;
  modCount: number;
  ordinals: { key: Buffer; id: number }[];
}

const CAT_STATES = new WeakMap<DesignPlanningContext, Map<number, CatState<CatMember>>>();

/**
 * Members of catalog `catalog` ([catalog,5,id] nodes), cached for the transaction (only the ops of these modules create
 * or delete them), with header count / modCount / ordinals / last id re-derived from the tree plus pending edits.
 */
export function catState<M extends CatMember>(
  ctx: DesignPlanningContext,
  catalog: number,
  load: (id: number, node: Node) => M | undefined,
  opts: { minLastId?: number; countFallback?: (members: Map<number, M>) => number } = {},
): CatState<M> {
  let perCtx = CAT_STATES.get(ctx);
  if (!perCtx) CAT_STATES.set(ctx, (perCtx = new Map()));
  let st = perCtx.get(catalog) as CatState<M> | undefined;
  if (!st) {
    const hdr = cachedNode(ctx, catalog, 1);
    const members = new Map<number, M>();
    for (const [id, n] of cachedNode(ctx, catalog, 5)?.numbered() ?? []) {
      const m = load(id, n);
      if (m) members.set(id, m);
    }
    const k4 = hdr?.kv.get(4);
    st = {
      catalog,
      members,
      lastId: Math.max(serialOr(hdr?.kv.get(0), 0), opts.minLastId ?? 0, ...members.keys()),
      count: k4?.length === 4 ? Buffer.from(k4).readUInt32BE(0) : opts.countFallback ? opts.countFallback(members) : members.size,
      modCount: serialOr(hdr?.kv.get(252), 1),
      ordinals: (hdr?.child(3)?.kvLong ?? [])
        .map((e) => ({ key: Buffer.from(e.key), id: decodeIdData(e.data) ?? -1 }))
        .sort((a, b) => Buffer.compare(a.key, b.key)),
    };
    perCtx.set(catalog, st as unknown as CatState<CatMember>);
  }
  const pc = Buffer.of(catalog);
  const h = catalogHeader(ctx, [catalog, 1], [pc, P1], st.count);
  st.count = h.count;
  st.modCount = h.modCount;
  st.ordinals = h.ordinals;
  const k0 = plannedKv(ctx, [pc, P1], 0);
  if (k0) st.lastId = Math.max(st.lastId, serialOr(k0, 0));
  return st;
}

export function nameKey(name: string): Buffer | undefined {
  const cw = weightsOrUndefined(name);
  return cw ? Buffer.concat([cw, Buffer.of(0, 0, 0)]) : undefined;
}

export function catHeaderEdits(ctx: DesignPlanningContext, st: CatState<CatMember>, withLastId: boolean): void {
  const path = [Buffer.of(st.catalog), P1];
  if (withLastId) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 0 }, data: encodeSerialKey(st.lastId) });
  ctx.edits.push(
    { op: 'put', path, key: { kind: 'kv', key: 4 }, data: u32be(st.count) },
    { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(st.modCount) },
    { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

/**
 * Puts a kvlong entry, first dropping any earlier pending delete of the same entry: applied in order the result is the
 * same, and the fms-wire executor (puts before deletes) no longer removes the new entry (delete then re-create of a
 * name, or an ordinal key freed by a delete earlier in the batch).
 */
export function putKvLong(ctx: DesignPlanningContext, path: Buffer[], key: Buffer, data: Buffer): void {
  const same = (p: readonly Buffer[]) => p.length === path.length && p.every((seg, i) => seg.equals(path[i]));
  for (let i = ctx.edits.length - 1; i >= 0; i--) {
    const e = ctx.edits[i];
    if (e.op === 'delete' && e.key.kind === 'kvlong' && e.key.key.equals(key) && same(e.path)) ctx.edits.splice(i, 1);
  }
  ctx.edits.push({ op: 'put', path, key: { kind: 'kvlong', key }, data });
}

/** Registers a new member: header (last id, count, modCount), name index, ordinal and id-set entries. */
export function catAddMember<M extends CatMember>(ctx: DesignPlanningContext, st: CatState<M>, member: M, withNameIndex = true): void {
  const pc = Buffer.of(st.catalog);
  const S = encodeSerialKey(member.id);
  st.lastId = Math.max(st.lastId, member.id);
  st.count += 1;
  st.modCount += 1;
  const ordKey = u32be(st.ordinals.length + 1);
  st.ordinals.push({ key: ordKey, id: member.id });
  st.members.set(member.id, member);
  catHeaderEdits(ctx, st as unknown as CatState<CatMember>, true);
  if (withNameIndex) {
    const nk = nameKey(member.name);
    if (!nk) ctx.fail('unsupported', 'unsupported-catalog-name-characters', `name "${member.name}" has no catalog collation weights`);
    putKvLong(ctx, [pc, P1, P1], nk, S);
  }
  putKvLong(ctx, [pc, P1, P3], ordKey, S);
  ctx.edits.push({ op: 'put', path: [pc, P1, P7], key: { kind: 'data', matchData: encPathInt(member.id) }, data: encPathInt(member.id) });
}

/** Moves a member's name index entry from `oldName` to `newName`. */
export function catRename(ctx: DesignPlanningContext, catalog: number, id: number, oldName: string, newName: string): void {
  const pc = Buffer.of(catalog);
  const S = encodeSerialKey(id);
  const nk = nameKey(newName);
  if (!nk) ctx.fail('unsupported', 'unsupported-catalog-name-characters', `name "${newName}" has no catalog collation weights`);
  const ok = nameKey(oldName);
  // Same collation key (a case-only rename): a delete and a put of one entry would cancel out under puts-before-deletes.
  if (ok && ok.equals(nk)) return;
  deleteNameIndexEntries(ctx, [pc, P1, P1], cachedNode(ctx, catalog, 1)?.child(1), S, ok);
  putKvLong(ctx, [pc, P1, P1], nk, S);
}

/** Bumps the catalog modCount for an update (no count change). */
export function catTouch(ctx: DesignPlanningContext, st: CatState<CatMember>): void {
  st.modCount += 1;
  catHeaderEdits(ctx, st, false);
}

/**
 * Removes `id` from an ordinal index ([C,1,3]) and renumbers the entries after it to keep 1..n. Unlike
 * design-schema-ext's removeOrdinal, it never deletes a key it also writes: entries at..n-1 are overwritten in place
 * and only the old last key is deleted, so applying puts before deletes (the fms-wire executor) gives the same index.
 */
export function removeOrdinalWireSafe(ctx: DesignPlanningContext, path: Buffer[], ordinals: { key: Buffer; id: number }[], id: number): void {
  const at = ordinals.findIndex((o) => o.id === id);
  if (at < 0) return;
  const oldKeys = ordinals.map((o) => o.key);
  ordinals.splice(at, 1);
  const written = new Set<string>();
  for (let i = at; i < ordinals.length; i++) {
    const key = u32be(i + 1);
    ordinals[i] = { key, id: ordinals[i].id };
    written.add(key.toString('hex'));
    putKvLong(ctx, path, key, encodeSerialKey(ordinals[i].id));
  }
  for (const k of oldKeys.slice(at)) {
    if (!written.has(k.toString('hex'))) ctx.edits.push({ op: 'delete', path, key: { kind: 'kvlong', key: k } });
  }
}

/** Deletes a member: name index, ordinal (renumbered), id-set entry, the [C,5,id] subtree, header count/modCount. */
export function catDeleteMember<M extends CatMember>(ctx: DesignPlanningContext, st: CatState<M>, id: number, withNameIndex = true): void {
  const m = st.members.get(id);
  const pc = Buffer.of(st.catalog);
  const S = encodeSerialKey(id);
  const hdr = cachedNode(ctx, st.catalog, 1);
  if (withNameIndex) deleteNameIndexEntries(ctx, [pc, P1, P1], hdr?.child(1), S, m ? nameKey(m.name) : undefined);
  removeOrdinalWireSafe(ctx, [pc, P1, P3], st.ordinals, id);
  const p7 = [pc, P1, P7];
  if (plannedDataSet(ctx, p7, hdr?.child(7)?.data ?? []).has(encPathInt(id).toString('hex'))) {
    ctx.edits.push({ op: 'delete', path: p7, key: { kind: 'data', matchData: encPathInt(id) } });
  }
  ctx.edits.push({ op: 'delete', path: [pc, P5, encPathInt(id)], key: { kind: 'subtree' } });
  st.members.delete(id);
  st.count = Math.max(0, st.count - 1);
  st.modCount += 1;
  catHeaderEdits(ctx, st as unknown as CatState<CatMember>, false);
}

/** Creation keys for a new [C,5,id] node: uuid and the account/time stamps (as the value list writer does). */
export function newNodeStampEdits(ctx: DesignPlanningContext, path: Buffer[]): void {
  ctx.edits.push(
    { op: 'put', path, key: { kind: 'kv', key: 216 }, data: randomUuid16() },
    { op: 'put', path, key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
    { op: 'put', path, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
    { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

export function touchNodeStampEdits(ctx: DesignPlanningContext, path: Buffer[]): void {
  ctx.edits.push(
    { op: 'put', path, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
    { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

export function pushResult(ctx: DesignPlanningContext, r: Record<string, unknown>): void {
  ctx.results.push(r as unknown as DesignOperationResult);
}

export function failCalc(ctx: DesignPlanningContext, err: unknown, what: string): never {
  if (err instanceof CalcCompileError) {
    ctx.fail(err.code.startsWith('unsupported') ? 'unsupported' : 'validation-error', err.code, `${what}: ${err.message}`);
  }
  throw err;
}

/** Per-transaction storage state of each calc node written, so a later write of the same node deletes the right entries. */
const CALC_STATES = new WeakMap<DesignPlanningContext, Map<string, CalcStorageState>>();

/** Catalog edits for a compiled calc at `basePath`, tracking the node's storage across the transaction. */
export function emitCalc(ctx: DesignPlanningContext, basePath: number[], compiled: CompiledCalc, dbNode: Node | undefined): void {
  let m = CALC_STATES.get(ctx);
  if (!m) CALC_STATES.set(ctx, (m = new Map()));
  const key = basePath.join('.');
  let st = m.get(key);
  if (!st) {
    // A subtree deleted or freshly created earlier in this transaction no longer has the tree's entries.
    const touched = plannedSubtreeTouched(ctx, basePath.map((n) => encPathInt(n)));
    st = calcStorageStateOf(touched === 'deleted' ? undefined : dbNode);
    m.set(key, st);
  }
  ctx.edits.push(...buildCalcNodeEdits(basePath, compiled, st));
}

/** Forgets tracked calc storage under `prefix` (after a subtree delete). */
export function forgetCalcStates(ctx: DesignPlanningContext, prefix: number[]): void {
  const m = CALC_STATES.get(ctx);
  if (!m) return;
  const p = prefix.join('.');
  for (const k of [...m.keys()]) if (k === p || k.startsWith(`${p}.`)) m.delete(k);
}

/** Whether a script exists in the planned state (tree or created in this transaction, and not deleted). */
export function scriptExists(ctx: DesignPlanningContext, id: number): boolean {
  const touched = plannedSubtreeTouched(ctx, [Buffer.of(17), P5, encPathInt(id)]);
  if (touched === 'deleted') return false;
  if (touched === 'written') return true;
  return (ctx.snapshot.designSchema().scripts ?? []).some((s) => s.id === id) || cachedNode(ctx, 17, 5)?.child(id) !== undefined;
}

export function layoutExists(ctx: DesignPlanningContext, id: number): boolean {
  const touched = plannedSubtreeTouched(ctx, [Buffer.of(4), P5, encPathInt(id)]);
  if (touched === 'deleted') return false;
  if (touched === 'written') return true;
  return (ctx.snapshot.designSchema().layouts ?? []).some((l) => l.id === id) || cachedNode(ctx, 4, 5)?.child(id) !== undefined;
}

/** [n+1][n][path int], or 00 for none. */
export function refOrNone(id: number | undefined): Buffer {
  return id ? encodeRef(encPathInt(id)) : Buffer.of(0);
}

/** Text the reader decodes with decodeText. */
export function textOf(raw: Uint8Array | undefined): string | undefined {
  return raw ? decodeText(raw) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Custom functions (catalog 16)
// ---------------------------------------------------------------------------------------------------------------

export interface UpsertCustomFunctionOperation {
  readonly op: 'upsert_custom_function';
  readonly customFunctionId?: IdOrHandle;
  readonly handle?: string;
  readonly name?: string;
  readonly parameters?: readonly string[];
  readonly formula?: string;
  readonly availableToAllAccounts?: boolean;
}

export interface DeleteCustomFunctionOperation {
  readonly op: 'delete_custom_function';
  readonly customFunctionId: IdOrHandle;
}

interface CfMember extends CatMember {
  parameters: string[];
  /**
   * Latest formula text in this transaction: set on create and on every formula edit, loaded lazily from the
   * snapshot otherwise. A parameters-only update recompiles this text, never the pre-transaction body.
   */
  formula?: string;
  formulaLoaded?: boolean;
}

const CF_K32 = Buffer.of(0x02, 0x00, 0x02);
const CF_K36 = Buffer.of(0x01);
/** Names a formula can call: letters, digits, "_" and "." (Capps "Phone.Format"), not starting with a digit or ".". */
const CF_NAME = /^[\p{L}_][\p{L}\p{N}_.]*$/u;

function cfState(ctx: DesignPlanningContext): CatState<CfMember> {
  return catState<CfMember>(ctx, 16, (id, n) => {
    const p = n.text(33);
    return { id, name: n.name ?? '', parameters: p ? p.split(';').map((x) => x.trim()).filter((x) => x !== '') : [] };
  });
}

/**
 * The custom function map the calc compiler uses for this transaction (design-calc caches one Map per planning
 * context and hands it to every calc op). Kept in sync with functions created, renamed and deleted here so later ops
 * in the batch (other custom functions, field calculations, menu formulas) can call them.
 */
function planningCfMap(ctx: DesignPlanningContext): Map<string, CalcCustomFunctionInfo> {
  return buildCalcContextFromPlanning(ctx).customFunctions as Map<string, CalcCustomFunctionInfo>;
}

function validateParameters(ctx: DesignPlanningContext, params: unknown): string[] {
  if (!Array.isArray(params)) ctx.fail('validation-error', 'invalid-custom-function-parameters', 'parameters must be an array of names');
  const seen = new Set<string>();
  for (const p of params) {
    if (typeof p !== 'string' || !CF_NAME.test(p) || p.length > 100) {
      ctx.fail('validation-error', 'invalid-custom-function-parameters', `parameter ${JSON.stringify(p)} must be a name (letters, digits, "_", ".")`);
    }
    if (seen.has(p.toLowerCase())) ctx.fail('validation-error', 'duplicate-custom-function-parameter', `parameter "${p}" is declared twice`);
    seen.add(p.toLowerCase());
  }
  return [...(params as string[])];
}

/**
 * Compiles a custom function body. The compiler has no notion of parameters, so the body is compiled inside
 * `Let ( [ p1 = "" ; ... ] ; body )`: the Let gives the parameters slots 0..n-1 (FileMaker's numbering) and inner Let
 * variables continue from n. The Let's own tokens are then cut off both streams; the cut is located with a probe
 * compile of the same Let around `""`, and checked byte for byte.
 */
function compileCfBody(ctx: DesignPlanningContext, formula: string, params: string[], self: CalcCustomFunctionInfo): CompiledCalc {
  const cfs = new Map(planningCfMap(ctx));
  for (const [k, v] of [...cfs]) if (v.id === self.id) cfs.delete(k);
  cfs.set(self.name.toLowerCase(), self);
  const base = buildCalcContextFromPlanning(ctx);
  const cctx: CalcCompileContext = { ...(base.occurrences ? { occurrences: base.occurrences } : {}), customFunctions: cfs };
  if (typeof formula !== 'string' || formula.trim() === '') {
    ctx.fail('validation-error', 'invalid-custom-function-formula', 'formula must be a non-empty string');
  }
  try {
    if (params.length === 0) {
      const c = compileCalcFormula(formula, cctx);
      return { ...c, k4: Buffer.alloc(0) };
    }
    const head = `Let ( [ ${params.map((p) => `${p} = ""`).join(' ; ')} ] ; `;
    const wrapped = compileCalcFormula(`${head}\n${formula}\n)`, cctx);
    const probe = compileCalcFormula(`${head}"" )`, cctx);
    const empty = compileCalcFormula('""', cctx);
    const close = Buffer.of(0x05);
    const pre5 = probe.k5.length - empty.k5.length - close.length;
    const pre6 = probe.k6.length - empty.k6.length;
    const ok =
      pre5 > 0 &&
      pre6 > 0 &&
      probe.k5.subarray(pre5).equals(Buffer.concat([empty.k5, close])) &&
      probe.k6.subarray(pre6).equals(empty.k6) &&
      wrapped.k5.subarray(0, pre5).equals(probe.k5.subarray(0, pre5)) &&
      wrapped.k5.subarray(-1).equals(close) &&
      wrapped.k6.subarray(0, pre6).equals(probe.k6.subarray(0, pre6)) &&
      wrapped.k5.length > pre5 + 1 &&
      wrapped.k6.length > pre6;
    if (!ok) ctx.fail('unsupported', 'custom-function-parameter-encoding', 'could not separate the parameter bindings from the compiled body');
    return {
      k4: Buffer.alloc(0),
      k5: Buffer.from(wrapped.k5.subarray(pre5, wrapped.k5.length - 1)),
      k6: Buffer.from(wrapped.k6.subarray(pre6)),
      referencedFieldIds: wrapped.referencedFieldIds,
    };
  } catch (err) {
    failCalc(ctx, err, 'custom function formula');
  }
}

function handleUpsertCustomFunction(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpsertCustomFunctionOperation;
  const st = cfState(ctx);
  const isUpdate = op.customFunctionId !== undefined;
  let member: CfMember | undefined;
  let id: number;
  if (isUpdate) {
    id = ctx.resolveId(op.customFunctionId!, 'customFunctionId');
    member = st.members.get(id);
    if (!member) ctx.fail('validation-error', 'unknown-custom-function', `custom function ${id} does not exist`);
    if (op.name === undefined && op.parameters === undefined && op.formula === undefined && op.availableToAllAccounts === undefined) {
      ctx.fail('validation-error', 'empty-custom-function-update', 'upsert_custom_function on an existing function needs name, parameters or formula');
    }
  } else {
    if (op.name === undefined) ctx.fail('validation-error', 'invalid-custom-function-name', 'name is required when creating a custom function');
    if (op.formula === undefined) ctx.fail('validation-error', 'invalid-custom-function-formula', 'formula is required when creating a custom function');
    id = st.lastId + 1;
  }
  if (op.availableToAllAccounts === false) {
    ctx.fail(
      'unsupported',
      'custom-function-availability-undecoded',
      'the "only accounts with full access" setting is not decoded from FileMaker files, so it cannot be written faithfully',
    );
  }
  const oldName = member?.name;
  const name = op.name !== undefined ? validateName(ctx, op.name, 'custom-function') : oldName!;
  if (!CF_NAME.test(name)) ctx.fail('validation-error', 'invalid-custom-function-name', `custom function name "${name}" must be letters, digits, "_" or "."`);
  for (const m of st.members.values()) {
    if (m.id !== id && m.name.toLowerCase() === name.toLowerCase()) ctx.fail('conflict', 'duplicate-custom-function-name', `custom function "${name}" already exists`);
  }
  const params = op.parameters !== undefined ? validateParameters(ctx, op.parameters) : [...(member?.parameters ?? [])];
  if (params.some((p) => p.toLowerCase() === name.toLowerCase())) {
    ctx.fail('validation-error', 'invalid-custom-function-parameters', 'a parameter cannot have the function\'s own name');
  }
  const paramsText = params.join(';');
  const paramsEnc = paramsText ? encodeTextOrFail(ctx, paramsText, 'custom function parameters') : undefined;

  const self: CalcCustomFunctionInfo = { id, name, parameterCount: params.length };
  const node = cachedNode(ctx, 16, 5)?.child(id);
  const cfPath = [Buffer.of(16), P5, encPathInt(id)];
  // A parameter change without a new formula recompiles the stored formula against the new parameter list.
  let formula = op.formula;
  if (formula === undefined && op.parameters !== undefined && isUpdate) {
    const m = member!;
    if (!m.formulaLoaded) {
      m.formula = ctx.snapshot.designSchema().customFunctions?.find((c) => c.id === id)?.formula;
      m.formulaLoaded = true;
    }
    formula = m.formula;
    if (formula === undefined) {
      ctx.fail('validation-error', 'custom-function-formula-required', 'changing parameters needs formula (the stored body could not be read back)');
    }
  }
  const compiled = formula !== undefined ? compileCfBody(ctx, formula, params, self) : undefined;

  if (!isUpdate) {
    ctx.registerHandle(op.handle, id);
    member = { id, name, parameters: params, formula, formulaLoaded: true };
    catAddMember(ctx, st, member);
    ctx.edits.push(
      { op: 'put', path: cfPath, key: { kind: 'kv', key: 16 }, data: encodeText(name) },
      { op: 'put', path: cfPath, key: { kind: 'kv', key: 32 }, data: CF_K32 },
      { op: 'put', path: cfPath, key: { kind: 'kv', key: 36 }, data: CF_K36 },
    );
    if (paramsEnc) ctx.edits.push({ op: 'put', path: cfPath, key: { kind: 'kv', key: 33 }, data: paramsEnc });
    newNodeStampEdits(ctx, cfPath);
  } else {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    const m = member!;
    if (name !== m.name) {
      catRename(ctx, 16, id, m.name, name);
      ctx.edits.push({ op: 'put', path: cfPath, key: { kind: 'kv', key: 16 }, data: encodeText(name) });
    }
    if (op.parameters !== undefined) {
      if (paramsEnc) ctx.edits.push({ op: 'put', path: cfPath, key: { kind: 'kv', key: 33 }, data: paramsEnc });
      else {
        const planned = plannedKv(ctx, cfPath, 33);
        if (planned || (planned === undefined && node?.kv.has(33))) ctx.edits.push({ op: 'delete', path: cfPath, key: { kind: 'kv', key: 33 } });
      }
    }
    catTouch(ctx, st as unknown as CatState<CatMember>);
    touchNodeStampEdits(ctx, cfPath);
    m.name = name;
    m.parameters = params;
    if (formula !== undefined) {
      m.formula = formula;
      m.formulaLoaded = true;
    }
  }
  if (compiled) emitCalc(ctx, [16, 5, id, 35], compiled, node?.child(35));

  const cfMap = planningCfMap(ctx);
  if (oldName !== undefined) cfMap.delete(oldName.toLowerCase());
  cfMap.set(name.toLowerCase(), self);

  pushResult(ctx, {
    op: 'upsert_custom_function',
    ...(op.handle ? { handle: op.handle } : {}),
    id,
    customFunctionId: id,
    name,
    parameters: params,
    created: !isUpdate,
    ...(oldName !== undefined && oldName !== name ? { previousName: oldName } : {}),
  });
}

function handleDeleteCustomFunction(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteCustomFunctionOperation;
  const st = cfState(ctx);
  const id = ctx.resolveId(op.customFunctionId, 'customFunctionId');
  const m = st.members.get(id);
  if (!m) ctx.fail('validation-error', 'unknown-custom-function', `custom function ${id} does not exist`);
  catDeleteMember(ctx, st, id);
  forgetCalcStates(ctx, [16, 5, id]);
  planningCfMap(ctx).delete(m.name.toLowerCase());
  pushResult(ctx, { op: 'delete_custom_function', id, customFunctionId: id, name: m.name });
}

// ---------------------------------------------------------------------------------------------------------------
// File options ([2] k24)
// ---------------------------------------------------------------------------------------------------------------

export interface UpdateFileOptionsOperation {
  readonly op: 'update_file_options';
  readonly onFirstWindowOpenScriptId?: IdOrHandle | null;
  readonly onLastWindowCloseScriptId?: IdOrHandle | null;
  readonly openLayoutId?: IdOrHandle | null;
}

/** Splits k24 as readFileOptions reads it: 6 leading bytes, three refs, trailing bytes. */
function splitFileOptions(b: Buffer): { head: Buffer; refs: (number | undefined)[]; tail: Buffer } | undefined {
  if (b.length < 6) return undefined;
  const refs: (number | undefined)[] = [];
  let at = 6;
  for (let i = 0; i < 3; i++) {
    if (at >= b.length) return undefined;
    const len = b[at];
    if (at + 1 + len > b.length) return undefined;
    refs.push(len > 1 ? pathValue(b.subarray(at + 2, at + 1 + len)) : undefined);
    at += len + 1;
  }
  return { head: Buffer.from(b.subarray(0, 6)), refs, tail: Buffer.from(b.subarray(at)) };
}

function handleUpdateFileOptions(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpdateFileOptionsOperation;
  if (op.onFirstWindowOpenScriptId === undefined && op.onLastWindowCloseScriptId === undefined && op.openLayoutId === undefined) {
    ctx.fail('validation-error', 'empty-file-options-update', 'update_file_options needs at least one of onFirstWindowOpenScriptId, onLastWindowCloseScriptId, openLayoutId');
  }
  const path = [Buffer.of(2)];
  const planned = plannedKv(ctx, path, 24);
  const current = planned ? Buffer.from(planned) : planned === null ? undefined : (() => {
    const v = cachedNode(ctx, 2)?.kv.get(24);
    return v ? Buffer.from(v) : undefined;
  })();
  if (!current) ctx.fail('unsupported', 'file-options-missing', 'the file has no File Options record (catalog 2, key 24) to update');
  const parts = splitFileOptions(current);
  if (!parts) ctx.fail('unsupported', 'file-options-undecoded', 'the File Options record does not have the expected layout');
  const refs = [...parts.refs];
  const resolve = (v: IdOrHandle | null | undefined, slot: number, label: string, kind: 'script' | 'layout'): void => {
    if (v === undefined) return;
    if (v === null) {
      refs[slot] = undefined;
      return;
    }
    const id = ctx.resolveId(v, label);
    const exists = kind === 'script' ? scriptExists(ctx, id) : layoutExists(ctx, id);
    if (!exists) ctx.fail('validation-error', kind === 'script' ? 'unknown-script' : 'unknown-layout', `${kind} ${id} does not exist`);
    refs[slot] = id;
  };
  resolve(op.onFirstWindowOpenScriptId, 0, 'onFirstWindowOpenScriptId', 'script');
  resolve(op.onLastWindowCloseScriptId, 1, 'onLastWindowCloseScriptId', 'script');
  resolve(op.openLayoutId, 2, 'openLayoutId', 'layout');
  const next = Buffer.concat([parts.head, ...refs.map((r) => refOrNone(r)), parts.tail]);
  if (!next.equals(current)) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 24 }, data: next });
  pushResult(ctx, {
    op: 'update_file_options',
    onFirstWindowOpenScriptId: refs[0] ?? null,
    onLastWindowCloseScriptId: refs[1] ?? null,
    openLayoutId: refs[2] ?? null,
    changed: !next.equals(current),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// External data sources (catalog 32)
// ---------------------------------------------------------------------------------------------------------------

export interface UpsertDataSourceOperation {
  readonly op: 'upsert_data_source';
  readonly dataSourceId?: IdOrHandle;
  readonly handle?: string;
  readonly name?: string;
  readonly paths?: readonly string[];
}

export interface DeleteDataSourceOperation {
  readonly op: 'delete_data_source';
  readonly dataSourceId: IdOrHandle;
}

const DS_TYPES = new Set(['file', 'fmnet']);

function dsState(ctx: DesignPlanningContext): CatState<CatMember> {
  return catState<CatMember>(ctx, 32, (id, n) => ({ id, name: n.name ?? '' }));
}

/** k130: u32 count, then per path u8 type length, XOR type, u16 path length, XOR path (readDataSources). */
function encodeDataSourcePaths(ctx: DesignPlanningContext, paths: unknown): { k130: Buffer; paths: string[] } {
  if (!Array.isArray(paths) || paths.length === 0) ctx.fail('validation-error', 'invalid-data-source-paths', 'paths must be a non-empty array');
  const parts: Buffer[] = [u32be(paths.length)];
  for (const p of paths) {
    if (typeof p !== 'string') ctx.fail('validation-error', 'invalid-data-source-paths', 'each path must be a string');
    const colon = p.indexOf(':');
    const type = colon > 0 ? p.slice(0, colon) : '';
    const rest = colon > 0 ? p.slice(colon + 1) : '';
    if (!DS_TYPES.has(type) || rest.trim() === '' || /[\r\n]/.test(rest)) {
      ctx.fail('validation-error', 'invalid-data-source-path', `path ${JSON.stringify(p)} must look like "file:Other.fmp12" or "fmnet:/host/Other"`);
    }
    const enc = encodeTextOrFail(ctx, rest, 'data source path');
    if (enc.length > 0xffff) ctx.fail('validation-error', 'invalid-data-source-path', 'data source path is too long');
    const len = Buffer.alloc(2);
    len.writeUInt16BE(enc.length, 0);
    parts.push(Buffer.of(type.length), encodeText(type), len, enc);
  }
  return { k130: Buffer.concat(parts), paths: [...(paths as string[])] };
}

function handleUpsertDataSource(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpsertDataSourceOperation;
  const st = dsState(ctx);
  const isUpdate = op.dataSourceId !== undefined;
  let member: CatMember | undefined;
  let id: number;
  if (isUpdate) {
    id = ctx.resolveId(op.dataSourceId!, 'dataSourceId');
    member = st.members.get(id);
    if (!member) ctx.fail('validation-error', 'unknown-data-source', `external data source ${id} does not exist`);
    if (op.name === undefined && op.paths === undefined) ctx.fail('validation-error', 'empty-data-source-update', 'upsert_data_source on an existing source needs name or paths');
  } else {
    if (op.name === undefined) ctx.fail('validation-error', 'invalid-data-source-name', 'name is required when creating a data source');
    if (op.paths === undefined) ctx.fail('validation-error', 'invalid-data-source-paths', 'paths is required when creating a data source');
    id = st.lastId + 1;
  }
  const oldName = member?.name;
  const name = op.name !== undefined ? validateName(ctx, op.name, 'data-source') : oldName!;
  for (const m of st.members.values()) {
    if (m.id !== id && m.name.toLowerCase() === name.toLowerCase()) ctx.fail('conflict', 'duplicate-data-source-name', `external data source "${name}" already exists`);
  }
  const enc = op.paths !== undefined ? encodeDataSourcePaths(ctx, op.paths) : undefined;
  const path = [Buffer.of(32), P5, encPathInt(id)];
  if (!isUpdate) {
    ctx.registerHandle(op.handle, id);
    member = { id, name };
    catAddMember(ctx, st, member);
    ctx.edits.push(
      { op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) },
      { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
    );
    newNodeStampEdits(ctx, path);
  } else {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    if (name !== member!.name) {
      catRename(ctx, 32, id, member!.name, name);
      ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) });
    }
    catTouch(ctx, st);
    touchNodeStampEdits(ctx, path);
    member!.name = name;
  }
  if (enc) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 130 }, data: enc.k130 });
  pushResult(ctx, {
    op: 'upsert_data_source',
    ...(op.handle ? { handle: op.handle } : {}),
    id,
    dataSourceId: id,
    name,
    created: !isUpdate,
    ...(enc ? { paths: enc.paths } : {}),
    ...(oldName !== undefined && oldName !== name ? { previousName: oldName } : {}),
  });
}

function handleDeleteDataSource(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteDataSourceOperation;
  const st = dsState(ctx);
  const id = ctx.resolveId(op.dataSourceId, 'dataSourceId');
  const m = st.members.get(id);
  if (!m) ctx.fail('validation-error', 'unknown-data-source', `external data source ${id} does not exist`);
  // Table occurrences of the other file would be left pointing at nothing.
  const users = [...ctx.occurrences.values()].filter((o) => (o as unknown as { dataSourceId?: number }).dataSourceId === id).map((o) => o.name);
  const schemaUsers = (ctx.snapshot.designSchema().tableOccurrences ?? []).filter((o) => o.dataSourceId === id).map((o) => o.name);
  const inUse = [...new Set([...users, ...schemaUsers])];
  if (inUse.length) ctx.fail('conflict', 'data-source-in-use', `external data source "${m.name}" is used by table occurrences: ${inUse.join(', ')}`);
  catDeleteMember(ctx, st, id);
  pushResult(ctx, { op: 'delete_data_source', id, dataSourceId: id, name: m.name });
}

// ---------------------------------------------------------------------------------------------------------------
// Container base directories (catalog 38, four-byte ids)
// ---------------------------------------------------------------------------------------------------------------

export interface UpsertContainerDirectoryOperation {
  readonly op: 'upsert_container_directory';
  readonly directoryId?: number;
  readonly handle?: string;
  readonly path: string;
}

export interface DeleteContainerDirectoryOperation {
  readonly op: 'delete_container_directory';
  readonly directoryId: number;
  readonly force?: boolean;
}

interface DirState {
  ids: Set<number>;
  lastId: number;
  count: number;
  modCount: number;
}

const DIR_STATES = new WeakMap<DesignPlanningContext, DirState>();
const P38 = Buffer.of(38);

function dirState(ctx: DesignPlanningContext): DirState {
  let st = DIR_STATES.get(ctx);
  if (!st) {
    const hdr = cachedNode(ctx, 38, 1);
    const ids = new Set<number>();
    for (const [k, c] of cachedNode(ctx, 38, 5)?.children ?? []) {
      const id = typeof k === 'number' ? k : /^0x[0-9a-f]{8}$/.test(k) ? parseInt(k.slice(2), 16) : undefined;
      if (id !== undefined && c.kv.has(16)) ids.add(id);
    }
    const k0 = hdr?.kv.get(0);
    const k4 = hdr?.kv.get(4);
    st = {
      ids,
      lastId: Math.max(k0?.length === 5 && k0[0] === 4 ? Buffer.from(k0).readUInt32BE(1) : 0, ...ids, 0),
      count: k4?.length === 4 ? Buffer.from(k4).readUInt32BE(0) : ids.size,
      modCount: serialOr(hdr?.kv.get(252), 1),
    };
    DIR_STATES.set(ctx, st);
  }
  return st;
}

function dirHeaderEdits(ctx: DesignPlanningContext, st: DirState, withLastId: boolean): void {
  const path = [P38, P1];
  if (withLastId) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 0 }, data: Buffer.concat([Buffer.of(4), u32be(st.lastId)]) });
  ctx.edits.push(
    { op: 'put', path, key: { kind: 'kv', key: 4 }, data: u32be(st.count) },
    { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(st.modCount) },
    { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

function dirModCount(ctx: DesignPlanningContext, id: number): number {
  const path = [P38, P5, u32be(id)];
  const planned = plannedKv(ctx, path, 252);
  if (planned) return serialOr(planned, 1);
  if (planned === null) return 0;
  return serialOr(cachedNode(ctx, 38, 5)?.children.get(segmentOf(u32be(id)))?.kv.get(252), 1);
}

function checkDirId(ctx: DesignPlanningContext, id: unknown): number {
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id > 0xffffffff) {
    ctx.fail('validation-error', 'invalid-container-directory-id', 'directoryId must be an integer 0..4294967295');
  }
  return id;
}

function handleUpsertContainerDirectory(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpsertContainerDirectoryOperation;
  const st = dirState(ctx);
  if (typeof op.path !== 'string' || op.path.trim() === '' || /[\r\n]/.test(op.path)) {
    ctx.fail('validation-error', 'invalid-container-directory-path', 'path must be a non-empty single-line string');
  }
  if (op.path.startsWith('/') || /^[A-Za-z]:/.test(op.path)) {
    ctx.fail('validation-error', 'invalid-container-directory-path', 'path is relative to the database folder (no leading "/" or drive letter)');
  }
  if (!op.path.endsWith('/')) ctx.fail('validation-error', 'invalid-container-directory-path', 'path must end with "/" (FileMaker stores folders with a trailing slash)');
  const encoded = encodeTextOrFail(ctx, op.path, 'container directory path');
  const id = op.directoryId !== undefined ? checkDirId(ctx, op.directoryId) : st.lastId + 1;
  if (id > 0xffffffff) ctx.fail('unsupported', 'container-directory-ids-exhausted', 'no container directory id left');
  const created = !st.ids.has(id);
  const path = [P38, P5, u32be(id)];
  const modCount = created ? 1 : dirModCount(ctx, id) + 1;
  if (created) {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    st.ids.add(id);
    st.count += 1;
    st.lastId = Math.max(st.lastId, id);
    st.modCount += 1;
    dirHeaderEdits(ctx, st, true);
    ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 240 }, data: Buffer.of(1) });
    newNodeStampEdits(ctx, path);
  } else {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    st.modCount += 1;
    dirHeaderEdits(ctx, st, false);
    touchNodeStampEdits(ctx, path);
  }
  ctx.edits.push(
    { op: 'put', path, key: { kind: 'kv', key: 16 }, data: encoded },
    { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(modCount) },
  );
  pushResult(ctx, { op: 'upsert_container_directory', ...(op.handle ? { handle: op.handle } : {}), id, directoryId: id, path: op.path, created });
}

function handleDeleteContainerDirectory(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteContainerDirectoryOperation;
  const st = dirState(ctx);
  const id = checkDirId(ctx, typeof op.directoryId === 'string' ? ctx.resolveId(op.directoryId, 'directoryId') : op.directoryId);
  if (!st.ids.has(id)) ctx.fail('validation-error', 'unknown-container-directory', `container directory ${id} does not exist`);
  if (id === 0 && op.force !== true) {
    ctx.fail('conflict', 'default-container-directory', 'directory 0 is the default base directory; pass force: true to delete it');
  }
  ctx.edits.push({ op: 'delete', path: [P38, P5, u32be(id)], key: { kind: 'subtree' } });
  st.ids.delete(id);
  st.count = Math.max(0, st.count - 1);
  st.modCount += 1;
  dirHeaderEdits(ctx, st, false);
  pushResult(ctx, { op: 'delete_container_directory', id, directoryId: id });
}

registerDesignExtension('upsert_custom_function', handleUpsertCustomFunction);
registerDesignExtension('delete_custom_function', handleDeleteCustomFunction);
registerDesignExtension('update_file_options', handleUpdateFileOptions);
registerDesignExtension('upsert_data_source', handleUpsertDataSource);
registerDesignExtension('delete_data_source', handleDeleteDataSource);
registerDesignExtension('upsert_container_directory', handleUpsertContainerDirectory);
registerDesignExtension('delete_container_directory', handleDeleteContainerDirectory);
