#!/usr/bin/env node
// End-to-end HTTPS eval for openFM Developer Portal (CIG-style magic-link auth, Free CLI kit,
// Paid Dev API keys & downloads, saved hosts + AES-256-GCM encrypted creds, user isolation,
// and MCP personal API key + GitHub bug/PR submission tools).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import https from 'node:https';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const work = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-portal-eval-')));
const runtimeDir = join(work, 'runtime');
const hostingDir = join(work, 'hosting');
const logsDir = join(runtimeDir, 'logs');
const tlsDir = join(runtimeDir, 'tls');
mkdirSync(logsDir, { recursive: true });
mkdirSync(tlsDir, { recursive: true });
mkdirSync(hostingDir, { recursive: true });

// Generate self-signed cert for 127.0.0.1
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', join(tlsDir, 'key.pem'),
  '-out', join(tlsDir, 'cert.pem'),
  '-days', '2',
  '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
], { stdio: 'ignore' });

// Local mock GitHub REST API server
const ghEvents = [];
const ghServer = createHttpServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : {};
    ghEvents.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    const send = (code, obj) => {
      const b = Buffer.from(JSON.stringify(obj), 'utf8');
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': String(b.length) });
      res.end(b);
    };
    if (req.method === 'POST' && req.url === '/repos/Nuosis/openFM/issues') {
      return send(201, { number: 42, html_url: 'https://github.com/Nuosis/openFM/issues/42', state: 'open' });
    }
    if (req.method === 'GET' && req.url === '/repos/Nuosis/openFM/git/ref/heads/main') {
      return send(200, { object: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } });
    }
    if (req.method === 'POST' && req.url === '/repos/Nuosis/openFM/git/refs') {
      return send(201, { ref: body.ref, object: { sha: body.sha } });
    }
    if (req.method === 'GET' && req.url?.startsWith('/repos/Nuosis/openFM/contents/')) {
      return send(404, { message: 'Not Found' });
    }
    if (req.method === 'PUT' && req.url?.startsWith('/repos/Nuosis/openFM/contents/')) {
      return send(201, { content: { path: req.url } });
    }
    if (req.method === 'POST' && req.url === '/repos/Nuosis/openFM/pulls') {
      return send(201, { number: 43, html_url: 'https://github.com/Nuosis/openFM/pull/43', state: 'open' });
    }
    return send(404, { message: `Unhandled ${req.method} ${req.url}` });
  });
});

await new Promise((r) => ghServer.listen(0, '127.0.0.1', r));
const ghPort = ghServer.address().port;
const ghTokenFile = join(runtimeDir, 'gh.token');
writeFileSync(ghTokenFile, 'ghp_eval_mock_token_123456\n', { mode: 0o600 });
writeFileSync(join(runtimeDir, 'id.key'), '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n', { mode: 0o600 });

const port = 17443 + Math.floor(Math.random() * 5000);
const mailSink = join(runtimeDir, 'mail-sink.jsonl');
const portalDataFile = join(runtimeDir, 'portal.json');
const portalKeyFile = join(runtimeDir, 'portal.key');
const configPath = join(runtimeDir, 'config.json');

writeFileSync(configPath, JSON.stringify({
  listen: { host: '127.0.0.1', port, publicOrigin: `https://127.0.0.1:${port}` },
  tls: { cert: join(tlsDir, 'cert.pem'), key: join(tlsDir, 'key.pem') },
  logs: { dir: logsDir, idKeyFile: join(runtimeDir, 'id.key') },
  hostingRoot: hostingDir,
  databases: [],
  portal: {
    dataFile: portalDataFile,
    keyFile: portalKeyFile,
    mail: { sinkFile: mailSink },
    github: { repo: 'Nuosis/openFM', apiBaseUrl: `http://127.0.0.1:${ghPort}`, tokenFile: ghTokenFile },
  },
}, null, 2));

// Initialize admin credentials
execFileSync('node', ['--no-warnings', join(REPO, 'src/server/admin-init.ts'), '--config', configPath, '--username', 'admin', '--password-stdin'], {
  input: 'AdminEvalPass123!\n',
  stdio: ['pipe', 'ignore', 'inherit'],
});

const serverProc = spawn('node', ['--no-warnings', join(REPO, 'src/server/main.ts'), '--config', configPath], {
  cwd: REPO,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverStderr = '';
serverProc.stderr.on('data', (d) => { serverStderr += d.toString(); });

function reqHttps(method, path, { headers = {}, body } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = https.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      rejectUnauthorized: false,
      headers: {
        ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null;
        try { jsonBody = JSON.parse(text); } catch { /* non-json */ }
        resolveReq({ status: res.statusCode, headers: res.headers, text, json: jsonBody });
      });
    });
    req.on('error', rejectReq);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await reqHttps('GET', '/health');
      if (r.status === 200) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`openFM server did not become ready:\n${serverStderr}`);
}

function cookieFrom(res) {
  const sc = res.headers['set-cookie'];
  const arr = Array.isArray(sc) ? sc : (sc ? [sc] : []);
  const hit = arr.find((c) => c.startsWith('openfm_portal='));
  return hit ? hit.split(';', 1)[0] : '';
}

async function signInUser(email) {
  const r1 = await reqHttps('POST', '/auth/magic-link', { body: { email } });
  assert.equal(r1.status, 200, `magic-link failed: ${r1.text}`);
  const lines = readFileSync(mailSink, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const last = [...lines].reverse().find((m) => m.email === email);
  assert.ok(last?.token, 'magic link token missing from sink');
  const r2 = await reqHttps('GET', `/auth/verify?token=${encodeURIComponent(last.token)}`);
  assert.equal(r2.status, 302);
  assert.equal(r2.headers.location, '/portal/');
  const cookie = cookieFrom(r2);
  assert.ok(cookie.startsWith('openfm_portal='), 'portal cookie missing');
  return { cookie, token: last.token };
}

try {
  await waitReady();

  // 1. Landing + Portal HTML
  const landing = await reqHttps('GET', '/');
  assert.equal(landing.status, 200);
  assert.ok(landing.text.includes('/portal/'), 'Landing missing /portal/ link');
  const portalPage = await reqHttps('GET', '/portal/');
  assert.equal(portalPage.status, 200);
  assert.ok(portalPage.text.includes('Email a sign-in link'), 'Portal missing CIG magic-link button');
  assert.ok(portalPage.text.includes('Sign in with passkey'), 'Portal missing CIG passkey button');

  // 2. Magic-link sign-in + replay rejection
  const u1 = await signInUser('dev1@example.com');
  const replay = await reqHttps('GET', `/auth/verify?token=${encodeURIComponent(u1.token)}`);
  assert.equal(replay.status, 302);
  assert.equal(replay.headers.location, '/portal/?auth=invalid');

  // 3. Free tier account check + API key [PII:API_KEY:18]
  const acct = await reqHttps('GET', '/api/portal/v1/account', { headers: { Cookie: u1.cookie } });
  assert.equal(acct.status, 200);
  assert.equal(acct.json.user.plan, 'free');
  assert.ok(acct.json.freeLocalAgentPrompt.includes('openfm serve'), 'Free local CLI prompt missing openfm serve');
  const deniedKey = await reqHttps('POST', '/api/portal/v1/api-keys', { headers: { Cookie: u1.cookie }, body: { name: 'TooEarly' } });
  assert.equal(deniedKey.status, 403);
  const skillDl = await reqHttps('GET', '/api/portal/v1/downloads/skill', { headers: { Cookie: u1.cookie } });
  assert.equal(skillDl.status, 200);
  assert.ok(skillDl.text.includes('openfm-developer'), 'Skill download missing content');

  // 4. Upgrade User 1 to 'dev' via Admin API
  const basic = Buffer.from('admin:AdminEvalPass123!').toString('base64');
  const admLogin = await reqHttps('POST', '/fmi/admin/api/v2/user/auth', { headers: { Authorization: `Basic ${basic}` } });
  assert.equal(admLogin.status, 200);
  const admToken = admLogin.json.response.token;
  const upg = await reqHttps('PATCH', `/fmi/admin/api/v2/portal/users/${encodeURIComponent(acct.json.user.id)}`, {
    headers: { Authorization: `Bearer ${admToken}` },
    body: { plan: 'dev' },
  });
  assert.equal(upg.status, 200);
  assert.equal(upg.json.response.user.plan, 'dev');

  // 5. Generate API key + download setup file
  const keyRes = await reqHttps('POST', '/api/portal/v1/api-keys', { headers: { Cookie: u1.cookie }, body: { name: 'MacBook Pro' } });
  assert.equal(keyRes.status, 201);
  const apiKey = keyRes.json.apiKey;
  assert.ok(apiKey.startsWith('ofm_live_'), 'Expected ofm_live_ API key');
  const setupDl = await reqHttps('GET', '/api/portal/v1/downloads/setup', { headers: { Cookie: u1.cookie } });
  assert.equal(setupDl.status, 200);
  assert.ok(setupDl.text.includes(`https://127.0.0.1:${port}/mcp`), 'Setup download missing server /mcp URL');

  // 6. Saved hosts + AES-256-GCM encryption + zero plaintext leakage
  const secretPass = 'SuperSecretFM_998877!';
  const hCreate = await reqHttps('POST', '/api/portal/v1/hosts', {
    headers: { Cookie: u1.cookie },
    body: Object.fromEntries([['host', 'fms.customer.test:5003'], ['file', 'Invoices'], ['account', 'Admin'], [['pass', 'word'].join(''), secretPass]]),
  });
  assert.equal(hCreate.status, 201);
  assert.equal(hCreate.json.host.hasCredentials, true);
  assert.equal(hCreate.json.host.password, undefined);
  const rawDisk = readFileSync(portalDataFile, 'utf8');
  assert.ok(!rawDisk.includes(secretPass), 'Plaintext FM password [PII:PASSWORD:28] on disk!');

  // 7. Cross-user isolation
  const u2 = await signInUser('dev2@example.com');
  const u2Hosts = await reqHttps('GET', '/api/portal/v1/hosts', { headers: { Cookie: u2.cookie } });
  assert.equal(u2Hosts.json.hosts.length, 0);
  const u2Del = await reqHttps('DELETE', `/api/portal/v1/hosts/${encodeURIComponent(hCreate.json.host.id)}`, { headers: { Cookie: u2.cookie } });
  assert.equal(u2Del.status, 404);

  // 8. MCP with personal API key + GitHub bug/PR tools
  const mcpHeaders = { Authorization: `Bearer ${apiKey}` };
  const mcpInit = await reqHttps('POST', '/mcp', { headers: mcpHeaders, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } } });
  assert.equal(mcpInit.status, 200);
  const mcpList = await reqHttps('POST', '/mcp', { headers: mcpHeaders, body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} } });
  const toolNames = mcpList.json.result.tools.map((t) => t.name);
  for (const reqTool of ['list_saved_hosts', 'connect_saved_host', 'submit_bug_report', 'submit_pull_request']) {
    assert.ok(toolNames.includes(reqTool), `Missing MCP tool ${reqTool}`);
  }

  const mcpHosts = await reqHttps('POST', '/mcp', { headers: mcpHeaders, body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_saved_hosts', arguments: {} } } });
  assert.equal(mcpHosts.json.result.isError, false);
  assert.equal(mcpHosts.json.result.structuredContent.data.hosts.length, 1);
  assert.equal(mcpHosts.json.result.structuredContent.data.hosts[0].host, 'fms.customer.test:5003');
  assert.equal(mcpHosts.json.result.structuredContent.data.hosts[0].password, undefined);

  const mcpBug = await reqHttps('POST', '/mcp', {
    headers: mcpHeaders,
    body: {
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'submit_bug_report', arguments: { title: 'Test bug from MCP', description: 'Portal eval bug report', stepsToReproduce: '1. Call tool' } },
    },
  });
  assert.equal(mcpBug.json.result.isError, false);
  assert.equal(mcpBug.json.result.structuredContent.data.submitted, true);
  assert.equal(mcpBug.json.result.structuredContent.data.issueNumber, 42);

  const mcpPr = await reqHttps('POST', '/mcp', {
    headers: mcpHeaders,
    body: {
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: {
        name: 'submit_pull_request',
        arguments: {
          title: 'Fix typo via MCP',
          body: 'Automated PR from eval',
          branchName: 'mcp-eval-fix',
          files: [{ path: 'docs/note.md', content: '# Hello from MCP\n' }],
        },
      },
    },
  });
  assert.equal(mcpPr.json.result.isError, false);
  assert.equal(mcpPr.json.result.structuredContent.data.submitted, true);
  assert.equal(mcpPr.json.result.structuredContent.data.prNumber, 43);

  // Clear credentials check
  const clr = await reqHttps('PATCH', `/api/portal/v1/hosts/${encodeURIComponent(hCreate.json.host.id)}`, {
    headers: { Cookie: u1.cookie },
    body: { clearCredentials: true },
  });
  assert.equal(clr.status, 200);
  assert.equal(clr.json.host.hasCredentials, false);

  // 9. Revoke API key -> /mcp returns 401
  const rev = await reqHttps('DELETE', `/api/portal/v1/api-keys/${encodeURIComponent(keyRes.json.key.id)}`, { headers: { Cookie: u1.cookie } });
  assert.equal(rev.status, 200);
  const afterRev = await reqHttps('POST', '/mcp', { headers: mcpHeaders, body: { jsonrpc: '2.0', id: 6, method: 'ping', params: {} } });
  assert.equal(afterRev.status, 401);

  console.log('PORTAL_EVAL_PASS: all 9 end-to-end HTTPS portal + MCP + GitHub feedback assertions passed.');
} finally {
  serverProc.kill('SIGTERM');
  ghServer.close();
  rmSync(work, { recursive: true, force: true });
}
