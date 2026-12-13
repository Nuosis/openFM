// Server-level administrator credentials (scrypt, 0600 file), HS256 JWT bearer tokens with server-side revocation,
// and rate-limiting + lockout for /fmi/admin/api/v2.
//
// Security invariants:
//  - Fail closed when credentials file is absent, unreadable, symlinked, multi-linked, foreign-owned, or group/world-readable.
//  - Plaintext passwords never stored or logged.
//  - Constant-time username & scrypt password verification (always runs scrypt even on unknown username).
//  - Ephemeral per-process 256-bit HMAC key for HS256 JWTs + bounded jti registry for immediate revocation.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';

export interface AdminCredentialsRecord {
  readonly version: 1;
  readonly username: string;
  readonly kdf: 'scrypt';
  readonly scrypt: { readonly N: number; readonly r: number; readonly p: number; readonly keylen: number };
  readonly salt: string;
  readonly hash: string;
  readonly updatedAt: string;
}

export type AdminCredentialsLoadResult =
  | { readonly ok: true; readonly record: AdminCredentialsRecord }
  | { readonly ok: false; readonly reason: string };

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const HEX_RE = /^[0-9a-f]+$/i;
const USERNAME_RE = /^[A-Za-z0-9._@-]{1,128}$/;

export function validateAdminUsername(username: string): string {
  const trimmed = username.trim();
  if (!USERNAME_RE.test(trimmed)) {
    throw new Error('admin username must be 1-128 characters (letters, digits, ., _, @, -)');
  }
  return trimmed;
}

export function hashAdminPassword(password: string, saltHex?: string): {
  salt: string;
  hash: string;
  scrypt: { N: number; r: number; p: number; keylen: number };
} {
  if (typeof password !== 'string' || password.length < 8 || password.length > 512) {
    throw new Error('admin password must be 8-512 characters');
  }
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : randomBytes(32);
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return {
    salt: salt.toString('hex'),
    hash: derived.toString('hex'),
    scrypt: { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, keylen: SCRYPT_KEYLEN },
  };
}

export function createAdminCredentialsRecord(username: string, password: string): AdminCredentialsRecord {
  const cleanUser = validateAdminUsername(username);
  const { salt, hash, scrypt } = hashAdminPassword(password);
  return {
    version: 1,
    username: cleanUser,
    kdf: 'scrypt',
    scrypt,
    salt,
    hash,
    updatedAt: new Date().toISOString(),
  };
}

/** Atomically write an admin credentials file with 0600 permissions, refusing symlinks. */
export function writeAdminCredentialsFile(filePath: string, username: string, password: string): AdminCredentialsRecord {
  const record = createAdminCredentialsRecord(username, password);
  const parentDir = dirname(filePath);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const parentSt = lstatSync(parentDir);
  if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    throw new Error(`admin credentials parent directory is not a real directory: ${parentDir}`);
  }
  const realParent = realpathSync(parentDir);
  try {
    const existing = lstatSync(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`refusing to overwrite non-regular admin credentials target: ${filePath}`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }

  const tmpPath = join(realParent, `.admin-creds-${randomBytes(12).toString('hex')}.tmp`);
  const payload = Buffer.from(JSON.stringify(record, null, 2) + '\n', 'utf8');
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(tmpPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
    fchmodSync(fd, 0o600);
    let offset = 0;
    while (offset < payload.length) {
      const n = writeSync(fd, payload, offset, payload.length - offset, offset);
      if (n <= 0) throw new Error('short write while writing admin credentials');
      offset += n;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (!renamed) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
  return record;
}

/** Load and validate the admin credentials file. Always fails closed on any structural or permission defect. */
export function loadAdminCredentialsFile(filePath: string): AdminCredentialsLoadResult {
  let fd: number | undefined;
  try {
    const diskSt = lstatSync(filePath);
    if (diskSt.isSymbolicLink() || !diskSt.isFile()) {
      return { ok: false, reason: 'not-regular-file' };
    }
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.ino !== diskSt.ino || st.dev !== diskSt.dev) {
      return { ok: false, reason: 'invalid-inode' };
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      return { ok: false, reason: 'foreign-owner' };
    }
    if ((st.mode & 0o077) !== 0) {
      return { ok: false, reason: 'insecure-permissions' };
    }
    if (st.size <= 0 || st.size > 16_384) {
      return { ok: false, reason: 'invalid-size' };
    }
    const raw = readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      typeof parsed.username !== 'string' ||
      !USERNAME_RE.test(parsed.username) ||
      parsed.kdf !== 'scrypt' ||
      typeof parsed.salt !== 'string' ||
      typeof parsed.hash !== 'string' ||
      !HEX_RE.test(parsed.salt) ||
      !HEX_RE.test(parsed.hash) ||
      parsed.salt.length < 32 ||
      parsed.hash.length < 64 ||
      !parsed.scrypt ||
      typeof parsed.scrypt !== 'object'
    ) {
      return { ok: false, reason: 'malformed-record' };
    }
    const sc = parsed.scrypt as Record<string, unknown>;
    const N = Number(sc.N);
    const r = Number(sc.r);
    const p = Number(sc.p);
    const keylen = Number(sc.keylen);
    if (
      !Number.isInteger(N) || N < 16384 || N > 131072 || (N & (N - 1)) !== 0 ||
      !Number.isInteger(r) || r < 1 || r > 16 ||
      !Number.isInteger(p) || p < 1 || p > 4 ||
      !Number.isInteger(keylen) || keylen !== parsed.hash.length / 2 || keylen < 32 || keylen > 64
    ) {
      return { ok: false, reason: 'invalid-scrypt-params' };
    }
    return {
      ok: true,
      record: {
        version: 1,
        username: parsed.username,
        kdf: 'scrypt',
        scrypt: { N, r, p, keylen },
        salt: parsed.salt,
        hash: parsed.hash,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      },
    };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return { ok: false, reason: code === 'ENOENT' ? 'uninitialized' : 'load-failed' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Verify admin username + password in constant time (always runs scrypt). */
export function verifyAdminCredentials(record: AdminCredentialsRecord, username: string, password: string): boolean {
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 256 || password.length > 512) {
    return false;
  }
  const userMatch = timingSafeStringEqual(username, record.username);
  const saltBuf = Buffer.from(record.salt, 'hex');
  const expectedBuf = Buffer.from(record.hash, 'hex');
  const derived = scryptSync(password, saltBuf, record.scrypt.keylen, {
    N: record.scrypt.N,
    r: record.scrypt.r,
    p: record.scrypt.p,
    maxmem: SCRYPT_MAXMEM,
  });
  const passMatch = derived.length === expectedBuf.length && timingSafeEqual(derived, expectedBuf);
  return userMatch && passMatch;
}

export interface IssuedAdminToken {
  readonly token: string;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly username: string;
}

export interface VerifiedAdminToken {
  readonly username: string;
  readonly jti: string;
  readonly expiresAtMs: number;
}

interface ActiveTokenEntry {
  readonly username: string;
  readonly expiresAtMs: number;
  lastSeenMs: number;
}

const JWT_HEADER_B64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

export class AdminTokenStore {
  private readonly secret: Buffer;
  private readonly ttlMs: number;
  private readonly maxTokens: number;
  private readonly active = new Map<string, ActiveTokenEntry>();

  constructor(opts: { ttlMs: number; maxTokens: number }) {
    this.secret = randomBytes(32);
    this.ttlMs = opts.ttlMs;
    this.maxTokens = opts.maxTokens;
  }

  private sweep(now: number): void {
    for (const [k, v] of this.active) {
      if (now >= v.expiresAtMs) this.active.delete(k);
    }
  }

  private ensureRoom(now: number): void {
    if (this.active.size < this.maxTokens) return;
    this.sweep(now);
    if (this.active.size >= this.maxTokens) {
      let oldestKey: string | undefined;
      let oldestSeen = Infinity;
      for (const [k, v] of this.active) {
        if (v.lastSeenMs < oldestSeen) {
          oldestSeen = v.lastSeenMs;
          oldestKey = k;
        }
      }
      if (oldestKey) this.active.delete(oldestKey);
    }
  }

  private sign(signingInput: string): Buffer {
    return createHmac('sha256', this.secret).update(signingInput).digest();
  }

  issue(username: string): IssuedAdminToken {
    const now = Date.now();
    this.ensureRoom(now);
    const expiresAtMs = now + this.ttlMs;
    const jti = randomBytes(16).toString('base64url');
    const payload = {
      iss: 'openfm',
      sub: username,
      jti,
      iat: Math.floor(now / 1000),
      exp: Math.floor(expiresAtMs / 1000),
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
    const sigB64 = this.sign(signingInput).toString('base64url');
    const token = `${signingInput}.${sigB64}`;
    this.active.set(digest(jti), { username, expiresAtMs, lastSeenMs: now });
    return {
      token,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      username,
    };
  }

  private parseVerified(token: string): { username: string; jti: string; expSec: number } | undefined {
    if (typeof token !== 'string' || token.length < 32 || token.length > 2048) return undefined;
    const parts = token.split('.');
    if (parts.length !== 3) return undefined;
    const [hdrB64, payB64, sigB64] = parts;
    if (!hdrB64 || !payB64 || !sigB64) return undefined;
    const expectedSig = this.sign(`${hdrB64}.${payB64}`);
    let presentedSig: Buffer;
    try {
      presentedSig = Buffer.from(sigB64, 'base64url');
    } catch {
      return undefined;
    }
    if (presentedSig.length !== expectedSig.length || !timingSafeEqual(presentedSig, expectedSig)) {
      return undefined;
    }
    try {
      const hdr = JSON.parse(Buffer.from(hdrB64, 'base64url').toString('utf8')) as Record<string, unknown>;
      if (hdr.alg !== 'HS256' || hdr.typ !== 'JWT') return undefined;
      const pay = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8')) as Record<string, unknown>;
      if (
        pay.iss !== 'openfm' ||
        typeof pay.sub !== 'string' ||
        typeof pay.jti !== 'string' ||
        typeof pay.exp !== 'number' ||
        !Number.isFinite(pay.exp)
      ) {
        return undefined;
      }
      return { username: pay.sub, jti: pay.jti, expSec: pay.exp };
    } catch {
      return undefined;
    }
  }

  verify(token: string | undefined): VerifiedAdminToken | undefined {
    if (!token) return undefined;
    const parsed = this.parseVerified(token);
    if (!parsed) return undefined;
    const now = Date.now();
    const key = digest(parsed.jti);
    const entry = this.active.get(key);
    if (!entry) return undefined;
    if (now >= entry.expiresAtMs || now >= parsed.expSec * 1000) {
      this.active.delete(key);
      return undefined;
    }
    entry.lastSeenMs = now;
    return { username: entry.username, jti: parsed.jti, expiresAtMs: entry.expiresAtMs };
  }

  revoke(token: string | undefined): boolean {
    if (!token) return false;
    const parsed = this.parseVerified(token);
    if (!parsed) return false;
    return this.active.delete(digest(parsed.jti));
  }

  revokeAll(): void {
    this.active.clear();
  }
}

export class AdminAuthLimiter {
  private readonly ipHits = new Map<string, number[]>();
  private readonly userState = new Map<string, { consecutive: number; lockedUntil: number }>();
  private globalConsecutive = 0;
  private globalLockedUntil = 0;
  private readonly perMinute: number;
  private readonly lockoutFailures: number;
  private readonly lockoutMs: number;

  constructor(opts: { perMinute: number; lockoutFailures: number; lockoutMs: number }) {
    this.perMinute = opts.perMinute;
    this.lockoutFailures = opts.lockoutFailures;
    this.lockoutMs = opts.lockoutMs;
  }

  blocked(remoteIp: string, username?: string): number {
    const now = Date.now();
    let waitSec = 0;
    const ipList = (this.ipHits.get(remoteIp) ?? []).filter((t) => now - t < 60_000);
    if (ipList.length === 0) this.ipHits.delete(remoteIp);
    else this.ipHits.set(remoteIp, ipList);
    if (ipList.length >= this.perMinute) {
      waitSec = Math.max(waitSec, Math.ceil((60_000 - (now - ipList[0])) / 1000));
    }
    if (this.globalLockedUntil > now) {
      waitSec = Math.max(waitSec, Math.ceil((this.globalLockedUntil - now) / 1000));
    }
    if (username) {
      const st = this.userState.get(username.toLowerCase());
      if (st && st.lockedUntil > now) {
        waitSec = Math.max(waitSec, Math.ceil((st.lockedUntil - now) / 1000));
      }
    }
    return waitSec;
  }

  recordFailure(remoteIp: string, username?: string): void {
    const now = Date.now();
    const list = (this.ipHits.get(remoteIp) ?? []).filter((t) => now - t < 60_000);
    list.push(now);
    this.ipHits.set(remoteIp, list.slice(-this.perMinute * 2));
    if (this.ipHits.size > 10_000) this.ipHits.delete(this.ipHits.keys().next().value!);

    this.globalConsecutive += 1;
    if (this.globalConsecutive >= this.lockoutFailures * 3) {
      this.globalLockedUntil = now + this.lockoutMs;
      this.globalConsecutive = 0;
    }

    if (username) {
      const key = username.toLowerCase();
      const st = this.userState.get(key) ?? { consecutive: 0, lockedUntil: 0 };
      st.consecutive += 1;
      if (st.consecutive >= this.lockoutFailures) {
        st.lockedUntil = now + this.lockoutMs;
        st.consecutive = 0;
      }
      this.userState.set(key, st);
      if (this.userState.size > 1000) this.userState.delete(this.userState.keys().next().value!);
    }
  }

  recordSuccess(username: string): void {
    this.userState.delete(username.toLowerCase());
    this.globalConsecutive = 0;
  }
}
