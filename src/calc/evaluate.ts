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
import { randomUUID } from 'node:crypto';
import type { Node } from '../../vendor/fmp12-calc/src/parser.ts';
import { canonicalDecimal, compareDecimal } from '../native/values.ts';
import type { NativeRecord } from '../native/types.ts';
import { JSON_TYPE_CONSTANTS, isScriptVariableName, prepare, type FieldRef, type Prepared } from './capabilities.ts';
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
    case 'text': case 'number': case 'date': case 'time': case 'timestamp': return v.v;
    case 'unparsed': throw new CalcRefusal('undecodable-stored-text');
    default: throw new CalcRefusal(`${v.t}-as-text`);
  }
}

function parseDateValue(v: CalcValue): Date | undefined {
  if (v.t === 'null') return undefined;
  const s = asText(v).trim();
  if (!s) return undefined;
  // ISO: YYYY-MM-DD (optionally followed by time)
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/.exec(s);
  if (m) {
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  // US / FileMaker M/D/YYYY (optionally followed by time)
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s.*)?$/.exec(s);
  if (m) {
    const d = new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])));
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  return undefined;
}

function parseTimeValue(v: CalcValue): { h: number; m: number; s: number } | undefined {
  if (v.t === 'null') return undefined;
  const str = asText(v).trim();
  if (!str) return undefined;
  // Extract time part if timestamp
  const m = /(?:^|[T\s])(-?\d{1,4}):(\d{1,2})(?::(\d{1,2}))?(?:\s*(AM|PM))?$/i.exec(str);
  if (!m) return undefined;
  let h = Number(m[1]);
  const mi = Number(m[2]);
  const s = m[3] ? Number(m[3]) : 0;
  const ampm = m[4]?.toUpperCase();
  if (ampm === 'PM' && h >= 1 && h < 12) h += 12;
  if (ampm === 'AM' && h === 12) h = 0;
  return { h, m: mi, s };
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

type Aggregate = 'Sum' | 'Count' | 'Average' | 'List' | 'StDev';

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
    case 'Average': {
      let total = '0';
      let count = 0;
      aggregateValues(ctx, p, args, (v) => {
        const n = asNumber(v);
        if (n !== undefined) { total = addDecimal(total, n); count++; }
      });
      return count === 0 ? NULL : num(divDecimal(total, String(count)));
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
      return scriptGet(ctx, n.param);
    case 'var': {
      const lower = n.name.toLowerCase();
      if (ctx.locals?.has(lower)) return ctx.locals.get(lower)!;
      const jsonType = JSON_TYPE_CONSTANTS.get(lower);
      if (jsonType !== undefined) return num(String(jsonType));
      if (!isScriptVariableName(n.name)) throw new CalcRefusal('unbound-name');
      return ctx.variables?.get(lower) ?? NULL;
    }
    case 'let': {
      const locals = new Map(ctx.locals ?? []);
      const childCtx: CalcContext = { ...ctx, locals };
      for (const [rawName, valNode] of n.binds) {
        const val = evalNode(childCtx, p, valNode);
        const lower = rawName.trim().toLowerCase();
        if (rawName.trim().startsWith('$') && ctx.variables) {
          ctx.variables.set(lower, val);
        } else {
          locals.set(lower, val);
        }
      }
      return evalNode(childCtx, p, n.body);
    }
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
        case 'Average': return aggregate(ctx, p, args, 'Average');
        case 'List': return aggregate(ctx, p, args, 'List');
        case 'StDev': return aggregate(ctx, p, args, 'StDev');
        case 'While': {
          if (args.length !== 2 || args[0].k !== 'let' || args[1].k !== 'let') throw new CalcRefusal('While-arity');
          const locals = new Map(ctx.locals ?? []);
          const wCtx: CalcContext = { ...ctx, locals };
          for (const [rawName, valNode] of args[0].binds) {
            const val = evalNode(wCtx, p, valNode);
            const lower = rawName.trim().toLowerCase();
            if (rawName.trim().startsWith('$') && ctx.variables) ctx.variables.set(lower, val);
            else locals.set(lower, val);
          }
          let iters = 0;
          const MAX_WHILE_ITERS = 10_000;
          while (truthy(evalNode(wCtx, p, args[0].body))) {
            if (++iters > MAX_WHILE_ITERS) throw new CalcRefusal('while-iteration-limit');
            for (const [rawName, valNode] of args[1].binds) {
              const val = evalNode(wCtx, p, valNode);
              const lower = rawName.trim().toLowerCase();
              if (rawName.trim().startsWith('$') && ctx.variables) ctx.variables.set(lower, val);
              else locals.set(lower, val);
            }
          }
          return evalNode(wCtx, p, args[1].body);
        }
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
      return scriptFunction(ctx, p, n.name, args);
    }
    default:
      throw new CalcRefusal('formula-node-not-supported');
  }
}

// ---- Wave U1A script-mode Get parameters and functions ----
// Admitted only by prepare(..., { scriptMode: true }) (capabilities.ts SCRIPT_GET_PARAMS / SCRIPT_FUNCTIONS).
// Declared semantics, FileMaker parity NOT ASSESSED: text positions count Unicode code points; Position and
// PatternCount match case-insensitively (PatternCount counts overlapping matches); Substitute is case-sensitive;
// value lists split on CR, LF or CRLF and drop one trailing empty value; Round is half away from zero; Mod takes the
// divisor's sign; JSON output is compact with object keys sorted; malformed JSON yields FileMaker's "? ..." error text.
// Get ( CurrentDate / CurrentTime / CurrentTimestamp ) read the frozen evaluation time in UTC (no client time zone
// is known); Get ( SystemPlatform ) is 4 (FileMaker WebDirect, the closest browser-client platform).

const textValue = (t: string): CalcValue => {
  if (t.length > LIMITS.maxTextLength) throw new CalcRefusal('text-size-budget');
  return t === '' ? NULL : { t: 'text', v: t };
};

function scriptGet(ctx: CalcContext, param: string): CalcValue {
  const h = ctx.host;
  switch (param) {
    case 'ScriptParameter': return textValue(h.scriptParameter ?? '');
    case 'ScriptResult': return textValue(h.scriptResult ?? '');
    case 'LastError': return num(String(h.lastError ?? 0));
    case 'LastErrorDetail': return textValue(h.lastErrorDetail ?? '');
    case 'LayoutName':
      if (h.layoutName === undefined) throw new CalcRefusal('get-layout-name-unavailable');
      return textValue(h.layoutName);
    case 'TotalRecordCount':
      if (h.totalRecordCount === undefined) throw new CalcRefusal('get-total-record-count-unavailable');
      return num(String(h.totalRecordCount));
    case 'SystemPlatform': return num('4');
    case 'UUID': return textValue(randomUUID().toUpperCase());
    case 'UUIDNumber': {
      const hex = randomUUID().replace(/-/g, '');
      return num(BigInt(`0x${hex}`).toString());
    }
    case 'RecordID':
      return ctx.record ? num(String(ctx.record.id)) : NULL;
    case 'CurrentDate': case 'CurrentTime': case 'CurrentTimestamp': case 'CurrentHostTimestamp': {
      const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(ctx.evaluationTime);
      if (!m) throw new CalcRefusal('evaluation-time-unavailable');
      if (param === 'CurrentDate') return { t: 'date', v: m[1] };
      if (param === 'CurrentTime') return { t: 'time', v: m[2] };
      return { t: 'timestamp', v: `${m[1]} ${m[2]}` };
    }
  }
  throw new CalcRefusal('get-function-not-supported');
}

const chars = (t: string): string[] => Array.from(t);
const lowerChars = (t: string): string[] => Array.from(t, (c) => c.toLowerCase());

/** Integer argument (truncated toward zero); empty is 0. Bounded to a safe range. */
function intArg(v: CalcValue): number {
  const d = asNumber(v);
  if (d === undefined) return 0;
  const i = d.split('.')[0];
  const n = Number(i === '-0' ? '0' : i);
  if (!Number.isSafeInteger(n)) throw new CalcRefusal('integer-argument-range');
  return n;
}

function splitValues(t: string): string[] {
  if (t === '') return [];
  const out = t.split(/\r\n|\r|\n/);
  if (out.length && out[out.length - 1] === '') out.pop();
  return out;
}
const joinValues = (vs: string[]): CalcValue => textValue(vs.length ? vs.join('\r') + '\r' : '');

function matchAt(hay: string[], needle: string[], at: number): boolean {
  for (let j = 0; j < needle.length; j++) if (hay[at + j] !== needle[j]) return false;
  return true;
}

function position(text: string, search: string, start: number, occurrence: number): number {
  const hay = lowerChars(text), needle = lowerChars(search);
  if (!needle.length || occurrence === 0 || start < 1 || start > hay.length) return 0;
  let seen = 0;
  if (occurrence > 0) {
    for (let i = start - 1; i + needle.length <= hay.length; i++) if (matchAt(hay, needle, i) && ++seen === occurrence) return i + 1;
  } else {
    for (let i = Math.min(start - 1, hay.length - needle.length); i >= 0; i--) if (matchAt(hay, needle, i) && ++seen === -occurrence) return i + 1;
  }
  return 0;
}

/** Round a decimal to `places` fractional digits (negative: tens, hundreds, ...). */
function roundDecimal(d: string, places: number, mode: 'round' | 'floor' | 'ceiling'): string {
  if (Math.abs(places) > 400) throw new CalcRefusal('round-places-range');
  const { n, s } = parts(d);
  if (s <= places) return d;
  const div = 10n ** BigInt(s - places);
  let q = n / div;
  const r = n % div;
  if (mode === 'round') { if ((r < 0n ? -r : r) * 2n >= div) q += n < 0n ? -1n : 1n; }
  else if (mode === 'floor') { if (r < 0n) q -= 1n; }
  else if (r > 0n) q += 1n;
  return places >= 0 ? text(q, places) : text(q * 10n ** BigInt(-places), 0);
}

function modDecimal(a: string, b: string): string {
  const x = parts(a), y = parts(b);
  const s = Math.max(x.s, y.s);
  const X = x.n * 10n ** BigInt(s - x.s), Y = y.n * 10n ** BigInt(s - y.s);
  if (Y === 0n) throw new CalcRefusal('division-by-zero');
  let r = X % Y;
  if (r !== 0n && (r < 0n) !== (Y < 0n)) r += Y;
  return text(r, s);
}

function getAsNumber(v: CalcValue): CalcValue {
  if (v.t === 'number' || v.t === 'null') return v;
  const t = asText(v);
  const exact = canonicalDecimal(t.trim());
  if (exact !== undefined) return num(exact);
  let digits = '', dot = false, neg = false;
  for (const c of t) {
    if (c >= '0' && c <= '9') digits += c;
    else if (c === '.' && !dot) { dot = true; digits += digits ? '.' : '0.'; }
    else if (c === '-' && !/\d/.test(digits)) neg = true;
  }
  if (!/\d/.test(digits)) return NULL;
  const d = canonicalDecimal((neg ? '-' : '') + digits.replace(/\.$/, ''));
  return d === undefined ? NULL : num(d);
}

// ---- JSON (bounded) ----
const MAX_JSON_DEPTH = 64;
class JsonRaw {
  readonly raw: string;
  constructor(raw: string) { this.raw = raw; }
}
type Json = null | boolean | number | string | JsonRaw | Json[] | { [k: string]: Json };
type JsonResult = { ok: true; value: Json } | { ok: false; error: string };

function jsonDepth(t: string): number {
  let depth = 0, max = 0, inStr = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') { if (++depth > max) max = depth; }
    else if (c === '}' || c === ']') depth--;
  }
  return max;
}

function parseJson(t: string): JsonResult {
  if (t.length > LIMITS.maxTextLength) throw new CalcRefusal('text-size-budget');
  if (jsonDepth(t) > MAX_JSON_DEPTH) throw new CalcRefusal('json-depth-budget');
  try {
    return { ok: true, value: JSON.parse(t) as Json };
  } catch (e) {
    return { ok: false, error: `? ${e instanceof Error ? e.message : 'Invalid JSON'}` };
  }
}

function serializeJson(v: Json, depth = 0): string {
  if (depth > MAX_JSON_DEPTH) throw new CalcRefusal('json-depth-budget');
  if (v === null) return 'null';
  if (v instanceof JsonRaw) return v.raw;
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') return Number.isFinite(v) ? (canonicalDecimal(String(v)) ?? String(v)) : 'null';
  if (Array.isArray(v)) return `[${v.map((x) => serializeJson(x, depth + 1)).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${serializeJson(v[k], depth + 1)}`).join(',')}}`;
}

/** "a.b[2].c", "[0]", "" (root) -> path. */
function jsonPath(key: string): (string | number)[] | undefined {
  const out: (string | number)[] = [];
  const re = /\[(\d+)\]|\.?([^.[\]]+)/y;
  let i = 0;
  while (i < key.length) {
    re.lastIndex = i;
    const m = re.exec(key);
    if (!m || m[0] === '') return undefined;
    out.push(m[1] !== undefined ? Number(m[1]) : m[2]);
    i = re.lastIndex;
  }
  return out;
}

function jsonAt(root: Json, path: (string | number)[]): Json | undefined {
  let cur: Json | undefined = root;
  for (const k of path) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || cur instanceof JsonRaw) return undefined;
    if (typeof k === 'number') { if (!Array.isArray(cur)) return undefined; cur = cur[k]; }
    else { if (Array.isArray(cur) || !Object.hasOwn(cur, k)) return undefined; cur = (cur as Record<string, Json>)[k]; }
  }
  return cur;
}

function jsonToCalc(v: Json | undefined): CalcValue {
  if (v === undefined || v === null) return NULL;
  if (typeof v === 'string') return textValue(v);
  if (typeof v === 'boolean') return num(v ? '1' : '0');
  if (typeof v === 'number') return Number.isFinite(v) ? num(canonicalDecimal(String(v)) ?? '0') : NULL;
  return textValue(serializeJson(v));
}
const jsonText = (v: Json): string => (typeof v === 'string' ? v : serializeJson(v));

function jsonContainer(ctx: CalcContext, p: Prepared, jsonArg: Node, key: Node | undefined): JsonResult & { path?: (string | number)[] } {
  const parsed = parseJson(asText(evalNode(ctx, p, jsonArg)));
  if (!parsed.ok) return parsed;
  const path = jsonPath(key ? asText(evalNode(ctx, p, key)) : '');
  if (!path) return { ok: false, error: '? Invalid JSON key' };
  return { ...parsed, path };
}

function jsonSetValue(value: CalcValue, type: number): JsonResult {
  switch (type) {
    case 1: return { ok: true, value: asText(value) };
    case 2: {
      const d = asNumber(value);
      return { ok: true, value: d === undefined ? null : new JsonRaw(d) };
    }
    case 5: return { ok: true, value: truthy(value) };
    case 6: return { ok: true, value: null };
    case 0: case 3: case 4: {
      const t = asText(value);
      if (t === '' && type !== 0) return { ok: true, value: type === 3 ? {} : [] };
      const parsed = parseJson(t);
      if (!parsed.ok) return parsed;
      if (type === 3 && (parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value))) return { ok: false, error: '? Value is not a JSON object' };
      if (type === 4 && !Array.isArray(parsed.value)) return { ok: false, error: '? Value is not a JSON array' };
      return parsed;
    }
  }
  throw new CalcRefusal('json-type-unsupported');
}

function jsonSet(root: Json, path: (string | number)[], value: Json): Json | undefined {
  if (!path.length) return value;
  const fresh = (k: string | number): Json => (typeof k === 'number' ? [] : {});
  let base: Json = root === null || typeof root !== 'object' || root instanceof JsonRaw ? fresh(path[0]) : root;
  const top = base;
  for (let i = 0; i < path.length; i++) {
    const k = path[i];
    const last = i === path.length - 1;
    if (typeof k === 'number') {
      if (!Array.isArray(base)) return undefined;
      if (k > 100_000) throw new CalcRefusal('json-index-budget');
      while (base.length < k) base.push(null);
      if (last) base[k] = value;
      else {
        const nx: Json = base[k];
        base[k] = nx !== null && typeof nx === 'object' && !(nx instanceof JsonRaw) && Array.isArray(nx) === (typeof path[i + 1] === 'number') ? nx : fresh(path[i + 1]);
        base = base[k];
      }
    } else {
      if (Array.isArray(base) || base === null || typeof base !== 'object' || base instanceof JsonRaw) return undefined;
      const obj = base as Record<string, Json>;
      if (last) obj[k] = value;
      else {
        const nx: Json | undefined = Object.hasOwn(obj, k) ? obj[k] : undefined;
        obj[k] = nx !== undefined && nx !== null && typeof nx === 'object' && !(nx instanceof JsonRaw) && Array.isArray(nx) === (typeof path[i + 1] === 'number') ? nx : fresh(path[i + 1]);
        base = obj[k];
      }
    }
  }
  return top;
}

function scriptFunction(ctx: CalcContext, p: Prepared, name: string, args: Node[]): CalcValue {
  const arity = (min: number, max = min) => { if (args.length < min || args.length > max) throw new CalcRefusal(`${name}-arity`); };
  const need = (n: number) => arity(n);
  const V = (i: number) => evalNode(ctx, p, args[i]);
  const T = (i: number) => asText(evalNode(ctx, p, args[i]));
  const I = (i: number) => intArg(evalNode(ctx, p, args[i]));
  if (args.length === 0 && JSON_TYPE_CONSTANTS.has(name.toLowerCase())) return num(String(JSON_TYPE_CONSTANTS.get(name.toLowerCase())));
  switch (name) {
    case 'Left': { arity(2); const c = chars(T(0)); return textValue(c.slice(0, Math.max(0, I(1))).join('')); }
    case 'Right': { arity(2); const c = chars(T(0)); const k = Math.max(0, I(1)); return textValue(k ? c.slice(-k).join('') : ''); }
    case 'Middle': {
      arity(3);
      const c = chars(T(0));
      const start = Math.max(1, I(1)), k = Math.max(0, I(2));
      return textValue(c.slice(start - 1, start - 1 + k).join(''));
    }
    case 'Position': { arity(4); return num(String(position(T(0), T(1), I(2), I(3)))); }
    case 'PatternCount': {
      arity(2);
      const hay = lowerChars(T(0)), needle = lowerChars(T(1));
      let count = 0;
      if (needle.length) for (let i = 0; i + needle.length <= hay.length; i++) { if ((i & 1023) === 0) step(ctx); if (matchAt(hay, needle, i)) count++; }
      return num(String(count));
    }
    case 'Substitute': {
      if (args.length < 2) throw new CalcRefusal('Substitute-arity');
      let t = T(0);
      const pairs: [Node, Node][] = [];
      if (args.length === 3 && args[1].k !== 'call') pairs.push([args[1], args[2]]);
      else if (args.length === 3 && args[1].k === 'call' && args[1].name !== '[]') pairs.push([args[1], args[2]]);
      else for (const a of args.slice(1)) {
        if (a.k !== 'call' || a.name !== '[]' || a.args.length !== 2) throw new CalcRefusal('Substitute-arity');
        pairs.push([a.args[0], a.args[1]]);
      }
      for (const [s, r] of pairs) {
        const search = asText(evalNode(ctx, p, s)), repl = asText(evalNode(ctx, p, r));
        if (search === '') continue;
        const parts = t.split(search);
        if (t.length + (parts.length - 1) * Math.max(0, repl.length - search.length) > LIMITS.maxTextLength) throw new CalcRefusal('text-size-budget');
        t = parts.join(repl);
      }
      return textValue(t);
    }
    case 'ValueCount': { arity(1); return num(String(splitValues(T(0)).length)); }
    case 'GetValue': { arity(2); const v = splitValues(T(0))[I(1) - 1]; return textValue(v ?? ''); }
    case 'LeftValues': { arity(2); return joinValues(splitValues(T(0)).slice(0, Math.max(0, I(1)))); }
    case 'RightValues': { arity(2); const vs = splitValues(T(0)); const k = Math.max(0, I(1)); return joinValues(k ? vs.slice(-k) : []); }
    case 'MiddleValues': {
      arity(3);
      const vs = splitValues(T(0));
      const start = Math.max(1, I(1)), k = Math.max(0, I(2));
      return joinValues(vs.slice(start - 1, start - 1 + k));
    }
    case 'FilterValues': {
      arity(2);
      const keep = new Set(splitValues(T(1)).map((v) => v.toLowerCase()));
      return joinValues(splitValues(T(0)).filter((v) => keep.has(v.toLowerCase())));
    }
    case 'Char': {
      arity(1);
      const d = asNumber(evalNode(ctx, p, args[0]));
      if (d === undefined) return NULL;
      let n = BigInt(d.split('.')[0].replace('-', ''));
      let out = '';
      while (n > 0n) {
        const cp = Number(n % 100000n);
        n /= 100000n;
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new CalcRefusal('char-code-range');
        if (cp) out += String.fromCodePoint(cp);
        if (out.length > LIMITS.maxTextLength) throw new CalcRefusal('text-size-budget');
      }
      return textValue(out);
    }
    case 'Code': {
      arity(1);
      const c = chars(T(0));
      if (!c.length) return NULL;
      if (c.length > 10_000) throw new CalcRefusal('text-size-budget');
      let n = 0n;
      for (let i = c.length - 1; i >= 0; i--) n = n * 100000n + BigInt(c[i].codePointAt(0)!);
      return num(n.toString());
    }
    case 'Mod': {
      arity(2);
      const a = asNumber(evalNode(ctx, p, args[0])), b = asNumber(evalNode(ctx, p, args[1]));
      if (b === undefined) throw new CalcRefusal('division-by-zero');
      return num(modDecimal(a ?? '0', b));
    }
    case 'Round': {
      arity(2);
      const a = asNumber(evalNode(ctx, p, args[0]));
      return a === undefined ? NULL : num(roundDecimal(a, I(1), 'round'));
    }
    case 'Ceiling': case 'Floor': {
      arity(1);
      const a = asNumber(evalNode(ctx, p, args[0]));
      return a === undefined ? NULL : num(roundDecimal(a, 0, name === 'Floor' ? 'floor' : 'ceiling'));
    }
    case 'Min': case 'Max': {
      if (!args.length) throw new CalcRefusal(`${name}-arity`);
      let best: string | undefined;
      for (const a of args) {
        const v = asNumber(evalNode(ctx, p, a));
        if (v === undefined) continue;
        if (best === undefined || (name === 'Min' ? compareDecimal(v, best) < 0 : compareDecimal(v, best) > 0)) best = v;
      }
      return best === undefined ? NULL : num(best);
    }
    case 'Exact': { arity(2); return bool(T(0) === T(1)); }
    case 'GetAsText': { arity(1); return textValue(T(0)); }
    case 'GetAsNumber': { arity(1); return getAsNumber(evalNode(ctx, p, args[0])); }
    case 'Choose': {
      if (args.length < 2) throw new CalcRefusal('Choose-arity');
      const i = I(0);
      return i >= 0 && i + 1 < args.length ? evalNode(ctx, p, args[i + 1]) : NULL;
    }
    case 'JSONGetElement': {
      arity(2);
      const c = jsonContainer(ctx, p, args[0], args[1]);
      if (!c.ok) return textValue(c.error);
      return jsonToCalc(jsonAt(c.value, c.path!));
    }
    case 'JSONListKeys': case 'JSONListValues': {
      arity(2);
      const c = jsonContainer(ctx, p, args[0], args[1]);
      if (!c.ok) return textValue(c.error);
      const at = jsonAt(c.value, c.path!);
      if (at === undefined || at === null || typeof at !== 'object' || at instanceof JsonRaw) return textValue('? Element is not an object or array');
      if (name === 'JSONListKeys') return textValue((Array.isArray(at) ? at.map((_, i) => String(i)) : Object.keys(at).sort()).join('\r'));
      const vals = Array.isArray(at) ? at : Object.keys(at).sort().map((k) => (at as Record<string, Json>)[k]);
      return textValue(vals.map(jsonText).join('\r'));
    }
    case 'JSONSetElement': {
      if (args.length < 2) throw new CalcRefusal('JSONSetElement-arity');
      const triples: [Node, Node, Node][] = [];
      if (args.length === 4 && !(args[1].k === 'call' && args[1].name === '[]')) triples.push([args[1], args[2], args[3]]);
      else for (const a of args.slice(1)) {
        if (a.k !== 'call' || a.name !== '[]' || a.args.length !== 3) throw new CalcRefusal('JSONSetElement-arity');
        triples.push([a.args[0], a.args[1], a.args[2]]);
      }
      const src = T(0);
      let root: Json;
      if (src.trim() === '') root = null;
      else {
        const parsed = parseJson(src);
        if (!parsed.ok) return textValue(parsed.error);
        root = parsed.value;
      }
      for (const [k, v, ty] of triples) {
        const path = jsonPath(asText(evalNode(ctx, p, k)));
        if (!path) return textValue('? Invalid JSON key');
        const value = jsonSetValue(evalNode(ctx, p, v), intArg(evalNode(ctx, p, ty)));
        if (!value.ok) return textValue(value.error);
        const next = jsonSet(root, path, value.value);
        if (next === undefined) return textValue('? Key does not match the JSON structure');
        root = next;
      }
      return textValue(root === null ? '{}' : serializeJson(root));
    }
    case 'JSONDeleteElement': {
      need(2);
      const src = T(0);
      if (src.trim() === '') return textValue('{}');
      const parsed = parseJson(src);
      if (!parsed.ok) return textValue(parsed.error);
      const path = jsonPath(T(1));
      if (!path || path.length === 0) return textValue('? Invalid JSON key');
      const del = (cur: Json, segs: Array<string | number>): Json => {
        if (segs.length === 0 || cur === null || typeof cur !== 'object') return cur;
        const [head, ...rest] = segs;
        if (Array.isArray(cur)) {
          const idx = typeof head === 'number' ? head : Number(head);
          if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return cur;
          if (rest.length === 0) return [...cur.slice(0, idx), ...cur.slice(idx + 1)];
          const copy = [...cur];
          copy[idx] = del(copy[idx], rest);
          return copy;
        }
        const key = String(head);
        if (!(key in cur)) return cur;
        if (rest.length === 0) {
          const out: Record<string, Json> = {};
          for (const [k, v] of Object.entries(cur)) if (k !== key) out[k] = v;
          return out;
        }
        return { ...cur, [key]: del(cur[key], rest) };
      };
      return textValue(serializeJson(del(parsed.value, path)));
    }
    case 'JSONFormatElements': {
      need(1);
      const src = T(0);
      if (src.trim() === '') return NULL;
      const parsed = parseJson(src);
      if (!parsed.ok) return textValue(parsed.error);
      return textValue(JSON.stringify(parsed.value, null, '\t'));
    }
    case 'JSONGetElementType': {
      need(2);
      const parsed = parseJson(T(0));
      if (!parsed.ok) return textValue(parsed.error);
      const keyStr = T(1);
      let target: Json | undefined = parsed.value;
      if (keyStr !== '') {
        const path = jsonPath(keyStr);
        if (!path) return textValue('? Invalid JSON key');
        target = jsonAt(parsed.value, path);
      }
      if (target === undefined) return num('0');
      if (target === null) return num('6');
      if (typeof target === 'string') return num('1');
      if (typeof target === 'number') return num('2');
      if (typeof target === 'boolean') return num('5');
      if (Array.isArray(target)) return num('4');
      return num('3');
    }
    case 'Div': {
      need(2);
      const a = asNumber(V(0)), b = asNumber(V(1));
      if (b === undefined || b === '0') throw new CalcRefusal('division-by-zero');
      const q = divDecimal(a ?? '0', b);
      const i = q.split('.')[0];
      return num(i === '-0' ? '0' : i);
    }
    case 'Random': {
      if (args.length !== 0) throw new CalcRefusal('Random-arity');
      return num(Math.random().toFixed(16).replace(/0+$/, '').replace(/\.$/, ''));
    }
    case 'Filter': {
      need(2);
      const allowed = new Set(chars(T(1)));
      return textValue(chars(T(0)).filter((c) => allowed.has(c)).join(''));
    }
    case 'Proper': {
      need(1);
      return textValue(T(0).toLowerCase().replace(/(^|[^a-z0-9])([a-z])/g, (_, sep, ch) => `${sep}${ch.toUpperCase()}`));
    }
    case 'TrimAll': {
      if (args.length < 1 || args.length > 3) throw new CalcRefusal('TrimAll-arity');
      const trimSpaces = args.length >= 2 ? truthy(V(1)) : true;
      let s = T(0);
      if (trimSpaces) s = s.trim().replace(/[ \t]+/g, ' ');
      return textValue(s);
    }
    case 'Quote': {
      need(1);
      const escaped = T(0).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\¶');
      return textValue(`"${escaped}"`);
    }
    case 'SerialIncrement': {
      need(2);
      const src = T(0);
      const inc = intArg(V(1));
      const m = /^(.*?)(\d+)([^\d]*)$/.exec(src);
      if (!m) return textValue(src);
      const width = m[2].length;
      const next = Math.max(0, Number(m[2]) + inc);
      const padded = String(next).padStart(width, '0');
      return textValue(`${m[1]}${padded}${m[3]}`);
    }
    case 'WordCount': {
      need(1);
      const words = T(0).match(/[\p{L}\p{N}'-]+/gu) ?? [];
      return num(String(words.length));
    }
    case 'LeftWords': {
      need(2);
      const words = T(0).match(/[\p{L}\p{N}'-]+/gu) ?? [];
      const n = Math.max(0, intArg(V(1)));
      return textValue(words.slice(0, n).join(' '));
    }
    case 'RightWords': {
      need(2);
      const words = T(0).match(/[\p{L}\p{N}'-]+/gu) ?? [];
      const n = Math.max(0, intArg(V(1)));
      return textValue(n === 0 ? '' : words.slice(-n).join(' '));
    }
    case 'MiddleWords': {
      need(3);
      const words = T(0).match(/[\p{L}\p{N}'-]+/gu) ?? [];
      const start = Math.max(1, intArg(V(1))) - 1;
      const count = Math.max(0, intArg(V(2)));
      return textValue(words.slice(start, start + count).join(' '));
    }
    case 'Base64Encode': {
      need(1);
      return textValue(Buffer.from(T(0), 'utf8').toString('base64'));
    }
    case 'Base64Decode': {
      if (args.length < 1 || args.length > 2) throw new CalcRefusal('Base64Decode-arity');
      return textValue(Buffer.from(T(0).replace(/\s+/g, ''), 'base64').toString('utf8'));
    }
    case 'Date': {
      need(3);
      const month = intArg(V(0)), day = intArg(V(1)), year = intArg(V(2));
      const d = new Date(Date.UTC(year, month - 1, day));
      if (Number.isNaN(d.getTime())) return textValue('?');
      const y = String(d.getUTCFullYear()).padStart(4, '0');
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dy = String(d.getUTCDate()).padStart(2, '0');
      return { t: 'date', v: `${y}-${m}-${dy}` };
    }
    case 'Time': {
      need(3);
      const totalSec = intArg(V(0)) * 3600 + intArg(V(1)) * 60 + intArg(V(2));
      const neg = totalSec < 0;
      const abs = Math.abs(totalSec);
      const h = Math.floor(abs / 3600);
      const m = Math.floor((abs % 3600) / 60);
      const s = abs % 60;
      return { t: 'time', v: `${neg ? '-' : ''}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` };
    }
    case 'Timestamp': {
      need(2);
      const dv = parseDateValue(V(0));
      const tv = parseTimeValue(V(1));
      if (!dv || !tv) return textValue('?');
      const y = String(dv.getUTCFullYear()).padStart(4, '0');
      const m = String(dv.getUTCMonth() + 1).padStart(2, '0');
      const dy = String(dv.getUTCDate()).padStart(2, '0');
      const h = String(tv.h).padStart(2, '0');
      const mi = String(tv.m).padStart(2, '0');
      const s = String(tv.s).padStart(2, '0');
      return { t: 'timestamp', v: `${y}-${m}-${dy} ${h}:${mi}:${s}` };
    }
    case 'GetAsDate': {
      need(1);
      const dv = parseDateValue(V(0));
      if (!dv) return NULL;
      const y = String(dv.getUTCFullYear()).padStart(4, '0');
      const m = String(dv.getUTCMonth() + 1).padStart(2, '0');
      const dy = String(dv.getUTCDate()).padStart(2, '0');
      return { t: 'date', v: `${y}-${m}-${dy}` };
    }
    case 'GetAsTime': {
      need(1);
      const tv = parseTimeValue(V(0));
      if (!tv) return NULL;
      return { t: 'time', v: `${String(tv.h).padStart(2, '0')}:${String(tv.m).padStart(2, '0')}:${String(tv.s).padStart(2, '0')}` };
    }
    case 'GetAsTimestamp': {
      need(1);
      const v = V(0);
      if (v.t === 'timestamp') return v;
      const dv = parseDateValue(v);
      if (!dv) return NULL;
      const tv = parseTimeValue(v) ?? { h: 0, m: 0, s: 0 };
      const y = String(dv.getUTCFullYear()).padStart(4, '0');
      const m = String(dv.getUTCMonth() + 1).padStart(2, '0');
      const dy = String(dv.getUTCDate()).padStart(2, '0');
      return { t: 'timestamp', v: `${y}-${m}-${dy} ${String(tv.h).padStart(2, '0')}:${String(tv.m).padStart(2, '0')}:${String(tv.s).padStart(2, '0')}` };
    }
    case 'Year': {
      need(1);
      const dv = parseDateValue(V(0));
      return dv ? num(String(dv.getUTCFullYear())) : NULL;
    }
    case 'Month': {
      need(1);
      const dv = parseDateValue(V(0));
      return dv ? num(String(dv.getUTCMonth() + 1)) : NULL;
    }
    case 'Day': {
      need(1);
      const dv = parseDateValue(V(0));
      return dv ? num(String(dv.getUTCDate())) : NULL;
    }
    case 'DayOfWeek': {
      need(1);
      const dv = parseDateValue(V(0));
      return dv ? num(String(dv.getUTCDay() + 1)) : NULL;
    }
    case 'DayName': {
      need(1);
      const dv = parseDateValue(V(0));
      const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      return dv ? textValue(names[dv.getUTCDay()]) : NULL;
    }
    case 'MonthName': {
      need(1);
      const dv = parseDateValue(V(0));
      const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
      return dv ? textValue(names[dv.getUTCMonth()]) : NULL;
    }
    case 'Hour': {
      need(1);
      const tv = parseTimeValue(V(0));
      return tv ? num(String(tv.h)) : NULL;
    }
    case 'Minute': {
      need(1);
      const tv = parseTimeValue(V(0));
      return tv ? num(String(tv.m)) : NULL;
    }
    case 'Seconds': {
      need(1);
      const tv = parseTimeValue(V(0));
      return tv ? num(String(tv.s)) : NULL;
    }
    case '[]': throw new CalcRefusal('bracket-list-outside-function');
  }
  throw new CalcRefusal('function-not-supported');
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
