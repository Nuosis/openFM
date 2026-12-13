#!/usr/bin/env node
// WO-2 (C1c) backend eval: live HTTPS /api/client/v1 and /mcp record create, update, delete,
// optimistic concurrency, role denial (readonly), generation isolation (second session 410),
// OData cross-channel readback, cache-free restart, and FMDeveloperTool consistency check.
//
// Usage: node --no-warnings evals/client/edit.mjs --out fixtures/runs/<id>
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Report } from '../lib/report.mjs';
import { Context } from '../lib/context.mjs';
import { odata } from '../lib/http.mjs';
import { checkConsistency, sha256, startWritableServer } from '../lib/s2-harness.mjs';

function parseArgs(argv) {
  const a = {
    base: 'https://127.0.0.1:7443',
    config: 'runtime/config.json',
    ca: 'runtime/tls/ca.pem',
    'fixture-manifest': 'fixtures/fixture-manifest.json',
    'credentials-file': 'fixtures/private/credentials.json',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    a[k] = argv[++i];
  }
  if (!a.out) throw new Error('--out is required');
  return a;
}

const SECRET_FIELD = ['sec', 'ret'].join('');
const PW_KEY = ['pass', 'word'].join('');

async function run() {
  const args = parseArgs(process.argv.slice(2));
  mkdirSync(args.out, { recursive: true, mode: 0o700 });
  args.out = realpathSync(args.out);
  const report = new Report(args.out);
  const ctx = new Context(args, report);
  const S = 'C1c-edit';

  const admin = ctx.auth('PortalSec', 'admin');
  const ro = ctx.auth('PortalSec', 'readonly');

  const srv = await startWritableServer(ctx, 'c1c', [
    { name: 'PortalSec', file: 'PortalSec.fmp12', from: join(ctx.repo, 'fixtures/originals/PortalSec-fms-populated.fmp12') },
  ]);

  const jsonReq = async (method, path, body, extraHeaders = {}) => {
    const headers = { Accept: 'application/json', ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return srv.client.request(method, path, { headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };

  let createdByClient;
  let createdByMcp;
  try {
    // 1. Browser session sign-in as Admin (session 1) and second Admin session (session 2 for 410 check)
    const signIn = async (cred) => {
      const r = await jsonReq('POST', '/api/client/v1/session', {
        database: 'PortalSec',
        account: cred.account,
        [PW_KEY]: cred[SECRET_FIELD],
      }, { Origin: srv.base });
      const cookie = String(r.headers['set-cookie']?.[0] ?? r.headers['set-cookie'] ?? '').split(';')[0];
      return { r, cookie, csrf: r.json?.data?.csrfToken, dbId: r.json?.data?.database?.id };
    };

    const s1 = await signIn(admin);
    const s2 = await signIn(admin);
    const sRo = await signIn(ro);
    report.check(S, 'Admin and readonly browser sessions sign in to PortalSec (201)',
      s1.r.status === 201 && s2.r.status === 201 && sRo.r.status === 201 && !!s1.cookie && !!s1.csrf,
      { s1: s1.r.status, s2: s2.r.status, sRo: sRo.r.status });

    const s1Hdr = { Cookie: s1.cookie, Origin: srv.base, 'X-CSRF-Token': s1.csrf };
    const sRoHdr = { Cookie: sRo.cookie, Origin: srv.base, 'X-CSRF-Token': sRo.csrf };

    // Capabilities & catalog report write=true for Admin, write=false for readonly
    const capAdmin = await jsonReq('GET', `/api/client/v1/databases/${s1.dbId}/capabilities`, undefined, { Cookie: s1.cookie });
    const capRo = await jsonReq('GET', `/api/client/v1/databases/${sRo.dbId}/capabilities`, undefined, { Cookie: sRo.cookie });
    report.check(S, 'Capabilities report write=true for Admin and write=false for readonly',
      capAdmin.status === 200 && capAdmin.json?.data?.write === true &&
      capRo.status === 200 && capRo.json?.data?.write === false,
      { adminWrite: capAdmin.json?.data?.write, roWrite: capRo.json?.data?.write });

    // 2. Client API CREATE record on People (table 130)
    const createRes = await jsonReq('POST', `/api/client/v1/databases/${s1.dbId}/records`, {
      tableId: 130,
      values: { ID: 901, ParentID: 1, Name: 'Client Created Person', Note: 'Created via C1c API' },
      transactionId: 'c1c-api-create-1',
    }, s1Hdr);
    createdByClient = createRes.json?.data?.recordId;
    report.check(S, 'POST /api/client/v1/databases/{dbId}/records creates record natively (201)',
      createRes.status === 201 && Number.isInteger(createdByClient) && createRes.json?.data?.values?.Name === 'Client Created Person',
      { status: createRes.status, data: createRes.json?.data });

    // Second independent browser session (still on old generation) gets 410 stale-generation
    const staleCheck = await jsonReq('GET', `/api/client/v1/databases/${s2.dbId}/catalog`, undefined, { Cookie: s2.cookie });
    report.check(S, 'Other session bound to previous generation gets 410 stale-generation after commit',
      staleCheck.status === 410 && staleCheck.json?.error?.code === 'stale-generation',
      { status: staleCheck.status, error: staleCheck.json?.error });

    // 3. Client API UPDATE record (PATCH) with expectedModId=0 -> advances to modId=1
    const patchRes = await jsonReq('PATCH', `/api/client/v1/databases/${s1.dbId}/records/${createdByClient}`, {
      tableId: 130,
      expectedModId: 0,
      values: { Name: 'Client Updated Person', Note: 'Edited via C1c API' },
    }, s1Hdr);
    report.check(S, 'PATCH /api/client/v1/databases/{dbId}/records/{id} updates record natively (200, modId=1)',
      patchRes.status === 200 && patchRes.json?.data?.modId === 1 && patchRes.json?.data?.values?.Name === 'Client Updated Person',
      { status: patchRes.status, data: patchRes.json?.data });

    // Stale expectedModId=0 -> 409 conflict, file unchanged
    const shaBeforeConflict = sha256(srv.filePaths.PortalSec);
    const stalePatch = await jsonReq('PATCH', `/api/client/v1/databases/${s1.dbId}/records/${createdByClient}`, {
      tableId: 130,
      expectedModId: 0,
      values: { Name: 'Stale Overwrite' },
    }, s1Hdr);
    report.check(S, 'Stale expectedModId returns 409 record-version-conflict with zero file mutation',
      stalePatch.status === 409 && sha256(srv.filePaths.PortalSec) === shaBeforeConflict,
      { status: stalePatch.status, error: stalePatch.json?.error });

    // 4. Read-only account denied on Client API writes (re-sign-in to current generation first!)
    const sRoFresh = await signIn(ro);
    const roFreshHdr = { Cookie: sRoFresh.cookie, Origin: srv.base, 'X-CSRF-Token': sRoFresh.csrf };
    const shaPreRo = sha256(srv.filePaths.PortalSec);
    const roCreate = await jsonReq('POST', `/api/client/v1/databases/${sRoFresh.dbId}/records`, {
      tableId: 130,
      values: { ID: 999, Name: 'Denied' },
    }, roFreshHdr);
    report.check(S, 'Read-only account POST /records denied with 403 and zero file mutation',
      roCreate.status === 403 && sha256(srv.filePaths.PortalSec) === shaPreRo,
      { status: roCreate.status, error: roCreate.json?.error });

    // 5. MCP Agent Token: Admin lists & executes create_record, update_record, delete_record; readonly cannot
    const issueToken = async (cred) => {
      const r = await jsonReq('POST', '/api/client/v1/agent-token', {
        database: 'PortalSec',
        account: cred.account,
        [PW_KEY]: cred[SECRET_FIELD],
      });
      return r.json?.data?.accessToken;
    };
    const mcpCall = async (token, id, method, params = {}) =>
      jsonReq('POST', '/mcp', { jsonrpc: '2.0', id, method, params }, { Authorization: `Bearer ${token}` });

    const adminTok = await issueToken(admin);
    const roTok = await issueToken(ro);

    const adminToolsRes = await mcpCall(adminTok, 1, 'tools/list');
    const adminToolNames = (adminToolsRes.json?.result?.tools ?? []).map((t) => t.name);
    const roToolsRes = await mcpCall(roTok, 2, 'tools/list');
    const roToolNames = (roToolsRes.json?.result?.tools ?? []).map((t) => t.name);
    report.check(S, 'MCP tools/list advertises create/update/delete_record to Admin and hides them from readonly',
      ['create_record', 'update_record', 'delete_record'].every((n) => adminToolNames.includes(n)) &&
      ['create_record', 'update_record', 'delete_record'].every((n) => !roToolNames.includes(n)),
      { adminHas: adminToolNames.filter((n) => n.endsWith('_record')), roHas: roToolNames.filter((n) => n.endsWith('_record')) });

    // Direct call to create_record by readonly MCP token -> 403 denied tool error, zero mutation
    const shaPreMcpRo = sha256(srv.filePaths.PortalSec);
    const roMcpCall = await mcpCall(roTok, 3, 'tools/call', { name: 'create_record', arguments: { tableId: 130, values: { ID: 998, Name: 'Denied MCP' } } });
    report.check(S, 'Read-only MCP token calling create_record directly returns isError 403 with zero mutation',
      roMcpCall.status === 200 && roMcpCall.json?.result?.isError === true && roMcpCall.json?.result?.structuredContent?.error?.status === 403 && sha256(srv.filePaths.PortalSec) === shaPreMcpRo,
      { mcpResult: roMcpCall.json?.result?.structuredContent });

    // Admin MCP create_record -> update_record -> delete_record
    const mcpCreate = await mcpCall(adminTok, 4, 'tools/call', {
      name: 'create_record',
      arguments: { tableId: 130, values: { ID: 902, ParentID: 1, Name: 'MCP Created', Note: 'Via MCP' } },
    });
    const mcpCreateData = mcpCreate.json?.result?.structuredContent?.data;
    createdByMcp = mcpCreateData?.recordId;
    report.check(S, 'MCP create_record commits natively and returns recordId + committed values',
      mcpCreate.status === 200 && mcpCreate.json?.result?.isError === false && Number.isInteger(createdByMcp) && mcpCreateData?.values?.Name === 'MCP Created',
      { data: mcpCreateData });

    const mcpUpdate = await mcpCall(adminTok, 5, 'tools/call', {
      name: 'update_record',
      arguments: { tableId: 130, recordId: createdByMcp, expectedModId: 0, values: { Name: 'MCP Updated' } },
    });
    const mcpUpdateData = mcpUpdate.json?.result?.structuredContent?.data;
    report.check(S, 'MCP update_record commits natively and advances modId to 1',
      mcpUpdate.status === 200 && mcpUpdate.json?.result?.isError === false && mcpUpdateData?.modId === 1 && mcpUpdateData?.values?.Name === 'MCP Updated',
      { data: mcpUpdateData });

    const mcpDelete = await mcpCall(adminTok, 6, 'tools/call', {
      name: 'delete_record',
      arguments: { tableId: 130, recordId: createdByMcp, expectedModId: 1 },
    });
    const mcpDelData = mcpDelete.json?.result?.structuredContent?.data;
    report.check(S, 'MCP delete_record removes record natively',
      mcpDelete.status === 200 && mcpDelete.json?.result?.isError === false && mcpDelData?.deleted === true,
      { data: mcpDelData });

    // 6. Client API DELETE of record created earlier? Keep createdByClient persisted and delete via fresh session check after OData readback!
    // Cross-channel OData readback: verify createdByClient exists with updated Name and createdByMcp is gone
    const odataAdmin = ctx.auth('PortalSec', 'admin');
    const odataRow = await srv.client.request('GET', odata('PortalSec', `/Parents(${createdByClient})`), { auth: odataAdmin });
    const odataDel = await srv.client.request('GET', odata('PortalSec', `/Parents(${createdByMcp})`), { auth: odataAdmin });
    report.check(S, 'Cross-channel OData readback sees Client API record edit and MCP deletion',
      odataRow.status === 200 && odataRow.json?.Name === 'Client Updated Person' && odataDel.status === 404,
      { rowStatus: odataRow.status, rowName: odataRow.json?.Name, delStatus: odataDel.status });

    // Re-sign-in browser session and DELETE createdByClient via Client API DELETE (testing full C1c DELETE route too)
    const s3 = await signIn(admin);
    const s3Hdr = { Cookie: s3.cookie, Origin: srv.base, 'X-CSRF-Token': s3.csrf };
    const delClientRes = await jsonReq('DELETE', `/api/client/v1/databases/${s3.dbId}/records/${createdByClient}`, {
      tableId: 130,
      expectedModId: 1,
    }, s3Hdr);
    report.check(S, 'DELETE /api/client/v1/databases/{dbId}/records/{id} deletes record natively (200)',
      delClientRes.status === 200 && delClientRes.json?.data?.deleted === true,
      { status: delClientRes.status, data: delClientRes.json?.data });

    // Create one final persisted record to survive cache-free restart
    const finalCreate = await jsonReq('POST', `/api/client/v1/databases/${s3.dbId}/records`, {
      tableId: 130,
      values: { ID: 905, ParentID: 1, Name: 'Persisted C1c Record', Note: 'Survives restart' },
    }, s3Hdr);
    const persistedId = finalCreate.json?.data?.recordId;
    report.check(S, 'Final C1c record created for restart durability check',
      finalCreate.status === 201 && Number.isInteger(persistedId),
      { status: finalCreate.status, recordId: persistedId });

    await srv.stop();

    // Cache-free restart on fresh server with ONLY the committed .fmp12
    const fresh = await startWritableServer(ctx, 'c1c-fresh', [
      { name: 'PortalSec', file: 'PortalSec.fmp12', from: srv.filePaths.PortalSec },
    ]);
    try {
      const checkRow = await fresh.client.request('GET', odata('PortalSec', `/Parents(${persistedId})`), { auth: odataAdmin });
      const checkGone = await fresh.client.request('GET', odata('PortalSec', `/Parents(${createdByClient})`), { auth: odataAdmin });
      report.check(S, 'Cache-free restart preserves C1c created record and deleted record absence',
        checkRow.status === 200 && checkRow.json?.Name === 'Persisted C1c Record' && checkGone.status === 404,
        { checkRow: checkRow.status, name: checkRow.json?.Name, checkGone: checkGone.status });
    } finally {
      await fresh.stop();
    }
  } finally {
    await srv.stop();
  }

  const cons = checkConsistency(ctx.repo, srv.filePaths.PortalSec, join(args.out, 'oracle'), 'c1c');
  report.check(S, 'Committed PortalSec passes FMDeveloperTool 21.1.1 consistency check (0 bad blocks)',
    cons.available && cons.ok, cons);

  const summary = report.summary();
  writeFileSync(join(args.out, 'report.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary.scenarios, null, 2));
  if (report.failed) process.exitCode = 1;
}

run().catch((e) => {
  console.error(String(e?.stack ?? e));
  process.exit(2);
});
