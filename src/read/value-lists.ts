// Value-list entries in a view context (CP2). Custom lists return their stored values; field lists return the
// distinct non-empty values of the first field over the whole (authorized) table, displayed and sorted as the raw
// options decoded in CP1 say (src/native/layouts.ts). "Related values only" and lists whose second field lives in
// another occurrence are refused upstream as capabilities. Distinctness is exact text; whether FileMaker merges
// values that differ only by case (index-based lists) is NOT ASSESSED.
import type { Cancellation, NativeRecord, NativeValue } from '../native/types.ts';
import type { ValueListDescriptor } from '../native/presentation-types.ts';
import { compareDecimal } from '../native/values.ts';
import { collator } from '../query/order.ts';
import { decodeError, type Resolver } from './relationships.ts';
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

export function entries(resolver: Resolver, list: ValueListDescriptor, cancel: Cancellation, canView?: (tableId: number, rec: NativeRecord) => boolean): ValueListEntry[] {
  if (list.capability.status !== 'supported') throw unsupported('value-list', `value list ${list.id}: ${'reason' in list.capability ? list.capability.reason : ''}`);
  if (list.source === 'custom') return (list.values ?? []).map((v) => (v === '-' ? { value: null, display: '-', separator: true as const } : { value: v, display: v }));
  if (list.source !== 'field' || !list.field) throw unsupported('value-list', `value list ${list.id} source is not supported`);
  const f = list.field;
  const table = resolver.tableOf(f.occurrenceId);
  const first = resolver.field(table, f.fieldId);
  const second = f.secondFieldId !== undefined ? resolver.field(table, f.secondFieldId) : undefined;
  for (const x of [first, second]) {
    if (x && (x.kind === 'summary' || (x.kind === 'calculation' && !x.stored && !x.global) || x.type === 'container')) throw unsupported('value-list', `value list ${list.id} uses a field without stored values`);
  }
  const seen = new Map<string, { value: string; display: string; type: NativeValue['t'] }>();
  for (const r of resolver.records(table, cancel)) {
    if (canView && !canView(table, r)) continue;
    const vals = resolver.values(table, f.fieldId, r);
    const v = vals[0];
    if (!v) continue;
    const t = text(v, table, f.fieldId, r.id);
    if (t === undefined || seen.has(t)) continue;
    let display = t;
    if (f.secondFieldId !== undefined) {
      const s = resolver.values(table, f.secondFieldId, r)[0];
      display = s ? text(s, table, f.secondFieldId, r.id) ?? '' : '';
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
