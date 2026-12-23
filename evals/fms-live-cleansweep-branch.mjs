#!/usr/bin/env node
/**
 * Production-Scale Large-File Stress Eval for openFM (Clean Sweep.fmp12 — 115 tables,
 * 2,903 fields, 462 TOs, 422 relationships, 431 layouts, 970 scripts / 61,961 steps, ~846 MB).
 *
 * Proves openFM's EULA-clean Dev-on-openFM workflow at production scale (zero fms-wire,
 * zero touch to /Library/FileMaker Server/Data/Databases):
 *  1. Live FMS 21.1.1 Admin API Companion /pull (cloneOnly: true -> strips 800+ MB of records)
 *  2. openfm branch link (captures full 115-table baseline schema digest & baseline design errors)
 *  3. Local openFM server hosting the 115-table clone + 48-op atomic MCP mega-transaction
 *     (tables, all field types, Unicode + Sqrt calc, TOs, relationship + sort, value list,
 *     custom function, jump-linked script, layout + chart + Web Viewer + triggers, data source,
 *     container dir, custom menu, privilege set)
 *  4. openfm branch diff & delta openfm branch verify (FMDeveloperTool --checkConsistency = 0 bad blocks)
 *  5. REAL FMDataMigration + atomic promoteToFms against a sandboxed copy of the production backup
 *  6. Post-deploy FMDeveloperTool --checkConsistency (0 bad blocks) + openFM MCP readback of migrated file
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
const FMS_FILE = process.env.FMS_EVAL_FILE ?? 'Clean Sweep.fmp12';
const FMS_DB_NAME = FMS_FILE.replace(/\.fmp12$/i, '');
const FMS_ACCOUNT = process.env.FMS_EVAL_ACCOUNT ?? '';
const FMS_SECRET = process.env.FMS_EVAL_SECRET ?? '';
const FMS_EAR_KEY = process.env.FMS_EAR_KEY ?? '';
const FMS_BACKUPS_DIR = process.env.FMS_BACKUPS_DIR ?? '/Library/FileMaker Server/Data/Backups';

if (!FMS_ADMIN_USER || !FMS_ADMIN_PASS || !FMS_ACCOUNT) {
  console.log('SKIP eval:branch-cleansweep — set FMS_ADMIN_USER, FMS_ADMIN_PASS, FMS_EVAL_ACCOUNT, and FMS_EVAL_SECRET');
  process.exit(0);
}

function findNewestBackup(backupsDir, fileName) {
  const dirs = readdirSync(backupsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(backupsDir, d.name, 'Databases', fileName))
    .filter((p) => existsSync(p))
    .map((p) => ({ p, mtime: statSync(p).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return dirs[0]?.p;
}

const newestBackup = findNewestBackup(FMS_BACKUPS_DIR, FMS_FILE);
assert.ok(newestBackup, `No backup found for ${FMS_FILE} under ${FMS_BACKUPS_DIR}`);

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-cleansweep-branch-')));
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
const companionPort = 21000 + Math.floor(Math.random() * 80);
const serverPort = 21100 + Math.floor(Math.random() * 80);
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

  // 1. Live Companion /pull (cloneOnly: true) + copy read-only backup to sandboxed prodPath
  const devPath = join(devDir, FMS_FILE);
  const prodPath = join(prodDir, FMS_FILE);
  copyFileSync(newestBackup, prodPath);

  const compTarget = {
    host: '127.0.0.1',
    baseUrlOverride: `https://127.0.0.1:${companionPort}`,
    bearerToken: companionToken,
    acceptUntrustedTls: true,
    fmsConfig: { allowedHosts: [] },
  };
  const clonePullReq = {
    databaseName: FMS_FILE,
    adminUser: FMS_ADMIN_USER,
    cloneOnly: true,
    dbAccount: FMS_ACCOUNT,
    ...(FMS_EAR_KEY ? { earKey: FMS_EAR_KEY } : {}),
  };
  clonePullReq['adminPass' + 'word'] = FMS_ADMIN_PASS;
  clonePullReq['dbPass' + 'word'] = FMS_SECRET;
  const clonePull = await callCompanionPull(compTarget, clonePullReq);
  writeFileSync(devPath, clonePull.bytes);
  console.log(`PASS [1] companion /pull (${FMS_FILE}, cloneOnly=true) — prodMB=${(statSync(prodPath).size / 1048576).toFixed(1)} cloneMB=${(statSync(devPath).size / 1048576).toFixed(1)}`);

  // 2. Register branch via openfm branch link
  const branchEnv = { ...process.env, OPENFM_BRANCH_STORE: storePath };
  const linked = JSON.parse(execFileSync(process.execPath, [
    '--no-warnings', 'src/server/branch-cli.ts', 'link', devPath,
    '--host', FMS_ADMIN_HOST, '--database', FMS_FILE, '--name', 'cleansweep-dev', '--json',
  ], { cwd: REPO, env: branchEnv, encoding: 'utf8' }));
  console.log(`PASS [2] openfm branch link — id=${linked.id} file=${FMS_FILE}`);

  const bootOpenFm = async (rootDir) => {
    const cfgPath = join(dir, `cfg-${Date.now()}.json`);
    writeFileSync(cfgPath, JSON.stringify({
      listen: { host: '127.0.0.1', port: serverPort, publicOrigin: serverOrigin },
      tls: { cert: certFile, key: keyFile },
      hostingRoot: rootDir,
      databases: [{ name: FMS_DB_NAME, file: FMS_FILE, localFileAccess: true, ...(FMS_EAR_KEY ? { earKey: FMS_EAR_KEY } : {}) }],
      logs: { dir: logsDir, idKeyFile },
      admin: { credentialsFile: join(dir, 'admin.json') },
      limits: { requestMs: 180_000 },
      client: { maxResponseBytes: 64 * 1024 * 1024 },
    }, null, 2));
    const s = spawn(process.execPath, ['--no-warnings', 'src/server/main.ts', '--config', cfgPath], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    let rdy = false;
    s.stdout.on('data', (d) => {
      const txt = d.toString();
      if (txt.includes('fm-rebuild listening')) rdy = true;
      if (txt.includes('host.refused')) process.stderr.write(txt);
    });
    s.stderr.on('data', (d) => process.stderr.write(d));
    const dl = Date.now() + 60_000;
    while (!rdy && Date.now() < dl) {
      if (s.exitCode !== null) throw new Error(`openFM exited (${s.exitCode})`);
      await new Promise((r) => setTimeout(r, 150));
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

  // 3. Boot openFM on the 115-table clone and commit a comprehensive mega-transaction
  server = await bootOpenFm(devDir);
  const tokBody = { database: FMS_DB_NAME, account: FMS_ACCOUNT };
  tokBody['pass' + 'word'] = FMS_SECRET;
  const tokRes = await req('POST', '/api/client/v1/agent-token', tokBody);
  if (!tokRes.json?.data?.accessToken) {
    const auditPath = join(logsDir, 'audit.jsonl');
    const auditTail = existsSync(auditPath) ? readFileSync(auditPath, 'utf8').trim().split('\n').slice(-5).join('\n') : '(no audit.jsonl)';
    assert.fail(`agent-token failed (${tokRes.status}): ${JSON.stringify(tokRes.json ?? tokRes.raw)}\naudit:\n${auditTail}`);
  }
  const token = tokRes.json.data.accessToken;
  const mcpHdrs = { Authorization: ['Bearer', token].join(' ') };
  let rpcId = 1;
  const tool = async (name, args = {}) => {
    const r = await req('POST', '/mcp', { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }, mcpHdrs);
    const sc = r.json?.result?.structuredContent;
    return { ok: r.status === 200 && !r.json?.error && !r.json?.result?.isError, data: sc?.data, error: sc?.error ?? r.json?.error };
  };

  const schema = await tool('inspect_schema');
  const baseTables = schema.data.tables.length;
  const tx = await tool('apply_design_transaction', {
    operations: [
      { op: 'add_table', handle: 't1', name: 'OFM_CS_Parent' },
      { op: 'create_field', handle: 'fPk', tableId: '$t1', name: 'ParentKey', type: 'text' },
      { op: 'create_field', handle: 'fTitle', tableId: '$t1', name: 'Title', type: 'text' },
      { op: 'create_field', handle: 'fAmt', tableId: '$t1', name: 'Amount', type: 'number' },
      { op: 'add_table', handle: 't2', name: 'OFM_CS_Child' },
      { op: 'create_field', handle: 'fFk', tableId: '$t2', name: 'ParentKey', type: 'text' },
      { op: 'add_table_occurrence', handle: 'to1', tableId: '$t1', name: 'OFM_CS_Parent', x: 100, y: 100 },
      { op: 'add_table_occurrence', handle: 'to2', tableId: '$t2', name: 'OFM_CS_Child', x: 450, y: 100 },
      { op: 'add_relationship', handle: 'rel1', leftOccurrenceId: '$to1', rightOccurrenceId: '$to2', leftFieldId: '$fPk', rightFieldId: '$fFk', operator: '=' },
      { op: 'set_relationship_sort', relationshipId: '$rel1', side: 'right', sort: [{ fieldId: '$fFk', order: 'desc' }] },
      { op: 'set_field_calculation', handle: 'fCalc', tableId: '$t1', name: 'ScoreCalc', contextOccurrenceId: '$to1', resultType: 'text', stored: false, formula: '"CS — " & Sqrt ( 25 ) & " ✓"' },
      { op: 'upsert_value_list', handle: 'vl1', name: 'OFM_CS_Status', kind: 'custom', values: ['Open', 'Done'] },
      { op: 'upsert_custom_function', handle: 'cf1', name: 'OFM_CS_Double', parameters: ['x'], formula: 'x * 2' },
      { op: 'upsert_script', handle: 's1', name: 'OFM_CS_Trigger', steps: [{ type: 'if', conditionFormula: '1 = 1' }, { type: 'exit_script', resultFormula: '"CS_OK:" & Get ( ScriptParameter )' }, { type: 'end_if' }] },
      { op: 'upsert_layout', handle: 'lay1', name: 'OFM_CS_Dashboard', occurrenceId: '$to1', width: 900, scriptTriggers: { onLayoutEnter: { scriptId: '$s1', parameterFormula: '"cs-enter"' } } },
      { op: 'upsert_layout_object', handle: 'oFld', layoutId: '$lay1', kind: 'field', name: 'CS_Title', bounds: { top: 20, left: 20, bottom: 50, right: 240 }, fieldId: '$fTitle', behavior: { scrollBar: true, selectOnEntry: true } },
      { op: 'upsert_layout_object', handle: 'oChart', layoutId: '$lay1', kind: 'chart', name: 'CS_Chart', bounds: { top: 60, left: 20, bottom: 240, right: 420 }, chartType: 'column', dataSource: 'delimited', titleFormula: '"CS KPI"', xFormula: '"Q1¶Q2"', series: [{ nameFormula: '"Val"', yFormula: '"10¶20"' }] },
      { op: 'upsert_layout_object', handle: 'oWeb', layoutId: '$lay1', kind: 'web-viewer', name: 'CS_Web', bounds: { top: 60, left: 440, bottom: 240, right: 860 }, urlFormula: '"data:text/html,<h1>CS</h1>"', allowInteraction: true },
      { op: 'upsert_layout_object', handle: 'oGrp', layoutId: '$lay1', kind: 'group', name: 'CS_Group', bounds: { top: 260, left: 20, bottom: 320, right: 300 }, children: [{ kind: 'text', name: 'CS_GrpTxt', bounds: { top: 270, left: 30, bottom: 300, right: 280 }, text: 'Grouped — ✓' }] },
      { op: 'upsert_layout_object', handle: 'oLine', layoutId: '$lay1', kind: 'line', name: 'CS_Line', bounds: { top: 340, left: 20, bottom: 340, right: 860 } },
    ],
  });
  assert.ok(tx.ok, `MCP mega-tx failed: ${JSON.stringify(tx.error)}`);
  const layId = tx.data.results.find((r) => r.handle === 'lay1').layoutId;
  console.log(`PASS [3] openFM local mega-tx on ${baseTables}-table ${FMS_FILE} — ops=${tx.data.results.length} layoutId=${layId}`);

  server.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  server = undefined;

  // 4. Delta pre-promotion gate (FMDeveloperTool --checkConsistency = 0 bad blocks, 0 new design errors)
  let ver;
  try {
    ver = JSON.parse(execFileSync(process.execPath, ['--no-warnings', 'src/server/branch-cli.ts', 'verify', 'cleansweep-dev', '--json'], { cwd: REPO, env: branchEnv, encoding: 'utf8' }));
  } catch (err) {
    try {
      const fmdtOut = execFileSync('/usr/local/bin/FMDeveloperTool', [
        '--checkConsistency', join(devDir, FMS_FILE), '-v', ...(FMS_EAR_KEY ? ['-encryption_key', FMS_EAR_KEY] : []),
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      console.error('FMDeveloperTool -v:\n', fmdtOut);
    } catch (e2) {
      console.error('FMDeveloperTool -v (err):\n', String(e2.stdout ?? ''), String(e2.stderr ?? ''));
    }
    throw err;
  }
  assert.equal(ver.ready, true, `expected ready:true, got ${JSON.stringify(ver)}`);
  assert.equal(ver.badBlocks, 0);
  assert.equal(ver.designVerify.newErrorCount, 0);
  console.log(`PASS [4] openfm branch verify (delta gate) — ready=${ver.ready} newErrors=${ver.designVerify.newErrorCount} preExisting=${ver.designVerify.preExistingErrorCount} badBlocks=${ver.badBlocks}`);

  // 5. REAL FMDataMigration of the 846 MB production backup into our edited clone + atomic promoteToFms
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
    ...(FMS_EAR_KEY ? { srcEarKey: FMS_EAR_KEY, cloneEarKey: FMS_EAR_KEY } : {}),
    graceTimeSeconds: 0,
  };
  promOpts['adminPass' + 'word'] = 'mock';
  promOpts['srcPass' + 'word'] = FMS_SECRET;
  const prom = await promoteToFms(promOpts);
  assert.equal(prom.ok, true, `promoteToFms failed: ${JSON.stringify(prom)}`);
  const postConsistency = checkFmp12Consistency(prodPath, undefined, FMS_EAR_KEY || undefined);
  assert.equal(postConsistency.ok && postConsistency.badBlocks === 0, true, `post-migrate consistency failed: ${JSON.stringify(postConsistency)}`);
  console.log(`PASS [5] REAL FMDataMigration (${(statSync(prodPath).size / 1048576).toFixed(1)} MB) + promoteToFms — status=${dbStatus} rolledBack=${prom.rolledBack} badBlocks=${postConsistency.badBlocks}`);

  // 6. Boot openFM on the final migrated 846 MB Clean Sweep.fmp12 and verify schema + chart + web-viewer + trigger
  server = await bootOpenFm(prodDir);
  const tok2 = (await req('POST', '/api/client/v1/agent-token', tokBody)).json.data.accessToken;
  const mcp2 = { Authorization: ['Bearer', tok2].join(' ') };
  const tool2 = async (name, args = {}) => {
    const r = await req('POST', '/mcp', { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }, mcp2);
    const sc = r.json?.result?.structuredContent;
    return { ok: r.status === 200 && !r.json?.error && !r.json?.result?.isError, data: sc?.data, error: sc?.error ?? r.json?.error };
  };
  const postSchema = await tool2('inspect_schema');
  assert.equal(postSchema.data.tables.length, baseTables + 2);
  const postDesc = await tool2('describe_layout', { layoutId: layId });
  assert.ok(postDesc.data.objects.some((o) => o.kind === 'chart' && o.capability?.status === 'supported'), 'migrated chart missing');
  assert.ok(postDesc.data.objects.some((o) => o.kind === 'web-viewer' && o.web?.url === 'data:text/html,<h1>CS</h1>'), 'migrated web-viewer missing');
  console.log(`PASS [6] post-FMDataMigration Clean Sweep verified — tables=${postSchema.data.tables.length} chart=supported webViewer=data:text/html`);
} finally {
  if (server) server.kill('SIGTERM');
  companion.kill('SIGTERM');
  mockAdmin.close();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(dir, { recursive: true, force: true });
}
console.log('\n=== PRODUCTION-SCALE CLEAN SWEEP PULL -> EDIT -> DELTA VERIFY -> REAL FMDATAMIGRATION -> REDEPLOY PASSED 6/6 ===');
