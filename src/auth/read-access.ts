// Remote FMS-authenticated principal derivation from native security subtrees ([23,1,5], [23,2,5], [23,3,5]).
// FileMaker Server itself already verified the credential via RCLogin (0x50) and returned `accountKey`;
// this module maps that authenticated account to openFM's Principal + client presentation/record policies.
import { pathInt, type Node } from '../../vendor/fmp12-reader/src/index.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import { accountNamesEqual } from './account-name.ts';
import type { Principal } from './accounts.ts';
import { recordProfile } from './policy.ts';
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
