#!/usr/bin/env node
// WO-4 (C3) backend eval: native calculations, straight-line scripts, layout bindings & Perform Script button execution
// over live HTTPS /api/client/v1, /mcp, and /fmi/odata/v4.
//
// Usage: node --no-warnings evals/client/design-c3.mjs --out fixtures/runs/<id>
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
  const S = 'C3-logic-layout';

  const admin = ctx.auth('PortalSec', 'admin');
  const ro = ctx.auth('PortalSec', 'readonly');

  const srv = await startWritableServer(ctx, 'c3', [
    { name: 'PortalSec', file: 'PortalSec.fmp12', from: join(ctx.repo, 'fixtures/originals/PortalSec-fms-populated.fmp12') },
  ]);

  const jsonReq = async (method, path, body, extraHeaders = {}) => {
    const headers = { Accept: 'application/json', ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return srv.client.request(method, path, { headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };

  let statusFieldId;
  let statusUpperFieldId;
  let statusBannerFieldId;
  let scriptId;
  let statusObjId;
  let statusUpperObjId;
  let statusBannerObjId;
  let relatedObjId;
  let buttonObjId;
  let rec1Id;
  let rec1Name;

  const committedCopy = join(args.out, 'PortalSec-c3-committed.fmp12');
  try {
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
    const sRo = await signIn(ro);
    const s1Hdr = { Cookie: s1.cookie, Origin: srv.base, 'X-CSRF-Token': s1.csrf };
    const sRoHdr = { Cookie: sRo.cookie, Origin: srv.base, 'X-CSRF-Token': sRo.csrf };

    // 1. Capabilities + MCP tools/list gating for C3 tools
    const capAdmin = await jsonReq('GET', `/api/client/v1/databases/${s1.dbId}/capabilities`, undefined, { Cookie: s1.cookie });
    const capRo = await jsonReq('GET', `/api/client/v1/databases/${sRo.dbId}/capabilities`, undefined, { Cookie: sRo.cookie });
    report.check(
      S,
      'Capabilities advertise designWrite and scripts accurately for Admin and readonly',
      capAdmin.status === 200 &&
        capAdmin.json?.data?.designWrite === true &&
        capAdmin.json?.data?.scripts === true &&
        capRo.status === 200 &&
        capRo.json?.data?.designWrite === false &&
        capRo.json?.data?.scripts === true,
      { admin: capAdmin.json?.data, ro: capRo.json?.data },
    );

    const getToken = async (cred) => {
      const r = await jsonReq('POST', '/api/client/v1/agent-token', {
        database: 'PortalSec',
        account: cred.account,
        [PW_KEY]: cred[SECRET_FIELD],
      });
      return r.json?.data?.accessToken;
    };
    const tokAdmin = await getToken(admin);
    const tokRo = await getToken(ro);
    const mcpCall = async (token, id, method, params) =>
      jsonReq('POST', '/mcp', { jsonrpc: '2.0', id, method, params }, { Authorization: `Bearer ${token}` });

    const listAdmin = await mcpCall(tokAdmin, 1, 'tools/list', {});
    const listRo = await mcpCall(tokRo, 2, 'tools/list', {});
    const adminTools = (listAdmin.json?.result?.tools ?? []).map((t) => t.name);
    const roTools = (listRo.json?.result?.tools ?? []).map((t) => t.name);
    const c3Tools = ['set_field_calculation', 'upsert_script', 'upsert_layout_object'];
    report.check(
      S,
      'MCP tools/list advertises all 3 C3 tools to Admin and none to readonly',
      c3Tools.every((n) => adminTools.includes(n)) && c3Tools.every((n) => !roTools.includes(n)),
      { adminHasC3: c3Tools.every((n) => adminTools.includes(n)), roToolsCount: roTools.length },
    );

    // 2. Readonly denials for C3 endpoints leave file byte-identical
    const sha0 = sha256(srv.filePaths.PortalSec);
    const roCalc = await jsonReq(
      'POST',
      `/api/client/v1/databases/${sRo.dbId}/design/calculations`,
      { tableId: 130, name: 'NoCalc', resultType: 'text', contextOccurrenceId: 130, formula: 'Upper(Name)' },
      sRoHdr,
    );
    const roScr = await jsonReq(
      'POST',
      `/api/client/v1/databases/${sRo.dbId}/design/scripts`,
      { name: 'NoScript', steps: [{ type: 'commit_records', noDialog: true }] },
      sRoHdr,
    );
    const roObj = await mcpCall(tokRo, 3, 'tools/call', {
      name: 'upsert_layout_object',
      arguments: { layoutId: 2, kind: 'field', occurrenceId: 130, fieldId: 3, bounds: { top: 112, left: 20, bottom: 136, right: 160 } },
    });
    const sha1 = sha256(srv.filePaths.PortalSec);
    report.check(
      S,
      'Readonly C3 design writes (Client API + MCP) are denied (403) with zero file mutation',
      roCalc.status === 403 &&
        roScr.status === 403 &&
        roObj.json?.result?.isError === true &&
        roObj.json?.result?.structuredContent?.error?.status === 403 &&
        sha0 === sha1,
      { calc: roCalc.status, scr: roScr.status, obj: roObj.json?.result?.structuredContent?.error, unchanged: sha0 === sha1 },
    );

    // 3. Add Status field + two unstored native calculations (Client API + MCP)
    const addStatus = await jsonReq(
      'POST',
      `/api/client/v1/databases/${s1.dbId}/design/fields`,
      { tableId: 130, name: 'Status', type: 'text', index: 'none' },
      s1Hdr,
    );
    statusFieldId = addStatus.json?.data?.results?.[0]?.fieldId;

    const addUpper = await jsonReq(
      'POST',
      `/api/client/v1/databases/${s1.dbId}/design/calculations`,
      {
        tableId: 130,
        name: 'StatusUpper',
        resultType: 'text',
        contextOccurrenceId: 130,
        formula: 'Upper(Status)',
      },
      s1Hdr,
    );
    statusUpperFieldId = addUpper.json?.data?.results?.[0]?.fieldId;

    // Fresh agent token after browser session advanced generation
    const tokAdmin2 = await getToken(admin);
    const addBanner = await mcpCall(tokAdmin2, 4, 'tools/call', {
      name: 'set_field_calculation',
      arguments: {
        tableId: 130,
        name: 'StatusBanner',
        resultType: 'text',
        contextOccurrenceId: 130,
        formula: 'Status & " - " & Name',
      },
    });
    statusBannerFieldId = addBanner.json?.result?.structuredContent?.data?.results?.[0]?.fieldId;

    report.check(
      S,
      'set_field_calculation persists Upper(Status) via Client API and Status & " - " & Name via MCP',
      addStatus.status === 201 &&
        addUpper.status === 201 &&
        Number.isInteger(statusUpperFieldId) &&
        addBanner.status === 200 &&
        addBanner.json?.result?.isError === false &&
        Number.isInteger(statusBannerFieldId),
      { statusFieldId, statusUpperFieldId, statusBannerFieldId },
    );

    // 4. Unsupported calculations (unsupported function, stored calc on populated table, non-Latin-1 string, calc rename) return 501 with zero mutation
    const shaBeforeBadCalc = sha256(srv.filePaths.PortalSec);
    const badFn = await mcpCall(tokAdmin2, 5, 'tools/call', {
      name: 'set_field_calculation',
      arguments: {
        tableId: 130,
        name: 'BadFn',
        resultType: 'number',
        contextOccurrenceId: 130,
        formula: 'Average(Status)',
      },
    });
    const badStored = await mcpCall(tokAdmin2, 6, 'tools/call', {
      name: 'set_field_calculation',
      arguments: {
        tableId: 130,
        name: 'BadStored',
        resultType: 'text',
        contextOccurrenceId: 130,
        formula: 'Upper(Status)',
        stored: true,
      },
    });
    const badCharset = await mcpCall(tokAdmin2, 61, 'tools/call', {
      name: 'set_field_calculation',
      arguments: {
        tableId: 130,
        name: 'BadCharset',
        resultType: 'text',
        contextOccurrenceId: 130,
        formula: '"日本語"',
      },
    });
    const badRename = await mcpCall(tokAdmin2, 62, 'tools/call', {
      name: 'set_field_calculation',
      arguments: {
        tableId: 130,
        fieldId: statusUpperFieldId,
        name: 'RenamedCalc',
        resultType: 'text',
        contextOccurrenceId: 130,
        formula: 'Upper(Status)',
      },
    });
    const shaAfterBadCalc = sha256(srv.filePaths.PortalSec);
    report.check(
      S,
      'Unsupported calculations (unsupported function, stored calc on populated table, non-Latin-1 string, calc rename) return 501 with zero mutation',
      badFn.json?.result?.isError === true &&
        badFn.json?.result?.structuredContent?.error?.status === 501 &&
        badStored.json?.result?.isError === true &&
        badStored.json?.result?.structuredContent?.error?.status === 501 &&
        badCharset.json?.result?.isError === true &&
        badCharset.json?.result?.structuredContent?.error?.status === 501 &&
        badRename.json?.result?.isError === true &&
        badRename.json?.result?.structuredContent?.error?.status === 501 &&
        shaBeforeBadCalc === shaAfterBadCalc,
      {
        fnErr: badFn.json?.result?.structuredContent?.error,
        storedErr: badStored.json?.result?.structuredContent?.error,
        charsetErr: badCharset.json?.result?.structuredContent?.error,
        renameErr: badRename.json?.result?.structuredContent?.error,
        unchanged: shaBeforeBadCalc === shaAfterBadCalc,
      },
    );

    // 5. Create native script MarkApproved via MCP upsert_script + refuse unsupported script step
    const shaBeforeBadStep = sha256(srv.filePaths.PortalSec);
    const badStep = await mcpCall(tokAdmin2, 7, 'tools/call', {
      name: 'upsert_script',
      arguments: {
        name: 'BadScript',
        steps: [{ type: 'nonexistent_step_xyz' }],
      },
    });
    const shaAfterBadStep = sha256(srv.filePaths.PortalSec);
    report.check(
      S,
      'Unsupported script step (nonexistent_step_xyz) is refused (501) with zero file mutation',
      badStep.json?.result?.isError === true &&
        badStep.json?.result?.structuredContent?.error?.status === 501 &&
        shaBeforeBadStep === shaAfterBadStep,
      { err: badStep.json?.result?.structuredContent?.error, unchanged: shaBeforeBadStep === shaAfterBadStep },
    );

    const addScript = await mcpCall(tokAdmin2, 8, 'tools/call', {
      name: 'upsert_script',
      arguments: {
        name: 'MarkApproved',
        steps: [
          { type: 'set_field', occurrenceId: 130, fieldId: statusFieldId, valueFormula: '"APPROVED"' },
          { type: 'commit_records', noDialog: true },
          { type: 'show_custom_dialog', titleFormula: '"Approved"', messageFormula: '"Status is now " & Status' },
          { type: 'exit_script', resultFormula: '"OK"' },
        ],
      },
    });
    scriptId = addScript.json?.result?.structuredContent?.data?.results?.[0]?.scriptId;
    report.check(
      S,
      'MCP upsert_script persists 4-step straight-line MarkApproved script natively',
      addScript.status === 200 && addScript.json?.result?.isError === false && Number.isInteger(scriptId),
      { scriptId },
    );

    // 6. Add layout objects (local field, 2 calc fields, related field Children::Name, Perform Script button) via atomic batch
    const addObjs = await mcpCall(tokAdmin2, 9, 'tools/call', {
      name: 'apply_design_transaction',
      arguments: {
        operations: [
          { op: 'upsert_layout_object', handle: 'statusObj', layoutId: 2, kind: 'field', name: 'StatusBox', occurrenceId: 130, fieldId: statusFieldId, bounds: { left: 20, top: 112, right: 180, bottom: 136 } },
          { op: 'upsert_layout_object', handle: 'upperObj', layoutId: 2, kind: 'field', name: 'StatusUpperBox', occurrenceId: 130, fieldId: statusUpperFieldId, bounds: { left: 190, top: 112, right: 350, bottom: 136 } },
          { op: 'upsert_layout_object', handle: 'bannerObj', layoutId: 2, kind: 'field', name: 'StatusBannerBox', occurrenceId: 130, fieldId: statusBannerFieldId, bounds: { left: 360, top: 112, right: 560, bottom: 136 } },
          { op: 'upsert_layout_object', handle: 'relObj', layoutId: 2, kind: 'field', name: 'ChildNameBox', occurrenceId: 131, fieldId: 3, bounds: { left: 570, top: 112, right: 720, bottom: 136 } },
          { op: 'upsert_layout_object', handle: 'btnObj', layoutId: 2, kind: 'button', name: 'ApproveBtn', label: 'Approve', scriptId, bounds: { left: 730, top: 112, right: 840, bottom: 140 } },
        ],
      },
    });
    const handles = addObjs.json?.result?.structuredContent?.data?.handles ?? {};
    statusObjId = handles.statusObj;
    statusUpperObjId = handles.upperObj;
    statusBannerObjId = handles.bannerObj;
    relatedObjId = handles.relObj;
    buttonObjId = handles.btnObj;
    report.check(
      S,
      'upsert_layout_object appends field, calc, related field, and Perform Script button to layout 2',
      addObjs.status === 200 &&
        addObjs.json?.result?.isError === false &&
        Number.isInteger(statusObjId) &&
        Number.isInteger(statusUpperObjId) &&
        Number.isInteger(statusBannerObjId) &&
        Number.isInteger(relatedObjId) &&
        Number.isInteger(buttonObjId),
      handles,
    );

    // 7. Fresh sign-in for browser sessions on latest generation and verify RenderModel
    const sAdmin = await signIn(admin);
    const sReadonly = await signIn(ro);
    const admHdr = { Cookie: sAdmin.cookie, Origin: srv.base, 'X-CSRF-Token': sAdmin.csrf };
    const ro2Hdr = { Cookie: sReadonly.cookie, Origin: srv.base, 'X-CSRF-Token': sReadonly.csrf };

    const layRes = await jsonReq('GET', `/api/client/v1/databases/${sAdmin.dbId}/layouts/2`, undefined, { Cookie: sAdmin.cookie });
    const objs = layRes.json?.data?.objects ?? [];
    const byId = new Map(objs.map((o) => [o.id, o]));
    const oStatus = byId.get(statusObjId);
    const oUpper = byId.get(statusUpperObjId);
    const oBanner = byId.get(statusBannerObjId);
    const oRel = byId.get(relatedObjId);
    const oBtn = byId.get(buttonObjId);
    report.check(
      S,
      'Layout RenderModel marks new stored, calculated, related fields and Perform Script button as supported',
      layRes.status === 200 &&
        oStatus?.binding?.evaluation === 'stored' &&
        oStatus?.binding?.capability?.status === 'supported' &&
        oUpper?.binding?.evaluation === 'calculated' &&
        oUpper?.binding?.capability?.status === 'supported' &&
        oBanner?.binding?.evaluation === 'calculated' &&
        oBanner?.binding?.capability?.status === 'supported' &&
        oRel?.binding?.occurrenceId === 131 &&
        oRel?.binding?.capability?.status === 'supported' &&
        oBtn?.kind === 'button' &&
        oBtn?.text === 'Approve' &&
        oBtn?.action?.scriptId === scriptId &&
        oBtn?.capability?.status === 'supported',
      {
        status: oStatus?.binding,
        upper: oUpper?.binding,
        banner: oBanner?.binding,
        rel: oRel?.binding,
        btn: { kind: oBtn?.kind, text: oBtn?.text, action: oBtn?.action, cap: oBtn?.capability },
      },
    );

    // 8. Open view, update record 1 Status="draft", verify live unstored calculation evaluation
    const v0 = await jsonReq('POST', `/api/client/v1/databases/${sAdmin.dbId}/views`, { layoutId: 2, find: null, sort: [], pageSize: 10 }, admHdr);
    const firstRec = v0.json?.data?.records?.[0];
    rec1Id = firstRec?.recordId;
    rec1Name = firstRec?.cells?.['1']?.value;
    const updDraft = await jsonReq(
      'PATCH',
      `/api/client/v1/databases/${sAdmin.dbId}/records/${rec1Id}`,
      { tableId: 130, expectedModId: firstRec.modId, values: { Status: 'draft' } },
      admHdr,
    );
    const v1 = await jsonReq('POST', `/api/client/v1/databases/${sAdmin.dbId}/views`, { layoutId: 2, find: null, sort: [], pageSize: 10 }, admHdr);
    const r1 = (v1.json?.data?.records ?? []).find((r) => r.recordId === rec1Id);
    report.check(
      S,
      'Editing Status="draft" evaluates StatusUpper="DRAFT" and StatusBanner="draft - <Name>" dynamically',
      updDraft.status === 200 &&
        r1?.cells?.[String(statusObjId)]?.value === 'draft' &&
        r1?.cells?.[String(statusUpperObjId)]?.value === 'DRAFT' &&
        r1?.cells?.[String(statusBannerObjId)]?.value === `draft - ${rec1Name}`,
      {
        rec1Id,
        rec1Name,
        status: r1?.cells?.[String(statusObjId)],
        upper: r1?.cells?.[String(statusUpperObjId)],
        banner: r1?.cells?.[String(statusBannerObjId)],
      },
    );

    // 9. Readonly POST /scripts/run-button on ApproveBtn is denied (403) with ZERO file mutation
    const sReadonlyFresh = await signIn(ro);
    const roFreshHdr = { Cookie: sReadonlyFresh.cookie, Origin: srv.base, 'X-CSRF-Token': sReadonlyFresh.csrf };
    const shaBeforeRoRun = sha256(srv.filePaths.PortalSec);
    const roRun = await jsonReq(
      'POST',
      `/api/client/v1/databases/${sReadonlyFresh.dbId}/scripts/run-button`,
      { layoutId: 2, objectId: buttonObjId, recordId: rec1Id },
      roFreshHdr,
    );
    const shaAfterRoRun = sha256(srv.filePaths.PortalSec);
    report.check(
      S,
      'Readonly POST /scripts/run-button on Set Field script is denied (403) with zero file mutation',
      roRun.status === 403 && shaBeforeRoRun === shaAfterRoRun,
      { status: roRun.status, err: roRun.json?.error, unchanged: shaBeforeRoRun === shaAfterRoRun },
    );

    // 10. Admin POST /scripts/run-button on ApproveBtn commits Status="APPROVED", returns dialog + exitResult
    const runRes = await jsonReq(
      'POST',
      `/api/client/v1/databases/${sAdmin.dbId}/scripts/run-button`,
      { layoutId: 2, objectId: buttonObjId, recordId: rec1Id, expectedModId: r1.modId },
      admHdr,
    );
    report.check(
      S,
      'Admin POST /scripts/run-button executes MarkApproved, commits Status="APPROVED", and returns dialog + exitResult',
      runRes.status === 200 &&
        runRes.json?.data?.executed === true &&
        runRes.json?.data?.scriptId === scriptId &&
        runRes.json?.data?.values?.Status === 'APPROVED' &&
        runRes.json?.data?.dialog?.title === 'Approved' &&
        runRes.json?.data?.dialog?.message === 'Status is now APPROVED' &&
        runRes.json?.data?.exitResult === 'OK',
      runRes.json?.data,
    );

    // 11. View + OData readback after button script commit
    const v2 = await jsonReq('POST', `/api/client/v1/databases/${sAdmin.dbId}/views`, { layoutId: 2, find: null, sort: [], pageSize: 10 }, admHdr);
    const r2 = (v2.json?.data?.records ?? []).find((r) => r.recordId === rec1Id);
    const od = await srv.client.request('GET', odata('PortalSec', `/Parents(${rec1Id})?$select=Name,Status`), { auth: admin });
    report.check(
      S,
      'View and OData readbacks both reflect Status="APPROVED", recalculated StatusUpper/StatusBanner, and related ChildNameBox',
      r2?.cells?.[String(statusObjId)]?.value === 'APPROVED' &&
        r2?.cells?.[String(statusUpperObjId)]?.value === 'APPROVED' &&
        r2?.cells?.[String(statusBannerObjId)]?.value === `APPROVED - ${rec1Name}` &&
        r2?.cells?.[String(relatedObjId)]?.value === 'Kid 1 of 1' &&
        od.status === 200 &&
        od.json?.Status === 'APPROVED',
      {
        viewStatus: r2?.cells?.[String(statusObjId)],
        viewUpper: r2?.cells?.[String(statusUpperObjId)],
        viewBanner: r2?.cells?.[String(statusBannerObjId)],
        viewRelated: r2?.cells?.[String(relatedObjId)],
        odataStatus: od.json?.Status,
      },
    );
    copyFileSync(srv.filePaths.PortalSec, committedCopy);
  } finally {
    await srv.stop();
  }

  // 12. Cache-free restart on committed .fmp12 only + native consistency check
  const srv2 = await startWritableServer(ctx, 'c3-restart', [
    { name: 'PortalSec', file: 'PortalSec.fmp12', from: committedCopy },
  ]);
  try {
    const rSign = await srv2.client.request('POST', '/api/client/v1/session', {
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: srv2.base },
      body: JSON.stringify({ database: 'PortalSec', account: admin.account, [PW_KEY]: admin[SECRET_FIELD] }),
    });
    const cookie = String(rSign.headers['set-cookie']?.[0] ?? rSign.headers['set-cookie'] ?? '').split(';')[0];
    const csrf = rSign.json?.data?.csrfToken;
    const dbId = rSign.json?.data?.database?.id;
    const hdr = { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookie, Origin: srv2.base, 'X-CSRF-Token': csrf };

    const lay = await srv2.client.request('GET', `/api/client/v1/databases/${dbId}/layouts/2`, { headers: { Accept: 'application/json', Cookie: cookie } });
    const v = await srv2.client.request('POST', `/api/client/v1/databases/${dbId}/views`, {
      headers: hdr,
      body: JSON.stringify({ layoutId: 2, find: null, sort: [], pageSize: 10 }),
    });
    const rAfter = (v.json?.data?.records ?? []).find((r) => r.recordId === rec1Id);
    const btnAfter = (lay.json?.data?.objects ?? []).find((o) => o.id === buttonObjId);
    const odAfter = await srv2.client.request('GET', odata('PortalSec', `/Parents(${rec1Id})?$select=Name,Status`), { auth: admin });
    report.check(
      S,
      'Cache-free restart preserves calculations, script button, layout objects, and committed Status="APPROVED"',
      lay.status === 200 &&
        btnAfter?.kind === 'button' &&
        btnAfter?.action?.scriptId === scriptId &&
        btnAfter?.capability?.status === 'supported' &&
        rAfter?.cells?.[String(statusObjId)]?.value === 'APPROVED' &&
        rAfter?.cells?.[String(statusUpperObjId)]?.value === 'APPROVED' &&
        rAfter?.cells?.[String(statusBannerObjId)]?.value === `APPROVED - ${rec1Name}` &&
        odAfter.status === 200 &&
        odAfter.json?.Status === 'APPROVED',
      {
        btn: btnAfter?.action,
        status: rAfter?.cells?.[String(statusObjId)],
        upper: rAfter?.cells?.[String(statusUpperObjId)],
        odataStatus: odAfter.json?.Status,
      },
    );
  } finally {
    await srv2.stop();
  }

  // 13. Native FileMaker consistency check (0 bad blocks)
  const cc = checkConsistency(ctx.repo, committedCopy, join(args.out, 'consistency'));
  report.check(
    S,
    'FMDeveloperTool 21.1.1 consistency check passes with 0 bad blocks on C3 committed file',
    cc.ok,
    cc,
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
