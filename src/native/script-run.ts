// Hybrid Perform Script button and script-trigger runtime (WO-4 / R7 / C3, Wave U1A).
//
// Runs only scripts the file itself binds to a Perform Script button on the layout, to a layout trigger
// (OnLayoutEnter / OnRecordLoad) or to File Options OnFirstWindowOpen. Never trusts client-supplied steps or script
// ids, never escalates privileges (runs strictly as the calling principal) and buffers every effect until the script
// finished: navigation, view, dialog and variable results are returned to the client, and buffered Set Field writes
// are committed atomically through executeClientWrite() so S2/S3 permissions, validations, optimistic concurrency
// and durable native (or remote Data API) commits apply identically.
//
// Tier 1 (local .fmp12 and remote fms-wire): a native interpreter for control flow (If / Else If / Else / End If,
// Loop / Exit Loop If / End Loop, Exit Script, Halt Script), Set Variable ($local per call frame, $$global per browser
// session), Go to Layout, View As, Show All Records, Go to Record/Request/Page, Go to Related Record, Perform Script
// (same file), Set Field + Commit (C3 rules), Show Custom Dialog and benign window/UI steps (no-ops), bounded by
// MAX_EXEC_STEPS / MAX_CALL_DEPTH / MAX_LOOP_ITERS.
// Tier 2 (remote fms-wire only): a script outside Tier 1 runs on FileMaker Server through the Data API
// (GET /layouts/{layout}/script/{script}); refused with 405 on read-only bindings. Local files refuse it with
// `unsupported:script-step-unsupported` (the C3 contract).

import type { Script, ScriptStep } from '../../vendor/fmp12-reader/src/index.ts';
import { authorizeWritePolicy } from '../auth/authorize.ts';
import { presentationAccess } from '../auth/presentation-policy.ts';
import { evaluateRecordAccess, isFieldReadable, tablePolicyOf } from '../auth/record-policy.ts';
import type { Binding } from '../auth/sessions.ts';
import { isScriptVariableName, prepare, type Prepared } from '../calc/capabilities.ts';
import { LIMITS, type CalcContext, type CalcValue } from '../calc/context.ts';
import { CalcRefusal, evaluate, truthy } from '../calc/evaluate.ts';
import { ClientError, denied, invalid, notFound, readOnly, stale, unsupported } from '../client-api/errors.ts';
import type { Shared } from '../client-api/router.ts';
import { acquireBindingSnapshot, isRemoteBinding } from '../client-api/source.ts';
import { executeClientWrite, type ClientWriteContext } from '../client-api/write.ts';
import { remoteRunScript } from '../fms-wire/remote-runtime.ts';
import { convertRemoteRecordsToNative, remoteFetchRecord } from '../fms-wire/remote-read.ts';
import { resolverFor } from '../read/relationships.ts';
import type { LayoutDesign, RenderObject } from './presentation-types.ts';
import type { ReadSnapshot } from './read-snapshot.ts';
import type { Cancellation, CatalogTable, NativeRecord, NativeValue } from './types.ts';
import { canonicalDecimal } from './values.ts';

export interface ScriptDialogOutput {
  readonly title: string;
  readonly message: string;
  readonly buttons: readonly string[];
}

export type ScriptTriggerName = 'OnFirstWindowOpen' | 'OnLayoutEnter' | 'OnRecordLoad';

export interface RunButtonScriptResult {
  readonly executed: true;
  readonly mode: 'native' | 'remote-fms';
  readonly scriptId: number;
  readonly scriptName: string;
  readonly layoutId: number;
  readonly objectId?: number;
  readonly trigger?: ScriptTriggerName;
  readonly generation: number;
  readonly recordId?: number;
  readonly modId?: number | null;
  readonly values?: Record<string, string | number | null>;
  readonly replayed?: boolean;
  readonly navigateLayoutId?: number;
  readonly viewAs?: 'form' | 'list' | 'table';
  readonly navigateRecord?: 'first' | 'last' | 'next' | 'prev' | number;
  readonly showAllRecords?: boolean;
  readonly relatedTarget?: { occurrenceId: number; layoutId?: number };
  readonly dialog?: ScriptDialogOutput;
  readonly exitResult?: string | null;
  readonly scriptError?: string;
  readonly globalVariables?: Record<string, string>;
}

export interface TriggerNotRun {
  readonly executed: false;
  readonly reason: string;
  readonly message?: string;
}

export const MAX_EXEC_STEPS = 250;
export const MAX_CALL_DEPTH = 8;
export const MAX_LOOP_ITERS = 100;
/** Session $$globals: count and per-value text bounds (input and output). */
export const MAX_GLOBAL_VARIABLES = 256;
export const MAX_VARIABLE_TEXT = 64 * 1024;

// Step ids as vendor/fmp12-reader/src/script-steps.ts names them.
const S = {
  performScript: 1,
  goToLayout: 6,
  goToRecord: 16,
  showAll: 23,
  viewAs: 30,
  if: 68,
  else: 69,
  endIf: 70,
  loop: 71,
  exitLoopIf: 72,
  endLoop: 73,
  gtrr: 74,
  commit: 75,
  setField: 76,
  dialog: 87,
  halt: 90,
  exitScript: 103,
  elseIf: 125,
  setVariable: 141,
} as const;

/**
 * Window / UI steps with no effect on the browser client's data or navigation, skipped during Tier 1:
 * # (comment) 89, Set Error Capture 86, Allow User Abort 85, Freeze Window 79, Refresh Window 80, Scroll Window 81,
 * Enter Browse Mode 55, Show/Hide Toolbars 29, Show/Hide Menubar 166, Show/Hide Text Ruler 92, Adjust Window 31,
 * Move/Resize Window 119, Select Window 123, Set Window Title 124, Go to Object 145, Go to Field 17, Beep 93,
 * Flush Cache to Disk 102, Close Popover 169, Sort Records 39 (the client keeps its own sort order).
 */
const BENIGN_STEPS = new Set([89, 86, 85, 79, 80, 81, 55, 29, 166, 92, 31, 119, 123, 124, 145, 17, 93, 102, 169, 39]);

// ------------------------------------------------------------------------------------------------------------------
// Value helpers
// ------------------------------------------------------------------------------------------------------------------

function parseIntArg(v: unknown, name: string, min: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) {
    throw invalid(`${name} must be an integer >= ${min}`);
  }
  return v;
}

function findObjectById(objects: readonly RenderObject[], objectId: number): RenderObject | undefined {
  for (const o of objects) {
    if (o.id === objectId) return o;
    if (o.children?.length) {
      const hit = findObjectById(o.children, objectId);
      if (hit) return hit;
    }
  }
  return undefined;
}

function calcValueToText(v: CalcValue): string {
  switch (v.t) {
    case 'null':
      return '';
    case 'text':
    case 'number':
    case 'date':
    case 'time':
    case 'timestamp':
      return v.v;
    default:
      throw new CalcRefusal(`unsupported-script-value-${v.t}`);
  }
}

function calcValueToFieldInput(v: CalcValue, fieldType: string, fieldName: string): string | null {
  if (v.t === 'null') return null;
  if (fieldType === 'text') {
    return calcValueToText(v);
  }
  if (fieldType === 'number') {
    const raw = v.t === 'number' ? v.v : v.t === 'text' ? v.v.trim() : null;
    if (raw === null) throw unsupported('script-value-type', `Cannot assign ${v.t} to numeric field '${fieldName}'`);
    if (raw === '') return null;
    const canon = canonicalDecimal(raw);
    if (canon === undefined) throw invalid(`Script produced non-numeric value for field '${fieldName}'`);
    return canon;
  }
  throw unsupported('script-target-field', `Set Field target '${fieldName}' of type '${fieldType}' is not supported`);
}

function calcValueToNative(v: CalcValue, fieldType: string): NativeValue {
  if (v.t === 'null') return { t: 'null' };
  if (fieldType === 'text') return { t: 'text', v: calcValueToText(v) };
  if (fieldType === 'number') {
    const canon = v.t === 'number' ? v.v : v.t === 'text' ? canonicalDecimal(v.v.trim()) : undefined;
    return canon !== undefined ? { t: 'number', v: canon } : { t: 'null' };
  }
  return v;
}

/** A restored $$global: exact canonical decimal text becomes a number (so `$$x = 1` compares), anything else text. */
function restoredValue(text: string): CalcValue {
  if (text === '') return { t: 'null' };
  return canonicalDecimal(text) === text ? { t: 'number', v: text } : { t: 'text', v: text };
}

/** Sanitize client-held session $$globals: `$$name` keys only, string values, bounded count and size. */
export function sanitizeGlobalVariables(input: unknown): Map<string, CalcValue> {
  const out = new Map<string, CalcValue>();
  if (input === undefined || input === null) return out;
  if (typeof input !== 'object' || Array.isArray(input)) throw invalid('globalVariables must be an object of $$name: string');
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!k.startsWith('$$') || !isScriptVariableName(k)) throw invalid('globalVariables keys must be $$variable names');
    if (typeof v !== 'string' || v.length > MAX_VARIABLE_TEXT) throw invalid('globalVariables values must be strings of at most 65536 characters');
    if (out.size >= MAX_GLOBAL_VARIABLES) throw invalid(`At most ${MAX_GLOBAL_VARIABLES} global variables are supported`);
    if (v !== '') out.set(k.toLowerCase(), restoredValue(v));
  }
  return out;
}

function exportGlobals(globals: Map<string, CalcValue>): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  let n = 0;
  for (const [k, v] of globals) {
    if (v.t === 'null' || v.t === 'unparsed') continue;
    const t = v.v;
    if (t === '' || t.length > MAX_VARIABLE_TEXT) continue;
    if (++n > MAX_GLOBAL_VARIABLES) break;
    out[k] = t;
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------------
// Script compilation (block structure) and tier classification
// ------------------------------------------------------------------------------------------------------------------

interface CompiledScript {
  readonly id: number;
  readonly name: string;
  readonly steps: ScriptStep[];
  /** If / Else If / Else: index of the next branch step (Else If, Else or End If). */
  readonly nextBranch: Int32Array;
  /** If / Else If / Else: index of the matching End If. */
  readonly endIf: Int32Array;
  /** Loop: index of End Loop; End Loop: index of Loop; Exit Loop If: index of the enclosing End Loop. */
  readonly loopJump: Int32Array;
  /** Number of Loops enclosing each step. */
  readonly loopDepth: Int32Array;
}

class Tier1Refusal extends Error {
  readonly error: ClientError;
  constructor(error: ClientError) {
    super(error.message);
    this.error = error;
  }
}
const notTier1 = (code: string, message: string): Tier1Refusal => new Tier1Refusal(unsupported(code, message));

function compileScript(script: Script): CompiledScript {
  const steps = script.steps.filter((st) => st.enabled !== false);
  const n = steps.length;
  const nextBranch = new Int32Array(n).fill(-1);
  const endIf = new Int32Array(n).fill(-1);
  const loopJump = new Int32Array(n).fill(-1);
  const loopDepth = new Int32Array(n);
  const ifs: { branches: number[]; loops: number }[] = [];
  const loops: number[] = [];
  const exits: { at: number; loop: number }[] = [];
  const bad = () => notTier1('script-structure', `Script "${script.name}" has unbalanced If/Loop blocks`);
  for (let i = 0; i < n; i++) {
    const id = steps[i].stepId;
    loopDepth[i] = loops.length;
    if (id === S.if) ifs.push({ branches: [i], loops: loops.length });
    else if (id === S.elseIf || id === S.else) {
      const top = ifs.at(-1);
      if (!top || top.loops !== loops.length || steps[top.branches.at(-1)!].stepId === S.else) throw bad();
      top.branches.push(i);
    } else if (id === S.endIf) {
      const top = ifs.pop();
      if (!top || top.loops !== loops.length) throw bad();
      top.branches.forEach((b, k) => {
        nextBranch[b] = top.branches[k + 1] ?? i;
        endIf[b] = i;
      });
    } else if (id === S.loop) loops.push(i);
    else if (id === S.exitLoopIf) {
      if (!loops.length) throw bad();
      exits.push({ at: i, loop: loops.at(-1)! });
    } else if (id === S.endLoop) {
      const start = loops.pop();
      if (start === undefined || (ifs.length && ifs.at(-1)!.loops > loops.length)) throw bad();
      loopJump[start] = i;
      loopJump[i] = start;
      loopDepth[i] = loops.length;
    }
  }
  if (ifs.length || loops.length) throw bad();
  for (const e of exits) loopJump[e.at] = loopJump[e.loop];
  return { id: script.id, name: script.name, steps, nextBranch, endIf, loopJump, loopDepth };
}

type StepParams = NonNullable<ScriptStep['params']>;
const paramsOf = (st: ScriptStep): StepParams & Record<string, unknown> => (st.params ?? {}) as StepParams & Record<string, unknown>;

/** Formulas a step evaluates (all must be admitted for Tier 1). */
function stepFormulas(st: ScriptStep): { formula: string; label: string }[] {
  const p = paramsOf(st);
  const out: { formula: string; label: string }[] = [];
  const add = (f: unknown, label: string) => { if (typeof f === 'string') out.push({ formula: f, label }); };
  switch (st.stepId) {
    case S.if: case S.elseIf: case S.exitLoopIf: case S.exitScript:
      add(p.calculation, st.name);
      break;
    case S.setVariable:
      add(p.value, `Set Variable ${String(p.variable ?? '')}`);
      break;
    case S.setField:
      add(p.calculation, 'Set Field');
      break;
    case S.goToLayout:
      if (p.layoutDestination === 'name' || p.layoutDestination === 'number') add(p.layoutCalculation, 'Go to Layout');
      break;
    case S.goToRecord:
      if (p.location === 'calculation') add(p.calculation, 'Go to Record/Request/Page');
      break;
    case S.performScript:
      add(p.parameter, 'Perform Script parameter');
      add(p.scriptCalculation, 'Perform Script by name');
      break;
    case S.dialog:
      add(p.title, 'Show Custom Dialog title');
      add(p.message, 'Show Custom Dialog message');
      for (const b of (Array.isArray(p.buttons) ? p.buttons : [])) add(b, 'Show Custom Dialog button');
      break;
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------------
// Engine
// ------------------------------------------------------------------------------------------------------------------

interface Origin {
  readonly layoutId: number;
  readonly objectId?: number;
  readonly trigger?: ScriptTriggerName;
}

interface Resolved {
  readonly script: Script;
  /** Button / trigger parameter formula, evaluated in script mode for Get ( ScriptParameter ). */
  readonly parameterFormula?: string;
  readonly design: LayoutDesign;
}

interface Frame {
  readonly code: CompiledScript;
  pc: number;
  readonly locals: Map<string, CalcValue>;
  readonly param: string;
  scriptResult: string;
  readonly loopCounts: Map<number, number>;
}

interface Tier1Outcome {
  generation: number;
  tableId: number;
  setValues: Record<string, string | null>;
  hasSetField: boolean;
  navigateLayoutId?: number;
  viewAs?: 'form' | 'list' | 'table';
  navigateRecord?: 'first' | 'last' | 'next' | 'prev' | number;
  showAllRecords?: boolean;
  relatedTarget?: { occurrenceId: number; layoutId?: number };
  dialog?: ScriptDialogOutput;
  exitResult?: string | null;
}

interface RunInput {
  readonly origin: Origin;
  readonly recordId?: number;
  readonly expectedModId?: number;
  readonly transactionId?: unknown;
  readonly globals: Map<string, CalcValue>;
  /** Hydrated record for oversized remote tables where snap.record() is not materialized. */
  readonly hydratedRecord?: NativeRecord;
  /** True when the remote table is oversized and record hydration failed or was skipped. */
  readonly oversizedNoRecord?: boolean;
  /** True when remoteFetchRecord explicitly reported the record missing (FM 101 / 404). */
  readonly hydratedMissing?: boolean;
}

/** Snapshot lease for local and remote bindings; a vanished remote binding is a stale session. */
function acquire(s: Shared, binding: Binding): { snapshot: ReadSnapshot; release: () => void } {
  const lease = acquireBindingSnapshot(s.host, s.fmsWire, binding);
  if (!lease) {
    if (isRemoteBinding(binding) && !s.fmsWire) throw new ClientError(501, 'fms-wire-disabled', 'Remote FileMaker Server access is not configured');
    throw new ClientError(409, 'stale-session', 'Remote FileMaker Server session is disconnected or expired; sign in again');
  }
  return lease;
}

function bindingReadOnly(s: Shared, binding: Binding): boolean {
  if (s.config.readOnly === true || binding.readOnly === true) return true;
  return !isRemoteBinding(binding) && s.host.config(binding.database)?.readOnly === true;
}

/** Generation, presentation access and script privilege (k17 d6/d7) checks common to buttons and triggers. */
function checkAccess(snap: ReadSnapshot, binding: Binding, drop: () => void, ctx: ClientWriteContext): void {
  ctx.generation = snap.generation.seq;
  if (snap.isRetired || snap.generation.seq !== binding.generation) {
    drop();
    throw stale();
  }
  const pres = presentationAccess(snap, binding.principal);
  if (!pres.ok) {
    if (pres.status === 410) {
      drop();
      throw stale();
    }
    throw denied(`Layout access denied (${pres.reason})`);
  }
}

function checkScriptPrivilege(snap: ReadSnapshot, binding: Binding): void {
  const pres = presentationAccess(snap, binding.principal);
  const scriptPerm = pres.ok ? pres.access.grants.raw.k17 : undefined;
  if (scriptPerm !== 'd7' && scriptPerm !== 'd6') {
    throw denied(`Script execution denied (${scriptPerm ?? 'none'})`);
  }
}

function supportedDesign(snap: ReadSnapshot, layoutId: number, cancel: Cancellation): LayoutDesign {
  const design = snap.presentation(cancel).design(layoutId, cancel);
  if (!design) throw notFound(`Layout ${layoutId} not found`);
  if (design.render.capability.status !== 'supported' || design.render.occurrenceId === undefined || design.render.tableId === undefined) {
    throw unsupported('layout-unsupported', `Layout ${layoutId} is not supported for script execution`);
  }
  return design;
}

/**
 * Tier 1 run, synchronous inside one snapshot lease. Throws Tier1Refusal when the script (or a sub-script, step or
 * formula it reaches) is outside Tier 1, before any effect is committed; other ClientErrors are final.
 */
function runTier1(
  s: Shared,
  snap: ReadSnapshot,
  binding: Binding,
  resolved: Resolved,
  input: RunInput,
  cancel: Cancellation,
  param: { text?: string },
): Tier1Outcome {
  const remote = isRemoteBinding(binding);
  const design = resolved.design;
  const layoutOccId = design.render.occurrenceId!;
  const tableId = design.render.tableId!;
  const presentation = snap.presentation(cancel);
  const catalogLayouts = presentation.catalog().layouts;
  const layoutsById = new Map(catalogLayouts.map((l) => [l.id, l]));
  const scripts = snap.designSchema().scripts ?? [];
  const table: CatalogTable | undefined = snap.catalog().tables.find((t) => t.id === tableId);
  if (!table) throw notFound(`Base table ${tableId} not found`);

  // ---- static analysis of every script reachable by fixed id (dynamic Perform Script by name is analysed on use) ----
  const compiled = new Map<number, CompiledScript>();
  const prepared = new Map<string, Prepared>();
  let writes = false;

  const checkFormula = (formula: string, label: string): Prepared => {
    const cached = prepared.get(formula);
    if (cached) return cached;
    const p = prepare(snap, formula, layoutOccId, { scriptMode: true });
    if (p.status !== 'supported') {
      throw notTier1('script-formula-unsupported', `${label}: formula is not supported (${p.reason})`);
    }
    // Local-only stored field scope and S3 field readability for every referenced field: related dependencies,
    // cross-table globals and unstored calculation/summary dependencies are refused so script evaluation can never
    // bypass related-record visibility or field permissions.
    for (const dep of p.dependencies) {
      if (dep.path.length > 0 || dep.tableId !== tableId || (!dep.global && dep.occurrenceId !== layoutOccId)) {
        throw notTier1('script-related-field-unsupported', `${label}: cross-table or related field references are not supported in native script execution`);
      }
      const depField = table.fields.find((f) => f.id === dep.fieldId);
      if (!depField || (depField.kind === 'calculation' && !depField.stored) || depField.kind === 'summary') {
        throw notTier1(
          'script-unstored-calc-dependency',
          `${label}: referencing unstored calculation or summary field "${depField?.name ?? dep.fieldId}" is not supported in native script execution`,
        );
      }
      const pol = tablePolicyOf(binding.principal.profile, dep.tableId);
      if (!isFieldReadable(pol, dep.fieldId)) {
        // Remote: FileMaker Server enforces field access itself, so the script may still run in Tier 2.
        if (remote) throw new Tier1Refusal(denied(`Script formula references inaccessible field ${dep.tableId}.${dep.fieldId}`));
        throw denied(`Script formula references inaccessible field ${dep.tableId}.${dep.fieldId}`);
      }
    }
    prepared.set(formula, p);
    return p;
  };

  const analyse = (script: Script, depth: number): CompiledScript => {
    const hit = compiled.get(script.id);
    if (hit) return hit;
    if (depth > MAX_CALL_DEPTH) throw notTier1('script-call-depth', `Perform Script nesting exceeds ${MAX_CALL_DEPTH}`);
    const code = compileScript(script);
    compiled.set(script.id, code);
    if (code.steps.length === 0) throw notTier1('script-step-count', `Script "${script.name}" has no enabled steps`);
    let dialogs = 0;
    let sawCommit = false;
    for (let i = 0; i < code.steps.length; i++) {
      const st = code.steps[i];
      const p = paramsOf(st);
      const inLoop = code.loopDepth[i] > 0;
      switch (st.stepId) {
        case S.if: case S.elseIf: case S.else: case S.endIf: case S.loop: case S.exitLoopIf: case S.endLoop:
        case S.exitScript: case S.halt: case S.showAll: case S.commit:
          if (st.stepId === S.commit) {
            if (inLoop) throw notTier1('script-step-unsupported', 'Commit Records/Requests inside a Loop is not supported natively');
            if (sawCommit) throw notTier1('script-multiple-commits', 'At most one Commit Records/Requests step is supported natively');
            sawCommit = true;
          }
          break;
        case S.setVariable: {
          const name = typeof p.variable === 'string' ? p.variable.trim() : '';
          if (!isScriptVariableName(name)) throw notTier1('script-variable-unsupported', `Set Variable "${name}" is not a supported $ / $$ variable`);
          if (p.repetition !== undefined) throw notTier1('script-variable-repetition', 'Set Variable with a repetition is not supported natively');
          break;
        }
        case S.goToLayout: {
          const dest = p.layoutDestination;
          if (dest === 'named') {
            const target = typeof p.layout?.id === 'number' ? layoutsById.get(p.layout.id) : undefined;
            if (!target || target.capability.status !== 'supported') throw notTier1('script-go-to-layout', 'Go to Layout must target an existing supported layout');
          } else if (dest === 'name' || dest === 'number') {
            if (typeof p.layoutCalculation !== 'string') throw notTier1('script-go-to-layout', 'Go to Layout by calculation has no formula');
          } else if (dest !== 'original') {
            throw notTier1('script-go-to-layout', 'Go to Layout destination is not supported natively');
          }
          break;
        }
        case S.viewAs:
          if (p.view !== 'form' && p.view !== 'list' && p.view !== 'table' && p.view !== 'cycle') throw notTier1('script-view-as', 'View As option is not supported natively');
          break;
        case S.goToRecord:
          if (inLoop) throw notTier1('script-record-loop', 'Go to Record/Request/Page inside a Loop runs on FileMaker Server only');
          if (!['first', 'last', 'previous', 'next', 'calculation'].includes(String(p.location))) throw notTier1('script-go-to-record', 'Go to Record/Request/Page option is not supported natively');
          break;
        case S.gtrr:
          if (typeof p.tableOccurrence?.id !== 'number') throw notTier1('script-gtrr', 'Go to Related Record without a table occurrence is not supported natively');
          break;
        case S.performScript: {
          if (p.script?.file) throw notTier1('script-external-file', 'Perform Script in another file is not supported natively');
          const target = typeof p.script?.id === 'number' ? scripts.find((sc) => sc.id === p.script!.id) : undefined;
          if (target) analyse(target, depth + 1);
          else if (typeof p.scriptCalculation !== 'string') throw notTier1('script-perform-script', 'Perform Script target does not exist');
          break;
        }
        case S.setField: {
          if (inLoop) throw notTier1('script-step-unsupported', 'Set Field inside a Loop runs on FileMaker Server only');
          if (sawCommit) throw notTier1('script-write-after-commit', 'Set Field after Commit Records/Requests is not supported natively');
          const targetOccId = p.field?.tableOccurrence?.id;
          const targetFieldId = p.field?.field?.id;
          if (targetOccId !== layoutOccId || targetFieldId === undefined || typeof p.calculation !== 'string') {
            throw notTier1('script-set-field-target', 'Set Field must target a local field on the layout occurrence with a calculation');
          }
          const field = table.fields.find((f) => f.id === targetFieldId);
          if (!field || field.kind !== 'normal' || field.global || (field.type !== 'text' && field.type !== 'number')) {
            throw notTier1('script-set-field-type', `Set Field target field ${targetFieldId} is not a supported writable text/number field`);
          }
          writes = true;
          break;
        }
        case S.dialog: {
          const inputs = p.inputs as unknown[] | undefined;
          if (inputs && inputs.length > 0) throw notTier1('script-dialog-inputs', 'Show Custom Dialog input fields are not supported natively');
          if (inLoop || ++dialogs > 1) throw notTier1('script-multiple-dialogs', 'At most one Show Custom Dialog step outside a Loop is supported natively');
          break;
        }
        default:
          if (!BENIGN_STEPS.has(st.stepId)) {
            throw notTier1('script-step-unsupported', `Script step "${st.name}" (id ${st.stepId}) is not supported natively`);
          }
      }
      for (const f of stepFormulas(st)) checkFormula(f.formula, f.label);
    }
    return code;
  };

  // ---- record context (S3 record visibility) ----
  let workingRecord: NativeRecord | undefined;
  const isOversized = snap.isTableOversized?.(tableId) === true;
  if (input.recordId !== undefined) {
    const rec = isOversized ? input.hydratedRecord : snap.record(tableId, input.recordId, cancel);
    if (!rec) {
      if (!isOversized || input.hydratedMissing) throw notFound(`Record ${input.recordId} not found`);
      // Oversized remote table where hydration was unavailable: navigation-only scripts can still run natively,
      // while record-dependent scripts will refuse Tier 1 (and route to Tier 2 on remote FMS).
    } else {
      if (binding.principal.profile.kind === 'custom') {
        const canSee = evaluateRecordAccess(snap, binding.principal, tableId, 'view', rec, cancel);
        if (!canSee.allowed) throw notFound(`Record ${input.recordId} not found`);
      }
      // Clone the values map so buffered Set Field updates are visible to later steps.
      workingRecord = { ...rec, values: new Map(rec.values) };
    }
  }

  // ---- execution ----
  const resolver = resolverFor(snap, binding.scope);
  const evalTime = new Date().toISOString();
  const budget = { rows: 10_000, related: 10_000 };
  const calcSteps = { left: LIMITS.stepsPerRequest };
  const globals = input.globals;
  const out: Tier1Outcome = { generation: snap.generation.seq, tableId, setValues: Object.create(null), hasSetField: false };
  let contextChanged = false;
  let currentLayoutId = input.origin.layoutId;
  let currentView: 'form' | 'list' | 'table' = design.render.view;

  const evalIn = (frame: Frame | undefined, formula: string, label: string): CalcValue => {
    const p = checkFormula(formula, label);
    if (p.dependencies.some((d) => !d.global)) {
      if (contextChanged) throw notTier1('script-step-after-context-navigation', `${label}: record-dependent formula after context-changing navigation is not supported natively`);
      if (!workingRecord) {
        if (input.oversizedNoRecord) throw notTier1('script-oversized-record-unavailable', `${label}: record ${input.recordId} could not be hydrated from oversized remote table`);
        throw invalid('recordId is required to run a script that reads or writes record fields');
      }
    }
    const variables = new Map(globals);
    if (frame) for (const [k, v] of frame.locals) variables.set(k, v);
    const calcCtx: CalcContext = {
      resolver,
      occurrenceId: layoutOccId,
      tableId,
      record: workingRecord,
      host: {
        accountName: binding.principal.canonicalAccount,
        accountPrivilegeSetName: binding.principal.privilegeSetName,
        windowMode: 0,
        scriptParameter: frame?.param ?? '',
        scriptResult: frame?.scriptResult ?? '',
        lastError: 0,
        layoutName: layoutsById.get(currentLayoutId)?.name ?? design.render.name,
      },
      evaluationTime: evalTime,
      cancel,
      budget,
      steps: calcSteps,
      active: new Set(),
      depth: 0,
      variables,
    };
    try {
      return evaluate(calcCtx, p);
    } catch (err) {
      if (err instanceof CalcRefusal) throw notTier1('script-formula-runtime', `${label}: formula evaluation refused (${err.reason})`);
      throw err;
    }
  };
  const evalText = (frame: Frame | undefined, formula: string, label: string): string => {
    try {
      return calcValueToText(evalIn(frame, formula, label));
    } catch (err) {
      if (err instanceof CalcRefusal) throw notTier1('script-formula-runtime', `${label}: ${err.reason}`);
      throw err;
    }
  };
  const boundText = (t: string): string => {
    if (t.length > MAX_VARIABLE_TEXT) throw notTier1('script-variable-size', `Script value exceeds ${MAX_VARIABLE_TEXT} characters`);
    return t;
  };

  // The button / trigger parameter is evaluated first: Tier 2 sends the same text as script.param.
  const rootParam = resolved.parameterFormula !== undefined ? boundText(evalText(undefined, resolved.parameterFormula, 'Script parameter')) : '';
  param.text = rootParam;

  const root = analyse(resolved.script, 0);

  // Fail-closed early authorization when the script writes fields (no evaluation side channel, zero mutation).
  if (writes) {
    if (bindingReadOnly(s, binding)) throw readOnly();
    const auth = authorizeWritePolicy(snap, binding.principal, 'update', tableId);
    if (auth.effect !== 'allow') {
      throw denied(auth.effect === 'deny' ? 'This account does not have write permission to execute this script' : `Write policy not supported (${auth.reason})`);
    }
  }

  const frames: Frame[] = [{ code: root, pc: 0, locals: new Map(), param: rootParam, scriptResult: '', loopCounts: new Map() }];
  let executed = 0;

  const finishFrame = (result: string | null) => {
    frames.pop();
    const parent = frames.at(-1);
    if (parent) parent.scriptResult = result ?? '';
    else out.exitResult = result;
  };

  try {
    executeFrames();
  } catch (err) {
    if (err instanceof CalcRefusal) throw notTier1('script-formula-runtime', `Script value refused (${err.reason})`);
    throw err;
  }
  return out;

  function executeFrames(): void {
  while (frames.length) {
    const frame = frames.at(-1)!;
    const code = frame.code;
    if (frame.pc >= code.steps.length) {
      finishFrame(null);
      if (!frames.length) delete out.exitResult;
      continue;
    }
    if (++executed > MAX_EXEC_STEPS) throw notTier1('script-step-budget', `Script exceeded ${MAX_EXEC_STEPS} executed steps`);
    if ((executed & 31) === 0) cancel.check();
    const i = frame.pc;
    const st = code.steps[i];
    const p = paramsOf(st);
    switch (st.stepId) {
      case S.if: {
        let j = i;
        let take = truthy(evalIn(frame, String(p.calculation ?? ''), 'If'));
        while (!take) {
          j = code.nextBranch[j];
          const k = code.steps[j].stepId;
          if (k === S.endIf || k === S.else) break;
          take = truthy(evalIn(frame, String(paramsOf(code.steps[j]).calculation ?? ''), 'Else If'));
        }
        frame.pc = j + 1;
        break;
      }
      case S.elseIf: case S.else:
        // Reached sequentially: the previous branch ran, skip to End If.
        frame.pc = code.endIf[i] + 1;
        break;
      case S.endIf:
        frame.pc = i + 1;
        break;
      case S.loop:
        frame.loopCounts.set(i, 0);
        frame.pc = i + 1;
        break;
      case S.endLoop: {
        const start = code.loopJump[i];
        const n = (frame.loopCounts.get(start) ?? 0) + 1;
        if (n > MAX_LOOP_ITERS) throw notTier1('script-loop-budget', `Loop exceeded ${MAX_LOOP_ITERS} iterations`);
        frame.loopCounts.set(start, n);
        frame.pc = start + 1;
        break;
      }
      case S.exitLoopIf:
        frame.pc = truthy(evalIn(frame, String(p.calculation ?? ''), 'Exit Loop If')) ? code.loopJump[i] + 1 : i + 1;
        break;
      case S.exitScript: {
        let result: string | null = null;
        if (typeof p.calculation === 'string') {
          const v = evalIn(frame, p.calculation, 'Exit Script result');
          result = v.t === 'null' ? null : boundText(calcValueToText(v));
        }
        finishFrame(result);
        break;
      }
      case S.halt:
        frames.length = 0;
        break;
      case S.setVariable: {
        const name = String(p.variable).trim().toLowerCase();
        const v = typeof p.value === 'string' ? evalIn(frame, p.value, `Set Variable ${name}`) : ({ t: 'null' } as CalcValue);
        if (v.t !== 'null') boundText(calcValueToText(v));
        if (name.startsWith('$$')) {
          if (v.t === 'null') globals.delete(name);
          else {
            if (!globals.has(name) && globals.size >= MAX_GLOBAL_VARIABLES) throw notTier1('script-variable-count', `At most ${MAX_GLOBAL_VARIABLES} global variables are supported`);
            globals.set(name, v);
          }
        } else if (v.t === 'null') frame.locals.delete(name);
        else frame.locals.set(name, v);
        frame.pc = i + 1;
        break;
      }
      case S.goToLayout: {
        let target: number | undefined;
        const dest = p.layoutDestination;
        if (dest === 'original') target = input.origin.layoutId;
        else if (dest === 'named') target = p.layout?.id;
        else if (dest === 'name') {
          const want = evalText(frame, String(p.layoutCalculation), 'Go to Layout name').toLowerCase();
          target = catalogLayouts.find((l) => l.name.toLowerCase() === want)?.id;
        } else if (dest === 'number') {
          const n = Number(evalText(frame, String(p.layoutCalculation), 'Go to Layout number'));
          target = Number.isInteger(n) && n >= 1 ? catalogLayouts[n - 1]?.id : undefined;
        }
        const summary = target !== undefined ? layoutsById.get(target) : undefined;
        if (!summary || summary.capability.status !== 'supported') {
          // FileMaker sets error 105 (layout is missing) and continues; the client cannot open an unsupported layout.
          throw notTier1('script-go-to-layout', 'Go to Layout target is missing or not supported');
        }
        if (summary.occurrenceId !== layoutOccId) contextChanged = true;
        currentLayoutId = summary.id;
        currentView = summary.view;
        out.navigateLayoutId = summary.id;
        frame.pc = i + 1;
        break;
      }
      case S.viewAs: {
        const v = p.view === 'cycle' ? (currentView === 'form' ? 'list' : currentView === 'list' ? 'table' : 'form') : (p.view as 'form' | 'list' | 'table');
        currentView = v;
        out.viewAs = v;
        frame.pc = i + 1;
        break;
      }
      case S.showAll:
        out.showAllRecords = true;
        frame.pc = i + 1;
        break;
      case S.goToRecord: {
        if (p.location === 'calculation') {
          const n = Number(evalText(frame, String(p.calculation ?? ''), 'Go to Record/Request/Page'));
          if (!Number.isInteger(n) || n < 1) throw notTier1('script-go-to-record', 'Go to Record/Request/Page calculation must give a record number >= 1');
          out.navigateRecord = n;
        } else out.navigateRecord = p.location === 'previous' ? 'prev' : (p.location as 'first' | 'last' | 'next');
        contextChanged = true;
        frame.pc = i + 1;
        break;
      }
      case S.gtrr: {
        const occurrenceId = p.tableOccurrence!.id;
        const layoutId = p.useLayout ? p.layout?.id : undefined;
        out.relatedTarget = { occurrenceId, ...(layoutId !== undefined ? { layoutId } : {}) };
        contextChanged = true;
        frame.pc = i + 1;
        break;
      }
      case S.performScript: {
        let target: Script | undefined;
        if (typeof p.script?.id === 'number') target = scripts.find((sc) => sc.id === p.script!.id);
        else {
          const want = evalText(frame, String(p.scriptCalculation), 'Perform Script by name').toLowerCase();
          target = scripts.find((sc) => sc.name.toLowerCase() === want);
        }
        if (!target) throw notTier1('script-perform-script', 'Perform Script target does not exist');
        if (frames.length >= MAX_CALL_DEPTH) throw notTier1('script-call-depth', `Perform Script nesting exceeds ${MAX_CALL_DEPTH}`);
        const child = analyse(target, frames.length);
        const param = typeof p.parameter === 'string' ? boundText(evalText(frame, p.parameter, 'Perform Script parameter')) : '';
        frame.pc = i + 1;
        frame.scriptResult = '';
        frames.push({ code: child, pc: 0, locals: new Map(), param, scriptResult: '', loopCounts: new Map() });
        break;
      }
      case S.setField: {
        if (contextChanged) throw notTier1('script-step-after-context-navigation', 'Set Field after context-changing navigation is not supported natively');
        if (!workingRecord) {
          if (input.oversizedNoRecord) throw notTier1('script-oversized-record-unavailable', `Set Field: record ${input.recordId} could not be hydrated from oversized remote table`);
          throw invalid('recordId is required to run a script that reads or writes record fields');
        }
        const fieldId = p.field!.field!.id;
        const field = table.fields.find((f) => f.id === fieldId)!;
        const val = evalIn(frame, String(p.calculation), `Set Field (${field.name})`);
        out.setValues[String(field.id)] = calcValueToFieldInput(val, field.type, field.name);
        workingRecord.values.set(field.id, [calcValueToNative(val, field.type)]);
        out.hasSetField = true;
        frame.pc = i + 1;
        break;
      }
      case S.commit:
        frame.pc = i + 1;
        break;
      case S.dialog: {
        const title = typeof p.title === 'string' ? evalText(frame, p.title, 'Show Custom Dialog title') : code.name;
        const message = typeof p.message === 'string' ? evalText(frame, p.message, 'Show Custom Dialog message') : '';
        const buttonFormulas = (Array.isArray(p.buttons) ? p.buttons : []).filter((b): b is string => typeof b === 'string');
        const buttons = buttonFormulas.length ? buttonFormulas.map((bf) => evalText(frame, bf, 'Show Custom Dialog button')) : ['OK'];
        out.dialog = { title, message, buttons };
        frame.pc = i + 1;
        break;
      }
      default:
        // Benign UI step (validated in analyse()).
        frame.pc = i + 1;
    }
  }
  }
}

// ------------------------------------------------------------------------------------------------------------------
// Tier 2: remote FileMaker Server
// ------------------------------------------------------------------------------------------------------------------

async function runTier2(
  s: Shared,
  binding: Binding,
  resolved: { scriptId: number; scriptName: string; layoutName: string; tableId: number; scriptParam: string | undefined },
  origin: Origin,
  generation: number,
  ctx: ClientWriteContext,
  why: ClientError,
): Promise<RunButtonScriptResult> {
  if (bindingReadOnly(s, binding)) throw readOnly();
  if (!s.fmsWire) throw new ClientError(501, 'fms-wire-disabled', 'Remote FileMaker Server access is not configured');
  const runtimeCfg = s.fmsWire.getRuntimeConfig(binding);
  if (!runtimeCfg) throw new ClientError(409, 'stale-session', 'Remote FileMaker Server session is disconnected or expired; sign in again');
  let result;
  try {
    result = await remoteRunScript(runtimeCfg, {
      layout: resolved.layoutName,
      script: resolved.scriptName,
      ...(resolved.scriptParam !== undefined ? { scriptParam: resolved.scriptParam } : {}),
    });
  } catch (err) {
    if (err instanceof ClientError && err.status === 403 && err.code === 'remote-denied') {
      // FileMaker error 9 / fmrest disabled. FileMaker's OData API has no script endpoint helper in remote-runtime.ts.
      throw new ClientError(
        403,
        'remote-script-denied',
        `FileMaker Server refused to run script "${resolved.scriptName}" through the Data API (fmrest privilege or Data API disabled); it cannot run natively (${why.code})`,
      );
    }
    throw err;
  }
  // The script may have changed records: refresh the layout's table from FileMaker Server.
  try {
    await s.fmsWire.getBindingHandle(binding)?.snapshot.prepareTable(resolved.tableId, true);
  } catch {
    /* a failed refresh leaves the cached table; the script outcome stands */
  }
  s.logs.audit({
    requestId: ctx.requestId,
    db: ctx.db,
    account: ctx.account,
    stage: 'script-run',
    decision: 'allow',
    reason: `remote-script:${resolved.scriptId}`,
    generation,
  });
  return {
    executed: true,
    mode: 'remote-fms',
    scriptId: resolved.scriptId,
    scriptName: resolved.scriptName,
    layoutId: origin.layoutId,
    ...(origin.objectId !== undefined ? { objectId: origin.objectId } : {}),
    ...(origin.trigger ? { trigger: origin.trigger } : {}),
    generation,
    scriptError: result.scriptError,
    exitResult: result.scriptResult ?? null,
  };
}

// ------------------------------------------------------------------------------------------------------------------
// Shared driver
// ------------------------------------------------------------------------------------------------------------------

async function runResolved(
  s: Shared,
  binding: Binding,
  input: RunInput,
  resolve: (snap: ReadSnapshot) => Resolved | TriggerNotRun,
  ctx: ClientWriteContext,
  cancel: Cancellation,
  drop: () => void,
): Promise<RunButtonScriptResult | TriggerNotRun> {
  ctx.db = binding.dbId;
  ctx.account = s.logs.id('account', binding.database.toLowerCase(), binding.principal.accountId);
  const remote = isRemoteBinding(binding);

  // Remote: materialize the layout's records before the synchronous lease so the record context can be read.
  // For oversized tables (where full materialization is skipped), hydrate the single requested record via Data API.
  let hydratedRecord: NativeRecord | undefined;
  let oversizedNoRecord = false;
  let hydratedMissing = false;
  if (remote && input.recordId !== undefined) {
    let oversizeInfo: { layoutName: string; table: CatalogTable } | undefined;
    const pre = acquire(s, binding);
    try {
      await pre.snapshot.prepareForLayout?.(input.origin.layoutId);
      const layoutSummary = pre.snapshot.presentation(cancel).catalog().layouts.find((l) => l.id === input.origin.layoutId);
      if (layoutSummary?.tableId !== undefined && pre.snapshot.isTableOversized?.(layoutSummary.tableId)) {
        const table = pre.snapshot.catalog().tables.find((t) => t.id === layoutSummary.tableId);
        if (table) oversizeInfo = { layoutName: layoutSummary.name, table };
      }
    } finally {
      pre.release();
    }
    if (oversizeInfo) {
      const runtimeCfg = s.fmsWire?.getRuntimeConfig(binding);
      if (runtimeCfg) {
        try {
          const remoteRec = await remoteFetchRecord(runtimeCfg, { layoutName: oversizeInfo.layoutName, recordId: input.recordId });
          if (remoteRec) {
            hydratedRecord = convertRemoteRecordsToNative(oversizeInfo.table, [remoteRec], 'MDY').records[0];
          } else {
            hydratedMissing = true;
          }
        } catch {
          oversizedNoRecord = true;
        }
      } else {
        oversizedNoRecord = true;
      }
    }
  }
  const runInput: RunInput = {
    ...input,
    ...(hydratedRecord ? { hydratedRecord } : {}),
    ...(oversizedNoRecord ? { oversizedNoRecord: true } : {}),
    ...(hydratedMissing ? { hydratedMissing: true } : {}),
  };

  let outcome: Tier1Outcome | undefined;
  let tier2: { why: ClientError; scriptId: number; scriptName: string; layoutName: string; tableId: number; scriptParam: string | undefined; generation: number } | undefined;
  let scriptId: number;
  let scriptName: string;
  const lease = acquire(s, binding);
  try {
    const snap = lease.snapshot;
    checkAccess(snap, binding, drop, ctx);
    const r = resolve(snap);
    if ('executed' in r) return r;
    checkScriptPrivilege(snap, binding);
    scriptId = r.script.id;
    scriptName = r.script.name;
    const param: { text?: string } = {};
    try {
      outcome = runTier1(s, snap, binding, r, runInput, cancel, param);
    } catch (err) {
      if (!(err instanceof Tier1Refusal)) throw err;
      if (!remote) throw err.error;
      // Tier 2 sends the parameter as text; one the native engine could not evaluate cannot be sent faithfully.
      if (r.parameterFormula !== undefined && param.text === undefined) {
        throw unsupported('script-parameter-unsupported', `The script parameter of "${r.script.name}" cannot be evaluated for FileMaker Server (${err.error.message})`);
      }
      const scriptParam = r.parameterFormula !== undefined ? param.text : undefined;
      tier2 = {
        why: err.error,
        scriptId,
        scriptName,
        layoutName: r.design.render.name,
        tableId: r.design.render.tableId!,
        scriptParam,
        generation: snap.generation.seq,
      };
    }
  } finally {
    lease.release();
  }

  if (tier2) {
    return runTier2(s, binding, tier2, input.origin, tier2.generation, ctx, tier2.why);
  }
  const o = outcome!;
  const common = {
    executed: true as const,
    mode: 'native' as const,
    scriptId: scriptId!,
    scriptName: scriptName!,
    layoutId: input.origin.layoutId,
    ...(input.origin.objectId !== undefined ? { objectId: input.origin.objectId } : {}),
    ...(input.origin.trigger ? { trigger: input.origin.trigger } : {}),
  };
  const effects = {
    ...(o.navigateLayoutId !== undefined ? { navigateLayoutId: o.navigateLayoutId } : {}),
    ...(o.viewAs ? { viewAs: o.viewAs } : {}),
    ...(o.navigateRecord !== undefined ? { navigateRecord: o.navigateRecord } : {}),
    ...(o.showAllRecords ? { showAllRecords: true } : {}),
    ...(o.relatedTarget ? { relatedTarget: o.relatedTarget } : {}),
    ...(o.dialog ? { dialog: o.dialog } : {}),
    ...(o.exitResult !== undefined ? { exitResult: o.exitResult } : {}),
    globalVariables: exportGlobals(input.globals),
  };

  // Commit buffered Set Field mutations atomically through the standard write pipeline (local or remote).
  if (o.hasSetField && Object.keys(o.setValues).length > 0) {
    if (input.recordId === undefined) throw new ClientError(400, 'invalid', 'recordId is required to commit Set Field changes');
    const writeRes = await executeClientWrite(
      s,
      binding,
      'update',
      {
        tableId: o.tableId,
        recordId: input.recordId,
        ...(input.expectedModId !== undefined ? { expectedModId: input.expectedModId } : {}),
        ...(input.transactionId !== undefined ? { transactionId: input.transactionId } : {}),
        values: o.setValues,
      },
      ctx,
      cancel,
      drop,
      input.recordId,
    );
    return {
      ...common,
      generation: writeRes.generation,
      recordId: writeRes.recordId,
      modId: writeRes.modId,
      values: writeRes.values,
      replayed: writeRes.replayed,
      ...effects,
    };
  }

  s.logs.audit({
    requestId: ctx.requestId,
    db: ctx.db,
    account: ctx.account,
    stage: 'script-run',
    decision: 'allow',
    reason: input.origin.trigger ? `trigger:${input.origin.trigger}:${scriptId!}` : `script:${scriptId!}`,
    generation: o.generation,
  });
  return {
    ...common,
    generation: o.generation,
    ...(input.recordId !== undefined ? { recordId: input.recordId } : {}),
    ...effects,
  };
}

// ------------------------------------------------------------------------------------------------------------------
// Public entry points
// ------------------------------------------------------------------------------------------------------------------

/**
 * POST /api/client/v1/databases/:dbId/scripts/run-button
 * body: { layoutId, objectId, recordId?, expectedModId?, transactionId?, globalVariables? }
 */
export async function executeLayoutButtonScript(
  s: Shared,
  binding: Binding,
  body: Record<string, unknown>,
  ctx: ClientWriteContext,
  cancel: Cancellation,
  drop: () => void,
): Promise<RunButtonScriptResult> {
  const layoutId = parseIntArg(body.layoutId, 'layoutId', 1);
  const objectId = parseIntArg(body.objectId, 'objectId', 1);
  const recordId = body.recordId !== undefined ? parseIntArg(body.recordId, 'recordId', 1) : undefined;
  const expectedModId = body.expectedModId !== undefined ? parseIntArg(body.expectedModId, 'expectedModId', 0) : undefined;
  const globals = sanitizeGlobalVariables(body.globalVariables);

  const res = await runResolved(
    s,
    binding,
    {
      origin: { layoutId, objectId },
      ...(recordId !== undefined ? { recordId } : {}),
      ...(expectedModId !== undefined ? { expectedModId } : {}),
      ...(body.transactionId !== undefined ? { transactionId: body.transactionId } : {}),
      globals,
    },
    (snap) => {
      const design = supportedDesign(snap, layoutId, cancel);
      const btn = findObjectById(design.render.objects, objectId);
      if (!btn) throw notFound(`Layout object ${objectId} not found on layout ${layoutId}`);
      if (btn.kind !== 'button' || btn.capability.status !== 'supported' || btn.action?.step !== 'Perform Script' || btn.action.scriptId === undefined) {
        throw unsupported('button-action-unsupported', `Layout object ${objectId} is not a supported Perform Script button`);
      }
      const scriptId = btn.action.scriptId;
      const script = (snap.designSchema().scripts ?? []).find((sc) => sc.id === scriptId);
      if (!script) throw notFound(`Script ${scriptId} referenced by button ${objectId} does not exist`);
      const parameterFormula = snap.presentation(cancel).buttonParameter(layoutId, objectId, cancel);
      return { script, design, ...(parameterFormula !== undefined ? { parameterFormula } : {}) };
    },
    ctx,
    cancel,
    drop,
  );
  return res as RunButtonScriptResult;
}

/**
 * POST /api/client/v1/databases/:dbId/scripts/run-trigger
 * body: { trigger: 'OnFirstWindowOpen' | 'OnLayoutEnter' | 'OnRecordLoad', layoutId?, recordId?, globalVariables? }
 * The script comes only from the file's own File Options / layout trigger metadata (never from the client).
 * OnFirstWindowOpen runs in the context of `layoutId`, else File Options' openLayoutId, else the first supported layout.
 */
export async function executeTriggerScript(
  s: Shared,
  binding: Binding,
  body: Record<string, unknown>,
  ctx: ClientWriteContext,
  cancel: Cancellation,
  drop: () => void,
): Promise<RunButtonScriptResult | TriggerNotRun> {
  const trigger = body.trigger;
  if (trigger !== 'OnFirstWindowOpen' && trigger !== 'OnLayoutEnter' && trigger !== 'OnRecordLoad') {
    throw invalid('trigger must be OnFirstWindowOpen, OnLayoutEnter or OnRecordLoad');
  }
  const givenLayout = body.layoutId !== undefined ? parseIntArg(body.layoutId, 'layoutId', 1) : undefined;
  if (trigger !== 'OnFirstWindowOpen' && givenLayout === undefined) throw invalid('layoutId is required for layout triggers');
  const recordId = body.recordId !== undefined ? parseIntArg(body.recordId, 'recordId', 1) : undefined;
  const globals = sanitizeGlobalVariables(body.globalVariables);

  // OnFirstWindowOpen without a layoutId: resolve the context layout first (needed for remote record preparation).
  let layoutId = givenLayout;
  if (layoutId === undefined) {
    const lease = acquire(s, binding);
    try {
      const snap = lease.snapshot;
      const fo = snap.designSchema().fileOptions;
      const layouts = snap.presentation(cancel).catalog().layouts;
      const open = fo?.openLayoutId !== undefined ? layouts.find((l) => l.id === fo.openLayoutId && l.capability.status === 'supported') : undefined;
      layoutId = (open ?? layouts.find((l) => l.capability.status === 'supported'))?.id;
    } finally {
      lease.release();
    }
    if (layoutId === undefined) return { executed: false, reason: 'no-trigger' };
  }
  const contextLayout = layoutId;

  try {
    return await runResolved(
      s,
      binding,
      { origin: { layoutId: contextLayout, trigger }, ...(recordId !== undefined ? { recordId } : {}), globals },
      (snap) => {
        let scriptId: number | undefined;
        let parameterFormula: string | undefined;
        if (trigger === 'OnFirstWindowOpen') {
          scriptId = snap.designSchema().fileOptions?.onFirstWindowOpen?.scriptId;
          if (scriptId === undefined) return { executed: false, reason: 'no-trigger' };
        } else {
          const presentation = snap.presentation(cancel);
          const render = presentation.design(contextLayout, cancel)?.render;
          if (!render) throw notFound(`Layout ${contextLayout} not found`);
          scriptId = render.layoutTriggers.find((t) => t.event === trigger && t.scriptId !== undefined)?.scriptId;
          if (scriptId === undefined) return { executed: false, reason: 'no-trigger' };
          parameterFormula = presentation.triggerParameter(contextLayout, trigger, cancel);
        }
        const design = supportedDesign(snap, contextLayout, cancel);
        const script = (snap.designSchema().scripts ?? []).find((sc) => sc.id === scriptId);
        if (!script) throw notFound(`Script ${scriptId} configured for ${trigger} does not exist`);
        return { script, design, ...(parameterFormula !== undefined ? { parameterFormula } : {}) };
      },
      ctx,
      cancel,
      drop,
    );
  } catch (err) {
    // Automatic lifecycle triggers that use an unsupported script step or formula degrade honestly to executed:false
    // instead of failing file/layout open with a 501 network error. Auth/validation errors (4xx) still propagate.
    if (err instanceof ClientError && err.status === 501) {
      return { executed: false, reason: err.code, message: err.message };
    }
    throw err;
  }
}
