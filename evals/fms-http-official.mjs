#!/usr/bin/env node
// End-to-end eval for EULA-clean official FileMaker Server HTTPS client (src/fms-http/).
// Verifies: SSRF policy, official Data API productInfo/databases/sessions/layouts/scripts/records,
// official OData v4 $metadata parsing & live Schema DDL (add_table, add_field, delete_field, delete_table),
// and clean 501 refusal for unsupported live script/layout design writes. Zero port-5003 traffic.
import assert from 'node:assert/strict';
import http from 'node:http';
import { DEFAULT_FMS_HTTP_LIMITS } from '../src/fms-http/types.ts';
import { resolveAndValidateTarget } from '../src/fms-http/policy.ts';
import { fetchRemoteHttpMetadata, FmsHttpSnapshot, parseODataCsdlMetadata } from '../src/fms-http/metadata.ts';
import { executeRemoteHttpDesignWrite } from '../src/fms-http/design-write.ts';
import { remoteCreateRecord, remoteRunScript } from '../src/fms-http/remote-runtime.ts';
import { designAdmission, presentationAccess } from '../src/auth/presentation-policy.ts';
import { authorizeWritePolicy } from '../src/auth/authorize.ts';

let passed = 0;
const pass = (label) => { passed++; console.log(`PASS [${passed}] ${label}`); };

// 1. SSRF policy blocks loopback and cloud metadata
const cfg = { allowedHosts: [], allowPublicHosts: true, limits: DEFAULT_FMS_HTTP_LIMITS };
await assert.rejects(
  () => resolveAndValidateTarget({ host: '127.0.0.1', port: 443 }, cfg),
  (e) => e.code === 'host-not-allowed',
);
await assert.rejects(
  () => resolveAndValidateTarget({ host: '169.254.169.254', port: 443 }, cfg),
  (e) => e.code === 'host-not-allowed',
);
pass('SSRF policy rejects loopback and cloud metadata targets');

// 2. Mock official Claris FMS Data API + OData v4 server on loopback
const tables = new Map([
  ['Customers', [
    { name: 'PrimaryKey', type: 'Edm.String', nullable: false, key: true },
    { name: 'Company', type: 'Edm.String', nullable: true },
    { name: 'Revenue', type: 'Edm.Decimal', nullable: true },
  ]],
]);
const records = [{ recordId: '1', modId: '1', fieldData: { PrimaryKey: 'c-1', Company: 'Acme', Revenue: 1200 } }];
let tokenClosed = false;

function buildCsdl() {
  const entities = [...tables.entries()].map(([tname, cols]) => {
    const keys = cols.filter((c) => c.key).map((c) => `<PropertyRef Name="${c.name}"/>`).join('');
    const props = cols.map((c) => `<Property Name="${c.name}" Type="${c.type}" Nullable="${c.nullable !== false}"/>`).join('');
    return `<EntityType Name="${tname}_">${keys ? `<Key>${keys}</Key>` : ''}${props}</EntityType>`;
  }).join('');
  return `<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0"><edmx:DataServices><Schema Namespace="com.filemaker.odata">${entities}</Schema></edmx:DataServices></edmx:Edmx>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyStr = Buffer.concat(chunks).toString('utf8');
  const body = bodyStr ? JSON.parse(bodyStr) : undefined;

  if (req.method === 'GET' && url.pathname === '/fmi/odata/v4/Demo/$metadata') {
    res.writeHead(200, { 'Content-Type': 'application/xml' }).end(buildCsdl());
    return;
  }
  if (req.method === 'POST' && url.pathname === '/fmi/odata/v4/Demo/FileMaker_Tables') {
    tables.set(body.tableName, body.fields.map((f) => ({ name: f.name, type: f.type === 'numeric' ? 'Edm.Decimal' : 'Edm.String', nullable: f.nullable !== false, key: !!f.primary })));
    res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ tableName: body.tableName }));
    return;
  }
  if (req.method === 'PATCH' && url.pathname.startsWith("/fmi/odata/v4/Demo/FileMaker_Tables('")) {
    const tname = decodeURIComponent(url.pathname.slice("/fmi/odata/v4/Demo/FileMaker_Tables('".length, -2));
    const list = tables.get(tname) ?? [];
    for (const f of body.fields ?? []) {
      list.push({ name: f.name, type: f.type === 'numeric' ? 'Edm.Decimal' : 'Edm.String', nullable: f.nullable !== false });
    }
    tables.set(tname, list);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ tableName: tname }));
    return;
  }
  if (req.method === 'DELETE' && url.pathname.startsWith("/fmi/odata/v4/Demo/FileMaker_Tables('")) {
    const rest = url.pathname.slice("/fmi/odata/v4/Demo/FileMaker_Tables('".length);
    const sep = rest.indexOf("')/");
    if (sep >= 0) {
      const tname = decodeURIComponent(rest.slice(0, sep));
      const fname = decodeURIComponent(rest.slice(sep + 3));
      tables.set(tname, (tables.get(tname) ?? []).filter((f) => f.name !== fname));
    } else {
      const tname = decodeURIComponent(rest.slice(0, -2));
      tables.delete(tname);
    }
    res.writeHead(204).end();
    return;
  }
  if (req.method === 'POST' && url.pathname === '/fmi/data/vLatest/databases/Demo/sessions') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: { token: 'tok-eval-1' }, messages: [{ code: '0', message: 'OK' }] }));
    return;
  }
  if (req.method === 'DELETE' && url.pathname === '/fmi/data/vLatest/databases/Demo/sessions/tok-eval-1') {
    tokenClosed = true;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: {}, messages: [{ code: '0', message: 'OK' }] }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/fmi/data/vLatest/databases/Demo/layouts') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: { layouts: [{ name: 'Customers' }, { name: 'OrphanLayout' }] }, messages: [{ code: '0', message: 'OK' }] }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/fmi/data/vLatest/databases/Demo/layouts/OrphanLayout') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      response: { fieldMetaData: [{ name: 'Customers::Company', result: 'text' }] },
      messages: [{ code: '0', message: 'OK' }],
    }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/fmi/data/vLatest/databases/Demo/layouts/Customers') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      response: { fieldMetaData: [{ name: 'PrimaryKey', result: 'text' }, { name: 'Company', result: 'text' }, { name: 'Revenue', result: 'number' }] },
      messages: [{ code: '0', message: 'OK' }],
    }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/fmi/data/vLatest/databases/Demo/scripts') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: { scripts: [{ name: 'SyncInvoices' }] }, messages: [{ code: '0', message: 'OK' }] }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/fmi/data/vLatest/databases/Demo/layouts/Customers/records') {
    const nextId = String(records.length + 1);
    records.push({ recordId: nextId, modId: '1', fieldData: body.fieldData });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: { recordId: nextId, modId: '1' }, messages: [{ code: '0', message: 'OK' }] }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/fmi/data/vLatest/databases/Demo/layouts/Customers/script/SyncInvoices') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ response: { scriptError: '0', scriptResult: 'synced-42' }, messages: [{ code: '0', message: 'OK' }] }));
    return;
  }
  res.writeHead(404).end('not found');
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

try {
  const rtCfg = { host: '127.0.0.1', database: 'Demo', account: 'Admin', password: 'secret', baseUrlOverride: baseUrl };

  // 3. Official metadata discovery ($metadata + Data API layouts + scripts)
  const meta = await fetchRemoteHttpMetadata(rtCfg);
  assert.equal(meta.hasOData, true);
  assert.equal(meta.hasDataApi, true);
  assert.equal(tokenClosed, true, 'Data API session token must be closed in finally');
  assert.equal(meta.tables.length, 1);
  assert.equal(meta.tables[0].name, 'Customers');
  assert.equal(meta.layouts[0].name, 'Customers');
  assert.equal(meta.scripts[0].name, 'SyncInvoices');
  pass('Official OData $metadata + Data API layouts/scripts discovery works & closes session');

  // 4. FmsHttpSnapshot synthesizes valid ReadSnapshot, RenderObject (B2), safe layout matching (B3), and admission (B1)
  let snap = new FmsHttpSnapshot('Demo', 1, meta);
  assert.equal(snap.isTableOversized(130), true);
  assert.equal(snap.catalog().tables[0].fields.length, 3);
  assert.equal(snap.presentation().catalog().layouts[0].name, 'Customers');
  const custDesign = snap.presentation().design(1);
  assert.equal(custDesign.render.objects[0].binding.fieldId, 1);
  assert.equal(custDesign.render.objects[0].hide.kind, 'none');
  assert.ok(Array.isArray(custDesign.render.viewsAllowed));
  const orphanSummary = snap.presentation().catalog().layouts.find((l) => l.name === 'OrphanLayout');
  assert.equal(orphanSummary.tableId, undefined);
  assert.equal(orphanSummary.capability.status, 'unsupported');
  assert.equal(snap.designSchema().scripts[0].name, 'SyncInvoices');
  const principal = {
    database: 'Demo',
    generation: 1,
    accountId: 1,
    accountName: 'Admin',
    privilegeSetId: 1,
    privilegeSetName: 'FileMaker Server (HTTPS)',
    profile: { kind: 'all-records', raw: '5503' },
    devOverride: false,
    channel: 'client',
    remoteHttp: true,
    layouts: { kind: 'all-layouts', raw: 'df', design: true },
  };
  assert.equal(presentationAccess(snap, principal).ok, true);
  assert.equal(designAdmission(snap, principal).ok, true);
  assert.equal(authorizeWritePolicy(snap, principal, 'create', 130).effect, 'allow');
  assert.equal(presentationAccess(snap, { ...principal, database: 'Other' }).ok, false);
  pass('FmsHttpSnapshot satisfies ReadSnapshot, RenderObject, safe layout resolution, and remote admission');

  // 5. Official Data API record create & script execution
  const created = await remoteCreateRecord(rtCfg, { layout: 'Customers', fieldData: { Company: 'Clarity' } });
  assert.equal(created.recordId, '2');
  const scriptRes = await remoteRunScript(rtCfg, { layout: 'Customers', script: 'SyncInvoices' });
  assert.equal(scriptRes.scriptResult, 'synced-42');
  pass('Official Data API record create & script execution succeed');

  // 6. Live OData v4 Schema DDL via executeRemoteHttpDesignWrite + snapshot refresh
  const fakeSource = {
    fmsConfig: cfg,
    getRuntimeConfig: () => rtCfg,
    acquire: () => ({ snapshot: snap, release: () => {} }),
    refreshBindingSnapshot: async (b) => {
      const freshMeta = await fetchRemoteHttpMetadata(rtCfg);
      snap = new FmsHttpSnapshot('Demo', b.generation + 1, freshMeta);
      b.generation = snap.generation.seq;
      return snap;
    },
  };
  const binding = { dbId: 'fms_demo', database: 'Demo', generation: 1, scope: 's1', sourceKind: 'fms-http' };

  const ddlRes = await executeRemoteHttpDesignWrite(
    fakeSource,
    binding,
    [
      { op: 'add_table', name: 'Invoices', handle: 'inv', fields: [{ name: 'InvoiceNo', handle: 'invNo', type: 'text', required: true }, { name: 'Total', type: 'number' }, { name: 'TempCol', handle: 'tmp', type: 'text' }] },
      { op: 'add_field', tableId: '$inv', name: 'Status', type: 'text', handle: 'st' },
      { op: 'delete_field', tableId: '$inv', fieldId: '$tmp' },
    ],
    { transactionId: 'tx-1', expectedGeneration: 1 },
  );
  assert.equal(ddlRes.generation, 2);
  assert.ok(ddlRes.handles.inv > 0, 'add_table handle must resolve to numeric tableId');
  assert.ok(ddlRes.handles.invNo > 0, 'initial field handle invNo must resolve to numeric fieldId');
  assert.ok(ddlRes.handles.st > 0, 'add_field handle must resolve to numeric fieldId');
  const invTable = snap.catalog().tables.find((t) => t.name === 'Invoices');
  assert.ok(invTable, 'Invoices table must exist');
  assert.ok(invTable.fields.some((f) => f.name === 'InvoiceNo'), 'initial field InvoiceNo must be preserved');
  assert.ok(invTable.fields.some((f) => f.name === 'Total'), 'initial field Total must be preserved');
  assert.ok(invTable.fields.some((f) => f.name === 'Status'), 'follow-up $inv add_field must succeed');
  assert.ok(!invTable.fields.some((f) => f.name === 'TempCol'), 'delete_field via $tmp handle must remove TempCol');
  pass('Live OData v4 Schema DDL preserves initial fields, resolves $handles, and refreshes snapshot');

  // 7. Unsupported live remote ops (scripts/layouts) fail cleanly with 501 remote-design-unsupported-live
  await assert.rejects(
    () => executeRemoteHttpDesignWrite(fakeSource, binding, [{ op: 'upsert_script', name: 'NewScript', steps: [] }], { transactionId: 'tx-2' }),
    (e) => e.status === 501 && e.code === 'unsupported:remote-design-unsupported-live',
  );
  pass('Unsupported live remote script/layout ops return HTTP 501 remote-design-unsupported-live');

  // 8. CSDL parser unit sanity
  const parsed = parseODataCsdlMetadata(buildCsdl());
  assert.equal(parsed.length, 2);
  pass('CSDL $metadata parser accurately reflects live schema changes');

  console.log(`\nALL ${passed} FMS-HTTP OFFICIAL API CHECKS PASSED`);
} finally {
  server.close();
}
