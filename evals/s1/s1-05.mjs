// S1-05: writes are refused; native inputs are byte-identical after reads, failed sign-ins and a restart; no
// converted database appears; a fresh server instance with no caches serves the same data.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { odata, q } from '../lib/http.mjs';
import { sha256 } from '../lib/context.mjs';

/** Hosting-root entries other than the server's own coordination state (.fmr-host.lock, .fmr-state/). */
function listing(dir) {
  return readdirSync(dir).filter((n) => !n.startsWith('.fmr-')).sort();
}

function findConverted(dir, depth = 0, out = []) {
  if (depth > 4) return out;
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) findConverted(p, depth + 1, out);
    else if (/\.(sqlite3?|db|db-wal|db-shm)$/i.test(n)) out.push(p);
  }
  return out;
}

export async function run(ctx) {
  const S = 'S1-05';
  const { client, report } = ctx;
  const files = ctx.hostedFiles();
  const before = Object.fromEntries(files.map((f) => [f.name, sha256(f.path)]));
  const dirBefore = listing(ctx.config.hostingRoot);
  const admin = ctx.auth('NativeCore', 'admin');
  const charts = ctx.made('Admin', '');

  const targets = [odata('NativeCore', '/Customers'), odata('NativeCore', '/Customers(1)'), odata('NativeCore', '/$batch'), odata('NativeCore'), '/fmi/odata/v4', odata('Charts', '/Grades(1)')];
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE', 'MERGE']) {
    for (const path of targets) {
      const auth = path.includes('Charts') ? charts : admin;
      const r = await client.request(method, path, { auth, headers: { 'Content-Type': 'application/json' }, body: method === 'DELETE' ? undefined : '{"Name":"x"}' });
      report.check(S, `${method} ${path} is refused with 405 and Allow: GET, HEAD`, r.status === 405 && /GET/.test(r.headers.allow ?? ''), { status: r.status });
    }
  }
  // The client frames the body with Content-Length, so the server really receives two body bytes.
  const withBody = await client.request('GET', odata('NativeCore', '/Customers'), { auth: admin, headers: { 'Content-Type': 'application/json' }, body: '{}' });
  report.check(S, 'GET with a framed body (Content-Length: 2) is refused with 400', withBody.status === 400);
  const noBody = await client.request('GET', odata('NativeCore', '/Customers'), { auth: admin });
  report.check(S, 'the same GET without a body is served (control)', noBody.status === 200);

  // Normal reads and failed sign-ins.
  // Restart equality only counts when every response is a 200 with real data (an error compared with an error is not evidence).
  const snapshotReqs = [
    // Accept: application/json, so $metadata is CSDL JSON (FMS 21).
    [odata('NativeCore', '/$metadata'), admin, (r) => r.json?.NativeCore?.Customers_?.$Kind === 'EntityType'], [odata('NativeOther', '/$metadata'), ctx.auth('NativeOther', 'admin'), (r) => r.json?.NativeOther?.Customers_?.$Kind === 'EntityType'],
    [odata('Charts', '/Congress') + q({ $top: 50, $orderby: 'Name', $select: 'ROWID,Name,State' }), charts, (r) => r.json?.value?.length === 50],
    [odata('Flicks', '/MOVIE_GLOBAL_RATING') + q({ $top: 20, $select: 'ROWID,global_rating,created' }), charts, (r) => r.json?.value?.length === 20],
  ];
  const first = [];
  for (const [path, auth, nonEmpty] of snapshotReqs) {
    const r = await client.request('GET', path, { auth });
    report.check(S, `restart baseline ${path.split('?')[0]} is a 200 with data`, r.status === 200 && nonEmpty(r), { status: r.status });
    first.push(r.status === 200 && nonEmpty(r) ? r.text : undefined);
  }
  for (let i = 0; i < 3; i++) await client.request('GET', odata('NativeCore', '/$metadata'), { auth: ctx.made(admin.account, `wrong-${i}`) });

  if (ctx.managed) {
    await ctx.stop();
    await ctx.start();
    const again = [];
    for (const [path, auth, nonEmpty] of snapshotReqs) {
      const r = await client.request('GET', path, { auth });
      again.push(r.status === 200 && nonEmpty(r) ? r.text : undefined);
    }
    report.check(S, 'a fresh server instance (no caches) serves byte-identical 200 responses with data', first.every((t) => t !== undefined) && JSON.stringify(first) === JSON.stringify(again));
  } else report.notAssessed(S, 'restart with no caches', 'run with --start-server so the eval controls the server process');

  const after = Object.fromEntries(files.map((f) => [f.name, sha256(f.path)]));
  for (const f of files) report.check(S, `${f.name}: sha256 unchanged after reads, failed sign-ins${ctx.managed ? ' and restart' : ''}`, before[f.name] === after[f.name], { before: before[f.name], after: after[f.name] });
  report.check(S, 'hosting root gained no files', JSON.stringify(dirBefore) === JSON.stringify(listing(ctx.config.hostingRoot)), { before: dirBefore });
  const converted = [...findConverted(ctx.config.hostingRoot), ...findConverted(join(ctx.repo, 'runtime'))];
  report.check(S, 'no converted (SQLite) database exists under the hosting root or runtime/', converted.length === 0, { converted });
  if (ctx.fixtures) {
    for (const [name, meta] of Object.entries(ctx.fixtures.databases ?? {})) {
      const path = join(ctx.repo, meta.path);
      report.check(S, `fixture original ${name} still matches its manifest digest`, sha256(path) === meta.sha256);
    }
  }
}
