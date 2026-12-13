// Value-index maintenance for the P5 research writer (W4). Contract: docs/format-write-contract.md §5a, §6.
// WRITE GATE CLOSED: used only by research candidates.
//
// Layout (observed, Charts and Flicks; FileMaker-rebuilt indexes are semantically identical, P5d calibration):
//   [table].1.[field]       kv 16 = u64 indexed-entry count, u64 distinct-key count (value index); kv 17 = same for words
//   [table].1.[field].0.[K] value-index key node K; its record ids are, in rid order:
//                           data chunk = one rid as a path integer (opcodes 0x00 / 0x08 / 0x10), or
//                           kv(base) = big-endian 32-bit words, bit n (LSB 0) = rid base + 32*word + n (wide key when base >= 128)
//   FileMaker writes a 0x80 byte before the first entry after the key push (preserved, never removed).
// Keys (observed rules, every sampled pair fits): number = 80 [integer digit count] [digits+1 as nibbles, 0-padded];
// text = 01 + one 16-bit weight per character (English collation, case- and accent-folded, table below).
// Update path (static-RE): HostTableCommit::UpdateIndexModify -> DBIndexSet::IndexUpdate -> DBIndexTree::IndexUpdate
// -> IndexAddOrRemove: remove the old key's rid, add the new key's rid.

import { decodePayload } from '../../vendor/fmp12-reader/src/chunks.ts';
import { NativeWriteError, payload } from './blocks.ts';
import { leafChain } from './btree.ts';

/** English value-index weights observed in Charts and Flicks (1,814 fitting keys, no conflicts). Lowercase / folded. */
export const TEXT_WEIGHTS: Record<string, number> = {
  ' ': 0x020a, '_': 0x021d, '-': 0x0223, ':': 0x0247, '.': 0x0281, "'": 0x02ee, '(': 0x02ff, ')': 0x0300, '/': 0x035c, '&': 0x035f,
  '=': 0x0555, '|': 0x0558, '0': 0x1205, '1': 0x1206, '2': 0x1207, '3': 0x1208, '4': 0x1209, '5': 0x120a, '6': 0x120b, '7': 0x120c,
  '8': 0x120d, '9': 0x120e, a: 0x120f, b: 0x1225, c: 0x123d, d: 0x1250, e: 0x126b, f: 0x12a3, g: 0x12b0, h: 0x12d3, i: 0x12ec,
  j: 0x1305, k: 0x131e, l: 0x1330, m: 0x135f, n: 0x136d, o: 0x138e, p: 0x13b3, q: 0x13c8, r: 0x13da, s: 0x1410, t: 0x1433,
  u: 0x1453, v: 0x147b, w: 0x148d, x: 0x1497, y: 0x149c, z: 0x14ad,
  'ä': 0x120f, 'á': 0x120f, 'ã': 0x120f, 'å': 0x120f, 'ç': 0x123d, 'è': 0x126b, 'é': 0x126b, 'ê': 0x126b, 'í': 0x12ec,
  'ö': 0x138e, 'ó': 0x138e, 'ø': 0x138e, 'ü': 0x1453,
};
/** Longest key the observed rule is known to cover (characters). */
export const MAX_TEXT_KEY_CHARS = 50;

export function valueIndexKey(type: 'text' | 'number', text: string): Buffer {
  if (type === 'number') return numberKey(text);
  const chars = [...text.toLowerCase()];
  if (!chars.length || chars.length > MAX_TEXT_KEY_CHARS) throw new NativeWriteError('text key length outside the observed rule');
  const out = Buffer.alloc(1 + chars.length * 2);
  out[0] = 0x01;
  chars.forEach((c, i) => {
    const w = TEXT_WEIGHTS[c];
    if (w === undefined) throw new NativeWriteError(`character ${JSON.stringify(c)} has no observed index weight`);
    out.writeUInt16BE(w, 1 + i * 2);
  });
  return out;
}

/** Key of an empty (absent) value: observed `01` in every value index of the FMS 21 fixtures (text, number, date, time, timestamp). */
export const EMPTY_KEY = Buffer.of(0x01);

/**
 * Number keys (observed, P5g: NativeCore-fms 10 numeric samples incl. -100.25, -42.75, -.000001, -8, .1, 0, 1.0E+14):
 *   positive: 80, integer-digit count, then (digit+1) nibbles, zero-padded;
 *   zero: 80 00;
 *   negative: 7f, ~count, then the complement of ((digit+1) nibbles + a 0 terminator nibble, zero-padded).
 * Integer leading zeros and fraction trailing zeros are not significant (stripped).
 */
export function numberKey(text: string): Buffer {
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) throw new NativeWriteError(`number "${text}" outside the observed index-key rule`);
  const neg = m[1] === '-';
  const ip = m[2].replace(/^0+/, '');
  const fp = (m[3] ?? '').replace(/0+$/, '');
  const digits = ip + fp;
  const count = ip.length;
  if (/^0*$/.test(digits)) return Buffer.of(0x80, 0x00);
  if (count > 0x7e) throw new NativeWriteError('number too large for the observed key rule');
  const nib = [...digits].map((d) => +d + 1);
  if (neg) nib.push(0);
  if (nib.length % 2) nib.push(0);
  const body: number[] = [];
  for (let i = 0; i < nib.length; i += 2) body.push((nib[i] << 4) | nib[i + 1]);
  if (!neg) return Buffer.from([0x80, count, ...body]);
  return Buffer.from([0x7f, ~count & 0xff, ...body.map((b) => ~b & 0xff)]);
}

/** Stored date text as FMS 21 wrote it in these fixtures (YYYY-MM-DD). Key: 3 bytes ((year + 8192) << 10 | month << 6 | day), then the 0-seconds number key (observed, 7 dates). */
function dateBytes(y: number, mo: number, d: number): Buffer {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1 || y > 4000) throw new NativeWriteError('date out of range');
  const v = ((y + 8192) << 10) | (mo << 6) | d;
  return Buffer.of((v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
}
function secondsOf(h: number, mi: number, s: string): string {
  const [si, sf] = s.split('.');
  const total = h * 3600 + mi * 60 + Number(si);
  return sf ? `${total}.${sf}` : String(total);
}
const TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?$/;
/** Key for a stored date / time / timestamp value (observed forms: "1980-03-01", "6:31:00", "2026-12-11 2:00 PM", "1999-12-31 11:59:59.123 PM"). */
export function temporalKey(type: 'date' | 'time' | 'timestamp', text: string): Buffer {
  if (type === 'date') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!m) throw new NativeWriteError(`date "${text}" is not in the observed stored form YYYY-MM-DD`);
    return Buffer.concat([dateBytes(+m[1], +m[2], +m[3]), numberKey('0')]);
  }
  if (type === 'time') {
    const m = TIME_RE.exec(text);
    if (!m) throw new NativeWriteError(`time "${text}" is not in the observed stored form H:MM:SS`);
    return Buffer.concat([Buffer.of(0x80, 0x00, 0x00), numberKey(secondsOf(+m[1], +m[2], m[3] ?? '0'))]);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))? (AM|PM)$/.exec(text);
  if (!m) throw new NativeWriteError(`timestamp "${text}" is not in the observed stored form YYYY-MM-DD h:mm[:ss] AM|PM`);
  let h = +m[4];
  if (h < 1 || h > 12) throw new NativeWriteError('timestamp hour out of range');
  if (m[7] === 'AM' && h === 12) h = 0;
  if (m[7] === 'PM' && h !== 12) h += 12;
  return Buffer.concat([dateBytes(+m[1], +m[2], +m[3]), numberKey(secondsOf(h, +m[5], m[6] ?? '0'))]);
}

export type IndexedType = 'text' | 'number' | 'date' | 'time' | 'timestamp';
/** Value-index key of a stored value; empty or absent -> EMPTY_KEY. */
export function indexKeyOf(type: IndexedType, text: string | null | undefined): Buffer {
  if (text === null || text === undefined || text === '') return EMPTY_KEY;
  if (type === 'text') return valueIndexKey('text', text);
  if (type === 'number') return numberKey(text);
  return temporalKey(type, text);
}

/**
 * Word-index keys of a text value (observed, NativeCore-fms word indexes): words are separated by spaces and by
 * & , # ( ) / : ; an apostrophe between letters and a hyphen between digits join (o'brien, "dcd6-4817-881e");
 * a hyphen next to a letter and a period at a word end separate. Anything else (other punctuation, a period or
 * apostrophe elsewhere, underscore, characters without an observed weight) is refused. Repeated words are refused
 * (de-duplication within a record is not observed).
 */
export function wordKeys(text: string | null | undefined): Buffer[] {
  if (!text) return [];
  const terminalDecimal = / (-?)([0-9]+\.[0-9]+)$/.exec(text);
  const scanText = terminalDecimal ? text.slice(0, terminalDecimal.index) : text;
  const chars = [...scanText];
  const isL = (c?: string) => !!c && /[\p{L}]/u.test(c);
  const isD = (c?: string) => !!c && /[0-9]/.test(c);
  const words: string[] = [];
  let cur = '';
  const flush = () => { if (cur) { words.push(cur); cur = ''; } };
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i], prev = chars[i - 1], next = chars[i + 1];
    if (isL(c) || isD(c)) { cur += c; continue; }
    if (c === "'" ) { if (isL(prev) && isL(next)) { cur += c; continue; } throw new NativeWriteError('apostrophe outside a word is not in the observed word rule'); }
    if (c === '-') {
      if (isD(prev) && isD(next)) { cur += c; continue; }
      if ((isL(prev) || isD(prev)) && (isL(next) || isD(next)) && (isL(prev) || isL(next))) { flush(); continue; }
      throw new NativeWriteError('hyphen context not in the observed word rule');
    }
    if (c === '.') { if (!next || next === ' ') { flush(); continue; } throw new NativeWriteError('period inside a word is not in the observed word rule'); }
    if (' &,#()/:'.includes(c)) { flush(); continue; }
    throw new NativeWriteError(`character ${JSON.stringify(c)} is not in the observed word rule`);
  }
  flush();
  if (terminalDecimal) words.push(terminalDecimal[2]);
  const keys = words.map((w) => valueIndexKey('text', w));
  const seen = new Set(keys.map((k) => k.toString('hex')));
  if (seen.size !== keys.length) throw new NativeWriteError('repeated word in one value (de-duplication not observed)');
  return keys;
}

const pathInt = (n: number): Buffer =>
  n < 0x80 ? Buffer.of(n) : n < 0x4080 ? Buffer.of(0x80 | ((n - 0x80) >> 8), (n - 0x80) & 0xff) : Buffer.of(0xc0 | ((n - 0x4080) >> 16), ((n - 0x4080) >> 8) & 0xff, (n - 0x4080) & 0xff);
const ridOf = (d: Uint8Array): number => (d.length === 1 ? d[0] : d.length === 2 ? 0x80 + ((d[0] & 0x3f) << 8) + d[1] : 0x4080 + ((d[0] & 0x1f) << 16) + (d[1] << 8) + d[2]);
const cmpBytes = (a: Uint8Array, b: Uint8Array): number => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};

/** Push of a key node: 0x20 / 0x28 / 0x30 for 1- / 2- / 3-byte keys, else 0x38 len (observed FMS 21 index leaves). */
export function pushKey(key: Buffer): Buffer {
  if (key.length >= 1 && key.length <= 3) return Buffer.concat([Buffer.of(0x20 + 8 * (key.length - 1)), key]);
  if (key.length > 255) throw new NativeWriteError('key too long');
  return Buffer.concat([Buffer.of(0x38, key.length), key]);
}

/** One rid as a data chunk: opcode 0x00 / 0x08 / 0x10 for a 1/2/3-byte path integer (observed). */
export function ridChunk(rid: number, pop = false): Buffer {
  if (rid < 1 || rid >= 0x4080 + (1 << 21)) throw new NativeWriteError(`rid ${rid} out of range`);
  const p = pathInt(rid);
  const op = p.length === 1 ? 0x00 : p.length === 2 ? 0x08 : 0x10;
  return Buffer.concat([Buffer.of(pop ? op | 0xc0 : op), p]);
}

/** Bitmap words at `base` as kv: one-byte key below 128, wide (two-byte path integer) key otherwise (observed). */
export function wordsChunk(base: number, words: Buffer, pop = false): Buffer {
  const n = words.length;
  const fixed: Record<number, number> = { 4: 0x03, 6: 0x04, 8: 0x05 };
  let head: Buffer;
  if (base < 0x80) head = fixed[n] ? Buffer.of(fixed[n], base) : Buffer.of(0x06, base, n);
  else if (base < 0x4080) {
    const k = pathInt(base);
    const wide: Record<number, number> = { 4: 0x0b, 6: 0x0c, 8: 0x0d };
    head = wide[n] ? Buffer.concat([Buffer.of(wide[n]), k]) : Buffer.concat([Buffer.of(0x0e), k, Buffer.of(n)]);
  } else throw new NativeWriteError('bitmap base above 16511 not established');
  if (pop) head[0] |= 0xc0;
  return Buffer.concat([head, words]);
}

interface Item { type: string; start: number; op: number; end: number; depth: number; key?: Buffer; data?: Buffer; kvKey?: number; pops: boolean }

/** Decoded stream of one leaf with byte offsets: start = opcode byte (after no-ops), end = after data (and combined pop). */
export function streamItems(p: Uint8Array): Item[] { return items(p); }
export type { Item as StreamItem };
function items(p: Uint8Array): Item[] {
  const ends: number[] = [];
  const { chunks, error } = decodePayload(p, ends);
  if (error) throw new NativeWriteError(`payload does not decode: ${error.message}`);
  const out: Item[] = [];
  let prev = 0, depth = 0;
  chunks.forEach((c, k) => {
    let s = prev;
    prev = ends[k];
    if (c.type === 'pop' && out.length && out[out.length - 1].end === ends[k] && out[out.length - 1].type !== 'pop') {
      // combined pop: belongs to the previous item's opcode
      out[out.length - 1].pops = true;
      depth--;
      out.push({ type: 'pop', start: ends[k], op: -1, end: ends[k], depth, pops: false });
      return;
    }
    while (s < ends[k] && (p[s] === 0x80 || p[s] === 0x88)) s++;
    if (c.type === 'push') { out.push({ type: 'push', start: s, op: p[s], end: ends[k], depth, key: Buffer.from(c.key), pops: false }); depth++; return; }
    if (c.type === 'pop') { depth--; out.push({ type: 'pop', start: s, op: p[s], end: ends[k], depth, pops: false }); return; }
    const data = Buffer.from((c as { data: Uint8Array }).data);
    out.push({ type: c.type, start: s, op: p[s], end: ends[k], depth, data, kvKey: c.type === 'kv' ? c.key : c.type === 'segment' ? c.index : undefined, pops: false });
  });
  return out;
}

export interface BlockEdit { block: number; from: number; to: number; bytes: Buffer }
export interface IndexPlan { edits: BlockEdit[]; keyCountDelta: number; oldKey: string; newKey: string; notes: string[] }

/** Locate a value-index key node [t,1,f,0,K]: leaf, item index of its push, and of its closing pop. */
function findNode(file: Buffer, prefix: Buffer[], key: Buffer) {
  for (const id of leafChain(file)) {
    const its = items(payload(file, id));
    const stack: Buffer[] = [];
    for (let i = 0; i < its.length; i++) {
      const it = its[i];
      if (it.type === 'push') {
        if (stack.length === prefix.length && stack.every((s, j) => s.equals(prefix[j])) && it.key!.equals(key)) {
          let j = i + 1;
          while (j < its.length && !(its[j].type === 'pop' && its[j].depth === it.depth)) {
            if (its[j].type === 'push') throw new NativeWriteError('index key node has children (not established)');
            j++;
          }
          if (j >= its.length) throw new NativeWriteError('index key node continues into the next leaf (not established)');
          return { block: id, its, push: i, pop: j };
        }
        stack.push(it.key!);
      } else if (it.type === 'pop') stack.pop();
    }
  }
  return undefined;
}

/** Sibling key nodes under prefix in one leaf: [key, pushIndex] in stream order. */
function siblings(its: Item[], prefix: Buffer[]) {
  const out: { key: Buffer; push: number }[] = [];
  const stack: Buffer[] = [];
  for (let i = 0; i < its.length; i++) {
    const it = its[i];
    if (it.type === 'push') {
      if (stack.length === prefix.length && stack.every((s, j) => s.equals(prefix[j]))) out.push({ key: it.key!, push: i });
      stack.push(it.key!);
    } else if (it.type === 'pop') stack.pop();
  }
  return out;
}

function entriesOf(its: Item[], push: number, pop: number) {
  return its.slice(push + 1, pop).filter((x) => x.type === 'data' || x.type === 'kv' || x.type === 'segment');
}

/**
 * Plans the value-index change for one record field update: rid leaves oldKey, joins newKey.
 * Refuses shapes outside the established profile (node spanning leaves, insert at a leaf boundary, segments).
 */
export function planValueIndexUpdate(file: Buffer, tableId: number, fieldId: number, rid: number, oldKey: Buffer | null, newKey: Buffer | null, kind: 0 | 1 = 0): IndexPlan {
  const prefix = [pathInt(tableId), Buffer.of(1), pathInt(fieldId), Buffer.of(kind)];
  const counterKey = 16 + kind;
  const edits: BlockEdit[] = [];
  const notes: string[] = [];
  let keyCountDelta = 0;
  let entryDelta = 0;
  if (!oldKey && !newKey) throw new NativeWriteError('nothing to change');
  if (oldKey && newKey && oldKey.equals(newKey)) return { edits, keyCountDelta, oldKey: oldKey.toString('hex'), newKey: newKey.toString('hex'), notes: ['same key'] };
  if (!oldKey) { entryDelta = 1; notes.push('insert: no old key'); }
  if (!newKey) { entryDelta = -1; notes.push('delete: no new key'); }
  if (oldKey) {

  // Remove rid from the old key.
  const o = findNode(file, prefix, oldKey);
  if (!o) throw new NativeWriteError('old value has no index node (index inconsistent with data)');
  const p0 = payload(file, o.block);
  const oe = entriesOf(o.its, o.push, o.pop);
  if (oe.some((e) => e.type === 'segment')) throw new NativeWriteError('segment bitmaps not established');
  const holder = oe.find((e) => (e.type === 'data' ? ridOf(e.data!) === rid : rid >= e.kvKey! && rid < e.kvKey! + e.data!.length * 8));
  if (!holder) throw new NativeWriteError('rid not listed under the old key');
  let total = 0;
  for (const e of oe) total += e.type === 'data' ? 1 : [...e.data!].reduce((n, b) => n + popcount(b), 0);
  {
    const sib = siblings(o.its, prefix);
    if (total === 1 && sib.length === 1) throw new NativeWriteError('old key node is the only key node in its leaf (empty-subtree shape not established)');
    // Removing a leaf-first key when another sibling remains in the leaf only raises the leaf's first key, so the
    // parent separator (<= old_first < new_first) stays valid without modifying the parent (observed d02 block 4).
  }
  if (total === 1) {
    // Last record for this key: drop the whole node (push .. pop). The pop is either standalone or combined.
    const last = o.its[o.pop];
    const end = last.op === -1 ? o.its[o.pop - 1].end : last.end;
    edits.push({ block: o.block, from: o.its[o.push].start, to: end, bytes: Buffer.alloc(0) });
    keyCountDelta -= 1;
    notes.push('old key node removed (last record)');
  } else if (holder.type === 'data') {
    edits.push({ block: o.block, from: holder.start, to: holder.end, bytes: holder.pops ? Buffer.of(0x40) : Buffer.alloc(0) });
    notes.push('old key: single-rid chunk removed');
  } else {
    const words = Buffer.from(holder.data!);
    const bit = rid - holder.kvKey!;
    const w = Math.floor(bit / 32);
    words.writeUInt32BE((words.readUInt32BE(w * 4) & ~(1 << (bit % 32))) >>> 0, w * 4);
    const left: number[] = [];
    for (let i = 0; i < words.length * 8; i++) if ((words.readUInt32BE(Math.floor(i / 32) * 4) >>> (i % 32)) & 1) left.push(holder.kvKey! + i);
    if (!left.length) edits.push({ block: o.block, from: holder.start, to: holder.end, bytes: holder.pops ? Buffer.of(0x40) : Buffer.alloc(0) });
    else if (left.length === 1) {
      // FMS 21 (observed d07, d11): a bitmap left holding one rid is rewritten as a single-rid data chunk.
      edits.push({ block: o.block, from: holder.start, to: holder.end, bytes: ridChunk(left[0], holder.pops) });
      notes.push('old key: bitmap reduced to one rid -> single-rid chunk');
    } else edits.push({ block: o.block, from: holder.end - words.length, to: holder.end, bytes: words });
    notes.push('old key: bitmap bit cleared');
  }
  }

  // Add rid to the new key.
  if (newKey) {
  const n = findNode(file, prefix, newKey);
  if (n) {
    const ne = entriesOf(n.its, n.push, n.pop);
    if (ne.some((e) => e.type === 'segment')) throw new NativeWriteError('segment bitmaps not established');
    const group = Math.floor(rid / 32) * 32;
    const word = ne.find((e) => e.type !== 'data' && rid >= e.kvKey! && rid < e.kvKey! + e.data!.length * 8);
    const single = ne.find((e) => e.type === 'data' && Math.floor(ridOf(e.data!) / 32) * 32 === group);
    if (word) {
      const words = Buffer.from(word.data!);
      const bit = rid - word.kvKey!;
      const w = Math.floor(bit / 32);
      words.writeUInt32BE((words.readUInt32BE(w * 4) | (1 << (bit % 32))) >>> 0, w * 4);
      edits.push({ block: n.block, from: word.end - words.length, to: word.end, bytes: words });
      notes.push('new key: bit set in existing bitmap word');
    } else if (single) {
      const s = ridOf(single.data!);
      const words = Buffer.alloc(4);
      words.writeUInt32BE(((1 << (s - group)) | (1 << (rid - group))) >>> 0, 0);
      edits.push({ block: n.block, from: single.start, to: single.end, bytes: wordsChunk(group, words, single.pops) });
      notes.push('new key: single rid converted to a bitmap word');
    } else {
      // insert a single-rid chunk in rid order
      const after = ne.find((e) => (e.type === 'data' ? ridOf(e.data!) : e.kvKey!) > rid);
      if (after) edits.push({ block: n.block, from: after.start, to: after.start, bytes: ridChunk(rid) });
      else {
        const last = ne[ne.length - 1];
        if (last.pops) {
          edits.push({ block: n.block, from: last.start, to: last.start + 1, bytes: Buffer.of(last.op & 0x3f) });
          edits.push({ block: n.block, from: last.end, to: last.end, bytes: ridChunk(rid, true) });
        } else edits.push({ block: n.block, from: last.end, to: last.end, bytes: ridChunk(rid) });
      }
      notes.push('new key: single rid added');
    }
  } else {
    // Create the node before the next greater sibling key node; when that node starts its leaf (separator change
    // not established) or no greater node exists, append after the greatest smaller node instead (inside its leaf).
    const node = Buffer.concat([pushKey(newKey), Buffer.of(0x80), ridChunk(rid), Buffer.of(0x40)]);
    type Pos = { block: number; its: Item[]; sib: { key: Buffer; push: number }; first: boolean };
    let greater: Pos | undefined, smaller: Pos | undefined;
    for (const id of leafChain(file)) {
      const its = items(payload(file, id));
      const firstValue = its.findIndex((x) => x.type === 'data' || x.type === 'kv' || x.type === 'segment' || x.type === 'kvlong');
      for (const sb of siblings(its, prefix)) {
        const c = cmpBytes(sb.key, newKey);
        // a node "starts its leaf" when no value item precedes its first entry in this leaf
        const first = firstValue < 0 || firstValue > sb.push;
        if (c > 0 && !greater) greater = { block: id, its, sib: sb, first };
        if (c < 0) smaller = { block: id, its, sib: sb, first };
      }
      if (greater) break;
    }
    if (greater && !greater.first) {
      const at = greater.its[greater.sib.push].start;
      edits.push({ block: greater.block, from: at, to: at, bytes: node });
      notes.push('new key node created before the next greater key');
    } else if (smaller) {
      const its = smaller.its;
      let j = smaller.sib.push + 1;
      const depth = its[smaller.sib.push].depth;
      while (j < its.length && !(its[j].type === 'pop' && its[j].depth === depth)) j++;
      if (j >= its.length) throw new NativeWriteError('previous key node continues into the next leaf (not established)');
      const end = its[j].op === -1 ? its[j - 1].end : its[j].end;
      edits.push({ block: smaller.block, from: end, to: end, bytes: node });
      notes.push('new key node appended after the greatest smaller key');
    } else if (greater) {
      throw new NativeWriteError('new key would become the first key node of a leaf with no smaller key before it (separator change not established)');
    } else {
      // Empty index (observed d01, d09, p01): no [t,1,f,kind] subtree exists yet; verify counter kv (16+kind) is 0/0
      // and insert the new kind subtree right before kv 16 (so .00 precedes .01 and both precede kv 16/17).
      let inserted = false;
      for (const id of leafChain(file)) {
        const its = items(payload(file, id));
        const stack: Buffer[] = [];
        let kv16: Item | undefined;
        let ctr: Item | undefined;
        for (const it of its) {
          if (it.type === 'push') stack.push(it.key!);
          else if (it.type === 'pop') stack.pop();
          else if (it.type === 'kv' && stack.length === 3 && stack.every((s, j) => s.equals(prefix[j]))) {
            if (it.kvKey === 16) kv16 = it;
            if (it.kvKey === counterKey) ctr = it;
          }
        }
        if (ctr) {
          if (ctr.data!.length !== 16 || ctr.data!.readBigUInt64BE(0) !== 0n || ctr.data!.readBigUInt64BE(8) !== 0n) {
            throw new NativeWriteError('index has no key nodes but non-zero counter (inconsistent index)');
          }
          const anchor = kv16 ?? ctr;
          const subtree = Buffer.concat([Buffer.of(0x20, kind, 0x80), node, Buffer.of(0x40)]);
          edits.push({ block: id, from: anchor.start, to: anchor.start, bytes: subtree });
          notes.push('empty index subtree created before kv 16');
          inserted = true;
          break;
        }
      }
      if (!inserted) throw new NativeWriteError('index has no key nodes and no counter kv (empty-index shape not established)');
    }
    keyCountDelta += 1;
    notes.push('new key node created');
  }
  }

  // Counters at [t,1,f] kv 16: u64 indexed entries, u64 distinct keys.
  if (keyCountDelta || entryDelta) {
    let done = false;
    for (const id of leafChain(file)) {
      const its = items(payload(file, id));
      const stack: Buffer[] = [];
      for (const it of its) {
        if (it.type === 'push') stack.push(it.key!);
        else if (it.type === 'pop') stack.pop();
        else if (it.type === 'kv' && it.kvKey === counterKey && stack.length === 3 && stack.every((s, j) => s.equals(prefix[j]))) {
          if (it.data!.length !== 16) throw new NativeWriteError(`index counter kv ${counterKey} has an unexpected size`);
          const d = Buffer.from(it.data!);
          const keys = d.readBigUInt64BE(8) + BigInt(keyCountDelta);
          if (keys < 0n) throw new NativeWriteError('negative key count');
          d.writeBigUInt64BE(keys, 8);
          d.writeBigUInt64BE(d.readBigUInt64BE(0) + BigInt(entryDelta), 0);
          edits.push({ block: id, from: it.end - 16, to: it.end, bytes: d });
          done = true;
        }
      }
      if (done) break;
    }
    if (!done) throw new NativeWriteError(`index counter kv ${counterKey} not found`);
  }
  return { edits, keyCountDelta, oldKey: oldKey ? oldKey.toString('hex') : '', newKey: newKey ? newKey.toString('hex') : '', notes };
}

function popcount(b: number): number {
  let n = 0;
  for (; b; b &= b - 1) n++;
  return n;
}

/** True when [t,1,f,1] (word index) has any node in the file. */
export function hasWordIndex(file: Buffer, tableId: number, fieldId: number): boolean {
  const prefix = [pathInt(tableId), Buffer.of(1), pathInt(fieldId), Buffer.of(1)];
  for (const id of leafChain(file)) if (siblings(items(payload(file, id)), prefix).length) return true;
  return false;
}

/** Which indexes exist for a field: a value index ([t,1,f] kv 16) and/or a word index (kv 17). Lazily created indexes count. */
export function indexKinds(file: Buffer, tableId: number, fieldId: number): { value: boolean; word: boolean } {
  const prefix = [pathInt(tableId), Buffer.of(1), pathInt(fieldId)];
  const r = { value: false, word: false };
  for (const id of leafChain(file)) {
    const stack: Buffer[] = [];
    for (const it of items(payload(file, id))) {
      if (it.type === 'push') stack.push(it.key!);
      else if (it.type === 'pop') stack.pop();
      else if (it.type === 'kv' && stack.length === 3 && stack.every((s, j) => s.equals(prefix[j]))) {
        if (it.kvKey === 16) r.value = true;
        if (it.kvKey === 17) r.word = true;
      }
    }
  }
  return r;
}

export interface KeyChange { fieldId: number; kind: 0 | 1; oldKey: Buffer | null; newKey: Buffer | null }

/**
 * Index key changes for one field of one record. `before`/`after` are stored texts; `undefined` means the record
 * does not exist on that side (insert / delete), `null` or '' an empty value.
 */
export function keyChanges(kinds: { value: boolean; word: boolean }, type: IndexedType, fieldId: number, before: string | null | undefined, after: string | null | undefined): KeyChange[] {
  const out: KeyChange[] = [];
  if (kinds.value) {
    const o = before === undefined ? null : indexKeyOf(type, before);
    const n = after === undefined ? null : indexKeyOf(type, after);
    if (!(o && n && o.equals(n))) out.push({ fieldId, kind: 0, oldKey: o, newKey: n });
  }
  if (kinds.word) {
    if (type !== 'text') throw new NativeWriteError('word index on a non-text field (not established)');
    const o = wordKeys(before ?? null), n = wordKeys(after ?? null);
    const has = (list: Buffer[], k: Buffer) => list.some((x) => x.equals(k));
    for (const k of o) if (!has(n, k)) out.push({ fieldId, kind: 1, oldKey: k, newKey: null });
    for (const k of n) if (!has(o, k)) out.push({ fieldId, kind: 1, oldKey: null, newKey: k });
  }
  return out;
}
