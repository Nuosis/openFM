// Entity model (table occurrences -> entity sets) and the $metadata documents, following FileMaker Server 21's OData
// contract (evidence/oracle/fms21): native names verbatim, sets and types sorted by name, entity type "<set>_", the
// first supported key candidate as key (otherwise records are addressed by ROWID and the type has no Key),
// Index/Calculation/MaxRepetitions annotations, BestRowID/RowVersion annotations, namespace com.filemaker.odata.<db>.
import type { Principal } from '../auth/accounts.ts';
import { fieldAccessOf, prepareOpCalc, tablePolicyOf } from '../auth/record-policy.ts';
import type { Snapshot } from '../native/snapshot.ts';
import type { Catalog, CatalogField, NativeType } from '../native/types.ts';
import { CAPABILITIES_XML } from './fms.ts';

export interface Prop {
  /** OData property name: the FileMaker field name, verbatim. */
  name: string;
  /** Same as name (kept for callers that distinguish native and OData names). */
  native: string;
  fieldId: number;
  type: NativeType;
  edm: string;
  repetitions: number;
  /** Usable in $filter / $orderby (stored; repetition 1 for repeating fields). */
  queryable: boolean;
  indexed: boolean;
  required: boolean;
  calculation: boolean;
  /** True when the active principal has read-only access to this property (S3). */
  readOnly?: boolean;
}

export interface Unsupported {
  native: string;
  name: string;
  reason: string;
}

export interface NavProp {
  /** Target occurrence name (FMS names navigation properties after the related occurrence). */
  name: string;
  target: string;
  relationshipId: number;
  /** Pairs (this side field id, other side field id), all '='. */
  pairs: [number, number][];
}

export interface EntitySet {
  name: string;
  occurrence: string;
  occurrenceId: number;
  tableId: number;
  props: Prop[];
  /** Entity key property, or undefined when records are addressed by ROWID. */
  key?: Prop;
  unsupported: Unsupported[];
  streams: Prop[];
  nav: NavProp[];
  /** Properties present in the file but hidden (NoAccess) for the active principal (S3). */
  deniedProps?: Prop[];
  /** Navigation properties present in the file whose target is denied for the active principal (S3). */
  deniedNav?: NavProp[];
}

export interface Model {
  /** Database name as addressed (EntityContainer name). */
  database: string;
  namespace: string;
  sets: EntitySet[];
}

const EDM: Record<NativeType, string> = {
  text: 'Edm.String', number: 'Edm.Decimal', date: 'Edm.Date', time: 'Edm.TimeOfDay', timestamp: 'Edm.DateTimeOffset', container: 'Edm.Stream', unknown: 'Edm.String',
};
export const SYSTEM = new Set(['rowid', 'rowmodid']);
const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export function buildModel(database: string, catalog: Catalog): Model {
  const sets: EntitySet[] = [];
  for (const o of catalog.occurrences) {
    if (!o.local) continue;
    const table = catalog.tables.find((t) => t.id === o.tableId);
    if (!table) continue;
    const props: Prop[] = [];
    const unsupported: Unsupported[] = [];
    const streams: Prop[] = [];
    for (const f of table.fields as CatalogField[]) {
      const prop: Prop = { name: f.name, native: f.name, fieldId: f.id, type: f.type, edm: EDM[f.type], repetitions: f.repetitions, queryable: f.stored, indexed: f.indexed, required: !!f.required, calculation: f.kind === 'calculation' };
      if (f.type === 'container' && !f.global && f.kind === 'normal') streams.push({ ...prop, queryable: false });
      else if (!f.read.supported) unsupported.push({ native: f.name, name: f.name, reason: f.read.reason ?? 'unsupported' });
      else props.push(prop);
    }
    const keyField = (table.fields as CatalogField[]).find((f) => f.keyCandidate && f.read.supported);
    const key = keyField ? props.find((p) => p.fieldId === keyField.id) : undefined;
    sets.push({ name: o.name, occurrence: o.name, occurrenceId: o.id, tableId: o.tableId, props, ...(key ? { key } : {}), unsupported, streams, nav: [] });
  }
  sets.sort(byName);
  const byTo = new Map(sets.map((s) => [s.occurrenceId, s]));
  for (const s of sets) {
    for (const r of catalog.relationships) {
      if (!r.navigable) continue;
      const forward = r.leftOccurrenceId === s.occurrenceId;
      const backward = r.rightOccurrenceId === s.occurrenceId;
      if (forward === backward) continue;
      const target = byTo.get(forward ? r.rightOccurrenceId : r.leftOccurrenceId);
      if (!target || s.nav.some((n) => n.target === target.name)) continue;
      const pairs = r.predicates.map((p) => (forward ? [p.leftFieldId, p.rightFieldId] : [p.rightFieldId, p.leftFieldId]) as [number, number]);
      const readable = (set: EntitySet, id: number) => set.props.some((p) => p.fieldId === id);
      if (!pairs.every(([a, b]) => readable(s, a) && readable(target, b))) continue;
      s.nav.push({ name: target.name, target: target.name, relationshipId: r.id, pairs });
    }
    s.nav.sort(byName);
  }
  return { database, namespace: `com.filemaker.odata.${database}`, sets };
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const READ_ONLY_XML = '<Annotation Term="Org.OData.Core.V1.Permissions"><EnumMember>Org.OData.Core.V1.Permission/Read</EnumMember></Annotation>';

function propertyXml(p: Prop, key: boolean, readOnly: boolean): string {
  const type = p.repetitions > 1 ? `Collection(${p.edm})` : p.edm;
  const head = `<Property Name="${xml(p.name)}" Type="${type}"${p.required ? ' Nullable="false"' : ''}`;
  const notes: string[] = [];
  if (!key) {
    if (p.indexed) notes.push('<Annotation Term="com.filemaker.odata.Index" Bool="true" />');
    if (p.repetitions > 1) notes.push(`<Annotation Term="com.filemaker.odata.MaxRepetitions" Int="${p.repetitions}" />`);
    if (p.calculation) notes.push('<Annotation Term="com.filemaker.odata.Calculation" Bool="true" />');
  }
  // Calculations are read-only for everyone; with view-only record/field access the property is Permission/Read.
  if (p.calculation || readOnly || p.readOnly) notes.push(READ_ONLY_XML);
  return notes.length ? `${head}>${notes.join('')}</Property>` : `${head} />`;
}

/**
 * CSDL XML, structured as FMS 21 emits it. `schemaVersion` is an opaque per-generation token; `readOnly` marks every
 * property Permission/Read, as FMS does for accounts with view-only record access.
 */
export function csdl(model: Model, schemaVersion: string, readOnly = false): string {
  const ns = model.namespace;
  const out: string[] = [
    '<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.01" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx"><edmx:DataServices>',
    `<Schema Namespace="${xml(ns)}" xmlns="http://docs.oasis-open.org/odata/ns/edm"><Annotation Term="ServerVersion" String="OData Engine 21.1.1" /><Annotation Term="Org.OData.Core.V1.SchemaVersion" String="${xml(schemaVersion)}" />`,
  ];
  for (const s of model.sets) {
    out.push(`<EntityType Name="${xml(s.name)}_">`);
    if (s.key) out.push(`<Key><PropertyRef Name="${xml(s.key.name)}"/></Key>`);
    for (const p of s.props) out.push(propertyXml(p, !!s.key && p === s.key, readOnly));
    out.push('<Annotation Term="com.filemaker.odata.BestRowID" String="ROWID" /><Annotation Term="com.filemaker.odata.RowVersion" String="ROWMODID" />');
    for (const n of s.nav) out.push(`<NavigationProperty Name="${xml(n.name)}" Type="Collection(${xml(ns)}.${xml(n.target)}_)" />`);
    out.push('</EntityType>');
  }
  out.push(`<EntityContainer Name="${xml(model.database)}">`);
  for (const s of model.sets) {
    out.push(`<EntitySet Name="${xml(s.name)}" EntityType="${xml(ns)}.${xml(s.name)}_">  <Annotation Term="Org.OData.Core.V1.ResourcePath" String="${xml(s.name)}" />`);
    for (const n of s.nav) out.push(`<NavigationPropertyBinding Path="${xml(n.name)}" Target="${xml(n.target)}" />`);
    out.push('</EntitySet>');
  }
  out.push(`</EntityContainer><Annotations Target="${xml(ns)}">${CAPABILITIES_XML}</Annotations></Schema></edmx:DataServices></edmx:Edmx>`);
  return out.join('');
}

/**
 * CSDL JSON ($format=json or Accept: application/json on $metadata), in FMS 21's shape (r0/S1-01 rows 10-11): one
 * schema object named after the database holding the entity types (properties only: no navigation, BestRowID or
 * RowVersion) followed by the entity sets as {"$Kind":"EntitySet","$Type":"<db>.<set>_"}; no container object.
 */
export function csdlJson(model: Model, schemaVersion: string, readOnly = false): Record<string, unknown> {
  const PERMISSION = 'Org.OData.Core.V1.Permission@Read';
  const schema: Record<string, unknown> = { '@Org.OData.Core.V1.SchemaVersion': schemaVersion };
  for (const s of model.sets) {
    const t: Record<string, unknown> = { $Kind: 'EntityType' };
    if (s.key) t.$Key = [s.key.name];
    for (const p of s.props) {
      const propReadOnly = readOnly || !!p.readOnly;
      if (s.key && p === s.key) {
        t[p.name] = propReadOnly ? { '@Org.OData.Core.V1.Permissions': PERMISSION, $Type: p.edm } : { $Type: p.edm };
        continue;
      }
      const d: Record<string, unknown> = { $Nullable: true };
      if (p.indexed) d['@Index'] = true;
      if (p.repetitions > 1) d['@MaxRepetitions'] = String(p.repetitions);
      if (p.calculation) d['@Calculation'] = true;
      if (p.calculation || propReadOnly) d['@Org.OData.Core.V1.Permissions'] = PERMISSION;
      d.$Type = p.repetitions > 1 ? `Collection(${p.edm})` : p.edm;
      t[p.name] = d;
    }
    schema[`${s.name}_`] = t;
  }
  for (const s of model.sets) schema[s.name] = { $Kind: 'EntitySet', $Type: `${model.database}.${s.name}_` };
  return { $Version: '4.01', '@ServerVersion': 'OData Engine 21.1.1', [model.database]: schema };
}

/** Find a set by name: quoted names exactly, bare names case-insensitively (FMS accepts "customers"). */
export function findSet(model: Model, name: string, quoted: boolean): EntitySet | undefined {
  return model.sets.find((s) => s.name === name) ?? (quoted ? undefined : model.sets.find((s) => s.name.toLowerCase() === name.toLowerCase()));
}

/** Find a property (or unsupported/stream field) by name: a quoted name matches exactly; a bare name exactly first,
 * then case-insensitively (FMS: bare simple identifiers are case-insensitive, quoted names are not).
 */
export function findProp<T extends { name: string }>(list: T[], name: string, quoted: boolean): T | undefined {
  return list.find((p) => p.name === name) ?? (quoted ? undefined : list.find((p) => p.name.toLowerCase() === name.toLowerCase()));
}

/** Project a single EntitySet for a custom principal (filtering hidden fields and marking read-only fields). */
export function projectSetForPrincipal(rawSet: EntitySet, principal: Principal, viewableSetNames: ReadonlySet<string>): EntitySet {
  if (principal.profile.kind !== 'custom') return rawSet;
  const tp = tablePolicyOf(principal.profile, rawSet.tableId);
  const tableReadOnly = tp.edit.kind === 'no' && tp.create === 'no';
  const props: Prop[] = [];
  const deniedProps: Prop[] = [];
  for (const p of rawSet.props) {
    const fa = fieldAccessOf(tp, p.fieldId);
    if (fa === 'no-access') {
      deniedProps.push(p);
    } else {
      const readOnly = tableReadOnly || fa !== 'modifiable';
      props.push(readOnly ? { ...p, readOnly: true } : p);
    }
  }
  const streams: Prop[] = [];
  for (const st of rawSet.streams) {
    const fa = fieldAccessOf(tp, st.fieldId);
    if (fa === 'no-access') deniedProps.push(st);
    else streams.push(st);
  }
  const key = rawSet.key ? props.find((p) => p.fieldId === rawSet.key!.fieldId) : undefined;
  const nav: NavProp[] = [];
  const deniedNav: NavProp[] = [];
  for (const n of rawSet.nav) {
    if (viewableSetNames.has(n.target)) nav.push(n);
    else deniedNav.push(n);
  }
  return {
    ...rawSet,
    props,
    ...(key ? { key } : { key: undefined }),
    streams,
    nav,
    ...(deniedProps.length ? { deniedProps } : {}),
    ...(deniedNav.length ? { deniedNav } : {}),
  };
}

/**
 * Filter a raw Model to the tables, fields, and navigation properties accessible to `principal`.
 * Unconditional S1/S2 profiles ('all-records', 'view-records') return `model` unchanged.
 */
export function projectModelForPrincipal(model: Model, principal: Principal, snapshot: Snapshot): Model {
  if (principal.profile.kind !== 'custom') return model;
  const viewableNames = new Set<string>();
  for (const s of model.sets) {
    const tp = tablePolicyOf(principal.profile, s.tableId);
    const prep = prepareOpCalc(snapshot, tp.view);
    if (prep.kind === 'yes' || prep.kind === 'calc') viewableNames.add(s.name);
  }
  const sets = model.sets
    .filter((s) => viewableNames.has(s.name))
    .map((s) => projectSetForPrincipal(s, principal, viewableNames));
  return { ...model, sets };
}
