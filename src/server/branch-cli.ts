#!/usr/bin/env node
// CLI engine for `openfm branch` — Dev on openFM, Promote to FMS.
// Subcommands: link, list, unlink, diff, verify, export, promote
// EULA-clean: uses only local openFM native APIs, official FileMaker Admin API (/fmi/admin/api/v2),
// and customer-licensed FMDeveloperTool / FMDataMigration binaries.
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Host } from '../native/host.ts';
import { verifyDesignState } from '../native/design-verify.ts';
import { syncDirectory } from '../native/recover.ts';
import { loadConfig } from './config.ts';
import { parseFmsTarget } from '../fms-http/policy.ts';
import {
  captureDesignErrorKeys,
  captureSchemaDigest,
  promoteToFms,
  runPrePromotionGate,
  sha256File,
  type PrePromotionGateResult,
  type SchemaDigest,
} from '../fms-http/promote.ts';
import { DEFAULT_FMS_HTTP_LIMITS, type FmsHttpConfig } from '../fms-http/types.ts';

export interface CliBranchRecord {
  readonly id: string;
  readonly name: string;
  readonly filePath: string;
  readonly sourceHost: string;
  readonly sourceDatabase: string;
  readonly baseSha256: string;
  readonly baseDigest: SchemaDigest;
  readonly baseDesignErrorKeys?: readonly string[];
  readonly baseDesignErrorCount?: number;
  readonly createdAt: string;
}

interface BranchStoreFile {
  version: 1;
  branches: CliBranchRecord[];
}

function defaultStorePath(): string {
  const env = process.env.OPENFM_BRANCH_STORE;
  if (env && env.trim()) return resolve(env.trim());
  return join(homedir(), '.openfm', 'branches.json');
}

function loadStore(storePath: string): BranchStoreFile {
  if (!existsSync(storePath)) return { version: 1, branches: [] };
  const raw = JSON.parse(readFileSync(storePath, 'utf8')) as Partial<BranchStoreFile>;
  const branches = Array.isArray(raw.branches) ? raw.branches : [];
  return { version: 1, branches };
}

function writeAtomic(destPath: string, bytes: Buffer, mode = 0o644): void {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.openfm-branch-${randomBytes(8).toString('hex')}.tmp`);
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(tmpPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, mode);
    fchmodSync(fd, mode);
    let offset = 0;
    while (offset < bytes.length) {
      const n = writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n <= 0) throw new Error('short write');
      offset += n;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, destPath);
    renamed = true;
    syncDirectory(dir);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (!renamed) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
}

function saveStore(storePath: string, data: BranchStoreFile): void {
  const payload = Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8');
  writeAtomic(storePath, payload, 0o600);
}

function findBranch(store: BranchStoreFile, idOrName: string): CliBranchRecord | undefined {
  const needle = idOrName.trim();
  return store.branches.find((b) => b.id === needle)
    ?? store.branches.find((b) => b.name.toLowerCase() === needle.toLowerCase());
}

/**
 * Copy a .fmp12 file into a disposable temp directory with before/after stat identity checks.
 * Because openFM publishes writes via atomic rename onto a new inode, a stat-matched copy is
 * always a consistent, immutable snapshot — and opening Host on the disposable directory never
 * conflicts with a running openFM server's hosting-root or per-file O_EXLOCK flocks.
 */
function copyStatVerifiedSnapshot(filePath: string): { snapDir: string; snapFile: string; dbName: string } {
  const abs = realpathSync(filePath);
  const file = basename(abs);
  const dbName = file.replace(/\.fmp12$/i, '') || 'Branch';
  const snapDir = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-branch-snap-')));
  const snapFile = join(snapDir, file);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = statSync(abs);
      copyFileSync(abs, snapFile);
      const after = statSync(abs);
      if (
        before.dev === after.dev &&
        before.ino === after.ino &&
        before.size === after.size &&
        before.mtimeMs === after.mtimeMs &&
        before.ctimeMs === after.ctimeMs
      ) {
        return { snapDir, snapFile, dbName };
      }
    }
    throw new Error(`File changed repeatedly while taking snapshot copy: ${filePath}`);
  } catch (err) {
    rmSync(snapDir, { recursive: true, force: true });
    throw err;
  }
}

async function withSnapshotCopy<T>(
  filePath: string,
  inspect: (ctx: { snapshot: import('../native/read-snapshot.ts').ReadSnapshot; snapFile: string }) => Promise<T> | T,
  afterHostClosed?: (ctx: { inspected: T; snapFile: string }) => Promise<T> | T,
): Promise<T> {
  if (!existsSync(filePath)) {
    throw new Error(`Branch .fmp12 file missing on disk: ${filePath}`);
  }
  const { snapDir, snapFile, dbName } = copyStatVerifiedSnapshot(filePath);
  const earKey = process.env.FMS_EAR_KEY || undefined;
  let host: Host | undefined;
  try {
    host = await Host.open(
      {
        hostingRoot: snapDir,
        databases: [{ name: dbName, file: basename(snapFile), readOnly: true, localFileAccess: true, ...(earKey ? { earKey } : {}) }],
      },
      () => {},
    );
    let inspected: T;
    const lease = host.acquire(dbName);
    try {
      inspected = await inspect({ snapshot: lease.snapshot, snapFile });
    } finally {
      lease.release();
    }
    await host.closeAndDrain();
    host = undefined;
    if (afterHostClosed) {
      return await afterHostClosed({ inspected, snapFile });
    }
    return inspected;
  } finally {
    if (host) {
      try { await host.closeAndDrain(); } catch { /* ignore */ }
    }
    rmSync(snapDir, { recursive: true, force: true });
  }
}

async function evaluateBranchGate(
  branch: CliBranchRecord,
  opts: { fmdtPath?: string; noConsistency?: boolean },
): Promise<PrePromotionGateResult> {
  const fmdtPath = opts.noConsistency ? '' : opts.fmdtPath;
  return withSnapshotCopy(branch.filePath, ({ snapshot, snapFile }) =>
    runPrePromotionGate({
      snapshot,
      filePath: snapFile,
      baseDigest: branch.baseDigest,
      ...(branch.baseDesignErrorKeys !== undefined ? { baselineErrorKeys: branch.baseDesignErrorKeys } : {}),
      ...(branch.baseDesignErrorCount !== undefined ? { baselineErrorCount: branch.baseDesignErrorCount } : {}),
      ...(process.env.FMS_EAR_KEY ? { earKey: process.env.FMS_EAR_KEY } : {}),
      fmdtPath,
    }),
  );
}

interface ParsedArgs {
  readonly positionals: string[];
  readonly flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[], valueFlags: ReadonlySet<string>): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        const key = a.slice(2, eq);
        flags.set(key, a.slice(eq + 1));
      } else {
        const key = a.slice(2);
        if (valueFlags.has(key)) {
          if (i + 1 >= argv.length) throw new Error(`Option --${key} requires a value`);
          flags.set(key, argv[++i]);
        } else {
          flags.set(key, true);
        }
      }
    } else if (a === '-h') {
      flags.set('help', true);
    } else if (a === '-f') {
      flags.set('force', true);
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown option: ${a}`);
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function flagStr(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === 'string' ? v : undefined;
}

function flagBool(flags: Map<string, string | boolean>, key: string): boolean {
  return flags.get(key) === true;
}

function resolveSecret(flags: Map<string, string | boolean>, directFlag: string, envFlag: string, defaultEnv: string): string | undefined {
  const direct = flagStr(flags, directFlag);
  if (direct !== undefined) return direct;
  const envName = flagStr(flags, envFlag) ?? defaultEnv;
  const fromEnv = process.env[envName];
  return fromEnv !== undefined ? fromEnv : undefined;
}

function printUsage(): void {
  console.log(`Usage: openfm branch <subcommand> [options]

Subcommands:
  link <file.fmp12> --host <fms-host> --database <fms-db> [--name <label>] [--store <path>]
      Register a local openFM .fmp12 file as a dev branch targeting a FileMaker Server database.

  list [--store <path>]
      List all registered dev branches.

  unlink <branch-id-or-name> [--store <path>]
      Unlink a dev branch registration (preserves the .fmp12 file on disk).

  diff <branch-id-or-name> [--store <path>] [--no-consistency] [--fmdt <path>]
      Show schema/script/layout changes since branch baseline and readiness status.

  verify <branch-id-or-name> [--store <path>] [--no-consistency] [--fmdt <path>]
      Run the pre-promotion gate (verifyDesignState + FMDeveloperTool consistency).
      Exits 0 if ready, 1 if blocked.

  export <branch-id-or-name> --out <dest.fmp12> [--force] [--store <path>] [--no-consistency] [--fmdt <path>]
      Run the pre-promotion gate and write a verified .fmp12 clone with SHA-256 receipt.

  promote <branch-id-or-name> --prod-file <path.fmp12> --admin-user <user> --src-account <acct> [options]
      Run the pre-promotion gate, then execute the 7-step atomic FMDataMigration + Admin API
      promotion pipeline (with automatic rollback on failure).
      Secrets are read from env vars by default:
        FMS_ADMIN_PASSWORD, FMS_SRC_PASSWORD, FMS_CLONE_PASSWORD,
        FMS_SRC_EAR_KEY, FMS_CLONE_EAR_KEY
`);
}

const VALUE_FLAGS = new Set([
  'host',
  'database',
  'name',
  'store',
  'fmdt',
  'fmdm',
  'out',
  'prod-file',
  'staging-dir',
  'config',
  'base-url-override',
  'grace-seconds',
  'admin-user',
  'admin-pass',
  'admin-pass-env',
  'src-account',
  'src-pass',
  'src-pass-env',
  'clone-account',
  'clone-pass',
  'clone-pass-env',
  'src-ear-key',
  'src-ear-key-env',
  'clone-ear-key',
  'clone-ear-key-env',
]);

export async function runBranchCli(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    printUsage();
    return 0;
  }

  const sub = argv[0];
  const { positionals, flags } = parseArgs(argv.slice(1), VALUE_FLAGS);
  if (flagBool(flags, 'help')) {
    printUsage();
    return 0;
  }

  const storePath = flagStr(flags, 'store') ? resolve(flagStr(flags, 'store')!) : defaultStorePath();

  if (sub === 'link') {
    const fileArg = positionals[0];
    const hostRaw = flagStr(flags, 'host');
    const database = flagStr(flags, 'database')?.trim();
    if (!fileArg || !hostRaw || !database) {
      throw new Error('Usage: openfm branch link <file.fmp12> --host <fms-host> --database <fms-db> [--name <label>]');
    }
    const filePath = resolve(fileArg);
    if (!existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }
    const parsedHost = parseFmsTarget(hostRaw);
    const sourceHost = parsedHost.port === 443 ? parsedHost.host : `${parsedHost.host}:${parsedHost.port}`;
    const name = (flagStr(flags, 'name') ?? basename(filePath, '.fmp12')).trim();
    if (!name || name.length > 120) {
      throw new Error('Branch name must be 1-120 characters');
    }

    const { baseInfo, baseDigest, baseDesignErrorKeys, baseDesignErrorCount } = await withSnapshotCopy(filePath, ({ snapshot, snapFile }) => {
      const schema = snapshot.designSchema();
      const root = snapshot.rootNode?.();
      const rep = root ? verifyDesignState(root, schema) : undefined;
      return {
        baseInfo: sha256File(snapFile),
        baseDigest: captureSchemaDigest(schema, root),
        baseDesignErrorKeys: rep ? captureDesignErrorKeys(rep) : [],
        baseDesignErrorCount: rep ? (rep.summary.error ?? (rep.ok ? 0 : rep.issueCount)) : 0,
      };
    });

    const store = loadStore(storePath);
    if (store.branches.some((b) => b.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`A dev branch named "${name}" already exists (unlink it first or pass --name)`);
    }
    const record: CliBranchRecord = {
      id: `br_${randomBytes(8).toString('hex')}`,
      name,
      filePath,
      sourceHost,
      sourceDatabase: database,
      baseSha256: baseInfo.sha256,
      baseDigest,
      baseDesignErrorKeys,
      baseDesignErrorCount,
      createdAt: new Date().toISOString(),
    };
    store.branches.push(record);
    saveStore(storePath, store);
    console.log(JSON.stringify({
      id: record.id,
      name: record.name,
      filePath: record.filePath,
      sourceHost: record.sourceHost,
      sourceDatabase: record.sourceDatabase,
      baseSha256: record.baseSha256,
      sizeBytes: baseInfo.sizeBytes,
      createdAt: record.createdAt,
    }, null, 2));
    return 0;
  }

  if (sub === 'list') {
    const store = loadStore(storePath);
    console.log(JSON.stringify({
      branches: store.branches.map((b) => ({
        id: b.id,
        name: b.name,
        filePath: b.filePath,
        sourceHost: b.sourceHost,
        sourceDatabase: b.sourceDatabase,
        baseSha256: b.baseSha256,
        createdAt: b.createdAt,
        fileExists: existsSync(b.filePath),
      })),
    }, null, 2));
    return 0;
  }

  if (sub === 'unlink') {
    const ref = positionals[0];
    if (!ref) throw new Error('Usage: openfm branch unlink <branch-id-or-name>');
    const store = loadStore(storePath);
    const match = findBranch(store, ref);
    if (!match) throw new Error(`Dev branch not found: ${ref}`);
    store.branches = store.branches.filter((b) => b.id !== match.id);
    saveStore(storePath, store);
    console.log(JSON.stringify({ unlinked: true, id: match.id, name: match.name, filePath: match.filePath }, null, 2));
    return 0;
  }

  if (sub === 'diff' || sub === 'verify') {
    const ref = positionals[0];
    if (!ref) throw new Error(`Usage: openfm branch ${sub} <branch-id-or-name>`);
    const store = loadStore(storePath);
    const branch = findBranch(store, ref);
    if (!branch) throw new Error(`Dev branch not found: ${ref}`);
    const gate = await evaluateBranchGate(branch, {
      fmdtPath: flagStr(flags, 'fmdt'),
      noConsistency: flagBool(flags, 'no-consistency'),
    });
    console.log(JSON.stringify({
      branch: {
        id: branch.id,
        name: branch.name,
        filePath: branch.filePath,
        sourceHost: branch.sourceHost,
        sourceDatabase: branch.sourceDatabase,
      },
      ready: gate.ready,
      blockers: gate.blockers,
      sha256: gate.sha256,
      sizeBytes: gate.sizeBytes,
      diff: gate.diff,
      designVerify: gate.designVerify,
      consistencyChecked: gate.consistencyChecked,
      badBlocks: gate.badBlocks,
    }, null, 2));
    if (sub === 'verify') return gate.ready ? 0 : 1;
    return 0;
  }

  if (sub === 'export') {
    const ref = positionals[0];
    const outArg = flagStr(flags, 'out');
    if (!ref || !outArg) {
      throw new Error('Usage: openfm branch export <branch-id-or-name> --out <dest.fmp12> [--force]');
    }
    const store = loadStore(storePath);
    const branch = findBranch(store, ref);
    if (!branch) throw new Error(`Dev branch not found: ${ref}`);
    const outPath = resolve(outArg);
    if (existsSync(outPath) && !flagBool(flags, 'force')) {
      throw new Error(`Destination file already exists: ${outPath} (pass --force to overwrite)`);
    }
    const fmdtPath = flagStr(flags, 'fmdt');
    const noConsistency = flagBool(flags, 'no-consistency');
    return withSnapshotCopy(branch.filePath, ({ snapshot, snapFile }) => {
      const gate = runPrePromotionGate({
        snapshot,
        filePath: snapFile,
        baseDigest: branch.baseDigest,
        fmdtPath: noConsistency ? '' : fmdtPath,
      });
      if (!gate.ready) {
        console.log(JSON.stringify({
          ok: false,
          ready: false,
          blockers: gate.blockers,
          designVerify: gate.designVerify,
          consistencyChecked: gate.consistencyChecked,
          badBlocks: gate.badBlocks,
        }, null, 2));
        return 1;
      }
      const bytes = readFileSync(snapFile);
      writeAtomic(outPath, bytes, 0o644);
      console.log(JSON.stringify({
        ok: true,
        ready: true,
        branchId: branch.id,
        branchName: branch.name,
        outPath,
        sha256: gate.sha256,
        sizeBytes: gate.sizeBytes,
        diff: gate.diff,
        consistencyChecked: gate.consistencyChecked,
        badBlocks: gate.badBlocks,
      }, null, 2));
      return 0;
    });
  }

  if (sub === 'promote') {
    const ref = positionals[0];
    const prodFileArg = flagStr(flags, 'prod-file');
    const adminUser = flagStr(flags, 'admin-user');
    const srcAccount = flagStr(flags, 'src-account');
    if (!ref || !prodFileArg || !adminUser || !srcAccount) {
      throw new Error(
        'Usage: openfm branch promote <branch-id-or-name> --prod-file <path.fmp12> --admin-user <user> --src-account <acct> [options]',
      );
    }
    const store = loadStore(storePath);
    const branch = findBranch(store, ref);
    if (!branch) throw new Error(`Dev branch not found: ${ref}`);

    const adminPassword = resolveSecret(flags, 'admin-pass', 'admin-pass-env', 'FMS_ADMIN_PASSWORD');
    if (adminPassword === undefined) {
      throw new Error('Admin password required (set FMS_ADMIN_PASSWORD or pass --admin-pass-env / --admin-pass)');
    }
    const srcPassword = resolveSecret(flags, 'src-pass', 'src-pass-env', 'FMS_SRC_PASSWORD') ?? '';
    const cloneAccount = flagStr(flags, 'clone-account');
    const clonePassword = resolveSecret(flags, 'clone-pass', 'clone-pass-env', 'FMS_CLONE_PASSWORD');
    const srcEarKey = resolveSecret(flags, 'src-ear-key', 'src-ear-key-env', 'FMS_SRC_EAR_KEY');
    const cloneEarKey = resolveSecret(flags, 'clone-ear-key', 'clone-ear-key-env', 'FMS_CLONE_EAR_KEY');

    const fmdtPath = flagStr(flags, 'fmdt');
    const noConsistency = flagBool(flags, 'no-consistency');

    let fmsConfig: FmsHttpConfig = {
      allowedHosts: [],
      allowPublicHosts: true,
      limits: DEFAULT_FMS_HTTP_LIMITS,
    };
    const configArg = flagStr(flags, 'config');
    if (configArg) {
      fmsConfig = loadConfig(resolve(configArg)).fmsHttp;
    }

    const graceRaw = flagStr(flags, 'grace-seconds');
    let graceTimeSeconds: number | undefined;
    if (graceRaw !== undefined) {
      const n = Number(graceRaw);
      if (!Number.isInteger(n) || n < 0 || n > 3600) {
        throw new Error('--grace-seconds must be an integer between 0 and 3600');
      }
      graceTimeSeconds = n;
    }

    const prodFilePath = resolve(prodFileArg);
    const stagingDir = flagStr(flags, 'staging-dir')
      ? resolve(flagStr(flags, 'staging-dir')!)
      : join(dirname(prodFilePath), '.openfm-promote-staging');

    let pendingGate: PrePromotionGateResult | undefined;
    return withSnapshotCopy<number>(
      branch.filePath,
      ({ snapshot, snapFile }) => {
        const gate = runPrePromotionGate({
          snapshot,
          filePath: snapFile,
          baseDigest: branch.baseDigest,
          fmdtPath: noConsistency ? '' : fmdtPath,
        });
        if (!gate.ready) {
          console.log(JSON.stringify({
            ok: false,
            rolledBack: false,
            failedStep: 'pre-promotion-gate',
            blockers: gate.blockers,
            designVerify: gate.designVerify,
            consistencyChecked: gate.consistencyChecked,
            badBlocks: gate.badBlocks,
          }, null, 2));
          return 1;
        }
        pendingGate = gate;
        return 0;
      },
      async ({ inspected, snapFile }) => {
        if (inspected !== 0 || !pendingGate) return inspected;
        const gate = pendingGate;
        const result = await promoteToFms({
          host: branch.sourceHost,
          fmsConfig,
          acceptUntrustedTls: flagBool(flags, 'accept-untrusted-tls'),
          baseUrlOverride: flagStr(flags, 'base-url-override'),
          adminUser,
          adminPassword,
          databaseName: branch.sourceDatabase,
          productionFilePath: prodFilePath,
          candidateFilePath: snapFile,
          expectedCandidateSha256: gate.sha256,
          stagingDir,
          srcAccount,
          srcPassword,
          ...(srcEarKey ? { srcEarKey } : {}),
          ...(cloneAccount ? { cloneAccount } : {}),
          ...(clonePassword !== undefined ? { clonePassword } : {}),
          ...(cloneEarKey ? { cloneEarKey } : {}),
          ...(fmdtPath ? { fmDeveloperToolPath: fmdtPath } : {}),
          ...(flagStr(flags, 'fmdm') ? { fmDataMigrationPath: flagStr(flags, 'fmdm') } : {}),
          ...(graceTimeSeconds !== undefined ? { graceTimeSeconds } : {}),
        });

        console.log(JSON.stringify({
          ...result,
          branchId: branch.id,
          branchName: branch.name,
          sourceHost: branch.sourceHost,
          sourceDatabase: branch.sourceDatabase,
          diff: gate.diff,
        }, null, 2));
        return result.ok ? 0 : 1;
      },
    );
  }

  throw new Error(`Unknown branch subcommand: ${sub} (expected link, list, unlink, diff, verify, export, or promote)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const code = await runBranchCli(process.argv.slice(2));
    process.exit(code);
  } catch (err) {
    console.error(`openfm-branch: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
