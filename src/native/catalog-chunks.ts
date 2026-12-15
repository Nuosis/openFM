// Lossless raw catalog chunk writer for native .fmp12 design mutations (WO-4 / R7).
//
// Operates strictly on raw encoded path segments and chunk opcodes (kv, wide kv, kvlong, segment, data),
// reusing FileWork, index-page separator encoding/splitting, leaf splitting, and SCN commit stamping
// from blocks.ts / btree.ts / split.ts. Untouched blocks are preserved byte-for-byte.

import { decodePayload, pathInt, pathValue } from '../../vendor/fmp12-reader/src/chunks.ts';
import {
  BLOCK_SIZE,
  NativeWriteError,
  PAYLOAD_SIZE,
  assertPlainFmp12,
  payload,
  readHeader,
  stampCommit,
} from './blocks.ts';
import { leafChain, usedLength } from './btree.ts';
import { TEXT_WEIGHTS } from './indexes.ts';
import {
  FileWork,
  decodeIndexPage,
  encPathInt,
  encodeIndexPage,
  findParents,
  installSplitLeaf,
  sepKey,
  splitIndexSeps,
  type Final,
  type Separator,
} from './split.ts';

/**
 * Encodes a wide 2-byte chunk key (128..32895) in FileMaker's pathInt2 format:
 *   pathInt2(b, 0) = 0x80 + ((b[0] & 0x7f) << 8) + b[1]
 * Observed for keys 129, 131, 134, 31873 (fc 01), 31874 (fc 02), 31875 (fc 03), 32640 (ff 00).
 */
export function encodeWideKey(key: number): Buffer {
  if (!Number.isInteger(key) || key < 0x80 || key > 0x807f) {
    throw new NativeWriteError(`wide key ${key} out of 2-byte pathInt2 range`);
  }
  const v = key - 0x80;
  return Buffer.of(0x80 | ((v >> 8) & 0x7f), v & 0xff);
}

/**
 * Encodes a Table Occurrence ID (fmp12-reader 128-based id such as 130, or FileMaker XML 0x104000+id
 * such as 1065090) as a 3-byte native TO path segment (`d0 00 02`).
 * Matches vendor/fmp12-reader/src/chunks.ts `pathValue([0xd0, hi, lo]) = 0x80 + (hi<<8) + lo`.
 */
export function encodeToSeg(toId: number): Buffer {
  const rel = toId >= 0x104080 ? toId - 0x104080 : toId - 0x80;
  if (!Number.isInteger(rel) || rel < 0 || rel > 0xffff) {
    throw new NativeWriteError(`table occurrence id ${toId} out of 0xD0 ref range`);
  }
  return Buffer.of(0xd0, (rel >> 8) & 0xff, rel & 0xff);
}

/** Length-prefixed TO reference (`03 d0 hi lo`) used in catalog indexes, relationships, and calc contexts. */
export function encodeToRef(toId: number): Buffer {
  return Buffer.concat([Buffer.of(3), encodeToSeg(toId)]);
}

/** Decodes a 3-byte TO segment (`d0 hi lo`) to its fmp12-reader TO ID (`0x80 + (hi<<8) + lo`, e.g. 130). */
export function decodeToSeg(seg: Uint8Array): number | undefined {
  if (seg.length !== 3 || (seg[0] & 0xf0) !== 0xd0) return undefined;
  return pathValue(seg);
}

/**
 * Encodes an ASCII/Latin catalog name into FileMaker's 16-bit English collation weights.
 * Used for `[..., 1, 1]` name-index keys (`<weights>000000`) and `[..., 1, 6]` typed field-name keys.
 */
export function catalogCollationWeights(name: string): Buffer {
  const chars = [...name.toLowerCase()];
  if (chars.length === 0 || chars.length > 100) {
    throw new NativeWriteError(`catalog name length ${chars.length} out of supported bounds (1..100)`);
  }
  const out = Buffer.alloc(chars.length * 2);
  for (let i = 0; i < chars.length; i++) {
    const w = TEXT_WEIGHTS[chars[i]];
    if (w === undefined) {
      throw new NativeWriteError(`catalog name character ${JSON.stringify(chars[i])} is outside the supported ASCII collation profile`);
    }
    out.writeUInt16BE(w, i * 2);
  }
  return out;
}

export function encodePush(seg: Uint8Array): Buffer {
  if (seg.length === 1 && seg[0] !== 0xfe) return Buffer.of(0x20, seg[0]);
  if (seg.length === 2) return Buffer.concat([Buffer.of(0x28), seg]);
  if (seg.length === 3) return Buffer.concat([Buffer.of(0x30), seg]);
  if (seg.length > 255) throw new NativeWriteError(`push path segment too long (${seg.length})`);
  return Buffer.concat([Buffer.of(0x38, seg.length), seg]);
}

export function encodeKvChunk(key: number, data: Uint8Array, wide = false, rawKey?: Uint8Array, pop = false): Buffer {
  if (data.length > 255) {
    throw new NativeWriteError(`kv chunk key ${key} data length ${data.length} exceeds 255; use segment`);
  }
  const useWide = wide || key > 255;
  let head: Buffer;
  if (useWide) {
    const kBytes = rawKey && rawKey.length === 2 ? Buffer.from(rawKey) : encodeWideKey(key);
    const fixed: Record<number, number> = { 1: 0x09, 2: 0x0a, 4: 0x0b, 6: 0x0c, 8: 0x0d };
    const op = fixed[data.length];
    head = op !== undefined ? Buffer.concat([Buffer.of(op), kBytes]) : Buffer.concat([Buffer.of(0x0e), kBytes, Buffer.of(data.length)]);
  } else {
    const fixed: Record<number, number> = { 1: 0x01, 2: 0x02, 4: 0x03, 6: 0x04, 8: 0x05 };
    const op = fixed[data.length];
    head = op !== undefined ? Buffer.of(op, key) : Buffer.of(0x06, key, data.length);
  }
  if (pop) head[0] |= 0xc0;
  return Buffer.concat([head, data]);
}

export function encodeSegmentChunk(index: number, data: Uint8Array, wide = false, rawKey?: Uint8Array, pop = false): Buffer {
  if (data.length > 65535) throw new NativeWriteError(`segment ${index} exceeds 65535 bytes`);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(data.length, 0);
  const useWide = wide || index > 255;
  const head = useWide
    ? Buffer.concat([Buffer.of(0x0f), rawKey && rawKey.length === 2 ? Buffer.from(rawKey) : encodeWideKey(index), len])
    : Buffer.concat([Buffer.of(0x07, index), len]);
  if (pop) head[0] |= 0xc0;
  return Buffer.concat([head, data]);
}

export function encodeKvLongChunk(key: Uint8Array, data: Uint8Array, pop = false): Buffer {
  if (key.length === 0 || key.length > 255) {
    throw new NativeWriteError(`kvlong key length ${key.length} out of range`);
  }
  let head: Buffer;
  const fixed: Record<number, number> = { 1: 0x19, 2: 0x1a, 4: 0x1b, 6: 0x1c, 8: 0x1d };
  const op = fixed[data.length];
  if (op !== undefined && !(op === 0x1b && key.length === 0)) {
    head = Buffer.concat([Buffer.of(op, key.length), key]);
  } else if (data.length <= 255) {
    head = Buffer.concat([Buffer.of(0x1e, key.length), key, Buffer.of(data.length)]);
  } else if (data.length <= 65535) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(data.length, 0);
    head = Buffer.concat([Buffer.of(0x1f, key.length), key, len]);
  } else {
    throw new NativeWriteError(`kvlong data length ${data.length} exceeds 65535`);
  }
  if (pop) head[0] |= 0xc0;
  return Buffer.concat([head, data]);
}

export function encodeDataChunk(data: Uint8Array, pop = false): Buffer {
  let head: Buffer;
  if (data.length === 1 && data[0] !== 0x00) head = Buffer.of(0x00);
  else if (data.length === 2) head = Buffer.of(0x08);
  else if (data.length === 3) head = Buffer.of(0x10);
  else if (data.length === 4) head = Buffer.of(0x11);
  else if (data.length === 5) head = Buffer.of(0x12);
  else if (data.length === 7) head = Buffer.of(0x13);
  else if (data.length === 9) head = Buffer.of(0x14);
  else if (data.length === 11) head = Buffer.of(0x15);
  else if (data.length <= 255) head = Buffer.of(0x18, data.length);
  else throw new NativeWriteError(`data chunk length ${data.length} exceeds 255`);
  if (pop) head[0] |= 0xc0;
  return Buffer.concat([head, data]);
}

export type CatalogEntryKey =
  | { kind: 'kv'; key: number; wide?: boolean; rawKey?: Buffer }
  | { kind: 'segment'; index: number; wide?: boolean; rawKey?: Buffer }
  | { kind: 'kvlong'; key: Buffer }
  | { kind: 'data'; matchData?: Buffer }
  | { kind: 'subtree' };

export interface RawLeafEntry {
  path: Buffer[];
  /** True when the leaf stream opened with a root-level 0x80 BeginH byte (before the first push at stack depth 0). */
  rootBeginH?: boolean;
  /** True for each depth `j` whose `push` in the leaf stream was immediately followed by a 0x80 BeginH byte. */
  pushBeginH: boolean[];
  /** Original raw push opcode+key bytes per path depth (preserves special push forms like `20 fe <8B>`). */
  rawPushes?: (Buffer | undefined)[];
  hasBeginH: boolean;
  /** Original raw opcode+payload bytes (with combined-pop 0xC0 cleared) for lossless preservation of untouched entries. */
  rawBytes?: Buffer;
  entry:
    | { kind: 'kv'; key: number; wide: boolean; rawKey?: Buffer; data: Buffer }
    | { kind: 'segment'; index: number; wide: boolean; rawKey?: Buffer; data: Buffer }
    | { kind: 'kvlong'; key: Buffer; data: Buffer }
    | { kind: 'data'; data: Buffer }
    | { kind: 'empty' };
}

export interface CatalogEdit {
  op: 'put' | 'delete';
  path: Buffer[];
  key: CatalogEntryKey;
  data?: Buffer;
  /** When inserting the first entry of a brand-new path node, emit 0x80 BeginH (default true). */
  beginNode?: boolean;
}

/**
 * Compares two raw path/key segments in FileMaker B-tree order (unsigned lexicographic bytes).
 * FileMaker's path-int encoding (`01..7f`, `80 00..bf ff`, `c0 00 00..df ff ff`) preserves integer order
 * under raw unsigned byte comparison while also placing `00 nn` slot keys (e.g. `00 00`) strictly before `04`
 * and 1-byte k252 (`fc`) strictly before wide k31873 (`fc 01`), matching Flicks/Charts/PortalSec leaves.
 */
export function cmpRawSeg(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

export function cmpRawKey(a: readonly Uint8Array[], b: readonly Uint8Array[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = cmpRawSeg(a[i], b[i]);
    if (c !== 0) return c;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

function keySegmentOf(k: CatalogEntryKey, dataForDataKind?: Uint8Array): Buffer {
  if (k.kind === 'kv') {
    if (k.wide || k.key > 255) return k.rawKey ? Buffer.from(k.rawKey) : encodeWideKey(k.key);
    return Buffer.of(k.key);
  }
  if (k.kind === 'segment') {
    if (k.wide || k.index > 255) return k.rawKey ? Buffer.from(k.rawKey) : encodeWideKey(k.index);
    return Buffer.of(k.index);
  }
  if (k.kind === 'kvlong') return Buffer.from(k.key);
  if (k.kind === 'subtree') return Buffer.alloc(0);
  return Buffer.from(k.matchData ?? dataForDataKind ?? Buffer.alloc(0));
}

function entrySortKey(e: RawLeafEntry): Buffer[] {
  if (e.entry.kind === 'empty') return e.path;
  const seg =
    e.entry.kind === 'kv'
      ? e.entry.wide || e.entry.key > 255
        ? e.entry.rawKey ?? encodeWideKey(e.entry.key)
        : Buffer.of(e.entry.key)
      : e.entry.kind === 'segment'
        ? e.entry.wide || e.entry.index > 255
          ? e.entry.rawKey ?? encodeWideKey(e.entry.index)
          : Buffer.of(e.entry.index)
        : e.entry.kind === 'kvlong'
          ? e.entry.key
          : e.entry.data;
  return [...e.path, seg];
}

function entryFinal(e: RawLeafEntry): Final {
  if (e.hasBeginH || e.entry.kind === 'empty') return { kind: 'node', tag: 1 };
  if (e.entry.kind === 'kv') {
    return {
      kind: 'kv',
      key: e.entry.key,
      wide: e.entry.wide,
      ...(e.entry.wide ? { raw: e.entry.rawKey ?? encodeWideKey(e.entry.key) } : {}),
    };
  }
  if (e.entry.kind === 'segment') {
    return {
      kind: 'kv',
      key: e.entry.index,
      wide: e.entry.wide || e.entry.index > 255,
      ...(e.entry.wide || e.entry.index > 255 ? { raw: e.entry.rawKey ?? encodeWideKey(e.entry.index) } : {}),
    };
  }
  if (e.entry.kind === 'kvlong') return { kind: 'kvlong', key: Buffer.from(e.entry.key) };
  const v = pathValue(e.entry.data);
  if (v !== undefined) return { kind: 'kv', key: v, wide: v > 127 };
  return { kind: 'kvlong', key: Buffer.from(e.entry.data) };
}

function sepRawKey(s: Separator): Buffer[] {
  if (s.final.kind === 'node') return s.path;
  if (s.final.kind === 'kvlong') return [...s.path, s.final.key];
  if (s.final.wide) return [...s.path, s.final.raw ?? encodeWideKey(s.final.key)];
  return [...s.path, Buffer.of(s.final.key)];
}

/** Decodes one leaf block's chunk stream into an ordered list of raw entries, preserving every 0x80 BeginH marker, empty nodes, and raw wide keys. */
export function decodeLeafEntries(p: Uint8Array, used: number): RawLeafEntry[] {
  const ends: number[] = [];
  const { chunks, error } = decodePayload(p.subarray(0, used), ends);
  if (error) throw new NativeWriteError(`leaf decode error: ${error.message}`);
  const out: RawLeafEntry[] = [];
  const stack: { seg: Buffer; rawPush: Buffer; hasBeginH: boolean; emitted: boolean }[] = [];
  let pendingRootBeginH = false;
  const pushEntry = (e: RawLeafEntry) => {
    if (pendingRootBeginH && out.length === 0) {
      e.rootBeginH = true;
      pendingRootBeginH = false;
    }
    out.push(e);
  };
  let prev = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const start = prev;
    prev = ends[i];
    // Leading 0x80 before this chunk belongs to the currently open top-of-stack node (or root when stack is empty).
    let o = start;
    let sawBeginH = false;
    while (o < ends[i] && (p[o] === 0x80 || p[o] === 0x88)) {
      if (p[o] === 0x80) sawBeginH = true;
      o++;
    }
    if (c.type === 'push') {
      if (sawBeginH) {
        if (stack.length > 0) stack[stack.length - 1].hasBeginH = true;
        else pendingRootBeginH = true;
      }
      if (stack.length > 0) stack[stack.length - 1].emitted = true;
      const rawPush = Buffer.from(p.subarray(o, ends[i]));
      stack.push({ seg: Buffer.from(c.key), rawPush, hasBeginH: false, emitted: false });
      continue;
    }
    if (c.type === 'pop') {
      if (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (!top.emitted) {
          // Empty BeginH/placeholder node (e.g. [3, 17, 1, 14, T, 0, F, TO1, TO2] or `20 fe <8B>`) — preserve verbatim!
          pushEntry({
            path: stack.map((s) => Buffer.from(s.seg)),
            pushBeginH: stack.map((s) => s.hasBeginH),
            rawPushes: stack.map((s) => Buffer.from(s.rawPush)),
            hasBeginH: sawBeginH || top.hasBeginH,
            entry: { kind: 'empty' },
          });
        }
        stack.pop();
      }
      continue;
    }
    if (stack.length > 0) stack[stack.length - 1].emitted = true;
    const path = stack.map((s) => Buffer.from(s.seg));
    const pushBeginH = stack.map((s) => s.hasBeginH);
    const rawPushes = stack.map((s) => Buffer.from(s.rawPush));
    const hasBeginH = sawBeginH;
    // Preserve exact raw opcode+payload bytes (clearing combined-pop 0xC0 if present, since encodeLeafEntries emits explicit 0x40 pops)
    const rawBytes = Buffer.from(p.subarray(o, ends[i]));
    if (rawBytes.length > 0 && (rawBytes[0] & 0xc0) === 0xc0) {
      rawBytes[0] &= 0x3f;
    }
    if (c.type === 'kv') {
      const rawKey = c.wide ? Buffer.from(p.subarray(o + 1, o + 3)) : undefined;
      pushEntry({
        path,
        pushBeginH,
        rawPushes,
        hasBeginH,
        rawBytes,
        entry: { kind: 'kv', key: c.key, wide: c.wide, rawKey, data: Buffer.from(c.data) },
      });
    } else if (c.type === 'segment') {
      const rawKey = c.wide ? Buffer.from(p.subarray(o + 1, o + 3)) : undefined;
      pushEntry({
        path,
        pushBeginH,
        rawPushes,
        hasBeginH,
        rawBytes,
        entry: { kind: 'segment', index: c.index, wide: c.wide, rawKey, data: Buffer.from(c.data) },
      });
    } else if (c.type === 'kvlong') {
      pushEntry({
        path,
        pushBeginH,
        rawPushes,
        hasBeginH,
        rawBytes,
        entry: { kind: 'kvlong', key: Buffer.from(c.key), data: Buffer.from(c.data) },
      });
    } else {
      pushEntry({
        path,
        pushBeginH,
        rawPushes,
        hasBeginH,
        rawBytes,
        entry: { kind: 'data', data: Buffer.from(c.data) },
      });
    }
  }
  // Preserve a trailing open empty node at the end of a leaf (e.g. `20 41 80` whose children continue on the next leaf)
  let trailingBeginH = false;
  while (prev < used) {
    if (p[prev] === 0x80) trailingBeginH = true;
    prev++;
  }
  if (stack.length > 0 && !stack[stack.length - 1].emitted) {
    pushEntry({
      path: stack.map((s) => Buffer.from(s.seg)),
      pushBeginH: stack.map((s) => s.hasBeginH),
      rawPushes: stack.map((s) => Buffer.from(s.rawPush)),
      hasBeginH: trailingBeginH || stack[stack.length - 1].hasBeginH,
      entry: { kind: 'empty' },
    });
  }
  return out;
}

/**
 * Encodes raw leaf entries into a minimal balanced push/pop stream, preserving every 0x80 BeginH marker,
 * empty nodes, and raw untouched chunk bytes. Closes open levels at the end of the leaf down to `closeToDepth`
 * (the common path prefix with the next leaf, or 0 for the last leaf in the file).
 */
export function encodeLeafEntries(entries: readonly RawLeafEntry[], closeToDepth = 0): Buffer {
  const parts: Buffer[] = [];
  const cur: Buffer[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (i === 0 && e.rootBeginH) {
      parts.push(Buffer.of(0x80));
    }
    let common = 0;
    while (common < cur.length && common < e.path.length && cur[common].equals(e.path[common])) common++;
    while (cur.length > common) {
      parts.push(Buffer.of(0x40));
      cur.pop();
    }
    for (let j = common; j < e.path.length; j++) {
      parts.push(e.rawPushes?.[j] ?? encodePush(e.path[j]));
      cur.push(e.path[j]);
      if (j < e.path.length - 1 && e.pushBeginH[j]) {
        parts.push(Buffer.of(0x80));
      }
    }
    if (e.hasBeginH) parts.push(Buffer.of(0x80));
    if (e.entry.kind === 'empty') {
      continue;
    }
    if (e.rawBytes) {
      parts.push(e.rawBytes);
      continue;
    }
    let chunkBytes: Buffer;
    if (e.entry.kind === 'kv') {
      chunkBytes = encodeKvChunk(e.entry.key, e.entry.data, e.entry.wide, e.entry.rawKey, false);
    } else if (e.entry.kind === 'segment') {
      chunkBytes = encodeSegmentChunk(e.entry.index, e.entry.data, e.entry.wide, e.entry.rawKey, false);
    } else if (e.entry.kind === 'kvlong') {
      chunkBytes = encodeKvLongChunk(e.entry.key, e.entry.data, false);
    } else {
      chunkBytes = encodeDataChunk(e.entry.data, false);
    }
    parts.push(chunkBytes);
  }
  while (cur.length > closeToDepth) {
    parts.push(Buffer.of(0x40));
    cur.pop();
  }
  return Buffer.concat(parts);
}

function commonPrefixDepth(a: readonly Uint8Array[], b: readonly Uint8Array[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n].length === b[n].length) {
    let eq = true;
    for (let i = 0; i < a[n].length; i++) {
      if (a[n][i] !== b[n][i]) {
        eq = false;
        break;
      }
    }
    if (!eq) break;
    n++;
  }
  return n;
}

function getBeginHAt(e: RawLeafEntry, depth: number): boolean {
  return depth === e.path.length - 1 ? e.hasBeginH : Boolean(e.pushBeginH[depth]);
}

function setBeginHAt(e: RawLeafEntry, depth: number, value: boolean): void {
  if (depth === e.path.length - 1) {
    e.hasBeginH = value;
  } else if (depth < e.pushBeginH.length) {
    e.pushBeginH[depth] = value;
  }
}

/** Transfers any BeginH flags carried by `removed` at shared ancestor depths onto `next` if `prev` did not open them. */
function transferRemovedBeginH(removed: RawLeafEntry, prev: RawLeafEntry | undefined, next: RawLeafEntry | undefined): void {
  if (!next) return;
  if (removed.rootBeginH && !prev) next.rootBeginH = true;
  const shared = commonPrefixDepth(removed.path, next.path);
  const prevShared = prev ? commonPrefixDepth(prev.path, next.path) : 0;
  for (let d = prevShared; d < shared; d++) {
    if (getBeginHAt(removed, d)) {
      setBeginHAt(next, d, true);
    }
  }
}

function samePath(a: readonly Uint8Array[], b: readonly Uint8Array[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].length !== b[i].length) return false;
    for (let j = 0; j < a[i].length; j++) if (a[i][j] !== b[i][j]) return false;
  }
  return true;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function entryMatchesKey(e: RawLeafEntry, path: readonly Buffer[], key: CatalogEntryKey): boolean {
  if (!samePath(e.path, path)) return false;
  if (key.kind === 'kv') {
    if (e.entry.kind !== 'kv') return false;
    const wantWide = Boolean(key.wide || key.key > 255);
    return e.entry.key === key.key && e.entry.wide === wantWide;
  }
  if (key.kind === 'segment') {
    if (e.entry.kind !== 'segment') return false;
    const wantWide = Boolean(key.wide || key.index > 255);
    return e.entry.index === key.index && e.entry.wide === wantWide;
  }
  if (key.kind === 'kvlong') {
    return e.entry.kind === 'kvlong' && sameBytes(e.entry.key, key.key);
  }
  if (key.kind === 'subtree') return false;
  if (e.entry.kind !== 'data') return false;
  if (key.matchData) return sameBytes(e.entry.data, key.matchData);
  return true;
}

function firstEntrySeparator(e: RawLeafEntry, child: number): Separator {
  for (let d = 0; d < e.pushBeginH.length && d < e.path.length; d++) {
    if (e.pushBeginH[d]) {
      return { path: e.path.slice(0, d + 1), final: { kind: 'node', tag: 1 }, child };
    }
  }
  return { path: e.path, final: entryFinal(e), child };
}

function sameSeparator(a: Separator, b: Separator): boolean {
  if (a.path.length !== b.path.length || !a.path.every((s, i) => s.equals(b.path[i]))) return false;
  if (a.final.kind !== b.final.kind) return false;
  if (a.final.kind === 'node' && b.final.kind === 'node') return a.final.tag === b.final.tag;
  if (a.final.kind === 'kvlong' && b.final.kind === 'kvlong') return a.final.key.equals(b.final.key);
  if (a.final.kind === 'kv' && b.final.kind === 'kv') return a.final.key === b.final.key && a.final.wide === b.final.wide;
  return false;
}

/** Recomputes `prevLeaf`'s trailing pop count (`closeToDepth`) after its successor's first entry changed. */
function reconcilePrevCloseDepth(w: FileWork, prevLeaf: number, nextFirst: RawLeafEntry, newBlocks: number[]): void {
  if (!prevLeaf) return;
  const prevP = payload(w.buf, prevLeaf);
  const prevEntries = decodeLeafEntries(prevP, usedLength(prevP));
  if (prevEntries.length === 0) return;
  const lastPath = prevEntries[prevEntries.length - 1].path;
  const nextFirstPath = nextFirst.path;
  let closeToDepth = 0;
  while (
    closeToDepth < lastPath.length &&
    closeToDepth < nextFirstPath.length &&
    lastPath[closeToDepth].equals(nextFirstPath[closeToDepth])
  ) {
    closeToDepth++;
  }
  if (closeToDepth === lastPath.length && closeToDepth === nextFirstPath.length && nextFirst.hasBeginH) {
    closeToDepth = Math.max(0, closeToDepth - 1);
  }
  const reenc = encodeLeafEntries(prevEntries, closeToDepth);
  if (reenc.equals(prevP.subarray(0, usedLength(prevP)))) return;
  if (reenc.length <= PAYLOAD_SIZE - 2) {
    w.setPayload(prevLeaf, reenc);
  } else {
    const splitRes = installSplitLeaf(w, prevLeaf, reenc);
    newBlocks.push(...splitRes.newBlocks);
  }
}

/** Unlinks an emptied leaf (and any emptied ancestor index pages) and compacts by relocating the tail block. */
function unlinkAndCompactEmptyLeaf(
  w: FileWork,
  leaf: number,
  newBlocks: number[],
): Array<{ from: number; to: number }> {
  const hdr = readHeader(w.buf, leaf);
  if (leaf === 1 || hdr.level !== 0 || (hdr.prev === 0 && hdr.next === 0)) {
    throw new NativeWriteError(`refusing catalog delete that would empty sole leaf block ${leaf}`);
  }
  const freed: number[] = [leaf];
  // 1. Unlink leaf from level-0 sibling chain and adjust prev leaf closeToDepth against new next
  if (hdr.prev) w.setNext(hdr.prev, hdr.next);
  if (hdr.next) w.setPrev(hdr.next, hdr.prev);
  if (hdr.prev) {
    const prevP = payload(w.buf, hdr.prev);
    const prevEntries = decodeLeafEntries(prevP, usedLength(prevP));
    if (prevEntries.length > 0) {
      let closeToDepth = 0;
      if (hdr.next) {
        const nextP = payload(w.buf, hdr.next);
        const nextEntries = decodeLeafEntries(nextP, usedLength(nextP));
        if (nextEntries.length > 0) {
          const lastPath = prevEntries[prevEntries.length - 1].path;
          const nextFirstPath = nextEntries[0].path;
          while (
            closeToDepth < lastPath.length &&
            closeToDepth < nextFirstPath.length &&
            lastPath[closeToDepth].equals(nextFirstPath[closeToDepth])
          ) {
            closeToDepth++;
          }
          if (closeToDepth === lastPath.length && closeToDepth === nextFirstPath.length && nextEntries[0].hasBeginH) {
            closeToDepth = Math.max(0, closeToDepth - 1);
          }
        }
      }
      const reenc = encodeLeafEntries(prevEntries, closeToDepth);
      if (reenc.length <= PAYLOAD_SIZE - 2) {
        w.setPayload(hdr.prev, reenc);
      }
    }
  }

  // 2. Remove separator from parent index page, cascading upward if an intermediate index page empties
  const parents = findParents(w, leaf);
  for (let depth = parents.length - 1; depth >= 0; depth--) {
    const { page, index } = parents[depth];
    const seps = decodeIndexPage(payload(w.buf, page));
    seps.splice(index, 1);
    if (seps.length > 0) {
      if (page === 1 && index === 0) {
        seps[0] = { path: [], final: { kind: 'node', tag: 1 }, child: seps[0].child };
      }
      const enc = encodeIndexPage(seps);
      w.setPayload(page, enc);
      if (index === 0 && depth > 0) {
        // Propagate new leftmost key upward
        let propSep = seps[0];
        for (let up = depth - 1; up >= 0; up--) {
          const u = parents[up];
          if (u.page === 1 && u.index === 0) break;
          const uSeps = decodeIndexPage(payload(w.buf, u.page));
          uSeps[u.index] = { path: propSep.path, final: propSep.final, child: uSeps[u.index].child };
          w.setPayload(u.page, encodeIndexPage(uSeps));
          if (u.index > 0) break;
          propSep = uSeps[0];
        }
      }
      break;
    }
    // Index page became empty
    if (page === 1) {
      throw new NativeWriteError(`refusing catalog delete that would empty root index block 1`);
    }
    const pHdr = readHeader(w.buf, page);
    if (pHdr.prev) w.setNext(pHdr.prev, pHdr.next);
    if (pHdr.next) w.setPrev(pHdr.next, pHdr.prev);
    freed.push(page);
  }

  // 3. Compact every freed block by relocating w.blocks into its slot (keeping zero free pages)
  const moves: Array<{ from: number; to: number }> = [];
  const pending = new Set(freed);
  while (pending.size > 0) {
    // If the current tail block is itself freed, truncate it directly first
    if (pending.has(w.blocks)) {
      const removed = w.truncateLast();
      pending.delete(removed);
      const nbIdx = newBlocks.indexOf(removed);
      if (nbIdx >= 0) newBlocks.splice(nbIdx, 1);
      continue;
    }
    const dead = Math.max(...pending);
    pending.delete(dead);
    const last = w.blocks;
    const lastHdr = readHeader(w.buf, last);
    const lastParents = findParents(w, last);
    const lp = lastParents[lastParents.length - 1];
    w.buf.copy(w.buf, dead * BLOCK_SIZE, last * BLOCK_SIZE, (last + 1) * BLOCK_SIZE);
    if (lastHdr.prev) w.setNext(lastHdr.prev, dead);
    if (lastHdr.next) w.setPrev(lastHdr.next, dead);
    const lpSeps = decodeIndexPage(payload(w.buf, lp.page));
    lpSeps[lp.index] = { ...lpSeps[lp.index], child: dead };
    w.setPayload(lp.page, encodeIndexPage(lpSeps));
    w.dirty.add(dead);
    const nbIdx = newBlocks.indexOf(last);
    if (nbIdx >= 0) newBlocks[nbIdx] = dead;
    w.truncateLast();
    moves.push({ from: last, to: dead });
  }
  return moves;
}

/** Updates a parent separator when a leaf's first key changes, propagating upward if index === 0. */
function updateFirstSeparator(w: FileWork, leaf: number, newFirst: RawLeafEntry, newBlocks: number[]): void {
  const parents = findParents(w, leaf);
  let sep: Separator = firstEntrySeparator(newFirst, leaf);
  for (let depth = parents.length - 1; depth >= 0; depth--) {
    const { page, index } = parents[depth];
    // The leftmost separator of the entire root stays { path: [], final: { kind: 'node', tag: 1 } }.
    if (page === 1 && index === 0) return;
    const seps = decodeIndexPage(payload(w.buf, page));
    const oldChild = seps[index].child;
    if (sameSeparator(seps[index], sep)) return;
    seps[index] = { path: sep.path, final: sep.final, child: oldChild };
    const enc = encodeIndexPage(seps);
    if (enc.length <= PAYLOAD_SIZE - 2) {
      w.setPayload(page, enc);
    } else {
      // Split overflowing index page
      const level = w.level(page);
      const [a, b] = splitIndexSeps(seps);
      if (page === 1) {
        const pa = w.append(level);
        const pb = w.append(level);
        newBlocks.push(pa, pb);
        w.setPayload(pa, encodeIndexPage(a));
        w.setPayload(pb, encodeIndexPage(b));
        w.link(pa, 0, pb);
        w.link(pb, pa, 0);
        const top: Separator[] = [
          { path: [], final: { kind: 'node', tag: 1 }, child: pa },
          { ...b[0], child: pb },
        ];
        w.buf.writeUInt16BE(level + 1, 4096 + 12);
        w.setPayload(1, encodeIndexPage(top));
        return;
      }
      const nb = w.append(level);
      newBlocks.push(nb);
      w.setPayload(page, encodeIndexPage(a));
      w.setPayload(nb, encodeIndexPage(b));
      const oldNext = readHeader(w.buf, page).next;
      w.setNext(page, nb);
      w.link(nb, page, oldNext);
      if (oldNext) w.setPrev(oldNext, nb);
      // Insert new sibling separator into parent
      if (depth > 0) {
        const pInfo = parents[depth - 1];
        const pSeps = decodeIndexPage(payload(w.buf, pInfo.page));
        pSeps.splice(pInfo.index + 1, 0, { ...b[0], child: nb });
        w.setPayload(pInfo.page, encodeIndexPage(pSeps));
      }
    }
    if (index > 0) return;
    // Propagate leftmost separator change upward
    sep = { path: sep.path, final: sep.final, child: page };
  }
}

/**
 * Locates the leaf block that owns `targetKey` via B-tree descent from root block 1,
 * then verifies against the leaf chain so exact matches on a neighbor leaf are never missed.
 */
function locateOwnerLeaf(
  w: FileWork,
  path: readonly Buffer[],
  key: CatalogEntryKey,
  targetFullKey: readonly Buffer[],
): { leaf: number; existingIdx: number; entries: RawLeafEntry[] } {
  // First descend B-tree from block 1
  let block = 1;
  while (w.level(block) > 0) {
    const seps = decodeIndexPage(payload(w.buf, block));
    let chosen = seps[0].child;
    for (let i = 1; i < seps.length; i++) {
      const sk = sepRawKey(seps[i]);
      const cmp = cmpRawKey(targetFullKey, sk);
      if (cmp > 0) {
        chosen = seps[i].child;
      } else if (cmp === 0) {
        // Equal to separator key -> belongs to right child (unless separator is node tag 0xff boundary)
        if (!(seps[i].final.kind === 'node' && seps[i].final.tag === 0xff)) {
          chosen = seps[i].child;
        }
        break;
      } else {
        break;
      }
    }
    block = chosen;
  }

  const readEntries = (b: number) => {
    const p = payload(w.buf, b);
    return decodeLeafEntries(p, usedLength(p));
  };

  // Check descended leaf and its immediate prev/next siblings for an exact existing match
  const hdr = readHeader(w.buf, block);
  const candidates = [block, ...(hdr.prev ? [hdr.prev] : []), ...(hdr.next ? [hdr.next] : [])];
  for (const cand of candidates) {
    const entries = readEntries(cand);
    const idx = entries.findIndex((e) => entryMatchesKey(e, path, key));
    if (idx >= 0) return { leaf: cand, existingIdx: idx, entries };
  }

  // No exact match on descended/adjacent leaves; verify whether descended leaf is the right insertion leaf
  const entries = readEntries(block);
  // If key is strictly greater than last entry of this leaf and next leaf starts <= targetFullKey, advance
  if (hdr.next && entries.length > 0 && cmpRawKey(targetFullKey, entrySortKey(entries[entries.length - 1])) > 0) {
    const nextEntries = readEntries(hdr.next);
    if (nextEntries.length > 0 && cmpRawKey(targetFullKey, entrySortKey(nextEntries[0])) >= 0) {
      return { leaf: hdr.next, existingIdx: -1, entries: nextEntries };
    }
  }
  return { leaf: block, existingIdx: -1, entries };
}

/** True if any leaf in the file already contains an entry at `path` or any descendant of `path`. */
function pathExistsAnywhere(w: FileWork, path: readonly Buffer[]): boolean {
  const probeKey = [...path, Buffer.alloc(0)];
  let block = 1;
  while (w.level(block) > 0) {
    const seps = decodeIndexPage(payload(w.buf, block));
    let chosen = seps[0].child;
    for (let i = 1; i < seps.length; i++) {
      if (cmpRawKey(probeKey, sepRawKey(seps[i])) >= 0) chosen = seps[i].child;
      else break;
    }
    block = chosen;
  }
  const hdr = readHeader(w.buf, block);
  const check = [block, ...(hdr.next ? [hdr.next] : []), ...(hdr.prev ? [hdr.prev] : [])];
  for (const b of check) {
    const p = payload(w.buf, b);
    const entries = decodeLeafEntries(p, usedLength(p));
    if (entries.some((e) => e.path.length >= path.length && path.every((s, idx) => s.equals(e.path[idx])))) {
      return true;
    }
  }
  return false;
}

export interface CatalogMutationResult {
  file: Buffer;
  dirty: number[];
  newBlocks: number[];
  scn: number;
}

/**
 * Applies a sequence of lossless catalog chunk edits to a plain HBAM7 `.fmp12` buffer,
 * splitting leaves/index pages as needed and stamping a new monotonic commit SCN.
 * Never mutates `source`.
 */
export function mutateCatalog(source: Buffer, edits: readonly CatalogEdit[]): CatalogMutationResult {
  assertPlainFmp12(source);
  const w = new FileWork(Buffer.from(source));
  const newBlocks: number[] = [];

  for (const edit of edits) {
    if (edit.op === 'put' && !edit.data) {
      throw new NativeWriteError('catalog put edit requires data bytes');
    }
    if (edit.op === 'put' && edit.key.kind === 'subtree') {
      throw new NativeWriteError('catalog put edit cannot use subtree key');
    }
    if (edit.op === 'delete' && edit.key.kind === 'subtree') {
      const prefix = edit.path;
      if (prefix.length === 0) {
        throw new NativeWriteError('refusing subtree delete with empty path');
      }
      const probeKey = [...prefix, Buffer.alloc(0)];
      let block = 1;
      while (w.level(block) > 0) {
        const seps = decodeIndexPage(payload(w.buf, block));
        let chosen = seps[0].child;
        for (let i = 1; i < seps.length; i++) {
          if (cmpRawKey(probeKey, sepRawKey(seps[i])) >= 0) chosen = seps[i].child;
          else break;
        }
        block = chosen;
      }
      const startPrevInit = readHeader(w.buf, block).prev;
      let startPrev = startPrevInit;
      let curLeaf: number | undefined = startPrev || block;
      while (curLeaf) {
        const p = payload(w.buf, curLeaf);
        const entries = decodeLeafEntries(p, usedLength(p));
        const prevFirstKey = entries.length > 0 ? entrySortKey(entries[0]) : undefined;
        const prevFirstBeginH = entries.length > 0 ? entries[0].hasBeginH : false;
        const filtered: RawLeafEntry[] = [];
        const removedBeforeNext: RawLeafEntry[] = [];
        for (const e of entries) {
          const inSubtree = e.path.length >= prefix.length && prefix.every((s, idx) => s.equals(e.path[idx]));
          if (inSubtree) {
            removedBeforeNext.push(e);
          } else {
            if (removedBeforeNext.length > 0) {
              const prevSurviving = filtered.length > 0 ? filtered[filtered.length - 1] : undefined;
              for (const rem of removedBeforeNext) {
                transferRemovedBeginH(rem, prevSurviving, e);
              }
              removedBeforeNext.length = 0;
            }
            filtered.push(e);
          }
        }
        const removedCount = entries.length - filtered.length;
        const hdr = readHeader(w.buf, curLeaf);
        if (removedCount > 0) {
          if (filtered.length === 0) {
            let nextLeaf = hdr.next || undefined;
            const moves = unlinkAndCompactEmptyLeaf(w, curLeaf, newBlocks);
            for (const m of moves) {
              if (nextLeaf === m.from) nextLeaf = m.to;
              if (startPrev === m.from) startPrev = m.to;
            }
            curLeaf = nextLeaf;
            continue;
          }
          let closeToDepth = 0;
          if (hdr.next && filtered.length > 0) {
            const np = payload(w.buf, hdr.next);
            const nextEntries = decodeLeafEntries(np, usedLength(np));
            if (nextEntries.length > 0) {
              const lastPath = filtered[filtered.length - 1].path;
              const nextFirstPath = nextEntries[0].path;
              while (
                closeToDepth < lastPath.length &&
                closeToDepth < nextFirstPath.length &&
                lastPath[closeToDepth].equals(nextFirstPath[closeToDepth])
              ) {
                closeToDepth++;
              }
              if (closeToDepth === lastPath.length && closeToDepth === nextFirstPath.length && nextEntries[0].hasBeginH) {
                closeToDepth = Math.max(0, closeToDepth - 1);
              }
            }
          }
          const stream = encodeLeafEntries(filtered, closeToDepth);
          const roundTrip = decodeLeafEntries(stream, stream.length);
          if (roundTrip.length !== filtered.length) {
            throw new NativeWriteError(`leaf ${curLeaf} round-trip entry count mismatch (${roundTrip.length} vs ${filtered.length})`);
          }
          if (stream.length <= PAYLOAD_SIZE - 2) {
            w.setPayload(curLeaf, stream);
          } else {
            const splitRes = installSplitLeaf(w, curLeaf, stream);
            newBlocks.push(...splitRes.newBlocks);
          }
          const firstAfter = decodeLeafEntries(payload(w.buf, curLeaf), usedLength(payload(w.buf, curLeaf)))[0];
          if (firstAfter && hdr.prev !== 0) {
            const afterFirstKey = entrySortKey(firstAfter);
            const firstChanged =
              !prevFirstKey ||
              cmpRawKey(prevFirstKey, afterFirstKey) !== 0 ||
              prevFirstBeginH !== firstAfter.hasBeginH;
            if (firstChanged) {
              updateFirstSeparator(w, curLeaf, firstAfter, newBlocks);
              reconcilePrevCloseDepth(w, hdr.prev, firstAfter, newBlocks);
            }
          }
        }
        // Stop walking once the last remaining entry is strictly past `prefix`.
        const tail = filtered.length > 0 ? filtered[filtered.length - 1] : undefined;
        const pastPrefix =
          tail !== undefined &&
          !(tail.path.length >= prefix.length && prefix.every((s, idx) => s.equals(tail.path[idx]))) &&
          cmpRawKey(tail.path, prefix) > 0;
        if (pastPrefix && curLeaf !== startPrev) break;
        curLeaf = hdr.next || undefined;
      }
      continue;
    }
    const seg = keySegmentOf(edit.key, edit.data);
    const fullKey = [...edit.path, seg];
    const loc = locateOwnerLeaf(w, edit.path, edit.key, fullKey);
    const { leaf, existingIdx, entries } = loc;
    const prevFirstKey = entries.length > 0 ? entrySortKey(entries[0]) : undefined;
    const prevFirstBeginH = entries.length > 0 ? entries[0].hasBeginH : false;

    if (edit.op === 'delete') {
      if (existingIdx < 0) continue; // already absent
      if (entries.length <= 1) {
        unlinkAndCompactEmptyLeaf(w, leaf, newBlocks);
        continue;
      }
      const removed = entries[existingIdx];
      entries.splice(existingIdx, 1);
      // Transfer BeginH for the node itself and any shared ancestor depths if this was the first entry under them.
      transferRemovedBeginH(removed, existingIdx > 0 ? entries[existingIdx - 1] : undefined, entries[existingIdx]);
    } else {
      const newRaw: RawLeafEntry['entry'] =
        edit.key.kind === 'kv'
          ? {
              kind: 'kv',
              key: edit.key.key,
              wide: Boolean(edit.key.wide || edit.key.key > 255),
              rawKey: edit.key.rawKey,
              data: Buffer.from(edit.data!),
            }
          : edit.key.kind === 'segment'
            ? {
                kind: 'segment',
                index: edit.key.index,
                wide: Boolean(edit.key.wide || edit.key.index > 255),
                rawKey: edit.key.rawKey,
                data: Buffer.from(edit.data!),
              }
            : edit.key.kind === 'kvlong'
              ? { kind: 'kvlong', key: Buffer.from(edit.key.key), data: Buffer.from(edit.data!) }
              : { kind: 'data', data: Buffer.from(edit.data!) };

      if (existingIdx >= 0) {
        entries[existingIdx] = {
          path: edit.path.map((s) => Buffer.from(s)),
          ...(entries[existingIdx].rootBeginH ? { rootBeginH: true } : {}),
          pushBeginH: entries[existingIdx].pushBeginH,
          rawPushes: entries[existingIdx].rawPushes,
          hasBeginH: entries[existingIdx].hasBeginH,
          entry: newRaw,
        };
      } else {
        // If an empty placeholder node exists at edit.path or an ancestor prefix of edit.path on this leaf,
        // remove it now (it is no longer empty) and preserve its BeginH flag on the corresponding push/entry.
        let inheritedBeginH = false;
        const inheritedPushBeginH = edit.path.map(() => false);
        for (let i = entries.length - 1; i >= 0; i--) {
          const e = entries[i];
          if (e.entry.kind !== 'empty') continue;
          if (e.path.length <= edit.path.length && e.path.every((s, idx) => s.equals(edit.path[idx]))) {
            if (e.path.length === edit.path.length) {
              inheritedBeginH = inheritedBeginH || e.hasBeginH;
            } else {
              inheritedPushBeginH[e.path.length - 1] = inheritedPushBeginH[e.path.length - 1] || e.hasBeginH;
            }
            entries.splice(i, 1);
          }
        }
        // Find sorted insertion index
        let insertAt = entries.length;
        for (let i = 0; i < entries.length; i++) {
          if (cmpRawKey(fullKey, entrySortKey(entries[i])) < 0) {
            insertAt = i;
            break;
          }
        }
        // Determine BeginH: true when starting a new node (not continuing an existing path — including when
        // the immediately preceding entry is a descendant of edit.path, meaning edit.path is ALREADY open!).
        const prevEntry = insertAt > 0 ? entries[insertAt - 1] : undefined;
        const nextEntry = insertAt < entries.length ? entries[insertAt] : undefined;
        const prevShared = prevEntry ? commonPrefixDepth(prevEntry.path, edit.path) : 0;
        const nextShared = nextEntry ? commonPrefixDepth(nextEntry.path, edit.path) : 0;
        const prevAlreadyOpenedPath = prevShared === edit.path.length;
        const sameAsNext = nextEntry !== undefined && samePath(nextEntry.path, edit.path);
        let hasBeginH = inheritedBeginH;
        let pushBeginH = inheritedPushBeginH.slice();
        if (prevAlreadyOpenedPath) {
          hasBeginH = false;
          pushBeginH = prevEntry!.pushBeginH.slice(0, edit.path.length);
        } else if (sameAsNext) {
          // Inserting before the current first entry of an existing node on this leaf -> steal its BeginH
          hasBeginH = nextEntry!.hasBeginH || inheritedBeginH;
          pushBeginH = nextEntry!.pushBeginH.slice();
          nextEntry!.hasBeginH = false;
          for (let d = prevShared; d < edit.path.length - 1; d++) {
            nextEntry!.pushBeginH[d] = false;
          }
        } else {
          const wantBegin = edit.beginNode !== false;
          hasBeginH = inheritedBeginH || (wantBegin && !pathExistsAnywhere(w, edit.path));
          // Mark intermediate ancestors that are newly created on this leaf with BeginH too
          for (let depth = 0; depth < edit.path.length - 1; depth++) {
            const prefix = edit.path.slice(0, depth + 1);
            if (depth >= prevShared && wantBegin && !pathExistsAnywhere(w, prefix)) {
              pushBeginH[depth] = true;
            }
          }
          // If inserting before an existing entry that shares ancestor prefix(es) (e.g. a child node under edit.path),
          // steal BeginH at every shared depth not already opened by prevEntry so BeginH stays on the first entry!
          if (nextEntry && nextShared > prevShared) {
            for (let d = prevShared; d < nextShared; d++) {
              if (getBeginHAt(nextEntry, d)) {
                if (d === edit.path.length - 1) hasBeginH = true;
                else pushBeginH[d] = true;
                setBeginHAt(nextEntry, d, false);
              }
            }
          }
        }
        // If inserting a child under a node P that previously started at a later entry on this leaf
        // (e.g., inserting [A,B,C] before [A,B] k216 which carried hasBeginH=true), move [A,B]'s BeginH
        // up to pushBeginH[P.length - 1] of the newly inserted earlier child so BeginH is emitted ONCE at node open!
        for (let depth = 0; depth < edit.path.length - 1; depth++) {
          const prefix = edit.path.slice(0, depth + 1);
          const prevHasPrefix =
            insertAt > 0 &&
            entries[insertAt - 1].path.length > depth &&
            samePath(entries[insertAt - 1].path.slice(0, depth + 1), prefix);
          if (prevHasPrefix) continue;
          // Scan subsequent entries while they share this prefix to see if any carries BeginH for `prefix`
          for (let k = insertAt; k < entries.length; k++) {
            const later = entries[k];
            if (later.path.length <= depth || !samePath(later.path.slice(0, depth + 1), prefix)) break;
            if (later.path.length === depth + 1 && later.hasBeginH) {
              pushBeginH[depth] = true;
              later.hasBeginH = false;
              break;
            }
            if (later.path.length > depth + 1 && later.pushBeginH[depth]) {
              pushBeginH[depth] = true;
              break;
            }
          }
        }
        let stoleRootBeginH = false;
        if (insertAt === 0 && nextEntry?.rootBeginH) {
          stoleRootBeginH = true;
          nextEntry.rootBeginH = false;
        }
        entries.splice(insertAt, 0, {
          path: edit.path.map((s) => Buffer.from(s)),
          ...(stoleRootBeginH ? { rootBeginH: true } : {}),
          pushBeginH,
          hasBeginH,
          entry: newRaw,
        });
      }
    }

    // Determine end-of-leaf closing depth: common prefix with the next leaf's first entry (or 0 if last leaf).
    let closeToDepth = 0;
    const nextLeaf = readHeader(w.buf, leaf).next;
    if (nextLeaf && entries.length > 0) {
      const np = payload(w.buf, nextLeaf);
      const nextEntries = decodeLeafEntries(np, usedLength(np));
      if (nextEntries.length > 0) {
        const lastPath = entries[entries.length - 1].path;
        const nextFirstPath = nextEntries[0].path;
        while (
          closeToDepth < lastPath.length &&
          closeToDepth < nextFirstPath.length &&
          lastPath[closeToDepth].equals(nextFirstPath[closeToDepth])
        ) {
          closeToDepth++;
        }
        // If next leaf starts a brand-new node at exact same path with BeginH, close that path too
        if (closeToDepth === lastPath.length && closeToDepth === nextFirstPath.length && nextEntries[0].hasBeginH) {
          closeToDepth = Math.max(0, closeToDepth - 1);
        }
      }
    }

    const stream = encodeLeafEntries(entries, closeToDepth);
    // Verify lossless round-trip of encoded leaf stream before writing
    const roundTrip = decodeLeafEntries(stream, stream.length);
    if (roundTrip.length !== entries.length) {
      throw new NativeWriteError(`leaf ${leaf} round-trip entry count mismatch (${roundTrip.length} vs ${entries.length})`);
    }

    if (stream.length <= PAYLOAD_SIZE - 2) {
      w.setPayload(leaf, stream);
    } else {
      const splitRes = installSplitLeaf(w, leaf, stream);
      newBlocks.push(...splitRes.newBlocks);
    }

    // If first entry of this leaf changed (and it's not leaf 0 with prev===0), update parent separator
    const firstAfter = decodeLeafEntries(payload(w.buf, leaf), usedLength(payload(w.buf, leaf)))[0];
    if (firstAfter && readHeader(w.buf, leaf).prev !== 0) {
      const afterFirstKey = entrySortKey(firstAfter);
      const firstChanged =
        !prevFirstKey ||
        cmpRawKey(prevFirstKey, afterFirstKey) !== 0 ||
        prevFirstBeginH !== firstAfter.hasBeginH;
      if (firstChanged) {
        updateFirstSeparator(w, leaf, firstAfter, newBlocks);
        reconcilePrevCloseDepth(w, readHeader(w.buf, leaf).prev, firstAfter, newBlocks);
      }
    }
  }

  // Verify leaf chain integrity before stamping SCN
  leafChain(w.buf);
  const scn = stampCommit(w.buf, w.dirty);
  return {
    file: w.buf,
    dirty: [...w.dirty].sort((a, b) => a - b),
    newBlocks,
    scn,
  };
}
