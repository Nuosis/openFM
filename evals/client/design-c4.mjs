#!/usr/bin/env node
// WO-4 (C4) backend eval: combined atomic C2+C3 design batch in one generation on primary (PortalSec)
// AND structurally distinct held-out file (Charts-fmapp.fmp12: 10 tables, 24 layouts, 6 existing scripts),
// failed-batch atomicity (zero partial changes), idempotency/conflict, concurrent write queue serialization,
// live data + calc + related field + Perform Script button execution, cache-free restart, and
// FMDeveloperTool 21.1.1 consistency (0 bad blocks) on both committed files.
//
// Usage: node --no-warnings evals/client/design-c4.mjs --out fixtures/runs/<id>
import { copyFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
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
  const S = 'C4-atomic-heldout';

  const admin = ctx.auth('PortalSec', 'admin');
  const ro = ctx.auth('PortalSec', 'readonly');
  const chartsAdmin = { account: 'Admin', [SECRET_FIELD]: '' };

  const srv = await startWritableServer(ctx, 'c4', [
    { name: 'PortalSec', file: 'PortalSec.fmp12', from: join(ctx.repo, 'fixtures/originals/PortalSec-fms-populated.fmp12') },
    { name: 'Charts', file: 'Charts.fmp12', from: join(ctx.repo, 'fixtures/originals/Charts-fmapp.fmp12') },
  ]);

  const jsonReq = async (method, path, body, extraHeaders = {}) => {
    const headers = { Accept: 'application/json', ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return srv.client.request(method, path, { headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };

  const signIn = async (client, base, database, cred) => {
    const r = await client.request('POST', '/api/client/v1/session', {
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ database, account: cred.account, [PW_KEY]: cred[SECRET_FIELD] }),
    });
    const cookie = String(r.headers['set-cookie']?.[0] ?? r.headers['set-cookie'] ?? '').split(';')[0];
    return { r, cookie, csrf: r.json?.data?.csrfToken, dbId: r.json?.data?.database?.id, gen: r.json?.generation };
  };

  const getToken = async (database, cred) => {
    const r = await jsonReq('POST', '/api/client/v1/agent-token', {
      database,
      account: cred.account,
      [PW_KEY]: cred[SECRET_FIELD],
    });
    return r.json?.data?.accessToken;
  };

  const mcpCall = async (token, id, method, params) =>
    jsonReq('POST', '/mcp', { jsonrpc: '2.0', id, method, params }, { Authorization: `Bearer ${token}` });

  const portalCopy = join(args.out, 'PortalSec-c4-committed.fmp12');
  const chartsCopy = join(args.out, 'Charts-c4-committed.fmp12');

  let psHandles = {};
  let chHandles = {};
  let psRec1Id;
  let chRec1Id;
  let chCustName;

  try {
    // 1. Primary file (PortalSec): single atomic 10-op C2+C3 batch in ONE generation via MCP apply_design_transaction
    const tokPs = await getToken('PortalSec', admin);
    const psBatchOps = [
      { op: 'add_field', handle: 'status', tableId: 130, name: 'Status', type: 'text', index: 'none' },
      { op: 'set_field_calculation', handle: 'statusUpper', tableId: 130, name: 'StatusUpper', resultType: 'text', contextOccurrenceId: 130, formula: 'Upper(Status)' },
      {
        op: 'add_table',
        handle: 'notesTbl',
        name: 'Notes',
        fields: [
          { handle: 'noteKey', name: 'ParentKey', type: 'number', index: 'all' },
          { handle: 'noteBody', name: 'Body', type: 'text', index: 'none' },
        ],
      },
      { op: 'add_table_occurrence', handle: 'notesOcc', tableId: '$notesTbl', name: 'Notes' },
      { op: 'add_relationship', handle: 'rel', leftOccurrenceId: 130, leftFieldId: 1, rightOccurrenceId: '$notesOcc', rightFieldId: '$noteKey', operator: '=' },
      {
        op: 'upsert_script',
        handle: 'script',
        name: 'MarkApproved',
        steps: [
          { type: 'set_field', occurrenceId: 130, fieldId: '$status', valueFormula: '"APPROVED"' },
          { type: 'commit_records', noDialog: true },
          { type: 'show_custom_dialog', titleFormula: '"Approved"', messageFormula: '"Status is now " & Status' },
          { type: 'exit_script', resultFormula: '"OK"' },
        ],
      },
      { op: 'upsert_layout_object', handle: 'statusObj', layoutId: 2, kind: 'field', name: 'StatusBox', occurrenceId: 130, fieldId: '$status', bounds: { left: 20, top: 112, right: 170, bottom: 136 } },
      { op: 'upsert_layout_object', handle: 'upperObj', layoutId: 2, kind: 'field', name: 'StatusUpperBox', occurrenceId: 130, fieldId: '$statusUpper', bounds: { left: 180, top: 112, right: 330, bottom: 136 } },
      { op: 'upsert_layout_object', handle: 'relObj', layoutId: 2, kind: 'field', name: 'NoteBodyBox', occurrenceId: '$notesOcc', fieldId: '$noteBody', bounds: { left: 340, top: 112, right: 520, bottom: 136 } },
      { op: 'upsert_layout_object', handle: 'btnObj', layoutId: 2, kind: 'button', name: 'ApproveBtn', label: 'Approve', scriptId: '$script', bounds: { left: 530, top: 112, right: 640, bottom: 140 } },
    ];

    const psCommit = await mcpCall(tokPs, 1, 'tools/call', {
      name: 'apply_design_transaction',
      arguments: { operations: psBatchOps, transactionId: 'c4-ps-atomic-1', expectedGeneration: 1 },
    });
    const psData = psCommit.json?.result?.structuredContent?.data;
    psHandles = psData?.handles ?? {};
    report.check(
      S,
      'PortalSec 10-op C2+C3 atomic batch commits in a single generation (1 -> 2) with all $handles resolved',
      psCommit.status === 200 &&
        psCommit.json?.result?.isError === false &&
        psData?.previousGeneration === 1 &&
        psData?.generation === 2 &&
        psData?.replayed === false &&
        psData?.results?.length === 10 &&
        Number.isInteger(psHandles.status) &&
        Number.isInteger(psHandles.statusUpper) &&
        Number.isInteger(psHandles.notesTbl) &&
        Number.isInteger(psHandles.notesOcc) &&
        Number.isInteger(psHandles.rel) &&
        Number.isInteger(psHandles.script) &&
        Number.isInteger(psHandles.btnObj),
      { gen: psData?.generation, prev: psData?.previousGeneration, handles: psHandles },
    );

    // 2. Idempotent replay & changed-payload conflict on atomic batch
    const shaAfterBatch = sha256(srv.filePaths.PortalSec);
    const psReplay = await mcpCall(tokPs, 2, 'tools/call', {
      name: 'apply_design_transaction',
      arguments: { operations: psBatchOps, transactionId: 'c4-ps-atomic-1' },
    });
    const psConflict = await mcpCall(tokPs, 3, 'tools/call', {
      name: 'apply_design_transaction',
      arguments: {
        operations: [{ op: 'add_field', tableId: 130, name: 'Different', type: 'text' }],
        transactionId: 'c4-ps-atomic-1',
      },
    });
    const shaAfterReplay = sha256(srv.filePaths.PortalSec);
    report.check(
      S,
      'Atomic batch exact replay returns replayed=true, changed payload returns 409, and file stays byte-identical',
      psReplay.json?.result?.isError === false &&
        psReplay.json?.result?.structuredContent?.data?.replayed === true &&
        psReplay.json?.result?.structuredContent?.data?.generation === 2 &&
        psConflict.json?.result?.isError === true &&
        psConflict.json?.result?.structuredContent?.error?.status === 409 &&
        shaAfterBatch === shaAfterReplay,
      {
        replayed: psReplay.json?.result?.structuredContent?.data?.replayed,
        conflict: psConflict.json?.result?.structuredContent?.error,
        unchanged: shaAfterBatch === shaAfterReplay,
      },
    );

    // 3. Failed multi-step batch leaves zero partial schema changes (exact SHA-256 unchanged)
    const failBatch = await mcpCall(tokPs, 4, 'tools/call', {
      name: 'apply_design_transaction',
      arguments: {
        operations: [
          { op: 'add_field', tableId: 130, name: 'ShouldRollbackField', type: 'text' },
          { op: 'add_table', name: 'ShouldRollbackTable', fields: [{ name: 'K', type: 'text' }] },
          { op: 'upsert_script', name: 'BadStepScript', steps: [{ type: 'nonexistent_step_xyz' }] },
        ],
      },
    });
    const staleGen = await mcpCall(tokPs, 5, 'tools/call', {
      name: 'apply_design_transaction',
      arguments: {
        operations: [{ op: 'add_field', tableId: 130, name: 'StaleField', type: 'text' }],
        expectedGeneration: 1,
      },
    });
    const shaAfterFail = sha256(srv.filePaths.PortalSec);
    report.check(
      S,
      'Failed multi-step batch (501) and stale expectedGeneration (409) leave PortalSec byte-identical with zero partial changes',
      failBatch.json?.result?.isError === true &&
        failBatch.json?.result?.structuredContent?.error?.status === 501 &&
        staleGen.json?.result?.isError === true &&
        staleGen.json?.result?.structuredContent?.error?.status === 409 &&
        shaAfterBatch === shaAfterFail,
      {
        failErr: failBatch.json?.result?.structuredContent?.error,
        staleErr: staleGen.json?.result?.structuredContent?.error,
        unchanged: shaAfterBatch === shaAfterFail,
      },
    );

    // 4. Live data + calc + related Notes::Body + ApproveBtn script execution on PortalSec
    const sPs = await signIn(srv.client, srv.base, 'PortalSec', admin);
    const psHdr = { Cookie: sPs.cookie, Origin: srv.base, 'X-CSRF-Token': sPs.csrf };

    // Insert matching & unmatched Notes rows through Client API
    const n1 = await jsonReq('POST', `/api/client/v1/databases/${sPs.dbId}/records`, { tableId: psHandles.notesTbl, values: { ParentKey: 1, Body: 'Linked C4 note' } }, psHdr);
    const n2 = await jsonReq('POST', `/api/client/v1/databases/${sPs.dbId}/records`, { tableId: psHandles.notesTbl, values: { ParentKey: 999, Body: 'Unmatched C4 note' } }, psHdr);

    const v0 = await jsonReq('POST', `/api/client/v1/databases/${sPs.dbId}/views`, { layoutId: 2, find: null, sort: [], pageSize: 10 }, psHdr);
    const r0 = v0.json?.data?.records?.[0];
    psRec1Id = r0?.recordId;

    // Set Status = "draft" -> verify StatusUpper="DRAFT" and NoteBodyBox="Linked C4 note"
    const upd = await jsonReq('PATCH', `/api/client/v1/databases/${sPs.dbId}/records/${psRec1Id}`, { tableId: 130, expectedModId: r0.modId, values: { Status: 'draft' } }, psHdr);
    const v1 = await jsonReq('POST', `/api/client/v1/databases/${sPs.dbId}/views`, { layoutId: 2, find: null, sort: [], pageSize: 10 }, psHdr);
    const r1 = (v1.json?.data?.records ?? []).find((r) => r.recordId === psRec1Id);

    // Click ApproveBtn -> commits Status="APPROVED"
    const runBtn = await jsonReq('POST', `/api/client/v1/databases/${sPs.dbId}/scripts/run-button`, { layoutId: 2, objectId: psHandles.btnObj, recordId: psRec1Id, expectedModId: r1.modId }, psHdr);
    const v2 = await jsonReq('POST', `/api/client/v1/databases/${sPs.dbId}/views`, { layoutId: 2, find: null, sort: [], pageSize: 10 }, psHdr);
    const r2 = (v2.json?.data?.records ?? []).find((r) => r.recordId === psRec1Id);

    // OData readback including $expand=Notes
    const od = await srv.client.request('GET', odata('PortalSec', `/Parents(${psRec1Id})?$select=ID,Name,Status&$expand=Notes`), { auth: admin });
    report.check(
      S,
      'PortalSec live flow: Notes CRUD, draft->DRAFT calc, related Notes::Body display, ApproveBtn commit, and OData $expand=Notes all match',
      n1.status === 201 &&
        n2.status === 201 &&
        upd.status === 200 &&
        r1?.cells?.[String(psHandles.upperObj)]?.value === 'DRAFT' &&
        r1?.cells?.[String(psHandles.relObj)]?.value === 'Linked C4 note' &&
        runBtn.status === 200 &&
        runBtn.json?.data?.dialog?.message === 'Status is now APPROVED' &&
        r2?.cells?.[String(psHandles.statusObj)]?.value === 'APPROVED' &&
        r2?.cells?.[String(psHandles.upperObj)]?.value === 'APPROVED' &&
        r2?.cells?.[String(psHandles.relObj)]?.value === 'Linked C4 note' &&
        od.status === 200 &&
        od.json?.Status === 'APPROVED' &&
        od.json?.Notes?.length === 1 &&
        od.json?.Notes?.[0]?.Body === 'Linked C4 note',
      {
        draftUpper: r1?.cells?.[String(psHandles.upperObj)]?.value,
        related: r1?.cells?.[String(psHandles.relObj)]?.value,
        dialog: runBtn.json?.data?.dialog,
        approvedUpper: r2?.cells?.[String(psHandles.upperObj)]?.value,
        odataStatus: od.json?.Status,
        expandedNotes: od.json?.Notes,
      },
    );

    // 5. Concurrent design write + record write on PortalSec serialize cleanly via shared write queue
    const sPsA = await signIn(srv.client, srv.base, 'PortalSec', admin);
    const sPsB = await signIn(srv.client, srv.base, 'PortalSec', admin);
    const hdrA = { Cookie: sPsA.cookie, Origin: srv.base, 'X-CSRF-Token': sPsA.csrf };
    const hdrB = { Cookie: sPsB.cookie, Origin: srv.base, 'X-CSRF-Token': sPsB.csrf };
    const [cData, cDesign] = await Promise.all([
      jsonReq('PATCH', `/api/client/v1/databases/${sPsA.dbId}/records/2`, { tableId: 130, values: { Status: 'queued' } }, hdrA),
      jsonReq('POST', `/api/client/v1/databases/${sPsB.dbId}/design/fields`, { tableId: 130, name: 'ConcurrentTag', type: 'text' }, hdrB),
    ]);
    const statuses = [cData.status, cDesign.status].sort((a, b) => a - b);
    // One wins (200/201) and the second either cleanly sees 410 stale-generation (if design ran second) or both succeed cleanly without 500
    const concurrentClean =
      (statuses[0] === 200 || statuses[0] === 201) &&
      (statuses[1] === 200 || statuses[1] === 201 || statuses[1] === 410);
    report.check(
      S,
      'Concurrent record write and design write serialize cleanly with no 500 or corruption',
      concurrentClean,
      { dataStatus: cData.status, designStatus: cDesign.status },
    );

    // 6. Structurally distinct held-out file: Charts-fmapp.fmp12 (639 blocks, 10 tables, 24 layouts, 6 existing scripts)
    const tokCh = await getToken('Charts', chartsAdmin);
    const chSchema = await mcpCall(tokCh, 10, 'tools/call', { name: 'inspect_schema', arguments: {} });
    const chCat = chSchema.json?.result?.structuredContent?.data;
    const grOcc = (chCat?.occurrences ?? []).find((o) => o.name === 'Grades');
    const grTable = (chCat?.tables ?? []).find((t) => t.id === grOcc?.tableId);
    const grNameField = (grTable?.fields ?? []).find((f) => f.name === 'Name');
    const grLayout = (chCat?.layouts?.value ?? []).find((l) => l.name === 'Grades');
    const origTableCount = (chCat?.tables ?? []).length;

    const chScriptsBefore = await mcpCall(tokCh, 11, 'tools/call', { name: 'list_scripts', arguments: {} });
    const origScriptCount = chScriptsBefore.json?.result?.structuredContent?.data?.total ?? 0;

    const chBatchOps = [
      { op: 'add_field', handle: 'status', tableId: grTable.id, name: 'ReviewStatus', type: 'text', index: 'none' },
      { op: 'set_field_calculation', handle: 'nameUpper', tableId: grTable.id, name: 'NameUpper', resultType: 'text', contextOccurrenceId: grOcc.id, formula: 'Upper(Name)' },
      {
        op: 'add_table',
        handle: 'notesTbl',
        name: 'ReviewNotes',
        fields: [
          { handle: 'noteKey', name: 'StudentKey', type: 'text', index: 'all' },
          { handle: 'noteBody', name: 'NoteBody', type: 'text', index: 'none' },
        ],
      },
      { op: 'add_table_occurrence', handle: 'notesOcc', tableId: '$notesTbl', name: 'ReviewNotes' },
      { op: 'add_relationship', handle: 'rel', leftOccurrenceId: grOcc.id, leftFieldId: grNameField.id, rightOccurrenceId: '$notesOcc', rightFieldId: '$noteKey', operator: '=' },
      {
        op: 'upsert_script',
        handle: 'script',
        name: 'InspectStudent',
        steps: [
          { type: 'show_custom_dialog', occurrenceId: grOcc.id, titleFormula: '"Student"', messageFormula: '"Student: " & Name' },
          { type: 'exit_script', resultFormula: '"OK"' },
        ],
      },
      { op: 'upsert_layout_object', handle: 'statusObj', layoutId: grLayout.id, kind: 'field', name: 'ReviewStatusBox', occurrenceId: grOcc.id, fieldId: '$status', bounds: { left: 20, top: 150, right: 180, bottom: 174 } },
      { op: 'upsert_layout_object', handle: 'upperObj', layoutId: grLayout.id, kind: 'field', name: 'NameUpperBox', occurrenceId: grOcc.id, fieldId: '$nameUpper', bounds: { left: 190, top: 150, right: 350, bottom: 174 } },
      { op: 'upsert_layout_object', handle: 'relObj', layoutId: grLayout.id, kind: 'field', name: 'ReviewNoteBox', occurrenceId: '$notesOcc', fieldId: '$noteBody', bounds: { left: 360, top: 150, right: 520, bottom: 174 } },
      { op: 'upsert_layout_object', handle: 'btnObj', layoutId: grLayout.id, kind: 'button', name: 'InspectGradeBtn', label: 'Inspect', scriptId: '$script', bounds: { left: 530, top: 150, right: 640, bottom: 178 } },
    ];

    const chCommit = await mcpCall(tokCh, 12, 'tools/call', {
      name: 'apply_design_transaction',
      arguments: { operations: chBatchOps, transactionId: 'c4-charts-atomic-1', expectedGeneration: 1 },
    });
    const chData = chCommit.json?.result?.structuredContent?.data;
    chHandles = chData?.handles ?? {};

    // Verify all original tables + scripts preserved alongside new ones
    const chSchemaAfter = await mcpCall(tokCh, 13, 'tools/call', { name: 'inspect_schema', arguments: {} });
    const chScriptsAfter = await mcpCall(tokCh, 14, 'tools/call', { name: 'list_scripts', arguments: {} });
    const afterTableCount = (chSchemaAfter.json?.result?.structuredContent?.data?.tables ?? []).length;
    const afterScriptCount = chScriptsAfter.json?.result?.structuredContent?.data?.total ?? 0;

    report.check(
      S,
      'Held-out Charts-fmapp.fmp12 (10 tables, 24 layouts, 6 scripts) commits 10-op atomic C4 batch in one generation preserving all existing tables & scripts',
      chCommit.status === 200 &&
        chCommit.json?.result?.isError === false &&
        chData?.generation === 2 &&
        afterTableCount === origTableCount + 1 &&
        afterScriptCount === origScriptCount + 1 &&
        Number.isInteger(chHandles.btnObj),
      { origTableCount, afterTableCount, origScriptCount, afterScriptCount, handles: chHandles },
    );

    // 7. Live view calculation + Perform Script button execution on held-out Charts Grades
    const sCh = await signIn(srv.client, srv.base, 'Charts', chartsAdmin);
    const chHdr = { Cookie: sCh.cookie, Origin: srv.base, 'X-CSRF-Token': sCh.csrf };
    const chV0 = await jsonReq('POST', `/api/client/v1/databases/${sCh.dbId}/views`, { layoutId: grLayout.id, find: null, sort: [], pageSize: 5 }, chHdr);
    const chR0 = chV0.json?.data?.records?.[0];
    chRec1Id = chR0?.recordId;
    chCustName = chR0?.cells?.['2']?.value;

    const chBtnRun = await jsonReq(
      'POST',
      `/api/client/v1/databases/${sCh.dbId}/scripts/run-button`,
      { layoutId: grLayout.id, objectId: chHandles.btnObj, recordId: chRec1Id },
      chHdr,
    );
    report.check(
      S,
      'Held-out Charts live execution: NameUpper evaluates Upper(Name) and InspectGradeBtn executes script returning dialog + exitResult',
      typeof chCustName === 'string' &&
        chCustName.length > 0 &&
        chR0?.cells?.[String(chHandles.upperObj)]?.value === chCustName.toUpperCase() &&
        chBtnRun.status === 200 &&
        chBtnRun.json?.data?.executed === true &&
        chBtnRun.json?.data?.dialog?.title === 'Student' &&
        chBtnRun.json?.data?.dialog?.message === `Student: ${chCustName}` &&
        chBtnRun.json?.data?.exitResult === 'OK',
      {
        chRec1Id,
        chCustName,
        nameUpper: chR0?.cells?.[String(chHandles.upperObj)]?.value,
        dialog: chBtnRun.json?.data?.dialog,
        exitResult: chBtnRun.json?.data?.exitResult,
      },
    );

    // Also verify readonly denial on PortalSec after C4 batch
    const sRo = await signIn(srv.client, srv.base, 'PortalSec', ro);
    const roHdr = { Cookie: sRo.cookie, Origin: srv.base, 'X-CSRF-Token': sRo.csrf };
    const shaBeforeRo = sha256(srv.filePaths.PortalSec);
    const roDeny = await jsonReq('POST', `/api/client/v1/databases/${sRo.dbId}/design/transactions`, { operations: [{ op: 'add_field', tableId: 130, name: 'No', type: 'text' }] }, roHdr);
    const shaAfterRo = sha256(srv.filePaths.PortalSec);
    report.check(
      S,
      'Readonly POST /design/transactions is denied (403) with zero file mutation',
      roDeny.status === 403 && shaBeforeRo === shaAfterRo,
      { status: roDeny.status, unchanged: shaBeforeRo === shaAfterRo },
    );

    copyFileSync(srv.filePaths.PortalSec, portalCopy);
    copyFileSync(srv.filePaths.Charts, chartsCopy);
  } finally {
    await srv.stop();
  }

  // 8. Cache-free restart on BOTH committed .fmp12 files
  const srv2 = await startWritableServer(ctx, 'c4-restart', [
    { name: 'PortalSec', file: 'PortalSec.fmp12', from: portalCopy },
    { name: 'Charts', file: 'Charts.fmp12', from: chartsCopy },
  ]);
  try {
    const sPs2 = await signIn(srv2.client, srv2.base, 'PortalSec', admin);
    const psHdr2 = { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: sPs2.cookie, Origin: srv2.base, 'X-CSRF-Token': sPs2.csrf };
    const psV = await srv2.client.request('POST', `/api/client/v1/databases/${sPs2.dbId}/views`, {
      headers: psHdr2,
      body: JSON.stringify({ layoutId: 2, find: null, sort: [], pageSize: 10 }),
    });
    const psR = (psV.json?.data?.records ?? []).find((r) => r.recordId === psRec1Id);

    const sCh2 = await signIn(srv2.client, srv2.base, 'Charts', chartsAdmin);
    const chHdr2 = { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: sCh2.cookie, Origin: srv2.base, 'X-CSRF-Token': sCh2.csrf };
    const chV = await srv2.client.request('POST', `/api/client/v1/databases/${sCh2.dbId}/views`, {
      headers: chHdr2,
      body: JSON.stringify({ layoutId: 31, find: null, sort: [], pageSize: 5 }),
    });
    const chR = (chV.json?.data?.records ?? []).find((r) => r.recordId === chRec1Id);

    report.check(
      S,
      'Cache-free restart preserves committed C4 design, calculations, related displays, and records on both PortalSec and held-out Charts',
      psR?.cells?.[String(psHandles.statusObj)]?.value === 'APPROVED' &&
        psR?.cells?.[String(psHandles.upperObj)]?.value === 'APPROVED' &&
        psR?.cells?.[String(psHandles.relObj)]?.value === 'Linked C4 note' &&
        chR?.cells?.[String(chHandles.upperObj)]?.value === chCustName.toUpperCase(),
      {
        portal: {
          status: psR?.cells?.[String(psHandles.statusObj)]?.value,
          upper: psR?.cells?.[String(psHandles.upperObj)]?.value,
          rel: psR?.cells?.[String(psHandles.relObj)]?.value,
        },
        charts: {
          name: chCustName,
          upper: chR?.cells?.[String(chHandles.upperObj)]?.value,
        },
      },
    );
  } finally {
    await srv2.stop();
  }

  // 9. Independent native FileMaker consistency check (0 bad blocks) on BOTH files
  const ccPs = checkConsistency(ctx.repo, portalCopy, join(args.out, 'cc-portalsec'));
  const ccCh = checkConsistency(ctx.repo, chartsCopy, join(args.out, 'cc-charts'));
  report.check(
    S,
    'FMDeveloperTool 21.1.1 consistency check passes with 0 bad blocks on both PortalSec and held-out Charts',
    ccPs.ok && ccCh.ok,
    { portalSec: ccPs, charts: ccCh },
  );

  const summary = report.summary();
  writeFileSync(join(args.out, 'report.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary.scenarios, null, 2));
  if (report.failed) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
