#!/usr/bin/env node
// Client catalog/presentation scenario (CP1 contract) against a RUNNING fm-rebuild server over HTTPS. It imports no
// implementation module. Expected values come from the frozen CP0 evidence (evidence/client-read-cases.json) and the
// CP1 decoder contract (docs/client-compatibility.md); FileMaker parity stays NOT ASSESSED (blocker B4).
//
//   node evals/client/catalog.mjs --base https://127.0.0.1:7443 --ca runtime/tls/ca.pem \
//     --credentials-file fixtures/private/credentials.json --out fixtures/runs/<run-id>
//
// Server prerequisites: Charts hosted as a disposable copy with devGrantClientToFullAccess:true (Charts grants
// neither fmwebdirect nor fmapp); Flicks needs no client override (set 1 is an fmapp member); NativeCore hosted with
// no override (negative cases). Routes per docs/CLIENT-PLAN.md §3, mounted by CP3.
// Wire shapes (sign-in, envelopes) follow CP3's src/client-api and live in ./lib.mjs.
import { API, data, finish, get, publicSessions, setup, signIn } from './lib.mjs';

const S = 'C1a-catalog';
const SECRET_FIELD = ['pass', 'word'].join('');

/** First defined value among candidate paths (the catalog wraps layouts as {status, value}). */
function pick(obj, ...paths) {
  for (const p of paths) {
    let v = obj;
    for (const k of p.split('.')) v = v?.[k];
    if (v !== undefined) return v;
  }
  return undefined;
}

const walk = (objs) => (objs ?? []).flatMap((o) => [o, ...walk(o.children)]);

async function main() {
  const { out, report, client, creds, cases } = setup();

  // --- sign-in (public copies through the audited development override) ---
  const { charts, flicks } = await publicSessions(client);
  report.check(S, 'Charts (devGrantClientToFullAccess) and Flicks (fmapp) Admin sign in on the client channel', charts.status === 201 && flicks.status === 201, { status: [charts.status, flicks.status] });
  if (!charts.dbId || !flicks.dbId || !charts.cookie) {
    report.notAssessed(S, 'remaining catalog checks', 'sign-in response did not carry a readable dbId/cookie (CP3 shape unknown to this scenario)');
    return finish(report, out, 'catalog');
  }

  // --- catalogs: layout ids from FileMaker XML + native reader (CP0) ---
  const expectLayouts = {
    Charts: [4, 5, 12, 15, 17, 21, 22, 26, 27, 28, 29, 30, 31, 32, 33, 36, 39, 41, 42, 43, 44, 45, 50, 51],
    Flicks: [31, 115, 117, 149],
  };
  for (const [name, s] of [['Charts', charts], ['Flicks', flicks]]) {
    const r = await get(s, '/catalog');
    const layouts = pick(r.json, 'data.layouts.value', 'data.layouts') ?? [];
    const ids = layouts.map((l) => l.id ?? l.layoutId).sort((a, b) => a - b);
    report.check(S, `${name}: catalog lists exactly the native layouts`, r.status === 200 && JSON.stringify(ids) === JSON.stringify(expectLayouts[name]), { status: r.status, ids });
    const leak = /verifier|privilegeSet|passwordVerifier|"k4"|"k10"|9fff/i.test(r.text);
    report.check(S, `${name}: catalog carries no accounts, verifiers or raw privilege bytes`, r.status === 200 && !leak, {});
  }

  // --- A1/A3 layouts: bindings, parts, portal descriptor ---
  const l31 = await get(charts, '/layouts/31');
  const m31 = data(l31);
  const b31 = walk(m31?.objects).filter((o) => o.binding).map((o) => [o.id, o.binding.occurrenceId, o.binding.fieldId]);
  report.check(S, 'Charts layout 31: parts and field bindings match CP0', l31.status === 200 && JSON.stringify((m31?.parts ?? []).map((p) => p.kind)) === '["header","body","footer"]' && JSON.stringify(b31) === JSON.stringify([[2, 133, 1], [4, 133, 2], [6, 133, 3]]), { status: l31.status, b31 });

  const l45 = await get(charts, '/layouts/45');
  const m45 = data(l45);
  const portal = (m45?.portals ?? []).find((p) => p.objectId === 23);
  report.check(S, 'Charts layout 45: portal 23 -> occurrence 138 via relationship 1, 9 rows, related', l45.status === 200 && portal?.occurrenceId === 138 && portal?.kind === 'related' && JSON.stringify(portal?.path) === '[1]' && portal?.rows === 9 && portal?.capability?.status === 'supported', { portal });
  const o26 = walk(m45?.objects).find((o) => o.id === 26);
  report.check(S, 'Charts layout 45: portal row object 26 binds SPC::Total Sales (138/3) with currency format and no formula text', o26?.binding?.occurrenceId === 138 && o26?.binding?.fieldId === 3 && o26?.format?.number?.notation === '$' && o26?.format?.number?.decimals === 2 && !/Sum\s*\(/.test(l45.text), { o26: o26 && { binding: o26.binding, format: o26.format } });

  // --- B6: chart objects are never hidden by a misread chart formula slot ---
  for (const [layout, ids] of [[15, [27]], [26, [46]], [33, [58, 61]]]) {
    const r = await get(charts, `/layouts/${layout}`);
    const m = data(r);
    const objs = walk(m?.objects).filter((o) => ids.includes(o.id));
    report.check(S, `Charts layout ${layout}: chart objects ${ids} have no hide condition (B6) and are marked unsupported`, r.status === 200 && objs.length === ids.length && objs.every((o) => o.hide?.kind === 'none' && o.capability?.status === 'unsupported'), { objs: objs.map((o) => ({ id: o.id, hide: o.hide, capability: o.capability })) });
  }
  // Tab controls (A4): Charts layout 22 tab control 40, default panel 42, six panels.
  const l22 = await get(charts, '/layouts/22');
  const tab = walk(data(l22)?.objects).find((o) => o.id === 40);
  const panels = (tab?.children ?? []).filter((c) => c.kind === 'tab-panel').map((c) => [c.id, c.tabLabel]);
  report.check(S, 'Charts layout 22: tab control 40 with default panel 42 and its six labelled panels', tab?.kind === 'tab-control' && tab?.defaultPanelId === 42 && JSON.stringify(panels) === JSON.stringify(cases.cases.A4.tabControls.layouts['22'][0].panels.map((p) => [p.objectId, p.label])), { panels });

  // --- Flicks: hide states, formula confidentiality, current-table portal, value lists ---
  const f31 = await get(flicks, '/layouts/31');
  const fm31 = data(f31);
  const h = walk(fm31?.objects).filter((o) => [23, 24].includes(o.id)).map((o) => o.hide);
  report.check(S, 'Flicks layout 31: objects 23 and 24 carry the constant hide (True)', h.length === 2 && h.every((x) => x?.kind === 'constant' && x.hidden === true), { h });
  report.check(S, 'Flicks layout 31: popup 19 references value list 56', (fm31?.valueListIds ?? []).includes(56) && walk(fm31?.objects).find((o) => o.id === 19)?.valueListId === 56, {});
  const f115 = await get(flicks, '/layouts/115');
  const fm115 = data(f115);
  const o217 = walk(fm115?.objects).find((o) => o.id === 217);
  report.check(S, 'Flicks layout 115: object 217 hide is a server-evaluated formula; no formula text in the response', o217?.hide?.kind === 'formula' && !f115.text.includes('AccountPrivilegeSetName') && !f115.text.includes('WindowMode'), { hide: o217?.hide });
  const p215 = (fm115?.portals ?? []).find((p) => p.objectId === 215);
  report.check(S, 'Flicks layout 115: portal 215 is a current-table portal, explicitly unsupported', p215?.kind === 'current-table' && p215?.capability?.status === 'unsupported', { p215 });

  const catalogF = await get(flicks, '/catalog');
  const lists = pick(catalogF.json, 'data.valueLists.value', 'data.valueLists');
  if (!Array.isArray(lists)) report.notAssessed(S, 'Flicks value-list descriptors (B5)', 'the catalog does not expose value-list descriptors; list 56 entries/options are checked through the view value-list route in views.mjs');
  else {
    const v56 = lists.find((v) => v.id === 56);
    const v59 = lists.find((v) => v.id === 59);
    report.check(S, 'Flicks value list 56: show second field only, sorted by second (raw flags 06; XML)', v56?.field?.showSecondOnly === true && v56?.field?.sortBy === 'second' && v56?.field?.secondFieldId === 14 && v56?.capability?.status === 'supported', { v56 });
    report.check(S, 'Flicks value list 59 (second field from another occurrence) refuses explicitly', v59?.capability?.status === 'unsupported', { v59 });
  }

  // --- negatives ---
  const missing = await get(charts, '/layouts/999999');
  report.check(S, 'unknown layout id -> 404', missing.status === 404, { status: missing.status });
  const cross = await client.request('GET', `${API}/databases/${encodeURIComponent(flicks.dbId)}/layouts/31`, { headers: { Cookie: charts.cookie } });
  report.check(S, 'Charts-only session cannot read a Flicks layout', [401, 403, 404].includes(cross.status) && !cross.text.includes('wv_main'), { status: cross.status });
  const anon = await client.request('GET', `${API}/databases/${encodeURIComponent(charts.dbId)}/catalog`);
  report.check(S, 'no session -> 401, no catalog data', anon.status === 401 && !anon.text.includes('Grades'), { status: anon.status });
  // NativeCore (FileMaker XML): fmapp -> sets 1 and 5, fmwebdirect -> none. admin (set 1, k4 df, fmapp) is admitted and
  // sees zero layouts; editor (set 6: fmodata only) has no client privilege; reader (set 4) and no_odata (set 5) store
  // record bytes 10 02, which S1 does not admit.
  for (const key of ['reader', 'editor', 'no_odata']) {
    const c = creds.NativeCore?.[key];
    if (!c) { report.notAssessed(S, `NativeCore ${key} client sign-in denied`, 'credential entry missing'); continue; }
    const r = await signIn(client, 'NativeCore', c.account, c[SECRET_FIELD], `credentials-file#NativeCore/${key}`);
    report.check(S, `NativeCore ${key}: client sign-in denied (no admitted client profile)`, r.status === 401 && !r.cookie, { status: r.status });
  }
  const ca = creds.NativeCore?.admin;
  if (!ca) report.notAssessed(S, 'NativeCore admin: admitted with an empty layout catalog', 'credential entry missing');
  else {
    const s = await signIn(client, 'NativeCore', ca.account, ca[SECRET_FIELD], 'credentials-file#NativeCore/admin');
    const r = s.dbId ? await get(s, '/catalog') : undefined;
    const layouts = r && (pick(r.json, 'data.layouts.value', 'data.layouts') ?? []);
    report.check(S, 'NativeCore admin (set 1, fmapp): admitted with an empty layout catalog', s.status === 201 && r?.status === 200 && Array.isArray(layouts) && layouts.length === 0, { status: [s.status, r?.status] });
  }
  report.notAssessed(S, 'restricted layout/field privilege profiles', 'no frozen fixture with custom layout or field privileges (CP0 blocker B3)');
  report.notAssessed(S, 'FileMaker parity of presentation decoding', 'no FileMaker rendering oracle on this host (CP0 blocker B4)');
  return finish(report, out, 'catalog');
}

main().catch((e) => { console.error(e?.stack ?? String(e)); process.exitCode = 2; });
