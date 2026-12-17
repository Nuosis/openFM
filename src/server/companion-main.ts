#!/usr/bin/env node
// Standalone CLI launcher for the EULA-clean FileMaker Server Companion HTTPS service.
// Runs on the customer's licensed FileMaker Server host alongside FMDataMigration & FMDeveloperTool.
// Usage:
//   OPENFM_COMPANION_TOKEN=<secret> node --no-warnings src/server/companion-main.ts \
//     --databases-dir "/Library/FileMaker Server/Data/Databases" \
//     --staging-dir "/var/tmp/openfm-companion-staging" \
//     --cert /path/to/cert.pem --key /path/to/key.pem \
//     [--host 0.0.0.0] [--port 8443] [--fms-host 127.0.0.1] [--accept-untrusted-fms-tls]
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompanionServer } from '../fms-http/companion.ts';
import { DEFAULT_FMS_HTTP_LIMITS } from '../fms-http/types.ts';

function printUsage(): void {
  console.log(`Usage: node --no-warnings src/server/companion-main.ts [options]

Required:
  --databases-dir <dir>    FileMaker Server Databases directory
  --staging-dir <dir>      Directory for pre-deploy backups and staging
  --cert <file.pem>        TLS certificate PEM file
  --key <file.pem>         TLS private key PEM file
  OPENFM_COMPANION_TOKEN   Shared bearer token (>= 16 chars) via env or --token-file

Optional:
  --backups-dir <dir>      FileMaker Server Backups directory (recommended for live pulls)
  --token-file <path>      Read bearer token from a 0600 file instead of env
  --host <ip>              Bind host (default: 127.0.0.1)
  --port <num>             HTTPS listen port (default: 8443)
  --fms-host <host[:port]> FileMaker Admin API host (default: 127.0.0.1)
  --admin-api-url <url>    Explicit Admin API base URL override (loopback only for http)
  --accept-untrusted-fms-tls Allow self-signed TLS on local FMS Admin API
  --fmdt <path>            Path to FMDeveloperTool (default: /usr/local/bin/FMDeveloperTool)
  --fmdm <path>            Path to FMDataMigration (default: /usr/local/bin/FMDataMigration)
`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    process.exit(0);
  }
  const vals = new Map<string, string>();
  const bools = new Set<string>();
  const valueKeys = new Set([
    'databases-dir',
    'backups-dir',
    'staging-dir',
    'cert',
    'key',
    'token-file',
    'host',
    'port',
    'fms-host',
    'admin-api-url',
    'fmdt',
    'fmdm',
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) {
      console.error(`openfm-companion: unexpected argument ${a}`);
      process.exit(2);
    }
    const key = a.slice(2);
    if (valueKeys.has(key)) {
      if (i + 1 >= args.length) {
        console.error(`openfm-companion: option --${key} requires a value`);
        process.exit(2);
      }
      vals.set(key, args[++i]);
    } else if (key === 'accept-untrusted-fms-tls') {
      bools.add(key);
    } else {
      console.error(`openfm-companion: unknown option --${key}`);
      process.exit(2);
    }
  }

  const databasesDir = vals.get('databases-dir');
  const stagingDir = vals.get('staging-dir');
  const certPath = vals.get('cert');
  const keyPath = vals.get('key');
  if (!databasesDir || !stagingDir || !certPath || !keyPath) {
    printUsage();
    process.exit(2);
  }
  let bearerToken = process.env.OPENFM_COMPANION_TOKEN?.trim() ?? '';
  const tokenFile = vals.get('token-file');
  if (!bearerToken && tokenFile) {
    bearerToken = readFileSync(resolve(tokenFile), 'utf8').trim();
  }
  if (bearerToken.length < 16) {
    console.error('openfm-companion: OPENFM_COMPANION_TOKEN (or --token-file) must be at least 16 characters');
    process.exit(2);
  }

  const listenHost = vals.get('host') ?? '127.0.0.1';
  const listenPort = Number(vals.get('port') ?? '8443');
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
    console.error('openfm-companion: --port must be 1-65535');
    process.exit(2);
  }

  const fmsHost = vals.get('fms-host') ?? '127.0.0.1';
  const acceptUntrusted = bools.has('accept-untrusted-fms-tls');
  const backupsDirArg = vals.get('backups-dir');
  const server = createCompanionServer({
    bearerToken,
    databasesDir: resolve(databasesDir),
    ...(backupsDirArg ? { backupsDir: resolve(backupsDirArg) } : {}),
    stagingDir: resolve(stagingDir),
    fmsHost,
    adminApiBaseUrl: vals.get('admin-api-url'),
    acceptUntrustedFmsTls: acceptUntrusted,
    fmDeveloperToolPath: vals.get('fmdt'),
    fmDataMigrationPath: vals.get('fmdm'),
    fmsConfig: {
      allowedHosts: [
        {
          host: fmsHost.replace(/:\d+$/, '').toLowerCase(),
          port: 443,
          allowInsecureTlsOptIn: acceptUntrusted,
        },
      ],
      allowPublicHosts: false,
      limits: DEFAULT_FMS_HTTP_LIMITS,
    },
    tls: {
      cert: readFileSync(resolve(certPath)),
      key: readFileSync(resolve(keyPath)),
    },
  });

  if (!existsSync(resolve(databasesDir))) {
    console.error(`openfm-companion: databasesDir does not exist: ${resolve(databasesDir)}`);
    process.exit(1);
  }

  server.listen(listenPort, listenHost, () => {
    console.log(`openfm-companion listening on https://${listenHost}:${listenPort}`);
  });
}
