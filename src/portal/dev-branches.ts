// Portal Dev Branch API (/api/portal/v1/dev-branches/*) — Dev on openFM, Promote to FMS.
import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { ClientError, invalid, notFound } from '../client-api/errors.ts';
import { parseFmsTarget } from '../fms-http/policy.ts';
import {
  captureSchemaDigest,
  runPrePromotionGate,
  sha256File,
  type PrePromotionGateResult,
} from '../fms-http/promote.ts';
import type { Host } from '../native/host.ts';
import type { Logs } from '../server/logs.ts';
import type { DevBranchRecord, PortalStore, PortalUser } from './store.ts';

export interface DevBranchContext {
  host: Host;
  hostingRoot: string;
  store: PortalStore;
  logs: Logs;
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

  // DELETE /api/portal/v1/dev-branches/:id
  if (segs.length === 1 && method === 'DELETE') {
    const ok = ctx.store.deleteDevBranch(user.id, segs[0]);
    if (!ok) throw notFound('Dev branch not found');
    sendJson(200, { deleted: true });
    return true;
  }

  return false;
}
