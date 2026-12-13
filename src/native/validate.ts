// Structural validation of a P5 candidate against its source generation.
// Contract: docs/format-write-contract.md §7. These checks are our own; FileMaker acceptance is
// established separately by evals/native-reopen.mjs.

import { decodePayload } from '../../vendor/fmp12-reader/src/chunks.ts';
import { FmpDatabase, bufferSource } from '../../vendor/fmp12-reader/src/index.ts';
import { BLOCK_SIZE, FILE_SEQ_OFFSET, NativeWriteError, blockCountOf, fileSeq, maxBlockSeq, payload, readHeader } from './blocks.ts';
import { computedFree, leafChain } from './btree.ts';
import { cmpKey, decodeIndexPage, leafItems, sepKey } from './split.ts';
import { encodeText as encodeTextForCheck, incrementModCount } from './encode.ts';

/** Path integer as stored: 1 byte < 128, 2 bytes (10xxxxxx) < 16512, else 3 bytes (110xxxxx). */
export function encodePathIntFor(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0) throw new NativeWriteError(`bad path integer ${n}`);
  if (n < 0x80) return Uint8Array.of(n);
  if (n < 0x4080) return Uint8Array.of(0x80 | ((n - 0x80) >> 8), (n - 0x80) & 0xff);
  const v = n - 0x4080;
  if (v >= 1 << 21) throw new NativeWriteError(`path integer ${n} out of range`);
  return Uint8Array.of(0xc0 | (v >> 16), (v >> 8) & 0xff, v & 0xff);
}

export interface CandidateCheck {
  ok: boolean;
  problems: string[];
  changedBlocks: number[];
}

const hex = (u: Uint8Array) => Buffer.from(u).toString('hex');

/** Decoded chunk list of one block as "path|kind|key|data" lines, in stream order. */
export function logicalChunks(file: Buffer, id: number): string[] {
  const { chunks, error } = decodePayload(payload(file, id));
  if (error) throw new NativeWriteError(`block ${id} does not decode: ${error.message}`);
  const out: string[] = [];
  const path: string[] = [];
  for (const c of chunks) {
    if (c.type === 'push') path.push(hex(c.key));
    else if (c.type === 'pop') path.pop();
    else {
      const key = c.type === 'kv' ? `${c.key}${c.wide ? 'w' : ''}` : c.type === 'segment' ? `s${c.index}` : c.type === 'kvlong' ? hex(c.key) : '';
      out.push(`${path.join('.')}|${c.type}|${key}|${hex(c.data)}`);
    }
  }
  return out;
}

/**
 * Checks a candidate written by updateScalar against its source:
 *  - same length and block count; no change outside the dirty leaf and the block-0 counter (bytes 2050..2057);
 *  - the dirty leaf keeps prev/next/level and bytes 1..3, gets a seq above every source seq, and its free count
 *    matches its stream; the file counter covers every seq;
 *  - the dirty leaf's decoded chunks equal the source's exactly, except the target value and the record's key 252
 *    (incremented, or inserted as 0101 after the record's last value);
 *  - every block decodes with a matching free count, the leaf chain is intact;
 *  - the reader returns the new value and every other record of the table unchanged.
 */
export function checkCandidate(
  before: Buffer,
  after: Buffer,
  dirty: number[],
  expect: { tableId: number; recordId: number; fieldId: number; text: string },
  index?: { oldKey: string; newKey: string; keyCountDelta: number },
): CandidateCheck {
  const problems: string[] = [];
  const changed: number[] = [];
  if (before.length !== after.length) problems.push('file length changed');
  const n = blockCountOf(after);
  if (n !== blockCountOf(before)) problems.push('block count changed');
  const oldMax = Math.max(fileSeq(before), maxBlockSeq(before));
  const recPath = [encodePathIntFor(expect.tableId), Uint8Array.of(5), encodePathIntFor(expect.recordId)].map(hex).join('.');

  for (let i = 0; i <= Math.min(n, blockCountOf(before)); i++) {
    const a = before.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE);
    const b = after.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE);
    if (a.equals(b)) continue;
    changed.push(i);
    if (i === 0) {
      for (let j = 0; j < BLOCK_SIZE; j++) if (a[j] !== b[j] && (j < FILE_SEQ_OFFSET - 4 || j >= FILE_SEQ_OFFSET + 4)) problems.push(`block 0 byte ${j} changed outside the counter`);
      continue;
    }
    if (!dirty.includes(i)) { problems.push(`undeclared change in block ${i}`); continue; }
    const ha = readHeader(before, i), hb = readHeader(after, i);
    if (ha.prev !== hb.prev || ha.next !== hb.next || ha.level !== hb.level || !ha.reserved.equals(hb.reserved)) problems.push(`block ${i} structural header changed`);
    if (hb.seq <= oldMax) problems.push(`block ${i} seq ${hb.seq} not above previous maximum ${oldMax}`);
    try {
      const idxPrefix = [encodePathIntFor(expect.tableId), Uint8Array.of(1), encodePathIntFor(expect.fieldId)].map(hex).join('.');
      const outsideIndex = (l: string) => !(l.startsWith(idxPrefix + '|') || l.startsWith(idxPrefix + '.'));
      const want = logicalChunks(before, i).filter(outsideIndex);
      const got = logicalChunks(after, i).filter(outsideIndex);
      const target = `${recPath}|kv|${expect.fieldId}|`;
      const ti = want.findIndex((l) => l.startsWith(target));
      const recordBlock = want.some((l) => l.startsWith(`${recPath}|`));
      if (recordBlock && ti < 0) problems.push('target value not in its record block');
      if (ti >= 0) want[ti] = target + hex(encodeTextForCheck(expect.text));
      const mi = recordBlock ? want.findIndex((l) => l.startsWith(`${recPath}|kv|252|`)) : -2;
      if (mi === -2) { /* index-only block */ } else if (mi >= 0) {
        const g = got.find((l) => l.startsWith(`${recPath}|kv|252|`));
        const next = incrementModCount(Buffer.from(want[mi].split('|')[3], 'hex'));
        want[mi] = `${recPath}|kv|252|${hex(next)}`;
        if (!g) problems.push('key 252 disappeared');
      } else {
        let last = -1;
        want.forEach((l, k) => { if (l.startsWith(`${recPath}|kv|`)) last = k; });
        want.splice(last + 1, 0, `${recPath}|kv|252|0101`);
      }
      if (JSON.stringify(want) !== JSON.stringify(got)) {
        const diff = got.filter((l, k) => l !== want[k]).slice(0, 5);
        problems.push(`block ${i} chunk stream differs from the expected edit: ${diff.join(' ; ')}`);
      }
    } catch (e) {
      problems.push(String(e));
    }
  }
  // Semantic value index of the target field: rid moves from oldKey to newKey; distinct-key count follows.
  try {
    const a = semanticIndex(before, expect.tableId, expect.fieldId);
    const b = semanticIndex(after, expect.tableId, expect.fieldId);
    if (index) {
      const r = expect.recordId;
      const take = (k: string) => { const s = new Set(a.get(`0.${k}`) ?? []); s.delete(r); if (s.size) a.set(`0.${k}`, [...s].sort((x, y) => x - y)); else a.delete(`0.${k}`); };
      take(index.oldKey);
      const add = new Set(a.get(`0.${index.newKey}`) ?? []); add.add(r); a.set(`0.${index.newKey}`, [...add].sort((x, y) => x - y));
      const k16 = a.get('kv16');
      if (k16) a.set('kv16', [k16[0], k16[1] + index.keyCountDelta]);
    }
    const ka = [...a.keys()].sort(), kb = [...b.keys()].sort();
    if (JSON.stringify(ka) !== JSON.stringify(kb)) problems.push(`index keys differ from the expected change: ${ka.filter((k) => !b.has(k)).concat(kb.filter((k) => !a.has(k))).slice(0, 4).join(' ')}`);
    else for (const k of ka) if (JSON.stringify(a.get(k)) !== JSON.stringify(b.get(k))) problems.push(`index ${k}: ${JSON.stringify(b.get(k))} expected ${JSON.stringify(a.get(k))}`);
  } catch (e) {
    problems.push(`index check failed: ${String(e)}`);
  }
  if (!before.subarray((blockCountOf(before) + 1) * BLOCK_SIZE).equals(after.subarray((n + 1) * BLOCK_SIZE))) problems.push('bytes after the last block changed');
  if (fileSeq(after) < maxBlockSeq(after)) problems.push('file counter below a block seq');

  for (let i = 1; i <= n; i++) {
    const { error } = decodePayload(payload(after, i));
    if (error) { problems.push(`block ${i} does not decode: ${error.message}`); continue; }
    if (readHeader(after, i).free !== computedFree(after, i)) problems.push(`block ${i} free count mismatch`);
  }
  try {
    if (!leafChain(after).length) problems.push('empty leaf chain');
  } catch (e) {
    problems.push(String(e));
  }

  try {
    const recsA = new Map([...new FmpDatabase(bufferSource(before)).rawRecords(expect.tableId)].map((r) => [r.id, r]));
    const recsB = [...new FmpDatabase(bufferSource(after)).rawRecords(expect.tableId)];
    if (recsA.size !== recsB.length) problems.push('record count changed');
    for (const r of recsB) {
      const old = recsA.get(r.id);
      if (!old) { problems.push(`unexpected record ${r.id}`); continue; }
      for (const [fid, reps] of r.values) {
        const want = r.id === expect.recordId && fid === expect.fieldId ? [expect.text] : old.values.get(fid);
        if (JSON.stringify(reps) !== JSON.stringify(want)) problems.push(`record ${r.id} field ${fid}: read ${JSON.stringify(reps)} expected ${JSON.stringify(want)}`);
      }
      if (r.values.size !== old.values.size) problems.push(`record ${r.id} value count changed`);
    }
  } catch (e) {
    problems.push(`reader failed: ${String(e)}`);
  }
  return { ok: problems.length === 0, problems, changedBlocks: changed };
}

/** Semantic index of one field: "kind.keyhex" -> sorted rids, and kv16/kv17 as [entries, keys]. */
export function semanticIndex(file: Buffer, tableId: number, fieldId: number): Map<string, number[]> {
  const db = new FmpDatabase(bufferSource(file));
  const out = new Map<string, number[]>();
  for (const { path, chunk } of db.file.chunks(undefined, [tableId, 1, fieldId])) {
    const c = chunk as { type: string; key?: number; index?: number; data: Uint8Array };
    if (path.length === 3 && c.type === 'kv' && (c.key === 16 || c.key === 17) && c.data.length === 16) {
      const d = Buffer.from(c.data);
      out.set(`kv${c.key}`, [Number(d.readBigUInt64BE(0)), Number(d.readBigUInt64BE(8))]);
      continue;
    }
    if (path.length !== 5) { out.set(`other.${path.map(hex).join('.')}.${c.type}${c.key ?? ''}.${hex(c.data ?? [])}`, []); continue; }
    const k = `${path[3][0]}.${hex(path[4])}`;
    const s = out.get(k) ?? [];
    const d = c.data;
    if (c.type === 'data') s.push(d.length === 1 ? d[0] : d.length === 2 ? 0x80 + ((d[0] & 0x3f) << 8) + d[1] : 0x4080 + ((d[0] & 0x1f) << 16) + (d[1] << 8) + d[2]);
    else if (c.type === 'kv' || c.type === 'segment') {
      const base = c.type === 'kv' ? c.key! : c.index!;
      for (let w = 0; w < d.length / 4; w++) { const word = Buffer.from(d).readUInt32BE(w * 4); for (let b = 0; b < 32; b++) if ((word >>> b) & 1) s.push(base + w * 32 + b); }
    } else s.push(-1);
    out.set(k, s.sort((x, y) => x - y));
  }
  return out;
}

/** Structural check of a W5 insert candidate: decode/free/chain, unchanged other records, new record readback, record count. */
export function checkInsertCandidate(before: Buffer, after: Buffer, tableId: number, rid: number, values: Record<string, string>): CandidateCheck {
  const problems: string[] = [];
  const changed: number[] = [];
  const n = blockCountOf(after);
  const nb = blockCountOf(before);
  if (n < nb || after.length - (n + 1) * BLOCK_SIZE !== before.length - (nb + 1) * BLOCK_SIZE) problems.push('block count shrank or the tail changed size');
  for (let i = 1; i <= n; i++) {
    if (i > nb || !before.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE).equals(after.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE))) changed.push(i);
    const { error } = decodePayload(payload(after, i));
    if (error) { problems.push(`block ${i} does not decode`); continue; }
    if (readHeader(after, i).free !== computedFree(after, i)) problems.push(`block ${i} free count mismatch`);
  }
  if (fileSeq(after) < maxBlockSeq(after)) problems.push('file counter below a block seq');
  try { leafChain(after); } catch (e) { problems.push(String(e)); }
  try {
    const a = new Map([...new FmpDatabase(bufferSource(before)).rawRecords(tableId)].map((r) => [r.id, r]));
    const b = new Map([...new FmpDatabase(bufferSource(after)).rawRecords(tableId)].map((r) => [r.id, r]));
    if (b.size !== a.size + 1 || a.has(rid) || !b.has(rid)) problems.push('record set is not source plus the new id');
    for (const [id, r] of a) if (JSON.stringify([...r.values]) !== JSON.stringify([...(b.get(id)?.values ?? [])])) problems.push(`record ${id} changed`);
    const nr = b.get(rid);
    const want = Object.entries(values).map(([k, v]) => [Number(k), [v]] as [number, string[]]).sort((x, y) => x[0] - y[0]);
    if (nr && JSON.stringify([...nr.values].sort((x, y) => x[0] - y[0])) !== JSON.stringify(want)) problems.push(`new record reads ${JSON.stringify([...nr.values])}`);
  } catch (e) {
    problems.push(`reader failed: ${String(e)}`);
  }
  return { ok: problems.length === 0, problems, changedBlocks: changed };
}

/**
 * Tree invariants after a split (P5e): every index page decodes; separators are ordered and bound their children
 * (separator <= child's first key, and > previous child's last key); each level's sibling chain follows parent order;
 * every leaf is reached exactly once and the leaf chain equals the in-order traversal; block 1 is the root and its
 * next field is the block count; every block's free count matches its stream.
 */
export function checkTree(file: Buffer): string[] {
  const problems: string[] = [];
  const n = blockCountOf(file);
  if (file.readUInt32BE(BLOCK_SIZE + 8) !== n) problems.push('root next is not the block count');
  for (let i = 1; i <= n; i++) {
    try { if (readHeader(file, i).free !== computedFree(file, i)) problems.push(`block ${i} free count mismatch`); } catch (e) { problems.push(`block ${i}: ${String(e)}`); }
  }
  const firstLast = (id: number): { first: Buffer[]; last: Buffer[] } => {
    const lvl = readHeader(file, id).level;
    if (lvl === 0) {
      const used = usedLengthOf(file, id);
      const its = leafItems(payload(file, id), used).filter((x) => x.isValue);
      return { first: its[0].key!, last: its[its.length - 1].key! };
    }
    const s = decodeIndexPage(payload(file, id));
    return { first: firstLast(s[0].child).first, last: firstLast(s[s.length - 1].child).last };
  };
  const order: number[] = [];
  const byLevel = new Map<number, number[]>();
  const walk = (id: number, level: number) => {
    const seps = decodeIndexPage(payload(file, id));
    seps.forEach((s, i) => {
      const cl = readHeader(file, s.child).level;
      if (cl !== level - 1) problems.push(`page ${id} child ${s.child} has level ${cl}, expected ${level - 1}`);
      const fl = firstLast(s.child);
      const k = sepKey(s);
      if (i > 0 && cmpKey(k, fl.first) > 0) problems.push(`separator ${i} of page ${id} is above its child's first key`);
      if (i > 0) { const prev = firstLast(seps[i - 1].child).last; if (cmpKey(k, prev) <= 0 && s.final.kind !== 'node') problems.push(`separator ${i} of page ${id} does not exceed the previous child's last key`); }
      const lv = byLevel.get(level - 1) ?? [];
      lv.push(s.child);
      byLevel.set(level - 1, lv);
      if (cl === 0) order.push(s.child); else walk(s.child, cl);
    });
  };
  try { walk(1, readHeader(file, 1).level); } catch (e) { problems.push(`tree walk failed: ${String(e)}`); }
  for (const [lvl, ids] of byLevel) ids.forEach((id, i) => {
    const h = readHeader(file, id);
    const prev = i > 0 ? ids[i - 1] : 0, next = i + 1 < ids.length ? ids[i + 1] : 0;
    if (h.prev !== prev || h.next !== next) problems.push(`level ${lvl} page ${id} links ${h.prev}/${h.next}, expected ${prev}/${next}`);
  });
  try {
    const chain = leafChain(file);
    if (JSON.stringify(chain) !== JSON.stringify(order)) problems.push('leaf chain differs from the in-order traversal');
  } catch (e) { problems.push(String(e)); }
  return problems;
}

function usedLengthOf(file: Buffer, id: number): number {
  return 4076 - readHeader(file, id).free;
}
