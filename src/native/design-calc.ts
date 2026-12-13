// Strict native FileMaker calculation compiler (k5 source tokens + k6 executable Polish bytecode)
// and `set_field_calculation` design operation (WO-4 / R7 / C3).
//
// Supported AST subset (whitelisted after parsing via vendor/fmp12-calc/src/parser.ts):
//   - String literals (SCSU default window, <= 228 bytes)
//   - Non-negative integer literals (0..999,999,999)
//   - Local field references (Field or ContextTO::Field, repetition 1)
//   - Unary functions: Upper(x), Lower(x), Trim(x), Length(x)
//   - Binary operators: &, +, -, *, =
//   - Parenthesized subexpressions
// Any other AST node, function (e.g. ExecuteSQL), cross-table ref, or self-reference cycle is refused cleanly.

import { parse, type Node as AstNode } from '../../vendor/fmp12-calc/src/parser.ts';
import { decodeCalc } from '../../vendor/fmp12-reader/src/calc.ts';
import { catalogCollationWeights, encodeToRef, type CatalogEdit } from './catalog-chunks.ts';
import { encodeSerialKey, encodeText, MAX_INLINE_VALUE } from './encode.ts';
import {
  randomUuid16,
  registerDesignExtension,
  u32be,
  type DesignExtensionOperation,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import { encPathInt } from './split.ts';

const UNARY_FN_OPCODES: Record<string, number> = {
  length: 0x52,
  lower: 0x54,
  upper: 0x55,
  trim: 0x64,
};

const BINARY_OP_OPCODES: Record<string, number> = {
  '+': 0x25,
  '-': 0x26,
  '*': 0x27,
  '=': 0x44,
  '&': 0x50,
};

export interface CalcCompileContext {
  readonly contextOccurrenceId?: number;
  readonly contextOccurrenceName?: string;
  /** Local fields on the context base table: lower-cased field name -> field id. */
  readonly localFields?: ReadonlyMap<string, { readonly id: number; readonly name: string; readonly kind: string; readonly type: string }>;
  /** Optional target field id to reject direct self-reference cycles. */
  readonly targetFieldId?: number;
}

export interface CompiledCalc {
  readonly k4: Buffer;
  readonly k5: Buffer;
  readonly k6: Buffer;
  readonly referencedFieldIds: readonly number[];
}

export class CalcCompileError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function encodeStringToken(value: string): Buffer {
  const encoded = encodeText(value);
  if (encoded.length > MAX_INLINE_VALUE) {
    throw new CalcCompileError('unsupported-calc-string-length', `string literal exceeds ${MAX_INLINE_VALUE} bytes`);
  }
  const lenBytes =
    encoded.length < 128
      ? Buffer.of(encoded.length)
      : Buffer.of(0x80 | ((encoded.length >> 8) & 0x7f), encoded.length & 0xff);
  return Buffer.concat([Buffer.of(0x13), lenBytes, encoded, Buffer.of(0x00)]);
}

function encodeNonNegIntToken(n: number, forK6: boolean): Buffer {
  if (!Number.isInteger(n) || n < 0 || n > 999_999_999) {
    throw new CalcCompileError('unsupported-calc-number', `only non-negative integers 0..999999999 are supported (got ${n})`);
  }
  // Observed FileMaker number token format (matches 1 -> 10 02 00 01 00 10 00000001 00000000 00000000 [0020],
  // 42 -> ... 0000002a ...). k5 appends 2-byte trailer 00 20; k6 omits the trailer.
  const base = Buffer.alloc(forK6 ? 18 : 20);
  base[0] = 0x10;
  base[1] = 0x02; // positive
  base.writeUInt16BE(1, 2); // 1 integer limb
  base[4] = 0x00;
  base[5] = 0x10;
  base.writeUInt32BE(n >>> 0, 6);
  // Fractional limbs at 10..17 remain 0
  if (!forK6) {
    base[18] = 0x00;
    base[19] = 0x20;
  }
  return base;
}

function encodeFieldRefToken(occurrenceId: number, fieldId: number, qualified: boolean): Buffer {
  const toRef = encodeToRef(occurrenceId);
  const fSer = encodeSerialKey(fieldId);
  const flags = qualified ? 0x04 : 0x00;
  return Buffer.concat([Buffer.of(0x16, flags, 0x04), toRef, Buffer.of(0x02), fSer, Buffer.of(0x00, 0x01)]);
}

/**
 * Compiles a calculation formula string in the whitelisted AST subset into native FileMaker
 * `k4` (context TO ref), `k5` (source token stream), and `k6` (prefix Polish executable bytecode),
 * then verifies round-trip decoding via `vendor/fmp12-reader/src/calc.ts`.
 */
export function compileCalcFormula(formula: string, ctx: CalcCompileContext): CompiledCalc {
  if (typeof formula !== 'string' || formula.trim().length === 0 || formula.length > 512) {
    throw new CalcCompileError('invalid-calculation', 'calculation formula must be a non-empty string (<= 512 chars)');
  }

  let ast: AstNode;
  try {
    const fieldNames = ctx.localFields ? [...ctx.localFields.values()].map((f) => f.name) : [];
    const occurrences: [string, string[]][] =
      ctx.contextOccurrenceName && fieldNames.length > 0 ? [[ctx.contextOccurrenceName, fieldNames]] : [];
    ast = parse(formula, { fields: fieldNames, occurrences });
  } catch (err) {
    throw new CalcCompileError('invalid-calculation-syntax', err instanceof Error ? err.message : 'formula parse failed');
  }

  const referenced = new Set<number>();

  const emitK5 = (node: AstNode): Buffer => {
    switch (node.k) {
      case 'str':
        return encodeStringToken(node.value);
      case 'num': {
        const val = node.exact !== undefined ? Number(node.exact) : node.value;
        return encodeNonNegIntToken(val, false);
      }
      case 'field': {
        if (node.rep !== undefined) {
          throw new CalcCompileError('unsupported-calc-repetition', 'field repetitions in calculations are not supported');
        }
        if (ctx.contextOccurrenceId === undefined || !ctx.localFields) {
          throw new CalcCompileError('unsupported-calc-field-without-context', 'field reference requires a table occurrence context');
        }
        const qualified = node.occurrence !== undefined;
        if (qualified && node.occurrence!.toLowerCase() !== (ctx.contextOccurrenceName ?? '').toLowerCase()) {
          throw new CalcCompileError(
            'unsupported-related-calc-field',
            `cross-table field reference "${node.occurrence}::${node.name}" is not supported in C3`,
          );
        }
        const f = ctx.localFields.get(node.name.toLowerCase());
        if (!f) {
          throw new CalcCompileError('unknown-calc-field', `field "${node.name}" does not exist in context table`);
        }
        if (ctx.targetFieldId !== undefined && f.id === ctx.targetFieldId) {
          throw new CalcCompileError('calc-cycle', `calculation field cannot reference itself ("${f.name}")`);
        }
        if (f.kind !== 'normal' || (f.type !== 'text' && f.type !== 'number')) {
          throw new CalcCompileError('unsupported-calc-field-ref', `referencing ${f.kind}/${f.type} field "${f.name}" is not supported`);
        }
        referenced.add(f.id);
        return encodeFieldRefToken(ctx.contextOccurrenceId, f.id, qualified);
      }
      case 'call': {
        const op = UNARY_FN_OPCODES[node.name.toLowerCase()];
        if (op === undefined) {
          throw new CalcCompileError('unsupported-calc-function', `function "${node.name}" is not supported in C3`);
        }
        if (node.args.length !== 1) {
          throw new CalcCompileError('invalid-calc-arity', `function "${node.name}" expects exactly 1 argument`);
        }
        return Buffer.concat([Buffer.of(op, 0x04), emitK5(node.args[0]), Buffer.of(0x05)]);
      }
      case 'bin': {
        const op = BINARY_OP_OPCODES[node.op];
        if (op === undefined) {
          throw new CalcCompileError('unsupported-calc-operator', `operator "${node.op}" is not supported in C3`);
        }
        const left = node.a.k === 'bin' ? Buffer.concat([Buffer.of(0x04), emitK5(node.a), Buffer.of(0x05)]) : emitK5(node.a);
        const right = node.b.k === 'bin' ? Buffer.concat([Buffer.of(0x04), emitK5(node.b), Buffer.of(0x05)]) : emitK5(node.b);
        return Buffer.concat([left, Buffer.of(op), right]);
      }
      default:
        throw new CalcCompileError('unsupported-calc-node', `calculation expression kind "${node.k}" is not supported in C3`);
    }
  };

  const emitK6 = (node: AstNode): Buffer => {
    switch (node.k) {
      case 'str':
        return encodeStringToken(node.value);
      case 'num': {
        const val = node.exact !== undefined ? Number(node.exact) : node.value;
        return encodeNonNegIntToken(val, true);
      }
      case 'field': {
        const qualified = node.occurrence !== undefined;
        const f = ctx.localFields!.get(node.name.toLowerCase())!;
        return encodeFieldRefToken(ctx.contextOccurrenceId!, f.id, qualified);
      }
      case 'call': {
        const op = UNARY_FN_OPCODES[node.name.toLowerCase()]!;
        return Buffer.concat([Buffer.of(op), emitK6(node.args[0])]);
      }
      case 'bin': {
        const op = BINARY_OP_OPCODES[node.op]!;
        // FileMaker executable k6 uses prefix (Polish) notation: <op> <lhs> <rhs>
        return Buffer.concat([Buffer.of(op), emitK6(node.a), emitK6(node.b)]);
      }
      default:
        throw new CalcCompileError('unsupported-calc-node', `calculation expression kind "${node.k}" is not supported in C3`);
    }
  };

  const k5 = emitK5(ast);
  const k6 = emitK6(ast);
  const k4 = ctx.contextOccurrenceId !== undefined ? encodeToRef(ctx.contextOccurrenceId) : Buffer.of(0x01, 0x00);

  // Round-trip check through vendor/fmp12-reader's own calc decoder
  const fieldNameMap = new Map<number, string>();
  if (ctx.localFields) {
    for (const f of ctx.localFields.values()) fieldNameMap.set(f.id, f.name);
  }
  const decoded = decodeCalc(k5, (_toId, fid) => fieldNameMap.get(fid) ?? `F${fid}`);
  if (!decoded || decoded.text.trim().length === 0 || decoded.undecoded?.length) {
    throw new CalcCompileError('calc-roundtrip-failed', 'compiled calculation failed native token round-trip verification');
  }

  return {
    k4,
    k5,
    k6,
    referencedFieldIds: [...referenced],
  };
}

export interface SetFieldCalculationOperation extends DesignExtensionOperation {
  readonly op: 'set_field_calculation';
  readonly handle?: string;
  readonly tableId: IdOrHandle;
  /** Provide fieldId to update an existing unstored calculation field, or name to create a new one. */
  readonly fieldId?: IdOrHandle;
  readonly name?: string;
  readonly resultType?: 'text' | 'number';
  readonly contextOccurrenceId?: IdOrHandle;
  readonly formula: string;
  readonly stored?: boolean;
}

function handleSetFieldCalculation(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as SetFieldCalculationOperation;
  if (op.stored === true) {
    ctx.fail('unsupported', 'unsupported-stored-calculation', 'stored calculation fields are not supported in C3 (use stored: false)');
  }
  const tableId = ctx.resolveId(op.tableId, 'tableId');
  const table = ctx.tables.get(tableId);
  if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tableId} does not exist`);

  // Resolve context TO (explicit or first TO pointing at tableId)
  let contextOccId: number;
  if (op.contextOccurrenceId !== undefined) {
    contextOccId = ctx.resolveId(op.contextOccurrenceId, 'contextOccurrenceId');
  } else {
    const found = [...ctx.occurrences.values()].find((o) => o.tableId === tableId);
    if (!found) ctx.fail('validation-error', 'missing-context-occurrence', `no table occurrence found for table "${table.name}"`);
    contextOccId = found.id;
  }
  const contextOcc = ctx.occurrences.get(contextOccId);
  if (!contextOcc) ctx.fail('validation-error', 'unknown-occurrence', `context occurrence ${contextOccId} does not exist`);
  if (contextOcc.tableId !== tableId) {
    ctx.fail('validation-error', 'context-occurrence-mismatch', `occurrence "${contextOcc.name}" does not belong to table "${table.name}"`);
  }

  const localFields = new Map<string, { id: number; name: string; kind: string; type: string }>();
  for (const f of table.fields.values()) {
    localFields.set(f.name.toLowerCase(), { id: f.id, name: f.name, kind: f.kind, type: f.type });
  }

  const isUpdate = op.fieldId !== undefined;
  let fieldId: number;
  let fieldName: string;
  let resultType: 'text' | 'number';

  if (isUpdate) {
    fieldId = ctx.resolveId(op.fieldId!, 'fieldId');
    const existing = table.fields.get(fieldId);
    if (!existing) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist on table "${table.name}"`);
    if (existing.kind !== 'calculation') {
      ctx.fail('unsupported', 'cannot-convert-normal-to-calc', `field "${existing.name}" is not a calculation field`);
    }
    if ((existing.k2[9] & 0x02) === 0) {
      ctx.fail('unsupported', 'unsupported-stored-calculation', `field "${existing.name}" is a stored calculation and cannot be updated in C3`);
    }
    fieldName = existing.name;
    if (existing.type !== 'text' && existing.type !== 'number') {
      ctx.fail('unsupported', 'unsupported-calc-result-type', `existing calculation result type "${existing.type}" is not supported in C3`);
    }
    const existingType = existing.type as 'text' | 'number';
    resultType = (op.resultType ?? existingType) as 'text' | 'number';
    if (resultType !== 'text' && resultType !== 'number') {
      ctx.fail('unsupported', 'unsupported-calc-result-type', `calculation result type "${String(resultType)}" is not supported`);
    }
    if (resultType !== existingType) {
      ctx.fail(
        'unsupported',
        'unsupported-calc-result-type-change',
        `changing calculation field "${existing.name}" result type from ${existingType} to ${resultType} is not supported in C3`,
      );
    }
  } else {
    if (typeof op.name !== 'string' || op.name.trim().length === 0 || op.name.length > 64 || op.name.trim() !== op.name) {
      ctx.fail('validation-error', 'invalid-field-name', 'calculation field name must be 1..64 trimmed characters');
    }
    fieldName = op.name;
    for (const f of table.fields.values()) {
      if (f.name.toLowerCase() === fieldName.toLowerCase()) {
        ctx.fail('conflict', 'duplicate-field-name', `field "${fieldName}" already exists on table "${table.name}"`);
      }
    }
    resultType = (op.resultType ?? 'text') as 'text' | 'number';
    if (resultType !== 'text' && resultType !== 'number') {
      ctx.fail('unsupported', 'unsupported-calc-result-type', `calculation result type "${String(resultType)}" is not supported`);
    }
    // Validate name collation weights
    try {
      encodeText(fieldName);
      catalogCollationWeights(fieldName);
    } catch (err) {
      ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : 'unsupported field name');
    }
    fieldId = ++table.maxFieldId;
    table.fieldCount += 1;
  }

  let compiled: CompiledCalc;
  try {
    compiled = compileCalcFormula(op.formula, {
      contextOccurrenceId: contextOccId,
      contextOccurrenceName: contextOcc.name,
      localFields,
      targetFieldId: fieldId,
    });
  } catch (err) {
    if (err instanceof CalcCompileError) {
      const cat = err.code.startsWith('invalid-') || err.code === 'unknown-calc-field' ? 'validation-error' : 'unsupported';
      ctx.fail(cat, err.code, err.message);
    }
    throw err;
  }

  ctx.registerHandle(op.handle, fieldId);

  const T = encPathInt(tableId);
  const F = encPathInt(fieldId);
  const SF = encodeSerialKey(fieldId);
  const k2 = Buffer.alloc(26);
  k2[0] = 2; // calculation
  k2[1] = resultType === 'number' ? 2 : 1;
  k2[7] = 0x15; // English
  k2[8] = 0x00;
  k2[9] = compiled.referencedFieldIds.length === 0 ? 0x0a : 0x02; // unstored (+0x08 when constant/no-deps, observed in NumLit)
  k2.writeUInt32BE(1, 16);
  k2.writeUInt16BE(1, 24);

  table.fieldCatalogModCount += 1;
  const edits: CatalogEdit[] = ctx.edits;

  if (!isUpdate) {
    const cw = catalogCollationWeights(fieldName);
    const typeTag = resultType === 'number' ? 0x08 : 0x04;
    edits.push(
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(table.maxFieldId) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 4 }, data: u32be(table.fieldCount) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(table.fieldCatalogModCount) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
      {
        op: 'put',
        path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(1)],
        key: { kind: 'kvlong', key: Buffer.concat([cw, Buffer.of(0, 0, 0)]) },
        data: SF,
      },
      {
        op: 'put',
        path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(3)],
        key: { kind: 'kvlong', key: u32be(fieldId) },
        data: SF,
      },
      {
        op: 'put',
        path: [T, Buffer.of(3), Buffer.of(1), Buffer.of(6)],
        key: { kind: 'kvlong', key: Buffer.concat([Buffer.of(2, typeTag), cw, Buffer.of(0, 0)]) },
        data: SF,
      },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 2 }, data: k2 },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 16 }, data: encodeText(fieldName) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 216 }, data: randomUuid16() },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 217 }, data: randomUuid16() },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 251 }, data: encodeSerialKey(1) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
    );
    table.fields.set(fieldId, { id: fieldId, name: fieldName, kind: 'calculation', type: resultType, k2, index: 'none' });
  } else {
    edits.push(
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 2 }, data: k2 },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F], key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
      { op: 'put', path: [T, Buffer.of(3), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(table.fieldCatalogModCount) },
    );
    const existing = table.fields.get(fieldId)!;
    existing.k2 = k2;
    existing.type = resultType;
  }

  // Formula child node [T, 3, 5, F, 5]: k4 (context TO ref), k5 (source tokens), k6 (executable Polish bytecode)
  edits.push(
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F, Buffer.of(5)], key: { kind: 'kv', key: 4 }, data: compiled.k4 },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F, Buffer.of(5)], key: { kind: 'kv', key: 5 }, data: compiled.k5 },
    { op: 'put', path: [T, Buffer.of(3), Buffer.of(5), F, Buffer.of(5)], key: { kind: 'kv', key: 6 }, data: compiled.k6 },
  );

  ctx.results.push({
    op: 'set_field_calculation',
    ...(op.handle ? { handle: op.handle } : {}),
    id: fieldId,
    tableId,
    fieldId,
    name: fieldName,
  });
}

registerDesignExtension('set_field_calculation', handleSetFieldCalculation);
