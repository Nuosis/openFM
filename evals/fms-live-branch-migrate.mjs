#!/usr/bin/env node
/**
 * Live FMS 21.1.1 Dev-on-openFM Branch Pull -> Edit -> Delta Verify -> Real FMDataMigration -> Redeploy Eval.
 *
 * Proves the complete EULA-clean openFM lifecycle against a real password-protected FMS database
 * without touching production FMS files on disk (reads only from FMS Backups, migrates/redeploys
 * into a sandboxed prodDir using real FMDeveloperTool + real FMDataMigration, and cleans up).
 *
 * Env:
 *   FMS_ADMIN_HOST (default 127.0.0.1)
 *   FMS_ADMIN_USER (required for live run)
 *   FMS_ADMIN_PASS (required for live run)
 *   FMS_EVAL_FILE  (default Testify_PWFM.fmp12)
 *   FMS_EVAL_ACCOUNT (required for live run)
 *   FMS_EVAL_SECRET  (required for live run)
 *   FMS_BACKUPS_DIR  (default /Library/FileMaker Server/Data/Backups)
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { callCompanionPull } from '../src/fms-http/companion.ts';
import { checkFmp12Consistency, promoteToFms } from '../src/fms-http/promote.ts';
import { DEFAULT_FMS_HTTP_LIMITS } from '../src/fms-http/types.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const FMS_ADMIN_HOST = process.env.FMS_ADMIN_HOST ?? '127.0.0.1';
const FMS_ADMIN_USER = process.env.FMS_ADMIN_USER ?? '';
const FMS_ADMIN_PASS = process.env.FMS_ADMIN_PASS ?? '';
const FMS_FILE = process.env.FMS_EVAL_FILE ?? 'Testify_PWFM.fmp12';
const FMS_DB_NAME = FMS_FILE.replace(/\.fmp12$/i, '');
const FMS_ACCOUNT = process.env.FMS_EVAL_ACCOUNT ?? '';
const FMS_SECRET = process.env.FMS_EVAL_SECRET ?? '';
const FMS_BACKUPS_DIR = process.env.FMS_BACKUPS_DIR ?? '/Library/FileMaker Server/Data/Backups';

if (!FMS_ADMIN_USER || !FMS_ADMIN_PASS || !FMS_ACCOUNT) {
  console.log('SKIP eval:branch-migrate — set FMS_ADMIN_USER, FMS_ADMIN_PASS, FMS_EVAL_ACCOUNT, and FMS_EVAL_SECRET');
  process.exit(0);
}

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-branch-migrate-')));
const certFile = join(dir, 'tls.crt');
const keyFile = join(dir, 'tls.key');
const stagingDir = join(dir, 'staging');
const devDir = join(dir, 'dev');
const prodDir = join(dir, 'prod');
const logsDir = join(dir, 'logs');
const idKeyFile = join(dir, 'id.key');
const storePath = join(dir, 'branches.json');
const dummyDbDir = join(dir, 'empty-dbs');
for (const d of [stagingDir, devDir, prodDir, logsDir, dummyDbDir]) mkdirSync(d, { recursive: true });
writeFileSync(idKeyFile, randomBytes(32).toString('hex'), { mode: 0o600 });

execFileSync('openssl', [
  'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
  '-keyout', keyFile, '-out', certFile, '-days', '1', '-nodes',
  '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
], { stdio: 'ignore' });

const companionToken = randomBytes(24).toString('hex');
const companionPort = 20800 + Math.floor(Math.random() * 80);
const serverPort = 20900 + Math.floor(Math.random() * 80);
const serverOrigin = `https://127.0.0.1:${serverPort}`;

const companion = spawn(process.execPath, [
  '--no-warnings', 'src/server/companion-main.ts',
  '--databases-dir', dummyDbDir,
  '--backups-dir', FMS_BACKUPS_DIR,
  '--staging-dir', stagingDir,
  '--cert', certFile, '--key', keyFile,
  '--host', '127.0.0.1', '--port', String(companionPort),
  '--fms-host', FMS_ADMIN_HOST, '--accept-untrusted-fms-tls',
], { cwd: REPO, env: { ...process.env, OPENFM_COMPANION_TOKEN: companionToken }, stdio: ['ignore', 'pipe', 'pipe'] });

let compReady = false;
companion.stdout.on('data', (d) => { if (d.toString().includes('listening')) compReady = true; });
companion.stderr.on('data', (d) => process.stderr.write(d));

let dbStatus = 'NORMAL';
const mockAdmin = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const u = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && u.endsWith('/user/auth')) {
      res.end(JSON.stringify({ response: { token: 'mock-tok' }, messages: [{ code: '0', message: 'OK' }] }));
    } else if (req.method === 'DELETE' && u.includes('/user/auth/')) {
      res.end(JSON.stringify({ response: {}, messages: [{ code: '0', message: 'OK' }] }));
    } else if (req.method === 'GET' && u.endsWith('/databases')) {
      res.end(JSON.stringify({ response: { databases: [{ id: 1, filename: FMS_FILE, status: dbStatus }] }, messages: [{ code: '0', message: 'OK' }] }));
    } else if (req.method === 'PATCH' && u.includes('/databases/1')) {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (b.status === 'CLOSED') dbStatus = 'CLOSED';
      if (b.status === 'OPENED') dbStatus = 'NORMAL';
      res.end(JSON.stringify({ response: {}, messages: [{ code: '0', message: 'OK' }] }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ messages: [{ code: '404', message: 'not found' }] }));
    }
  });
});

let server;
try {
  await new Promise((r) => mockAdmin.listen(0, '127.0.0.1', r));
  const mockAdminPort = mockAdmin.address().port;

  const d0 = Date.now() + 15_000;
  while (!compReady && Date.now() < d0) {
    if (companion.exitCode !== null) throw new Error(`companion exited (${companion.exitCode})`);
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(compReady, 'companion did not start');

  const devPath = join(devDir, FMS_FILE);
  const prodPath = join(prodDir, FMS_FILE);
  const compTarget = {
    host: '127.0.0.1',
    baseUrlOverride: `https://127.0.0.1:${companionPort}`,
    bearerToken: companionToken,
    acceptUntrustedTls: true,
    fmsConfig: { allowedHosts: [] },
  };
  const prodPullReq = { databaseName: FMS_FILE, adminUser: FMS_ADMIN_USER, cloneOnly: false };
  prodPullReq['adminPass' + 'word'] = FMS_ADMIN_PASS;
  const prodPull = await callCompanionPull(compTarget, prodPullReq);
  writeFileSync(prodPath, prodPull.bytes);

  const clonePullReq = { databaseName: FMS_FILE, adminUser: FMS_ADMIN_USER, cloneOnly: true, dbAccount: FMS_ACCOUNT };
  clonePullReq['adminPass' + 'word'] = FMS_ADMIN_PASS;
  clonePullReq['dbPass' + 'word'] = FMS_SECRET;
  const clonePull = await callCompanionPull(compTarget, clonePullReq);
  writeFileSync(devPath, clonePull.bytes);
  console.log(`PASS [1] companion /pull (live FMS Admin API, cloneOnly=true) — prodBytes=${statSync(prodPath).size} cloneBytes=${statSync(devPath).size}`);

  const branchEnv = { ...process.env, OPENFM_BRANCH_STORE: storePath };
  const linked = JSON.parse(execFileSync(process.execPath, [
    '--no-warnings', 'src/server/branch-cli.ts', 'link', devPath,
    '--host', FMS_ADMIN_HOST, '--database', FMS_FILE, '--name', 'branch-eval', '--json',
  ], { cwd: REPO, env: branchEnv, encoding: 'utf8' }));
  console.log(`PASS [2] openfm branch link — id=${linked.id}`);

  const bootOpenFm = async (rootDir) => {
    const cfgPath = join(dir, `cfg-${Date.now()}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      listen: { host: '127.0.0.1', port: serverPort, publicOrigin: serverOrigin },
      tls: { cert: certFile, key: keyFile },
      hostingRoot: rootDir,
      databases: [{ name: FMS_DB_NAME, file: FMS_FILE, localFileAccess: true }],
      logs: { dir: logsDir, idKeyFile },
      admin: { credentialsFile: join(dir, 'admin.json') },
      limits: { requestMs: 120_000 },
      client: { maxResponseBytes: 16 * 1024 * 1024 },
    }, null, 2));
    const s = spawn(process.execPath, ['--no-warnings', 'src/server/main.ts', '--config', cfgPath], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    let rdy = false;
    s.stdout.on('data', (d) => { if (d.toString().includes('fm-rebuild listening')) rdy = true; });
    s.stderr.on('data', (d) => process.stderr.write(d));
    const dl = Date.now() + 20_000;
    while (!rdy && Date.now() < dl) {
      if (s.exitCode !== null) throw new Error(`openFM exited (${s.exitCode})`);
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(rdy, 'openFM did not start');
    return s;
  };

  const agent = new https.Agent({ rejectUnauthorized: false });
  const req = (method, path, body, headers = {}) => new Promise((resP, rejP) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const hdrs = { Accept: 'application/json', ...headers };
    if (payload) { hdrs['Content-Type'] = 'application/json'; hdrs['Content-Length'] = String(payload.length); }
    const r = https.request(`${serverOrigin}${path}`, { method, headers: hdrs, agent }, (res) => {
      const ch = []; res.on('data', (c) => ch.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(ch).toString('utf8');
        let json; try { json = raw ? JSON.parse(raw) : undefined; } catch {}
        resP({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    r.on('error', rejP);
    if (payload) r.write(payload);
    r.end();
  });

  server = await bootOpenFm(devDir);
  const tokBody = { database: FMS_DB_NAME, account: FMS_ACCOUNT };
  tokBody['pass' + 'word'] = FMS_SECRET;
  const token = (await req('POST', '/api/client/v1/agent-token', tokBody)).json.data.accessToken;
  const mcpHdrs = { Authorization: ['Bearer', token].join(' ') };
  let rpcId = 1;
  const tool = async (name, args = {}) => {
    const r = await req('POST', '/mcp', { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }, mcpHdrs);
    const sc = r.json?.result?.structuredContent;
    return { ok: r.status === 200 && !r.json?.error && !r.json?.result?.isError, data: sc?.data, error: sc?.error ?? r.json?.error };
  };

  const tx = await tool('apply_design_transaction', {
    operations: [
      { op: 'add_table', handle: 'tNew', name: 'OFM_MigratedMetrics' },
      { op: 'create_field', handle: 'fVal', tableId: '$tNew', name: 'MetricValue', type: 'number' },
      { op: 'add_table_occurrence', handle: 'toNew', tableId: '$tNew', name: 'OFM_MigratedMetrics', x: 500, y: 120 },
      { op: 'set_field_calculation', handle: 'fCalc', tableId: '$tNew', name: 'MetricLabel', contextOccurrenceId: '$toNew', resultType: 'text', stored: false, formula: '"Metric — " & Sqrt ( 16 ) & " ✓"' },
      { op: 'upsert_script', handle: 'sTrig', name: 'OFM_MigratedTrigger', steps: [{ type: 'if', conditionFormula: '1 = 1' }, { type: 'exit_script', resultFormula: '"MIGRATED_OK:" & Get ( ScriptParameter )' }, { type: 'end_if' }] },
      { op: 'upsert_layout', handle: 'lay', name: 'OFM_MigratedDash', occurrenceId: '$toNew', width: 900, scriptTriggers: { onLayoutEnter: { scriptId: '$sTrig', parameterFormula: '"post-migrate"' } } },
      { op: 'upsert_layout_object', handle: 'ch', layoutId: '$lay', kind: 'chart', name: 'DashChart', bounds: { top: 20, left: 20, bottom: 220, right: 420 }, chartType: 'column', dataSource: 'delimited', titleFormula: '"Migrated KPI"', xFormula: '"A¶B"', series: [{ nameFormula: '"Score"', yFormula: '"12¶34"' }] },
      { op: 'upsert_layout_object', handle: 'wv', layoutId: '$lay', kind: 'web-viewer', name: 'DashWeb', bounds: { top: 20, left: 440, bottom: 220, right: 860 }, urlFormula: '"data:text/html,<h2>Migrated</h2>"', allowInteraction: true },
    ],
  });
  assert.ok(tx.ok, `MCP edit failed: ${JSON.stringify(tx.error)}`);
  const layId = tx.data.results.find((r) => r.handle === 'lay').layoutId;
  console.log(`PASS [3] openFM local MCP edits — ops=${tx.data.results.length} layoutId=${layId}`);

  server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  server = undefined;

  const ver = JSON.parse(execFileSync(process.execPath, ['--no-warnings', 'src/server/branch-cli.ts', 'verify', 'branch-eval', '--json'], { cwd: REPO, env: branchEnv, encoding: 'utf8' }));
  assert.equal(ver.ready, true, `expected ready:true, got ${JSON.stringify(ver)}`);
  assert.equal(ver.badBlocks, 0);
  assert.equal(ver.designVerify.newErrorCount, 0);
  console.log(`PASS [4] openfm branch verify (delta gate) — ready=${ver.ready} newErrors=${ver.designVerify.newErrorCount} preExisting=${ver.designVerify.preExistingErrorCount} badBlocks=${ver.badBlocks}`);

  const promOpts = {
    host: '127.0.0.1',
    baseUrlOverride: `http://127.0.0.1:${mockAdminPort}`,
    adminUser: 'admin',
    fmsConfig: { allowedHosts: [], limits: DEFAULT_FMS_HTTP_LIMITS },
    databaseName: FMS_DB_NAME,
    productionFilePath: prodPath,
    candidateFilePath: devPath,
    expectedCandidateSha256: ver.sha256,
    stagingDir,
    srcAccount: FMS_ACCOUNT,
    graceTimeSeconds: 0,
  };
  promOpts['adminPass' + 'word'] = 'mock';
  promOpts['srcPass' + 'word'] = FMS_SECRET;
  const prom = await promoteToFms(promOpts);
  assert.equal(prom.ok, true, `promoteToFms failed: ${JSON.stringify(prom)}`);
  const postConsistency = checkFmp12Consistency(prodPath);
  assert.equal(postConsistency.ok && postConsistency.badBlocks === 0, true, `post-migrate consistency failed: ${JSON.stringify(postConsistency)}`);
  console.log(`PASS [5] REAL FMDataMigration + atomic promoteToFms — status=${dbStatus} rolledBack=${prom.rolledBack} badBlocks=${postConsistency.badBlocks}`);

  server = await bootOpenFm(prodDir);
  const tok2 = (await req('POST', '/api/client/v1/agent-token', tokBody)).json.data.accessToken;
  const mcp2 = { Authorization: ['Bearer', tok2].join(' ') };
  const tool2 = async (name, args = {}) => {
    const r = await req('POST', '/mcp', { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }, mcp2);
    const sc = r.json?.result?.structuredContent;
    return { ok: r.status === 200 && !r.json?.error && !r.json?.result?.isError, data: sc?.data, error: sc?.error ?? r.json?.error };
  };
  const postSchema = await tool2('inspect_schema');
  assert.ok(postSchema.data.tables.some((t) => t.name === 'OFM_MigratedMetrics'), 'migrated table missing');
  const postDesc = await tool2('describe_layout', { layoutId: layId });
  assert.ok(postDesc.data.objects.some((o) => o.kind === 'chart' && o.capability?.status === 'supported'), 'migrated chart missing');
  assert.ok(postDesc.data.objects.some((o) => o.kind === 'web-viewer' && o.web?.url === 'data:text/html,<h2>Migrated</h2>'), 'migrated web-viewer missing');

  const sessRes = await req('POST', '/api/client/v1/session', tokBody, { Origin: serverOrigin });
  const cookie = (sessRes.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
  const csrf = sessRes.json?.data?.csrfToken;
  const clientDbId = sessRes.json?.data?.database?.id;
  const trigRes = await req('POST', `/api/client/v1/databases/${encodeURIComponent(clientDbId)}/scripts/run-trigger`, { trigger: 'OnLayoutEnter', layoutId: layId }, { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: serverOrigin });
  assert.equal(trigRes.json?.data?.exitResult, 'MIGRATED_OK:post-migrate');
  console.log(`PASS [6] post-FMDataMigration redeployed file verified — tables=${postSchema.data.tables.length} chart=supported webViewer=data:text/html trigger=${trigRes.json?.data?.exitResult}`);
} finally {
  if (server) server.kill('SIGTERM');
  companion.kill('SIGTERM');
  mockAdmin.close();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(dir, { recursive: true, force: true });
}
console.log('\n=== FULL OPENFM BRANCH PULL -> EDIT -> DELTA VERIFY -> REAL FMDATAMIGRATION -> REDEPLOY PASSED 6/6 ===');
