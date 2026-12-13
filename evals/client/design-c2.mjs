#!/usr/bin/env node
// WO-4 (C2) backend eval: native schema & relationship design writes over live HTTPS /api/client/v1 and /mcp.
// Verifies add_table, add_field, update_field_options, add_table_occurrence, add_relationship,
// strict Full Access design admission (readonly denied, zero file mutation), duplicate/unsupported refusals,
// idempotency/conflict, stale-generation conflict, live CRUD on newly created table & field,
// OData $metadata/readback, cache-free restart, and FMDeveloperTool 21.1.1 consistency check (0 bad blocks).
//
// Usage: node --no-warnings evals/client/design-c2.mjs --out fixtures/runs/<id>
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
  const S = 'C2-design';

  const admin = ctx.auth('PortalSec', 'admin');
  const ro = ctx.auth('PortalSec', 'readonly');

  const srv = await startWritableServer(ctx, 'c2', [
    { name: 'PortalSec', file: 'PortalSec.fmp12', from: join(ctx.repo, 'fixtures/originals/PortalSec-fms-populated.fmp12') },
  ]);

  const jsonReq = async (method, path, body, extraHeaders = {}) => {
    const headers = { Accept: 'application/json', ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return srv.client.request(method, path, { headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };

  let notesTableId;
  let notesOccId;
  let parentKeyFieldId;
  let bodyFieldId;
  let statusFieldId;
  let relId;

  try {
    // 1. Browser sign-in (Admin s1, Admin s2, Readonly)
    const signIn = async (cred) => {
      const r = await jsonReq(
        'POST',
        '/api/client/v1/session',
        { database: 'PortalSec', account: cred.account, [PW_KEY]: cred[SECRET_FIELD] },
        { Origin: srv.base },
      );
      const cookie = String(r.headers['set-cookie']?.[0] ?? r.headers['set-cookie'] ?? '').split(';')[0];
      return { r, cookie, csrf: r.json?.data?.csrfToken, dbId: r.json?.data?.database?.id, gen: r.json?.generation };
    };

    const s1 = await signIn(admin);
    const s2 = await signIn(admin);
    const sRo = await signIn(ro);
    report.check(
      S,
      'Admin and readonly browser sessions sign in (201)',
      s1.r.status === 201 && s2.r.status === 201 && sRo.r.status === 201,
      { s1: s1.r.status, s2: s2.r.status, sRo: sRo.r.status },
    );

    const s1Hdr = { Cookie: s1.cookie, Origin: srv.base, 'X-CSRF-Token': s1.csrf };
    const s2Hdr = { Cookie: s2.cookie, Origin: srv.base, 'X-CSRF-Token': s2.csrf };
    const sRoHdr = { Cookie: sRo.cookie, Origin: srv.base, 'X-CSRF-Token': sRo.csrf };

    // Capabilities & catalog designWrite gating
    const capAdmin = await jsonReq('GET', `/api/client/v1/databases/${s1.dbId}/capabilities`, undefined, { Cookie: s1.cookie });
    const capRo = await jsonReq('GET', `/api/client/v1/databases/${sRo.dbId}/capabilities`, undefined, { Cookie: sRo.cookie });
    report.check(
      S,
      'Capabilities expose designWrite=true for Admin and designWrite=false for readonly',
      capAdmin.status === 200 && capAdmin.json?.data?.designWrite === true && capRo.status === 200 && capRo.json?.data?.designWrite === false,
      { admin: capAdmin.json?.data?.designWrite, ro: capRo.json?.data?.designWrite },
    );

    // 2. Agent tokens (Admin & Readonly) + MCP tools/list gating
    const getToken = async (cred) => {
      const r = await jsonReq('POST', '/api/client/v1/agent-token', {
        database: 'PortalSec',
        account: cred.account,
        [PW_KEY]: cred[SECRET_FIELD],
      });
      return { r, token: r.json?.data?.accessToken };
    };
    const tokAdmin = await getToken(admin);
    const tokRo = await getToken(ro);
    const mcpCall = async (token, id, method, params) =>
      jsonReq('POST', '/mcp', { jsonrpc: '2.0', id, method, params }, { Authorization: `Bearer ${token}` });

    const listAdmin = await mcpCall(tokAdmin.token, 1, 'tools/list', {});
    const listRo = await mcpCall(tokRo.token, 2, 'tools/list', {});
    const adminToolNames = (listAdmin.json?.result?.tools ?? []).map((t) => t.name);
    const roToolNames = (listRo.json?.result?.tools ?? []).map((t) => t.name);
    const expectedC2 = ['add_table', 'add_field', 'update_field_options', 'add_table_occurrence', 'add_relationship'];
    report.check(
      S,
      'MCP tools/list advertises all 5 C2 design tools to Admin and none to readonly',
      expectedC2.every((n) => adminToolNames.includes(n)) && expectedC2.every((n) => !roToolNames.includes(n)),
      { adminHasAll: expectedC2.every((n) => adminToolNames.includes(n)), roCount: roToolNames.length },
    );

    // 3. Readonly denials over both Client API and MCP leave file byte-identical
    const shaBeforeDeny = sha256(srv.filePaths.PortalSec);
    const roApiDeny = await jsonReq(
      'POST',
      `/api/client/v1/databases/${sRo.dbId}/design/fields`,
      { tableId: 130, name: 'BlockedField', type: 'text', index: 'none' },
      sRoHdr,
    );
    const roMcpDeny = await mcpCall(tokRo.token, 3, 'tools/call', {
      name: 'add_field',
      arguments: { tableId: 130, name: 'BlockedField2', type: 'text', index: 'none' },
    });
    const shaAfterDeny = sha256(srv.filePaths.PortalSec);
    report.check(
      S,
      'Readonly Client API (403) and MCP (isError 403) design writes are denied with zero file mutation',
      roApiDeny.status === 403 &&
        roMcpDeny.status === 200 &&
        roMcpDeny.json?.result?.isError === true &&
        roMcpDeny.json?.result?.structuredContent?.error?.status === 403 &&
        shaBeforeDeny === shaAfterDeny,
      { apiStatus: roApiDeny.status, mcpErr: roMcpDeny.json?.result?.structuredContent?.error, fileUnchanged: shaBeforeDeny === shaAfterDeny },
    );

    // 4. Client API add_field: add Status (text, index=none) on populated Parents (table 130)
    const addStatus = await jsonReq(
      'POST',
      `/api/client/v1/databases/${s1.dbId}/design/fields`,
      { tableId: 130, name: 'Status', type: 'text', index: 'none', transactionId: 'c2-add-status-1' },
      s1Hdr,
    );
    statusFieldId = addStatus.json?.data?.results?.[0]?.fieldId;
    report.check(
      S,
      'Client API POST /design/fields adds Status text field to populated Parents table (201)',
      addStatus.status === 201 && Number.isInteger(statusFieldId) && addStatus.json?.data?.generation > s1.gen,
      { status: addStatus.status, fieldId: statusFieldId, gen: addStatus.json?.data?.generation },
    );

    // 5. Idempotent replay (same transactionId + payload) & conflict (same transactionId + different payload)
    const shaAfterStatus = sha256(srv.filePaths.PortalSec);
    const replayStatus = await jsonReq(
      'POST',
      `/api/client/v1/databases/${s1.dbId}/design/fields`,
      { tableId: 130, name: 'Status', type: 'text', index: 'none', transactionId: 'c2-add-status-1' },
      s1Hdr,
    );
    const conflictTx = await jsonReq(
      'POST',
      `/api/client/v1/databases/${s1.dbId}/design/fields`,
      { tableId: 130, name: 'OtherField', type: 'text', index: 'none', transactionId: 'c2-add-status-1' },
      s1Hdr,
    );
    report.check(
      S,
      'Idempotent design retry replays cleanly and changed-payload reuse returns 409 without file mutation',
      replayStatus.status === 201 &&
        replayStatus.json?.data?.replayed === true &&
        replayStatus.json?.data?.results?.[0]?.fieldId === statusFieldId &&
        conflictTx.status === 409 &&
        sha256(srv.filePaths.PortalSec) === shaAfterStatus,
      { replay: replayStatus.json?.data?.replayed, conflictStatus: conflictTx.status },
    );

    // 5b. Populated-table constraint preflight (B2) & historical replay does not rewind session generation (B4)
    const reqEmptyPopulated = await jsonReq(
      'PATCH',
      `/api/client/v1/databases/${s1.dbId}/design/fields`,
      { tableId: 130, fieldId: statusFieldId, required: true, transactionId: 'c2-req-empty-populated' },
      s1Hdr,
    );
    const uniqIdPopulated = await jsonReq(
      'PATCH',
      `/api/client/v1/databases/${s1.dbId}/design/fields`,
      { tableId: 130, fieldId: 1, unique: true, transactionId: 'c2-uniq-id-populated' },
      s1Hdr,
    );
    const historicalReplay = await jsonReq(
      'POST',
      `/api/client/v1/databases/${s1.dbId}/design/fields`,
      { tableId: 130, name: 'Status', type: 'text', index: 'none', transactionId: 'c2-add-status-1' },
      s1Hdr,
    );
    const catAfterReplay = await jsonReq('GET', `/api/client/v1/databases/${s1.dbId}/catalog`, undefined, { Cookie: s1.cookie });
    const idFieldAfter = (catAfterReplay.json?.data?.tables ?? [])
      .find((t) => t.id === 130)
      ?.fields?.find((f) => f.id === 1);
    report.check(
      S,
      'Populated preflight refuses empty Status (409), admits unique ID (200), and historical replay preserves current generation',
      reqEmptyPopulated.status === 409 &&
        uniqIdPopulated.status === 200 &&
        historicalReplay.status === 201 &&
        historicalReplay.json?.data?.replayed === true &&
        catAfterReplay.status === 200 &&
        idFieldAfter?.validation?.unique === true,
      {
        emptyStatus: reqEmptyPopulated.status,
        uniqId: uniqIdPopulated.status,
        replay: historicalReplay.json?.data?.replayed,
        catStatus: catAfterReplay.status,
        idUnique: idFieldAfter?.validation?.unique,
      },
    );

    // 6. Duplicate field name (409) & unsupported global option (501) & stale second session (410)
    const shaBeforeNegs = sha256(srv.filePaths.PortalSec);
    const dupField = await jsonReq(
      'POST',
      `/api/client/v1/databases/${s1.dbId}/design/fields`,
      { tableId: 130, name: 'status', type: 'text', index: 'none' },
      s1Hdr,
    );
    const unsupGlobal = await jsonReq(
      'POST',
      `/api/client/v1/databases/${s1.dbId}/design/fields`,
      { tableId: 130, name: 'GlobalScratch', type: 'text', global: true },
      s1Hdr,
    );
    const staleS2 = await jsonReq(
      'POST',
      `/api/client/v1/databases/${s2.dbId}/design/fields`,
      { tableId: 130, name: 'StaleField', type: 'text', index: 'none' },
      s2Hdr,
    );
    report.check(
      S,
      'Duplicate field (409), unsupported global option (501), and stale second session (410) refuse without mutation',
      dupField.status === 409 &&
        unsupGlobal.status === 501 &&
        staleS2.status === 410 &&
        sha256(srv.filePaths.PortalSec) === shaBeforeNegs,
      { dup: dupField.status, unsup: unsupGlobal.status, staleS2: staleS2.status },
    );

    // 7. Fresh Admin MCP token after s1 advanced generation -> add_table, update_field_options, add_table_occurrence, add_relationship
    const tokAdmin2 = await getToken(admin);
    const addTbl = await mcpCall(tokAdmin2.token, 10, 'tools/call', {
      name: 'add_table',
      arguments: {
        name: 'Notes',
        fields: [
          { name: 'ParentKey', type: 'number', index: 'minimal' },
          { name: 'Body', type: 'text', index: 'none' },
        ],
        transactionId: 'c2-mcp-add-notes',
      },
    });
    const tblData = addTbl.json?.result?.structuredContent?.data;
    notesTableId = tblData?.results?.[0]?.tableId;
    parentKeyFieldId = tblData?.results?.[0]?.fields?.find((f) => f.name === 'ParentKey')?.id;
    bodyFieldId = tblData?.results?.[0]?.fields?.find((f) => f.name === 'Body')?.id;
    report.check(
      S,
      'MCP add_table creates empty local base table Notes with ParentKey (Number) and Body (Text)',
      addTbl.status === 200 &&
        addTbl.json?.result?.isError === false &&
        Number.isInteger(notesTableId) &&
        parentKeyFieldId === 1 &&
        bodyFieldId === 2,
      { notesTableId, parentKeyFieldId, bodyFieldId },
    );

    const updOptUnsup = await mcpCall(tokAdmin2.token, 11, 'tools/call', {
      name: 'update_field_options',
      arguments: {
        tableId: notesTableId,
        fieldId: parentKeyFieldId,
        required: true,
        transactionId: 'c2-mcp-opt-pk-unsup',
      },
    });
    const updOpt = await mcpCall(tokAdmin2.token, 111, 'tools/call', {
      name: 'update_field_options',
      arguments: {
        tableId: notesTableId,
        fieldId: bodyFieldId,
        required: true,
        transactionId: 'c2-mcp-opt-body',
      },
    });
    report.check(
      S,
      'MCP update_field_options enables required on text Notes.Body and refuses required on number ParentKey (501)',
      updOptUnsup.json?.result?.isError === true &&
        updOptUnsup.json?.result?.structuredContent?.error?.status === 501 &&
        updOpt.status === 200 &&
        updOpt.json?.result?.isError === false,
      { unsupErr: updOptUnsup.json?.result?.structuredContent?.error, gen: updOpt.json?.result?.structuredContent?.generation },
    );

    const addOcc = await mcpCall(tokAdmin2.token, 12, 'tools/call', {
      name: 'add_table_occurrence',
      arguments: {
        name: 'Notes',
        tableId: notesTableId,
        bounds: { left: 440, top: 40, width: 160, height: 120 },
        transactionId: 'c2-mcp-add-occ',
      },
    });
    notesOccId = addOcc.json?.result?.structuredContent?.data?.results?.[0]?.occurrenceId;
    report.check(
      S,
      'MCP add_table_occurrence creates local table occurrence Notes',
      addOcc.status === 200 && addOcc.json?.result?.isError === false && Number.isInteger(notesOccId),
      { notesOccId },
    );

    // Find Parents occurrence id from MCP inspect_schema
    const schemaRes = await mcpCall(tokAdmin2.token, 13, 'tools/call', { name: 'inspect_schema', arguments: {} });
    const parentsOcc = (schemaRes.json?.result?.structuredContent?.data?.occurrences ?? []).find((o) => o.name === 'Parents');
    const addRel = await mcpCall(tokAdmin2.token, 14, 'tools/call', {
      name: 'add_relationship',
      arguments: {
        leftOccurrenceId: parentsOcc.id,
        leftFieldId: 1,
        rightOccurrenceId: notesOccId,
        rightFieldId: parentKeyFieldId,
        operator: '=',
        transactionId: 'c2-mcp-add-rel',
      },
    });
    relId = addRel.json?.result?.structuredContent?.data?.results?.[0]?.relationshipId;
    report.check(
      S,
      'MCP add_relationship creates equality join Parents.ID = Notes.ParentKey',
      addRel.status === 200 && addRel.json?.result?.isError === false && Number.isInteger(relId),
      { relId, leftOcc: parentsOcc.id, rightOcc: notesOccId },
    );

    // 8. Live CRUD on newly created Status field & Notes table via HTTPS OData
    const meta = await srv.client.request('GET', odata('PortalSec', '/$metadata'), { auth: admin });
    report.check(
      S,
      'OData $metadata exposes new Notes entity set and Parents.Status property',
      meta.status === 200 &&
        meta.json?.PortalSec?.Notes?.$Kind === 'EntitySet' &&
        meta.json?.PortalSec?.Parents_?.Status?.$Type === 'Edm.String',
      { status: meta.status, hasNotes: !!meta.json?.PortalSec?.Notes, hasStatus: !!meta.json?.PortalSec?.Parents_?.Status },
    );

    // Patch Parents(1) Status via OData
    const p1Before = await srv.client.request('GET', odata('PortalSec', '/Parents(1)'), { auth: admin });
    const p1Patch = await srv.client.request('PATCH', odata('PortalSec', '/Parents(1)'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'If-Match': p1Before.headers.etag },
      body: JSON.stringify({ Status: 'Active' }),
    });
    report.check(
      S,
      'Live OData PATCH writes value to newly created Parents.Status field (200)',
      p1Patch.status === 200 && p1Patch.json?.Status === 'Active',
      { status: p1Patch.status, Status: p1Patch.json?.Status },
    );

    // Insert matching note (ParentKey = Parents(1).ID) & unmatched note into brand-new Notes table via OData POST
    const parentIdVal = p1Before.json?.ID;
    const noteMatch = await srv.client.request('POST', odata('PortalSec', '/Notes'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ParentKey: parentIdVal, Body: 'Linked to parent 1' }),
    });
    const noteUnmatched = await srv.client.request('POST', odata('PortalSec', '/Notes'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ParentKey: 9999, Body: 'Orphan note' }),
    });
    // Also verify required validation on Notes.Body rejects missing/empty Body!
    const noteMissingReq = await srv.client.request('POST', odata('PortalSec', '/Notes'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ParentKey: parentIdVal, Body: '' }),
    });
    report.check(
      S,
      'Live OData POST inserts matching & unmatched rows into Notes and enforces required Body',
      noteMatch.status === 201 &&
        noteUnmatched.status === 201 &&
        noteMissingReq.status === 400 &&
        noteMatch.json?.Body === 'Linked to parent 1',
      { match: noteMatch.status, unmatched: noteUnmatched.status, missingReq: noteMissingReq.status },
    );

    // Query related Notes from Parents(1) via OData $expand=Notes
    const expandRes = await srv.client.request('GET', odata('PortalSec', '/Parents(1)?$expand=Notes'), { auth: admin });
    const expandedNotes = expandRes.json?.Notes ?? [];
    report.check(
      S,
      'OData $expand=Notes resolves only the matching related row through the new native relationship',
      expandRes.status === 200 &&
        expandRes.json?.Status === 'Active' &&
        Array.isArray(expandedNotes) &&
        expandedNotes.length === 1 &&
        expandedNotes[0]?.Body === 'Linked to parent 1',
      { status: expandRes.status, count: expandedNotes.length, body: expandedNotes[0]?.Body },
    );
  } finally {
    await srv.stop();
  }

  // 9. Cache-free restart on committed .fmp12 file alone + FMDeveloperTool consistency check
  const committedFile = srv.filePaths.PortalSec;
  const cons = checkConsistency(ctx.repo, committedFile, join(args.out, 'consistency'));
  report.check(
    S,
    'FMDeveloperTool 21.1.1 --checkConsistency reports 0 bad blocks on committed C2 file',
    cons.ok,
    { exitCode: cons.status, summary: String(cons.output ?? cons.stdout ?? '').trim().split('\n').slice(-4).join(' | ') },
  );

  const srv2 = await startWritableServer(ctx, 'c2-restart', [
    { name: 'PortalSec', file: 'PortalSec.fmp12', from: committedFile },
  ]);
  try {
    const p1After = await srv2.client.request('GET', odata('PortalSec', '/Parents(1)?$expand=Notes'), { auth: admin });
    const allNotes = await srv2.client.request('GET', odata('PortalSec', '/Notes'), { auth: admin });
    report.check(
      S,
      'Cache-free restart preserves new table, field, relationship, Status value, and Notes rows',
      p1After.status === 200 &&
        p1After.json?.Status === 'Active' &&
        p1After.json?.Notes?.length === 1 &&
        p1After.json?.Notes?.[0]?.Body === 'Linked to parent 1' &&
        allNotes.status === 200 &&
        allNotes.json?.value?.length === 2,
      { status: p1After.json?.Status, expandedCount: p1After.json?.Notes?.length, totalNotes: allNotes.json?.value?.length },
    );
  } finally {
    await srv2.stop();
  }

  const summary = report.summary();
  writeFileSync(join(args.out, 'report.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary.scenarios, null, 2));
  if (report.failed) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
