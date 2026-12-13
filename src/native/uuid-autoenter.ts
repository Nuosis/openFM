import { randomUUID } from 'node:crypto';
import { types as utilTypes } from 'node:util';
import { pathInt } from '../../vendor/fmp12-reader/src/chunks.ts';
import { FmpDatabase, bufferSource, encryptionInfo } from '../../vendor/fmp12-reader/src/index.ts';
import { assertPlainFmp12 } from './blocks.ts';
import { valueIndexKey } from './indexes.ts';
import { Cancelled, type Cancellation } from './types.ts';
import { semanticIndex } from './validate.ts';
import { buildWriteCatalog, type WriteCatalogField } from './write-catalog.ts';

export type UuidAutoEnterFailureCode =
  | 'invalid-input'
  | 'invalid-source'
  | 'table-not-found'
  | 'field-not-found'
  | 'field-catalog-mismatch'
  | 'incomplete-field-options'
  | 'unsupported-field-shape'
  | 'field-not-protected'
  | 'unsupported-autoenter-options'
  | 'unsupported-autoenter-formula'
  | 'unsupported-validation-signature'
  | 'missing-value-index-declaration'
  | 'unsupported-index-language'
  | 'value-index-absent'
  | 'index-malformed'
  | 'index-mismatch'
  | 'duplicate-or-non-singleton-index-key'
  | 'duplicate-or-invalid-record-id'
  | 'missing-existing-value'
  | 'repeated-existing-value'
  | 'unsupported-existing-value'
  | 'duplicate-existing-key'
  | 'index-count-mismatch'
  | 'index-posting-mismatch'
  | 'generated-uuid-invalid'
  | 'generated-uuid-collision'
  | 'native-read-failed';

export interface UuidAutoEnterPlanSuccess {
  readonly ok: true;
  readonly fieldId: number;
  readonly value: string;
  readonly comparedRecords: number;
}

export interface UuidAutoEnterPlanFailure {
  readonly ok: false;
  readonly code: UuidAutoEnterFailureCode;
}

export type UuidAutoEnterPlanResult = UuidAutoEnterPlanSuccess | UuidAutoEnterPlanFailure;

const MAX_PATH_INT = 0x4080 + (1 << 21);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const UPPERCASE_UUID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const MULTILINE_RE = /[\r\n]/;

function fail(code: UuidAutoEnterFailureCode): UuidAutoEnterPlanFailure {
  return Object.freeze({ ok: false as const, code });
}

function isPlainObject(v: unknown): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !utilTypes.isProxy(v);
}

function isPlainArray(v: unknown): boolean {
  return Array.isArray(v) && !utilTypes.isProxy(v);
}

function isCanonicalPathIntBytes(d: Uint8Array): boolean {
  if (d.length === 1) return (d[0] & 0x80) === 0;
  if (d.length === 2) return (d[0] & 0xc0) === 0x80;
  if (d.length === 3) return (d[0] & 0xe0) === 0xc0;
  return false;
}

function hasAnySetBit(d: Uint8Array): boolean {
  for (let i = 0; i < d.length; i++) {
    if (d[i] !== 0) return true;
  }
  return false;
}

function validateFieldCatalog(tableId: number, field: WriteCatalogField): UuidAutoEnterFailureCode | undefined {
  if (!isPlainObject(field)) return 'invalid-input';
  if (
    typeof field.id !== 'number' ||
    !Number.isSafeInteger(field.id) ||
    field.id <= 0 ||
    field.id >= 128 ||
    field.tableId !== tableId
  ) {
    return 'invalid-input';
  }
  if (!isPlainArray(field.issues) || field.issues.length > 0) {
    return 'incomplete-field-options';
  }
  if (typeof field.defLength !== 'number' || !Number.isSafeInteger(field.defLength) || field.defLength < 26) {
    return 'incomplete-field-options';
  }
  if (
    field.kind !== 'normal' ||
    field.type !== 'text' ||
    field.global !== false ||
    field.unstored !== false ||
    field.repetitions !== 1
  ) {
    return 'unsupported-field-shape';
  }

  const ae = field.autoEnter;
  if (!isPlainObject(ae)) return 'incomplete-field-options';
  if (ae.prohibitModification !== true) return 'field-not-protected';
  if (
    ae.rawByte10 !== 0x01 ||
    ae.rawByte11 !== 0x88 ||
    ae.hasCalculation !== true ||
    ae.replaceExisting !== true ||
    ae.evaluateWhenEmpty !== false ||
    field.hasRawChild5 !== true ||
    ae.hasValue !== false ||
    ae.valueUnknown !== false ||
    ae.hasSerial !== false ||
    ae.serialNextPresent !== false ||
    ae.serialNextLongOrSegment !== false ||
    ae.hasData !== false ||
    ae.dataRawPresent !== false ||
    ae.hasLookupBit !== false ||
    ae.lookupActive !== false ||
    ae.lookupUndecodable !== false ||
    ae.hasUnknownBit40 !== false
  ) {
    return 'unsupported-autoenter-options';
  }

  const calc = field.calculation;
  if (!calc || !isPlainObject(calc) || calc.ok !== true) return 'unsupported-autoenter-formula';
  if (
    calc.contextTableId !== tableId ||
    !isPlainObject(calc.ast) ||
    calc.ast.k !== 'get' ||
    calc.ast.param !== 'UUID' ||
    !isPlainArray(calc.getParams) ||
    calc.getParams.length !== 1 ||
    calc.getParams[0] !== 'UUID' ||
    !isPlainArray(calc.refs) ||
    calc.refs.length !== 0 ||
    !isPlainArray(calc.calls) ||
    calc.calls.length !== 0 ||
    calc.hasDynamicOrExternalCall !== false ||
    calc.hasVariables !== false ||
    calc.hasLet !== false ||
    calc.unresolvedRefs !== false ||
    calc.hasExternalRef !== false ||
    (calc.siblingK6 !== 'absent' && calc.siblingK6 !== 'consistent')
  ) {
    return 'unsupported-autoenter-formula';
  }

  const v = field.validation;
  if (!isPlainObject(v)) return 'incomplete-field-options';
  if (
    v.anyFlag !== true ||
    v.rawByte14 !== 0 ||
    v.rawByte15 !== 0x1c ||
    v.strict !== true ||
    v.notEmpty !== true ||
    v.unique !== true ||
    v.always !== false ||
    v.valueList !== false ||
    v.maxLength !== false ||
    v.unknownV1Bit08 !== false ||
    v.strictType !== undefined ||
    v.multipleStrictTypes !== false ||
    v.messageCalculation !== false ||
    v.calculationBits !== 0 ||
    v.hasCalculation !== false ||
    v.hasRawChild25 !== false ||
    v.existing !== false ||
    v.range !== false ||
    v.hasMessage !== false ||
    field.validationCalculation !== undefined
  ) {
    return 'unsupported-validation-signature';
  }

  const idx = field.index;
  if (!isPlainObject(idx)) return 'incomplete-field-options';
  if (idx.value !== true) return 'missing-value-index-declaration';
  if (typeof idx.word !== 'boolean') return 'incomplete-field-options';
  if (idx.languageId !== 0 && idx.languageId !== 21) return 'unsupported-index-language';

  return undefined;
}

function fieldsMatchAuthoritative(supplied: WriteCatalogField, auth: WriteCatalogField): boolean {
  if (
    supplied.id !== auth.id ||
    supplied.tableId !== auth.tableId ||
    supplied.name !== auth.name ||
    supplied.kind !== auth.kind ||
    supplied.type !== auth.type ||
    supplied.defLength !== auth.defLength ||
    supplied.global !== auth.global ||
    supplied.unstored !== auth.unstored ||
    supplied.repetitions !== auth.repetitions ||
    supplied.hasRawChild5 !== auth.hasRawChild5 ||
    supplied.issues.length !== auth.issues.length
  ) {
    return false;
  }

  const si = supplied.index;
  const ai = auth.index;
  if (
    si.value !== ai.value ||
    si.word !== ai.word ||
    si.noAutoIndex !== ai.noAutoIndex ||
    si.languageId !== ai.languageId ||
    si.language !== ai.language
  ) {
    return false;
  }

  const sae = supplied.autoEnter;
  const aae = auth.autoEnter;
  if (
    sae.rawByte10 !== aae.rawByte10 ||
    sae.rawByte11 !== aae.rawByte11 ||
    sae.prohibitModification !== aae.prohibitModification ||
    sae.hasValue !== aae.hasValue ||
    sae.valueUnknown !== aae.valueUnknown ||
    sae.hasSerial !== aae.hasSerial ||
    sae.serialNextPresent !== aae.serialNextPresent ||
    sae.serialNextLongOrSegment !== aae.serialNextLongOrSegment ||
    sae.hasData !== aae.hasData ||
    sae.dataRawPresent !== aae.dataRawPresent ||
    sae.hasCalculation !== aae.hasCalculation ||
    sae.hasLookupBit !== aae.hasLookupBit ||
    sae.lookupActive !== aae.lookupActive ||
    sae.lookupUndecodable !== aae.lookupUndecodable ||
    sae.evaluateWhenEmpty !== aae.evaluateWhenEmpty ||
    sae.hasUnknownBit40 !== aae.hasUnknownBit40 ||
    sae.replaceExisting !== aae.replaceExisting
  ) {
    return false;
  }

  const sv = supplied.validation;
  const av = auth.validation;
  if (
    sv.rawByte14 !== av.rawByte14 ||
    sv.rawByte15 !== av.rawByte15 ||
    sv.anyFlag !== av.anyFlag ||
    sv.valueList !== av.valueList ||
    sv.maxLength !== av.maxLength ||
    sv.always !== av.always ||
    sv.unknownV1Bit08 !== av.unknownV1Bit08 ||
    sv.strictType !== av.strictType ||
    sv.multipleStrictTypes !== av.multipleStrictTypes ||
    sv.messageCalculation !== av.messageCalculation ||
    sv.calculationBits !== av.calculationBits ||
    sv.hasCalculation !== av.hasCalculation ||
    sv.hasRawChild25 !== av.hasRawChild25 ||
    sv.strict !== av.strict ||
    sv.notEmpty !== av.notEmpty ||
    sv.unique !== av.unique ||
    sv.existing !== av.existing ||
    sv.range !== av.range ||
    sv.hasMessage !== av.hasMessage ||
    (supplied.validationCalculation === undefined) !== (auth.validationCalculation === undefined)
  ) {
    return false;
  }

  const sc = supplied.calculation;
  const ac = auth.calculation;
  if (!sc || !ac || !sc.ok || !ac.ok) return false;
  if (sc.ast.k !== 'get' || ac.ast.k !== 'get' || sc.ast.param !== ac.ast.param) return false;
  if (
    sc.contextOccurrenceId !== ac.contextOccurrenceId ||
    sc.contextTableId !== ac.contextTableId ||
    sc.text !== ac.text ||
    sc.siblingK6 !== ac.siblingK6 ||
    sc.k5Sha256 !== ac.k5Sha256 ||
    sc.k6Sha256 !== ac.k6Sha256 ||
    sc.refs.length !== ac.refs.length ||
    sc.calls.length !== ac.calls.length ||
    sc.getParams.length !== ac.getParams.length ||
    sc.getParams[0] !== ac.getParams[0] ||
    sc.hasDynamicOrExternalCall !== ac.hasDynamicOrExternalCall ||
    sc.hasVariables !== ac.hasVariables ||
    sc.hasLet !== ac.hasLet ||
    sc.unresolvedRefs !== ac.unresolvedRefs ||
    sc.hasExternalRef !== ac.hasExternalRef
  ) {
    return false;
  }

  return true;
}

export function planUuidAutoEnter(
  source: Buffer,
  tableId: number,
  field: WriteCatalogField,
  cancel: Cancellation,
): UuidAutoEnterPlanResult {
  if (!isPlainObject(cancel) || typeof cancel.check !== 'function') {
    return fail('invalid-input');
  }
  let cancelled = false;
  let cancelError: unknown;
  const checkCancel = (): void => {
    try {
      cancel.check();
    } catch (err) {
      cancelled = true;
      cancelError = err;
      throw err;
    }
  };
  checkCancel();

  if (!Buffer.isBuffer(source) || utilTypes.isProxy(source)) {
    return fail('invalid-input');
  }
  if (typeof tableId !== 'number' || !Number.isSafeInteger(tableId) || tableId <= 0 || tableId >= MAX_PATH_INT) {
    return fail('invalid-input');
  }

  const fieldError = validateFieldCatalog(tableId, field);
  if (fieldError) return fail(fieldError);

  checkCancel();

  let db: FmpDatabase;
  try {
    if (encryptionInfo(source).encrypted) return fail('invalid-source');
    assertPlainFmp12(source);
    db = new FmpDatabase(bufferSource(source));
  } catch (err) {
    if (cancelled) throw cancelError;
    if (err instanceof Cancelled) throw err;
    return fail('invalid-source');
  }

  try {
    checkCancel();
    const catalog = buildWriteCatalog(db.file, db.schema);
    checkCancel();
    const authTable = catalog.tablesById.get(tableId);
    if (!authTable) return fail('table-not-found');
    const authField = authTable.fieldsById.get(field.id);
    if (!authField) return fail('field-not-found');

    if (!fieldsMatchAuthoritative(field, authField)) {
      return fail('field-catalog-mismatch');
    }
    const authError = validateFieldCatalog(tableId, authField);
    if (authError) return fail(authError);

    const fieldId = authField.id;
    const hasWordIndex = authField.index.word;

    checkCancel();

    let kv16Count = 0;
    let kv17Count = 0;
    let hasWordPosting = false;
    for (const { path, chunk } of db.file.chunks(undefined, [tableId, 1, fieldId])) {
      checkCancel();
      if (path.length === 3) {
        if (chunk.type !== 'kv' || chunk.wide || chunk.data.length !== 16 || (chunk.key !== 16 && chunk.key !== 17)) {
          return fail('index-malformed');
        }
        const d = Buffer.from(chunk.data);
        if (d.readBigUInt64BE(0) > MAX_SAFE_BIGINT || d.readBigUInt64BE(8) > MAX_SAFE_BIGINT) {
          return fail('index-malformed');
        }
        if (chunk.key === 16) {
          kv16Count++;
          if (kv16Count > 1) return fail('index-malformed');
        } else {
          if (!hasWordIndex) return fail('index-mismatch');
          kv17Count++;
          if (kv17Count > 1) return fail('index-malformed');
        }
        continue;
      }
      if (path.length !== 5 || path[3].length !== 1 || path[4].length === 0) {
        return fail('index-malformed');
      }
      const kind = path[3][0];
      if (kind === 1) {
        if (!hasWordIndex) return fail('index-mismatch');
        hasWordPosting = true;
        continue;
      }
      if (kind !== 0) return fail('index-malformed');
      if (chunk.type === 'data') {
        if (!isCanonicalPathIntBytes(chunk.data)) return fail('index-malformed');
        const rid = pathInt(chunk.data);
        if (rid === undefined || !Number.isSafeInteger(rid) || rid <= 0) return fail('index-malformed');
      } else if (chunk.type === 'kv' || chunk.type === 'segment') {
        if (chunk.data.length === 0 || chunk.data.length % 4 !== 0 || !hasAnySetBit(chunk.data)) {
          return fail('index-malformed');
        }
      } else {
        return fail('index-malformed');
      }
    }

    if (kv16Count === 0) return fail('value-index-absent');
    if (hasWordIndex && kv17Count !== 1) return fail('index-mismatch');
    if (!hasWordIndex && (kv17Count > 0 || hasWordPosting)) return fail('index-mismatch');

    checkCancel();

    const sem = semanticIndex(source, tableId, fieldId);
    const kv16 = sem.get('kv16');
    if (!kv16 || kv16.length !== 2) return fail('value-index-absent');
    const [kv16Entries, kv16Distinct] = kv16;
    if (
      !Number.isSafeInteger(kv16Entries) ||
      kv16Entries < 0 ||
      !Number.isSafeInteger(kv16Distinct) ||
      kv16Distinct < 0
    ) {
      return fail('index-malformed');
    }

    const semValueEntries = new Map<string, number>();
    for (const [k, rids] of sem) {
      checkCancel();
      if (k === 'kv16') continue;
      if (k === 'kv17' || k.startsWith('1.')) {
        if (!hasWordIndex) return fail('index-mismatch');
        continue;
      }
      if (!k.startsWith('0.')) return fail('index-malformed');
      const keyHex = k.slice(2);
      if (keyHex.length === 0) return fail('index-malformed');
      if (keyHex === '01') return fail('missing-existing-value');
      if (rids.length === 0) return fail('index-malformed');
      if (rids.length !== 1) return fail('duplicate-or-non-singleton-index-key');
      const rid = rids[0];
      if (!Number.isSafeInteger(rid) || rid <= 0) return fail('index-malformed');
      semValueEntries.set(keyHex, rid);
    }

    if (kv16Entries !== semValueEntries.size || kv16Distinct !== semValueEntries.size) {
      return fail('index-count-mismatch');
    }

    const seenRids = new Set<number>();
    const seenKeys = new Map<string, number>();
    let comparedRecords = 0;

    for (const row of db.rawRecords(tableId)) {
      checkCancel();
      if (!Number.isSafeInteger(row.id) || row.id <= 0 || seenRids.has(row.id)) {
        return fail('duplicate-or-invalid-record-id');
      }
      seenRids.add(row.id);

      const reps = row.values.get(fieldId);
      if (!reps || reps.length === 0) return fail('missing-existing-value');
      if (reps.length !== 1) return fail('repeated-existing-value');

      const text = reps[0];
      if (typeof text !== 'string' || text.length === 0) return fail('missing-existing-value');
      if (MULTILINE_RE.test(text)) return fail('unsupported-existing-value');

      let keyHex: string;
      try {
        keyHex = valueIndexKey('text', text).toString('hex');
      } catch (err) {
        if (cancelled) throw cancelError;
        if (err instanceof Cancelled) throw err;
        return fail('unsupported-existing-value');
      }

      if (keyHex === '01') return fail('missing-existing-value');
      if (seenKeys.has(keyHex)) return fail('duplicate-existing-key');
      seenKeys.set(keyHex, row.id);
      comparedRecords++;
    }

    checkCancel();

    if (
      comparedRecords !== kv16Entries ||
      comparedRecords !== kv16Distinct ||
      comparedRecords !== semValueEntries.size
    ) {
      return fail('index-count-mismatch');
    }

    for (const [keyHex, rid] of seenKeys) {
      checkCancel();
      const indexedRid = semValueEntries.get(keyHex);
      if (indexedRid !== rid) return fail('index-posting-mismatch');
    }

    checkCancel();

    const value = randomUUID().toUpperCase();
    if (!UPPERCASE_UUID_RE.test(value)) return fail('generated-uuid-invalid');

    let generatedKeyHex: string;
    try {
      generatedKeyHex = valueIndexKey('text', value).toString('hex');
    } catch (err) {
      if (cancelled) throw cancelError;
      if (err instanceof Cancelled) throw err;
      return fail('generated-uuid-invalid');
    }

    if (seenKeys.has(generatedKeyHex) || semValueEntries.has(generatedKeyHex)) {
      return fail('generated-uuid-collision');
    }

    return Object.freeze({
      ok: true as const,
      fieldId,
      value,
      comparedRecords,
    });
  } catch (err) {
    if (cancelled) throw cancelError;
    if (err instanceof Cancelled) throw err;
    return fail('native-read-failed');
  }
}
