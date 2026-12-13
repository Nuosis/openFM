#!/usr/bin/env node
// C1a portals scenario (A3) against a RUNNING server over HTTPS.
//   node evals/client/portals.mjs --base https://127.0.0.1:7443 --ca runtime/tls/ca.pem --out fixtures/runs/<run-id>
// Expected rows: evidence/client-read-cases.json A3 (derived; parity NOT ASSESSED). Blockers B1 (no parent with zero
// children) and B2 (no same-table distinct occurrences in a portal) are reported NOT ASSESSED, never fabricated.
import { allPortalRows, data, finish, get, post, publicSessions, setup } from './lib.mjs';

const S = 'C1a-portals';
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function main() {
  const { out, report, client, cases } = setup();
  const { charts, flicks } = await publicSessions(client);
  if (charts.status !== 201) {
    report.notAssessed(S, 'portal checks', `Charts sign-in failed (${charts.status})`);
    return finish(report, out, 'portals');
  }
  const A3 = cases.cases.A3.Charts;
  const r = await post(charts, '/views', { layoutId: 45, pageSize: 4 });
  const view = data(r);
  report.check(S, 'Charts layout 45 view opens (89 customers)', r.status === 201 && view.foundCount === 89, { status: r.status });
  for (const p of A3.parents) {
    const got = await allPortalRows(charts, view.viewId, p.parentId, 23);
    const ids = got.rows.map((x) => x.recordId);
    const expectPages = p.childIds.length > 4 ? [4, 4, p.childIds.length - 8] : [p.childIds.length];
    report.check(S, `portal 23, parent ${p.parentId} (${p.customer}): rows ${p.childIds.join(',')} in creation order`, got.status === 200 && eq(ids, p.childIds) && got.total === p.childIds.length, { ids, total: got.total });
    if (p.childIds.length > 4) report.check(S, `portal 23, parent ${p.parentId}: continuation pages ${expectPages.join('/')}`, eq(got.pages, expectPages), { pages: got.pages });
  }
  // Rapid parent changes: concurrent reads for different parents each return only their own rows.
  const parents = A3.parents.map((p) => p.parentId);
  const results = await Promise.all(parents.map((id) => get(charts, `/views/${view.viewId}/records/${id}/portals/23`)));
  report.check(S, 'concurrent parent changes: each response names its parent and holds only that parent\'s rows', results.every((x, i) => x.status === 200 && data(x).parentRecordId === parents[i] && data(x).rows.every((row) => A3.parents[i].childIds.includes(row.recordId))), {});
  // Cursor binding: a cursor for parent 70 cannot be replayed on parent 1.
  const p70 = await get(charts, `/views/${view.viewId}/records/70/portals/23`);
  const replay = await get(charts, `/views/${view.viewId}/records/1/portals/23?cursor=${encodeURIComponent(data(p70).nextCursor)}`);
  report.check(S, 'a portal cursor is bound to its parent record (replay on another parent -> 400)', replay.status === 400, { status: replay.status });
  const outside = await get(charts, `/views/${view.viewId}/records/999999/portals/23`);
  report.check(S, 'portal of a record outside the view -> 404', outside.status === 404, { status: outside.status });
  const notPortal = await get(charts, `/views/${view.viewId}/records/1/portals/27`);
  report.check(S, 'object that is not a portal -> 404', notPortal.status === 404, { status: notPortal.status });
  // Narrowed found set: a parent filtered out of the view cannot be read through it.
  const nv = await post(charts, '/views', { layoutId: 45, find: { and: [{ occurrenceId: 135, fieldId: 1, op: 'equals', value: 'Alfreds Futterkiste' }] } });
  const filtered = await get(charts, `/views/${data(nv).viewId}/records/70/portals/23`);
  report.check(S, 'a parent outside the found set cannot be read through that view', data(nv)?.foundCount === 1 && filtered.status === 404, { status: filtered.status });

  if (flicks.status === 201) {
    const fv = await post(flicks, '/views', { layoutId: 115 });
    const rid = data(fv)?.records?.[0]?.recordId;
    const cur = await get(flicks, `/views/${data(fv).viewId}/records/${rid}/portals/215`);
    report.check(S, 'Flicks portal 215 (current-table portal) -> explicit 501', cur.status === 501, { status: cur.status });
  }
  report.notAssessed(S, 'A3 parent with no children', 'no public-file portal has a parent without related rows (CP0 blocker B1)');
  report.notAssessed(S, 'A3 same-table distinct occurrences in a portal', 'neither public portal uses them (CP0 blocker B2)');
  return finish(report, out, 'portals');
}

main().catch((e) => { console.error(e?.stack ?? String(e)); process.exitCode = 2; });
