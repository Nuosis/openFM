// Leaf-chain and chunk location for the P5 writer prototype.
// Contract: docs/format-write-contract.md §4 (chunk stream, ordering, index nodes).

import { decodePayload, type Chunk } from '../../vendor/fmp12-reader/src/chunks.ts';
import { BLOCK_SIZE, NativeWriteError, PAYLOAD_SIZE, blockCountOf, payload, readHeader } from './blocks.ts';

/**
 * Length of the encoded chunk stream in a payload: up to the `00 00` terminator, counting trailing
 * no-op bytes (0x80/0x88). Observed: header.free === PAYLOAD_SIZE - usedLength on every block of
 * Charts, Flicks and the schema fixtures; a wrong free count is the one header fault the FileMaker
 * consistency check reported in negative controls.
 */
export function usedLength(p: Uint8Array): number {
  const ends: number[] = [];
  const { error } = decodePayload(p, ends);
  if (error) throw new NativeWriteError(`payload does not decode: ${error.message} at ${error.offset}`);
  let i = ends.length ? ends[ends.length - 1] : 0;
  while (i < p.length && (p[i] === 0x80 || p[i] === 0x88)) i++;
  return i;
}

export function computedFree(file: Buffer, id: number): number {
  return PAYLOAD_SIZE - usedLength(payload(file, id));
}

/** Leaf ids in key order: from the level-0 block with prev 0, following next. */
export function leafChain(file: Buffer): number[] {
  const n = blockCountOf(file);
  let first = 0;
  for (let id = 2; id <= n && !first; id++) {
    const h = readHeader(file, id);
    if (h.level === 0 && h.prev === 0) first = id;
  }
  if (!first) throw new NativeWriteError('no first leaf');
  const out: number[] = [];
  const seen = new Set<number>();
  for (let id = first; id !== 0; id = readHeader(file, id).next) {
    if (seen.has(id) || id < 2 || id > n) throw new NativeWriteError(`broken leaf chain at ${id}`);
    seen.add(id);
    out.push(id);
  }
  return out;
}

export interface Located {
  block: number;
  /** Payload offsets of the chunk: opcode start, value data start, end (exclusive). */
  start: number;
  dataStart: number;
  end: number;
  chunk: Chunk;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Every chunk stored at exactly `path` (encoded path segments), with byte offsets inside its leaf.
 * Linear walk of the leaf chain: correct for any file, not yet using root separators.
 */
export function chunksAt(file: Buffer, path: Uint8Array[]): Located[] {
  const found: Located[] = [];
  for (const id of leafChain(file)) {
    const p = payload(file, id);
    const ends: number[] = [];
    const { chunks, error } = decodePayload(p, ends);
    if (error) throw new NativeWriteError(`block ${id}: ${error.message}`);
    const stack: Uint8Array[] = [];
    let prevEnd = 0;
    for (let c = 0; c < chunks.length; c++) {
      const chunk = chunks[c];
      const end = ends[c];
      const start = prevEnd;
      prevEnd = end;
      if (chunk.type === 'push') { stack.push(chunk.key); continue; }
      if (chunk.type === 'pop') { stack.pop(); continue; }
      if (stack.length !== path.length || !stack.every((s, i) => sameBytes(s, path[i]))) continue;
      const data = (chunk as { data: Uint8Array }).data;
      // Data sits immediately before the end of the opcode; a combined pop (0xC0..0xFF opcode) adds no bytes.
      found.push({ block: id, start, dataStart: end - data.length, end, chunk });
    }
  }
  return found;
}

export function blockOffset(id: number): number {
  return id * BLOCK_SIZE;
}

/** Payload offset of the opcode byte of a located chunk (skipping leading 0x80/0x88 no-ops). */
export function opcodeStart(p: Uint8Array, loc: Located): number {
  let s = loc.start;
  while (s < loc.dataStart && (p[s] === 0x80 || p[s] === 0x88)) s++;
  return s;
}

/**
 * Replaces payload bytes [from, to) of one leaf with `bytes`, shifting the rest of the stream,
 * zero-filling the tail and recomputing the header free count. Refuses when the stream would not
 * fit (a split is not established). Returns the new free count.
 */
export function splicePayload(file: Buffer, block: number, from: number, to: number, bytes: Uint8Array): number {
  const p = payload(file, block);
  const used = usedLength(p);
  if (from < 0 || to < from || to > used) throw new NativeWriteError('splice outside the chunk stream');
  const newUsed = used - (to - from) + bytes.length;
  if (newUsed > PAYLOAD_SIZE - 2) throw new NativeWriteError(`block ${block} would overflow (${newUsed} bytes): leaf split not established`);
  const tail = Buffer.from(p.subarray(to, used));
  Buffer.from(bytes).copy(p, from);
  tail.copy(p, from + bytes.length);
  p.fill(0, newUsed);
  if (usedLength(p) !== newUsed) throw new NativeWriteError('spliced stream does not re-decode to the expected length');
  const free = PAYLOAD_SIZE - newUsed;
  file.writeUInt16BE(free, block * BLOCK_SIZE + 14);
  return free;
}
