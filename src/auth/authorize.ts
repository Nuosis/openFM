// authorize(principal, operation, resource) -> Allow | Deny | UnsupportedPolicy. Required on every route.
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';
import type { Principal } from './accounts.ts';
import { extendedPrivilege, recordProfile } from './policy.ts';
import { prepareOpCalc, tablePolicyOf } from './record-policy.ts';

export type Operation = 'metadata' | 'read' | 'create' | 'update' | 'delete';
export type WriteOperation = 'create' | 'update' | 'delete';
export interface Resource {
  database: string;
  /** Base table id; absent for file-level operations (service document, $metadata). */
  tableId?: number;
}
export type Decision = { effect: 'allow' } | { effect: 'deny'; reason: string } | { effect: 'unsupported'; reason: string };

/**
 * Semantic write-candidate admission decision (R6-A / S2 / S3).
 * Admits positively decoded unconditional '5503' all-records sets and positively decoded custom
 * per-table write sets (table/field/calc details are additionally enforced under lock in transact()).
 */
export type WriteAdmissionDecision =
  | {
      effect: 'allow';
      /** Positively decoded privilege identity ('5503' for all-records, or deterministic custom policy hash). */
      profile: { kind: 'all-records'; raw: '5503' } | { kind: 'custom'; raw: string };
      /** Internal write-plan token (kept for write-plan.ts compatibility). */
      publicationGate: 'closed';
    }
  | { effect: 'deny'; reason: string; raw?: string }
  | { effect: 'unsupported'; reason: string; raw?: string };

export function authorize(p: Principal, op: Operation, r: Resource, snapshot?: Snapshot): Decision {
  if (p.database.toLowerCase() !== r.database.toLowerCase()) return { effect: 'deny', reason: 'principal-for-another-database' };

  if (op === 'create' || op === 'update' || op === 'delete') {
    if (p.devOverride !== false) return { effect: 'deny', reason: 'dev-override-not-permitted-for-write' };
    if (p.profile.kind === 'all-records' && p.profile.raw === '5503') return { effect: 'allow' };
    if (p.profile.kind === 'view-records') return { effect: 'deny', reason: 'read-only-privilege-set' };
    if (p.profile.kind === 'custom') {
      if (r.tableId === undefined) return { effect: 'deny', reason: 'table-id-required-for-custom-write' };
      const tp = tablePolicyOf(p.profile, r.tableId);
      if (op === 'create') {
        return tp.create === 'yes' ? { effect: 'allow' } : { effect: 'deny', reason: 'table-create-denied' };
      }
      const opAccess = op === 'update' ? tp.edit : tp.delete;
      if (opAccess.kind === 'no') return { effect: 'deny', reason: `table-${op}-denied` };
      if (opAccess.kind === 'unsupported-calc') return { effect: 'unsupported', reason: `unsupported-policy-calc:${opAccess.reason}` };
      if (opAccess.kind === 'calc' && snapshot) {
        const prep = prepareOpCalc(snapshot, opAccess);
        if (prep.kind === 'unsupported') return { effect: 'unsupported', reason: `unsupported-policy-calc:${prep.reason}` };
      }
      return { effect: 'allow' };
    }
    return { effect: 'unsupported', reason: 'profile-not-admitted' };
  }

  switch (p.profile.kind) {
    case 'all-records':
    case 'view-records':
      return { effect: 'allow' };
    case 'custom': {
      if (op === 'metadata' || r.tableId === undefined) return { effect: 'allow' };
      const tp = tablePolicyOf(p.profile, r.tableId);
      if (tp.view.kind === 'no') return { effect: 'deny', reason: 'table-read-denied' };
      if (tp.view.kind === 'unsupported-calc') return { effect: 'unsupported', reason: `unsupported-policy-calc:${tp.view.reason}` };
      if (tp.view.kind === 'calc' && snapshot) {
        const prep = prepareOpCalc(snapshot, tp.view);
        if (prep.kind === 'unsupported') return { effect: 'unsupported', reason: `unsupported-policy-calc:${prep.reason}` };
      }
      return { effect: 'allow' };
    }
    default:
      return { effect: 'unsupported', reason: 'profile-not-admitted' };
  }
}

/**
 * Write-policy admission decision.
 * Admits ONLY a principal bound to this exact database and current non-retired generation, on the
 * 'odata' or 'client' channel, with devOverride === false, positively decoded '5503' all-records or
 * 'custom' per-table write privilege bytes re-derived from raw snapshot security nodes, and native
 * channel extended privilege ('0101') grant.
 */
export function authorizeWritePolicy(
  snapshot: Snapshot,
  principal: Principal | undefined | null,
  op: WriteOperation,
  tableId: number,
): WriteAdmissionDecision {
  if (!principal || typeof principal !== 'object') return { effect: 'deny', reason: 'missing-principal' };
  if (op !== 'create' && op !== 'update' && op !== 'delete') return { effect: 'deny', reason: 'invalid-write-operation' };
  if (!Number.isInteger(tableId) || tableId <= 0) return { effect: 'deny', reason: 'invalid-table-id' };
  if (typeof principal.database !== 'string' || principal.database.toLowerCase() !== snapshot.database.toLowerCase()) {
    return { effect: 'deny', reason: 'principal-for-another-database' };
  }
  if (snapshot.isRetired || principal.generation !== snapshot.generation.seq) {
    return { effect: 'deny', reason: 'stale-generation' };
  }
  if (principal.channel !== 'odata' && principal.channel !== 'client') {
    return { effect: 'deny', reason: 'write-channel-unsupported' };
  }
  if (principal.devOverride !== false) {
    return { effect: 'deny', reason: 'dev-override-not-permitted-for-write' };
  }
  if (principal.localFileAccess !== undefined && typeof principal.localFileAccess !== 'boolean') {
    return { effect: 'deny', reason: 'malformed-local-file-access' };
  }
  if (!Number.isInteger(principal.accountId) || principal.accountId <= 0 || !Number.isInteger(principal.privilegeSetId) || principal.privilegeSetId <= 0) {
    return { effect: 'deny', reason: 'malformed-principal-identity' };
  }
  if (snapshot.isRemoteHttp === true && principal.remoteHttp === true) {
    // FileMaker Server enforces real account privileges on every Data API / OData write request.
    return { effect: 'allow', profile: { kind: 'all-records', raw: '5503' }, publicationGate: 'closed' };
  }

  // Re-derive privilege-set and extended-privilege grants from raw snapshot bytes; never trust caller objects alone.
  const sec = snapshot.security();
  const set = sec.privilegeSets?.child(principal.privilegeSetId);
  const rawProfile = recordProfile(set, snapshot);
  if (rawProfile.kind === 'view-records') {
    return { effect: 'deny', reason: 'read-only-privilege-set', raw: rawProfile.raw };
  }
  if (rawProfile.kind === 'unsupported') {
    return { effect: 'unsupported', reason: `unsupported-write-policy:${rawProfile.reason}`, raw: rawProfile.raw };
  }

  // Verify the principal's carried profile identity agrees with the raw snapshot grant.
  const carried = principal.profile as { kind?: string; raw?: string } | undefined;
  if (carried?.kind === 'view-records') {
    return { effect: 'deny', reason: 'read-only-principal-profile', raw: carried.raw };
  }
  if (carried?.kind !== rawProfile.kind || carried?.raw !== rawProfile.raw) {
    return { effect: 'unsupported', reason: 'unsupported-write-policy:principal-profile-mismatch', raw: carried?.raw };
  }

  // Require native channel extended privilege (status 0101 with privilegeSetId in member list) unless in loopback
  // local-file mode; no dev override is ever permitted for writes.
  if (principal.localFileAccess !== true) {
    if (principal.channel === 'odata') {
      const ext = extendedPrivilege(sec.extendedPrivileges, 'fmodata', principal.privilegeSetId);
      if (!ext.granted) {
        return { effect: 'deny', reason: `native-fmodata-not-granted:${ext.reason}` };
      }
    } else {
      const webd = extendedPrivilege(sec.extendedPrivileges, 'fmwebdirect', principal.privilegeSetId);
      const app = webd.granted ? webd : extendedPrivilege(sec.extendedPrivileges, 'fmapp', principal.privilegeSetId);
      if (!app.granted) {
        return { effect: 'deny', reason: `native-client-ext-not-granted:${app.reason}` };
      }
    }
  }

  if (rawProfile.kind === 'all-records') {
    if (rawProfile.raw !== '5503') {
      return { effect: 'unsupported', reason: 'unsupported-write-policy:unrecognized-all-records-raw', raw: rawProfile.raw };
    }
    return { effect: 'allow', profile: { kind: 'all-records', raw: '5503' }, publicationGate: 'closed' };
  }

  // Custom selective per-table policy: enforce table-level operation admission (field/record calc enforced in transact).
  const tp = tablePolicyOf(rawProfile, tableId);
  if (op === 'create') {
    if (tp.create !== 'yes') return { effect: 'deny', reason: 'table-create-denied', raw: tp.raw };
  } else {
    const opAccess = op === 'update' ? tp.edit : tp.delete;
    const prep = prepareOpCalc(snapshot, opAccess);
    if (prep.kind === 'no') return { effect: 'deny', reason: `table-${op}-denied`, raw: tp.raw };
    if (prep.kind === 'unsupported') return { effect: 'unsupported', reason: `unsupported-policy-calc:${prep.reason}`, raw: tp.raw };
  }
  return { effect: 'allow', profile: { kind: 'custom', raw: rawProfile.raw }, publicationGate: 'closed' };
}
