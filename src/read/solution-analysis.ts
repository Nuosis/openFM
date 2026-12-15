// fm2web-equivalent solution analysis (Stream B1).
//
// Pure and deterministic: reads `root` + `schema` only and returns plain JSON. Runs the ten fm2web analysis scopes
// (fm2web_cli/analyse/service.py finding types: schema_quality, script_call_graph, script_semantics,
// script_data_access, layout_implementation, feature_flow, security_mapping, workflow_candidate, business_feature,
// migration_risk) with each scope's fm2web overview/profile finding kept for parity, then adds openFM's
// verifyDesignState broken-reference audit and FileMaker best-practice checks on top.
//
// Findings never carry account sign-in material: security findings use ids, names and flags only, and credential
// script steps (see CREDENTIAL_STEP_IDS) contribute no formula text.
import { FILEMAKER_FUNCTIONS, PLUGIN_FUNCTIONS, type LayoutDesign, type LayoutObject, type Node, type Schema, type Script, type ScriptStep } from '../../vendor/fmp12-reader/src/index.ts';
import { verifyDesignState, type DesignVerifyReport } from '../native/design-verify.ts';
import { formula as parseFormula } from './inspect.ts';
import {
  CREDENTIAL_STEP_IDS,
  cssDeclarationCount,
  folderPaths,
  indexSchema,
  readDesigns,
  scriptReferences,
  stepFormulas,
  walkObjects,
  type SchemaIndex,
  type ScriptReferences,
} from './solution-ddr.ts';

export type AnalysisScope =
  | 'schema_quality'
  | 'script_call_graph'
  | 'script_semantics'
  | 'script_data_access'
  | 'layouts'
  | 'feature_flows'
  | 'security'
  | 'workflow_candidates'
  | 'business_features'
  | 'migration_risk';

export const ANALYSIS_SCOPES: readonly AnalysisScope[] = [
  'schema_quality',
  'script_call_graph',
  'script_semantics',
  'script_data_access',
  'layouts',
  'feature_flows',
  'security',
  'workflow_candidates',
  'business_features',
  'migration_risk',
];

/** fm2web's finding_type for each scope. */
export const FM2WEB_FINDING_TYPE: Readonly<Record<AnalysisScope, string>> = {
  schema_quality: 'schema_quality',
  script_call_graph: 'script_call_graph',
  script_semantics: 'script_semantics',
  script_data_access: 'script_data_access',
  layouts: 'layout_implementation',
  feature_flows: 'feature_flow',
  security: 'security_mapping',
  workflow_candidates: 'workflow_candidate',
  business_features: 'business_feature',
  migration_risk: 'migration_risk',
};

export type Severity = 'info' | 'warning' | 'error';

export interface AnalysisFinding {
  id: string;
  scope: AnalysisScope;
  findingType: string;
  code: string;
  severity: Severity;
  title: string;
  summary: string;
  confidence: number;
  /** Native ids locating the finding (scriptId, layoutId, tableId, fieldId, occurrenceId, ...). */
  refs: Record<string, number | string>;
  payload: Record<string, unknown>;
}

export interface CallGraph {
  nodes: { scriptId: number; name: string; folderPath: string[]; incoming: number; outgoing: number; invokedBy: string[] }[];
  edges: { from: number; to: number; stepIndex: number; step: string }[];
  entryPoints: number[];
  orphans: number[];
  cycles: number[][];
  missingTargets: { from: number; stepIndex: number; scriptId: number }[];
  dynamicCalls: { from: number; stepIndex: number }[];
  externalCalls: { from: number; stepIndex: number; file: string; scriptId: number }[];
}

export interface TableAccess { tableId: number; tableName: string; read: boolean; write: boolean; create: boolean; delete: boolean }

export interface FeatureFlow {
  id: string;
  source: 'layout' | 'file-options' | 'custom-menu';
  layoutId?: number;
  layoutName?: string;
  menuId?: number;
  menuName?: string;
  baseTableId?: number;
  baseTableName?: string;
  entries: { via: string; objectId?: number; event?: string; scriptId: number; scriptName?: string }[];
  scripts: number[];
  tables: TableAccess[];
  layoutsReached: number[];
  integrationSurfaces: string[];
  layoutFieldCount: number;
}

export interface TableOccurrenceGroup {
  id: number;
  anchorOccurrenceId: number | null;
  anchorName: string | null;
  occurrenceIds: number[];
  baseTableIds: number[];
  relationshipCount: number;
  cyclomatic: number;
  layoutAnchorIds: number[];
  isTree: boolean;
  conforms: boolean;
  spiderweb: boolean;
  namingPrefixAdherence: number | null;
}

export interface AnchorBuoyAudit {
  verdict: 'anchor-buoy' | 'mixed' | 'spiderweb' | 'not-applicable';
  adherenceScore: number;
  groupCount: number;
  multiOccurrenceGroupCount: number;
  conformingGroupCount: number;
  spiderwebGroupIds: number[];
  isolatedOccurrenceIds: number[];
  crossGroupReferences: { layoutId: number; layoutName: string; objectId: number; kind: 'field' | 'portal'; occurrenceId: number; layoutGroupId: number; objectGroupId: number }[];
  layoutsOnBuoys: { layoutId: number; layoutName: string; occurrenceId: number; groupId: number; anchorOccurrenceId: number | null }[];
  groups: TableOccurrenceGroup[];
}

export interface SolutionAnalysis {
  summary: Record<string, unknown>;
  counts: { findings: number; bySeverity: Record<Severity, number>; byScope: Record<string, number>; byCode: Record<string, number>; entities: Record<string, number> };
  brokenReferences: { ok: boolean; issueCount: number; summary: Record<string, number>; issues: DesignVerifyReport['issues'] };
  findings: AnalysisFinding[];
  callGraph: CallGraph | null;
  featureFlows: FeatureFlow[] | null;
  anchorBuoyAudit: AnchorBuoyAudit | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Thresholds (FileMaker best practice; fm2web's own large-script cut-off is 100 steps)
// ---------------------------------------------------------------------------------------------------------------
const WIDE_TABLE_FIELDS = 100;
const FM2WEB_LARGE_SCRIPT_STEPS = 100;
const LONG_SCRIPT_STEPS = 150;
const VERY_LONG_SCRIPT_STEPS = 500;
const HIGH_LAYOUT_OBJECTS = 200;
const DEEP_OBJECT_NESTING = 5;
const HEAVY_LOCAL_STYLE_DECLARATIONS = 200;
const GLOBAL_HEAVY_TABLE = 20;
const FLOW_SCRIPT_LIMIT = 50;

const WORKFLOW_STOPWORDS = new Set([
  'script', 'layout', 'table', 'data', 'record', 'records', 'list', 'detail', 'new', 'edit', 'delete', 'copy', 'set', 'get', 'open', 'close', 'create', 'update', 'select', 'selector', 'utility', 'utils', 'test', 'dev', 'admin', 'web', 'api',
]);
const nameTokens = (name: string) => (name.match(/[A-Za-z][A-Za-z0-9]{2,}/g) ?? []).map((t) => t.toLowerCase());

// ---------------------------------------------------------------------------------------------------------------
// Step classification
// ---------------------------------------------------------------------------------------------------------------

/** fm2web's _classify_step_profile action rules, applied to "<step name> <script line> <called script>". */
const ACTION_RULES: readonly [string, readonly string[]][] = [
  ['create', ['new record', 'duplicate record', 'new request']],
  ['read_query', ['perform find', 'enter find mode', 'find matching', 'show all records', 'show omitted', 'constrain found set', 'extend found set', 'go to related record', 'execute sql']],
  ['update', ['set field', 'replace field', 'insert calculated result', 'commit record', 'commit records', 'revert record']],
  ['delete', ['delete record', 'delete all records', 'delete portal row', 'clear']],
  ['navigation', ['go to layout', 'go to object', 'go to field', 'go to record', 'go to portal row', 'select window', 'new window', 'close window', 'adjust window']],
  ['script_control', ['perform script', 'exit script', 'halt script', 'pause/resume script', 'resume script', 'install on timer script', 'install ontimer script']],
  ['external_integration', ['insert from url', 'open url', 'send mail', 'smtp', 'curl', 'web viewer']],
  ['file_io', ['import records', 'export records', 'save records as pdf', 'save a copy', 'insert file', 'export field contents', 'create data file', 'open data file', 'write to data file', 'read from data file', 'close data file']],
  ['json_transform', ['jsonsetelement', 'jsongetelement', 'jsondeleteelement', 'jsonformatelements', 'jsonlistkeys', 'jsonlistvalues']],
  ['error_handling', ['set error capture', 'get(lasterror', 'get ( lasterror', 'get(lasterrordetail', 'get(lasterrorlocation']],
  ['variable_state', ['set variable', 'set variable by name']],
  ['ui_feedback', ['show custom dialog', 'show/hide object', 'refresh window', 'refresh object', 'beep', 'show tooltip']],
  ['printing_reporting', ['print', 'print setup', 'preview mode', 'save records as pdf']],
];

const BRANCH_STEPS = new Set(['If', 'Else If', 'Else', 'End If']);
const LOOP_STEPS = new Set(['Loop', 'End Loop', 'Exit Loop If']);
const DELEGATION_STEPS = new Set(['Perform Script', 'Perform Script on Server', 'Perform Script on Server with Callback', 'Install OnTimer Script']);
const TERMINATION_STEPS = new Set(['Exit Script', 'Halt Script']);
const PAUSE_STEPS = new Set(['Pause/Resume Script']);

const AI_STEP_IDS = new Set([202, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 225, 226, 227, 240, 241]);
const DEPRECATED_STEPS = new Set(['Send DDE Execute', 'Send Event', 'Speak', 'Open Remote', 'Set Multi-User', 'Open Sharing', 'Perform AppleScript']);
const OS_AUTOMATION_STEPS = new Set(['Perform AppleScript', 'Send Event', 'Send DDE Execute', 'Speak']);
const ERROR_PRONE_STEPS = new Set([
  'Perform Find', 'Perform Find/Replace', 'Constrain Found Set', 'Extend Found Set', 'Go to Related Record', 'Import Records', 'Export Records', 'Delete Record/Request',
  'Delete All Records', 'Delete Portal Row', 'Truncate Table', 'Insert from URL', 'Open URL', 'Send Mail', 'Execute SQL', 'Commit Records/Requests', 'Save Records as PDF',
  'Save Records as Excel', 'Perform Script on Server', 'Execute FileMaker Data API', 'Open Data File', 'Write to Data File', 'Read from Data File',
]);
const READ_TARGET_STEPS = new Set(['Go to Field', 'Export Field Contents', 'Copy', 'Go to Portal Row', 'Set Selection', 'Scroll Window', 'Sort Records', 'Sort Records by Field', 'Perform Find', 'Find Matching Records', 'Constrain Found Set', 'Extend Found Set', 'Enter Find Mode', 'Go to Record/Request/Page']);
const CREATE_STEPS = new Set(['New Record/Request', 'Duplicate Record/Request', 'Import Records']);
const DELETE_STEPS = new Set(['Delete Record/Request', 'Delete All Records', 'Truncate Table', 'Delete Portal Row']);

function integrationKind(step: ScriptStep): string | undefined {
  const n = step.name;
  if (n === 'Insert from URL' || n === 'Open URL') return 'http_or_api';
  if (n === 'Send Mail') return 'email';
  if (n === 'Execute SQL') return 'odbc_sql';
  if (n === 'Execute FileMaker Data API') return 'data_api';
  if (n === 'Perform Script on Server' || n === 'Perform Script on Server with Callback') return 'server_side_script';
  if (n === 'Trigger Claris Connect Flow') return 'claris_connect';
  if (n === 'Set Web Viewer' || n === 'Flush Web Viewer Cookies') return 'web_viewer';
  if (n === 'Install Plug-In File') return 'plugin';
  if (OS_AUTOMATION_STEPS.has(n)) return 'os_automation';
  if (AI_STEP_IDS.has(step.stepId)) return 'ai';
  if (/import records|export records|save records as|export field contents|insert file|data file|delete file|rename file|create pdf|append pdf|print pdf/i.test(n)) return 'file_io';
  return undefined;
}

interface Semantics {
  actionCounts: Record<string, number>;
  intentCounts: Record<string, number>;
  dataMutation: Record<string, number>;
  controlFlow: Record<string, number>;
  stepActions: { ordinal: number; stepName: string; actions: string[]; intents: string[]; dataMutation: string[]; controlFlow: string[]; calledScript?: string }[];
  integrationSurfaces: { kind: string; ordinal: number; stepName: string }[];
}

const inc = (m: Record<string, number>, k: string, by = 1) => { m[k] = (m[k] ?? 0) + by; };
const sortedRecord = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

function semanticsOf(script: Script, refs: ScriptReferences): Semantics {
  const actionCounts: Record<string, number> = {};
  const intentCounts: Record<string, number> = {};
  const dataMutation: Record<string, number> = {};
  const controlFlow: Record<string, number> = {};
  const stepActions: Semantics['stepActions'] = [];
  const integrationSurfaces: Semantics['integrationSurfaces'] = [];
  const calledByStep = new Map(refs.callsScripts.map((c) => [c.stepIndex, c.scriptName ?? '']));
  script.steps.forEach((step, i) => {
    const ordinal = i + 1;
    const called = calledByStep.get(ordinal) ?? '';
    const line = CREDENTIAL_STEP_IDS.has(step.stepId) ? '' : step.line ?? '';
    const hay = `${step.name} ${line} ${called}`.toLowerCase();
    const actions = ACTION_RULES.filter(([, needles]) => needles.some((n) => hay.includes(n))).map(([a]) => a);
    const flow: string[] = [];
    if (BRANCH_STEPS.has(step.name)) flow.push('branch');
    if (LOOP_STEPS.has(step.name)) flow.push('loop');
    if (DELEGATION_STEPS.has(step.name)) flow.push('delegation');
    if (TERMINATION_STEPS.has(step.name)) flow.push('termination');
    if (PAUSE_STEPS.has(step.name)) flow.push('pause');
    const kind = integrationKind(step);
    if (kind) integrationSurfaces.push({ kind, ordinal, stepName: step.name });
    if (!actions.length) {
      for (const f of flow) inc(controlFlow, f);
      return;
    }
    const intents: string[] = [];
    if (actions.some((a) => a === 'create' || a === 'update' || a === 'delete')) intents.push('data_mutation');
    if (actions.includes('read_query')) intents.push('search_or_read');
    if (actions.includes('navigation') || actions.includes('ui_feedback')) intents.push('user_interface');
    if (actions.includes('external_integration') || actions.includes('file_io')) intents.push('external_boundary');
    if (actions.includes('json_transform')) intents.push('data_transform');
    if (actions.includes('error_handling')) intents.push('resilience');
    if (called) intents.push('delegation');
    const mut = actions.filter((a) => a === 'create' || a === 'update' || a === 'delete');
    for (const a of actions) inc(actionCounts, a);
    for (const x of intents) inc(intentCounts, x);
    for (const m of mut) inc(dataMutation, m);
    for (const f of flow) inc(controlFlow, f);
    stepActions.push({ ordinal, stepName: step.name, actions, intents, dataMutation: mut, controlFlow: flow, ...(called ? { calledScript: called } : {}) });
  });
  return { actionCounts: sortedRecord(actionCounts), intentCounts: sortedRecord(intentCounts), dataMutation: sortedRecord(dataMutation), controlFlow: sortedRecord(controlFlow), stepActions, integrationSurfaces };
}

interface DataAccess {
  tables: TableAccess[];
  fieldsRead: { tableId: number; fieldId: number; name: string }[];
  fieldsWritten: { tableId: number; fieldId: number; name: string }[];
  unknownContextMutations: { stepIndex: number; stepName: string; kind: 'create' | 'delete' }[];
  integrationSurfaces: string[];
  writesInsideLoop: boolean;
}

function dataAccessOf(script: Script, refs: ScriptReferences, idx: SchemaIndex, sem: Semantics): DataAccess {
  const tables = new Map<number, TableAccess>();
  const touch = (tableId: number | undefined, what: 'read' | 'write' | 'create' | 'delete') => {
    if (tableId === undefined) return;
    const t = idx.tablesById.get(tableId);
    if (!t) return;
    let a = tables.get(tableId);
    if (!a) tables.set(tableId, (a = { tableId, tableName: t.name, read: false, write: false, create: false, delete: false }));
    a[what] = true;
  };
  const fr = new Map<string, { tableId: number; fieldId: number; name: string }>();
  const fw = new Map<string, { tableId: number; fieldId: number; name: string }>();
  const refsByStep = new Map<number, ScriptReferences['referencesFields']>();
  for (const r of refs.referencesFields) {
    const list = refsByStep.get(r.stepIndex) ?? [];
    list.push(r);
    refsByStep.set(r.stepIndex, list);
  }
  const unknown: DataAccess['unknownContextMutations'] = [];
  let ctxOcc: number | undefined;
  let loopDepth = 0;
  let writesInsideLoop = false;
  script.steps.forEach((step, i) => {
    const stepIndex = i + 1;
    if (!step.enabled) return;
    const p = step.params as { layout?: { id: number }; tableOccurrence?: { id: number }; layoutDestination?: string } | undefined;
    if (step.name === 'Loop') loopDepth++;
    else if (step.name === 'End Loop') loopDepth = Math.max(0, loopDepth - 1);
    for (const r of refsByStep.get(stepIndex) ?? []) {
      if (r.tableId === undefined) continue;
      const write = r.role === 'target' && !READ_TARGET_STEPS.has(step.name);
      touch(r.tableId, write ? 'write' : 'read');
      if (write && loopDepth > 0) writesInsideLoop = true;
      if (r.fieldId !== undefined && r.resolved) {
        const k = `${r.tableId}:${r.fieldId}`;
        const entry = { tableId: r.tableId, fieldId: r.fieldId, name: `${r.tableName}::${r.fieldName}` };
        (write ? fw : fr).set(k, entry);
      }
    }
    const ctxTable = idx.baseOf(ctxOcc)?.id;
    if (CREATE_STEPS.has(step.name) || DELETE_STEPS.has(step.name)) {
      const kind = CREATE_STEPS.has(step.name) ? 'create' : 'delete';
      const explicitOcc = p?.tableOccurrence?.id;
      const tableId = explicitOcc !== undefined ? idx.baseOf(explicitOcc)?.id : step.name === 'Delete Portal Row' ? undefined : ctxTable;
      if (tableId !== undefined) touch(tableId, kind);
      else unknown.push({ stepIndex, stepName: step.name, kind });
      if (loopDepth > 0) writesInsideLoop = true;
    }
    if (/^(Perform Find|Enter Find Mode|Show All Records|Sort Records|Export Records|Constrain Found Set|Extend Found Set)$/.test(step.name)) touch(ctxTable, 'read');
    if (step.name === 'Go to Layout') {
      if (p?.layout && p.layout.id > 0) ctxOcc = idx.layoutsById.get(p.layout.id)?.tableOccurrenceId;
      else ctxOcc = undefined;
    } else if (step.name === 'Go to Related Record') {
      const lay = p?.layout && p.layout.id > 0 ? idx.layoutsById.get(p.layout.id)?.tableOccurrenceId : undefined;
      ctxOcc = lay ?? p?.tableOccurrence?.id ?? undefined;
    }
  });
  const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return {
    tables: [...tables.values()].sort((a, b) => a.tableId - b.tableId),
    fieldsRead: [...fr.values()].sort(byName),
    fieldsWritten: [...fw.values()].sort(byName),
    unknownContextMutations: unknown,
    integrationSurfaces: [...new Set(sem.integrationSurfaces.map((s) => s.kind))].sort(),
    writesInsideLoop,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Formula inventory
// ---------------------------------------------------------------------------------------------------------------

interface FormulaSite { text: string; where: string; ref: Record<string, number | string>; ctxOcc?: number }

const stripStrings = (t: string) => t.replace(/"(?:[^"\\]|\\.)*"/g, '""');
const PLUGIN_SET = new Set(PLUGIN_FUNCTIONS.map((n) => n.toLowerCase()));
const FM_FUNCTION_SET = new Set(FILEMAKER_FUNCTIONS.map((n) => n.toLowerCase()));
const UUID_LITERAL = /"[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}"/i;
const HARDCODED_ID = /\b[\w:]*(?:id|ID|Id|_pk|_fk|kp_\w+|kf_\w+)\s*(?:=|≠|<>)\s*"?\d+"?(?![\w.])/;
const SCRIPT_PARAMETER = /Get\s*\(\s*ScriptParameter\s*\)/i;
const POSITIONAL_PARSE = /\b(GetValue|MiddleValues|LeftValues|RightValues|MiddleWords|LeftWords|RightWords|PatternCount|Position)\s*\(/i;
const JSON_BUILD = /JSONSetElement|JSONMakeArray|JSONFormatElements|^\s*"[{[]/i;

function functionNames(text: string): string[] {
  const out: string[] = [];
  for (const m of stripStrings(text).matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g)) out.push(m[1]);
  return out;
}

/** A script/button parameter that packs several values without JSON (¶-lists, List(), concatenated pairs). */
function nonJsonParameter(text: string | undefined): string | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  if (JSON_BUILD.test(t)) return undefined;
  const s = stripStrings(t);
  if (/¶|\bList\s*\(|\bChar\s*\(\s*13\s*\)/.test(t)) return 'return-delimited list';
  if ((s.match(/&/g)?.length ?? 0) >= 2) return 'concatenated values';
  if (/"\s*[|;,]\s*"/.test(t) || /[|]/.test(s)) return 'delimiter-separated values';
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Graph helpers
// ---------------------------------------------------------------------------------------------------------------

function stronglyConnected(nodes: number[], adj: Map<number, number[]>): number[][] {
  let index = 0;
  const idxOf = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const out: number[][] = [];
  const strong = (v: number) => {
    // iterative Tarjan
    const work: { v: number; i: number }[] = [{ v, i: 0 }];
    idxOf.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    while (work.length) {
      const top = work[work.length - 1];
      const next = adj.get(top.v) ?? [];
      if (top.i < next.length) {
        const w = next[top.i++];
        if (!idxOf.has(w)) {
          idxOf.set(w, index);
          low.set(w, index);
          index++;
          stack.push(w);
          onStack.add(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(top.v, Math.min(low.get(top.v)!, idxOf.get(w)!));
        }
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].v;
        low.set(parent, Math.min(low.get(parent)!, low.get(top.v)!));
      }
      if (low.get(top.v) === idxOf.get(top.v)) {
        const comp: number[] = [];
        let w: number;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== top.v);
        out.push(comp.sort((a, b) => a - b));
      }
    }
  };
  for (const v of nodes) if (!idxOf.has(v)) strong(v);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------------------------------------------

interface ScriptInfo { script: Script; refs: ScriptReferences; semantics: Semantics; access: DataAccess; folderPath: string[] }

export function analyzeSolution(root: Node, schema: Schema, opts: { scopes?: readonly AnalysisScope[] } = {}): SolutionAnalysis {
  const want = new Set<AnalysisScope>(opts.scopes?.length ? opts.scopes : ANALYSIS_SCOPES);
  for (const s of want) if (!ANALYSIS_SCOPES.includes(s)) throw new Error(`unknown analysis scope: ${s}`);
  const idx = indexSchema(schema);
  const findings: AnalysisFinding[] = [];
  const usedIds = new Set<string>();
  const add = (scope: AnalysisScope, code: string, key: string | number, f: Omit<AnalysisFinding, 'id' | 'scope' | 'findingType' | 'code'>) => {
    if (!want.has(scope)) return;
    let id = `${scope}:${code}:${key}`;
    for (let n = 2; usedIds.has(id); n++) id = `${scope}:${code}:${key}#${n}`;
    usedIds.add(id);
    findings.push({ id, scope, findingType: FM2WEB_FINDING_TYPE[scope], code, ...f });
  };

  // ---- shared state ---------------------------------------------------------------------------------------------
  const verify = verifyDesignState(root, schema);
  const designs = readDesigns(root, schema);
  const designById = new Map(designs.layouts.map((d) => [d.id, d]));
  const scriptPaths = folderPaths(schema.scriptOrder).paths;
  const layoutPaths = folderPaths(schema.layoutOrder).paths;
  const scripts = [...schema.scripts].sort((a, b) => a.id - b.id);
  const layouts = [...schema.layouts].sort((a, b) => a.id - b.id);
  const tables = [...schema.tables].sort((a, b) => a.id - b.id);
  const info = new Map<number, ScriptInfo>();
  for (const s of scripts) {
    const refs = scriptReferences(schema, idx, s);
    const semantics = semanticsOf(s, refs);
    info.set(s.id, { script: s, refs, semantics, access: dataAccessOf(s, refs, idx, semantics), folderPath: scriptPaths.get(s.id) ?? [] });
  }
  const layoutOcc = (layoutId: number) => designById.get(layoutId)?.tableOccurrenceId ?? idx.layoutsById.get(layoutId)?.tableOccurrenceId;

  // Invocations from outside scripts
  const invokedBy = new Map<number, Set<string>>();
  const invoke = (scriptId: number | undefined, how: string) => {
    if (scriptId === undefined || scriptId <= 0) return;
    const set = invokedBy.get(scriptId) ?? new Set<string>();
    set.add(how);
    invokedBy.set(scriptId, set);
  };
  const objectsOf = (d: LayoutDesign) => {
    const out: { o: LayoutObject; depth: number }[] = [];
    walkObjects(d.objects, (o, depth) => out.push({ o, depth }));
    return out;
  };
  const layoutObjects = new Map<number, { o: LayoutObject; depth: number }[]>();
  for (const d of designs.layouts) {
    const objs = objectsOf(d);
    layoutObjects.set(d.id, objs);
    for (const t of d.triggers ?? []) invoke(t.scriptId, 'layout-trigger');
    for (const { o } of objs) {
      if (o.action?.scriptId !== undefined && !o.action.file) invoke(o.action.scriptId, 'button');
      for (const t of o.triggers ?? []) invoke(t.scriptId, 'object-trigger');
    }
  }
  const fo = schema.fileOptions;
  for (const k of ['onFirstWindowOpen', 'onLastWindowClose', 'onWindowOpen', 'onWindowClose'] as const) invoke(fo?.[k]?.scriptId, 'file-options');
  for (const m of schema.customMenus ?? []) for (const it of m.items) invoke(it.scriptId, 'custom-menu');

  // Call graph
  const edges: CallGraph['edges'] = [];
  const missingTargets: CallGraph['missingTargets'] = [];
  const dynamicCalls: CallGraph['dynamicCalls'] = [];
  const externalCalls: CallGraph['externalCalls'] = [];
  const adj = new Map<number, number[]>();
  const incoming = new Map<number, number>();
  for (const s of scripts) {
    for (const c of info.get(s.id)!.refs.callsScripts) {
      if (c.dynamic) dynamicCalls.push({ from: s.id, stepIndex: c.stepIndex });
      else if (c.externalFile) externalCalls.push({ from: s.id, stepIndex: c.stepIndex, file: c.externalFile.name, scriptId: c.scriptId });
      else if (c.missing) missingTargets.push({ from: s.id, stepIndex: c.stepIndex, scriptId: c.scriptId });
      else {
        edges.push({ from: s.id, to: c.scriptId, stepIndex: c.stepIndex, step: c.stepName });
        const list = adj.get(s.id) ?? [];
        if (!list.includes(c.scriptId)) list.push(c.scriptId);
        adj.set(s.id, list);
        incoming.set(c.scriptId, (incoming.get(c.scriptId) ?? 0) + 1);
      }
    }
  }
  const sccs = stronglyConnected(scripts.map((s) => s.id), adj);
  const cycles = sccs.filter((c) => c.length > 1 || (adj.get(c[0]) ?? []).includes(c[0]));
  const entryPoints = scripts.filter((s) => invokedBy.has(s.id) || (!incoming.get(s.id) && (adj.get(s.id)?.length ?? 0) > 0)).map((s) => s.id);
  const orphans = scripts.filter((s) => !invokedBy.has(s.id) && !incoming.get(s.id)).map((s) => s.id);
  const callGraph: CallGraph = {
    nodes: scripts.map((s) => ({ scriptId: s.id, name: s.name, folderPath: info.get(s.id)!.folderPath, incoming: incoming.get(s.id) ?? 0, outgoing: adj.get(s.id)?.length ?? 0, invokedBy: [...(invokedBy.get(s.id) ?? [])].sort() })),
    edges,
    entryPoints,
    orphans,
    cycles,
    missingTargets,
    dynamicCalls,
    externalCalls,
  };
  const closure = (start: readonly number[], limit = FLOW_SCRIPT_LIMIT) => {
    const seen = new Set<number>();
    const queue = [...start];
    while (queue.length && seen.size < limit) {
      const s = queue.shift()!;
      if (seen.has(s) || !info.has(s)) continue;
      seen.add(s);
      for (const n of adj.get(s) ?? []) if (!seen.has(n)) queue.push(n);
    }
    return [...seen].sort((a, b) => a - b);
  };
  const mergeAccess = (ids: readonly number[], extraTable?: number) => {
    const m = new Map<number, TableAccess>();
    const merge = (a: TableAccess) => {
      const cur = m.get(a.tableId) ?? { ...a, read: false, write: false, create: false, delete: false };
      cur.read ||= a.read;
      cur.write ||= a.write;
      cur.create ||= a.create;
      cur.delete ||= a.delete;
      m.set(a.tableId, cur);
    };
    if (extraTable !== undefined) {
      const t = idx.tablesById.get(extraTable);
      if (t) merge({ tableId: t.id, tableName: t.name, read: true, write: false, create: false, delete: false });
    }
    for (const id of ids) for (const a of info.get(id)?.access.tables ?? []) merge(a);
    return [...m.values()].sort((a, b) => a.tableId - b.tableId);
  };

  // Formula inventory
  const formulas: FormulaSite[] = [];
  for (const t of tables) {
    for (const f of t.fields) {
      const ref = { tableId: t.id, table: t.name, fieldId: f.id, field: f.name };
      if (f.calculation) formulas.push({ text: f.calculation, where: f.kind === 'calculation' ? 'calculation' : 'auto-enter', ref, ctxOcc: f.calculationContextId });
      if (f.options?.validation?.calculation) formulas.push({ text: f.options.validation.calculation, where: 'validation', ref, ctxOcc: f.calculationContextId });
    }
  }
  for (const cf of schema.customFunctions ?? []) if (cf.formula && cf.language !== 'javascript') formulas.push({ text: cf.formula, where: 'custom-function', ref: { customFunctionId: cf.id, customFunction: cf.name } });
  for (const s of scripts) s.steps.forEach((step, i) => { for (const text of stepFormulas(step)) formulas.push({ text, where: 'script-step', ref: { scriptId: s.id, script: s.name, step: i + 1, stepName: step.name } }); });
  const renderFormulas: FormulaSite[] = [];
  for (const d of designs.layouts) {
    for (const { o } of layoutObjects.get(d.id) ?? []) {
      const ref = { layoutId: d.id, layout: d.name, objectId: o.id, kind: o.kind };
      if (o.hide?.formula) renderFormulas.push({ text: o.hide.formula, where: 'hide-when', ref, ctxOcc: d.tableOccurrenceId });
      for (const c of o.conditions ?? []) if (c.formula) renderFormulas.push({ text: c.formula, where: 'conditional-format', ref, ctxOcc: d.tableOccurrenceId });
      if (o.tooltip) renderFormulas.push({ text: o.tooltip, where: 'tooltip', ref, ctxOcc: d.tableOccurrenceId });
      if (o.webUrl) renderFormulas.push({ text: o.webUrl, where: 'web-viewer-url', ref, ctxOcc: d.tableOccurrenceId });
      if (o.portal?.filter) renderFormulas.push({ text: o.portal.filter, where: 'portal-filter', ref, ctxOcc: d.tableOccurrenceId });
      if (o.action?.parameter && !CREDENTIAL_STEP_IDS.has(o.action.stepId)) formulas.push({ text: o.action.parameter, where: 'button-parameter', ref, ctxOcc: d.tableOccurrenceId });
      for (const t of o.triggers ?? []) if (t.parameter) formulas.push({ text: t.parameter, where: 'trigger-parameter', ref: { ...ref, event: t.event }, ctxOcc: d.tableOccurrenceId });
    }
    for (const t of d.triggers ?? []) if (t.parameter) formulas.push({ text: t.parameter, where: 'trigger-parameter', ref: { layoutId: d.id, layout: d.name, event: t.event }, ctxOcc: d.tableOccurrenceId });
  }
  formulas.push(...renderFormulas);

  // Anchor-Buoy / table occurrence groups
  const occs = [...schema.tableOccurrences].sort((a, b) => a.id - b.id);
  const parent = new Map(occs.map((o) => [o.id, o.id]));
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = x;
    while (parent.get(c) !== r) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  const validRels = schema.relationships.filter((r) => parent.has(r.leftTableOccurrenceId) && parent.has(r.rightTableOccurrenceId));
  for (const r of validRels) {
    const a = find(r.leftTableOccurrenceId);
    const b = find(r.rightTableOccurrenceId);
    if (a !== b) parent.set(Math.max(a, b), Math.min(a, b));
  }
  const groupOf = new Map<number, number>();
  const members = new Map<number, number[]>();
  for (const o of occs) {
    const g = find(o.id);
    groupOf.set(o.id, g);
    const list = members.get(g) ?? [];
    list.push(o.id);
    members.set(g, list);
  }
  const layoutsPerOcc = new Map<number, number>();
  for (const l of layouts) {
    const occ = layoutOcc(l.id);
    if (occ !== undefined && occ > 0) layoutsPerOcc.set(occ, (layoutsPerOcc.get(occ) ?? 0) + 1);
  }
  const prefixOf = (name: string) => {
    const m = /^([A-Za-z0-9]+)(?:__?|\s*[-.:]\s*)/.exec(name);
    return m ? m[1].toLowerCase() : undefined;
  };
  const groups: TableOccurrenceGroup[] = [...members.entries()]
    .sort(([a], [b]) => a - b)
    .map(([gid, ids]) => {
      const relCount = validRels.filter((r) => groupOf.get(r.leftTableOccurrenceId) === gid).length;
      const cyclomatic = Math.max(0, relCount - ids.length + 1);
      const layoutAnchorIds = ids.filter((id) => layoutsPerOcc.has(id));
      const anchor = layoutAnchorIds.length ? [...layoutAnchorIds].sort((a, b) => (layoutsPerOcc.get(b)! - layoutsPerOcc.get(a)!) || a - b)[0] : null;
      const anchorName = anchor !== null ? idx.occById.get(anchor)?.name ?? null : null;
      let naming: number | null = null;
      if (anchor !== null && ids.length > 1) {
        const ap = prefixOf(anchorName ?? '');
        const buoys = ids.filter((id) => id !== anchor);
        naming = ap ? buoys.filter((id) => prefixOf(idx.occById.get(id)?.name ?? '') === ap).length / buoys.length : 0;
      }
      const isTree = cyclomatic === 0;
      const spiderweb = cyclomatic >= 3 || (ids.length >= 10 && layoutAnchorIds.length >= 3);
      return {
        id: gid,
        anchorOccurrenceId: anchor,
        anchorName,
        occurrenceIds: ids,
        baseTableIds: [...new Set(ids.map((id) => idx.occById.get(id)?.baseTableId).filter((x): x is number => x !== undefined))].sort((a, b) => a - b),
        relationshipCount: relCount,
        cyclomatic,
        layoutAnchorIds,
        isTree,
        conforms: isTree && layoutAnchorIds.length <= 1,
        spiderweb,
        namingPrefixAdherence: naming,
      };
    });
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const multi = groups.filter((g) => g.occurrenceIds.length > 1);
  const conforming = multi.filter((g) => g.conforms);
  const adherenceScore = multi.length ? conforming.length / multi.length : 1;
  const crossGroupReferences: AnchorBuoyAudit['crossGroupReferences'] = [];
  const layoutsOnBuoys: AnchorBuoyAudit['layoutsOnBuoys'] = [];
  for (const d of designs.layouts) {
    const occ = d.tableOccurrenceId;
    if (occ === undefined || !groupOf.has(occ)) continue;
    const lg = groupOf.get(occ)!;
    const g = groupById.get(lg)!;
    if (g.occurrenceIds.length > 1 && g.anchorOccurrenceId !== null && g.anchorOccurrenceId !== occ && !g.conforms) {
      layoutsOnBuoys.push({ layoutId: d.id, layoutName: d.name, occurrenceId: occ, groupId: lg, anchorOccurrenceId: g.anchorOccurrenceId });
    }
    for (const { o } of layoutObjects.get(d.id) ?? []) {
      const pairs: ['field' | 'portal', number | undefined][] = [['field', o.field?.tableOccurrenceId], ['portal', o.portal?.tableOccurrenceId]];
      for (const [kind, oc] of pairs) {
        if (oc === undefined || !groupOf.has(oc) || groupOf.get(oc) === lg) continue;
        crossGroupReferences.push({ layoutId: d.id, layoutName: d.name, objectId: o.id, kind, occurrenceId: oc, layoutGroupId: lg, objectGroupId: groupOf.get(oc)! });
      }
    }
  }
  const occReferenced = new Set<number>();
  for (const l of layouts) { const oc = layoutOcc(l.id); if (oc !== undefined) occReferenced.add(oc); }
  for (const objs of layoutObjects.values()) for (const { o } of objs) { if (o.field) occReferenced.add(o.field.tableOccurrenceId); if (o.portal) occReferenced.add(o.portal.tableOccurrenceId); }
  for (const i of info.values()) for (const r of i.refs.referencesFields) if (r.occurrenceId !== undefined) occReferenced.add(r.occurrenceId);
  for (const v of schema.valueLists) { if (v.field) occReferenced.add(v.field.occurrenceId); if (v.field?.relatedFromId) occReferenced.add(v.field.relatedFromId); }
  for (const t of tables) for (const f of t.fields) if (f.calculationContextId !== undefined) occReferenced.add(f.calculationContextId);
  const isolatedOccurrenceIds = groups.filter((g) => g.occurrenceIds.length === 1 && !occReferenced.has(g.occurrenceIds[0])).map((g) => g.occurrenceIds[0]);
  const spiderwebGroupIds = groups.filter((g) => g.spiderweb).map((g) => g.id);
  const anchorBuoyAudit: AnchorBuoyAudit = {
    verdict: !multi.length ? 'not-applicable' : adherenceScore >= 0.8 && !spiderwebGroupIds.length ? 'anchor-buoy' : spiderwebGroupIds.length && adherenceScore < 0.5 ? 'spiderweb' : 'mixed',
    adherenceScore: Math.round(adherenceScore * 1000) / 1000,
    groupCount: groups.length,
    multiOccurrenceGroupCount: multi.length,
    conformingGroupCount: conforming.length,
    spiderwebGroupIds,
    isolatedOccurrenceIds,
    crossGroupReferences,
    layoutsOnBuoys,
    groups,
  };

  // ================================================================================================================
  // 1. schema_quality
  // ================================================================================================================
  if (want.has('schema_quality')) {
    let missingComments = 0;
    let calcFields = 0;
    let globalFields = 0;
    for (const t of tables) for (const f of t.fields) {
      if (!f.comment) missingComments++;
      if (f.kind === 'calculation') calcFields++;
      if (f.options?.global) globalFields++;
    }
    const empty = tables.filter((t) => !t.fields.length);
    add('schema_quality', 'overview', 'file', {
      severity: empty.length ? 'warning' : 'info',
      title: 'Schema quality overview',
      summary: `Schema contains ${tables.length} table(s) and ${tables.reduce((n, t) => n + t.fields.length, 0)} field(s). ${empty.length} table(s) have no fields. ${missingComments} field(s) have no comment. ${calcFields} calculated field(s) and ${globalFields} global field(s) were detected.`,
      confidence: 1,
      refs: {},
      payload: {
        tableCount: tables.length,
        fieldCount: tables.reduce((n, t) => n + t.fields.length, 0),
        emptyTableIds: empty.map((t) => t.id),
        missingFieldComments: missingComments,
        calculatedFields: calcFields,
        globalFields,
        tablesByFieldCount: [...tables].sort((a, b) => b.fields.length - a.fields.length || a.id - b.id).map((t) => ({ tableId: t.id, name: t.name, fieldCount: t.fields.length })),
      },
    });
    for (const t of empty) add('schema_quality', 'empty-table', t.id, { severity: 'warning', title: `Table without fields: ${t.name}`, summary: `Table ${t.name} has no fields.`, confidence: 1, refs: { tableId: t.id }, payload: {} });
    for (const t of tables) {
      if (t.fields.length > WIDE_TABLE_FIELDS) {
        add('schema_quality', 'wide-table', t.id, { severity: 'warning', title: `Wide table: ${t.name}`, summary: `Table ${t.name} has ${t.fields.length} fields (over ${WIDE_TABLE_FIELDS}); wide tables slow record transfer and usually hide a missing child table.`, confidence: 0.9, refs: { tableId: t.id }, payload: { fieldCount: t.fields.length, threshold: WIDE_TABLE_FIELDS } });
      }
      const uuidKey = t.fields.find((f) => f.options?.autoEnter?.calculation && /Get\s*\(\s*UUID(Number)?\s*\)/i.test(f.calculation ?? ''));
      const serialKey = t.fields.find((f) => f.options?.autoEnter?.serial);
      const namedKey = t.fields.find((f) => /^(id|pk|uuid|primarykey|primary_key|__?(k)?p_?id|_?kp_\w+|id_?pk)$/i.test(f.name) || f.name.toLowerCase() === `${t.name.toLowerCase()}id`);
      if (t.fields.length && !uuidKey && !serialKey) {
        add('schema_quality', namedKey ? 'primary-key-not-auto-entered' : 'missing-primary-key', t.id, {
          severity: 'warning',
          title: `${namedKey ? 'Primary key without auto-enter' : 'No primary key'}: ${t.name}`,
          summary: namedKey ? `Table ${t.name} has key-like field ${namedKey.name} but it is neither an auto-enter UUID nor a serial number.` : `Table ${t.name} has no auto-entered UUID or serial key field.`,
          confidence: namedKey ? 0.75 : 0.8,
          refs: { tableId: t.id, ...(namedKey ? { fieldId: namedKey.id } : {}) },
          payload: { candidate: namedKey?.name ?? null },
        });
      } else if (!uuidKey && serialKey) {
        add('schema_quality', 'serial-primary-key', t.id, { severity: 'info', title: `Serial (non-UUID) key: ${t.name}`, summary: `Table ${t.name} keys records with serial field ${serialKey.name}; UUID keys avoid collisions on import, sync and migration.`, confidence: 0.7, refs: { tableId: t.id, fieldId: serialKey.id }, payload: {} });
      }
      const globals = t.fields.filter((f) => f.options?.global);
      if (globals.length > GLOBAL_HEAVY_TABLE) {
        add('schema_quality', 'global-heavy-table', t.id, { severity: 'info', title: `Many global fields: ${t.name}`, summary: `Table ${t.name} has ${globals.length} global fields; consider a dedicated globals table or variables.`, confidence: 0.7, refs: { tableId: t.id }, payload: { globals: globals.map((f) => f.name) } });
      }
    }
    // Unstored calcs / globals as relationship keys
    for (const r of schema.relationships) {
      r.predicates.forEach((p, i) => {
        for (const [side, occId, fieldId] of [['left', r.leftTableOccurrenceId, p.leftFieldId], ['right', r.rightTableOccurrenceId, p.rightFieldId]] as const) {
          const f = idx.fieldOf(occId, fieldId);
          if (!f) continue;
          const base = idx.baseOf(occId)!;
          const unstored = f.kind === 'calculation' && !!f.options?.unstored;
          if (unstored || f.kind === 'summary') {
            add('schema_quality', 'unstored-calc-relationship-key', `${r.id}:${i + 1}:${side}`, {
              severity: 'warning',
              title: `Unindexable relationship key: ${base.name}::${f.name}`,
              summary: `Relationship ${r.id} predicate ${i + 1} uses ${f.kind === 'summary' ? 'summary' : 'unstored calculation'} ${base.name}::${f.name} on the ${side}; that side cannot be indexed, so the relationship only works from the other side and is slow.`,
              confidence: 0.95,
              refs: { relationshipId: r.id, predicate: i + 1, occurrenceId: occId, tableId: base.id, fieldId: f.id },
              payload: { side },
            });
          }
          if (f.options?.global) {
            const other = side === 'left' ? r.rightTableOccurrenceId : r.leftTableOccurrenceId;
            const otherField = idx.fieldOf(other, side === 'left' ? p.rightFieldId : p.leftFieldId);
            if (otherField?.options?.global) {
              add('schema_quality', 'global-to-global-relationship', `${r.id}:${i + 1}`, { severity: 'warning', title: `Relationship between globals (relationship ${r.id})`, summary: `Relationship ${r.id} predicate ${i + 1} joins two global fields; it can never match related records.`, confidence: 0.9, refs: { relationshipId: r.id, predicate: i + 1 }, payload: {} });
            }
          }
        }
      });
    }
    // Unstored calcs in sorts (portals, script sorts)
    const sortSites: { occ: number; field: number; where: string; ref: Record<string, number | string> }[] = [];
    for (const d of designs.layouts) for (const { o } of layoutObjects.get(d.id) ?? []) for (const s of o.portal?.sort ?? []) sortSites.push({ occ: s.field.tableOccurrenceId, field: s.field.fieldId, where: 'portal sort', ref: { layoutId: d.id, objectId: o.id } });
    for (const i of info.values()) for (const r of i.refs.referencesFields) if (r.role === 'sort' && r.occurrenceId !== undefined && r.fieldId !== undefined) sortSites.push({ occ: r.occurrenceId, field: r.fieldId, where: `script sort (step ${r.stepIndex})`, ref: { scriptId: i.script.id, step: r.stepIndex } });
    for (const s of sortSites) {
      const f = idx.fieldOf(s.occ, s.field);
      if (f?.kind === 'calculation' && f.options?.unstored) {
        const base = idx.baseOf(s.occ)!;
        add('schema_quality', 'unstored-calc-sort', `${Object.values(s.ref).join(':')}:${f.id}`, { severity: 'warning', title: `Sort on unstored calculation: ${base.name}::${f.name}`, summary: `${s.where} sorts on unstored calculation ${base.name}::${f.name}; every sort evaluates it for every record.`, confidence: 0.9, refs: { ...s.ref, tableId: base.id, fieldId: f.id }, payload: {} });
      }
    }
    // Unused fields
    const used = new Set<string>();
    const use = (tableId: number | undefined, fieldId: number | undefined) => { if (tableId !== undefined && fieldId !== undefined) used.add(`${tableId}:${fieldId}`); };
    const useOcc = (occ: number | undefined, fieldId: number | undefined) => use(idx.baseOf(occ)?.id, fieldId);
    for (const d of designs.layouts) {
      for (const { o } of layoutObjects.get(d.id) ?? []) {
        if (o.field) useOcc(o.field.tableOccurrenceId, o.field.fieldId);
        for (const s of o.portal?.sort ?? []) useOcc(s.field.tableOccurrenceId, s.field.fieldId);
      }
      for (const c of d.tableView ?? []) useOcc(c.field.tableOccurrenceId, c.field.fieldId);
      for (const p of d.parts) if (p.breakField) useOcc(p.breakField.tableOccurrenceId, p.breakField.fieldId);
    }
    for (const r of schema.relationships) for (const p of r.predicates) { useOcc(r.leftTableOccurrenceId, p.leftFieldId); useOcc(r.rightTableOccurrenceId, p.rightFieldId); }
    for (const v of schema.valueLists) if (v.field) { useOcc(v.field.occurrenceId, v.field.fieldId); useOcc(v.field.occurrenceId, v.field.secondFieldId); }
    for (const i of info.values()) for (const r of i.refs.referencesFields) use(r.tableId, r.fieldId);
    for (const t of tables) for (const f of t.fields) {
      if (f.summary) { use(t.id, f.summary.fieldId); use(t.id, f.summary.restartFieldId); }
      const lk = f.options?.autoEnter?.lookup;
      if (lk) useOcc(lk.occurrenceId, lk.fieldId);
    }
    let unparsed = 0;
    for (const site of formulas) {
      if (site.where === 'script-step') continue; // already resolved through scriptReferences
      let ctx = site.ctxOcc;
      if (ctx === undefined && typeof site.ref.tableId === 'number') ctx = occs.find((o) => o.baseTableId === site.ref.tableId && o.dataSourceId === undefined)?.id;
      const parsed = parseFormula(schema, site.text, ctx, site.where);
      if (parsed?.decoding !== 'decoded') unparsed++;
      for (const dep of parsed?.dependencies ?? []) if (dep.kind === 'field') use(dep.tableId, dep.fieldId);
    }
    for (const t of tables) {
      const unused = t.fields.filter((f) => !used.has(`${t.id}:${f.id}`));
      if (!unused.length) continue;
      add('schema_quality', 'unused-fields', t.id, {
        severity: 'info',
        title: `Unreferenced fields: ${t.name}`,
        summary: `${unused.length} of ${t.fields.length} field(s) in ${t.name} are not referenced by any layout, relationship, value list, script, calculation or lookup in this file (other files, the Data API and OData may still use them).`,
        confidence: unparsed ? 0.6 : 0.75,
        refs: { tableId: t.id },
        payload: { fields: unused.map((f) => ({ fieldId: f.id, name: f.name, kind: f.kind })), formulasNotFullyResolved: unparsed },
      });
    }
  }

  // ================================================================================================================
  // 2. script_call_graph
  // ================================================================================================================
  if (want.has('script_call_graph')) {
    const ranked = [...incoming.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const roots = scripts.filter((s) => !incoming.get(s.id) && (adj.get(s.id)?.length ?? 0) > 0).map((s) => s.id);
    add('script_call_graph', 'overview', 'file', {
      severity: 'info',
      title: 'Script call graph',
      summary: `Detected ${edges.length} script call edge(s) across ${scripts.length} script(s). ${roots.length} script(s) call others without being called by another script; ${entryPoints.length} entry point(s), ${orphans.length} unreferenced script(s), ${cycles.length} cycle(s).`,
      confidence: dynamicCalls.length ? 0.8 : 0.95,
      refs: {},
      payload: {
        scriptCount: scripts.length,
        callEdgeCount: edges.length,
        rootCallingScripts: roots,
        calledScriptsByIncomingCount: ranked.map(([id, n]) => ({ scriptId: id, name: idx.scriptsById.get(id)?.name ?? null, incomingCalls: n })),
        dynamicCallCount: dynamicCalls.length,
        externalCallCount: externalCalls.length,
      },
    });
    for (const id of orphans) {
      const s = idx.scriptsById.get(id)!;
      add('script_call_graph', 'unreferenced-script', id, {
        severity: 'info',
        title: `Unreferenced script: ${s.name}`,
        summary: `Script ${s.name} is not performed by any script, button, trigger, custom menu or file option in this file${dynamicCalls.length ? ' (some scripts perform scripts by name, so it may still run)' : ''}.`,
        confidence: dynamicCalls.length ? 0.5 : 0.8,
        refs: { scriptId: id },
        payload: { folderPath: info.get(id)!.folderPath, stepCount: s.steps.length },
      });
    }
    for (const c of cycles) {
      const self = c.length === 1;
      add('script_call_graph', self ? 'recursive-script' : 'mutual-recursion-cycle', c.join('-'), {
        severity: 'warning',
        title: self ? `Recursive script: ${idx.scriptsById.get(c[0])?.name}` : `Script call cycle (${c.length} scripts)`,
        summary: self ? `Script ${idx.scriptsById.get(c[0])?.name} performs itself.` : `Scripts ${c.map((id) => idx.scriptsById.get(id)?.name).join(', ')} perform each other in a cycle.`,
        confidence: 0.95,
        refs: { scriptId: c[0] },
        payload: { scriptIds: c },
      });
    }
    for (const m of missingTargets) add('script_call_graph', 'missing-called-script', `${m.from}:${m.stepIndex}`, { severity: 'error', title: `Performs a missing script (${idx.scriptsById.get(m.from)?.name} step ${m.stepIndex})`, summary: `Step ${m.stepIndex} of ${idx.scriptsById.get(m.from)?.name} performs script ${m.scriptId}, which does not exist.`, confidence: 1, refs: { scriptId: m.from, step: m.stepIndex, targetScriptId: m.scriptId }, payload: {} });
    for (const d of dynamicCalls) add('script_call_graph', 'dynamic-script-call', `${d.from}:${d.stepIndex}`, { severity: 'info', title: `Script performed by name (${idx.scriptsById.get(d.from)?.name} step ${d.stepIndex})`, summary: 'The target script is computed at run time, so static call-graph analysis cannot follow it.', confidence: 1, refs: { scriptId: d.from, step: d.stepIndex }, payload: {} });
    for (const e of externalCalls) add('script_call_graph', 'external-script-call', `${e.from}:${e.stepIndex}`, { severity: 'info', title: `Performs a script in ${e.file}`, summary: `Step ${e.stepIndex} of ${idx.scriptsById.get(e.from)?.name} performs script ${e.scriptId} in another file (${e.file}).`, confidence: 1, refs: { scriptId: e.from, step: e.stepIndex }, payload: { file: e.file, targetScriptId: e.scriptId } });
  }

  // ================================================================================================================
  // 3. script_semantics
  // ================================================================================================================
  if (want.has('script_semantics')) {
    for (const s of scripts) {
      const i = info.get(s.id)!;
      const sem = i.semantics;
      const ref = { scriptId: s.id };
      if (sem.stepActions.length) {
        const actionTotal = Object.values(sem.actionCounts).reduce((a, b) => a + b, 0);
        const risky = ['delete', 'external_integration', 'file_io'].some((a) => a in sem.actionCounts);
        add('script_semantics', 'profile', s.id, {
          severity: risky ? 'warning' : 'info',
          title: `Script semantic profile: ${s.name}`,
          summary: `Script ${s.name} has ${s.steps.length} step(s) and ${actionTotal} classified semantic action(s). Action classes: ${Object.keys(sem.actionCounts).join(', ')}.`,
          confidence: 0.72,
          refs: ref,
          payload: {
            stepCount: s.steps.length,
            actionCounts: sem.actionCounts,
            dominantActions: Object.entries(sem.actionCounts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k]) => k),
            intentCounts: sem.intentCounts,
            dataMutation: sem.dataMutation,
            controlFlow: sem.controlFlow,
            stepActions: sem.stepActions,
            integrationSurfaces: sem.integrationSurfaces,
          },
        });
      }
      if (s.steps.length > VERY_LONG_SCRIPT_STEPS) {
        add('script_semantics', 'script-over-500-lines', s.id, { severity: 'warning', title: `Very long script: ${s.name}`, summary: `Script ${s.name} has ${s.steps.length} lines (over ${VERY_LONG_SCRIPT_STEPS}); split it into subscripts with JSON parameters.`, confidence: 1, refs: ref, payload: { stepCount: s.steps.length } });
      } else if (s.steps.length > LONG_SCRIPT_STEPS) {
        add('script_semantics', 'script-over-150-lines', s.id, { severity: 'info', title: `Long script: ${s.name}`, summary: `Script ${s.name} has ${s.steps.length} lines (over ${LONG_SCRIPT_STEPS}).`, confidence: 1, refs: ref, payload: { stepCount: s.steps.length } });
      }
      const enabled = s.steps.filter((x) => x.enabled);
      const captureOn = enabled.some((x) => x.name === 'Set Error Capture' && (x.params as { on?: boolean } | undefined)?.on !== false);
      const errorProne = enabled.filter((x) => ERROR_PRONE_STEPS.has(x.name)).map((x) => x.name);
      const readsLastError = enabled.some((x) => stepFormulas(x).some((f) => /Get\s*\(\s*LastError/i.test(f)));
      if (!captureOn && readsLastError) {
        add('script_semantics', 'last-error-without-error-capture', s.id, { severity: 'warning', title: `Checks Get ( LastError ) without Set Error Capture: ${s.name}`, summary: `Script ${s.name} reads Get ( LastError ) but never turns Set Error Capture on, so FileMaker shows its own dialog before the check runs.`, confidence: 0.85, refs: ref, payload: {} });
      } else if (!captureOn && errorProne.length) {
        add('script_semantics', 'missing-set-error-capture', s.id, { severity: 'warning', title: `No Set Error Capture: ${s.name}`, summary: `Script ${s.name} runs ${[...new Set(errorProne)].join(', ')} without Set Error Capture [On]; errors surface as FileMaker dialogs and are not handled.`, confidence: 0.75, refs: ref, payload: { errorProneSteps: [...new Set(errorProne)] } });
      }
      // Parameters
      s.steps.forEach((step, n) => {
        if (!step.enabled || !DELEGATION_STEPS.has(step.name) || CREDENTIAL_STEP_IDS.has(step.stepId)) return;
        const param = (step.params as { parameter?: string } | undefined)?.parameter;
        const why = nonJsonParameter(param);
        if (why) add('script_semantics', 'non-json-script-parameter', `${s.id}:${n + 1}`, { severity: 'info', title: `Non-JSON script parameter (${s.name} step ${n + 1})`, summary: `${step.name} passes a ${why}; JSON parameters (JSONSetElement) are self-describing and order-independent.`, confidence: 0.7, refs: { ...ref, step: n + 1 }, payload: { reason: why } });
      });
      const allFormulas = enabled.flatMap((x) => stepFormulas(x));
      if (allFormulas.some((f) => SCRIPT_PARAMETER.test(f) && POSITIONAL_PARSE.test(f)) && !allFormulas.some((f) => /JSONGetElement/i.test(f))) {
        add('script_semantics', 'positional-parameter-parsing', s.id, { severity: 'info', title: `Positional parameter parsing: ${s.name}`, summary: `Script ${s.name} splits Get ( ScriptParameter ) by position (GetValue / MiddleValues / ...) instead of reading JSON keys.`, confidence: 0.7, refs: ref, payload: {} });
      }
      // Hard-coded ids
      const hard: { step: number; kind: string }[] = [];
      s.steps.forEach((step, n) => {
        if (!step.enabled) return;
        for (const f of stepFormulas(step)) {
          if (UUID_LITERAL.test(f)) hard.push({ step: n + 1, kind: 'uuid-literal' });
          else if (HARDCODED_ID.test(f)) hard.push({ step: n + 1, kind: 'numeric-id-comparison' });
        }
        const p = step.params as { layoutDestination?: string; requests?: { criteria: { field: { field: { name: string } }; criteria: string }[] }[] } | undefined;
        if (step.name === 'Go to Layout' && p?.layoutDestination === 'number') hard.push({ step: n + 1, kind: 'layout-by-number' });
        for (const r of p?.requests ?? []) for (const c of r.criteria ?? []) if (/id$/i.test(c.field?.field?.name ?? '') && /^=?\d+$/.test((c.criteria ?? '').trim())) hard.push({ step: n + 1, kind: 'find-on-literal-id' });
      });
      if (hard.length) add('script_semantics', 'hardcoded-ids', s.id, { severity: 'warning', title: `Hard-coded ids: ${s.name}`, summary: `Script ${s.name} compares against literal record or layout ids in ${hard.length} place(s); these break when data is imported, migrated or re-keyed.`, confidence: 0.65, refs: ref, payload: { sites: hard } });
      // Transactions
      const opens = enabled.filter((x) => x.name === 'Open Transaction').length;
      const commits = enabled.filter((x) => x.name === 'Commit Transaction').length;
      const reverts = enabled.filter((x) => x.name === 'Revert Transaction').length;
      if (opens || commits || reverts) {
        add('script_semantics', opens > commits ? 'transaction-without-commit' : 'uses-transactions', s.id, { severity: opens > commits ? 'warning' : 'info', title: `${opens > commits ? 'Open Transaction without Commit' : 'Transactional script'}: ${s.name}`, summary: `Script ${s.name} has ${opens} Open Transaction, ${commits} Commit Transaction and ${reverts} Revert Transaction step(s).`, confidence: 0.9, refs: ref, payload: { opens, commits, reverts } });
      }
      // Deprecated / undecoded
      const deprecated = s.steps.filter((x) => DEPRECATED_STEPS.has(x.name)).map((x) => x.name);
      const undecoded = s.steps
        .map((x, n) => ({ n: n + 1, x }))
        .filter(({ x }) => x.name.startsWith('Unknown step') || !!((x.params as { undecodedOptions?: unknown[]; unsupportedOptions?: unknown[]; unreadOptions?: unknown[] } | undefined)?.undecodedOptions?.length || (x.params as { unsupportedOptions?: unknown[] } | undefined)?.unsupportedOptions?.length || (x.params as { unreadOptions?: unknown[] } | undefined)?.unreadOptions?.length));
      if (deprecated.length) add('script_semantics', 'deprecated-steps', s.id, { severity: 'warning', title: `Deprecated or platform-specific steps: ${s.name}`, summary: `Script ${s.name} uses ${[...new Set(deprecated)].join(', ')}.`, confidence: 0.95, refs: ref, payload: { steps: [...new Set(deprecated)] } });
      if (undecoded.length) add('script_semantics', 'undecoded-steps', s.id, { severity: 'info', title: `Steps not fully decoded: ${s.name}`, summary: `${undecoded.length} step(s) in ${s.name} have options the reader does not decode; review them in FileMaker.`, confidence: 1, refs: ref, payload: { steps: undecoded.map(({ n, x }) => ({ step: n, name: x.name })) } });
    }
  }

  // ================================================================================================================
  // 4. script_data_access
  // ================================================================================================================
  if (want.has('script_data_access')) {
    for (const s of scripts) {
      const i = info.get(s.id)!;
      const a = i.access;
      const calls = i.refs.callsScripts.filter((c) => !c.dynamic);
      if (!a.tables.length && !calls.length && !a.integrationSurfaces.length) continue;
      const mutates = a.tables.some((t) => t.write || t.create || t.delete) || a.unknownContextMutations.length > 0;
      add('script_data_access', 'implementation-map', s.id, {
        severity: a.tables.some((t) => t.delete) || a.unknownContextMutations.some((u) => u.kind === 'delete') ? 'warning' : 'info',
        title: `Script implementation map: ${s.name}`,
        summary: `Script ${s.name} reads ${a.tables.filter((t) => t.read).length} table(s), writes ${a.tables.filter((t) => t.write).length}, creates in ${a.tables.filter((t) => t.create).length}, deletes from ${a.tables.filter((t) => t.delete).length}; references ${a.fieldsRead.length + a.fieldsWritten.length} field(s) and calls ${calls.length} script(s).${a.integrationSurfaces.length ? ` Integration surfaces: ${a.integrationSurfaces.join(', ')}.` : ''}`,
        confidence: a.unknownContextMutations.length ? 0.7 : 0.8,
        refs: { scriptId: s.id },
        payload: {
          stepCount: s.steps.length,
          mutates,
          tables: a.tables,
          fieldsRead: a.fieldsRead,
          fieldsWritten: a.fieldsWritten,
          unknownContextMutations: a.unknownContextMutations,
          integrationSurfaces: a.integrationSurfaces,
          calledScripts: calls.map((c) => ({ stepIndex: c.stepIndex, scriptId: c.scriptId, scriptName: c.scriptName ?? null, externalFile: c.externalFile?.name ?? null, missing: !!c.missing })),
          fieldRefs: i.refs.referencesFields,
        },
      });
    }
    const surfaces = new Map<string, number[]>();
    for (const s of scripts) for (const k of info.get(s.id)!.access.integrationSurfaces) surfaces.set(k, [...(surfaces.get(k) ?? []), s.id]);
    for (const [k, ids] of [...surfaces.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      add('script_data_access', 'integration-surface', k, { severity: 'info', title: `Integration surface: ${k}`, summary: `${ids.length} script(s) cross the file boundary via ${k}.`, confidence: 0.9, refs: {}, payload: { kind: k, scriptIds: ids } });
    }
  }

  // ================================================================================================================
  // 5. layouts
  // ================================================================================================================
  if (want.has('layouts')) {
    let buttons = 0;
    let activations = 0;
    let fieldRefs = 0;
    for (const objs of layoutObjects.values()) for (const { o } of objs) {
      if (o.action) buttons++;
      if (o.action?.scriptId !== undefined) activations++;
      if (o.field) fieldRefs++;
    }
    const bound = layouts.filter((l) => (layoutOcc(l.id) ?? 0) > 0).length;
    add('layouts', 'overview', 'file', {
      severity: designs.error ? 'warning' : 'info',
      title: 'Layout implementation and activation map',
      summary: `Detected ${layouts.length} layout(s), ${buttons} button(s), ${activations} button-to-script activation(s), and ${fieldRefs} layout field reference(s).`,
      confidence: designs.error ? 0.5 : 0.9,
      refs: {},
      payload: { layoutCount: layouts.length, decodedLayoutCount: designs.layouts.length, buttonCount: buttons, buttonScriptActivationCount: activations, fieldReferenceCount: fieldRefs, layoutTableBindingCount: bound, decodeError: designs.error ?? null },
    });
    const brokenByLayout = new Map<number, typeof verify.issues>();
    for (const iss of verify.issues) if (iss.domain === 'layouts' && typeof iss.ref.layoutId === 'number') brokenByLayout.set(iss.ref.layoutId, [...(brokenByLayout.get(iss.ref.layoutId) ?? []), iss]);
    for (const l of layouts) {
      const d = designById.get(l.id);
      const ref = { layoutId: l.id };
      if (!d) {
        add('layouts', 'layout-not-decoded', l.id, { severity: 'info', title: `Layout design not decoded: ${l.name}`, summary: `The design of layout ${l.name} could not be read.`, confidence: 1, refs: ref, payload: {} });
        continue;
      }
      const objs = layoutObjects.get(l.id) ?? [];
      if (objs.length > HIGH_LAYOUT_OBJECTS) add('layouts', 'high-object-count', l.id, { severity: 'warning', title: `Heavy layout: ${l.name}`, summary: `Layout ${l.name} has ${objs.length} objects (over ${HIGH_LAYOUT_OBJECTS}); it renders slowly, especially in WebDirect and over WAN.`, confidence: 0.9, refs: ref, payload: { objectCount: objs.length } });
      const depth = objs.reduce((m, x) => Math.max(m, x.depth), 0);
      if (depth > DEEP_OBJECT_NESTING) add('layouts', 'deep-object-nesting', l.id, { severity: 'info', title: `Deeply nested objects: ${l.name}`, summary: `Layout ${l.name} nests objects ${depth} levels deep (groups / tabs / slides / popovers).`, confidence: 0.9, refs: ref, payload: { depth } });
      const sqlSites = renderFormulas.filter((f) => f.ref.layoutId === l.id && /ExecuteSQL\s*\(/i.test(f.text) && (f.where === 'hide-when' || f.where === 'conditional-format' || f.where === 'tooltip'));
      if (sqlSites.length) add('layouts', 'executesql-in-render-calculation', l.id, { severity: 'warning', title: `ExecuteSQL evaluated while drawing: ${l.name}`, summary: `${sqlSites.length} hide / conditional-format / tooltip calculation(s) on ${l.name} run ExecuteSQL, which re-queries (often unindexed) for every object and record drawn.`, confidence: 0.9, refs: ref, payload: { sites: sqlSites.map((s) => ({ objectId: s.ref.objectId, where: s.where })) } });
      const unstoredShown = objs.filter(({ o }) => o.field && (() => { const f = idx.fieldOf(o.field!.tableOccurrenceId, o.field!.fieldId); return f?.kind === 'calculation' && f.options?.unstored && /ExecuteSQL\s*\(/i.test(f.calculation ?? ''); })());
      if (unstoredShown.length) add('layouts', 'executesql-unstored-calc-on-layout', l.id, { severity: 'warning', title: `Unstored ExecuteSQL calculations shown: ${l.name}`, summary: `${unstoredShown.length} field object(s) on ${l.name} display unstored calculations that run ExecuteSQL.`, confidence: 0.85, refs: ref, payload: { objectIds: unstoredShown.map(({ o }) => o.id) } });
      const broken = brokenByLayout.get(l.id) ?? [];
      if (broken.length) add('layouts', 'broken-layout-references', l.id, { severity: 'error', title: `Broken references on ${l.name}`, summary: `${broken.length} object(s) or triggers on ${l.name} point at missing table occurrences, fields, value lists or scripts.`, confidence: 1, refs: ref, payload: { issues: broken.map((b) => ({ code: b.code, ref: b.ref })) } });
      let local = cssDeclarationCount(d.style?.rules);
      let styledObjects = 0;
      for (const { o } of objs) {
        const n = cssDeclarationCount(o.style?.rules);
        local += n;
        if (n) styledObjects++;
      }
      if (local > HEAVY_LOCAL_STYLE_DECLARATIONS || (objs.length >= 20 && styledObjects / objs.length > 0.5)) {
        add('layouts', 'heavy-local-style-overrides', l.id, { severity: 'info', title: `Heavy local style overrides: ${l.name}`, summary: `${styledObjects} of ${objs.length} object(s) on ${l.name} carry ${local} local CSS declaration(s) instead of theme styles.`, confidence: 0.8, refs: ref, payload: { declarations: local, styledObjects, objectCount: objs.length } });
      }
    }
    for (const c of crossGroupReferences) add('layouts', 'cross-tog-reference', `${c.layoutId}:${c.objectId}:${c.kind}`, { severity: 'error', title: `${c.kind === 'portal' ? 'Portal' : 'Field'} from an unrelated table occurrence group: ${c.layoutName}`, summary: `Object ${c.objectId} on ${c.layoutName} uses table occurrence ${idx.occById.get(c.occurrenceId)?.name}, which is not related to the layout's table occurrence; it shows no data.`, confidence: 0.95, refs: { layoutId: c.layoutId, objectId: c.objectId, occurrenceId: c.occurrenceId }, payload: {} });
  }

  // ================================================================================================================
  // 6. feature_flows
  // ================================================================================================================
  let featureFlows: FeatureFlow[] | null = null;
  if (want.has('feature_flows')) {
    featureFlows = [];
    const flowOf = (id: string, source: FeatureFlow['source'], entries: FeatureFlow['entries'], extra: Partial<FeatureFlow>, baseTableId?: number, fieldCount = 0): FeatureFlow => {
      const ids = closure([...new Set(entries.map((e) => e.scriptId))]);
      const reached = new Set<number>();
      for (const sid of ids) for (const r of info.get(sid)?.refs.referencesLayouts ?? []) if (!r.missing) reached.add(r.layoutId);
      const base = baseTableId !== undefined ? idx.tablesById.get(baseTableId) : undefined;
      return {
        id,
        source,
        ...extra,
        ...(base ? { baseTableId: base.id, baseTableName: base.name } : {}),
        entries,
        scripts: ids,
        tables: mergeAccess(ids, baseTableId),
        layoutsReached: [...reached].sort((a, b) => a - b),
        integrationSurfaces: [...new Set(ids.flatMap((sid) => info.get(sid)?.access.integrationSurfaces ?? []))].sort(),
        layoutFieldCount: fieldCount,
      };
    };
    for (const l of layouts) {
      const d = designById.get(l.id);
      if (!d) continue;
      const entries: FeatureFlow['entries'] = [];
      for (const t of d.triggers ?? []) entries.push({ via: 'layout-trigger', event: t.event, scriptId: t.scriptId, scriptName: idx.scriptsById.get(t.scriptId)?.name });
      let fieldCount = 0;
      for (const { o } of layoutObjects.get(l.id) ?? []) {
        if (o.field) fieldCount++;
        if (o.action?.scriptId !== undefined && o.action.scriptId > 0 && !o.action.file) entries.push({ via: 'button', objectId: o.id, scriptId: o.action.scriptId, scriptName: idx.scriptsById.get(o.action.scriptId)?.name });
        for (const t of o.triggers ?? []) entries.push({ via: 'object-trigger', objectId: o.id, event: t.event, scriptId: t.scriptId, scriptName: idx.scriptsById.get(t.scriptId)?.name });
      }
      if (!entries.length) continue;
      featureFlows.push(flowOf(`layout:${l.id}`, 'layout', entries, { layoutId: l.id, layoutName: l.name }, idx.baseOf(layoutOcc(l.id))?.id, fieldCount));
    }
    const foEntries: FeatureFlow['entries'] = [];
    for (const k of ['onFirstWindowOpen', 'onLastWindowClose', 'onWindowOpen', 'onWindowClose'] as const) if (fo?.[k]?.scriptId) foEntries.push({ via: 'file-options', event: k, scriptId: fo[k]!.scriptId, scriptName: idx.scriptsById.get(fo[k]!.scriptId)?.name });
    if (foEntries.length) featureFlows.push(flowOf('file-options', 'file-options', foEntries, {}));
    for (const m of [...(schema.customMenus ?? [])].sort((a, b) => a.id - b.id)) {
      const entries = m.items.filter((it) => it.scriptId !== undefined && it.scriptId > 0).map((it) => ({ via: 'custom-menu', scriptId: it.scriptId!, scriptName: idx.scriptsById.get(it.scriptId!)?.name }));
      if (entries.length) featureFlows.push(flowOf(`menu:${m.id}`, 'custom-menu', entries, { menuId: m.id, menuName: m.name }));
    }
    for (const f of featureFlows) {
      const deletes = f.tables.filter((t) => t.delete).map((t) => t.tableName);
      const label = f.layoutName ?? f.menuName ?? 'File Options';
      add('feature_flows', 'feature-flow', f.id, {
        severity: deletes.length || f.integrationSurfaces.length ? 'warning' : 'info',
        title: `Feature flow from ${f.source === 'layout' ? 'layout' : f.source}: ${label}`,
        summary: `${label}: ${f.entries.length} entry action(s) run ${f.scripts.length} script(s) touching ${f.tables.length} table(s)${deletes.length ? `, deleting from ${deletes.join(', ')}` : ''}${f.integrationSurfaces.length ? `, crossing ${f.integrationSurfaces.join(', ')}` : ''}.`,
        confidence: 0.8,
        refs: { ...(f.layoutId !== undefined ? { layoutId: f.layoutId } : {}), ...(f.menuId !== undefined ? { menuId: f.menuId } : {}) },
        payload: { ...f },
      });
    }
  }

  // ================================================================================================================
  // 7. security
  // ================================================================================================================
  if (want.has('security')) {
    const accounts = [...(schema.accounts ?? [])].sort((a, b) => a.id - b.id);
    const sets = [...(schema.privilegeSets ?? [])].sort((a, b) => a.id - b.id);
    const setById = new Map(sets.map((p) => [p.id, p]));
    const isFull = (id: number | undefined) => id === 1 || (id !== undefined && setById.get(id)?.name === '[Full Access]');
    const active = accounts.filter((a) => !a.inactive);
    const fullActive = active.filter((a) => isFull(a.privilegeSetId) && a.name !== '[Guest]');
    const highPower = sets.filter((p) => isFull(p.id) || /full/i.test(p.name));
    add('security', 'overview', 'file', {
      severity: highPower.length ? 'warning' : 'info',
      title: 'Security/RBAC overview',
      summary: `Security model has ${accounts.length} account(s), ${active.length} active account(s), and ${sets.length} privilege set(s). ${highPower.length} privilege set(s) appear high-power/full-access.`,
      confidence: 0.9,
      refs: {},
      payload: { accountCount: accounts.length, activeAccountCount: active.length, privilegeSetCount: sets.length, highPowerPrivilegeSets: highPower.map((p) => p.name), activeFullAccessAccountIds: fullActive.map((a) => a.id) },
    });
    if (fullActive.length > 1) add('security', 'multiple-active-full-access-accounts', 'file', { severity: 'warning', title: 'Several active [Full Access] accounts', summary: `${fullActive.length} active accounts hold [Full Access] (${fullActive.map((a) => a.name).join(', ')}); keep one break-glass admin and give others scoped sets.`, confidence: 0.95, refs: {}, payload: { accountIds: fullActive.map((a) => a.id) } });
    if (fullActive.length === 0) add('security', 'no-active-full-access-account', 'file', { severity: 'warning', title: 'No active [Full Access] account', summary: 'No active account holds [Full Access]; nobody can change the schema or security unless an external group does.', confidence: 0.9, refs: {}, payload: { externalFullAccessGroups: accounts.filter((a) => a.external && isFull(a.privilegeSetId) && !a.inactive).map((a) => a.id) } });
    const guest = accounts.find((a) => a.name === '[Guest]');
    if (guest && !guest.inactive) {
      const full = isFull(guest.privilegeSetId);
      add('security', 'guest-account-active', guest.id, { severity: full ? 'error' : 'warning', title: '[Guest] account is active', summary: `The [Guest] account is active on ${setById.get(guest.privilegeSetId ?? -1)?.name ?? 'an unknown privilege set'}; anyone who can reach the file signs in without credentials${full ? ' with full access' : ''}.`, confidence: 0.95, refs: { accountId: guest.id, ...(guest.privilegeSetId !== undefined ? { privilegeSetId: guest.privilegeSetId } : {}) }, payload: { extendedPrivileges: setById.get(guest.privilegeSetId ?? -1)?.extendedPrivileges ?? [] } });
    }
    for (const p of sets) {
      if (isFull(p.id)) continue;
      const allRecords = p.customRecordAccess ? (p.tableRecords?.length ?? 0) >= tables.length && (p.tableRecords ?? []).every((t) => t.records.view && t.records.create && t.records.edit && t.records.delete) : p.records.view && p.records.create && p.records.edit && p.records.delete;
      const designPower = p.layouts === 'modifiable' || p.scripts === 'modifiable' || p.valueLists === 'modifiable';
      if (allRecords && designPower) {
        add('security', 'overly-broad-privilege-set', p.id, { severity: 'warning', title: `Broad privilege set: ${p.name}`, summary: `${p.name} can create, edit and delete every record and modify ${['layouts', 'scripts', 'valueLists'].filter((k) => (p as unknown as Record<string, string>)[k] === 'modifiable').join(', ')}; it is close to [Full Access].`, confidence: 0.85, refs: { privilegeSetId: p.id }, payload: { accounts: accounts.filter((a) => a.privilegeSetId === p.id).map((a) => a.id) } });
      } else if (allRecords && p.records.delete !== false && !p.customRecordAccess) {
        add('security', 'unrestricted-record-access', p.id, { severity: 'info', title: `Unrestricted record access: ${p.name}`, summary: `${p.name} can create, edit and delete records in all tables.`, confidence: 0.85, refs: { privilegeSetId: p.id }, payload: {} });
      }
    }
    const EXPOSURE: Record<string, string> = { fmrest: 'FileMaker Data API', fmodata: 'OData', fmapp: 'FileMaker network sharing', fmwebdirect: 'WebDirect', fmxdbc: 'ODBC/JDBC', fmxml: 'XML web publishing', fmphp: 'PHP web publishing' };
    for (const [kw, label] of Object.entries(EXPOSURE)) {
      const withKw = sets.filter((p) => p.extendedPrivileges.includes(kw));
      const acc = active.filter((a) => withKw.some((p) => p.id === a.privilegeSetId));
      if (!acc.length) continue;
      const guestExposed = acc.some((a) => a.name === '[Guest]');
      add('security', `exposure-${kw}`, kw, { severity: guestExposed ? 'error' : kw === 'fmapp' ? 'info' : 'warning', title: `${label} (${kw}) exposure`, summary: `${acc.length} active account(s) on ${withKw.map((p) => p.name).join(', ')} can reach the file through ${label}${guestExposed ? ', including [Guest]' : ''}.`, confidence: 0.95, refs: {}, payload: { keyword: kw, privilegeSetIds: withKw.map((p) => p.id), accountIds: acc.map((a) => a.id) } });
    }
    const fullScripts = scripts.filter((s) => s.fullAccess);
    if (fullScripts.length) {
      const destructive = fullScripts.filter((s) => info.get(s.id)!.access.tables.some((t) => t.delete || t.write) || info.get(s.id)!.access.unknownContextMutations.length);
      add('security', 'full-access-scripts', 'file', { severity: destructive.length ? 'warning' : 'info', title: 'Scripts run with full access privileges', summary: `${fullScripts.length} script(s) run with full access; ${destructive.length} of them change data, bypassing the caller's privilege set.`, confidence: 1, refs: {}, payload: { scriptIds: fullScripts.map((s) => s.id), mutatingScriptIds: destructive.map((s) => s.id) } });
    }
    for (const a of accounts) {
      if (a.privilegeSetId === undefined) add('security', 'account-without-privilege-set', a.id, { severity: 'warning', title: `Account without a privilege set: ${a.name}`, summary: `Account ${a.name} has no privilege set the reader could decode.`, confidence: 0.8, refs: { accountId: a.id }, payload: {} });
    }
    const external = accounts.filter((a) => a.external);
    if (external.length) add('security', 'external-authentication', 'file', { severity: 'info', title: 'Externally authenticated groups', summary: `${external.length} account(s) authenticate through an external server or identity provider.`, confidence: 1, refs: {}, payload: { accountIds: external.map((a) => a.id) } });
  }

  // ================================================================================================================
  // 8. workflow_candidates
  // ================================================================================================================
  if (want.has('workflow_candidates')) {
    const buckets = new Map<string, { names: string[]; kinds: Record<string, number>; refs: string[] }>();
    const seed = (kind: string, id: number, name: string) => {
      for (const tok of nameTokens(name)) {
        if (WORKFLOW_STOPWORDS.has(tok)) continue;
        const b = buckets.get(tok) ?? { names: [], kinds: {}, refs: [] };
        b.names.push(name);
        inc(b.kinds, kind);
        b.refs.push(`${kind}:${id}`);
        buckets.set(tok, b);
      }
    };
    for (const s of scripts) seed('script', s.id, s.name);
    for (const l of layouts) seed('layout', l.id, l.name);
    for (const t of tables) seed('table', t.id, t.name);
    const ranked = [...buckets.entries()].sort(([ta, a], [tb, b]) => b.names.length - a.names.length || Object.keys(b.kinds).length - Object.keys(a.kinds).length || (ta < tb ? -1 : 1));
    const singletons = ranked.filter(([, b]) => b.names.length < 2).length;
    for (const [tok, b] of ranked) {
      if (b.names.length < 2) continue;
      add('workflow_candidates', 'name-cluster', tok, { severity: 'info', title: `Possible workflow/feature cluster: ${tok}`, summary: `The term '${tok}' appears across ${b.names.length} table/layout/script name(s), suggesting a possible workflow or feature area.`, confidence: b.names.length < 5 ? 0.55 : 0.7, refs: {}, payload: { term: tok, entityCount: b.names.length, kinds: b.kinds, names: b.names, entities: b.refs } });
    }
    add('workflow_candidates', 'overview', 'file', { severity: 'info', title: 'Workflow candidate overview', summary: `${ranked.length - singletons} name cluster(s) with two or more members; ${singletons} single-use term(s) omitted.`, confidence: 1, refs: {}, payload: { clusterCount: ranked.length - singletons, singletonTermCount: singletons } });
    for (const s of scripts) {
      const a = info.get(s.id)!.access;
      const mutated = a.tables.filter((t) => t.write || t.create || t.delete);
      const transactional = s.steps.some((x) => x.enabled && x.name === 'Open Transaction');
      if (mutated.length >= 2) {
        add('workflow_candidates', 'multi-table-write', s.id, { severity: transactional ? 'info' : 'warning', title: `${transactional ? 'Transactional' : 'Transaction candidate'}: ${s.name}`, summary: `Script ${s.name} changes ${mutated.length} tables (${mutated.map((t) => t.tableName).join(', ')})${transactional ? ' inside Open/Commit Transaction' : ' without Open Transaction; a failure part-way leaves partial data'}.`, confidence: 0.75, refs: { scriptId: s.id }, payload: { tables: mutated, transactional } });
      }
      if (a.writesInsideLoop) add('workflow_candidates', 'batch-loop', s.id, { severity: 'info', title: `Batch processing loop: ${s.name}`, summary: `Script ${s.name} changes records inside a Loop; a candidate for a server-side batch job or set-based update.`, confidence: 0.7, refs: { scriptId: s.id }, payload: {} });
      const statusWrites = a.fieldsWritten.filter((f) => /status|state|stage|approv|reject|submit|review|workflow|step/i.test(f.name));
      if (statusWrites.length) add('workflow_candidates', 'status-driven-workflow', s.id, { severity: 'info', title: `Status / approval transition: ${s.name}`, summary: `Script ${s.name} sets ${statusWrites.map((f) => f.name).join(', ')}, a state-machine or approval step.`, confidence: 0.65, refs: { scriptId: s.id }, payload: { fields: statusWrites } });
    }
  }

  // ================================================================================================================
  // 9. business_features
  // ================================================================================================================
  if (want.has('business_features')) {
    const layoutsByTable = new Map<number, number[]>();
    for (const l of layouts) { const t = idx.baseOf(layoutOcc(l.id))?.id; if (t !== undefined) layoutsByTable.set(t, [...(layoutsByTable.get(t) ?? []), l.id]); }
    const scriptsByTable = new Map<number, number[]>();
    for (const s of scripts) for (const t of info.get(s.id)!.access.tables) scriptsByTable.set(t.tableId, [...(scriptsByTable.get(t.tableId) ?? []), s.id]);
    const emit = (basis: string, key: string, label: string, layoutIds: number[], scriptIds: number[], tableIds: number[], extra: Record<string, unknown> = {}) => {
      const L = [...new Set(layoutIds)].sort((a, b) => a - b);
      const S = [...new Set(scriptIds)].sort((a, b) => a - b);
      const T = [...new Set(tableIds)].sort((a, b) => a - b);
      const kinds = [L, S, T].filter((x) => x.length).length;
      const actions: Record<string, number> = {};
      for (const id of S) for (const [k, v] of Object.entries(info.get(id)?.semantics.actionCounts ?? {})) inc(actions, k, v);
      const surfaces = [...new Set(S.flatMap((id) => info.get(id)?.access.integrationSurfaces ?? []))].sort();
      let confidence = 0.62 + (kinds >= 2 ? 0.12 : 0) + (Object.keys(actions).length ? 0.08 : 0) + (surfaces.length ? 0.05 : 0);
      confidence = Math.min(0.9, Math.round(confidence * 100) / 100);
      add('business_features', `${basis}-feature`, key, {
        severity: 'info',
        title: `Business feature area: ${label}`,
        summary: `Feature area '${label}' (${basis}) connects ${L.length} layout(s), ${S.length} script(s) and ${T.length} table(s).`,
        confidence,
        refs: {},
        payload: { basis, label, layouts: L.map((id) => ({ id, name: idx.layoutsById.get(id)?.name })), scripts: S.map((id) => ({ id, name: idx.scriptsById.get(id)?.name })), tables: T.map((id) => ({ id, name: idx.tablesById.get(id)?.name })), actionCounts: sortedRecord(actions), integrationSurfaces: surfaces, ...extra },
      });
    };
    for (const g of groups) {
      if (g.occurrenceIds.length < 2) continue;
      const L = layouts.filter((l) => g.occurrenceIds.includes(layoutOcc(l.id) ?? -1)).map((l) => l.id);
      const S = g.baseTableIds.flatMap((t) => scriptsByTable.get(t) ?? []);
      emit('tog', String(g.id), g.anchorName ?? idx.occById.get(g.id)?.name ?? `TOG ${g.id}`, L, S, g.baseTableIds, { occurrenceIds: g.occurrenceIds });
    }
    const byFolder = new Map<string, number[]>();
    for (const s of scripts) { const top = info.get(s.id)!.folderPath[0]; if (top) byFolder.set(top, [...(byFolder.get(top) ?? []), s.id]); }
    for (const [folder, ids] of [...byFolder.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const T = ids.flatMap((id) => info.get(id)!.access.tables.map((t) => t.tableId));
      const L = ids.flatMap((id) => info.get(id)!.refs.referencesLayouts.filter((r) => !r.missing).map((r) => r.layoutId));
      emit('script-folder', folder, folder, L, closure(ids, 500), T);
    }
    const byPrefix = new Map<string, number[]>();
    for (const l of layouts) {
      const folder = layoutPaths.get(l.id)?.[0];
      const prefix = folder ?? /^([^\s_\-–—:.]+)/.exec(l.name)?.[1];
      if (prefix && prefix.length >= 2) byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), l.id]);
    }
    for (const [prefix, ids] of [...byPrefix.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (ids.length < 2) continue;
      const entry = ids.flatMap((id) => (layoutObjects.get(id) ?? []).flatMap(({ o }) => [o.action?.scriptId, ...(o.triggers ?? []).map((t) => t.scriptId)]).concat((designById.get(id)?.triggers ?? []).map((t) => t.scriptId))).filter((x): x is number => x !== undefined && x > 0 && info.has(x));
      const S = closure([...new Set(entry)]);
      const T = ids.map((id) => idx.baseOf(layoutOcc(id))?.id).filter((x): x is number => x !== undefined).concat(S.flatMap((id) => info.get(id)!.access.tables.map((t) => t.tableId)));
      emit('layout-prefix', prefix, prefix, ids, S, T);
    }
    // fm2web name-token feature areas with its quality gate
    const tok = new Map<string, { L: number[]; S: number[]; T: number[]; seeds: Set<string> }>();
    const feat = (t: string) => { let f = tok.get(t); if (!f) tok.set(t, (f = { L: [], S: [], T: [], seeds: new Set() })); return f; };
    for (const l of layouts) for (const t of nameTokens(l.name)) if (!WORKFLOW_STOPWORDS.has(t)) { const f = feat(t); f.seeds.add(l.name); f.L.push(l.id); const bt = idx.baseOf(layoutOcc(l.id))?.id; if (bt !== undefined) f.T.push(bt); }
    for (const s of scripts) for (const t of nameTokens(s.name)) if (!WORKFLOW_STOPWORDS.has(t)) { const f = feat(t); f.seeds.add(s.name); f.S.push(...closure([s.id], 20)); f.T.push(...info.get(s.id)!.access.tables.map((x) => x.tableId)); }
    for (const tb of tables) for (const t of nameTokens(tb.name)) if (!WORKFLOW_STOPWORDS.has(t)) { const f = feat(t); f.seeds.add(tb.name); f.T.push(tb.id); }
    for (const [t, f] of [...tok.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const kinds = [f.L, f.S, f.T].filter((x) => x.length).length;
      const actions = f.S.some((id) => Object.keys(info.get(id)?.semantics.actionCounts ?? {}).length);
      if (kinds < 2 && !actions && f.seeds.size < 2) continue;
      emit('name-token', t, t, f.L, f.S, f.T, { seedNames: [...f.seeds].sort() });
    }
  }

  // ================================================================================================================
  // 10. migration_risk (+ Anchor-Buoy, verifyDesignState)
  // ================================================================================================================
  if (want.has('migration_risk')) {
    const big = scripts.filter((s) => s.steps.length >= FM2WEB_LARGE_SCRIPT_STEPS);
    if (big.length) add('migration_risk', 'large-scripts', 'file', { severity: 'warning', title: 'Large scripts require migration review', summary: `Detected ${big.length} script(s) with ${FM2WEB_LARGE_SCRIPT_STEPS} or more steps. These are likely high-risk migration targets.`, confidence: 0.85, refs: {}, payload: { scripts: big.map((s) => ({ scriptId: s.id, name: s.name, stepCount: s.steps.length })) } });
    const unbound = layouts.filter((l) => !((layoutOcc(l.id) ?? 0) > 0));
    if (unbound.length) add('migration_risk', 'unbound-layouts', 'file', { severity: 'warning', title: 'Layouts without table binding', summary: `Detected ${unbound.length} layout(s) without a table occurrence binding. These may be utility layouts or parser gaps.`, confidence: 0.65, refs: {}, payload: { layouts: unbound.map((l) => ({ layoutId: l.id, name: l.name })) } });
    for (const ds of [...(schema.dataSources ?? [])].sort((a, b) => a.id - b.id)) {
      const tos = occs.filter((o) => o.dataSourceId === ds.id);
      const odbc = ds.paths.some((p) => /^odbc:|^sql:/i.test(p)) || ds.paths.length === 0;
      add('migration_risk', 'external-data-source', ds.id, { severity: 'warning', title: `External data source: ${ds.name}`, summary: `${tos.length} table occurrence(s) read ${odbc ? 'an ODBC / ESS source or unresolved path' : 'another FileMaker file'} (${ds.name}); the migration must bring that file or database along.`, confidence: 0.9, refs: { dataSourceId: ds.id }, payload: { paths: ds.paths, occurrenceIds: tos.map((o) => o.id) } });
    }
    const cfs = (schema.customFunctions ?? []).filter((c) => c.language !== 'javascript');
    if (cfs.length) {
      const recursive = cfs.filter((c) => c.formula && new RegExp(`\\b${c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`).test(stripStrings(c.formula)));
      add('migration_risk', 'custom-functions', 'file', { severity: recursive.length ? 'warning' : 'info', title: 'Custom functions must be ported', summary: `${cfs.length} custom function(s), ${recursive.length} recursive; each needs an equivalent in the target platform.`, confidence: 1, refs: {}, payload: { customFunctions: cfs.map((c) => ({ id: c.id, name: c.name, parameters: c.parameters.length })), recursiveIds: recursive.map((c) => c.id) } });
    }
    const cfNames = new Set(cfs.map((c) => c.name.toLowerCase()));
    const pluginSites = new Map<string, Record<string, number | string>[]>();
    let execSql = 0;
    for (const site of formulas) {
      for (const fn of functionNames(site.text)) {
        const low = fn.toLowerCase();
        if (low === 'executesql') execSql++;
        const plugin = PLUGIN_SET.has(low) || (!FM_FUNCTION_SET.has(low) && !cfNames.has(low) && /^[A-Za-z]+_[A-Za-z_]+$/.test(fn) && !/^(get|let|case|if|choose)$/i.test(fn));
        if (plugin) pluginSites.set(fn, [...(pluginSites.get(fn) ?? []), { where: site.where, ...site.ref }]);
      }
    }
    const pluginSteps = scripts.flatMap((s) => s.steps.map((x, n) => ({ s, x, n })).filter(({ x }) => x.name === 'Install Plug-In File').map(({ s, n }) => ({ scriptId: s.id, step: n + 1 })));
    if (pluginSites.size || pluginSteps.length) add('migration_risk', 'plugins', 'file', { severity: 'warning', title: 'Plug-in dependencies', summary: `${pluginSites.size} plug-in function(s) called and ${pluginSteps.length} Install Plug-In File step(s); plug-ins have no direct equivalent off FileMaker.`, confidence: 0.8, refs: {}, payload: { functions: [...pluginSites.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, sites]) => ({ name, uses: sites.length, sites: sites.slice(0, 20) })), installSteps: pluginSteps } });
    const stepSites = (pred: (x: ScriptStep) => boolean) => scripts.flatMap((s) => s.steps.map((x, n) => ({ scriptId: s.id, script: s.name, step: n + 1, name: x.name, ok: pred(x) })).filter((r) => r.ok).map(({ ok: _ok, ...r }) => r));
    const os = stepSites((x) => OS_AUTOMATION_STEPS.has(x.name));
    if (os.length) add('migration_risk', 'os-automation', 'file', { severity: 'warning', title: 'AppleScript / OS automation steps', summary: `${os.length} step(s) drive the operating system (AppleScript, Send Event, DDE, Speak); they do not run on FileMaker Server, WebDirect or other platforms.`, confidence: 0.95, refs: {}, payload: { sites: os } });
    const ai = stepSites((x) => AI_STEP_IDS.has(x.stepId));
    if (ai.length) add('migration_risk', 'ai-steps', 'file', { severity: 'warning', title: 'FileMaker AI script steps', summary: `${ai.length} AI / embedding / RAG step(s) depend on FileMaker's AI account configuration.`, confidence: 0.95, refs: {}, payload: { sites: ai } });
    const wv: { layoutId: number; objectId: number }[] = [];
    for (const [lid, objs] of layoutObjects) for (const { o } of objs) if (o.kind === 'web-viewer') wv.push({ layoutId: lid, objectId: o.id });
    if (wv.length) add('migration_risk', 'web-viewers', 'file', { severity: 'info', title: 'Web viewers', summary: `${wv.length} web viewer object(s); embedded HTML/JS and fmp:// callbacks need porting.`, confidence: 0.9, refs: {}, payload: { sites: wv } });
    const sqlSteps = stepSites((x) => x.name === 'Execute SQL');
    if (sqlSteps.length || execSql) add('migration_risk', 'sql-usage', 'file', { severity: 'info', title: 'SQL usage', summary: `${execSql} ExecuteSQL function call(s) and ${sqlSteps.length} Execute SQL step(s); SQL text references table occurrence names, not base tables.`, confidence: 0.9, refs: {}, payload: { functionCalls: execSql, steps: sqlSteps } });
    const psos = stepSites((x) => x.name === 'Perform Script on Server' || x.name === 'Perform Script on Server with Callback');
    if (psos.length) add('migration_risk', 'server-side-scripts', 'file', { severity: 'info', title: 'Perform Script on Server', summary: `${psos.length} step(s) run scripts on FileMaker Server.`, confidence: 1, refs: {}, payload: { sites: psos } });
    // Anchor-Buoy
    add('migration_risk', 'anchor-buoy-adherence', 'file', {
      severity: anchorBuoyAudit.verdict === 'spiderweb' ? 'warning' : 'info',
      title: `Relationship graph style: ${anchorBuoyAudit.verdict}`,
      summary: `${anchorBuoyAudit.conformingGroupCount} of ${anchorBuoyAudit.multiOccurrenceGroupCount} table occurrence group(s) follow Anchor-Buoy (a tree with at most one layout anchor); adherence ${anchorBuoyAudit.adherenceScore}.`,
      confidence: 0.8,
      refs: {},
      payload: { verdict: anchorBuoyAudit.verdict, adherenceScore: anchorBuoyAudit.adherenceScore, spiderwebGroupIds: spiderwebGroupIds, isolatedOccurrenceIds },
    });
    for (const g of groups) {
      if (g.occurrenceIds.length < 2) continue;
      const name = g.anchorName ?? idx.occById.get(g.id)?.name ?? String(g.id);
      if (g.spiderweb) add('migration_risk', 'spiderweb-graph', g.id, { severity: 'warning', title: `Spiderweb relationship graph around ${name}`, summary: `Group of ${g.occurrenceIds.length} table occurrences has ${g.cyclomatic} redundant path(s) and ${g.layoutAnchorIds.length} layout anchor(s); context depends on which occurrence a layout uses.`, confidence: 0.8, refs: { occurrenceId: g.id }, payload: { ...g } });
      else if (!g.isTree) add('migration_risk', 'circular-tog', g.id, { severity: 'warning', title: `Circular table occurrence group around ${name}`, summary: `Group has ${g.cyclomatic} cycle(s); FileMaker resolves the path ambiguously and Anchor-Buoy forbids it.`, confidence: 0.85, refs: { occurrenceId: g.id }, payload: { ...g } });
      if (g.layoutAnchorIds.length > 1) add('migration_risk', 'multiple-layout-anchors', g.id, { severity: 'info', title: `Several layout contexts in one group (${name})`, summary: `${g.layoutAnchorIds.length} occurrences in one group carry layouts (${g.layoutAnchorIds.map((id) => idx.occById.get(id)?.name).join(', ')}); Anchor-Buoy keeps one anchor per group.`, confidence: 0.75, refs: { occurrenceId: g.id }, payload: { layoutAnchorIds: g.layoutAnchorIds } });
    }
    for (const lb of layoutsOnBuoys) add('migration_risk', 'layout-on-buoy', lb.layoutId, { severity: 'info', title: `Layout based on a buoy: ${lb.layoutName}`, summary: `Layout ${lb.layoutName} uses ${idx.occById.get(lb.occurrenceId)?.name}, not its group's anchor ${lb.anchorOccurrenceId !== null ? idx.occById.get(lb.anchorOccurrenceId)?.name : ''}.`, confidence: 0.7, refs: { layoutId: lb.layoutId, occurrenceId: lb.occurrenceId }, payload: {} });
    if (crossGroupReferences.length) add('migration_risk', 'cross-buoy-references', 'file', { severity: 'error', title: 'Objects from unrelated table occurrence groups', summary: `${crossGroupReferences.length} layout field/portal object(s) use occurrences outside the layout's group and show no data.`, confidence: 0.95, refs: {}, payload: { references: crossGroupReferences } });
    if (isolatedOccurrenceIds.length) add('migration_risk', 'unused-table-occurrences', 'file', { severity: 'info', title: 'Unused table occurrences', summary: `${isolatedOccurrenceIds.length} table occurrence(s) have no relationships and no layout, value list, script or calculation uses them.`, confidence: 0.7, refs: {}, payload: { occurrenceIds: isolatedOccurrenceIds, names: isolatedOccurrenceIds.map((id) => idx.occById.get(id)?.name) } });
    // verifyDesignState
    add('migration_risk', 'broken-references', 'file', {
      severity: verify.summary.error ? 'error' : verify.summary.warning ? 'warning' : 'info',
      title: verify.ok ? 'No broken design references' : 'Broken design references',
      summary: `verifyDesignState found ${verify.summary.error ?? 0} error(s) and ${verify.summary.warning ?? 0} warning(s) across ${Object.keys(verify.summary).filter((k) => k.startsWith('domain:')).length} domain(s).`,
      confidence: 1,
      refs: {},
      payload: { ok: verify.ok, summary: verify.summary },
    });
  }

  // ---- result -----------------------------------------------------------------------------------------------------
  const scopeOrder = new Map(ANALYSIS_SCOPES.map((s, i) => [s, i]));
  findings.sort((a, b) => scopeOrder.get(a.scope)! - scopeOrder.get(b.scope)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const bySeverity: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  const byScope: Record<string, number> = Object.fromEntries(ANALYSIS_SCOPES.filter((s) => want.has(s)).map((s) => [s, 0]));
  const byCode: Record<string, number> = {};
  for (const f of findings) {
    bySeverity[f.severity]++;
    byScope[f.scope]++;
    inc(byCode, `${f.scope}:${f.code}`);
  }
  const entities = {
    tables: tables.length,
    fields: tables.reduce((n, t) => n + t.fields.length, 0),
    tableOccurrences: occs.length,
    relationships: schema.relationships.length,
    scripts: scripts.length,
    scriptSteps: scripts.reduce((n, s) => n + s.steps.length, 0),
    layouts: layouts.length,
    layoutObjects: [...layoutObjects.values()].reduce((n, o) => n + o.length, 0),
    valueLists: schema.valueLists.length,
    customFunctions: (schema.customFunctions ?? []).length,
    accounts: (schema.accounts ?? []).length,
    privilegeSets: (schema.privilegeSets ?? []).length,
  };
  return {
    summary: {
      scopes: ANALYSIS_SCOPES.filter((s) => want.has(s)),
      text: `${findings.length} finding(s): ${bySeverity.error} error, ${bySeverity.warning} warning, ${bySeverity.info} info across ${byScope ? Object.keys(byScope).length : 0} scope(s). ${verify.ok ? 'No broken design references.' : `${verify.summary.error} broken design reference(s).`} Relationship graph: ${anchorBuoyAudit.verdict} (adherence ${anchorBuoyAudit.adherenceScore}).`,
      anchorBuoyVerdict: anchorBuoyAudit.verdict,
      brokenReferenceErrors: verify.summary.error ?? 0,
      brokenReferenceWarnings: verify.summary.warning ?? 0,
      entryPointCount: entryPoints.length,
      orphanScriptCount: orphans.length,
      layoutDecodeError: designs.error ?? null,
    },
    counts: { findings: findings.length, bySeverity, byScope, byCode: sortedRecord(byCode), entities },
    brokenReferences: { ok: verify.ok, issueCount: verify.issueCount, summary: verify.summary, issues: verify.issues },
    findings,
    callGraph: want.has('script_call_graph') ? callGraph : null,
    featureFlows,
    anchorBuoyAudit: want.has('migration_risk') ? anchorBuoyAudit : null,
  };
}
