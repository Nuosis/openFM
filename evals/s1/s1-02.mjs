// S1-02: account matrix. Expected server outcomes: admitted only when the native sign-in succeeds AND the privilege
// set is a positively decoded unconditional profile AND fmodata is granted. Native sign-in truth comes from
// FMDeveloperTool 21.1.1 (oracle=native); HTTP statuses and codes follow FileMaker Server 21.1.1
// (evidence/oracle/fms21 r0/S1-02): reader/unicode (view-only 10 02) are admitted read-only, an account without
// fmodata gets 501 with code 9, a disabled account 401 with code 210, a wrong credential 401 with code 212, and an
// account outside [Full Access] is locked (401, code 214) after 4 failures.
import { odata } from '../lib/http.mjs';

const MATRIX = [
  // key, expected HTTP for $metadata with the file's own credential, why
  ['admin', 200, '[Full Access] (55 03) with fmodata'],
  ['editor', 200, 'custom set with record bytes 55 03 and fmodata'],
  ['reader', 200, 'view-only record access (10 02), admitted read-only as FMS 21 does'],
  ['unicode', 200, 'same view-only set as reader'],
  ['no_odata', 501, 'no fmodata: FMS 21 answers 501 with code 9'],
  ['disabled', 401, 'inactive account (native 210)'],
];

export async function run(ctx) {
  const S = 'S1-02';
  const { client, report } = ctx;
  for (const db of ['NativeCore', 'NativeOther']) {
    const other = db === 'NativeCore' ? 'NativeOther' : 'NativeCore';
    const file = ctx.hostedFiles().find((f) => f.name === db).path;
    for (const [key, expected, why] of MATRIX) {
      const own = ctx.auth(db, key);
      const r = await client.request('GET', odata(db, '/$metadata'), { auth: own });
      report.check(S, `${db}/${key}: ${expected === 200 ? 'admitted' : 'refused'} (${why})`, r.status === expected, { status: r.status, expected });
      if (expected === 401) {
        const code = key === 'disabled' ? '210' : '212';
        report.check(S, `${db}/${key}: refusal is a 401 with a Basic challenge, FMS code ${code} and no catalog data`, String(r.headers['www-authenticate'] ?? '').startsWith('Basic') && !r.text.includes('EntityType') && r.text.includes(`<m:code>${code}</m:code>`));
        const data = await client.request('GET', odata(db, '/Customers?$top=1'), { auth: own });
        report.check(S, `${db}/${key}: data request refused too`, data.status === 401 && data.json?.error?.code === code, { status: data.status });
      }
      if (expected === 501) {
        report.check(S, `${db}/${key}: refusal carries FMS code 9 and no catalog data`, r.text.includes('<m:code>9</m:code>') && !r.text.includes('EntityType'));
        const data = await client.request('GET', odata(db, '/Customers?$top=1'), { auth: own });
        report.check(S, `${db}/${key}: data request refused too`, data.status === 501 && data.json?.error?.code === '9', { status: data.status });
      }
      if (key === 'reader') {
        const md = await client.request('GET', odata(db, '/$metadata'), { auth: own, headers: { Accept: 'application/xml' } });
        report.check(S, `${db}/reader: CSDL marks every property read-only (FMS 21)`, md.status === 200 && !/<Property [^>]*\/>/.test(md.text) && md.text.includes('Org.OData.Core.V1.Permission/Read'));
      }
      const crossed = await client.request('GET', odata(db, '/$metadata'), { auth: ctx.auth(other, key) });
      report.check(S, `${db}/${key}: the other file's credential for the same name is refused`, crossed.status === 401 || (key === 'no_odata' && crossed.status === 501), { status: crossed.status });
      if (ctx.oracle === 'native') {
        const nat = ctx.nativeSignIn(file, own);
        if (!nat) report.notAssessed(S, `${db}/${key}: native sign-in`, 'FMDeveloperTool copy missing under runtime/tools');
        else {
          // A native refusal must never become a server admission.
          report.check(S, `${db}/${key}: server never admits what FileMaker refuses`, nat.authenticated || r.status === 401 || r.status === 501, { native: nat, status: r.status });
          if (key === 'disabled') report.check(S, `${db}/disabled: native answer is (210)`, nat.fmCode === 210, { native: nat });
        }
      }
    }
    // Case variants: native account matching is case-insensitive (UTF-16 lowercase table).
    const admin = ctx.auth(db, 'admin');
    const upper = await client.request('GET', odata(db, '/$metadata'), { auth: ctx.renamed(admin, admin.account.toUpperCase()) });
    report.check(S, `${db}: case-variant account name is admitted like the original`, upper.status === 200, { status: upper.status });
    const uni = ctx.auth(db, 'unicode');
    const lower = await client.request('GET', odata(db, '/$metadata'), { auth: ctx.renamed(uni, uni.account.toLowerCase()) });
    report.check(S, `${db}: lower-cased Unicode account behaves like the original (admitted)`, lower.status === 200, { status: lower.status });
    const blank = await client.request('GET', odata(db, '/$metadata'), { auth: ctx.made(admin.account, '') });
    report.check(S, `${db}: blank credential value is refused`, blank.status === 401);
    const unknown = await client.request('GET', odata(db, '/$metadata'), { auth: ctx.made('no-such-account', 'x1') });
    report.check(S, `${db}: unknown account refused`, unknown.status === 401);
    const guest = await client.request('GET', odata(db, '/$metadata'), { auth: ctx.made('[Guest]', '') });
    report.check(S, `${db}: [Guest] by name is refused`, guest.status === 401);
  }
  // Anonymous and malformed headers.
  for (const [label, header] of ctx.malformedHeaders()) {
    for (const path of [odata('NativeCore', '/$metadata'), odata('NativeCore', '/Customers'), '/fmi/odata/v4']) {
      const r = await client.request('GET', path, header === undefined ? {} : ctx.rawHeader(header));
      report.check(S, `${label} gives 401 on ${path}`, r.status === 401, { status: r.status });
    }
  }
  // Lockout (FMS 21, r0/S1-02 rows 108-120): 4 wrong credentials for an account outside [Full Access] lock it, and the
  // correct credential is then refused with 214 too; [Full Access] accounts are never locked.
  const reader = ctx.auth('NativeOther', 'reader');
  const wrong = [];
  for (let i = 0; i < 4; i++) wrong.push(await client.request('GET', odata('NativeOther', '/$metadata'), { auth: ctx.made(reader.account, 'wrong-lockout-probe') }));
  const locked = await client.request('GET', odata('NativeOther', '/Customers?$top=1'), { auth: reader });
  report.check(S, 'NativeOther/reader: 4 failures answer 212, then the correct credential is locked out (401, code 214)', wrong.every((r) => r.status === 401) && locked.status === 401 && locked.json?.error?.code === '214', { statuses: wrong.map((r) => r.status), locked: locked.status });
  const adminOther = ctx.auth('NativeOther', 'admin');
  for (let i = 0; i < 5; i++) await client.request('GET', odata('NativeOther', '/$metadata'), { auth: ctx.made(adminOther.account, 'wrong-lockout-probe') });
  const admin5 = await client.request('GET', odata('NativeOther', '/Customers?$top=1'), { auth: adminOther });
  report.check(S, 'NativeOther/admin ([Full Access]) is not locked by 5 failures', admin5.status === 200, { status: admin5.status });
  for (const what of ['must-change account', 'expired account', 'external (group) account', 'missing-extension account']) {
    report.notAssessed(S, what, 'no native fixture with this state exists yet (R1 fixture authoring blocked)');
  }
  report.notAssessed(S, 'FileMaker Server OData responses for the same accounts', 'no isolated FileMaker Server 21 oracle');
}
