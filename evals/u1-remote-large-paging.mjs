// Offline eval for Wave U1C (remote large-table paging), src/fms-wire/remote-read.ts:
//  (a) remoteFetchPage over the Data API: browse (_offset/_limit/_sort), next page, _find, FM 401 empty found set,
//      empty table, and Data API logout after every session (issued === loggedOut), including on errors;
//  (b) OData v4 fallback when the Data API is refused (FM 9 at sign-in, HTTP 403 on records): $top, $skip,
//      $count=true, $orderby, $filter from a translatable find; untranslatable find keeps the Data API error;
//  (c) remoteFetchRecord hit and FM 101 miss;
//  (d) convertRemoteRecordsToNative typing text, number, date, time, timestamp, repetitions and empty values;
//  (e) buildDataApiFindQuery operator mapping and undefined for cross-occurrence / unsupported finds;
//  (f) destination pinning: no resolvedIp without baseUrlOverride, and a mismatched IP literal, fail with
//      403 host-not-allowed before any request reaches the server.
// Run: node --no-warnings evals/u1-remote-large-paging.mjs. No live FileMaker Server is contacted.
import http from 'node:http';
import { buildDataApiFindQuery, convertRemoteRecordsToNative, remoteFetchPage, remoteFetchRecord } from '../src/fms-wire/remote-read.ts';

const ACCOUNT = 'Admin';
const PASSWORD = ['eval', 'u1c', 'pw', '7'].join('-');
const DB = 'Capps Mock';
const LAYOUT = 'Customer List';
const TABLE = 'Customers';

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
  return ok;
}
async function section(name, fn) {
  try {
    await fn();
  } catch (err) {
    failures++;
    console.log(`FAIL ${name} (threw) — ${err?.stack ?? err}`);
  }
}
async function expectErr(fn) {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return e;
  }
}

// ---------------------------------------------------------------------------------------------
// Mock FileMaker Server (Data API + OData v4) on loopback
// ---------------------------------------------------------------------------------------------
const ROWS = Array.from({ length: 120 }, (_, i) => {
  const n = i + 1;
  return {
    recordId: n,
    modId: n % 4,
    fieldData: {
      id: n,
      Name: `Customer ${String(n).padStart(3, '0')}`,
      Joined: `12/${String((n % 28) + 1).padStart(2, '0')}/2026`,
      Start: '13:05:00',
      Stamp: '12/15/2026 13:05:00',
      Notes: '',
      Photo: `https://fms.example.invalid/Streaming_SSL/MainDB/${n}.jpg`,
    },
  };
});

function makeMock() {
  const state = {
    mode: 'ok', // ok | signin-denied | records-denied | empty-table
    issued: 0,
    loggedOut: 0,
    requests: [],
    odata: [],
    finds: [],
  };
  const tokens = new Set();
  const send = (res, status, body, headers = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers });
    res.end(text);
  };
  const fm = (res, status, code, message) => send(res, status, { response: {}, messages: [{ code: String(code), message }] });
  const authed = (req) => {
    const h = req.headers.authorization ?? '';
    return h.startsWith('Bearer ') && tokens.has(h.slice(7));
  };
  const basicOk = (req) => (req.headers.authorization ?? '') === `Basic ${Buffer.from(`${ACCOUNT}:${PASSWORD}`).toString('base64')}`;
  const dataset = () => (state.mode === 'empty-table' ? [] : ROWS);
  const sorted = (rows, sort) => {
    if (!sort?.length) return rows;
    const out = [...rows];
    out.sort((a, b) => {
      for (const s of sort) {
        const av = a.fieldData[s.fieldName];
        const bv = b.fieldData[s.fieldName];
        const c = av < bv ? -1 : av > bv ? 1 : 0;
        if (c) return s.sortOrder === 'descend' ? -c : c;
      }
      return a.recordId - b.recordId;
    });
    return out;
  };
  const matches = (row, expr, field) => {
    const v = String(row.fieldData[field] ?? '').toLowerCase();
    if (expr === '=') return v === '';
    if (expr === '*') return v !== '';
    if (expr.startsWith('==')) return v === expr.slice(2).replace(/\\(.)/g, '$1').toLowerCase();
    if (expr.endsWith('*') && !expr.startsWith('*')) return v.startsWith(expr.slice(0, -1).replace(/\\(.)/g, '$1').toLowerCase());
    return v.includes(expr.replace(/\*/g, '').replace(/\\(.)/g, '$1').toLowerCase());
  };
  const page = (res, rows, offset, limit, total) => {
    const slice = rows.slice(offset - 1, offset - 1 + limit);
    send(res, 200, {
      response: {
        dataInfo: { database: DB, layout: LAYOUT, table: TABLE, totalRecordCount: total, foundCount: rows.length, returnedCount: slice.length },
        data: slice.map((r) => ({ fieldData: r.fieldData, portalData: {}, recordId: String(r.recordId), modId: String(r.modId) })),
      },
      messages: [{ code: '0', message: 'OK' }],
    });
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = bodyText ? JSON.parse(bodyText) : undefined;
      state.requests.push({ method: req.method, path: url.pathname, search: url.search, body });
      const dataRoot = `/fmi/data/vLatest/databases/${encodeURIComponent(DB)}`;
      const odataRoot = `/fmi/odata/v4/${encodeURIComponent(DB)}`;
      // Data API sign-in / logout
      if (req.method === 'POST' && url.pathname === `${dataRoot}/sessions`) {
        if (!basicOk(req)) return fm(res, 401, 212, 'Invalid user account and/or password; please try again');
        if (state.mode === 'signin-denied') return fm(res, 401, 9, 'Insufficient privileges');
        const token = `tok-${++state.issued}`;
        tokens.add(token);
        return send(res, 200, { response: { token }, messages: [{ code: '0', message: 'OK' }] }, { 'X-FM-Data-Access-Token': token });
      }
      if (req.method === 'DELETE' && url.pathname.startsWith(`${dataRoot}/sessions/`)) {
        const token = decodeURIComponent(url.pathname.slice(`${dataRoot}/sessions/`.length));
        if (tokens.delete(token)) state.loggedOut++;
        return send(res, 200, { response: {}, messages: [{ code: '0', message: 'OK' }] });
      }
      const lp = `${dataRoot}/layouts/${encodeURIComponent(LAYOUT)}`;
      if (url.pathname.startsWith(`${dataRoot}/layouts/`)) {
        if (!authed(req)) return fm(res, 401, 952, 'Invalid FileMaker Data API token');
        if (state.mode === 'records-denied') return fm(res, 403, 9, 'Insufficient privileges');
        if (req.method === 'GET' && url.pathname === `${lp}/records`) {
          const rows = dataset();
          if (!rows.length) return fm(res, 500, 401, 'No records match the request');
          const offset = Number(url.searchParams.get('_offset') ?? '1');
          const limit = Number(url.searchParams.get('_limit') ?? '100');
          const sortRaw = url.searchParams.get('_sort');
          return page(res, sorted(rows, sortRaw ? JSON.parse(sortRaw) : undefined), offset, limit, rows.length);
        }
        const one = /^\/records\/(\d+)$/.exec(url.pathname.slice(lp.length));
        if (req.method === 'GET' && one) {
          const row = dataset().find((r) => r.recordId === Number(one[1]));
          if (!row) return fm(res, 500, 101, 'Record is missing');
          return page(res, [row], 1, 1, dataset().length);
        }
        if (req.method === 'POST' && url.pathname === `${lp}/_find`) {
          state.finds.push(body);
          const rows = dataset().filter((r) => body.query.some((q) => Object.entries(q).every(([f, e]) => matches(r, e, f))));
          if (!rows.length) return fm(res, 500, 401, 'No records match the request');
          return page(res, sorted(rows, body.sort), Number(body.offset ?? '1'), Number(body.limit ?? '100'), dataset().length);
        }
        return fm(res, 404, 105, 'Layout is missing');
      }
      if (req.method === 'GET' && url.pathname === `${odataRoot}/${TABLE}`) {
        if (!basicOk(req)) return send(res, 401, { error: { code: '212', message: 'Unauthorized' } });
        const top = Number(url.searchParams.get('$top'));
        const skip = Number(url.searchParams.get('$skip'));
        state.odata.push({
          top,
          skip,
          count: url.searchParams.get('$count'),
          orderby: url.searchParams.get('$orderby'),
          filter: url.searchParams.get('$filter'),
          version: req.headers['odata-version'],
        });
        let rows = dataset();
        const ob = url.searchParams.get('$orderby');
        if (ob) {
          const [field, dir] = ob.split(' ');
          rows = sorted(rows, [{ fieldName: field, sortOrder: dir === 'desc' ? 'descend' : 'ascend' }]);
        }
        const value = rows.slice(skip, skip + top).map((r) => ({
          '@id': `x(${r.recordId})`,
          ROWID: r.recordId,
          ROWMODID: r.modId,
          id: r.fieldData.id,
          Name: r.fieldData.Name,
          Joined: '2026-12-15',
          Stamp: '2026-12-15T13:05:00Z',
        }));
        return send(res, 200, { '@odata.context': 'mock', '@odata.count': rows.length, value });
      }
      return send(res, 404, { error: { code: '-1', message: 'not found' } });
    });
  });
  return new Promise((resolveP) => {
    server.listen(0, '127.0.0.1', () => {
      resolveP({ state, port: server.address().port, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

const mock = await makeMock();
const cfg = {
  host: '127.0.0.1',
  resolvedIp: '127.0.0.1',
  baseUrlOverride: `http://127.0.0.1:${mock.port}`,
  database: DB,
  account: ACCOUNT,
  password: PASSWORD,
  timeoutMs: 5000,
};
const q = (extra = {}) => ({ layoutName: LAYOUT, tableName: TABLE, tableId: 129, offset: 1, limit: 50, ...extra });
const balanced = (label) => check(`${label}-logout-balanced`, mock.state.issued === mock.state.loggedOut, `issued=${mock.state.issued} loggedOut=${mock.state.loggedOut}`);
const secretFree = (label, e) => check(`${label}-no-secret-in-error`, !String(e?.message ?? '').includes(PASSWORD) && !/tok-\d+/.test(String(e?.message ?? '')), String(e?.message));

// =============================================================================================
// (a) Data API paging
// =============================================================================================
await section('data-api-browse', async () => {
  mock.state.mode = 'ok';
  const p1 = await remoteFetchPage(cfg, q());
  const req = mock.state.requests.filter((r) => r.path.endsWith('/records')).at(-1);
  check('browse-source', p1.source === 'data-api', p1.source);
  check('browse-query', req?.search.includes('_offset=1') && req.search.includes('_limit=50') && !req.search.includes('_sort'), req?.search);
  check('browse-counts', p1.totalCount === 120 && p1.foundCount === 120 && p1.returnedCount === 50 && p1.records.length === 50 && p1.offset === 1, JSON.stringify({ ...p1, records: p1.records.length }));
  const r0 = p1.records[0];
  check('browse-record-shape', r0.recordId === 1 && r0.modId === 1 && r0.fieldData.Name === 'Customer 001' && r0.fieldData.id === 1, JSON.stringify(r0));
  balanced('browse');

  const p2 = await remoteFetchPage(cfg, q({ offset: 51 }));
  const req2 = mock.state.requests.filter((r) => r.path.endsWith('/records')).at(-1);
  check('next-page-query', req2?.search.includes('_offset=51') && req2.search.includes('_limit=50'), req2?.search);
  check('next-page-records', p2.offset === 51 && p2.records.length === 50 && p2.records[0].recordId === 51 && p2.records.at(-1).recordId === 100, `${p2.records[0]?.recordId}..${p2.records.at(-1)?.recordId}`);
  const p3 = await remoteFetchPage(cfg, q({ offset: 101 }));
  check('last-page-partial', p3.records.length === 20 && p3.returnedCount === 20, String(p3.records.length));
  balanced('paging');

  const sort = [{ fieldName: 'Name', sortOrder: 'descend' }];
  const ps = await remoteFetchPage(cfg, q({ sort }));
  const reqs = mock.state.requests.filter((r) => r.path.endsWith('/records')).at(-1);
  const sentSort = new URLSearchParams(reqs?.search ?? '').get('_sort');
  check('sort-param', sentSort === JSON.stringify(sort), String(sentSort));
  check('sort-applied', ps.records[0].fieldData.Name === 'Customer 120', String(ps.records[0]?.fieldData.Name));

  const capped = await remoteFetchPage(cfg, q({ limit: 5000, offset: 0 }));
  const reqc = mock.state.requests.filter((r) => r.path.endsWith('/records')).at(-1);
  check('limit-capped-500-offset-min-1', reqc?.search.includes('_limit=500') && reqc.search.includes('_offset=1') && capped.offset === 1, reqc?.search);
  balanced('sort');
});

await section('data-api-find', async () => {
  mock.state.mode = 'ok';
  const find = [{ Name: 'Customer 01*' }];
  const pf = await remoteFetchPage(cfg, q({ find, limit: 5, sort: [{ fieldName: 'Name', sortOrder: 'ascend' }] }));
  const body = mock.state.finds.at(-1);
  check('find-body', JSON.stringify(body.query) === JSON.stringify(find) && body.offset === '1' && body.limit === '5' && body.sort?.[0]?.fieldName === 'Name', JSON.stringify(body));
  check('find-counts', pf.source === 'data-api' && pf.foundCount === 10 && pf.totalCount === 120 && pf.records.length === 5 && pf.records[0].fieldData.Name === 'Customer 010', JSON.stringify({ ...pf, records: pf.records.map((r) => r.recordId) }));

  const none = await remoteFetchPage(cfg, q({ find: [{ Name: '==Nobody' }] }));
  check('find-401-empty-found-set', none.foundCount === 0 && none.records.length === 0 && none.returnedCount === 0 && none.totalCount === 120, JSON.stringify(none));
  balanced('find');

  mock.state.mode = 'empty-table';
  const empty = await remoteFetchPage(cfg, q());
  check('empty-table-clean', empty.totalCount === 0 && empty.foundCount === 0 && empty.records.length === 0, JSON.stringify(empty));
  balanced('empty-table');
  mock.state.mode = 'ok';
});

// =============================================================================================
// (b) OData fallback
// =============================================================================================
await section('odata-fallback', async () => {
  mock.state.mode = 'signin-denied';
  const before = mock.state.odata.length;
  const p = await remoteFetchPage(cfg, q({ offset: 11, limit: 20, sort: [{ fieldName: 'Name', sortOrder: 'descend' }] }));
  const o = mock.state.odata.at(-1);
  check('odata-used-on-fm9', mock.state.odata.length === before + 1 && p.source === 'odata', p.source);
  check('odata-params', o.top === 20 && o.skip === 10 && o.count === 'true' && o.orderby === 'Name desc' && o.version === '4.0', JSON.stringify(o));
  check('odata-counts', p.totalCount === 120 && p.foundCount === 120 && p.returnedCount === 20 && p.offset === 11, JSON.stringify({ ...p, records: p.records.length }));
  check('odata-rowid-modid', p.records[0].recordId === 110 && p.records[0].modId === 110 % 4, JSON.stringify(p.records[0]));
  check('odata-timestamp-normalized', p.records[0].fieldData.Stamp === '2026-12-15 13:05:00' && !('@id' in p.records[0].fieldData) && !('ROWID' in p.records[0].fieldData), JSON.stringify(p.records[0].fieldData));
  balanced('odata-signin-denied');

  mock.state.mode = 'records-denied';
  const p2 = await remoteFetchPage(cfg, q({ find: [{ Name: '==Customer 007' }, { id: '>=118' }] }));
  const o2 = mock.state.odata.at(-1);
  check('odata-used-on-http403', p2.source === 'odata', p2.source);
  check('odata-filter-translated', o2.filter === "(Name eq 'Customer 007') or (id ge 118)", String(o2.filter));
  check('odata-records-denied-logout', mock.state.issued === mock.state.loggedOut, `issued=${mock.state.issued} loggedOut=${mock.state.loggedOut}`);

  const n = mock.state.odata.length;
  const e = await expectErr(() => remoteFetchPage(cfg, q({ find: [{ Name: '!' }] })));
  check('untranslatable-find-keeps-data-api-error', e?.status === 403 && e?.code === 'remote-denied' && mock.state.odata.length === n, `${e?.status} ${e?.code}`);
  secretFree('untranslatable', e);
  balanced('odata-records-denied');
  mock.state.mode = 'ok';

  const bad = await expectErr(() => remoteFetchPage({ ...cfg, password: 'wrong' }, q()));
  check('auth-failure-no-fallback', bad?.status === 401 && mock.state.odata.length === n, `${bad?.status} ${bad?.code}`);
  secretFree('auth-failure', bad);
});

// =============================================================================================
// (c) remoteFetchRecord
// =============================================================================================
await section('fetch-record', async () => {
  mock.state.mode = 'ok';
  const r = await remoteFetchRecord(cfg, { layoutName: LAYOUT, recordId: 42 });
  check('fetch-record-hit', r?.recordId === 42 && r.fieldData.Name === 'Customer 042' && r.modId === 2, JSON.stringify(r));
  const miss = await remoteFetchRecord(cfg, { layoutName: LAYOUT, recordId: 9999 });
  check('fetch-record-101-undefined', miss === undefined, JSON.stringify(miss));
  balanced('fetch-record');
});

// =============================================================================================
// (d) convertRemoteRecordsToNative
// =============================================================================================
const field = (id, name, type, extra = {}) => ({
  id,
  name,
  type,
  kind: 'normal',
  repetitions: 1,
  global: false,
  stored: true,
  read: { supported: true },
  indexed: false,
  required: false,
  unique: false,
  alwaysValidate: false,
  keyCandidate: false,
  ...extra,
});
const table = {
  id: 129,
  name: TABLE,
  fields: [
    field(1, 'id', 'number'),
    field(2, 'Name', 'text'),
    field(3, 'Joined', 'date'),
    field(4, 'Start', 'time'),
    field(5, 'Stamp', 'timestamp'),
    field(6, 'Notes', 'text'),
    field(7, 'Photo', 'container'),
    field(8, 'Tags', 'text', { repetitions: 3 }),
    field(9, 'gSearch', 'text', { global: true }),
    field(10, 'cDisplay', 'text', { kind: 'calculation', stored: false }),
    field(11, 'Amount', 'number'),
  ],
};

await section('convert', async () => {
  const rows = [
    {
      recordId: 7,
      modId: 3,
      fieldData: {
        ID: 42,
        name: 'Ada',
        Joined: '12/15/2026',
        Start: '1:05:09 PM',
        Stamp: '12/15/2026 13:05:00',
        Notes: '',
        Photo: 'https://fms.example.invalid/Streaming/x.jpg',
        'Tags(1)': 'red',
        'Tags(2)': 'blue',
        'Tags(3)': '',
        gSearch: 'g',
        cDisplay: 'calc',
        Amount: 1e21,
        'Other::Name': 'related',
      },
    },
    { recordId: 8, modId: 0, fieldData: { id: 'v4.2', Name: null, Joined: '', Amount: '0012.50' } },
  ];
  const { records, text } = convertRemoteRecordsToNative(table, rows, 'MDY');
  const v = (rec, fid) => rec.values.get(fid);
  const a = records[0];
  check('convert-ids', records.length === 2 && a.id === 7 && a.modId === 3 && records[1].id === 8 && records[1].modId === 0, JSON.stringify(records.map((r) => [r.id, r.modId])));
  check('convert-number-case-insensitive', JSON.stringify(v(a, 1)) === JSON.stringify([{ t: 'number', v: '42' }]), JSON.stringify(v(a, 1)));
  check('convert-text', JSON.stringify(v(a, 2)) === JSON.stringify([{ t: 'text', v: 'Ada' }]), JSON.stringify(v(a, 2)));
  check('convert-date', JSON.stringify(v(a, 3)) === JSON.stringify([{ t: 'date', v: '2026-12-15' }]), JSON.stringify(v(a, 3)));
  check('convert-time', JSON.stringify(v(a, 4)) === JSON.stringify([{ t: 'time', v: '13:05:09' }]), JSON.stringify(v(a, 4)));
  check('convert-timestamp', JSON.stringify(v(a, 5)) === JSON.stringify([{ t: 'timestamp', v: '2026-12-15T13:05:00' }]), JSON.stringify(v(a, 5)));
  check('convert-empty-absent', !a.values.has(6) && !records[1].values.has(2) && !records[1].values.has(3), JSON.stringify([...a.values.keys()]));
  check('convert-container-global-unstored-related-skipped', !a.values.has(7) && !a.values.has(9) && !a.values.has(10), JSON.stringify([...a.values.keys()]));
  check('convert-repetitions', JSON.stringify(v(a, 8)) === JSON.stringify([{ t: 'text', v: 'red' }, { t: 'text', v: 'blue' }]), JSON.stringify(v(a, 8)));
  check('convert-large-number-no-exponent', JSON.stringify(v(a, 11)) === JSON.stringify([{ t: 'number', v: '1000000000000000000000' }]), JSON.stringify(v(a, 11)));
  check('convert-unparsed-number', v(records[1], 1)?.[0]?.t === 'unparsed', JSON.stringify(v(records[1], 1)));
  check('convert-number-text-canonical', JSON.stringify(v(records[1], 11)) === JSON.stringify([{ t: 'number', v: '12.5' }]), JSON.stringify(v(records[1], 11)));
  check('convert-text-map', JSON.stringify(text.get(7)?.get(3)) === '["12/15/2026"]' && JSON.stringify(text.get(7)?.get(8)) === '["red","blue"]' && text.get(8)?.get(2) === undefined, JSON.stringify([...(text.get(7) ?? new Map())]));
  const dmy = convertRemoteRecordsToNative(table, [{ recordId: 1, modId: 0, fieldData: { Joined: '15/12/2026' } }], 'DMY');
  check('convert-date-order-dmy', JSON.stringify(dmy.records[0].values.get(3)) === JSON.stringify([{ t: 'date', v: '2026-12-15' }]), JSON.stringify(dmy.records[0].values.get(3)));
});

// =============================================================================================
// (e) buildDataApiFindQuery
// =============================================================================================
await section('find-query', async () => {
  const OCC = 77;
  const c = (fieldId, op, value, occurrenceId = OCC) => ({ occurrenceId, fieldId, op, ...(value !== undefined ? { value } : {}) });
  const one = (crit) => JSON.stringify(buildDataApiFindQuery({ and: [crit] }, OCC, table));
  check('fq-equals', one(c(2, 'equals', 'Ada')) === JSON.stringify([{ Name: '==Ada' }]), one(c(2, 'equals', 'Ada')));
  check('fq-begins', one(c(2, 'begins', 'Ad')) === JSON.stringify([{ Name: 'Ad*' }]), one(c(2, 'begins', 'Ad')));
  check('fq-contains', one(c(2, 'contains', 'd')) === JSON.stringify([{ Name: '*d*' }]), one(c(2, 'contains', 'd')));
  check('fq-word-starts', one(c(2, 'word-starts', 'Ada')) === JSON.stringify([{ Name: 'Ada' }]), one(c(2, 'word-starts', 'Ada')));
  check('fq-empty', one(c(6, 'empty')) === JSON.stringify([{ Notes: '=' }]), one(c(6, 'empty')));
  check('fq-not-empty', one(c(6, 'not-empty')) === JSON.stringify([{ Notes: '*' }]), one(c(6, 'not-empty')));
  check('fq-escape-operators', one(c(2, 'equals', 'A*B')) === JSON.stringify([{ Name: '==A\\*B' }]), one(c(2, 'equals', 'A*B')));
  for (const [op, expect] of [['=', '==5'], ['<', '<5'], ['<=', '<=5'], ['>', '>5'], ['>=', '>=5']]) {
    check(`fq-number-${op}`, one(c(11, op, '5')) === JSON.stringify([{ Amount: expect }]), one(c(11, op, '5')));
  }
  check('fq-date-compare', one(c(3, '>=', '12/1/2026')) === JSON.stringify([{ Joined: '>=12/1/2026' }]), one(c(3, '>=', '12/1/2026')));
  check('fq-and-one-request', JSON.stringify(buildDataApiFindQuery({ and: [c(2, 'begins', 'A'), c(11, '>', '10')] }, OCC, table)) === JSON.stringify([{ Name: 'A*', Amount: '>10' }]));
  check('fq-or-requests', JSON.stringify(buildDataApiFindQuery({ or: [c(2, 'equals', 'A'), { and: [c(2, 'equals', 'B'), c(11, '<', '3')] }] }, OCC, table)) === JSON.stringify([{ Name: '==A' }, { Name: '==B', Amount: '<3' }]));
  check('fq-cross-occurrence-undefined', buildDataApiFindQuery({ and: [c(2, 'equals', 'A', 99)] }, OCC, table) === undefined);
  check('fq-mixed-cross-occurrence-undefined', buildDataApiFindQuery({ or: [c(2, 'equals', 'A'), c(2, 'equals', 'B', 99)] }, OCC, table) === undefined);
  check('fq-not-equal-undefined', buildDataApiFindQuery({ and: [c(11, '≠', '5')] }, OCC, table) === undefined);
  check('fq-unknown-field-undefined', buildDataApiFindQuery({ and: [c(404, 'equals', 'A')] }, OCC, table) === undefined);
  check('fq-global-undefined', buildDataApiFindQuery({ and: [c(9, 'equals', 'A')] }, OCC, table) === undefined);
  check('fq-same-field-twice-undefined', buildDataApiFindQuery({ and: [c(11, '>', '1'), c(11, '<', '9')] }, OCC, table) === undefined);
  check('fq-quickfind-single-token', JSON.stringify(buildDataApiFindQuery({ and: [{ or: [c(2, 'contains', 'Ada'), c(6, 'contains', 'Ada')] }] }, OCC, table)) === JSON.stringify([{ Name: '*Ada*' }, { Notes: '*Ada*' }]));
  check('fq-quickfind-two-tokens', JSON.stringify(buildDataApiFindQuery({ and: [{ or: [c(2, 'contains', 'Ada'), c(6, 'contains', 'Ada')] }, { or: [c(2, 'contains', 'Love'), c(6, 'contains', 'Love')] }] }, OCC, table)) === JSON.stringify([{ Name: '*Ada* *Love*' }, { Name: '*Ada*', Notes: '*Love*' }, { Notes: '*Ada*', Name: '*Love*' }, { Notes: '*Ada* *Love*' }]));
  check('fq-quickfind-numeric-two-tokens', JSON.stringify(buildDataApiFindQuery({ and: [{ or: [c(2, 'contains', '2026'), c(11, '=', '2026')] }, { or: [c(2, 'contains', '42'), c(11, '=', '42')] }] }, OCC, table)) === JSON.stringify([{ Name: '*2026* *42*' }, { Name: '*2026*', Amount: '==42' }, { Amount: '==2026', Name: '*42*' }]));
  check('fq-quickfind-duplicate-numeric', JSON.stringify(buildDataApiFindQuery({ and: [{ or: [c(2, 'contains', '42'), c(11, '=', '42')] }, { or: [c(2, 'contains', '42'), c(11, '=', '42')] }] }, OCC, table)) === JSON.stringify([{ Name: '*42*' }, { Name: '*42*', Amount: '==42' }, { Amount: '==42', Name: '*42*' }, { Amount: '==42' }]));
  const hugeOr = { or: Array.from({ length: 10 }, (_, i) => c(2, 'contains', `w${i}`)) };
  check('fq-dnf-cap-undefined', buildDataApiFindQuery({ and: [hugeOr, hugeOr] }, OCC, table) === undefined);
  check('fq-bad-number-undefined', buildDataApiFindQuery({ and: [c(11, '>', 'abc')] }, OCC, table) === undefined);
  check('fq-none-undefined', buildDataApiFindQuery(undefined, OCC, table) === undefined);
});

// =============================================================================================
// (f) destination pinning
// =============================================================================================
await section('pinning', async () => {
  mock.state.mode = 'ok';
  const n = mock.state.requests.length;
  const unpinned = { host: 'fms.example.invalid', database: DB, account: ACCOUNT, password: PASSWORD, timeoutMs: 2000 };
  const e1 = await expectErr(() => remoteFetchPage(unpinned, q()));
  check('pin-missing-resolvedIp-403', e1?.status === 403 && e1?.code === 'host-not-allowed', `${e1?.status} ${e1?.code}`);
  const e1r = await expectErr(() => remoteFetchRecord(unpinned, { layoutName: LAYOUT, recordId: 1 }));
  check('pin-missing-resolvedIp-record-403', e1r?.status === 403 && e1r?.code === 'host-not-allowed', `${e1r?.status} ${e1r?.code}`);
  const e2 = await expectErr(() => remoteFetchPage({ ...cfg, resolvedIp: '10.9.8.7' }, q()));
  check('pin-mismatched-literal-403', e2?.status === 403 && e2?.code === 'host-not-allowed', `${e2?.status} ${e2?.code}`);
  const e3 = await expectErr(() => remoteFetchPage({ ...cfg, resolvedIp: 'not-an-ip' }, q()));
  check('pin-invalid-resolvedIp-403', e3?.status === 403 && e3?.code === 'host-not-allowed', `${e3?.status} ${e3?.code}`);
  check('pin-no-request-reached-server', mock.state.requests.length === n, `${mock.state.requests.length - n} requests`);
  secretFree('pin', e1);
  balanced('final');
});

await mock.close();
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
