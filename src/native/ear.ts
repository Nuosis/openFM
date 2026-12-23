// Encryption at Rest (EAR / HBAMe) inspection, verification, and sector-level decrypt/re-encrypt for native writes.
// Plaintext .fmp12 buffers stay strictly in memory and are never written to disk.
import { createCipheriv, createDecipheriv, createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import {
  BLOCK_SIZE,
  FmpDatabase,
  bufferSource,
  encryptionInfo,
  type BlockSource,
} from '../../vendor/fmp12-reader/src/index.ts';
import { BLOCK_HEADER, NativeWriteError, PAYLOAD_SIZE, blockCountOf, payload, readHeader, stampCommit } from './blocks.ts';
import { usedLength } from './btree.ts';
import { FileWork, installSplitLeaf } from './split.ts';

const MAGIC = Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x05, 0x00, 0x02, 0x00, 0x02, 0xc0]);
export const EAR_SALT_OFFSET = 0xfa;
export const EAR_SALT_LENGTH = 16;
export const EAR_SECTOR_BODY = 4064;
export const EAR_IV_OFFSET = 4064;
export const EAR_IV_LENGTH = 16;
export const EAR_MAC_OFFSET = 4080;
export const EAR_MAC_LENGTH = 16;
const EAR_KDF_ITERATIONS = 18000;

export interface Fmp12HeaderInfo {
  readonly valid: boolean;
  readonly format?: 'HBAM7' | 'HBAMe';
  readonly encrypted: boolean;
  readonly hint?: string;
  readonly error?: string;
}

export function inspectFmp12Header(buf: Uint8Array): Fmp12HeaderInfo {
  if (buf.length < BLOCK_SIZE * 2) {
    return { valid: false, encrypted: false, error: 'File is too small to be a valid .fmp12 database' };
  }
  for (let i = 0; i < MAGIC.length; i++) {
    if (buf[i] !== MAGIC[i]) {
      return { valid: false, encrypted: false, error: 'Not a valid FileMaker .fmp12 file (invalid magic header)' };
    }
  }
  const tag = String.fromCharCode(...buf.subarray(15, 20));
  if (tag !== 'HBAM7' && tag !== 'HBAMe') {
    return { valid: false, encrypted: false, error: `Unsupported FileMaker format "${tag}"` };
  }
  const info = encryptionInfo(buf);
  return {
    valid: true,
    format: tag,
    encrypted: info.encrypted,
    ...(info.hint ? { hint: info.hint } : {}),
  };
}

export function deriveEarKey(earKey: string, salt: Uint8Array): Buffer {
  return pbkdf2Sync(Buffer.from(earKey, 'utf16le'), salt, EAR_KDF_ITERATIONS, 32, 'sha1');
}

export function verifyEarKey(
  src: Uint8Array | BlockSource,
  earKey: string,
): { ok: true } | { ok: false; message: string } {
  try {
    const db = new FmpDatabase(src, earKey);
    void db.schema;
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Invalid EAR encryption key' };
  }
}

function decryptSectorBody(rawSector: Uint8Array, aesKey: Buffer): Buffer {
  const iv = rawSector.subarray(EAR_IV_OFFSET, EAR_IV_OFFSET + EAR_IV_LENGTH);
  const decipher = createDecipheriv('aes-256-cbc', aesKey, iv);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(rawSector.subarray(0, EAR_SECTOR_BODY)), decipher.final()]);
}

const EAR_PAYLOAD_CAPACITY = EAR_SECTOR_BODY - BLOCK_HEADER;

function ensureEarSectorCapacity(plainBuf: Buffer): Buffer {
  const n = blockCountOf(plainBuf);
  const oversized: number[] = [];
  for (let id = 1; id <= n; id++) {
    const h = readHeader(plainBuf, id);
    if (BLOCK_HEADER + (PAYLOAD_SIZE - h.free) <= EAR_SECTOR_BODY) continue;
    const actualPayload = usedLength(payload(plainBuf, id));
    if (actualPayload > EAR_PAYLOAD_CAPACITY) {
      if (h.level !== 0) {
        throw new NativeWriteError(`ear-sector-trailer-overflow: index block ${id} exceeds 4064-byte EAR sector capacity`);
      }
      oversized.push(id);
    }
  }
  if (oversized.length === 0) return plainBuf;
  const w = new FileWork(Buffer.from(plainBuf));
  for (const id of oversized) {
    const streamLen = usedLength(payload(w.buf, id));
    const stream = Buffer.from(payload(w.buf, id).subarray(0, streamLen));
    installSplitLeaf(w, id, stream);
  }
  stampCommit(w.buf, w.dirty);
  return w.buf;
}

function encryptSector(plainSector: Uint8Array, aesKey: Buffer): Buffer {
  const actualPayload = usedLength(plainSector.subarray(BLOCK_HEADER));
  if (actualPayload > EAR_PAYLOAD_CAPACITY) {
    throw new NativeWriteError('ear-sector-trailer-overflow: sector payload exceeds 4064-byte EAR sector capacity');
  }
  const body = Buffer.from(plainSector.subarray(0, EAR_SECTOR_BODY));
  body.writeUInt16BE(EAR_PAYLOAD_CAPACITY - actualPayload, 14);
  const iv = randomBytes(EAR_IV_LENGTH);
  const cipher = createCipheriv('aes-256-cbc', aesKey, iv);
  cipher.setAutoPadding(false);
  const ct = Buffer.concat([cipher.update(body), cipher.final()]);
  const mac = createHmac('sha256', aesKey).update(ct).update(iv).digest().subarray(0, EAR_MAC_LENGTH);
  const out = Buffer.alloc(BLOCK_SIZE);
  ct.copy(out, 0);
  iv.copy(out, EAR_IV_OFFSET);
  mac.copy(out, EAR_MAC_OFFSET);
  return out;
}

export type EarWriteContext =
  | { readonly encrypted: false; readonly plainBytes: Buffer }
  | {
      readonly encrypted: true;
      readonly plainBytes: Buffer;
      readonly originalEncrypted: Buffer;
      readonly originalPlain: Buffer;
      readonly aesKey: Buffer;
      readonly salt: Buffer;
      readonly earKey: string;
    };

/**
 * Unwrap an HBAMe buffer in memory into a working HBAM7 buffer for openFM's native write planners.
 * Plain HBAM7 buffers are returned directly without copying.
 */
export function unwrapEarForWrite(sourceBytes: Buffer, earKey?: string): EarWriteContext {
  const header = inspectFmp12Header(sourceBytes);
  if (!header.valid) {
    throw new NativeWriteError(header.error ?? 'Invalid .fmp12 header');
  }
  if (!header.encrypted) {
    return { encrypted: false, plainBytes: sourceBytes };
  }
  if (earKey === undefined) {
    throw new NativeWriteError('Encryption at Rest key is required for writes');
  }
  const salt = Buffer.from(sourceBytes.subarray(EAR_SALT_OFFSET, EAR_SALT_OFFSET + EAR_SALT_LENGTH));
  const aesKey = deriveEarKey(earKey, salt);
  const plain = Buffer.alloc(sourceBytes.length);
  sourceBytes.copy(plain, 0, 0, BLOCK_SIZE);
  plain.write('HBAM7', 15, 'latin1');

  const fullSectors = Math.floor(sourceBytes.length / BLOCK_SIZE);
  for (let s = 1; s < fullSectors; s++) {
    const base = s * BLOCK_SIZE;
    const dec = decryptSectorBody(sourceBytes.subarray(base, base + BLOCK_SIZE), aesKey);
    dec.copy(plain, base, 0, EAR_SECTOR_BODY);
  }
  const tailStart = fullSectors * BLOCK_SIZE;
  if (tailStart < sourceBytes.length) {
    sourceBytes.copy(plain, tailStart, tailStart);
  }
  return {
    encrypted: true,
    plainBytes: plain,
    originalEncrypted: sourceBytes,
    originalPlain: Buffer.from(plain),
    aesKey,
    salt,
    earKey,
  };
}

/**
 * Re-encrypt a modified working HBAM7 candidate back into valid HBAMe format and verify round-trip readback.
 * Unchanged sectors keep their original ciphertext/IV/MAC verbatim; modified/new sectors receive fresh IVs.
 */
export function rewrapEarAfterWrite(candidatePlain: Buffer, ctx: EarWriteContext): { bytes: Buffer; sha256: string } {
  if (!ctx.encrypted) {
    return {
      bytes: candidatePlain,
      sha256: createHash('sha256').update(candidatePlain).digest('hex'),
    };
  }
  const sizedCandidate = ensureEarSectorCapacity(candidatePlain);
  const out = Buffer.alloc(sizedCandidate.length);
  // Sector 0: keep updated SCN and clean-close metadata from sizedCandidate, restore HBAMe tag and hint/salt region.
  sizedCandidate.copy(out, 0, 0, BLOCK_SIZE);
  out.write('HBAMe', 15, 'latin1');
  ctx.originalEncrypted.copy(out, 20, 20, EAR_SALT_OFFSET + EAR_SALT_LENGTH);

  const fullSectors = Math.floor(sizedCandidate.length / BLOCK_SIZE);
  for (let s = 1; s < fullSectors; s++) {
    const base = s * BLOCK_SIZE;
    const candSec = sizedCandidate.subarray(base, base + BLOCK_SIZE);
    const sameAsOriginal =
      base + BLOCK_SIZE <= ctx.originalPlain.length &&
      candSec.subarray(0, EAR_SECTOR_BODY).equals(ctx.originalPlain.subarray(base, base + EAR_SECTOR_BODY));
    if (sameAsOriginal) {
      ctx.originalEncrypted.copy(out, base, base, base + BLOCK_SIZE);
    } else {
      const encSec = encryptSector(candSec, ctx.aesKey);
      encSec.copy(out, base);
    }
  }
  const tailStart = fullSectors * BLOCK_SIZE;
  if (tailStart < sizedCandidate.length) {
    sizedCandidate.copy(out, tailStart, tailStart);
  }

  // Verify the re-encrypted HBAMe buffer opens cleanly through FmpDatabase before committing.
  const check = verifyEarKey(bufferSource(out), ctx.earKey);
  if (!check.ok) {
    throw new NativeWriteError(`ear-reencrypt-verify-failed: ${check.message}`);
  }
  return {
    bytes: out,
    sha256: createHash('sha256').update(out).digest('hex'),
  };
}

/**
 * Encrypt a plain HBAM7 .fmp12 buffer into a valid HBAMe (Encryption at Rest) buffer.
 */
export function encryptPlainFmp12ToEar(
  plain: Buffer,
  earKey: string,
  opts?: { hint?: string; salt?: Buffer },
): Buffer {
  const header = inspectFmp12Header(plain);
  if (!header.valid || header.encrypted) {
    throw new NativeWriteError('Input must be a valid unencrypted HBAM7 .fmp12 buffer');
  }
  if (!earKey) {
    throw new NativeWriteError('EAR encryption key must be non-empty');
  }
  const salt = opts?.salt ? Buffer.from(opts.salt) : randomBytes(EAR_SALT_LENGTH);
  if (salt.length !== EAR_SALT_LENGTH) {
    throw new NativeWriteError('EAR salt must be 16 bytes');
  }
  const aesKey = deriveEarKey(earKey, salt);
  const sizedPlain = ensureEarSectorCapacity(plain);
  const out = Buffer.alloc(sizedPlain.length);
  sizedPlain.copy(out, 0, 0, BLOCK_SIZE);
  out.write('HBAMe', 15, 'latin1');
  out.fill(0, 20, EAR_SALT_OFFSET);
  if (opts?.hint) {
    const hintBuf = Buffer.from(opts.hint.slice(0, 96), 'utf16le');
    hintBuf.copy(out, 20, 0, Math.min(hintBuf.length, EAR_SALT_OFFSET - 20));
  }
  salt.copy(out, EAR_SALT_OFFSET);

  const fullSectors = Math.floor(sizedPlain.length / BLOCK_SIZE);
  for (let s = 1; s < fullSectors; s++) {
    const base = s * BLOCK_SIZE;
    const encSec = encryptSector(sizedPlain.subarray(base, base + BLOCK_SIZE), aesKey);
    encSec.copy(out, base);
  }
  const tailStart = fullSectors * BLOCK_SIZE;
  if (tailStart < sizedPlain.length) {
    sizedPlain.copy(out, tailStart, tailStart);
  }

  const check = verifyEarKey(bufferSource(out), earKey);
  if (!check.ok) {
    throw new NativeWriteError(`ear-encrypt-verify-failed: ${check.message}`);
  }
  return out;
}
