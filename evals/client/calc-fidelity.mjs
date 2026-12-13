#!/usr/bin/env node
// C1a calculation/summary fidelity against a RUNNING server over HTTPS, compared with independent native reads
// (handoff engine reader via evals/lib/native-dump.ts on a copy of the public input; not this repo's src/vendor).
//   node evals/client/calc-fidelity.mjs --base https://127.0.0.1:7443 --ca runtime/tls/ca.pem --out fixtures/runs/<run-id>
// Expected values follow stated rules (exact decimal sums; relationship keys case-insensitive per line; multi-hop
// relationships relate through every intermediate record). These are models; FileMaker parity is NOT ASSESSED (B4).
// C1b B2 (B-CALC) adds: frozen held-out records per site, portal-row occurrence binding, MOVIE global calculations,
// the StDev precision contract against FileMaker-persisted results, and a per-site comparison ledger
// (calc-ledger.json in the run directory) for the B2 coverage overlay.
import { readFileSync, writeFileSync } from 'node:fs';
import { allPortalRows, data, decimalSum, finish, get, nativeDump, post, publicSessions, setup, signIn } from './lib.mjs';

const S = 'C1a-calc-fidelity';
const keys = (s) => (s ?? '').split(/\r\n|\r|\n/).map((x) => x.toLowerCase()).filter(Boolean);
const one = (r, f) => r.values[f]?.[0] ?? '';
const hits = (a, b) => keys(a).some((k) => keys(b).includes(k));

/** Exact decimal average, or undefined when the quotient does not terminate. */
function exactAverage(values) {
  if (!values.length) return undefined;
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

async function cellsOf(s, layoutId, objectId, extra = {}) {
  const r = await post(s, '/views', { layoutId, pageSize: 500, ...extra });
  if (r.status !== 201) return { status: r.status, cells: new Map() };
  const cells = new Map();
  let page = data(r);
  for (;;) {
    for (const rec of page.records) cells.set(rec.recordId, rec.cells[String(objectId)]);
    if (!page.nextCursor) break;
    const n = await get(s, `/views/${page.viewId}/records?cursor=${encodeURIComponent(page.nextCursor)}`);
    if (n.status !== 200) return { status: n.status, cells };
    page = data(n);
  }
  return { status: 201, cells, view: data(r) };
}

const ledger = [];
const heldOut = JSON.parse(readFileSync('evidence/client-c1b-cases.json', 'utf8')).heldOutRecords.tables;

function compare(report, name, cells, expected, siteId, tableKey) {
  const bad = [];
  for (const [id, want] of expected) {
    const c = cells.get(id);
    if (c?.status !== 'value' || c.value !== want) bad.push({ id, want, got: c });
  }
  const held = siteId ? (heldOut.Charts[tableKey]?.heldOut ?? []) : [];
  const heldBad = held.filter((id) => !expected.has(id) || bad.some((b) => b.id === id));
  report.check(S, name, bad.length === 0 && cells.size === expected.size, { compared: expected.size, mismatches: bad.slice(0, 10), mismatchCount: bad.length });
  if (siteId) {
    report.check(S, `${name}: frozen held-out records ${held.join('/')} present and equal`, heldBad.length === 0 && held.length > 0, { heldOut: held, failing: heldBad });
    ledger.push({ siteId, context: name, records: expected.size, matched: expected.size - bad.length, mismatched: bad.length, heldOut: held });
  }
}

async function main() {
  const { out, report, client } = setup();
  const { charts, flicks } = await publicSessions(client);
  if (charts.status !== 201) {
    report.notAssessed(S, 'all checks', `Charts sign-in failed (${charts.status})`);
    return finish(report, out, 'calc-fidelity');
  }
  const n = nativeDump(out, 'Charts.fmp12', [
    'NW Customers=Customer', 'NW SalespersonCustomers=Salesperson,Customer', 'NW Salespeople=Salesperson',
    'NW Line Items=Customer,Salesperson,Extended Price', 'Congress=State,Party,Chamber,Conservative_Composite',
  ]);
  const LI = n['NW Line Items'], SPC = n['NW SalespersonCustomers'], CU = n['NW Customers'], SP = n['NW Salespeople'];
  const spcTotal = (s) => decimalSum(LI.filter((l) => hits(one(s, 'Customer'), one(l, 'Customer')) && hits(one(s, 'Salesperson'), one(l, 'Salesperson'))).map((l) => one(l, 'Extended Price')));

  // SPC::Total Sales = Sum ( NW Line Items::Extended Price ) via relationship 3 (two predicates), every record.
  let got = await cellsOf(charts, 44, 6);
  compare(report, 'NW SalespersonCustomers::Total Sales on layout 44: all 464 records equal the native decimal sum', got.cells, new Map(SPC.map((s) => [s.id, spcTotal(s)])), 'Charts:unstored-evaluated:138/3', '138');

  // NW Customers::Total Sales = Sum ( NW Line Items::Extended Price ) from occurrence 135: two hops (1 then 3).
  got = await cellsOf(charts, 41, 4);
  compare(report, 'NW Customers::Total Sales on layout 41 (two-hop): all 89 records', got.cells, new Map(CU.map((c) => {
    const mine = SPC.filter((s) => hits(one(c, 'Customer'), one(s, 'Customer')));
    const items = LI.filter((l) => mine.some((s) => hits(one(s, 'Customer'), one(l, 'Customer')) && hits(one(s, 'Salesperson'), one(l, 'Salesperson'))));
    return [c.id, decimalSum(items.map((l) => one(l, 'Extended Price')))];
  })), 'Charts:unstored-evaluated:135/2', '135');

  // NW Salespeople: Count (SPC::Customer) and Sum (SPC::Total Sales) from occurrence 137: hops 4 then 3.
  const reach = (p) => {
    const items = LI.filter((l) => hits(one(p, 'Salesperson'), one(l, 'Salesperson')));
    return SPC.filter((s) => items.some((l) => hits(one(l, 'Customer'), one(s, 'Customer')) && hits(one(l, 'Salesperson'), one(s, 'Salesperson'))));
  };
  got = await cellsOf(charts, 43, 4);
  compare(report, 'NW Salespeople::Count Customers on layout 43 (two-hop Count): all 9 records', got.cells, new Map(SP.map((p) => [p.id, String(reach(p).filter((s) => one(s, 'Customer') !== '').length)])), 'Charts:unstored-evaluated:137/2', '137');
  got = await cellsOf(charts, 43, 6);
  compare(report, 'NW Salespeople::Sum Total Sales on layout 43 (Sum of an unstored calc): all 9 records', got.cells, new Map(SP.map((p) => [p.id, decimalSum(reach(p).map(spcTotal))])), 'Charts:unstored-evaluated:137/3', '137');

  // Summaries over the whole found set, not the page.
  got = await cellsOf(charts, 42, 54);
  const total = decimalSum(LI.map((l) => one(l, 'Extended Price')));
  report.check(S, 'Extended Price Total (summary total) over all 2156 line items, on every page', got.cells.size === 2156 && [...got.cells.values()].every((c) => c?.status === 'value' && c.value === total), { total, sample: [...got.cells.values()][0] });
  got = await cellsOf(charts, 42, 54, { find: { and: [{ occurrenceId: 136, fieldId: 7, op: 'equals', value: 'Alfreds Futterkiste' }] } });
  const ft = decimalSum(LI.filter((l) => one(l, 'Customer').toLowerCase() === 'alfreds futterkiste').map((l) => one(l, 'Extended Price')));
  report.check(S, 'Extended Price Total over a found set (Customer = Alfreds Futterkiste) is recomputed for that set', got.cells.size > 0 && [...got.cells.values()].every((c) => c?.status === 'value' && c.value === ft), { expected: ft, found: got.cells.size });
  const find = { and: [{ occurrenceId: 132, fieldId: 2, op: 'equals', value: 'California' }, { occurrenceId: 132, fieldId: 3, op: 'equals', value: 'D' }, { occurrenceId: 132, fieldId: 15, op: 'equals', value: 'House' }] };
  got = await cellsOf(charts, 17, 54, { find });
  report.check(S, 'Congress "party count" (summary count) over the California/D/House found set = 35', got.cells.size === 35 && [...got.cells.values()].every((c) => c?.status === 'value' && c.value === '35'), {});
  // Comp_C_Average = average of Conservative_Composite (132/12) over the found set: exact value when the quotient
  // terminates, otherwise exactly the declared refusal (review CP2-8). One non-terminating and one terminating set.
  const CG = n['Congress'];
  const avgCase = async (label, rows, findTree) => {
    const vals = rows.map((r) => one(r, 'Conservative_Composite')).filter((x) => x !== '');
    const exact = exactAverage(vals);
    const g = await cellsOf(charts, 17, 32, { find: findTree });
    const cells = [...g.cells.values()];
    const ok = cells.length === rows.length && cells.length > 0 && cells.every((c) => exact === undefined
      ? c?.status === 'unsupported' && c.reason === 'summary-average-not-terminating'
      : c?.status === 'value' && c.value === exact);
    report.check(S, `Congress Comp_C_Average over ${label}: ${exact === undefined ? 'declared non-terminating refusal' : `exact ${exact}`}`, ok, { expected: exact ?? 'summary-average-not-terminating', count: vals.length, sample: cells[0] });
  };
  await avgCase('California/D/House', CG.filter((r) => one(r, 'State') === 'California' && one(r, 'Party') === 'D' && one(r, 'Chamber') === 'House'), find);
  const byState = new Map();
  for (const r of CG) byState.set(one(r, 'State'), [...(byState.get(one(r, 'State')) ?? []), r]);
  const term = [...byState.entries()].find(([st, rows]) => st && rows.length > 1 && exactAverage(rows.map((r) => one(r, 'Conservative_Composite')).filter((x) => x !== '')) !== undefined);
  if (term) await avgCase(`State = ${term[0]} (terminating)`, term[1], { and: [{ occurrenceId: 132, fieldId: 2, op: 'equals', value: term[0] }] });
  else report.notAssessed(S, 'Congress Comp_C_Average terminating case', 'no state found set has a terminating average in the native data');

  // ---- C1b B2 (B-CALC) ----
  // Portal rows: layout 45 (NW Customers) portal 23 over NW SalespersonCustomers shows Total Sales (138/3, object 26)
  // evaluated in each ROW's occurrence and record, for the frozen held-out NW Customers records.
  const pv = await post(charts, '/views', { layoutId: 45, pageSize: 500 });
  if (pv.status === 201) {
    const rowsBad = [];
    let rows = 0;
    for (const cid of heldOut.Charts['135'].heldOut) {
      const c = CU.find((x) => x.id === cid);
      const want = new Map(SPC.filter((s) => hits(one(c, 'Customer'), one(s, 'Customer'))).map((s) => [s.id, spcTotal(s)]));
      const pr = await allPortalRows(charts, data(pv).viewId, cid, 23);
      const got = new Map(pr.rows.map((r) => [r.recordId, r.cells['26']]));
      rows += got.size;
      if (pr.status !== 200 || got.size !== want.size) rowsBad.push({ customer: cid, status: pr.status, rows: got.size, want: want.size });
      for (const [id, v] of want) if (got.get(id)?.status !== 'value' || got.get(id).value !== v) rowsBad.push({ customer: cid, row: id, want: v, got: got.get(id) });
    }
    report.check(S, 'Layout 45 portal 23 rows (held-out NW Customers 15/30/45/60/75): Total Sales per row record, row set = related SalespersonCustomers', rowsBad.length === 0 && rows > 0, { rows, mismatches: rowsBad.slice(0, 5) });
    ledger.push({ siteId: 'Charts:unstored-evaluated:138/3', context: 'layout 45 portal 23 rows of held-out NW Customers', records: rows, matched: rowsBad.length ? null : rows, mismatched: rowsBad.length });
  } else report.check(S, 'Layout 45 (portal rows) opens', false, { status: pv.status });

  // StDev precision contract (src/calc/evaluate.ts stdevContract), derived here independently: exact sample standard
  // deviation, half-up to 21 significant digits, then half-up to 16 fractional digits; only exactly three integer values in
  // 0..420 (review C1b-2 boundary). CALIBRATED: fitted after seeing all records, so agreement here is not independent. Compared with the FileMaker-PERSISTED Congress 31/32 results (native stored text).
  const isqrt = (v) => { if (v < 2n) return v; let x = 1n << BigInt((v.toString(2).length >> 1) + 1); for (;;) { const y = (x + v / x) >> 1n; if (y >= x) break; x = y; } while (x * x > v) x--; while ((x + 1n) * (x + 1n) <= v) x++; return x; };
  const half = (v, drop) => (drop <= 0 ? v : (v / 10n ** BigInt(drop - 1) + 5n) / 10n);
  const contract = (xs) => {
    if (xs.length !== 3 || xs.some((x) => !/^\d+$/.test(x) || BigInt(x) > 420n)) return undefined; // calibrated boundary (review C1b-2)
    const v = xs.map(BigInt), k = BigInt(v.length);
    const num = k * v.reduce((a, b) => a + b * b, 0n) - v.reduce((a, b) => a + b, 0n) ** 2n;
    if (num === 0n) return '0';
    const r = isqrt((num * 10n ** 120n) / (k * (k - 1n)));
    const d = r.toString().length;
    const q = half(half(r, d - 21) * 10n ** BigInt(Math.max(0, d - 21)), 60 - 16);
    if (q >= 1000n * 10n ** 16n) return undefined;
    let t = q.toString().padStart(17, '0');
    t = (t.slice(0, -16) + '.' + t.slice(-16)).replace(/0+$/, '').replace(/\.$/, '');
    return t;
  };
  for (const [fid, name, args] of [[31, 'Conservative_StdDev', ['Conservative_Economic', 'Conservative_Foreign', 'Conservative_Social']], [32, 'Liberal_StdDev', ['Liberal_Economic', 'Liberal_Foreign', 'Liberal_Rank']]]) {
    const dump = nativeDump(out, 'Charts.fmp12', [`Congress=${name},${args.join(',')}`])['Congress'];
    let inContract = 0, agree = 0, outside = 0;
    const bad = [];
    for (const r of dump) {
      const xs = args.map((a) => one(r, a).trim());
      if (xs.some((x) => x !== '' && !/^-?\d+$/.test(x))) { outside++; continue; } // stored text: refused, never coerced
      const w = contract(xs.filter((x) => x !== ''));
      if (w === undefined) { outside++; continue; }
      inContract++;
      // FileMaker writes results below 1 without the leading zero (".5773502691896258"); compare decimal values.
      const persisted = one(r, name).trim().replace(/^(-?)\./, '$10.');
      if (persisted === w) agree++; else bad.push({ id: r.id, xs, persisted: one(r, name), contract: w });
    }
    const held = heldOut.Charts['132'].heldOut;
    report.check(S, `StDev contract vs FileMaker-persisted ${name} (132/${fid}): all in-contract records agree, held-out ${held.join('/')} included`, bad.length === 0 && inContract > 0, { inContract, agree, outsideContract: outside, mismatches: bad.slice(0, 5) });
    ledger.push({ siteId: `Charts:stored-result:132/${fid}`, context: 'precision contract vs persisted results (evidence for admission; not a service evaluation)', records: inContract, contractAgreement: agree, contractMismatch: bad.length, outsideContract: outside });
  }
  // Layout 17 shows the persisted StDev cells (objects 56/58) as native stored reads, never re-evaluated values.
  got = await cellsOf(charts, 17, 56);
  const sd = nativeDump(out, 'Charts.fmp12', ['Congress=Conservative_StdDev'])['Congress'];
  const sdBad = sd.filter((r) => { const c = got.cells.get(r.id); const w = one(r, 'Conservative_StdDev'); return w === '' ? c?.status !== 'value' || c.value !== null : c?.status !== 'value' || c.display !== w; });
  report.check(S, 'Layout 17 Conservative_StdDev cells show the persisted stored result (display = stored text) on all 540 records', got.cells.size === sd.length && sdBad.length === 0, { mismatchCount: sdBad.length, sample: sdBad.slice(0, 3).map((r) => ({ id: r.id, got: got.cells.get(r.id) })) });

  // Flicks MOVIE global calculations 172/19-21 on layout 117 (objects 24/26/28): saved global values, expected from the
  // frozen B0 formula text (string literals), not from the server.
  if (flicks.status === 201) {
    const sites = JSON.parse(readFileSync('evidence/client-function-coverage.json', 'utf8')).sites;
    for (const [oid, fid] of [[24, 19], [26, 20], [28, 21]]) {
      const site = sites.find((x) => x.siteId === `Flicks:global-saved:172/${fid}`);
      const lit = /^\s*"([^"]*)"\s*$/.exec(site?.text ?? '')?.[1];
      const g = await cellsOf(flicks, 117, oid);
      const cells = [...g.cells.values()];
      const ok = lit !== undefined && cells.length > 0 && cells.every((c) => c?.status === 'value' && c.value === lit);
      report.check(S, `Flicks layout 117 object ${oid} (global calculation 172/${fid}) = "${lit}" on all ${cells.length} records`, ok, { status: g.status, sample: cells[0] });
      ledger.push({ siteId: `Flicks:global-saved:172/${fid}`, context: 'layout 117', records: cells.length, matched: ok ? cells.length : 0, mismatched: ok ? 0 : cells.filter((c) => c?.value !== lit).length });
    }
  } else report.notAssessed(S, 'Flicks global calculations', `Flicks sign-in failed (${flicks.status})`);

  // ---- C1b B5 (B-FIDELITY): stored-calculation ledger over the real inspect/calculation evaluate route ----
  // Expected persisted values come from evidence/client-stored-calc-cases.json (ops/client-cases/stored-calcs.ts,
  // engine reader on immutable copies); exclusions were frozen there before this comparison. The route withholds the
  // target's own stored cell. Per-record results go to stored-calc-ledger.json in the run directory.
  const sc = JSON.parse(readFileSync('evidence/client-stored-calc-cases.json', 'utf8'));
  // B5b: Charts stored calculations are evaluated on Charts-fmapp (FX3b: same records and stored values, fmapp granted
  // natively, design-admitted without any override; stored-calculation fidelity only).
  const chartsFmapp = await signIn(client, 'Charts-fmapp', 'Admin', '', 'public blank credential');
  const sessionOf = { Charts: chartsFmapp, Flicks: flicks };
  const evalRoute = (s, t, f, r) => get(s, `/inspect/calculation/${f}/evaluate?tableId=${t}&recordId=${r}`);
  const sameValue = (got, want) => (want.type === 'null' ? got === null : got !== null && got.type === want.type && got.value === want.value);
  const storedLedger = [];
  for (const fld of sc.fields) {
    const s = sessionOf[fld.file];
    const rows = [];
    const classify = (res, r) => {
      const d = data(res);
      if (res.status !== 200) return 'not-assessed';
      if (fld.classification === 'excluded') return 'context-unreproducible';
      if (d.status !== 'value') return 'unsupported';
      if (['number', 'text', 'null'].includes(r.expected.type)) return sameValue(d.value, r.expected) ? 'matched' : 'mismatch';
      return 'unsupported';
    };
    for (const r of fld.results) {
      const res = s.status === 201 ? await evalRoute(s, fld.tableId, fld.fieldId, r.recordId) : { status: 0 };
      const d = data(res);
      const status = classify(res, r); // persisted "?" (FileMaker error text) or an uncompared type is unsupported
      const body = res.text ?? "";
      // Withholding evidence: a non-value outcome never carries the persisted text (constants necessarily repeat it).
      const leak = d && d.status !== 'value' && r.readerText && r.readerText.length > 3 && String(body).includes(r.readerText);
      rows.push({ recordId: r.recordId, set: r.set, http: res.status, error: res.status === 200 ? undefined : res.json?.error?.code, routeStatus: d?.status, reason: d?.reason, actual: d?.value ?? null, expected: r.expected, readerText: r.readerText, normalizedText: r.normalizedText, status, leak: !!leak,
        formulaDigest: d?.formulaDigest, formulaDigestAgrees: d ? d.formulaDigest === `sha256:${fld.formulaSha256}` : undefined, dependencyIds: d?.dependencyIds, withheld: d?.evaluationContext?.withheld });
    }
    const n = (st, set) => rows.filter((x) => x.status === st && (!set || x.set === set)).length;
    const bySet = Object.fromEntries(['development', 'held-out'].map((set) => [set, Object.fromEntries(['matched', 'mismatch', 'unsupported', 'context-unreproducible', 'not-assessed'].map((st) => [st, n(st, set)]))]));
    // Every record of the table (Charts stored calculations only; reported separately from the frozen sample).
    let fullSet;
    if (fld.fullSet && s.status === 201) {
      const frows = [];
      for (const r of fld.fullSet) {
        const res = await evalRoute(s, fld.tableId, fld.fieldId, r.recordId);
        frows.push({ recordId: r.recordId, status: classify(res, r), reason: data(res)?.reason, actual: data(res)?.value ?? null, expected: r.expected });
      }
      const c = (st) => frows.filter((x) => x.status === st).length;
      fullSet = { records: frows.length, matched: c('matched'), mismatch: c('mismatch'), unsupported: c('unsupported'), notAssessed: c('not-assessed'),
        unsupportedReasons: Object.fromEntries([...new Set(frows.filter((x) => x.status === 'unsupported').map((x) => x.reason ?? `persisted ${x.expected.type}`))].map((k) => [k, frows.filter((x) => x.status === 'unsupported' && (x.reason ?? `persisted ${x.expected.type}`) === k).length])),
        mismatches: frows.filter((x) => x.status === 'mismatch').slice(0, 10) };
      report.check(S, `${fld.file} ${fld.tableId}/${fld.fieldId} ${fld.field} on ALL ${frows.length} records via ${fld.evaluationDatabase}: zero mismatch${fld.disclosure ? ' (contract fitted after seeing all records)' : ''}`, fullSet.mismatch === 0 && fullSet.notAssessed === 0, fullSet);
    }
    const entry = { siteId: fld.siteId, evaluationDatabase: fld.evaluationDatabase ?? fld.file, ...(fld.disclosure ? { disclosure: fld.disclosure } : {}), bySet, ...(fullSet ? { fullSet } : {}), file: fld.file, tableId: fld.tableId, fieldId: fld.fieldId, field: fld.field, global: fld.global, classification: fld.classification, inputSha256: sc.inputs[fld.file], formulaSha256: fld.formulaSha256,
      matched: n('matched'), mismatch: n('mismatch'), unsupported: n('unsupported'), contextUnreproducible: n('context-unreproducible'), notAssessed: n('not-assessed'), rows };
    storedLedger.push(entry);
    const label = `${fld.evaluationDatabase ?? fld.file} ${fld.global ? 'global' : 'stored'} calculation ${fld.tableId}/${fld.fieldId} ${fld.field} on ${rows.length} development + held-out records`;
    if (entry.notAssessed === rows.length) report.notAssessed(S, label, `evaluate route refused (HTTP ${rows[0]?.http} ${rows[0]?.error ?? ''})`);
    else {
      const withheldOk = rows.every((x) => x.http !== 200 || (x.withheld?.tableId === fld.tableId && x.withheld?.fieldId === fld.fieldId && x.withheld?.recordId === x.recordId && !x.leak && x.formulaDigestAgrees));
      report.check(S, `${label}: ${fld.classification === 'excluded' ? 'classified context-unreproducible (frozen exclusion)' : 'zero mismatch, every outcome classified'}; withheld target and formula digest bound`, entry.mismatch === 0 && entry.notAssessed === 0 && withheldOk,
        { ...(fld.disclosure ? { disclosure: fld.disclosure } : {}), bySet, matched: entry.matched, mismatch: entry.mismatch, unsupported: entry.unsupported, contextUnreproducible: entry.contextUnreproducible, sample: rows.slice(0, 2).map((x) => ({ id: x.recordId, status: x.status, actual: x.actual, expected: x.expected, reason: x.reason })) });
    }
  }
  // Unstored B2 targets no public layout shows (expected values derived in the same evidence file).
  const probeBad = [];
  let probeRows = 0, probeNA = 0;
  for (const p of sc.unstoredProbes) {
    const res = flicks.status === 201 ? await evalRoute(flicks, p.tableId, p.fieldId, p.recordId) : { status: 0 };
    if (res.status !== 200) { probeNA++; continue; }
    const d = data(res);
    probeRows++;
    const ok = p.expected.refusal ? d.status !== 'value' && String(d.reason ?? '').startsWith(p.expected.refusal) : d.status === 'value' && sameValue(d.value, p.expected);
    if (!ok) probeBad.push({ siteId: p.siteId, recordId: p.recordId, expected: p.expected, got: { status: d.status, reason: d.reason, value: d.value } });
    storedLedger.push({ siteId: p.siteId, probe: true, recordId: p.recordId, expected: p.expected, routeStatus: d.status, reason: d.reason, actual: d.value ?? null, status: ok ? (p.expected.refusal ? 'refusal-confirmed' : 'matched') : 'mismatch' });
  }
  if (probeRows) report.check(S, `Unstored B2 targets via the evaluate route (List 129/99, FOCUS::x_rep[index] 136/38-42, Get ( RecordNumber / FoundCount ) 183/24-25 without a found set): ${probeRows} record evaluations`, probeBad.length === 0 && probeNA === 0, { mismatches: probeBad.slice(0, 5), notAssessed: probeNA });
  else report.notAssessed(S, 'Unstored B2 targets via the evaluate route', `route unavailable (${probeNA} refused)`);
  writeFileSync(`${out}/stored-calc-ledger.json`, JSON.stringify(storedLedger, null, 1));
  report.notAssessed(S, 'Stored-calculation results under different find/sort contexts', 'the evaluate route is record-bound and has no view; no public stored formula reads view state (Get ( RecordNumber ) fields are unstored), so find/sort cannot change a stored result here');
  report.notAssessed(S, 'Empty found set', 'separate scenario with no stored record to compare; the route needs a recordId and cannot fabricate one');
  report.notAssessed(S, 'Withholding under adversarial formulas (self-reference, cycle, join keyed on the target)', 'no public stored formula references itself; needs a generated fixture');
  report.notAssessed(S, 'FileMaker parity of calculations and summaries', 'no FileMaker oracle on this host (CP0 B4)');
  writeFileSync(`${out}/calc-ledger.json`, JSON.stringify(ledger, null, 1));
  return finish(report, out, 'calc-fidelity');
}

main().catch((e) => { console.error(e?.stack ?? String(e)); process.exitCode = 2; });
