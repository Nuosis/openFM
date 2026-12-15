// Unified source dispatch between local hosted .fmp12 files (Host) and remote FileMaker Server wire bindings.
import type { Binding } from '../auth/sessions.ts';
import type { FmsWireSource } from '../fms-wire/read-source.ts';
import type { Host } from '../native/host.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';

export interface BindingCapabilities {
  sourceKind: 'local' | 'fms-wire';
  sourceLabel?: string;
  readOnly: boolean;
  writes: boolean;
  scripts: boolean;
  designWrites: boolean;
}

export function isRemoteBinding(binding: Binding): boolean {
  return binding.sourceKind === 'fms-wire';
}

export function bindingCapabilities(binding: Binding, localReadOnly: boolean): BindingCapabilities {
  if (isRemoteBinding(binding)) {
    return {
      sourceKind: 'fms-wire',
      sourceLabel: binding.sourceLabel,
      readOnly: localReadOnly,
      // Record CRUD and script execution go through FMS's Data API / OData (src/fms-wire/remote-runtime.ts), where
      // FileMaker Server enforces the account's privileges. Design writes stay MCP-only; the browser UI never edits design.
      writes: !localReadOnly,
      scripts: !localReadOnly,
      designWrites: binding.principal.privilegeSetId === 1,
    };
  }
  return {
    sourceKind: 'local',
    readOnly: localReadOnly,
    writes: !localReadOnly,
    scripts: true,
    designWrites: !localReadOnly,
  };
}

export function acquireBindingSnapshot(
  host: Host,
  fmsWire: FmsWireSource | undefined,
  binding: Binding,
): { snapshot: ReadSnapshot; release: () => void } | undefined {
  if (isRemoteBinding(binding)) {
    return fmsWire?.acquire(binding);
  }
  return host.acquire(binding.database);
}

export function confirmBindingGeneration(
  host: Host,
  fmsWire: FmsWireSource | undefined,
  binding: Binding,
): boolean {
  if (isRemoteBinding(binding)) {
    const acquired = fmsWire?.acquire(binding);
    if (!acquired) return false;
    const ok = acquired.snapshot.generation.seq === binding.generation && !acquired.snapshot.isRetired;
    acquired.release();
    return ok;
  }
  return host.currentGeneration(binding.database) === binding.generation;
}
