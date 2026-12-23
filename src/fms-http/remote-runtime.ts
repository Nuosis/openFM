// Remote record CRUD and script execution for FMS-hosted files over FileMaker Server's HTTPS Data API
// (`/fmi/data/vLatest/databases/{db}/...`) with an OData v4 (`/fmi/odata/v4/{db}/...`) table-level fallback.
//
// Port-5003 wire sessions handle design; record runtime goes through FMS's own engines so validation,
// auto-enter, triggers, privileges and script execution run exactly as FileMaker Server performs them.
//
// Data API sessions are always closed (`DELETE .../sessions/{token}`) in `finally`, on success and on error,
// so FMS Data API session slots never leak. Credentials and tokens never appear in error messages.
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { ClientError, unsupported } from '../client-api/errors.ts';

export interface FmsRemoteRuntimeConfig {
  readonly host: string;
  /** HTTPS port of FileMaker Server's web publishing engine (default 443). */
  readonly httpsPort?: number;
  readonly database: string;
  readonly account: string;
  readonly password: string;
  readonly acceptUntrustedTls?: boolean;
  /** Per-request timeout (default 30 s). */
  readonly timeoutMs?: number;
  /**
   * Replace `https://{host}:{httpsPort}` (e.g. an offline mock server). Plain `http:` is accepted only for loopback
   * hosts so Basic credentials never cross a network unencrypted.
   */
  readonly baseUrlOverride?: string;
  /**
   * Policy-validated IPv4/IPv6 literal (from `resolveAndValidateTarget` / `FmsConnectionMetadata.resolvedIp`).
   * Every TCP connection is pinned to it; `host` is still used for the Host header, TLS SNI and certificate checks.
   * Required unless `baseUrlOverride` is set.
   */
  readonly resolvedIp?: string;
  /** Optional CA PEM from the operator host config. */
  readonly ca?: string | Buffer;
}

export interface DataApiMessage {
  readonly code: string;
  readonly message: string;
}

export interface DataApiEnvelope {
  readonly response?: Record<string, unknown>;
  readonly messages?: readonly DataApiMessage[];
}

export interface RemoteWriteResult {
  readonly recordId?: string;
  readonly modId?: string;
  readonly scriptError?: string;
  readonly scriptResult?: string;
  readonly response: Record<string, unknown>;
}

export interface RemoteScriptResult {
  readonly scriptError: string;
  readonly scriptResult?: string;
  readonly response: Record<string, unknown>;
}

export interface RemoteScriptOption {
  /** Script to run after the record operation (Data API `script`). */
  readonly script?: string;
  readonly scriptParam?: string;
}

type PortalData = Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
type FieldData = Readonly<Record<string, unknown>>;

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

// ---------------------------------------------------------------------------------------------
// Configuration & transport
// ---------------------------------------------------------------------------------------------

function assertRuntimeConfig(cfg: FmsRemoteRuntimeConfig | undefined): asserts cfg is FmsRemoteRuntimeConfig {
  if (!cfg || !cfg.host || !cfg.database || !cfg.account || typeof cfg.password !== 'string') {
    throw unsupported('remote-runtime-credentials', 'Remote record runtime requires FileMaker Server Data API host, database, account and password');
  }
}

function baseUrl(cfg: FmsRemoteRuntimeConfig): URL {
  if (cfg.baseUrlOverride) {
    let url: URL;
    try {
      url = new URL(cfg.baseUrlOverride);
    } catch {
      throw new ClientError(400, 'invalid-request', 'baseUrlOverride is not a valid URL');
    }
    if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
      throw new ClientError(400, 'invalid-request', 'Plain http baseUrlOverride is only allowed for loopback hosts');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new ClientError(400, 'invalid-request', 'baseUrlOverride must be http(s)');
    }
    return url;
  }
  const port = cfg.httpsPort ?? 443;
  const host = cfg.host.includes(':') && !cfg.host.startsWith('[') ? `[${cfg.host}]` : cfg.host;
  return new URL(`https://${host}${port === 443 ? '' : `:${port}`}`);
}

interface HttpReply {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: unknown;
}

const hostNotAllowed = () => new ClientError(403, 'host-not-allowed', 'Remote runtime requires a policy-validated resolvedIp destination');
const stripBrackets = (h: string) => (h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h);

/**
 * Connection pinning for a request: a `lookup` that only ever answers with the policy-validated address, so system DNS
 * is never consulted. Returns undefined when no pin applies (loopback `baseUrlOverride` without `resolvedIp`).
 * Fails closed with 403 `host-not-allowed` when a pin is required but missing/invalid, or when the URL host is an IP
 * literal other than the pinned address (Node skips `lookup` for IP literals).
 */
function pinFor(cfg: FmsRemoteRuntimeConfig, url: URL): { address: string; family: 4 | 6; lookup: LookupFunction } | undefined {
  if (cfg.resolvedIp === undefined && cfg.baseUrlOverride) return undefined;
  const address = typeof cfg.resolvedIp === 'string' ? stripBrackets(cfg.resolvedIp) : '';
  const family = isIP(address);
  if (family !== 4 && family !== 6) throw hostNotAllowed();
  const literal = stripBrackets(url.hostname);
  if (isIP(literal) && literal.toLowerCase() !== address.toLowerCase()) throw hostNotAllowed();
  const lookup = ((_hostname: string, options: unknown, callback?: unknown) => {
    const cb = (typeof options === 'function' ? options : callback) as (...args: unknown[]) => void;
    const opts = typeof options === 'object' && options !== null ? (options as { all?: boolean }) : {};
    if (opts.all === true) cb(null, [{ address, family }]);
    else cb(null, address, family);
  }) as LookupFunction;
  return { address, family, lookup };
}

function request(
  cfg: FmsRemoteRuntimeConfig,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<HttpReply> {
  const base = baseUrl(cfg);
  const url = new URL(path, base);
  const pin = pinFor(cfg, url);
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
  const mod = url.protocol === 'http:' ? http : https;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sniHost = stripBrackets(url.hostname);
  return new Promise<HttpReply>((resolve, reject) => {
    const req = mod.request(
      url,
      {
        method,
        headers: {
          Accept: 'application/json',
          Host: url.host,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
          ...headers,
        },
        ...(url.protocol === 'https:'
          ? {
              rejectUnauthorized: cfg.acceptUntrustedTls !== true,
              minVersion: 'TLSv1.2' as const,
              maxVersion: 'TLSv1.2' as const,
              servername: isIP(sniHost) ? '' : sniHost,
              ...(cfg.ca ? { ca: cfg.ca } : {}),
            }
          : {}),
        // Pinned requests never share pooled sockets with differently-resolved connections.
        ...(pin ? { lookup: pin.lookup, agent: false } : {}),
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('response too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = undefined;
          if (text.length > 0) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = { raw: text.slice(0, 512) };
            }
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`request timed out after ${timeoutMs} ms`)));
    req.on('error', (e) => reject(new ClientError(502, 'fms-transport-error', `FileMaker Server request failed: ${e.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------------------------

/** FileMaker error codes -> HTTP status + stable code. */
function mapFmCode(fmCode: number, httpStatus: number, message: string, context: string): ClientError {
  const text = `${context}: FileMaker error ${fmCode}${message ? ` (${message})` : ''}`;
  switch (fmCode) {
    case 212: // invalid account/password
    case 952: // invalid Data API token
      return new ClientError(401, 'remote-auth-failed', text);
    case 9: // insufficient privileges (incl. fmrest/fmodata extended privilege disabled)
    case 200: // record access denied
    case 201: // field cannot be modified
    case 214: // too many failed sign-ins / account locked
      return new ClientError(403, 'remote-denied', text);
    case 101: // record missing
    case 401: // no records match
      return new ClientError(404, 'remote-record-not-found', text);
    case 102: // field missing
      return new ClientError(404, 'remote-field-not-found', text);
    case 104: // script missing
      return new ClientError(404, 'remote-script-not-found', text);
    case 105: // layout missing
      return new ClientError(404, 'remote-layout-not-found', text);
    case 106: // table missing
      return new ClientError(404, 'remote-table-not-found', text);
    case 802: // unable to open file
      return new ClientError(404, 'remote-database-not-found', text);
    case 301: // record in use
    case 306: // modId mismatch
      return new ClientError(409, fmCode === 306 ? 'remote-modid-conflict' : 'remote-record-locked', text);
    default:
      if (fmCode >= 500 && fmCode <= 511) return new ClientError(400, 'remote-validation-failed', text);
      if (httpStatus === 401) return new ClientError(401, 'remote-auth-failed', text);
      if (httpStatus === 403) return new ClientError(403, 'remote-denied', text);
      if (httpStatus === 404) return new ClientError(404, 'remote-not-found', text);
      return new ClientError(502, 'fms-remote-error', text);
  }
}

function firstMessage(body: unknown): { code: number | undefined; message: string } {
  const env = body as DataApiEnvelope | undefined;
  const m = env?.messages?.[0];
  if (m) {
    const n = Number(m.code);
    return { code: Number.isFinite(n) ? n : undefined, message: String(m.message ?? '') };
  }
  // OData error shape: { error: { code, message } }
  const o = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  if (o) {
    const n = Number(o.code);
    return { code: Number.isFinite(n) ? n : undefined, message: String(o.message ?? '') };
  }
  return { code: undefined, message: '' };
}

function raiseFor(reply: HttpReply, context: string): never {
  const { code, message } = firstMessage(reply.body);
  if (code !== undefined && code !== 0) throw mapFmCode(code, reply.status, message, context);
  if (reply.status === 401) throw new ClientError(401, 'remote-auth-failed', `${context}: authentication failed`);
  if (reply.status === 403) throw new ClientError(403, 'remote-denied', `${context}: access denied`);
  if (reply.status === 404) throw new ClientError(404, 'remote-not-found', `${context}: not found`);
  throw new ClientError(502, 'fms-remote-error', `${context}: FileMaker Server returned HTTP ${reply.status}`);
}

function okEnvelope(reply: HttpReply, context: string): Record<string, unknown> {
  const { code } = firstMessage(reply.body);
  if (reply.status < 200 || reply.status >= 300 || (code !== undefined && code !== 0)) raiseFor(reply, context);
  return ((reply.body as DataApiEnvelope | undefined)?.response ?? {}) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------
// Data API sessions
// ---------------------------------------------------------------------------------------------

const dataApiRoot = (cfg: FmsRemoteRuntimeConfig) => `/fmi/data/vLatest/databases/${encodeURIComponent(cfg.database)}`;

export interface DataApiSession {
  /** Perform an authenticated Data API request relative to `/fmi/data/vLatest/databases/{db}`. */
  call(method: string, path: string, body?: unknown): Promise<HttpReply>;
  /** Log out (`DELETE .../sessions/{token}`). Idempotent; never throws. */
  dispose(): Promise<void>;
}

/** Open a short-lived Data API session. Callers must `dispose()` it; prefer `withDataApiSession`. */
export async function openDataApiSession(cfg: FmsRemoteRuntimeConfig): Promise<DataApiSession> {
  assertRuntimeConfig(cfg);
  const basic = Buffer.from(`${cfg.account}:${cfg.password}`, 'utf8').toString('base64');
  const reply = await request(cfg, 'POST', `${dataApiRoot(cfg)}/sessions`, { Authorization: `Basic ${basic}` }, {});
  const response = okEnvelope(reply, 'Data API sign-in');
  const headerToken = reply.headers['x-fm-data-access-token'];
  const token = (typeof response.token === 'string' ? response.token : undefined) ?? (typeof headerToken === 'string' ? headerToken : undefined);
  if (!token) throw new ClientError(502, 'fms-remote-error', 'Data API sign-in returned no session token');
  let disposed = false;
  return {
    call(method, path, body) {
      if (disposed) return Promise.reject(new ClientError(410, 'remote-session-closed', 'Data API session already closed'));
      return request(cfg, method, `${dataApiRoot(cfg)}${path}`, { Authorization: `Bearer ${token}` }, body);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        await request(cfg, 'DELETE', `${dataApiRoot(cfg)}/sessions/${encodeURIComponent(token)}`, {});
      } catch {
        /* FMS expires idle sessions after 15 minutes; a failed logout must not mask the operation's outcome */
      }
    },
  };
}

/** Run `fn` inside a Data API session that is always logged out afterwards. */
export async function withDataApiSession<T>(cfg: FmsRemoteRuntimeConfig, fn: (s: DataApiSession) => Promise<T>): Promise<T> {
  const session = await openDataApiSession(cfg);
  try {
    return await fn(session);
  } finally {
    await session.dispose();
  }
}

function requireName(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new ClientError(400, 'invalid-request', `${label} is required`);
  return value;
}

function requireRecordId(value: unknown): string {
  const s = typeof value === 'number' ? String(value) : value;
  if (typeof s !== 'string' || !/^\d+$/.test(s)) throw new ClientError(400, 'invalid-request', 'recordId must be a positive integer');
  return s;
}

function scriptBody(opt: RemoteScriptOption): Record<string, string> {
  const out: Record<string, string> = {};
  if (opt.script) {
    out.script = opt.script;
    if (opt.scriptParam !== undefined) out['script.param'] = opt.scriptParam;
  }
  return out;
}

function writeResult(response: Record<string, unknown>): RemoteWriteResult {
  const str = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
  return {
    ...(str(response.recordId) !== undefined ? { recordId: str(response.recordId) } : {}),
    ...(str(response.modId) !== undefined ? { modId: str(response.modId) } : {}),
    ...(str(response.scriptError) !== undefined ? { scriptError: str(response.scriptError) } : {}),
    ...(str(response.scriptResult) !== undefined ? { scriptResult: str(response.scriptResult) } : {}),
    response,
  };
}

// ---------------------------------------------------------------------------------------------
// Data API operations
// ---------------------------------------------------------------------------------------------

export async function remoteCreateRecord(
  cfg: FmsRemoteRuntimeConfig,
  params: { readonly layout: string; readonly fieldData: FieldData; readonly portalData?: PortalData } & RemoteScriptOption,
): Promise<RemoteWriteResult> {
  assertRuntimeConfig(cfg);
  const layout = requireName(params.layout, 'layout');
  return withDataApiSession(cfg, async (s) => {
    const reply = await s.call('POST', `/layouts/${encodeURIComponent(layout)}/records`, {
      fieldData: params.fieldData ?? {},
      ...(params.portalData ? { portalData: params.portalData } : {}),
      ...scriptBody(params),
    });
    return writeResult(okEnvelope(reply, `create record on layout "${layout}"`));
  });
}

export async function remoteUpdateRecord(
  cfg: FmsRemoteRuntimeConfig,
  params: {
    readonly layout: string;
    readonly recordId: string | number;
    readonly modId?: string | number;
    readonly fieldData: FieldData;
    readonly portalData?: PortalData;
  } & RemoteScriptOption,
): Promise<RemoteWriteResult> {
  assertRuntimeConfig(cfg);
  const layout = requireName(params.layout, 'layout');
  const recordId = requireRecordId(params.recordId);
  return withDataApiSession(cfg, async (s) => {
    const reply = await s.call('PATCH', `/layouts/${encodeURIComponent(layout)}/records/${recordId}`, {
      fieldData: params.fieldData ?? {},
      ...(params.modId !== undefined ? { modId: String(params.modId) } : {}),
      ...(params.portalData ? { portalData: params.portalData } : {}),
      ...scriptBody(params),
    });
    const r = writeResult(okEnvelope(reply, `update record ${recordId} on layout "${layout}"`));
    return { ...r, recordId: r.recordId ?? recordId };
  });
}

export async function remoteDeleteRecord(
  cfg: FmsRemoteRuntimeConfig,
  params: { readonly layout: string; readonly recordId: string | number } & RemoteScriptOption,
): Promise<RemoteWriteResult> {
  assertRuntimeConfig(cfg);
  const layout = requireName(params.layout, 'layout');
  const recordId = requireRecordId(params.recordId);
  const q = new URLSearchParams(scriptBody(params)).toString();
  return withDataApiSession(cfg, async (s) => {
    const reply = await s.call('DELETE', `/layouts/${encodeURIComponent(layout)}/records/${recordId}${q ? `?${q}` : ''}`);
    const r = writeResult(okEnvelope(reply, `delete record ${recordId} on layout "${layout}"`));
    return { ...r, recordId };
  });
}

/**
 * Run a script in the context of `layout` (Data API `GET .../layouts/{layout}/script/{script}`).
 * A non-zero `scriptError` is a script outcome, not a transport failure, and is returned rather than thrown.
 */
export async function remoteRunScript(
  cfg: FmsRemoteRuntimeConfig,
  params: { readonly layout: string; readonly script: string; readonly scriptParam?: string },
): Promise<RemoteScriptResult> {
  assertRuntimeConfig(cfg);
  const layout = requireName(params.layout, 'layout');
  const script = requireName(params.script, 'script');
  const q = params.scriptParam !== undefined ? `?${new URLSearchParams({ 'script.param': params.scriptParam }).toString()}` : '';
  return withDataApiSession(cfg, async (s) => {
    const reply = await s.call('GET', `/layouts/${encodeURIComponent(layout)}/script/${encodeURIComponent(script)}${q}`);
    const response = okEnvelope(reply, `run script "${script}" on layout "${layout}"`);
    return {
      scriptError: response.scriptError === undefined || response.scriptError === null ? '0' : String(response.scriptError),
      ...(response.scriptResult !== undefined && response.scriptResult !== null ? { scriptResult: String(response.scriptResult) } : {}),
      response,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// OData v4 table-level fallback (no layout; stateless Basic auth per request)
// ---------------------------------------------------------------------------------------------

export interface ODataWriteResult {
  readonly status: number;
  readonly entity?: Record<string, unknown>;
}

/** OData key literal: numbers bare, strings single-quoted with quotes doubled. */
function odataKey(key: string | number): string {
  if (typeof key === 'number') {
    if (!Number.isFinite(key)) throw new ClientError(400, 'invalid-request', 'OData key must be finite');
    return String(key);
  }
  if (typeof key !== 'string' || key.length === 0) throw new ClientError(400, 'invalid-request', 'OData key is required');
  return `'${key.replace(/'/g, "''")}'`;
}

function odataPath(cfg: FmsRemoteRuntimeConfig, table: string, key?: string | number): string {
  const t = encodeURIComponent(requireName(table, 'table'));
  const base = `/fmi/odata/v4/${encodeURIComponent(cfg.database)}/${t}`;
  return key === undefined ? base : `${base}(${encodeURIComponent(odataKey(key))})`;
}

async function odataCall(cfg: FmsRemoteRuntimeConfig, method: string, path: string, context: string, body?: unknown): Promise<ODataWriteResult> {
  assertRuntimeConfig(cfg);
  const basic = Buffer.from(`${cfg.account}:${cfg.password}`, 'utf8').toString('base64');
  const reply = await request(cfg, method, path, { Authorization: `Basic ${basic}`, 'OData-Version': '4.0' }, body);
  const { code } = firstMessage(reply.body);
  if (reply.status < 200 || reply.status >= 300 || (code !== undefined && code !== 0)) raiseFor(reply, context);
  const entity = reply.body && typeof reply.body === 'object' ? (reply.body as Record<string, unknown>) : undefined;
  return { status: reply.status, ...(entity ? { entity } : {}) };
}

/** Create a record in `table` (`POST /fmi/odata/v4/{db}/{table}`). */
export function odataCreateRecord(cfg: FmsRemoteRuntimeConfig, params: { readonly table: string; readonly fieldData: FieldData }): Promise<ODataWriteResult> {
  assertRuntimeConfig(cfg);
  return odataCall(cfg, 'POST', odataPath(cfg, params.table), `OData create in "${params.table}"`, params.fieldData ?? {});
}

/** Update the record whose primary key is `key` (`PATCH /fmi/odata/v4/{db}/{table}(key)`). */
export function odataUpdateRecord(
  cfg: FmsRemoteRuntimeConfig,
  params: { readonly table: string; readonly key: string | number; readonly fieldData: FieldData },
): Promise<ODataWriteResult> {
  assertRuntimeConfig(cfg);
  return odataCall(cfg, 'PATCH', odataPath(cfg, params.table, params.key), `OData update in "${params.table}"`, params.fieldData ?? {});
}

/** Delete the record whose primary key is `key` (`DELETE /fmi/odata/v4/{db}/{table}(key)`). */
export function odataDeleteRecord(cfg: FmsRemoteRuntimeConfig, params: { readonly table: string; readonly key: string | number }): Promise<ODataWriteResult> {
  assertRuntimeConfig(cfg);
  return odataCall(cfg, 'DELETE', odataPath(cfg, params.table, params.key), `OData delete in "${params.table}"`);
}
