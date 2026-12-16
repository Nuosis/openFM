#!/usr/bin/env node
// End-to-end HTTPS eval for:
//  1. openfm://skills/development-process (resources, prompts, get_development_process tool, initialize instructions)
//  2. Local .openfm workspace (global + project preferences, context.md, missingFields, secret rejection, CLI init)
//  3. Hosted PortalStore workspace parity (per-user global + per-target project profiles, secret rejection)
//  4. Optional Hosted Extension isolation (OPENFM_HOSTED_EXTENSION=none advertises 0 kai_* tools and boots cleanly)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import https from 'node:https';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const BLANK_TEMPLATE = join(REPO, 'assets', 'templates', 'blank.fmp12');
const work = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-ws-eval-')));
const openfmHome = join(work, 'home-openfm');
const projectDir = join(work, 'project');
const localStateDir = join(work, 'local-state');
mkdirSync(openfmHome, { recursive: true });
mkdirSync(projectDir, { recursive: true });

function httpsReq(origin, method, path, headers = {}, body = null, ca = undefined) {
  const u = new URL(origin);
  return new Promise((resolveReq, rejectReq) => {
    const r = https.request(
      {
        hostname: u.hostname,
        port: Number(u.port || 443),
        path,
        method,
        ...(ca ? { ca } : { rejectUnauthorized: false }),
        headers,
      },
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

async function waitForListening(proc, label) {
  let out = '';
  let err = '';
  proc.stdout.on('data', (d) => { out += d.toString(); });
  proc.stderr.on('data', (d) => { err += d.toString(); });
  await new Promise((resolveWait, rejectWait) => {
    const t = setTimeout(() => rejectWait(new Error(`${label} timeout\nOUT:\n${out}\nERR:\n${err}`)), 15_000);
    proc.stdout.on('data', () => {
      if (out.includes('fm-rebuild listening')) {
        clearTimeout(t);
        resolveWait();
      }
    });
    proc.on('exit', (c) => {
      clearTimeout(t);
      rejectWait(new Error(`${label} exited ${c}\nOUT:\n${out}\nERR:\n${err}`));
    });
  });
}

try {
  // -------------------------------------------------------------------------
  // 1. CLI `init-workspace.ts` scaffolding
  // -------------------------------------------------------------------------
  execFileSync('node', ['--no-warnings', join(REPO, 'src', 'server', 'init-workspace.ts'), projectDir], { stdio: 'pipe' });
  assert.ok(existsSync(join(projectDir, '.openfm', 'preferences.json')), 'init should create preferences.json');
  assert.ok(existsSync(join(projectDir, '.openfm', 'context.md')), 'init should create context.md');
  assert.ok(existsSync(join(projectDir, '.openfm', '.gitignore')), 'init should create .gitignore');

  // Create a local .fmp12 inside projectDir
  const localDbPath = join(projectDir, 'SampleApp.fmp12');
  execFileSync('node', ['--no-warnings', join(REPO, 'src', 'server', 'new-file.ts'), localDbPath, '--table', 'Customers', '--force'], { stdio: 'pipe' });

  // -------------------------------------------------------------------------
  // 2. Local mode MCP server (with OPENFM_HOSTED_EXTENSION=none)
  // -------------------------------------------------------------------------
  const localPort = 18100 + Math.floor(Math.random() * 1500);
  const localOrigin = `https://127.0.0.1:${localPort}`;
  const localSrv = spawn(
    'node',
    ['--no-warnings', join(REPO, 'src', 'server', 'main.ts'), '--file', localDbPath, '--port', String(localPort), '--state-dir', localStateDir],
    {
      cwd: REPO,
      env: { ...process.env, OPENFM_HOME: openfmHome, OPENFM_HOSTED_EXTENSION: 'none' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  try {
    await waitForListening(localSrv, 'local openFM');
    const ca = readFileSync(join(localStateDir, 'tls', 'ca.pem'));
    const tokRes = await httpsReq(
      localOrigin,
      'POST',
      '/api/client/v1/agent-token',
      { 'Content-Type': 'application/json' },
      JSON.stringify({ database: 'SampleApp', account: 'Admin', password: '' }),
      ca,
    );
    assert.equal(tokRes.status, 201, tokRes.data);
    const token = tokRes.json.data.accessToken;

    let rpcId = 1;
    const mcp = async (method, params = {}) => {
      const r = await httpsReq(
        localOrigin,
        'POST',
        '/mcp',
        { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
        ca,
      );
      assert.equal(r.status, 200, r.data);
      assert.ok(!r.json.error, `MCP ${method} error: ${JSON.stringify(r.json.error)}`);
      return r.json.result;
    };
    const callTool = async (name, args = {}) => {
      const res = await mcp('tools/call', { name, arguments: args });
      return { isError: Boolean(res.isError), body: JSON.parse(res.content[0].text) };
    };

    // Initialize advertises both best-practices and development-process + workspace_get_context
    const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'eval', version: '1.0' } });
    assert.ok(init.instructions.includes('openfm://skills/development-process'));
    assert.ok(init.instructions.includes('workspace_get_context'));

    // Resources list & read
    const resList = await mcp('resources/list');
    const uris = resList.resources.map((r) => r.uri);
    assert.ok(uris.includes('openfm://skills/development-process'));
    assert.ok(uris.includes('openfm://skills/development-process/evals-verification'));
    assert.ok(uris.includes('openfm://workspace/context'));
    assert.ok(uris.includes('openfm://workspace/preferences'));

    const procRes = await mcp('resources/read', { uri: 'openfm://skills/development-process' });
    assert.ok(procRes.contents[0].text.includes('Flow-Driven Development'));
    assert.ok(procRes.contents[0].text.includes('Clarity Hosted'));

    // Prompts list & get
    const promptList = await mcp('prompts/list');
    const pNames = promptList.prompts.map((p) => p.name);
    for (const reqName of ['onboard_workspace', 'plan_change', 'diagnose_issue', 'verify_change']) {
      assert.ok(pNames.includes(reqName), `missing prompt ${reqName}`);
    }
    const onboard = await mcp('prompts/get', { name: 'onboard_workspace', arguments: { goal: 'Build CRM' } });
    assert.ok(onboard.messages[0].content.text.includes('workspace_get_context'));

    // Tools list: has workspace_* and get_development_process, ZERO kai_* tools
    const tList = await mcp('tools/list');
    const tNames = tList.tools.map((t) => t.name);
    assert.ok(tNames.includes('get_development_process'));
    assert.ok(tNames.includes('workspace_get_context'));
    assert.ok(tNames.includes('workspace_update_preferences'));
    assert.ok(tNames.includes('workspace_save_context'));
    assert.equal(tNames.filter((n) => n.startsWith('kai_')).length, 0, 'local mode must not advertise kai_* tools');

    // get_development_process tool
    const dp = await callTool('get_development_process', { topic: 'delegation-roles' });
    assert.equal(dp.isError, false);
    assert.ok(dp.body.data.markdown.includes('Role Separation'));

    // workspace_get_context initially shows starter prefs + missingFields (workflow.roles, verification.uiEntryUrl)
    const ws0 = await callTool('workspace_get_context');
    assert.equal(ws0.isError, false);
    assert.equal(ws0.body.data.mode, 'local');
    assert.equal(ws0.body.data.initialized, true);
    assert.equal(ws0.body.data.kaiAvailable, false);
    assert.ok(ws0.body.data.missingFields.some((f) => f.field === 'workflow.roles'));

    // Secret rejection on workspace_update_preferences
    const badSecretKey = await callTool('workspace_update_preferences', {
      scope: 'project',
      preferences: { verification: { apiKey: 'ofm_live_1234567890abcdef' } },
    });
    assert.equal(badSecretKey.isError, true, 'must reject secret-like key');

    const badSecretVal = await callTool('workspace_update_preferences', {
      scope: 'project',
      preferences: { ui: { notes: 'use sk-live-1234567890abcdefghij' } },
    });
    assert.equal(badSecretVal.isError, true, 'must reject raw secret token value');

    // Global + project preference merge
    const updGlobal = await callTool('workspace_update_preferences', {
      scope: 'global',
      preferences: { workflow: { roles: { review: { model: 'reviewer-model', effort: 'high' } } } },
    });
    assert.equal(updGlobal.isError, false);

    const updProj = await callTool('workspace_update_preferences', {
      scope: 'project',
      preferences: {
        ui: { mode: 'web-native', auth: 'passkey' },
        verification: { uiEntryUrl: 'http://127.0.0.1:4410', accountReference: 'Admin (local dev)' },
      },
    });
    assert.equal(updProj.isError, false);

    // Save context via upsert-section
    const saveCtx = await callTool('workspace_save_context', {
      mode: 'upsert-section',
      section: 'Overview',
      markdown: 'SampleApp manages customer accounts, deals, and monthly invoicing over openFM.',
    });
    assert.equal(saveCtx.isError, false);
    assert.ok(saveCtx.body.data.contextMarkdown.includes('SampleApp manages customer accounts'));

    // Re-read context: global + project merged, missingFields reduced to 0
    const ws1 = await callTool('workspace_get_context');
    assert.equal(ws1.isError, false);
    assert.equal(ws1.body.data.preferences.workflow.roles.review.model, 'reviewer-model');
    assert.equal(ws1.body.data.preferences.ui.auth, 'passkey');
    assert.equal(ws1.body.data.missingFields.length, 0, `expected 0 missingFields, got ${JSON.stringify(ws1.body.data.missingFields)}`);

    // Read openfm://workspace/context resource reflects updated state
    const wsRes = await mcp('resources/read', { uri: 'openfm://workspace/context' });
    const wsResJson = JSON.parse(wsRes.contents[0].text);
    assert.equal(wsResJson.preferences.ui.auth, 'passkey');
    console.log('[PASS] Local .openfm workspace, CLI init, development-process skill, secret rejection, and zero kai_* leakage');
  } finally {
    localSrv.kill('SIGTERM');
    await new Promise((r) => localSrv.once('exit', r));
  }

  // -------------------------------------------------------------------------
  // 3. Hosted Portal mode (with OPENFM_HOSTED_EXTENSION=none)
  // -------------------------------------------------------------------------
  const hostedPort = 19700 + Math.floor(Math.random() * 1500);
  const hostedOrigin = `https://127.0.0.1:${hostedPort}`;
  const runtimeDir = join(work, 'hosted-runtime');
  const hostingDir = join(work, 'hosted-files');
  const tlsDir = join(runtimeDir, 'tls');
  mkdirSync(join(runtimeDir, 'logs'), { recursive: true });
  mkdirSync(tlsDir, { recursive: true });
  mkdirSync(hostingDir, { recursive: true });

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(tlsDir, 'key.pem'),
    '-out', join(tlsDir, 'cert.pem'),
    '-days', '2',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'ignore' });
  writeFileSync(join(runtimeDir, 'id.key'), '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n', { mode: 0o600 });

  const mailSink = join(runtimeDir, 'mail-sink.jsonl');
  const portalDataFile = join(runtimeDir, 'portal.json');
  const portalKeyFile = join(runtimeDir, 'portal.key');
  const configPath = join(runtimeDir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    hostingRoot: hostingDir,
    databases: [],
    listen: { host: '127.0.0.1', port: hostedPort, publicOrigin: hostedOrigin },
    tls: { cert: join(tlsDir, 'cert.pem'), key: join(tlsDir, 'key.pem') },
    logs: { dir: join(runtimeDir, 'logs'), idKeyFile: join(runtimeDir, 'id.key') },
    portal: { dataFile: portalDataFile, keyFile: portalKeyFile, mail: { sinkFile: mailSink } },
  }, null, 2));

  const hostedSrv = spawn(
    'node',
    ['--no-warnings', join(REPO, 'src', 'server', 'main.ts'), '--config', configPath],
    {
      cwd: REPO,
      env: { ...process.env, OPENFM_HOSTED_EXTENSION: 'none' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  try {
    await waitForListening(hostedSrv, 'hosted openFM (no extension)');

    // Portal HTML renders cleanly with Files & Logs only (no Kai/Eval Suite tabs)
    const portalPage = await httpsReq(hostedOrigin, 'GET', '/portal/');
    assert.equal(portalPage.status, 200);
    assert.ok(portalPage.data.includes('server-tab-files'));
    assert.ok(!portalPage.data.includes('server-tab-kai'), 'public build without extension must not render Kai tab');

    // Sign in via magic link, upgrade to dev in portal.json? No — create API key via dev user flow
    const magic = await httpsReq(
      hostedOrigin,
      'POST',
      '/auth/magic-link',
      { 'Content-Type': 'application/json' },
      JSON.stringify({ email: 'ws-eval@example.com' }),
    );
    assert.equal(magic.status, 200, magic.data);
    const mailLines = readFileSync(mailSink, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const entry = [...mailLines].reverse().find((x) => x.email === 'ws-eval@example.com');
    assert.ok(entry?.token, 'magic link token missing');
    const verify = await httpsReq(hostedOrigin, 'GET', `/auth/verify?token=${encodeURIComponent(entry.token)}`);
    const cookie = (verify.headers['set-cookie']?.[0] ?? '').split(';')[0];
    assert.ok(cookie.startsWith('openfm_portal='));

    // Upgrade user to dev plan directly via PortalStore file isn't needed if we test API key after upgrading via Stripe?
    // Actually we can check if free plan can create API key — no, dev plan required. Let's restart after setting plan=dev in portal.json!
    hostedSrv.kill('SIGTERM');
    await new Promise((r) => hostedSrv.once('exit', r));

    const db = JSON.parse(readFileSync(portalDataFile, 'utf8'));
    db.users[0].plan = 'dev';
    // Seed a legacy Kai record to prove PortalStore preserves unknown/legacy fields across saves ([B2])
    db.kaiFlows = [{ id: 'kf_legacy_1', userId: db.users[0].id, hostedFileId: 'hf_legacy', title: 'Legacy Flow' }];
    writeFileSync(portalDataFile, JSON.stringify(db, null, 2));

    // Also host a native DB in config-mode to verify file-scoped tokens CANNOT access server workspace ([B1])
    const hostedDbPath = join(hostingDir, 'HostedCheck.fmp12');
    execFileSync('node', ['--no-warnings', join(REPO, 'src', 'server', 'new-file.ts'), hostedDbPath, '--table', 'Items', '--force'], { stdio: 'pipe' });
    const cfgObj = JSON.parse(readFileSync(configPath, 'utf8'));
    cfgObj.databases = [{ name: 'HostedCheck', file: 'HostedCheck.fmp12' }];
    writeFileSync(configPath, JSON.stringify(cfgObj, null, 2));

    const hostedSrv2 = spawn(
      'node',
      ['--no-warnings', join(REPO, 'src', 'server', 'main.ts'), '--config', configPath],
      {
        cwd: REPO,
        env: { ...process.env, OPENFM_HOSTED_EXTENSION: 'none' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    try {
      await waitForListening(hostedSrv2, 'hosted openFM (dev user)');
      const keyRes = await httpsReq(
        hostedOrigin,
        'POST',
        '/api/portal/v1/api-keys',
        { 'Content-Type': 'application/json', Cookie: cookie, Origin: hostedOrigin },
        JSON.stringify({ label: 'ws-eval' }),
      );
      assert.equal(keyRes.status, 201, keyRes.data);
      const apiKey = keyRes.json.apiKey;

      let rpcId = 1;
      const mcp = async (method, params = {}) => {
        const r = await httpsReq(
          hostedOrigin,
          'POST',
          '/mcp',
          { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
        );
        assert.equal(r.status, 200, r.data);
        assert.ok(!r.json.error, `MCP ${method} error: ${JSON.stringify(r.json.error)}`);
        return r.json.result;
      };
      const callTool = async (name, args = {}) => {
        const res = await mcp('tools/call', { name, arguments: args });
        return { isError: Boolean(res.isError), body: JSON.parse(res.content[0].text) };
      };

      // Hosted tools/list without extension has workspace_* and NO kai_*
      const tools = (await mcp('tools/list')).tools.map((t) => t.name);
      assert.ok(tools.includes('workspace_get_context'));
      assert.equal(tools.filter((n) => n.startsWith('kai_')).length, 0, 'hosted without extension must not advertise kai_*');

      // Hosted workspace CRUD parity
      const u1 = await callTool('workspace_update_preferences', {
        scope: 'global',
        preferences: { deployment: { target: 'clarity-hosted' } },
      });
      assert.equal(u1.isError, false);
      const u2 = await callTool('workspace_update_preferences', {
        scope: 'project',
        targetId: 'hf_demo123',
        preferences: { ui: { mode: 'web-native' } },
      });
      assert.equal(u2.isError, false);
      const c1 = await callTool('workspace_save_context', {
        targetId: 'hf_demo123',
        markdown: '# Hosted CRM\n\nRuns on Clarity Hosted.',
      });
      assert.equal(c1.isError, false);

      const snap = await callTool('workspace_get_context', { targetId: 'hf_demo123' });
      assert.equal(snap.isError, false);
      assert.equal(snap.body.data.mode, 'hosted');
      assert.equal(snap.body.data.preferences.deployment.target, 'clarity-hosted');
      assert.equal(snap.body.data.preferences.ui.mode, 'web-native');
      assert.ok(snap.body.data.contextMarkdown.includes('Runs on Clarity Hosted'));
      assert.equal(snap.body.data.kaiAvailable, false);

      // Verify legacy kaiFlows in portal.json survived PortalStore save ([B2])
      const dbAfter = JSON.parse(readFileSync(portalDataFile, 'utf8'));
      assert.equal(dbAfter.kaiFlows?.length, 1, 'legacy kaiFlows must be preserved across saves');
      assert.equal(dbAfter.kaiFlows[0].id, 'kf_legacy_1');

      // Verify file-scoped token on config-mode server is DENIED local workspace access ([B1])
      const fileTokRes = await httpsReq(
        hostedOrigin,
        'POST',
        '/api/client/v1/agent-token',
        { 'Content-Type': 'application/json' },
        JSON.stringify({ database: 'HostedCheck', account: 'Admin', password: '' }),
      );
      assert.equal(fileTokRes.status, 201, fileTokRes.data);
      const fileTok = fileTokRes.json.data.accessToken;
      const fileMcp = async (method, params = {}) => {
        const r = await httpsReq(
          hostedOrigin,
          'POST',
          '/mcp',
          { 'Content-Type': 'application/json', Authorization: `Bearer ${fileTok}` },
          JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
        );
        assert.equal(r.status, 200, r.data);
        return r.json;
      };
      const fileTools = (await fileMcp('tools/list')).result.tools.map((t) => t.name);
      assert.equal(fileTools.filter((n) => n.startsWith('workspace_')).length, 0, 'non-local file token must not see workspace_* tools');
      const fileWsCall = await fileMcp('tools/call', { name: 'workspace_get_context', arguments: {} });
      assert.equal(fileWsCall.result.isError, true, 'non-local file token must be denied workspace_get_context');
      const fileWsRes = await fileMcp('resources/read', { uri: 'openfm://workspace/context' });
      assert.ok(fileWsRes.error, 'non-local file token must be denied openfm://workspace/context resource');
      console.log('[PASS] Hosted PortalStore workspace parity, legacy data preservation, file-token isolation, and extension-absent isolation');
    } finally {
      if (hostedSrv2.exitCode === null) {
        hostedSrv2.kill('SIGTERM');
        await new Promise((r) => hostedSrv2.once('exit', r));
      }
    }
  } finally {
    if (!hostedSrv.killed) hostedSrv.kill('SIGTERM');
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
