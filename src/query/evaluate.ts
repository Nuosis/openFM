// Evaluate a typed $filter against native records, following FileMaker Server 21 as replayed from
// evidence/oracle/fms21 (docs/compatibility.md section 3): case-sensitive string equality, empty = null, SQL
// three-valued logic, exact decimal arithmetic.
// Stored text that cannot be read as its field type is a decode error for any operation that touches it, except
// the narrow FMS-supported entity projection and $orderby null handling for a stored scalar date with raw '?'.
// Temporal values compare by value; string positions count Unicode code points.
import { canonicalDecimal, compareDecimal } from '../native/values.ts';
import type { NativeRecord, NativeValue } from '../native/types.ts';
import type { Prop } from '../odata/metadata.ts';
import { QueryError, type Expr, type Kind } from './ast.ts';
import { collator } from './order.ts';

export type Scalar = { kind: Kind; v: string | boolean | null };
const NULL: Scalar = { kind: 'null', v: null };

/** A stored value that cannot be read as its field type: refused wherever it is needed outside the narrow scalar-date '?' exception. */
export function decodeError(field: string, type: string, recordId: number): QueryError {
  return new QueryError(501, '3', `${field} in record ${recordId} holds text that cannot be read as ${type}; operations that need this value are not supported`);
}

/** First repetition of a field as a filterable scalar. */
export function fieldScalar(r: NativeRecord, p: Prop): Scalar {
  const nv: NativeValue | undefined = r.values.get(p.fieldId)?.[0];
  if (!nv) return NULL;
  switch (nv.t) {
    case 'null':
      return NULL;
    case 'unparsed':
      throw decodeError(p.name, nv.type, r.id);
    case 'text':
      return { kind: 'string', v: nv.v };
    default:
      return { kind: nv.t, v: nv.v };
  }
}

export function isUnparsedQuestionDate(record: NativeRecord, prop: Prop): boolean {
  if (prop.type !== 'date' || prop.edm !== 'Edm.Date' || !prop.queryable || prop.calculation || prop.repetitions !== 1) return false;
  const reps = record.values.get(prop.fieldId);
  if (!reps || reps.length !== 1) return false;
  const entry = reps[0];
  return entry !== undefined && entry.t === 'unparsed' && entry.type === 'date' && entry.raw === '?';
}

function compare(a: Scalar, b: Scalar): number | undefined {
  if (a.v === null || b.v === null) return undefined;
  if (a.kind === 'number' && b.kind === 'number') return compareDecimal(a.v as string, b.v as string);
  if (a.kind === 'string' && b.kind === 'string') return collator.compare(a.v as string, b.v as string);
  const x = temporalKey(a), y = temporalKey(b);
  return x === y ? 0 : x < y ? -1 : 1;
}

/**
 * Canonical spelling for value comparison: dates gain T00:00:00, times/timestamps keep fixed-width integer parts and
 * a fraction without trailing zeros (09:00:00.000 = 09:00:00). Fixed widths make lexical order equal value order.
 */
export function temporalKey(s: Scalar): string {
  let v = String(s.v);
  if (s.kind === 'date') v += 'T00:00:00';
  if (s.kind === 'date' || s.kind === 'time' || s.kind === 'timestamp') {
    v = v.replace(/Z$/, '');
    const m = /^(.*?\d{2}:\d{2})(?::(\d{2}))?(?:\.(\d+))?$/.exec(v);
    if (m) {
      const frac = (m[3] ?? '').replace(/0+$/, '');
      v = `${m[1]}:${m[2] ?? '00'}${frac ? '.' + frac : ''}`;
    }
  }
  return v;
}

function equal(a: Scalar, b: Scalar): boolean {
  if (a.v === null || b.v === null) return a.v === null && b.v === null;
  if (a.kind === 'string' && b.kind === 'string') return a.v === b.v;
  return compare(a, b) === 0;
}

/** Unicode code points: length, indexof and substring all count in these units. */
const cp = (s: string) => [...s];
function cpIndexOf(hay: string, needle: string): number {
  const at = hay.indexOf(needle);
  return at < 0 ? -1 : [...hay.slice(0, at)].length;
}

const num = (n: number): Scalar => ({ kind: 'number', v: String(n) });
const str = (s: string | null): Scalar => (s === null ? NULL : { kind: 'string', v: s });

function intArg(s: Scalar): number | undefined {
  if (s.v === null) return undefined;
  const n = Number(s.v);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** Evaluation environment for lambdas (Nav/any, Nav/all): the related records of `r` through `nav`. */
export interface EvalEnv {
  related(nav: import('../odata/metadata.ts').NavProp, r: NativeRecord): NativeRecord[];
}

/** Exact decimal arithmetic on canonical decimal strings (division is computed to 15 significant digits). */
function decimalParts(v: string): { n: bigint; scale: number } {
  const neg = v.startsWith('-');
  const [i, f = ''] = v.replace('-', '').split('.');
  return { n: BigInt((neg ? '-' : '') + (i + f || '0')), scale: f.length };
}
function fromParts(n: bigint, scale: number): string {
  const neg = n < 0n;
  let digits = (neg ? -n : n).toString().padStart(scale + 1, '0');
  const int = digits.slice(0, digits.length - scale) || '0';
  const frac = digits.slice(digits.length - scale).replace(/0+$/, '');
  const out = frac ? `${int}.${frac}` : int;
  return out === '0' ? '0' : (neg ? '-' : '') + out;
}
function arith(op: string, x: string, y: string): string | null {
  const a = decimalParts(x), b = decimalParts(y);
  const scale = Math.max(a.scale, b.scale);
  const A = a.n * 10n ** BigInt(scale - a.scale), B = b.n * 10n ** BigInt(scale - b.scale);
  switch (op) {
    case 'add': return fromParts(A + B, scale);
    case 'sub': return fromParts(A - B, scale);
    case 'mul': return fromParts(a.n * b.n, a.scale + b.scale);
    case 'mod': return B === 0n ? null : fromParts(A % B, scale);
    case 'div': {
      if (B === 0n) return null;
      const q = Number(x) / Number(y);
      return Number.isFinite(q) ? String(Number(q.toPrecision(15))) : null;
    }
  }
  return null;
}
function roundDecimal(v: string, mode: 'round' | 'floor' | 'ceiling'): string {
  const { n, scale } = decimalParts(v);
  if (scale === 0) return v;
  const p = 10n ** BigInt(scale);
  let q = n / p;
  const r = n % p;
  if (mode === 'floor' && r < 0n) q -= 1n;
  if (mode === 'ceiling' && r > 0n) q += 1n;
  if (mode === 'round') {
    const twice = (r < 0n ? -r : r) * 2n;
    if (twice >= p) q += n < 0n ? -1n : 1n;
  }
  return q.toString() === '-0' ? '0' : q.toString();
}

export function value(e: Expr, r: NativeRecord, env?: EvalEnv): Scalar {
  switch (e.k) {
    case 'lit':
      return e.v === null ? NULL : { kind: e.kind, v: e.v };
    case 'rowid':
      return num(r.id);
    case 'prop':
      return fieldScalar(r, e.prop);
    case 'arith': {
      const a = value(e.a, r, env), b = value(e.b, r, env);
      if (a.v === null || b.v === null) return NULL;
      const v = arith(e.op, String(a.v), String(b.v));
      return v === null ? NULL : { kind: 'number', v };
    }
    case 'lambda': {
      if (!env) throw new Error('lambda needs an evaluation environment');
      const rel = env.related(e.nav, r);
      if (!e.pred) return { kind: 'bool', v: e.all ? true : rel.length > 0 };
      return { kind: 'bool', v: e.all ? rel.every((x) => test(e.pred!, x, env)) : rel.some((x) => test(e.pred!, x, env)) };
    }
    case 'call': {
      const args = e.args.map((a) => value(a, r, env));
      const [a, b] = args;
      const s = (x: Scalar) => (x.v === null ? null : String(x.v));
      switch (e.fn) {
        case 'contains': return { kind: 'bool', v: s(a) !== null && s(b) !== null && s(a)!.includes(s(b)!) };
        case 'startswith': return { kind: 'bool', v: s(a) !== null && s(b) !== null && s(a)!.startsWith(s(b)!) };
        case 'endswith': return { kind: 'bool', v: s(a) !== null && s(b) !== null && s(a)!.endsWith(s(b)!) };
        case 'tolower': return str(s(a)?.toLowerCase() ?? null);
        case 'toupper': return str(s(a)?.toUpperCase() ?? null);
        case 'trim': return str(s(a)?.trim() ?? null);
        case 'length': return s(a) === null ? NULL : num(cp(s(a)!).length);
        case 'indexof': return s(a) === null || s(b) === null ? NULL : num(cpIndexOf(s(a)!, s(b)!));
        case 'concat': return str((s(a) ?? '') + (s(b) ?? ''));
        case 'substring': {
          if (s(a) === null) return NULL;
          const from = intArg(b);
          const len = args[2] ? intArg(args[2]) : undefined;
          if (from === undefined || (args[2] && len === undefined)) return NULL;
          const chars = cp(s(a)!);
          return str((len === undefined ? chars.slice(Math.max(0, from)) : chars.slice(Math.max(0, from), Math.max(0, from) + Math.max(0, len))).join(''));
        }
        case 'year': case 'month': case 'day': {
          if (a.v === null) return NULL;
          const d = String(a.v);
          return num(Number(e.fn === 'year' ? d.slice(0, 4) : e.fn === 'month' ? d.slice(5, 7) : d.slice(8, 10)));
        }
        case 'hour': case 'minute': case 'second': {
          if (a.v === null) return NULL;
          const t = a.kind === 'timestamp' ? String(a.v).slice(11) : String(a.v);
          return num(Number(e.fn === 'hour' ? t.slice(0, 2) : e.fn === 'minute' ? t.slice(3, 5) : t.slice(6, 8)));
        }
        case 'round': case 'floor': case 'ceiling':
          return a.v === null ? NULL : { kind: 'number', v: roundDecimal(String(a.v), e.fn) };
        case 'fractionalseconds': {
          if (a.v === null) return NULL;
          const m = /\.(\d+)/.exec(String(a.v));
          return { kind: 'number', v: m ? `0.${m[1]}`.replace(/0+$/, '').replace(/\.$/, '') || '0' : '0' };
        }
        // FileMaker timestamps are wall-clock values; FMS 21 compares them with the host's local time (oracle r0/S1-03
        // row 59: at 06:58 host time, 13:14 and 14:00 the same day were not "lt now()").
        case 'now': return { kind: 'timestamp', v: localNow() };
        case 'mindatetime': return { kind: 'timestamp', v: '0001-01-01T00:00:00' };
        case 'maxdatetime': return { kind: 'timestamp', v: '9999-12-31T23:59:59' };
        case 'date': return a.v === null ? NULL : { kind: 'date', v: String(a.v).slice(0, 10) };
        case 'time': return a.v === null ? NULL : { kind: 'time', v: a.kind === 'timestamp' ? String(a.v).slice(11) : String(a.v) };
        case 'totaloffsetminutes': return a.v === null ? NULL : num(0);
        case 'cast': {
          const target = String(b.v);
          if (a.v === null) return NULL;
          if (target === 'string') return { kind: 'string', v: String(a.v) };
          if (target === 'number') { const d = canonicalDecimal(String(a.v)); return d === undefined ? NULL : { kind: 'number', v: d }; }
          if (target === 'date') return /^\d{4}-\d{2}-\d{2}/.test(String(a.v)) ? { kind: 'date', v: String(a.v).slice(0, 10) } : NULL;
          return NULL;
        }
      }
      throw new Error(`unhandled function ${e.fn}`);
    }
    default:
      return { kind: 'bool', v: test(e, r, env) };
  }
}

export function test(e: Expr, r: NativeRecord, env?: EvalEnv): boolean {
  return truth(e, r, env) === true;
}

/**
 * Three-valued (SQL) truth, as FileMaker Server 21 evaluates $filter: a comparison with an empty field is unknown
 * unless the other side is the null literal; `not` of unknown stays unknown (oracle r0/S1-03 rows 9 and 19: `City ne
 * 'Victoria'` and `not (City eq 'Victoria')` both exclude the record with an empty City; rows 37-42, `eq/ne null`).
 */
function truth(e: Expr, r: NativeRecord, env?: EvalEnv): boolean | undefined {
  switch (e.k) {
    case 'or': {
      const a = truth(e.a, r, env);
      if (a === true) return true;
      const b = truth(e.b, r, env);
      return b === true ? true : a === false && b === false ? false : undefined;
    }
    case 'and': {
      const a = truth(e.a, r, env);
      if (a === false) return false;
      const b = truth(e.b, r, env);
      return b === false ? false : a === true && b === true ? true : undefined;
    }
    case 'not': {
      const a = truth(e.a, r, env);
      return a === undefined ? undefined : !a;
    }
    case 'cmp': {
      const a = value(e.a, r, env);
      const b = value(e.b, r, env);
      const nullLiteral = isNullLiteral(e.a) || isNullLiteral(e.b);
      if (e.op === 'eq' || e.op === 'ne') {
        if (!nullLiteral && (a.v === null || b.v === null)) return undefined;
        return e.op === 'eq' ? equal(a, b) : !equal(a, b);
      }
      const c = compare(a, b);
      if (c === undefined) return undefined;
      return e.op === 'gt' ? c > 0 : e.op === 'ge' ? c >= 0 : e.op === 'lt' ? c < 0 : c <= 0;
    }
    case 'in': {
      const a = value(e.a, r, env);
      if (a.v === null) return undefined;
      return e.list.some((x) => equal(a, value(x, r, env)));
    }
    default: {
      const v = value(e, r, env);
      return v.kind === 'bool' ? v.v === true : undefined;
    }
  }
}

function localNow(): string {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 23);
}

const isNullLiteral = (e: Expr) => e.k === 'lit' && e.kind === 'null';
