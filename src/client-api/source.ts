// Unified source dispatch between local hosted .fmp12 files (Host) and remote FileMaker Server official HTTPS bindings.
import type { Binding } from '../auth/sessions.ts';
import type { FmsHttpSource } from '../fms-http/http-source.ts';
import type { Host } from '../native/host.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';

export interface BindingCapabilities {
  sourceKind: 'local' | 'fms-http';
  sourceLabel?: string;
  readOnly: boolean;
  writes: boolean;
  scripts: boolean;
  designWrites: boolean;
}

export function isRemoteBinding(binding: Binding): boolean {
  return binding.sourceKind === 'fms-http';
}

export function bindingCapabilities(binding: Binding, localReadOnly: boolean): BindingCapabilities {
  if (isRemoteBinding(binding)) {
    return {
      sourceKind: 'fms-http',
      sourceLabel: binding.sourceLabel,
      readOnly: localReadOnly,
      // Record CRUD and script execution go through FMS's official Data API / OData (src/fms-http/remote-runtime.ts),
      // and schema DDL goes through official OData v4 (src/fms-http/odata-ddl.ts).
      writes: !localReadOnly,
      scripts: !localReadOnly,
      designWrites: !localReadOnly && binding.principal.privilegeSetId === 1,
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
  fmsHttp: FmsHttpSource | undefined,
  binding: Binding,
): { snapshot: ReadSnapshot; release: () => void } | undefined {
  if (isRemoteBinding(binding)) {
    return fmsHttp?.acquire(binding);
  }
  return host.acquire(binding.database);
}

export function confirmBindingGeneration(
  host: Host,
  fmsHttp: FmsHttpSource | undefined,
  binding: Binding,
): boolean {
  if (isRemoteBinding(binding)) {
    const acquired = fmsHttp?.acquire(binding);
    if (!acquired) return false;
    const ok = acquired.snapshot.generation.seq === binding.generation && !acquired.snapshot.isRetired;
    acquired.release();
    return ok;
  }
  return host.currentGeneration(binding.database) === binding.generation;
}
