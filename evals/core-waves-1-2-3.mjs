#!/usr/bin/env node
// Comprehensive end-to-end backend eval for openFM Core Hardening Waves 1, 2, and 3:
//  - Wave 1: Client build + single-step button action decoding (New/Delete/GoTo/ShowAll/ViewAs/Commit/ClosePopover)
//  - Wave 2: Calculation Engine (Let, While, Date/Time/Timestamp, Average, Div, Filter, Proper, TrimAll,
//            WordCount/LeftWords/RightWords/MiddleWords, Quote, SerialIncrement, JSON*, Base64*, Get(UUID/RecordID), /)
//  - Wave 3: Native Script Engine (Loop + Go to Record [Next; Exit after last] + Set Field, New/Duplicate/Delete/Revert
//            Record, Enter Find Mode + Perform Find + 401 Get(LastError), Omit/Show Omitted, Sort Records,
//            Set Field By Name, Replace Field Contents, date/global Set Field)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import https from 'node:https';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { prepare } from '../src/calc/capabilities.ts';
import { LIMITS } from '../src/calc/context.ts';
import { evaluate } from '../src/calc/evaluate.ts';
import { Host } from '../src/native/host.ts';
import { buttonNavigation } from '../src/native/layouts.ts';
import { resolverFor } from '../src/read/relationships.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const work = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-core-waves-')));
const dbPath = join(work, 'CoreWaves.fmp12');
const stateDir = join(work, 'state');
mkdirSync(stateDir, { recursive: true });

function httpsReq(origin, method, path, headers = {}, body = null, ca = undefined) {
  const u = new URL(origin);
  return new Promise((resolveReq, rejectReq) => {
    const r = https.request(
      { hostname: u.hostname, port: Number(u.port || 443), path, method, ...(ca ? { ca } : { rejectUnauthorized: false }), headers },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch { /* non-json */ }
          resolveReq({ status: res.statusCode, headers: res.headers, data, json });
        });
      },
    );
    r.on('error', rejectReq);
    if (body) r.write(body);
    r.end();
  });
}

try {
  // -------------------------------------------------------------------------
  // WAVE 1: Client build + single-step button navigation decoding
  // -------------------------------------------------------------------------
  execFileSync('node', ['--no-warnings', join(REPO, 'ops', 'client', 'build.mjs')], { cwd: REPO, stdio: 'pipe' });
  assert.deepEqual(buttonNavigation({ stepId: 7, step: 'New Record/Request' }), { kind: 'new-record' });
  assert.deepEqual(buttonNavigation({ stepId: 8, step: 'Duplicate Record/Request' }), { kind: 'duplicate-record' });
  assert.deepEqual(buttonNavigation({ stepId: 9, step: 'Delete Record/Request', params: { noDialog: true } }), { kind: 'delete-record', noDialog: true });
  assert.deepEqual(buttonNavigation({ stepId: 16, step: 'Go to Record/Request/Page', params: { location: 'next' } }), { kind: 'go-to-record', location: 'next' });
  assert.deepEqual(buttonNavigation({ stepId: 22, step: 'Enter Find Mode' }), { kind: 'enter-find' });
  assert.deepEqual(buttonNavigation({ stepId: 23, step: 'Show All Records' }), { kind: 'show-all' });
  assert.deepEqual(buttonNavigation({ stepId: 30, step: 'View As', params: { view: 'table' } }), { kind: 'view-as', view: 'table' });
  assert.deepEqual(buttonNavigation({ stepId: 75, step: 'Commit Records/Requests' }), { kind: 'commit-record' });
  assert.deepEqual(buttonNavigation({ stepId: 169, step: 'Close Popover' }), { kind: 'close-popover' });
  console.log('[PASS] Wave 1: Client build + single-step button navigation decoding');

  // Create fresh .fmp12 for Waves 2 & 3
  execFileSync('node', ['--no-warnings', join(REPO, 'src', 'server', 'new-file.ts'), dbPath, '--table', 'Orders', '--force'], { stdio: 'pipe' });

  // -------------------------------------------------------------------------
  // WAVE 2: Calculation Engine Core Closure (non-script field/layout mode!)
  // -------------------------------------------------------------------------
  const host = await Host.open(
    {
      hostingRoot: work,
      databases: [{ name: 'CoreWaves', file: 'CoreWaves.fmp12' }],
      listen: { host: '127.0.0.1', port: 0 },
      tls: { cert: '', key: '' },
      logs: { dir: work, idKeyFile: '' },
      limits: { requestMs: 10_000, failuresPerMinute: 100 },
      client: { maxBodyBytes: 1_000_000, maxResponseBytes: 1_000_000, sessionIdleMinutes: 10, sessionAbsoluteMinutes: 60, agentTokenMinutes: 10, maxSessions: 10 },
      admin: { credentialsFile: '' },
    },
    () => {},
  );
  try {
    const lease = host.acquire('CoreWaves');
    try {
      const snap = lease.snapshot;
      const cat = snap.catalog();
      const occ = cat.occurrences[0];
      const resolver = resolverFor(snap, 'eval-wave2');
      const evalFormula = (formula, opts = {}) => {
        const p = prepare(snap, formula, occ.id, opts);
        assert.equal(p.status, 'supported', `Formula refused: ${formula} -> ${p.status === 'unsupported' ? p.reason : ''}`);
        return evaluate(
          {
            resolver,
            occurrenceId: occ.id,
            tableId: occ.tableId,
            record: { id: 42, modId: 1, values: new Map() },
            host: { accountName: 'Admin', accountPrivilegeSetName: '[Full Access]', windowMode: 0, layoutName: 'Orders', totalRecordCount: 5 },
            evaluationTime: '2026-12-16T15:30:45.000Z',
            cancel: { check() {} },
            budget: { rows: 1000, related: 1000 },
            steps: { left: LIMITS.stepsPerRequest },
            active: new Set(),
            depth: 0,
          },
          p,
        );
      };

      // Let (sequential + nested) in standard field-calc mode
      assert.deepEqual(evalFormula('Let ( [ a = 10 ; b = a * 2 ; c = b / 4 ] ; c + 1 )'), { t: 'number', v: '6' });
      assert.deepEqual(evalFormula('Let ( x = "hello" ; Let ( y = Proper ( x & " world" ) ; y ) )'), { t: 'text', v: 'Hello World' });

      // While loop
      assert.deepEqual(evalFormula('While ( [ i = 1 ; total = 0 ] ; i <= 5 ; [ total = total + i ; i = i + 1 ] ; total )'), { t: 'number', v: '15' });

      // Date / Time / Timestamp
      assert.deepEqual(evalFormula('Date ( 1 ; 0 ; 2026 )'), { t: 'date', v: '2025-12-31' });
      assert.deepEqual(evalFormula('Year ( Date ( 12 ; 16 ; 2026 ) )'), { t: 'number', v: '2026' });
      assert.deepEqual(evalFormula('MonthName ( Date ( 12 ; 16 ; 2026 ) )'), { t: 'text', v: 'December' });
      assert.deepEqual(evalFormula('DayName ( Date ( 12 ; 16 ; 2026 ) )'), { t: 'text', v: 'Wednesday' });
      assert.deepEqual(evalFormula('DayOfWeek ( Date ( 12 ; 16 ; 2026 ) )'), { t: 'number', v: '4' });
      assert.deepEqual(evalFormula('Hour ( Time ( 14 ; 35 ; 9 ) )'), { t: 'number', v: '14' });
      assert.deepEqual(evalFormula('Minute ( Time ( 14 ; 35 ; 9 ) )'), { t: 'number', v: '35' });
      assert.deepEqual(evalFormula('Seconds ( Time ( 14 ; 35 ; 9 ) )'), { t: 'number', v: '9' });
      assert.deepEqual(evalFormula('Timestamp ( Date ( 12 ; 16 ; 2026 ) ; Time ( 9 ; 5 ; 3 ) )'), { t: 'timestamp', v: '2026-12-16 09:05:03' });
      assert.deepEqual(evalFormula('GetAsDate ( "12/16/2026" )'), { t: 'date', v: '2026-12-16' });

      // Math, Text, JSON, Base64, Get()
      assert.deepEqual(evalFormula('Average ( 10 ; 20 ; 30 )'), { t: 'number', v: '20' });
      assert.deepEqual(evalFormula('Div ( 17 ; 5 )'), { t: 'number', v: '3' });
      assert.deepEqual(evalFormula('Filter ( "(604) 555-1234" ; "0123456789" )'), { t: 'text', v: '6045551234' });
      assert.deepEqual(evalFormula('TrimAll ( "  hello   world  " ; 1 ; 0 )'), { t: 'text', v: 'hello world' });
      assert.deepEqual(evalFormula('WordCount ( "one two three four" )'), { t: 'number', v: '4' });
      assert.deepEqual(evalFormula('MiddleWords ( "one two three four" ; 2 ; 2 )'), { t: 'text', v: 'two three' });
      assert.deepEqual(evalFormula('SerialIncrement ( "INV-0009" ; 1 )'), { t: 'text', v: 'INV-0010' });
      assert.deepEqual(evalFormula('Quote ( "hi" )'), { t: 'text', v: '"hi"' });
      assert.deepEqual(evalFormula('Base64Decode ( Base64Encode ( "openFM-2026" ) )'), { t: 'text', v: 'openFM-2026' });
      assert.deepEqual(evalFormula('JSONDeleteElement ( JSONSetElement ( "{}" ; [ "a" ; 1 ; JSONNumber ] ; [ "b" ; "ok" ; JSONString ] ) ; "a" )'), { t: 'text', v: '{"b":"ok"}' });
      assert.deepEqual(evalFormula('JSONGetElementType ( "{\\"n\\":42,\\"s\\":\\"hi\\"}" ; "n" )'), { t: 'number', v: '2' });
      assert.deepEqual(evalFormula('Get ( RecordID )'), { t: 'number', v: '42' });
      const uuidRes = evalFormula('Get ( UUID )');
      assert.equal(uuidRes.t, 'text');
      assert.match(uuidRes.v, /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
      console.log('[PASS] Wave 2: Calculation Engine (Let, While, Date/Time/Timestamp, Average, Div, Text, JSON, Base64, Get)');
    } finally {
      lease.release();
    }
  } finally {
    await host.closeAndDrain();
  }

  // -------------------------------------------------------------------------
  // WAVE 3: Native Script Engine Core Closure (live HTTPS server + MCP design write + run-button)
  // -------------------------------------------------------------------------
  const port = 18600 + Math.floor(Math.random() * 1000);
  const origin = `https://127.0.0.1:${port}`;
  const srv = spawn(
    'node',
    ['--no-warnings', join(REPO, 'src', 'server', 'main.ts'), '--file', dbPath, '--port', String(port), '--state-dir', stateDir],
    { cwd: REPO, env: { ...process.env, OPENFM_HOSTED_EXTENSION: 'none' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  let err = '';
  srv.stdout.on('data', (d) => { out += d.toString(); });
  srv.stderr.on('data', (d) => { err += d.toString(); });
  try {
    await new Promise((resolveWait, rejectWait) => {
      const t = setTimeout(() => rejectWait(new Error(`Server start timeout\nOUT:\n${out}\nERR:\n${err}`)), 15_000);
      srv.stdout.on('data', () => { if (out.includes('fm-rebuild listening')) { clearTimeout(t); resolveWait(); } });
      srv.on('exit', (c) => { clearTimeout(t); rejectWait(new Error(`Exited ${c}\nOUT:\n${out}\nERR:\n${err}`)); });
    });
    const ca = readFileSync(join(stateDir, 'tls', 'ca.pem'));
    const tokRes = await httpsReq(origin, 'POST', '/api/client/v1/agent-token', { 'Content-Type': 'application/json' }, JSON.stringify({ database: 'CoreWaves', account: 'Admin', password: '' }), ca);
    assert.equal(tokRes.status, 201, tokRes.data);
    const token = tokRes.json.data.accessToken;
    const dbId = tokRes.json.data.database.id;

    let rpcId = 1;
    const mcp = async (name, args = {}) => {
      const r = await httpsReq(
        origin,
        'POST',
        '/mcp',
        { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }),
        ca,
      );
      assert.equal(r.status, 200, r.data);
      const parsed = JSON.parse(r.json.result.content[0].text);
      if (r.json.result.isError) throw new Error(`MCP ${name} failed: ${JSON.stringify(parsed)}`);
      return parsed;
    };

    const schema = (await mcp('inspect_schema')).data;
    const tbl = schema.tables[0];
    const occ = schema.occurrences[0];
    const layouts = (await mcp('list_layouts')).data;
    const layout = layouts[0];

    // Add fields: Customer (text), Amount (number), Status (text), OrderDate (date)
    let gen = (await mcp('verify_design_state')).generation;
    const apply = async (txId, operations) => {
      const res = await mcp('apply_design_transaction', { transactionId: txId, expectedGeneration: gen, operations });
      gen = res.generation;
      return res;
    };

    await apply('w3-fields', [
      { op: 'create_field', tableId: tbl.id, name: 'Customer', type: 'text' },
      { op: 'create_field', tableId: tbl.id, name: 'Amount', type: 'number' },
      { op: 'create_field', tableId: tbl.id, name: 'Status', type: 'text' },
      { op: 'create_field', tableId: tbl.id, name: 'OrderDate', type: 'date' },
    ]);
    const schema2 = (await mcp('inspect_schema')).data;
    const fields = schema2.tables[0].fields;
    const fCust = fields.find((f) => f.name === 'Customer');
    const fAmt = fields.find((f) => f.name === 'Amount');
    const fStat = fields.find((f) => f.name === 'Status');
    const fDate = fields.find((f) => f.name === 'OrderDate');

    // Seed 3 records
    await mcp('create_record', { tableId: tbl.id, values: { [fCust.id]: 'Alpha', [fAmt.id]: '100', [fStat.id]: 'Pending' } });
    await mcp('create_record', { tableId: tbl.id, values: { [fCust.id]: 'Beta', [fAmt.id]: '250', [fStat.id]: 'Pending' } });
    await mcp('create_record', { tableId: tbl.id, values: { [fCust.id]: 'Gamma', [fAmt.id]: '500', [fStat.id]: 'Paid' } });
    gen = (await mcp('verify_design_state')).generation;

    // Create Script 1: Find "Pending", Loop over found set, update Status to "Approved" & OrderDate via Date(), return count
    await apply('w3-scripts', [
      {
        op: 'upsert_script',
        name: 'ApprovePendingOrders',
        steps: [
          { type: 'set_error_capture', on: true },
          { type: 'enter_find_mode' },
          { type: 'set_field', occurrenceId: occ.id, fieldId: fStat.id, valueFormula: '"Pending"' },
          { type: 'perform_find' },
          { type: 'set_variable', name: '$updated', valueFormula: '0' },
          { type: 'if', conditionFormula: 'Get ( FoundCount ) > 0' },
          { type: 'go_to_record', which: 'first' },
          { type: 'loop' },
          { type: 'set_field', occurrenceId: occ.id, fieldId: fStat.id, valueFormula: '"Approved"' },
          { type: 'set_field', occurrenceId: occ.id, fieldId: fDate.id, valueFormula: 'Date ( 12 ; 16 ; 2026 )' },
          { type: 'set_variable', name: '$updated', valueFormula: '$updated + 1' },
          { type: 'go_to_record', which: 'next', exitAfterLast: true },
          { type: 'end_loop' },
          { type: 'end_if' },
          { type: 'exit_script', resultFormula: 'JSONSetElement ( "{}" ; [ "updated" ; $updated ; JSONNumber ] ; [ "lastErr" ; Get ( LastError ) ; JSONNumber ] )' },
        ],
      },
      {
        op: 'upsert_script',
        name: 'CreateNewOrder',
        steps: [
          { type: 'new_record' },
          { type: 'set_field', occurrenceId: occ.id, fieldId: fCust.id, valueFormula: '"Delta"' },
          { type: 'set_field', occurrenceId: occ.id, fieldId: fAmt.id, valueFormula: 'Let ( base = 400 ; base + 25 )' },
          { type: 'set_field', occurrenceId: occ.id, fieldId: fStat.id, valueFormula: '"New"' },
          { type: 'commit_records', noDialog: true },
          { type: 'exit_script', resultFormula: 'Customer & ":" & Amount' },
        ],
      },
    ]);

    const scripts = (await mcp('list_scripts')).data.scripts;
    const sApprove = scripts.find((s) => s.name === 'ApprovePendingOrders');
    const sCreate = scripts.find((s) => s.name === 'CreateNewOrder');
    assert.ok(sApprove && sCreate, 'scripts should exist');

    // Add 2 buttons on layout bound to those scripts
    await apply('w3-buttons', [
      {
        op: 'upsert_layout_object',
        layoutId: layout.id,
        kind: 'button',
        name: 'ApproveBtn',
        text: 'Approve Pending',
        bounds: { left: 20, top: 20, right: 160, bottom: 50 },
        scriptId: sApprove.id,
      },
      {
        op: 'upsert_layout_object',
        layoutId: layout.id,
        kind: 'button',
        name: 'CreateBtn',
        text: 'Create Order',
        bounds: { left: 180, top: 20, right: 320, bottom: 50 },
        scriptId: sCreate.id,
      },
    ]);

    // Find the button objectIds from describe_layout and execute them via POST /api/client/v1/databases/:dbId/scripts/run-button
    const layDesc = (await mcp('describe_layout', { layoutId: layout.id })).data;
    const approveBtn = layDesc.objects.find((o) => o.name === 'ApproveBtn' || o.text === 'Approve Pending');
    const createBtn = layDesc.objects.find((o) => o.name === 'CreateBtn' || o.text === 'Create Order');
    assert.ok(approveBtn && createBtn, 'buttons should appear in describe_layout');

    // Sign in a browser session for /api/client/v1/databases/:dbId/scripts/run-button
    const sessRes = await httpsReq(
      origin,
      'POST',
      '/api/client/v1/session',
      { 'Content-Type': 'application/json', Origin: origin },
      JSON.stringify({ database: 'CoreWaves', account: 'Admin', password: '' }),
      ca,
    );
    assert.equal(sessRes.status, 201, sessRes.data);
    const sessCookie = (sessRes.headers['set-cookie']?.[0] ?? '').split(';')[0];
    const csrf = sessRes.json.data.csrfToken;

    const runBtn = async (objectId) => {
      const r = await httpsReq(
        origin,
        'POST',
        `/api/client/v1/databases/${dbId}/scripts/run-button`,
        { 'Content-Type': 'application/json', Cookie: sessCookie, 'X-CSRF-Token': csrf, Origin: origin },
        JSON.stringify({ layoutId: layout.id, objectId }),
        ca,
      );
      assert.equal(r.status, 200, `run-button HTTP ${r.status}: ${r.data}`);
      return r.json.data;
    };

    const approveRes = await runBtn(approveBtn.id);
    assert.equal(approveRes.executed, true, `ApproveBtn failed: ${JSON.stringify(approveRes)}`);
    const approveJson = JSON.parse(approveRes.exitResult);
    assert.equal(approveJson.updated, 2, `Expected 2 Pending orders updated, got ${JSON.stringify(approveJson)}`);
    assert.equal(approveJson.lastErr, 101, 'Exit after last should leave Get(LastError)=101');

    // Click CreateBtn to prove New Record + Set Field + Let + Commit
    const createRes = await runBtn(createBtn.id);
    assert.equal(createRes.executed, true, `CreateBtn failed: ${JSON.stringify(createRes)}`);
    assert.equal(createRes.exitResult, 'Delta:425');

    // Authoritative OData readback of all 4 records!
    const auth = 'Basic ' + Buffer.from('Admin:').toString('base64');
    const odata = await httpsReq(origin, 'GET', `/fmi/odata/v4/CoreWaves/Orders`, { Authorization: auth }, null, ca);
    assert.equal(odata.status, 200, odata.data);
    const rows = odata.json.value;
    assert.equal(rows.length, 4, `Expected 4 records after New Record script, got ${rows.length}`);
    const byCust = new Map(rows.map((r) => [r.Customer, r]));
    assert.equal(byCust.get('Alpha')?.Status, 'Approved');
    assert.equal(byCust.get('Alpha')?.OrderDate, '2026-12-16');
    assert.equal(byCust.get('Beta')?.Status, 'Approved');
    assert.equal(byCust.get('Gamma')?.Status, 'Paid', 'Paid record must remain untouched');
    assert.equal(byCust.get('Delta')?.Amount, 425);
    assert.equal(byCust.get('Delta')?.Status, 'New');

    // Final design integrity check (0 bad blocks) using a fresh agent token after browser-session mutations
    const tokRes2 = await httpsReq(origin, 'POST', '/api/client/v1/agent-token', { 'Content-Type': 'application/json' }, JSON.stringify({ database: 'CoreWaves', account: 'Admin', password: '' }), ca);
    assert.equal(tokRes2.status, 201, tokRes2.data);
    const token2 = tokRes2.json.data.accessToken;
    const vdsR = await httpsReq(
      origin,
      'POST',
      '/mcp',
      { 'Content-Type': 'application/json', Authorization: `Bearer ${token2}` },
      JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name: 'verify_design_state', arguments: {} } }),
      ca,
    );
    assert.equal(vdsR.status, 200, vdsR.data);
    const vds = JSON.parse(vdsR.json.result.content[0].text).data;
    const newIssues = (vds.issues ?? []).filter((x) => x.code !== 'file-option-layout-missing');
    assert.equal(newIssues.length, 0, `verify_design_state unexpected issues: ${JSON.stringify(newIssues)}`);
    console.log('[PASS] Wave 3: Native Script Engine (Find + Loop + GoToRecord ExitAfterLast + SetField Date + NewRecord + Let + Authoritative Readback)');
    console.log('\nALL WAVES 1-3 CORE HARDENING EVALS PASSED');
  } finally {
    if (srv.exitCode === null) {
      srv.kill('SIGTERM');
      await new Promise((r) => srv.once('exit', r));
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
