// Per-user isolated .fmp12 hosting and EAR lifecycle routes (/api/portal/v1/hosted-files/*).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { FmpDatabase, fileSource } from '../../vendor/fmp12-reader/src/index.ts';
import { ClientError, invalid, notFound } from '../client-api/errors.ts';
import { readJson } from '../client-api/router.ts';
import { inspectFmp12Header, verifyEarKey } from '../native/ear.ts';
import type { AdminDatabaseStatus, Host } from '../native/host.ts';
import { syncDirectory } from '../native/recover.ts';
import type { Logs } from '../server/logs.ts';
import { toPublicHostedFile, type HostedFileRecord, type PortalStore, type PortalUser, type PublicHostedFile } from './store.ts';
import type { HostedExtension } from '../extensions/hosted-plugin.ts';
import { customWebAppDir, hasCustomWebAppBundle } from './hosted-app.ts';

const MAX_UPLOAD_BYTES = 256 * 1024 * 1024; // 256 MiB
const MAX_JSON_BODY = 32_768;
const MAX_WEB_APP_JSON_BYTES = 5 * 1024 * 1024; // 5 MiB

function enrichHostedFile(
  rec: HostedFileRecord,
  live: AdminDatabaseStatus | undefined,
  user: PortalUser,
  store: PortalStore,
  hostingRoot: string,
): PublicHostedFile {
  const pub = toPublicHostedFile(rec, live);
  const orgSlug = user.orgSlug || store.ensureUserOrgSlug(user.id);
  return {
    ...pub,
    appUrl: `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(rec.dbName)}/login`,
    hasCustomWebApp: hasCustomWebAppBundle(hostingRoot, user.id, rec.id),
  };
}

export interface HostedFilesDeps {
  host: Host;
  hostingRoot: string;
  store: PortalStore;
  logs: Logs;
  hostedExtension?: HostedExtension;
}

type SendJsonFn = (code: number, body: unknown, extraHeaders?: Record<string, string | string[]>) => void;

function sanitizeDisplayName(raw: string | null | undefined, fallback: string): string {
  const base = String(raw ?? '')
    .trim()
    .replace(/\.fmp12$/i, '')
    .replace(/[^A-Za-z0-9._ -]+/g, '_')
    .replace(/^[\s.$]+/, '')
    .trim()
    .slice(0, 72);
  return base || fallback;
}

function allocateUniqueDbName(displayName: string, host: Host, store: PortalStore): string {
  const existing = new Set<string>();
  for (const db of host.adminStatus()) existing.add(db.name.toLowerCase());
  for (const hf of store.listAllHostedFiles()) existing.add(hf.dbName.toLowerCase());
  const cleanBase = displayName.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[.$]+/, '').slice(0, 64) || 'Database';
  if (!existing.has(cleanBase.toLowerCase())) return cleanBase;
  for (let i = 0; i < 16; i++) {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 6);
    const candidate = `${cleanBase.slice(0, 56)}-${suffix}`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return `db-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function userHostingDir(hostingRoot: string, userId: string): string {
  if (!/^usr_[a-f0-9]+$/i.test(userId)) {
    throw new ClientError(400, 'invalid-user', 'Invalid user identifier');
  }
  return join(hostingRoot, 'hosted', userId);
}

function readHeaderBytes(filePath: string): Buffer {
  const fd = openSync(filePath, constants.O_RDONLY);
  try {
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

async function streamUploadToTemp(req: IncomingMessage, dir: string): Promise<{ tmpPath: string; sizeBytes: number }> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.upload-${randomUUID().replace(/-/g, '')}.tmp`);
  let total = 0;
  let aborted = false;
  const ws = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });

  return new Promise((resolve, reject) => {
    const cleanup = (err: Error) => {
      if (aborted) return;
      aborted = true;
      ws.destroy();
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_UPLOAD_BYTES) {
        req.pause();
        cleanup(new ClientError(413, 'payload-too-large', `Upload exceeds ${MAX_UPLOAD_BYTES} byte limit`));
        return;
      }
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => {
          if (!aborted) req.resume();
        });
      }
    });

    req.on('error', (err) => cleanup(err));
    ws.on('error', (err) => cleanup(err));
    req.on('end', () => {
      if (aborted) return;
      ws.end(() => {
        if (aborted) return;
        try {
          const fd = openSync(tmpPath, constants.O_RDONLY);
          try { fsyncSync(fd); } finally { closeSync(fd); }
          chmodSync(tmpPath, 0o600);
          resolve({ tmpPath, sizeBytes: total });
        } catch (err) {
          cleanup(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  });
}

function statusMap(host: Host): Map<string, AdminDatabaseStatus> {
  const map = new Map<string, AdminDatabaseStatus>();
  for (const s of host.adminStatus()) {
    map.set(s.name.toLowerCase(), s);
  }
  return map;
}

/**
 * Restore all persisted user-hosted .fmp12 files on server startup.
 * Automatically unlocks and serves EAR files that have a persisted encrypted EAR key and desiredServing === true.
 */
export async function restorePersistedHostedFiles(
  host: Host,
  hostingRoot: string,
  store: PortalStore,
  logs: Logs,
): Promise<void> {
  const all = store.listAllHostedFiles();
  for (const rec of all) {
    const fullPath = join(hostingRoot, ...rec.relPath.split('/'));
    if (!existsSync(fullPath)) {
      logs.event('portal.hosted.restore-missing', { fileId: rec.id, dbName: rec.dbName });
      continue;
    }
    try {
      const existing = host.adminStatus().find((d) => d.name.toLowerCase() === rec.dbName.toLowerCase());
      if (!existing) {
        await host.addDatabase(
          {
            name: rec.dbName,
            file: rec.relPath,
            readOnly: rec.readOnly,
            closed: true,
          },
          { open: false, managedExternally: true },
        );
      } else {
        // Reconcile any pre-existing config.json duplicate so PortalStore is the sole persisted owner.
        host.markManagedExternally(rec.dbName, true);
        if (existing.isOpen && !rec.desiredServing) {
          await host.closeDatabase(rec.dbName);
        }
        if (existing.readOnly !== rec.readOnly) {
          await host.setDatabaseReadOnly(rec.dbName, rec.readOnly);
        }
      }
      const earKey = rec.encrypted ? store.getHostedFileEarKeyInternal(rec) : undefined;
      if (rec.encrypted) {
        await host.setDatabaseEarKey(rec.dbName, earKey, { encrypted: true, hint: rec.earHint });
      }
      if (rec.desiredServing && (!rec.encrypted || earKey !== undefined)) {
        await host.openDatabase(rec.dbName);
        logs.event('portal.hosted.restored', { fileId: rec.id, dbName: rec.dbName, encrypted: rec.encrypted, opened: true });
      } else {
        logs.event('portal.hosted.restored', { fileId: rec.id, dbName: rec.dbName, encrypted: rec.encrypted, opened: false });
      }
    } catch (err) {
      logs.event('portal.hosted.restore-failed', {
        fileId: rec.id,
        dbName: rec.dbName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export async function enforceQuotaAfterDowngrade(
  host: Host,
  store: PortalStore,
  userId: string,
  logs: Logs,
): Promise<number> {
  const quota = store.getHostedFileQuota(userId);
  const live = statusMap(host);
  const userFiles = store.listHostedFiles(userId);
  const serving = userFiles.filter((f) => live.get(f.dbName.toLowerCase())?.isOpen === true);
  if (serving.length <= quota.totalFileLimit) return 0;
  // Never delete customer .fmp12 files on downgrade; stop excess newest files while keeping Download/Delete available.
  const toStop = serving.slice(0, serving.length - quota.totalFileLimit);
  let stopped = 0;
  for (const f of toStop) {
    try {
      await host.closeDatabase(f.dbName);
      store.updateHostedFile(userId, f.id, { desiredServing: false });
      stopped++;
    } catch { /* ignore */ }
  }
  if (stopped > 0) {
    logs.event('portal.hosted.quota-downgrade-stopped', { userId, stopped, limit: quota.totalFileLimit });
  }
  return stopped;
}

export async function handleHostedFilesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  user: PortalUser,
  deps: HostedFilesDeps,
  sendJson: SendJsonFn,
): Promise<boolean> {
  const path = url.pathname;
  const method = req.method ?? 'GET';
  const { host, hostingRoot, store, logs } = deps;

  // GET /api/portal/v1/hosted-files
  if (path === '/api/portal/v1/hosted-files' && method === 'GET') {
    const live = statusMap(host);
    const files = store
      .listHostedFiles(user.id)
      .map((rec) => enrichHostedFile(rec, live.get(rec.dbName.toLowerCase()), user, store, hostingRoot));
    sendJson(200, { files, quota: store.getHostedFileQuota(user.id) });
    return true;
  }

  // POST /api/portal/v1/hosted-files/upload
  if (path === '/api/portal/v1/hosted-files/upload' && method === 'POST') {
    const quota = store.getHostedFileQuota(user.id);
    if (quota.plan !== 'dev') {
      throw new ClientError(403, 'plan-required', 'Hosted .fmp12 files require Hosted Access ($100 includes up to 3 hosted files).');
    }
    if (quota.used >= quota.totalFileLimit) {
      sendJson(402, {
        code: 'hosted-file-limit-reached',
        detail: `Hosted file limit reached (${quota.used}/${quota.totalFileLimit} files). Add an extra file slot ($${quota.extraFilePriceUsd}/mo) or delete a file to upload another.`,
        quota,
      });
      return true;
    }
    const rawName = url.searchParams.get('name') ?? (typeof req.headers['x-file-name'] === 'string' ? req.headers['x-file-name'] : undefined);
    const readOnly = url.searchParams.get('readOnly') === 'true';
    const userDir = userHostingDir(hostingRoot, user.id);
    const { tmpPath, sizeBytes } = await streamUploadToTemp(req, userDir);

    let destPath: string | undefined;
    let dbName: string | undefined;
    try {
      const header = inspectFmp12Header(readHeaderBytes(tmpPath));
      if (!header.valid) {
        throw invalid(header.error ?? 'Uploaded file is not a valid .fmp12 database');
      }
      const fileId = `hf_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const displayName = sanitizeDisplayName(rawName, 'Database');
      dbName = allocateUniqueDbName(displayName, host, store);
      const relPath = `hosted/${user.id}/${fileId}.fmp12`;
      destPath = join(hostingRoot, 'hosted', user.id, `${fileId}.fmp12`);
      renameSync(tmpPath, destPath);
      syncDirectory(dirname(destPath));

      const shouldOpen = !header.encrypted;
      const status = await host.addDatabase(
        {
          name: dbName,
          file: relPath,
          readOnly,
          closed: !shouldOpen,
        },
        { open: shouldOpen, rollbackOnOpenFailure: true, managedExternally: true },
      );
      if (header.encrypted) {
        await host.setDatabaseEarKey(dbName, undefined, { encrypted: true, hint: header.hint });
      }

      const rec = store.createHostedFile({
        id: fileId,
        userId: user.id,
        dbName,
        displayName,
        relPath,
        encrypted: header.encrypted,
        ...(header.hint ? { earHint: header.hint } : {}),
        desiredServing: shouldOpen,
        readOnly,
        sizeBytes,
      });

      logs.event('portal.hosted.uploaded', {
        userId: user.id,
        fileId: rec.id,
        dbName: rec.dbName,
        encrypted: rec.encrypted,
        sizeBytes,
      });
      sendJson(201, { file: enrichHostedFile(rec, status, user, store, hostingRoot), quota: store.getHostedFileQuota(user.id) });
      return true;
    } catch (err) {
      if (destPath) {
        try { unlinkSync(destPath); } catch { /* ignore */ }
      } else {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      if (err instanceof ClientError) throw err;
      throw invalid(err instanceof Error ? err.message : 'Failed to host uploaded .fmp12 file');
    }
  }

  // Optional hosted extension subroutes: /api/portal/v1/hosted-files/:id/<prefix>/...
  if (deps.hostedExtension) {
    const prefix = deps.hostedExtension.subroutePrefix;
    const extMatch = path.match(/^\/api\/portal\/v1\/hosted-files\/(hf_[a-f0-9]+)\/([a-z0-9_-]+)\/(.+)$/);
    if (extMatch && extMatch[2] === prefix) {
      const rec = store.getHostedFile(user.id, extMatch[1]);
      if (!rec) throw notFound('Hosted file not found');
      return deps.hostedExtension.handlePortalSubroute(req, res, url, user, rec, extMatch[3], deps, sendJson);
    }
  }

  // Per-file routes: /api/portal/v1/hosted-files/:id[/action]
  const m = path.match(/^\/api\/portal\/v1\/hosted-files\/(hf_[a-f0-9]+)(?:\/(unlock|power|lock|replace|download|web-app))?$/);
  if (!m) return false;

  const fileId = m[1];
  const action = m[2];
  const rec = store.getHostedFile(user.id, fileId);
  if (!rec) throw notFound('Hosted file not found');

  const fullPath = join(hostingRoot, ...rec.relPath.split('/'));

  // POST /api/portal/v1/hosted-files/:id/unlock
  if (action === 'unlock' && method === 'POST') {
    if (!rec.encrypted) {
      throw invalid('This hosted file does not use Encryption at Rest');
    }
    const quota = store.getHostedFileQuota(user.id);
    const liveMap = statusMap(host);
    const servingCount = store.listHostedFiles(user.id).filter((f) => liveMap.get(f.dbName.toLowerCase())?.isOpen === true).length;
    if (servingCount >= quota.totalFileLimit) {
      sendJson(402, {
        code: 'hosted-file-limit-reached',
        detail: `Cannot serve more than ${quota.totalFileLimit} hosted file(s) on your current plan. Stop/delete a file or add an extra file slot ($${quota.extraFilePriceUsd}/mo).`,
        quota,
      });
      return true;
    }
    const body = (await readJson(req, MAX_JSON_BODY)) as { earKey?: unknown; key?: unknown };
    const earKey = typeof body.earKey === 'string' ? body.earKey : typeof body.key === 'string' ? body.key : '';
    if (!earKey) throw invalid('EAR encryption key is required');

    const src = fileSource(fullPath);
    let check: { ok: true } | { ok: false; message: string };
    try {
      check = verifyEarKey(src, earKey);
    } finally {
      src.close?.();
    }
    if (!check.ok) {
      logs.event('portal.hosted.ear-unlock-denied', { userId: user.id, fileId: rec.id });
      throw new ClientError(401, 'ear-invalid-key', 'Incorrect EAR encryption key for this file.');
    }

    await host.setDatabaseEarKey(rec.dbName, earKey, { encrypted: true, hint: rec.earHint });
    let live: AdminDatabaseStatus;
    try {
      live = await host.openDatabase(rec.dbName);
    } catch (err) {
      await host.setDatabaseEarKey(rec.dbName, undefined, { encrypted: true, hint: rec.earHint });
      throw new ClientError(400, 'ear-open-failed', err instanceof Error ? err.message : 'Failed to open unlocked EAR file');
    }

    store.setHostedFileEarKey(user.id, rec.id, earKey);
    const updated = store.updateHostedFile(user.id, rec.id, { desiredServing: true }) ?? rec;
    logs.event('portal.hosted.ear-unlocked', { userId: user.id, fileId: rec.id, dbName: rec.dbName });
    sendJson(200, { file: toPublicHostedFile(updated, live) });
    return true;
  }

  // POST /api/portal/v1/hosted-files/:id/power
  if (action === 'power' && method === 'POST') {
    const body = (await readJson(req, MAX_JSON_BODY)) as { action?: unknown };
    if (body.action !== 'start' && body.action !== 'stop') {
      throw invalid('action must be "start" or "stop"');
    }
    if (body.action === 'stop') {
      const live = await host.closeDatabase(rec.dbName);
      const updated = store.updateHostedFile(user.id, rec.id, { desiredServing: false }) ?? rec;
      logs.event('portal.hosted.stopped', { userId: user.id, fileId: rec.id, dbName: rec.dbName });
      sendJson(200, { file: toPublicHostedFile(updated, live) });
      return true;
    }

    // Start serving (uses persisted encrypted EAR key automatically without re-authentication!)
    const quota = store.getHostedFileQuota(user.id);
    const liveMap = statusMap(host);
    const alreadyOpen = liveMap.get(rec.dbName.toLowerCase())?.isOpen === true;
    const servingCount = store.listHostedFiles(user.id).filter((f) => liveMap.get(f.dbName.toLowerCase())?.isOpen === true).length;
    if (!alreadyOpen && servingCount >= quota.totalFileLimit) {
      sendJson(402, {
        code: 'hosted-file-limit-reached',
        detail: `Cannot serve more than ${quota.totalFileLimit} hosted file(s) on your current plan. Stop/delete a file or add an extra file slot ($${quota.extraFilePriceUsd}/mo).`,
        quota,
      });
      return true;
    }
    if (rec.encrypted) {
      const storedKey = store.getHostedFileEarKey(user.id, rec.id);
      if (storedKey === undefined) {
        throw new ClientError(409, 'ear-locked', 'Unlock this EAR-encrypted file with its encryption key before starting.');
      }
      await host.setDatabaseEarKey(rec.dbName, storedKey, { encrypted: true, hint: rec.earHint });
    }
    const live = await host.openDatabase(rec.dbName);
    const updated = store.updateHostedFile(user.id, rec.id, { desiredServing: true }) ?? rec;
    logs.event('portal.hosted.started', { userId: user.id, fileId: rec.id, dbName: rec.dbName, encrypted: rec.encrypted });
    sendJson(200, { file: toPublicHostedFile(updated, live) });
    return true;
  }

  // POST /api/portal/v1/hosted-files/:id/lock
  if (action === 'lock' && method === 'POST') {
    if (!rec.encrypted) {
      throw invalid('Only EAR-encrypted files can be locked');
    }
    const body = (await readJson(req, MAX_JSON_BODY).catch(() => ({}))) as { forgetKey?: unknown };
    const forgetKey = body.forgetKey !== false;
    const live = await host.closeDatabase(rec.dbName);
    await host.setDatabaseEarKey(rec.dbName, undefined, { encrypted: true, hint: rec.earHint });
    if (forgetKey) {
      store.setHostedFileEarKey(user.id, rec.id, undefined);
    }
    const updated = store.updateHostedFile(user.id, rec.id, { desiredServing: false }) ?? rec;
    logs.event('portal.hosted.ear-locked', { userId: user.id, fileId: rec.id, forgetKey });
    sendJson(200, { file: toPublicHostedFile(updated, live) });
    return true;
  }

  // PATCH /api/portal/v1/hosted-files/:id
  if (!action && method === 'PATCH') {
    const body = (await readJson(req, MAX_JSON_BODY)) as { readOnly?: unknown; displayName?: unknown };
    if (typeof body.readOnly !== 'boolean' && typeof body.displayName !== 'string') {
      throw invalid('Specify readOnly (boolean) and/or displayName (string)');
    }
    let live: AdminDatabaseStatus | undefined = statusMap(host).get(rec.dbName.toLowerCase());
    const patch: { readOnly?: boolean; displayName?: string } = {};
    if (typeof body.readOnly === 'boolean') {
      live = await host.setDatabaseReadOnly(rec.dbName, body.readOnly);
      patch.readOnly = body.readOnly;
    }
    if (typeof body.displayName === 'string') {
      patch.displayName = sanitizeDisplayName(body.displayName, rec.displayName);
    }
    const updated = store.updateHostedFile(user.id, rec.id, patch) ?? rec;
    sendJson(200, { file: toPublicHostedFile(updated, live) });
    return true;
  }

  // POST /api/portal/v1/hosted-files/:id/replace
  if (action === 'replace' && method === 'POST') {
    const userDir = userHostingDir(hostingRoot, user.id);
    const { tmpPath, sizeBytes } = await streamUploadToTemp(req, userDir);
    const header = inspectFmp12Header(readHeaderBytes(tmpPath));
    if (!header.valid) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      throw invalid(header.error ?? 'Replacement file is not a valid .fmp12 database');
    }
    // Validate full .fmp12 parse BEFORE swapping files (even when the hosted file is currently stopped!).
    if (!header.encrypted) {
      const src = fileSource(tmpPath);
      try {
        const db = new FmpDatabase(src);
        void db.schema;
      } catch (err) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
        throw invalid(err instanceof Error ? `Replacement .fmp12 is unreadable: ${err.message}` : 'Replacement .fmp12 is unreadable');
      } finally {
        src.close?.();
      }
    }

    const wasOpen = statusMap(host).get(rec.dbName.toLowerCase())?.isOpen === true;
    const priorKey = rec.encrypted ? store.getHostedFileEarKey(user.id, rec.id) : undefined;
    const backupPath = join(userDir, `.backup-${randomUUID().replace(/-/g, '')}.tmp`);

    if (wasOpen) {
      await host.closeDatabase(rec.dbName);
    }

    try {
      renameSync(fullPath, backupPath);
      renameSync(tmpPath, fullPath);
      syncDirectory(userDir);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      if (existsSync(backupPath) && !existsSync(fullPath)) {
        try { renameSync(backupPath, fullPath); } catch { /* ignore */ }
      }
      if (wasOpen) {
        try { await host.openDatabase(rec.dbName); } catch { /* ignore */ }
      }
      throw new ClientError(500, 'replace-failed', err instanceof Error ? err.message : 'Failed to swap hosted file');
    }

    try {
      let reusableKey: string | undefined;
      if (header.encrypted && priorKey !== undefined) {
        const src = fileSource(fullPath);
        try {
          if (verifyEarKey(src, priorKey).ok) reusableKey = priorKey;
        } finally {
          src.close?.();
        }
      }

      if (header.encrypted) {
        await host.setDatabaseEarKey(rec.dbName, reusableKey, { encrypted: true, hint: header.hint });
        if (!reusableKey) store.setHostedFileEarKey(user.id, rec.id, undefined);
      } else {
        await host.setDatabaseEarKey(rec.dbName, undefined, { encrypted: false, hint: undefined });
        store.setHostedFileEarKey(user.id, rec.id, undefined);
      }

      let live: AdminDatabaseStatus | undefined;
      const shouldOpen = wasOpen && (!header.encrypted || reusableKey !== undefined);
      if (shouldOpen) {
        live = await host.openDatabase(rec.dbName);
      } else {
        live = statusMap(host).get(rec.dbName.toLowerCase());
      }

      const updated =
        store.updateHostedFile(user.id, rec.id, {
          encrypted: header.encrypted,
          earHint: header.hint ?? null,
          desiredServing: shouldOpen,
          sizeBytes,
        }) ?? rec;

      try { unlinkSync(backupPath); } catch { /* ignore */ }
      logs.event('portal.hosted.replaced', { userId: user.id, fileId: rec.id, encrypted: header.encrypted, sizeBytes });
      sendJson(200, { file: toPublicHostedFile(updated, live) });
      return true;
    } catch (err) {
      // Roll back to backup file on failure.
      try { renameSync(backupPath, fullPath); syncDirectory(userDir); } catch { /* ignore */ }
      if (rec.encrypted) {
        await host.setDatabaseEarKey(rec.dbName, priorKey, { encrypted: true, hint: rec.earHint });
      }
      if (wasOpen) {
        try { await host.openDatabase(rec.dbName); } catch { /* ignore */ }
      }
      throw invalid(err instanceof Error ? err.message : 'Replacement .fmp12 failed verification');
    }
  }

  // GET /api/portal/v1/hosted-files/:id/download
  if (action === 'download' && method === 'GET') {
    if (!existsSync(fullPath)) throw notFound('Hosted file missing on disk');
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) throw notFound('Hosted file unavailable');
    const safeFileName = `${rec.displayName.replace(/[^A-Za-z0-9._-]+/g, '_')}.fmp12`;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(statSync(fullPath).size),
      'Content-Disposition': `attachment; filename="${safeFileName}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    await new Promise<void>((resolve, reject) => {
      const rs = createReadStream(fullPath);
      rs.on('error', reject);
      res.on('error', reject);
      res.on('finish', () => resolve());
      rs.pipe(res);
    });
    return true;
  }

  // POST /api/portal/v1/hosted-files/:id/web-app — publish custom static frontend bundle
  if (action === 'web-app' && method === 'POST') {
    const body = await readJson(req, MAX_WEB_APP_JSON_BYTES);
    const filesObj = body.files;
    if (!filesObj || typeof filesObj !== 'object' || Array.isArray(filesObj)) {
      throw invalid('files must be a JSON object mapping relative paths to UTF-8 text contents');
    }
    const entries = Object.entries(filesObj as Record<string, unknown>);
    if (entries.length === 0 || entries.length > 50) {
      throw invalid('Provide between 1 and 50 web app files');
    }
    let hasIndex = false;
    let totalBytes = 0;
    const validated: Array<{ rel: string; buf: Buffer }> = [];
    for (const [rawRel, rawContent] of entries) {
      if (typeof rawContent !== 'string') throw invalid(`File "${rawRel}" content must be a string`);
      const rel = rawRel.replace(/^\/+/, '').trim();
      if (!rel || rel.includes('..') || rel.includes('\\') || !/^[A-Za-z0-9._/-]{1,160}$/.test(rel)) {
        throw invalid(`Invalid web app file path: "${rawRel}"`);
      }
      if (rel === 'index.html') hasIndex = true;
      const buf = Buffer.from(rawContent, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > MAX_WEB_APP_JSON_BYTES) {
        throw new ClientError(413, 'payload-too-large', 'Web app bundle exceeds 5 MiB limit');
      }
      validated.push({ rel, buf });
    }
    if (!hasIndex) throw invalid('Web app bundle must include index.html');

    const appDir = customWebAppDir(hostingRoot, user.id, rec.id);
    const resolvedRoot = resolve(appDir);
    rmSync(resolvedRoot, { recursive: true, force: true });
    mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
    for (const { rel, buf } of validated) {
      const target = resolve(resolvedRoot, rel);
      if (target !== resolvedRoot && !target.startsWith(resolvedRoot + sep)) {
        throw invalid(`Unsafe web app file path: "${rel}"`);
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, buf, { mode: 0o600 });
    }
    logs.event('portal.hosted.web-app.published', { userId: user.id, fileId: rec.id, dbName: rec.dbName, fileCount: validated.length, bytes: totalBytes });
    const live = statusMap(host).get(rec.dbName.toLowerCase());
    sendJson(200, { ok: true, fileCount: validated.length, file: enrichHostedFile(rec, live, user, store, hostingRoot) });
    return true;
  }

  // DELETE /api/portal/v1/hosted-files/:id/web-app — revert to built-in customer web app
  if (action === 'web-app' && method === 'DELETE') {
    const appDir = customWebAppDir(hostingRoot, user.id, rec.id);
    rmSync(appDir, { recursive: true, force: true });
    logs.event('portal.hosted.web-app.removed', { userId: user.id, fileId: rec.id, dbName: rec.dbName });
    const live = statusMap(host).get(rec.dbName.toLowerCase());
    sendJson(200, { ok: true, file: enrichHostedFile(rec, live, user, store, hostingRoot) });
    return true;
  }

  // DELETE /api/portal/v1/hosted-files/:id
  if (!action && method === 'DELETE') {
    const existing = statusMap(host).get(rec.dbName.toLowerCase());
    if (existing) {
      await host.removeDatabase(rec.dbName, { force: true, keepFile: false });
    } else if (existsSync(fullPath)) {
      try { unlinkSync(fullPath); } catch { /* ignore */ }
    }
    try { rmSync(customWebAppDir(hostingRoot, user.id, rec.id), { recursive: true, force: true }); } catch { /* ignore */ }
    store.deleteHostedFile(user.id, rec.id);
    logs.event('portal.hosted.deleted', { userId: user.id, fileId: rec.id, dbName: rec.dbName });
    sendJson(200, { ok: true, id: rec.id, quota: store.getHostedFileQuota(user.id) });
    return true;
  }

  return false;
}
