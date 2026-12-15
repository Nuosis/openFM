// Per-session values of FileMaker global fields (U1-2).
//
// A global field edited in the browser lives only in memory, keyed by the binding scope that edited it. The .fmp12 file
// is never written and another scope never sees the value: readers that pass no scope keep reading the file's saved
// globals. A scope's values are dropped by clearScope (sign-out, session revoke, binding disposal) and, when more than
// MAX_SCOPES scopes hold values, the least recently used scope is dropped (it falls back to the saved defaults).
import type { DateStyle } from '../../vendor/fmp12-reader/src/index.ts';
import type { NativeType, NativeValue } from '../native/types.ts';
import { canonicalDecimal, typeValue } from '../native/values.ts';
import { ReadError } from './errors.ts';

export const MAX_SCOPES = 500;
export const MAX_FIELDS_PER_SCOPE = 512;
export const MAX_VALUE_BYTES = 256 * 1024;
/** FileMaker's largest repetition count. */
export const MAX_REPETITION = 32000;

const invalidGlobal = (what: string) => new ReadError(400, 'invalid-global-value', what);

/** tableId -> fieldId -> repetition (1-based) -> value. */
type ScopeValues = Map<number, Map<number, Map<number, NativeValue>>>;

function valueBytes(v: NativeValue): number {
  switch (v.t) {
    case 'null': return 0;
    case 'unparsed': return Buffer.byteLength(v.raw, 'utf8');
    default: return Buffer.byteLength(v.v, 'utf8');
  }
}

export class SessionGlobalStore {
  private readonly scopes = new Map<string, ScopeValues>();
  private readonly fieldCounts = new Map<string, number>();

  set(scope: string, tableId: number, fieldId: number, value: NativeValue, repetition = 1): void {
    if (typeof scope !== 'string' || scope === '') throw invalidGlobal('a session scope is required');
    if (!Number.isSafeInteger(tableId) || !Number.isSafeInteger(fieldId)) throw invalidGlobal('table and field ids must be integers');
    if (!Number.isSafeInteger(repetition) || repetition < 1 || repetition > MAX_REPETITION) throw invalidGlobal(`repetition must be 1..${MAX_REPETITION}`);
    if (value.t === 'unparsed') throw invalidGlobal('value is not typed for the field');
    if (valueBytes(value) > MAX_VALUE_BYTES) throw invalidGlobal(`value exceeds ${MAX_VALUE_BYTES} bytes`);

    let values = this.scopes.get(scope);
    if (values) {
      this.scopes.delete(scope); // re-insert below: Map order is least -> most recently used
    } else {
      values = new Map();
      while (this.scopes.size >= MAX_SCOPES) this.clearScope(this.scopes.keys().next().value!);
    }
    this.scopes.set(scope, values);

    let fields = values.get(tableId);
    let reps = fields?.get(fieldId);
    if (!reps) {
      const count = this.fieldCounts.get(scope) ?? 0;
      if (count >= MAX_FIELDS_PER_SCOPE) throw new ReadError(429, 'resource-limit', `a session holds at most ${MAX_FIELDS_PER_SCOPE} global fields`);
      if (!fields) values.set(tableId, (fields = new Map()));
      fields.set(fieldId, (reps = new Map()));
      this.fieldCounts.set(scope, count + 1);
    }
    reps.set(repetition, value);
  }

  /** A copy of the scope's per-repetition values for one global field, or undefined when it holds none. */
  get(scope: string, tableId: number, fieldId: number): Map<number, NativeValue> | undefined {
    const reps = this.scopes.get(scope)?.get(tableId)?.get(fieldId);
    return reps ? new Map(reps) : undefined;
  }

  /** A copy of every value the scope holds (tableId -> fieldId -> repetition -> value). */
  getAll(scope: string): Map<number, Map<number, Map<number, NativeValue>>> | undefined {
    const values = this.scopes.get(scope);
    if (!values) return undefined;
    return new Map([...values].map(([t, fields]) => [t, new Map([...fields].map(([f, reps]) => [f, new Map(reps)]))]));
  }

  /** Move a scope's values to a new scope id (e.g. after a write rotates binding.scope). */
  migrateScope(from: string, to: string): void {
    if (from === to) return;
    const values = this.scopes.get(from);
    if (!values) return;
    const count = this.fieldCounts.get(from) ?? 0;
    this.scopes.delete(from);
    this.fieldCounts.delete(from);
    this.scopes.set(to, values);
    this.fieldCounts.set(to, count);
  }

  /** Drop every value of a scope (sign-out, session revoke, binding disposal). */
  clearScope(scope: string): void {
    this.scopes.delete(scope);
    this.fieldCounts.delete(scope);
  }

  /** Number of scopes currently holding values. */
  get size(): number {
    return this.scopes.size;
  }
}

export function createSessionGlobalStore(): SessionGlobalStore {
  return new SessionGlobalStore();
}

/** The process-wide store shared by the read service and router. */
export const sessionGlobals = createSessionGlobalStore();

const TIME_PARTS = /^(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?\s*([AaPp][Mm])?$/;

/** Minutes/seconds 0-59 and 12-hour clock hours 1-12; a time of day (in a timestamp) also has hours 0-23. */
function validTimeText(text: string, timeOfDay = false): boolean {
  const m = TIME_PARTS.exec(text.trim());
  if (!m) return false;
  if (timeOfDay && Number(m[1]) > 23) return false;
  if (Number(m[2]) > 59 || (m[3] !== undefined && Number(m[3]) > 59)) return false;
  if (m[5] && (Number(m[1]) < 1 || Number(m[1]) > 12)) return false;
  return true;
}

/**
 * A user's input for a global field -> the field's typed value. null and "" clear the field. Numbers must be clean
 * decimals; dates/timestamps are read in the file's date order, then as ISO 8601 (YYYY-MM-DD, with T or a space
 * before the time). Input that does not type is a 400 'invalid-global-value', never stored as unparsed text.
 */
export function parseGlobalInput(raw: string | number | null, fieldType: string, dateOrder: DateStyle): NativeValue {
  if (raw === null || raw === '') return { t: 'null' };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw invalidGlobal('number is not finite');
    if (fieldType === 'number') return { t: 'number', v: canonicalDecimal(String(raw))! };
    if (fieldType === 'text') return { t: 'text', v: String(raw) };
    throw invalidGlobal(`a number is not a ${fieldType} value`);
  }
  if (typeof raw !== 'string') throw invalidGlobal('value must be a string, a number or null');
  if (Buffer.byteLength(raw, 'utf8') > MAX_VALUE_BYTES) throw invalidGlobal(`value exceeds ${MAX_VALUE_BYTES} bytes`);
  switch (fieldType) {
    case 'text':
      return { t: 'text', v: raw };
    case 'number': {
      const v = canonicalDecimal(raw);
      if (v === undefined) throw invalidGlobal(`"${raw.slice(0, 40)}" is not a number`);
      return { t: 'number', v };
    }
    case 'date':
    case 'timestamp': {
      const type: NativeType = fieldType;
      let v = typeValue(raw, type, dateOrder);
      if (v.t === 'unparsed') v = typeValue(raw, type, 'ISO');
      if (v.t === 'unparsed') throw invalidGlobal(`"${raw.slice(0, 40)}" is not a ${fieldType}`);
      if (type === 'timestamp') {
        const t = raw.trim();
        const sp = t.search(/[T ]/);
        if (sp >= 0 && !validTimeText(t.slice(sp + 1), true)) throw invalidGlobal(`"${raw.slice(0, 40)}" is not a timestamp`);
      }
      return v;
    }
    case 'time': {
      const v = typeValue(raw, 'time', dateOrder);
      if (v.t === 'unparsed' || !validTimeText(raw)) throw invalidGlobal(`"${raw.slice(0, 40)}" is not a time`);
      return v;
    }
    default:
      throw invalidGlobal(`${fieldType} globals cannot be edited`);
  }
}

/**
 * The file's saved repetitions with a session's per-repetition overrides on top (a new array; `saved` is not changed).
 * Repetitions above maxRepetitions are ignored; gaps read as empty; trailing empty repetitions are dropped so a cleared
 * global reads like one with no saved value.
 */
export function overlayGlobalValues(saved: NativeValue[], overrides: Map<number, NativeValue> | undefined, maxRepetitions: number): NativeValue[] {
  const max = Math.max(1, Math.floor(maxRepetitions) || 1);
  const out = saved.slice(0, max);
  if (overrides?.size) {
    for (const [rep, v] of overrides) {
      if (!Number.isSafeInteger(rep) || rep < 1 || rep > max) continue;
      while (out.length < rep) out.push({ t: 'null' });
      out[rep - 1] = v;
    }
    while (out.length && out[out.length - 1].t === 'null') out.pop();
  }
  return out;
}
