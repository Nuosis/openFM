import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { FmpDatabase, bufferSource, encryptionInfo } from '../../vendor/fmp12-reader/src/index.ts';
import { checkTree } from './validate.ts';
import { unwrapEarForWrite } from './ear.ts';
import { isHostJournalAuthority } from './host.ts';
import { R6_A_PROFILE_ID, R6_B_PROFILE_ID, R6_C_PROFILE_ID, type WriteProfileId } from './write-plan.ts';
import { R7_DESIGN_PROFILE_ID, type DesignOperationResult } from './design-write.ts';

export type DurableProfileId = WriteProfileId | typeof R7_DESIGN_PROFILE_ID;
export type DurableTxOperation = 'insert' | 'update' | 'delete' | 'design';

export const TX_DIR_NAME = 'tx';
export const RECEIPTS_DIR_NAME = 'receipts';
export const INTENT_FILE_NAME = 'intent.json';
export const STATE_FILE_NAME = 'state.json';
export const AUDIT_FILE_NAME = 'audit.jsonl';

export const TX_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
export const STAGE_BASENAME_RE = /^\.fmr-stage-[0-9a-f]{32}\.tmp$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
const RECEIPT_FILE_RE = /^tx-([0-9a-f]{64})\.json$/;
const PLAN_ID_RE = /^(?:r6[abc]|r7d)_[0-9a-f-]{36}$/i;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;

const O_DIRECTORY_FLAG = typeof constants.O_DIRECTORY === 'number' ? constants.O_DIRECTORY : 0;

export interface CommittedRecordVersion {
  readonly tableId: number;
  readonly recordId: number;
  readonly recordModId: number | null;
}

export interface DurableInodeRef {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
}

export type DurableChannel = 'odata' | 'client';

export interface DurableIntentRecord {
  readonly schema: 'fmr-p6-intent/v1';
  readonly transactionId: string;
  readonly dbId: string;
  readonly fileDigest: string;
  readonly accountId: number;
  readonly privilegeSetId: number;
  readonly channel: DurableChannel;
  readonly requestDigest: string;
  readonly planId: string;
  readonly profileId: DurableProfileId;
  readonly oldGeneration: number;
  readonly targetGeneration: number;
  readonly oldSha256: string;
  readonly newSha256: string;
  readonly oldInode: DurableInodeRef;
  readonly stageInode: DurableInodeRef;
  readonly stageBasename: string;
  readonly tableId: number;
  readonly operation: DurableTxOperation;
  readonly recordId: number;
  readonly expectedRecordModId: number | null;
  readonly nextRecordModId: number | null;
  readonly recordVersions: readonly CommittedRecordVersion[];
  readonly designResults?: readonly DesignOperationResult[];
  readonly designHandles?: Readonly<Record<string, number>>;
  readonly createdAt: string;
}

export interface DurableCommitReceipt {
  readonly schema: 'fmr-p6-receipt/v1';
  readonly transactionId: string;
  readonly dbId: string;
  readonly fileDigest: string;
  readonly accountId: number;
  readonly channel: DurableChannel;
  readonly requestDigest: string;
  readonly planId: string;
  readonly profileId: DurableProfileId;
  readonly oldGeneration: number;
  readonly generation: number;
  readonly previousSha256: string;
  readonly sha256: string;
  readonly tableId: number;
  readonly operation: DurableTxOperation;
  readonly recordId: number;
  readonly expectedRecordModId: number | null;
  readonly nextRecordModId: number | null;
  readonly recordVersions: readonly CommittedRecordVersion[];
  readonly designResults?: readonly DesignOperationResult[];
  readonly designHandles?: Readonly<Record<string, number>>;
  readonly committedAt: string;
  readonly recovered: boolean;
}

export interface DurableDbState {
  readonly schema: 'fmr-p6-db-state/v1';
  readonly dbId: string;
  readonly fileDigest: string;
  readonly lastGeneration: number;
  readonly lastCommittedSha256: string;
  readonly lastTransactionId: string;
  readonly updatedAt: string;
}

export interface DurableAuditEntry {
  readonly schema: 'fmr-p6-audit/v1';
  readonly ts: string;
  readonly event: 'intent-abandoned' | 'commit-applied' | 'commit-recovered';
  readonly dbId: string;
  readonly fileDigest: string;
  readonly transactionId: string;
  readonly planId: string;
  readonly profileId: DurableProfileId;
  readonly accountId: number;
  readonly channel: DurableChannel;
  readonly requestDigest: string;
  readonly oldGeneration: number;
  readonly committedGeneration: number | null;
  readonly oldSha256: string;
  readonly newSha256: string;
  readonly tableId: number;
  readonly operation: DurableTxOperation;
  readonly recordId: number;
  readonly expectedRecordModId: number | null;
  readonly nextRecordModId: number | null;
  readonly recordVersions: readonly CommittedRecordVersion[];
  readonly outcome: 'abandoned' | 'committed';
  readonly stageDisposition?: 'removed' | 'already-absent' | 'preserved-unowned' | 'cleanup-failed';
  readonly reason?: string;
}

export interface CanonicalRequestInput {
  readonly dbKey: string;
  readonly configuredFile: string;
  readonly accountId: number;
  readonly channel: DurableChannel;
  readonly expectedVersion: unknown;
  readonly operation: unknown;
  readonly allowSplit: boolean;
  readonly requestKey?: string;
}

export type ReceiptLookupResult =
  | { readonly status: 'absent' }
  | { readonly status: 'found'; readonly receipt: DurableCommitReceipt }
  | { readonly status: 'corrupt'; readonly code: string; readonly quarantine: boolean };

export interface FinalizeCommitParams {
  readonly stateDir: string;
  readonly dbKey: string;
  readonly configuredFile: string;
  readonly targetPath: string;
  readonly inputFd: number;
  readonly intent: DurableIntentRecord;
  readonly recovered: boolean;
}

export interface RecoveryParams {
  readonly stateDir: string;
  readonly dbKey: string;
  readonly configuredFile: string;
  readonly targetPath: string;
  readonly parentDir: string;
  readonly parentId: { readonly dev: number; readonly ino: number };
  readonly inputFd: number;
  readonly earKey?: string;
}

export type RecoveryResult =
  | {
      readonly ok: true;
      readonly hasJournal: boolean;
      readonly minGenerationSeq: number;
      readonly matchedCommittedSha: boolean;
      readonly expectedSha256?: string;
      readonly recoveryOutcome?: 'abandoned-old' | 'completed-new';
      readonly transactionId?: string;
      readonly recoveredGeneration?: number;
      readonly stageDisposition?: 'removed' | 'already-absent' | 'preserved-unowned' | 'cleanup-failed';
    }
  | {
      readonly ok: false;
      readonly code: string;
    };

interface PendingTwoLinkInstall {
  readonly dirPath: string;
  readonly targetPath: string;
  readonly tmpPath: string;
  readonly owned: { readonly dev: number; readonly ino: number };
}

type WriteAtomicOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly installedOnDisk?: boolean };

function requireHostJournalAuthority(authority: unknown): boolean {
  try {
    return isHostJournalAuthority(authority) === true;
  } catch {
    return false;
  }
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function dbJournalId(dbKey: string): string {
  return sha256Text(`fmr-p6-db-v1\0${dbKey.toLowerCase()}`);
}

export function configuredFileDigest(configuredFile: string): string {
  return sha256Text(`fmr-p6-file-v1\0${configuredFile}`);
}

export function txReceiptHash(transactionId: string): string {
  return sha256Text(`fmr-p6-tx-v1\0${transactionId}`);
}

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite-number');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`);
    return `{${parts.join(',')}}`;
  }
  throw new Error('unsupported-canonical-value');
}

export function computeRequestDigest(input: CanonicalRequestInput): string {
  const payload = canonicalJson({
    v: 1,
    dbKey: input.dbKey.toLowerCase(),
    configuredFile: input.configuredFile,
    accountId: input.accountId,
    channel: input.channel,
    expectedVersion: input.expectedVersion,
    operation: input.operation,
    allowSplit: input.allowSplit,
    ...(input.requestKey !== undefined ? { requestKey: input.requestKey } : {}),
  });
  return sha256Text(`fmr-p6-req-v1\0${payload}`);
}

function uidAllowed(st: Stats): boolean {
  return typeof process.getuid !== 'function' || st.uid === process.getuid();
}

function classifyJournalFsError(err: unknown, fallback: string): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'journal-no-space';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'journal-permission-denied';
  if (code === 'EEXIST') return 'journal-collision';
  if (code === 'ELOOP') return 'journal-symlink-refused';
  if (code === 'EIO') return 'journal-io-error';
  return fallback;
}

export function syncDirectory(dirPath: string): void {
  const dirFd = openSync(dirPath, constants.O_RDONLY | O_DIRECTORY_FLAG | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(dirFd);
    if (!st.isDirectory()) {
      throw new Error('not-a-directory');
    }
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function verifyExistingPrivateDir(dirPath: string): 'missing' | 'ok' | 'tampered' {
  let st: Stats;
  try {
    st = lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return 'missing';
    return 'tampered';
  }
  if (st.isSymbolicLink() || !st.isDirectory() || !uidAllowed(st) || (st.mode & 0o777) !== 0o700) {
    return 'tampered';
  }
  try {
    if (realpathSync(dirPath) !== dirPath) return 'tampered';
  } catch {
    return 'tampered';
  }
  return 'ok';
}

function ensurePrivateDir(dirPath: string): { ok: true } | { ok: false; code: string } {
  let created = false;
  try {
    mkdirSync(dirPath, { mode: 0o700 });
    created = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') {
      return { ok: false, code: classifyJournalFsError(err, 'journal-dir-failed') };
    }
  }
  let st: Stats;
  try {
    st = lstatSync(dirPath);
  } catch (err) {
    return { ok: false, code: classifyJournalFsError(err, 'journal-dir-failed') };
  }
  if (st.isSymbolicLink() || !st.isDirectory() || !uidAllowed(st)) {
    return { ok: false, code: 'journal-tampered' };
  }
  if ((st.mode & 0o777) !== 0o700) {
    try {
      chmodSync(dirPath, 0o700);
      const st2 = lstatSync(dirPath);
      if (st2.isSymbolicLink() || !st2.isDirectory() || st2.dev !== st.dev || st2.ino !== st.ino || (st2.mode & 0o777) !== 0o700) {
        return { ok: false, code: 'journal-tampered' };
      }
    } catch (err) {
      return { ok: false, code: classifyJournalFsError(err, 'journal-tampered') };
    }
  }
  try {
    if (realpathSync(dirPath) !== dirPath) return { ok: false, code: 'journal-tampered' };
    if (created) {
      syncDirectory(dirPath);
      syncDirectory(dirname(dirPath));
    }
  } catch (err) {
    return { ok: false, code: classifyJournalFsError(err, 'journal-sync-failed') };
  }
  return { ok: true };
}

function verifyExistingRegularPrivateFile(filePath: string): 'missing' | 'ok' | 'tampered' {
  let st: Stats;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return 'missing';
    return 'tampered';
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || !uidAllowed(st)) {
    return 'tampered';
  }
  try {
    if (realpathSync(filePath) !== filePath) return 'tampered';
  } catch {
    return 'tampered';
  }
  return 'ok';
}

function readPrivateTextFile(
  filePath: string,
): { ok: true; text: string; inode: { readonly dev: number; readonly ino: number } } | { ok: false; missing?: boolean; code: string } {
  const check = verifyExistingRegularPrivateFile(filePath);
  if (check === 'missing') return { ok: false, missing: true, code: 'journal-missing' };
  if (check === 'tampered') return { ok: false, code: 'journal-tampered' };
  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const fdSt = fstatSync(fd);
    const diskSt = lstatSync(filePath);
    if (
      !fdSt.isFile() ||
      fdSt.nlink !== 1 ||
      !uidAllowed(fdSt) ||
      diskSt.isSymbolicLink() ||
      fdSt.dev !== diskSt.dev ||
      fdSt.ino !== diskSt.ino
    ) {
      return { ok: false, code: 'journal-tampered' };
    }
    const text = readFileSync(fd, 'utf8');
    return { ok: true, text, inode: { dev: fdSt.dev, ino: fdSt.ino } };
  } catch (err) {
    return { ok: false, code: classifyJournalFsError(err, 'journal-read-failed') };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function inspectRecoverableFile(
  dirPath: string,
  targetName: string,
):
  | { readonly status: 'missing' }
  | { readonly status: 'ok'; readonly text: string; readonly pendingTemp?: PendingTwoLinkInstall }
  | { readonly status: 'tampered'; readonly code: string } {
  if (!SAFE_FILENAME_RE.test(targetName) || targetName === '.' || targetName === '..') {
    return { status: 'tampered', code: 'journal-invalid-name' };
  }
  const targetPath = join(dirPath, targetName);
  let st: Stats;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'tampered', code: 'journal-tampered' };
  }
  if (st.isSymbolicLink() || !st.isFile() || !uidAllowed(st)) {
    return { status: 'tampered', code: 'journal-tampered' };
  }
  try {
    if (realpathSync(targetPath) !== targetPath) {
      return { status: 'tampered', code: 'journal-tampered' };
    }
  } catch {
    return { status: 'tampered', code: 'journal-tampered' };
  }

  let pendingTemp: PendingTwoLinkInstall | undefined;
  let expectedNlink: 1 | 2;
  let requirePrivateMode = false;

  if (st.nlink === 1) {
    expectedNlink = 1;
  } else if (st.nlink === 2) {
    expectedNlink = 2;
    requirePrivateMode = true;
    if ((st.mode & 0o777) !== 0o600) {
      return { status: 'tampered', code: 'journal-tampered' };
    }
    const siblingRe = new RegExp(`^\\.tmp-${escapeRegExpLiteral(targetName)}-[0-9a-f]{24}$`);
    let entries: string[];
    try {
      entries = readdirSync(dirPath);
    } catch {
      return { status: 'tampered', code: 'journal-read-failed' };
    }
    const matchingSiblings: string[] = [];
    for (const name of entries) {
      if (!siblingRe.test(name)) continue;
      const sibPath = join(dirPath, name);
      let sibSt: Stats;
      try {
        sibSt = lstatSync(sibPath);
        if (realpathSync(sibPath) !== sibPath) continue;
      } catch {
        continue;
      }
      if (
        !sibSt.isSymbolicLink() &&
        sibSt.isFile() &&
        uidAllowed(sibSt) &&
        (sibSt.mode & 0o777) === 0o600 &&
        sibSt.dev === st.dev &&
        sibSt.ino === st.ino &&
        sibSt.nlink === 2
      ) {
        matchingSiblings.push(sibPath);
      }
    }
    if (matchingSiblings.length !== 1) {
      return { status: 'tampered', code: 'journal-tampered' };
    }
    pendingTemp = {
      dirPath,
      targetPath,
      tmpPath: matchingSiblings[0],
      owned: { dev: st.dev, ino: st.ino },
    };
  } else {
    return { status: 'tampered', code: 'journal-tampered' };
  }

  let fd: number | undefined;
  try {
    fd = openSync(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const fdSt = fstatSync(fd);
    const diskSt = lstatSync(targetPath);
    if (
      !fdSt.isFile() ||
      fdSt.nlink !== expectedNlink ||
      !uidAllowed(fdSt) ||
      (requirePrivateMode && (fdSt.mode & 0o777) !== 0o600) ||
      diskSt.isSymbolicLink() ||
      diskSt.nlink !== expectedNlink ||
      fdSt.dev !== diskSt.dev ||
      fdSt.ino !== diskSt.ino ||
      fdSt.dev !== st.dev ||
      fdSt.ino !== st.ino
    ) {
      return { status: 'tampered', code: 'journal-tampered' };
    }
    const text = readFileSync(fd, 'utf8');
    return { status: 'ok', text, ...(pendingTemp ? { pendingTemp } : {}) };
  } catch (err) {
    return { status: 'tampered', code: classifyJournalFsError(err, 'journal-read-failed') };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
}

function completeInterruptedTempUnlink(pending: PendingTwoLinkInstall): { ok: true } | { ok: false; code: string } {
  try {
    const tmpSt = lstatSync(pending.tmpPath);
    const targetSt = lstatSync(pending.targetPath);
    if (
      tmpSt.isSymbolicLink() ||
      !tmpSt.isFile() ||
      !uidAllowed(tmpSt) ||
      (tmpSt.mode & 0o777) !== 0o600 ||
      tmpSt.nlink !== 2 ||
      tmpSt.dev !== pending.owned.dev ||
      tmpSt.ino !== pending.owned.ino ||
      realpathSync(pending.tmpPath) !== pending.tmpPath ||
      targetSt.isSymbolicLink() ||
      !targetSt.isFile() ||
      !uidAllowed(targetSt) ||
      (targetSt.mode & 0o777) !== 0o600 ||
      targetSt.nlink !== 2 ||
      targetSt.dev !== pending.owned.dev ||
      targetSt.ino !== pending.owned.ino ||
      realpathSync(pending.targetPath) !== pending.targetPath
    ) {
      return { ok: false, code: 'journal-tampered' };
    }
    unlinkSync(pending.tmpPath);
    syncDirectory(pending.dirPath);
    const finalSt = lstatSync(pending.targetPath);
    if (
      finalSt.isSymbolicLink() ||
      !finalSt.isFile() ||
      !uidAllowed(finalSt) ||
      (finalSt.mode & 0o777) !== 0o600 ||
      finalSt.nlink !== 1 ||
      finalSt.dev !== pending.owned.dev ||
      finalSt.ino !== pending.owned.ino ||
      realpathSync(pending.targetPath) !== pending.targetPath
    ) {
      return { ok: false, code: 'journal-install-verify-failed' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, code: classifyJournalFsError(err, 'journal-temp-unlink-failed') };
  }
}

function unlinkOwnedTempBestEffort(tmpPath: string, owned: { readonly dev: number; readonly ino: number }): void {
  try {
    const st = lstatSync(tmpPath);
    if (st.isSymbolicLink() || !st.isFile() || !uidAllowed(st) || st.dev !== owned.dev || st.ino !== owned.ino) {
      return;
    }
    unlinkSync(tmpPath);
  } catch {
  }
}

function writeExclusiveAtomicFile(
  dirPath: string,
  targetName: string,
  content: string,
  mode: 'create-only' | 'replace',
): WriteAtomicOutcome {
  if (!SAFE_FILENAME_RE.test(targetName) || targetName === '.' || targetName === '..') {
    return { ok: false, code: 'journal-invalid-name' };
  }
  const dirCheck = verifyExistingPrivateDir(dirPath);
  if (dirCheck !== 'ok') {
    return { ok: false, code: 'journal-tampered' };
  }
  const tmpName = `.tmp-${targetName}-${randomBytes(12).toString('hex')}`;
  const tmpPath = join(dirPath, tmpName);
  const targetPath = join(dirPath, targetName);
  const bytes = Buffer.from(content, 'utf8');

  let fd: number | undefined;
  let owned: { readonly dev: number; readonly ino: number } | undefined;
  let installed = false;
  let stageCode = 'journal-write-failed';
  try {
    const dirSt = lstatSync(dirPath);
    fd = openSync(tmpPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || !uidAllowed(st) || st.dev !== dirSt.dev) {
      return { ok: false, code: 'journal-tampered' };
    }
    owned = { dev: st.dev, ino: st.ino };
    if ((st.mode & 0o777) !== 0o600) {
      fchmodSync(fd, 0o600);
      st = fstatSync(fd);
      if ((st.mode & 0o777) !== 0o600 || st.dev !== owned.dev || st.ino !== owned.ino) {
        return { ok: false, code: 'journal-tampered' };
      }
    }
    let written = 0;
    while (written < bytes.length) {
      const n = writeSync(fd, bytes, written, bytes.length - written, written);
      if (n <= 0) {
        return { ok: false, code: 'journal-short-write' };
      }
      written += n;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    if (mode === 'create-only') {
      linkSync(tmpPath, targetPath);
      installed = true;
      stageCode = 'journal-temp-unlink-failed';
      const tmpCheck = lstatSync(tmpPath);
      if (
        tmpCheck.isSymbolicLink() ||
        !tmpCheck.isFile() ||
        !uidAllowed(tmpCheck) ||
        (tmpCheck.mode & 0o777) !== 0o600 ||
        tmpCheck.dev !== owned.dev ||
        tmpCheck.ino !== owned.ino ||
        realpathSync(tmpPath) !== tmpPath
      ) {
        return { ok: false, code: 'journal-tampered', installedOnDisk: true };
      }
      unlinkSync(tmpPath);
    } else {
      renameSync(tmpPath, targetPath);
      installed = true;
    }

    stageCode = 'journal-sync-failed';
    syncDirectory(dirPath);

    stageCode = 'journal-install-verify-failed';
    const finalSt = lstatSync(targetPath);
    if (
      finalSt.isSymbolicLink() ||
      !finalSt.isFile() ||
      !uidAllowed(finalSt) ||
      (finalSt.mode & 0o777) !== 0o600 ||
      finalSt.dev !== owned.dev ||
      finalSt.ino !== owned.ino ||
      finalSt.nlink !== 1 ||
      realpathSync(targetPath) !== targetPath
    ) {
      return { ok: false, code: 'journal-install-verify-failed', installedOnDisk: true };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      code: classifyJournalFsError(err, stageCode),
      ...(installed ? { installedOnDisk: true } : {}),
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
      }
    }
    if (!installed && owned) {
      unlinkOwnedTempBestEffort(tmpPath, owned);
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPosInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNullableNonNegInt(value: unknown): value is number | null {
  return value === null || isNonNegInt(value);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 20 && value.length <= 40 && !Number.isNaN(Date.parse(value));
}

function isProfileId(value: unknown): value is DurableProfileId {
  return value === R6_A_PROFILE_ID || value === R6_B_PROFILE_ID || value === R6_C_PROFILE_ID || value === R7_DESIGN_PROFILE_ID;
}

function isTxOperation(value: unknown): value is DurableTxOperation {
  return value === 'insert' || value === 'update' || value === 'delete' || value === 'design';
}

function isValidInodeRef(value: unknown): value is DurableInodeRef {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.dev === 'number' &&
    Number.isFinite(value.dev) &&
    typeof value.ino === 'number' &&
    Number.isFinite(value.ino) &&
    isPosInt(value.size)
  );
}

function isValidRecordVersions(value: unknown, operation?: unknown): value is readonly CommittedRecordVersion[] {
  if (!Array.isArray(value)) return false;
  if (operation === 'design') return value.length === 0;
  if (value.length !== 1) return false;
  const item = value[0];
  if (!isPlainRecord(item) || Object.keys(item).length !== 3) return false;
  return isPosInt(item.tableId) && isPosInt(item.recordId) && isNullableNonNegInt(item.recordModId);
}

function isConsistentTxOperationFacts(facts: {
  readonly operation: DurableTxOperation;
  readonly profileId: DurableProfileId;
  readonly planId: string;
  readonly tableId: number;
  readonly recordId: number;
  readonly expectedRecordModId: number | null;
  readonly nextRecordModId: number | null;
  readonly recordVersions: readonly CommittedRecordVersion[];
}): boolean {
  if (!PLAN_ID_RE.test(facts.planId)) return false;
  if (facts.operation === 'design') {
    if (facts.profileId !== R7_DESIGN_PROFILE_ID) return false;
    if (!facts.planId.toLowerCase().startsWith('r7d_')) return false;
    if (facts.tableId !== 0 || facts.recordId !== 0) return false;
    if (facts.expectedRecordModId !== null || facts.nextRecordModId !== null) return false;
    if (facts.recordVersions.length !== 0) return false;
    return true;
  }
  if (facts.profileId === R7_DESIGN_PROFILE_ID) return false;
  if (!isPosInt(facts.tableId) || !isPosInt(facts.recordId)) return false;
  if (facts.recordVersions.length !== 1) return false;
  const rv = facts.recordVersions[0];
  if (rv.tableId !== facts.tableId || rv.recordId !== facts.recordId || rv.recordModId !== facts.nextRecordModId) {
    return false;
  }
  if (facts.operation === 'delete') {
    if (facts.profileId !== R6_C_PROFILE_ID) return false;
    if (!facts.planId.startsWith('r6c_')) return false;
    if (!isNonNegInt(facts.expectedRecordModId)) return false;
    if (facts.nextRecordModId !== null || rv.recordModId !== null) return false;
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
    if (facts.expectedRecordModId !== null || facts.nextRecordModId !== null || rv.recordModId !== null) {
      return false;
    }
    return true;
  }
  if (facts.operation === 'update') {
    if (facts.profileId !== R6_A_PROFILE_ID) return false;
    if (!facts.planId.toLowerCase().startsWith('r6a_')) return false;
    if (!isNonNegInt(facts.expectedRecordModId)) return false;
    if (!isPosInt(facts.nextRecordModId) || facts.nextRecordModId <= facts.expectedRecordModId) return false;
    if (rv.recordModId !== facts.nextRecordModId) return false;
    return true;
  }
  return false;
}

function sameRecordVersions(a: readonly CommittedRecordVersion[], b: readonly CommittedRecordVersion[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].tableId !== b[i].tableId || a[i].recordId !== b[i].recordId || a[i].recordModId !== b[i].recordModId) {
      return false;
    }
  }
  return true;
}

function validateIntentRecord(raw: unknown, expectedDbId: string, expectedFileDigest: string): DurableIntentRecord | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.schema !== 'fmr-p6-intent/v1') return undefined;
  if (typeof raw.transactionId !== 'string' || !TX_ID_RE.test(raw.transactionId)) return undefined;
  if (raw.dbId !== expectedDbId || raw.fileDigest !== expectedFileDigest) return undefined;
  if (!isPosInt(raw.accountId) || !isPosInt(raw.privilegeSetId)) return undefined;
  if (raw.channel !== 'odata' && raw.channel !== 'client') return undefined;
  if (typeof raw.requestDigest !== 'string' || !SHA256_RE.test(raw.requestDigest)) return undefined;
  if (typeof raw.planId !== 'string' || !PLAN_ID_RE.test(raw.planId)) return undefined;
  if (!isProfileId(raw.profileId)) return undefined;
  if (!isPosInt(raw.oldGeneration) || !isPosInt(raw.targetGeneration) || raw.targetGeneration <= raw.oldGeneration) return undefined;
  if (typeof raw.oldSha256 !== 'string' || !SHA256_RE.test(raw.oldSha256)) return undefined;
  if (typeof raw.newSha256 !== 'string' || !SHA256_RE.test(raw.newSha256)) return undefined;
  if (raw.oldSha256 === raw.newSha256) return undefined;
  if (!isValidInodeRef(raw.oldInode) || !isValidInodeRef(raw.stageInode)) return undefined;
  if (raw.oldInode.dev === raw.stageInode.dev && raw.oldInode.ino === raw.stageInode.ino) return undefined;
  if (typeof raw.stageBasename !== 'string' || !STAGE_BASENAME_RE.test(raw.stageBasename)) return undefined;
  if (!isTxOperation(raw.operation)) return undefined;
  if (raw.operation === 'design' ? raw.tableId !== 0 || raw.recordId !== 0 : !isPosInt(raw.tableId) || !isPosInt(raw.recordId)) return undefined;
  if (!isNullableNonNegInt(raw.expectedRecordModId) || !isNullableNonNegInt(raw.nextRecordModId)) return undefined;
  if (!isValidRecordVersions(raw.recordVersions, raw.operation)) return undefined;
  if (
    !isConsistentTxOperationFacts({
      operation: raw.operation,
      profileId: raw.profileId,
      planId: raw.planId,
      tableId: raw.tableId as number,
      recordId: raw.recordId as number,
      expectedRecordModId: raw.expectedRecordModId,
      nextRecordModId: raw.nextRecordModId,
      recordVersions: raw.recordVersions,
    })
  ) {
    return undefined;
  }
  if (!isIsoDate(raw.createdAt)) return undefined;
  return Object.freeze({
    schema: 'fmr-p6-intent/v1' as const,
    transactionId: raw.transactionId,
    dbId: raw.dbId,
    fileDigest: raw.fileDigest,
    accountId: raw.accountId,
    privilegeSetId: raw.privilegeSetId,
    channel: raw.channel as DurableChannel,
    requestDigest: raw.requestDigest,
    planId: raw.planId,
    profileId: raw.profileId,
    oldGeneration: raw.oldGeneration,
    targetGeneration: raw.targetGeneration,
    oldSha256: raw.oldSha256,
    newSha256: raw.newSha256,
    oldInode: Object.freeze({ dev: raw.oldInode.dev, ino: raw.oldInode.ino, size: raw.oldInode.size }),
    stageInode: Object.freeze({ dev: raw.stageInode.dev, ino: raw.stageInode.ino, size: raw.stageInode.size }),
    stageBasename: raw.stageBasename,
    tableId: raw.tableId as number,
    operation: raw.operation,
    recordId: raw.recordId as number,
    expectedRecordModId: raw.expectedRecordModId,
    nextRecordModId: raw.nextRecordModId,
    recordVersions: Object.freeze(
      raw.recordVersions.map((rv) =>
        Object.freeze({
          tableId: rv.tableId,
          recordId: rv.recordId,
          recordModId: rv.recordModId,
        }),
      ),
    ),
    ...(Array.isArray(raw.designResults) ? { designResults: Object.freeze(raw.designResults as DesignOperationResult[]) } : {}),
    ...(isPlainRecord(raw.designHandles) ? { designHandles: Object.freeze({ ...(raw.designHandles as Record<string, number>) }) } : {}),
    createdAt: raw.createdAt,
  });
}

function validateReceiptRecord(
  raw: unknown,
  expectedDbId: string,
  expectedFileDigest: string,
  expectedTxHash?: string,
): DurableCommitReceipt | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.schema !== 'fmr-p6-receipt/v1') return undefined;
  if (typeof raw.transactionId !== 'string' || !TX_ID_RE.test(raw.transactionId)) return undefined;
  if (expectedTxHash !== undefined && txReceiptHash(raw.transactionId) !== expectedTxHash) return undefined;
  if (raw.dbId !== expectedDbId || raw.fileDigest !== expectedFileDigest) return undefined;
  if (!isPosInt(raw.accountId)) return undefined;
  if (raw.channel !== 'odata' && raw.channel !== 'client') return undefined;
  if (typeof raw.requestDigest !== 'string' || !SHA256_RE.test(raw.requestDigest)) return undefined;
  if (typeof raw.planId !== 'string' || !PLAN_ID_RE.test(raw.planId)) return undefined;
  if (!isProfileId(raw.profileId)) return undefined;
  if (!isPosInt(raw.oldGeneration) || !isPosInt(raw.generation) || raw.generation <= raw.oldGeneration) return undefined;
  if (typeof raw.previousSha256 !== 'string' || !SHA256_RE.test(raw.previousSha256)) return undefined;
  if (typeof raw.sha256 !== 'string' || !SHA256_RE.test(raw.sha256)) return undefined;
  if (raw.previousSha256 === raw.sha256) return undefined;
  if (!isTxOperation(raw.operation)) return undefined;
  if (raw.operation === 'design' ? raw.tableId !== 0 || raw.recordId !== 0 : !isPosInt(raw.tableId) || !isPosInt(raw.recordId)) return undefined;
  if (!isNullableNonNegInt(raw.expectedRecordModId) || !isNullableNonNegInt(raw.nextRecordModId)) return undefined;
  if (!isValidRecordVersions(raw.recordVersions, raw.operation)) return undefined;
  if (
    !isConsistentTxOperationFacts({
      operation: raw.operation,
      profileId: raw.profileId,
      planId: raw.planId,
      tableId: raw.tableId as number,
      recordId: raw.recordId as number,
      expectedRecordModId: raw.expectedRecordModId,
      nextRecordModId: raw.nextRecordModId,
      recordVersions: raw.recordVersions,
    })
  ) {
    return undefined;
  }
  if (!isIsoDate(raw.committedAt)) return undefined;
  if (typeof raw.recovered !== 'boolean') return undefined;
  return Object.freeze({
    schema: 'fmr-p6-receipt/v1' as const,
    transactionId: raw.transactionId,
    dbId: raw.dbId,
    fileDigest: raw.fileDigest,
    accountId: raw.accountId,
    channel: raw.channel as DurableChannel,
    requestDigest: raw.requestDigest,
    planId: raw.planId,
    profileId: raw.profileId,
    oldGeneration: raw.oldGeneration,
    generation: raw.generation,
    previousSha256: raw.previousSha256,
    sha256: raw.sha256,
    tableId: raw.tableId as number,
    operation: raw.operation,
    recordId: raw.recordId as number,
    expectedRecordModId: raw.expectedRecordModId,
    nextRecordModId: raw.nextRecordModId,
    recordVersions: Object.freeze(
      raw.recordVersions.map((rv) =>
        Object.freeze({
          tableId: rv.tableId,
          recordId: rv.recordId,
          recordModId: rv.recordModId,
        }),
      ),
    ),
    ...(Array.isArray(raw.designResults) ? { designResults: Object.freeze(raw.designResults as DesignOperationResult[]) } : {}),
    ...(isPlainRecord(raw.designHandles) ? { designHandles: Object.freeze({ ...(raw.designHandles as Record<string, number>) }) } : {}),
    committedAt: raw.committedAt,
    recovered: raw.recovered,
  });
}

function validateDbStateRecord(raw: unknown, expectedDbId: string, expectedFileDigest: string): DurableDbState | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.schema !== 'fmr-p6-db-state/v1') return undefined;
  if (raw.dbId !== expectedDbId || raw.fileDigest !== expectedFileDigest) return undefined;
  if (!isPosInt(raw.lastGeneration)) return undefined;
  if (typeof raw.lastCommittedSha256 !== 'string' || !SHA256_RE.test(raw.lastCommittedSha256)) return undefined;
  if (typeof raw.lastTransactionId !== 'string' || !TX_ID_RE.test(raw.lastTransactionId)) return undefined;
  if (!isIsoDate(raw.updatedAt)) return undefined;
  return Object.freeze({
    schema: 'fmr-p6-db-state/v1' as const,
    dbId: raw.dbId,
    fileDigest: raw.fileDigest,
    lastGeneration: raw.lastGeneration,
    lastCommittedSha256: raw.lastCommittedSha256,
    lastTransactionId: raw.lastTransactionId,
    updatedAt: raw.updatedAt,
  });
}

function validateAuditEntry(raw: unknown, expectedDbId: string, expectedFileDigest: string): DurableAuditEntry | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.schema !== 'fmr-p6-audit/v1') return undefined;
  if (!isIsoDate(raw.ts)) return undefined;
  if (raw.event !== 'intent-abandoned' && raw.event !== 'commit-applied' && raw.event !== 'commit-recovered') return undefined;
  if (raw.dbId !== expectedDbId || raw.fileDigest !== expectedFileDigest) return undefined;
  if (typeof raw.transactionId !== 'string' || !TX_ID_RE.test(raw.transactionId)) return undefined;
  if (typeof raw.planId !== 'string' || !PLAN_ID_RE.test(raw.planId)) return undefined;
  if (!isProfileId(raw.profileId)) return undefined;
  if (!isPosInt(raw.accountId)) return undefined;
  if (raw.channel !== 'odata' && raw.channel !== 'client') return undefined;
  if (typeof raw.requestDigest !== 'string' || !SHA256_RE.test(raw.requestDigest)) return undefined;
  if (!isPosInt(raw.oldGeneration)) return undefined;
  if (raw.committedGeneration !== null && !isPosInt(raw.committedGeneration)) return undefined;
  if (typeof raw.oldSha256 !== 'string' || !SHA256_RE.test(raw.oldSha256)) return undefined;
  if (typeof raw.newSha256 !== 'string' || !SHA256_RE.test(raw.newSha256)) return undefined;
  if (raw.oldSha256 === raw.newSha256) return undefined;
  if (!isTxOperation(raw.operation)) return undefined;
  if (raw.operation === 'design' ? raw.tableId !== 0 || raw.recordId !== 0 : !isPosInt(raw.tableId) || !isPosInt(raw.recordId)) return undefined;
  if (!isNullableNonNegInt(raw.expectedRecordModId) || !isNullableNonNegInt(raw.nextRecordModId)) return undefined;
  if (!isValidRecordVersions(raw.recordVersions, raw.operation)) return undefined;
  if (
    !isConsistentTxOperationFacts({
      operation: raw.operation,
      profileId: raw.profileId,
      planId: raw.planId,
      tableId: raw.tableId as number,
      recordId: raw.recordId as number,
      expectedRecordModId: raw.expectedRecordModId,
      nextRecordModId: raw.nextRecordModId,
      recordVersions: raw.recordVersions,
    })
  ) {
    return undefined;
  }
  if (raw.outcome !== 'abandoned' && raw.outcome !== 'committed') return undefined;
  if (raw.event === 'intent-abandoned' && (raw.outcome !== 'abandoned' || raw.committedGeneration !== null)) return undefined;
  if (
    raw.event !== 'intent-abandoned' &&
    (raw.outcome !== 'committed' || raw.committedGeneration === null || raw.committedGeneration <= raw.oldGeneration)
  ) {
    return undefined;
  }
  if (
    raw.stageDisposition !== undefined &&
    raw.stageDisposition !== 'removed' &&
    raw.stageDisposition !== 'already-absent' &&
    raw.stageDisposition !== 'preserved-unowned' &&
    raw.stageDisposition !== 'cleanup-failed'
  ) {
    return undefined;
  }
  if (raw.reason !== undefined && (typeof raw.reason !== 'string' || raw.reason.length === 0 || raw.reason.length > 120)) {
    return undefined;
  }
  return Object.freeze({
    schema: 'fmr-p6-audit/v1' as const,
    ts: raw.ts,
    event: raw.event,
    dbId: raw.dbId,
    fileDigest: raw.fileDigest,
    transactionId: raw.transactionId,
    planId: raw.planId,
    profileId: raw.profileId,
    accountId: raw.accountId,
    channel: raw.channel as DurableChannel,
    requestDigest: raw.requestDigest,
    oldGeneration: raw.oldGeneration,
    committedGeneration: raw.committedGeneration,
    oldSha256: raw.oldSha256,
    newSha256: raw.newSha256,
    tableId: raw.tableId as number,
    operation: raw.operation,
    recordId: raw.recordId as number,
    expectedRecordModId: raw.expectedRecordModId,
    nextRecordModId: raw.nextRecordModId,
    recordVersions: Object.freeze(
      raw.recordVersions.map((rv) =>
        Object.freeze({
          tableId: rv.tableId,
          recordId: rv.recordId,
          recordModId: rv.recordModId,
        }),
      ),
    ),
    outcome: raw.outcome,
    ...(raw.stageDisposition !== undefined ? { stageDisposition: raw.stageDisposition } : {}),
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
  });
}

function readAndValidateAudit(
  dbTxDir: string,
  expectedDbId: string,
  expectedFileDigest: string,
): { ok: true; entries: DurableAuditEntry[]; rawText: string } | { ok: false; code: string } {
  const auditPath = join(dbTxDir, AUDIT_FILE_NAME);
  const readRes = readPrivateTextFile(auditPath);
  if (!readRes.ok) {
    if (readRes.missing) return { ok: true, entries: [], rawText: '' };
    return { ok: false, code: readRes.code };
  }
  if (readRes.text.length > 0 && !readRes.text.endsWith('\n')) {
    return { ok: false, code: 'journal-audit-corrupt' };
  }
  const lines = readRes.text.split('\n').filter((line) => line.length > 0);
  const entries: DurableAuditEntry[] = [];
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, code: 'journal-audit-corrupt' };
    }
    const entry = validateAuditEntry(parsed, expectedDbId, expectedFileDigest);
    if (!entry) return { ok: false, code: 'journal-audit-corrupt' };
    entries.push(entry);
  }
  return { ok: true, entries, rawText: readRes.text };
}

function appendDurableAuditEntry(
  dbTxDir: string,
  expectedDbId: string,
  expectedFileDigest: string,
  entry: DurableAuditEntry,
): { ok: true } | { ok: false; code: string } {
  const existing = readAndValidateAudit(dbTxDir, expectedDbId, expectedFileDigest);
  if (!existing.ok) return existing;
  const line = `${JSON.stringify(entry)}\n`;
  const nextContent = existing.rawText + line;
  const written = writeExclusiveAtomicFile(dbTxDir, AUDIT_FILE_NAME, nextContent, 'replace');
  if (!written.ok) {
    return { ok: false, code: written.code === 'journal-write-failed' ? 'post-rename-audit-failed' : written.code };
  }
  return { ok: true };
}

function ensureDatabaseJournalDirs(stateDir: string, dbKey: string): { ok: true; dbTxDir: string; receiptsDir: string } | { ok: false; code: string } {
  const stateCheck = verifyExistingPrivateDir(stateDir);
  if (stateCheck !== 'ok') return { ok: false, code: 'journal-tampered' };
  const txRoot = join(stateDir, TX_DIR_NAME);
  const r1 = ensurePrivateDir(txRoot);
  if (!r1.ok) return r1;
  const dbTxDir = join(txRoot, `db-${dbJournalId(dbKey)}`);
  const r2 = ensurePrivateDir(dbTxDir);
  if (!r2.ok) return r2;
  const receiptsDir = join(dbTxDir, RECEIPTS_DIR_NAME);
  const r3 = ensurePrivateDir(receiptsDir);
  if (!r3.ok) return r3;
  return { ok: true, dbTxDir, receiptsDir };
}

function verifyExistingDatabaseJournalDir(
  stateDir: string,
  dbKey: string,
): { ok: true; dbTxDir: string; receiptsDir: string } | { ok: false; code: string } {
  const stateCheck = verifyExistingPrivateDir(stateDir);
  if (stateCheck !== 'ok') return { ok: false, code: stateCheck === 'missing' ? 'journal-missing' : 'journal-tampered' };
  const txRoot = join(stateDir, TX_DIR_NAME);
  const txCheck = verifyExistingPrivateDir(txRoot);
  if (txCheck !== 'ok') return { ok: false, code: txCheck === 'missing' ? 'journal-missing' : 'journal-tampered' };
  const dbTxDir = join(txRoot, `db-${dbJournalId(dbKey)}`);
  const dbCheck = verifyExistingPrivateDir(dbTxDir);
  if (dbCheck !== 'ok') return { ok: false, code: dbCheck === 'missing' ? 'journal-missing' : 'journal-tampered' };
  return { ok: true, dbTxDir, receiptsDir: join(dbTxDir, RECEIPTS_DIR_NAME) };
}

function sameIntentRecord(a: DurableIntentRecord, b: DurableIntentRecord): boolean {
  return (
    isConsistentTxOperationFacts(a) &&
    isConsistentTxOperationFacts(b) &&
    a.schema === b.schema &&
    a.transactionId === b.transactionId &&
    a.dbId === b.dbId &&
    a.fileDigest === b.fileDigest &&
    a.accountId === b.accountId &&
    a.privilegeSetId === b.privilegeSetId &&
    a.channel === b.channel &&
    a.requestDigest === b.requestDigest &&
    a.planId === b.planId &&
    a.profileId === b.profileId &&
    a.oldGeneration === b.oldGeneration &&
    a.targetGeneration === b.targetGeneration &&
    a.oldSha256 === b.oldSha256 &&
    a.newSha256 === b.newSha256 &&
    a.oldInode.dev === b.oldInode.dev &&
    a.oldInode.ino === b.oldInode.ino &&
    a.oldInode.size === b.oldInode.size &&
    a.stageInode.dev === b.stageInode.dev &&
    a.stageInode.ino === b.stageInode.ino &&
    a.stageInode.size === b.stageInode.size &&
    a.stageBasename === b.stageBasename &&
    a.tableId === b.tableId &&
    a.operation === b.operation &&
    a.recordId === b.recordId &&
    a.expectedRecordModId === b.expectedRecordModId &&
    a.nextRecordModId === b.nextRecordModId &&
    sameRecordVersions(a.recordVersions, b.recordVersions) &&
    a.createdAt === b.createdAt
  );
}

function readAndBindSavedIntent(
  dbTxDir: string,
  expectedDbId: string,
  expectedFileDigest: string,
  expectedIntent: DurableIntentRecord,
):
  | {
      readonly ok: true;
      readonly intent: DurableIntentRecord;
      readonly intentPath: string;
      readonly intentInode: { readonly dev: number; readonly ino: number };
    }
  | { readonly ok: false; readonly code: string } {
  const intentPath = join(dbTxDir, INTENT_FILE_NAME);
  const intentRead = readPrivateTextFile(intentPath);
  if (!intentRead.ok) {
    return { ok: false, code: intentRead.missing ? 'journal-intent-missing' : intentRead.code };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(intentRead.text);
  } catch {
    return { ok: false, code: 'recovery-intent-corrupt' };
  }
  const savedIntent = validateIntentRecord(parsed, expectedDbId, expectedFileDigest);
  if (!savedIntent) {
    return { ok: false, code: 'recovery-intent-corrupt' };
  }
  if (!sameIntentRecord(savedIntent, expectedIntent)) {
    return { ok: false, code: 'journal-intent-mismatch' };
  }
  return { ok: true, intent: savedIntent, intentPath, intentInode: intentRead.inode };
}

function unlinkVerifiedIntent(
  dbTxDir: string,
  intentPath: string,
  intentInode: { readonly dev: number; readonly ino: number },
  failCode: string,
): { ok: true } | { ok: false; code: string } {
  try {
    const st = lstatSync(intentPath);
    if (
      st.isSymbolicLink() ||
      !st.isFile() ||
      st.nlink !== 1 ||
      !uidAllowed(st) ||
      st.dev !== intentInode.dev ||
      st.ino !== intentInode.ino ||
      realpathSync(intentPath) !== intentPath
    ) {
      return { ok: false, code: 'journal-tampered' };
    }
    unlinkSync(intentPath);
    syncDirectory(dbTxDir);
    return { ok: true };
  } catch (err) {
    return { ok: false, code: classifyJournalFsError(err, failCode) };
  }
}

function receiptMatchesIntent(receipt: DurableCommitReceipt, intent: DurableIntentRecord): boolean {
  return (
    isConsistentTxOperationFacts(receipt) &&
    isConsistentTxOperationFacts(intent) &&
    receipt.transactionId === intent.transactionId &&
    receipt.dbId === intent.dbId &&
    receipt.fileDigest === intent.fileDigest &&
    receipt.accountId === intent.accountId &&
    receipt.channel === intent.channel &&
    receipt.requestDigest === intent.requestDigest &&
    receipt.planId === intent.planId &&
    receipt.profileId === intent.profileId &&
    receipt.oldGeneration === intent.oldGeneration &&
    receipt.generation === intent.targetGeneration &&
    receipt.previousSha256 === intent.oldSha256 &&
    receipt.sha256 === intent.newSha256 &&
    receipt.tableId === intent.tableId &&
    receipt.operation === intent.operation &&
    receipt.recordId === intent.recordId &&
    receipt.expectedRecordModId === intent.expectedRecordModId &&
    receipt.nextRecordModId === intent.nextRecordModId &&
    sameRecordVersions(receipt.recordVersions, intent.recordVersions)
  );
}

function auditCommitMatchesIntent(entry: DurableAuditEntry, intent: DurableIntentRecord): boolean {
  return (
    isConsistentTxOperationFacts(entry) &&
    isConsistentTxOperationFacts(intent) &&
    (entry.event === 'commit-applied' || entry.event === 'commit-recovered') &&
    entry.outcome === 'committed' &&
    entry.transactionId === intent.transactionId &&
    entry.dbId === intent.dbId &&
    entry.fileDigest === intent.fileDigest &&
    entry.accountId === intent.accountId &&
    entry.channel === intent.channel &&
    entry.requestDigest === intent.requestDigest &&
    entry.planId === intent.planId &&
    entry.profileId === intent.profileId &&
    entry.oldGeneration === intent.oldGeneration &&
    entry.committedGeneration === intent.targetGeneration &&
    entry.oldSha256 === intent.oldSha256 &&
    entry.newSha256 === intent.newSha256 &&
    entry.tableId === intent.tableId &&
    entry.operation === intent.operation &&
    entry.recordId === intent.recordId &&
    entry.expectedRecordModId === intent.expectedRecordModId &&
    entry.nextRecordModId === intent.nextRecordModId &&
    sameRecordVersions(entry.recordVersions, intent.recordVersions)
  );
}

function receiptMatchesAudit(receipt: DurableCommitReceipt, entry: DurableAuditEntry): boolean {
  return (
    isConsistentTxOperationFacts(receipt) &&
    isConsistentTxOperationFacts(entry) &&
    (entry.event === 'commit-applied' || entry.event === 'commit-recovered') &&
    entry.outcome === 'committed' &&
    receipt.transactionId === entry.transactionId &&
    receipt.dbId === entry.dbId &&
    receipt.fileDigest === entry.fileDigest &&
    receipt.accountId === entry.accountId &&
    receipt.channel === entry.channel &&
    receipt.requestDigest === entry.requestDigest &&
    receipt.planId === entry.planId &&
    receipt.profileId === entry.profileId &&
    receipt.oldGeneration === entry.oldGeneration &&
    receipt.generation === entry.committedGeneration &&
    receipt.previousSha256 === entry.oldSha256 &&
    receipt.sha256 === entry.newSha256 &&
    receipt.tableId === entry.tableId &&
    receipt.operation === entry.operation &&
    receipt.recordId === entry.recordId &&
    receipt.expectedRecordModId === entry.expectedRecordModId &&
    receipt.nextRecordModId === entry.nextRecordModId &&
    sameRecordVersions(receipt.recordVersions, entry.recordVersions)
  );
}

interface LoadedJournalArtifacts {
  readonly dbState: DurableDbState | undefined;
  readonly auditEntries: readonly DurableAuditEntry[];
  readonly receiptsByTxId: ReadonlyMap<string, DurableCommitReceipt>;
  readonly pendingReceiptTempsByTxId: ReadonlyMap<string, PendingTwoLinkInstall>;
}

function loadDatabaseJournalArtifacts(
  dbTxDir: string,
  expectedDbId: string,
  expectedFileDigest: string,
  allowTwoLinkReceipts: boolean,
): { ok: true; artifacts: LoadedJournalArtifacts } | { ok: false; code: string } {
  let dbState: DurableDbState | undefined;
  const stateRead = readPrivateTextFile(join(dbTxDir, STATE_FILE_NAME));
  if (stateRead.ok) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stateRead.text);
    } catch {
      return { ok: false, code: 'journal-state-corrupt' };
    }
    dbState = validateDbStateRecord(parsed, expectedDbId, expectedFileDigest);
    if (!dbState) return { ok: false, code: 'journal-state-corrupt' };
  } else if (!stateRead.missing) {
    return { ok: false, code: stateRead.code };
  }

  const auditRead = readAndValidateAudit(dbTxDir, expectedDbId, expectedFileDigest);
  if (!auditRead.ok) return { ok: false, code: auditRead.code };

  const receiptsByTxId = new Map<string, DurableCommitReceipt>();
  const pendingReceiptTempsByTxId = new Map<string, PendingTwoLinkInstall>();
  const receiptsDir = join(dbTxDir, RECEIPTS_DIR_NAME);
  const receiptsDirCheck = verifyExistingPrivateDir(receiptsDir);
  if (receiptsDirCheck === 'tampered') {
    return { ok: false, code: 'journal-tampered' };
  }
  if (receiptsDirCheck === 'ok') {
    let entries: string[];
    try {
      entries = readdirSync(receiptsDir);
    } catch {
      return { ok: false, code: 'journal-read-failed' };
    }
    for (const name of entries) {
      if (name.startsWith('.tmp-')) continue;
      const m = RECEIPT_FILE_RE.exec(name);
      if (!m) continue;
      let text: string;
      let pendingTemp: PendingTwoLinkInstall | undefined;
      if (allowTwoLinkReceipts) {
        const inspected = inspectRecoverableFile(receiptsDir, name);
        if (inspected.status === 'missing') continue;
        if (inspected.status === 'tampered') return { ok: false, code: inspected.code };
        text = inspected.text;
        pendingTemp = inspected.pendingTemp;
      } else {
        const rRead = readPrivateTextFile(join(receiptsDir, name));
        if (!rRead.ok) return { ok: false, code: rRead.code };
        text = rRead.text;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ok: false, code: 'journal-receipt-corrupt' };
      }
      const rec = validateReceiptRecord(parsed, expectedDbId, expectedFileDigest, m[1]);
      if (!rec) return { ok: false, code: 'journal-receipt-corrupt' };
      if (receiptsByTxId.has(rec.transactionId)) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
      receiptsByTxId.set(rec.transactionId, rec);
      if (pendingTemp) {
        pendingReceiptTempsByTxId.set(rec.transactionId, pendingTemp);
      }
    }
  }

  return {
    ok: true,
    artifacts: {
      dbState,
      auditEntries: auditRead.entries,
      receiptsByTxId,
      pendingReceiptTempsByTxId,
    },
  };
}

interface ReconciledJournal {
  readonly watermark: number;
  readonly latestHistoricalCommit?: DurableCommitReceipt;
  readonly receiptsByTxId: ReadonlyMap<string, DurableCommitReceipt>;
  readonly commitAuditByTxId: ReadonlyMap<string, DurableAuditEntry>;
  readonly pendingReceiptTemp?: PendingTwoLinkInstall;
}

function reconcileJournalRecords(
  artifacts: LoadedJournalArtifacts,
  activeNewIntent?: DurableIntentRecord,
): { ok: true; reconciled: ReconciledJournal } | { ok: false; code: string } {
  const { dbState, auditEntries, receiptsByTxId, pendingReceiptTempsByTxId } = artifacts;
  const pendingTxId = activeNewIntent?.transactionId;

  for (const txId of pendingReceiptTempsByTxId.keys()) {
    if (txId !== pendingTxId) {
      return { ok: false, code: 'journal-tampered' };
    }
  }

  const commitAuditByTxId = new Map<string, DurableAuditEntry>();
  const commitAuditByGen = new Map<number, DurableAuditEntry>();
  let prevCommittedGen = 0;
  let prevCommittedSha = '';

  for (const entry of auditEntries) {
    if (entry.event === 'intent-abandoned') {
      if (commitAuditByTxId.has(entry.transactionId)) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
      continue;
    }
    if (entry.committedGeneration === null) {
      return { ok: false, code: 'journal-audit-corrupt' };
    }
    if (commitAuditByTxId.has(entry.transactionId)) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    if (commitAuditByGen.has(entry.committedGeneration)) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    if (entry.committedGeneration <= prevCommittedGen) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    if (prevCommittedGen > 0) {
      if (entry.oldGeneration < prevCommittedGen) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
      if (entry.oldGeneration === prevCommittedGen && entry.oldSha256 !== prevCommittedSha) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
    }
    commitAuditByTxId.set(entry.transactionId, entry);
    commitAuditByGen.set(entry.committedGeneration, entry);
    prevCommittedGen = entry.committedGeneration;
    prevCommittedSha = entry.newSha256;
  }

  const receiptByGen = new Map<number, DurableCommitReceipt>();
  for (const [txId, receipt] of receiptsByTxId) {
    if (receiptByGen.has(receipt.generation)) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    receiptByGen.set(receipt.generation, receipt);

    const audit = commitAuditByTxId.get(txId);
    if (audit !== undefined) {
      if (!receiptMatchesAudit(receipt, audit)) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
    } else if (!activeNewIntent || txId !== activeNewIntent.transactionId || !receiptMatchesIntent(receipt, activeNewIntent)) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
  }

  for (const [txId, audit] of commitAuditByTxId) {
    const receipt = receiptsByTxId.get(txId);
    if (receipt === undefined) {
      if (!activeNewIntent || txId !== activeNewIntent.transactionId || !auditCommitMatchesIntent(audit, activeNewIntent)) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
    }
  }

  let latestHistoricalCommit: DurableCommitReceipt | undefined;
  for (const [txId, receipt] of receiptsByTxId) {
    if (txId === pendingTxId) continue;
    if (!latestHistoricalCommit || receipt.generation > latestHistoricalCommit.generation) {
      latestHistoricalCommit = receipt;
    }
  }

  if (activeNewIntent) {
    const existingPendingReceipt = receiptsByTxId.get(activeNewIntent.transactionId);
    if (existingPendingReceipt && !receiptMatchesIntent(existingPendingReceipt, activeNewIntent)) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    const existingPendingAudit = commitAuditByTxId.get(activeNewIntent.transactionId);
    if (existingPendingAudit && !auditCommitMatchesIntent(existingPendingAudit, activeNewIntent)) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    if (latestHistoricalCommit) {
      if (activeNewIntent.targetGeneration <= latestHistoricalCommit.generation) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
      if (activeNewIntent.oldGeneration < latestHistoricalCommit.generation) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
      if (
        activeNewIntent.oldGeneration === latestHistoricalCommit.generation &&
        activeNewIntent.oldSha256 !== latestHistoricalCommit.sha256
      ) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
    }
    if (dbState !== undefined) {
      if (dbState.lastTransactionId === activeNewIntent.transactionId) {
        if (
          dbState.lastGeneration !== activeNewIntent.targetGeneration ||
          dbState.lastCommittedSha256 !== activeNewIntent.newSha256 ||
          !existingPendingReceipt ||
          !existingPendingAudit
        ) {
          return { ok: false, code: 'recovery-conflicting-evidence' };
        }
      } else if (latestHistoricalCommit) {
        if (
          dbState.lastTransactionId !== latestHistoricalCommit.transactionId ||
          dbState.lastGeneration !== latestHistoricalCommit.generation ||
          dbState.lastCommittedSha256 !== latestHistoricalCommit.sha256
        ) {
          return { ok: false, code: 'recovery-conflicting-evidence' };
        }
      } else {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
    } else if (latestHistoricalCommit) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }

    const watermark = Math.max(latestHistoricalCommit?.generation ?? 0, dbState?.lastGeneration ?? 0);
    return {
      ok: true,
      reconciled: {
        watermark,
        latestHistoricalCommit,
        receiptsByTxId,
        commitAuditByTxId,
        pendingReceiptTemp: pendingReceiptTempsByTxId.get(activeNewIntent.transactionId),
      },
    };
  }

  if (!latestHistoricalCommit) {
    if (dbState !== undefined) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    return {
      ok: true,
      reconciled: {
        watermark: 0,
        receiptsByTxId,
        commitAuditByTxId,
      },
    };
  }

  if (
    !dbState ||
    dbState.lastTransactionId !== latestHistoricalCommit.transactionId ||
    dbState.lastGeneration !== latestHistoricalCommit.generation ||
    dbState.lastCommittedSha256 !== latestHistoricalCommit.sha256
  ) {
    return { ok: false, code: 'recovery-conflicting-evidence' };
  }

  return {
    ok: true,
    reconciled: {
      watermark: latestHistoricalCommit.generation,
      latestHistoricalCommit,
      receiptsByTxId,
      commitAuditByTxId,
    },
  };
}

export function lookupDurableReceipt(
  stateDir: string,
  dbKey: string,
  configuredFile: string,
  transactionId: string,
): ReceiptLookupResult {
  if (!TX_ID_RE.test(transactionId)) {
    return { status: 'corrupt', code: 'invalid-transaction-id', quarantine: false };
  }
  const txRoot = join(stateDir, TX_DIR_NAME);
  const txRootCheck = verifyExistingPrivateDir(txRoot);
  if (txRootCheck === 'missing') return { status: 'absent' };
  if (txRootCheck === 'tampered') return { status: 'corrupt', code: 'journal-tampered', quarantine: true };

  const expectedDbId = dbJournalId(dbKey);
  const expectedFileDigest = configuredFileDigest(configuredFile);
  const dbTxDir = join(txRoot, `db-${expectedDbId}`);
  const dbDirCheck = verifyExistingPrivateDir(dbTxDir);
  if (dbDirCheck === 'missing') return { status: 'absent' };
  if (dbDirCheck === 'tampered') return { status: 'corrupt', code: 'journal-tampered', quarantine: true };

  const intentCheck = verifyExistingRegularPrivateFile(join(dbTxDir, INTENT_FILE_NAME));
  if (intentCheck !== 'missing') {
    return {
      status: 'corrupt',
      code: intentCheck === 'ok' ? 'journal-intent-already-exists' : 'journal-tampered',
      quarantine: true,
    };
  }

  const loaded = loadDatabaseJournalArtifacts(dbTxDir, expectedDbId, expectedFileDigest, false);
  if (!loaded.ok) {
    return { status: 'corrupt', code: loaded.code, quarantine: true };
  }
  const rec = reconcileJournalRecords(loaded.artifacts);
  if (!rec.ok) {
    return { status: 'corrupt', code: rec.code, quarantine: true };
  }

  const found = rec.reconciled.receiptsByTxId.get(transactionId);
  if (!found) {
    return { status: 'absent' };
  }
  return { status: 'found', receipt: found };
}

export function writeDurableIntent(
  stateDir: string,
  dbKey: string,
  configuredFile: string,
  intent: DurableIntentRecord,
  authority: unknown,
): WriteAtomicOutcome {
  if (!requireHostJournalAuthority(authority)) {
    return { ok: false, code: 'journal-authority-denied' };
  }
  if (
    typeof stateDir !== 'string' ||
    stateDir.length === 0 ||
    typeof dbKey !== 'string' ||
    dbKey.length === 0 ||
    typeof configuredFile !== 'string' ||
    configuredFile.length === 0
  ) {
    return { ok: false, code: 'journal-intent-invalid' };
  }
  const validated = validateIntentRecord(intent, dbJournalId(dbKey), configuredFileDigest(configuredFile));
  if (!validated) return { ok: false, code: 'journal-intent-invalid' };
  const dirs = ensureDatabaseJournalDirs(stateDir, dbKey);
  if (!dirs.ok) return dirs;
  const intentCheck = verifyExistingRegularPrivateFile(join(dirs.dbTxDir, INTENT_FILE_NAME));
  if (intentCheck !== 'missing') {
    return { ok: false, code: intentCheck === 'ok' ? 'journal-intent-already-exists' : 'journal-tampered' };
  }
  const content = `${JSON.stringify(validated)}\n`;
  return writeExclusiveAtomicFile(dirs.dbTxDir, INTENT_FILE_NAME, content, 'create-only');
}

export function abandonDurableIntent(
  stateDir: string,
  dbKey: string,
  configuredFile: string,
  intent: DurableIntentRecord,
  stageDisposition: 'removed' | 'already-absent' | 'preserved-unowned' | 'cleanup-failed',
  reason: string,
  authority: unknown,
): { ok: true } | { ok: false; code: string } {
  if (!requireHostJournalAuthority(authority)) {
    return { ok: false, code: 'journal-authority-denied' };
  }
  if (
    typeof stateDir !== 'string' ||
    stateDir.length === 0 ||
    typeof dbKey !== 'string' ||
    dbKey.length === 0 ||
    typeof configuredFile !== 'string' ||
    configuredFile.length === 0 ||
    typeof reason !== 'string'
  ) {
    return { ok: false, code: 'journal-intent-invalid' };
  }
  const expectedDbId = dbJournalId(dbKey);
  const expectedFileDigest = configuredFileDigest(configuredFile);
  const expectedIntent = validateIntentRecord(intent, expectedDbId, expectedFileDigest);
  if (!expectedIntent) return { ok: false, code: 'journal-intent-invalid' };
  const dirs = verifyExistingDatabaseJournalDir(stateDir, dbKey);
  if (!dirs.ok) return dirs;
  const bound = readAndBindSavedIntent(dirs.dbTxDir, expectedDbId, expectedFileDigest, expectedIntent);
  if (!bound.ok) return bound;
  const savedIntent = bound.intent;
  const auditEntry: DurableAuditEntry = {
    schema: 'fmr-p6-audit/v1',
    ts: new Date().toISOString(),
    event: 'intent-abandoned',
    dbId: savedIntent.dbId,
    fileDigest: savedIntent.fileDigest,
    transactionId: savedIntent.transactionId,
    planId: savedIntent.planId,
    profileId: savedIntent.profileId,
    accountId: savedIntent.accountId,
    channel: savedIntent.channel,
    requestDigest: savedIntent.requestDigest,
    oldGeneration: savedIntent.oldGeneration,
    committedGeneration: null,
    oldSha256: savedIntent.oldSha256,
    newSha256: savedIntent.newSha256,
    tableId: savedIntent.tableId,
    operation: savedIntent.operation,
    recordId: savedIntent.recordId,
    expectedRecordModId: savedIntent.expectedRecordModId,
    nextRecordModId: savedIntent.nextRecordModId,
    recordVersions: savedIntent.recordVersions,
    outcome: 'abandoned',
    stageDisposition,
    reason: reason.slice(0, 120),
  };
  const auditRes = appendDurableAuditEntry(dirs.dbTxDir, savedIntent.dbId, savedIntent.fileDigest, auditEntry);
  if (!auditRes.ok) return auditRes;
  return unlinkVerifiedIntent(dirs.dbTxDir, bound.intentPath, bound.intentInode, 'journal-intent-cleanup-failed');
}

export function finalizeDurableCommit(
  params: FinalizeCommitParams,
  authority: unknown,
): { ok: true; receipt: DurableCommitReceipt } | { ok: false; code: string } {
  if (!requireHostJournalAuthority(authority)) {
    return { ok: false, code: 'journal-authority-denied' };
  }
  if (
    !params ||
    typeof params !== 'object' ||
    typeof params.stateDir !== 'string' ||
    params.stateDir.length === 0 ||
    typeof params.dbKey !== 'string' ||
    params.dbKey.length === 0 ||
    typeof params.configuredFile !== 'string' ||
    params.configuredFile.length === 0 ||
    typeof params.targetPath !== 'string' ||
    params.targetPath.length === 0 ||
    typeof params.inputFd !== 'number' ||
    !Number.isSafeInteger(params.inputFd) ||
    params.inputFd < 0 ||
    typeof params.recovered !== 'boolean'
  ) {
    return { ok: false, code: 'journal-intent-invalid' };
  }
  const expectedDbId = dbJournalId(params.dbKey);
  const expectedFileDigest = configuredFileDigest(params.configuredFile);
  const expectedIntent = validateIntentRecord(params.intent, expectedDbId, expectedFileDigest);
  if (!expectedIntent) {
    return { ok: false, code: 'journal-intent-invalid' };
  }

  const dirs = verifyExistingDatabaseJournalDir(params.stateDir, params.dbKey);
  if (!dirs.ok) return dirs;

  const bound = readAndBindSavedIntent(dirs.dbTxDir, expectedDbId, expectedFileDigest, expectedIntent);
  if (!bound.ok) return bound;
  const savedIntent = bound.intent;

  const actual = readLockedInputPositional(params.inputFd, params.targetPath);
  if (!actual.ok) {
    return { ok: false, code: 'post-rename-identity-mismatch' };
  }
  if (
    actual.stat.dev !== savedIntent.stageInode.dev ||
    actual.stat.ino !== savedIntent.stageInode.ino ||
    actual.stat.size !== savedIntent.stageInode.size
  ) {
    return { ok: false, code: 'post-rename-identity-mismatch' };
  }
  if (actual.sha256 !== savedIntent.newSha256) {
    return { ok: false, code: 'post-rename-digest-mismatch' };
  }

  const preLoad = loadDatabaseJournalArtifacts(dirs.dbTxDir, savedIntent.dbId, savedIntent.fileDigest, false);
  if (!preLoad.ok) return preLoad;
  const preRec = reconcileJournalRecords(preLoad.artifacts, savedIntent);
  if (!preRec.ok) return preRec;

  const txHash = txReceiptHash(savedIntent.transactionId);
  const receiptFileName = `tx-${txHash}.json`;
  const existingReceipt = preRec.reconciled.receiptsByTxId.get(savedIntent.transactionId);

  let receipt: DurableCommitReceipt;
  if (existingReceipt) {
    receipt = existingReceipt;
  } else {
    const ensureReceipts = ensurePrivateDir(dirs.receiptsDir);
    if (!ensureReceipts.ok) return ensureReceipts;
    receipt = Object.freeze({
      schema: 'fmr-p6-receipt/v1' as const,
      transactionId: savedIntent.transactionId,
      dbId: savedIntent.dbId,
      fileDigest: savedIntent.fileDigest,
      accountId: savedIntent.accountId,
      channel: savedIntent.channel,
      requestDigest: savedIntent.requestDigest,
      planId: savedIntent.planId,
      profileId: savedIntent.profileId,
      oldGeneration: savedIntent.oldGeneration,
      generation: savedIntent.targetGeneration,
      previousSha256: savedIntent.oldSha256,
      sha256: savedIntent.newSha256,
      tableId: savedIntent.tableId,
      operation: savedIntent.operation,
      recordId: savedIntent.recordId,
      expectedRecordModId: savedIntent.expectedRecordModId,
      nextRecordModId: savedIntent.nextRecordModId,
      recordVersions: savedIntent.recordVersions,
      ...(savedIntent.designResults ? { designResults: savedIntent.designResults } : {}),
      ...(savedIntent.designHandles ? { designHandles: savedIntent.designHandles } : {}),
      committedAt: new Date().toISOString(),
      recovered: params.recovered,
    });
    const writeReceiptRes = writeExclusiveAtomicFile(
      dirs.receiptsDir,
      receiptFileName,
      `${JSON.stringify(receipt)}\n`,
      'create-only',
    );
    if (!writeReceiptRes.ok) {
      return { ok: false, code: writeReceiptRes.code === 'journal-write-failed' ? 'post-rename-receipt-failed' : writeReceiptRes.code };
    }
  }

  const existingAudit = preRec.reconciled.commitAuditByTxId.get(savedIntent.transactionId);
  if (!existingAudit) {
    const auditEntry: DurableAuditEntry = {
      schema: 'fmr-p6-audit/v1',
      ts: new Date().toISOString(),
      event: params.recovered ? 'commit-recovered' : 'commit-applied',
      dbId: savedIntent.dbId,
      fileDigest: savedIntent.fileDigest,
      transactionId: savedIntent.transactionId,
      planId: savedIntent.planId,
      profileId: savedIntent.profileId,
      accountId: savedIntent.accountId,
      channel: savedIntent.channel,
      requestDigest: savedIntent.requestDigest,
      oldGeneration: savedIntent.oldGeneration,
      committedGeneration: savedIntent.targetGeneration,
      oldSha256: savedIntent.oldSha256,
      newSha256: savedIntent.newSha256,
      tableId: savedIntent.tableId,
      operation: savedIntent.operation,
      recordId: savedIntent.recordId,
      expectedRecordModId: savedIntent.expectedRecordModId,
      nextRecordModId: savedIntent.nextRecordModId,
      recordVersions: savedIntent.recordVersions,
      outcome: 'committed',
    };
    const appendRes = appendDurableAuditEntry(dirs.dbTxDir, savedIntent.dbId, savedIntent.fileDigest, auditEntry);
    if (!appendRes.ok) return appendRes;
  }

  const nextState: DurableDbState = {
    schema: 'fmr-p6-db-state/v1',
    dbId: savedIntent.dbId,
    fileDigest: savedIntent.fileDigest,
    lastGeneration: Math.max(preRec.reconciled.watermark, savedIntent.targetGeneration),
    lastCommittedSha256: savedIntent.newSha256,
    lastTransactionId: savedIntent.transactionId,
    updatedAt: new Date().toISOString(),
  };
  const writeStateRes = writeExclusiveAtomicFile(
    dirs.dbTxDir,
    STATE_FILE_NAME,
    `${JSON.stringify(nextState)}\n`,
    'replace',
  );
  if (!writeStateRes.ok) {
    return { ok: false, code: writeStateRes.code === 'journal-write-failed' ? 'post-rename-state-failed' : writeStateRes.code };
  }

  const unlinkRes = unlinkVerifiedIntent(
    dirs.dbTxDir,
    bound.intentPath,
    bound.intentInode,
    'post-rename-intent-finalize-failed',
  );
  if (!unlinkRes.ok) return unlinkRes;
  return { ok: true, receipt };
}

function readLockedInputPositional(
  inputFd: number,
  targetPath: string,
): { ok: true; bytes: Buffer; sha256: string; stat: Stats } | { ok: false; code: string } {
  try {
    const beforeSt = fstatSync(inputFd);
    const diskBefore = lstatSync(targetPath);
    if (
      !beforeSt.isFile() ||
      beforeSt.nlink !== 1 ||
      diskBefore.isSymbolicLink() ||
      !diskBefore.isFile() ||
      diskBefore.nlink !== 1 ||
      diskBefore.dev !== beforeSt.dev ||
      diskBefore.ino !== beforeSt.ino ||
      realpathSync(targetPath) !== targetPath
    ) {
      return { ok: false, code: 'recovery-input-changed' };
    }
    const size = beforeSt.size;
    if (!Number.isSafeInteger(size) || size <= 0) {
      return { ok: false, code: 'recovery-invalid-file' };
    }
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const got = readSync(inputFd, bytes, offset, size - offset, offset);
      if (got <= 0) return { ok: false, code: 'recovery-input-changed' };
      offset += got;
    }
    const probe = Buffer.allocUnsafe(1);
    if (readSync(inputFd, probe, 0, 1, size) !== 0) {
      return { ok: false, code: 'recovery-input-changed' };
    }
    const afterSt = fstatSync(inputFd);
    const diskAfter = lstatSync(targetPath);
    if (
      afterSt.dev !== beforeSt.dev ||
      afterSt.ino !== beforeSt.ino ||
      afterSt.size !== beforeSt.size ||
      afterSt.mtimeMs !== beforeSt.mtimeMs ||
      afterSt.ctimeMs !== beforeSt.ctimeMs ||
      diskAfter.isSymbolicLink() ||
      diskAfter.dev !== beforeSt.dev ||
      diskAfter.ino !== beforeSt.ino
    ) {
      return { ok: false, code: 'recovery-input-changed' };
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return { ok: true, bytes, sha256, stat: afterSt };
  } catch {
    return { ok: false, code: 'recovery-read-failed' };
  }
}

function cleanupProvenOwnedStageFile(
  parentDir: string,
  parentId: { readonly dev: number; readonly ino: number },
  stageBasename: string,
  stageInode: DurableInodeRef,
): 'removed' | 'already-absent' | 'preserved-unowned' | 'cleanup-failed' {
  if (!STAGE_BASENAME_RE.test(stageBasename)) {
    return 'preserved-unowned';
  }
  let parentSt: Stats;
  try {
    parentSt = lstatSync(parentDir);
    if (
      parentSt.isSymbolicLink() ||
      !parentSt.isDirectory() ||
      parentSt.dev !== parentId.dev ||
      parentSt.ino !== parentId.ino ||
      realpathSync(parentDir) !== parentDir
    ) {
      return 'preserved-unowned';
    }
  } catch {
    return 'preserved-unowned';
  }
  const stagePath = join(parentDir, stageBasename);
  let st: Stats;
  try {
    st = lstatSync(stagePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return 'already-absent';
    }
    return 'preserved-unowned';
  }
  if (
    st.isSymbolicLink() ||
    !st.isFile() ||
    st.nlink !== 1 ||
    !uidAllowed(st) ||
    st.dev !== parentId.dev ||
    st.dev !== stageInode.dev ||
    st.ino !== stageInode.ino
  ) {
    return 'preserved-unowned';
  }
  try {
    unlinkSync(stagePath);
    syncDirectory(parentDir);
    return 'removed';
  } catch {
    return 'cleanup-failed';
  }
}

function validateRecoveredNativeBytes(bytes: Buffer, earKey?: string): boolean {
  try {
    const src = bufferSource(bytes);
    const enc = encryptionInfo(src).encrypted;
    if (enc && earKey === undefined) return false;
    const db = new FmpDatabase(src, enc ? earKey : undefined);
    void db.schema;
    const plain = enc ? unwrapEarForWrite(bytes, earKey).plainBytes : bytes;
    if (checkTree(plain).length > 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function recoverDatabase(params: RecoveryParams, authority: unknown): RecoveryResult {
  if (!requireHostJournalAuthority(authority)) {
    return { ok: false, code: 'journal-authority-denied' };
  }
  if (
    !params ||
    typeof params !== 'object' ||
    typeof params.stateDir !== 'string' ||
    params.stateDir.length === 0 ||
    typeof params.dbKey !== 'string' ||
    params.dbKey.length === 0 ||
    typeof params.configuredFile !== 'string' ||
    params.configuredFile.length === 0 ||
    typeof params.targetPath !== 'string' ||
    params.targetPath.length === 0 ||
    typeof params.parentDir !== 'string' ||
    params.parentDir.length === 0 ||
    !params.parentId ||
    typeof params.parentId !== 'object' ||
    typeof params.inputFd !== 'number' ||
    !Number.isSafeInteger(params.inputFd) ||
    params.inputFd < 0
  ) {
    return { ok: false, code: 'recovery-invalid-file' };
  }
  const txRoot = join(params.stateDir, TX_DIR_NAME);
  const txRootCheck = verifyExistingPrivateDir(txRoot);
  if (txRootCheck === 'missing') {
    return { ok: true, hasJournal: false, minGenerationSeq: 0, matchedCommittedSha: false };
  }
  if (txRootCheck === 'tampered') {
    return { ok: false, code: 'journal-tampered' };
  }

  const expectedDbId = dbJournalId(params.dbKey);
  const expectedFileDigest = configuredFileDigest(params.configuredFile);
  const dbTxDir = join(txRoot, `db-${expectedDbId}`);
  const dbDirCheck = verifyExistingPrivateDir(dbTxDir);
  if (dbDirCheck === 'missing') {
    return { ok: true, hasJournal: false, minGenerationSeq: 0, matchedCommittedSha: false };
  }
  if (dbDirCheck === 'tampered') {
    return { ok: false, code: 'journal-tampered' };
  }

  const intentInspect = inspectRecoverableFile(dbTxDir, INTENT_FILE_NAME);
  if (intentInspect.status === 'tampered') {
    return { ok: false, code: intentInspect.code };
  }

  const loaded = loadDatabaseJournalArtifacts(
    dbTxDir,
    expectedDbId,
    expectedFileDigest,
    intentInspect.status === 'ok',
  );
  if (!loaded.ok) {
    return { ok: false, code: loaded.code };
  }

  if (intentInspect.status === 'missing') {
    const rec = reconcileJournalRecords(loaded.artifacts);
    if (!rec.ok) return { ok: false, code: rec.code };
    const dbState = loaded.artifacts.dbState;
    if (dbState !== undefined) {
      const actual = readLockedInputPositional(params.inputFd, params.targetPath);
      if (!actual.ok) return actual;
      const matched =
        actual.sha256 === dbState.lastCommittedSha256 && rec.reconciled.watermark === dbState.lastGeneration;
      return {
        ok: true,
        hasJournal: true,
        minGenerationSeq: rec.reconciled.watermark,
        matchedCommittedSha: matched,
      };
    }
    return {
      ok: true,
      hasJournal: true,
      minGenerationSeq: rec.reconciled.watermark,
      matchedCommittedSha: false,
    };
  }

  let parsedIntent: unknown;
  try {
    parsedIntent = JSON.parse(intentInspect.text);
  } catch {
    return { ok: false, code: 'recovery-intent-corrupt' };
  }
  const intent = validateIntentRecord(parsedIntent, expectedDbId, expectedFileDigest);
  if (!intent) {
    return { ok: false, code: 'recovery-intent-corrupt' };
  }

  const actual = readLockedInputPositional(params.inputFd, params.targetPath);
  if (!actual.ok) return actual;

  if (actual.sha256 === intent.oldSha256) {
    if (
      actual.stat.dev !== intent.oldInode.dev ||
      actual.stat.ino !== intent.oldInode.ino ||
      actual.stat.size !== intent.oldInode.size
    ) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    const rec = reconcileJournalRecords(loaded.artifacts);
    if (!rec.ok) return { ok: false, code: rec.code };
    if (
      rec.reconciled.receiptsByTxId.has(intent.transactionId) ||
      rec.reconciled.commitAuditByTxId.has(intent.transactionId)
    ) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    if (intent.targetGeneration <= rec.reconciled.watermark) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    const latestHist = rec.reconciled.latestHistoricalCommit;
    if (latestHist) {
      if (intent.oldGeneration < latestHist.generation) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
      if (intent.oldGeneration === latestHist.generation && intent.oldSha256 !== latestHist.sha256) {
        return { ok: false, code: 'recovery-conflicting-evidence' };
      }
    }
    if (intentInspect.pendingTemp) {
      const unlinkIntentTmp = completeInterruptedTempUnlink(intentInspect.pendingTemp);
      if (!unlinkIntentTmp.ok) return unlinkIntentTmp;
    }
    const stageDisposition = cleanupProvenOwnedStageFile(
      params.parentDir,
      params.parentId,
      intent.stageBasename,
      intent.stageInode,
    );
    const abandonRes = abandonDurableIntent(
      params.stateDir,
      params.dbKey,
      params.configuredFile,
      intent,
      stageDisposition,
      'recovery-old-file-preserved',
      authority,
    );
    if (!abandonRes.ok) return abandonRes;
    const dbState = loaded.artifacts.dbState;
    const matched =
      dbState !== undefined &&
      actual.sha256 === dbState.lastCommittedSha256 &&
      rec.reconciled.watermark === dbState.lastGeneration;
    return {
      ok: true,
      hasJournal: true,
      minGenerationSeq: rec.reconciled.watermark,
      matchedCommittedSha: matched,
      recoveryOutcome: 'abandoned-old',
      transactionId: intent.transactionId,
      stageDisposition,
    };
  }

  if (actual.sha256 === intent.newSha256) {
    if (
      actual.stat.dev !== intent.stageInode.dev ||
      actual.stat.ino !== intent.stageInode.ino ||
      actual.stat.size !== intent.stageInode.size
    ) {
      return { ok: false, code: 'recovery-conflicting-evidence' };
    }
    const rec = reconcileJournalRecords(loaded.artifacts, intent);
    if (!rec.ok) return { ok: false, code: rec.code };
    if (!validateRecoveredNativeBytes(actual.bytes, params.earKey)) {
      return { ok: false, code: 'recovery-native-invalid' };
    }
    if (intentInspect.pendingTemp) {
      const unlinkIntentTmp = completeInterruptedTempUnlink(intentInspect.pendingTemp);
      if (!unlinkIntentTmp.ok) return unlinkIntentTmp;
    }
    if (rec.reconciled.pendingReceiptTemp) {
      const unlinkReceiptTmp = completeInterruptedTempUnlink(rec.reconciled.pendingReceiptTemp);
      if (!unlinkReceiptTmp.ok) return unlinkReceiptTmp;
    }
    try {
      syncDirectory(params.parentDir);
    } catch (err) {
      return { ok: false, code: classifyJournalFsError(err, 'recovery-sync-failed') };
    }
    const fin = finalizeDurableCommit(
      {
        stateDir: params.stateDir,
        dbKey: params.dbKey,
        configuredFile: params.configuredFile,
        targetPath: params.targetPath,
        inputFd: params.inputFd,
        intent,
        recovered: true,
      },
      authority,
    );
    if (!fin.ok) return fin;
    return {
      ok: true,
      hasJournal: true,
      minGenerationSeq: intent.targetGeneration,
      matchedCommittedSha: true,
      expectedSha256: intent.newSha256,
      recoveryOutcome: 'completed-new',
      transactionId: intent.transactionId,
      recoveredGeneration: intent.targetGeneration,
    };
  }

  return { ok: false, code: 'recovery-digest-mismatch' };
}
