// S2-05 & S2-06: Crash/restart recovery, idempotency reconciliation, audit/journal write-failure
// containment, and required/unique/auto-enter serial/stored-calculation semantics over HTTPS.
import { chmodSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { odata, q } from './lib/http.mjs';
import { checkConsistency, sha256, startWritableServer } from './lib/s2-harness.mjs';

const HELDOUT_SRC = 'fixtures/runs/s2-02-heldout-prep/source/HeldoutLedger.fmp12';
const R6B_SRC = 'fixtures/runs/r6-b-prep/diagnosis-postseed-serial-create-03/source/after.fmp12';

export async function runS205(ctx) {
  const S = 'S2-05';
  const { report } = ctx;
  const admin = ctx.made('Admin', '');

  const srv = await startWritableServer(ctx, 's205', [
    { name: 'HeldoutLedger', file: 'HeldoutLedger.fmp12', from: join(ctx.repo, HELDOUT_SRC) },
  ]);

  try {
    // 1. Idempotent POST replay across restart (no duplicate creation)
    const txPost = 's205-post-idem-001';
    const postPayload = JSON.stringify({
      BookCode: 'BK-IDEM-1',
      Title: 'Idempotent Volume',
      Author: 'Alice',
      Year: 2026,
      Price: 15.5,
      PublishedDate: '2026-07-01',
      ShelfNote: 'First commit',
    });
    const p1 = await srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': txPost },
      body: postPayload,
    });
    report.check(S, 'Initial idempotent POST commits (201, X-Transaction-Replayed=false)',
      p1.status === 201 && p1.headers['x-transaction-id'] === txPost && p1.headers['x-transaction-replayed'] === 'false',
      { status: p1.status, headers: p1.headers });
    const createdLoc = p1.headers.location;
    const shaAfterP1 = sha256(srv.filePaths.HeldoutLedger);

    // Restart server cleanly and replay exact same POST with same Idempotency-Key
    await srv.restart();
    const p1Replay = await srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': txPost },
      body: postPayload,
    });
    report.check(S, 'POST replay after restart returns 201, X-Transaction-Replayed=true, same Location, no duplicate row',
      p1Replay.status === 201 &&
      p1Replay.headers['x-transaction-replayed'] === 'true' &&
      p1Replay.headers.location === createdLoc &&
      sha256(srv.filePaths.HeldoutLedger) === shaAfterP1,
      { status: p1Replay.status, replayed: p1Replay.headers['x-transaction-replayed'], loc: p1Replay.headers.location });

    // Conflicting reuse of same Idempotency-Key with different payload -> 409 conflict, no mutation
    const p1Conflict = await srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': txPost },
      body: JSON.stringify({ BookCode: 'BK-DIFF', Title: 'Different', Author: 'Bob', Year: 2026, Price: 1 }),
    });
    report.check(S, 'Reusing Idempotency-Key with different payload returns 409 conflict and leaves file unchanged',
      p1Conflict.status === 409 && sha256(srv.filePaths.HeldoutLedger) === shaAfterP1,
      { status: p1Conflict.status, body: p1Conflict.text });

    // 2. Idempotent PATCH replay (both with original If-Match and without If-Match) + wrong-target conflict (B1/B2)
    const createdId = /Books\((\d+)\)/.exec(createdLoc ?? '')?.[1];
    const txPatch = 's205-patch-idem-001';
    const patchPayload = JSON.stringify({ Title: 'Idempotent Patched Volume' });
    const pt1 = await srv.client.request('PATCH', odata('HeldoutLedger', `/Books(${createdId})`), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': txPatch, 'If-Match': 'W/"0"' },
      body: patchPayload,
    });
    report.check(S, 'Initial idempotent PATCH with If-Match W/"0" commits (200, ETag W/"1", replayed=false)',
      pt1.status === 200 && pt1.headers.etag === 'W/"1"' && pt1.headers['x-transaction-replayed'] === 'false',
      { status: pt1.status, etag: pt1.headers.etag, replayed: pt1.headers['x-transaction-replayed'] });
    const shaAfterPt1 = sha256(srv.filePaths.HeldoutLedger);

    await srv.restart();
    const pt1Replay = await srv.client.request('PATCH', odata('HeldoutLedger', `/Books(${createdId})`), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': txPatch, 'If-Match': 'W/"0"' },
      body: patchPayload,
    });
    report.check(S, 'PATCH replay after restart with original If-Match W/"0" reconciles (200, replayed=true, no extra bump)',
      pt1Replay.status === 200 && pt1Replay.headers['x-transaction-replayed'] === 'true' && sha256(srv.filePaths.HeldoutLedger) === shaAfterPt1,
      { status: pt1Replay.status, replayed: pt1Replay.headers['x-transaction-replayed'], body: pt1Replay.text.slice(0, 200) });

    const pt1WrongKey = await srv.client.request('PATCH', odata('HeldoutLedger', '/Books(999)'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': txPatch, 'If-Match': 'W/"0"' },
      body: patchPayload,
    });
    report.check(S, 'PATCH reusing committed Idempotency-Key on a different URL key Books(999) returns 409 conflict',
      pt1WrongKey.status === 409 && sha256(srv.filePaths.HeldoutLedger) === shaAfterPt1,
      { status: pt1WrongKey.status, body: pt1WrongKey.text });

    // 3. Idempotent DELETE replay across restart + wrong-target conflict (B2)
    const txDel = 's205-del-idem-001';
    const d1 = await srv.client.request('DELETE', odata('HeldoutLedger', `/Books(${createdId})`), {
      auth: admin,
      headers: { 'Idempotency-Key': txDel },
    });
    report.check(S, 'Initial idempotent DELETE commits (204, X-Transaction-Replayed=false)',
      d1.status === 204 && d1.headers['x-transaction-replayed'] === 'false',
      { status: d1.status, headers: d1.headers });

    await srv.restart();
    const d1Replay = await srv.client.request('DELETE', odata('HeldoutLedger', `/Books(${createdId})`), {
      auth: admin,
      headers: { 'Idempotency-Key': txDel },
    });
    report.check(S, 'DELETE replay after restart reconciles cleanly (204, X-Transaction-Replayed=true)',
      d1Replay.status === 204 && d1Replay.headers['x-transaction-replayed'] === 'true',
      { status: d1Replay.status, headers: d1Replay.headers });

    const d1WrongKey = await srv.client.request('DELETE', odata('HeldoutLedger', '/Books(999)'), {
      auth: admin,
      headers: { 'Idempotency-Key': txDel },
    });
    report.check(S, 'DELETE reusing committed Idempotency-Key on absent Books(999) returns 409 conflict (not replayed 204)',
      d1WrongKey.status === 409,
      { status: d1WrongKey.status, body: d1WrongKey.text });

    // 3. External SIGKILL crash during active write traffic + recovery + reconciliation
    const ackedCodes = [];
    const inflightPayloads = [];
    for (let i = 1; i <= 3; i++) {
      const code = `BK-PREKILL-${i}`;
      const r = await srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
        auth: admin,
        headers: { 'Content-Type': 'application/json', 'X-Transaction-Id': `s205-prekill-${i}` },
        body: JSON.stringify({ BookCode: code, Title: `PreKill ${i}`, Author: 'CrashTest', Year: 2026, Price: i }),
      });
      if (r.status === 201) ackedCodes.push(code);
    }
    report.check(S, 'Pre-crash writes acknowledged before external SIGKILL', ackedCodes.length === 3, { ackedCodes });

    // Launch an in-flight burst and externally SIGKILL the server process mid-flight
    const burstPromises = [];
    for (let i = 1; i <= 4; i++) {
      const txId = `s205-killburst-${i}`;
      const code = `BK-BURST-${i}`;
      const body = JSON.stringify({ BookCode: code, Title: `Burst ${i}`, Author: 'CrashTest', Year: 2026, Price: 10 + i });
      inflightPayloads.push({ txId, code, body });
      burstPromises.push(
        srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
          auth: admin,
          headers: { 'Content-Type': 'application/json', 'X-Transaction-Id': txId },
          body,
        }).catch((e) => ({ status: 0, error: String(e) })),
      );
    }
    // Wait briefly so at least one request is actively staging/committing, then SIGKILL externally
    await new Promise((r) => setTimeout(r, 15));
    await srv.killAndRestart();
    const burstResults = await Promise.all(burstPromises);

    // Reconcile every burst request by replaying with its original X-Transaction-Id
    let reconcileOk = true;
    const reconcileDetails = [];
    for (let i = 0; i < inflightPayloads.length; i++) {
      const item = inflightPayloads[i];
      const orig = burstResults[i];
      const replay = await srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
        auth: admin,
        headers: { 'Content-Type': 'application/json', 'X-Transaction-Id': item.txId },
        body: item.body,
      });
      reconcileDetails.push({ txId: item.txId, origStatus: orig.status, replayStatus: replay.status, replayed: replay.headers?.['x-transaction-replayed'] });
      if (replay.status !== 201) reconcileOk = false;
      // If original was acknowledged 201, replay MUST report replayed=true (not a second insert)
      if (orig.status === 201 && replay.headers?.['x-transaction-replayed'] !== 'true') reconcileOk = false;
    }
    report.check(S, 'After external SIGKILL + restart, all burst transactions reconcile without duplicate creation',
      reconcileOk, { reconcileDetails });

    // Verify exact row count: 6 seed + 3 prekill + 4 burst = 13 rows (zero duplicates, zero lost acks)
    const afterBurst = await srv.client.request('GET', odata('HeldoutLedger', '/Books') + q({ $select: 'BookCode' }), { auth: admin });
    const codes = (afterBurst.json?.value ?? []).map((r) => r.BookCode);
    const uniqueCodes = new Set(codes);
    const allPresent = [...ackedCodes, ...inflightPayloads.map((p) => p.code)].every((c) => uniqueCodes.has(c));
    report.check(S, 'Post-SIGKILL recovery retains all 3 pre-crash + 4 reconciled burst rows with zero duplicates (total 13)',
      afterBurst.status === 200 && codes.length === 13 && uniqueCodes.size === 13 && allPresent,
      { count: codes.length, unique: uniqueCodes.size, allPresent });

    // 4. Journal/audit write failure containment: make .fmr-state/tx/<db> read-only -> POST fails safely, file unchanged
    const txBase = join(srv.hostingRoot, '.fmr-state', 'tx');
    const txDirs = existsSync(txBase) ? readdirSync(txBase).map((n) => join(txBase, n)) : [];
    if (txDirs.length > 0) {
      const dbTxDir = txDirs[0];
      const shaPreFault = sha256(srv.filePaths.HeldoutLedger);
      chmodSync(dbTxDir, 0o500);
      try {
        const faultPost = await srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
          auth: admin,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ BookCode: 'BK-FAULT', Title: 'Journal Fault', Author: 'Fault', Year: 2026, Price: 1 }),
        });
        report.check(S, 'Journal/audit write failure returns 503 and leaves .fmp12 byte-identical',
          faultPost.status === 503 && sha256(srv.filePaths.HeldoutLedger) === shaPreFault,
          { status: faultPost.status, body: faultPost.text });
      } finally {
        chmodSync(dbTxDir, 0o700);
      }
      // Restart to clear any quarantine state and confirm subsequent commit works
      await srv.restart();
      const postRecover = await srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
        auth: admin,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ BookCode: 'BK-AFTER-FAULT', Title: 'Recovered Commit', Author: 'Ok', Year: 2026, Price: 5 }),
      });
      report.check(S, 'After restoring journal permissions and restart, new HTTPS POST commits cleanly (201)',
        postRecover.status === 201 && postRecover.json?.BookCode === 'BK-AFTER-FAULT',
        { status: postRecover.status, body: postRecover.text.slice(0, 200) });
    } else {
      report.check(S, 'Found transaction journal directory for fault-injection test', false, { txBase });
    }
  } finally {
    await srv.stop();
  }

  const cons = checkConsistency(ctx.repo, srv.filePaths.HeldoutLedger, join(ctx.args.out, 's205-oracle'), 's205');
  report.check(S, 'Post-crash/recovery HeldoutLedger passes FMDeveloperTool consistency check (0 bad blocks)',
    cons.available && cons.ok, cons);
}

export async function runS206(ctx) {
  const S = 'S2-06';
  const { report } = ctx;
  const admin = ctx.made('Admin', '');

  const srv = await startWritableServer(ctx, 's206', [
    { name: 'R6BCreate', file: 'R6BCreate.fmp12', from: join(ctx.repo, R6B_SRC) },
  ]);

  try {
    // 1. Valid POST on Items (OnCreation serial, configured next=99, increment=1): stores 99, next becomes 100
    const p1 = await srv.client.request('POST', odata('R6BCreate', '/Items'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ItemCode: 'IT-S206-1', UniqueNum: 501, ReqCode: 'REQ-501', Name: 'alpha widget', Note: 'first' }),
    });
    const firstSerial = p1.json?.SerialNo;
    report.check(S, 'POST Items auto-enters SerialNo=99 and computes stored calc NameUpper="ALPHA WIDGET"',
      p1.status === 201 && firstSerial === 99 && p1.json?.NameUpper === 'ALPHA WIDGET',
      { status: p1.status, serial: firstSerial, upper: p1.json?.NameUpper, body: p1.text.slice(0, 300) });

    // 2. Invalid POSTs leave data AND serial counter unchanged (no serial burned)
    const shaAfterP1 = sha256(srv.filePaths.R6BCreate);
    const invReq = await srv.client.request('POST', odata('R6BCreate', '/Items'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ItemCode: 'IT-INV-REQ', UniqueNum: 502, ReqCode: '', Name: 'bad req', Note: 'n' }),
    });
    report.check(S, 'POST Items with empty required ReqCode returns 400 (509) and leaves file unchanged',
      invReq.status === 400 && String(invReq.json?.error?.code) === '509' && sha256(srv.filePaths.R6BCreate) === shaAfterP1,
      { status: invReq.status, body: invReq.text });

    const invDup = await srv.client.request('POST', odata('R6BCreate', '/TimingAlways'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ RowCode: 'TA-INV-DUP', ReqText: 'dup', UniqueNum: 4, Note: 'n' }),
    });
    report.check(S, 'POST TimingAlways with duplicate UniqueNum returns 400 (504) and leaves file unchanged',
      invDup.status === 400 && String(invDup.json?.error?.code) === '504' && sha256(srv.filePaths.R6BCreate) === shaAfterP1,
      { status: invDup.status, body: invDup.text });

    const invSerial = await srv.client.request('POST', odata('R6BCreate', '/Items'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ItemCode: 'IT-INV-SER', SerialNo: 999, UniqueNum: 503, ReqCode: 'REQ-SER', Name: 'prohibited', Note: 'n' }),
    });
    report.check(S, 'POST Items supplying prohibited SerialNo returns 400 (201) and leaves file unchanged',
      invSerial.status === 400 && String(invSerial.json?.error?.code) === '201' && sha256(srv.filePaths.R6BCreate) === shaAfterP1,
      { status: invSerial.status, body: invSerial.text });

    // Next valid POST gets exact SerialNo = 100 (configured increment = 1, zero gaps)
    const p2 = await srv.client.request('POST', odata('R6BCreate', '/Items'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ItemCode: 'IT-S206-2', UniqueNum: 502, ReqCode: 'REQ-502', Name: 'beta gadget', Note: 'second' }),
    });
    const secondSerial = p2.json?.SerialNo;
    report.check(S, 'Next valid POST Items gets exact SerialNo=100 (increment=1) and NameUpper="BETA GADGET"',
      p2.status === 201 && secondSerial === firstSerial + 1 && p2.json?.NameUpper === 'BETA GADGET',
      { status: p2.status, firstSerial, secondSerial, upper: p2.json?.NameUpper });

    // 3. PATCH Items: update Name -> recomputes NameUpper; clearing ReqCode fails 400 8309
    const patchItem = await srv.client.request('PATCH', odata('R6BCreate', '/Items(501)'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'If-Match': 'W/"0"' },
      body: JSON.stringify({ Name: 'gamma sensor', Note: 'updated' }),
    });
    report.check(S, 'PATCH Items(501) Name recomputes stored calc NameUpper="GAMMA SENSOR" and advances ETag W/"1"',
      patchItem.status === 200 && patchItem.json?.NameUpper === 'GAMMA SENSOR' && patchItem.headers.etag === 'W/"1"',
      { status: patchItem.status, etag: patchItem.headers.etag, upper: patchItem.json?.NameUpper });

    const shaPreBadPatch = sha256(srv.filePaths.R6BCreate);
    const badClearReq = await srv.client.request('PATCH', odata('R6BCreate', '/Items(501)'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'If-Match': 'W/"1"' },
      body: JSON.stringify({ ReqCode: null }),
    });
    report.check(S, 'PATCH clearing required ReqCode returns 400 (8309) and leaves file unchanged',
      badClearReq.status === 400 && String(badClearReq.json?.error?.code) === '8309' && sha256(srv.filePaths.R6BCreate) === shaPreBadPatch,
      { status: badClearReq.status, body: badClearReq.text });

    // 4. TimingEntry & TimingAlways required/unique checks
    const teOk = await srv.client.request('POST', odata('R6BCreate', '/TimingEntry'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ RowCode: 'TE-1', ReqText: 'valid', UniqueNum: 88, Note: 'ok' }),
    });
    report.check(S, 'POST TimingEntry with valid required text and unique num commits (201)',
      teOk.status === 201 && teOk.json?.UniqueNum === 88,
      { status: teOk.status, json: teOk.json });

    const taDup = await srv.client.request('POST', odata('R6BCreate', '/TimingAlways'), {
      auth: admin,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ RowCode: 'TA-DUP', ReqText: 'dup', UniqueNum: 4, Note: 'dup' }),
    });
    report.check(S, 'POST TimingAlways with duplicate UniqueNum=4 fails 400 (504)',
      taDup.status === 400 && String(taDup.json?.error?.code) === '504',
      { status: taDup.status, body: taDup.text });

    // Restart and verify persisted serials + calcs
    await srv.restart();
    const g1 = await srv.client.request('GET', odata('R6BCreate', '/Items(501)'), { auth: admin });
    const g2 = await srv.client.request('GET', odata('R6BCreate', '/Items(502)'), { auth: admin });
    report.check(S, 'After restart, Items(501) and Items(502) retain exact SerialNo 99/100 and NameUpper',
      g1.status === 200 && g1.json?.SerialNo === 99 && g1.json?.NameUpper === 'GAMMA SENSOR' &&
      g2.status === 200 && g2.json?.SerialNo === 100 && g2.json?.NameUpper === 'BETA GADGET',
      { g1: g1.json, g2: g2.json });
  } finally {
    await srv.stop();
  }

  const cons = checkConsistency(ctx.repo, srv.filePaths.R6BCreate, join(ctx.args.out, 's206-oracle'), 's206');
  report.check(S, 'Committed R6BCreate passes FMDeveloperTool consistency check (0 bad blocks)',
    cons.available && cons.ok, cons);
}

export async function run(ctx) {
  await runS205(ctx);
  await runS206(ctx);
}
