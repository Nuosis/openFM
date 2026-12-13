import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';

const O_EXLOCK = 0x20;
const STAGE_PREFIX = '.fmr-stage-';
const STAGE_SUFFIX = '.tmp';
const GEN_CLEANUP_RE = /^gen-.*\.fmp12$/;
const READBACK_CHUNK_BYTES = 65536;

export interface StageCandidateParams {
  readonly parentDir: string;
  readonly expectedParentId: { readonly dev: number; readonly ino: number };
  readonly expectedSourceDev: number;
  readonly candidate: Buffer;
  readonly expectedCandidateSha256: string;
}

export interface StagedCandidateHandle {
  readonly publicationGate: 'closed';
  readonly size: number;
  readonly sha256: string;
  readonly verified: {
    readonly sameDevice: true;
    readonly regularSingleLink: true;
    readonly mode0600: true;
    readonly synced: true;
    readonly readbackExact: true;
  };
}

export interface StageDiscardResult {
  readonly cleaned: boolean;
  readonly code?: string;
}

export type StageCandidateOutcome =
  | {
      readonly ok: true;
      readonly handle: StagedCandidateHandle;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly stageCleaned: boolean;
      readonly cleanupCode?: string;
    };

interface InternalStagedState {
  fd: number | undefined;
  readonly stagePath: string;
  readonly parentDir: string;
  readonly expectedParentId: { readonly dev: number; readonly ino: number };
  readonly expectedSourceDev: number;
  owned?: { readonly dev: number; readonly ino: number };
  readonly expectedSize: number;
  readonly expectedSha256: string;
  disposed: boolean;
  cleanupOk: boolean;
  cleanupCode?: string;
}

const STAGE_REGISTRY = new WeakMap<StagedCandidateHandle, InternalStagedState>();

function classifyFsError(err: unknown, fallback: string): string {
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

function uidAllowed(st: Stats): boolean {
  return typeof process.getuid !== 'function' || st.uid === process.getuid();
}

function verifyParentDirectory(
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

function discardInternalState(state: InternalStagedState): StageDiscardResult {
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
          !uidAllowed(diskSt) ||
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

function generateReservedStageName(): string {
  const name = `${STAGE_PREFIX}${randomBytes(16).toString('hex')}${STAGE_SUFFIX}`;
  if (!name.startsWith('.fmr-') || GEN_CLEANUP_RE.test(name)) {
    throw new Error('invalid-stage-name');
  }
  return name;
}

export function stageCandidateFile(params: StageCandidateParams): StageCandidateOutcome {
  if (process.platform !== 'darwin') {
    return { ok: false, code: 'unsupported-platform', stageCleaned: true };
  }
  let parentDir: string;
  let expectedParentDev: number;
  let expectedParentIno: number;
  let expectedSourceDev: number;
  let candidate: Buffer;
  let expectedCandidateSha256: string;
  let expectedSize: number;
  try {
    if (!params || typeof params !== 'object') {
      return { ok: false, code: 'invalid-stage-params', stageCleaned: true };
    }
    parentDir = params.parentDir;
    const rawParentId = params.expectedParentId;
    if (!rawParentId || typeof rawParentId !== 'object') {
      return { ok: false, code: 'invalid-stage-params', stageCleaned: true };
    }
    expectedParentDev = rawParentId.dev;
    expectedParentIno = rawParentId.ino;
    expectedSourceDev = params.expectedSourceDev;
    candidate = params.candidate;
    expectedCandidateSha256 = params.expectedCandidateSha256;
    if (!Buffer.isBuffer(candidate) || candidate.length === 0) {
      return { ok: false, code: 'invalid-candidate-buffer', stageCleaned: true };
    }
    expectedSize = candidate.length;
    if (
      typeof parentDir !== 'string' ||
      parentDir.length === 0 ||
      typeof expectedParentDev !== 'number' ||
      !Number.isFinite(expectedParentDev) ||
      typeof expectedParentIno !== 'number' ||
      !Number.isFinite(expectedParentIno) ||
      typeof expectedSourceDev !== 'number' ||
      !Number.isFinite(expectedSourceDev) ||
      typeof expectedCandidateSha256 !== 'string' ||
      expectedCandidateSha256.length === 0
    ) {
      return { ok: false, code: 'invalid-stage-params', stageCleaned: true };
    }
  } catch {
    return { ok: false, code: 'invalid-stage-params', stageCleaned: true };
  }

  const expectedParentId = Object.freeze({ dev: expectedParentDev, ino: expectedParentIno });

  let candidateHash: string;
  try {
    candidateHash = createHash('sha256').update(candidate).digest('hex');
  } catch {
    return { ok: false, code: 'stage-hash-failed', stageCleaned: true };
  }
  if (candidateHash !== expectedCandidateSha256) {
    return { ok: false, code: 'candidate-digest-mismatch', stageCleaned: true };
  }
  if (!verifyParentDirectory(parentDir, expectedParentId, expectedSourceDev)) {
    return { ok: false, code: 'parent-directory-changed', stageCleaned: true };
  }

  let stageName: string;
  try {
    stageName = generateReservedStageName();
  } catch {
    return { ok: false, code: 'stage-name-generation-failed', stageCleaned: true };
  }
  const stagePath = join(parentDir, stageName);

  const state: InternalStagedState = {
    fd: undefined,
    stagePath,
    parentDir,
    expectedParentId,
    expectedSourceDev,
    expectedSize,
    expectedSha256: expectedCandidateSha256,
    disposed: false,
    cleanupOk: false,
  };

  const failAndDiscard = (code: string): StageCandidateOutcome => {
    const cleanup = discardInternalState(state);
    return {
      ok: false,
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
      state.fd = openSync(
        stagePath,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK,
        0o600,
      );
      created = true;
    } catch (err) {
      return { ok: false, code: classifyFsError(err, 'stage-open-failed'), stageCleaned: true };
    }

    const fd = state.fd;
    phaseFallback = 'stage-stat-failed';
    let fdSt: Stats;
    try {
      fdSt = fstatSync(fd);
    } catch (err) {
      return failAndDiscard(classifyFsError(err, 'stage-stat-failed'));
    }
    if (!fdSt.isFile() || fdSt.nlink !== 1 || fdSt.size !== 0 || !uidAllowed(fdSt)) {
      return failAndDiscard('stage-identity-mismatch');
    }
    if (fdSt.dev !== expectedSourceDev || fdSt.dev !== expectedParentDev) {
      return failAndDiscard('stage-device-mismatch');
    }
    state.owned = { dev: fdSt.dev, ino: fdSt.ino };

    phaseFallback = 'stage-mode-failed';
    if ((fdSt.mode & 0o777) !== 0o600) {
      try {
        fchmodSync(fd, 0o600);
        fdSt = fstatSync(fd);
      } catch (err) {
        return failAndDiscard(classifyFsError(err, 'stage-mode-failed'));
      }
    }
    if (
      !fdSt.isFile() ||
      fdSt.nlink !== 1 ||
      !uidAllowed(fdSt) ||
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
      return failAndDiscard(classifyFsError(err, 'stage-stat-failed'));
    }
    if (
      initialDiskSt.isSymbolicLink() ||
      !initialDiskSt.isFile() ||
      initialDiskSt.nlink !== 1 ||
      !uidAllowed(initialDiskSt) ||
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
      return failAndDiscard(classifyFsError(err, 'stage-write-failed'));
    }

    phaseFallback = 'stage-sync-failed';
    try {
      fsyncSync(fd);
    } catch (err) {
      return failAndDiscard(classifyFsError(err, 'stage-sync-failed'));
    }

    phaseFallback = 'stage-stat-failed';
    let afterFdSt: Stats;
    let afterDiskSt: Stats;
    try {
      afterFdSt = fstatSync(fd);
      afterDiskSt = lstatSync(stagePath);
    } catch (err) {
      return failAndDiscard(classifyFsError(err, 'stage-stat-failed'));
    }
    if (
      !afterFdSt.isFile() ||
      afterFdSt.nlink !== 1 ||
      !uidAllowed(afterFdSt) ||
      afterFdSt.dev !== state.owned.dev ||
      afterFdSt.ino !== state.owned.ino ||
      (afterFdSt.mode & 0o777) !== 0o600 ||
      afterFdSt.size !== expectedSize ||
      afterDiskSt.isSymbolicLink() ||
      !afterDiskSt.isFile() ||
      afterDiskSt.nlink !== 1 ||
      !uidAllowed(afterDiskSt) ||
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
        if (got <= 0) {
          return failAndDiscard('stage-readback-size-mismatch');
        }
        const slice = chunk.subarray(0, got);
        const expectedSlice = candidate.subarray(offset, offset + got);
        if (!slice.equals(expectedSlice)) {
          return failAndDiscard('stage-readback-bytes-mismatch');
        }
        readHash.update(slice);
        offset += got;
      }
      const extra = Buffer.allocUnsafe(1);
      if (readSync(fd, extra, 0, 1, expectedSize) !== 0) {
        return failAndDiscard('stage-readback-size-mismatch');
      }
    } catch (err) {
      return failAndDiscard(classifyFsError(err, 'stage-readback-failed'));
    }

    if (offset !== expectedSize) {
      return failAndDiscard('stage-readback-size-mismatch');
    }
    const readbackSha = readHash.digest('hex');
    if (readbackSha !== expectedCandidateSha256) {
      return failAndDiscard('stage-readback-digest-mismatch');
    }

    phaseFallback = 'stage-registration-failed';
    const handle: StagedCandidateHandle = Object.freeze({
      publicationGate: 'closed' as const,
      size: expectedSize,
      sha256: readbackSha,
      verified: Object.freeze({
        sameDevice: true as const,
        regularSingleLink: true as const,
        mode0600: true as const,
        synced: true as const,
        readbackExact: true as const,
      }),
    });
    STAGE_REGISTRY.set(handle, state);
    transferred = true;
    return { ok: true, handle };
  } catch (err) {
    if (!created) {
      return { ok: false, code: classifyFsError(err, 'stage-open-failed'), stageCleaned: true };
    }
    return failAndDiscard(classifyFsError(err, phaseFallback));
  } finally {
    if (created && !transferred && !state.disposed) {
      discardInternalState(state);
    }
  }
}

export function verifyStagedCandidateOwned(handle: StagedCandidateHandle): { ok: true } | { ok: false; code: string } {
  const state = STAGE_REGISTRY.get(handle);
  if (!state || state.disposed || state.fd === undefined || !state.owned) {
    return { ok: false, code: 'stage-handle-invalid' };
  }
  if (!verifyParentDirectory(state.parentDir, state.expectedParentId, state.expectedSourceDev)) {
    return { ok: false, code: 'parent-directory-changed' };
  }
  let fdSt: Stats;
  let diskSt: Stats;
  try {
    fdSt = fstatSync(state.fd);
    diskSt = lstatSync(state.stagePath);
  } catch {
    return { ok: false, code: 'stage-identity-mismatch' };
  }
  if (
    !fdSt.isFile() ||
    fdSt.nlink !== 1 ||
    !uidAllowed(fdSt) ||
    fdSt.dev !== state.owned.dev ||
    fdSt.ino !== state.owned.ino ||
    (fdSt.mode & 0o777) !== 0o600 ||
    fdSt.size !== state.expectedSize ||
    diskSt.isSymbolicLink() ||
    !diskSt.isFile() ||
    diskSt.nlink !== 1 ||
    !uidAllowed(diskSt) ||
    diskSt.dev !== state.owned.dev ||
    diskSt.ino !== state.owned.ino ||
    (diskSt.mode & 0o777) !== 0o600 ||
    diskSt.size !== state.expectedSize
  ) {
    return { ok: false, code: 'stage-identity-mismatch' };
  }
  return { ok: true };
}

export function discardStagedCandidate(handle: StagedCandidateHandle): StageDiscardResult {
  const state = STAGE_REGISTRY.get(handle);
  if (!state) {
    return { cleaned: false, code: 'stage-handle-invalid' };
  }
  return discardInternalState(state);
}
