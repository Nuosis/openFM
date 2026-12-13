#!/usr/bin/env node
// CP3 eval: the client API never writes. Record routes refuse every mutation, view POST/PATCH are ephemeral, inspection
// is denied in C1a, unknown routes are not leaky, and native input digests are unchanged afterwards.
// node evals/client/read-only.mjs --out fixtures/runs/<id> [--base https://127.0.0.1:7443] [--config runtime/config.json]
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Env, hasDefinitions, parseArgs } from '../lib/client-http.mjs';

const env = new Env(parseArgs(process.argv.slice(2)));
const S = 'client-read-only';
const { report } = env;
const before = env.hostedDigests();

const a = env.agent('browser');
const s = await a.signIn('Charts', 'Admin', '', 'synthetic:Admin/blank (dev client override)');
const db = s.json?.data?.database?.id;
const base = `/api/client/v1/databases/${db}`;
report.check(S, 'signed in to Charts', s.status === 201 && !!db);

for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
  for (const path of [`${base}/records`, `${base}/records/1`, `${base}/views/v1/records`, `${base}/views/v1/records/1`]) {
    const r = await a.request(method, path, { body: method === 'DELETE' ? undefined : { Name: 'x' }, csrf: true });
    report.check(S, `${method} ${path.replace(db, '{db}')} is refused (405, read-only)`, r.status === 405 && r.json?.error?.code === 'read-only', { status: r.status });
  }
}
for (const [kind, id] of [['field', 1], ['calculation', 1], ['relationship', 1], ['script', 1], ['layout', 1]]) {
  const r = await a.request('GET', `${base}/inspect/${kind}/${id}`);
  // Charts Admin reaches the client channel only through the development override: no design rights (C1b B4).
  report.check(S, `inspect/${kind} is denied (403) for the override principal, no definition`, r.status === 403 && !r.json?.data && !hasDefinitions(r.json), { status: r.status });
}
const badKind = await a.request('GET', `${base}/inspect/accounts/1`);
report.check(S, 'unknown inspection kind is refused without data (403 for this non-design principal)', badKind.status === 403 && !badKind.json?.data);

const cat = await a.request('GET', `${base}/catalog`);
report.check(S, 'catalog is served with write=false and inspect=false', cat.status === 200 && cat.json?.data?.operations?.write === false && cat.json?.data?.operations?.inspect === false);
report.check(S, 'catalog carries no accounts, privilege sets or verifiers', !/verifier|privilege|accounts/.test(JSON.stringify(cat.json?.data ?? {})));
report.check(S, 'catalog carries no executable definitions (field kind labels are allowed)', !hasDefinitions(cat.json?.data));
const caps = await a.request('GET', `${base}/capabilities`);
report.check(S, 'capabilities state write/scripts false', caps.json?.data?.write === false && caps.json?.data?.scripts === false);

// Views are ephemeral and never write. Positive case: the frozen A2 Charts find on layout 17 (evidence/client-read-cases.json).
const a2 = JSON.parse(readFileSync(join(env.repo, 'evidence/client-read-cases.json'), 'utf8')).cases.A2.Charts;
const find = { and: a2.find.criteria.map((c) => ({ occurrenceId: a2.occurrenceId, fieldId: c.fieldId, op: c.op, value: c.value })) };
const sortAsc = a2.sorts[0].keys.map((k) => ({ occurrenceId: a2.occurrenceId, fieldId: k.fieldId, direction: 'ascending' }));
const view = await a.request('POST', `${base}/views`, { body: { layoutId: a2.layoutId, find, sort: sortAsc, pageSize: 10 }, csrf: true });
report.check(S, `view on layout ${a2.layoutId} with the frozen find: 201, found count ${a2.expectedCount}`, view.status === 201 && view.json?.data?.foundCount === a2.expectedCount && view.json?.data?.ephemeral === true, { status: view.status, found: view.json?.data?.foundCount });
// The UI sequence (A2): clear the find while the District/Name sort stays active. Strict: 200, all 540 records, in the
// order derived independently from native rows (handoff reader, evals/lib/native-dump.ts): District stored text without
// digits sorts as empty (docs/client-compatibility.md section 7), then Name (ICU en), then record id.
const nativeRows = (() => {
  const reader = env.args['native-reader'] ?? '<upstream-reader>/engine/packages/fmp12/src/index.ts';
  const file = join(env.config.hostingRoot, env.config.databases.find((d) => d.name === 'Charts').file);
  const r = spawnSync(process.execPath, ['--no-warnings', join(env.repo, 'evals/lib/native-dump.ts'), reader, file, 'Congress=Name,District'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? JSON.parse(r.stdout).Congress : undefined;
})();
const coll = new Intl.Collator('en', { sensitivity: 'variant' });
const districtKey = (r) => { const t = (r.values.District?.[0] ?? '').trim(); return /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(t) ? Number(t) : null; };
for (const dir of ['ascending', 'descending']) {
  const sign = dir === 'ascending' ? 1 : -1;
  const sort = a2.sorts[0].keys.map((k) => ({ occurrenceId: a2.occurrenceId, fieldId: k.fieldId, direction: dir }));
  const v = await a.request('POST', `${base}/views`, { body: { layoutId: a2.layoutId, find, sort, pageSize: 100 }, csrf: true });
  const cleared = await a.request('PATCH', `${base}/views/${v.json?.data?.viewId}`, { body: { find: null }, csrf: true });
  // Every record of the cleared view, from offset 0, following cursors.
  const ids = [];
  let page = await a.request('GET', `${base}/views/${v.json?.data?.viewId}/records`);
  for (let i = 0; page.status === 200 && i < 20; i++) {
    ids.push(...(page.json?.data?.records ?? []).map((r) => r.recordId));
    const c = page.json?.data?.nextCursor;
    if (!c) break;
    page = await a.request('GET', `${base}/views/${v.json?.data?.viewId}/records?cursor=${encodeURIComponent(c)}`);
  }
  if (!nativeRows) report.notAssessed(S, `sorted clear (${dir}): independent native order`, 'native reader not available');
  else {
    const expected = [...nativeRows].sort((x, y) => {
      const p = districtKey(x), q = districtKey(y);
      let c = p === q ? 0 : p === null ? -1 : q === null ? 1 : p - q;
      if (!c) c = coll.compare(x.values.Name?.[0] ?? '', y.values.Name?.[0] ?? '');
      return c ? c * sign : x.id - y.id;
    }).map((x) => x.id);
    report.check(S, `A2 sorted clear (${dir}): 200 with all 540 records in the independent District/Name order`, v.status === 201 && cleared.status === 200 && cleared.json?.data?.foundCount === 540 && cleared.json?.data?.sort?.length === 2 && ids.length === 540 && JSON.stringify(ids) === JSON.stringify(expected), { status: cleared.status, found: cleared.json?.data?.foundCount, got: ids.length, firstIds: ids.slice(0, 5), expectedFirst: expected.slice(0, 5) });
  }
  // Separate, weaker transport check: whatever the outcome, it is explicit (never an empty success).
  report.check(S, `transport (${dir}): clearing the find yields an explicit result, never an empty success`, (cleared.status === 200 && cleared.json?.data?.foundCount > 0) || (cleared.status >= 400 && !!cleared.json?.error?.code), { status: cleared.status });
}
const unknownLayout = await a.request('POST', `${base}/views`, { body: { layoutId: 999999, sort: [] }, csrf: true });
report.check(S, 'view on an unknown layout: 404', unknownLayout.status === 404);
const badFind = await a.request('POST', `${base}/views`, { body: { layoutId: a2.layoutId, find: {}, sort: [] }, csrf: true });
report.check(S, 'view with a malformed find body: 400', badFind.status === 400);
const layoutDef = await a.request('GET', `${base}/layouts/${a2.layoutId}`);
report.check(S, 'render model carries no executable definitions', layoutDef.status === 200 && !hasDefinitions(layoutDef.json?.data));
const viewNoCsrf = await a.request('POST', `${base}/views`, { body: { layoutId: a2.layoutId, sort: [] } });
report.check(S, 'view creation without CSRF is refused (403)', viewNoCsrf.status === 403);
const viewXOrigin = await a.request('POST', `${base}/views`, { body: { layoutId: a2.layoutId, sort: [] }, headers: { Origin: 'https://evil.example' }, csrf: true });
report.check(S, 'view creation from another Origin is refused (403)', viewXOrigin.status === 403);
const assets = await a.request('GET', `${base}/assets/1`);
report.check(S, 'assets are an explicit unsupported capability (501)', assets.status === 501);
const unknown = await a.request('GET', `${base}/nonsense`);
report.check(S, 'unknown resource: 404 envelope', unknown.status === 404 && unknown.json?.apiVersion === '1');
const query = await a.request('GET', `${base}/catalog?x=1`);
report.check(S, 'unexpected query parameters are refused (400)', query.status === 400);
const badId = await a.request('GET', `${base}/layouts/abc`);
report.check(S, 'non-numeric native ids are refused (400)', badId.status === 400);

// The app shell: static, CSP, no data.
const app = await a.request('GET', '/app/', { cookie: false });
report.check(S, '/app/ serves the static shell with a strict CSP and no data', app.status === 200 && /default-src 'none'/.test(String(app.headers['content-security-policy'])) && !/Charts|Congress|db_/.test(app.text));
const appPost = await a.request('POST', '/app/', { body: {}, cookie: false });
report.check(S, 'the shell takes no writes (405)', appPost.status === 405);

// OData keeps its own contract.
const od = await a.request('GET', '/fmi/odata/v4/Charts/$metadata', { cookie: true });
report.check(S, 'a client session cookie does not authenticate OData (401)', od.status === 401);

await a.request('DELETE', '/api/client/v1/session', { csrf: true });
const after = env.hostedDigests();
for (const [name, d] of Object.entries(before)) report.check(S, `${name}: native digest unchanged`, after[name] === d);
env.finish(S);
