import { types as utilTypes } from 'node:util';
import { FmpDatabase, bufferSource, encryptionInfo } from '../../vendor/fmp12-reader/src/index.ts';
import { assertPlainFmp12 } from './blocks.ts';
import { Cancelled, type Cancellation } from './types.ts';
import {
  buildWriteCatalog,
  type WriteCatalog,
  type WriteCatalogField,
  type WriteCatalogTable,
} from './write-catalog.ts';

export type DeleteEffectsFailureCode =
  | 'invalid-input'
  | 'invalid-source'
  | 'incomplete-catalog-inventory'
  | 'unknown-table'
  | 'missing-local-occurrence'
  | 'incomplete-occurrence-inventory'
  | 'unresolved-or-external-occurrence'
  | 'incomplete-relationship-inventory'
  | 'unknown-relationship-options'
  | 'unresolved-relationship-endpoint'
  | 'unresolved-relationship-predicate'
  | 'relationship-cascade-delete'
  | 'relationship-cascade-create'
  | 'incomplete-table-inventory'
  | 'incomplete-field-inventory'
  | 'unsupported-field-kind'
  | 'unknown-autoenter-option'
  | 'unknown-validation-option'
  | 'unsupported-lookup'
  | 'unsupported-validation-calculation'
  | 'unsupported-summary-field'
  | 'unsupported-unstored-calculation'
  | 'unprovable-calculation-formula'
  | 'unsupported-formula-sibling'
  | 'calculation-context-mismatch'
  | 'unsupported-calculation-formula'
  | 'unsupported-calculation-shape'
  | 'unsupported-calculation-dependency'
  | 'unsupported-autoenter-option'
  | 'unprovable-autoenter-formula'
  | 'autoenter-context-mismatch'
  | 'unsupported-autoenter-formula'
  | 'native-read-failed';

export interface DeleteEffectsAllowed {
  readonly ok: true;
  readonly catalogDigest: string;
}

export interface DeleteEffectsRefused {
  readonly ok: false;
  readonly code: DeleteEffectsFailureCode;
}

export type DeleteEffectsResult = DeleteEffectsAllowed | DeleteEffectsRefused;

const MAX_PATH_INT = 0x4080 + (1 << 21);
const SHA256_RE = /^[0-9a-f]{64}$/;

function fail(code: DeleteEffectsFailureCode): DeleteEffectsRefused {
  return Object.freeze({ ok: false as const, code });
}

function isPlainObject(v: unknown): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !utilTypes.isProxy(v);
}

function checkStoredUpperField(
  wc: WriteCatalog,
  table: WriteCatalogTable,
  f: WriteCatalogField,
): DeleteEffectsFailureCode | undefined {
  if (f.unstored) return 'unsupported-unstored-calculation';
  if (f.global || f.repetitions !== 1 || f.type !== 'text' || f.id >= 128) {
    return 'unsupported-calculation-shape';
  }
  const formula = f.calculation;
  if (!formula || !formula.ok) return 'unprovable-calculation-formula';
  if (formula.siblingK6 !== 'absent' && formula.siblingK6 !== 'consistent') {
    return 'unsupported-formula-sibling';
  }
  const ctxOcc = wc.occurrencesById.get(formula.contextOccurrenceId);
  if (!ctxOcc || !ctxOcc.local || ctxOcc.baseTableId !== table.id || formula.contextTableId !== table.id) {
    return 'calculation-context-mismatch';
  }
  if (
    formula.unresolvedRefs ||
    formula.hasExternalRef ||
    formula.hasDynamicOrExternalCall ||
    formula.hasVariables ||
    formula.hasLet ||
    formula.getParams.length > 0
  ) {
    return 'unsupported-calculation-formula';
  }
  const ast = formula.ast;
  if (
    ast.k !== 'call' ||
    ast.name !== 'Upper' ||
    ast.args.length !== 1 ||
    ast.args[0].k !== 'field' ||
    formula.calls.length !== 1 ||
    formula.calls[0].toLowerCase() !== 'upper' ||
    formula.refs.length !== 1
  ) {
    return 'unsupported-calculation-formula';
  }
  const ref = formula.refs[0];
  if (
    !ref.sameOccurrence ||
    !ref.sameTable ||
    ref.tableId !== table.id ||
    ref.occurrenceId !== formula.contextOccurrenceId ||
    ref.fieldId === f.id ||
    ref.global ||
    ref.hasExplicitRep ||
    ref.repetitions !== 1 ||
    ref.type !== 'text' ||
    ref.kind !== 'normal' ||
    ref.unstored
  ) {
    return 'unsupported-calculation-dependency';
  }
  const srcField = table.fieldsById.get(ref.fieldId);
  if (
    !srcField ||
    srcField.kind !== 'normal' ||
    srcField.type !== 'text' ||
    srcField.global ||
    srcField.unstored ||
    srcField.repetitions !== 1
  ) {
    return 'unsupported-calculation-dependency';
  }
  return undefined;
}

function checkNormalField(
  wc: WriteCatalog,
  table: WriteCatalogTable,
  f: WriteCatalogField,
): DeleteEffectsFailureCode | undefined {
  const ae = f.autoEnter;
  if (
    ae.hasValue ||
    ae.valueUnknown ||
    ae.hasSerial ||
    ae.serialNextPresent ||
    ae.serialNextLongOrSegment ||
    ae.hasData ||
    ae.dataRawPresent ||
    ae.evaluateWhenEmpty
  ) {
    return 'unsupported-autoenter-option';
  }

  if (!ae.hasCalculation && !f.hasRawChild5) {
    if (ae.rawByte10 !== 0 || ae.rawByte11 !== 0 || ae.prohibitModification || ae.replaceExisting) {
      return 'unsupported-autoenter-option';
    }
    return undefined;
  }

  if (
    f.type !== 'text' ||
    f.global ||
    f.unstored ||
    f.repetitions !== 1 ||
    !ae.hasCalculation ||
    !f.hasRawChild5 ||
    !ae.prohibitModification ||
    ae.rawByte10 !== 0x01 ||
    !(
      (ae.rawByte11 === 0x88 && ae.replaceExisting) ||
      (ae.rawByte11 === 0x08 && !ae.replaceExisting)
    )
  ) {
    return 'unsupported-autoenter-option';
  }

  const formula = f.calculation;
  if (!formula || !formula.ok) return 'unprovable-autoenter-formula';
  if (formula.siblingK6 !== 'absent' && formula.siblingK6 !== 'consistent') {
    return 'unsupported-formula-sibling';
  }
  const ctxOcc = wc.occurrencesById.get(formula.contextOccurrenceId);
  if (!ctxOcc || !ctxOcc.local || ctxOcc.baseTableId !== table.id || formula.contextTableId !== table.id) {
    return 'autoenter-context-mismatch';
  }
  if (
    formula.ast.k !== 'get' ||
    formula.ast.param !== 'UUID' ||
    formula.getParams.length !== 1 ||
    formula.getParams[0] !== 'UUID' ||
    formula.refs.length !== 0 ||
    formula.calls.length !== 0 ||
    formula.hasDynamicOrExternalCall ||
    formula.hasVariables ||
    formula.hasLet ||
    formula.unresolvedRefs ||
    formula.hasExternalRef
  ) {
    return 'unsupported-autoenter-formula';
  }
  return undefined;
}

export function checkDeleteEffects(
  source: Buffer,
  tableId: number,
  cancel: Cancellation,
): DeleteEffectsResult {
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
    const wc = buildWriteCatalog(db.file, db.schema);
    checkCancel();

    if (wc.globalIssues.length > 0 || typeof wc.catalogDigest !== 'string' || !SHA256_RE.test(wc.catalogDigest)) {
      return fail('incomplete-catalog-inventory');
    }

    const targetTable = wc.tablesById.get(tableId);
    if (!targetTable) return fail('unknown-table');
    const targetOccIds = wc.occurrencesByTable.get(tableId);
    if (!targetOccIds || targetOccIds.length === 0) return fail('missing-local-occurrence');

    for (const occ of wc.occurrences) {
      checkCancel();
      if (occ.issues.length > 0) return fail('incomplete-occurrence-inventory');
      if (
        !occ.local ||
        occ.dataSourceId !== undefined ||
        occ.baseTableId === undefined ||
        !wc.tablesById.has(occ.baseTableId)
      ) {
        return fail('unresolved-or-external-occurrence');
      }
    }

    for (const rel of wc.relationships) {
      checkCancel();
      if (rel.issues.length > 0) return fail('incomplete-relationship-inventory');
      if (rel.unknownOptionBits !== 0) return fail('unknown-relationship-options');

      const leftOcc = rel.leftOccurrenceId !== undefined ? wc.occurrencesById.get(rel.leftOccurrenceId) : undefined;
      const rightOcc = rel.rightOccurrenceId !== undefined ? wc.occurrencesById.get(rel.rightOccurrenceId) : undefined;
      if (
        !leftOcc ||
        !rightOcc ||
        !leftOcc.local ||
        !rightOcc.local ||
        leftOcc.baseTableId === undefined ||
        rightOcc.baseTableId === undefined ||
        rel.leftTableId !== leftOcc.baseTableId ||
        rel.rightTableId !== rightOcc.baseTableId
      ) {
        return fail('unresolved-relationship-endpoint');
      }

      const leftTable = wc.tablesById.get(leftOcc.baseTableId);
      const rightTable = wc.tablesById.get(rightOcc.baseTableId);
      if (!leftTable || !rightTable) return fail('unresolved-relationship-endpoint');

      if (rel.predicates.length === 0) return fail('unresolved-relationship-predicate');
      for (const pred of rel.predicates) {
        checkCancel();
        if (
          !pred.valid ||
          !pred.operator ||
          pred.leftFieldId === undefined ||
          pred.rightFieldId === undefined ||
          !leftTable.fieldsById.has(pred.leftFieldId) ||
          !rightTable.fieldsById.has(pred.rightFieldId)
        ) {
          return fail('unresolved-relationship-predicate');
        }
      }

      if (rel.leftTableId === tableId || rel.rightTableId === tableId) {
        if (rel.leftDelete || rel.rightDelete) return fail('relationship-cascade-delete');
        if (rel.leftCreate || rel.rightCreate) return fail('relationship-cascade-create');
      }
    }

    for (const table of wc.tables) {
      checkCancel();
      if (table.issues.length > 0) return fail('incomplete-table-inventory');

      for (const f of table.fields) {
        checkCancel();
        if (f.issues.length > 0 || f.defLength < 26) {
          return fail('incomplete-field-inventory');
        }
        if (f.kind === 'unknown' || f.type === 'unknown') {
          return fail('unsupported-field-kind');
        }
        if (f.autoEnter.hasUnknownBit40) {
          return fail('unknown-autoenter-option');
        }
        if (f.validation.unknownV1Bit08 || f.validation.multipleStrictTypes) {
          return fail('unknown-validation-option');
        }
        if (f.autoEnter.hasLookupBit || f.autoEnter.lookupActive || f.autoEnter.lookupUndecodable) {
          return fail('unsupported-lookup');
        }
        if (
          f.validation.hasCalculation ||
          f.validation.hasRawChild25 ||
          f.validation.calculationBits !== 0 ||
          f.validation.messageCalculation ||
          f.validationCalculation !== undefined
        ) {
          return fail('unsupported-validation-calculation');
        }
        if (f.kind === 'summary') {
          return fail('unsupported-summary-field');
        }
        if (f.kind === 'calculation') {
          // Unstored calculations carry no stored record payload or index entries to maintain on delete.
          if (f.unstored && !f.index.value && !f.index.word) continue;
          const calcErr = checkStoredUpperField(wc, table, f);
          if (calcErr) return fail(calcErr);
          continue;
        }
        if (f.kind === 'normal') {
          const normalErr = checkNormalField(wc, table, f);
          if (normalErr) return fail(normalErr);
          continue;
        }
        return fail('unsupported-field-kind');
      }
    }

    checkCancel();
    return Object.freeze({
      ok: true as const,
      catalogDigest: wc.catalogDigest,
    });
  } catch (err) {
    if (cancelled) throw cancelError;
    if (err instanceof Cancelled) throw err;
    return fail('native-read-failed');
  }
}
