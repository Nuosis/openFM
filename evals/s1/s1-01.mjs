// S1-01: two files on HTTPS; separate authentication; service documents and $metadata; per-file account checks;
// traversal and encoded-path tricks never resolve an unconfigured file.
import { odata } from '../lib/http.mjs';

export async function run(ctx) {
  const S = 'S1-01';
  const { client, report } = ctx;
  for (const [db, other] of [['NativeCore', 'NativeOther'], ['NativeOther', 'NativeCore']]) {
    const own = ctx.auth(db, 'admin');
    const svc = await client.request('GET', odata(db), { auth: own });
    report.check(S, `${db}: service document with its own admin`, svc.status === 200 && Array.isArray(svc.json?.value) && svc.json.value.length > 0, { status: svc.status });
    const md = await client.request('GET', odata(db, '/$metadata'), { auth: own, headers: { Accept: 'application/xml' } });
    report.check(S, `${db}: $metadata is CSDL XML`, md.status === 200 && /^application\/xml/.test(md.headers['content-type'] ?? '') && md.text.includes('<edmx:Edmx'), { status: md.status });
    // FMS 21 contract (evidence/oracle/fms21 r0/S1-01): OData 4.01, namespace com.filemaker.odata.<db>, entity types
    // named <set>_, the first unique+not-empty field as key.
    report.check(S, `${db}: OData-Version 4.01 header (FMS 21)`, md.headers['odata-version'] === '4.01');
    report.check(S, `${db}: CSDL names follow FMS 21 (namespace, <set>_ types, PrimaryKey key)`, md.text.includes(`<Schema Namespace="com.filemaker.odata.${db}"`) && md.text.includes('<EntityType Name="Customers_"><Key><PropertyRef Name="PrimaryKey"/></Key>'));
    const mdJson = await client.request('GET', odata(db, '/$metadata'), { auth: own });
    report.check(S, `${db}: $metadata with Accept: application/json is CSDL JSON (FMS 21)`, mdJson.status === 200 && mdJson.json?.$Version === '4.01' && typeof mdJson.json?.[db] === 'object', { status: mdJson.status });
    // The same account name with the other file's credential must not open this file.
    const crossed = ctx.auth(other, 'admin');
    for (const [label, path] of [['metadata', odata(db, '/$metadata')], ['service', odata(db)], ['count', odata(db, '/Customers/$count')], ['records', odata(db, '/Customers')]]) {
      const r = await client.request('GET', path, { auth: crossed });
      report.check(S, `${db}: ${other}'s admin credentials cannot read ${label}`, r.status === 401 && !r.text.includes('EntitySet') && !r.text.includes('Customers'), { status: r.status });
    }
  }
  const auth = ctx.auth('NativeCore', 'admin');
  const tricks = [
    '/fmi/odata/v4/..%2Fhosting%2FCharts.fmp12', '/fmi/odata/v4/%2e%2e/NativeOther', '/fmi/odata/v4/NativeCore/..%2F..%2FNativeOther',
    '/fmi/odata/v4/NativeCore.fmp12', '/fmi/odata/v4/%2FUsers%2Fserver', '/fmi/odata/v4/NativeCore%00', '/fmi/odata/v4/NativeCore%2F..%2FNativeOther',
    '/fmi/odata/v4/Unconfigured', '/fmi/odata/v4/.fmr-host.lock', '/fmi/odata/v4/NativeCore/..', '/fmi/odata/v4/./NativeOther', '/fmi/odata/v4/%5C..%5CCharts',
  ];
  for (const path of tricks) {
    const r = await client.request('GET', path, { auth });
    report.check(S, `path trick ${path} does not resolve another or unconfigured file`, r.status !== 200 || (!r.text.includes('NativeOther') && !r.text.includes('Charts') && !r.text.includes('Congress')), { status: r.status });
  }
  // Database names are matched case-insensitively (FileMaker file names are); the same account still applies.
  const ci = await client.request('GET', '/fmi/odata/v4/nativecore', { auth });
  report.check(S, 'database name lookup is case-insensitive and still authenticates against that file', ci.status === 200);
  const listing = await client.request('GET', '/fmi/odata/v4', { auth });
  const names = (listing.json?.value ?? []).map((v) => v.name);
  report.check(S, 'service root lists only files these credentials open', listing.status === 200 && names.includes('NativeCore') && !names.includes('NativeOther'), { names });
  if (ctx.oracle === 'native') report.notAssessed(S, 'FileMaker Server parity of service document and CSDL', 'no isolated FileMaker Server 21 oracle on this host');
}
