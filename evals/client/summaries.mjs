#!/usr/bin/env node
// C1b B2 scenario B-SUM: summary fields over the COMPLETE found set of a running server (real HTTPS), compared with
// values derived independently from native stored text (evals/lib/native-dump.ts, handoff engine reader; never this
// repo's src/ or vendor/). Root summaries only (docs/C1B-PLAN.md §3 B2).
//   node evals/client/summaries.mjs --base https://127.0.0.1:7443 --ca runtime/tls/ca.pem --out fixtures/runs/<run-id>
// Expected-value rules (the model stated in src/calc/summary.ts; FileMaker parity NOT ASSESSED, no native summary
// observation exists):
// - count = number of non-empty values; total = exact decimal sum; average = exact quotient when it terminates;
// - a found set holding stored text in the summarized number field (Congress " *", "AL") expects the explicit refusal
//   `undecodable-stored-text`, a nonterminating average expects `summary-average-not-terminating`;
// - every record of the found set, on every page, shows the same value; sort and paging never change it.
// Summary definitions (owner field, mode, summarized field) come from the frozen B0 sites
// (evidence/client-function-coverage.json), not from the server.
import { readFileSync, writeFileSync } from 'node:fs';
import { data, decimalSum, finish, get, nativeDump, patch, post, publicSessions, setup } from './lib.mjs';

const S = 'B-SUM';
const PAGE = 50;

/** Exact decimal average, or undefined when the quotient does not terminate. */
function exactAverage(values) {
  if (!values.length) return null;
  const sum = decimalSum(values);
  const neg = sum.startsWith('-');
  const [i, f = ''] = sum.replace('-', '').split('.');
  let num = BigInt(i + f), den = BigInt(values.length), scale = f.length;
  const gcd = (a, b) => (b === 0n ? a : gcd(b, a % b));
  const g = gcd(num, den);
  if (g > 1n) { num /= g; den /= g; }
  let rest = den;
  while (rest % 2n === 0n) rest /= 2n;
  while (rest % 5n === 0n) rest /= 5n;
  if (rest !== 1n) return undefined;
  while (num % den !== 0n) { num *= 10n; scale++; }
  let t = (num / den).toString().padStart(scale + 1, '0');
  if (scale) t = (t.slice(0, -scale) + '.' + t.slice(-scale)).replace(/0+$/, '').replace(/\.$/, '');
  if (t.startsWith('.')) t = '0' + t;
  return (neg && t !== '0' ? '-' : '') + t;
}

const DECIMAL = /^\s*-?(\d+\.?\d*|\.\d+)\s*$/;
const clean = (s) => { const t = s.trim(); const neg = t.startsWith('-'); let b = t.replace('-', ''); if (b.startsWith('.')) b = '0' + b; b = b.replace(/^0+(?=\d)/, ''); if (b.includes('.')) b = b.replace(/0+$/, '').replace(/\.$/, ''); return (neg && b !== '0' ? '-' : '') + b; };

/** Expected cell for a summary over the given native rows: {value} or {reason}. */
function expected(def, rows, numeric) {
  const vals = rows.map((r) => r.values[def.field]?.[0] ?? '').filter((x) => x !== '');
  if (def.type === 'count') return numeric && vals.some((v) => !DECIMAL.test(v)) ? { reason: 'undecodable-stored-text' } : { value: String(vals.length) };
  if (vals.some((v) => !DECIMAL.test(v))) return { reason: 'undecodable-stored-text' };
  const nums = vals.map(clean);
  if (def.type === 'total') return { value: nums.length ? decimalSum(nums) : '0' };
  if (def.type === 'average') { const a = exactAverage(nums); return a === undefined ? { reason: 'summary-average-not-terminating' } : { value: a }; }
  throw new Error(`mode ${def.type} not in this scenario`);
}

const same = (c, want) => (want.reason ? c?.status === 'unsupported' && c.reason === want.reason : c?.status === 'value' && c.value === want.value);

/** Every page of a view: [{recordId, cells}] in found-set order, plus per-page sizes. */
async function allPages(s, first) {
  const recs = [...first.records];
  const pages = [first.records.length];
  let cur = first.nextCursor;
  while (cur) {
    const r = await get(s, `/views/${encodeURIComponent(first.viewId)}/records?cursor=${encodeURIComponent(cur)}`);
    if (r.status !== 200) return { status: r.status, recs, pages };
    recs.push(...data(r).records);
    pages.push(data(r).records.length);
    cur = data(r).nextCursor;
  }
  return { status: 200, recs, pages };
}

async function main() {
  const { out, report, client, cases } = setup();
  const b0 = JSON.parse(readFileSync('evidence/client-function-coverage.json', 'utf8'));
  const c1b = JSON.parse(readFileSync('evidence/client-c1b-cases.json', 'utf8'));
  const heldOut = c1b.heldOutRecords.tables.Charts;
  const defs = new Map(b0.sites.filter((x) => x.file === 'Charts' && x.role === 'summary').map((x) => [`${x.owner.tableId}/${x.owner.fieldId}`, { ...x.summary, name: x.fieldName }]));
  void cases;
  const { charts } = await publicSessions(client);
  if (charts.status !== 201) {
    report.notAssessed(S, 'all checks', `Charts sign-in failed (${charts.status})`);
    return finish(report, out, 'summaries');
  }
  const n = nativeDump(out, 'Charts.fmp12', [
    'Congress=Name,State,Party,Chamber,Conservative_Composite,Liberal_Composite,Liberal_Economic,Conservative_Economic,Conservative_Social,Liberal_Social,Conservative_Foreign,Liberal_Foreign',
    'NW Line Items=Customer,Extended Price', 'US Coasters=LocationState',
  ]);

  // Layout 17 Congress: object id -> summary field (B0 layout bindings, frozen inventory).
  const congress = [[32, '132/17'], [34, '132/18'], [38, '132/20'], [40, '132/21'], [42, '132/22'], [44, '132/23'], [46, '132/24'], [48, '132/25'], [54, '132/30']];
  const numericField = new Set(['Conservative_Composite', 'Liberal_Composite', 'Liberal_Economic', 'Conservative_Economic', 'Conservative_Social', 'Liberal_Social', 'Conservative_Foreign', 'Liberal_Foreign']);

  /** Check every summary object over a view (all pages) against rows; returns per-object mismatch lists. */
  const checkView = async (label, s, layoutId, objects, tableKey, rows, extra) => {
    const r = await post(s, '/views', { layoutId, pageSize: PAGE, ...extra });
    if (r.status !== 201) { report.check(S, `${label}: view opens`, false, { status: r.status, error: r.json?.error }); return undefined; }
    const v = data(r);
    const pages = await allPages(s, v);
    const ids = pages.recs.map((x) => x.recordId);
    const wantIds = rows.map((x) => x.id);
    const results = [];
    for (const [oid, key] of objects) {
      const def = defs.get(key);
      const want = expected(def, rows, numericField.has(def.field) || def.field === 'Extended Price');
      const bad = pages.recs.filter((x) => !same(x.cells[String(oid)], want)).map((x) => ({ id: x.recordId, got: x.cells[String(oid)] }));
      const held = (heldOut[tableKey]?.heldOut ?? []).filter((id) => ids.includes(id));
      report.check(S, `${label}: ${def.name} (${def.type} of ${def.field}) on all ${ids.length} records / ${pages.pages.length} pages = ${want.value ?? want.reason}`,
        pages.status === 200 && bad.length === 0 && ids.length === rows.length && v.foundCount === rows.length,
        { expected: want, foundCount: v.foundCount, pages: pages.pages, heldOutRecordsChecked: held, mismatchCount: bad.length, mismatches: bad.slice(0, 5) });
      results.push({ siteId: `Charts:summary:${key}`, context: label, expected: want, records: ids.length, mismatches: bad.length });
    }
    report.check(S, `${label}: found set is exactly the independently derived record set`, JSON.stringify([...ids].sort((a, b) => a - b)) === JSON.stringify([...wantIds].sort((a, b) => a - b)), { found: ids.length, expected: wantIds.length });
    return { view: v, ids, results };
  };

  const ledger = [];
  const CG = n['Congress'];
  // 1. Whole table (540 records > page size 50).
  let res = await checkView('Congress full set', charts, 17, congress, '132', CG, {});
  ledger.push(...(res?.results ?? []));
  // 2. find -> sort -> page -> clear find on one view (revisions), recomputed for each found set.
  const find = { and: [{ occurrenceId: 132, fieldId: 2, op: 'equals', value: 'California' }] };
  const ca = CG.filter((r) => (r.values.State?.[0] ?? '').toLowerCase() === 'california');
  res = await checkView('Congress State = California', charts, 17, congress, '132', ca, { find });
  ledger.push(...(res?.results ?? []));
  if (res) {
    const sorted = await patch(charts, `/views/${encodeURIComponent(res.view.viewId)}`, { sort: [{ occurrenceId: 132, fieldId: 1, direction: 'descending' }] });
    const sv = data(sorted);
    const sp = sorted.status === 200 ? await allPages(charts, sv) : { recs: [], pages: [] };
    const want54 = expected(defs.get('132/30'), ca, false);
    const want32 = expected(defs.get('132/17'), ca, true);
    report.check(S, 'Congress California after sort (Name descending): same found set, same summaries on every page',
      sorted.status === 200 && sp.recs.length === ca.length && sp.recs.every((x) => same(x.cells['54'], want54) && same(x.cells['32'], want32)),
      { status: sorted.status, pages: sp.pages, want54, want32 });
    const cleared = await patch(charts, `/views/${encodeURIComponent(res.view.viewId)}`, { find: null });
    const cv = data(cleared);
    const cp = cleared.status === 200 ? await allPages(charts, cv) : { recs: [], pages: [] };
    const full54 = expected(defs.get('132/30'), CG, false);
    report.check(S, 'Congress after clearing the find (sort kept): summaries return to the full-set values on every page',
      cleared.status === 200 && cv.foundCount === CG.length && cp.recs.length === CG.length && cp.recs.every((x) => same(x.cells['54'], full54)),
      { status: cleared.status, foundCount: cv?.foundCount, full54, pages: cp.pages.length });
  }
  // 3. A found set with a terminating average and no stored text (the evaluator's value branch).
  const byState = new Map();
  for (const r of CG) byState.set(r.values.State?.[0] ?? '', [...(byState.get(r.values.State?.[0] ?? '') ?? []), r]);
  const term = [...byState.entries()].find(([st, rows]) => st && rows.length > 1 && 'value' in expected(defs.get('132/17'), rows, true));
  if (term) {
    res = await checkView(`Congress State = ${term[0]} (terminating Comp_C_Average)`, charts, 17, congress, '132', term[1], { find: { and: [{ occurrenceId: 132, fieldId: 2, op: 'equals', value: term[0] }] } });
    ledger.push(...(res?.results ?? []));
  } else report.notAssessed(S, 'Congress terminating average', 'no single-state found set has a terminating Comp_C_Average in the native data');

  // 4. NW Line Items total (2156 records): full set, one customer, and a no-match find.
  const LI = n['NW Line Items'];
  res = await checkView('NW Line Items full set', charts, 42, [[54, '136/27']], '136', LI, {});
  ledger.push(...(res?.results ?? []));
  const cust = 'Ernst Handel';
  res = await checkView(`NW Line Items Customer = ${cust}`, charts, 42, [[54, '136/27']], '136', LI.filter((r) => (r.values.Customer?.[0] ?? '').toLowerCase() === cust.toLowerCase()), { find: { and: [{ occurrenceId: 136, fieldId: 7, op: 'equals', value: cust }] } });
  ledger.push(...(res?.results ?? []));
  const none = await post(charts, '/views', { layoutId: 42, pageSize: PAGE, find: { and: [{ occurrenceId: 136, fieldId: 7, op: 'equals', value: 'no such customer zz' }] } });
  report.check(S, 'NW Line Items no-match find: empty found set, no records and therefore no summary value is fabricated',
    none.status === 201 && data(none)?.foundCount === 0 && data(none)?.records?.length === 0, { status: none.status, foundCount: data(none)?.foundCount });

  // 5. US Coasters LocationState Count (count of a text field, 250 records).
  res = await checkView('US Coasters full set', charts, 32, [[22, '134/11']], '134', n['US Coasters'], {});
  ledger.push(...(res?.results ?? []));

  // 6. Page invariance on a single page request: page 1 and the last page agree (same view revision).
  const pv = await post(charts, '/views', { layoutId: 42, pageSize: 7 });
  if (pv.status === 201) {
    const p = await allPages(charts, data(pv));
    const vals = new Set(p.recs.map((x) => JSON.stringify(x.cells['54'])));
    report.check(S, 'NW Line Items total with page size 7: one identical value across all pages', vals.size === 1 && p.recs.length === LI.length, { pages: p.pages.length, distinct: [...vals].slice(0, 3) });
  }

  report.notAssessed(S, 'nonterminating averages as values', 'retained as explicit refusals: no independent evidence fixes FileMaker precision for averages (blocker C1B-0-5)');
  report.notAssessed(S, 'summary fields through a related occurrence / running / restart / repeating', 'not in public use on any layout (B0); refused by declared rule, no positive case exists');
  report.notAssessed(S, 'FileMaker parity of summaries', 'no FileMaker oracle on this host; values are compared with an independent model over native stored text');
  // Per-site comparison counts for the B2 coverage overlay (ops/client-cases/b2-ledger.ts).
  writeFileSync(`${out}/summaries-ledger.json`, JSON.stringify(ledger, null, 1));
  return finish(report, out, 'summaries');
}

main().catch((e) => { console.error(e?.stack ?? String(e)); process.exitCode = 2; });
