// authenticate(snapshot, credentials) -> Principal, against the file's own local accounts.
import type { Snapshot } from '../native/snapshot.ts';
import type { Node } from '../../vendor/fmp12-reader/src/index.ts';
import { accountNamesEqual } from './account-name.ts';
import { decodeAccountStatus, type AccountStatus } from './account-status.ts';
import { DUMMY_VERIFIER, validVerifier, verifyPassword } from './password.ts';
import { extendedPrivilege, recordProfile, type Profile } from './policy.ts';
import { designGrants } from './presentation-policy.ts';

export interface Credentials {
  account: string;
  secret: string;
}

export interface Principal {
  database: string;
  /** Generation the principal was authenticated against; reauthentication happens per request. */
  generation: number;
  accountId: number;
  /** Canonical stored account name from the file's account catalog (for Get(AccountName) policy evaluation). */
  accountName?: string;
  privilegeSetId: number;
  /** Canonical stored privilege-set name from the file's catalog (for Get(AccountPrivilegeSetName)). */
  privilegeSetName?: string;
  profile: Exclude<Profile, { kind: 'unsupported' }>;
  /** The channel's extended privilege came from a development override, not from the file. */
  devOverride: boolean;
  /** Opened via loopback local-file mode (unhosted .fmp12): network extended privileges are not required. */
  localFileAccess?: boolean;
  /** Authenticated against a remote FileMaker Server over official HTTPS Data API / OData v4. */
  remoteHttp?: true;
  /** Channel the principal was admitted for; a principal is never reused across channels. */
  channel: Channel;
  /**
   * Client channel: the layout grant admitted at sign-in (raw k4 byte, from presentation-policy designGrants).
   * presentationAccess re-derives the grant on every use and refuses if it no longer matches.
   */
  layouts?: { kind: 'all-layouts'; raw: string; design: boolean };
}

/**
 * Failure reasons are for the audit log only. Clients always get the same 401, so the response does not reveal
 * whether an account exists, is disabled or lacks fmodata.
 */
export type AuthResult =
  | { ok: true; principal: Principal }
  | { ok: false; reason: string; fmCode: number; accountId?: number };

const GUEST = '[]';
const MAX_NAME = 256;
const MAX_PASSWORD = 512;

function serialId(v: Uint8Array | undefined): number | undefined {
  if (!v || v.length < 2 || v.length > 5 || v[0] !== v.length - 1) return undefined;
  let id = 0;
  for (const b of v.subarray(1)) id = id * 256 + b;
  return id;
}

/** Days since 0001-01-01 for a local calendar date, in the account-status decoder's counting. */
function dayNumber(now: Date): number {
  const d = new Date(0);
  d.setUTCFullYear(now.getFullYear(), now.getMonth(), now.getDate());
  d.setUTCHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 86_400_000) + 719_163;
}

/**
 * Which channel is signing in. 'odata' requires the fmodata extended privilege (S1). 'client' (the browser client and
 * client MCP tools) requires fmwebdirect or fmapp plus the CP0 layout-view rule (coordinator decision B7).
 */
export type Channel = 'odata' | 'client';

export interface AuthOptions {
  channel?: Channel;
  /** DEVELOPMENT ONLY, OData channel: treat [Full Access] as having fmodata (exactly true; audited). */
  devGrantFmodataToFullAccess?: boolean;
  /** DEVELOPMENT ONLY, client channel: treat [Full Access] as having fmwebdirect/fmapp (exactly true; audited). */
  devGrantClientToFullAccess?: boolean;
  /** Local unhosted file mode (loopback listener only): skip network-sharing extended-privilege gates. */
  localFileAccess?: boolean;
  now?: Date;
}

export function authenticate(snapshot: Snapshot, creds: Credentials, opts: AuthOptions = {}): AuthResult {
  if (!creds.account || creds.account.length > MAX_NAME || creds.secret.length > MAX_PASSWORD) {
    verifyPassword(creds.secret.slice(0, MAX_PASSWORD), DUMMY_VERIFIER);
    return { ok: false, reason: 'malformed-credentials', fmCode: 212 };
  }
  const sec = snapshot.security();
  const match = findAccount(snapshot, creds.account);
  if (!match) {
    verifyPassword(creds.secret, DUMMY_VERIFIER);
    return { ok: false, reason: 'unknown-account', fmCode: 212 };
  }
  const [accountId, node] = match;
  const verifier = node.kv.get(6);
  const verified = !!verifier && validVerifier(verifier) && verifyPassword(creds.secret, verifier);
  const type = node.kv.get(2);
  if (type && !(type.length === 1 && type[0] === 0)) return { ok: false, reason: 'external-account-unsupported', fmCode: 212, accountId };
  let status: AccountStatus;
  try {
    status = decodeAccountStatus(node.kv.get(10));
  } catch {
    return { ok: false, reason: 'undecodable-account-status', fmCode: 212, accountId };
  }
  // Native order (FMDeveloperTool 21.1.1, evidence/oracle/fmdt-auth-probe-two-file.jsonl): a disabled account answers
  // (210) whatever secret is supplied, so status is checked before the verifier. The verifier ran above either way.
  if (status.disabled) return { ok: false, reason: 'account-disabled', fmCode: 210, accountId };
  if (!verifier || !validVerifier(verifier)) return { ok: false, reason: 'malformed-verifier', fmCode: 212, accountId };
  if (!verified) return { ok: false, reason: 'wrong-password', fmCode: 212, accountId };
  if (status.mustChangePassword) return { ok: false, reason: 'password-change-required', fmCode: 211, accountId };
  const privilegeSetId = serialId(node.kv.get(11));
  const set = privilegeSetId === undefined ? undefined : sec.privilegeSets?.child(privilegeSetId);
  if (privilegeSetId === undefined || !set) return { ok: false, reason: 'no-privilege-set', fmCode: 9, accountId };
  const expiry = set.kv.get(12);
  if (expiry) {
    if (expiry.length !== 2) return { ok: false, reason: 'undecoded-password-expiry', fmCode: 9, accountId };
    const days = Buffer.from(expiry).readInt16BE();
    if (days && dayNumber(opts.now ?? new Date()) - status.days - days >= 0) return { ok: false, reason: 'password-expired', fmCode: 211, accountId };
  }
  const profile = recordProfile(set, snapshot);
  if (profile.kind === 'unsupported') return { ok: false, reason: `unsupported-policy:${profile.reason}`, fmCode: 9, accountId };
  let devOverride = false;
  const channel = opts.channel ?? 'odata';
  let layouts: Principal['layouts'];
  if (channel === 'client') {
    // The byte rule for layout viewing lives in one place: src/auth/presentation-policy.ts (CP1, W3).
    const grants = designGrants(set, privilegeSetId, snapshot);
    if (grants.layoutView !== 'all' || !grants.raw.k4) return { ok: false, reason: `unsupported-layout-policy:${grants.reason}`, fmCode: 9, accountId };
    layouts = { kind: 'all-layouts', raw: grants.raw.k4, design: grants.design };
  }
  const keywords = channel === 'client' ? ['fmwebdirect', 'fmapp'] : ['fmodata'];
  const grants = keywords.map((k) => extendedPrivilege(sec.extendedPrivileges, k, privilegeSetId));
  let localFileAccess = false;
  if (!grants.some((g) => g.granted)) {
    if (opts.localFileAccess === true) {
      localFileAccess = true;
    } else {
      const dev = channel === 'client' ? opts.devGrantClientToFullAccess === true : opts.devGrantFmodataToFullAccess === true;
      if (dev && privilegeSetId === 1 && profile.kind === 'all-records') devOverride = true;
      else return { ok: false, reason: grants.map((g) => (g.granted ? 'granted' : g.reason)).join('|'), fmCode: 9, accountId };
    }
  }
  const accountName = node.name ?? '';
  const privilegeSetName = set.name ?? '';
  return { ok: true, principal: { database: snapshot.database, generation: snapshot.generation.seq, accountId, accountName, privilegeSetId, privilegeSetName, profile, devOverride, ...(localFileAccess ? { localFileAccess: true } : {}), channel, ...(layouts ? { layouts } : {}) } };
}

/**
 * Privilege set of the named local account (native name matching), without verifying any credential. Used only to
 * decide whether FileMaker's failed-sign-in lockout applies: FMS 21 locked the 'reader' account after 4 failures but
 * never locked [Full Access] 'Admin' after 5 (oracle evidence/oracle/fms21 S1-01 rows 19-32, S1-02 rows 108-120).
 */
export function resolveAccount(snapshot: Snapshot, account: string): { accountId: number; privilegeSetId: number | undefined } | undefined {
  const match = findAccount(snapshot, account);
  return match ? { accountId: match[0], privilegeSetId: serialId(match[1].kv.get(11)) } : undefined;
}

/**
 * The single account-name resolution used by authentication and lockout. The guest account is never reachable by
 * name over Basic auth. FMS 21 matches account names ignoring case (native UTF-16 table) and Unicode normalisation
 * (NFD and NFC both sign in; oracle S1-02).
 */
function findAccount(snapshot: Snapshot, account: string): [number, Node] | undefined {
  const wanted = account.normalize('NFC');
  return (snapshot.security().accounts?.numbered() ?? []).find(([, n]) => n.name !== GUEST && accountNamesEqual((n.name ?? '').normalize('NFC'), wanted)) as [number, Node] | undefined;
}

/**
 * Classify an Authorization header as FileMaker Server 21 does (oracle S1-02): absent, Digest, "Basic" without a
 * credential, undecodable base64 or a blank account -> unsupported (-1006); another scheme or a bare token -> treated as
 * failed credentials (212); "basic" in any letter case -> credentials.
 */
export type AuthHeader = { kind: 'unsupported' } | { kind: 'invalid' } | { kind: 'basic'; creds: Credentials };
export function classifyAuthorization(header: string | undefined): AuthHeader {
  if (!header || !header.trim()) return { kind: 'unsupported' };
  if (header.length > 2048) return { kind: 'invalid' };
  const m = /^(\S+)(?:\s+(.*))?$/s.exec(header.trim());
  const scheme = (m?.[1] ?? '').toLowerCase();
  if (scheme === 'digest') return { kind: 'unsupported' };
  if (scheme !== 'basic') return { kind: 'invalid' };
  const b64 = (m?.[2] ?? '').trim();
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { kind: 'unsupported' };
  const decoded = Buffer.from(b64, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  // FMS 21 answers a Basic credential without ':' as a wrong account/password (212), oracle r0/S1-02 row 102.
  if (colon < 0) return { kind: 'invalid' };
  const account = decoded.slice(0, colon);
  if (!account) return { kind: 'unsupported' };
  return { kind: 'basic', creds: Object.fromEntries([['account', account], ['secret', decoded.slice(colon + 1)]]) as unknown as Credentials };
}

/** Parse an Authorization header. Returns undefined for anything that is not a well-formed Basic credential. */
export function parseBasic(header: string | undefined): Credentials | undefined {
  if (!header || header.length > 2048) return undefined;
  const m = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(header.trim());
  if (!m) return undefined;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  if (decoded.includes('�')) return undefined;
  const colon = decoded.indexOf(':');
  if (colon <= 0) return undefined;
  return { account: decoded.slice(0, colon), secret: decoded.slice(colon + 1) };
}
