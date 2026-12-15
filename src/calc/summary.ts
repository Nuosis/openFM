// Summary fields over the complete authorized found set (CP2, CLIENT-PLAN §5). Never over a visible page.
// Admitted: total, count, minimum, maximum and average of a number field, non-running. Average is returned only when
// the exact quotient terminates (FileMaker's rounding of non-terminating averages is not established); otherwise it
// is refused. `summarize` refuses running totals and restarts (see summarizeRunning / summarizeGroup below, U3A);
// standard deviations and list are refused everywhere.
//
// C1b B2 declared behaviour (modelled; FileMaker parity NOT ASSESSED, no native summary observation exists):
// - Root summaries only: a summary field is computed over the layout occurrence's complete sorted found set, never a
//   page and never through a relationship. Related aggregates are calculation functions (Sum/Count/List/StDev in
//   evaluate.ts) over related records; a summary field shown through another occurrence stays refused.
// - Empty input: count = 0 and total = 0 when the found set has no non-empty values (including an empty found set);
//   minimum, maximum and average are empty.
// - Repetitions: FileMaker's "summarize repetitions all together / individually" option is not decoded, so a summary
//   of a repeating field is refused. Summaries of global fields are refused.
// - Stored text in a number field (Congress District "AL", ratings " *") refuses the whole summary: no value is
//   coerced to zero or skipped (docs/client-compatibility.md §7).
// - Nonterminating averages stay refused: no independent evidence fixes FileMaker's precision (blocker C1B-0-5).
import type { NativeRecord } from '../native/types.ts';
import type { Resolver } from '../read/relationships.ts';
import { canonicalDecimal, compareDecimal } from '../native/values.ts';
import { addDecimal, CalcRefusal } from './evaluate.ts';
import type { CalcValue } from './context.ts';

function divideExact(sum: string, count: number): string | undefined {
  const neg = sum.startsWith('-');
  const [i, f = ''] = sum.replace('-', '').split('.');
  let n = BigInt(i + f);
  let scale = f.length;
  let d = BigInt(count);
  // Terminating iff the reduced denominator has only factors 2 and 5.
  const g = (a: bigint, b: bigint): bigint => (b === 0n ? a : g(b, a % b));
  const k = g(n, d);
  if (k > 1n) { n /= k; d /= k; }
  let rest = d;
  while (rest % 2n === 0n) rest /= 2n;
  while (rest % 5n === 0n) rest /= 5n;
  if (rest !== 1n) return undefined;
  while (n % d !== 0n) { n *= 10n; scale++; if (scale > 400) return undefined; }
  let t = (n / d).toString().padStart(scale + 1, '0');
  if (scale) t = `${t.slice(0, -scale)}.${t.slice(-scale)}`;
  return canonicalDecimal((neg ? '-' : '') + t);
}

/** A summary field definition (vendor schema `summary`): the summarized field, type, running and restart options. */
export interface SummaryDefinition {
  type: string;
  fieldId: number;
  running?: boolean;
  restartFieldId?: number;
}

export function summarize(resolver: Resolver, tableId: number, summary: { type: string; fieldId: number; running: boolean; restartFieldId?: number }, found: NativeRecord[]): CalcValue {
  if (summary.running || summary.restartFieldId) throw new CalcRefusal('summary-running-or-restart');
  return aggregate(resolver, tableId, summary, found);
}

/** The shared non-running aggregate of `summarize`, `summarizeRunning` and `summarizeGroup` over one record slice. */
function aggregate(resolver: Resolver, tableId: number, summary: SummaryDefinition, found: readonly NativeRecord[]): CalcValue {
  const f = resolver.field(tableId, summary.fieldId);
  if (!f) throw new CalcRefusal('summary-field-missing');
  if (f.kind !== 'normal' && !(f.kind === 'calculation' && f.stored)) throw new CalcRefusal('summary-of-unstored-value');
  if (f.global) throw new CalcRefusal('summary-of-global-field');
  if (f.repetitions > 1) throw new CalcRefusal('summary-of-repeating-field');
  const values: CalcValue[] = [];
  for (const r of found) for (const v of resolver.values(tableId, f.id, r)) if (v.t !== 'null') values.push(v);
  if (values.some((v) => v.t === 'unparsed')) throw new CalcRefusal('undecodable-stored-text');
  if (summary.type === 'count') return { t: 'number', v: String(values.length) };
  if (f.type !== 'number') throw new CalcRefusal(`summary-${summary.type}-of-${f.type}`);
  const nums = values.map((v) => (v as { v: string }).v);
  switch (summary.type) {
    case 'total': return { t: 'number', v: nums.reduce((a, b) => addDecimal(a, b), '0') };
    case 'minimum': return nums.length ? { t: 'number', v: nums.reduce((a, b) => (compareDecimal(a, b) <= 0 ? a : b)) } : { t: 'null' };
    case 'maximum': return nums.length ? { t: 'number', v: nums.reduce((a, b) => (compareDecimal(a, b) >= 0 ? a : b)) } : { t: 'null' };
    case 'average': {
      if (!nums.length) return { t: 'null' };
      const q = divideExact(nums.reduce((a, b) => addDecimal(a, b), '0'), nums.length);
      if (q === undefined) throw new CalcRefusal('summary-average-not-terminating');
      return { t: 'number', v: q };
    }
  }
  throw new CalcRefusal(`summary-${summary.type}-not-supported`);
}

// ---- U3A: running summaries and group (sub-summary / grand summary) slices ----
// Modelled from FileMaker's documented options, FileMaker parity NOT ASSESSED (no native summary observation exists):
// - "Running total" (running: true): the value at a record is the aggregate of the sorted found set from its start (or
//   from the restart point) through that record inclusive. Total, count, average, minimum and maximum share
//   `aggregate` above, so every refusal of `summarize` (stored text, repeating/global/unstored source, nonterminating
//   averages) applies unchanged to each running prefix.
// - "Restart summary for each sorted group" (restartFieldId): the prefix starts at the first record of the contiguous
//   run of records, walking back from `recordIndex`, whose restart-field values equal those of found[recordIndex]. The
//   caller passes the found set sorted by that field; contiguity is all this function uses.
// - Fraction of total in a group: exact sum(group) / sum(grand found set); a nonterminating quotient or a zero grand
//   total is refused. Standard deviations and list stay refused (no evidenced precision for summary fields).

/** Exact decimal quotient a / b, or undefined when it does not terminate. */
function divideDecimalExact(a: string, b: string): string | undefined {
  const split = (x: string) => {
    const neg = x.startsWith('-');
    const [i, f = ''] = x.replace('-', '').split('.');
    return { n: (neg ? -1n : 1n) * BigInt(i + f), s: f.length };
  };
  const x = split(a), y = split(b);
  if (y.n === 0n) return undefined;
  let n = x.n * 10n ** BigInt(y.s);
  let d = y.n * 10n ** BigInt(x.s);
  const neg = (n < 0n) !== (d < 0n) && n !== 0n;
  if (n < 0n) n = -n;
  if (d < 0n) d = -d;
  const g = (p: bigint, q: bigint): bigint => (q === 0n ? p : g(q, p % q));
  const k = g(n, d);
  if (k > 1n) { n /= k; d /= k; }
  let rest = d;
  while (rest % 2n === 0n) rest /= 2n;
  while (rest % 5n === 0n) rest /= 5n;
  if (rest !== 1n) return undefined;
  let scale = 0;
  while (n % d !== 0n) { n *= 10n; scale++; if (scale > 400) return undefined; }
  let t = (n / d).toString().padStart(scale + 1, '0');
  if (scale) t = `${t.slice(0, -scale)}.${t.slice(-scale)}`;
  return canonicalDecimal((neg ? '-' : '') + t);
}

/** Values of one field on one record, compared as a whole (all repetitions) for restart grouping. */
function groupKey(resolver: Resolver, tableId: number, fieldId: number, rec: NativeRecord): string {
  return JSON.stringify(resolver.values(tableId, fieldId, rec));
}

/**
 * Running summary value at found[recordIndex]: the aggregate of found[start..recordIndex] inclusive, where `start` is
 * 0, or with `def.restartFieldId` the first record of the contiguous group sharing found[recordIndex]'s restart value.
 * A non-running definition is the plain (whole found set) summary, as FileMaker shows it on every record.
 */
export function summarizeRunning(resolver: Resolver, tableId: number, def: SummaryDefinition, found: readonly NativeRecord[], recordIndex: number): CalcValue {
  if (!Number.isInteger(recordIndex) || recordIndex < 0 || recordIndex >= found.length) throw new CalcRefusal('summary-record-index-out-of-range');
  if (!def.running && !def.restartFieldId) return aggregate(resolver, tableId, def, found);
  // FileMaker only offers "restart" together with "running total".
  if (!def.running) throw new CalcRefusal('summary-restart-without-running');
  if (def.type === 'fractionOfTotal') throw new CalcRefusal('summary-running-fraction-not-supported');
  let start = 0;
  if (def.restartFieldId !== undefined) {
    const rf = resolver.field(tableId, def.restartFieldId);
    if (!rf) throw new CalcRefusal('summary-restart-field-missing');
    const key = groupKey(resolver, tableId, rf.id, found[recordIndex]);
    start = recordIndex;
    while (start > 0 && groupKey(resolver, tableId, rf.id, found[start - 1]) === key) start--;
  }
  return aggregate(resolver, tableId, def, found.slice(start, recordIndex + 1));
}

/**
 * A summary aggregate over one group slice (a sub-summary's sorted group, or the whole found set for a grand
 * summary). `fractionOfTotal` is sum(group) / sum(grandTotalFound ?? groupRecords). Running definitions are refused
 * here: a running value belongs to a record (summarizeRunning at the group's last record).
 */
export function summarizeGroup(resolver: Resolver, tableId: number, def: SummaryDefinition, groupRecords: readonly NativeRecord[], grandTotalFound?: readonly NativeRecord[]): CalcValue {
  if (def.running) throw new CalcRefusal('summary-running-in-group');
  if (def.type !== 'fractionOfTotal') return aggregate(resolver, tableId, def, groupRecords);
  const total = (rs: readonly NativeRecord[]) => aggregate(resolver, tableId, { ...def, type: 'total' }, rs);
  const part = total(groupRecords), whole = total(grandTotalFound ?? groupRecords);
  if (part.t !== 'number' || whole.t !== 'number') throw new CalcRefusal('summary-fraction-not-numeric');
  if (compareDecimal(whole.v, '0') === 0) throw new CalcRefusal('summary-fraction-of-zero-total');
  const q = divideDecimalExact(part.v, whole.v);
  if (q === undefined) throw new CalcRefusal('summary-fraction-not-terminating');
  return { t: 'number', v: q };
}
