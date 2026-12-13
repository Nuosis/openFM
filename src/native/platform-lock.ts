// Cross-platform exclusive advisory file locking for openFM hosting and atomic staging.
//  - macOS (darwin): atomic open(2) O_EXLOCK | O_NONBLOCK (kernel drops lock on close/exit).
//  - Linux (linux): open(2) + immediate flock(2) LOCK_EX | LOCK_NB via zero-dependency N-API addon
//    (build/native/flock-linux.node), preserving kernel-enforced per-fd lock lifetime and EAGAIN contention errors.
import { closeSync, constants, existsSync, openSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** macOS open(2) O_EXLOCK: an exclusive flock taken atomically at open and dropped by the kernel when the process exits. */
const O_EXLOCK = 0x20;

interface LinuxFlockAddon {
  flockExclusiveNonBlocking(fd: number): void;
}

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const LINUX_ADDON_PATH = resolve(REPO_ROOT, 'build/native/flock-linux.node');

let cachedLinuxAddon: LinuxFlockAddon | null | undefined;
let cachedLinuxLoadError: string | undefined;

function loadLinuxFlockAddon(): LinuxFlockAddon | null {
  if (cachedLinuxAddon !== undefined) return cachedLinuxAddon;
  if (process.platform !== 'linux') {
    cachedLinuxAddon = null;
    return null;
  }
  if (!existsSync(LINUX_ADDON_PATH)) {
    cachedLinuxLoadError = `Linux flock addon not built (${LINUX_ADDON_PATH}); run "npm run build:native"`;
    cachedLinuxAddon = null;
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req(LINUX_ADDON_PATH) as Partial<LinuxFlockAddon>;
    if (typeof mod?.flockExclusiveNonBlocking !== 'function') {
      cachedLinuxLoadError = `Linux flock addon at ${LINUX_ADDON_PATH} is missing flockExclusiveNonBlocking`;
      cachedLinuxAddon = null;
      return null;
    }
    cachedLinuxAddon = mod as LinuxFlockAddon;
    return cachedLinuxAddon;
  } catch (err) {
    cachedLinuxLoadError = `Failed to load Linux flock addon (${LINUX_ADDON_PATH}): ${(err as Error).message}`;
    cachedLinuxAddon = null;
    return null;
  }
}

export function isLockPlatformSupported(): boolean {
  if (process.platform === 'darwin') return true;
  if (process.platform === 'linux') return loadLinuxFlockAddon() !== null;
  return false;
}

export function lockPlatformUnsupportedReason(): string {
  if (process.platform === 'linux') {
    loadLinuxFlockAddon();
    return cachedLinuxLoadError ?? 'Linux flock(2) addon is unavailable; run "npm run build:native"';
  }
  return `hosting-root ownership uses macOS O_EXLOCK or Linux flock(2); platform "${process.platform}" is not supported yet`;
}

/**
 * Open a file without following symlinks and acquire a non-blocking exclusive kernel flock on the fd.
 * Throws an Error with `.code === 'EAGAIN'` if another process already holds the lock.
 */
export function openExclusiveLocked(path: string, flags: number, mode?: number): number {
  if (process.platform === 'darwin') {
    return openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK, mode);
  }
  if (process.platform === 'linux') {
    const addon = loadLinuxFlockAddon();
    if (!addon) {
      const err = new Error(lockPlatformUnsupportedReason()) as NodeJS.ErrnoException;
      err.code = 'unsupported-platform';
      throw err;
    }
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, mode);
    try {
      addon.flockExclusiveNonBlocking(fd);
      return fd;
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failure after flock failure */
      }
      if ((flags & constants.O_EXCL) !== 0) {
        try {
          unlinkSync(path);
        } catch {
          /* ignore cleanup failure for newly created exclusive file */
        }
      }
      throw err;
    }
  }
  const err = new Error(lockPlatformUnsupportedReason()) as NodeJS.ErrnoException;
  err.code = 'unsupported-platform';
  throw err;
}
