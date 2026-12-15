// Public catalog derived from the vendored reader's schema. Accounts, privilege sets and verifiers stay out.
import type { Schema, Field } from '../../vendor/fmp12-reader/src/index.ts';
import type { Catalog, CatalogField, CatalogRelationship, NativeType } from './types.ts';

const TYPES = new Set<NativeType>(['text', 'number', 'date', 'time', 'timestamp', 'container']);

function fieldOf(f: Field): CatalogField {
  const type: NativeType = TYPES.has(f.type as NativeType) ? (f.type as NativeType) : 'unknown';
  const global = !!f.options?.global;
  const repetitions = Math.max(1, f.options?.repetitions ?? 1);
  const unstored = f.kind === 'calculation' && !!f.options?.unstored;
  const stored = (f.kind === 'normal' || (f.kind === 'calculation' && !unstored)) && !global;
  let read: CatalogField['read'] = { supported: true };
  // Container fields are readable as typed blob references (src/read/service.ts, src/native/media.ts); calculated
  // containers stay refused because no service path serves their computed bytes. Writes are refused by type in
  // src/client-api/write.ts and src/odata/write.ts.
  if (type === 'container' && f.kind === 'calculation') read = { supported: false, reason: 'container-field' };
  else if (type === 'unknown') read = { supported: false, reason: 'unknown-field-type' };
  else if (f.kind === 'summary') read = { supported: false, reason: 'summary-field' };
  else if (unstored) read = { supported: false, reason: 'unstored-calculation' };
  else if (f.kind === 'unknown') read = { supported: false, reason: 'unknown-field-kind' };
  else if (global) read = { supported: false, reason: 'global-field' };
  const valueIndexed = !!f.options?.index?.value;
  const indexed = valueIndexed || !!f.options?.index?.word;
  const required = !!f.options?.validation?.notEmpty;
  const normalScalar = repetitions === 1 && !global && f.kind === 'normal';
  const unique = !!f.options?.validation?.unique;
  const alwaysValidate = !!f.options?.validation?.always;
  const keyCandidate =
    normalScalar &&
    unique &&
    (required || (read.supported && type === 'number' && valueIndexed && !!f.options?.validation?.strict));
  return { id: f.id, name: f.name, type, kind: f.kind, repetitions, global, stored, read, indexed, required, unique, alwaysValidate, keyCandidate };
}

export function buildCatalog(schema: Schema, dateOrder: string, raw: Map<number, { count: number; complete: boolean }>): Catalog {
  const tables = schema.tables.map((t) => ({ id: t.id, name: t.name, fields: t.fields.map(fieldOf) }));
  const tableIds = new Set(tables.map((t) => t.id));
  const occurrences = schema.tableOccurrences
    .filter((o) => o.baseTableId !== undefined)
    .map((o) => ({ id: o.id, name: o.name, tableId: o.baseTableId!, local: o.dataSourceId === undefined && tableIds.has(o.baseTableId!) }));
  const local = new Set(occurrences.filter((o) => o.local).map((o) => o.id));
  const relationships: CatalogRelationship[] = schema.relationships.map((r) => {
    const stored = raw.get(r.id);
    let refusal: string | undefined;
    if (!local.has(r.leftTableOccurrenceId) || !local.has(r.rightTableOccurrenceId)) refusal = 'not-local';
    else if (!stored || !stored.complete) refusal = 'predicate-not-decoded';
    else if (stored.count !== r.predicates.length) refusal = 'predicate-dropped-by-reader';
    else if (!r.predicates.every((p) => p.operator === '=' && p.leftField !== undefined && p.rightField !== undefined)) refusal = 'predicate-field-missing';
    return {
      id: r.id,
      leftOccurrenceId: r.leftTableOccurrenceId,
      rightOccurrenceId: r.rightTableOccurrenceId,
      predicates: r.predicates.map((p) => ({ leftFieldId: p.leftFieldId, rightFieldId: p.rightFieldId, operator: p.operator })),
      navigable: refusal === undefined,
      ...(refusal ? { refusal } : {}),
    };
  });
  return { tables, occurrences, relationships, dateOrder };
}
