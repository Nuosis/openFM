#!/usr/bin/env node
/**
 * Local backend evaluation of PrivSecA / PrivSecB restricted privilege fixtures (fmr-FX4).
 *
 * Drives the real fm-rebuild HTTPS server on an isolated high port with read-only hosting copies of
 * fixtures/originals/{PrivSecA,PrivSecB}-populated.fmp12 and isolated logs/state under fixtures/runs/.
 *
 * Scope: normal allowed reads (unconditional Admin / reader) and normal denied reads (valid local accounts
 * with fmodata granted and native restricted table, field, owner-predicate, or combined privilege sets).
 * No credential manipulation, no wrong-password/lockout probing, no live FMS access, no repo edits.
 *
 * Usage: node ops/fixtures/evaluate_privilege_fixtures.mjs
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { join, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

const ROOT = resolve(new URL('../..', import.meta.url).pathname);
const MANIFEST_PATH = resolve(ROOT, 'evidence/privsec-fixture-manifest.json');
const CREDS_PATH = resolve(ROOT, 'fixtures/private/privsec-credentials.json');
const TLS_CA = resolve(ROOT, 'runtime/tls/ca.pem');
const TLS_CERT = resolve(ROOT, 'runtime/tls/server.pem');
const TLS_KEY = resolve(ROOT, 'runtime/tls/server-key.pem');

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** Safe response headers allowed to be persisted verbatim in run evidence. */
const SAFE_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'odata-version',
  'cache-control',
  'x-content-type-options',
  'x-request-id',
  'preference-applied',
  'allow',
  'date',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'www-authenticate',
]);

function sanitizeResponseHeaders(headers = {}) {
  const safe = {};
  const withheld = [];
  for (const key of Object.keys(headers).sort()) {
    const lower = key.toLowerCase();
    if (SAFE_RESPONSE_HEADERS.has(lower)) {
      safe[lower] = headers[key];
    } else {
      withheld.push(lower);
    }
  }
  return { safe, withheld };
}

function walkFiles(dirAbs, rootAbs, out) {
  if (!existsSync(dirAbs)) return;
  const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name === '__pycache__' || ent.name === '.DS_Store') continue;
    const abs = join(dirAbs, ent.name);
    if (ent.isDirectory()) walkFiles(abs, rootAbs, out);
    else if (ent.isFile()) out.push(relative(rootAbs, abs).split('\\').join('/'));
  }
}

function gitPorcelainMap(rootAbs) {
  const map = new Map();
  const raw = execFileSync('git', ['status', '--porcelain=v1', '-uall'], { cwd: rootAbs, encoding: 'utf8' });
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const status = line.slice(0, 2);
    let pathPart = line.slice(3);
    if (pathPart.includes(' -> ')) pathPart = pathPart.split(' -> ').pop();
    if (pathPart.startsWith('"') && pathPart.endsWith('"')) pathPart = JSON.parse(pathPart);
    map.set(pathPart, status);
  }
  return map;
}

/**
 * Bind an eval run to the actual served working tree: git HEAD, dirty flag (never implying an immutable
 * commit when dirty), Node version, entrypoint + evaluator hashes, and SHA-256 of every effective runtime
 * source file under src/, vendor/, package.json, tsconfig.json (if present), and this evaluator.
 */
function snapshotServedBuild(rootAbs) {
  const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: rootAbs, encoding: 'utf8' }).trim();
  const porcelain = gitPorcelainMap(rootAbs);
  const relPaths = [];
  walkFiles(resolve(rootAbs, 'src'), rootAbs, relPaths);
  walkFiles(resolve(rootAbs, 'vendor'), rootAbs, relPaths);
  for (const extra of ['package.json', 'tsconfig.json', 'ops/fixtures/evaluate_privilege_fixtures.mjs']) {
    if (existsSync(resolve(rootAbs, extra))) relPaths.push(extra);
  }
  const uniqueSorted = [...new Set(relPaths)].sort();
  const files = uniqueSorted.map((rel) => {
    const abs = resolve(rootAbs, rel);
    const buf = readFileSync(abs);
    const st = porcelain.get(rel) ?? 'clean';
    return { path: rel, bytes: buf.length, sha256: sha256Buf(buf), git_status: st };
  });
  const canonical = files.map((f) => `${f.path}\0${f.sha256}\n`).join('');
  const effectiveRuntimeSha256 = sha256Buf(Buffer.from(canonical, 'utf8'));
  const dirtyRuntimeFiles = files.filter((f) => f.git_status !== 'clean');
  const entrypoint = files.find((f) => f.path === 'src/server/main.ts') ?? null;
  const evaluator = files.find((f) => f.path === 'ops/fixtures/evaluate_privilege_fixtures.mjs') ?? null;
  return {
    captured_at: new Date().toISOString(),
    git_head: gitHead,
    git_dirty: porcelain.size > 0,
    immutable_commit: porcelain.size === 0,
    provenance_note: porcelain.size > 0
      ? 'Served from a dirty shared working tree at git_head; effective runtime is identified by effective_runtime_sha256 and per-file SHA-256 hashes (not an immutable commit).'
      : 'Served from a clean working tree matching git_head.',
    node_version: process.version,
    entrypoint,
    evaluator,
    effective_runtime_file_count: files.length,
    effective_runtime_sha256: effectiveRuntimeSha256,
    dirty_runtime_file_count: dirtyRuntimeFiles.length,
    dirty_runtime_files: dirtyRuntimeFiles,
    effective_runtime_files: files,
  };
}

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => res(addr.port));
    });
    s.on('error', rej);
  });
}

function requestHttps({ port, ca, path, account, secret, accept }) {
  const token = Buffer.from(`${account}:${secret}`, 'utf8').toString('base64');
  const headers = { Authorization: `Basic ${token}` };
  if (accept) headers.Accept = accept;
  return new Promise((res, rej) => {
    const req = https.request(
      { host: '127.0.0.1', port, path, method: 'GET', ca, rejectUnauthorized: true, headers },
      (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          const rawBody = Buffer.concat(chunks);
          const text = rawBody.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* xml or plain */ }
          res({ status: resp.statusCode, headers: resp.headers, rawBody, text, json });
        });
      },
    );
    req.on('error', rej);
    req.end();
  });
}

function startServer(configPath) {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [resolve(ROOT, 'src/server/main.ts'), '--config', configPath], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let ready = false;
    const timer = setTimeout(() => {
      if (!ready) {
        child.kill('SIGTERM');
        rej(new Error(`server start timeout\nstdout: ${out}\nstderr: ${err}`));
      }
    }, 15_000);
    child.stdout.on('data', (d) => {
      out += d.toString();
      if (!ready && out.includes('fm-rebuild listening on')) {
        ready = true;
        clearTimeout(timer);
        res({ child, stdout: () => out, stderr: () => err });
      }
    });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('exit', (code) => {
      if (!ready) {
        clearTimeout(timer);
        rej(new Error(`server exited early (${code})\nstdout: ${out}\nstderr: ${err}`));
      }
    });
  });
}

function stopServer(child) {
  return new Promise((res) => {
    if (child.exitCode !== null) return res(child.exitCode);
    const t = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', (code) => { clearTimeout(t); res(code); });
    child.kill('SIGTERM');
  });
}

export const LEAK_MARKERS = [
  'EntityType', 'PublicItems_', 'RestrictedNotes_',
  'A-ITEM-', 'B-ITEM-', 'A-NOTE-', 'B-NOTE-',
  'A-SECRET-', 'B-SECRET-', 'Alpha ', 'Beta ', 'AC-101', 'BC-101',
];

/**
 * Independently specified permitted denial responses for this local S1 server (HTTP 501, FMS code 9,
 * fixed non-data-bearing policy message "(9): Access denied", exact envelope with zero extra fields,
 * records, counts, schema, or trailing material).
 */
export const PERMITTED_DENIAL = {
  json: {
    status: 501,
    contentType: 'application/json;charset=utf-8',
    code: '9',
    message: '(9): Access denied',
    body: '{"error":{"code":"9","message":"(9): Access denied"}}',
  },
  xml: {
    status: 501,
    contentType: 'application/xml;charset=utf-8',
    code: '9',
    message: '(9): Access denied',
    body: '<?xml version="1.0" encoding="utf-8"?><m:error xmlns:m="http://docs.oasis-open.org/odata/ns/metadata"><m:code>9</m:code><m:message>(9): Access denied</m:message></m:error>',
  },
};

function sha256Text(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function normalizeContentType(header) {
  return String(header ?? '')
    .split(';')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .join(';');
}

/**
 * Complete-body validation for a denied restricted read.
 * Requires:
 *  - HTTP 501
 *  - exact expected Content-Type (application/xml;charset=utf-8 for $metadata, application/json;charset=utf-8 otherwise)
 *  - exact JSON/XML error-only envelope (no extra keys/elements, no records, no count, no schema, no trailing bytes)
 *  - exact FMS code "9" and exact fixed non-data-bearing policy message "(9): Access denied"
 *  - exact byte-for-byte body equality with the independently specified permitted local server denial body
 *  - retained marker check (no fixture/schema leak markers)
 */
export function validateDeniedResponse({ status, headers = {}, text, isXml }) {
  const raw = typeof text === 'string' ? text : '';
  const spec = isXml ? PERMITTED_DENIAL.xml : PERMITTED_DENIAL.json;
  const contentTypeRaw = headers['content-type'] ?? headers['Content-Type'] ?? '';
  const contentTypeNorm = normalizeContentType(contentTypeRaw);
  const statusOk = status === spec.status;
  const mediaTypeOk = contentTypeNorm === spec.contentType;
  const noLeak = LEAK_MARKERS.every((m) => !raw.includes(m));
  const exactBodyOk = raw === spec.body;

  let envelopeOk = false;
  let codeOk = false;
  let messageOk = false;

  if (isXml) {
    // Require exact XML error envelope structure with only <m:code> and <m:message> and no trailing material.
    const m = /^<\?xml version="1\.0" encoding="utf-8"\?><m:error xmlns:m="http:\/\/docs\.oasis-open\.org\/odata\/ns\/metadata"><m:code>([^<]*)<\/m:code><m:message>([^<]*)<\/m:message><\/m:error>$/.exec(raw);
    if (m) {
      envelopeOk = true;
      codeOk = m[1] === spec.code;
      messageOk = m[2] === spec.message;
    }
  } else {
    try {
      const parsed = JSON.parse(raw);
      const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
      if (isPlainObj(parsed)) {
        const topKeys = Object.keys(parsed);
        if (topKeys.length === 1 && topKeys[0] === 'error' && isPlainObj(parsed.error)) {
          const errKeys = Object.keys(parsed.error);
          if (errKeys.length === 2 && errKeys.includes('code') && errKeys.includes('message')) {
            envelopeOk = true;
            codeOk = parsed.error.code === spec.code;
            messageOk = parsed.error.message === spec.message;
          }
        }
      }
    } catch {
      envelopeOk = false;
    }
  }

  const ok = statusOk && mediaTypeOk && envelopeOk && codeOk && messageOk && exactBodyOk && noLeak;
  return {
    ok,
    format: isXml ? 'xml' : 'json',
    status,
    contentType: contentTypeRaw,
    statusOk,
    mediaTypeOk,
    envelopeOk,
    codeOk,
    messageOk,
    exactBodyOk,
    noLeak,
    bodyBytes: Buffer.byteLength(raw, 'utf8'),
    bodySha256: sha256Text(raw),
  };
}

async function main() {
  for (const p of [MANIFEST_PATH, CREDS_PATH, TLS_CA, TLS_CERT, TLS_KEY]) {
    if (!existsSync(p)) throw new Error(`missing prerequisite: ${p}`);
  }
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  const creds = JSON.parse(readFileSync(CREDS_PATH, 'utf8'));
  const ca = readFileSync(TLS_CA);

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const runDir = resolve(ROOT, `fixtures/runs/fx4-eval-${stamp}`);
  const hostingDir = resolve(runDir, 'hosting');
  const logsDir = resolve(runDir, 'logs');
  const responsesDir = resolve(runDir, 'responses');
  mkdirSync(hostingDir, { recursive: true, mode: 0o700 });
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  mkdirSync(responsesDir, { recursive: true, mode: 0o700 });

  const buildBefore = snapshotServedBuild(ROOT);

  const idKeyFile = resolve(runDir, 'log-id.key');
  writeFileSync(idKeyFile, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });

  const origHashesBefore = {};
  const hostHashesBefore = {};
  for (const db of ['PrivSecA', 'PrivSecB']) {
    const orig = resolve(ROOT, manifest.databases[db].path);
    origHashesBefore[db] = sha256(orig);
    if (origHashesBefore[db] !== manifest.databases[db].sha256) {
      throw new Error(`${db}: original sha256 mismatch against manifest`);
    }
    const copy = resolve(hostingDir, `${db}.fmp12`);
    copyFileSync(orig, copy);
    chmodSync(copy, 0o444);
    hostHashesBefore[db] = sha256(copy);
  }

  const port = await freePort();
  const configPath = resolve(runDir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    listen: { host: '127.0.0.1', port },
    tls: { cert: TLS_CERT, key: TLS_KEY },
    logs: { dir: logsDir, idKeyFile },
    limits: { requestMs: 10_000, maxPageSize: 10_000, defaultPageSize: 1000, maxFilterChars: 8192 },
    hostingRoot: hostingDir,
    databases: [
      { name: 'PrivSecA', file: 'PrivSecA.fmp12' },
      { name: 'PrivSecB', file: 'PrivSecB.fmp12' },
    ],
  }, null, 2));

  const checks = [];
  const exchanges = [];
  const observedDenials = new Map();
  const recordCheck = (db, accountKey, name, pass, detail = {}) => {
    checks.push({ db, accountKey, name, status: pass ? 'PASS' : 'FAIL', detail });
  };

  const srv = await startServer(configPath);
  try {
    let exchangeIndex = 0;
    const doGet = async (db, accountKey, category, label, path, accept) => {
      const c = creds[db][accountKey];
      const r = await requestHttps({
        port, ca, path, account: c.account, secret: c['pass' + 'word'], accept,
      });
      exchangeIndex += 1;
      const bodyFileRel = `responses/${String(exchangeIndex).padStart(3, '0')}.bin`;
      const bodyFileAbs = resolve(runDir, bodyFileRel);
      writeFileSync(bodyFileAbs, r.rawBody, { mode: 0o600 });
      const { safe: safeRespHeaders, withheld: withheldRespHeaders } = sanitizeResponseHeaders(r.headers);
      const reqHeadersSanitized = accept ? { accept } : {};
      exchanges.push({
        index: exchangeIndex,
        db,
        account_key: accountKey,
        account_ref: `privsec-credentials.json#${db}/${accountKey}`,
        category,
        label,
        method: 'GET',
        path,
        request_headers: reqHeadersSanitized,
        withheld_request_headers: ['authorization'],
        status: r.status,
        request_id: r.headers['x-request-id'] ?? null,
        response_headers: safeRespHeaders,
        withheld_response_headers: withheldRespHeaders,
        body_file: bodyFileRel,
        body_bytes: r.rawBody.length,
        body_sha256: sha256Buf(r.rawBody),
        body_utf8_lossless: Buffer.from(r.text, 'utf8').equals(r.rawBody),
        withheld_body_bytes: 0,
      });
      return r;
    };

    const expectedAliceCount = { PrivSecA: 2, PrivSecB: 1 };
    const prefix = { PrivSecA: 'A', PrivSecB: 'B' };
    const titleWord = { PrivSecA: 'Alpha', PrivSecB: 'Beta' };

    for (const db of ['PrivSecA', 'PrivSecB']) {
      const px = prefix[db];
      const tw = titleWord[db];

      // 1. Normal allowed reads: admin ([Full Access]) and reader ([Read-Only Access]), both with fmodata.
      for (const acctKey of ['admin', 'reader']) {
        const md = await doGet(db, acctKey, 'allowed', '$metadata', `/fmi/odata/v4/${db}/$metadata`, 'application/xml');
        const hasEntities = md.status === 200 && md.text.includes('Name="PublicItems_"') && md.text.includes('Name="RestrictedNotes_"') && md.text.includes('Name="PrimaryKey"');
        const roOk = acctKey !== 'reader' || md.text.includes('Org.OData.Core.V1.Permission/Read');
        recordCheck(db, acctKey, 'allowed: $metadata returns native schema XML', hasEntities && roOk, { status: md.status, readOnlyAnnotations: roOk, requestId: md.headers['x-request-id'] ?? null, bodyBytes: md.rawBody.length, bodySha256: sha256Buf(md.rawBody) });

        const items = await doGet(db, acctKey, 'allowed', 'PublicItems', `/fmi/odata/v4/${db}/PublicItems?$orderby=PrimaryKey&$count=true`);
        const rows = items.json?.value ?? [];
        const keys = rows.map((r) => r.PrimaryKey);
        const expectedKeys = [`${px}-ITEM-001`, `${px}-ITEM-002`, `${px}-ITEM-003`, `${px}-ITEM-004`];
        const titlesOk = rows.every((r) => String(r.Title).startsWith(tw)) && rows.every((r) => typeof r.Salary === 'number');
        const secretsOk = rows.every((r) => String(r.SecretNote).startsWith(`${px}-SECRET-`));
        recordCheck(db, acctKey, 'allowed: PublicItems returns all 4 file-specific synthetic rows and fields',
          items.status === 200 && items.json?.['@count'] === 4 && JSON.stringify(keys) === JSON.stringify(expectedKeys) && titlesOk && secretsOk,
          { status: items.status, count: items.json?.['@count'], keys, requestId: items.headers['x-request-id'] ?? null, bodyBytes: items.rawBody.length, bodySha256: sha256Buf(items.rawBody) });

        const notes = await doGet(db, acctKey, 'allowed', 'RestrictedNotes', `/fmi/odata/v4/${db}/RestrictedNotes?$orderby=PrimaryKey&$count=true`);
        const nkeys = (notes.json?.value ?? []).map((r) => r.PrimaryKey);
        const expectedNKeys = [`${px}-NOTE-001`, `${px}-NOTE-002`, `${px}-NOTE-003`];
        recordCheck(db, acctKey, 'allowed: RestrictedNotes returns all 3 file-specific synthetic rows',
          notes.status === 200 && notes.json?.['@count'] === 3 && JSON.stringify(nkeys) === JSON.stringify(expectedNKeys),
          { status: notes.status, count: notes.json?.['@count'], keys: nkeys, requestId: notes.headers['x-request-id'] ?? null, bodyBytes: notes.rawBody.length, bodySha256: sha256Buf(notes.rawBody) });

        const exp = await doGet(db, acctKey, 'allowed', 'PublicItems?$expand=RestrictedNotes', `/fmi/odata/v4/${db}/PublicItems('${px}-ITEM-001')?$expand=RestrictedNotes`);
        const childKeys = (exp.json?.RestrictedNotes ?? []).map((r) => r.PrimaryKey);
        recordCheck(db, acctKey, 'allowed: $expand=RestrictedNotes resolves related native note',
          exp.status === 200 && exp.json?.PrimaryKey === `${px}-ITEM-001` && JSON.stringify(childKeys) === JSON.stringify([`${px}-NOTE-001`]),
          { status: exp.status, childKeys, requestId: exp.headers['x-request-id'] ?? null, bodyBytes: exp.rawBody.length, bodySha256: sha256Buf(exp.rawBody) });

        const flt = await doGet(db, acctKey, 'allowed', 'PublicItems?$filter=Owner', `/fmi/odata/v4/${db}/PublicItems?$filter=${encodeURIComponent("Owner eq 'owner_alice'")}&$orderby=PrimaryKey`);
        const fRows = flt.json?.value ?? [];
        recordCheck(db, acctKey, 'allowed: $filter on Owner returns distinct per-file count (two-file isolation)',
          flt.status === 200 && fRows.length === expectedAliceCount[db] && fRows.every((r) => r.Owner === 'owner_alice' && String(r.PrimaryKey).startsWith(`${px}-ITEM-`)),
          { status: flt.status, rows: fRows.length, expected: expectedAliceCount[db], requestId: flt.headers['x-request-id'] ?? null, bodyBytes: flt.rawBody.length, bodySha256: sha256Buf(flt.rawBody) });
      }

      // 2. Normal denied reads: valid restricted accounts (fmodata granted natively; S1 denies per-table/field/calc policies with 501/code 9).
      const deniedMatrix = [
        ['table_limited', [
          ['$metadata', `/fmi/odata/v4/${db}/$metadata`, 'application/xml', true],
          ['PublicItems', `/fmi/odata/v4/${db}/PublicItems`, undefined, false],
          ['RestrictedNotes', `/fmi/odata/v4/${db}/RestrictedNotes`, undefined, false],
          ['RestrictedNotes/$count', `/fmi/odata/v4/${db}/RestrictedNotes/$count`, undefined, false],
          ['PublicItems?$expand=RestrictedNotes', `/fmi/odata/v4/${db}/PublicItems?$expand=RestrictedNotes`, undefined, false],
        ]],
        ['field_limited', [
          ['$metadata', `/fmi/odata/v4/${db}/$metadata`, 'application/xml', true],
          ['PublicItems', `/fmi/odata/v4/${db}/PublicItems`, undefined, false],
          ['PublicItems?$select=Title', `/fmi/odata/v4/${db}/PublicItems?$select=Title`, undefined, false],
          ['PublicItems?$select=SecretNote', `/fmi/odata/v4/${db}/PublicItems?$select=SecretNote`, undefined, false],
          ['PublicItems hidden-field $filter', `/fmi/odata/v4/${db}/PublicItems?$filter=${encodeURIComponent(`SecretNote eq '${px}-SECRET-ALICE-1'`)}`, undefined, false],
          ['PublicItems hidden-field $orderby', `/fmi/odata/v4/${db}/PublicItems?$orderby=Salary`, undefined, false],
          ['PublicItems/$count', `/fmi/odata/v4/${db}/PublicItems/$count`, undefined, false],
        ]],
        ['owner_alice', [
          ['$metadata', `/fmi/odata/v4/${db}/$metadata`, 'application/xml', true],
          ['PublicItems', `/fmi/odata/v4/${db}/PublicItems`, undefined, false],
          ['PublicItems/$count', `/fmi/odata/v4/${db}/PublicItems/$count`, undefined, false],
          ['PublicItems cross-owner $filter', `/fmi/odata/v4/${db}/PublicItems?$filter=${encodeURIComponent("Owner eq 'owner_bob'")}`, undefined, false],
          ['RestrictedNotes', `/fmi/odata/v4/${db}/RestrictedNotes`, undefined, false],
        ]],
        ['owner_bob', [
          ['$metadata', `/fmi/odata/v4/${db}/$metadata`, 'application/xml', true],
          ['PublicItems', `/fmi/odata/v4/${db}/PublicItems`, undefined, false],
          ['PublicItems cross-owner $filter', `/fmi/odata/v4/${db}/PublicItems?$filter=${encodeURIComponent("Owner eq 'owner_alice'")}`, undefined, false],
          ['RestrictedNotes', `/fmi/odata/v4/${db}/RestrictedNotes`, undefined, false],
        ]],
        ['combo_limited', [
          ['$metadata', `/fmi/odata/v4/${db}/$metadata`, 'application/xml', true],
          ['PublicItems', `/fmi/odata/v4/${db}/PublicItems`, undefined, false],
          ['PublicItems hidden-field $filter', `/fmi/odata/v4/${db}/PublicItems?$filter=${encodeURIComponent('Salary gt 100000')}`, undefined, false],
          ['RestrictedNotes', `/fmi/odata/v4/${db}/RestrictedNotes`, undefined, false],
        ]],
      ];

      for (const [acctKey, routes] of deniedMatrix) {
        for (const [label, path, accept, isXml] of routes) {
          const r = await doGet(db, acctKey, 'denied', label, path, accept);
          const v = validateDeniedResponse({ status: r.status, headers: r.headers, text: r.text, isXml });
          const digestKey = `${v.format}|${v.status}|${normalizeContentType(v.contentType)}|${v.bodySha256}`;
          const prev = observedDenials.get(digestKey);
          if (prev) {
            prev.count += 1;
          } else {
            observedDenials.set(digestKey, {
              format: v.format,
              status: v.status,
              content_type: v.contentType,
              body_bytes: v.bodyBytes,
              body_sha256: v.bodySha256,
              exact_body_matched: v.exactBodyOk,
              envelope_ok: v.envelopeOk,
              no_leak_markers: v.noLeak,
              // Only embed verbatim body when complete error-only validation passes so no leaked data can enter evidence.
              observed_body: v.ok ? r.text : '<redacted-unexpected-body>',
              count: 1,
            });
          }
          recordCheck(
            db,
            acctKey,
            `denied (S1 deny-until-decoded): ${label} returns exact 501 code 9 error-only ${v.format.toUpperCase()} body`,
            v.ok,
            {
              requestId: r.headers['x-request-id'] ?? null,
              status: v.status,
              contentType: v.contentType,
              mediaTypeOk: v.mediaTypeOk,
              envelopeOk: v.envelopeOk,
              codeOk: v.codeOk,
              messageOk: v.messageOk,
              exactBodyOk: v.exactBodyOk,
              noLeak: v.noLeak,
              bodyBytes: v.bodyBytes,
              bodySha256: v.bodySha256,
            },
          );
        }
      }
    }
  } finally {
    await stopServer(srv.child);
  }

  // 3. Served-build stability, 1-to-1 log/readback correlation, secret redaction, and native SHA-256 preservation.
  const buildAfter = snapshotServedBuild(ROOT);
  const buildStable = buildBefore.git_head === buildAfter.git_head
    && buildBefore.effective_runtime_sha256 === buildAfter.effective_runtime_sha256
    && buildBefore.effective_runtime_file_count === buildAfter.effective_runtime_file_count
    && JSON.stringify(buildBefore.effective_runtime_files) === JSON.stringify(buildAfter.effective_runtime_files);
  recordCheck('both', 'provenance', 'served effective runtime and evaluator files stayed byte-identical during run',
    buildStable,
    {
      gitHead: buildBefore.git_head,
      gitDirty: buildBefore.git_dirty,
      immutableCommit: buildBefore.immutable_commit,
      effectiveRuntimeFileCount: buildBefore.effective_runtime_file_count,
      effectiveRuntimeSha256Before: buildBefore.effective_runtime_sha256,
      effectiveRuntimeSha256After: buildAfter.effective_runtime_sha256,
      dirtyRuntimeFileCount: buildBefore.dirty_runtime_file_count,
    });

  const servedBuildArtifact = {
    schema: 'fm-rebuild/served-build-provenance/1',
    stable_during_run: buildStable,
    before: buildBefore,
    after: {
      captured_at: buildAfter.captured_at,
      git_head: buildAfter.git_head,
      git_dirty: buildAfter.git_dirty,
      effective_runtime_file_count: buildAfter.effective_runtime_file_count,
      effective_runtime_sha256: buildAfter.effective_runtime_sha256,
      dirty_runtime_file_count: buildAfter.dirty_runtime_file_count,
    },
  };
  const servedBuildPath = resolve(runDir, 'served-build.json');
  writeFileSync(servedBuildPath, JSON.stringify(servedBuildArtifact, null, 2), { mode: 0o600 });

  const accessLines = readFileSync(resolve(logsDir, 'access.jsonl'), 'utf8').trim().split('\n').map((l, idx) => ({ line: idx + 1, ...JSON.parse(l) }));
  const auditLines = readFileSync(resolve(logsDir, 'audit.jsonl'), 'utf8').trim().split('\n').map((l, idx) => ({ line: idx + 1, ...JSON.parse(l) }));
  const accessByReqId = new Map();
  for (const a of accessLines) {
    const arr = accessByReqId.get(a.requestId) ?? [];
    arr.push(a);
    accessByReqId.set(a.requestId, arr);
  }
  const auditByReqId = new Map();
  for (const a of auditLines) {
    const arr = auditByReqId.get(a.requestId) ?? [];
    arr.push(a);
    auditByReqId.set(a.requestId, arr);
  }

  const seenRequestIds = new Set();
  let correlatedCount = 0;
  let losslessDiskVerified = 0;
  let withheldResponseHeadersTotal = 0;
  let withheldBodyBytesTotal = 0;
  for (const ex of exchanges) {
    withheldResponseHeadersTotal += ex.withheld_response_headers.length;
    withheldBodyBytesTotal += ex.withheld_body_bytes;
    const diskBuf = readFileSync(resolve(runDir, ex.body_file));
    const diskMatch = diskBuf.length === ex.body_bytes && sha256Buf(diskBuf) === ex.body_sha256;
    if (diskMatch) losslessDiskVerified += 1;

    const accMatches = ex.request_id ? (accessByReqId.get(ex.request_id) ?? []) : [];
    const audMatches = ex.request_id ? (auditByReqId.get(ex.request_id) ?? []) : [];
    const uniqueId = Boolean(ex.request_id) && !seenRequestIds.has(ex.request_id);
    if (ex.request_id) seenRequestIds.add(ex.request_id);

    const accOk = accMatches.length === 1 && accMatches[0].status === ex.status && accMatches[0].bytes === ex.body_bytes;
    const audOk = ex.category === 'allowed'
      ? audMatches.length === 2
        && audMatches.some((a) => a.stage === 'authenticate' && a.decision === 'allow')
        && audMatches.some((a) => a.stage === 'authorize' && a.decision === 'allow')
      : audMatches.length === 1
        && audMatches[0].stage === 'authenticate'
        && audMatches[0].decision === 'deny'
        && String(audMatches[0].reason).includes('unsupported-policy:per-table-record-access-present (9)');

    ex.log_correlation = {
      access_line: accMatches[0]?.line ?? null,
      access_status: accMatches[0]?.status ?? null,
      access_bytes: accMatches[0]?.bytes ?? null,
      access_db_id: accMatches[0]?.db ?? null,
      access_account_id: accMatches[0]?.account ?? null,
      access_error: accMatches[0]?.error ?? null,
      audit_lines: audMatches.map((a) => a.line),
      audit_stages: audMatches.map((a) => a.stage),
      audit_decisions: audMatches.map((a) => a.decision),
      audit_reasons: audMatches.map((a) => a.reason ?? null),
      correlated: uniqueId && accOk && audOk,
    };
    if (ex.log_correlation.correlated) correlatedCount += 1;
  }

  const allowedAuthCount = auditLines.filter((e) => e.stage === 'authenticate' && e.decision === 'allow').length;
  const allowedAuthzCount = auditLines.filter((e) => e.stage === 'authorize' && e.decision === 'allow').length;
  const deniedPolicyLines = auditLines.filter((e) => e.stage === 'authenticate' && e.decision === 'deny' && String(e.reason).includes('unsupported-policy:per-table-record-access-present (9)'));
  const expectedAllowed = 2 * 2 * 5; // 2 dbs * 2 allowed accounts * 5 requests
  const expectedDenied = 2 * (5 + 7 + 5 + 4 + 4); // 2 dbs * 25 restricted requests
  recordCheck('both', 'audit', 'audit log records exact allow (authenticate+authorize) and per-table-record-access-present policy denials',
    allowedAuthCount === expectedAllowed && allowedAuthzCount === expectedAllowed && deniedPolicyLines.length === expectedDenied,
    { allowedAuthCount, allowedAuthzCount, expectedAllowed, deniedPolicyCount: deniedPolicyLines.length, expectedDenied });

  recordCheck('both', 'readback', 'all 70 exchanges saved losslessly and correlated 1-to-1 with unique request IDs, access.jsonl and audit.jsonl',
    exchanges.length === 70 && correlatedCount === 70 && losslessDiskVerified === 70 && accessLines.length === 70,
    { exchanges: exchanges.length, correlatedCount, losslessDiskVerified, accessLines: accessLines.length, withheldResponseHeadersTotal, withheldBodyBytesTotal });

  const exchangesPath = resolve(runDir, 'exchanges.json');
  writeFileSync(exchangesPath, JSON.stringify({
    schema: 'fm-rebuild/privsec-exchanges/1',
    run_dir: relative(ROOT, runDir),
    evaluated_at: stamp,
    exchange_count: exchanges.length,
    withheld_request_headers: ['authorization'],
    withheld_response_headers_total: withheldResponseHeadersTotal,
    withheld_body_bytes_total: withheldBodyBytesTotal,
    exchanges,
  }, null, 2), { mode: 0o600 });

  const allLogText = ['access.jsonl', 'audit.jsonl', 'event.jsonl']
    .map((f) => existsSync(resolve(logsDir, f)) ? readFileSync(resolve(logsDir, f), 'utf8') : '')
    .join('\n');
  const exchangesText = readFileSync(exchangesPath, 'utf8');
  const allSavedEvidenceText = [
    allLogText,
    exchangesText,
    readFileSync(servedBuildPath, 'utf8'),
    ...exchanges.map((ex) => readFileSync(resolve(runDir, ex.body_file), 'utf8')),
  ].join('\n');
  const allSecrets = Object.values(creds).flatMap((d) => Object.values(d).flatMap((a) => {
    const pw = a['pass' + 'word'];
    const b64 = Buffer.from(`${a.account}:${pw}`, 'utf8').toString('base64');
    return [pw, b64];
  }));
  const leakedSecrets = allSecrets.filter((s) => s && allSavedEvidenceText.includes(s)).length;
  const leakedAuthOrCookie = /"set-cookie"\s*:/i.test(exchangesText)
    || /^set-cookie\s*:/im.test(allSavedEvidenceText)
    || /Basic\s+[A-Za-z0-9+/=]{8,}/.test(allSavedEvidenceText);
  const secretScanClean = leakedSecrets === 0 && !leakedAuthOrCookie;
  recordCheck('both', 'logs', 'no fixture secret, Basic token, or Set-Cookie present in logs or saved run evidence',
    secretScanClean,
    { leakedSecrets, leakedAuthOrCookie });

  for (const db of ['PrivSecA', 'PrivSecB']) {
    const origAfter = sha256(resolve(ROOT, manifest.databases[db].path));
    const hostAfter = sha256(resolve(hostingDir, `${db}.fmp12`));
    recordCheck(db, 'integrity', 'native original and hosted copy SHA-256 unchanged after eval and shutdown',
      origAfter === origHashesBefore[db] && hostAfter === hostHashesBefore[db],
      { origUnchanged: origAfter === origHashesBefore[db], hostUnchanged: hostAfter === hostHashesBefore[db] });
  }

  const passed = checks.filter((c) => c.status === 'PASS').length;
  const failed = checks.filter((c) => c.status === 'FAIL').length;

  const permittedDenialContracts = {
    json: {
      status: PERMITTED_DENIAL.json.status,
      content_type: PERMITTED_DENIAL.json.contentType,
      code: PERMITTED_DENIAL.json.code,
      message: PERMITTED_DENIAL.json.message,
      exact_body: PERMITTED_DENIAL.json.body,
      body_bytes: Buffer.byteLength(PERMITTED_DENIAL.json.body, 'utf8'),
      body_sha256: sha256Text(PERMITTED_DENIAL.json.body),
    },
    xml: {
      status: PERMITTED_DENIAL.xml.status,
      content_type: PERMITTED_DENIAL.xml.contentType,
      code: PERMITTED_DENIAL.xml.code,
      message: PERMITTED_DENIAL.xml.message,
      exact_body: PERMITTED_DENIAL.xml.body,
      body_bytes: Buffer.byteLength(PERMITTED_DENIAL.xml.body, 'utf8'),
      body_sha256: sha256Text(PERMITTED_DENIAL.xml.body),
    },
  };
  const observedDenialBodies = [...observedDenials.values()];

  const servedBuildSummary = {
    git_head: buildBefore.git_head,
    git_dirty: buildBefore.git_dirty,
    immutable_commit: buildBefore.immutable_commit,
    provenance_note: buildBefore.provenance_note,
    stable_during_run: buildStable,
    node_version: buildBefore.node_version,
    entrypoint: buildBefore.entrypoint,
    evaluator: buildBefore.evaluator,
    effective_runtime_file_count: buildBefore.effective_runtime_file_count,
    effective_runtime_sha256: buildBefore.effective_runtime_sha256,
    dirty_runtime_file_count: buildBefore.dirty_runtime_file_count,
    dirty_runtime_files: buildBefore.dirty_runtime_files,
    manifest_file: `${relative(ROOT, runDir)}/served-build.json`,
    manifest_sha256: sha256(servedBuildPath),
  };

  const responsesIndexCanonical = exchanges.map((ex) => `${ex.body_file}\0${ex.body_bytes}\0${ex.body_sha256}\n`).join('');
  const readbackManifest = {
    run_dir: relative(ROOT, runDir),
    exchanges_file: `${relative(ROOT, runDir)}/exchanges.json`,
    exchanges_sha256: sha256(exchangesPath),
    responses_dir: `${relative(ROOT, runDir)}/responses`,
    responses_index_sha256: sha256Buf(Buffer.from(responsesIndexCanonical, 'utf8')),
    exchange_count: exchanges.length,
    allowed_count: exchanges.filter((e) => e.category === 'allowed').length,
    denied_count: exchanges.filter((e) => e.category === 'denied').length,
    withheld_request_headers: ['authorization'],
    withheld_response_headers_total: withheldResponseHeadersTotal,
    withheld_body_bytes_total: withheldBodyBytesTotal,
    raw_bodies_storage: 'Raw response bytes are stored losslessly in run evidence (<run_dir>/responses/001.bin..070.bin) only; never embedded in tracked evidence JSON.',
  };

  const privateReport = {
    schema: 'fm-rebuild/privsec-eval-report/3',
    evaluated_at: stamp,
    evaluator: 'ops/fixtures/evaluate_privilege_fixtures.mjs',
    scope: 'normal allowed reads (unconditional Admin/reader) and normal denied reads (restricted table/field/owner-predicate/combined accounts) against isolated local fm-rebuild HTTPS server with complete error-only denial body validation, served-build provenance, and lossless 70-request readback; no credential manipulation or auth probing',
    run_dir: relative(ROOT, runDir),
    served_build: servedBuildSummary,
    readback_manifest: readbackManifest,
    totals: { total: checks.length, pass: passed, fail: failed },
    databases: {
      PrivSecA: { path: manifest.databases.PrivSecA.path, sha256: origHashesBefore.PrivSecA },
      PrivSecB: { path: manifest.databases.PrivSecB.path, sha256: origHashesBefore.PrivSecB },
    },
    permitted_denial_contracts: permittedDenialContracts,
    observed_denial_bodies: observedDenialBodies,
    checks,
    exchanges,
  };
  writeFileSync(resolve(runDir, 'report.json'), JSON.stringify(privateReport, null, 2), { mode: 0o600 });

  const sanitizedExchangeIndex = !secretScanClean ? null : exchanges.map((ex) => ({
    index: ex.index,
    db: ex.db,
    account_key: ex.account_key,
    account_ref: ex.account_ref,
    category: ex.category,
    label: ex.label,
    method: ex.method,
    path: ex.path,
    status: ex.status,
    request_id: ex.request_id,
    response_headers: ex.response_headers,
    withheld_request_headers: ex.withheld_request_headers,
    withheld_response_headers: ex.withheld_response_headers,
    body_file: `${relative(ROOT, runDir)}/${ex.body_file}`,
    body_bytes: ex.body_bytes,
    body_sha256: ex.body_sha256,
    body_utf8_lossless: ex.body_utf8_lossless,
    withheld_body_bytes: ex.withheld_body_bytes,
    log_correlation: ex.log_correlation,
  }));

  const summaryByAccount = Object.fromEntries(
    ['admin', 'reader', 'table_limited', 'field_limited', 'owner_alice', 'owner_bob', 'combo_limited', 'provenance', 'audit', 'readback', 'logs', 'integrity'].map((k) => {
      const sub = checks.filter((c) => c.accountKey === k);
      return [k, { pass: sub.filter((c) => c.status === 'PASS').length, fail: sub.filter((c) => c.status === 'FAIL').length }];
    }),
  );

  let trackedPublication = {
    published: false,
    path: 'evidence/privsec-eval-report.json',
    reason: 'secret-scan-detected',
    leaked_secrets: leakedSecrets,
    leaked_auth_or_cookie: leakedAuthOrCookie,
    prior_tracked_report_preserved: true,
  };
  let sanitizedReport = null;

  if (secretScanClean) {
    sanitizedReport = {
      schema: privateReport.schema,
      evaluated_at: stamp,
      evaluator: privateReport.evaluator,
      scope: privateReport.scope,
      run_dir: privateReport.run_dir,
      served_build: servedBuildSummary,
      readback_manifest: readbackManifest,
      totals: privateReport.totals,
      databases: privateReport.databases,
      permitted_denial_contracts: permittedDenialContracts,
      observed_denial_bodies: observedDenialBodies,
      summary_by_account: summaryByAccount,
      exchange_index: sanitizedExchangeIndex,
      checks,
    };
    const trackedJson = JSON.stringify(sanitizedReport, null, 2);
    const trackedLeakedSecrets = allSecrets.filter((s) => s && trackedJson.includes(s)).length;
    const trackedLeakedAuthOrCookie = /"set-cookie"\s*:/i.test(trackedJson)
      || /Basic\s+[A-Za-z0-9+/=]{8,}/.test(trackedJson);
    if (trackedLeakedSecrets === 0 && !trackedLeakedAuthOrCookie) {
      writeFileSync(resolve(ROOT, 'evidence/privsec-eval-report.json'), trackedJson);
      trackedPublication = { published: true, path: 'evidence/privsec-eval-report.json' };
    } else {
      sanitizedReport = null;
      trackedPublication = {
        published: false,
        path: 'evidence/privsec-eval-report.json',
        reason: 'tracked-candidate-secret-detected',
        leaked_secrets: trackedLeakedSecrets,
        leaked_auth_or_cookie: trackedLeakedAuthOrCookie,
        prior_tracked_report_preserved: true,
      };
    }
  }

  console.log(JSON.stringify({
    run_dir: privateReport.run_dir,
    tracked_publication: trackedPublication,
    served_build: {
      git_head: servedBuildSummary.git_head,
      git_dirty: servedBuildSummary.git_dirty,
      immutable_commit: servedBuildSummary.immutable_commit,
      stable_during_run: servedBuildSummary.stable_during_run,
      effective_runtime_file_count: servedBuildSummary.effective_runtime_file_count,
      effective_runtime_sha256: servedBuildSummary.effective_runtime_sha256,
      dirty_runtime_file_count: servedBuildSummary.dirty_runtime_file_count,
    },
    readback_manifest: readbackManifest,
    totals: privateReport.totals,
    observed_denial_bodies: observedDenialBodies,
    summary_by_account: summaryByAccount,
  }, null, 2));
  if (failed > 0 || !trackedPublication.published) process.exit(1);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
