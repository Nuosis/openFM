// Create a new blank, valid native .fmp12 file from openFM's verified blank template.
// Usage: node --no-warnings src/server/new-file.ts <path.fmp12> [--table <name>] [--force]
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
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
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticate } from '../auth/accounts.ts';
import { Host, transactDesign } from '../native/host.ts';
import { syncDirectory } from '../native/recover.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BLANK_TEMPLATE = join(REPO_ROOT, 'assets', 'templates', 'blank.fmp12');

export interface CreateBlankOptions {
  readonly tableName?: string;
  readonly force?: boolean;
}

export interface CreateBlankResult {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly tableName: string;
  readonly layoutName: string;
}

function normalizeOutputPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error('output path is required');
  const withExt = extname(trimmed).toLowerCase() === '.fmp12' ? trimmed : `${trimmed}.fmp12`;
  return resolve(withExt);
}

function writeAtomic(destPath: string, bytes: Buffer): void {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.openfm-new-${randomBytes(8).toString('hex')}.tmp`);
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(tmpPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o644);
    let offset = 0;
    while (offset < bytes.length) {
      const n = writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n <= 0) throw new Error('short write while creating .fmp12 file');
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

export async function createBlankFmp12(outputPath: string, opts: CreateBlankOptions = {}): Promise<CreateBlankResult> {
  if (!existsSync(BLANK_TEMPLATE)) {
    throw new Error(`blank template missing at ${BLANK_TEMPLATE}`);
  }
  const dest = normalizeOutputPath(outputPath);
  if (existsSync(dest) && opts.force !== true) {
    throw new Error(`file already exists: ${dest} (pass --force to overwrite)`);
  }

  const tableName = (opts.tableName ?? 'Main').trim();
  if (!tableName || tableName.length > 100 || /[\x00-\x1f]/.test(tableName)) {
    throw new Error(`invalid --table name: ${JSON.stringify(opts.tableName)}`);
  }

  let outBytes: Buffer;
  if (tableName === 'Main') {
    outBytes = readFileSync(BLANK_TEMPLATE);
  } else {
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-new-')));
    const workFile = join(workDir, 'Blank.fmp12');
    let host: Host | undefined;
    try {
      copyFileSync(BLANK_TEMPLATE, workFile);
      host = await Host.open(
        {
          hostingRoot: workDir,
          databases: [{ name: 'Blank', file: 'Blank.fmp12', localFileAccess: true }],
        },
        () => {},
      );
      const lease = host.acquire('Blank');
      let principal;
      try {
        const auth = authenticate(lease.snapshot, { account: 'Admin', secret: '' }, { channel: 'client', localFileAccess: true });
        if (!auth.ok) throw new Error(`failed to authenticate blank template: ${auth.reason}`);
        principal = auth.principal;
      } finally {
        lease.release();
      }
      const res = await transactDesign(
        host,
        'Blank',
        principal,
        undefined,
        [
          { op: 'rename_table', tableId: 130, name: tableName },
          { op: 'update_table_occurrence', occurrenceId: 130, name: tableName },
          { op: 'upsert_layout', layoutId: 5, name: tableName, occurrenceId: 130 },
        ],
        { transactionId: `new-blank-${randomBytes(8).toString('hex')}` },
      );
      if (!res.ok) {
        throw new Error(`failed to rename starter table to ${JSON.stringify(tableName)}: ${res.code} (${res.message ?? 'unknown'})`);
      }
      await host.closeAndDrain();
      host = undefined;
      outBytes = readFileSync(workFile);
    } finally {
      if (host) {
        try { await host.closeAndDrain(); } catch { /* ignore */ }
      }
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  writeAtomic(dest, outBytes);
  const st = statSync(dest);
  const sha256 = createHash('sha256').update(outBytes).digest('hex');
  return {
    path: dest,
    sizeBytes: st.size,
    sha256,
    tableName,
    layoutName: tableName,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let target: string | undefined;
  let tableName: string | undefined;
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--force' || a === '-f') {
      force = true;
    } else if (a === '--table' && i + 1 < args.length) {
      tableName = args[++i];
    } else if (a === '--help' || a === '-h') {
      console.log('Usage: node --no-warnings src/server/new-file.ts <output.fmp12> [--table <name>] [--force]');
      process.exit(0);
    } else if (a.startsWith('-')) {
      console.error(`openfm-new: unknown option ${a}`);
      process.exit(2);
    } else if (!target) {
      target = a;
    } else {
      console.error(`openfm-new: unexpected argument ${a}`);
      process.exit(2);
    }
  }
  if (!target) {
    console.error('Usage: node --no-warnings src/server/new-file.ts <output.fmp12> [--table <name>] [--force]');
    process.exit(2);
  }
  try {
    const res = await createBlankFmp12(target, { tableName, force });
    console.log(JSON.stringify(res, null, 2));
  } catch (e) {
    console.error(`openfm-new: ${(e as Error).message}`);
    process.exit(1);
  }
}
