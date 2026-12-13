#!/usr/bin/env node
// CP3 eval: browser session authentication over real HTTPS.
// node evals/client/auth.mjs --out fixtures/runs/<id> [--base https://127.0.0.1:7443] [--config runtime/config.json]
// Expects a running server whose config hosts NativeCore, NativeOther, Charts and Flicks (Charts/Flicks with
// devGrantClientToFullAccess=true, as ops/dev/prepare-runtime.sh writes them). Exit 1 if any check fails.
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Env, Mcp, parseArgs } from '../lib/client-http.mjs';

const env = new Env(parseArgs(process.argv.slice(2)));
const S = 'client-auth';
const { report } = env;
const SESSION = '/api/client/v1/session';

// Sign-in contract: Origin required, cookie attributes, CSRF token in the body only.
const anon = env.agent('anon');
const noOrigin = await anon.signIn('Charts', 'Admin', '', 'synthetic:Admin/blank', { origin: false });
report.check(S, 'sign-in without Origin is refused (403)', noOrigin.status === 403);
const crossOrigin = await anon.signIn('Charts', 'Admin', '', 'synthetic:Admin/blank', { headers: { Origin: 'https://evil.example' } });
report.check(S, 'sign-in from another Origin is refused (403)', crossOrigin.status === 403);
const notJson = await anon.request('POST', SESSION, { body: 'database=Charts', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
report.check(S, 'form-encoded sign-in is refused (415)', notJson.status === 415);
const big = await anon.request('POST', SESSION, { body: { database: 'Charts', account: 'A'.repeat(20_000) } });
report.check(S, 'oversized body is refused (413)', big.status === 413);

const a = env.agent('browser-a');
const charts = await a.signIn('Charts', 'Admin', '', 'synthetic:Admin/blank (public copy, dev client override)');
const setCookie = String(charts.headers['set-cookie']?.[0] ?? '');
report.check(S, 'Charts sign-in succeeds with the configured dev client override (201)', charts.status === 201 && charts.json?.data?.database?.id?.startsWith('db_'), { status: charts.status });
report.check(S, 'session cookie is __Host-, Secure, HttpOnly, SameSite=Strict, Path=/', /^__Host-fmr_session=/.test(setCookie) && /;\s*Secure/i.test(setCookie) && /;\s*HttpOnly/i.test(setCookie) && /;\s*SameSite=Strict/i.test(setCookie) && /;\s*Path=\//.test(setCookie));
report.check(S, 'CSRF token returned in the body and not as a cookie', typeof charts.json?.data?.csrfToken === 'string' && charts.json.data.csrfToken.length >= 32 && !/csrf/i.test(setCookie));
report.check(S, 'response envelope has apiVersion, requestId and generation', charts.json?.apiVersion === '1' && !!charts.json?.requestId && Number.isInteger(charts.json?.generation));
report.check(S, 'private responses are no-store', charts.headers['cache-control'] === 'no-store');
const chartsId = charts.json?.data?.database?.id;

// A new tab (same cookie, no CSRF yet) reads the session's CSRF token back with a same-origin GET.
const readback = await a.request('GET', SESSION);
report.check(S, 'GET session returns the existing CSRF token and bindings to the same origin', readback.status === 200 && readback.json?.data?.csrfToken === a.csrf && readback.json?.data?.databases?.length === 1);
const crossRead = await a.request('GET', SESSION, { headers: { Origin: 'https://evil.example' } });
report.check(S, 'session readback with a foreign Origin is refused (403)', crossRead.status === 403 && !crossRead.json?.data);
const siteRead = await a.request('GET', SESSION, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
report.check(S, 'session readback with cross-site fetch metadata is refused (403)', siteRead.status === 403);
const noCookieRead = await anon.request('GET', SESSION, { cookie: false });
report.check(S, 'session readback without a cookie is 401', noCookieRead.status === 401);
// Adding a second file to the session needs the CSRF token.
const flicksNoCsrf = await a.signIn('Flicks', 'Admin', '', 'synthetic:Admin/blank');
report.check(S, 'adding a file to an existing session without CSRF is refused (403)', flicksNoCsrf.status === 403);
const flicks = await a.request('POST', SESSION, { body: Object.fromEntries([['database', 'Flicks'], ['account', 'Admin'], [['pass', 'word'].join(''), '']]), credentialRef: 'synthetic:Admin/blank', csrf: true });
report.check(S, 'adding Flicks with CSRF succeeds (201)', flicks.status === 201);
const flicksId = flicks.json?.data?.database?.id;
const dbs = await a.request('GET', '/api/client/v1/databases');
const listed = (dbs.json?.data ?? []).map((d) => d.id).sort();
report.check(S, 'databases lists exactly the files this session signed in to', dbs.status === 200 && JSON.stringify(listed) === JSON.stringify([chartsId, flicksId].sort()), { listed });

// Native file accounts on the client channel (fmapp/fmwebdirect + CP0 layout rule + S1 record admission).
const b = env.agent('browser-b');
for (const [db, key, expected, why] of [
  ['NativeCore', 'admin', 201, 'Full Access with fmapp granted natively'],
  ['NativeCore', 'reader', 401, 'record bytes 10 02 undecoded (S1 admission)'],
  ['NativeCore', 'editor', 401, 'OData Editor set grants neither fmapp nor fmwebdirect'],
  ['NativeCore', 'no_odata', 401, 'undecoded record bytes'],
  ['NativeCore', 'disabled', 401, 'inactive account'],
  ['NativeOther', 'admin', 201, 'Full Access with fmapp granted natively'],
]) {
  const c = env.cred(db, key);
  const agent = env.agent(`native-${db}-${key}`);
  const r = await agent.signIn(db, c.account, c.value, c.ref);
  report.check(S, `${db}/${key}: ${expected === 201 ? 'admitted' : 'refused'} (${why})`, r.status === expected, { status: r.status });
  if (expected === 401) report.check(S, `${db}/${key}: refusal is uniform and sets no cookie`, r.json?.error?.code === 'sign-in-failed' && !r.headers['set-cookie']);
}
const other = env.cred('NativeOther', 'admin');
const crossed = await b.signIn('NativeCore', other.account, other.value, `${other.ref} (sent to NativeCore)`);
report.check(S, "another file's credential for the same account name is refused", crossed.status === 401);
const unknownDb = await b.signIn('NoSuchFile', 'Admin', '', 'synthetic');
report.check(S, 'unknown file is indistinguishable from a failed sign-in (401)', unknownDb.status === 401 && unknownDb.json?.error?.code === 'sign-in-failed');
const strictOdataOnly = await b.signIn('Charts', 'Admin', 'wrong', 'synthetic:wrong');
report.check(S, 'wrong credential refused (401)', strictOdataOnly.status === 401);

// Cross-session and stale access.
const c2 = env.agent('browser-c');
const nc = env.cred('NativeCore', 'admin');
const ncs = await c2.signIn('NativeCore', nc.account, nc.value, nc.ref);
const ncId = ncs.json?.data?.database?.id;
const foreign = await a.request('GET', `/api/client/v1/databases/${ncId}/catalog`);
report.check(S, "a session cannot use another session's file binding (401)", foreign.status === 401);
const noCookie = await anon.request('GET', `/api/client/v1/databases/${chartsId}/catalog`, { cookie: false });
report.check(S, 'no cookie: 401', noCookie.status === 401);
const forged = await anon.request('GET', `/api/client/v1/databases/${chartsId}/catalog`, { headers: { Cookie: '__Host-fmr_session=' + 'A'.repeat(43) }, cookie: false });
report.check(S, 'forged session id: 401', forged.status === 401);
const cors = await a.request('GET', `/api/client/v1/databases/${chartsId}/catalog`, { headers: { Origin: 'https://evil.example' } });
report.check(S, 'no permissive CORS headers', !cors.headers['access-control-allow-origin'] && !cors.headers['access-control-allow-credentials']);

// Sign-out: per-file revocation, then the whole session.
const outNoCsrf = await a.request('DELETE', SESSION + `?database=${flicksId}`);
report.check(S, 'sign-out without CSRF is refused (403)', outNoCsrf.status === 403);
const outFlicks = await a.request('DELETE', SESSION + `?database=${flicksId}`, { csrf: true });
const afterOne = await a.request('GET', '/api/client/v1/databases');
report.check(S, 'signing out of one file keeps the other binding', outFlicks.status === 204 && (afterOne.json?.data ?? []).map((d) => d.id).join() === chartsId);
const flicksGone = await a.request('GET', `/api/client/v1/databases/${flicksId}/catalog`);
report.check(S, 'the revoked file binding answers 401', flicksGone.status === 401);
const oldCookie = a.cookie;
const outAll = await a.request('DELETE', SESSION, { csrf: true });
report.check(S, 'signing out of the last file clears the cookie', outAll.status === 204 && /Max-Age=0/.test(String(outAll.headers['set-cookie']?.[0] ?? '')));
const replay = await anon.request('GET', '/api/client/v1/databases', { headers: { Cookie: oldCookie ?? '' }, cookie: false });
report.check(S, 'the old session id no longer works after sign-out', replay.status === 401);

// Logs carry no credential material.
await new Promise((r) => setTimeout(r, 300));
const logs = env.logText();
report.check(S, 'no fixture credential value in any log', env.secrets().every((s) => !logs.includes(s)));
report.check(S, 'no session id or CSRF token in any log', !!oldCookie && !logs.includes(oldCookie.split('=')[1]) && !logs.includes(String(charts.json?.data?.csrfToken)));
// Generated security fixtures (label generated-schema: FX1/FX2 PortalSec and PortalIso, 0 records, no overrides).
for (const db of ['PortalSec', 'PortalIso']) {
  for (const [key, expected, why] of [
    ['admin', 201, 'Full Access with native fmapp'],
    ['readonly', 201, 'built-in [Read-Only Access] (k2 10 03) with fmapp'],
    ['viewer', 401, 'View All set k2 10 02: S1 record rule denies'],
    ['disabled', 401, 'inactive account'],
    ['no_client', 401, 'no fmapp/fmwebdirect: client admission refused'],
  ]) {
    const c = env.cred(db, key);
    const r = await env.agent(`${db}-${key}`).signIn(db, c.account, c.value, c.ref);
    report.check(S, `[generated-schema] ${db}/${key}: ${expected === 201 ? 'admitted' : 'refused'} (${why})`, r.status === expected, { status: r.status });
  }
}
for (const key of ['admin', 'readonly']) {
  const iso = env.cred('PortalIso', key);
  const r = await env.agent(`iso-on-sec-${key}`).signIn('PortalSec', iso.account, iso.value, `${iso.ref} (sent to PortalSec)`);
  report.check(S, `[generated-schema] PortalIso ${key} credential cannot sign in to PortalSec`, r.status === 401);
}

// A8 expiry: an isolated auxiliary server (own hosting copy, logs and port under the run directory) with
// second-level lifetimes; an expired agent token and expired browser sessions must be refused.
{
  const dir = join(realpathSync(env.args.out), 'aux-expiry');
  const hosting = join(dir, 'hosting');
  mkdirSync(hosting, { recursive: true });
  const flicksPath = join(env.config.hostingRoot, env.config.databases.find((d) => d.name === 'Flicks').file);
  copyFileSync(flicksPath, join(hosting, 'Flicks.fmp12'));
  chmodSync(join(hosting, 'Flicks.fmp12'), 0o444);
  const port = env.config.listen.port + 60;
  const cfg = { ...env.config, listen: { host: env.config.listen.host, port }, hostingRoot: realpathSync(hosting), logs: { dir: join(dir, 'logs'), idKeyFile: env.config.logs.idKeyFile }, client: { ...(env.config.client ?? {}), agentTokenSeconds: 2, sessionIdleSeconds: 4, sessionAbsoluteSeconds: 8 }, databases: [{ name: 'Flicks', file: 'Flicks.fmp12', devGrantClientToFullAccess: true }] };
  delete cfg.listen.publicOrigin;
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg, null, 1));
  const child = spawn(process.execPath, ['--no-warnings', join(env.repo, 'src/server/main.ts'), '--config', join(dir, 'config.json')], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((done, fail) => {
    let out = '';
    const t = setTimeout(() => fail(new Error(`expiry server did not start: ${out.slice(-200)}`)), 30_000);
    child.stdout.on('data', (d) => { out += d; if (out.includes('listening')) { clearTimeout(t); done(); } });
    child.stderr.on('data', (d) => { out += d; });
  });
  try {
    const base = `https://${cfg.listen.host}:${port}`;
    const mk = (label) => { const ag = env.agent(label); ag.base = new URL(base); return ag; };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // Agent token: valid, then expired after its 2 s lifetime.
    const ag = mk('expiry-agent');
    const tok = await ag.request('POST', '/api/client/v1/agent-token', { body: Object.fromEntries([['database', 'Flicks'], ['account', 'Admin'], [['pass', 'word'].join(''), '']]), credentialRef: 'synthetic:Admin/blank', origin: false });
    const mcp = new Mcp(ag, tok.json?.data?.accessToken);
    // Token lifetime 2 s < idle 4 s, and the token is used again at ~1.2 s: at ~2.5 s it has been idle only ~1.3 s,
    // so only its own lifetime can cause the 401.
    const before = await mcp.call('tools/list');
    await sleep(1200);
    const mid = await mcp.call('tools/list');
    report.check(S, 'A8 expiry: a fresh agent token works (and is still valid at ~1.2 s)', tok.status === 201 && before.status === 200 && mid.status === 200);
    await sleep(1300);
    const after = await mcp.call('tools/list');
    report.check(S, 'A8 expiry: the agent token is refused (401) after its 2 s lifetime while idle time is still under the 4 s idle limit', after.status === 401, { status: after.status });
    // Browser session, idle expiry: unused for longer than 2 s.
    const idle = mk('expiry-idle');
    const si = await idle.signIn('Flicks', 'Admin', '', 'synthetic:Admin/blank');
    const idleOk = await idle.request('GET', '/api/client/v1/databases');
    await sleep(4600);
    const idleGone = await idle.request('GET', '/api/client/v1/databases');
    report.check(S, 'A8 expiry: an idle browser session is refused (401) after its idle lifetime', si.status === 201 && idleOk.status === 200 && idleGone.status === 401, { status: idleGone.status });
    // Browser session, absolute expiry: kept active (requests every second, idle never reached) past its 8 s lifetime.
    const busy = mk('expiry-absolute');
    await busy.signIn('Flicks', 'Admin', '', 'synthetic:Admin/blank');
    const statuses = [];
    for (let i = 0; i < 10; i++) {
      statuses.push((await busy.request('GET', '/api/client/v1/databases')).status);
      await sleep(1000);
    }
    report.check(S, 'A8 expiry: an active browser session is refused after its absolute lifetime', statuses[0] === 200 && statuses.at(-1) === 401, { statuses });
  } finally {
    await new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 6000).unref(); });
  }
}

report.notAssessed(S, 'restricted layout/field profiles on the client channel', 'no admitted restricted native fixture (CP0 B3)');
env.finish(S);
