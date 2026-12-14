// Record scans over the vendored reader, typed into NativeValues.
import type { FmpDatabase, DateStyle, RawRecord } from '../../vendor/fmp12-reader/src/index.ts';
import type { Cancellation, CatalogTable, NativeRecord } from './types.ts';
import { typeValue } from './values.ts';
import { decodeSerialKey } from './encode.ts';

const CHECK_EVERY = 256;

export function* scanTable(db: FmpDatabase, table: CatalogTable, order: DateStyle, cancel: Cancellation): Generator<NativeRecord> {
  yield* scanRawRecords(db.rawRecords(table.id), table, order, cancel);
}

export function* scanRawRecords(
  raws: Iterable<RawRecord>,
  table: CatalogTable,
  order: DateStyle,
  cancel: Cancellation,
): Generator<NativeRecord> {
  const byId = new Map(table.fields.map((f) => [f.id, f]));
  let n = 0;
  cancel.check();
  for (const raw of raws) {
    if (++n % CHECK_EVERY === 0) cancel.check();
    const values: NativeRecord['values'] = new Map();
    for (const [fieldId, reps] of raw.values) {
      const f = byId.get(fieldId);
      if (!f) continue;
      values.set(fieldId, reps.map((text) => typeValue(text, f.type, order)));
    }
    // A record without the modification-count entry has never been modified since creation: FMS 21 reports ROWMODID 0
    // for those (oracle r0/S1-03 rows 47, 52: records 6 and 10).
    // Key 252 is a native serial key (docs/format-write-contract.md §5); unrecognised encodings stay undefined
    // (ROWMODID then answers 501), never a guessed counter.
    let modId: number | undefined = raw.meta ? undefined : 0;
    if (raw.meta) {
      try {
        modId = decodeSerialKey(raw.meta);
      } catch {
        modId = undefined;
      }
    }
    yield { id: raw.id, values, ...(modId !== undefined ? { modId } : {}) };
  }
}
