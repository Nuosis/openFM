// Value encoding for the P5 writer prototype.
// Contract: docs/format-write-contract.md §5 (record values).
// Stored field values are text (numbers/dates as typed) encoded with SCSU and XOR 0x5A.
// This encoder emits only the SCSU single-byte default-window subset, which is byte-identical to
// Latin-1: anything that would need SCSU window switches is rejected rather than guessed.

import { decodeTextExact } from '../../vendor/fmp12-reader/src/scsu.ts';
import { NativeWriteError } from './blocks.ts';

const XOR = 0x5a;

/**
 * Encodes text verbatim as FileMaker stores it in SCSU single-byte mode (XOR 0x5A).
 * Newline contract (S1P-11): CR (0x0D), LF (0x0A) and CRLF (0x0D 0x0A) are preserved verbatim — never
 * rewritten — matching FMS 21.1.1 OData reads, vendor decodeTextExact, and FMDeveloperTool 21.1.1 --recover
 * round-trip observations.
 */
export function encodeText(text: string): Buffer {
  const out = Buffer.alloc(text.length);
  let n = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    const plain = c === 0x09 || c === 0x0a || c === 0x0d || (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff);
    if (!plain) throw new NativeWriteError(`character U+${c.toString(16).padStart(4, '0')} needs SCSU windows; not supported by the prototype`);
    out[n++] = c ^ XOR;
  }
  const bytes = out.subarray(0, n);
  // Round-trip through the record-value decoder: the stored bytes must read back identically.
  if (decodeTextExact(bytes) !== text) throw new NativeWriteError('encoded text does not round-trip through the reader');
  return bytes;
}

/** FileMaker number text: optional sign, digits, one decimal point. Exponents and locale separators are refused. */
export function checkNumberText(text: string): void {
  if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(text)) throw new NativeWriteError(`"${text}" is not a plain number literal`);
}

/**
 * Serial keys (record modification count at key 252, a table's last record id at [table] k0) are
 * [byte length][path integer]: 1 byte below 128, 2 bytes (10xxxxxx) below 16512, 3 bytes (110xxxxx) above.
 * Observed: Flicks key-252 values 01xx (236) and 0280..0283 xx (21); table k0 0119, 0281a6, 0287ff in Charts.
 * Increment by one is Draco::HBAbstractKey::IncrementSerialKey (static RE, 26.0.3 0x142c814 / 21.1.1 0x13dde48).
 * The length may grow (0x7f -> 0x80 adds a byte), which W2 handles as a variable-length edit.
 */
export function decodeSerialKey(value: Uint8Array): number {
  const len = value[0];
  if (len !== value.length - 1) throw new NativeWriteError('serial key length byte does not match');
  const b = value.subarray(1);
  if (len === 1 && b[0] < 0x80) return b[0];
  if (len === 2 && (b[0] & 0xc0) === 0x80) return 0x80 + ((b[0] & 0x3f) << 8) + b[1];
  if (len === 3 && (b[0] & 0xe0) === 0xc0) return 0x4080 + ((b[0] & 0x1f) << 16) + (b[1] << 8) + b[2];
  throw new NativeWriteError('unrecognised serial key encoding');
}

export function encodeSerialKey(n: number): Buffer {
  if (!Number.isInteger(n) || n < 0) throw new NativeWriteError(`bad serial value ${n}`);
  if (n < 0x80) return Buffer.of(1, n);
  if (n < 0x4080) return Buffer.of(2, 0x80 | ((n - 0x80) >> 8), (n - 0x80) & 0xff);
  if (n < 0x4080 + (1 << 21)) { const v = n - 0x4080; return Buffer.of(3, 0xc0 | (v >> 16), (v >> 8) & 0xff, v & 0xff); }
  throw new NativeWriteError(`serial value ${n} out of range`);
}

/** Key-252 increment (Draco::DBCursor::IncrementModCount: absent counts as KBegin = serial 0). */
export function incrementModCount(value: Uint8Array): Buffer {
  return encodeSerialKey(decodeSerialKey(value) + 1);
}

/** Inline value length limit used by the writer: the longest inline record value observed (Flicks). Longer values are refused. */
export const MAX_INLINE_VALUE = 228;

/**
 * Canonical encoding of a kv chunk with a one-byte key, as FileMaker writes record values (observed over
 * every record kv in Charts and Flicks): data length 1/2/4/6/8 -> opcodes 0x01..0x05, anything else 0x06 key len data.
 * `pop` sets the combined-pop form (opcode | 0xC0).
 */
export function encodeKv(key: number, data: Uint8Array, pop = false): Buffer {
  if (!Number.isInteger(key) || key < 0 || key > 255) throw new NativeWriteError(`kv key ${key} needs the wide form (not established)`);
  if (data.length === 0 || data.length > 255) throw new NativeWriteError(`kv data length ${data.length} not encodable inline`);
  const fixed: Record<number, number> = { 1: 0x01, 2: 0x02, 4: 0x03, 6: 0x04, 8: 0x05 };
  const op = fixed[data.length];
  const head = op ? Buffer.of(op, key) : Buffer.of(0x06, key, data.length);
  if (pop) head[0] |= 0xc0;
  return Buffer.concat([head, data]);
}
