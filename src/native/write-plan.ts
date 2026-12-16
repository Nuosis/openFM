// R6-A/R6-B semantic write preflight, immutable generation-bound PreparedWrite, private candidate builder,
// and server-only sanitized outcome reporting.
//
// DRAFT — research only; product write gate CLOSED.
// - Never publishes to disk, never opens OData/client HTTP mutation routes, never returns a CommitReceipt.
// - Never manufactures or honors { researchCandidate: true }, { dependents: 'caller-supplied' }, or dev overrides.
// - Refuses every unsupported or unprovably safe effect before native editing; discards any private candidate on late failure.

import { createHash, randomUUID } from 'node:crypto';
import { types as utilTypes } from 'node:util';
import {
  FmpDatabase,
  bufferSource,
  decodeFieldKey,
  pathInt,
  pathValue,
  type Chunk,
  type FmpFile,
} from '../../vendor/fmp12-reader/src/index.ts';
import { decodeTextExact } from '../../vendor/fmp12-reader/src/scsu.ts';
import type { Principal } from '../auth/accounts.ts';
import { authorizeWritePolicy, type WriteOperation } from '../auth/authorize.ts';
import {
  BLOCK_SIZE,
  FILE_SCN_OFFSET,
  NativeWriteError,
  assertPlainFmp12,
  blockCountOf,
  fileSeq,
  maxBlockSeq,
  readHeader,
} from './blocks.ts';
import { verifyDeleteCandidate } from './delete-candidate.ts';
import { rewrapEarAfterWrite, unwrapEarForWrite, type EarWriteContext } from './ear.ts';
import { checkDeleteEffects } from './delete-effects.ts';
import { MAX_INLINE_VALUE, checkNumberText, decodeSerialKey, encodeSerialKey, encodeText } from './encode.ts';
import { EMPTY_KEY, indexKinds, valueIndexKey, wordKeys, type KeyChange } from './indexes.ts';
import {
  applyDeleteCore,
  applyInsertCore,
  applyUpdateCore,
  preflightDeleteCore,
  preflightInsertCore,
  preflightUpdateCore,
  type DeleteReport,
} from './record-write.ts';
import type { Snapshot } from './snapshot.ts';
import type { Cancellation } from './types.ts';
import { planUuidAutoEnter } from './uuid-autoenter.ts';
import { checkTree, semanticIndex } from './validate.ts';
import { canonicalDecimal } from './values.ts';
import type { AnalyzedFormula, WriteCatalog, WriteCatalogField, WriteCatalogTable } from './write-catalog.ts';

export const R6_A_PROFILE_ID = 'r6-a/v1' as const;
export const R6_B_PROFILE_ID = 'r6-b/v1' as const;
export const R6_C_PROFILE_ID = 'r6-c/v1' as const;
export type WriteProfileId = typeof R6_A_PROFILE_ID | typeof R6_B_PROFILE_ID | typeof R6_C_PROFILE_ID;

/** Safe upper bound for canonical positive integer k12 so old + 1 (stored) and old + 2 (next k12) stay exact safe integers. */
const MAX_BOUNDED_FIELD_SERIAL = BigInt(Number.MAX_SAFE_INTEGER - 2);

const STORED_TYPES = new Set(['text', 'number', 'date', 'time', 'timestamp']);
const ORDINARY_DECIMAL_INTEGER_RE = /^-?(?:0|[1-9]\d*)(?:\.0+)?$/;
const CANONICAL_INTEGER_RE = /^(?:0|-?[1-9]\d*)$/;
const ALL_ASCII_SPACES_RE = /^ +$/;

/** Keys that represent legacy research replay or development auth overrides; explicitly forbidden on R6-A APIs. */
const FORBIDDEN_BYPASS_KEYS = new Set([
  'researchCandidate',
  'dependents',
  'callerSupplied',
  'devOverride',
  'devGrantFmodataToFullAccess',
  'devGrantClientToFullAccess',
  'bypassR6',
  'skipValidation',
]);

/** Catalog/security top-level paths whose decoded chunk streams must remain completely unchanged in R6-A. */
const PRESERVED_CATALOG_TOP_PATHS = [3, 4, 6, 16, 17, 23, 25, 31, 32, 33, 38, 64, 65] as const;

export interface ExpectedVersion {
  /** Expected snapshot generation sequence number (must match snapshot.generation.seq). */
  generation: number;
  /** Optional expected generation SHA-256 digest (when provided, must match snapshot.generation.sha256). */
  sourceSha256?: string;
  /**
   * Required for 'update': expected record modification count (ROWMODID, decoded key 252; 0 when absent).
   * Must be omitted for 'insert'.
   */
  recordModId?: number;
}

export type WriteOperationRequest =
  | {
      kind: 'update';
      tableId: number;
      recordId: number;
      /** Scalar field updates keyed by positive integer fieldId ("3" -> "Dmitry Petrov"; null or "" clears). */
      set: Record<string, string | null>;
    }
  | {
      kind: 'insert';
      tableId: number;
      /** Scalar field values keyed by positive integer fieldId ("1" -> "100"; null or "" = empty). */
      values: Record<string, string | null>;
    }
  | {
      kind: 'delete';
      tableId: number;
      recordId: number;
    };

export interface PlanWriteOptions {
  /** Whether B-tree leaf/index/root splits are permitted during buildCandidate (default true). */
  allowSplit?: boolean;
  cancellation?: Cancellation;
}

export interface PlannedFieldWrite {
  readonly fieldId: number;
  readonly before: string | null;
  readonly after: string | null;
}

export type PlannedGeneratedWrite =
  | {
      readonly fieldId: number;
      readonly source: 'stored-calculation';
      readonly rule: 'upper-ascii';
      readonly inputFieldId: number;
      readonly before: string | null;
      readonly after: string;
    }
  | {
      readonly fieldId: number;
      readonly source: 'auto-enter-serial';
      readonly rule: 'on-commit-numeric-inc1-provisional' | 'on-creation-numeric-inc1-provisional';
      readonly before: null;
      readonly after: string;
      readonly catalogPath: readonly [number, 3, 5, number];
      readonly catalogKey: 12;
      readonly serialNextBefore: string;
      readonly serialNextAfter: string;
    }
  | {
      readonly fieldId: number;
      readonly source: 'auto-enter-uuid';
      readonly rule: 'get-uuid-uppercase-provisional';
      readonly before: null;
      readonly after: string;
    };

export interface PlannedFieldSerialUpdate {
  readonly tableId: number;
  readonly fieldId: number;
  readonly path: readonly [number, 3, 5, number];
  readonly key: 12;
  readonly oldText: string;
  readonly storedSerialText: string;
  readonly nextText: string;
  readonly oldBytesHex: string;
  readonly newBytesHex: string;
  readonly increment: 1;
  readonly rule: 'on-commit-numeric-inc1-provisional' | 'on-creation-numeric-inc1-provisional';
}

export interface PlannedReadDependency {
  readonly kind:
    | 'record-version'
    | 'same-record-field'
    | 'calculation-input'
    | 'field-serial-counter'
    | 'table-uniqueness-scan';
  readonly tableId: number;
  readonly fieldId?: number;
  readonly recordId?: number;
}

export interface PlannedValidationDecision {
  readonly fieldId: number;
  readonly rule:
    | 'notEmpty'
    | 'notEmpty-odata-entry-omitted'
    | 'notEmpty-odata-entry-spaces'
    | 'notEmpty-odata-always-spaces'
    | 'unique-number'
    | 'unique-number-odata-entry-duplicate'
    | 'unique-number-odata-entry-self-equivalent'
    | 'unique-number-odata-always-self-equivalent'
    | 'unique-number-odata-entry-move-duplicate'
    | 'unique-number-odata-entry-clear-null'
    | 'uuid-required-unique'
    | 'unchanged-only-during-data-entry'
    | 'unchanged-missing-notEmpty-odata-entry';
  readonly timing: 'modified-or-insert' | 'always' | 'skipped-unchanged-evidenced';
  readonly outcome:
    | 'passed'
    | 'duplicate-admitted'
    | 'self-equivalent-admitted'
    | 'clear-admitted'
    | 'omission-admitted'
    | 'spaces-admitted'
    | 'unchanged-missing-admitted';
  readonly comparedRecords?: number;
  readonly matchedRecords?: number;
}

export interface PlannedIndexChange {
  readonly fieldId: number;
  readonly kind: 0 | 1;
  readonly oldKeyHex: string | null;
  readonly newKeyHex: string | null;
}

export interface PlanBinding {
  readonly database: string;
  readonly generation: number;
  readonly sourceSha256: string;
  readonly catalogDigest: string;
  readonly principalAccountId: number;
  readonly principalPrivilegeSetId: number;
  readonly principalProfileRaw: '5503';
  readonly tableId: number;
  readonly operation: 'insert' | 'update' | 'delete';
  readonly recordId: number;
  readonly expectedRecordModId: number | null;
  readonly nextRecordModId: number | null;
}

export interface PreparedWrite {
  readonly ok: true;
  readonly kind: 'prepared-write';
  /** Explicit non-publication status: a PreparedWrite is neither permission to publish nor a CommitReceipt. */
  readonly publicationGate: 'closed';
  readonly publishable: false;
  readonly profileId: WriteProfileId;
  readonly planId: string;
  readonly binding: PlanBinding;
  readonly callerFields: readonly PlannedFieldWrite[];
  readonly generatedFields: readonly PlannedGeneratedWrite[];
  readonly readDependencies: readonly PlannedReadDependency[];
  readonly validationDecisions: readonly PlannedValidationDecision[];
  readonly nativeEffects: {
    readonly operation: 'insert' | 'update' | 'delete';
    readonly tableId: number;
    readonly recordId: number;
    readonly allowSplit: boolean;
    readonly fieldWrites: readonly PlannedFieldWrite[];
    readonly recordModCount: {
      readonly before: number | null;
      readonly after: number | null;
      readonly rule: 'incremented' | 'inserted-0101' | 'none-on-insert' | 'removed-on-delete';
    };
    readonly tableSerial: {
      readonly before: number | null;
      readonly after: number | null;
    };
    readonly fieldSerialUpdates: readonly PlannedFieldSerialUpdate[];
    readonly indexChanges: readonly PlannedIndexChange[];
  };
}

export type RefusalCategory =
  | 'write-gate-closed'
  | 'auth-denied'
  | 'version-conflict'
  | 'validation-rejected'
  | 'evidence-refusal';

export interface WriteRefusal {
  readonly ok: false;
  readonly kind: 'refusal';
  readonly category: RefusalCategory;
  readonly code: string;
  readonly publicationGate: 'closed';
  readonly profileId: WriteProfileId;
  readonly tableId?: number;
  readonly fieldId?: number;
  readonly recordId?: number;
  readonly missingEvidence?: string;
}

export type WritePlanResult = PreparedWrite | WriteRefusal;

export interface CandidateSuccess {
  readonly ok: true;
  readonly kind: 'candidate-built';
  /** Explicit non-publication status: building a private candidate does not publish or acknowledge a write. */
  readonly publicationGate: 'closed';
  readonly publishable: false;
  readonly profileId: WriteProfileId;
  readonly planId: string;
  readonly binding: PlanBinding;
  /** Owned private candidate bytes; caller's source buffer is untouched. */
  readonly candidate: Buffer;
  readonly candidateSha256: string;
  readonly dirtyBlocks: readonly number[];
  readonly newBlocks: readonly number[];
  readonly fileSeq: number;
  readonly verified: {
    readonly tree: true;
    readonly tailPreserved: true;
    readonly block2Preserved: true;
    readonly catalogPreserved: true;
    readonly fieldSerialsVerified: true;
    readonly protectedStreamPreserved: true;
    readonly targetTableRowsVerified: true;
    readonly unrelatedTablesVerified: true;
    readonly indexesVerified: true;
  };
}

export interface CandidateFailure {
  readonly ok: false;
  readonly kind: 'candidate-failed';
  readonly category: 'candidate-build-failed';
  readonly code: string;
  readonly detailCode?: string;
  readonly publicationGate: 'closed';
  readonly profileId: WriteProfileId;
  readonly planId?: string;
  readonly problems?: readonly string[];
}

export type CandidateResult = CandidateSuccess | CandidateFailure;

export interface SanitizedWriteReport {
  readonly ok: boolean;
  readonly category:
    | 'prepared-write'
    | 'candidate-built'
    | 'write-gate-closed'
    | 'auth-denied'
    | 'version-conflict'
    | 'validation-rejected'
    | 'evidence-refusal'
    | 'candidate-build-failed';
  readonly code: string;
  readonly publicationGate: 'closed';
  readonly profileId: WriteProfileId;
  readonly requestId?: string;
  readonly db?: string;
  readonly account?: string;
  readonly generation?: number;
  readonly tableId?: number;
  readonly operation?: 'insert' | 'update' | 'delete';
  readonly recordId?: number;
  readonly fieldId?: number;
  readonly planId?: string;
  readonly callerFieldIds?: readonly number[];
  readonly generatedFieldIds?: readonly number[];
  readonly fieldSerialUpdateCount?: number;
  readonly validationCount?: number;
  readonly indexChangeCount?: number;
  readonly dirtyBlockCount?: number;
  readonly newBlockCount?: number;
  readonly candidateSha256?: string;
  readonly detailCode?: string;
  readonly problemCount?: number;
}

interface PlannedDuplicatePostingBinding {
  readonly fieldId: number;
  readonly keyHex: string;
  readonly priorRids: readonly number[];
  readonly priorEntries: number;
  readonly priorDistinctKeys: number;
}

interface PlannedRequiredTextExceptionBinding {
  readonly fieldId: number;
  readonly mode: 'omitted' | 'spaces';
  readonly expectedValueKeyHex: string;
  readonly expectedStoredText: string | null;
  readonly reconcileSourceCounts: boolean;
}

interface PlannedUnchangedMissingRequiredTextBinding {
  readonly fieldId: number;
  readonly expectedValueKeyHex: string;
}

interface PlannedFreshTextMembershipBinding {
  readonly fieldId: number;
  readonly expectWordIndex: boolean;
  readonly expectedValueKeyHex: string;
  readonly expectedWordKeyHexes: readonly string[];
}

type UniqueNumberUpdateTransition = 'self-equivalent' | 'move-to-singleton-bitmap' | 'clear-to-absent-empty';

interface PlannedUniqueNumberUpdateBinding {
  readonly fieldId: number;
  readonly transition: UniqueNumberUpdateTransition;
  readonly oldRawText: string;
  readonly oldBytesHex: string;
  readonly newStoredText: string | null;
  readonly newBytesHex: string | null;
  readonly oldKeyHex: string;
  readonly newKeyHex: string;
  readonly expectedRecordModBefore: number;
  readonly expectedRecordModAfter: number;
  readonly destPeerRid: number | null;
  readonly sourceEntries: number;
  readonly sourceDistinctKeys: number;
  readonly expectedCandidateEntries: number;
  readonly expectedCandidateDistinctKeys: number;
  readonly sourceGroups: readonly { readonly keyHex: string; readonly rids: readonly number[] }[];
  readonly expectedCandidateGroups: readonly { readonly keyHex: string; readonly rids: readonly number[] }[];
  readonly expectedCandidateKeyOrder: readonly string[];
  readonly expectedSurvivorSignatures: readonly { readonly keyHex: string; readonly chunkSignature: string }[];
}

interface PlannedIndexGroupEntry {
  readonly keyHex: string;
  readonly rids: readonly number[];
}

interface PlannedPostingSignatureEntry {
  readonly keyHex: string;
  readonly chunkSignature: string;
}

interface PlannedAlwaysRequiredTransition {
  readonly oldValKeyHex: string;
  readonly newValKeyHex: string;
  readonly destValPeerRid: number;
  readonly destValBitmapBase: number;
  readonly destValBitmapWordHex: string;
  readonly removedWordKeyHex: string;
  readonly shrunkWordKeyHex: string;
  readonly shrunkWordSurvivorRids: readonly number[];
  readonly shrunkWordBitmapBase: number;
  readonly shrunkWordBitmapWordHex: string;
}

interface PlannedAlwaysUpdateBinding {
  readonly kind: 'note-replace' | 'numeric-self-equivalent' | 'required-three-spaces';
  readonly editedFieldId: number;
  readonly requiredTextFieldId: number;
  readonly uniqueNumberFieldId: number;
  readonly indexedTextFieldId: number;
  readonly expectedRecordModBefore: number;
  readonly expectedRecordModAfter: number;
  readonly expectedModBeforeHex: string | null;
  readonly expectedModAfterHex: string;
  readonly editedOldBytesHex: string;
  readonly editedNewBytesHex: string;
  readonly editedNewStoredText: string;
  readonly requiredOldBytesHex: string;
  readonly requiredNewBytesHex: string;
  readonly requiredNewStoredText: string;
  readonly uniqueOldBytesHex: string;
  readonly uniqueNewBytesHex: string;
  readonly sourceReqValueEntries: number;
  readonly sourceReqValueDistinctKeys: number;
  readonly expectedCandidateReqValueEntries: number;
  readonly expectedCandidateReqValueDistinctKeys: number;
  readonly sourceReqWordEntries: number;
  readonly sourceReqWordDistinctKeys: number;
  readonly expectedCandidateReqWordEntries: number;
  readonly expectedCandidateReqWordDistinctKeys: number;
  readonly sourceReqValueGroups: readonly PlannedIndexGroupEntry[];
  readonly expectedCandidateReqValueGroups: readonly PlannedIndexGroupEntry[];
  readonly sourceReqWordGroups: readonly PlannedIndexGroupEntry[];
  readonly expectedCandidateReqWordGroups: readonly PlannedIndexGroupEntry[];
  readonly expectedCandidateReqValueKeyOrder: readonly string[];
  readonly expectedCandidateReqWordKeyOrder: readonly string[];
  readonly expectedReqValueSurvivorSignatures: readonly PlannedPostingSignatureEntry[];
  readonly expectedReqWordSurvivorSignatures: readonly PlannedPostingSignatureEntry[];
  readonly requiredTransition: PlannedAlwaysRequiredTransition | null;
  readonly sourceUniqueEntries: number;
  readonly sourceUniqueDistinctKeys: number;
  readonly sourceUniqueGroups: readonly PlannedIndexGroupEntry[];
  readonly expectedUniqueKeyOrder: readonly string[];
  readonly expectedUniqueSignatures: readonly PlannedPostingSignatureEntry[];
  readonly sourceIndexedControlEntries: number;
  readonly sourceIndexedControlDistinctKeys: number;
  readonly expectedIndexedControlKeyOrder: readonly string[];
  readonly expectedIndexedControlSignatures: readonly PlannedPostingSignatureEntry[];
}

interface PlannedEntryRequiredSpacesUpdateBinding {
  readonly fieldId: number;
  readonly serialFieldId: number;
  readonly expectedSerialK12Hex: string;
  readonly expectedRecordModBefore: number;
  readonly expectedRecordModAfter: number;
  readonly expectedModBeforeHex: string | null;
  readonly expectedModAfterHex: string;
  readonly oldBytesHex: string;
  readonly newBytesHex: string;
  readonly newStoredText: string;
  readonly sourceReqValueEntries: number;
  readonly sourceReqValueDistinctKeys: number;
  readonly expectedCandidateReqValueEntries: number;
  readonly expectedCandidateReqValueDistinctKeys: number;
  readonly sourceReqWordEntries: number;
  readonly sourceReqWordDistinctKeys: number;
  readonly expectedCandidateReqWordEntries: number;
  readonly expectedCandidateReqWordDistinctKeys: number;
  readonly sourceReqValueGroups: readonly PlannedIndexGroupEntry[];
  readonly expectedCandidateReqValueGroups: readonly PlannedIndexGroupEntry[];
  readonly sourceReqWordGroups: readonly PlannedIndexGroupEntry[];
  readonly expectedCandidateReqWordGroups: readonly PlannedIndexGroupEntry[];
  readonly expectedCandidateReqValueKeyOrder: readonly string[];
  readonly expectedCandidateReqWordKeyOrder: readonly string[];
  readonly expectedReqValueSurvivorSignatures: readonly PlannedPostingSignatureEntry[];
  readonly expectedReqWordSurvivorSignatures: readonly PlannedPostingSignatureEntry[];
  readonly oldValKeyHex: string;
  readonly newValKeyHex: string;
  readonly removedWordKeyHex: string;
  readonly shrunkWordKeyHex: string;
  readonly shrunkWordSurvivorRids: readonly number[];
  readonly shrunkWordBitmapBase: number;
  readonly shrunkWordBitmapWordHex: string;
  readonly sourceSerialEntries: number;
  readonly sourceSerialDistinctKeys: number;
  readonly expectedSerialKeyOrder: readonly string[];
  readonly expectedSerialSignatures: readonly PlannedPostingSignatureEntry[];
}

/** Private internal payload stored in PLAN_REGISTRY so caller JSON or copied objects can never forge a PreparedWrite. */
interface InternalPlanRecord {
  readonly planId: string;
  readonly profileId: WriteProfileId;
  readonly binding: PlanBinding;
  /** Originating Snapshot authority (not frozen so retire()/close() state transitions remain live). */
  readonly snapshot: Snapshot;
  /** Frozen copy of the admitted Principal identity revalidated immediately before candidate edits. */
  readonly principal: Principal;
  readonly authOp: WriteOperation;
  readonly expectedGenerationSeq: number;
  readonly expectedGenerationSha256: string;
  readonly expectedGenerationToken: string;
  readonly allowSplit: boolean;
  readonly generatedFieldIds: ReadonlySet<number>;
  /** Strictly stored-calculation field IDs admitted for core write (distinct from normal generated serials). */
  readonly calculatedFieldIds: ReadonlySet<number>;
  readonly fieldSerialUpdates: readonly PlannedFieldSerialUpdate[];
  readonly writeMap: ReadonlyMap<number, string | null>;
  readonly indexChanges: readonly PlannedIndexChange[];
  readonly admittedDuplicatePostings: readonly PlannedDuplicatePostingBinding[];
  readonly admittedRequiredTextExceptions: readonly PlannedRequiredTextExceptionBinding[];
  readonly admittedUnchangedMissingRequiredTexts: readonly PlannedUnchangedMissingRequiredTextBinding[];
  readonly admittedUniqueNumberUpdates: readonly PlannedUniqueNumberUpdateBinding[];
  readonly admittedFreshTextMemberships: readonly PlannedFreshTextMembershipBinding[];
  readonly admittedAlwaysUpdates: readonly PlannedAlwaysUpdateBinding[];
  readonly admittedEntryRequiredSpacesUpdates: readonly PlannedEntryRequiredSpacesUpdateBinding[];
  readonly expectedTableSerialAfter: number | null;
}

const PLAN_REGISTRY = new WeakMap<PreparedWrite, InternalPlanRecord>();

function sha256Buf(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

function hasForbiddenBypassKey(obj: unknown): string | undefined {
  if (!obj || typeof obj !== 'object' || utilTypes.isProxy(obj)) return undefined;
  for (const k of Object.keys(obj as Record<string, unknown>)) {
    if (FORBIDDEN_BYPASS_KEYS.has(k)) return k;
  }
  return undefined;
}

function hasAnyAutoEnterOnField(f: WriteCatalogField): boolean {
  const ae = f.autoEnter;
  return (
    ae.hasValue ||
    ae.valueUnknown ||
    ae.hasSerial ||
    ae.serialNextPresent ||
    ae.serialNextLongOrSegment ||
    ae.hasData ||
    ae.dataRawPresent ||
    ae.hasCalculation ||
    f.hasRawChild5 ||
    ae.hasLookupBit ||
    ae.lookupActive ||
    ae.lookupUndecodable ||
    ae.hasUnknownBit40 ||
    ae.replaceExisting ||
    ae.prohibitModification
  );
}

function hasUnsupportedValidationOption(validation: WriteCatalogField['validation']): boolean {
  return (
    validation.valueList ||
    validation.maxLength ||
    validation.strictType !== undefined ||
    validation.multipleStrictTypes ||
    validation.existing ||
    validation.range ||
    validation.hasCalculation ||
    validation.hasRawChild25 ||
    validation.messageCalculation ||
    validation.unknownV1Bit08
  );
}

function hasPhysicalFieldChunk(file: FmpFile, tableId: number, recordId: number, fieldId: number): boolean {
  for (const { path, chunk } of file.chunks(undefined, [tableId, 5, recordId])) {
    const isMatchingChunk =
      (path.length === 3 &&
        ((chunk.type === 'kv' && chunk.key === fieldId) ||
          (chunk.type === 'segment' && chunk.index === fieldId))) ||
      (path.length >= 4 && pathInt(path[3]) === fieldId);
    if (isMatchingChunk) return true;
  }
  return false;
}

function compareKeyBytesHex(leftHex: string, rightHex: string): number {
  return Buffer.compare(Buffer.from(leftHex, 'hex'), Buffer.from(rightHex, 'hex'));
}

function isStrictlyOrderedKeyHexes(orderedKeyHexes: readonly string[]): boolean {
  for (let keyIdx = 1; keyIdx < orderedKeyHexes.length; keyIdx++) {
    if (compareKeyBytesHex(orderedKeyHexes[keyIdx - 1], orderedKeyHexes[keyIdx]) >= 0) {
      return false;
    }
  }
  return true;
}

interface PhysicalScalarFieldTableScan {
  readonly ok: true;
  readonly valuesByRid: ReadonlyMap<number, { readonly text: string; readonly dataHex: string } | null>;
}

function scanPhysicalScalarFieldForTable(
  sourceBytes: Buffer,
  tableId: number,
  fieldId: number,
  cancel?: Cancellation,
): PhysicalScalarFieldTableScan | { readonly ok: false } {
  cancel?.check();
  const fieldIdSet = new Set<number>([fieldId]);
  let sourceDb: FmpDatabase;
  try {
    sourceDb = new FmpDatabase(bufferSource(sourceBytes));
  } catch {
    return { ok: false };
  }
  const valuesByRid = new Map<number, { readonly text: string; readonly dataHex: string } | null>();
  const completedRids = new Set<number>();
  let seenTable = false;
  let lastRid: number | undefined;

  for (const { path, chunk } of sourceDb.file.chunks(undefined, [tableId, 5])) {
    cancel?.check();
    const topId = path.length > 0 ? pathValue(path[0]) : undefined;
    if (topId !== tableId) {
      if (seenTable && topId !== undefined && topId > tableId) break;
      continue;
    }
    seenTable = true;
    if (path.length < 3 || pathValue(path[1]) !== 5) continue;
    const recordId = pathInt(path[2]);
    if (recordId === undefined || !Number.isSafeInteger(recordId) || recordId <= 0) {
      return { ok: false };
    }
    if (lastRid !== undefined && lastRid !== recordId) {
      completedRids.add(lastRid);
    }
    if (completedRids.has(recordId)) {
      return { ok: false };
    }
    lastRid = recordId;
    if (!valuesByRid.has(recordId)) {
      valuesByRid.set(recordId, null);
    }

    if (path.length === 3) {
      if (chunk.type === 'kv') {
        if (!chunk.wide && chunk.key === 252) continue;
        const decodedTarget = decodeFieldKey(chunk.key, chunk.wide, fieldIdSet);
        if (decodedTarget === undefined) continue;
        if (chunk.wide || chunk.key !== fieldId || decodedTarget[1] !== 1) {
          return { ok: false };
        }
        if (valuesByRid.get(recordId) !== null || chunk.data.length === 0) {
          return { ok: false };
        }
        let decodedText: string;
        try {
          decodedText = decodeTextExact(chunk.data);
        } catch {
          return { ok: false };
        }
        if (decodedText === '') {
          return { ok: false };
        }
        valuesByRid.set(recordId, {
          text: decodedText,
          dataHex: Buffer.from(chunk.data).toString('hex'),
        });
      } else if (chunk.type === 'segment') {
        if (decodeFieldKey(chunk.index, chunk.wide, fieldIdSet) !== undefined) {
          return { ok: false };
        }
      } else if (chunk.type === 'kvlong') {
        const longKeyVal = pathValue(chunk.key);
        if (longKeyVal !== undefined && decodeFieldKey(longKeyVal, chunk.key.length === 2, fieldIdSet) !== undefined) {
          return { ok: false };
        }
      }
    } else if (path.length >= 4) {
      const childSeg = path[3];
      const childSegVal = pathValue(childSeg);
      const childSegInt = pathInt(childSeg);
      if (
        childSegInt === fieldId ||
        (childSegVal !== undefined && decodeFieldKey(childSegVal, childSeg.length === 2, fieldIdSet) !== undefined)
      ) {
        return { ok: false };
      }
    }
  }

  return { ok: true, valuesByRid };
}

function readDirectFieldChunkState(
  file: FmpFile,
  tableId: number,
  recordId: number,
  fieldId: number,
): { readonly inlineCount: number; readonly dataHex: string | null; readonly hasNonInline: boolean } {
  let inlineCount = 0;
  let dataHex: string | null = null;
  let hasNonInline = false;
  for (const { path, chunk } of file.chunks(undefined, [tableId, 5, recordId])) {
    if (path.length === 3) {
      if (chunk.type === 'kv' && chunk.key === fieldId) {
        if (chunk.wide) {
          hasNonInline = true;
        } else {
          inlineCount++;
          dataHex = Buffer.from(chunk.data).toString('hex');
        }
      } else if (chunk.type === 'segment' && chunk.index === fieldId) {
        hasNonInline = true;
      }
    } else if (path.length >= 4 && pathInt(path[3]) === fieldId) {
      hasNonInline = true;
    }
  }
  return { inlineCount, dataHex, hasNonInline };
}

function readDirectRecordModChunkState(
  file: FmpFile,
  tableId: number,
  recordId: number,
): { readonly count: number; readonly dataHex: string | null; readonly hasInvalid: boolean } {
  let count = 0;
  let dataHex: string | null = null;
  let hasInvalid = false;
  for (const { path, chunk } of file.chunks(undefined, [tableId, 5, recordId])) {
    if (path.length === 3) {
      if (chunk.type === 'kv' && chunk.key === 252) {
        if (chunk.wide) {
          hasInvalid = true;
        } else {
          count++;
          dataHex = Buffer.from(chunk.data).toString('hex');
        }
      } else if (chunk.type === 'segment' && chunk.index === 252) {
        hasInvalid = true;
      } else if (chunk.type === 'kvlong') {
        const longKeyVal = pathValue(chunk.key);
        if (longKeyVal === 252) {
          hasInvalid = true;
        }
      }
    } else if (path.length >= 4 && pathInt(path[3]) === 252) {
      hasInvalid = true;
    }
  }
  return { count, dataHex, hasInvalid };
}

function readVerifiedUpdateModState(
  sourceFile: FmpFile,
  tableId: number,
  recordId: number,
  expectedModId: number,
):
  | { readonly ok: true; readonly expectedModBeforeHex: string | null; readonly expectedModAfterHex: string }
  | { readonly ok: false; readonly code: string } {
  const rawModState = readDirectRecordModChunkState(sourceFile, tableId, recordId);
  if (rawModState.hasInvalid || rawModState.count > 1) {
    return { ok: false, code: 'malformed-record-version' };
  }
  let expectedModBeforeHex: string | null = null;
  if (rawModState.count === 0) {
    if (expectedModId !== 0) {
      return { ok: false, code: 'malformed-record-version' };
    }
  } else {
    if (typeof rawModState.dataHex !== 'string') {
      return { ok: false, code: 'malformed-record-version' };
    }
    let decodedModVal: number;
    try {
      decodedModVal = decodeSerialKey(Buffer.from(rawModState.dataHex, 'hex'));
    } catch {
      return { ok: false, code: 'malformed-record-version' };
    }
    if (decodedModVal !== expectedModId) {
      return { ok: false, code: 'malformed-record-version' };
    }
    expectedModBeforeHex = rawModState.dataHex;
  }
  let expectedModAfterHex: string;
  try {
    expectedModAfterHex = encodeSerialKey(expectedModId + 1).toString('hex');
  } catch (err) {
    return { ok: false, code: classifyNativePreflightError(err) };
  }
  return { ok: true, expectedModBeforeHex, expectedModAfterHex };
}

function findSoleEvidencedSerialField(
  table: WriteCatalogTable,
  sourceBytes: Buffer,
  excludedFieldId: number,
): { readonly field: WriteCatalogField; readonly k12Hex: string } | undefined {
  let matchedSerial: { readonly field: WriteCatalogField; readonly k12Hex: string } | undefined;
  for (const catalogField of table.fields) {
    if (catalogField.autoEnter.hasCalculation) return undefined;
    if (!catalogField.autoEnter.hasSerial) continue;
    if (matchedSerial !== undefined || catalogField.id === excludedFieldId) return undefined;
    const aeOpts = catalogField.autoEnter;
    const isOnCommit =
      aeOpts.serialModeSignature === 'on-commit-evidenced' &&
      aeOpts.rawByte10 === 0x03 &&
      aeOpts.rawByte11 === 0x02;
    const isOnCreation =
      aeOpts.serialModeSignature === 'on-creation-evidenced' &&
      aeOpts.rawByte10 === 0x01 &&
      aeOpts.rawByte11 === 0x02;
    if (
      catalogField.kind !== 'normal' ||
      catalogField.type !== 'number' ||
      catalogField.global ||
      catalogField.unstored ||
      catalogField.repetitions !== 1 ||
      catalogField.id >= 128 ||
      catalogField.defLength < 26 ||
      catalogField.validation.anyFlag ||
      aeOpts.hasValue ||
      aeOpts.hasData ||
      aeOpts.lookupActive ||
      aeOpts.hasLookupBit ||
      aeOpts.lookupUndecodable ||
      (!isOnCommit && !isOnCreation) ||
      !aeOpts.prohibitModification ||
      aeOpts.replaceExisting ||
      aeOpts.hasUnknownBit40 ||
      aeOpts.serialIncrementRaw !== 1 ||
      !aeOpts.serialNextPresent ||
      aeOpts.serialNextLongOrSegment ||
      aeOpts.serialNextRawBytesHex === undefined ||
      aeOpts.serialNextExact === undefined ||
      !/^[1-9]\d*$/.test(aeOpts.serialNextExact) ||
      !catalogField.index.value ||
      catalogField.index.word
    ) {
      return undefined;
    }
    const nextBig = BigInt(aeOpts.serialNextExact);
    if (nextBig < 1n || nextBig > MAX_BOUNDED_FIELD_SERIAL) return undefined;
    try {
      if (encodeText(aeOpts.serialNextExact).toString('hex') !== aeOpts.serialNextRawBytesHex) return undefined;
      const physKinds = indexKinds(sourceBytes, table.id, catalogField.id);
      if (!physKinds.value || physKinds.word) return undefined;
    } catch {
      return undefined;
    }
    matchedSerial = { field: catalogField, k12Hex: aeOpts.serialNextRawBytesHex };
  }
  return matchedSerial;
}

function classifyTwoWordRemovalForSpaces(
  reqSource: VerifiedAlwaysRequiredTextSource,
  oldWordKeyHexes: readonly string[],
  recordId: number,
):
  | {
      readonly ok: true;
      readonly removedWordKeyHex: string;
      readonly shrunkWordKeyHex: string;
      readonly shrunkWordSurvivorRids: readonly number[];
      readonly shrunkWordBitmapBase: number;
      readonly shrunkWordBitmapWordHex: string;
    }
  | { readonly ok: false } {
  if (oldWordKeyHexes.length !== 2 || oldWordKeyHexes[0] === oldWordKeyHexes[1]) {
    return { ok: false };
  }
  let removedWordKeyHex: string | undefined;
  let shrunkWordKeyHex: string | undefined;
  let shrunkWordSurvivorRids: number[] | undefined;
  let shrunkWordBitmapBase: number | undefined;
  let shrunkWordBitmapWordHex: string | undefined;

  for (const wordKeyHex of oldWordKeyHexes) {
    const wordPosting = reqSource.sourceIdx.wordPostingsByKey.get(wordKeyHex);
    const wordRowRids = reqSource.sourceWordGroups.get(wordKeyHex);
    if (!wordPosting || !wordRowRids || !sameSortedRids(wordPosting.rids, wordRowRids)) {
      return { ok: false };
    }
    if (wordPosting.representation === 'singleton-data' && sameSortedRids(wordPosting.rids, [recordId])) {
      if (removedWordKeyHex !== undefined) return { ok: false };
      removedWordKeyHex = wordKeyHex;
    } else if (
      wordPosting.representation === 'bitmap-kv' &&
      wordPosting.bitmapBase !== undefined &&
      wordPosting.bitmapWordHex !== undefined &&
      wordPosting.rids.includes(recordId)
    ) {
      const bitmapBaseVal = wordPosting.bitmapBase;
      const allInSameWord = wordPosting.rids.every(
        (memberRid) => memberRid >= bitmapBaseVal && memberRid < bitmapBaseVal + 32,
      );
      const survivors = wordPosting.rids.filter((memberRid) => memberRid !== recordId);
      if (!allInSameWord || survivors.length < 2 || shrunkWordKeyHex !== undefined) {
        return { ok: false };
      }
      let shrunkMask = 0;
      for (const survRid of survivors) {
        shrunkMask = (shrunkMask | (1 << (survRid - bitmapBaseVal))) >>> 0;
      }
      const shrunkWordBuf = Buffer.alloc(4);
      shrunkWordBuf.writeUInt32BE(shrunkMask, 0);
      shrunkWordKeyHex = wordKeyHex;
      shrunkWordSurvivorRids = survivors;
      shrunkWordBitmapBase = bitmapBaseVal;
      shrunkWordBitmapWordHex = shrunkWordBuf.toString('hex');
    } else {
      return { ok: false };
    }
  }
  if (
    removedWordKeyHex === undefined ||
    shrunkWordKeyHex === undefined ||
    shrunkWordSurvivorRids === undefined ||
    shrunkWordBitmapBase === undefined ||
    shrunkWordBitmapWordHex === undefined
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    removedWordKeyHex,
    shrunkWordKeyHex,
    shrunkWordSurvivorRids,
    shrunkWordBitmapBase,
    shrunkWordBitmapWordHex,
  };
}

interface SimpleTimingTableMatch {
  readonly ok: true;
  readonly requiredTextFieldId: number;
  readonly uniqueNumberFieldId: number;
  readonly indexedTextFieldId: number;
  readonly unindexedTextFieldId: number;
}

function matchesSimpleTimingTableProfile(
  table: WriteCatalogTable,
  sourceBytes: Buffer,
  expectedAlways: boolean,
): SimpleTimingTableMatch | { readonly ok: false } {
  if (table.fields.length !== 4) return { ok: false };
  let requiredTextFieldId: number | undefined;
  let uniqueNumberFieldId: number | undefined;
  let indexedTextFieldId: number | undefined;
  let unindexedTextFieldId: number | undefined;

  for (const catalogField of table.fields) {
    if (
      catalogField.kind !== 'normal' ||
      catalogField.global ||
      catalogField.unstored ||
      catalogField.repetitions !== 1 ||
      catalogField.id >= 128 ||
      hasAnyAutoEnterOnField(catalogField)
    ) {
      return { ok: false };
    }
    let physKinds: { value: boolean; word: boolean };
    try {
      physKinds = indexKinds(sourceBytes, table.id, catalogField.id);
    } catch {
      return { ok: false };
    }
    if (physKinds.value !== catalogField.index.value || physKinds.word !== catalogField.index.word) {
      return { ok: false };
    }
    const valOpts = catalogField.validation;
    if (hasUnsupportedValidationOption(valOpts)) return { ok: false };

    if (valOpts.anyFlag) {
      if (valOpts.always !== expectedAlways || !valOpts.strict) return { ok: false };
      if (
        catalogField.type === 'text' &&
        valOpts.notEmpty &&
        !valOpts.unique &&
        catalogField.index.value &&
        catalogField.index.word
      ) {
        if (requiredTextFieldId !== undefined) return { ok: false };
        requiredTextFieldId = catalogField.id;
        continue;
      }
      if (
        catalogField.type === 'number' &&
        valOpts.unique &&
        !valOpts.notEmpty &&
        catalogField.index.value &&
        !catalogField.index.word
      ) {
        if (uniqueNumberFieldId !== undefined) return { ok: false };
        uniqueNumberFieldId = catalogField.id;
        continue;
      }
      return { ok: false };
    }

    if (catalogField.type !== 'text') return { ok: false };
    if (catalogField.index.value && !catalogField.index.word) {
      if (indexedTextFieldId !== undefined) return { ok: false };
      indexedTextFieldId = catalogField.id;
      continue;
    }
    if (!catalogField.index.value && !catalogField.index.word) {
      if (unindexedTextFieldId !== undefined) return { ok: false };
      unindexedTextFieldId = catalogField.id;
      continue;
    }
    return { ok: false };
  }

  if (
    requiredTextFieldId === undefined ||
    uniqueNumberFieldId === undefined ||
    indexedTextFieldId === undefined ||
    unindexedTextFieldId === undefined
  ) {
    return { ok: false };
  }
  return { ok: true, requiredTextFieldId, uniqueNumberFieldId, indexedTextFieldId, unindexedTextFieldId };
}

function matchesSimpleEntryTimingTableProfile(
  table: WriteCatalogTable,
  sourceBytes: Buffer,
):
  | { readonly ok: true; readonly requiredTextFieldId: number; readonly unindexedTextFieldId: number }
  | { readonly ok: false } {
  const matched = matchesSimpleTimingTableProfile(table, sourceBytes, false);
  if (!matched.ok) return { ok: false };
  return {
    ok: true,
    requiredTextFieldId: matched.requiredTextFieldId,
    unindexedTextFieldId: matched.unindexedTextFieldId,
  };
}

function isOrdinaryNonBlankTextInput(callerInput: ReadonlyMap<number, string | null>, fieldId: number): boolean {
  if (!callerInput.has(fieldId)) return false;
  const inputVal = callerInput.get(fieldId);
  return typeof inputVal === 'string' && inputVal.length > 0 && inputVal.trim() !== '' && isPrintableAscii(inputVal);
}

function verifyUniqueNumberRowsAndIndexForInsert(
  snapshot: Snapshot,
  sourceBytes: Buffer,
  tableId: number,
  fieldId: number,
  targetCanon: string,
  cancel?: Cancellation,
):
  | {
      readonly ok: true;
      readonly comparedRecords: number;
      readonly matchedRids: readonly number[];
      readonly expectedKeyHex: string;
      readonly sourceComplete: CompleteNumberValueIndex;
    }
  | { readonly ok: false; readonly code: string; readonly recordId?: number } {
  const physicalScan = scanPhysicalScalarFieldForTable(sourceBytes, tableId, fieldId, cancel);
  if (!physicalScan.ok) {
    return { ok: false, code: 'field-storage-state-mismatch' };
  }
  const emptyKeyHex = EMPTY_KEY.toString('hex');
  let expectedKeyHex: string;
  try {
    expectedKeyHex = valueIndexKey('number', targetCanon).toString('hex');
  } catch (err) {
    return { ok: false, code: classifyNativePreflightError(err) };
  }
  let comparedRecords = 0;
  const seenRids = new Set<number>();
  const sourceRowGroups = new Map<string, number[]>();
  const matchedRids: number[] = [];

  for (const existing of snapshot.rawRecordsWithMeta(tableId, cancel)) {
    if (typeof existing.id !== 'number' || !Number.isSafeInteger(existing.id) || existing.id <= 0) {
      return { ok: false, code: 'invalid-record-id' };
    }
    if (seenRids.has(existing.id)) {
      return { ok: false, code: 'duplicate-record-id', recordId: existing.id };
    }
    seenRids.add(existing.id);
    comparedRecords++;
    if (!physicalScan.valuesByRid.has(existing.id)) {
      return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
    }
    const physicalEntry = physicalScan.valuesByRid.get(existing.id) ?? null;
    const cellReps = existing.values.get(fieldId);
    if (cellReps && cellReps.length > 1) {
      return { ok: false, code: 'unverified-existing-repeating-in-unique-field', recordId: existing.id };
    }
    const rawCell = cellReps?.[0];
    let rowKeyHex: string;
    if (physicalEntry === null) {
      if (rawCell !== undefined) {
        return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
      }
      rowKeyHex = emptyKeyHex;
    } else {
      if (rawCell !== physicalEntry.text) {
        return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
      }
      const rowCanon = canonicalDecimal(physicalEntry.text);
      if (rowCanon === undefined) {
        return { ok: false, code: 'unverified-existing-non-numeric-in-unique-field', recordId: existing.id };
      }
      if (rowCanon === targetCanon) {
        matchedRids.push(existing.id);
      }
      try {
        rowKeyHex = valueIndexKey('number', rowCanon).toString('hex');
      } catch (err) {
        return { ok: false, code: classifyNativePreflightError(err), recordId: existing.id };
      }
    }
    let groupList = sourceRowGroups.get(rowKeyHex);
    if (!groupList) {
      groupList = [];
      sourceRowGroups.set(rowKeyHex, groupList);
    }
    groupList.push(existing.id);
  }
  if (physicalScan.valuesByRid.size !== seenRids.size) {
    return { ok: false, code: 'field-storage-state-mismatch' };
  }
  for (const groupList of sourceRowGroups.values()) {
    groupList.sort((leftRid, rightRid) => leftRid - rightRid);
  }
  matchedRids.sort((leftRid, rightRid) => leftRid - rightRid);

  const sourceComplete = inspectCompleteNumberValueIndex(sourceBytes, tableId, fieldId);
  if (
    !sourceComplete.ok ||
    !isStrictlyOrderedKeyHexes(sourceComplete.orderedKeyHexes) ||
    !verifyGroupsMatchCompleteIndex(sourceComplete, sourceRowGroups)
  ) {
    return { ok: false, code: 'index-state-mismatch' };
  }
  return { ok: true, comparedRecords, matchedRids, expectedKeyHex, sourceComplete };
}

interface VerifiedTextValueWordIndex {
  readonly ok: true;
  readonly valueEntries: number;
  readonly valueDistinctKeys: number;
  readonly wordEntries: number;
  readonly wordDistinctKeys: number;
  readonly orderedValueKeyHexes: readonly string[];
  readonly orderedWordKeyHexes: readonly string[];
  readonly valuePostings: ReadonlyMap<string, readonly number[]>;
  readonly wordPostings: ReadonlyMap<string, readonly number[]>;
  readonly valuePostingsByKey: ReadonlyMap<string, NumberValuePostingSnapshot>;
  readonly wordPostingsByKey: ReadonlyMap<string, NumberValuePostingSnapshot>;
}

function inspectExactTextValueWordIndex(
  buf: Buffer,
  tableId: number,
  fieldId: number,
): VerifiedTextValueWordIndex | { readonly ok: false } {
  try {
    const sourceDb = new FmpDatabase(bufferSource(buf));
    let kv16Count = 0;
    let kv17Count = 0;
    let valueEntries = -1;
    let valueDistinctKeys = -1;
    let wordEntries = -1;
    let wordDistinctKeys = -1;
    const valuePostings = new Map<string, number[]>();
    const wordPostings = new Map<string, number[]>();
    const valueSeenByKey = new Map<string, Set<number>>();
    const wordSeenByKey = new Map<string, Set<number>>();
    const valueChunkMetaByKey = new Map<
      string,
      {
        readonly signatures: string[];
        chunkCount: number;
        singleDataOnly: boolean;
        singleBitmapBase?: number;
        singleBitmapWordHex?: string;
      }
    >();
    const wordChunkMetaByKey = new Map<
      string,
      {
        readonly signatures: string[];
        chunkCount: number;
        singleDataOnly: boolean;
        singleBitmapBase?: number;
        singleBitmapWordHex?: string;
      }
    >();
    const orderedValueKeyHexes: string[] = [];
    const orderedWordKeyHexes: string[] = [];
    let lastValueKeyHex: string | undefined;
    let lastWordKeyHex: string | undefined;
    const allValueSeenRids = new Set<number>();
    let totalValueRids = 0;
    let totalWordRids = 0;

    for (const { path, chunk } of sourceDb.file.chunks(undefined, [tableId, 1, fieldId])) {
      if (path.length === 3) {
        if (chunk.type !== 'kv' || chunk.wide || chunk.data.length !== 16 || (chunk.key !== 16 && chunk.key !== 17)) {
          return { ok: false };
        }
        const counterBuf = Buffer.from(chunk.data);
        const entriesBig = counterBuf.readBigUInt64BE(0);
        const distinctBig = counterBuf.readBigUInt64BE(8);
        if (entriesBig > BigInt(Number.MAX_SAFE_INTEGER) || distinctBig > BigInt(Number.MAX_SAFE_INTEGER)) {
          return { ok: false };
        }
        if (chunk.key === 16) {
          kv16Count++;
          if (kv16Count > 1) return { ok: false };
          valueEntries = Number(entriesBig);
          valueDistinctKeys = Number(distinctBig);
        } else {
          kv17Count++;
          if (kv17Count > 1) return { ok: false };
          wordEntries = Number(entriesBig);
          wordDistinctKeys = Number(distinctBig);
        }
        continue;
      }
      if (path.length !== 5 || path[3].length !== 1 || (path[3][0] !== 0 && path[3][0] !== 1) || path[4].length === 0) {
        return { ok: false };
      }
      const kindByte = path[3][0];
      const keyHex = Buffer.from(path[4]).toString('hex');
      const postingsMap = kindByte === 0 ? valuePostings : wordPostings;
      const seenMap = kindByte === 0 ? valueSeenByKey : wordSeenByKey;
      const chunkMetaMap = kindByte === 0 ? valueChunkMetaByKey : wordChunkMetaByKey;
      const orderedKeys = kindByte === 0 ? orderedValueKeyHexes : orderedWordKeyHexes;
      const priorKeyHex = kindByte === 0 ? lastValueKeyHex : lastWordKeyHex;
      let ridList = postingsMap.get(keyHex);
      let seenRids = seenMap.get(keyHex);
      let chunkMeta = chunkMetaMap.get(keyHex);
      if (!ridList || !seenRids || !chunkMeta) {
        if (priorKeyHex !== undefined && priorKeyHex === keyHex) return { ok: false };
        ridList = [];
        seenRids = new Set<number>();
        chunkMeta = { signatures: [], chunkCount: 0, singleDataOnly: false };
        postingsMap.set(keyHex, ridList);
        seenMap.set(keyHex, seenRids);
        chunkMetaMap.set(keyHex, chunkMeta);
        orderedKeys.push(keyHex);
      } else if (priorKeyHex !== keyHex) {
        return { ok: false };
      }
      if (kindByte === 0) {
        lastValueKeyHex = keyHex;
      } else {
        lastWordKeyHex = keyHex;
      }
      if (chunk.type === 'data') {
        const decodedRid = decodeCanonicalIndexRid(chunk.data);
        if (decodedRid === undefined || seenRids.has(decodedRid)) return { ok: false };
        if (kindByte === 0) {
          if (allValueSeenRids.has(decodedRid)) return { ok: false };
          allValueSeenRids.add(decodedRid);
          totalValueRids++;
        } else {
          totalWordRids++;
        }
        seenRids.add(decodedRid);
        ridList.push(decodedRid);
        chunkMeta.chunkCount++;
        chunkMeta.signatures.push(`data:${Buffer.from(chunk.data).toString('hex')}`);
        chunkMeta.singleDataOnly = chunkMeta.chunkCount === 1;
        chunkMeta.singleBitmapBase = undefined;
        chunkMeta.singleBitmapWordHex = undefined;
      } else if (chunk.type === 'kv') {
        if (
          typeof chunk.key !== 'number' ||
          !Number.isSafeInteger(chunk.key) ||
          chunk.key < 0 ||
          chunk.data.length === 0 ||
          chunk.data.length % 4 !== 0
        ) {
          return { ok: false };
        }
        const bitmapBuf = Buffer.from(chunk.data);
        let chunkBits = 0;
        for (let wordIdx = 0; wordIdx < bitmapBuf.length / 4; wordIdx++) {
          const wordVal = bitmapBuf.readUInt32BE(wordIdx * 4);
          for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
            if (((wordVal >>> bitIdx) & 1) === 0) continue;
            const memberRid = chunk.key + wordIdx * 32 + bitIdx;
            if (!Number.isSafeInteger(memberRid) || memberRid <= 0 || seenRids.has(memberRid)) {
              return { ok: false };
            }
            if (kindByte === 0) {
              if (allValueSeenRids.has(memberRid)) return { ok: false };
              allValueSeenRids.add(memberRid);
              totalValueRids++;
            } else {
              totalWordRids++;
            }
            seenRids.add(memberRid);
            ridList.push(memberRid);
            chunkBits++;
          }
        }
        if (chunkBits === 0) return { ok: false };
        const dataHex = bitmapBuf.toString('hex');
        chunkMeta.chunkCount++;
        chunkMeta.signatures.push(`kv:${chunk.key}:${chunk.wide ? 'w' : 'n'}:${dataHex}`);
        chunkMeta.singleDataOnly = false;
        if (chunkMeta.chunkCount === 1 && bitmapBuf.length === 4) {
          chunkMeta.singleBitmapBase = chunk.key;
          chunkMeta.singleBitmapWordHex = dataHex;
        } else {
          chunkMeta.singleBitmapBase = undefined;
          chunkMeta.singleBitmapWordHex = undefined;
        }
      } else {
        return { ok: false };
      }
    }

    if (
      kv16Count !== 1 ||
      kv17Count !== 1 ||
      valueEntries !== totalValueRids ||
      valueDistinctKeys !== valuePostings.size ||
      orderedValueKeyHexes.length !== valuePostings.size ||
      wordEntries !== totalWordRids ||
      wordDistinctKeys !== wordPostings.size ||
      orderedWordKeyHexes.length !== wordPostings.size
    ) {
      return { ok: false };
    }

    const valuePostingsByKey = new Map<string, NumberValuePostingSnapshot>();
    for (const keyHex of orderedValueKeyHexes) {
      const ridList = valuePostings.get(keyHex);
      const chunkMeta = valueChunkMetaByKey.get(keyHex);
      if (!ridList || !chunkMeta) return { ok: false };
      ridList.sort((leftRid, rightRid) => leftRid - rightRid);
      const representation: NumberValuePostingSnapshot['representation'] =
        chunkMeta.chunkCount === 1 && chunkMeta.singleDataOnly
          ? 'singleton-data'
          : chunkMeta.chunkCount === 1 &&
              chunkMeta.singleBitmapBase !== undefined &&
              chunkMeta.singleBitmapWordHex !== undefined
            ? 'bitmap-kv'
            : 'multi-chunk';
      valuePostingsByKey.set(keyHex, {
        keyHex,
        rids: ridList,
        representation,
        ...(chunkMeta.singleBitmapBase !== undefined ? { bitmapBase: chunkMeta.singleBitmapBase } : {}),
        ...(chunkMeta.singleBitmapWordHex !== undefined ? { bitmapWordHex: chunkMeta.singleBitmapWordHex } : {}),
        chunkSignature: chunkMeta.signatures.join(';'),
      });
    }
    const wordPostingsByKey = new Map<string, NumberValuePostingSnapshot>();
    for (const keyHex of orderedWordKeyHexes) {
      const ridList = wordPostings.get(keyHex);
      const chunkMeta = wordChunkMetaByKey.get(keyHex);
      if (!ridList || !chunkMeta) return { ok: false };
      ridList.sort((leftRid, rightRid) => leftRid - rightRid);
      const representation: NumberValuePostingSnapshot['representation'] =
        chunkMeta.chunkCount === 1 && chunkMeta.singleDataOnly
          ? 'singleton-data'
          : chunkMeta.chunkCount === 1 &&
              chunkMeta.singleBitmapBase !== undefined &&
              chunkMeta.singleBitmapWordHex !== undefined
            ? 'bitmap-kv'
            : 'multi-chunk';
      wordPostingsByKey.set(keyHex, {
        keyHex,
        rids: ridList,
        representation,
        ...(chunkMeta.singleBitmapBase !== undefined ? { bitmapBase: chunkMeta.singleBitmapBase } : {}),
        ...(chunkMeta.singleBitmapWordHex !== undefined ? { bitmapWordHex: chunkMeta.singleBitmapWordHex } : {}),
        chunkSignature: chunkMeta.signatures.join(';'),
      });
    }

    const semIdx = semanticIndex(buf, tableId, fieldId);
    const semValCtr = semIdx.get('kv16');
    const semWordCtr = semIdx.get('kv17');
    if (
      !semValCtr ||
      !semWordCtr ||
      semValCtr[0] !== valueEntries ||
      semValCtr[1] !== valueDistinctKeys ||
      semWordCtr[0] !== wordEntries ||
      semWordCtr[1] !== wordDistinctKeys ||
      semIdx.size !== 2 + valuePostings.size + wordPostings.size
    ) {
      return { ok: false };
    }
    for (const [semKey, semRids] of semIdx) {
      if (semKey === 'kv16' || semKey === 'kv17') continue;
      if (semRids.includes(-1)) return { ok: false };
      if (semKey.startsWith('0.')) {
        const expectedRids = valuePostings.get(semKey.slice(2));
        if (!expectedRids || !sameSortedRids(semRids, expectedRids)) return { ok: false };
      } else if (semKey.startsWith('1.')) {
        const expectedRids = wordPostings.get(semKey.slice(2));
        if (!expectedRids || !sameSortedRids(semRids, expectedRids)) return { ok: false };
      } else {
        return { ok: false };
      }
    }

    return {
      ok: true,
      valueEntries,
      valueDistinctKeys,
      wordEntries,
      wordDistinctKeys,
      orderedValueKeyHexes,
      orderedWordKeyHexes,
      valuePostings,
      wordPostings,
      valuePostingsByKey,
      wordPostingsByKey,
    };
  } catch {
    return { ok: false };
  }
}

function verifyGroupsMatchTextIndex(
  textIdx: VerifiedTextValueWordIndex,
  expectedValueGroups: ReadonlyMap<string, readonly number[]>,
  expectedWordGroups: ReadonlyMap<string, readonly number[]>,
): boolean {
  let expectedValEntries = 0;
  for (const groupRids of expectedValueGroups.values()) {
    expectedValEntries += groupRids.length;
  }
  if (
    textIdx.valueEntries !== expectedValEntries ||
    textIdx.valueDistinctKeys !== expectedValueGroups.size ||
    textIdx.valuePostingsByKey.size !== expectedValueGroups.size
  ) {
    return false;
  }
  for (const [groupKeyHex, expectedRids] of expectedValueGroups) {
    const posting = textIdx.valuePostingsByKey.get(groupKeyHex);
    if (!posting || !sameSortedRids(posting.rids, expectedRids)) {
      return false;
    }
  }
  let expectedWordEntries = 0;
  for (const groupRids of expectedWordGroups.values()) {
    expectedWordEntries += groupRids.length;
  }
  if (
    textIdx.wordEntries !== expectedWordEntries ||
    textIdx.wordDistinctKeys !== expectedWordGroups.size ||
    textIdx.wordPostingsByKey.size !== expectedWordGroups.size
  ) {
    return false;
  }
  for (const [groupKeyHex, expectedRids] of expectedWordGroups) {
    const posting = textIdx.wordPostingsByKey.get(groupKeyHex);
    if (!posting || !sameSortedRids(posting.rids, expectedRids)) {
      return false;
    }
  }
  return true;
}

interface VerifiedAlwaysUniqueNumberSource {
  readonly ok: true;
  readonly comparedRecords: number;
  readonly targetOldRawText: string;
  readonly targetOldCanon: string;
  readonly targetOldBytesHex: string;
  readonly targetOldKeyHex: string;
  readonly canonToRid: ReadonlyMap<string, number>;
  readonly sourceRowGroups: ReadonlyMap<string, readonly number[]>;
  readonly sourceComplete: CompleteNumberValueIndex;
}

function verifyAlwaysUniqueNumberRowsAndIndex(
  snapshot: Snapshot,
  sourceBytes: Buffer,
  tableId: number,
  fieldId: number,
  targetRecordId: number,
  expectedModId: number,
  cancel?: Cancellation,
): VerifiedAlwaysUniqueNumberSource | { readonly ok: false; readonly code: string; readonly recordId?: number } {
  const physicalScan = scanPhysicalScalarFieldForTable(sourceBytes, tableId, fieldId, cancel);
  if (!physicalScan.ok) {
    return { ok: false, code: 'field-storage-state-mismatch', recordId: targetRecordId };
  }
  let comparedRecords = 0;
  const seenRids = new Set<number>();
  const canonToRid = new Map<string, number>();
  const sourceRowGroups = new Map<string, number[]>();
  let matchedTargetRowVersion = false;

  for (const existing of snapshot.rawRecordsWithMeta(tableId, cancel)) {
    if (typeof existing.id !== 'number' || !Number.isSafeInteger(existing.id) || existing.id <= 0) {
      return { ok: false, code: 'invalid-record-id', recordId: targetRecordId };
    }
    if (seenRids.has(existing.id)) {
      return { ok: false, code: 'duplicate-record-id', recordId: existing.id };
    }
    seenRids.add(existing.id);
    comparedRecords++;
    if (existing.id === targetRecordId && existing.modId === expectedModId) {
      matchedTargetRowVersion = true;
    }
    if (!physicalScan.valuesByRid.has(existing.id)) {
      return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
    }
    const physicalEntry = physicalScan.valuesByRid.get(existing.id) ?? null;
    const cellReps = existing.values.get(fieldId);
    if (cellReps && cellReps.length > 1) {
      return { ok: false, code: 'unverified-existing-repeating-in-unique-field', recordId: existing.id };
    }
    const rawCell = cellReps?.[0];
    if (physicalEntry === null) {
      if (rawCell !== undefined) {
        return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
      }
      return { ok: false, code: 'unverified-active-validation-always-timing', recordId: existing.id };
    }
    if (rawCell !== physicalEntry.text) {
      return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
    }
    const rowCanon = canonicalDecimal(physicalEntry.text);
    if (rowCanon === undefined) {
      return { ok: false, code: 'unverified-existing-non-numeric-in-unique-field', recordId: existing.id };
    }
    if (canonToRid.has(rowCanon)) {
      return { ok: false, code: 'unverified-active-validation-always-timing', recordId: existing.id };
    }
    canonToRid.set(rowCanon, existing.id);
    let rowKeyHex: string;
    try {
      checkNumberText(physicalEntry.text);
      if (encodeText(physicalEntry.text).toString('hex') !== physicalEntry.dataHex) {
        return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
      }
      rowKeyHex = valueIndexKey('number', rowCanon).toString('hex');
    } catch (err) {
      return { ok: false, code: classifyNativePreflightError(err), recordId: existing.id };
    }
    if (sourceRowGroups.has(rowKeyHex)) {
      return { ok: false, code: 'unverified-active-validation-always-timing', recordId: existing.id };
    }
    sourceRowGroups.set(rowKeyHex, [existing.id]);
  }
  if (physicalScan.valuesByRid.size !== seenRids.size || !matchedTargetRowVersion) {
    return { ok: false, code: 'field-storage-state-mismatch', recordId: targetRecordId };
  }

  const targetPhysical = physicalScan.valuesByRid.get(targetRecordId) ?? null;
  if (targetPhysical === null) {
    return { ok: false, code: 'field-storage-state-mismatch', recordId: targetRecordId };
  }
  const targetOldRawText = targetPhysical.text;
  const targetOldCanon = canonicalDecimal(targetOldRawText);
  if (targetOldCanon === undefined) {
    return { ok: false, code: 'unverified-existing-non-numeric-in-unique-field', recordId: targetRecordId };
  }
  let targetOldKeyHex: string;
  try {
    targetOldKeyHex = valueIndexKey('number', targetOldCanon).toString('hex');
  } catch (err) {
    return { ok: false, code: classifyNativePreflightError(err), recordId: targetRecordId };
  }

  const sourceComplete = inspectCompleteNumberValueIndex(sourceBytes, tableId, fieldId);
  if (
    !sourceComplete.ok ||
    !isStrictlyOrderedKeyHexes(sourceComplete.orderedKeyHexes) ||
    !verifyGroupsMatchCompleteIndex(sourceComplete, sourceRowGroups)
  ) {
    return { ok: false, code: 'index-state-mismatch', recordId: targetRecordId };
  }
  for (const postingSnap of sourceComplete.postingsByKey.values()) {
    if (postingSnap.representation !== 'singleton-data' || postingSnap.rids.length !== 1) {
      return { ok: false, code: 'unverified-active-validation-always-timing', recordId: targetRecordId };
    }
  }
  const targetPosting = sourceComplete.postingsByKey.get(targetOldKeyHex);
  if (
    !targetPosting ||
    targetPosting.representation !== 'singleton-data' ||
    !sameSortedRids(targetPosting.rids, [targetRecordId])
  ) {
    return { ok: false, code: 'index-state-mismatch', recordId: targetRecordId };
  }

  return {
    ok: true,
    comparedRecords,
    targetOldRawText,
    targetOldCanon,
    targetOldBytesHex: targetPhysical.dataHex,
    targetOldKeyHex,
    canonToRid,
    sourceRowGroups,
    sourceComplete,
  };
}

interface VerifiedAlwaysRequiredTextSource {
  readonly ok: true;
  readonly targetRawText: string;
  readonly targetBytesHex: string;
  readonly targetIsThreeSpaces: boolean;
  readonly targetIsOrdinary: boolean;
  readonly sourceValueGroups: ReadonlyMap<string, readonly number[]>;
  readonly sourceWordGroups: ReadonlyMap<string, readonly number[]>;
  readonly sourceIdx: VerifiedTextValueWordIndex;
}

function verifyAlwaysRequiredTextRowsAndIndex(
  snapshot: Snapshot,
  sourceBytes: Buffer,
  tableId: number,
  fieldId: number,
  targetRecordId: number,
  expectedModId: number,
  cancel?: Cancellation,
  unsupportedRowCode = 'unverified-active-validation-always-timing',
): VerifiedAlwaysRequiredTextSource | { readonly ok: false; readonly code: string; readonly recordId?: number } {
  const physicalScan = scanPhysicalScalarFieldForTable(sourceBytes, tableId, fieldId, cancel);
  if (!physicalScan.ok) {
    return { ok: false, code: 'field-storage-state-mismatch', recordId: targetRecordId };
  }
  const seenRids = new Set<number>();
  const sourceValueGroups = new Map<string, number[]>();
  const sourceWordGroups = new Map<string, number[]>();
  let matchedTargetRowVersion = false;

  for (const existing of snapshot.rawRecordsWithMeta(tableId, cancel)) {
    if (typeof existing.id !== 'number' || !Number.isSafeInteger(existing.id) || existing.id <= 0) {
      return { ok: false, code: 'invalid-record-id', recordId: targetRecordId };
    }
    if (seenRids.has(existing.id)) {
      return { ok: false, code: 'duplicate-record-id', recordId: existing.id };
    }
    seenRids.add(existing.id);
    if (existing.id === targetRecordId && existing.modId === expectedModId) {
      matchedTargetRowVersion = true;
    }
    if (!physicalScan.valuesByRid.has(existing.id)) {
      return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
    }
    const physicalEntry = physicalScan.valuesByRid.get(existing.id) ?? null;
    const cellReps = existing.values.get(fieldId);
    if (cellReps && cellReps.length > 1) {
      return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
    }
    const rawCell = cellReps?.[0];
    if (physicalEntry === null) {
      if (rawCell !== undefined) {
        return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
      }
      return { ok: false, code: unsupportedRowCode, recordId: existing.id };
    }
    if (rawCell !== physicalEntry.text) {
      return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
    }
    const rowText = physicalEntry.text;
    const rowIsThreeSpaces = rowText === '   ';
    const rowIsOrdinary = rowText.length > 0 && rowText.trim() !== '' && isPrintableAscii(rowText);
    if (!rowIsThreeSpaces && !rowIsOrdinary) {
      return { ok: false, code: unsupportedRowCode, recordId: existing.id };
    }
    let rowValKeyHex: string;
    let rowWordKeyHexes: string[];
    try {
      if (encodeText(rowText).toString('hex') !== physicalEntry.dataHex) {
        return { ok: false, code: 'field-storage-state-mismatch', recordId: existing.id };
      }
      rowValKeyHex = valueIndexKey('text', rowText).toString('hex');
      rowWordKeyHexes = wordKeys(rowText).map((wordBuf) => wordBuf.toString('hex'));
    } catch (err) {
      return { ok: false, code: classifyNativePreflightError(err), recordId: existing.id };
    }
    let valGroupList = sourceValueGroups.get(rowValKeyHex);
    if (!valGroupList) {
      valGroupList = [];
      sourceValueGroups.set(rowValKeyHex, valGroupList);
    }
    valGroupList.push(existing.id);
    for (const wordKeyHex of rowWordKeyHexes) {
      let wordGroupList = sourceWordGroups.get(wordKeyHex);
      if (!wordGroupList) {
        wordGroupList = [];
        sourceWordGroups.set(wordKeyHex, wordGroupList);
      }
      wordGroupList.push(existing.id);
    }
  }
  if (physicalScan.valuesByRid.size !== seenRids.size || !matchedTargetRowVersion) {
    return { ok: false, code: 'field-storage-state-mismatch', recordId: targetRecordId };
  }
  for (const valGroupList of sourceValueGroups.values()) {
    valGroupList.sort((leftRid, rightRid) => leftRid - rightRid);
  }
  for (const wordGroupList of sourceWordGroups.values()) {
    wordGroupList.sort((leftRid, rightRid) => leftRid - rightRid);
  }

  const targetPhysical = physicalScan.valuesByRid.get(targetRecordId) ?? null;
  if (targetPhysical === null) {
    return { ok: false, code: 'field-storage-state-mismatch', recordId: targetRecordId };
  }
  const sourceIdx = inspectExactTextValueWordIndex(sourceBytes, tableId, fieldId);
  if (
    !sourceIdx.ok ||
    !isStrictlyOrderedKeyHexes(sourceIdx.orderedValueKeyHexes) ||
    !isStrictlyOrderedKeyHexes(sourceIdx.orderedWordKeyHexes) ||
    !verifyGroupsMatchTextIndex(sourceIdx, sourceValueGroups, sourceWordGroups)
  ) {
    return { ok: false, code: 'index-state-mismatch', recordId: targetRecordId };
  }

  const targetRawText = targetPhysical.text;
  return {
    ok: true,
    targetRawText,
    targetBytesHex: targetPhysical.dataHex,
    targetIsThreeSpaces: targetRawText === '   ',
    targetIsOrdinary: targetRawText.length > 0 && targetRawText.trim() !== '' && isPrintableAscii(targetRawText),
    sourceValueGroups,
    sourceWordGroups,
    sourceIdx,
  };
}

function inspectPriorMissingRequiredTextState(
  sourceBytes: Buffer,
  tableId: number,
  recordId: number,
  fieldId: number,
  expectedValueKeyHex: string,
): boolean {
  try {
    const sourceDb = new FmpDatabase(bufferSource(sourceBytes));
    if (hasPhysicalFieldChunk(sourceDb.file, tableId, recordId, fieldId)) {
      return false;
    }
    const idxCheck = inspectExactTextValueWordIndex(sourceBytes, tableId, fieldId);
    if (!idxCheck.ok) {
      return false;
    }
    const emptyValRids = idxCheck.valuePostings.get(expectedValueKeyHex);
    if (!emptyValRids) {
      return false;
    }
    let targetCount = 0;
    for (const memberRid of emptyValRids) {
      if (memberRid === recordId) targetCount++;
    }
    if (targetCount !== 1) {
      return false;
    }
    for (const [postingKeyHex, postingRids] of idxCheck.valuePostings) {
      if (postingKeyHex === expectedValueKeyHex) continue;
      if (postingRids.includes(recordId)) {
        return false;
      }
    }
    for (const postingRids of idxCheck.wordPostings.values()) {
      if (postingRids.includes(recordId)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function refuse(
  category: RefusalCategory,
  code: string,
  extra?: {
    tableId?: number;
    fieldId?: number;
    recordId?: number;
    missingEvidence?: string;
    profileId?: WriteProfileId;
  },
): WriteRefusal {
  return deepFreeze({
    ok: false as const,
    kind: 'refusal' as const,
    category,
    code,
    publicationGate: 'closed' as const,
    profileId: extra?.profileId ?? R6_A_PROFILE_ID,
    ...(extra?.tableId !== undefined ? { tableId: extra.tableId } : {}),
    ...(extra?.fieldId !== undefined ? { fieldId: extra.fieldId } : {}),
    ...(extra?.recordId !== undefined ? { recordId: extra.recordId } : {}),
    ...(extra?.missingEvidence !== undefined ? { missingEvidence: extra.missingEvidence } : {}),
  });
}

/** Explicit closed-gate status helper, kept distinct from validation rejection and evidence-driven refusal. */
export function writeGateStatus(): WriteRefusal {
  return refuse('write-gate-closed', 'product-write-gate-closed');
}

function isPrintableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function asciiUpper(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out += c >= 0x61 && c <= 0x7a ? String.fromCharCode(c - 32) : text[i];
  }
  return out;
}

/** Tables transitively reachable from `startTableId` through decoded relationships. */
function connectedTables(wc: WriteCatalog, startTableId: number): Set<number> {
  const seen = new Set<number>([startTableId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of wc.relationships) {
      if (r.leftTableId === undefined || r.rightTableId === undefined) continue;
      if (seen.has(r.leftTableId) && !seen.has(r.rightTableId)) {
        seen.add(r.rightTableId);
        grew = true;
      } else if (seen.has(r.rightTableId) && !seen.has(r.leftTableId)) {
        seen.add(r.leftTableId);
        grew = true;
      }
    }
  }
  return seen;
}

function classifyNativePreflightError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/field serial k12/i.test(msg)) return 'field-serial-k12-shape-not-supported';
  if (/child node/i.test(msg)) return 'child-node-field-not-supported';
  if (/exceeds the inline limit/i.test(msg)) return 'inline-limit-exceeded';
  if (/SCSU windows/i.test(msg)) return 'non-latin1-scsu-not-supported';
  if (/multi-line text/i.test(msg)) return 'indexed-multiline-not-supported';
  if (/declared (value|word) index absent/i.test(msg)) return 'declared-index-absent-in-file';
  if (/segment bitmaps/i.test(msg)) return 'index-segment-bitmap-not-supported';
  if (/sole|only key node/i.test(msg)) return 'index-sole-key-node-not-supported';
  if (/first key node of a leaf/i.test(msg)) return 'index-leaf-boundary-not-supported';
  if (/continues into the next leaf|spans more than one leaf/i.test(msg)) return 'spanning-leaf-not-supported';
  if (/observed word rule|observed index weight|text key length|repeated word/i.test(msg)) return 'index-key-shape-not-supported';
  if (/plain number literal|observed index-key rule|observed stored form/i.test(msg)) return 'stored-value-form-not-supported';
  if (/master-list|master record list/i.test(msg)) return 'master-list-shape-not-supported';
  if (/empty record/i.test(msg)) return 'empty-record-not-supported';
  if (/would hold no values/i.test(msg)) return 'record-would-hold-no-values';
  if (/Encryption at Rest/i.test(msg)) return 'encrypted-file-not-supported';
  if (/closed cleanly|SCN/i.test(msg)) return 'file-header-state-not-supported';
  if (/not established|not supported|outside the/i.test(msg)) return 'native-shape-not-supported';
  return 'native-preflight-failed';
}

function checkReverseFormula(
  formula: AnalyzedFormula | undefined,
  targetTableId: number,
  otherTableConnected: boolean,
  kindLabel: string,
): WriteRefusal | undefined {
  if (!formula || !formula.ok) {
    return refuse('evidence-refusal', `reverse-dependency-unprovable-formula:${formula?.reason ?? 'missing'}`);
  }
  if (formula.unresolvedRefs || formula.hasExternalRef || formula.hasDynamicOrExternalCall) {
    return refuse('evidence-refusal', 'reverse-dependency-unprovable-formula');
  }
  if (formula.refs.some((r) => r.tableId === targetTableId)) {
    return refuse('evidence-refusal', `reverse-dependency-${kindLabel}`);
  }
  if (otherTableConnected && formula.refs.some((r) => r.kind === 'calculation' && r.unstored)) {
    return refuse('evidence-refusal', 'reverse-dependency-transitive-unstored-calculation');
  }
  return undefined;
}

const DELETE_OPERATION_KEYS = new Set(['kind', 'tableId', 'recordId']);
const DELETE_VERSION_KEYS = new Set(['generation', 'sourceSha256', 'recordModId']);
const DELETE_OPTIONS_KEYS = new Set(['allowSplit', 'cancellation']);

function classifyDeletePreflightError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/container tables/i.test(msg)) return 'container-table-not-supported';
  if (/deleting the last record/i.test(msg)) return 'delete-last-record-not-supported';
  if (/record starts its leaf/i.test(msg)) return 'delete-leaf-boundary-not-supported';
  if (/does not have a single record node/i.test(msg)) return 'delete-record-node-not-supported';
  if (/modId .* does not match expected/i.test(msg)) return 'stale-record-version';
  if (/modification count key 252|key 252 shape/i.test(msg)) return 'malformed-record-version';
  if (/duplicate record \d+/i.test(msg)) return 'duplicate-record-id';
  if (/table serial \[table\] key 0/i.test(msg)) return 'table-serial-shape-not-supported';
  if (/record id not in the master list/i.test(msg)) return 'master-list-shape-not-supported';
  if (/indexed repeating (field|value)/i.test(msg)) return 'repeating-field-not-supported';
  if (
    /missing target membership|extra target membership|unexpected target membership|malformed index|counter mismatch|without kv|duplicate target record id|duplicate index counter|invalid delete key change|duplicate delete key change/i.test(
      msg,
    )
  ) {
    return 'index-state-mismatch';
  }
  return classifyNativePreflightError(err);
}

function inspectPlainDataObject(
  obj: unknown,
  allowedKeys: ReadonlySet<string>,
): { readonly ok: true; readonly values: Record<string, unknown> } | { readonly ok: false; readonly bypassKey?: string } {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || utilTypes.isProxy(obj)) {
    return { ok: false };
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false };
  }
  const keys = Reflect.ownKeys(obj);
  const values: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string') return { ok: false };
    if (FORBIDDEN_BYPASS_KEYS.has(key)) return { ok: false, bypassKey: key };
    if (!allowedKeys.has(key)) return { ok: false };
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
      return { ok: false };
    }
    values[key] = desc.value;
  }
  return { ok: true, values };
}

function planDelete(
  snapshot: Snapshot,
  principal: Principal,
  authProfile: { readonly kind: Principal['profile']['kind']; readonly raw: '5503' },
  expectedVersion: ExpectedVersion,
  operation: Extract<WriteOperationRequest, { kind: 'delete' }>,
  options?: PlanWriteOptions,
): WritePlanResult {
  const opCheck = inspectPlainDataObject(operation, DELETE_OPERATION_KEYS);
  if (!opCheck.ok) {
    if (opCheck.bypassKey !== undefined) {
      return refuse('evidence-refusal', `replay-bypass-forbidden:${opCheck.bypassKey}`, {
        profileId: R6_C_PROFILE_ID,
      });
    }
    return refuse('evidence-refusal', 'invalid-delete-operation', { profileId: R6_C_PROFILE_ID });
  }
  const tableId = opCheck.values.tableId;
  const recordId = opCheck.values.recordId;
  if (
    opCheck.values.kind !== 'delete' ||
    typeof tableId !== 'number' ||
    !Number.isSafeInteger(tableId) ||
    tableId <= 0
  ) {
    return refuse('auth-denied', 'invalid-operation-or-table', { profileId: R6_C_PROFILE_ID });
  }
  if (typeof recordId !== 'number' || !Number.isSafeInteger(recordId) || recordId <= 0) {
    return refuse('version-conflict', 'invalid-record-id', { tableId, profileId: R6_C_PROFILE_ID });
  }

  const verCheck = inspectPlainDataObject(expectedVersion, DELETE_VERSION_KEYS);
  if (!verCheck.ok) {
    if (verCheck.bypassKey !== undefined) {
      return refuse('evidence-refusal', `replay-bypass-forbidden:${verCheck.bypassKey}`, {
        tableId,
        recordId,
        profileId: R6_C_PROFILE_ID,
      });
    }
    return refuse('evidence-refusal', 'invalid-expected-version', {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }
  const expectedModId = verCheck.values.recordModId;
  if (typeof expectedModId !== 'number' || !Number.isSafeInteger(expectedModId) || expectedModId < 0) {
    return refuse('version-conflict', 'missing-expected-record-version', {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }

  let cancel: Cancellation | undefined;
  if (options !== undefined) {
    const optCheck = inspectPlainDataObject(options, DELETE_OPTIONS_KEYS);
    if (!optCheck.ok) {
      if (optCheck.bypassKey !== undefined) {
        return refuse('evidence-refusal', `replay-bypass-forbidden:${optCheck.bypassKey}`, {
          tableId,
          recordId,
          profileId: R6_C_PROFILE_ID,
        });
      }
      return refuse('evidence-refusal', 'invalid-delete-options', {
        tableId,
        recordId,
        profileId: R6_C_PROFILE_ID,
      });
    }
    if (optCheck.values.allowSplit !== undefined) {
      if (typeof optCheck.values.allowSplit !== 'boolean') {
        return refuse('evidence-refusal', 'invalid-allow-split-option', {
          tableId,
          recordId,
          profileId: R6_C_PROFILE_ID,
        });
      }
      if (optCheck.values.allowSplit === true) {
        return refuse('evidence-refusal', 'delete-split-not-supported', {
          tableId,
          recordId,
          profileId: R6_C_PROFILE_ID,
        });
      }
    }
    if (optCheck.values.cancellation !== undefined) {
      const rawCancel = optCheck.values.cancellation;
      if (
        !rawCancel ||
        typeof rawCancel !== 'object' ||
        Array.isArray(rawCancel) ||
        utilTypes.isProxy(rawCancel) ||
        typeof (rawCancel as { check?: unknown }).check !== 'function'
      ) {
        return refuse('evidence-refusal', 'invalid-cancellation-option', {
          tableId,
          recordId,
          profileId: R6_C_PROFILE_ID,
        });
      }
      cancel = rawCancel as Cancellation;
    }
  }

  cancel?.check();
  const pubTable = snapshot.catalog().tables.find((t) => t.id === tableId);
  if (!pubTable) {
    return refuse('evidence-refusal', 'unknown-table', { tableId, recordId, profileId: R6_C_PROFILE_ID });
  }

  let existingRow: { id: number; modId?: number; values: Map<number, string[]> } | undefined;
  let matchCount = 0;
  for (const r of snapshot.rawRecordsWithMeta(tableId, cancel)) {
    if (r.id === recordId) {
      matchCount++;
      if (matchCount === 1) existingRow = r;
    }
  }
  if (matchCount === 0 || !existingRow) {
    return refuse('version-conflict', 'record-not-found', { tableId, recordId, profileId: R6_C_PROFILE_ID });
  }
  if (matchCount > 1) {
    return refuse('evidence-refusal', 'duplicate-record-id', { tableId, recordId, profileId: R6_C_PROFILE_ID });
  }
  if (existingRow.modId === undefined) {
    return refuse('evidence-refusal', 'malformed-record-version', {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }
  if (existingRow.modId !== expectedModId) {
    return refuse('version-conflict', 'stale-record-version', {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }

  cancel?.check();
  const rawSourceBytes = snapshot.readRawBytes();
  const actualSourceSha256 = sha256Buf(rawSourceBytes);
  if (actualSourceSha256 !== snapshot.generation.sha256) {
    return refuse('version-conflict', 'source-digest-mismatch', {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }
  const sourceBytes = snapshot.unwrapRawBytes(rawSourceBytes);

  const deleteCancel: Cancellation = cancel ?? { deadline: Number.POSITIVE_INFINITY, check() {} };
  const effects = checkDeleteEffects(sourceBytes, tableId, deleteCancel);
  if (!effects.ok) {
    return refuse('evidence-refusal', `delete-effects:${effects.code}`, {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }
  const wc = snapshot.writeCatalog();
  if (effects.catalogDigest !== wc.catalogDigest) {
    return refuse('evidence-refusal', 'delete-catalog-digest-mismatch', {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }

  cancel?.check();
  let pre: ReturnType<typeof preflightDeleteCore>;
  try {
    pre = preflightDeleteCore(sourceBytes, {
      tableId,
      recordId,
      recordModId: expectedModId,
    });
  } catch (err) {
    return refuse('evidence-refusal', classifyDeletePreflightError(err), {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }
  if (pre.tableId !== tableId || pre.recordId !== recordId || pre.recordModId !== expectedModId) {
    return refuse('evidence-refusal', 'delete-preflight-target-mismatch', {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }

  const plannedIndexChanges: PlannedIndexChange[] = [];
  for (const c of pre.keyChanges) {
    if (!c.oldKey || c.oldKey.length === 0 || c.newKey !== null || (c.kind !== 0 && c.kind !== 1)) {
      return refuse('evidence-refusal', 'invalid-delete-key-change', {
        tableId,
        recordId,
        profileId: R6_C_PROFILE_ID,
      });
    }
    plannedIndexChanges.push({
      fieldId: c.fieldId,
      kind: c.kind,
      oldKeyHex: c.oldKey.toString('hex'),
      newKeyHex: null,
    });
  }

  let tableSerialVal: number;
  try {
    const dbBefore = new FmpDatabase(bufferSource(sourceBytes));
    const ser = readTableSerialChunk(dbBefore.file, tableId);
    if (ser.count !== 1 || !ser.data) {
      return refuse('evidence-refusal', 'table-serial-shape-not-supported', {
        tableId,
        recordId,
        profileId: R6_C_PROFILE_ID,
      });
    }
    tableSerialVal = decodeSerialKey(ser.data);
    if (!Number.isSafeInteger(tableSerialVal) || tableSerialVal < recordId) {
      return refuse('evidence-refusal', 'table-serial-shape-not-supported', {
        tableId,
        recordId,
        profileId: R6_C_PROFILE_ID,
      });
    }
  } catch {
    return refuse('evidence-refusal', 'table-serial-shape-not-supported', {
      tableId,
      recordId,
      profileId: R6_C_PROFILE_ID,
    });
  }

  cancel?.check();
  const planId = `r6c_${randomUUID()}`;
  const binding: PlanBinding = {
    database: snapshot.database,
    generation: snapshot.generation.seq,
    sourceSha256: actualSourceSha256,
    catalogDigest: effects.catalogDigest,
    principalAccountId: principal.accountId,
    principalPrivilegeSetId: principal.privilegeSetId,
    principalProfileRaw: authProfile.raw,
    tableId,
    operation: 'delete',
    recordId,
    expectedRecordModId: expectedModId,
    nextRecordModId: null,
  };

  const plan: PreparedWrite = deepFreeze({
    ok: true as const,
    kind: 'prepared-write' as const,
    publicationGate: 'closed' as const,
    publishable: false as const,
    profileId: R6_C_PROFILE_ID,
    planId,
    binding,
    callerFields: [],
    generatedFields: [],
    readDependencies: [{ kind: 'record-version' as const, tableId, recordId }],
    validationDecisions: [],
    nativeEffects: {
      operation: 'delete' as const,
      tableId,
      recordId,
      allowSplit: false,
      fieldWrites: [],
      recordModCount: { before: expectedModId, after: null, rule: 'removed-on-delete' as const },
      tableSerial: { before: tableSerialVal, after: tableSerialVal },
      fieldSerialUpdates: [],
      indexChanges: plannedIndexChanges,
    },
  });

  const boundPrincipal: Principal = deepFreeze({
    database: principal.database,
    generation: principal.generation,
    accountId: principal.accountId,
    privilegeSetId: principal.privilegeSetId,
    profile: { kind: authProfile.kind, raw: authProfile.raw },
    devOverride: principal.devOverride,
    ...(principal.localFileAccess === true ? { localFileAccess: true } : {}),
    channel: principal.channel,
    ...(principal.layouts ? { layouts: { ...principal.layouts } } : {}),
  });

  PLAN_REGISTRY.set(
    plan,
    Object.freeze({
      planId,
      profileId: R6_C_PROFILE_ID,
      binding,
      snapshot,
      principal: boundPrincipal,
      authOp: 'delete' as const,
      expectedGenerationSeq: snapshot.generation.seq,
      expectedGenerationSha256: snapshot.generation.sha256,
      expectedGenerationToken: snapshot.generation.token,
      allowSplit: false,
      generatedFieldIds: new Set<number>(),
      calculatedFieldIds: new Set<number>(),
      fieldSerialUpdates: deepFreeze([]),
      writeMap: new Map<number, string | null>(),
      indexChanges: deepFreeze(plannedIndexChanges.map((c) => ({ ...c }))),
      admittedDuplicatePostings: deepFreeze([]),
      admittedRequiredTextExceptions: deepFreeze([]),
      admittedUnchangedMissingRequiredTexts: deepFreeze([]),
      admittedUniqueNumberUpdates: deepFreeze([]),
      admittedFreshTextMemberships: deepFreeze([]),
      admittedAlwaysUpdates: deepFreeze([]),
      admittedEntryRequiredSpacesUpdates: deepFreeze([]),
      expectedTableSerialAfter: tableSerialVal,
    }),
  );

  return plan;
}

/**
 * R6-A semantic preflight and immutable write planner.
 * Order:
 *  1. Authorize + generation/version check (exits before scanning dependencies or exposing field diagnostics);
 *  2. Full raw capability and effect closure (target table + cross-table reverse dependencies + relationships);
 *  3. Proposed row (old row + explicit caller changes);
 *  4. Applicable auto-enter checks;
 *  5. Topologically ordered stored calculations evaluated over the proposed row;
 *  6. Final required/unique validation over complete target table;
 *  7. Preflight encoding, index and allocation shapes for ALL effects;
 *  8. Produce deeply frozen, internally registered PreparedWrite.
 */
export function planWrite(
  snapshot: Snapshot,
  principal: Principal,
  expectedVersion: ExpectedVersion,
  operation: WriteOperationRequest,
  options?: PlanWriteOptions,
): WritePlanResult {
  // 1a. Validate basic request shape & run write-policy admission FIRST (before any schema/field diagnostics).
  if (!operation || typeof operation !== 'object' || Array.isArray(operation) || utilTypes.isProxy(operation)) {
    return refuse('auth-denied', 'invalid-operation');
  }
  const opKind = (operation as { kind?: unknown }).kind;
  const tableId = (operation as { tableId?: unknown }).tableId;
  const authOp: WriteOperation | undefined =
    opKind === 'insert' ? 'create' : opKind === 'update' ? 'update' : opKind === 'delete' ? 'delete' : undefined;
  if (!authOp || typeof tableId !== 'number' || !Number.isInteger(tableId) || tableId <= 0) {
    return refuse('auth-denied', 'invalid-operation-or-table');
  }

  const auth = authorizeWritePolicy(snapshot, principal, authOp, tableId);
  if (auth.effect !== 'allow') {
    return refuse('auth-denied', auth.reason);
  }

  // 1b. Check generation/digest binding BEFORE inspecting tables, fields or dependencies.
  if (
    !expectedVersion ||
    typeof expectedVersion !== 'object' ||
    Array.isArray(expectedVersion) ||
    utilTypes.isProxy(expectedVersion) ||
    !Number.isInteger(expectedVersion.generation)
  ) {
    return refuse('version-conflict', 'missing-expected-generation');
  }
  if (expectedVersion.generation !== snapshot.generation.seq) {
    return refuse('version-conflict', 'stale-generation');
  }
  if (expectedVersion.sourceSha256 !== undefined && expectedVersion.sourceSha256 !== snapshot.generation.sha256) {
    return refuse('version-conflict', 'source-digest-mismatch');
  }

  if (options !== undefined && utilTypes.isProxy(options)) {
    return refuse('evidence-refusal', 'invalid-options', {
      ...(operation.kind === 'delete' ? { profileId: R6_C_PROFILE_ID } : {}),
    });
  }

  // 1c. Reject any legacy replay or dev-override flags submitted through the R6-A interface.
  const bypassKey =
    hasForbiddenBypassKey(operation) ?? hasForbiddenBypassKey(options) ?? hasForbiddenBypassKey(expectedVersion);
  if (bypassKey !== undefined) {
    return refuse('evidence-refusal', `replay-bypass-forbidden:${bypassKey}`);
  }

  if (operation.kind === 'delete') {
    return planDelete(snapshot, principal, auth.profile, expectedVersion, operation, options);
  }

  if (options?.allowSplit !== undefined && typeof options.allowSplit !== 'boolean') {
    return refuse('evidence-refusal', 'invalid-allow-split-option');
  }
  const allowSplit = options?.allowSplit ?? true;
  const cancel = options?.cancellation;

  // 1e. Verify expected record version on update (or absence on insert) BEFORE dependency/field diagnostics.
  if (operation.kind === 'update') {
    if (!Number.isInteger(operation.recordId) || operation.recordId <= 0) {
      return refuse('version-conflict', 'invalid-record-id', { tableId });
    }
    if (
      expectedVersion.recordModId === undefined ||
      !Number.isInteger(expectedVersion.recordModId) ||
      expectedVersion.recordModId < 0
    ) {
      return refuse('version-conflict', 'missing-expected-record-version', {
        tableId,
        recordId: operation.recordId,
      });
    }
  } else if (expectedVersion.recordModId !== undefined) {
    return refuse('version-conflict', 'unexpected-record-version-for-insert', { tableId });
  }

  // Check table existence; on update, read target record version before dependency/field diagnostics.
  const pubTable = snapshot.catalog().tables.find((t) => t.id === tableId);
  if (!pubTable) {
    return refuse('evidence-refusal', 'unknown-table', { tableId });
  }

  let existingRow: { id: number; modId?: number; values: Map<number, string[]> } | undefined;
  if (operation.kind === 'update') {
    for (const r of snapshot.rawRecordsWithMeta(tableId, cancel)) {
      if (r.id === operation.recordId) {
        existingRow = r;
        break;
      }
      if (r.id > operation.recordId) break;
    }
    if (!existingRow) {
      return refuse('version-conflict', 'record-not-found', { tableId, recordId: operation.recordId });
    }
    if (existingRow.modId === undefined) {
      return refuse('evidence-refusal', 'malformed-record-version', { tableId, recordId: operation.recordId });
    }
    if (existingRow.modId !== expectedVersion.recordModId) {
      return refuse('version-conflict', 'stale-record-version', { tableId, recordId: operation.recordId });
    }
  }

  // 2. Parse caller field map (distinguish omitted keys from explicit null/empty; forbid repetition keys).
  const rawInput = operation.kind === 'update' ? operation.set : operation.values;
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return refuse('evidence-refusal', 'invalid-field-map', { tableId });
  }
  const rawEntries = Object.entries(rawInput);
  if (operation.kind === 'update' && rawEntries.length === 0) {
    return refuse('evidence-refusal', 'empty-update-set', { tableId, recordId: operation.recordId });
  }
  const callerInput = new Map<number, string | null>();
  const callerExplicitNullFields = new Set<number>();
  for (const [k, v] of rawEntries) {
    if (/^\d+:\d+$/.test(k)) {
      return refuse('evidence-refusal', 'repeating-field-not-supported', { tableId });
    }
    if (!/^[1-9]\d*$/.test(k)) {
      return refuse('evidence-refusal', 'invalid-field-reference', { tableId });
    }
    if (v !== null && typeof v !== 'string') {
      return refuse('evidence-refusal', 'invalid-field-value-type', { tableId, fieldId: Number(k) });
    }
    const fid = Number(k);
    if (v === null) callerExplicitNullFields.add(fid);
    callerInput.set(fid, v === null || v === '' ? null : v);
  }

  // 3. Complete raw capability and effect closure over the entire file's raw catalog.
  const wc = snapshot.writeCatalog();
  if (wc.globalIssues.length > 0) {
    return refuse('evidence-refusal', `raw-inventory-incomplete:${wc.globalIssues[0]}`, { tableId });
  }
  for (const occ of wc.occurrences) {
    if (occ.issues.length > 0) {
      return refuse('evidence-refusal', `raw-occurrence-incomplete:${occ.issues[0]}`, { tableId });
    }
  }
  for (const rel of wc.relationships) {
    if (rel.issues.length > 0) {
      return refuse('evidence-refusal', `raw-relationship-incomplete:${rel.issues[0]}`, { tableId });
    }
    if (rel.leftTableId === tableId || rel.rightTableId === tableId) {
      if (rel.leftDelete || rel.rightDelete || rel.leftCreate || rel.rightCreate) {
        return refuse('evidence-refusal', 'relationship-cascade-unsupported', { tableId });
      }
    }
  }

  const targetTable = wc.tablesById.get(tableId);
  if (!targetTable) {
    return refuse('evidence-refusal', 'unknown-table', { tableId });
  }
  if (targetTable.issues.length > 0) {
    return refuse('evidence-refusal', `raw-table-incomplete:${targetTable.issues[0]}`, { tableId });
  }
  for (const f of targetTable.fields) {
    if (f.issues.length > 0) {
      const issue = f.issues[0];
      return refuse('evidence-refusal', `raw-field-incomplete:${issue}`, {
        tableId,
        fieldId: f.id,
        ...(issue.includes('formula-sibling-k6')
          ? {
              missingEvidence:
                'raw formula sibling k6 differs from k5 or uses an unestablished representation; native k5/k6 execution authority is not established',
            }
          : {}),
      });
    }
    if (f.autoEnter.hasUnknownBit40) {
      return refuse('evidence-refusal', 'unsupported-autoenter-unknown-option', { tableId, fieldId: f.id });
    }
    if (f.validation.unknownV1Bit08) {
      return refuse('evidence-refusal', 'unsupported-validation-unknown-option', { tableId, fieldId: f.id });
    }
    if (f.autoEnter.lookupUndecodable) {
      return refuse('evidence-refusal', 'unsupported-lookup-undecodable', { tableId, fieldId: f.id });
    }
  }

  // 3b. Cross-table reverse dependency closure (other tables & other occurrences of target table).
  const connected = connectedTables(wc, tableId);
  for (const otherTable of wc.tables) {
    if (otherTable.id === tableId) continue;
    const isConnected = connected.has(otherTable.id);
    if (otherTable.issues.length > 0) {
      return refuse('evidence-refusal', `reverse-dependency-table-incomplete:${otherTable.issues[0]}`, { tableId });
    }
    for (const ofield of otherTable.fields) {
      if (ofield.issues.length > 0) {
        if (
          isConnected ||
          (ofield.kind === 'calculation' && !ofield.unstored) ||
          ofield.autoEnter.hasCalculation ||
          ofield.autoEnter.lookupActive ||
          ofield.validation.hasCalculation ||
          ofield.kind === 'unknown' ||
          ofield.defLength < 26
        ) {
          const issue = ofield.issues[0];
          return refuse('evidence-refusal', `reverse-dependency-field-incomplete:${issue}`, {
            tableId,
            ...(issue.includes('formula-sibling-k6')
              ? {
                  missingEvidence:
                    'raw formula sibling k6 differs from k5 or uses an unestablished representation; native k5/k6 execution authority is not established',
                }
              : {}),
          });
        }
      }
      if (ofield.autoEnter.lookupActive) {
        if (ofield.autoEnter.lookupUndecodable || !ofield.autoEnter.lookup) {
          return refuse('evidence-refusal', 'reverse-dependency-undecodable-lookup', { tableId });
        }
        const targetOcc = wc.occurrencesById.get(ofield.autoEnter.lookup.occurrenceId);
        const fromOcc = ofield.autoEnter.lookup.fromId !== undefined ? wc.occurrencesById.get(ofield.autoEnter.lookup.fromId) : undefined;
        if (!targetOcc || !targetOcc.local || targetOcc.baseTableId === undefined) {
          return refuse('evidence-refusal', 'reverse-dependency-external-lookup', { tableId });
        }
        if (
          targetOcc.baseTableId === tableId ||
          fromOcc?.baseTableId === tableId ||
          (isConnected && connected.has(targetOcc.baseTableId))
        ) {
          return refuse('evidence-refusal', 'reverse-dependency-lookup', { tableId });
        }
      }
      if (ofield.kind === 'calculation' && !ofield.unstored) {
        const rev = checkReverseFormula(ofield.calculation, tableId, isConnected, 'stored-calculation');
        if (rev) return rev;
      }
      if (ofield.kind === 'normal' && ofield.autoEnter.hasCalculation) {
        const rev = checkReverseFormula(ofield.calculation, tableId, isConnected, 'autoenter-calculation');
        if (rev) return rev;
      }
      if (ofield.validation.hasCalculation) {
        const rev = checkReverseFormula(ofield.validationCalculation, tableId, isConnected, 'validation-calculation');
        if (rev) return rev;
      }
    }
  }

  // 3c. Validate caller-supplied target fields (disallow generated/calc/summary/global/container/repeating/prohibitModification).
  for (const [fid, val] of callerInput) {
    const f = targetTable.fieldsById.get(fid);
    if (!f) return refuse('evidence-refusal', 'unknown-field', { tableId, fieldId: fid });
    if (f.kind === 'calculation') {
      if (operation.kind === 'insert') {
        return refuse('evidence-refusal', 'caller-cannot-override-calculated-field', {
          tableId,
          fieldId: fid,
          missingEvidence:
            'native OData POST behavior for caller-supplied stored calculation overrides is not established; refused without claiming native rejection',
        });
      }
      return refuse('validation-rejected', 'caller-cannot-supply-calculated-field', { tableId, fieldId: fid });
    }
    if (f.kind === 'summary') {
      return refuse('evidence-refusal', 'summary-field-not-writable', { tableId, fieldId: fid });
    }
    if (f.kind !== 'normal') {
      return refuse('evidence-refusal', `unsupported-field-kind:${f.kind}`, { tableId, fieldId: fid });
    }
    if (f.global) {
      return refuse('evidence-refusal', 'global-field-not-supported', { tableId, fieldId: fid });
    }
    if (!STORED_TYPES.has(f.type)) {
      return refuse('evidence-refusal', `unsupported-field-type:${f.type}`, { tableId, fieldId: fid });
    }
    if (f.repetitions !== 1) {
      return refuse('evidence-refusal', 'repeating-field-not-supported', { tableId, fieldId: fid });
    }
    if (f.id >= 128) {
      return refuse('evidence-refusal', 'wide-field-id-not-supported', { tableId, fieldId: fid });
    }
    if (operation.kind === 'insert' && f.autoEnter.hasSerial) {
      return refuse('evidence-refusal', 'caller-cannot-override-autoenter-serial', {
        tableId,
        fieldId: fid,
        missingEvidence:
          'native OData POST behavior for caller-supplied auto-enter serial overrides is not established; refused without claiming native rejection',
      });
    }
    if (f.autoEnter.prohibitModification) {
      return refuse('validation-rejected', 'field-prohibit-modification', { tableId, fieldId: fid });
    }
    if (f.autoEnter.hasCalculation) {
      return refuse('evidence-refusal', 'caller-cannot-write-autoenter-calculation-field', {
        tableId,
        fieldId: fid,
        missingEvidence:
          'R6-A admits only positively unaffected untouched auto-enter calculation destinations on update; caller destination writes are refused',
      });
    }
    if (f.type === 'number' && val !== null) {
      if (canonicalDecimal(val) === undefined) {
        return refuse('validation-rejected', 'validation-invalid-number', { tableId, fieldId: fid });
      }
      try {
        checkNumberText(val);
      } catch {
        return refuse('evidence-refusal', 'unsupported-number-storage-form', { tableId, fieldId: fid });
      }
    }
  }

  // 3d. Target-table auto-enter closure (insert vs update).
  const plannedSerialFields: { field: WriteCatalogField; mode: 'on-commit' | 'on-creation' }[] = [];
  const plannedUuidFields: WriteCatalogField[] = [];
  for (const f of targetTable.fields) {
    if (f.kind !== 'normal') continue;
    const ae = f.autoEnter;
    if (operation.kind === 'insert') {
      if (ae.hasValue) return refuse('evidence-refusal', 'unsupported-autoenter-value', { tableId, fieldId: f.id });
      if (ae.hasData) return refuse('evidence-refusal', 'unsupported-autoenter-data', { tableId, fieldId: f.id });
      if (ae.lookupActive) return refuse('evidence-refusal', 'unsupported-autoenter-lookup', { tableId, fieldId: f.id });
      if (ae.hasCalculation && ae.hasSerial) {
        return refuse('evidence-refusal', 'unsupported-combined-uuid-and-serial-fields', { tableId, fieldId: f.id });
      }
      if (ae.hasCalculation) {
        plannedUuidFields.push(f);
        continue;
      }
      if (ae.hasSerial) {
        if (f.type !== 'number') {
          return refuse('evidence-refusal', 'unsupported-autoenter-serial-non-numeric', {
            tableId,
            fieldId: f.id,
            missingEvidence: 'bounded R6-B profile admits numeric field serials only',
          });
        }
        if (f.global || f.repetitions !== 1 || f.id >= 128 || f.defLength < 26) {
          return refuse('evidence-refusal', 'unsupported-autoenter-serial-shape', { tableId, fieldId: f.id });
        }
        const isOnCommit =
          ae.serialModeSignature === 'on-commit-evidenced' &&
          ae.rawByte10 === 0x03 &&
          ae.rawByte11 === 0x02;
        const isOnCreation =
          ae.serialModeSignature === 'on-creation-evidenced' &&
          ae.rawByte10 === 0x01 &&
          ae.rawByte11 === 0x02;
        if (
          (!isOnCommit && !isOnCreation) ||
          !ae.prohibitModification ||
          ae.replaceExisting ||
          ae.hasUnknownBit40
        ) {
          return refuse('evidence-refusal', 'unsupported-autoenter-serial-mode', {
            tableId,
            fieldId: f.id,
            missingEvidence:
              'bounded R6-B profile requires XML-correlated OnCommit (def10=3, def11=2) or OnCreation (def10=1, def11=2) protected signature only',
          });
        }
        if (ae.serialIncrementRaw !== 1) {
          return refuse('evidence-refusal', 'unsupported-autoenter-serial-increment', {
            tableId,
            fieldId: f.id,
            missingEvidence: 'bounded R6-B profile admits increment 1 only',
          });
        }
        if (
          !ae.serialNextPresent ||
          ae.serialNextLongOrSegment ||
          ae.serialNextRawBytesHex === undefined ||
          ae.serialNextExact === undefined
        ) {
          return refuse('evidence-refusal', 'unsupported-autoenter-serial-k12-missing-or-malformed', {
            tableId,
            fieldId: f.id,
          });
        }
        if (!/^[1-9]\d*$/.test(ae.serialNextExact)) {
          return refuse('evidence-refusal', 'unsupported-autoenter-serial-k12-non-canonical', {
            tableId,
            fieldId: f.id,
            missingEvidence: 'bounded R6-B profile requires canonical positive integer k12 without prefix or leading zeros',
          });
        }
        const oldNum = BigInt(ae.serialNextExact);
        if (oldNum < 1n || oldNum > MAX_BOUNDED_FIELD_SERIAL) {
          return refuse('evidence-refusal', 'unsupported-autoenter-serial-k12-out-of-range', {
            tableId,
            fieldId: f.id,
          });
        }
        let expectedOldHex: string;
        try {
          expectedOldHex = encodeText(ae.serialNextExact).toString('hex');
        } catch {
          return refuse('evidence-refusal', 'unsupported-autoenter-serial-k12-encoding', {
            tableId,
            fieldId: f.id,
          });
        }
        if (expectedOldHex !== ae.serialNextRawBytesHex) {
          return refuse('evidence-refusal', 'unsupported-autoenter-serial-k12-encoding-mismatch', {
            tableId,
            fieldId: f.id,
          });
        }
        plannedSerialFields.push({ field: f, mode: isOnCommit ? 'on-commit' : 'on-creation' });
      }
    } else {
      // On update: creation-only serial/value/data are positively proven unaffected when not triggered.
      if (ae.hasValue && ae.value?.startsWith('modification')) {
        return refuse('evidence-refusal', 'unsupported-autoenter-modification-value', { tableId, fieldId: f.id });
      }
      if (ae.hasData && ae.replaceExisting) {
        return refuse('evidence-refusal', 'unsupported-autoenter-data-replace', { tableId, fieldId: f.id });
      }
      if (ae.lookupActive) {
        return refuse('evidence-refusal', 'unsupported-autoenter-lookup', { tableId, fieldId: f.id });
      }
    }
  }
  if (plannedSerialFields.length > 1) {
    return refuse('evidence-refusal', 'unsupported-multiple-autoenter-serial-fields', {
      tableId,
      missingEvidence: 'bounded R6-B profile evidences a single serial field per target table',
    });
  }
  if (plannedUuidFields.length > 1) {
    return refuse('evidence-refusal', 'unsupported-multiple-autoenter-uuid-fields', {
      tableId,
      missingEvidence: 'bounded UUID insert profile admits a single calculated auto-entry field per target table',
    });
  }
  if (plannedUuidFields.length > 0 && plannedSerialFields.length > 0) {
    return refuse('evidence-refusal', 'unsupported-combined-uuid-and-serial-fields', {
      tableId,
      missingEvidence: 'combined UUID and field-serial auto-entry on a single table insert is not admitted',
    });
  }

  // 3e. Target-table stored calculations: full dependency graph, cycle check, topological sort.
  const storedCalcs = targetTable.fields.filter((f) => f.kind === 'calculation' && !f.unstored);
  const storedCalcIds = new Set(storedCalcs.map((f) => f.id));
  const calcDeps = new Map<number, Set<number>>();
  const calcDependents = new Map<number, Set<number>>();
  for (const sc of storedCalcs) {
    calcDeps.set(sc.id, new Set());
    calcDependents.set(sc.id, new Set());
  }

  for (const sc of storedCalcs) {
    const formula = sc.calculation;
    if (!formula || !formula.ok) {
      return refuse('evidence-refusal', `unprovable-stored-calculation:${formula?.reason ?? 'missing'}`, {
        tableId,
        fieldId: sc.id,
      });
    }
    if (formula.contextTableId !== tableId) {
      return refuse('evidence-refusal', 'stored-calculation-context-mismatch', { tableId, fieldId: sc.id });
    }
    if (formula.unresolvedRefs || formula.hasExternalRef || formula.hasDynamicOrExternalCall || formula.hasVariables) {
      return refuse('evidence-refusal', 'unsupported-stored-calculation-formula', { tableId, fieldId: sc.id });
    }
    if (formula.getParams.length > 0) {
      return refuse('evidence-refusal', 'stored-calculation-session-dependency', { tableId, fieldId: sc.id });
    }
    for (const ref of formula.refs) {
      if (!ref.sameOccurrence || !ref.sameTable || ref.global || ref.kind === 'summary' || ref.unstored) {
        return refuse('evidence-refusal', 'unsupported-stored-calculation-dependency', { tableId, fieldId: sc.id });
      }
      if (ref.fieldId === sc.id) {
        return refuse('evidence-refusal', 'stored-calculation-cycle', { tableId, fieldId: sc.id });
      }
      if (storedCalcIds.has(ref.fieldId)) {
        calcDeps.get(sc.id)!.add(ref.fieldId);
        calcDependents.get(ref.fieldId)!.add(sc.id);
      }
    }
  }

  // Kahn's topological sort across all stored calculations of the target table.
  const inDegree = new Map<number, number>();
  const queue: number[] = [];
  for (const sc of storedCalcs) {
    const deg = calcDeps.get(sc.id)!.size;
    inDegree.set(sc.id, deg);
    if (deg === 0) queue.push(sc.id);
  }
  queue.sort((a, b) => a - b);
  const topoOrder: WriteCatalogField[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    topoOrder.push(targetTable.fieldsById.get(id)!);
    for (const depId of [...calcDependents.get(id)!].sort((a, b) => a - b)) {
      const next = inDegree.get(depId)! - 1;
      inDegree.set(depId, next);
      if (next === 0) queue.push(depId);
    }
  }
  if (topoOrder.length !== storedCalcs.length) {
    return refuse('evidence-refusal', 'stored-calculation-cycle', { tableId });
  }

  // Determine affected stored calculations and enforce the bounded R6-A/R6-B Upper(Name) profile.
  const affectedFieldIds = new Set<number>(
    operation.kind === 'insert' ? targetTable.fields.map((f) => f.id) : callerInput.keys(),
  );
  const affectedCalcs: { field: WriteCatalogField; inputFieldId: number }[] = [];

  for (const sc of topoOrder) {
    const formula = sc.calculation!;
    if (!formula.ok) return refuse('evidence-refusal', 'unprovable-stored-calculation', { tableId, fieldId: sc.id });
    const isAffected =
      operation.kind === 'insert' || formula.refs.some((r) => affectedFieldIds.has(r.fieldId));
    if (!isAffected) continue;

    if (sc.global || sc.repetitions !== 1 || sc.type !== 'text' || sc.id >= 128) {
      return refuse('evidence-refusal', 'unsupported-stored-calculation-shape', { tableId, fieldId: sc.id });
    }
    // Bounded R6-A/R6-B profile: exactly Upper(<same-occurrence non-repeating stored text field>)
    const ast = formula.ast;
    const isUpperField =
      ast.k === 'call' &&
      ast.name === 'Upper' &&
      ast.args.length === 1 &&
      ast.args[0].k === 'field' &&
      formula.refs.length === 1;
    if (!isUpperField) {
      return refuse('evidence-refusal', 'unsupported-stored-calculation-expression', { tableId, fieldId: sc.id });
    }
    const inputRef = formula.refs[0];
    if (
      !inputRef.sameOccurrence ||
      !inputRef.sameTable ||
      inputRef.global ||
      inputRef.hasExplicitRep ||
      inputRef.repetitions !== 1 ||
      inputRef.type !== 'text' ||
      (inputRef.kind !== 'normal' && !(inputRef.kind === 'calculation' && !inputRef.unstored))
    ) {
      return refuse('evidence-refusal', 'unsupported-stored-calculation-input', { tableId, fieldId: sc.id });
    }
    affectedFieldIds.add(sc.id);
    affectedCalcs.push({ field: sc, inputFieldId: inputRef.fieldId });
  }

  // 3f. Re-check target-table auto-enter calculations on update against the complete affectedFieldIds set.
  if (operation.kind === 'update') {
    for (const f of targetTable.fields) {
      if (f.kind !== 'normal' || !f.autoEnter.hasCalculation) continue;
      if (callerInput.has(f.id)) {
        return refuse('evidence-refusal', 'caller-cannot-write-autoenter-calculation-field', {
          tableId,
          fieldId: f.id,
          missingEvidence:
            'R6-A admits only positively unaffected untouched auto-enter calculation destinations on update; caller destination writes are refused',
        });
      }
      const formula = f.calculation;
      if (!formula || !formula.ok) {
        return refuse('evidence-refusal', `unprovable-autoenter-calculation:${formula?.reason ?? 'missing'}`, {
          tableId,
          fieldId: f.id,
        });
      }
      if (formula.unresolvedRefs || formula.hasExternalRef || formula.hasDynamicOrExternalCall || formula.hasVariables) {
        return refuse('evidence-refusal', 'unprovable-autoenter-calculation', { tableId, fieldId: f.id });
      }
      if (formula.refs.length === 0) {
        // Evidenced by d02/d04/d05/d10/d12: untouched PrimaryKey = Get ( UUID ) with no field refs is unaffected by PATCH.
        const isConstant = formula.getParams.length === 0;
        const isEvidencedUuid =
          formula.getParams.length === 1 &&
          formula.getParams[0] === 'UUID' &&
          formula.ast.k === 'get' &&
          formula.ast.param === 'UUID';
        if (!isConstant && !isEvidencedUuid) {
          return refuse('evidence-refusal', 'unsupported-autoenter-session-dependency', { tableId, fieldId: f.id });
        }
      } else {
        if (formula.getParams.length > 0) {
          return refuse('evidence-refusal', 'unsupported-autoenter-session-dependency', { tableId, fieldId: f.id });
        }
        for (const r of formula.refs) {
          if (!r.sameOccurrence || !r.sameTable || r.global || r.kind === 'summary' || r.unstored) {
            return refuse('evidence-refusal', 'unsupported-autoenter-calculation', { tableId, fieldId: f.id });
          }
          if (affectedFieldIds.has(r.fieldId)) {
            return refuse('evidence-refusal', 'unsupported-autoenter-calculation', { tableId, fieldId: f.id });
          }
        }
      }
    }
  }

  // 4. Assemble proposed row (old row + explicit caller changes) and track read dependencies.
  const readDependencies: PlannedReadDependency[] = [];
  if (operation.kind === 'update') {
    readDependencies.push({ kind: 'record-version', tableId, recordId: operation.recordId });
  }
  const proposedRow = new Map<number, string | null>();
  if (existingRow) {
    for (const f of targetTable.fields) {
      const oldText = existingRow.values.get(f.id)?.[0];
      proposedRow.set(f.id, oldText === undefined || oldText === '' ? null : oldText);
    }
  }
  const callerFields: PlannedFieldWrite[] = [];
  for (const fid of [...callerInput.keys()].sort((a, b) => a - b)) {
    const before = existingRow ? proposedRow.get(fid) ?? null : null;
    const after = callerInput.get(fid)!;
    if (operation.kind === 'update' && existingRow) {
      readDependencies.push({ kind: 'same-record-field', tableId, fieldId: fid, recordId: operation.recordId });
    }
    proposedRow.set(fid, after);
    callerFields.push({ fieldId: fid, before, after });
  }

  // 4b. Compute bounded R6-B OnCommit numeric field-serial values (provisional within evidenced def10=3/def11=2/inc=1 profile).
  let checkedSourceBytes: Buffer | undefined;
  let checkedSourceSha256: string | undefined;
  const ensureCheckedSourceBytes = ():
    | { readonly ok: true; readonly bytes: Buffer; readonly sha256: string }
    | { readonly ok: false; readonly refusal: WriteRefusal } => {
    if (checkedSourceBytes !== undefined && checkedSourceSha256 !== undefined) {
      return { ok: true, bytes: checkedSourceBytes, sha256: checkedSourceSha256 };
    }
    const rawBytes = snapshot.readRawBytes();
    const digest = sha256Buf(rawBytes);
    if (digest !== snapshot.generation.sha256) {
      return { ok: false, refusal: refuse('version-conflict', 'source-digest-mismatch', { tableId }) };
    }
    const bytes = snapshot.unwrapRawBytes(rawBytes);
    checkedSourceBytes = bytes;
    checkedSourceSha256 = digest;
    return { ok: true, bytes, sha256: digest };
  };

  const generatedFields: PlannedGeneratedWrite[] = [];
  const fieldSerialUpdates: PlannedFieldSerialUpdate[] = [];
  const uuidFieldValidations = new Map<number, number>();
  for (const uf of plannedUuidFields) {
    if (callerInput.has(uf.id)) {
      return refuse('evidence-refusal', 'caller-cannot-write-autoenter-calculation-field', {
        tableId,
        fieldId: uf.id,
      });
    }
    const checked = ensureCheckedSourceBytes();
    if (!checked.ok) return checked.refusal;
    const uuidCancel: Cancellation = cancel ?? { deadline: Number.POSITIVE_INFINITY, check() {} };
    const uuidPlan = planUuidAutoEnter(checked.bytes, tableId, uf, uuidCancel);
    if (!uuidPlan.ok) {
      return refuse('evidence-refusal', `unsupported-autoenter-uuid:${uuidPlan.code}`, {
        tableId,
        fieldId: uf.id,
      });
    }
    if (uuidPlan.fieldId !== uf.id) {
      return refuse('evidence-refusal', 'unsupported-autoenter-uuid:field-id-mismatch', {
        tableId,
        fieldId: uf.id,
      });
    }
    readDependencies.push({ kind: 'table-uniqueness-scan', tableId, fieldId: uf.id });
    proposedRow.set(uf.id, uuidPlan.value);
    uuidFieldValidations.set(uf.id, uuidPlan.comparedRecords);
    generatedFields.push({
      fieldId: uf.id,
      source: 'auto-enter-uuid',
      rule: 'get-uuid-uppercase-provisional',
      before: null,
      after: uuidPlan.value,
    });
  }
  for (const { field: sf, mode } of plannedSerialFields) {
    const oldText = sf.autoEnter.serialNextExact!;
    const oldNum = BigInt(oldText);
    const storedSerialText = mode === 'on-creation' ? oldNum.toString() : (oldNum + 1n).toString();
    const nextText = mode === 'on-creation' ? (oldNum + 1n).toString() : (oldNum + 2n).toString();
    const rule: 'on-commit-numeric-inc1-provisional' | 'on-creation-numeric-inc1-provisional' =
      mode === 'on-creation' ? 'on-creation-numeric-inc1-provisional' : 'on-commit-numeric-inc1-provisional';
    let oldBytes: Buffer;
    let newBytes: Buffer;
    let storedBytes: Buffer;
    try {
      checkNumberText(storedSerialText);
      oldBytes = encodeText(oldText);
      storedBytes = encodeText(storedSerialText);
      newBytes = encodeText(nextText);
    } catch {
      return refuse('evidence-refusal', 'unsupported-autoenter-serial-k12-encoding', { tableId, fieldId: sf.id });
    }
    if (
      oldBytes.length === 0 ||
      oldBytes.length > MAX_INLINE_VALUE ||
      storedBytes.length === 0 ||
      storedBytes.length > MAX_INLINE_VALUE ||
      newBytes.length === 0 ||
      newBytes.length > MAX_INLINE_VALUE
    ) {
      return refuse('evidence-refusal', 'unsupported-autoenter-serial-k12-out-of-range', { tableId, fieldId: sf.id });
    }
    readDependencies.push({ kind: 'field-serial-counter', tableId, fieldId: sf.id });
    proposedRow.set(sf.id, storedSerialText);
    const catalogPath = [tableId, 3, 5, sf.id] as const;
    generatedFields.push({
      fieldId: sf.id,
      source: 'auto-enter-serial',
      rule,
      before: null,
      after: storedSerialText,
      catalogPath,
      catalogKey: 12,
      serialNextBefore: oldText,
      serialNextAfter: nextText,
    });
    fieldSerialUpdates.push({
      tableId,
      fieldId: sf.id,
      path: catalogPath,
      key: 12,
      oldText,
      storedSerialText,
      nextText,
      oldBytesHex: oldBytes.toString('hex'),
      newBytesHex: newBytes.toString('hex'),
      increment: 1,
      rule,
    });
  }

  // 5. Evaluate topologically ordered stored calculations against the proposed row.
  for (const { field: sc, inputFieldId } of affectedCalcs) {
    const inputVal = proposedRow.get(inputFieldId) ?? null;
    readDependencies.push({
      kind: 'calculation-input',
      tableId,
      fieldId: inputFieldId,
      ...(operation.kind === 'update' ? { recordId: operation.recordId } : {}),
    });
    if (inputVal === null || inputVal === '') {
      return refuse('evidence-refusal', 'unsupported-upper-empty-input', {
        tableId,
        fieldId: sc.id,
        missingEvidence: 'empty-input Upper(Name) behavior is not established',
      });
    }
    if (!isPrintableAscii(inputVal)) {
      return refuse('evidence-refusal', 'unsupported-upper-non-ascii-or-control', {
        tableId,
        fieldId: sc.id,
        missingEvidence: 'only printable ASCII Upper(Name) is evidenced; non-ASCII/control case-folding is not admitted',
      });
    }
    const computed = asciiUpper(inputVal);
    const before = existingRow ? proposedRow.get(sc.id) ?? null : null;
    proposedRow.set(sc.id, computed);
    generatedFields.push({
      fieldId: sc.id,
      source: 'stored-calculation',
      rule: 'upper-ascii',
      inputFieldId,
      before,
      after: computed,
    });
  }

  // 6. Validate final required/unique values against the proposed row (complete table scan for numeric unique).
  const validationDecisions: PlannedValidationDecision[] = [];
  const admittedDuplicatePostings: PlannedDuplicatePostingBinding[] = [];
  const admittedRequiredTextExceptions: PlannedRequiredTextExceptionBinding[] = [];
  const admittedUnchangedMissingRequiredTexts: PlannedUnchangedMissingRequiredTextBinding[] = [];
  const admittedUniqueNumberUpdates: PlannedUniqueNumberUpdateBinding[] = [];
  const admittedFreshTextMemberships: PlannedFreshTextMembershipBinding[] = [];
  const admittedAlwaysUpdates: PlannedAlwaysUpdateBinding[] = [];
  const admittedEntryRequiredSpacesUpdates: PlannedEntryRequiredSpacesUpdateBinding[] = [];
  let noSerialTimingTextRoles: { readonly requiredTextFieldId: number; readonly indexedTextFieldId: number } | undefined;
  const writtenFieldIds = new Set<number>([...callerInput.keys(), ...generatedFields.map((g) => g.fieldId)]);

  if (operation.kind === 'update') {
    let handledAlwaysUpdate = false;
    const hasAnyAlwaysValidationOnUpdate = targetTable.fields.some(
      (catalogField) => catalogField.validation.anyFlag && catalogField.validation.always,
    );
    if (
      hasAnyAlwaysValidationOnUpdate &&
      principal.channel === 'odata' &&
      callerInput.size === 1 &&
      writtenFieldIds.size === 1 &&
      storedCalcs.length === 0 &&
      affectedCalcs.length === 0 &&
      plannedSerialFields.length === 0 &&
      fieldSerialUpdates.length === 0 &&
      plannedUuidFields.length === 0 &&
      uuidFieldValidations.size === 0 &&
      generatedFields.length === 0 &&
      admittedUnchangedMissingRequiredTexts.length === 0 &&
      admittedUniqueNumberUpdates.length === 0
    ) {
      const checkedForAlways = ensureCheckedSourceBytes();
      if (!checkedForAlways.ok) return checkedForAlways.refusal;
      const alwaysMatch = matchesSimpleTimingTableProfile(targetTable, checkedForAlways.bytes, true);
      if (alwaysMatch.ok) {
        const reqCatalogField = targetTable.fieldsById.get(alwaysMatch.requiredTextFieldId);
        const numCatalogField = targetTable.fieldsById.get(alwaysMatch.uniqueNumberFieldId);
        const ctrlCatalogField = targetTable.fieldsById.get(alwaysMatch.indexedTextFieldId);
        const declaredKeyField = pubTable.fields.find((pubField) => pubField.keyCandidate && pubField.read.supported);
        const hasLocalOccurrence = snapshot.catalog().occurrences.some(
          (occurrence) => occurrence.local && occurrence.tableId === tableId,
        );
        const [editedFieldId] = callerInput.keys();
        const isSupportedAlwaysEditedRole =
          editedFieldId === alwaysMatch.unindexedTextFieldId ||
          editedFieldId === alwaysMatch.uniqueNumberFieldId ||
          editedFieldId === alwaysMatch.requiredTextFieldId;
        const supportedAlwaysIndexLanguages =
          reqCatalogField !== undefined &&
          numCatalogField !== undefined &&
          ctrlCatalogField !== undefined &&
          (reqCatalogField.index.languageId === 0 || reqCatalogField.index.languageId === 21) &&
          (numCatalogField.index.languageId === 0 || numCatalogField.index.languageId === 21) &&
          (ctrlCatalogField.index.languageId === 0 || ctrlCatalogField.index.languageId === 21);

        if (
          isSupportedAlwaysEditedRole &&
          supportedAlwaysIndexLanguages &&
          hasLocalOccurrence &&
          declaredKeyField !== undefined &&
          declaredKeyField.id === alwaysMatch.uniqueNumberFieldId &&
          declaredKeyField.type === 'number'
        ) {
          let sourceDbForAlways: FmpDatabase;
          try {
            sourceDbForAlways = new FmpDatabase(bufferSource(checkedForAlways.bytes));
          } catch {
            return refuse('evidence-refusal', 'field-storage-state-mismatch', {
              tableId,
              recordId: operation.recordId,
            });
          }
          const verifiedModState = readVerifiedUpdateModState(
            sourceDbForAlways.file,
            tableId,
            operation.recordId,
            expectedVersion.recordModId!,
          );
          if (!verifiedModState.ok) {
            return refuse('evidence-refusal', verifiedModState.code, {
              tableId,
              recordId: operation.recordId,
            });
          }
          const { expectedModBeforeHex, expectedModAfterHex } = verifiedModState;

          const numSource = verifyAlwaysUniqueNumberRowsAndIndex(
            snapshot,
            checkedForAlways.bytes,
            tableId,
            alwaysMatch.uniqueNumberFieldId,
            operation.recordId,
            expectedVersion.recordModId!,
            cancel,
          );
          if (!numSource.ok) {
            return refuse('evidence-refusal', numSource.code, {
              tableId,
              fieldId: alwaysMatch.uniqueNumberFieldId,
              recordId: numSource.recordId ?? operation.recordId,
            });
          }

          const reqSource = verifyAlwaysRequiredTextRowsAndIndex(
            snapshot,
            checkedForAlways.bytes,
            tableId,
            alwaysMatch.requiredTextFieldId,
            operation.recordId,
            expectedVersion.recordModId!,
            cancel,
          );
          if (!reqSource.ok) {
            return refuse('evidence-refusal', reqSource.code, {
              tableId,
              fieldId: alwaysMatch.requiredTextFieldId,
              recordId: reqSource.recordId ?? operation.recordId,
            });
          }

          const ctrlComplete = inspectCompleteNumberValueIndex(
            checkedForAlways.bytes,
            tableId,
            alwaysMatch.indexedTextFieldId,
          );
          if (
            !ctrlComplete.ok ||
            ctrlComplete.entries !== numSource.comparedRecords ||
            !isStrictlyOrderedKeyHexes(ctrlComplete.orderedKeyHexes)
          ) {
            return refuse('evidence-refusal', 'index-state-mismatch', {
              tableId,
              fieldId: alwaysMatch.indexedTextFieldId,
              recordId: operation.recordId,
            });
          }

          const sourceUniqueGroupsSorted: PlannedIndexGroupEntry[] = [...numSource.sourceRowGroups.entries()]
            .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
            .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] }));
          const expectedUniqueSignatures: PlannedPostingSignatureEntry[] = [];
          for (const orderedKey of numSource.sourceComplete.orderedKeyHexes) {
            const snapEntry = numSource.sourceComplete.postingsByKey.get(orderedKey);
            if (!snapEntry) {
              return refuse('evidence-refusal', 'index-state-mismatch', {
                tableId,
                fieldId: alwaysMatch.uniqueNumberFieldId,
                recordId: operation.recordId,
              });
            }
            expectedUniqueSignatures.push({ keyHex: orderedKey, chunkSignature: snapEntry.chunkSignature });
          }

          const expectedIndexedControlSignatures: PlannedPostingSignatureEntry[] = [];
          for (const orderedKey of ctrlComplete.orderedKeyHexes) {
            const snapEntry = ctrlComplete.postingsByKey.get(orderedKey);
            if (!snapEntry) {
              return refuse('evidence-refusal', 'index-state-mismatch', {
                tableId,
                fieldId: alwaysMatch.indexedTextFieldId,
                recordId: operation.recordId,
              });
            }
            expectedIndexedControlSignatures.push({ keyHex: orderedKey, chunkSignature: snapEntry.chunkSignature });
          }

          const sourceReqValueGroupsSorted: PlannedIndexGroupEntry[] = [...reqSource.sourceValueGroups.entries()]
            .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
            .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] }));
          const sourceReqWordGroupsSorted: PlannedIndexGroupEntry[] = [...reqSource.sourceWordGroups.entries()]
            .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
            .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] }));
          const allReqValueSignatures: PlannedPostingSignatureEntry[] = [];
          for (const orderedKey of reqSource.sourceIdx.orderedValueKeyHexes) {
            const snapEntry = reqSource.sourceIdx.valuePostingsByKey.get(orderedKey);
            if (!snapEntry) {
              return refuse('evidence-refusal', 'index-state-mismatch', {
                tableId,
                fieldId: alwaysMatch.requiredTextFieldId,
                recordId: operation.recordId,
              });
            }
            allReqValueSignatures.push({ keyHex: orderedKey, chunkSignature: snapEntry.chunkSignature });
          }
          const allReqWordSignatures: PlannedPostingSignatureEntry[] = [];
          for (const orderedKey of reqSource.sourceIdx.orderedWordKeyHexes) {
            const snapEntry = reqSource.sourceIdx.wordPostingsByKey.get(orderedKey);
            if (!snapEntry) {
              return refuse('evidence-refusal', 'index-state-mismatch', {
                tableId,
                fieldId: alwaysMatch.requiredTextFieldId,
                recordId: operation.recordId,
              });
            }
            allReqWordSignatures.push({ keyHex: orderedKey, chunkSignature: snapEntry.chunkSignature });
          }

          const recordAlwaysValidationDecisions = (
            reqDecision: PlannedValidationDecision,
            numDecision: PlannedValidationDecision,
          ): void => {
            for (const tableField of targetTable.fields) {
              if (tableField.id === alwaysMatch.requiredTextFieldId) {
                validationDecisions.push(reqDecision);
              } else if (tableField.id === alwaysMatch.uniqueNumberFieldId) {
                validationDecisions.push(numDecision);
              }
            }
          };

          if (editedFieldId === alwaysMatch.unindexedTextFieldId) {
            const beforeNoteChunk = readDirectFieldChunkState(
              sourceDbForAlways.file,
              tableId,
              operation.recordId,
              editedFieldId,
            );
            const existingNoteReps = existingRow!.values.get(editedFieldId);
            if (
              (existingNoteReps !== undefined && existingNoteReps.length > 1) ||
              beforeNoteChunk.hasNonInline ||
              beforeNoteChunk.inlineCount > 1
            ) {
              return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                tableId,
                fieldId: editedFieldId,
                recordId: operation.recordId,
              });
            }
            const existingNoteText =
              existingNoteReps !== undefined && existingNoteReps.length === 1 ? existingNoteReps[0] : undefined;
            if (existingNoteText !== undefined && existingNoteText.length > 0 && beforeNoteChunk.inlineCount === 1) {
              if (typeof beforeNoteChunk.dataHex !== 'string') {
                return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                  tableId,
                  fieldId: editedFieldId,
                  recordId: operation.recordId,
                });
              }
              let encodedOldNoteHex: string;
              try {
                encodedOldNoteHex = encodeText(existingNoteText).toString('hex');
              } catch {
                return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                  tableId,
                  fieldId: editedFieldId,
                  recordId: operation.recordId,
                });
              }
              if (encodedOldNoteHex !== beforeNoteChunk.dataHex) {
                return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                  tableId,
                  fieldId: editedFieldId,
                  recordId: operation.recordId,
                });
              }
              const rawNewNote = callerInput.get(editedFieldId) ?? null;
              if (
                typeof rawNewNote === 'string' &&
                rawNewNote.length > 0 &&
                rawNewNote.trim() !== '' &&
                isPrintableAscii(rawNewNote)
              ) {
                let newNoteBytes: Buffer;
                try {
                  newNoteBytes = encodeText(rawNewNote);
                } catch (err) {
                  return refuse('evidence-refusal', classifyNativePreflightError(err), {
                    tableId,
                    fieldId: editedFieldId,
                    recordId: operation.recordId,
                  });
                }
                if (newNoteBytes.length > 0 && newNoteBytes.length <= MAX_INLINE_VALUE) {
                  admittedAlwaysUpdates.push({
                    kind: 'note-replace',
                    editedFieldId,
                    requiredTextFieldId: alwaysMatch.requiredTextFieldId,
                    uniqueNumberFieldId: alwaysMatch.uniqueNumberFieldId,
                    indexedTextFieldId: alwaysMatch.indexedTextFieldId,
                    expectedRecordModBefore: expectedVersion.recordModId!,
                    expectedRecordModAfter: expectedVersion.recordModId! + 1,
                    expectedModBeforeHex,
                    expectedModAfterHex,
                    editedOldBytesHex: beforeNoteChunk.dataHex,
                    editedNewBytesHex: newNoteBytes.toString('hex'),
                    editedNewStoredText: rawNewNote,
                    requiredOldBytesHex: reqSource.targetBytesHex,
                    requiredNewBytesHex: reqSource.targetBytesHex,
                    requiredNewStoredText: reqSource.targetRawText,
                    uniqueOldBytesHex: numSource.targetOldBytesHex,
                    uniqueNewBytesHex: numSource.targetOldBytesHex,
                    sourceReqValueEntries: reqSource.sourceIdx.valueEntries,
                    sourceReqValueDistinctKeys: reqSource.sourceIdx.valueDistinctKeys,
                    expectedCandidateReqValueEntries: reqSource.sourceIdx.valueEntries,
                    expectedCandidateReqValueDistinctKeys: reqSource.sourceIdx.valueDistinctKeys,
                    sourceReqWordEntries: reqSource.sourceIdx.wordEntries,
                    sourceReqWordDistinctKeys: reqSource.sourceIdx.wordDistinctKeys,
                    expectedCandidateReqWordEntries: reqSource.sourceIdx.wordEntries,
                    expectedCandidateReqWordDistinctKeys: reqSource.sourceIdx.wordDistinctKeys,
                    sourceReqValueGroups: sourceReqValueGroupsSorted,
                    expectedCandidateReqValueGroups: sourceReqValueGroupsSorted.map((entry) => ({
                      keyHex: entry.keyHex,
                      rids: [...entry.rids],
                    })),
                    sourceReqWordGroups: sourceReqWordGroupsSorted,
                    expectedCandidateReqWordGroups: sourceReqWordGroupsSorted.map((entry) => ({
                      keyHex: entry.keyHex,
                      rids: [...entry.rids],
                    })),
                    expectedCandidateReqValueKeyOrder: [...reqSource.sourceIdx.orderedValueKeyHexes],
                    expectedCandidateReqWordKeyOrder: [...reqSource.sourceIdx.orderedWordKeyHexes],
                    expectedReqValueSurvivorSignatures: allReqValueSignatures,
                    expectedReqWordSurvivorSignatures: allReqWordSignatures,
                    requiredTransition: null,
                    sourceUniqueEntries: numSource.sourceComplete.entries,
                    sourceUniqueDistinctKeys: numSource.sourceComplete.distinctKeys,
                    sourceUniqueGroups: sourceUniqueGroupsSorted,
                    expectedUniqueKeyOrder: [...numSource.sourceComplete.orderedKeyHexes],
                    expectedUniqueSignatures,
                    sourceIndexedControlEntries: ctrlComplete.entries,
                    sourceIndexedControlDistinctKeys: ctrlComplete.distinctKeys,
                    expectedIndexedControlKeyOrder: [...ctrlComplete.orderedKeyHexes],
                    expectedIndexedControlSignatures,
                  });
                  readDependencies.push({
                    kind: 'table-uniqueness-scan',
                    tableId,
                    fieldId: alwaysMatch.uniqueNumberFieldId,
                  });
                  recordAlwaysValidationDecisions(
                    {
                      fieldId: alwaysMatch.requiredTextFieldId,
                      rule: reqSource.targetIsThreeSpaces ? 'notEmpty-odata-always-spaces' : 'notEmpty',
                      timing: 'always',
                      outcome: reqSource.targetIsThreeSpaces ? 'spaces-admitted' : 'passed',
                    },
                    {
                      fieldId: alwaysMatch.uniqueNumberFieldId,
                      rule: 'unique-number',
                      timing: 'always',
                      outcome: 'passed',
                      comparedRecords: numSource.comparedRecords,
                    },
                  );
                  handledAlwaysUpdate = true;
                }
              }
            } else if ((existingNoteText !== undefined && existingNoteText.length > 0) !== (beforeNoteChunk.inlineCount === 1)) {
              return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                tableId,
                fieldId: editedFieldId,
                recordId: operation.recordId,
              });
            }
          } else if (editedFieldId === alwaysMatch.uniqueNumberFieldId) {
            const rawNewNum = callerInput.get(editedFieldId) ?? null;
            const newNumCanon = typeof rawNewNum === 'string' ? canonicalDecimal(rawNewNum) : undefined;
            if (
              typeof rawNewNum === 'string' &&
              newNumCanon !== undefined &&
              ORDINARY_DECIMAL_INTEGER_RE.test(numSource.targetOldRawText) &&
              CANONICAL_INTEGER_RE.test(numSource.targetOldCanon) &&
              ORDINARY_DECIMAL_INTEGER_RE.test(rawNewNum) &&
              CANONICAL_INTEGER_RE.test(newNumCanon)
            ) {
              let candidateNumBytes: Buffer;
              let candidateNumKeyHex: string;
              try {
                checkNumberText(newNumCanon);
                candidateNumBytes = encodeText(newNumCanon);
                candidateNumKeyHex = valueIndexKey('number', newNumCanon).toString('hex');
              } catch (err) {
                return refuse('evidence-refusal', classifyNativePreflightError(err), {
                  tableId,
                  fieldId: editedFieldId,
                  recordId: operation.recordId,
                });
              }
              if (candidateNumBytes.length > 0 && candidateNumBytes.length <= MAX_INLINE_VALUE) {
                if (
                  newNumCanon === numSource.targetOldCanon &&
                  candidateNumKeyHex === numSource.targetOldKeyHex &&
                  numSource.targetOldRawText === numSource.targetOldCanon
                ) {
                  const callerFieldIdx = callerFields.findIndex((callerField) => callerField.fieldId === editedFieldId);
                  if (callerFieldIdx >= 0) {
                    const candidateNumBytesHex = candidateNumBytes.toString('hex');
                    proposedRow.set(editedFieldId, newNumCanon);
                    callerFields[callerFieldIdx] = {
                      fieldId: editedFieldId,
                      before: callerFields[callerFieldIdx].before,
                      after: newNumCanon,
                    };
                    admittedUniqueNumberUpdates.push({
                      fieldId: editedFieldId,
                      transition: 'self-equivalent',
                      oldRawText: numSource.targetOldRawText,
                      oldBytesHex: numSource.targetOldBytesHex,
                      newStoredText: newNumCanon,
                      newBytesHex: candidateNumBytesHex,
                      oldKeyHex: numSource.targetOldKeyHex,
                      newKeyHex: numSource.targetOldKeyHex,
                      expectedRecordModBefore: expectedVersion.recordModId!,
                      expectedRecordModAfter: expectedVersion.recordModId! + 1,
                      destPeerRid: null,
                      sourceEntries: numSource.sourceComplete.entries,
                      sourceDistinctKeys: numSource.sourceComplete.distinctKeys,
                      expectedCandidateEntries: numSource.sourceComplete.entries,
                      expectedCandidateDistinctKeys: numSource.sourceComplete.distinctKeys,
                      sourceGroups: sourceUniqueGroupsSorted.map((entry) => ({
                        keyHex: entry.keyHex,
                        rids: [...entry.rids],
                      })),
                      expectedCandidateGroups: sourceUniqueGroupsSorted.map((entry) => ({
                        keyHex: entry.keyHex,
                        rids: [...entry.rids],
                      })),
                      expectedCandidateKeyOrder: [...numSource.sourceComplete.orderedKeyHexes],
                      expectedSurvivorSignatures: expectedUniqueSignatures.map((entry) => ({
                        keyHex: entry.keyHex,
                        chunkSignature: entry.chunkSignature,
                      })),
                    });
                    admittedAlwaysUpdates.push({
                      kind: 'numeric-self-equivalent',
                      editedFieldId,
                      requiredTextFieldId: alwaysMatch.requiredTextFieldId,
                      uniqueNumberFieldId: alwaysMatch.uniqueNumberFieldId,
                      indexedTextFieldId: alwaysMatch.indexedTextFieldId,
                      expectedRecordModBefore: expectedVersion.recordModId!,
                      expectedRecordModAfter: expectedVersion.recordModId! + 1,
                      expectedModBeforeHex,
                      expectedModAfterHex,
                      editedOldBytesHex: numSource.targetOldBytesHex,
                      editedNewBytesHex: candidateNumBytesHex,
                      editedNewStoredText: newNumCanon,
                      requiredOldBytesHex: reqSource.targetBytesHex,
                      requiredNewBytesHex: reqSource.targetBytesHex,
                      requiredNewStoredText: reqSource.targetRawText,
                      uniqueOldBytesHex: numSource.targetOldBytesHex,
                      uniqueNewBytesHex: candidateNumBytesHex,
                      sourceReqValueEntries: reqSource.sourceIdx.valueEntries,
                      sourceReqValueDistinctKeys: reqSource.sourceIdx.valueDistinctKeys,
                      expectedCandidateReqValueEntries: reqSource.sourceIdx.valueEntries,
                      expectedCandidateReqValueDistinctKeys: reqSource.sourceIdx.valueDistinctKeys,
                      sourceReqWordEntries: reqSource.sourceIdx.wordEntries,
                      sourceReqWordDistinctKeys: reqSource.sourceIdx.wordDistinctKeys,
                      expectedCandidateReqWordEntries: reqSource.sourceIdx.wordEntries,
                      expectedCandidateReqWordDistinctKeys: reqSource.sourceIdx.wordDistinctKeys,
                      sourceReqValueGroups: sourceReqValueGroupsSorted,
                      expectedCandidateReqValueGroups: sourceReqValueGroupsSorted.map((entry) => ({
                        keyHex: entry.keyHex,
                        rids: [...entry.rids],
                      })),
                      sourceReqWordGroups: sourceReqWordGroupsSorted,
                      expectedCandidateReqWordGroups: sourceReqWordGroupsSorted.map((entry) => ({
                        keyHex: entry.keyHex,
                        rids: [...entry.rids],
                      })),
                      expectedCandidateReqValueKeyOrder: [...reqSource.sourceIdx.orderedValueKeyHexes],
                      expectedCandidateReqWordKeyOrder: [...reqSource.sourceIdx.orderedWordKeyHexes],
                      expectedReqValueSurvivorSignatures: allReqValueSignatures,
                      expectedReqWordSurvivorSignatures: allReqWordSignatures,
                      requiredTransition: null,
                      sourceUniqueEntries: numSource.sourceComplete.entries,
                      sourceUniqueDistinctKeys: numSource.sourceComplete.distinctKeys,
                      sourceUniqueGroups: sourceUniqueGroupsSorted,
                      expectedUniqueKeyOrder: [...numSource.sourceComplete.orderedKeyHexes],
                      expectedUniqueSignatures,
                      sourceIndexedControlEntries: ctrlComplete.entries,
                      sourceIndexedControlDistinctKeys: ctrlComplete.distinctKeys,
                      expectedIndexedControlKeyOrder: [...ctrlComplete.orderedKeyHexes],
                      expectedIndexedControlSignatures,
                    });
                    readDependencies.push({
                      kind: 'table-uniqueness-scan',
                      tableId,
                      fieldId: alwaysMatch.uniqueNumberFieldId,
                    });
                    recordAlwaysValidationDecisions(
                      {
                        fieldId: alwaysMatch.requiredTextFieldId,
                        rule: reqSource.targetIsThreeSpaces ? 'notEmpty-odata-always-spaces' : 'notEmpty',
                        timing: 'always',
                        outcome: reqSource.targetIsThreeSpaces ? 'spaces-admitted' : 'passed',
                      },
                      {
                        fieldId: alwaysMatch.uniqueNumberFieldId,
                        rule: 'unique-number-odata-always-self-equivalent',
                        timing: 'always',
                        outcome: 'self-equivalent-admitted',
                        comparedRecords: numSource.comparedRecords,
                        matchedRecords: 0,
                      },
                    );
                    handledAlwaysUpdate = true;
                  }
                } else if (newNumCanon !== numSource.targetOldCanon && candidateNumKeyHex !== numSource.targetOldKeyHex) {
                  const peerRidFromCanon = numSource.canonToRid.get(newNumCanon);
                  const destRowRids = numSource.sourceRowGroups.get(candidateNumKeyHex);
                  const destPosting = numSource.sourceComplete.postingsByKey.get(candidateNumKeyHex);
                  if (
                    peerRidFromCanon !== undefined &&
                    peerRidFromCanon !== operation.recordId &&
                    destRowRids !== undefined &&
                    destPosting !== undefined &&
                    sameSortedRids(destRowRids, destPosting.rids) &&
                    destRowRids.includes(peerRidFromCanon) &&
                    !destRowRids.includes(operation.recordId)
                  ) {
                    return refuse('validation-rejected', 'validation-unique-duplicate', {
                      tableId,
                      fieldId: editedFieldId,
                      recordId: operation.recordId,
                    });
                  }
                }
              }
            }
          } else if (editedFieldId === alwaysMatch.requiredTextFieldId) {
            const rawNewReq = callerInput.get(editedFieldId) ?? null;
            if (rawNewReq === null) {
              return refuse('validation-rejected', 'validation-incompatible-assignment', {
                tableId,
                fieldId: editedFieldId,
                recordId: operation.recordId,
              });
            }
            if (rawNewReq === '   ' && reqSource.targetIsOrdinary) {
              const emptyKeyHex = EMPTY_KEY.toString('hex');
              let newReqBytes: Buffer;
              let newValKeyHex: string;
              let newWordList: Buffer[];
              let oldValKeyHex: string;
              let oldWordKeyHexes: string[];
              try {
                newReqBytes = encodeText(rawNewReq);
                newValKeyHex = valueIndexKey('text', rawNewReq).toString('hex');
                newWordList = wordKeys(rawNewReq);
                oldValKeyHex = valueIndexKey('text', reqSource.targetRawText).toString('hex');
                oldWordKeyHexes = wordKeys(reqSource.targetRawText).map((wordBuf) => wordBuf.toString('hex'));
              } catch (err) {
                return refuse('evidence-refusal', classifyNativePreflightError(err), {
                  tableId,
                  fieldId: editedFieldId,
                  recordId: operation.recordId,
                });
              }
              if (
                newReqBytes.length > 0 &&
                newReqBytes.length <= MAX_INLINE_VALUE &&
                newWordList.length === 0 &&
                newValKeyHex !== emptyKeyHex &&
                oldValKeyHex !== emptyKeyHex &&
                oldValKeyHex !== newValKeyHex &&
                oldWordKeyHexes.length === 2 &&
                oldWordKeyHexes[0] !== oldWordKeyHexes[1]
              ) {
                const oldValPosting = reqSource.sourceIdx.valuePostingsByKey.get(oldValKeyHex);
                const oldValRowRids = reqSource.sourceValueGroups.get(oldValKeyHex);
                const destValPosting = reqSource.sourceIdx.valuePostingsByKey.get(newValKeyHex);
                const destValRowRids = reqSource.sourceValueGroups.get(newValKeyHex);
                const validValueMove =
                  oldValPosting !== undefined &&
                  oldValRowRids !== undefined &&
                  oldValPosting.representation === 'singleton-data' &&
                  sameSortedRids(oldValPosting.rids, [operation.recordId]) &&
                  sameSortedRids(oldValRowRids, [operation.recordId]) &&
                  destValPosting !== undefined &&
                  destValRowRids !== undefined &&
                  destValPosting.representation === 'singleton-data' &&
                  destValPosting.rids.length === 1 &&
                  destValRowRids.length === 1 &&
                  destValPosting.rids[0] === destValRowRids[0] &&
                  destValPosting.rids[0] !== operation.recordId &&
                  Math.floor(destValPosting.rids[0] / 32) === Math.floor(operation.recordId / 32);

                const wordRemoval = validValueMove
                  ? classifyTwoWordRemovalForSpaces(reqSource, oldWordKeyHexes, operation.recordId)
                  : { ok: false as const };

                if (validValueMove && wordRemoval.ok && destValPosting !== undefined) {
                  const {
                    removedWordKeyHex,
                    shrunkWordKeyHex,
                    shrunkWordSurvivorRids,
                    shrunkWordBitmapBase,
                    shrunkWordBitmapWordHex,
                  } = wordRemoval;
                  const destValPeerRid = destValPosting.rids[0];
                  const destValBitmapBase = Math.floor(operation.recordId / 32) * 32;
                  const destValWordBuf = Buffer.alloc(4);
                  destValWordBuf.writeUInt32BE(
                    ((1 << (operation.recordId - destValBitmapBase)) | (1 << (destValPeerRid - destValBitmapBase))) >>>
                      0,
                    0,
                  );
                  const destValBitmapWordHex = destValWordBuf.toString('hex');

                  const expectedCandValGroupMap = new Map<string, number[]>();
                  for (const [groupKeyHex, groupRids] of reqSource.sourceValueGroups) {
                    expectedCandValGroupMap.set(groupKeyHex, [...groupRids]);
                  }
                  expectedCandValGroupMap.delete(oldValKeyHex);
                  expectedCandValGroupMap.set(
                    newValKeyHex,
                    [operation.recordId, destValPeerRid].sort((leftRid, rightRid) => leftRid - rightRid),
                  );
                  const expectedCandValGroupsSorted: PlannedIndexGroupEntry[] = [...expectedCandValGroupMap.entries()]
                    .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
                    .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] }));

                  const expectedCandWordGroupMap = new Map<string, number[]>();
                  for (const [groupKeyHex, groupRids] of reqSource.sourceWordGroups) {
                    expectedCandWordGroupMap.set(groupKeyHex, [...groupRids]);
                  }
                  expectedCandWordGroupMap.delete(removedWordKeyHex);
                  expectedCandWordGroupMap.set(shrunkWordKeyHex, [...shrunkWordSurvivorRids]);
                  const expectedCandWordGroupsSorted: PlannedIndexGroupEntry[] = [
                    ...expectedCandWordGroupMap.entries(),
                  ]
                    .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
                    .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] }));

                  const expectedCandValKeyOrder = reqSource.sourceIdx.orderedValueKeyHexes.filter(
                    (orderedKey) => orderedKey !== oldValKeyHex,
                  );
                  const expectedCandWordKeyOrder = reqSource.sourceIdx.orderedWordKeyHexes.filter(
                    (orderedKey) => orderedKey !== removedWordKeyHex,
                  );
                  const expectedReqValSurvivorSigs = allReqValueSignatures.filter(
                    (sigEntry) => sigEntry.keyHex !== oldValKeyHex && sigEntry.keyHex !== newValKeyHex,
                  );
                  const expectedReqWordSurvivorSigs = allReqWordSignatures.filter(
                    (sigEntry) => sigEntry.keyHex !== removedWordKeyHex && sigEntry.keyHex !== shrunkWordKeyHex,
                  );
                  const newReqBytesHex = newReqBytes.toString('hex');

                  admittedAlwaysUpdates.push({
                    kind: 'required-three-spaces',
                    editedFieldId,
                    requiredTextFieldId: alwaysMatch.requiredTextFieldId,
                    uniqueNumberFieldId: alwaysMatch.uniqueNumberFieldId,
                    indexedTextFieldId: alwaysMatch.indexedTextFieldId,
                    expectedRecordModBefore: expectedVersion.recordModId!,
                    expectedRecordModAfter: expectedVersion.recordModId! + 1,
                    expectedModBeforeHex,
                    expectedModAfterHex,
                    editedOldBytesHex: reqSource.targetBytesHex,
                    editedNewBytesHex: newReqBytesHex,
                    editedNewStoredText: rawNewReq,
                    requiredOldBytesHex: reqSource.targetBytesHex,
                    requiredNewBytesHex: newReqBytesHex,
                    requiredNewStoredText: rawNewReq,
                    uniqueOldBytesHex: numSource.targetOldBytesHex,
                    uniqueNewBytesHex: numSource.targetOldBytesHex,
                    sourceReqValueEntries: reqSource.sourceIdx.valueEntries,
                    sourceReqValueDistinctKeys: reqSource.sourceIdx.valueDistinctKeys,
                    expectedCandidateReqValueEntries: reqSource.sourceIdx.valueEntries,
                    expectedCandidateReqValueDistinctKeys: reqSource.sourceIdx.valueDistinctKeys - 1,
                    sourceReqWordEntries: reqSource.sourceIdx.wordEntries,
                    sourceReqWordDistinctKeys: reqSource.sourceIdx.wordDistinctKeys,
                    expectedCandidateReqWordEntries: reqSource.sourceIdx.wordEntries - 2,
                    expectedCandidateReqWordDistinctKeys: reqSource.sourceIdx.wordDistinctKeys - 1,
                    sourceReqValueGroups: sourceReqValueGroupsSorted,
                    expectedCandidateReqValueGroups: expectedCandValGroupsSorted,
                    sourceReqWordGroups: sourceReqWordGroupsSorted,
                    expectedCandidateReqWordGroups: expectedCandWordGroupsSorted,
                    expectedCandidateReqValueKeyOrder: expectedCandValKeyOrder,
                    expectedCandidateReqWordKeyOrder: expectedCandWordKeyOrder,
                    expectedReqValueSurvivorSignatures: expectedReqValSurvivorSigs,
                    expectedReqWordSurvivorSignatures: expectedReqWordSurvivorSigs,
                    requiredTransition: {
                      oldValKeyHex,
                      newValKeyHex,
                      destValPeerRid,
                      destValBitmapBase,
                      destValBitmapWordHex,
                      removedWordKeyHex,
                      shrunkWordKeyHex,
                      shrunkWordSurvivorRids: [...shrunkWordSurvivorRids],
                      shrunkWordBitmapBase,
                      shrunkWordBitmapWordHex,
                    },
                    sourceUniqueEntries: numSource.sourceComplete.entries,
                    sourceUniqueDistinctKeys: numSource.sourceComplete.distinctKeys,
                    sourceUniqueGroups: sourceUniqueGroupsSorted,
                    expectedUniqueKeyOrder: [...numSource.sourceComplete.orderedKeyHexes],
                    expectedUniqueSignatures,
                    sourceIndexedControlEntries: ctrlComplete.entries,
                    sourceIndexedControlDistinctKeys: ctrlComplete.distinctKeys,
                    expectedIndexedControlKeyOrder: [...ctrlComplete.orderedKeyHexes],
                    expectedIndexedControlSignatures,
                  });
                  readDependencies.push({
                    kind: 'table-uniqueness-scan',
                    tableId,
                    fieldId: alwaysMatch.uniqueNumberFieldId,
                  });
                  recordAlwaysValidationDecisions(
                    {
                      fieldId: alwaysMatch.requiredTextFieldId,
                      rule: 'notEmpty-odata-always-spaces',
                      timing: 'always',
                      outcome: 'spaces-admitted',
                    },
                    {
                      fieldId: alwaysMatch.uniqueNumberFieldId,
                      rule: 'unique-number',
                      timing: 'always',
                      outcome: 'passed',
                      comparedRecords: numSource.comparedRecords,
                    },
                  );
                  handledAlwaysUpdate = true;
                }
              }
            }
          }
        }
      }
    }

    if (!handledAlwaysUpdate)
    for (const f of targetTable.fields) {
      const v = f.validation;
      if (!v.anyFlag) continue;
      const isModified = writtenFieldIds.has(f.id);

      if (!isModified && !v.always) {
        // Unchanged OnlyDuringDataEntry field: only admitted when positively matching d02 PrimaryKey evidence
        // (strict=true, only notEmpty/unique flags, and existing value is non-empty).
        const hasOtherValFlag =
          v.valueList || v.maxLength || v.strictType !== undefined || v.multipleStrictTypes ||
          v.existing || v.range || v.hasCalculation || v.messageCalculation || v.unknownV1Bit08;
        if (hasOtherValFlag) {
          return refuse('evidence-refusal', 'unsupported-validation-option', { tableId, fieldId: f.id });
        }
        if (!v.strict) {
          return refuse('evidence-refusal', 'unsupported-validation-allow-override', { tableId, fieldId: f.id });
        }
        const curVal = proposedRow.get(f.id) ?? null;
        if (v.notEmpty && (curVal === null || curVal === '')) {
          let canAdmitUnchangedMissingRequired = false;
          const emptyValueKeyHex = EMPTY_KEY.toString('hex');
          if (
            principal.channel === 'odata' &&
            admittedUnchangedMissingRequiredTexts.length === 0 &&
            callerInput.size === 1 &&
            writtenFieldIds.size === 1 &&
            storedCalcs.length === 0 &&
            affectedCalcs.length === 0 &&
            plannedSerialFields.length === 0 &&
            fieldSerialUpdates.length === 0 &&
            plannedUuidFields.length === 0 &&
            uuidFieldValidations.size === 0 &&
            generatedFields.length === 0 &&
            !existingRow!.values.has(f.id)
          ) {
            const checked = ensureCheckedSourceBytes();
            if (!checked.ok) return checked.refusal;
            const simpleEntryProfile = matchesSimpleEntryTimingTableProfile(targetTable, checked.bytes);
            const [editedFieldId] = callerInput.keys();
            if (
              simpleEntryProfile.ok &&
              simpleEntryProfile.requiredTextFieldId === f.id &&
              editedFieldId === simpleEntryProfile.unindexedTextFieldId &&
              inspectPriorMissingRequiredTextState(
                checked.bytes,
                tableId,
                operation.recordId,
                f.id,
                emptyValueKeyHex,
              )
            ) {
              canAdmitUnchangedMissingRequired = true;
            }
          }
          if (!canAdmitUnchangedMissingRequired) {
            return refuse('evidence-refusal', 'unsupported-unchanged-field-validation-timing', {
              tableId,
              fieldId: f.id,
              missingEvidence: 'unchanged empty required field timing under OnlyDuringDataEntry is not evidenced',
            });
          }
          admittedUnchangedMissingRequiredTexts.push({
            fieldId: f.id,
            expectedValueKeyHex: emptyValueKeyHex,
          });
          validationDecisions.push({
            fieldId: f.id,
            rule: 'unchanged-missing-notEmpty-odata-entry',
            timing: 'skipped-unchanged-evidenced',
            outcome: 'unchanged-missing-admitted',
          });
          continue;
        }
        validationDecisions.push({
          fieldId: f.id,
          rule: 'unchanged-only-during-data-entry',
          timing: 'skipped-unchanged-evidenced',
          outcome: 'passed',
        });
        continue;
      }

      // Active validation on update: remain strictly refused (do not relax updates).
      if (v.valueList) return refuse('evidence-refusal', 'unsupported-validation-value-list', { tableId, fieldId: f.id });
      if (v.maxLength) return refuse('evidence-refusal', 'unsupported-validation-max-length', { tableId, fieldId: f.id });
      if (v.strictType !== undefined || v.multipleStrictTypes) {
        return refuse('evidence-refusal', 'unsupported-validation-strict-type', { tableId, fieldId: f.id });
      }
      if (v.existing) return refuse('evidence-refusal', 'unsupported-validation-existing', { tableId, fieldId: f.id });
      if (v.range) return refuse('evidence-refusal', 'unsupported-validation-range', { tableId, fieldId: f.id });
      if (v.hasCalculation) return refuse('evidence-refusal', 'unsupported-validation-calculation', { tableId, fieldId: f.id });
      if (v.messageCalculation) return refuse('evidence-refusal', 'unsupported-validation-message-calculation', { tableId, fieldId: f.id });
      if (v.unknownV1Bit08) return refuse('evidence-refusal', 'unsupported-validation-unknown-option', { tableId, fieldId: f.id });
      if (!v.strict) {
        return refuse('evidence-refusal', 'unsupported-validation-allow-override', {
          tableId,
          fieldId: f.id,
          missingEvidence: 'validation allowOverride=true behavior over OData is not evidenced in R6-A',
        });
      }
      if (!v.notEmpty && !v.unique) {
        return refuse('evidence-refusal', 'unsupported-validation-option', { tableId, fieldId: f.id });
      }
      if (f.repetitions !== 1 || f.global || !STORED_TYPES.has(f.type)) {
        return refuse('evidence-refusal', 'unsupported-validated-field-shape', { tableId, fieldId: f.id });
      }

      const recordCtx = { recordId: operation.recordId };
      if (!isModified && v.always) {
        return refuse('evidence-refusal', 'unverified-active-validation-always-timing', {
          tableId,
          fieldId: f.id,
          ...recordCtx,
          missingEvidence:
            'saved native FMS 21 captures required for validate-always timing on unchanged required/unique fields',
        });
      }
      if (v.notEmpty && v.unique) {
        return refuse('evidence-refusal', 'unverified-active-validation-required-unique', {
          tableId,
          fieldId: f.id,
          ...recordCtx,
          missingEvidence:
            'saved native FMS 21 captures required for active strict required-empty rejection, numeric duplicate equivalence and self-update, and modified/always/unchanged validation timing',
        });
      }
      if (v.unique) {
        const declaredKeyField = pubTable.fields.find((pubField) => pubField.keyCandidate && pubField.read.supported);
        const hasLocalOccurrence = snapshot.catalog().occurrences.some(
          (occurrence) => occurrence.local && occurrence.tableId === tableId,
        );
        const canAttemptUniqueNumberUpdate =
          principal.channel === 'odata' &&
          isModified &&
          !v.always &&
          v.strict &&
          v.unique &&
          !v.notEmpty &&
          !hasUnsupportedValidationOption(v) &&
          callerInput.size === 1 &&
          writtenFieldIds.size === 1 &&
          callerInput.has(f.id) &&
          generatedFields.length === 0 &&
          affectedCalcs.length === 0 &&
          fieldSerialUpdates.length === 0 &&
          admittedUnchangedMissingRequiredTexts.length === 0 &&
          admittedUniqueNumberUpdates.length === 0 &&
          f.kind === 'normal' &&
          !f.global &&
          !f.unstored &&
          f.repetitions === 1 &&
          f.type === 'number' &&
          f.id < 128 &&
          !hasAnyAutoEnterOnField(f) &&
          f.index.value &&
          !f.index.word &&
          (f.index.languageId === 0 || f.index.languageId === 21) &&
          hasLocalOccurrence &&
          declaredKeyField !== undefined &&
          declaredKeyField.id === f.id &&
          declaredKeyField.type === 'number';
        if (canAttemptUniqueNumberUpdate) {
          const existingReps = existingRow!.values.get(f.id);
          const oldRawText = existingReps && existingReps.length === 1 && existingReps[0] !== '' ? existingReps[0] : undefined;
          const oldCanon = oldRawText !== undefined ? canonicalDecimal(oldRawText) : undefined;
          const rawNewVal = callerInput.get(f.id) ?? null;
          const isExplicitNullClear = rawNewVal === null && callerExplicitNullFields.has(f.id);
          const newCanon = rawNewVal !== null ? canonicalDecimal(rawNewVal) : undefined;
          if (oldRawText !== undefined && oldCanon !== undefined && (isExplicitNullClear || newCanon !== undefined)) {
            const checked = ensureCheckedSourceBytes();
            if (!checked.ok) return checked.refusal;
            let physKinds: { value: boolean; word: boolean };
            try {
              physKinds = indexKinds(checked.bytes, tableId, f.id);
            } catch (err) {
              return refuse('evidence-refusal', classifyNativePreflightError(err), {
                tableId,
                fieldId: f.id,
                ...recordCtx,
              });
            }
            if (physKinds.value && !physKinds.word) {
              const emptyKeyHex = EMPTY_KEY.toString('hex');
              let oldKeyHex: string;
              let oldBytesHex: string;
              try {
                checkNumberText(oldRawText);
                oldBytesHex = encodeText(oldRawText).toString('hex');
                oldKeyHex = valueIndexKey('number', oldCanon).toString('hex');
              } catch (err) {
                return refuse('evidence-refusal', classifyNativePreflightError(err), {
                  tableId,
                  fieldId: f.id,
                  ...recordCtx,
                });
              }

              const physicalScan = scanPhysicalScalarFieldForTable(checked.bytes, tableId, f.id, cancel);
              if (!physicalScan.ok) {
                return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                  tableId,
                  fieldId: f.id,
                  ...recordCtx,
                });
              }

              let comparedRecords = 0;
              const seenRids = new Set<number>();
              const sourceRowGroups = new Map<string, number[]>();
              const oldCanonMatches: number[] = [];
              let matchedTargetRowVersion = false;
              for (const existing of snapshot.rawRecordsWithMeta(tableId, cancel)) {
                if (typeof existing.id !== 'number' || !Number.isSafeInteger(existing.id) || existing.id <= 0) {
                  return refuse('evidence-refusal', 'invalid-record-id', { tableId, fieldId: f.id, ...recordCtx });
                }
                if (seenRids.has(existing.id)) {
                  return refuse('evidence-refusal', 'duplicate-record-id', {
                    tableId,
                    fieldId: f.id,
                    recordId: existing.id,
                  });
                }
                seenRids.add(existing.id);
                comparedRecords++;
                if (existing.id === operation.recordId && existing.modId === expectedVersion.recordModId) {
                  matchedTargetRowVersion = true;
                }
                if (!physicalScan.valuesByRid.has(existing.id)) {
                  return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                    tableId,
                    fieldId: f.id,
                    recordId: existing.id,
                  });
                }
                const physicalEntry = physicalScan.valuesByRid.get(existing.id) ?? null;
                const cellReps = existing.values.get(f.id);
                if (cellReps && cellReps.length > 1) {
                  return refuse('evidence-refusal', 'unverified-existing-repeating-in-unique-field', {
                    tableId,
                    fieldId: f.id,
                    recordId: existing.id,
                  });
                }
                const rawCell = cellReps?.[0];
                let rowKeyHex: string;
                if (physicalEntry === null) {
                  if (rawCell !== undefined) {
                    return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                      tableId,
                      fieldId: f.id,
                      recordId: existing.id,
                    });
                  }
                  rowKeyHex = emptyKeyHex;
                } else {
                  if (rawCell !== physicalEntry.text) {
                    return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                      tableId,
                      fieldId: f.id,
                      recordId: existing.id,
                    });
                  }
                  const rowCanon = canonicalDecimal(physicalEntry.text);
                  if (rowCanon === undefined) {
                    return refuse('evidence-refusal', 'unverified-existing-non-numeric-in-unique-field', {
                      tableId,
                      fieldId: f.id,
                      recordId: existing.id,
                    });
                  }
                  if (rowCanon === oldCanon) {
                    oldCanonMatches.push(existing.id);
                  }
                  try {
                    rowKeyHex = valueIndexKey('number', rowCanon).toString('hex');
                  } catch (err) {
                    return refuse('evidence-refusal', classifyNativePreflightError(err), {
                      tableId,
                      fieldId: f.id,
                      recordId: existing.id,
                    });
                  }
                }
                let groupList = sourceRowGroups.get(rowKeyHex);
                if (!groupList) {
                  groupList = [];
                  sourceRowGroups.set(rowKeyHex, groupList);
                }
                groupList.push(existing.id);
              }
              if (physicalScan.valuesByRid.size !== seenRids.size) {
                return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                  tableId,
                  fieldId: f.id,
                  ...recordCtx,
                });
              }
              for (const groupList of sourceRowGroups.values()) {
                groupList.sort((leftRid, rightRid) => leftRid - rightRid);
              }
              oldCanonMatches.sort((leftRid, rightRid) => leftRid - rightRid);

              const oldGroupRids = sourceRowGroups.get(oldKeyHex);
              if (
                matchedTargetRowVersion &&
                oldCanonMatches.length === 1 &&
                oldCanonMatches[0] === operation.recordId &&
                oldGroupRids !== undefined &&
                oldGroupRids.length === 1 &&
                oldGroupRids[0] === operation.recordId
              ) {
                const sourceComplete = inspectCompleteNumberValueIndex(checked.bytes, tableId, f.id);
                if (
                  !sourceComplete.ok ||
                  !isStrictlyOrderedKeyHexes(sourceComplete.orderedKeyHexes) ||
                  !verifyGroupsMatchCompleteIndex(sourceComplete, sourceRowGroups)
                ) {
                  return refuse('evidence-refusal', 'index-state-mismatch', {
                    tableId,
                    fieldId: f.id,
                    ...recordCtx,
                  });
                }
                const targetPhysicalEntry = physicalScan.valuesByRid.get(operation.recordId) ?? null;
                if (
                  targetPhysicalEntry === null ||
                  targetPhysicalEntry.text !== oldRawText ||
                  targetPhysicalEntry.dataHex !== oldBytesHex
                ) {
                  return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                    tableId,
                    fieldId: f.id,
                    ...recordCtx,
                  });
                }
                const oldPosting = sourceComplete.postingsByKey.get(oldKeyHex);
                if (
                  oldPosting &&
                  oldPosting.representation === 'singleton-data' &&
                  sameSortedRids(oldPosting.rids, [operation.recordId])
                ) {
                  let transition: UniqueNumberUpdateTransition | undefined;
                  let newStoredText: string | null = null;
                  let newBytesHex: string | null = null;
                  let newKeyHex = oldKeyHex;
                  let destPeerRid: number | null = null;
                  let matchedRecords = 0;

                  if (isExplicitNullClear) {
                    if (
                      oldKeyHex !== emptyKeyHex &&
                      !sourceRowGroups.has(emptyKeyHex) &&
                      !sourceComplete.postingsByKey.has(emptyKeyHex)
                    ) {
                      transition = 'clear-to-absent-empty';
                      newStoredText = null;
                      newBytesHex = null;
                      newKeyHex = emptyKeyHex;
                      matchedRecords = 0;
                    }
                  } else if (
                    rawNewVal !== null &&
                    newCanon !== undefined &&
                    ORDINARY_DECIMAL_INTEGER_RE.test(oldRawText) &&
                    CANONICAL_INTEGER_RE.test(oldCanon) &&
                    ORDINARY_DECIMAL_INTEGER_RE.test(rawNewVal) &&
                    CANONICAL_INTEGER_RE.test(newCanon)
                  ) {
                    let candidateKeyHex: string;
                    let candidateBytes: Buffer;
                    try {
                      checkNumberText(newCanon);
                      candidateBytes = encodeText(newCanon);
                      candidateKeyHex = valueIndexKey('number', newCanon).toString('hex');
                    } catch (err) {
                      return refuse('evidence-refusal', classifyNativePreflightError(err), {
                        tableId,
                        fieldId: f.id,
                        ...recordCtx,
                      });
                    }
                    if (candidateBytes.length > 0 && candidateBytes.length <= MAX_INLINE_VALUE) {
                      if (newCanon === oldCanon && candidateKeyHex === oldKeyHex && oldRawText === oldCanon) {
                        transition = 'self-equivalent';
                        newStoredText = newCanon;
                        newBytesHex = candidateBytes.toString('hex');
                        newKeyHex = oldKeyHex;
                        matchedRecords = 0;
                      } else if (newCanon !== oldCanon && candidateKeyHex !== oldKeyHex) {
                        const destPosting = sourceComplete.postingsByKey.get(candidateKeyHex);
                        const destRowRids = sourceRowGroups.get(candidateKeyHex);
                        if (
                          destPosting &&
                          destRowRids &&
                          destPosting.representation === 'singleton-data' &&
                          destPosting.rids.length === 1 &&
                          destRowRids.length === 1 &&
                          destPosting.rids[0] === destRowRids[0] &&
                          destPosting.rids[0] !== operation.recordId &&
                          Math.floor(destPosting.rids[0] / 32) === Math.floor(operation.recordId / 32)
                        ) {
                          transition = 'move-to-singleton-bitmap';
                          newStoredText = newCanon;
                          newBytesHex = candidateBytes.toString('hex');
                          newKeyHex = candidateKeyHex;
                          destPeerRid = destPosting.rids[0];
                          matchedRecords = 1;
                        }
                      }
                    }
                  }

                  if (transition !== undefined) {
                    const expectedCandidateGroupMap = new Map<string, number[]>();
                    for (const [groupKeyHex, groupRids] of sourceRowGroups) {
                      expectedCandidateGroupMap.set(groupKeyHex, [...groupRids]);
                    }
                    let expectedCandidateDistinctKeys = sourceComplete.distinctKeys;
                    if (transition === 'move-to-singleton-bitmap') {
                      expectedCandidateGroupMap.delete(oldKeyHex);
                      expectedCandidateGroupMap.set(
                        newKeyHex,
                        [operation.recordId, destPeerRid!].sort((leftRid, rightRid) => leftRid - rightRid),
                      );
                      expectedCandidateDistinctKeys = sourceComplete.distinctKeys - 1;
                    } else if (transition === 'clear-to-absent-empty') {
                      expectedCandidateGroupMap.delete(oldKeyHex);
                      expectedCandidateGroupMap.set(newKeyHex, [operation.recordId]);
                      expectedCandidateDistinctKeys = sourceComplete.distinctKeys;
                    }

                    const expectedCandidateKeyOrder =
                      transition === 'self-equivalent'
                        ? [...sourceComplete.orderedKeyHexes]
                        : transition === 'move-to-singleton-bitmap'
                          ? sourceComplete.orderedKeyHexes.filter((orderedKey) => orderedKey !== oldKeyHex)
                          : [...sourceComplete.orderedKeyHexes.filter((orderedKey) => orderedKey !== oldKeyHex), newKeyHex].sort(
                              compareKeyBytesHex,
                            );
                    const survivorKeyHexes = sourceComplete.orderedKeyHexes.filter((orderedKey) => {
                      if (transition === 'self-equivalent') return true;
                      if (transition === 'move-to-singleton-bitmap') {
                        return orderedKey !== oldKeyHex && orderedKey !== newKeyHex;
                      }
                      return orderedKey !== oldKeyHex;
                    });
                    const expectedSurvivorSignatures = survivorKeyHexes.map((survivorKey) => ({
                      keyHex: survivorKey,
                      chunkSignature: sourceComplete.postingsByKey.get(survivorKey)!.chunkSignature,
                    }));

                    const cfIdx = callerFields.findIndex((callerField) => callerField.fieldId === f.id);
                    if (cfIdx < 0) {
                      return refuse('evidence-refusal', 'unverified-active-validation-unique', {
                        tableId,
                        fieldId: f.id,
                        ...recordCtx,
                        missingEvidence:
                          'saved native FMS 21 captures required for active strict uniqueness (numeric equivalence, self-update, duplicate rejection) and validation timing',
                      });
                    }
                    proposedRow.set(f.id, newStoredText);
                    callerFields[cfIdx] = {
                      fieldId: f.id,
                      before: callerFields[cfIdx].before,
                      after: newStoredText,
                    };

                    admittedUniqueNumberUpdates.push({
                      fieldId: f.id,
                      transition,
                      oldRawText,
                      oldBytesHex,
                      newStoredText,
                      newBytesHex,
                      oldKeyHex,
                      newKeyHex,
                      expectedRecordModBefore: expectedVersion.recordModId!,
                      expectedRecordModAfter: expectedVersion.recordModId! + 1,
                      destPeerRid,
                      sourceEntries: sourceComplete.entries,
                      sourceDistinctKeys: sourceComplete.distinctKeys,
                      expectedCandidateEntries: sourceComplete.entries,
                      expectedCandidateDistinctKeys,
                      sourceGroups: [...sourceRowGroups.entries()]
                        .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
                        .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] })),
                      expectedCandidateGroups: [...expectedCandidateGroupMap.entries()]
                        .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
                        .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] })),
                      expectedCandidateKeyOrder,
                      expectedSurvivorSignatures,
                    });
                    readDependencies.push({ kind: 'table-uniqueness-scan', tableId, fieldId: f.id });
                    validationDecisions.push({
                      fieldId: f.id,
                      rule:
                        transition === 'self-equivalent'
                          ? 'unique-number-odata-entry-self-equivalent'
                          : transition === 'move-to-singleton-bitmap'
                            ? 'unique-number-odata-entry-move-duplicate'
                            : 'unique-number-odata-entry-clear-null',
                      timing: 'modified-or-insert',
                      outcome:
                        transition === 'self-equivalent'
                          ? 'self-equivalent-admitted'
                          : transition === 'move-to-singleton-bitmap'
                            ? 'duplicate-admitted'
                            : 'clear-admitted',
                      comparedRecords,
                      matchedRecords,
                    });
                    continue;
                  }
                }
              }
            }
          }
        }
        return refuse('evidence-refusal', 'unverified-active-validation-unique', {
          tableId,
          fieldId: f.id,
          ...recordCtx,
          missingEvidence:
            'saved native FMS 21 captures required for active strict uniqueness (numeric equivalence, self-update, duplicate rejection) and validation timing',
        });
      }
      if (
        principal.channel === 'odata' &&
        !hasAnyAlwaysValidationOnUpdate &&
        isModified &&
        !v.always &&
        v.strict &&
        v.notEmpty &&
        !v.unique &&
        !hasUnsupportedValidationOption(v) &&
        callerInput.size === 1 &&
        writtenFieldIds.size === 1 &&
        callerInput.has(f.id) &&
        generatedFields.length === 0 &&
        affectedCalcs.length === 0 &&
        fieldSerialUpdates.length === 0 &&
        plannedSerialFields.length === 0 &&
        plannedUuidFields.length === 0 &&
        uuidFieldValidations.size === 0 &&
        admittedUnchangedMissingRequiredTexts.length === 0 &&
        admittedUniqueNumberUpdates.length === 0 &&
        admittedAlwaysUpdates.length === 0 &&
        admittedEntryRequiredSpacesUpdates.length === 0 &&
        f.kind === 'normal' &&
        !f.global &&
        !f.unstored &&
        f.repetitions === 1 &&
        f.type === 'text' &&
        f.id < 128 &&
        !hasAnyAutoEnterOnField(f) &&
        f.index.value &&
        f.index.word &&
        (f.index.languageId === 0 || f.index.languageId === 21) &&
        snapshot.catalog().occurrences.some((occurrence) => occurrence.local && occurrence.tableId === tableId)
      ) {
        let otherValidatedFieldsCompatible = true;
        for (const otherField of targetTable.fields) {
          if (otherField.id === f.id || !otherField.validation.anyFlag) continue;
          if (
            otherField.validation.always ||
            !otherField.validation.strict ||
            hasUnsupportedValidationOption(otherField.validation)
          ) {
            otherValidatedFieldsCompatible = false;
            break;
          }
          if (otherField.validation.notEmpty) {
            const otherCurVal = proposedRow.get(otherField.id) ?? null;
            if (otherCurVal === null || otherCurVal === '') {
              otherValidatedFieldsCompatible = false;
              break;
            }
          }
        }
        if (otherValidatedFieldsCompatible) {
          const checkedForEntryReq = ensureCheckedSourceBytes();
          if (!checkedForEntryReq.ok) return checkedForEntryReq.refusal;
          let physReqKinds: { value: boolean; word: boolean };
          try {
            physReqKinds = indexKinds(checkedForEntryReq.bytes, tableId, f.id);
          } catch (err) {
            return refuse('evidence-refusal', classifyNativePreflightError(err), {
              tableId,
              fieldId: f.id,
              ...recordCtx,
            });
          }
          const soleSerial =
            physReqKinds.value && physReqKinds.word
              ? findSoleEvidencedSerialField(targetTable, checkedForEntryReq.bytes, f.id)
              : undefined;
          if (soleSerial !== undefined) {
            let sourceDbForEntryReq: FmpDatabase;
            try {
              sourceDbForEntryReq = new FmpDatabase(bufferSource(checkedForEntryReq.bytes));
            } catch {
              return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                tableId,
                fieldId: f.id,
                ...recordCtx,
              });
            }
            const serialK12Chunk = readFieldSerialK12Chunk(sourceDbForEntryReq.file, tableId, soleSerial.field.id);
            if (
              serialK12Chunk.count !== 1 ||
              serialK12Chunk.hasLongOrSegment ||
              serialK12Chunk.hasWide ||
              !serialK12Chunk.data ||
              Buffer.from(serialK12Chunk.data).toString('hex') !== soleSerial.k12Hex
            ) {
              return refuse('evidence-refusal', 'field-storage-state-mismatch', {
                tableId,
                fieldId: soleSerial.field.id,
                ...recordCtx,
              });
            }
            const verifiedModState = readVerifiedUpdateModState(
              sourceDbForEntryReq.file,
              tableId,
              operation.recordId,
              expectedVersion.recordModId!,
            );
            if (!verifiedModState.ok) {
              return refuse('evidence-refusal', verifiedModState.code, {
                tableId,
                fieldId: f.id,
                ...recordCtx,
              });
            }
            const reqSource = verifyAlwaysRequiredTextRowsAndIndex(
              snapshot,
              checkedForEntryReq.bytes,
              tableId,
              f.id,
              operation.recordId,
              expectedVersion.recordModId!,
              cancel,
              'unverified-active-validation-required',
            );
            if (!reqSource.ok) {
              return refuse('evidence-refusal', reqSource.code, {
                tableId,
                fieldId: f.id,
                recordId: reqSource.recordId ?? operation.recordId,
              });
            }
            const serialComplete = inspectCompleteNumberValueIndex(
              checkedForEntryReq.bytes,
              tableId,
              soleSerial.field.id,
            );
            if (
              !serialComplete.ok ||
              serialComplete.entries !== reqSource.sourceIdx.valueEntries ||
              !isStrictlyOrderedKeyHexes(serialComplete.orderedKeyHexes)
            ) {
              return refuse('evidence-refusal', 'index-state-mismatch', {
                tableId,
                fieldId: soleSerial.field.id,
                ...recordCtx,
              });
            }

            const rawNewReq = callerInput.get(f.id) ?? null;
            if (rawNewReq === null) {
              return refuse('validation-rejected', 'validation-incompatible-assignment', {
                tableId,
                fieldId: f.id,
                ...recordCtx,
              });
            }
            if (rawNewReq === '   ' && reqSource.targetIsOrdinary) {
              const emptyKeyHex = EMPTY_KEY.toString('hex');
              let newReqBytes: Buffer;
              let newValKeyHex: string;
              let newWordList: Buffer[];
              let oldValKeyHex: string;
              let oldWordKeyHexes: string[];
              try {
                newReqBytes = encodeText(rawNewReq);
                newValKeyHex = valueIndexKey('text', rawNewReq).toString('hex');
                newWordList = wordKeys(rawNewReq);
                oldValKeyHex = valueIndexKey('text', reqSource.targetRawText).toString('hex');
                oldWordKeyHexes = wordKeys(reqSource.targetRawText).map((wordBuf) => wordBuf.toString('hex'));
              } catch (err) {
                return refuse('evidence-refusal', classifyNativePreflightError(err), {
                  tableId,
                  fieldId: f.id,
                  ...recordCtx,
                });
              }
              const oldValPosting = reqSource.sourceIdx.valuePostingsByKey.get(oldValKeyHex);
              const oldValRowRids = reqSource.sourceValueGroups.get(oldValKeyHex);
              const validAbsentDestValueMove =
                newReqBytes.length > 0 &&
                newReqBytes.length <= MAX_INLINE_VALUE &&
                newWordList.length === 0 &&
                newValKeyHex !== emptyKeyHex &&
                oldValKeyHex !== emptyKeyHex &&
                oldValKeyHex !== newValKeyHex &&
                oldValPosting !== undefined &&
                oldValRowRids !== undefined &&
                oldValPosting.representation === 'singleton-data' &&
                sameSortedRids(oldValPosting.rids, [operation.recordId]) &&
                sameSortedRids(oldValRowRids, [operation.recordId]) &&
                !reqSource.sourceIdx.valuePostingsByKey.has(newValKeyHex) &&
                !reqSource.sourceValueGroups.has(newValKeyHex);
              const wordRemoval = validAbsentDestValueMove
                ? classifyTwoWordRemovalForSpaces(reqSource, oldWordKeyHexes, operation.recordId)
                : { ok: false as const };

              if (validAbsentDestValueMove && wordRemoval.ok) {
                const {
                  removedWordKeyHex,
                  shrunkWordKeyHex,
                  shrunkWordSurvivorRids,
                  shrunkWordBitmapBase,
                  shrunkWordBitmapWordHex,
                } = wordRemoval;

                const expectedSerialSignatures: PlannedPostingSignatureEntry[] = [];
                for (const orderedKey of serialComplete.orderedKeyHexes) {
                  const snapEntry = serialComplete.postingsByKey.get(orderedKey);
                  if (!snapEntry) {
                    return refuse('evidence-refusal', 'index-state-mismatch', {
                      tableId,
                      fieldId: soleSerial.field.id,
                      ...recordCtx,
                    });
                  }
                  expectedSerialSignatures.push({ keyHex: orderedKey, chunkSignature: snapEntry.chunkSignature });
                }

                const sourceReqValueGroupsSorted: PlannedIndexGroupEntry[] = [...reqSource.sourceValueGroups.entries()]
                  .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
                  .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] }));
                const sourceReqWordGroupsSorted: PlannedIndexGroupEntry[] = [...reqSource.sourceWordGroups.entries()]
                  .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
                  .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] }));

                const expectedCandValGroupMap = new Map<string, number[]>();
                for (const [groupKeyHex, groupRids] of reqSource.sourceValueGroups) {
                  expectedCandValGroupMap.set(groupKeyHex, [...groupRids]);
                }
                expectedCandValGroupMap.delete(oldValKeyHex);
                expectedCandValGroupMap.set(newValKeyHex, [operation.recordId]);
                const expectedCandValGroupsSorted: PlannedIndexGroupEntry[] = [...expectedCandValGroupMap.entries()]
                  .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
                  .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] }));

                const expectedCandWordGroupMap = new Map<string, number[]>();
                for (const [groupKeyHex, groupRids] of reqSource.sourceWordGroups) {
                  expectedCandWordGroupMap.set(groupKeyHex, [...groupRids]);
                }
                expectedCandWordGroupMap.delete(removedWordKeyHex);
                expectedCandWordGroupMap.set(shrunkWordKeyHex, [...shrunkWordSurvivorRids]);
                const expectedCandWordGroupsSorted: PlannedIndexGroupEntry[] = [...expectedCandWordGroupMap.entries()]
                  .sort((leftPair, rightPair) => leftPair[0].localeCompare(rightPair[0]))
                  .map(([groupKeyHex, groupRids]) => ({ keyHex: groupKeyHex, rids: [...groupRids] }));

                const expectedCandValKeyOrder = [
                  ...reqSource.sourceIdx.orderedValueKeyHexes.filter((orderedKey) => orderedKey !== oldValKeyHex),
                  newValKeyHex,
                ].sort(compareKeyBytesHex);
                const expectedCandWordKeyOrder = reqSource.sourceIdx.orderedWordKeyHexes.filter(
                  (orderedKey) => orderedKey !== removedWordKeyHex,
                );

                const expectedReqValSurvivorSigs: PlannedPostingSignatureEntry[] = [];
                for (const orderedKey of reqSource.sourceIdx.orderedValueKeyHexes) {
                  if (orderedKey === oldValKeyHex) continue;
                  const snapEntry = reqSource.sourceIdx.valuePostingsByKey.get(orderedKey);
                  if (!snapEntry) {
                    return refuse('evidence-refusal', 'index-state-mismatch', {
                      tableId,
                      fieldId: f.id,
                      ...recordCtx,
                    });
                  }
                  expectedReqValSurvivorSigs.push({ keyHex: orderedKey, chunkSignature: snapEntry.chunkSignature });
                }
                const expectedReqWordSurvivorSigs: PlannedPostingSignatureEntry[] = [];
                for (const orderedKey of reqSource.sourceIdx.orderedWordKeyHexes) {
                  if (orderedKey === removedWordKeyHex || orderedKey === shrunkWordKeyHex) continue;
                  const snapEntry = reqSource.sourceIdx.wordPostingsByKey.get(orderedKey);
                  if (!snapEntry) {
                    return refuse('evidence-refusal', 'index-state-mismatch', {
                      tableId,
                      fieldId: f.id,
                      ...recordCtx,
                    });
                  }
                  expectedReqWordSurvivorSigs.push({ keyHex: orderedKey, chunkSignature: snapEntry.chunkSignature });
                }

                admittedEntryRequiredSpacesUpdates.push({
                  fieldId: f.id,
                  serialFieldId: soleSerial.field.id,
                  expectedSerialK12Hex: soleSerial.k12Hex,
                  expectedRecordModBefore: expectedVersion.recordModId!,
                  expectedRecordModAfter: expectedVersion.recordModId! + 1,
                  expectedModBeforeHex: verifiedModState.expectedModBeforeHex,
                  expectedModAfterHex: verifiedModState.expectedModAfterHex,
                  oldBytesHex: reqSource.targetBytesHex,
                  newBytesHex: newReqBytes.toString('hex'),
                  newStoredText: rawNewReq,
                  sourceReqValueEntries: reqSource.sourceIdx.valueEntries,
                  sourceReqValueDistinctKeys: reqSource.sourceIdx.valueDistinctKeys,
                  expectedCandidateReqValueEntries: reqSource.sourceIdx.valueEntries,
                  expectedCandidateReqValueDistinctKeys: reqSource.sourceIdx.valueDistinctKeys,
                  sourceReqWordEntries: reqSource.sourceIdx.wordEntries,
                  sourceReqWordDistinctKeys: reqSource.sourceIdx.wordDistinctKeys,
                  expectedCandidateReqWordEntries: reqSource.sourceIdx.wordEntries - 2,
                  expectedCandidateReqWordDistinctKeys: reqSource.sourceIdx.wordDistinctKeys - 1,
                  sourceReqValueGroups: sourceReqValueGroupsSorted,
                  expectedCandidateReqValueGroups: expectedCandValGroupsSorted,
                  sourceReqWordGroups: sourceReqWordGroupsSorted,
                  expectedCandidateReqWordGroups: expectedCandWordGroupsSorted,
                  expectedCandidateReqValueKeyOrder: expectedCandValKeyOrder,
                  expectedCandidateReqWordKeyOrder: expectedCandWordKeyOrder,
                  expectedReqValueSurvivorSignatures: expectedReqValSurvivorSigs,
                  expectedReqWordSurvivorSignatures: expectedReqWordSurvivorSigs,
                  oldValKeyHex,
                  newValKeyHex,
                  removedWordKeyHex,
                  shrunkWordKeyHex,
                  shrunkWordSurvivorRids: [...shrunkWordSurvivorRids],
                  shrunkWordBitmapBase,
                  shrunkWordBitmapWordHex,
                  sourceSerialEntries: serialComplete.entries,
                  sourceSerialDistinctKeys: serialComplete.distinctKeys,
                  expectedSerialKeyOrder: [...serialComplete.orderedKeyHexes],
                  expectedSerialSignatures,
                });
                validationDecisions.push({
                  fieldId: f.id,
                  rule: 'notEmpty-odata-entry-spaces',
                  timing: 'modified-or-insert',
                  outcome: 'spaces-admitted',
                });
                continue;
              }
            }
          }
        }
      }
      return refuse('evidence-refusal', 'unverified-active-validation-required', {
        tableId,
        fieldId: f.id,
        ...recordCtx,
        missingEvidence:
          'saved native FMS 21 captures required for active strict required-empty rejection (null/empty/whitespace) and validation timing',
      });
    }
  } else {
    // Bounded R6-B insert validation closure:
    //  1) Refuse unsupported validation options/timing across all validated target fields;
    //  2) Enforce strict OnlyDuringDataEntry required text (explicit null/"" -> validation-rejected;
    //     omitted or whitespace-only -> evidence-refusal without claiming native rejection);
    //  3) Enforce strict OnlyDuringDataEntry unique number via complete exact-decimal table scan
    //     (duplicate/equivalent -> evidence-refusal without claiming native rejection).
    const requiredInsertFields: WriteCatalogField[] = [];
    const uniqueInsertFields: WriteCatalogField[] = [];
    const hasAnyAlwaysValidation = targetTable.fields.some(
      (catalogField) => catalogField.validation.anyFlag && catalogField.validation.always,
    );
    let simpleAlwaysInsertMatch: SimpleTimingTableMatch | undefined;
    let simpleAlwaysInsertMode: 'none' | 'three-spaces' | 'duplicate-check' = 'none';

    if (
      hasAnyAlwaysValidation &&
      principal.channel === 'odata' &&
      fieldSerialUpdates.length === 0 &&
      plannedSerialFields.length === 0 &&
      storedCalcs.length === 0 &&
      affectedCalcs.length === 0 &&
      plannedUuidFields.length === 0 &&
      uuidFieldValidations.size === 0 &&
      generatedFields.length === 0
    ) {
      const checkedForAlways = ensureCheckedSourceBytes();
      if (!checkedForAlways.ok) return checkedForAlways.refusal;
      const alwaysTableMatch = matchesSimpleTimingTableProfile(targetTable, checkedForAlways.bytes, true);
      if (alwaysTableMatch.ok) {
        const otherTextsComplete =
          isOrdinaryNonBlankTextInput(callerInput, alwaysTableMatch.indexedTextFieldId) &&
          isOrdinaryNonBlankTextInput(callerInput, alwaysTableMatch.unindexedTextFieldId);
        const reqSupplied = callerInput.has(alwaysTableMatch.requiredTextFieldId);
        const reqVal = reqSupplied ? (proposedRow.get(alwaysTableMatch.requiredTextFieldId) ?? null) : null;
        const uniqueSupplied = callerInput.has(alwaysTableMatch.uniqueNumberFieldId);
        const uniqueVal = uniqueSupplied ? (proposedRow.get(alwaysTableMatch.uniqueNumberFieldId) ?? null) : null;
        const uniqueCanon = uniqueVal !== null ? canonicalDecimal(uniqueVal) : undefined;

        if (otherTextsComplete && uniqueSupplied && uniqueVal !== null && uniqueCanon !== undefined) {
          if (reqSupplied && (reqVal === null || reqVal === '')) {
            return refuse('validation-rejected', 'validation-required-empty', {
              tableId,
              fieldId: alwaysTableMatch.requiredTextFieldId,
            });
          }
          if (reqSupplied && reqVal === '   ' && CANONICAL_INTEGER_RE.test(uniqueVal)) {
            simpleAlwaysInsertMatch = alwaysTableMatch;
            simpleAlwaysInsertMode = 'three-spaces';
          } else if (
            reqSupplied &&
            reqVal !== null &&
            reqVal.trim() !== '' &&
            isPrintableAscii(reqVal) &&
            ORDINARY_DECIMAL_INTEGER_RE.test(uniqueVal) &&
            CANONICAL_INTEGER_RE.test(uniqueCanon)
          ) {
            simpleAlwaysInsertMatch = alwaysTableMatch;
            simpleAlwaysInsertMode = 'duplicate-check';
          } else if (!reqSupplied && CANONICAL_INTEGER_RE.test(uniqueVal) && uniqueVal === uniqueCanon) {
            const omissionUniqueProof = verifyUniqueNumberRowsAndIndexForInsert(
              snapshot,
              checkedForAlways.bytes,
              tableId,
              alwaysTableMatch.uniqueNumberFieldId,
              uniqueCanon,
              cancel,
            );
            if (!omissionUniqueProof.ok) {
              return refuse('evidence-refusal', omissionUniqueProof.code, {
                tableId,
                fieldId: alwaysTableMatch.uniqueNumberFieldId,
                ...(omissionUniqueProof.recordId !== undefined ? { recordId: omissionUniqueProof.recordId } : {}),
              });
            }
            const emptyUniqueKeyHex = EMPTY_KEY.toString('hex');
            let allCleanPopulatedSingletons =
              omissionUniqueProof.comparedRecords > 0 &&
              omissionUniqueProof.matchedRids.length === 0 &&
              omissionUniqueProof.sourceComplete.entries === omissionUniqueProof.comparedRecords &&
              omissionUniqueProof.sourceComplete.distinctKeys === omissionUniqueProof.comparedRecords &&
              !omissionUniqueProof.sourceComplete.postingsByKey.has(emptyUniqueKeyHex) &&
              !omissionUniqueProof.sourceComplete.postingsByKey.has(omissionUniqueProof.expectedKeyHex);
            if (allCleanPopulatedSingletons) {
              for (const postingSnap of omissionUniqueProof.sourceComplete.postingsByKey.values()) {
                if (postingSnap.representation !== 'singleton-data' || postingSnap.rids.length !== 1) {
                  allCleanPopulatedSingletons = false;
                  break;
                }
              }
            }
            if (allCleanPopulatedSingletons) {
              return refuse('validation-rejected', 'validation-required-empty', {
                tableId,
                fieldId: alwaysTableMatch.requiredTextFieldId,
              });
            }
          }
        }
      }
    }

    for (const f of targetTable.fields) {
      const v = f.validation;
      if (!v.anyFlag) continue;
      if (v.valueList) return refuse('evidence-refusal', 'unsupported-validation-value-list', { tableId, fieldId: f.id });
      if (v.maxLength) return refuse('evidence-refusal', 'unsupported-validation-max-length', { tableId, fieldId: f.id });
      if (v.strictType !== undefined || v.multipleStrictTypes) {
        return refuse('evidence-refusal', 'unsupported-validation-strict-type', { tableId, fieldId: f.id });
      }
      if (v.existing) return refuse('evidence-refusal', 'unsupported-validation-existing', { tableId, fieldId: f.id });
      if (v.range) return refuse('evidence-refusal', 'unsupported-validation-range', { tableId, fieldId: f.id });
      if (v.hasCalculation) return refuse('evidence-refusal', 'unsupported-validation-calculation', { tableId, fieldId: f.id });
      if (v.messageCalculation) return refuse('evidence-refusal', 'unsupported-validation-message-calculation', { tableId, fieldId: f.id });
      if (v.unknownV1Bit08) return refuse('evidence-refusal', 'unsupported-validation-unknown-option', { tableId, fieldId: f.id });
      if (!v.strict) {
        return refuse('evidence-refusal', 'unsupported-validation-allow-override', {
          tableId,
          fieldId: f.id,
          missingEvidence: 'validation allowOverride=true behavior over OData is not evidenced',
        });
      }
      if (!v.notEmpty && !v.unique) {
        return refuse('evidence-refusal', 'unsupported-validation-option', { tableId, fieldId: f.id });
      }
      if (f.repetitions !== 1 || f.global || !STORED_TYPES.has(f.type)) {
        return refuse('evidence-refusal', 'unsupported-validated-field-shape', { tableId, fieldId: f.id });
      }
      if (v.always) {
        const allowedAlwaysField =
          simpleAlwaysInsertMatch !== undefined &&
          simpleAlwaysInsertMode !== 'none' &&
          (f.id === simpleAlwaysInsertMatch.requiredTextFieldId || f.id === simpleAlwaysInsertMatch.uniqueNumberFieldId);
        if (!allowedAlwaysField) {
          return refuse('evidence-refusal', 'unverified-active-validation-always-timing', {
            tableId,
            fieldId: f.id,
            missingEvidence:
              'validate-always (Always) insert timing is not admitted in the bounded R6-B profile (live-02 observed k0 advance on TimingAlways omission rejection)',
          });
        }
      }
      if (v.notEmpty && v.unique) {
        const uuidCompared = uuidFieldValidations.get(f.id);
        if (uuidCompared !== undefined) {
          validationDecisions.push({
            fieldId: f.id,
            rule: 'uuid-required-unique',
            timing: 'modified-or-insert',
            outcome: 'passed',
            comparedRecords: uuidCompared,
          });
          continue;
        }
        return refuse('evidence-refusal', 'unverified-active-validation-required-unique', {
          tableId,
          fieldId: f.id,
          missingEvidence: 'combined notEmpty+unique on a single field is not evidenced in R6-B',
        });
      }
      if (v.notEmpty) requiredInsertFields.push(f);
      else uniqueInsertFields.push(f);
    }

    for (const f of requiredInsertFields) {
      if (f.type !== 'text') {
        return refuse('evidence-refusal', 'unverified-active-validation-required-non-text', {
          tableId,
          fieldId: f.id,
        });
      }
      const isOmitted = !callerInput.has(f.id);
      const val = isOmitted ? null : (proposedRow.get(f.id) ?? null);
      if (!isOmitted && (val === null || val === '')) {
        return refuse('validation-rejected', 'validation-required-empty', { tableId, fieldId: f.id });
      }
      const isSpacesOnly = !isOmitted && val !== null && ALL_ASCII_SPACES_RE.test(val);
      if (isOmitted || isSpacesOnly) {
        const checked = ensureCheckedSourceBytes();
        if (!checked.ok) return checked.refusal;
        let physKinds: { value: boolean; word: boolean };
        try {
          physKinds = indexKinds(checked.bytes, tableId, f.id);
        } catch (err) {
          return refuse('evidence-refusal', classifyNativePreflightError(err), {
            tableId,
            fieldId: f.id,
          });
        }
        const isCalcDep = affectedCalcs.some((calcEntry) => calcEntry.inputFieldId === f.id || calcEntry.field.id === f.id);
        const isGenerated = generatedFields.some((genEntry) => genEntry.fieldId === f.id);
        const hasSingleSerial = fieldSerialUpdates.length === 1;
        const noSerialBaseEligible =
          fieldSerialUpdates.length === 0 &&
          storedCalcs.length === 0 &&
          affectedCalcs.length === 0 &&
          plannedSerialFields.length === 0 &&
          generatedFields.length === 0;
        const simpleEntryMatch =
          noSerialBaseEligible && !f.validation.always
            ? matchesSimpleTimingTableProfile(targetTable, checked.bytes, false)
            : { ok: false as const };
        const isNoSerialSimpleEntryOmission =
          isOmitted && simpleEntryMatch.ok && simpleEntryMatch.requiredTextFieldId === f.id;
        let isNoSerialSimpleEntryThreeSpaces = false;
        if (!isOmitted && val === '   ' && simpleEntryMatch.ok && simpleEntryMatch.requiredTextFieldId === f.id) {
          const uniqueInputVal = callerInput.get(simpleEntryMatch.uniqueNumberFieldId) ?? null;
          isNoSerialSimpleEntryThreeSpaces =
            isOrdinaryNonBlankTextInput(callerInput, simpleEntryMatch.indexedTextFieldId) &&
            isOrdinaryNonBlankTextInput(callerInput, simpleEntryMatch.unindexedTextFieldId) &&
            uniqueInputVal !== null &&
            CANONICAL_INTEGER_RE.test(uniqueInputVal);
        }
        const isNoSerialSimpleAlwaysThreeSpaces =
          !isOmitted &&
          val === '   ' &&
          f.validation.always &&
          simpleAlwaysInsertMode === 'three-spaces' &&
          simpleAlwaysInsertMatch !== undefined &&
          simpleAlwaysInsertMatch.requiredTextFieldId === f.id;
        const canAdmitRequiredTextException =
          operation.kind === 'insert' &&
          principal.channel === 'odata' &&
          ((hasSingleSerial && !f.validation.always) ||
            isNoSerialSimpleEntryOmission ||
            isNoSerialSimpleEntryThreeSpaces ||
            isNoSerialSimpleAlwaysThreeSpaces) &&
          plannedUuidFields.length === 0 &&
          uuidFieldValidations.size === 0 &&
          admittedRequiredTextExceptions.length === 0 &&
          !isGenerated &&
          (!isOmitted || !proposedRow.has(f.id)) &&
          f.kind === 'normal' &&
          !f.global &&
          f.repetitions === 1 &&
          f.id < 128 &&
          f.validation.strict &&
          f.validation.notEmpty &&
          !f.validation.unique &&
          !hasAnyAutoEnterOnField(f) &&
          !isCalcDep &&
          f.index.value &&
          f.index.word &&
          physKinds.value &&
          physKinds.word;
        if (!canAdmitRequiredTextException) {
          if (isOmitted) {
            return refuse('evidence-refusal', 'unverified-omitted-required-field', {
              tableId,
              fieldId: f.id,
              missingEvidence: 'omitted required field on insert is refused without claiming native OData rejection',
            });
          }
          return refuse('evidence-refusal', 'unverified-whitespace-required-field', {
            tableId,
            fieldId: f.id,
            missingEvidence: 'whitespace-only required field on insert is refused without claiming native OData rejection',
          });
        }
        let expectedValueKeyHex: string;
        if (isOmitted) {
          expectedValueKeyHex = EMPTY_KEY.toString('hex');
        } else {
          try {
            expectedValueKeyHex = valueIndexKey('text', val!).toString('hex');
          } catch (err) {
            return refuse('evidence-refusal', classifyNativePreflightError(err), {
              tableId,
              fieldId: f.id,
            });
          }
        }
        const reconcileSourceCounts = !hasSingleSerial;
        if (reconcileSourceCounts) {
          const sourceIdxCheck = inspectExactTextValueWordIndex(checked.bytes, tableId, f.id);
          if (!sourceIdxCheck.ok) {
            return refuse('evidence-refusal', 'index-state-mismatch', {
              tableId,
              fieldId: f.id,
            });
          }
        }
        if (isNoSerialSimpleEntryThreeSpaces && simpleEntryMatch.ok) {
          noSerialTimingTextRoles = {
            requiredTextFieldId: simpleEntryMatch.requiredTextFieldId,
            indexedTextFieldId: simpleEntryMatch.indexedTextFieldId,
          };
        } else if (isNoSerialSimpleAlwaysThreeSpaces && simpleAlwaysInsertMatch !== undefined) {
          noSerialTimingTextRoles = {
            requiredTextFieldId: simpleAlwaysInsertMatch.requiredTextFieldId,
            indexedTextFieldId: simpleAlwaysInsertMatch.indexedTextFieldId,
          };
        }
        admittedRequiredTextExceptions.push({
          fieldId: f.id,
          mode: isOmitted ? 'omitted' : 'spaces',
          expectedValueKeyHex,
          expectedStoredText: isOmitted ? null : val!,
          reconcileSourceCounts,
        });
        validationDecisions.push({
          fieldId: f.id,
          rule: isOmitted
            ? 'notEmpty-odata-entry-omitted'
            : f.validation.always
              ? 'notEmpty-odata-always-spaces'
              : 'notEmpty-odata-entry-spaces',
          timing: f.validation.always ? 'always' : 'modified-or-insert',
          outcome: isOmitted ? 'omission-admitted' : 'spaces-admitted',
        });
        continue;
      }
      if (val!.trim() === '') {
        return refuse('evidence-refusal', 'unverified-whitespace-required-field', {
          tableId,
          fieldId: f.id,
          missingEvidence: 'whitespace-only required field on insert is refused without claiming native OData rejection',
        });
      }
      if (!isPrintableAscii(val!)) {
        return refuse('evidence-refusal', 'unsupported-required-text-charset', { tableId, fieldId: f.id });
      }
      validationDecisions.push({
        fieldId: f.id,
        rule: 'notEmpty',
        timing: f.validation.always ? 'always' : 'modified-or-insert',
        outcome: 'passed',
      });
    }

    for (const f of uniqueInsertFields) {
      if (f.type !== 'number') {
        return refuse('evidence-refusal', 'unverified-active-validation-unique', {
          tableId,
          fieldId: f.id,
          missingEvidence: 'bounded R6-B insert profile admits exact numeric unique fields only',
        });
      }
      const isGenerated = generatedFields.some((g) => g.fieldId === f.id);
      if (!callerInput.has(f.id) && !isGenerated) {
        return refuse('evidence-refusal', 'unverified-omitted-unique-number', { tableId, fieldId: f.id });
      }
      const val = proposedRow.get(f.id) ?? null;
      if (val === null || val === '') {
        return refuse('evidence-refusal', 'unverified-empty-unique-number', { tableId, fieldId: f.id });
      }
      const candCanon = canonicalDecimal(val);
      if (candCanon === undefined) {
        return refuse('validation-rejected', 'validation-invalid-number', { tableId, fieldId: f.id });
      }
      let comparedRecords = 0;
      const matchedRids: number[] = [];
      const seenRids = new Set<number>();
      for (const existing of snapshot.rawRecordsWithMeta(tableId, cancel)) {
        if (typeof existing.id !== 'number' || !Number.isSafeInteger(existing.id) || existing.id <= 0) {
          return refuse('evidence-refusal', 'invalid-record-id', { tableId, fieldId: f.id });
        }
        if (seenRids.has(existing.id)) {
          return refuse('evidence-refusal', 'duplicate-record-id', {
            tableId,
            fieldId: f.id,
            recordId: existing.id,
          });
        }
        seenRids.add(existing.id);
        comparedRecords++;
        const reps = existing.values.get(f.id);
        if (reps && reps.length > 1) {
          return refuse('evidence-refusal', 'unverified-existing-repeating-in-unique-field', {
            tableId,
            fieldId: f.id,
            recordId: existing.id,
          });
        }
        const rawExisting = reps?.[0];
        if (rawExisting === undefined || rawExisting === '') continue;
        const existingCanon = canonicalDecimal(rawExisting);
        if (existingCanon === undefined) {
          return refuse('evidence-refusal', 'unverified-existing-non-numeric-in-unique-field', {
            tableId,
            fieldId: f.id,
            recordId: existing.id,
          });
        }
        if (existingCanon === candCanon) {
          matchedRids.push(existing.id);
        }
      }
      matchedRids.sort((a, b) => a - b);
      if (matchedRids.length > 0) {
        const checked = ensureCheckedSourceBytes();
        if (!checked.ok) return checked.refusal;
        if (f.validation.always) {
          if (
            simpleAlwaysInsertMode === 'duplicate-check' &&
            simpleAlwaysInsertMatch !== undefined &&
            simpleAlwaysInsertMatch.uniqueNumberFieldId === f.id &&
            admittedRequiredTextExceptions.length === 0
          ) {
            const alwaysDupProof = verifyUniqueNumberRowsAndIndexForInsert(
              snapshot,
              checked.bytes,
              tableId,
              f.id,
              candCanon,
              cancel,
            );
            if (!alwaysDupProof.ok) {
              return refuse('evidence-refusal', alwaysDupProof.code, {
                tableId,
                fieldId: f.id,
                ...(alwaysDupProof.recordId !== undefined ? { recordId: alwaysDupProof.recordId } : {}),
              });
            }
            const provenPosting = alwaysDupProof.sourceComplete.postingsByKey.get(alwaysDupProof.expectedKeyHex);
            if (
              alwaysDupProof.matchedRids.length === 0 ||
              !sameSortedRids(alwaysDupProof.matchedRids, matchedRids) ||
              !provenPosting ||
              !sameSortedRids(provenPosting.rids, matchedRids)
            ) {
              return refuse('evidence-refusal', 'index-state-mismatch', {
                tableId,
                fieldId: f.id,
              });
            }
            return refuse('validation-rejected', 'validation-unique-duplicate', {
              tableId,
              fieldId: f.id,
            });
          }
          return refuse('evidence-refusal', 'unverified-active-validation-always-timing', {
            tableId,
            fieldId: f.id,
            missingEvidence:
              'validate-always (Always) insert timing is not admitted in the bounded R6-B profile (live-02 observed k0 advance on TimingAlways omission rejection)',
          });
        }
        let physKinds: { value: boolean; word: boolean };
        try {
          physKinds = indexKinds(checked.bytes, tableId, f.id);
        } catch (err) {
          return refuse('evidence-refusal', classifyNativePreflightError(err), {
            tableId,
            fieldId: f.id,
          });
        }
        const commonDuplicateEligible =
          operation.kind === 'insert' &&
          principal.channel === 'odata' &&
          callerInput.has(f.id) &&
          !isGenerated &&
          f.kind === 'normal' &&
          !f.global &&
          f.repetitions === 1 &&
          f.id < 128 &&
          f.index.value &&
          !f.index.word &&
          physKinds.value &&
          !physKinds.word &&
          f.validation.strict &&
          f.validation.unique &&
          !f.validation.notEmpty &&
          !f.validation.always &&
          plannedUuidFields.length === 0 &&
          uuidFieldValidations.size === 0 &&
          admittedRequiredTextExceptions.length === 0 &&
          ORDINARY_DECIMAL_INTEGER_RE.test(val) &&
          CANONICAL_INTEGER_RE.test(candCanon);
        const canAdmitSerialDuplicate = commonDuplicateEligible && fieldSerialUpdates.length === 1;
        let canAdmitNoSerialEntryDuplicate = false;
        let simpleEntryDupMatch: SimpleTimingTableMatch | undefined;
        if (
          commonDuplicateEligible &&
          fieldSerialUpdates.length === 0 &&
          plannedSerialFields.length === 0 &&
          storedCalcs.length === 0 &&
          affectedCalcs.length === 0 &&
          generatedFields.length === 0 &&
          matchedRids.length === 1
        ) {
          const matchedEntryDup = matchesSimpleTimingTableProfile(targetTable, checked.bytes, false);
          if (
            matchedEntryDup.ok &&
            matchedEntryDup.uniqueNumberFieldId === f.id &&
            isOrdinaryNonBlankTextInput(callerInput, matchedEntryDup.requiredTextFieldId) &&
            isOrdinaryNonBlankTextInput(callerInput, matchedEntryDup.indexedTextFieldId) &&
            isOrdinaryNonBlankTextInput(callerInput, matchedEntryDup.unindexedTextFieldId)
          ) {
            canAdmitNoSerialEntryDuplicate = true;
            simpleEntryDupMatch = matchedEntryDup;
          }
        }
        if (!canAdmitSerialDuplicate && !canAdmitNoSerialEntryDuplicate) {
          return refuse('evidence-refusal', 'unverified-duplicate-unique-number', {
            tableId,
            fieldId: f.id,
            missingEvidence:
              'duplicate or numerically equivalent unique-number insert is refused as an evidence refusal without claiming native OData rejection',
          });
        }
        let expectedKeyHex: string;
        let priorEntries: number;
        let priorDistinctKeys: number;
        if (canAdmitNoSerialEntryDuplicate) {
          const entryDupProof = verifyUniqueNumberRowsAndIndexForInsert(
            snapshot,
            checked.bytes,
            tableId,
            f.id,
            candCanon,
            cancel,
          );
          if (!entryDupProof.ok) {
            return refuse('evidence-refusal', entryDupProof.code, {
              tableId,
              fieldId: f.id,
              ...(entryDupProof.recordId !== undefined ? { recordId: entryDupProof.recordId } : {}),
            });
          }
          const destPosting = entryDupProof.sourceComplete.postingsByKey.get(entryDupProof.expectedKeyHex);
          if (
            !sameSortedRids(entryDupProof.matchedRids, matchedRids) ||
            !destPosting ||
            destPosting.representation !== 'singleton-data' ||
            !sameSortedRids(destPosting.rids, matchedRids)
          ) {
            return refuse('evidence-refusal', 'index-state-mismatch', {
              tableId,
              fieldId: f.id,
            });
          }
          expectedKeyHex = entryDupProof.expectedKeyHex;
          priorEntries = entryDupProof.sourceComplete.entries;
          priorDistinctKeys = entryDupProof.sourceComplete.distinctKeys;
          if (simpleEntryDupMatch !== undefined) {
            noSerialTimingTextRoles = {
              requiredTextFieldId: simpleEntryDupMatch.requiredTextFieldId,
              indexedTextFieldId: simpleEntryDupMatch.indexedTextFieldId,
            };
          }
        } else {
          try {
            expectedKeyHex = valueIndexKey('number', candCanon).toString('hex');
          } catch (err) {
            return refuse('evidence-refusal', classifyNativePreflightError(err), {
              tableId,
              fieldId: f.id,
            });
          }
          const idxCheck = inspectExactNumberValueIndex(checked.bytes, tableId, f.id, expectedKeyHex, matchedRids);
          if (!idxCheck.ok) {
            return refuse('evidence-refusal', 'index-state-mismatch', {
              tableId,
              fieldId: f.id,
            });
          }
          priorEntries = idxCheck.entries;
          priorDistinctKeys = idxCheck.distinctKeys;
        }
        proposedRow.set(f.id, candCanon);
        const cfIdx = callerFields.findIndex((cf) => cf.fieldId === f.id);
        if (cfIdx < 0) {
          return refuse('evidence-refusal', 'unverified-duplicate-unique-number', {
            tableId,
            fieldId: f.id,
            missingEvidence:
              'duplicate or numerically equivalent unique-number insert is refused as an evidence refusal without claiming native OData rejection',
          });
        }
        callerFields[cfIdx] = {
          fieldId: f.id,
          before: callerFields[cfIdx].before,
          after: candCanon,
        };
        admittedDuplicatePostings.push({
          fieldId: f.id,
          keyHex: expectedKeyHex,
          priorRids: [...matchedRids],
          priorEntries,
          priorDistinctKeys,
        });
        readDependencies.push({ kind: 'table-uniqueness-scan', tableId, fieldId: f.id });
        validationDecisions.push({
          fieldId: f.id,
          rule: 'unique-number-odata-entry-duplicate',
          timing: 'modified-or-insert',
          outcome: 'duplicate-admitted',
          comparedRecords,
          matchedRecords: matchedRids.length,
        });
        continue;
      }
      if (f.validation.always && simpleAlwaysInsertMode !== 'three-spaces') {
        return refuse('evidence-refusal', 'unverified-active-validation-always-timing', {
          tableId,
          fieldId: f.id,
          missingEvidence:
            'validate-always (Always) insert timing is not admitted in the bounded R6-B profile (live-02 observed k0 advance on TimingAlways omission rejection)',
        });
      }
      if (
        admittedRequiredTextExceptions.length === 1 &&
        admittedRequiredTextExceptions[0].reconcileSourceCounts &&
        admittedRequiredTextExceptions[0].mode === 'spaces'
      ) {
        const checkedDistinct = ensureCheckedSourceBytes();
        if (!checkedDistinct.ok) return checkedDistinct.refusal;
        const distinctProof = verifyUniqueNumberRowsAndIndexForInsert(
          snapshot,
          checkedDistinct.bytes,
          tableId,
          f.id,
          candCanon,
          cancel,
        );
        if (!distinctProof.ok) {
          return refuse('evidence-refusal', distinctProof.code, {
            tableId,
            fieldId: f.id,
            ...(distinctProof.recordId !== undefined ? { recordId: distinctProof.recordId } : {}),
          });
        }
        if (distinctProof.matchedRids.length !== 0) {
          return refuse('evidence-refusal', 'index-state-mismatch', {
            tableId,
            fieldId: f.id,
          });
        }
      }
      readDependencies.push({ kind: 'table-uniqueness-scan', tableId, fieldId: f.id });
      validationDecisions.push({
        fieldId: f.id,
        rule: 'unique-number',
        timing: f.validation.always ? 'always' : 'modified-or-insert',
        outcome: 'passed',
        comparedRecords,
      });
    }
  }

  // 6b. Bounded R6-B complete valid payload check on inserts that exercise R6-B serial/calc/validation semantics.
  const usesUuidInsert = operation.kind === 'insert' && uuidFieldValidations.size > 0;
  const usesR6BInsert =
    operation.kind === 'insert' &&
    (fieldSerialUpdates.length > 0 || usesUuidInsert || affectedCalcs.length > 0 || validationDecisions.length > 0);
  if (usesUuidInsert) {
    const checked = ensureCheckedSourceBytes();
    if (!checked.ok) return checked.refusal;
    for (const f of targetTable.fields) {
      if (f.kind !== 'normal' || f.global) continue;
      if (uuidFieldValidations.has(f.id)) continue;
      if (!STORED_TYPES.has(f.type)) {
        return refuse('evidence-refusal', 'unsupported-r6b-insert-field-type', { tableId, fieldId: f.id });
      }
      if (!callerInput.has(f.id)) {
        const ae = f.autoEnter;
        if (
          ae.hasValue ||
          ae.valueUnknown ||
          ae.hasSerial ||
          ae.serialNextPresent ||
          ae.serialNextLongOrSegment ||
          ae.hasData ||
          ae.dataRawPresent ||
          ae.hasCalculation ||
          f.hasRawChild5 ||
          ae.hasLookupBit ||
          ae.lookupActive ||
          ae.lookupUndecodable ||
          ae.hasUnknownBit40 ||
          ae.replaceExisting
        ) {
          return refuse('evidence-refusal', 'unverified-omitted-autoenter-field', { tableId, fieldId: f.id });
        }
        if (f.validation.anyFlag) {
          return refuse('evidence-refusal', 'unverified-omitted-validated-field', { tableId, fieldId: f.id });
        }
        if (f.repetitions !== 1) {
          const physKinds = indexKinds(checked.bytes, tableId, f.id);
          if (f.index.value || f.index.word || physKinds.value || physKinds.word) {
            return refuse('evidence-refusal', 'repeating-field-not-supported', { tableId, fieldId: f.id });
          }
        }
        continue;
      }
      if (callerInput.get(f.id) === null) {
        return refuse('evidence-refusal', 'unverified-incomplete-insert-payload', {
          tableId,
          fieldId: f.id,
          missingEvidence: 'explicit null or empty value on UUID insert is not admitted',
        });
      }
      const val = callerInput.get(f.id)!;
      if (f.type === 'text') {
        if (!isPrintableAscii(val)) {
          return refuse('evidence-refusal', 'unsupported-r6b-insert-text-charset', { tableId, fieldId: f.id });
        }
        if (val.trim() === '') {
          return refuse('evidence-refusal', 'unverified-r6b-insert-whitespace-text', { tableId, fieldId: f.id });
        }
      }
    }
  } else if (usesR6BInsert) {
    const serialFieldIdSet = new Set(fieldSerialUpdates.map((s) => s.fieldId));
    const requiredTextExByField = new Map(admittedRequiredTextExceptions.map((e) => [e.fieldId, e]));
    for (const f of targetTable.fields) {
      if (f.kind !== 'normal' || f.global) continue;
      if (serialFieldIdSet.has(f.id)) continue;
      if (f.type !== 'text' && f.type !== 'number') {
        return refuse('evidence-refusal', 'unsupported-r6b-insert-field-type', { tableId, fieldId: f.id });
      }
      const reqEx = requiredTextExByField.get(f.id);
      if (!callerInput.has(f.id)) {
        if (reqEx?.mode === 'omitted') continue;
        return refuse('evidence-refusal', 'unverified-incomplete-insert-payload', {
          tableId,
          fieldId: f.id,
          missingEvidence:
            'bounded R6-B insert profile admits complete valid payloads with all non-generated fields supplied and non-empty',
        });
      }
      if (callerInput.get(f.id) === null) {
        return refuse('evidence-refusal', 'unverified-incomplete-insert-payload', {
          tableId,
          fieldId: f.id,
          missingEvidence:
            'bounded R6-B insert profile admits complete valid payloads with all non-generated fields supplied and non-empty',
        });
      }
      const val = callerInput.get(f.id)!;
      if (f.type === 'text') {
        if (!isPrintableAscii(val)) {
          return refuse('evidence-refusal', 'unsupported-r6b-insert-text-charset', { tableId, fieldId: f.id });
        }
        if (val.trim() === '') {
          if (reqEx?.mode === 'spaces' && reqEx.expectedStoredText === val) continue;
          return refuse('evidence-refusal', 'unverified-r6b-insert-whitespace-text', { tableId, fieldId: f.id });
        }
      }
    }
  }

  // 7. Preflight encoding, index language, index shapes, and record/serial/master-list shapes for ALL effects.
  const checkedForPreflight = ensureCheckedSourceBytes();
  if (!checkedForPreflight.ok) return checkedForPreflight.refusal;
  const sourceBytes = checkedForPreflight.bytes;
  const actualSourceSha256 = checkedForPreflight.sha256;

  // Check index languages for every indexed field affected by this operation.
  for (const f of targetTable.fields) {
    const touchesIndex = operation.kind === 'insert' || writtenFieldIds.has(f.id);
    if (!touchesIndex) continue;
    if ((f.index.value || f.index.word) && f.index.languageId !== 0 && f.index.languageId !== 21) {
      return refuse('evidence-refusal', `unsupported-index-language:${f.index.languageId}`, {
        tableId,
        fieldId: f.id,
      });
    }
  }

  const writeMap = new Map<number, string | null>();
  for (const w of callerFields) writeMap.set(w.fieldId, w.after);
  for (const g of generatedFields) writeMap.set(g.fieldId, g.after);

  const generatedFieldIdSet = new Set(generatedFields.map((g) => g.fieldId));
  const calculatedFieldIdSet = new Set(
    generatedFields.filter((g) => g.source === 'stored-calculation').map((g) => g.fieldId),
  );
  const sortedFieldWrites: PlannedFieldWrite[] = [...writeMap.keys()]
    .sort((a, b) => a - b)
    .map((fid) => {
      const prev = existingRow?.values.get(fid)?.[0];
      return {
        fieldId: fid,
        before: prev === undefined || prev === '' ? null : prev,
        after: writeMap.get(fid)!,
      };
    });

  let recordId: number;
  let expectedRecordModId: number | null;
  let nextRecordModId: number | null;
  let recordModCount: PreparedWrite['nativeEffects']['recordModCount'];
  let tableSerial: PreparedWrite['nativeEffects']['tableSerial'];
  let rawKeyChanges: KeyChange[];

  try {
    if (operation.kind === 'update') {
      const setRecord: Record<string, string | null> = {};
      for (const [fid, val] of writeMap) setRecord[String(fid)] = val;
      const pre = preflightUpdateCore(
        sourceBytes,
        { tableId, recordId: operation.recordId, set: setRecord },
        {
          allowSplit,
          allowedCalculatedFieldIds: calculatedFieldIdSet,
          requireDeclaredIndexes: true,
          refuseRepeatingFields: true,
        },
      );
      recordId = operation.recordId;
      expectedRecordModId = existingRow!.modId!;
      nextRecordModId = pre.modCountAfter;
      recordModCount = { before: pre.modCountBefore, after: pre.modCountAfter, rule: pre.modCountRule };
      tableSerial = { before: null, after: null };
      rawKeyChanges = pre.keyChanges;
    } else {
      const insertValues: Record<string, string> = {};
      for (const [fid, val] of writeMap) {
        if (val !== null && val !== '') insertValues[String(fid)] = val;
      }
      const pre = preflightInsertCore(
        sourceBytes,
        { tableId, values: insertValues },
        {
          allowSplit,
          allowedCalculatedFieldIds: calculatedFieldIdSet,
          requireDeclaredIndexes: true,
          fieldSerialUpdates: fieldSerialUpdates.map((s) => ({
            fieldId: s.fieldId,
            oldBytes: Buffer.from(s.oldBytesHex, 'hex'),
            newBytes: Buffer.from(s.newBytesHex, 'hex'),
          })),
        },
      );
      recordId = pre.nextRecordId;
      expectedRecordModId = null;
      nextRecordModId = null;
      recordModCount = { before: null, after: null, rule: 'none-on-insert' };
      tableSerial = { before: pre.tableSerialBefore, after: pre.tableSerialAfter };
      rawKeyChanges = pre.keyChanges;
    }
  } catch (err) {
    return refuse('evidence-refusal', classifyNativePreflightError(err), {
      tableId,
      ...(operation.kind === 'update' ? { recordId: operation.recordId } : {}),
    });
  }

  const plannedIndexChanges: PlannedIndexChange[] = rawKeyChanges.map((c) => ({
    fieldId: c.fieldId,
    kind: c.kind,
    oldKeyHex: c.oldKey ? c.oldKey.toString('hex') : null,
    newKeyHex: c.newKey ? c.newKey.toString('hex') : null,
  }));

  for (const dup of admittedDuplicatePostings) {
    if (!Number.isSafeInteger(recordId) || recordId <= 0 || dup.priorRids.includes(recordId)) {
      return refuse('evidence-refusal', 'index-state-mismatch', { tableId, fieldId: dup.fieldId });
    }
    const matchingChanges = plannedIndexChanges.filter((c) => c.fieldId === dup.fieldId);
    if (
      matchingChanges.length !== 1 ||
      matchingChanges[0].kind !== 0 ||
      matchingChanges[0].oldKeyHex !== null ||
      matchingChanges[0].newKeyHex !== dup.keyHex
    ) {
      return refuse('evidence-refusal', 'index-state-mismatch', { tableId, fieldId: dup.fieldId });
    }
  }

  for (const reqEx of admittedRequiredTextExceptions) {
    if (reqEx.mode === 'omitted') {
      if (callerInput.has(reqEx.fieldId) || writeMap.has(reqEx.fieldId)) {
        return refuse('evidence-refusal', 'required-exception-write-mismatch', { tableId, fieldId: reqEx.fieldId });
      }
    } else {
      if (reqEx.expectedStoredText === null || writeMap.get(reqEx.fieldId) !== reqEx.expectedStoredText) {
        return refuse('evidence-refusal', 'required-exception-write-mismatch', { tableId, fieldId: reqEx.fieldId });
      }
    }
    const matchingChanges = plannedIndexChanges.filter((c) => c.fieldId === reqEx.fieldId);
    if (
      matchingChanges.length !== 1 ||
      matchingChanges[0].kind !== 0 ||
      matchingChanges[0].oldKeyHex !== null ||
      matchingChanges[0].newKeyHex !== reqEx.expectedValueKeyHex
    ) {
      return refuse('evidence-refusal', 'index-state-mismatch', { tableId, fieldId: reqEx.fieldId });
    }
    if (reqEx.reconcileSourceCounts) {
      const sourceIdxCheck = inspectExactTextValueWordIndex(sourceBytes, tableId, reqEx.fieldId);
      if (!sourceIdxCheck.ok) {
        return refuse('evidence-refusal', 'index-state-mismatch', { tableId, fieldId: reqEx.fieldId });
      }
      for (const postingRids of sourceIdxCheck.valuePostings.values()) {
        if (postingRids.includes(recordId)) {
          return refuse('evidence-refusal', 'index-state-mismatch', { tableId, fieldId: reqEx.fieldId });
        }
      }
      for (const postingRids of sourceIdxCheck.wordPostings.values()) {
        if (postingRids.includes(recordId)) {
          return refuse('evidence-refusal', 'index-state-mismatch', { tableId, fieldId: reqEx.fieldId });
        }
      }
    }
  }

  if (operation.kind === 'insert' && noSerialTimingTextRoles !== undefined) {
    const roleSpecs: readonly { readonly fieldId: number; readonly expectWordIndex: boolean }[] = [
      { fieldId: noSerialTimingTextRoles.indexedTextFieldId, expectWordIndex: false },
      { fieldId: noSerialTimingTextRoles.requiredTextFieldId, expectWordIndex: true },
    ];
    for (const roleSpec of roleSpecs) {
      const plannedText = writeMap.get(roleSpec.fieldId);
      if (typeof plannedText !== 'string' || plannedText.length === 0) {
        return refuse('evidence-refusal', 'index-state-mismatch', {
          tableId,
          fieldId: roleSpec.fieldId,
        });
      }
      let expectedValueKeyHex: string;
      let expectedWordKeyHexes: string[];
      try {
        expectedValueKeyHex = valueIndexKey('text', plannedText).toString('hex');
        expectedWordKeyHexes = roleSpec.expectWordIndex
          ? wordKeys(plannedText)
              .map((wordBuf) => wordBuf.toString('hex'))
              .sort()
          : [];
      } catch (err) {
        return refuse('evidence-refusal', classifyNativePreflightError(err), {
          tableId,
          fieldId: roleSpec.fieldId,
        });
      }
      const fieldPlannedChanges = plannedIndexChanges.filter((change) => change.fieldId === roleSpec.fieldId);
      const plannedValChanges = fieldPlannedChanges.filter((change) => change.kind === 0);
      const plannedWordChanges = fieldPlannedChanges.filter((change) => change.kind === 1);
      if (
        plannedValChanges.length !== 1 ||
        plannedValChanges[0].oldKeyHex !== null ||
        plannedValChanges[0].newKeyHex !== expectedValueKeyHex ||
        plannedWordChanges.length !== expectedWordKeyHexes.length ||
        plannedWordChanges.some((change) => change.oldKeyHex !== null || change.newKeyHex === null) ||
        JSON.stringify(plannedWordChanges.map((change) => change.newKeyHex!).sort()) !== JSON.stringify(expectedWordKeyHexes)
      ) {
        return refuse('evidence-refusal', 'index-state-mismatch', {
          tableId,
          fieldId: roleSpec.fieldId,
        });
      }
      if (roleSpec.expectWordIndex) {
        const srcTextCheck = inspectExactTextValueWordIndex(sourceBytes, tableId, roleSpec.fieldId);
        if (!srcTextCheck.ok) {
          return refuse('evidence-refusal', 'index-state-mismatch', {
            tableId,
            fieldId: roleSpec.fieldId,
          });
        }
        for (const postingRids of srcTextCheck.valuePostings.values()) {
          if (postingRids.includes(recordId)) {
            return refuse('evidence-refusal', 'index-state-mismatch', {
              tableId,
              fieldId: roleSpec.fieldId,
            });
          }
        }
        for (const postingRids of srcTextCheck.wordPostings.values()) {
          if (postingRids.includes(recordId)) {
            return refuse('evidence-refusal', 'index-state-mismatch', {
              tableId,
              fieldId: roleSpec.fieldId,
            });
          }
        }
      } else {
        const srcValCheck = inspectCompleteNumberValueIndex(sourceBytes, tableId, roleSpec.fieldId);
        if (!srcValCheck.ok) {
          return refuse('evidence-refusal', 'index-state-mismatch', {
            tableId,
            fieldId: roleSpec.fieldId,
          });
        }
        for (const postingSnap of srcValCheck.postingsByKey.values()) {
          if (postingSnap.rids.includes(recordId)) {
            return refuse('evidence-refusal', 'index-state-mismatch', {
              tableId,
              fieldId: roleSpec.fieldId,
            });
          }
        }
      }
      const srcSem = semanticIndex(sourceBytes, tableId, roleSpec.fieldId);
      for (const [postingKey, postingRids] of srcSem) {
        if (!postingKey.startsWith('0.') && !postingKey.startsWith('1.')) continue;
        if (postingRids.includes(recordId)) {
          return refuse('evidence-refusal', 'index-state-mismatch', {
            tableId,
            fieldId: roleSpec.fieldId,
          });
        }
      }
      admittedFreshTextMemberships.push({
        fieldId: roleSpec.fieldId,
        expectWordIndex: roleSpec.expectWordIndex,
        expectedValueKeyHex,
        expectedWordKeyHexes,
      });
    }
  }

  for (const unchangedMissing of admittedUnchangedMissingRequiredTexts) {
    if (callerInput.has(unchangedMissing.fieldId) || writeMap.has(unchangedMissing.fieldId)) {
      return refuse('evidence-refusal', 'unchanged-missing-required-write-mismatch', {
        tableId,
        fieldId: unchangedMissing.fieldId,
      });
    }
    if (plannedIndexChanges.length !== 0) {
      return refuse('evidence-refusal', 'index-state-mismatch', {
        tableId,
        fieldId: unchangedMissing.fieldId,
      });
    }
  }

  for (const uniqueUpd of admittedUniqueNumberUpdates) {
    if (
      nextRecordModId !== uniqueUpd.expectedRecordModAfter ||
      writeMap.size !== 1 ||
      !writeMap.has(uniqueUpd.fieldId) ||
      writeMap.get(uniqueUpd.fieldId) !== uniqueUpd.newStoredText
    ) {
      return refuse('evidence-refusal', 'unique-update-write-mismatch', {
        tableId,
        fieldId: uniqueUpd.fieldId,
        recordId,
      });
    }
    if (uniqueUpd.transition === 'self-equivalent') {
      if (plannedIndexChanges.length !== 0) {
        return refuse('evidence-refusal', 'index-state-mismatch', {
          tableId,
          fieldId: uniqueUpd.fieldId,
          recordId,
        });
      }
    } else {
      if (
        plannedIndexChanges.length !== 1 ||
        plannedIndexChanges[0].fieldId !== uniqueUpd.fieldId ||
        plannedIndexChanges[0].kind !== 0 ||
        plannedIndexChanges[0].oldKeyHex !== uniqueUpd.oldKeyHex ||
        plannedIndexChanges[0].newKeyHex !== uniqueUpd.newKeyHex
      ) {
        return refuse('evidence-refusal', 'index-state-mismatch', {
          tableId,
          fieldId: uniqueUpd.fieldId,
          recordId,
        });
      }
    }
  }

  for (const alwaysUpd of admittedAlwaysUpdates) {
    const expectedModRule = alwaysUpd.expectedModBeforeHex === null ? 'inserted-0101' : 'incremented';
    const expectedModBeforeReport = alwaysUpd.expectedModBeforeHex === null ? null : alwaysUpd.expectedRecordModBefore;
    if (
      operation.kind !== 'update' ||
      nextRecordModId !== alwaysUpd.expectedRecordModAfter ||
      recordModCount.before !== expectedModBeforeReport ||
      recordModCount.after !== alwaysUpd.expectedRecordModAfter ||
      recordModCount.rule !== expectedModRule ||
      writeMap.size !== 1 ||
      !writeMap.has(alwaysUpd.editedFieldId) ||
      writeMap.get(alwaysUpd.editedFieldId) !== alwaysUpd.editedNewStoredText
    ) {
      return refuse('evidence-refusal', 'index-state-mismatch', {
        tableId,
        fieldId: alwaysUpd.editedFieldId,
        recordId,
      });
    }
    if (alwaysUpd.kind === 'required-three-spaces') {
      const reqTrans = alwaysUpd.requiredTransition;
      const valChs = plannedIndexChanges.filter((change) => change.kind === 0);
      const wordChs = plannedIndexChanges.filter((change) => change.kind === 1);
      const wantWordKeys = reqTrans
        ? [reqTrans.removedWordKeyHex, reqTrans.shrunkWordKeyHex].sort()
        : [];
      if (
        !reqTrans ||
        plannedIndexChanges.length !== 3 ||
        plannedIndexChanges.some((change) => change.fieldId !== alwaysUpd.requiredTextFieldId) ||
        valChs.length !== 1 ||
        valChs[0].oldKeyHex !== reqTrans.oldValKeyHex ||
        valChs[0].newKeyHex !== reqTrans.newValKeyHex ||
        wordChs.length !== 2 ||
        wordChs.some((change) => change.oldKeyHex === null || change.newKeyHex !== null) ||
        JSON.stringify(wordChs.map((change) => change.oldKeyHex!).sort()) !== JSON.stringify(wantWordKeys)
      ) {
        return refuse('evidence-refusal', 'index-state-mismatch', {
          tableId,
          fieldId: alwaysUpd.requiredTextFieldId,
          recordId,
        });
      }
    } else if (plannedIndexChanges.length !== 0) {
      return refuse('evidence-refusal', 'index-state-mismatch', {
        tableId,
        fieldId: alwaysUpd.editedFieldId,
        recordId,
      });
    }
  }

  for (const entryReqUpd of admittedEntryRequiredSpacesUpdates) {
    const expectedModRule = entryReqUpd.expectedModBeforeHex === null ? 'inserted-0101' : 'incremented';
    const expectedModBeforeReport = entryReqUpd.expectedModBeforeHex === null ? null : entryReqUpd.expectedRecordModBefore;
    const valChs = plannedIndexChanges.filter((change) => change.kind === 0);
    const wordChs = plannedIndexChanges.filter((change) => change.kind === 1);
    const wantWordKeys = [entryReqUpd.removedWordKeyHex, entryReqUpd.shrunkWordKeyHex].sort();
    if (
      operation.kind !== 'update' ||
      fieldSerialUpdates.length !== 0 ||
      nextRecordModId !== entryReqUpd.expectedRecordModAfter ||
      recordModCount.before !== expectedModBeforeReport ||
      recordModCount.after !== entryReqUpd.expectedRecordModAfter ||
      recordModCount.rule !== expectedModRule ||
      writeMap.size !== 1 ||
      !writeMap.has(entryReqUpd.fieldId) ||
      writeMap.get(entryReqUpd.fieldId) !== entryReqUpd.newStoredText ||
      plannedIndexChanges.length !== 3 ||
      plannedIndexChanges.some((change) => change.fieldId !== entryReqUpd.fieldId) ||
      valChs.length !== 1 ||
      valChs[0].oldKeyHex !== entryReqUpd.oldValKeyHex ||
      valChs[0].newKeyHex !== entryReqUpd.newValKeyHex ||
      wordChs.length !== 2 ||
      wordChs.some((change) => change.oldKeyHex === null || change.newKeyHex !== null) ||
      JSON.stringify(wordChs.map((change) => change.oldKeyHex!).sort()) !== JSON.stringify(wantWordKeys)
    ) {
      return refuse('evidence-refusal', 'index-state-mismatch', {
        tableId,
        fieldId: entryReqUpd.fieldId,
        recordId,
      });
    }
  }

  // 8. Build immutable, internally registered PreparedWrite.
  const profileId: WriteProfileId = usesR6BInsert ? R6_B_PROFILE_ID : R6_A_PROFILE_ID;
  const planId = `${profileId === R6_B_PROFILE_ID ? 'r6b' : 'r6a'}_${randomUUID()}`;
  const binding: PlanBinding = {
    database: snapshot.database,
    generation: snapshot.generation.seq,
    sourceSha256: actualSourceSha256,
    catalogDigest: wc.catalogDigest,
    principalAccountId: principal.accountId,
    principalPrivilegeSetId: principal.privilegeSetId,
    principalProfileRaw: auth.profile.raw,
    tableId,
    operation: operation.kind,
    recordId,
    expectedRecordModId,
    nextRecordModId,
  };

  const plan: PreparedWrite = deepFreeze({
    ok: true as const,
    kind: 'prepared-write' as const,
    publicationGate: 'closed' as const,
    publishable: false as const,
    profileId,
    planId,
    binding,
    callerFields,
    generatedFields,
    readDependencies,
    validationDecisions,
    nativeEffects: {
      operation: operation.kind,
      tableId,
      recordId,
      allowSplit,
      fieldWrites: sortedFieldWrites,
      recordModCount,
      tableSerial,
      fieldSerialUpdates,
      indexChanges: plannedIndexChanges,
    },
  });

  const boundPrincipal: Principal = deepFreeze({
    database: principal.database,
    generation: principal.generation,
    accountId: principal.accountId,
    privilegeSetId: principal.privilegeSetId,
    profile: { kind: auth.profile.kind, raw: auth.profile.raw },
    devOverride: principal.devOverride,
    ...(principal.localFileAccess === true ? { localFileAccess: true } : {}),
    channel: principal.channel,
    ...(principal.layouts ? { layouts: { ...principal.layouts } } : {}),
  });

  // Shallow-freeze the internal registry record only (never deepFreeze `snapshot` so retire()/close() remain live).
  PLAN_REGISTRY.set(
    plan,
    Object.freeze({
      planId,
      profileId,
      binding,
      snapshot,
      principal: boundPrincipal,
      authOp,
      expectedGenerationSeq: snapshot.generation.seq,
      expectedGenerationSha256: snapshot.generation.sha256,
      expectedGenerationToken: snapshot.generation.token,
      allowSplit,
      generatedFieldIds: new Set(generatedFieldIdSet),
      calculatedFieldIds: new Set(calculatedFieldIdSet),
      fieldSerialUpdates: deepFreeze(fieldSerialUpdates.map((s) => ({ ...s, path: [...s.path] as [number, 3, 5, number] }))),
      writeMap: new Map(writeMap),
      indexChanges: deepFreeze(plannedIndexChanges.map((c) => ({ ...c }))),
      admittedDuplicatePostings: deepFreeze(
        admittedDuplicatePostings.map((d) => ({
          fieldId: d.fieldId,
          keyHex: d.keyHex,
          priorRids: [...d.priorRids],
          priorEntries: d.priorEntries,
          priorDistinctKeys: d.priorDistinctKeys,
        })),
      ),
      admittedRequiredTextExceptions: deepFreeze(
        admittedRequiredTextExceptions.map((e) => ({
          fieldId: e.fieldId,
          mode: e.mode,
          expectedValueKeyHex: e.expectedValueKeyHex,
          expectedStoredText: e.expectedStoredText,
          reconcileSourceCounts: e.reconcileSourceCounts,
        })),
      ),
      admittedUnchangedMissingRequiredTexts: deepFreeze(
        admittedUnchangedMissingRequiredTexts.map((entry) => ({
          fieldId: entry.fieldId,
          expectedValueKeyHex: entry.expectedValueKeyHex,
        })),
      ),
      admittedUniqueNumberUpdates: deepFreeze(
        admittedUniqueNumberUpdates.map((entry) => ({
          fieldId: entry.fieldId,
          transition: entry.transition,
          oldRawText: entry.oldRawText,
          oldBytesHex: entry.oldBytesHex,
          newStoredText: entry.newStoredText,
          newBytesHex: entry.newBytesHex,
          oldKeyHex: entry.oldKeyHex,
          newKeyHex: entry.newKeyHex,
          expectedRecordModBefore: entry.expectedRecordModBefore,
          expectedRecordModAfter: entry.expectedRecordModAfter,
          destPeerRid: entry.destPeerRid,
          sourceEntries: entry.sourceEntries,
          sourceDistinctKeys: entry.sourceDistinctKeys,
          expectedCandidateEntries: entry.expectedCandidateEntries,
          expectedCandidateDistinctKeys: entry.expectedCandidateDistinctKeys,
          sourceGroups: entry.sourceGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          expectedCandidateGroups: entry.expectedCandidateGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          expectedCandidateKeyOrder: [...entry.expectedCandidateKeyOrder],
          expectedSurvivorSignatures: entry.expectedSurvivorSignatures.map((sigEntry) => ({
            keyHex: sigEntry.keyHex,
            chunkSignature: sigEntry.chunkSignature,
          })),
        })),
      ),
      admittedFreshTextMemberships: deepFreeze(
        admittedFreshTextMemberships.map((entry) => ({
          fieldId: entry.fieldId,
          expectWordIndex: entry.expectWordIndex,
          expectedValueKeyHex: entry.expectedValueKeyHex,
          expectedWordKeyHexes: [...entry.expectedWordKeyHexes],
        })),
      ),
      admittedAlwaysUpdates: deepFreeze(
        admittedAlwaysUpdates.map((entry) => ({
          kind: entry.kind,
          editedFieldId: entry.editedFieldId,
          requiredTextFieldId: entry.requiredTextFieldId,
          uniqueNumberFieldId: entry.uniqueNumberFieldId,
          indexedTextFieldId: entry.indexedTextFieldId,
          expectedRecordModBefore: entry.expectedRecordModBefore,
          expectedRecordModAfter: entry.expectedRecordModAfter,
          expectedModBeforeHex: entry.expectedModBeforeHex,
          expectedModAfterHex: entry.expectedModAfterHex,
          editedOldBytesHex: entry.editedOldBytesHex,
          editedNewBytesHex: entry.editedNewBytesHex,
          editedNewStoredText: entry.editedNewStoredText,
          requiredOldBytesHex: entry.requiredOldBytesHex,
          requiredNewBytesHex: entry.requiredNewBytesHex,
          requiredNewStoredText: entry.requiredNewStoredText,
          uniqueOldBytesHex: entry.uniqueOldBytesHex,
          uniqueNewBytesHex: entry.uniqueNewBytesHex,
          sourceReqValueEntries: entry.sourceReqValueEntries,
          sourceReqValueDistinctKeys: entry.sourceReqValueDistinctKeys,
          expectedCandidateReqValueEntries: entry.expectedCandidateReqValueEntries,
          expectedCandidateReqValueDistinctKeys: entry.expectedCandidateReqValueDistinctKeys,
          sourceReqWordEntries: entry.sourceReqWordEntries,
          sourceReqWordDistinctKeys: entry.sourceReqWordDistinctKeys,
          expectedCandidateReqWordEntries: entry.expectedCandidateReqWordEntries,
          expectedCandidateReqWordDistinctKeys: entry.expectedCandidateReqWordDistinctKeys,
          sourceReqValueGroups: entry.sourceReqValueGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          expectedCandidateReqValueGroups: entry.expectedCandidateReqValueGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          sourceReqWordGroups: entry.sourceReqWordGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          expectedCandidateReqWordGroups: entry.expectedCandidateReqWordGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          expectedCandidateReqValueKeyOrder: [...entry.expectedCandidateReqValueKeyOrder],
          expectedCandidateReqWordKeyOrder: [...entry.expectedCandidateReqWordKeyOrder],
          expectedReqValueSurvivorSignatures: entry.expectedReqValueSurvivorSignatures.map((sigEntry) => ({
            keyHex: sigEntry.keyHex,
            chunkSignature: sigEntry.chunkSignature,
          })),
          expectedReqWordSurvivorSignatures: entry.expectedReqWordSurvivorSignatures.map((sigEntry) => ({
            keyHex: sigEntry.keyHex,
            chunkSignature: sigEntry.chunkSignature,
          })),
          requiredTransition: entry.requiredTransition
            ? {
                oldValKeyHex: entry.requiredTransition.oldValKeyHex,
                newValKeyHex: entry.requiredTransition.newValKeyHex,
                destValPeerRid: entry.requiredTransition.destValPeerRid,
                destValBitmapBase: entry.requiredTransition.destValBitmapBase,
                destValBitmapWordHex: entry.requiredTransition.destValBitmapWordHex,
                removedWordKeyHex: entry.requiredTransition.removedWordKeyHex,
                shrunkWordKeyHex: entry.requiredTransition.shrunkWordKeyHex,
                shrunkWordSurvivorRids: [...entry.requiredTransition.shrunkWordSurvivorRids],
                shrunkWordBitmapBase: entry.requiredTransition.shrunkWordBitmapBase,
                shrunkWordBitmapWordHex: entry.requiredTransition.shrunkWordBitmapWordHex,
              }
            : null,
          sourceUniqueEntries: entry.sourceUniqueEntries,
          sourceUniqueDistinctKeys: entry.sourceUniqueDistinctKeys,
          sourceUniqueGroups: entry.sourceUniqueGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          expectedUniqueKeyOrder: [...entry.expectedUniqueKeyOrder],
          expectedUniqueSignatures: entry.expectedUniqueSignatures.map((sigEntry) => ({
            keyHex: sigEntry.keyHex,
            chunkSignature: sigEntry.chunkSignature,
          })),
          sourceIndexedControlEntries: entry.sourceIndexedControlEntries,
          sourceIndexedControlDistinctKeys: entry.sourceIndexedControlDistinctKeys,
          expectedIndexedControlKeyOrder: [...entry.expectedIndexedControlKeyOrder],
          expectedIndexedControlSignatures: entry.expectedIndexedControlSignatures.map((sigEntry) => ({
            keyHex: sigEntry.keyHex,
            chunkSignature: sigEntry.chunkSignature,
          })),
        })),
      ),
      admittedEntryRequiredSpacesUpdates: deepFreeze(
        admittedEntryRequiredSpacesUpdates.map((entry) => ({
          fieldId: entry.fieldId,
          serialFieldId: entry.serialFieldId,
          expectedSerialK12Hex: entry.expectedSerialK12Hex,
          expectedRecordModBefore: entry.expectedRecordModBefore,
          expectedRecordModAfter: entry.expectedRecordModAfter,
          expectedModBeforeHex: entry.expectedModBeforeHex,
          expectedModAfterHex: entry.expectedModAfterHex,
          oldBytesHex: entry.oldBytesHex,
          newBytesHex: entry.newBytesHex,
          newStoredText: entry.newStoredText,
          sourceReqValueEntries: entry.sourceReqValueEntries,
          sourceReqValueDistinctKeys: entry.sourceReqValueDistinctKeys,
          expectedCandidateReqValueEntries: entry.expectedCandidateReqValueEntries,
          expectedCandidateReqValueDistinctKeys: entry.expectedCandidateReqValueDistinctKeys,
          sourceReqWordEntries: entry.sourceReqWordEntries,
          sourceReqWordDistinctKeys: entry.sourceReqWordDistinctKeys,
          expectedCandidateReqWordEntries: entry.expectedCandidateReqWordEntries,
          expectedCandidateReqWordDistinctKeys: entry.expectedCandidateReqWordDistinctKeys,
          sourceReqValueGroups: entry.sourceReqValueGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          expectedCandidateReqValueGroups: entry.expectedCandidateReqValueGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          sourceReqWordGroups: entry.sourceReqWordGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          expectedCandidateReqWordGroups: entry.expectedCandidateReqWordGroups.map((groupEntry) => ({
            keyHex: groupEntry.keyHex,
            rids: [...groupEntry.rids],
          })),
          expectedCandidateReqValueKeyOrder: [...entry.expectedCandidateReqValueKeyOrder],
          expectedCandidateReqWordKeyOrder: [...entry.expectedCandidateReqWordKeyOrder],
          expectedReqValueSurvivorSignatures: entry.expectedReqValueSurvivorSignatures.map((sigEntry) => ({
            keyHex: sigEntry.keyHex,
            chunkSignature: sigEntry.chunkSignature,
          })),
          expectedReqWordSurvivorSignatures: entry.expectedReqWordSurvivorSignatures.map((sigEntry) => ({
            keyHex: sigEntry.keyHex,
            chunkSignature: sigEntry.chunkSignature,
          })),
          oldValKeyHex: entry.oldValKeyHex,
          newValKeyHex: entry.newValKeyHex,
          removedWordKeyHex: entry.removedWordKeyHex,
          shrunkWordKeyHex: entry.shrunkWordKeyHex,
          shrunkWordSurvivorRids: [...entry.shrunkWordSurvivorRids],
          shrunkWordBitmapBase: entry.shrunkWordBitmapBase,
          shrunkWordBitmapWordHex: entry.shrunkWordBitmapWordHex,
          sourceSerialEntries: entry.sourceSerialEntries,
          sourceSerialDistinctKeys: entry.sourceSerialDistinctKeys,
          expectedSerialKeyOrder: [...entry.expectedSerialKeyOrder],
          expectedSerialSignatures: entry.expectedSerialSignatures.map((sigEntry) => ({
            keyHex: sigEntry.keyHex,
            chunkSignature: sigEntry.chunkSignature,
          })),
        })),
      ),
      expectedTableSerialAfter: tableSerial.after,
    }),
  );

  return plan;
}

function decodeCanonicalIndexRid(d: Uint8Array): number | undefined {
  if (d.length === 1) return d[0] < 0x80 && d[0] > 0 ? d[0] : undefined;
  if (d.length === 2) {
    if ((d[0] & 0xc0) !== 0x80) return undefined;
    return 0x80 + ((d[0] & 0x3f) << 8) + d[1];
  }
  if (d.length === 3) {
    if ((d[0] & 0xe0) !== 0xc0) return undefined;
    return 0x4080 + ((d[0] & 0x1f) << 16) + (d[1] << 8) + d[2];
  }
  return undefined;
}

function sameSortedRids(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface NumberValuePostingSnapshot {
  readonly keyHex: string;
  readonly rids: readonly number[];
  readonly representation: 'singleton-data' | 'bitmap-kv' | 'multi-chunk';
  readonly bitmapBase?: number;
  readonly bitmapWordHex?: string;
  readonly chunkSignature: string;
}

interface CompleteNumberValueIndex {
  readonly ok: true;
  readonly entries: number;
  readonly distinctKeys: number;
  readonly orderedKeyHexes: readonly string[];
  readonly postingsByKey: ReadonlyMap<string, NumberValuePostingSnapshot>;
}

function inspectCompleteNumberValueIndex(
  buf: Buffer,
  tableId: number,
  fieldId: number,
): CompleteNumberValueIndex | { readonly ok: false } {
  try {
    const db = new FmpDatabase(bufferSource(buf));
    let kv16Count = 0;
    let entries = -1;
    let distinctKeys = -1;
    const rawRidsByKey = new Map<string, number[]>();
    const seenByKey = new Map<string, Set<number>>();
    const allSeenRids = new Set<number>();
    const chunkMetaByKey = new Map<
      string,
      {
        readonly signatures: string[];
        chunkCount: number;
        singleDataOnly: boolean;
        singleBitmapBase?: number;
        singleBitmapWordHex?: string;
      }
    >();
    const orderedKeyHexes: string[] = [];
    let lastKeyHex: string | undefined;
    let totalRids = 0;

    for (const { path, chunk } of db.file.chunks(undefined, [tableId, 1, fieldId])) {
      if (path.length === 3) {
        if (chunk.type !== 'kv' || chunk.wide || chunk.key !== 16 || chunk.data.length !== 16) {
          return { ok: false };
        }
        kv16Count++;
        if (kv16Count > 1) return { ok: false };
        const counterBuf = Buffer.from(chunk.data);
        const entriesBig = counterBuf.readBigUInt64BE(0);
        const distinctBig = counterBuf.readBigUInt64BE(8);
        if (entriesBig > BigInt(Number.MAX_SAFE_INTEGER) || distinctBig > BigInt(Number.MAX_SAFE_INTEGER)) {
          return { ok: false };
        }
        entries = Number(entriesBig);
        distinctKeys = Number(distinctBig);
        continue;
      }
      if (path.length !== 5 || path[3].length !== 1 || path[3][0] !== 0 || path[4].length === 0) {
        return { ok: false };
      }
      const keyHex = Buffer.from(path[4]).toString('hex');
      let list = rawRidsByKey.get(keyHex);
      let seen = seenByKey.get(keyHex);
      let meta = chunkMetaByKey.get(keyHex);
      if (!list || !seen || !meta) {
        if (lastKeyHex !== undefined && lastKeyHex === keyHex) return { ok: false };
        list = [];
        seen = new Set<number>();
        meta = { signatures: [], chunkCount: 0, singleDataOnly: false };
        rawRidsByKey.set(keyHex, list);
        seenByKey.set(keyHex, seen);
        chunkMetaByKey.set(keyHex, meta);
        orderedKeyHexes.push(keyHex);
      } else if (lastKeyHex !== keyHex) {
        return { ok: false };
      }
      lastKeyHex = keyHex;

      if (chunk.type === 'data') {
        const rid = decodeCanonicalIndexRid(chunk.data);
        if (rid === undefined || seen.has(rid) || allSeenRids.has(rid)) return { ok: false };
        seen.add(rid);
        allSeenRids.add(rid);
        list.push(rid);
        totalRids++;
        meta.chunkCount++;
        meta.signatures.push(`data:${Buffer.from(chunk.data).toString('hex')}`);
        meta.singleDataOnly = meta.chunkCount === 1;
        meta.singleBitmapBase = undefined;
        meta.singleBitmapWordHex = undefined;
      } else if (chunk.type === 'kv') {
        if (
          typeof chunk.key !== 'number' ||
          !Number.isSafeInteger(chunk.key) ||
          chunk.key < 0 ||
          chunk.data.length === 0 ||
          chunk.data.length % 4 !== 0
        ) {
          return { ok: false };
        }
        const bitmapBuf = Buffer.from(chunk.data);
        let chunkBits = 0;
        for (let wordIdx = 0; wordIdx < bitmapBuf.length / 4; wordIdx++) {
          const wordVal = bitmapBuf.readUInt32BE(wordIdx * 4);
          for (let bitIdx = 0; bitIdx < 32; bitIdx++) {
            if (((wordVal >>> bitIdx) & 1) === 0) continue;
            const rid = chunk.key + wordIdx * 32 + bitIdx;
            if (!Number.isSafeInteger(rid) || rid <= 0 || seen.has(rid) || allSeenRids.has(rid)) {
              return { ok: false };
            }
            seen.add(rid);
            allSeenRids.add(rid);
            list.push(rid);
            totalRids++;
            chunkBits++;
          }
        }
        if (chunkBits === 0) return { ok: false };
        const dataHex = bitmapBuf.toString('hex');
        meta.chunkCount++;
        meta.signatures.push(`kv:${chunk.key}:${chunk.wide ? 'w' : 'n'}:${dataHex}`);
        meta.singleDataOnly = false;
        if (meta.chunkCount === 1 && bitmapBuf.length === 4) {
          meta.singleBitmapBase = chunk.key;
          meta.singleBitmapWordHex = dataHex;
        } else {
          meta.singleBitmapBase = undefined;
          meta.singleBitmapWordHex = undefined;
        }
      } else {
        return { ok: false };
      }
    }

    if (
      kv16Count !== 1 ||
      entries !== totalRids ||
      distinctKeys !== rawRidsByKey.size ||
      orderedKeyHexes.length !== rawRidsByKey.size
    ) {
      return { ok: false };
    }

    const postingsByKey = new Map<string, NumberValuePostingSnapshot>();
    for (const keyHex of orderedKeyHexes) {
      const list = rawRidsByKey.get(keyHex)!;
      const meta = chunkMetaByKey.get(keyHex)!;
      list.sort((leftRid, rightRid) => leftRid - rightRid);
      const representation: NumberValuePostingSnapshot['representation'] =
        meta.chunkCount === 1 && meta.singleDataOnly
          ? 'singleton-data'
          : meta.chunkCount === 1 && meta.singleBitmapBase !== undefined && meta.singleBitmapWordHex !== undefined
            ? 'bitmap-kv'
            : 'multi-chunk';
      postingsByKey.set(keyHex, {
        keyHex,
        rids: list,
        representation,
        ...(meta.singleBitmapBase !== undefined ? { bitmapBase: meta.singleBitmapBase } : {}),
        ...(meta.singleBitmapWordHex !== undefined ? { bitmapWordHex: meta.singleBitmapWordHex } : {}),
        chunkSignature: meta.signatures.join(';'),
      });
    }

    const sem = semanticIndex(buf, tableId, fieldId);
    const semCtr = sem.get('kv16');
    if (
      !semCtr ||
      semCtr[0] !== entries ||
      semCtr[1] !== distinctKeys ||
      sem.size !== 1 + postingsByKey.size
    ) {
      return { ok: false };
    }
    for (const [semKey, semRids] of sem) {
      if (semKey === 'kv16') continue;
      if (!semKey.startsWith('0.') || semRids.includes(-1)) return { ok: false };
      const snap = postingsByKey.get(semKey.slice(2));
      if (!snap || !sameSortedRids(semRids, snap.rids)) return { ok: false };
    }

    return { ok: true, entries, distinctKeys, orderedKeyHexes, postingsByKey };
  } catch {
    return { ok: false };
  }
}

function verifyGroupsMatchCompleteIndex(
  completeIdx: CompleteNumberValueIndex,
  expectedGroups: ReadonlyMap<string, readonly number[]>,
): boolean {
  let expectedEntries = 0;
  for (const groupRids of expectedGroups.values()) {
    expectedEntries += groupRids.length;
  }
  if (
    completeIdx.entries !== expectedEntries ||
    completeIdx.distinctKeys !== expectedGroups.size ||
    completeIdx.postingsByKey.size !== expectedGroups.size
  ) {
    return false;
  }
  for (const [groupKeyHex, expectedRids] of expectedGroups) {
    const posting = completeIdx.postingsByKey.get(groupKeyHex);
    if (!posting || !sameSortedRids(posting.rids, expectedRids)) {
      return false;
    }
  }
  return true;
}

function inspectExactNumberValueIndex(
  buf: Buffer,
  tableId: number,
  fieldId: number,
  expectedKeyHex: string,
  expectedRids: readonly number[],
): { readonly ok: true; readonly entries: number; readonly distinctKeys: number } | { readonly ok: false } {
  const complete = inspectCompleteNumberValueIndex(buf, tableId, fieldId);
  if (!complete.ok) return { ok: false };
  const targetPosting = complete.postingsByKey.get(expectedKeyHex);
  if (!targetPosting || targetPosting.rids.length === 0) {
    return { ok: false };
  }
  if (!sameSortedRids(targetPosting.rids, expectedRids)) {
    return { ok: false };
  }
  return { ok: true, entries: complete.entries, distinctKeys: complete.distinctKeys };
}

function updateChunkHash(h: ReturnType<typeof createHash>, path: Uint8Array[], chunk: Chunk): void {
  h.update(Buffer.of(path.length));
  for (const seg of path) {
    const segLen = Buffer.alloc(2);
    segLen.writeUInt16BE(seg.length, 0);
    h.update(segLen);
    h.update(seg);
  }
  const c = chunk as Chunk & { key?: number | Uint8Array; wide?: boolean; index?: number; data?: Uint8Array };
  h.update(c.type);
  h.update(':');
  if (c.type === 'kv') {
    h.update(`${c.key}${c.wide ? 'w' : ''}:`);
    const dLen = Buffer.alloc(4);
    dLen.writeUInt32BE(c.data.length, 0);
    h.update(dLen);
    h.update(c.data);
  } else if (c.type === 'segment') {
    h.update(`s${c.index}${c.wide ? 'w' : ''}:`);
    const dLen = Buffer.alloc(4);
    dLen.writeUInt32BE(c.data.length, 0);
    h.update(dLen);
    h.update(c.data);
  } else if (c.type === 'kvlong') {
    const kBytes = c.key as Uint8Array;
    const kLen = Buffer.alloc(2);
    kLen.writeUInt16BE(kBytes.length, 0);
    h.update(kLen);
    h.update(kBytes);
    const dLen = Buffer.alloc(4);
    dLen.writeUInt32BE(c.data.length, 0);
    h.update(dLen);
    h.update(c.data);
  } else if (c.type === 'data') {
    const dLen = Buffer.alloc(4);
    dLen.writeUInt32BE(c.data.length, 0);
    h.update(dLen);
    h.update(c.data);
  }
  h.update('\n');
}

function hashChunkStream(file: FmpFile, prefix: number[]): string {
  const h = createHash('sha256');
  for (const { path, chunk } of file.chunks(undefined, prefix)) {
    updateChunkHash(h, path, chunk);
  }
  return h.digest('hex');
}

function readTableSerialChunk(file: FmpFile, tableId: number): { count: number; data?: Uint8Array } {
  let count = 0;
  let data: Uint8Array | undefined;
  for (const { path, chunk } of file.chunks(undefined, [tableId])) {
    if (path.length === 1 && chunk.type === 'kv' && !chunk.wide && chunk.key === 0) {
      count++;
      data = Buffer.from(chunk.data);
    }
  }
  return { count, data };
}

function readFieldSerialK12Chunk(
  file: FmpFile,
  tableId: number,
  fieldId: number,
): { count: number; hasLongOrSegment: boolean; hasWide: boolean; data?: Uint8Array } {
  let count = 0;
  let hasLongOrSegment = false;
  let hasWide = false;
  let data: Uint8Array | undefined;
  for (const { path, chunk } of file.chunks(undefined, [tableId, 3, 5, fieldId])) {
    if (path.length === 4) {
      if (chunk.type === 'kv' && chunk.key === 12) {
        if (chunk.wide) hasWide = true;
        else {
          count++;
          data = Buffer.from(chunk.data);
        }
      } else if (chunk.type === 'segment' && chunk.index === 12) {
        hasLongOrSegment = true;
      }
    } else if (path.length >= 5 && pathInt(path[4]) === 12) {
      hasLongOrSegment = true;
    }
  }
  return { count, hasLongOrSegment, hasWide, data };
}

function hashCatalogTableExcludingFieldSerials(
  file: FmpFile,
  tableId: number,
  allowedFieldSerialIds: ReadonlySet<number>,
): { sha256: string; count: number } {
  const h = createHash('sha256');
  let count = 0;
  for (const { path, chunk } of file.chunks(undefined, [tableId, 3])) {
    if (
      path.length === 4 &&
      pathInt(path[2]) === 5 &&
      chunk.type === 'kv' &&
      !chunk.wide &&
      chunk.key === 12
    ) {
      const fid = pathInt(path[3]);
      if (fid !== undefined && allowedFieldSerialIds.has(fid)) continue;
    }
    updateChunkHash(h, path, chunk);
    count++;
  }
  return { sha256: h.digest('hex'), count };
}

/**
 * True ONLY for chunks in the exact enumerated R6-A/R6-B write set:
 *  - target record [targetTableId, 5, targetRid] (path.length === 3; never child nodes): ONLY non-wide
 *    scalar `kv` chunks for field IDs enumerated in `internal.writeMap` (non-null on insert), plus
 *    non-wide `kv 252` bookkeeping when explicitly planned on update (`nextRecordModId !== null`);
 *  - on insert ONLY: target table serial [targetTableId] kv 0, master record list [targetTableId, 13],
 *    and ONLY the exact enumerated R6-B field-serial catalog `kv 12` chunk(s) at [targetTableId, 3, 5, fid]
 *    (non-wide, path.length === 4, `allowedFieldSerialIds.has(fid)`);
 *  - target table's enumerated changed index kinds ONLY: for [targetTableId, 1, fid], kv 16 / subpath 0
 *    when kind 0 changed, and kv 17 / subpath 1 when kind 1 changed.
 * Every other chunk in the file (including all unrelated tables' catalogs/indexes/counters/serials/master-lists,
 * every other chunk under [targetTableId, 3] including catalog key-252 presence/absence and field defs,
 * untouched target-table indexes/counters/records/child-nodes, untouched known direct fields, unknown
 * direct keys, non-kv/wide chunk forms on the target record, and target k0/master-list on update)
 * belongs to the protected logical stream and must remain identical across legitimate splits/relocations.
 */
function isPermittedChunkChange(
  path: Uint8Array[],
  chunk: Chunk,
  internal: InternalPlanRecord,
  changedIndexKindsByField: ReadonlyMap<number, ReadonlySet<0 | 1>>,
  allowedFieldSerialIds: ReadonlySet<number>,
): boolean {
  if (path.length === 0) return false;
  const seg0 = pathInt(path[0]);
  const targetTableId = internal.binding.tableId;
  if (seg0 !== targetTableId) return false;

  if (path.length === 1) {
    return (
      internal.binding.operation === 'insert' &&
      chunk.type === 'kv' &&
      !chunk.wide &&
      chunk.key === 0
    );
  }

  const seg1 = pathInt(path[1]);
  if (seg1 === 13) {
    return internal.binding.operation === 'insert' && path.length === 2;
  }

  if (seg1 === 3) {
    if (
      internal.binding.operation !== 'insert' ||
      allowedFieldSerialIds.size === 0 ||
      path.length !== 4 ||
      pathInt(path[2]) !== 5 ||
      chunk.type !== 'kv' ||
      chunk.wide ||
      chunk.key !== 12
    ) {
      return false;
    }
    const fid = pathInt(path[3]);
    return fid !== undefined && allowedFieldSerialIds.has(fid);
  }

  if (seg1 === 5) {
    if (path.length !== 3 || pathInt(path[2]) !== internal.binding.recordId) return false;
    if (chunk.type !== 'kv' || chunk.wide) return false;
    if (chunk.key === 252) {
      return internal.binding.operation === 'update' && internal.binding.nextRecordModId !== null;
    }
    if (!internal.writeMap.has(chunk.key)) return false;
    return internal.binding.operation === 'update' || internal.writeMap.get(chunk.key) !== null;
  }

  if (seg1 === 1 && path.length >= 3) {
    const fid = pathInt(path[2]);
    if (fid === undefined) return false;
    const kinds = changedIndexKindsByField.get(fid);
    if (!kinds) return false;
    if (path.length === 3) {
      if (chunk.type === 'kv' && !chunk.wide && chunk.key === 16) return kinds.has(0);
      if (chunk.type === 'kv' && !chunk.wide && chunk.key === 17) return kinds.has(1);
      return false;
    }
    const kindSeg = pathInt(path[3]);
    if (kindSeg === 0) return kinds.has(0);
    if (kindSeg === 1) return kinds.has(1);
    return false;
  }

  return false;
}

function hashProtectedChunkStream(
  file: FmpFile,
  internal: InternalPlanRecord,
  changedIndexKindsByField: ReadonlyMap<number, ReadonlySet<0 | 1>>,
  allowedFieldSerialIds: ReadonlySet<number>,
): { sha256: string; count: number } {
  const h = createHash('sha256');
  let count = 0;
  for (const { path, chunk } of file.chunks()) {
    if (isPermittedChunkChange(path, chunk, internal, changedIndexKindsByField, allowedFieldSerialIds)) continue;
    updateChunkHash(h, path, chunk);
    count++;
  }
  return { sha256: h.digest('hex'), count };
}

function chunkIdentityHex(path: Uint8Array[], chunk: Chunk): { pathLabel: string; digest: string } {
  const pathLabel = path.map((seg) => Buffer.from(seg).toString('hex')).join('.');
  const h = createHash('sha256');
  updateChunkHash(h, path, chunk);
  return { pathLabel, digest: h.digest('hex') };
}

function findFirstProtectedStreamDiff(
  beforeFile: FmpFile,
  afterFile: FmpFile,
  internal: InternalPlanRecord,
  changedIndexKindsByField: ReadonlyMap<number, ReadonlySet<0 | 1>>,
  allowedFieldSerialIds: ReadonlySet<number>,
): string {
  const beforeIter = beforeFile.chunks();
  const afterIter = afterFile.chunks();
  const nextProtected = (
    iter: Generator<{ path: Uint8Array[]; chunk: Chunk; block: number }>,
  ): { pathLabel: string; digest: string } | undefined => {
    for (;;) {
      const step = iter.next();
      if (step.done) return undefined;
      const { path, chunk } = step.value;
      if (isPermittedChunkChange(path, chunk, internal, changedIndexKindsByField, allowedFieldSerialIds)) continue;
      return chunkIdentityHex(path, chunk);
    }
  };
  for (;;) {
    const a = nextProtected(beforeIter);
    const b = nextProtected(afterIter);
    if (!a && !b) return 'unknown';
    if (!a && b) return `extra chunk at path ${b.pathLabel}`;
    if (a && !b) return `missing chunk at path ${a.pathLabel}`;
    if (a!.digest !== b!.digest) {
      return a!.pathLabel === b!.pathLabel
        ? `changed chunk at path ${a!.pathLabel}`
        : `divergence at path ${a!.pathLabel} vs ${b!.pathLabel}`;
    }
  }
}

function decodeMasterListRids(file: FmpFile, tableId: number): number[] | undefined {
  const rids: number[] = [];
  let count = 0;
  for (const { path, chunk } of file.chunks(undefined, [tableId, 13])) {
    if (path.length !== 2) return undefined;
    count++;
    if (chunk.type === 'data') {
      const d = chunk.data;
      const rid =
        d.length === 1
          ? d[0]
          : d.length === 2
            ? 0x80 + ((d[0] & 0x3f) << 8) + d[1]
            : 0x4080 + ((d[0] & 0x1f) << 16) + (d[1] << 8) + d[2];
      rids.push(rid);
    } else if (chunk.type === 'kv' && !chunk.wide) {
      const base = chunk.key;
      const buf = Buffer.from(chunk.data);
      for (let w = 0; w < buf.length / 4; w++) {
        const word = buf.readUInt32BE(w * 4);
        for (let b = 0; b < 32; b++) {
          if ((word >>> b) & 1) rids.push(base + w * 32 + b);
        }
      }
    } else {
      return undefined;
    }
  }
  return count === 1 ? rids.sort((a, b) => a - b) : undefined;
}

type RequiredTextIndexTransitionCheck =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'join-singleton-bitmap';
      readonly oldValKeyHex: string;
      readonly newValKeyHex: string;
      readonly destValBitmapBase: number;
      readonly destValBitmapWordHex: string;
      readonly removedWordKeyHex: string;
      readonly shrunkWordKeyHex: string;
      readonly shrunkWordSurvivorRids: readonly number[];
      readonly shrunkWordBitmapBase: number;
      readonly shrunkWordBitmapWordHex: string;
    }
  | {
      readonly kind: 'new-singleton';
      readonly oldValKeyHex: string;
      readonly newValKeyHex: string;
      readonly removedWordKeyHex: string;
      readonly shrunkWordKeyHex: string;
      readonly shrunkWordSurvivorRids: readonly number[];
      readonly shrunkWordBitmapBase: number;
      readonly shrunkWordBitmapWordHex: string;
    };

function verifyRequiredTextUpdateIndex(
  source: Buffer,
  candidate: Buffer,
  targetTableId: number,
  fieldId: number,
  targetRid: number,
  label: string,
  kindsBefore: { readonly value: boolean; readonly word: boolean },
  kindsAfter: { readonly value: boolean; readonly word: boolean },
  fieldChs: readonly PlannedIndexChange[],
  spec: {
    readonly sourceReqValueEntries: number;
    readonly sourceReqValueDistinctKeys: number;
    readonly expectedCandidateReqValueEntries: number;
    readonly expectedCandidateReqValueDistinctKeys: number;
    readonly sourceReqWordEntries: number;
    readonly sourceReqWordDistinctKeys: number;
    readonly expectedCandidateReqWordEntries: number;
    readonly expectedCandidateReqWordDistinctKeys: number;
    readonly sourceReqValueGroups: readonly PlannedIndexGroupEntry[];
    readonly expectedCandidateReqValueGroups: readonly PlannedIndexGroupEntry[];
    readonly sourceReqWordGroups: readonly PlannedIndexGroupEntry[];
    readonly expectedCandidateReqWordGroups: readonly PlannedIndexGroupEntry[];
    readonly expectedCandidateReqValueKeyOrder: readonly string[];
    readonly expectedCandidateReqWordKeyOrder: readonly string[];
    readonly expectedReqValueSurvivorSignatures: readonly PlannedPostingSignatureEntry[];
    readonly expectedReqWordSurvivorSignatures: readonly PlannedPostingSignatureEntry[];
    readonly transition: RequiredTextIndexTransitionCheck;
  },
  problems: string[],
): void {
  if (!kindsBefore.value || !kindsBefore.word || !kindsAfter.value || !kindsAfter.word) {
    problems.push(`field ${fieldId} ${label} index kinds invalid`);
  }
  if (spec.transition.kind === 'none') {
    if (fieldChs.length !== 0) {
      problems.push(`field ${fieldId} ${label} planned index change unexpected`);
    }
  } else {
    const valChs = fieldChs.filter((change) => change.kind === 0);
    const wordChs = fieldChs.filter((change) => change.kind === 1);
    const wantWordKeys = [spec.transition.removedWordKeyHex, spec.transition.shrunkWordKeyHex].sort();
    if (
      fieldChs.length !== 3 ||
      valChs.length !== 1 ||
      valChs[0].oldKeyHex !== spec.transition.oldValKeyHex ||
      valChs[0].newKeyHex !== spec.transition.newValKeyHex ||
      wordChs.length !== 2 ||
      wordChs.some((change) => change.oldKeyHex === null || change.newKeyHex !== null) ||
      JSON.stringify(wordChs.map((change) => change.oldKeyHex!).sort()) !== JSON.stringify(wantWordKeys)
    ) {
      problems.push(`field ${fieldId} ${label} planned index changes mismatch`);
    }
  }

  const srcReqIdx = inspectExactTextValueWordIndex(source, targetTableId, fieldId);
  const dstReqIdx = inspectExactTextValueWordIndex(candidate, targetTableId, fieldId);
  const boundSrcValMap = new Map(spec.sourceReqValueGroups.map((entry) => [entry.keyHex, entry.rids]));
  const boundSrcWordMap = new Map(spec.sourceReqWordGroups.map((entry) => [entry.keyHex, entry.rids]));
  const boundDstValMap = new Map(spec.expectedCandidateReqValueGroups.map((entry) => [entry.keyHex, entry.rids]));
  const boundDstWordMap = new Map(spec.expectedCandidateReqWordGroups.map((entry) => [entry.keyHex, entry.rids]));
  if (
    !srcReqIdx.ok ||
    srcReqIdx.valueEntries !== spec.sourceReqValueEntries ||
    srcReqIdx.valueDistinctKeys !== spec.sourceReqValueDistinctKeys ||
    srcReqIdx.wordEntries !== spec.sourceReqWordEntries ||
    srcReqIdx.wordDistinctKeys !== spec.sourceReqWordDistinctKeys ||
    !isStrictlyOrderedKeyHexes(srcReqIdx.orderedValueKeyHexes) ||
    !isStrictlyOrderedKeyHexes(srcReqIdx.orderedWordKeyHexes) ||
    !verifyGroupsMatchTextIndex(srcReqIdx, boundSrcValMap, boundSrcWordMap)
  ) {
    problems.push(`field ${fieldId} ${label} source index reconciliation mismatch`);
  }
  if (
    !dstReqIdx.ok ||
    dstReqIdx.valueEntries !== spec.expectedCandidateReqValueEntries ||
    dstReqIdx.valueDistinctKeys !== spec.expectedCandidateReqValueDistinctKeys ||
    dstReqIdx.wordEntries !== spec.expectedCandidateReqWordEntries ||
    dstReqIdx.wordDistinctKeys !== spec.expectedCandidateReqWordDistinctKeys ||
    !isStrictlyOrderedKeyHexes(dstReqIdx.orderedValueKeyHexes) ||
    !isStrictlyOrderedKeyHexes(dstReqIdx.orderedWordKeyHexes) ||
    JSON.stringify(dstReqIdx.orderedValueKeyHexes) !== JSON.stringify(spec.expectedCandidateReqValueKeyOrder) ||
    JSON.stringify(dstReqIdx.orderedWordKeyHexes) !== JSON.stringify(spec.expectedCandidateReqWordKeyOrder) ||
    !verifyGroupsMatchTextIndex(dstReqIdx, boundDstValMap, boundDstWordMap)
  ) {
    problems.push(`field ${fieldId} ${label} candidate index reconciliation mismatch`);
  }
  if (dstReqIdx.ok) {
    for (const sigEntry of spec.expectedReqValueSurvivorSignatures) {
      const dstSnap = dstReqIdx.valuePostingsByKey.get(sigEntry.keyHex);
      if (!dstSnap || dstSnap.chunkSignature !== sigEntry.chunkSignature) {
        problems.push(`field ${fieldId} ${label} value survivor signature changed`);
        break;
      }
    }
    for (const sigEntry of spec.expectedReqWordSurvivorSignatures) {
      const dstSnap = dstReqIdx.wordPostingsByKey.get(sigEntry.keyHex);
      if (!dstSnap || dstSnap.chunkSignature !== sigEntry.chunkSignature) {
        problems.push(`field ${fieldId} ${label} word survivor signature changed`);
        break;
      }
    }
    if (spec.transition.kind !== 'none') {
      if (dstReqIdx.valuePostingsByKey.has(spec.transition.oldValKeyHex)) {
        problems.push(`field ${fieldId} ${label} old value key unexpectedly retained`);
      }
      const dstValMoved = dstReqIdx.valuePostingsByKey.get(spec.transition.newValKeyHex);
      if (spec.transition.kind === 'join-singleton-bitmap') {
        if (
          !dstValMoved ||
          dstValMoved.representation !== 'bitmap-kv' ||
          dstValMoved.bitmapBase !== spec.transition.destValBitmapBase ||
          dstValMoved.bitmapWordHex !== spec.transition.destValBitmapWordHex
        ) {
          problems.push(`field ${fieldId} ${label} destination value bitmap mismatch`);
        }
      } else {
        if (
          !dstValMoved ||
          dstValMoved.representation !== 'singleton-data' ||
          !sameSortedRids(dstValMoved.rids, [targetRid])
        ) {
          problems.push(`field ${fieldId} ${label} destination value singleton mismatch`);
        }
      }
      if (dstReqIdx.wordPostingsByKey.has(spec.transition.removedWordKeyHex)) {
        problems.push(`field ${fieldId} ${label} removed singleton word unexpectedly retained`);
      }
      const dstWordShrunk = dstReqIdx.wordPostingsByKey.get(spec.transition.shrunkWordKeyHex);
      if (
        !dstWordShrunk ||
        dstWordShrunk.representation !== 'bitmap-kv' ||
        dstWordShrunk.bitmapBase !== spec.transition.shrunkWordBitmapBase ||
        dstWordShrunk.bitmapWordHex !== spec.transition.shrunkWordBitmapWordHex ||
        !sameSortedRids(dstWordShrunk.rids, spec.transition.shrunkWordSurvivorRids)
      ) {
        problems.push(`field ${fieldId} ${label} shrunk word bitmap mismatch`);
      }
      for (const [postingKeyHex, postingRids] of dstReqIdx.valuePostings) {
        if (postingKeyHex === spec.transition.newValKeyHex) {
          if (!postingRids.includes(targetRid)) {
            problems.push(`field ${fieldId} ${label} target rid missing from destination value posting`);
          }
        } else if (postingRids.includes(targetRid)) {
          problems.push(`field ${fieldId} ${label} target rid present in unexpected candidate value posting`);
          break;
        }
      }
      for (const postingRids of dstReqIdx.wordPostings.values()) {
        if (postingRids.includes(targetRid)) {
          problems.push(`field ${fieldId} ${label} target rid present in unexpected candidate word posting`);
          break;
        }
      }
    }
  }
}

function verifyUnchangedValueOnlyIndex(
  source: Buffer,
  candidate: Buffer,
  targetTableId: number,
  fieldId: number,
  label: string,
  kindsBefore: { readonly value: boolean; readonly word: boolean },
  kindsAfter: { readonly value: boolean; readonly word: boolean },
  fieldChs: readonly PlannedIndexChange[],
  expectedEntries: number,
  expectedDistinctKeys: number,
  expectedKeyOrder: readonly string[],
  expectedSignatures: readonly PlannedPostingSignatureEntry[],
  expectedGroups: readonly PlannedIndexGroupEntry[] | undefined,
  problems: string[],
): void {
  if (!kindsBefore.value || kindsBefore.word || !kindsAfter.value || kindsAfter.word) {
    problems.push(`field ${fieldId} ${label} index kinds invalid`);
  }
  if (fieldChs.length !== 0) {
    problems.push(`field ${fieldId} ${label} planned index change unexpected`);
  }
  const srcIdx = inspectCompleteNumberValueIndex(source, targetTableId, fieldId);
  const dstIdx = inspectCompleteNumberValueIndex(candidate, targetTableId, fieldId);
  const boundMap = expectedGroups ? new Map(expectedGroups.map((entry) => [entry.keyHex, entry.rids])) : undefined;
  if (
    !srcIdx.ok ||
    srcIdx.entries !== expectedEntries ||
    srcIdx.distinctKeys !== expectedDistinctKeys ||
    !isStrictlyOrderedKeyHexes(srcIdx.orderedKeyHexes) ||
    JSON.stringify(srcIdx.orderedKeyHexes) !== JSON.stringify(expectedKeyOrder) ||
    (boundMap !== undefined && !verifyGroupsMatchCompleteIndex(srcIdx, boundMap))
  ) {
    problems.push(`field ${fieldId} ${label} source index mismatch`);
  }
  if (
    !dstIdx.ok ||
    dstIdx.entries !== expectedEntries ||
    dstIdx.distinctKeys !== expectedDistinctKeys ||
    !isStrictlyOrderedKeyHexes(dstIdx.orderedKeyHexes) ||
    JSON.stringify(dstIdx.orderedKeyHexes) !== JSON.stringify(expectedKeyOrder) ||
    (boundMap !== undefined && !verifyGroupsMatchCompleteIndex(dstIdx, boundMap))
  ) {
    problems.push(`field ${fieldId} ${label} candidate index mismatch`);
  }
  if (dstIdx.ok) {
    for (const sigEntry of expectedSignatures) {
      const dstSnap = dstIdx.postingsByKey.get(sigEntry.keyHex);
      if (!dstSnap || dstSnap.chunkSignature !== sigEntry.chunkSignature) {
        problems.push(`field ${fieldId} ${label} posting signature changed`);
        break;
      }
    }
  }
}

function verifyCandidateAgainstPlan(
  source: Buffer,
  candidate: Buffer,
  dirtyBlocks: number[],
  internal: InternalPlanRecord,
): string[] {
  const problems: string[] = [];
  try {
    assertPlainFmp12(candidate);
  } catch (e) {
    return [`candidate header invalid: ${e instanceof Error ? e.message : String(e)}`];
  }

  const nb = blockCountOf(source);
  const na = blockCountOf(candidate);
  if (na < nb) problems.push('block count shrank');

  // Tail preservation
  const tailBefore = source.subarray((nb + 1) * BLOCK_SIZE);
  const tailAfter = candidate.subarray((na + 1) * BLOCK_SIZE);
  if (!tailBefore.equals(tailAfter)) problems.push('bytes after last block changed');

  // Block 0: only SCN bytes 2050..2057 may change
  const b0a = source.subarray(0, BLOCK_SIZE);
  const b0b = candidate.subarray(0, BLOCK_SIZE);
  for (let j = 0; j < BLOCK_SIZE; j++) {
    if (b0a[j] !== b0b[j] && (j < FILE_SCN_OFFSET || j >= FILE_SCN_OFFSET + 8)) {
      problems.push(`block 0 byte ${j} changed outside file SCN`);
      break;
    }
  }

  // Block 2 (path-2 session history): never modified by R6-A
  if (nb >= 2 && na >= 2) {
    if (!source.subarray(2 * BLOCK_SIZE, 3 * BLOCK_SIZE).equals(candidate.subarray(2 * BLOCK_SIZE, 3 * BLOCK_SIZE))) {
      problems.push('block 2 changed unexpectedly');
    }
  }

  // SCN monotonicity
  const oldMax = Math.max(fileSeq(source), maxBlockSeq(source));
  const newFileSeq = fileSeq(candidate);
  const newMax = maxBlockSeq(candidate);
  if (newFileSeq < newMax) problems.push('file SCN below maximum block SCN');
  if (newFileSeq <= oldMax) problems.push('file SCN did not advance');
  for (const d of dirtyBlocks) {
    if (readHeader(candidate, d).seq <= oldMax) problems.push(`dirty block ${d} SCN did not advance`);
  }

  // Complete tree & free-count invariants
  for (const p of checkTree(candidate)) problems.push(`tree: ${p}`);
  if (problems.length > 0) return problems;

  // Fresh reparse of both source and candidate
  const dbBefore = new FmpDatabase(bufferSource(source));
  const dbAfter = new FmpDatabase(bufferSource(candidate));

  const targetTableId = internal.binding.tableId;
  const allowedFieldSerialIds = new Set<number>(
    internal.binding.operation === 'insert' ? internal.fieldSerialUpdates.map((s) => s.fieldId) : [],
  );
  if (internal.binding.operation !== 'insert' && internal.fieldSerialUpdates.length > 0) {
    problems.push('unexpected field serial updates planned for non-insert');
  }
  if (internal.binding.operation !== 'insert' && internal.admittedRequiredTextExceptions.length > 0) {
    problems.push('unexpected required text exceptions planned for non-insert');
  }
  if (internal.admittedRequiredTextExceptions.length > 1) {
    problems.push('multiple required text exceptions planned on one insert');
  }
  if (internal.admittedRequiredTextExceptions.length > 0 && internal.admittedDuplicatePostings.length > 0) {
    problems.push('combined required text exception and duplicate posting planned on one insert');
  }
  if (internal.binding.operation !== 'update' && internal.admittedUnchangedMissingRequiredTexts.length > 0) {
    problems.push('unexpected unchanged missing required text bindings planned for non-update');
  }
  if (internal.admittedUnchangedMissingRequiredTexts.length > 1) {
    problems.push('multiple unchanged missing required text bindings planned on one update');
  }
  if (internal.binding.operation !== 'update' && internal.admittedUniqueNumberUpdates.length > 0) {
    problems.push('unexpected unique number update bindings planned for non-update');
  }
  if (internal.admittedUniqueNumberUpdates.length > 1) {
    problems.push('multiple unique number update bindings planned on one update');
  }
  if (internal.admittedUniqueNumberUpdates.length > 0 && internal.admittedUnchangedMissingRequiredTexts.length > 0) {
    problems.push('combined unique number update and unchanged missing required text planned on one update');
  }
  if (internal.binding.operation !== 'insert' && internal.admittedFreshTextMemberships.length > 0) {
    problems.push('unexpected fresh text membership bindings planned for non-insert');
  }
  if (internal.binding.operation !== 'update' && internal.admittedAlwaysUpdates.length > 0) {
    problems.push('unexpected always update bindings planned for non-update');
  }
  if (internal.admittedAlwaysUpdates.length > 1) {
    problems.push('multiple always update bindings planned on one update');
  }
  if (internal.admittedAlwaysUpdates.length > 0 && internal.admittedUnchangedMissingRequiredTexts.length > 0) {
    problems.push('combined always update and unchanged missing required text planned on one update');
  }
  if (internal.admittedAlwaysUpdates.length > 0 && internal.admittedUniqueNumberUpdates.length > 0) {
    const firstAlways = internal.admittedAlwaysUpdates[0];
    const firstUnique = internal.admittedUniqueNumberUpdates[0];
    if (
      firstAlways.kind !== 'numeric-self-equivalent' ||
      firstUnique.transition !== 'self-equivalent' ||
      firstAlways.uniqueNumberFieldId !== firstUnique.fieldId
    ) {
      problems.push('incompatible combined always update and unique number update planned');
    }
  }
  if (
    internal.admittedAlwaysUpdates.length > 0 &&
    internal.admittedAlwaysUpdates[0].kind === 'numeric-self-equivalent' &&
    internal.admittedUniqueNumberUpdates.length !== 1
  ) {
    problems.push('always numeric self-equivalent missing paired unique number update binding');
  }
  if (internal.binding.operation !== 'update' && internal.admittedEntryRequiredSpacesUpdates.length > 0) {
    problems.push('unexpected entry required spaces update bindings planned for non-update');
  }
  if (internal.admittedEntryRequiredSpacesUpdates.length > 1) {
    problems.push('multiple entry required spaces update bindings planned on one update');
  }
  if (
    internal.admittedEntryRequiredSpacesUpdates.length > 0 &&
    (internal.admittedAlwaysUpdates.length > 0 ||
      internal.admittedUniqueNumberUpdates.length > 0 ||
      internal.admittedUnchangedMissingRequiredTexts.length > 0 ||
      internal.fieldSerialUpdates.length > 0)
  ) {
    problems.push('incompatible combined entry required spaces update binding planned');
  }

  // Complete catalog, security, and field-definition preservation (permitting ONLY enumerated R6-B k12 changes)
  for (const top of PRESERVED_CATALOG_TOP_PATHS) {
    if (hashChunkStream(dbBefore.file, [top]) !== hashChunkStream(dbAfter.file, [top])) {
      problems.push(`catalog path [${top}] changed unexpectedly`);
    }
  }
  for (const t of dbBefore.schema.tables) {
    if (t.id !== targetTableId || allowedFieldSerialIds.size === 0) {
      if (hashChunkStream(dbBefore.file, [t.id, 3]) !== hashChunkStream(dbAfter.file, [t.id, 3])) {
        problems.push(`field definitions [${t.id},3] changed unexpectedly`);
      }
    } else {
      const catBefore = hashCatalogTableExcludingFieldSerials(dbBefore.file, t.id, allowedFieldSerialIds);
      const catAfter = hashCatalogTableExcludingFieldSerials(dbAfter.file, t.id, allowedFieldSerialIds);
      if (catBefore.count !== catAfter.count || catBefore.sha256 !== catAfter.sha256) {
        problems.push(`field definitions [${t.id},3] changed outside planned field serial k12`);
      }
    }
  }

  // Explicitly verify every planned R6-B field-serial [tableId, 3, 5, fieldId] k12 before/after bytes and exact text decode.
  for (const su of internal.fieldSerialUpdates) {
    const beforeK12 = readFieldSerialK12Chunk(dbBefore.file, su.tableId, su.fieldId);
    const afterK12 = readFieldSerialK12Chunk(dbAfter.file, su.tableId, su.fieldId);
    if (
      beforeK12.count !== 1 ||
      beforeK12.hasLongOrSegment ||
      beforeK12.hasWide ||
      !beforeK12.data ||
      Buffer.from(beforeK12.data).toString('hex') !== su.oldBytesHex
    ) {
      problems.push(`source field serial [${su.tableId},3,5,${su.fieldId}]@12 mismatch`);
    }
    if (
      afterK12.count !== 1 ||
      afterK12.hasLongOrSegment ||
      afterK12.hasWide ||
      !afterK12.data ||
      Buffer.from(afterK12.data).toString('hex') !== su.newBytesHex
    ) {
      problems.push(`candidate field serial [${su.tableId},3,5,${su.fieldId}]@12 bytes mismatch`);
    } else {
      try {
        if (decodeTextExact(afterK12.data) !== su.nextText) {
          problems.push(`candidate field serial [${su.tableId},3,5,${su.fieldId}]@12 decoded text mismatch`);
        }
      } catch {
        problems.push(`candidate field serial [${su.tableId},3,5,${su.fieldId}]@12 undecodable`);
      }
    }
  }

  // Build the exact set of permitted changed index kinds per field for protected-stream verification.
  const changedIndexKindsByField = new Map<number, Set<0 | 1>>();
  for (const ch of internal.indexChanges) {
    let set = changedIndexKindsByField.get(ch.fieldId);
    if (!set) {
      set = new Set<0 | 1>();
      changedIndexKindsByField.set(ch.fieldId, set);
    }
    set.add(ch.kind);
  }

  // Complete protected logical-stream verification across the entire file (survives legitimate B-tree
  // splits/relocations while catching drift in unrelated tables' catalogs/indexes/counters/serials/master-lists,
  // untouched catalog chunks incl. key-252 presence/absence, untouched target-table indexes/counters/records/child-nodes,
  // and target k0/master-list on update).
  const protectedBefore = hashProtectedChunkStream(dbBefore.file, internal, changedIndexKindsByField, allowedFieldSerialIds);
  const protectedAfter = hashProtectedChunkStream(dbAfter.file, internal, changedIndexKindsByField, allowedFieldSerialIds);
  if (protectedBefore.count !== protectedAfter.count || protectedBefore.sha256 !== protectedAfter.sha256) {
    const diffLoc = findFirstProtectedStreamDiff(
      dbBefore.file,
      dbAfter.file,
      internal,
      changedIndexKindsByField,
      allowedFieldSerialIds,
    );
    problems.push(`protected logical stream changed outside enumerated write set (${diffLoc})`);
  }

  // Complete unrelated-table preservation (all rows and key-252 metadata)
  for (const t of dbBefore.schema.tables) {
    if (t.id === targetTableId) continue;
    const beforeRows = [...dbBefore.rawRecords(t.id)];
    const afterRows = [...dbAfter.rawRecords(t.id)];
    if (beforeRows.length !== afterRows.length) {
      problems.push(`unrelated table ${t.id} record count changed`);
      continue;
    }
    for (let i = 0; i < beforeRows.length; i++) {
      const a = beforeRows[i];
      const b = afterRows[i];
      if (
        a.id !== b.id ||
        JSON.stringify([...a.values].sort((x, y) => x[0] - y[0])) !== JSON.stringify([...b.values].sort((x, y) => x[0] - y[0])) ||
        Buffer.from(a.meta ?? []).toString('hex') !== Buffer.from(b.meta ?? []).toString('hex')
      ) {
        problems.push(`unrelated table ${t.id} record ${a.id} changed`);
        break;
      }
    }
  }

  // Target table complete row + key-252 + serial/master-list verification
  const beforeMap = new Map([...dbBefore.rawRecords(targetTableId)].map((r) => [r.id, r]));
  const afterMap = new Map([...dbAfter.rawRecords(targetTableId)].map((r) => [r.id, r]));
  const targetRid = internal.binding.recordId;

  if (internal.binding.operation === 'update') {
    // Explicitly enforce unchanged target table serial [table] k0 and master record list [table, 13] on update.
    const serBefore = readTableSerialChunk(dbBefore.file, targetTableId);
    const serAfter = readTableSerialChunk(dbAfter.file, targetTableId);
    if (
      serBefore.count !== serAfter.count ||
      (serBefore.data === undefined) !== (serAfter.data === undefined) ||
      (serBefore.data && serAfter.data && !Buffer.from(serBefore.data).equals(Buffer.from(serAfter.data)))
    ) {
      problems.push('target table serial [table] k0 changed on update');
    }
    if (hashChunkStream(dbBefore.file, [targetTableId, 13]) !== hashChunkStream(dbAfter.file, [targetTableId, 13])) {
      problems.push('target table master record list [table].13 changed on update');
    }
    if (beforeMap.size !== afterMap.size) problems.push('target table record count changed on update');
    for (const [rid, a] of beforeMap) {
      const b = afterMap.get(rid);
      if (!b) {
        problems.push(`record ${rid} missing after update`);
        continue;
      }
      if (rid !== targetRid) {
        if (
          JSON.stringify([...a.values].sort((x, y) => x[0] - y[0])) !== JSON.stringify([...b.values].sort((x, y) => x[0] - y[0])) ||
          Buffer.from(a.meta ?? []).toString('hex') !== Buffer.from(b.meta ?? []).toString('hex')
        ) {
          problems.push(`unrelated record ${rid} in target table changed`);
        }
        continue;
      }
      // Target record: verify exact key 252
      if (!b.meta) {
        problems.push('target record missing key 252 after update');
      } else {
        try {
          if (decodeSerialKey(b.meta) !== internal.binding.nextRecordModId) {
            problems.push(`target record key 252 mismatch`);
          }
        } catch {
          problems.push('target record key 252 undecodable');
        }
      }
      // Build exact expected field map (preserving untouched fields and repetitions verbatim)
      const expectedValues = new Map<number, string[]>();
      for (const [fid, reps] of a.values) expectedValues.set(fid, [...reps]);
      for (const [fid, val] of internal.writeMap) {
        if (val === null) expectedValues.delete(fid);
        else expectedValues.set(fid, [val]);
      }
      if (
        JSON.stringify([...expectedValues].sort((x, y) => x[0] - y[0])) !==
        JSON.stringify([...b.values].sort((x, y) => x[0] - y[0]))
      ) {
        problems.push('target record values differ from planned write set');
      }
      for (const unchangedMissing of internal.admittedUnchangedMissingRequiredTexts) {
        if (
          internal.writeMap.has(unchangedMissing.fieldId) ||
          a.values.has(unchangedMissing.fieldId) ||
          hasPhysicalFieldChunk(dbBefore.file, targetTableId, targetRid, unchangedMissing.fieldId)
        ) {
          problems.push(`unchanged missing required text field ${unchangedMissing.fieldId} unexpectedly present in source record`);
        }
        if (
          b.values.has(unchangedMissing.fieldId) ||
          hasPhysicalFieldChunk(dbAfter.file, targetTableId, targetRid, unchangedMissing.fieldId)
        ) {
          problems.push(`unchanged missing required text field ${unchangedMissing.fieldId} unexpectedly present in candidate record`);
        }
      }
      for (const uniqueUpd of internal.admittedUniqueNumberUpdates) {
        if (
          internal.binding.expectedRecordModId !== uniqueUpd.expectedRecordModBefore ||
          internal.binding.nextRecordModId !== uniqueUpd.expectedRecordModAfter
        ) {
          problems.push(`unique number update field ${uniqueUpd.fieldId} record mod transition mismatch`);
        }
        const beforeChunk = readDirectFieldChunkState(dbBefore.file, targetTableId, targetRid, uniqueUpd.fieldId);
        if (
          beforeChunk.inlineCount !== 1 ||
          beforeChunk.hasNonInline ||
          beforeChunk.dataHex !== uniqueUpd.oldBytesHex
        ) {
          problems.push(`unique number update field ${uniqueUpd.fieldId} source field bytes mismatch`);
        }
        const afterChunk = readDirectFieldChunkState(dbAfter.file, targetTableId, targetRid, uniqueUpd.fieldId);
        if (uniqueUpd.newBytesHex === null) {
          if (afterChunk.inlineCount !== 0 || afterChunk.hasNonInline || b.values.has(uniqueUpd.fieldId)) {
            problems.push(`unique number update field ${uniqueUpd.fieldId} cleared field unexpectedly present`);
          }
        } else {
          const gotReps = b.values.get(uniqueUpd.fieldId);
          if (
            afterChunk.inlineCount !== 1 ||
            afterChunk.hasNonInline ||
            afterChunk.dataHex !== uniqueUpd.newBytesHex ||
            !gotReps ||
            gotReps.length !== 1 ||
            gotReps[0] !== uniqueUpd.newStoredText
          ) {
            problems.push(`unique number update field ${uniqueUpd.fieldId} candidate field bytes mismatch`);
          }
        }
      }
      for (const alwaysUpd of internal.admittedAlwaysUpdates) {
        if (
          internal.binding.expectedRecordModId !== alwaysUpd.expectedRecordModBefore ||
          internal.binding.nextRecordModId !== alwaysUpd.expectedRecordModAfter
        ) {
          problems.push(`always update field ${alwaysUpd.editedFieldId} record mod transition mismatch`);
        }
        if (
          internal.writeMap.size !== 1 ||
          internal.writeMap.get(alwaysUpd.editedFieldId) !== alwaysUpd.editedNewStoredText
        ) {
          problems.push(`always update field ${alwaysUpd.editedFieldId} write map mismatch`);
        }
        const beforeModChunk = readDirectRecordModChunkState(dbBefore.file, targetTableId, targetRid);
        if (alwaysUpd.expectedModBeforeHex === null) {
          if (beforeModChunk.count !== 0 || beforeModChunk.hasInvalid || a.meta !== undefined) {
            problems.push('always update source key 252 unexpectedly present');
          }
        } else if (
          beforeModChunk.count !== 1 ||
          beforeModChunk.hasInvalid ||
          beforeModChunk.dataHex !== alwaysUpd.expectedModBeforeHex
        ) {
          problems.push('always update source key 252 raw bytes mismatch');
        }
        const afterModChunk = readDirectRecordModChunkState(dbAfter.file, targetTableId, targetRid);
        if (
          afterModChunk.count !== 1 ||
          afterModChunk.hasInvalid ||
          afterModChunk.dataHex !== alwaysUpd.expectedModAfterHex
        ) {
          problems.push('always update candidate key 252 raw bytes mismatch');
        }
        const beforeEditedChunk = readDirectFieldChunkState(
          dbBefore.file,
          targetTableId,
          targetRid,
          alwaysUpd.editedFieldId,
        );
        if (
          beforeEditedChunk.inlineCount !== 1 ||
          beforeEditedChunk.hasNonInline ||
          beforeEditedChunk.dataHex !== alwaysUpd.editedOldBytesHex
        ) {
          problems.push(`always update field ${alwaysUpd.editedFieldId} source bytes mismatch`);
        }
        const afterEditedChunk = readDirectFieldChunkState(
          dbAfter.file,
          targetTableId,
          targetRid,
          alwaysUpd.editedFieldId,
        );
        const gotEditedReps = b.values.get(alwaysUpd.editedFieldId);
        if (
          afterEditedChunk.inlineCount !== 1 ||
          afterEditedChunk.hasNonInline ||
          afterEditedChunk.dataHex !== alwaysUpd.editedNewBytesHex ||
          !gotEditedReps ||
          gotEditedReps.length !== 1 ||
          gotEditedReps[0] !== alwaysUpd.editedNewStoredText
        ) {
          problems.push(`always update field ${alwaysUpd.editedFieldId} candidate bytes mismatch`);
        }
        const beforeReqChunk = readDirectFieldChunkState(
          dbBefore.file,
          targetTableId,
          targetRid,
          alwaysUpd.requiredTextFieldId,
        );
        if (
          beforeReqChunk.inlineCount !== 1 ||
          beforeReqChunk.hasNonInline ||
          beforeReqChunk.dataHex !== alwaysUpd.requiredOldBytesHex
        ) {
          problems.push(`always update required field ${alwaysUpd.requiredTextFieldId} source bytes mismatch`);
        }
        const afterReqChunk = readDirectFieldChunkState(
          dbAfter.file,
          targetTableId,
          targetRid,
          alwaysUpd.requiredTextFieldId,
        );
        const gotReqReps = b.values.get(alwaysUpd.requiredTextFieldId);
        if (
          afterReqChunk.inlineCount !== 1 ||
          afterReqChunk.hasNonInline ||
          afterReqChunk.dataHex !== alwaysUpd.requiredNewBytesHex ||
          !gotReqReps ||
          gotReqReps.length !== 1 ||
          gotReqReps[0] !== alwaysUpd.requiredNewStoredText
        ) {
          problems.push(`always update required field ${alwaysUpd.requiredTextFieldId} candidate bytes mismatch`);
        }
        const beforeNumChunk = readDirectFieldChunkState(
          dbBefore.file,
          targetTableId,
          targetRid,
          alwaysUpd.uniqueNumberFieldId,
        );
        if (
          beforeNumChunk.inlineCount !== 1 ||
          beforeNumChunk.hasNonInline ||
          beforeNumChunk.dataHex !== alwaysUpd.uniqueOldBytesHex
        ) {
          problems.push(`always update unique field ${alwaysUpd.uniqueNumberFieldId} source bytes mismatch`);
        }
        const afterNumChunk = readDirectFieldChunkState(
          dbAfter.file,
          targetTableId,
          targetRid,
          alwaysUpd.uniqueNumberFieldId,
        );
        if (
          afterNumChunk.inlineCount !== 1 ||
          afterNumChunk.hasNonInline ||
          afterNumChunk.dataHex !== alwaysUpd.uniqueNewBytesHex
        ) {
          problems.push(`always update unique field ${alwaysUpd.uniqueNumberFieldId} candidate bytes mismatch`);
        }
      }
      for (const entryReqUpd of internal.admittedEntryRequiredSpacesUpdates) {
        if (
          internal.binding.expectedRecordModId !== entryReqUpd.expectedRecordModBefore ||
          internal.binding.nextRecordModId !== entryReqUpd.expectedRecordModAfter
        ) {
          problems.push(`entry required spaces field ${entryReqUpd.fieldId} record mod transition mismatch`);
        }
        if (
          internal.writeMap.size !== 1 ||
          internal.writeMap.get(entryReqUpd.fieldId) !== entryReqUpd.newStoredText
        ) {
          problems.push(`entry required spaces field ${entryReqUpd.fieldId} write map mismatch`);
        }
        const beforeModChunk = readDirectRecordModChunkState(dbBefore.file, targetTableId, targetRid);
        if (entryReqUpd.expectedModBeforeHex === null) {
          if (beforeModChunk.count !== 0 || beforeModChunk.hasInvalid || a.meta !== undefined) {
            problems.push('entry required spaces source key 252 unexpectedly present');
          }
        } else if (
          beforeModChunk.count !== 1 ||
          beforeModChunk.hasInvalid ||
          beforeModChunk.dataHex !== entryReqUpd.expectedModBeforeHex
        ) {
          problems.push('entry required spaces source key 252 raw bytes mismatch');
        }
        const afterModChunk = readDirectRecordModChunkState(dbAfter.file, targetTableId, targetRid);
        if (
          afterModChunk.count !== 1 ||
          afterModChunk.hasInvalid ||
          afterModChunk.dataHex !== entryReqUpd.expectedModAfterHex
        ) {
          problems.push('entry required spaces candidate key 252 raw bytes mismatch');
        }
        const beforeFieldChunk = readDirectFieldChunkState(
          dbBefore.file,
          targetTableId,
          targetRid,
          entryReqUpd.fieldId,
        );
        if (
          beforeFieldChunk.inlineCount !== 1 ||
          beforeFieldChunk.hasNonInline ||
          beforeFieldChunk.dataHex !== entryReqUpd.oldBytesHex
        ) {
          problems.push(`entry required spaces field ${entryReqUpd.fieldId} source bytes mismatch`);
        }
        const afterFieldChunk = readDirectFieldChunkState(
          dbAfter.file,
          targetTableId,
          targetRid,
          entryReqUpd.fieldId,
        );
        const gotFieldReps = b.values.get(entryReqUpd.fieldId);
        if (
          afterFieldChunk.inlineCount !== 1 ||
          afterFieldChunk.hasNonInline ||
          afterFieldChunk.dataHex !== entryReqUpd.newBytesHex ||
          !gotFieldReps ||
          gotFieldReps.length !== 1 ||
          gotFieldReps[0] !== entryReqUpd.newStoredText
        ) {
          problems.push(`entry required spaces field ${entryReqUpd.fieldId} candidate bytes mismatch`);
        }
        const beforeSerialK12 = readFieldSerialK12Chunk(dbBefore.file, targetTableId, entryReqUpd.serialFieldId);
        const afterSerialK12 = readFieldSerialK12Chunk(dbAfter.file, targetTableId, entryReqUpd.serialFieldId);
        if (
          beforeSerialK12.count !== 1 ||
          beforeSerialK12.hasLongOrSegment ||
          beforeSerialK12.hasWide ||
          !beforeSerialK12.data ||
          Buffer.from(beforeSerialK12.data).toString('hex') !== entryReqUpd.expectedSerialK12Hex ||
          afterSerialK12.count !== 1 ||
          afterSerialK12.hasLongOrSegment ||
          afterSerialK12.hasWide ||
          !afterSerialK12.data ||
          Buffer.from(afterSerialK12.data).toString('hex') !== entryReqUpd.expectedSerialK12Hex
        ) {
          problems.push(`entry required spaces serial field ${entryReqUpd.serialFieldId} k12 changed unexpectedly`);
        }
      }
    }
  } else {
    // Insert verification
    if (afterMap.size !== beforeMap.size + 1 || beforeMap.has(targetRid) || !afterMap.has(targetRid)) {
      problems.push('target table record id set does not equal source plus new recordId');
    }
    for (const [rid, a] of beforeMap) {
      const b = afterMap.get(rid);
      if (
        !b ||
        JSON.stringify([...a.values].sort((x, y) => x[0] - y[0])) !== JSON.stringify([...b.values].sort((x, y) => x[0] - y[0])) ||
        Buffer.from(a.meta ?? []).toString('hex') !== Buffer.from(b.meta ?? []).toString('hex')
      ) {
        problems.push(`existing record ${rid} changed on insert`);
      }
    }
    const inserted = afterMap.get(targetRid);
    if (inserted) {
      if (inserted.meta !== undefined) problems.push('inserted record unexpectedly carries key 252');
      const expectedValues = new Map<number, string[]>();
      for (const [fid, val] of internal.writeMap) {
        if (val !== null && val !== '') expectedValues.set(fid, [val]);
      }
      if (
        JSON.stringify([...expectedValues].sort((x, y) => x[0] - y[0])) !==
        JSON.stringify([...inserted.values].sort((x, y) => x[0] - y[0]))
      ) {
        problems.push('inserted record values differ from planned write set');
      }
      for (const reqEx of internal.admittedRequiredTextExceptions) {
        if (reqEx.mode === 'omitted') {
          if (internal.writeMap.has(reqEx.fieldId) || inserted.values.has(reqEx.fieldId)) {
            problems.push(`omitted required text field ${reqEx.fieldId} unexpectedly present in inserted record`);
          }
          for (const { path, chunk } of dbAfter.file.chunks(undefined, [targetTableId, 5, targetRid])) {
            const isMatchingChunk =
              (path.length === 3 &&
                ((chunk.type === 'kv' && !chunk.wide && chunk.key === reqEx.fieldId) ||
                  (chunk.type === 'segment' && !chunk.wide && chunk.index === reqEx.fieldId))) ||
              (path.length >= 4 && pathInt(path[3]) === reqEx.fieldId);
            if (isMatchingChunk) {
              problems.push(`omitted required text field ${reqEx.fieldId} physically present in inserted record`);
              break;
            }
          }
        } else {
          const gotReps = inserted.values.get(reqEx.fieldId);
          if (
            reqEx.expectedStoredText === null ||
            internal.writeMap.get(reqEx.fieldId) !== reqEx.expectedStoredText ||
            !gotReps ||
            gotReps.length !== 1 ||
            gotReps[0] !== reqEx.expectedStoredText
          ) {
            problems.push(`literal spaces required text field ${reqEx.fieldId} stored value mismatch`);
          }
        }
      }
    }
    // Verify table serial [tableId] k0
    const serialAfter = readTableSerialChunk(dbAfter.file, targetTableId);
    if (serialAfter.count !== 1 || !serialAfter.data) {
      problems.push('table serial [table] k0 missing or duplicated after insert');
    } else {
      try {
        const serVal = decodeSerialKey(serialAfter.data);
        if (serVal !== internal.expectedTableSerialAfter) problems.push('table serial [table] k0 mismatch');
      } catch {
        problems.push('table serial [table] k0 undecodable');
      }
    }
    // Verify master record list [tableId, 13]
    const mlRids = decodeMasterListRids(dbAfter.file, targetTableId);
    const wantRids = [...afterMap.keys()].sort((a, b) => a - b);
    if (!mlRids || JSON.stringify(mlRids) !== JSON.stringify(wantRids)) {
      problems.push('master record list [table].13 mismatch after insert');
    }
  }

  // Complete semantic index verification for EVERY indexed field of the target table
  const targetSchemaTable = dbBefore.schema.tables.find((t) => t.id === targetTableId);
  if (!targetSchemaTable) {
    problems.push('target table missing in schema');
    return problems;
  }
  const changesByField = new Map<number, PlannedIndexChange[]>();
  for (const ch of internal.indexChanges) {
    const list = changesByField.get(ch.fieldId) ?? [];
    list.push(ch);
    changesByField.set(ch.fieldId, list);
  }
  const dupByField = new Map<number, PlannedDuplicatePostingBinding>();
  const reqExByField = new Map<number, PlannedRequiredTextExceptionBinding>();
  const unchangedMissingByField = new Map<number, PlannedUnchangedMissingRequiredTextBinding>();
  const uniqueUpdByField = new Map<number, PlannedUniqueNumberUpdateBinding>();
  const freshTextByField = new Map<number, PlannedFreshTextMembershipBinding>();
  const schemaFieldIdSet = new Set(targetSchemaTable.fields.map((f) => f.id));
  for (const dup of internal.admittedDuplicatePostings) {
    if (!schemaFieldIdSet.has(dup.fieldId) || dupByField.has(dup.fieldId)) {
      problems.push(`field ${dup.fieldId} duplicate posting binding invalid`);
      continue;
    }
    dupByField.set(dup.fieldId, dup);
  }
  for (const reqEx of internal.admittedRequiredTextExceptions) {
    if (!schemaFieldIdSet.has(reqEx.fieldId) || reqExByField.has(reqEx.fieldId)) {
      problems.push(`field ${reqEx.fieldId} required text exception binding invalid`);
      continue;
    }
    reqExByField.set(reqEx.fieldId, reqEx);
  }
  for (const unchangedMissing of internal.admittedUnchangedMissingRequiredTexts) {
    if (!schemaFieldIdSet.has(unchangedMissing.fieldId) || unchangedMissingByField.has(unchangedMissing.fieldId)) {
      problems.push(`field ${unchangedMissing.fieldId} unchanged missing required text binding invalid`);
      continue;
    }
    unchangedMissingByField.set(unchangedMissing.fieldId, unchangedMissing);
  }
  for (const uniqueUpd of internal.admittedUniqueNumberUpdates) {
    if (!schemaFieldIdSet.has(uniqueUpd.fieldId) || uniqueUpdByField.has(uniqueUpd.fieldId)) {
      problems.push(`field ${uniqueUpd.fieldId} unique number update binding invalid`);
      continue;
    }
    uniqueUpdByField.set(uniqueUpd.fieldId, uniqueUpd);
  }
  for (const freshText of internal.admittedFreshTextMemberships) {
    if (!schemaFieldIdSet.has(freshText.fieldId) || freshTextByField.has(freshText.fieldId)) {
      problems.push(`field ${freshText.fieldId} fresh text membership binding invalid`);
      continue;
    }
    freshTextByField.set(freshText.fieldId, freshText);
  }
  let alwaysUpdBinding: PlannedAlwaysUpdateBinding | undefined;
  for (const alwaysUpd of internal.admittedAlwaysUpdates) {
    const distinctIndexedRoles = new Set<number>([
      alwaysUpd.requiredTextFieldId,
      alwaysUpd.uniqueNumberFieldId,
      alwaysUpd.indexedTextFieldId,
    ]);
    if (
      alwaysUpdBinding !== undefined ||
      distinctIndexedRoles.size !== 3 ||
      !schemaFieldIdSet.has(alwaysUpd.editedFieldId) ||
      !schemaFieldIdSet.has(alwaysUpd.requiredTextFieldId) ||
      !schemaFieldIdSet.has(alwaysUpd.uniqueNumberFieldId) ||
      !schemaFieldIdSet.has(alwaysUpd.indexedTextFieldId)
    ) {
      problems.push('always update binding roles invalid');
      continue;
    }
    alwaysUpdBinding = alwaysUpd;
  }
  let entryReqSpacesBinding: PlannedEntryRequiredSpacesUpdateBinding | undefined;
  for (const entryReqUpd of internal.admittedEntryRequiredSpacesUpdates) {
    if (
      entryReqSpacesBinding !== undefined ||
      entryReqUpd.fieldId === entryReqUpd.serialFieldId ||
      !schemaFieldIdSet.has(entryReqUpd.fieldId) ||
      !schemaFieldIdSet.has(entryReqUpd.serialFieldId)
    ) {
      problems.push('entry required spaces binding roles invalid');
      continue;
    }
    entryReqSpacesBinding = entryReqUpd;
  }

  for (const f of targetSchemaTable.fields) {
    const kindsBefore = indexKinds(source, targetTableId, f.id);
    const kindsAfter = indexKinds(candidate, targetTableId, f.id);
    if (kindsBefore.value !== kindsAfter.value || kindsBefore.word !== kindsAfter.word) {
      problems.push(`field ${f.id} index kind presence changed unexpectedly`);
      continue;
    }
    const dup = dupByField.get(f.id);
    const reqEx = reqExByField.get(f.id);
    const unchangedMissing = unchangedMissingByField.get(f.id);
    const uniqueUpd = uniqueUpdByField.get(f.id);
    const freshText = freshTextByField.get(f.id);
    if (!kindsBefore.value && !kindsBefore.word) {
      if (dup) problems.push(`field ${f.id} duplicate value index absent`);
      if (reqEx) problems.push(`field ${f.id} required text exception indexes absent`);
      if (unchangedMissing) problems.push(`field ${f.id} unchanged missing required text indexes absent`);
      if (uniqueUpd) problems.push(`field ${f.id} unique number update value index absent`);
      if (freshText) problems.push(`field ${f.id} fresh text membership indexes absent`);
      if (
        alwaysUpdBinding &&
        (f.id === alwaysUpdBinding.requiredTextFieldId ||
          f.id === alwaysUpdBinding.uniqueNumberFieldId ||
          f.id === alwaysUpdBinding.indexedTextFieldId)
      ) {
        problems.push(`field ${f.id} always update expected indexes absent`);
      }
      if (
        entryReqSpacesBinding &&
        (f.id === entryReqSpacesBinding.fieldId || f.id === entryReqSpacesBinding.serialFieldId)
      ) {
        problems.push(`field ${f.id} entry required spaces expected indexes absent`);
      }
      continue;
    }

    if (uniqueUpd) {
      if (!kindsBefore.value || kindsBefore.word || !kindsAfter.value || kindsAfter.word) {
        problems.push(`field ${f.id} unique number update value index kinds invalid`);
      }
      const fieldChs = changesByField.get(f.id) ?? [];
      if (uniqueUpd.transition === 'self-equivalent') {
        if (fieldChs.length !== 0) {
          problems.push(`field ${f.id} unique number self-equivalent planned index change unexpected`);
        }
      } else if (
        fieldChs.length !== 1 ||
        fieldChs[0].kind !== 0 ||
        fieldChs[0].oldKeyHex !== uniqueUpd.oldKeyHex ||
        fieldChs[0].newKeyHex !== uniqueUpd.newKeyHex
      ) {
        problems.push(`field ${f.id} unique number update planned index change mismatch`);
      }
      const srcComplete = inspectCompleteNumberValueIndex(source, targetTableId, f.id);
      const dstComplete = inspectCompleteNumberValueIndex(candidate, targetTableId, f.id);
      const boundSourceMap = new Map(uniqueUpd.sourceGroups.map((entry) => [entry.keyHex, entry.rids]));
      const boundCandidateMap = new Map(uniqueUpd.expectedCandidateGroups.map((entry) => [entry.keyHex, entry.rids]));
      if (
        !srcComplete.ok ||
        srcComplete.entries !== uniqueUpd.sourceEntries ||
        srcComplete.distinctKeys !== uniqueUpd.sourceDistinctKeys ||
        !verifyGroupsMatchCompleteIndex(srcComplete, boundSourceMap)
      ) {
        problems.push(`field ${f.id} unique number update source index reconciliation mismatch`);
      }
      if (
        !dstComplete.ok ||
        dstComplete.entries !== uniqueUpd.expectedCandidateEntries ||
        dstComplete.distinctKeys !== uniqueUpd.expectedCandidateDistinctKeys ||
        !verifyGroupsMatchCompleteIndex(dstComplete, boundCandidateMap)
      ) {
        problems.push(`field ${f.id} unique number update candidate index reconciliation mismatch`);
      }
      if (srcComplete.ok && dstComplete.ok) {
        if (!isStrictlyOrderedKeyHexes(srcComplete.orderedKeyHexes)) {
          problems.push(`field ${f.id} unique number update source key order not strictly ascending`);
        }
        if (
          !isStrictlyOrderedKeyHexes(dstComplete.orderedKeyHexes) ||
          JSON.stringify(dstComplete.orderedKeyHexes) !== JSON.stringify(uniqueUpd.expectedCandidateKeyOrder)
        ) {
          problems.push(`field ${f.id} unique number update candidate key order mismatch`);
        }
        if (uniqueUpd.transition === 'self-equivalent') {
          for (const sigEntry of uniqueUpd.expectedSurvivorSignatures) {
            const dstSnap = dstComplete.postingsByKey.get(sigEntry.keyHex);
            if (!dstSnap || dstSnap.chunkSignature !== sigEntry.chunkSignature) {
              problems.push(`field ${f.id} unique number self-equivalent posting representation changed`);
              break;
            }
          }
        } else if (uniqueUpd.transition === 'move-to-singleton-bitmap') {
          if (dstComplete.postingsByKey.has(uniqueUpd.oldKeyHex)) {
            problems.push(`field ${f.id} unique number move old key unexpectedly retained`);
          }
          const dstMoved = dstComplete.postingsByKey.get(uniqueUpd.newKeyHex);
          const expectedGroupBase = Math.floor(targetRid / 32) * 32;
          const expectedWordBuf = Buffer.alloc(4);
          expectedWordBuf.writeUInt32BE(
            ((1 << (targetRid - expectedGroupBase)) | (1 << (uniqueUpd.destPeerRid! - expectedGroupBase))) >>> 0,
            0,
          );
          if (
            !dstMoved ||
            dstMoved.representation !== 'bitmap-kv' ||
            dstMoved.bitmapBase !== expectedGroupBase ||
            dstMoved.bitmapWordHex !== expectedWordBuf.toString('hex')
          ) {
            problems.push(`field ${f.id} unique number move bitmap representation mismatch`);
          }
          for (const sigEntry of uniqueUpd.expectedSurvivorSignatures) {
            const dstSnap = dstComplete.postingsByKey.get(sigEntry.keyHex);
            if (!dstSnap || dstSnap.chunkSignature !== sigEntry.chunkSignature) {
              problems.push(`field ${f.id} unique number move survivor posting representation changed`);
              break;
            }
          }
        } else {
          if (dstComplete.postingsByKey.has(uniqueUpd.oldKeyHex)) {
            problems.push(`field ${f.id} unique number clear old key unexpectedly retained`);
          }
          const dstEmpty = dstComplete.postingsByKey.get(uniqueUpd.newKeyHex);
          if (
            !dstEmpty ||
            dstEmpty.representation !== 'singleton-data' ||
            !sameSortedRids(dstEmpty.rids, [targetRid])
          ) {
            problems.push(`field ${f.id} unique number clear empty posting representation mismatch`);
          }
          for (const sigEntry of uniqueUpd.expectedSurvivorSignatures) {
            const dstSnap = dstComplete.postingsByKey.get(sigEntry.keyHex);
            if (!dstSnap || dstSnap.chunkSignature !== sigEntry.chunkSignature) {
              problems.push(`field ${f.id} unique number clear survivor posting representation changed`);
              break;
            }
          }
        }
      }
    }

    if (unchangedMissing) {
      if (!kindsBefore.value || !kindsBefore.word || !kindsAfter.value || !kindsAfter.word) {
        problems.push(`field ${f.id} unchanged missing required text index kinds invalid`);
      }
      if ((changesByField.get(f.id) ?? []).length !== 0) {
        problems.push(`field ${f.id} unchanged missing required text planned index change unexpected`);
      }
    }

    if (alwaysUpdBinding && f.id === alwaysUpdBinding.requiredTextFieldId) {
      let transitionCheck: RequiredTextIndexTransitionCheck = { kind: 'none' };
      if (alwaysUpdBinding.kind === 'required-three-spaces') {
        const reqTrans = alwaysUpdBinding.requiredTransition;
        if (!reqTrans) {
          problems.push(`field ${f.id} always update required three spaces transition missing`);
        } else {
          transitionCheck = {
            kind: 'join-singleton-bitmap',
            oldValKeyHex: reqTrans.oldValKeyHex,
            newValKeyHex: reqTrans.newValKeyHex,
            destValBitmapBase: reqTrans.destValBitmapBase,
            destValBitmapWordHex: reqTrans.destValBitmapWordHex,
            removedWordKeyHex: reqTrans.removedWordKeyHex,
            shrunkWordKeyHex: reqTrans.shrunkWordKeyHex,
            shrunkWordSurvivorRids: reqTrans.shrunkWordSurvivorRids,
            shrunkWordBitmapBase: reqTrans.shrunkWordBitmapBase,
            shrunkWordBitmapWordHex: reqTrans.shrunkWordBitmapWordHex,
          };
        }
      }
      if (alwaysUpdBinding.kind !== 'required-three-spaces' || alwaysUpdBinding.requiredTransition !== null) {
        verifyRequiredTextUpdateIndex(
          source,
          candidate,
          targetTableId,
          f.id,
          targetRid,
          'always update required text',
          kindsBefore,
          kindsAfter,
          changesByField.get(f.id) ?? [],
          {
            sourceReqValueEntries: alwaysUpdBinding.sourceReqValueEntries,
            sourceReqValueDistinctKeys: alwaysUpdBinding.sourceReqValueDistinctKeys,
            expectedCandidateReqValueEntries: alwaysUpdBinding.expectedCandidateReqValueEntries,
            expectedCandidateReqValueDistinctKeys: alwaysUpdBinding.expectedCandidateReqValueDistinctKeys,
            sourceReqWordEntries: alwaysUpdBinding.sourceReqWordEntries,
            sourceReqWordDistinctKeys: alwaysUpdBinding.sourceReqWordDistinctKeys,
            expectedCandidateReqWordEntries: alwaysUpdBinding.expectedCandidateReqWordEntries,
            expectedCandidateReqWordDistinctKeys: alwaysUpdBinding.expectedCandidateReqWordDistinctKeys,
            sourceReqValueGroups: alwaysUpdBinding.sourceReqValueGroups,
            expectedCandidateReqValueGroups: alwaysUpdBinding.expectedCandidateReqValueGroups,
            sourceReqWordGroups: alwaysUpdBinding.sourceReqWordGroups,
            expectedCandidateReqWordGroups: alwaysUpdBinding.expectedCandidateReqWordGroups,
            expectedCandidateReqValueKeyOrder: alwaysUpdBinding.expectedCandidateReqValueKeyOrder,
            expectedCandidateReqWordKeyOrder: alwaysUpdBinding.expectedCandidateReqWordKeyOrder,
            expectedReqValueSurvivorSignatures: alwaysUpdBinding.expectedReqValueSurvivorSignatures,
            expectedReqWordSurvivorSignatures: alwaysUpdBinding.expectedReqWordSurvivorSignatures,
            transition: transitionCheck,
          },
          problems,
        );
      }
    }

    if (alwaysUpdBinding && f.id === alwaysUpdBinding.uniqueNumberFieldId) {
      verifyUnchangedValueOnlyIndex(
        source,
        candidate,
        targetTableId,
        f.id,
        'always update unique number',
        kindsBefore,
        kindsAfter,
        changesByField.get(f.id) ?? [],
        alwaysUpdBinding.sourceUniqueEntries,
        alwaysUpdBinding.sourceUniqueDistinctKeys,
        alwaysUpdBinding.expectedUniqueKeyOrder,
        alwaysUpdBinding.expectedUniqueSignatures,
        alwaysUpdBinding.sourceUniqueGroups,
        problems,
      );
    }

    if (alwaysUpdBinding && f.id === alwaysUpdBinding.indexedTextFieldId) {
      verifyUnchangedValueOnlyIndex(
        source,
        candidate,
        targetTableId,
        f.id,
        'always update indexed control',
        kindsBefore,
        kindsAfter,
        changesByField.get(f.id) ?? [],
        alwaysUpdBinding.sourceIndexedControlEntries,
        alwaysUpdBinding.sourceIndexedControlDistinctKeys,
        alwaysUpdBinding.expectedIndexedControlKeyOrder,
        alwaysUpdBinding.expectedIndexedControlSignatures,
        undefined,
        problems,
      );
    }

    if (entryReqSpacesBinding && f.id === entryReqSpacesBinding.fieldId) {
      verifyRequiredTextUpdateIndex(
        source,
        candidate,
        targetTableId,
        f.id,
        targetRid,
        'entry required spaces update',
        kindsBefore,
        kindsAfter,
        changesByField.get(f.id) ?? [],
        {
          sourceReqValueEntries: entryReqSpacesBinding.sourceReqValueEntries,
          sourceReqValueDistinctKeys: entryReqSpacesBinding.sourceReqValueDistinctKeys,
          expectedCandidateReqValueEntries: entryReqSpacesBinding.expectedCandidateReqValueEntries,
          expectedCandidateReqValueDistinctKeys: entryReqSpacesBinding.expectedCandidateReqValueDistinctKeys,
          sourceReqWordEntries: entryReqSpacesBinding.sourceReqWordEntries,
          sourceReqWordDistinctKeys: entryReqSpacesBinding.sourceReqWordDistinctKeys,
          expectedCandidateReqWordEntries: entryReqSpacesBinding.expectedCandidateReqWordEntries,
          expectedCandidateReqWordDistinctKeys: entryReqSpacesBinding.expectedCandidateReqWordDistinctKeys,
          sourceReqValueGroups: entryReqSpacesBinding.sourceReqValueGroups,
          expectedCandidateReqValueGroups: entryReqSpacesBinding.expectedCandidateReqValueGroups,
          sourceReqWordGroups: entryReqSpacesBinding.sourceReqWordGroups,
          expectedCandidateReqWordGroups: entryReqSpacesBinding.expectedCandidateReqWordGroups,
          expectedCandidateReqValueKeyOrder: entryReqSpacesBinding.expectedCandidateReqValueKeyOrder,
          expectedCandidateReqWordKeyOrder: entryReqSpacesBinding.expectedCandidateReqWordKeyOrder,
          expectedReqValueSurvivorSignatures: entryReqSpacesBinding.expectedReqValueSurvivorSignatures,
          expectedReqWordSurvivorSignatures: entryReqSpacesBinding.expectedReqWordSurvivorSignatures,
          transition: {
            kind: 'new-singleton',
            oldValKeyHex: entryReqSpacesBinding.oldValKeyHex,
            newValKeyHex: entryReqSpacesBinding.newValKeyHex,
            removedWordKeyHex: entryReqSpacesBinding.removedWordKeyHex,
            shrunkWordKeyHex: entryReqSpacesBinding.shrunkWordKeyHex,
            shrunkWordSurvivorRids: entryReqSpacesBinding.shrunkWordSurvivorRids,
            shrunkWordBitmapBase: entryReqSpacesBinding.shrunkWordBitmapBase,
            shrunkWordBitmapWordHex: entryReqSpacesBinding.shrunkWordBitmapWordHex,
          },
        },
        problems,
      );
    }

    if (entryReqSpacesBinding && f.id === entryReqSpacesBinding.serialFieldId) {
      verifyUnchangedValueOnlyIndex(
        source,
        candidate,
        targetTableId,
        f.id,
        'entry required spaces serial',
        kindsBefore,
        kindsAfter,
        changesByField.get(f.id) ?? [],
        entryReqSpacesBinding.sourceSerialEntries,
        entryReqSpacesBinding.sourceSerialDistinctKeys,
        entryReqSpacesBinding.expectedSerialKeyOrder,
        entryReqSpacesBinding.expectedSerialSignatures,
        undefined,
        problems,
      );
    }

    if (reqEx) {
      if (!kindsBefore.value || !kindsBefore.word || !kindsAfter.value || !kindsAfter.word) {
        problems.push(`field ${f.id} required text exception index kinds invalid`);
      }
      const fieldChs = changesByField.get(f.id) ?? [];
      if (
        fieldChs.length !== 1 ||
        fieldChs[0].kind !== 0 ||
        fieldChs[0].oldKeyHex !== null ||
        fieldChs[0].newKeyHex !== reqEx.expectedValueKeyHex
      ) {
        problems.push(`field ${f.id} required text exception planned index change mismatch`);
      }
    }

    if (dup) {
      if (!kindsBefore.value || kindsBefore.word || !kindsAfter.value || kindsAfter.word) {
        problems.push(`field ${f.id} duplicate value index kinds invalid`);
      }
      const fieldChs = changesByField.get(f.id) ?? [];
      if (
        fieldChs.length !== 1 ||
        fieldChs[0].kind !== 0 ||
        fieldChs[0].oldKeyHex !== null ||
        fieldChs[0].newKeyHex !== dup.keyHex
      ) {
        problems.push(`field ${f.id} duplicate planned index change mismatch`);
      }
      if (dup.priorRids.includes(targetRid)) {
        problems.push(`field ${f.id} duplicate target rid already present`);
      }
      const srcCheck = inspectExactNumberValueIndex(source, targetTableId, f.id, dup.keyHex, dup.priorRids);
      if (!srcCheck.ok || srcCheck.entries !== dup.priorEntries || srcCheck.distinctKeys !== dup.priorDistinctKeys) {
        problems.push(`field ${f.id} duplicate source posting mismatch`);
      }
      const wantAfterRids = [...dup.priorRids, targetRid].sort((a, b) => a - b);
      const dstCheck = inspectExactNumberValueIndex(candidate, targetTableId, f.id, dup.keyHex, wantAfterRids);
      if (
        !dstCheck.ok ||
        dstCheck.entries !== dup.priorEntries + 1 ||
        dstCheck.distinctKeys !== dup.priorDistinctKeys
      ) {
        problems.push(`field ${f.id} duplicate candidate posting mismatch`);
      }
    }

    const expectedIdx = semanticIndex(source, targetTableId, f.id);
    const actualIdx = semanticIndex(candidate, targetTableId, f.id);
    if (freshText) {
      if (
        !kindsBefore.value ||
        !kindsAfter.value ||
        kindsBefore.word !== freshText.expectWordIndex ||
        kindsAfter.word !== freshText.expectWordIndex
      ) {
        problems.push(`field ${f.id} fresh text membership index kinds invalid`);
      }
      const fieldChs = changesByField.get(f.id) ?? [];
      const valChs = fieldChs.filter((change) => change.kind === 0);
      const wordChs = fieldChs.filter((change) => change.kind === 1);
      if (
        valChs.length !== 1 ||
        valChs[0].oldKeyHex !== null ||
        valChs[0].newKeyHex !== freshText.expectedValueKeyHex ||
        wordChs.length !== freshText.expectedWordKeyHexes.length ||
        wordChs.some((change) => change.oldKeyHex !== null || change.newKeyHex === null) ||
        JSON.stringify(wordChs.map((change) => change.newKeyHex!).sort()) !== JSON.stringify(freshText.expectedWordKeyHexes)
      ) {
        problems.push(`field ${f.id} fresh text membership planned index changes mismatch`);
      }
      if (freshText.expectWordIndex) {
        const srcTextCheck = inspectExactTextValueWordIndex(source, targetTableId, f.id);
        const dstTextCheck = inspectExactTextValueWordIndex(candidate, targetTableId, f.id);
        if (!srcTextCheck.ok) {
          problems.push(`field ${f.id} fresh text membership source index integrity mismatch`);
        }
        if (!dstTextCheck.ok) {
          problems.push(`field ${f.id} fresh text membership candidate index integrity mismatch`);
        }
        if (srcTextCheck.ok && dstTextCheck.ok) {
          for (const postingRids of srcTextCheck.valuePostings.values()) {
            if (postingRids.includes(targetRid)) {
              problems.push(`field ${f.id} fresh text membership target rid already present in source value posting`);
              break;
            }
          }
          for (const postingRids of srcTextCheck.wordPostings.values()) {
            if (postingRids.includes(targetRid)) {
              problems.push(`field ${f.id} fresh text membership target rid already present in source word posting`);
              break;
            }
          }
          const actualCandidateValKeys: string[] = [];
          for (const [postingKeyHex, postingRids] of dstTextCheck.valuePostings) {
            if (postingRids.includes(targetRid)) actualCandidateValKeys.push(postingKeyHex);
          }
          const actualCandidateWordKeys: string[] = [];
          for (const [postingKeyHex, postingRids] of dstTextCheck.wordPostings) {
            if (postingRids.includes(targetRid)) actualCandidateWordKeys.push(postingKeyHex);
          }
          actualCandidateWordKeys.sort();
          if (
            actualCandidateValKeys.length !== 1 ||
            actualCandidateValKeys[0] !== freshText.expectedValueKeyHex ||
            JSON.stringify(actualCandidateWordKeys) !== JSON.stringify(freshText.expectedWordKeyHexes)
          ) {
            problems.push(`field ${f.id} fresh text membership candidate memberships mismatch`);
          }
          const expectedValDistinctDelta = srcTextCheck.valuePostings.has(freshText.expectedValueKeyHex) ? 0 : 1;
          let expectedWordDistinctDelta = 0;
          for (const wordKeyHex of freshText.expectedWordKeyHexes) {
            if (!srcTextCheck.wordPostings.has(wordKeyHex)) expectedWordDistinctDelta++;
          }
          if (
            dstTextCheck.valueEntries !== srcTextCheck.valueEntries + 1 ||
            dstTextCheck.valueDistinctKeys !== srcTextCheck.valueDistinctKeys + expectedValDistinctDelta ||
            dstTextCheck.wordEntries !== srcTextCheck.wordEntries + freshText.expectedWordKeyHexes.length ||
            dstTextCheck.wordDistinctKeys !== srcTextCheck.wordDistinctKeys + expectedWordDistinctDelta
          ) {
            problems.push(`field ${f.id} fresh text membership reconciled counter delta mismatch`);
          }
        }
      } else {
        const srcValCheck = inspectCompleteNumberValueIndex(source, targetTableId, f.id);
        const dstValCheck = inspectCompleteNumberValueIndex(candidate, targetTableId, f.id);
        if (!srcValCheck.ok) {
          problems.push(`field ${f.id} fresh text membership source value index integrity mismatch`);
        }
        if (!dstValCheck.ok) {
          problems.push(`field ${f.id} fresh text membership candidate value index integrity mismatch`);
        }
        if (srcValCheck.ok && dstValCheck.ok) {
          for (const postingSnap of srcValCheck.postingsByKey.values()) {
            if (postingSnap.rids.includes(targetRid)) {
              problems.push(`field ${f.id} fresh text membership target rid already present in source value posting`);
              break;
            }
          }
          const actualCandidateValKeys: string[] = [];
          for (const [postingKeyHex, postingSnap] of dstValCheck.postingsByKey) {
            if (postingSnap.rids.includes(targetRid)) actualCandidateValKeys.push(postingKeyHex);
          }
          if (actualCandidateValKeys.length !== 1 || actualCandidateValKeys[0] !== freshText.expectedValueKeyHex) {
            problems.push(`field ${f.id} fresh text membership candidate value memberships mismatch`);
          }
          const expectedValDistinctDelta = srcValCheck.postingsByKey.has(freshText.expectedValueKeyHex) ? 0 : 1;
          if (
            dstValCheck.entries !== srcValCheck.entries + 1 ||
            dstValCheck.distinctKeys !== srcValCheck.distinctKeys + expectedValDistinctDelta
          ) {
            problems.push(`field ${f.id} fresh text membership reconciled value counter delta mismatch`);
          }
        }
      }
      for (const [postingKey, postingRids] of expectedIdx) {
        if (!postingKey.startsWith('0.') && !postingKey.startsWith('1.')) continue;
        if (postingRids.includes(targetRid)) {
          problems.push(`field ${f.id} fresh text membership target rid already present in source semantic posting`);
          break;
        }
      }
      const expectedSemKeysForRid = new Set<string>([
        `0.${freshText.expectedValueKeyHex}`,
        ...freshText.expectedWordKeyHexes.map((wordKeyHex) => `1.${wordKeyHex}`),
      ]);
      const actualSemKeysForRid: string[] = [];
      for (const [postingKey, postingRids] of actualIdx) {
        if (!postingKey.startsWith('0.') && !postingKey.startsWith('1.')) continue;
        if (postingRids.includes(targetRid)) actualSemKeysForRid.push(postingKey);
      }
      actualSemKeysForRid.sort();
      const sortedExpectedSemKeys = [...expectedSemKeysForRid].sort();
      if (JSON.stringify(actualSemKeysForRid) !== JSON.stringify(sortedExpectedSemKeys)) {
        problems.push(`field ${f.id} fresh text membership candidate semantic memberships mismatch`);
      }
    }
    if (reqEx) {
      if (reqEx.reconcileSourceCounts) {
        const srcIdxCheck = inspectExactTextValueWordIndex(source, targetTableId, f.id);
        const dstIdxCheck = inspectExactTextValueWordIndex(candidate, targetTableId, f.id);
        if (!srcIdxCheck.ok) {
          problems.push(`field ${f.id} required text exception source index integrity mismatch`);
        }
        if (!dstIdxCheck.ok) {
          problems.push(`field ${f.id} required text exception candidate index integrity mismatch`);
        }
        if (srcIdxCheck.ok && dstIdxCheck.ok) {
          for (const postingRids of srcIdxCheck.valuePostings.values()) {
            if (postingRids.includes(targetRid)) {
              problems.push(`field ${f.id} required text exception target rid already present in source value posting`);
              break;
            }
          }
          for (const postingRids of srcIdxCheck.wordPostings.values()) {
            if (postingRids.includes(targetRid)) {
              problems.push(`field ${f.id} required text exception target rid already present in source word posting`);
              break;
            }
          }
          const priorKeyRids = srcIdxCheck.valuePostings.get(reqEx.expectedValueKeyHex) ?? [];
          const expectedValueDistinctDelta = srcIdxCheck.valuePostings.has(reqEx.expectedValueKeyHex) ? 0 : 1;
          const wantExactRids = [...priorKeyRids, targetRid].sort((leftRid, rightRid) => leftRid - rightRid);
          const dstKeyRids = dstIdxCheck.valuePostings.get(reqEx.expectedValueKeyHex);
          if (
            dstIdxCheck.valueEntries !== srcIdxCheck.valueEntries + 1 ||
            dstIdxCheck.valueDistinctKeys !== srcIdxCheck.valueDistinctKeys + expectedValueDistinctDelta ||
            dstIdxCheck.wordEntries !== srcIdxCheck.wordEntries ||
            dstIdxCheck.wordDistinctKeys !== srcIdxCheck.wordDistinctKeys ||
            !dstKeyRids ||
            !sameSortedRids(dstKeyRids, wantExactRids)
          ) {
            problems.push(`field ${f.id} required text exception reconciled index delta mismatch`);
          }
          for (const [postingKeyHex, postingRids] of dstIdxCheck.valuePostings) {
            if (postingKeyHex === reqEx.expectedValueKeyHex) continue;
            if (postingRids.includes(targetRid)) {
              problems.push(`field ${f.id} required text exception target rid present in unexpected candidate value posting`);
              break;
            }
          }
          for (const postingRids of dstIdxCheck.wordPostings.values()) {
            if (postingRids.includes(targetRid)) {
              problems.push(`field ${f.id} required text exception target rid present in unexpected candidate word posting`);
              break;
            }
          }
        }
      }
      const targetValKey = `0.${reqEx.expectedValueKeyHex}`;
      for (const [postingKey, rids] of expectedIdx) {
        if (!postingKey.startsWith('0.') && !postingKey.startsWith('1.')) continue;
        if (rids.includes(targetRid)) {
          problems.push(`field ${f.id} required text exception target rid already present in source posting`);
          break;
        }
      }
      for (const [postingKey, rids] of actualIdx) {
        if (!postingKey.startsWith('0.') && !postingKey.startsWith('1.')) continue;
        if (postingKey === targetValKey) continue;
        if (rids.includes(targetRid)) {
          problems.push(`field ${f.id} required text exception target rid present in unexpected candidate posting`);
          break;
        }
      }
      const priorRids = expectedIdx.get(targetValKey) ?? [];
      const wantAfterRids = [...priorRids, targetRid].sort((a, b) => a - b);
      const gotAfterRids = actualIdx.get(targetValKey);
      if (!gotAfterRids || !sameSortedRids(gotAfterRids, wantAfterRids)) {
        problems.push(`field ${f.id} required text exception value posting mismatch`);
      }
      const srcWordCtr = expectedIdx.get('kv17');
      const dstWordCtr = actualIdx.get('kv17');
      if (!srcWordCtr || !dstWordCtr || JSON.stringify(srcWordCtr) !== JSON.stringify(dstWordCtr)) {
        problems.push(`field ${f.id} required text exception word counter changed`);
      }
    }
    if (unchangedMissing) {
      const srcIdxCheck = inspectExactTextValueWordIndex(source, targetTableId, f.id);
      const dstIdxCheck = inspectExactTextValueWordIndex(candidate, targetTableId, f.id);
      if (!srcIdxCheck.ok) {
        problems.push(`field ${f.id} unchanged missing required text source index integrity mismatch`);
      }
      if (!dstIdxCheck.ok) {
        problems.push(`field ${f.id} unchanged missing required text candidate index integrity mismatch`);
      }
      if (srcIdxCheck.ok && dstIdxCheck.ok) {
        const srcEmptyRids = srcIdxCheck.valuePostings.get(unchangedMissing.expectedValueKeyHex);
        const dstEmptyRids = dstIdxCheck.valuePostings.get(unchangedMissing.expectedValueKeyHex);
        let srcTargetCount = 0;
        if (srcEmptyRids) {
          for (const memberRid of srcEmptyRids) {
            if (memberRid === targetRid) srcTargetCount++;
          }
        }
        if (!srcEmptyRids || srcTargetCount !== 1) {
          problems.push(`field ${f.id} unchanged missing required text source empty value posting count invalid`);
        } else if (!dstEmptyRids || !sameSortedRids(dstEmptyRids, srcEmptyRids)) {
          problems.push(`field ${f.id} unchanged missing required text candidate empty value posting integrity mismatch`);
        }
        for (const [postingKeyHex, postingRids] of srcIdxCheck.valuePostings) {
          if (postingKeyHex === unchangedMissing.expectedValueKeyHex) continue;
          if (postingRids.includes(targetRid)) {
            problems.push(`field ${f.id} unchanged missing required text target rid present in unexpected source value posting`);
            break;
          }
        }
        for (const postingRids of srcIdxCheck.wordPostings.values()) {
          if (postingRids.includes(targetRid)) {
            problems.push(`field ${f.id} unchanged missing required text target rid present in unexpected source word posting`);
            break;
          }
        }
        for (const [postingKeyHex, postingRids] of dstIdxCheck.valuePostings) {
          if (postingKeyHex === unchangedMissing.expectedValueKeyHex) continue;
          if (postingRids.includes(targetRid)) {
            problems.push(`field ${f.id} unchanged missing required text target rid present in unexpected candidate value posting`);
            break;
          }
        }
        for (const postingRids of dstIdxCheck.wordPostings.values()) {
          if (postingRids.includes(targetRid)) {
            problems.push(`field ${f.id} unchanged missing required text target rid present in unexpected candidate word posting`);
            break;
          }
        }
        if (
          dstIdxCheck.valueEntries !== srcIdxCheck.valueEntries ||
          dstIdxCheck.valueDistinctKeys !== srcIdxCheck.valueDistinctKeys ||
          dstIdxCheck.wordEntries !== srcIdxCheck.wordEntries ||
          dstIdxCheck.wordDistinctKeys !== srcIdxCheck.wordDistinctKeys
        ) {
          problems.push(`field ${f.id} unchanged missing required text reconciled index counter mismatch`);
        }
      }
      const targetValKey = `0.${unchangedMissing.expectedValueKeyHex}`;
      const sourceValRids = expectedIdx.get(targetValKey);
      const candidateValRids = actualIdx.get(targetValKey);
      if (!sourceValRids || !sourceValRids.includes(targetRid) || sourceValRids.includes(-1)) {
        problems.push(`field ${f.id} unchanged missing required text source empty value posting missing`);
      } else if (!candidateValRids || !sameSortedRids(candidateValRids, sourceValRids)) {
        problems.push(`field ${f.id} unchanged missing required text candidate empty value posting mismatch`);
      }
      for (const [postingKey, rids] of expectedIdx) {
        if (!postingKey.startsWith('0.') && !postingKey.startsWith('1.')) continue;
        if (postingKey === targetValKey) continue;
        if (rids.includes(targetRid)) {
          problems.push(`field ${f.id} unchanged missing required text target rid present in unexpected source posting`);
          break;
        }
      }
      for (const [postingKey, rids] of actualIdx) {
        if (!postingKey.startsWith('0.') && !postingKey.startsWith('1.')) continue;
        if (postingKey === targetValKey) continue;
        if (rids.includes(targetRid)) {
          problems.push(`field ${f.id} unchanged missing required text target rid present in unexpected candidate posting`);
          break;
        }
      }
      const srcValCtr = expectedIdx.get('kv16');
      const dstValCtr = actualIdx.get('kv16');
      if (!srcValCtr || !dstValCtr || JSON.stringify(srcValCtr) !== JSON.stringify(dstValCtr)) {
        problems.push(`field ${f.id} unchanged missing required text value counter changed`);
      }
      const srcWordCtr = expectedIdx.get('kv17');
      const dstWordCtr = actualIdx.get('kv17');
      if (!srcWordCtr || !dstWordCtr || JSON.stringify(srcWordCtr) !== JSON.stringify(dstWordCtr)) {
        problems.push(`field ${f.id} unchanged missing required text word counter changed`);
      }
    }
    for (const ch of changesByField.get(f.id) ?? []) {
      const counterKey = ch.kind === 0 ? 'kv16' : 'kv17';
      const ctr = expectedIdx.get(counterKey) ? [...expectedIdx.get(counterKey)!] : [0, 0];
      let entries = ctr[0];
      let keys = ctr[1];

      if (ch.oldKeyHex !== null) {
        const k = `${ch.kind}.${ch.oldKeyHex}`;
        const set = new Set(expectedIdx.get(k) ?? []);
        set.delete(targetRid);
        if (set.size > 0) expectedIdx.set(k, [...set].sort((a, b) => a - b));
        else {
          expectedIdx.delete(k);
          keys -= 1;
        }
        if (ch.newKeyHex === null) entries -= 1;
      }
      if (ch.newKeyHex !== null) {
        const k = `${ch.kind}.${ch.newKeyHex}`;
        const existed = expectedIdx.has(k);
        if (dup && ch.kind === 0 && ch.newKeyHex === dup.keyHex && !existed) {
          problems.push(`field ${f.id} duplicate key missing in source`);
        }
        const set = new Set(expectedIdx.get(k) ?? []);
        set.add(targetRid);
        expectedIdx.set(k, [...set].sort((a, b) => a - b));
        if (!existed) keys += 1;
        if (ch.oldKeyHex === null) entries += 1;
      }
      expectedIdx.set(counterKey, [entries, keys]);
    }

    const ek = [...expectedIdx.keys()].sort();
    const ak = [...actualIdx.keys()].sort();
    if (JSON.stringify(ek) !== JSON.stringify(ak)) {
      problems.push(`field ${f.id} index key set differs from expected write set`);
    } else {
      for (const k of ek) {
        if (JSON.stringify(expectedIdx.get(k)) !== JSON.stringify(actualIdx.get(k))) {
          problems.push(`field ${f.id} index entry ${k} differs from expected write set`);
          break;
        }
      }
    }
  }

  return problems;
}

function verifyDeletePlanReconciliation(
  source: Buffer,
  candidate: Buffer,
  dirtyBlocks: readonly number[],
  report: DeleteReport,
  internal: InternalPlanRecord,
): string[] {
  const problems: string[] = [];
  if (candidate.length !== source.length || blockCountOf(candidate) !== blockCountOf(source)) {
    problems.push('delete-file-grew');
  }
  if (report.recordId !== internal.binding.recordId) {
    problems.push('delete-report-record-id-mismatch');
  }
  if (report.indexes.length !== internal.indexChanges.length) {
    problems.push('delete-report-index-count-mismatch');
  } else {
    for (let i = 0; i < internal.indexChanges.length; i++) {
      const planned = internal.indexChanges[i];
      const actual = report.indexes[i];
      if (
        planned.oldKeyHex === null ||
        planned.newKeyHex !== null ||
        actual.oldKey !== planned.oldKeyHex ||
        actual.newKey !== ''
      ) {
        problems.push('delete-report-index-plan-mismatch');
        break;
      }
    }
  }
  const totalBlocks = blockCountOf(candidate);
  if (dirtyBlocks.length === 0) {
    problems.push('delete-dirty-blocks-empty');
  } else {
    let prev = -1;
    for (const b of dirtyBlocks) {
      if (!Number.isSafeInteger(b) || b <= 0 || b > totalBlocks || b === 2 || b <= prev) {
        problems.push('delete-dirty-blocks-invalid');
        break;
      }
      prev = b;
    }
  }
  if (fileSeq(candidate) !== report.fileSeq || report.fileSeq <= fileSeq(source)) {
    problems.push('delete-file-seq-mismatch');
  }
  const v = verifyDeleteCandidate(source, candidate, {
    tableId: internal.binding.tableId,
    recordId: internal.binding.recordId,
    recordModId: internal.binding.expectedRecordModId!,
  });
  if (!v.ok) {
    problems.push(v.code);
    return problems;
  }

  const targetTableId = internal.binding.tableId;
  const targetRid = internal.binding.recordId;
  const dbBefore = new FmpDatabase(bufferSource(source));
  const dbAfter = new FmpDatabase(bufferSource(candidate));
  const serAfter = readTableSerialChunk(dbAfter.file, targetTableId);
  if (serAfter.count !== 1 || !serAfter.data) {
    problems.push('delete-table-serial-missing');
  } else {
    try {
      const afterVal = decodeSerialKey(serAfter.data);
      if (internal.expectedTableSerialAfter === null || afterVal !== internal.expectedTableSerialAfter) {
        problems.push('delete-table-serial-changed');
      }
    } catch {
      problems.push('delete-table-serial-undecodable');
    }
  }

  const targetSchemaTable = dbBefore.schema.tables.find((t) => t.id === targetTableId);
  if (!targetSchemaTable) {
    problems.push('target-table-missing');
    return problems;
  }
  const knownFieldIds = new Set(targetSchemaTable.fields.map((f) => f.id));
  const changesByField = new Map<number, PlannedIndexChange[]>();
  for (const ch of internal.indexChanges) {
    if (!knownFieldIds.has(ch.fieldId)) {
      problems.push('delete-planned-index-unknown-field');
      continue;
    }
    const list = changesByField.get(ch.fieldId) ?? [];
    list.push(ch);
    changesByField.set(ch.fieldId, list);
  }

  for (const f of targetSchemaTable.fields) {
    const kindsBefore = indexKinds(source, targetTableId, f.id);
    const kindsAfter = indexKinds(candidate, targetTableId, f.id);
    if (kindsBefore.value !== kindsAfter.value || kindsBefore.word !== kindsAfter.word) {
      problems.push(`delete-field-index-kind-changed:${f.id}`);
      continue;
    }
    if (!kindsBefore.value && !kindsBefore.word) {
      if ((changesByField.get(f.id)?.length ?? 0) > 0) {
        problems.push(`delete-planned-index-on-unindexed-field:${f.id}`);
      }
      continue;
    }

    const expectedIdx = semanticIndex(source, targetTableId, f.id);
    const actualIdx = semanticIndex(candidate, targetTableId, f.id);
    for (const ch of changesByField.get(f.id) ?? []) {
      if (ch.oldKeyHex === null || ch.newKeyHex !== null) {
        problems.push(`delete-planned-index-shape-invalid:${f.id}`);
        break;
      }
      const counterKey = ch.kind === 0 ? 'kv16' : 'kv17';
      const ctr = expectedIdx.get(counterKey) ? [...expectedIdx.get(counterKey)!] : [0, 0];
      let entries = ctr[0];
      let keys = ctr[1];
      const k = `${ch.kind}.${ch.oldKeyHex}`;
      const set = new Set(expectedIdx.get(k) ?? []);
      if (!set.has(targetRid)) {
        problems.push(`delete-planned-index-key-missing:${f.id}`);
        break;
      }
      set.delete(targetRid);
      if (set.size > 0) {
        expectedIdx.set(k, [...set].sort((a, b) => a - b));
      } else {
        expectedIdx.delete(k);
        keys -= 1;
      }
      entries -= 1;
      expectedIdx.set(counterKey, [entries, keys]);
    }

    const ek = [...expectedIdx.keys()].sort();
    const ak = [...actualIdx.keys()].sort();
    if (JSON.stringify(ek) !== JSON.stringify(ak)) {
      problems.push(`delete-index-key-set-mismatch:${f.id}`);
    } else {
      for (const k of ek) {
        if (JSON.stringify(expectedIdx.get(k)) !== JSON.stringify(actualIdx.get(k))) {
          problems.push(`delete-index-entry-mismatch:${f.id}`);
          break;
        }
      }
    }
  }

  return problems;
}

/**
 * R6-A private candidate builder.
 * - Verifies `preparedWrite` was constructed internally by `planWrite` (rejects forged/JSON plans).
 * - Verifies `source` SHA-256 matches the plan's bound generation digest.
 * - Copies `source` to an owned buffer before any low-level call, applies all computed effects without
 *   manufacturing `dependents:'caller-supplied'` or `researchCandidate`, then reparses and verifies
 *   the complete expected write set. Discards the private candidate on any failure; `source` is never mutated.
 */
export function buildCandidate(
  source: Buffer,
  preparedWrite: PreparedWrite,
  opts?: { earKey?: string },
): CandidateResult {
  if (!Buffer.isBuffer(source) || utilTypes.isProxy(source)) {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'invalid-source-buffer',
      publicationGate: 'closed',
      profileId: R6_A_PROFILE_ID,
    };
  }
  if (!preparedWrite || typeof preparedWrite !== 'object') {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'untrusted-or-forged-plan',
      publicationGate: 'closed',
      profileId: R6_A_PROFILE_ID,
    };
  }

  const internal = PLAN_REGISTRY.get(preparedWrite);
  if (!internal) {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'untrusted-or-forged-plan',
      publicationGate: 'closed',
      profileId: R6_A_PROFILE_ID,
    };
  }

  // Revalidate originating snapshot authority, non-retired current generation, catalog digest, and
  // write-policy admission immediately before cloning/editing, even if caller still holds old bytes.
  const snap = internal.snapshot;
  if (snap.isRetired) {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'stale-generation',
      detailCode: 'snapshot-retired',
      publicationGate: 'closed',
      profileId: internal.profileId,
      planId: internal.planId,
    };
  }
  if (
    snap.database !== internal.binding.database ||
    snap.generation.seq !== internal.expectedGenerationSeq ||
    snap.generation.sha256 !== internal.expectedGenerationSha256 ||
    snap.generation.token !== internal.expectedGenerationToken
  ) {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'stale-generation',
      detailCode: 'generation-binding-mismatch',
      publicationGate: 'closed',
      profileId: internal.profileId,
      planId: internal.planId,
    };
  }
  try {
    const liveCatalog = snap.writeCatalog();
    if (liveCatalog.catalogDigest !== internal.binding.catalogDigest) {
      return {
        ok: false,
        kind: 'candidate-failed',
        category: 'candidate-build-failed',
        code: 'stale-generation',
        detailCode: 'catalog-digest-mismatch',
        publicationGate: 'closed',
        profileId: internal.profileId,
        planId: internal.planId,
      };
    }
    const reauth = authorizeWritePolicy(snap, internal.principal, internal.authOp, internal.binding.tableId);
    if (reauth.effect !== 'allow') {
      return {
        ok: false,
        kind: 'candidate-failed',
        category: 'candidate-build-failed',
        code: 'stale-or-revoked-authorization',
        detailCode: reauth.reason,
        publicationGate: 'closed',
        profileId: internal.profileId,
        planId: internal.planId,
      };
    }
  } catch {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'stale-generation',
      detailCode: 'snapshot-closed',
      publicationGate: 'closed',
      profileId: internal.profileId,
      planId: internal.planId,
    };
  }

  if (sha256Buf(source) !== internal.binding.sourceSha256) {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'source-digest-mismatch',
      publicationGate: 'closed',
      profileId: internal.profileId,
      planId: internal.planId,
    };
  }

  let earCtx: EarWriteContext;
  try {
    earCtx = unwrapEarForWrite(source, opts?.earKey);
  } catch (err) {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'ear-unwrap-failed',
      detailCode: err instanceof Error ? err.message : 'ear-unwrap-error',
      publicationGate: 'closed',
      profileId: internal.profileId,
      planId: internal.planId,
    };
  }
  const plainSource = earCtx.plainBytes;

  // Always clone source into a fresh owned buffer before any low-level native call.
  const owned = Buffer.from(plainSource);
  let candidate: Buffer;
  let dirtyBlocks: number[];
  let newBlocks: number[];
  let outSeq: number;
  let deleteReport: DeleteReport | undefined;

  if (internal.binding.operation === 'delete') {
    if (
      internal.profileId !== R6_C_PROFILE_ID ||
      internal.allowSplit !== false ||
      internal.binding.expectedRecordModId === null ||
      !Number.isSafeInteger(internal.binding.expectedRecordModId) ||
      internal.binding.expectedRecordModId < 0 ||
      internal.binding.nextRecordModId !== null ||
      internal.writeMap.size !== 0 ||
      internal.fieldSerialUpdates.length !== 0 ||
      internal.admittedRequiredTextExceptions.length !== 0 ||
      internal.admittedUnchangedMissingRequiredTexts.length !== 0 ||
      internal.admittedUniqueNumberUpdates.length !== 0 ||
      internal.admittedFreshTextMemberships.length !== 0 ||
      internal.admittedAlwaysUpdates.length !== 0 ||
      internal.admittedEntryRequiredSpacesUpdates.length !== 0 ||
      internal.generatedFieldIds.size !== 0 ||
      internal.calculatedFieldIds.size !== 0
    ) {
      return {
        ok: false,
        kind: 'candidate-failed',
        category: 'candidate-build-failed',
        code: 'invalid-delete-plan',
        publicationGate: 'closed',
        profileId: internal.profileId,
        planId: internal.planId,
      };
    }
  }

  try {
    if (internal.binding.operation === 'delete') {
      const res = applyDeleteCore(owned, {
        tableId: internal.binding.tableId,
        recordId: internal.binding.recordId,
        recordModId: internal.binding.expectedRecordModId!,
      });
      candidate = owned;
      dirtyBlocks = res.dirtyBlocks;
      newBlocks = [];
      outSeq = res.fileSeq;
      deleteReport = res;
    } else if (internal.binding.operation === 'update') {
      const setRecord: Record<string, string | null> = {};
      for (const [fid, val] of internal.writeMap) setRecord[String(fid)] = val;
      const res = applyUpdateCore(
        owned,
        { tableId: internal.binding.tableId, recordId: internal.binding.recordId, set: setRecord },
        {
          allowSplit: internal.allowSplit,
          allowedCalculatedFieldIds: internal.calculatedFieldIds,
          requireDeclaredIndexes: true,
          refuseRepeatingFields: true,
        },
      );
      candidate = res.candidate;
      dirtyBlocks = res.dirtyBlocks;
      newBlocks = res.newBlocks;
      outSeq = res.fileSeq;
    } else {
      const insertValues: Record<string, string> = {};
      for (const [fid, val] of internal.writeMap) {
        if (val !== null && val !== '') insertValues[String(fid)] = val;
      }
      const res = applyInsertCore(
        owned,
        { tableId: internal.binding.tableId, values: insertValues },
        {
          allowSplit: internal.allowSplit,
          allowedCalculatedFieldIds: internal.calculatedFieldIds,
          requireDeclaredIndexes: true,
          fieldSerialUpdates: internal.fieldSerialUpdates.map((s) => ({
            fieldId: s.fieldId,
            oldBytes: Buffer.from(s.oldBytesHex, 'hex'),
            newBytes: Buffer.from(s.newBytesHex, 'hex'),
          })),
        },
      );
      candidate = res.candidate;
      dirtyBlocks = res.dirtyBlocks;
      newBlocks = res.newBlocks;
      outSeq = res.fileSeq;
    }
  } catch (err) {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'native-edit-failed',
      detailCode:
        err instanceof NativeWriteError
          ? internal.binding.operation === 'delete'
            ? classifyDeletePreflightError(err)
            : classifyNativePreflightError(err)
          : 'unexpected-native-error',
      publicationGate: 'closed',
      profileId: internal.profileId,
      planId: internal.planId,
    };
  }

  // Reparse and compare the complete expected row/index/bookkeeping/catalog/k12/tail write set.
  let problems: string[];
  try {
    problems =
      internal.binding.operation === 'delete'
        ? verifyDeletePlanReconciliation(plainSource, candidate, dirtyBlocks, deleteReport!, internal)
        : verifyCandidateAgainstPlan(plainSource, candidate, dirtyBlocks, internal);
  } catch {
    problems = ['candidate-reparse-threw'];
  }
  if (problems.length > 0) {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'candidate-verification-failed',
      publicationGate: 'closed',
      profileId: internal.profileId,
      planId: internal.planId,
      problems,
    };
  }

  let finalBytes = candidate;
  let finalSha256: string;
  try {
    const wrapped = rewrapEarAfterWrite(candidate, earCtx);
    finalBytes = wrapped.bytes;
    finalSha256 = wrapped.sha256;
  } catch (err) {
    return {
      ok: false,
      kind: 'candidate-failed',
      category: 'candidate-build-failed',
      code: 'ear-reencrypt-failed',
      detailCode: err instanceof Error ? err.message : 'ear-reencrypt-error',
      publicationGate: 'closed',
      profileId: internal.profileId,
      planId: internal.planId,
    };
  }

  return {
    ok: true,
    kind: 'candidate-built',
    publicationGate: 'closed',
    publishable: false,
    profileId: internal.profileId,
    planId: internal.planId,
    binding: internal.binding,
    candidate: finalBytes,
    candidateSha256: finalSha256,
    dirtyBlocks,
    newBlocks,
    fileSeq: outSeq,
    verified: {
      tree: true,
      tailPreserved: true,
      block2Preserved: true,
      catalogPreserved: true,
      fieldSerialsVerified: true,
      protectedStreamPreserved: true,
      targetTableRowsVerified: true,
      unrelatedTablesVerified: true,
      indexesVerified: true,
    },
  };
}

/**
 * Produce a server-only sanitized summary of any R6-A/R6-B plan or candidate outcome.
 * Contains no credentials, no raw field values, no formula source text, and no unredacted names.
 */
export function formatSanitizedWriteOutcome(
  result: WritePlanResult | CandidateResult,
  ids?: { requestId?: string; dbId?: string; accountId?: string },
): SanitizedWriteReport {
  const base = {
    publicationGate: 'closed' as const,
    profileId: result.profileId,
    ...(ids?.requestId ? { requestId: ids.requestId } : {}),
    ...(ids?.dbId ? { db: ids.dbId } : {}),
    ...(ids?.accountId ? { account: ids.accountId } : {}),
  };

  if (result.ok && result.kind === 'prepared-write') {
    return {
      ...base,
      ok: true,
      category: 'prepared-write',
      code: 'plan-ready-gate-closed',
      generation: result.binding.generation,
      tableId: result.binding.tableId,
      operation: result.binding.operation,
      recordId: result.binding.recordId,
      planId: result.planId,
      callerFieldIds: result.callerFields.map((f) => f.fieldId),
      generatedFieldIds: result.generatedFields.map((g) => g.fieldId),
      fieldSerialUpdateCount: result.nativeEffects.fieldSerialUpdates.length,
      validationCount: result.validationDecisions.length,
      indexChangeCount: result.nativeEffects.indexChanges.length,
    };
  }

  if (result.ok && result.kind === 'candidate-built') {
    return {
      ...base,
      ok: true,
      category: 'candidate-built',
      code: 'candidate-verified-gate-closed',
      generation: result.binding.generation,
      tableId: result.binding.tableId,
      operation: result.binding.operation,
      recordId: result.binding.recordId,
      planId: result.planId,
      dirtyBlockCount: result.dirtyBlocks.length,
      newBlockCount: result.newBlocks.length,
      candidateSha256: result.candidateSha256,
    };
  }

  if (!result.ok && result.kind === 'refusal') {
    return {
      ...base,
      ok: false,
      category: result.category,
      code: result.code,
      ...(result.tableId !== undefined ? { tableId: result.tableId } : {}),
      ...(result.fieldId !== undefined ? { fieldId: result.fieldId } : {}),
      ...(result.recordId !== undefined ? { recordId: result.recordId } : {}),
    };
  }

  return {
    ...base,
    ok: false,
    category: result.category,
    code: result.code,
    ...(result.planId ? { planId: result.planId } : {}),
    ...(result.detailCode ? { detailCode: result.detailCode } : {}),
    ...(result.problems ? { problemCount: result.problems.length } : {}),
  };
}
