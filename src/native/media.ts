// Web-safe image extraction for container fields ([table, 31, 5, blobId]) and the file's image library
// ([31, 5, imageId]). Shared by local Snapshot, remote FmsWireSnapshot and the client HTTP router.
//
// Only allowlisted image MIME types are ever returned, the type is taken from the bytes' signature (never from a
// stream tag or file name alone), payloads are bounded, and SVG is refused when it carries script, entities,
// foreignObject or event handlers. Callers serve assets with mediaResponseHeaders (nosniff, SVG CSP sandbox).
import { createHash } from 'node:crypto';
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

/** A container field blob, reading only [tableId, 31, 5, blobId] from the file. */
export function readSingleContainerBlob(file: FmpFile, tableId: number, blobId: number): MediaAsset | undefined {
  if (!validId(tableId) || !validId(blobId)) return undefined;
  const root = buildTree(file, () => true, file.chunks(undefined, [tableId, 31, 5, blobId]));
  return readSingleBlobFromNode(blobId, root.child(tableId, 31, 5, blobId));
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
