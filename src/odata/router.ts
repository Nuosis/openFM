// /fmi/odata/v4 routing in FileMaker Server 21's observable contract (evidence/oracle/fms21; docs/compatibility.md
// section 9). Read-only: every request authenticates against the addressed file's own accounts and is authorized
// before any catalog or record work. Logging goes through Logs (access/event/audit).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { resolveAccount, authenticate, classifyAuthorization, type Credentials, type Principal } from '../auth/accounts.ts';
import { authorize, type Operation } from '../auth/authorize.ts';
import { makeRecordViewFilter } from '../auth/record-policy.ts';
import type { Host } from '../native/host.ts';
import type { Snapshot } from '../native/snapshot.ts';
import { cancellation, NativeError, type Cancellation, type NativeRecord } from '../native/types.ts';
import { canonicalDecimal } from '../native/values.ts';
import { QueryError, type QueryPlan } from '../query/ast.ts';
import { countOnly, execute, executeEntity, related, relatedIndex, type ExecLimits, type Page, type RecordViewFilter, type Row } from '../query/execute.ts';
import { DEFAULT_LIMITS, parseQuery } from '../query/parse.ts';
import type { ServerConfig } from '../server/config.ts';
import type { Logs } from '../server/logs.ts';
import { ODataError } from './errors.ts';
import { contextSelect, encodeSet, fms, keyLiteral, nameOf, pathName, queryParams, queryString, syntaxRest, xmlError } from './fms.ts';
import { buildModel, csdl, csdlJson, findProp, findSet, projectModelForPrincipal, type EntitySet, type Model } from './metadata.ts';
import { entity, entityKey, jsonValue, stringify, type Format, type KeyLinkCheck, type Shape } from './serialize.ts';
import { executeODataWrite } from './write.ts';

const ROOT = '/fmi/odata/v4';
const JSON_TYPE = 'application/json;charset=utf-8';

interface Ctx {
  requestId: string;
  db?: string;
  account?: string;
  generation?: number;
  options: string[];
  /** Fixed route template for the access log; never client text. */
  route: string;
  /** Errors on this request are XML (FMS answers $metadata requests with XML errors). */
  xml: boolean;
}

/** Query option names that may appear in logs; anything else is logged as "other". */
const KNOWN_OPTIONS = new Set(['$filter', '$select', '$orderby', '$top', '$skip', '$count', '$expand', '$skiptoken', '$format', '$search', '$apply', '$compute', '$levels', '$index', '$schemaversion', '$crossjoin', '$batch', '$id', '$deltatoken']);
const logOptions = (url: URL) => [...new Set([...url.searchParams.keys()].map((k) => (KNOWN_OPTIONS.has(k.toLowerCase()) ? k.toLowerCase() : 'other')))];

class FailureLimiter {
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

/**
 * FileMaker account lockout (oracle S1-02 rows 108-120, S1-06): the `failures`-th failed sign-in for one account of one
 * file starts a lock of `lockMs`; while locked every attempt (even with the correct credential) gets 401 code 214.
 * Failures before the lock count within a `lockMs` window. A successful sign-in clears the count. Keys are
 * (file, native account id) as resolved by the authenticator (resolveAccount), never a re-normalised name.
 */
export class Lockout {
  private readonly counts = new Map<string, number[]>();
  private readonly until = new Map<string, number>();
  private readonly failures: number;
  private readonly lockMs: number;
  private readonly now: () => number;
  constructor(failures: number, lockMs: number, now: () => number = Date.now) {
    this.failures = failures;
    this.lockMs = lockMs;
    this.now = now;
  }
  locked(key: string): boolean {
    const t = this.until.get(key);
    if (t === undefined) return false;
    if (this.now() < t) return true;
    this.until.delete(key);
    return false;
  }
  fail(key: string): void {
    const now = this.now();
    const list = (this.counts.get(key) ?? []).filter((x) => now - x < this.lockMs);
    list.push(now);
    if (list.length >= this.failures) {
      this.until.set(key, now + this.lockMs);
      this.counts.delete(key);
    } else this.counts.set(key, list);
    for (const m of [this.counts, this.until] as Map<string, unknown>[]) if (m.size > 10_000) m.delete(m.keys().next().value!);
  }
  clear(key: string): void {
    this.counts.delete(key);
  }
}

/** One path segment naming an entity set, optionally with a key: Name, "Quoted Name", Name('k'), Name(Field='k'). */
function parseResource(raw: string, decoded: string): { name: string; quoted: boolean; key?: string } {
  let name: string;
  let quoted = false;
  let rest: string;
  if (decoded.startsWith('"')) {
    const end = decoded.indexOf('"', 1);
    if (end < 0) throw fms.syntax(raw);
    name = decoded.slice(1, end);
    quoted = true;
    rest = decoded.slice(end + 1);
  } else {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/s.exec(decoded);
    if (!m) throw fms.syntax(raw);
    name = m[1];
    rest = m[2];
  }
  if (!rest) return { name, quoted };
  if (!rest.startsWith('(') || !rest.endsWith(')')) throw fms.syntax(quoted ? rest : syntaxRest(decoded));
  return { name, quoted, key: rest.slice(1, -1) };
}

export class Router {
  private readonly models = new Map<string, Model>();
  private readonly ipLimiter: FailureLimiter;
  private readonly lockout: Lockout;
  private readonly origin: string;
  private readonly host: Host;
  private readonly config: ServerConfig;
  private readonly logs: Logs;

  constructor(host: Host, config: ServerConfig, logs: Logs) {
    this.host = host;
    this.config = config;
    this.logs = logs;
    this.ipLimiter = new FailureLimiter(config.limits.failuresPerMinute * 10);
    this.lockout = new Lockout(config.limits.lockoutFailures, config.limits.lockoutMinutes * 60_000);
    this.origin = config.listen.publicOrigin ?? `https://${config.listen.host.includes(':') ? `[${config.listen.host}]` : config.listen.host}:${config.listen.port}`;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = performance.now();
    const ctx: Ctx = { requestId: randomUUID(), options: [], route: 'unrouted', xml: false };
    let status = 500;
    let bytes = 0;
    let errorCode: string | undefined;
    const send = (code: number, body: string, type: string, headers: Record<string, string> = {}) => {
      status = code;
      const buf = Buffer.from(body, 'utf8');
      bytes = req.method === 'HEAD' ? 0 : buf.length;
      res.writeHead(code, {
        'Content-Type': type, 'Content-Length': String(buf.length), 'OData-Version': '4.01', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'X-Request-Id': ctx.requestId, ...headers,
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
    };
    try {
      const url = new URL(req.url ?? '/', this.origin);
      url.search = queryParams(url.search).toString();
      ctx.options = logOptions(url);
      // FMS answers errors of a well-formed $metadata request in XML; URL-parsing failures stay JSON (r0/S1-01 row 34).
      ctx.xml = /^\/fmi\/odata\/v4\/[^/]+\/\$metadata$/.test(url.pathname);
      await this.route(req, url, ctx, send);
    } catch (e) {
      const err = this.toError(e);
      errorCode = err.code;
      if (err.status >= 500 && !(e instanceof ODataError) && !(e instanceof QueryError) && !(e instanceof NativeError)) {
        this.logs.event('request.fault', { requestId: ctx.requestId, error: e instanceof Error ? e.name : 'unknown' });
      }
      if (err.code === 'not-found-html') send(404, 'Not Found', 'text/html; charset=utf-8');
      // FMS sends XML errors for $metadata, except "unsupported Authorization header format" (-1006), always JSON.
      else if (ctx.xml && err.code !== '-1006') send(err.status, xmlError(err.code, err.message), 'application/xml;charset=utf-8', err.headers);
      else send(err.status, stringify({ error: { code: err.code, message: err.message } }), JSON_TYPE, err.headers);
    } finally {
      this.logs.access({
        requestId: ctx.requestId, method: String(req.method).slice(0, 10), route: ctx.route, options: ctx.options, status,
        ms: Math.round(performance.now() - started), bytes, remote: req.socket.remoteAddress, db: ctx.db, account: ctx.account, generation: ctx.generation, error: errorCode,
      });
    }
  }

  private toError(e: unknown): ODataError {
    if (e instanceof ODataError) return e;
    if (e instanceof QueryError) return new ODataError(e.status, e.code, e.message);
    if (e instanceof NativeError) {
      if (e.code === 'cancelled') return new ODataError(503, '3', `request stopped: ${e.message}`, { 'Retry-After': '1' });
      if (e.code === 'no-database') return fms.noFile();
      return new ODataError(503, '802', `file unavailable (${e.code})`);
    }
    return new ODataError(500, '-1', 'internal error');
  }

  private model(snapshot: Snapshot, database: string): Model {
    const key = `${database}:${snapshot.generation.token}`;
    let m = this.models.get(key);
    if (!m) {
      m = buildModel(database, snapshot.catalog());
      this.models.set(key, m);
    }
    return m;
  }

  /** Authenticate a per-file request with FMS's status codes; audit the outcome. */
  private signIn(req: IncomingMessage, db: string, snapshot: Snapshot, ctx: Ctx): Principal {
    const remote = req.socket.remoteAddress ?? 'unknown';
    ctx.db = this.logs.id('db', db.toLowerCase());
    ctx.generation = snapshot.generation.seq;
    const audit = (decision: 'allow' | 'deny', reason: string, account?: string, devOverride?: boolean) =>
      this.logs.audit({ requestId: ctx.requestId, db: ctx.db, account, stage: 'authenticate', decision, reason, generation: ctx.generation, ...(devOverride ? { devOverride } : {}) });
    const ipWait = this.ipLimiter.blocked(`ip:${remote}`);
    if (ipWait) {
      audit('deny', 'rate-limited');
      throw new ODataError(429, '3', 'Too many failed sign-ins from this address; try again later', { 'Retry-After': String(ipWait) });
    }
    const h = classifyAuthorization(req.headers.authorization);
    if (h.kind === 'unsupported') {
      audit('deny', req.headers.authorization === undefined ? 'no-credentials (-1006)' : 'unsupported-authorization (-1006)');
      if (req.headers.authorization) this.ipLimiter.fail(`ip:${remote}`);
      throw req.headers.authorization ? fms.unsupportedAuth() : fms.missingAuth();
    }
    if (h.kind === 'invalid') {
      audit('deny', 'foreign-authorization-scheme (212)');
      this.ipLimiter.fail(`ip:${remote}`);
      throw fms.invalidAccount('212');
    }
    const creds: Credentials = h.creds;
    // Lockout applies to existing accounts outside [Full Access] (privilege set 1), as observed on FMS 21.
    const lockKey = lockoutKey(ctx.db!, resolveAccount(snapshot, creds.account));
    if (lockKey && this.lockout.locked(lockKey)) {
      audit('deny', 'account-locked (214)');
      throw fms.locked();
    }
    const cfg = this.host.config(db);
    const result = authenticate(snapshot, creds, { devGrantFmodataToFullAccess: cfg?.devGrantFmodataToFullAccess === true, localFileAccess: cfg?.localFileAccess === true });
    if (!result.ok) {
      const account = result.accountId === undefined ? undefined : this.logs.id('account', db.toLowerCase(), result.accountId);
      ctx.account = account;
      audit('deny', `${result.reason} (${result.fmCode})`, account);
      if (result.fmCode === 9) throw fms.accessDenied();
      if (lockKey) this.lockout.fail(lockKey);
      this.ipLimiter.fail(`ip:${remote}`);
      throw fms.invalidAccount(result.fmCode === 210 ? '210' : '212');
    }
    if (lockKey) this.lockout.clear(lockKey);
    ctx.account = this.logs.id('account', db.toLowerCase(), result.principal.accountId);
    audit('allow', result.principal.profile.kind, ctx.account, result.principal.devOverride);
    return result.principal;
  }

  private authz(p: Principal, op: Operation, set: EntitySet | undefined, ctx: Ctx, snapshot?: Snapshot): void {
    const d = authorize(p, op, { database: p.database, tableId: set?.tableId }, snapshot);
    this.logs.audit({ requestId: ctx.requestId, db: ctx.db, account: ctx.account, stage: 'authorize', decision: d.effect, reason: d.effect === 'allow' ? undefined : d.reason, operation: op, table: set ? this.logs.id('db', p.database.toLowerCase(), 'table', set.tableId).replace(/^db_/, 'tbl_') : undefined, generation: ctx.generation });
    if (d.effect !== 'allow') {
      if (op === 'create' || op === 'update' || op === 'delete') {
        if (d.reason === 'read-only-privilege-set') {
          throw op === 'create' ? fms.recordOpNotPermitted() : fms.writeAccessDenied();
        }
        if (d.reason === 'dev-override-not-permitted-for-write') {
          throw new ODataError(403, '9', '(9): Access denied (development override cannot authorize writes)');
        }
      }
      if (d.effect === 'deny') throw fms.forbidden();
      throw fms.accessDenied();
    }
  }

  /** Configured database for a path segment: case-insensitive, an optional .fmp12 suffix ignored (as FMS does). */
  private database(segment: string): string | undefined {
    const name = segment.replace(/\.fmp12$/i, '');
    return this.host.config(name)?.name;
  }

  private async route(req: IncomingMessage, url: URL, ctx: Ctx, send: (code: number, body: string, type: string, headers?: Record<string, string>) => void): Promise<void> {
    if (url.pathname !== ROOT && !url.pathname.startsWith(ROOT + '/')) throw new ODataError(404, 'not-found-html', 'Not found');
    const rawSegs = url.pathname.slice(ROOT.length).split('/').filter((s) => s !== '');
    if (rawSegs.some((s) => /%00/i.test(s))) throw new ODataError(404, 'not-found-html', 'Not found');
    const segs = rawSegs.map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        throw fms.syntax(s);
      }
    });
    ctx.route = routeTemplate(segs);
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      if (this.config.readOnly === true) throw fms.readOnly();
      if (method !== 'POST' && method !== 'PATCH' && method !== 'DELETE') {
        throw fms.methodNotAllowed('GET, HEAD, POST, PATCH, DELETE');
      }
      if (segs.length < 2) throw fms.methodNotAllowed('GET, HEAD');
      const dbName = segs[0].includes('/') ? undefined : this.database(segs[0]);
      if (!dbName) {
        this.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: 'unknown-database (802)' });
        throw fms.noFile();
      }
      if (this.host.config(dbName)?.readOnly === true) throw fms.readOnly();
      if (segs[1] === '$batch') {
        const { snapshot, release } = this.host.acquire(dbName);
        try {
          this.signIn(req, dbName, snapshot, ctx);
        } finally {
          release();
        }
        throw new ODataError(501, '-1003', '$batch is not supported');
      }
      if (segs[1].startsWith('$')) throw fms.methodNotAllowed('GET, HEAD');
      const res = parseResource(rawSegs[1], segs[1]);
      if (segs.length > 2) throw fms.methodNotAllowed('GET, HEAD');
      if (method === 'POST' && res.key !== undefined) throw fms.methodNotAllowed('GET, HEAD, PATCH, DELETE');
      if ((method === 'PATCH' || method === 'DELETE') && res.key === undefined) throw fms.methodNotAllowed('GET, HEAD, POST');

      const addressedDb = segs[0];
      const base = `${this.origin}${ROOT}/${addressedDb}`;
      const cancel = cancellation(this.config.limits.requestMs);
      const accept = String(req.headers.accept ?? '');
      const format: Format = { noMetadata: /odata\.metadata=none/i.test(accept), ieee754: /IEEE754Compatible=true/i.test(accept) };
      const wctx = { requestId: ctx.requestId, dbId: this.logs.id('db', dbName.toLowerCase()), accountId: ctx.account, generation: ctx.generation };
      const out = await executeODataWrite(req, method, dbName, base, res.name, res.quoted, res.key, format, cancel, wctx, {
        host: this.host,
        config: this.config,
        logs: this.logs,
        modelFor: (snap, db) => this.model(snap, db),
        signIn: (r, db, snap) => {
          const p = this.signIn(r, db, snap, ctx);
          wctx.accountId = ctx.account;
          return p;
        },
        authz: (p, op, set, snap) => this.authz(p, op, set, ctx, snap),
        canLinkCheck: (snap, row, set, shape, fmt, c, cv) => numericKeyLinkChecker(snap, [row], set, shape, fmt, c, undefined, cv),
      });
      ctx.generation = wctx.generation;
      return send(out.status, out.body, out.contentType, out.headers);
    }
    if ((req.headers['content-length'] && req.headers['content-length'] !== '0') || req.headers['transfer-encoding']) throw new ODataError(400, '-1002', 'GET requests carry no body');

    if (segs.length === 0) return this.serviceRoot(req, url, ctx, send);

    const dbName = segs[0].includes('/') ? undefined : this.database(segs[0]);
    if (!dbName) {
      this.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: 'unknown-database (802)' });
      throw fms.noFile();
    }
    const { snapshot, release } = this.host.acquire(dbName);
    const publish = (code: number, body: string, type: string, headers?: Record<string, string>) => {
      this.host.confirm(snapshot);
      send(code, body, type, headers);
    };
    try {
      const principal = this.signIn(req, dbName, snapshot, ctx);
      const rawModel = this.model(snapshot, dbName);
      const model = projectModelForPrincipal(rawModel, principal, snapshot);
      // FMS echoes the database and entity-set names as addressed (case, a .fmp12 suffix) in links, contexts and the
      // CSDL namespace (r0/S1-01 rows 17-18, r0/S1-03 row 88).
      const addressedDb = segs[0];
      const base = `${this.origin}${ROOT}/${addressedDb}`;
      const cancel = cancellation(this.config.limits.requestMs);
      const canView = makeRecordViewFilter(snapshot, principal, cancel);
      const limits = { ...DEFAULT_LIMITS, maxFilterChars: this.config.limits.maxFilterChars };
      const pageSize = pageSizeOf(req, this.config.limits);
      const exec: ExecLimits = { pageSize, maxSortRows: this.config.limits.maxSortRows, maxExpandRows: this.config.limits.maxExpandRows };
      const accept = String(req.headers.accept ?? '');
      const format: Format = { noMetadata: /odata\.metadata=none/i.test(accept), ieee754: /IEEE754Compatible=true/i.test(accept) };
      const jsonType = JSON_TYPE + (format.noMetadata ? ';metadata=none' : '') + (format.ieee754 ? ';IEEE754Compatible=true' : '');
      const pageHeaders: Record<string, string> = pageSize !== this.config.limits.defaultPageSize ? { 'Preference-Applied': `maxpagesize=${pageSize}` } : {};

      if (segs.length === 1) {
        this.authz(principal, 'metadata', undefined, ctx);
        const value = model.sets.map((s) => ({ name: s.name, kind: 'EntitySet', url: `${base}/${encodeSet(s.name)}` }));
        return publish(200, stringify({ '@context': `${base}/$metadata`, value }), JSON_TYPE);
      }
      if (segs[1] === '$metadata') {
        if (segs.length > 2) throw fms.noTable(segs[2]);
        this.authz(principal, 'metadata', undefined, ctx);
        const version = createHash('sha256').update(snapshot.generation.sha256).digest('hex').slice(0, 16);
        const wantsJson = /^application\/json/i.test(accept) || /json/i.test(url.searchParams.get('$format') ?? '');
        const shown = { ...model, database: addressedDb, namespace: `com.filemaker.odata.${addressedDb}` };
        const readOnly = principal.profile.kind === 'view-records';
        if (wantsJson) return publish(200, stringify(csdlJson(shown, version, readOnly)), JSON_TYPE);
        return publish(200, csdl(shown, version, readOnly), 'application/xml;charset=utf-8');
      }
      if (segs[1] === '$all') throw fms.noTable('all');
      if (segs[1] === '$entity') throw fms.noTable('$entity');
      if (/^\$crossjoin\(/i.test(segs[1])) {
        if (segs.length > 2) throw fms.syntax(segs[2]);
        if ([...url.searchParams].length) throw new ODataError(501, '-1003', '$crossjoin supports no query options');
        const inner = /^\$crossjoin\((.*)\)$/is.exec(segs[1])?.[1];
        if (inner === undefined) throw fms.syntax(segs[1]);
        const sets = inner.split(',').map((x) => {
          const n = nameOf(x.trim());
          if (!n) throw fms.syntax(x.trim());
          const s = findSet(model, n.name, n.quoted);
          if (!s) {
            const rawSet = findSet(rawModel, n.name, n.quoted);
            if (rawSet) this.authz(principal, 'read', rawSet, ctx, snapshot);
            throw fms.noTable(n.name);
          }
          this.authz(principal, 'read', s, ctx, snapshot);
          return s;
        });
        // Every combination, first set outermost, records in stored order (r0/S1-03 row 81). Keys are written as
        // standard key literals (FMS leaves string keys unquoted: intentional difference ID-7). Bounded before any
        // buffering: each input is counted by streaming, stopping at max + 1, so no set is materialised when the
        // product exceeds limits.maxExpandRows (an empty input makes the result empty without reading the others).
        const max = this.config.limits.maxExpandRows;
        const counts: number[] = [];
        for (const s of sets) {
          let n = 0;
          for (const r of snapshot.scan(s.tableId, cancel)) {
            if (canView && !canView(s.tableId, r)) continue;
            if (++n > max) break;
          }
          counts.push(n);
          if (n === 0) break;
        }
        const value: Record<string, string>[] = [];
        if (!counts.includes(0)) {
          let total = 1;
          for (const n of counts) total = Math.min(total * n, max + 1);
          if (total > max) throw new ODataError(400, '-1002', `$crossjoin would return more than ${max} rows (limits.maxExpandRows)`);
          const lists = sets.map((s) => {
            const out: string[] = [];
            const seen = s.key?.type === 'number' ? new Set<string>() : undefined;
            for (const r of snapshot.scan(s.tableId, cancel)) {
              if (canView && !canView(s.tableId, r)) continue;
              const k = entityKey({ record: r, expanded: new Map() }, s);
              if (k === undefined) throw new ODataError(409, '504', '$crossjoin cannot address a record with a missing or unusable key');
              if (seen) {
                if (seen.has(k)) throw new ODataError(409, '504', '$crossjoin cannot address records with a duplicate numeric key');
                seen.add(k);
              }
              out.push(`${base}/${encodeSet(s.name)}(${k})`);
            }
            return out;
          });
          const walk = (i: number, acc: Record<string, string>) => {
            if (i === sets.length) {
              if (value.length % 256 === 0) cancel.check();
              if (value.length >= max) throw new ODataError(400, '-1002', `$crossjoin would return more than ${max} rows (limits.maxExpandRows)`);
              return void value.push({ ...acc });
            }
            for (const link of lists[i]) walk(i + 1, { ...acc, [`${sets[i].name}@navigationLink`]: link });
          };
          walk(0, {});
        }
        return publish(200, stringify({ '@context': `${base}/$metadata#Collection(Edm.ComplexType)`, value }), jsonType);
      }
      if (segs[1].startsWith('$')) throw new ODataError(501, '-1003', `${segs[1].split('(')[0]} is not supported`);

      const res = parseResource(rawSegs[1], segs[1]);
      const set = findSet(model, res.name, res.quoted);
      if (!set) {
        const rawSet = findSet(rawModel, res.name, res.quoted);
        if (rawSet) this.authz(principal, 'read', rawSet, ctx, snapshot);
        throw fms.noTable(res.name);
      }
      this.authz(principal, 'read', set, ctx, snapshot);
      const shownSet: EntitySet = res.name === set.name ? set : { ...set, name: res.name };

      if (res.key === undefined) {
        if (segs.length === 3 && segs[2] === '$count') {
          const plan = parseQuery(onlyFilter(url.searchParams), set, model, limits);
          return publish(200, String(countOnly(snapshot, model, set, plan, cancel, undefined, canView)), 'text/plain;charset=utf-8');
        }
        if (segs.length === 3 && segs[2] === '$value') throw fms.singleRecord();
        if (segs.length > 2) throw fms.syntax(segs[2]);
        const plan = parseQuery(url.searchParams, set, model, limits);
        const page = execute(snapshot, model, set, plan, exec, cancel, undefined, canView);
        return publish(200, stringify(collectionBody(url, base, shownSet, pathName(shownSet.name), plan, page, model, format, snapshot, cancel, canView)), jsonType, pageHeaders);
      }

      const record = this.keyed(snapshot, set, res.key, cancel, canView);
      const keyText = entityKey({ record, expanded: new Map() }, set);
      if (keyText === undefined) throw fms.noRecord();
      void shownSet;

      if (segs.length === 2) {
        const plan = parseQuery(url.searchParams, set, model, limits, true);
        const row = executeEntity(snapshot, model, set, record, plan, exec, cancel, canView);
        const shape = shapeFor(plan, model);
        const knownUnique = set.key?.type === 'number' ? { tableId: set.tableId, fieldId: set.key.fieldId, key: keyText } : undefined;
        const canLink = numericKeyLinkChecker(snapshot, [row], shownSet, shape, format, cancel, knownUnique, canView);
        const body = { ...(format.noMetadata ? {} : { '@context': `${base}/$metadata#${shownSet.name}${contextSuffix(url, plan)}/$entity` }), ...entity(row, shownSet, shape, base, format, canLink) };
        const etagHeader: Record<string, string> = record.modId !== undefined ? { ETag: `W/"${record.modId}"` } : {};
        return publish(200, stringify(body), jsonType, etagHeader);
      }

      const member = segs[2];
      if (member === '$count') return publish(200, '1', 'text/plain;charset=utf-8');
      const memberName = nameOf(member);
      const nav = memberName ? set.nav.find((n) => n.name === memberName.name) ?? (memberName.quoted ? undefined : set.nav.find((n) => n.name.toLowerCase() === memberName.name.toLowerCase())) : undefined;
      if (nav) {
        const target = model.sets.find((s) => s.name === nav.target)!;
        this.authz(principal, 'read', target, ctx, snapshot);
        const source = related(record, set, target, nav, relatedIndex(snapshot, target, nav, cancel, canView));
        if (segs.length === 4 && segs[3] === '$count') {
          const plan = parseQuery(onlyFilter(url.searchParams), target, model, limits);
          return publish(200, String(countOnly(snapshot, model, target, plan, cancel, source, canView)), 'text/plain;charset=utf-8');
        }
        if (segs.length > 3) throw fms.syntax(segs[3]);
        const plan = parseQuery(url.searchParams, target, model, limits);
        const page = execute(snapshot, model, target, plan, exec, cancel, source, canView);
        const path = `${pathName(shownSet.name)}(${encodeURIComponent(keyText)})/${pathName(nav.name)}`;
        return publish(200, stringify(collectionBody(url, base, target, path, plan, page, model, format, snapshot, cancel, canView)), jsonType, pageHeaders);
      }
      if (memberName && set.deniedNav) {
        const deniedNav = set.deniedNav.find((n) => n.name === memberName.name) ?? (memberName.quoted ? undefined : set.deniedNav.find((n) => n.name.toLowerCase() === memberName.name.toLowerCase()));
        if (deniedNav) throw fms.forbidden();
      }
      if (/^rowid$/i.test(member) || /^rowmodid$/i.test(member)) {
        const isRowid = /^rowid$/i.test(member);
        const v = isRowid ? record.id : record.modId;
        if (v === undefined) throw new ODataError(501, '3', 'ROWMODID is not available for this record');
        if (segs.length === 4 && segs[3] === '$value') return publish(200, String(v), 'text/plain;charset=utf-8');
        return publish(200, stringify({ '@context': `${base}/$metadata#${set.name}(${keyText})/${isRowid ? 'ROWID' : 'ROWMODID'}`, value: v }), jsonType);
      }
      const prop = memberName ? findProp(set.props, memberName.name, memberName.quoted) : undefined;
      if (!prop) {
        if (memberName && set.deniedProps && findProp(set.deniedProps, memberName.name, memberName.quoted)) {
          throw fms.forbidden();
        }
        const refused = memberName ? findProp(set.unsupported, memberName.name, memberName.quoted) ?? findProp(set.streams, memberName.name, memberName.quoted) : undefined;
        if (refused) throw new ODataError(501, '3', `${refused.name} is not served (${'reason' in refused ? refused.reason : 'container-field'})`);
        throw fms.selectField(memberName?.name ?? member);
      }
      const reps = record.values.get(prop.fieldId) ?? [];
      if (segs.length === 4 && segs[3] === '$value') {
        const v = jsonValue(reps[0], prop.name, record.id);
        if (v === null) return publish(204, '', 'text/plain;charset=utf-8');
        return publish(200, typeof v === 'object' ? (v as { text: string }).text : String(v), 'text/plain;charset=utf-8');
      }
      if (segs.length > 3) throw fms.syntax(segs[3]);
      const value = prop.repetitions > 1 ? Array.from({ length: prop.repetitions }, (_, i) => jsonValue(reps[i], prop.name, record.id, format)) : jsonValue(reps[0], prop.name, record.id, format);
      return publish(200, stringify({ '@context': `${base}/$metadata#${set.name}(${keyText})/${prop.name}`, value }), jsonType);
    } finally {
      release();
    }
  }

  /** Resolve an entity key: exact declared key ('text', canonical decimal, or Field=value) for keyed sets, or ROWID for keyless sets. */
  private keyed(snapshot: Snapshot, set: EntitySet, keyText: string, cancel: ReturnType<typeof cancellation>, canView?: RecordViewFilter): NativeRecord {
    let text = keyText.trim();
    const named = /^("[^"]*"|[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/s.exec(text);
    if (named) {
      const n = nameOf(named[1])!;
      const field = n.name;
      const same = n.quoted ? field === set.key?.name : field.toLowerCase() === set.key?.name.toLowerCase();
      if (!set.key || !same) throw fms.selectField(field);
      text = named[2].trim();
    }
    const quoted = /^'((?:[^']|'')*)'$/.exec(text);
    if (!quoted && !/^-?\d+(\.\d+)?$/.test(text)) {
      const digits = /^\d+/.exec(text)?.[0];
      throw fms.syntax(digits ? text.slice(digits.length) : text);
    }
    if (set.key) {
      if (!quoted) {
        if (set.key.type !== 'number') throw fms.incompatible();
      } else if (set.key.type === 'number') throw fms.incompatible();
      if (set.key.type === 'number') {
        const want = canonicalDecimal(text);
        if (want === undefined) throw fms.syntax(text);
        let matched: NativeRecord | undefined;
        for (const r of snapshot.scan(set.tableId, cancel)) {
          if (canView && !canView(set.tableId, r)) continue;
          const reps = r.values.get(set.key.fieldId);
          if (reps && reps.length > 1) continue;
          const v = reps?.[0];
          if (!v || v.t !== 'number') continue;
          const canon = canonicalDecimal(v.v);
          if (canon !== undefined && canon === want) {
            if (matched !== undefined) throw new ODataError(409, '504', 'Specified numeric key matches more than one record');
            matched = r;
          }
        }
        if (!matched) throw fms.noRecord();
        return matched;
      }
      const want = quoted ? quoted[1].replace(/''/g, "'") : text;
      for (const r of snapshot.scan(set.tableId, cancel)) {
        if (canView && !canView(set.tableId, r)) continue;
        const v = r.values.get(set.key.fieldId)?.[0];
        if (v && (v.t === 'text' || v.t === 'number') && v.v === want) return r;
      }
      throw fms.noRecord();
    }
    if (quoted || !/^\d{1,15}$/.test(text)) throw fms.incompatible();
    const r = snapshot.record(set.tableId, Number(text), cancel);
    if (!r || (canView && !canView(set.tableId, r))) throw fms.noRecord();
    return r;
  }

  /** GET /fmi/odata/v4: the databases these credentials open. Intentional difference ID-5: FMS lists every hosted file, even anonymously. */
  private serviceRoot(req: IncomingMessage, url: URL, ctx: Ctx, send: (code: number, body: string, type: string, headers?: Record<string, string>) => void): void {
    const remote = req.socket.remoteAddress ?? 'unknown';
    const ipWait = this.ipLimiter.blocked(`ip:${remote}`);
    if (ipWait) throw new ODataError(429, '3', 'Too many failed sign-ins from this address; try again later', { 'Retry-After': String(ipWait) });
    const h = classifyAuthorization(req.headers.authorization);
    if (h.kind !== 'basic') {
      this.logs.audit({ requestId: ctx.requestId, stage: 'authenticate', decision: 'deny', reason: 'anonymous-service-root' });
      throw h.kind === 'unsupported' ? fms.unsupportedAuth() : fms.invalidAccount('212');
    }
    const value: { name: string; kind: string; url: string }[] = [];
    for (const db of this.host.databases()) {
      let lease;
      try {
        lease = this.host.acquire(db.name);
      } catch {
        continue;
      }
      try {
        const lockKey = lockoutKey(this.logs.id('db', db.name.toLowerCase()), resolveAccount(lease.snapshot, h.creds.account));
        if (lockKey && this.lockout.locked(lockKey)) continue;
        const r = authenticate(lease.snapshot, h.creds, { devGrantFmodataToFullAccess: db.devGrantFmodataToFullAccess === true, localFileAccess: db.localFileAccess === true });
        this.logs.audit({ requestId: ctx.requestId, db: this.logs.id('db', db.name.toLowerCase()), stage: 'authenticate', decision: r.ok ? 'allow' : 'deny', reason: r.ok ? 'service-root' : `${r.reason} (${r.fmCode})`, generation: lease.snapshot.generation.seq });
        if (r.ok && lockKey) this.lockout.clear(lockKey);
        if (r.ok) value.push({ name: db.name, kind: 'EntityContainer', url: `${this.origin}${ROOT}/${encodeSet(db.name)}` });
        else if (r.fmCode !== 9 && lockKey) this.lockout.fail(lockKey);
      } finally {
        lease.release();
      }
    }
    if (!value.length) {
      this.ipLimiter.fail(`ip:${remote}`);
      throw fms.invalidAccount('212');
    }
    value.sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
    send(200, stringify({ '@context': `${this.origin}${ROOT}/$metadata`, value }), JSON_TYPE);
  }
}

/**
 * Lockout key of a resolved account on one file: (file id, native account id). Lockout applies to existing accounts
 * outside [Full Access] (privilege set 1), as observed on FMS 21; unknown and [Full Access] accounts are never locked.
 */
function lockoutKey(fileId: string, account: { accountId: number; privilegeSetId: number | undefined } | undefined): string | undefined {
  if (!account || account.privilegeSetId === 1) return undefined;
  return `${fileId}#${account.accountId}`;
}

/** Fixed access-log route template from the decoded path shape (no client-supplied text). */
function routeTemplate(segs: string[]): string {
  if (segs.length === 0) return '/fmi/odata/v4';
  if (segs.length === 1) return '/fmi/odata/v4/{db}';
  const second = segs[1] === '$metadata' ? '$metadata' : segs[1].startsWith('$') ? '{system}' : /\(.*\)$/s.test(segs[1]) ? '{set}({key})' : '{set}';
  if (segs.length === 2) return `/fmi/odata/v4/{db}/${second}`;
  if (segs.length === 3) return `/fmi/odata/v4/{db}/${second}/${segs[2] === '$count' ? '$count' : '{member}'}`;
  if (segs.length === 4 && segs[3] === '$value') return `/fmi/odata/v4/{db}/${second}/{member}/$value`;
  return '/fmi/odata/v4/{db}/{other}';
}

function onlyFilter(params: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams();
  for (const [k, v] of params) {
    if (!/^\$?filter$/i.test(k)) continue; // FMS ignores other options on /$count
    out.append('$filter', v);
  }
  return out;
}

function pageSizeOf(req: IncomingMessage, limits: ServerConfig['limits']): number {
  const pref = /maxpagesize=(\d+)/i.exec(String(req.headers.prefer ?? ''))?.[1];
  return Math.min(limits.maxPageSize, Math.max(1, pref ? Number(pref) : limits.defaultPageSize));
}

function shapeFor(plan: QueryPlan, model: Model): Shape {
  return {
    props: plan.select,
    rowid: plan.rowid,
    rowmodid: plan.rowmodid,
    expand: plan.expand.map((e) => {
      const set = model.sets.find((s) => s.name === e.nav.target)!;
      return { name: e.nav.name, set, shape: shapeFor(e.plan, model) };
    }),
  };
}

function collectNumericKeys(rows: Row[], set: EntitySet, shape: Shape, needed: Map<string, { tableId: number; fieldId: number; keys: Set<string> }>): void {
  if (set.key?.type === 'number') {
    const id = `${set.tableId}:${set.key.fieldId}`;
    let entry = needed.get(id);
    for (const row of rows) {
      const k = entityKey(row, set);
      if (k !== undefined) {
        if (!entry) needed.set(id, (entry = { tableId: set.tableId, fieldId: set.key.fieldId, keys: new Set() }));
        entry.keys.add(k);
      }
    }
  }
  for (const e of shape.expand) {
    const children: Row[] = [];
    for (const row of rows) {
      const list = row.expanded.get(e.name);
      if (list && list.length) for (const child of list) children.push(child);
    }
    if (children.length) collectNumericKeys(children, e.set, e.shape, needed);
  }
}

function numericKeyLinkChecker(
  snapshot: Snapshot,
  rows: Row[],
  set: EntitySet,
  shape: Shape,
  format: Format,
  cancel: Cancellation,
  knownUnique?: { tableId: number; fieldId: number; key: string },
  canView?: RecordViewFilter,
): KeyLinkCheck | undefined {
  if (format.noMetadata) return undefined;
  const needed = new Map<string, { tableId: number; fieldId: number; keys: Set<string> }>();
  collectNumericKeys(rows, set, shape, needed);
  const uniqueByTableKey = new Map<string, Set<string>>();
  if (knownUnique) {
    const knownId = `${knownUnique.tableId}:${knownUnique.fieldId}`;
    uniqueByTableKey.set(knownId, new Set([knownUnique.key]));
    const entry = needed.get(knownId);
    if (entry) {
      entry.keys.delete(knownUnique.key);
      if (entry.keys.size === 0) needed.delete(knownId);
    }
  }
  for (const [id, { tableId, fieldId, keys }] of needed) {
    const counts = new Map<string, number>();
    let unresolved = keys.size;
    for (const r of snapshot.scan(tableId, cancel)) {
      if (canView && !canView(tableId, r)) continue;
      const reps = r.values.get(fieldId);
      if (reps && reps.length > 1) continue;
      const v = reps?.[0];
      if (!v || v.t !== 'number') continue;
      const canon = canonicalDecimal(v.v);
      if (canon === undefined || !keys.has(canon)) continue;
      const next = (counts.get(canon) ?? 0) + 1;
      counts.set(canon, next);
      if (next === 2 && --unresolved === 0) break;
    }
    let unique = uniqueByTableKey.get(id);
    if (!unique) uniqueByTableKey.set(id, (unique = new Set()));
    for (const [k, n] of counts) if (n === 1) unique.add(k);
  }
  return (s, key) => s.key?.type === 'number' && (uniqueByTableKey.get(`${s.tableId}:${s.key.fieldId}`)?.has(key) ?? false);
}

/** Collection response body (entity set or navigation path) with count and continuation link. */
function collectionBody(url: URL, base: string, set: EntitySet, path: string, plan: QueryPlan, page: Page, model: Model, format: Format, snapshot: Snapshot, cancel: Cancellation, canView?: RecordViewFilter): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (!format.noMetadata) {
    body['@context'] = `${base}/$metadata#${set.name}${contextSuffix(url, plan)}`;
  }
  if (page.count !== undefined) body['@count'] = page.count;
  if (page.nextOffset !== undefined) {
    const params: [string, string][] = [...url.searchParams].filter(([k]) => k.toLowerCase() !== '$skiptoken');
    params.push(['$skiptoken', `${page.generation}-${page.nextOffset}`]);
    body['@nextLink'] = `${base}/${path}?${queryString(params)}`;
  }
  const shape = shapeFor(plan, model);
  const canLink = numericKeyLinkChecker(snapshot, page.rows, set, shape, format, cancel, undefined, canView);
  body.value = page.rows.map((r) => entity(r, set, shape, base, format, canLink));
  return body;
}

/** The @context selection: (*) for $select=*, the selected names in request order, or nothing without $select. */
function contextSuffix(url: URL, plan: QueryPlan): string {
  const raw = [...url.searchParams].find(([k]) => /^\$?select$/i.test(k))?.[1];
  if (raw !== undefined && raw.trim() === '*') return '(*)';
  return plan.selected ? `(${contextSelect(selectionOrder(url, plan))})` : '';
}

/** Selected names in request order, canonically spelled (ROWID/ROWMODID upper case, fields as named in the file). */
function selectionOrder(url: URL, plan: QueryPlan): string[] {
  const raw = [...url.searchParams].find(([k]) => /^\$?select$/i.test(k))?.[1] ?? '';
  const out: string[] = [];
  for (const t of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    const n = nameOf(t)?.name ?? t;
    if (/^rowid$/i.test(n)) out.push('ROWID');
    else if (/^rowmodid$/i.test(n)) out.push('ROWMODID');
    else {
      const p = plan.select.find((x) => x.name.toLowerCase() === n.toLowerCase());
      if (p && !out.includes(p.name)) out.push(p.name);
    }
  }
  return out;
}

void keyLiteral;
void ({} as Row);
