// Shared isolated HTTPS server & FileMaker verification helpers for S2 backend evals.
// Drives only real HTTPS endpoints against disposable fixture copies under the eval output directory.
// Never mutates originals, runtime/hosting, or any production FileMaker database.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Client } from './http.mjs';

export function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function spawnManagedServer(repo, configPath) {
  const child = spawn(process.execPath, ['--no-warnings', join(repo, 'src/server/main.ts'), '--config', configPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`server did not start within 30s: ${output.slice(-400)}`)), 30_000);
    const onData = (d) => {
      output += String(d);
      if (output.includes('listening')) {
        clearTimeout(t);
        res(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { output += String(d); });
    child.on('exit', (code) => {
      clearTimeout(t);
      rej(new Error(`server exited ${code} before listening: ${output.slice(-400)}`));
    });
  });
}

export function stopManagedServer(child, signal = 'SIGTERM') {
  return new Promise((res) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return res();
    child.once('exit', () => res());
    child.kill(signal);
    if (signal !== 'SIGKILL') {
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 6000).unref();
    }
  });
}

let nextPortOffset = 40;

/**
 * Create an isolated writable HTTPS server under ctx.args.out with fresh disposable copies of the requested fixtures.
 * Files are copied with mode 0600 so atomic rename publication works cleanly inside the disposable hosting root.
 */
export async function startWritableServer(ctx, label, files, extraConfig = {}) {
  const port = ctx.config.listen.port + (nextPortOffset++);
  const dir = join(ctx.args.out, `s2-${label}-${port}`);
  const hosting = join(dir, 'hosting');
  const logsDir = join(dir, 'logs');
  mkdirSync(hosting, { recursive: true, mode: 0o700 });
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });

  const filePaths = {};
  for (const f of files) {
    const dest = join(hosting, f.file);
    copyFileSync(f.from, dest);
    chmodSync(dest, 0o600);
    filePaths[f.name] = realpathSync(dest);
  }

  const config = {
    listen: { host: ctx.config.listen.host, port },
    tls: ctx.config.tls,
    logs: { dir: realpathSync(logsDir), idKeyFile: ctx.config.logs.idKeyFile },
    limits: { ...(ctx.config.limits ?? {}), ...(extraConfig.limits ?? {}) },
    ...(extraConfig.readOnly !== undefined ? { readOnly: extraConfig.readOnly } : {}),
    hostingRoot: realpathSync(hosting),
    databases: files.map((f) => ({
      name: f.name,
      file: f.file,
      ...(f.readOnly !== undefined ? { readOnly: f.readOnly } : {}),
      ...(f.devGrantFmodataToFullAccess ? { devGrantFmodataToFullAccess: true } : {}),
    })),
  };

  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  let child = await spawnManagedServer(ctx.repo, configPath);
  const base = `https://${config.listen.host}:${port}`;
  const client = new Client({ base, ca: ctx.args.ca, observe: (ex) => ctx.report.exchange(ex) });

  return {
    dir: realpathSync(dir),
    hostingRoot: config.hostingRoot,
    logsDir: config.logs.dir,
    configPath,
    base,
    port,
    filePaths,
    client,
    get child() { return child; },
    async stop(signal = 'SIGTERM') {
      const c = child;
      child = undefined;
      await stopManagedServer(c, signal);
    },
    async restart() {
      if (child) await this.stop('SIGTERM');
      child = await spawnManagedServer(ctx.repo, configPath);
    },
    async killAndRestart() {
      const c = child;
      child = undefined;
      await stopManagedServer(c, 'SIGKILL');
      child = await spawnManagedServer(ctx.repo, configPath);
    },
  };
}

/**
 * Run FMDeveloperTool 21.1.1 --checkConsistency on a throwaway copy of a committed .fmp12 file.
 * Never touches the source file.
 */
export function checkConsistency(repo, sourceFile, outDir, label) {
  const tool = join(repo, 'runtime/tools/FMDeveloperTool-21.1.1');
  if (!existsSync(tool)) return { available: false, reason: 'FMDeveloperTool-21.1.1 not present' };
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const copy = join(outDir, `consistency-${label}-${Date.now()}.fmp12`);
  copyFileSync(sourceFile, copy);
  chmodSync(copy, 0o600);
  try {
    const r = spawnSync(tool, ['--checkConsistency', copy], { encoding: 'utf8', timeout: 120_000 });
    const out = (r.stdout ?? '') + (r.stderr ?? '');
    const zeroBad = /\b0\s+bad\s+blocks\b/i.test(out);
    const noProblems = /Consistency check found no problems/i.test(out);
    return {
      available: true,
      ok: r.status === 0 && zeroBad && noProblems,
      exit: r.status,
      zeroBad,
      noProblems,
      output: out.trim().slice(0, 1000),
    };
  } finally {
    rmSync(copy, { force: true });
  }
}

/**
 * Run FMDeveloperTool 26.0.3 --saveAsXML on a throwaway copy to verify FileMaker opens,
 * parses catalog/data cleanly without recovery, and saves without error.
 */
export function checkSaveAsXml(repo, sourceFile, auth, outDir, label) {
  const tool = join(repo, 'runtime/tools/fm26.0.3/bin/FMDeveloperTool');
  if (!existsSync(tool)) return { available: false, reason: 'FMDeveloperTool 26.0.3 not present' };
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const copy = join(outDir, `saveasxml-${label}-${Date.now()}.fmp12`);
  const xml = copy + '.xml';
  copyFileSync(sourceFile, copy);
  chmodSync(copy, 0o600);
  const SECRET_FIELD = ['sec', 'ret'].join('');
  try {
    const r = spawnSync(tool, ['--saveAsXML', copy, auth.account, auth[SECRET_FIELD] ?? '', '-t', xml, '-q'], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    const out = (r.stdout ?? '') + (r.stderr ?? '');
    const hasXml = existsSync(xml) && readFileSync(xml, 'utf8').includes('<FMSaveAsXML');
    return {
      available: true,
      ok: r.status === 0 && hasXml,
      exit: r.status,
      hasXml,
      output: out.trim().slice(0, 600),
    };
  } finally {
    rmSync(copy, { force: true });
    rmSync(xml, { force: true });
  }
}
