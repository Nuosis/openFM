// Value-list entries in a view context (CP2). Custom lists return their stored values; field lists return the
// distinct non-empty values of the first field, displayed and sorted as the raw options decoded in CP1 say
// (src/native/layouts.ts). Without a context the values come from the whole (authorized) table, as before.
// With a context (U2B):
// - "Include only related values starting from" (field.relatedFromId, alias relatedFromOccurrenceId): values come from
//   the records of field.occurrenceId related to the current record. The current record is ctx.parentRecord on
//   ctx.parentOccurrenceId (defaults to the starting occurrence); when the parent is another occurrence, the first
//   related record of the starting occurrence is the context, as FileMaker takes the first related record. No current
//   record gives an empty list.
// - A second field from another occurrence (field.secondOccurrenceId != field.occurrenceId): the display is read from
//   the first (visible) related record of secondOccurrenceId.
// Distinctness is exact text; whether FileMaker merges values that differ only by case (index-based lists) is NOT
// ASSESSED. FileMaker parity of the related-only and second-occurrence semantics is NOT ASSESSED.
import type { Cancellation, CatalogField, NativeRecord, NativeValue } from '../native/types.ts';
import type { ValueListDescriptor } from '../native/presentation-types.ts';
import { compareDecimal } from '../native/values.ts';
import { collator } from '../query/order.ts';
import { decodeError, type Budget, type Resolver } from './relationships.ts';
import { newBudget } from './views.ts';
import { unsupported } from './errors.ts';

export interface ValueListEntry {
  value: string | null;
  display: string;
  /** "-" in a custom list is a FileMaker divider line, not a choosable value. */
  separator?: true;
}

const text = (v: NativeValue, table: number, field: number, id: number): string | undefined => {
  if (v.t === 'null') return undefined;
  if (v.t === 'unparsed') throw decodeError(table, field, id);
  return v.v === '' ? undefined : v.v;
};

/** Optional view context for field value lists (U2B). Every member is optional; omitting the context keeps CP2 behaviour. */
export interface ValueListContext {
  /** Occurrence of `parentRecord` (the layout's context occurrence). Defaults to the list's starting occurrence. */
  parentOccurrenceId?: number;
  /** The current record; required for related-values-only lists (none = empty list). */
  parentRecord?: NativeRecord;
  /** Relationship work budget; a fresh per-request budget when absent. */
  budget?: Budget;
  /** Record filter for second-field records in another occurrence's table; falls back to `canView`. */
  canViewSecond?: (tableId: number, rec: NativeRecord) => boolean;
}

/**
 * The field spec as the layout decoder may expose it. `secondOccurrenceId` and the `relatedFromOccurrenceId` alias are
 * read when present so the decoder can add them without a type change here.
 */
type FieldSpec = NonNullable<ValueListDescriptor['field']> & { secondOccurrenceId?: number; relatedFromOccurrenceId?: number };

const noStoredValues = (x: CatalogField | undefined): boolean =>
  !!x && (x.kind === 'summary' || (x.kind === 'calculation' && !x.stored && !x.global) || x.type === 'container');

export function entries(resolver: Resolver, list: ValueListDescriptor, cancel: Cancellation, canView?: (tableId: number, rec: NativeRecord) => boolean, ctx?: ValueListContext): ValueListEntry[] {
  if (list.capability.status !== 'supported') throw unsupported('value-list', `value list ${list.id}: ${'reason' in list.capability ? list.capability.reason : ''}`);
  if (list.source === 'custom') return (list.values ?? []).map((v) => (v === '-' ? { value: null, display: '-', separator: true as const } : { value: v, display: v }));
  if (list.source !== 'field' || !list.field) throw unsupported('value-list', `value list ${list.id} source is not supported`);
  const f = list.field as FieldSpec;
  const table = resolver.tableOf(f.occurrenceId);
  const secondOcc = f.secondFieldId !== undefined && f.secondOccurrenceId !== undefined && f.secondOccurrenceId !== f.occurrenceId ? f.secondOccurrenceId : undefined;
  const secondTable = secondOcc !== undefined ? resolver.tableOf(secondOcc) : table;
  const first = resolver.field(table, f.fieldId);
  const second = f.secondFieldId !== undefined ? resolver.field(secondTable, f.secondFieldId) : undefined;
  for (const x of [first, second]) {
    if (noStoredValues(x)) throw unsupported('value-list', `value list ${list.id} uses a field without stored values`);
  }
  const relatedFrom = f.relatedFromId ?? f.relatedFromOccurrenceId;
  let budget = ctx?.budget;
  const work = (): Budget => (budget ??= newBudget());

  let source: NativeRecord[];
  if (relatedFrom !== undefined && relatedFrom !== 0) {
    const parent = ctx?.parentRecord;
    if (!parent) return [];
    const parentOcc = ctx?.parentOccurrenceId ?? relatedFrom;
    const start = parentOcc === relatedFrom ? parent : resolver.related(parentOcc, parent, relatedFrom, cancel, work())[0];
    if (!start) return [];
    source = resolver.related(relatedFrom, start, f.occurrenceId, cancel, work());
  } else {
    source = resolver.records(table, cancel);
  }
  const viewSecond = ctx?.canViewSecond ?? canView;

  const seen = new Map<string, { value: string; display: string; type: NativeValue['t'] }>();
  for (const r of source) {
    if (canView && !canView(table, r)) continue;
    const vals = resolver.values(table, f.fieldId, r);
    const v = vals[0];
    if (!v) continue;
    const t = text(v, table, f.fieldId, r.id);
    if (t === undefined || seen.has(t)) continue;
    let display = t;
    if (f.secondFieldId !== undefined) {
      let owner: NativeRecord | undefined = r;
      if (secondOcc !== undefined) owner = resolver.related(f.occurrenceId, r, secondOcc, cancel, work()).find((x) => !viewSecond || viewSecond(secondTable, x));
      const s = owner ? resolver.values(secondTable, f.secondFieldId, owner)[0] : undefined;
      display = s && owner ? text(s, secondTable, f.secondFieldId, owner.id) ?? '' : '';
    }
    seen.set(t, { value: t, display, type: v.t });
  }
  const rows = [...seen.values()];
  rows.sort((a, b) => {
    if (f.sortBy === 'second') return collator.compare(a.display, b.display) || collator.compare(a.value, b.value);
    if (a.type === 'number' && b.type === 'number') return compareDecimal(a.value, b.value);
    return collator.compare(a.value, b.value);
  });
  return rows.map((r) => ({ value: r.value, display: f.showSecondOnly ? r.display : r.value }));
}
