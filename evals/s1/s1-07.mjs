// S1-07: access/event/audit streams correlate by request id and contain no credentials, headers, bodies, path
// literals or query literals (one canary per channel); every configured file has its own host.open; an unreadable
// native file is refused and logged; the request time budget produces an observable error.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { odata, q } from '../lib/http.mjs';

function lines(dir, stream) {
  const p = join(dir, `${stream}.jsonl`);
  return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
}
function text(dir) {
  return Object.fromEntries(['access', 'audit', 'event'].map((s) => [s, existsSync(join(dir, `${s}.jsonl`)) ? readFileSync(join(dir, `${s}.jsonl`), 'utf8') : '']));
}

export async function run(ctx) {
  const S = 'S1-07';
  const { client, report } = ctx;
  const dir = ctx.config.logs.dir;
  const canary = (channel) => `zz${channel}${randomBytes(6).toString('hex')}`;
  const C = { header: canary('hdr'), body: canary('body'), query: canary('qry'), option: canary('opt'), path: canary('path'), wrong: canary('cred') };
  // Key canary: a 15-digit numeric key (the longest the router accepts), random per run, so a chance match in
  // timestamps, ids or sizes is negligible; also checked structurally on its own access record.
  const keyCanary = String(100_000_000_000_000 + Math.floor(Math.random() * 800_000_000_000_000));
  const admin = ctx.auth('NativeCore', 'admin');
  const ids = {};
  const go = async (label, path, opts) => {
    const r = await client.request('GET', path, opts);
    ids[label] = { id: r.headers['x-request-id'], status: r.status };
    return r;
  };
  await go('ok', odata('NativeCore', '/Customers') + q({ $filter: `Name eq '${C.query}'`, $select: 'Name' }), { auth: admin, headers: { 'X-Canary': C.header } });
  await go('wrong', odata('NativeCore', '/$metadata'), { auth: ctx.made(admin.account, C.wrong) });
  await go('policy', odata('NativeCore', '/$metadata'), { auth: ctx.auth('NativeCore', 'no_odata') });
  await go('anon', odata('NativeCore', '/$metadata'), {});
  await go('body', odata('NativeCore', '/Customers'), { auth: admin, body: `{"x":"${C.body}"}` });
  await go('option', odata('NativeCore', '/Customers') + `?${C.option}=1`, { auth: admin });
  await go('path', odata('NativeCore', `/${C.path}`), { auth: admin });
  await go('key', odata('Charts', `/Congress(${keyCanary})`) + q({ $select: 'Name' }), { auth: ctx.made('Admin', '') });
  await go('bad-query', odata('NativeCore', '/Customers') + q({ $filter: `Nope eq '${C.query}x'` }), { auth: admin });
  await go('too-long', odata('NativeCore', '/Customers') + q({ $filter: `Name eq '${'x'.repeat(9000)}'` }), { auth: admin });
  await go('too-deep', odata('NativeCore', '/Customers') + q({ $filter: '('.repeat(40) + "Name eq 'a'" + ')'.repeat(40) }), { auth: admin });
  await new Promise((r) => setTimeout(r, 300));

  const access = lines(dir, 'access');
  const audit = lines(dir, 'audit');
  const event = lines(dir, 'event');
  for (const [label, { id, status }] of Object.entries(ids)) {
    const a = access.find((x) => x.requestId === id);
    report.check(S, `access log has request "${label}" with its status, route template, duration and opaque ids`, !!a && a.status === status && typeof a.ms === 'number' && /^\/fmi\/odata\/v4/.test(a.route), { status, logged: a });
  }
  const auditFor = (label) => audit.filter((x) => x.requestId === ids[label].id);
  report.check(S, 'audit: successful sign-in and authorization are recorded', auditFor('ok').some((x) => x.stage === 'authenticate' && x.decision === 'allow') && auditFor('ok').some((x) => x.stage === 'authorize' && x.decision === 'allow'));
  report.check(S, 'audit: wrong credential recorded as deny with a reason', auditFor('wrong').some((x) => x.decision === 'deny' && /wrong/.test(x.reason ?? '')));
  report.check(S, 'audit: account without fmodata (FMS 501, code 9) recorded as deny with its reason', ids.policy.status === 501 && auditFor('policy').some((x) => x.decision === 'deny' && /\(9\)/.test(x.reason ?? '')), { status: ids.policy.status, audit: auditFor('policy').map((x) => x.reason) });
  report.check(S, 'audit: anonymous request recorded as deny', auditFor('anon').some((x) => x.decision === 'deny'));
  report.check(S, 'audit: account and file identities are opaque', audit.every((x) => (!x.db || /^db_[0-9a-f]{16}$/.test(x.db)) && (!x.account || /^account_[0-9a-f]{16}$/.test(x.account))));
  for (const db of ctx.config.databases) {
    const id = ctx.logId('db', db.name.toLowerCase());
    report.check(S, `events: host.open recorded for ${db.name} (opaque ${id})`, event.some((x) => x.type === 'host.open' && x.db === id));
  }
  if (event.some((x) => x.type === 'host.close')) report.check(S, 'events: host close recorded', true);
  else report.notAssessed(S, 'events: host close', 'no close happened in this run (S1-06 restart or destructive replacement writes one)');
  report.check(S, 'bounded: 9000-character $filter is refused with 400', ids['too-long'].status === 400);
  report.check(S, 'bounded: 40-level nesting is refused with 400', ids['too-deep'].status === 400);

  // One canary per channel, each searched in each stream separately.
  const logs = text(dir);
  for (const [channel, value] of Object.entries({ ...C, key: keyCanary })) {
    for (const [stream, content] of Object.entries(logs)) report.check(S, `no ${channel} canary in ${stream} log`, !content.includes(value));
  }
  const keyRecord = access.find((x) => x.requestId === ids.key.id);
  report.check(S, 'key request is logged with the fixed template only', keyRecord?.route === '/fmi/odata/v4/{db}/{set}({key})' && JSON.stringify(keyRecord?.options) === '["$select"]', { logged: keyRecord });
  const all = Object.values(logs).join('\n');
  const leaks = ctx.secrets().filter((s) => all.includes(s));
  report.check(S, 'no fixture credential value appears in any log', leaks.length === 0, { leaks: leaks.length });
  const b64 = Buffer.from(`${admin.account}:`).toString('base64').slice(0, 8);
  report.check(S, 'no Basic header material appears in logs', !all.includes(['Ba', 'sic '].join('')) && !all.includes(b64));
  report.check(S, 'no account names appear in logs', !all.includes(`"${admin.account}"`) && !all.includes('Zoë'));

  // Isolated probes on auxiliary servers (own hosting root, logs and port under the run directory).
  if (ctx.managed) {
    const nativeCore = ctx.hostedFiles().find((f) => f.name === 'NativeCore').path;
    const broken = await ctx.auxServer('malformed', [{ name: 'Broken', file: 'Broken.fmp12', bytes: Buffer.alloc(8192) }, { name: 'NativeCore', file: 'NativeCore.fmp12', from: nativeCore }]);
    try {
      const r = await broken.client.request('GET', odata('Broken', '/$metadata'), { auth: admin });
      const ok = await broken.client.request('GET', odata('NativeCore', '/$metadata'), { auth: admin });
      const ev = lines(broken.logs, 'event');
      report.check(S, 'malformed native file: refused at open and logged as host.refused', ev.some((x) => x.type === 'host.refused' && x.db === ctx.logId('db', 'broken')), { events: ev.filter((x) => x.type === 'host.refused') });
      report.check(S, 'malformed native file: requests get 503, not data', r.status === 503, { status: r.status });
      report.check(S, 'malformed native file: healthy file beside it still serves', ok.status === 200);
    } finally {
      await broken.stop();
    }
    const charts = ctx.hostedFiles().find((f) => f.name === 'Charts').path;
    const slow = await ctx.auxServer('time-budget', [{ name: 'Charts', file: 'Charts.fmp12', from: charts, devGrantFmodataToFullAccess: true }], { requestMs: 1 });
    try {
      const r = await slow.client.request('GET', odata('Charts', '/%22NW%20Line%20Items%22') + q({ $filter: "contains(Customer,'a')", $orderby: 'Customer', $expand: '"NW SalespersonCustomers"' }), { auth: ctx.made('Admin', '') });
      const a = lines(slow.logs, 'access').find((x) => x.requestId === r.headers['x-request-id']);
      report.check(S, 'time budget: a request past limits.requestMs ends with an explicit 503 and is logged', r.status === 503 && /stopped/.test(r.json?.error?.message ?? '') && a?.status === 503, { status: r.status, logged: a?.status });
    } finally {
      await slow.stop();
    }
  } else {
    report.notAssessed(S, 'malformed native file and time-budget probes', 'run with --start-server (they start isolated auxiliary servers)');
  }
}
