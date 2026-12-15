// Web-safe image extraction for container fields ([table, 31, 5, blobId]) and the file's image library
// ([31, 5, imageId]). Shared by local Snapshot, remote FmsWireSnapshot and the client HTTP router.
//
// Only allowlisted image MIME types are ever returned, the type is taken from the bytes' signature (never from a
// stream tag or file name alone), payloads are bounded, and SVG is refused when it carries script, entities,
// foreignObject or event handlers. Callers serve assets with mediaResponseHeaders (nosniff, SVG CSP sandbox).
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import {
  buildTree,
  containerRefId,
  readContainerBlob,
  type ContainerBlob,
  type FmpFile,
  type Node,
} from '../../vendor/fmp12-reader/src/index.ts';

export const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
]);

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface MediaAsset {
  id: number;
  mime: string;
  data: Uint8Array;
  filename?: string;
  etag: string; // sha256 hex prefix (16 chars)
}

/** Preview streams a blob may carry next to a non-web main stream (pasted PDF + PNG preview, ...), in preference order. */
const WEB_IMAGE_TAGS = ['PNGf', 'JPEG', 'GIFf', 'SVG ', 'WEBP'];

const SVG_UNSAFE = [/<script/i, /<!ENTITY/i, /javascript:/i, /vbscript:/i, /<foreignObject/i, /(?:^|[\s/"'])on[a-z]+\s*=/i, /<iframe/i, /<embed/i, /<object/i];

/** Image MIME type from the leading bytes, or undefined when they are not an allowlisted image. */
export function sniffImageMime(b: Uint8Array): string | undefined {
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) return 'image/webp';
  // SVG: UTF-8 text (optional BOM) starting with <svg, or an XML declaration / comments / doctype followed by <svg.
  const head = new TextDecoder('utf-8').decode(b.subarray(0, Math.min(b.length, 4096))).replace(/^﻿/, '').trimStart();
  if (/^<svg[\s>/]/i.test(head)) return 'image/svg+xml';
  if (/^<\?xml[\s?]/i.test(head) && /<svg[\s>/]/i.test(head)) return 'image/svg+xml';
  return undefined;
}

/** True when SVG bytes carry no script, entity declarations, javascript:/vbscript: URLs, foreignObject or on* handlers. */
export function isSafeSvg(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  if (text.includes('\0')) return false;
  return !SVG_UNSAFE.some((re) => re.test(text));
}

function etagOf(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 16);
}

function accept(id: number, data: Uint8Array | undefined, filename: string | undefined): MediaAsset | undefined {
  if (!data || data.length === 0 || data.length > MAX_IMAGE_BYTES) return undefined;
  const mime = sniffImageMime(data);
  if (!mime || !ALLOWED_IMAGE_MIMES.has(mime)) return undefined;
  if (mime === 'image/svg+xml' && !isSafeSvg(data)) return undefined;
  return { id, mime, data, ...(filename ? { filename } : {}), etag: etagOf(data) };
}

/**
 * The web-servable image of a container blob: its main stream when that is an allowlisted image, else the first
 * embedded preview stream (PNGf, JPEG, GIFf, SVG , WEBP) that is. Externally stored blobs (no embedded bytes),
 * empty or oversized payloads, non-image types and unsafe SVG return undefined.
 */
export function selectWebImage(blob: ContainerBlob): MediaAsset | undefined {
  if (blob.external && blob.data.length === 0) return undefined;
  if (ALLOWED_IMAGE_MIMES.has(blob.mime) || WEB_IMAGE_TAGS.includes(blob.type)) {
    const main = accept(blob.id, blob.data, blob.filename);
    if (main) return main;
  }
  for (const tag of WEB_IMAGE_TAGS) {
    const found = accept(blob.id, blob.streams.get(tag), blob.filename);
    if (found) return found;
  }
  return undefined;
}

function hasContent(node: Node | undefined): node is Node {
  return !!node && (node.children.size > 0 || node.kv.size > 0 || node.kvLong.length > 0 || node.segments.size > 0 || node.data.length > 0);
}

/** One blob from an already-built node (e.g. a remote [table,31,5,blobId] subtree). */
export function readSingleBlobFromNode(id: number, node: Node | undefined): MediaAsset | undefined {
  if (!hasContent(node)) return undefined;
  return selectWebImage(readContainerBlob(id, node));
}

/** One container payload (image, PDF, or downloadable file) from an already-built blob node. */
export function readSinglePayloadFromNode(id: number, node: Node | undefined, opts?: { download?: boolean }): ContainerPayload | undefined {
  if (!hasContent(node)) return undefined;
  return selectContainerPayload(readContainerBlob(id, node), opts);
}

/** A container field blob, reading only [tableId, 31, 5, blobId] from the file. */
export function readSingleContainerBlob(file: FmpFile, tableId: number, blobId: number): MediaAsset | undefined {
  if (!validId(tableId) || !validId(blobId)) return undefined;
  const root = buildTree(file, () => true, file.chunks(undefined, [tableId, 31, 5, blobId]));
  return readSingleBlobFromNode(blobId, root.child(tableId, 31, 5, blobId));
}

/** A container field payload (image, PDF, or downloadable file), reading only [tableId, 31, 5, blobId] from the file. */
export function readSingleContainerPayload(file: FmpFile, tableId: number, blobId: number, opts?: { download?: boolean }): ContainerPayload | undefined {
  if (!validId(tableId) || !validId(blobId)) return undefined;
  const root = buildTree(file, () => true, file.chunks(undefined, [tableId, 31, 5, blobId]));
  return readSinglePayloadFromNode(blobId, root.child(tableId, 31, 5, blobId), opts);
}

/** An image-library entry, reading only [31, 5, imageId] from the file. */
export function readSingleImageAsset(file: FmpFile, imageId: number): MediaAsset | undefined {
  if (!validId(imageId)) return undefined;
  const root = buildTree(file, () => true, file.chunks(undefined, [31, 5, imageId]));
  return readSingleBlobFromNode(imageId, root.child(31, 5, imageId));
}

function validId(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}

/**
 * Blob id referenced by a container field's stored value: the reader's text ("02" -> 2, "8102" -> 386),
 * its UTF-8 bytes, a NativeValue ({t:'unparsed', raw} / {t:'text', v}) or a repetition array (first entry).
 */
export function parseContainerBlobId(raw: unknown): number | undefined {
  if (typeof raw === 'string') {
    const id = containerRefId(raw);
    return id !== undefined && validId(id) ? id : undefined;
  }
  if (raw instanceof Uint8Array) return parseContainerBlobId(new TextDecoder('utf-8').decode(raw));
  if (Array.isArray(raw)) return raw.length ? parseContainerBlobId(raw[0]) : undefined;
  if (raw && typeof raw === 'object') {
    const v = raw as { t?: unknown; raw?: unknown; v?: unknown };
    if (v.t === 'unparsed') return parseContainerBlobId(v.raw);
    if (v.t === 'text') return parseContainerBlobId(v.v);
  }
  return undefined;
}

export function mediaResponseHeaders(asset: MediaAsset): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': asset.mime,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
  if (asset.mime === 'image/svg+xml') h['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  return h;
}

/** Bounded LRU of extracted assets (null = known miss) by key, limited by entry count and total payload bytes. */
export class MediaCache {
  private readonly entries = new Map<string, MediaAsset | null>();
  private bytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(maxEntries = 128, maxBytes = 16 * 1024 * 1024) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** The cached asset (refreshing its recency), null for a cached miss, undefined when not cached. */
  get(key: string): MediaAsset | null | undefined {
    if (!this.entries.has(key)) return undefined;
    const v = this.entries.get(key)!;
    this.entries.delete(key);
    this.entries.set(key, v);
    return v;
  }

  set(key: string, value: MediaAsset | null): void {
    this.delete(key);
    const size = value?.data.length ?? 0;
    if (size > this.maxBytes) return;
    this.entries.set(key, value);
    this.bytes += size;
    for (const k of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.delete(k);
    }
  }

  delete(key: string): void {
    if (!this.entries.has(key)) return;
    this.bytes -= this.entries.get(key)?.data.length ?? 0;
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.bytes;
  }
}

export const containerKey = (tableId: number, blobId: number): string => `c:${tableId}:${blobId}`;
export const imageKey = (imageId: number): string => `i:${imageId}`;

// ---------------------------------------------------------------------------------------------
// Container files: PDF / generic file download, upload sniffing and native stream encoding
// ---------------------------------------------------------------------------------------------

/** Largest container upload the client API accepts (multipart or raw body). */
export const MAX_CONTAINER_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Inflated-size cap for ZLIB-compressed container streams. */
const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

export interface ContainerPayload {
  id: number;
  mime: string;
  data: Uint8Array;
  filename: string;
  kind: 'image' | 'pdf' | 'file';
  etag: string;
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

function isPdf(b: Uint8Array | undefined): b is Uint8Array {
  return !!b && b.length >= PDF_MAGIC.length && PDF_MAGIC.every((c, i) => b[i] === c);
}

/**
 * MIME type of container bytes from their signature only: allowlisted images (SVG only when safe), PDF, else
 * application/octet-stream. `filename` never changes the result, so an HTML or script payload named `.pdf`/`.png`
 * is always octet-stream.
 */
export function sniffContainerMime(bytes: Uint8Array, _filename?: string): string {
  const image = sniffImageMime(bytes);
  if (image && ALLOWED_IMAGE_MIMES.has(image) && (image !== 'image/svg+xml' || isSafeSvg(bytes))) return image;
  if (isPdf(bytes)) return 'application/pdf';
  return 'application/octet-stream';
}

const FALLBACK_NAME: Record<string, string> = {
  'application/pdf': 'file.pdf',
  'image/png': 'image.png',
  'image/jpeg': 'image.jpg',
  'image/gif': 'image.gif',
  'image/webp': 'image.webp',
  'image/svg+xml': 'image.svg',
};

/**
 * A file name safe for Content-Disposition and FileMaker FNAM: the last path component, printable ASCII only
 * (other characters become `_`), no quotes, backslashes, `..`, leading dots or control characters, at most 128
 * characters (extension kept). Empty results fall back to file.pdf / image.png / ... / attachment.bin by MIME.
 */
export function sanitizeFilename(raw: string | undefined, fallbackMime: string): string {
  const fallback = FALLBACK_NAME[fallbackMime] ?? 'attachment.bin';
  if (typeof raw !== 'string') return fallback;
  let name = raw.split(/[/\\]/).pop() ?? '';
  name = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["'`;<>|*?:%]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[\s.]+/, '')
    .replace(/[\s.]+$/, '')
    .trim();
  if (name.length > 128) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
    name = name.slice(0, 128 - ext.length) + ext;
  }
  if (!name || /^_+$/.test(name.replace(/\.[^.]*$/, ''))) return fallback;
  return name;
}

function inflated(blob: ContainerBlob): Uint8Array | undefined {
  const z = blob.streams.get('ZLIB');
  if (!z || z.length === 0) return undefined;
  try {
    return new Uint8Array(inflateSync(z, { maxOutputLength: MAX_INFLATED_BYTES }));
  } catch {
    return undefined;
  }
}

function largestStream(blob: ContainerBlob): Uint8Array | undefined {
  let best: Uint8Array | undefined;
  for (const [tag, bytes] of blob.streams) {
    if (CONTAINER_METADATA_TAGS.has(tag) || bytes.length === 0) continue;
    if (!best || bytes.length > best.length) best = bytes;
  }
  return best;
}

const CONTAINER_METADATA_TAGS = new Set(['FNAM', 'SIZE', 'DPI_', 'REMO', 'ZLIB']);

function payloadOf(blob: ContainerBlob, data: Uint8Array, kind: ContainerPayload['kind'], mime: string): ContainerPayload {
  return { id: blob.id, mime, data, filename: sanitizeFilename(blob.filename, mime), kind, etag: etagOf(data) };
}

function kindOfMime(mime: string): ContainerPayload['kind'] {
  return mime === 'application/pdf' ? 'pdf' : ALLOWED_IMAGE_MIMES.has(mime) ? 'image' : 'file';
}

/**
 * What to serve for a container blob. Default (inline view): the web image (selectWebImage), else a PDF stream
 * (`PDF `, `FILE` or main stream whose bytes start with %PDF-), else the raw file (`FILE`, inflated `ZLIB`, or
 * the largest non-metadata stream) as application/octet-stream. `download: true`: the original file stream
 * (`FILE`, `PDF `, the main stream, inflated `ZLIB`, largest stream) with its sniffed MIME. Externally stored
 * blobs without embedded bytes and empty blobs return undefined.
 */
export function selectContainerPayload(blob: ContainerBlob, opts?: { download?: boolean }): ContainerPayload | undefined {
  if (blob.external && blob.data.length === 0) return undefined;
  if (opts?.download) {
    const candidates = [blob.streams.get('FILE'), blob.streams.get('PDF '), blob.data, inflated(blob), largestStream(blob)];
    const data = candidates.find((c): c is Uint8Array => !!c && c.length > 0);
    if (!data) return undefined;
    const mime = sniffContainerMime(data, blob.filename);
    return payloadOf(blob, data, kindOfMime(mime), mime);
  }
  const image = selectWebImage(blob);
  if (image) return { id: image.id, mime: image.mime, data: image.data, filename: sanitizeFilename(image.filename, image.mime), kind: 'image', etag: image.etag };
  const z = inflated(blob);
  const pdf = [blob.streams.get('PDF '), blob.streams.get('FILE'), blob.data, z].find(isPdf);
  if (pdf) return payloadOf(blob, pdf, 'pdf', 'application/pdf');
  const raw = [blob.streams.get('FILE'), z, blob.data, largestStream(blob)].find((c): c is Uint8Array => !!c && c.length > 0);
  return raw ? payloadOf(blob, raw, 'file', 'application/octet-stream') : undefined;
}

/**
 * Response headers for a container payload. Always `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
 * Content-Type and Content-Length. Generic files and octet-stream are always `attachment`. Inline PDF gets a CSP
 * that blocks scripts and framing by other origins; inline SVG keeps the sandbox CSP of mediaResponseHeaders.
 */
export function containerResponseHeaders(payload: ContainerPayload, disposition: 'inline' | 'attachment'): Record<string, string> {
  const filename = sanitizeFilename(payload.filename, payload.mime);
  const forceAttachment = disposition === 'attachment' || payload.kind === 'file' || payload.mime === 'application/octet-stream';
  const h: Record<string, string> = {
    'Content-Type': payload.mime,
    'Content-Length': String(payload.data.length),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Disposition': `${forceAttachment ? 'attachment' : 'inline'}; filename="${filename}"`,
  };
  if (payload.mime === 'image/svg+xml') h['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  else if (!forceAttachment && payload.kind === 'pdf') h['Content-Security-Policy'] = "default-src 'none'; frame-ancestors 'self'";
  else if (forceAttachment) h['Content-Security-Policy'] = "default-src 'none'; sandbox";
  return h;
}

/** Width and height from PNG IHDR, GIF logical screen or JPEG SOFn, when the header is well-formed. */
export function sniffImageSize(b: Uint8Array): { width: number; height: number } | undefined {
  const mime = sniffImageMime(b);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (mime === 'image/png' && b.length >= 24) return { width: dv.getUint32(16), height: dv.getUint32(20) };
  if (mime === 'image/gif' && b.length >= 10) return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  if (mime === 'image/jpeg') {
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) return undefined;
      const marker = b[at + 1];
      if (marker === 0xff) { at++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
      const len = dv.getUint16(at + 2);
      if (len < 2) return undefined;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: dv.getUint16(at + 7), height: dv.getUint16(at + 5) };
      }
      at += 2 + len;
    }
  }
  return undefined;
}

const DATA_TAG_BY_MIME: Record<string, string> = {
  'image/png': 'PNGf',
  'image/jpeg': 'JPEG',
  'image/gif': 'GIFf',
  'image/webp': 'WEBP',
  'image/svg+xml': 'SVG ',
  'application/pdf': 'PDF ',
};

/** FileMaker FNAM text: SCSU single-byte (Latin-1 subset of printable ASCII here), XOR 0x5A. */
function fnamText(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = (s.charCodeAt(i) & 0x7f) ^ 0x5a;
  return out;
}

/**
 * Native container streams for new blob bytes, in the layout observed in Flicks [129,31,5,*]:
 *   FNAM  u32 count (1), u8 len + kind ("image" / "file"), u16 len + file name, both XOR-0x5A text
 *   SIZE  u16 width, u16 height (images whose header gives them, each <= 65535)
 *   data  one stream tagged by the sniffed type: PNGf / JPEG / GIFf / WEBP / SVG  / PDF  / FILE
 * The tag comes from the bytes' signature; `mime` is only the name fallback hint.
 */
export function encodeContainerStreams(bytes: Uint8Array, filename: string, mime: string): Array<{ tag: string; bytes: Uint8Array }> {
  const sniffed = sniffContainerMime(bytes, filename);
  const name = sanitizeFilename(filename, sniffed !== 'application/octet-stream' ? sniffed : mime);
  const isImage = ALLOWED_IMAGE_MIMES.has(sniffed);
  const kind = fnamText(isImage ? 'image' : 'file');
  const nameBytes = fnamText(name.slice(0, 0xffff));
  const fnam = new Uint8Array(4 + 1 + kind.length + 2 + nameBytes.length);
  const fv = new DataView(fnam.buffer);
  fv.setUint32(0, 1);
  fnam[4] = kind.length;
  fnam.set(kind, 5);
  fv.setUint16(5 + kind.length, nameBytes.length);
  fnam.set(nameBytes, 7 + kind.length);
  const out: Array<{ tag: string; bytes: Uint8Array }> = [{ tag: 'FNAM', bytes: fnam }];
  const size = isImage ? sniffImageSize(bytes) : undefined;
  if (size && size.width > 0 && size.height > 0 && size.width <= 0xffff && size.height <= 0xffff) {
    const s = new Uint8Array(4);
    const sv = new DataView(s.buffer);
    sv.setUint16(0, size.width);
    sv.setUint16(2, size.height);
    out.push({ tag: 'SIZE', bytes: s });
  }
  out.push({ tag: DATA_TAG_BY_MIME[sniffed] ?? 'FILE', bytes });
  return out;
}
