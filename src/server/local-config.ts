// Zero-config local file hosting bootstrap for unhosted .fmp12 files on loopback.
// Auto-initializes local loopback TLS certs and log key under ~/.openfm/local (or --state-dir)
// and generates a validated ServerConfig with localFileAccess: true.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { DatabaseConfig } from '../native/host.ts';
import { loadConfig, type ServerConfig } from './config.ts';

export interface LocalServeOptions {
  readonly targetPath: string;
  readonly host?: string;
  readonly port?: number;
  readonly readOnly?: boolean;
  readonly dbName?: string;
  readonly stateDir?: string;
}

export interface LocalServeBootstrap {
  readonly config: ServerConfig;
  readonly configPath: string;
  readonly caPath: string;
  readonly stateDir: string;
  readonly targetKind: 'file' | 'dir';
  readonly hostingRoot: string;
  readonly databases: readonly DatabaseConfig[];
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

function defaultStateDir(): string {
  const envDir = process.env.OPENFM_LOCAL_STATE_DIR?.trim();
  if (envDir) return resolve(envDir);
  return join(homedir(), '.openfm', 'local');
}

function ensureLocalTls(tlsDir: string): { caPath: string; certPath: string; keyPath: string } {
  mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
  chmodSync(tlsDir, 0o700);
  const caPath = join(tlsDir, 'ca.pem');
  const caKeyPath = join(tlsDir, 'ca-key.pem');
  const certPath = join(tlsDir, 'server.pem');
  const keyPath = join(tlsDir, 'server-key.pem');

  if (!existsSync(caPath) || !existsSync(caKeyPath)) {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-days',
        '825',
        '-subj',
        '/CN=openFM local dev CA',
        '-keyout',
        caKeyPath,
        '-out',
        caPath,
        '-addext',
        'basicConstraints=critical,CA:TRUE',
        '-addext',
        'keyUsage=critical,keyCertSign,cRLSign',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    chmodSync(caKeyPath, 0o600);
  }

  if (!existsSync(certPath) || !existsSync(keyPath)) {
    const csrPath = join(tlsDir, 'server.csr');
    const extPath = join(tlsDir, 'server.ext');
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:P-256',
          '-nodes',
          '-subj',
          '/CN=localhost',
          '-keyout',
          keyPath,
          '-out',
          csrPath,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      writeFileSync(
        extPath,
        'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n',
        { mode: 0o600 },
      );
      execFileSync(
        'openssl',
        [
          'x509',
          '-req',
          '-in',
          csrPath,
          '-CA',
          caPath,
          '-CAkey',
          caKeyPath,
          '-CAcreateserial',
          '-days',
          '397',
          '-extfile',
          extPath,
          '-out',
          certPath,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      chmodSync(keyPath, 0o600);
    } finally {
      for (const tmp of [csrPath, extPath]) {
        if (existsSync(tmp)) {
          try { unlinkSync(tmp); } catch { /* ignore */ }
        }
      }
    }
  }

  return { caPath, certPath, keyPath };
}

function stemOfFmp12(filename: string): string {
  const ext = extname(filename);
  return ext.toLowerCase() === '.fmp12' ? filename.slice(0, -ext.length) : filename;
}

export function buildLocalFileConfig(opts: LocalServeOptions): LocalServeBootstrap {
  const host = opts.host ?? '127.0.0.1';
  if (!isLoopbackHost(host)) {
    throw new Error(`local file serve mode is restricted to loopback hosts (127.0.0.1, ::1, localhost); got ${JSON.stringify(host)}`);
  }
  const port = opts.port ?? 7443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid --port ${JSON.stringify(opts.port)}: expected integer 1-65535`);
  }

  const rawTarget = resolve(opts.targetPath);
  if (!existsSync(rawTarget)) {
    throw new Error(`local target not found: ${rawTarget}`);
  }
  const realTarget = realpathSync(rawTarget);
  const st = lstatSync(realTarget);

  let targetKind: 'file' | 'dir';
  let hostingRoot: string;
  let databases: DatabaseConfig[];

  if (st.isFile()) {
    if (extname(realTarget).toLowerCase() !== '.fmp12') {
      throw new Error(`expected a .fmp12 file, got: ${realTarget}`);
    }
    targetKind = 'file';
    hostingRoot = dirname(realTarget);
    const file = basename(realTarget);
    const name = opts.dbName?.trim() || stemOfFmp12(file);
    databases = [
      {
        name,
        file,
        ...(opts.readOnly === true ? { readOnly: true } : {}),
        localFileAccess: true,
      },
    ];
  } else if (st.isDirectory()) {
    if (opts.dbName) {
      throw new Error('--name can only be used when serving a single .fmp12 file');
    }
    targetKind = 'dir';
    hostingRoot = realTarget;
    const entries = readdirSync(realTarget, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.') && extname(e.name).toLowerCase() === '.fmp12')
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    if (entries.length === 0) {
      throw new Error(`no .fmp12 files found in ${realTarget} (create one with: openfm new ${join(realTarget, 'Starter.fmp12')})`);
    }
    const seen = new Set<string>();
    databases = [];
    for (const file of entries) {
      const name = stemOfFmp12(file);
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      databases.push({
        name,
        file,
        ...(opts.readOnly === true ? { readOnly: true } : {}),
        localFileAccess: true,
      });
    }
  } else {
    throw new Error(`local target must be a .fmp12 file or directory: ${realTarget}`);
  }

  const stateDir = opts.stateDir ? resolve(opts.stateDir) : defaultStateDir();
  const tlsDir = join(stateDir, 'tls');
  const logsDir = join(stateDir, 'logs');
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });

  const { caPath, certPath, keyPath } = ensureLocalTls(tlsDir);
  const idKeyFile = join(stateDir, 'log-id.key');
  if (!existsSync(idKeyFile)) {
    writeFileSync(idKeyFile, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  }

  const configPath = join(stateDir, 'local-config.json');
  const rawConfig = {
    listen: { host, port },
    ...(opts.readOnly === true ? { readOnly: true } : {}),
    tls: { cert: certPath, key: keyPath },
    logs: { dir: logsDir, idKeyFile },
    hostingRoot,
    databases,
  };
  writeFileSync(configPath, JSON.stringify(rawConfig, null, 2) + '\n', { mode: 0o600 });

  const config = loadConfig(configPath);
  return {
    config,
    configPath,
    caPath,
    stateDir,
    targetKind,
    hostingRoot,
    databases,
  };
}
