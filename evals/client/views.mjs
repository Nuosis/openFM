#!/usr/bin/env node
// C1a views scenario (A1, A2, A4 value lists, A6 view ephemerality) against a RUNNING server over HTTPS.
//   node evals/client/views.mjs --base https://127.0.0.1:7443 --ca runtime/tls/ca.pem --out fixtures/runs/<run-id>
// Expected values: evidence/client-read-cases.json (CP0; native-reader/derived, FileMaker parity NOT ASSESSED, B4).
import { allRecordIds, data, finish, get, nativeDump, patch, post, publicSessions, setup } from './lib.mjs';

const S = 'C1a-views';
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const dir = (d) => (d === 'asc' ? 'ascending' : 'descending');

async function main() {
  const { out, report, client, cases } = setup();
  const { charts, flicks } = await publicSessions(client);
  if (charts.status !== 201 || flicks.status !== 201) {
    report.notAssessed(S, 'all view checks', `sign-in failed (${charts.status}/${flicks.status})`);
    return finish(report, out, 'views');
  }
  const A = cases.cases;

  // A1 Charts layout 31: first records, labels/bindings via values, count, next/previous paging.
  let r = await post(charts, '/views', { layoutId: 31, pageSize: 2 });
  let v = data(r);
  const first = v?.records?.map((x) => [x.recordId, x.cells['2']?.value, x.cells['4']?.display, x.cells['6']?.display]);
  report.check(S, 'A1 Charts layout 31: records 1,2 in browse order with stored values (as entered)', r.status === 201 && eq(first, [[1, 'Derick, Craig', '.1', '.5'], [2, 'Pilkington, Rosella', '.1', '.5']]) && v.foundCount === 67 && v.currentRecordId === 1, { first, foundCount: v?.foundCount });
  const next = await get(charts, `/views/${v.viewId}/records?cursor=${encodeURIComponent(v.nextCursor)}`);
  const back = data(next)?.previousCursor && await get(charts, `/views/${v.viewId}/records?cursor=${encodeURIComponent(data(next).previousCursor)}`);
  report.check(S, 'A1 Charts: next page starts at record 3; previous returns to 1', data(next)?.records?.[0]?.recordId === 3 && data(back)?.records?.[0]?.recordId === 1, {});
  const cur = await patch(charts, `/views/${v.viewId}`, { currentRecordId: 2 });
  report.check(S, 'A1 Charts: current record moves to 2 with a new revision', cur.status === 200 && data(cur).currentRecordId === 2 && data(cur).revision === 2, { status: cur.status });
  const stale = await get(charts, `/views/${v.viewId}/records?cursor=${encodeURIComponent(v.nextCursor)}`);
  report.check(S, 'A1 Charts: a cursor from the previous revision is refused (410)', stale.status === 410, { status: stale.status });

  // A1 Flicks layout 117 (exact values, CP0 correction C1).
  r = await post(flicks, '/views', { layoutId: 117, pageSize: 2 });
  v = data(r);
  const fr = cases.cases.A1.Flicks.records;
  const objByName = { ID: '2', 'movie.TITLE~display::title': '29', 'SOLUTION__all::name': '50', const_alternative_gt: '24', const_original_gt: '26', const_display_gt: '28', year: '40', title_year: '48', title_year_display: '89' };
  const okFlicks = fr.every((exp, i) => v?.records?.[i]?.recordId === exp.recordId && Object.entries(exp.values).every(([k, val]) => !objByName[k] || v.records[i].cells[objByName[k]]?.value === val));
  report.check(S, 'A1 Flicks layout 117: records 661, 662 with related title, cartesian SOLUTION name and saved globals', r.status === 201 && okFlicks && v.foundCount === 100, { got: v?.records?.map((x) => ({ id: x.recordId, cells: Object.fromEntries(Object.values(objByName).map((o) => [o, x.cells[o]?.value])) })) });

  // A2 Charts multi-field find + two-key sorts both directions + paging; no-match clears.
  const CA = A.A2.Charts;
  const find = { and: CA.find.criteria.map((c) => ({ occurrenceId: 132, fieldId: c.fieldId, op: 'equals', value: c.value })) };
  for (const s of CA.sorts) {
    r = await post(charts, '/views', { layoutId: 17, find, sort: s.keys.map((k) => ({ occurrenceId: 132, fieldId: k.fieldId, direction: dir(k.dir) })), pageSize: 10 });
    const ids = r.status === 201 ? await allRecordIds(charts, data(r)) : [];
    report.check(S, `A2 Charts: California/D/House sorted ${s.keys.map((k) => `${k.field} ${k.dir}`).join(', ')} -> ${CA.expectedCount} ids in frozen order`, r.status === 201 && data(r).foundCount === CA.expectedCount && eq(ids, s.expectedIds), { ids });
  }
  const viewId = data(r).viewId;

  // The UI transition (C1a-fix1): clear the find while the two-key sort stays active, both directions. Expected order
  // comes from independent native rows: District values that are stored text without digits ("AL", "*", ...) sort
  // as empty (docs/client-compatibility.md §7, inferred), then Name (ICU en), then record id.
  const congress = nativeDump(out, 'Charts.fmp12', ['Congress=Name,District'])['Congress'];
  const coll = new Intl.Collator('en', { sensitivity: 'variant' });
  const districtKey = (r) => { const t = (r.values.District?.[0] ?? '').trim(); return /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(t) ? Number(t) : null; };
  for (const d of ['ascending', 'descending']) {
    const sign = d === 'ascending' ? 1 : -1;
    const expected = [...congress].sort((a, b) => {
      const x = districtKey(a), y = districtKey(b);
      let c = x === y ? 0 : x === null ? -1 : y === null ? 1 : x - y;
      if (!c) c = coll.compare(a.values.Name?.[0] ?? '', b.values.Name?.[0] ?? '');
      return c ? c * sign : a.id - b.id;
    }).map((x) => x.id);
    const o = await post(charts, '/views', { layoutId: 17, find, sort: [{ occurrenceId: 132, fieldId: 14, direction: d }, { occurrenceId: 132, fieldId: 1, direction: d }], pageSize: 50 });
    const cleared = o.status === 201 ? await patch(charts, `/views/${data(o).viewId}`, { find: null }) : o;
    const ids = cleared.status === 200 ? await allRecordIds(charts, data(cleared)) : [];
    report.check(S, `A2 Charts: clear find while District/Name ${d} sort stays active -> all 540 in sorted order, current = first`, cleared.status === 200 && data(cleared).foundCount === 540 && data(cleared).sort.length === 2 && data(cleared).currentRecordId === expected[0] && eq(ids, expected), { status: cleared.status, foundCount: data(cleared)?.foundCount, firstIds: ids.slice(0, 5), expectedFirst: expected.slice(0, 5) });
    const page8 = await patch(charts, `/views/${data(o).viewId}`, { currentRecordId: 8 });
    const c8 = data(page8)?.records?.find((x) => x.recordId === 8)?.cells?.['28'];
    report.check(S, `A2 Charts (${d}): record 8 District shows its stored text "AL" with a capability notice, no invented number`, c8?.status === 'value' && c8.type === 'stored-text' && c8.display === 'AL' && c8.notice === 'number-field-holds-text', { c8 });
  }
  r = await patch(charts, `/views/${viewId}`, { find: { and: [{ occurrenceId: 132, fieldId: 2, op: 'equals', value: 'Atlantis' }] } });
  report.check(S, 'A2 Charts: no-match find gives 0 records, no current record', r.status === 200 && data(r).foundCount === 0 && data(r).records.length === 0 && data(r).currentRecordId === null, { status: r.status });
  r = await patch(charts, `/views/${viewId}`, { find: null, sort: [] });
  report.check(S, 'A2 Charts: clearing find restores all 540 records', r.status === 200 && data(r).foundCount === 540, { foundCount: data(r)?.foundCount });

  // A2 Flicks related find and related sort.
  const FA = A.A2.Flicks;
  for (const op of ['contains', 'word-starts']) {
    r = await post(flicks, '/views', { layoutId: 117, find: { and: [{ occurrenceId: 393, fieldId: 13, op, value: 'Gray' }, { occurrenceId: 391, fieldId: 24, op: '=', value: '2016' }] } });
    report.check(S, `A2 Flicks: related title ${op} "Gray" AND year 2016 -> [661]`, r.status === 201 && eq(data(r).records.map((x) => x.recordId), FA.expectedIds), { ids: data(r)?.records?.map((x) => x.recordId) });
  }
  for (const s of FA.sorts) {
    const d = dir(s.keys[0].dir);
    r = await post(flicks, '/views', { layoutId: 117, sort: [{ occurrenceId: 393, fieldId: 13, direction: d }, { occurrenceId: 391, fieldId: 24, direction: d }], pageSize: 25 });
    const ids = r.status === 201 ? await allRecordIds(flicks, data(r)) : [];
    report.check(S, `A2 Flicks: related title + year sort ${d}, all 100 ids in frozen order`, eq(ids, s.expectedIds), { ids });
  }
  r = await post(flicks, '/views', { layoutId: 117, find: { and: [{ occurrenceId: 391, fieldId: 24, op: '=', value: '1800' }] } });
  report.check(S, 'A2 Flicks: no-match year 1800 -> 0', r.status === 201 && data(r).foundCount === 0, {});
  r = await post(flicks, '/views', { layoutId: 117, find: { and: [{ occurrenceId: 391, fieldId: 24, op: 'regex', value: 'x' }] } });
  report.check(S, 'unsupported find operator -> 501, not an empty result', r.status === 501, { status: r.status });

  // A4 value lists in view context.
  r = await post(flicks, '/views', { layoutId: 31 });
  const v31 = data(r);
  const vl = await get(flicks, `/views/${v31.viewId}/value-lists/56`);
  const exp56 = A.A4.valueLists['Flicks:56 genre_ids'].expectedPairsInOrder.map((x) => [x.value, x.display]);
  report.check(S, 'A4 Flicks value list 56: GENRE ID values shown by name, sorted by name (B5 flags 06)', vl.status === 200 && data(vl).showSecondOnly === true && data(vl).sortBy === 'second' && eq(data(vl).entries.map((e) => [e.value, e.display]), exp56), { entries: data(vl)?.entries });
  const g = v31.records[0].cells['19'];
  report.check(S, 'A4 Flicks layout 31: global popup shows the saved global value', g?.value === 'GENRE-303185A0-4C08-48BC-95D3-932558B1DF5A', { g });
  report.check(S, 'A4 Flicks layout 31: objects 23, 24 hidden (constant True), payload suppressed', v31.records[0].hidden.includes(23) && v31.records[0].hidden.includes(24) && v31.records[0].cells['23']?.status === 'hidden', {});
  r = await post(flicks, '/views', { layoutId: 115 });
  const vl67 = await get(flicks, `/views/${data(r).viewId}/value-lists/67`);
  report.check(S, 'A4 Flicks value list 67: custom values with three separators', vl67.status === 200 && data(vl67).entries.length === 18 && data(vl67).entries.filter((e) => e.separator).length === 3, {});
  const notOn = await get(flicks, `/views/${data(r).viewId}/value-lists/56`);
  report.check(S, 'a value list not used on the view layout -> 404 (no distinct-value probing)', notOn.status === 404, { status: notOn.status });

  // A6: views are ephemeral and record writes are refused.
  const w = await post(charts, '/records', { x: 1 });
  report.check(S, 'A6: record write routes refused', [404, 405].includes(w.status), { status: w.status });
  report.notAssessed(S, 'FileMaker parity of find/sort/collation', 'no FileMaker oracle on this host (CP0 B4)');
  return finish(report, out, 'views');
}

main().catch((e) => { console.error(e?.stack ?? String(e)); process.exitCode = 2; });
