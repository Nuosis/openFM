// S1-04: paging completeness; values compared with an independent native read (dates, decimals including 20-digit
// literals, timestamps, long text); repetitions; navigation/$expand; refused and undecodable fields. Names, shapes and
// statuses follow FileMaker Server 21.1.1 (evidence/oracle/fms21): native names verbatim ("NW Line Items"), the first
// repetition as a scalar in entity payloads, expansions inline in full.
import { odata, q } from '../lib/http.mjs';
import { expectedValue, literalsByRow } from '../lib/context.mjs';

/** A name in FMS URL syntax: bare simple identifiers, otherwise double-quoted (ID is reserved). */
const qn = (n) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) && n.toLowerCase() !== 'id' ? n : `"${n}"`);
/** Path segment for an entity set (optionally with a key). */
const seg = (name, key) => '/' + encodeURIComponent(qn(name)) + (key === undefined ? '' : `(${key})`);

async function pages(ctx, auth, path, pageSize) {
  const rows = [];
  const bodies = [];
  let next = path;
  let count;
  let n = 0;
  while (next && n++ < 500) {
    const r = await ctx.client.request('GET', next, { auth, headers: { Prefer: `odata.maxpagesize=${pageSize}` } });
    if (r.status !== 200) throw new Error(`GET ${next} -> ${r.status} ${r.text.slice(0, 200)}`);
    count ??= r.json['@count'];
    rows.push(...r.json.value);
    bodies.push(r.text);
    const link = r.json['@nextLink'];
    next = link ? new URL(link).pathname + new URL(link).search : undefined;
  }
  return { rows, bodies, count, pages: n };
}

/**
 * Compare every record of one entity set with the native stored text.
 * fields: [OData property, native field name, type]. Numbers are compared as exact JSON literals.
 */
async function compareWithNative(ctx, S, label, db, set, table, fields, auth) {
  const native = ctx.nativeRecords(db, [`${table}=${fields.map((f) => f[1]).join(',')}`]);
  if (!native) return ctx.report.notAssessed(S, label, 'native reader path (--native-reader) not available');
  const api = await pages(ctx, auth, odata(db, seg(set)) + q({ $select: 'ROWID,' + fields.map((f) => qn(f[0])).join(',') }), 5000);
  const byId = new Map(api.rows.map((r) => [r.ROWID, r]));
  const literals = Object.fromEntries(fields.filter((f) => f[2] === 'number').map((f) => [f[0], new Map(api.bodies.flatMap((b) => [...literalsByRow(b, f[0])]))]));
  const mismatches = [];
  const nat = native[table];
  if (JSON.stringify(nat.map((r) => r.id)) !== JSON.stringify(api.rows.map((r) => r.ROWID))) mismatches.push({ problem: 'ROWID sets differ', native: nat.length, api: api.rows.length });
  let compared = 0;
  for (const r of nat) {
    for (const [prop, field, type] of fields) {
      const exp = expectedValue(r.values[field][0], type);
      const got = byId.get(r.id)?.[prop];
      let ok;
      if (exp && typeof exp === 'object' && 'number' in exp) ok = literals[prop].get(r.id) === exp.number;
      else if (exp && typeof exp === 'object') ok = false; // the eval cannot decode it either: flag for inspection
      // Exact text: evals/lib/native-dump.ts decodes stored values without line-ending normalisation.
      else ok = got === exp;
      compared++;
      if (!ok && mismatches.length < 20) mismatches.push({ id: r.id, prop, expected: exp, got: type === 'number' ? literals[prop].get(r.id) : typeof got === 'string' && got.length > 80 ? `${got.slice(0, 40)}… (${got.length})` : got });
    }
  }
  ctx.report.check(S, label, mismatches.length === 0 && compared > 0, { records: nat.length, values: compared, mismatches });
}

export async function run(ctx) {
  const S = 'S1-04';
  const { client, report } = ctx;
  const charts = ctx.made('Admin', '');
  const flicks = ctx.made('Admin', '');
  const items = odata('Charts', seg('NW Line Items'));

  const small = await pages(ctx, charts, items + q({ $select: 'ROWID,Customer', $count: 'true' }), 250);
  const big = await pages(ctx, charts, items + q({ $select: 'ROWID,Customer' }), 5000);
  const ids = (x) => x.rows.map((r) => r.ROWID);
  report.check(S, 'paging: 250-row pages and one large page give the same ordered ROWIDs', JSON.stringify(ids(small)) === JSON.stringify(ids(big)) && small.pages > 1, { pages: small.pages, rows: small.rows.length });
  report.check(S, 'paging: @count equals the rows fetched across pages', small.count === small.rows.length);
  report.check(S, 'paging: no duplicate ROWIDs across pages', new Set(ids(small)).size === small.rows.length);
  const topPaged = await pages(ctx, charts, items + q({ $select: 'ROWID', $top: 7, $skip: 3 }), 2);
  report.check(S, 'paging: $top/$skip respected across continuation pages', JSON.stringify(ids(topPaged)) === JSON.stringify(ids(big).slice(3, 10)));

  // Independent native comparisons over whole tables.
  await compareWithNative(ctx, S, 'Charts "NW Line Items": dates and decimals equal native records (Order/Required/Shipped Date, Unit Price, Discount, Freight)', 'Charts', 'NW Line Items', 'NW Line Items',
    [['Order Date', 'Order Date', 'date'], ['Required Date', 'Required Date', 'date'], ['Shipped Date', 'Shipped Date', 'date'], ['Unit Price', 'Unit Price', 'number'], ['Discount', 'Discount', 'number'], ['Freight', 'Freight', 'number']], charts);
  await compareWithNative(ctx, S, 'Flicks MOVIE_GLOBAL_RATING: 20-digit decimals and timestamps equal native records exactly', 'Flicks', 'MOVIE_GLOBAL_RATING', 'MOVIE_GLOBAL_RATING',
    [['global_rating', 'global_rating', 'number'], ['global_rank_order', 'global_rank_order', 'number'], ['global_sigma', 'global_sigma', 'number'], ['created', 'created', 'timestamp'], ['modified', 'modified', 'timestamp']], flicks);
  await compareWithNative(ctx, S, 'Flicks SOLUTION: long text (release_notes ~5.5k, library_code_json ~110k chars) and timestamps equal native records', 'Flicks', 'SOLUTION', 'SOLUTION',
    [['release_notes', 'release_notes', 'text'], ['library_code_json', 'library_code_json', 'text'], ['library_built_ts', 'library_built_ts', 'timestamp'], ['focus_version_release_timestamp', 'focus_version_release_timestamp', 'timestamp']], flicks);
  await compareWithNative(ctx, S, 'Flicks LIBRARY_CODE: long code text (up to ~57k chars) equals native records', 'Flicks', 'LIBRARY_CODE', 'LIBRARY_CODE',
    [['code', 'code', 'text'], ['index', 'index', 'number']], flicks);
  const precise = await client.request('GET', odata('Flicks', '/MOVIE_GLOBAL_RATING') + q({ $select: 'ROWID,global_rating', $top: 1 }), { auth: flicks });
  report.check(S, 'numbers: a 20-significant-digit value is emitted digit-for-digit (not re-rendered as a double)', /"global_rating":\d+\.\d{16}[,}]/.test(precise.text));
  // CR/CRLF fidelity (FMS 21 returns stored line endings verbatim; parity replay S1-04 rows 1, 2, 5, 8, 47, 48).
  if (ctx.config.databases.some((d) => d.name === 'NativeCore-fms-populated')) {
    const notes = await client.request('GET', odata('NativeCore-fms-populated', '/Customers') + q({ $select: '"Notes (long)"' }), { auth: ctx.auth('NativeCore', 'admin') });
    const texts = (notes.json?.value ?? []).map((v) => v['Notes (long)'] ?? '');
    report.check(S, 'CR/LF preservation: stored CR and CRLF come back verbatim (FileMaker-authored records)', texts.some((t) => /\r(?!\n)/.test(t)) && texts.some((t) => t.includes('\r\n')), { status: notes.status });
  } else report.notAssessed(S, 'CR/LF preservation', 'NativeCore-fms-populated is not hosted (run ops/dev/prepare-runtime.sh)');

  // Undecodable stored text: refused wherever it is needed, not shown as null.
  const dy = await client.request('GET', odata('Charts', '/Congress') + q({ $filter: "Name eq 'Don Young'", $select: 'Name,District' }), { auth: charts });
  report.check(S, 'numbers: projecting a number field holding text ("AL") gives 501 naming the field', dy.status === 501 && /District/.test(dy.json?.error?.message ?? ''));
  const dyName = await client.request('GET', odata('Charts', '/Congress') + q({ $filter: "Name eq 'Don Young'", $select: 'Name' }), { auth: charts });
  report.check(S, 'numbers: the same record is readable without that field', dyName.status === 200 && dyName.json?.value?.[0]?.Name === 'Don Young');
  // Repeating field (FMS 21): repetition 1 as a scalar in entity payloads, all repetitions on the property path.
  const demo = await client.request('GET', odata('Charts', '/Demo') + q({ $select: 'ROWID,SeriesX', $top: 1 }), { auth: charts });
  const demoRow = demo.json?.value?.[0];
  const demoProp = demoRow ? await client.request('GET', odata('Charts', `/Demo(${demoRow.ROWID})/SeriesX`), { auth: charts }) : undefined;
  report.check(S, 'repetitions: SeriesX is repetition 1 in the entity and an array of 100 on its property path', demoRow && !Array.isArray(demoRow.SeriesX) && Array.isArray(demoProp?.json?.value) && demoProp.json.value.length === 100 && demoProp.json.value[0] === demoRow.SeriesX, { status: demoProp?.status });
  const custs = await pages(ctx, charts, odata('Charts', seg('NW Customers')) + q({ $select: 'ROWID,Customer' }), 1000);
  const accented = custs.rows.find((r) => /[^\x00-\x7f]/.test(r.Customer ?? ''));
  if (accented) {
    const back = await client.request('GET', odata('Charts', seg('NW Customers')) + q({ $filter: `Customer eq '${accented.Customer.replace(/'/g, "''")}'`, $select: 'ROWID' }), { auth: charts });
    report.check(S, 'unicode: a non-ASCII value round-trips through $filter', back.json?.value?.some((v) => v.ROWID === accented.ROWID), { value: accented.Customer });
  } else report.notAssessed(S, 'unicode round trip', 'no non-ASCII customer found');

  // Navigation and $expand agree with each other and with an equivalent $filter, including ordering.
  const NAV = 'NW SalespersonCustomers';
  for (const cust of custs.rows.slice(0, 5)) {
    const viaNav = await client.request('GET', odata('Charts', seg('NW Customers', cust.ROWID) + seg(NAV)) + q({ $select: 'ROWID' }), { auth: charts });
    const viaExpand = await client.request('GET', odata('Charts', seg('NW Customers', cust.ROWID)) + q({ $expand: `${qn(NAV)}($select=ROWID)` }), { auth: charts });
    const viaFilter = await pages(ctx, charts, odata('Charts', seg(NAV)) + q({ $select: 'ROWID', $filter: `Customer eq '${cust.Customer.replace(/'/g, "''")}'` }), 1000);
    const a = (viaNav.json?.value ?? []).map((v) => v.ROWID);
    const b = (viaExpand.json?.[NAV] ?? []).map((v) => v.ROWID);
    const c = viaFilter.rows.map((v) => v.ROWID);
    report.check(S, `navigation: customer ${cust.ROWID} via path, $expand and $filter agree`, a.length > 0 && JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(a) === JSON.stringify(c), { a, b, c });
  }
  const opt = '($select=ROWID;$orderby=ROWID desc)';
  const keyed = await client.request('GET', odata('Charts', seg('NW Customers', 1)) + q({ $expand: qn(NAV) + opt }), { auth: charts });
  const coll = await client.request('GET', odata('Charts', seg('NW Customers')) + q({ $filter: "Customer eq '" + (custs.rows.find((r) => r.ROWID === 1)?.Customer ?? '').replace(/'/g, "''") + "'", $expand: qn(NAV) + opt }), { auth: charts });
  const navOrdered = await client.request('GET', odata('Charts', seg('NW Customers', 1) + seg(NAV)) + q({ $select: 'ROWID', $orderby: 'ROWID desc' }), { auth: charts });
  const k1 = keyed.json?.[NAV]?.map((v) => v.ROWID);
  report.check(S, 'navigation: keyed $expand, collection $expand and navigation path apply nested $orderby identically', k1?.length > 1 && k1.every((x, i) => i === 0 || x < k1[i - 1]) && JSON.stringify(k1) === JSON.stringify(coll.json?.value?.[0]?.[NAV]?.map((v) => v.ROWID)) && JSON.stringify(k1) === JSON.stringify(navOrdered.json?.value?.map((v) => v.ROWID)), { keyed: k1 });
  // FMS 21: $top/$count inside $expand are URL errors (400, -1002); refused explicitly here too.
  const topInExpand = await client.request('GET', odata('Charts', seg('NW Customers', 1)) + q({ $expand: `${qn(NAV)}($top=1)` }), { auth: charts });
  report.check(S, 'navigation: $top inside $expand is refused (400, -1002) as FMS 21 does', topInExpand.status === 400 && topInExpand.json?.error?.code === '-1002', { status: topInExpand.status });
  // Expansions are inline and complete (FMS 21 does not page them); beyond limits.maxExpandRows the request is
  // refused explicitly (400), never truncated. Expected children come from the native records.
  if (ctx.managed) {
    const native = ctx.nativeRecords('Charts', ['NW Customers=Customer', 'NW SalespersonCustomers=Customer']);
    const chartsFile = ctx.hostedFiles().find((f) => f.name === 'Charts').path;
    const key = native?.['NW Customers'].find((r) => r.id === 1)?.values.Customer[0]?.toLowerCase();
    const expected = native ? native['NW SalespersonCustomers'].filter((r) => (r.values.Customer[0] ?? '').toLowerCase() === key).map((r) => r.id).sort((a, b) => b - a) : undefined;
    if (!expected || expected.length <= 2) report.notAssessed(S, 'expansion completeness and bound', 'native expected children unavailable or fewer than 3');
    else {
      report.check(S, `expansion: all ${expected.length} native children are inline, in $orderby order`, JSON.stringify(k1) === JSON.stringify(expected), { keyed: k1, expected });
      const bounded = await ctx.auxServer('expand2', [{ name: 'Charts', file: 'Charts.fmp12', from: chartsFile, devGrantFmodataToFullAccess: true }], { maxExpandRows: 2 });
      try {
        const r = await bounded.client.request('GET', odata('Charts', seg('NW Customers', 1)) + q({ $expand: qn(NAV) + opt }), { auth: ctx.made('Admin', '') });
        report.check(S, 'expansion: more children than limits.maxExpandRows is an explicit 400, not a truncation', r.status === 400 && r.json?.error?.code === '-1002' && !r.text.includes('"value"'), { status: r.status });
      } finally {
        await bounded.stop();
      }
    }
  } else report.notAssessed(S, 'expansion bound', 'run with --start-server (uses an auxiliary server with maxExpandRows 2)');
  const coreMd = await client.request('GET', odata('NativeCore', '/$metadata'), { auth: ctx.auth('NativeCore', 'admin'), headers: { Accept: 'application/xml' } });
  report.check(S, 'second occurrence: "Customers 2" is its own entity set and Orders navigates to both occurrences', /EntitySet Name="Customers 2"/.test(coreMd.text) && /EntitySet Name="Orders"[^>]*>(?:(?!<\/EntitySet>).)*Target="Customers"(?:(?!<\/EntitySet>).)*Target="Customers 2"/s.test(coreMd.text));
  // Record navigation on the FileMaker-authored copy (label fms21-authored-records, same accounts as NativeCore).
  const pop = 'NativeCore-fms-populated';
  if (ctx.config.databases.some((d) => d.name === pop)) {
    const admin = ctx.auth('NativeCore', 'admin');
    const orders = await client.request('GET', odata(pop, '/Orders') + q({ $select: 'PrimaryKey,CustomerFK', $orderby: 'OrderNo' }), { auth: admin });
    const custAll = await client.request('GET', odata(pop, '/Customers') + q({ $select: 'PrimaryKey' }), { auth: admin });
    const custKeys = new Set((custAll.json?.value ?? []).map((c) => c.PrimaryKey));
    const problems = [];
    for (const o of orders.json?.value ?? []) {
      for (const occ of ['Customers', 'Customers 2']) {
        const r = await client.request('GET', odata(pop, `/Orders('${encodeURIComponent(o.PrimaryKey)}')` + seg(occ)) + q({ $select: 'PrimaryKey' }), { auth: admin });
        const got = (r.json?.value ?? []).map((c) => c.PrimaryKey);
        const want = custKeys.has(o.CustomerFK) ? [o.CustomerFK] : [];
        if (r.status !== 200 || JSON.stringify(got) !== JSON.stringify(want)) problems.push({ order: o.PrimaryKey, occ, status: r.status, got, want });
      }
    }
    report.check(S, 'record navigation: every order reaches its customer through both occurrences (FileMaker-authored records)', (orders.json?.value ?? []).length === 5 && problems.length === 0, { orders: orders.json?.value?.length, problems });
  } else report.notAssessed(S, 'record navigation on FileMaker-authored records', `${pop} is not hosted (run ops/dev/prepare-runtime.sh)`);

  // Refused fields: never fabricated, refused explicitly.
  const coasters = odata('Charts', seg('US Coasters'));
  const def = await client.request('GET', coasters + q({ $top: 1 }), { auth: charts });
  report.check(S, 'refused fields: summary field absent from default output', def.status === 200 && !Object.keys(def.json?.value?.[0] ?? {}).some((k) => /Count/.test(k)));
  for (const params of [{ $select: '"LocationState Count"' }, { $filter: '"LocationState Count" gt 1' }, { $orderby: '"LocationState Count"' }]) {
    const r = await client.request('GET', coasters + q(params), { auth: charts });
    report.check(S, `refused fields: ${JSON.stringify(params)} gives 501`, r.status === 501, { status: r.status });
  }
  report.notAssessed(S, 'hidden fields through filter/order/count/expand', 'S1 admits no field-restricted profile (restricted profiles are refused at sign-in, see S1-02)');
  const rm = await client.request('GET', coasters + q({ $select: 'ROWID,ROWMODID', $top: 2 }), { auth: charts });
  report.check(S, 'ROWMODID: selectable and a non-negative integer (FMS 21)', rm.status === 200 && (rm.json?.value ?? []).length > 0 && rm.json.value.every((v) => Number.isInteger(v.ROWMODID) && v.ROWMODID >= 0), { status: rm.status });
  report.notAssessed(S, 'FileMaker Server parity of values, types, ROWMODID and navigation', 'assessed exchange by exchange by the FMS 21 replay (--scenario parity --oracle fms21), not in this scenario');
}
