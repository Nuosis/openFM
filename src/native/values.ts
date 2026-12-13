// Typing stored FileMaker text into NativeValues, plus exact decimal helpers.
import { parseDate, parseTime, parseTimestamp, type DateStyle } from '../../vendor/fmp12-reader/src/index.ts';
import type { NativeType, NativeValue } from './types.ts';

const CLEAN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Canonical decimal text: no exponent, no leading zeros, no trailing fraction zeros, '-0' -> '0'. */
export function canonicalDecimal(text: string): string | undefined {
  const t = text.trim();
  if (!CLEAN_NUMBER.test(t)) return undefined;
  let sign = '';
  let body = t;
  if (body[0] === '+' || body[0] === '-') {
    if (body[0] === '-') sign = '-';
    body = body.slice(1);
  }
  let exp = 0;
  const e = body.search(/[eE]/);
  if (e >= 0) {
    exp = Number(body.slice(e + 1));
    body = body.slice(0, e);
    if (!Number.isSafeInteger(exp) || Math.abs(exp) > 400) return undefined;
  }
  let [int, frac = ''] = body.split('.');
  let digits = int + frac;
  let point = int.length + exp;
  if (point < 0) {
    digits = '0'.repeat(-point) + digits;
    point = 0;
  }
  if (point > digits.length) digits = digits + '0'.repeat(point - digits.length);
  int = digits.slice(0, point).replace(/^0+/, '') || '0';
  frac = digits.slice(point).replace(/0+$/, '');
  const out = frac ? `${int}.${frac}` : int;
  return out === '0' ? '0' : sign + out;
}

/** Compare two canonical decimals exactly. */
export function compareDecimal(a: string, b: string): number {
  const neg = (x: string) => x.startsWith('-');
  if (neg(a) !== neg(b)) return neg(a) ? -1 : 1;
  const sign = neg(a) ? -1 : 1;
  const [ai, af = ''] = a.replace('-', '').split('.');
  const [bi, bf = ''] = b.replace('-', '').split('.');
  if (ai.length !== bi.length) return (ai.length < bi.length ? -1 : 1) * sign;
  if (ai !== bi) return (ai < bi ? -1 : 1) * sign;
  const n = Math.max(af.length, bf.length);
  const pa = af.padEnd(n, '0');
  const pb = bf.padEnd(n, '0');
  return pa === pb ? 0 : (pa < pb ? -1 : 1) * sign;
}

/** Stored text -> NativeValue for a field type and the file's date order. */
export function typeValue(text: string, type: NativeType, order: DateStyle): NativeValue {
  if (text === '') return { t: 'null' };
  switch (type) {
    case 'text':
      return { t: 'text', v: text };
    case 'number': {
      // Only clean decimal text is read as a number. FileMaker's own interpretation of other text (e.g. "v4.2") is
      // not established, so such values are decode errors rather than guessed numbers.
      const exact = canonicalDecimal(text);
      return exact !== undefined ? { t: 'number', v: exact } : { t: 'unparsed', raw: text, type };
    }
    case 'date': {
      const d = parseDate(text, order);
      return d ? { t: 'date', v: d } : { t: 'unparsed', raw: text, type };
    }
    case 'time': {
      const tm = parseTime(text);
      return tm ? { t: 'time', v: tm } : { t: 'unparsed', raw: text, type };
    }
    case 'timestamp': {
      const ts = parseTimestamp(text, order);
      return ts ? { t: 'timestamp', v: ts } : { t: 'unparsed', raw: text, type };
    }
    default:
      return { t: 'unparsed', raw: text, type };
  }
}
