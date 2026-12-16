// Remote FMS-authenticated principal derivation from native security subtrees ([23,1,5], [23,2,5], [23,3,5]).
// FileMaker Server itself already verified the credential via RCLogin (0x50) and returned `accountKey`;
// this module maps that authenticated account to openFM's Principal + client presentation/record policies.
import { pathInt, type Node } from '../../vendor/fmp12-reader/src/index.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import { accountNamesEqual } from './account-name.ts';
import { decodeAccountStatus } from './account-status.ts';
import type { Principal } from './accounts.ts';
import { extendedPrivilege, recordProfile } from './policy.ts';
import { designGrants } from './presentation-policy.ts';

function serialId(v: Uint8Array | undefined): number | undefined {
  if (!v || v.length < 2 || v.length > 5 || v[0] !== v.length - 1) return undefined;
  let id = 0;
  for (const b of v.subarray(1)) id = id * 256 + b;
  return id;
}

/** Decode the HBAbstractKey returned by RCLogin (e.g. 01 04 -> account id 4). */
export function decodeAccountKeyId(accountKey: Uint8Array): number | undefined {
  if (accountKey.length < 2) return undefined;
  const len = accountKey[0];
  if (1 + len > accountKey.length) return undefined;
  return pathInt(accountKey.subarray(1, 1 + len));
}

function findAccountEntry(accounts: Node | undefined, accountName: string, accountKey: Uint8Array): [number, Node] | undefined {
  if (!accounts) return undefined;
  const keyId = decodeAccountKeyId(accountKey);
  if (keyId !== undefined) {
    const byId = accounts.child(keyId);
    if (byId) return [keyId, byId];
  }
  for (const [id, node] of accounts.numbered()) {
    const stored = node.text(16);
    if (stored !== undefined && accountNamesEqual(stored, accountName)) return [id, node];
  }
  return undefined;
}

export type RemotePrincipalResult =
  | { ok: true; principal: Principal }
  | { ok: false; reason: string; fmCode: number };

/**
 * Derive an openFM client-channel Principal for an account that FileMaker Server authenticated via RCLogin.
 * Fails closed when the security catalog or privilege set cannot be decoded.
 */
export function buildRemotePrincipal(
  snapshot: ReadSnapshot,
  accountName: string,
  accountKey: Uint8Array,
): RemotePrincipalResult {
  const sec = snapshot.security();
  const match = findAccountEntry(sec.accounts, accountName, accountKey);
  if (!match) {
    return { ok: false, reason: 'remote-account-not-found-in-catalog', fmCode: 9 };
  }
  const [accountId, node] = match;
  const privilegeSetId = serialId(node.kv.get(11));
  const set = privilegeSetId === undefined ? undefined : sec.privilegeSets?.child(privilegeSetId);
  if (privilegeSetId === undefined || !set) {
    return { ok: false, reason: 'remote-privilege-set-missing', fmCode: 9 };
  }
  const profile = recordProfile(set, snapshot);
  if (profile.kind === 'unsupported') {
    return { ok: false, reason: `unsupported-policy:${profile.reason}`, fmCode: 9 };
  }
  const grants = designGrants(set, privilegeSetId, snapshot);
  if (grants.layoutView !== 'all' || !grants.raw.k4) {
    return { ok: false, reason: `unsupported-layout-policy:${grants.reason ?? 'unknown'}`, fmCode: 9 };
  }
  return {
    ok: true,
    principal: {
      database: snapshot.database,
      generation: snapshot.generation.seq,
      accountId,
      accountName: node.name ?? accountName,
      privilegeSetId,
      privilegeSetName: set.name ?? '',
      profile,
      devOverride: false,
      channel: 'client',
      layouts: {
        kind: 'all-layouts',
        raw: grants.raw.k4,
        design: grants.design,
      },
    },
  };
}

function bytesSame(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isExternalType(v: Uint8Array | undefined): boolean {
  return !!v && !(v.length === 1 && v[0] === 0);
}

function dayNumber(now: Date): number {
  const d = new Date(0);
  d.setUTCFullYear(now.getFullYear(), now.getMonth(), now.getDate());
  d.setUTCHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 86_400_000) + 719_163;
}

export type PrincipalReconcileResult =
  | { ok: true; principal: Principal }
  | { ok: false; reason: string };

/**
 * Re-derive a committing caller's Principal after a security-catalog mutation ([23]).
 * Returns `{ ok: false, reason }` whenever the caller's account was deleted, disabled, forced to change
 * password, changed authentication type or password verifier, lost its channel extended privilege, or
 * moved to a privilege set not admitted for the channel — in which case the caller binding MUST be revoked.
 * Otherwise returns a rebuilt Principal reflecting the account's new privilege set and grants.
 */
export function reconcilePrincipalAfterSecurityChange(
  beforeSnap: ReadSnapshot,
  afterSnap: ReadSnapshot,
  principal: Principal,
  opts: { readonly remote: boolean; readonly now?: Date },
): PrincipalReconcileResult {
  const beforeSec = beforeSnap.security();
  const afterSec = afterSnap.security();
  const beforeAcct = beforeSec.accounts?.child(principal.accountId);
  const afterAcct = afterSec.accounts?.child(principal.accountId);
  if (!afterAcct) return { ok: false, reason: 'account-deleted' };

  let status;
  try {
    status = decodeAccountStatus(afterAcct.kv.get(10));
  } catch {
    return { ok: false, reason: 'undecodable-account-status' };
  }
  if (status.disabled) return { ok: false, reason: 'account-disabled' };
  if (status.mustChangePassword) return { ok: false, reason: 'password-change-required' };

  if (beforeAcct) {
    if (isExternalType(beforeAcct.kv.get(2)) !== isExternalType(afterAcct.kv.get(2))) {
      return { ok: false, reason: 'account-auth-type-changed' };
    }
    if (!bytesSame(beforeAcct.kv.get(6), afterAcct.kv.get(6))) {
      return { ok: false, reason: 'account-credentials-changed' };
    }
  }

  const privilegeSetId = serialId(afterAcct.kv.get(11));
  const set = privilegeSetId === undefined ? undefined : afterSec.privilegeSets?.child(privilegeSetId);
  if (privilegeSetId === undefined || !set) return { ok: false, reason: 'privilege-set-missing' };

  const expiry = set.kv.get(12);
  if (expiry) {
    if (expiry.length !== 2) return { ok: false, reason: 'undecoded-password-expiry' };
    const days = Buffer.from(expiry).readInt16BE();
    if (days && dayNumber(opts.now ?? new Date()) - status.days - days >= 0) {
      return { ok: false, reason: 'password-expired' };
    }
  }

  const devOverride = principal.devOverride && privilegeSetId === 1;
  const localFileAccess = principal.localFileAccess === true;
  if (principal.channel === 'client') {
    const extOk = ['fmwebdirect', 'fmapp'].some((k) => extendedPrivilege(afterSec.extendedPrivileges, k, privilegeSetId).granted);
    if (!extOk && !devOverride && !localFileAccess) return { ok: false, reason: 'client-extended-privilege-revoked' };
  }

  const profile = recordProfile(set, afterSnap);
  if (profile.kind === 'unsupported') return { ok: false, reason: `unsupported-policy:${profile.reason}` };

  const grants = designGrants(set, privilegeSetId, afterSnap);
  if (grants.layoutView !== 'all' || !grants.raw.k4) {
    return { ok: false, reason: `layout-policy-revoked:${grants.reason ?? 'unknown'}` };
  }

  return {
    ok: true,
    principal: {
      ...principal,
      database: afterSnap.database,
      generation: afterSnap.generation.seq,
      accountName: afterAcct.name ?? principal.accountName,
      privilegeSetId,
      privilegeSetName: set.name ?? '',
      profile,
      devOverride,
      layouts: {
        kind: 'all-layouts',
        raw: grants.raw.k4,
        design: grants.design,
      },
    },
  };
}
