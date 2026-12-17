// Server configuration (runtime/config.json, ignored). No secrets live in the config; TLS keys are referenced by path.
// The listener binds to the configured address (the development config uses 127.0.0.1). On every address the
// service is HTTPS-only and every OData request authenticates against the file's own accounts.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseConfig, HostConfig } from '../native/host.ts';
import { syncDirectory } from '../native/recover.ts';
import { DEFAULT_FMS_HTTP_LIMITS, type FmsAllowedHostConfig, type FmsHttpConfig } from '../fms-http/types.ts';
import type { PortalMailConfig } from '../portal/mail.ts';
import type { PortalGitHubConfig } from '../portal/github.ts';
import type { PortalStripeConfig } from '../portal/stripe.ts';

export interface PortalConfig {
  dataFile?: string;
  keyFile?: string;
  mail?: PortalMailConfig;
  github?: PortalGitHubConfig;
  stripe?: PortalStripeConfig;
}

export interface AdminConfig {
  /** Path to the 0600 scrypt admin credentials JSON file (defaults to sibling admin.json). */
  credentialsFile?: string;
  /** Admin JWT bearer token lifetime in minutes (default 15, max 1440). */
  tokenMinutes: number;
  /** Optional finer token lifetime in seconds (overrides tokenMinutes when set). */
  tokenSeconds?: number;
  /** Maximum concurrent active admin tokens in memory (default 64). */
  maxTokens: number;
  /** Maximum .fmp12 upload payload size in bytes (default 256 MiB). */
  maxUploadBytes: number;
  /** Optional lockout duration override in seconds (defaults to limits.lockoutMinutes * 60). */
  lockoutSeconds?: number;
}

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
  /** Server Admin API (/fmi/admin/api/v2) configuration. */
  admin: AdminConfig;
  /** Outbound official FileMaker Server HTTPS client (Data API + OData v4) policy & limits. */
  fmsHttp: FmsHttpConfig;
  /** Optional developer portal, magic-link mailer, and GitHub feedback integration config. */
  portal?: PortalConfig;
}

const DEFAULT_CLIENT: ServerConfig['client'] = { sessionIdleMinutes: 30, sessionAbsoluteMinutes: 480, agentTokenMinutes: 60, maxSessions: 1000, maxBodyBytes: 16_384, maxResponseBytes: 16 * 1024 * 1024 };

const DEFAULT_ADMIN: AdminConfig = { tokenMinutes: 15, maxTokens: 64, maxUploadBytes: 256 * 1024 * 1024 };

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
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  if (!Number.isInteger(raw.listen.port) || raw.listen.port < 1 || raw.listen.port > 65535) fail(path, 'listen.port must be 1-65535');
  if (raw.listen.publicOrigin !== undefined) raw.listen.publicOrigin = publicOrigin(path, raw.listen.publicOrigin);
  if (typeof raw.tls.cert !== 'string' || typeof raw.tls.key !== 'string') fail(path, 'tls.cert and tls.key are required: the service is HTTPS-only');
  if ('readOnly' in raw && typeof raw.readOnly !== 'boolean') fail(path, 'readOnly must be the boolean true or false');
  for (const db of raw.databases) {
    if (typeof db?.name !== 'string' || typeof db?.file !== 'string') fail(path, 'each database needs a name and a file');
    if ('readOnly' in db && typeof db.readOnly !== 'boolean') fail(path, `${db.name}: readOnly must be the boolean true or false`);
    if ('closed' in db && typeof db.closed !== 'boolean') fail(path, `${db.name}: closed must be the boolean true or false`);
    if ('devGrantClientToFullAccess' in db && typeof db.devGrantClientToFullAccess !== 'boolean') fail(path, `${db.name}: devGrantClientToFullAccess must be the boolean true or false`);
    if ('devGrantFmodataToFullAccess' in db && typeof db.devGrantFmodataToFullAccess !== 'boolean') fail(path, `${db.name}: devGrantFmodataToFullAccess must be the boolean true or false`);
    if ('localFileAccess' in db && typeof db.localFileAccess !== 'boolean') fail(path, `${db.name}: localFileAccess must be the boolean true or false`);
    if (db.localFileAccess === true && !loopback) fail(path, `${db.name}: localFileAccess is only permitted on loopback listen hosts (127.0.0.1, ::1, localhost)`);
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
  const rawAdmin = raw.admin ?? {};
  if (typeof rawAdmin !== 'object' || Array.isArray(rawAdmin)) fail(path, 'admin must be an object');
  if ('credentialsFile' in rawAdmin && (typeof rawAdmin.credentialsFile !== 'string' || !rawAdmin.credentialsFile.trim())) {
    fail(path, 'admin.credentialsFile must be a non-empty string path');
  }
  const admin: AdminConfig = { ...DEFAULT_ADMIN, ...rawAdmin };
  for (const k of ['tokenMinutes', 'maxTokens', 'maxUploadBytes'] as const) {
    if (!Number.isInteger(admin[k]) || admin[k] < 1) fail(path, `admin.${k} must be a positive integer`);
  }
  if (admin.tokenSeconds !== undefined && (!Number.isInteger(admin.tokenSeconds) || admin.tokenSeconds < 1)) {
    fail(path, 'admin.tokenSeconds must be a positive integer');
  }
  if (admin.lockoutSeconds !== undefined && (!Number.isInteger(admin.lockoutSeconds) || admin.lockoutSeconds < 1)) {
    fail(path, 'admin.lockoutSeconds must be a positive integer');
  }
  const MAX_ADMIN_TOKEN_SECONDS = 24 * 3600;
  const effectiveAdminTokenSec = admin.tokenSeconds ?? admin.tokenMinutes * 60;
  if (admin.tokenMinutes * 60 > MAX_ADMIN_TOKEN_SECONDS || effectiveAdminTokenSec > MAX_ADMIN_TOKEN_SECONDS) {
    fail(path, `admin token lifetime must be at most ${MAX_ADMIN_TOKEN_SECONDS} seconds (24 hours)`);
  }
  if (admin.maxUploadBytes > 2 * 1024 * 1024 * 1024) {
    fail(path, 'admin.maxUploadBytes must be at most 2 GiB');
  }
  if (!admin.credentialsFile) {
    admin.credentialsFile = resolve(dirname(resolve(path)), 'admin.json');
  }
  const rawFmsHttp = raw.fmsHttp ?? raw.fmsWire ?? {};
  if (typeof rawFmsHttp !== 'object' || Array.isArray(rawFmsHttp)) fail(path, 'fmsHttp must be an object');
  const rawAllowed = rawFmsHttp.allowedHosts ?? [];
  if (!Array.isArray(rawAllowed)) fail(path, 'fmsHttp.allowedHosts must be an array');
  const allowedHosts: FmsAllowedHostConfig[] = [];
  for (const h of rawAllowed) {
    if (!h || typeof h !== 'object' || typeof h.host !== 'string' || !h.host.trim()) {
      fail(path, 'each fmsHttp.allowedHosts entry requires a non-empty host string');
    }
    if ('port' in h && (!Number.isInteger(h.port) || h.port < 1 || h.port > 65535)) {
      fail(path, `fmsHttp.allowedHosts[${h.host}].port must be 1-65535`);
    }
    if ('allowedCidrs' in h && (!Array.isArray(h.allowedCidrs) || !h.allowedCidrs.every((c: unknown) => typeof c === 'string' && c.trim()))) {
      fail(path, `fmsHttp.allowedHosts[${h.host}].allowedCidrs must be an array of CIDR strings`);
    }
    if ('caFile' in h && (typeof h.caFile !== 'string' || !h.caFile.trim())) {
      fail(path, `fmsHttp.allowedHosts[${h.host}].caFile must be a non-empty string path`);
    }
    if ('allowInsecureTlsOptIn' in h && typeof h.allowInsecureTlsOptIn !== 'boolean') {
      fail(path, `fmsHttp.allowedHosts[${h.host}].allowInsecureTlsOptIn must be boolean`);
    }
    if ('label' in h && typeof h.label !== 'string') {
      fail(path, `fmsHttp.allowedHosts[${h.host}].label must be a string`);
    }
    allowedHosts.push({
      host: h.host.trim().toLowerCase(),
      port: h.port ?? 443,
      ...(h.allowedCidrs ? { allowedCidrs: h.allowedCidrs } : {}),
      ...(h.caFile ? { caFile: h.caFile } : {}),
      ...(h.allowInsecureTlsOptIn !== undefined ? { allowInsecureTlsOptIn: h.allowInsecureTlsOptIn } : {}),
      ...(h.label ? { label: h.label } : {}),
    });
  }
  if ('allowPublicHosts' in rawFmsHttp && typeof rawFmsHttp.allowPublicHosts !== 'boolean') {
    fail(path, 'fmsHttp.allowPublicHosts must be boolean');
  }
  const fmsLimits = {
    connectTimeoutMs: rawFmsHttp.limits?.connectTimeoutMs ?? DEFAULT_FMS_HTTP_LIMITS.connectTimeoutMs,
    operationTimeoutMs: rawFmsHttp.limits?.operationTimeoutMs ?? DEFAULT_FMS_HTTP_LIMITS.operationTimeoutMs,
    maxResponseBytes: rawFmsHttp.limits?.maxResponseBytes ?? DEFAULT_FMS_HTTP_LIMITS.maxResponseBytes,
    maxConnections: rawFmsHttp.limits?.maxConnections ?? DEFAULT_FMS_HTTP_LIMITS.maxConnections,
  };
  for (const [k, v] of Object.entries(fmsLimits)) {
    if (!Number.isInteger(v) || (v as number) < 1) fail(path, `fmsHttp.limits.${k} must be a positive integer`);
  }
  const fmsHttp: FmsHttpConfig = {
    allowedHosts,
    allowPublicHosts: rawFmsHttp.allowPublicHosts !== false,
    limits: fmsLimits,
  };
  const rawPortal = (raw as { portal?: PortalConfig }).portal;
  const portalDir = dirname(resolve(path));
  const portal: PortalConfig = {
    dataFile: rawPortal?.dataFile ? resolve(portalDir, rawPortal.dataFile) : join(portalDir, 'portal.json'),
    keyFile: rawPortal?.keyFile ? resolve(portalDir, rawPortal.keyFile) : join(portalDir, 'portal.key'),
    mail: rawPortal?.mail,
    github: rawPortal?.github,
    stripe: rawPortal?.stripe,
  };
  return { ...(raw as ServerConfig), limits, client, admin, fmsHttp, portal };
}

/** Atomically persist the databases array into config.json, preserving all other configuration fields. */
export function saveConfigDatabases(configPath: string, databases: DatabaseConfig[]): void {
  const absConfig = resolve(configPath);
  const parentDir = dirname(absConfig);
  const parentSt = lstatSync(parentDir);
  if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    throw new Error(`config parent directory is not a real directory: ${parentDir}`);
  }
  const existingSt = lstatSync(absConfig);
  if (existingSt.isSymbolicLink() || !existingSt.isFile()) {
    throw new Error(`config file is not a regular file: ${absConfig}`);
  }
  const mode = existingSt.mode & 0o777;
  const raw = JSON.parse(readFileSync(absConfig, 'utf8')) as Record<string, unknown>;
  raw.databases = databases.map((d) => ({
    name: d.name,
    file: d.file,
    ...(d.readOnly !== undefined ? { readOnly: d.readOnly } : {}),
    ...(d.closed === true ? { closed: true } : {}),
    ...(d.devGrantFmodataToFullAccess !== undefined ? { devGrantFmodataToFullAccess: d.devGrantFmodataToFullAccess } : {}),
    ...(d.devGrantClientToFullAccess !== undefined ? { devGrantClientToFullAccess: d.devGrantClientToFullAccess } : {}),
    ...(d.localFileAccess !== undefined ? { localFileAccess: d.localFileAccess } : {}),
  }));

  const realParent = realpathSync(parentDir);
  const tmpPath = join(realParent, `.config-${randomBytes(12).toString('hex')}.tmp`);
  const payload = Buffer.from(JSON.stringify(raw, null, 2) + '\n', 'utf8');
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(tmpPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, mode || 0o600);
    if (mode) fchmodSync(fd, mode);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error('temporary config file has unexpected identity');
    let offset = 0;
    while (offset < payload.length) {
      const n = writeSync(fd, payload, offset, payload.length - offset, offset);
      if (n <= 0) throw new Error('short write while saving config');
      offset += n;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, absConfig);
    renamed = true;
    syncDirectory(realParent);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (!renamed) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
}
