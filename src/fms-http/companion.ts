// Standalone EULA-clean FileMaker Server Companion HTTPS service & client.
// Runs on the customer's licensed FileMaker Server host alongside their own licensed
// FMDataMigration and FMDeveloperTool binaries (zero FileMaker binary redistribution).
//
// Endpoints (all require Bearer companion token, compared in constant time):
//   GET  /companion/v1/health   — liveness & tool availability check
//   POST /companion/v1/pull     — Admin API auth check + verified .fmp12 clone download
//   POST /companion/v1/promote  — framed binary upload (4B JSON meta len + meta + .fmp12)
//                                 -> 7-step atomic FMDataMigration + Admin API v2 promote
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { basename, join, resolve, sep } from 'node:path';
import { FmsHttpError } from './errors.ts';
import { parseFmsTarget, resolveAndValidateTarget } from './policy.ts';
import {
  checkFmp12Consistency,
  promoteToFms,
  sha256File,
  type PromoteToFmsResult,
} from './promote.ts';
import type { FmsHttpConfig } from './types.ts';

export const COMPANION_PROMOTE_MIME = 'application/vnd.openfm.promote+bin';
const MAX_META_BYTES = 64 * 1024;
const DEFAULT_MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const SAFE_DB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,120}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface CompanionServerOptions {
  /** Shared bearer token required on every request. */
  readonly bearerToken: string;
  /** Directory containing FileMaker Server hosted .fmp12 files (e.g. /Library/FileMaker Server/Data/Databases). */
  readonly databasesDir: string;
  /** Optional directory containing completed FMS-managed backups (e.g. /Library/FileMaker Server/Data/Backups). */
  readonly backupsDir?: string;
  /** Directory for immutable pre-deploy backups and staging files. */
  readonly stagingDir: string;
  /** FileMaker Server Admin API host (default 127.0.0.1 on the FMS host). */
  readonly fmsHost?: string;
  /** Optional Admin API base URL override (e.g. http://127.0.0.1:<port> for staging/eval mocks). */
  readonly adminApiBaseUrl?: string;
  /** Policy config for Admin API outbound requests when targeting a non-loopback FMS host. */
  readonly fmsConfig: FmsHttpConfig;
  readonly acceptUntrustedFmsTls?: boolean;
  readonly fmDataMigrationPath?: string;
  readonly fmDeveloperToolPath?: string;
  readonly maxUploadBytes?: number;
  /** TLS cert & key PEM buffers for HTTPS server creation. */
  readonly tls?: { readonly cert: Buffer; readonly key: Buffer };
}

export interface CompanionPromoteMeta {
  readonly databaseName: string;
  readonly expectedCandidateSha256: string;
  readonly adminUser: string;
  readonly adminPassword: string;
  readonly srcAccount: string;
  readonly srcPassword: string;
  readonly cloneAccount?: string;
  readonly clonePassword?: string;
  readonly srcEarKey?: string;
  readonly cloneEarKey?: string;
  readonly graceTimeSeconds?: number;
}

export interface CompanionPullRequest {
  readonly databaseName: string;
  readonly adminUser: string;
  readonly adminPassword: string;
  readonly cloneOnly?: boolean;
  readonly dbAccount?: string;
  readonly dbPassword?: string;
  readonly earKey?: string;
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function validateDatabaseName(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('databaseName is required');
  const stripped = raw.trim().replace(/\.fmp12$/i, '');
  if (!stripped || !SAFE_DB_NAME_RE.test(stripped) || stripped.includes('..') || stripped.includes('/') || stripped.includes('\\')) {
    throw new Error('Invalid databaseName');
  }
  return stripped;
}

function resolveContainedDatabaseFile(databasesDir: string, databaseName: string): string {
  const realRoot = realpathSync(databasesDir);
  const candidate = resolve(realRoot, `${databaseName}.fmp12`);
  if (!candidate.startsWith(realRoot + sep)) {
    throw new Error('Database path escapes configured databasesDir');
  }
  if (!existsSync(candidate)) {
    throw new Error(`Database file not found: ${databaseName}.fmp12`);
  }
  const st = lstatSync(candidate);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Database path must be a regular file');
  }
  const realCand = realpathSync(candidate);
  if (!realCand.startsWith(realRoot + sep)) {
    throw new Error('Database realpath escapes configured databasesDir');
  }
  return realCand;
}

/**
 * Locate the newest completed FMS-managed backup copy of `<databaseName>.fmp12` inside backupsDir.
 * Walks up to depth 4 (e.g. Backups/Daily_2026-12-17_1200/Databases/App.fmp12) without following symlinks.
 */
function findLatestBackupFile(backupsDir: string, databaseName: string): string | undefined {
  if (!existsSync(backupsDir)) return undefined;
  const realRoot = realpathSync(backupsDir);
  const wantFile = `${databaseName}.fmp12`.toLowerCase();
  let best: { path: string; mtimeMs: number } | undefined;

  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase() === wantFile) {
        const realFull = realpathSync(full);
        if (!realFull.startsWith(realRoot + sep)) continue;
        const st = statSync(realFull);
        if (!best || st.mtimeMs > best.mtimeMs) {
          best = { path: realFull, mtimeMs: st.mtimeMs };
        }
      }
    }
  };
  walk(realRoot, 0);
  return best?.path;
}

function resolveTrustedLocalAdminBaseUrl(opts: CompanionServerOptions): string | undefined {
  if (opts.adminApiBaseUrl) return opts.adminApiBaseUrl;
  const rawHost = (opts.fmsHost ?? '127.0.0.1').trim();
  const parsed = parseFmsTarget(rawHost);
  if (LOOPBACK_HOSTS.has(parsed.host.toLowerCase())) {
    const h = parsed.host.includes(':') && !parsed.host.startsWith('[') ? `[${parsed.host}]` : parsed.host;
    return `https://${h}${parsed.port === 443 ? '' : `:${parsed.port}`}`;
  }
  return undefined;
}

async function readBodyCapped(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error(`Request body exceeds limit (${maxBytes} bytes)`), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

/** Encode framed promote payload: 4-byte uint32 BE JSON meta length + UTF-8 JSON meta + raw .fmp12 bytes. */
export function encodeCompanionPromoteBody(meta: CompanionPromoteMeta, candidateBytes: Buffer): Buffer {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  if (metaBuf.length > MAX_META_BYTES) {
    throw new Error('Promote metadata exceeds maximum allowed size');
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(metaBuf.length, 0);
  return Buffer.concat([header, metaBuf, candidateBytes]);
}

export function decodeCompanionPromoteBody(body: Buffer): { meta: CompanionPromoteMeta; candidateBytes: Buffer } {
  if (body.length < 4) throw new Error('Malformed promote payload (too short)');
  const metaLen = body.readUInt32BE(0);
  if (metaLen === 0 || metaLen > MAX_META_BYTES || 4 + metaLen >= body.length) {
    throw new Error('Malformed promote payload header');
  }
  const metaRaw = body.subarray(4, 4 + metaLen).toString('utf8');
  const parsed = JSON.parse(metaRaw) as Partial<CompanionPromoteMeta>;
  const databaseName = validateDatabaseName(parsed.databaseName);
  if (typeof parsed.expectedCandidateSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(parsed.expectedCandidateSha256)) {
    throw new Error('expectedCandidateSha256 must be a 64-character hex SHA-256');
  }
  if (typeof parsed.adminUser !== 'string' || !parsed.adminUser.trim()) throw new Error('adminUser is required');
  if (typeof parsed.adminPassword !== 'string') throw new Error('adminPassword is required');
  if (typeof parsed.srcAccount !== 'string' || !parsed.srcAccount.trim()) throw new Error('srcAccount is required');
  if (typeof parsed.srcPassword !== 'string') throw new Error('srcPassword is required');
  if (parsed.graceTimeSeconds !== undefined) {
    if (!Number.isInteger(parsed.graceTimeSeconds) || parsed.graceTimeSeconds < 0 || parsed.graceTimeSeconds > 3600) {
      throw new Error('graceTimeSeconds must be an integer 0..3600');
    }
  }
  return {
    meta: {
      databaseName,
      expectedCandidateSha256: parsed.expectedCandidateSha256.toLowerCase(),
      adminUser: parsed.adminUser,
      adminPassword: parsed.adminPassword,
      srcAccount: parsed.srcAccount,
      srcPassword: parsed.srcPassword,
      ...(typeof parsed.cloneAccount === 'string' && parsed.cloneAccount ? { cloneAccount: parsed.cloneAccount } : {}),
      ...(typeof parsed.clonePassword === 'string' ? { clonePassword: parsed.clonePassword } : {}),
      ...(typeof parsed.srcEarKey === 'string' && parsed.srcEarKey ? { srcEarKey: parsed.srcEarKey } : {}),
      ...(typeof parsed.cloneEarKey === 'string' && parsed.cloneEarKey ? { cloneEarKey: parsed.cloneEarKey } : {}),
      ...(parsed.graceTimeSeconds !== undefined ? { graceTimeSeconds: parsed.graceTimeSeconds } : {}),
    },
    candidateBytes: body.subarray(4 + metaLen),
  };
}

function pinnedLookup(resolvedIp: string | undefined): LookupFunction | undefined {
  if (!resolvedIp) return undefined;
  const family = isIP(resolvedIp);
  if (family !== 4 && family !== 6) return undefined;
  return ((_host, options, cb) => {
    const fn = typeof options === 'function' ? options : cb;
    const all = typeof options === 'object' && options !== null && options.all === true;
    if (all) (fn as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address: resolvedIp, family }]);
    else (fn as (e: null, a: string, f: number) => void)(null, resolvedIp, family);
  }) as LookupFunction;
}

async function rawHttpRequest(params: {
  url: URL;
  method: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: Buffer;
  resolvedIp?: string;
  servername?: string;
  ca?: Buffer;
  acceptUntrustedTls?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const isHttps = params.url.protocol === 'https:';
  const mod = isHttps ? https : http;
  const lookup = pinnedLookup(params.resolvedIp);
  const maxResp = params.maxResponseBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string> = {
      Host: params.url.host,
      ...(params.headers ?? {}),
    };
    if (params.body !== undefined) {
      headers['Content-Length'] = String(params.body.length);
    }
    const req = mod.request(
      {
        hostname: params.url.hostname,
        port: params.url.port ? Number(params.url.port) : (isHttps ? 443 : 80),
        method: params.method,
        path: `${params.url.pathname}${params.url.search}`,
        agent: false,
        headers,
        timeout: params.timeoutMs ?? 60_000,
        ...(lookup ? { lookup } : {}),
        ...(isHttps
          ? {
              ...(params.servername ? { servername: params.servername } : { servername: '' }),
              ...(params.ca ? { ca: params.ca } : {}),
              rejectUnauthorized: !params.acceptUntrustedTls,
              minVersion: 'TLSv1.2' as const,
              maxVersion: 'TLSv1.2' as const,
            }
          : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total > maxResp) {
            req.destroy(new FmsHttpError('resource-limit', `Companion response exceeded ${maxResp} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolvePromise({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks, total),
        }));
      },
    );
    req.on('timeout', () => req.destroy(new FmsHttpError('timeout', `Request ${params.method} ${params.url.pathname} timed out`)));
    req.on('error', (err) => rejectPromise(err instanceof FmsHttpError ? err : new FmsHttpError('fms-unreachable', err.message)));
    if (params.body) req.write(params.body);
    req.end();
  });
}

async function verifyFmsAdminDatabaseAccess(
  opts: CompanionServerOptions,
  databaseName: string,
  adminUser: string,
  adminPassword: string,
): Promise<{ id: string | number; status: string }> {
  let baseUrl: URL;
  let resolvedIp: string | undefined;
  let ca: Buffer | undefined;
  let insecureAllowed = false;
  let servername: string | undefined;

  const localAdminUrl = resolveTrustedLocalAdminBaseUrl(opts);
  if (localAdminUrl) {
    baseUrl = new URL(localAdminUrl);
    if (baseUrl.protocol === 'http:' && !LOOPBACK_HOSTS.has(baseUrl.hostname)) {
      throw new Error('Plain http adminApiBaseUrl is only allowed for loopback hosts');
    }
    insecureAllowed = opts.acceptUntrustedFmsTls === true;
  } else {
    const parsed = parseFmsTarget(opts.fmsHost ?? '127.0.0.1');
    const dest = await resolveAndValidateTarget(parsed, opts.fmsConfig);
    insecureAllowed = opts.acceptUntrustedFmsTls === true && dest.entry.allowInsecureTlsOptIn === true;
    resolvedIp = dest.resolvedIp;
    ca = dest.entry.caFile ? readFileSync(dest.entry.caFile) : undefined;
    servername = isIP(dest.host) === 0 ? dest.host : undefined;
    const h = dest.host.includes(':') && !dest.host.startsWith('[') ? `[${dest.host}]` : dest.host;
    baseUrl = new URL(`https://${h}${dest.port === 443 ? '' : `:${dest.port}`}`);
  }

  const call = (method: 'GET' | 'POST' | 'DELETE', path: string, headers: Record<string, string>) =>
    rawHttpRequest({
      url: new URL(`${baseUrl.pathname.replace(/\/$/, '')}${path}`, baseUrl.origin),
      method,
      headers: { Accept: 'application/json', ...headers },
      resolvedIp,
      servername,
      ca,
      acceptUntrustedTls: insecureAllowed,
      timeoutMs: 30_000,
    });

  const basic = Buffer.from(`${adminUser}:${adminPassword}`, 'utf8').toString('base64');
  const authRes = await call('POST', '/fmi/admin/api/v2/user/auth', { Authorization: ['Basic', basic].join(' ') });
  const authJson = authRes.body.length ? JSON.parse(authRes.body.toString('utf8')) as { response?: { token?: string } } : {};
  const token = authJson.response?.token;
  if (authRes.status < 200 || authRes.status >= 300 || !token) {
    throw Object.assign(new Error(`FileMaker Admin API sign-in failed (HTTP ${authRes.status})`), { statusCode: 401 });
  }

  try {
    const listRes = await call('GET', '/fmi/admin/api/v2/databases', { Authorization: ['Bearer', token].join(' ') });
    const listJson = listRes.body.length ? JSON.parse(listRes.body.toString('utf8')) as { response?: { databases?: Array<{ id?: string | number; filename?: string; status?: string }> } } : {};
    const dbs = listJson.response?.databases ?? [];
    const want = databaseName.toLowerCase();
    const match = dbs.find((d) => String(d.filename ?? '').replace(/\.fmp12$/i, '').toLowerCase() === want);
    if (!match || match.id === undefined) {
      throw Object.assign(new Error(`Database "${databaseName}" is not listed on FileMaker Server`), { statusCode: 404 });
    }
    return { id: match.id, status: String(match.status ?? '').toUpperCase() };
  } finally {
    try {
      await call('DELETE', `/fmi/admin/api/v2/user/auth/${encodeURIComponent(token)}`, { Authorization: ['Bearer', token].join(' ') });
    } catch { /* best-effort logout */ }
  }
}

export function createCompanionHandler(opts: CompanionServerOptions): http.RequestListener {
  if (!opts.bearerToken || opts.bearerToken.length < 16) {
    throw new Error('Companion bearerToken must be at least 16 characters');
  }
  const fmdt = opts.fmDeveloperToolPath ?? '/usr/local/bin/FMDeveloperTool';
  const fmdm = opts.fmDataMigrationPath ?? '/usr/local/bin/FMDataMigration';
  const maxUpload = opts.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  mkdirSync(opts.stagingDir, { recursive: true });

  const sendJson = (res: http.ServerResponse, status: number, payload: unknown): void => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  };

  return async (req, res) => {
    try {
      const authHeader = String(req.headers.authorization ?? '');
      const m = authHeader.match(/^Bearer\s+(.+)$/i);
      if (!m || !constantTimeTokenMatch(m[1].trim(), opts.bearerToken)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }

      const url = new URL(req.url ?? '/', 'https://localhost');
      const path = url.pathname;

      if (req.method === 'GET' && path === '/companion/v1/health') {
        return sendJson(res, 200, {
          ok: true,
          hasFmDataMigration: existsSync(fmdm),
          hasFmDeveloperTool: existsSync(fmdt),
          databasesDirConfigured: existsSync(opts.databasesDir),
        });
      }

      if (req.method === 'POST' && path === '/companion/v1/pull') {
        const raw = await readBodyCapped(req, MAX_META_BYTES);
        let parsed: Partial<CompanionPullRequest>;
        try {
          parsed = JSON.parse(raw.toString('utf8')) as Partial<CompanionPullRequest>;
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Invalid JSON request body' });
        }
        let databaseName: string;
        try {
          databaseName = validateDatabaseName(parsed.databaseName);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: (err as Error).message });
        }
        if (typeof parsed.adminUser !== 'string' || !parsed.adminUser.trim() || typeof parsed.adminPassword !== 'string') {
          return sendJson(res, 400, { ok: false, error: 'adminUser and adminPassword are required' });
        }

        const dbMeta = await verifyFmsAdminDatabaseAccess(opts, databaseName, parsed.adminUser, parsed.adminPassword);

        // Flow 1 safety: never copy an open hosted FMS database directly.
        // Prefer the newest completed FMS-managed backup inside backupsDir; only read databasesDir when CLOSED.
        let sourceSnapshotPath: string | undefined;
        if (opts.backupsDir) {
          sourceSnapshotPath = findLatestBackupFile(opts.backupsDir, databaseName);
        }
        if (!sourceSnapshotPath) {
          if (dbMeta.status !== 'CLOSED') {
            return sendJson(res, 409, {
              ok: false,
              error: opts.backupsDir
                ? `No completed FMS backup found for "${databaseName}" in backupsDir while database is ${dbMeta.status}`
                : `Database "${databaseName}" is ${dbMeta.status}; configure --backups-dir for FMS-managed backups or close the database before pulling`,
            });
          }
          try {
            sourceSnapshotPath = resolveContainedDatabaseFile(opts.databasesDir, databaseName);
          } catch (err) {
            return sendJson(res, 404, { ok: false, error: (err as Error).message });
          }
        }

        const wantClone = parsed.cloneOnly !== false;
        if (wantClone && !existsSync(fmdt)) {
          return sendJson(res, 503, {
            ok: false,
            error: 'FMDeveloperTool is required for cloneOnly pull requests and was not found on this host',
          });
        }

        const runId = randomBytes(8).toString('hex');
        const tmpCopy = join(opts.stagingDir, `pull-src-${runId}.fmp12`);
        const tmpClone = join(opts.stagingDir, `pull-clone-${runId}.fmp12`);
        const tmpPlainClone = join(opts.stagingDir, `pull-plain-${runId}.fmp12`);
        try {
          copyFileSync(sourceSnapshotPath, tmpCopy);

          const earKey = typeof parsed.earKey === 'string' && parsed.earKey ? parsed.earKey : undefined;
          let outPath = tmpCopy;
          let outEarKey = earKey;
          if (wantClone) {
            const dbAcc = typeof parsed.dbAccount === 'string' && parsed.dbAccount.trim() ? parsed.dbAccount.trim() : 'Admin';
            const dbPwd = typeof parsed.dbPassword === 'string' ? parsed.dbPassword : '';
            const cloneArgs = [
              '--clone',
              tmpCopy,
              dbAcc,
              dbPwd,
              '-target_filename',
              tmpClone,
              ...(earKey ? ['-encryption_key', earKey] : []),
            ];
            try {
              execFileSync(fmdt, cloneArgs, {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: 120_000,
              });
            } catch {
              return sendJson(res, 500, { ok: false, error: 'FMDeveloperTool --clone failed' });
            }
            if (!existsSync(tmpClone)) {
              return sendJson(res, 500, { ok: false, error: 'FMDeveloperTool --clone did not produce a clone file' });
            }
            outPath = tmpClone;
            if (earKey) {
              // Strip EAR on the local development clone using Claris FMDeveloperTool so local openFM edits
              // operate on clean HBAM7; FMDataMigration restores production EAR from the live source on promote.
              try {
                execFileSync(fmdt, [
                  '--removeEncryption',
                  tmpClone,
                  dbAcc,
                  dbPwd,
                  '-target_filename',
                  tmpPlainClone,
                  '-encryption_key',
                  earKey,
                ], {
                  encoding: 'utf8',
                  stdio: ['ignore', 'pipe', 'pipe'],
                  timeout: 120_000,
                });
              } catch {
                return sendJson(res, 500, { ok: false, error: 'FMDeveloperTool --removeEncryption failed on dev clone' });
              }
              if (!existsSync(tmpPlainClone)) {
                return sendJson(res, 500, { ok: false, error: 'FMDeveloperTool --removeEncryption did not produce a clone file' });
              }
              outPath = tmpPlainClone;
              outEarKey = undefined;
            }
          }

          const check = checkFmp12Consistency(outPath, fmdt, outEarKey);
          if (check.checked && !check.ok) {
            return sendJson(res, 422, { ok: false, error: `Pulled file failed consistency check (${check.badBlocks ?? 'unknown'} bad blocks)` });
          }

          const bytes = readFileSync(outPath);
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(bytes.length),
            'Cache-Control': 'no-store',
            'X-OpenFM-Sha256': sha256,
            'X-OpenFM-Database': databaseName,
            'Content-Disposition': `attachment; filename="${basename(sourceSnapshotPath)}"`,
          });
          res.end(bytes);
          return;
        } finally {
          for (const p of [tmpCopy, tmpClone, tmpPlainClone]) {
            try { if (existsSync(p)) unlinkSync(p); } catch { /* ignore */ }
          }
        }
      }

      if (req.method === 'POST' && path === '/companion/v1/promote') {
        const raw = await readBodyCapped(req, maxUpload + MAX_META_BYTES + 4);
        let decoded: { meta: CompanionPromoteMeta; candidateBytes: Buffer };
        try {
          decoded = decodeCompanionPromoteBody(raw);
        } catch (err) {
          return sendJson(res, 400, { ok: false, rolledBack: false, failedStep: 'request', error: (err as Error).message });
        }
        const { meta, candidateBytes } = decoded;
        const actualSha = createHash('sha256').update(candidateBytes).digest('hex');
        if (actualSha !== meta.expectedCandidateSha256) {
          return sendJson(res, 400, {
            ok: false,
            rolledBack: false,
            failedStep: 'preflight',
            error: 'Candidate SHA-256 mismatch',
          });
        }

        let prodPath: string;
        try {
          prodPath = resolveContainedDatabaseFile(opts.databasesDir, meta.databaseName);
        } catch (err) {
          return sendJson(res, 404, { ok: false, rolledBack: false, failedStep: 'locate-file', error: (err as Error).message });
        }

        const runId = randomBytes(8).toString('hex');
        const candPath = join(opts.stagingDir, `cand-${runId}.fmp12`);
        try {
          writeFileSync(candPath, candidateBytes, { mode: 0o600 });
          const result: PromoteToFmsResult = await promoteToFms({
            host: opts.fmsHost ?? '127.0.0.1',
            fmsConfig: opts.fmsConfig,
            acceptUntrustedTls: opts.acceptUntrustedFmsTls,
            baseUrlOverride: resolveTrustedLocalAdminBaseUrl(opts),
            adminUser: meta.adminUser,
            adminPassword: meta.adminPassword,
            databaseName: meta.databaseName,
            productionFilePath: prodPath,
            candidateFilePath: candPath,
            expectedCandidateSha256: meta.expectedCandidateSha256,
            stagingDir: opts.stagingDir,
            srcAccount: meta.srcAccount,
            srcPassword: meta.srcPassword,
            ...(meta.cloneAccount ? { cloneAccount: meta.cloneAccount } : {}),
            ...(meta.clonePassword !== undefined ? { clonePassword: meta.clonePassword } : {}),
            ...(meta.srcEarKey ? { srcEarKey: meta.srcEarKey } : {}),
            ...(meta.cloneEarKey ? { cloneEarKey: meta.cloneEarKey } : {}),
            ...(meta.graceTimeSeconds !== undefined ? { graceTimeSeconds: meta.graceTimeSeconds } : {}),
            fmDataMigrationPath: fmdm,
            fmDeveloperToolPath: fmdt,
          });
          return sendJson(res, result.ok ? 200 : 422, result);
        } finally {
          try { if (existsSync(candPath)) unlinkSync(candPath); } catch { /* ignore */ }
        }
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const status = typeof (err as { statusCode?: unknown })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
      const message = status < 500 && err instanceof Error ? err.message : 'Internal companion error';
      return sendJson(res, status, { ok: false, error: message });
    }
  };
}

export function createCompanionServer(opts: CompanionServerOptions): https.Server {
  if (!opts.tls) throw new Error('TLS cert and key are required for createCompanionServer');
  return https.createServer(
    {
      cert: opts.tls.cert,
      key: opts.tls.key,
      minVersion: 'TLSv1.2',
    },
    createCompanionHandler(opts),
  );
}

// ---------------------------------------------------------------------------------------------
// Outbound Companion Client (SSRF-enforced via src/fms-http/policy.ts)
// ---------------------------------------------------------------------------------------------

export interface CompanionClientTarget {
  /** Companion hostname or host:port (validated via fmsHttp policy unless baseUrlOverride is set). */
  readonly host: string;
  readonly fmsConfig: FmsHttpConfig;
  readonly bearerToken: string;
  readonly acceptUntrustedTls?: boolean;
  /** Loopback override for local staging/evals (https://127.0.0.1:<port>). */
  readonly baseUrlOverride?: string;
}

async function resolveCompanionEndpoint(target: CompanionClientTarget, path: string): Promise<{
  url: URL;
  resolvedIp?: string;
  servername?: string;
  ca?: Buffer;
  acceptUntrustedTls: boolean;
}> {
  if (target.baseUrlOverride) {
    const base = new URL(target.baseUrlOverride);
    if (base.protocol === 'http:' && !LOOPBACK_HOSTS.has(base.hostname)) {
      throw new FmsHttpError('invalid-target', 'Plain http baseUrlOverride is only allowed for loopback hosts');
    }
    return {
      url: new URL(`${base.pathname.replace(/\/$/, '')}${path}`, base.origin),
      acceptUntrustedTls: target.acceptUntrustedTls === true,
    };
  }
  const parsed = parseFmsTarget(target.host);
  const dest = await resolveAndValidateTarget(parsed, target.fmsConfig);
  const insecureAllowed = target.acceptUntrustedTls === true && dest.entry.allowInsecureTlsOptIn === true;
  if (target.acceptUntrustedTls && !dest.entry.allowInsecureTlsOptIn) {
    throw new FmsHttpError('tls-untrusted', `Operator policy does not allow untrusted TLS opt-in for ${dest.host}`);
  }
  const h = dest.host.includes(':') && !dest.host.startsWith('[') ? `[${dest.host}]` : dest.host;
  return {
    url: new URL(`https://${h}${dest.port === 443 ? '' : `:${dest.port}`}${path}`),
    resolvedIp: dest.resolvedIp,
    servername: isIP(dest.host) === 0 ? dest.host : undefined,
    ca: dest.entry.caFile ? readFileSync(dest.entry.caFile) : undefined,
    acceptUntrustedTls: insecureAllowed,
  };
}

export async function callCompanionPull(
  target: CompanionClientTarget,
  request: CompanionPullRequest,
): Promise<{ bytes: Buffer; sha256: string; databaseName: string }> {
  const ep = await resolveCompanionEndpoint(target, '/companion/v1/pull');
  const body = Buffer.from(JSON.stringify(request), 'utf8');
  const res = await rawHttpRequest({
    ...ep,
    method: 'POST',
    headers: {
      Authorization: ['Bearer', target.bearerToken].join(' '),
      'Content-Type': 'application/json',
    },
    body,
    timeoutMs: 120_000,
  });
  if (res.status < 200 || res.status >= 300) {
    let detail = `Companion pull failed (HTTP ${res.status})`;
    try {
      const j = JSON.parse(res.body.toString('utf8')) as { error?: string };
      if (j.error) detail = j.error;
    } catch { /* ignore */ }
    const errCode = res.status === 401 ? 'sign-in-failed'
      : res.status === 403 ? 'permission-denied'
      : res.status === 404 ? 'file-not-found'
      : 'fms-unreachable';
    throw new FmsHttpError(errCode, detail, res.status);
  }
  const sha256 = createHash('sha256').update(res.body).digest('hex');
  const headerSha = String(res.headers['x-openfm-sha256'] ?? '').toLowerCase();
  if (headerSha && headerSha !== sha256) {
    throw new FmsHttpError('protocol-malformed', 'Pulled .fmp12 SHA-256 did not match companion header');
  }
  return {
    bytes: res.body,
    sha256,
    databaseName: String(res.headers['x-openfm-database'] ?? request.databaseName),
  };
}

export async function callCompanionPromote(
  target: CompanionClientTarget,
  params: {
    readonly candidateFilePath: string;
    readonly meta: Omit<CompanionPromoteMeta, 'expectedCandidateSha256'> & { readonly expectedCandidateSha256?: string };
  },
): Promise<PromoteToFmsResult> {
  const { sha256 } = sha256File(params.candidateFilePath);
  const expectedSha = (params.meta.expectedCandidateSha256 ?? sha256).toLowerCase();
  if (expectedSha !== sha256) {
    return { ok: false, rolledBack: false, steps: [], failedStep: 'preflight', error: 'Local candidate SHA-256 mismatch' };
  }
  const candidateBytes = readFileSync(params.candidateFilePath);
  const framed = encodeCompanionPromoteBody({ ...params.meta, expectedCandidateSha256: expectedSha }, candidateBytes);
  const ep = await resolveCompanionEndpoint(target, '/companion/v1/promote');
  const res = await rawHttpRequest({
    ...ep,
    method: 'POST',
    headers: {
      Authorization: ['Bearer', target.bearerToken].join(' '),
      'Content-Type': COMPANION_PROMOTE_MIME,
    },
    body: framed,
    timeoutMs: 360_000,
  });
  let parsed: PromoteToFmsResult | undefined;
  try {
    parsed = JSON.parse(res.body.toString('utf8')) as PromoteToFmsResult;
  } catch { /* ignore */ }
  if (parsed && typeof parsed.ok === 'boolean') {
    return parsed;
  }
  return {
    ok: false,
    rolledBack: false,
    steps: [],
    failedStep: 'companion',
    error: `Companion promote returned HTTP ${res.status}`,
  };
}
