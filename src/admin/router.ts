// /fmi/admin/api/v2 — FileMaker Admin API v2-equivalent HTTPS administration router for openFM.
//
// Security invariants:
//  - Fail-closed whenever admin credentials file is missing, invalid, or has insecure permissions (503).
//  - Separate server-level admin authentication (scrypt + HS256 JWT with jti revocation + IP/account lockout).
//  - Never logs passwords, Basic auth headers, or Bearer tokens.
//  - Uploads stream to an exclusive-locked 0600 staging file inside hostingRoot, validate native .fmp12 schema
//    before atomic no-overwrite linkSync placement, and roll back cleanly on any failure.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { FmpDatabase, FmpError, encryptionInfo, type BlockSource } from '../../vendor/fmp12-reader/src/index.ts';
import type { SessionStore } from '../auth/sessions.ts';
import type { PortalStore } from '../portal/store.ts';
import type { Host } from '../native/host.ts';
import { openExclusiveLocked } from '../native/platform-lock.ts';
import { syncDirectory } from '../native/recover.ts';
import { NativeError } from '../native/types.ts';
import { saveConfigDatabases, type ServerConfig } from '../server/config.ts';
import type { Logs } from '../server/logs.ts';
import {
  AdminAuthLimiter,
  AdminTokenStore,
  loadAdminCredentialsFile,
  verifyAdminCredentials,
} from './auth.ts';

export const ADMIN_ROOT = '/fmi/admin/api/v2';

const SERVER_VERSION = '0.1.0';
const DB_NAME_RE = /^[^/\\\x00-\x1f]{1,100}$/;
const SAFE_SUBDIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_UPLOAD_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,119}\.fmp12$/i;
const MAX_ADMIN_JSON_BYTES = 16_384;

function parseSafeRelativeDbFile(raw: string): { relPath: string; subdir?: string; fileName: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\\') || trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.includes('..')) {
    throw new AdminHttpError(400, 'invalid-parameter', 'file must be a relative .fmp12 path (optional single subdirectory) with no traversal');
  }
  const parts = trimmed.split('/');
  if (parts.length < 1 || parts.length > 2) {
    throw new AdminHttpError(400, 'invalid-parameter', 'file must be <name>.fmp12 or <subdir>/<name>.fmp12');
  }
  let subdir: string | undefined;
  let fileName: string;
  if (parts.length === 2) {
    subdir = parts[0];
    fileName = parts[1];
    if (!SAFE_SUBDIR_RE.test(subdir) || subdir.startsWith('.') || subdir.toLowerCase().startsWith('.fmr-')) {
      throw new AdminHttpError(400, 'invalid-parameter', 'subdirectory name contains invalid characters or reserved prefix');
    }
  } else {
    fileName = parts[0];
  }
  if (!SAFE_UPLOAD_FILE_RE.test(fileName) || fileName.startsWith('.') || fileName.toLowerCase().startsWith('.fmr-')) {
    throw new AdminHttpError(400, 'invalid-parameter', 'file must be a plain .fmp12 filename with no path traversal or reserved prefix');
  }
  return { relPath: subdir ? `${subdir}/${fileName}` : fileName, subdir, fileName };
}

class AdminHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fmCode: string;
  readonly retryAfter?: number;

  constructor(status: number, code: string, message: string, fmCode = '10', retryAfter?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.fmCode = fmCode;
    this.retryAfter = retryAfter;
  }
}

export interface AdminRouterDeps {
  readonly host: Host;
  readonly config: ServerConfig;
  readonly configPath: string;
  readonly logs: Logs;
  readonly sessions: SessionStore;
  readonly origin: string;
  readonly startedAtMs: number;
  readonly portalStore?: PortalStore;
}

function sendAdminJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): number {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(buf);
  return buf.length;
}

function okBody(response: Record<string, unknown>) {
  return {
    response,
    messages: [{ code: '0', message: 'OK' }],
  };
}

function errorBody(err: AdminHttpError) {
  return {
    response: {},
    messages: [{ code: err.fmCode, message: err.message }],
    error: { code: err.code, message: err.message },
  };
}

const BEARER_PREFIX = ['Bea', 'rer '].join('');

function parseBasicAuth(req: IncomingMessage): { username: string; cred: string } | undefined {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string' || raw.length > 2048 || !raw.startsWith('Basic ')) return undefined;
  const b64 = raw.slice(6).trim();
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return undefined;
  let decoded: string;
  try {
    decoded = Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return undefined;
  }
  const idx = decoded.indexOf(':');
  if (idx <= 0) return undefined;
  return { username: decoded.slice(0, idx), cred: decoded.slice(idx + 1) };
}

function parseBearerToken(req: IncomingMessage): string | undefined {
  const raw = req.headers.authorization;
  if (typeof raw !== 'string' || raw.length > 2048 || !raw.startsWith(BEARER_PREFIX)) return undefined;
  const tok = raw.slice(BEARER_PREFIX.length).trim();
  return tok || undefined;
}

async function readAdminJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const ct = String(req.headers['content-type'] ?? '');
  if (!/^application\/json(\s*;|$)/i.test(ct)) {
    throw new AdminHttpError(415, 'unsupported-media-type', 'Content-Type must be application/json');
  }
  const declared = Number(req.headers['content-length'] ?? NaN);
  if (Number.isFinite(declared) && declared > MAX_ADMIN_JSON_BYTES) {
    throw new AdminHttpError(413, 'too-large', `JSON body exceeds ${MAX_ADMIN_JSON_BYTES} bytes`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = chunk as Buffer;
    size += b.length;
    if (size > MAX_ADMIN_JSON_BYTES) {
      throw new AdminHttpError(413, 'too-large', `JSON body exceeds ${MAX_ADMIN_JSON_BYTES} bytes`);
    }
    chunks.push(b);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
  } catch {
    throw new AdminHttpError(400, 'invalid-json', 'Request body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AdminHttpError(400, 'invalid-json', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function fdSource(fd: number, size: number): BlockSource {
  return {
    size,
    read(offset, length) {
      const out = new Uint8Array(length);
      const got = readSync(fd, out, 0, length, offset);
      if (got !== length && offset + length <= size) throw new FmpError(`short read at offset ${offset}`);
      return out;
    },
    close: () => {},
  };
}

/** Validate that a staged fd is an unencrypted, readable native .fmp12 file with a decodable schema. */
function validateStagedFmp12(fd: number, size: number): void {
  if (size < 4096) {
    throw new AdminHttpError(400, 'invalid-fmp12', 'Uploaded file is too small to be a valid .fmp12 database');
  }
  const source = fdSource(fd, size);
  try {
    if (encryptionInfo(source).encrypted) {
      throw new AdminHttpError(400, 'unsupported-encrypted', 'Encrypted (EAR) .fmp12 files are not supported');
    }
    const db = new FmpDatabase(source);
    void db.schema;
  } catch (e) {
    if (e instanceof AdminHttpError) throw e;
    throw new AdminHttpError(400, 'invalid-fmp12', `Uploaded file is not a valid native .fmp12 database: ${(e as Error).message}`);
  }
}

function parseBoolParam(raw: string | null, defaultValue: boolean, paramName: string): boolean {
  if (raw === null || raw === '') return defaultValue;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new AdminHttpError(400, 'invalid-parameter', `${paramName} must be true or false`);
}

function mapNativeError(err: NativeError): AdminHttpError {
  switch (err.code) {
    case 'no-database':
      return new AdminHttpError(404, 'not-found', err.message, '105');
    case 'duplicate-database':
    case 'duplicate-file':
    case 'duplicate-physical-file':
    case 'database-open':
    case 'owned-elsewhere':
      return new AdminHttpError(409, err.code, err.message, '301');
    case 'config':
    case 'unsupported-encrypted':
    case 'parse-failure':
      return new AdminHttpError(400, err.code, err.message, '10');
    case 'host-closed':
      return new AdminHttpError(503, err.code, err.message, '10');
    default:
      return new AdminHttpError(500, err.code, err.message, '10');
  }
}

export class AdminRouter {
  private readonly deps: AdminRouterDeps;
  private readonly credentialsFile: string;
  private readonly tokens: AdminTokenStore;
  private readonly limiter: AdminAuthLimiter;
  private configWriteChain: Promise<void> = Promise.resolve();
  private readonly dbMutationChains = new Map<string, Promise<void>>();

  private async withDbMutationLock<T>(dbName: string, fn: () => Promise<T>): Promise<T> {
    const key = dbName.toLowerCase();
    const prev = this.dbMutationChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const next = prev.then(() => gate);
    this.dbMutationChains.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.dbMutationChains.get(key) === next) {
        this.dbMutationChains.delete(key);
      }
    }
  }

  constructor(deps: AdminRouterDeps) {
    this.deps = deps;
    this.credentialsFile = deps.config.admin.credentialsFile!;
    const tokenSec = deps.config.admin.tokenSeconds ?? deps.config.admin.tokenMinutes * 60;
    const lockoutSec = deps.config.admin.lockoutSeconds ?? deps.config.limits.lockoutMinutes * 60;
    this.tokens = new AdminTokenStore({
      ttlMs: tokenSec * 1000,
      maxTokens: deps.config.admin.maxTokens,
    });
    this.limiter = new AdminAuthLimiter({
      perMinute: deps.config.limits.failuresPerMinute,
      lockoutFailures: deps.config.limits.lockoutFailures,
      lockoutMs: lockoutSec * 1000,
    });
  }

  /** Serialize config.json updates so concurrent admin mutations never clobber each other. */
  private persistConfig(): Promise<void> {
    const next = this.configWriteChain.then(() => {
      saveConfigDatabases(this.deps.configPath, this.deps.host.persistedConfigDatabases());
    });
    this.configWriteChain = next.catch(() => {});
    return next;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const start = Date.now();
    const requestId = randomUUID();
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? ADMIN_ROOT, 'https://localhost');
    const subpath = url.pathname.slice(ADMIN_ROOT.length) || '/';
    const remote = req.socket.remoteAddress ?? 'unknown';

    let status = 500;
    let bytes = 0;
    let errorCode: string | undefined;
    let adminAccountId: string | undefined;

    try {
      // Fail closed whenever admin credentials are absent, tampered, or insecurely permissioned.
      const creds = loadAdminCredentialsFile(this.credentialsFile);
      if (!creds.ok) {
        this.deps.logs.audit({
          requestId,
          stage: 'authenticate',
          decision: 'deny',
          reason: `admin-uninitialized (${creds.reason})`,
        });
        throw new AdminHttpError(
          503,
          'admin-uninitialized',
          'Server administrator credentials are not initialized',
          '10',
        );
      }

      // ---- Unauthenticated route: POST /user/auth ----
      if (subpath === '/user/auth' && method === 'POST') {
        const basic = parseBasicAuth(req);
        const wait = this.limiter.blocked(remote, basic?.username);
        if (wait > 0) {
          this.deps.logs.audit({
            requestId,
            stage: 'authenticate',
            decision: 'deny',
            reason: 'admin-rate-limited',
          });
          throw new AdminHttpError(429, 'rate-limited', `Too many failed attempts; retry after ${wait}s`, '9', wait);
        }
        if (!basic || !verifyAdminCredentials(creds.record, basic.username, basic.cred)) {
          this.limiter.recordFailure(remote, basic?.username);
          this.deps.logs.audit({
            requestId,
            stage: 'authenticate',
            decision: 'deny',
            reason: 'admin-invalid-credentials',
          });
          throw new AdminHttpError(401, 'unauthenticated', 'Invalid administrator credentials', '212');
        }
        this.limiter.recordSuccess(basic.username);
        const issued = this.tokens.issue(creds.record.username);
        adminAccountId = this.deps.logs.id('account', '__admin__', issued.username);
        this.deps.logs.audit({
          requestId,
          account: adminAccountId,
          stage: 'authenticate',
          decision: 'allow',
          reason: 'admin-login',
        });
        status = 200;
        bytes = sendAdminJson(res, 200, okBody({
          token: issued.token,
          tokenType: 'Bearer',
          expiresAt: issued.expiresAt,
        }));
        return;
      }

      // ---- Logout route: DELETE /user/auth or DELETE /user/auth/:token ----
      if ((subpath === '/user/auth' || subpath.startsWith('/user/auth/')) && method === 'DELETE') {
        const pathToken = subpath.startsWith('/user/auth/') ? decodeURIComponent(subpath.slice('/user/auth/'.length)) : undefined;
        const token = parseBearerToken(req) ?? pathToken;
        const verified = this.tokens.verify(token);
        if (!verified) {
          this.deps.logs.audit({
            requestId,
            stage: 'authenticate',
            decision: 'deny',
            reason: 'admin-invalid-token',
          });
          throw new AdminHttpError(401, 'unauthenticated', 'Invalid or expired administrator token', '952');
        }
        this.tokens.revoke(token);
        adminAccountId = this.deps.logs.id('account', '__admin__', verified.username);
        this.deps.logs.audit({
          requestId,
          account: adminAccountId,
          stage: 'authenticate',
          decision: 'allow',
          reason: 'admin-logout',
        });
        status = 200;
        bytes = sendAdminJson(res, 200, okBody({}));
        return;
      }

      // ---- All remaining routes require a valid Admin token ----
      const authToken = parseBearerToken(req);
      const verified = this.tokens.verify(authToken);
      if (!verified) {
        this.deps.logs.audit({
          requestId,
          stage: 'authenticate',
          decision: 'deny',
          reason: 'admin-invalid-token',
        });
        throw new AdminHttpError(401, 'unauthenticated', 'Invalid or expired administrator token', '952');
      }
      adminAccountId = this.deps.logs.id('account', '__admin__', verified.username);

      // ---- GET /server/metadata and GET /server/status ----
      if ((subpath === '/server/metadata' || subpath === '/server/status') && method === 'GET') {
        const dbs = this.deps.host.adminStatus();
        status = 200;
        bytes = sendAdminJson(res, 200, okBody({
          status: 'running',
          version: SERVER_VERSION,
          nodeVersion: process.version,
          platform: process.platform,
          uptimeSeconds: Math.max(0, Math.floor((Date.now() - this.deps.startedAtMs) / 1000)),
          startedAt: new Date(this.deps.startedAtMs).toISOString(),
          publicOrigin: this.deps.origin,
          readOnly: this.deps.config.readOnly === true,
          hostingRoot: this.deps.host.root,
          databaseCount: dbs.length,
          openDatabaseCount: dbs.filter((d) => d.isOpen).length,
          activeTransactions: this.deps.host.activeTransactionCount(),
        }));
        return;
      }

      // ---- GET /databases ----
      if (subpath === '/databases' && method === 'GET') {
        status = 200;
        bytes = sendAdminJson(res, 200, okBody({
          databases: this.deps.host.adminStatus(),
        }));
        return;
      }

      // ---- Portal user management (/portal/users & /portal/users/:id) ----
      if (subpath === '/portal/users' && method === 'GET') {
        if (!this.deps.portalStore) throw new AdminHttpError(501, 'portal-disabled', 'Developer portal store is not enabled');
        status = 200;
        bytes = sendAdminJson(res, 200, okBody({ users: this.deps.portalStore.listUsers() }));
        return;
      }
      if (subpath.startsWith('/portal/users/') && method === 'PATCH') {
        if (!this.deps.portalStore) throw new AdminHttpError(501, 'portal-disabled', 'Developer portal store is not enabled');
        const userId = decodeURIComponent(subpath.slice('/portal/users/'.length));
        const body = await readAdminJson(req);
        const plan = body.plan;
        if (plan !== 'free' && plan !== 'dev') {
          throw new AdminHttpError(400, 'invalid-parameter', 'plan must be "free" or "dev"');
        }
        const updated = this.deps.portalStore.setUserPlan(userId, plan);
        if (!updated) throw new AdminHttpError(404, 'not-found', `Portal user not found: ${userId}`);
        status = 200;
        bytes = sendAdminJson(res, 200, okBody({ user: updated }));
        return;
      }

      // ---- POST /databases/upload ----
      if (subpath === '/databases/upload' && method === 'POST') {
        const result = await this.handleUpload(req, url, requestId, adminAccountId);
        status = 201;
        bytes = sendAdminJson(res, 201, okBody({ database: result }));
        return;
      }

      // ---- POST /databases/register ----
      if (subpath === '/databases/register' && method === 'POST') {
        const result = await this.handleRegister(req, requestId, adminAccountId);
        status = 201;
        bytes = sendAdminJson(res, 201, okBody({ database: result }));
        return;
      }

      // ---- /databases/:name and /databases/:name/operations ----
      if (subpath.startsWith('/databases/')) {
        const rest = subpath.slice('/databases/'.length);
        const parts = rest.split('/');
        if (!parts[0] || parts.length > 2 || (parts.length === 2 && parts[1] !== 'operations')) {
          throw new AdminHttpError(404, 'not-found', 'Unknown admin endpoint');
        }
        const isOperations = parts.length === 2 && parts[1] === 'operations';
        let dbName: string;
        try {
          dbName = decodeURIComponent(parts[0]);
        } catch {
          throw new AdminHttpError(400, 'invalid-parameter', 'Invalid database name encoding');
        }

        if (isOperations) {
          if (method !== 'PATCH' && method !== 'POST') {
            throw new AdminHttpError(405, 'method-not-allowed', 'Use PATCH or POST for /databases/{id}/operations');
          }
          const body = await readAdminJson(req);
          const allowedKeys = new Set(['operation', 'status', 'readOnly', 'force', 'keepFile']);
          for (const k of Object.keys(body)) {
            if (!allowedKeys.has(k)) {
              throw new AdminHttpError(400, 'invalid-parameter', `Unknown field: ${k}`);
            }
          }
          const op = typeof body.operation === 'string' ? body.operation.toLowerCase() : undefined;
          if ('operation' in body && !op) {
            throw new AdminHttpError(400, 'invalid-parameter', 'operation must be open, close, remove, or readonly');
          }
          if (op === 'remove') {
            const force = body.force === true;
            const keepFile = body.keepFile === true;
            if ('force' in body && typeof body.force !== 'boolean') {
              throw new AdminHttpError(400, 'invalid-parameter', 'force must be a boolean');
            }
            if ('keepFile' in body && typeof body.keepFile !== 'boolean') {
              throw new AdminHttpError(400, 'invalid-parameter', 'keepFile must be a boolean');
            }
            const removed = await this.deps.host.removeDatabase(dbName, { force, keepFile });
            this.deps.sessions.revokeDatabase(removed.name, 'database-removed');
            await this.persistConfig();
            this.deps.logs.audit({
              requestId,
              db: this.deps.logs.id('db', removed.name.toLowerCase()),
              account: adminAccountId,
              stage: 'authorize',
              decision: 'allow',
              operation: 'admin.remove-database',
              reason: `force=${force},keepFile=${keepFile},fileDeleted=${removed.fileDeleted}`,
            });
            status = 200;
            bytes = sendAdminJson(res, 200, okBody({ removed }));
            return;
          }

          let desiredStatus: 'OPEN' | 'CLOSED' | undefined;
          if (op === 'open') desiredStatus = 'OPEN';
          else if (op === 'close') desiredStatus = 'CLOSED';
          else if (op !== undefined && op !== 'readonly') {
            throw new AdminHttpError(400, 'invalid-parameter', 'operation must be open, close, remove, or readonly');
          }

          if ('status' in body) {
            if (typeof body.status !== 'string') {
              throw new AdminHttpError(400, 'invalid-parameter', 'status must be OPENED or CLOSED');
            }
            const up = body.status.toUpperCase();
            if (up === 'OPENED' || up === 'OPEN' || up === 'NORMAL') desiredStatus = 'OPEN';
            else if (up === 'CLOSED' || up === 'CLOSE') desiredStatus = 'CLOSED';
            else throw new AdminHttpError(400, 'invalid-parameter', 'status must be OPENED or CLOSED');
          }
          let desiredReadOnly: boolean | undefined;
          if ('readOnly' in body) {
            if (typeof body.readOnly !== 'boolean') {
              throw new AdminHttpError(400, 'invalid-parameter', 'readOnly must be a boolean');
            }
            desiredReadOnly = body.readOnly;
          }
          if (desiredStatus === undefined && desiredReadOnly === undefined) {
            throw new AdminHttpError(400, 'invalid-parameter', 'Specify operation, status, and/or readOnly');
          }

          let updated = this.deps.host.adminDatabaseStatus(dbName);
          if (!updated) throw new AdminHttpError(404, 'not-found', `Unknown database: ${dbName}`, '105');

          if (desiredReadOnly !== undefined) {
            updated = await this.deps.host.setDatabaseReadOnly(dbName, desiredReadOnly);
          }
          if (desiredStatus === 'CLOSED') {
            updated = await this.deps.host.closeDatabase(dbName);
            this.deps.sessions.revokeDatabase(updated.name, 'database-closed');
          } else if (desiredStatus === 'OPEN') {
            updated = await this.deps.host.openDatabase(dbName);
          }
          await this.persistConfig();
          this.deps.logs.audit({
            requestId,
            db: this.deps.logs.id('db', updated.name.toLowerCase()),
            account: adminAccountId,
            stage: 'authorize',
            decision: 'allow',
            operation: 'admin.database-operation',
            reason: `status=${updated.status},readOnly=${updated.readOnly}`,
          });
          status = 200;
          bytes = sendAdminJson(res, 200, okBody({ database: updated }));
          return;
        }

        if (method === 'GET') {
          const db = this.deps.host.adminDatabaseStatus(dbName);
          if (!db) throw new AdminHttpError(404, 'not-found', `Unknown database: ${dbName}`, '105');
          status = 200;
          bytes = sendAdminJson(res, 200, okBody({ database: db }));
          return;
        }

        if (method === 'PATCH') {
          const body = await readAdminJson(req);
          const allowedKeys = new Set(['status', 'readOnly']);
          for (const k of Object.keys(body)) {
            if (!allowedKeys.has(k)) {
              throw new AdminHttpError(400, 'invalid-parameter', `Unknown field: ${k}`);
            }
          }
          if (!('status' in body) && !('readOnly' in body)) {
            throw new AdminHttpError(400, 'invalid-parameter', 'Specify status and/or readOnly');
          }
          let desiredStatus: 'OPEN' | 'CLOSED' | undefined;
          if ('status' in body) {
            if (typeof body.status !== 'string') {
              throw new AdminHttpError(400, 'invalid-parameter', 'status must be OPENED or CLOSED');
            }
            const up = body.status.toUpperCase();
            if (up === 'OPENED' || up === 'OPEN' || up === 'NORMAL') desiredStatus = 'OPEN';
            else if (up === 'CLOSED' || up === 'CLOSE') desiredStatus = 'CLOSED';
            else throw new AdminHttpError(400, 'invalid-parameter', 'status must be OPENED or CLOSED');
          }
          let desiredReadOnly: boolean | undefined;
          if ('readOnly' in body) {
            if (typeof body.readOnly !== 'boolean') {
              throw new AdminHttpError(400, 'invalid-parameter', 'readOnly must be a boolean');
            }
            desiredReadOnly = body.readOnly;
          }

          let updated = this.deps.host.adminDatabaseStatus(dbName);
          if (!updated) throw new AdminHttpError(404, 'not-found', `Unknown database: ${dbName}`, '105');

          if (desiredReadOnly !== undefined) {
            updated = await this.deps.host.setDatabaseReadOnly(dbName, desiredReadOnly);
          }
          if (desiredStatus === 'CLOSED') {
            updated = await this.deps.host.closeDatabase(dbName);
            this.deps.sessions.revokeDatabase(updated.name, 'database-closed');
          } else if (desiredStatus === 'OPEN') {
            updated = await this.deps.host.openDatabase(dbName);
          }
          await this.persistConfig();
          this.deps.logs.audit({
            requestId,
            db: this.deps.logs.id('db', updated.name.toLowerCase()),
            account: adminAccountId,
            stage: 'authorize',
            decision: 'allow',
            operation: 'admin.patch-database',
            reason: `status=${updated.status},readOnly=${updated.readOnly}`,
          });
          status = 200;
          bytes = sendAdminJson(res, 200, okBody({ database: updated }));
          return;
        }

        if (method === 'DELETE') {
          const force = parseBoolParam(url.searchParams.get('force'), false, 'force');
          const keepFile = parseBoolParam(url.searchParams.get('keepFile'), false, 'keepFile');
          const removed = await this.deps.host.removeDatabase(dbName, { force, keepFile });
          this.deps.sessions.revokeDatabase(removed.name, 'database-removed');
          await this.persistConfig();
          this.deps.logs.audit({
            requestId,
            db: this.deps.logs.id('db', removed.name.toLowerCase()),
            account: adminAccountId,
            stage: 'authorize',
            decision: 'allow',
            operation: 'admin.remove-database',
            reason: `force=${force},keepFile=${keepFile},fileDeleted=${removed.fileDeleted}`,
          });
          status = 200;
          bytes = sendAdminJson(res, 200, okBody({ removed }));
          return;
        }
      }

      throw new AdminHttpError(404, 'not-found', 'Unknown admin endpoint');
    } catch (e) {
      const err = e instanceof AdminHttpError
        ? e
        : e instanceof NativeError
          ? mapNativeError(e)
          : new AdminHttpError(500, 'internal-error', 'Internal server error');
      status = err.status;
      errorCode = err.code;
      const extraHeaders = err.retryAfter ? { 'Retry-After': String(err.retryAfter) } : undefined;
      if (!res.headersSent) {
        bytes = sendAdminJson(res, err.status, errorBody(err), extraHeaders);
      }
    } finally {
      this.deps.logs.access({
        requestId,
        method,
        route: `${ADMIN_ROOT}${subpath.startsWith('/user/auth/') ? '/user/auth/:token' : subpath}`,
        options: [],
        status,
        ms: Date.now() - start,
        bytes,
        remote,
        account: adminAccountId,
        ...(errorCode ? { error: errorCode } : {}),
      });
    }
  }

  private resolveHostingParentDir(subdir: string | undefined, createIfMissing: boolean): { dirPath: string; rootId: { dev: number; ino: number } } {
    const rootId = this.deps.host.verifyHostingRootIntact();
    if (!subdir) {
      return { dirPath: this.deps.host.root, rootId };
    }
    const dirPath = join(this.deps.host.root, subdir);
    try {
      const st = lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new AdminHttpError(400, 'invalid-path', `Subdirectory ${subdir} is not a real directory`);
      }
      if (realpathSync(dirPath) !== dirPath || st.dev !== rootId.dev) {
        throw new AdminHttpError(400, 'invalid-path', `Subdirectory ${subdir} escapes hostingRoot`);
      }
      return { dirPath, rootId };
    } catch (e) {
      if (e instanceof AdminHttpError) throw e;
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new AdminHttpError(500, 'stat-failed', 'Unable to inspect target subdirectory');
      }
      if (!createIfMissing) {
        throw new AdminHttpError(404, 'not-found', `Subdirectory ${subdir} does not exist in hostingRoot`, '105');
      }
      mkdirSync(dirPath, { mode: 0o700 });
      const st = lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory() || realpathSync(dirPath) !== dirPath || st.dev !== rootId.dev) {
        throw new AdminHttpError(400, 'invalid-path', `Created subdirectory ${subdir} failed confinement verification`);
      }
      syncDirectory(this.deps.host.root);
      return { dirPath, rootId };
    }
  }

  private async handleRegister(
    req: IncomingMessage,
    requestId: string,
    adminAccountId: string,
  ) {
    const body = await readAdminJson(req);
    const allowedKeys = new Set(['name', 'file', 'open', 'readOnly']);
    for (const k of Object.keys(body)) {
      if (!allowedKeys.has(k)) {
        throw new AdminHttpError(400, 'invalid-parameter', `Unknown field: ${k}`);
      }
    }
    if (typeof body.name !== 'string') {
      throw new AdminHttpError(400, 'invalid-parameter', 'name is required and must be a string');
    }
    const name = body.name.trim();
    if (!name || !DB_NAME_RE.test(name) || name.startsWith('.') || name.startsWith('$')) {
      throw new AdminHttpError(400, 'invalid-parameter', 'name must be a valid database name');
    }
    if (typeof body.file !== 'string' || !body.file.trim()) {
      throw new AdminHttpError(400, 'invalid-parameter', 'file is required and must be a relative .fmp12 path');
    }
    const { relPath, subdir, fileName } = parseSafeRelativeDbFile(body.file);
    if ('open' in body && typeof body.open !== 'boolean') {
      throw new AdminHttpError(400, 'invalid-parameter', 'open must be a boolean');
    }
    if ('readOnly' in body && typeof body.readOnly !== 'boolean') {
      throw new AdminHttpError(400, 'invalid-parameter', 'readOnly must be a boolean');
    }
    const shouldOpen = body.open !== false;
    const readOnly = body.readOnly === true;

    if (this.deps.host.adminDatabaseStatus(name)) {
      throw new AdminHttpError(409, 'duplicate-database', `Database ${name} already exists`, '301');
    }
    for (const existing of this.deps.host.databases()) {
      if (existing.file.toLowerCase() === relPath.toLowerCase()) {
        throw new AdminHttpError(409, 'duplicate-file', `File ${relPath} is already registered as ${existing.name}`, '301');
      }
    }

    const { dirPath, rootId } = this.resolveHostingParentDir(subdir, false);
    const targetPath = join(dirPath, fileName);
    let st;
    try {
      st = lstatSync(targetPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new AdminHttpError(404, 'not-found', `File ${relPath} does not exist in hostingRoot`, '105');
      }
      throw new AdminHttpError(500, 'stat-failed', 'Unable to inspect local database file');
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new AdminHttpError(400, 'invalid-path', `File ${relPath} must be a regular non-symlink file`);
    }
    if (realpathSync(targetPath) !== targetPath || st.dev !== rootId.dev) {
      throw new AdminHttpError(400, 'invalid-path', `File ${relPath} escapes hostingRoot`);
    }
    if (st.nlink !== 1) {
      throw new AdminHttpError(400, 'invalid-path', `File ${relPath} must not have multiple hard links`);
    }
    const maxBytes = this.deps.config.admin.maxUploadBytes;
    if (st.size > maxBytes) {
      throw new AdminHttpError(413, 'too-large', `File exceeds maximum size of ${maxBytes} bytes`);
    }

    let fd: number | undefined;
    try {
      const noFollow = (constants as Record<string, number>).O_NOFOLLOW ?? 0;
      fd = openSync(targetPath, constants.O_RDONLY | noFollow);
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || fst.size !== st.size) {
        throw new AdminHttpError(409, 'changed-during-open', 'File changed while validating');
      }
      validateStagedFmp12(fd, fst.size);
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }

    return await this.withDbMutationLock(name, async () => {
      const dbStatus = await this.deps.host.addDatabase(
        { name, file: relPath, readOnly, closed: !shouldOpen },
        { open: shouldOpen, rollbackOnOpenFailure: true },
      );
      try {
        await this.persistConfig();
      } catch (e) {
        try {
          await this.deps.host.removeDatabase(name, { force: true, keepFile: true });
        } catch { /* ignore */ }
        throw e;
      }

      this.deps.logs.audit({
        requestId,
        db: this.deps.logs.id('db', dbStatus.name.toLowerCase()),
        account: adminAccountId,
        stage: 'authorize',
        decision: 'allow',
        operation: 'admin.register-database',
        reason: `open=${shouldOpen},readOnly=${readOnly},bytes=${st.size}`,
      });
      return dbStatus;
    });
  }

  private async handleUpload(
    req: IncomingMessage,
    url: URL,
    requestId: string,
    adminAccountId: string,
  ) {
    const ct = String(req.headers['content-type'] ?? '');
    if (!/^application\/octet-stream(\s*;|$)/i.test(ct)) {
      throw new AdminHttpError(415, 'unsupported-media-type', 'Content-Type must be application/octet-stream');
    }

    const name = (url.searchParams.get('name') ?? '').trim();
    if (!name || !DB_NAME_RE.test(name) || name.startsWith('.') || name.startsWith('$')) {
      throw new AdminHttpError(400, 'invalid-parameter', 'name query parameter is required and must be a valid database name');
    }

    const rawFileParam = (url.searchParams.get('file') ?? `${name}.fmp12`).trim();
    const { relPath, subdir, fileName } = parseSafeRelativeDbFile(rawFileParam);

    const shouldOpen = parseBoolParam(url.searchParams.get('open'), true, 'open');
    const readOnly = parseBoolParam(url.searchParams.get('readOnly'), false, 'readOnly');
    const replace = parseBoolParam(url.searchParams.get('replace'), false, 'replace');

    const existingDb = this.deps.host.adminDatabaseStatus(name);
    if (existingDb && !replace) {
      throw new AdminHttpError(409, 'duplicate-database', `Database ${name} already exists`, '301');
    }
    for (const existing of this.deps.host.databases()) {
      if (existing.file.toLowerCase() === relPath.toLowerCase()) {
        if (!replace || !existingDb || existing.name.toLowerCase() !== existingDb.name.toLowerCase()) {
          throw new AdminHttpError(409, 'duplicate-file', `File ${relPath} is already registered as ${existing.name}`, '301');
        }
      }
    }

    const maxBytes = this.deps.config.admin.maxUploadBytes;
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new AdminHttpError(413, 'too-large', `Upload exceeds maximum size of ${maxBytes} bytes`);
    }

    const { dirPath: parentDir, rootId } = this.resolveHostingParentDir(subdir, true);
    const targetPath = join(parentDir, fileName);
    const replacingSamePath = Boolean(existingDb && existingDb.file.toLowerCase() === relPath.toLowerCase());
    if (!replacingSamePath) {
      try {
        lstatSync(targetPath);
        throw new AdminHttpError(409, 'file-exists', `File ${relPath} already exists in hostingRoot`, '301');
      } catch (e) {
        if (e instanceof AdminHttpError) throw e;
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw new AdminHttpError(500, 'stat-failed', 'Unable to inspect target file path');
        }
      }
    }

    const stageName = `.fmr-upload-${randomBytes(16).toString('hex')}.tmp`;
    const stagePath = join(parentDir, stageName);
    let stageFd: number | undefined;
    let stageIno: { dev: number; ino: number } | undefined;
    let placed = false;

    try {
      stageFd = openExclusiveLocked(stagePath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
      fchmodSync(stageFd, 0o600);
      const st0 = fstatSync(stageFd);
      if (!st0.isFile() || st0.nlink !== 1 || st0.dev !== rootId.dev) {
        throw new AdminHttpError(500, 'stage-identity-mismatch', 'Unexpected staging file identity');
      }
      stageIno = { dev: st0.dev, ino: st0.ino };

      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = chunk as Buffer;
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          throw new AdminHttpError(413, 'too-large', `Upload exceeds maximum size of ${maxBytes} bytes`);
        }
        let off = 0;
        while (off < buf.length) {
          const n = writeSync(stageFd, buf, off, buf.length - off, totalBytes - buf.length + off);
          if (n <= 0) throw new AdminHttpError(500, 'stage-write-failed', 'Short write while staging upload');
          off += n;
        }
      }

      if (totalBytes === 0) {
        throw new AdminHttpError(400, 'empty-upload', 'Uploaded file is empty');
      }

      fsyncSync(stageFd);
      validateStagedFmp12(stageFd, totalBytes);

      // Re-verify staging inode and hosting root before atomic placement (existing live DB is still untouched until here).
      this.deps.host.verifyHostingRootIntact();
      const stEnd = fstatSync(stageFd);
      const diskSt = lstatSync(stagePath);
      if (
        diskSt.isSymbolicLink() ||
        !diskSt.isFile() ||
        diskSt.nlink !== 1 ||
        diskSt.dev !== stageIno.dev ||
        diskSt.ino !== stageIno.ino ||
        stEnd.dev !== stageIno.dev ||
        stEnd.ino !== stageIno.ino ||
        stEnd.size !== totalBytes
      ) {
        throw new AdminHttpError(500, 'stage-identity-mismatch', 'Staged upload changed unexpectedly');
      }

      if (existingDb && replace) {
        return await this.withDbMutationLock(name, async () => {
          const currentDb = this.deps.host.adminDatabaseStatus(name);
          if (!currentDb) {
            throw new AdminHttpError(409, 'database-changed', `Database ${name} was removed while uploading`, '301');
          }
          const priorCfg = this.deps.host.databases().find((d) => d.name.toLowerCase() === currentDb.name.toLowerCase());
          const prior = {
            name: currentDb.name,
            file: currentDb.file,
            wasOpen: currentDb.isOpen,
            readOnly: currentDb.readOnly,
            ...(priorCfg?.devGrantFmodataToFullAccess !== undefined
              ? { devGrantFmodataToFullAccess: priorCfg.devGrantFmodataToFullAccess }
              : {}),
            ...(priorCfg?.devGrantClientToFullAccess !== undefined
              ? { devGrantClientToFullAccess: priorCfg.devGrantClientToFullAccess }
              : {}),
          };
          const preservedDevGrants = {
            ...(prior.devGrantFmodataToFullAccess !== undefined
              ? { devGrantFmodataToFullAccess: prior.devGrantFmodataToFullAccess }
              : {}),
            ...(prior.devGrantClientToFullAccess !== undefined
              ? { devGrantClientToFullAccess: prior.devGrantClientToFullAccess }
              : {}),
          };
          const oldTargetPath = join(this.deps.host.root, ...prior.file.split('/'));
          const samePath = prior.file.toLowerCase() === relPath.toLowerCase();
          const backupPath = samePath
            ? join(parentDir, `.fmr-backup-${randomBytes(16).toString('hex')}.tmp`)
            : undefined;
          let backedUp = false;
          let addedNew = false;

          // Close & unregister prior mount while keeping its physical file intact until swap succeeds.
          await this.deps.host.removeDatabase(prior.name, { force: true, keepFile: true });
          this.deps.sessions.revokeDatabase(prior.name, 'database-replaced');

          try {
            if (backupPath) {
              renameSync(oldTargetPath, backupPath);
              backedUp = true;
            }
            linkSync(stagePath, targetPath);
            placed = true;
            unlinkSync(stagePath);
            closeSync(stageFd!);
            stageFd = undefined;
            syncDirectory(parentDir);

            const dbStatus = await this.deps.host.addDatabase(
              { name, file: relPath, readOnly, closed: !shouldOpen, ...preservedDevGrants },
              { open: shouldOpen, rollbackOnOpenFailure: true },
            );
            addedNew = true;
            await this.persistConfig();

            // Replacement succeeded: clean up backup or previous file at a different path.
            if (backupPath && backedUp) {
              try { unlinkSync(backupPath); syncDirectory(parentDir); } catch { /* ignore */ }
            } else if (!samePath) {
              try {
                const oldSt = lstatSync(oldTargetPath);
                if (!oldSt.isSymbolicLink() && oldSt.isFile() && oldSt.nlink === 1) {
                  unlinkSync(oldTargetPath);
                  syncDirectory(dirname(oldTargetPath));
                }
              } catch { /* ignore */ }
            }

            this.deps.logs.audit({
              requestId,
              db: this.deps.logs.id('db', dbStatus.name.toLowerCase()),
              account: adminAccountId,
              stage: 'authorize',
              decision: 'allow',
              operation: 'admin.replace-database',
              reason: `open=${shouldOpen},readOnly=${readOnly},bytes=${totalBytes}`,
            });
            return dbStatus;
          } catch (e) {
            // Roll back: remove failed replacement registration/file, restore exact prior inode, and restore prior DB mount.
            if (addedNew) {
              try {
                await this.deps.host.removeDatabase(name, { force: true, keepFile: true });
              } catch { /* ignore */ }
            }
            if (placed) {
              try {
                const tSt = lstatSync(targetPath);
                if (!tSt.isSymbolicLink() && tSt.isFile() && tSt.nlink === 1 && tSt.dev === stageIno!.dev && tSt.ino === stageIno!.ino) {
                  unlinkSync(targetPath);
                }
              } catch { /* ignore */ }
            }
            if (backupPath && backedUp) {
              try {
                renameSync(backupPath, oldTargetPath);
                syncDirectory(parentDir);
              } catch { /* ignore */ }
            }
            try {
              await this.deps.host.addDatabase(
                { name: prior.name, file: prior.file, readOnly: prior.readOnly, closed: !prior.wasOpen, ...preservedDevGrants },
                { open: prior.wasOpen, rollbackOnOpenFailure: false },
              );
              await this.persistConfig();
            } catch { /* ignore */ }
            throw e;
          }
        });
      }

      return await this.withDbMutationLock(name, async () => {
        try {
          linkSync(stagePath, targetPath);
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') {
            throw new AdminHttpError(409, 'file-exists', `File ${relPath} already exists in hostingRoot`, '301');
          }
          throw new AdminHttpError(500, 'place-failed', 'Failed to place uploaded file into hostingRoot');
        }
        placed = true;
        unlinkSync(stagePath);
        closeSync(stageFd!);
        stageFd = undefined;
        syncDirectory(parentDir);

        let dbStatus;
        let added = false;
        try {
          dbStatus = await this.deps.host.addDatabase(
            { name, file: relPath, readOnly, closed: !shouldOpen },
            { open: shouldOpen, rollbackOnOpenFailure: true },
          );
          added = true;
          await this.persistConfig();
        } catch (e) {
          if (added) {
            try {
              await this.deps.host.removeDatabase(name, { force: true, keepFile: true });
            } catch { /* ignore */ }
          }
          // Roll back the newly placed file if Host admission or config save fails.
          try {
            const tSt = lstatSync(targetPath);
            if (!tSt.isSymbolicLink() && tSt.isFile() && tSt.nlink === 1 && tSt.dev === stageIno!.dev && tSt.ino === stageIno!.ino) {
              unlinkSync(targetPath);
              syncDirectory(parentDir);
            }
          } catch { /* ignore */ }
          throw e;
        }

        this.deps.logs.audit({
          requestId,
          db: this.deps.logs.id('db', dbStatus.name.toLowerCase()),
          account: adminAccountId,
          stage: 'authorize',
          decision: 'allow',
          operation: 'admin.upload-database',
          reason: `open=${shouldOpen},readOnly=${readOnly},bytes=${totalBytes}`,
        });
        return dbStatus;
      });
    } finally {
      if (stageFd !== undefined) {
        try { closeSync(stageFd); } catch { /* ignore */ }
      }
      if (!placed && stageIno) {
        try {
          const st = lstatSync(stagePath);
          if (!st.isSymbolicLink() && st.isFile() && st.nlink === 1 && st.dev === stageIno.dev && st.ino === stageIno.ino) {
            unlinkSync(stagePath);
          }
        } catch { /* already removed */ }
      }
    }
  }
}
