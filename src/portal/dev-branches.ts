// Portal Dev Branch API (/api/portal/v1/dev-branches/*) — Dev on openFM, Promote to FMS.
import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { ClientError, invalid, notFound } from '../client-api/errors.ts';
import { callCompanionPromote } from '../fms-http/companion.ts';
import { FmsHttpError } from '../fms-http/errors.ts';
import { parseFmsTarget } from '../fms-http/policy.ts';
import {
  captureSchemaDigest,
  runPrePromotionGate,
  sha256File,
  type PrePromotionGateResult,
} from '../fms-http/promote.ts';
import { DEFAULT_FMS_HTTP_LIMITS, type FmsHttpConfig } from '../fms-http/types.ts';
import type { Host } from '../native/host.ts';
import type { Logs } from '../server/logs.ts';
import type { DevBranchRecord, PortalStore, PortalUser } from './store.ts';

export interface DevBranchContext {
  host: Host;
  hostingRoot: string;
  store: PortalStore;
  logs: Logs;
  fmsConfig?: FmsHttpConfig;
}

type SendJson = (status: number, body: Record<string, unknown>, extraHeaders?: Record<string, string | string[]>) => void;

async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > maxBytes) throw new ClientError(413, 'payload-too-large', 'Request body too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object expected');
    return parsed as Record<string, unknown>;
  } catch {
    throw invalid('Request body must be a JSON object');
  }
}

function evaluateBranch(ctx: DevBranchContext, user: PortalUser, branch: DevBranchRecord): {
  branch: DevBranchRecord;
  hostedFileName: string;
  gate: PrePromotionGateResult | null;
  statusReason?: string;
} {
  const hf = ctx.store.getHostedFile(user.id, branch.hostedFileId);
  if (!hf) {
    return { branch, hostedFileName: branch.branchName, gate: null, statusReason: 'Hosted .fmp12 file no longer exists' };
  }
  const filePath = join(ctx.hostingRoot, hf.relPath);
  if (!existsSync(filePath)) {
    return { branch, hostedFileName: hf.displayName, gate: null, statusReason: 'Hosted .fmp12 file missing on disk' };
  }
  let lease: ReturnType<Host['acquire']> | undefined;
  try {
    lease = ctx.host.acquire(hf.dbName);
  } catch {
    return { branch, hostedFileName: hf.displayName, gate: null, statusReason: 'Start serving the hosted file to run pre-promotion verification' };
  }
  try {
    const gate = runPrePromotionGate({
      snapshot: lease.snapshot,
      filePath,
      baseDigest: branch.baseDigest,
    });
    return { branch, hostedFileName: hf.displayName, gate };
  } finally {
    lease.release();
  }
}

export async function handleDevBranchesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  user: PortalUser,
  ctx: DevBranchContext,
  sendJson: SendJson,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  const rel = url.pathname.slice('/api/portal/v1/dev-branches'.length);
  const segs = rel.split('/').filter(Boolean);

  // GET /api/portal/v1/dev-branches
  if (segs.length === 0 && method === 'GET') {
    const branches = ctx.store.listDevBranches(user.id).map((b) => {
      const ev = evaluateBranch(ctx, user, b);
      return {
        id: b.id,
        hostedFileId: b.hostedFileId,
        branchName: b.branchName,
        hostedFileName: ev.hostedFileName,
        sourceHost: b.sourceHost,
        sourceDatabase: b.sourceDatabase,
        baseSha256: b.baseSha256,
        lastPromotedAt: b.lastPromotedAt ?? null,
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
        ready: ev.gate ? ev.gate.ready : false,
        blockers: ev.gate ? ev.gate.blockers : [ev.statusReason ?? 'File not currently serving'],
        sha256: ev.gate?.sha256 ?? null,
        sizeBytes: ev.gate?.sizeBytes ?? null,
        diff: ev.gate?.diff ?? null,
        consistencyChecked: ev.gate?.consistencyChecked ?? false,
        badBlocks: ev.gate?.badBlocks ?? null,
      };
    });
    sendJson(200, { branches });
    return true;
  }

  // POST /api/portal/v1/dev-branches
  if (segs.length === 0 && method === 'POST') {
    const body = await readJsonBody(req);
    const hostedFileId = typeof body.hostedFileId === 'string' ? body.hostedFileId.trim() : '';
    const sourceHostRaw = typeof body.sourceHost === 'string' ? body.sourceHost.trim() : '';
    const sourceDatabase = typeof body.sourceDatabase === 'string' ? body.sourceDatabase.trim().replace(/\.fmp12$/i, '') : '';
    if (!hostedFileId || !sourceHostRaw || !sourceDatabase) {
      throw invalid('hostedFileId, sourceHost, and sourceDatabase are required');
    }
    let parsedHost;
    try {
      parsedHost = parseFmsTarget(sourceHostRaw);
    } catch (e) {
      throw invalid(e instanceof Error ? e.message : 'Enter a bare hostname or host:port');
    }
    const sourceHost = parsedHost.port === 443 ? parsedHost.host : `${parsedHost.host}:${parsedHost.port}`;
    const hf = ctx.store.getHostedFile(user.id, hostedFileId);
    if (!hf) throw notFound('Hosted file not found');
    const filePath = join(ctx.hostingRoot, hf.relPath);
    if (!existsSync(filePath)) throw notFound('Hosted file is missing on disk');

    let lease: ReturnType<Host['acquire']>;
    try {
      lease = ctx.host.acquire(hf.dbName);
    } catch {
      throw new ClientError(409, 'file-not-serving', 'Start serving this hosted file before linking it as a dev branch');
    }
    let baseDigest;
    try {
      baseDigest = captureSchemaDigest(lease.snapshot.designSchema(), lease.snapshot.rootNode?.());
    } finally {
      lease.release();
    }
    const { sha256 } = sha256File(filePath);
    const branchName = typeof body.branchName === 'string' && body.branchName.trim()
      ? body.branchName.trim().slice(0, 80)
      : hf.displayName;

    const created = ctx.store.createDevBranch({
      userId: user.id,
      hostedFileId: hf.id,
      branchName,
      sourceHost,
      sourceDatabase,
      baseSha256: sha256,
      baseDigest,
    });
    ctx.logs.event('portal.dev-branch-created', { userId: user.id, branchId: created.id, sourceHost, sourceDatabase });
    sendJson(201, { branch: created });
    return true;
  }

  // GET /api/portal/v1/dev-branches/:id/preview
  if (segs.length === 2 && segs[1] === 'preview' && method === 'GET') {
    const branch = ctx.store.getDevBranch(user.id, segs[0]);
    if (!branch) throw notFound('Dev branch not found');
    const ev = evaluateBranch(ctx, user, branch);
    if (!ev.gate) {
      throw new ClientError(409, 'branch-unavailable', ev.statusReason ?? 'Hosted file is not currently serving');
    }
    sendJson(200, {
      branch: {
        id: branch.id,
        branchName: branch.branchName,
        sourceHost: branch.sourceHost,
        sourceDatabase: branch.sourceDatabase,
        baseSha256: branch.baseSha256,
      },
      gate: ev.gate,
    });
    return true;
  }

  // GET /api/portal/v1/dev-branches/:id/download (Export-Only Verified Clone Download)
  if (segs.length === 2 && segs[1] === 'download' && method === 'GET') {
    const branch = ctx.store.getDevBranch(user.id, segs[0]);
    if (!branch) throw notFound('Dev branch not found');
    const ev = evaluateBranch(ctx, user, branch);
    if (!ev.gate || !ev.gate.ready) {
      throw new ClientError(
        409,
        'promotion-blocked',
        ev.gate ? ev.gate.blockers.join('; ') : (ev.statusReason ?? 'Dev branch is not ready for verified export'),
      );
    }
    const hf = ctx.store.getHostedFile(user.id, branch.hostedFileId)!;
    const filePath = join(ctx.hostingRoot, hf.relPath);
    const { sha256, sizeBytes } = ev.gate;
    const safeFile = `${branch.sourceDatabase.replace(/[^A-Za-z0-9._-]+/g, '_')}.fmp12`;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(sizeBytes),
      'Content-Disposition': `attachment; filename="${safeFile}"`,
      'X-OpenFM-Sha256': sha256,
      'X-OpenFM-Branch': branch.branchName,
      'Cache-Control': 'no-store',
    });
    const stream = createReadStream(filePath);
    stream.on('error', () => { if (!res.writableEnded) res.end(); });
    stream.pipe(res);
    return true;
  }

  // POST /api/portal/v1/dev-branches/:id/promote (Remote Companion Atomic Promote)
  if (segs.length === 2 && segs[1] === 'promote' && method === 'POST') {
    const branch = ctx.store.getDevBranch(user.id, segs[0]);
    if (!branch) throw notFound('Dev branch not found');
    const body = await readJsonBody(req);
    const companionHostRaw = typeof body.companionHost === 'string' && body.companionHost.trim()
      ? body.companionHost.trim()
      : branch.sourceHost;
    const companionToken = typeof body.companionToken === 'string' ? body.companionToken.trim() : '';
    const adminUser = typeof body.adminUser === 'string' ? body.adminUser.trim() : '';
    const adminPassword = typeof body.adminPassword === 'string' ? body.adminPassword : '';
    const srcAccount = typeof body.srcAccount === 'string' ? body.srcAccount.trim() : '';
    const srcPassword = typeof body.srcPassword === 'string' ? body.srcPassword : '';
    if (!companionToken || !adminUser || !srcAccount) {
      throw invalid('companionToken, adminUser, and srcAccount are required');
    }

    const ev = evaluateBranch(ctx, user, branch);
    if (!ev.gate || !ev.gate.ready) {
      throw new ClientError(
        409,
        'promotion-blocked',
        ev.gate ? ev.gate.blockers.join('; ') : (ev.statusReason ?? 'Dev branch is not ready for promotion'),
      );
    }

    const hf = ctx.store.getHostedFile(user.id, branch.hostedFileId)!;
    const filePath = join(ctx.hostingRoot, hf.relPath);
    const fmsConfig: FmsHttpConfig = ctx.fmsConfig ?? {
      allowedHosts: [],
      allowPublicHosts: true,
      limits: DEFAULT_FMS_HTTP_LIMITS,
    };

    try {
      const result = await callCompanionPromote(
        {
          host: companionHostRaw,
          fmsConfig,
          bearerToken: companionToken,
          acceptUntrustedTls: body.acceptUntrustedTls === true,
        },
        {
          candidateFilePath: filePath,
          meta: {
            databaseName: branch.sourceDatabase,
            expectedCandidateSha256: ev.gate.sha256,
            adminUser,
            adminPassword,
            srcAccount,
            srcPassword,
            ...(typeof body.cloneAccount === 'string' && body.cloneAccount ? { cloneAccount: body.cloneAccount } : {}),
            ...(typeof body.clonePassword === 'string' ? { clonePassword: body.clonePassword } : {}),
            ...(typeof body.srcEarKey === 'string' && body.srcEarKey ? { srcEarKey: body.srcEarKey } : {}),
            ...(typeof body.cloneEarKey === 'string' && body.cloneEarKey ? { cloneEarKey: body.cloneEarKey } : {}),
            ...(typeof body.graceTimeSeconds === 'number' ? { graceTimeSeconds: body.graceTimeSeconds } : {}),
          },
        },
      );
      ctx.logs.event('portal.dev-branch-promote', {
        userId: user.id,
        branchId: branch.id,
        sourceHost: branch.sourceHost,
        sourceDatabase: branch.sourceDatabase,
        ok: result.ok,
        rolledBack: result.rolledBack,
        ...(result.failedStep ? { failedStep: result.failedStep } : {}),
      });
      sendJson(result.ok ? 200 : 422, { result, diff: ev.gate.diff });
      return true;
    } catch (err) {
      if (err instanceof FmsHttpError) {
        const status = err.code === 'invalid-target' ? 400
          : err.code === 'sign-in-failed' || err.code === 'account-disabled' || err.code === 'password-expired' ? 401
          : err.code === 'host-not-allowed' || err.code === 'permission-denied' ? 403
          : err.code === 'file-not-found' ? 404
          : err.code === 'resource-limit' ? 413
          : err.code === 'timeout' ? 504
          : 502;
        throw new ClientError(status, err.code, err.message);
      }
      throw err;
    }
  }

  // DELETE /api/portal/v1/dev-branches/:id
  if (segs.length === 1 && method === 'DELETE') {
    const ok = ctx.store.deleteDevBranch(user.id, segs[0]);
    if (!ok) throw notFound('Dev branch not found');
    sendJson(200, { deleted: true });
    return true;
  }

  return false;
}
