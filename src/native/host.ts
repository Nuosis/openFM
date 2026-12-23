// Hosting-root ownership, per-file admission, immutable generations and leases. Read-only (S1).
//
// Ownership model (macOS):
//  - The hosting root is owned through an O_EXLOCK flock on a dedicated coordination file (.fmr-host.lock). The
//    lock inode is validated (regular, singly linked, small, not any hosted input) before anything is written to it.
//  - Every hosted input is opened O_RDONLY with its own O_EXLOCK flock for as long as it is hosted, so a second
//    fm-rebuild process (any hosting root) cannot admit the same physical file, and duplicate configured aliases
//    of one inode are refused.
//  - A generation is a private, read-only APFS clone of the input taken while the input's identity (inode, size,
//    mtime, ctime) is unchanged before and after the copy. Requests read only the clone, so an in-place write to the
//    input can never mix into a response. Any later change of the input's identity closes the file: it is checked
//    when a request acquires the generation and again before a response is published.
//  - Limitation: advisory flock does not stop FileMaker Pro/Server from writing the input; such writes are detected
//    and refused, not prevented, and a byte-stable copy is not proof that FileMaker had the file closed.
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  createReadStream,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { types as utilTypes } from 'node:util';
import type { Principal } from '../auth/accounts.ts';
import { authorizeWritePolicy, type WriteOperation } from '../auth/authorize.ts';
import { designAdmission } from '../auth/presentation-policy.ts';
import { authorizeWriteDetails, evaluateRecordAccess, isFieldModifiable, tablePolicyOf } from '../auth/record-policy.ts';
import { buildTree, FmpFile } from '../../vendor/fmp12-reader/src/index.ts';
import { mutateCatalog } from './catalog-chunks.ts';
import { buildLocalContainerBlobEdits } from './container-write.ts';
import {
  R7_DESIGN_PROFILE_ID,
  planDesignTransaction,
  type DesignOperation,
  type DesignOperationResult,
} from './design-write.ts';
import './design-calc.ts';
import './design-script.ts';
import './design-layout.ts';
import './design-layout-ext.ts';
import './design-schema-ext.ts';
import './design-schema-calc.ts';
import './design-valuelist.ts';
import './design-meta.ts';
import './design-menus.ts';
import './design-security.ts';
import {
  isLockPlatformSupported,
  lockPlatformUnsupportedReason,
  openExclusiveLocked,
} from './platform-lock.ts';
import {
  discardStagedCandidate,
  stageCandidateFile,
  verifyStagedCandidateOwned,
  type StagedCandidateHandle,
} from './publish.ts';
import {
  TX_ID_RE,
  abandonDurableIntent,
  computeRequestDigest,
  configuredFileDigest,
  dbJournalId,
  finalizeDurableCommit,
  lookupDurableReceipt,
  recoverDatabase,
  syncDirectory,
  writeDurableIntent,
  type CommittedRecordVersion,
  type DurableCommitReceipt,
  type DurableIntentRecord,
  type DurableProfileId,
  type DurableTxOperation,
  type ReceiptLookupResult,
} from './recover.ts';
import { Snapshot } from './snapshot.ts';
import { rewrapEarAfterWrite, unwrapEarForWrite } from './ear.ts';
import { NativeError, type Generation } from './types.ts';
import {
  R6_A_PROFILE_ID,
  R6_B_PROFILE_ID,
  R6_C_PROFILE_ID,
  buildCandidate,
  planWrite,
  type ExpectedVersion,
  type PlanWriteOptions,
  type RefusalCategory,
  type WriteOperationRequest,
  type WriteProfileId,
} from './write-plan.ts';

const FORBIDDEN_ROOTS = ['/Library/FileMaker Server'];
const LOCK_NAME = '.fmr-host.lock';
const STATE_NAME = '.fmr-state';
const STAGE_PREFIX = '.fmr-stage-';
const STAGE_SUFFIX = '.tmp';
const GEN_CLEANUP_RE = /^gen-.*\.fmp12$/;
const READBACK_CHUNK_BYTES = 65536;

export interface DatabaseConfig {
  /** Name in URLs (/fmi/odata/v4/{name}). */
  name: string;
  /** File name relative to the hosting root. */
  file: string;
  /** Optional explicit read-only mode for this database (refuses writes with 405). Default false. */
  readOnly?: boolean;
  /** Optional closed state persisted across restarts (configured but not locked/opened). Default false. */
  closed?: boolean;
  /**
   * DEVELOPMENT ONLY. When exactly `true`, treat the [Full Access] privilege set as having fmodata even though the
   * file does not grant it (public sample files such as Charts and Flicks grant it to nobody). FileMaker Server would
   * refuse these requests; every use is logged as an event and an audit decision. Any non-boolean value is rejected.
   */
  devGrantFmodataToFullAccess?: boolean;
  /**
   * DEVELOPMENT ONLY (coordinator decision B7). When exactly `true`, treat [Full Access] as having fmwebdirect/fmapp
   * for the browser client and client MCP tools. Separate from the OData override; default off; logged at startup and
   * audited per sign-in. Intended only for the configured public copies (Charts, Flicks).
   */
  devGrantClientToFullAccess?: boolean;
  /**
   * Local unhosted file mode (loopback listener only): authenticate native accounts and enforce all native
   * privilege-set/table/field/record rules without requiring network-sharing extended privileges (fmapp/fmwebdirect/fmodata).
   */
  localFileAccess?: boolean;
  /** Optional Encryption-at-Rest (EAR) passphrase supplied in-memory at open time (never persisted by cloneDatabaseConfig). */
  earKey?: string;
}

export interface HostConfig {
  hostingRoot: string;
  databases: DatabaseConfig[];
}

export type HostEvent = (type: string, detail: Record<string, unknown>) => void;

export interface AdminDatabaseStatus {
  readonly name: string;
  readonly file: string;
  readonly status: 'NORMAL' | 'CLOSED' | 'REFUSED';
  readonly isOpen: boolean;
  readonly readOnly: boolean;
  readonly generation?: number;
  readonly sha256?: string;
  readonly sizeBytes?: number;
  readonly openedAt?: string;
  readonly refusedCode?: string;
  readonly refusedMessage?: string;
  readonly earEncrypted?: boolean;
  readonly earHint?: string;
  readonly devGrantFmodataToFullAccess?: boolean;
  readonly devGrantClientToFullAccess?: boolean;
  readonly localFileAccess?: boolean;
}

interface Hosted {
  readonly dbKey: string;
  readonly name: string;
  readonly configuredFile: string;
  readOnly: boolean | undefined;
  closed: boolean;
  closing?: boolean;
  readonly devGrantFmodataToFullAccess: boolean | undefined;
  readonly devGrantClientToFullAccess: boolean | undefined;
  readonly localFileAccess: boolean | undefined;
  path: string;
  parentDir: string;
  parentId: { readonly dev: number; readonly ino: number };
  /** Input fd holding the per-file flock and identity. */
  inputFd?: number;
  quarantinedFds?: number[];
  current?: Snapshot;
  readonly handedOff: Set<Snapshot>;
  clonePath?: string;
  expectedOpenSha256?: string;
  earKey?: string;
  earEncrypted?: boolean;
  earHint?: string;
  managedExternally?: boolean;
  refused?: { code: string; message: string };
  seq: number;
}

export interface HostStageSession {
  readonly database: string;
  readonly snapshot: Snapshot;
  readonly parentDir: string;
  readonly parentId: { readonly dev: number; readonly ino: number };
  readonly sourceDev: number;
  readonly earKey?: string;
  readonly readSourceBytes: () => Buffer;
  readonly confirmUnchanged: () => void;
  readonly releaseLease: () => void;
}

export interface HostStageBridge {
  readonly resolveDatabaseKey: (name: string) => string | undefined;
  readonly isClosed: () => boolean;
  readonly acquireStageSession: (dbKey: string) => HostStageSession;
}

export interface StageTransactionOptions {
  readonly allowSplit?: boolean;
}

export type StageFailureCategory =
  | RefusalCategory
  | 'candidate-build-failed'
  | 'host-unavailable'
  | 'stage-failed';

export interface StageTransactionSuccess {
  readonly ok: true;
  readonly kind: 'transaction-staged-discarded';
  readonly category: 'staged-verified-discarded';
  readonly code: 'staged-verified-gate-closed';
  readonly publicationGate: 'closed';
  readonly published: false;
  readonly committed: false;
  readonly profileId: WriteProfileId;
  readonly planId: string;
  readonly database: string;
  readonly generation: number;
  readonly sourceSha256: string;
  readonly sourceBytes: number;
  readonly candidateSha256: string;
  readonly stagedSha256: string;
  readonly stagedBytes: number;
  readonly tableId: number;
  readonly operation: 'insert' | 'update' | 'delete';
  readonly recordId: number;
  readonly expectedRecordModId: number | null;
  readonly nextRecordModId: number | null;
  readonly dirtyBlockCount: number;
  readonly newBlockCount: number;
  readonly stageVerified: {
    readonly sameDevice: true;
    readonly regularSingleLink: true;
    readonly mode0600: true;
    readonly synced: true;
    readonly readbackExact: true;
    readonly sourceUnchanged: true;
  };
  readonly stageCleaned: true;
}

export interface StageTransactionFailure {
  readonly ok: false;
  readonly kind: 'stage-refused' | 'stage-failed';
  readonly category: StageFailureCategory;
  readonly code: string;
  readonly detailCode?: string;
  readonly publicationGate: 'closed';
  readonly published: false;
  readonly committed: false;
  readonly profileId?: WriteProfileId;
  readonly planId?: string;
  readonly tableId?: number;
  readonly fieldId?: number;
  readonly recordId?: number;
  readonly problemCount?: number;
  readonly stageCleaned?: boolean;
  readonly cleanupCode?: string;
}

export type StageTransactionResult = StageTransactionSuccess | StageTransactionFailure;

export type { CommittedRecordVersion } from './recover.ts';

export interface TransactOptions {
  readonly transactionId: string;
  readonly allowSplit?: boolean;
  /**
   * When true, a replay lookup matching an existing durable receipt may reconcile against the receipt's
   * original pre-commit (oldGeneration, previousSha256) so HTTP clients retrying with the same
   * Idempotency-Key / X-Transaction-Id after a post-publish crash/restart do not create duplicates.
   * Operation, table, recordId, fields, raw spellings, account and channel must still match identically.
   */
  readonly reconcileByReceiptVersion?: boolean;
  /**
   * Optional canonical addressed entity key (e.g. "table:130:rowid:7" or "table:130:num:4") bound into the
   * durable requestDigest so missing-target / post-key-change idempotent replays never substitute a different URL target.
   */
  readonly requestKey?: string;
}

export type TransactFailureCategory =
  | StageFailureCategory
  | 'conflict'
  | 'commit-failed'
  | 'commit-uncertain';

export interface CommitReceipt {
  readonly ok: true;
  readonly kind: 'transaction-committed';
  readonly category: 'committed';
  readonly code: 'committed' | 'committed-replayed';
  readonly publicationGate: 'closed';
  readonly published: true;
  readonly committed: true;
  readonly replayed: boolean;
  readonly transactionId: string;
  readonly profileId: WriteProfileId;
  readonly planId: string;
  readonly database: string;
  readonly previousGeneration: number;
  readonly generation: number;
  readonly previousSha256: string;
  readonly sha256: string;
  readonly tableId: number;
  readonly operation: 'insert' | 'update' | 'delete';
  readonly recordId: number;
  readonly expectedRecordModId: number | null;
  readonly nextRecordModId: number | null;
  readonly recordVersions: readonly CommittedRecordVersion[];
}

export interface TransactFailure {
  readonly ok: false;
  readonly kind: 'tx-refused' | 'tx-failed' | 'tx-uncertain';
  readonly category: TransactFailureCategory;
  readonly code: string;
  readonly detailCode?: string;
  readonly publicationGate: 'closed';
  readonly published: false | 'uncertain';
  readonly committed: false | 'uncertain';
  readonly quarantined?: boolean;
  readonly transactionId?: string;
  readonly profileId?: WriteProfileId;
  readonly planId?: string;
  readonly tableId?: number;
  readonly fieldId?: number;
  readonly recordId?: number;
  readonly problemCount?: number;
  readonly stageCleaned?: boolean;
  readonly cleanupCode?: string;
}

export type TransactResult = CommitReceipt | TransactFailure;

interface PrivateCommitStageState {
  fd: number | undefined;
  readonly stagePath: string;
  readonly stageBasename: string;
  readonly parentDir: string;
  readonly expectedParentId: { readonly dev: number; readonly ino: number };
  readonly expectedSourceDev: number;
  owned?: { readonly dev: number; readonly ino: number };
  readonly expectedSize: number;
  readonly expectedSha256: string;
  committed: boolean;
  disposed: boolean;
  cleanupOk: boolean;
  cleanupCode?: string;
}

interface InternalHostCommitRequest {
  readonly stage: PrivateCommitStageState;
  readonly transactionId: string;
  readonly planId: string;
  readonly profileId: DurableProfileId;
  readonly accountId: number;
  readonly privilegeSetId: number;
  readonly channel: 'odata' | 'client';
  readonly requestDigest: string;
  readonly oldSha256: string;
  readonly newSha256: string;
  readonly tableId: number;
  readonly operation: DurableTxOperation;
  readonly recordId: number;
  readonly expectedRecordModId: number | null;
  readonly nextRecordModId: number | null;
  readonly recordVersions: readonly CommittedRecordVersion[];
  readonly designResults?: readonly DesignOperationResult[];
  readonly designHandles?: Readonly<Record<string, number>>;
}

type InternalHostCommitOutcome =
  | { readonly ok: true; readonly receipt: DurableCommitReceipt }
  | {
      readonly ok: false;
      readonly kind: 'pre-rename';
      readonly code: string;
      readonly quarantined?: boolean;
      readonly stageCleaned?: boolean;
      readonly cleanupCode?: string;
    }
  | { readonly ok: false; readonly kind: 'post-rename-uncertain'; readonly code: string };

interface InternalHostTxSession {
  readonly database: string;
  readonly dbKey: string;
  readonly configuredFile: string;
  readonly snapshot: Snapshot;
  readonly parentDir: string;
  readonly parentId: { readonly dev: number; readonly ino: number };
  readonly sourceDev: number;
  readonly earKey?: string;
  readonly readSourceBytes: () => Buffer;
  readonly confirmUnchanged: () => void;
  readonly lookupReceipt: (transactionId: string) => ReceiptLookupResult;
  readonly commitCandidate: (req: InternalHostCommitRequest) => InternalHostCommitOutcome;
  readonly releaseLease: () => void;
}

interface InternalHostTxBridge {
  readonly resolveDatabaseKey: (name: string) => string | undefined;
  readonly isClosed: () => boolean;
  readonly beginInFlight: () => { readonly ok: true; readonly finish: () => void } | { readonly ok: false; readonly code: string };
  readonly acquireTxSession: (dbKey: string) => InternalHostTxSession;
}

const HOST_STAGE_BRIDGES = new WeakMap<Host, HostStageBridge>();
const HOST_TX_BRIDGES = new WeakMap<Host, InternalHostTxBridge>();
const HOST_WRITE_QUEUES = new WeakMap<Host, Map<string, Promise<void>>>();
const HOST_JOURNAL_AUTHORITY: object = Object.freeze(Object.create(null) as Record<string, never>);

export function isHostJournalAuthority(token: unknown): boolean {
  return token === HOST_JOURNAL_AUTHORITY;
}

export function getHostStageBridge(host: unknown): HostStageBridge | undefined {
  if (utilTypes.isProxy(host) || !(host instanceof Host)) return undefined;
  return HOST_STAGE_BRIDGES.get(host);
}

function getInternalHostTxBridge(host: unknown): InternalHostTxBridge | undefined {
  if (utilTypes.isProxy(host) || !(host instanceof Host)) return undefined;
  return HOST_TX_BRIDGES.get(host);
}

function cloneDatabaseConfig(h: Hosted): DatabaseConfig {
  return {
    name: h.name,
    file: h.configuredFile,
    ...(h.readOnly !== undefined ? { readOnly: h.readOnly } : {}),
    ...(h.closed ? { closed: true } : {}),
    ...(h.devGrantFmodataToFullAccess !== undefined ? { devGrantFmodataToFullAccess: h.devGrantFmodataToFullAccess } : {}),
    ...(h.devGrantClientToFullAccess !== undefined ? { devGrantClientToFullAccess: h.devGrantClientToFullAccess } : {}),
    ...(h.localFileAccess !== undefined ? { localFileAccess: h.localFileAccess } : {}),
  };
}

function toAdminDatabaseStatus(h: Hosted): AdminDatabaseStatus {
  const isOpen = !h.closed && !h.closing && !h.refused && h.current !== undefined;
  const status: 'NORMAL' | 'CLOSED' | 'REFUSED' = h.closed || h.closing ? 'CLOSED' : h.refused || !h.current ? 'REFUSED' : 'NORMAL';
  return {
    name: h.name,
    file: h.configuredFile,
    status,
    isOpen,
    readOnly: h.readOnly === true,
    ...(h.current ? {
      generation: h.current.generation.seq,
      sha256: h.current.generation.sha256,
      sizeBytes: h.current.generation.size,
      openedAt: h.current.generation.openedAt,
    } : {}),
    ...(h.refused ? { refusedCode: h.refused.code, refusedMessage: h.refused.message } : {}),
    ...(h.earEncrypted !== undefined ? { earEncrypted: h.earEncrypted } : {}),
    ...(h.earHint ? { earHint: h.earHint } : {}),
    ...(h.devGrantFmodataToFullAccess !== undefined ? { devGrantFmodataToFullAccess: h.devGrantFmodataToFullAccess } : {}),
    ...(h.devGrantClientToFullAccess !== undefined ? { devGrantClientToFullAccess: h.devGrantClientToFullAccess } : {}),
    ...(h.localFileAccess !== undefined ? { localFileAccess: h.localFileAccess } : {}),
  };
}

const identityOf = (st: Stats) => ({ dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
const sameIdentity = (a: ReturnType<typeof identityOf>, b: ReturnType<typeof identityOf>) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

function sha256File(path: string): Promise<string> {
  return new Promise((done, fail) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (d) => h.update(d)).on('end', () => done(h.digest('hex'))).on('error', fail);
  });
}

function sha256FdSync(fd: number, size: number): string {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(Math.min(READBACK_CHUNK_BYTES, size));
  let offset = 0;
  while (offset < size) {
    const toRead = Math.min(chunk.length, size - offset);
    const got = readSync(fd, chunk, 0, toRead, offset);
    if (got <= 0) throw new NativeError('changed-during-open', 'generation copy is incomplete');
    hash.update(chunk.subarray(0, got));
    offset += got;
  }
  const probe = Buffer.allocUnsafe(1);
  if (readSync(fd, probe, 0, 1, size) !== 0) {
    throw new NativeError('changed-during-open', 'generation copy grew during read');
  }
  return hash.digest('hex');
}

function lockedOpen(path: string, flags: number, mode?: number): number {
  try {
    return openExclusiveLocked(path, flags, mode);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EAGAIN') throw new NativeError('owned-elsewhere', `${path} is locked by another process`);
    if ((e as NodeJS.ErrnoException).code === 'unsupported-platform') throw new NativeError('unsupported-platform', (e as Error).message);
    throw e;
  }
}

function classifyPrivateStageFsError(err: unknown, fallback: string): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EEXIST') return 'stage-collision';
  if (code === 'EAGAIN' || code === 'EWOULDBLOCK') return 'stage-locked';
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'stage-no-space';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'stage-permission-denied';
  if (code === 'ELOOP') return 'stage-symlink-refused';
  if (code === 'ENOENT') return 'stage-path-missing';
  if (code === 'EXDEV') return 'stage-device-mismatch';
  if (code === 'EIO') return 'stage-io-error';
  return fallback;
}

function uidAllowedForStage(st: Stats): boolean {
  return typeof process.getuid !== 'function' || st.uid === process.getuid();
}

function verifyPrivateStageParentDir(
  parentDir: string,
  expectedParentId: { readonly dev: number; readonly ino: number },
  expectedSourceDev: number,
): boolean {
  try {
    const st = lstatSync(parentDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (st.dev !== expectedParentId.dev || st.ino !== expectedParentId.ino) return false;
    if (st.dev !== expectedSourceDev) return false;
    if (realpathSync(parentDir) !== parentDir) return false;
    return true;
  } catch {
    return false;
  }
}

function discardPrivateStage(state: PrivateCommitStageState): { readonly cleaned: boolean; readonly code?: string } {
  if (state.committed) {
    return { cleaned: false, code: 'stage-already-committed' };
  }
  if (state.disposed) {
    return state.cleanupCode ? { cleaned: state.cleanupOk, code: state.cleanupCode } : { cleaned: state.cleanupOk };
  }
  state.disposed = true;
  let unlinkOk = false;
  let unlinkCode: string | undefined;
  let closeCode: string | undefined;
  try {
    if (state.owned) {
      let diskSt: Stats | undefined;
      try {
        diskSt = lstatSync(state.stagePath);
      } catch (e) {
        unlinkCode = (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? 'stage-cleanup-missing' : 'stage-cleanup-stat-failed';
      }
      if (diskSt) {
        if (
          diskSt.isSymbolicLink() ||
          !diskSt.isFile() ||
          diskSt.nlink !== 1 ||
          !uidAllowedForStage(diskSt) ||
          diskSt.dev !== state.owned.dev ||
          diskSt.ino !== state.owned.ino
        ) {
          unlinkCode = 'stage-cleanup-foreign-inode';
        } else {
          try {
            unlinkSync(state.stagePath);
            unlinkOk = true;
          } catch {
            unlinkCode = 'stage-cleanup-unlink-failed';
          }
        }
      }
    } else {
      unlinkCode = 'stage-cleanup-unowned-fd';
    }
  } finally {
    if (state.fd !== undefined) {
      const fdToClose = state.fd;
      state.fd = undefined;
      try {
        closeSync(fdToClose);
      } catch {
        closeCode = 'stage-cleanup-close-failed';
      }
    }
  }
  const cleaned = unlinkOk && closeCode === undefined;
  const code = unlinkCode ?? closeCode;
  state.cleanupOk = cleaned;
  state.cleanupCode = code;
  return code ? { cleaned, code } : { cleaned };
}

function sha256FdPositionalChecked(fd: number, expectedSize: number): { ok: true; sha256: string } | { ok: false; code: string } {
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    return { ok: false, code: 'stage-readback-size-mismatch' };
  }
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(Math.min(READBACK_CHUNK_BYTES, expectedSize));
  let offset = 0;
  try {
    while (offset < expectedSize) {
      const toRead = Math.min(chunk.length, expectedSize - offset);
      const got = readSync(fd, chunk, 0, toRead, offset);
      if (got <= 0) return { ok: false, code: 'stage-readback-size-mismatch' };
      hash.update(chunk.subarray(0, got));
      offset += got;
    }
    const extra = Buffer.allocUnsafe(1);
    if (readSync(fd, extra, 0, 1, expectedSize) !== 0) {
      return { ok: false, code: 'stage-readback-size-mismatch' };
    }
  } catch (err) {
    return { ok: false, code: classifyPrivateStageFsError(err, 'stage-readback-failed') };
  }
  return { ok: true, sha256: hash.digest('hex') };
}

function stagePrivateCandidateForCommit(params: {
  readonly parentDir: string;
  readonly expectedParentId: { readonly dev: number; readonly ino: number };
  readonly expectedSourceDev: number;
  readonly candidate: Buffer;
  readonly expectedCandidateSha256: string;
}):
  | { readonly ok: true; readonly stage: PrivateCommitStageState }
  | { readonly ok: false; readonly code: string; readonly stageCleaned: boolean; readonly cleanupCode?: string } {
  if (!isLockPlatformSupported()) {
    return { ok: false, code: 'unsupported-platform', stageCleaned: true };
  }
  const { parentDir, expectedParentId, expectedSourceDev, candidate, expectedCandidateSha256 } = params;
  if (!Buffer.isBuffer(candidate) || candidate.length === 0) {
    return { ok: false, code: 'invalid-candidate-buffer', stageCleaned: true };
  }
  const expectedSize = candidate.length;
  const candidateHash = createHash('sha256').update(candidate).digest('hex');
  if (candidateHash !== expectedCandidateSha256) {
    return { ok: false, code: 'candidate-digest-mismatch', stageCleaned: true };
  }
  if (!verifyPrivateStageParentDir(parentDir, expectedParentId, expectedSourceDev)) {
    return { ok: false, code: 'parent-directory-changed', stageCleaned: true };
  }
  const stageName = `${STAGE_PREFIX}${randomBytes(16).toString('hex')}${STAGE_SUFFIX}`;
  if (!stageName.startsWith('.fmr-') || GEN_CLEANUP_RE.test(stageName)) {
    return { ok: false, code: 'stage-name-generation-failed', stageCleaned: true };
  }
  const stagePath = join(parentDir, stageName);
  const state: PrivateCommitStageState = {
    fd: undefined,
    stagePath,
    stageBasename: stageName,
    parentDir,
    expectedParentId: Object.freeze({ dev: expectedParentId.dev, ino: expectedParentId.ino }),
    expectedSourceDev,
    expectedSize,
    expectedSha256: expectedCandidateSha256,
    committed: false,
    disposed: false,
    cleanupOk: false,
  };

  const failAndDiscard = (code: string) => {
    const cleanup = discardPrivateStage(state);
    return {
      ok: false as const,
      code,
      stageCleaned: cleanup.cleaned,
      ...(cleanup.code ? { cleanupCode: cleanup.code } : {}),
    };
  };

  let created = false;
  let transferred = false;
  let phaseFallback = 'stage-open-failed';
  try {
    try {
      state.fd = openExclusiveLocked(
        stagePath,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      created = true;
    } catch (err) {
      return { ok: false, code: classifyPrivateStageFsError(err, 'stage-open-failed'), stageCleaned: true };
    }

    const fd = state.fd;
    phaseFallback = 'stage-stat-failed';
    let fdSt: Stats;
    try {
      fdSt = fstatSync(fd);
    } catch (err) {
      return failAndDiscard(classifyPrivateStageFsError(err, 'stage-stat-failed'));
    }
    if (!fdSt.isFile() || fdSt.nlink !== 1 || fdSt.size !== 0 || !uidAllowedForStage(fdSt)) {
      return failAndDiscard('stage-identity-mismatch');
    }
    if (fdSt.dev !== expectedSourceDev || fdSt.dev !== expectedParentId.dev) {
      return failAndDiscard('stage-device-mismatch');
    }
    state.owned = { dev: fdSt.dev, ino: fdSt.ino };

    phaseFallback = 'stage-mode-failed';
    if ((fdSt.mode & 0o777) !== 0o600) {
      try {
        fchmodSync(fd, 0o600);
        fdSt = fstatSync(fd);
      } catch (err) {
        return failAndDiscard(classifyPrivateStageFsError(err, 'stage-mode-failed'));
      }
    }
    if (
      !fdSt.isFile() ||
      fdSt.nlink !== 1 ||
      !uidAllowedForStage(fdSt) ||
      fdSt.dev !== state.owned.dev ||
      fdSt.ino !== state.owned.ino ||
      (fdSt.mode & 0o777) !== 0o600
    ) {
      return failAndDiscard('stage-mode-failed');
    }

    phaseFallback = 'stage-stat-failed';
    let initialDiskSt: Stats;
    try {
      initialDiskSt = lstatSync(stagePath);
    } catch (err) {
      return failAndDiscard(classifyPrivateStageFsError(err, 'stage-stat-failed'));
    }
    if (
      initialDiskSt.isSymbolicLink() ||
      !initialDiskSt.isFile() ||
      initialDiskSt.nlink !== 1 ||
      !uidAllowedForStage(initialDiskSt) ||
      initialDiskSt.dev !== state.owned.dev ||
      initialDiskSt.ino !== state.owned.ino ||
      (initialDiskSt.mode & 0o777) !== 0o600
    ) {
      return failAndDiscard('stage-identity-mismatch');
    }

    phaseFallback = 'stage-write-failed';
    let written = 0;
    try {
      while (written < expectedSize) {
        const n = writeSync(fd, candidate, written, expectedSize - written, written);
        if (n <= 0) {
          return failAndDiscard('stage-short-write');
        }
        written += n;
      }
    } catch (err) {
      return failAndDiscard(classifyPrivateStageFsError(err, 'stage-write-failed'));
    }

    phaseFallback = 'stage-sync-failed';
    try {
      fsyncSync(fd);
    } catch (err) {
      return failAndDiscard(classifyPrivateStageFsError(err, 'stage-sync-failed'));
    }

    phaseFallback = 'stage-stat-failed';
    let afterFdSt: Stats;
    let afterDiskSt: Stats;
    try {
      afterFdSt = fstatSync(fd);
      afterDiskSt = lstatSync(stagePath);
    } catch (err) {
      return failAndDiscard(classifyPrivateStageFsError(err, 'stage-stat-failed'));
    }
    if (
      !afterFdSt.isFile() ||
      afterFdSt.nlink !== 1 ||
      !uidAllowedForStage(afterFdSt) ||
      afterFdSt.dev !== state.owned.dev ||
      afterFdSt.ino !== state.owned.ino ||
      (afterFdSt.mode & 0o777) !== 0o600 ||
      afterFdSt.size !== expectedSize ||
      afterDiskSt.isSymbolicLink() ||
      !afterDiskSt.isFile() ||
      afterDiskSt.nlink !== 1 ||
      !uidAllowedForStage(afterDiskSt) ||
      afterDiskSt.dev !== state.owned.dev ||
      afterDiskSt.ino !== state.owned.ino ||
      (afterDiskSt.mode & 0o777) !== 0o600 ||
      afterDiskSt.size !== expectedSize
    ) {
      return failAndDiscard('stage-identity-mismatch');
    }

    phaseFallback = 'stage-readback-failed';
    const readHash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(READBACK_CHUNK_BYTES, expectedSize));
    let offset = 0;
    try {
      while (offset < expectedSize) {
        const toRead = Math.min(chunk.length, expectedSize - offset);
        const got = readSync(fd, chunk, 0, toRead, offset);
        if (got <= 0) return failAndDiscard('stage-readback-size-mismatch');
        const slice = chunk.subarray(0, got);
        const expectedSlice = candidate.subarray(offset, offset + got);
        if (!slice.equals(expectedSlice)) return failAndDiscard('stage-readback-bytes-mismatch');
        readHash.update(slice);
        offset += got;
      }
      const extra = Buffer.allocUnsafe(1);
      if (readSync(fd, extra, 0, 1, expectedSize) !== 0) {
        return failAndDiscard('stage-readback-size-mismatch');
      }
    } catch (err) {
      return failAndDiscard(classifyPrivateStageFsError(err, 'stage-readback-failed'));
    }

    if (offset !== expectedSize) return failAndDiscard('stage-readback-size-mismatch');
    const readbackSha = readHash.digest('hex');
    if (readbackSha !== expectedCandidateSha256) return failAndDiscard('stage-readback-digest-mismatch');

    transferred = true;
    return { ok: true, stage: state };
  } catch (err) {
    if (!created) {
      return { ok: false, code: classifyPrivateStageFsError(err, 'stage-open-failed'), stageCleaned: true };
    }
    return failAndDiscard(classifyPrivateStageFsError(err, phaseFallback));
  } finally {
    if (created && !transferred && !state.disposed) {
      discardPrivateStage(state);
    }
  }
}

function verifyPrivateStageOwned(state: PrivateCommitStageState): { ok: true } | { ok: false; code: string } {
  if (state.disposed || state.committed || state.fd === undefined || !state.owned) {
    return { ok: false, code: 'stage-handle-invalid' };
  }
  if (!verifyPrivateStageParentDir(state.parentDir, state.expectedParentId, state.expectedSourceDev)) {
    return { ok: false, code: 'parent-directory-changed' };
  }
  let fdSt: Stats;
  let diskSt: Stats;
  try {
    fdSt = fstatSync(state.fd);
    diskSt = lstatSync(state.stagePath);
    if (realpathSync(state.stagePath) !== state.stagePath) {
      return { ok: false, code: 'stage-identity-mismatch' };
    }
  } catch {
    return { ok: false, code: 'stage-identity-mismatch' };
  }
  if (
    !fdSt.isFile() ||
    fdSt.nlink !== 1 ||
    !uidAllowedForStage(fdSt) ||
    fdSt.dev !== state.owned.dev ||
    fdSt.ino !== state.owned.ino ||
    (fdSt.mode & 0o777) !== 0o600 ||
    fdSt.size !== state.expectedSize ||
    diskSt.isSymbolicLink() ||
    !diskSt.isFile() ||
    diskSt.nlink !== 1 ||
    !uidAllowedForStage(diskSt) ||
    diskSt.dev !== state.owned.dev ||
    diskSt.ino !== state.owned.ino ||
    (diskSt.mode & 0o777) !== 0o600 ||
    diskSt.size !== state.expectedSize
  ) {
    return { ok: false, code: 'stage-identity-mismatch' };
  }
  return { ok: true };
}

type PrivateCommitRenameOutcome =
  | {
      readonly ok: true;
      readonly renamed: true;
      readonly committedFd: number;
      readonly committedStat: Stats;
      readonly committedInode: { readonly dev: number; readonly ino: number; readonly size: number };
    }
  | { readonly ok: false; readonly renamed: false; readonly code: string }
  | { readonly ok: false; readonly renamed: true | 'uncertain'; readonly committedFd: number; readonly code: string };

function commitPrivateStageToTarget(params: {
  readonly state: PrivateCommitStageState;
  readonly targetBasename: string;
  readonly targetPath: string;
  readonly sourceFd: number;
  readonly expectedSourceId: {
    readonly dev: number;
    readonly ino: number;
    readonly size: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
  };
  readonly expectedSourceSha256: string;
}): PrivateCommitRenameOutcome {
  if (!isLockPlatformSupported()) {
    return { ok: false, renamed: false, code: 'unsupported-platform' };
  }
  const state = params.state;
  if (state.disposed || state.committed || state.fd === undefined || !state.owned) {
    return { ok: false, renamed: false, code: 'stage-handle-invalid' };
  }
  const stageFd = state.fd;
  const stageOwned = state.owned;
  if (
    typeof params.targetBasename !== 'string' ||
    params.targetBasename.length === 0 ||
    params.targetBasename.includes('/') ||
    params.targetBasename.includes('\\') ||
    params.targetBasename === '.' ||
    params.targetBasename === '..' ||
    params.targetBasename.startsWith('.fmr-') ||
    join(state.parentDir, params.targetBasename) !== params.targetPath
  ) {
    return { ok: false, renamed: false, code: 'invalid-target-path' };
  }
  if (!verifyPrivateStageParentDir(state.parentDir, state.expectedParentId, state.expectedSourceDev)) {
    return { ok: false, renamed: false, code: 'parent-directory-changed' };
  }

  let srcFdSt: Stats;
  let srcDiskSt: Stats;
  try {
    srcFdSt = fstatSync(params.sourceFd);
    srcDiskSt = lstatSync(params.targetPath);
    if (realpathSync(params.targetPath) !== params.targetPath) {
      return { ok: false, renamed: false, code: 'file-replaced' };
    }
  } catch {
    return { ok: false, renamed: false, code: 'file-missing' };
  }
  const expSrc = params.expectedSourceId;
  if (
    !srcFdSt.isFile() ||
    srcFdSt.nlink !== 1 ||
    srcFdSt.dev !== expSrc.dev ||
    srcFdSt.ino !== expSrc.ino ||
    srcFdSt.size !== expSrc.size ||
    srcFdSt.mtimeMs !== expSrc.mtimeMs ||
    srcFdSt.ctimeMs !== expSrc.ctimeMs ||
    srcDiskSt.isSymbolicLink() ||
    !srcDiskSt.isFile() ||
    srcDiskSt.nlink !== 1 ||
    srcDiskSt.dev !== expSrc.dev ||
    srcDiskSt.ino !== expSrc.ino ||
    srcDiskSt.size !== expSrc.size ||
    srcDiskSt.mtimeMs !== expSrc.mtimeMs ||
    srcDiskSt.ctimeMs !== expSrc.ctimeMs
  ) {
    return { ok: false, renamed: false, code: 'file-modified' };
  }
  const srcHash = sha256FdPositionalChecked(params.sourceFd, expSrc.size);
  if (!srcHash.ok || srcHash.sha256 !== params.expectedSourceSha256) {
    return { ok: false, renamed: false, code: 'source-digest-mismatch' };
  }

  const stageOwn = verifyPrivateStageOwned(state);
  if (!stageOwn.ok) {
    return { ok: false, renamed: false, code: stageOwn.code };
  }
  const stageHash = sha256FdPositionalChecked(stageFd, state.expectedSize);
  if (!stageHash.ok || stageHash.sha256 !== state.expectedSha256) {
    return { ok: false, renamed: false, code: 'stage-readback-digest-mismatch' };
  }

  try {
    const srcRecheck = fstatSync(params.sourceFd);
    if (
      srcRecheck.dev !== expSrc.dev ||
      srcRecheck.ino !== expSrc.ino ||
      srcRecheck.size !== expSrc.size ||
      srcRecheck.mtimeMs !== expSrc.mtimeMs ||
      srcRecheck.ctimeMs !== expSrc.ctimeMs
    ) {
      return { ok: false, renamed: false, code: 'file-modified' };
    }
  } catch {
    return { ok: false, renamed: false, code: 'file-missing' };
  }

  try {
    fsyncSync(stageFd);
  } catch (err) {
    return { ok: false, renamed: false, code: classifyPrivateStageFsError(err, 'stage-sync-failed') };
  }

  try {
    renameSync(state.stagePath, params.targetPath);
  } catch (err) {
    try {
      const checkDisk = lstatSync(params.targetPath);
      if (
        !checkDisk.isSymbolicLink() &&
        checkDisk.isFile() &&
        checkDisk.dev === expSrc.dev &&
        checkDisk.ino === expSrc.ino &&
        checkDisk.size === expSrc.size
      ) {
        return { ok: false, renamed: false, code: classifyPrivateStageFsError(err, 'rename-failed') };
      }
    } catch {
    }
    state.committed = true;
    state.disposed = true;
    state.fd = undefined;
    state.cleanupOk = false;
    state.cleanupCode = 'stage-already-committed';
    return { ok: false, renamed: 'uncertain', committedFd: stageFd, code: classifyPrivateStageFsError(err, 'rename-uncertain') };
  }

  state.committed = true;
  state.disposed = true;
  state.fd = undefined;
  state.cleanupOk = false;
  state.cleanupCode = 'stage-already-committed';

  try {
    syncDirectory(state.parentDir);
  } catch (err) {
    return { ok: false, renamed: true, committedFd: stageFd, code: classifyPrivateStageFsError(err, 'post-rename-sync-failed') };
  }

  let postFdSt: Stats;
  let postDiskSt: Stats;
  try {
    postFdSt = fstatSync(stageFd);
    postDiskSt = lstatSync(params.targetPath);
    if (realpathSync(params.targetPath) !== params.targetPath) {
      return { ok: false, renamed: true, committedFd: stageFd, code: 'post-rename-identity-mismatch' };
    }
  } catch {
    return { ok: false, renamed: true, committedFd: stageFd, code: 'post-rename-identity-mismatch' };
  }
  if (
    !postFdSt.isFile() ||
    postFdSt.nlink !== 1 ||
    !uidAllowedForStage(postFdSt) ||
    postFdSt.dev !== stageOwned.dev ||
    postFdSt.ino !== stageOwned.ino ||
    postFdSt.size !== state.expectedSize ||
    postDiskSt.isSymbolicLink() ||
    !postDiskSt.isFile() ||
    postDiskSt.nlink !== 1 ||
    !uidAllowedForStage(postDiskSt) ||
    postDiskSt.dev !== stageOwned.dev ||
    postDiskSt.ino !== stageOwned.ino ||
    postDiskSt.size !== state.expectedSize
  ) {
    return { ok: false, renamed: true, committedFd: stageFd, code: 'post-rename-identity-mismatch' };
  }

  return {
    ok: true,
    renamed: true,
    committedFd: stageFd,
    committedStat: postFdSt,
    committedInode: Object.freeze({
      dev: stageOwned.dev,
      ino: stageOwned.ino,
      size: state.expectedSize,
    }),
  };
}

export class Host {
  readonly root: string;
  readonly stateDir: string;
  #lockFd: number | undefined;
  readonly #rootPath: string;
  readonly #stateDirPath: string;
  readonly #rootId: { readonly dev: number; readonly ino: number };
  readonly #lockId: { readonly dev: number; readonly ino: number };
  readonly #hosted = new Map<string, Hosted>();
  readonly #event: HostEvent;
  #closing = false;
  #closed = false;
  #activeTxCount = 0;
  readonly #drainWaiters: (() => void)[] = [];

  private constructor(
    root: string,
    stateDir: string,
    lockFd: number,
    rootId: { dev: number; ino: number },
    lockId: { dev: number; ino: number },
    event: HostEvent,
  ) {
    this.root = root;
    this.stateDir = stateDir;
    this.#lockFd = lockFd;
    this.#rootPath = root;
    this.#stateDirPath = stateDir;
    this.#rootId = { dev: rootId.dev, ino: rootId.ino };
    this.#lockId = { dev: lockId.dev, ino: lockId.ino };
    this.#event = event;
    const bridge: HostStageBridge = Object.freeze(
      Object.assign(Object.create(null) as Record<string, unknown>, {
        resolveDatabaseKey: (name: string): string | undefined => {
          const key = name.toLowerCase();
          return this.#hosted.has(key) ? key : undefined;
        },
        isClosed: (): boolean => this.#closed || this.#closing,
        acquireStageSession: (dbKey: string): HostStageSession => this.#acquireStageSession(dbKey),
      }),
    ) as HostStageBridge;
    HOST_STAGE_BRIDGES.set(this, bridge);
    const txBridge: InternalHostTxBridge = Object.freeze(
      Object.assign(Object.create(null) as Record<string, unknown>, {
        resolveDatabaseKey: (name: string): string | undefined => {
          const key = name.toLowerCase();
          return this.#hosted.has(key) ? key : undefined;
        },
        isClosed: (): boolean => this.#closed || this.#closing,
        beginInFlight: () => this.#beginInFlight(),
        acquireTxSession: (dbKey: string): InternalHostTxSession => this.#acquireTxSession(dbKey),
      }),
    ) as InternalHostTxBridge;
    HOST_TX_BRIDGES.set(this, txBridge);
  }

  static async open(config: HostConfig, event: HostEvent): Promise<Host> {
    if (!isLockPlatformSupported()) throw new NativeError('unsupported-platform', lockPlatformUnsupportedReason());
    const rawHostingRoot = config.hostingRoot;
    const rawDatabases = [...config.databases];
    if (!isAbsolute(rawHostingRoot)) throw new NativeError('config', 'hostingRoot must be absolute');
    const given = normalize(resolve(rawHostingRoot)).replace(/\/$/, '');
    const root = realpathSync(given);
    if (root !== given) throw new NativeError('config', `hostingRoot must not contain symbolic links (${given} resolves to ${root})`);
    for (const f of FORBIDDEN_ROOTS) {
      if (root === f || root.startsWith(f + sep) || f.startsWith(root + sep)) throw new NativeError('config', `refusing to host in or above ${f}`);
    }
    const rootStat = lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new NativeError('config', 'hostingRoot must be a real directory');

    // Ownership lock: validate the inode before writing anything to it.
    const lockPath = join(root, LOCK_NAME);
    const lockFd = lockedOpen(lockPath, constants.O_RDWR | constants.O_CREAT, 0o600);
    try {
      const st = fstatSync(lockFd);
      const onDisk = lstatSync(lockPath);
      if (!st.isFile() || st.nlink !== 1 || st.size > 64 || onDisk.ino !== st.ino || onDisk.dev !== st.dev) {
        throw new NativeError('config', `${LOCK_NAME} is not a dedicated coordination file (regular, one link, at most 64 bytes); remove it and restart`);
      }
    } catch (e) {
      closeSync(lockFd);
      throw e;
    }
    const lockId = fstatSync(lockFd);

    // Private state directory: it must be a real directory owned by this user with mode 0700 before any native
    // bytes are copied into it (an existing directory is tightened to 0700 and re-verified; other owners are refused).
    const stateDir = join(root, STATE_NAME);
    try {
      mkdirSync(stateDir, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const sd = lstatSync(stateDir);
    if (sd.isSymbolicLink() || !sd.isDirectory()) throw new NativeError('config', `${STATE_NAME} must be a real directory`);
    if (typeof process.getuid === 'function' && sd.uid !== process.getuid()) throw new NativeError('config', `${STATE_NAME} is owned by another user (uid ${sd.uid}); remove it`);
    if ((sd.mode & 0o777) !== 0o700) chmodSync(stateDir, 0o700);
    const sd2 = lstatSync(stateDir);
    if (sd2.ino !== sd.ino || (sd2.mode & 0o777) !== 0o700 || sd2.isSymbolicLink()) throw new NativeError('config', `${STATE_NAME} could not be made private (mode 0700)`);

    const host = new Host(root, stateDir, lockFd, { dev: rootStat.dev, ino: rootStat.ino }, { dev: lockId.dev, ino: lockId.ino }, event);
    const names = new Set<string>();
    for (const db of rawDatabases) {
      const dbName = db.name;
      const dbFile = db.file;
      const dbReadOnly = db.readOnly;
      const dbClosed = db.closed === true;
      const devClient = db.devGrantClientToFullAccess;
      const devOdata = db.devGrantFmodataToFullAccess;
      const localFileAccess = db.localFileAccess;
      const earKey = db.earKey;
      if (typeof dbName !== 'string' || !/^[^/\\\x00-\x1f]{1,100}$/.test(dbName) || dbName.startsWith('.') || dbName.startsWith('$')) {
        throw new NativeError('config', `invalid database name ${JSON.stringify(dbName)}`);
      }
      if (earKey !== undefined && typeof earKey !== 'string') {
        throw new NativeError('config', `${dbName}: earKey must be a string`);
      }
      if (dbReadOnly !== undefined && typeof dbReadOnly !== 'boolean') {
        throw new NativeError('config', `${dbName}: readOnly must be true or false (got ${JSON.stringify(dbReadOnly)})`);
      }
      if (db.closed !== undefined && typeof db.closed !== 'boolean') {
        throw new NativeError('config', `${dbName}: closed must be true or false (got ${JSON.stringify(db.closed)})`);
      }
      if (devClient !== undefined && typeof devClient !== 'boolean') {
        throw new NativeError('config', `${dbName}: devGrantClientToFullAccess must be true or false (got ${JSON.stringify(devClient)})`);
      }
      if (devOdata !== undefined && typeof devOdata !== 'boolean') {
        throw new NativeError('config', `${dbName}: devGrantFmodataToFullAccess must be true or false (got ${JSON.stringify(devOdata)})`);
      }
      if (localFileAccess !== undefined && typeof localFileAccess !== 'boolean') {
        throw new NativeError('config', `${dbName}: localFileAccess must be true or false (got ${JSON.stringify(localFileAccess)})`);
      }
      const key = dbName.toLowerCase();
      if (names.has(key)) throw new NativeError('config', `duplicate database name ${dbName}`);
      names.add(key);
      let resolvedPath: string;
      let parentDir: string;
      let parentStat: Stats;
      if (dbClosed) {
        resolvedPath = host.validateRelativeFilePath(dbFile);
        parentDir = dirname(resolvedPath);
        parentStat = rootStat;
      } else {
        resolvedPath = host.resolveFile(dbFile);
        parentDir = dirname(resolvedPath);
        parentStat = lstatSync(parentDir);
      }
      host.#hosted.set(key, {
        dbKey: key,
        name: dbName,
        configuredFile: dbFile,
        readOnly: dbReadOnly,
        closed: dbClosed,
        devGrantFmodataToFullAccess: devOdata,
        devGrantClientToFullAccess: devClient,
        localFileAccess,
        ...(earKey ? { earKey } : {}),
        path: resolvedPath,
        parentDir,
        parentId: Object.freeze({ dev: parentStat.dev, ino: parentStat.ino }),
        handedOff: new Set<Snapshot>(),
        seq: 0,
      });
    }

    // Admission: per-file lock and identity; the same physical file may be admitted once only.
    const admitted = new Map<string, string>();
    for (const h of host.#hosted.values()) {
      if (h.closed) continue;
      try {
        const fd = lockedOpen(h.path, constants.O_RDONLY);
        const st = fstatSync(fd);
        const id = `${st.dev}:${st.ino}`;
        const onDisk = lstatSync(h.path);
        let problem: [string, string] | undefined;
        if (!st.isFile() || onDisk.ino !== st.ino || onDisk.dev !== st.dev) problem = ['changed-during-open', 'file changed while being admitted'];
        else if (st.nlink !== 1) problem = ['hard-link', `file has ${st.nlink} hard links`];
        else if (st.dev === lockId.dev && st.ino === lockId.ino) problem = ['alias', 'file is the ownership lock'];
        else if (admitted.has(id)) problem = ['duplicate-physical-file', `same physical file as ${admitted.get(id)}`];
        if (problem) {
          closeSync(fd);
          h.refused = { code: problem[0], message: `${h.name}: ${problem[1]}` };
          event('host.refused', { db: h.name, code: problem[0], message: h.refused.message });
          continue;
        }
        admitted.set(id, h.name);
        h.inputFd = fd;
      } catch (e) {
        const code = e instanceof NativeError ? e.code : (e as NodeJS.ErrnoException).code ?? 'open-failure';
        h.refused = { code, message: `${h.name}: ${(e as Error).message}` };
        event('host.refused', { db: h.name, code, message: h.refused.message });
      }
    }

    for (const h of host.#hosted.values()) {
      if (h.inputFd === undefined) continue;
      const rec = recoverDatabase(
        {
          stateDir,
          dbKey: h.dbKey,
          configuredFile: h.configuredFile,
          targetPath: h.path,
          parentDir: h.parentDir,
          parentId: h.parentId,
          inputFd: h.inputFd,
          earKey: h.earKey,
        },
        HOST_JOURNAL_AUTHORITY,
      );
      if (!rec.ok) {
        try {
          closeSync(h.inputFd);
        } catch {
        }
        h.inputFd = undefined;
        h.refused = { code: rec.code, message: `${h.name}: recovery refused (${rec.code})` };
        event('host.refused', { db: h.name, code: rec.code, message: h.refused.message });
        continue;
      }
      if (rec.recoveryOutcome) {
        event('host.recover', {
          db: h.name,
          outcome: rec.recoveryOutcome,
          transactionId: rec.transactionId,
          ...(rec.recoveredGeneration !== undefined ? { generation: rec.recoveredGeneration } : {}),
          ...(rec.stageDisposition !== undefined ? { stageDisposition: rec.stageDisposition } : {}),
        });
      }
      if (rec.hasJournal && rec.minGenerationSeq > 0) {
        h.seq = rec.matchedCommittedSha ? rec.minGenerationSeq - 1 : rec.minGenerationSeq;
      }
      h.expectedOpenSha256 = rec.expectedSha256;
    }

    // Leftover generations from an earlier run of this server: only single-link regular files owned by this user are
    // removed; anything else (symlinks, foreign or linked files) is left untouched.
    for (const n of readdirSync(stateDir)) {
      if (!/^gen-.*\.fmp12$/.test(n)) continue;
      const st = lstatSync(join(stateDir, n));
      if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && (typeof process.getuid !== 'function' || st.uid === process.getuid())) rmSync(join(stateDir, n), { force: true });
    }

    ftruncateSync(lockFd, 0);
    writeSync(lockFd, `${process.pid}\n`);
    for (const h of host.#hosted.values()) if (h.inputFd !== undefined) await host.openGeneration(h);
    return host;
  }

  /** Validate relative path syntax inside the hosting root without requiring the file to be open yet. */
  private validateRelativeFilePath(file: string): string {
    if (isAbsolute(file) || file.split(/[\\/]/).some((c) => c === '..' || c === '.' || c === '')) {
      throw new NativeError('config', `file must be a plain relative path inside the hosting root: ${file}`);
    }
    const parts = file.split('/');
    for (const part of parts) {
      if (part.startsWith('.fmr-')) throw new NativeError('config', `${file}: names starting with .fmr- are reserved`);
    }
    return join(this.#rootPath, ...parts);
  }

  /** Resolve a configured file inside the root; every path component must be a real (non-symlink) entry. */
  private resolveFile(file: string): string {
    if (isAbsolute(file) || file.split(/[\\/]/).some((c) => c === '..' || c === '.' || c === '')) throw new NativeError('config', `file must be a plain relative path inside the hosting root: ${file}`);
    const parts = file.split('/');
    let at = this.#rootPath;
    for (const [i, part] of parts.entries()) {
      at = join(at, part);
      if (part.startsWith('.fmr-')) throw new NativeError('config', `${file}: names starting with .fmr- are reserved`);
      const st = lstatSync(at);
      if (st.isSymbolicLink()) throw new NativeError('config', `${file}: ${parts.slice(0, i + 1).join('/')} is a symbolic link`);
      if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) throw new NativeError('config', `${file}: ${parts.slice(0, i + 1).join('/')} is not a ${i < parts.length - 1 ? 'directory' : 'regular file'}`);
    }
    if (realpathSync(at) !== at) throw new NativeError('config', `${file} does not resolve to itself`);
    return at;
  }

  /** Take a consistent private clone of the input and open it as a new generation. */
  private async openGeneration(h: Hosted): Promise<void> {
    const fd = h.inputFd!;
    let clone: string | undefined;
    /** Identity of the inode this attempt created; only that inode may ever be chmodded or unlinked by cleanup. */
    let created: { dev: number; ino: number } | undefined;
    let cloneFd: number | undefined;
    try {
      const before = identityOf(fstatSync(fd));
      const token = randomBytes(6).toString('hex');
      clone = join(this.#stateDirPath, `gen-${h.seq + 1}-${token}.fmp12`);
      // The state directory is verified 0700 and owned by this user, so the clone is never reachable by others even
      // before its own chmod; COPYFILE_EXCL refuses any pre-existing name (including a planted symlink).
      try {
        copyFileSync(h.path, clone, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      } catch (e) {
        // Something else already holds this name: it is not ours, so it is left exactly as found.
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new NativeError('state-collision', `${h.name}: generation name already exists in ${STATE_NAME}; refusing (the existing entry was not touched)`);
        throw e;
      }
      const placed = lstatSync(clone);
      if (placed.isSymbolicLink() || !placed.isFile() || placed.nlink !== 1) throw new NativeError('state-tampered', `${h.name}: generation file is not a private regular file (left untouched)`);
      created = { dev: placed.dev, ino: placed.ino };
      const after = identityOf(fstatSync(fd));
      const onDisk = identityOf(lstatSync(h.path));
      if (!sameIdentity(before, after) || !sameIdentity(before, onDisk)) throw new NativeError('changed-during-open', `${h.name}: file changed while its generation was being taken`);
      chmodSync(clone, 0o400);
      cloneFd = openSync(clone, constants.O_RDONLY | constants.O_NOFOLLOW);
      const cst = fstatSync(cloneFd);
      if (cst.ino !== created.ino || cst.dev !== created.dev) throw new NativeError('state-tampered', `${h.name}: generation file was replaced while opening`);
      if (cst.size !== before.size) throw new NativeError('changed-during-open', `${h.name}: generation copy is incomplete`);
      const sha256 = await sha256File(clone);
      if (h.expectedOpenSha256 !== undefined && sha256 !== h.expectedOpenSha256) {
        throw new NativeError('changed-during-open', `${h.name}: file digest changed after recovery`);
      }
      if (!sameIdentity(before, identityOf(fstatSync(fd)))) throw new NativeError('changed-during-open', `${h.name}: file changed while its generation was being hashed`);
      const gen: Generation = { seq: ++h.seq, sha256, dev: before.dev, ino: before.ino, size: before.size, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, openedAt: new Date().toISOString(), token };
      const own = created;
      let snapRef: Snapshot | undefined;
      const snap = new Snapshot(h.name, cloneFd, gen, () => {
        if (snapRef) h.handedOff.delete(snapRef);
        this.#discard(clone!, own);
      }, h.earKey);
      snapRef = snap;
      h.current = snap;
      cloneFd = undefined;
      h.clonePath = clone;
      h.expectedOpenSha256 = undefined;
      h.refused = undefined;
      this.#event('host.open', { db: h.name, generation: gen.seq, sha256, size: gen.size, devGrantFmodataToFullAccess: h.devGrantFmodataToFullAccess === true, localFileAccess: h.localFileAccess === true });
      if (h.localFileAccess === true) this.#event('policy.local-file-access', { db: h.name, note: 'local unhosted file access enabled on loopback (network extended privileges not required; native account and privilege-set rules enforced)' });
      if (h.devGrantClientToFullAccess === true) this.#event('policy.dev-override', { db: h.name, override: 'fmwebdirect/fmapp granted to [Full Access] for the client channel (development only; FileMaker would refuse)' });
      if (h.devGrantFmodataToFullAccess === true) this.#event('policy.dev-override', { db: h.name, override: 'fmodata granted to [Full Access] (development only; FileMaker Server would refuse)' });
    } catch (e) {
      if (cloneFd !== undefined) closeSync(cloneFd);
      if (clone && created) this.#discard(clone, created);
      const code = e instanceof NativeError ? e.code : 'parse-failure';
      h.refused = { code, message: e instanceof Error ? e.message : String(e) };
      this.#event('host.refused', { db: h.name, code, message: h.refused.message });
    }
  }

  /** Remove a generation file only if the path still names the inode this process created. */
  #discard(path: string, created: { dev: number; ino: number }): void {
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink() || !st.isFile() || st.dev !== created.dev || st.ino !== created.ino) return;
      chmodSync(path, 0o600);
      unlinkSync(path);
    } catch {
      /* already gone */
    }
  }

  databases(): DatabaseConfig[] {
    return [...this.#hosted.values()].map(cloneDatabaseConfig);
  }

  /** Databases owned by config.json (excludes portal-managed hosted files whose state is persisted in PortalStore). */
  persistedConfigDatabases(): DatabaseConfig[] {
    return [...this.#hosted.values()].filter((h) => !h.managedExternally).map(cloneDatabaseConfig);
  }

  /** Mark a database as managed outside config.json (e.g. PortalStore) so admin config saves never duplicate it. */
  markManagedExternally(name: string, managedExternally: boolean): void {
    const h = this.#hosted.get(name.toLowerCase());
    if (h) h.managedExternally = managedExternally;
  }

  config(name: string): DatabaseConfig | undefined {
    const h = this.#hosted.get(name.toLowerCase());
    return h ? cloneDatabaseConfig(h) : undefined;
  }

  #checkInput(h: Hosted, snap: Snapshot): string | undefined {
    let changed: string | undefined;
    try {
      const g = snap.generation;
      const onDisk = lstatSync(h.path);
      const handle = fstatSync(h.inputFd!);
      if (onDisk.isSymbolicLink() || onDisk.ino !== g.ino || onDisk.dev !== g.dev) changed = 'file-replaced';
      else if (!sameIdentity(identityOf(handle), { dev: g.dev, ino: g.ino, size: g.size, mtimeMs: g.mtimeMs, ctimeMs: g.ctimeMs })) changed = 'file-modified';
    } catch {
      changed = 'file-missing';
    }
    if (changed && h.current === snap) {
      h.current = undefined;
      h.handedOff.clear();
      h.refused = { code: changed, message: `${h.name} changed on disk (${changed}); closed and no longer served until restart` };
      snap.retire();
      this.#event('host.close', { db: h.name, generation: snap.generation.seq, reason: changed });
    }
    return changed;
  }

  #retireWithReason(h: Hosted, snap: Snapshot, reason: string): void {
    if (h.current === snap) {
      h.current = undefined;
      h.handedOff.clear();
      h.refused = { code: reason, message: `${h.name} changed on disk (${reason}); closed and no longer served until restart` };
      snap.retire();
      this.#event('host.close', { db: h.name, generation: snap.generation.seq, reason });
    }
  }

  #quarantine(h: Hosted, snap: Snapshot, reason: string, extraFdToHold?: number, closeOldFd?: number): void {
    h.current = undefined;
    h.handedOff.clear();
    h.refused = { code: reason, message: `${h.name} quarantined after durability failure (${reason}); restart recovery required` };
    if (extraFdToHold !== undefined) {
      h.quarantinedFds ??= [];
      h.quarantinedFds.push(extraFdToHold);
    }
    if (closeOldFd !== undefined) {
      try {
        closeSync(closeOldFd);
      } catch {
      }
    }
    try {
      snap.retire();
    } catch {
    }
    try {
      this.#event('host.quarantine', { db: h.name, generation: snap.generation.seq, reason });
    } catch {
    }
  }

  #beginInFlight(): { readonly ok: true; readonly finish: () => void } | { readonly ok: false; readonly code: string } {
    if (this.#closing || this.#closed) {
      return { ok: false, code: 'host-closed' };
    }
    this.#activeTxCount++;
    let done = false;
    return {
      ok: true,
      finish: () => {
        if (done) return;
        done = true;
        this.#activeTxCount--;
        if (this.#activeTxCount === 0 && this.#closing) {
          this.#releaseAllLocks();
          while (this.#drainWaiters.length > 0) {
            const w = this.#drainWaiters.shift();
            w?.();
          }
        }
      },
    };
  }

  #releaseAllLocks(): unknown[] {
    const errors: unknown[] = [];
    for (const h of this.#hosted.values()) {
      const fd = h.inputFd;
      if (fd !== undefined) {
        h.inputFd = undefined;
        try {
          closeSync(fd);
        } catch (e) {
          errors.push(e);
        }
      }
      if (h.quarantinedFds && h.quarantinedFds.length > 0) {
        const extra = h.quarantinedFds.splice(0, h.quarantinedFds.length);
        for (const qfd of extra) {
          try {
            closeSync(qfd);
          } catch (e) {
            errors.push(e);
          }
        }
      }
    }
    const rootLockFd = this.#lockFd;
    if (rootLockFd !== undefined) {
      this.#lockFd = undefined;
      try {
        closeSync(rootLockFd);
      } catch (e) {
        errors.push(e);
      }
    }
    return errors;
  }

  #openCommittedGeneration(
    h: Hosted,
    targetGeneration: number,
    expectedSha256: string,
    committedStat: Stats,
    committedInode: { readonly dev: number; readonly ino: number; readonly size: number },
  ): { ok: true; snapshot: Snapshot; clonePath: string } | { ok: false; code: string } {
    const fd = h.inputFd;
    if (fd === undefined) return { ok: false, code: 'post-rename-reopen-failed' };
    let clone: string | undefined;
    let created: { dev: number; ino: number } | undefined;
    let cloneFd: number | undefined;
    let transferred = false;
    try {
      const before = identityOf(committedStat);
      const token = randomBytes(6).toString('hex');
      clone = join(this.#stateDirPath, `gen-${targetGeneration}-${token}.fmp12`);
      copyFileSync(h.path, clone, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      const placed = lstatSync(clone);
      if (placed.isSymbolicLink() || !placed.isFile() || placed.nlink !== 1) {
        return { ok: false, code: 'post-rename-reopen-failed' };
      }
      created = { dev: placed.dev, ino: placed.ino };
      const after = identityOf(fstatSync(fd));
      const onDisk = identityOf(lstatSync(h.path));
      if (
        !sameIdentity(before, after) ||
        !sameIdentity(before, onDisk) ||
        after.dev !== committedInode.dev ||
        after.ino !== committedInode.ino ||
        after.size !== committedInode.size
      ) {
        return { ok: false, code: 'post-rename-identity-mismatch' };
      }
      chmodSync(clone, 0o400);
      cloneFd = openSync(clone, constants.O_RDONLY | constants.O_NOFOLLOW);
      const cst = fstatSync(cloneFd);
      if (cst.ino !== created.ino || cst.dev !== created.dev || cst.size !== committedInode.size) {
        return { ok: false, code: 'post-rename-reopen-failed' };
      }
      const sha256 = sha256FdSync(cloneFd, committedInode.size);
      if (sha256 !== expectedSha256) {
        return { ok: false, code: 'post-rename-digest-mismatch' };
      }
      if (!sameIdentity(before, identityOf(fstatSync(fd)))) {
        return { ok: false, code: 'post-rename-identity-mismatch' };
      }
      const gen: Generation = {
        seq: targetGeneration,
        sha256,
        dev: before.dev,
        ino: before.ino,
        size: before.size,
        mtimeMs: before.mtimeMs,
        ctimeMs: before.ctimeMs,
        openedAt: new Date().toISOString(),
        token,
      };
      const own = created;
      const clonePath = clone;
      let snapRef: Snapshot | undefined;
      const snapshot = new Snapshot(h.name, cloneFd, gen, () => {
        if (snapRef) h.handedOff.delete(snapRef);
        this.#discard(clonePath, own);
      }, h.earKey);
      snapRef = snapshot;
      cloneFd = undefined;
      transferred = true;
      return { ok: true, snapshot, clonePath };
    } catch {
      return { ok: false, code: 'post-rename-reopen-failed' };
    } finally {
      if (!transferred) {
        if (cloneFd !== undefined) {
          try {
            closeSync(cloneFd);
          } catch {
          }
        }
        if (clone && created) {
          this.#discard(clone, created);
        }
      }
    }
  }

  #commitCandidate(h: Hosted, snap: Snapshot, req: InternalHostCommitRequest): InternalHostCommitOutcome {
    let phase: 'before-intent' | 'after-intent' | 'after-rename' = 'before-intent';
    let activeAbort: ((code: string) => InternalHostCommitOutcome) | undefined;
    let savedOldInputFd: number | undefined;
    try {
      if (this.#closing || this.#closed) {
        return { ok: false, kind: 'pre-rename', code: 'host-closed' };
      }
      try {
        this.#verifyStageEnvironment(h, snap);
      } catch (err) {
        const code = err instanceof NativeError ? err.code : 'host-verification-failed';
        return { ok: false, kind: 'pre-rename', code };
      }
      if (req.oldSha256 !== snap.generation.sha256 || req.oldSha256 === req.newSha256) {
        return { ok: false, kind: 'pre-rename', code: 'source-digest-mismatch' };
      }
      const stageOwn = verifyPrivateStageOwned(req.stage);
      if (!stageOwn.ok) {
        return { ok: false, kind: 'pre-rename', code: stageOwn.code };
      }
      if (req.stage.expectedSha256 !== req.newSha256 || !req.stage.owned) {
        return { ok: false, kind: 'pre-rename', code: 'candidate-digest-mismatch' };
      }
      if (!isConsistentTxBinding(req)) {
        return { ok: false, kind: 'pre-rename', code: 'journal-intent-invalid' };
      }

      const targetGeneration = h.seq + 1;
      const intent: DurableIntentRecord = {
        schema: 'fmr-p6-intent/v1',
        transactionId: req.transactionId,
        dbId: dbJournalId(h.dbKey),
        fileDigest: configuredFileDigest(h.configuredFile),
        accountId: req.accountId,
        privilegeSetId: req.privilegeSetId,
        channel: req.channel,
        requestDigest: req.requestDigest,
        planId: req.planId,
        profileId: req.profileId,
        oldGeneration: snap.generation.seq,
        targetGeneration,
        oldSha256: snap.generation.sha256,
        newSha256: req.newSha256,
        oldInode: {
          dev: snap.generation.dev,
          ino: snap.generation.ino,
          size: snap.generation.size,
        },
        stageInode: {
          dev: req.stage.owned.dev,
          ino: req.stage.owned.ino,
          size: req.stage.expectedSize,
        },
        stageBasename: req.stage.stageBasename,
        tableId: req.tableId,
        operation: req.operation,
        recordId: req.recordId,
        expectedRecordModId: req.expectedRecordModId,
        nextRecordModId: req.nextRecordModId,
        recordVersions: req.recordVersions,
        ...(req.designResults ? { designResults: req.designResults } : {}),
        ...(req.designHandles ? { designHandles: req.designHandles } : {}),
        createdAt: new Date().toISOString(),
      };

      const intentWrite = writeDurableIntent(
        this.#stateDirPath,
        h.dbKey,
        h.configuredFile,
        intent,
        HOST_JOURNAL_AUTHORITY,
      );
      if (!intentWrite.ok) {
        if (intentWrite.installedOnDisk) {
          const cleanup = discardPrivateStage(req.stage);
          this.#quarantine(h, snap, intentWrite.code);
          return {
            ok: false,
            kind: 'pre-rename',
            code: intentWrite.code,
            quarantined: true,
            stageCleaned: cleanup.cleaned,
            cleanupCode: cleanup.code,
          };
        }
        return { ok: false, kind: 'pre-rename', code: intentWrite.code };
      }
      phase = 'after-intent';

      const abortAfterIntent = (code: string): InternalHostCommitOutcome => {
        const cleanup = discardPrivateStage(req.stage);
        const stageDisposition: 'removed' | 'already-absent' | 'preserved-unowned' | 'cleanup-failed' = cleanup.cleaned
          ? 'removed'
          : cleanup.code === 'stage-cleanup-missing'
            ? 'already-absent'
            : cleanup.code === 'stage-cleanup-foreign-inode'
              ? 'preserved-unowned'
              : 'cleanup-failed';
        const abandonRes = abandonDurableIntent(
          this.#stateDirPath,
          h.dbKey,
          h.configuredFile,
          intent,
          stageDisposition,
          code,
          HOST_JOURNAL_AUTHORITY,
        );
        if (!abandonRes.ok) {
          this.#quarantine(h, snap, abandonRes.code);
          return {
            ok: false,
            kind: 'pre-rename',
            code: abandonRes.code,
            quarantined: true,
            stageCleaned: cleanup.cleaned,
            cleanupCode: cleanup.code,
          };
        }
        return {
          ok: false,
          kind: 'pre-rename',
          code,
          stageCleaned: cleanup.cleaned,
          cleanupCode: cleanup.code,
        };
      };
      activeAbort = abortAfterIntent;

      if (this.#closing || this.#closed) {
        return abortAfterIntent('host-closed');
      }
      try {
        this.#verifyStageEnvironment(h, snap);
      } catch (err) {
        const code = err instanceof NativeError ? err.code : 'host-verification-failed';
        return abortAfterIntent(code);
      }

      const oldInputFd = h.inputFd;
      if (oldInputFd === undefined) {
        return abortAfterIntent('closed');
      }
      savedOldInputFd = oldInputFd;

      const commitRes = commitPrivateStageToTarget({
        state: req.stage,
        targetBasename: basename(h.path),
        targetPath: h.path,
        sourceFd: oldInputFd,
        expectedSourceId: {
          dev: snap.generation.dev,
          ino: snap.generation.ino,
          size: snap.generation.size,
          mtimeMs: snap.generation.mtimeMs,
          ctimeMs: snap.generation.ctimeMs,
        },
        expectedSourceSha256: snap.generation.sha256,
      });

      if (!commitRes.ok) {
        if (commitRes.renamed === false) {
          return abortAfterIntent(commitRes.code);
        }
        phase = 'after-rename';
        h.inputFd = commitRes.committedFd;
        if (commitRes.renamed === true) {
          this.#quarantine(h, snap, commitRes.code, undefined, oldInputFd);
        } else {
          this.#quarantine(h, snap, commitRes.code, oldInputFd, undefined);
        }
        return { ok: false, kind: 'post-rename-uncertain', code: commitRes.code };
      }

      phase = 'after-rename';
      h.inputFd = commitRes.committedFd;
      const reopened = this.#openCommittedGeneration(
        h,
        intent.targetGeneration,
        intent.newSha256,
        commitRes.committedStat,
        commitRes.committedInode,
      );
      if (!reopened.ok) {
        this.#quarantine(h, snap, reopened.code, undefined, oldInputFd);
        return { ok: false, kind: 'post-rename-uncertain', code: reopened.code };
      }

      const fin = finalizeDurableCommit(
        {
          stateDir: this.#stateDirPath,
          dbKey: h.dbKey,
          configuredFile: h.configuredFile,
          targetPath: h.path,
          inputFd: commitRes.committedFd,
          intent,
          recovered: false,
        },
        HOST_JOURNAL_AUTHORITY,
      );
      if (!fin.ok) {
        try {
          reopened.snapshot.retire();
        } catch {
        }
        this.#quarantine(h, snap, fin.code, undefined, oldInputFd);
        return { ok: false, kind: 'post-rename-uncertain', code: fin.code };
      }

      h.seq = intent.targetGeneration;
      h.handedOff.add(snap);
      h.current = reopened.snapshot;
      h.clonePath = reopened.clonePath;
      snap.retire();
      try {
        closeSync(oldInputFd);
      } catch {
      }
      try {
        this.#event('host.commit', {
          db: h.name,
          transactionId: intent.transactionId,
          oldGeneration: intent.oldGeneration,
          generation: intent.targetGeneration,
          sha256: intent.newSha256,
        });
      } catch {
      }
      return { ok: true, receipt: fin.receipt };
    } catch {
      if (phase === 'after-rename') {
        this.#quarantine(h, snap, 'post-rename-unexpected-error', undefined, savedOldInputFd);
        return { ok: false, kind: 'post-rename-uncertain', code: 'post-rename-unexpected-error' };
      }
      if (phase === 'after-intent' && activeAbort) {
        try {
          return activeAbort('commit-unexpected-error');
        } catch {
          this.#quarantine(h, snap, 'commit-unexpected-error');
          return { ok: false, kind: 'pre-rename', code: 'commit-unexpected-error', quarantined: true };
        }
      }
      return { ok: false, kind: 'pre-rename', code: 'commit-unexpected-error' };
    }
  }

  #acquireTxSession(dbKey: string): InternalHostTxSession {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const h = this.#hosted.get(dbKey);
    if (!h) throw new NativeError('no-database', 'unknown database');
    if (h.closed || h.closing || h.refused || !h.current || h.inputFd === undefined) {
      throw new NativeError(h.refused?.code ?? 'closed', h.refused?.message ?? 'database closed');
    }
    const snap = h.current;
    this.#verifyStageEnvironment(h, snap);
    const releaseLease = snap.lease();
    return Object.freeze(
      Object.assign(Object.create(null) as Record<string, unknown>, {
        database: h.name,
        dbKey: h.dbKey,
        configuredFile: h.configuredFile,
        snapshot: snap,
        parentDir: h.parentDir,
        parentId: Object.freeze({ dev: h.parentId.dev, ino: h.parentId.ino }),
        sourceDev: snap.generation.dev,
        earKey: h.earKey,
        readSourceBytes: (): Buffer => this.#readInputPositional(h, snap),
        confirmUnchanged: (): void => this.#verifyStageEnvironment(h, snap),
        lookupReceipt: (transactionId: string): ReceiptLookupResult => {
          const res = lookupDurableReceipt(this.#stateDirPath, h.dbKey, h.configuredFile, transactionId);
          if (res.status === 'corrupt' && res.quarantine) {
            this.#quarantine(h, snap, res.code);
          }
          return res;
        },
        commitCandidate: (req: InternalHostCommitRequest): InternalHostCommitOutcome =>
          this.#commitCandidate(h, snap, req),
        releaseLease,
      }),
    ) as InternalHostTxSession;
  }

  #verifyStageEnvironment(h: Hosted, snap: Snapshot): void {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    let rootSt: Stats;
    try {
      rootSt = lstatSync(this.#rootPath);
    } catch {
      throw new NativeError('root-changed', 'hosting root is unavailable');
    }
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory() || rootSt.dev !== this.#rootId.dev || rootSt.ino !== this.#rootId.ino) {
      throw new NativeError('root-changed', 'hosting root identity changed');
    }
    try {
      if (realpathSync(this.#rootPath) !== this.#rootPath) throw new NativeError('root-changed', 'hosting root realpath changed');
    } catch (e) {
      if (e instanceof NativeError) throw e;
      throw new NativeError('root-changed', 'hosting root realpath failed');
    }

    const lockPath = join(this.#rootPath, LOCK_NAME);
    const lockFd = this.#lockFd;
    if (lockFd === undefined) throw new NativeError('host-closed', 'host is closed');
    let lockFdSt: Stats;
    let lockDiskSt: Stats;
    try {
      lockFdSt = fstatSync(lockFd);
      lockDiskSt = lstatSync(lockPath);
    } catch {
      throw new NativeError('lock-changed', 'host ownership lock is unavailable');
    }
    if (
      !lockFdSt.isFile() ||
      lockFdSt.nlink !== 1 ||
      lockFdSt.size > 64 ||
      lockFdSt.dev !== this.#lockId.dev ||
      lockFdSt.ino !== this.#lockId.ino ||
      lockDiskSt.isSymbolicLink() ||
      !lockDiskSt.isFile() ||
      lockDiskSt.nlink !== 1 ||
      lockDiskSt.dev !== this.#lockId.dev ||
      lockDiskSt.ino !== this.#lockId.ino ||
      (typeof process.getuid === 'function' && (lockFdSt.uid !== process.getuid() || lockDiskSt.uid !== process.getuid()))
    ) {
      throw new NativeError('lock-changed', 'host ownership lock identity changed');
    }

    const parts = h.configuredFile.split('/');
    let at = this.#rootPath;
    for (let i = 0; i < parts.length - 1; i++) {
      at = join(at, parts[i]);
      let dirSt: Stats;
      try {
        dirSt = lstatSync(at);
      } catch {
        throw new NativeError('parent-directory-changed', 'target parent directory is unavailable');
      }
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
        throw new NativeError('parent-directory-changed', 'target parent component is not a real directory');
      }
    }
    if (at !== h.parentDir) throw new NativeError('parent-directory-changed', 'target parent directory mismatch');
    let parentSt: Stats;
    try {
      parentSt = lstatSync(h.parentDir);
      if (realpathSync(h.parentDir) !== h.parentDir) throw new NativeError('parent-directory-changed', 'target parent realpath changed');
    } catch (e) {
      if (e instanceof NativeError) throw e;
      throw new NativeError('parent-directory-changed', 'target parent directory unavailable');
    }
    if (
      parentSt.isSymbolicLink() ||
      !parentSt.isDirectory() ||
      parentSt.dev !== h.parentId.dev ||
      parentSt.ino !== h.parentId.ino ||
      parentSt.dev !== snap.generation.dev
    ) {
      throw new NativeError('parent-directory-changed', 'target parent directory identity or device changed');
    }

    if (h.current !== snap || snap.isRetired || h.refused || h.inputFd === undefined) {
      throw new NativeError(h.refused?.code ?? 'generation-retired', 'generation is no longer current');
    }
    const changed = this.#checkInput(h, snap);
    if (changed) throw new NativeError(changed, `${h.name} changed on disk`);

    const g = snap.generation;
    const expectedId = { dev: g.dev, ino: g.ino, size: g.size, mtimeMs: g.mtimeMs, ctimeMs: g.ctimeMs };
    let onDisk: Stats;
    let handle: Stats;
    try {
      onDisk = lstatSync(h.path);
      handle = fstatSync(h.inputFd);
      if (realpathSync(h.path) !== h.path) {
        this.#retireWithReason(h, snap, 'file-replaced');
        throw new NativeError('file-replaced', `${h.name} path resolution changed`);
      }
    } catch (e) {
      if (e instanceof NativeError) throw e;
      this.#retireWithReason(h, snap, 'file-missing');
      throw new NativeError('file-missing', `${h.name} is missing on disk`);
    }
    if (onDisk.isSymbolicLink() || !onDisk.isFile() || onDisk.dev !== g.dev || onDisk.ino !== g.ino) {
      this.#retireWithReason(h, snap, 'file-replaced');
      throw new NativeError('file-replaced', `${h.name} replaced on disk`);
    }
    if (!handle.isFile() || handle.nlink !== 1 || onDisk.nlink !== 1 || !sameIdentity(identityOf(handle), expectedId) || !sameIdentity(identityOf(onDisk), expectedId)) {
      this.#retireWithReason(h, snap, 'file-modified');
      throw new NativeError('file-modified', `${h.name} modified or hard-linked on disk`);
    }
  }

  #readInputPositional(h: Hosted, snap: Snapshot): Buffer {
    this.#verifyStageEnvironment(h, snap);
    const fd = h.inputFd;
    if (fd === undefined) throw new NativeError('closed', 'input descriptor closed');
    const size = snap.generation.size;
    if (!Number.isInteger(size) || size <= 0) {
      this.#retireWithReason(h, snap, 'file-modified');
      throw new NativeError('file-modified', 'invalid hosted input size');
    }
    const buf = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const got = readSync(fd, buf, offset, size - offset, offset);
      if (got <= 0) {
        this.#retireWithReason(h, snap, 'file-modified');
        throw new NativeError('file-modified', 'short read while reading hosted input');
      }
      offset += got;
    }
    const probe = Buffer.allocUnsafe(1);
    if (readSync(fd, probe, 0, 1, size) !== 0) {
      this.#retireWithReason(h, snap, 'file-modified');
      throw new NativeError('file-modified', 'hosted input grew during read');
    }
    this.#verifyStageEnvironment(h, snap);
    const actualSha = createHash('sha256').update(buf).digest('hex');
    if (actualSha !== snap.generation.sha256) {
      this.#retireWithReason(h, snap, 'file-modified');
      throw new NativeError('source-digest-mismatch', 'hosted input digest does not match current generation');
    }
    return buf;
  }

  #acquireStageSession(dbKey: string): HostStageSession {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const h = this.#hosted.get(dbKey);
    if (!h) throw new NativeError('no-database', 'unknown database');
    if (h.closed || h.closing || h.refused || !h.current || h.inputFd === undefined) {
      throw new NativeError(h.refused?.code ?? 'closed', h.refused?.message ?? 'database closed');
    }
    const snap = h.current;
    this.#verifyStageEnvironment(h, snap);
    const releaseLease = snap.lease();
    return Object.freeze(
      Object.assign(Object.create(null) as Record<string, unknown>, {
        database: h.name,
        snapshot: snap,
        parentDir: h.parentDir,
        parentId: Object.freeze({ dev: h.parentId.dev, ino: h.parentId.ino }),
        sourceDev: snap.generation.dev,
        earKey: h.earKey,
        readSourceBytes: (): Buffer => this.#readInputPositional(h, snap),
        confirmUnchanged: (): void => this.#verifyStageEnvironment(h, snap),
        releaseLease,
      }),
    ) as HostStageSession;
  }

  /** Pin the current generation for one request; refuses a file whose input changed since the generation was taken. */
  acquire(name: string): { snapshot: Snapshot; release: () => void } {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const h = this.#hosted.get(name.toLowerCase());
    if (!h) throw new NativeError('no-database', 'unknown database');
    if (h.closed || h.closing || h.refused || !h.current) throw new NativeError(h.refused?.code ?? 'closed', h.refused?.message ?? 'database closed');
    const snap = h.current;
    const changed = this.#checkInput(h, snap);
    if (changed) throw new NativeError(changed, `${h.name} changed on disk`);
    return { snapshot: snap, release: snap.lease() };
  }

  /** Call before publishing a response built from `snap`: refuses it if the input changed meanwhile. */
  confirm(snap: Snapshot): void {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const h = this.#hosted.get(snap.database.toLowerCase());
    if (!h) throw new NativeError('no-database', 'unknown database');
    if (h.closed || h.closing || h.refused || !h.current || h.inputFd === undefined) {
      throw new NativeError(h.refused?.code ?? 'generation-retired', 'the file changed while the request ran');
    }
    const changed = this.#checkInput(h, h.current);
    if (changed) throw new NativeError(changed, 'the file changed while the request ran');
    if (h.current === snap) return;
    if (h.handedOff.has(snap) && snap.generation.seq < h.current.generation.seq) return;
    throw new NativeError('generation-retired', 'the file changed while the request ran');
  }

  status(): { name: string; generation?: number; sha256?: string; refused?: string }[] {
    return [...this.#hosted.values()].map((h) => ({ name: h.name, generation: h.current?.generation.seq, sha256: h.current?.generation.sha256, refused: h.refused?.code ?? (h.closed ? 'closed' : undefined) }));
  }

  adminStatus(): AdminDatabaseStatus[] {
    return [...this.#hosted.values()].map(toAdminDatabaseStatus);
  }

  adminDatabaseStatus(name: string): AdminDatabaseStatus | undefined {
    const h = this.#hosted.get(name.toLowerCase());
    return h ? toAdminDatabaseStatus(h) : undefined;
  }

  activeTransactionCount(): number {
    return this.#activeTxCount;
  }

  /** Verify the hosting root directory and host ownership lock are intact (for safe admin upload staging). */
  verifyHostingRootIntact(): { readonly dev: number; readonly ino: number } {
    if (this.#closing || this.#closed || this.#lockFd === undefined) {
      throw new NativeError('host-closed', 'host is closed');
    }
    const rootSt = lstatSync(this.#rootPath);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory() || rootSt.dev !== this.#rootId.dev || rootSt.ino !== this.#rootId.ino) {
      throw new NativeError('root-changed', 'hosting root identity changed');
    }
    if (realpathSync(this.#rootPath) !== this.#rootPath) {
      throw new NativeError('root-changed', 'hosting root realpath changed');
    }
    const lockFdSt = fstatSync(this.#lockFd);
    if (lockFdSt.dev !== this.#lockId.dev || lockFdSt.ino !== this.#lockId.ino) {
      throw new NativeError('lock-changed', 'host ownership lock identity changed');
    }
    return { dev: rootSt.dev, ino: rootSt.ino };
  }

  async #admitAndOpenHosted(h: Hosted): Promise<void> {
    this.verifyHostingRootIntact();
    const resolvedPath = this.resolveFile(h.configuredFile);
    const parentDir = dirname(resolvedPath);
    const parentStat = lstatSync(parentDir);
    h.path = resolvedPath;
    h.parentDir = parentDir;
    h.parentId = Object.freeze({ dev: parentStat.dev, ino: parentStat.ino });

    const fd = lockedOpen(h.path, constants.O_RDONLY);
    try {
      const st = fstatSync(fd);
      const onDisk = lstatSync(h.path);
      let problem: [string, string] | undefined;
      if (!st.isFile() || onDisk.ino !== st.ino || onDisk.dev !== st.dev) {
        problem = ['changed-during-open', 'file changed while being admitted'];
      } else if (st.nlink !== 1) {
        problem = ['hard-link', `file has ${st.nlink} hard links`];
      } else if (st.dev === this.#lockId.dev && st.ino === this.#lockId.ino) {
        problem = ['alias', 'file is the ownership lock'];
      } else {
        for (const other of this.#hosted.values()) {
          if (other === h || other.inputFd === undefined) continue;
          const ost = fstatSync(other.inputFd);
          if (ost.dev === st.dev && ost.ino === st.ino) {
            problem = ['duplicate-physical-file', `same physical file as ${other.name}`];
            break;
          }
        }
      }
      if (problem) {
        closeSync(fd);
        h.refused = { code: problem[0], message: `${h.name}: ${problem[1]}` };
        this.#event('host.refused', { db: h.name, code: problem[0], message: h.refused.message });
        throw new NativeError(problem[0], h.refused.message);
      }
      h.inputFd = fd;
    } catch (e) {
      if (h.inputFd !== fd) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      throw e;
    }

    const rec = recoverDatabase(
      {
        stateDir: this.#stateDirPath,
        dbKey: h.dbKey,
        configuredFile: h.configuredFile,
        targetPath: h.path,
        parentDir: h.parentDir,
        parentId: h.parentId,
        inputFd: h.inputFd,
        earKey: h.earKey,
      },
      HOST_JOURNAL_AUTHORITY,
    );
    if (!rec.ok) {
      const badFd = h.inputFd;
      h.inputFd = undefined;
      try { closeSync(badFd); } catch { /* ignore */ }
      h.refused = { code: rec.code, message: `${h.name}: recovery refused (${rec.code})` };
      this.#event('host.refused', { db: h.name, code: rec.code, message: h.refused.message });
      throw new NativeError(rec.code, h.refused.message);
    }
    if (rec.recoveryOutcome) {
      this.#event('host.recover', {
        db: h.name,
        outcome: rec.recoveryOutcome,
        transactionId: rec.transactionId,
        ...(rec.recoveredGeneration !== undefined ? { generation: rec.recoveredGeneration } : {}),
        ...(rec.stageDisposition !== undefined ? { stageDisposition: rec.stageDisposition } : {}),
      });
    }
    if (rec.hasJournal && rec.minGenerationSeq > 0) {
      h.seq = rec.matchedCommittedSha ? rec.minGenerationSeq - 1 : Math.max(h.seq, rec.minGenerationSeq);
    }
    h.expectedOpenSha256 = rec.expectedSha256;
    await this.openGeneration(h);
    if (h.refused || !h.current) {
      const badFd = h.inputFd;
      h.inputFd = undefined;
      if (badFd !== undefined) {
        try { closeSync(badFd); } catch { /* ignore */ }
      }
      throw new NativeError(h.refused?.code ?? 'open-failed', h.refused?.message ?? `${h.name}: failed to open`);
    }
  }

  /** Register a new database at runtime (optionally admitting and opening it immediately). */
  async addDatabase(
    cfg: DatabaseConfig,
    opts?: { open?: boolean; rollbackOnOpenFailure?: boolean; managedExternally?: boolean },
  ): Promise<AdminDatabaseStatus> {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const dbName = cfg.name;
    const dbFile = cfg.file;
    if (typeof dbName !== 'string' || !/^[^/\\\x00-\x1f]{1,100}$/.test(dbName) || dbName.startsWith('.') || dbName.startsWith('$')) {
      throw new NativeError('config', `invalid database name ${JSON.stringify(dbName)}`);
    }
    if (cfg.readOnly !== undefined && typeof cfg.readOnly !== 'boolean') {
      throw new NativeError('config', `${dbName}: readOnly must be true or false`);
    }
    const key = dbName.toLowerCase();
    return withDatabaseWriteQueue(this, key, async () => {
      if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
      if (this.#hosted.has(key)) throw new NativeError('duplicate-database', `database ${dbName} already exists`);
      const validatedPath = this.validateRelativeFilePath(dbFile);
      for (const existing of this.#hosted.values()) {
        if (existing.configuredFile.toLowerCase() === dbFile.toLowerCase()) {
          throw new NativeError('duplicate-file', `file ${dbFile} is already registered as ${existing.name}`);
        }
      }
      const shouldOpen = opts?.open !== false && cfg.closed !== true;
      const h: Hosted = {
        dbKey: key,
        name: dbName,
        configuredFile: dbFile,
        readOnly: cfg.readOnly,
        closed: !shouldOpen,
        devGrantFmodataToFullAccess: cfg.devGrantFmodataToFullAccess,
        devGrantClientToFullAccess: cfg.devGrantClientToFullAccess,
        localFileAccess: cfg.localFileAccess,
        path: validatedPath,
        parentDir: dirname(validatedPath),
        parentId: this.#rootId,
        handedOff: new Set<Snapshot>(),
        managedExternally: opts?.managedExternally === true,
        seq: 0,
      };
      this.#hosted.set(key, h);
      if (!shouldOpen) {
        this.#event('host.registered-closed', { db: h.name });
        return toAdminDatabaseStatus(h);
      }
      try {
        await this.#admitAndOpenHosted(h);
        return toAdminDatabaseStatus(h);
      } catch (e) {
        if (opts?.rollbackOnOpenFailure) {
          this.#hosted.delete(key);
        }
        throw e;
      }
    });
  }

  /** Admit and open a configured database that is currently closed or refused. */
  async openDatabase(name: string): Promise<AdminDatabaseStatus> {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const key = name.toLowerCase();
    return withDatabaseWriteQueue(this, key, async () => {
      if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
      const h = this.#hosted.get(key);
      if (!h) throw new NativeError('no-database', 'unknown database');
      if (!h.closed && !h.closing && !h.refused && h.current && h.inputFd !== undefined) {
        return toAdminDatabaseStatus(h);
      }
      // Clean up any stale refused fd before re-admitting.
      if (h.inputFd !== undefined) {
        const oldFd = h.inputFd;
        h.inputFd = undefined;
        try { closeSync(oldFd); } catch { /* ignore */ }
      }
      h.closed = false;
      h.closing = false;
      h.refused = undefined;
      try {
        await this.#admitAndOpenHosted(h);
      } catch (e) {
        h.closed = true;
        throw e;
      }
      return toAdminDatabaseStatus(h);
    });
  }

  /** Safely drain in-flight writes, retire snapshot, and release the OS lock on one database. */
  async closeDatabase(name: string): Promise<AdminDatabaseStatus> {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const key = name.toLowerCase();
    const initial = this.#hosted.get(key);
    if (!initial) throw new NativeError('no-database', 'unknown database');
    if (initial.closed && !initial.current && initial.inputFd === undefined) {
      return toAdminDatabaseStatus(initial);
    }
    initial.closing = true;
    return withDatabaseWriteQueue(this, key, async () => {
      const h = this.#hosted.get(key);
      if (!h) throw new NativeError('no-database', 'unknown database');
      h.handedOff.clear();
      const snap = h.current;
      if (snap) {
        h.current = undefined;
        try {
          this.#event('host.close', { db: h.name, generation: snap.generation.seq, reason: 'admin-close' });
        } catch { /* ignore */ }
        try {
          snap.retire();
        } catch { /* ignore */ }
      }
      if (h.inputFd !== undefined) {
        const fd = h.inputFd;
        h.inputFd = undefined;
        try { closeSync(fd); } catch { /* ignore */ }
      }
      if (h.quarantinedFds && h.quarantinedFds.length > 0) {
        const extra = h.quarantinedFds.splice(0, h.quarantinedFds.length);
        for (const qfd of extra) {
          try { closeSync(qfd); } catch { /* ignore */ }
        }
      }
      h.closed = true;
      h.closing = false;
      h.refused = undefined;
      return toAdminDatabaseStatus(h);
    });
  }

  /** Toggle per-database readOnly live (serialized with the database write queue). */
  async setDatabaseReadOnly(name: string, readOnly: boolean): Promise<AdminDatabaseStatus> {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const key = name.toLowerCase();
    return withDatabaseWriteQueue(this, key, async () => {
      const h = this.#hosted.get(key);
      if (!h) throw new NativeError('no-database', 'unknown database');
      h.readOnly = readOnly;
      this.#event('host.config-updated', { db: h.name, readOnly });
      return toAdminDatabaseStatus(h);
    });
  }

  /** Set or clear the in-memory EAR decryption key for a hosted database (never logged or written to config). */
  async setDatabaseEarKey(
    name: string,
    earKey: string | undefined,
    meta?: { encrypted?: boolean; hint?: string },
  ): Promise<AdminDatabaseStatus> {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const key = name.toLowerCase();
    return withDatabaseWriteQueue(this, key, async () => {
      const h = this.#hosted.get(key);
      if (!h) throw new NativeError('no-database', 'unknown database');
      h.earKey = earKey;
      if (meta?.encrypted !== undefined) h.earEncrypted = meta.encrypted;
      if (meta?.hint !== undefined) h.earHint = meta.hint;
      return toAdminDatabaseStatus(h);
    });
  }

  /** Remove a database from the host (must be closed unless force=true) and optionally delete its .fmp12 file. */
  async removeDatabase(
    name: string,
    opts?: { force?: boolean; keepFile?: boolean },
  ): Promise<{ name: string; file: string; fileDeleted: boolean }> {
    if (this.#closing || this.#closed) throw new NativeError('host-closed', 'host is closed');
    const key = name.toLowerCase();
    const existing = this.#hosted.get(key);
    if (!existing) throw new NativeError('no-database', 'unknown database');
    if (!existing.closed || existing.current || existing.inputFd !== undefined) {
      if (!opts?.force) {
        throw new NativeError('database-open', `database ${existing.name} is open; close it first or pass force=true`);
      }
      await this.closeDatabase(existing.name);
    }
    return withDatabaseWriteQueue(this, key, async () => {
      const h = this.#hosted.get(key);
      if (!h) throw new NativeError('no-database', 'unknown database');
      if (!h.closed || h.current || h.inputFd !== undefined) {
        throw new NativeError('database-open', `database ${h.name} is still open`);
      }
      this.#hosted.delete(key);
      let fileDeleted = false;
      if (!opts?.keepFile) {
        try {
          const targetPath = this.resolveFile(h.configuredFile);
          const st = lstatSync(targetPath);
          if (
            !st.isSymbolicLink() &&
            st.isFile() &&
            st.nlink === 1 &&
            !(st.dev === this.#lockId.dev && st.ino === this.#lockId.ino)
          ) {
            unlinkSync(targetPath);
            syncDirectory(dirname(targetPath));
            fileDeleted = true;
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            this.#event('host.remove-file-error', { db: h.name, code: (e as NodeJS.ErrnoException)?.code ?? 'error' });
          }
        }
      }
      // Clean up per-database durable tx journal directory so a future upload with the same name starts clean.
      try {
        const journalDir = join(this.#stateDirPath, 'tx', `db-${dbJournalId(h.dbKey)}`);
        const jst = lstatSync(journalDir);
        if (!jst.isSymbolicLink() && jst.isDirectory() && (typeof process.getuid !== 'function' || jst.uid === process.getuid())) {
          rmSync(journalDir, { recursive: true, force: true });
        }
      } catch {
        /* no journal dir */
      }
      this.#event('host.remove', { db: h.name, fileDeleted });
      return { name: h.name, file: h.configuredFile, fileDeleted };
    });
  }

  close(): void {
    this.#closing = true;
    this.#closed = true;
    const errors: unknown[] = [];
    for (const h of this.#hosted.values()) {
      h.handedOff.clear();
      const snap = h.current;
      if (snap) {
        h.current = undefined;
        try {
          this.#event('host.close', { db: h.name, generation: snap.generation.seq, reason: 'shutdown' });
        } catch (e) {
          errors.push(e);
        }
        try {
          snap.retire();
        } catch (e) {
          errors.push(e);
        }
      }
    }
    if (this.#activeTxCount === 0) {
      errors.push(...this.#releaseAllLocks());
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'multiple errors during host close');
  }

  async closeAndDrain(): Promise<void> {
    this.close();
    if (this.#activeTxCount > 0) {
      await new Promise<void>((resolve) => {
        this.#drainWaiters.push(resolve);
      });
    }
  }
}

const ALLOWED_UPDATE_KEYS = new Set(['kind', 'tableId', 'recordId', 'set']);
const ALLOWED_INSERT_KEYS = new Set(['kind', 'tableId', 'values']);
const ALLOWED_DELETE_KEYS = new Set(['kind', 'tableId', 'recordId']);
const ALLOWED_VERSION_KEYS = new Set(['generation', 'sourceSha256', 'recordModId']);
const ALLOWED_OPTION_KEYS = new Set(['allowSplit']);
const ALLOWED_TRANSACT_OPTION_KEYS = new Set(['transactionId', 'allowSplit', 'reconcileByReceiptVersion', 'requestKey']);
const ALLOWED_PRINCIPAL_KEYS = new Set([
  'database',
  'generation',
  'accountId',
  'accountName',
  'privilegeSetId',
  'privilegeSetName',
  'profile',
  'devOverride',
  'localFileAccess',
  'channel',
  'layouts',
]);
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
const PRINCIPAL_FORBIDDEN_BYPASS_KEYS = new Set([
  'researchCandidate',
  'dependents',
  'callerSupplied',
  'devGrantFmodataToFullAccess',
  'devGrantClientToFullAccess',
  'bypassR6',
  'skipValidation',
]);

const NON_PLAIN_SENTINEL = Object.freeze(Object.create(null) as Record<string, never>);
const MAX_CLONE_DEPTH = 8;
const PLAN_ID_RE = /^(?:r6[abc]|r7d)_[0-9a-f-]{36}$/i;

const KNOWN_CLEANUP_CODES = new Set([
  'stage-cleanup-missing',
  'stage-cleanup-stat-failed',
  'stage-cleanup-foreign-inode',
  'stage-cleanup-unlink-failed',
  'stage-cleanup-unowned-fd',
  'stage-cleanup-close-failed',
  'stage-handle-invalid',
  'stage-already-committed',
  'stage-cleanup-failed',
]);

const KNOWN_STABLE_REASON_CODES = new Set([
  'missing-principal',
  'invalid-write-operation',
  'invalid-table-id',
  'principal-for-another-database',
  'stale-generation',
  'write-channel-not-odata',
  'dev-override-not-permitted-for-write',
  'malformed-principal-identity',
  'read-only-privilege-set',
  'unsupported-write-policy',
  'read-only-principal-profile',
  'native-fmodata-not-granted',
  'product-write-gate-closed',
  'invalid-operation',
  'invalid-operation-or-table',
  'missing-expected-generation',
  'source-digest-mismatch',
  'replay-bypass-forbidden',
  'delete-not-supported',
  'container-table-not-supported',
  'delete-last-record-not-supported',
  'delete-leaf-boundary-not-supported',
  'delete-record-node-not-supported',
  'duplicate-record-id',
  'table-serial-shape-not-supported',
  'index-state-mismatch',
  'invalid-delete-operation',
  'invalid-expected-version',
  'invalid-delete-options',
  'delete-split-not-supported',
  'invalid-cancellation-option',
  'delete-effects',
  'delete-catalog-digest-mismatch',
  'delete-preflight-target-mismatch',
  'invalid-delete-key-change',
  'invalid-delete-plan',
  'inconsistent-transaction-binding',
  'invalid-allow-split-option',
  'invalid-record-id',
  'missing-expected-record-version',
  'unexpected-record-version-for-insert',
  'unknown-table',
  'record-not-found',
  'malformed-record-version',
  'stale-record-version',
  'invalid-field-map',
  'empty-update-set',
  'repeating-field-not-supported',
  'invalid-field-reference',
  'invalid-field-value-type',
  'raw-inventory-incomplete',
  'raw-occurrence-incomplete',
  'raw-relationship-incomplete',
  'relationship-cascade-unsupported',
  'raw-table-incomplete',
  'raw-field-incomplete',
  'unsupported-autoenter-unknown-option',
  'unsupported-validation-unknown-option',
  'unsupported-lookup-undecodable',
  'reverse-dependency-table-incomplete',
  'reverse-dependency-field-incomplete',
  'reverse-dependency-undecodable-lookup',
  'reverse-dependency-external-lookup',
  'reverse-dependency-lookup',
  'reverse-dependency-unprovable-formula',
  'reverse-dependency-stored-calculation',
  'reverse-dependency-autoenter-calculation',
  'reverse-dependency-validation-calculation',
  'reverse-dependency-transitive-unstored-calculation',
  'unknown-field',
  'caller-cannot-override-calculated-field',
  'caller-cannot-supply-calculated-field',
  'summary-field-not-writable',
  'unsupported-field-kind',
  'global-field-not-supported',
  'unsupported-field-type',
  'wide-field-id-not-supported',
  'caller-cannot-override-autoenter-serial',
  'field-prohibit-modification',
  'caller-cannot-write-autoenter-calculation-field',
  'validation-invalid-number',
  'unsupported-number-storage-form',
  'unsupported-autoenter-value',
  'unsupported-autoenter-data',
  'unsupported-autoenter-calculation',
  'unsupported-autoenter-lookup',
  'unsupported-autoenter-serial-non-numeric',
  'unsupported-autoenter-serial-shape',
  'unsupported-autoenter-serial-on-creation',
  'unsupported-autoenter-serial-mode',
  'unsupported-autoenter-serial-increment',
  'unsupported-autoenter-serial-k12-missing-or-malformed',
  'unsupported-autoenter-serial-k12-non-canonical',
  'unsupported-autoenter-serial-k12-out-of-range',
  'unsupported-autoenter-serial-k12-encoding',
  'unsupported-autoenter-serial-k12-encoding-mismatch',
  'unsupported-autoenter-modification-value',
  'unsupported-autoenter-data-replace',
  'unsupported-multiple-autoenter-serial-fields',
  'unprovable-stored-calculation',
  'stored-calculation-context-mismatch',
  'unsupported-stored-calculation-formula',
  'stored-calculation-session-dependency',
  'unsupported-stored-calculation-dependency',
  'stored-calculation-cycle',
  'unsupported-stored-calculation-shape',
  'unsupported-stored-calculation-expression',
  'unsupported-stored-calculation-input',
  'unprovable-autoenter-calculation',
  'unsupported-autoenter-session-dependency',
  'unsupported-upper-empty-input',
  'unsupported-upper-non-ascii-or-control',
  'unsupported-validation-option',
  'unsupported-validation-allow-override',
  'unsupported-unchanged-field-validation-timing',
  'unsupported-validation-value-list',
  'unsupported-validation-max-length',
  'unsupported-validation-strict-type',
  'unsupported-validation-existing',
  'unsupported-validation-range',
  'unsupported-validation-calculation',
  'unsupported-validation-message-calculation',
  'unsupported-validated-field-shape',
  'unverified-active-validation-always-timing',
  'unverified-active-validation-required-unique',
  'unverified-active-validation-unique',
  'unverified-active-validation-required',
  'unverified-active-validation-required-non-text',
  'unverified-omitted-required-field',
  'validation-required-empty',
  'validation-unique-duplicate',
  'validation-incompatible-assignment',
  'unverified-whitespace-required-field',
  'unsupported-required-text-charset',
  'unverified-omitted-unique-number',
  'unverified-empty-unique-number',
  'unverified-existing-repeating-in-unique-field',
  'unverified-existing-non-numeric-in-unique-field',
  'unverified-duplicate-unique-number',
  'unsupported-r6b-insert-field-type',
  'unverified-incomplete-insert-payload',
  'unsupported-r6b-insert-text-charset',
  'unverified-r6b-insert-whitespace-text',
  'unsupported-index-language',
  'field-serial-k12-shape-not-supported',
  'child-node-field-not-supported',
  'inline-limit-exceeded',
  'non-latin1-scsu-not-supported',
  'indexed-multiline-not-supported',
  'declared-index-absent-in-file',
  'index-segment-bitmap-not-supported',
  'index-sole-key-node-not-supported',
  'index-leaf-boundary-not-supported',
  'spanning-leaf-not-supported',
  'index-key-shape-not-supported',
  'stored-value-form-not-supported',
  'field-storage-state-mismatch',
  'master-list-shape-not-supported',
  'empty-record-not-supported',
  'record-would-hold-no-values',
  'encrypted-file-not-supported',
  'file-header-state-not-supported',
  'native-shape-not-supported',
  'native-preflight-failed',
  'invalid-source-buffer',
  'untrusted-or-forged-plan',
  'snapshot-retired',
  'generation-binding-mismatch',
  'catalog-digest-mismatch',
  'stale-or-revoked-authorization',
  'snapshot-closed',
  'native-edit-failed',
  'unexpected-native-error',
  'candidate-verification-failed',
  'unexpected-candidate-error',
  'invalid-host',
  'invalid-database',
  'host-closed',
  'no-database',
  'closed',
  'owned-elsewhere',
  'unsupported-platform',
  'changed-during-open',
  'hard-link',
  'alias',
  'duplicate-physical-file',
  'open-failure',
  'state-collision',
  'state-tampered',
  'parse-failure',
  'file-replaced',
  'file-modified',
  'file-missing',
  'generation-retired',
  'root-changed',
  'lock-changed',
  'parent-directory-changed',
  'host-acquire-failed',
  'source-read-failed',
  'host-verification-failed',
  'short-read',
  'no-table',
  'unsupported-encrypted',
  'cancelled',
  'invalid-candidate-buffer',
  'candidate-digest-mismatch',
  'stage-hash-failed',
  'stage-name-generation-failed',
  'stage-collision',
  'stage-locked',
  'stage-no-space',
  'stage-permission-denied',
  'stage-symlink-refused',
  'stage-path-missing',
  'stage-device-mismatch',
  'stage-io-error',
  'stage-open-failed',
  'stage-stat-failed',
  'stage-identity-mismatch',
  'stage-mode-failed',
  'stage-short-write',
  'stage-write-failed',
  'stage-sync-failed',
  'stage-readback-failed',
  'stage-readback-size-mismatch',
  'stage-readback-bytes-mismatch',
  'stage-readback-digest-mismatch',
  'stage-registration-failed',
  'stage-handle-invalid',
  'stage-cleanup-failed',
  'stage-unexpected-error',
  'unsafe-request-input',
  'invalid-request-input',
  'invalid-operations-list',
  'empty-operations',
  'multiple-operations-not-supported',
  'invalid-options',
  'unsupported-principal-field',
  'unsupported-version-field',
  'unsupported-operation-field',
  'unsupported-transaction-option',
  'plan-write-failed',
  'stage-refused',
  'stage-failed',
  'invalid-stage-params',
  'invalid-transaction-id',
  'missing-transaction-id',
  'transaction-id-conflict',
  'commit-channel-unavailable',
  'invalid-target-path',
  'stage-already-committed',
  'rename-failed',
  'rename-uncertain',
  'post-rename-sync-failed',
  'post-rename-identity-mismatch',
  'post-rename-reopen-failed',
  'post-rename-digest-mismatch',
  'post-rename-receipt-failed',
  'post-rename-audit-failed',
  'post-rename-state-failed',
  'post-rename-intent-finalize-failed',
  'journal-no-space',
  'journal-permission-denied',
  'journal-collision',
  'journal-symlink-refused',
  'journal-io-error',
  'journal-dir-failed',
  'journal-tampered',
  'journal-sync-failed',
  'journal-temp-unlink-failed',
  'journal-install-verify-failed',
  'journal-missing',
  'journal-read-failed',
  'journal-invalid-name',
  'journal-short-write',
  'journal-write-failed',
  'journal-audit-corrupt',
  'journal-receipt-corrupt',
  'journal-state-corrupt',
  'journal-intent-invalid',
  'journal-intent-already-exists',
  'journal-intent-cleanup-failed',
  'journal-authority-denied',
  'journal-intent-missing',
  'journal-intent-mismatch',
  'recovery-intent-corrupt',
  'recovery-conflicting-evidence',
  'recovery-input-changed',
  'recovery-invalid-file',
  'recovery-read-failed',
  'recovery-native-invalid',
  'recovery-sync-failed',
  'recovery-digest-mismatch',
  'commit-unexpected-error',
  'post-rename-unexpected-error',
  'tx-refused',
  'tx-failed',
  'tx-uncertain',
]);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

function isSafePlainObject(value: unknown): value is Record<string, unknown> {
  if (utilTypes.isProxy(value)) return false;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafePlainArray(value: unknown): value is unknown[] {
  if (utilTypes.isProxy(value)) return false;
  if (!Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Array.prototype;
}

function readOwnDataDescriptor(target: object, key: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (!desc || desc.get !== undefined || desc.set !== undefined || !desc.enumerable || !('value' in desc)) {
    return { ok: false };
  }
  return { ok: true, value: desc.value };
}

function snapshotDataOnly(value: unknown, depth: number, seen: Set<object>): unknown {
  if (utilTypes.isProxy(value)) {
    throw new Error('unsafe-request-input');
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value !== 'object') {
    return NON_PLAIN_SENTINEL;
  }
  if (depth > MAX_CLONE_DEPTH || seen.has(value)) {
    throw new Error('unsafe-request-input');
  }
  if (Array.isArray(value)) {
    if (!isSafePlainArray(value) || Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error('unsafe-request-input');
    }
    const lenDesc = Object.getOwnPropertyDescriptor(value, 'length');
    if (
      !lenDesc ||
      lenDesc.get !== undefined ||
      lenDesc.set !== undefined ||
      !('value' in lenDesc) ||
      typeof lenDesc.value !== 'number' ||
      !Number.isSafeInteger(lenDesc.value) ||
      lenDesc.value < 0
    ) {
      throw new Error('unsafe-request-input');
    }
    const len = lenDesc.value;
    const ownNames = Object.getOwnPropertyNames(value);
    if (ownNames.length !== len + 1) {
      throw new Error('unsafe-request-input');
    }
    seen.add(value);
    const out: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const elem = readOwnDataDescriptor(value, String(i));
      if (!elem.ok) {
        throw new Error('unsafe-request-input');
      }
      out.push(snapshotDataOnly(elem.value, depth + 1, seen));
    }
    seen.delete(value);
    return Object.freeze(out);
  }
  if (!isSafePlainObject(value)) {
    return NON_PLAIN_SENTINEL;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error('unsafe-request-input');
  }
  seen.add(value);
  const out: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    const prop = readOwnDataDescriptor(value, key);
    if (!prop.ok) {
      throw new Error('unsafe-request-input');
    }
    const cloned = snapshotDataOnly(prop.value, depth + 1, seen);
    Object.defineProperty(out, key, {
      value: cloned,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  seen.delete(value);
  return Object.freeze(out);
}

function findUnexpectedKey(obj: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (!isSafePlainObject(obj)) return undefined;
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) return k;
  }
  return undefined;
}

function findForbiddenKey(obj: unknown, forbidden: ReadonlySet<string>): string | undefined {
  if (!isSafePlainObject(obj)) return undefined;
  for (const k of Object.keys(obj)) {
    if (forbidden.has(k)) return k;
  }
  return undefined;
}

function sanitizePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function sanitizeNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function sanitizeReasonCode(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  const colonIdx = raw.indexOf(':');
  const base = colonIdx >= 0 ? raw.slice(0, colonIdx) : raw;
  return KNOWN_STABLE_REASON_CODES.has(base) ? base : fallback;
}

function sanitizeDetailCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const colonIdx = raw.indexOf(':');
  const base = colonIdx >= 0 ? raw.slice(0, colonIdx) : raw;
  return KNOWN_STABLE_REASON_CODES.has(base) ? base : undefined;
}

function sanitizeCleanupCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  return KNOWN_CLEANUP_CODES.has(raw) ? raw : 'stage-cleanup-failed';
}

function sanitizePlanId(raw: unknown): string | undefined {
  return typeof raw === 'string' && PLAN_ID_RE.test(raw) ? raw : undefined;
}

function sanitizeProfileId(raw: unknown): WriteProfileId | undefined {
  return raw === R6_A_PROFILE_ID || raw === R6_B_PROFILE_ID || raw === R6_C_PROFILE_ID ? raw : undefined;
}

function isConsistentTxBinding(facts: {
  readonly operation: unknown;
  readonly profileId: unknown;
  readonly planId: unknown;
  readonly tableId: unknown;
  readonly recordId: unknown;
  readonly expectedRecordModId: unknown;
  readonly nextRecordModId: unknown;
  readonly recordVersions?: readonly CommittedRecordVersion[];
}): boolean {
  if (typeof facts.planId !== 'string' || !PLAN_ID_RE.test(facts.planId)) return false;
  if (facts.operation === 'design') {
    if (facts.profileId !== R7_DESIGN_PROFILE_ID) return false;
    if (!facts.planId.toLowerCase().startsWith('r7d_')) return false;
    if (facts.tableId !== 0 || facts.recordId !== 0) return false;
    if (facts.expectedRecordModId !== null || facts.nextRecordModId !== null) return false;
    if (facts.recordVersions !== undefined && (!Array.isArray(facts.recordVersions) || facts.recordVersions.length !== 0)) {
      return false;
    }
    return true;
  }
  if (facts.profileId === R7_DESIGN_PROFILE_ID) return false;
  const tableId = sanitizePositiveInt(facts.tableId);
  const recordId = sanitizePositiveInt(facts.recordId);
  if (tableId === undefined || recordId === undefined) return false;
  if (facts.recordVersions !== undefined) {
    if (!Array.isArray(facts.recordVersions) || facts.recordVersions.length !== 1) return false;
    const rv = facts.recordVersions[0];
    if (
      !rv ||
      rv.tableId !== tableId ||
      rv.recordId !== recordId ||
      rv.recordModId !== facts.nextRecordModId
    ) {
      return false;
    }
  }
  if (facts.operation === 'delete') {
    if (facts.profileId !== R6_C_PROFILE_ID) return false;
    if (!facts.planId.startsWith('r6c_')) return false;
    if (sanitizeNonNegInt(facts.expectedRecordModId) === undefined) return false;
    if (facts.nextRecordModId !== null) return false;
    if (facts.recordVersions !== undefined && facts.recordVersions[0].recordModId !== null) return false;
    return true;
  }
  if (facts.profileId === R6_C_PROFILE_ID) return false;
  if (facts.operation === 'insert') {
    if (facts.profileId === R6_A_PROFILE_ID) {
      if (!facts.planId.toLowerCase().startsWith('r6a_')) return false;
    } else if (facts.profileId === R6_B_PROFILE_ID) {
      if (!facts.planId.toLowerCase().startsWith('r6b_')) return false;
    } else {
      return false;
    }
    if (facts.expectedRecordModId !== null || facts.nextRecordModId !== null) return false;
    if (facts.recordVersions !== undefined && facts.recordVersions[0].recordModId !== null) return false;
    return true;
  }
  if (facts.operation === 'update') {
    if (facts.profileId !== R6_A_PROFILE_ID) return false;
    if (!facts.planId.toLowerCase().startsWith('r6a_')) return false;
    const expMod = sanitizeNonNegInt(facts.expectedRecordModId);
    const nextMod = sanitizePositiveInt(facts.nextRecordModId);
    if (expMod === undefined || nextMod === undefined || nextMod <= expMod) return false;
    return true;
  }
  return false;
}

function sanitizeTransactionId(raw: unknown): string | undefined {
  return typeof raw === 'string' && TX_ID_RE.test(raw) ? raw : undefined;
}

function failTransact(
  kind: 'tx-refused' | 'tx-failed' | 'tx-uncertain',
  category: TransactFailureCategory,
  code: unknown,
  extra?: {
    detailCode?: unknown;
    transactionId?: unknown;
    profileId?: unknown;
    planId?: unknown;
    tableId?: unknown;
    fieldId?: unknown;
    recordId?: unknown;
    problemCount?: unknown;
    quarantined?: boolean;
    stageCleaned?: boolean;
    cleanupCode?: unknown;
  },
): TransactFailure {
  const fallback = kind === 'tx-refused' ? 'tx-refused' : kind === 'tx-uncertain' ? 'tx-uncertain' : 'tx-failed';
  const safeCode = sanitizeReasonCode(code, fallback);
  const safeDetail = sanitizeDetailCode(extra?.detailCode);
  const safeTxId = sanitizeTransactionId(extra?.transactionId);
  const safeProfile = sanitizeProfileId(extra?.profileId);
  const safePlanId = sanitizePlanId(extra?.planId);
  const safeTableId = sanitizePositiveInt(extra?.tableId);
  const safeFieldId = sanitizePositiveInt(extra?.fieldId);
  const safeRecordId = sanitizePositiveInt(extra?.recordId);
  const safeProblemCount = sanitizeNonNegInt(extra?.problemCount);
  const safeCleanupCode = sanitizeCleanupCode(extra?.cleanupCode);
  const isUncertain = kind === 'tx-uncertain';
  const isQuarantined = isUncertain || extra?.quarantined === true;
  return deepFreeze({
    ok: false as const,
    kind,
    category,
    code: safeCode,
    publicationGate: 'closed' as const,
    published: isUncertain ? ('uncertain' as const) : (false as const),
    committed: isUncertain ? ('uncertain' as const) : (false as const),
    ...(isQuarantined ? { quarantined: true as const } : {}),
    ...(safeDetail !== undefined ? { detailCode: safeDetail } : {}),
    ...(safeTxId !== undefined ? { transactionId: safeTxId } : {}),
    ...(safeProfile !== undefined ? { profileId: safeProfile } : {}),
    ...(safePlanId !== undefined ? { planId: safePlanId } : {}),
    ...(safeTableId !== undefined ? { tableId: safeTableId } : {}),
    ...(safeFieldId !== undefined ? { fieldId: safeFieldId } : {}),
    ...(safeRecordId !== undefined ? { recordId: safeRecordId } : {}),
    ...(safeProblemCount !== undefined ? { problemCount: safeProblemCount } : {}),
    ...(typeof extra?.stageCleaned === 'boolean' ? { stageCleaned: extra.stageCleaned } : {}),
    ...(safeCleanupCode !== undefined ? { cleanupCode: safeCleanupCode } : {}),
  });
}

function failStage(
  kind: 'stage-refused' | 'stage-failed',
  category: StageFailureCategory,
  code: unknown,
  extra?: {
    detailCode?: unknown;
    profileId?: unknown;
    planId?: unknown;
    tableId?: unknown;
    fieldId?: unknown;
    recordId?: unknown;
    problemCount?: unknown;
    stageCleaned?: boolean;
    cleanupCode?: unknown;
  },
): StageTransactionFailure {
  const fallback = kind === 'stage-refused' ? 'stage-refused' : 'stage-failed';
  const safeCode = sanitizeReasonCode(code, fallback);
  const safeDetail = sanitizeDetailCode(extra?.detailCode);
  const safeProfile = sanitizeProfileId(extra?.profileId);
  const safePlanId = sanitizePlanId(extra?.planId);
  const safeTableId = sanitizePositiveInt(extra?.tableId);
  const safeFieldId = sanitizePositiveInt(extra?.fieldId);
  const safeRecordId = sanitizePositiveInt(extra?.recordId);
  const safeProblemCount = sanitizeNonNegInt(extra?.problemCount);
  const safeCleanupCode = sanitizeCleanupCode(extra?.cleanupCode);
  return deepFreeze({
    ok: false as const,
    kind,
    category,
    code: safeCode,
    publicationGate: 'closed' as const,
    published: false as const,
    committed: false as const,
    ...(safeDetail !== undefined ? { detailCode: safeDetail } : {}),
    ...(safeProfile !== undefined ? { profileId: safeProfile } : {}),
    ...(safePlanId !== undefined ? { planId: safePlanId } : {}),
    ...(safeTableId !== undefined ? { tableId: safeTableId } : {}),
    ...(safeFieldId !== undefined ? { fieldId: safeFieldId } : {}),
    ...(safeRecordId !== undefined ? { recordId: safeRecordId } : {}),
    ...(safeProblemCount !== undefined ? { problemCount: safeProblemCount } : {}),
    ...(typeof extra?.stageCleaned === 'boolean' ? { stageCleaned: extra.stageCleaned } : {}),
    ...(safeCleanupCode !== undefined ? { cleanupCode: safeCleanupCode } : {}),
  });
}

async function withDatabaseWriteQueue<T>(host: Host, dbKey: string, task: () => Promise<T>): Promise<T> {
  let perHost = HOST_WRITE_QUEUES.get(host);
  if (!perHost) {
    perHost = new Map<string, Promise<void>>();
    HOST_WRITE_QUEUES.set(host, perHost);
  }
  const prev = perHost.get(dbKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  perHost.set(dbKey, tail);
  await prev;
  try {
    return await task();
  } finally {
    release();
    if (perHost.get(dbKey) === tail) {
      perHost.delete(dbKey);
    }
  }
}

interface CapturedRequest {
  readonly captureOk: boolean;
  readonly captureCode?: string;
  readonly operationsKind: 'invalid' | 'empty' | 'multiple' | 'single';
  readonly operation: unknown;
  readonly principal: unknown;
  readonly expectedVersion: unknown;
  readonly optionsInvalid: boolean;
  readonly options: unknown;
}

function captureInputsSynchronously(
  principal: unknown,
  expectedVersion: unknown,
  operations: unknown,
  options: unknown,
): CapturedRequest {
  try {
    if (
      utilTypes.isProxy(principal) ||
      utilTypes.isProxy(expectedVersion) ||
      utilTypes.isProxy(operations) ||
      utilTypes.isProxy(options)
    ) {
      return {
        captureOk: false,
        captureCode: 'unsafe-request-input',
        operationsKind: 'invalid',
        operation: undefined,
        principal: null,
        expectedVersion: null,
        optionsInvalid: false,
        options: undefined,
      };
    }

    const capturedPrincipal = isSafePlainObject(principal)
      ? snapshotDataOnly(principal, 0, new Set<object>())
      : null;
    const capturedVersion = isSafePlainObject(expectedVersion)
      ? snapshotDataOnly(expectedVersion, 0, new Set<object>())
      : null;

    let optionsInvalid = false;
    let capturedOptions: unknown = undefined;
    if (options !== undefined) {
      if (!isSafePlainObject(options)) {
        optionsInvalid = true;
      } else {
        capturedOptions = snapshotDataOnly(options, 0, new Set<object>());
      }
    }

    if (!Array.isArray(operations)) {
      return {
        captureOk: true,
        operationsKind: 'invalid',
        operation: undefined,
        principal: capturedPrincipal,
        expectedVersion: capturedVersion,
        optionsInvalid,
        options: capturedOptions,
      };
    }
    if (!isSafePlainArray(operations) || Object.getOwnPropertySymbols(operations).length > 0) {
      return {
        captureOk: false,
        captureCode: 'unsafe-request-input',
        operationsKind: 'invalid',
        operation: undefined,
        principal: null,
        expectedVersion: null,
        optionsInvalid: false,
        options: undefined,
      };
    }
    const lenDesc = Object.getOwnPropertyDescriptor(operations, 'length');
    if (
      !lenDesc ||
      lenDesc.get !== undefined ||
      lenDesc.set !== undefined ||
      !('value' in lenDesc) ||
      typeof lenDesc.value !== 'number' ||
      !Number.isSafeInteger(lenDesc.value) ||
      lenDesc.value < 0
    ) {
      return {
        captureOk: false,
        captureCode: 'unsafe-request-input',
        operationsKind: 'invalid',
        operation: undefined,
        principal: null,
        expectedVersion: null,
        optionsInvalid: false,
        options: undefined,
      };
    }
    const opCount = lenDesc.value;
    const opOwnNames = Object.getOwnPropertyNames(operations);
    if (opOwnNames.length !== opCount + 1) {
      return {
        captureOk: false,
        captureCode: 'unsafe-request-input',
        operationsKind: 'invalid',
        operation: undefined,
        principal: null,
        expectedVersion: null,
        optionsInvalid: false,
        options: undefined,
      };
    }
    if (opCount === 0) {
      return {
        captureOk: true,
        operationsKind: 'empty',
        operation: undefined,
        principal: capturedPrincipal,
        expectedVersion: capturedVersion,
        optionsInvalid,
        options: capturedOptions,
      };
    }
    if (opCount > 1) {
      return {
        captureOk: true,
        operationsKind: 'multiple',
        operation: undefined,
        principal: capturedPrincipal,
        expectedVersion: capturedVersion,
        optionsInvalid,
        options: capturedOptions,
      };
    }
    const elem = readOwnDataDescriptor(operations, '0');
    if (!elem.ok) {
      return {
        captureOk: false,
        captureCode: 'unsafe-request-input',
        operationsKind: 'invalid',
        operation: undefined,
        principal: null,
        expectedVersion: null,
        optionsInvalid: false,
        options: undefined,
      };
    }
    const rawOp = elem.value;
    if (utilTypes.isProxy(rawOp)) {
      return {
        captureOk: false,
        captureCode: 'unsafe-request-input',
        operationsKind: 'invalid',
        operation: undefined,
        principal: null,
        expectedVersion: null,
        optionsInvalid: false,
        options: undefined,
      };
    }
    const capturedOp = isSafePlainObject(rawOp)
      ? snapshotDataOnly(rawOp, 0, new Set<object>())
      : null;
    return {
      captureOk: true,
      operationsKind: 'single',
      operation: capturedOp,
      principal: capturedPrincipal,
      expectedVersion: capturedVersion,
      optionsInvalid,
      options: capturedOptions,
    };
  } catch {
    return {
      captureOk: false,
      captureCode: 'unsafe-request-input',
      operationsKind: 'invalid',
      operation: undefined,
      principal: null,
      expectedVersion: null,
      optionsInvalid: false,
      options: undefined,
    };
  }
}

export async function stageTransaction(
  host: Host,
  database: string,
  principal: Principal,
  expectedVersion: ExpectedVersion,
  operations: readonly WriteOperationRequest[],
  options?: StageTransactionOptions,
): Promise<StageTransactionResult> {
  const bridge = getHostStageBridge(host);
  if (!bridge) {
    return failStage('stage-refused', 'host-unavailable', 'invalid-host');
  }
  const resolveDatabaseKey = bridge.resolveDatabaseKey;
  const isHostClosed = bridge.isClosed;
  const acquireStageSession = bridge.acquireStageSession;
  if (typeof database !== 'string' || database.length === 0) {
    return failStage('stage-refused', 'host-unavailable', 'invalid-database');
  }
  if (isHostClosed()) {
    return failStage('stage-refused', 'host-unavailable', 'host-closed');
  }
  const dbKey = resolveDatabaseKey(database);
  if (!dbKey) {
    return failStage('stage-refused', 'host-unavailable', 'no-database');
  }

  const captured = captureInputsSynchronously(principal, expectedVersion, operations, options);

  const txBridge = getInternalHostTxBridge(host);
  let finishInFlight: (() => void) | undefined;
  if (txBridge) {
    const started = txBridge.beginInFlight();
    if (!started.ok) {
      return failStage('stage-refused', 'host-unavailable', started.code);
    }
    finishInFlight = started.finish;
  }

  try {
    return await withDatabaseWriteQueue(host, dbKey, async () => {
      let session: HostStageSession;
      try {
        session = acquireStageSession(dbKey);
      } catch (err) {
        const code = err instanceof NativeError ? err.code : 'host-acquire-failed';
        return failStage('stage-refused', 'host-unavailable', code);
      }

      const {
        database: sessionDatabase,
        snapshot,
        parentDir,
        parentId,
        sourceDev,
        earKey,
        readSourceBytes,
        confirmUnchanged,
        releaseLease,
      } = session;

      try {
        if (!captured.captureOk) {
          return failStage('stage-refused', 'evidence-refusal', captured.captureCode ?? 'unsafe-request-input', {
            profileId: R6_A_PROFILE_ID,
          });
        }
        if (captured.operationsKind === 'invalid') {
          return failStage('stage-refused', 'evidence-refusal', 'invalid-operations-list', {
            profileId: R6_A_PROFILE_ID,
          });
        }
        if (captured.operationsKind === 'empty') {
          return failStage('stage-refused', 'evidence-refusal', 'empty-operations', {
            profileId: R6_A_PROFILE_ID,
          });
        }
        if (captured.operationsKind === 'multiple') {
          return failStage('stage-refused', 'evidence-refusal', 'multiple-operations-not-supported', {
            profileId: R6_A_PROFILE_ID,
          });
        }

        const stageDefaultProfile: WriteProfileId =
          isSafePlainObject(captured.operation) && captured.operation.kind === 'delete'
            ? R6_C_PROFILE_ID
            : R6_A_PROFILE_ID;

        let planOptsForWrite: PlanWriteOptions | undefined;
        if (isSafePlainObject(captured.options)) {
          const filtered: Record<string, unknown> = {};
          for (const k of Object.keys(captured.options)) {
            if (k === 'cancellation') continue;
            Object.defineProperty(filtered, k, {
              value: captured.options[k],
              enumerable: true,
              writable: false,
              configurable: false,
            });
          }
          planOptsForWrite = Object.freeze(filtered) as PlanWriteOptions;
        }

        let plan: ReturnType<typeof planWrite>;
        try {
          plan = planWrite(
            snapshot,
            captured.principal as Principal,
            captured.expectedVersion as ExpectedVersion,
            captured.operation as WriteOperationRequest,
            planOptsForWrite,
          );
        } catch (err) {
          const code = err instanceof NativeError ? err.code : 'plan-write-failed';
          const category: StageFailureCategory = err instanceof NativeError ? 'host-unavailable' : 'stage-failed';
          return failStage('stage-failed', category, code, {
            profileId: stageDefaultProfile,
          });
        }
        if (!plan.ok) {
          return failStage('stage-refused', plan.category, plan.code, {
            profileId: plan.profileId,
            tableId: plan.tableId,
            fieldId: plan.fieldId,
            recordId: plan.recordId,
          });
        }
        if (
          !isConsistentTxBinding({
            operation: plan.binding.operation,
            profileId: plan.profileId,
            planId: plan.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
            expectedRecordModId: plan.binding.expectedRecordModId,
            nextRecordModId: plan.binding.nextRecordModId,
          })
        ) {
          return failStage('stage-failed', 'stage-failed', 'inconsistent-transaction-binding', {
            profileId: plan.profileId,
            planId: plan.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }

        const principalBypass = findForbiddenKey(captured.principal, PRINCIPAL_FORBIDDEN_BYPASS_KEYS);
        if (principalBypass !== undefined) {
          return failStage('stage-refused', 'evidence-refusal', 'replay-bypass-forbidden', {
            profileId: plan.profileId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }
        if (captured.optionsInvalid) {
          return failStage('stage-refused', 'evidence-refusal', 'invalid-options', {
            profileId: plan.profileId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }

        const extraPrincipalKey = findUnexpectedKey(captured.principal, ALLOWED_PRINCIPAL_KEYS);
        if (extraPrincipalKey !== undefined || (captured.principal.localFileAccess !== undefined && typeof captured.principal.localFileAccess !== 'boolean')) {
          return failStage('stage-refused', 'evidence-refusal', 'unsupported-principal-field', {
            profileId: plan.profileId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }
        const extraVersionKey = findUnexpectedKey(captured.expectedVersion, ALLOWED_VERSION_KEYS);
        if (extraVersionKey !== undefined) {
          return failStage('stage-refused', 'evidence-refusal', 'unsupported-version-field', {
            profileId: plan.profileId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }
        const allowedOpKeys =
          plan.binding.operation === 'update'
            ? ALLOWED_UPDATE_KEYS
            : plan.binding.operation === 'insert'
              ? ALLOWED_INSERT_KEYS
              : plan.binding.operation === 'delete'
                ? ALLOWED_DELETE_KEYS
                : undefined;
        if (!allowedOpKeys) {
          return failStage('stage-refused', 'evidence-refusal', 'invalid-operation', {
            profileId: plan.profileId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }
        const extraOpKey = findUnexpectedKey(captured.operation, allowedOpKeys);
        if (extraOpKey !== undefined) {
          return failStage('stage-refused', 'evidence-refusal', 'unsupported-operation-field', {
            profileId: plan.profileId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }
        const extraOptionKey = findUnexpectedKey(captured.options, ALLOWED_OPTION_KEYS);
        if (extraOptionKey !== undefined) {
          const optionBypass = findForbiddenKey(captured.options, FORBIDDEN_BYPASS_KEYS);
          return failStage(
            'stage-refused',
            'evidence-refusal',
            optionBypass !== undefined ? 'replay-bypass-forbidden' : 'unsupported-transaction-option',
            {
              profileId: plan.profileId,
              tableId: plan.binding.tableId,
              recordId: plan.binding.recordId,
            },
          );
        }

        let sourceBytes: Buffer;
        try {
          sourceBytes = readSourceBytes();
        } catch (err) {
          const code = err instanceof NativeError ? err.code : 'source-read-failed';
          return failStage('stage-failed', 'host-unavailable', code, {
            profileId: plan.profileId,
            planId: plan.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }

        let built: ReturnType<typeof buildCandidate>;
        try {
          built = buildCandidate(sourceBytes, plan, { earKey });
        } catch {
          return failStage('stage-failed', 'candidate-build-failed', 'unexpected-candidate-error', {
            profileId: plan.profileId,
            planId: plan.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }
        if (!built.ok) {
          return failStage('stage-failed', built.category, built.code, {
            detailCode: built.detailCode,
            profileId: built.profileId,
            planId: built.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
            problemCount: built.problems?.length,
          });
        }
        if (
          built.profileId !== plan.profileId ||
          built.planId !== plan.planId ||
          built.binding.operation !== plan.binding.operation ||
          built.binding.tableId !== plan.binding.tableId ||
          built.binding.recordId !== plan.binding.recordId ||
          built.binding.expectedRecordModId !== plan.binding.expectedRecordModId ||
          built.binding.nextRecordModId !== plan.binding.nextRecordModId ||
          !isConsistentTxBinding({
            operation: built.binding.operation,
            profileId: built.profileId,
            planId: built.planId,
            tableId: built.binding.tableId,
            recordId: built.binding.recordId,
            expectedRecordModId: built.binding.expectedRecordModId,
            nextRecordModId: built.binding.nextRecordModId,
          })
        ) {
          return failStage('stage-failed', 'candidate-build-failed', 'inconsistent-transaction-binding', {
            profileId: built.profileId,
            planId: built.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }

        try {
          confirmUnchanged();
        } catch (err) {
          const code = err instanceof NativeError ? err.code : 'host-verification-failed';
          return failStage('stage-failed', 'host-unavailable', code, {
            profileId: built.profileId,
            planId: built.planId,
            tableId: built.binding.tableId,
            recordId: built.binding.recordId,
          });
        }

        let handle: StagedCandidateHandle | undefined;
        let stageFailure: StageTransactionFailure | undefined;
        try {
          let staged: ReturnType<typeof stageCandidateFile>;
          try {
            staged = stageCandidateFile({
              parentDir,
              expectedParentId: parentId,
              expectedSourceDev: sourceDev,
              candidate: built.candidate,
              expectedCandidateSha256: built.candidateSha256,
            });
          } catch {
            return failStage('stage-failed', 'stage-failed', 'stage-unexpected-error', {
              profileId: built.profileId,
              planId: built.planId,
              tableId: built.binding.tableId,
              recordId: built.binding.recordId,
            });
          }
          if (!staged.ok) {
            return failStage('stage-failed', 'stage-failed', staged.code, {
              profileId: built.profileId,
              planId: built.planId,
              tableId: built.binding.tableId,
              recordId: built.binding.recordId,
              stageCleaned: staged.stageCleaned,
              cleanupCode: staged.cleanupCode,
            });
          }
          handle = staged.handle;

          const ownCheck = verifyStagedCandidateOwned(handle);
          if (!ownCheck.ok) {
            stageFailure = failStage('stage-failed', 'stage-failed', ownCheck.code, {
              profileId: built.profileId,
              planId: built.planId,
              tableId: built.binding.tableId,
              recordId: built.binding.recordId,
            });
          } else {
            try {
              confirmUnchanged();
            } catch (err) {
              const code = err instanceof NativeError ? err.code : 'host-verification-failed';
              stageFailure = failStage('stage-failed', 'host-unavailable', code, {
                profileId: built.profileId,
                planId: built.planId,
                tableId: built.binding.tableId,
                recordId: built.binding.recordId,
              });
            }
          }
        } finally {
          if (handle) {
            const cleanup = discardStagedCandidate(handle);
            if (!cleanup.cleaned) {
              if (stageFailure) {
                stageFailure = failStage(stageFailure.kind, stageFailure.category, stageFailure.code, {
                  detailCode: stageFailure.detailCode,
                  profileId: stageFailure.profileId,
                  planId: stageFailure.planId,
                  tableId: stageFailure.tableId,
                  fieldId: stageFailure.fieldId,
                  recordId: stageFailure.recordId,
                  problemCount: stageFailure.problemCount,
                  stageCleaned: false,
                  cleanupCode: cleanup.code,
                });
              } else {
                stageFailure = failStage('stage-failed', 'stage-failed', 'stage-cleanup-failed', {
                  profileId: built.profileId,
                  planId: built.planId,
                  tableId: built.binding.tableId,
                  recordId: built.binding.recordId,
                  stageCleaned: false,
                  cleanupCode: cleanup.code,
                });
              }
            } else if (stageFailure) {
              stageFailure = failStage(stageFailure.kind, stageFailure.category, stageFailure.code, {
                detailCode: stageFailure.detailCode,
                profileId: stageFailure.profileId,
                planId: stageFailure.planId,
                tableId: stageFailure.tableId,
                fieldId: stageFailure.fieldId,
                recordId: stageFailure.recordId,
                problemCount: stageFailure.problemCount,
                stageCleaned: true,
              });
            }
          }
        }

        if (stageFailure) {
          return stageFailure;
        }

        return deepFreeze({
          ok: true as const,
          kind: 'transaction-staged-discarded' as const,
          category: 'staged-verified-discarded' as const,
          code: 'staged-verified-gate-closed' as const,
          publicationGate: 'closed' as const,
          published: false as const,
          committed: false as const,
          profileId: built.profileId,
          planId: built.planId,
          database: sessionDatabase,
          generation: built.binding.generation,
          sourceSha256: built.binding.sourceSha256,
          sourceBytes: sourceBytes.length,
          candidateSha256: built.candidateSha256,
          stagedSha256: handle!.sha256,
          stagedBytes: handle!.size,
          tableId: built.binding.tableId,
          operation: built.binding.operation,
          recordId: built.binding.recordId,
          expectedRecordModId: built.binding.expectedRecordModId,
          nextRecordModId: built.binding.nextRecordModId,
          dirtyBlockCount: built.dirtyBlocks.length,
          newBlockCount: built.newBlocks.length,
          stageVerified: {
            sameDevice: true as const,
            regularSingleLink: true as const,
            mode0600: true as const,
            synced: true as const,
            readbackExact: true as const,
            sourceUnchanged: true as const,
          },
          stageCleaned: true as const,
        });
      } finally {
        releaseLease();
      }
    });
  } finally {
    finishInFlight?.();
  }
}

export async function transact(
  host: Host,
  database: string,
  principal: Principal,
  expectedVersion: ExpectedVersion,
  operations: readonly WriteOperationRequest[],
  options: TransactOptions,
): Promise<TransactResult> {
  const bridge = getInternalHostTxBridge(host);
  if (!bridge) {
    return failTransact('tx-refused', 'host-unavailable', 'invalid-host');
  }
  const resolveDatabaseKey = bridge.resolveDatabaseKey;
  const isHostClosed = bridge.isClosed;
  const beginInFlight = bridge.beginInFlight;
  const acquireTxSession = bridge.acquireTxSession;

  if (typeof database !== 'string' || database.length === 0) {
    return failTransact('tx-refused', 'host-unavailable', 'invalid-database');
  }
  if (isHostClosed()) {
    return failTransact('tx-refused', 'host-unavailable', 'host-closed');
  }
  const dbKey = resolveDatabaseKey(database);
  if (!dbKey) {
    return failTransact('tx-refused', 'host-unavailable', 'no-database');
  }

  const captured = captureInputsSynchronously(principal, expectedVersion, operations, options);
  const inFlight = beginInFlight();
  if (!inFlight.ok) {
    return failTransact('tx-refused', 'host-unavailable', inFlight.code);
  }

  try {
    return await withDatabaseWriteQueue(host, dbKey, async () => {
      let session: InternalHostTxSession;
      try {
        session = acquireTxSession(dbKey);
      } catch (err) {
        const code = err instanceof NativeError ? err.code : 'host-acquire-failed';
        return failTransact('tx-refused', 'host-unavailable', code);
      }

      const {
        database: sessionDatabase,
        dbKey: sessionDbKey,
        configuredFile,
        snapshot,
        parentDir,
        parentId,
        sourceDev,
        earKey,
        readSourceBytes,
        confirmUnchanged,
        lookupReceipt,
        commitCandidate,
        releaseLease,
      } = session;

      try {
        if (!captured.captureOk) {
          return failTransact('tx-refused', 'evidence-refusal', captured.captureCode ?? 'unsafe-request-input', {
            profileId: R6_A_PROFILE_ID,
          });
        }
        if (captured.operationsKind === 'invalid') {
          return failTransact('tx-refused', 'evidence-refusal', 'invalid-operations-list', {
            profileId: R6_A_PROFILE_ID,
          });
        }
        if (captured.operationsKind === 'empty') {
          return failTransact('tx-refused', 'evidence-refusal', 'empty-operations', {
            profileId: R6_A_PROFILE_ID,
          });
        }
        if (captured.operationsKind === 'multiple') {
          return failTransact('tx-refused', 'evidence-refusal', 'multiple-operations-not-supported', {
            profileId: R6_A_PROFILE_ID,
          });
        }

        const opObj = isSafePlainObject(captured.operation) ? captured.operation : undefined;
        const rawKind = opObj?.kind;
        const rawTableId = opObj?.tableId;
        const authOp: WriteOperation | undefined =
          rawKind === 'insert' ? 'create' : rawKind === 'update' ? 'update' : rawKind === 'delete' ? 'delete' : undefined;
        const validOpAndTable =
          authOp !== undefined && typeof rawTableId === 'number' && Number.isInteger(rawTableId) && rawTableId > 0;

        const opDefaultProfile: WriteProfileId = validOpAndTable && rawKind === 'delete' ? R6_C_PROFILE_ID : R6_A_PROFILE_ID;
        const auth = authorizeWritePolicy(
          snapshot,
          captured.principal as Principal,
          validOpAndTable ? authOp : 'update',
          validOpAndTable ? (rawTableId as number) : 1,
        );
        if (auth.effect !== 'allow') {
          return failTransact('tx-refused', 'auth-denied', auth.reason, {
            profileId: opDefaultProfile,
          });
        }
        if (!validOpAndTable) {
          return failTransact('tx-refused', 'auth-denied', 'invalid-operation-or-table', {
            profileId: R6_A_PROFILE_ID,
          });
        }

        const principalBypass = findForbiddenKey(captured.principal, PRINCIPAL_FORBIDDEN_BYPASS_KEYS);
        if (principalBypass !== undefined) {
          return failTransact('tx-refused', 'evidence-refusal', 'replay-bypass-forbidden', {
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        if (
          findForbiddenKey(captured.expectedVersion, FORBIDDEN_BYPASS_KEYS) !== undefined ||
          findForbiddenKey(captured.operation, FORBIDDEN_BYPASS_KEYS) !== undefined ||
          findForbiddenKey(captured.options, FORBIDDEN_BYPASS_KEYS) !== undefined
        ) {
          return failTransact('tx-refused', 'evidence-refusal', 'replay-bypass-forbidden', {
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }

        if (captured.optionsInvalid || !isSafePlainObject(captured.options)) {
          return failTransact('tx-refused', 'evidence-refusal', 'invalid-options', {
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        if (findUnexpectedKey(captured.options, ALLOWED_TRANSACT_OPTION_KEYS) !== undefined) {
          return failTransact('tx-refused', 'evidence-refusal', 'unsupported-transaction-option', {
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        const rawTxId = captured.options.transactionId;
        if (rawTxId === undefined) {
          return failTransact('tx-refused', 'evidence-refusal', 'missing-transaction-id', {
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        const txId = sanitizeTransactionId(rawTxId);
        if (!txId) {
          return failTransact('tx-refused', 'evidence-refusal', 'invalid-transaction-id', {
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        const rawAllowSplit = captured.options.allowSplit;
        if (rawAllowSplit !== undefined && typeof rawAllowSplit !== 'boolean') {
          return failTransact('tx-refused', 'evidence-refusal', 'invalid-allow-split-option', {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        const rawReconcile = captured.options.reconcileByReceiptVersion;
        if (rawReconcile !== undefined && typeof rawReconcile !== 'boolean') {
          return failTransact('tx-refused', 'evidence-refusal', 'unsupported-transaction-option', {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        const rawRequestKey = captured.options.requestKey;
        if (rawRequestKey !== undefined && (typeof rawRequestKey !== 'string' || rawRequestKey.length === 0 || rawRequestKey.length > 512)) {
          return failTransact('tx-refused', 'evidence-refusal', 'unsupported-transaction-option', {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        const requestKey = rawRequestKey;
        const reconcileByReceiptVersion = rawReconcile === true;
        const allowSplit = rawKind === 'delete' ? (rawAllowSplit ?? false) : (rawAllowSplit ?? true);

        if (findUnexpectedKey(captured.principal, ALLOWED_PRINCIPAL_KEYS) !== undefined || (captured.principal.localFileAccess !== undefined && typeof captured.principal.localFileAccess !== 'boolean')) {
          return failTransact('tx-refused', 'evidence-refusal', 'unsupported-principal-field', {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        if (findUnexpectedKey(captured.expectedVersion, ALLOWED_VERSION_KEYS) !== undefined) {
          return failTransact('tx-refused', 'evidence-refusal', 'unsupported-version-field', {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        const allowedOpKeys =
          rawKind === 'update'
            ? ALLOWED_UPDATE_KEYS
            : rawKind === 'insert'
              ? ALLOWED_INSERT_KEYS
              : rawKind === 'delete'
                ? ALLOWED_DELETE_KEYS
                : undefined;
        if (!allowedOpKeys) {
          return failTransact('tx-refused', 'evidence-refusal', 'invalid-operation', {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        if (findUnexpectedKey(captured.operation, allowedOpKeys) !== undefined) {
          return failTransact('tx-refused', 'evidence-refusal', 'unsupported-operation-field', {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }

        const admittedPrincipal = captured.principal as Principal;
        let requestDigest: string;
        try {
          requestDigest = computeRequestDigest({
            dbKey: sessionDbKey,
            configuredFile,
            accountId: admittedPrincipal.accountId,
            channel: admittedPrincipal.channel,
            expectedVersion: captured.expectedVersion,
            operation: captured.operation,
            allowSplit,
            ...(requestKey !== undefined ? { requestKey } : {}),
          });
        } catch {
          return failTransact('tx-refused', 'evidence-refusal', 'invalid-request-input', {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }

        let lookup: ReturnType<typeof lookupReceipt>;
        try {
          lookup = lookupReceipt(txId);
        } catch {
          return failTransact('tx-failed', 'commit-failed', 'journal-read-failed', {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
          });
        }
        if (lookup.status === 'corrupt') {
          return failTransact('tx-failed', 'commit-failed', lookup.code, {
            transactionId: txId,
            profileId: opDefaultProfile,
            tableId: rawTableId as number,
            quarantined: lookup.quarantine,
          });
        }
        if (lookup.status === 'found') {
          const r = lookup.receipt;
          if (!isConsistentTxBinding(r)) {
            return failTransact('tx-failed', 'commit-failed', 'journal-receipt-corrupt', {
              transactionId: txId,
              tableId: rawTableId as number,
              quarantined: true,
            });
          }
          let digestMatches = r.requestDigest === requestDigest;
          if (!digestMatches && reconcileByReceiptVersion && r.accountId === admittedPrincipal.accountId && r.channel === admittedPrincipal.channel) {
            const incomingMod = isSafePlainObject(captured.expectedVersion) ? captured.expectedVersion.recordModId : undefined;
            const modMatches =
              r.expectedRecordModId === null
                ? incomingMod === undefined
                : incomingMod === undefined || incomingMod === r.expectedRecordModId;
            if (modMatches) {
              try {
                const reconciledVersion: Record<string, unknown> = {
                  generation: r.oldGeneration,
                  sourceSha256: r.previousSha256,
                  ...(r.expectedRecordModId !== null ? { recordModId: r.expectedRecordModId } : {}),
                };
                const reconciledDigest = computeRequestDigest({
                  dbKey: sessionDbKey,
                  configuredFile,
                  accountId: admittedPrincipal.accountId,
                  channel: admittedPrincipal.channel,
                  expectedVersion: reconciledVersion,
                  operation: captured.operation,
                  allowSplit,
                  ...(requestKey !== undefined ? { requestKey } : {}),
                });
                digestMatches = r.requestDigest === reconciledDigest;
              } catch {
                digestMatches = false;
              }
            }
          }
          if (
            r.accountId !== admittedPrincipal.accountId ||
            r.channel !== admittedPrincipal.channel ||
            !digestMatches
          ) {
            return failTransact('tx-refused', 'conflict', 'transaction-id-conflict', {
              transactionId: txId,
              profileId: r.profileId,
              tableId: rawTableId as number,
            });
          }
          return deepFreeze({
            ok: true as const,
            kind: 'transaction-committed' as const,
            category: 'committed' as const,
            code: 'committed-replayed' as const,
            publicationGate: 'closed' as const,
            published: true as const,
            committed: true as const,
            replayed: true as const,
            transactionId: r.transactionId,
            profileId: r.profileId,
            planId: r.planId,
            database: sessionDatabase,
            previousGeneration: r.oldGeneration,
            generation: r.generation,
            previousSha256: r.previousSha256,
            sha256: r.sha256,
            tableId: r.tableId,
            operation: r.operation,
            recordId: r.recordId,
            expectedRecordModId: r.expectedRecordModId,
            nextRecordModId: r.nextRecordModId,
            recordVersions: r.recordVersions,
          });
        }

        // S3: Enforce selective table, field, and record-calculation write privileges atomically under the write lock.
        if (admittedPrincipal.profile.kind === 'custom') {
          const detailAuth = authorizeWriteDetails(
            snapshot,
            admittedPrincipal,
            captured.operation as Parameters<typeof authorizeWriteDetails>[2],
          );
          if (!detailAuth.allowed) {
            return failTransact(
              'tx-refused',
              detailAuth.category ?? 'auth-denied',
              detailAuth.code ?? 'write-policy-denied',
              {
                transactionId: txId,
                profileId: opDefaultProfile,
                tableId: rawTableId as number,
                ...(detailAuth.fieldId !== undefined ? { fieldId: detailAuth.fieldId } : {}),
              },
            );
          }
        }

        const planOptsForWrite: PlanWriteOptions = Object.freeze({ allowSplit });
        let plan: ReturnType<typeof planWrite>;
        try {
          plan = planWrite(
            snapshot,
            admittedPrincipal,
            captured.expectedVersion as ExpectedVersion,
            captured.operation as WriteOperationRequest,
            planOptsForWrite,
          );
        } catch (err) {
          const code = err instanceof NativeError ? err.code : 'plan-write-failed';
          const category: TransactFailureCategory = err instanceof NativeError ? 'host-unavailable' : 'commit-failed';
          return failTransact('tx-failed', category, code, {
            transactionId: txId,
            profileId: opDefaultProfile,
          });
        }
        if (!plan.ok) {
          return failTransact('tx-refused', plan.category, plan.code, {
            transactionId: txId,
            profileId: plan.profileId,
            tableId: plan.tableId,
            fieldId: plan.fieldId,
            recordId: plan.recordId,
          });
        }
        if (
          plan.binding.operation !== rawKind ||
          plan.binding.tableId !== rawTableId ||
          !isConsistentTxBinding({
            operation: plan.binding.operation,
            profileId: plan.profileId,
            planId: plan.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
            expectedRecordModId: plan.binding.expectedRecordModId,
            nextRecordModId: plan.binding.nextRecordModId,
          })
        ) {
          return failTransact('tx-failed', 'commit-failed', 'inconsistent-transaction-binding', {
            transactionId: txId,
            profileId: plan.profileId,
            planId: plan.planId,
            tableId: rawTableId as number,
            recordId: plan.binding.recordId,
          });
        }

        let sourceBytes: Buffer;
        try {
          sourceBytes = readSourceBytes();
        } catch (err) {
          const code = err instanceof NativeError ? err.code : 'source-read-failed';
          return failTransact('tx-failed', 'host-unavailable', code, {
            transactionId: txId,
            profileId: plan.profileId,
            planId: plan.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }

        let built: ReturnType<typeof buildCandidate>;
        try {
          built = buildCandidate(sourceBytes, plan, { earKey });
        } catch {
          return failTransact('tx-failed', 'candidate-build-failed', 'unexpected-candidate-error', {
            transactionId: txId,
            profileId: plan.profileId,
            planId: plan.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }
        if (!built.ok) {
          return failTransact('tx-failed', built.category, built.code, {
            detailCode: built.detailCode,
            transactionId: txId,
            profileId: built.profileId,
            planId: built.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
            problemCount: built.problems?.length,
          });
        }
        if (
          built.profileId !== plan.profileId ||
          built.planId !== plan.planId ||
          built.binding.operation !== plan.binding.operation ||
          built.binding.tableId !== plan.binding.tableId ||
          built.binding.recordId !== plan.binding.recordId ||
          built.binding.expectedRecordModId !== plan.binding.expectedRecordModId ||
          built.binding.nextRecordModId !== plan.binding.nextRecordModId ||
          !isConsistentTxBinding({
            operation: built.binding.operation,
            profileId: built.profileId,
            planId: built.planId,
            tableId: built.binding.tableId,
            recordId: built.binding.recordId,
            expectedRecordModId: built.binding.expectedRecordModId,
            nextRecordModId: built.binding.nextRecordModId,
          })
        ) {
          return failTransact('tx-failed', 'candidate-build-failed', 'inconsistent-transaction-binding', {
            transactionId: txId,
            profileId: built.profileId,
            planId: built.planId,
            tableId: plan.binding.tableId,
            recordId: plan.binding.recordId,
          });
        }

        try {
          confirmUnchanged();
        } catch (err) {
          const code = err instanceof NativeError ? err.code : 'host-verification-failed';
          return failTransact('tx-failed', 'host-unavailable', code, {
            transactionId: txId,
            profileId: built.profileId,
            planId: built.planId,
            tableId: built.binding.tableId,
            recordId: built.binding.recordId,
          });
        }

        let privateStage: PrivateCommitStageState | undefined;
        let committedOrUncertain = false;
        let preRenameFailure: TransactFailure | undefined;
        try {
          let staged: ReturnType<typeof stagePrivateCandidateForCommit>;
          try {
            staged = stagePrivateCandidateForCommit({
              parentDir,
              expectedParentId: parentId,
              expectedSourceDev: sourceDev,
              candidate: built.candidate,
              expectedCandidateSha256: built.candidateSha256,
            });
          } catch {
            return failTransact('tx-failed', 'stage-failed', 'stage-unexpected-error', {
              transactionId: txId,
              profileId: built.profileId,
              planId: built.planId,
              tableId: built.binding.tableId,
              recordId: built.binding.recordId,
            });
          }
          if (!staged.ok) {
            return failTransact('tx-failed', 'stage-failed', staged.code, {
              transactionId: txId,
              profileId: built.profileId,
              planId: built.planId,
              tableId: built.binding.tableId,
              recordId: built.binding.recordId,
              stageCleaned: staged.stageCleaned,
              cleanupCode: staged.cleanupCode,
            });
          }
          privateStage = staged.stage;

          const ownCheck = verifyPrivateStageOwned(privateStage);
          if (!ownCheck.ok) {
            preRenameFailure = failTransact('tx-failed', 'stage-failed', ownCheck.code, {
              transactionId: txId,
              profileId: built.profileId,
              planId: built.planId,
              tableId: built.binding.tableId,
              recordId: built.binding.recordId,
            });
          } else {
            const recordVersions: readonly CommittedRecordVersion[] = Object.freeze([
              Object.freeze({
                tableId: built.binding.tableId,
                recordId: built.binding.recordId,
                recordModId: built.binding.nextRecordModId,
              }),
            ]);
            let commitRes: InternalHostCommitOutcome;
            try {
              commitRes = commitCandidate({
                stage: privateStage,
                transactionId: txId,
                planId: built.planId,
                profileId: built.profileId,
                accountId: admittedPrincipal.accountId,
                privilegeSetId: admittedPrincipal.privilegeSetId,
                channel: admittedPrincipal.channel,
                requestDigest,
                oldSha256: built.binding.sourceSha256,
                newSha256: built.candidateSha256,
                tableId: built.binding.tableId,
                operation: built.binding.operation,
                recordId: built.binding.recordId,
                expectedRecordModId: built.binding.expectedRecordModId,
                nextRecordModId: built.binding.nextRecordModId,
                recordVersions,
              });
            } catch {
              committedOrUncertain = true;
              return failTransact('tx-uncertain', 'commit-uncertain', 'post-rename-unexpected-error', {
                transactionId: txId,
                profileId: built.profileId,
                planId: built.planId,
                tableId: built.binding.tableId,
                recordId: built.binding.recordId,
              });
            }
            if (commitRes.ok) {
              committedOrUncertain = true;
              const r = commitRes.receipt;
              if (!isConsistentTxBinding(r)) {
                return failTransact('tx-uncertain', 'commit-uncertain', 'journal-receipt-corrupt', {
                  transactionId: txId,
                  profileId: built.profileId,
                  planId: built.planId,
                  tableId: built.binding.tableId,
                  recordId: built.binding.recordId,
                });
              }
              return deepFreeze({
                ok: true as const,
                kind: 'transaction-committed' as const,
                category: 'committed' as const,
                code: 'committed' as const,
                publicationGate: 'closed' as const,
                published: true as const,
                committed: true as const,
                replayed: false as const,
                transactionId: r.transactionId,
                profileId: r.profileId,
                planId: r.planId,
                database: sessionDatabase,
                previousGeneration: r.oldGeneration,
                generation: r.generation,
                previousSha256: r.previousSha256,
                sha256: r.sha256,
                tableId: r.tableId,
                operation: r.operation,
                recordId: r.recordId,
                expectedRecordModId: r.expectedRecordModId,
                nextRecordModId: r.nextRecordModId,
                recordVersions: r.recordVersions,
              });
            }
            if (commitRes.kind === 'post-rename-uncertain') {
              committedOrUncertain = true;
              return failTransact('tx-uncertain', 'commit-uncertain', commitRes.code, {
                transactionId: txId,
                profileId: built.profileId,
                planId: built.planId,
                tableId: built.binding.tableId,
                recordId: built.binding.recordId,
              });
            }
            preRenameFailure = failTransact('tx-failed', 'commit-failed', commitRes.code, {
              transactionId: txId,
              profileId: built.profileId,
              planId: built.planId,
              tableId: built.binding.tableId,
              recordId: built.binding.recordId,
              quarantined: commitRes.quarantined,
              stageCleaned: commitRes.stageCleaned,
              cleanupCode: commitRes.cleanupCode,
            });
          }
        } finally {
          if (privateStage && !committedOrUncertain) {
            const cleanup = discardPrivateStage(privateStage);
            if (preRenameFailure) {
              preRenameFailure = failTransact(preRenameFailure.kind, preRenameFailure.category, preRenameFailure.code, {
                detailCode: preRenameFailure.detailCode,
                transactionId: preRenameFailure.transactionId,
                profileId: preRenameFailure.profileId,
                planId: preRenameFailure.planId,
                tableId: preRenameFailure.tableId,
                fieldId: preRenameFailure.fieldId,
                recordId: preRenameFailure.recordId,
                problemCount: preRenameFailure.problemCount,
                quarantined: preRenameFailure.quarantined,
                stageCleaned: cleanup.cleaned,
                cleanupCode: cleanup.cleaned ? undefined : cleanup.code,
              });
            }
          }
        }

        return (
          preRenameFailure ??
          failTransact('tx-failed', 'commit-failed', 'tx-failed', {
            transactionId: txId,
            profileId: built.profileId,
            planId: built.planId,
            tableId: built.binding.tableId,
            recordId: built.binding.recordId,
          })
        );
      } finally {
        releaseLease();
      }
    });
  } finally {
    inFlight.finish();
  }
}

/**
 * Authorized lookup of a previously committed durable receipt by transactionId.
 * Requires a valid write-authorized principal on the current generation (never exposes receipts to unauthenticated
 * or unauthorized callers). Used by HTTP write routes to reconcile idempotent retries when a DELETE or key-changing
 * PATCH already committed before a crash/restart.
 */
export async function lookupCommittedReceipt(
  host: Host,
  database: string,
  principal: Principal,
  op: WriteOperation,
  tableId: number,
  transactionId: string,
): Promise<CommitReceipt | undefined> {
  const bridge = getInternalHostTxBridge(host);
  if (!bridge || bridge.isClosed()) return undefined;
  const dbKey = bridge.resolveDatabaseKey(database);
  if (!dbKey) return undefined;
  const txId = sanitizeTransactionId(transactionId);
  if (!txId) return undefined;
  const inFlight = bridge.beginInFlight();
  if (!inFlight.ok) return undefined;
  try {
    return await withDatabaseWriteQueue(host, dbKey, async () => {
      let session: InternalHostTxSession;
      try {
        session = bridge.acquireTxSession(dbKey);
      } catch {
        return undefined;
      }
      try {
        const auth = authorizeWritePolicy(session.snapshot, principal, op, tableId);
        if (auth.effect !== 'allow') return undefined;
        const lookup = session.lookupReceipt(txId);
        if (lookup.status !== 'found') return undefined;
        const r = lookup.receipt;
        if (!isConsistentTxBinding(r)) return undefined;
        if (r.accountId !== principal.accountId || r.channel !== principal.channel) return undefined;
        if (r.operation === 'design') return undefined;
        return deepFreeze({
          ok: true as const,
          kind: 'transaction-committed' as const,
          category: 'committed' as const,
          code: 'committed-replayed' as const,
          publicationGate: 'closed' as const,
          published: true as const,
          committed: true as const,
          replayed: true as const,
          transactionId: r.transactionId,
          profileId: r.profileId as WriteProfileId,
          planId: r.planId,
          database: session.database,
          previousGeneration: r.oldGeneration,
          generation: r.generation,
          previousSha256: r.previousSha256,
          sha256: r.sha256,
          tableId: r.tableId,
          operation: r.operation,
          recordId: r.recordId,
          expectedRecordModId: r.expectedRecordModId,
          nextRecordModId: r.nextRecordModId,
          recordVersions: r.recordVersions,
        });
      } finally {
        session.releaseLease();
      }
    });
  } finally {
    inFlight.finish();
  }
}

export interface DesignTransactOptions {
  readonly transactionId: string;
}

export interface DesignCommitReceipt {
  readonly ok: true;
  readonly kind: 'design-transaction-committed';
  readonly replayed: boolean;
  readonly transactionId: string;
  readonly profileId: typeof R7_DESIGN_PROFILE_ID;
  readonly planId: string;
  readonly database: string;
  readonly previousGeneration: number;
  readonly generation: number;
  readonly previousSha256: string;
  readonly sha256: string;
  readonly results: readonly DesignOperationResult[];
  readonly handles: Readonly<Record<string, number>>;
}

export interface DesignTransactFailure {
  readonly ok: false;
  readonly status: 400 | 403 | 409 | 410 | 500 | 501 | 503;
  readonly category: 'auth-denied' | 'validation-error' | 'conflict' | 'unsupported' | 'commit-failed' | 'commit-uncertain';
  readonly code: string;
  readonly message: string;
  readonly transactionId?: string;
}

export type DesignTransactResult = DesignCommitReceipt | DesignTransactFailure;

/**
 * Atomic native `.fmp12` design transaction (WO-4 / R7: C2–C4).
 * Enters the same per-database write queue, staging/intent/receipt/rename/fsync/reopen machinery as `transact()`.
 * Strictly gated by `designAdmission()` (Full Access set 1 tuple, native client extension, devOverride === false).
 */
export async function transactDesign(
  host: Host,
  database: string,
  principal: Principal,
  expectedGeneration: number | undefined,
  operations: readonly DesignOperation[],
  options: DesignTransactOptions,
): Promise<DesignTransactResult> {
  const bridge = getInternalHostTxBridge(host);
  if (!bridge || bridge.isClosed()) {
    return { ok: false, status: 503, category: 'commit-failed', code: 'host-unavailable', message: 'database host is unavailable' };
  }
  const dbKey = bridge.resolveDatabaseKey(database);
  if (!dbKey) {
    return { ok: false, status: 400, category: 'validation-error', code: 'no-database', message: 'database not found' };
  }
  const txId = sanitizeTransactionId(options?.transactionId);
  if (!txId) {
    return { ok: false, status: 400, category: 'validation-error', code: 'invalid-transaction-id', message: 'valid transactionId is required' };
  }
  let clonedOps: DesignOperation[];
  try {
    clonedOps = JSON.parse(JSON.stringify(operations));
  } catch {
    return { ok: false, status: 400, category: 'validation-error', code: 'invalid-operations', message: 'design operations must be JSON-serializable' };
  }
  const inFlight = bridge.beginInFlight();
  if (!inFlight.ok) {
    return { ok: false, status: 503, category: 'commit-failed', code: inFlight.code, message: 'host is shutting down' };
  }

  try {
    return await withDatabaseWriteQueue(host, dbKey, async () => {
      let session: InternalHostTxSession;
      try {
        session = bridge.acquireTxSession(dbKey);
      } catch (err) {
        const code = err instanceof NativeError ? err.code : 'host-acquire-failed';
        return { ok: false, status: 503, category: 'commit-failed', code, message: 'failed to acquire database write session' };
      }

      const {
        database: sessionDatabase,
        dbKey: sessionDbKey,
        configuredFile,
        snapshot,
        parentDir,
        parentId,
        sourceDev,
        earKey,
        readSourceBytes,
        confirmUnchanged,
        lookupReceipt,
        commitCandidate,
        releaseLease,
      } = session;

      try {
        // 1. Check for idempotent replay BEFORE stale-generation failure, but ONLY after verifying native design rights on the current snapshot!
        // Note: if principal.generation === oldGeneration from a previous design commit in the same session, verify design grants on the current snapshot directly.
        const principalForCurrentSnap: Principal = {
          ...principal,
          generation: snapshot.generation.seq,
        };
        const currentDesignCheck = designAdmission(snapshot, principalForCurrentSnap);
        if (!currentDesignCheck.ok) {
          return {
            ok: false,
            status: 403,
            category: 'auth-denied',
            code: currentDesignCheck.reason,
            message: 'design modification requires native [Full Access] privileges',
            transactionId: txId,
          };
        }

        const effectiveExpectedGen = expectedGeneration ?? principal.generation;
        const requestDigest = computeRequestDigest({
          dbKey: sessionDbKey,
          configuredFile,
          accountId: principal.accountId,
          channel: principal.channel ?? 'client',
          expectedVersion: { generation: effectiveExpectedGen },
          operation: { kind: 'design', operations: clonedOps },
          allowSplit: true,
        });

        const lookup = lookupReceipt(txId);
        if (lookup.status === 'corrupt') {
          return {
            ok: false,
            status: 503,
            category: 'commit-failed',
            code: lookup.code,
            message: 'transaction receipt is corrupt',
            transactionId: txId,
          };
        }
        if (lookup.status === 'found') {
          const r = lookup.receipt;
          if (!isConsistentTxBinding(r) || r.operation !== 'design') {
            return {
              ok: false,
              status: 409,
              category: 'conflict',
              code: 'transaction-id-conflict',
              message: 'transactionId already belongs to another transaction',
              transactionId: txId,
            };
          }
          // Allow idempotent replay whether caller passed the original generation or current generation, as long as operations & principal match.
          let digestMatches = r.requestDigest === requestDigest;
          if (!digestMatches && r.accountId === principal.accountId && r.channel === (principal.channel ?? 'client')) {
            const origDigest = computeRequestDigest({
              dbKey: sessionDbKey,
              configuredFile,
              accountId: principal.accountId,
              channel: principal.channel ?? 'client',
              expectedVersion: { generation: r.oldGeneration },
              operation: { kind: 'design', operations: clonedOps },
              allowSplit: true,
            });
            digestMatches = r.requestDigest === origDigest;
          }
          if (r.accountId !== principal.accountId || r.channel !== (principal.channel ?? 'client') || !digestMatches) {
            return {
              ok: false,
              status: 409,
              category: 'conflict',
              code: 'transaction-id-conflict',
              message: 'transactionId reused with different design operations',
              transactionId: txId,
            };
          }
          return deepFreeze({
            ok: true as const,
            kind: 'design-transaction-committed' as const,
            replayed: true,
            transactionId: r.transactionId,
            profileId: R7_DESIGN_PROFILE_ID,
            planId: r.planId,
            database: sessionDatabase,
            previousGeneration: r.oldGeneration,
            generation: r.generation,
            previousSha256: r.previousSha256,
            sha256: r.sha256,
            results: r.designResults ?? [],
            handles: r.designHandles ?? {},
          });
        }

        // 2. Enforce strict current-snapshot designAdmission (including generation check) for non-replay commits
        const strictAdmission = designAdmission(snapshot, principal);
        if (!strictAdmission.ok) {
          return {
            ok: false,
            status: strictAdmission.status === 410 ? 410 : 403,
            category: strictAdmission.status === 410 ? 'conflict' : 'auth-denied',
            code: strictAdmission.reason,
            message: strictAdmission.status === 410 ? 'session generation is stale; refresh before applying design changes' : 'design modification denied',
            transactionId: txId,
          };
        }
        if (expectedGeneration !== undefined && expectedGeneration !== snapshot.generation.seq) {
          return {
            ok: false,
            status: 409,
            category: 'conflict',
            code: 'stale-generation',
            message: `expected generation ${expectedGeneration}, current generation is ${snapshot.generation.seq}`,
            transactionId: txId,
          };
        }

        // 3. Plan & build candidate purely in memory (zero file mutation on failure)
        const rawSourceBytes = readSourceBytes();
        let earCtx;
        try {
          earCtx = unwrapEarForWrite(rawSourceBytes, earKey);
        } catch (err) {
          return {
            ok: false,
            status: 500,
            category: 'internal-error',
            code: 'ear-unwrap-failed',
            message: err instanceof Error ? err.message : 'failed to decrypt EAR source for design write',
            transactionId: txId,
          };
        }
        const plan = planDesignTransaction(earCtx.plainBytes, snapshot, clonedOps, principal.accountName ?? 'Admin');
        if (!plan.ok) {
          const status =
            plan.category === 'conflict' ? 409 : plan.category === 'unsupported' ? 501 : plan.category === 'validation-error' ? 400 : 500;
          return {
            ok: false,
            status,
            category: plan.category,
            code: plan.code,
            message: plan.message,
            transactionId: txId,
          };
        }
        let finalCandidate: Buffer;
        let finalCandidateSha256: string;
        try {
          const wrapped = rewrapEarAfterWrite(plan.candidate, earCtx);
          finalCandidate = wrapped.bytes;
          finalCandidateSha256 = wrapped.sha256;
        } catch (err) {
          return {
            ok: false,
            status: 500,
            category: 'internal-error',
            code: 'ear-reencrypt-failed',
            message: err instanceof Error ? err.message : 'failed to re-encrypt EAR design candidate',
            transactionId: txId,
          };
        }

        const planId = `r7d_${randomUUID()}`;

        // 4. Confirm source unchanged, stage candidate privately, commit atomically through #commitCandidate
        try {
          confirmUnchanged();
        } catch (err) {
          const code = err instanceof NativeError ? err.code : 'host-verification-failed';
          return { ok: false, status: 503, category: 'commit-failed', code, message: 'source file changed during design commit', transactionId: txId };
        }

        const staged = stagePrivateCandidateForCommit({
          parentDir,
          expectedParentId: parentId,
          expectedSourceDev: sourceDev,
          candidate: finalCandidate,
          expectedCandidateSha256: finalCandidateSha256,
        });
        if (!staged.ok) {
          return { ok: false, status: 503, category: 'commit-failed', code: staged.code, message: 'failed to stage design candidate', transactionId: txId };
        }

        const privateStage = staged.stage;
        let committedOrUncertain = false;
        try {
          const ownCheck = verifyPrivateStageOwned(privateStage);
          if (!ownCheck.ok) {
            return { ok: false, status: 503, category: 'commit-failed', code: ownCheck.code, message: 'staged design candidate verification failed', transactionId: txId };
          }
          const commitRes = commitCandidate({
            stage: privateStage,
            transactionId: txId,
            planId,
            profileId: R7_DESIGN_PROFILE_ID,
            accountId: principal.accountId,
            privilegeSetId: principal.privilegeSetId,
            channel: principal.channel ?? 'client',
            requestDigest,
            oldSha256: snapshot.generation.sha256,
            newSha256: finalCandidateSha256,
            tableId: 0,
            operation: 'design',
            recordId: 0,
            expectedRecordModId: null,
            nextRecordModId: null,
            recordVersions: Object.freeze([]),
            designResults: plan.results,
            designHandles: plan.handles,
          });
          if (commitRes.ok) {
            committedOrUncertain = true;
            const r = commitRes.receipt;
            return deepFreeze({
              ok: true as const,
              kind: 'design-transaction-committed' as const,
              replayed: false,
              transactionId: r.transactionId,
              profileId: R7_DESIGN_PROFILE_ID,
              planId: r.planId,
              database: sessionDatabase,
              previousGeneration: r.oldGeneration,
              generation: r.generation,
              previousSha256: r.previousSha256,
              sha256: r.sha256,
              results: r.designResults ?? plan.results,
              handles: r.designHandles ?? plan.handles,
            });
          }
          if (commitRes.kind === 'post-rename-uncertain') {
            committedOrUncertain = true;
            return {
              ok: false,
              status: 503,
              category: 'commit-uncertain',
              code: commitRes.code,
              message: 'design commit outcome uncertain after rename; recovery required',
              transactionId: txId,
            };
          }
          return {
            ok: false,
            status: 503,
            category: 'commit-failed',
            code: commitRes.code,
            message: 'design commit failed before rename; source file unchanged',
            transactionId: txId,
          };
        } finally {
          if (!committedOrUncertain) {
            discardPrivateStage(privateStage);
          }
        }
      } finally {
        releaseLease();
      }
    });
  } finally {
    inFlight.finish();
  }
}

export interface TransactContainerResult {
  readonly ok: true;
  readonly database: string;
  readonly generation: number;
  readonly previousGeneration: number;
  readonly blobId: number | null;
}

export interface TransactContainerFailure {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/**
 * Atomically upload, replace, or clear a local container field cell (`[tableId, 31, 5, blobId]` + `[tableId, 5, recordId]`)
 * under the host write queue, enforcing standard record update policy (not design Full Access).
 */
export async function transactContainer(
  host: Host,
  req: {
    readonly database: string;
    readonly principal: Principal;
    readonly tableId: number;
    readonly recordId: number;
    readonly fieldId: number;
    readonly repetition: number;
    readonly payload: { filename: string; mime: string; bytes: Uint8Array } | null;
  },
): Promise<TransactContainerResult | TransactContainerFailure> {
  const bridge = getInternalHostTxBridge(host);
  if (!bridge || bridge.isClosed()) {
    return { ok: false, status: 503, code: 'host-unavailable', message: 'host write bridge unavailable' };
  }
  const dbKey = bridge.resolveDatabaseKey(req.database);
  if (!dbKey) {
    return { ok: false, status: 404, code: 'not-found', message: 'database not hosted' };
  }
  const inFlight = bridge.beginInFlight();
  if (!inFlight.ok) {
    return { ok: false, status: 503, code: inFlight.code, message: 'host is shutting down' };
  }
  try {
    return await withDatabaseWriteQueue(host, dbKey, async () => {
      let session: InternalHostTxSession;
      try {
        session = bridge.acquireTxSession(dbKey);
      } catch (err) {
        const code = err instanceof NativeError ? err.code : 'host-acquire-failed';
        return { ok: false, status: 503, code, message: 'failed to acquire database write session' };
      }
      const {
        database: sessionDatabase,
        dbKey: sessionDbKey,
        configuredFile,
        snapshot,
        parentDir,
        parentId,
        sourceDev,
        earKey,
        readSourceBytes,
        confirmUnchanged,
        commitCandidate,
        releaseLease,
      } = session;
      try {
        if (snapshot.generation.seq !== req.principal.generation) {
          return { ok: false, status: 410, code: 'stale-generation', message: 'The file changed since you signed in; sign in again' };
        }
        const auth = authorizeWritePolicy(snapshot, req.principal, 'update', req.tableId);
        if (auth.effect !== 'allow') {
          return { ok: false, status: 403, code: 'denied', message: 'This account does not have write permission on this table' };
        }
        const table = snapshot.catalog().tables.find((t) => t.id === req.tableId);
        const field = table?.fields.find((f) => f.id === req.fieldId);
        if (!table || !field || field.type !== 'container' || field.kind !== 'normal' || field.global) {
          return { ok: false, status: 400, code: 'invalid-request', message: 'Target field is not a writable non-global container field' };
        }
        if (req.repetition < 1 || req.repetition > Math.max(1, field.repetitions)) {
          return { ok: false, status: 400, code: 'invalid-request', message: 'Repetition out of bounds for container field' };
        }
        const rec = snapshot.record(req.tableId, req.recordId, { deadline: Date.now() + 10_000, check() {} });
        if (!rec) return { ok: false, status: 404, code: 'not-found', message: `Record ${req.recordId} not found` };
        if (req.principal.profile.kind === 'custom') {
          if (!isFieldModifiable(tablePolicyOf(req.principal.profile, req.tableId), req.fieldId)) {
            return { ok: false, status: 403, code: 'denied', message: 'This account cannot modify this container field' };
          }
          const recAuth = evaluateRecordAccess(snapshot, req.principal, req.tableId, 'edit', rec, { deadline: Date.now() + 10_000, check() {} });
          if (!recAuth.allowed) return { ok: false, status: 403, code: 'denied', message: 'This account cannot modify this record' };
        }
        const expectedRecordModId = rec.modId ?? 0;
        const nextRecordModId = expectedRecordModId + 1;

        const rawSrcBytes = readSourceBytes();
        const earCtx = unwrapEarForWrite(rawSrcBytes, earKey);
        const file = new FmpFile(earCtx.plainBytes);
        const root = buildTree(file, () => true, file.chunks(undefined, [req.tableId]));
        const built = buildLocalContainerBlobEdits(root, req.tableId, req.recordId, req.fieldId, req.repetition, req.payload);
        if (built.edits.length === 0) {
          return {
            ok: true as const,
            database: sessionDatabase,
            generation: snapshot.generation.seq,
            previousGeneration: snapshot.generation.seq,
            blobId: built.blobId,
          };
        }
        const mutated = mutateCatalog(earCtx.plainBytes, built.edits);
        const wrapped = rewrapEarAfterWrite(mutated.file, earCtx);
        const candidateBytes = wrapped.bytes;
        const candidateSha256 = wrapped.sha256;
        confirmUnchanged();
        const txId = `cnt-${randomUUID()}`;
        const planId = `r6a_${randomUUID()}`;
        const requestDigest = computeRequestDigest({
          dbKey: sessionDbKey,
          configuredFile,
          accountId: req.principal.accountId,
          channel: req.principal.channel ?? 'client',
          expectedVersion: { generation: snapshot.generation.seq },
          operation: { kind: 'update', tableId: req.tableId, recordId: req.recordId, fieldId: req.fieldId, repetition: req.repetition },
          allowSplit: true,
        });
        const staged = stagePrivateCandidateForCommit({
          parentDir,
          expectedParentId: parentId,
          expectedSourceDev: sourceDev,
          candidate: candidateBytes,
          expectedCandidateSha256: candidateSha256,
        });
        if (!staged.ok) {
          return { ok: false, status: 503, code: staged.code, message: 'failed to stage container candidate' };
        }
        const privateStage = staged.stage;
        let committedOrUncertain = false;
        try {
          const ownCheck = verifyPrivateStageOwned(privateStage);
          if (!ownCheck.ok) {
            return { ok: false, status: 503, code: ownCheck.code, message: 'staged container candidate verification failed' };
          }
          const commitRes = commitCandidate({
            stage: privateStage,
            transactionId: txId,
            planId,
            profileId: R6_A_PROFILE_ID,
            accountId: req.principal.accountId,
            privilegeSetId: req.principal.privilegeSetId,
            channel: req.principal.channel ?? 'client',
            requestDigest,
            oldSha256: snapshot.generation.sha256,
            newSha256: candidateSha256,
            tableId: req.tableId,
            operation: 'update',
            recordId: req.recordId,
            expectedRecordModId,
            nextRecordModId,
            recordVersions: Object.freeze([{ tableId: req.tableId, recordId: req.recordId, recordModId: nextRecordModId }]),
          });
          if (commitRes.ok) {
            committedOrUncertain = true;
            return {
              ok: true as const,
              database: sessionDatabase,
              generation: commitRes.receipt.generation,
              previousGeneration: commitRes.receipt.oldGeneration,
              blobId: built.blobId,
            };
          }
          if (commitRes.kind === 'post-rename-uncertain') {
            committedOrUncertain = true;
            return { ok: false, status: 503, code: commitRes.code, message: 'container commit outcome uncertain after rename' };
          }
          return { ok: false, status: 503, code: commitRes.code, message: 'container commit failed before rename' };
        } finally {
          if (!committedOrUncertain) discardPrivateStage(privateStage);
        }
      } finally {
        releaseLease();
      }
    });
  } finally {
    inFlight.finish();
  }
}
