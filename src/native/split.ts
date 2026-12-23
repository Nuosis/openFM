// Leaf split, index-page split and root growth for the P5 research writer (P5e).
// B-tree page splitting and root growth for native .fmp12 writes.
//
// Index pages (observed on every index page of Charts, Flicks and the schema fixtures; model checked against
// child first/last keys, 1,765 of 1,776 separators exact, the rest node-tag 0xff boundary forms):
//   - a push with the 0xC0 flag is a "light" component: it belongs to the separator keys that follow and is
//     dropped together with the next real pop;
//   - a 4-byte value entry is a child pointer; with 0xC0 it pops every light component and one real level;
//   - entry kinds: kv (key = last component, opcode 03 / wide 0b), kvlong (1b n key), node (1b 00 tag:
//     the separator is the path itself; tag 01 observed first in a page, 0xff after a path's children).
// FileMaker's own split separators are the child's full first key (D3, observed). New separators here are too.
// Split rules: split at the entry boundary nearest 3/4 of the occupied bytes; the left half
// keeps the page number; the new page is appended at the end of the file (observed D3) and linked prev/next;
// the parent receives a separator; a full root moves its content to a new page and block 1 becomes the new top.

import { decodePayload } from '../../vendor/fmp12-reader/src/chunks.ts';
import { BLOCK_SIZE, NativeWriteError, PAYLOAD_SIZE, blockCountOf, payload, readHeader } from './blocks.ts';
import { usedLength } from './btree.ts';

export type Final = { kind: 'kv'; key: number; wide: boolean; raw?: Buffer } | { kind: 'kv3'; key: Buffer } | { kind: 'kvlong'; key: Buffer } | { kind: 'node'; tag: number };
export interface Separator { path: Buffer[]; final: Final; child: number }

const pathIntValue = (s: Uint8Array): number | undefined =>
  s.length === 1 ? s[0] : s.length === 2 && (s[0] & 0xc0) === 0x80 ? 0x80 + ((s[0] & 0x3f) << 8) + s[1] : s.length === 3 && (s[0] & 0xe0) === 0xc0 ? 0x4080 + ((s[0] & 0x1f) << 16) + (s[1] << 8) + s[2] : undefined;
export const encPathInt = (n: number): Buffer =>
  n < 0x80 ? Buffer.of(n) : n < 0x4080 ? Buffer.of(0x80 | ((n - 0x80) >> 8), (n - 0x80) & 0xff) : Buffer.of(0xc0 | ((n - 0x4080) >> 16), ((n - 0x4080) >> 8) & 0xff, (n - 0x4080) & 0xff);

/** Decodes one index page into absolute separators. */
export function decodeIndexPage(p: Uint8Array): Separator[] {
  const ends: number[] = [];
  const { chunks, error } = decodePayload(p, ends);
  if (error) throw new NativeWriteError(`index page does not decode: ${error.message}`);
  const st: { seg: Buffer; light: boolean }[] = [];
  const out: Separator[] = [];
  let prev = 0;
  for (let k = 0; k < chunks.length; k++) {
    const c = chunks[k];
    let o = prev;
    prev = ends[k];
    while (p[o] === 0x80 || p[o] === 0x88) o++;
    const flag = (p[o] & 0xc0) === 0xc0;
    const popAfter = () => { k++; prev = ends[k]; while (st.length && st[st.length - 1].light) st.pop(); st.pop(); };
    if (c.type === 'push') { st.push({ seg: Buffer.from(c.key), light: flag }); if (flag) { k++; prev = ends[k]; } continue; }
    if (c.type === 'pop') { while (st.length && st[st.length - 1].light) st.pop(); st.pop(); continue; }
    if ((c.type === 'kv' || c.type === 'kvlong') && c.data.length === 4) {
      const child = Buffer.from(c.data).readUInt32BE(0);
      let final: Final;
      if (c.type === 'kvlong') final = { kind: 'kvlong', key: Buffer.from(c.key) };
      else if ((p[o] & 0x3f) === 0x1b) final = { kind: 'node', tag: c.key };
      else final = { kind: 'kv', key: c.key, wide: c.wide, raw: c.wide ? Buffer.from(p.subarray(o + 1, o + 3)) : undefined };
      out.push({ path: st.map((x) => x.seg), final, child });
      if (flag) popAfter();
      continue;
    }
    if (c.type === 'data' && c.data.length === 7 && (p[o] & 0x3f) === 0x13) {
      const key = Buffer.from(c.data.subarray(0, 3));
      const child = Buffer.from(c.data.subarray(3, 7)).readUInt32BE(0);
      out.push({ path: st.map((x) => x.seg), final: { kind: 'kv3', key }, child });
      if (flag) popAfter();
      continue;
    }
    throw new NativeWriteError(`unexpected ${c.type} chunk in an index page`);
  }
  return out;
}

const pushBytes = (k: Buffer): Buffer =>
  k.length === 1 && k[0] !== 0xfe ? Buffer.of(0x20, k[0]) : k.length === 2 ? Buffer.concat([Buffer.of(0x28), k]) : k.length === 3 ? Buffer.concat([Buffer.of(0x30), k]) : Buffer.concat([Buffer.of(0x38, k.length), k]);

function entryBytes(s: Separator): Buffer {
  const ptr = Buffer.alloc(4);
  ptr.writeUInt32BE(s.child, 0);
  const f = s.final;
  if (f.kind === 'node') return Buffer.concat([Buffer.of(0x1b, 0x00, f.tag), ptr]);
  if (f.kind === 'kv3') {
    if (f.key.length !== 3) throw new NativeWriteError('kv3 separator key size');
    return Buffer.concat([Buffer.of(0x13), f.key, ptr]);
  }
  if (f.kind === 'kvlong') {
    if (f.key.length === 0 || f.key.length > 255) throw new NativeWriteError('kvlong separator key size');
    return Buffer.concat([Buffer.of(0x1b, f.key.length), f.key, ptr]);
  }
  if (f.wide && f.raw) return Buffer.concat([Buffer.of(0x0b), f.raw, ptr]); // raw two-byte key as written (observed)
  if (f.wide || f.key > 255) {
    // wide keys are 0x80 | 15-bit (key - 0x80), as the decoder's pathInt2 reads them (observed up to 31875)
    if (f.key < 0x80 || f.key - 0x80 > 0x7fff) throw new NativeWriteError('wide separator key out of range');
    return Buffer.concat([Buffer.of(0x0b, 0x80 | ((f.key - 0x80) >> 8), (f.key - 0x80) & 0xff), ptr]);
  }
  return Buffer.concat([Buffer.of(0x03, f.key), ptr]);
}

/**
 * Index-page encoding for .fmp12 B-tree pages: 0x40 pops one level,
 * 0x80 is skipped, a 0x20-family opcode opens a level, and an opcode with both top bits set marks its level so that
 * when parsing returns to that level it closes it too. FileMaker index pages contain no standalone 0x40 (observed:
 * consistency check reports "Page 1 invalid structure" for a semantically equal page that uses one, P5e V2).
 * So every level closing is encoded with flags: after separator i the depth falls from |path_i| to the common prefix
 * c_i with the next separator (0 after the last); the entry carries the flag when it closes at least one level, and
 * a component pushed at depth j is flagged when its own closing continues below it (j > c of the separator that closes it).
 */
export function encodeIndexPage(seps: Separator[]): Buffer {
  const out: Buffer[] = [];
  const target: number[] = seps.map((s, i) => {
    const next = seps[i + 1];
    if (!next) return -1; // after the last separator FileMaker closes every level (observed)
    let c = 0;
    while (c < s.path.length && c < next.path.length && s.path[c].equals(next.path[c])) c++;
    return c;
  });
  let cur: Buffer[] = [];
  for (let i = 0; i < seps.length; i++) {
    const s = seps[i];
    let common = 0;
    while (common < cur.length && common < s.path.length && cur[common].equals(s.path[common])) common++;
    if (common !== cur.length) throw new NativeWriteError('separator path does not extend the open path');
    for (let j = common; j < s.path.length; j++) {
      // find the separator that closes component j: the last m >= i whose path still contains it
      let m = i;
      while (m + 1 < seps.length && seps[m + 1].path.length > j && seps[m + 1].path.slice(0, j + 1).every((x, q) => x.equals(s.path[q]))) m++;
      const b = pushBytes(s.path[j]);
      if (j > target[m]) b[0] |= 0xc0;
      out.push(b);
    }
    const e = entryBytes(s);
    if (target[i] < s.path.length) e[0] |= 0xc0;
    out.push(e);
    cur = s.path.slice(0, target[i]);
  }
  return Buffer.concat(out);
}

/** Separator key as comparable segments: path + final (kv key as a path integer, kvlong raw, node = path only). */
export function sepKey(s: Separator): Buffer[] {
  if (s.final.kind === 'node') return s.path;
  if (s.final.kind === 'kv3' || s.final.kind === 'kvlong') return [...s.path, s.final.key];
  return [...s.path, encPathInt(s.final.key)];
}

export function cmpSeg(a: Uint8Array, b: Uint8Array): number {
  const va = pathIntValue(a), vb = pathIntValue(b);
  if (va !== undefined && vb !== undefined) return va - vb;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}
export function cmpKey(a: Uint8Array[], b: Uint8Array[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { const c = cmpSeg(a[i], b[i]); if (c) return Math.sign(c); }
  return Math.sign(a.length - b.length);
}

interface LeafItem { start: number; end: number; path: Buffer[]; key?: Buffer[]; final?: Final; isValue: boolean; isData?: boolean }

/** Value items of a leaf stream with byte ranges and absolute keys (path + final component). */
export function leafItems(p: Uint8Array, used: number): LeafItem[] {
  const ends: number[] = [];
  const { chunks, error } = decodePayload(p.subarray(0, used), ends);
  if (error) throw new NativeWriteError(`leaf does not decode: ${error.message}`);
  const out: LeafItem[] = [];
  const path: Buffer[] = [];
  let prev = 0;
  for (let k = 0; k < chunks.length; k++) {
    const c = chunks[k];
    const s = prev;
    prev = ends[k];
    if (c.type === 'push') { path.push(Buffer.from(c.key)); continue; }
    if (c.type === 'pop') { path.pop(); if (out.length && out[out.length - 1].end === ends[k]) continue; continue; }
    let final: Final | undefined;
    let last: Buffer;
    let isData = false;
    if (c.type === 'kv') {
      let o = s;
      while (p[o] === 0x80 || p[o] === 0x88) o++;
      final = { kind: 'kv', key: c.key, wide: c.wide, raw: c.wide ? Buffer.from(p.subarray(o + 1, o + 3)) : undefined };
      last = encPathInt(c.key);
    }
    else if (c.type === 'segment') { final = { kind: 'kv', key: c.index, wide: c.wide || c.index > 255 }; last = encPathInt(c.index); }
    else if (c.type === 'kvlong') { final = { kind: 'kvlong', key: Buffer.from(c.key) }; last = Buffer.from(c.key); }
    else { isData = true; const v = pathIntValue(c.data); if (v === undefined) { out.push({ start: s, end: ends[k], path: path.slice(), isValue: false }); continue; } final = { kind: 'kv', key: v, wide: v > 127 }; last = Buffer.from(c.data); }
    out.push({ start: s, end: ends[k], path: path.slice(), key: [...path, last], final, isValue: true, isData });
  }
  return out;
}

export interface SplitResult { left: Buffer; right: Buffer; sep: Separator }

/**
 * True when `stream[from..to)` contains only push opcodes and 0x88 no-ops (no pops, values, or
 * intermediate 0x80 BeginH node-start markers, which cannot be dropped across a split boundary).
 */
function onlyPushesOrNoops(stream: Uint8Array, from: number, to: number): boolean {
  let i = from;
  while (i < to) {
    const c = stream[i];
    if (c === 0x88) i += 1;
    else if (c === 0x20) i += stream[i + 1] === 0xfe ? 10 : 2;
    else if (c === 0x28) i += 3;
    else if (c === 0x30) i += 4;
    else if (c === 0x38) i += 2 + stream[i + 1];
    else return false;
  }
  return i === to;
}

/** Logical value entries of a leaf stream (path, type, key/index/wide, data bytes) for split-preservation checks. */
function logicalValues(stream: Uint8Array): { path: string; type: string; key: string; data: string }[] {
  const { chunks, error } = decodePayload(stream);
  if (error) throw new NativeWriteError(`split stream does not decode: ${error.message}`);
  const stack: string[] = [];
  const out: { path: string; type: string; key: string; data: string }[] = [];
  for (const c of chunks) {
    if (c.type === 'push') stack.push(Buffer.from(c.key).toString('hex'));
    else if (c.type === 'pop') stack.pop();
    else {
      const key = c.type === 'kv' ? `${c.key}${c.wide ? 'w' : ''}` : c.type === 'segment' ? `s${c.index}${c.wide ? 'w' : ''}` : c.type === 'kvlong' ? Buffer.from(c.key).toString('hex') : '';
      out.push({ path: stack.join('.'), type: c.type, key, data: Buffer.from(c.data).toString('hex') });
    }
  }
  return out;
}

/**
 * Splits an oversized leaf stream at the value boundary nearest 3/4 of its length.
 * Standalone closing 0x40 pops between `prev` and `it` are kept on the left and consumed once (never replayed on the
 * right). `right` starts with path pushes for `it.path` followed by the resumed stream at `rightStart`:
 *  - when `it.path` is a new node (not `prev.path` or an ancestor of it), `rightStart = it.start` preserves a leading
 *    0x80 (BeginH) and emits a `{ kind: 'node', tag: 1 }` separator;
 *  - when `it.path` is the same as or an ancestor of `prev.path` (already open on the left), leading 0x80/0x88 no-ops
 *    at `it.start` are skipped so the right half does not start with a spurious BeginH, and `sep` uses `it.final`.
 * Every value's absolute path, key, bytes and order are verified preserved across the split.
 */
export function splitLeafStream(stream: Buffer, newChild: number): SplitResult {
  const items = leafItems(stream, stream.length);
  const target = Math.floor((stream.length * 3) / 4);
  let best: { leftEnd: number; rightStart: number; sameOrAncestor: boolean; item: LeafItem; prev: LeafItem; score: number } | undefined;
  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    const prev = items[i - 1];
    if (!it.isValue || !it.final) continue;
    // Consume standalone closing 0x40 pops (and any 0x80/0x88 no-ops preceding them) onto the left half once.
    let scan = prev.end;
    let leftEnd = prev.end;
    while (scan < it.start && (stream[scan] === 0x40 || stream[scan] === 0x80 || stream[scan] === 0x88)) {
      if (stream[scan] === 0x40) leftEnd = scan + 1;
      scan++;
    }
    if (!onlyPushesOrNoops(stream, leftEnd, it.start)) continue;
    const sameOrAncestor = prev.path.length >= it.path.length && it.path.every((s, j) => s.equals(prev.path[j]));
    // Resume the right half at `it.start` (never back at `prev.end`, which would replay standalone pops after pushing
    // `it.path`). For same-path/ancestor continuation, skip leading 0x80/0x88 no-ops so `right` does not start with BH.
    let rightStart = it.start;
    if (sameOrAncestor) {
      while (rightStart < stream.length && (stream[rightStart] === 0x80 || stream[rightStart] === 0x88)) rightStart++;
    }
    const prefix = Buffer.concat(it.path.map(pushBytes));
    const leftLen = leftEnd, rightLen = prefix.length + (stream.length - rightStart);
    if (leftLen > PAYLOAD_SIZE - 2 || rightLen > PAYLOAD_SIZE - 2) continue;
    const score = Math.abs(leftEnd - target);
    if (!best || score < best.score) best = { leftEnd, rightStart, sameOrAncestor, item: it, prev, score };
  }
  if (!best) throw new NativeWriteError('no admissible split point');
  const it = best.item;
  const prefix = Buffer.concat(it.path.map(pushBytes));
  const left = Buffer.from(stream.subarray(0, best.leftEnd));
  const right = Buffer.concat([prefix, stream.subarray(best.rightStart)]);
  // Fail closed if the split did not preserve every value's absolute path, type, key, bytes and order.
  const srcVals = logicalValues(stream);
  const splitVals = [...logicalValues(left), ...logicalValues(right)];
  if (srcVals.length !== splitVals.length || srcVals.some((v, idx) => {
    const o = splitVals[idx];
    return v.path !== o.path || v.type !== o.type || v.key !== o.key || v.data !== o.data;
  })) {
    throw new NativeWriteError('split boundary did not preserve logical values');
  }
  // FileMaker's 0x80 byte is BeginH (BH, node tag 1), the first slot of a new node. Whenever the right half
  // starts a new node with 0x80 after its leading path pushes (a new record or new index key node), its first
  // slot is BH, so the parent separator must be { path, final: { kind: 'node', tag: 1 } } (<= BH); using the
  // first field/rid key (> BH) fails FMDeveloperTool --checkConsistency ("GetSlot invalid slot").
  const startsWithBH = !best.sameOrAncestor && stream[best.rightStart] === 0x80;
  const sep: Separator = startsWithBH
    ? { path: it.path, final: { kind: 'node', tag: 1 }, child: newChild }
    : { path: it.path, final: it.final!, child: newChild };
  return { left, right, sep };
}

/** Splits an index page's separator list at the entry nearest 3/4 of its encoded size. */
export function splitIndexSeps(seps: Separator[]): [Separator[], Separator[]] {
  const total = encodeIndexPage(seps).length;
  let best = -1, score = Infinity;
  for (let i = 1; i < seps.length; i++) {
    const l = encodeIndexPage(seps.slice(0, i)).length, r = encodeIndexPage(seps.slice(i)).length;
    if (l > PAYLOAD_SIZE - 2 || r > PAYLOAD_SIZE - 2) continue;
    const s = Math.abs(l - (total * 3) / 4);
    if (s < score) { score = s; best = i; }
  }
  if (best < 0) throw new NativeWriteError('index page cannot be split');
  return [seps.slice(0, best), seps.slice(best)];
}

/** A growable working copy of the file: appended blocks go before the preserved tail. */
export class FileWork {
  buf: Buffer;
  blocks: number;
  dirty = new Set<number>();
  constructor(buf: Buffer) {
    this.buf = buf;
    this.blocks = blockCountOf(buf);
  }
  get tail(): Buffer { return this.buf.subarray((this.blocks + 1) * BLOCK_SIZE); }
  /** Appends an empty block (header zeroed) at the end of the block store; returns its number. */
  append(level: number): number {
    const tail = Buffer.from(this.tail);
    const id = this.blocks + 1;
    const nb = Buffer.alloc((id + 1) * BLOCK_SIZE + tail.length);
    this.buf.copy(nb, 0, 0, (this.blocks + 1) * BLOCK_SIZE);
    tail.copy(nb, (id + 1) * BLOCK_SIZE);
    this.buf = nb;
    this.blocks = id;
    this.buf.writeUInt16BE(level, id * BLOCK_SIZE + 12);
    this.buf.writeUInt16BE(PAYLOAD_SIZE, id * BLOCK_SIZE + 14);
    // root 'next' carries the highest block number (observed)
    this.buf.writeUInt32BE(id, BLOCK_SIZE + 8);
    this.dirty.add(1);
    this.dirty.add(id);
    return id;
  }
  setPayload(id: number, bytes: Buffer): void {
    if (bytes.length > PAYLOAD_SIZE - 2) throw new NativeWriteError(`block ${id} payload too large`);
    const p = payload(this.buf, id);
    p.fill(0);
    bytes.copy(p);
    if (usedLength(p) !== bytes.length) throw new NativeWriteError(`block ${id} payload does not re-decode to its length`);
    this.buf.writeUInt16BE(PAYLOAD_SIZE - bytes.length, id * BLOCK_SIZE + 14);
    this.dirty.add(id);
  }
  link(id: number, prev: number, next: number): void {
    this.buf.writeUInt32BE(prev, id * BLOCK_SIZE + 4);
    if (id !== 1) this.buf.writeUInt32BE(next, id * BLOCK_SIZE + 8);
    this.dirty.add(id);
  }
  setPrev(id: number, prev: number): void { this.buf.writeUInt32BE(prev, id * BLOCK_SIZE + 4); this.dirty.add(id); }
  setNext(id: number, next: number): void { if (id === 1) throw new NativeWriteError('root next is the block count'); this.buf.writeUInt32BE(next, id * BLOCK_SIZE + 8); this.dirty.add(id); }
  level(id: number): number { return readHeader(this.buf, id).level; }
  /** Truncates the final block (after it has been unlinked or relocated into a freed slot), preserving the tail. */
  truncateLast(): number {
    if (this.blocks <= 2) throw new NativeWriteError('cannot truncate file below 2 blocks');
    const removed = this.blocks;
    const tail = Buffer.from(this.tail);
    const nextBlocks = removed - 1;
    const nb = Buffer.alloc((nextBlocks + 1) * BLOCK_SIZE + tail.length);
    this.buf.copy(nb, 0, 0, (nextBlocks + 1) * BLOCK_SIZE);
    tail.copy(nb, (nextBlocks + 1) * BLOCK_SIZE);
    this.buf = nb;
    this.blocks = nextBlocks;
    this.buf.writeUInt32BE(nextBlocks, BLOCK_SIZE + 8);
    this.dirty.delete(removed);
    this.dirty.add(1);
    return removed;
  }
}

/** Path of index pages from the root to the page holding `leaf`'s pointer: [[pageId, sepIndex], ...]. */
export function findParents(w: FileWork, leaf: number): { page: number; index: number }[] {
  const walk = (page: number): { page: number; index: number }[] | undefined => {
    const seps = decodeIndexPage(payload(w.buf, page));
    for (let i = 0; i < seps.length; i++) {
      if (seps[i].child === leaf) return [{ page, index: i }];
      if (w.level(seps[i].child) > 0) {
        const r = walk(seps[i].child);
        if (r) return [{ page, index: i }, ...r];
      }
    }
    return undefined;
  };
  const r = walk(1);
  if (!r) throw new NativeWriteError(`no index page points at block ${leaf}`);
  return r;
}

/**
 * Installs an oversized leaf stream: split, append the right half, link siblings, add the separator to the parent,
 * splitting index pages upward and growing the root (block 1 stays the root) as needed.
 */
export function installSplitLeaf(w: FileWork, leaf: number, stream: Buffer): { newBlocks: number[]; notes: string[] } {
  const notes: string[] = [];
  const newBlocks: number[] = [];
  const parents = findParents(w, leaf);
  const right = w.append(0);
  newBlocks.push(right);
  const s = splitLeafStream(stream, right);
  w.setPayload(leaf, s.left);
  w.setPayload(right, s.right);
  const oldNext = readHeader(w.buf, leaf).next;
  w.setNext(leaf, right);
  w.link(right, leaf, oldNext);
  if (oldNext) w.setPrev(oldNext, right);
  notes.push(`leaf ${leaf} split; right half ${right}`);
  insertSeparator(w, parents, s.sep, notes, newBlocks);
  return { newBlocks, notes };
}

function insertSeparator(w: FileWork, parents: { page: number; index: number }[], sep: Separator, notes: string[], newBlocks: number[]): void {
  const { page, index } = parents[parents.length - 1];
  const seps = decodeIndexPage(payload(w.buf, page));
  seps.splice(index + 1, 0, sep);
  const enc = encodeIndexPage(seps);
  if (enc.length <= PAYLOAD_SIZE - 2) { w.setPayload(page, enc); notes.push(`separator added to index page ${page}`); return; }
  const level = w.level(page);
  const [a, b] = splitIndexSeps(seps);
  if (page === 1) {
    // root growth: content moves to two new pages at the old level; block 1 becomes the new top
    const pa = w.append(level), pb = w.append(level);
    newBlocks.push(pa, pb);
    w.setPayload(pa, encodeIndexPage(a));
    w.setPayload(pb, encodeIndexPage(b));
    w.link(pa, 0, pb);
    w.link(pb, pa, 0);
    const top: Separator[] = [
      { path: [], final: { kind: 'node', tag: 1 }, child: pa },
      { ...b[0], child: pb },
    ];
    w.buf.writeUInt16BE(level + 1, BLOCK_SIZE + 12);
    w.setPayload(1, encodeIndexPage(top));
    notes.push(`root grew to level ${level + 1}: pages ${pa}, ${pb}`);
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
  notes.push(`index page ${page} split; new page ${nb}`);
  insertSeparator(w, parents.slice(0, -1), { ...b[0], child: nb }, notes, newBlocks);
}

export interface BlockEditSpec { block: number; from: number; to: number; bytes: Buffer }

/**
 * Applies byte edits per leaf. A leaf whose new stream no longer fits is split (W7) when allowSplit is set;
 * otherwise the overflow is refused. Returns the (possibly longer) file buffer and every rewritten block.
 */
export function applyEdits(file: Buffer, edits: BlockEditSpec[], allowSplit: boolean): { file: Buffer; dirty: number[]; newBlocks: number[]; notes: string[] } {
  const w = new FileWork(file);
  const notes: string[] = [];
  const newBlocks: number[] = [];
  const blocks = [...new Set(edits.map((e) => e.block))];
  for (const b of blocks) {
    const es = edits.filter((e) => e.block === b).sort((x, y) => y.from - x.from || y.to - x.to);
    for (let i = 1; i < es.length; i++) if (es[i].to > es[i - 1].from) throw new NativeWriteError(`overlapping edits in block ${b}`);
    const p = payload(w.buf, b);
    const used = usedLength(p);
    let stream = Buffer.from(p.subarray(0, used));
    for (const e of es) {
      if (e.from < 0 || e.to < e.from || e.to > used) throw new NativeWriteError('edit outside the chunk stream');
      stream = Buffer.concat([stream.subarray(0, e.from), e.bytes, stream.subarray(e.to)]);
    }
    if (stream.length <= PAYLOAD_SIZE - 2) { w.setPayload(b, stream); continue; }
    if (!allowSplit) throw new NativeWriteError(`block ${b} would overflow (${stream.length} bytes): leaf split not enabled`);
    if (w.level(b) !== 0) throw new NativeWriteError('only leaf edits are applied here');
    const r = installSplitLeaf(w, b, stream);
    newBlocks.push(...r.newBlocks);
    notes.push(...r.notes);
  }
  for (const b of blocks) w.dirty.add(b);
  return { file: w.buf, dirty: [...w.dirty].sort((a, b) => a - b), newBlocks, notes };
}
