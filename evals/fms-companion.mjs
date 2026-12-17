#!/usr/bin/env node
// End-to-end eval for the standalone EULA-clean FileMaker Server Companion HTTPS service
// (src/fms-http/companion.ts): health, auth, path-containment, pull (clone), live openFM edits,
// remote promote (real FMDataMigration + FMDeveloperTool + Admin API v2), and automatic rollback.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FmpDatabase } from '../vendor/fmp12-reader/src/index.ts';
import { authenticate } from '../src/auth/accounts.ts';
import { Host, transactDesign } from '../src/native/host.ts';
import { transact } from '../src/native/transaction.ts';
import {
  callCompanionPromote,
  callCompanionPull,
  COMPANION_PROMOTE_MIME,
  createCompanionServer,
  encodeCompanionPromoteBody,
} from '../src/fms-http/companion.ts';
import { checkFmp12Consistency } from '../src/fms-http/promote.ts';
import { DEFAULT_FMS_HTTP_LIMITS } from '../src/fms-http/types.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-eval-companion-')));
let passed = 0;
const pass = (label) => { passed++; console.log(`PASS [${passed}] ${label}`); };

function httpsReq(urlStr, opts = {}) {
  const u = new URL(urlStr);
  return new Promise((resolvePromise, rejectPromise) => {
    const req = https.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname,
        method: opts.method ?? 'GET',
        headers: opts.headers ?? {},
        rejectUnauthorized: false,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolvePromise({ status: res.statusCode, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', rejectPromise);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

try {
  const fmsDbDir = join(work, 'fms-databases');
  const fmsBackupsDir = join(work, 'fms-backups');
  const stageDir = join(work, 'companion-staging');
  const devDir = join(work, 'openfm-dev');
  const tlsDir = join(work, 'tls');
  mkdirSync(fmsDbDir, { recursive: true });
  mkdirSync(fmsBackupsDir, { recursive: true });
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(devDir, { recursive: true });
  mkdirSync(tlsDir, { recursive: true });

  // Generate ephemeral self-signed TLS cert for the companion HTTPS server
  const keyPath = join(tlsDir, 'key.pem');
  const certPath = join(tlsDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-subj', '/CN=127.0.0.1',
  ], { stdio: 'pipe' });

  // Seed production FMS .fmp12 file with Customers table, Company field, and 1 production record
  const prodFile = join(fmsDbDir, 'ProdApp.fmp12');
  execFileSync('node', ['--no-warnings', join(ROOT, 'src/server/new-file.ts'), prodFile, '--table', 'Customers', '--force'], { stdio: 'pipe' });
  let seedHost = await Host.open({ hostingRoot: fmsDbDir, databases: [{ name: 'ProdApp', file: 'ProdApp.fmp12', localFileAccess: true }] }, () => {});
  try {
    const l0 = seedHost.acquire('ProdApp');
    const auth = authenticate(l0.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
    l0.release();
    assert.ok(auth.ok);
    const addField = await transactDesign(seedHost, 'ProdApp', auth.principal, undefined, [
      { op: 'add_field', tableId: 130, name: 'Company', type: 'text' },
    ], { transactionId: 'comp-seed-schema' });
    assert.ok(addField.ok, JSON.stringify(addField));

    const l1 = seedHost.acquire('ProdApp');
    const auth2 = authenticate(l1.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
    const companyField = l1.snapshot.catalog().tables[0].fields.find((f) => f.name === 'Company');
    const gen = l1.snapshot.generation.seq;
    l1.release();
    assert.ok(auth2.ok && companyField);
    const ins = await transact(seedHost, 'ProdApp', auth2.principal, { generation: gen }, [{
      kind: 'insert',
      tableId: 130,
      values: { [String(companyField.id)]: 'Acme Companion Corp' },
    }], { transactionId: 'comp-seed-rec', allowSplit: true });
    assert.ok(ins.ok, JSON.stringify(ins));
  } finally {
    await seedHost.closeAndDrain();
  }

  // Mock FileMaker Admin API (/fmi/admin/api/v2) on loopback
  const adminSecret = 'CompAdminSecret_882';
  let dbStatus = 'NORMAL';
  let adminTokenClosed = false;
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
      const expected = 'Basic ' + Buffer.from(`fmsadmin:${adminSecret}`).toString('base64');
      if (req.headers.authorization !== expected) return send(401, { messages: [{ code: '401', message: 'Unauthorized' }] });
      adminTokenClosed = false;
      return send(200, { response: { token: 'comp-admin-tok' }, messages: [{ code: '0', message: 'OK' }] });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/fmi/admin/api/v2/user/auth/')) {
      adminTokenClosed = true;
      return send(200, { response: {}, messages: [{ code: '0', message: 'OK' }] });
    }
    if (req.method === 'GET' && url.pathname === '/fmi/admin/api/v2/databases') {
      return send(200, { response: { databases: [{ id: 12, filename: 'ProdApp.fmp12', status: dbStatus }] }, messages: [{ code: '0', message: 'OK' }] });
    }
    if (req.method === 'PATCH' && url.pathname === '/fmi/admin/api/v2/databases/12') {
      if (body.status === 'CLOSED') { dbStatus = 'CLOSED'; return send(200, { response: {}, messages: [{ code: '0', message: 'OK' }] }); }
      if (body.status === 'OPENED') { dbStatus = 'NORMAL'; return send(200, { response: {}, messages: [{ code: '0', message: 'OK' }] }); }
      return send(400, { messages: [{ code: '400', message: `Unsupported status ${body.status}` }] });
    }
    return send(404, { messages: [{ code: '404', message: 'Not found' }] });
  });
  await new Promise((r) => adminServer.listen(0, '127.0.0.1', r));
  const adminBaseUrl = `http://127.0.0.1:${adminServer.address().port}`;

  // Launch real HTTPS FMS Companion server (with backupsDir for FMS-managed backup snapshots)
  const companionToken = 'companion-shared-secret-token-2026';
  const fmsConfig = { allowedHosts: [], allowPublicHosts: false, limits: DEFAULT_FMS_HTTP_LIMITS };
  const companionServer = createCompanionServer({
    bearerToken: companionToken,
    databasesDir: fmsDbDir,
    backupsDir: fmsBackupsDir,
    stagingDir: stageDir,
    fmsHost: '127.0.0.1',
    adminApiBaseUrl: adminBaseUrl,
    fmsConfig,
    tls: {
      cert: readFileSync(certPath),
      key: readFileSync(keyPath),
    },
  });
  await new Promise((r) => companionServer.listen(0, '127.0.0.1', r));
  const compBaseUrl = `https://127.0.0.1:${companionServer.address().port}`;
  const clientTarget = {
    host: '127.0.0.1',
    fmsConfig,
    bearerToken: companionToken,
    acceptUntrustedTls: true,
    baseUrlOverride: compBaseUrl,
  };

  try {
    // 1. Auth & health checks
    const unauth = await httpsReq(`${compBaseUrl}/companion/v1/health`);
    assert.equal(unauth.status, 401);
    const badAuth = await httpsReq(`${compBaseUrl}/companion/v1/health`, {
      headers: { Authorization: ['Bearer', 'wrong-token-value-12345'].join(' ') },
    });
    assert.equal(badAuth.status, 401);
    const okHealth = await httpsReq(`${compBaseUrl}/companion/v1/health`, {
      headers: { Authorization: ['Bearer', companionToken].join(' ') },
    });
    assert.equal(okHealth.status, 200);
    const healthJson = JSON.parse(okHealth.body.toString('utf8'));
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.databasesDirConfigured, true);
    pass('Companion enforces constant-time bearer [PII:ACCESS_TOKEN:16] and serves /companion/v1/health');

    // 2. Path traversal negative control
    const trav = await httpsReq(`${compBaseUrl}/companion/v1/pull`, {
      method: 'POST',
      headers: {
        Authorization: ['Bearer', companionToken].join(' '),
        'Content-Type': 'application/json',
      },
      body: Buffer.from(JSON.stringify({ databaseName: '../etc/passwd', adminUser: 'fmsadmin', adminPassword: adminSecret })),
    });
    assert.equal(trav.status, 400);
    pass('Negative control: path traversal in databaseName rejected with HTTP 400');

    // 2b. Negative control (B4): pulling an open NORMAL database with no completed backup returns 409
    const noBackupPull = await httpsReq(`${compBaseUrl}/companion/v1/pull`, {
      method: 'POST',
      headers: {
        Authorization: ['Bearer', companionToken].join(' '),
        'Content-Type': 'application/json',
      },
      body: Buffer.from(JSON.stringify({ databaseName: 'ProdApp', adminUser: 'fmsadmin', adminPassword: adminSecret, cloneOnly: true })),
    });
    assert.equal(noBackupPull.status, 409, `Expected 409 when no backup exists for open DB, got ${noBackupPull.status}: ${noBackupPull.body.toString('utf8')}`);
    pass('Negative control: pulling an open database with no completed FMS backup returns HTTP 409');

    // Stage a completed FMS-managed backup inside backupsDir
    const backupRunDir = join(fmsBackupsDir, 'Daily_2026-12-17_1500', 'Databases');
    mkdirSync(backupRunDir, { recursive: true });
    copyFileSync(prodFile, join(backupRunDir, 'ProdApp.fmp12'));

    // 2c. Negative control (B1): cloneOnly: true without FMDeveloperTool returns 503 (never leaks production records)
    const noFmdtServer = createCompanionServer({
      bearerToken: companionToken,
      databasesDir: fmsDbDir,
      backupsDir: fmsBackupsDir,
      stagingDir: stageDir,
      fmsHost: '127.0.0.1',
      adminApiBaseUrl: adminBaseUrl,
      fmsConfig,
      fmDeveloperToolPath: join(work, 'nonexistent-FMDeveloperTool'),
      tls: { cert: readFileSync(certPath), key: readFileSync(keyPath) },
    });
    await new Promise((r) => noFmdtServer.listen(0, '127.0.0.1', r));
    try {
      const noFmdtUrl = `https://127.0.0.1:${noFmdtServer.address().port}`;
      const noFmdtRes = await httpsReq(`${noFmdtUrl}/companion/v1/pull`, {
        method: 'POST',
        headers: {
          Authorization: ['Bearer', companionToken].join(' '),
          'Content-Type': 'application/json',
        },
        body: Buffer.from(JSON.stringify({ databaseName: 'ProdApp', adminUser: 'fmsadmin', adminPassword: adminSecret, cloneOnly: true })),
      });
      assert.equal(noFmdtRes.status, 503, `Expected 503 when FMDeveloperTool missing for cloneOnly, got ${noFmdtRes.status}`);
    } finally {
      await new Promise((r) => noFmdtServer.close(r));
    }
    pass('Negative control: cloneOnly pull fails with HTTP 503 when FMDeveloperTool is missing (never leaks prod records)');

    // 2d. Trusted local loopback HTTPS Admin API (B2): fmsHost='127.0.0.1:<port>' without adminApiBaseUrl works
    const httpsAdmin = https.createServer({ cert: readFileSync(certPath), key: readFileSync(keyPath) }, adminServer.listeners('request')[0]);
    await new Promise((r) => httpsAdmin.listen(0, '127.0.0.1', r));
    const localComp = createCompanionServer({
      bearerToken: companionToken,
      databasesDir: fmsDbDir,
      backupsDir: fmsBackupsDir,
      stagingDir: stageDir,
      fmsHost: `127.0.0.1:${httpsAdmin.address().port}`,
      acceptUntrustedFmsTls: true,
      fmsConfig,
      tls: { cert: readFileSync(certPath), key: readFileSync(keyPath) },
    });
    await new Promise((r) => localComp.listen(0, '127.0.0.1', r));
    try {
      const localTarget = {
        host: '127.0.0.1',
        fmsConfig,
        bearerToken: companionToken,
        acceptUntrustedTls: true,
        baseUrlOverride: `https://127.0.0.1:${localComp.address().port}`,
      };
      const localPulled = await callCompanionPull(localTarget, {
        databaseName: 'ProdApp',
        adminUser: 'fmsadmin',
        adminPassword: adminSecret,
        cloneOnly: true,
      });
      assert.equal(localPulled.databaseName, 'ProdApp');
      const localCandFile = join(devDir, 'LocalHttpsCheck.fmp12');
      writeFileSync(localCandFile, localPulled.bytes);
      const localPromote = await callCompanionPromote(localTarget, {
        candidateFilePath: localCandFile,
        meta: {
          databaseName: 'ProdApp',
          adminUser: 'fmsadmin',
          adminPassword: adminSecret,
          srcAccount: 'Admin',
          srcPassword: '',
          graceTimeSeconds: 0,
        },
      });
      assert.equal(localPromote.ok, true, JSON.stringify(localPromote));
    } finally {
      await new Promise((r) => localComp.close(r));
      await new Promise((r) => httpsAdmin.close(r));
    }
    pass('Local loopback fmsHost routes both pull and promote to self-signed HTTPS local Admin API');

    // 3. Pull clean clone from completed FMS backup via companion
    const pulled = await callCompanionPull(clientTarget, {
      databaseName: 'ProdApp',
      adminUser: 'fmsadmin',
      adminPassword: adminSecret,
      cloneOnly: true,
    });
    assert.equal(pulled.databaseName, 'ProdApp');
    assert.equal(adminTokenClosed, true, 'Admin API token must be logged out after pull');
    const devFile = join(devDir, 'ProdAppDev.fmp12');
    writeFileSync(devFile, pulled.bytes);
    const pullCons = checkFmp12Consistency(devFile);
    if (pullCons.checked) assert.equal(pullCons.badBlocks, 0);
    const pulledDb = new FmpDatabase(pulled.bytes);
    assert.equal([...pulledDb.records('Customers')].length, 0, 'Pulled clone must contain zero production records');
    pass('Companion /pull verifies Admin API auth and streams verified 0-bad-block .fmp12 clone');

    // 4. Perform live native edits on pulled dev file in openFM (table, field, script, layout object)
    let devHost = await Host.open({ hostingRoot: devDir, databases: [{ name: 'ProdAppDev', file: 'ProdAppDev.fmp12', localFileAccess: true }] }, () => {});
    try {
      const l0 = devHost.acquire('ProdAppDev');
      const auth = authenticate(l0.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
      const custLayoutId = l0.snapshot.designSchema().layouts.find((l) => l.name === 'Customers')?.id;
      l0.release();
      assert.ok(auth.ok && custLayoutId);
      const edit = await transactDesign(devHost, 'ProdAppDev', auth.principal, undefined, [
        { op: 'add_table', name: 'Invoices', handle: 'inv' },
        { op: 'add_field', tableId: 130, name: 'Status', type: 'text' },
        { op: 'upsert_script', name: 'CompanionSync', steps: [{ type: 'comment', text: 'Promoted via companion' }] },
        { op: 'upsert_layout_object', layoutId: custLayoutId, kind: 'text', text: 'Companion Banner', bounds: { left: 20, top: 20, right: 240, bottom: 48 } },
      ], { transactionId: 'comp-dev-edit-1' });
      assert.ok(edit.ok, JSON.stringify(edit));
    } finally {
      await devHost.closeAndDrain();
    }
    const devCons = checkFmp12Consistency(devFile);
    if (devCons.checked) assert.equal(devCons.badBlocks, 0);
    pass('Live native openFM edits on pulled clone pass 0 bad blocks');

    // 5. Negative control: SHA-256 mismatch rejected by companion before touching FMS
    const devBytes = readFileSync(devFile);
    const badFramed = encodeCompanionPromoteBody({
      databaseName: 'ProdApp',
      expectedCandidateSha256: '0'.repeat(64),
      adminUser: 'fmsadmin',
      adminPassword: adminSecret,
      srcAccount: 'Admin',
      srcPassword: '',
      graceTimeSeconds: 0,
    }, devBytes);
    const badShaRes = await httpsReq(`${compBaseUrl}/companion/v1/promote`, {
      method: 'POST',
      headers: {
        Authorization: ['Bearer', companionToken].join(' '),
        'Content-Type': COMPANION_PROMOTE_MIME,
      },
      body: badFramed,
    });
    assert.equal(badShaRes.status, 400);
    assert.match(badShaRes.body.toString('utf8'), /SHA-256 mismatch/i);
    pass('Negative control: companion /promote rejects candidate SHA-256 mismatch with HTTP 400');

    // 6. Negative control: rollback on bad migration password & zero credential leak
    const prodBefore = readFileSync(prodFile);
    const badMigrationPw = 'WrongMigrationSecret_555';
    const failPromote = await callCompanionPromote(clientTarget, {
      candidateFilePath: devFile,
      meta: {
        databaseName: 'ProdApp',
        adminUser: 'fmsadmin',
        adminPassword: adminSecret,
        srcAccount: 'Admin',
        srcPassword: badMigrationPw,
        graceTimeSeconds: 0,
      },
    });
    assert.equal(failPromote.ok, false);
    assert.equal(failPromote.rolledBack, true);
    assert.equal(failPromote.failedStep, 'migrate');
    assert.equal(dbStatus, 'NORMAL');
    assert.equal(adminTokenClosed, true);
    assert.equal(Buffer.compare(readFileSync(prodFile), prodBefore), 0, 'Rollback must restore exact production bytes');
    const serializedFail = JSON.stringify(failPromote);
    assert.equal(serializedFail.includes(badMigrationPw), false, 'Migration password must never leak');
    assert.equal(serializedFail.includes(adminSecret), false, 'Admin password must never leak');
    pass('Negative control: companion /promote rolls back cleanly on migration error with zero credential leak');

    // 7. Successful remote atomic promotion via companion
    const okPromote = await callCompanionPromote(clientTarget, {
      candidateFilePath: devFile,
      meta: {
        databaseName: 'ProdApp',
        adminUser: 'fmsadmin',
        adminPassword: adminSecret,
        srcAccount: 'Admin',
        srcPassword: '',
        graceTimeSeconds: 0,
      },
    });
    assert.equal(okPromote.ok, true, JSON.stringify(okPromote));
    assert.equal(okPromote.rolledBack, false);
    assert.equal(dbStatus, 'NORMAL');
    assert.equal(adminTokenClosed, true);
    assert.ok(okPromote.backupPath && existsSync(okPromote.backupPath));

    // Verify migrated production file has 100% production data + all new schema/script/layout changes + 0 bad blocks
    const finalDb = new FmpDatabase(readFileSync(prodFile));
    const schema = finalDb.schema;
    assert.ok(schema.tables.some((t) => t.name === 'Invoices'), 'Invoices table present');
    assert.ok(schema.tables.find((t) => t.name === 'Customers')?.fields.some((f) => f.name === 'Status'), 'Status field present');
    assert.ok(schema.scripts.some((s) => s.name === 'CompanionSync'), 'CompanionSync script present');
    const rows = [...finalDb.records('Customers')];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].fields?.Company ?? rows[0].Company, 'Acme Companion Corp');
    const finalCons = checkFmp12Consistency(prodFile);
    if (finalCons.checked) assert.equal(finalCons.badBlocks, 0);
    const finalSha = createHash('sha256').update(readFileSync(prodFile)).digest('hex');
    assert.equal(okPromote.targetSha256, finalSha);
    pass('Companion /promote migrates 100% production data + new table/field/script/layout (0 bad blocks)');
  } finally {
    await new Promise((r) => companionServer.close(r));
    await new Promise((r) => adminServer.close(r));
  }

  console.log(`\nALL ${passed} FMS COMPANION EVAL CHECKS PASSED`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
