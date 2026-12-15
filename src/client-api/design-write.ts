// Shared native design write dispatcher for /api/client/v1/databases/{dbId}/design/* and /mcp design tools (WO-4 / R7).
// Every mutation runs through Host + transactDesign(), strictly enforces designAdmission() (native Full Access set 1
// tuple, fmwebdirect/fmapp, devOverride === false), advances ONLY the committing session binding's generation/scope
// on commit, and returns the exact resolved native IDs and handles.

import { randomUUID } from 'node:crypto';
import { reconcilePrincipalAfterSecurityChange } from '../auth/read-access.ts';
import { newScope, type Binding } from '../auth/sessions.ts';
import { executeRemoteDesignWrite } from '../fms-wire/design-write.ts';
import type { DesignOperation, DesignOperationResult } from '../native/design-write.ts';
import { TX_ID_RE } from '../native/recover.ts';
import { transactDesign } from '../native/transaction.ts';
import { ClientError, denied, invalid, readOnly, stale, unsupported } from './errors.ts';
import { uiBridgeOf } from '../agent/ui-bridge.ts';
import { sessionGlobals } from '../read/session-globals.ts';
import type { Shared } from './router.ts';
import { isRemoteBinding } from './source.ts';
import type { ClientWriteContext } from './write.ts';

export interface ClientDesignWriteResult {
  readonly database: string;
  readonly generation: number;
  readonly previousGeneration: number;
  readonly transactionId: string;
  readonly replayed: boolean;
  readonly results: readonly DesignOperationResult[];
  readonly handles: Readonly<Record<string, number>>;
}

export async function executeDesignWrite(
  shared: Shared,
  binding: Binding,
  operations: readonly DesignOperation[],
  opts: { readonly transactionId?: unknown; readonly expectedGeneration?: unknown },
  ctx: ClientWriteContext,
  drop: () => void,
): Promise<ClientDesignWriteResult> {
  if (shared.config.readOnly === true || shared.host.config(binding.database)?.readOnly === true) {
    throw readOnly('This database is hosted read-only; design modifications are disabled');
  }
  if (!Array.isArray(operations) || operations.length === 0) {
    throw invalid('design transaction requires a non-empty operations array');
  }
  let transactionId: string;
  if (opts.transactionId !== undefined) {
    if (typeof opts.transactionId !== 'string' || !TX_ID_RE.test(opts.transactionId)) {
      throw invalid('transactionId must be 1..128 safe identifier characters');
    }
    transactionId = opts.transactionId;
  } else {
    transactionId = `des-${randomUUID()}`;
  }

  let expectedGeneration: number | undefined;
  if (opts.expectedGeneration !== undefined) {
    if (!Number.isInteger(opts.expectedGeneration) || (opts.expectedGeneration as number) <= 0) {
      throw invalid('expectedGeneration must be a positive integer');
    }
    expectedGeneration = opts.expectedGeneration as number;
  }

  ctx.db = binding.database;
  ctx.account = binding.principal.accountName ?? `#${binding.principal.accountId}`;
  ctx.generation = binding.generation;

  const touchesSecurity = operations.some(
    (o) =>
      o.op === 'upsert_account' ||
      o.op === 'delete_account' ||
      o.op === 'upsert_privilege_set' ||
      o.op === 'delete_privilege_set' ||
      o.op === 'upsert_extended_privilege' ||
      o.op === 'delete_extended_privilege',
  );

  // Remote FileMaker Server (port 5003 wire) design write path
  if (isRemoteBinding(binding)) {
    if (!shared.fmsWire) {
      throw unsupported('fms-wire-disabled', 'Remote FileMaker Server wire client is not configured');
    }
    const remoteRes = await executeRemoteDesignWrite(shared.fmsWire, binding, operations, {
      transactionId,
      expectedGeneration,
    });
    shared.ops.discardScope(binding.scope);
    if (touchesSecurity && !shared.fmsWire.getBindingHandle(binding)) {
      drop();
    } else if (!touchesSecurity) {
      shared.fmsWire.markSiblingDesignDirty(binding);
      uiBridgeOf(shared).notifyDesignChanged(binding, { generation: remoteRes.generation, ops: operations.map((o) => o.op) });
    }
    ctx.generation = remoteRes.generation;
    shared.logs.audit({
      requestId: ctx.requestId,
      db: binding.dbId,
      account: ctx.account,
      stage: 'authorize',
      decision: 'allow',
      reason: `fms-wire:design-write:${operations.map((o) => o.op).join('+')}`,
      generation: remoteRes.generation,
    });
    return remoteRes;
  }

  let beforeLease = touchesSecurity ? shared.host.acquire(binding.database) : undefined;
  let res;
  try {
    res = await transactDesign(
      shared.host,
      binding.database,
      binding.principal,
      expectedGeneration,
      operations,
      { transactionId },
    );

    if (!res.ok) {
      shared.logs.audit({
        requestId: ctx.requestId,
        db: binding.database,
        account: ctx.account,
        stage: 'authorize',
        decision: 'deny',
        reason: `design-write:${res.code}`,
        generation: binding.generation,
      });
      if (res.status === 410) {
        drop();
        throw stale(res.message);
      }
      if (res.status === 403) throw denied(res.message);
      if (res.status === 409) throw new ClientError(409, res.code, res.message);
      if (res.status === 501) throw unsupported(res.code, res.message);
      if (res.status === 400) throw invalid(res.message);
      throw new ClientError(res.status, res.code, res.message);
    }

    // Advance ONLY this committing session binding to the newly published generation;
    // historical replayed receipts must never rewind a newer binding generation.
    // When security ([23]) changed, rebuild the caller's principal from the committed snapshot or revoke the binding.
    if (!res.replayed && res.generation > binding.generation) {
      const oldScope = binding.scope;
      shared.ops.discardScope(oldScope);
      if (touchesSecurity && beforeLease) {
        let afterLease: ReturnType<typeof shared.host.acquire> | undefined;
        try {
          afterLease = shared.host.acquire(binding.database);
          const reconciled = reconcilePrincipalAfterSecurityChange(beforeLease.snapshot, afterLease.snapshot, binding.principal, { remote: false });
          if (reconciled.ok) {
            binding.generation = res.generation;
            binding.principal = reconciled.principal;
            binding.scope = newScope(binding.database, res.generation);
            sessionGlobals.migrateScope(oldScope, binding.scope);
            uiBridgeOf(shared).migrateScope(oldScope, binding.scope);
          } else {
            binding.generation = res.generation;
            binding.principal = { ...binding.principal, generation: res.generation, privilegeSetId: 0, layouts: undefined };
            drop();
          }
        } catch {
          binding.generation = res.generation;
          binding.principal = { ...binding.principal, generation: res.generation, privilegeSetId: 0, layouts: undefined };
          drop();
        } finally {
          afterLease?.release();
        }
      } else {
        binding.generation = res.generation;
        binding.principal = { ...binding.principal, generation: res.generation };
        binding.scope = newScope(binding.database, res.generation);
        sessionGlobals.migrateScope(oldScope, binding.scope);
        uiBridgeOf(shared).migrateScope(oldScope, binding.scope);
        uiBridgeOf(shared).notifyDesignChanged(binding, { generation: res.generation, ops: operations.map((o) => o.op) });
      }
    }
  } finally {
    beforeLease?.release();
    beforeLease = undefined;
  }
  ctx.generation = binding.generation;

  shared.logs.audit({
    requestId: ctx.requestId,
    db: binding.database,
    account: ctx.account,
    stage: 'authorize',
    decision: 'allow',
    reason: `design-write:${operations.map((o) => o.op).join('+')}${res.replayed ? ':replayed' : ''}`,
    generation: res.generation,
  });

  return {
    database: res.database,
    generation: res.generation,
    previousGeneration: res.previousGeneration,
    transactionId: res.transactionId,
    replayed: res.replayed,
    results: res.results,
    handles: res.handles,
  };
}
