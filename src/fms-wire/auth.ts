// FileMaker native RCLogin connection-seed obscuring and request encoder.
// Grounded in filemaker-reader/server/password.mjs and server/login.mjs.
// Never logs credentials; wipes all mutable secret buffers in finally blocks.
import { pbkdf2Sync } from 'node:crypto';
import decomposition from './data/password-decomposition.json' with { type: 'json' };
import { FmsWireError } from './errors.ts';
import { encodeTxHeader, FM_TX_OP, TxStackWriter, type TxHeaderFields } from './transactions.ts';

const FIXED = Buffer.from('46696c654d616b65722c20496e632e00ca3c2390a55b7174b61df5b26d00', 'hex');

interface DecompTable {
  leading: Record<string, number[]>;
  following: Record<string, number[]>;
}
const DECOMP = decomposition as unknown as DecompTable;

/** Legacy FileMaker UTF-16-unit password [PII:PASSWORD:33] (not generic Unicode NFD). */
export function decomposePassword(password: string): string {
  const parts: string[] = [];
  let nonempty = false;
  for (let i = 0; i < password.length; i++) {
    const unit = password.charCodeAt(i);
    const mapped = (nonempty ? DECOMP.following : DECOMP.leading)[String(unit)];
    const part = mapped ? String.fromCharCode(...mapped) : password[i];
    parts.push(part);
    if (part.length) nonempty = true;
  }
  return parts.join('');
}

export function filemakerPasswordHash(password: string, salt: Buffer): Buffer {
  if (salt.length !== 10) {
    throw new FmsWireError('protocol-malformed', 'FileMaker password salt must be 10 bytes');
  }
  const bytes = Buffer.from(decomposePassword(password), 'utf16le').swap16();
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= FIXED[i % FIXED.length];
  try {
    return pbkdf2Sync(bytes, salt, 1, 20, 'sha1');
  } finally {
    bytes.fill(0);
  }
}

/** RCLogin connection hash: unsigned decimal seed (modified + ~openValue) >>> 0, salted by connectionKey[0..10]. */
export function connectionPasswordHash(connectionKey: Buffer, modified: number, openValue = 0): Buffer {
  if (connectionKey.length !== 16) {
    throw new FmsWireError('protocol-malformed', 'FileMaker connection key must be 16 bytes');
  }
  const seed = ((modified + ~openValue) >>> 0);
  return filemakerPasswordHash(String(seed), connectionKey.subarray(0, 10));
}

/** Symmetric XOR obscuring stream used by RCLogin fields. */
export function obscureBytes(data: Uint8Array, connectionKey: Buffer, hash: Buffer): Buffer {
  if (connectionKey.length !== 16 || hash.length !== 20) {
    throw new FmsWireError('protocol-malformed', 'Invalid FileMaker connection key or hash length');
  }
  const output = Buffer.from(data);
  if (!output.length) return output;
  const stream = pbkdf2Sync(hash, connectionKey, 1, output.length, 'sha1');
  try {
    for (let i = 0; i < output.length; i++) output[i] ^= stream[i];
    return output;
  } finally {
    stream.fill(0);
  }
}

/**
 * SCSU encoder for RCLogin credential strings:
 * - Pure ASCII (0x20..0x7f) encodes directly as single bytes (valid SCSU default window).
 * - Strings containing non-ASCII or control characters switch to SCSU Unicode mode (0x0f + UTF-16BE),
 *   inserting UQU (0xf0) before any UTF-16 code unit whose high byte falls in 0xe0..0xf2 (Unicode-mode commands).
 */
export function encodeScsuCredential(text: string): Buffer {
  let asciiOnly = true;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7f) {
      asciiOnly = false;
      break;
    }
  }
  if (asciiOnly) return Buffer.from(text, 'ascii');
  let extraQuotes = 0;
  for (let i = 0; i < text.length; i++) {
    const hi = (text.charCodeAt(i) >>> 8) & 0xff;
    if (hi >= 0xe0 && hi <= 0xf2) extraQuotes++;
  }
  const out = Buffer.allocUnsafe(1 + text.length * 2 + extraQuotes);
  let p = 0;
  out[p++] = 0x0f; // SCSU SCU (switch to Unicode mode)
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    const hi = (unit >>> 8) & 0xff;
    const lo = unit & 0xff;
    if (hi >= 0xe0 && hi <= 0xf2) out[p++] = 0xf0; // SCSU UQU (quote single UTF-16 unit)
    out[p++] = hi;
    out[p++] = lo;
  }
  return out;
}

export interface EncodeRcLoginParams {
  header: TxHeaderFields;
  fileId: number;
  connectionKey: Buffer;
  modified: number;
  openValue: number;
  account: string;
  password: string;
  extension?: string;
  version?: number;
  flags?: number;
  sessionId?: number;
}

/**
 * Encode an RCLogin (0x50) transaction matching the inverse of filemaker-reader/server/login.mjs.
 * Note: exact field order for real FMS 21/26 must be confirmed by Packet 1A live probe before Phase 1B admission.
 */
export function encodeRcLoginRequest(p: EncodeRcLoginParams): Buffer {
  const version = p.version ?? 8;
  const hash = connectionPasswordHash(p.connectionKey, p.modified, p.openValue);
  const encText = (s: string): Buffer => {
    const raw = encodeScsuCredential(s);
    try {
      // FileMaker's RCTransaction::PopEncrypt runs Encrypt_ObscureBytes then SCSUExpand, which unmasks XOR 0x5a.
      for (let i = 0; i < raw.length; i++) raw[i] ^= 0x5a;
      return obscureBytes(raw, p.connectionKey, hash);
    } finally {
      raw.fill(0);
    }
  };
  try {
    const accountEnc = encText(p.account);
    const passwordEnc = encText(p.password);
    const extensionEnc = encText(p.extension ?? 'fmapp');
    const w = new TxStackWriter().raw(encodeTxHeader({ ...p.header, op: FM_TX_OP.RCLogin, fileId: p.fileId }));
    // Push in reverse order of LoginStack pop order:
    if (version > 7) w.u32(p.sessionId ?? 0);
    if (version > 6) w.u16(p.flags ?? 0);
    w.u8(0); // passwordChange = false
    for (let i = 0; i < 5; i++) w.field(Buffer.alloc(0)); // trailing metadata fields
    w.u16(version);
    w.raw(Buffer.alloc(0)).u16(0); // externalAuth (length 0)
    w.field(extensionEnc);
    w.field(passwordEnc);
    w.field(accountEnc);
    for (let i = 0; i < 5; i++) w.field(Buffer.alloc(0)); // leading metadata fields
    w.u8(0); // loginType = 0 (native FileMaker account)
    w.u32(p.fileId);
    return w.done();
  } finally {
    hash.fill(0);
  }
}
