// Read-only Manage Database data (Stream F4): the Tables and Fields tabs.
//
// Tables come in the file's custom display order, read from [3, 16, 1, 3]: kvLong entries whose 4-byte key is the
// display position (u32 BE) and whose data is a length-prefixed path value holding the table id (the same encoding
// schema.ts readOrder uses for [4, 1, 3] and [17, 1, 3]). Tables missing from that list follow in id order.
//
// Record counts are not in the metadata tree ([tableId, 5] holds records, and only a materialized remote table or a
// full local scan has them), so recordCount is null: nothing here scans records.
//
// Design details (calculation formulas, auto-enter values and calculations, lookups, validation calculations,
// comments) are included only when scope.includeDesignDetails is true.
import { pathValue, type Field, type Node, type Schema, type TableOccurrence } from '../../vendor/fmp12-reader/src/index.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';

export interface DatabaseTableEntry {
  id: number;
  name: string;
  /** Custom display order index (0-based, from [3,16,1,3] when present, else creation/id order). */
  customOrder: number;
  source: string; // 'FileMaker' or external data source name
  fieldCount: number;
  /** Record count if cheap/known without forcing remote full-table download, else null. */
  recordCount: number | null;
  /** Sorted table occurrence names referencing this base table. */
  occurrences: string[];
  comment: string | null;
}

export interface DatabaseTablesData {
  database: string;
  tables: DatabaseTableEntry[];
  designVisible: boolean;
}

export interface DatabaseFieldEntry {
  id: number;
  name: string;
  creationOrder: number;
  /** Display type matching FileMaker: 'Text', 'Number', 'Date', 'Time', 'Timestamp', 'Container', 'Calculation - Text', 'Summary', etc. */
  typeLabel: string;
  type: string;
  kind: 'normal' | 'calculation' | 'summary' | 'unknown';
  /** FileMaker-style options summary: e.g. "Indexed, Creation Account Name, Can't Modify Auto", "Global", "Unstored, from Admin, = Get ( CurrentPrivilegeSetName )". */
  optionsSummary: string;
  comment: string | null;
}

export interface DatabaseFieldsData {
  database: string;
  tableId: number;
  tableName: string;
  fields: DatabaseFieldEntry[];
  designVisible: boolean;
}

export interface DatabaseSchemaScope {
  /** Table IDs the principal may see. Omit for full access. */
  tableIds?: ReadonlySet<number>;
  /** Per-table readable field IDs. Omit for all fields in visible tables. */
  fieldIdsByTable?: ReadonlyMap<number, ReadonlySet<number>>;
  /** Only true for design-admitted (Full Access) principals. When false, hide calculation formulas, auto-enter calc formulas, and developer comments. */
  includeDesignDetails: boolean;
}

const FORMULA_MAX = 180;

const TYPE_LABELS: Record<string, string> = {
  text: 'Text', number: 'Number', date: 'Date', time: 'Time', timestamp: 'Timestamp', container: 'Container',
  boolean: 'Boolean', integer: 'Integer', decimal: 'Decimal', json: 'JSON', uuid: 'UUID', unknown: 'Unknown',
};

const AUTO_ENTER_LABELS: Record<string, string> = {
  creationDate: 'Creation Date', creationTime: 'Creation Time', creationTimestamp: 'Creation Timestamp',
  creationName: 'Creation Name', creationAccountName: 'Creation Account Name',
  modificationDate: 'Modification Date', modificationTime: 'Modification Time', modificationTimestamp: 'Modification Timestamp',
  modificationName: 'Modification Name', modificationAccountName: 'Modification Account Name',
};

const SUMMARY_LABELS: Record<string, string> = {
  total: 'Total', average: 'Average', count: 'Count', minimum: 'Minimum', maximum: 'Maximum',
  stdDev: 'Standard Deviation', fractionOfTotal: 'Fraction of Total', stdDevP: 'Standard Deviation by Population', list: 'List',
};

function typeName(type: string): string {
  return TYPE_LABELS[type] ?? (type ? type[0].toUpperCase() + type.slice(1) : 'Unknown');
}

/** Table ids in [3, 16, 1, 3] display order (deduplicated, only ids present in `known`). */
function customTableOrder(root: Node | undefined, known: ReadonlySet<number>): number[] {
  const ord = root?.child(3, 16, 1, 3);
  if (!ord || ord.kvLong.length === 0) return [];
  const entries = [...ord.kvLong]
    .filter((e) => e.key.length === 4 && e.data.length >= 2 && e.data[0] + 1 <= e.data.length)
    .map((e) => ({
      pos: ((e.key[0] << 24) | (e.key[1] << 16) | (e.key[2] << 8) | e.key[3]) >>> 0,
      id: pathValue(e.data.subarray(1, 1 + e.data[0])),
    }))
    .sort((a, b) => a.pos - b.pos);
  const out: number[] = [];
  const seen = new Set<number>();
  for (const { id } of entries) {
    if (id === undefined || seen.has(id) || !known.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function orderedTables(schema: Schema, root: Node | undefined): Schema['tables'] {
  const byId = new Map(schema.tables.map((t) => [t.id, t]));
  const ordered = customTableOrder(root, new Set(byId.keys())).map((id) => byId.get(id)!);
  const placed = new Set(ordered.map((t) => t.id));
  const rest = schema.tables.filter((t) => !placed.has(t.id)).sort((a, b) => a.id - b.id);
  return [...ordered, ...rest];
}

function tableVisible(scope: DatabaseSchemaScope, tableId: number): boolean {
  return !scope.tableIds || scope.tableIds.has(tableId);
}

function fieldVisible(scope: DatabaseSchemaScope, tableId: number, fieldId: number): boolean {
  const ids = scope.fieldIdsByTable?.get(tableId);
  return !ids || ids.has(fieldId);
}

function tableComment(root: Node | undefined, tableId: number): string | null {
  try {
    return root?.child(3, 16, 5, tableId)?.text(3) || null;
  } catch {
    return null;
  }
}

export function buildDatabaseTablesData(snapshot: ReadSnapshot, scope: DatabaseSchemaScope): DatabaseTablesData {
  const schema = snapshot.designSchema();
  const root = snapshot.rootNode?.();
  const occurrencesByTable = new Map<number, string[]>();
  for (const o of schema.tableOccurrences) {
    if (o.dataSourceId || o.baseTableId === undefined) continue;
    if (!tableVisible(scope, o.baseTableId)) continue;
    const list = occurrencesByTable.get(o.baseTableId) ?? [];
    list.push(o.name);
    occurrencesByTable.set(o.baseTableId, list);
  }
  const tables: DatabaseTableEntry[] = [];
  orderedTables(schema, root).forEach((t, index) => {
    if (!tableVisible(scope, t.id)) return;
    const fieldCount = t.fields.filter((f) => fieldVisible(scope, t.id, f.id)).length;
    tables.push({
      id: t.id,
      name: t.name,
      customOrder: index,
      source: 'FileMaker',
      fieldCount,
      recordCount: null,
      occurrences: (occurrencesByTable.get(t.id) ?? []).sort((a, b) => a.localeCompare(b)),
      comment: scope.includeDesignDetails ? tableComment(root, t.id) : null,
    });
  });
  return { database: snapshot.database, tables, designVisible: scope.includeDesignDetails };
}

function collapseFormula(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  if (one.length <= FORMULA_MAX) return one;
  return one.slice(0, FORMULA_MAX).replace(/\s+\S*$/, '') + '…';
}

function optionsSummary(
  f: Field,
  tableId: number,
  occurrences: Map<number, TableOccurrence>,
  fieldNames: Map<number, string>,
  scope: DatabaseSchemaScope,
): string {
  const design = scope.includeDesignDetails;
  const parts: string[] = [];
  const o = f.options;
  // Storage.
  if (o?.global) parts.push('Global');
  if (o?.unstored) parts.push('Unstored');
  if (o?.index && !o.global && !o.unstored) parts.push('Indexed');
  if (o && o.repetitions > 1) parts.push(`Repeating[${o.repetitions}]`);
  // Auto-enter.
  const ae = o?.autoEnter;
  if (ae) {
    if (ae.value && AUTO_ENTER_LABELS[ae.value]) parts.push(AUTO_ENTER_LABELS[ae.value]);
    if (ae.serial) parts.push('Auto-enter Serial');
    if (design && ae.data !== undefined) parts.push('Auto-enter Value');
    if (design && ae.calculation) parts.push('Auto-enter Calculation');
    if (design && ae.lookup) parts.push('Lookup');
    if (ae.prohibitModification) parts.push("Can't Modify Auto");
  }
  // Validation.
  const v = o?.validation;
  if (v) {
    if (v.notEmpty) parts.push('Not Empty');
    if (v.unique) parts.push('Unique');
    if (v.type) parts.push('Strict Data Type');
    if (design && v.calculation !== undefined) parts.push('Validated by Calculation');
  }
  // Calculation.
  if (f.kind === 'calculation') {
    const ctx = f.calculationContextId !== undefined ? occurrences.get(f.calculationContextId) : undefined;
    if (ctx && (ctx.dataSourceId || ctx.baseTableId === undefined || tableVisible(scope, ctx.baseTableId))) parts.push(`from ${ctx.name}`);
    if (design && f.calculation) parts.push(`= ${collapseFormula(f.calculation)}`);
  }
  // Summary.
  if (f.kind === 'summary' && f.summary) {
    const label = SUMMARY_LABELS[f.summary.type] ?? typeName(f.summary.type);
    const target = fieldVisible(scope, tableId, f.summary.fieldId) ? fieldNames.get(f.summary.fieldId) : undefined;
    parts.push(target ? `${label} of ${target}` : label);
  }
  return parts.join(', ');
}

export function buildDatabaseFieldsData(snapshot: ReadSnapshot, tableId: number, scope: DatabaseSchemaScope): DatabaseFieldsData | undefined {
  if (!tableVisible(scope, tableId)) return undefined;
  const schema = snapshot.designSchema();
  const table = schema.tables.find((t) => t.id === tableId);
  if (!table) return undefined;
  const occurrences = new Map(schema.tableOccurrences.map((o) => [o.id, o]));
  const fieldNames = new Map(table.fields.map((f) => [f.id, f.name]));
  const byCreation = [...table.fields].sort((a, b) => a.id - b.id);
  const fields: DatabaseFieldEntry[] = [];
  byCreation.forEach((f, index) => {
    if (!fieldVisible(scope, tableId, f.id)) return;
    const typeLabel = f.kind === 'calculation' ? `Calculation - ${typeName(f.type)}` : f.kind === 'summary' ? 'Summary' : typeName(f.type);
    fields.push({
      id: f.id,
      name: f.name,
      creationOrder: index,
      typeLabel,
      type: f.type,
      kind: f.kind,
      optionsSummary: optionsSummary(f, tableId, occurrences, fieldNames, scope),
      comment: scope.includeDesignDetails ? f.comment ?? null : null,
    });
  });
  return { database: snapshot.database, tableId, tableName: table.name, fields, designVisible: scope.includeDesignDetails };
}
