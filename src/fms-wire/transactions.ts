// FileMaker 20-byte transaction header + reverse-stack reader/writer for RCFMP12::Perform.
// Grounded in filemaker-reader/docs/fms-rea-findings.md and server/server.mjs.
import { FmsWireError, mapFmErrorCode } from './errors.ts';
import type { FmsDownloadResult, FmsLoginResult, FmsOpenFileResult, FmsUploadActionMode, FmsUploadResult } from './types.ts';

export const TX_HEADER_BYTES = 20;
/**
 * Maximum HBAM targetKey length safe for RCUploadWithLock (0x5b).
 * Grounded in DBEngine.framework disassembly of `DBLockPathObj::DBLockPathObj(int, HBAbstractKey const&, int)`:
 * the inline lock path key at offset +0x14 is `HBKey<31>` (32 bytes total including length prefix).
 * Sending a key > 31 bytes via 0x5b overflows `DBLockPathObj` and crashes `fmserverd`; keys > 31 bytes
 * (such as collation-weight name index kvlong keys) MUST use `RCUploadToHost` (0x0d, `withLock: false`).
 */
export const MAX_LOCKED_UPLOAD_KEY_BYTES = 31;
const MASK = 0x5a;

export const FM_TX_OP = Object.freeze({
  RCUploadToHost: 0x0d,
  Lock: 0x3c,
  UpgradeLock: 0x3d,
  Unlock: 0x3e,
  RequestNotification: 0x3f,
  KillAllLocks: 0x41,
  LockFinished: 0x42,
  RCCommitRecords: 0x46,
  RCCreateRecord: 0x47,
  RCSerialize: 0x48,
  RCUpdateTable: 0x49,
  RCGetFileList: 0x4d,
  RCOpen: 0x4e,
  RCLogin: 0x50,
  RCLogout: 0x51,
  RCBuildIndex: 0x55,
  RCDownloadWithLock: 0x5a,
  RCUploadWithLock: 0x5b,
});

export interface TxHeaderFields {
  op: number;
  flags?: number;
  txId: bigint;
  sessionId?: number;
  fileId?: number;
  idleTime?: number;
}

/** Encode the 20-byte FileMaker transaction header (big-endian integers, split 48-bit txId). */
export function encodeTxHeader(h: TxHeaderFields): Buffer {
  const b = Buffer.alloc(TX_HEADER_BYTES);
  b[0] = h.op & 0xff;
  b[1] = (h.flags ?? 0) & 0xff;
  // 48-bit txId split into u16 high + u32 low (bytes 2..7)
  const hi = Number((h.txId >> 32n) & 0xffffn);
  const lo = Number(h.txId & 0xffffffffn);
  b.writeUInt16BE(hi, 2);
  b.writeUInt32BE(lo, 4);
  b.writeUInt32BE((h.sessionId ?? 0) >>> 0, 8);
  b.writeUInt32BE((h.fileId ?? 0) >>> 0, 12);
  b.writeUInt32BE((h.idleTime ?? 0) >>> 0, 16);
  return b;
}

/** Reverse-stack writer: pushes values that the peer pops from the end of the buffer. */
export class TxStackWriter {
  private readonly parts: Buffer[] = [];

  raw(buf: Uint8Array): this {
    this.parts.push(Buffer.from(buf));
    return this;
  }

  u8(v: number): this {
    return this.raw(Buffer.from([v & 0xff]));
  }

  u16(v: number): this {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(v & 0xffff, 0);
    return this.raw(b);
  }

  u32(v: number): this {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(v >>> 0, 0);
    return this.raw(b);
  }

  u64(v: bigint): this {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64BE(v, 0);
    return this.raw(b);
  }

  field(buf: Uint8Array): this {
    return this.raw(buf).u32(buf.length);
  }

  key(k: Uint8Array): this {
    if (k.length > 255) throw new FmsWireError('protocol-malformed', `HBAM key length ${k.length} exceeds 255`);
    return this.raw(k).u8(k.length);
  }

  maskedStr(s: string): this {
    const b = Buffer.from(s, 'latin1');
    for (let i = 0; i < b.length; i++) b[i] ^= MASK;
    return this.raw(b).u32(b.length);
  }

  done(): Buffer {
    return Buffer.concat(this.parts);
  }
}

/** Reverse-stack reader: pops big-endian values from the end of a transaction reply buffer. */
export class TxStackReader {
  private readonly buf: Buffer;
  private end: number;

  constructor(buf: Buffer) {
    this.buf = buf;
    this.end = buf.length;
  }

  remaining(): number {
    return this.end;
  }

  take(n: number): Buffer {
    if (!Number.isInteger(n) || n < 0 || n > this.end) {
      throw new FmsWireError('protocol-malformed', `Transaction reply underflow (need ${n}, have ${this.end})`);
    }
    this.end -= n;
    return this.buf.subarray(this.end, this.end + n);
  }

  u8(): number {
    return this.take(1)[0];
  }

  bool(): boolean {
    return this.u8() !== 0;
  }

  u16(): number {
    return this.take(2).readUInt16BE(0);
  }

  u32(): number {
    return this.take(4).readUInt32BE(0);
  }

  u64(): bigint {
    return this.take(8).readBigUInt64BE(0);
  }

  maskedStr(): string {
    const len = this.u32();
    const raw = Buffer.from(this.take(len));
    for (let i = 0; i < raw.length; i++) raw[i] ^= MASK;
    return raw.toString('latin1');
  }

  key(): Buffer {
    const len = this.u8();
    return Buffer.from(this.take(len));
  }
}

/** Decode RCOpen (0x4e) reply stack (inverse of filemaker-reader/server/server.mjs line 106). */
export function decodeOpenReply(replyBuf: Buffer): FmsOpenFileResult {
  const s = new TxStackReader(replyBuf);
  const error = s.u16();
  if (error !== 0) throw mapFmErrorCode(error, 'RCOpen');
  const serverHost = s.maskedStr();
  const openValue = s.u32();
  s.bool(); // opened flag
  const fileId = s.u32();
  const version = s.u16();
  s.u8();
  s.maskedStr();
  const openFlags = s.u32();
  s.u64();
  return { fileId, openValue, openFlags, serverHost, version };
}

/** Decode RCLogin (0x50) reply stack: error (u16), accountKey (key), version (u16). */
export function decodeLoginReply(replyBuf: Buffer): FmsLoginResult {
  const s = new TxStackReader(replyBuf);
  const error = s.u16();
  if (error !== 0) throw mapFmErrorCode(error, 'RCLogin');
  const accountKey = s.key();
  const version = s.u16();
  return { accountKey, version };
}

/** Encode RCDownloadWithLock (0x5a) request body. */
export function encodeDownloadRequest(params: {
  header: TxHeaderFields;
  targetKey: Uint8Array;
  resumeKey?: Uint8Array;
  depth?: number;
  position?: bigint;
  copyId?: bigint;
  uploadBytes?: number;
}): Buffer {
  if (params.targetKey.length > MAX_LOCKED_UPLOAD_KEY_BYTES) {
    throw new FmsWireError(
      'protocol-malformed',
      `RCDownloadWithLock (0x5a) targetKey length ${params.targetKey.length} exceeds DBLockPathObj HBKey<31> limit (${MAX_LOCKED_UPLOAD_KEY_BYTES} bytes)`,
    );
  }
  const w = new TxStackWriter()
    .raw(encodeTxHeader({ ...params.header, op: FM_TX_OP.RCDownloadWithLock }))
    .u32(params.uploadBytes ?? 0)
    .u64(params.copyId ?? 0n)
    .u64(params.position ?? 0n)
    .u16((params.depth ?? -1) & 0xffff)
    .key(params.resumeKey ?? Buffer.alloc(0))
    .key(params.targetKey);
  return w.done();
}

/** Decode RCDownloadWithLock (0x5a) reply stack (inverse of filemaker-reader/server/server.mjs line 52). */
export function decodeDownloadReply(replyBuf: Buffer): FmsDownloadResult {
  const s = new TxStackReader(replyBuf);
  const error = s.u16();
  if (error !== 0) throw mapFmErrorCode(error, 'RCDownloadWithLock');
  const status = s.u8();
  const valLen = s.u16();
  const value = Buffer.from(s.take(valLen));
  const resumeKey = s.key();
  const depth = s.u16();
  const position = s.u64();
  const copyId = s.u64();
  const more = position !== 0n;
  const opsLen = s.u32();
  const ops = Buffer.from(s.take(opsLen));
  return { status, ops, value, resumeKey, depth, more, position, copyId };
}

/**
 * Encode RCUploadWithLock (0x5b) or RCUploadToHost (0x0d) request body.
 * Grounded in DBEngine.framework disassembly of RCUploadDownload::Perform,
 * RCUploadToHost::PerformPopAddition, and RCUploadWithLock::PerformBeforeUpload.
 */
export function encodeUploadRequest(params: {
  header: TxHeaderFields;
  targetKey: Uint8Array;
  actionMode: FmsUploadActionMode;
  isTempFile?: boolean;
  leafValue?: Uint8Array;
  uploadOps?: Uint8Array;
  resumeKey?: Uint8Array;
  depth?: number;
  position?: bigint;
  copyId?: bigint;
  withLock?: boolean;
}): Buffer {
  const op = params.withLock === false ? FM_TX_OP.RCUploadToHost : FM_TX_OP.RCUploadWithLock;
  if (op === FM_TX_OP.RCUploadWithLock && params.targetKey.length > MAX_LOCKED_UPLOAD_KEY_BYTES) {
    throw new FmsWireError(
      'protocol-malformed',
      `RCUploadWithLock (0x5b) targetKey length ${params.targetKey.length} exceeds DBLockPathObj HBKey<31> limit (${MAX_LOCKED_UPLOAD_KEY_BYTES} bytes); use RCUploadToHost (withLock: false)`,
    );
  }
  if (params.actionMode === 2 || params.actionMode === 3) {
    throw new FmsWireError(
      'capability-unsupported',
      `RCUpload actionMode=${params.actionMode} is disabled because S_SlotUnpack/PutAnchor uploads without a server-allocated position crash fmserverd; use actionMode=1 (uploadLeaf) and actionMode=0 (deleteKey)`,
    );
  }
  const uploadOps = params.uploadOps ?? Buffer.alloc(0);
  const leafValue = params.leafValue ?? Buffer.alloc(0);
  if (leafValue.length > 0x7fff) {
    throw new FmsWireError('protocol-malformed', `Inline leaf value length ${leafValue.length} exceeds 32767`);
  }
  const flagsByte = ((params.isTempFile ? 0x80 : 0x00) | (params.actionMode & 0x7f)) & 0xff;
  const w = new TxStackWriter()
    .raw(encodeTxHeader({ ...params.header, op }))
    // RCUploadDownload::Perform pops uploadOps right after uploadBytes when uploadBytes > 0
    .raw(uploadOps)
    .u32(uploadOps.length)
    .u64(params.copyId ?? 0n)
    .u64(params.position ?? 0n)
    .u16((params.depth ?? -1) & 0xffff)
    .key(params.resumeKey ?? Buffer.alloc(0))
    // RCUploadToHost::CallPushAddition (popped first by PerformPopAddition)
    .raw(leafValue)
    .u16(leafValue.length)
    .u8(flagsByte)
    .key(params.targetKey);
  return w.done();
}

/**
 * Decode RCUploadWithLock (0x5b) / RCUploadToHost (0x0d) reply stack.
 * RCUploadWithLock::PerformPushAddition pushes u16 lockError on top of RCUploadDownload's reply.
 */
export function decodeUploadReply(replyBuf: Buffer, withLock = true): FmsUploadResult {
  const s = new TxStackReader(replyBuf);
  const lockError = withLock ? s.u16() : 0;
  if (lockError !== 0) throw mapFmErrorCode(lockError, 'RCUploadWithLock');
  const resumeKey = s.key();
  const depth = s.u16();
  const position = s.u64();
  const copyId = s.u64();
  const dlLen = s.u32();
  const downloadOps = dlLen > 0 ? Buffer.from(s.take(dlLen)) : Buffer.alloc(0);
  return { lockError, resumeKey, depth, position, copyId, downloadOps };
}

/**
 * Encode RCUpdateTable (0x49) request body: triggers TableUpdater::DoUpdate on FMS
 * after schema/field catalog edits to a base table.
 */
export function encodeUpdateTableRequest(params: {
  header: TxHeaderFields;
  tableKey: Uint8Array;
}): Buffer {
  return new TxStackWriter()
    .raw(encodeTxHeader({ ...params.header, op: FM_TX_OP.RCUpdateTable }))
    .key(params.tableKey)
    .done();
}
