// S1-03: query options. Data semantics are exercised on a copy of the public Charts file (served through the
// development fmodata override) and checked against an independent native read of the same records
// (evals/lib/native-dump.ts). Status codes and annotations follow FileMaker Server 21.1.1 (evidence/oracle/fms21);
// exchange-by-exchange FMS parity on the FileMaker-authored records is the separate replay (--oracle fms21).
import { odata, q } from '../lib/http.mjs';
import { expectedValue } from '../lib/context.mjs';

async function all(ctx, auth, path) {
  const rows = [];
  let next = path;
  for (let i = 0; next && i < 100; i++) {
    const r = await ctx.client.request('GET', next, { auth });
    if (r.status !== 200) throw new Error(`GET ${next} -> ${r.status} ${r.text.slice(0, 200)}`);
    rows.push(...r.json.value);
    const link = r.json['@nextLink'];
    next = link ? new URL(link).pathname + new URL(link).search : undefined;
  }
  return rows;
}

export async function run(ctx) {
  const S = 'S1-03';
  const { client, report } = ctx;

  // The plan's query, against the native fixture (no records: exercises names, options and an empty result).
  const core = ctx.auth('NativeCore', 'admin');
  const customers = odata('NativeCore', '/Customers');
  const planned = customers + q({ $select: 'ROWID,Name', $filter: "City eq 'Victoria'", $orderby: 'Name,ROWID', $top: 2, $skip: 1, $count: 'true' });
  const p = await client.request('GET', planned, { auth: core });
  report.check(S, 'NativeCore: planned S1-03 query is accepted', p.status === 200 && Array.isArray(p.json?.value) && p.json['@count'] === 0, { status: p.status });
  report.notAssessed(S, 'NativeCore: query results on records', 'fixture has no records (record authoring blocked)');

  // Validation must not depend on data: on an empty table and inside short-circuited branches, bad input still fails.
  const emptyCases = [
    [{ $filter: 'Nope eq 1' }, 400], [{ $filter: 'false and Nope eq 1' }, 400], [{ $filter: 'true or Name eq 1' }, 400],
    [{ $orderby: 'Nope' }, 400], [{ $select: 'Nope' }, 400], [{ $filter: 'frobnicate(Name)' }, 400], [{ $filter: "false and Tags eq 'a'" }, 400],
    [{ $expand: 'Nope' }, 404], [{ $top: 'x' }, 400],
  ];
  for (const [params, status] of emptyCases) {
    const r = await client.request('GET', customers + q(params), { auth: core });
    report.check(S, `empty table: ${JSON.stringify(params)} still gives ${status}`, r.status === status && typeof r.json?.error?.message === 'string', { status: r.status });
  }

  const charts = ctx.made('Admin', '');
  const set = odata('Charts', '/Congress');
  const FIELDS = [['Name', 'Name', 'text'], ['State', 'State', 'text'], ['Party', 'Party', 'text'], ['Liberal_Rank', 'Liberal_Rank', 'number']];
  const everyone = await all(ctx, charts, set + q({ $select: 'ROWID,' + FIELDS.map((f) => f[0]).join(',') }));
  report.check(S, 'Charts: full Congress listing has unique ascending ROWIDs', everyone.length > 0 && everyone.every((r, i) => i === 0 || r.ROWID > everyone[i - 1].ROWID), { rows: everyone.length });

  // Independent native comparison: every record and selected value equals the native stored text.
  const native = ctx.nativeRecords('Charts', [`Congress=${FIELDS.map((f) => f[1]).join(',')}`]);
  if (!native) report.notAssessed(S, 'Charts Congress against native records', 'native reader path (--native-reader) not available');
  else {
    const nat = native.Congress;
    const mismatches = [];
    if (JSON.stringify(nat.map((r) => r.id)) !== JSON.stringify(everyone.map((r) => r.ROWID))) mismatches.push('ROWID set differs');
    const byId = new Map(everyone.map((r) => [r.ROWID, r]));
    for (const r of nat) for (const [prop, field, type] of FIELDS) {
      const exp = expectedValue(r.values[field][0], type);
      const got = byId.get(r.id)?.[prop];
      const ok = exp && typeof exp === 'object' && 'number' in exp ? got !== null && got !== undefined && Number(exp.number) === got : got === exp;
      if (!ok && mismatches.length < 20) mismatches.push({ id: r.id, prop, expected: exp, got });
    }
    report.check(S, 'Charts Congress: ROWIDs and Name/State/Party/Liberal_Rank equal the native records', mismatches.length === 0, { records: nat.length, mismatches });
  }

  const wa = everyone.filter((r) => r.State === 'Washington');
  const byName = [...wa].sort((a, b) => (a.Name < b.Name ? -1 : a.Name > b.Name ? 1 : a.ROWID - b.ROWID));
  const qp = set + q({ $select: 'ROWID,Name', $filter: "State eq 'Washington'", $orderby: 'Name,ROWID', $top: 2, $skip: 1, $count: 'true' });
  const r1 = await client.request('GET', qp, { auth: charts });
  report.check(S, 'Charts: $count equals the filtered population', r1.json?.['@count'] === wa.length, { got: r1.json?.['@count'], expected: wa.length });
  report.check(S, 'Charts: $orderby/$skip/$top select the right slice', JSON.stringify(r1.json?.value?.map((x) => x.ROWID)) === JSON.stringify(byName.slice(1, 3).map((x) => x.ROWID)), { got: r1.json?.value?.map((x) => x.ROWID) });
  report.check(S, 'Charts: $select limits properties (ROWID, Name only)', (r1.json?.value ?? []).every((x) => Object.keys(x).filter((k) => !k.startsWith('@')).sort().join() === 'Name,ROWID'));
  const c = await client.request('GET', set + '/$count' + q({ $filter: "State eq 'Washington'" }), { auth: charts });
  report.check(S, 'Charts: /$count agrees with @count', c.status === 200 && Number(c.text) === wa.length && /^text\/plain/.test(c.headers['content-type'] ?? ''));
  const one = wa[0];
  const k = await client.request('GET', `${set}(${one.ROWID})` + q({ $select: 'Name,State' }), { auth: charts });
  report.check(S, 'Charts: direct key read returns the same record', k.status === 200 && k.json?.Name === one.Name && k.json?.State === one.State);
  const missing = await client.request('GET', `${set}(999999)`, { auth: charts });
  report.check(S, 'Charts: missing key is 404', missing.status === 404);

  // Comparison, boolean and function semantics, checked against the full listing.
  const cases = [
    ["contains(Name,'Mc')", (r) => r.Name?.includes('Mc')],
    ["startswith(Name,'B') and Party eq 'D'", (r) => r.Name?.startsWith('B') && r.Party === 'D'],
    ["endswith(Name,'son') or State eq 'Alaska'", (r) => r.Name?.endsWith('son') || r.State === 'Alaska'],
    ["not (State eq 'Texas')", (r) => r.State !== 'Texas'],
    ["State in ('Ohio','Iowa')", (r) => r.State === 'Ohio' || r.State === 'Iowa'],
    ['Liberal_Rank ge 90 and Liberal_Rank lt 100', (r) => typeof r.Liberal_Rank === 'number' && r.Liberal_Rank >= 90 && r.Liberal_Rank < 100],
    ['Liberal_Rank eq null', (r) => r.Liberal_Rank === null],
    ["tolower(State) eq 'washington'", (r) => r.State?.toLowerCase() === 'washington'],
    ['length(Name) gt 20', (r) => [...(r.Name ?? '')].length > 20],
  ];
  for (const [filter, pred] of cases) {
    const got = await all(ctx, charts, set + q({ $select: 'ROWID', $filter: filter }));
    const want = everyone.filter(pred).map((r) => r.ROWID);
    report.check(S, `Charts: $filter ${filter}`, JSON.stringify(got.map((r) => r.ROWID)) === JSON.stringify(want), { got: got.length, expected: want.length });
  }
  const empty = await client.request('GET', set + q({ $filter: "State eq 'Atlantis'", $count: 'true' }), { auth: charts });
  report.check(S, 'Charts: empty result is 200 with [] and count 0', empty.status === 200 && empty.json?.value?.length === 0 && empty.json['@count'] === 0);

  // Stored text that is not a number is a decode error wherever it is needed, never a null.
  for (const params of [{ $select: 'Name,District' }, { $filter: 'District eq null' }, { $orderby: 'District' }]) {
    const r = await client.request('GET', set + q(params), { auth: charts });
    report.check(S, `Charts: ${JSON.stringify(params)} touching undecodable District text gives 501, not a null`, r.status === 501 && /District/.test(r.json?.error?.message ?? ''), { status: r.status });
  }

  // Malformed and unsupported options fail explicitly.
  const errors = [
    [{ $filter: 'Name eq' }, 400], [{ $filter: 'Nope eq 1' }, 400], [{ $filter: "Name eq 'x" }, 400], [{ $orderby: 'Name sideways' }, 400],
    [{ $top: '-1' }, 400], [{ $skip: 'abc' }, 400], [{ $select: 'Nope' }, 400], [{ $count: 'maybe' }, 400], [{ foo: '1' }, 400],
    [{ $search: 'x' }, 501], [{ $apply: 'aggregate(ACLU with sum as S)' }, 501], [{ $compute: 'ACLU as X' }, 400],
    [{ $filter: "Nav/any(x: x/Name eq 'a')" }, 400], [{ $format: 'xml' }, 501],
    [{ $expand: '*' }, 404], [{ $skiptoken: 'garbage' }, 400],
  ];
  for (const [params, status] of errors) {
    const r = await client.request('GET', set + q(params), { auth: charts });
    report.check(S, `Charts: ${JSON.stringify(params)} gives ${status} with an OData error body`, r.status === status && typeof r.json?.error?.message === 'string', { status: r.status });
  }
  // Arithmetic in $filter (FMS 21 supports add/sub/mul/div/mod): exact decimal arithmetic.
  const arith = await all(ctx, charts, set + q({ $select: 'ROWID', $filter: 'Liberal_Rank add 1 eq 2' }));
  report.check(S, 'Charts: $filter Liberal_Rank add 1 eq 2', JSON.stringify(arith.map((r) => r.ROWID)) === JSON.stringify(everyone.filter((r) => r.Liberal_Rank === 1).map((r) => r.ROWID)), { got: arith.length });
  // Quoted names match exactly, bare names case-insensitively (FMS 21; review S1P-6), on the FileMaker-authored copy.
  const pop = 'NativeCore-fms-populated';
  if (ctx.config.databases.some((d) => d.name === pop)) {
    const cust = odata(pop, '/Customers');
    for (const [label, params, status] of [
      ['quoted exact name', { $select: '"First Name"' }, 200], ['quoted case variant in $select', { $select: '"FIRST NAME"' }, 400],
      ['quoted case variant in $filter', { $filter: `"FIRST NAME" eq 'Alice'` }, 400], ['quoted case variant in $orderby', { $orderby: '"FIRST NAME"' }, 400],
      ['bare case variant', { $select: 'CITY' }, 200],
    ]) {
      const r = await client.request('GET', cust + q(params), { auth: core });
      report.check(S, `names: ${label} gives ${status}`, r.status === status && (status === 200 || r.json?.error?.code === '8309'), { status: r.status });
    }
    if (ctx.managed) {
      const file = ctx.hostedFiles().find((f) => f.name === pop).path;
      const small = await ctx.auxServer('crossjoin-bound', [{ name: pop, file: `${pop}.fmp12`, from: file }], { maxExpandRows: 10 });
      try {
        const big = await small.client.request('GET', odata(pop, '/$crossjoin(Customers,Orders)'), { auth: core });
        const ok = await small.client.request('GET', odata(pop, '/$crossjoin(Orders)'), { auth: core });
        report.check(S, '$crossjoin: a product beyond limits.maxExpandRows is an explicit 400, a small one is served', big.status === 400 && big.json?.error?.code === '-1002' && ok.status === 200 && ok.json?.value?.length === 5, { big: big.status, small: ok.status });
      } finally {
        await small.stop();
      }
    }
  } else report.notAssessed(S, 'quoted-name exactness and $crossjoin bound', `${pop} is not hosted`);
  report.notAssessed(S, 'FileMaker Server parity of names, ordering, collation and error codes', 'assessed exchange by exchange by the FMS 21 replay (--scenario parity --oracle fms21), not in this scenario');
}
