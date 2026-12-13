#!/usr/bin/env node
// C1b B-COND backend scenario (B3) against a RUNNING server over HTTPS.
//   node evals/client/conditional-format.mjs --base https://127.0.0.1:7443 --ca runtime/tls/ca.pem --out fixtures/runs/<run-id>
// Public anchors: Flicks 31/23, 31/24 (hide True) and 115/217 (conditional `Get ( WindowMode ) ≠ 4` + privilege-name
// hide). Visible conditional rendering stays NOT ASSESSED without a visible-rule fixture (blocker C1B-0-2).
import { data, finish, get, patch, post, publicSessions, setup } from './lib.mjs';

const S = 'C1b-conditional';
const FORMULA = /WindowMode|AccountPrivilegeSetName|Get \(|≠/;

async function main() {
  const { out, report, client } = setup();
  const { flicks } = await publicSessions(client);
  if (flicks.status !== 201) { report.notAssessed(S, 'all checks', `Flicks sign-in failed (${flicks.status})`); return finish(report, out, 'conditional-format'); }

  // Hide before serialization: 31/23 and 31/24 are hidden on every record, with no payload and no style.
  const r = await post(flicks, '/views', { layoutId: 31, pageSize: 2 });
  const v = data(r);
  for (const rec of v?.records ?? []) {
    const p = Object.fromEntries((rec.presentation ?? []).map((x) => [x.objectId, x]));
    report.check(S, `Flicks 31 record ${rec.recordId}: objects 23 and 24 hidden, bound to occurrence ${rec.occurrenceId}, no style or payload`,
      rec.occurrenceId === 391 && p[23]?.visibility === 'hidden' && p[24]?.visibility === 'hidden' && !p[23]?.style && !p[24]?.style && rec.cells['23']?.status === 'hidden' && rec.hidden.includes(23) && rec.hidden.includes(24), { presentation: rec.presentation });
  }
  report.check(S, 'Flicks 31: view response carries no formula text', r.status === 201 && !FORMULA.test(r.text), {});
  // Presentation belongs to a view revision: after a PATCH the old revision's cursor is refused, never re-styled.
  if (v?.nextCursor) {
    const p2 = await patch(flicks, `/views/${v.viewId}`, { pageSize: 1 });
    const stale = await get(flicks, `/views/${v.viewId}/records?cursor=${encodeURIComponent(v.nextCursor)}`);
    report.check(S, 'presentation is bound to the view revision: an old-revision cursor answers 410 after a change', p2.status === 200 && stale.status === 410, { status: [p2.status, stale.status] });
  }

  // 115/217 sits in portal 215, a current-table portal (unsupported since CP1): its rows, and so 217's rule and hide,
  // are not reachable through the API. The render model must still carry no formula source.
  const l115 = await get(flicks, '/layouts/115');
  report.check(S, 'Flicks layout 115 render model carries no hide/conditional formula text', l115.status === 200 && !FORMULA.test(l115.text), {});
  const fv = await post(flicks, '/views', { layoutId: 115 });
  const rid = data(fv)?.records?.[0]?.recordId;
  const portal = await get(flicks, `/views/${data(fv)?.viewId}/records/${rid}/portals/215`);
  report.check(S, 'Flicks 115/217 is inside current-table portal 215, which answers an explicit 501 (no rows, no rule evaluation)', portal.status === 501, { status: portal.status });
  report.notAssessed(S, 'B-COND visible conditional formatting (true/false records, transitions, ordered conflicting rules, Self/repetition, portal rows)', 'no visible conditional rule in the public files: the only rule (115/217) is in an unsupported current-table portal (blocker C1B-0-2); needs a generated visible-rule fixture');
  report.notAssessed(S, 'FileMaker precedence for conflicting true rules', 'declared contract (earlier rule wins) is not observed in FileMaker (C1B-0-2)');
  return finish(report, out, 'conditional-format');
}

main().catch((e) => { console.error(e?.stack ?? String(e)); process.exitCode = 2; });
