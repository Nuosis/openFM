// Summary fields over the complete authorized found set (CP2, CLIENT-PLAN §5). Never over a visible page.
// Admitted: total, count, minimum, maximum and average of a number field, non-running. Average is returned only when
// the exact quotient terminates (FileMaker's rounding of non-terminating averages is not established); otherwise it
// is refused. Running totals, restarts, fraction of total, standard deviations and list are refused.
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

export function summarize(resolver: Resolver, tableId: number, summary: { type: string; fieldId: number; running: boolean; restartFieldId?: number }, found: NativeRecord[]): CalcValue {
  if (summary.running || summary.restartFieldId) throw new CalcRefusal('summary-running-or-restart');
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
