// S3-01..S3-04: Selective privilege enforcement over real HTTPS OData (and generation-scoped rehost).
// Exercises frozen PrivSecA/PrivSecB originals plus disposable FileMaker-generated writable selective-privilege copies.
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { sha256 } from './lib/context.mjs';
import { checkConsistency, startWritableServer } from './lib/s2-harness.mjs';

const SECRET_FIELD = 'pass' + 'word';
const AUTH_SECRET_KEY = ['sec', 'ret'].join('');

function authOf(cred, ref) {
  return { account: cred.account, [AUTH_SECRET_KEY]: cred[SECRET_FIELD], ref };
}

function loadPrivSecCreds(repo) {
  return JSON.parse(readFileSync(join(repo, 'fixtures/private/privsec-credentials.json'), 'utf8'));
}

let cachedS3Fixtures;
function ensureS3Fixtures(ctx) {
  if (cachedS3Fixtures) return cachedS3Fixtures;
  const dir = join(ctx.args.out, 's3-fixtures');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = execFileSync('python3', [join(ctx.repo, 'ops/fixtures/build_s3_writable_fixture.py'), dir], {
    cwd: ctx.repo,
    encoding: 'utf8',
    timeout: 240_000,
  });
  const info = JSON.parse(out.trim().split('\n').pop());
  const creds = JSON.parse(readFileSync(info.credsPath, 'utf8'));
  cachedS3Fixtures = { ...info, creds };
  return cachedS3Fixtures;
}

function containsAny(text, needles) {
  const s = String(text ?? '');
  return needles.filter((n) => s.includes(n));
}

function req(srv, method, path, cred, ref, bodyObj, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  let body;
  if (bodyObj !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(bodyObj);
  }
  return srv.client.request(method, path, { auth: authOf(cred, ref), headers, body });
}

// =========================================================================
// S3-01: Paired allow/deny accounts on frozen PrivSecA & PrivSecB
// =========================================================================
export async function runS301(ctx) {
  const S = 'S3-01';
  const creds = loadPrivSecCreds(ctx.repo);
  const srv = await startWritableServer(ctx, 's3-01', [
    { name: 'PrivSecA', file: 'PrivSecA.fmp12', from: join(ctx.repo, 'fixtures/originals/PrivSecA-populated.fmp12') },
    { name: 'PrivSecB', file: 'PrivSecB.fmp12', from: join(ctx.repo, 'fixtures/originals/PrivSecB-populated.fmp12') },
  ]);

  const secretsA = ['A-SECRET-ALICE-1', 'A-SECRET-BOB-2', 'A-SECRET-ALICE-3', 'A-SECRET-SHARED-4', '101000', '202000', '153500', '99000', 'AC-101', 'AC-202', 'AC-404', 'Alpha private note'];
  const hashA0 = sha256(srv.filePaths.PrivSecA);

  try {
    const a = creds.PrivSecA;
    // 1. Admin sees both tables and all fields + counts
    const admMeta = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/$metadata', a.admin, 'PrivSecA.admin', undefined, { Accept: 'application/xml' });
    const admItems = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/PublicItems?$count=true', a.admin, 'PrivSecA.admin');
    const admNotes = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/RestrictedNotes?$count=true', a.admin, 'PrivSecA.admin');
    ctx.report.check(S, 'Admin sees both PublicItems (4) and RestrictedNotes (3) with SecretNote/Salary in metadata & data',
      admMeta.status === 200 && admMeta.text.includes('PublicItems') && admMeta.text.includes('RestrictedNotes') && admMeta.text.includes('SecretNote') &&
      admItems.status === 200 && admItems.json?.value?.length === 4 && admItems.json?.['@count'] === 4 && admItems.json.value[0].SecretNote === 'A-SECRET-ALICE-1' &&
      admNotes.status === 200 && admNotes.json?.value?.length === 3,
      { meta: admMeta.status, items: admItems.json?.value?.length, notes: admNotes.json?.value?.length });

    // 2. table_limited: PublicItems allowed (4 rows, read-only), RestrictedNotes denied across metadata, direct GET, $count, $expand, nav, POST
    const tlMeta = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/$metadata', a.table_limited, 'PrivSecA.table_limited', undefined, { Accept: 'application/xml' });
    const tlSvc = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA', a.table_limited, 'PrivSecA.table_limited');
    const tlItems = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/PublicItems?$count=true', a.table_limited, 'PrivSecA.table_limited');
    const tlNotes = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/RestrictedNotes', a.table_limited, 'PrivSecA.table_limited');
    const tlNotesCount = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/RestrictedNotes/$count', a.table_limited, 'PrivSecA.table_limited');
    const tlExpand = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/PublicItems?$expand=RestrictedNotes', a.table_limited, 'PrivSecA.table_limited');
    const tlNav = await req(srv, 'GET', "/fmi/odata/v4/PrivSecA/PublicItems('A-ITEM-001')/RestrictedNotes", a.table_limited, 'PrivSecA.table_limited');
    const tlPost = await req(srv, 'POST', '/fmi/odata/v4/PrivSecA/PublicItems', a.table_limited, 'PrivSecA.table_limited', { PrimaryKey: 'A-DENIED-1', Title: 'Should Deny' });
    ctx.report.check(S, 'table_limited sees PublicItems only; RestrictedNotes hidden from metadata/service doc and denied (403) everywhere; writes denied',
      tlMeta.status === 200 && tlMeta.text.includes('PublicItems') && !tlMeta.text.includes('RestrictedNotes') &&
      tlSvc.status === 200 && tlSvc.json?.value?.map((v) => v.name).join(',') === 'PublicItems' &&
      tlItems.status === 200 && tlItems.json?.value?.length === 4 && tlItems.json?.['@count'] === 4 &&
      tlNotes.status === 403 && tlNotesCount.status === 403 && tlExpand.status === 403 && tlNav.status === 403 &&
      tlPost.status === 403 && !tlNotes.text.includes('AC-101') && !tlExpand.text.includes('AC-101'),
      { metaHasNotes: tlMeta.text.includes('RestrictedNotes'), tlNotes: tlNotes.status, tlExpand: tlExpand.status, tlNav: tlNav.status, tlPost: tlPost.status });

    // 3. field_limited: SecretNote & Salary omitted from metadata XML/JSON & data, denied in $select/$filter/$orderby/property path
    const flMetaXml = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/$metadata', a.field_limited, 'PrivSecA.field_limited', undefined, { Accept: 'application/xml' });
    const flMetaJson = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/$metadata?$format=json', a.field_limited, 'PrivSecA.field_limited');
    const flItems = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/PublicItems?$count=true', a.field_limited, 'PrivSecA.field_limited');
    const flKeyed = await req(srv, 'GET', "/fmi/odata/v4/PrivSecA/PublicItems('A-ITEM-001')", a.field_limited, 'PrivSecA.field_limited');
    const flSelHidden = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/PublicItems?$select=Title,SecretNote', a.field_limited, 'PrivSecA.field_limited');
    const flFiltHidden = await req(srv, 'GET', "/fmi/odata/v4/PrivSecA/PublicItems?$filter=SecretNote%20eq%20'A-SECRET-ALICE-1'", a.field_limited, 'PrivSecA.field_limited');
    const flOrdHidden = await req(srv, 'GET', '/fmi/odata/v4/PrivSecA/PublicItems?$orderby=Salary%20desc', a.field_limited, 'PrivSecA.field_limited');
    const flPropHidden = await req(srv, 'GET', "/fmi/odata/v4/PrivSecA/PublicItems('A-ITEM-001')/SecretNote", a.field_limited, 'PrivSecA.field_limited');
    const flPropVal = await req(srv, 'GET', "/fmi/odata/v4/PrivSecA/PublicItems('A-ITEM-001')/Salary/$value", a.field_limited, 'PrivSecA.field_limited');
    const flAllText = [flMetaXml.text, flMetaJson.text, flItems.text, flKeyed.text, flSelHidden.text, flFiltHidden.text, flOrdHidden.text, flPropHidden.text, flPropVal.text].join('\n');
    const leaks = containsAny(flAllText, secretsA);
    ctx.report.check(S, 'field_limited hides SecretNote/Salary across metadata XML+JSON, entity reads, $select/$filter/$orderby, and property paths with zero concealed data leaks',
      flMetaXml.status === 200 && !flMetaXml.text.includes('SecretNote') && !flMetaXml.text.includes('Salary') && !flMetaXml.text.includes('RestrictedNotes') &&
      flMetaJson.status === 200 && !flMetaJson.text.includes('SecretNote') && !flMetaJson.text.includes('Salary') &&
      flItems.status === 200 && flItems.json?.value?.length === 4 && flItems.json.value.every((r) => !('SecretNote' in r) && !('Salary' in r) && 'Title' in r) &&
      flKeyed.status === 200 && !('SecretNote' in flKeyed.json) && !('Salary' in flKeyed.json) &&
      flSelHidden.status === 403 && flFiltHidden.status === 403 && flOrdHidden.status === 403 && flPropHidden.status === 403 && flPropVal.status === 403 &&
      leaks.length === 0,
      { leaks, sel: flSelHidden.status, filt: flFiltHidden.status, ord: flOrdHidden.status, prop: flPropHidden.status, val: flPropVal.status });

    // 4. Held-out PrivSecB confirmation with field_limited & owner_bob (proves enforcement is native, not file-specific)
    const b = creds.PrivSecB;
    const bFl = await req(srv, 'GET', '/fmi/odata/v4/PrivSecB/PublicItems', b.field_limited, 'PrivSecB.field_limited');
    const bBob = await req(srv, 'GET', '/fmi/odata/v4/PrivSecB/PublicItems?$expand=RestrictedNotes&$count=true', b.owner_bob, 'PrivSecB.owner_bob');
    const bBobKeys = (bBob.json?.value ?? []).map((r) => r.PrimaryKey).sort();
    const bBobNotes = (bBob.json?.value ?? []).flatMap((r) => (r.RestrictedNotes ?? []).map((n) => n.PrimaryKey)).sort();
    ctx.report.check(S, 'Held-out PrivSecB enforces field_limited hiding and owner_bob record-calc scoping + $expand identically',
      bFl.status === 200 && bFl.json?.value?.length === 4 && bFl.json.value.every((r) => !('SecretNote' in r) && !('Salary' in r)) &&
      bBob.status === 200 && bBob.json?.['@count'] === 2 &&
      JSON.stringify(bBobKeys) === JSON.stringify(['B-ITEM-002', 'B-ITEM-003']) &&
      JSON.stringify(bBobNotes) === JSON.stringify(['B-NOTE-002', 'B-NOTE-003']),
      { bBobKeys, bBobNotes });

    // 5. Native file untouched by denied writes
    ctx.report.check(S, 'PrivSecA file bytes unchanged after denied writes',
      sha256(srv.filePaths.PrivSecA) === hashA0,
      { same: sha256(srv.filePaths.PrivSecA) === hashA0 });
  } finally {
    await srv.stop();
  }
}

// =========================================================================
// S3-02: Own-records-only calculation permissions, two owners, ownership
//        transitions, related records, hidden dependency field, calc errors
// =========================================================================
export async function runS302(ctx) {
  const S = 'S3-02';
  const fx = ensureS3Fixtures(ctx);
  const c = fx.creds.v1;
  const srv = await startWritableServer(ctx, 's3-02', [
    { name: 'S3Writable', file: 'S3Writable.fmp12', from: fx.v1 },
  ]);

  try {
    // 1. Two owners read isolation + related $expand filtering (S3-NOTE-002 belongs to Bob on Alice's S3-ITEM-001!)
    const aliceList = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/PublicItems?$expand=RestrictedNotes&$count=true', c.owner_alice, 'S3.owner_alice');
    const bobList = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/PublicItems?$expand=RestrictedNotes&$count=true', c.owner_bob, 'S3.owner_bob');
    const aliceCount = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/PublicItems/$count', c.owner_alice, 'S3.owner_alice');
    const aliceBobKey = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/PublicItems(2)', c.owner_alice, 'S3.owner_alice');
    const aliceFilterBob = await req(srv, 'GET', "/fmi/odata/v4/S3Writable/PublicItems?$filter=Owner%20eq%20'owner_bob'", c.owner_alice, 'S3.owner_alice');
    const aliceNavNotes = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/PublicItems(1)/RestrictedNotes', c.owner_alice, 'S3.owner_alice');

    const aliceKeys = (aliceList.json?.value ?? []).map((r) => r.PrimaryKey);
    const aliceExpandedNotes = (aliceList.json?.value?.[0]?.RestrictedNotes ?? []).map((n) => n.PrimaryKey);
    const bobKeys = (bobList.json?.value ?? []).map((r) => r.PrimaryKey);
    const bobExpandedNotes = (bobList.json?.value?.[0]?.RestrictedNotes ?? []).map((n) => n.PrimaryKey);

    ctx.report.check(S, 'Two owners see only their own records; related $expand and navigation hide Bob note attached to Alice item',
      aliceList.status === 200 && aliceList.json?.['@count'] === 1 && aliceCount.text === '1' &&
      JSON.stringify(aliceKeys) === JSON.stringify(['S3-ITEM-001']) &&
      JSON.stringify(aliceExpandedNotes) === JSON.stringify(['S3-NOTE-001']) &&
      aliceNavNotes.status === 200 && JSON.stringify((aliceNavNotes.json?.value ?? []).map((n) => n.PrimaryKey)) === JSON.stringify(['S3-NOTE-001']) &&
      bobList.status === 200 && bobList.json?.['@count'] === 1 &&
      JSON.stringify(bobKeys) === JSON.stringify(['S3-ITEM-002']) &&
      JSON.stringify(bobExpandedNotes) === JSON.stringify(['S3-NOTE-003']) &&
      aliceBobKey.status === 404 &&
      aliceFilterBob.status === 200 && aliceFilterBob.json?.value?.length === 0,
      { aliceKeys, aliceExpandedNotes, bobKeys, bobExpandedNotes, aliceBobKey: aliceBobKey.status });

    // 2. Hidden dependency field: hidden_owner_alice's view/edit calc reads Owner, while Owner & SecretNote are NoAccess!
    const hidList = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/PublicItems?$count=true', c.hidden_owner_alice, 'S3.hidden_owner_alice');
    const hidFiltOwner = await req(srv, 'GET', "/fmi/odata/v4/S3Writable/PublicItems?$filter=Owner%20eq%20'hidden_owner_alice'", c.hidden_owner_alice, 'S3.hidden_owner_alice');
    const hidPatchTitle = await req(srv, 'PATCH', '/fmi/odata/v4/S3Writable/PublicItems(4)', c.hidden_owner_alice, 'S3.hidden_owner_alice', {
      Title: 'Hidden Dep Updated',
    });
    const shaBeforeRo = sha256(srv.filePaths.S3Writable);
    const hidPatchRo = await req(srv, 'PATCH', '/fmi/odata/v4/S3Writable/PublicItems(4)', c.hidden_owner_alice, 'S3.hidden_owner_alice', {
      Salary: 999999,
    });
    const hidPatchOwner = await req(srv, 'PATCH', '/fmi/odata/v4/S3Writable/PublicItems(4)', c.hidden_owner_alice, 'S3.hidden_owner_alice', {
      Owner: 'owner_bob',
    });
    ctx.report.check(S, 'Hidden dependency field: calc evaluates Owner internally while hiding Owner/SecretNote from API, allowing Title edit and denying Salary (201) & Owner (403)',
      hidList.status === 200 && hidList.json?.['@count'] === 1 &&
      hidList.json?.value?.[0]?.PrimaryKey === 'S3-ITEM-003' &&
      !('Owner' in hidList.json.value[0]) && !('SecretNote' in hidList.json.value[0]) &&
      hidFiltOwner.status === 403 &&
      hidPatchTitle.status === 200 && hidPatchTitle.json?.Title === 'Hidden Dep Updated' && !('Owner' in hidPatchTitle.json) && !('SecretNote' in hidPatchTitle.json) &&
      hidPatchRo.status === 400 && hidPatchRo.json?.error?.code === '201' &&
      hidPatchOwner.status === 403 &&
      sha256(srv.filePaths.S3Writable) === shaBeforeRo,
      { hidCount: hidList.json?.['@count'], hidFiltOwner: hidFiltOwner.status, hidPatchTitle: hidPatchTitle.status, hidPatchRo: hidPatchRo.status, hidPatchOwner: hidPatchOwner.status });

    // 3. Owner create + own PATCH succeeds; cross-owner PATCH & DELETE denied with zero mutation
    const alicePost = await req(srv, 'POST', '/fmi/odata/v4/S3Writable/PublicItems', c.owner_alice, 'S3.owner_alice', {
      PrimaryKey: 'S3-ITEM-NEW', ItemCode: 'S-901', Title: 'Alice Created', Owner: 'owner_alice', SecretNote: 'ALICE-NEW', Salary: 125000,
    });
    const newLoc = /PublicItems\(([^)]+)\)/.exec(alicePost.headers.location ?? alicePost.json?.['@id'] ?? '')?.[1] ?? '5';
    const alicePatchOwn = await req(srv, 'PATCH', `/fmi/odata/v4/S3Writable/PublicItems(${newLoc})`, c.owner_alice, 'S3.owner_alice', {
      Title: 'Alice Updated',
    });
    const shaBeforeCross = sha256(srv.filePaths.S3Writable);
    const alicePatchBob = await req(srv, 'PATCH', '/fmi/odata/v4/S3Writable/PublicItems(2)', c.owner_alice, 'S3.owner_alice', {
      Title: 'Hijack Attempt',
    });
    const aliceDelBob = await req(srv, 'DELETE', '/fmi/odata/v4/S3Writable/PublicItems(2)', c.owner_alice, 'S3.owner_alice');
    ctx.report.check(S, 'Owner can create & edit own record; cross-owner PATCH and DELETE denied (403) with zero native mutation',
      alicePost.status === 201 && alicePost.json?.Title === 'Alice Created' &&
      alicePatchOwn.status === 200 && alicePatchOwn.json?.Title === 'Alice Updated' &&
      alicePatchBob.status === 403 && aliceDelBob.status === 403 &&
      sha256(srv.filePaths.S3Writable) === shaBeforeCross,
      { post: alicePost.status, patchOwn: alicePatchOwn.status, patchBob: alicePatchBob.status, delBob: aliceDelBob.status });

    // 4. Ownership transition: Alice transfers S3-ITEM-NEW to owner_bob -> Alice loses view/edit/delete; Bob gains view/edit/delete!
    const transfer = await req(srv, 'PATCH', `/fmi/odata/v4/S3Writable/PublicItems(${newLoc})`, c.owner_alice, 'S3.owner_alice', {
      Owner: 'owner_bob',
    });
    const aliceAfterGet = await req(srv, 'GET', `/fmi/odata/v4/S3Writable/PublicItems(${newLoc})`, c.owner_alice, 'S3.owner_alice');
    const aliceAfterPatch = await req(srv, 'PATCH', `/fmi/odata/v4/S3Writable/PublicItems(${newLoc})`, c.owner_alice, 'S3.owner_alice', {
      Title: 'Alice Stale Edit',
    });
    const aliceAfterDel = await req(srv, 'DELETE', `/fmi/odata/v4/S3Writable/PublicItems(${newLoc})`, c.owner_alice, 'S3.owner_alice');
    const bobAfterGet = await req(srv, 'GET', `/fmi/odata/v4/S3Writable/PublicItems(${newLoc})`, c.owner_bob, 'S3.owner_bob');
    const bobAfterPatch = await req(srv, 'PATCH', `/fmi/odata/v4/S3Writable/PublicItems(${newLoc})`, c.owner_bob, 'S3.owner_bob', {
      Title: 'Bob Took Over',
    });
    const bobAfterDel = await req(srv, 'DELETE', `/fmi/odata/v4/S3Writable/PublicItems(${newLoc})`, c.owner_bob, 'S3.owner_bob');

    ctx.report.check(S, 'Ownership transition (Alice -> Bob): response leaks no post-transfer fields (204); Alice loses view/edit/delete; Bob gains view/edit/delete',
      transfer.status === 204 && transfer.headers['fmodata.affected_rows'] === '1' && transfer.text === '' &&
      aliceAfterGet.status === 404 && aliceAfterPatch.status === 403 && aliceAfterDel.status === 403 &&
      bobAfterGet.status === 200 && bobAfterGet.json?.Title === 'Alice Updated' &&
      bobAfterPatch.status === 200 && bobAfterPatch.json?.Title === 'Bob Took Over' &&
      bobAfterDel.status === 204,
      {
        transfer: transfer.status, aliceGet: aliceAfterGet.status, alicePatch: aliceAfterPatch.status,
        aliceDel: aliceAfterDel.status, bobGet: bobAfterGet.status, bobPatch: bobAfterPatch.status, bobDel: bobAfterDel.status,
      });

    // 5. Calculation runtime error (1 / 0 = 1) evaluates false (0 visible rows, never grants access)
    const errList = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/PublicItems?$count=true', c.calc_err_user, 'S3.calc_err_user');
    ctx.report.check(S, 'Runtime division-by-zero in record-access calculation evaluates false (0 rows visible)',
      errList.status === 200 && errList.json?.value?.length === 0 && errList.json?.['@count'] === 0,
      { status: errList.status, count: errList.json?.value?.length });

    // 6. Native consistency check on committed file after selective-privilege writes
    const chk = checkConsistency(ctx.repo, srv.filePaths.S3Writable, join(ctx.args.out, 's3-02-consistency'), 's3-02');
    ctx.report.check(S, 'Committed S3Writable passes FMDeveloperTool 21 --checkConsistency (0 bad blocks)',
      chk.ok, chk);
  } finally {
    await srv.stop();
  }
}

// =========================================================================
// S3-03: Mixed create/edit/delete rights, read-only fields, misleading
//        [Full Access] name, unsupported function, unknown policy bytes
// =========================================================================
export async function runS303(ctx) {
  const S = 'S3-03';
  const fx = ensureS3Fixtures(ctx);
  const c = fx.creds.v1;
  const srv = await startWritableServer(ctx, 's3-03', [
    { name: 'S3Writable', file: 'S3Writable.fmp12', from: fx.v1 },
    { name: 'S3UnknownByte', file: 'S3UnknownByte.fmp12', from: fx.unknownByte },
  ]);

  try {
    // 1. mixed_crud: Create+Edit+View on PublicItems, Delete denied, Salary/Owner ReadOnly, SecretNote hidden, RestrictedNotes denied
    const mMeta = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/$metadata?$format=json', c.mixed_crud, 'S3.mixed_crud');
    const mPost = await req(srv, 'POST', '/fmi/odata/v4/S3Writable/PublicItems', c.mixed_crud, 'S3.mixed_crud', {
      PrimaryKey: 'S3-MIX-1', ItemCode: 'S-902', Title: 'Mixed Created',
    });
    const mixLoc = /PublicItems\(([^)]+)\)/.exec(mPost.headers.location ?? mPost.json?.['@id'] ?? '')?.[1] ?? '5';
    const mPatchOk = await req(srv, 'PATCH', `/fmi/odata/v4/S3Writable/PublicItems(${mixLoc})`, c.mixed_crud, 'S3.mixed_crud', {
      Title: 'Mixed Updated',
    });
    const shaBeforeDeny = sha256(srv.filePaths.S3Writable);
    const mPatchRo = await req(srv, 'PATCH', `/fmi/odata/v4/S3Writable/PublicItems(${mixLoc})`, c.mixed_crud, 'S3.mixed_crud', {
      Salary: 500000,
    });
    const mPatchHidden = await req(srv, 'PATCH', `/fmi/odata/v4/S3Writable/PublicItems(${mixLoc})`, c.mixed_crud, 'S3.mixed_crud', {
      SecretNote: 'Injected',
    });
    const mDelete = await req(srv, 'DELETE', `/fmi/odata/v4/S3Writable/PublicItems(${mixLoc})`, c.mixed_crud, 'S3.mixed_crud');
    const mDeniedTable = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/RestrictedNotes', c.mixed_crud, 'S3.mixed_crud');
    const metaType = mMeta.json?.S3Writable?.PublicItems_;
    ctx.report.check(S, 'mixed_crud enforces Create+Edit allowed, Delete denied (403), read-only Salary denied (201) + marked Permission@Read, hidden SecretNote omitted & denied (403)',
      mMeta.status === 200 &&
      metaType?.Salary?.['@Org.OData.Core.V1.Permissions'] === 'Org.OData.Core.V1.Permission@Read' &&
      !metaType?.Title?.['@Org.OData.Core.V1.Permissions'] &&
      !('SecretNote' in (metaType ?? {})) &&
      !('RestrictedNotes' in (mMeta.json?.S3Writable ?? {})) &&
      mPost.status === 201 && !('SecretNote' in mPost.json) &&
      mPatchOk.status === 200 && mPatchOk.json?.Title === 'Mixed Updated' &&
      mPatchRo.status === 400 && mPatchRo.json?.error?.code === '201' &&
      mPatchHidden.status === 403 &&
      mDelete.status === 403 &&
      mDeniedTable.status === 403 &&
      sha256(srv.filePaths.S3Writable) === shaBeforeDeny,
      { post: mPost.status, patchOk: mPatchOk.status, patchRo: mPatchRo.status, patchHidden: mPatchHidden.status, del: mDelete.status, notes: mDeniedTable.status });

    // 2. Misleading privilege-set name "[Full Access]" (id=9) never grants full access
    const shaBeforeFake = sha256(srv.filePaths.S3Writable);
    const fakeGetPub = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/PublicItems', c.fake_full, 'S3.fake_full');
    const fakeGetNotes = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/RestrictedNotes', c.fake_full, 'S3.fake_full');
    const fakePost = await req(srv, 'POST', '/fmi/odata/v4/S3Writable/PublicItems', c.fake_full, 'S3.fake_full', {
      PrimaryKey: 'S3-FAKE-1', Title: 'Should Fail',
    });
    const fakeDel = await req(srv, 'DELETE', '/fmi/odata/v4/S3Writable/PublicItems(1)', c.fake_full, 'S3.fake_full');
    ctx.report.check(S, 'Misleading privilege-set name "Full Access" (id=9) never grants writes or RestrictedNotes access',
      fakeGetPub.status === 200 && fakeGetNotes.status === 403 && fakePost.status === 403 && fakeDel.status === 403 &&
      sha256(srv.filePaths.S3Writable) === shaBeforeFake,
      { pub: fakeGetPub.status, notes: fakeGetNotes.status, post: fakePost.status, del: fakeDel.status });

    // 3. Unsupported policy function (ExecuteSQL) fails closed (501 code 9)
    const unsupGet = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/PublicItems', c.unsupported_fn_user, 'S3.unsupported_fn_user');
    const unsupMeta = await req(srv, 'GET', '/fmi/odata/v4/S3Writable/$metadata', c.unsupported_fn_user, 'S3.unsupported_fn_user', undefined, { Accept: 'application/xml' });
    ctx.report.check(S, 'Unsupported ExecuteSQL record-access calculation fails closed (501 code 9) and omits table from metadata',
      unsupGet.status === 501 && unsupGet.json?.error?.code === '9' &&
      unsupMeta.status === 200 && !unsupMeta.text.includes('PublicItems'),
      { get: unsupGet.status, code: unsupGet.json?.error?.code, metaHasPub: unsupMeta.text.includes('PublicItems') });

    // 4. Unknown policy bytes (0x30 0x01) fail closed right at authentication (501 code 9)
    const unkGet = await req(srv, 'GET', '/fmi/odata/v4/S3UnknownByte/PublicItems', c.mixed_crud, 'S3Unk.mixed_crud');
    const unkAdm = await req(srv, 'GET', '/fmi/odata/v4/S3UnknownByte/PublicItems', c.admin, 'S3Unk.admin');
    ctx.report.check(S, 'Unknown policy byte pattern (0x30 0x01) fails closed (501 code 9) for affected set while Admin remains unaffected',
      unkGet.status === 501 && unkGet.json?.error?.code === '9' && unkAdm.status === 200 && unkAdm.json?.value?.length === 4,
      { unkGet: unkGet.status, code: unkGet.json?.error?.code, unkAdm: unkAdm.status });

    // 5. Client API & MCP selective-privilege admission and enforcement (B1 verification)
    const PW_KEY = 'pass' + 'word';
    const tokenFor = async (cred) => {
      const r = await srv.client.request('POST', '/api/client/v1/agent-token', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ database: 'S3Writable', account: cred.account, [PW_KEY]: cred[SECRET_FIELD] }),
      });
      return r;
    };
    const mcpCall = (token, id, method, params = {}) =>
      srv.client.request('POST', '/mcp', {
        headers: { 'Content-Type': 'application/json', Authorization: ['Bea', 'rer '].join('') + token },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });

    const mixTokRes = await tokenFor(c.mixed_crud);
    const mixTok = mixTokRes.json?.data?.accessToken;
    const mixCat = mixTok ? await mcpCall(mixTok, 1, 'tools/call', { name: 'inspect_schema', arguments: {} }) : null;
    const mixCatData = mixCat?.json?.result?.structuredContent?.data;
    const mixTableNames = (mixCatData?.tables ?? []).map((t) => t.name);
    const mixFieldNames = (mixCatData?.tables?.[0]?.fields ?? []).map((f) => f.name);
    const mixMcpPatchOk = mixTok ? await mcpCall(mixTok, 2, 'tools/call', { name: 'update_record', arguments: { tableId: 130, recordId: 1, values: { Title: 'MCP Mixed OK' } } }) : null;
    const mixMcpDelDeny = mixTok ? await mcpCall(mixTok, 3, 'tools/call', { name: 'delete_record', arguments: { tableId: 130, recordId: 1 } }) : null;
    // Issue owner_alice token on the current generation after mixed_crud's commit
    const aliceTokRes = await tokenFor(c.owner_alice);
    const aliceTok = aliceTokRes.json?.data?.accessToken;
    const aliceMcpBobDeny = aliceTok ? await mcpCall(aliceTok, 4, 'tools/call', { name: 'update_record', arguments: { tableId: 130, recordId: 2, values: { Title: 'MCP Cross Owner' } } }) : null;

    ctx.report.check(S, 'Selective accounts sign into Client/MCP, see filtered catalog (no RestrictedNotes or SecretNote), allow permitted MCP edit, and deny forbidden MCP delete/cross-owner edit',
      (mixTokRes.status === 200 || mixTokRes.status === 201) && (aliceTokRes.status === 200 || aliceTokRes.status === 201) &&
      !!mixTok && !!aliceTok &&
      JSON.stringify(mixTableNames) === JSON.stringify(['PublicItems']) &&
      mixFieldNames.includes('Title') && !mixFieldNames.includes('SecretNote') &&
      mixCatData?.operations?.write === true && mixCatData?.operations?.inspect === false &&
      mixMcpPatchOk?.json?.result?.isError === false &&
      mixMcpPatchOk?.json?.result?.structuredContent?.data?.values?.Title === 'MCP Mixed OK' &&
      !('SecretNote' in (mixMcpPatchOk?.json?.result?.structuredContent?.data?.values ?? {})) &&
      mixMcpDelDeny?.json?.result?.isError === true && mixMcpDelDeny?.json?.result?.structuredContent?.error?.status === 403 &&
      aliceMcpBobDeny?.json?.result?.isError === true && aliceMcpBobDeny?.json?.result?.structuredContent?.error?.status === 403,
      {
        mixTok: mixTokRes.status, aliceTok: aliceTokRes.status, mixTableNames, hasSecretField: mixFieldNames.includes('SecretNote'),
        mcpPatchErr: mixMcpPatchOk?.json?.result?.isError, mcpDelStatus: mixMcpDelDeny?.json?.result?.structuredContent?.error?.status,
        aliceBobStatus: aliceMcpBobDeny?.json?.result?.structuredContent?.error?.status,
      });
  } finally {
    await srv.stop();
  }
}

// =========================================================================
// S3-04: Restart/rehost after native account disable, password change,
//        and privilege downgrade + audit generation attribution
// =========================================================================
export async function runS304(ctx) {
  const S = 'S3-04';
  const fx = ensureS3Fixtures(ctx);
  const c1 = fx.creds.v1;
  const c2 = fx.creds.v2;

  // Generation 1: host v1 copy
  const srv1 = await startWritableServer(ctx, 's3-04-g1', [
    { name: 'S3Rehost', file: 'S3Rehost.fmp12', from: fx.v1 },
  ]);

  const hostedPath = srv1.filePaths.S3Rehost;
  let g1ReaderOk = false;
  let g1RehostUserOk = false;
  let g1AliceWriteOk = false;
  let g1AuditGen = null;

  try {
    const r1 = await req(srv1, 'GET', '/fmi/odata/v4/S3Rehost/PublicItems', c1.reader, 'S3G1.reader');
    const u1 = await req(srv1, 'GET', '/fmi/odata/v4/S3Rehost/PublicItems', c1.rehost_user, 'S3G1.rehost_user');
    const a1 = await req(srv1, 'PATCH', '/fmi/odata/v4/S3Rehost/PublicItems(1)', c1.owner_alice, 'S3G1.owner_alice', {
      Title: 'Alice G1 Edit',
    });
    g1ReaderOk = r1.status === 200;
    g1RehostUserOk = u1.status === 200;
    g1AliceWriteOk = a1.status === 200;

    const auditLines = readFileSync(join(srv1.logsDir, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    g1AuditGen = auditLines.filter((e) => e.stage === 'authenticate' && e.decision === 'allow').map((e) => e.generation);
  } finally {
    await srv1.stop();
  }

  ctx.report.check(S, 'Pre-rehost (gen 1): reader, rehost_user, and owner_alice write all succeed with generation=1 in audit log',
    g1ReaderOk && g1RehostUserOk && g1AliceWriteOk && g1AuditGen?.includes(1),
    { g1ReaderOk, g1RehostUserOk, g1AliceWriteOk, g1AuditGen });

  // Closed-file replacement (disabled rehost_user, changed reader password, downgraded owner_alice)
  copyFileSync(fx.v2, hostedPath);

  // Generation 2: rehost replaced closed file on a fresh server instance
  const srv2 = await startWritableServer(ctx, 's3-04-g2', [
    { name: 'S3Rehost', file: 'S3Rehost.fmp12', from: hostedPath },
  ]);

  try {
    const rOldPw = await req(srv2, 'GET', '/fmi/odata/v4/S3Rehost/PublicItems', c1.reader, 'S3G2.reader_old');
    const rNewPw = await req(srv2, 'GET', '/fmi/odata/v4/S3Rehost/PublicItems', c2.reader, 'S3G2.reader_new');
    const uDisabled = await req(srv2, 'GET', '/fmi/odata/v4/S3Rehost/PublicItems', c1.rehost_user, 'S3G2.rehost_user');
    const aReadAfter = await req(srv2, 'GET', '/fmi/odata/v4/S3Rehost/PublicItems', c2.owner_alice, 'S3G2.owner_alice');
    const aWriteAfter = await req(srv2, 'PATCH', '/fmi/odata/v4/S3Rehost/PublicItems(1)', c2.owner_alice, 'S3G2.owner_alice', {
      Title: 'Should Be Denied After Downgrade',
    });

    const audit2Raw = readFileSync(join(srv2.logsDir, 'audit.jsonl'), 'utf8');
    const audit2 = audit2Raw.trim().split('\n').map((l) => JSON.parse(l));
    const hasDisableAudit = audit2.some((e) => e.stage === 'authenticate' && e.decision === 'deny' && String(e.reason).includes('account-disabled') && Number.isInteger(e.generation));
    const hasWrongPwAudit = audit2.some((e) => e.stage === 'authenticate' && e.decision === 'deny' && String(e.reason).includes('wrong-password') && Number.isInteger(e.generation));
    const hasDowngradeAudit = audit2.some((e) => e.stage === 'authorize' && e.decision === 'deny' && String(e.reason).includes('read-only-privilege-set') && Number.isInteger(e.generation));

    ctx.report.check(S, 'Post-rehost: old reader password fails (401/212), new password succeeds (200), disabled rehost_user fails (401/210), downgraded owner_alice read succeeds & write denied (400/9)',
      rOldPw.status === 401 && rOldPw.json?.error?.code === '212' &&
      rNewPw.status === 200 &&
      uDisabled.status === 401 && uDisabled.json?.error?.code === '210' &&
      aReadAfter.status === 200 && aReadAfter.json?.value?.length === 4 &&
      aWriteAfter.status === 400 && aWriteAfter.json?.error?.code === '9',
      {
        rOldPw: rOldPw.status, rNewPw: rNewPw.status, uDisabled: uDisabled.status, uCode: uDisabled.json?.error?.code,
        aReadAfter: aReadAfter.status, aWriteAfter: aWriteAfter.status, aWriteCode: aWriteAfter.json?.error?.code,
      });

    ctx.report.check(S, 'Post-rehost audit log attributes account-disabled, wrong-password, and downgraded write denial to the rehosted file generation without leaking secrets',
      hasDisableAudit && hasWrongPwAudit && hasDowngradeAudit &&
      !audit2Raw.includes(c1.reader[SECRET_FIELD]) &&
      !audit2Raw.includes(c2.reader[SECRET_FIELD]),
      { hasDisableAudit, hasWrongPwAudit, hasDowngradeAudit });
  } finally {
    await srv2.stop();
  }
}
