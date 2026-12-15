// Saved global values (the file's initial globals) for read-only client sessions (CP1).
//
// C1a never edits globals: each session starts from, and keeps, the values the file saved. Global calculations whose
// result is saved (e.g. Flicks MOVIE::const_display_gt = "display") read the same way. A global that has no saved
// value is empty (FileMaker opens it empty too). A value that cannot be typed, or a global container, is reported as
// unsupported; it is never replaced by a default or an evaluated formula.
import type { DateStyle, FmpDatabase } from '../../vendor/fmp12-reader/src/index.ts';
import { SUPPORTED, unsupported, type CapabilityState } from './presentation-types.ts';
import type { Catalog, NativeValue } from './types.ts';
import { typeValue } from './values.ts';

export interface SavedGlobal {
  tableId: number;
  fieldId: number;
  /** One entry per stored repetition (index 0 = repetition 1); empty array = no saved value. */
  values: NativeValue[];
  capability: CapabilityState;
}

/** tableId -> fieldId -> saved global. Only fields the catalog marks global appear. */
export type SavedGlobals = Map<number, Map<number, SavedGlobal>>;

export function readSavedGlobals(db: FmpDatabase, catalog: Catalog, order: DateStyle): SavedGlobals {
  const byTable = new Map<number, Map<number, string[]> | Error>();
  for (const table of catalog.tables) {
    if (!table.fields.some((f) => f.global)) continue;
    try {
      byTable.set(table.id, db.rawGlobals(table.id));
    } catch (e) {
      byTable.set(table.id, e as Error);
    }
  }
  return readSavedGlobalsFromMap(byTable, catalog, order);
}

export function readSavedGlobalsFromMap(
  rawByTable: Map<number, Map<number, string[]> | Error>,
  catalog: Catalog,
  order: DateStyle,
): SavedGlobals {
  const out: SavedGlobals = new Map();
  for (const table of catalog.tables) {
    const globals = table.fields.filter((f) => f.global);
    if (!globals.length) continue;
    const byField = new Map<number, SavedGlobal>();
    const entry = rawByTable.get(table.id);
    if (entry instanceof Error) {
      for (const f of globals) byField.set(f.id, { tableId: table.id, fieldId: f.id, values: [], capability: unsupported(`global-storage-undecoded:${entry.message.slice(0, 80)}`) });
      out.set(table.id, byField);
      continue;
    }
    const raw = entry ?? new Map<number, string[]>();
    for (const f of globals) {
      if (f.type === 'container') {
        if (f.kind !== 'normal') {
          byField.set(f.id, { tableId: table.id, fieldId: f.id, values: [], capability: unsupported('global-container') });
          continue;
        }
        const reps = (raw.get(f.id) ?? []).slice(0, f.repetitions).map((text): NativeValue =>
          text === '' ? { t: 'null' } : { t: 'unparsed', raw: text, type: 'container' },
        );
        byField.set(f.id, { tableId: table.id, fieldId: f.id, values: reps, capability: SUPPORTED });
        continue;
      }
      if (f.type === 'unknown') {
        byField.set(f.id, { tableId: table.id, fieldId: f.id, values: [], capability: unsupported('unknown-field-type') });
        continue;
      }
      const reps = (raw.get(f.id) ?? []).slice(0, f.repetitions).map((text) => typeValue(text, f.type, order));
      const bad = reps.some((v) => v.t === 'unparsed');
      byField.set(f.id, { tableId: table.id, fieldId: f.id, values: reps, capability: bad ? unsupported('global-value-not-typed') : SUPPORTED });
    }
    out.set(table.id, byField);
  }
  return out;
}
