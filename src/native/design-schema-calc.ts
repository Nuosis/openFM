// Calculation-backed field options, looked-up values and relationship sort (Wave 2A).
//
// Registers, through `registerDesignExtension`, the inverse of what `vendor/fmp12-reader/src/schema.ts` decodes in
// `readOptions` / `readLookup` / `readRelationships`:
//
//   set_field_auto_enter_calc, set_field_lookup, set_field_validation_calc, set_relationship_sort.
//
// Storage written (field node [T,3,5,F]; byte numbers are offsets into the 26-byte definition at k2):
//   k2[10] bit0          prohibit modification of the auto-entered value
//   k2[11] 0x08          auto-enter calculation (child 5: k4 context TO ref, k5 tokens, k6 bytecode)
//   k2[11] 0x80          replace existing value ("Do not replace existing value" UNticked). Evidence: every Flicks
//                        `created` field (Get ( CurrentHostTimestamp )) has 0x08, every `modified` field
//                        (Get ( CurrentHostTimestamp ) & GetField ( "" ), which must re-evaluate) has 0x88.
//   k2[11] 0x20          "evaluate when references are empty" — preserved while a calculation is set, cleared with it.
//   k2[11] 0x10 + k8     looked-up value (bit inferred by schema.ts; k8 layout below)
//   k2[14] 0x04          validate always (otherwise only during data entry)
//   k2[14] 0x80 + k2[15] 0x80 + child 32
//                        calculated custom validation message. Evidence: Flicks MOVIE::title_year has k2[14]=0x80,
//                        k2[15]=0x90 (message + unique), child 32 = k4/k5/k6 calc node and k24 = the message text,
//                        which FileMaker keeps beside the calculation (so k24 is left untouched here).
//   k2[15] 0x01 + child 25   validation by calculation (schema.ts reads bit0 OR bit1; bit0 is written — no
//                        FileMaker-written sample with child 25 is available, see the Wave 2A report)
//   k2[15] 0x04          strict: the user cannot override the validation (allowOverride false)
//
// Looked-up value, field k8 (readLookup):
//   00 00 | 04 03 d0 hi lo (related TO) | 00 | field ref in a 4-byte slot (02 01 id 00, or 03 02 hi lo) |
//   00 00 00 00 (no-match / copy-empty options, undecoded) | 04 03 d0 hi lo (TO the lookup starts from) | 00
// Only the options schema.ts reads back as FileMaker's defaults ("do not copy" on no match, "do not copy contents if
// empty" ticked) are written; other modes are refused with `unsupported` because their bytes are undecoded.
//
// Relationship sort: readRelationships decodes only that a side is sorted (last definition byte 0x80 left / 0x40
// right, and a definition longer than 22 bytes); the sort records themselves are not decoded and no sorted
// relationship exists in the available FileMaker-written fixtures. A requested sort, or clearing an existing one, is
// therefore refused with `unsupported` after the request is validated; clearing a side that is not sorted is a no-op.
//
// Remote-wire safety: calculation children (5, 25, 32) are written with buildCalcNodeEdits against a storage state
// derived from the tree plus every pending edit, and cleared leaf by leaf; this module never emits a subtree delete.

import type { Node } from '../../vendor/fmp12-reader/src/index.ts';
import { encodeToSeg } from './catalog-chunks.ts';
import {
  CalcCompileError,
  buildCalcContextFromPlanning,
  buildCalcNodeEdits,
  compileCalcFormula,
  type CalcStorageState,
  type CompiledCalc,
} from './design-calc.ts';
import { cachedNode, encodeRef, plannedKv, plannedLeaf, serialOr } from './design-schema-ext.ts';
import {
  registerDesignExtension,
  type DesignExtensionOperation,
  type DesignOperationResult,
  type DesignPlanningContext,
  type IdOrHandle,
  type VirtualTableState,
} from './design-write.ts';
import { encodeSerialKey, encodeText } from './encode.ts';
import { encPathInt } from './split.ts';

// ---------------------------------------------------------------------------------------------------------------
// Operation shapes
// ---------------------------------------------------------------------------------------------------------------

export interface SetFieldAutoEnterCalcOperation {
  readonly op: 'set_field_auto_enter_calc';
  readonly tableId: IdOrHandle;
  readonly fieldId: IdOrHandle;
  readonly contextOccurrenceId?: IdOrHandle;
  /** Formula to auto-enter; null clears the auto-enter calculation. */
  readonly formula: string | null;
  /** "Do not replace existing value of field (if any)". Default: kept when replacing a calculation, true for a new one. */
  readonly doNotReplaceExisting?: boolean;
  readonly prohibitModification?: boolean;
}

export interface FieldLookupSpec {
  /** Occurrence of the field's table the lookup starts from. */
  readonly contextOccurrenceId: IdOrHandle;
  /** Related occurrence to copy from. */
  readonly sourceOccurrenceId: IdOrHandle;
  readonly sourceFieldId: IdOrHandle;
  readonly ifNoMatch?: 'none' | 'nextLower' | 'nextHigher' | 'constant';
  readonly constant?: string;
  readonly doNotCopyEmpty?: boolean;
}

export interface SetFieldLookupOperation {
  readonly op: 'set_field_lookup';
  readonly tableId: IdOrHandle;
  readonly fieldId: IdOrHandle;
  readonly lookup: FieldLookupSpec | null;
}

export interface SetFieldValidationCalcOperation {
  readonly op: 'set_field_validation_calc';
  readonly tableId: IdOrHandle;
  readonly fieldId: IdOrHandle;
  readonly contextOccurrenceId?: IdOrHandle;
  /** Validation formula; null clears validation by calculation. */
  readonly formula?: string | null;
  /** Calculated custom message; null clears it. */
  readonly messageFormula?: string | null;
  readonly alwaysValidate?: boolean;
  readonly allowOverride?: boolean;
}

export interface RelationshipSortFieldSpec {
  readonly fieldId: IdOrHandle;
  readonly order: 'asc' | 'desc' | 'valueList';
  readonly valueListId?: IdOrHandle;
}

export interface SetRelationshipSortOperation {
  readonly op: 'set_relationship_sort';
  readonly relationshipId: IdOrHandle;
  readonly side: 'left' | 'right';
  /** Empty array clears the side's sort. */
  readonly sort: readonly RelationshipSortFieldSpec[];
}

// ---------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------

const AE_DATA = 0x04;
const AE_CALC = 0x08;
const AE_LOOKUP = 0x10;
const AE_EVAL_EMPTY = 0x20;
const AE_REPLACE = 0x80;
/** Auto-enter value sources in k2[11]: creation/modification value, serial, data, calculation, lookup. */
const AE_SOURCES = 0x1f;

const V1_ALWAYS = 0x04;
const V1_MESSAGE_CALC = 0x80;
const V2_CALC_BITS = 0x03;
const V2_CALC_WRITE = 0x01;
const V2_STRICT = 0x04;
const V2_MESSAGE = 0x80;

const CHILD_AUTO_ENTER = 5;
const CHILD_VALIDATION = 25;
const CHILD_MESSAGE = 32;

const COMPILE_VALIDATION_CODES = new Set([
  'unknown-calc-field', 'unknown-calc-occurrence', 'unknown-calc-function', 'unknown-calc-get-parameter',
]);

const b = (...n: number[]): Buffer => Buffer.of(...n);

// ---------------------------------------------------------------------------------------------------------------
// Pending-aware tree helpers
// ---------------------------------------------------------------------------------------------------------------

const pathEq = (a: readonly Buffer[], p: readonly Buffer[]): boolean => a.length === p.length && a.every((s, i) => s.equals(p[i]));
const pathStarts = (a: readonly Buffer[], prefix: readonly Buffer[]): boolean =>
  a.length >= prefix.length && prefix.every((s, i) => s.equals(a[i]));

/** kv and segment leaf keys at `path` after every pending edit of this transaction. */
function plannedLeafKeys(ctx: DesignPlanningContext, path: readonly Buffer[], dbNode: Node | undefined): { kv: Set<number>; segment: Set<number> } {
  const kv = new Set<number>(dbNode ? [...dbNode.kv.keys()] : []);
  const segment = new Set<number>(dbNode ? [...dbNode.segments.keys()] : []);
  for (const e of ctx.edits) {
    if (e.op === 'delete' && e.key.kind === 'subtree' && pathStarts(path, e.path)) {
      kv.clear();
      segment.clear();
      continue;
    }
    if (!pathEq(e.path, path)) continue;
    if (e.key.kind === 'kv') {
      if (e.op === 'put') kv.add(e.key.key);
      else kv.delete(e.key.key);
    } else if (e.key.kind === 'segment') {
      if (e.op === 'put') segment.add(e.key.index);
      else segment.delete(e.key.index);
    }
  }
  return { kv, segment };
}

function kvOf(ctx: DesignPlanningContext, path: readonly Buffer[], node: Node | undefined, key: number): Buffer | undefined {
  const planned = plannedKv(ctx, path, key);
  if (planned === null) return undefined;
  if (planned !== undefined) return Buffer.from(planned);
  const v = node?.kv.get(key);
  return v ? Buffer.from(v) : undefined;
}

/** Whether `key` is held at `path` inline (kv or segment) or as a long child node, after pending edits. */
function plannedHasTextOrLong(ctx: DesignPlanningContext, path: readonly Buffer[], node: Node | undefined, key: number): boolean {
  const inKv = plannedLeaf(ctx, path, 'kv', key);
  if (inKv === undefined ? node?.kv.has(key) : inKv !== null) return true;
  const inSeg = plannedLeaf(ctx, path, 'segment', key);
  if (inSeg === undefined ? node?.segments.has(key) : inSeg !== null) return true;
  const long = plannedLeafKeys(ctx, [...path, encPathInt(key)], node?.child(key));
  return long.kv.size > 0 || long.segment.size > 0;
}

function fieldPath(tableId: number, fieldId: number): Buffer[] {
  return [encPathInt(tableId), b(3), b(5), encPathInt(fieldId)];
}

function fieldNode(ctx: DesignPlanningContext, tableId: number, fieldId: number): Node | undefined {
  return cachedNode(ctx, tableId, 3, 5)?.child(fieldId);
}

/**
 * Storage state of the calc node at `[T,3,5,F,child]` (inline k5/k6 kv or segment, and the long child nodes 5 and 6)
 * from the tree plus every pending edit, so a calculation written earlier in this transaction by any op is replaced
 * entry by entry.
 */
function plannedCalcState(ctx: DesignPlanningContext, calcPath: readonly Buffer[], dbCalc: Node | undefined): CalcStorageState {
  const own = plannedLeafKeys(ctx, calcPath, dbCalc);
  const state: CalcStorageState = { inline: new Map(), long: new Map() };
  for (const key of [5, 6]) {
    const kinds = new Set<'kv' | 'segment'>();
    if (own.kv.has(key)) kinds.add('kv');
    if (own.segment.has(key)) kinds.add('segment');
    if (kinds.size) state.inline.set(key, kinds);
    const long = plannedLeafKeys(ctx, [...calcPath, encPathInt(key)], dbCalc?.child(key));
    const parts = new Map<number, Set<'kv' | 'segment'>>();
    for (const k of long.kv) parts.set(k, new Set([...(parts.get(k) ?? []), 'kv']));
    for (const k of long.segment) parts.set(k, new Set([...(parts.get(k) ?? []), 'segment']));
    if (parts.size) state.long.set(key, parts);
  }
  return state;
}

function hasPlannedCalc(ctx: DesignPlanningContext, calcPath: readonly Buffer[], dbCalc: Node | undefined): boolean {
  const s = plannedCalcState(ctx, calcPath, dbCalc);
  return s.inline.has(5) || s.long.has(5);
}

/** Writes a compiled calculation at `[T,3,5,F,child]`, replacing whatever representation is stored. */
function writeCalcChild(ctx: DesignPlanningContext, tableId: number, fieldId: number, child: number, compiled: CompiledCalc): void {
  const calcPath = [...fieldPath(tableId, fieldId), encPathInt(child)];
  const state = plannedCalcState(ctx, calcPath, fieldNode(ctx, tableId, fieldId)?.child(child));
  ctx.edits.push(...buildCalcNodeEdits([tableId, 3, 5, fieldId, child], compiled, state));
}

/** Removes the calculation at `[T,3,5,F,child]` by deleting each of its leaves (never a subtree delete). */
function clearCalcChild(ctx: DesignPlanningContext, tableId: number, fieldId: number, child: number): boolean {
  const calcPath = [...fieldPath(tableId, fieldId), encPathInt(child)];
  const dbCalc = fieldNode(ctx, tableId, fieldId)?.child(child);
  let removed = false;
  const dropLeaves = (path: Buffer[], node: Node | undefined) => {
    const leaves = plannedLeafKeys(ctx, path, node);
    for (const k of leaves.kv) ctx.edits.push({ op: 'delete', path, key: { kind: 'kv', key: k } });
    for (const k of leaves.segment) ctx.edits.push({ op: 'delete', path, key: { kind: 'segment', index: k } });
    if (leaves.kv.size || leaves.segment.size) removed = true;
  };
  for (const key of [5, 6]) dropLeaves([...calcPath, encPathInt(key)], dbCalc?.child(key));
  dropLeaves(calcPath, dbCalc);
  return removed;
}

// ---------------------------------------------------------------------------------------------------------------
// Shared op plumbing
// ---------------------------------------------------------------------------------------------------------------

type FieldState = VirtualTableState['fields'] extends Map<number, infer F> ? F : never;

function pushResult(ctx: DesignPlanningContext, r: Record<string, unknown>): void {
  ctx.results.push(r as unknown as DesignOperationResult);
}

function resolveField(ctx: DesignPlanningContext, rawTable: IdOrHandle, rawField: IdOrHandle): { table: VirtualTableState; field: FieldState; k2: Buffer } {
  if (rawTable === undefined || rawTable === null) ctx.fail('validation-error', 'missing-table-id', 'tableId is required');
  if (rawField === undefined || rawField === null) ctx.fail('validation-error', 'missing-field-id', 'fieldId is required');
  const tableId = ctx.resolveId(rawTable, 'tableId');
  const table = ctx.tables.get(tableId);
  if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);
  const fieldId = ctx.resolveId(rawField, 'fieldId');
  const field = table.fields.get(fieldId);
  if (!field) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist on table "${table.name}"`);
  if (field.k2.length < 26) ctx.fail('unsupported', 'field-definition-unrecognised', `field "${field.name}" has a definition schema.ts does not read`);
  return { table, field, k2: Buffer.from(field.k2) };
}

function resolveContextOccurrence(ctx: DesignPlanningContext, table: VirtualTableState, raw: IdOrHandle | undefined, label: string): number {
  let occId: number;
  if (raw !== undefined && raw !== null) {
    occId = ctx.resolveId(raw, label);
  } else {
    const found = [...ctx.occurrences.values()].find((o) => o.tableId === table.id);
    if (!found) ctx.fail('validation-error', 'missing-context-occurrence', `no table occurrence found for table "${table.name}"`);
    occId = found.id;
  }
  const occ = ctx.occurrences.get(occId);
  if (!occ) ctx.fail('validation-error', 'unknown-occurrence', `occurrence ${occId} does not exist`);
  if (occ.tableId !== table.id) {
    ctx.fail('validation-error', 'context-occurrence-mismatch', `occurrence "${occ.name}" does not belong to table "${table.name}"`);
  }
  return occId;
}

function compileOrFail(ctx: DesignPlanningContext, formula: unknown, contextOccId: number, what: string): CompiledCalc {
  if (typeof formula !== 'string') ctx.fail('validation-error', 'invalid-calculation', `${what} must be a string or null`);
  try {
    // No targetFieldId: auto-enter and validation calculations may read the field they belong to (Self or by name).
    return compileCalcFormula(formula, buildCalcContextFromPlanning(ctx, contextOccId));
  } catch (err) {
    if (err instanceof CalcCompileError) {
      const cat = err.code.startsWith('invalid-') || COMPILE_VALIDATION_CODES.has(err.code) ? 'validation-error' : 'unsupported';
      ctx.fail(cat, err.code, `${what}: ${err.message}`);
    }
    throw err;
  }
}

function checkBool(ctx: DesignPlanningContext, v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') ctx.fail('validation-error', `invalid-${name}`, `${name} must be a boolean`);
  return v;
}

/**
 * Puts k2 (when changed), stamps the field (k252 + 1, 31874 account, 31875 timestamp) and the field catalog
 * header ([T,3,1] k252 + 1, 31875), and records the new definition in the planning state.
 */
function commitField(ctx: DesignPlanningContext, table: VirtualTableState, field: FieldState, k2: Buffer): void {
  const path = fieldPath(table.id, field.id);
  const node = fieldNode(ctx, table.id, field.id);
  if (!k2.equals(field.k2)) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 2 }, data: k2 });
  const modCount = serialOr(kvOf(ctx, path, node, 252), 1) + 1;
  ctx.edits.push(
    { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(modCount) },
    { op: 'put', path, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
    { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
  table.fieldCatalogModCount += 1;
  const T = encPathInt(table.id);
  ctx.edits.push(
    { op: 'put', path: [T, b(3), b(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(table.fieldCatalogModCount) },
    { op: 'put', path: [T, b(3), b(1)], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
  field.k2 = k2;
}

/** Whether a looked-up value is stored and active after pending edits (readOptions' rule: k8 with bit4 or no other source). */
function lookupActive(ctx: DesignPlanningContext, tableId: number, fieldId: number, k2: Buffer): boolean {
  const k8 = kvOf(ctx, fieldPath(tableId, fieldId), fieldNode(ctx, tableId, fieldId), 8);
  return k8 !== undefined && ((k2[11] & AE_LOOKUP) !== 0 || (k2[11] & 0x0f) === 0);
}

// ---------------------------------------------------------------------------------------------------------------
// set_field_auto_enter_calc
// ---------------------------------------------------------------------------------------------------------------

function handleSetFieldAutoEnterCalc(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as SetFieldAutoEnterCalcOperation;
  const { table, field, k2 } = resolveField(ctx, op.tableId, op.fieldId);
  if (field.kind !== 'normal') {
    ctx.fail('validation-error', 'auto-enter-on-non-normal-field', `field "${field.name}" is a ${field.kind} field and cannot auto-enter a calculation`);
  }
  if (op.formula === undefined) ctx.fail('validation-error', 'missing-formula', 'formula is required (null clears the auto-enter calculation)');
  const doNotReplace = checkBool(ctx, op.doNotReplaceExisting, 'doNotReplaceExisting');
  const prohibit = checkBool(ctx, op.prohibitModification, 'prohibitModification');

  const calcPath = [...fieldPath(table.id, field.id), encPathInt(CHILD_AUTO_ENTER)];
  const hadCalc = (k2[11] & AE_CALC) !== 0 || hasPlannedCalc(ctx, calcPath, fieldNode(ctx, table.id, field.id)?.child(CHILD_AUTO_ENTER));

  if (op.formula === null) {
    if (doNotReplace !== undefined) ctx.fail('validation-error', 'invalid-auto-enter-option', 'doNotReplaceExisting applies only when a formula is set');
    k2[11] &= ~(AE_CALC | AE_REPLACE | AE_EVAL_EMPTY);
    const stillSourced = (k2[11] & AE_SOURCES) !== 0 || lookupActive(ctx, table.id, field.id, k2);
    if (prohibit === true && !stillSourced) {
      ctx.fail('validation-error', 'invalid-auto-enter-option', 'prohibitModification needs an auto-enter value source');
    }
    if (prohibit === false || !stillSourced) k2[10] &= ~0x01;
    else if (prohibit === true) k2[10] |= 0x01;
    clearCalcChild(ctx, table.id, field.id, CHILD_AUTO_ENTER);
    commitField(ctx, table, field, k2);
    pushResult(ctx, { op: 'set_field_auto_enter_calc', id: field.id, tableId: table.id, fieldId: field.id, name: field.name, cleared: true });
    return;
  }

  const contextOccId = resolveContextOccurrence(ctx, table, op.contextOccurrenceId, 'contextOccurrenceId');
  const compiled = compileOrFail(ctx, op.formula, contextOccId, 'auto-enter formula');

  k2[11] |= AE_CALC;
  const replace = doNotReplace !== undefined ? !doNotReplace : hadCalc ? (k2[11] & AE_REPLACE) !== 0 : false;
  if (replace) k2[11] |= AE_REPLACE;
  else k2[11] &= ~AE_REPLACE;
  if (prohibit === true) k2[10] |= 0x01;
  else if (prohibit === false) k2[10] &= ~0x01;

  writeCalcChild(ctx, table.id, field.id, CHILD_AUTO_ENTER, compiled);
  commitField(ctx, table, field, k2);
  pushResult(ctx, {
    op: 'set_field_auto_enter_calc',
    id: field.id,
    tableId: table.id,
    fieldId: field.id,
    name: field.name,
    contextOccurrenceId: contextOccId,
    doNotReplaceExisting: !replace,
    prohibitModification: (k2[10] & 0x01) !== 0,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// set_field_lookup
// ---------------------------------------------------------------------------------------------------------------

/** TO reference as relationship definitions and readLookup hold it: 04 03 d0 hi lo. */
function occurrenceRef(ctx: DesignPlanningContext, occId: number): Buffer {
  try {
    return encodeRef(encodeToSeg(occId));
  } catch {
    ctx.fail('unsupported', 'occurrence-id-not-encodable', `occurrence id ${occId} is outside the encodable reference range`);
  }
}

/** Field reference in readLookup's 4-byte slot: 02 01 id 00, or 03 02 hi lo for ids from 128. */
function fieldRefSlot(ctx: DesignPlanningContext, fieldId: number): Buffer {
  const v = encPathInt(fieldId);
  if (v.length > 2) ctx.fail('unsupported', 'field-id-not-encodable', `field id ${fieldId} does not fit the lookup field slot`);
  const ref = encodeRef(v);
  return Buffer.concat([ref, Buffer.alloc(4 - ref.length)]);
}

function sameGraphComponent(ctx: DesignPlanningContext, a: number, c: number): boolean {
  const seen = new Set([a]);
  const q = [a];
  while (q.length) {
    const cur = q.shift()!;
    if (cur === c) return true;
    for (const r of ctx.relationships.values()) {
      const n = r.leftOccurrenceId === cur ? r.rightOccurrenceId : r.rightOccurrenceId === cur ? r.leftOccurrenceId : undefined;
      if (n !== undefined && !seen.has(n)) {
        seen.add(n);
        q.push(n);
      }
    }
  }
  return false;
}

function handleSetFieldLookup(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as SetFieldLookupOperation;
  const { table, field, k2 } = resolveField(ctx, op.tableId, op.fieldId);
  if (field.kind !== 'normal') {
    ctx.fail('validation-error', 'lookup-on-non-normal-field', `field "${field.name}" is a ${field.kind} field and cannot look up a value`);
  }
  if (op.lookup === undefined) ctx.fail('validation-error', 'missing-lookup', 'lookup is required (null clears the looked-up value)');
  const path = fieldPath(table.id, field.id);
  const node = fieldNode(ctx, table.id, field.id);

  if (op.lookup === null) {
    k2[11] &= ~AE_LOOKUP;
    if (kvOf(ctx, path, node, 8) !== undefined) ctx.edits.push({ op: 'delete', path, key: { kind: 'kv', key: 8 } });
    if ((k2[11] & AE_SOURCES) === 0) k2[10] &= ~0x01; // prohibit modification has nothing left to protect
    commitField(ctx, table, field, k2);
    pushResult(ctx, { op: 'set_field_lookup', id: field.id, tableId: table.id, fieldId: field.id, name: field.name, cleared: true });
    return;
  }

  const spec = op.lookup;
  if (typeof spec !== 'object' || Array.isArray(spec)) ctx.fail('validation-error', 'invalid-lookup', 'lookup must be an object or null');
  if (field.type === 'container') ctx.fail('validation-error', 'invalid-lookup', 'container fields cannot look up values here');
  const contextOccId = resolveContextOccurrence(ctx, table, spec.contextOccurrenceId, 'lookup.contextOccurrenceId');
  if (spec.sourceOccurrenceId === undefined || spec.sourceOccurrenceId === null) {
    ctx.fail('validation-error', 'missing-lookup-source', 'lookup.sourceOccurrenceId is required');
  }
  const sourceOccId = ctx.resolveId(spec.sourceOccurrenceId, 'lookup.sourceOccurrenceId');
  const sourceOcc = ctx.occurrences.get(sourceOccId);
  if (!sourceOcc) ctx.fail('validation-error', 'unknown-occurrence', `occurrence ${sourceOccId} does not exist`);
  if (sourceOccId === contextOccId) {
    ctx.fail('validation-error', 'lookup-source-is-context', 'the lookup source occurrence must be related to, not the same as, the context occurrence');
  }
  if (!sameGraphComponent(ctx, contextOccId, sourceOccId)) {
    ctx.fail('validation-error', 'lookup-source-not-related', `occurrence "${sourceOcc.name}" is not related to the lookup's context occurrence`);
  }
  const sourceTable = ctx.tables.get(sourceOcc.tableId);
  if (!sourceTable) {
    ctx.fail('unsupported', 'lookup-source-table-not-local', `occurrence "${sourceOcc.name}" is not based on a table in this file`);
  }
  if (spec.sourceFieldId === undefined || spec.sourceFieldId === null) ctx.fail('validation-error', 'missing-lookup-field', 'lookup.sourceFieldId is required');
  const sourceFieldId = ctx.resolveId(spec.sourceFieldId, 'lookup.sourceFieldId');
  const sourceField = sourceTable.fields.get(sourceFieldId);
  if (!sourceField) ctx.fail('validation-error', 'unknown-field', `field ${sourceFieldId} does not exist on table "${sourceTable.name}"`);
  if (sourceField.kind === 'summary') ctx.fail('validation-error', 'invalid-lookup-field', `summary field "${sourceField.name}" cannot be looked up`);

  const ifNoMatch = spec.ifNoMatch ?? 'none';
  if (!['none', 'nextLower', 'nextHigher', 'constant'].includes(ifNoMatch)) {
    ctx.fail('validation-error', 'invalid-lookup-no-match', `ifNoMatch must be one of none, nextLower, nextHigher, constant`);
  }
  if (ifNoMatch === 'constant' && typeof spec.constant !== 'string') {
    ctx.fail('validation-error', 'invalid-lookup-constant', 'ifNoMatch "constant" needs a string constant');
  }
  if (ifNoMatch !== 'constant' && spec.constant !== undefined) {
    ctx.fail('validation-error', 'invalid-lookup-constant', 'constant applies only with ifNoMatch "constant"');
  }
  const doNotCopyEmpty = checkBool(ctx, spec.doNotCopyEmpty, 'doNotCopyEmpty') ?? true;
  if (ifNoMatch !== 'none') {
    ctx.fail(
      'unsupported',
      'lookup-no-match-encoding-undecoded',
      `ifNoMatch "${ifNoMatch}" is stored in lookup bytes schema.ts does not decode and no FileMaker-written sample shows them, so it cannot be written faithfully`,
    );
  }
  if (!doNotCopyEmpty) {
    ctx.fail(
      'unsupported',
      'lookup-copy-empty-encoding-undecoded',
      'doNotCopyEmpty false is stored in lookup bytes schema.ts does not decode and no FileMaker-written sample shows them, so it cannot be written faithfully',
    );
  }

  // 00 00 | related TO ref | 00 | field slot | 00 00 00 00 | starting TO ref | 00   (readLookup)
  const k8 = Buffer.concat([
    b(0, 0),
    occurrenceRef(ctx, sourceOccId),
    b(0),
    fieldRefSlot(ctx, sourceFieldId),
    b(0, 0, 0, 0),
    occurrenceRef(ctx, contextOccId),
    b(0),
  ]);
  k2[11] |= AE_LOOKUP;
  ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 8 }, data: k8 });
  commitField(ctx, table, field, k2);
  pushResult(ctx, {
    op: 'set_field_lookup',
    id: field.id,
    tableId: table.id,
    fieldId: field.id,
    name: field.name,
    contextOccurrenceId: contextOccId,
    sourceOccurrenceId: sourceOccId,
    sourceFieldId,
    ifNoMatch,
    doNotCopyEmpty,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// set_field_validation_calc
// ---------------------------------------------------------------------------------------------------------------

function handleSetFieldValidationCalc(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as SetFieldValidationCalcOperation;
  const { table, field, k2 } = resolveField(ctx, op.tableId, op.fieldId);
  if (field.kind !== 'normal') {
    ctx.fail('validation-error', 'validation-on-non-normal-field', `field "${field.name}" is a ${field.kind} field and cannot have validation`);
  }
  if ((k2[9] & 0x01) !== 0) ctx.fail('validation-error', 'validation-on-global-field', `global field "${field.name}" cannot have validation`);
  if (op.formula === undefined && op.messageFormula === undefined && op.alwaysValidate === undefined && op.allowOverride === undefined) {
    ctx.fail('validation-error', 'empty-validation-update', 'set_field_validation_calc needs formula, messageFormula, alwaysValidate or allowOverride');
  }
  const always = checkBool(ctx, op.alwaysValidate, 'alwaysValidate');
  const allowOverride = checkBool(ctx, op.allowOverride, 'allowOverride');
  if (op.formula !== undefined && op.formula !== null && typeof op.formula !== 'string') {
    ctx.fail('validation-error', 'invalid-calculation', 'formula must be a string or null');
  }
  if (op.messageFormula !== undefined && op.messageFormula !== null && typeof op.messageFormula !== 'string') {
    ctx.fail('validation-error', 'invalid-calculation', 'messageFormula must be a string or null');
  }

  const needsContext = typeof op.formula === 'string' || typeof op.messageFormula === 'string';
  const contextOccId = needsContext ? resolveContextOccurrence(ctx, table, op.contextOccurrenceId, 'contextOccurrenceId') : undefined;
  // Compile both before emitting anything, so a bad message formula leaves no partial validation edit behind.
  const compiledRule = typeof op.formula === 'string' ? compileOrFail(ctx, op.formula, contextOccId!, 'validation formula') : undefined;
  const compiledMessage = typeof op.messageFormula === 'string' ? compileOrFail(ctx, op.messageFormula, contextOccId!, 'validation message formula') : undefined;

  if (compiledRule) {
    k2[15] = (k2[15] & ~V2_CALC_BITS) | V2_CALC_WRITE;
    writeCalcChild(ctx, table.id, field.id, CHILD_VALIDATION, compiledRule);
  } else if (op.formula === null) {
    k2[15] &= ~V2_CALC_BITS;
    clearCalcChild(ctx, table.id, field.id, CHILD_VALIDATION);
  }

  if (compiledMessage) {
    k2[14] |= V1_MESSAGE_CALC;
    k2[15] |= V2_MESSAGE;
    writeCalcChild(ctx, table.id, field.id, CHILD_MESSAGE, compiledMessage);
  } else if (op.messageFormula === null) {
    k2[14] &= ~V1_MESSAGE_CALC;
    // A plain-text custom message (k24) that remains keeps the "display custom message" bit.
    const path = fieldPath(table.id, field.id);
    if (!plannedHasTextOrLong(ctx, path, fieldNode(ctx, table.id, field.id), 24)) k2[15] &= ~V2_MESSAGE;
    clearCalcChild(ctx, table.id, field.id, CHILD_MESSAGE);
  }

  if (always === true) k2[14] |= V1_ALWAYS;
  else if (always === false) k2[14] &= ~V1_ALWAYS;
  if (allowOverride === false) k2[15] |= V2_STRICT;
  else if (allowOverride === true) k2[15] &= ~V2_STRICT;

  commitField(ctx, table, field, k2);
  pushResult(ctx, {
    op: 'set_field_validation_calc',
    id: field.id,
    tableId: table.id,
    fieldId: field.id,
    name: field.name,
    ...(contextOccId !== undefined ? { contextOccurrenceId: contextOccId } : {}),
    validationCalculation: (k2[15] & V2_CALC_BITS) !== 0,
    messageCalculation: (k2[14] & V1_MESSAGE_CALC) !== 0,
    alwaysValidate: (k2[14] & V1_ALWAYS) !== 0,
    allowOverride: (k2[15] & V2_STRICT) === 0,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// set_relationship_sort
// ---------------------------------------------------------------------------------------------------------------

function valueListExists(ctx: DesignPlanningContext, vlId: number): boolean {
  const VL = encPathInt(vlId);
  for (let i = ctx.edits.length - 1; i >= 0; i--) {
    const e = ctx.edits[i];
    const under = pathStarts(e.path, [b(33), b(5), VL]);
    if (e.op === 'delete' && e.key.kind === 'subtree' && pathStarts([b(33), b(5), VL], e.path)) return false;
    if (e.op === 'put' && under) return true;
  }
  return cachedNode(ctx, 33, 5)?.children.has(vlId) ?? false;
}

function handleSetRelationshipSort(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as SetRelationshipSortOperation;
  if (op.relationshipId === undefined || op.relationshipId === null) ctx.fail('validation-error', 'missing-relationship-id', 'relationshipId is required');
  const relId = ctx.resolveId(op.relationshipId, 'relationshipId');
  const rel = ctx.relationships.get(relId);
  if (!rel) ctx.fail('validation-error', 'unknown-relationship', `relationship ${relId} does not exist`);
  if (op.side !== 'left' && op.side !== 'right') ctx.fail('validation-error', 'invalid-relationship-side', 'side must be "left" or "right"');
  if (!Array.isArray(op.sort)) ctx.fail('validation-error', 'invalid-relationship-sort', 'sort must be an array (empty clears the sort)');

  const occId = op.side === 'left' ? rel.leftOccurrenceId : rel.rightOccurrenceId;
  const occ = ctx.occurrences.get(occId);
  const table = occ ? ctx.tables.get(occ.tableId) : undefined;
  const seen = new Set<number>();
  for (const [i, s] of op.sort.entries()) {
    if (!s || typeof s !== 'object') ctx.fail('validation-error', 'invalid-relationship-sort', `sort[${i}] must be an object`);
    if (!['asc', 'desc', 'valueList'].includes(s.order)) {
      ctx.fail('validation-error', 'invalid-relationship-sort-order', `sort[${i}].order must be asc, desc or valueList`);
    }
    if (s.fieldId === undefined || s.fieldId === null) ctx.fail('validation-error', 'missing-field-id', `sort[${i}].fieldId is required`);
    const fid = ctx.resolveId(s.fieldId, `sort[${i}].fieldId`);
    if (!table) ctx.fail('unsupported', 'relationship-side-table-not-local', `the ${op.side} occurrence of relationship ${relId} is not based on a table in this file`);
    if (!table.fields.has(fid)) ctx.fail('validation-error', 'unknown-field', `field ${fid} does not exist on table "${table.name}"`);
    if (seen.has(fid)) ctx.fail('validation-error', 'duplicate-sort-field', `field ${fid} appears twice in the sort`);
    seen.add(fid);
    if (s.order === 'valueList') {
      if (s.valueListId === undefined || s.valueListId === null) ctx.fail('validation-error', 'missing-value-list', `sort[${i}] by value list needs valueListId`);
      const vlId = ctx.resolveId(s.valueListId, `sort[${i}].valueListId`);
      if (!valueListExists(ctx, vlId)) ctx.fail('validation-error', 'unknown-value-list', `value list ${vlId} does not exist`);
    } else if (s.valueListId !== undefined) {
      ctx.fail('validation-error', 'invalid-relationship-sort', `sort[${i}].valueListId applies only to order "valueList"`);
    }
  }

  const path = [b(3), b(251), b(5), encPathInt(relId)];
  const def = kvOf(ctx, path, cachedNode(ctx, 3, 251, 5)?.child(relId), 2);
  if (!def || def[0] !== 4 || def.length < 22) {
    ctx.fail('unsupported', 'relationship-definition-unrecognised', `relationship ${relId} has no definition in a form schema.ts reads`);
  }
  const bit = op.side === 'left' ? 0x80 : 0x40;
  const sorted = (def[def.length - 1] & bit) !== 0;
  if (op.sort.length === 0 && !sorted) {
    pushResult(ctx, { op: 'set_relationship_sort', id: relId, relationshipId: relId, side: op.side, sorted: false, changed: false });
    return;
  }

  // Parse existing kv[2]: leftRef(5B) | rightRef(5B) | rightCount(4B) | rightEntries... | leftCount(4B) | leftEntries... | tail(4B)
  // Verified byte-for-byte against FileMaker Server 21.1.1 sorted relationship (Testify_PWFM Rel 2, 46 bytes):
  //   each entry (24B for 1-byte field/vl ids) = 04 <toRef(4B)> | <fieldSerLen(1B)> <S(fieldId)> | <order(2B): 1=asc, 2=desc, 3=vl> | <vlSerLen(1B)> <S(vlId)> | 02 01 00 | 00 01 00 00 00 00 00 00
  const readSortEntries = (buf: Buffer, offset: number): { count: number; raw: Buffer; next: number } => {
    if (offset + 4 > buf.length) ctx.fail('unsupported', 'relationship-definition-unrecognised', `relationship ${relId} sort header truncated`);
    const count = buf.readUInt32BE(offset);
    let pos = offset + 4;
    for (let i = 0; i < count; i++) {
      if (pos + 6 > buf.length || buf[pos] !== 4) ctx.fail('unsupported', 'relationship-definition-unrecognised', `relationship ${relId} sort entry ${i} unrecognised`);
      pos += 1 + 1 + buf[pos + 1]; // 04 + len + toSeg
      if (pos + 1 > buf.length) ctx.fail('unsupported', 'relationship-definition-unrecognised', `relationship ${relId} sort entry ${i} field truncated`);
      pos += 1 + buf[pos]; // fieldSerLen + S(fieldId)
      pos += 2; // order (u16)
      if (pos + 1 > buf.length) ctx.fail('unsupported', 'relationship-definition-unrecognised', `relationship ${relId} sort entry ${i} vl truncated`);
      pos += 1 + buf[pos]; // vlSerLen + S(vlId)
      if (pos + 1 > buf.length) ctx.fail('unsupported', 'relationship-definition-unrecognised', `relationship ${relId} sort entry ${i} lang truncated`);
      pos += 1 + buf[pos]; // langSerLen + S(lang)
      pos += 8; // trailing 00 01 00 00 00 00 00 00
    }
    return { count, raw: buf.subarray(offset + 4, pos), next: pos };
  };

  const defBuf = Buffer.from(def);
  const header = defBuf.subarray(0, 10);
  const rightSide = readSortEntries(defBuf, 10);
  const leftSide = readSortEntries(defBuf, rightSide.next);
  if (leftSide.next + 4 !== defBuf.length) {
    ctx.fail('unsupported', 'relationship-definition-unrecognised', `relationship ${relId} tail length unexpected`);
  }
  const tail = Buffer.from(defBuf.subarray(leftSide.next));

  const sideToRef = op.side === 'left' ? header.subarray(0, 5) : header.subarray(5, 10);
  const encodeEntries = (): Buffer => {
    const parts: Buffer[] = [];
    for (const s of op.sort) {
      const fid = ctx.resolveId(s.fieldId, 'sort.fieldId');
      const fSer = encodeSerialKey(fid);
      const orderCode = s.order === 'asc' ? 1 : s.order === 'desc' ? 2 : 3;
      const vlSer = s.order === 'valueList' ? encodeSerialKey(ctx.resolveId(s.valueListId!, 'sort.valueListId')) : Buffer.of(1, 0);
      parts.push(
        sideToRef,
        Buffer.of(fSer.length),
        fSer,
        Buffer.of(0, orderCode),
        Buffer.of(vlSer.length),
        vlSer,
        Buffer.of(2, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0),
      );
    }
    return Buffer.concat(parts);
  };

  const u32 = (n: number) => { const out = Buffer.alloc(4); out.writeUInt32BE(n, 0); return out; };
  const newRightCount = op.side === 'right' ? op.sort.length : rightSide.count;
  const newRightRaw = op.side === 'right' ? encodeEntries() : rightSide.raw;
  const newLeftCount = op.side === 'left' ? op.sort.length : leftSide.count;
  const newLeftRaw = op.side === 'left' ? encodeEntries() : leftSide.raw;

  if (op.sort.length > 0) tail[tail.length - 1] |= bit;
  else tail[tail.length - 1] &= ~bit;

  const nextK2 = Buffer.concat([header, u32(newRightCount), newRightRaw, u32(newLeftCount), newLeftRaw, tail]);
  rel.modCount += 1;
  ctx.edits.push(
    { op: 'put', path, key: { kind: 'kv', key: 2 }, data: nextK2 },
    { op: 'put', path, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(rel.modCount) },
    { op: 'put', path, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
  pushResult(ctx, {
    op: 'set_relationship_sort',
    id: relId,
    relationshipId: relId,
    side: op.side,
    sorted: op.sort.length > 0,
    count: op.sort.length,
    changed: true,
  });
}

registerDesignExtension('set_field_auto_enter_calc', handleSetFieldAutoEnterCalc);
registerDesignExtension('set_field_lookup', handleSetFieldLookup);
registerDesignExtension('set_field_validation_calc', handleSetFieldValidationCalc);
registerDesignExtension('set_relationship_sort', handleSetRelationshipSort);

// Kept exported for the coordinator's MCP / REST wiring and for evals.
export const DESIGN_SCHEMA_CALC_OPS = [
  'set_field_auto_enter_calc',
  'set_field_lookup',
  'set_field_validation_calc',
  'set_relationship_sort',
] as const;
