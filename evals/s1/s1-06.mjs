// S1-06: TLS validates with the configured CA; plaintext and untrusted TLS fail; parallel reads stay within their
// file/account; a second server (on another port) cannot own the hosting root; continuations from an earlier
// generation are refused; external replacement closes the file (destructive).
import tls from 'node:tls';
import { copyFileSync, chmodSync, renameSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { odata, q } from '../lib/http.mjs';

function handshake(base, opts) {
  const u = new URL(base);
  return new Promise((resolve) => {
    const s = tls.connect({ host: u.hostname, port: Number(u.port), servername: u.hostname === '127.0.0.1' ? undefined : u.hostname, ...opts }, () => {
      resolve({ ok: true, authorized: s.authorized, protocol: s.getProtocol() });
      s.end();
    });
    s.on('error', (e) => resolve({ ok: false, error: e.code ?? e.message }));
    s.setTimeout(5000, () => s.destroy(new Error('timeout')));
  });
}

export async function run(ctx) {
  const S = 'S1-06';
  const { client, report } = ctx;
  const ca = ctx.client.ca;
  const good = await handshake(ctx.args.base, { ca });
  report.check(S, 'TLS handshake validates against the configured CA', good.ok && good.authorized, good);
  const untrusted = await handshake(ctx.args.base, {});
  report.check(S, 'TLS without the CA is rejected by a validating client', !untrusted.ok, untrusted);
  const old = await handshake(ctx.args.base, { ca, maxVersion: 'TLSv1.1', minVersion: 'TLSv1' });
  report.check(S, 'TLS 1.1 and older are refused', !old.ok, old);
  const plain = await client.plaintext('/fmi/odata/v4');
  report.check(S, 'plaintext HTTP on the service port gets no HTTP response', plain.status === undefined, plain);

  // Parallel reads across two native files and two accounts: each answer belongs to its own request.
  const reqs = [];
  for (let i = 0; i < 30; i++) {
    const which = i % 3;
    if (which === 0) reqs.push(['NativeCore', client.request('GET', odata('NativeCore', '/$metadata'), { auth: ctx.auth('NativeCore', 'admin') })]);
    else if (which === 1) reqs.push(['NativeOther', client.request('GET', odata('NativeOther', '/$metadata'), { auth: ctx.auth('NativeOther', 'editor') })]);
    else reqs.push(['Charts', client.request('GET', odata('Charts', '/Congress') + q({ $top: 3, $skip: i, $select: 'Name' }), { auth: ctx.made('Admin', '') })]);
  }
  const results = await Promise.all(reqs.map(([db, p]) => p.then((r) => [db, r])));
  // $metadata is requested with Accept: application/json, so each answer is CSDL JSON keyed by its own database name.
  const crossed = results.filter(([db, r]) => r.status !== 200 || (db === 'Charts' ? !r.text.includes('/Charts/') : !(r.json && typeof r.json[db] === 'object' && Object.keys(r.json).filter((k) => !k.startsWith('$') && !k.startsWith('@')).join() === db)));
  report.check(S, '30 parallel reads each answer from their own file', crossed.length === 0, { crossed: crossed.map(([db, r]) => [db, r.status]) });

  // A second server with the same hosting root on a different port: refused by the ownership lock, not by EADDRINUSE.
  const second = ctx.secondInstance();
  // Contract: exit status 3 and "refused (owned-elsewhere)" (src/server/main.ts); a port collision is not ownership.
  report.check(S, `a second server on the same hosting root (port ${second.port}) refuses to start because of ownership`, second.status === 3 && /refused \(owned-elsewhere\)/.test(second.output) && !/EADDRINUSE/.test(second.output), second);

  if (ctx.managed) {
    // A continuation issued by one generation is refused by the next (restart = new generation).
    const first = await client.request('GET', odata('Charts', '/Grades') + q({ $select: 'Name' }), { auth: ctx.made('Admin', ''), headers: { Prefer: 'odata.maxpagesize=2' } });
    const link = first.json?.['@nextLink'];
    await ctx.stop();
    await ctx.start();
    if (link) {
      const u = new URL(link);
      const stale = await client.request('GET', u.pathname + u.search, { auth: ctx.made('Admin', '') });
      report.check(S, 'a continuation from an earlier generation is refused (410)', stale.status === 410, { status: stale.status });
    } else report.check(S, 'a continuation from an earlier generation is refused (410)', false, { problem: 'first page had no nextLink' });
  } else report.notAssessed(S, 'stale continuation across generations', 'run with --start-server');

  if (ctx.args.destructive && ctx.managed) {
    // Replace a hosted copy with an identical copy (new inode): the server must refuse it, not serve it stale.
    const victim = ctx.hostedFiles().find((f) => f.name === 'Flicks');
    const tmp = join(dirname(victim.path), `.${basename(victim.path)}.replace`);
    copyFileSync(victim.path, tmp);
    chmodSync(tmp, 0o444);
    renameSync(tmp, victim.path);
    const r = await client.request('GET', odata('Flicks'), { auth: ctx.made('Admin', '') });
    report.check(S, 'externally replaced file is closed and refused (503), not served stale', r.status === 503, { status: r.status });
    const other = await client.request('GET', odata('NativeCore', '/$metadata'), { auth: ctx.auth('NativeCore', 'admin') });
    report.check(S, 'other files keep serving after one is refused', other.status === 200);
    await ctx.stop();
    await ctx.start();
    const back = await client.request('GET', odata('Flicks'), { auth: ctx.made('Admin', '') });
    report.check(S, 'after restart the replacement is opened as a new generation', back.status === 200);
  } else report.notAssessed(S, 'external file replacement', 'run with --start-server --destructive (replaces a hosted copy with an identical copy)');
}
