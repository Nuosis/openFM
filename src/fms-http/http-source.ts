// Lifecycle manager for outbound FileMaker Server official HTTPS connections (Data API + OData v4).
// Zero port-5003 binary wire traffic; zero client spoofing.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Binding, Principal } from '../auth/sessions.ts';
import { newScope } from '../auth/sessions.ts';
import { FmsHttpError } from './errors.ts';
import { fmsHttpsGet, fetchRemoteHttpMetadata, FmsHttpSnapshot } from './metadata.ts';
import { parseFmsTarget, resolveAndValidateTarget } from './policy.ts';
import type { FmsRemoteRuntimeConfig } from './remote-runtime.ts';
import type { FmsHostedFileEntry, FmsHttpConfig } from './types.ts';

interface DiscoveryConnection {
  id: string;
  targetHost: string;
  targetPort: number;
  resolvedIp: string;
  ca?: Buffer;
  acceptUntrustedTls: boolean;
  serverVersion: string;
  createdAt: number;
  lastUsedAt: number;
}

interface RemoteFileBinding {
  scope: string;
  dbId: string;
  hostLabel: string;
  fileName: string;
  targetHost: string;
  httpsPort: number;
  resolvedIp: string;
  ca?: Buffer;
  acceptUntrustedTls: boolean;
  account: string;
  secret: string;
  snapshot: FmsHttpSnapshot;
  generation: number;
  designDirty: boolean;
}

const DISCOVERY_TTL_MS = 10 * 60_000;

function remoteDbId(hostLabel: string, fileName: string): string {
  const hash = createHash('sha256').update(`${hostLabel}\0${fileName}`).digest('hex').slice(0, 16);
  return `fms_${hash}`;
}

function remoteHttpPrincipal(database: string, generation: number, account: string): Principal {
  return {
    database,
    generation,
    accountId: 1,
    accountName: account,
    privilegeSetId: 1,
    privilegeSetName: 'FileMaker Server (HTTPS)',
    profile: { kind: 'all-records', raw: '5503' },
    devOverride: false,
    channel: 'client',
    remoteHttp: true,
    layouts: { kind: 'all-layouts', raw: 'df', design: true },
  };
}

export class FmsHttpSource {
  private readonly config: FmsHttpConfig;
  private readonly connections = new Map<string, DiscoveryConnection>();
  private readonly bindings = new Map<string, RemoteFileBinding>();
  private readonly onBeforeCapacityCheck?: () => void;

  constructor(config: FmsHttpConfig, onBeforeCapacityCheck?: () => void) {
    this.config = config;
    this.onBeforeCapacityCheck = onBeforeCapacityCheck;
  }

  get fmsConfig(): FmsHttpConfig {
    return this.config;
  }

  allowedHostsSummary(): Array<{ host: string; port: number; label: string; allowInsecureTlsOptIn: boolean }> {
    return this.config.allowedHosts.map((h) => ({
      host: h.host,
      port: h.port ?? 443,
      label: h.label ?? h.host,
      allowInsecureTlsOptIn: h.allowInsecureTlsOptIn === true,
    }));
  }

  private sweepExpiredConnections(): void {
    const now = Date.now();
    for (const [id, c] of this.connections) {
      if (now - c.lastUsedAt > DISCOVERY_TTL_MS) this.connections.delete(id);
    }
  }

  private assertCapacity(): void {
    this.sweepExpiredConnections();
    if (this.connections.size + this.bindings.size >= this.config.limits.maxConnections) {
      this.onBeforeCapacityCheck?.();
      this.sweepExpiredConnections();
    }
    if (this.connections.size + this.bindings.size >= this.config.limits.maxConnections) {
      throw new FmsHttpError('resource-limit', 'Maximum concurrent FileMaker Server connections reached');
    }
  }

  /** Validate host against SSRF policy and probe official GET /fmi/data/vLatest/productInfo over TLS. */
  async createConnection(hostInput: string, acceptUntrustedTls = false): Promise<{
    connectionId: string;
    host: string;
    port: number;
    label: string;
    serverVersion: string;
    tlsAuthorized: boolean;
  }> {
    this.assertCapacity();
    const target = parseFmsTarget(hostInput);
    const dest = await resolveAndValidateTarget(target, this.config);
    const insecureAllowed = acceptUntrustedTls && dest.entry.allowInsecureTlsOptIn === true;
    if (acceptUntrustedTls && !dest.entry.allowInsecureTlsOptIn) {
      throw new FmsHttpError('tls-untrusted', `Operator policy does not allow untrusted TLS opt-in for ${dest.host}`);
    }
    const ca = dest.entry.caFile ? readFileSync(dest.entry.caFile) : undefined;

    const probe = await fmsHttpsGet({
      host: dest.host,
      port: dest.port,
      resolvedIp: dest.resolvedIp,
      path: '/fmi/data/vLatest/productInfo',
      headers: { Accept: 'application/json' },
      ca,
      acceptUntrustedTls: insecureAllowed,
      timeoutMs: this.config.limits.connectTimeoutMs,
    });

    let serverVersion = 'FileMaker Server';
    if (probe.status >= 200 && probe.status < 300) {
      try {
        const parsed = JSON.parse(probe.bodyText) as { response?: { productInfo?: { name?: string; version?: string } } };
        const pi = parsed.response?.productInfo;
        if (pi?.name || pi?.version) {
          serverVersion = [pi.name, pi.version].filter(Boolean).join(' ');
        }
      } catch { /* keep default */ }
    } else if (probe.status !== 404 && probe.status !== 401 && probe.status !== 403) {
      throw new FmsHttpError('fms-unreachable', `FileMaker Server HTTPS probe returned HTTP ${probe.status}`);
    }

    const id = `fmsconn_${randomUUID()}`;
    const now = Date.now();
    this.connections.set(id, {
      id,
      targetHost: dest.host,
      targetPort: dest.port,
      resolvedIp: dest.resolvedIp,
      ca,
      acceptUntrustedTls: insecureAllowed,
      serverVersion,
      createdAt: now,
      lastUsedAt: now,
    });

    return {
      connectionId: id,
      host: dest.host,
      port: dest.port,
      label: dest.entry.label ?? dest.host,
      serverVersion,
      tlsAuthorized: !insecureAllowed,
    };
  }

  /** List hosted databases via official GET /fmi/data/vLatest/databases with Basic auth. */
  async listFiles(
    connectionId: string,
    credentials?: { account: string; given: string },
  ): Promise<{ files: FmsHostedFileEntry[]; totalHosted: number; filteredByAccount: boolean }> {
    this.sweepExpiredConnections();
    const conn = this.connections.get(connectionId);
    if (!conn) throw new FmsHttpError('disconnected', 'Remote FileMaker Server connection not found or expired');
    conn.lastUsedAt = Date.now();

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (credentials?.account) {
      const basic = Buffer.from(`${credentials.account}:${credentials.given}`, 'utf8').toString('base64');
      headers.Authorization = ['Basic', basic].join(' ');
    }

    const res = await fmsHttpsGet({
      host: conn.targetHost,
      port: conn.targetPort,
      resolvedIp: conn.resolvedIp,
      path: '/fmi/data/vLatest/databases',
      headers,
      ca: conn.ca,
      acceptUntrustedTls: conn.acceptUntrustedTls,
      timeoutMs: this.config.limits.operationTimeoutMs,
    });

    if (res.status === 401 || res.status === 403) {
      throw new FmsHttpError('sign-in-failed', 'FileMaker Server rejected the provided credentials for database listing');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new FmsHttpError('protocol-unsupported', `FileMaker Server database list failed (HTTP ${res.status})`);
    }
    let parsed: { response?: { databases?: Array<{ name?: string }> } };
    try {
      parsed = JSON.parse(res.bodyText);
    } catch {
      throw new FmsHttpError('protocol-malformed', 'FileMaker Server returned invalid JSON for database list');
    }
    const dbs = (parsed.response?.databases ?? [])
      .map((d) => (typeof d.name === 'string' ? d.name.trim() : ''))
      .filter(Boolean)
      .map((name) => ({ name }));

    return {
      files: dbs,
      totalHosted: dbs.length,
      filteredByAccount: Boolean(credentials?.account),
    };
  }

  deleteConnection(connectionId: string): boolean {
    return this.connections.delete(connectionId);
  }

  async openFileBinding(params: {
    connectionId: string;
    expectedHost?: string;
    file: string;
    account: string;
    secret: string;
  }): Promise<{ binding: Binding; snapshot: FmsHttpSnapshot; hostLabel: string }> {
    this.sweepExpiredConnections();
    const conn = this.connections.get(params.connectionId);
    if (!conn) throw new FmsHttpError('disconnected', 'Remote FileMaker Server connection not found or expired');
    if (params.expectedHost) {
      const exp = parseFmsTarget(params.expectedHost);
      if (exp.host !== conn.targetHost || exp.port !== conn.targetPort) {
        throw new FmsHttpError('host-not-allowed', 'Connection does not match expected saved host');
      }
    }
    conn.lastUsedAt = Date.now();
    return this.openDirectFileBinding({
      host: conn.targetPort === 443 ? conn.targetHost : `${conn.targetHost}:${conn.targetPort}`,
      file: params.file,
      account: params.account,
      secret: params.secret,
      acceptUntrustedTls: conn.acceptUntrustedTls,
    });
  }

  async openDirectFileBinding(params: {
    host: string;
    file: string;
    account: string;
    secret: string;
    acceptUntrustedTls?: boolean;
  }): Promise<{ binding: Binding; snapshot: FmsHttpSnapshot; hostLabel: string }> {
    this.assertCapacity();
    const target = parseFmsTarget(params.host);
    const dest = await resolveAndValidateTarget(target, this.config);
    const insecureAllowed = params.acceptUntrustedTls === true && dest.entry.allowInsecureTlsOptIn === true;
    if (params.acceptUntrustedTls && !dest.entry.allowInsecureTlsOptIn) {
      throw new FmsHttpError('tls-untrusted', `Operator policy does not allow untrusted TLS opt-in for ${dest.host}`);
    }
    const ca = dest.entry.caFile ? readFileSync(dest.entry.caFile) : undefined;
    const fileName = params.file.trim().replace(/\.fmp12$/i, '');
    if (!fileName) throw new FmsHttpError('invalid-target', 'FileMaker database name is required');

    const rtCfg: FmsRemoteRuntimeConfig = {
      host: dest.host,
      httpsPort: dest.port,
      resolvedIp: dest.resolvedIp,
      database: fileName,
      account: params.account,
      password: params.secret,
      acceptUntrustedTls: insecureAllowed,
      ca,
      timeoutMs: this.config.limits.operationTimeoutMs,
    };

    const meta = await fetchRemoteHttpMetadata(rtCfg);
    const hostLabel = dest.entry.label ?? (dest.port === 443 ? dest.host : `${dest.host}:${dest.port}`);
    const dbId = remoteDbId(hostLabel, fileName);
    const scope = newScope();
    const snapshot = new FmsHttpSnapshot(fileName, 1, meta);

    const record: RemoteFileBinding = {
      scope,
      dbId,
      hostLabel,
      fileName,
      targetHost: dest.host,
      httpsPort: dest.port,
      resolvedIp: dest.resolvedIp,
      ca,
      acceptUntrustedTls: insecureAllowed,
      account: params.account,
      secret: params.secret,
      snapshot,
      generation: 1,
      designDirty: false,
    };
    this.bindings.set(scope, record);

    const binding: Binding = {
      dbId,
      database: fileName,
      principal: remoteHttpPrincipal(fileName, 1, params.account),
      generation: 1,
      createdAt: Date.now(),
      scope,
      sourceKind: 'fms-http',
      sourceLabel: hostLabel,
      readOnly: false,
    };

    return { binding, snapshot, hostLabel };
  }

  acquire(binding: Binding): { snapshot: FmsHttpSnapshot; release: () => void } | undefined {
    const rec = this.bindings.get(binding.scope);
    if (!rec) return undefined;
    return { snapshot: rec.snapshot, release: () => {} };
  }

  getRuntimeConfig(binding: Binding): FmsRemoteRuntimeConfig | undefined {
    const rec = this.bindings.get(binding.scope);
    if (!rec) return undefined;
    return {
      host: rec.targetHost,
      httpsPort: rec.httpsPort,
      resolvedIp: rec.resolvedIp,
      database: rec.fileName,
      account: rec.account,
      password: rec.secret,
      acceptUntrustedTls: rec.acceptUntrustedTls,
      ca: rec.ca,
      timeoutMs: this.config.limits.operationTimeoutMs,
    };
  }

  async refreshBindingSnapshot(binding: Binding): Promise<FmsHttpSnapshot> {
    const rec = this.bindings.get(binding.scope);
    if (!rec) throw new FmsHttpError('disconnected', 'Remote FileMaker Server session is disconnected or expired');
    const rtCfg = this.getRuntimeConfig(binding)!;
    const meta = await fetchRemoteHttpMetadata(rtCfg);
    rec.snapshot.retire();
    rec.generation += 1;
    rec.snapshot = new FmsHttpSnapshot(rec.fileName, rec.generation, meta);
    rec.designDirty = false;
    binding.generation = rec.generation;
    binding.principal = { ...binding.principal, generation: rec.generation };
    return rec.snapshot;
  }

  markSiblingDesignDirty(committingBinding: Binding): void {
    const src = this.bindings.get(committingBinding.scope);
    if (!src) return;
    for (const [scope, rec] of this.bindings) {
      if (scope !== committingBinding.scope && rec.dbId === src.dbId) {
        rec.designDirty = true;
      }
    }
  }

  isBindingDesignDirty(binding: Binding): boolean {
    return this.bindings.get(binding.scope)?.designDirty === true;
  }

  disposeBinding(binding: Binding): void {
    const rec = this.bindings.get(binding.scope);
    if (rec) {
      rec.snapshot.retire();
      this.bindings.delete(binding.scope);
    }
  }

  closeAll(): void {
    for (const rec of this.bindings.values()) rec.snapshot.retire();
    this.bindings.clear();
    this.connections.clear();
  }
}
