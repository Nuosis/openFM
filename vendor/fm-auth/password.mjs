// FileMaker's hosted-account and RCLogin primitives. See docs/server-authentication.md.
import { pbkdf2Sync, timingSafeEqual } from 'node:crypto';
import decomposition from './password-decomposition.json' with { type: 'json' };

const FIXED = Buffer.from('46696c654d616b65722c20496e632e00ca3c2390a55b7174b61df5b26d00', 'hex');

// HashDecompose is a legacy UTF-16-unit transform, not whole-string Unicode NFD.
// A combining unit at the beginning can differ from the same unit after text.
export function decomposePassword(password) {
  const parts = [];
  let nonempty = false;
  for (let i = 0; i < password.length; i++) {
    const unit = password.charCodeAt(i);
    const mapped = (nonempty ? decomposition.following : decomposition.leading)[unit];
    const part = mapped ? String.fromCharCode(...mapped) : password[i];
    parts.push(part);
    if (part.length) nonempty = true;
  }
  return parts.join('');
}

export function passwordHash(password, salt) {
  if (salt.length !== 10) throw new Error('FileMaker password salt must be 10 bytes');
  const bytes = Buffer.from(decomposePassword(password), 'utf16le').swap16();
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= FIXED[i % FIXED.length];
  try {
    return pbkdf2Sync(bytes, salt, 1, 20, 'sha1');
  } finally {
    bytes.fill(0);
  }
}

// RCLogin uses an unsigned decimal seed, the file's modification token minus
// the open-reply value minus one, and the first ten bytes of the connection key.
export function connectionPasswordHash(connectionKey, modified, openValue = 0) {
  if (connectionKey.length !== 16) throw new Error('FileMaker connection key must be 16 bytes');
  const seed = (modified + ~openValue) >>> 0;
  return passwordHash(String(seed), connectionKey.subarray(0, 10));
}

// DBPassword::Read accepts the 31-byte form and a checked extension whose
// length comes from the second hash byte. Reject malformed stored verifiers.
export function validVerifier(verifier) {
  if (verifier.length < 31 || verifier.length > 62 || verifier[0] !== 1) return false;
  if (verifier.length === 31) return true;
  const count = verifier[12] & 0x1f;
  if (verifier.length !== 31 + count) return false;
  for (let i = 0; i < count; i++) {
    if (verifier[31 + i] !== (verifier[11 + i] ^ verifier[1 + i])) return false;
  }
  return true;
}

export function verifyPassword(password, verifier) {
  if (!validVerifier(verifier)) return false;
  const hash = passwordHash(password, verifier.subarray(1, 11));
  try {
    return timingSafeEqual(hash, verifier.subarray(11, 31));
  } finally {
    hash.fill(0);
  }
}

// The native routine is symmetric: XOR a derived stream with the payload.
export function obscureBytes(data, connectionKey, hash) {
  if (connectionKey.length !== 16 || hash.length !== 20) throw new Error('Invalid FileMaker connection key or password hash size');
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
