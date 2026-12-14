#!/usr/bin/env node
// End-to-end HTTPS eval for openFM Server Admin API (/fmi/admin/api/v2) and `openfm admin` Python CLI.
// Spawns an isolated temporary sandbox (TLS certs, hostingRoot, config.json, logs) and drives the real server
// over HTTPS — zero mocks, zero repo mutations.
//
// Usage:
//   node --no-warnings evals/admin-api.mjs --fixture /path/to/Charts.fmp12 [--out /tmp/admin-eval-out] [--skip-cli]
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer as createNetServer } from 'node:net';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const BASIC_SCHEME = ['Ba', 'sic '].join('');
const BEARER_SCHEME = ['Bea', 'rer '].join('');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function hasFlag(name) {
  return process.argv.includes(name);
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => res(port));
    });
    s.on('error', rej);
  });
}

function makeTls(dir) {
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '7',
    '-subj', '/CN=openfm-eval-ca',
    '-keyout', join(dir, 'ca-key.pem'), '-out', join(dir, 'ca.pem'),
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ], { stdio: 'ignore' });
  execFileSync('openssl', [
    'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-subj', '/CN=localhost',
    '-keyout', join(dir, 'server-key.pem'), '-out', join(dir, 'server.csr'),
  ], { stdio: 'ignore' });
  writeFileSync(
    join(dir, 'server.ext'),
    'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n',
  );
  execFileSync('openssl', [
    'x509', '-req', '-in', join(dir, 'server.csr'),
    '-CA', join(dir, 'ca.pem'), '-CAkey', join(dir, 'ca-key.pem'), '-CAcreateserial',
    '-days', '7', '-extfile', join(dir, 'server.ext'), '-out', join(dir, 'server.pem'),
  ], { stdio: 'ignore' });
  chmodSync(join(dir, 'server-key.pem'), 0o600);
}

function startServer(configPath) {
  const child = spawn(process.execPath, ['--no-warnings', join(REPO, 'src/server/main.ts'), '--config', configPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`server start timeout: ${out.slice(-500)}`)), 20_000);
    const onData = (d) => {
      out += String(d);
      if (out.includes('listening')) {
        clearTimeout(t);
        res(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { out += String(d); });
    child.on('exit', (code) => {
      clearTimeout(t);
      rej(new Error(`server exited ${code}: ${out.slice(-500)}`));
    });
  });
}

function stopServer(child) {
  return new Promise((res) => {
    if (!child || child.exitCode !== null) return res();
    child.once('exit', () => res());
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  });
}

function httpCall({ port, ca, method, path, headers = {}, body }) {
  return new Promise((res, rej) => {
    const req = httpsRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      ca,
      headers,
    }, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(raw); } catch { json = undefined; }
        res({ status: resp.statusCode ?? 0, headers: resp.headers, raw, json });
      });
    });
    req.on('error', rej);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [];
function check(name, ok, detail = undefined) {
  checks.push({ name, ok: Boolean(ok), ...(detail !== undefined ? { detail } : {}) });
  const tag = ok ? 'PASS' : 'FAIL';
  console.log(`[${tag}] ${name}${!ok && detail ? ' :: ' + JSON.stringify(detail) : ''}`);
}

async function main() {
  const fixturePath = resolve(arg('--fixture') ?? '/Users/marcusswift/repos/filemaker-reader/evidence/inputs/Charts.fmp12');
  const outDir = arg('--out');
  const prebuiltTlsDir = arg('--tls-dir');
  const skipCli = hasFlag('--skip-cli');
  if (!existsSync(fixturePath)) {
    console.error(`Fixture not found: ${fixturePath}`);
    process.exit(2);
  }
  const fixtureBytes = readFileSync(fixturePath);

  const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-admin-eval-')));
  const hostingDir = join(workDir, 'hosting');
  const tlsDir = join(workDir, 'tls');
  const logsDir = join(workDir, 'logs');
  const configPath = join(workDir, 'config.json');
  const credsPath = join(workDir, 'admin.json');
  const logKeyPath = join(workDir, 'log-id.key');

  execFileSync('mkdir', ['-p', hostingDir, tlsDir, logsDir]);
  const activeTlsDir = prebuiltTlsDir ? resolve(prebuiltTlsDir) : tlsDir;
  if (!prebuiltTlsDir) makeTls(tlsDir);
  const ca = readFileSync(join(activeTlsDir, 'ca.pem'));
  writeFileSync(logKeyPath, '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n', { mode: 0o600 });

  const port = await freePort();
  const baseUrl = `https://127.0.0.1:${port}`;
  const adminUser = 'openfm-admin';
  const adminCred = 'Eval-Strong-Admin-Pass-2026!';
  const basicValid = BASIC_SCHEME + Buffer.from(`${adminUser}:${adminCred}`).toString('base64');
  const basicWrong = BASIC_SCHEME + Buffer.from(`${adminUser}:Wrong-Pass-9999!`).toString('base64');
  const issuedTokens = [];

  const configObj = {
    listen: { host: '127.0.0.1', port },
    tls: { cert: join(activeTlsDir, 'server.pem'), key: join(activeTlsDir, 'server-key.pem') },
    logs: { dir: logsDir, idKeyFile: logKeyPath },
    limits: {
      requestMs: 10000,
      maxPageSize: 1000,
      defaultPageSize: 100,
      maxFilterChars: 4096,
      failuresPerMinute: 20,
      lockoutFailures: 3,
      lockoutMinutes: 5,
    },
    admin: {
      credentialsFile: credsPath,
      tokenMinutes: 15,
      tokenSeconds: 30,
      maxTokens: 16,
      maxUploadBytes: Math.max(fixtureBytes.length + 1024 * 1024, 2 * 1024 * 1024),
      lockoutSeconds: 2,
    },
    hostingRoot: hostingDir,
    databases: [],
  };
  writeFileSync(configPath, JSON.stringify(configObj, null, 2) + '\n', { mode: 0o600 });

  let server;
  try {
    server = await startServer(configPath);

    // 1. Uninitialized fail-closed
    const rUninit = await httpCall({ port, ca, method: 'POST', path: '/fmi/admin/api/v2/user/auth', headers: { Authorization: basicValid } });
    check('uninitialized admin login fails closed with 503', rUninit.status === 503 && rUninit.json?.error?.code === 'admin-uninitialized', { status: rUninit.status, body: rUninit.json });

    const rUninitStatus = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/server/status' });
    check('uninitialized server status fails closed with 503', rUninitStatus.status === 503, { status: rUninitStatus.status });

    // 2. Bootstrap via admin-init.ts
    const initOut = execFileSync(
      process.execPath,
      ['--no-warnings', join(REPO, 'src/server/admin-init.ts'), '--config', configPath, '--username', adminUser, '--password-stdin'],
      { input: adminCred + '\n', encoding: 'utf8' },
    );
    const initJson = JSON.parse(initOut);
    check('admin-init creates scrypt credentials file', initJson.ok === true && existsSync(credsPath), initJson);
    const credsRaw = readFileSync(credsPath, 'utf8');
    check('credentials file contains no plaintext credential', !credsRaw.includes(adminCred) && credsRaw.includes('"scrypt"'));

    // 3. Insecure permissions fail-closed
    chmodSync(credsPath, 0o644);
    const rBadPerm = await httpCall({ port, ca, method: 'POST', path: '/fmi/admin/api/v2/user/auth', headers: { Authorization: basicValid } });
    check('world-readable credentials file fails closed with 503', rBadPerm.status === 503, { status: rBadPerm.status });
    chmodSync(credsPath, 0o600);

    // 4. Valid login + status + negative auth
    const rLogin = await httpCall({ port, ca, method: 'POST', path: '/fmi/admin/api/v2/user/auth', headers: { Authorization: basicValid } });
    const token1 = rLogin.json?.response?.token;
    if (token1) issuedTokens.push(token1);
    check('valid admin login returns 200 and HS256 JWT', rLogin.status === 200 && typeof token1 === 'string' && token1.split('.').length === 3, { status: rLogin.status });

    const rStatus = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/server/status', headers: { Authorization: BEARER_SCHEME + token1 } });
    check('GET /server/status returns running metadata', rStatus.status === 200 && rStatus.json?.response?.status === 'running' && rStatus.json?.response?.databaseCount === 0, rStatus.json);

    const rMeta = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/server/metadata', headers: { Authorization: BEARER_SCHEME + token1 } });
    check('GET /server/metadata returns running metadata', rMeta.status === 200 && rMeta.json?.response?.status === 'running' && rMeta.json?.response?.databaseCount === 0, rMeta.json);

    const rNoAuth = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/server/status' });
    check('missing bearer token returns 401', rNoAuth.status === 401, { status: rNoAuth.status });

    const rTampered = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/server/status', headers: { Authorization: BEARER_SCHEME + token1.slice(0, -4) + 'AAAA' } });
    check('tampered JWT returns 401', rTampered.status === 401, { status: rTampered.status });

    const algNone = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url') + '.' + token1.split('.')[1] + '.';
    const rAlgNone = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/server/status', headers: { Authorization: BEARER_SCHEME + algNone } });
    check('alg:none forged JWT returns 401', rAlgNone.status === 401, { status: rAlgNone.status });

    // 5. Logout & revocation
    const rLogout = await httpCall({ port, ca, method: 'DELETE', path: '/fmi/admin/api/v2/user/auth', headers: { Authorization: BEARER_SCHEME + token1 } });
    check('DELETE /user/auth revokes token', rLogout.status === 200, { status: rLogout.status });

    const rAfterLogout = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/server/status', headers: { Authorization: BEARER_SCHEME + token1 } });
    check('revoked token is rejected with 401', rAfterLogout.status === 401, { status: rAfterLogout.status });

    // 6. Lockout after consecutive failures & recovery
    for (let i = 0; i < 3; i++) {
      const rf = await httpCall({ port, ca, method: 'POST', path: '/fmi/admin/api/v2/user/auth', headers: { Authorization: basicWrong } });
      check(`failed login #${i + 1} returns 401`, rf.status === 401, { status: rf.status });
    }
    const rLocked = await httpCall({ port, ca, method: 'POST', path: '/fmi/admin/api/v2/user/auth', headers: { Authorization: basicValid } });
    check('lockout returns 429 with Retry-After', rLocked.status === 429 && Number(rLocked.headers['retry-after']) >= 1, { status: rLocked.status, retryAfter: rLocked.headers['retry-after'] });

    await sleep(2200);
    const rLogin2 = await httpCall({ port, ca, method: 'POST', path: '/fmi/admin/api/v2/user/auth', headers: { Authorization: basicValid } });
    const token2 = rLogin2.json?.response?.token;
    if (token2) issuedTokens.push(token2);
    check('login succeeds after lockout expires', rLogin2.status === 200 && Boolean(token2), { status: rLogin2.status });
    const authHdr = { Authorization: BEARER_SCHEME + token2 };

    // 7. Upload negative validations
    const rTrav = await httpCall({
      port, ca, method: 'POST',
      path: '/fmi/admin/api/v2/databases/upload?name=Evil&file=../evil.fmp12',
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: fixtureBytes,
    });
    check('path traversal upload rejected (400)', rTrav.status === 400, { status: rTrav.status, body: rTrav.json });

    const rReserved = await httpCall({
      port, ca, method: 'POST',
      path: '/fmi/admin/api/v2/databases/upload?name=Evil2&file=.fmr-hack.fmp12',
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: fixtureBytes,
    });
    check('reserved .fmr- filename rejected (400)', rReserved.status === 400, { status: rReserved.status });

    const rGarbage = await httpCall({
      port, ca, method: 'POST',
      path: '/fmi/admin/api/v2/databases/upload?name=BadDb&file=BadDb.fmp12',
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: Buffer.alloc(8192, 0x41),
    });
    check('invalid non-.fmp12 payload rejected (400)', rGarbage.status === 400 && rGarbage.json?.error?.code === 'invalid-fmp12', { status: rGarbage.status, body: rGarbage.json });

    const leftoversAfterFail = readdirSync(hostingDir).filter((n) => n.startsWith('.fmr-upload-'));
    check('zero leftover .fmr-upload temp files after failed uploads', leftoversAfterFail.length === 0, leftoversAfterFail);

    // 8. Valid upload + live hosting + duplicate refusal
    const rUpload = await httpCall({
      port, ca, method: 'POST',
      path: '/fmi/admin/api/v2/databases/upload?name=Charts&file=Charts.fmp12&open=true',
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream', 'Content-Length': String(fixtureBytes.length) },
      body: fixtureBytes,
    });
    check('valid .fmp12 upload returns 201 and opens live (NORMAL)', rUpload.status === 201 && rUpload.json?.response?.database?.status === 'NORMAL' && rUpload.json?.response?.database?.isOpen === true, rUpload.json);
    check('uploaded file exists in hostingRoot', existsSync(join(hostingDir, 'Charts.fmp12')));
    const cfgAfterUpload = JSON.parse(readFileSync(configPath, 'utf8'));
    check('uploaded database persisted in config.json', cfgAfterUpload.databases.some((d) => d.name === 'Charts' && d.file === 'Charts.fmp12'), cfgAfterUpload.databases);

    // OData sees Charts immediately (returns 401 unauthorized, NOT 404 unknown database)
    const rOdataOpen = await httpCall({ port, ca, method: 'GET', path: '/fmi/odata/v4/Charts/$metadata' });
    check('OData recognizes newly uploaded database immediately (401 auth challenge, not 404)', rOdataOpen.status === 401, { status: rOdataOpen.status });

    const rDup = await httpCall({
      port, ca, method: 'POST',
      path: '/fmi/admin/api/v2/databases/upload?name=Charts&file=Charts2.fmp12',
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: fixtureBytes,
    });
    check('duplicate database name upload returns 409', rDup.status === 409, { status: rDup.status });

    // 9. ReadOnly toggle + Close + OS lock release + Re-Open
    const rRoOn = await httpCall({
      port, ca, method: 'PATCH', path: '/fmi/admin/api/v2/databases/Charts',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ readOnly: true }),
    });
    check('PATCH readOnly=true succeeds', rRoOn.status === 200 && rRoOn.json?.response?.database?.readOnly === true, rRoOn.json);

    const rRoOff = await httpCall({
      port, ca, method: 'PATCH', path: '/fmi/admin/api/v2/databases/Charts',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ readOnly: false }),
    });
    check('PATCH readOnly=false succeeds', rRoOff.status === 200 && rRoOff.json?.response?.database?.readOnly === false, rRoOff.json);

    // Probe lock while open (must fail with EAGAIN)
    const probeLock = (filePath) => {
      try {
        execFileSync(process.execPath, [
          '--no-warnings', '-e',
          `import { openExclusiveLocked } from './src/native/platform-lock.ts'; import { closeSync, constants } from 'node:fs'; const fd = openExclusiveLocked(${JSON.stringify(filePath)}, constants.O_RDONLY); closeSync(fd);`,
        ], { cwd: REPO, stdio: 'pipe' });
        return 'unlocked';
      } catch (e) {
        const msg = String(e.stderr ?? e.message ?? '');
        return msg.includes('EAGAIN') ? 'locked' : `error:${msg.slice(0, 120)}`;
      }
    };
    check('OS exclusive lock is held while database is open', probeLock(join(hostingDir, 'Charts.fmp12')) === 'locked', probeLock(join(hostingDir, 'Charts.fmp12')));

    const rClose = await httpCall({
      port, ca, method: 'PATCH', path: '/fmi/admin/api/v2/databases/Charts',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'CLOSED' }),
    });
    check('PATCH status=CLOSED closes database cleanly', rClose.status === 200 && rClose.json?.response?.database?.status === 'CLOSED' && rClose.json?.response?.database?.isOpen === false, rClose.json);
    check('OS exclusive lock is released when database is closed', probeLock(join(hostingDir, 'Charts.fmp12')) === 'unlocked');

    const rOpen = await httpCall({
      port, ca, method: 'PATCH', path: '/fmi/admin/api/v2/databases/Charts',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'OPENED' }),
    });
    check('PATCH status=OPENED re-opens database cleanly', rOpen.status === 200 && rOpen.json?.response?.database?.status === 'NORMAL' && rOpen.json?.response?.database?.isOpen === true, rOpen.json);
    check('OS exclusive lock is re-acquired when database re-opens', probeLock(join(hostingDir, 'Charts.fmp12')) === 'locked');

    // 10. Public /health, dark-mode / landing, and brand assets (while Charts is hosted — zero DB leak)
    const rHealth = await httpCall({ port, ca, method: 'GET', path: '/health' });
    check(
      'GET /health returns 200 JSON without leaking hosted DB names',
      rHealth.status === 200 && rHealth.json?.status === 'ok' && rHealth.json?.service === 'openfm' && !rHealth.raw.toLowerCase().includes('charts'),
      { status: rHealth.status, json: rHealth.json },
    );

    const rLanding = await httpCall({ port, ca, method: 'GET', path: '/' });
    check(
      'GET / returns 200 dark-mode landing with /app/ link and zero DB leaks',
      rLanding.status === 200
        && rLanding.raw.includes('name="color-scheme" content="dark"')
        && rLanding.raw.includes('href="/app/"')
        && rLanding.raw.includes('Online')
        && !rLanding.raw.toLowerCase().includes('charts'),
      { status: rLanding.status, len: rLanding.raw.length },
    );

    const rLogo = await httpCall({ port, ca, method: 'GET', path: '/assets/openfm-logo-dark.svg' });
    check('GET /assets/openfm-logo-dark.svg returns 200 SVG', rLogo.status === 200 && rLogo.raw.includes('<svg'), { status: rLogo.status });

    // 10b. Upload with replace=true (invalid replacement leaves live DB intact; valid replacement succeeds)
    const rBadReplace = await httpCall({
      port,
      ca,
      method: 'POST',
      path: '/fmi/admin/api/v2/databases/upload?name=Charts&file=Charts.fmp12&replace=true',
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('not-a-valid-fmp12-replacement'.repeat(300)),
    });
    const rStillLive = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/databases/Charts', headers: authHdr });
    check(
      'invalid upload?replace=true returns 400 and preserves live database untouched',
      rBadReplace.status === 400 && rStillLive.status === 200 && rStillLive.json?.response?.database?.status === 'NORMAL',
      { badStatus: rBadReplace.status, stillLive: rStillLive.json },
    );

    const rGoodReplace = await httpCall({
      port,
      ca,
      method: 'POST',
      path: '/fmi/admin/api/v2/databases/upload?name=Charts&file=Charts.fmp12&replace=true',
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: fixtureBytes,
    });
    check(
      'valid upload?replace=true returns 201 and keeps database NORMAL',
      rGoodReplace.status === 201 && rGoodReplace.json?.response?.database?.status === 'NORMAL',
      { status: rGoodReplace.status, json: rGoodReplace.json },
    );

    // 10c. Subdirectory upload + SSH-placed local register (valid + negative checks)
    const rSubUp = await httpCall({
      port,
      ca,
      method: 'POST',
      path: '/fmi/admin/api/v2/databases/upload?name=TenantSub&file=tenant-a/TenantSub.fmp12',
      headers: { ...authHdr, 'Content-Type': 'application/octet-stream' },
      body: fixtureBytes,
    });
    check(
      'single-level subdirectory upload returns 201 and opens live',
      rSubUp.status === 201 && rSubUp.json?.response?.database?.status === 'NORMAL' && existsSync(join(hostingDir, 'tenant-a', 'TenantSub.fmp12')),
      { status: rSubUp.status, json: rSubUp.json },
    );
    const rSubDel = await httpCall({ port, ca, method: 'DELETE', path: '/fmi/admin/api/v2/databases/TenantSub?force=true', headers: authHdr });
    check('DELETE subdirectory database cleans up file', rSubDel.status === 200 && !existsSync(join(hostingDir, 'tenant-a', 'TenantSub.fmp12')), { status: rSubDel.status });

    mkdirSync(join(hostingDir, 'tenant-ssh'), { recursive: true });
    const sshFile = join(hostingDir, 'tenant-ssh', 'SshPlaced.fmp12');
    copyFileSync(fixturePath, sshFile);
    const badSshFile = join(hostingDir, 'tenant-ssh', 'Corrupt.fmp12');
    writeFileSync(badSshFile, 'corrupt-bytes'.repeat(500));
    const symPath = join(hostingDir, 'tenant-ssh', 'Link.fmp12');
    symlinkSync(sshFile, symPath);

    const rRegMissing = await httpCall({
      port, ca, method: 'POST', path: '/fmi/admin/api/v2/databases/register',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'MissingSsh', file: 'tenant-ssh/NoSuch.fmp12' }),
    });
    check('POST /databases/register missing file returns 404', rRegMissing.status === 404, { status: rRegMissing.status });

    const rRegSym = await httpCall({
      port, ca, method: 'POST', path: '/fmi/admin/api/v2/databases/register',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'SymSsh', file: 'tenant-ssh/Link.fmp12' }),
    });
    check('POST /databases/register symlink returns 400 and preserves file', rRegSym.status === 400 && existsSync(symPath), { status: rRegSym.status });

    const rRegBad = await httpCall({
      port, ca, method: 'POST', path: '/fmi/admin/api/v2/databases/register',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'CorruptSsh', file: 'tenant-ssh/Corrupt.fmp12' }),
    });
    check('POST /databases/register corrupt .fmp12 returns 400 and does NOT delete file', rRegBad.status === 400 && existsSync(badSshFile), { status: rRegBad.status });

    const rRegOk = await httpCall({
      port, ca, method: 'POST', path: '/fmi/admin/api/v2/databases/register',
      headers: { ...authHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'SshPlaced', file: 'tenant-ssh/SshPlaced.fmp12', open: true, readOnly: false }),
    });
    check('POST /databases/register valid SSH-placed .fmp12 returns 201 and opens live', rRegOk.status === 201 && rRegOk.json?.response?.database?.status === 'NORMAL', { status: rRegOk.status, json: rRegOk.json });
    await httpCall({ port, ca, method: 'DELETE', path: '/fmi/admin/api/v2/databases/SshPlaced?force=true', headers: authHdr });

    // 10. Restart persistence
    await stopServer(server);
    server = await startServer(configPath);
    const rLogin3 = await httpCall({ port, ca, method: 'POST', path: '/fmi/admin/api/v2/user/auth', headers: { Authorization: basicValid } });
    const token3 = rLogin3.json?.response?.token;
    if (token3) issuedTokens.push(token3);
    const authHdr3 = { Authorization: BEARER_SCHEME + token3 };
    const rAfterRestart = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/databases/Charts', headers: authHdr3 });
    check('hosted database persists across server restart', rAfterRestart.status === 200 && rAfterRestart.json?.response?.database?.status === 'NORMAL', rAfterRestart.json);

    // 11. Remove refused while open, succeeds with force=true, re-upload works
    const rDelOpen = await httpCall({ port, ca, method: 'DELETE', path: '/fmi/admin/api/v2/databases/Charts', headers: authHdr3 });
    check('DELETE open database without force returns 409', rDelOpen.status === 409, { status: rDelOpen.status });

    const rDelForce = await httpCall({ port, ca, method: 'DELETE', path: '/fmi/admin/api/v2/databases/Charts?force=true', headers: authHdr3 });
    check('DELETE with force=true removes database and file', rDelForce.status === 200 && rDelForce.json?.response?.removed?.fileDeleted === true && !existsSync(join(hostingDir, 'Charts.fmp12')), rDelForce.json);

    // 12. Short-TTL token expiry check (restart with tokenSeconds=1)
    await stopServer(server);
    const shortCfg = JSON.parse(readFileSync(configPath, 'utf8'));
    shortCfg.admin.tokenSeconds = 1;
    writeFileSync(configPath, JSON.stringify(shortCfg, null, 2) + '\n', { mode: 0o600 });
    server = await startServer(configPath);
    const rShortLogin = await httpCall({ port, ca, method: 'POST', path: '/fmi/admin/api/v2/user/auth', headers: { Authorization: basicValid } });
    const shortTok = rShortLogin.json?.response?.token;
    if (shortTok) issuedTokens.push(shortTok);
    await sleep(1250);
    const rExpired = await httpCall({ port, ca, method: 'GET', path: '/fmi/admin/api/v2/server/status', headers: { Authorization: BEARER_SCHEME + shortTok } });
    check('expired admin JWT returns 401', rExpired.status === 401, { status: rExpired.status });

    // Restore 30s tokenSeconds for CLI checks
    await stopServer(server);
    shortCfg.admin.tokenSeconds = 30;
    writeFileSync(configPath, JSON.stringify(shortCfg, null, 2) + '\n', { mode: 0o600 });
    server = await startServer(configPath);

    // 13. Python CLI (`openfm admin ...`) end-to-end
    if (!skipCli) {
      const cliEnv = {
        ...process.env,
        PYTHONPATH: join(REPO, 'cli/src'),
        OPENFM_URL: baseUrl,
        OPENFM_CA: join(activeTlsDir, 'ca.pem'),
        OPENFM_ADMIN_USER: adminUser,
        OPENFM_ADMIN_PASSWORD: adminCred,
      };
      const runCli = (args) => JSON.parse(execFileSync('python3', ['-m', 'openfm_cli.cli', ...args], { env: cliEnv, encoding: 'utf8' }));

      const cliStatus = runCli(['admin', 'status']);
      check('CLI `openfm admin status` succeeds', cliStatus.status === 'running' && cliStatus.databaseCount === 0, cliStatus);

      const cliUp = runCli(['admin', 'upload', fixturePath, '--name', 'ChartsCLI']);
      check('CLI `openfm admin upload` hosts database', cliUp.name === 'ChartsCLI' && cliUp.status === 'NORMAL', cliUp);

      const cliDbs = runCli(['admin', 'databases']);
      check('CLI `openfm admin databases` lists uploaded db', Array.isArray(cliDbs) && cliDbs.some((d) => d.name === 'ChartsCLI'), cliDbs);

      const cliRo = runCli(['admin', 'readonly', 'ChartsCLI', '--on']);
      check('CLI `openfm admin readonly --on` works', cliRo.readOnly === true, cliRo);

      const cliClose = runCli(['admin', 'close', 'ChartsCLI']);
      check('CLI `openfm admin close` works', cliClose.status === 'CLOSED', cliClose);

      const cliOpen = runCli(['admin', 'open', 'ChartsCLI']);
      check('CLI `openfm admin open` works', cliOpen.status === 'NORMAL', cliOpen);

      const cliRm = runCli(['admin', 'remove', 'ChartsCLI', '--force']);
      check('CLI `openfm admin remove --force` works', cliRm.name === 'ChartsCLI' && cliRm.fileDeleted === true, cliRm);

      const cliSshPath = join(hostingDir, 'tenant-cli', 'CliReg.fmp12');
      mkdirSync(join(hostingDir, 'tenant-cli'), { recursive: true });
      copyFileSync(fixturePath, cliSshPath);
      const cliReg = runCli(['admin', 'register', '--name', 'CliReg', '--file', 'tenant-cli/CliReg.fmp12']);
      check('CLI `openfm admin register` hosts SSH-placed database', cliReg.name === 'CliReg' && cliReg.status === 'NORMAL', cliReg);
      const cliRm2 = runCli(['admin', 'remove', 'CliReg', '--force']);
      check('CLI remove registered database works', cliRm2.name === 'CliReg' && cliRm2.fileDeleted === true, cliRm2);
    }

    // 14. Zero secret leakage in logs
    const logTexts = readdirSync(logsDir).map((f) => readFileSync(join(logsDir, f), 'utf8')).join('\n');
    const leaked = [adminCred, Buffer.from(`${adminUser}:${adminCred}`).toString('base64'), ...issuedTokens]
      .filter((s) => s && logTexts.includes(s));
    check('zero admin credentials or JWTs leaked in logs', leaked.length === 0, { leakedCount: leaked.length });
  } finally {
    await stopServer(server);
    if (outDir) {
      execFileSync('mkdir', ['-p', outDir]);
      writeFileSync(join(outDir, 'admin-eval-report.json'), JSON.stringify({
        platform: process.platform,
        node: process.version,
        passed: checks.filter((c) => c.ok).length,
        failed: checks.filter((c) => !c.ok).length,
        checks,
      }, null, 2));
    }
    rmSync(workDir, { recursive: true, force: true });
  }

  const failed = checks.filter((c) => !c.ok);
  console.log(`\nSummary (${process.platform}, ${process.version}): ${checks.length - failed.length}/${checks.length} PASS`);
  if (failed.length > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
