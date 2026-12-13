// Display text for typed values under a layout object's decoded data format (CP2). Only number options with
// declared semantics are applied; other formats return undefined and the caller shows the value as stored
// with a capability reason. Rounding of fixed decimals is half away from zero (modelled; parity NOT ASSESSED).
import type { NumberFormat } from '../native/presentation-types.ts';
import type { NativeValue } from '../native/types.ts';

function roundFixed(v: string, decimals: number): string {
  const neg = v.startsWith('-');
  const [i, f = ''] = v.replace('-', '').split('.');
  let digits = BigInt(i + f.slice(0, decimals).padEnd(decimals, '0'));
  if ((f[decimals] ?? '0') >= '5') digits += 1n;
  let t = digits.toString().padStart(decimals + 1, '0');
  const int = decimals ? t.slice(0, -decimals) : t;
  const frac = decimals ? t.slice(-decimals) : '';
  t = frac ? `${int}.${frac}` : int;
  return (neg && /[1-9]/.test(t) ? '-' : '') + t;
}

function group(int: string, sep: string): string {
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
}

/** Formatted display, or undefined when the format uses options without declared semantics here. */
export function formatNumber(v: string, fmt: NumberFormat): string | undefined {
  if (fmt.boolean) return v === '0' ? fmt.boolean.false : fmt.boolean.true;
  if (fmt.negativeStyle !== undefined && fmt.negativeStyle !== 0) return undefined;
  if (fmt.outside) return undefined;
  if (fmt.blankIfZero && /^-?0(\.0*)?$/.test(v)) return '';
  let value = v;
  const percent = fmt.notation === '%';
  if (percent) {
    const [i, f = ''] = value.replace('-', '').split('.');
    const shifted = (i + f.padEnd(2, '0').slice(0, 2)).replace(/^0+(?=\d)/, '') + (f.length > 2 ? '.' + f.slice(2) : '');
    value = (value.startsWith('-') ? '-' : '') + shifted;
  }
  if (fmt.decimals !== undefined) value = roundFixed(value, fmt.decimals);
  const neg = value.startsWith('-');
  const [i, f] = value.replace('-', '').split('.');
  let body = fmt.thousands ? group(i, fmt.thousands) : i;
  if (f !== undefined) body += (fmt.decimalPoint || '.') + f;
  if (percent) body += '%';
  else if (fmt.notation) body = fmt.leading === false ? body + fmt.notation : fmt.notation + body;
  return (neg ? '-' : '') + body;
}

/** {value, display} for a cell; display follows the object's number format when it has one. */
export function display(v: NativeValue, number?: NumberFormat): { display: string; formatted: boolean } | undefined {
  switch (v.t) {
    case 'null': return { display: '', formatted: false };
    case 'unparsed': return undefined;
    case 'number': {
      if (!number) return { display: v.v, formatted: false };
      const d = formatNumber(v.v, number);
      return d === undefined ? undefined : { display: d, formatted: true };
    }
    default: return { display: v.v, formatted: false };
  }
}

// ---- dates and times (CP2-fix1) ----
// With no date/time format on the object, FileMaker shows the file's system format. The reader returns stored date,
// time and timestamp text in that format (Flicks: "2/15/2026 6:24:27 PM", matching the frozen CP0 values), so the
// stored text is the display. This equivalence is inferred from the public files, not decoded from a locale setting.
// With an object format, only the numeric date style (2) and the time options are applied; other date styles
// (month/day names, custom element lists) return undefined so the cell is an explicit refusal.

type DateFmt = { style: number; monthPad: string; dayPad: string; separator: string };
type TimeFmt = { minutes: boolean; seconds: boolean; h24: boolean; hourPad: string; minSecPad: string; separator: string; am: string; pm: string; prefix: boolean };

const pad = (n: string, p: string) => (n.length === 1 && p ? p + n : n);

export function formatDate(iso: string, fmt: DateFmt, order: string): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m || fmt.style !== 2) return undefined;
  const y = m[1], mo = pad(String(Number(m[2])), fmt.monthPad), d = pad(String(Number(m[3])), fmt.dayPad);
  const parts = order === 'DMY' ? [d, mo, y] : order === 'YMD' || order === 'ISO' ? [y, mo, d] : order === 'MDY' ? [mo, d, y] : undefined;
  return parts?.join(fmt.separator);
}

export function formatTime(iso: string, fmt: TimeFmt): string | undefined {
  const m = /^(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/.exec(iso);
  if (!m) return undefined;
  let h = Number(m[1]);
  let suffix = '';
  if (!fmt.h24) { suffix = h >= 12 ? fmt.pm : fmt.am; h = h % 12 || 12; }
  else if (fmt.am || fmt.pm) suffix = fmt.am || fmt.pm;
  let t = pad(String(h), fmt.hourPad);
  if (fmt.minutes) t += fmt.separator + pad(String(Number(m[2])), fmt.minSecPad);
  if (fmt.seconds) t += fmt.separator + pad(String(Number(m[3] ?? '0')), fmt.minSecPad) + (m[4] ?? '');
  if (!suffix) return t;
  return fmt.prefix ? `${suffix} ${t}` : `${t} ${suffix}`;
}

/**
 * Display for date/time/timestamp values: object format when set (date and time parts separately), else the stored
 * text (file system format). `undefined` = cannot display faithfully.
 */
export function displayTemporal(v: { t: 'date' | 'time' | 'timestamp'; v: string }, stored: string | undefined, fmt: { date?: Record<string, unknown>; time?: Record<string, unknown> } | undefined, order: string): string | undefined {
  const df = fmt?.date as DateFmt | undefined, tf = fmt?.time as TimeFmt | undefined;
  const storedParts = stored?.trim().split(/\s+(?=\d)/) ?? [];
  if (v.t === 'date') return df ? formatDate(v.v, df, order) : stored;
  if (v.t === 'time') return tf ? formatTime(v.v, tf) : stored;
  if (!df && !tf) return stored;
  const [date, time] = v.v.replace(/Z$/, '').split('T');
  const dPart = df ? formatDate(date, df, order) : storedParts[0];
  const tPart = tf ? formatTime(time ?? '00:00:00', tf) : stored?.trim().slice((storedParts[0] ?? '').length).trim();
  return dPart === undefined || tPart === undefined ? undefined : `${dPart} ${tPart}`;
}
