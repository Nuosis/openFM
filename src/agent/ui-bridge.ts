// MCP UI Navigation & Live Browser Co-Pilot Bridge.
//
// Supports two complementary modes under one strict principal & authorization boundary:
//   1. Headless MCP UI-Driver: stateful per-agent-scope window backed directly by ReadService,
//      executeLayoutButtonScript, and sessionGlobals (no browser required).
//   2. Live Browser Co-Pilot Sync: opt-in per-tab SSE stream (GET /api/client/v1/databases/:dbId/events)
//      plus authenticated ack/state endpoints so an MCP agent signed in as the SAME principal on the
//      SAME database can steer the user's open browser tab in real time.
import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Binding } from '../auth/sessions.ts';
import { authorize } from '../auth/authorize.ts';
import { isFieldReadable, tablePolicyOf } from '../auth/record-policy.ts';
import { ClientError, denied, invalid, notFound } from '../client-api/errors.ts';
import type { ReadRequestContext } from '../client-api/read-adapter.ts';
import { confirmBeforePublish, readAuthorized, useBinding, type Shared } from '../client-api/router.ts';
import { isRemoteBinding } from '../client-api/source.ts';
import { executeLayoutButtonScript, type RunButtonScriptResult } from '../native/script-run.ts';
import { cancellation } from '../native/types.ts';
import { parseGlobalInput, sessionGlobals } from '../read/session-globals.ts';

export const MAX_WINDOWS_PER_SCOPE = 4;
export const MAX_BROWSER_WINDOWS = 200;
export const MAX_HEADLESS_WINDOWS = 100;
export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const KEEPALIVE_MS = 25_000;

export type UiWorkspace = 'layouts' | 'scripts' | 'graph';
export type UiViewAs = 'form' | 'list' | 'table';

export interface UiButtonSummary {
  objectId: number;
  label: string;
  name?: string;
  actionKind: 'script' | 'layout' | 'related' | 'popover' | 'none';
  scriptName?: string;
  targetLayoutId?: number;
}

export interface UiStateSnapshot {
  mode: 'browser' | 'headless';
  windowId: string;
  workspace: UiWorkspace;
  layoutId?: number;
  layoutName?: string;
  viewAs?: UiViewAs;
  viewId?: string;
  foundCount?: number;
  totalCount?: number;
  currentIndex?: number;
  currentRecordId?: number | null;
  currentRecord?: Record<string, unknown> | null;
  availableButtons?: UiButtonSummary[];
  globalVariables?: Record<string, string>;
  lastDialog?: { title: string; message: string; buttons: string[] } | null;
  lastExitResult?: string | null;
  updatedAt: string;
}

interface PendingCommand {
  resolve: (v: { ok: true; result?: unknown; state?: UiStateSnapshot }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface BrowserWindowEntry {
  windowId: string;
  scope: string;
  principalKey: string;
  dbId: string;
  binding: Binding;
  res: ServerResponse;
  keepalive: ReturnType<typeof setInterval>;
  connectedAt: string;
  lastState: UiStateSnapshot;
  pending: Map<string, PendingCommand>;
}

interface HeadlessWindowEntry {
  scope: string;
  principalKey: string;
  layoutId?: number;
  layoutName?: string;
  viewId?: string;
  viewAs?: UiViewAs;
  foundCount: number;
  totalCount?: number;
  offset: number;
  index: number;
  records: any[];
  currentRecordId: number | null;
  globalVariables: Record<string, string>;
  lastDialog: { title: string; message: string; buttons: string[] } | null;
  lastExitResult: string | null;
  updatedAt: string;
}

export function principalKeyOf(binding: Binding): string {
  return [
    binding.sourceKind ?? 'local',
    binding.sourceLabel ?? '',
    binding.database.toLowerCase(),
    String(binding.principal.accountId),
    String(binding.principal.privilegeSetId),
  ].join('|');
}

function sanitizeBrowserState(windowId: string, raw: unknown): UiStateSnapshot {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const ws: UiWorkspace = o.workspace === 'scripts' || o.workspace === 'graph' ? o.workspace : 'layouts';
  const va: UiViewAs | undefined = o.viewAs === 'form' || o.viewAs === 'list' || o.viewAs === 'table' ? o.viewAs : undefined;
  const out: UiStateSnapshot = {
    mode: 'browser',
    windowId,
    workspace: ws,
    updatedAt: new Date().toISOString(),
  };
  if (typeof o.layoutId === 'number' && Number.isInteger(o.layoutId)) out.layoutId = o.layoutId;
  if (typeof o.layoutName === 'string') out.layoutName = o.layoutName.slice(0, 255);
  if (va) out.viewAs = va;
  if (typeof o.viewId === 'string') out.viewId = o.viewId.slice(0, 128);
  if (typeof o.foundCount === 'number' && Number.isFinite(o.foundCount)) out.foundCount = o.foundCount;
  if (typeof o.totalCount === 'number' && Number.isFinite(o.totalCount)) out.totalCount = o.totalCount;
  if (typeof o.currentIndex === 'number' && Number.isFinite(o.currentIndex)) out.currentIndex = o.currentIndex;
  if (typeof o.currentRecordId === 'number' && Number.isInteger(o.currentRecordId)) out.currentRecordId = o.currentRecordId;
  else if (o.currentRecordId === null) out.currentRecordId = null;
  if (o.currentRecord && typeof o.currentRecord === 'object' && !Array.isArray(o.currentRecord)) {
    const rec: Record<string, unknown> = {};
    let n = 0;
    for (const [k, v] of Object.entries(o.currentRecord as Record<string, unknown>)) {
      if (++n > 100) break;
      rec[k.slice(0, 128)] = typeof v === 'string' ? v.slice(0, 2000) : (typeof v === 'number' || typeof v === 'boolean' || v === null ? v : String(v).slice(0, 2000));
    }
    out.currentRecord = rec;
  } else if (o.currentRecord === null) {
    out.currentRecord = null;
  }
  if (Array.isArray(o.availableButtons)) {
    const btns: UiButtonSummary[] = [];
    for (const b of o.availableButtons.slice(0, 100)) {
      if (!b || typeof b !== 'object') continue;
      const bo = b as Record<string, unknown>;
      if (typeof bo.objectId !== 'number' || !Number.isInteger(bo.objectId)) continue;
      const ak = bo.actionKind;
      const actionKind: UiButtonSummary['actionKind'] = ak === 'script' || ak === 'layout' || ak === 'related' || ak === 'popover' ? ak : 'none';
      btns.push({
        objectId: bo.objectId,
        label: typeof bo.label === 'string' ? bo.label.slice(0, 200) : '',
        ...(typeof bo.name === 'string' && bo.name ? { name: bo.name.slice(0, 200) } : {}),
        actionKind,
        ...(typeof bo.scriptName === 'string' && bo.scriptName ? { scriptName: bo.scriptName.slice(0, 200) } : {}),
        ...(typeof bo.targetLayoutId === 'number' && Number.isInteger(bo.targetLayoutId) ? { targetLayoutId: bo.targetLayoutId } : {}),
      });
    }
    out.availableButtons = btns;
  }
  if (o.globalVariables && typeof o.globalVariables === 'object' && !Array.isArray(o.globalVariables)) {
    const gv: Record<string, string> = {};
    let n = 0;
    for (const [k, v] of Object.entries(o.globalVariables as Record<string, unknown>)) {
      if (++n > 100) break;
      if (typeof v === 'string') gv[k.slice(0, 128)] = v.slice(0, 2000);
    }
    out.globalVariables = gv;
  }
  if (o.lastDialog && typeof o.lastDialog === 'object' && !Array.isArray(o.lastDialog)) {
    const d = o.lastDialog as Record<string, unknown>;
    out.lastDialog = {
      title: typeof d.title === 'string' ? d.title.slice(0, 500) : '',
      message: typeof d.message === 'string' ? d.message.slice(0, 4000) : '',
      buttons: Array.isArray(d.buttons) ? d.buttons.filter((x): x is string => typeof x === 'string').slice(0, 6) : [],
    };
  }
  if (typeof o.lastExitResult === 'string') out.lastExitResult = o.lastExitResult.slice(0, 4000);
  return out;
}

function writeSse(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // stream closing; cleanup runs on close event
  }
}

export class UiNavigationBridge {
  private readonly browserWindows = new Map<string, BrowserWindowEntry>();
  private readonly headlessWindows = new Map<string, HeadlessWindowEntry>();

  /** Register an opt-in browser tab SSE connection for `binding`. Caller must have authenticated the browser session. */
  registerBrowserWindow(binding: Binding, req: IncomingMessage, res: ServerResponse): string {
    let scopeCount = 0;
    for (const w of this.browserWindows.values()) {
      if (w.scope === binding.scope) scopeCount++;
    }
    if (scopeCount >= MAX_WINDOWS_PER_SCOPE) {
      throw new ClientError(429, 'resource-limit', `At most ${MAX_WINDOWS_PER_SCOPE} agent-controlled windows may be attached per file session`);
    }
    if (this.browserWindows.size >= MAX_BROWSER_WINDOWS) {
      throw new ClientError(429, 'resource-limit', 'Too many attached browser windows on this server');
    }
    const windowId = `win_${randomBytes(9).toString('base64url')}`;
    const now = new Date().toISOString();
    req.socket?.setTimeout(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.flushHeaders?.();
    const keepalive = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(': ping\n\n');
      } catch {
        // handled by close
      }
    }, KEEPALIVE_MS);
    keepalive.unref();

    const entry: BrowserWindowEntry = {
      windowId,
      scope: binding.scope,
      principalKey: principalKeyOf(binding),
      dbId: binding.dbId,
      binding,
      res,
      keepalive,
      connectedAt: now,
      lastState: { mode: 'browser', windowId, workspace: 'layouts', updatedAt: now },
      pending: new Map(),
    };
    this.browserWindows.set(windowId, entry);

    const cleanup = () => {
      const cur = this.browserWindows.get(windowId);
      if (!cur) return;
      this.browserWindows.delete(windowId);
      clearInterval(cur.keepalive);
      for (const [, p] of cur.pending) {
        clearTimeout(p.timer);
        p.reject(new ClientError(410, 'window-disconnected', 'Attached browser window disconnected'));
      }
      cur.pending.clear();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    writeSse(res, 'ready', { windowId, dbId: binding.dbId });
    return windowId;
  }

  /** Browser tab posts command completion ack (authenticated + scope-checked). */
  ackCommand(scope: string, windowId: string, body: Record<string, unknown>): { acknowledged: true } {
    const win = this.browserWindows.get(windowId);
    if (!win || win.scope !== scope) throw notFound('No such attached window');
    const cmdId = body.cmdId;
    if (typeof cmdId !== 'string' || !cmdId || cmdId.length > 100) throw invalid('cmdId is required');
    const pending = win.pending.get(cmdId);
    if (!pending) throw notFound('No pending command with that cmdId');
    win.pending.delete(cmdId);
    clearTimeout(pending.timer);
    if (body.state !== undefined) {
      win.lastState = sanitizeBrowserState(windowId, body.state);
    }
    if (body.ok === true) {
      pending.resolve({ ok: true, result: body.result, state: win.lastState });
    } else {
      const errObj = body.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : {};
      const code = typeof errObj.code === 'string' && errObj.code ? errObj.code.slice(0, 80) : 'window-command-failed';
      const msg = typeof errObj.message === 'string' && errObj.message ? errObj.message.slice(0, 500) : 'Browser window rejected the command';
      const status = code === 'unsaved-draft' ? 409 : code === 'not-found' ? 404 : code === 'ambiguous' || code === 'invalid-request' ? 400 : code === 'unsupported' ? 501 : 400;
      pending.reject(new ClientError(status, code, msg));
    }
    return { acknowledged: true };
  }

  /** Browser tab posts state heartbeat when user navigates manually. */
  updateBrowserState(scope: string, windowId: string, body: Record<string, unknown>): { ok: true } {
    const win = this.browserWindows.get(windowId);
    if (!win || win.scope !== scope) throw notFound('No such attached window');
    win.lastState = sanitizeBrowserState(windowId, body.state ?? body);
    return { ok: true };
  }

  /** Detach a browser window explicitly (requested by browser or agent). */
  detachBrowserWindow(windowId: string, reason: string): boolean {
    const win = this.browserWindows.get(windowId);
    if (!win) return false;
    this.browserWindows.delete(windowId);
    clearInterval(win.keepalive);
    for (const [, p] of win.pending) {
      clearTimeout(p.timer);
      p.reject(new ClientError(410, 'window-disconnected', `Attached browser window detached (${reason})`));
    }
    win.pending.clear();
    writeSse(win.res, 'detach', { reason });
    try {
      if (!win.res.writableEnded && !win.res.destroyed) win.res.end();
    } catch {
      // ignore
    }
    return true;
  }

  /** Validate that a browser window's binding is still on the current generation for `agentBinding`. Detaches stale windows. */
  private isWindowCurrentFor(s: Shared, win: BrowserWindowEntry, agentBinding: Binding): boolean {
    if (win.res.writableEnded || win.res.destroyed) {
      this.browserWindows.delete(win.windowId);
      return false;
    }
    if (isRemoteBinding(win.binding)) {
      const handle = s.fmsWire?.getBindingHandle(win.binding);
      if (!handle || handle.snapshot.generation.seq !== win.binding.generation) {
        this.detachBrowserWindow(win.windowId, 'stale-generation');
        return false;
      }
      if (s.fmsWire?.isBindingDesignDirty(win.binding)) {
        // Stale cached remote layout/catalog — do not serve stale snapshot state until refreshed.
        return false;
      }
      return true;
    }
    const hostStatus = s.host.status().find((d) => d.name.toLowerCase() === win.binding.database.toLowerCase());
    if (!hostStatus || hostStatus.refused || hostStatus.generation !== win.binding.generation || win.binding.generation !== agentBinding.generation) {
      this.detachBrowserWindow(win.windowId, 'stale-generation');
      return false;
    }
    return true;
  }

  /** List all current browser windows owned by the same principal + the caller's own headless window if open. */
  listWindowsFor(s: Shared, binding: Binding): {
    browserWindows: Array<UiStateSnapshot & { connectedAt: string }>;
    headlessWindow: UiStateSnapshot | null;
  } {
    const pk = principalKeyOf(binding);
    const browserWindows: Array<UiStateSnapshot & { connectedAt: string }> = [];
    for (const w of [...this.browserWindows.values()]) {
      if (w.principalKey !== pk) continue;
      if (!this.isWindowCurrentFor(s, w, binding)) continue;
      browserWindows.push({ ...w.lastState, connectedAt: w.connectedAt });
    }
    const hl = this.headlessWindows.get(binding.scope);
    const headlessWindow: UiStateSnapshot | null = hl ? {
      mode: 'headless',
      windowId: 'headless',
      workspace: 'layouts',
      ...(hl.layoutId !== undefined ? { layoutId: hl.layoutId } : {}),
      ...(hl.layoutName !== undefined ? { layoutName: hl.layoutName } : {}),
      ...(hl.viewAs !== undefined ? { viewAs: hl.viewAs } : {}),
      ...(hl.viewId !== undefined ? { viewId: hl.viewId } : {}),
      foundCount: hl.foundCount,
      ...(hl.totalCount !== undefined ? { totalCount: hl.totalCount } : {}),
      currentIndex: hl.records.length ? hl.offset + hl.index + 1 : 0,
      currentRecordId: hl.currentRecordId,
      globalVariables: { ...hl.globalVariables },
      lastDialog: hl.lastDialog,
      lastExitResult: hl.lastExitResult,
      updatedAt: hl.updatedAt,
    } : null;
    return { browserWindows, headlessWindow };
  }

  /** Find a current attached browser window visible to `binding` (same principal & current generation). */
  private getAuthorizedBrowserWindow(s: Shared, binding: Binding, windowId: string): BrowserWindowEntry | undefined {
    const win = this.browserWindows.get(windowId);
    if (!win) return undefined;
    if (win.principalKey !== principalKeyOf(binding)) return undefined;
    if (!this.isWindowCurrentFor(s, win, binding)) return undefined;
    return win;
  }

  /** Send a command over SSE to an attached browser window and wait for its ack. */
  dispatchToBrowser(
    s: Shared,
    binding: Binding,
    windowId: string,
    action: string,
    params: Record<string, unknown>,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<{ ok: true; result?: unknown; state?: UiStateSnapshot }> {
    const win = this.getAuthorizedBrowserWindow(s, binding, windowId);
    if (!win) throw notFound('Window not found or no longer attached');
    const cmdId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        win.pending.delete(cmdId);
        reject(new ClientError(504, 'window-timeout', `Attached browser window did not respond within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      win.pending.set(cmdId, { resolve, reject, timer });
      writeSse(win.res, 'command', { cmdId, action, params });
    });
  }

  /** Notify all attached browser windows on the same database/source that a non-security design change committed. */
  notifyDesignChanged(binding: Binding, detail: { generation: number; ops?: readonly string[] }): void {
    const dbKey = `${binding.sourceKind ?? 'local'}|${binding.sourceLabel ?? ''}|${binding.database.toLowerCase()}`;
    for (const win of this.browserWindows.values()) {
      const winKey = `${win.binding.sourceKind ?? 'local'}|${win.binding.sourceLabel ?? ''}|${win.binding.database.toLowerCase()}`;
      if (winKey !== dbKey) continue;
      writeSse(win.res, 'design_changed', { generation: detail.generation, ...(detail.ops ? { ops: detail.ops } : {}) });
    }
  }

  /**
   * Keep bridge state aligned when a binding rotates its own scope (after a local write or refresh):
   * migrates the active headless window AND updates any attached browser windows owned by that same binding.
   */
  migrateScope(oldScope: string, nextScope: string): void {
    if (!oldScope || !nextScope || oldScope === nextScope) return;
    const hl = this.headlessWindows.get(oldScope);
    if (hl) {
      this.headlessWindows.delete(oldScope);
      hl.scope = nextScope;
      // Old scope's server views were discarded; force lazy view recreation on the next headless call.
      hl.viewId = undefined;
      this.headlessWindows.set(nextScope, hl);
    }
    for (const win of this.browserWindows.values()) {
      if (win.scope === oldScope) {
        win.scope = nextScope;
      }
    }
  }

  /** Get or create the agent's headless window (LRU bounded). */
  getOrCreateHeadless(binding: Binding): HeadlessWindowEntry {
    let hl = this.headlessWindows.get(binding.scope);
    if (hl) {
      // refresh LRU order
      this.headlessWindows.delete(binding.scope);
      this.headlessWindows.set(binding.scope, hl);
      return hl;
    }
    if (this.headlessWindows.size >= MAX_HEADLESS_WINDOWS) {
      const oldest = this.headlessWindows.keys().next().value;
      if (oldest !== undefined) this.headlessWindows.delete(oldest);
    }
    hl = {
      scope: binding.scope,
      principalKey: principalKeyOf(binding),
      foundCount: 0,
      offset: 0,
      index: 0,
      records: [],
      currentRecordId: null,
      globalVariables: {},
      lastDialog: null,
      lastExitResult: null,
      updatedAt: new Date().toISOString(),
    };
    this.headlessWindows.set(binding.scope, hl);
    return hl;
  }

  deleteHeadless(scope: string): boolean {
    return this.headlessWindows.delete(scope);
  }

  /** Dispose all browser and headless windows belonging to `scope` (called on binding sign-out / expiry / eviction). */
  disposeScope(scope: string): void {
    this.headlessWindows.delete(scope);
    const toDetach: string[] = [];
    for (const [wid, win] of this.browserWindows) {
      if (win.scope === scope) toDetach.push(wid);
    }
    for (const wid of toDetach) this.detachBrowserWindow(wid, 'session-disposed');
  }

  /** Close all SSE streams and clear all state (server shutdown). */
  closeAll(): void {
    for (const wid of [...this.browserWindows.keys()]) {
      this.detachBrowserWindow(wid, 'server-stopping');
    }
    this.headlessWindows.clear();
  }
}

export const defaultUiBridge = new UiNavigationBridge();
export const uiBridgeOf = (s: Shared): UiNavigationBridge => s.uiBridge ?? defaultUiBridge;

// ---- Helpers for headless UI execution & shared layout/button/global resolution ----

function walkObjects(objects: any[] | undefined, out: any[] = []): any[] {
  for (const o of objects ?? []) {
    out.push(o);
    if (o.children?.length && o.kind !== 'portal') walkObjects(o.children, out);
  }
  return out;
}

function summarizeRecord(model: any, catalog: any, rec: any): Record<string, unknown> | null {
  if (!rec) return null;
  const occNames = new Map<number, string>((catalog?.occurrences ?? []).map((o: any) => [o.id, o.name]));
  const fieldNames = new Map<string, string>();
  for (const t of catalog?.tables ?? []) {
    for (const f of t.fields ?? []) fieldNames.set(`${t.id}:${f.id}`, f.name);
  }
  const hidden = new Set<number>(Array.isArray(rec.hidden) ? rec.hidden : []);
  const out: Record<string, unknown> = {};
  for (const o of walkObjects(model?.objects)) {
    if (o.kind !== 'field' || !o.binding || hidden.has(o.id)) continue;
    const cell = rec.cells?.[String(o.id)];
    if (!cell || cell.status !== 'value') continue;
    const b = o.binding;
    const fname = fieldNames.get(`${b.tableId}:${b.fieldId}`) ?? `field_${b.fieldId}`;
    const label = b.occurrenceId === model.occurrenceId ? fname : `${occNames.get(b.occurrenceId) ?? b.occurrenceId}::${fname}`;
    if (!(label in out)) out[label] = cell.display ?? cell.value ?? '';
  }
  return out;
}

function listVisibleButtons(model: any, rec: any): { summaries: UiButtonSummary[]; objects: any[] } {
  const hidden = new Set<number>(Array.isArray(rec?.hidden) ? rec.hidden : []);
  const summaries: UiButtonSummary[] = [];
  const objects: any[] = [];
  for (const o of walkObjects(model?.objects)) {
    if (o.kind !== 'button' && o.kind !== 'popover-button') continue;
    if (o.capability?.status !== 'supported') continue;
    if (o.hide?.kind === 'constant' && o.hide.hidden) continue;
    if (o.hide?.kind === 'undecoded') continue;
    if (hidden.has(o.id)) continue;
    const extraLabel = rec?.extras?.[String(o.id)]?.buttonLabel;
    const label = String(extraLabel ?? o.text ?? o.name ?? o.action?.scriptName ?? '').trim();
    const actionKind: UiButtonSummary['actionKind'] = o.kind === 'popover-button'
      ? 'popover'
      : o.action?.step === 'Perform Script' && o.action.scriptId !== undefined
        ? 'script'
        : o.action?.navigation?.kind === 'layout'
          ? 'layout'
          : o.action?.navigation?.kind === 'related'
            ? 'related'
            : 'none';
    objects.push(o);
    summaries.push({
      objectId: o.id,
      label,
      ...(o.name ? { name: o.name } : {}),
      actionKind,
      ...(o.action?.scriptName ? { scriptName: o.action.scriptName } : {}),
      ...(o.action?.navigation?.kind === 'layout' ? { targetLayoutId: o.action.navigation.layoutId } : {}),
    });
  }
  return { summaries, objects };
}

function commitPending<T extends { page: any; commit: () => boolean; rollback: () => void }>(
  s: Shared,
  binding: Binding,
  snapshot: ReadRequestContext['snapshot'],
  drop: () => void,
  pending: T,
): T['page'] {
  try {
    confirmBeforePublish(s, snapshot, drop, binding);
    if (!pending.commit()) throw new ClientError(409, 'view-revision-conflict', 'The view changed concurrently; retry');
    return pending.page;
  } catch (e) {
    pending.rollback();
    throw e;
  }
}

async function resolveAuthorizedLayout(
  s: Shared,
  rc: ReadRequestContext,
  args: Record<string, unknown>,
): Promise<{ id: number; name: string }> {
  const layouts = (await s.ops.layouts(rc)) as Array<{ id: number; name: string; capability?: { status: string } }>;
  const hasId = args.layoutId !== undefined;
  const hasName = args.layoutName !== undefined;
  if (!hasId && !hasName) throw invalid('Specify layoutId or layoutName');
  if (hasId) {
    if (!Number.isInteger(args.layoutId) || (args.layoutId as number) <= 0) throw invalid('layoutId must be a positive integer');
    const hit = layouts.find((l) => l.id === args.layoutId);
    if (!hit) throw notFound(`Layout ${args.layoutId} not found or not accessible`);
    if (hit.capability && hit.capability.status !== 'supported') throw new ClientError(501, 'unsupported', `Layout ${hit.id} (${hit.name}) is not supported`);
    return { id: hit.id, name: hit.name };
  }
  if (typeof args.layoutName !== 'string' || !args.layoutName.trim()) throw invalid('layoutName must be a non-empty string');
  const wanted = args.layoutName.trim();
  const exact = layouts.filter((l) => l.name === wanted);
  const matches = exact.length ? exact : layouts.filter((l) => l.name.toLowerCase() === wanted.toLowerCase());
  if (!matches.length) throw notFound(`Layout "${wanted}" not found or not accessible`);
  if (matches.length > 1) {
    throw invalid(`Ambiguous layoutName "${wanted}" matches ids: ${matches.map((m) => m.id).join(', ')}`);
  }
  const hit = matches[0];
  if (hit.capability && hit.capability.status !== 'supported') throw new ClientError(501, 'unsupported', `Layout ${hit.id} (${hit.name}) is not supported`);
  return { id: hit.id, name: hit.name };
}

function buildHeadlessSnapshot(hl: HeadlessWindowEntry, model: any, catalog: any): UiStateSnapshot {
  const curRec = hl.records[hl.index];
  const buttons = model ? listVisibleButtons(model, curRec).summaries : [];
  return {
    mode: 'headless',
    windowId: 'headless',
    workspace: 'layouts',
    ...(hl.layoutId !== undefined ? { layoutId: hl.layoutId } : {}),
    ...(hl.layoutName !== undefined ? { layoutName: hl.layoutName } : {}),
    ...(hl.viewAs !== undefined ? { viewAs: hl.viewAs } : {}),
    ...(hl.viewId !== undefined ? { viewId: hl.viewId } : {}),
    foundCount: hl.foundCount,
    ...(hl.totalCount !== undefined ? { totalCount: hl.totalCount } : {}),
    currentIndex: hl.records.length ? hl.offset + hl.index + 1 : 0,
    currentRecordId: curRec?.recordId ?? hl.currentRecordId,
    currentRecord: model ? summarizeRecord(model, catalog, curRec) : null,
    availableButtons: buttons,
    globalVariables: { ...hl.globalVariables },
    lastDialog: hl.lastDialog,
    lastExitResult: hl.lastExitResult,
    updatedAt: hl.updatedAt,
  };
}

function applyPageToHeadless(hl: HeadlessWindowEntry, page: any, focusIndex?: number): void {
  hl.viewId = page.viewId ?? hl.viewId;
  hl.foundCount = page.foundCount ?? (Array.isArray(page.records) ? page.records.length : 0);
  hl.totalCount = page.totalCount;
  hl.offset = page.offset ?? 0;
  hl.records = Array.isArray(page.records) ? page.records : [];
  hl.index = focusIndex !== undefined
    ? Math.max(0, Math.min(hl.records.length - 1, focusIndex))
    : 0;
  hl.currentRecordId = hl.records[hl.index]?.recordId ?? page.currentRecordId ?? null;
  hl.updatedAt = new Date().toISOString();
}

async function ensureHeadlessView(
  s: Shared,
  binding: Binding,
  rc: ReadRequestContext,
  drop: () => void,
  hl: HeadlessWindowEntry,
): Promise<void> {
  if (hl.layoutId === undefined || hl.viewId) return;
  const keepRecId = hl.currentRecordId;
  const pending = await s.ops.openView(rc, { layoutId: hl.layoutId, find: null, sort: [], pageSize: 50 });
  const page = commitPending(s, binding, rc.snapshot, drop, pending);
  const idx = keepRecId !== null ? page.records.findIndex((r: any) => r.recordId === keepRecId) : 0;
  applyPageToHeadless(hl, page, idx >= 0 ? idx : 0);
}

export async function dispatchUiNavigationTool(
  s: Shared,
  binding: Binding,
  toolName: string,
  rawArgs: Record<string, unknown>,
  ctx: { requestId: string; route: string; db?: string; account?: string; generation?: number },
  drop: () => void,
): Promise<unknown> {
  const bridge = uiBridgeOf(s);

  const makeRc = (lease: ReturnType<typeof useBinding>): ReadRequestContext => {
    const remote = isRemoteBinding(binding);
    const readOnly = s.config.readOnly === true || (!remote && s.host.config(binding.database)?.readOnly === true);
    const rtCfg = remote ? s.fmsWire?.getRuntimeConfig(binding) : undefined;
    return {
      snapshot: lease.snapshot,
      principal: binding.principal,
      requestId: ctx.requestId,
      cancellation: cancellation(s.config.limits.requestMs),
      scope: binding.scope,
      readOnly,
      ...(rtCfg ? { remoteRuntime: rtCfg } : {}),
    };
  };

  // Validate read admission first for every UI navigation tool.
  if (toolName === 'ui_list_windows') {
    const lease = useBinding(s, binding, ctx, drop);
    try {
      readAuthorized(s, binding.principal, ctx);
      const rc = makeRc(lease);
      s.ops.access(rc);
      confirmBeforePublish(s, lease.snapshot, drop, binding);
      return bridge.listWindowsFor(s, binding);
    } finally {
      lease.release();
    }
  }

  const targetWinId = rawArgs.windowId;
  if (targetWinId !== undefined && (typeof targetWinId !== 'string' || !targetWinId || targetWinId.length > 80)) {
    throw invalid('windowId must be a non-empty string');
  }

  // ---- Branch A: Live Browser Window Steering ----
  if (typeof targetWinId === 'string' && targetWinId !== 'headless') {
    const lease = useBinding(s, binding, ctx, drop);
    let action = '';
    let params: Record<string, unknown> = {};
    try {
      readAuthorized(s, binding.principal, ctx);
      const rc = makeRc(lease);
      s.ops.access(rc);
      if (toolName === 'ui_close_window') {
        const win = bridge.listWindowsFor(s, binding).browserWindows.find((w) => w.windowId === targetWinId);
        if (!win) throw notFound('Window not found or no longer attached');
        bridge.detachBrowserWindow(targetWinId, 'closed-by-agent');
        return { closed: true, windowId: targetWinId };
      }
      if (toolName === 'ui_get_state') {
        action = 'get_state';
        params = {};
      } else if (toolName === 'ui_open_layout') {
        const lay = await resolveAuthorizedLayout(s, rc, rawArgs);
        const va = rawArgs.viewAs;
        if (va !== undefined && va !== 'form' && va !== 'list' && va !== 'table') throw invalid('viewAs must be form, list, or table');
        if (va !== undefined) {
          const layModel: any = await s.ops.describeLayout(rc, lay.id);
          if (Array.isArray(layModel?.viewsAllowed) && layModel.viewsAllowed.length && !layModel.viewsAllowed.includes(va)) {
            throw invalid(`Layout ${lay.id} does not allow ${va} view`);
          }
        }
        action = 'open_layout';
        params = { layoutId: lay.id, ...(va ? { viewAs: va } : {}) };
      } else if (toolName === 'ui_find') {
        action = 'find';
        params = {
          ...(rawArgs.find !== undefined ? { find: rawArgs.find } : {}),
          ...(rawArgs.quickFind !== undefined ? { quickFind: rawArgs.quickFind } : {}),
          ...(rawArgs.multiFind !== undefined ? { multiFind: rawArgs.multiFind } : {}),
          ...(rawArgs.omitCurrentRecord === true ? { omitCurrentRecord: true } : {}),
          ...(rawArgs.showOmitted === true ? { showOmitted: true } : {}),
          ...(rawArgs.showAll === true ? { showAll: true } : {}),
          ...(rawArgs.sort !== undefined ? { sort: rawArgs.sort } : {}),
        };
      } else if (toolName === 'ui_go_to_record') {
        if (rawArgs.target === undefined && rawArgs.recordId === undefined) throw invalid('Specify target or recordId');
        action = 'go_to_record';
        params = {
          ...(rawArgs.target !== undefined ? { target: rawArgs.target } : {}),
          ...(rawArgs.recordId !== undefined ? { recordId: rawArgs.recordId } : {}),
        };
      } else if (toolName === 'ui_click_button') {
        if (rawArgs.objectId === undefined && rawArgs.label === undefined && rawArgs.name === undefined) {
          throw invalid('Specify objectId, label, or name');
        }
        action = 'click_button';
        params = {
          ...(rawArgs.objectId !== undefined ? { objectId: rawArgs.objectId } : {}),
          ...(rawArgs.label !== undefined ? { label: rawArgs.label } : {}),
          ...(rawArgs.name !== undefined ? { name: rawArgs.name } : {}),
        };
      } else if (toolName === 'ui_set_view_as') {
        const va = rawArgs.viewAs;
        if (va !== 'form' && va !== 'list' && va !== 'table') throw invalid('viewAs must be form, list, or table');
        action = 'set_view_as';
        params = { viewAs: va };
      } else if (toolName === 'ui_set_global') {
        const resolved = resolveGlobalTarget(lease.snapshot, binding, rawArgs);
        action = 'set_global';
        params = {
          tableId: resolved.tableId,
          fieldId: resolved.fieldId,
          value: resolved.rawValue,
          repetition: resolved.repetition,
        };
      } else if (toolName === 'ui_open_workspace') {
        const ws = rawArgs.workspace;
        if (ws !== 'layouts' && ws !== 'scripts' && ws !== 'graph') throw invalid('workspace must be layouts, scripts, or graph');
        if (rawArgs.dbTab !== undefined && rawArgs.dbTab !== 'tables' && rawArgs.dbTab !== 'fields' && rawArgs.dbTab !== 'relationships') {
          throw invalid('dbTab must be tables, fields, or relationships');
        }
        action = 'open_workspace';
        params = {
          workspace: ws,
          ...(rawArgs.scriptId !== undefined ? { scriptId: rawArgs.scriptId } : {}),
          ...(rawArgs.occurrenceId !== undefined ? { occurrenceId: rawArgs.occurrenceId } : {}),
          ...(rawArgs.dbTab !== undefined ? { dbTab: rawArgs.dbTab } : {}),
        };
      } else {
        throw notFound(`Unknown UI tool: ${toolName}`);
      }
      confirmBeforePublish(s, lease.snapshot, drop, binding);
    } finally {
      lease.release();
    }
    const ack = await bridge.dispatchToBrowser(s, binding, targetWinId, action, params);
    return {
      ...(ack.result && typeof ack.result === 'object' ? (ack.result as Record<string, unknown>) : {}),
      state: ack.state,
    };
  }

  // ---- Branch B: Headless MCP UI-Driver ----
  if (toolName === 'ui_close_window') {
    return { closed: bridge.deleteHeadless(binding.scope), windowId: 'headless' };
  }
  if (toolName === 'ui_open_workspace') {
    throw new ClientError(400, 'invalid-request', 'ui_open_workspace requires an attached browser windowId (use ui_list_windows to find one)');
  }

  // Handle ui_click_button carefully because Perform Script needs to release the lease before calling executeLayoutButtonScript.
  if (toolName === 'ui_click_button') {
    return await executeHeadlessClickButton(s, binding, bridge, rawArgs, ctx, drop, makeRc);
  }

  const lease = useBinding(s, binding, ctx, drop);
  try {
    readAuthorized(s, binding.principal, ctx);
    const rc = makeRc(lease);
    s.ops.access(rc);
    const hl = bridge.getOrCreateHeadless(binding);
    const catalog = await s.ops.catalog(rc);

    if (toolName === 'ui_get_state') {
      if (hl.layoutId !== undefined && !hl.viewId) {
        await ensureHeadlessView(s, binding, rc, drop, hl);
      }
      const model = hl.layoutId !== undefined ? await s.ops.describeLayout(rc, hl.layoutId) : undefined;
      confirmBeforePublish(s, lease.snapshot, drop, binding);
      return { state: buildHeadlessSnapshot(hl, model, catalog) };
    }

    if (toolName === 'ui_open_layout') {
      const lay = await resolveAuthorizedLayout(s, rc, rawArgs);
      const va = rawArgs.viewAs;
      if (va !== undefined && va !== 'form' && va !== 'list' && va !== 'table') throw invalid('viewAs must be form, list, or table');
      const model: any = await s.ops.describeLayout(rc, lay.id);
      if (va !== undefined && Array.isArray(model.viewsAllowed) && model.viewsAllowed.length && !model.viewsAllowed.includes(va)) {
        throw invalid(`Layout ${lay.id} does not allow ${va} view`);
      }
      const pending = await s.ops.openView(rc, { layoutId: lay.id, find: null, sort: [], pageSize: 50 });
      const page = commitPending(s, binding, lease.snapshot, drop, pending);
      hl.layoutId = lay.id;
      hl.layoutName = lay.name;
      hl.viewAs = (va as UiViewAs | undefined) ?? model.view ?? 'form';
      applyPageToHeadless(hl, page, 0);
      return { state: buildHeadlessSnapshot(hl, model, catalog) };
    }

    if (hl.layoutId === undefined) {
      throw invalid('No layout is open in this headless window; call ui_open_layout first');
    }
    await ensureHeadlessView(s, binding, rc, drop, hl);
    const model: any = await s.ops.describeLayout(rc, hl.layoutId);

    if (toolName === 'ui_set_view_as') {
      const va = rawArgs.viewAs;
      if (va !== 'form' && va !== 'list' && va !== 'table') throw invalid('viewAs must be form, list, or table');
      if (Array.isArray(model.viewsAllowed) && model.viewsAllowed.length && !model.viewsAllowed.includes(va)) {
        throw invalid(`Layout ${hl.layoutId} does not allow ${va} view`);
      }
      hl.viewAs = va;
      hl.updatedAt = new Date().toISOString();
      confirmBeforePublish(s, lease.snapshot, drop, binding);
      return { state: buildHeadlessSnapshot(hl, model, catalog) };
    }

    if (toolName === 'ui_find') {
      const change: Record<string, unknown> = {};
      if (rawArgs.showAll === true) {
        change.showAll = true;
      } else if (rawArgs.omitCurrentRecord === true) {
        const curId = hl.records[hl.index]?.recordId ?? hl.currentRecordId;
        if (curId === null || curId === undefined) throw invalid('No current record to omit');
        change.omitRecordId = curId;
      } else if (rawArgs.showOmitted === true) {
        change.showOmitted = true;
      } else if (rawArgs.multiFind !== undefined) {
        change.multiFind = rawArgs.multiFind;
      } else {
        if ('find' in rawArgs) change.find = rawArgs.find;
        if ('quickFind' in rawArgs) change.quickFind = rawArgs.quickFind;
      }
      if ('sort' in rawArgs) change.sort = rawArgs.sort;
      if (!Object.keys(change).length) throw invalid('ui_find requires at least one of find, quickFind, multiFind, omitCurrentRecord, showOmitted, showAll, or sort');
      const pending = await s.ops.updateView(rc, hl.viewId, change);
      const page = commitPending(s, binding, lease.snapshot, drop, pending);
      applyPageToHeadless(hl, page, 0);
      const records = hl.records.slice(0, 20).map((r: any) => ({
        recordId: r.recordId,
        fields: summarizeRecord(model, catalog, r),
      }));
      return { state: buildHeadlessSnapshot(hl, model, catalog), records };
    }

    if (toolName === 'ui_go_to_record') {
      if (rawArgs.recordId !== undefined) {
        if (!Number.isInteger(rawArgs.recordId) || (rawArgs.recordId as number) <= 0) throw invalid('recordId must be a positive integer');
        const pending = await s.ops.updateView(rc, hl.viewId, { currentRecordId: rawArgs.recordId });
        const page = commitPending(s, binding, lease.snapshot, drop, pending);
        const idx = page.records.findIndex((r: any) => r.recordId === rawArgs.recordId);
        applyPageToHeadless(hl, page, idx >= 0 ? idx : 0);
        return { state: buildHeadlessSnapshot(hl, model, catalog) };
      }
      const target = rawArgs.target;
      let jumpArg: 'last' | number;
      if (target === 'first') jumpArg = 1;
      else if (target === 'last') jumpArg = 'last';
      else if (target === 'prev') jumpArg = Math.max(1, hl.offset + hl.index);
      else if (target === 'next') jumpArg = Math.min(Math.max(1, hl.foundCount), hl.offset + hl.index + 2);
      else if (typeof target === 'number' && Number.isInteger(target) && target >= 1) jumpArg = target;
      else throw invalid('target must be first, prev, next, last, or a positive 1-based record index');
      const page: any = await s.ops.jumpRecords(rc, hl.viewId, jumpArg);
      confirmBeforePublish(s, lease.snapshot, drop, binding);
      const offset = page.offset ?? 0;
      const focusIdx = jumpArg === 'last'
        ? Math.max(0, (page.records?.length ?? 1) - 1)
        : Math.max(0, Math.min((page.records?.length ?? 1) - 1, jumpArg - 1 - offset));
      applyPageToHeadless(hl, page, focusIdx);
      return { state: buildHeadlessSnapshot(hl, model, catalog) };
    }

    if (toolName === 'ui_set_global') {
      const resolved = resolveGlobalTarget(lease.snapshot, binding, rawArgs);
      sessionGlobals.set(binding.scope, resolved.tableId, resolved.fieldId, resolved.typed, resolved.repetition);
      s.ops.discardScope(binding.scope);
      // Refresh active headless view so global-driven calculations/relationships reflect the new value.
      const keepRecId = hl.records[hl.index]?.recordId ?? hl.currentRecordId;
      const pending = await s.ops.openView(rc, { layoutId: hl.layoutId, find: null, sort: [], pageSize: 50 });
      const page = commitPending(s, binding, lease.snapshot, drop, pending);
      const idx = keepRecId !== null ? page.records.findIndex((r: any) => r.recordId === keepRecId) : 0;
      applyPageToHeadless(hl, page, idx >= 0 ? idx : 0);
      return {
        global: { tableId: resolved.tableId, fieldId: resolved.fieldId, repetition: resolved.repetition, value: resolved.rawValue },
        state: buildHeadlessSnapshot(hl, model, catalog),
      };
    }

    throw notFound(`Unknown UI tool: ${toolName}`);
  } finally {
    lease.release();
  }
}

function resolveGlobalTarget(
  snapshot: ReadRequestContext['snapshot'],
  binding: Binding,
  args: Record<string, unknown>,
) {
  const cat = snapshot.catalog();
  let table = args.tableId !== undefined
    ? cat.tables.find((t) => t.id === args.tableId)
    : typeof args.tableName === 'string' && args.tableName.trim()
      ? cat.tables.find((t) => t.name.toLowerCase() === (args.tableName as string).trim().toLowerCase())
      : undefined;
  if (!table) throw notFound('Table not found');
  const auth = authorize(binding.principal, 'read', { database: snapshot.database, tableId: table.id }, snapshot);
  if (auth.effect !== 'allow') throw denied('This table is not available to this account');
  let field = args.fieldId !== undefined
    ? table.fields.find((f) => f.id === args.fieldId)
    : typeof args.fieldName === 'string' && args.fieldName.trim()
      ? table.fields.find((f) => f.name.toLowerCase() === (args.fieldName as string).trim().toLowerCase())
      : undefined;
  if (!field) throw notFound('Field not found');
  if (binding.principal.profile.kind === 'custom' && !isFieldReadable(tablePolicyOf(binding.principal.profile, table.id), field.id)) {
    throw denied('This field is not available to this account');
  }
  if (!field.global || field.kind !== 'normal' || field.type === 'container') {
    throw invalid('Only non-container normal global fields can hold session values');
  }
  const rawValue = args.value === undefined ? null : args.value;
  if (rawValue !== null && typeof rawValue !== 'string' && typeof rawValue !== 'number') {
    throw invalid('value must be a string, number, or null');
  }
  const rep = args.repetition === undefined ? 1 : args.repetition;
  const maxRep = Math.max(1, field.repetitions ?? 1);
  if (typeof rep !== 'number' || !Number.isSafeInteger(rep) || rep < 1 || rep > maxRep) {
    throw invalid(`repetition must be an integer between 1 and ${maxRep}`);
  }
  const typed = parseGlobalInput(rawValue, field.type, snapshot.dateOrder());
  return { tableId: table.id, fieldId: field.id, repetition: rep, rawValue, typed };
}

async function executeHeadlessClickButton(
  s: Shared,
  binding: Binding,
  bridge: UiNavigationBridge,
  rawArgs: Record<string, unknown>,
  ctx: { requestId: string; route: string; db?: string; account?: string; generation?: number },
  drop: () => void,
  makeRc: (lease: ReturnType<typeof useBinding>) => ReadRequestContext,
): Promise<unknown> {
  if (rawArgs.objectId === undefined && rawArgs.label === undefined && rawArgs.name === undefined) {
    throw invalid('ui_click_button requires objectId, label, or name');
  }
  // Phase 1: Resolve target button under lease.
  let chosenObj: any;
  let chosenSummary: UiButtonSummary;
  let layoutId: number;
  let curRec: any;
  let hl: HeadlessWindowEntry;
  let model: any;
  let catalog: any;
  {
    const lease = useBinding(s, binding, ctx, drop);
    try {
      readAuthorized(s, binding.principal, ctx);
      const rc = makeRc(lease);
      s.ops.access(rc);
      hl = bridge.getOrCreateHeadless(binding);
      if (hl.layoutId === undefined) {
        throw invalid('No layout is open in this headless window; call ui_open_layout first');
      }
      await ensureHeadlessView(s, binding, rc, drop, hl);
      layoutId = hl.layoutId;
      model = await s.ops.describeLayout(rc, layoutId);
      catalog = await s.ops.catalog(rc);
      curRec = hl.records[hl.index];
      const { summaries, objects } = listVisibleButtons(model, curRec);
      const matches: Array<{ obj: any; summary: UiButtonSummary }> = [];
      for (let i = 0; i < objects.length; i++) {
        const obj = objects[i];
        const summary = summaries[i];
        if (rawArgs.objectId !== undefined) {
          if (obj.id === rawArgs.objectId) matches.push({ obj, summary });
        } else if (rawArgs.name !== undefined) {
          if (typeof rawArgs.name !== 'string' || !rawArgs.name.trim()) throw invalid('name must be a non-empty string');
          if ((summary.name ?? '').toLowerCase() === rawArgs.name.trim().toLowerCase()) matches.push({ obj, summary });
        } else if (rawArgs.label !== undefined) {
          if (typeof rawArgs.label !== 'string' || !rawArgs.label.trim()) throw invalid('label must be a non-empty string');
          if (summary.label.toLowerCase() === rawArgs.label.trim().toLowerCase()) matches.push({ obj, summary });
        }
      }
      if (!matches.length) {
        throw notFound(`Button not found on layout ${layoutId} (available: ${summaries.map((b) => `${b.objectId}:${b.label || b.name || 'untitled'}`).slice(0, 20).join(', ') || 'none'})`);
      }
      if (matches.length > 1) {
        throw invalid(`Ambiguous button match; specify objectId from: ${matches.map((m) => `${m.summary.objectId} (${m.summary.label || m.summary.name})`).join(', ')}`);
      }
      chosenObj = matches[0].obj;
      chosenSummary = matches[0].summary;

      // Non-script button actions complete right here inside the lease!
      if (chosenSummary.actionKind === 'none') {
        confirmBeforePublish(s, lease.snapshot, drop, binding);
        return { clicked: true, button: chosenSummary, state: buildHeadlessSnapshot(hl, model, catalog) };
      }
      if (chosenSummary.actionKind === 'popover') {
        throw new ClientError(501, 'unsupported', 'Popover buttons have no server-side action in headless mode; use an attached browser windowId');
      }
      if (chosenSummary.actionKind === 'layout') {
        const targetId = chosenObj.action.navigation.layoutId as number;
        const targetLay = await resolveAuthorizedLayout(s, rc, { layoutId: targetId });
        const targetModel: any = await s.ops.describeLayout(rc, targetLay.id);
        const pending = await s.ops.openView(rc, { layoutId: targetLay.id, find: null, sort: [], pageSize: 50 });
        const page = commitPending(s, binding, lease.snapshot, drop, pending);
        hl.layoutId = targetLay.id;
        hl.layoutName = targetLay.name;
        hl.viewAs = targetModel.view ?? 'form';
        applyPageToHeadless(hl, page, 0);
        return { clicked: true, button: chosenSummary, state: buildHeadlessSnapshot(hl, targetModel, catalog) };
      }
      if (chosenSummary.actionKind === 'related') {
        const nav = chosenObj.action.navigation;
        const recId = curRec?.recordId ?? hl.currentRecordId;
        if (recId === null || recId === undefined) throw invalid('No current record to follow relationship from');
        const pending = await s.ops.openRelated(rc, hl.viewId, {
          recordId: recId,
          occurrenceId: nav.occurrenceId,
          ...(nav.layoutId !== undefined ? { targetLayoutId: nav.layoutId } : {}),
        });
        const page = commitPending(s, binding, lease.snapshot, drop, pending);
        const destLayoutId = page.layoutId ?? nav.layoutId;
        const destModel: any = await s.ops.describeLayout(rc, destLayoutId);
        const layouts = (await s.ops.layouts(rc)) as Array<{ id: number; name: string }>;
        hl.layoutId = destLayoutId;
        hl.layoutName = layouts.find((l) => l.id === destLayoutId)?.name ?? destModel.name;
        hl.viewAs = destModel.view ?? 'form';
        applyPageToHeadless(hl, page, 0);
        return { clicked: true, button: chosenSummary, state: buildHeadlessSnapshot(hl, destModel, catalog) };
      }
    } finally {
      lease.release();
    }
  }

  // Phase 2: Perform Script button — execute outside lease (executeLayoutButtonScript manages its own lease).
  const scriptRes: RunButtonScriptResult = await executeLayoutButtonScript(
    s,
    binding,
    {
      layoutId,
      objectId: chosenObj.id,
      ...(curRec ? { recordId: curRec.recordId, expectedModId: curRec.modId } : {}),
      globalVariables: hl.globalVariables,
    },
    ctx,
    cancellation(s.config.limits.requestMs),
    drop,
  );
  if (scriptRes.globalVariables) hl.globalVariables = { ...scriptRes.globalVariables };
  hl.lastDialog = scriptRes.dialog ?? null;
  hl.lastExitResult = scriptRes.exitResult ?? null;

  // Phase 3: Re-acquire fresh lease to apply any navigation / refresh outcome to headless state.
  const lease2 = useBinding(s, binding, ctx, drop);
  try {
    const rc2 = makeRc(lease2);
    const catalog2 = await s.ops.catalog(rc2);
    const layouts2 = (await s.ops.layouts(rc2)) as Array<{ id: number; name: string }>;
    const mutated = scriptRes.mode === 'remote-fms' || scriptRes.values !== undefined || scriptRes.modId !== undefined;

    if (scriptRes.relatedTarget) {
      // Ensure we have a valid view on the current generation before GTRR.
      if (mutated || !hl.viewId) {
        const p0 = await s.ops.openView(rc2, { layoutId: hl.layoutId!, find: null, sort: [], pageSize: 50 });
        applyPageToHeadless(hl, commitPending(s, binding, lease2.snapshot, drop, p0), 0);
      }
      const recId = scriptRes.recordId ?? curRec?.recordId ?? hl.currentRecordId;
      if (recId !== null && recId !== undefined) {
        const pr = await s.ops.openRelated(rc2, hl.viewId!, {
          recordId: recId,
          occurrenceId: scriptRes.relatedTarget.occurrenceId,
          ...(scriptRes.relatedTarget.layoutId !== undefined ? { targetLayoutId: scriptRes.relatedTarget.layoutId } : {}),
        });
        const page = commitPending(s, binding, lease2.snapshot, drop, pr);
        const destId = page.layoutId ?? scriptRes.relatedTarget.layoutId ?? hl.layoutId!;
        hl.layoutId = destId;
        hl.layoutName = layouts2.find((l) => l.id === destId)?.name ?? hl.layoutName;
        applyPageToHeadless(hl, page, 0);
      }
    } else if (scriptRes.navigateLayoutId !== undefined && scriptRes.navigateLayoutId !== hl.layoutId) {
      const destId = scriptRes.navigateLayoutId;
      const destModel: any = await s.ops.describeLayout(rc2, destId);
      const pending = await s.ops.openView(rc2, { layoutId: destId, find: null, sort: [], pageSize: 50 });
      const page = commitPending(s, binding, lease2.snapshot, drop, pending);
      hl.layoutId = destId;
      hl.layoutName = layouts2.find((l) => l.id === destId)?.name ?? destModel.name;
      hl.viewAs = scriptRes.viewAs ?? destModel.view ?? 'form';
      applyPageToHeadless(hl, page, 0);
    } else if (mutated || scriptRes.showAllRecords) {
      const pending = await s.ops.openView(rc2, { layoutId: hl.layoutId!, find: null, sort: [], pageSize: 50 });
      const page = commitPending(s, binding, lease2.snapshot, drop, pending);
      const focusId = scriptRes.recordId ?? curRec?.recordId;
      const idx = focusId !== undefined ? page.records.findIndex((r: any) => r.recordId === focusId) : 0;
      applyPageToHeadless(hl, page, idx >= 0 ? idx : 0);
    }
    if (scriptRes.viewAs) hl.viewAs = scriptRes.viewAs;
    if (scriptRes.navigateRecord !== undefined && hl.viewId) {
      const nr = scriptRes.navigateRecord;
      const jumpArg: 'last' | number = nr === 'first' ? 1
        : nr === 'last' ? 'last'
        : nr === 'prev' ? Math.max(1, hl.offset + hl.index)
        : nr === 'next' ? Math.min(Math.max(1, hl.foundCount), hl.offset + hl.index + 2)
        : nr;
      const page: any = await s.ops.jumpRecords(rc2, hl.viewId, jumpArg);
      confirmBeforePublish(s, lease2.snapshot, drop, binding);
      const offset = page.offset ?? 0;
      const focusIdx = jumpArg === 'last'
        ? Math.max(0, (page.records?.length ?? 1) - 1)
        : Math.max(0, Math.min((page.records?.length ?? 1) - 1, jumpArg - 1 - offset));
      applyPageToHeadless(hl, page, focusIdx);
    }
    const finalModel: any = await s.ops.describeLayout(rc2, hl.layoutId!);
    confirmBeforePublish(s, lease2.snapshot, drop, binding);
    return {
      clicked: true,
      button: chosenSummary,
      scriptResult: {
        mode: scriptRes.mode,
        scriptId: scriptRes.scriptId,
        scriptName: scriptRes.scriptName,
        ...(scriptRes.dialog ? { dialog: scriptRes.dialog } : {}),
        ...(scriptRes.exitResult !== undefined ? { exitResult: scriptRes.exitResult } : {}),
        ...(scriptRes.navigateLayoutId !== undefined ? { navigateLayoutId: scriptRes.navigateLayoutId } : {}),
        ...(scriptRes.viewAs ? { viewAs: scriptRes.viewAs } : {}),
      },
      state: buildHeadlessSnapshot(hl, finalModel, catalog2),
    };
  } finally {
    lease2.release();
  }
}
