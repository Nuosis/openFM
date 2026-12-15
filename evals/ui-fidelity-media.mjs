#!/usr/bin/env node
// Stream F2 offline eval: container field and image-library media extraction (src/native/media.ts), local snapshot
// media reads (src/native/snapshot.ts), container cells and container read authorization (src/read/service.ts).
//
// Scenarios:
//   MEDIA-SELECT   selectWebImage / isSafeSvg on synthetic blobs: PNG, JPEG, GIF, WEBP and clean SVG are served with
//                  the sniffed MIME and a 16-hex etag; script, on*= handlers (incl. <svg/onload=>), javascript:,
//                  <!ENTITY, <foreignObject>, oversized payloads, PDF without preview, external-only, empty and
//                  mislabelled (PNGf tag over HTML bytes) blobs are refused; a PDF with a PNGf preview serves the PNG
//   MEDIA-HEADERS  mediaResponseHeaders: nosniff, private cache, quoted etag; SVG adds the sandbox CSP, PNG does not
//   MEDIA-PARSE    parseContainerBlobId over the reader's stored reference text ("02" -> 2, "8102" -> 386,
//                  "C00102" -> 16770), its UTF-8 bytes, NativeValues and repetition arrays; non-references -> undefined
//   MEDIA-NODE     readSingleBlobFromNode on synthetic [.,31,5,id] nodes (PNGf stream, PDF + PNGf preview, empty)
//   MEDIA-LIBRARY  readSingleImageAsset on Charts/Flicks equals the reader's readImageLibrary bytes for every web image;
//                  unknown ids and container blobs absent from the file return undefined; Snapshot.readImageAsset
//                  answers the same asset and serves repeats from its cache
//   MEDIA-CELLS    ReadService cells for a container field injected onto a Flicks MOVIE layout (records carry the
//                  reader's "02" reference): authorized -> {kind:'container', tableId, recordId, fieldId, blobId};
//                  empty -> null value; field no-access / table denied -> no blobId anywhere in the response
//   MEDIA-AUTHZ    authorizeContainerRead: allow with blobId; field no-access 403; table denied 403; record view
//                  predicate 403 for other records; empty 404; unknown record 404; non-container field 404
//   READ-ONLY      fixture bytes are unchanged
//
// Usage: node --no-warnings evals/ui-fidelity-media.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, Node, bufferSource, readImageLibrary } from '../vendor/fmp12-reader/src/index.ts';
import { Snapshot } from '../src/native/snapshot.ts';
import { readSavedGlobalsFromMap } from '../src/native/globals.ts';
import {
  ALLOWED_IMAGE_MIMES,
  MAX_IMAGE_BYTES,
  MediaCache,
  isSafeSvg,
  mediaResponseHeaders,
  parseContainerBlobId,
  readSingleBlobFromNode,
  readSingleContainerBlob,
  readSingleImageAsset,
  selectWebImage,
} from '../src/native/media.ts';
import { createReadService, authorizeContainerRead } from '../src/read/service.ts';
import { presentationAccess } from '../src/auth/presentation-policy.ts';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/ui-fidelity-media-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const enc = (s) => new TextEncoder().encode(s);
const NO_CANCEL = { deadline: Number.MAX_SAFE_INTEGER, check() {} };

// ---- synthetic image bytes ----
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 9, 9]);
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0x3b]);
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 26, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 1, 2, 3]);
const PDF = enc('%PDF-1.4\n%âã\n1 0 obj << >> endobj\n');
const SVG_CLEAN = enc('<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z" style="fill:#333"/></svg>');
const SVG_BARE = enc('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>');

function blob(over) {
  const streams = over.streams ?? new Map();
  return { id: 7, type: 'PNGf', mime: 'image/png', data: PNG, streams, ...over };
}

// ---- MEDIA-SELECT ----
{
  const S = 'MEDIA-SELECT';
  const accepts = [
    ['png', blob({}), 'image/png'],
    ['jpeg', blob({ type: 'JPEG', mime: 'image/jpeg', data: JPEG }), 'image/jpeg'],
    ['gif', blob({ type: 'GIFf', mime: 'image/gif', data: GIF }), 'image/gif'],
    ['webp (no reader MIME: tag WEBP)', blob({ type: 'WEBP', mime: 'application/octet-stream', data: WEBP }), 'image/webp'],
    ['svg with xml declaration', blob({ type: 'SVG ', mime: 'image/svg+xml', data: SVG_CLEAN }), 'image/svg+xml'],
    ['bare svg', blob({ type: 'SVG ', mime: 'image/svg+xml', data: SVG_BARE }), 'image/svg+xml'],
    ['pdf main stream with PNGf preview', blob({ type: 'PDF ', mime: 'application/pdf', data: PDF, streams: new Map([['PDF ', PDF], ['PNGf', PNG]]) }), 'image/png'],
  ];
  for (const [name, b, mime] of accepts) {
    const a = selectWebImage(b);
    report.check(S, `accepts ${name}`, !!a && a.mime === mime && a.data.length > 0 && /^[0-9a-f]{16}$/.test(a.etag) && a.etag === sha(a.data).slice(0, 16) && a.id === 7, { got: a ? { mime: a.mime, etag: a.etag, bytes: a.data.length } : null });
  }
  const named = selectWebImage(blob({ filename: 'logo.png' }));
  report.check(S, 'keeps the blob file name', named?.filename === 'logo.png');

  const svg = (body) => enc(`<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`);
  const unsafe = [
    ['<script>', svg('<script>alert(1)</script>')],
    ['onload= handler', enc('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>')],
    ['<svg/onload=> handler', enc('<svg/onload=alert(1)></svg>')],
    ['ONCLICK upper-case handler', svg('<rect ONCLICK = "x()"/>')],
    ['javascript: URL', svg('<a href="javascript:alert(1)"><text>x</text></a>')],
    ['vbscript: URL', svg('<a href="VBScript:msgbox(1)"/>')],
    ['<!ENTITY>', enc('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>')],
    ['<foreignObject>', svg('<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>')],
  ];
  for (const [name, bytes] of unsafe) {
    report.check(S, `isSafeSvg rejects ${name}`, isSafeSvg(bytes) === false);
    report.check(S, `selectWebImage refuses svg with ${name}`, selectWebImage(blob({ type: 'SVG ', mime: 'image/svg+xml', data: bytes })) === undefined);
  }
  report.check(S, 'isSafeSvg accepts clean svg', isSafeSvg(SVG_CLEAN) && isSafeSvg(SVG_BARE));
  report.check(S, 'isSafeSvg keeps attributes that merely contain "on" (content=, transform=)', isSafeSvg(svg('<g transform="scale(2)"><text font-family="x" content="y">ok</text></g>')));

  const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
  big.set(PNG);
  const exact = new Uint8Array(MAX_IMAGE_BYTES);
  exact.set(PNG);
  report.check(S, 'refuses payload over MAX_IMAGE_BYTES', selectWebImage(blob({ data: big })) === undefined);
  report.check(S, 'accepts payload of exactly MAX_IMAGE_BYTES', selectWebImage(blob({ data: exact }))?.data.length === MAX_IMAGE_BYTES);
  report.check(S, 'refuses application/pdf without a preview', selectWebImage(blob({ type: 'PDF ', mime: 'application/pdf', data: PDF, streams: new Map([['PDF ', PDF]]) })) === undefined);
  report.check(S, 'refuses empty blob', selectWebImage(blob({ data: new Uint8Array() })) === undefined);
  report.check(S, 'refuses external-only blob', selectWebImage(blob({ data: new Uint8Array(), external: 'Images/logo.png', streams: new Map([['REMO', new Uint8Array(9)]]) })) === undefined);
  report.check(S, 'refuses PNGf-tagged HTML bytes', selectWebImage(blob({ data: enc('<html><script>alert(1)</script></html>') })) === undefined);
  report.check(S, 'refuses TIFF', selectWebImage(blob({ type: 'TIFF', mime: 'image/tiff', data: Uint8Array.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]) })) === undefined);
  report.check(S, 'allowlist is exactly png/jpeg/gif/webp/svg', [...ALLOWED_IMAGE_MIMES].sort().join(',') === 'image/gif,image/jpeg,image/png,image/svg+xml,image/webp');
}

// ---- MEDIA-HEADERS ----
{
  const S = 'MEDIA-HEADERS';
  const png = selectWebImage(blob({}));
  const svg = selectWebImage(blob({ type: 'SVG ', mime: 'image/svg+xml', data: SVG_BARE }));
  const hp = mediaResponseHeaders(png);
  const hs = mediaResponseHeaders(svg);
  report.check(S, 'png headers', hp['Content-Type'] === 'image/png' && hp['X-Content-Type-Options'] === 'nosniff' && hp['Cache-Control'] === 'no-store' && !('ETag' in hp) && !('Content-Security-Policy' in hp), { headers: hp });
  report.check(S, 'svg headers carry sandbox CSP and no-store', hs['Content-Type'] === 'image/svg+xml' && hs['X-Content-Type-Options'] === 'nosniff' && hs['Cache-Control'] === 'no-store' && hs['Content-Security-Policy'] === "default-src 'none'; style-src 'unsafe-inline'; sandbox", { headers: hs });
}

// ---- MEDIA-PARSE ----
{
  const S = 'MEDIA-PARSE';
  const cases = [
    ['"02\\uE000"', '02', 2],
    ['"01\\uE000"', '01', 1],
    ['"8102\\uE000"', '8102', 386],
    ['"C00102\\uE000"', 'C00102', 16770],
    ['"02" without marker', '02', 2],
    ['UTF-8 bytes of "02\\uE000"', enc('02'), 2],
    ['NativeValue unparsed', { t: 'unparsed', raw: '02', type: 'container' }, 2],
    ['repetition array', [{ t: 'unparsed', raw: '8102', type: 'container' }], 386],
    ['empty string', '', undefined],
    ['plain text', 'hello', undefined],
    ['zero id', '00', undefined],
    ['null', null, undefined],
    ['NativeValue null', { t: 'null' }, undefined],
    ['empty array', [], undefined],
  ];
  for (const [name, raw, want] of cases) {
    const got = parseContainerBlobId(raw);
    report.check(S, name, got === want, { got, want });
  }
}

// ---- MEDIA-NODE ----
const tagSeg = (tag) => '0x' + Buffer.from(tag, 'latin1').toString('hex');
function blobNode(streams) {
  const n = new Node();
  for (const [tag, bytes] of streams) {
    const c = new Node();
    c.kv.set(1, bytes);
    n.children.set(tagSeg(tag), c);
  }
  return n;
}
{
  const S = 'MEDIA-NODE';
  const a = readSingleBlobFromNode(3, blobNode([['PNGf', PNG]]));
  report.check(S, 'PNGf stream node -> image/png', a?.mime === 'image/png' && a.id === 3 && Buffer.compare(Buffer.from(a.data), Buffer.from(PNG)) === 0);
  const b = readSingleBlobFromNode(4, blobNode([['PDF ', PDF], ['PNGf', PNG]]));
  report.check(S, 'PDF + PNGf preview node -> preview PNG', b?.mime === 'image/png' && Buffer.compare(Buffer.from(b.data), Buffer.from(PNG)) === 0);
  report.check(S, 'PDF-only node -> undefined', readSingleBlobFromNode(5, blobNode([['PDF ', PDF]])) === undefined);
  report.check(S, 'empty node -> undefined', readSingleBlobFromNode(6, new Node()) === undefined);
  report.check(S, 'missing node -> undefined', readSingleBlobFromNode(6, undefined) === undefined);
  const c = new MediaCache(2, 64);
  c.set('a', a);
  c.set('b', null);
  c.get('a');
  c.set('c', b);
  report.check(S, 'MediaCache evicts least recently used past maxEntries', c.has('a') && !c.has('b') && c.has('c') && c.size === 2);
  c.set('big', { ...a, data: new Uint8Array(65) });
  report.check(S, 'MediaCache refuses an entry larger than maxBytes', !c.has('big') && c.totalBytes <= 64);
}

// ---- fixtures ----
function openLocal(rel, name) {
  const path = join(REPO, rel);
  const buf = readFileSync(path);
  const fd = openSync(path, 'r');
  const st = fstatSync(fd);
  const gen = { seq: 1, sha256: sha(buf), dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, openedAt: new Date().toISOString(), token: 'eval' };
  return { path, before: sha(buf), fd, snap: new Snapshot(name, fd, gen), db: new FmpDatabase(bufferSource(buf)) };
}
const opened = [openLocal('fixtures/inputs/Charts.fmp12', 'Charts'), openLocal('fixtures/inputs/Flicks.fmp12', 'Flicks')];

// ---- MEDIA-LIBRARY ----
for (const { snap, db } of opened) {
  const S = 'MEDIA-LIBRARY';
  const lib = readImageLibrary(db.file);
  let compared = 0;
  let mismatches = [];
  for (const [id, b] of lib) {
    const want = selectWebImage(b);
    const got = readSingleImageAsset(db.file, id);
    compared++;
    const same = want === undefined ? got === undefined : !!got && got.mime === want.mime && got.etag === want.etag && Buffer.compare(Buffer.from(got.data), Buffer.from(want.data)) === 0;
    if (!same) mismatches.push(id);
  }
  report.check(S, `${snap.database}: readSingleImageAsset equals readImageLibrary for every entry`, compared > 0 && mismatches.length === 0, { compared, mismatches });
  const servable = [...lib.keys()].filter((id) => readSingleImageAsset(db.file, id));
  report.check(S, `${snap.database}: library has servable images`, servable.length > 0, { servable: servable.length, total: lib.size });
  const unknown = Math.max(0, ...lib.keys()) + 1000;
  report.check(S, `${snap.database}: unknown image id -> undefined`, readSingleImageAsset(db.file, unknown) === undefined);
  const first = servable[0];
  const s1 = snap.readImageAsset(first);
  const s2 = snap.readImageAsset(first);
  report.check(S, `${snap.database}: Snapshot.readImageAsset matches and caches`, !!s1 && s1 === s2 && s1.etag === readSingleImageAsset(db.file, first)?.etag);
  report.check(S, `${snap.database}: Snapshot.readImageAsset unknown -> undefined`, snap.readImageAsset(unknown) === undefined);
  for (const t of db.schema.tables) {
    if (!t.fields.some((f) => f.type === 'container')) continue;
    report.check(S, `${snap.database}: container blob absent from table ${t.id} -> undefined`, readSingleContainerBlob(db.file, t.id, 1) === undefined && snap.readContainerBlob(t.id, 1) === undefined);
  }
}

// ---- MEDIA-CELLS / MEDIA-AUTHZ on Flicks with an injected container binding ----
const flicks = opened[1];
const MOVIE_TABLE = 172;
const POSTER = 30;
const ID_FIELD = 6;
const INJECTED_OBJECT = 987654;
const cat = flicks.snap.catalog();
const movieOcc = cat.occurrences.find((o) => o.tableId === MOVIE_TABLE)?.id;
const poster = cat.tables.find((t) => t.id === MOVIE_TABLE)?.fields.find((f) => f.id === POSTER);
const pres = flicks.snap.presentation();
const layout = pres.summary.layouts.map((l) => pres.design(l.id)).find((d) => d && d.render.occurrenceId === movieOcc && d.render.capability.status === 'supported');
const movieIds = [...flicks.snap.scan(MOVIE_TABLE, NO_CANCEL)].map((r) => r.id);
const WITH_BLOB = new Set(movieIds.filter((_, i) => i % 2 === 0)); // even positions hold blob 2; odd are empty
const REF = '02';

function injectedSnapshot(base) {
  const injected = {
    id: INJECTED_OBJECT,
    kind: 'field',
    bounds: { top: 0, left: 0, bottom: 80, right: 80 },
    hide: { kind: 'none' },
    capability: { status: 'supported' },
    binding: { occurrenceId: movieOcc, tableId: MOVIE_TABLE, fieldId: POSTER, path: [], repetition: 1, repetitions: 1, capability: { status: 'unsupported', reason: 'container-field' } },
  };
  const wrapPres = (p) => new Proxy(p, {
    get(t, prop) {
      if (prop === 'design') {
        return (id, cancel) => {
          const d = t.design(id, cancel);
          if (!d || id !== layout.render.layoutId) return d;
          return { ...d, render: { ...d.render, objects: [...d.render.objects, injected] } };
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  const presCache = wrapPres(base.presentation());
  return new Proxy(base, {
    get(t, prop) {
      if (prop === 'presentation') return () => presCache;
      if (prop === 'scan') {
        return function* (tableId, cancel) {
          for (const r of t.scan(tableId, cancel)) {
            if (tableId === MOVIE_TABLE && WITH_BLOB.has(r.id)) {
              const values = new Map(r.values);
              values.set(POSTER, [{ t: 'unparsed', raw: REF, type: 'container' }]);
              yield { ...r, values };
            } else yield r;
          }
        };
      }
      if (prop === 'scanText') {
        return function* (tableId, cancel) {
          for (const r of t.scanText(tableId, cancel)) {
            if (tableId === MOVIE_TABLE && WITH_BLOB.has(r.id)) {
              const values = new Map(r.values);
              values.set(POSTER, [REF]);
              yield { ...r, values };
            } else yield r;
          }
        };
      }
      if (prop === 'record') {
        return (tableId, id, cancel) => {
          for (const r of this.get(t, 'scan')(tableId, cancel)) if (r.id === id) return r;
          return undefined;
        };
      }
      const v = Reflect.get(t, prop, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

const tablePolicy = (over = {}) => ({ create: 'no', view: { kind: 'yes' }, edit: { kind: 'no' }, delete: { kind: 'no' }, defaultField: 'viewable', fields: {}, raw: 'eval', ...over });
function principalWith(snap, profile) {
  // devOverride [Full Access] client principal: admission uses the file's set 1 grants; record policy uses `profile`.
  return { database: snap.database, generation: snap.generation.seq, accountId: 1, privilegeSetId: 1, profile, devOverride: true, channel: 'client' };
}
const PROFILES = {
  full: { kind: 'all-records', raw: '5503' },
  fieldNoAccess: { kind: 'custom', raw: 'eval-field', defaultTable: tablePolicy(), tables: { [MOVIE_TABLE]: tablePolicy({ fields: { [POSTER]: 'no-access' } }) } },
  tableDenied: { kind: 'custom', raw: 'eval-table', defaultTable: tablePolicy(), tables: { [MOVIE_TABLE]: tablePolicy({ view: { kind: 'no' } }) } },
};

if (!movieOcc || !poster || !layout || movieIds.length < 2) {
  report.notAssessed('MEDIA-CELLS', 'Flicks MOVIE layout with poster container', JSON.stringify({ movieOcc, poster: !!poster, layout: layout?.render.layoutId, records: movieIds.length }));
  report.notAssessed('MEDIA-AUTHZ', 'Flicks MOVIE poster container', 'fixture preconditions missing');
} else {
  report.check('MEDIA-CELLS', 'catalog marks the normal container field readable', poster.read.supported === true, { read: poster.read });
  const snap = injectedSnapshot(flicks.snap);
  const service = createReadService({});
  const ctxFor = (profile, scope) => ({ snapshot: snap, principal: principalWith(snap, profile), requestId: scope, cancellation: NO_CANCEL, scope });
  const openAll = (profile, scope) => {
    const ctx = ctxFor(profile, scope);
    try {
      const p = service.openView(ctx, { layoutId: layout.render.layoutId, pageSize: 50 });
      return { page: p.page };
    } catch (e) {
      return { error: { status: e.status, code: e.code, message: e.message } };
    }
  };

  {
    const S = 'MEDIA-CELLS';
    const full = openAll(PROFILES.full, 'cells-full');
    const recs = full.page?.records ?? [];
    const withBlob = recs.filter((r) => WITH_BLOB.has(r.recordId));
    const empty = recs.filter((r) => !WITH_BLOB.has(r.recordId));
    const okBlob = withBlob.length > 0 && withBlob.every((r) => {
      const c = r.cells[INJECTED_OBJECT];
      return c?.status === 'value' && c.type === 'container' && c.value?.kind === 'container' && c.value.tableId === MOVIE_TABLE && c.value.recordId === r.recordId && c.value.fieldId === POSTER && c.value.blobId === 2 && c.value.repetition === 1;
    });
    report.check(S, 'authorized account gets typed container references', okBlob, { error: full.error, sample: withBlob[0]?.cells[INJECTED_OBJECT], count: withBlob.length });
    const okEmpty = empty.length > 0 && empty.every((r) => { const c = r.cells[INJECTED_OBJECT]; return c?.status === 'value' && c.value === null; });
    report.check(S, 'empty container -> null value', okEmpty, { sample: empty[0]?.cells[INJECTED_OBJECT], count: empty.length });

    const noField = openAll(PROFILES.fieldNoAccess, 'cells-field');
    const nfRecs = noField.page?.records ?? [];
    const nfJson = JSON.stringify(noField);
    report.check(S, 'field no-access -> denied cell', nfRecs.length > 0 && nfRecs.every((r) => r.cells[INJECTED_OBJECT]?.status === 'denied'), { error: noField.error, sample: nfRecs[0]?.cells[INJECTED_OBJECT] });
    report.check(S, 'field no-access response carries no blobId / container reference', !nfJson.includes('blobId') && !nfJson.includes('"kind":"container"'));

    const noTable = openAll(PROFILES.tableDenied, 'cells-table');
    const ntJson = JSON.stringify(noTable);
    report.check(S, 'table denied -> no blobId / container reference anywhere', !ntJson.includes('blobId') && !ntJson.includes('"kind":"container"'), { error: noTable.error });
  }

  {
    const S = 'MEDIA-AUTHZ';
    const accessFor = (profile) => {
      const r = presentationAccess(snap, principalWith(snap, profile));
      return r.ok ? r.access : undefined;
    };
    const full = accessFor(PROFILES.full);
    const blobRec = [...WITH_BLOB][0];
    const emptyRec = movieIds.find((id) => !WITH_BLOB.has(id));
    const otherBlobRec = [...WITH_BLOB][1];
    if (!full) {
      report.notAssessed(S, 'presentation admission', 'devOverride [Full Access] principal not admitted on Flicks');
    } else {
      const ok = authorizeContainerRead(snap, full, MOVIE_TABLE, blobRec, POSTER, { cancellation: NO_CANCEL });
      report.check(S, 'authorized -> ok with blobId', ok.ok === true && ok.blobId === 2 && ok.recordId === blobRec, { got: ok });
      const empty = authorizeContainerRead(snap, full, MOVIE_TABLE, emptyRec, POSTER, { cancellation: NO_CANCEL });
      report.check(S, 'empty container -> 404', empty.ok === false && empty.status === 404, { got: empty });
      const missing = authorizeContainerRead(snap, full, MOVIE_TABLE, Math.max(...movieIds) + 10_000, POSTER, { cancellation: NO_CANCEL });
      report.check(S, 'unknown record -> 404', missing.ok === false && missing.status === 404, { got: missing });
      const notContainer = authorizeContainerRead(snap, full, MOVIE_TABLE, blobRec, ID_FIELD, { cancellation: NO_CANCEL });
      report.check(S, 'non-container field -> 404', notContainer.ok === false && notContainer.status === 404, { got: notContainer });
      const badRep = authorizeContainerRead(snap, full, MOVIE_TABLE, blobRec, POSTER, { cancellation: NO_CANCEL, repetition: 2 });
      report.check(S, 'repetition beyond field -> 404', badRep.ok === false && badRep.status === 404, { got: badRep });

      const nf = authorizeContainerRead(snap, accessFor(PROFILES.fieldNoAccess) ?? { ...full, principal: principalWith(snap, PROFILES.fieldNoAccess) }, MOVIE_TABLE, blobRec, POSTER, { cancellation: NO_CANCEL });
      report.check(S, 'field no-access -> 403 without blobId', nf.ok === false && nf.status === 403 && !('blobId' in nf), { got: nf });
      const nt = authorizeContainerRead(snap, accessFor(PROFILES.tableDenied) ?? { ...full, principal: principalWith(snap, PROFILES.tableDenied) }, MOVIE_TABLE, blobRec, POSTER, { cancellation: NO_CANCEL });
      report.check(S, 'table denied -> 403 without blobId', nt.ok === false && nt.status === 403 && !('blobId' in nt), { got: nt });

      const idOf = (rid) => [...flicks.snap.scan(MOVIE_TABLE, NO_CANCEL)].find((r) => r.id === rid)?.values.get(ID_FIELD)?.[0];
      const idVal = idOf(blobRec);
      if (idVal?.t !== 'text') {
        report.notAssessed(S, 'record view predicate', 'MOVIE::ID of the first blob record is not text');
      } else {
        const predicate = { kind: 'custom', raw: 'eval-record', defaultTable: tablePolicy(), tables: { [MOVIE_TABLE]: tablePolicy({ view: { kind: 'calc', calc: { contextOccurrenceId: movieOcc, formula: `MOVIE::ID = "${idVal.v}"` } } }) } };
        const access = accessFor(predicate) ?? { ...full, principal: principalWith(snap, predicate) };
        const allowed = authorizeContainerRead(snap, access, MOVIE_TABLE, blobRec, POSTER, { cancellation: NO_CANCEL });
        const refused = authorizeContainerRead(snap, access, MOVIE_TABLE, otherBlobRec, POSTER, { cancellation: NO_CANCEL });
        report.check(S, 'record view predicate admits its record', allowed.ok === true && allowed.blobId === 2, { got: allowed });
        report.check(S, 'record view predicate -> 403 for another record without blobId', refused.ok === false && refused.status === 403 && !('blobId' in refused), { got: refused });
      }
    }

    // ---- MEDIA-GLOBAL (B2 regression: saved global container fields) ----
    const SG = 'MEDIA-GLOBAL';
    const baseCatalog = flicks.snap.catalog();
    const globalCatalog = {
      ...baseCatalog,
      tables: baseCatalog.tables.map((t) =>
        t.id === MOVIE_TABLE
          ? { ...t, fields: t.fields.map((f) => (f.id === POSTER ? { ...f, global: true } : f)) }
          : t,
      ),
    };
    const globalsMap = readSavedGlobalsFromMap(new Map([[MOVIE_TABLE, new Map([[POSTER, ['02\uE000']]])]]), globalCatalog, { order: 'mdy', padMonth: false, padDay: false });
    const gEntry = globalsMap.get(MOVIE_TABLE)?.get(POSTER);
    report.check(SG, 'readSavedGlobalsFromMap decodes normal global container as supported', gEntry?.capability.status === 'supported' && parseContainerBlobId(gEntry?.values[0]) === 2, { gEntry });

    const globalSnap = new Proxy(flicks.snap, {
      get(target, prop, recv) {
        if (prop === 'catalog') return () => globalCatalog;
        if (prop === 'savedGlobals') return () => globalsMap;
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const fullGlobal = presentationAccess(globalSnap, principalWith(globalSnap, PROFILES.full));
    if (fullGlobal.ok) {
      // Authorize global container even when recordId does not exist on the global's table (cross-table layout context).
      const gOk = authorizeContainerRead(globalSnap, fullGlobal.access, MOVIE_TABLE, 999_999, POSTER, { cancellation: NO_CANCEL });
      report.check(SG, 'authorizeContainerRead allows populated global container without requiring matching record in table', gOk.ok === true && gOk.blobId === 2, { got: gOk });
      const gDeniedField = authorizeContainerRead(globalSnap, { ...fullGlobal.access, principal: principalWith(globalSnap, PROFILES.fieldNoAccess) }, MOVIE_TABLE, 999_999, POSTER, { cancellation: NO_CANCEL });
      report.check(SG, 'authorizeContainerRead denies global container when field is no-access', gDeniedField.ok === false && gDeniedField.status === 403 && !('blobId' in gDeniedField), { got: gDeniedField });
      const gDeniedTable = authorizeContainerRead(globalSnap, { ...fullGlobal.access, principal: principalWith(globalSnap, PROFILES.tableDenied) }, MOVIE_TABLE, 999_999, POSTER, { cancellation: NO_CANCEL });
      report.check(SG, 'authorizeContainerRead denies global container when table is denied', gDeniedTable.ok === false && gDeniedTable.status === 403 && !('blobId' in gDeniedTable), { got: gDeniedTable });
    }
  }
}

// ---- READ-ONLY ----
for (const o of opened) {
  closeSync(o.fd);
  report.check('READ-ONLY', `${o.snap.database}: fixture unchanged`, sha(readFileSync(o.path)) === o.before);
}

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const [k, v] of Object.entries(summary.scenarios)) console.log(`${k.padEnd(14)} ${v.result}  (pass ${v.PASS}, fail ${v.FAIL}, not assessed ${v['NOT ASSESSED']})`);
for (const c of summary.checks) if (c.result === 'FAIL') console.log(`FAIL ${c.scenario} :: ${c.check}`);
console.log(`report: ${join(outDir, 'report.json')}`);
process.exit(report.failed ? 1 : 0);
