// S2-01, S2-02, S2-03: End-to-end HTTPS OData CRUD, standalone FileMaker reopen authority,
// and scale / B-tree splits + root growth + word/value index + delete/reuse verification.
import { join } from 'node:path';
import { odata, q } from './lib/http.mjs';
import { checkConsistency, checkSaveAsXml, sha256, startWritableServer } from './lib/s2-harness.mjs';

const HELDOUT_SRC = 'fixtures/runs/s2-02-heldout-prep/source/HeldoutLedger.fmp12';
const NATIVECORE_SRC = 'fixtures/originals/NativeCore-fms-populated.fmp12';

export async function runS201(ctx) {
  const S = 'S2-01';
  const { report } = ctx;
  const adminHeldout = ctx.made('Admin', '');
  const adminNC = ctx.auth('NativeCore', 'admin');

  const srv = await startWritableServer(ctx, 's201', [
    { name: 'HeldoutLedger', file: 'HeldoutLedger.fmp12', from: join(ctx.repo, HELDOUT_SRC) },
    { name: 'NativeCore', file: 'NativeCore.fmp12', from: join(ctx.repo, NATIVECORE_SRC) },
  ]);

  let committedHeldoutSha;
  let committedNcSha;
  let createdBookId;
  let createdNoteKey;
  try {
    // 1. POST a unique Book on HeldoutLedger (text, number, date, CRLF note)
    const postBook = await srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
      auth: adminHeldout,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        BookCode: 'BK-S201',
        Title: 'Aurora Harbor',
        Author: 'Nora Vance',
        Year: 2026,
        Price: 19.75,
        PublishedDate: '2026-05-14',
        ShelfNote: 'Line1\r\nLine2',
      }),
    });
    report.check(S, 'POST HeldoutLedger/Books returns 201 with Location and ETag W/"0"',
      postBook.status === 201 && !!postBook.headers.location && postBook.headers.etag === 'W/"0"',
      { status: postBook.status, location: postBook.headers.location, etag: postBook.headers.etag, body: postBook.text.slice(0, 300) });
    createdBookId = /Books\((\d+)\)/.exec(postBook.headers.location ?? '')?.[1];
    report.check(S, 'POST Book response preserves CRLF, exact decimal, and ISO date',
      postBook.json?.BookCode === 'BK-S201' &&
      postBook.json?.Title === 'Aurora Harbor' &&
      postBook.json?.Price === 19.75 &&
      postBook.json?.PublishedDate === '2026-05-14' &&
      postBook.json?.ShelfNote === 'Line1\r\nLine2',
      { json: postBook.json });

    // 2. PATCH short -> long text, numeric decimal, date, then empty (null)
    const longNote = 'LongNote-' + 'abcdefghij'.repeat(18) + '\r\nTail';
    const patch1 = await srv.client.request('PATCH', odata('HeldoutLedger', `/Books(${createdBookId})`), {
      auth: adminHeldout,
      headers: { 'Content-Type': 'application/json', 'If-Match': 'W/"0"' },
      body: JSON.stringify({
        Title: 'Cedar Ridge Extended',
        Price: 42.125,
        PublishedDate: '2026-06-01',
        ShelfNote: longNote,
      }),
    });
    report.check(S, 'PATCH short->long text + numeric + date returns 200, affected_rows=1, ETag W/"1"',
      patch1.status === 200 &&
      patch1.headers['fmodata.affected_rows'] === '1' &&
      patch1.headers.etag === 'W/"1"' &&
      patch1.json?.Title === 'Cedar Ridge Extended' &&
      patch1.json?.Price === 42.125 &&
      patch1.json?.PublishedDate === '2026-06-01' &&
      patch1.json?.ShelfNote === longNote,
      { status: patch1.status, etag: patch1.headers.etag, json: patch1.json });

    // Clear ShelfNote to null (long inline -> empty)
    const patch2 = await srv.client.request('PATCH', odata('HeldoutLedger', `/Books(${createdBookId})`), {
      auth: adminHeldout,
      headers: { 'Content-Type': 'application/json', 'If-Match': 'W/"1"' },
      body: JSON.stringify({ ShelfNote: null, Price: 0 }),
    });
    report.check(S, 'PATCH long->empty (null) and zero number returns 200, ETag W/"2"',
      patch2.status === 200 &&
      patch2.headers.etag === 'W/"2"' &&
      patch2.json?.ShelfNote === null &&
      patch2.json?.Price === 0,
      { status: patch2.status, etag: patch2.headers.etag, json: patch2.json });

    // Oversized text (>228-byte inline limit) is refused cleanly with 501 and zero mutation (documented S2 limit)
    const shaBeforeLong = sha256(srv.filePaths.HeldoutLedger);
    const overLimit = await srv.client.request('PATCH', odata('HeldoutLedger', `/Books(${createdBookId})`), {
      auth: adminHeldout,
      headers: { 'Content-Type': 'application/json', 'If-Match': 'W/"2"' },
      body: JSON.stringify({ ShelfNote: 'X'.repeat(300) }),
    });
    report.check(S, 'PATCH text exceeding 228-byte inline limit refuses cleanly (501 inline-limit-exceeded) with zero mutation',
      overLimit.status === 501 && /inline-limit-exceeded/.test(overLimit.text) && sha256(srv.filePaths.HeldoutLedger) === shaBeforeLong,
      { status: overLimit.status, body: overLimit.text });

    // 3. PATCH a second existing Book so a persisted modification survives after we DELETE the newly created one
    const getB3 = await srv.client.request('GET', odata('HeldoutLedger', '/Books(3)'), { auth: adminHeldout });
    const b3Etag = getB3.headers.etag ?? 'W/"0"';
    const b3Mod = Number(/W\/"(\d+)"/.exec(b3Etag)?.[1] ?? 0);
    const patchExisting = await srv.client.request('PATCH', odata('HeldoutLedger', '/Books(3)'), {
      auth: adminHeldout,
      headers: { 'Content-Type': 'application/json', 'If-Match': b3Etag },
      body: JSON.stringify({ Title: 'Cedar Ridge Updated', Price: 29.75, ShelfNote: 'Persisted\r\nEdit' }),
    });
    const expectedB3NextEtag = `W/"${b3Mod + 1}"`;
    report.check(S, `PATCH existing Books(3) returns 200 and ETag ${expectedB3NextEtag}`,
      patchExisting.status === 200 && patchExisting.headers.etag === expectedB3NextEtag,
      { status: patchExisting.status, initialEtag: b3Etag, etag: patchExisting.headers.etag });

    // 4. DELETE the created Book
    const delBook = await srv.client.request('DELETE', odata('HeldoutLedger', `/Books(${createdBookId})`), {
      auth: adminHeldout,
      headers: { 'If-Match': 'W/"2"' },
    });
    report.check(S, 'DELETE created Book returns 204 with fmodata.affected_rows=1',
      delBook.status === 204 && delBook.headers['fmodata.affected_rows'] === '1',
      { status: delBook.status, headers: delBook.headers });

    const getDeleted = await srv.client.request('GET', odata('HeldoutLedger', `/Books(${createdBookId})`), { auth: adminHeldout });
    report.check(S, 'GET after DELETE returns 404 -1023',
      getDeleted.status === 404 && String(getDeleted.json?.error?.code) === '-1023',
      { status: getDeleted.status, body: getDeleted.text });

    const delAgain = await srv.client.request('DELETE', odata('HeldoutLedger', `/Books(${createdBookId})`), { auth: adminHeldout });
    report.check(S, 'Second DELETE on removed record returns 404 -1023 with affected_rows=0',
      delAgain.status === 404 && delAgain.headers['fmodata.affected_rows'] === '0',
      { status: delAgain.status, headers: delAgain.headers });

    // 5. NativeCore: PATCH Customer Name (recomputes stored calculation Name Upper)
    const ncList = await srv.client.request('GET', odata('NativeCore', '/Customers') + q({ $top: 1, $select: 'ROWID,ROWMODID,PrimaryKey,Name,"Name Upper"' }), { auth: adminNC });
    const cust = ncList.json?.value?.[0];
    report.check(S, 'NativeCore Customers baseline readable', ncList.status === 200 && !!cust?.PrimaryKey, { status: ncList.status });
    createdNoteKey = cust?.PrimaryKey;
    if (cust?.PrimaryKey) {
      const keyLit = `'${cust.PrimaryKey.replace(/'/g, "''")}'`;
      const patchCust = await srv.client.request('PATCH', odata('NativeCore', `/Customers(${keyLit})`), {
        auth: adminNC,
        headers: { 'Content-Type': 'application/json', 'If-Match': `W/"${cust.ROWMODID}"` },
        body: JSON.stringify({ Name: 'S201 Unique Customer' }),
      });
      report.check(S, 'PATCH NativeCore Customer updates Name and recomputes stored calc Name Upper',
        patchCust.status === 200 &&
        patchCust.json?.Name === 'S201 Unique Customer' &&
        patchCust.json?.['Name Upper'] === 'S201 UNIQUE CUSTOMER' &&
        patchCust.headers.etag === `W/"${cust.ROWMODID + 1}"`,
        { status: patchCust.status, etag: patchCust.headers.etag, name: patchCust.json?.Name, upper: patchCust.json?.['Name Upper'] });
    }

    // Attempting to supply prohibited auto-enter PrimaryKey on NativeCore quoted Unicode table is refused cleanly (400 201)
    const notesPath = '/' + encodeURIComponent('"Notes & Ünïcode-Table #2"');
    const postNote = await srv.client.request('POST', odata('NativeCore', notesPath), {
      auth: adminNC,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ PrimaryKey: 'S201-NOTE-001', Text: 'Prohibited PK override' }),
    });
    report.check(S, 'POST NativeCore quoted Unicode table with prohibited auto-enter PK refuses cleanly (400 201)',
      postNote.status === 400 && String(postNote.json?.error?.code) === '201',
      { status: postNote.status, body: postNote.text.slice(0, 300) });

    committedHeldoutSha = sha256(srv.filePaths.HeldoutLedger);
    committedNcSha = sha256(srv.filePaths.NativeCore);
  } finally {
    await srv.stop();
  }

  // 6. Restart on a BRAND-NEW server with ONLY the committed .fmp12 files (zero caches, zero .fmr-state, zero journal)
  const fresh = await startWritableServer(ctx, 's201-fresh', [
    { name: 'HeldoutLedger', file: 'HeldoutLedger.fmp12', from: srv.filePaths.HeldoutLedger },
    { name: 'NativeCore', file: 'NativeCore.fmp12', from: srv.filePaths.NativeCore },
  ]);
  try {
    const b3 = await fresh.client.request('GET', odata('HeldoutLedger', '/Books(3)'), { auth: adminHeldout });
    report.check(S, 'Cache-free restart preserves Books(3) PATCH (Title, Price, CRLF, incremented ETag)',
      b3.status === 200 &&
      b3.headers.etag === 'W/"8"' &&
      b3.json?.Title === 'Cedar Ridge Updated' &&
      b3.json?.Price === 29.75 &&
      b3.json?.ShelfNote === 'Persisted\r\nEdit',
      { status: b3.status, etag: b3.headers.etag, json: b3.json });

    const bDel = await fresh.client.request('GET', odata('HeldoutLedger', `/Books(${createdBookId})`), { auth: adminHeldout });
    report.check(S, 'Cache-free restart preserves deleted Book absence (404)', bDel.status === 404, { status: bDel.status });

    const countBooks = await fresh.client.request('GET', odata('HeldoutLedger', '/Books/$count'), { auth: adminHeldout });
    report.check(S, 'Cache-free restart Books/$count is 6', countBooks.status === 200 && countBooks.text === '6', { text: countBooks.text });

    const custFilter = await fresh.client.request('GET', odata('NativeCore', `/Customers('${createdNoteKey}')`) + q({ $select: 'Name,"Name Upper"' }), { auth: adminNC });
    report.check(S, 'Cache-free restart preserves NativeCore Customer PATCH & Name Upper',
      custFilter.status === 200 && custFilter.json?.Name === 'S201 Unique Customer' && custFilter.json?.['Name Upper'] === 'S201 UNIQUE CUSTOMER',
      { status: custFilter.status, json: custFilter.json });
  } finally {
    await fresh.stop();
  }

  return {
    heldoutFile: srv.filePaths.HeldoutLedger,
    nativeCoreFile: srv.filePaths.NativeCore,
    committedHeldoutSha,
    committedNcSha,
  };
}

export async function runS202(ctx, s201Out) {
  const S = 'S2-02';
  const { report } = ctx;
  const adminHeldout = ctx.made('Admin', '');
  const adminNC = ctx.auth('NativeCore', 'admin');
  const oracleDir = join(ctx.args.out, 's202-oracle');

  const files = s201Out ?? (await runS201(ctx));

  // FileMaker 21.1.1 standalone consistency checks (committed .fmp12 alone, zero sidecars)
  const consHeldout = checkConsistency(ctx.repo, files.heldoutFile, oracleDir, 'heldout');
  report.check(S, 'FMDeveloperTool 21.1.1 --checkConsistency on committed HeldoutLedger alone: 0 bad blocks, no problems',
    consHeldout.available && consHeldout.ok, consHeldout);

  const consNC = checkConsistency(ctx.repo, files.nativeCoreFile, oracleDir, 'nativecore');
  report.check(S, 'FMDeveloperTool 21.1.1 --checkConsistency on committed NativeCore alone: 0 bad blocks, no problems',
    consNC.available && consNC.ok, consNC);

  // FileMaker 26.0.3 --saveAsXML standalone open + save + catalog export without recovery
  const xmlHeldout = checkSaveAsXml(ctx.repo, files.heldoutFile, adminHeldout, oracleDir, 'heldout');
  report.check(S, 'FMDeveloperTool --saveAsXML opens and saves committed HeldoutLedger cleanly with zero recovery',
    xmlHeldout.available && xmlHeldout.ok, xmlHeldout);

  const xmlNC = checkSaveAsXml(ctx.repo, files.nativeCoreFile, adminNC, oracleDir, 'nativecore');
  report.check(S, 'FMDeveloperTool --saveAsXML opens and saves committed NativeCore cleanly with zero recovery',
    xmlNC.available && xmlNC.ok, xmlNC);

  // Independent native query verification: indexed finds, sorts, and unrelated Reviews table preservation
  const checkSrv = await startWritableServer(ctx, 's202-verify', [
    { name: 'HeldoutLedger', file: 'HeldoutLedger.fmp12', from: files.heldoutFile },
    { name: 'NativeCore', file: 'NativeCore.fmp12', from: files.nativeCoreFile },
  ]);
  try {
    const rev = await checkSrv.client.request('GET', odata('HeldoutLedger', '/Reviews') + q({ $orderby: 'ReviewCode' }), { auth: adminHeldout });
    report.check(S, 'Unrelated HeldoutLedger/Reviews table retains all 4 rows intact',
      rev.status === 200 && rev.json?.value?.length === 4,
      { status: rev.status, count: rev.json?.value?.length });

    const findTitle = await checkSrv.client.request('GET', odata('HeldoutLedger', '/Books') + q({ $filter: "contains(Title,'Cedar')" }), { auth: adminHeldout });
    report.check(S, 'Substring find on updated Books Title returns Cedar Ridge Updated',
      findTitle.status === 200 && findTitle.json?.value?.length === 1 && findTitle.json.value[0].Title === 'Cedar Ridge Updated',
      { status: findTitle.status, count: findTitle.json?.value?.length });

    const sortPrice = await checkSrv.client.request('GET', odata('HeldoutLedger', '/Books') + q({ $orderby: 'Price desc', $select: 'BookCode,Price' }), { auth: adminHeldout });
    const prices = (sortPrice.json?.value ?? []).map((r) => r.Price);
    const nonIncreasing = prices.length === 6 && prices.every((p, i) => i === 0 || p <= prices[i - 1]);
    report.check(S, 'Ordered numeric sort on Books Price desc succeeds with all 6 rows',
      sortPrice.status === 200 && nonIncreasing,
      { status: sortPrice.status, prices });
  } finally {
    await checkSrv.stop();
  }
}

export async function runS203(ctx) {
  const S = 'S2-03';
  const { report } = ctx;
  const admin = ctx.made('Admin', '');

  const srv = await startWritableServer(ctx, 's203', [
    { name: 'HeldoutLedger', file: 'HeldoutLedger.fmp12', from: join(ctx.repo, HELDOUT_SRC) },
  ]);

  const insertedIds = [];
  const INSERT_COUNT = 190; // 6 seed + 190 = 196 rows -> crosses ID 127/128, leaf splits, and root promotion (~187)
  try {
    let allInsertOk = true;
    let firstFail;
    for (let i = 1; i <= INSERT_COUNT; i++) {
      const code = `BK-S${String(i).padStart(3, '0')}`;
      const sharedTitle = i % 15 === 0 ? 'Shared Aurora Volume' : `Volume ${i} Beacon`;
      const r = await srv.client.request('POST', odata('HeldoutLedger', '/Books'), {
        auth: admin,
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({
          BookCode: code,
          Title: sharedTitle,
          Author: i % 5 === 0 ? 'Shared Author' : `Author ${i}`,
          Year: 2000 + (i % 27),
          Price: Number((10 + (i % 50) + 0.25).toFixed(2)),
          PublishedDate: `2025-${String(((i - 1) % 12) + 1).padStart(2, '0')}-${String(((i - 1) % 28) + 1).padStart(2, '0')}`,
          ShelfNote: `Batch row ${i}`,
        }),
      });
      if (r.status !== 204 || !r.headers.location) {
        allInsertOk = false;
        firstFail = { i, status: r.status, body: r.text.slice(0, 200) };
        break;
      }
      const rid = Number(/Books\((\d+)\)/.exec(r.headers.location)?.[1]);
      insertedIds.push(rid);
    }
    report.check(S, `Inserted ${INSERT_COUNT} Books crossing ID 127/128, leaf splits and root promotion`,
      allInsertOk && insertedIds.length === INSERT_COUNT,
      { inserted: insertedIds.length, maxId: insertedIds.at(-1), firstFail });

    // Update a duplicate indexed value (Shared Aurora Volume -> Updated Beacon Title)
    const dupIdx = insertedIds[14]; // i=15 -> Shared Aurora Volume
    const patchDup = await srv.client.request('PATCH', odata('HeldoutLedger', `/Books(${dupIdx})`), {
      auth: admin,
      headers: { 'Content-Type': 'application/json', 'If-Match': 'W/"0"' },
      body: JSON.stringify({ Title: 'Renamed Harbor Beacon', Price: 99.5 }),
    });
    report.check(S, 'PATCH duplicate indexed Title updates cleanly across split B-tree',
      patchDup.status === 200 && patchDup.json?.Title === 'Renamed Harbor Beacon',
      { status: patchDup.status, id: dupIdx });

    // Delete 12 records across different ID ranges (including above and below 128)
    const toDelete = [insertedIds[0], insertedIds[5], insertedIds[14], insertedIds[50], insertedIds[120], insertedIds[121], insertedIds[122], insertedIds[125], insertedIds[150], insertedIds[170], insertedIds[180], insertedIds[189]];
    let allDelOk = true;
    let delFail;
    for (const rid of toDelete) {
      const r = await srv.client.request('DELETE', odata('HeldoutLedger', `/Books(${rid})`), { auth: admin });
      if (r.status !== 204) {
        allDelOk = false;
        delFail = { rid, status: r.status, body: r.text.slice(0, 200) };
        break;
      }
    }
    report.check(S, `Deleted ${toDelete.length} records across split pages and ID 127/128 boundary`,
      allDelOk, { deleted: toDelete.length, delFail });

    const expectedTotal = 6 + INSERT_COUNT - toDelete.length;
    const cnt = await srv.client.request('GET', odata('HeldoutLedger', '/Books/$count'), { auth: admin });
    report.check(S, `Books/$count equals ${expectedTotal} after inserts + deletes`,
      cnt.status === 200 && Number(cnt.text) === expectedTotal,
      { expectedTotal, actual: cnt.text });

    // Word/value index queries over grown tree
    const wordFind = await srv.client.request('GET', odata('HeldoutLedger', '/Books') + q({ $filter: "contains(Title,'Aurora')" }), { auth: admin });
    // Originally floor(190/15)=12 Shared Aurora Volume rows; i=15 was renamed & deleted, i=180 (index 179) was NOT in toDelete (toDelete had index 180 -> i=181)
    report.check(S, 'Word/substring find for Aurora returns exact remaining 11 shared-title rows',
      wordFind.status === 200 && wordFind.json?.value?.length === 11,
      { status: wordFind.status, count: wordFind.json?.value?.length });

    const ordered = await srv.client.request('GET', odata('HeldoutLedger', '/Books') + q({ $orderby: 'BookCode asc', $select: 'ROWID,BookCode' }), { auth: admin });
    report.check(S, `Full ordered collection returns all ${expectedTotal} rows`,
      ordered.status === 200 && ordered.json?.value?.length === expectedTotal,
      { status: ordered.status, count: ordered.json?.value?.length });
  } finally {
    await srv.stop();
  }

  // Standalone FileMaker consistency check on the root-grown + split + deleted file
  const cons = checkConsistency(ctx.repo, srv.filePaths.HeldoutLedger, join(ctx.args.out, 's203-oracle'), 's203-grown');
  report.check(S, 'FMDeveloperTool 21.1.1 --checkConsistency on root-grown/split/deleted file: 0 bad blocks',
    cons.available && cons.ok, cons);
}

export async function run(ctx) {
  const s201Out = await runS201(ctx);
  await runS202(ctx, s201Out);
  await runS203(ctx);
}
