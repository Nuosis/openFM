// Server-side evaluation of admitted formulas (CP2). Exact decimal arithmetic on canonical decimal text; no JS
// Number for values. Unsupported shapes throw CalcRefusal, which callers turn into an explicit `unsupported` cell.
//
// Semantics (FileMaker parity NOT ASSESSED): text comparison is case-insensitive; empty is neither true nor equal to
// text other than ""; numbers compare exactly; Sum/Count over a related field aggregate every related record's
// non-empty values (and every repetition); a plain related field reads the first related record; booleans are 1/0.
//
// C1b B2 additions (declared semantics, FileMaker parity NOT ASSESSED except where stated):
// - List: the non-empty text values of its arguments, in argument order, then related-record order (ascending id, as
//   for Sum) and repetition order, joined by CR, FileMaker's ¶ (record and global values keep stored CR verbatim since
//   f0ab9f0, so the separator matches stored multi-line text). Number/date/time values in List are refused: their text
//   form inside List is not evidenced.
// - StDev: sample standard deviation under the precision contract evidenced by the persisted Charts Congress 31/32
//   results (see `stdevContract`). Outside that contract it is refused, never approximated.
// - Get ( RecordNumber ) / Get ( FoundCount ): from the explicit view state only (context.ts ViewState).
// - Field[expr] on a saved global repeating field: the index must evaluate to an integer in 1..repetitions.
import type { Node } from '../../vendor/fmp12-calc/src/parser.ts';
import { canonicalDecimal, compareDecimal } from '../native/values.ts';
import type { NativeRecord } from '../native/types.ts';
import { prepare, type FieldRef, type Prepared } from './capabilities.ts';
import { LIMITS, type CalcContext, type CalcValue } from './context.ts';

export class CalcRefusal extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

const NULL: CalcValue = { t: 'null' };
const num = (v: string): CalcValue => ({ t: 'number', v: canonicalDecimal(v) ?? v });
const bool = (b: boolean): CalcValue => ({ t: 'number', v: b ? '1' : '0' });

// ---- exact decimals ----
function parts(d: string): { n: bigint; s: number } {
  const neg = d.startsWith('-');
  const [i, f = ''] = d.replace('-', '').split('.');
  const n = BigInt(i + f);
  return { n: neg ? -n : n, s: f.length };
}
function text(n: bigint, s: number): string {
  const neg = n < 0n;
  let t = (neg ? -n : n).toString().padStart(s + 1, '0');
  if (s) t = `${t.slice(0, -s)}.${t.slice(-s)}`;
  return canonicalDecimal((neg ? '-' : '') + t)!;
}
export function addDecimal(a: string, b: string): string {
  const x = parts(a), y = parts(b);
  const s = Math.max(x.s, y.s);
  return text(x.n * 10n ** BigInt(s - x.s) + y.n * 10n ** BigInt(s - y.s), s);
}
function mulDecimal(a: string, b: string): string {
  const x = parts(a), y = parts(b);
  return text(x.n * y.n, x.s + y.s);
}
function divDecimal(a: string, b: string): string {
  const x = parts(a), y = parts(b);
  if (y.n === 0n) throw new CalcRefusal('division-by-zero');
  const scale = 20;
  const shift = scale + y.s - x.s;
  const numScaled = shift >= 0 ? x.n * 10n ** BigInt(shift) : x.n / 10n ** BigInt(-shift);
  return text(numScaled / y.n, scale);
}
const negDecimal = (a: string) => (a.startsWith('-') ? a.slice(1) : a === '0' ? a : '-' + a);

// ---- coercions ----
function asNumber(v: CalcValue): string | undefined {
  switch (v.t) {
    case 'null': return undefined;
    case 'number': return v.v;
    case 'text': {
      if (v.v.trim() === '') return undefined;
      const d = canonicalDecimal(v.v);
      if (d === undefined) throw new CalcRefusal('text-to-number-conversion');
      return d;
    }
    case 'unparsed': throw new CalcRefusal('undecodable-stored-text');
    default: throw new CalcRefusal(`${v.t}-arithmetic`);
  }
}
function asText(v: CalcValue): string {
  switch (v.t) {
    case 'null': return '';
    case 'text': case 'number': return v.v;
    case 'unparsed': throw new CalcRefusal('undecodable-stored-text');
    default: throw new CalcRefusal(`${v.t}-as-text`);
  }
}
export function truthy(v: CalcValue): boolean {
  const n = asNumber(v);
  return n !== undefined && n !== '0';
}
const isEmpty = (v: CalcValue) => v.t === 'null' || (v.t === 'text' && v.v === '');

function compare(a: CalcValue, b: CalcValue): number {
  if (a.t === 'unparsed' || b.t === 'unparsed') throw new CalcRefusal('undecodable-stored-text');
  if (a.t === 'number' && b.t === 'number') return compareDecimal(a.v, b.v);
  if ((a.t === 'text' || a.t === 'null') && (b.t === 'text' || b.t === 'null')) {
    const x = asText(a).toLowerCase(), y = asText(b).toLowerCase();
    return x === y ? 0 : x < y ? -1 : 1;
  }
  if (a.t === 'null' || b.t === 'null') {
    // Empty against a number: FileMaker treats empty as not equal and as less; only = / ≠ are admitted here.
    return isEmpty(a) && isEmpty(b) ? 0 : isEmpty(a) ? -1 : 1;
  }
  if (a.t === b.t && (a.t === 'date' || a.t === 'time' || a.t === 'timestamp')) return a.v === b.v ? 0 : a.v < b.v ? -1 : 1;
  throw new CalcRefusal(`compare-${a.t}-${b.t}`);
}

function step(ctx: CalcContext): void {
  if (--ctx.steps.left < 0) throw new CalcRefusal('evaluation-step-budget');
  if ((ctx.steps.left & 1023) === 0) ctx.cancel.check();
}

/** Records the reference reaches from the context record. */
function reach(ctx: CalcContext, ref: FieldRef): (NativeRecord | undefined)[] {
  if (ref.global) return [undefined];
  if (!ctx.record) throw new CalcRefusal('no-context-record');
  if (!ref.path.length) return [ctx.record];
  return ctx.resolver.related(ctx.occurrenceId, ctx.record, ref.occurrenceId, ctx.cancel, ctx.budget, ref.path);
}

/** Value(s) of a referenced field on a record: stored, saved global or (recursively) an unstored calculation. */
function fieldValues(ctx: CalcContext, ref: FieldRef, rec: NativeRecord | undefined, all: boolean, repetition = ref.repetition): CalcValue[] {
  const f = ctx.resolver.field(ref.tableId, ref.fieldId);
  if (!f) throw new CalcRefusal('field-missing');
  const w = ctx.withheld;
  // B5: a global's value is shared by every record, so a withheld global target refuses on any record.
  if (w && w.tableId === ref.tableId && w.fieldId === ref.fieldId && (f.global || rec?.id === w.recordId)) throw new CalcRefusal('withheld-target-referenced');
  if (f.kind === 'calculation' && !f.stored && !f.global) {
    if (!rec) throw new CalcRefusal('no-context-record');
    // A record reached through a relationship (even a self-join back to the same record) has no view state.
    return [evaluateField(ref.path.length ? { ...ctx, view: undefined } : ctx, ref.occurrenceId, ref.tableId, ref.fieldId, rec)];
  }
  const vals = ctx.resolver.values(ref.tableId, ref.fieldId, rec);
  // An unqualified repeating reference aggregates every repetition; Field[n] aggregates only repetition n (CP2-5).
  if (all && !ref.explicitRepetition) return vals.length ? vals : [];
  return [vals[repetition - 1] ?? NULL];
}

/**
 * Repetition named by a reference: the literal Field[n], or a computed index (B2, saved global repeating fields only)
 * evaluated in the formula's own context. A computed index that is empty, fractional or outside 1..repetitions is
 * refused for this record: FileMaker's result for those indexes is not evidenced.
 */
function repetitionOf(ctx: CalcContext, p: Prepared, ref: FieldRef): number {
  if (!ref.repetitionIndex) return ref.repetition;
  const n = asNumber(evalNode(ctx, p, ref.repetitionIndex));
  if (n === undefined) throw new CalcRefusal('repetition-index-empty');
  if (!/^\d+$/.test(n)) throw new CalcRefusal('repetition-index-not-integer');
  const reps = ctx.resolver.field(ref.tableId, ref.fieldId)?.repetitions ?? 1;
  const i = Number(n);
  if (i < 1 || i > reps) throw new CalcRefusal('repetition-index-out-of-range');
  return i;
}

type Aggregate = 'Sum' | 'Count' | 'List' | 'StDev';

/** Non-empty argument values of an aggregate, field arguments expanded over related records and repetitions. */
function aggregateValues(ctx: CalcContext, p: Prepared, args: Node[], visit: (v: CalcValue) => void): void {
  for (const a of args) {
    const ref = a.k === 'field' ? p.refs.get(a) : undefined;
    if (ref) {
      const rep = repetitionOf(ctx, p, ref);
      for (const rec of reach(ctx, ref)) for (const v of fieldValues(ctx, ref, rec, true, rep)) { step(ctx); if (!isEmpty(v)) visit(v); }
    } else {
      const v = evalNode(ctx, p, a);
      if (!isEmpty(v)) visit(v);
    }
  }
}

function aggregate(ctx: CalcContext, p: Prepared, args: Node[], kind: Aggregate): CalcValue {
  switch (kind) {
    case 'Count': {
      let count = 0;
      aggregateValues(ctx, p, args, () => { count++; });
      return num(String(count));
    }
    case 'Sum': {
      let total = '0';
      aggregateValues(ctx, p, args, (v) => { const n = asNumber(v); if (n !== undefined) total = addDecimal(total, n); });
      return num(total);
    }
    case 'List': {
      const out: string[] = [];
      let size = 0;
      aggregateValues(ctx, p, args, (v) => {
        if (v.t === 'unparsed') throw new CalcRefusal('undecodable-stored-text');
        if (v.t !== 'text') throw new CalcRefusal('list-non-text-value');
        size += v.v.length + 1;
        if (size > LIMITS.maxTextLength) throw new CalcRefusal('text-size-budget');
        out.push(v.v);
      });
      return out.length ? { t: 'text', v: out.join('\r') } : NULL;
    }
    case 'StDev': {
      // Calibrated boundary (see stdevContract): only as the formula of a stored calculation field, over exactly three
      // plain fields of the same record (no relationship, global, repetition or expression argument).
      if (!ctx.storedResult) throw new CalcRefusal('stdev-outside-stored-result-context');
      const plain = args.length === 3 && args.every((a) => {
        const r = a.k === 'field' ? p.refs.get(a) : undefined;
        // Non-repeating fields only: an unqualified repeating field would feed every repetition (review C1b-2 re-review).
        return !!r && !r.path.length && !r.global && !r.explicitRepetition && !r.repetitionIndex && ctx.resolver.field(r.tableId, r.fieldId)?.repetitions === 1;
      });
      if (!plain) throw new CalcRefusal('stdev-argument-shape-outside-calibration');
      const xs: string[] = [];
      // stdevContract counts the actual values after any expansion and requires exactly three.
      aggregateValues(ctx, p, args, (v) => { const n = asNumber(v); if (n !== undefined) xs.push(n); });
      return num(stdevContract(xs));
    }
  }
}

// ---- StDev precision contract (C1b B2) ----
// Evidence: the 1060 persisted results of Charts Congress 132/31 and 132/32 (StDev of three integer fields; two
// records with one non-numeric argument reduce to two values) all equal: the exact sample standard deviation
// sqrt((n*Σx² − (Σx)²) / (n(n−1))) rounded half-up to 21 significant digits, then half-up to 16 fractional digits,
// trailing zeros removed. Exact rounding to 16 digits alone matches 1059; record 515 (Liberal_StdDev, inputs 23/0/83)
// fixes the 21-digit intermediate.
// DISCLOSURE: this is a CALIBRATED model, fitted after seeing all 1060 persisted results (held-out records included),
// not an independently established precision contract; held-out agreement is not independent validation (review
// C1b-2). Admission is therefore confined to the exact input shapes those results cover, and everything else is a
// typed refusal:
// - context: the formula of a stored (non-global) calculation field, evaluated for its own record
//   (`stdev-outside-stored-result-context` elsewhere: unstored fields, globals, layout formulas);
// - arguments: exactly three plain, non-repeating same-record fields, no indexed repetitions
//   (`stdev-argument-shape-outside-calibration`);
// - values: all three present (`stdev-fewer-than-two-values` / `stdev-outside-evidenced-contract` otherwise), integers
//   in 0..420, the observed input range (`stdev-outside-evidenced-contract`); the result is then at most 242.49, inside
//   the observed result range. No general numeric parity is claimed (C1B-PLAN B2).
const isqrt = (n: bigint): bigint => {
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length >> 1) + 1);
  for (;;) { const y = (x + n / x) >> 1n; if (y >= x) break; x = y; }
  while (x * x > n) x--;
  while ((x + 1n) * (x + 1n) <= n) x++;
  return x;
};
const roundHalfUp = (v: bigint, drop: number): bigint => (drop <= 0 ? v : (v / 10n ** BigInt(drop - 1) + 5n) / 10n);

export function stdevContract(xs: string[]): string {
  if (xs.length < 2) throw new CalcRefusal('stdev-fewer-than-two-values');
  if (xs.length !== 3 || xs.some((x) => !/^\d+$/.test(x) || BigInt(x) > 420n)) throw new CalcRefusal('stdev-outside-evidenced-contract');
  const v = xs.map((x) => BigInt(x));
  const n = BigInt(v.length);
  const sum = v.reduce((a, b) => a + b, 0n), squares = v.reduce((a, b) => a + b * b, 0n);
  const numerator = n * squares - sum * sum, denominator = n * (n - 1n);
  if (numerator === 0n) return '0';
  const E = 60; // floor(sqrt * 10^E): far more digits than both roundings inspect
  const r = isqrt((numerator * 10n ** BigInt(2 * E)) / denominator);
  const digits = r.toString().length;
  const sig = roundHalfUp(r, digits - 21) * 10n ** BigInt(Math.max(0, digits - 21)); // 21 significant digits, scale E
  const q = roundHalfUp(sig, E - 16); // 16 fractional digits
  if (q >= 1000n * 10n ** 16n) throw new CalcRefusal('stdev-outside-evidenced-contract');
  return text(q, 16);
}

function evalNode(ctx: CalcContext, p: Prepared, n: Node): CalcValue {
  step(ctx);
  switch (n.k) {
    case 'num': {
      const d = canonicalDecimal(n.raw ?? (n.exact !== undefined ? n.exact.toString() : String(n.value)));
      if (d === undefined) throw new CalcRefusal('number-literal');
      return { t: 'number', v: d };
    }
    case 'str': return { t: 'text', v: n.value };
    case 'get':
      if (n.param === 'AccountName') {
        if (ctx.host.accountName === undefined) throw new CalcRefusal('get-account-name-unavailable');
        return { t: 'text', v: ctx.host.accountName };
      }
      if (n.param === 'AccountPrivilegeSetName') return { t: 'text', v: ctx.host.accountPrivilegeSetName };
      if (n.param === 'WindowMode') return num(String(ctx.host.windowMode));
      if (n.param === 'RecordNumber' || n.param === 'FoundCount') {
        if (!ctx.view) throw new CalcRefusal('get-requires-found-set-context');
        return num(String(n.param === 'RecordNumber' ? ctx.view.recordNumber : ctx.view.foundCount));
      }
      throw new CalcRefusal('get-function-not-supported');
    case 'field': {
      const ref = p.refs.get(n);
      if (!ref) throw new CalcRefusal('field-unbound');
      const rep = repetitionOf(ctx, p, ref);
      const recs = reach(ctx, ref);
      return recs.length ? fieldValues(ctx, ref, recs[0], false, rep)[0] ?? NULL : NULL;
    }
    case 'unary': {
      if (n.op === 'not') return bool(!truthy(evalNode(ctx, p, n.a)));
      const v = asNumber(evalNode(ctx, p, n.a));
      if (v === undefined) return NULL;
      return num(n.op === '-' ? negDecimal(v) : v);
    }
    case 'bin': {
      if (n.op === 'and') return bool(truthy(evalNode(ctx, p, n.a)) && truthy(evalNode(ctx, p, n.b)));
      if (n.op === 'or') return bool(truthy(evalNode(ctx, p, n.a)) || truthy(evalNode(ctx, p, n.b)));
      const a = evalNode(ctx, p, n.a), b = evalNode(ctx, p, n.b);
      switch (n.op) {
        case 'xor': return bool(truthy(a) !== truthy(b));
        case '&': {
          const t = asText(a) + asText(b);
          if (t.length > LIMITS.maxTextLength) throw new CalcRefusal('text-size-budget');
          return t === '' ? NULL : { t: 'text', v: t };
        }
        case '+': case '-': case '*': case '/': {
          const x = asNumber(a), y = asNumber(b);
          if (n.op === '/') {
            if (y === undefined || y === '0') throw new CalcRefusal('division-by-zero');
            return num(divDecimal(x ?? '0', y));
          }
          if (x === undefined && y === undefined) return NULL;
          const X = x ?? '0', Y = y ?? '0';
          return num(n.op === '+' ? addDecimal(X, Y) : n.op === '-' ? addDecimal(X, negDecimal(Y)) : mulDecimal(X, Y));
        }
        case '=': return bool(compare(a, b) === 0);
        case '≠': case '<>': return bool(compare(a, b) !== 0);
        case '<': return bool(compare(a, b) < 0);
        case '>': return bool(compare(a, b) > 0);
        case '≤': case '<=': return bool(compare(a, b) <= 0);
        case '≥': case '>=': return bool(compare(a, b) >= 0);
      }
      throw new CalcRefusal('operator-not-supported');
    }
    case 'call': {
      const args = n.args;
      switch (n.name) {
        case 'Sum': return aggregate(ctx, p, args, 'Sum');
        case 'Count': return aggregate(ctx, p, args, 'Count');
        case 'List': return aggregate(ctx, p, args, 'List');
        case 'StDev': return aggregate(ctx, p, args, 'StDev');
        case 'If':
          if (args.length < 2 || args.length > 3) throw new CalcRefusal('If-arity');
          return truthy(evalNode(ctx, p, args[0])) ? evalNode(ctx, p, args[1]) : args[2] ? evalNode(ctx, p, args[2]) : NULL;
        case 'Case': {
          let i = 0;
          for (; i + 1 < args.length; i += 2) if (truthy(evalNode(ctx, p, args[i]))) return evalNode(ctx, p, args[i + 1]);
          return i < args.length ? evalNode(ctx, p, args[i]) : NULL;
        }
        case 'IsEmpty': return bool(isEmpty(evalNode(ctx, p, args[0])));
        case 'Abs': { const v = asNumber(evalNode(ctx, p, args[0])); return v === undefined ? NULL : num(v.replace('-', '')); }
        case 'Int': { const v = asNumber(evalNode(ctx, p, args[0])); return v === undefined ? NULL : num(v.split('.')[0] === '-0' ? '0' : v.split('.')[0]); }
        case 'Length': return num(String([...asText(evalNode(ctx, p, args[0]))].length));
        case 'Upper': { const t = asText(evalNode(ctx, p, args[0])).toUpperCase(); return t ? { t: 'text', v: t } : NULL; }
        case 'Lower': { const t = asText(evalNode(ctx, p, args[0])).toLowerCase(); return t ? { t: 'text', v: t } : NULL; }
        case 'Trim': { const t = asText(evalNode(ctx, p, args[0])).replace(/^ +| +$/g, ''); return t ? { t: 'text', v: t } : NULL; }
      }
      throw new CalcRefusal('function-not-supported');
    }
    default:
      throw new CalcRefusal('formula-node-not-supported');
  }
}

/** Evaluate an admitted formula in a context. */
export function evaluate(ctx: CalcContext, p: Prepared): CalcValue {
  if (ctx.depth > LIMITS.maxDepth) throw new CalcRefusal('nesting-depth');
  return evalNode(ctx, p, p.ast);
}

/** Evaluate a formula given as text (hide conditions, conditional rules) in the context occurrence. */
export function evaluateText(ctx: CalcContext, formula: string): CalcValue {
  const p = prepare(ctx.resolver.snapshot, formula, ctx.occurrenceId);
  if (p.status !== 'supported') throw new CalcRefusal(p.reason);
  return evaluate(ctx, p);
}

/** Value of an unstored calculation field on a record of `occurrenceId`, with cycle detection. */
export function evaluateField(ctx: CalcContext, occurrenceId: number, tableId: number, fieldId: number, rec: NativeRecord): CalcValue {
  const def = ctx.resolver.snapshot.fieldDefinitions().get(tableId)?.get(fieldId)?.calculation;
  if (!def) throw new CalcRefusal('calculation-definition-missing');
  const key = `${tableId}:${fieldId}:${rec.id}`;
  if (ctx.active.has(key)) throw new CalcRefusal('calculation-cycle');
  // A calculation is evaluated from its own context occurrence; the record is the same base-table record.
  let occ = def.contextOccurrenceId ?? occurrenceId;
  const p = prepare(ctx.resolver.snapshot, def.text, occ);
  if (p.status !== 'supported') throw new CalcRefusal(p.reason);
  if (ctx.resolver.occurrenceTable.get(occ) !== tableId) {
    // A formula that references no field does not depend on its context occurrence (e.g. Flicks MOVIE_GLOBAL_RATING
    // Get ( RecordNumber ), whose stored context id is not a local occurrence): evaluate it from the caller's
    // occurrence of the same table. Any field reference keeps the mismatch refusal.
    if (p.dependencies.length || ctx.resolver.occurrenceTable.get(occurrenceId) !== tableId) throw new CalcRefusal('calculation-context-mismatch');
    occ = occurrenceId;
  }
  ctx.active.add(key);
  try {
    // View state follows only the same found-set record (a calculation of the record itself), never a related one.
    const view = rec === ctx.record ? ctx.view : undefined;
    const own = ctx.resolver.field(tableId, fieldId);
    const storedResult = !!own && own.kind === 'calculation' && own.stored && !own.global;
    return evaluate({ ...ctx, occurrenceId: occ, tableId, record: rec, view, storedResult, depth: ctx.depth + 1 }, p);
  } finally {
    ctx.active.delete(key);
  }
}
