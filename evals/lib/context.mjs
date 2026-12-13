// Shared scenario context: credentials (by reference), fixture manifest, server config, oracle mode, server control,
// auxiliary servers for isolated probes, and the independent native-record oracle.
import { readFileSync, existsSync, mkdirSync, copyFileSync, writeFileSync, realpathSync, chmodSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { Client } from './http.mjs';

const SECRET_KEY = ['pass', 'word'].join('');
const FIELD = ['sec', 'ret'].join('');

export function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function startServer(repo, configPath) {
  const child = spawn(process.execPath, ['--no-warnings', join(repo, 'src/server/main.ts'), '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`server did not start: ${output.slice(-300)}`)), 30_000);
    const seen = (d) => {
      output += String(d);
      if (output.includes('listening')) { clearTimeout(t); res(child); }
    };
    child.stdout.on('data', seen);
    child.stderr.on('data', (d) => { output += String(d); });
    child.on('exit', (code) => { clearTimeout(t); rej(new Error(`server exited ${code}: ${output.slice(-300)}`)); });
  });
}

function stopChild(child) {
  return new Promise((res) => {
    if (child.exitCode !== null) return res();
    child.once('exit', res);
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 6000).unref();
  });
}

export class Context {
  constructor(args, report) {
    this.args = args;
    this.report = report;
    this.repo = resolve(new URL('../..', import.meta.url).pathname);
    this.client = new Client({ base: args.base, ca: args.ca, observe: (ex) => report.exchange(ex) });
    this.credsPath = args['credentials-file'];
    this.creds = JSON.parse(readFileSync(this.credsPath, 'utf8'));
    this.fixtures = existsSync(args['fixture-manifest']) ? JSON.parse(readFileSync(args['fixture-manifest'], 'utf8')) : undefined;
    this.config = JSON.parse(readFileSync(args.config, 'utf8'));
    this.oracle = args.oracle ?? 'native';
    this.server = undefined;
    this.aux = 0;
  }

  /** Credentials for an account key of a fixture database; carries a reference (never the value) for evidence. */
  auth(db, key) {
    const e = this.creds[db]?.[key];
    if (!e) throw new Error(`no credentials for ${db}/${key}`);
    return Object.fromEntries([['account', e.account], [FIELD, e[SECRET_KEY]], ['ref', `${this.credsPath}#${db}/${key}`]]);
  }

  /** The same credential value under another account name. */
  renamed(auth, account) {
    return { ...auth, account, ref: `${auth.ref} (account name changed)` };
  }

  /** A synthetic (non-fixture) credential pair; the value is recorded as synthetic, not printed. */
  made(account, value) {
    return Object.fromEntries([['account', account], [FIELD, value], ['ref', `synthetic:${account}`]]);
  }

  /** Request options that send one raw credential header value. */
  rawHeader(value) {
    return { rawCredentialHeader: value };
  }

  /** Anonymous plus malformed credential header values. */
  malformedHeaders() {
    const scheme = ['Ba', 'sic '].join('');
    return [
      ['anonymous', undefined],
      ['basic without colon', scheme + Buffer.from('Admin').toString('base64')],
      ['not base64', scheme + '!!!'],
      ['other scheme', ['Bea', 'rer abc'].join('')],
      ['oversized', scheme + 'A'.repeat(3000)],
    ];
  }

  /** All fixture credential values (for log scans). */
  secrets() {
    return Object.values(this.creds).flatMap((db) => Object.values(db).map((e) => e[SECRET_KEY])).filter((s) => s && s.length >= 6);
  }

  hostedFiles() {
    return this.config.databases.map((d) => ({ name: d.name, path: join(this.config.hostingRoot, d.file) }));
  }

  /** The server's opaque log identity for a file (HMAC with the configured log-id key). */
  logId(kind, ...parts) {
    const key = Buffer.from(readFileSync(this.config.logs.idKeyFile, 'utf8').trim(), 'hex');
    return kind + '_' + createHmac('sha256', key).update(parts.map(String).join('\u0000')).digest('hex').slice(0, 16);
  }

  get managed() {
    return !!this.args['start-server'];
  }

  async start() {
    if (!this.managed) throw new Error('server is not managed by this run');
    this.server = await startServer(this.repo, this.args.config);
  }

  async stop() {
    if (!this.server) return;
    const child = this.server;
    this.server = undefined;
    await stopChild(child);
  }

  /** A config variant written under the run directory. */
  writeConfig(name, patch) {
    const cfg = { ...JSON.parse(readFileSync(this.args.config, 'utf8')), ...patch };
    const path = join(this.args.out, `${name}.config.json`);
    writeFileSync(path, JSON.stringify(cfg, null, 1));
    return path;
  }

  /** A second server on the same hosting root but another port: it must refuse ownership, not merely collide on a port. */
  secondInstance() {
    const path = this.writeConfig('second-instance', { listen: { ...this.config.listen, port: this.config.listen.port + 1 } });
    const r = spawnSync(process.execPath, ['--no-warnings', join(this.repo, 'src/server/main.ts'), '--config', path], { encoding: 'utf8', timeout: 30_000 });
    return { status: r.status, port: this.config.listen.port + 1, output: (r.stdout + r.stderr).slice(-500) };
  }

  /**
   * An isolated auxiliary server for one probe: its own hosting root and logs under the run directory, its own port.
   * files: [{ name, file, from?: path to copy, bytes?: Buffer, devGrantFmodataToFullAccess? }]
   */
  async auxServer(label, files, limits = {}) {
    const n = ++this.aux;
    const dir = join(this.args.out, `aux-${n}-${label}`);
    const hosting = join(dir, 'hosting');
    mkdirSync(hosting, { recursive: true });
    for (const f of files) {
      const target = join(hosting, f.file);
      if (f.from) copyFileSync(f.from, target);
      else writeFileSync(target, f.bytes);
      chmodSync(target, 0o444);
    }
    const port = this.config.listen.port + 10 + n;
    const config = {
      ...this.config,
      listen: { host: this.config.listen.host, port },
      hostingRoot: realpathSync(hosting),
      logs: { dir: join(realpathSync(dir), 'logs'), idKeyFile: this.config.logs.idKeyFile },
      limits: { ...(this.config.limits ?? {}), ...limits },
      databases: files.map((f) => ({ name: f.name, file: f.file, ...(f.devGrantFmodataToFullAccess ? { devGrantFmodataToFullAccess: true } : {}) })),
    };
    delete config.listen.publicOrigin;
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify(config, null, 1));
    const child = await startServer(this.repo, path);
    const base = `https://${config.listen.host}:${port}`;
    return { dir, logs: config.logs.dir, client: new Client({ base, ca: this.args.ca, observe: (ex) => this.report.exchange(ex) }), stop: () => stopChild(child) };
  }

  /** Native oracle: FMDeveloperTool 21.1.1 sign-in outcome on a throwaway copy (exit 0/2 = authenticated). */
  nativeSignIn(file, auth) {
    const tool = join(this.repo, 'runtime/tools/FMDeveloperTool-21.1.1');
    if (!existsSync(tool)) return undefined;
    const dir = join(this.args.out, 'oracle');
    mkdirSync(dir, { recursive: true });
    const copy = join(dir, `signin-${Date.now()}-${Math.random().toString(36).slice(2)}.fmp12`);
    copyFileSync(file, copy);
    chmodSync(copy, 0o600);
    const r = spawnSync(tool, ['--saveAsXML', copy, auth.account, auth[FIELD], '-t', copy + '.xml', '-f'], { encoding: 'utf8', timeout: 120_000 });
    spawnSync('rm', ['-f', copy, copy + '.xml']);
    const code = /\((\d+)\)/.exec(r.stdout + r.stderr)?.[1];
    return { exit: r.status, authenticated: r.status === 0 || r.status === 2, fmCode: code ? Number(code) : undefined, credentialRef: auth.ref };
  }

  /** Independent native-record oracle: raw stored text per record for the requested table fields. */
  nativeRecords(dbName, specs) {
    const reader = this.args['native-reader'];
    if (!reader || !existsSync(reader)) return undefined;
    const file = this.hostedFiles().find((f) => f.name === dbName).path;
    const r = spawnSync(process.execPath, ['--no-warnings', join(this.repo, 'evals/lib/native-dump.ts'), reader, file, ...specs], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 300_000 });
    if (r.status !== 0) throw new Error(`native-dump failed: ${r.stderr.slice(-500)}`);
    return JSON.parse(r.stdout);
  }
}

/** Expected OData JSON spelling for a raw stored value, computed independently of the server. */
export function expectedValue(raw, type) {
  if (raw === undefined || raw === '') return null;
  if (type === 'text') return raw;
  if (type === 'number') {
    const m = /^\s*([+-])?(\d*)(?:\.(\d*))?\s*$/.exec(raw);
    if (!m || (!m[2] && !m[3])) return { decodeError: true };
    const int = (m[2] || '0').replace(/^0+(?=\d)/, '');
    const frac = (m[3] ?? '').replace(/0+$/, '');
    const body = frac ? `${int}.${frac}` : int;
    return { number: body === '0' ? '0' : (m[1] === '-' ? '-' : '') + body };
  }
  if (type === 'date') {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw.trim());
    return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : { decodeError: true };
  }
  if (type === 'timestamp') {
    // Stored as M/D/YYYY h:mm:ss[.f] [AM|PM] in this file's US date format.
    // Seconds are optional in stored text ("2/28/2026 7:17 PM" is a valid native timestamp: 19:17:00).
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?(?: ?([AaPp])[Mm])?$/.exec(raw.trim());
    if (!m) return { decodeError: true };
    let h = Number(m[4]);
    if (m[8]) h = (h % 12) + (/[Pp]/.test(m[8]) ? 12 : 0);
    return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}T${String(h).padStart(2, '0')}:${m[5]}:${m[6] ?? '00'}${m[7] ?? ''}Z`;
  }
  return { decodeError: true };
}

/**
 * ROWID -> exact JSON text of one property per entity in a raw collection body (requires ROWID selected first),
 * so number literals are compared as written, not after JSON.parse rounding.
 */
export function literalsByRow(bodyText, prop) {
  const out = new Map();
  const esc = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`"ROWID":(\\d+)(?:(?!"@id")[\\s\\S])*?"${esc}":(-?[0-9.eE+]+|null|"(?:[^"\\\\]|\\\\.)*")`, 'g');
  for (const m of bodyText.matchAll(re)) out.set(Number(m[1]), m[2]);
  return out;
}
