// Wave U2D: per-record evaluation of an object's tooltip, field placeholder and calculated button / button-bar segment
// label formulas. Same permission model as the web viewer address in src/read/service.ts (authorizeFormulaDeps +
// authorizedResolver): every dependency, including those of nested unstored calculations prepared in their own
// context (def.calculation.contextOccurrenceId ?? dep.occurrenceId), must be readable before anything is evaluated.
// A denied, unsupported or refused formula is omitted: neither the value nor the formula text is ever returned.
//
// Reader sources (vendor/fmp12-reader/src/layouts.ts LayoutObject): `tooltip` (object child 3), `placeholder`
// (object child 6), and `label` (button bar segment / popover title calculation at child 2, set only when it is not a
// quoted literal; a literal goes to `text`).
import type { CalcContext, CalcValue } from '../calc/context.ts';
import { prepare, type Prepared } from '../calc/capabilities.ts';
import { CalcRefusal, evaluate } from '../calc/evaluate.ts';
import type { Cancellation, NativeRecord } from '../native/types.ts';
import { ReadError } from './errors.ts';
import type { Budget, Resolver } from './relationships.ts';

export type ObjectExtraFormulaKind = 'tooltip' | 'placeholder' | 'buttonLabel';

export interface ObjectExtras {
  tooltip?: string;
  placeholder?: string;
  buttonLabel?: string;
}

export interface ObjectExtraSource {
  readonly tooltip?: string;
  readonly placeholder?: string;
  readonly buttonLabel?: string;
}

/** Longest evaluated extra, in Unicode code points (longer results end in '…' within the limit). */
export const MAX_EXTRA_TEXT = 2048;

const KINDS: readonly ObjectExtraFormulaKind[] = ['tooltip', 'placeholder', 'buttonLabel'];

export interface EvaluateObjectExtrasOptions {
  resolver: Resolver;
  occurrenceId: number;
  record: NativeRecord | undefined;
  formulas: ObjectExtraSource;
  host: CalcContext['host'];
  evaluationTime: string;
  cancel: Cancellation;
  budget: Budget;
  steps: { left: number };
  /** Script variables keyed lowercase with their `$` / `$$` prefix (CalcContext.variables). */
  variables?: Map<string, CalcValue>;
  isTableAllowed: (tableId: number) => boolean;
  isFieldAllowed: (tableId: number, fieldId: number) => boolean;
  /** The custom privilege set's record view predicate, when one applies. */
  isRecordAllowed?: (tableId: number, rec: NativeRecord) => boolean;
}

/** Thrown inside the dependency walk; never escapes this module. */
class Blocked extends Error {}

function truncate(s: string): string {
  const cps = Array.from(s);
  return cps.length > MAX_EXTRA_TEXT ? cps.slice(0, MAX_EXTRA_TEXT - 1).join('') + '…' : s;
}

function text(v: CalcValue): string {
  switch (v.t) {
    case 'null': return '';
    case 'unparsed': throw new CalcRefusal('undecodable-stored-text');
    default: return v.v;
  }
}

/** Tables on the relationship path from `fromOcc` to `toOcc`, plus the target's table (service.ts authorizeReach). */
function reachTables(resolver: Resolver, fromOcc: number, toOcc: number): Set<number> {
  const tables = new Set<number>([resolver.tableOf(toOcc)]);
  const path = fromOcc === toOcc ? [] : resolver.path(fromOcc, toOcc);
  for (const id of path) {
    const rel = resolver.relationships.get(id);
    if (!rel) throw new Blocked();
    tables.add(resolver.tableOf(rel.left));
    tables.add(resolver.tableOf(rel.right));
  }
  return tables;
}

/** Throws Blocked when any dependency (recursively through unstored calculations) is not readable or not supported. */
function authorizeDeps(o: EvaluateObjectExtrasOptions, prep: Prepared, contextOcc: number, seen: Set<string>): void {
  const snapshot = o.resolver.snapshot;
  for (const dep of prep.dependencies) {
    if (!dep.global && dep.occurrenceId !== contextOcc) {
      for (const t of reachTables(o.resolver, contextOcc, dep.occurrenceId)) if (!o.isTableAllowed(t)) throw new Blocked();
    } else if (!o.isTableAllowed(dep.tableId)) {
      throw new Blocked();
    }
    if (!o.isFieldAllowed(dep.tableId, dep.fieldId)) throw new Blocked();
    const f = o.resolver.field(dep.tableId, dep.fieldId);
    if (f?.kind === 'calculation' && !f.stored && !f.global) {
      const def = snapshot.fieldDefinitions().get(dep.tableId)?.get(dep.fieldId);
      // An unstored calculation whose definition is not available cannot be inspected: fail closed.
      if (!def?.calculation?.text) throw new Blocked();
      const subOcc = def.calculation.contextOccurrenceId ?? dep.occurrenceId;
      const k = `${subOcc}:${dep.tableId}:${dep.fieldId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      // Nested calculations are evaluated with the ordinary allowlist (evaluateField), so they are prepared that way.
      const sub = prepare(snapshot, def.calculation.text, subOcc);
      if (sub.status !== 'supported') throw new Blocked();
      authorizeDeps(o, sub, subOcc, seen);
    }
  }
}

/** The resolver with related records filtered by the record view predicate (service.ts authorizedResolver). */
function filteredResolver(base: Resolver, canView: ((tableId: number, rec: NativeRecord) => boolean) | undefined): Resolver {
  if (!canView) return base;
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'related') {
        return (fromOcc: number, rec: NativeRecord, toOcc: number, cancel: Cancellation, budget: Budget, path?: number[]) => {
          const toTable = target.tableOf(toOcc);
          return target.related(fromOcc, rec, toOcc, cancel, budget, path).filter((r) => canView(toTable, r));
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

function evaluateOne(o: EvaluateObjectExtrasOptions, formula: string, resolver: Resolver, tableId: number): string | undefined {
  try {
    const prep = prepare(o.resolver.snapshot, formula, o.occurrenceId, { scriptMode: true });
    if (prep.status !== 'supported') return undefined;
    authorizeDeps(o, prep, o.occurrenceId, new Set());
    const ctx: CalcContext = {
      resolver, occurrenceId: o.occurrenceId, tableId, record: o.record, host: o.host,
      evaluationTime: o.evaluationTime, cancel: o.cancel, budget: o.budget, steps: o.steps, active: new Set(), depth: 0,
      ...(o.variables ? { variables: o.variables } : {}),
    };
    return truncate(text(evaluate(ctx, prep)));
  } catch (e) {
    // Denied, unsupported (501), refused or resource-limited: omit. Cancellation and programming errors propagate.
    if (e instanceof Blocked || e instanceof CalcRefusal || e instanceof ReadError) return undefined;
    throw e;
  }
}

/**
 * Evaluates the object's tooltip / placeholder / buttonLabel formulas for one record in `occurrenceId`. Each extra
 * is present only when its formula exists, every dependency is readable and evaluation succeeds.
 */
export function evaluateObjectExtras(opts: EvaluateObjectExtrasOptions): ObjectExtras {
  const out: ObjectExtras = {};
  if (!KINDS.some((k) => opts.formulas[k] !== undefined)) return out;
  let tableId: number;
  try {
    tableId = opts.resolver.tableOf(opts.occurrenceId);
  } catch (e) {
    if (e instanceof ReadError) return out;
    throw e;
  }
  // The context record itself must be viewable; otherwise nothing about it is evaluated.
  if (opts.record && opts.isRecordAllowed && !opts.isRecordAllowed(tableId, opts.record)) return out;
  const resolver = filteredResolver(opts.resolver, opts.isRecordAllowed);
  for (const k of KINDS) {
    const formula = opts.formulas[k];
    if (formula === undefined || formula === '') continue;
    const v = evaluateOne(opts, formula, resolver, tableId);
    if (v !== undefined) out[k] = v;
  }
  return out;
}
