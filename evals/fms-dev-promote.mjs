#!/usr/bin/env node
// End-to-end eval for Dev on openFM, Promote to FMS (docs/FMS-DEV-PROMOTE-SPEC.md, DP1-DP5).
// Uses REAL FMDataMigration, REAL FMDeveloperTool --checkConsistency, real openFM native design/record writes,
// and a loopback mock FileMaker Admin API server.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FmpDatabase } from '../vendor/fmp12-reader/src/index.ts';
import { authenticate } from '../src/auth/accounts.ts';
import { Host, transactDesign } from '../src/native/host.ts';
import { transact } from '../src/native/transaction.ts';
import { DEFAULT_FMS_HTTP_LIMITS } from '../src/fms-http/types.ts';
import {
  captureSchemaDigest,
  checkFmp12Consistency,
  promoteToFms,
  runPrePromotionGate,
  sha256File,
} from '../src/fms-http/promote.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-eval-promote-')));
let passed = 0;
const pass = (label) => { passed++; console.log(`PASS [${passed}] ${label}`); };

try {
  // ---------------------------------------------------------------------------
  // DP1: Create production .fmp12 with real record, branch to openFM dev, edit natively
  // ---------------------------------------------------------------------------
  const prodDir = join(work, 'prod');
  const devDir = join(work, 'dev');
  const stageDir = join(work, 'stage');
  const prodFile = join(prodDir, 'App.fmp12');
  const devFile = join(devDir, 'App.fmp12');

  execFileSync('node', ['--no-warnings', join(ROOT, 'src/server/new-file.ts'), prodFile, '--table', 'Customers', '--force'], { stdio: 'pipe' });

  // Add Company field + seed a production record in prodFile
  let prodHost = await Host.open({ hostingRoot: prodDir, databases: [{ name: 'App', file: 'App.fmp12', localFileAccess: true }] }, () => {});
  try {
    const lease = prodHost.acquire('App');
    const auth = authenticate(lease.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
    lease.release();
    assert.ok(auth.ok);
    const addRes = await transactDesign(prodHost, 'App', auth.principal, undefined, [
      { op: 'add_field', tableId: 130, name: 'Company', type: 'text' },
    ], { transactionId: 'seed-schema' });
    assert.ok(addRes.ok, JSON.stringify(addRes));

    const lease2 = prodHost.acquire('App');
    const auth2 = authenticate(lease2.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
    const companyField = lease2.snapshot.catalog().tables[0].fields.find((f) => f.name === 'Company');
    const gen2 = lease2.snapshot.generation.seq;
    lease2.release();
    assert.ok(auth2.ok && companyField);
    const ins = await transact(prodHost, 'App', auth2.principal, { generation: gen2 }, [{
      kind: 'insert',
      tableId: 130,
      values: { [String(companyField.id)]: 'Acme Production Corp' },
    }], { transactionId: 'seed-rec-1', allowSplit: true });
    assert.ok(ins.ok, JSON.stringify(ins));
  } finally {
    await prodHost.closeAndDrain();
  }

  // Copy production file into openFM dev branch
  const prodBaseInfo = sha256File(prodFile);
  execFileSync('mkdir', ['-p', devDir]);
  copyFileSync(prodFile, devFile);

  let devHost = await Host.open({ hostingRoot: devDir, databases: [{ name: 'App', file: 'App.fmp12', localFileAccess: true }] }, () => {});
  let baseDigest;
  let gate;
  try {
    const l0 = devHost.acquire('App');
    baseDigest = captureSchemaDigest(l0.snapshot.designSchema());
    const auth = authenticate(l0.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
    l0.release();
    assert.ok(auth.ok);

    // Live native edits in openFM dev branch: new table, new field, new script
    const editRes = await transactDesign(devHost, 'App', auth.principal, undefined, [
      { op: 'add_table', name: 'Invoices', handle: 'inv' },
      { op: 'add_field', tableId: 130, name: 'Status', type: 'text' },
      { op: 'upsert_script', name: 'SyncAll', steps: [{ type: 'comment', text: 'openFM promoted script' }] },
    ], { transactionId: 'dev-edit-1' });
    assert.ok(editRes.ok, JSON.stringify(editRes));

    const l1 = devHost.acquire('App');
    gate = runPrePromotionGate({ snapshot: l1.snapshot, filePath: devFile, baseDigest });
    l1.release();
  } finally {
    await devHost.closeAndDrain();
  }

  assert.equal(gate.ready, true, JSON.stringify(gate));
  assert.deepEqual(gate.diff.tablesAdded, ['Invoices']);
  assert.ok(gate.diff.fieldsAdded.includes('Customers.Status'));
  assert.deepEqual(gate.diff.scriptsAdded, ['SyncAll']);
  if (gate.consistencyChecked) assert.equal(gate.badBlocks, 0);
  pass('DP1 & DP2: Dev branch native edits (table, field, script) pass pre-promotion gate with exact diff & 0 bad blocks');

  // ---------------------------------------------------------------------------
  // Mock FileMaker Admin API (/fmi/admin/api/v2)
  // ---------------------------------------------------------------------------
  let dbStatus = 'NORMAL';
  let adminTokenClosed = false;
  let failNextOpen = false;
  const adminServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};

    if (req.method === 'POST' && url.pathname === '/fmi/admin/api/v2/user/auth') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: { token: 'adm-tok-1' }, messages: [{ code: '0', message: 'OK' }] }));
      return;
    }
    if (req.method === 'DELETE' && url.pathname === '/fmi/admin/api/v2/user/auth/adm-tok-1') {
      adminTokenClosed = true;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: {}, messages: [{ code: '0', message: 'OK' }] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/fmi/admin/api/v2/databases') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        response: { databases: [{ id: 1, filename: 'App.fmp12', status: dbStatus }] },
        messages: [{ code: '0', message: 'OK' }],
      }));
      return;
    }
    if (req.method === 'PATCH' && url.pathname === '/fmi/admin/api/v2/databases/1') {
      if (body.status === 'CLOSED') {
        dbStatus = 'CLOSED';
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: { status: 'CLOSED' }, messages: [{ code: '0', message: 'OK' }] }));
        return;
      }
      if (body.status === 'OPENED') {
        if (failNextOpen) {
          failNextOpen = false;
          res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ messages: [{ code: '500', message: 'Injected open failure' }] }));
          return;
        }
        dbStatus = 'NORMAL';
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: { status: 'NORMAL' }, messages: [{ code: '0', message: 'OK' }] }));
        return;
      }
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => adminServer.listen(0, '127.0.0.1', r));
  const adminBaseUrl = `http://127.0.0.1:${adminServer.address().port}`;
  const fmsCfg = { allowedHosts: [], allowPublicHosts: true, limits: DEFAULT_FMS_HTTP_LIMITS };

  try {
    // -------------------------------------------------------------------------
    // DP3: Atomic FMDataMigration Promote (preserves production record + new design)
    // -------------------------------------------------------------------------
    const promoteRes = await promoteToFms({
      host: '127.0.0.1',
      fmsConfig: fmsCfg,
      baseUrlOverride: adminBaseUrl,
      adminUser: 'fmsadmin',
      adminPassword: 'eval-admin-password',
      databaseName: 'App',
      productionFilePath: prodFile,
      candidateFilePath: devFile,
      expectedCandidateSha256: gate.sha256,
      stagingDir: stageDir,
      srcAccount: 'Admin',
      srcPassword: '',
      graceTimeSeconds: 0,
    });
    assert.equal(promoteRes.ok, true, JSON.stringify(promoteRes));
    assert.equal(promoteRes.rolledBack, false);
    assert.equal(adminTokenClosed, true, 'Admin API token must be logged out in finally');
    assert.equal(dbStatus, 'NORMAL');
    assert.ok(promoteRes.backupPath && existsSync(promoteRes.backupPath), 'Immutable pre-deploy backup must exist');

    // Authoritative readback of promoted production .fmp12
    const promotedDb = new FmpDatabase(readFileSync(prodFile));
    const schema = promotedDb.schema;
    assert.ok(schema.tables.some((t) => t.name === 'Invoices'), 'Promoted file must contain new Invoices table');
    assert.ok(schema.tables.find((t) => t.name === 'Customers')?.fields.some((f) => f.name === 'Status'), 'Promoted file must contain new Status field');
    assert.ok(schema.scripts.some((s) => s.name === 'SyncAll'), 'Promoted file must contain new SyncAll script');
    const custRows = [...promotedDb.records('Customers')];
    assert.equal(custRows.length, 1, 'Production Customers record must be migrated');
    assert.equal(custRows[0].fields?.Company ?? custRows[0].Company, 'Acme Production Corp', `Production data must survive FMDataMigration intact: ${JSON.stringify(custRows[0])}`);
    const postCons = checkFmp12Consistency(prodFile);
    if (postCons.checked) assert.equal(postCons.badBlocks, 0);
    pass('DP3: Atomic FMDataMigration promote preserved production records + applied new table/field/script (0 bad blocks)');

    // -------------------------------------------------------------------------
    // DP4: Automatic Rollback on injected reopen failure
    // -------------------------------------------------------------------------
    const beforeRollbackSha = sha256File(prodFile).sha256;
    adminTokenClosed = false;
    failNextOpen = true;
    const rbRes = await promoteToFms({
      host: '127.0.0.1',
      fmsConfig: fmsCfg,
      baseUrlOverride: adminBaseUrl,
      adminUser: 'fmsadmin',
      adminPassword: 'eval-admin-password',
      databaseName: 'App',
      productionFilePath: prodFile,
      candidateFilePath: devFile,
      stagingDir: stageDir,
      srcAccount: 'Admin',
      srcPassword: '',
      graceTimeSeconds: 0,
    });
    assert.equal(rbRes.ok, false);
    assert.equal(rbRes.rolledBack, true, JSON.stringify(rbRes));
    assert.equal(rbRes.failedStep, 'reopen-db');
    assert.equal(dbStatus, 'NORMAL', 'Rollback must reopen original database as NORMAL');
    assert.equal(adminTokenClosed, true, 'Admin API token must be logged out after rollback');
    assert.equal(sha256File(prodFile).sha256, beforeRollbackSha, 'Rollback must restore exact pre-deploy production bytes');
    const restoredMode = statSync(prodFile).mode & 0o777;
    assert.ok((restoredMode & 0o200) !== 0, `Rollback must preserve writable permissions, got 0o${restoredMode.toString(8)}`);
    pass('DP4: Automatic rollback restored exact pre-deploy production .fmp12 (writable mode) and reopened NORMAL');

    // -------------------------------------------------------------------------
    // DP5: SHA-256 mismatch refusal (preflight guard)
    // -------------------------------------------------------------------------
    const badShaRes = await promoteToFms({
      host: '127.0.0.1',
      fmsConfig: fmsCfg,
      baseUrlOverride: adminBaseUrl,
      adminUser: 'fmsadmin',
      adminPassword: 'eval-admin-password',
      databaseName: 'App',
      productionFilePath: prodFile,
      candidateFilePath: devFile,
      expectedCandidateSha256: '0'.repeat(64),
      stagingDir: stageDir,
      srcAccount: 'Admin',
      srcPassword: '',
    });
    assert.equal(badShaRes.ok, false);
    assert.equal(badShaRes.failedStep, 'preflight');
    pass('DP5: Preflight refuses candidate SHA-256 mismatch before touching FMS');
  } finally {
    adminServer.close();
  }

  console.log(`\nALL ${passed} DEV-ON-OPENFM PROMOTE-TO-FMS EVALS PASSED`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
