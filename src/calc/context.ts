// Evaluation context for server-side calculations (CP2, CLIENT-PLAN §5). One snapshot, one view revision, one frozen
// evaluation time. Host values are explicit; nothing falls back to process defaults (account, platform, clock).
import type { Cancellation, NativeRecord, NativeValue } from '../native/types.ts';
import type { Budget, Resolver } from '../read/relationships.ts';

/** Typed calculation value. Numbers are canonical decimal text; booleans are numbers 1/0 as in FileMaker. */
export type CalcValue = NativeValue;

export interface HostValues {
  /** Get ( AccountName ): the signed-in principal's canonical account name (used by record-access policy calcs). */
  accountName?: string;
  /** Get ( AccountPrivilegeSetName ): the signed-in principal's own privilege-set name. */
  accountPrivilegeSetName: string;
  /** Get ( WindowMode ): the client is always in Browse mode (0). */
  windowMode: 0;
  /** Wave U1A (script mode only): Get ( ScriptParameter ) of the running script; empty when absent. */
  scriptParameter?: string;
  /** Wave U1A: Get ( ScriptResult ), the last Perform Script sub-script's Exit Script result; empty when absent. */
  scriptResult?: string;
  /** Wave U1A: Get ( LastError ) of the previous script step (0 when absent). */
  lastError?: number;
  /** Get ( LastErrorDetail ) of the previous script step (empty when absent). */
  lastErrorDetail?: string;
  /** Wave U1A: Get ( LayoutName ) of the script's current layout. Refused when absent. */
  layoutName?: string;
  /** Wave U1A: Get ( TotalRecordCount ) of the current layout's table. Refused when absent. */
  totalRecordCount?: number;
}

/**
 * Explicit view state for Get ( RecordNumber ) / Get ( FoundCount ) (C1b B2). Present only when the evaluated record is
 * a record of the view's found set in the layout's own context: RecordNumber is its 1-based position in the complete
 * sorted found set (not the page), FoundCount the found-set size. Portal rows, related records and contexts without a
 * view carry none, and those Get parameters are then refused rather than defaulted.
 */
export interface ViewState {
  recordNumber: number;
  foundCount: number;
}

export interface CalcContext {
  resolver: Resolver;
  /** Context occurrence of the calculation (the field's context or the layout/portal occurrence). */
  occurrenceId: number;
  tableId: number;
  /** The record evaluated (undefined only for formulas that reference no record field). */
  record: NativeRecord | undefined;
  host: HostValues;
  /** View state of `record`, when it is a found-set record of the view's layout context. */
  view?: ViewState;
  /**
   * C1b B5: the stored cell withheld from this evaluation (src/calc/withheld.ts). Any read of that field on that
   * record — any repetition, any path, including a cycle back to the target — is refused as
   * `withheld-target-referenced`; every other field stays an ordinary input.
   */
  withheld?: { tableId: number; fieldId: number; recordId: number };
  /** The formula being evaluated is a stored (non-global) calculation field's own formula (StDev calibration boundary). */
  storedResult?: boolean;
  /** Frozen per request; formulas reading the clock are refused in C1a, so it is carried for future use only. */
  evaluationTime: string;
  cancel: Cancellation;
  budget: Budget;
  /** Evaluation steps left (shared across nested calculations of one request). */
  steps: { left: number };
  /** Unstored calculation fields being evaluated (cycle detection). */
  active: Set<string>;
  depth: number;
  /**
   * Wave U1A: script variables visible to a script-mode formula, keyed by lowercase name including the `$` / `$$`
   * prefix (`$local` from the running frame, `$$global` from the session). An unset variable evaluates to empty.
   */
  variables?: Map<string, CalcValue>;
  /** Lexical scope for Let(...) and While(...) local bindings (lowercase variable name -> value). */
  locals?: Map<string, CalcValue>;
}

export const LIMITS = {
  stepsPerRequest: 2_000_000,
  maxDepth: 32,
  maxTextLength: 1_000_000,
};
