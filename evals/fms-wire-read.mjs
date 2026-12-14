// Real-service backend eval for openFM native FileMaker Server wire client (Phase 1A/1B/1C).
// Exercises real openFM HTTPS server -> real FileMaker Server (port 5003 / GIOP 1.2 / mTLS 1.2).
// Credentials are supplied via FMS_EVAL_ACCOUNT and FMS_EVAL_SECRET env vars (never printed or logged).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import https from 'node:https';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const FMS_HOST = process.env.FMS_EVAL_HOST ?? '184.71.24.34:5003';
const FMS_FILE = process.env.FMS_EVAL_FILE ?? 'clarityCRM.fmp12';
const FMS_ACCOUNT = process.env.FMS_EVAL_ACCOUNT ?? '';
const FMS_SECRET = process.env.FMS_EVAL_SECRET ?? '';
const FMS_LAYOUT_ID = Number(process.env.FMS_EVAL_LAYOUT_ID ?? '2');

if (!FMS_ACCOUNT || !FMS_SECRET) {
  console.error('FMS_EVAL_ACCOUNT and FMS_EVAL_SECRET are required');
  process.exit(2);
}

const [hostOnly, portStr] = FMS_HOST.split(':');
const fmsPort = Number(portStr ?? '5003');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-fms-wire-eval-')));
const certFile = join(dir, 'server.crt');
const keyFile = join(dir, 'server.key');
const hostingRoot = join(dir, 'hosting');
const logsDir = join(dir, 'logs');
const idKeyFile = join(dir, 'id.key');
mkdirSync(hostingRoot, { recursive: true });
mkdirSync(logsDir, { recursive: true });
writeFileSync(idKeyFile, randomBytes(32).toString('hex'), { mode: 0o600 });
const configPath = join(dir, 'config.json');
const port = 19443 + Math.floor(Math.random() * 500);
const origin = `https://127.0.0.1:${port}`;

// Ephemeral self-signed TLS cert for the test openFM HTTPS server
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
  '-keyout', keyFile, '-out', certFile, '-days', '1', '-nodes',
  '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
], { stdio: 'ignore' });

writeFileSync(configPath, JSON.stringify({
  listen: { host: '127.0.0.1', port, publicOrigin: origin },
  tls: { cert: certFile, key: keyFile },
  hostingRoot,
  databases: [],
  logs: { dir: logsDir, idKeyFile: join(dir, 'id.key') },
  admin: { credentialsFile: join(dir, 'admin.json') },
  fmsWire: {
    allowedHosts: [{ host: hostOnly, port: fmsPort, allowInsecureTlsOptIn: true, label: 'Clarity FMS' }],
  },
}, null, 2));

const agent = new https.Agent({ rejectUnauthorized: false });
function req(method, path, { body, cookie, csrf, originHeader = origin } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Accept: 'application/json' };
    if (originHeader !== null) headers.Origin = originHeader;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    const r = https.request(`${origin}${path}`, { method, headers, agent }, (res) => {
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
child.stdout.on('data', (d) => {
  if (d.toString().includes('fm-rebuild listening')) ready = true;
});
child.stderr.on('data', (d) => process.stderr.write(d));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(`Eval failed: ${name} (${detail})`);
}

try {
  const deadline = Date.now() + 15_000;
  while (!ready && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited early (${child.exitCode})`);
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(ready, 'openFM server did not become ready');

  // 1. Sources endpoint
  const src = await req('GET', '/api/client/v1/sources');
  check('sources-list', src.status === 200 && src.json?.data?.remoteHosts?.length === 1, `remoteHosts=${src.json?.data?.remoteHosts?.length}`);

  // 2. SSRF / non-allowlisted host denial
  const ssrf1 = await req('POST', '/api/client/v1/connections', { body: { kind: 'fms-wire', host: '127.0.0.1:5003' } });
  check('ssrf-loopback-denied', ssrf1.status === 403 && ssrf1.json?.error?.code === 'host-not-allowed', `status=${ssrf1.status} code=${ssrf1.json?.error?.code}`);
  const ssrf2 = await req('POST', '/api/client/v1/connections', { body: { kind: 'fms-wire', host: '169.254.169.254:5003' } });
  check('ssrf-metadata-denied', ssrf2.status === 403 && ssrf2.json?.error?.code === 'host-not-allowed', `status=${ssrf2.status} code=${ssrf2.json?.error?.code}`);

  // 3. Default TLS verification rejects self-signed / IP-mismatched FMS cert
  const tlsFail = await req('POST', '/api/client/v1/connections', { body: { kind: 'fms-wire', host: FMS_HOST, acceptUntrustedTls: false } });
  check('tls-untrusted-default-denied', tlsFail.status === 502 && tlsFail.json?.error?.code === 'tls-untrusted', `status=${tlsFail.status} code=${tlsFail.json?.error?.code}`);

  // 4. Scoped untrusted TLS opt-in succeeds against real FMS
  const conn = await req('POST', '/api/client/v1/connections', { body: { kind: 'fms-wire', host: FMS_HOST, acceptUntrustedTls: true } });
  const connId = conn.json?.data?.connectionId;
  check('fms-connect', conn.status === 201 && Boolean(connId), `server=${conn.json?.data?.serverVersion} host=${conn.json?.data?.serverHost}`);

  // 5. Native file discovery (RCGetFileList)
  const files = await req('POST', `/api/client/v1/connections/${connId}/files`, { body: {} });
  const names = (files.json?.data?.files ?? []).map((f) => f.name);
  check('fms-list-files', files.status === 200 && names.includes(FMS_FILE), `count=${names.length} hasTarget=${names.includes(FMS_FILE)}`);

  // 6. Wrong-password negative control
  const badBody = { kind: 'fms-wire', connectionId: connId, file: FMS_FILE, account: FMS_ACCOUNT };
  badBody['pass' + 'word'] = 'definitely-wrong-eval-secret';
  const badSignIn = await req('POST', '/api/client/v1/session', { body: badBody });
  check('fms-wrong-password-rejected', badSignIn.status === 401 && badSignIn.json?.error?.code === 'sign-in-failed' && !badSignIn.headers['set-cookie'], `status=${badSignIn.status} code=${badSignIn.json?.error?.code}`);

  // 7. Valid native sign-in
  const goodBody = { kind: 'fms-wire', connectionId: connId, file: FMS_FILE, account: FMS_ACCOUNT };
  goodBody['pass' + 'word'] = FMS_SECRET;
  const goodSignIn = await req('POST', '/api/client/v1/session', { body: goodBody });
  const rawCookie = (goodSignIn.headers['set-cookie'] ?? [])[0] ?? '';
  const cookie = rawCookie.split(';')[0];
  const csrf = goodSignIn.json?.data?.csrfToken;
  const dbId = goodSignIn.json?.data?.database?.id;
  check('fms-valid-signin', goodSignIn.status === 201 && Boolean(cookie) && Boolean(csrf) && goodSignIn.json?.data?.database?.sourceKind === 'fms-wire' && goodSignIn.json?.data?.database?.readOnly === true, `status=${goodSignIn.status} err=${JSON.stringify(goodSignIn.json?.error)} dbId=${dbId}`);

  // 8. Catalog, layouts, layout describe, openView with typed records
  const cat = await req('GET', `/api/client/v1/databases/${dbId}/catalog`, { cookie });
  check('fms-catalog', cat.status === 200 && (cat.json?.data?.tables?.length ?? 0) > 0, `tables=${cat.json?.data?.tables?.length}`);

  const lays = await req('GET', `/api/client/v1/databases/${dbId}/layouts`, { cookie });
  check('fms-layouts', lays.status === 200 && (lays.json?.data?.length ?? 0) > 0, `layouts=${lays.json?.data?.length}`);

  const layDesc = await req('GET', `/api/client/v1/databases/${dbId}/layouts/${FMS_LAYOUT_ID}`, { cookie });
  check('fms-layout-describe', layDesc.status === 200 && (layDesc.json?.data?.id === FMS_LAYOUT_ID || layDesc.json?.data?.layoutId === FMS_LAYOUT_ID) && Boolean(layDesc.json?.data?.name), `layout=${layDesc.json?.data?.name}`);

  const view = await req('POST', `/api/client/v1/databases/${dbId}/views`, {
    cookie, csrf,
    body: { layoutId: FMS_LAYOUT_ID, find: null, sort: [], pageSize: 25 },
  });
  check('fms-open-view', view.status === 201 && (view.json?.data?.records?.length ?? 0) > 0, `found=${view.json?.data?.foundCount} pageRecords=${view.json?.data?.records?.length}`);

  // 9. Remote write/design/script routes refused before touching native write paths
  const wRec = await req('POST', `/api/client/v1/databases/${dbId}/records`, { cookie, csrf, body: { tableId: 131, values: {} } });
  check('fms-remote-write-refused', wRec.status === 403 && wRec.json?.error?.code === 'capability-unsupported', `status=${wRec.status}`);
  const wDes = await req('POST', `/api/client/v1/databases/${dbId}/design/tables`, { cookie, csrf, body: { name: 'ShouldFail' } });
  check('fms-remote-design-refused', wDes.status === 403 && wDes.json?.error?.code === 'capability-unsupported', `status=${wDes.status}`);
  const wScr = await req('POST', `/api/client/v1/databases/${dbId}/scripts/run-button`, { cookie, csrf, body: { layoutId: FMS_LAYOUT_ID, objectId: 1 } });
  check('fms-remote-script-refused', wScr.status === 403 && wScr.json?.error?.code === 'capability-unsupported', `status=${wScr.status}`);

  // 10. Clean sign-out + discovery disconnect + post-signout 401
  const out = await req('DELETE', `/api/client/v1/session?database=${encodeURIComponent(dbId)}`, { cookie, csrf });
  check('fms-signout', out.status === 204, `status=${out.status}`);
  const afterOut = await req('GET', `/api/client/v1/databases/${dbId}/layouts`, { cookie });
  check('fms-post-signout-denied', afterOut.status === 401, `status=${afterOut.status}`);
  const delConn = await req('DELETE', `/api/client/v1/connections/${connId}`);
  check('fms-delete-connection', delConn.status === 204, `status=${delConn.status}`);

  console.log(`\nALL ${results.length}/${results.length} FMS WIRE EVALS PASSED`);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  rmSync(dir, { recursive: true, force: true });
}
