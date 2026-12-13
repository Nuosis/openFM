// Native .fmp12 block layer for the P5 writer prototype.
// Contract: docs/format-write-contract.md §2 (block header) and §3 (file header counter).
// Every rule here is observed in FileMaker-authored differentials (evidence/native-write-map.json)
// unless marked "inferred".

export const BLOCK_SIZE = 4096;
export const BLOCK_HEADER = 20;
export const PAYLOAD_SIZE = BLOCK_SIZE - BLOCK_HEADER; // 4076

/**
 * Block 0 at 2048 holds the clean-close marker 0xAC (observed in every closed sample; Draco::HBFile::ReadCleanCloseAndSCN
 * accepts 0xAC, or converts the older 0xA1 0xA8 form), then at 2050 the file SCN as a u64 BE (static RE, same function).
 * Observed values fit in the low 32 bits at 2054.
 */
export const CLEAN_CLOSE_OFFSET = 2048;
export const CLEAN_CLOSE_MARK = 0xac;
export const FILE_SCN_OFFSET = 2050;
/** Low 32 bits of the file SCN (kept for callers of the P5 W1 API). */
export const FILE_SEQ_OFFSET = 2054;

const MAGIC = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x05, 0x00, 0x02, 0x00, 0x02, 0xc0]);

export class NativeWriteError extends Error {}

export interface BlockHeader {
  /**
   * Bytes 0..3: high 32 bits of the block SCN (Draco::HPgHdr::GetModCount = word0 << 32 | word4, static RE;
   * observed 0 on every sample block). Exposed raw as `reserved` for verbatim comparison.
   */
  reserved: Buffer;
  scnHigh: number;
  prev: number;
  next: number;
  /** 0 leaf, 1.. index levels; block 1 is the root and holds the top level. */
  level: number;
  /** Unused payload bytes: PAYLOAD_SIZE minus the encoded chunk stream length. Checked by FileMaker. */
  free: number;
  /** Low 32 bits of the block SCN: every block FileMaker rewrites gets a new value above all older ones. */
  seq: number;
}

export function blockCountOf(file: Buffer): number {
  // Root (block 1) "next" carries the highest block number; file length = (count + 1) * 4096 (+ optional log tail).
  return file.readUInt32BE(BLOCK_SIZE + 8);
}

export function assertPlainFmp12(file: Buffer): void {
  if (file.length < 2 * BLOCK_SIZE || !file.subarray(0, 15).equals(MAGIC)) throw new NativeWriteError('not an fmp12 file');
  const tag = file.subarray(15, 20).toString('latin1');
  if (tag === 'HBAMe') throw new NativeWriteError('Encryption at Rest files are not writable (R8 not established)');
  if (tag !== 'HBAM7') throw new NativeWriteError(`unsupported format tag ${tag}`);
  const count = blockCountOf(file);
  if ((count + 1) * BLOCK_SIZE > file.length) throw new NativeWriteError('block count exceeds file length');
  if (file.readUInt16BE(BLOCK_SIZE + 12) === 0 && count > 1) throw new NativeWriteError('block 1 is not an index root');
}

export function readHeader(file: Buffer, id: number): BlockHeader {
  const o = id * BLOCK_SIZE;
  return {
    reserved: Buffer.from(file.subarray(o, o + 4)),
    scnHigh: file.readUInt32BE(o),
    prev: file.readUInt32BE(o + 4),
    next: file.readUInt32BE(o + 8),
    level: file.readUInt16BE(o + 12),
    free: file.readUInt16BE(o + 14),
    seq: file.readUInt32BE(o + 16),
  };
}

export function payload(file: Buffer, id: number): Buffer {
  return file.subarray(id * BLOCK_SIZE + BLOCK_HEADER, (id + 1) * BLOCK_SIZE);
}

export function fileSeq(file: Buffer): number {
  if (file[CLEAN_CLOSE_OFFSET] !== CLEAN_CLOSE_MARK) throw new NativeWriteError('file is not marked closed cleanly (0xAC at 2048)');
  if (file.readUInt32BE(FILE_SCN_OFFSET) !== 0) throw new NativeWriteError('file SCN above 2^32 not supported');
  return file.readUInt32BE(FILE_SEQ_OFFSET);
}

export function maxBlockSeq(file: Buffer): number {
  let max = 0;
  const n = blockCountOf(file);
  for (let id = 1; id <= n; id++) {
    if (file.readUInt32BE(id * BLOCK_SIZE) !== 0) throw new NativeWriteError(`block ${id} SCN above 2^32 not supported`);
    max = Math.max(max, file.readUInt32BE(id * BLOCK_SIZE + 16));
  }
  return max;
}

/**
 * Marks blocks rewritten by one commit, as FileMaker does: the file counter advances and each
 * rewritten block gets a sequence value above every older block. FileMaker advances the counter by
 * an operation-dependent amount (observed +19, +161, +1661, +81774); only monotonic growth is relied on.
 */
export function stampCommit(file: Buffer, dirty: Iterable<number>): number {
  let seq = Math.max(fileSeq(file), maxBlockSeq(file));
  for (const id of [...new Set(dirty)].sort((a, b) => a - b)) {
    seq += 1;
    if (seq > 0xffffffff) throw new NativeWriteError('SCN would exceed 32 bits');
    file.writeUInt32BE(seq, id * BLOCK_SIZE + 16);
  }
  file.writeUInt32BE(seq, FILE_SEQ_OFFSET);
  return seq;
}
