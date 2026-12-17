// Standard .fmp12 account verifier primitives (PBKDF2-SHA1 with Unicode NFD normalization).
import { pbkdf2Sync, timingSafeEqual } from 'node:crypto';

const VERIFIER_MASK = Buffer.from('46696c654d616b65722c20496e632e00ca3c2390a55b7174b61df5b26d00', 'hex');

// Per-UTF-16-code-unit Unicode NFD decomposition excluding Hangul syllables (U+AC00..U+D7A3),
// which .fmp12 account verifiers preserve composed.
export function decomposePassword(password) {
  let out = '';
  for (let i = 0; i < password.length; i++) {
    const unit = password.charCodeAt(i);
    if (unit >= 0xac00 && unit <= 0xd7a3) {
      out += password[i];
    } else {
      out += password[i].normalize('NFD');
    }
  }
  return out;
}

export function passwordHash(password, salt) {
  if (salt.length !== 10) throw new Error('Account verifier salt must be 10 bytes');
  const bytes = Buffer.from(decomposePassword(password), 'utf16le').swap16();
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= VERIFIER_MASK[i % VERIFIER_MASK.length];
  try {
    return pbkdf2Sync(bytes, salt, 1, 20, 'sha1');
  } finally {
    bytes.fill(0);
  }
}

// Stored verifiers use a 31-byte base form plus an optional checked extension.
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
