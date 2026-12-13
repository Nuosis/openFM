import type { Snapshot } from '../native/snapshot.ts';
import type { Cancellation, NativeRecord } from '../native/types.ts';
import { canonicalDecimal } from '../native/values.ts';
import { nameOf } from './fms.ts';
import type { EntitySet } from './metadata.ts';

export type WriteTargetFailureCode =
  | 'invalid-target-input'
  | 'invalid-snapshot-generation'
  | 'malformed-key'
  | 'unknown-key-field'
  | 'incompatible-key-type'
  | 'unsupported-key-type'
  | 'unsupported-repeating-key'
  | 'unsupported-key-field'
  | 'record-not-found'
  | 'ambiguous-key-target'
  | 'unprovable-key-uniqueness'
  | 'invalid-record-id'
  | 'unprovable-record-version';

export interface ResolvedWriteTarget {
  readonly ok: true;
  readonly tableId: number;
  readonly recordId: number;
  readonly recordModId: number;
  readonly generation: number;
  readonly sourceSha256: string;
}

export interface WriteTargetFailure {
  readonly ok: false;
  readonly code: WriteTargetFailureCode;
}

export type WriteTargetResolution = ResolvedWriteTarget | WriteTargetFailure;

const SHA256_RE = /^[0-9a-f]{64}$/;
const NAMED_KEY_RE = /^("[^"]*"|[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/s;
const QUOTED_TEXT_RE = /^'((?:[^']|'')*)'$/;
const NUMERIC_LITERAL_RE = /^-?\d+(\.\d+)?$/;
const POSITIVE_INT_DIGITS_RE = /^\d+$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function fail(code: WriteTargetFailureCode): WriteTargetFailure {
  return Object.freeze({ ok: false as const, code });
}

function finalizeMatch(
  tableId: number,
  record: NativeRecord,
  generation: number,
  sourceSha256: string,
): WriteTargetResolution {
  if (typeof record.id !== 'number' || !Number.isSafeInteger(record.id) || record.id <= 0) {
    return fail('invalid-record-id');
  }
  if (typeof record.modId !== 'number' || !Number.isSafeInteger(record.modId) || record.modId < 0) {
    return fail('unprovable-record-version');
  }
  return Object.freeze({
    ok: true as const,
    tableId,
    recordId: record.id,
    recordModId: record.modId,
    generation,
    sourceSha256,
  });
}

export function resolveWriteTarget(
  snapshot: Snapshot,
  set: EntitySet,
  keyText: string,
  cancel: Cancellation,
): WriteTargetResolution {
  if (!snapshot || typeof snapshot !== 'object' || !set || typeof set !== 'object' || !cancel || typeof cancel.check !== 'function') {
    return fail('invalid-target-input');
  }
  cancel.check();

  const gen = snapshot.generation;
  if (
    !gen ||
    typeof gen.seq !== 'number' ||
    !Number.isSafeInteger(gen.seq) ||
    gen.seq <= 0 ||
    typeof gen.sha256 !== 'string' ||
    !SHA256_RE.test(gen.sha256)
  ) {
    return fail('invalid-snapshot-generation');
  }
  const tableId = set.tableId;
  if (typeof tableId !== 'number' || !Number.isSafeInteger(tableId) || tableId <= 0) {
    return fail('invalid-target-input');
  }
  if (typeof keyText !== 'string') {
    return fail('malformed-key');
  }

  let text = keyText.trim();
  if (text.length === 0) {
    return fail('malformed-key');
  }

  const keyProp = set.key;
  const named = NAMED_KEY_RE.exec(text);
  if (named) {
    const parsedName = nameOf(named[1]);
    if (!parsedName || parsedName.name.length === 0) {
      return fail('malformed-key');
    }
    if (!keyProp || typeof keyProp.name !== 'string' || keyProp.name.length === 0) {
      return fail('unknown-key-field');
    }
    const same = parsedName.quoted
      ? parsedName.name === keyProp.name
      : parsedName.name.toLowerCase() === keyProp.name.toLowerCase();
    if (!same) {
      return fail('unknown-key-field');
    }
    text = named[2].trim();
    if (text.length === 0) {
      return fail('malformed-key');
    }
  }

  if (keyProp) {
    if (typeof keyProp.fieldId !== 'number' || !Number.isSafeInteger(keyProp.fieldId) || keyProp.fieldId <= 0 || typeof keyProp.name !== 'string' || keyProp.name.length === 0) {
      return fail('unsupported-key-field');
    }
    if (keyProp.repetitions !== 1) {
      return fail('unsupported-repeating-key');
    }
    if (keyProp.type !== 'text' && keyProp.type !== 'number') {
      return fail('unsupported-key-type');
    }

    const quoted = QUOTED_TEXT_RE.exec(text);
    const isNumeric = !quoted && NUMERIC_LITERAL_RE.test(text);
    if (!quoted && !isNumeric) {
      return fail('malformed-key');
    }

    if (keyProp.type === 'text') {
      if (!quoted) {
        return fail('incompatible-key-type');
      }
      const wantText = quoted[1].replace(/''/g, "'");
      let matched: NativeRecord | undefined;
      let hasUnprovable = false;
      for (const r of snapshot.scan(tableId, cancel)) {
        cancel.check();
        const reps = r.values.get(keyProp.fieldId);
        if (reps && reps.length > 1) {
          hasUnprovable = true;
          continue;
        }
        const v = reps?.[0];
        if (!v || v.t === 'null') continue;
        if (v.t !== 'text') {
          hasUnprovable = true;
          continue;
        }
        if (v.v.length === 0) continue;
        if (wantText.length > 0 && v.v === wantText) {
          if (matched !== undefined) {
            return fail('ambiguous-key-target');
          }
          matched = r;
        }
      }
      if (hasUnprovable) {
        return fail('unprovable-key-uniqueness');
      }
      if (!matched) {
        return fail('record-not-found');
      }
      return finalizeMatch(tableId, matched, gen.seq, gen.sha256);
    }

    if (quoted) {
      return fail('incompatible-key-type');
    }
    const wantCanon = canonicalDecimal(text);
    if (wantCanon === undefined) {
      return fail('malformed-key');
    }
    let matched: NativeRecord | undefined;
    let hasUnprovable = false;
    for (const r of snapshot.scan(tableId, cancel)) {
      cancel.check();
      const reps = r.values.get(keyProp.fieldId);
      if (reps && reps.length > 1) {
        hasUnprovable = true;
        continue;
      }
      const v = reps?.[0];
      if (!v || v.t === 'null') continue;
      if (v.t !== 'number') {
        hasUnprovable = true;
        continue;
      }
      const rowCanon = canonicalDecimal(v.v);
      if (rowCanon === undefined) {
        hasUnprovable = true;
        continue;
      }
      if (rowCanon === wantCanon) {
        if (matched !== undefined) {
          return fail('ambiguous-key-target');
        }
        matched = r;
      }
    }
    if (hasUnprovable) {
      return fail('unprovable-key-uniqueness');
    }
    if (!matched) {
      return fail('record-not-found');
    }
    return finalizeMatch(tableId, matched, gen.seq, gen.sha256);
  }

  const quoted = QUOTED_TEXT_RE.exec(text);
  if (quoted) {
    return fail('incompatible-key-type');
  }
  if (!NUMERIC_LITERAL_RE.test(text)) {
    return fail('malformed-key');
  }
  if (!POSITIVE_INT_DIGITS_RE.test(text)) {
    return fail('malformed-key');
  }
  const bigRowId = BigInt(text);
  if (bigRowId <= 0n || bigRowId > MAX_SAFE_BIGINT) {
    return fail('malformed-key');
  }
  const targetRowId = Number(bigRowId);

  let matched: NativeRecord | undefined;
  let hasInvalidRowId = false;
  for (const r of snapshot.scan(tableId, cancel)) {
    cancel.check();
    if (typeof r.id !== 'number' || !Number.isSafeInteger(r.id) || r.id <= 0) {
      hasInvalidRowId = true;
      continue;
    }
    if (r.id === targetRowId) {
      if (matched !== undefined) {
        return fail('ambiguous-key-target');
      }
      matched = r;
    }
  }
  if (hasInvalidRowId) {
    return fail('invalid-record-id');
  }
  if (!matched) {
    return fail('record-not-found');
  }
  return finalizeMatch(tableId, matched, gen.seq, gen.sha256);
}
