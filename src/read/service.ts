// Read service for the client JSON API and MCP (CP2; CLIENT-PLAN §3 and §5). Loaded by src/client-api/read-adapter.ts
// through `createReadService(host)`. Every operation:
//   1. re-admits the principal for presentation data (src/auth/presentation-policy.ts, raw privilege bytes);
//   2. authorizes every dependency (tables on find/sort/binding/portal paths) before reading it;
//   3. works on the full found set of one snapshot generation, then pages;
//   4. returns typed cells: {status:'value', type, value, display} or an explicit hidden / concealed / unsupported /
//      denied / error state. Nothing is coerced through JS Number and nothing failed is shown as empty.
// Views are ephemeral and never write the file. Design inspection is served by src/read/inspect.ts.
import type { Host } from '../native/host.ts';
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';
import { cancellation as newCancellation, type Cancellation, type CatalogField, type NativeRecord, type NativeValue } from '../native/types.ts';
import { parseContainerBlobId } from '../native/media.ts';
import type { ObjectPresentation, PortalDescriptor, RenderModel, RenderObject, ThemePresentation } from '../native/presentation-types.ts';
import { objectPresentation, type RuleOutcome } from '../calc/presentation.ts';
import { fieldCapability } from '../native/layouts.ts';
import type { Principal } from '../auth/accounts.ts';
import { authorize } from '../auth/authorize.ts';
import { isFieldReadable, makeRecordViewFilter, tablePolicyOf } from '../auth/record-policy.ts';
import { listLayouts, presentationAccess, renderModel, valueListFor, type PresentationAccess } from '../auth/presentation-policy.ts';
import { CalcRefusal, evaluateField, evaluateText, truthy } from '../calc/evaluate.ts';
import { prepare } from '../calc/capabilities.ts';
import { summarize, summarizeGroup, summarizeRunning } from '../calc/summary.ts';
import { evaluateChartData } from '../native/charts.ts';
import { exportResponseHeaders, formatExportTable, MAX_EXPORT_COLS, MAX_EXPORT_ROWS, type ExportColumn, type ExportFormat } from './export-records.ts';
import { applyMultiFind, multiFindCriteria, omitRecordIds, parseMultiFind, showOmittedOnly } from './multi-find.ts';
import { display, displayTemporal } from '../calc/format.ts';
import type { CalcContext } from '../calc/context.ts';
import { LIMITS } from '../calc/context.ts';
import { denied, invalid, notFound, ReadError, unsupported } from './errors.ts';
import { resolverFor, type Budget, type Resolver } from './relationships.ts';
import { currentTablePortalRows, evaluatePortalFilter, portalCreateInfo } from './portal-filter.ts';
import { evaluateObjectExtras, type ObjectExtras } from './object-formulas.ts';
import { entries } from './value-lists.ts';
import {
  assertResolvable, buildQuickFindGroup, clearViewFilters, criteria, filterByRecordIds, matches, newBudget,
  parseFind, parseSort, sortRecords, validateCriterion, ViewStore, VIEW_LIMITS,
  type FindGroup, type SortKey, type View,
} from './views.ts';
import type { FmsRemoteRuntimeConfig } from '../fms-wire/remote-runtime.ts';
import { buildDataApiFindQuery, convertRemoteRecordsToNative, remoteFetchPage } from '../fms-wire/remote-read.ts';

/** Matches src/client-api/read-adapter.ts ReadRequestContext. */
export interface ReadRequestContext {
  snapshot: Snapshot;
  principal: Principal;
  requestId: string;
  cancellation: Cancellation;
  scope: string;
  remoteRuntime?: FmsRemoteRuntimeConfig;
}

/**
 * A stored container blob reference. Emitted only after table, relationship-path, record-predicate and field-level
 * authorization; the image bytes are served by the container endpoint, which re-checks authorizeContainerRead.
 */
export interface ContainerRef {
  kind: 'container';
  tableId: number;
  /** Record holding the value; for a global container field, the context record the cell was rendered for. */
  recordId: number;
  fieldId: number;
  blobId: number;
  /** 1-based repetition. */
  repetition: number;
  global?: true;
  /** Optional container payload metadata when already readable on the snapshot (never leaks unauthorized fields). */
  filename?: string;
  mime?: string;
  payloadKind?: 'image' | 'pdf' | 'file';
}

export type Cell =
  | { status: 'value'; type: string; value: string | null; display: string; repetitions?: Cell[]; notice?: string }
  | { status: 'value'; type: 'container'; value: ContainerRef; display: string; repetitions?: Cell[] }
  | { status: 'hidden' }
  | { status: 'concealed' }
  | { status: 'unsupported'; reason: string }
  | { status: 'denied'; reason: string }
  | { status: 'error'; reason: string };

export interface RecordOut {
  recordId: number;
  /** Native record modification counter (ROWMODID, 0 when absent) for optimistic concurrency on edits/deletes. */
  modId: number;
  /** objectId -> cell, for field objects outside portals. */
  cells: Record<string, Cell>;
  /** Objects hidden for this record (their payload is suppressed). */
  hidden: number[];
  /** C1b B3: occurrence the record belongs to (layout occurrence, or the portal's for portal rows). */
  occurrenceId?: number;
  /**
   * C1b B3: evaluated presentation of every object with a hide condition or conditional rules, bound to this
   * response's generation and view revision, this record and occurrence. Objects absent here use their static
   * render-model style and are visible unless an ancestor is hidden.
   */
  presentation?: ObjectPresentation[];
  /** Wave U2D: permission-checked evaluated tooltip, placeholder, and calculated buttonLabel per visible object id. */
  extras?: Record<string, ObjectExtras>;
}

interface Env {
  ctx: ReadRequestContext;
  access: PresentationAccess;
  resolver: Resolver;
  model: RenderModel;
  budget: Budget;
  steps: { left: number };
  host: CalcContext['host'];
  found?: NativeRecord[];
  summaries: Map<string, { value?: NativeValue; refusal?: Cell }>;
  /** C1b B2: 1-based position of each record in the view's complete sorted found set (Get ( RecordNumber )). */
  positions?: Map<number, number>;
  /** C1b B2: one frozen evaluation time per request. */
  evaluationTime: string;
}

const VIEW_KEYS = new Set(['layoutId', 'find', 'quickFind', 'sort', 'pageSize']);
const CHANGE_KEYS = new Set(['find', 'multiFind', 'omitRecordId', 'showOmitted', 'quickFind', 'showAll', 'sort', 'currentRecordId', 'pageSize']);

function admit(ctx: ReadRequestContext): PresentationAccess {
  const r = presentationAccess(ctx.snapshot, ctx.principal);
  if (r.ok) return r.access;
  if (r.status === 410) throw new ReadError(410, 'stale-generation', 'The file changed since you signed in; sign in again');
  throw denied('Layouts are not available to this account');
}

function model(ctx: ReadRequestContext, access: PresentationAccess, layoutId: number): RenderModel {
  const r = renderModel(ctx.snapshot, access, layoutId, ctx.cancellation);
  if (!r.ok) throw r.status === 404 ? notFound('No such layout') : denied('This layout is not available to this account');
  if (r.model.capability.status === 'denied') throw denied('This layout is not available to this account');
  if (r.model.capability.status !== 'supported' || r.model.occurrenceId === undefined || r.model.tableId === undefined) throw unsupported('layout', `layout ${layoutId} cannot be browsed (${'reason' in r.model.capability ? r.model.capability.reason : 'no occurrence'})`);
  return r.model;
}

function envFor(ctx: ReadRequestContext, access: PresentationAccess, m: RenderModel): Env {
  const set = ctx.snapshot.security().privilegeSets?.child(ctx.principal.privilegeSetId);
  return {
    ctx, access, model: m, resolver: resolverFor(ctx.snapshot, ctx.scope), budget: newBudget(), steps: { left: LIMITS.stepsPerRequest },
    host: { accountPrivilegeSetName: set?.name ?? '', windowMode: 0 }, summaries: new Map(), evaluationTime: new Date().toISOString(),
  };
}

/** Collect searchable layout fields in display order for Quick Find (respecting field readability). */
function searchableFieldsFor(env: Env, m: RenderModel, localOnly = false): Array<{ occurrenceId: number; fieldId: number; type: string }> {
  const seen = new Set<string>();
  const out: Array<{ occurrenceId: number; fieldId: number; type: string }> = [];
  const walk = (objs: readonly RenderObject[]) => {
    for (const o of objs) {
      if (o.kind === 'field' && o.binding && o.binding.capability.status === 'supported' && !o.concealed) {
        const occ = o.binding.occurrenceId;
        if (localOnly && occ !== m.occurrenceId) continue;
        const fid = o.binding.fieldId;
        const key = `${occ}:${fid}`;
        if (!seen.has(key)) {
          const table = env.resolver.occurrenceTable.get(occ);
          const f = table !== undefined ? env.resolver.field(table, fid) : undefined;
          if (
            table !== undefined && f && !f.global && f.type !== 'container' && f.type !== 'unknown' &&
            f.kind !== 'summary' && !(f.kind === 'calculation' && !f.stored) &&
            isFieldReadable(tablePolicyOf(env.ctx.principal.profile, table), fid)
          ) {
            seen.add(key);
            out.push({ occurrenceId: occ, fieldId: fid, type: f.type });
          }
        }
      }
      if (o.children?.length && o.kind !== 'portal') walk(o.children);
    }
  };
  walk(m.objects);
  return out;
}

function combineFind(env: Env, m: RenderModel, find: FindGroup | undefined, quickFind: string | undefined, localOnly = false): FindGroup | undefined {
  const qf = quickFind !== undefined && quickFind.trim() !== ''
    ? buildQuickFindGroup(quickFind, searchableFieldsFor(env, m, localOnly))
    : undefined;
  return qf && find ? { and: [find, qf] } : qf ?? find;
}

/** C1b B2: bind the view's found set to the request (positions for Get ( RecordNumber ) / Get ( FoundCount )). */
function bindView(env: Env, view: View): void {
  env.positions = new Map(view.foundIds.map((id, i) => [id, i + 1]));
}

function calcCtx(env: Env, occurrenceId: number, rec: NativeRecord | undefined): CalcContext {
  // View state only for a found-set record evaluated in the layout's own occurrence (not portal rows or related
  // records); otherwise Get ( RecordNumber / FoundCount ) is refused per cell.
  const position = rec && occurrenceId === env.model.occurrenceId ? env.positions?.get(rec.id) : undefined;
  return {
    resolver: env.resolver, occurrenceId, tableId: env.resolver.tableOf(occurrenceId), record: rec, host: env.host,
    ...(position !== undefined ? { view: { recordNumber: position, foundCount: env.positions!.size } } : {}),
    evaluationTime: env.evaluationTime, cancel: env.ctx.cancellation, budget: env.budget, steps: env.steps, active: new Set(), depth: 0,
  };
}

/** Authorize record reads of a field's table and every table on the path from `fromOcc`. */
function authorizeReach(env: Env, fromOcc: number, toOcc: number): number[] {
  const path = fromOcc === toOcc ? [] : env.resolver.path(fromOcc, toOcc);
  const tables = new Set<number>([env.resolver.tableOf(toOcc)]);
  for (const id of path) {
    const rel = env.resolver.relationships.get(id)!;
    tables.add(env.resolver.tableOf(rel.left));
    tables.add(env.resolver.tableOf(rel.right));
  }
  for (const t of tables) {
    const d = authorize(env.ctx.principal, 'read', { database: env.ctx.snapshot.database, tableId: t }, env.ctx.snapshot);
    if (d.effect !== 'allow') throw denied('A field in this request is not available to this account');
  }
  return path;
}

function checkQueryField(env: Env, occurrenceId: number, fieldId: number, what: 'find' | 'sort'): void {
  assertResolvable(env.resolver, occurrenceId, fieldId);
  const table = env.resolver.tableOf(occurrenceId);
  const f = env.resolver.field(table, fieldId)!;
  const cap = fieldCapability(f);
  if (cap.status !== 'supported') throw unsupported(what, `${what} on ${f.name} is not supported (${'reason' in cap ? cap.reason : ''})`);
  if (!f.global) authorizeReach(env, env.model.occurrenceId!, occurrenceId);
  else authorizeReach(env, occurrenceId, occurrenceId);
  if (!isFieldReadable(tablePolicyOf(env.ctx.principal.profile, table), fieldId)) {
    throw denied('A field in this request is not available to this account');
  }
}

function reachValues(env: Env, rec: NativeRecord, occ: number, fieldId: number): { table: number; values: NativeValue[][] } {
  const table = env.resolver.tableOf(occ);
  const f = env.resolver.field(table, fieldId);
  if (f?.global || occ === env.model.occurrenceId) return { table, values: [env.resolver.values(table, fieldId, f?.global ? undefined : rec)] };
  const canView = makeRecordViewFilter(env.ctx.snapshot, env.ctx.principal, env.ctx.cancellation);
  const recs = env.resolver.related(env.model.occurrenceId!, rec, occ, env.ctx.cancellation, env.budget).filter((r) => !canView || canView(table, r));
  return { table, values: recs.map((r) => env.resolver.values(table, fieldId, r)) };
}

function computeFound(
  env: Env,
  find: FindGroup | undefined,
  sort: SortKey[],
  restrictRecordIds?: readonly number[],
): { found: NativeRecord[]; total: number } {
  // The whole tree is bound and validated before any record is read, so short-circuiting can never skip an invalid
  // criterion (review CP2-6).
  for (const c of criteria(find)) {
    checkQueryField(env, c.occurrenceId, c.fieldId, 'find');
    validateCriterion(c, env.resolver.field(env.resolver.tableOf(c.occurrenceId), c.fieldId)!.type);
  }
  for (const k of sort) checkQueryField(env, k.occurrenceId, k.fieldId, 'sort');
  const canView = makeRecordViewFilter(env.ctx.snapshot, env.ctx.principal, env.ctx.cancellation);
  const rawAll = env.resolver.records(env.model.tableId!, env.ctx.cancellation);
  const all = canView ? rawAll.filter((r) => canView(env.model.tableId!, r)) : rawAll;
  const baseSet = restrictRecordIds ? all.filter((r) => restrictRecordIds.includes(r.id)) : all;
  const access = { reach: (r: NativeRecord, o: number, f: number) => reachValues(env, r, o, f) };
  let found = find ? baseSet.filter((r) => { env.ctx.cancellation.check(); return matches(find, r, access); }) : baseSet;
  found = sortRecords(found, sort, (r, k) => {
    const rv = reachValues(env, r, k.occurrenceId, k.fieldId);
    return { table: rv.table, value: rv.values[0]?.[0] ?? { t: 'null' } };
  }, env.ctx.cancellation);
  if (restrictRecordIds && !sort.length) {
    const allowed = new Set(found.map((r) => r.id));
    const orderedIds = filterByRecordIds(restrictRecordIds, allowed);
    const byId = new Map(found.map((r) => [r.id, r]));
    found = orderedIds.map((id) => byId.get(id)!).filter(Boolean);
  }
  return { found, total: all.length };
}

// ---- cells ----

/** `asEntered`: the stored text, shown for numbers when the object has no number format (FileMaker "as entered"). */
function cellOf(v: NativeValue, obj: RenderObject, asEntered?: string, order = 'MDY'): Cell {
  if (v.t === 'unparsed') {
    // Stored text that is not a value of the field's type (e.g. "AL" in a number field): shown as stored, typed as
    // stored text with a capability notice; no number is invented (C1a-fix1).
    if (v.type === 'number') return { status: 'value', type: 'stored-text', value: v.raw, display: asEntered ?? v.raw, notice: 'number-field-holds-text' };
    return { status: 'error', reason: 'undecodable-stored-text' };
  }
  const d = display(v, obj.format?.number);
  if (!d) return { status: 'unsupported', reason: 'display-format-not-supported' };
  let shown = v.t === 'number' && !obj.format?.number && asEntered !== undefined ? asEntered : d.display;
  if (v.t === 'date' || v.t === 'time' || v.t === 'timestamp') {
    // Object date/time format, else the file's stored system format (CP2-fix1; see src/calc/format.ts).
    const t = displayTemporal(v, asEntered, obj.format, order);
    if (t === undefined) return { status: 'unsupported', reason: asEntered === undefined ? 'temporal-display-source-unavailable' : 'date-time-format-not-supported' };
    shown = t;
  }
  return { status: 'value', type: v.t, value: v.t === 'null' ? null : v.v, display: shown };
}

function guard(fn: () => Cell): Cell {
  try {
    return fn();
  } catch (e) {
    if (e instanceof CalcRefusal) return { status: 'unsupported', reason: e.reason };
    if (e instanceof ReadError && e.status === 501) return { status: e.code.includes('undecodable') ? 'error' : 'unsupported', reason: e.code.replace(/^unsupported:/, '') } as Cell;
    if (e instanceof ReadError && e.status === 403) return { status: 'denied', reason: 'dependency-denied' };
    throw e;
  }
}

function fieldCell(env: Env, obj: RenderObject, contextOcc: number, rec: NativeRecord): Cell {
  const b = obj.binding!;
  if (b.capability.status === 'denied') return { status: 'denied', reason: b.capability.reason };
  if (obj.concealed) return { status: 'concealed' };
  const table = env.resolver.tableOf(b.occurrenceId);
  if (!isFieldReadable(tablePolicyOf(env.ctx.principal.profile, table), b.fieldId)) {
    return { status: 'denied', reason: 'field-no-access' };
  }
  const f = env.resolver.field(table, b.fieldId);
  if (!f) return { status: 'unsupported', reason: 'field-missing' };
  // Layout bindings mark container fields 'container-field' (src/native/layouts.ts fieldCapability);
  // table, path and field-level authorization already passed above; a relationship-path refusal keeps its own reason.
  if (f.type === 'container' && (b.capability.status === 'supported' || b.capability.reason === 'container-field')) {
    return guard(() => containerCell(env, b, f, table, contextOcc, rec));
  }
  if (b.capability.status !== 'supported') return { status: 'unsupported', reason: b.capability.reason };
  return guard(() => {
    if (f.kind === 'summary') {
      if (b.occurrenceId !== env.model.occurrenceId || !env.found) return { status: 'unsupported', reason: 'summary-outside-found-set-context' };
      const def = env.ctx.snapshot.fieldDefinitions().get(table)?.get(f.id)?.summary;
      if (!def) return { status: 'unsupported', reason: 'summary-definition-missing' };
      const inGrand = env.model.parts.some(
        (p) => (p.kind === 'leading-grand-summary' || p.kind === 'trailing-grand-summary') && obj.bounds.top >= p.top && obj.bounds.top < p.top + p.height,
      );
      if (inGrand) {
        return cellOf(
          summarizeGroup(env.resolver, table, { type: def.type, fieldId: def.fieldId, running: false }, env.found, env.found),
          obj,
          undefined,
          env.ctx.snapshot.catalog().dateOrder,
        );
      }
      if (def.running || def.restartFieldId) {
        const idx = (env.positions?.get(rec.id) ?? 1) - 1;
        return cellOf(summarizeRunning(env.resolver, table, def, env.found, idx), obj, undefined, env.ctx.snapshot.catalog().dateOrder);
      }
      // The typed aggregate (or its refusal) is cached per field; each control applies its own format (CP2-7).
      const key = `${table}:${f.id}`;
      let s = env.summaries.get(key);
      if (!s) {
        try {
          s = { value: summarize(env.resolver, table, def, env.found!) };
        } catch (e) {
          s = { refusal: guard(() => { throw e; }) };
        }
        env.summaries.set(key, s);
      }
      return s.refusal ?? cellOf(s.value!, obj, undefined, env.ctx.snapshot.catalog().dateOrder);
    }
    const canView = makeRecordViewFilter(env.ctx.snapshot, env.ctx.principal, env.ctx.cancellation);
    const targets = f.global ? [undefined] : b.occurrenceId === contextOcc ? [rec] : env.resolver.related(contextOcc, rec, b.occurrenceId, env.ctx.cancellation, env.budget, b.path).filter((r) => !canView || canView(table, r));
    const target = targets[0];
    if (!f.global && !target) return { status: 'value', type: 'null', value: null, display: '' };
    const valuesFor = (r: NativeRecord | undefined): NativeValue[] => {
      if (f.kind === 'calculation' && !f.stored && !f.global) return [evaluateField(calcCtx(env, b.occurrenceId, r), b.occurrenceId, table, f.id, r!)];
      return env.resolver.values(table, f.id, r);
    };
    const vals = valuesFor(target);
    const stored = f.kind === 'normal' || (f.kind === 'calculation' && f.stored) ? env.resolver.storedText(table, f.id, target) : undefined;
    const at = (i: number) => cellOf(vals[i] ?? { t: 'null' }, obj, stored?.[i], env.ctx.snapshot.catalog().dateOrder);
    if (b.repetitions <= 1) return at(b.repetition - 1);
    const reps = Array.from({ length: b.repetitions }, (_, i) => at(b.repetition - 1 + i));
    const first = reps[0];
    return first.status === 'value' ? { ...first, repetitions: reps } : first;
  });
}

/** Container cells: typed blob references only, never bytes or file names. */
function containerCell(env: Env, b: NonNullable<RenderObject['binding']>, f: CatalogField, table: number, contextOcc: number, rec: NativeRecord): Cell {
  if (f.kind === 'calculation' && !f.stored && !f.global) return { status: 'unsupported', reason: 'container-calculation' };
  const canView = makeRecordViewFilter(env.ctx.snapshot, env.ctx.principal, env.ctx.cancellation);
  const target = f.global ? undefined : b.occurrenceId === contextOcc ? rec : env.resolver.related(contextOcc, rec, b.occurrenceId, env.ctx.cancellation, env.budget, b.path).filter((r) => !canView || canView(table, r))[0];
  if (!f.global && !target) return { status: 'value', type: 'null', value: null, display: '' };
  const vals = env.resolver.values(table, f.id, target);
  const at = (i: number): Cell => {
    const v: NativeValue = vals[i] ?? { t: 'null' };
    if (v.t === 'null') return { status: 'value', type: 'null', value: null, display: '' };
    const blobId = parseContainerBlobId(v);
    if (blobId === undefined) return { status: 'unsupported', reason: 'container-reference-undecoded' };
    const meta = env.ctx.snapshot.readContainerPayload?.(table, blobId);
    const ref: ContainerRef = {
      kind: 'container', tableId: table, recordId: target?.id ?? rec.id, fieldId: f.id, blobId, repetition: i + 1,
      ...(f.global ? { global: true as const } : {}),
      ...(meta ? { filename: meta.filename, mime: meta.mime, payloadKind: meta.kind } : {}),
    };
    return { status: 'value', type: 'container', value: ref, display: meta?.filename ?? '' };
  };
  if (b.repetitions <= 1) return at(b.repetition - 1);
  const reps = Array.from({ length: b.repetitions }, (_, i) => at(b.repetition - 1 + i));
  const first = reps[0];
  return first.status === 'value' ? { ...first, repetitions: reps } : first;
}

export type ContainerReadDecision =
  | { ok: true; tableId: number; recordId: number; fieldId: number; blobId: number; repetition: number }
  | { ok: false; status: 403 | 404; reason: string };

/**
 * Authorizes GET /databases/:dbId/tables/:tableId/records/:recordId/fields/:fieldId/container, applying the
 * record service's policy: table read authorization, field-level access (no-access), and the custom privilege set's
 * record view predicate. Call after presentation admission (presentationAccess); on remote snapshots the table's
 * records must be materialized first (prepareTable). Denials never carry a blob id or file name.
 */
export function authorizeContainerRead(
  snapshot: Snapshot,
  access: PresentationAccess,
  tableId: number,
  recordId: number,
  fieldId: number,
  options: { repetition?: number; cancellation?: Cancellation } = {},
): ContainerReadDecision {
  const principal = access.principal;
  const cancel = options.cancellation ?? newCancellation(10_000);
  const repetition = options.repetition ?? 1;
  if (![tableId, recordId, fieldId, repetition].every((n) => Number.isSafeInteger(n) && n > 0)) return { ok: false, status: 404, reason: 'not-found' };
  if (authorize(principal, 'read', { database: snapshot.database, tableId }, snapshot).effect !== 'allow') return { ok: false, status: 403, reason: 'table-denied' };
  const table = snapshot.catalog().tables.find((t) => t.id === tableId);
  const f = table?.fields.find((x) => x.id === fieldId);
  if (!table || !f || f.type !== 'container') return { ok: false, status: 404, reason: 'no-container-field' };
  if (!isFieldReadable(tablePolicyOf(principal.profile, tableId), fieldId)) return { ok: false, status: 403, reason: 'field-no-access' };
  if (f.kind === 'calculation' && !f.stored && !f.global) return { ok: false, status: 404, reason: 'container-calculation' };
  if (repetition > f.repetitions) return { ok: false, status: 404, reason: 'no-such-repetition' };
  const resolver = resolverFor(snapshot);
  let rec: NativeRecord | undefined;
  if (!f.global) {
    rec = resolver.record(tableId, recordId, cancel);
    if (!rec) return { ok: false, status: 404, reason: 'no-such-record' };
    const canView = makeRecordViewFilter(snapshot, principal, cancel);
    if (canView && !canView(tableId, rec)) return { ok: false, status: 403, reason: 'record-denied' };
  }
  let values: NativeValue[];
  try {
    values = resolver.values(tableId, fieldId, f.global ? undefined : rec);
  } catch (e) {
    if (e instanceof ReadError) return { ok: false, status: 404, reason: 'container-unavailable' };
    throw e;
  }
  const blobId = parseContainerBlobId(values[repetition - 1]);
  if (blobId === undefined) return { ok: false, status: 404, reason: 'container-empty' };
  return { ok: true, tableId, recordId, fieldId, blobId, repetition };
}

function isHidden(env: Env, obj: RenderObject, contextOcc: number, rec: NativeRecord, formula: string | undefined): boolean | Cell {
  switch (obj.hide.kind) {
    case 'none': return false;
    case 'constant': return obj.hide.hidden;
    case 'undecoded': return true;
    case 'formula': {
      if (!formula) return true;
      try {
        return truthy(evaluateText(calcCtx(env, contextOcc, rec), formula));
      } catch (e) {
        if (e instanceof CalcRefusal || (e instanceof ReadError && e.status === 501)) return true; // fail closed: suppress
        throw e;
      }
    }
  }
}

/** C1b B3: visible / hidden (condition true) / suppressed (condition undecidable: unknown form or refused formula). */
function hideState(env: Env, obj: RenderObject, contextOcc: number, rec: NativeRecord, formula: string | undefined): ObjectPresentation['visibility'] {
  switch (obj.hide.kind) {
    case 'none': return 'visible';
    case 'constant': return obj.hide.hidden ? 'hidden' : 'visible';
    case 'undecoded': return 'suppressed';
    case 'formula': {
      if (!formula) return 'suppressed';
      try {
        return truthy(evaluateText(calcCtx(env, contextOcc, rec), formula)) ? 'hidden' : 'visible';
      } catch (e) {
        if (e instanceof CalcRefusal || (e instanceof ReadError && e.status === 501)) return 'suppressed';
        throw e;
      }
    }
  }
}

function ruleOutcome(env: Env, contextOcc: number, rec: NativeRecord, formula: string): RuleOutcome {
  try {
    return { kind: 'value', truthy: truthy(evaluateText(calcCtx(env, contextOcc, rec), formula)) };
  } catch (e) {
    if (e instanceof CalcRefusal) return { kind: 'unsupported', reason: e.reason };
    if (e instanceof ReadError && e.status === 501) return { kind: 'error', reason: e.code.replace(/^unsupported:/, '') };
    throw e;
  }
}

function authorizedResolver(env: Env): Resolver {
  const canView = makeRecordViewFilter(env.ctx.snapshot, env.ctx.principal, env.ctx.cancellation);
  const base = env.resolver;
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

function authorizeFormulaDeps(env: Env, text: string, contextOcc: number, seen = new Set<string>()): Cell | undefined {
  const prep = prepare(env.ctx.snapshot, text, contextOcc);
  if (prep.status !== 'supported') return { status: 'unsupported', reason: prep.reason };
  for (const dep of prep.dependencies) {
    if (!dep.global && dep.occurrenceId !== contextOcc) {
      authorizeReach(env, contextOcc, dep.occurrenceId);
    } else {
      const d = authorize(env.ctx.principal, 'read', { database: env.ctx.snapshot.database, tableId: dep.tableId }, env.ctx.snapshot);
      if (d.effect !== 'allow') return { status: 'denied', reason: 'dependency-denied' };
    }
    if (!isFieldReadable(tablePolicyOf(env.ctx.principal.profile, dep.tableId), dep.fieldId)) {
      return { status: 'denied', reason: 'field-no-access' };
    }
    const f = env.resolver.field(dep.tableId, dep.fieldId);
    if (f?.kind === 'calculation' && !f.stored && !f.global) {
      const def = env.ctx.snapshot.fieldDefinitions().get(dep.tableId)?.get(dep.fieldId);
      if (def?.calculation?.text) {
        const subOcc = def.calculation.contextOccurrenceId ?? dep.occurrenceId;
        const k = `${subOcc}:${dep.tableId}:${dep.fieldId}`;
        if (!seen.has(k)) {
          seen.add(k);
          const sub = authorizeFormulaDeps(env, def.calculation.text, subOcc, seen);
          if (sub) return sub;
        }
      }
    }
  }
  return undefined;
}

function recordOut(env: Env, objects: RenderObject[], contextOcc: number, rec: NativeRecord): RecordOut {
  const design = env.ctx.snapshot.presentation(env.ctx.cancellation).design(env.model.layoutId, env.ctx.cancellation);
  const formulas = design?.formulas;
  const out: RecordOut = { recordId: rec.id, modId: rec.modId ?? 0, occurrenceId: contextOcc, cells: {}, hidden: [] };
  const presentation: ObjectPresentation[] = [];
  const extras: Record<string, ObjectExtras> = {};
  const isTableAllowed = (tid: number) => authorize(env.ctx.principal, 'read', { database: env.ctx.snapshot.database, tableId: tid }, env.ctx.snapshot).effect === 'allow';
  const isFieldAllowed = (tid: number, fid: number) => isFieldReadable(tablePolicyOf(env.ctx.principal.profile, tid), fid);
  const isRecordAllowed = makeRecordViewFilter(env.ctx.snapshot, env.ctx.principal, env.ctx.cancellation);
  const visit = (o: RenderObject, hiddenAbove: boolean) => {
    const own: ObjectPresentation['visibility'] = hiddenAbove ? 'hidden' : hideState(env, o, contextOcc, rec, formulas?.get(o.id)?.hide);
    const hidden = own !== 'visible';
    const cond = design?.conditions?.get(o.id);
    if (o.hide.kind !== 'none' || cond || (hiddenAbove && (o.hide.kind !== 'none' || cond))) presentation.push(objectPresentation(o, own, cond, (f) => ruleOutcome(env, contextOcc, rec, f)));
    if (hidden) out.hidden.push(o.id);
    if (o.binding) out.cells[o.id] = hidden ? { status: 'hidden' } : fieldCell(env, o, contextOcc, rec);
    if (!hidden && o.merges?.length) {
      for (let i = 0; i < o.merges.length; i++) {
        const m = o.merges[i];
        if (m.binding) out.cells[`m:${o.id}:${i}`] = fieldCell(env, { ...o, binding: m.binding }, contextOcc, rec);
      }
    }
    if (!hidden && o.web?.dynamic) {
      const wf = formulas?.get(o.id)?.webUrl;
      if (wf) {
        out.cells[`web:${o.id}`] = guard(() => {
          const blocked = authorizeFormulaDeps(env, wf, contextOcc);
          if (blocked) return blocked;
          const webCtx: CalcContext = { ...calcCtx(env, contextOcc, rec), resolver: authorizedResolver(env) };
          const val = evaluateText(webCtx, wf);
          return cellOf(val, o, undefined, env.ctx.snapshot.catalog().dateOrder);
        });
      }
    }
    if (!hidden) {
      const of = formulas?.get(o.id);
      if (of && (of.tooltip || of.placeholder || of.buttonLabel)) {
        const ex = evaluateObjectExtras({
          resolver: env.resolver,
          occurrenceId: contextOcc,
          record: rec,
          formulas: { tooltip: of.tooltip, placeholder: of.placeholder, buttonLabel: of.buttonLabel },
          host: env.host,
          evaluationTime: env.evaluationTime,
          cancel: env.ctx.cancellation,
          budget: env.budget,
          steps: env.steps,
          isTableAllowed,
          isFieldAllowed,
          isRecordAllowed,
        });
        if (ex.tooltip !== undefined || ex.placeholder !== undefined || ex.buttonLabel !== undefined) {
          extras[String(o.id)] = ex;
        }
      }
    }
    if (o.portal) return; // portal rows come from readPortal
    for (const c of o.children ?? []) visit(c, hidden);
  };
  for (const o of objects) visit(o, false);
  // Blank/utility layouts (0 objects): populate authorized base-table scalar cells so Table mode fallback displays values.
  if (objects.length === 0 && contextOcc === env.model.occurrenceId && env.model.tableId !== undefined) {
    const tbl = env.ctx.snapshot.catalog().tables.find((t) => t.id === env.model.tableId);
    if (tbl && isTableAllowed(tbl.id)) {
      for (const f of tbl.fields) {
        if (f.kind === 'summary') continue;
        if (!isFieldAllowed(tbl.id, f.id)) continue;
        const cap = fieldCapability(f);
        const fakeObj: RenderObject = {
          id: -f.id,
          kind: 'field',
          bounds: { top: 0, left: 0, bottom: 0, right: 0 },
          hide: { kind: 'none' },
          capability: cap,
          binding: { occurrenceId: contextOcc, fieldId: f.id, tableId: tbl.id, path: [], repetition: 1, repetitions: f.repetitions, capability: cap },
        };
        out.cells[`f:${f.id}`] = fieldCell(env, fakeObj, contextOcc, rec);
      }
    }
  }
  if (contextOcc === env.model.occurrenceId) {
    for (const p of env.model.parts) {
      const bf = p.breakField;
      if (!bf) continue;
      const key = `break:${bf.occurrenceId}:${bf.fieldId}`;
      if (key in out.cells) continue;
      out.cells[key] = guard(() => {
        const path = bf.occurrenceId === contextOcc ? [] : authorizeReach(env, contextOcc, bf.occurrenceId);
        const table = env.resolver.tableOf(bf.occurrenceId);
        const auth = authorize(env.ctx.principal, 'read', { database: env.ctx.snapshot.database, tableId: table }, env.ctx.snapshot);
        if (auth.effect !== 'allow' || !isFieldReadable(tablePolicyOf(env.ctx.principal.profile, table), bf.fieldId)) {
          return { status: 'denied', reason: 'field-no-access' };
        }
        const f = env.resolver.field(table, bf.fieldId);
        const cap = f ? fieldCapability(f) : { status: 'unsupported' as const, reason: 'field-missing' };
        const fakeObj: RenderObject = {
          id: -1,
          kind: 'field',
          bounds: { top: 0, left: 0, bottom: 0, right: 0 },
          hide: { kind: 'none' },
          capability: cap,
          binding: { occurrenceId: bf.occurrenceId, fieldId: bf.fieldId, tableId: table, path, repetition: 1, repetitions: 1, capability: cap },
        };
        return fieldCell(env, fakeObj, contextOcc, rec);
      });
    }
  }
  if (presentation.length) out.presentation = presentation;
  if (Object.keys(extras).length) out.extras = extras;
  return out;
}

/** The object with `id` and its ancestor chain (root first, object last). */
function findChain(objects: RenderObject[], id: number, above: RenderObject[] = []): RenderObject[] | undefined {
  for (const o of objects) {
    if (o.id === id) return [...above, o];
    const c = findChain(o.children ?? [], id, [...above, o]);
    if (c) return c;
  }
  return undefined;
}

export class ReadService {
  private readonly store = new ViewStore();
  readonly host: Host;

  constructor(host: Host) {
    this.host = host;
  }

  /**
   * C1b B1: typed native theme (presentation-types ThemePresentation). Only themes referenced by a layout the
   * principal may view; anything else is 404 so theme existence is not disclosed.
   */
  theme(ctx: ReadRequestContext, themeId: number): ThemePresentation {
    const access = admit(ctx);
    if (!listLayouts(ctx.snapshot, access, ctx.cancellation).some((l) => l.themeId === themeId && l.capability.status !== 'denied')) throw notFound('No such theme');
    const t = ctx.snapshot.presentation(ctx.cancellation).themePresentation(themeId);
    if (!t) throw notFound('No such theme');
    ctx.cancellation.check();
    return t;
  }

  describeLayout(ctx: ReadRequestContext, layoutId: number): RenderModel {
    const r = renderModel(ctx.snapshot, admit(ctx), layoutId, ctx.cancellation);
    if (!r.ok) throw r.status === 404 ? notFound('No such layout') : denied('This layout is not available to this account');
    return r.model;
  }

  page(env: Env, view: View, offset: number) {
    const ids = view.foundIds.slice(offset, offset + view.pageSize);
    const table = env.model.tableId!;
    env.found = view.foundIds.map((id) => env.resolver.record(table, id, env.ctx.cancellation)!);
    bindView(env, view);
    const records = ids.map((id) => recordOut(env, env.model.objects, env.model.occurrenceId!, env.resolver.record(table, id, env.ctx.cancellation)!));
    // Grand Summary cells for summary fields located in leading/trailing grand summary parts.
    const grandParts = env.model.parts.filter((p) => p.kind === 'leading-grand-summary' || p.kind === 'trailing-grand-summary');
    let grandSummaries: Record<string, Cell> | undefined;
    if (grandParts.length && records.length > 0) {
      // Reuse the already-disclosed RecordOut cells (same visibility, ancestor-hide, concealment, and capability boundary).
      const curOut = (view.currentRecordId !== null ? records.find((r) => r.recordId === view.currentRecordId) : undefined) ?? records[0];
      const hiddenSet = new Set(curOut.hidden);
      const gs: Record<string, Cell> = {};
      const walkGs = (objs: readonly RenderObject[]) => {
        for (const o of objs) {
          if (
            o.binding &&
            o.binding.occurrenceId === env.model.occurrenceId &&
            !hiddenSet.has(o.id) &&
            grandParts.some((p) => o.bounds.top >= p.top && o.bounds.top < p.top + p.height)
          ) {
            const f = env.resolver.field(table, o.binding.fieldId);
            const cell = curOut.cells[String(o.id)];
            if (f?.kind === 'summary' && cell !== undefined) {
              gs[String(o.id)] = cell;
            }
          }
          if (o.children?.length && !o.portal) walkGs(o.children);
        }
      };
      walkGs(env.model.objects);
      if (Object.keys(gs).length) grandSummaries = gs;
    }
    const next = offset + view.pageSize < view.foundIds.length ? this.store.cursor(view, 'records', offset + view.pageSize) : undefined;
    const prev = offset > 0 ? this.store.cursor(view, 'records', Math.max(0, offset - view.pageSize)) : undefined;
    return {
      viewId: view.id, revision: view.revision, layoutId: view.layoutId, generation: view.generation, ephemeral: true,
      foundCount: view.foundIds.length, totalCount: view.totalCount, pageSize: view.pageSize, offset,
      currentRecordId: view.currentRecordId, currentIndex: view.currentRecordId === null ? null : view.foundIds.indexOf(view.currentRecordId),
      find: view.find ?? null, ...(view.quickFind ? { quickFind: view.quickFind } : {}), sort: view.sort, records,
      ...(grandSummaries ? { grandSummaries } : {}),
      ...(next ? { nextCursor: next } : {}), ...(prev ? { previousCursor: prev } : {}),
    };
  }

  /**
   * View commit contract (reviews CP2-1, CP2-fix3; matches src/client-api/read-adapter.ts `Pending`). `openView` and
   * `updateView` compute and render a complete candidate (a new view, or the next revision) without changing any
   * published state, and return `{page, commit(), rollback()}`:
   * - The transport runs its publication checks on the serialized `page`, then calls `commit()` synchronously BEFORE
   *   sending. If `commit()` returns false the transport answers 409 view-revision-conflict and never sends `page`.
   * - `commit()` is a compare-and-swap against the revision the candidate was staged from: the first commit wins,
   *   later candidates staged from the same base return false. False is side-effect free.
   * - Cursors in `page` are bound to the candidate's own random revision id: before a successful commit, or for a
   *   losing candidate, they answer 404 (new view) or 410 (revision), never another revision's data.
   * - `rollback()` (or never committing) discards the candidate; it changes nothing. Calling `commit()` again returns
   *   the first result. Read-only operations (records, portals, value lists) return plain results.
   */
  private pending(page: ReturnType<ReadService['page']>, publish: () => boolean): { page: ReturnType<ReadService['page']>; commit: () => boolean; rollback: () => void } {
    let state: 'open' | 'committed' | 'discarded' = 'open';
    return {
      page,
      commit: () => {
        if (state !== 'open') return state === 'committed';
        state = publish() ? 'committed' : 'discarded';
        return state === 'committed';
      },
      rollback: () => { if (state === 'open') state = 'discarded'; },
    };
  }

  private async remotePage(
    ctx: ReadRequestContext,
    env: Env,
    view: View,
    m: RenderModel,
    offset: number,
  ) {
    const cfg = ctx.remoteRuntime;
    if (!cfg) throw unsupported('remote-paging', 'Remote runtime configuration unavailable for oversized table');
    const table = ctx.snapshot.catalog().tables.find((t) => t.id === m.tableId!);
    if (!table) throw notFound('Table not found');
    const effectiveFind = combineFind(env, m, view.find, view.quickFind, true);
    for (const c of criteria(effectiveFind)) {
      checkQueryField(env, c.occurrenceId, c.fieldId, 'find');
      validateCriterion(c, env.resolver.field(env.resolver.tableOf(c.occurrenceId), c.fieldId)!.type);
    }
    for (const k of view.sort) checkQueryField(env, k.occurrenceId, k.fieldId, 'sort');
    const dataApiFind = effectiveFind ? buildDataApiFindQuery(effectiveFind, m.occurrenceId!, table) : undefined;
    if (effectiveFind && !dataApiFind) {
      throw unsupported('remote-find', 'This find criteria cannot be executed directly against an oversized remote table');
    }
    const dataApiSort = view.sort.length
      ? view.sort.map((k) => {
          const f = env.resolver.field(env.resolver.tableOf(k.occurrenceId), k.fieldId);
          if (!f || k.occurrenceId !== m.occurrenceId) throw unsupported('remote-sort', 'Sorting an oversized remote table requires local fields');
          return { fieldName: f.name, sortOrder: k.direction === 'descending' ? 'descend' as const : 'ascend' as const };
        })
      : undefined;
    const res = await remoteFetchPage(cfg, {
      layoutName: m.name,
      tableName: table.name,
      tableId: table.id,
      offset: offset + 1,
      limit: view.pageSize,
      ...(dataApiFind ? { find: dataApiFind } : {}),
      ...(dataApiSort ? { sort: dataApiSort } : {}),
    });
    const conv = convertRemoteRecordsToNative(table, res.records, res.source === 'data-api' ? 'MDY' : 'DMY');
    // Render cells from converted NativeRecords (all field-level and calculation permissions still apply).
    const records = conv.records.map((rec, i) => {
      env.positions = new Map([[rec.id, offset + i + 1]]);
      return recordOut(env, m.objects, m.occurrenceId!, rec);
    });
    const next = offset + res.records.length < res.foundCount ? this.store.cursor(view, 'records', offset + view.pageSize) : undefined;
    const prev = offset > 0 ? this.store.cursor(view, 'records', Math.max(0, offset - view.pageSize)) : undefined;
    return {
      viewId: view.id, revision: view.revision, layoutId: view.layoutId, generation: view.generation, ephemeral: true,
      remotePaged: true, foundCount: res.foundCount, totalCount: res.totalCount, pageSize: view.pageSize, offset,
      currentRecordId: conv.records[0]?.id ?? null, currentIndex: conv.records.length ? offset : null,
      find: view.find ?? null, ...(view.quickFind ? { quickFind: view.quickFind } : {}), sort: view.sort, records,
      ...(next ? { nextCursor: next } : {}), ...(prev ? { previousCursor: prev } : {}),
    };
  }

  openView(ctx: ReadRequestContext, request: unknown) {
    const access = admit(ctx);
    if (typeof request !== 'object' || request === null || Array.isArray(request)) throw invalid('view request must be an object');
    const req = request as Record<string, unknown>;
    if (Object.keys(req).some((k) => !VIEW_KEYS.has(k))) throw invalid('unknown key in view request');
    if (typeof req.layoutId !== 'number' || !Number.isSafeInteger(req.layoutId) || req.layoutId <= 0) throw invalid('layoutId is required');
    const pageSize = req.pageSize === undefined ? VIEW_LIMITS.defaultPageSize : req.pageSize;
    if (typeof pageSize !== 'number' || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > VIEW_LIMITS.maxPageSize) throw invalid(`pageSize must be 1..${VIEW_LIMITS.maxPageSize}`);
    if (req.quickFind !== undefined && typeof req.quickFind !== 'string') throw invalid('quickFind must be a string');
    const quickFind = typeof req.quickFind === 'string' && req.quickFind.trim() ? req.quickFind.trim() : undefined;
    const find = parseFind(req.find);
    const sort = parseSort(req.sort);
    const m = model(ctx, access, req.layoutId);
    const env = envFor(ctx, access, m);
    if (ctx.snapshot.isTableOversized?.(m.tableId!)) {
      const view = this.store.stageNew({
        scope: ctx.scope, database: ctx.snapshot.database, accountId: ctx.principal.accountId, generation: ctx.snapshot.generation.seq,
        layoutId: m.layoutId, ...(find ? { find } : {}), ...(quickFind ? { quickFind } : {}), sort, pageSize, foundIds: [], currentRecordId: null, totalCount: 0,
      });
      return this.remotePage(ctx, env, view, m, 0).then((page) => {
        view.totalCount = page.totalCount;
        view.foundIds = Array.from({ length: Math.min(page.foundCount, 1_000_000) }, (_, i) => i + 1);
        view.currentRecordId = page.currentRecordId;
        return this.pending(page as ReturnType<ReadService['page']>, () => this.store.commitNew(view));
      });
    }
    const effectiveFind = combineFind(env, m, find, quickFind);
    const { found, total } = computeFound(env, effectiveFind, sort);
    const view = this.store.stageNew({
      scope: ctx.scope, database: ctx.snapshot.database, accountId: ctx.principal.accountId, generation: ctx.snapshot.generation.seq,
      layoutId: m.layoutId, ...(find ? { find } : {}), ...(quickFind ? { quickFind } : {}), sort, pageSize, foundIds: found.map((r) => r.id), currentRecordId: found[0]?.id ?? null, totalCount: total,
    });
    return this.pending(this.page(env, view, 0), () => this.store.commitNew(view));
  }

  updateView(ctx: ReadRequestContext, viewId: string, change: unknown) {
    const access = admit(ctx);
    const base = this.store.get(viewId, ctx.scope, ctx.snapshot.generation.seq);
    if (typeof change !== 'object' || change === null || Array.isArray(change)) throw invalid('view change must be an object');
    const c = change as Record<string, unknown>;
    if (Object.keys(c).some((k) => !CHANGE_KEYS.has(k))) throw invalid('unknown key in view change');
    if ('pageSize' in c && (typeof c.pageSize !== 'number' || !Number.isSafeInteger(c.pageSize) || c.pageSize < 1 || c.pageSize > VIEW_LIMITS.maxPageSize)) throw invalid(`pageSize must be 1..${VIEW_LIMITS.maxPageSize}`);
    if ('currentRecordId' in c && (typeof c.currentRecordId !== 'number' || !Number.isSafeInteger(c.currentRecordId))) throw invalid('currentRecordId must be a record id');
    if ('quickFind' in c && c.quickFind !== null && typeof c.quickFind !== 'string') throw invalid('quickFind must be a string or null');
    if ('showAll' in c && typeof c.showAll !== 'boolean') throw invalid('showAll must be a boolean');
    if ('showOmitted' in c && typeof c.showOmitted !== 'boolean') throw invalid('showOmitted must be a boolean');
    if ('omitRecordId' in c && (typeof c.omitRecordId !== 'number' || !Number.isSafeInteger(c.omitRecordId) || c.omitRecordId <= 0)) {
      throw invalid('omitRecordId must be a positive record id');
    }
    const multiFind = 'multiFind' in c ? parseMultiFind(c.multiFind) : undefined;
    const m = model(ctx, access, base.layoutId);
    const env = envFor(ctx, access, m);
    // Everything below works on a candidate; `base` (the published revision) is never modified.
    const next = this.store.stageRevision(base);
    if ('pageSize' in c) next.pageSize = c.pageSize as number;
    if (c.showAll === true) clearViewFilters(next);
    const find = c.showAll === true ? undefined : ('find' in c ? parseFind(c.find) : next.find);
    const quickFind = c.showAll === true
      ? undefined
      : ('quickFind' in c ? (typeof c.quickFind === 'string' && c.quickFind.trim() ? c.quickFind.trim() : undefined) : next.quickFind);
    const sort = 'sort' in c ? parseSort(c.sort) : next.sort;
    const isOversized = ctx.snapshot.isTableOversized?.(m.tableId!) === true;
    if (isOversized && (multiFind || 'omitRecordId' in c || c.showOmitted === true)) {
      throw unsupported('multi-find-oversized', 'Multi-request find, omit, and show omitted are not supported on oversized remote tables');
    }
    if (isOversized) {
      if (find) next.find = find; else delete next.find;
      if (quickFind) next.quickFind = quickFind; else delete next.quickFind;
      next.sort = sort;
      return this.remotePage(ctx, env, next, m, 0).then((page) => {
        next.totalCount = page.totalCount;
        next.foundIds = Array.from({ length: Math.min(page.foundCount, 1_000_000) }, (_, i) => i + 1);
        next.currentRecordId = page.currentRecordId;
        return this.pending(page as ReturnType<ReadService['page']>, () => this.store.commitRevision(next));
      });
    }
    if (multiFind) {
      const table = m.tableId!;
      authorizeReach(env, m.occurrenceId!, m.occurrenceId!);
      for (const crit of multiFindCriteria(multiFind)) {
        checkQueryField(env, crit.occurrenceId, crit.fieldId, 'find');
        validateCriterion(crit, env.resolver.field(env.resolver.tableOf(crit.occurrenceId), crit.fieldId)!.type);
      }
      for (const k of sort) checkQueryField(env, k.occurrenceId, k.fieldId, 'sort');
      const canView = makeRecordViewFilter(ctx.snapshot, ctx.principal, ctx.cancellation);
      const allVisible = env.resolver.records(table, ctx.cancellation).filter((r) => !canView || canView(table, r));
      const access = { reach: (r: NativeRecord, o: number, f: number) => reachValues(env, r, o, f) };
      const matched = applyMultiFind({
        allRecords: allVisible,
        currentFoundIds: base.foundIds,
        spec: multiFind,
        matchCriterion: (rec, crit) => matches({ and: [crit] }, rec, access),
        cancel: ctx.cancellation,
      });
      const sorted = sort.length
        ? sortRecords(matched, sort, (r, k) => { const rv = reachValues(env, r, k.occurrenceId, k.fieldId); return { table: rv.table, value: rv.values[0]?.[0] ?? { t: 'null' } }; }, ctx.cancellation)
        : matched;
      delete next.find;
      delete next.quickFind;
      next.multiFind = multiFind;
      next.sort = sort;
      next.foundIds = sorted.map((r) => r.id);
      next.restrictRecordIds = next.foundIds;
      next.restrictKind = 'membership';
      next.totalCount = allVisible.length;
      next.currentRecordId = next.foundIds[0] ?? null;
    } else if ('omitRecordId' in c) {
      const oid = c.omitRecordId as number;
      const prevIdx = base.foundIds.indexOf(oid);
      const remaining = omitRecordIds(base.foundIds, new Set([oid]));
      next.foundIds = remaining;
      next.restrictRecordIds = remaining;
      next.restrictKind = 'membership';
      next.currentRecordId = remaining[Math.min(Math.max(0, prevIdx), remaining.length - 1)] ?? null;
    } else if (c.showOmitted === true) {
      const table = m.tableId!;
      authorizeReach(env, m.occurrenceId!, m.occurrenceId!);
      const canView = makeRecordViewFilter(ctx.snapshot, ctx.principal, ctx.cancellation);
      let allVisible = env.resolver.records(table, ctx.cancellation).filter((r) => !canView || canView(table, r));
      if (sort.length) {
        for (const k of sort) checkQueryField(env, k.occurrenceId, k.fieldId, 'sort');
        allVisible = sortRecords(allVisible, sort, (r, k) => { const rv = reachValues(env, r, k.occurrenceId, k.fieldId); return { table: rv.table, value: rv.values[0]?.[0] ?? { t: 'null' } }; }, ctx.cancellation);
      }
      const omitted = showOmittedOnly(allVisible.map((r) => r.id), base.foundIds);
      delete next.find;
      delete next.quickFind;
      delete next.multiFind;
      next.sort = sort;
      next.foundIds = omitted;
      next.restrictRecordIds = omitted;
      next.restrictKind = 'membership';
      next.totalCount = allVisible.length;
      next.currentRecordId = omitted[0] ?? null;
    } else if (c.showAll === true || 'find' in c || 'quickFind' in c || 'sort' in c) {
      // A replacement find or Quick Find drops any prior U3 membership restriction (multiFind / omit / showOmitted);
      // sort-only updates preserve it, and GTRR ('related') restrictions remain until Show All.
      if (('find' in c || 'quickFind' in c) && next.restrictKind === 'membership') {
        delete next.restrictRecordIds;
        delete next.restrictKind;
        delete next.multiFind;
      }
      const effectiveFind = combineFind(env, m, find, quickFind);
      const { found, total } = computeFound(env, effectiveFind, sort, next.restrictRecordIds);
      if (find) next.find = find; else delete next.find;
      if (quickFind) next.quickFind = quickFind; else delete next.quickFind;
      next.sort = sort;
      next.foundIds = found.map((r) => r.id);
      next.totalCount = total;
      next.currentRecordId = found[0]?.id ?? null;
    }
    if ('currentRecordId' in c) {
      if (!next.foundIds.includes(c.currentRecordId as number)) throw notFound('That record is not in this view');
      next.currentRecordId = c.currentRecordId as number;
    }
    const index = next.currentRecordId === null ? 0 : next.foundIds.indexOf(next.currentRecordId);
    return this.pending(this.page(env, next, Math.floor(index / next.pageSize) * next.pageSize), () => this.store.commitRevision(next));
  }

  readRecords(ctx: ReadRequestContext, viewId: string, cursor: string | undefined) {
    const access = admit(ctx);
    const view = this.store.get(viewId, ctx.scope, ctx.snapshot.generation.seq);
    const offset = this.store.readCursor(view, 'records', cursor);
    const m = model(ctx, access, view.layoutId);
    const env = envFor(ctx, access, m);
    if (ctx.snapshot.isTableOversized?.(m.tableId!)) {
      return this.remotePage(ctx, env, view, m, offset);
    }
    return this.page(env, view, offset);
  }

  jumpRecords(ctx: ReadRequestContext, viewId: string, target: 'last' | number) {
    const access = admit(ctx);
    const view = this.store.get(viewId, ctx.scope, ctx.snapshot.generation.seq);
    const cursor = target === 'last' ? this.store.lastRecordCursor(view) : this.store.cursorForRecordIndex(view, target);
    const offset = this.store.readCursor(view, 'records', cursor);
    const m = model(ctx, access, view.layoutId);
    const env = envFor(ctx, access, m);
    if (ctx.snapshot.isTableOversized?.(m.tableId!)) {
      return this.remotePage(ctx, env, view, m, offset);
    }
    return this.page(env, view, offset);
  }

  openRelatedView(
    ctx: ReadRequestContext,
    viewId: string,
    req: { recordId: number; occurrenceId: number; targetLayoutId?: number; pageSize?: number },
  ) {
    const access = admit(ctx);
    const base = this.store.get(viewId, ctx.scope, ctx.snapshot.generation.seq);
    const srcModel = model(ctx, access, base.layoutId);
    if (ctx.snapshot.isTableOversized?.(srcModel.tableId!)) {
      throw unsupported('gtrr-oversized', 'Go to Related Record is not supported from an oversized remote table yet');
    }
    if (!base.foundIds.includes(req.recordId)) throw notFound('That record is not in this view');
    const srcEnv = envFor(ctx, access, srcModel);
    const srcRec = srcEnv.resolver.record(srcModel.tableId!, req.recordId, ctx.cancellation);
    if (!srcRec) throw notFound('Source record not found');
    authorizeReach(srcEnv, srcModel.occurrenceId!, req.occurrenceId);
    const targetTable = srcEnv.resolver.tableOf(req.occurrenceId);
    const canViewTarget = makeRecordViewFilter(ctx.snapshot, ctx.principal, ctx.cancellation);
    const related = srcEnv.resolver
      .related(srcModel.occurrenceId!, srcRec, req.occurrenceId, ctx.cancellation, srcEnv.budget)
      .filter((r) => !canViewTarget || canViewTarget(targetTable, r));
    const layouts = listLayouts(ctx.snapshot, access, ctx.cancellation);
    const targetLayout = req.targetLayoutId !== undefined
      ? layouts.find((l) => l.id === req.targetLayoutId && l.capability.status === 'supported')
      : layouts.find((l) => l.occurrenceId === req.occurrenceId && l.capability.status === 'supported')
        ?? layouts.find((l) => l.tableId === targetTable && l.capability.status === 'supported');
    if (!targetLayout) throw notFound('No supported target layout found for related occurrence');
    const m = model(ctx, access, targetLayout.id);
    if (m.tableId !== targetTable) throw invalid('Target layout is based on a different table than the related occurrence');
    const pageSize = req.pageSize ?? base.pageSize;
    const env = envFor(ctx, access, m);
    const restrictRecordIds = related.map((r) => r.id);
    const { found, total } = computeFound(env, undefined, [], restrictRecordIds);
    const view = this.store.stageNew({
      scope: ctx.scope, database: ctx.snapshot.database, accountId: ctx.principal.accountId, generation: ctx.snapshot.generation.seq,
      layoutId: m.layoutId, sort: [], pageSize, restrictRecordIds, restrictKind: 'related', foundIds: found.map((r) => r.id), currentRecordId: found[0]?.id ?? null, totalCount: total,
    });
    return this.pending(this.page(env, view, 0), () => this.store.commitNew(view));
  }

  readPortal(ctx: ReadRequestContext, viewId: string, recordId: number, objectId: number, cursor: string | undefined) {
    const access = admit(ctx);
    const view = this.store.get(viewId, ctx.scope, ctx.snapshot.generation.seq);
    if (!view.foundIds.includes(recordId)) throw notFound('That record is not in this view');
    const m = model(ctx, access, view.layoutId);
    const chain = findChain(m.objects, objectId);
    const obj = chain?.at(-1);
    const portal: PortalDescriptor | undefined = obj?.portal;
    if (!obj || !portal) throw notFound('No such portal on this layout');
    if (portal.capability.status === 'denied') throw denied('This portal is not available to this account');
    if (portal.capability.status !== 'supported') throw unsupported('portal', `portal ${objectId}: ${portal.capability.reason}`);
    const offset = this.store.readCursor(view, 'portal', cursor, { rid: recordId, oid: objectId });
    const env = envFor(ctx, access, m);
    bindView(env, view);
    const parent = env.resolver.record(m.tableId!, recordId, ctx.cancellation)!;
    // Hidden portals send no rows.
    const formulas = ctx.snapshot.presentation(ctx.cancellation).design(m.layoutId, ctx.cancellation)?.formulas;
    // Effective visibility in the parent-record context: the portal and every ancestor (group, panel, ...) use the
    // record renderer's inherited-hide rule; unknown conditions suppress (CP2-4). Evaluated before any traversal.
    if (chain!.some((o) => isHidden(env, o, m.occurrenceId!, parent, formulas?.get(o.id)?.hide) === true)) {
      return { viewId: view.id, revision: view.revision, parentRecordId: recordId, objectId, hidden: true, total: null, offset: 0, rows: [] };
    }
    authorizeReach(env, m.occurrenceId!, portal.occurrenceId);
    const canViewPortal = makeRecordViewFilter(ctx.snapshot, ctx.principal, ctx.cancellation);
    const portalTable = env.resolver.tableOf(portal.occurrenceId);
    let rows = portal.kind === 'current-table'
      ? currentTablePortalRows(view.foundIds, env.resolver, portalTable, ctx.cancellation, canViewPortal ? (r) => canViewPortal(portalTable, r) : undefined)
      : env.resolver.related(m.occurrenceId!, parent, portal.occurrenceId, ctx.cancellation, env.budget, portal.path).filter((r) => !canViewPortal || canViewPortal(portalTable, r));
    const filterFormula = formulas?.get(objectId)?.portalFilter;
    if (filterFormula) {
      const isTableAllowed = (tid: number) => authorize(ctx.principal, 'read', { database: ctx.snapshot.database, tableId: tid }, ctx.snapshot).effect === 'allow';
      const isFieldAllowed = (tid: number, fid: number) => isFieldReadable(tablePolicyOf(ctx.principal.profile, tid), fid);
      const filtered = evaluatePortalFilter({
        resolver: authorizedResolver(env),
        formula: filterFormula,
        parentOccurrenceId: m.occurrenceId!,
        parentRecord: parent,
        portalOccurrenceId: portal.occurrenceId,
        rows,
        host: env.host,
        evaluationTime: env.evaluationTime,
        cancel: ctx.cancellation,
        budget: env.budget,
        steps: env.steps,
        isTableAllowed,
        isFieldAllowed,
      });
      if (!filtered.ok) {
        if (filtered.status === 403) throw denied(filtered.reason);
        throw unsupported('portal', `portal ${objectId}: ${filtered.reason}`);
      }
      rows = filtered.rows;
    }
    if (portal.sort?.length) {
      for (const s of portal.sort) checkQueryField({ ...env, model: { ...m, occurrenceId: portal.occurrenceId } }, s.occurrenceId, s.fieldId, 'sort');
      const keys: SortKey[] = portal.sort.map((s) => ({ occurrenceId: s.occurrenceId, fieldId: s.fieldId, direction: s.descending ? 'descending' : 'ascending' }));
      const penv = { ...env, model: { ...m, occurrenceId: portal.occurrenceId } };
      rows = sortRecords(rows, keys, (r, k) => { const rv = reachValues(penv, r, k.occurrenceId, k.fieldId); return { table: rv.table, value: rv.values[0]?.[0] ?? { t: 'null' } }; }, ctx.cancellation);
    }
    const slice = rows.slice(offset, offset + view.pageSize);
    const out = slice.map((r) => recordOut(env, obj.children ?? [], portal.occurrenceId, r));
    const next = offset + view.pageSize < rows.length ? this.store.cursor(view, 'portal', offset + view.pageSize, { rid: recordId, oid: objectId }) : undefined;
    return {
      viewId: view.id, revision: view.revision, parentRecordId: recordId, objectId, occurrenceId: portal.occurrenceId,
      total: rows.length, offset, pageSize: view.pageSize, rows: out, ...(next ? { nextCursor: next } : {}),
    };
  }

  readValueList(ctx: ReadRequestContext, viewId: string, listId: number, cursor: string | undefined, recordId?: number) {
    const access = admit(ctx);
    const view = this.store.get(viewId, ctx.scope, ctx.snapshot.generation.seq);
    const m = model(ctx, access, view.layoutId);
    if (!m.valueListIds.includes(listId)) throw notFound('This value list is not used on the view\'s layout');
    const list = valueListFor(ctx.snapshot, access, listId, ctx.cancellation);
    if (!list) throw notFound('No such value list');
    if (list.capability.status === 'denied') throw denied('This value list is not available to this account');
    if (list.capability.status !== 'supported') throw unsupported('value-list', `value list ${listId}: ${list.capability.reason}`);
    const env = envFor(ctx, access, m);
    if (list.field) {
      authorizeReach(env, list.field.occurrenceId, list.field.occurrenceId);
      if (list.field.secondOccurrenceId !== undefined && list.field.secondOccurrenceId !== list.field.occurrenceId) {
        authorizeReach(env, list.field.occurrenceId, list.field.secondOccurrenceId);
      }
      if (list.field.relatedFromId !== undefined && m.occurrenceId !== undefined) {
        authorizeReach(env, m.occurrenceId, list.field.relatedFromId);
        authorizeReach(env, list.field.relatedFromId, list.field.occurrenceId);
      }
    }
    const canViewList = makeRecordViewFilter(ctx.snapshot, ctx.principal, ctx.cancellation);
    const parentRecId = recordId ?? view.currentRecordId ?? undefined;
    let parentRecord: NativeRecord | undefined;
    if (parentRecId !== undefined && m.tableId !== undefined && !ctx.snapshot.isTableOversized?.(m.tableId)) {
      const candidate = env.resolver.record(m.tableId, parentRecId, ctx.cancellation);
      if (candidate && (!canViewList || canViewList(m.tableId, candidate))) parentRecord = candidate;
    }
    const all = entries(env.resolver, list, ctx.cancellation, canViewList, {
      parentOccurrenceId: m.occurrenceId,
      parentRecord,
      budget: env.budget,
      canViewSecond: canViewList,
    });
    const offset = this.store.readCursor(view, 'value-list', cursor, { l: listId });
    const next = offset + view.pageSize < all.length ? this.store.cursor(view, 'value-list', offset + view.pageSize, { l: listId }) : undefined;
    return {
      viewId: view.id, revision: view.revision, listId, name: list.name, source: list.source,
      ...(list.field ? { showSecondOnly: list.field.showSecondOnly, sortBy: list.field.sortBy } : {}),
      total: all.length, offset, entries: all.slice(offset, offset + view.pageSize), ...(next ? { nextCursor: next } : {}),
    };
  }

  // Design inspection lives in src/read/inspect.ts (inspectDefinition), called by the adapter after admission.

  /**
   * Authorize inline portal row creation through a scoped view: verifies view scope/generation, layout admission,
   * parent table/record/key-field readability, portal visibility, and single-hop allowCreate relationship.
   */
  authorizePortalCreate(
    ctx: ReadRequestContext,
    viewId: string,
    recordId: number,
    objectId: number,
  ): { tableId: number; foreignKeys: Record<string, string | number | null> } {
    const access = admit(ctx);
    const view = this.store.get(viewId, ctx.scope, ctx.snapshot.generation.seq);
    if (!view.foundIds.includes(recordId)) throw notFound('That record is not in this view');
    const m = model(ctx, access, view.layoutId);
    if (m.tableId === undefined || m.occurrenceId === undefined) throw denied('This layout has no base table');
    if (authorize(ctx.principal, 'read', { database: ctx.snapshot.database, tableId: m.tableId }, ctx.snapshot).effect !== 'allow') {
      throw denied('Parent table is not readable by this account');
    }
    const chain = findChain(m.objects, objectId);
    const obj = chain?.at(-1);
    const portal: PortalDescriptor | undefined = obj?.portal;
    if (!obj || !portal) throw notFound('No such portal on this layout');
    if (portal.capability.status === 'denied') throw denied('This portal is not available to this account');
    if (portal.capability.status !== 'supported' || !portal.allowCreate || portal.kind !== 'related') {
      throw denied('Portal row creation is not enabled on this portal');
    }
    const env = envFor(ctx, access, m);
    bindView(env, view);
    const parent = env.resolver.record(m.tableId, recordId, ctx.cancellation);
    if (!parent) throw notFound('Parent record not found');
    const canView = makeRecordViewFilter(ctx.snapshot, ctx.principal, ctx.cancellation);
    if (canView && !canView(m.tableId, parent)) throw notFound('Parent record not found');
    const formulas = ctx.snapshot.presentation(ctx.cancellation).design(m.layoutId, ctx.cancellation)?.formulas;
    if (chain!.some((o) => isHidden(env, o, m.occurrenceId!, parent, formulas?.get(o.id)?.hide) === true)) {
      throw denied('Portal is hidden for this record');
    }
    // Verify parent match key fields are readable before copying them into the new child row.
    const rels = ctx.snapshot.designSchema().relationships.filter(
      (r) =>
        (r.leftTableOccurrenceId === m.occurrenceId && r.rightTableOccurrenceId === portal.occurrenceId) ||
        (r.rightTableOccurrenceId === m.occurrenceId && r.leftTableOccurrenceId === portal.occurrenceId),
    );
    if (rels.length !== 1) throw denied('Portal relationship does not allow row creation');
    const rel = rels[0];
    const leftToRight = rel.leftTableOccurrenceId === m.occurrenceId;
    const parentPolicy = tablePolicyOf(ctx.principal.profile, m.tableId);
    for (const p of rel.predicates) {
      const parentFieldId = leftToRight ? p.leftFieldId : p.rightFieldId;
      if (parentFieldId === undefined || !isFieldReadable(parentPolicy, parentFieldId)) {
        throw denied('Parent key field is not readable by this account');
      }
    }
    const info = portalCreateInfo(ctx.snapshot, m.occurrenceId, portal.occurrenceId, parent);
    if (!info.allowed) throw denied(`Portal row creation is not allowed (${info.reason})`);
    return { tableId: info.tableId, foreignKeys: info.foreignKeys };
  }

  /**
   * Permission-checked CSV or TSV export of the view's current found set across visible readable layout fields.
   */
  exportRecords(ctx: ReadRequestContext, viewId: string, format: ExportFormat): { bytes: Buffer; headers: Record<string, string> } {
    if (format !== 'csv' && format !== 'tsv') throw invalid('format must be csv or tsv');
    const access = admit(ctx);
    const view = this.store.get(viewId, ctx.scope, ctx.snapshot.generation.seq);
    const m = model(ctx, access, view.layoutId);
    if (m.tableId === undefined || m.occurrenceId === undefined) throw unsupported('export', 'This layout has no base table to export');
    if (ctx.snapshot.isTableOversized?.(m.tableId)) throw unsupported('export-oversized', 'Exporting oversized remote tables is not supported yet');
    if (view.foundIds.length > MAX_EXPORT_ROWS) {
      throw new ReadError(429, 'resource-limit', `Export is limited to ${MAX_EXPORT_ROWS} rows`);
    }
    const env = envFor(ctx, access, m);
    authorizeReach(env, m.occurrenceId, m.occurrenceId);
    const table = m.tableId;
    const canView = makeRecordViewFilter(ctx.snapshot, ctx.principal, ctx.cancellation);
    env.found = view.foundIds
      .map((id) => env.resolver.record(table, id, ctx.cancellation)!)
      .filter((r) => !!r && (!canView || canView(table, r)));
    bindView(env, view);

    // Collect readable non-concealed field objects in tab / layout order, keeping their ancestor chains for fail-closed hide checks.
    const order = new Map<number, number>((m.tabOrder ?? []).map((id, i) => [id, i]));
    const fieldEntries: { obj: RenderObject; chain: RenderObject[] }[] = [];
    const seen = new Set<string>();
    const walkCols = (objs: readonly RenderObject[], ancestors: RenderObject[]) => {
      for (const o of objs) {
        if ((o.hide.kind === 'constant' && o.hide.hidden) || o.hide.kind === 'undecoded') continue;
        const chain = [...ancestors, o];
        if (o.kind === 'field' && o.binding && o.binding.capability.status === 'supported' && !o.concealed) {
          const b = o.binding;
          const tId = env.resolver.occurrenceTable.get(b.occurrenceId);
          const f = tId !== undefined ? env.resolver.field(tId, b.fieldId) : undefined;
          const k = `${b.occurrenceId}:${b.fieldId}:${b.repetition}`;
          let reachable = true;
          if (tId !== undefined && f && !f.global && b.occurrenceId !== m.occurrenceId) {
            try { authorizeReach(env, m.occurrenceId, b.occurrenceId); } catch { reachable = false; }
          }
          if (
            reachable &&
            tId !== undefined && f && f.type !== 'container' &&
            authorize(ctx.principal, 'read', { database: ctx.snapshot.database, tableId: tId }, ctx.snapshot).effect === 'allow' &&
            isFieldReadable(tablePolicyOf(ctx.principal.profile, tId), b.fieldId) &&
            !seen.has(k)
          ) {
            seen.add(k);
            fieldEntries.push({ obj: o, chain });
          }
        }
        if (o.children?.length && !o.portal) walkCols(o.children, chain);
      }
    };
    walkCols(m.objects, []);
    fieldEntries.sort((a, b) => (order.get(a.obj.id) ?? 1e9) - (order.get(b.obj.id) ?? 1e9) || a.obj.bounds.left - b.obj.bounds.left || a.obj.bounds.top - b.obj.bounds.top);
    const capped = fieldEntries.slice(0, MAX_EXPORT_COLS);
    if (!capped.length) throw invalid('No exportable fields on this layout');

    const occNames = new Map(ctx.snapshot.catalog().occurrences.map((o) => [o.id, o.name]));
    const columns: ExportColumn[] = capped.map(({ obj: o }) => {
      const b = o.binding!;
      const tId = env.resolver.tableOf(b.occurrenceId);
      const fname = env.resolver.field(tId, b.fieldId)?.name ?? `Field ${b.fieldId}`;
      const label = b.occurrenceId === m.occurrenceId ? fname : `${occNames.get(b.occurrenceId) ?? b.occurrenceId}::${fname}`;
      return { id: String(o.id), label };
    });

    const formulas = ctx.snapshot.presentation(ctx.cancellation).design(m.layoutId, ctx.cancellation)?.formulas;
    const rows: Record<string, string | null>[] = [];
    for (const rec of env.found) {
      ctx.cancellation.check();
      const row: Record<string, string | null> = Object.create(null);
      for (const { obj: o, chain } of capped) {
        if (chain.some((x) => hideState(env, x, m.occurrenceId, rec, formulas?.get(x.id)?.hide) !== 'visible')) {
          row[String(o.id)] = '';
          continue;
        }
        const cell = fieldCell(env, o, m.occurrenceId, rec);
        row[String(o.id)] = cell.status === 'value' ? (cell.display ?? (typeof cell.value === 'string' ? cell.value : '')) : '';
      }
      rows.push(row);
    }
    const bytes = formatExportTable({ format, columns, rows });
    return { bytes, headers: exportResponseHeaders(m.name || 'export', format, bytes.length) };
  }

  /**
   * Evaluate a decoded FileMaker chart object on the view's current found set and record, enforcing full field/table/record permissions.
   */
  readChartData(ctx: ReadRequestContext, viewId: string, objectId: number, recordId?: number) {
    const access = admit(ctx);
    const view = this.store.get(viewId, ctx.scope, ctx.snapshot.generation.seq);
    const m = model(ctx, access, view.layoutId);
    if (m.tableId === undefined || m.occurrenceId === undefined) throw unsupported('chart', 'Chart layout has no base table');
    const design = ctx.snapshot.presentation(ctx.cancellation).design(m.layoutId, ctx.cancellation);
    const spec = design?.charts?.get(objectId);
    const chain = findChain(m.objects, objectId);
    const obj = chain?.at(-1);
    if (!obj || obj.kind !== 'chart') throw notFound('No such chart on this layout');
    if (!spec) throw unsupported('chart', 'This chart cannot be decoded');
    const env = envFor(ctx, access, m);
    authorizeReach(env, m.occurrenceId, m.occurrenceId);
    const isTableAllowed = (tid: number) => authorize(ctx.principal, 'read', { database: ctx.snapshot.database, tableId: tid }, ctx.snapshot).effect === 'allow';
    const isFieldAllowed = (tid: number, fid: number) => isFieldReadable(tablePolicyOf(ctx.principal.profile, tid), fid);
    const isRecordAllowed = makeRecordViewFilter(ctx.snapshot, ctx.principal, ctx.cancellation);
    const table = m.tableId;
    const foundRecords = ctx.snapshot.isTableOversized?.(table)
      ? []
      : view.foundIds
          .map((id) => env.resolver.record(table, id, ctx.cancellation)!)
          .filter((r) => !!r && (!isRecordAllowed || isRecordAllowed(table, r)));
    const targetRecId = recordId ?? view.currentRecordId ?? view.foundIds[0];
    let currentRecord: NativeRecord | undefined;
    if (targetRecId !== undefined && !ctx.snapshot.isTableOversized?.(table)) {
      if (!view.foundIds.includes(targetRecId)) throw notFound('That record is not in this view');
      const cand = env.resolver.record(table, targetRecId, ctx.cancellation);
      if (cand && (!isRecordAllowed || isRecordAllowed(table, cand))) currentRecord = cand;
    }
    const isChainHidden = chain!.some((o) => {
      if (o.hide.kind === 'none') return false;
      if (o.hide.kind === 'constant') return o.hide.hidden;
      if (o.hide.kind === 'undecoded') return true;
      if (!currentRecord) return true; // formula hide fails closed when no authorized evaluation record exists
      return hideState(env, o, m.occurrenceId!, currentRecord, design?.formulas.get(o.id)?.hide) !== 'visible';
    });
    if (isChainHidden) {
      throw denied('Chart is hidden for this record');
    }
    const evaluated = evaluateChartData({
      spec,
      resolver: env.resolver,
      occurrenceId: m.occurrenceId,
      records: foundRecords,
      currentRecord,
      host: env.host,
      evaluationTime: env.evaluationTime,
      cancel: ctx.cancellation,
      budget: env.budget,
      steps: env.steps,
      isTableAllowed,
      isFieldAllowed,
      isRecordAllowed,
    });
    if (!evaluated.ok) {
      if (evaluated.status === 403) throw denied(evaluated.reason);
      throw unsupported('chart', evaluated.reason);
    }
    return evaluated.data;
  }

  getViewFoundIds(scope: string, viewId: string, generation: number): readonly number[] | undefined {
    try {
      const v = this.store.get(viewId, scope, generation);
      return [...v.foundIds];
    } catch {
      return undefined;
    }
  }

  discardScope(scope: string): void {
    this.store.discardScope(scope);
  }
}

export function createReadService(host: Host): ReadService {
  return new ReadService(host);
}
