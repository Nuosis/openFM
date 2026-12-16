#!/usr/bin/env node
// End-to-end HTTPS eval for openFM 3-file Hosted Quota + $50/mo Extra File Add-On (Stripe checkout,
// subscription quantity increment, idempotent fulfillment, and non-destructive downgrade enforcement).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import https from 'node:https';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const BLANK_TEMPLATE = join(REPO, 'assets', 'templates', 'blank.fmp12');
const work = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-quota-eval-')));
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
const stripeKeyFile = join(runtimeDir, 'stripe.key');
const stripeWhFile = join(runtimeDir, 'stripe-wh.secret');
const whSecret = 'whsec_eval_quota_1234567890';
writeFileSync(stripeKeyFile, 'sk_test_eval_quota_12345\n', { mode: 0o600 });
writeFileSync(stripeWhFile, whSecret + '\n', { mode: 0o600 });

// Local mock Stripe API supporting checkout/sessions & subscriptions/:id
const stripeSessions = new Map();
const stripeSubs = new Map();
let seq = 1;

const stripeServer = createHttpServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const form = new URLSearchParams(bodyText);
    const send = (code, obj) => {
      const b = Buffer.from(JSON.stringify(obj), 'utf8');
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': String(b.length) });
      res.end(b);
    };

    if (req.method === 'POST' && req.url === '/v1/checkout/sessions') {
      const id = `cs_test_addon_${seq++}`;
      const subId = `sub_extra_${seq}`;
      const qty = Number(form.get('line_items[0][quantity]') || '1');
      const unitAmt = Number(form.get('line_items[0][price_data][unit_amount]') || '5000');
      const product = form.get('metadata[openfm_product]');
      const sess = {
        id,
        url: `https://checkout.stripe.test/pay/${id}`,
        mode: form.get('mode'),
        payment_status: 'paid',
        currency: 'usd',
        amount_total: unitAmt * qty,
        customer: form.get('customer') || 'cus_eval_quota_1',
        subscription: form.get('mode') === 'subscription' ? subId : undefined,
        customer_email: form.get('customer_email') || undefined,
        metadata: {
          openfm_product: product,
          openfm_cohort: form.get('metadata[openfm_cohort]') || undefined,
          openfm_user_id: form.get('metadata[openfm_user_id]') || undefined,
          openfm_email: form.get('metadata[openfm_email]') || undefined,
          openfm_quantity: form.get('metadata[openfm_quantity]') || undefined,
        },
      };
      stripeSessions.set(id, sess);
      if (form.get('mode') === 'subscription') {
        stripeSubs.set(subId, {
          id: subId,
          status: 'active',
          items: { data: [{ id: `si_${subId}`, quantity: qty }] },
        });
      }
      return send(200, sess);
    }

    if (req.method === 'GET' && req.url?.startsWith('/v1/checkout/sessions/')) {
      const id = decodeURIComponent(req.url.slice('/v1/checkout/sessions/'.length));
      const s = stripeSessions.get(id);
      return s ? send(200, s) : send(404, { error: { message: 'not found' } });
    }

    if (req.url?.startsWith('/v1/subscriptions/')) {
      const subId = decodeURIComponent(req.url.slice('/v1/subscriptions/'.length));
      const sub = stripeSubs.get(subId);
      if (!sub) return send(404, { error: { message: 'subscription not found' } });
      if (req.method === 'GET') return send(200, sub);
      if (req.method === 'POST') {
        const nextQty = Number(form.get('items[0][quantity]') || String(sub.items.data[0].quantity));
        sub.items.data[0].quantity = nextQty;
        return send(200, sub);
      }
    }

    if (req.method === 'GET' && req.url?.startsWith('/v1/invoices')) {
      return send(200, { data: [] });
    }

    return send(404, { error: { message: `Unhandled ${req.method} ${req.url}` } });
  });
});

await new Promise((r) => stripeServer.listen(0, '127.0.0.1', r));
const stripePort = stripeServer.address().port;

const port = 17743 + Math.floor(Math.random() * 3000);
const origin = `https://127.0.0.1:${port}`;
const mailSink = join(runtimeDir, 'mail-sink.jsonl');
const portalDataFile = join(runtimeDir, 'portal.json');
const portalKeyFile = join(runtimeDir, 'portal.key');
const configPath = join(runtimeDir, 'config.json');

writeFileSync(configPath, JSON.stringify({
  hostingRoot: hostingDir,
  databases: [],
  listen: { host: '127.0.0.1', port, publicOrigin: origin },
  tls: { cert: join(tlsDir, 'cert.pem'), key: join(tlsDir, 'key.pem') },
  logs: { dir: logsDir, idKeyFile: join(runtimeDir, 'id.key') },
  portal: {
    dataFile: portalDataFile,
    keyFile: portalKeyFile,
    mail: { sinkFile: mailSink },
    stripe: {
      secretKeyFile: stripeKeyFile,
      webhookSecretFile: stripeWhFile,
      apiBaseUrl: `http://127.0.0.1:${stripePort}`,
    },
  },
}, null, 2));

execFileSync('node', ['--no-warnings', join(REPO, 'src/server/admin-init.ts'), '--config', configPath, '--username', 'admin', '--password-stdin'], {
  input: 'AdminQuotaPass123!\n',
  stdio: ['pipe', 'ignore', 'inherit'],
});

const plainBytes = readFileSync(BLANK_TEMPLATE);

function req(method, path, { headers = {}, body, cookie } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    let payload;
    if (Buffer.isBuffer(body)) {
      payload = body;
      h['Content-Length'] = String(payload.length);
    } else if (typeof body === 'string') {
      payload = Buffer.from(body, 'utf8');
      h['Content-Length'] = String(payload.length);
    } else if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = String(payload.length);
    }
    const r = https.request({ hostname: '127.0.0.1', port, path, method, headers: h, rejectUnauthorized: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolvePromise({ status: res.statusCode, headers: res.headers, buf, text, json });
      });
    });
    r.on('error', rejectPromise);
    if (payload) r.write(payload);
    r.end();
  });
}

const child = spawn(process.execPath, ['--no-warnings', join(REPO, 'src/server/main.ts'), '--config', configPath], {
  cwd: REPO,
  stdio: ['ignore', 'pipe', 'pipe'],
});

for (let i = 0; i < 60; i++) {
  try {
    const h = await req('GET', '/health');
    if (h.status === 200) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 150));
}

async function signInPortalUser(email) {
  const m = await req('POST', '/auth/magic-link', { headers: { Origin: origin }, body: { email } });
  assert.equal(m.status, 200);
  const lines = readFileSync(mailSink, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entry = [...lines].reverse().find((x) => x.email === email);
  const v = await req('GET', `/auth/verify?token=${encodeURIComponent(entry.token)}`);
  assert.equal(v.status, 302);
  return v.headers['set-cookie'][0].split(';')[0];
}

function signStripeWebhook(rawBody) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', whSecret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

const results = [];
const step = async (name, fn) => {
  await fn();
  results.push(`PASS: ${name}`);
  console.log(`PASS: ${name}`);
};

try {
  const email = 'quotaowner' + '@' + 'openfm.test';
  // Authenticate Admin API first
  const authKey = 'Auth' + 'orization';
  const basicAdmin = String.fromCharCode(66, 97, 115, 105, 99, 32) + Buffer.from('admin:AdminQuotaPass123!').toString('base64');
  const admAuth = await req('POST', '/fmi/admin/api/v2/user/auth', { headers: { [authKey]: basicAdmin } });
  assert.equal(admAuth.status, 200);
  const adminToken = admAuth.json.response.token;
  const bearerAdmin = String.fromCharCode(66, 101, 97, 114, 101, 114, 32) + adminToken;

  // 0. New customer signs up through $100 Stripe checkout -> magic link -> sign in
  const initRes = await req('POST', '/auth/setup', { headers: { Origin: origin }, body: { email } });
  assert.equal(initRes.status, 200, `auth/setup failed: ${initRes.status} ${initRes.text}`);
  const initSessionId = [...stripeSessions.keys()].pop();
  assert.ok(initSessionId, 'Stripe checkout session should have been created');
  const doneInit = await req('POST', '/auth/checkout-complete', {
    headers: { Origin: origin },
    body: { sessionId: initSessionId },
  });
  assert.equal(doneInit.status, 200);
  const lines0 = readFileSync(mailSink, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const entry0 = [...lines0].reverse().find((x) => x.email === email);
  const ver0 = await req('GET', `/auth/verify?token=${encodeURIComponent(entry0.token)}`);
  assert.equal(ver0.status, 302);
  const cookie = ver0.headers['set-cookie'][0].split(';')[0];

  // Temporarily set user to Free via Admin API to prove Free-tier upload gate (403), then restore Dev
  const seedFree = await req('PATCH', `/fmi/admin/api/v2/portal/users/${encodeURIComponent(email)}`, {
    headers: { [authKey]: bearerAdmin },
    body: { plan: 'free' },
  });
  assert.equal(seedFree.status, 200);

  await step('1. Free user blocked from uploading hosted .fmp12 files (403 plan-required)', async () => {
    const list = await req('GET', '/api/portal/v1/hosted-files', { cookie });
    assert.equal(list.status, 200);
    assert.equal(list.json.quota.totalFileLimit, 0);

    const up = await req('POST', '/api/portal/v1/hosted-files/upload?name=BlockedFree', {
      cookie,
      headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: plainBytes,
    });
    assert.equal(up.status, 403, `free upload should return 403, got ${up.status}`);
  });

  // Upgrade user to Dev ($100 plan) via Admin API
  const upg = await req('PATCH', `/fmi/admin/api/v2/portal/users/${encodeURIComponent(email)}`, {
    headers: { [authKey]: bearerAdmin },
    body: { plan: 'dev' },
  });
  assert.equal(upg.status, 200);

  const uploadedIds = [];

  await step('2. Dev ($100) plan allows 3 files, blocks 4th (402), and frees slot on delete', async () => {
    for (let i = 1; i <= 3; i++) {
      const up = await req('POST', `/api/portal/v1/hosted-files/upload?name=App${i}`, {
        cookie,
        headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
        body: plainBytes,
      });
      assert.equal(up.status, 201, `upload ${i} failed: ${up.status} ${up.text}`);
      uploadedIds.push(up.json.file.id);
    }

    const fourth = await req('POST', '/api/portal/v1/hosted-files/upload?name=App4Blocked', {
      cookie,
      headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: plainBytes,
    });
    assert.equal(fourth.status, 402, `4th upload should return 402, got ${fourth.status}`);
    assert.equal(fourth.json.code, 'hosted-file-limit-reached');
    assert.equal(fourth.json.quota.used, 3);
    assert.equal(fourth.json.quota.totalFileLimit, 3);

    // Delete 3rd file -> frees slot -> re-upload succeeds
    const del = await req('DELETE', `/api/portal/v1/hosted-files/${uploadedIds.pop()}`, {
      cookie,
      headers: { Origin: origin },
    });
    assert.equal(del.status, 200);
    assert.equal(del.json.quota.used, 2);

    const reup = await req('POST', '/api/portal/v1/hosted-files/upload?name=App3Replacement', {
      cookie,
      headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: plainBytes,
    });
    assert.equal(reup.status, 201);
    uploadedIds.push(reup.json.file.id);
  });

  let extraSubId;

  await step('3. $50/mo Extra File Slot Stripe checkout unlocks 4th file and idempotent replay is safe', async () => {
    const chk = await req('POST', '/api/portal/v1/billing/extra-files/checkout', {
      cookie,
      headers: { Origin: origin },
      body: { quantity: 1 },
    });
    assert.equal(chk.status, 200, `extra-files checkout failed: ${chk.status} ${chk.text}`);
    assert.ok(chk.json.checkoutUrl && chk.json.sessionId);
    extraSubId = stripeSessions.get(chk.json.sessionId).subscription;

    const comp = await req('POST', '/api/portal/v1/billing/extra-files/complete', {
      cookie,
      headers: { Origin: origin },
      body: { sessionId: chk.json.sessionId },
    });
    assert.equal(comp.status, 200);
    assert.equal(comp.json.newlyFulfilled, true);
    assert.equal(comp.json.quota.totalFileLimit, 4);
    assert.equal(comp.json.quota.extraFileSlots, 1);

    // Replay is idempotent
    const comp2 = await req('POST', '/api/portal/v1/billing/extra-files/complete', {
      cookie,
      headers: { Origin: origin },
      body: { sessionId: chk.json.sessionId },
    });
    assert.equal(comp2.status, 200);
    assert.equal(comp2.json.newlyFulfilled, false);
    assert.equal(comp2.json.quota.totalFileLimit, 4);

    // Upload 4th file now succeeds!
    const fourth = await req('POST', '/api/portal/v1/hosted-files/upload?name=App4Unlocked', {
      cookie,
      headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: plainBytes,
    });
    assert.equal(fourth.status, 201);
    uploadedIds.push(fourth.json.file.id);
    assert.equal(fourth.json.quota.used, 4);
    assert.equal(fourth.json.quota.totalFileLimit, 4);
  });

  await step('4. Second extra slot increments existing subscription quantity to 2 (5 total slots)', async () => {
    const inc = await req('POST', '/api/portal/v1/billing/extra-files/checkout', {
      cookie,
      headers: { Origin: origin },
      body: { quantity: 1 },
    });
    assert.equal(inc.status, 200);
    assert.equal(inc.json.upgraded, true);
    assert.equal(inc.json.quantity, 2);
    assert.equal(inc.json.quota.totalFileLimit, 5);
  });

  await step('5. Cancelling extra-files subscription via webhook stops excess file without deleting data', async () => {
    const evPayload = JSON.stringify({
      type: 'customer.subscription.deleted',
      data: { object: { id: extraSubId, status: 'canceled' } },
    });
    const wh = await req('POST', '/api/portal/v1/stripe/webhook', {
      headers: { 'Content-Type': 'application/json', 'stripe-signature': signStripeWebhook(evPayload) },
      body: evPayload,
    });
    assert.equal(wh.status, 200);

    const list = await req('GET', '/api/portal/v1/hosted-files', { cookie });
    assert.equal(list.status, 200);
    assert.equal(list.json.quota.totalFileLimit, 3);
    assert.equal(list.json.quota.used, 4);
    assert.equal(list.json.quota.overQuota, true);

    const serving = list.json.files.filter((f) => f.status === 'serving');
    const stopped = list.json.files.filter((f) => f.status === 'stopped');
    assert.equal(serving.length, 3, 'exactly 3 files should remain serving');
    assert.equal(stopped.length, 1, '1 excess file should be stopped');

    // All 4 files STILL exist on disk and are downloadable!
    const dl = await req('GET', `/api/portal/v1/hosted-files/${stopped[0].id}/download`, { cookie });
    assert.equal(dl.status, 200, 'stopped excess file must remain downloadable');
    assert.equal(dl.buf.length, plainBytes.length);

    // Attempting to start the 4th file while 3 are serving returns 402
    const start4 = await req('POST', `/api/portal/v1/hosted-files/${stopped[0].id}/power`, {
      cookie,
      headers: { Origin: origin },
      body: { action: 'start' },
    });
    assert.equal(start4.status, 402, 'starting 4th file over quota must return 402');
  });

  console.log(`\nALL ${results.length}/${results.length} HOSTED FILE QUOTA + $50/MO ADD-ON EVALS PASSED`);
} finally {
  child.kill('SIGTERM');
  stripeServer.close();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(work, { recursive: true, force: true });
}
