#!/usr/bin/env node
// End-to-end HTTPS eval for Passkey-first + Setup + Stripe $100 Checkout + Idempotent Fulfillment + Returning Customer flow.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import https from 'node:https';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const work = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-stripe-eval-')));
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

const stripeSessions = new Map();
const stripeServer = createHttpServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const send = (code, obj) => {
      const b = Buffer.from(JSON.stringify(obj), 'utf8');
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': String(b.length) });
      res.end(b);
    };
    if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
      const form = new URLSearchParams(bodyText);
      const id = `cs_test_${Date.now()}`;
      const rec = {
        id,
        url: `https://checkout.stripe.test/pay/${id}`,
        payment_status: 'paid',
        status: 'complete',
        currency: 'usd',
        amount_total: Number(form.get('line_items[0][price_data][unit_amount]') || 0),
        customer: 'cus_test_123',
        customer_email: form.get('customer_email'),
        metadata: {
          openfm_product: form.get('metadata[openfm_product]'),
          openfm_email: form.get('metadata[openfm_email]'),
          openfm_cohort: form.get('metadata[openfm_cohort]'),
        },
        unit_amount: form.get('line_items[0][price_data][unit_amount]'),
        mode: form.get('mode'),
      };
      stripeSessions.set(id, rec);
      return send(200, rec);
    }
    if (req.method === 'GET' && req.url?.startsWith('/v1/checkout/sessions/')) {
      const id = decodeURIComponent(req.url.slice('/v1/checkout/sessions/'.length));
      const rec = stripeSessions.get(id);
      if (!rec) return send(404, { error: { message: 'No such checkout session' } });
      return send(200, rec);
    }
    return send(404, { error: { message: 'Unhandled' } });
  });
});

await new Promise((r) => stripeServer.listen(0, '127.0.0.1', r));
const stripePort = stripeServer.address().port;
const stripeKeyFile = join(runtimeDir, 'stripe.key');
writeFileSync(stripeKeyFile, 'sk_test_eval_dummy_key_12345\n', { mode: 0o600 });
writeFileSync(join(runtimeDir, 'id.key'), '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n', { mode: 0o600 });

const port = 17943 + Math.floor(Math.random() * 4000);
const mailSink = join(runtimeDir, 'mail-sink.jsonl');
const configPath = join(runtimeDir, 'config.json');

writeFileSync(configPath, JSON.stringify({
  listen: { host: '127.0.0.1', port, publicOrigin: `https://127.0.0.1:${port}` },
  tls: { cert: join(tlsDir, 'cert.pem'), key: join(tlsDir, 'key.pem') },
  logs: { dir: logsDir, idKeyFile: join(runtimeDir, 'id.key') },
  hostingRoot: hostingDir,
  databases: [],
  portal: {
    dataFile: join(runtimeDir, 'portal.json'),
    keyFile: join(runtimeDir, 'portal.key'),
    mail: { sinkFile: mailSink },
    stripe: { secretKeyFile: stripeKeyFile, apiBaseUrl: `http://127.0.0.1:${stripePort}` },
  },
}, null, 2));

const serverProc = spawn('node', ['--no-warnings', join(REPO, 'src/server/main.ts'), '--config', configPath], {
  cwd: REPO,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
serverProc.stderr.on('data', (d) => { stderr += d.toString(); });

function reqHttps(method, path, { headers = {}, body } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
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
        try { jsonBody = JSON.parse(text); } catch { /* ignore */ }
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
    try { if ((await reqHttps('GET', '/health')).status === 200) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server failed to start:\n${stderr}`);
}

try {
  await waitReady();
  const newEmail = 'newbuyer' + '@' + 'example.test';

  // 1. Direct /auth/magic-link for unpaid new user is blocked (402) when Stripe is active
  const blocked = await reqHttps('POST', '/auth/magic-link', { body: { email: newEmail } });
  assert.equal(blocked.status, 402);

  // 2. /auth/setup for new user creates $100 one-time Stripe checkout session
  const setup1 = await reqHttps('POST', '/auth/setup', { body: { email: newEmail } });
  assert.equal(setup1.status, 200);
  assert.equal(setup1.json.action, 'checkout');
  assert.ok(setup1.json.checkoutUrl.startsWith('https://checkout.stripe.test/pay/'));
  const sid = setup1.json.sessionId;
  const created = stripeSessions.get(sid);
  assert.equal(created.unit_amount, '10000');
  assert.equal(created.mode, 'payment');

  // 3. Checkout completion fulfills user to plan='dev' and emails magic link ONCE (idempotent)
  const done1 = await reqHttps('POST', '/auth/checkout-complete', { body: { sessionId: sid } });
  assert.equal(done1.status, 200);
  assert.equal(done1.json.alreadySent, false);
  const done2 = await reqHttps('POST', '/auth/checkout-complete', { body: { sessionId: sid } });
  assert.equal(done2.status, 200);
  assert.equal(done2.json.alreadySent, true);

  const mailLines = readFileSync(mailSink, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(mailLines.length, 1, 'Expected exactly one magic-link email after idempotent fulfillment');
  assert.equal(mailLines[0].email, newEmail);

  // 4. Verify emailed magic link signs user into dev plan immediately
  const verify = await reqHttps('GET', `/auth/verify?token=${encodeURIComponent(mailLines[0].token)}`);
  assert.equal(verify.status, 302);
  const cookie = (verify.headers['set-cookie'] || []).find((c) => c.startsWith('openfm_portal=')).split(';', 1)[0];
  const sess = await reqHttps('GET', '/auth/session', { headers: { Cookie: cookie } });
  assert.equal(sess.json.authenticated, true);
  assert.equal(sess.json.user.plan, 'dev');

  // 5. Returning paid customer calling /auth/setup gets magic link directly (no Stripe redirect!)
  const setupReturning = await reqHttps('POST', '/auth/setup', { body: { email: newEmail } });
  assert.equal(setupReturning.status, 200);
  assert.equal(setupReturning.json.action, 'magic-link');
  assert.ok(setupReturning.json.sent_to.includes('@example.test'));

  console.log('PORTAL_STRIPE_EVAL_PASS: all 5 Stripe + passkey-first setup + returning-customer assertions passed.');
} finally {
  serverProc.kill('SIGTERM');
  stripeServer.close();
  rmSync(work, { recursive: true, force: true });
}
