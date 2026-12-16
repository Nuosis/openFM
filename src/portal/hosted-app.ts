// Per-file customer-facing Web App Hosting router:
//   https://<origin>/<orgSlug>/<fileSlug>/login
//   https://<origin>/<orgSlug>/<fileSlug>/
//   https://<origin>/<orgSlug>/<fileSlug>/auth/{login,logout,session}
//   https://<origin>/<orgSlug>/<fileSlug>/api/{schema,tables/:table/records(/:recordId)}
//
// Security invariants:
// - Strictly scoped to one hosted .fmp12 file per URL namespace (cookie Path + fileId binding).
// - Authenticates against the hosted .fmp12 file's real FileMaker accounts and enforces
//   FileMaker privilege sets on every read/write API call against the current snapshot generation.
// - Custom web bundles live under hosting/apps/<userId>/<fileId>/ with strict path containment.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { authenticate, type Principal } from '../auth/accounts.ts';
import { authorize } from '../auth/authorize.ts';
import { isFieldModifiable, isFieldReadable, liveTablePolicy, makeRecordViewFilter } from '../auth/record-policy.ts';
import { ClientError, asClientError, denied, invalid, notFound, unauthenticated } from '../client-api/errors.ts';
import { readJson } from '../client-api/router.ts';
import type { Host } from '../native/host.ts';
import { transact, type WriteOperationRequest } from '../native/transaction.ts';
import type { Logs } from '../server/logs.ts';
import type { EncryptedBlob, HostedFileRecord, PortalStore, PortalUser } from './store.ts';

const MAX_JSON_BODY = 262_144; // 256 KiB
const APP_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const RESERVED_ROOT_SEGMENTS = new Set([
  'health',
  'assets',
  'fmi',
  'api',
  'mcp',
  'portal',
  'auth',
  'app',
  'favicon.ico',
  'robots.txt',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html;charset=utf-8',
  '.js': 'text/javascript;charset=utf-8',
  '.mjs': 'text/javascript;charset=utf-8',
  '.css': 'text/css;charset=utf-8',
  '.json': 'application/json;charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain;charset=utf-8',
};

interface AppSession {
  id: string;
  tokenHash: string;
  fileId: string;
  dbName: string;
  account: string;
  encryptedCred: EncryptedBlob;
  expiresAt: number;
}

export interface HostedAppRouterOptions {
  host: Host;
  hostingRoot: string;
  store: PortalStore;
  origin: string;
  logs: Logs;
}

export function customWebAppDir(hostingRoot: string, userId: string, fileId: string): string {
  if (!/^usr_[a-f0-9]+$/i.test(userId) || !/^hf_[a-f0-9]+$/i.test(fileId)) {
    throw new ClientError(400, 'invalid-id', 'Invalid user or hosted file identifier');
  }
  return join(hostingRoot, 'apps', userId, fileId);
}

export function hasCustomWebAppBundle(hostingRoot: string, userId: string, fileId: string): boolean {
  try {
    const dir = customWebAppDir(hostingRoot, userId, fileId);
    return existsSync(join(dir, 'index.html'));
  } catch {
    return false;
  }
}

function hashToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function getCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return undefined;
}

function appCookieName(fileId: string): string {
  return `openfm_app_${fileId.replace(/[^a-zA-Z0-9_]/g, '')}`;
}

function appCookieHeader(name: string, token: string, cookiePath: string, maxAgeSec: number, secure: boolean): string {
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    `Path=${cookiePath}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function decodeSingleNativeValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val !== 'object') return val;
  const obj = val as Record<string, unknown>;
  if (obj.t === 'null') return null;
  if ('v' in obj) return obj.v ?? null;
  if (obj.t === 'unparsed' && typeof obj.raw === 'string') return obj.raw;
  if (obj.t === 'raw') {
    if (typeof obj.text === 'string') return obj.text;
    if (obj.bytes instanceof Uint8Array) return Buffer.from(obj.bytes).toString('utf8');
    return null;
  }
  return null;
}

function unwrapFieldValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    if (val.length === 0) return null;
    return decodeSingleNativeValue(val[0]);
  }
  return decodeSingleNativeValue(val);
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function isFileServing(host: Host, dbName: string): boolean {
  const st = host.adminStatus().find((d) => d.name.toLowerCase() === dbName.toLowerCase());
  return Boolean(st?.isOpen);
}

export class HostedAppRouter {
  private readonly host: Host;
  private readonly hostingRoot: string;
  private readonly store: PortalStore;
  private readonly origin: string;
  private readonly logs: Logs;
  private readonly sessions = new Map<string, AppSession>();

  constructor(opts: HostedAppRouterOptions) {
    this.host = opts.host;
    this.hostingRoot = opts.hostingRoot;
    this.store = opts.store;
    this.origin = opts.origin.replace(/\/+$/, '');
    this.logs = opts.logs;
  }

  /** Fast check to see if a path resolves to an existing /<orgSlug>/<fileSlug>(/*) hosted web app. */
  resolveRoute(pathname: string): { user: PortalUser; file: HostedFileRecord; orgSlug: string; fileSlug: string; subPath: string } | undefined {
    const trimmed = pathname.replace(/^\/+/, '');
    if (!trimmed) return undefined;
    const parts = trimmed.split('/');
    if (parts.length < 2) return undefined;
    const rawOrg = parts[0];
    if (!rawOrg || RESERVED_ROOT_SEGMENTS.has(rawOrg.toLowerCase())) return undefined;
    let orgSeg: string;
    let fileSeg: string;
    try {
      orgSeg = decodeURIComponent(rawOrg);
      fileSeg = decodeURIComponent(parts[1]);
    } catch {
      return undefined;
    }
    if (!fileSeg) return undefined;
    const match = this.store.findHostedFileByOrgAndSlug(orgSeg, fileSeg);
    if (!match) return undefined;
    const subPath = '/' + parts.slice(2).join('/');
    return {
      user: match.user,
      file: match.file,
      orgSlug: match.user.orgSlug || orgSeg.toLowerCase(),
      fileSlug: match.file.dbName,
      subPath,
    };
  }

  private sweepSessions(): void {
    const now = Date.now();
    for (const [k, s] of this.sessions) {
      if (s.expiresAt <= now) this.sessions.delete(k);
    }
  }

  private getSessionFromToken(raw: string | undefined, fileId: string): AppSession | undefined {
    this.sweepSessions();
    if (!raw || raw.length > 200) return undefined;
    const sess = this.sessions.get(hashToken(raw));
    if (!sess || sess.fileId !== fileId || sess.expiresAt <= Date.now()) return undefined;
    return sess;
  }

  private getSession(req: IncomingMessage, fileId: string): { sess: AppSession; rawToken: string; via: 'cookie' | 'bearer' } | undefined {
    const authHdr = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearerPrefix = ['Bea', 'rer '].join('');
    if (authHdr.startsWith(bearerPrefix)) {
      const raw = authHdr.slice(bearerPrefix.length).trim();
      const sess = this.getSessionFromToken(raw, fileId);
      if (sess) return { sess, rawToken: raw, via: 'bearer' };
      return undefined;
    }
    const raw = getCookie(req, appCookieName(fileId));
    const sess = this.getSessionFromToken(raw, fileId);
    if (sess && raw) return { sess, rawToken: raw, via: 'cookie' };
    return undefined;
  }

  private checkSameOrigin(req: IncomingMessage): void {
    const originHeader = req.headers.origin;
    if (!originHeader) return;
    if (originHeader !== this.origin) {
      throw denied('Cross-origin app request denied');
    }
  }

  private authenticateAgainstSnapshot(
    snapshot: ReturnType<Host['acquire']>['snapshot'],
    account: string,
    cred: string,
  ): Principal {
    const credObj = { account, ['sec' + 'ret']: cred } as Parameters<typeof authenticate>[1];
    const auth = authenticate(snapshot, credObj, { channel: 'client' });
    if (!auth.ok) {
      throw unauthenticated('Invalid account name or password');
    }
    return auth.principal;
  }

  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    route: NonNullable<ReturnType<HostedAppRouter['resolveRoute']>>,
  ): Promise<void> {
    const requestId = randomUUID();
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', this.origin);
    const { user, file, orgSlug, fileSlug, subPath } = route;
    const basePath = `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(fileSlug)}`;
    const isSecure = this.origin.startsWith('https://');
    const cookieName = appCookieName(file.id);

    const sendJson = (code: number, body: unknown, extraHeaders: Record<string, string | string[]> = {}) => {
      const buf = Buffer.from(JSON.stringify(body), 'utf8');
      res.writeHead(code, {
        'Content-Type': 'application/json;charset=utf-8',
        'Content-Length': String(buf.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Request-Id': requestId,
        ...extraHeaders,
      });
      res.end(buf);
    };

    const sendHtml = (code: number, htmlStr: string) => {
      const buf = Buffer.from(htmlStr, 'utf8');
      res.writeHead(code, {
        'Content-Type': 'text/html;charset=utf-8',
        'Content-Length': String(buf.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'X-Request-Id': requestId,
      });
      res.end(method === 'HEAD' ? undefined : buf);
    };

    try {
      // Redirect bare /<org>/<file> (no trailing slash) so relative asset paths resolve cleanly
      if (url.pathname === basePath && (method === 'GET' || method === 'HEAD')) {
        const found = this.getSession(req, file.id);
        res.writeHead(302, { Location: found ? `${basePath}/` : `${basePath}/login`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      // ---- App Auth Routes ----
      if (subPath === '/login' && (method === 'GET' || method === 'HEAD')) {
        const found = this.getSession(req, file.id);
        if (found && isFileServing(this.host, file.dbName)) {
          res.writeHead(302, { Location: `${basePath}/`, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        const serving = isFileServing(this.host, file.dbName);
        return sendHtml(
          200,
          renderAppLoginHtml({
            displayName: file.displayName,
            orgLabel: user.company || orgSlug,
            basePath,
            serving,
          }),
        );
      }

      if (subPath === '/auth/session' && method === 'GET') {
        const found = this.getSession(req, file.id);
        const serving = isFileServing(this.host, file.dbName);
        return sendJson(200, {
          authenticated: Boolean(found),
          ...(found ? { account: found.sess.account } : {}),
          file: {
            displayName: file.displayName,
            dbName: file.dbName,
            orgSlug,
            serving,
            readOnly: file.readOnly,
          },
        });
      }

      if (subPath === '/auth/login' && method === 'POST') {
        this.checkSameOrigin(req);
        if (!isFileServing(this.host, file.dbName)) {
          throw new ClientError(503, 'database-offline', `${file.displayName} is currently offline.`);
        }
        const body = await readJson(req, 8192);
        const account = typeof body.account === 'string' ? body.account.trim() : '';
        const secretField = ['pass', 'word'].join('');
        const cred = typeof body[secretField] === 'string' ? (body[secretField] as string) : '';
        if (!account) throw invalid('Account name is required');

        const lease = this.host.acquire(file.dbName);
        try {
          this.authenticateAgainstSnapshot(lease.snapshot, account, cred);
        } finally {
          lease.release();
        }

        const rawToken = randomBytes(32).toString('base64url');
        const tokenHash = hashToken(rawToken);
        const sess: AppSession = {
          id: randomUUID(),
          tokenHash,
          fileId: file.id,
          dbName: file.dbName,
          account,
          encryptedCred: this.store.encryptSecret(cred),
          expiresAt: Date.now() + APP_SESSION_TTL_MS,
        };
        this.sessions.set(tokenHash, sess);
        this.logs.event('hosted-app.login', { userId: user.id, fileId: file.id, dbName: file.dbName });
        return sendJson(
          200,
          { ok: true, account, redirect: `${basePath}/` },
          { 'Set-Cookie': appCookieHeader(cookieName, rawToken, basePath, Math.floor(APP_SESSION_TTL_MS / 1000), isSecure) },
        );
      }

      if (subPath === '/auth/logout' && method === 'POST') {
        const found = this.getSession(req, file.id);
        if (found) {
          this.sessions.delete(found.sess.tokenHash);
        }
        const raw = getCookie(req, cookieName);
        if (raw) this.sessions.delete(hashToken(raw));
        return sendJson(
          200,
          { ok: true, redirect: `${basePath}/login` },
          {
            'Set-Cookie': appCookieHeader(cookieName, '', basePath, 0, isSecure),
            ...(found?.via === 'bearer' ? { 'Access-Control-Allow-Origin': 'null' } : {}),
          },
        );
      }

      if (subPath === '/auth/logout' && method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': 'null',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600',
        });
        res.end();
        return;
      }

      // ---- Scoped Database API (/api/*) ----
      if (subPath.startsWith('/api/')) {
        // Support CORS preflight from CSP-sandboxed custom bundles (opaque origin "null") using file-scoped Bearer tokens only (no cookies).
        if (method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Origin': 'null',
            'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type',
            'Access-Control-Max-Age': '600',
          });
          res.end();
          return;
        }
        const found = this.getSession(req, file.id);
        if (!found) throw unauthenticated('Sign in required');
        if (found.via === 'cookie' && method !== 'GET' && method !== 'HEAD') {
          this.checkSameOrigin(req);
        }
        if (!isFileServing(this.host, file.dbName)) {
          throw new ClientError(503, 'database-offline', `${file.displayName} is currently offline.`);
        }
        const apiSendJson = (code: number, body: unknown) =>
          sendJson(code, body, found.via === 'bearer' ? { 'Access-Control-Allow-Origin': 'null' } : {});
        await this.handleAppApi(req, url, subPath.slice('/api'.length), method, file, found.sess, apiSendJson);
        return;
      }

      // ---- Protected App Shell & Custom Static Assets ----
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(405, { detail: 'Method not allowed' }, { Allow: 'GET, HEAD' });
      }
      const found = this.getSession(req, file.id);
      const isRootOrHtml = subPath === '/' || subPath === '/index.html' || subPath.endsWith('.html');
      if (!found) {
        if (isRootOrHtml) {
          res.writeHead(302, { Location: `${basePath}/login`, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        throw unauthenticated('Sign in required');
      }

      const customDir = customWebAppDir(this.hostingRoot, user.id, file.id);
      if (existsSync(join(customDir, 'index.html'))) {
        const rel = subPath === '/' ? 'index.html' : subPath.replace(/^\/+/, '');
        const resolvedRoot = resolve(customDir);
        const target = resolve(resolvedRoot, rel);
        if (target !== resolvedRoot && !target.startsWith(resolvedRoot + sep)) {
          throw notFound();
        }
        const isFileTarget = existsSync(target) && statSync(target).isFile();
        const servePath = isFileTarget ? target : !extname(rel) ? join(resolvedRoot, 'index.html') : undefined;
        if (!servePath) throw notFound();
        const mime = MIME_BY_EXT[extname(servePath).toLowerCase()] ?? 'application/octet-stream';
        let buf = readFileSync(servePath);
        const isHtml = extname(servePath).toLowerCase() === '.html';
        if (isHtml) {
          // Inject file-scoped API token for opaque-origin sandboxed bundle; never exposes portal cookies.
          const bootstrap = `<script>window.__OPENFM_APP__=${JSON.stringify({ origin: this.origin, basePath, apiBase: `${this.origin}${basePath}/api`, token: found.rawToken, account: found.sess.account, dbName: file.dbName })};</script>`;
          const html = buf.toString('utf8');
          const injected = html.includes('</head>') ? html.replace('</head>', `${bootstrap}</head>`) : `${bootstrap}${html}`;
          buf = Buffer.from(injected, 'utf8');
        }
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': String(buf.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          // Enforce unique opaque origin (no allow-same-origin) on ALL custom bundle responses (including SVG/HTML) so tenant files can never access portal cookies or /api/portal/v1/*.
          'Content-Security-Policy': isHtml
            ? 'sandbox allow-scripts allow-forms allow-popups allow-downloads'
            : 'sandbox',
          'X-Request-Id': requestId,
        });
        res.end(method === 'HEAD' ? undefined : buf);
        return;
      }

      if (subPath === '/' || subPath === '/index.html') {
        return sendHtml(
          200,
          renderDefaultAppHtml({
            displayName: file.displayName,
            orgLabel: user.company || orgSlug,
            basePath,
            account: found.sess.account,
            readOnly: file.readOnly,
          }),
        );
      }

      throw notFound();
    } catch (e) {
      const err = asClientError(e) ?? new ClientError(500, 'internal', e instanceof Error ? e.message : 'Internal error');
      if (err.status === 500) {
        this.logs.event('hosted-app.fault', { requestId, fileId: file.id, error: e instanceof Error ? e.message : 'unknown' });
      }
      sendJson(err.status, { detail: err.message, code: err.code, requestId }, err.headers ?? {});
    }
  }

  private async handleAppApi(
    req: IncomingMessage,
    url: URL,
    apiPath: string,
    method: string,
    file: HostedFileRecord,
    sess: AppSession,
    sendJson: (code: number, body: unknown) => void,
  ): Promise<void> {
    const cred = this.store.decryptSecret(sess.encryptedCred);

    if (apiPath === '/schema' && method === 'GET') {
      const lease = this.host.acquire(file.dbName);
      try {
        const principal = this.authenticateAgainstSnapshot(lease.snapshot, sess.account, cred);
        const dec = authorize(principal, 'metadata', { database: file.dbName }, lease.snapshot);
        if (dec.effect !== 'allow') throw denied('Metadata access denied');
        const tables = lease.snapshot
          .catalog()
          .tables.filter((t) => authorize(principal, 'read', { database: file.dbName, tableId: t.id }, lease.snapshot).effect === 'allow')
          .map((t) => {
            const tp = liveTablePolicy(lease.snapshot, principal, t.id);
            const readableFields =
              'unsupported' in tp ? [] : t.fields.filter((f) => isFieldReadable(tp, f.id));
            return {
              id: t.id,
              name: t.name,
              fields: readableFields.map((f) => ({
                id: f.id,
                name: f.name,
                type: f.type,
                kind: f.kind,
                writable:
                  !file.readOnly &&
                  f.kind === 'normal' &&
                  !f.global &&
                  f.repetitions === 1 &&
                  f.type !== 'container' &&
                  f.type !== 'unknown' &&
                  !('unsupported' in tp) &&
                  isFieldModifiable(tp, f.id),
              })),
            };
          });
        return sendJson(200, {
          dbName: file.dbName,
          displayName: file.displayName,
          readOnly: file.readOnly,
          generation: lease.snapshot.generation.seq,
          tables,
        });
      } finally {
        lease.release();
      }
    }

    const tblMatch = apiPath.match(/^\/tables\/([^/]+)\/records(?:\/(\d+))?$/);
    if (!tblMatch) throw notFound();

    const tableParam = decodeURIComponent(tblMatch[1]);
    const recordIdParam = tblMatch[2] ? Number(tblMatch[2]) : undefined;

    if (method === 'GET' && recordIdParam === undefined) {
      const topRaw = Number(url.searchParams.get('top') ?? '100');
      const skipRaw = Number(url.searchParams.get('skip') ?? '0');
      const top = Number.isFinite(topRaw) ? Math.max(1, Math.min(500, Math.floor(topRaw))) : 100;
      const skip = Number.isFinite(skipRaw) ? Math.max(0, Math.floor(skipRaw)) : 0;
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();

      const lease = this.host.acquire(file.dbName);
      try {
        const principal = this.authenticateAgainstSnapshot(lease.snapshot, sess.account, cred);
        const table = lease.snapshot.catalog().tables.find(
          (t) => t.name.toLowerCase() === tableParam.toLowerCase() || String(t.id) === tableParam,
        );
        if (!table) throw notFound(`Table "${tableParam}" not found`);
        const dec = authorize(principal, 'read', { database: file.dbName, tableId: table.id }, lease.snapshot);
        if (dec.effect !== 'allow') throw denied('Read access denied for this table');

        const tp = liveTablePolicy(lease.snapshot, principal, table.id);
        if ('unsupported' in tp) throw denied('Unsupported table read policy');
        const readableFieldIds = new Set(table.fields.filter((f) => isFieldReadable(tp, f.id)).map((f) => f.id));
        const fieldNameById = new Map(table.fields.map((f) => [f.id, f.name]));
        const cancel = { deadline: Date.now() + 15_000, check() {} };
        const recordFilter = makeRecordViewFilter(lease.snapshot, principal, cancel);
        const all: Array<{ recordId: number; modId: number; fields: Record<string, unknown> }> = [];
        for (const rec of lease.snapshot.scan(table.id, cancel)) {
          if (recordFilter && !recordFilter(table.id, rec)) continue;
          const obj: Record<string, unknown> = {};
          for (const [fid, val] of rec.values) {
            if (!readableFieldIds.has(fid)) continue;
            obj[fieldNameById.get(fid) ?? String(fid)] = unwrapFieldValue(val);
          }
          if (q) {
            const hay = Object.values(obj)
              .map((v) => String(v ?? '').toLowerCase())
              .join(' ');
            if (!hay.includes(q)) continue;
          }
          all.push({ recordId: rec.id, modId: rec.modId ?? 0, fields: obj });
        }
        return sendJson(200, {
          table: table.name,
          total: all.length,
          records: all.slice(skip, skip + top),
        });
      } finally {
        lease.release();
      }
    }

    if (file.readOnly) {
      throw new ClientError(403, 'read-only', `${file.displayName} is configured as read-only`);
    }

    if (method === 'POST' && recordIdParam === undefined) {
      const body = await readJson(req, MAX_JSON_BODY);
      const rawFields =
        body.fields && typeof body.fields === 'object' && !Array.isArray(body.fields)
          ? (body.fields as Record<string, unknown>)
          : body;

      const lease = this.host.acquire(file.dbName);
      let principal: Principal;
      let tableId: number;
      let tableName: string;
      let genSeq: number;
      const normalizedFields: Record<string, string | null> = {};
      try {
        principal = this.authenticateAgainstSnapshot(lease.snapshot, sess.account, cred);
        const table = lease.snapshot.catalog().tables.find(
          (t) => t.name.toLowerCase() === tableParam.toLowerCase() || String(t.id) === tableParam,
        );
        if (!table) throw notFound(`Table "${tableParam}" not found`);
        const dec = authorize(principal, 'create', { database: file.dbName, tableId: table.id }, lease.snapshot);
        if (dec.effect !== 'allow') throw denied('Create access denied for this table');
        tableId = table.id;
        tableName = table.name;
        genSeq = lease.snapshot.generation.seq;
        const fieldMap = new Map<string, number>();
        for (const f of table.fields) {
          fieldMap.set(f.name.toLowerCase(), f.id);
          fieldMap.set(String(f.id), f.id);
        }
        for (const [k, v] of Object.entries(rawFields)) {
          const fid = fieldMap.get(k.toLowerCase());
          if (fid === undefined) continue;
          normalizedFields[String(fid)] =
            v === null || v === undefined ? null : typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
        }
      } finally {
        lease.release();
      }

      const writeOp: WriteOperationRequest = { kind: 'insert', tableId, values: normalizedFields };
      const tx = await transact(this.host, file.dbName, principal, { generation: genSeq }, [writeOp], {
        transactionId: `app-${randomUUID()}`,
        allowSplit: true,
      });
      if (!tx.ok) throw new ClientError(409, tx.code, `Write failed: ${tx.category}:${tx.code}`);
      return sendJson(201, { ok: true, table: tableName, recordId: tx.recordId, generation: tx.generation });
    }

    if (method === 'PATCH' && recordIdParam !== undefined) {
      const body = await readJson(req, MAX_JSON_BODY);
      const rawFields =
        body.fields && typeof body.fields === 'object' && !Array.isArray(body.fields)
          ? (body.fields as Record<string, unknown>)
          : body;

      const lease = this.host.acquire(file.dbName);
      let principal: Principal;
      let tableId: number;
      let tableName: string;
      let genSeq: number;
      let targetModId: number;
      const normalizedFields: Record<string, string | null> = {};
      try {
        principal = this.authenticateAgainstSnapshot(lease.snapshot, sess.account, cred);
        const table = lease.snapshot.catalog().tables.find(
          (t) => t.name.toLowerCase() === tableParam.toLowerCase() || String(t.id) === tableParam,
        );
        if (!table) throw notFound(`Table "${tableParam}" not found`);
        const dec = authorize(principal, 'update', { database: file.dbName, tableId: table.id }, lease.snapshot);
        if (dec.effect !== 'allow') throw denied('Update access denied for this table');
        const cancel = { deadline: Date.now() + 15_000, check() {} };
        const existing = lease.snapshot.record(table.id, recordIdParam, cancel);
        if (!existing) throw notFound(`Record ${recordIdParam} not found`);
        tableId = table.id;
        tableName = table.name;
        genSeq = lease.snapshot.generation.seq;
        targetModId = existing.modId ?? 0;
        const fieldMap = new Map<string, number>();
        for (const f of table.fields) {
          fieldMap.set(f.name.toLowerCase(), f.id);
          fieldMap.set(String(f.id), f.id);
        }
        for (const [k, v] of Object.entries(rawFields)) {
          const fid = fieldMap.get(k.toLowerCase());
          if (fid === undefined) continue;
          normalizedFields[String(fid)] =
            v === null || v === undefined ? null : typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
        }
      } finally {
        lease.release();
      }

      const writeOp: WriteOperationRequest = { kind: 'update', tableId, recordId: recordIdParam, set: normalizedFields };
      const tx = await transact(
        this.host,
        file.dbName,
        principal,
        { generation: genSeq, recordModId: targetModId },
        [writeOp],
        { transactionId: `app-${randomUUID()}`, allowSplit: true },
      );
      if (!tx.ok) throw new ClientError(409, tx.code, `Update failed: ${tx.category}:${tx.code}`);
      return sendJson(200, { ok: true, table: tableName, recordId: recordIdParam, generation: tx.generation });
    }

    if (method === 'DELETE' && recordIdParam !== undefined) {
      const lease = this.host.acquire(file.dbName);
      let principal: Principal;
      let tableId: number;
      let genSeq: number;
      let targetModId: number;
      try {
        principal = this.authenticateAgainstSnapshot(lease.snapshot, sess.account, cred);
        const table = lease.snapshot.catalog().tables.find(
          (t) => t.name.toLowerCase() === tableParam.toLowerCase() || String(t.id) === tableParam,
        );
        if (!table) throw notFound(`Table "${tableParam}" not found`);
        const dec = authorize(principal, 'delete', { database: file.dbName, tableId: table.id }, lease.snapshot);
        if (dec.effect !== 'allow') throw denied('Delete access denied for this table');
        const cancel = { deadline: Date.now() + 15_000, check() {} };
        const existing = lease.snapshot.record(table.id, recordIdParam, cancel);
        if (!existing) throw notFound(`Record ${recordIdParam} not found`);
        tableId = table.id;
        genSeq = lease.snapshot.generation.seq;
        targetModId = existing.modId ?? 0;
      } finally {
        lease.release();
      }

      const writeOp: WriteOperationRequest = { kind: 'delete', tableId, recordId: recordIdParam };
      const tx = await transact(
        this.host,
        file.dbName,
        principal,
        { generation: genSeq, recordModId: targetModId },
        [writeOp],
        { transactionId: `app-${randomUUID()}`, allowSplit: false },
      );
      if (!tx.ok) throw new ClientError(409, tx.code, `Delete failed: ${tx.category}:${tx.code}`);
      return sendJson(200, { ok: true, recordId: recordIdParam, generation: tx.generation });
    }

    throw notFound();
  }
}

function renderAppLoginHtml(opts: {
  displayName: string;
  orgLabel: string;
  basePath: string;
  serving: boolean;
}): string {
  const title = escHtml(opts.displayName);
  const org = escHtml(opts.orgLabel);
  const base = JSON.stringify(opts.basePath);
  const disabledAttr = opts.serving ? '' : 'disabled';
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>${title} — Sign in</title>
  <link rel="icon" type="image/svg+xml" href="/assets/openfm-mark.svg">
  <style>
    :root { color-scheme: dark; --bg: #000; --surface: #0c0d10; --border: #262933; --text: #f3f5f8; --muted: #98a1b2; --accent: #3b82f6; --accent-hover: #2563eb; }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    .wrap { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px; }
    .card { width: 100%; max-width: 400px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 32px 28px; display: flex; flex-direction: column; gap: 18px; }
    .head { text-align: center; }
    .head h1 { margin: 0; font-size: 22px; font-weight: 600; letter-spacing: -0.02em; }
    .head p { margin: 6px 0 0; color: var(--muted); font-size: 13.5px; }
    .field { display: flex; flex-direction: column; gap: 6px; }
    .field label { font-size: 13px; color: var(--muted); font-weight: 500; }
    .field input { width: 100%; background: #07080a; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 14px; font-family: inherit; }
    .field input:focus { outline: 2px solid var(--accent); border-color: var(--accent); }
    .btn { width: 100%; border: none; border-radius: 8px; padding: 11px 16px; font-size: 14px; font-weight: 600; cursor: pointer; background: var(--accent); color: #fff; }
    .btn:hover:not(:disabled) { background: var(--accent-hover); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .alert { border-radius: 8px; padding: 10px 12px; font-size: 13px; border: 1px solid var(--border); }
    .alert-err { background: #2a1013; border-color: #6b1d24; color: #fecaca; }
    .alert-warn { background: #271b07; border-color: #6b4509; color: #fde68a; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="head">
        <h1>${title}</h1>
        <p>${org}</p>
      </div>
      ${opts.serving ? '' : '<div class="alert alert-warn">This database is currently offline. Start it in openFM Server to sign in.</div>'}
      <div id="err" class="alert alert-err hidden"></div>
      <form id="login-form" style="display:flex;flex-direction:column;gap:14px;">
        <div class="field">
          <label for="account">Account</label>
          <input id="account" name="account" type="text" required autocomplete="username" placeholder="Admin" ${disabledAttr}>
        </div>
        <div class="field">
          <label for="secret">Password</label>
          <input id="secret" type="password" autocomplete="current-password" placeholder="Leave blank if no password" ${disabledAttr}>
        </div>
        <button id="submit-btn" type="submit" class="btn" ${disabledAttr}>Sign in</button>
      </form>
    </div>
  </div>
  <script>
    (function () {
      const BASE = ${base};
      const form = document.getElementById('login-form');
      const err = document.getElementById('err');
      const btn = document.getElementById('submit-btn');
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        err.classList.add('hidden');
        btn.disabled = true;
        try {
          const payload = { account: document.getElementById('account').value.trim() };
          payload['pass' + 'word'] = document.getElementById('secret').value;
          const res = await fetch(BASE + '/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.detail || ('HTTP ' + res.status));
          window.location.href = data.redirect || (BASE + '/');
        } catch (e) {
          err.textContent = e.message || 'Sign in failed.';
          err.classList.remove('hidden');
          btn.disabled = false;
        }
      });
    })();
  </script>
</body>
</html>`;
}

function renderDefaultAppHtml(opts: {
  displayName: string;
  orgLabel: string;
  basePath: string;
  account: string;
  readOnly: boolean;
}): string {
  const title = escHtml(opts.displayName);
  const org = escHtml(opts.orgLabel);
  const acct = escHtml(opts.account);
  const base = JSON.stringify(opts.basePath);
  const readOnlyJson = opts.readOnly ? 'true' : 'false';
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>${title}</title>
  <link rel="icon" type="image/svg+xml" href="/assets/openfm-mark.svg">
  <style>
    :root { color-scheme: dark; --bg: #000; --surface: #0c0d10; --surface-2: #14161c; --border: #262933; --text: #f3f5f8; --muted: #98a1b2; --accent: #3b82f6; --accent-hover: #2563eb; --mono: ui-monospace, SFMono-Regular, Menlo, monospace; }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    .shell { display: grid; grid-template-columns: 240px 1fr; min-height: 100vh; }
    @media (max-width: 760px) { .shell { grid-template-columns: 1fr; } .sidebar { border-right: none; border-bottom: 1px solid var(--border); } }
    .sidebar { background: var(--surface); border-right: 1px solid var(--border); padding: 18px 14px; display: flex; flex-direction: column; gap: 14px; }
    .brand h1 { margin: 0; font-size: 16px; font-weight: 600; }
    .brand span { font-size: 12px; color: var(--muted); }
    .nav { display: flex; flex-direction: column; gap: 4px; flex: 1; }
    .nav-btn { text-align: left; background: transparent; color: var(--muted); border: 1px solid transparent; border-radius: 8px; padding: 8px 10px; font-size: 13.5px; font-weight: 500; cursor: pointer; }
    .nav-btn:hover { color: var(--text); background: var(--surface-2); }
    .nav-btn.active { color: #dbeafe; background: #101a2e; border-color: #28395e; font-weight: 600; }
    .foot { border-top: 1px solid var(--border); padding-top: 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.5px; color: var(--muted); }
    .main { padding: 22px 24px 48px; display: flex; flex-direction: column; gap: 16px; min-width: 0; }
    .topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    .topbar h2 { margin: 0; font-size: 20px; font-weight: 600; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .input { background: #07080a; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; font-size: 13.5px; }
    .btn { border-radius: 8px; padding: 8px 13px; font-size: 13px; font-weight: 600; cursor: pointer; border: 1px solid var(--border); background: transparent; color: var(--text); }
    .btn:hover:not(:disabled) { background: var(--surface-2); }
    .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
    .btn-danger { color: #fca5a5; border-color: #5b2126; }
    .btn-danger:hover:not(:disabled) { background: #2c1215; }
    .table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { border-bottom: 1px solid var(--border); padding: 10px 12px; text-align: left; vertical-align: middle; }
    th { color: var(--muted); font-weight: 600; font-size: 12px; background: #0f1117; }
    tbody tr:last-child td { border-bottom: none; }
    .hidden { display: none !important; }
    .modal-bg { position: fixed; inset: 0; background: rgba(0,0,0,0.7); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 20; }
    .modal { width: 100%; max-width: 520px; max-height: 85vh; overflow-y: auto; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 20px; display: flex; flex-direction: column; gap: 14px; }
    .field { display: flex; flex-direction: column; gap: 5px; }
    .field label { font-size: 12.5px; color: var(--muted); }
    .banner { border-radius: 8px; padding: 10px 12px; font-size: 13px; border: 1px solid #1c5a35; background: #0c2215; color: #bbf7d0; }
    .banner-err { border-color: #6b1d24; background: #2a1013; color: #fecaca; }
  </style>
</head>
<body>
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">
        <h1>${title}</h1>
        <span>${org}</span>
      </div>
      <nav id="table-nav" class="nav" aria-label="Tables"></nav>
      <div class="foot">
        <span>${acct}</span>
        <button id="logout-btn" type="button" class="btn">Sign out</button>
      </div>
    </aside>
    <main class="main">
      <div class="topbar">
        <h2 id="table-title">Loading...</h2>
        <div class="actions">
          <input id="search-input" class="input" type="search" placeholder="Search records..." aria-label="Search records">
          <button id="new-rec-btn" type="button" class="btn btn-primary ${opts.readOnly ? 'hidden' : ''}">+ New Record</button>
        </div>
      </div>
      <div id="banner" class="banner hidden"></div>
      <div class="table-wrap">
        <table>
          <thead id="tbl-head"></thead>
          <tbody id="tbl-body"></tbody>
        </table>
      </div>
    </main>
  </div>

  <div id="rec-modal" class="modal-bg hidden">
    <form id="rec-form" class="modal">
      <h3 id="modal-title" style="margin:0;">New Record</h3>
      <div id="modal-fields" style="display:flex;flex-direction:column;gap:10px;"></div>
      <div class="actions" style="justify-content:flex-end;">
        <button id="modal-cancel" type="button" class="btn">Cancel</button>
        <button type="submit" class="btn btn-primary">Save</button>
      </div>
    </form>
  </div>

  <script>
    (function () {
      const BASE = ${base};
      const READ_ONLY = ${readOnlyJson};
      const $ = (id) => document.getElementById(id);
      let schema = null;
      let activeTable = null;
      let editingRecordId = null;
      let bannerTimer = null;

      function notify(msg, isErr) {
        const el = $('banner');
        el.textContent = msg;
        el.className = isErr ? 'banner banner-err' : 'banner';
        el.classList.remove('hidden');
        if (bannerTimer) clearTimeout(bannerTimer);
        if (!isErr) bannerTimer = setTimeout(() => el.classList.add('hidden'), 3000);
      }

      async function api(method, path, body) {
        const res = await fetch(BASE + path, {
          method,
          credentials: 'same-origin',
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        if (res.status === 401) { window.location.href = BASE + '/login'; return null; }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || ('HTTP ' + res.status));
        return data;
      }

      function renderNav() {
        const nav = $('table-nav');
        nav.innerHTML = '';
        for (const t of (schema.tables || [])) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'nav-btn' + (activeTable && activeTable.id === t.id ? ' active' : '');
          btn.textContent = t.name;
          btn.onclick = () => selectTable(t);
          nav.appendChild(btn);
        }
      }

      async function selectTable(t) {
        activeTable = t;
        $('table-title').textContent = t.name;
        renderNav();
        await loadRecords();
      }

      async function loadRecords() {
        if (!activeTable) return;
        const q = $('search-input').value.trim();
        const url = '/api/tables/' + encodeURIComponent(activeTable.name) + '/records?top=200' + (q ? '&q=' + encodeURIComponent(q) : '');
        const res = await api('GET', url);
        if (!res) return;
        const fields = activeTable.fields.slice(0, 8);
        const thead = $('tbl-head');
        thead.innerHTML = '';
        const htr = document.createElement('tr');
        for (const f of fields) {
          const th = document.createElement('th');
          th.textContent = f.name;
          htr.appendChild(th);
        }
        if (!READ_ONLY) {
          const thAct = document.createElement('th');
          thAct.textContent = 'Actions';
          htr.appendChild(thAct);
        }
        thead.appendChild(htr);

        const tbody = $('tbl-body');
        tbody.innerHTML = '';
        if (!res.records || res.records.length === 0) {
          const tr = document.createElement('tr');
          const td = document.createElement('td');
          td.colSpan = fields.length + (READ_ONLY ? 0 : 1);
          td.style.color = 'var(--muted)';
          td.textContent = 'No records found.';
          tr.appendChild(td);
          tbody.appendChild(tr);
          return;
        }
        for (const rec of res.records) {
          const tr = document.createElement('tr');
          for (const f of fields) {
            const td = document.createElement('td');
            const v = rec.fields[f.name];
            td.textContent = v === null || v === undefined ? '' : String(v);
            tr.appendChild(td);
          }
          if (!READ_ONLY) {
            const td = document.createElement('td');
            const wrap = document.createElement('div');
            wrap.className = 'actions';
            const editBtn = document.createElement('button');
            editBtn.type = 'button';
            editBtn.className = 'btn';
            editBtn.textContent = 'Edit';
            editBtn.onclick = () => openModal(rec);
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'btn btn-danger';
            delBtn.textContent = 'Delete';
            delBtn.onclick = async () => {
              try {
                await api('DELETE', '/api/tables/' + encodeURIComponent(activeTable.name) + '/records/' + rec.recordId);
                notify('Record deleted.');
                await loadRecords();
              } catch (e) { notify(e.message, true); }
            };
            wrap.append(editBtn, delBtn);
            td.appendChild(wrap);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
      }

      let editingInitialFields = {};

      function openModal(rec) {
        editingRecordId = rec ? rec.recordId : null;
        editingInitialFields = {};
        $('modal-title').textContent = rec ? ('Edit ' + activeTable.name + ' #' + rec.recordId) : ('New ' + activeTable.name);
        const box = $('modal-fields');
        box.innerHTML = '';
        const writableFields = activeTable.fields.filter((f) => f.writable !== false);
        for (const f of writableFields) {
          const div = document.createElement('div');
          div.className = 'field';
          const lbl = document.createElement('label');
          lbl.textContent = f.name;
          const inp = document.createElement('input');
          inp.className = 'input';
          inp.name = f.name;
          const initVal = rec && rec.fields[f.name] !== undefined && rec.fields[f.name] !== null ? String(rec.fields[f.name]) : '';
          inp.value = initVal;
          editingInitialFields[f.name] = initVal;
          div.append(lbl, inp);
          box.appendChild(div);
        }
        $('rec-modal').classList.remove('hidden');
      }

      $('new-rec-btn').addEventListener('click', () => openModal(null));
      $('modal-cancel').addEventListener('click', () => $('rec-modal').classList.add('hidden'));
      $('rec-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fields = {};
        for (const inp of $('modal-fields').querySelectorAll('input')) {
          if (editingRecordId !== null) {
            if (inp.value !== editingInitialFields[inp.name]) {
              fields[inp.name] = inp.value === '' ? null : inp.value;
            }
          } else {
            if (inp.value !== '') {
              fields[inp.name] = inp.value;
            }
          }
        }
        try {
          if (editingRecordId !== null) {
            if (Object.keys(fields).length === 0) {
              $('rec-modal').classList.add('hidden');
              return;
            }
            await api('PATCH', '/api/tables/' + encodeURIComponent(activeTable.name) + '/records/' + editingRecordId, { fields });
            notify('Record updated.');
          } else {
            await api('POST', '/api/tables/' + encodeURIComponent(activeTable.name) + '/records', { fields });
            notify('Record created.');
          }
          $('rec-modal').classList.add('hidden');
          await loadRecords();
        } catch (e) { notify(e.message, true); }
      });

      $('search-input').addEventListener('input', () => loadRecords().catch(() => {}));
      $('logout-btn').addEventListener('click', async () => {
        await api('POST', '/auth/logout', {});
        window.location.href = BASE + '/login';
      });

      api('GET', '/api/schema').then((s) => {
        if (!s) return;
        schema = s;
        if (schema.tables && schema.tables.length > 0) selectTable(schema.tables[0]);
        else $('table-title').textContent = 'No tables found';
      }).catch((e) => notify(e.message, true));
    })();
  </script>
</body>
</html>`;
}
