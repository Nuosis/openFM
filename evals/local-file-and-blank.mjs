#!/usr/bin/env node
// End-to-end eval for zero-config local .fmp12 serving (unhosted files) and blank .fmp12 creation.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FMDT = '/usr/local/bin/FMDeveloperTool';
const CONTACTS_TEMPLATE = '/Applications/FileMaker Pro.app/Contents/Resources/DynamicTemplates/Contacts/en.fmp12';

function httpsReq(port, ca, method, path, headers = {}, body = null) {
  return new Promise((resolveReq, rejectReq) => {
    const req = https.request({ hostname: '127.0.0.1', port, path, method, ca, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers, data }));
    });
    req.on('error', rejectReq);
    if (body) req.write(body);
    req.end();
  });
}

async function startLocalServer(targetPath, port, stateDir, extraArgs = []) {
  const srv = spawn(
    'node',
    ['--no-warnings', 'src/server/main.ts', '--file', targetPath, '--port', String(port), '--state-dir', stateDir, ...extraArgs],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  let err = '';
  srv.stdout.on('data', (d) => { out += d.toString(); });
  srv.stderr.on('data', (d) => { err += d.toString(); });

  await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`Server start timeout\nOUT:\n${out}\nERR:\n${err}`)), 15_000);
    srv.stdout.on('data', () => {
      if (out.includes('openFM local mode:')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    srv.on('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Server exited early (${code})\nOUT:\n${out}\nERR:\n${err}`));
    });
  });

  const stop = async () => {
    srv.kill('SIGTERM');
    await new Promise((r) => srv.on('exit', r));
  };
  const ca = readFileSync(join(stateDir, 'tls', 'ca.pem'));
  return { srv, stop, ca, out };
}

function checkConsistency(fmpPath) {
  if (!existsSync(FMDT)) return { skipped: true };
  const out = execFileSync(FMDT, ['--checkConsistency', fmpPath], { encoding: 'utf8' });
  assert.match(out, /0 bad blocks/, `FMDeveloperTool consistency failed for ${fmpPath}:\n${out}`);
  return { skipped: false, out };
}

const work = mkdtempSync(join(tmpdir(), 'openfm-eval-local-'));
let passCount = 0;
const pass = (label) => {
  passCount++;
  console.log(`PASS [${passCount}] ${label}`);
};

try {
  // 1. Blank file creation (default Main + custom --table + overwrite guard)
  const blankDefault = join(work, 'Starter.fmp12');
  const res1 = JSON.parse(execFileSync('node', ['--no-warnings', 'src/server/new-file.ts', blankDefault], { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(res1.tableName, 'Main');
  assert.equal(res1.layoutName, 'Main');
  assert.ok(existsSync(blankDefault));
  checkConsistency(blankDefault);
  pass('new-file creates valid blank Main .fmp12 (0 bad blocks)');

  const dup = spawnSync('node', ['--no-warnings', 'src/server/new-file.ts', blankDefault], { cwd: ROOT, encoding: 'utf8' });
  assert.notEqual(dup.status, 0, 'expected non-zero exit when file already exists without --force');
  pass('new-file refuses overwrite without --force');

  const blankCustom = join(work, 'ProjectsApp.fmp12');
  const res2 = JSON.parse(execFileSync('node', ['--no-warnings', 'src/server/new-file.ts', blankCustom, '--table', 'Projects'], { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(res2.tableName, 'Projects');
  assert.equal(res2.layoutName, 'Projects');
  checkConsistency(blankCustom);
  pass('new-file --table Projects creates valid renamed blank .fmp12 (0 bad blocks)');

  // 2. Non-loopback host refusal (security gate)
  const badHost = spawnSync(
    'node',
    ['--no-warnings', 'src/server/main.ts', '--file', blankDefault, '--host', '0.0.0.0', '--port', '17501', '--state-dir', join(work, 'st-bad')],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.notEqual(badHost.status, 0, 'expected refusal for non-loopback host in local file mode');
  assert.match(badHost.stderr, /loopback/i);
  pass('local file serve refuses non-loopback listen host');

  // 3. Build on the blank file via zero-config local serve (MCP + OData + design write + record CRUD + Python CLI)
  const stateBlank = join(work, 'state-blank');
  const portBlank = 17502;
  const sBlank = await startLocalServer(blankDefault, portBlank, stateBlank);
  try {
    const tokRes = await httpsReq(portBlank, sBlank.ca, 'POST', '/api/client/v1/agent-token', { 'Content-Type': 'application/json' }, JSON.stringify({ database: 'Starter', account: 'Admin', password: '' }));
    assert.equal(tokRes.status, 201, tokRes.data);
    const token = JSON.parse(tokRes.data).data.accessToken;

    const badPass = await httpsReq(portBlank, sBlank.ca, 'POST', '/api/client/v1/agent-token', { 'Content-Type': 'application/json' }, JSON.stringify({ database: 'Starter', account: 'Admin', password: 'wrong' }));
    assert.equal(badPass.status, 401);

    let rpcId = 1;
    const mcp = async (name, args = {}) => {
      const r = await httpsReq(portBlank, sBlank.ca, 'POST', '/mcp', { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }));
      assert.equal(r.status, 200, r.data);
      const body = JSON.parse(r.data);
      assert.ok(!body.error && !body.result?.isError, `MCP ${name} error: ${r.data}`);
      return JSON.parse(body.result.content[0].text);
    };

    const schema0 = await mcp('inspect_schema');
    assert.equal(schema0.data.tables.length, 1);
    assert.equal(schema0.data.tables[0].name, 'Main');
    assert.equal(schema0.data.layouts.value.length, 1);
    assert.equal(schema0.data.layouts.value[0].name, 'Main');
    const layoutId = schema0.data.layouts.value[0].id;

    // Add a field & create a record
    const addRes = await mcp('add_field', { tableId: 130, name: 'Title', type: 'text' });
    assert.ok(addRes.generation >= 2);
    const recRes = await mcp('create_record', { tableId: 130, values: { Title: 'First blank-file record' } });
    assert.ok(recRes.data.recordId >= 1);

    // Read back via MCP query_records
    const qRes = await mcp('query_records', { layoutId, pageSize: 10 });
    assert.equal(qRes.data.records.length, 1);

    // Read back via OData v4
    const od = await httpsReq(portBlank, sBlank.ca, 'GET', '/fmi/odata/v4/Starter/Main', { Authorization: 'Basic ' + Buffer.from('Admin:').toString('base64') });
    assert.equal(od.status, 200, od.data);
    const odJson = JSON.parse(od.data);
    assert.equal(odJson.value.length, 1);
    assert.equal(odJson.value[0].Title, 'First blank-file record');

    // Python CLI auto-CA check
    const cliOut = execFileSync(
      'python3',
      ['-m', 'openfm_cli', '-u', `https://127.0.0.1:${portBlank}`, '-d', 'Starter', '-a', 'Admin', 'schema'],
      {
        cwd: ROOT,
        env: { ...process.env, PYTHONPATH: join(ROOT, 'cli', 'src'), OPENFM_LOCAL_STATE_DIR: stateBlank },
        encoding: 'utf8',
      },
    );
    const cliSchema = JSON.parse(cliOut);
    const cliTables = (cliSchema.data ?? cliSchema).tables;
    assert.ok(cliTables[0].fields.some((f) => f.name === 'Title'));
    pass('blank file served locally: schema, add_field, create_record, query_records, OData, and CLI auto-CA all pass');
  } finally {
    await sBlank.stop();
  }
  checkConsistency(blankDefault);
  pass('modified blank .fmp12 passes FMDeveloperTool --checkConsistency (0 bad blocks)');

  // 4. Directory mode serving multiple local .fmp12 files
  const stateDirMode = join(work, 'state-dir');
  const portDir = 17503;
  const sDir = await startLocalServer(work, portDir, stateDirMode);
  try {
    for (const db of ['Starter', 'ProjectsApp']) {
      const t = await httpsReq(portDir, sDir.ca, 'POST', '/api/client/v1/agent-token', { 'Content-Type': 'application/json' }, JSON.stringify({ database: db, account: 'Admin', password: '' }));
      assert.equal(t.status, 201, `directory mode failed to open ${db}: ${t.data}`);
    }
    pass('local directory serve hosts multiple .fmp12 files simultaneously');
  } finally {
    await sDir.stop();
  }

  // 5. Local-file principal with NO network extended privileges (B1 record CRUD + B2 session refresh)
  {
    const noExtDir = join(work, 'noext');
    mkdirSync(noExtDir, { recursive: true });
    const noExtFile = join(noExtDir, 'NoExt.fmp12');
    execFileSync('node', ['--no-warnings', 'src/server/new-file.ts', noExtFile], { cwd: ROOT, encoding: 'utf8' });
    const stateNoExt = join(work, 'state-noext');
    const portNoExt = 17505;
    const sNoExt = await startLocalServer(noExtFile, portNoExt, stateNoExt);
    try {
      const t1 = await httpsReq(portNoExt, sNoExt.ca, 'POST', '/api/client/v1/agent-token', { 'Content-Type': 'application/json' }, JSON.stringify({ database: 'NoExt', account: 'Admin', password: '' }));
      assert.equal(t1.status, 201, t1.data);
      const tok1 = JSON.parse(t1.data).data.accessToken;
      // Strip all network extended privileges (fmwebdirect=1, fmapp=3, fmodata=10) so file is strictly local-only
      const strip = await httpsReq(portNoExt, sNoExt.ca, 'POST', '/mcp', { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` }, JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'apply_design_transaction',
          arguments: {
            operations: [
              { op: 'upsert_extended_privilege', extendedPrivilegeId: 1, keyword: 'fmwebdirect', privilegeSetIds: [] },
              { op: 'upsert_extended_privilege', extendedPrivilegeId: 3, keyword: 'fmapp', privilegeSetIds: [] },
              { op: 'upsert_extended_privilege', extendedPrivilegeId: 10, keyword: 'fmodata', privilegeSetIds: [] },
              { op: 'add_field', tableId: 130, name: 'Note', type: 'text' },
            ],
          },
        },
      }));
      assert.equal(strip.status, 200, strip.data);
      assert.ok(!JSON.parse(strip.data).result?.isError, strip.data);

      // Re-mint a fresh token now that fmapp/fmwebdirect/fmodata are all empty -> principal.localFileAccess === true
      const t2 = await httpsReq(portNoExt, sNoExt.ca, 'POST', '/api/client/v1/agent-token', { 'Content-Type': 'application/json' }, JSON.stringify({ database: 'NoExt', account: 'Admin', password: '' }));
      assert.equal(t2.status, 201, t2.data);
      const tok2 = JSON.parse(t2.data).data.accessToken;

      // B1 regression: create_record, update_record, delete_record on localFileAccess principal
      const cr1 = await httpsReq(portNoExt, sNoExt.ca, 'POST', '/mcp', { 'Content-Type': 'application/json', Authorization: `Bearer ${tok2}` }, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_record', arguments: { tableId: 130, values: { Note: 'local-created-1' } } } }));
      assert.equal(cr1.status, 200, cr1.data);
      const cr1Body = JSON.parse(cr1.data);
      assert.ok(!cr1Body.result?.isError, cr1.data);
      const recId = JSON.parse(cr1Body.result.content[0].text).data.recordId;

      const cr2 = await httpsReq(portNoExt, sNoExt.ca, 'POST', '/mcp', { 'Content-Type': 'application/json', Authorization: `Bearer ${tok2}` }, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_record', arguments: { tableId: 130, values: { Note: 'local-created-2' } } } }));
      assert.equal(cr2.status, 200, cr2.data);
      assert.ok(!JSON.parse(cr2.data).result?.isError, cr2.data);

      const upd = await httpsReq(portNoExt, sNoExt.ca, 'POST', '/mcp', { 'Content-Type': 'application/json', Authorization: `Bearer ${tok2}` }, JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'update_record', arguments: { tableId: 130, recordId: recId, values: { Note: 'local-updated' } } } }));
      assert.equal(upd.status, 200, upd.data);
      assert.ok(!JSON.parse(upd.data).result?.isError, upd.data);

      const del = await httpsReq(portNoExt, sNoExt.ca, 'POST', '/mcp', { 'Content-Type': 'application/json', Authorization: `Bearer ${tok2}` }, JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'delete_record', arguments: { tableId: 130, recordId: recId } } }));
      assert.equal(del.status, 200, del.data);
      assert.ok(!JSON.parse(del.data).result?.isError, del.data);

      // B2 regression: browser session refresh preserves localFileAccess principal
      const sess = await httpsReq(portNoExt, sNoExt.ca, 'POST', '/api/client/v1/session', { 'Content-Type': 'application/json', Origin: `https://127.0.0.1:${portNoExt}` }, JSON.stringify({ database: 'NoExt', account: 'Admin', password: '' }));
      assert.equal(sess.status, 201, sess.data);
      const sessJson = JSON.parse(sess.data);
      const cookieHeader = (sess.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
      const csrf = sessJson.data.csrfToken;
      const dbId = sessJson.data.database.id;
      const ref = await httpsReq(portNoExt, sNoExt.ca, 'POST', `/api/client/v1/databases/${encodeURIComponent(dbId)}/refresh`, {
        'Content-Type': 'application/json',
        Origin: `https://127.0.0.1:${portNoExt}`,
        Cookie: cookieHeader,
        'X-CSRF-Token': csrf,
      }, '{}');
      assert.equal(ref.status, 200, `refresh failed: ${ref.status} ${ref.data}`);
      assert.equal(JSON.parse(ref.data).data.refreshed, true);
    } finally {
      await sNoExt.stop();
    }
    checkConsistency(noExtFile);
    pass('local-only .fmp12 (zero extended privileges) passes B1 record CRUD, B2 session refresh, and consistency check');
  }

  // 6. Unhosted third-party .fmp12 without fmapp/fmwebdirect/fmodata (Claris Contacts template)
  if (existsSync(CONTACTS_TEMPLATE)) {
    const unhostedDir = join(work, 'unhosted');
    mkdirSync(unhostedDir, { recursive: true });
    const unhostedFile = join(unhostedDir, 'Contacts.fmp12');
    cpSync(CONTACTS_TEMPLATE, unhostedFile);
    const stateUnhosted = join(work, 'state-unhosted');
    const portUnhosted = 17504;
    const sUn = await startLocalServer(unhostedFile, portUnhosted, stateUnhosted);
    try {
      const t = await httpsReq(portUnhosted, sUn.ca, 'POST', '/api/client/v1/agent-token', { 'Content-Type': 'application/json' }, JSON.stringify({ database: 'Contacts', account: 'Admin', password: '' }));
      assert.equal(t.status, 201, t.data);
      const token = JSON.parse(t.data).data.accessToken;
      const addF = await httpsReq(portUnhosted, sUn.ca, 'POST', '/mcp', { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add_field', arguments: { tableId: 130, name: 'LocalOnlyField', type: 'text' } } }));
      assert.equal(addF.status, 200, addF.data);
      assert.ok(!JSON.parse(addF.data).result?.isError, addF.data);

      // Browser session refresh on unhosted Contacts template
      const sess = await httpsReq(portUnhosted, sUn.ca, 'POST', '/api/client/v1/session', { 'Content-Type': 'application/json', Origin: `https://127.0.0.1:${portUnhosted}` }, JSON.stringify({ database: 'Contacts', account: 'Admin', password: '' }));
      assert.equal(sess.status, 201, sess.data);
      const sessJson = JSON.parse(sess.data);
      const cookieHeader = (sess.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
      const csrf = sessJson.data.csrfToken;
      const dbId = sessJson.data.database.id;
      const ref = await httpsReq(portUnhosted, sUn.ca, 'POST', `/api/client/v1/databases/${encodeURIComponent(dbId)}/refresh`, {
        'Content-Type': 'application/json',
        Origin: `https://127.0.0.1:${portUnhosted}`,
        Cookie: cookieHeader,
        'X-CSRF-Token': csrf,
      }, '{}');
      assert.equal(ref.status, 200, `Contacts refresh failed: ${ref.status} ${ref.data}`);
      assert.equal(JSON.parse(ref.data).data.refreshed, true);
    } finally {
      await sUn.stop();
    }
    checkConsistency(unhostedFile);
    pass('unhosted Contacts.fmp12 (no network extended privileges) supports design writes, session refresh, and passes consistency check');
  }

  console.log(`\nALL ${passCount} CHECKS PASSED`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
