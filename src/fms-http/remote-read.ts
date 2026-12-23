// Paged remote record reads for FMS-hosted tables via official FileMaker Data API / OData v4.
//
// Primary path: FileMaker Server's HTTPS Data API (`/fmi/data/vLatest/databases/{db}/layouts/{layout}/records` and
// `/_find`) through `withDataApiSession` from remote-runtime.ts, so destination pinning, TLS options and the
// always-logout-in-`finally` guarantee are shared, not re-implemented. Fallback: OData v4
// (`/fmi/odata/v4/{db}/{table}?$top&$skip&$count=true`) when the Data API is refused (FM 9 / HTTP 403 / 404), over a
// local pinned transport that applies the same `resolvedIp` rules as remote-runtime.ts `pinFor`.
//
// Credentials and tokens never appear in error messages.
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { DateStyle } from '../../vendor/fmp12-reader/src/index.ts';
import { ClientError, unsupported } from '../client-api/errors.ts';
import type { CatalogTable, NativeRecord, NativeValue } from '../native/types.ts';
import { canonicalDecimal, typeValue } from '../native/values.ts';
import type { Criterion, FindGroup, FindNode } from '../read/views.ts';
import { withDataApiSession, type DataApiSession, type FmsRemoteRuntimeConfig } from './remote-runtime.ts';

export interface RemotePageQuery {
  readonly layoutName: string;
  readonly tableName: string;
  readonly tableId: number;
  /** 1-based offset (Data API `_offset`), default 1. */
  readonly offset: number;
  /** Page size (`_limit`), capped 1..500. */
  readonly limit: number;
  /** Optional Data API `_find` query objects (array of `{ [fieldName]: queryExpr }`). */
  readonly find?: ReadonlyArray<Record<string, string>>;
  /** Optional sort specs (`{ fieldName, sortOrder: 'ascend' | 'descend' }`). */
  readonly sort?: ReadonlyArray<{ fieldName: string; sortOrder: 'ascend' | 'descend' }>;
}

export interface RemotePagedRecord {
  readonly recordId: number;
  readonly modId: number;
  /** Field values mapped by fieldName -> string | number | null (container URLs omitted or preserved as metadata). */
  readonly fieldData: Record<string, string | number | null>;
  readonly portalData?: Record<string, ReadonlyArray<Record<string, unknown>>>;
}

export interface RemotePageResult {
  readonly source: 'data-api' | 'odata';
  readonly totalCount: number;
  readonly foundCount: number;
  readonly returnedCount: number;
  readonly offset: number;
  readonly records: RemotePagedRecord[];
}

const MAX_PAGE = 500;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

type Reply = Awaited<ReturnType<DataApiSession['call']>>;

// ---------------------------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------------------------

function assertConfig(cfg: FmsRemoteRuntimeConfig | undefined): asserts cfg is FmsRemoteRuntimeConfig {
  if (!cfg || !cfg.host || !cfg.database || !cfg.account || typeof cfg.password !== 'string') {
    throw unsupported('remote-runtime-credentials', 'Remote record reads require FileMaker Server host, database, account and password');
  }
}

function requireName(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new ClientError(400, 'invalid-request', `${label} is required`);
  return value;
}

function normOffset(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : 1;
  return n >= 1 ? n : 1;
}

function normLimit(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : 50;
  return Math.min(MAX_PAGE, Math.max(1, n));
}

function fmCode(body: unknown): { code: number | undefined; message: string } {
  const m = (body as { messages?: Array<{ code?: unknown; message?: unknown }> } | undefined)?.messages?.[0];
  if (m) {
    const n = Number(m.code);
    return { code: Number.isFinite(n) ? n : undefined, message: String(m.message ?? '') };
  }
  const o = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  if (o) {
    const n = Number(o.code);
    return { code: Number.isFinite(n) ? n : undefined, message: String(o.message ?? '') };
  }
  return { code: undefined, message: '' };
}

/** Map a failed reply to a ClientError (same status/code vocabulary as remote-runtime.ts). */
function failure(reply: Reply, context: string): ClientError {
  const { code, message } = fmCode(reply.body);
  const text = `${context}: ${code !== undefined ? `FileMaker error ${code}` : `HTTP ${reply.status}`}${message ? ` (${message})` : ''}`;
  if (code === 212 || code === 952 || reply.status === 401) return new ClientError(401, 'remote-auth-failed', text);
  if (code === 9 || code === 200 || code === 214 || reply.status === 403) return new ClientError(403, 'remote-denied', text);
  if (code === 101 || code === 401) return new ClientError(404, 'remote-record-not-found', text);
  if (code === 102) return new ClientError(404, 'remote-field-not-found', text);
  if (code === 105) return new ClientError(404, 'remote-layout-not-found', text);
  if (code === 106) return new ClientError(404, 'remote-table-not-found', text);
  if (code === 802) return new ClientError(404, 'remote-database-not-found', text);
  if (reply.status === 404) return new ClientError(404, 'remote-not-found', text);
  if (code !== undefined && code >= 500 && code <= 511) return new ClientError(400, 'remote-validation-failed', text);
  return new ClientError(502, 'fms-remote-error', text);
}

const isOk = (reply: Reply) => {
  const { code } = fmCode(reply.body);
  return reply.status >= 200 && reply.status < 300 && (code === undefined || code === 0);
};

/** FM 401 (no records match) or 101 (record missing): an empty found set, not a failure. */
const isEmptySet = (reply: Reply) => {
  const { code } = fmCode(reply.body);
  return code === 401 || code === 101;
};

// ---------------------------------------------------------------------------------------------
// Data API record parsing
// ---------------------------------------------------------------------------------------------

function toInt(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function cleanFieldData(raw: unknown): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === null || v === undefined) out[k] = null;
    else if (typeof v === 'string' || typeof v === 'number') out[k] = v;
    else if (typeof v === 'boolean') out[k] = v ? 1 : 0;
    else out[k] = null;
  }
  return out;
}

function parseDataApiRecord(raw: unknown, fallbackId: number): RemotePagedRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const recordId = toInt(r.recordId, fallbackId);
  if (recordId <= 0) return undefined;
  const portal = r.portalData && typeof r.portalData === 'object' ? (r.portalData as Record<string, unknown>) : undefined;
  let portalData: Record<string, ReadonlyArray<Record<string, unknown>>> | undefined;
  if (portal) {
    portalData = {};
    for (const [name, rows] of Object.entries(portal)) {
      if (Array.isArray(rows)) portalData[name] = rows.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
    }
  }
  return {
    recordId,
    modId: toInt(r.modId, 0),
    fieldData: cleanFieldData(r.fieldData),
    ...(portalData ? { portalData } : {}),
  };
}

function pageFromResponse(body: unknown, offset: number): RemotePageResult {
  const response = ((body as { response?: Record<string, unknown> } | undefined)?.response ?? {}) as Record<string, unknown>;
  const info = (response.dataInfo ?? {}) as Record<string, unknown>;
  const data = Array.isArray(response.data) ? response.data : [];
  const records: RemotePagedRecord[] = [];
  data.forEach((row, i) => {
    const rec = parseDataApiRecord(row, offset + i);
    if (rec) records.push(rec);
  });
  const foundCount = toInt(info.foundCount, records.length);
  return {
    source: 'data-api',
    totalCount: toInt(info.totalRecordCount, foundCount),
    foundCount,
    returnedCount: toInt(info.returnedCount, records.length),
    offset,
    records,
  };
}

// ---------------------------------------------------------------------------------------------
// Data API page reads
// ---------------------------------------------------------------------------------------------

async function dataApiPage(
  cfg: FmsRemoteRuntimeConfig,
  layout: string,
  offset: number,
  limit: number,
  find: ReadonlyArray<Record<string, string>> | undefined,
  sort: RemotePageQuery['sort'],
): Promise<RemotePageResult> {
  const lp = `/layouts/${encodeURIComponent(layout)}`;
  return withDataApiSession(cfg, async (s) => {
    if (find && find.length > 0) {
      const reply = await s.call('POST', `${lp}/_find`, {
        query: find,
        offset: String(offset),
        limit: String(limit),
        ...(sort && sort.length ? { sort } : {}),
      });
      if (isEmptySet(reply)) {
        // Empty found set: still report the table's total from a 1-record browse in the same session.
        const probe = await s.call('GET', `${lp}/records?_offset=1&_limit=1`);
        const totalCount = isOk(probe) ? pageFromResponse(probe.body, 1).totalCount : 0;
        return { source: 'data-api', totalCount, foundCount: 0, returnedCount: 0, offset, records: [] };
      }
      if (!isOk(reply)) throw failure(reply, `find on layout "${layout}"`);
      return pageFromResponse(reply.body, offset);
    }
    const sortQ = sort && sort.length ? `&_sort=${encodeURIComponent(JSON.stringify(sort))}` : '';
    const reply = await s.call('GET', `${lp}/records?_offset=${offset}&_limit=${limit}${sortQ}`);
    if (isEmptySet(reply)) return { source: 'data-api', totalCount: 0, foundCount: 0, returnedCount: 0, offset, records: [] };
    if (!isOk(reply)) throw failure(reply, `read records on layout "${layout}"`);
    return pageFromResponse(reply.body, offset);
  });
}

/** Data API refusals that OData may still serve (fmrest disabled while fmodata enabled, layout not published). */
function shouldFallBack(e: unknown): boolean {
  if (!(e instanceof ClientError)) return false;
  if (e.code === 'host-not-allowed' || e.code === 'invalid-request' || e.code === 'remote-auth-failed') return false;
  return e.status === 403 || e.status === 404;
}

/**
 * Read one page of records for a remote layout. Data API first; OData v4 when the Data API is refused and the find
 * (if any) translates to `$filter`.
 */
export async function remoteFetchPage(cfg: FmsRemoteRuntimeConfig, query: RemotePageQuery): Promise<RemotePageResult> {
  assertConfig(cfg);
  const layout = requireName(query?.layoutName, 'layoutName');
  const offset = normOffset(query.offset);
  const limit = normLimit(query.limit);
  const find = query.find && query.find.length ? query.find : undefined;
  const sort = query.sort && query.sort.length ? query.sort : undefined;
  try {
    return await dataApiPage(cfg, layout, offset, limit, find, sort);
  } catch (e) {
    if (!shouldFallBack(e) || !query.tableName) throw e;
    const filter = find ? odataFilter(find) : undefined;
    if (find && filter === undefined) throw e;
    return odataPage(cfg, query.tableName, offset, limit, filter, sort);
  }
}

/** Read one record by Data API record id; undefined when FMS reports it missing (FM 101 / HTTP 404). */
export async function remoteFetchRecord(
  cfg: FmsRemoteRuntimeConfig,
  params: { layoutName: string; recordId: number },
): Promise<RemotePagedRecord | undefined> {
  assertConfig(cfg);
  const layout = requireName(params?.layoutName, 'layoutName');
  if (!Number.isSafeInteger(params.recordId) || params.recordId <= 0) {
    throw new ClientError(400, 'invalid-request', 'recordId must be a positive integer');
  }
  return withDataApiSession(cfg, async (s) => {
    const reply = await s.call('GET', `/layouts/${encodeURIComponent(layout)}/records/${params.recordId}`);
    const { code } = fmCode(reply.body);
    if (code === 101 || code === 401 || (reply.status === 404 && (code === undefined || code === 0))) return undefined;
    if (!isOk(reply)) throw failure(reply, `read record ${params.recordId} on layout "${layout}"`);
    const page = pageFromResponse(reply.body, 1);
    return page.records.find((r) => r.recordId === params.recordId) ?? page.records[0];
  });
}

// ---------------------------------------------------------------------------------------------
// OData v4 fallback (pinned transport identical to remote-runtime.ts pinFor rules)
// ---------------------------------------------------------------------------------------------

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

const hostNotAllowed = () => new ClientError(403, 'host-not-allowed', 'Remote runtime requires a policy-validated resolvedIp destination');
const stripBrackets = (h: string) => (h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h);

function pinFor(cfg: FmsRemoteRuntimeConfig, url: URL): { lookup: LookupFunction } | undefined {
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
  return { lookup };
}

function pinnedGet(cfg: FmsRemoteRuntimeConfig, path: string, headers: Record<string, string>): Promise<Reply> {
  const url = new URL(path, baseUrl(cfg));
  const pin = pinFor(cfg, url);
  const mod = url.protocol === 'http:' ? http : https;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sniHost = stripBrackets(url.hostname);
  return new Promise<Reply>((resolve, reject) => {
    const req = mod.request(
      url,
      {
        method: 'GET',
        headers: { Accept: 'application/json', Host: url.host, ...headers },
        ...(url.protocol === 'https:'
          ? {
              rejectUnauthorized: cfg.acceptUntrustedTls !== true,
              minVersion: 'TLSv1.2' as const,
              maxVersion: 'TLSv1.2' as const,
              servername: isIP(sniHost) ? '' : sniHost,
              ...(cfg.ca ? { ca: cfg.ca } : {}),
            }
          : {}),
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
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed } as Reply);
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`request timed out after ${timeoutMs} ms`)));
    req.on('error', (e) => reject(new ClientError(502, 'fms-transport-error', `FileMaker Server request failed: ${e.message}`)));
    req.end();
  });
}

/** OData identifier: bare when simple, otherwise double-quoted (FMS OData quoting for names with spaces/symbols). */
function odataName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

function odataLiteral(v: string): string {
  const n = canonicalDecimal(v);
  return n !== undefined && v.trim() === v ? n : `'${v.replace(/'/g, "''")}'`;
}

const FIND_SPECIAL = /[@#*\\"=!<>≤≥≠…~?]/;

/** Remove FileMaker backslash escapes; undefined when an unescaped find operator remains. */
function unescapeLiteral(s: string): string | undefined {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      if (i + 1 >= s.length) return undefined;
      out += s[++i];
      continue;
    }
    if (FIND_SPECIAL.test(ch)) return undefined;
    out += ch;
  }
  if (out.includes('//') || out.includes('...')) return undefined;
  return out;
}

/** Translate one Data API find expression to an OData boolean term; undefined when not expressible. */
function odataTerm(field: string, expr: string): string | undefined {
  const f = odataName(field);
  if (expr === '=') return `${f} eq null`;
  if (expr === '*') return `${f} ne null`;
  const cmp = /^(<=|>=|<|>)(.+)$/.exec(expr);
  if (cmp) {
    const lit = unescapeLiteral(cmp[2]);
    if (lit === undefined || lit === '') return undefined;
    const op = { '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge' }[cmp[1] as '<' | '<=' | '>' | '>='];
    return `${f} ${op} ${odataLiteral(lit)}`;
  }
  if (expr.startsWith('==')) {
    const lit = unescapeLiteral(expr.slice(2));
    return lit === undefined || lit === '' ? undefined : `${f} eq ${odataLiteral(lit)}`;
  }
  if (expr.length > 2 && expr.startsWith('*') && expr.endsWith('*') && !expr.endsWith('\\*')) {
    const lit = unescapeLiteral(expr.slice(1, -1));
    return lit === undefined || lit === '' ? undefined : `contains(${f},'${lit.replace(/'/g, "''")}')`;
  }
  if (expr.length > 1 && expr.endsWith('*') && !expr.endsWith('\\*')) {
    const lit = unescapeLiteral(expr.slice(0, -1));
    return lit === undefined || lit === '' ? undefined : `startswith(${f},'${lit.replace(/'/g, "''")}')`;
  }
  return undefined;
}

/** Data API `_find` requests (OR of AND objects) -> OData `$filter`; undefined when any part is untranslatable. */
function odataFilter(find: ReadonlyArray<Record<string, string>>): string | undefined {
  const ors: string[] = [];
  for (const req of find) {
    if ((req as Record<string, unknown>).omit !== undefined) return undefined;
    const ands: string[] = [];
    for (const [field, expr] of Object.entries(req)) {
      if (typeof expr !== 'string') return undefined;
      const t = odataTerm(field, expr);
      if (t === undefined) return undefined;
      ands.push(t);
    }
    if (!ands.length) return undefined;
    ors.push(ands.length === 1 ? ands[0] : `(${ands.join(' and ')})`);
  }
  return ors.length === 1 ? ors[0] : ors.map((x) => (x.startsWith('(') ? x : `(${x})`)).join(' or ');
}

const ODATA_TS = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:Z|[+-]\d{2}:\d{2})?$/;
const PK_NAMES = /^(?:id|pk|primarykey|primary_key|__?kp_?id|kp_?id)$/i;

function odataRow(row: Record<string, unknown>, fallbackId: number): RemotePagedRecord {
  const fieldData: Record<string, string | number | null> = {};
  let rowId: number | undefined;
  let modId = 0;
  let pkId: number | undefined;
  for (const [k, v] of Object.entries(row)) {
    if (k.startsWith('@')) continue;
    if (k === 'ROWID') {
      const n = toInt(v, 0);
      if (n > 0) rowId = n;
      continue;
    }
    if (k === 'ROWMODID') {
      modId = toInt(v, 0);
      continue;
    }
    let val: string | number | null;
    if (v === null || v === undefined) val = null;
    else if (typeof v === 'number') val = v;
    else if (typeof v === 'boolean') val = v ? 1 : 0;
    else if (typeof v === 'string') {
      // Edm.DateTimeOffset -> FileMaker-style "YYYY-MM-DD hh:mm:ss" (FMS timestamps carry no zone).
      const m = ODATA_TS.exec(v);
      val = m ? `${m[1]} ${m[2]}` : v;
    } else continue;
    fieldData[k] = val;
    if (pkId === undefined && PK_NAMES.test(k)) {
      const n = toInt(val, 0);
      if (n > 0) pkId = n;
    }
  }
  return { recordId: rowId ?? pkId ?? fallbackId, modId, fieldData };
}

async function odataPage(
  cfg: FmsRemoteRuntimeConfig,
  table: string,
  offset: number,
  limit: number,
  filter: string | undefined,
  sort: RemotePageQuery['sort'],
): Promise<RemotePageResult> {
  const params = [`$top=${limit}`, `$skip=${offset - 1}`, '$count=true'];
  if (sort && sort.length) {
    params.push(`$orderby=${encodeURIComponent(sort.map((s) => `${odataName(s.fieldName)} ${s.sortOrder === 'descend' ? 'desc' : 'asc'}`).join(','))}`);
  }
  if (filter) params.push(`$filter=${encodeURIComponent(filter)}`);
  const path = `/fmi/odata/v4/${encodeURIComponent(cfg.database)}/${encodeURIComponent(requireName(table, 'tableName'))}?${params.join('&')}`;
  const basic = Buffer.from(`${cfg.account}:${cfg.password}`, 'utf8').toString('base64');
  const reply = await pinnedGet(cfg, path, { Authorization: `Basic ${basic}`, 'OData-Version': '4.0' });
  if (!isOk(reply)) {
    if (isEmptySet(reply)) return { source: 'odata', totalCount: 0, foundCount: 0, returnedCount: 0, offset, records: [] };
    throw failure(reply, `OData read of "${table}"`);
  }
  const body = (reply.body ?? {}) as Record<string, unknown>;
  const rows = Array.isArray(body.value) ? (body.value as unknown[]) : [];
  const records = rows
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map((r, i) => odataRow(r, offset + i));
  const count = toInt(body['@odata.count'], offset - 1 + records.length);
  return { source: 'odata', totalCount: count, foundCount: count, returnedCount: records.length, offset, records };
}

// ---------------------------------------------------------------------------------------------
// Conversion to NativeRecord
// ---------------------------------------------------------------------------------------------

const REP_KEY = /^(.*)\((\d+)\)$/;

/**
 * Convert remote rows into the NativeRecord + raw text map shape that ReadSnapshot `scan` / `scanText` produce.
 * Only local stored, non-global, non-container fields of `table` are mapped (the same set a port-5003 record scan
 * yields); names match case-insensitively; repetitions arrive as `name(n)` keys.
 */
export function convertRemoteRecordsToNative(
  table: CatalogTable,
  rows: readonly RemotePagedRecord[],
  dateOrder: DateStyle,
): { records: NativeRecord[]; text: Map<number, Map<number, string[]>> } {
  const byName = new Map<string, CatalogTable['fields'][number]>();
  for (const f of table.fields) {
    if (!f.stored || f.global || f.type === 'container' || f.kind === 'summary') continue;
    const key = f.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, f);
  }
  const records: NativeRecord[] = [];
  const text = new Map<number, Map<number, string[]>>();
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.recordId) || row.recordId <= 0) continue;
    const reps = new Map<number, string[]>();
    for (const [rawName, rawVal] of Object.entries(row.fieldData ?? {})) {
      if (rawName.includes('::')) continue;
      let name = rawName;
      let rep = 1;
      let f = byName.get(name.toLowerCase());
      if (!f) {
        const m = REP_KEY.exec(rawName);
        if (!m) continue;
        name = m[1];
        rep = Number(m[2]);
        f = byName.get(name.toLowerCase());
        if (!f || !Number.isSafeInteger(rep) || rep < 1 || rep > Math.max(1, f.repetitions)) continue;
      }
      const s = rawVal === null || rawVal === undefined ? '' : typeof rawVal === 'number' ? numberText(rawVal) : String(rawVal);
      const list = reps.get(f.id) ?? [];
      while (list.length < rep) list.push('');
      list[rep - 1] = s;
      reps.set(f.id, list);
    }
    const values = new Map<number, NativeValue[]>();
    const textValues = new Map<number, string[]>();
    for (const [fieldId, list] of reps) {
      // Trailing empty repetitions are absent in stored data; an all-empty field is an absent field.
      let end = list.length;
      while (end > 0 && list[end - 1] === '') end--;
      if (end === 0) continue;
      const trimmed = list.slice(0, end);
      const f = table.fields.find((x) => x.id === fieldId)!;
      values.set(fieldId, trimmed.map((t) => typeValue(t, f.type, dateOrder)));
      textValues.set(fieldId, trimmed);
    }
    records.push({ id: row.recordId, modId: Number.isSafeInteger(row.modId) && row.modId >= 0 ? row.modId : 0, values });
    text.set(row.recordId, textValues);
  }
  return { records, text };
}

/** JSON number -> plain decimal text (no exponent) so typeValue reads it exactly as stored text. */
function numberText(n: number): string {
  if (!Number.isFinite(n)) return '';
  const s = String(n);
  return /e/i.test(s) ? (canonicalDecimal(s) ?? s) : s;
}

// ---------------------------------------------------------------------------------------------
// FindGroup -> Data API `_find`
// ---------------------------------------------------------------------------------------------

/** Escape FileMaker find operators so a literal matches itself. */
function escapeFind(v: string): string {
  return v.replace(/[@#*\\"=!<>≤≥≠…~?]/g, (c) => `\\${c}`).replace(/\/\//g, '/\\/').replace(/\.\.\./g, '.\\..');
}

const isCriterion = (n: FindNode): n is Criterion => !('and' in n) && !('or' in n);

function exprFor(c: Criterion, fieldType: string): string | undefined {
  const raw = c.value ?? '';
  switch (c.op) {
    case 'empty':
      return '=';
    case 'not-empty':
      return '*';
    case '≠':
      return undefined;
    default:
      break;
  }
  if (raw === '') return undefined;
  switch (c.op) {
    case 'equals':
      return `==${escapeFind(raw)}`;
    case 'begins':
      return `${escapeFind(raw)}*`;
    case 'contains':
      return `*${escapeFind(raw)}*`;
    case 'word-starts':
      return escapeFind(raw);
    case '=':
    case '<':
    case '<=':
    case '>':
    case '>=': {
      // Comparison values are typed literals (numbers, dates, times); refuse anything carrying find operators.
      if (/[@#*\\"=!<>≤≥≠…~?]/.test(raw) || raw.includes('//') || raw.includes('...')) return undefined;
      if (fieldType === 'number' && canonicalDecimal(raw) === undefined) return undefined;
      return c.op === '=' ? `==${raw}` : `${c.op}${raw}`;
    }
    default:
      return undefined;
  }
}

const SIMPLE_CONTAINS = /^\*[^\s*]+\*$/;

const MAX_DATA_API_FIND_REQUESTS = 32;

/**
 * Translate a view FindGroup into Data API `_find` requests (array = OR of requests; keys within a request = AND)
 * using bounded DNF expansion (up to MAX_DATA_API_FIND_REQUESTS). Returns undefined when any criterion targets another
 * occurrence or a field outside `table`, uses `≠`, puts incompatible criteria on the same field in one conjunction, or
 * expands past MAX_DATA_API_FIND_REQUESTS — the caller then must not use `_find`.
 */
export function buildDataApiFindQuery(
  find: FindGroup | undefined,
  layoutOccId: number,
  table: CatalogTable,
): ReadonlyArray<Record<string, string>> | undefined {
  if (!find) return undefined;
  const fields = new Map(table.fields.map((f) => [f.id, f]));
  const expand = (node: FindNode): Record<string, string>[] | undefined => {
    if (isCriterion(node)) {
      if (node.occurrenceId !== layoutOccId) return undefined;
      const f = fields.get(node.fieldId);
      if (!f || f.global || f.type === 'container') return undefined;
      const expr = exprFor(node, f.type);
      if (expr === undefined) return undefined;
      return [{ [f.name]: expr }];
    }
    if ('or' in node) {
      if (!node.or.length) return undefined;
      const out: Record<string, string>[] = [];
      for (const child of node.or) {
        const sub = expand(child);
        if (!sub) return undefined;
        if (out.length + sub.length > MAX_DATA_API_FIND_REQUESTS) return undefined;
        out.push(...sub);
      }
      return out;
    }
    if (!node.and.length) return undefined;
    let acc: Record<string, string>[] = [{}];
    for (const child of node.and) {
      const sub = expand(child);
      if (!sub) return undefined;
      const next: Record<string, string>[] = [];
      for (const a of acc) {
        for (const b of sub) {
          const merged: Record<string, string> = { ...a };
          let status: 'ok' | 'contradiction' | 'unsupported' = 'ok';
          for (const [k, v] of Object.entries(b)) {
            if (Object.prototype.hasOwnProperty.call(merged, k)) {
              if (merged[k] === v) continue;
              if (merged[k].startsWith('==') && v.startsWith('==')) {
                status = 'contradiction';
                break;
              }
              // Two single-word `contains` patterns on the same text field combine as space-separated FM word AND.
              const prevParts = merged[k].split(' ');
              if (prevParts.every((p) => SIMPLE_CONTAINS.test(p)) && SIMPLE_CONTAINS.test(v)) {
                merged[k] = `${merged[k]} ${v}`;
              } else {
                status = 'unsupported';
                break;
              }
            } else {
              merged[k] = v;
            }
          }
          if (status === 'unsupported') return undefined;
          if (status === 'contradiction') continue;
          next.push(merged);
          if (next.length > MAX_DATA_API_FIND_REQUESTS) return undefined;
        }
      }
      if (!next.length) return undefined;
      acc = next;
    }
    return acc.length && Object.keys(acc[0]).length ? acc : undefined;
  };
  return expand(find);
}
