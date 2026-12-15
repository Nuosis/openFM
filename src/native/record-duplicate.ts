// Duplicate Record (U2B): the create-values for a copy of a record, and repetition-aware write keys.
//
// FileMaker's Duplicate Record copies every stored data field and lets auto-enter fill serials and creation /
// modification values afresh. Here the copy is built as a client create body (`values` keyed by field id, as
// src/client-api/write.ts mapClientFields expects) so the normal write path applies permissions, validation and
// auto-enter. Unique-validated fields ARE copied (FileMaker copies them; validation then decides).
// Pure module: no I/O. FileMaker parity of the skip rules is NOT ASSESSED.
import type { CatalogField, CatalogTable, NativeRecord } from './types.ts';

/**
 * Auto-enter options as either source exposes them: the reader's `FieldOptions.autoEnter`
 * (vendor/fmp12-reader/src/schema.ts: `value: 'creationDate' | ...`, `serial: {...}`) or the design-write spec
 * (src/native/design-schema-ext.ts ExtAutoEnterSpec: one boolean per value, `serial`, `uuid`, `uuidNumber`).
 */
export interface AutoEnterLike {
  value?: string;
  serial?: unknown;
  uuid?: unknown;
  uuidNumber?: unknown;
  [flag: string]: unknown;
}

/** A catalog field, optionally carrying auto-enter options (CatalogField itself does not). */
export type DuplicateField = CatalogField & { autoEnter?: AutoEnterLike | null; options?: { autoEnter?: AutoEnterLike | null } };

export interface DuplicateOptions {
  canReadField?: (fieldId: number) => boolean;
  canWriteField?: (fieldId: number) => boolean;
  /** Copy repetitions 2..n of repeating fields under `formatRepetitionUpdateKey` keys. Off: repeating fields are skipped. */
  includeRepetitions?: boolean;
  /** Auto-enter options by field id, for callers whose catalog fields do not carry them. */
  autoEnterOf?: (fieldId: number) => AutoEnterLike | null | undefined;
}

export interface DuplicateValues {
  /** Field id (or `id[rep]`) -> value; empty values are omitted so auto-enter defaults apply on create. */
  values: Record<string, string | number | null>;
  /** Names of fields not copied. */
  skippedFields: string[];
}

const META_VALUES = new Set([
  'creationDate', 'creationTime', 'creationTimestamp', 'creationAccount', 'creationAccountName', 'creationName',
  'modificationDate', 'modificationTime', 'modificationTimestamp', 'modificationAccount', 'modificationAccountName', 'modificationName',
]);

/** True when auto-enter regenerates the field on create/modify: a serial, a UUID, or a creation/modification value. */
export function isGeneratedAutoEnter(ae: AutoEnterLike | null | undefined): boolean {
  if (!ae || typeof ae !== 'object') return false;
  if (ae.serial || ae.uuid || ae.uuidNumber) return true;
  if (typeof ae.value === 'string' && META_VALUES.has(ae.value)) return true;
  for (const k of META_VALUES) if (ae[k] === true) return true;
  return false;
}

/** Build the create-values for a duplicate of `source` (a record of `table`). */
export function buildDuplicateRecordValues(table: CatalogTable, source: NativeRecord, opts: DuplicateOptions = {}): DuplicateValues {
  const values: Record<string, string | number | null> = {};
  const skippedFields: string[] = [];
  for (const raw of table.fields) {
    const f = raw as DuplicateField;
    const ae = opts.autoEnterOf?.(f.id) ?? f.autoEnter ?? f.options?.autoEnter;
    const skip =
      f.kind !== 'normal' || f.global || f.type === 'container' || isGeneratedAutoEnter(ae) ||
      (opts.canReadField && !opts.canReadField(f.id)) || (opts.canWriteField && !opts.canWriteField(f.id)) ||
      (f.repetitions > 1 && !opts.includeRepetitions);
    if (skip) {
      skippedFields.push(f.name);
      continue;
    }
    const reps = source.values.get(f.id) ?? [];
    const last = Math.min(reps.length, Math.max(1, f.repetitions));
    let undecoded = false;
    const copied: [string, string][] = [];
    for (let i = 0; i < last; i++) {
      const v = reps[i];
      if (!v || v.t === 'null') continue;
      if (v.t === 'unparsed') {
        undecoded = true;
        break;
      }
      if (v.v === '') continue;
      copied.push([formatRepetitionUpdateKey(f.id, i + 1), v.v]);
    }
    // Stored text that cannot be typed is not guessed at; the field is left for auto-enter / the user.
    if (undecoded) {
      skippedFields.push(f.name);
      continue;
    }
    for (const [k, v] of copied) values[k] = v;
  }
  return { values, skippedFields };
}

/** Write key of one repetition: the bare field id for repetition 1, `id[rep]` otherwise. */
export function formatRepetitionUpdateKey(fieldId: number, repetition: number): string {
  return repetition <= 1 ? String(fieldId) : `${fieldId}[${repetition}]`;
}

/** Inverse of formatRepetitionUpdateKey; also accepts `id[1]`. Undefined for anything else. */
export function parseRepetitionKey(key: string): { fieldId: number; repetition: number } | undefined {
  const m = /^([1-9]\d{0,8})(?:\[([1-9]\d{0,4})\])?$/.exec(key);
  if (!m) return undefined;
  return { fieldId: Number(m[1]), repetition: m[2] === undefined ? 1 : Number(m[2]) };
}
