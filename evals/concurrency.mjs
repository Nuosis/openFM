// S2-04: Optimistic concurrency (If-Match/ETag two-client PATCH race) and non-mutation guarantees
// on failed validation, denied writes, stale versions, and unsupported fields across two hosted files.
import { join } from 'node:path';
import { odata } from './lib/http.mjs';
import { checkConsistency, sha256, startWritableServer } from './lib/s2-harness.mjs';

const HELDOUT_SRC = 'fixtures/runs/s2-02-heldout-prep/source/HeldoutLedger.fmp12';
const NATIVECORE_SRC = 'fixtures/originals/NativeCore-fms-populated.fmp12';
const R6B_SRC = 'fixtures/runs/r6-b-prep/diagnosis-postseed-serial-commit-03/source/after.fmp12';
const CHARTS_SRC = 'runtime/hosting/Charts.fmp12';

export async function run(ctx) {
  const S = 'S2-04';
  const { report } = ctx;
  const adminLocal = ctx.made('Admin', '');
  const adminNC = ctx.auth('NativeCore', 'admin');
  const readerNC = ctx.auth('NativeCore', 'reader');

  const files = [
    { name: 'HeldoutLedger', file: 'HeldoutLedger.fmp12', from: join(ctx.repo, HELDOUT_SRC) },
    { name: 'NativeCore', file: 'NativeCore.fmp12', from: join(ctx.repo, NATIVECORE_SRC) },
    { name: 'R6BCommit', file: 'R6BCommit.fmp12', from: join(ctx.repo, R6B_SRC) },
  ];
  const hasCharts = !!ctx.hostedFiles().find((f) => f.name === 'Charts');
  if (hasCharts) {
    files.push({ name: 'Charts', file: 'Charts.fmp12', from: join(ctx.repo, CHARTS_SRC), devGrantFmodataToFullAccess: true });
  }

  const srv = await startWritableServer(ctx, 's204', files);
  try {
    // 1. Two-client concurrent PATCH race on HeldoutLedger/Books(3) with identical initial If-Match ETag
    const beforeGet = await srv.client.request('GET', odata('HeldoutLedger', '/Books(3)'), { auth: adminLocal });
    const otherGet = await srv.client.request('GET', odata('HeldoutLedger', '/Books(2)'), { auth: adminLocal });
    const ncShaBefore = sha256(srv.filePaths.NativeCore);
    const initialEtag = beforeGet.headers.etag;
    const initialMod = Number(/^W\/"(\d+)"$/.exec(initialEtag ?? '')?.[1] ?? -1);
    const nextEtag = `W/"${initialMod + 1}"`;
    const nextNextEtag = `W/"${initialMod + 2}"`;
    report.check(S, 'GET Books(3) exposes valid weak ETag matching ROWMODID',
      beforeGet.status === 200 && initialMod >= 0,
      { status: beforeGet.status, etag: initialEtag });

    const [rA, rB] = await Promise.all([
      srv.client.request('PATCH', odata('HeldoutLedger', '/Books(3)'), {
        auth: adminLocal,
        headers: { 'Content-Type': 'application/json', 'If-Match': initialEtag },
        body: JSON.stringify({ Title: 'Winner A' }),
      }),
      srv.client.request('PATCH', odata('HeldoutLedger', '/Books(3)'), {
        auth: adminLocal,
        headers: { 'Content-Type': 'application/json', 'If-Match': initialEtag },
        body: JSON.stringify({ Title: 'Winner B' }),
      }),
    ]);
    const statuses = [rA.status, rB.status].sort((a, b) => a - b);
    const winner = rA.status === 200 ? rA : rB;
    const loser = rA.status === 200 ? rB : rA;
    report.check(S, `Concurrent two-client PATCH with same If-Match ${initialEtag}: exactly one 200 and one 412 (code 306)`,
      statuses[0] === 200 && statuses[1] === 412 && winner.headers.etag === nextEtag && String(loser.json?.error?.code) === '306',
      { statuses, winnerEtag: winner.headers.etag, loserCode: loser.json?.error?.code, loserBody: loser.text });

    // Stale sequential If-Match produces 412 and zero file mutation
    const heldoutShaAfterWin = sha256(srv.filePaths.HeldoutLedger);
    const stalePatch = await srv.client.request('PATCH', odata('HeldoutLedger', '/Books(3)'), {
      auth: adminLocal,
      headers: { 'Content-Type': 'application/json', 'If-Match': initialEtag },
      body: JSON.stringify({ Title: 'Stale Overwrite' }),
    });
    report.check(S, `Sequential stale If-Match ${initialEtag} returns 412 (306) and leaves .fmp12 byte-identical`,
      stalePatch.status === 412 &&
      String(stalePatch.json?.error?.code) === '306' &&
      sha256(srv.filePaths.HeldoutLedger) === heldoutShaAfterWin,
      { status: stalePatch.status, code: stalePatch.json?.error?.code });

    // Malformed If-Match rejected with 412
    const badIfMatch = await srv.client.request('PATCH', odata('HeldoutLedger', '/Books(3)'), {
      auth: adminLocal,
      headers: { 'Content-Type': 'application/json', 'If-Match': 'not-an-etag' },
      body: JSON.stringify({ Title: 'Bad Header' }),
    });
    report.check(S, 'Malformed If-Match rejected with 412 and leaves .fmp12 unchanged',
      badIfMatch.status === 412 && sha256(srv.filePaths.HeldoutLedger) === heldoutShaAfterWin,
      { status: badIfMatch.status });

    // Fresh If-Match succeeds and advances ETag
    const freshPatch = await srv.client.request('PATCH', odata('HeldoutLedger', '/Books(3)'), {
      auth: adminLocal,
      headers: { 'Content-Type': 'application/json', 'If-Match': nextEtag },
      body: JSON.stringify({ Title: 'Updated With Fresh ETag' }),
    });
    report.check(S, `Fresh If-Match ${nextEtag} succeeds with 200 and ETag ${nextNextEtag}`,
      freshPatch.status === 200 && freshPatch.headers.etag === nextNextEtag && freshPatch.json?.Title === 'Updated With Fresh ETag',
      { status: freshPatch.status, etag: freshPatch.headers.etag });

    // Unrelated record Books(2) and second database NativeCore remain untouched
    const otherAfter = await srv.client.request('GET', odata('HeldoutLedger', '/Books(2)'), { auth: adminLocal });
    report.check(S, 'Unrelated record Books(2) and second file NativeCore unchanged after concurrent PATCHes',
      otherAfter.status === 200 &&
      otherAfter.text === otherGet.text &&
      sha256(srv.filePaths.NativeCore) === ncShaBefore,
      { otherMatch: otherAfter.text === otherGet.text });

    // 2. Denied writes (read-only account + dev-override account) produce zero native commit
    const ncShaPreDeny = sha256(srv.filePaths.NativeCore);
    const readerPost = await srv.client.request('POST', odata('NativeCore', '/Customers'), {
      auth: readerNC,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Name: 'Denied' }),
    });
    report.check(S, 'Read-only account POST denied (400 code 200), file unchanged',
      readerPost.status === 400 && String(readerPost.json?.error?.code) === '200' && sha256(srv.filePaths.NativeCore) === ncShaPreDeny,
      { status: readerPost.status, body: readerPost.text });

    const ncFirst = await srv.client.request('GET', odata('NativeCore', '/Customers?$top=1&$select=PrimaryKey'), { auth: adminNC });
    const custKey = ncFirst.json?.value?.[0]?.PrimaryKey;
    const readerPatch = await srv.client.request('PATCH', odata('NativeCore', `/Customers('${custKey}')`), {
      auth: readerNC,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ City: 'Denied' }),
    });
    report.check(S, 'Read-only account PATCH denied (400 code 9), file unchanged',
      readerPatch.status === 400 && String(readerPatch.json?.error?.code) === '9' && sha256(srv.filePaths.NativeCore) === ncShaPreDeny,
      { status: readerPatch.status, body: readerPatch.text });

    const readerDel = await srv.client.request('DELETE', odata('NativeCore', `/Customers('${custKey}')`), { auth: readerNC });
    report.check(S, 'Read-only account DELETE denied (400 code 9), file unchanged',
      readerDel.status === 400 && String(readerDel.json?.error?.code) === '9' && sha256(srv.filePaths.NativeCore) === ncShaPreDeny,
      { status: readerDel.status, body: readerDel.text });

    if (hasCharts) {
      const chartsSha = sha256(srv.filePaths.Charts);
      const devWrite = await srv.client.request('POST', odata('Charts', '/Grades'), {
        auth: adminLocal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ Name: 'Nope' }),
      });
      report.check(S, 'devGrantFmodataToFullAccess override cannot authorize writes (403), file unchanged',
        devWrite.status === 403 && sha256(srv.filePaths.Charts) === chartsSha,
        { status: devWrite.status, body: devWrite.text });
    }

    // 3. Invalid inputs, calc field, unknown field, unsupported repeating field, $batch -> zero native commit
    const r6bSha = sha256(srv.filePaths.R6BCommit);
    const refusals = [
      ['calc field PATCH -> 400 201', 'PATCH', odata('NativeCore', `/Customers('${custKey}')`), adminNC, { 'Name Upper': 'X' }, 400, '201'],
      ['unknown field POST -> 400 8309', 'POST', odata('NativeCore', '/Customers'), adminNC, { Nope: 1 }, 400, '8309'],
      ['incompatible date type -> 400 8309', 'PATCH', odata('NativeCore', `/Customers('${custKey}')`), adminNC, { Born: 'not-a-date' }, 400, '8309'],
      ['repeating field Tags -> 501 3', 'PATCH', odata('NativeCore', `/Customers('${custKey}')`), adminNC, { Tags: 'x' }, 501, '3'],
      ['OData control annotation -> 501 3', 'PATCH', odata('NativeCore', `/Customers('${custKey}')`), adminNC, { '@odata.bind': 'Orders(1)' }, 501, '3'],
      ['required empty POST -> 400 509', 'POST', odata('R6BCommit', '/Items'), adminLocal, { ItemCode: 'IT-BAD', UniqueNum: 777, ReqCode: '', Name: 'Bad', Note: 'n' }, 400, '509'],
      ['unique duplicate POST (Always validation) -> 400 504', 'POST', odata('R6BCommit', '/TimingAlways'), adminLocal, { RowCode: 'TA-DUP', ReqText: 'dup', UniqueNum: 4, Note: 'n' }, 400, '504'],
    ];
    for (const [label, method, path, auth, body, wantStatus, wantCode] of refusals) {
      const r = await srv.client.request(method, path, {
        auth,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      report.check(S, `${label}`,
        r.status === wantStatus && String(r.json?.error?.code) === wantCode,
        { status: r.status, code: r.json?.error?.code, body: r.text.slice(0, 200) });
    }
    const batchRes = await srv.client.request('POST', odata('NativeCore', '/$batch'), {
      auth: adminNC,
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    report.check(S, 'POST /$batch refused with 501 -1003',
      batchRes.status === 501 && String(batchRes.json?.error?.code) === '-1003',
      { status: batchRes.status, body: batchRes.text });

    report.check(S, 'All refused writes left NativeCore and R6BCommit byte-identical',
      sha256(srv.filePaths.NativeCore) === ncShaPreDeny && sha256(srv.filePaths.R6BCommit) === r6bSha,
      { ncSame: sha256(srv.filePaths.NativeCore) === ncShaPreDeny, r6bSame: sha256(srv.filePaths.R6BCommit) === r6bSha });
  } finally {
    await srv.stop();
  }

  const cons = checkConsistency(ctx.repo, srv.filePaths.HeldoutLedger, join(ctx.args.out, 's204-oracle'), 's204');
  report.check(S, 'Committed HeldoutLedger passes FMDeveloperTool consistency check after concurrency tests',
    cons.available && cons.ok, cons);
}
