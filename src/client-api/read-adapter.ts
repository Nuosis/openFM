// Narrow adapter between the transports (client JSON API, MCP) and the read service (CLIENT-PLAN section 3).
//
// Both transports call these operations with the same ReadRequestContext, so one principal gets the same outcomes on
// either channel. Presentation data (layouts, render models, value-list descriptors, design-inspect decisions) comes
// from CP1's src/auth/presentation-policy.ts, which re-derives the layout grant from raw bytes on every call. The
// view/query/calculation service (CP2) is built separately: when `src/read/service.ts` exists and exports
// `createReadService(host)`, it is plugged in at startup for views, records, portals and value-list entries; until
// then those answer with an explicit 501 capability error, never an empty or guessed result.
//
// Expected module contract (for CP2; all methods may be sync or async and throw errors carrying {status, code}):
//   createReadService(host: Host): ReadService
//   ReadService.theme?(ctx, themeId)                               -> allowlisted theme styles (optional)
//   ReadService.openView(ctx, {layoutId, find, sort, pageSize})    -> ViewPage (ephemeral, bound to ctx.scope)
//   ReadService.updateView(ctx, viewId, {find?, sort?, currentRecordId?}) -> ViewPage (new revision)
//   ReadService.readRecords(ctx, viewId, cursor)                   -> RecordPage
//   ReadService.readPortal(ctx, viewId, recordId, objectId, cursor) -> PortalPage
//   ReadService.readValueList(ctx, viewId, listId, cursor)         -> ValueListPage
//   ReadService.discardScope?(scope)                               -> drop views of a revoked binding
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Host } from '../native/host.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import type { Cancellation } from '../native/types.ts';
import type { FmsRemoteRuntimeConfig } from '../fms-wire/remote-runtime.ts';
import type { Principal } from '../auth/accounts.ts';
import { authorize, authorizeWritePolicy } from '../auth/authorize.ts';
import { isFieldReadable, tablePolicyOf } from '../auth/record-policy.ts';
import { ClientError, denied, invalid, notFound, unsupported } from './errors.ts';
import { designAdmission, listLayouts, presentationAccess, renderModel, valueListFor, type InspectKind, type PresentationAccess } from '../auth/presentation-policy.ts';

export interface ReadRequestContext {
  snapshot: ReadSnapshot;
  principal: Principal;
  requestId: string;
  cancellation: Cancellation;
  /** Opaque scope of the session binding; views created under one scope are invisible to every other. */
  scope: string;
  /** True when global or per-database config marks this file read-only. */
  readOnly?: boolean;
  /** Independent design-write capability (allows remote FMS design writes while record writes remain read-only). */
  designWriteAllowed?: boolean;
  /** Optional policy-pinned remote FMS Data API / OData runtime config for oversized remote table paging. */
  remoteRuntime?: FmsRemoteRuntimeConfig;
}

export interface ReadService {
  theme?(ctx: ReadRequestContext, themeId: number): unknown;
  openView(ctx: ReadRequestContext, request: unknown): unknown;
  updateView(ctx: ReadRequestContext, viewId: string, change: unknown): unknown;
  readRecords(ctx: ReadRequestContext, viewId: string, cursor: string | undefined): unknown;
  jumpRecords?(ctx: ReadRequestContext, viewId: string, target: 'last' | number): unknown;
  openRelatedView?(ctx: ReadRequestContext, viewId: string, req: { recordId: number; occurrenceId: number; targetLayoutId?: number; pageSize?: number }): unknown;
  readPortal(ctx: ReadRequestContext, viewId: string, recordId: number, objectId: number, cursor: string | undefined): unknown;
  readValueList(ctx: ReadRequestContext, viewId: string, listId: number, cursor: string | undefined, recordId?: number): unknown;
  authorizePortalCreate?(ctx: ReadRequestContext, viewId: string, recordId: number, objectId: number): { tableId: number; foreignKeys: Record<string, string | number | null> };
  exportRecords?(ctx: ReadRequestContext, viewId: string, format: 'csv' | 'tsv'): { bytes: Buffer; headers: Record<string, string> };
  readChartData?(ctx: ReadRequestContext, viewId: string, objectId: number, recordId?: number): unknown;
  discardScope?(scope: string): void;
  getViewFoundIds?(scope: string, viewId: string, generation: number): readonly number[] | undefined;
}

/**
 * Two-phase results (coordinator contract, fmr-CP3-fix4): a service may return `{ page, commit(), rollback?() }`
 * instead of the plain page. The transport:
 *   1. builds the candidate response from `page` and serializes it;
 *   2. runs every publication check on the serialized bytes (generation, UTF-8 byte bound, cancellation) without
 *      sending anything; a failure in steps 1-2 calls `rollback()` and answers with that error;
 *   3. calls `commit()` synchronously; if it returns false (another revision won), answers 409
 *      `view-revision-conflict` with no page and no cursors, and the candidate is never sent;
 *   4. only then sends the already-serialized bytes. A send failure after a successful commit is a transport error,
 *      not a rollback case.
 * Plain results skip step 3.
 */
export interface Pending {
  page: unknown;
  commit: () => boolean | void;
  rollback?: () => void;
}

export function asPending(result: unknown): Pending | undefined {
  const r = result as Partial<Pending> | null;
  return r && typeof r === 'object' && typeof r.commit === 'function' ? (r as Pending) : undefined;
}

/**
 * Publish a possibly two-phase result. `prepare` builds, serializes and checks the response for `data` (steps 1-2)
 * and returns a function that sends the prepared bytes (step 4).
 */
export function publishTwoPhase(result: unknown, prepare: (data: unknown) => () => void): void {
  const pending = asPending(result);
  if (!pending) return prepare(result)();
  let send: () => void;
  try {
    send = prepare(pending.page);
  } catch (e) {
    pending.rollback?.();
    throw e;
  }
  if (pending.commit() === false) throw new ClientError(409, 'view-revision-conflict', 'Another change to this view was applied first; reload the view');
  send();
}

const SCRIPT_PAGE = 200;

export const INSPECT_KINDS = new Set(['field', 'calculation', 'relationship', 'script', 'layout', 'value-list']);

/** A design-inspection reference: native, file-scoped ids; field/calculation also need their base table id. */
export interface InspectRef {
  kind: InspectKind;
  nativeId: number;
  tableId?: number;
}

/**
 * Definition provider contract (W3, src/read/inspect.ts):
 *   inspectDefinition(ctx: ReadRequestContext, access: PresentationAccess, ref: InspectRef) -> Definition
 * Called only after design admission. Throws an error carrying {status: 404, code} for an unknown id in the file.
 * Definition: native ids, decoded definition, dependencies, decoding status ('decoded'|'partial'|'unknown') and a
 * provenance category; never raw privilege bytes; never executes or evaluates anything.
 */
export type DefinitionProvider = (ctx: ReadRequestContext, access: PresentationAccess, ref: InspectRef) => unknown;

/** B5 withheld evaluation reference (evals/client/README.md "B5"). */
export interface WithheldRef { tableId: number; fieldId: number; recordId: number; occurrenceId?: number; repetition: number }
/** W5's evaluator: src/calc/withheld.ts `evaluateFieldWithheld`. */
export type WithheldEvaluator = (ctx: ReadRequestContext, access: PresentationAccess, ref: WithheldRef) => unknown;

export class ReadOperations {
  private service?: ReadService;
  private definitions?: DefinitionProvider;
  private withheld?: WithheldEvaluator;
  readonly source: string;

  private constructor(service: ReadService | undefined, source: string) {
    this.service = service;
    this.source = source;
  }

  /** Load the CP2 service if this build contains it. */
  static async load(host: Host, repoRoot: string): Promise<ReadOperations> {
    const path = join(repoRoot, 'src/read/service.ts');
    if (!existsSync(path)) return new ReadOperations(undefined, 'not installed (src/read/service.ts absent)');
    const mod = await import(pathToFileURL(path).href);
    if (typeof mod.createReadService !== 'function') return new ReadOperations(undefined, 'src/read/service.ts has no createReadService export');
    const ops = new ReadOperations(await mod.createReadService(host), 'src/read/service.ts');
    const inspectPath = join(repoRoot, 'src/read/inspect.ts');
    if (existsSync(inspectPath)) {
      const im = await import(pathToFileURL(inspectPath).href);
      if (typeof im.inspectDefinition === 'function') ops.definitions = im.inspectDefinition;
    }
    const withheldPath = join(repoRoot, 'src/calc/withheld.ts');
    if (existsSync(withheldPath)) {
      const wm = await import(pathToFileURL(withheldPath).href);
      if (typeof wm.evaluateFieldWithheld === 'function') ops.withheld = wm.evaluateFieldWithheld;
    }
    return ops;
  }

  private need(capability: string): ReadService {
    if (!this.service) throw unsupported(capability, `The ${capability} service is not available in this build (CP1/CP2 pending: ${this.source})`);
    return this.service;
  }

  /**
   * Budget interface with CP1 (W3, 92fa26c): listLayouts/renderModel/valueListFor take the request Cancellation as
   * their trailing argument and check it during presentation decoding; calls are also bracketed by
   * ctx.cancellation.check(). A request past its deadline ends with the explicit 503 'cancelled' error (client API and
   * MCP both map NativeError 'cancelled'), never a late success.
   */
  private budgeted<T>(ctx: ReadRequestContext, work: () => T): T {
    ctx.cancellation.check();
    const out = work();
    ctx.cancellation.check();
    return out;
  }

  /** Presentation admission for this request (CP1); refusals map onto the client error classes. */
  access(ctx: ReadRequestContext): PresentationAccess {
    const r = this.budgeted(ctx, () => presentationAccess(ctx.snapshot, ctx.principal));
    if (r.ok) return r.access;
    if (r.status === 410) throw new ClientError(410, 'stale-generation', 'The file changed since you signed in; sign in again');
    throw denied('Layouts are not available to this account');
  }

  /** Authorized catalog: tables, fields, occurrences, relationships, layouts with native ids. No accounts, verifiers or formulas. */
  async catalog(ctx: ReadRequestContext): Promise<Record<string, unknown>> {
    const c = ctx.snapshot.catalog();
    const access = this.access(ctx);
    const layouts = { status: 'value', value: this.budgeted(ctx, () => listLayouts(ctx.snapshot, access, ctx.cancellation)) };
    const isCustom = ctx.principal.profile.kind === 'custom';
    const visibleTables = isCustom
      ? c.tables.filter((t) => authorize(ctx.principal, 'read', { database: ctx.snapshot.database, tableId: t.id }, ctx.snapshot).effect === 'allow')
      : c.tables;
    const visibleTableIds = new Set(visibleTables.map((t) => t.id));
    const visibleOccurrences = isCustom ? c.occurrences.filter((o) => visibleTableIds.has(o.tableId)) : c.occurrences;
    const visibleOccIds = new Set(visibleOccurrences.map((o) => o.id));
    const visibleRelationships = isCustom
      ? c.relationships.filter((r) => visibleOccIds.has(r.leftOccurrenceId) && visibleOccIds.has(r.rightOccurrenceId))
      : c.relationships;
    return {
      tables: visibleTables.map((t) => {
        const tp = isCustom ? tablePolicyOf(ctx.principal.profile, t.id) : undefined;
        const fields = tp ? t.fields.filter((f) => isFieldReadable(tp, f.id)) : t.fields;
        return {
          id: t.id, name: t.name,
          fields: fields.map((f) => ({ id: f.id, name: f.name, type: f.type, kind: f.kind, repetitions: f.repetitions, global: f.global, validation: { required: f.required, unique: f.unique, alwaysValidate: f.alwaysValidate }, read: f.read.supported ? { status: 'supported' } : { status: 'unsupported', reason: f.read.reason } })),
        };
      }),
      occurrences: visibleOccurrences.map((o) => ({ id: o.id, name: o.name, tableId: o.tableId, local: o.local })),
      relationships: visibleRelationships.map((r) => ({ id: r.id, leftOccurrenceId: r.leftOccurrenceId, rightOccurrenceId: r.rightOccurrenceId, navigable: r.navigable, ...(r.refusal ? { refusal: r.refusal } : {}), predicates: r.navigable ? r.predicates.map((p) => ({ leftFieldId: p.leftFieldId, rightFieldId: p.rightFieldId, operator: p.operator })) : undefined })),
      layouts,
      ...(ctx.snapshot.presentation(ctx.cancellation).catalog().fileOptions ? { fileOptions: ctx.snapshot.presentation(ctx.cancellation).catalog().fileOptions } : {}),
      operations: { read: true, find: true, sort: true, write: this.writeAdmitted(ctx), inspect: this.designAdmitted(ctx), designWrite: this.designAdmitted(ctx) && (ctx.designWriteAllowed ?? !ctx.readOnly) },
    };
  }

  async layouts(ctx: ReadRequestContext) {
    const access = this.access(ctx);
    return this.budgeted(ctx, () => listLayouts(ctx.snapshot, access, ctx.cancellation));
  }

  async describeLayout(ctx: ReadRequestContext, id: number) {
    const access = this.access(ctx);
    const r = this.budgeted(ctx, () => renderModel(ctx.snapshot, access, id, ctx.cancellation));
    if (r.ok) return r.model;
    throw r.status === 404 ? notFound('No such layout') : denied('This layout is not available to this account');
  }

  /** A value-list descriptor (CP1); entries for a view context come from the CP2 service. */
  valueListDescriptor(ctx: ReadRequestContext, id: number) {
    const access = this.access(ctx);
    const v = this.budgeted(ctx, () => valueListFor(ctx.snapshot, access, id, ctx.cancellation));
    if (!v) throw notFound('No such value list');
    return v;
  }

  /**
   * Theme presentation (C1b B1): the read service's typed allowlist of style properties, unsupported list with
   * reasons and fidelity. Client admission is checked here first; the service itself serves only themes referenced
   * by layouts this principal can open. Budget, byte bound and generation are enforced at publication.
   */
  async theme(ctx: ReadRequestContext, id: number) {
    this.access(ctx);
    const service = this.need('themes');
    if (!service.theme) throw unsupported('themes', 'Theme presentation is not available in this build');
    return this.budgeted(ctx, () => service.theme!(ctx, id));
  }
  async openView(ctx: ReadRequestContext, request: unknown) { return this.need('views').openView(ctx, request); }
  async updateView(ctx: ReadRequestContext, viewId: string, change: unknown) { return this.need('views').updateView(ctx, viewId, change); }
  async jumpRecords(ctx: ReadRequestContext, viewId: string, target: 'last' | number) {
    const svc = this.need('views');
    if (!svc.jumpRecords) throw unsupported('jump', 'Direct record jumping is not available');
    return svc.jumpRecords(ctx, viewId, target);
  }
  async openRelated(ctx: ReadRequestContext, viewId: string, req: { recordId: number; occurrenceId: number; targetLayoutId?: number; pageSize?: number }) {
    const svc = this.need('views');
    if (!svc.openRelatedView) throw unsupported('related', 'Go to Related Record is not available');
    return svc.openRelatedView(ctx, viewId, req);
  }
  async records(ctx: ReadRequestContext, viewId: string, cursor?: string) { return this.need('views').readRecords(ctx, viewId, cursor); }
  async portal(ctx: ReadRequestContext, viewId: string, recordId: number, objectId: number, cursor?: string) { return this.need('views').readPortal(ctx, viewId, recordId, objectId, cursor); }
  async valueList(ctx: ReadRequestContext, viewId: string, listId: number, cursor?: string, recordId?: number) { return this.need('views').readValueList(ctx, viewId, listId, cursor, recordId); }
  async authorizePortalCreate(ctx: ReadRequestContext, viewId: string, recordId: number, objectId: number) {
    const svc = this.need('views');
    if (!svc.authorizePortalCreate) throw unsupported('portal', 'Portal row creation is not available');
    return svc.authorizePortalCreate(ctx, viewId, recordId, objectId);
  }
  async exportRecords(ctx: ReadRequestContext, viewId: string, format: 'csv' | 'tsv') {
    const svc = this.need('views');
    if (!svc.exportRecords) throw unsupported('export', 'Export records is not available');
    return svc.exportRecords(ctx, viewId, format);
  }
  async chartData(ctx: ReadRequestContext, viewId: string, objectId: number, recordId?: number) {
    const svc = this.need('views');
    if (!svc.readChartData) throw unsupported('chart', 'Chart data is not available');
    return svc.readChartData(ctx, viewId, objectId, recordId);
  }
  getViewFoundIds(scope: string, viewId: string, generation: number): readonly number[] | undefined {
    return this.service?.getViewFoundIds?.(scope, viewId, generation);
  }

  /**
   * B5 read-only evaluation of an existing calculation field with the target's persisted value withheld. Same order
   * as inspection: design admission first (uniform 403), then validation (400), then W5's evaluator (501 until it
   * exists). Accepts only integer ids; no formula text, replacement values or code.
   */
  evaluateWithheld(ctx: ReadRequestContext, params: Record<string, unknown>): unknown {
    const admitted = this.budgeted(ctx, () => designAdmission(ctx.snapshot, ctx.principal));
    if (!admitted.ok) {
      if (admitted.status === 410) throw new ClientError(410, 'stale-generation', 'The file changed since you signed in; sign in again');
      throw denied('Design inspection is not permitted for this account');
    }
    const allowed = new Set(['tableId', 'fieldId', 'recordId', 'occurrenceId', 'repetition']);
    const extra = Object.keys(params).filter((k) => !allowed.has(k));
    if (extra.length) throw invalid('evaluation accepts only tableId, fieldId, recordId, occurrenceId and repetition (no formulas or values)');
    const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : undefined);
    const tableId = int(params.tableId), fieldId = int(params.fieldId), recordId = int(params.recordId);
    if (tableId === undefined || fieldId === undefined || recordId === undefined) throw invalid('tableId, fieldId and recordId are required native ids');
    const occurrenceId = params.occurrenceId === undefined ? undefined : int(params.occurrenceId);
    if (params.occurrenceId !== undefined && occurrenceId === undefined) throw invalid('occurrenceId must be a native id');
    const repetition = params.repetition === undefined ? 1 : int(params.repetition);
    if (repetition === undefined || repetition < 1) throw invalid('repetition is 1-based');
    if (!this.withheld) throw unsupported('evaluate', 'Withheld calculation evaluation is not available in this build (src/calc/withheld.ts pending)');
    const ref: WithheldRef = { tableId, fieldId, recordId, repetition, ...(occurrenceId !== undefined ? { occurrenceId } : {}) };
    return this.budgeted(ctx, () => this.withheld!(ctx, admitted.access, ref));
  }

  /**
   * C1b B4d: the file's scripts for design-admitted principals ([{id, name, folder?}] in the file's script order,
   * folder = slash-joined folder path). Admission first (uniform 403). Paged with an opaque cursor bound to the
   * generation (410 on a stale cursor); page size is fixed at SCRIPT_PAGE.
   */
  listScripts(ctx: ReadRequestContext, cursor?: string): unknown {
    const admitted = this.budgeted(ctx, () => designAdmission(ctx.snapshot, ctx.principal));
    if (!admitted.ok) {
      if (admitted.status === 410) throw new ClientError(410, 'stale-generation', 'The file changed since you signed in; sign in again');
      throw denied('Design inspection is not permitted for this account');
    }
    const gen = ctx.snapshot.generation.token;
    let offset = 0;
    if (cursor !== undefined) {
      const m = typeof cursor === 'string' ? /^([0-9a-f]{12})-(\d{1,7})$/.exec(cursor) : null;
      if (!m) throw invalid('cursor is not one this server issued');
      if (m[1] !== gen) throw new ClientError(410, 'stale-cursor', 'This cursor belongs to an earlier generation of the file; list again');
      offset = Number(m[2]);
    }
    const all = this.budgeted(ctx, () => {
      const schema = ctx.snapshot.designSchema();
      const out: { id: number; name: string; folder?: string }[] = [];
      const seen = new Set<number>();
      const folders: string[] = [];
      for (const o of schema.scriptOrder ?? []) {
        ctx.cancellation.check();
        if (o.kind === 'folder') folders.push(o.name);
        else if (o.kind === 'folder-end') folders.pop();
        else if (o.kind === 'item' && !seen.has(o.id) && schema.scripts.some((x) => x.id === o.id)) {
          seen.add(o.id);
          out.push({ id: o.id, name: o.name, ...(folders.length ? { folder: folders.join('/') } : {}) });
        }
      }
      for (const sc of schema.scripts) if (!seen.has(sc.id)) out.push({ id: sc.id, name: sc.name });
      return out;
    });
    const page = all.slice(offset, offset + SCRIPT_PAGE);
    const next = offset + SCRIPT_PAGE < all.length ? `${gen}-${offset + SCRIPT_PAGE}` : undefined;
    return { total: all.length, offset, scripts: page, ...(next ? { nextCursor: next } : {}) };
  }

  /** Whether this principal holds design admission now (for capability reporting and MCP tool discovery). */
  designAdmitted(ctx: ReadRequestContext): boolean {
    return designAdmission(ctx.snapshot, ctx.principal).ok;
  }

  /** Whether this principal holds native record-write admission on the client channel now. */
  writeAdmitted(ctx: ReadRequestContext): boolean {
    if (ctx.readOnly) return false;
    if (ctx.principal.profile.kind === 'all-records') {
      return authorizeWritePolicy(ctx.snapshot, ctx.principal, 'update', 1).effect === 'allow';
    }
    if (ctx.principal.profile.kind === 'custom') {
      for (const t of ctx.snapshot.catalog().tables) {
        if (
          authorizeWritePolicy(ctx.snapshot, ctx.principal, 'create', t.id).effect === 'allow' ||
          authorizeWritePolicy(ctx.snapshot, ctx.principal, 'update', t.id).effect === 'allow' ||
          authorizeWritePolicy(ctx.snapshot, ctx.principal, 'delete', t.id).effect === 'allow'
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Design inspection (C1b B4). Order: (1) design admission from raw bytes, before any resource lookup — every denial
   * is the same 403 whether the resource exists, is unknown or is forged; (2) reference validation (field and
   * calculation need tableId: 400, never a first-match lookup); (3) the definition provider (404 for an unknown id).
   */
  inspect(ctx: ReadRequestContext, ref: { kind: string; nativeId: unknown; tableId?: unknown }): unknown {
    const admitted = this.budgeted(ctx, () => designAdmission(ctx.snapshot, ctx.principal));
    if (!admitted.ok) {
      if (admitted.status === 410) throw new ClientError(410, 'stale-generation', 'The file changed since you signed in; sign in again');
      throw denied('Design inspection is not permitted for this account');
    }
    if (!INSPECT_KINDS.has(ref.kind)) throw invalid('unknown inspection kind');
    const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : undefined);
    const nativeId = int(ref.nativeId);
    if (nativeId === undefined) throw invalid('nativeId must be a native numeric id');
    const needsTable = ref.kind === 'field' || ref.kind === 'calculation';
    const tableId = ref.tableId === undefined ? undefined : int(ref.tableId);
    if (needsTable && tableId === undefined) throw invalid(`${ref.kind} inspection needs a tableId (field ids are table-scoped)`);
    if (!needsTable && ref.tableId !== undefined) throw invalid(`${ref.kind} inspection takes no tableId`);
    if (!this.definitions) throw unsupported('inspect', 'Design definitions are not available in this build (src/read/inspect.ts pending)');
    const target: InspectRef = { kind: ref.kind as InspectKind, nativeId, ...(tableId !== undefined ? { tableId } : {}) };
    return this.budgeted(ctx, () => this.definitions!(ctx, admitted.access, target));
  }


  capabilities(ctx: ReadRequestContext): Record<string, unknown> {
    const canDesign = this.designAdmitted(ctx);
    const pres = presentationAccess(ctx.snapshot, ctx.principal);
    const canScripts = pres.ok && (pres.access.grants.raw.k17 === 'd7' || pres.access.grants.raw.k17 === 'd6');
    return {
      channel: 'client',
      principal: { layouts: ctx.principal.layouts?.kind ?? 'none', records: ctx.principal.profile.kind, devOverride: ctx.principal.devOverride },
      read: { catalog: true, presentation: true, views: !!this.service, portals: !!this.service, valueListEntries: !!this.service, valueListDescriptors: true },
      inspect: canDesign,
      write: this.writeAdmitted(ctx),
      designWrite: canDesign && (ctx.designWriteAllowed ?? !ctx.readOnly),
      scripts: canScripts,
      source: this.source,
    };
  }

  discardScope(scope: string): void {
    this.service?.discardScope?.(scope);
  }
}
