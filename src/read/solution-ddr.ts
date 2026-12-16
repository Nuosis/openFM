// fm2web-equivalent Database Design Report export (Stream B1).
//
// Pure and deterministic: reads the decoded metadata tree (`root`) and the reader's `Schema` only, never touches disk,
// sockets or the source bytes, and returns plain JSON. Everything is sorted by native id (or kept in FileMaker's own
// order where order has meaning, like script steps, layout parts and relationship predicates) so two exports of the
// same file serialise byte-identically.
//
// Security metadata is built from a whitelist: account sign-in material (key 6 of each account node: salt and
// derived key) and every credential-bearing script-step parameter (account steps and AI/RAG account steps) are
// never copied into the result.
import {
  readLayoutDesignsFromTree,
  type LayoutDesign,
  type LayoutObject,
  type Node,
  type Schema,
  type Script,
  type ScriptStep,
  type ScriptTrigger,
  type StyleRule,
  type Theme,
} from '../../vendor/fmp12-reader/src/index.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import { formula as parseFormula } from './inspect.ts';

export type SolutionDdrDomain =
  | 'schema'
  | 'relationshipGraph'
  | 'scripts'
  | 'layouts'
  | 'valueLists'
  | 'customFunctions'
  | 'fileOptions'
  | 'dataSources'
  | 'containerDirectories'
  | 'customMenus'
  | 'customMenuSets'
  | 'themes'
  | 'security';

export const SOLUTION_DDR_DOMAINS: readonly SolutionDdrDomain[] = [
  'schema',
  'relationshipGraph',
  'scripts',
  'layouts',
  'valueLists',
  'customFunctions',
  'fileOptions',
  'dataSources',
  'containerDirectories',
  'customMenus',
  'customMenuSets',
  'themes',
  'security',
];

export interface SolutionDdrOptions {
  readonly domains?: readonly SolutionDdrDomain[];
  /** Layout objects (fields, portals, buttons, hide/CF, triggers). Default true. */
  readonly includeLayoutObjects?: boolean;
  /** Script steps (index/stepId/name/enabled/line/params). Default true; references are extracted either way. */
  readonly includeScriptSteps?: boolean;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------------------------------------------

/** Script steps whose parameters carry credentials (account passwords, API keys). */
export const CREDENTIAL_STEP_IDS: ReadonlySet<number> = new Set([
  83, // Change Password
  134, // Add Account
  136, // Reset Account Password
  138, // Re-Login
  212, // Configure AI Account
  227, // Configure RAG Account
]);

/** Keys never copied out of decoded structures when their value is text or bytes. */
const SECRET_KEYS = new Set(['password', 'oldpassword', 'newpassword', 'apikey', 'passwordverifier', 'verifier', 'salt', 'hash', 'secret', 'token', 'k6']);

/** Deep JSON-safe copy: drops undefined, functions, typed arrays and secret-named text keys; sorts nothing. */
export function jsonSafe(value: unknown, depth = 0): Json | undefined {
  if (depth > 32) return undefined;
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'bigint':
      return value.toString();
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return undefined;
  if (Array.isArray(value)) {
    const out: Json[] = [];
    for (const v of value) {
      const j = jsonSafe(v, depth + 1);
      out.push(j === undefined ? null : j);
    }
    return out;
  }
  if (value instanceof Map) return jsonSafe(Object.fromEntries(value), depth);
  if (value instanceof Set) return jsonSafe([...value], depth);
  const out: { [k: string]: Json } = {};
  for (const [k, v] of Object.entries(value as Obj)) {
    if (SECRET_KEYS.has(k.toLowerCase()) && typeof v !== 'boolean') continue;
    const j = jsonSafe(v, depth + 1);
    if (j !== undefined) out[k] = j;
  }
  return out;
}

/** A script step's parameters with credentials removed (whole raw slot map dropped for credential steps). */
function redactedParams(step: ScriptStep): Json | undefined {
  if (!CREDENTIAL_STEP_IDS.has(step.stepId)) return step.params ? jsonSafe(step.params) : undefined;
  const { slots: _slots, ...rest } = (step.params ?? {}) as Obj;
  const safe = (jsonSafe(rest) ?? {}) as { [k: string]: Json };
  safe.credentialsRedacted = true;
  return safe;
}

// ---------------------------------------------------------------------------------------------------------------
// Shared lookups
// ---------------------------------------------------------------------------------------------------------------

export interface SchemaIndex {
  readonly tablesById: Map<number, Schema['tables'][number]>;
  readonly occById: Map<number, Schema['tableOccurrences'][number]>;
  readonly scriptsById: Map<number, Script>;
  readonly layoutsById: Map<number, Schema['layouts'][number]>;
  readonly valueListsById: Map<number, Schema['valueLists'][number]>;
  /** Base table of a local occurrence. */
  readonly baseOf: (occId: number | undefined) => Schema['tables'][number] | undefined;
  readonly fieldOf: (occId: number | undefined, fieldId: number | undefined) => Schema['tables'][number]['fields'][number] | undefined;
}

export function indexSchema(schema: Schema): SchemaIndex {
  const tablesById = new Map(schema.tables.map((t) => [t.id, t]));
  const occById = new Map(schema.tableOccurrences.map((o) => [o.id, o]));
  const baseOf = (occId: number | undefined) => {
    if (occId === undefined) return undefined;
    const o = occById.get(occId);
    if (!o || o.dataSourceId !== undefined || o.baseTableId === undefined) return undefined;
    return tablesById.get(o.baseTableId);
  };
  return {
    tablesById,
    occById,
    scriptsById: new Map(schema.scripts.map((s) => [s.id, s])),
    layoutsById: new Map(schema.layouts.map((l) => [l.id, l])),
    valueListsById: new Map(schema.valueLists.map((v) => [v.id, v])),
    baseOf,
    fieldOf: (occId, fieldId) => (fieldId === undefined ? undefined : baseOf(occId)?.fields.find((f) => f.id === fieldId)),
  };
}

/** Folder path of every script / layout id, from the display-order catalog (folders open at depth d, close by depth). */
export function folderPaths(order: Schema['scriptOrder']): { paths: Map<number, string[]>; folders: { id: number; name: string; path: string[] }[] } {
  const stack: string[] = [];
  const paths = new Map<number, string[]>();
  const folders: { id: number; name: string; path: string[] }[] = [];
  for (const item of order) {
    stack.length = Math.min(stack.length, item.depth);
    if (item.kind === 'folder') {
      folders.push({ id: item.id, name: item.name, path: stack.slice() });
      stack.push(item.name);
    } else if (item.kind === 'item' || item.kind === 'unknown') {
      paths.set(item.id, stack.slice());
    }
  }
  return { paths, folders };
}

const byId = <T extends { id: number }>(a: T, b: T) => a.id - b.id;

// ---------------------------------------------------------------------------------------------------------------
// Script references (shared with solution-analysis.ts)
// ---------------------------------------------------------------------------------------------------------------

export interface ScriptCallRef {
  stepIndex: number;
  stepName: string;
  scriptId: number;
  scriptName?: string;
  /** Script in another file (data source id / name). */
  externalFile?: { id: number; name: string };
  /** Perform Script by name calculation: the target is decided at run time. */
  dynamic?: boolean;
  missing?: boolean;
}

export interface ScriptLayoutRef { stepIndex: number; stepName: string; layoutId: number; layoutName?: string; missing?: boolean }

export interface ScriptFieldRef {
  stepIndex: number;
  stepName: string;
  occurrenceId?: number;
  occurrenceName?: string;
  tableId?: number;
  tableName?: string;
  fieldId?: number;
  fieldName?: string;
  /** target: the step writes it; criteria/sort: find or sort on it; formula: read by a calculation. */
  role: 'target' | 'criteria' | 'sort' | 'formula';
  resolved: boolean;
}

export interface ScriptReferences {
  callsScripts: ScriptCallRef[];
  referencesLayouts: ScriptLayoutRef[];
  referencesFields: ScriptFieldRef[];
}

/** Steps that perform another script, by step id. */
const CALL_STEP_IDS = new Set([1, 148, 164, 210]); // Perform Script, Install OnTimer Script, PSOS, PSOS with Callback

export function stepFormulas(step: ScriptStep): string[] {
  if (CREDENTIAL_STEP_IDS.has(step.stepId)) return [];
  const p = step.params as (Obj & { calculation?: string; parameter?: string; layoutCalculation?: string; scriptCalculation?: string; repetitionCalculation?: string }) | undefined;
  const out = new Set<string>();
  for (const c of step.calculations ?? []) if (c) out.add(c);
  for (const c of [p?.calculation, p?.parameter, p?.layoutCalculation, p?.scriptCalculation, p?.repetitionCalculation]) if (typeof c === 'string' && c) out.add(c);
  return [...out];
}

export function scriptReferences(schema: Schema, idx: SchemaIndex, script: Script): ScriptReferences {
  const callsScripts: ScriptCallRef[] = [];
  const referencesLayouts: ScriptLayoutRef[] = [];
  const referencesFields: ScriptFieldRef[] = [];
  const seenField = new Set<string>();
  const addField = (r: ScriptFieldRef) => {
    const k = `${r.stepIndex}|${r.role}|${r.occurrenceId}|${r.fieldId ?? r.fieldName}`;
    if (seenField.has(k)) return;
    seenField.add(k);
    referencesFields.push(r);
  };
  const fieldRef = (stepIndex: number, stepName: string, role: ScriptFieldRef['role'], occId: number | undefined, fieldId: number | undefined, occName?: string, fieldName?: string) => {
    const base = idx.baseOf(occId);
    const f = idx.fieldOf(occId, fieldId);
    addField({
      stepIndex,
      stepName,
      ...(occId !== undefined ? { occurrenceId: occId, occurrenceName: idx.occById.get(occId)?.name ?? occName } : {}),
      ...(base ? { tableId: base.id, tableName: base.name } : {}),
      ...(fieldId !== undefined ? { fieldId } : {}),
      ...(f?.name ?? fieldName ? { fieldName: f?.name ?? fieldName } : {}),
      role,
      resolved: !!f,
    });
  };

  script.steps.forEach((step, i) => {
    const stepIndex = i + 1;
    const p = step.params as (Obj & {
      script?: { id: number; name: string; file?: { id: number; name: string } };
      scriptCalculation?: string;
      layout?: { id: number; name: string };
      field?: { tableOccurrence: { id: number; name: string }; field: { id: number; name: string } };
      sort?: { field: { tableOccurrence: { id: number; name: string }; field: { id: number; name: string } } }[];
      requests?: { criteria: { field: { tableOccurrence: { id: number; name: string }; field: { id: number; name: string } } }[] }[];
    }) | undefined;
    if (CALL_STEP_IDS.has(step.stepId) && p) {
      if (p.script && p.script.id > 0) {
        const ext = p.script.file;
        const target = ext ? undefined : idx.scriptsById.get(p.script.id);
        callsScripts.push({
          stepIndex,
          stepName: step.name,
          scriptId: p.script.id,
          ...(target?.name ?? p.script.name ? { scriptName: target?.name ?? p.script.name } : {}),
          ...(ext ? { externalFile: { id: ext.id, name: ext.name } } : {}),
          ...(!ext && !target ? { missing: true } : {}),
        });
      } else if (p.scriptCalculation) {
        callsScripts.push({ stepIndex, stepName: step.name, scriptId: 0, dynamic: true });
      }
    }
    if (p?.layout && p.layout.id > 0) {
      const l = idx.layoutsById.get(p.layout.id);
      referencesLayouts.push({ stepIndex, stepName: step.name, layoutId: p.layout.id, ...(l?.name ?? p.layout.name ? { layoutName: l?.name ?? p.layout.name } : {}), ...(!l ? { missing: true } : {}) });
    }
    if (p?.field && (p.field.tableOccurrence?.id ?? 0) > 0) fieldRef(stepIndex, step.name, 'target', p.field.tableOccurrence.id, p.field.field?.id, p.field.tableOccurrence.name, p.field.field?.name);
    for (const s of p?.sort ?? []) if ((s.field?.tableOccurrence?.id ?? 0) > 0) fieldRef(stepIndex, step.name, 'sort', s.field.tableOccurrence.id, s.field.field?.id, s.field.tableOccurrence.name, s.field.field?.name);
    for (const r of p?.requests ?? []) for (const c of r.criteria ?? []) if ((c.field?.tableOccurrence?.id ?? 0) > 0) fieldRef(stepIndex, step.name, 'criteria', c.field.tableOccurrence.id, c.field.field?.id, c.field.tableOccurrence.name, c.field.field?.name);
    for (const text of stepFormulas(step)) {
      const parsed = parseFormula(schema, text, undefined, 'script-step');
      for (const d of parsed?.dependencies ?? []) {
        if (d.kind !== 'field' || d.occurrenceId === undefined) continue;
        fieldRef(stepIndex, step.name, 'formula', d.occurrenceId, d.fieldId);
      }
    }
  });
  return { callsScripts, referencesLayouts, referencesFields };
}

// ---------------------------------------------------------------------------------------------------------------
// Layout helpers (shared with solution-analysis.ts)
// ---------------------------------------------------------------------------------------------------------------

/** Read every layout design once; a decode failure yields an empty list and the error text. */
export function readDesigns(root: Node, schema: Schema): { layouts: LayoutDesign[]; themes: Theme[]; error?: string } {
  try {
    const d = readLayoutDesignsFromTree(root, schema);
    return { layouts: d.layouts, themes: d.themes };
  } catch (err) {
    return { layouts: [], themes: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export const cssDeclarationCount = (rules: readonly StyleRule[] | undefined) => (rules ?? []).reduce((n, r) => n + Object.keys(r.css ?? {}).length, 0);

function triggersJson(triggers: readonly ScriptTrigger[] | undefined, idx: SchemaIndex): Json[] | undefined {
  if (!triggers?.length) return undefined;
  return triggers.map((t) => jsonSafe({ event: t.event, scriptId: t.scriptId, script: idx.scriptsById.get(t.scriptId)?.name ?? t.script, parameter: t.parameter, modes: t.modes })!);
}

function objectJson(o: LayoutObject, idx: SchemaIndex): Json {
  const out: Obj = { id: o.id, kind: o.kind, bounds: { ...o.bounds } };
  if (o.name) out.name = o.name;
  if (o.text !== undefined && o.kind === 'text') out.text = o.text;
  if (o.field) {
    out.field = {
      tableOccurrenceId: o.field.tableOccurrenceId,
      tableOccurrence: idx.occById.get(o.field.tableOccurrenceId)?.name ?? o.field.tableOccurrence,
      fieldId: o.field.fieldId,
      field: idx.fieldOf(o.field.tableOccurrenceId, o.field.fieldId)?.name ?? o.field.field,
      display: o.field.display,
      repetitions: o.field.repetitions,
      valueListId: o.field.valueListId,
      valueList: o.field.valueListId !== undefined ? idx.valueListsById.get(o.field.valueListId)?.name ?? o.field.valueList : undefined,
    };
  }
  if (o.portal) {
    out.portal = {
      tableOccurrenceId: o.portal.tableOccurrenceId,
      tableOccurrence: idx.occById.get(o.portal.tableOccurrenceId)?.name ?? o.portal.tableOccurrence,
      rows: o.portal.rows,
      initialRow: o.portal.initialRow,
      sort: o.portal.sort?.map((s) => ({ tableOccurrenceId: s.field.tableOccurrenceId, fieldId: s.field.fieldId, field: idx.fieldOf(s.field.tableOccurrenceId, s.field.fieldId)?.name ?? s.field.field, descending: !!s.descending })),
      filter: o.portal.filter,
      allowDelete: o.portal.allowDelete,
    };
  }
  if (o.action) {
    const a = o.action;
    out.button = {
      stepId: a.stepId,
      step: a.step,
      scriptId: a.scriptId,
      script: a.scriptId !== undefined && !a.file ? idx.scriptsById.get(a.scriptId)?.name ?? a.script : a.script,
      externalFile: a.file,
      layoutId: a.layoutId,
      layout: a.layoutId !== undefined ? idx.layoutsById.get(a.layoutId)?.name ?? a.layout : undefined,
      parameter: CREDENTIAL_STEP_IDS.has(a.stepId) ? undefined : a.parameter,
      line: CREDENTIAL_STEP_IDS.has(a.stepId) ? undefined : a.line,
      params: a.params ? (CREDENTIAL_STEP_IDS.has(a.stepId) ? { credentialsRedacted: true } : a.params) : undefined,
    };
  }
  if (o.hide) out.hide = { formula: o.hide.formula, inFind: o.hide.inFind };
  if (o.conditions?.length) out.conditionalFormatting = o.conditions.map((c) => ({ formula: c.formula, declarations: cssDeclarationCount(c.rules) }));
  const trig = triggersJson(o.triggers, idx);
  if (trig) out.triggers = trig;
  if (o.webUrl) out.webViewerUrl = o.webUrl;
  if (o.tooltip) out.tooltip = o.tooltip;
  if (o.placeholder) out.placeholder = o.placeholder;
  if (o.style?.name) out.style = o.style.displayName ?? o.style.name;
  const local = cssDeclarationCount(o.style?.rules);
  if (local) out.localStyleDeclarations = local;
  if (o.chart) out.chart = true;
  if (o.children?.length) out.children = o.children.map((c) => objectJson(c, idx));
  return jsonSafe(out)!;
}

export function walkObjects(objects: readonly LayoutObject[], visit: (o: LayoutObject, depth: number) => void, depth = 1): void {
  for (const o of objects) {
    visit(o, depth);
    if (o.children?.length) walkObjects(o.children, visit, depth + 1);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------------------------------

export interface SolutionDdr {
  format: 'openfm-ddr';
  version: 1;
  file: { format: string; creator: string; versionDate: string; versionNum: number };
  domains: SolutionDdrDomain[];
  counts: Record<string, number>;
  schema?: Json;
  relationshipGraph?: Json;
  scripts?: Json;
  layouts?: Json;
  valueLists?: Json;
  customFunctions?: Json;
  fileOptions?: Json;
  dataSources?: Json;
  containerDirectories?: Json;
  customMenus?: Json;
  customMenuSets?: Json;
  themes?: Json;
  security?: Json;
}

export function exportSolutionDdr(root: Node, schema: Schema, opts: SolutionDdrOptions = {}): SolutionDdr {
  const want = new Set<SolutionDdrDomain>(opts.domains?.length ? opts.domains : SOLUTION_DDR_DOMAINS);
  for (const d of want) if (!SOLUTION_DDR_DOMAINS.includes(d)) throw new Error(`unknown DDR domain: ${d}`);
  const domains = SOLUTION_DDR_DOMAINS.filter((d) => want.has(d));
  const includeObjects = opts.includeLayoutObjects !== false;
  const includeSteps = opts.includeScriptSteps !== false;
  const idx = indexSchema(schema);
  const counts: Record<string, number> = {
    tables: schema.tables.length,
    fields: schema.tables.reduce((n, t) => n + t.fields.length, 0),
    tableOccurrences: schema.tableOccurrences.length,
    relationships: schema.relationships.length,
    scripts: schema.scripts.length,
    scriptSteps: schema.scripts.reduce((n, s) => n + s.steps.length, 0),
    layouts: schema.layouts.length,
    valueLists: schema.valueLists.length,
    customFunctions: (schema.customFunctions ?? []).length,
    dataSources: (schema.dataSources ?? []).length,
    customMenus: (schema.customMenus ?? []).length,
    customMenuSets: (schema.customMenuSets ?? []).length,
    themes: (schema.themes ?? []).length,
    accounts: (schema.accounts ?? []).length,
    privilegeSets: (schema.privilegeSets ?? []).length,
    extendedPrivileges: (schema.extendedPrivileges ?? []).length,
  };
  const out: SolutionDdr = {
    format: 'openfm-ddr',
    version: 1,
    file: { format: schema.header.format, creator: schema.header.creator, versionDate: schema.header.versionDate, versionNum: schema.header.versionNum },
    domains,
    counts,
  };

  if (want.has('schema')) {
    out.schema = jsonSafe({
      tables: [...schema.tables].sort(byId).map((t) => ({
        id: t.id,
        name: t.name,
        fieldCount: t.fields.length,
        fields: [...t.fields].sort(byId).map((f) => {
          const o = f.options;
          return {
            id: f.id,
            name: f.name,
            type: f.type,
            kind: f.kind,
            global: !!o?.global,
            stored: !o?.unstored,
            indexed: o?.index ? { value: !!o.index.value, word: !!o.index.word } : false,
            autoIndex: !o?.noAutoIndex,
            repetitions: o?.repetitions ?? 1,
            autoEnter: o?.autoEnter ? { ...o.autoEnter, calculation: o.autoEnter.calculation ? f.calculation ?? true : undefined } : undefined,
            validation: o?.validation,
            summary: f.summary,
            calculation: f.kind === 'calculation' ? { formula: f.calculation, contextOccurrenceId: f.calculationContextId, contextOccurrence: f.calculationContextId !== undefined ? idx.occById.get(f.calculationContextId)?.name : undefined, evaluateWhenEmpty: o?.evaluateWhenEmpty } : undefined,
            externalStorage: o?.externalStorage,
            comment: f.comment,
          };
        }),
      })),
    });
  }

  if (want.has('relationshipGraph')) {
    out.relationshipGraph = jsonSafe({
      tableOccurrences: [...schema.tableOccurrences].sort(byId).map((o) => ({
        id: o.id,
        name: o.name,
        baseTableId: o.baseTableId,
        baseTableName: o.baseTableId !== undefined && o.dataSourceId === undefined ? idx.tablesById.get(o.baseTableId)?.name : undefined,
        dataSourceId: o.dataSourceId,
        dataSourceName: o.dataSourceId !== undefined ? (schema.dataSources ?? []).find((d) => d.id === o.dataSourceId)?.name : undefined,
        bounds: o.graph ? { x: o.graph.left, y: o.graph.top, w: o.graph.width, h: o.graph.height } : undefined,
        color: o.color,
      })),
      relationships: [...schema.relationships].sort(byId).map((r) => ({
        id: r.id,
        leftTableOccurrenceId: r.leftTableOccurrenceId,
        leftTableOccurrence: idx.occById.get(r.leftTableOccurrenceId)?.name ?? r.leftTableOccurrence,
        rightTableOccurrenceId: r.rightTableOccurrenceId,
        rightTableOccurrence: idx.occById.get(r.rightTableOccurrenceId)?.name ?? r.rightTableOccurrence,
        predicates: r.predicates.map((p) => ({
          leftFieldId: p.leftFieldId,
          leftField: idx.fieldOf(r.leftTableOccurrenceId, p.leftFieldId)?.name ?? p.leftField,
          operator: p.operator,
          rightFieldId: p.rightFieldId,
          rightField: idx.fieldOf(r.rightTableOccurrenceId, p.rightFieldId)?.name ?? p.rightField,
        })),
        sorted: r.sorted,
        leftCreate: !!r.leftCreate,
        rightCreate: !!r.rightCreate,
        leftDelete: !!r.leftDelete,
        rightDelete: !!r.rightDelete,
        foreignKey: r.foreignKey,
      })),
    });
  }

  if (want.has('scripts')) {
    const { paths, folders } = folderPaths(schema.scriptOrder);
    out.scripts = jsonSafe({
      folders,
      scripts: [...schema.scripts].sort(byId).map((s) => {
        const refs = scriptReferences(schema, idx, s);
        return {
          id: s.id,
          name: s.name,
          folderPath: paths.get(s.id) ?? [],
          fullAccess: !!s.fullAccess,
          stepCount: s.steps.length,
          enabledStepCount: s.steps.filter((x) => x.enabled).length,
          steps: includeSteps
            ? s.steps.map((step, i) => {
                const cred = CREDENTIAL_STEP_IDS.has(step.stepId);
                return {
                  index: i + 1,
                  stepId: step.stepId,
                  name: step.name,
                  enabled: step.enabled,
                  line: cred ? `${step.name} [credentials redacted]` : step.line,
                  text: cred ? undefined : step.text,
                  calculations: cred ? undefined : step.calculations,
                  params: redactedParams(step),
                };
              })
            : undefined,
          ...refs,
        };
      }),
    });
  }

  if (want.has('layouts') || want.has('themes')) {
    const designs = readDesigns(root, schema);
    const designById = new Map(designs.layouts.map((d) => [d.id, d]));
    if (want.has('layouts')) {
      const { paths, folders } = folderPaths(schema.layoutOrder);
      out.layouts = jsonSafe({
        folders,
        decodeError: designs.error,
        layouts: [...schema.layouts].sort(byId).map((l) => {
          const d = designById.get(l.id);
          let objectCount = 0;
          if (d) walkObjects(d.objects, () => objectCount++);
          const occId = d?.tableOccurrenceId ?? l.tableOccurrenceId;
          return {
            id: l.id,
            name: l.name,
            folderPath: paths.get(l.id) ?? [],
            baseTableOccurrenceId: occId,
            baseTableOccurrence: occId !== undefined ? idx.occById.get(occId)?.name : undefined,
            themeId: d?.themeId,
            theme: d?.themeId !== undefined ? (schema.themes ?? []).find((t) => t.id === d.themeId)?.name : undefined,
            width: d?.width,
            view: d?.view,
            menuSetId: d?.menuSetId,
            parts: d?.parts.map((p) => ({ kind: p.kind, top: p.top, height: p.height, breakField: p.breakField })),
            triggers: triggersJson(d?.triggers, idx),
            objectCount,
            objects: includeObjects && d ? d.objects.map((o) => objectJson(o, idx)) : undefined,
            decoded: !!d,
          };
        }),
      });
    }
    if (want.has('themes')) {
      const decoded = new Map(designs.themes.map((t) => [t.id, t]));
      out.themes = jsonSafe(
        [...(schema.themes ?? [])].sort(byId).map((t) => {
          const d = decoded.get(t.id);
          return { id: t.id, name: t.name, internalName: d?.internalName, styleCount: d?.styles.length, layoutCount: designs.layouts.filter((l) => l.themeId === t.id).length };
        }),
      );
    }
  }

  if (want.has('valueLists')) {
    out.valueLists = jsonSafe(
      [...schema.valueLists].sort(byId).map((v) => ({
        id: v.id,
        name: v.name,
        kind: v.external ? 'external' : v.field ? 'field' : 'custom',
        values: v.values,
        field: v.field
          ? {
              occurrenceId: v.field.occurrenceId,
              occurrence: idx.occById.get(v.field.occurrenceId)?.name,
              fieldId: v.field.fieldId,
              field: idx.fieldOf(v.field.occurrenceId, v.field.fieldId)?.name,
              secondFieldId: v.field.secondFieldId,
              secondField: idx.fieldOf(v.field.occurrenceId, v.field.secondFieldId)?.name,
              showSecondOnly: v.field.showSecondOnly,
              relatedFromId: v.field.relatedFromId,
              relatedFrom: v.field.relatedFromId !== undefined ? idx.occById.get(v.field.relatedFromId)?.name : undefined,
              sortBySecond: v.field.sortBySecond,
            }
          : undefined,
        external: v.external,
      })),
    );
  }

  if (want.has('customFunctions')) {
    out.customFunctions = jsonSafe([...(schema.customFunctions ?? [])].sort(byId).map((c) => ({ id: c.id, name: c.name, parameters: c.parameters, formula: c.formula, language: c.language ?? 'calculation' })));
  }

  if (want.has('fileOptions')) {
    const fo = schema.fileOptions;
    out.fileOptions = jsonSafe({
      onFirstWindowOpen: fo?.onFirstWindowOpen ? { scriptId: fo.onFirstWindowOpen.scriptId, script: idx.scriptsById.get(fo.onFirstWindowOpen.scriptId)?.name ?? fo.onFirstWindowOpen.script } : null,
      onLastWindowClose: fo?.onLastWindowClose ? { scriptId: fo.onLastWindowClose.scriptId, script: idx.scriptsById.get(fo.onLastWindowClose.scriptId)?.name ?? fo.onLastWindowClose.script } : null,
      onWindowOpen: fo?.onWindowOpen ?? null,
      onWindowClose: fo?.onWindowClose ?? null,
      openLayoutId: fo?.openLayoutId ?? null,
      openLayout: fo?.openLayoutId !== undefined ? idx.layoutsById.get(fo.openLayoutId)?.name ?? fo.openLayout ?? null : null,
      defaultMenuSetId: schema.defaultMenuSetId ?? null,
      pageSetup: schema.pageSetup ?? null,
    });
  }

  if (want.has('dataSources')) {
    out.dataSources = jsonSafe([...(schema.dataSources ?? [])].sort(byId).map((d) => ({ id: d.id, name: d.name, paths: d.paths, occurrenceIds: schema.tableOccurrences.filter((o) => o.dataSourceId === d.id).map((o) => o.id).sort((a, b) => a - b) })));
  }

  if (want.has('containerDirectories')) {
    out.containerDirectories = jsonSafe([...(schema.containerDirectories ?? [])].sort(byId));
  }

  if (want.has('customMenus')) {
    out.customMenus = jsonSafe(
      [...(schema.customMenus ?? [])].sort(byId).map((m) => ({
        id: m.id,
        name: m.name,
        basedOn: m.basedOn,
        comment: m.comment,
        installWhen: m.installWhen,
        items: m.items.map((it, i) => ({ index: i + 1, kind: it.kind, title: it.title, command: it.command, commandId: it.commandId, submenuId: it.submenuId, scriptId: it.scriptId, script: it.scriptId !== undefined ? idx.scriptsById.get(it.scriptId)?.name ?? it.script : undefined, parameter: it.parameter, installWhen: it.installWhen, shortcut: it.shortcut })),
      })),
    );
  }

  if (want.has('customMenuSets')) {
    out.customMenuSets = jsonSafe([...(schema.customMenuSets ?? [])].sort(byId).map((s) => ({ id: s.id, name: s.name, comment: s.comment, menuIds: s.menuIds })));
  }

  if (want.has('security')) out.security = securityJson(root, schema);
  return out;
}

/** Redacted security metadata (accounts, privilege sets, extended privileges) without sign-in verifiers. */
export function buildSecuritySummary(snapshot: ReadSnapshot): Json {
  const schema = snapshot.designSchema();
  const root = snapshot.rootNode?.();
  if (root) return securityJson(root, schema);
  const sec = snapshot.security();
  const fakeRoot = {
    child: (...path: number[]) => {
      if (path.length === 4 && path[0] === 23 && path[2] === 5) {
        if (path[1] === 1) return sec.accounts?.child(path[3]);
        if (path[1] === 2) return sec.privilegeSets?.child(path[3]);
        if (path[1] === 3) return sec.extendedPrivileges?.child(path[3]);
      }
      return undefined;
    },
  } as unknown as Node;
  return securityJson(fakeRoot, schema);
}

/** Redacted security metadata, built field by field from a whitelist (never spread from reader objects). */
function securityJson(root: Node, schema: Schema): Json {
  const setName = new Map((schema.privilegeSets ?? []).map((p) => [p.id, p.name]));
  const accounts = [...(schema.accounts ?? [])].sort(byId).map((a) => {
    let description: string | undefined;
    try {
      description = root.child(23, 1, 5, a.id)?.textOrLong(3) || undefined;
    } catch {
      description = undefined;
    }
    return {
      id: a.id,
      name: a.name,
      type: a.external ? 'external' : 'filemaker',
      privilegeSetId: a.privilegeSetId ?? null,
      privilegeSet: a.privilegeSetId !== undefined ? setName.get(a.privilegeSetId) ?? null : null,
      active: !a.inactive,
      description: description ?? null,
      hasPassword: !!a.passwordVerifier,
      undecoded: a.undecoded?.length ? a.undecoded.length : 0,
    };
  });
  const privilegeSets = [...(schema.privilegeSets ?? [])].sort(byId).map((p) => ({
    id: p.id,
    name: p.name,
    comment: p.comment ?? null,
    records: p.customRecordAccess ? 'custom' : { view: p.records.view, create: p.records.create, edit: p.records.edit, delete: p.records.delete },
    customTableCount: p.tableRecords?.length ?? 0,
    customFieldTableCount: p.tableRecords?.filter((t) => t.fields?.length).length ?? 0,
    layouts: p.layouts,
    valueLists: p.valueLists,
    scripts: p.scripts,
    extendedPrivileges: [...p.extendedPrivileges].sort(),
    printing: p.printing ?? null,
    exporting: p.exporting ?? null,
    allowModifyPassword: p.allowModifyPassword ?? null,
    idleDisconnect: p.idleDisconnect ?? null,
    accountCount: accounts.filter((a) => a.privilegeSetId === p.id).length,
  }));
  const extendedPrivileges = [...(schema.extendedPrivileges ?? [])].sort(byId).map((e) => {
    let description: string | undefined;
    try {
      description = root.child(23, 3, 5, e.id)?.textOrLong(3) || undefined;
    } catch {
      description = undefined;
    }
    return {
      id: e.id,
      keyword: e.name,
      description: description ?? null,
      privilegeSetIds: (schema.privilegeSets ?? []).filter((p) => p.extendedPrivileges.includes(e.name)).map((p) => p.id).sort((a, b) => a - b),
    };
  });
  return jsonSafe({ accounts, privilegeSets, extendedPrivileges })!;
}
