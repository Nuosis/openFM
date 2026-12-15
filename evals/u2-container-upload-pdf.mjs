#!/usr/bin/env node
// Wave U2C offline eval: container PDF / file download and container upload / replace / clear.
//
//   SNIFF       sniffContainerMime: PNG, JPEG, PDF (%PDF-1.7), unsafe SVG and HTML named .pdf/.png -> octet-stream
//   SELECT      selectContainerPayload + containerResponseHeaders: image inline, PDF inline (no-store, nosniff, CSP),
//               PDF with PNG preview (view -> image, download -> PDF), arbitrary binary forced attachment with a
//               sanitized filename, ZLIB stream inflated, external-only blob -> undefined, encodeContainerStreams tags
//   MULTIPART   parseMultipartSingleFile: valid multipart (file / upload part), filename sanitized, declared type
//               ignored, raw body + X-Filename, oversized multipart and raw -> 413, missing part / empty -> 400
//   REMOTE      remoteUploadContainer / remoteClearContainer against a loopback mock Data API: multipart POST to
//               /containers/{field}/{rep}, part name "upload", balanced session logout (success and FileMaker error),
//               missing / contradicted resolvedIp -> 403 before any request, no password or token in errors,
//               clear = PATCH { "field(rep)": "" }
//   LOCAL       buildLocalContainerBlobEdits on a temp copy of Flicks MOVIE.poster: write PDF -> read back through
//               readContainerBlob / selectContainerPayload; replace with PNG -> old blob removed; clear -> field and
//               blob removed; unrelated [129,31,5] blobs unchanged; source fixture unchanged
//   DOM         renderContainerControl over a DOM shim: image, PDF card (Open + Download), generic file Download,
//               empty writable area, Upload / Replace / Clear callbacks, read-only has no write actions
//
// Usage: node --no-warnings evals/u2-container-upload-pdf.mjs
// Exit status: 0 when no check failed, 1 otherwise.
import { createHash } from 'node:crypto';
import http from 'node:http';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { Host, transactContainer } from '../src/native/host.ts';
import { buildRemotePrincipal } from '../src/auth/read-access.ts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { FmpDatabase, bufferSource, buildTree, readContainerBlob, containerBlobs, decodeTextExact } from '../vendor/fmp12-reader/src/index.ts';
import {
  MAX_CONTAINER_UPLOAD_BYTES,
  containerResponseHeaders,
  encodeContainerStreams,
  parseContainerBlobId,
  sanitizeFilename,
  selectContainerPayload,
  sniffContainerMime,
} from '../src/native/media.ts';
import {
  buildLocalContainerBlobEdits,
  parseMultipartSingleFile,
  remoteClearContainer,
  remoteUploadContainer,
} from '../src/native/container-write.ts';
import { mutateCatalog } from '../src/native/catalog-chunks.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const enc = (s) => new TextEncoder().encode(s);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const eq = (a, b) => !!a && !!b && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

let failures = 0;
let current = '';
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${current} ${name}${detail ? ` -- ${detail}` : ''}`);
}
async function section(name, fn) {
  current = name;
  try {
    await fn();
  } catch (e) {
    failures++;
    console.log(`FAIL ${name} threw: ${e?.stack ?? e}`);
  }
}
async function rejects(p) {
  try {
    await p;
    return undefined;
  } catch (e) {
    return e;
  }
}
function throws(fn) {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e;
  }
}

// ---- synthetic bytes ----
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 40, 0, 0, 0, 30, 8, 6, 0, 0, 0]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 20, 0, 50, 1, 1, 0x11, 0]);
const PDF = enc('%PDF-1.7\n%\xe2\xe3\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n');
const HTML = enc('<html><script>alert(document.cookie)</script></html>');
const SVG_EVIL = enc('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect/></svg>');
const BIN = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8]);

function blob(over) {
  return { id: 9, type: 'PNGf', mime: 'image/png', data: PNG, streams: new Map(), ...over };
}

// =============================================================================================
await section('SNIFF', () => {
  check('png', sniffContainerMime(PNG) === 'image/png');
  check('jpeg', sniffContainerMime(JPEG) === 'image/jpeg');
  check('pdf %PDF-1.7', sniffContainerMime(PDF, 'x.pdf') === 'application/pdf');
  check('html named .pdf -> octet-stream', sniffContainerMime(HTML, 'invoice.pdf') === 'application/octet-stream');
  check('html named .png -> octet-stream', sniffContainerMime(HTML, 'logo.png') === 'application/octet-stream');
  check('unsafe svg -> octet-stream', sniffContainerMime(SVG_EVIL, 'a.svg') === 'application/octet-stream');
  check('zip -> octet-stream', sniffContainerMime(BIN, 'a.zip') === 'application/octet-stream');
  check('sanitize path traversal', sanitizeFilename('../../etc/pa"ss\\wd\r\n.pdf', 'application/pdf') === 'wd.pdf', sanitizeFilename('../../etc/pa"ss\\wd\r\n.pdf', 'application/pdf'));
  check('sanitize quotes/control', !/["\\\r\n]/.test(sanitizeFilename('a"b\u0000c\nd.pdf', 'application/pdf')));
  check('sanitize empty -> file.pdf', sanitizeFilename('..', 'application/pdf') === 'file.pdf');
  check('sanitize undefined -> image.png', sanitizeFilename(undefined, 'image/png') === 'image.png');
  check('sanitize non-ascii -> attachment.bin', sanitizeFilename('日本', 'application/octet-stream') === 'attachment.bin');
  check('sanitize non-ascii keeps ascii', /^[\x20-\x7e]+$/.test(sanitizeFilename('Résumé €.pdf', 'application/pdf')));
});

// =============================================================================================
await section('SELECT', () => {
  const img = selectContainerPayload(blob({ filename: 'logo.png' }));
  check('image kind/mime', img?.kind === 'image' && img.mime === 'image/png' && img.filename === 'logo.png');
  const ih = containerResponseHeaders(img, 'inline');
  check('image inline headers', ih['Content-Disposition'] === 'inline; filename="logo.png"' && ih['Cache-Control'] === 'no-store' && ih['X-Content-Type-Options'] === 'nosniff' && ih['Content-Length'] === String(PNG.length));

  const pdfBlob = blob({ type: 'PDF ', mime: 'application/pdf', data: PDF, filename: 'Invoice 7.pdf', streams: new Map([['PDF ', PDF]]) });
  const pdf = selectContainerPayload(pdfBlob);
  check('pdf kind/mime', pdf?.kind === 'pdf' && pdf.mime === 'application/pdf' && eq(pdf.data, PDF));
  const ph = containerResponseHeaders(pdf, 'inline');
  check('pdf inline headers', ph['Content-Type'] === 'application/pdf' && ph['Content-Disposition'] === 'inline; filename="Invoice 7.pdf"' && ph['Cache-Control'] === 'no-store' && ph['X-Content-Type-Options'] === 'nosniff' && /default-src 'none'/.test(ph['Content-Security-Policy'] ?? ''), JSON.stringify(ph));
  check('pdf attachment headers', containerResponseHeaders(pdf, 'attachment')['Content-Disposition'] === 'attachment; filename="Invoice 7.pdf"');

  const withPreview = blob({ type: 'PDF ', mime: 'application/pdf', data: PDF, filename: 'scan.pdf', streams: new Map([['PDF ', PDF], ['PNGf', PNG]]) });
  check('pdf+preview view -> image', selectContainerPayload(withPreview)?.kind === 'image');
  const dl = selectContainerPayload(withPreview, { download: true });
  check('pdf+preview download -> pdf', dl?.kind === 'pdf' && eq(dl.data, PDF));

  const fileBlob = blob({ type: 'FILE', mime: 'application/zip', data: BIN, filename: '../evil"name.zip', streams: new Map([['FILE', BIN]]) });
  const file = selectContainerPayload(fileBlob);
  const fh = containerResponseHeaders(file, 'inline');
  check('binary -> file octet-stream', file?.kind === 'file' && file.mime === 'application/octet-stream');
  check('binary forced attachment, sanitized', fh['Content-Disposition'] === 'attachment; filename="evil_name.zip"' && fh['Cache-Control'] === 'no-store' && fh['X-Content-Type-Options'] === 'nosniff', JSON.stringify(fh));

  const htmlBlob = blob({ type: 'PDF ', mime: 'application/pdf', data: HTML, filename: 'x.pdf', streams: new Map([['PDF ', HTML]]) });
  const hp = selectContainerPayload(htmlBlob);
  check('html in PDF stream -> file attachment', hp?.kind === 'file' && containerResponseHeaders(hp, 'inline')['Content-Disposition'].startsWith('attachment'));

  const z = deflateSync(Buffer.from(PDF));
  const zb = blob({ type: 'ZLIB', mime: 'application/octet-stream', data: z, streams: new Map([['ZLIB', z]]) });
  check('zlib inflated pdf', eq(selectContainerPayload(zb)?.data, PDF));
  check('external-only -> undefined', selectContainerPayload(blob({ data: new Uint8Array(), external: 'Docs/a.pdf', streams: new Map([['REMO', new Uint8Array(9)]]) })) === undefined);

  const tags = (b, n, m) => encodeContainerStreams(b, n, m).map((s) => s.tag).join(',');
  check('encode png tags', tags(PNG, 'a.png', 'image/png') === 'FNAM,SIZE,PNGf', tags(PNG, 'a.png', 'image/png'));
  check('encode jpeg tags', tags(JPEG, 'a.jpg', 'image/jpeg') === 'FNAM,SIZE,JPEG', tags(JPEG, 'a.jpg', 'image/jpeg'));
  check('encode pdf tags', tags(PDF, 'a.pdf', 'application/pdf') === 'FNAM,PDF ');
  check('encode html named png -> FILE', tags(HTML, 'a.png', 'image/png') === 'FNAM,FILE');
  const size = encodeContainerStreams(PNG, 'a.png', 'image/png').find((s) => s.tag === 'SIZE').bytes;
  check('png SIZE 40x30', Buffer.from(size).toString('hex') === '0028001e');
});

// =============================================================================================
function multipart(boundary, parts) {
  const chunks = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename}"` : ''}\r\n${p.type ? `Content-Type: ${p.type}\r\n` : ''}\r\n`));
    chunks.push(Buffer.from(p.bytes));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

await section('MULTIPART', () => {
  const b = 'XyZ123';
  const body = multipart(b, [{ name: 'note', bytes: enc('hi') }, { name: 'file', filename: 'C:\\fakepath\\..\\Quarterly %22Q4%22.pdf', type: 'text/html', bytes: PDF }]);
  const r = parseMultipartSingleFile(body, `multipart/form-data; boundary=${b}`);
  check('file part bytes', eq(r.bytes, PDF));
  check('mime sniffed (declared text/html ignored)', r.mime === 'application/pdf');
  check('filename sanitized', r.filename === 'Quarterly _Q4_.pdf', r.filename);
  const up = parseMultipartSingleFile(multipart(b, [{ name: 'upload', filename: 'a.png', type: 'image/png', bytes: PNG }]), `multipart/form-data; boundary="${b}"`);
  check('upload part + quoted boundary', eq(up.bytes, PNG) && up.mime === 'image/png' && up.filename === 'a.png');
  const raw = parseMultipartSingleFile(Buffer.from(HTML), 'application/pdf', undefined, encodeURIComponent('évil/../x.pdf'));
  check('raw body + X-Filename; html not trusted as pdf', raw.mime === 'application/octet-stream' && raw.filename === 'x.pdf', `${raw.mime} ${raw.filename}`);
  const big = Buffer.alloc(1025, 1);
  check('multipart oversized -> 413', throws(() => parseMultipartSingleFile(multipart(b, [{ name: 'file', filename: 'b.bin', bytes: big }]), `multipart/form-data; boundary=${b}`, 1024))?.status === 413);
  check('raw oversized -> 413', throws(() => parseMultipartSingleFile(big, 'application/octet-stream', 1024))?.status === 413);
  check('default limit is 20 MiB', MAX_CONTAINER_UPLOAD_BYTES === 20 * 1024 * 1024);
  check('default limit enforced', throws(() => parseMultipartSingleFile(Buffer.alloc(MAX_CONTAINER_UPLOAD_BYTES + 1), 'application/octet-stream'))?.status === 413);
  check('no file part -> 400', throws(() => parseMultipartSingleFile(multipart(b, [{ name: 'other', filename: 'a', bytes: PNG }]), `multipart/form-data; boundary=${b}`))?.status === 400);
  check('empty raw -> 400', throws(() => parseMultipartSingleFile(Buffer.alloc(0), 'application/octet-stream'))?.status === 400);
});

// =============================================================================================
const PASSWORD = ['eval', 'only', 'pw', '42'].join('-');
const TOKEN = 'tok-secret-0123456789';
const mock = { sessions: 0, logouts: 0, requests: [], fail: undefined };
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    mock.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    const json = (status, obj, extra = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extra });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && /\/sessions$/.test(req.url)) {
      mock.sessions++;
      return json(200, { response: { token: TOKEN }, messages: [{ code: '0', message: 'OK' }] }, { 'X-FM-Data-Access-Token': TOKEN });
    }
    if (req.method === 'DELETE' && req.url.includes('/sessions/')) {
      mock.logouts++;
      return json(200, { response: {}, messages: [{ code: '0', message: 'OK' }] });
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { messages: [{ code: '952', message: 'Invalid token' }] });
    if (mock.fail) return json(mock.fail.status, { messages: [{ code: String(mock.fail.code), message: `bad ${PASSWORD} ${TOKEN}` }] });
    return json(200, { response: { modId: '7' }, messages: [{ code: '0', message: 'OK' }] });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const cfg = { host: 'fms.example.test', database: 'Sales DB', account: 'admin', password: PASSWORD, baseUrlOverride: `http://127.0.0.1:${port}`, resolvedIp: '127.0.0.1', timeoutMs: 5000 };

await section('REMOTE', async () => {
  const r = await remoteUploadContainer(cfg, { layout: 'Invoices', recordId: 12, fieldName: 'Scan', repetition: 2, filename: '../a"b.pdf', mime: 'application/pdf', bytes: PDF });
  const up = mock.requests.find((q) => q.method === 'POST' && q.url.includes('/containers/'));
  check('upload path', up?.url === '/fmi/data/vLatest/databases/Sales%20DB/layouts/Invoices/records/12/containers/Scan/2', up?.url);
  check('multipart content-type', /^multipart\/form-data; boundary=/.test(up?.headers['content-type'] ?? ''));
  const text = up?.body.toString('latin1') ?? '';
  check('part name upload + sanitized filename', text.includes('name="upload"; filename="a_b.pdf"') && text.includes('Content-Type: application/pdf'), text.slice(0, 200));
  check('part carries bytes', up?.body.includes(Buffer.from(PDF)));
  check('modId returned', r.modId === 7);
  check('session balanced', mock.sessions === 1 && mock.logouts === 1, `${mock.sessions}/${mock.logouts}`);

  mock.fail = { status: 500, code: 102 };
  const err = await rejects(remoteUploadContainer(cfg, { layout: 'Invoices', recordId: 12, fieldName: 'Nope', filename: 'a.png', mime: 'image/png', bytes: PNG }));
  mock.fail = undefined;
  check('fm 102 -> 404 field', err?.status === 404 && err.code === 'remote-field-not-found', `${err?.status} ${err?.code}`);
  check('session balanced after error', mock.sessions === 2 && mock.logouts === 2);
  check('basic credentials never echoed', !String(err?.message).includes(Buffer.from(`admin:${PASSWORD}`).toString('base64')));

  const before = mock.requests.length;
  const noPin = await rejects(remoteUploadContainer({ ...cfg, baseUrlOverride: undefined, resolvedIp: undefined }, { layout: 'L', recordId: 1, fieldName: 'F', filename: 'a.pdf', mime: 'application/pdf', bytes: PDF }));
  check('missing resolvedIp -> 403', noPin?.status === 403 && noPin.code === 'host-not-allowed');
  const wrongPin = await rejects(remoteUploadContainer({ ...cfg, resolvedIp: '10.9.8.7' }, { layout: 'L', recordId: 1, fieldName: 'F', filename: 'a.pdf', mime: 'application/pdf', bytes: PDF }));
  check('contradicted resolvedIp -> 403', wrongPin?.status === 403 && wrongPin.code === 'host-not-allowed');
  check('no request sent when pin fails', mock.requests.length === before);
  check('no secret in pin errors', ![noPin, wrongPin].some((e) => String(e?.message).includes(PASSWORD)));

  const oversized = await rejects(remoteUploadContainer(cfg, { layout: 'L', recordId: 1, fieldName: 'F', filename: 'a.bin', mime: 'application/octet-stream', bytes: new Uint8Array(MAX_CONTAINER_UPLOAD_BYTES + 1) }));
  check('remote oversized -> 413', oversized?.status === 413);

  const c = await remoteClearContainer(cfg, { layout: 'Invoices', recordId: 12, fieldName: 'Scan', repetition: 3 });
  const patch = mock.requests.findLast((q) => q.method === 'PATCH');
  check('clear PATCH path', patch?.url === '/fmi/data/vLatest/databases/Sales%20DB/layouts/Invoices/records/12');
  check('clear body field(rep) empty', JSON.stringify(JSON.parse(patch?.body.toString() ?? '{}').fieldData) === '{"Scan(3)":""}');
  check('clear modId', c.modId === 7);
  check('session balanced after clear', mock.sessions === mock.logouts, `${mock.sessions}/${mock.logouts}`);
  check('no request carried the password in clear text', !mock.requests.some((q) => q.body.includes(Buffer.from(PASSWORD)) || q.url.includes(PASSWORD)));
});
server.close();

// =============================================================================================
await section('LOCAL', () => {
  const src = join(REPO, 'fixtures/inputs/Flicks.fmp12');
  const srcSha = sha(readFileSync(src));
  const dir = mkdtempSync(join(tmpdir(), 'u2c-'));
  try {
    const copy = join(dir, 'Flicks.fmp12');
    copyFileSync(src, copy);
    let buf = readFileSync(copy);
    const TABLE = 172;
    const FIELD = 30;
    const treeOf = (b) => {
      const db = new FmpDatabase(bufferSource(b));
      return { db, root: buildTree(db.file, () => true, db.file.chunks(undefined, [TABLE])) };
    };
    const other = (b) => [...containerBlobs(new FmpDatabase(bufferSource(b)).file, 129)].map((x) => `${x.id}:${sha(x.data)}`).join(',');
    const otherBefore = other(buf);
    let { root } = treeOf(buf);
    const rid = root.child(TABLE, 5)?.numbered()[0]?.[0];
    check('fixture record present', rid !== undefined);

    // 1) write a PDF
    const w1 = buildLocalContainerBlobEdits(root, TABLE, rid, FIELD, 1, { filename: '../Report.pdf', mime: 'application/pdf', bytes: PDF });
    buf = mutateCatalog(buf, w1.edits).file;
    ({ root } = treeOf(buf));
    const refOf = (r) => { const v = r.child(TABLE, 5, rid)?.kv.get(FIELD); return v ? parseContainerBlobId(decodeTextExact(v)) : undefined; };
    const ref1 = refOf(root);
    check('record references new blob', w1.blobId !== null && ref1 === w1.blobId, `${ref1} vs ${w1.blobId}`);
    const b1 = readContainerBlob(w1.blobId, root.child(TABLE, 31, 5, w1.blobId));
    const p1 = selectContainerPayload(b1);
    check('pdf reads back', p1?.kind === 'pdf' && eq(p1.data, PDF) && p1.filename === 'Report.pdf', `${p1?.kind} ${p1?.filename}`);
    check('fnam kind file', b1.kind === 'file' && b1.type === 'PDF ');

    // 2) replace with a PNG
    const w2 = buildLocalContainerBlobEdits(root, TABLE, rid, FIELD, 1, { filename: 'poster.png', mime: 'image/png', bytes: PNG });
    buf = mutateCatalog(buf, w2.edits).file;
    ({ root } = treeOf(buf));
    check('new blob id allocated', w2.blobId === w1.blobId + 1);
    const b2 = readContainerBlob(w2.blobId, root.child(TABLE, 31, 5, w2.blobId));
    const p2 = selectContainerPayload(b2);
    check('png reads back as image', p2?.kind === 'image' && eq(p2.data, PNG) && b2.kind === 'image' && b2.filename === 'poster.png');
    check('old pdf blob removed', !root.child(TABLE, 31, 5, w1.blobId));
    check('record now references png', refOf(root) === w2.blobId);

    // 3) clear
    const w3 = buildLocalContainerBlobEdits(root, TABLE, rid, FIELD, 1, null);
    buf = mutateCatalog(buf, w3.edits).file;
    ({ root } = treeOf(buf));
    check('clear returns null blob', w3.blobId === null);
    check('field cleared', !root.child(TABLE, 5, rid)?.kv.has(FIELD));
    check('png blob removed', !root.child(TABLE, 31, 5, w2.blobId));
    check('noop clear has no edits', buildLocalContainerBlobEdits(root, TABLE, rid, FIELD, 1, null).edits.length === 0);
    check('other table blobs unchanged', other(buf) === otherBefore);
    check('file still opens', new FmpDatabase(bufferSource(buf)).schema.tables.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  check('source fixture unchanged', sha(readFileSync(src)) === srcSha);
});

// =============================================================================================
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.attrs = new Map();
    this.children = [];
    this.listeners = new Map();
    this.className = '';
    this._text = '';
    this.value = '';
    this.parent = null;
    this.files = undefined;
    const self = this;
    this.classList = {
      add(c) { const s = new Set(self.className.split(' ').filter(Boolean)); s.add(c); self.className = [...s].join(' '); },
      remove(c) { self.className = self.className.split(' ').filter((x) => x && x !== c).join(' '); },
    };
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get firstChild() { return this.children[0] ?? null; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  append(...c) { for (const x of c) { const n = typeof x === 'string' ? Object.assign(new El('#text'), { textContent: x }) : x; n.parent = this; this.children.push(n); } }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; } }
  addEventListener(t, fn) { (this.listeners.get(t) ?? this.listeners.set(t, []).get(t)).push(fn); }
  fire(t, ev = {}) { for (const fn of this.listeners.get(t) ?? []) fn({ preventDefault() {}, stopPropagation() {}, target: this, ...ev }); }
  click() { this.fire('click'); }
  all(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.all?.(pred, out); } return out; }
  byClass(cls) { return this.all((c) => (c.className ?? '').split(' ').includes(cls))[0]; }
}
globalThis.document = { createElement: (t) => new El(t) };
const { renderContainerControl } = await import('../src/client/container-control.ts');

await section('DOM', () => {
  const base = { label: 'Poster', tableId: 172, recordId: 3, fieldId: 30 };
  const img = renderContainerControl({ ...base, hasValue: true, kind: 'image', viewUrl: '/v', downloadUrl: '/v?download=1', filename: 'p.png' });
  const tag = img.byClass('fm-container-img');
  check('image renders img', tag?.tagName === 'IMG' && tag.getAttribute('src') === '/v');
  check('image download link', img.byClass('fm-container-download')?.getAttribute('href') === '/v?download=1');
  check('read-only has no upload/clear', !img.byClass('fm-container-upload') && !img.byClass('fm-container-clear'));
  tag.fire('error');
  check('image error falls back to file card', !!img.byClass('fm-container-card') && !img.byClass('fm-container-img'));

  const pdf = renderContainerControl({ ...base, hasValue: true, kind: 'pdf', viewUrl: '/v', downloadUrl: '/v?download=1', filename: 'Report.pdf' });
  const open = pdf.byClass('fm-container-open');
  check('pdf card badge + name', pdf.byClass('fm-container-badge-pdf')?.textContent === 'PDF' && pdf.byClass('fm-container-filename')?.textContent === 'Report.pdf');
  check('pdf open new tab', open?.getAttribute('href') === '/v' && open.getAttribute('target') === '_blank' && /noopener/.test(open.getAttribute('rel')));
  check('pdf download', pdf.byClass('fm-container-download')?.getAttribute('download') === 'Report.pdf');

  const file = renderContainerControl({ ...base, hasValue: true, kind: 'file', downloadUrl: '/d', filename: 'data.zip' });
  check('file card + download', file.byClass('fm-container-file') && file.byClass('fm-container-download')?.getAttribute('href') === '/d' && !file.byClass('fm-container-img'));

  const calls = [];
  const w = renderContainerControl({ ...base, hasValue: true, kind: 'pdf', viewUrl: '/v', downloadUrl: '/d', filename: 'a.pdf', writable: true, onUpload: (f) => calls.push(['up', f.name]), onClear: () => calls.push(['clear']) });
  const replace = w.byClass('fm-container-upload');
  const input = w.byClass('fm-container-file-input');
  let picked = false;
  input.click = () => { picked = true; };
  replace.fire('click');
  check('replace opens picker', replace.textContent === 'Replace' && picked);
  input.files = [{ name: 'new.pdf' }];
  input.fire('change');
  check('upload callback', calls.some((c) => c[0] === 'up' && c[1] === 'new.pdf'));
  w.byClass('fm-container-clear').fire('click');
  check('clear callback', calls.some((c) => c[0] === 'clear'));
  w.fire('drop', { dataTransfer: { files: [{ name: 'dropped.png' }] } });
  check('drop uploads', calls.some((c) => c[1] === 'dropped.png'));

  const empty = renderContainerControl({ ...base, hasValue: false, writable: true, onUpload: () => {} });
  check('empty writable shows Upload only', empty.className.includes('fm-container-empty') && empty.byClass('fm-container-upload')?.textContent === 'Upload' && !empty.byClass('fm-container-clear') && !empty.byClass('fm-container-download'));
  const emptyRo = renderContainerControl({ ...base, hasValue: false });
  check('empty read-only has no actions', !emptyRo.byClass('fm-container-actions'));
});

await section('HOST-TRANSACT-CONTAINER', async () => {
  // B4 regression: exercise transactContainer end-to-end through Host.open on a temp copy of Flicks (MOVIE.poster = 172/30).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'u2c-host-')));
  const dbName = 'FlicksCnt';
  copyFileSync(join(REPO, 'fixtures/inputs/Flicks.fmp12'), join(dir, `${dbName}.fmp12`));
  let host;
  try {
    host = await Host.open({ hostingRoot: dir, databases: [{ name: dbName, file: `${dbName}.fmp12` }] }, () => {});
    const l0 = host.acquire(dbName);
    const snap0 = l0.snapshot;
    const pr = buildRemotePrincipal(snap0, 'Admin', new Uint8Array(0));
    let recId;
    for (const r of snap0.scan(172, { deadline: Date.now() + 10_000, check() {} })) { recId = r.id; break; }
    l0.release();
    check('host-principal-ok', pr.ok && typeof recId === 'number', `recId=${recId}`);
    const up = await transactContainer(host, {
      database: dbName,
      principal: pr.principal,
      tableId: 172,
      recordId: recId,
      fieldId: 30,
      repetition: 1,
      payload: { filename: 'contract.pdf', mime: 'application/pdf', bytes: PDF },
    });
    check('host-transact-upload-ok', up.ok && up.generation > snap0.generation.seq && typeof up.blobId === 'number', JSON.stringify(up));
    const l1 = host.acquire(dbName);
    const p1 = up.ok && up.blobId ? l1.snapshot.readContainerPayload(172, up.blobId) : undefined;
    l1.release();
    check('host-transact-readback-pdf', p1?.kind === 'pdf' && p1?.mime === 'application/pdf' && p1?.filename === 'contract.pdf', JSON.stringify(p1 && { kind: p1.kind, mime: p1.mime, filename: p1.filename }));
    const clr = await transactContainer(host, {
      database: dbName,
      principal: { ...pr.principal, generation: up.ok ? up.generation : pr.principal.generation },
      tableId: 172,
      recordId: recId,
      fieldId: 30,
      repetition: 1,
      payload: null,
    });
    check('host-transact-clear-ok', clr.ok && clr.blobId === null, JSON.stringify(clr));
  } finally {
    try { host?.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(failures === 0 ? '\nALL PASS u2-container-upload-pdf' : `\n${failures} FAILURE(S) u2-container-upload-pdf`);
process.exit(failures === 0 ? 0 : 1);
