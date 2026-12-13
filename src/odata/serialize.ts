// OData JSON serialisation in FileMaker Server 21's shape (evidence/oracle/fms21): OData 4.01 short annotations
// (@context, @count, @nextLink, @id, @editLink), properties in field order, empty values as null, the first repetition
// of a repeating field as a scalar in entity payloads (the full collection only on the property path), ROWID/ROWMODID
// only when selected. Intentional differences (docs/compatibility.md section 9): decimals are written exactly as stored
// (FMS rounds through a double, e.g. 1.0E+14) and always as valid JSON (FMS can emit -.000001).
import type { NativeValue } from '../native/types.ts';
import { canonicalDecimal } from '../native/values.ts';
import type { EntitySet, Prop } from './metadata.ts';
import type { Row } from '../query/execute.ts';
import { decodeError, isUnparsedQuestionDate } from '../query/evaluate.ts';
import { encodeSet, keyLiteral } from './fms.ts';

/** A pre-validated JSON number literal. */
export class Raw {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

export function stringify(v: unknown): string {
  if (v instanceof Raw) return v.text;
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('non-finite number');
    return String(v);
  }
  if (Array.isArray(v)) return '[' + v.map(stringify).join(',') + ']';
  const parts: string[] = [];
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (x !== undefined) parts.push(JSON.stringify(k) + ':' + stringify(x));
  return '{' + parts.join(',') + '}';
}

export interface Format {
  /** odata.metadata=none: no @context/@id/@editLink annotations. */
  noMetadata: boolean;
  /** IEEE754Compatible=true: decimals as strings. */
  ieee754: boolean;
}
export const DEFAULT_FORMAT: Format = { noMetadata: false, ieee754: false };

/** One native value as OData JSON. Generic undecodable stored text is a decode error, never a null (entity projection handles the narrow scalar-date '?' exception separately). */
export function jsonValue(v: NativeValue | undefined, field: string, recordId: number, format: Format = DEFAULT_FORMAT): unknown {
  if (!v) return null;
  switch (v.t) {
    case 'null': return null;
    case 'text': return v.v;
    case 'number': return format.ieee754 ? v.v : new Raw(v.v);
    case 'date': return v.v;
    case 'time': return v.v;
    case 'timestamp': return v.v.endsWith('Z') ? v.v : v.v + 'Z';
    case 'unparsed': throw decodeError(field, v.type, recordId);
  }
}

export interface Shape {
  props: Prop[];
  rowid: boolean;
  rowmodid: boolean;
  expand: { name: string; set: EntitySet; shape: Shape }[];
}

/** The entity's key literal: its declared key value (undefined if missing/unusable), or the ROWID for keyless sets. */
export function entityKey(row: Row, set: EntitySet): string | undefined {
  if (!set.key) return keyLiteral(row.record.id);
  const reps = row.record.values.get(set.key.fieldId);
  if (set.key.type === 'number') {
    if (reps && reps.length > 1) return undefined;
    const v = reps?.[0];
    if (!v || v.t !== 'number') return undefined;
    return canonicalDecimal(v.v);
  }
  const v = reps?.[0];
  if (!v || v.t === 'null' || v.t === 'unparsed') return undefined;
  return v.t === 'number' ? v.v : keyLiteral(v.v);
}

export type KeyLinkCheck = (set: EntitySet, key: string) => boolean;

export function entity(row: Row, set: EntitySet, shape: Shape, base: string, format: Format = DEFAULT_FORMAT, canLink?: KeyLinkCheck): Record<string, unknown> {
  const key = format.noMetadata ? undefined : entityKey(row, set);
  const addressable = key !== undefined && (set.key?.type !== 'number' || (canLink !== undefined && canLink(set, key)));
  const out: Record<string, unknown> = addressable ? { '@id': `${base}/${set.name}(${key})`, '@editLink': `${base}/${encodeSet(set.name)}(${key})` } : {};
  if (shape.rowid) out.ROWID = row.record.id;
  if (shape.rowmodid) {
    if (row.record.modId === undefined) throw decodeError('ROWMODID', 'number', row.record.id);
    out.ROWMODID = row.record.modId;
  }
  for (const prop of shape.props) {
    out[prop.name] = isUnparsedQuestionDate(row.record, prop)
      ? null
      : jsonValue(row.record.values.get(prop.fieldId)?.[0], prop.name, row.record.id, format);
  }
  for (const e of shape.expand) out[e.name] = (row.expanded.get(e.name) ?? []).map((r) => entity(r, e.set, e.shape, base, format, canLink));
  return out;
}
