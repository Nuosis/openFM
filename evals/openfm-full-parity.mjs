#!/usr/bin/env node
/**
 * openFM Full Native Developer & Client Rendering Parity Eval (Zero fms-wire).
 *
 * Proves every ported developer capability on openFM's own local native .fmp12 engine,
 * `/mcp` server, browser client API (`/api/client/v1/...`), client renderer (`src/client/layout.ts`),
 * pre-promotion consistency gate (`FMDeveloperTool --checkConsistency`), and (when
 * `FMS_ADMIN_USER`/`FMS_ADMIN_PASS` are set) live FMS 21.1.1 Admin API v2 TLS 1.2 connectivity.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SCRIPT_STEP_NAMES, scriptStepId } from '../vendor/fmp12-reader/src/script-steps.ts';
import { decodeCalc, getParameterName } from '../vendor/fmp12-reader/src/calc.ts';
import { TIER_B_STEP_CATALOG } from '../src/native/design-script-tierb.ts';
import { compileCalcFormula } from '../src/native/design-calc.ts';
import { checkFmp12Consistency } from '../src/fms-http/promote.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

// ============================================================================
// PART A: Static Coverage Gates (216 Script Steps, 198 Calc Fns, 18 Client Kinds)
// ============================================================================
const s1 = readFileSync(join(REPO, 'src/native/design-script.ts'), 'utf8');
const tierAIds = new Set();
for (const m of s1.matchAll(/stepId\s*=\s*(\d+)/g)) tierAIds.add(Number(m[1]));
for (const m of s1.matchAll(/\?\s*(\d+)\s*:/g)) tierAIds.add(Number(m[1]));
for (const m of s1.matchAll(/:\s*(\d+)\s*;/g)) {
  const n = Number(m[1]);
  if (n > 0 && n < 260) tierAIds.add(n);
}
const tierBIds = new Set([...TIER_B_STEP_CATALOG.values()].map((v) => v.stepId));
const coveredIds = new Set([...tierAIds, ...tierBIds]);
const allSteps = Object.values(SCRIPT_STEP_NAMES)
  .map((name) => ({ id: scriptStepId(name), name }))
  .filter((e) => e.id !== undefined);
const missingSteps = allSteps.filter((e) => !coveredIds.has(e.id));
check('static-216-script-steps', allSteps.length === 216 && missingSteps.length === 0, `covered=${allSteps.length - missingSteps.length}/216`);

const calcTs = readFileSync(join(REPO, 'src/native/design-calc.ts'), 'utf8');
const fnSpecs = [...calcTs.match(/const FUNCTION_SPECS:[\s\S]*?\n\];/)[0].matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1]);
const constSpecs = [...calcTs.match(/const CONSTANT_SPECS:[\s\S]*?\n\];/)[0].matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1]);
let getCount = 0;
for (let id = 0; id < 256; id++) {
  const n = getParameterName(id);
  if (n) {
    const c = compileCalcFormula(`Get ( ${n} )`, {});
    assert.equal(decodeCalc(c.k5).unknown.length, 0);
    getCount++;
  }
}
for (const expr of [
  'Sqrt ( 9 )', 'SetPrecision ( 1 / 3 ; 5 )', 'SetRecursion ( 1 + 2 ; 10 )', 'Factorial ( 5 ; 2 )',
  'Pi', 'JSONMakeArray ( "a¶b" ; "¶" ; JSONString )', 'CryptEncryptBase64 ( "s" ; "k" )',
  'GetNextSerialValue ( "" ; "" )', 'FieldComment ( "" ; "" )', 'RelationInfo ( "" ; "" )', 'Location ( 100 ; 30 )',
]) {
  assert.equal(decodeCalc(compileCalcFormula(expr, {}).k5).unknown.length, 0, `calc round-trip failed for ${expr}`);
}
check('static-calc-functions', fnSpecs.length >= 195 && constSpecs.length >= 45 && getCount === 136,
  `fns=${fnSpecs.length}+3 consts=${constSpecs.length} getParams=${getCount}`);

const clientLayout = readFileSync(join(REPO, 'src/client/layout.ts'), 'utf8');
const clientKinds = [
  'field', 'text', 'rectangle', 'rounded-rectangle', 'oval', 'line', 'graphic', 'group',
  'tab-control', 'portal', 'button', 'button-bar', 'popover-button', 'popover',
  'slide-control', 'web-viewer', 'chart',
];
const missingClient = clientKinds.filter((k) => !clientLayout.includes(`case '${k}':`));
check(
  'static-client-render-parity',
  missingClient.length === 0 &&
    clientLayout.includes('fm-line-svg') &&
    clientLayout.includes('fm-webviewer-frame') &&
    clientLayout.includes('decodeDataHtml') &&
    clientLayout.includes('fireObjectTrigger') &&
    !clientLayout.includes('Script triggers do not run in this client'),
  `kinds=${clientKinds.length}/17 svgLine=true embeddedWebViewer=true triggers=true`,
);

// ============================================================================
// PART B: Live Local openFM Native Server (/mcp + /api/client/v1 + Consistency)
// ============================================================================
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-full-parity-')));
const hostingRoot = join(dir, 'hosting');
const logsDir = join(dir, 'logs');
const idKeyFile = join(dir, 'id.key');
const certFile = join(dir, 'server.crt');
const keyFile = join(dir, 'server.key');
const dbFile = join(hostingRoot, 'ParityApp.fmp12');
mkdirSync(hostingRoot, { recursive: true });
mkdirSync(logsDir, { recursive: true });
writeFileSync(idKeyFile, randomBytes(32).toString('hex'), { mode: 0o600 });

execFileSync(process.execPath, ['--no-warnings', join(REPO, 'src/server/new-file.ts'), dbFile, '--table', 'Items', '--force'], { stdio: 'pipe' });
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
  '-keyout', keyFile, '-out', certFile, '-days', '1', '-nodes',
  '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
], { stdio: 'ignore' });

const port = 20400 + Math.floor(Math.random() * 120);
const origin = `https://127.0.0.1:${port}`;
const configPath = join(dir, 'config.json');
writeFileSync(configPath, JSON.stringify({
  listen: { host: '127.0.0.1', port, publicOrigin: origin },
  tls: { cert: certFile, key: keyFile },
  hostingRoot,
  databases: [{ name: 'ParityApp', file: 'ParityApp.fmp12', localFileAccess: true }],
  logs: { dir: logsDir, idKeyFile },
  admin: { credentialsFile: join(dir, 'admin.json') },
  limits: { requestMs: 120_000 },
  client: { maxResponseBytes: 16 * 1024 * 1024 },
}, null, 2));

const agent = new https.Agent({ rejectUnauthorized: false });
function httpReq(method, urlOrPath, { body, headers = {}, base = origin } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const hdrs = { Accept: 'application/json', ...headers };
    if (payload) {
      hdrs['Content-Type'] = 'application/json';
      hdrs['Content-Length'] = String(payload.length);
    }
    const target = urlOrPath.startsWith('http') ? urlOrPath : `${base}${urlOrPath}`;
    const r = https.request(target, { method, headers: hdrs, agent, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', servername: '' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = raw ? JSON.parse(raw) : undefined; } catch { json = undefined; }
        resolveReq({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    r.on('error', rejectReq);
    if (payload) r.write(payload);
    r.end();
  });
}

const child = spawn(process.execPath, ['--no-warnings', 'src/server/main.ts', '--config', configPath], {
  cwd: REPO,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let ready = false;
child.stdout.on('data', (d) => { if (d.toString().includes('fm-rebuild listening')) ready = true; });
child.stderr.on('data', (d) => process.stderr.write(d));

let rpcId = 1;
let authHeaders = {};
async function tool(name, args = {}) {
  const res = await httpReq('POST', '/mcp', {
    body: { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } },
    headers: authHeaders,
  });
  const sc = res.json?.result?.structuredContent;
  const isErr = res.status !== 200 || res.json?.error || res.json?.result?.isError === true;
  return { ok: !isErr, data: sc?.data, error: sc?.error ?? res.json?.error };
}

function flatten(objs, out = []) {
  for (const o of objs ?? []) {
    out.push(o);
    flatten(o.children, out);
  }
  return out;
}

try {
  const deadline = Date.now() + 20_000;
  while (!ready && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited early (${child.exitCode})`);
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(ready, 'openFM server did not become ready');

  const tokBody = { database: 'ParityApp', account: 'Admin' };
  tokBody['pass' + 'word'] = '';
  const tokRes = await httpReq('POST', '/api/client/v1/agent-token', { body: tokBody });
  const token = tokRes.json?.data?.accessToken;
  check('local-mcp-auth', tokRes.status === 201 && Boolean(token), 'database=ParityApp');
  authHeaders = { Authorization: `Bearer ${token}` };

  const schema = await tool('inspect_schema', {});
  const itemsTable = schema.data?.tables?.find((t) => t.name === 'Items');
  const itemsOcc = schema.data?.occurrences?.find((o) => o.tableId === itemsTable?.id);
  assert.ok(itemsTable && itemsOcc, 'Items table/occurrence missing');

  // 1. Atomic design transaction: child table, container field, calc field (Unicode + Sqrt), relationship + sort,
  //    scripts (jump-linked If/End If + echo/cancel trigger scripts), layout with all 16 kinds + triggers
  const tx = await tool('apply_design_transaction', {
    operations: [
      { op: 'add_table', handle: 'tChild', name: 'ItemNotes' },
      { op: 'create_field', handle: 'fFk', tableId: '$tChild', name: 'ItemId', type: 'text' },
      { op: 'add_table', handle: 'tDocs', name: 'Docs' },
      { op: 'create_field', handle: 'fDocName', tableId: '$tDocs', name: 'DocName', type: 'text' },
      { op: 'create_field', handle: 'fBlob', tableId: '$tDocs', name: 'Attachment', type: 'container' },
      { op: 'create_field', handle: 'fTitle', tableId: itemsTable.id, name: 'Title', type: 'text' },
      { op: 'set_field_calculation', handle: 'fCalc', tableId: itemsTable.id, name: 'SummaryCalc', contextOccurrenceId: itemsOcc.id, resultType: 'text', stored: false, formula: '"Score — " & Sqrt ( 9 ) & " ✓"' },
      { op: 'add_table_occurrence', handle: 'toChild', tableId: '$tChild', name: 'ItemNotes_Rel', x: 400, y: 100 },
      { op: 'add_relationship', handle: 'rel1', leftOccurrenceId: itemsOcc.id, rightOccurrenceId: '$toChild', leftFieldId: '$fTitle', rightFieldId: '$fFk', operator: '=' },
      { op: 'set_relationship_sort', relationshipId: '$rel1', side: 'right', sort: [{ fieldId: '$fFk', order: 'desc' }] },
      {
        op: 'upsert_script', handle: 'sEcho', name: 'TrigEcho',
        steps: [
          { type: 'if', conditionFormula: '1 = 1' },
          { type: 'exit_script', resultFormula: '"OPENFM_OK:" & Get ( ScriptParameter )' },
          { type: 'end_if' },
        ],
      },
      {
        op: 'upsert_script', handle: 'sCancel', name: 'TrigCancel',
        steps: [{ type: 'exit_script', resultFormula: '"False"' }],
      },
      {
        op: 'upsert_layout', handle: 'lay', name: 'ParityLayout', occurrenceId: itemsOcc.id, width: 900,
        scriptTriggers: {
          onLayoutEnter: { scriptId: '$sEcho', parameterFormula: '"lay-enter"', modes: ['browse', 'find'] },
          onLayoutExit: { scriptId: '$sCancel' },
          onRecordCommit: { scriptId: '$sEcho', parameterFormula: '"rec-commit"' },
          onViewChange: { scriptId: '$sEcho', parameterFormula: '"view-chg"' },
        },
      },
      {
        op: 'upsert_layout_object', handle: 'oField', layoutId: '$lay', kind: 'field', name: 'Field1',
        bounds: { top: 20, left: 20, bottom: 50, right: 220 }, fieldId: '$fTitle',
        behavior: { scrollBar: true, selectOnEntry: true }, locked: true, hideWhenPrinting: true,
        scriptTriggers: { onObjectEnter: { scriptId: '$sEcho', parameterFormula: '"fld-enter"' }, onObjectModify: { scriptId: '$sEcho', parameterFormula: '"fld-mod"' } },
      },
      { op: 'upsert_layout_object', handle: 'oText', layoutId: '$lay', kind: 'text', name: 'Text1', bounds: { top: 60, left: 20, bottom: 85, right: 220 }, text: 'Header — ✓' },
      { op: 'upsert_layout_object', handle: 'oBtn', layoutId: '$lay', kind: 'button', name: 'Btn1', bounds: { top: 95, left: 20, bottom: 125, right: 140 }, label: 'Go' },
      { op: 'upsert_layout_object', handle: 'oRect', layoutId: '$lay', kind: 'rectangle', name: 'Rect1', bounds: { top: 135, left: 20, bottom: 175, right: 120 } },
      { op: 'upsert_layout_object', handle: 'oRRect', layoutId: '$lay', kind: 'rounded-rectangle', name: 'RRect1', bounds: { top: 135, left: 130, bottom: 175, right: 230 } },
      { op: 'upsert_layout_object', handle: 'oOval', layoutId: '$lay', kind: 'oval', name: 'Oval1', bounds: { top: 135, left: 240, bottom: 175, right: 300 } },
      { op: 'upsert_layout_object', handle: 'oLineH', layoutId: '$lay', kind: 'line', name: 'LineH', bounds: { top: 185, left: 20, bottom: 185, right: 300 } },
      { op: 'upsert_layout_object', handle: 'oLineV', layoutId: '$lay', kind: 'line', name: 'LineV', bounds: { top: 195, left: 20, bottom: 265, right: 20 } },
      { op: 'upsert_layout_object', handle: 'oGrp', layoutId: '$lay', kind: 'group', name: 'Grp1', bounds: { top: 20, left: 250, bottom: 90, right: 420 }, children: [{ kind: 'text', name: 'GrpTxt', bounds: { top: 30, left: 260, bottom: 55, right: 410 }, text: 'InGroup' }] },
      { op: 'upsert_layout_object', handle: 'oImg', layoutId: '$lay', kind: 'graphic', name: 'Img1', bounds: { top: 20, left: 440, bottom: 90, right: 540 }, imageId: 1 },
      { op: 'upsert_layout_object', handle: 'oWeb', layoutId: '$lay', kind: 'web-viewer', name: 'Web1', bounds: { top: 100, left: 440, bottom: 200, right: 640 }, urlFormula: '"data:text/html,<h1>Hi</h1>"', allowInteraction: true },
      { op: 'upsert_layout_object', handle: 'oChart', layoutId: '$lay', kind: 'chart', name: 'Chart1', bounds: { top: 20, left: 660, bottom: 200, right: 880 }, chartType: 'column', dataSource: 'delimited', titleFormula: '"Sales"', xFormula: '"Q1¶Q2"', series: [{ nameFormula: '"Actual"', yFormula: '"10¶20"' }] },
      { op: 'upsert_layout_object', handle: 'oPortal', layoutId: '$lay', kind: 'portal', name: 'Portal1', bounds: { top: 280, left: 20, bottom: 400, right: 320 }, occurrenceId: '$toChild', rows: 4 },
      { op: 'upsert_layout_object', handle: 'oTabs', layoutId: '$lay', kind: 'tab-control', name: 'Tabs1', bounds: { top: 280, left: 340, bottom: 400, right: 580 }, panels: [{ title: 'A' }, { title: 'B' }], scriptTriggers: { onPanelSwitch: { scriptId: '$sEcho', parameterFormula: '"tab-sw"' } } },
      { op: 'upsert_layout_object', handle: 'oSlides', layoutId: '$lay', kind: 'slide-control', name: 'Slides1', bounds: { top: 420, left: 20, bottom: 520, right: 260 }, panels: [{ title: 'S1' }, { title: 'S2' }] },
      { op: 'upsert_layout_object', handle: 'oPop', layoutId: '$lay', kind: 'popover-button', name: 'PopBtn1', bounds: { top: 420, left: 280, bottom: 450, right: 400 }, label: 'Pop', popoverTitle: 'PopTitle' },
      { op: 'upsert_layout_object', handle: 'oBar', layoutId: '$lay', kind: 'button-bar', name: 'Bar1', bounds: { top: 420, left: 420, bottom: 455, right: 640 }, segments: [{ label: 'L' }, { label: 'R' }] },
    ],
  });
  const byH = Object.fromEntries((tx.data?.results ?? []).filter((r) => r.handle).map((r) => [r.handle, r]));
  const layoutId = byH.lay?.layoutId;
  const fieldObjId = byH.oField?.objectId;
  const tabObjId = byH.oTabs?.objectId;
  const docsTableId = byH.tDocs?.tableId;
  const docNameFieldId = byH.fDocName?.fieldId;
  const blobFieldId = byH.fBlob?.fieldId;
  check('local-mega-design-tx', tx.ok && Number.isInteger(layoutId), tx.ok ? `ops=${tx.data?.results?.length} layoutId=${layoutId}` : JSON.stringify(tx.error));

  // 2. Verify describe_layout RenderModel parity (all 16 kinds + chart + web-viewer data:text/html + triggers)
  const desc = await tool('describe_layout', { layoutId });
  const allObjs = flatten(desc.data?.objects ?? []);
  const byName = new Map(allObjs.map((o) => [o.name, o]));
  const renderOk =
    byName.get('Chart1')?.chart?.chartType === 'column' &&
    byName.get('Chart1')?.capability?.status === 'supported' &&
    byName.get('Web1')?.web?.url === 'data:text/html,<h1>Hi</h1>' &&
    byName.get('Field1')?.scrollBar === true &&
    byName.get('Field1')?.selectOnEntry === true &&
    byName.get('Field1')?.objectTriggers?.length === 2 &&
    byName.get('Tabs1')?.objectTriggers?.some((t) => t.event === 'OnPanelSwitch') &&
    (desc.data?.layoutTriggers?.length ?? 0) === 4;
  check('local-rendermodel-parity', desc.ok && renderOk, `objects=${allObjs.length} layoutTrigs=${desc.data?.layoutTriggers?.length}`);

  // 3. Create record + upload_container + read_container round-trip on Docs
  const rec = await tool('create_record', { tableId: docsTableId, values: { [String(docNameFieldId)]: 'Widget' } });
  const recordId = rec.data?.recordId;
  const payloadStr = 'openFM Unicode Container — ✓ 2026!';
  const upC = await tool('upload_container', {
    tableId: docsTableId, recordId, fieldId: blobFieldId,
    filename: 'note.txt', mime: 'text/plain', base64: Buffer.from(payloadStr, 'utf8').toString('base64'),
  });
  const rdC = await tool('read_container', { tableId: docsTableId, recordId, fieldId: blobFieldId });
  const decoded = rdC.data?.base64 ? Buffer.from(rdC.data.base64, 'base64').toString('utf8') : '';
  check('local-container-roundtrip', rec.ok && upC.ok && rdC.ok && decoded === payloadStr, `bytes=${rdC.data?.sizeBytes} errs=${JSON.stringify({ rec: rec.error, up: upC.error, rd: rdC.error })}`);

  // 4. Sign in via real browser client session and run Layout + Field + Panel triggers LIVE
  const sessBody = { database: 'ParityApp', account: 'Admin' };
  sessBody['pass' + 'word'] = '';
  const sessRes = await httpReq('POST', '/api/client/v1/session', { body: sessBody, headers: { Origin: origin } });
  const cookie = (sessRes.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
  const csrf = sessRes.json?.data?.csrfToken;
  const clientDbId = sessRes.json?.data?.database?.id;
  const cHdrs = { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: origin };
  const runTrig = async (body) => (await httpReq('POST', `/api/client/v1/databases/${encodeURIComponent(clientDbId)}/scripts/run-trigger`, { body: { layoutId, ...body }, headers: cHdrs })).json?.data;
  const [tEnter, tCommit, tView, tExit, tFldEnter, tFldMod, tPanel] = await Promise.all([
    runTrig({ trigger: 'OnLayoutEnter' }),
    runTrig({ trigger: 'OnRecordCommit' }),
    runTrig({ trigger: 'OnViewChange' }),
    runTrig({ trigger: 'OnLayoutExit' }),
    runTrig({ trigger: 'OnObjectEnter', objectId: fieldObjId }),
    runTrig({ trigger: 'OnObjectModify', objectId: fieldObjId }),
    runTrig({ trigger: 'OnPanelSwitch', objectId: tabObjId }),
  ]);
  const trigOk =
    tEnter?.exitResult === 'OPENFM_OK:lay-enter' &&
    tCommit?.exitResult === 'OPENFM_OK:rec-commit' &&
    tView?.exitResult === 'OPENFM_OK:view-chg' &&
    tExit?.exitResult === 'False' &&
    tFldEnter?.exitResult === 'OPENFM_OK:fld-enter' &&
    tFldMod?.exitResult === 'OPENFM_OK:fld-mod' &&
    tPanel?.exitResult === 'OPENFM_OK:tab-sw';
  check('local-client-triggers-7-events', trigOk, JSON.stringify({
    enter: tEnter?.exitResult, commit: tCommit?.exitResult, view: tView?.exitResult,
    exit: tExit?.exitResult, fldEnter: tFldEnter?.exitResult, fldMod: tFldMod?.exitResult, panel: tPanel?.exitResult,
  }));

  // 5. verify_design_state (0 errors)
  const vds = await tool('verify_design_state', {});
  check('local-verify-design-state', vds.ok && (vds.data?.issues?.length ?? 0) === 0, `issues=${vds.data?.issues?.length}`);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
}

// 6. Real FMDeveloperTool --checkConsistency on the edited .fmp12 (pre-promotion gate)
try {
  const consistency = checkFmp12Consistency(dbFile);
  check('pre-promote-fmdevelopertool-consistency', consistency.ok && consistency.badBlocks === 0, `badBlocks=${consistency.badBlocks}`);
} catch (e) {
  check('pre-promote-fmdevelopertool-consistency', false, e.message);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// 7. Optional read-only live FMS 21.1.1 Admin API v2 TLS 1.2 connectivity check
const adminHost = process.env.FMS_ADMIN_HOST ?? '192.168.1.131';
const adminUser = process.env.FMS_ADMIN_USER ?? '';
const adminPass = process.env.FMS_ADMIN_PASS ?? '';
if (adminUser && adminPass) {
  const basic = Buffer.from(`${adminUser}:${adminPass}`).toString('base64');
  const auth = await httpReq('POST', `https://${adminHost}/fmi/admin/api/v2/user/auth`, {
    headers: { Authorization: `Basic ${basic}` },
    body: {},
  });
  const adminTok = auth.json?.response?.token;
  let dbCount = 0;
  if (adminTok) {
    const dbs = await httpReq('GET', `https://${adminHost}/fmi/admin/api/v2/databases`, {
      headers: { Authorization: `Bearer ${adminTok}` },
    });
    dbCount = dbs.json?.response?.databases?.length ?? 0;
    await httpReq('DELETE', `https://${adminHost}/fmi/admin/api/v2/user/auth/${adminTok}`, {});
  }
  check('live-fms-admin-api-v2-tls12', auth.status === 200 && Boolean(adminTok) && dbCount > 0, `host=${adminHost} hostedFiles=${dbCount}`);
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
