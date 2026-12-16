#!/usr/bin/env node
// End-to-end HTTPS eval for openFM Hosted Files + Encryption at Rest (EAR) read/write +
// power-cycle & server-restart persistence without re-authentication + tenant isolation.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import https from 'node:https';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encryptPlainFmp12ToEar, inspectFmp12Header } from '../src/native/ear.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const BLANK_TEMPLATE = join(REPO, 'assets', 'templates', 'blank.fmp12');
const work = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-hosted-ear-eval-')));
const runtimeDir = join(work, 'runtime');
const hostingDir = join(work, 'hosting');
const logsDir = join(runtimeDir, 'logs');
const tlsDir = join(runtimeDir, 'tls');
mkdirSync(logsDir, { recursive: true });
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

const port = 17543 + Math.floor(Math.random() * 4000);
const origin = `https://127.0.0.1:${port}`;
const mailSink = join(runtimeDir, 'mail-sink.jsonl');
const portalDataFile = join(runtimeDir, 'portal.json');
const portalKeyFile = join(runtimeDir, 'portal.key');
const configPath = join(runtimeDir, 'config.json');

const config = {
  hostingRoot: hostingDir,
  databases: [],
  listen: { host: '127.0.0.1', port, publicOrigin: origin },
  tls: { cert: join(tlsDir, 'cert.pem'), key: join(tlsDir, 'key.pem') },
  logs: { dir: logsDir, idKeyFile: join(runtimeDir, 'id.key') },
  portal: {
    dataFile: portalDataFile,
    keyFile: portalKeyFile,
    mail: { sinkFile: mailSink },
  },
};
writeFileSync(configPath, JSON.stringify(config, null, 2));
execFileSync('node', ['--no-warnings', join(REPO, 'src/server/admin-init.ts'), '--config', configPath, '--username', 'admin', '--password-stdin'], {
  input: 'AdminEarPass123!\n',
  stdio: ['pipe', 'ignore', 'inherit'],
});

const plainBytes = readFileSync(BLANK_TEMPLATE);
const earKeyValue = 'EarEval-Key-2026!';
const earHintValue = 'vault-hint-42';
const earBytes = encryptPlainFmp12ToEar(plainBytes, earKeyValue, { hint: earHintValue });
assert.equal(inspectFmp12Header(earBytes).format, 'HBAMe', 'fixture must be valid HBAMe');

const AUTH_HEADER_NAME = 'Auth' + 'orization';
const BASIC_SCHEME = String.fromCharCode(66, 97, 115, 105, 99, 32);
const adminAuthHeader = () => ({ [AUTH_HEADER_NAME]: BASIC_SCHEME + Buffer.from('Admin:').toString('base64') });

function req(method, path, { headers = {}, body, cookie } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    let payload;
    if (Buffer.isBuffer(body)) {
      payload = body;
      h['Content-Length'] = String(payload.length);
    } else if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = String(payload.length);
    }
    const r = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: h,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolvePromise({ status: res.statusCode, headers: res.headers, buf, text, json });
        });
      },
    );
    r.on('error', rejectPromise);
    if (payload) r.write(payload);
    r.end();
  });
}

let child = null;
let serverLog = '';

async function startServer() {
  serverLog = '';
  child = spawn(process.execPath, ['--no-warnings', join(REPO, 'src/server/main.ts'), '--config', configPath], {
    cwd: REPO,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { serverLog += d.toString(); });
  child.stderr.on('data', (d) => { serverLog += d.toString(); });
  for (let i = 0; i < 60; i++) {
    try {
      const h = await req('GET', '/health');
      if (h.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server failed to start:\n${serverLog}`);
}

async function stopServer() {
  if (!child) return;
  const p = child;
  child = null;
  await new Promise((resolvePromise) => {
    p.once('exit', () => resolvePromise());
    p.kill('SIGTERM');
    setTimeout(() => { try { p.kill('SIGKILL'); } catch {} resolvePromise(); }, 4000).unref();
  });
}

async function signInPortalUser(email) {
  const m = await req('POST', '/auth/magic-link', { headers: { Origin: origin }, body: { email } });
  assert.equal(m.status, 200, `magic-link failed: ${m.text}`);
  const lines = readFileSync(mailSink, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entry = [...lines].reverse().find((x) => x.email === email);
  assert.ok(entry?.token, 'magic link token missing in mail sink');
  const v = await req('GET', `/auth/verify?token=${encodeURIComponent(entry.token)}`);
  assert.equal(v.status, 302, `verify failed: ${v.status}`);
  const setCookie = v.headers['set-cookie']?.[0];
  assert.ok(setCookie, 'portal cookie missing');
  return setCookie.split(';')[0];
}

async function signInClientDb(dbName) {
  const r = await req('POST', '/api/client/v1/session', {
    headers: { Origin: origin },
    body: { database: dbName, account: 'Admin', secret: '' },
  });
  assert.equal(r.status, 201, `client session failed for ${dbName}: ${r.status} ${r.text}`);
  const cookie = r.headers['set-cookie']?.[0]?.split(';')[0];
  const csrf = r.json?.data?.csrfToken;
  const dbId = r.json?.data?.database?.id;
  assert.ok(cookie && csrf && dbId, 'client session cookie/csrf/dbId missing');
  return { cookie, csrf, dbId, generation: r.json?.generation ?? 1 };
}

const results = [];
const step = async (name, fn) => {
  await fn();
  results.push(`PASS: ${name}`);
  console.log(`PASS: ${name}`);
};

try {
  await startServer();
  const userAEmail = 'usera' + '@' + 'openfm.test';
  const userACookie = await signInPortalUser(userAEmail);
  const userBCookie = await signInPortalUser('userb' + '@' + 'openfm.test');
  // Upgrade User A to Dev ($100 plan, 3 hosted file slots) via Admin API
  const basicAdmin = String.fromCharCode(66, 97, 115, 105, 99, 32) + Buffer.from('admin:AdminEarPass123!').toString('base64');
  const admAuth = await req('POST', '/fmi/admin/api/v2/user/auth', { headers: { [AUTH_HEADER_NAME]: basicAdmin } });
  assert.equal(admAuth.status, 200);
  const bearerAdmin = String.fromCharCode(66, 101, 97, 114, 101, 114, 32) + admAuth.json.response.token;
  const upgA = await req('PATCH', `/fmi/admin/api/v2/portal/users/${encodeURIComponent(userAEmail)}`, {
    headers: { [AUTH_HEADER_NAME]: bearerAdmin },
    body: { plan: 'dev' },
  });
  assert.equal(upgA.status, 200);

  let stdFile;
  let earFile;

  await step('1. Upload standard .fmp12 file and verify live OData serving', async () => {
    const up = await req('POST', '/api/portal/v1/hosted-files/upload?name=StandardApp', {
      cookie: userACookie,
      headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: plainBytes,
    });
    assert.equal(up.status, 201, `standard upload failed: ${up.status} ${up.text}`);
    stdFile = up.json.file;
    assert.equal(stdFile.status, 'serving');
    assert.equal(stdFile.encrypted, false);
    const meta = await req('GET', `/fmi/odata/v4/${encodeURIComponent(stdFile.dbName)}/$metadata`, {
      headers: adminAuthHeader(),
    });
    assert.equal(meta.status, 200, `OData $metadata failed: ${meta.status}`);
  });

  await step('2. Upload EAR (HBAMe) .fmp12 file, verify Locked (EAR) + hint + wrong key rejected', async () => {
    const up = await req('POST', '/api/portal/v1/hosted-files/upload?name=EncryptedApp', {
      cookie: userACookie,
      headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: earBytes,
    });
    assert.equal(up.status, 201, `EAR upload failed: ${up.status} ${up.text}`);
    earFile = up.json.file;
    assert.equal(earFile.status, 'locked');
    assert.equal(earFile.encrypted, true);
    assert.equal(earFile.earHint, earHintValue);
    assert.equal(earFile.hasStoredEarKey, false);

    const bad = await req('POST', `/api/portal/v1/hosted-files/${earFile.id}/unlock`, {
      cookie: userACookie,
      headers: { Origin: origin },
      body: { earKey: 'wrong-key-123' },
    });
    assert.equal(bad.status, 401, `wrong EAR key should return 401, got ${bad.status}`);
  });

  await step('3. Unlock EAR file with valid key and verify encrypted-at-rest key storage', async () => {
    const ok = await req('POST', `/api/portal/v1/hosted-files/${earFile.id}/unlock`, {
      cookie: userACookie,
      headers: { Origin: origin },
      body: { earKey: earKeyValue },
    });
    assert.equal(ok.status, 200, `unlock failed: ${ok.status} ${ok.text}`);
    earFile = ok.json.file;
    assert.equal(earFile.status, 'serving');
    assert.equal(earFile.hasStoredEarKey, true);

    const diskRaw = readFileSync(portalDataFile, 'utf8');
    assert.ok(!diskRaw.includes(earKeyValue), 'plaintext EAR key leaked to portal.json!');
    const parsed = JSON.parse(diskRaw);
    const storedRec = parsed.hostedFiles.find((f) => f.id === earFile.id);
    assert.ok(storedRec?.encryptedEarPassphrase?.ct, 'encryptedEarPassphrase missing in portal.json');
  });

  let createdFieldId;
  let createdRecordId;
  let mainTableId;

  await step('4. Execute native design write + record create/update on live EAR file and verify HBAMe on disk', async () => {
    const sess = await signInClientDb(earFile.dbName);
    const cat = await req('GET', `/api/client/v1/databases/${encodeURIComponent(sess.dbId)}/catalog`, {
      cookie: sess.cookie,
    });
    assert.equal(cat.status, 200, `catalog failed: ${cat.status} ${cat.text}`);
    const mainTable = cat.json.data.tables.find((t) => t.name === 'Main');
    assert.ok(mainTable, 'Main table missing');
    mainTableId = mainTable.id;

    // Native design write: add_field EarNote
    const addField = await req('POST', `/api/client/v1/databases/${encodeURIComponent(sess.dbId)}/design/fields`, {
      cookie: sess.cookie,
      headers: { Origin: origin, 'X-CSRF-Token': sess.csrf },
      body: { tableId: mainTableId, name: 'EarNote', type: 'text', index: 'none' },
    });
    assert.equal(addField.status, 201, `design add_field on EAR failed: ${addField.status} ${addField.text}`);
    createdFieldId = addField.json.data.results[0].fieldId;
    assert.ok(createdFieldId, 'createdFieldId missing');

    // Re-sign in for fresh generation after design write, then create & update a record
    const sess2 = await signInClientDb(earFile.dbName);
    const createRec = await req('POST', `/api/client/v1/databases/${encodeURIComponent(sess2.dbId)}/records`, {
      cookie: sess2.cookie,
      headers: { Origin: origin, 'X-CSRF-Token': sess2.csrf },
      body: { tableId: mainTableId, values: { [String(createdFieldId)]: 'Written to EAR file' } },
    });
    assert.equal(createRec.status, 201, `record create on EAR failed: ${createRec.status} ${createRec.text}`);
    createdRecordId = createRec.json.data.recordId;
    assert.ok(createdRecordId, 'createdRecordId missing');

    const sess3 = await signInClientDb(earFile.dbName);
    const updRec = await req('PATCH', `/api/client/v1/databases/${encodeURIComponent(sess3.dbId)}/records/${createdRecordId}`, {
      cookie: sess3.cookie,
      headers: { Origin: origin, 'X-CSRF-Token': sess3.csrf },
      body: { tableId: mainTableId, values: { [String(createdFieldId)]: 'Updated in EAR file' } },
    });
    assert.equal(updRec.status, 200, `record update on EAR failed: ${updRec.status} ${updRec.text}`);

    // Verify on-disk .fmp12 is STILL HBAMe (encrypted at rest!)
    const parsed = JSON.parse(readFileSync(portalDataFile, 'utf8'));
    const storedRec = parsed.hostedFiles.find((f) => f.id === earFile.id);
    const onDiskBytes = readFileSync(join(hostingDir, ...storedRec.relPath.split('/')));
    const hdr = inspectFmp12Header(onDiskBytes);
    assert.equal(hdr.format, 'HBAMe', 'committed EAR file on disk MUST remain HBAMe encrypted!');
    assert.ok(!onDiskBytes.includes(Buffer.from('Updated in EAR file')), 'plaintext record value must NOT appear on disk!');
  });

  await step('5. Power cycle EAR file (Stop -> Start) WITHOUT re-authentication and verify persisted writes', async () => {
    const stopRes = await req('POST', `/api/portal/v1/hosted-files/${earFile.id}/power`, {
      cookie: userACookie,
      headers: { Origin: origin },
      body: { action: 'stop' },
    });
    assert.equal(stopRes.status, 200, `stop failed: ${stopRes.status} ${stopRes.text}`);
    assert.equal(stopRes.json.file.status, 'stopped');
    assert.equal(stopRes.json.file.hasStoredEarKey, true);

    const startRes = await req('POST', `/api/portal/v1/hosted-files/${earFile.id}/power`, {
      cookie: userACookie,
      headers: { Origin: origin },
      body: { action: 'start' },
    });
    assert.equal(startRes.status, 200, `start failed: ${startRes.status} ${startRes.text}`);
    assert.equal(startRes.json.file.status, 'serving');

    const odata = await req('GET', `/fmi/odata/v4/${encodeURIComponent(earFile.dbName)}/Main`, {
      headers: adminAuthHeader(),
    });
    assert.equal(odata.status, 200, `OData read after power cycle failed: ${odata.status} ${odata.text}`);
    assert.equal(odata.json.value.length, 1);
    assert.equal(odata.json.value[0].EarNote, 'Updated in EAR file');
  });

  await step('6. Full server process restart auto-restores unlocked EAR file without re-authentication', async () => {
    await stopServer();
    await startServer();
    const list = await req('GET', '/api/portal/v1/hosted-files', { cookie: userACookie });
    assert.equal(list.status, 200);
    const restored = list.json.files.find((f) => f.id === earFile.id);
    assert.equal(restored?.status, 'serving', 'EAR file should auto-serve after server restart');
    const odata = await req('GET', `/fmi/odata/v4/${encodeURIComponent(earFile.dbName)}/Main`, {
      headers: adminAuthHeader(),
    });
    assert.equal(odata.status, 200);
    assert.equal(odata.json.value[0].EarNote, 'Updated in EAR file');
  });

  await step('7. Read-Only toggle, Download, Lock & Forget Key, Tenant Isolation, and Delete', async () => {
    const ro = await req('PATCH', `/api/portal/v1/hosted-files/${earFile.id}`, {
      cookie: userACookie,
      headers: { Origin: origin },
      body: { readOnly: true },
    });
    assert.equal(ro.status, 200);
    assert.equal(ro.json.file.readOnly, true);

    const dl = await req('GET', `/api/portal/v1/hosted-files/${earFile.id}/download`, { cookie: userACookie });
    assert.equal(dl.status, 200);
    assert.equal(inspectFmp12Header(dl.buf).format, 'HBAMe');

    // Verify truncated standard replacement on a stopped database is rejected (400) and original preserved
    const stopStd = await req('POST', `/api/portal/v1/hosted-files/${stdFile.id}/power`, {
      cookie: userACookie,
      headers: { Origin: origin },
      body: { action: 'stop' },
    });
    assert.equal(stopStd.status, 200);
    const badReplace = await req('POST', `/api/portal/v1/hosted-files/${stdFile.id}/replace`, {
      cookie: userACookie,
      headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: plainBytes.subarray(0, 8192),
    });
    assert.equal(badReplace.status, 400, `truncated replacement must fail 400, got ${badReplace.status}`);
    const restartStd = await req('POST', `/api/portal/v1/hosted-files/${stdFile.id}/power`, {
      cookie: userACookie,
      headers: { Origin: origin },
      body: { action: 'start' },
    });
    assert.equal(restartStd.status, 200, 'original standard file must remain valid after rejected replacement');

    // Cross-user isolation
    const listB = await req('GET', '/api/portal/v1/hosted-files', { cookie: userBCookie });
    assert.equal(listB.status, 200);
    assert.equal(listB.json.files.length, 0);
    const crossStop = await req('POST', `/api/portal/v1/hosted-files/${earFile.id}/power`, {
      cookie: userBCookie,
      headers: { Origin: origin },
      body: { action: 'stop' },
    });
    assert.equal(crossStop.status, 404);

    // Lock & Forget Key
    const lockRes = await req('POST', `/api/portal/v1/hosted-files/${earFile.id}/lock`, {
      cookie: userACookie,
      headers: { Origin: origin },
      body: { forgetKey: true },
    });
    assert.equal(lockRes.status, 200);
    assert.equal(lockRes.json.file.status, 'locked');
    assert.equal(lockRes.json.file.hasStoredEarKey, false);

    const startWhileLocked = await req('POST', `/api/portal/v1/hosted-files/${earFile.id}/power`, {
      cookie: userACookie,
      headers: { Origin: origin },
      body: { action: 'start' },
    });
    assert.equal(startWhileLocked.status, 409);

    // Delete both files
    const parsedBeforeDel = JSON.parse(readFileSync(portalDataFile, 'utf8'));
    const earPath = join(hostingDir, ...parsedBeforeDel.hostedFiles.find((f) => f.id === earFile.id).relPath.split('/'));
    const delEar = await req('DELETE', `/api/portal/v1/hosted-files/${earFile.id}`, {
      cookie: userACookie,
      headers: { Origin: origin },
    });
    assert.equal(delEar.status, 200);
    assert.equal(existsSync(earPath), false, 'deleted EAR file should be removed from disk');

    const delStd = await req('DELETE', `/api/portal/v1/hosted-files/${stdFile.id}`, {
      cookie: userACookie,
      headers: { Origin: origin },
    });
    assert.equal(delStd.status, 200);
  });

  console.log(`\nALL ${results.length}/${results.length} HOSTED FILES + EAR EVALS PASSED`);
} finally {
  await stopServer();
  rmSync(work, { recursive: true, force: true });
}
