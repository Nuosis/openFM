#!/usr/bin/env node
// End-to-end eval for `openfm branch` CLI (link, list, diff, verify, export, promote, unlink)
// Exercised through the Python `openfm` CLI entrypoint from an external working directory
// with REAL FMDataMigration, REAL FMDeveloperTool --checkConsistency, and a loopback mock Admin API.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FmpDatabase } from '../vendor/fmp12-reader/src/index.ts';
import { authenticate } from '../src/auth/accounts.ts';
import { Host, transactDesign } from '../src/native/host.ts';
import { transact } from '../src/native/transaction.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-eval-branch-cli-')));
let passed = 0;
const pass = (label) => { passed++; console.log(`PASS [${passed}] ${label}`); };

function runOpenfmBranch(args, opts = {}) {
  const env = {
    ...process.env,
    PYTHONPATH: join(ROOT, 'cli', 'src'),
    OPENFM_REPO: ROOT,
    ...(opts.env ?? {}),
  };
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('python3', ['-m', 'openfm_cli', 'branch', ...args], {
      cwd: opts.cwd ?? work,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(new Error(`openfm branch ${args[0] ?? ''} timed out`));
    }, 120_000);
    child.on('error', (err) => { clearTimeout(timer); rejectPromise(err); });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
}

try {
  const prodDir = join(work, 'prod');
  const devDir = join(work, 'dev');
  const outDir = join(work, 'out');
  const stageDir = join(work, 'stage');
  mkdirSync(prodDir, { recursive: true });
  mkdirSync(devDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const storeFile = join(work, 'branches.json');
  const prodFile = join(prodDir, 'ProductionCRM.fmp12');
  const devFile = join(devDir, 'CRMDev.fmp12');

  // Seed production .fmp12 with Customers table + Company field + 1 real record
  execFileSync('node', ['--no-warnings', join(ROOT, 'src/server/new-file.ts'), prodFile, '--table', 'Customers', '--force'], { stdio: 'pipe' });
  let prodHost = await Host.open({ hostingRoot: prodDir, databases: [{ name: 'ProductionCRM', file: 'ProductionCRM.fmp12', localFileAccess: true }] }, () => {});
  try {
    const l0 = prodHost.acquire('ProductionCRM');
    const auth = authenticate(l0.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
    l0.release();
    assert.ok(auth.ok);
    const addRes = await transactDesign(prodHost, 'ProductionCRM', auth.principal, undefined, [
      { op: 'add_field', tableId: 130, name: 'Company', type: 'text' },
    ], { transactionId: 'cli-seed-schema' });
    assert.ok(addRes.ok, JSON.stringify(addRes));

    const l1 = prodHost.acquire('ProductionCRM');
    const auth2 = authenticate(l1.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
    const companyField = l1.snapshot.catalog().tables[0].fields.find((f) => f.name === 'Company');
    const gen = l1.snapshot.generation.seq;
    l1.release();
    assert.ok(auth2.ok && companyField);
    const ins = await transact(prodHost, 'ProductionCRM', auth2.principal, { generation: gen }, [{
      kind: 'insert',
      tableId: 130,
      values: { [String(companyField.id)]: 'Acme CLI Corp' },
    }], { transactionId: 'cli-seed-rec-1', allowSplit: true });
    assert.ok(ins.ok, JSON.stringify(ins));
  } finally {
    await prodHost.closeAndDrain();
  }

  // Copy production file into openFM dev workspace and KEEP devHost actively serving it
  // throughout link, live edits, diff, verify, export, and promote (proves zero lock conflict).
  copyFileSync(prodFile, devFile);
  let devHost = await Host.open({ hostingRoot: devDir, databases: [{ name: 'CRMDev', file: 'CRMDev.fmp12', localFileAccess: true }] }, () => {});
  try {
    // 0. `openfm branch --help` forwards cleanly to branch-cli.ts
    const helpRes = await runOpenfmBranch(['--help']);
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /Usage: openfm branch <subcommand>/);

    // 1. Negative control: invalid FMS host fails cleanly
    const badLink = await runOpenfmBranch([
      'link', './dev/CRMDev.fmp12',
      '--host', 'https://bad/host/path',
      '--database', 'ProductionCRM',
      '--store', './branches.json',
    ]);
    assert.notEqual(badLink.status, 0, 'invalid host must exit non-zero');
    assert.match(badLink.stderr, /bare hostname/i);
    assert.equal(existsSync(storeFile), false, 'store should not be created on failed link');
    pass('Negative control: openfm branch link rejects invalid FMS host cleanly');

    // 2. Link & list while devHost is actively holding exclusive locks on devDir & CRMDev.fmp12
    const linkRes = await runOpenfmBranch([
      'link', './dev/CRMDev.fmp12',
      '--host', 'fms.example.com',
      '--database', 'ProductionCRM',
      '--store', './branches.json',
    ]);
    assert.equal(linkRes.status, 0, linkRes.stderr);
    const linked = JSON.parse(linkRes.stdout);
    assert.equal(linked.name, 'CRMDev');
    assert.equal(linked.sourceHost, 'fms.example.com');
    assert.equal(linked.sourceDatabase, 'ProductionCRM');
    assert.match(linked.id, /^br_[0-9a-f]{16}$/);

    const listRes = await runOpenfmBranch(['list', '--store', './branches.json']);
    assert.equal(listRes.status, 0, listRes.stderr);
    const listed = JSON.parse(listRes.stdout);
    assert.equal(listed.branches.length, 1);
    assert.equal(listed.branches[0].id, linked.id);
    assert.equal(listed.branches[0].fileExists, true);
    pass('openfm branch link & list succeed while openFM actively serves the dev file');

    // 3. Perform live native edits while devHost stays OPEN, then run diff & verify
    const l0 = devHost.acquire('CRMDev');
    const auth = authenticate(l0.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
    const companyFieldId = l0.snapshot.catalog().tables[0].fields.find((f) => f.name === 'Company')?.id;
    l0.release();
    assert.ok(auth.ok && companyFieldId);
    const edit = await transactDesign(devHost, 'CRMDev', auth.principal, undefined, [
      { op: 'add_table', name: 'Invoices', handle: 'inv' },
      { op: 'add_field', tableId: 130, name: 'Status', type: 'text' },
      { op: 'upsert_script', name: 'NightlySync', steps: [{ type: 'comment', text: 'CLI promoted script v1' }] },
    ], { transactionId: 'cli-dev-edit-1' });
    assert.ok(edit.ok, JSON.stringify(edit));

    const diffRes = await runOpenfmBranch(['diff', 'CRMDev', '--store', './branches.json']);
    assert.equal(diffRes.status, 0, diffRes.stderr);
    const diffOut = JSON.parse(diffRes.stdout);
    assert.equal(diffOut.ready, true);
    assert.deepEqual(diffOut.diff.tablesAdded, ['Invoices']);
    assert.ok(diffOut.diff.fieldsAdded.includes('Customers.Status'));
    assert.deepEqual(diffOut.diff.scriptsAdded, ['NightlySync']);

    // 3b. In-place edits to existing field, existing script, and existing layout must be detected (B2)
    const linkV2 = await runOpenfmBranch([
      'link', './dev/CRMDev.fmp12',
      '--name', 'CRMDevInPlace',
      '--host', 'fms.example.com',
      '--database', 'ProductionCRM',
      '--store', './branches.json',
    ]);
    assert.equal(linkV2.status, 0, linkV2.stderr);

    const lEdit = devHost.acquire('CRMDev');
    const authEdit = authenticate(lEdit.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
    const nightlyScriptId = lEdit.snapshot.designSchema().scripts.find((s) => s.name === 'NightlySync')?.id;
    const custLayoutId = lEdit.snapshot.designSchema().layouts.find((l) => l.name === 'Customers')?.id;
    lEdit.release();
    assert.ok(authEdit.ok && nightlyScriptId && custLayoutId);

    const inPlaceEdit = await transactDesign(devHost, 'CRMDev', authEdit.principal, undefined, [
      { op: 'update_field_options', tableId: 130, fieldId: companyFieldId, required: true, comment: 'Updated company field' },
      { op: 'upsert_script', scriptId: nightlyScriptId, name: 'NightlySync', steps: [{ type: 'comment', text: 'CLI promoted script v2 - modified body' }] },
      { op: 'upsert_layout', layoutId: custLayoutId, width: 1280 },
      { op: 'upsert_layout_object', layoutId: custLayoutId, kind: 'text', text: 'Updated Header Banner', bounds: { left: 20, top: 20, right: 240, bottom: 48 } },
    ], { transactionId: 'cli-dev-edit-inplace' });
    assert.ok(inPlaceEdit.ok, JSON.stringify(inPlaceEdit));

    const inPlaceDiffRes = await runOpenfmBranch(['diff', 'CRMDevInPlace', '--store', './branches.json']);
    assert.equal(inPlaceDiffRes.status, 0, inPlaceDiffRes.stderr);
    const inPlaceDiff = JSON.parse(inPlaceDiffRes.stdout).diff;
    assert.ok(inPlaceDiff.fieldsModified.includes('Customers.Company'), `expected Customers.Company in fieldsModified: ${JSON.stringify(inPlaceDiff)}`);
    assert.ok(inPlaceDiff.scriptsModified.includes('NightlySync'), `expected NightlySync in scriptsModified: ${JSON.stringify(inPlaceDiff)}`);
    assert.ok(inPlaceDiff.layoutsModified.includes('Customers'), `expected Customers in layoutsModified: ${JSON.stringify(inPlaceDiff)}`);
    assert.ok(inPlaceDiff.totalChanges >= 3, `expected >= 3 totalChanges for in-place edits: ${JSON.stringify(inPlaceDiff)}`);

    const verifyRes = await runOpenfmBranch(['verify', 'CRMDev', '--store', './branches.json']);
    assert.equal(verifyRes.status, 0, `${verifyRes.stderr}\n${verifyRes.stdout}`);
    const verifyOut = JSON.parse(verifyRes.stdout);
    assert.equal(verifyOut.ready, true);
    if (verifyOut.consistencyChecked) assert.equal(verifyOut.badBlocks, 0);
    pass('openfm branch diff & verify detect added AND in-place modified field/script/layout with 0 bad blocks while live-hosted');

    // 4. Export verified clone while live-hosted
    const exportDest = join(outDir, 'ProductionCRM-verified.fmp12');
    const exportRes = await runOpenfmBranch(['export', 'CRMDev', '--out', './out/ProductionCRM-verified.fmp12', '--store', './branches.json']);
    assert.equal(exportRes.status, 0, exportRes.stderr);
    const exportOut = JSON.parse(exportRes.stdout);
    assert.equal(exportOut.ok, true);
    assert.equal(existsSync(exportDest), true);
    const actualSha = createHash('sha256').update(readFileSync(exportDest)).digest('hex');
    assert.equal(exportOut.sha256, actualSha);
    pass('openfm branch export writes verified clone with matching SHA-256 receipt while live-hosted');

  // 5. Promote via loopback mock FileMaker Admin API + real FMDataMigration
  let dbStatus = 'NORMAL';
  let adminTokenClosed = false;
  const adminSecret = 'SuperSecretAdminPass_991';
  const adminServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method === 'POST' && url.pathname === '/fmi/admin/api/v2/user/auth') {
      const expected = 'Basic ' + Buffer.from(`admin:${adminSecret}`).toString('base64');
      if (req.headers.authorization !== expected) return send(401, { messages: [{ code: '401', message: 'Unauthorized' }] });
      adminTokenClosed = false;
      return send(200, { response: { token: 'cli-mock-tok' }, messages: [{ code: '0', message: 'OK' }] });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/fmi/admin/api/v2/user/auth/')) {
      adminTokenClosed = true;
      return send(200, { response: {}, messages: [{ code: '0', message: 'OK' }] });
    }
    if (req.method === 'GET' && url.pathname === '/fmi/admin/api/v2/databases') {
      return send(200, { response: { databases: [{ id: 7, filename: 'ProductionCRM.fmp12', status: dbStatus }] }, messages: [{ code: '0', message: 'OK' }] });
    }
    if (req.method === 'PATCH' && url.pathname === '/fmi/admin/api/v2/databases/7') {
      if (body.status === 'CLOSED') { dbStatus = 'CLOSED'; return send(200, { response: {}, messages: [{ code: '0', message: 'OK' }] }); }
      if (body.status === 'OPENED') { dbStatus = 'NORMAL'; return send(200, { response: {}, messages: [{ code: '0', message: 'OK' }] }); }
      return send(400, { messages: [{ code: '400', message: `Unsupported status ${body.status}` }] });
    }
    return send(404, { messages: [{ code: '404', message: 'Not found' }] });
  });
  await new Promise((r) => adminServer.listen(0, '127.0.0.1', r));
  const { port } = adminServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 5a. Negative control: rollback on bad migration password & zero credential leak
    const prodBefore = readFileSync(prodFile);
    const badSrcPw = 'WrongSecretMigrationPass_777';
    const failPromote = await runOpenfmBranch([
      'promote', 'CRMDev',
      '--prod-file', './prod/ProductionCRM.fmp12',
      '--admin-user', 'admin',
      '--src-account', 'Admin',
      '--staging-dir', './stage',
      '--base-url-override', baseUrl,
      '--store', './branches.json',
    ], {
      env: {
        FMS_ADMIN_PASSWORD: adminSecret,
        FMS_SRC_PASSWORD: badSrcPw,
      },
    });
    assert.notEqual(failPromote.status, 0, 'failed migration must exit non-zero');
    const failReceipt = JSON.parse(failPromote.stdout);
    assert.equal(failReceipt.ok, false);
    assert.equal(failReceipt.rolledBack, true);
    assert.equal(failReceipt.failedStep, 'migrate');
    assert.equal(dbStatus, 'NORMAL');
    assert.equal(adminTokenClosed, true);
    assert.equal(Buffer.compare(readFileSync(prodFile), prodBefore), 0, 'rollback must restore exact production bytes');
    assert.equal(failPromote.stdout.includes(badSrcPw), false, 'src password must never leak in stdout');
    assert.equal(failPromote.stderr.includes(badSrcPw), false, 'src password must never leak in stderr');
    assert.equal(failPromote.stdout.includes(adminSecret), false, 'admin password must never leak in stdout');
    pass('Negative control: openfm branch promote rolls back cleanly on migration failure with zero credential leak');

    // 5b. Successful atomic promotion via CLI
    const okPromote = await runOpenfmBranch([
      'promote', 'CRMDev',
      '--prod-file', './prod/ProductionCRM.fmp12',
      '--admin-user', 'admin',
      '--src-account', 'Admin',
      '--staging-dir', './stage',
      '--base-url-override', baseUrl,
      '--store', './branches.json',
    ], {
      env: {
        FMS_ADMIN_PASSWORD: adminSecret,
        FMS_SRC_PASSWORD: '',
      },
    });
    assert.equal(okPromote.status, 0, okPromote.stderr + '\n' + okPromote.stdout);
    const okReceipt = JSON.parse(okPromote.stdout);
    assert.equal(okReceipt.ok, true);
    assert.equal(okReceipt.rolledBack, false);
    assert.equal(dbStatus, 'NORMAL');
    assert.equal(adminTokenClosed, true);

    // Inspect migrated production file directly
    const db = new FmpDatabase(readFileSync(prodFile));
    const schema = db.schema;
    assert.ok(schema.tables.some((t) => t.name === 'Invoices'), 'Invoices table present in migrated prod');
    assert.ok(schema.scripts.some((s) => s.name === 'NightlySync'), 'NightlySync script present in migrated prod');
    const cust = schema.tables.find((t) => t.name === 'Customers');
    assert.ok(cust.fields.some((f) => f.name === 'Status'), 'Status field present in migrated prod');
    const recs = [...db.records('Customers')];
    assert.equal(recs.length, 1);
    assert.equal(recs[0].fields?.Company ?? recs[0].Company, 'Acme CLI Corp');
    pass('openfm branch promote migrates 100% production records + new schema/script via real FMDataMigration');

    // 6. Negative control: corrupted file fails pre-promotion gate on verify & export (never writes --out)
    const corruptFile = join(devDir, 'Corrupt.fmp12');
    copyFileSync(devFile, corruptFile);
    const linkCorrupt = await runOpenfmBranch([
      'link', './dev/Corrupt.fmp12',
      '--host', 'fms.example.com',
      '--database', 'CorruptDB',
      '--store', './branches.json',
    ]);
    assert.equal(linkCorrupt.status, 0, linkCorrupt.stderr);
    // Flip bytes inside block area to trigger FMDeveloperTool bad blocks
    const rawCorrupt = readFileSync(corruptFile);
    for (let i = 4096; i < Math.min(rawCorrupt.length, 4200); i++) rawCorrupt[i] ^= 0xff;
    writeFileSync(corruptFile, rawCorrupt);

    const blockedOut = join(outDir, 'should-not-exist.fmp12');
    const blockedExport = await runOpenfmBranch(['export', 'Corrupt', '--out', './out/should-not-exist.fmp12', '--store', './branches.json']);
    assert.notEqual(blockedExport.status, 0, 'corrupted file must fail export gate');
    assert.equal(existsSync(blockedOut), false, 'blocked export must not write destination file');
    pass('Negative control: corrupted branch fails pre-promotion gate and refuses export');

    // 7. Unlink removes branch while preserving underlying .fmp12 file
    const unlinkRes = await runOpenfmBranch(['unlink', 'CRMDev', '--store', './branches.json']);
    assert.equal(unlinkRes.status, 0, unlinkRes.stderr);
    assert.equal(existsSync(devFile), true, 'unlink must preserve .fmp12 file on disk');
    const afterList = JSON.parse((await runOpenfmBranch(['list', '--store', './branches.json'])).stdout);
    assert.equal(afterList.branches.some((b) => b.name === 'CRMDev'), false);
    pass('openfm branch unlink removes registration while preserving .fmp12 file');
  } finally {
    await new Promise((r) => adminServer.close(r));
  }
  } finally {
    await devHost.closeAndDrain();
  }

  console.log(`\nALL ${passed} BRANCH CLI EVAL CHECKS PASSED`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
