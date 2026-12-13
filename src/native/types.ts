// Shared native types. Everything here describes a read-only, generation-pinned view of one .fmp12 file.

/** A FileMaker field type as the catalog exposes it. */
export type NativeType = 'text' | 'number' | 'date' | 'time' | 'timestamp' | 'container' | 'unknown';

/** Why a field or operation cannot be served. Never replaced by a fabricated value. */
export interface Capability {
  supported: boolean;
  /** Stable machine code, e.g. 'unstored-calculation'. */
  reason?: string;
}

export interface CatalogField {
  id: number;
  name: string;
  type: NativeType;
  kind: 'normal' | 'calculation' | 'summary' | 'unknown';
  repetitions: number;
  global: boolean;
  /** Stored values exist in the record data (normal fields and stored calculations). */
  stored: boolean;
  /** Whether record reads can return this field's value. */
  read: Capability;
  /** Field has a value or word index (FMS annotates com.filemaker.odata.Index). */
  indexed: boolean;
  required: boolean;
  unique: boolean;
  alwaysValidate: boolean;
  /** Admitted OData entity key candidate: normal nonglobal single-repetition field with unique + notEmpty validation, or readable value-indexed number with strict unique validation. */
  keyCandidate: boolean;
}

export interface CatalogTable {
  id: number;
  name: string;
  fields: CatalogField[];
}

export interface CatalogOccurrence {
  id: number;
  name: string;
  tableId: number;
  /** Local base table of this file; external data sources are not served. */
  local: boolean;
}

export interface CatalogPredicate {
  leftFieldId: number;
  rightFieldId: number;
  operator: string;
}

export interface CatalogRelationship {
  id: number;
  leftOccurrenceId: number;
  rightOccurrenceId: number;
  predicates: CatalogPredicate[];
  /**
   * Equi-join on local tables only, with every stored predicate positively decoded (raw operator byte 0 = '=',
   * both field references readable and present): the admitted S1 navigation case. The reader maps unknown operator
   * bytes to '=' and skips undecodable references, so its decoded list alone is not trusted.
   */
  navigable: boolean;
  /** Why the relationship is not navigable, when it is not. */
  refusal?: string;
}

/** Public catalog: tables, occurrences and relationships. Accounts and verifiers are deliberately absent. */
export interface Catalog {
  tables: CatalogTable[];
  occurrences: CatalogOccurrence[];
  relationships: CatalogRelationship[];
  /** Date order used to read stored date text (MDY, DMY, YMD, ISO). */
  dateOrder: string;
}

/**
 * A typed native value. Numbers stay decimal text (never a JS Number) so precision survives;
 * dates/times are ISO text. `null` means FileMaker stores nothing (empty).
 */
export type NativeValue =
  | { t: 'null' }
  | { t: 'text'; v: string }
  | { t: 'number'; v: string }
  | { t: 'date'; v: string }
  | { t: 'time'; v: string }
  | { t: 'timestamp'; v: string }
  | { t: 'unparsed'; raw: string; type: NativeType };

export interface NativeRecord {
  /** FileMaker's internal record id (OData ROWID). */
  id: number;
  /**
   * Modification count (OData ROWMODID) from record key 252 (a native serial key, decodeSerialKey). FMS 21 reports the
   * same numbers for FileMaker-written records (oracle evidence/oracle/fms21); 0 when the record has no key 252 (never
   * modified, as FMS reports it); absent only when key 252 is present but malformed.
   */
  modId?: number;
  /** Field id -> repetitions (index 0 = repetition 1). Missing fields are empty. */
  values: Map<number, NativeValue[]>;
}

/** Identity of the bytes a snapshot was opened on. */
export interface Generation {
  /** Monotonic per database within this process. */
  seq: number;
  /** sha256 of the file contents at open. */
  sha256: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  openedAt: string;
  /** Short opaque token used in paging continuations. */
  token: string;
}

export class NativeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Raised when a scan passes its deadline or the request is cancelled. */
export class Cancelled extends NativeError {
  constructor(why: string) {
    super('cancelled', why);
  }
}

export interface Cancellation {
  readonly deadline: number;
  check(): void;
}

export function cancellation(ms: number, signal?: AbortSignal): Cancellation {
  const deadline = Date.now() + ms;
  return {
    deadline,
    check() {
      if (signal?.aborted) throw new Cancelled('request aborted');
      if (Date.now() > deadline) throw new Cancelled(`scan exceeded ${ms} ms`);
    },
  };
}
