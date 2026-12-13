// Bounded native Perform Script button runner (WO-4 / R7 / C3).
//
// Executes only scripts bound to an existing Perform Script button on the current native layout snapshot.
// Never trusts client-supplied steps, never escalates privileges (runs strictly as the calling principal),
// pre-validates all steps before any effect, evaluates formulas via src/calc/evaluate.ts, and commits
// buffered Set Field writes atomically through executeClientWrite() so S2/S3 permissions, validations,
// optimistic concurrency, and durable native commits apply identically.

import { authorizeWritePolicy } from '../auth/authorize.ts';
import { presentationAccess } from '../auth/presentation-policy.ts';
import { evaluateRecordAccess, isFieldReadable, tablePolicyOf } from '../auth/record-policy.ts';
import type { Binding } from '../auth/sessions.ts';
import { prepare, type Prepared } from '../calc/capabilities.ts';
import { LIMITS, type CalcContext, type CalcValue } from '../calc/context.ts';
import { CalcRefusal, evaluate } from '../calc/evaluate.ts';
import { ClientError, denied, invalid, notFound, readOnly, stale, unsupported } from '../client-api/errors.ts';
import type { Shared } from '../client-api/router.ts';
import { executeClientWrite, type ClientWriteContext } from '../client-api/write.ts';
import { resolverFor } from '../read/relationships.ts';
import type { RenderObject } from './presentation-types.ts';
import type { Cancellation, NativeRecord, NativeValue } from './types.ts';
import { canonicalDecimal } from './values.ts';

export interface ScriptDialogOutput {
  readonly title: string;
  readonly message: string;
  readonly buttons: readonly string[];
}

export interface RunButtonScriptResult {
  readonly executed: true;
  readonly scriptId: number;
  readonly scriptName: string;
  readonly layoutId: number;
  readonly objectId: number;
  readonly generation: number;
  readonly recordId?: number;
  readonly modId?: number | null;
  readonly values?: Record<string, string | number | null>;
  readonly replayed?: boolean;
  readonly navigateLayoutId?: number;
  readonly dialog?: ScriptDialogOutput;
  readonly exitResult?: string | null;
}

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

  ctx.db = binding.dbId;
  ctx.account = s.logs.id('account', binding.database.toLowerCase(), binding.principal.accountId);

  let scriptId: number;
  let scriptName: string;
  let tableId: number | undefined;
  let generation: number;
  const setValues: Record<string, string | null> = Object.create(null);
  let hasSetField = false;
  let navigateLayoutId: number | undefined;
  let dialog: ScriptDialogOutput | undefined;
  let exitResult: string | null | undefined;

  const lease = s.host.acquire(binding.database);
  try {
    const snap = lease.snapshot;
    generation = snap.generation.seq;
    ctx.generation = generation;
    if (snap.generation.seq !== binding.generation) {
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
    const scriptPerm = pres.access.grants.raw.k17;
    if (scriptPerm !== 'd7' && scriptPerm !== 'd6') {
      throw denied(`Script execution denied (${scriptPerm ?? 'none'})`);
    }

    const presentation = snap.presentation();
    const design = presentation.design(layoutId, cancel);
    if (!design) throw notFound(`Layout ${layoutId} not found`);
    if (design.render.capability.status !== 'supported' || design.render.occurrenceId === undefined || design.render.tableId === undefined) {
      throw unsupported('layout-unsupported', `Layout ${layoutId} is not supported for script execution`);
    }
    const layoutOccId = design.render.occurrenceId;
    tableId = design.render.tableId;

    const btn = findObjectById(design.render.objects, objectId);
    if (!btn) throw notFound(`Layout object ${objectId} not found on layout ${layoutId}`);
    if (btn.kind !== 'button' || btn.capability.status !== 'supported' || btn.action?.step !== 'Perform Script' || btn.action.scriptId === undefined) {
      throw unsupported('button-action-unsupported', `Layout object ${objectId} is not a supported Perform Script button`);
    }

    scriptId = btn.action.scriptId;
    const script = (snap.designSchema().scripts ?? []).find((sc) => sc.id === scriptId);
    if (!script) throw notFound(`Script ${scriptId} referenced by button ${objectId} does not exist`);
    scriptName = script.name;

    const enabledSteps = script.steps.filter((st) => st.enabled !== false);
    if (enabledSteps.length === 0 || enabledSteps.length > 9) {
      throw unsupported('script-step-count', `Script "${scriptName}" has ${enabledSteps.length} enabled steps (supported: 1..9)`);
    }

    const table = snap.catalog().tables.find((t) => t.id === tableId);
    if (!table) throw notFound(`Base table ${tableId} not found`);
    const layoutsById = new Map(presentation.catalog().layouts.map((l) => [l.id, l]));

    // Phase 1: Pre-validate EVERY enabled step and compile EVERY formula BEFORE any mutation or side effect.
    type ValidatedStep =
      | { kind: 'set_field'; fieldId: number; fieldName: string; fieldType: string; formula: string }
      | { kind: 'commit' }
      | { kind: 'go_to_layout'; targetLayoutId: number }
      | { kind: 'dialog'; titleFormula?: string; messageFormula?: string; buttonFormulas: string[] }
      | { kind: 'exit'; resultFormula?: string };

    const plan: ValidatedStep[] = [];
    let sawCommit = false;
    let sawDialog = false;
    let contextChanged = false;
    const allPrepared = new Map<string, Prepared>();
    let needsRecord = false;

    const checkFormula = (formula: string, label: string, disallowRecordDeps = false): Prepared => {
      const cached = allPrepared.get(formula);
      const p = cached ?? prepare(snap, formula, layoutOccId);
      if (p.status !== 'supported') {
        throw unsupported('script-formula-unsupported', `${label}: formula is not supported (${p.reason})`);
      }
      // Enforce local-only stored field scope and S3 field readability for every referenced field.
      // Related dependencies, cross-table globals, and unstored calculation/summary dependencies are
      // refused so script evaluation can never bypass related-record visibility or field permissions.
      for (const dep of p.dependencies) {
        if (dep.path.length > 0 || dep.tableId !== tableId || (!dep.global && dep.occurrenceId !== layoutOccId)) {
          throw unsupported('script-related-field-unsupported', `${label}: cross-table or related field references are not supported in C3 script execution`);
        }
        const depField = table.fields.find((f) => f.id === dep.fieldId);
        if (!depField || (depField.kind === 'calculation' && !depField.stored) || depField.kind === 'summary') {
          throw unsupported(
            'script-unstored-calc-dependency',
            `${label}: referencing unstored calculation or summary field "${depField?.name ?? dep.fieldId}" is not supported in C3 script execution`,
          );
        }
        const pol = tablePolicyOf(binding.principal.profile, dep.tableId);
        if (!isFieldReadable(pol, dep.fieldId)) {
          throw denied(`Script formula references inaccessible field ${dep.tableId}.${dep.fieldId}`);
        }
        if (!dep.global) {
          if (disallowRecordDeps) {
            throw unsupported('script-step-after-context-navigation', `${label}: record-dependent formula after context-changing Go to Layout is not supported in C3`);
          }
          needsRecord = true;
        }
      }
      if (!cached) allPrepared.set(formula, p);
      return p;
    };

    for (const st of enabledSteps) {
      if (st.stepId === 76) {
        // Set Field
        if (contextChanged) {
          throw unsupported('script-step-after-context-navigation', 'Set Field after context-changing Go to Layout is not supported in C3');
        }
        if (sawCommit) {
          throw unsupported('script-write-after-commit', 'Set Field after Commit Records/Requests is not supported in C3');
        }
        const params = st.params as {
          field?: { tableOccurrence?: { id?: number }; field?: { id?: number } };
          calculation?: string;
        } | undefined;
        const targetOccId = params?.field?.tableOccurrence?.id;
        const targetFieldId = params?.field?.field?.id;
        if (targetOccId !== layoutOccId || targetFieldId === undefined || typeof params?.calculation !== 'string') {
          throw unsupported('script-set-field-target', 'Set Field must target a local field on the layout occurrence with a calculation');
        }
        const field = table.fields.find((f) => f.id === targetFieldId);
        if (!field || field.kind !== 'normal' || field.global || (field.type !== 'text' && field.type !== 'number')) {
          throw unsupported('script-set-field-type', `Set Field target field ${targetFieldId} is not a supported writable text/number field`);
        }
        checkFormula(params.calculation, `Set Field (${field.name})`, false);
        hasSetField = true;
        needsRecord = true;
        plan.push({ kind: 'set_field', fieldId: field.id, fieldName: field.name, fieldType: field.type, formula: params.calculation });
      } else if (st.stepId === 75) {
        // Commit Records/Requests
        if (sawCommit) {
          throw unsupported('script-multiple-commits', 'At most one Commit Records/Requests step is supported in C3');
        }
        sawCommit = true;
        plan.push({ kind: 'commit' });
      } else if (st.stepId === 6) {
        // Go to Layout
        const params = st.params as { layout?: { id?: number } } | undefined;
        const targetLayoutId = params?.layout?.id;
        const targetLayout = typeof targetLayoutId === 'number' ? layoutsById.get(targetLayoutId) : undefined;
        if (!targetLayout || targetLayout.capability.status !== 'supported') {
          throw unsupported('script-go-to-layout', 'Go to Layout must target an existing supported layout by ID');
        }
        if (targetLayout.occurrenceId !== layoutOccId) {
          contextChanged = true;
        }
        plan.push({ kind: 'go_to_layout', targetLayoutId: targetLayout.id });
      } else if (st.stepId === 87) {
        // Show Custom Dialog
        if (sawDialog) {
          throw unsupported('script-multiple-dialogs', 'At most one Show Custom Dialog step is supported in C3');
        }
        const params = st.params as {
          title?: string;
          message?: string;
          buttons?: string[];
          inputs?: unknown[];
        } | undefined;
        if (params?.inputs && params.inputs.length > 0) {
          throw unsupported('script-dialog-inputs', 'Show Custom Dialog input fields are not supported in C3');
        }
        if (params?.title !== undefined) checkFormula(params.title, 'Show Custom Dialog title', contextChanged);
        if (params?.message !== undefined) checkFormula(params.message, 'Show Custom Dialog message', contextChanged);
        const buttonFormulas = (params?.buttons ?? []).filter((b): b is string => typeof b === 'string');
        for (const bf of buttonFormulas) checkFormula(bf, 'Show Custom Dialog button', contextChanged);
        sawDialog = true;
        plan.push({
          kind: 'dialog',
          ...(params?.title !== undefined ? { titleFormula: params.title } : {}),
          ...(params?.message !== undefined ? { messageFormula: params.message } : {}),
          buttonFormulas,
        });
      } else if (st.stepId === 103) {
        // Exit Script
        const params = st.params as { calculation?: string } | undefined;
        if (params?.calculation !== undefined) checkFormula(params.calculation, 'Exit Script result', contextChanged);
        plan.push({ kind: 'exit', ...(params?.calculation !== undefined ? { resultFormula: params.calculation } : {}) });
        break;
      } else {
        throw unsupported('script-step-unsupported', `Script step "${st.name}" (id ${st.stepId}) is not supported in C3`);
      }
    }

    // Fail-closed early authorization check when the script writes fields (prevents evaluation side-channel and guarantees zero mutation)
    if (hasSetField) {
      if (s.config.readOnly === true || s.host.config(binding.database)?.readOnly === true) {
        throw readOnly();
      }
      const auth = authorizeWritePolicy(snap, binding.principal, 'update', tableId);
      if (auth.effect !== 'allow') {
        throw denied(auth.effect === 'deny' ? 'This account does not have write permission to execute this script' : `Write policy not supported (${auth.reason})`);
      }
    }

    // Load target record if needed and enforce S3 record view visibility
    let workingRecord: NativeRecord | undefined;
    if (recordId !== undefined) {
      const rec = snap.record(tableId, recordId, cancel);
      if (!rec) throw notFound(`Record ${recordId} not found`);
      if (binding.principal.profile.kind === 'custom') {
        const canSee = evaluateRecordAccess(snap, binding.principal, tableId, 'view', rec, cancel);
        if (!canSee.allowed) throw notFound(`Record ${recordId} not found`);
      }
      // Clone record values map so buffered Set Field updates are visible to later steps (e.g. Show Custom Dialog)
      workingRecord = {
        ...rec,
        values: new Map(rec.values),
      };
    } else if (needsRecord) {
      throw invalid('recordId is required to run a script that reads or writes record fields');
    }

    const resolver = resolverFor(snap);
    const evalTime = new Date().toISOString();
    const budget = { rows: 10_000, related: 10_000 };
    const stepsLeft = { left: LIMITS.stepsPerRequest };

    const evalFormula = (formula: string): CalcValue => {
      const prepared = allPrepared.get(formula)!;
      const calcCtx: CalcContext = {
        resolver,
        occurrenceId: layoutOccId,
        tableId: tableId!,
        record: workingRecord,
        host: {
          accountName: binding.principal.canonicalAccount,
          accountPrivilegeSetName: binding.principal.privilegeSetName,
          windowMode: 0,
        },
        evaluationTime: evalTime,
        cancel,
        budget,
        steps: stepsLeft,
        active: new Set(),
        depth: 0,
      };
      try {
        return evaluate(calcCtx, prepared);
      } catch (err) {
        if (err instanceof CalcRefusal) {
          throw unsupported('script-formula-runtime', `Formula evaluation refused (${err.reason})`);
        }
        throw err;
      }
    };

    // Phase 2: Execute validated steps sequentially
    for (const step of plan) {
      if (step.kind === 'set_field') {
        const val = evalFormula(step.formula);
        setValues[String(step.fieldId)] = calcValueToFieldInput(val, step.fieldType, step.fieldName);
        if (workingRecord) {
          workingRecord.values.set(step.fieldId, [calcValueToNative(val, step.fieldType)]);
        }
      } else if (step.kind === 'go_to_layout') {
        navigateLayoutId = step.targetLayoutId;
      } else if (step.kind === 'dialog') {
        const title = step.titleFormula !== undefined ? calcValueToText(evalFormula(step.titleFormula)) : scriptName;
        const message = step.messageFormula !== undefined ? calcValueToText(evalFormula(step.messageFormula)) : '';
        const buttons = step.buttonFormulas.length > 0
          ? step.buttonFormulas.map((bf) => calcValueToText(evalFormula(bf)))
          : ['OK'];
        dialog = { title, message, buttons };
      } else if (step.kind === 'exit') {
        if (step.resultFormula !== undefined) {
          const val = evalFormula(step.resultFormula);
          exitResult = val.t === 'null' ? null : calcValueToText(val);
        } else {
          exitResult = null;
        }
        break;
      }
    }
  } finally {
    lease.release();
  }

  // Phase 3: Commit buffered Set Field mutations atomically through the standard native write pipeline
  if (hasSetField && Object.keys(setValues).length > 0) {
    if (recordId === undefined || tableId === undefined) {
      throw new ClientError(400, 'invalid', 'recordId is required to commit Set Field changes');
    }
    const writeRes = await executeClientWrite(
      s,
      binding,
      'update',
      {
        tableId,
        recordId,
        ...(expectedModId !== undefined ? { expectedModId } : {}),
        ...(body.transactionId !== undefined ? { transactionId: body.transactionId } : {}),
        values: setValues,
      },
      ctx,
      cancel,
      drop,
      recordId,
    );
    return {
      executed: true,
      scriptId,
      scriptName,
      layoutId,
      objectId,
      generation: writeRes.generation,
      recordId: writeRes.recordId,
      modId: writeRes.modId,
      values: writeRes.values,
      replayed: writeRes.replayed,
      ...(navigateLayoutId !== undefined ? { navigateLayoutId } : {}),
      ...(dialog ? { dialog } : {}),
      ...(exitResult !== undefined ? { exitResult } : {}),
    };
  }

  s.logs.audit({
    requestId: ctx.requestId,
    db: ctx.db,
    account: ctx.account,
    stage: 'script-run',
    decision: 'allow',
    reason: `script:${scriptId}`,
    generation,
  });

  return {
    executed: true,
    scriptId,
    scriptName,
    layoutId,
    objectId,
    generation,
    ...(recordId !== undefined ? { recordId } : {}),
    ...(navigateLayoutId !== undefined ? { navigateLayoutId } : {}),
    ...(dialog ? { dialog } : {}),
    ...(exitResult !== undefined ? { exitResult } : {}),
  };
}
