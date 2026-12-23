// Container field writes: upload / replace / clear for FMS-hosted files through the FileMaker Data API, a bounded
// dependency-free upload body parser for the client router, and native catalog edits for local .fmp12 files.
//
// Remote: `remote-runtime.ts` keeps its transport private and JSON-only, and its sessions do not expose the token, so
// the multipart upload uses a local transport that applies the same rules: loopback-only plain http for
// `baseUrlOverride`, every connection pinned to the policy-validated `resolvedIp` (403 `host-not-allowed` when it is
// missing, invalid or contradicted by an IP-literal host), Data API session logout in `finally`, and no credential or
// token in any error message. Clearing goes through `remoteUpdateRecord` (PATCH with an empty field value).
//
// Local: blob layout from Flicks [129,31,5,*] and [129,31,1] (see vendor containers.ts). Fields not decoded from a
// fixture are inferred and marked below: the blob k4 content hash (FileMaker's algorithm is not identified; md5 of the
// data is written), the blob k18 reference count, the blob k252 serial, and the record reference bytes
// (hex path-int + SCSU-quoted U+E000; read back by containerRefId, never observed on disk in a fixture).
import http from 'node:http';
import https from 'node:https';
import { createHash, randomBytes } from 'node:crypto';
import { isIP, type LookupFunction } from 'node:net';
import { ClientError, unsupported } from '../client-api/errors.ts';
import { remoteUpdateRecord, type FmsRemoteRuntimeConfig } from '../fms-http/remote-runtime.ts';
import { containerRefId, decodeTextExact, type Node } from '../../vendor/fmp12-reader/src/index.ts';
import { NativeWriteError } from './blocks.ts';
import type { CatalogEdit } from './catalog-chunks.ts';
import { decodeSerialKey, encodeSerialKey } from './encode.ts';
import { encPathInt } from './split.ts';
import { MAX_CONTAINER_UPLOAD_BYTES, encodeContainerStreams, sanitizeFilename, sniffContainerMime } from './media.ts';

// ---------------------------------------------------------------------------------------------
// Remote transport (pinned, binary bodies)
// ---------------------------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const stripBrackets = (h: string) => (h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h);
const hostNotAllowed = () => new ClientError(403, 'host-not-allowed', 'Remote runtime requires a policy-validated resolvedIp destination');

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

function assertConfig(cfg: FmsRemoteRuntimeConfig | undefined): asserts cfg is FmsRemoteRuntimeConfig {
  if (!cfg || !cfg.host || !cfg.database || !cfg.account || typeof cfg.password !== 'string') {
    throw unsupported('remote-runtime-credentials', 'Remote record runtime requires FileMaker Server Data API host, database, account and password');
  }
}

function baseUrl(cfg: FmsRemoteRuntimeConfig): URL {
  if (cfg.baseUrlOverride) {
    let url: URL;
    try {
      url = new URL(cfg.baseUrlOverride);
    } catch {
      throw new ClientError(400, 'invalid-request', 'baseUrlOverride is not a valid URL');
    }
    if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
      throw new ClientError(400, 'invalid-request', 'Plain http baseUrlOverride is only allowed for loopback hosts');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ClientError(400, 'invalid-request', 'baseUrlOverride must be http(s)');
    return url;
  }
  const port = cfg.httpsPort ?? 443;
  const host = cfg.host.includes(':') && !cfg.host.startsWith('[') ? `[${cfg.host}]` : cfg.host;
  return new URL(`https://${host}${port === 443 ? '' : `:${port}`}`);
}

/** Same pinning contract as remote-runtime.ts pinFor. */
function pinFor(cfg: FmsRemoteRuntimeConfig, url: URL): { lookup: LookupFunction } | undefined {
  if (cfg.resolvedIp === undefined && cfg.baseUrlOverride) return undefined;
  const address = typeof cfg.resolvedIp === 'string' ? stripBrackets(cfg.resolvedIp) : '';
  const family = isIP(address);
  if (family !== 4 && family !== 6) throw hostNotAllowed();
  const literal = stripBrackets(url.hostname);
  if (isIP(literal) && literal.toLowerCase() !== address.toLowerCase()) throw hostNotAllowed();
  const lookup = ((_hostname: string, options: unknown, callback?: unknown) => {
    const cb = (typeof options === 'function' ? options : callback) as (...args: unknown[]) => void;
    const opts = typeof options === 'object' && options !== null ? (options as { all?: boolean }) : {};
    if (opts.all === true) cb(null, [{ address, family }]);
    else cb(null, address, family);
  }) as LookupFunction;
  return { lookup };
}

function send(cfg: FmsRemoteRuntimeConfig, method: string, path: string, headers: Record<string, string>, payload?: Buffer): Promise<Reply> {
  const url = new URL(path, baseUrl(cfg));
  const pin = pinFor(cfg, url);
  const mod = url.protocol === 'http:' ? http : https;
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sniHost = stripBrackets(url.hostname);
  return new Promise<Reply>((resolve, reject) => {
    const req = mod.request(
      url,
      {
        method,
        headers: { Accept: 'application/json', Host: url.host, ...(payload ? { 'Content-Length': String(payload.length) } : {}), ...headers },
        ...(url.protocol === 'https:'
          ? { rejectUnauthorized: cfg.acceptUntrustedTls !== true, minVersion: 'TLSv1.2' as const, maxVersion: 'TLSv1.2' as const, servername: isIP(sniHost) ? '' : sniHost, ...(cfg.ca ? { ca: cfg.ca } : {}) }
          : {}),
        ...(pin ? { lookup: pin.lookup, agent: false } : {}),
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('response too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: unknown;
          if (text) {
            try {
              body = JSON.parse(text);
            } catch {
              body = { raw: text.slice(0, 512) };
            }
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`request timed out after ${timeoutMs} ms`)));
    req.on('error', (e) => reject(new ClientError(502, 'fms-transport-error', `FileMaker Server request failed: ${e.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function firstMessage(body: unknown): { code: number | undefined; message: string } {
  const m = (body as { messages?: { code?: unknown; message?: unknown }[] } | undefined)?.messages?.[0];
  if (!m) return { code: undefined, message: '' };
  const n = Number(m.code);
  return { code: Number.isFinite(n) ? n : undefined, message: String(m.message ?? '') };
}

function failure(reply: Reply, context: string): ClientError {
  const { code, message } = firstMessage(reply.body);
  const text = `${context}: ${code !== undefined ? `FileMaker error ${code}${message ? ` (${message})` : ''}` : `HTTP ${reply.status}`}`;
  switch (code) {
    case 212:
    case 952:
      return new ClientError(401, 'remote-auth-failed', text);
    case 9:
    case 200:
    case 201:
    case 214:
      return new ClientError(403, 'remote-denied', text);
    case 101:
    case 401:
      return new ClientError(404, 'remote-record-not-found', text);
    case 102:
      return new ClientError(404, 'remote-field-not-found', text);
    case 105:
      return new ClientError(404, 'remote-layout-not-found', text);
    case 301:
      return new ClientError(409, 'remote-record-locked', text);
    case 306:
      return new ClientError(409, 'remote-modid-conflict', text);
  }
  if (code !== undefined && code >= 500 && code <= 511) return new ClientError(400, 'remote-validation-failed', text);
  if (reply.status === 401) return new ClientError(401, 'remote-auth-failed', text);
  if (reply.status === 403) return new ClientError(403, 'remote-denied', text);
  if (reply.status === 404) return new ClientError(404, 'remote-not-found', text);
  if (reply.status === 413) return new ClientError(413, 'payload-too-large', text);
  return new ClientError(502, 'fms-remote-error', text);
}

function okResponse(reply: Reply, context: string): Record<string, unknown> {
  const { code } = firstMessage(reply.body);
  if (reply.status < 200 || reply.status >= 300 || (code !== undefined && code !== 0)) throw failure(reply, context);
  return ((reply.body as { response?: Record<string, unknown> } | undefined)?.response ?? {}) as Record<string, unknown>;
}

const dataApiRoot = (cfg: FmsRemoteRuntimeConfig) => `/fmi/data/vLatest/databases/${encodeURIComponent(cfg.database)}`;

function requireName(v: unknown, label: string): string {
  if (typeof v !== 'string' || v.length === 0) throw new ClientError(400, 'invalid-request', `${label} is required`);
  return v;
}

function requirePositiveInt(v: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > max) throw new ClientError(400, 'invalid-request', `${label} must be a positive integer`);
  return v;
}

function modIdOf(response: Record<string, unknown>): { modId?: number } {
  const n = Number(response.modId);
  return response.modId !== undefined && response.modId !== null && Number.isFinite(n) ? { modId: n } : {};
}

/** Header-safe quoted multipart filename (sanitizeFilename output is printable ASCII without quotes). */
function multipartBody(filename: string, mime: string, bytes: Uint8Array): { boundary: string; body: Buffer } {
  const boundary = `----fmrebuild${randomBytes(12).toString('hex')}`;
  const safeMime = /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="upload"; filename="${filename}"\r\nContent-Type: ${safeMime}\r\n\r\n`,
    'utf8',
  );
  return { boundary, body: Buffer.concat([head, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')]) };
}

/**
 * Upload a file into a container field (Data API `POST .../layouts/{layout}/records/{recordId}/containers/{field}/{rep}`,
 * multipart part `upload`). Opens a Data API session, always logs it out, and returns the record's new modId.
 */
export async function remoteUploadContainer(
  cfg: FmsRemoteRuntimeConfig,
  params: { layout: string; recordId: number; fieldName: string; repetition?: number; filename: string; mime: string; bytes: Uint8Array },
): Promise<{ modId?: number }> {
  assertConfig(cfg);
  const layout = requireName(params.layout, 'layout');
  const recordId = requirePositiveInt(params.recordId, 'recordId');
  const fieldName = requireName(params.fieldName, 'fieldName');
  const rep = requirePositiveInt(params.repetition ?? 1, 'repetition', 32000);
  if (!(params.bytes instanceof Uint8Array) || params.bytes.length === 0) throw new ClientError(400, 'invalid-request', 'container upload is empty');
  if (params.bytes.length > MAX_CONTAINER_UPLOAD_BYTES) throw new ClientError(413, 'payload-too-large', `container upload exceeds ${MAX_CONTAINER_UPLOAD_BYTES} bytes`);
  // Validate the destination (pin) before any credential is sent.
  pinFor(cfg, new URL(dataApiRoot(cfg), baseUrl(cfg)));

  const mime = sniffContainerMime(params.bytes, params.filename);
  const filename = sanitizeFilename(params.filename, mime);
  const basic = Buffer.from(`${cfg.account}:${cfg.password}`, 'utf8').toString('base64');
  const signIn = await send(cfg, 'POST', `${dataApiRoot(cfg)}/sessions`, { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' }, Buffer.from('{}'));
  const signedIn = okResponse(signIn, 'Data API sign-in');
  const headerToken = signIn.headers['x-fm-data-access-token'];
  const token = (typeof signedIn.token === 'string' ? signedIn.token : undefined) ?? (typeof headerToken === 'string' ? headerToken : undefined);
  if (!token) throw new ClientError(502, 'fms-remote-error', 'Data API sign-in returned no session token');
  try {
    const { boundary, body } = multipartBody(filename, mime, params.bytes);
    const path = `${dataApiRoot(cfg)}/layouts/${encodeURIComponent(layout)}/records/${recordId}/containers/${encodeURIComponent(fieldName)}/${rep}`;
    const reply = await send(cfg, 'POST', path, { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body);
    return modIdOf(okResponse(reply, `upload container "${fieldName}" on record ${recordId} of layout "${layout}"`));
  } finally {
    try {
      await send(cfg, 'DELETE', `${dataApiRoot(cfg)}/sessions/${encodeURIComponent(token)}`, {});
    } catch {
      /* FMS expires idle sessions after 15 minutes; a failed logout must not mask the upload outcome */
    }
  }
}

/** Clear a container field (Data API PATCH with `{ field: '' }`, or `field(rep)` for repetitions 2+). */
export async function remoteClearContainer(
  cfg: FmsRemoteRuntimeConfig,
  params: { layout: string; recordId: number; fieldName: string; repetition?: number },
): Promise<{ modId?: number }> {
  const fieldName = requireName(params.fieldName, 'fieldName');
  const rep = requirePositiveInt(params.repetition ?? 1, 'repetition', 32000);
  const key = rep > 1 ? `${fieldName}(${rep})` : fieldName;
  const r = await remoteUpdateRecord(cfg, { layout: params.layout, recordId: requirePositiveInt(params.recordId, 'recordId'), fieldData: { [key]: '' } });
  return modIdOf({ modId: r.modId });
}

// ---------------------------------------------------------------------------------------------
// Upload body parsing
// ---------------------------------------------------------------------------------------------

const MULTIPART_OVERHEAD = 64 * 1024;

function tooLarge(max: number): ClientError {
  return new ClientError(413, 'payload-too-large', `container upload exceeds ${max} bytes`);
}

function headerParam(header: string, name: string): string | undefined {
  const star = new RegExp(`(?:^|;)\\s*${name}\\*\\s*=\\s*([^;]+)`, 'i').exec(header);
  if (star) {
    const m = /^([\w-]+)'[^']*'(.*)$/.exec(star[1].trim());
    if (m) {
      try {
        return decodeURIComponent(m[2]);
      } catch {
        /* fall through to the plain parameter */
      }
    }
  }
  // Browsers send quotes as %22 and keep backslashes verbatim (Windows paths), so no backslash escapes.
  const quoted = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*"([^"]*)"`, 'i').exec(header);
  if (quoted) return quoted[1].replace(/%22/gi, '"');
  const bare = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*([^;\\s]+)`, 'i').exec(header);
  return bare?.[1];
}

/**
 * One uploaded file from a request body: `multipart/form-data` (first part named `file` or `upload`) or a raw body
 * (any other Content-Type; name from `rawFilename`, e.g. the `X-Filename` header, percent-decoded). The MIME type
 * is sniffed from the bytes (declared types are ignored) and the name sanitized. 413 above `maxBytes`, 400 for an
 * empty or malformed body.
 */
export function parseMultipartSingleFile(
  body: Buffer,
  contentType: string,
  maxBytes: number = MAX_CONTAINER_UPLOAD_BYTES,
  rawFilename?: string,
): { filename: string; mime: string; bytes: Uint8Array } {
  if (!Buffer.isBuffer(body)) throw new ClientError(400, 'invalid-request', 'upload body is required');
  const ct = typeof contentType === 'string' ? contentType : '';
  let name: string | undefined;
  let bytes: Uint8Array;
  if (/^\s*multipart\/form-data\s*(;|$)/i.test(ct)) {
    if (body.length > maxBytes + MULTIPART_OVERHEAD) throw tooLarge(maxBytes);
    const boundary = headerParam(ct, 'boundary');
    if (!boundary || boundary.length > 200) throw new ClientError(400, 'invalid-request', 'multipart boundary is missing');
    const delim = Buffer.from(`--${boundary}`, 'latin1');
    const found = findFilePart(body, delim);
    if (!found) throw new ClientError(400, 'invalid-request', 'multipart body has no "file" or "upload" part');
    name = found.filename;
    bytes = found.bytes;
  } else {
    if (body.length > maxBytes) throw tooLarge(maxBytes);
    bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    if (typeof rawFilename === 'string') {
      try {
        name = decodeURIComponent(rawFilename);
      } catch {
        name = rawFilename;
      }
    }
  }
  if (bytes.length > maxBytes) throw tooLarge(maxBytes);
  if (bytes.length === 0) throw new ClientError(400, 'invalid-request', 'container upload is empty');
  const mime = sniffContainerMime(bytes, name);
  return { filename: sanitizeFilename(name, mime), mime, bytes };
}

function findFilePart(body: Buffer, delim: Buffer): { filename?: string; bytes: Uint8Array } | undefined {
  let at = body.indexOf(delim);
  const CRLF2 = Buffer.from('\r\n\r\n');
  const closing = Buffer.concat([Buffer.from('\r\n'), delim]);
  while (at >= 0) {
    let start = at + delim.length;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) return undefined; // closing delimiter
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    const headEnd = body.indexOf(CRLF2, start);
    if (headEnd < 0 || headEnd - start > 16 * 1024) return undefined;
    const headers = body.subarray(start, headEnd).toString('utf8');
    const contentStart = headEnd + 4;
    const next = body.indexOf(closing, contentStart);
    if (next < 0) return undefined;
    const disposition = /^content-disposition:\s*(.*)$/im.exec(headers)?.[1] ?? '';
    const field = headerParam(disposition, 'name');
    if (/^form-data\b/i.test(disposition) && (field === 'file' || field === 'upload')) {
      const filename = headerParam(disposition, 'filename');
      return { ...(filename !== undefined ? { filename } : {}), bytes: new Uint8Array(body.buffer, body.byteOffset + contentStart, next - contentStart) };
    }
    at = next + 2;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Local .fmp12 container blob edits
// ---------------------------------------------------------------------------------------------

const SEGMENT_BYTES = 1000; // observed stream segment size (Flicks [129,31,5,*,<tag>] segments 1..n)
const RECORD_MOD_KEY = 252;
const BLOB_DIR_KEY = 2;
const BLOB_HASH_KEY = 4;
const BLOB_REFCOUNT_KEY = 18; // inferred: 1 for a single-use blob, 37 for icons shared by many records
const INDEX_SERIAL_KEY = 0; // [table,31,1] k0: last blob id (serial key)
const INDEX_COUNT_KEY = 4; // [table,31,1] k4: u32 number of blobs
const INDEX_LIST = 7; // [table,31,1,7] one data entry per blob id
const INDEX_BY_HASH = 8; // [table,31,1,8,<hash16>] data = blob id

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
};
const readU32 = (b: Uint8Array | undefined) => (b && b.length === 4 ? Buffer.from(b).readUInt32BE(0) : undefined);

/** Container reference text stored in a record: blob id path-int bytes in upper-case hex, then U+E000. */
export function encodeContainerRef(blobId: number): Buffer {
  const hex = encPathInt(blobId).toString('hex').toUpperCase();
  const out = Buffer.alloc(hex.length + 3);
  for (let i = 0; i < hex.length; i++) out[i] = hex.charCodeAt(i) ^ 0x5a;
  // SCSU SQU (0x0E) quotes one UTF-16 unit: U+E000.
  out[hex.length] = 0x0e ^ 0x5a;
  out[hex.length + 1] = 0xe0 ^ 0x5a;
  out[hex.length + 2] = 0x00 ^ 0x5a;
  if (containerRefId(decodeTextExact(out)) !== blobId) throw new NativeWriteError(`container reference for blob ${blobId} does not round-trip`);
  return out;
}

function fieldKey(fieldId: number, repetition: number): { key: number; wide: boolean } {
  if (repetition === 1) return { key: fieldId, wide: fieldId > 255 };
  if (fieldId > 0x7f || repetition > 0xff) throw new NativeWriteError(`repetition ${repetition} of field ${fieldId} has no established key encoding`);
  return { key: 0x80 + (fieldId << 8) + repetition, wide: true };
}

function referencedBlob(raw: Uint8Array | undefined): number | undefined {
  if (!raw || raw.length === 0) return undefined;
  try {
    return containerRefId(decodeTextExact(raw));
  } catch {
    return undefined;
  }
}

/**
 * Catalog edits (for `mutateCatalog` / the Host commit path) that store `payload` as a new container blob of
 * `tableId` and point the record's field (repetition) at it, or clear the field when `payload` is null.
 *
 * `root` must hold the `[tableId, 31]` subtree (blob store + index) and the `[tableId, 5, recordId]` record node,
 * e.g. `buildTree(file, () => true, file.chunks(undefined, [tableId, 31]))` merged with the record path.
 * The blob id is the next after both the `[tableId,31,1]` k0 serial and every existing `[tableId,31,5,*]` id. The
 * previously referenced blob's k18 count is decremented; at zero its subtree and index entries are deleted.
 * The record's k252 modification count is incremented. Indexes on container fields are not maintained.
 */
export function buildLocalContainerBlobEdits(
  root: Node,
  tableId: number,
  recordId: number,
  fieldId: number,
  repetition: number,
  payload: { filename: string; mime: string; bytes: Uint8Array } | null,
): { blobId: number | null; edits: CatalogEdit[] } {
  for (const [label, v] of [['tableId', tableId], ['recordId', recordId], ['fieldId', fieldId], ['repetition', repetition]] as const) {
    if (!Number.isSafeInteger(v) || v < 1) throw new NativeWriteError(`${label} must be a positive integer`);
  }
  if (payload && (!(payload.bytes instanceof Uint8Array) || payload.bytes.length === 0)) throw new NativeWriteError('container payload is empty');
  if (payload && payload.bytes.length > MAX_CONTAINER_UPLOAD_BYTES) throw new NativeWriteError(`container payload exceeds ${MAX_CONTAINER_UPLOAD_BYTES} bytes`);
  const rec = root.child(tableId, 5, recordId);
  if (!rec) throw new NativeWriteError(`record ${recordId} of table ${tableId} is not in the supplied tree`);

  const T = encPathInt(tableId);
  const recPath = [T, Buffer.of(5), encPathInt(recordId)];
  const storePath = [T, Buffer.of(31), Buffer.of(5)];
  const indexPath = [T, Buffer.of(31), Buffer.of(1)];
  const store = root.child(tableId, 31, 5);
  const index = root.child(tableId, 31, 1);
  const fk = fieldKey(fieldId, repetition);
  const oldBlob = referencedBlob(rec.kv.get(fk.key));
  const edits: CatalogEdit[] = [];
  let count = readU32(index?.kv.get(INDEX_COUNT_KEY)) ?? store?.numbered().length ?? 0;
  let indexTouched = false;

  if (!payload && oldBlob === undefined) return { blobId: null, edits: [] };

  let blobId: number | null = null;
  if (payload) {
    const serial = index?.kv.get(INDEX_SERIAL_KEY);
    let last = 0;
    if (serial) {
      try {
        last = decodeSerialKey(serial);
      } catch {
        last = 0;
      }
    }
    for (const [id] of store?.numbered() ?? []) last = Math.max(last, id);
    blobId = last + 1;
    const blobPath = [...storePath, encPathInt(blobId)];
    const data = Buffer.from(payload.bytes.buffer, payload.bytes.byteOffset, payload.bytes.byteLength);
    const streams = encodeContainerStreams(payload.bytes, payload.filename, payload.mime);
    const sorted = [...streams].sort((a, b) => Buffer.compare(Buffer.from(a.tag, 'latin1'), Buffer.from(b.tag, 'latin1')));
    const dir = Buffer.concat([
      Buffer.from([sorted.length >> 8, sorted.length & 0xff]),
      ...sorted.map((s) => Buffer.concat([Buffer.from(s.tag, 'latin1'), u32(s.bytes.length)])),
    ]);
    const hash = createHash('md5').update(data).digest(); // inferred: FileMaker's own content hash is not identified
    edits.push({ op: 'put', path: blobPath, key: { kind: 'kv', key: BLOB_DIR_KEY }, data: dir });
    edits.push({ op: 'put', path: blobPath, key: { kind: 'kv', key: BLOB_HASH_KEY }, data: hash });
    edits.push({ op: 'put', path: blobPath, key: { kind: 'kv', key: BLOB_REFCOUNT_KEY }, data: u32(1) });
    edits.push({ op: 'put', path: blobPath, key: { kind: 'kv', key: RECORD_MOD_KEY }, data: encodeSerialKey(1) });
    for (const s of streams) {
      const tagKey = Buffer.from(s.tag, 'latin1');
      if (s.tag === 'FNAM' || s.tag === 'SIZE' || s.tag === 'DPI_') {
        edits.push({ op: 'put', path: blobPath, key: { kind: 'kvlong', key: tagKey }, data: Buffer.from(s.bytes) });
        continue;
      }
      const streamPath = [...blobPath, tagKey];
      edits.push({ op: 'put', path: streamPath, key: { kind: 'kv', key: 0 }, data: u32(s.bytes.length) });
      for (let i = 0, seg = 1; i < s.bytes.length; i += SEGMENT_BYTES, seg++) {
        edits.push({ op: 'put', path: streamPath, key: { kind: 'segment', index: seg }, data: Buffer.from(s.bytes.subarray(i, i + SEGMENT_BYTES)) });
      }
    }
    edits.push({ op: 'put', path: indexPath, key: { kind: 'kv', key: INDEX_SERIAL_KEY }, data: encodeSerialKey(blobId) });
    edits.push({ op: 'put', path: [...indexPath, Buffer.of(INDEX_LIST)], key: { kind: 'data' }, data: encPathInt(blobId) });
    edits.push({ op: 'put', path: [...indexPath, Buffer.of(INDEX_BY_HASH), hash], key: { kind: 'data' }, data: encPathInt(blobId) });
    count++;
    indexTouched = true;
    edits.push({ op: 'put', path: recPath, key: { kind: 'kv', key: fk.key, wide: fk.wide }, data: encodeContainerRef(blobId) });
  } else {
    edits.push({ op: 'delete', path: recPath, key: { kind: 'kv', key: fk.key, wide: fk.wide } });
  }

  if (oldBlob !== undefined && oldBlob !== blobId) {
    const old = store?.child(oldBlob);
    if (old) {
      const refs = readU32(old.kv.get(BLOB_REFCOUNT_KEY)) ?? 1;
      const oldPath = [...storePath, encPathInt(oldBlob)];
      if (refs > 1) {
        edits.push({ op: 'put', path: oldPath, key: { kind: 'kv', key: BLOB_REFCOUNT_KEY }, data: u32(refs - 1) });
      } else {
        edits.push({ op: 'delete', path: oldPath, key: { kind: 'subtree' } });
        edits.push({ op: 'delete', path: [...indexPath, Buffer.of(INDEX_LIST)], key: { kind: 'data', matchData: encPathInt(oldBlob) } });
        const oldHash = old.kv.get(BLOB_HASH_KEY);
        if (oldHash && oldHash.length > 0) {
          edits.push({ op: 'delete', path: [...indexPath, Buffer.of(INDEX_BY_HASH), Buffer.from(oldHash)], key: { kind: 'data', matchData: encPathInt(oldBlob) } });
        }
        count = Math.max(0, count - 1);
        indexTouched = true;
      }
    }
  }

  if (indexTouched) {
    edits.push({ op: 'put', path: indexPath, key: { kind: 'kv', key: INDEX_COUNT_KEY }, data: u32(count) });
    const mod = index?.kv.get(RECORD_MOD_KEY);
    edits.push({ op: 'put', path: indexPath, key: { kind: 'kv', key: RECORD_MOD_KEY }, data: bumpSerial(mod) });
  }
  edits.push({ op: 'put', path: recPath, key: { kind: 'kv', key: RECORD_MOD_KEY }, data: bumpSerial(rec.kv.get(RECORD_MOD_KEY)) });
  return { blobId, edits };
}

function bumpSerial(v: Uint8Array | undefined): Buffer {
  if (!v || v.length === 0) return encodeSerialKey(1);
  try {
    return encodeSerialKey(decodeSerialKey(v) + 1);
  } catch {
    return encodeSerialKey(1);
  }
}
