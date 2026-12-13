// Server configuration (runtime/config.json, ignored). No secrets live in the config; TLS keys are referenced by path.
// The listener binds to the configured address (the development config uses 127.0.0.1). On every address the
// service is HTTPS-only and every OData request authenticates against the file's own accounts.
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import type { HostConfig } from '../native/host.ts';

export interface ServerConfig extends HostConfig {
  /** publicOrigin (optional): https origin used in @odata links when the bind address is not what clients use. */
  listen: { host: string; port: number; publicOrigin?: string };
  tls: { cert: string; key: string };
  logs: { dir: string; idKeyFile: string };
  limits: { requestMs: number; maxPageSize: number; defaultPageSize: number; maxFilterChars: number; maxSortRows: number; maxExpandRows: number; failuresPerMinute: number; lockoutFailures: number; lockoutMinutes: number; maxWriteBodyBytes: number };
  /** Optional explicit read-only mode (refuses all OData/client mutations with 405). Default false (writable in S2). */
  readOnly?: boolean;
  /** Browser/agent client sessions (CP3). */
  /**
   * Lifetimes are in minutes (defaults 30 idle / 480 absolute / 60 agent). The optional *Seconds forms override them
   * with finer values (e.g. to observe expiry in an eval); when both are given the seconds form wins.
   */
  client: { sessionIdleMinutes: number; sessionAbsoluteMinutes: number; agentTokenMinutes: number; maxSessions: number; maxBodyBytes: number; maxResponseBytes: number; sessionIdleSeconds?: number; sessionAbsoluteSeconds?: number; agentTokenSeconds?: number };
}

const DEFAULT_CLIENT: ServerConfig['client'] = { sessionIdleMinutes: 30, sessionAbsoluteMinutes: 480, agentTokenMinutes: 60, maxSessions: 1000, maxBodyBytes: 16_384, maxResponseBytes: 16 * 1024 * 1024 };

const DEFAULT_LIMITS: ServerConfig['limits'] = { requestMs: 10_000, maxPageSize: 10_000, defaultPageSize: 1000, maxFilterChars: 8192, maxSortRows: 200_000, maxExpandRows: 20_000, failuresPerMinute: 10, lockoutFailures: 4, lockoutMinutes: 5, maxWriteBodyBytes: 1_048_576 };

function fail(path: string, message: string): never {
  throw new Error(`${path}: ${message}`);
}

/** A bare https origin (scheme, host, optional port), normalized; anything else is a configuration error. */
function publicOrigin(path: string, value: unknown): string {
  if (typeof value !== 'string' || /[\\\s]/.test(value)) fail(path, 'listen.publicOrigin must be a string https origin');
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    fail(path, `listen.publicOrigin is not a valid URL: ${JSON.stringify(value)}`);
  }
  if (u.protocol !== 'https:' || !u.hostname || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '') || /\/.+/.test(value.replace(/^https:\/\//i, ''))) {
    fail(path, 'listen.publicOrigin must be https://host[:port] with no credentials, path, query or fragment');
  }
  return u.origin;
}

export function loadConfig(path: string): ServerConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
  if (!raw.listen || !raw.tls || !raw.logs || !raw.hostingRoot || !Array.isArray(raw.databases)) fail(path, 'listen, tls, logs, hostingRoot and databases are required');
  const host = raw.listen.host;
  if (typeof host !== 'string' || !(isIP(host) || host === 'localhost')) fail(path, 'listen.host must be an IP address (or localhost)');
  if (!Number.isInteger(raw.listen.port) || raw.listen.port < 1 || raw.listen.port > 65535) fail(path, 'listen.port must be 1-65535');
  if (raw.listen.publicOrigin !== undefined) raw.listen.publicOrigin = publicOrigin(path, raw.listen.publicOrigin);
  if (typeof raw.tls.cert !== 'string' || typeof raw.tls.key !== 'string') fail(path, 'tls.cert and tls.key are required: the service is HTTPS-only');
  if ('readOnly' in raw && typeof raw.readOnly !== 'boolean') fail(path, 'readOnly must be the boolean true or false');
  for (const db of raw.databases) {
    if (typeof db?.name !== 'string' || typeof db?.file !== 'string') fail(path, 'each database needs a name and a file');
    if ('readOnly' in db && typeof db.readOnly !== 'boolean') fail(path, `${db.name}: readOnly must be the boolean true or false`);
    if ('devGrantClientToFullAccess' in db && typeof db.devGrantClientToFullAccess !== 'boolean') fail(path, `${db.name}: devGrantClientToFullAccess must be the boolean true or false`);
    if ('devGrantFmodataToFullAccess' in db && typeof db.devGrantFmodataToFullAccess !== 'boolean') fail(path, `${db.name}: devGrantFmodataToFullAccess must be the boolean true or false`);
  }
  const limits = { ...DEFAULT_LIMITS, ...(raw.limits ?? {}) };
  for (const [k, v] of Object.entries(limits)) if (!Number.isInteger(v) || (v as number) < 1) fail(path, `limits.${k} must be a positive integer`);
  const client = { ...DEFAULT_CLIENT, ...(raw.client ?? {}) };
  for (const [k, v] of Object.entries(client)) if (!Number.isInteger(v) || (v as number) < 1) fail(path, `client.${k} must be a positive integer`);
  // Lifetimes become millisecond deadlines: cap them (7 days) so every deadline is a finite safe integer.
  const MAX_SECONDS = 7 * 24 * 3600;
  for (const k of ['sessionIdle', 'sessionAbsolute', 'agentToken'] as const) {
    const minutes = client[`${k}Minutes`];
    const seconds = client[`${k}Seconds`];
    const effective = seconds ?? minutes * 60;
    if (minutes * 60 > MAX_SECONDS || (seconds !== undefined && seconds > MAX_SECONDS) || !Number.isSafeInteger(effective * 1000) || !Number.isSafeInteger(Date.now() + effective * 1000)) {
      fail(path, `client.${k} lifetime must be at most ${MAX_SECONDS} seconds (7 days)`);
    }
  }
  return { ...(raw as ServerConfig), limits, client };
}
