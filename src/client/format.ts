// Display formatting of typed values. Numbers stay decimal strings: rounding and separators are done on digits,
// never through a JS Number. The browser formats; it never calculates business values.
import type { Typed } from './api.ts';

export interface NumberFormat {
  decimalPoint?: string;
  decimals?: number;
  thousands?: string;
  notation?: string;
  leading?: boolean;
  outside?: boolean;
  blankIfZero?: boolean;
  boolean?: { true: string; false: string };
}

/** Shown text for one typed value, or an explicit problem. */
export type Shown = { ok: true; text: string; notice?: string } | { ok: false; reason: string };

const DECIMAL = /^([+-])?(\d*)(?:\.(\d*))?$/;

export function formatNumber(raw: string, f?: NumberFormat): string {
  const m = DECIMAL.exec(raw.trim());
  if (!f || !m || (!m[2] && !m[3])) return raw;
  const negative = m[1] === '-';
  let int = (m[2] || '0').replace(/^0+(?=\d)/, '');
  let frac = m[3] ?? '';
  const zero = /^0*$/.test(int + frac);
  if (f.boolean) return zero ? f.boolean.false : f.boolean.true;
  if (zero && f.blankIfZero) return '';
  if (f.notation === '%') {
    frac = frac.padEnd(2, '0');
    int = (int + frac.slice(0, 2)).replace(/^0+(?=\d)/, '');
    frac = frac.slice(2);
  }
  if (f.decimals !== undefined && f.decimals >= 0 && f.decimals <= 20) {
    const d = f.decimals;
    const padded = frac.padEnd(d + 1, '0');
    // Round half away from zero on the magnitude.
    let scaled = BigInt(int + padded.slice(0, d));
    if (Number(padded[d]) >= 5) scaled += 1n;
    const s = scaled.toString().padStart(d + 1, '0');
    int = s.slice(0, s.length - d) || '0';
    frac = d ? s.slice(s.length - d) : '';
  }
  if (f.thousands) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, f.thousands);
  let body = frac ? `${int}${f.decimalPoint ?? '.'}${frac}` : int;
  const sym = f.notation && f.notation !== '%' ? f.notation : '';
  if (sym) body = f.leading === false ? `${body}${sym}` : `${sym}${body}`;
  if (f.notation === '%') body = `${body}%`;
  return negative && !zero ? `-${body}` : body;
}

export function show(v: unknown, numberFormat?: NumberFormat): Shown {
  if (v === undefined) return { ok: false, reason: 'no value returned for this object' };
  if (v === null || typeof v !== 'object') return { ok: true, text: v === null ? '' : String(v) };
  const t = v as Typed & { value?: unknown; display?: unknown; type?: string; reason?: string; notice?: unknown };
  if (t.status === 'concealed') return { ok: true, text: '••••••' };
  if (t.status === 'hidden') return { ok: true, text: '' };
  // Any cell carrying display text is shown as that text; a notice (or a non-value status) rides along with it.
  if (typeof t.display === 'string') {
    const notice = typeof t.notice === 'string' ? t.notice : t.status !== 'value' ? t.reason ?? t.status : undefined;
    return notice ? { ok: true, text: t.display, notice } : { ok: true, text: t.display };
  }
  if (t.status !== 'value') return { ok: false, reason: t.reason ?? t.status ?? 'unavailable' };
  if (t.value === null || t.value === undefined) return { ok: true, text: '' };
  if (t.type === 'number' && typeof t.value === 'string') return { ok: true, text: formatNumber(t.value, numberFormat) };
  if (typeof t.value === 'object') return { ok: false, reason: `unsupported ${t.type ?? 'value'}` };
  return { ok: true, text: String(t.value) };
}

/** Raw stored text of a typed value (used to match value-list entries). */
export function rawText(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v !== 'object') return String(v);
  const t = v as { status?: string; value?: unknown };
  return t.status === 'value' && t.value !== null && t.value !== undefined && typeof t.value !== 'object' ? String(t.value) : undefined;
}
