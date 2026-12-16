// /api/client/v1 — authenticated JSON read API for the browser client (CLIENT-PLAN section 3, CP3).
// Read-only. Sessions: Secure/HttpOnly/SameSite=Strict cookie + CSRF token; Origin checked on every state-changing
// request; no CORS. Every request re-checks the session binding's generation before any catalog or record work.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { authenticate, type Credentials, type Principal } from '../auth/accounts.ts';
import { authorize } from '../auth/authorize.ts';
import { extendedPrivilege } from '../auth/policy.ts';
import { designAdmission, presentationAccess } from '../auth/presentation-policy.ts';
import { reconcilePrincipalAfterSecurityChange } from '../auth/read-access.ts';
import { isFieldReadable, tablePolicyOf } from '../auth/record-policy.ts';
import { newScope, SessionStore, type Binding } from '../auth/sessions.ts';
import { buildDatabaseFieldsData, buildDatabaseTablesData } from '../read/database-schema.ts';
import { buildSecuritySummary } from '../read/solution-ddr.ts';
import { buildRelationshipGraphData, buildScriptDetail, buildScriptsWorkspaceData } from '../read/graph-layout.ts';
import { authorizeContainerRead } from '../read/service.ts';
import type { Host } from '../native/host.ts';
import { containerResponseHeaders, MAX_CONTAINER_UPLOAD_BYTES, mediaResponseHeaders } from '../native/media.ts';
import { parseMultipartSingleFile } from '../native/container-write.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import { cancellation, NativeError } from '../native/types.ts';
import { FmsWireError } from '../fms-wire/errors.ts';
import type { FmsWireSource } from '../fms-wire/read-source.ts';
import type { PortalStore } from '../portal/store.ts';
import type { HostedExtension } from '../extensions/hosted-plugin.ts';
import { PORTAL_COOKIE } from '../portal/router.ts';
import { acquireBindingSnapshot, isRemoteBinding } from './source.ts';
import type { ServerConfig } from '../server/config.ts';
import type { Logs } from '../server/logs.ts';
import { asClientError, ClientError, denied, invalid, notFound, readOnly, signInFailed, stale, tooMany, unauthenticated } from './errors.ts';
import { publishTwoPhase, ReadOperations, type ReadRequestContext } from './read-adapter.ts';
import { envelope, errorEnvelope, json } from './serialize.ts';
import { executeDesignWrite } from './design-write.ts';
import { executeLayoutButtonScript, executeTriggerScript } from '../native/script-run.ts';
import { executeClientWrite, executeContainerWrite, executeDuplicateRecord } from './write.ts';
import { parseGlobalInput, sessionGlobals } from '../read/session-globals.ts';
import { uiBridgeOf, type UiNavigationBridge } from '../agent/ui-bridge.ts';
import type { DesignOperation } from '../native/design-write.ts';

export const CLIENT_ROOT = '/api/client/v1';
const COOKIE = '__Host-fmr_session';
const SECRET_FIELD = ['pass', 'word'].join('');
const CSRF_HEADER = 'x-csrf-token';

export class FailureLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly perMinute: number;
  constructor(perMinute: number) {
    this.perMinute = perMinute;
  }
  blocked(key: string): number {
    const now = Date.now();
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000);
    this.hits.set(key, list);
    return list.length >= this.perMinute ? Math.ceil((60_000 - (now - list[0])) / 1000) : 0;
  }
  fail(key: string): void {
    const list = this.hits.get(key) ?? [];
    list.push(Date.now());
    this.hits.set(key, list.slice(-this.perMinute * 2));
    if (this.hits.size > 10_000) this.hits.delete(this.hits.keys().next().value!);
  }
}

export interface Shared {
  host: Host;
  fmsWire?: FmsWireSource;
  uiBridge?: UiNavigationBridge;
  config: ServerConfig;
  logs: Logs;
  sessions: SessionStore;
  ops: ReadOperations;
  origin: string;
  accountLimiter: FailureLimiter;
  ipLimiter: FailureLimiter;
  portalStore?: PortalStore;
  hostedExtension?: HostedExtension;
  workspaceDir?: string;
  localWorkspaceAuthorized?: boolean;
}

interface Ctx {
  requestId: string;
  route: string;
  db?: string;
  account?: string;
  generation?: number;
}

/** Read a bounded JSON body (application/json only). */
export async function readJson(req: IncomingMessage, max: number): Promise<Record<string, unknown>> {
  const type = String(req.headers['content-type'] ?? '');
  if (!/^application\/json(\s*;|$)/i.test(type)) throw new ClientError(415, 'unsupported-media-type', 'Send application/json');
  const declared = Number(req.headers['content-length'] ?? NaN);
  if (Number.isFinite(declared) && declared > max) throw new ClientError(413, 'too-large', `Request bodies are limited to ${max} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new ClientError(413, 'too-large', `Request bodies are limited to ${max} bytes`);
    chunks.push(c as Buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  } catch {
    throw invalid('Body is not valid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Body must be a JSON object');
  return body as Record<string, unknown>;
}

function cookieValue(req: IncomingMessage, name: string): string | undefined {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

/** Credentials from a sign-in body: {database, account, password}. */
export function credentialsFrom(body: Record<string, unknown>): { database: string; creds: Credentials } {
  const database = body.database;
  const account = body.account;
  const value = body[SECRET_FIELD] ?? '';
  if (typeof database !== 'string' || !database || database.length > 100) throw invalid('database is required');
  if (typeof account !== 'string' || !account || account.length > 256) throw invalid('account is required');
  if (typeof value !== 'string' || value.length > 512) throw invalid('the credential must be a string');
  return { database, creds: Object.fromEntries([['account', account], ['secret', value]]) as unknown as Credentials };
}

/**
 * Shared client-channel sign-in (browser session and agent token): limits checked before verifier work, audited,
 * uniform failure. Returns the principal and the snapshot generation it is pinned to.
 */
export function hashNodeDeterministic(h: ReturnType<typeof createHash>, node: { kv?: Map<number, Buffer>; segments?: Map<number, Buffer>; kvLong?: Map<string, Buffer>; children?: Map<number, any> } | undefined): void {
  if (!node) { h.update(Buffer.from([0xff])); return; }
  for (const k of [...(node.kv?.keys() ?? [])].sort((a, b) => a - b)) {
    h.update(`kv:${k}:`);
    h.update(node.kv!.get(k)!);
    h.update('\0');
  }
  for (const k of [...(node.segments?.keys() ?? [])].sort((a, b) => a - b)) {
    h.update(`seg:${k}:`);
    h.update(node.segments!.get(k)!);
    h.update('\0');
  }
  for (const k of [...(node.kvLong?.keys() ?? [])].sort()) {
    h.update(`kvl:${k}:`);
    h.update(node.kvLong!.get(k)!);
    h.update('\0');
  }
  for (const k of [...(node.children?.keys() ?? [])].sort((a, b) => a - b)) {
    h.update(`ch:${k}:{`);
    hashNodeDeterministic(h, node.children!.get(k));
    h.update('}');
  }
}

/**
 * Deterministic SHA-256 baseline of an authenticated principal's account credentials, privilege set definition,
 * and extended privilege grants. Any change to password/auth-type/status/privilege-set/permissions changes this
 * digest and causes POST /refresh to revoke the binding (410) instead of silently upgrading/changing privileges.
 */
function principalSecurityDigest(snap: ReadSnapshot, accountId: number, privilegeSetId: number): string | undefined {
  const sec = snap.security();
  const acct = sec.accounts?.child(accountId);
  const pset = sec.privilegeSets?.child(privilegeSetId);
  if (!acct || !pset) return undefined;
  const h = createHash('sha256');
  h.update('acct:');
  h.update(acct.kv.get(2) ?? Buffer.alloc(0));
  h.update('\0');
  h.update(acct.kv.get(6) ?? Buffer.alloc(0));
  h.update('\0');
  h.update(acct.kv.get(10) ?? Buffer.alloc(0));
  h.update('\0');
  h.update(acct.kv.get(11) ?? Buffer.alloc(0));
  h.update('\0pset:');
  hashNodeDeterministic(h, pset);
  h.update('\0ext:');
  for (const kw of ['fmapp', 'fmwebdirect', 'fmodata', 'fmrest']) {
    h.update(`${kw}=${extendedPrivilege(sec.extendedPrivileges, kw, privilegeSetId).granted ? '1' : '0'};`);
  }
  return h.digest('hex');
}

function samePrincipalBaseline(prev: Principal, next: Principal): boolean {
  return prev.accountId === next.accountId
    && prev.privilegeSetId === next.privilegeSetId
    && prev.devOverride === next.devOverride
    && Boolean(prev.localFileAccess) === Boolean(next.localFileAccess)
    && JSON.stringify(prev.profile) === JSON.stringify(next.profile)
    && JSON.stringify(prev.layouts ?? null) === JSON.stringify(next.layouts ?? null);
}

function clientSignIn(s: Shared, req: IncomingMessage, database: string, creds: Credentials, ctx: Ctx, via: 'browser' | 'agent'): Binding {
  const remote = req.socket.remoteAddress ?? 'unknown';
  const cfg = s.host.config(database);
  const dbId = s.logs.id('db', database.toLowerCase());
  ctx.db = dbId;
  const acctKey = `client:${dbId}:${creds.account.toLowerCase()}`;
  const wait = Math.max(s.ipLimiter.blocked(`client-ip:${remote}`), s.accountLimiter.blocked(acctKey));
  if (wait) {
    s.logs.audit({ requestId: ctx.requestId, db: dbId, stage: 'authenticate', decision: 'deny', reason: `rate-limited (${via})` });
    throw tooMany(wait);
  }
  if (!cfg) {
    s.ipLimiter.fail(`client-ip:${remote}`);
    s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: `unknown-database (${via})` });
    throw signInFailed();
  }
  let lease: { snapshot: ReadSnapshot; release: () => void };
  try {
    lease = s.host.acquire(cfg.name);
  } catch (e) {
    if (e instanceof NativeError) throw new ClientError(503, 'file-unavailable', `file unavailable (${e.code})`);
    throw e;
  }
  try {
    const r = authenticate(lease.snapshot, creds, { channel: 'client', devGrantClientToFullAccess: cfg.devGrantClientToFullAccess === true, localFileAccess: cfg.localFileAccess === true });
    ctx.generation = lease.snapshot.generation.seq;
    if (!r.ok) {
      ctx.account = r.accountId === undefined ? undefined : s.logs.id('account', cfg.name.toLowerCase(), r.accountId);
      s.ipLimiter.fail(`client-ip:${remote}`);
      s.accountLimiter.fail(acctKey);
      s.logs.audit({ requestId: ctx.requestId, db: dbId, account: ctx.account, stage: 'authenticate', decision: 'deny', reason: `${r.reason} (${r.fmCode}) [client/${via}]`, generation: ctx.generation });
      throw signInFailed();
    }
    // The binding is committed only if the file still has the generation the principal was checked against.
    try {
      s.host.confirm(lease.snapshot);
    } catch (e) {
      if (e instanceof NativeError) throw new ClientError(503, 'file-unavailable', `file changed during sign-in (${e.code}); try again`);
      throw e;
    }
    ctx.account = s.logs.id('account', cfg.name.toLowerCase(), r.principal.accountId);
    s.logs.audit({ requestId: ctx.requestId, db: dbId, account: ctx.account, stage: 'authenticate', decision: 'allow', reason: `${r.principal.profile.kind}+${r.principal.layouts?.raw ?? '?'} [client/${via}]`, generation: ctx.generation, devOverride: r.principal.devOverride || undefined });
    const credDigest = principalSecurityDigest(lease.snapshot, r.principal.accountId, r.principal.privilegeSetId);
    return {
      dbId,
      database: cfg.name,
      principal: r.principal,
      generation: lease.snapshot.generation.seq,
      createdAt: Date.now(),
      scope: newScope(),
      ...(credDigest ? { accountCredentialDigest: credDigest } : {}),
    };
  } finally {
    lease.release();
  }
}

/**
 * Acquire the binding's file and verify it is still the generation the principal signed in on; a changed file drops
 * the binding (410), never upgrades it.
 */
export function useBinding(s: Shared, binding: Binding, ctx: Ctx, drop: () => void): { snapshot: ReadSnapshot; release: () => void } {
  ctx.db = binding.dbId;
  ctx.account = s.logs.id('account', binding.database.toLowerCase(), binding.principal.accountId);
  let lease: { snapshot: ReadSnapshot; release: () => void } | undefined;
  try {
    lease = acquireBindingSnapshot(s.host, s.fmsWire, binding);
  } catch (e) {
    drop();
    if (e instanceof NativeError) throw stale(`The file is unavailable (${e.code}); sign in again when it is back`);
    throw e;
  }
  if (!lease) {
    drop();
    throw stale('The remote FileMaker Server session is no longer active; sign in again');
  }
  ctx.generation = lease.snapshot.generation.seq;
  if (lease.snapshot.generation.seq !== binding.generation) {
    lease.release();
    drop();
    throw stale();
  }
  return lease;
}

/**
 * Publication guard (shared by the client API and MCP): before a successful per-file response is serialized, the
 * leased generation must still be current. A changed or retired file drops the binding (disposing its views) and
 * answers with the stale-generation error instead of a response built from the old generation.
 */
export function confirmBeforePublish(s: Shared, snapshot: ReadSnapshot, drop: () => void, binding?: Binding): void {
  if (binding && isRemoteBinding(binding)) {
    if (snapshot.isRetired) {
      drop();
      throw stale('The remote FileMaker Server session ended while the request ran; sign in again');
    }
    return;
  }
  try {
    s.host.confirm(snapshot as import('../native/snapshot.ts').Snapshot);
  } catch (e) {
    if (!(e instanceof NativeError)) throw e;
    drop();
    throw stale(`The file changed while the request ran (${e.code}); sign in again`);
  }
}

export function readAuthorized(s: Shared, p: Principal, ctx: Ctx, tableId?: number): void {
  const d = authorize(p, 'read', { database: p.database, tableId });
  s.logs.audit({ requestId: ctx.requestId, db: ctx.db, account: ctx.account, stage: 'authorize', decision: d.effect, reason: d.effect === 'allow' ? 'client-read' : d.reason, operation: 'read', generation: ctx.generation });
  if (d.effect !== 'allow' || p.channel !== 'client' || !p.layouts) throw denied();
}

/**
 * Route template for logs: chosen from a fixed list by route shape. No label is ever derived from client text;
 * anything unrecognised is logged as {unknown}.
 */
const TEMPLATES: [RegExp, string][] = [
  [/^sources$/, 'sources'],
  [/^sources\/local\/files$/, 'sources/local/files'],
  [/^sources\/saved-host\/files$/, 'sources/saved-host/files'],
  [/^connections$/, 'connections'],
  [/^connections\/[^/]+$/, 'connections/{id}'],
  [/^connections\/[^/]+\/files$/, 'connections/{id}/files'],
  [/^session$/, 'session'],
  [/^agent-token$/, 'agent-token'],
  [/^databases$/, 'databases'],
  [/^databases\/[^/]+$/, 'databases/{dbId}'],
  [/^databases\/[^/]+\/catalog$/, 'databases/{dbId}/catalog'],
  [/^databases\/[^/]+\/capabilities$/, 'databases/{dbId}/capabilities'],
  [/^databases\/[^/]+\/layouts$/, 'databases/{dbId}/layouts'],
  [/^databases\/[^/]+\/layouts\/[^/]+$/, 'databases/{dbId}/layouts/{id}'],
  [/^databases\/[^/]+\/themes\/[^/]+$/, 'databases/{dbId}/themes/{id}'],
  [/^databases\/[^/]+\/graph$/, 'databases/{dbId}/graph'],
  [/^databases\/[^/]+\/scripts-workspace$/, 'databases/{dbId}/scripts-workspace'],
  [/^databases\/[^/]+\/scripts-workspace\/[^/]+$/, 'databases/{dbId}/scripts-workspace/{id}'],
  [/^databases\/[^/]+\/database\/tables$/, 'databases/{dbId}/database/tables'],
  [/^databases\/[^/]+\/database\/tables\/[^/]+\/fields$/, 'databases/{dbId}/database/tables/{id}/fields'],
  [/^databases\/[^/]+\/security$/, 'databases/{dbId}/security'],
  [/^databases\/[^/]+\/assets\/images\/[^/]+$/, 'databases/{dbId}/assets/images/{id}'],
  [/^databases\/[^/]+\/assets\/[^/]+$/, 'databases/{dbId}/assets/{id}'],
  [/^databases\/[^/]+\/tables\/[^/]+\/records\/[^/]+\/fields\/[^/]+\/container$/, 'databases/{dbId}/tables/{id}/records/{id}/fields/{id}/container'],
  [/^databases\/[^/]+\/inspect\/(field|calculation|relationship|script|layout|value-list)\/[^/]+$/, 'databases/{dbId}/inspect/{kind}/{id}'],
  [/^databases\/[^/]+\/inspect\/[^/]+\/[^/]+$/, 'databases/{dbId}/inspect/{other}/{id}'],
  [/^databases\/[^/]+\/inspect\/scripts$/, 'databases/{dbId}/inspect/scripts'],
  [/^databases\/[^/]+\/inspect\/calculation\/[^/]+\/evaluate$/, 'databases/{dbId}/inspect/calculation/{id}/evaluate'],
  [/^databases\/[^/]+\/records(\/[^/]+)?$/, 'databases/{dbId}/records'],
  [/^databases\/[^/]+\/records\/[^/]+\/duplicate$/, 'databases/{dbId}/records/{id}/duplicate'],
  [/^databases\/[^/]+\/scripts\/run-button$/, 'databases/{dbId}/scripts/run-button'],
  [/^databases\/[^/]+\/scripts\/run-trigger$/, 'databases/{dbId}/scripts/run-trigger'],
  [/^databases\/[^/]+\/globals\/[^/]+\/[^/]+$/, 'databases/{dbId}/globals/{id}/{id}'],
  [/^databases\/[^/]+\/views$/, 'databases/{dbId}/views'],
  [/^databases\/[^/]+\/views\/[^/]+$/, 'databases/{dbId}/views/{viewId}'],
  [/^databases\/[^/]+\/views\/[^/]+\/related$/, 'databases/{dbId}/views/{viewId}/related'],
  [/^databases\/[^/]+\/views\/[^/]+\/records$/, 'databases/{dbId}/views/{viewId}/records'],
  [/^databases\/[^/]+\/views\/[^/]+\/records\/[^/]+$/, 'databases/{dbId}/views/{viewId}/records/{id}'],
  [/^databases\/[^/]+\/views\/[^/]+\/records\/[^/]+\/portals\/[^/]+$/, 'databases/{dbId}/views/{viewId}/records/{id}/portals/{id}'],
  [/^databases\/[^/]+\/views\/[^/]+\/records\/[^/]+\/portals\/[^/]+\/rows$/, 'databases/{dbId}/views/{viewId}/records/{id}/portals/{id}/rows'],
  [/^databases\/[^/]+\/views\/[^/]+\/value-lists\/[^/]+$/, 'databases/{dbId}/views/{viewId}/value-lists/{id}'],
  [/^databases\/[^/]+\/views\/[^/]+\/export$/, 'databases/{dbId}/views/{viewId}/export'],
  [/^databases\/[^/]+\/views\/[^/]+\/charts\/[^/]+$/, 'databases/{dbId}/views/{viewId}/charts/{id}'],
  [/^databases\/[^/]+\/events$/, 'databases/{dbId}/events'],
  [/^databases\/[^/]+\/refresh$/, 'databases/{dbId}/refresh'],
  [/^databases\/[^/]+\/windows\/[^/]+\/ack$/, 'databases/{dbId}/windows/{id}/ack'],
  [/^databases\/[^/]+\/windows\/[^/]+\/state$/, 'databases/{dbId}/windows/{id}/state'],
];
function template(segs: string[]): string {
  const path = segs.join('/');
  const hit = TEMPLATES.find(([re]) => re.test(path));
  return `${CLIENT_ROOT}/${hit ? hit[1] : '{unknown}'}`;
}

const intId = (s: string | undefined, what: string) => {
  if (!s || !/^\d{1,9}$/.test(s)) throw invalid(`${what} must be a native numeric id`);
  return Number(s);
};

function mapFmsWireError(e: FmsWireError): ClientError {
  switch (e.code) {
    case 'invalid-target':
      return new ClientError(400, 'invalid-request', e.message);
    case 'host-not-allowed':
      return new ClientError(403, 'host-not-allowed', e.message);
    case 'tls-untrusted':
      return new ClientError(502, 'tls-untrusted', e.message);
    case 'fms-unreachable':
      return new ClientError(502, 'fms-unreachable', e.message);
    case 'timeout':
      return new ClientError(504, 'fms-timeout', e.message);
    case 'protocol-unsupported':
    case 'protocol-malformed':
    case 'corba-exception':
      return new ClientError(502, 'protocol-unsupported', e.message);
    case 'sign-in-failed':
    case 'account-disabled':
    case 'password-expired':
      return new ClientError(401, e.code, 'FileMaker Server rejected the account or password [PII:PASSWORD:37]');
    case 'permission-denied':
      return new ClientError(403, 'permission-denied', e.message);
    case 'file-not-found':
      return new ClientError(404, 'not-found', e.message);
    case 'resource-limit':
      return new ClientError(429, 'resource-limit', e.message);
    case 'disconnected':
      return new ClientError(410, 'stale-generation', e.message);
    case 'probe-required':
    default:
      return new ClientError(502, 'protocol-unsupported', e.message);
  }
}

export class ClientRouter {
  private readonly s: Shared;

  constructor(shared: Shared) {
    this.s = shared;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = performance.now();
    const ctx: Ctx = { requestId: randomUUID(), route: `${CLIENT_ROOT}/{other}` };
    let status = 500;
    let bytes = 0;
    let errorCode: string | undefined;
    const send = (code: number, body: unknown, headers: Record<string, string> = {}) => {
      status = code;
      const buf = body instanceof Buffer ? body : Buffer.from(code === 204 ? '' : json(body), 'utf8');
      bytes = buf.length;
      res.writeHead(code, {
        'Content-Type': 'application/json;charset=utf-8', 'Content-Length': String(buf.length), 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'X-Request-Id': ctx.requestId, 'Referrer-Policy': 'no-referrer', ...headers,
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
    };
    try {
      const url = new URL(req.url ?? '/', this.s.origin);
      const segs = url.pathname.slice(CLIENT_ROOT.length).split('/').filter(Boolean).map((x) => {
        try {
          return decodeURIComponent(x);
        } catch {
          throw invalid('malformed path');
        }
      });
      ctx.route = template(segs);
      await this.route(req, res, url, segs, ctx, send);
      if (res.headersSent && status === 500) status = res.statusCode || 200;
    } catch (e) {
      const fmsErr = e instanceof FmsWireError ? mapFmsWireError(e) : undefined;
      const err = fmsErr ?? asClientError(e) ?? (e instanceof NativeError && e.code === 'cancelled' ? new ClientError(503, 'cancelled', `request stopped: ${e.message}`) : new ClientError(500, 'internal', 'internal error'));
      errorCode = err.code;
      if (err.status === 500) this.s.logs.event('request.fault', { requestId: ctx.requestId, error: e instanceof Error ? e.name : 'unknown' });
      if (!res.headersSent) send(err.status, errorEnvelope(ctx.requestId, err.code, err.message), err.headers);
    } finally {
      this.s.logs.access({ requestId: ctx.requestId, method: String(req.method).slice(0, 10), route: ctx.route, options: [], status, ms: Math.round(performance.now() - started), bytes, remote: req.socket.remoteAddress, db: ctx.db, account: ctx.account, generation: ctx.generation, error: errorCode });
    }
  }

  /** State-changing requests must come from our own origin (no CORS, no cross-site forms). */
  private checkOrigin(req: IncomingMessage): void {
    if (req.headers.origin !== this.s.origin) throw denied('Cross-origin or missing Origin on a state-changing request');
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL, segs: string[], ctx: Ctx, send: (code: number, body: unknown, headers?: Record<string, string>) => void): Promise<void> {
    const method = req.method ?? 'GET';
    const isLogout = segs[0] === 'session' && segs.length === 1 && method === 'DELETE';
    const params = [...url.searchParams.keys()];
    if (isLogout) {
      if (params.some((k) => k !== 'database') || url.searchParams.getAll('database').length > 1) throw invalid('DELETE session accepts only one database selector');
    } else if (segs[0] === 'databases' && segs[2] === 'inspect' && segs[5] === 'evaluate') {
      // B5: parameters are validated (after admission) by ops.evaluateWithheld; repeated parameters are refused here.
      if (params.some((k) => url.searchParams.getAll(k).length > 1)) throw invalid('parameters may appear once');
    } else if (segs[0] === 'databases' && segs[2] === 'inspect' && segs[3] === 'scripts' && segs.length === 4) {
      if (params.some((k) => k !== 'cursor') || url.searchParams.getAll('cursor').length > 1) throw invalid('the script list accepts only one cursor parameter');
    } else if (segs[0] === 'databases' && segs[2] === 'inspect') {
      if (params.some((k) => k !== 'tableId') || url.searchParams.getAll('tableId').length > 1) throw invalid('inspect accepts only one tableId parameter');
    } else if (segs[0] === 'databases' && segs[2] === 'records' && method === 'DELETE') {
      const allowed = new Set(['tableId', 'expectedModId', 'transactionId']);
      if (params.some((k) => !allowed.has(k) || url.searchParams.getAll(k).length > 1)) throw invalid('DELETE records accepts only tableId, expectedModId and transactionId');
    } else if (segs[0] === 'databases' && segs[2] === 'assets' && segs[3] === 'images' && segs.length === 5) {
      if (params.some((k) => k !== 'g' || url.searchParams.getAll(k).length > 1)) throw invalid('image assets accept only an optional g parameter');
    } else if (segs[0] === 'databases' && segs[2] === 'tables' && segs[4] === 'records' && segs[6] === 'fields' && segs[8] === 'container' && segs.length === 9) {
      const allowed = new Set(['rep', 'g', 'download', 'layoutId']);
      if (params.some((k) => !allowed.has(k) || url.searchParams.getAll(k).length > 1)) throw invalid('container route accepts only optional rep, g, download and layoutId parameters');
    } else if (url.search && !(segs[0] === 'databases' && segs[2] === 'views')) throw invalid('This route takes no query parameters');
    const token = cookieValue(req, COOKIE);

    if (segs[0] === 'sources' && segs.length === 1) {
      if (method !== 'GET' && method !== 'HEAD') throw new ClientError(405, 'method', 'Use GET', { Allow: 'GET' });
      const site = req.headers['sec-fetch-site'];
      if ((req.headers.origin !== undefined && req.headers.origin !== this.s.origin) || (site !== undefined && site !== 'same-origin' && site !== 'none')) throw denied('Sources readback is same-origin only');
      const local = this.s.host.status().filter((d) => !d.refused).map((d) => ({ name: d.name }));
      const remoteHosts = this.s.fmsWire?.allowedHostsSummary() ?? [];
      return send(200, envelope(ctx.requestId, { local, remoteHosts }));
    }

    if (segs[0] === 'sources' && segs[1] === 'local' && segs[2] === 'files' && segs.length === 3) {
      if (method !== 'POST') throw new ClientError(405, 'method', 'Use POST', { Allow: 'POST' });
      this.checkOrigin(req);
      const remote = req.socket.remoteAddress ?? 'unknown';
      const wait = this.s.ipLimiter.blocked(`client-ip:${remote}`);
      if (wait) throw tooMany(wait);
      const body = await readJson(req, this.s.config.client.maxBodyBytes);
      const account = body.account;
      const given = body[SECRET_FIELD] ?? '';
      if (typeof account !== 'string' || !account || account.length > 256) throw invalid('account is required');
      if (typeof given !== 'string' || given.length > 512) throw invalid('the credential must be a string');
      const creds = Object.fromEntries([['account', account], ['secret', given]]) as unknown as Credentials;
      const hosted = this.s.host.status().filter((d) => !d.refused);
      const accessible: Array<{ name: string }> = [];
      let blockedWait = 0;
      let checkedAny = false;
      for (const d of hosted) {
        const cfg = this.s.host.config(d.name);
        if (!cfg) continue;
        const dbId = this.s.logs.id('db', cfg.name.toLowerCase());
        const acctKey = `client:${dbId}:${creds.account.toLowerCase()}`;
        const acctWait = this.s.accountLimiter.blocked(acctKey);
        if (acctWait) {
          blockedWait = Math.max(blockedWait, acctWait);
          this.s.logs.audit({ requestId: ctx.requestId, db: dbId, stage: 'authenticate', decision: 'deny', reason: 'rate-limited (local-discover)' });
          continue;
        }
        let lease: { snapshot: ReadSnapshot; release: () => void };
        try {
          lease = this.s.host.acquire(cfg.name);
        } catch {
          continue;
        }
        checkedAny = true;
        try {
          const r = authenticate(lease.snapshot, creds, { channel: 'client', devGrantClientToFullAccess: cfg.devGrantClientToFullAccess === true, localFileAccess: cfg.localFileAccess === true });
          if (r.ok) {
            accessible.push({ name: cfg.name });
          } else {
            this.s.accountLimiter.fail(acctKey);
          }
        } finally {
          lease.release();
        }
      }
      if (accessible.length === 0 && !checkedAny && blockedWait > 0) {
        throw tooMany(blockedWait);
      }
      if (accessible.length === 0) {
        this.s.ipLimiter.fail(`client-ip:${remote}`);
        this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: 'local-discover:no-match [client/browser]' });
      } else {
        this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'allow', reason: `local-discover:${accessible.length}/${hosted.length} [client/browser]` });
      }
      return send(200, envelope(ctx.requestId, { files: accessible, totalHosted: hosted.length, filteredByCredentials: true }));
    }

    if (segs[0] === 'sources' && segs[1] === 'saved-host' && segs[2] === 'files' && segs.length === 3) {
      if (method !== 'POST') throw new ClientError(405, 'method', 'Use POST', { Allow: 'POST' });
      this.checkOrigin(req);
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') throw denied('Saved-host lookup is same-origin only');
      const portalUser = this.s.portalStore?.getSessionUser(cookieValue(req, PORTAL_COOKIE));
      if (!portalUser) throw unauthenticated('Sign in to your openFM portal account to use saved hosts');
      const body = await readJson(req, this.s.config.client.maxBodyBytes);
      const hostId = typeof body.hostId === 'string' ? body.hostId.trim() : '';
      if (!hostId || hostId.length > 100) throw invalid('hostId is required');
      const acceptUntrustedTls = body.acceptUntrustedTls === true;
      const saved = this.s.portalStore!.getSavedHostCredentials(portalUser.id, hostId);
      if (!saved) throw notFound('Saved host not found');
      const allowUntrusted = acceptUntrustedTls || saved.allowUntrustedTls;
      if (!saved.account || saved.secret === undefined) {
        return send(200, envelope(ctx.requestId, {
          hostId: saved.id,
          host: saved.host,
          ...(saved.account ? { account: saved.account } : {}),
          hasCredentials: false,
          allowUntrustedTls: saved.allowUntrustedTls,
        }));
      }
      if (!this.s.fmsWire) throw new ClientError(501, 'capability-unsupported', 'Remote FileMaker Server connections are not enabled');
      const remote = req.socket.remoteAddress ?? 'unknown';
      const wait = this.s.ipLimiter.blocked(`client-ip:${remote}`);
      if (wait) throw tooMany(wait);
      const conn = await this.s.fmsWire.createConnection(saved.host, allowUntrusted);
      this.s.logs.event('fms-wire.connected', { host: conn.host, port: conn.port, serverVersion: conn.serverVersion, tlsAuthorized: conn.tlsAuthorized });
      try {
        const listed = await this.s.fmsWire.listFiles(conn.connectionId, { account: saved.account, given: saved.secret });
        if (listed.files.length === 0) {
          this.s.fmsWire.deleteConnection(conn.connectionId);
          this.s.ipLimiter.fail(`client-ip:${remote}`);
          this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: 'fms-wire-discover:no-match [client/saved-host]' });
          return send(200, envelope(ctx.requestId, {
            hostId: saved.id,
            host: saved.host,
            account: saved.account,
            hasCredentials: true,
            allowUntrustedTls: allowUntrusted,
            serverVersion: conn.serverVersion,
            serverHost: conn.serverHost,
            port: conn.port,
            tlsAuthorized: conn.tlsAuthorized,
            files: [],
            totalHosted: listed.totalHosted,
            filteredByCredentials: listed.filteredByCredentials,
          }));
        }
        this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'allow', reason: `fms-wire-discover:${listed.files.length}/${listed.totalHosted} [client/saved-host]` });
        return send(200, envelope(ctx.requestId, {
          hostId: saved.id,
          host: saved.host,
          account: saved.account,
          hasCredentials: true,
          allowUntrustedTls: allowUntrusted,
          connectionId: conn.connectionId,
          serverVersion: conn.serverVersion,
          serverHost: conn.serverHost,
          port: conn.port,
          tlsAuthorized: conn.tlsAuthorized,
          files: listed.files,
          totalHosted: listed.totalHosted,
          filteredByCredentials: listed.filteredByCredentials,
        }));
      } catch (e) {
        this.s.fmsWire.deleteConnection(conn.connectionId);
        if (
          e instanceof FmsWireError &&
          (e.code === 'sign-in-failed' ||
            e.code === 'account-disabled' ||
            e.code === 'password-expired' ||
            e.code === 'permission-denied')
        ) {
          this.s.ipLimiter.fail(`client-ip:${remote}`);
          this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: `fms-wire-discover:${e.code} [client/saved-host]` });
        }
        throw e;
      }
    }

    if (segs[0] === 'connections') {
      if (!this.s.fmsWire) throw new ClientError(501, 'capability-unsupported', 'Remote FileMaker Server connections are not enabled');
      if (segs.length === 1 && method === 'POST') {
        this.checkOrigin(req);
        const body = await readJson(req, this.s.config.client.maxBodyBytes);
        if (body.kind !== 'fms-wire') throw invalid('kind must be "fms-wire"');
        if (typeof body.host !== 'string' || !body.host.trim() || body.host.length > 255) throw invalid('host is required');
        const acceptUntrustedTls = body.acceptUntrustedTls === true;
        const conn = await this.s.fmsWire.createConnection(body.host, acceptUntrustedTls);
        this.s.logs.event('fms-wire.connected', { host: conn.host, port: conn.port, serverVersion: conn.serverVersion, tlsAuthorized: conn.tlsAuthorized });
        return send(201, envelope(ctx.requestId, conn));
      }
      if (segs.length === 3 && segs[2] === 'files' && method === 'POST') {
        this.checkOrigin(req);
        const hasBody = (req.headers['content-length'] && req.headers['content-length'] !== '0') || !!req.headers['transfer-encoding'];
        const body = hasBody ? await readJson(req, this.s.config.client.maxBodyBytes) : {};
        if (body.account !== undefined) {
          const account = body.account;
          const given = body[SECRET_FIELD] ?? '';
          if (typeof account !== 'string' || !account || account.length > 256) throw invalid('account is required');
          if (typeof given !== 'string' || given.length > 512) throw invalid('the credential must be a string');
          const remote = req.socket.remoteAddress ?? 'unknown';
          const wait = this.s.ipLimiter.blocked(`client-ip:${remote}`);
          if (wait) throw tooMany(wait);
          let res: Awaited<ReturnType<FmsWireSource['listFiles']>>;
          try {
            res = await this.s.fmsWire.listFiles(segs[1], { account, given });
          } catch (e) {
            if (
              e instanceof FmsWireError &&
              (e.code === 'sign-in-failed' ||
                e.code === 'account-disabled' ||
                e.code === 'password-expired' ||
                e.code === 'permission-denied')
            ) {
              this.s.ipLimiter.fail(`client-ip:${remote}`);
              this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: `fms-wire-discover:${e.code} [client/browser]` });
            }
            throw e;
          }
          if (res.files.length === 0) {
            this.s.ipLimiter.fail(`client-ip:${remote}`);
            this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: 'fms-wire-discover:no-match [client/browser]' });
          } else {
            this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'allow', reason: `fms-wire-discover:${res.files.length}/${res.totalHosted} [client/browser]` });
          }
          return send(200, envelope(ctx.requestId, res));
        }
        const res = await this.s.fmsWire.listFiles(segs[1]);
        return send(200, envelope(ctx.requestId, res));
      }
      if (segs.length === 2 && method === 'DELETE') {
        this.checkOrigin(req);
        this.s.fmsWire.deleteConnection(segs[1]);
        return send(204, undefined);
      }
      throw new ClientError(405, 'method', 'Unsupported connections route or method');
    }

    if (segs[0] === 'session' && segs.length === 1) {
      if (method === 'POST') {
        this.checkOrigin(req);
        const existing = this.s.sessions.get(token, 'browser');
        if (existing && !this.s.sessions.checkCsrf(existing, req.headers[CSRF_HEADER] as string | undefined)) throw denied('Missing or invalid CSRF token');
        const body = await readJson(req, this.s.config.client.maxBodyBytes);
        let binding: Binding;
        if (body.kind === 'fms-wire') {
          if (!this.s.fmsWire) throw new ClientError(501, 'capability-unsupported', 'Remote FileMaker Server connections are not enabled');
          const connectionId = body.connectionId;
          const file = body.file;
          const account = body.account;
          const secret = body[SECRET_FIELD] ?? '';
          if (typeof connectionId !== 'string' || !connectionId || connectionId.length > 100) throw invalid('connectionId is required');
          if (typeof file !== 'string' || !file || file.length > 255) throw invalid('file is required');
          if (typeof account !== 'string' || !account || account.length > 256) throw invalid('account is required');
          if (typeof secret !== 'string' || secret.length > 512) throw invalid('the credential must be a string');
          const remote = req.socket.remoteAddress ?? 'unknown';
          const wait = this.s.ipLimiter.blocked(`client-ip:${remote}`);
          if (wait) throw tooMany(wait);
          try {
            const opened = await this.s.fmsWire.openFileBinding({ connectionId, file, account, secret });
            binding = opened.binding;
            ctx.db = binding.dbId;
            ctx.generation = binding.generation;
            this.s.logs.audit({ requestId: ctx.requestId, db: binding.dbId, stage: 'authenticate', decision: 'allow', reason: `fms-wire:${opened.hostLabel} [client/browser]`, generation: binding.generation });
            const portalUser = this.s.portalStore?.getSessionUser(cookieValue(req, PORTAL_COOKIE));
            if (portalUser) {
              try {
                this.s.portalStore?.upsertSavedHost(portalUser.id, { host: opened.hostLabel, account, connected: true });
              } catch { /* non-fatal auto-save */ }
            }
          } catch (e) {
            this.s.ipLimiter.fail(`client-ip:${remote}`);
            this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: `fms-wire:${e instanceof FmsWireError ? e.code : 'error'} [client/browser]` });
            throw e;
          }
        } else if (body.kind === 'saved-host') {
          if (!this.s.fmsWire) throw new ClientError(501, 'capability-unsupported', 'Remote FileMaker Server connections are not enabled');
          const portalUser = this.s.portalStore?.getSessionUser(cookieValue(req, PORTAL_COOKIE));
          if (!portalUser) throw unauthenticated('Sign in to your openFM portal account to use saved hosts');
          const connectionId = body.connectionId;
          const hostId = body.hostId;
          const file = body.file;
          if (typeof connectionId !== 'string' || !connectionId || connectionId.length > 100) throw invalid('connectionId is required');
          if (typeof hostId !== 'string' || !hostId || hostId.length > 100) throw invalid('hostId is required');
          if (typeof file !== 'string' || !file || file.length > 255) throw invalid('file is required');
          const saved = this.s.portalStore!.getSavedHostCredentials(portalUser.id, hostId);
          if (!saved) throw notFound('Saved host not found');
          if (!saved.account || saved.secret === undefined) throw invalid('Saved host does not have stored credentials');
          const remote = req.socket.remoteAddress ?? 'unknown';
          const wait = this.s.ipLimiter.blocked(`client-ip:${remote}`);
          if (wait) throw tooMany(wait);
          try {
            const opened = await this.s.fmsWire.openFileBinding({ connectionId, expectedHost: saved.host, file, account: saved.account, secret: saved.secret });
            binding = opened.binding;
            ctx.db = binding.dbId;
            ctx.generation = binding.generation;
            this.s.logs.audit({ requestId: ctx.requestId, db: binding.dbId, stage: 'authenticate', decision: 'allow', reason: `fms-wire:${opened.hostLabel} [client/saved-host]`, generation: binding.generation });
            try {
              this.s.portalStore?.touchSavedHostConnected(portalUser.id, saved.id);
            } catch { /* non-fatal timestamp update */ }
          } catch (e) {
            this.s.ipLimiter.fail(`client-ip:${remote}`);
            this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: `fms-wire:${e instanceof FmsWireError ? e.code : 'error'} [client/saved-host]` });
            throw e;
          }
        } else {
          const { database, creds } = credentialsFrom(body);
          binding = clientSignIn(this.s, req, database, creds, ctx, 'browser');
        }
        const r = this.s.sessions.bindBrowser(existing ? token : undefined, binding);
        const headers: Record<string, string> = {};
        if (r.token) headers['Set-Cookie'] = `${COOKIE}=${r.token}; Path=/; Secure; HttpOnly; SameSite=Strict`;
        return send(201, envelope(ctx.requestId, {
          database: {
            id: binding.dbId,
            name: binding.database,
            sourceKind: binding.sourceKind ?? 'local',
            ...(binding.sourceLabel ? { sourceLabel: binding.sourceLabel } : {}),
            readOnly: binding.readOnly === true,
          },
          csrfToken: r.csrf,
        }, { generation: binding.generation }), headers);
      }
      if (method === 'DELETE') {
        this.checkOrigin(req);
        const session = this.s.sessions.get(token, 'browser');
        if (!session || !token) throw unauthenticated();
        if (!this.s.sessions.checkCsrf(session, req.headers[CSRF_HEADER] as string | undefined)) throw denied('Missing or invalid CSRF token');
        const dbId = url.searchParams.get('database') ?? undefined;
        const targets = dbId ? [dbId] : [...session.bindings.keys()];
        let ended = false;
        for (const id of targets) {
          if (!session.bindings.has(id)) continue;
          ended = this.s.sessions.unbind(token, 'browser', id).ended || ended;
          this.s.logs.audit({ requestId: ctx.requestId, db: id, stage: 'authenticate', decision: 'deny', reason: 'signed-out' });
        }
        return send(204, undefined, ended ? { 'Set-Cookie': `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0` } : {});
      }
      if (method === 'GET' || method === 'HEAD') {
        // Session readback for a new tab (CLIENT-PLAN section 3): returns the existing session's CSRF token and
        // bindings. Safe without weakening CSRF: the response is readable only by our own origin (no CORS), the
        // cookie is SameSite=Strict, and any cross-site fetch metadata or foreign Origin is refused outright.
        const site = req.headers['sec-fetch-site'];
        if ((req.headers.origin !== undefined && req.headers.origin !== this.s.origin) || (site !== undefined && site !== 'same-origin' && site !== 'none')) throw denied('Session readback is same-origin only');
        const session = this.s.sessions.get(token, 'browser');
        if (!session || !token) throw unauthenticated();
        const databases = [...session.bindings.values()].map((b) => ({
          id: b.dbId,
          name: b.database,
          generation: b.generation,
          sourceKind: b.sourceKind ?? 'local',
          ...(b.sourceLabel ? { sourceLabel: b.sourceLabel } : {}),
          readOnly: b.readOnly === true,
        }));
        return send(200, envelope(ctx.requestId, { csrfToken: session.csrf, databases }));
      }
      throw new ClientError(405, 'method', 'Use GET to read the session, POST to sign in and DELETE to sign out', { Allow: 'GET, POST, DELETE' });
    }

    if (segs[0] === 'agent-token' && segs.length === 1) {
      // Agent tokens: non-browser clients only (a browser Origin is refused); the value is returned once, never as a cookie.
      if (req.headers.origin !== undefined) throw denied('Agent tokens are not issued to browser origins');
      if (method === 'DELETE') {
        const auth = String(req.headers.authorization ?? '');
        const m = /^Bearer ([A-Za-z0-9_-]{16,200})$/.exec(auth);
        const bearer = m?.[1];
        const session = this.s.sessions.get(bearer, 'agent');
        if (!session || !bearer) throw unauthenticated();
        const boundDb = [...session.bindings.values()][0]?.dbId;
        this.s.sessions.revoke(bearer, 'signed-out');
        this.s.logs.audit({ requestId: ctx.requestId, db: boundDb, stage: 'authenticate', decision: 'deny', reason: 'signed-out [client/agent]' });
        return send(204, undefined);
      }
      if (method !== 'POST') throw new ClientError(405, 'method', 'Use POST to issue an agent token or DELETE to revoke it', { Allow: 'POST, DELETE' });
      const body = await readJson(req, this.s.config.client.maxBodyBytes);
      if (body.kind !== undefined && body.kind !== 'local' && body.kind !== 'fms-wire') {
        throw invalid('kind must be "local" or "fms-wire"');
      }
      let binding: Binding;
      if (body.kind === 'fms-wire') {
        if (!this.s.fmsWire) throw new ClientError(501, 'capability-unsupported', 'Remote FileMaker Server connections are not enabled');
        const hasHost = body.host !== undefined;
        const hasConn = body.connectionId !== undefined;
        if (hasHost === hasConn) throw invalid('provide either host or connectionId');
        if (hasHost && (typeof body.host !== 'string' || !body.host.trim() || body.host.length > 255)) {
          throw invalid('host is required');
        }
        if (hasConn && (typeof body.connectionId !== 'string' || !body.connectionId || body.connectionId.length > 100)) {
          throw invalid('connectionId is required');
        }
        if (hasConn && body.acceptUntrustedTls !== undefined) {
          throw invalid('acceptUntrustedTls cannot be combined with connectionId');
        }
        if (body.acceptUntrustedTls !== undefined && typeof body.acceptUntrustedTls !== 'boolean') {
          throw invalid('acceptUntrustedTls must be a boolean');
        }
        const file = body.file;
        const account = body.account;
        const secret = body[SECRET_FIELD] ?? '';
        if (typeof file !== 'string' || !file || file.length > 255) throw invalid('file is required');
        if (typeof account !== 'string' || !account || account.length > 256) throw invalid('account is required');
        if (typeof secret !== 'string' || secret.length > 512) throw invalid('the credential must be a string');
        const remote = req.socket.remoteAddress ?? 'unknown';
        const wait = this.s.ipLimiter.blocked(`client-ip:${remote}`);
        if (wait) throw tooMany(wait);
        try {
          const opened = hasHost
            ? await this.s.fmsWire.openDirectFileBinding({
                host: body.host as string,
                acceptUntrustedTls: body.acceptUntrustedTls === true,
                file,
                account,
                secret,
              })
            : await this.s.fmsWire.openFileBinding({
                connectionId: body.connectionId as string,
                file,
                account,
                secret,
              });
          binding = opened.binding;
          ctx.db = binding.dbId;
          ctx.generation = binding.generation;
          this.s.logs.audit({ requestId: ctx.requestId, db: binding.dbId, stage: 'authenticate', decision: 'allow', reason: `fms-wire:${opened.hostLabel} [client/agent]`, generation: binding.generation });
        } catch (e) {
          this.s.ipLimiter.fail(`client-ip:${remote}`);
          this.s.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: `fms-wire:${e instanceof FmsWireError ? e.code : 'error'} [client/agent]` });
          throw e;
        }
      } else {
        const { database, creds } = credentialsFrom(body);
        binding = clientSignIn(this.s, req, database, creds, ctx, 'agent');
      }
      let issued: { token: string; expiresAt: number };
      try {
        issued = this.s.sessions.issueAgent(binding);
      } catch (e) {
        if (binding.sourceKind === 'fms-wire') this.s.fmsWire?.disposeBinding(binding);
        throw e;
      }
      return send(201, envelope(ctx.requestId, {
        tokenType: 'Bearer',
        accessToken: issued.token,
        expiresAt: new Date(issued.expiresAt).toISOString(),
        database: {
          id: binding.dbId,
          name: binding.database,
          ...(binding.sourceKind === 'fms-wire'
            ? {
                sourceKind: 'fms-wire' as const,
                ...(binding.sourceLabel ? { sourceLabel: binding.sourceLabel } : {}),
                readOnly: binding.readOnly === true,
              }
            : {}),
        },
      }, { generation: binding.generation }));
    }

    if (segs[0] !== 'databases') throw notFound();
    const session = this.s.sessions.get(token, 'browser');
    if (!session || !token) throw unauthenticated();

    if (segs.length === 1) {
      if (method !== 'GET' && method !== 'HEAD') throw readOnly();
      const value = [...session.bindings.values()].map((b) => ({
        id: b.dbId,
        name: b.database,
        generation: b.generation,
        sourceKind: b.sourceKind ?? 'local',
        ...(b.sourceLabel ? { sourceLabel: b.sourceLabel } : {}),
        readOnly: b.readOnly === true,
      }));
      return send(200, envelope(ctx.requestId, value));
    }

    const dbId = segs[1];
    const binding = session.bindings.get(dbId);
    // A file this session has not signed in to is indistinguishable from one that does not exist.
    if (!binding) throw unauthenticated();
    const scope = binding.scope;
    const drop = () => {
      sessionGlobals.clearScope(binding.scope);
      this.s.sessions.unbind(token, 'browser', dbId);
    };

    // Safe layout/catalog cache refresh helper (reconciles security before advancing generation; drops binding on any security change).
    const refreshBinding = async (): Promise<{ generation: number; refreshed: true }> => {
      ctx.db = binding.dbId;
      ctx.account = this.s.logs.id('account', binding.database.toLowerCase(), binding.principal.accountId);
      if (isRemoteBinding(binding)) {
        if (!this.s.fmsWire) throw new ClientError(501, 'capability-unsupported', 'Remote FileMaker Server connections are not enabled');
        const handle = this.s.fmsWire.getBindingHandle(binding);
        if (!handle) { drop(); throw stale('The remote FileMaker Server session is no longer active; sign in again'); }
        const beforeSnap = handle.snapshot;
        const releaseBefore = beforeSnap.lease();
        let fresh: ReadSnapshot;
        try {
          const beforeDigest = principalSecurityDigest(beforeSnap, binding.principal.accountId, binding.principal.privilegeSetId);
          fresh = await this.s.fmsWire.refreshBindingSnapshot(binding);
          const reconciled = reconcilePrincipalAfterSecurityChange(beforeSnap, fresh, binding.principal, { remote: true });
          const afterDigest = reconciled.ok
            ? principalSecurityDigest(fresh, reconciled.principal.accountId, reconciled.principal.privilegeSetId)
            : undefined;
          if (
            !reconciled.ok
            || !samePrincipalBaseline(binding.principal, reconciled.principal)
            || (beforeDigest !== undefined && beforeDigest !== afterDigest)
          ) {
            drop();
            throw stale('Account or security settings changed; sign in again');
          }
          binding.principal = reconciled.principal;
          binding.generation = fresh.generation.seq;
          this.s.ops.discardScope(binding.scope);
          ctx.generation = binding.generation;
          return { generation: binding.generation, refreshed: true };
        } finally {
          releaseBefore();
        }
      }
      let latestLease: ReturnType<Host['acquire']>;
      try {
        latestLease = this.s.host.acquire(binding.database);
      } catch (e) {
        drop();
        if (e instanceof NativeError) throw stale(`The file is unavailable (${e.code}); sign in again when it is back`);
        throw e;
      }
      try {
        const reconciled = reconcilePrincipalAfterSecurityChange(latestLease.snapshot, latestLease.snapshot, binding.principal, { remote: false });
        const curDigest = reconciled.ok
          ? principalSecurityDigest(latestLease.snapshot, reconciled.principal.accountId, reconciled.principal.privilegeSetId)
          : undefined;
        if (
          !reconciled.ok
          || !samePrincipalBaseline(binding.principal, reconciled.principal)
          || !binding.accountCredentialDigest
          || curDigest !== binding.accountCredentialDigest
        ) {
          drop();
          throw stale('Account or security settings changed; sign in again');
        }
        const oldScope = binding.scope;
        binding.principal = reconciled.principal;
        binding.generation = latestLease.snapshot.generation.seq;
        binding.scope = newScope();
        this.s.ops.discardScope(oldScope);
        sessionGlobals.migrateScope(oldScope, binding.scope);
        uiBridgeOf(this.s).migrateScope(oldScope, binding.scope);
        ctx.generation = binding.generation;
        return { generation: binding.generation, refreshed: true };
      } finally {
        latestLease.release();
      }
    };

    if (segs[2] === 'refresh' && segs.length === 3 && method === 'POST') {
      this.checkOrigin(req);
      if (!this.s.sessions.checkCsrf(session, req.headers[CSRF_HEADER] as string | undefined)) throw denied('Missing or invalid CSRF token');
      readAuthorized(this.s, binding.principal, ctx);
      const r = await refreshBinding();
      return send(200, envelope(ctx.requestId, r, { generation: r.generation }));
    }

    // On remote FMS bindings whose sibling session committed a non-security layout/design change,
    // transparently clear the cached FmsWireSnapshot before serving layout/theme/catalog metadata.
    const refreshableMeta = segs[2] === 'layouts' || segs[2] === 'themes' || segs[2] === 'catalog' || segs[2] === 'graph' || segs[2] === 'scripts-workspace' || segs[2] === 'database';
    if (method === 'GET' && refreshableMeta && isRemoteBinding(binding) && this.s.fmsWire?.isBindingDesignDirty(binding)) {
      await refreshBinding();
    }

    const lease = useBinding(this.s, binding, ctx, drop);
    let leaseReleased = false;
    const releaseLease = () => {
      if (!leaseReleased) {
        leaseReleased = true;
        lease.release();
      }
    };
    try {
      const isConfigReadOnly = this.s.config.readOnly === true || (!isRemoteBinding(binding) && this.s.host.config(binding.database)?.readOnly === true);
      const isReadOnly = isConfigReadOnly;
      const rc: ReadRequestContext = {
        snapshot: lease.snapshot,
        principal: binding.principal,
        requestId: ctx.requestId,
        cancellation: cancellation(this.s.config.limits.requestMs),
        scope,
        readOnly: isReadOnly,
        designWriteAllowed: !isConfigReadOnly,
        ...(isRemoteBinding(binding) ? { remoteRuntime: this.s.fmsWire?.getRuntimeConfig(binding) } : {}),
      };
      const out = (result: unknown, code = 200) => publishTwoPhase(result, (data) => {
        // Budget, size and generation are checked on the final serialized response before anything is published;
        // a two-phase view result is then committed (409 on a lost race) and only then are the bytes sent.
        rc.cancellation.check();
        const buf = Buffer.from(json(envelope(ctx.requestId, data, { generation: lease.snapshot.generation.seq })), 'utf8');
        if (buf.length > this.s.config.client.maxResponseBytes) throw new ClientError(429, 'resource-limit', `The response exceeds ${this.s.config.client.maxResponseBytes} bytes; request a smaller page`);
        confirmBeforePublish(this.s, lease.snapshot, drop, binding);
        // The deadline may pass during serialization: check again immediately before the synchronous commit.
        rc.cancellation.check();
        return () => send(code, buf);
      });
      const [, , resource, id, sub, subId, leaf, leafId] = segs;
      const stateChanging = method === 'POST' || method === 'PATCH' || method === 'DELETE' || method === 'PUT';
      if (resource === 'views' && sub === 'records' && stateChanging && !(segs.length === 9 && leaf === 'portals' && segs[8] === 'rows' && method === 'POST')) throw readOnly();
      if (stateChanging) {
        this.checkOrigin(req);
        if (!this.s.sessions.checkCsrf(session, req.headers[CSRF_HEADER] as string | undefined)) throw denied('Missing or invalid CSRF token');
      }
      if (resource === 'records') {
        if (method === 'POST' && segs.length === 3) {
          const body = await readJson(req, this.s.config.limits.maxWriteBodyBytes);
          releaseLease();
          const res = await executeClientWrite(this.s, binding, 'create', body, ctx, rc.cancellation, drop);
          return send(201, envelope(ctx.requestId, res, { generation: res.generation }));
        }
        if (method === 'PATCH' && segs.length === 4) {
          const recId = intId(id, 'recordId');
          const body = await readJson(req, this.s.config.limits.maxWriteBodyBytes);
          releaseLease();
          const res = await executeClientWrite(this.s, binding, 'update', body, ctx, rc.cancellation, drop, recId);
          return send(200, envelope(ctx.requestId, res, { generation: res.generation }));
        }
        if (method === 'DELETE' && segs.length === 4) {
          const recId = intId(id, 'recordId');
          const hasBody = (req.headers['content-length'] && req.headers['content-length'] !== '0') || !!req.headers['transfer-encoding'];
          const body: Record<string, unknown> = hasBody
            ? await readJson(req, this.s.config.client.maxBodyBytes)
            : Object.fromEntries(url.searchParams.entries());
          releaseLease();
          const res = await executeClientWrite(this.s, binding, 'delete', body, ctx, rc.cancellation, drop, recId);
          return send(200, envelope(ctx.requestId, res, { generation: res.generation }));
        }
        if (method === 'POST' && segs.length === 5 && sub === 'duplicate') {
          const recId = intId(id, 'recordId');
          const body = await readJson(req, this.s.config.client.maxBodyBytes);
          releaseLease();
          const res = await executeDuplicateRecord(this.s, binding, body, ctx, rc.cancellation, drop, recId);
          return send(201, envelope(ctx.requestId, res, { generation: res.generation }));
        }
        throw new ClientError(405, 'method', 'Use POST /records, POST /records/{id}/duplicate, PATCH /records/{id}, or DELETE /records/{id}', { Allow: 'POST, PATCH, DELETE' });
      }
      if (resource === 'design') {
        const body = (await readJson(req, this.s.config.limits.maxWriteBodyBytes)) as Record<string, unknown>;
        const txOpts = { transactionId: body.transactionId, expectedGeneration: body.expectedGeneration };
        let operations: DesignOperation[];
        let successCode = 201;
        if (id === 'tables' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'add_table', ...rest } as DesignOperation];
        } else if (id === 'tables' && segs.length === 4 && method === 'PATCH') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'rename_table', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'tables' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_table', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'fields' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'add_field', ...rest } as DesignOperation];
        } else if (id === 'fields' && segs.length === 4 && method === 'PATCH') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'update_field_options', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'fields' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_field', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'occurrences' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'add_table_occurrence', ...rest } as DesignOperation];
        } else if (id === 'occurrences' && segs.length === 4 && method === 'PATCH') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'update_table_occurrence', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'occurrences' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_table_occurrence', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'relationships' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'add_relationship', ...rest } as DesignOperation];
        } else if (id === 'relationships' && segs.length === 4 && method === 'PATCH') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'update_relationship', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'relationships' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_relationship', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'value-lists' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_value_list', ...rest } as DesignOperation];
        } else if (id === 'value-lists' && segs.length === 4 && method === 'PATCH') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'update_value_list', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'value-lists' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_value_list', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'calculations' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'set_field_calculation', ...rest } as DesignOperation];
        } else if (id === 'scripts' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_script', ...rest } as DesignOperation];
        } else if (id === 'scripts' && segs.length === 4 && method === 'PATCH') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'patch_script_steps', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'scripts' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_script', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'layouts' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_layout', ...rest } as DesignOperation];
        } else if (id === 'layouts' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_layout', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'layout-objects' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_layout_object', ...rest } as DesignOperation];
        } else if (id === 'layout-objects' && segs.length === 4 && method === 'PATCH') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'update_layout_object', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'layout-objects' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_layout_object', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'custom-functions' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_custom_function', ...rest } as DesignOperation];
        } else if (id === 'custom-functions' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_custom_function', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'file-options' && segs.length === 4 && method === 'PATCH') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'update_file_options', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'data-sources' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_data_source', ...rest } as DesignOperation];
        } else if (id === 'data-sources' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_data_source', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'menus' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_custom_menu', ...rest } as DesignOperation];
        } else if (id === 'menus' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_custom_menu', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'menu-sets' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_custom_menu_set', ...rest } as DesignOperation];
        } else if (id === 'menu-sets' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_custom_menu_set', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'accounts' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_account', ...rest } as DesignOperation];
        } else if (id === 'accounts' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_account', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'privilege-sets' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_privilege_set', ...rest } as DesignOperation];
        } else if (id === 'privilege-sets' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_privilege_set', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'extended-privileges' && segs.length === 4 && method === 'POST') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'upsert_extended_privilege', ...rest } as DesignOperation];
        } else if (id === 'extended-privileges' && segs.length === 4 && method === 'DELETE') {
          const { transactionId: _t, expectedGeneration: _g, ...rest } = body;
          operations = [{ op: 'delete_extended_privilege', ...rest } as DesignOperation];
          successCode = 200;
        } else if (id === 'transactions' && segs.length === 4 && method === 'POST') {
          if (!Array.isArray(body.operations)) throw invalid('design transaction requires an operations array');
          operations = body.operations as DesignOperation[];
          successCode = 200;
        } else {
          throw notFound();
        }
        releaseLease();
        const res = await executeDesignWrite(this.s, binding, operations, txOpts, ctx, drop);
        return send(successCode, envelope(ctx.requestId, res, { generation: res.generation }));
      }
      if (resource === 'scripts' && id === 'run-button' && segs.length === 4 && method === 'POST') {
        const body = (await readJson(req, this.s.config.limits.maxWriteBodyBytes)) as Record<string, unknown>;
        releaseLease();
        const res = await executeLayoutButtonScript(this.s, binding, body, ctx, rc.cancellation, drop);
        return send(200, envelope(ctx.requestId, res, { generation: res.generation }));
      }
      if (resource === 'scripts' && id === 'run-trigger' && segs.length === 4 && method === 'POST') {
        const body = (await readJson(req, this.s.config.limits.maxWriteBodyBytes)) as Record<string, unknown>;
        releaseLease();
        const res = await executeTriggerScript(this.s, binding, body, ctx, rc.cancellation, drop);
        return send(200, envelope(ctx.requestId, res, { generation: 'generation' in res ? res.generation : binding.generation }));
      }
      if (resource === 'globals' && segs.length === 5 && method === 'PUT') {
        readAuthorized(this.s, binding.principal, ctx);
        this.s.ops.access(rc);
        const tableId = intId(id, 'tableId');
        const fieldId = intId(sub, 'fieldId');
        const tableAuth = authorize(binding.principal, 'read', { database: lease.snapshot.database, tableId }, lease.snapshot);
        if (tableAuth.effect !== 'allow') throw denied('This table is not available to this account');
        const table = lease.snapshot.catalog().tables.find((t) => t.id === tableId);
        const field = table?.fields.find((f) => f.id === fieldId);
        if (!table || !field) throw notFound('No such field');
        if (binding.principal.profile.kind === 'custom' && !isFieldReadable(tablePolicyOf(binding.principal.profile, tableId), fieldId)) {
          throw denied('This field is not available to this account');
        }
        if (!field.global || field.kind !== 'normal' || field.type === 'container') {
          throw invalid('Only non-container normal global fields can hold session values');
        }
        const body = await readJson(req, this.s.config.client.maxBodyBytes);
        const rawVal = body.value === undefined ? null : body.value;
        if (rawVal !== null && typeof rawVal !== 'string' && typeof rawVal !== 'number') {
          throw invalid('value must be a string, number, or null');
        }
        const rep = body.repetition === undefined ? 1 : body.repetition;
        const maxRep = Math.max(1, field.repetitions ?? 1);
        if (typeof rep !== 'number' || !Number.isSafeInteger(rep) || rep < 1 || rep > maxRep) {
          throw invalid(`repetition must be an integer between 1 and ${maxRep}`);
        }
        const typed = parseGlobalInput(rawVal, field.type, lease.snapshot.dateOrder());
        sessionGlobals.set(binding.scope, tableId, fieldId, typed, rep);
        this.s.ops.discardScope(binding.scope);
        return out({
          tableId,
          fieldId,
          repetition: rep,
          value: typed.t === 'null' ? null : typed.t === 'unparsed' ? typed.raw : typed.v,
        });
      }
      readAuthorized(this.s, binding.principal, ctx);

      if (resource === 'events' && segs.length === 3 && method === 'GET') {
        this.s.ops.access(rc);
        releaseLease();
        uiBridgeOf(this.s).registerBrowserWindow(binding, req, res);
        return;
      }
      if (resource === 'windows' && segs.length === 5 && method === 'POST') {
        this.s.ops.access(rc);
        if (!id || id.length > 80) throw invalid('windowId is required');
        const body = await readJson(req, this.s.config.client.maxBodyBytes * 8);
        if (sub === 'ack') return out(uiBridgeOf(this.s).ackCommand(binding.scope, id, body));
        if (sub === 'state') return out(uiBridgeOf(this.s).updateBrowserState(binding.scope, id, body));
        throw notFound();
      }
      if (resource === 'catalog' && segs.length === 3 && method === 'GET') return out(await this.s.ops.catalog(rc));
      if (resource === 'capabilities' && segs.length === 3 && method === 'GET') return out(this.s.ops.capabilities(rc));
      if (resource === 'layouts' && segs.length === 3 && method === 'GET') return out(await this.s.ops.layouts(rc));
      if (resource === 'layouts' && segs.length === 4 && method === 'GET') return out(await this.s.ops.describeLayout(rc, intId(id, 'layoutId')));
      if (resource === 'themes' && segs.length === 4 && method === 'GET') return out(await this.s.ops.theme(rc, intId(id, 'themeId')));
      if (resource === 'graph' && segs.length === 3 && method === 'GET') {
        this.s.ops.access(rc);
        const isCustom = binding.principal.profile.kind === 'custom';
        let scopeOpt: { occurrenceIds?: ReadonlySet<number> } | undefined;
        if (isCustom) {
          const cat = lease.snapshot.catalog();
          const visibleTables = new Set(
            cat.tables
              .filter((t) => authorize(binding.principal, 'read', { database: lease.snapshot.database, tableId: t.id }, lease.snapshot).effect === 'allow')
              .map((t) => t.id),
          );
          scopeOpt = { occurrenceIds: new Set(cat.occurrences.filter((o) => visibleTables.has(o.tableId)).map((o) => o.id)) };
        }
        const graph = buildRelationshipGraphData(lease.snapshot, scopeOpt);
        if (isCustom) {
          const occTable = new Map<number, number | null>();
          for (const occ of graph.occurrences) {
            occTable.set(occ.id, occ.baseTableId);
            if (occ.baseTableId !== null) {
              const tp = tablePolicyOf(binding.principal.profile, occ.baseTableId);
              occ.fields = occ.fields.filter((f) => isFieldReadable(tp, f.id));
            }
          }
          const fieldAllowed = (occId: number, fieldId: number): boolean => {
            const tid = occTable.get(occId);
            if (tid === null || tid === undefined) return true;
            return isFieldReadable(tablePolicyOf(binding.principal.profile, tid), fieldId);
          };
          graph.relationships = graph.relationships.filter((rel) =>
            rel.predicates.every((p) => fieldAllowed(rel.leftOccurrenceId, p.leftFieldId) && fieldAllowed(rel.rightOccurrenceId, p.rightFieldId)),
          );
        }
        return out(graph);
      }
      if (resource === 'scripts-workspace' && method === 'GET') {
        const adm = designAdmission(lease.snapshot, binding.principal);
        if (!adm.ok) {
          if (adm.status === 410) throw new ClientError(410, 'stale-generation', 'The file changed since you signed in; sign in again');
          throw denied('Script inspection is not permitted for this account');
        }
        if (segs.length === 3) return out(buildScriptsWorkspaceData(lease.snapshot));
        if (segs.length === 4) {
          const detail = buildScriptDetail(lease.snapshot, intId(id, 'scriptId'));
          if (!detail) throw notFound('No such script');
          return out(detail);
        }
      }
      if (resource === 'inspect' && id === 'scripts' && segs.length === 4 && method === 'GET') {
        return out(this.s.ops.listScripts(rc, url.searchParams.get('cursor') ?? undefined));
      }
      if (resource === 'inspect' && id === 'calculation' && segs.length === 6 && subId === 'evaluate' && method === 'GET') {
        // B5 read-only withheld evaluation: admission first inside ops.evaluateWithheld.
        return out(this.s.ops.evaluateWithheld(rc, { ...Object.fromEntries(url.searchParams), fieldId: sub }));
      }
      if (resource === 'inspect' && segs.length === 5 && method === 'GET') {
        // Admission is decided inside ops.inspect before any id is validated or looked up (uniform 403).
        return out(this.s.ops.inspect(rc, { kind: id, nativeId: sub, tableId: url.searchParams.get('tableId') ?? undefined }));
      }
      if (resource === 'security' && segs.length === 3 && method === 'GET') {
        this.s.ops.access(rc);
        const adm = designAdmission(lease.snapshot, binding.principal);
        if (!adm.ok) throw denied('Full Access privileges are required to view or manage security');
        return out(buildSecuritySummary(lease.snapshot));
      }
      if (resource === 'database' && method === 'GET') {
        this.s.ops.access(rc);
        const includeDesignDetails = designAdmission(lease.snapshot, binding.principal).ok;
        const isCustom = binding.principal.profile.kind === 'custom';
        const tableIds = isCustom
          ? new Set(
              lease.snapshot.catalog().tables
                .filter((t) => authorize(binding.principal, 'read', { database: lease.snapshot.database, tableId: t.id }, lease.snapshot).effect === 'allow')
                .map((t) => t.id),
            )
          : undefined;
        if (id === 'tables' && segs.length === 4) {
          return out(buildDatabaseTablesData(lease.snapshot, { tableIds, includeDesignDetails }));
        }
        if (id === 'tables' && sub && subId === 'fields' && segs.length === 6) {
          const tableId = intId(sub, 'tableId');
          let fieldIdsByTable: Map<number, ReadonlySet<number>> | undefined;
          if (isCustom) {
            const tbl = lease.snapshot.catalog().tables.find((t) => t.id === tableId);
            if (tbl) {
              const tp = tablePolicyOf(binding.principal.profile, tableId);
              fieldIdsByTable = new Map([[tableId, new Set(tbl.fields.filter((f) => isFieldReadable(tp, f.id)).map((f) => f.id))]]);
            }
          }
          const fieldsData = buildDatabaseFieldsData(lease.snapshot, tableId, { tableIds, fieldIdsByTable, includeDesignDetails });
          if (!fieldsData) throw notFound('No such table');
          return out(fieldsData);
        }
      }
      if (resource === 'assets' && id === 'images' && segs.length === 5 && (method === 'GET' || method === 'HEAD')) {
        this.s.ops.access(rc);
        const imageId = intId(sub, 'imageId');
        const asset = lease.snapshot.fetchImageAsset
          ? await lease.snapshot.fetchImageAsset(imageId)
          : lease.snapshot.readImageAsset?.(imageId);
        if (!asset) throw notFound('Image asset not found');
        confirmBeforePublish(this.s, lease.snapshot, drop, binding);
        return send(200, Buffer.from(asset.data), mediaResponseHeaders(asset));
      }
      if (resource === 'tables' && segs.length === 9 && sub === 'records' && leaf === 'fields' && segs[8] === 'container') {
        const tableId = intId(id, 'tableId');
        const recordId = intId(subId, 'recordId');
        const fieldId = intId(leafId, 'fieldId');
        const repParam = url.searchParams.get('rep');
        const repetition = repParam !== null ? intId(repParam, 'rep') : 1;
        if (method === 'GET' || method === 'HEAD') {
          const adm = presentationAccess(lease.snapshot, binding.principal);
          if (!adm.ok) {
            if (adm.status === 410) throw stale();
            throw denied('Container read is not permitted');
          }
          const containerField = lease.snapshot.catalog().tables.find((t) => t.id === tableId)?.fields.find((x) => x.id === fieldId);
          if (lease.snapshot.prepareTable && !containerField?.global) await lease.snapshot.prepareTable(tableId);
          const decision = authorizeContainerRead(lease.snapshot, adm.access, tableId, recordId, fieldId, { repetition, cancellation: rc.cancellation });
          if (!decision.ok) {
            if (decision.status === 403) throw denied('Container read is not permitted');
            throw notFound('Container content not found');
          }
          const download = url.searchParams.get('download') === '1';
          const payload = lease.snapshot.fetchContainerPayload
            ? await lease.snapshot.fetchContainerPayload(tableId, decision.blobId, { download })
            : lease.snapshot.readContainerPayload?.(tableId, decision.blobId, { download });
          if (payload) {
            confirmBeforePublish(this.s, lease.snapshot, drop, binding);
            return send(200, Buffer.from(payload.data), containerResponseHeaders(payload, download ? 'attachment' : 'inline'));
          }
          const asset = lease.snapshot.fetchContainerBlob
            ? await lease.snapshot.fetchContainerBlob(tableId, decision.blobId)
            : lease.snapshot.readContainerBlob?.(tableId, decision.blobId);
          if (!asset) throw notFound('Container content not found');
          confirmBeforePublish(this.s, lease.snapshot, drop, binding);
          return send(200, Buffer.from(asset.data), mediaResponseHeaders(asset));
        }
        if (method === 'PUT' || method === 'POST') {
          const maxBytes = MAX_CONTAINER_UPLOAD_BYTES + 64 * 1024;
          const declared = Number(req.headers['content-length'] ?? NaN);
          if (Number.isFinite(declared) && declared > maxBytes) {
            throw new ClientError(413, 'payload-too-large', `Container uploads are limited to ${MAX_CONTAINER_UPLOAD_BYTES} bytes`);
          }
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const c of req) {
            total += (c as Buffer).length;
            if (total > maxBytes) throw new ClientError(413, 'payload-too-large', `Container uploads are limited to ${MAX_CONTAINER_UPLOAD_BYTES} bytes`);
            chunks.push(c as Buffer);
          }
          const parsed = parseMultipartSingleFile(
            Buffer.concat(chunks),
            String(req.headers['content-type'] ?? 'application/octet-stream'),
            MAX_CONTAINER_UPLOAD_BYTES,
            typeof req.headers['x-filename'] === 'string' ? req.headers['x-filename'] : undefined,
          );
          const layoutParam = url.searchParams.get('layoutId');
          const layoutId = layoutParam !== null ? intId(layoutParam, 'layoutId') : undefined;
          releaseLease();
          const res = await executeContainerWrite(
            this.s,
            binding,
            { tableId, recordId, fieldId, repetition, ...(layoutId !== undefined ? { layoutId } : {}), payload: parsed },
            ctx,
            rc.cancellation,
            drop,
          );
          return send(200, envelope(ctx.requestId, res, { generation: res.generation }));
        }
        if (method === 'DELETE') {
          const layoutParam = url.searchParams.get('layoutId');
          const layoutId = layoutParam !== null ? intId(layoutParam, 'layoutId') : undefined;
          releaseLease();
          const res = await executeContainerWrite(
            this.s,
            binding,
            { tableId, recordId, fieldId, repetition, ...(layoutId !== undefined ? { layoutId } : {}), payload: null },
            ctx,
            rc.cancellation,
            drop,
          );
          return send(200, envelope(ctx.requestId, res, { generation: res.generation }));
        }
        throw new ClientError(405, 'method', 'Use GET, PUT, or DELETE on container field', { Allow: 'GET, PUT, DELETE' });
      }
      if (resource === 'assets') throw notFound('Asset not found');
      if (resource === 'views') {
        if (segs.length === 3 && method === 'POST') {
          const viewReq = await readJson(req, this.s.config.client.maxBodyBytes);
          if (lease.snapshot.prepareForLayout && typeof viewReq.layoutId === 'number') {
            const changed = await lease.snapshot.prepareForLayout(viewReq.layoutId);
            if (changed) this.s.ops.discardScope(binding.scope);
          }
          return out(await this.s.ops.openView(rc, viewReq), 201);
        }
        const viewId = id;
        if (!viewId || viewId.length > 100) throw invalid('viewId is required');
        const cursor = url.searchParams.get('cursor') ?? undefined;
        const jumpParam = url.searchParams.get('jump') ?? undefined;
        const recordIdParam = url.searchParams.get('recordId') ?? undefined;
        const formatParam = url.searchParams.get('format') ?? undefined;
        if ([...url.searchParams.keys()].some((k) => k !== 'cursor' && k !== 'jump' && k !== 'recordId' && k !== 'format')) {
          throw invalid('Only cursor, jump, recordId or format parameters are accepted');
        }
        if (cursor !== undefined && jumpParam !== undefined) throw invalid('cursor and jump cannot be combined');
        if (segs.length === 5 && sub === 'export' && (method === 'GET' || method === 'HEAD')) {
          if (cursor !== undefined || jumpParam !== undefined || recordIdParam !== undefined) throw invalid('export accepts only the format parameter');
          const fmt = formatParam ?? 'csv';
          if (fmt !== 'csv' && fmt !== 'tsv') throw invalid('format must be csv or tsv');
          const exported = await this.s.ops.exportRecords(rc, viewId, fmt);
          confirmBeforePublish(this.s, lease.snapshot, drop, binding);
          return send(200, exported.bytes, exported.headers);
        }
        if (formatParam !== undefined) throw invalid('format is only accepted on view export');
        if (segs.length === 6 && sub === 'charts' && method === 'GET') {
          if (cursor !== undefined || jumpParam !== undefined) throw invalid('charts accept only an optional recordId parameter');
          const recId = recordIdParam !== undefined ? intId(recordIdParam, 'recordId') : undefined;
          return out(await this.s.ops.chartData(rc, viewId, intId(subId, 'objectId'), recId));
        }
        if (segs.length === 5 && sub === 'related' && method === 'POST') {
          if (cursor !== undefined || jumpParam !== undefined || recordIdParam !== undefined) throw invalid('POST /views/{viewId}/related takes no query parameters');
          const relBody = await readJson(req, this.s.config.client.maxBodyBytes);
          if (lease.snapshot.prepareForLayout && typeof relBody.targetLayoutId === 'number') {
            await lease.snapshot.prepareForLayout(relBody.targetLayoutId);
          }
          return out(await this.s.ops.openRelated(rc, viewId, relBody), 201);
        }
        if (segs.length === 9 && sub === 'records' && leaf === 'portals' && segs[8] === 'rows' && method === 'POST') {
          const parentRecId = intId(subId, 'recordId');
          const portalObjId = intId(leafId, 'objectId');
          const body = await readJson(req, this.s.config.limits.maxWriteBodyBytes);
          const info = await this.s.ops.authorizePortalCreate(rc, viewId, parentRecId, portalObjId);
          const clientValues = body.values && typeof body.values === 'object' && !Array.isArray(body.values)
            ? (body.values as Record<string, unknown>)
            : {};
          // Foreign keys from the authorized parent record always win over client-supplied values.
          const mergedValues: Record<string, unknown> = { ...clientValues, ...info.foreignKeys };
          releaseLease();
          const res = await executeClientWrite(
            this.s,
            binding,
            'create',
            { tableId: info.tableId, values: mergedValues, ...(body.transactionId !== undefined ? { transactionId: body.transactionId } : {}) },
            ctx,
            rc.cancellation,
            drop,
          );
          return send(201, envelope(ctx.requestId, res, { generation: res.generation }));
        }
        if (segs.length === 5 && sub === 'records' && method === 'GET') {
          if (recordIdParam !== undefined) throw invalid('recordId is only accepted on value-lists');
          if (jumpParam !== undefined) {
            const target = jumpParam === 'last' ? 'last' : intId(jumpParam, 'jump');
            if (target !== 'last' && target < 1) throw invalid('jump must be "last" or an integer >= 1');
            return out(await this.s.ops.jumpRecords(rc, viewId, target));
          }
          return out(await this.s.ops.records(rc, viewId, cursor));
        }
        if (jumpParam !== undefined) throw invalid('jump is only accepted on view records');
        if (segs.length === 6 && sub === 'value-lists' && method === 'GET') {
          const recId = recordIdParam !== undefined ? intId(recordIdParam, 'recordId') : undefined;
          return out(await this.s.ops.valueList(rc, viewId, intId(subId, 'listId'), cursor, recId));
        }
        if (recordIdParam !== undefined) throw invalid('recordId is only accepted on value-lists');
        if (segs.length === 4 && method === 'PATCH') return out(await this.s.ops.updateView(rc, viewId, await readJson(req, this.s.config.client.maxBodyBytes)));
        if (segs.length === 8 && sub === 'records' && leaf === 'portals' && method === 'GET') return out(await this.s.ops.portal(rc, viewId, intId(subId, 'recordId'), intId(leafId, 'objectId'), cursor));
      }
      if (stateChanging) throw readOnly();
      throw notFound();
    } finally {
      releaseLease();
    }
  }

}
