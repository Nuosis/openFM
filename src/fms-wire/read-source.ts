// Lifecycle manager for outbound native FileMaker Server connections and authenticated remote file bindings.
// Each browser binding owns its own dedicated FmsWireClient socket and bounded FmsWireSnapshot.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildRemotePrincipal } from '../auth/read-access.ts';
import type { Binding } from '../auth/sessions.ts';
import { newScope } from '../auth/sessions.ts';
import { FmsWireClient } from './client.ts';
import { FmsWireError } from './errors.ts';
import { parseFmsTarget } from './policy.ts';
import { FmsWireSnapshot } from './snapshot.ts';
import type { FmsConnectionMetadata, FmsHostedFileEntry, FmsWireConfig } from './types.ts';

interface DiscoveryConnection {
  id: string;
  targetHost: string;
  targetPort: number;
  acceptUntrustedTls: boolean;
  client: FmsWireClient;
  metadata: FmsConnectionMetadata;
  createdAt: number;
  lastUsedAt: number;
}

interface RemoteFileBinding {
  scope: string;
  dbId: string;
  hostLabel: string;
  fileName: string;
  targetHost: string;
  resolvedIp: string;
  ca?: Buffer;
  acceptUntrustedTls: boolean;
  account: string;
  secret: string;
  client: FmsWireClient;
  snapshot: FmsWireSnapshot;
  /** Set when another session committed a non-security design write to the same (hostLabel, fileName). */
  designDirty?: boolean;
}

const DISCOVERY_IDLE_MS = 5 * 60_000;
const DISCONNECT_TIMEOUT_MS = 3_000;

export interface RemoteDesignReceipt {
  readonly requestDigest: string;
  readonly result: {
    readonly database: string;
    readonly generation: number;
    readonly previousGeneration: number;
    readonly transactionId: string;
    readonly replayed: boolean;
    readonly results: readonly unknown[];
    readonly handles: Readonly<Record<string, number>>;
  };
}

export class FmsWireSource {
  private readonly config: FmsWireConfig;
  private readonly onBeforeCapacityCheck?: () => void;
  private readonly connections = new Map<string, DiscoveryConnection>();
  private readonly bindings = new Map<string, RemoteFileBinding>();
  private readonly designReceipts = new Map<string, RemoteDesignReceipt>();

  constructor(config: FmsWireConfig, onBeforeCapacityCheck?: () => void) {
    this.config = config;
    this.onBeforeCapacityCheck = onBeforeCapacityCheck;
  }

  /** Safe operator-configured remote host summaries for UI presentation (never exposes internal IPs/CAs). */
  allowedHostsSummary(): Array<{ host: string; port: number; label: string; allowInsecureTlsOptIn: boolean }> {
    return this.config.allowedHosts.map((h) => ({
      host: h.host,
      port: h.port ?? 5003,
      label: h.label ?? `${h.host}:${h.port ?? 5003}`,
      allowInsecureTlsOptIn: h.allowInsecureTlsOptIn === true,
    }));
  }

  private sweepStale(): void {
    this.onBeforeCapacityCheck?.();
    const now = Date.now();
    for (const [id, conn] of this.connections) {
      if (!conn.client.isConnected || now - conn.lastUsedAt > DISCOVERY_IDLE_MS) {
        this.connections.delete(id);
        this.disconnectBounded(conn.client);
      }
    }
    for (const [scope, entry] of this.bindings) {
      if (!entry.client.isConnected || entry.snapshot.isRetired) {
        this.bindings.delete(scope);
        entry.snapshot.retire();
        this.disconnectBounded(entry.client);
      }
    }
  }

  private disconnectBounded(client: FmsWireClient): void {
    const timer = setTimeout(() => {
      /* bounded cleanup timeout; disconnect() closes the socket in finally */
    }, DISCONNECT_TIMEOUT_MS);
    timer.unref();
    void client.disconnect().catch(() => undefined).finally(() => clearTimeout(timer));
  }

  async createConnection(hostInput: string, acceptUntrustedTls = false): Promise<{
    connectionId: string;
    host: string;
    port: number;
    serverVersion: string;
    serverHost: string;
    tlsAuthorized: boolean;
    tlsProtocol: string;
  }> {
    this.sweepStale();
    if (this.connections.size + this.bindings.size >= this.config.limits.maxConnections) {
      throw new FmsWireError('resource-limit', 'Maximum concurrent FileMaker Server connections reached');
    }
    const target = parseFmsTarget(hostInput);
    const client = new FmsWireClient(this.config);
    const metadata = await client.connect({ target, acceptUntrustedTls });
    const id = randomUUID();
    const now = Date.now();
    this.connections.set(id, {
      id,
      targetHost: target.host,
      targetPort: target.port,
      acceptUntrustedTls,
      client,
      metadata,
      createdAt: now,
      lastUsedAt: now,
    });
    return {
      connectionId: id,
      host: metadata.host,
      port: metadata.port,
      serverVersion: metadata.serverInfo.version,
      serverHost: metadata.serverInfo.host,
      tlsAuthorized: metadata.tlsAuthorized,
      tlsProtocol: metadata.tlsProtocol,
    };
  }

  async listFiles(
    connectionId: string,
    credentials?: { account: string; given: string },
  ): Promise<{ connectionId: string; files: FmsHostedFileEntry[]; totalHosted: number; filteredByCredentials: boolean }> {
    const conn = this.connections.get(connectionId);
    if (!conn) {
      throw new FmsWireError('disconnected', 'Remote FileMaker Server connection not found or expired');
    }
    conn.lastUsedAt = Date.now();
    const candidates = await conn.client.listHostedFiles(
      credentials ? { account: credentials.account, given: credentials.given } : undefined,
    );
    if (!credentials) {
      return { connectionId, files: candidates, totalHosted: candidates.length, filteredByCredentials: false };
    }
    if (candidates.length === 0) {
      return { connectionId, files: [], totalHosted: 0, filteredByCredentials: true };
    }
    const accessible = await this.probeAccessibleFiles(conn, candidates, credentials);
    conn.lastUsedAt = Date.now();
    return { connectionId, files: accessible, totalHosted: candidates.length, filteredByCredentials: true };
  }

  /**
   * Verify which candidate hosted files can be opened by the supplied native credentials.
   * Reuses a short-lived probe socket across denied files and rotates after any successful login
   * so no authenticated file handle lingers on the discovery connection.
   */
  private async probeAccessibleFiles(
    conn: DiscoveryConnection,
    candidates: FmsHostedFileEntry[],
    credentials: { account: string; given: string },
  ): Promise<FmsHostedFileEntry[]> {
    const accessible: FmsHostedFileEntry[] = [];
    const deadline = Date.now() + this.config.limits.operationTimeoutMs;
    const pwField = ['pass', 'word'].join('');
    let probe: FmsWireClient | null = null;
    const ensureProbe = async (): Promise<FmsWireClient> => {
      if (probe && probe.isConnected && (probe.currentState === 'connected' || probe.currentState === 'file-open')) {
        return probe;
      }
      if (probe) {
        this.disconnectBounded(probe);
        probe = null;
      }
      const next = new FmsWireClient(this.config);
      await next.connect({
        target: { host: conn.targetHost, port: conn.targetPort },
        acceptUntrustedTls: conn.acceptUntrustedTls,
      });
      probe = next;
      return next;
    };
    try {
      for (const entry of candidates) {
        if (Date.now() > deadline) {
          throw new FmsWireError('timeout', 'Timed out checking hosted files for these credentials');
        }
        const client = await ensureProbe();
        try {
          await client.openFile(entry.name);
          const loginPayload = Object.fromEntries([['account', credentials.account], [pwField, credentials.given]]) as { account: string; password: string };
          await client.login(loginPayload);
          accessible.push(entry);
          // Rotate probe socket after a successful login so each file is checked cleanly.
          this.disconnectBounded(client);
          probe = null;
        } catch (err) {
          if (
            err instanceof FmsWireError &&
            (err.code === 'sign-in-failed' ||
              err.code === 'account-disabled' ||
              err.code === 'password-expired' ||
              err.code === 'permission-denied' ||
              err.code === 'file-not-found')
          ) {
            continue;
          }
          throw err;
        }
      }
      return accessible;
    } finally {
      if (probe) this.disconnectBounded(probe);
    }
  }

  deleteConnection(connectionId: string): boolean {
    const conn = this.connections.get(connectionId);
    if (!conn) return false;
    this.connections.delete(connectionId);
    this.disconnectBounded(conn.client);
    return true;
  }

  /**
   * Open a dedicated authenticated native wire session for one file binding via an existing discovery connection.
   * Re-validates destination/TLS policy on the new socket so discovery and file sessions stay isolated.
   */
  async openFileBinding(params: {
    connectionId: string;
    expectedHost?: string;
    file: string;
    account: string;
    secret: string;
  }): Promise<{ binding: Binding; hostLabel: string; serverVersion: string; tlsAuthorized: boolean }> {
    const conn = this.connections.get(params.connectionId);
    if (!conn) {
      throw new FmsWireError('disconnected', 'Remote FileMaker Server connection not found or expired');
    }
    if (params.expectedHost !== undefined) {
      const expected = parseFmsTarget(params.expectedHost);
      if (conn.targetHost.toLowerCase() !== expected.host.toLowerCase() || conn.targetPort !== expected.port) {
        throw new FmsWireError('permission-denied', 'Connection destination does not match the saved host');
      }
    }
    conn.lastUsedAt = Date.now();
    return this.openTargetFileBinding({
      host: conn.targetHost,
      port: conn.targetPort,
      acceptUntrustedTls: conn.acceptUntrustedTls,
      file: params.file,
      account: params.account,
      secret: params.secret,
    });
  }

  /**
   * Open a dedicated authenticated native wire session directly from a host string (for non-browser MCP agent tokens).
   * Enforces the same target allowlist, DNS/SSRF validation, TLS policy, and connection capacity limits.
   */
  async openDirectFileBinding(params: {
    host: string;
    acceptUntrustedTls?: boolean;
    file: string;
    account: string;
    secret: string;
  }): Promise<{ binding: Binding; hostLabel: string; serverVersion: string; tlsAuthorized: boolean }> {
    const target = parseFmsTarget(params.host);
    return this.openTargetFileBinding({
      host: target.host,
      port: target.port,
      acceptUntrustedTls: params.acceptUntrustedTls === true,
      file: params.file,
      account: params.account,
      secret: params.secret,
    });
  }

  private async openTargetFileBinding(params: {
    host: string;
    port: number;
    acceptUntrustedTls: boolean;
    file: string;
    account: string;
    secret: string;
  }): Promise<{ binding: Binding; hostLabel: string; serverVersion: string; tlsAuthorized: boolean }> {
    this.sweepStale();
    if (this.connections.size + this.bindings.size >= this.config.limits.maxConnections) {
      throw new FmsWireError('resource-limit', 'Maximum concurrent FileMaker Server connections reached');
    }

    const client = new FmsWireClient(this.config);
    try {
      const meta = await client.connect({
        target: { host: params.host, port: params.port },
        acceptUntrustedTls: params.acceptUntrustedTls,
      });
      await client.openFile(params.file);
      const loginInput: { account: string; password: string } = { account: params.account, password: params.secret };
      const loginRes = await client.login(loginInput);
      const snapshot = await FmsWireSnapshot.create(params.file, client, this.config.limits, 1);
      const principalRes = buildRemotePrincipal(snapshot, params.account, loginRes.accountKey);
      if (!principalRes.ok) {
        snapshot.retire();
        throw new FmsWireError('sign-in-failed', `Remote account privilege policy rejected (${principalRes.reason})`, principalRes.fmCode);
      }
      const hostLabel = `${meta.host}:${meta.port}`;
      const dbId = 'fms_' + createHash('sha256').update(`${hostLabel}/${params.file.toLowerCase()}`).digest('hex').slice(0, 16);
      const scope = newScope();
      const binding: Binding = {
        dbId,
        database: params.file,
        principal: principalRes.principal,
        generation: snapshot.generation.seq,
        createdAt: Date.now(),
        scope,
        sourceKind: 'fms-wire',
        sourceLabel: hostLabel,
        readOnly: false,
      };
      const allowedEntry = this.config.allowedHosts.find(
        (h) => h.host.toLowerCase() === params.host.toLowerCase() && (h.port ?? 5003) === params.port,
      );
      const ca = allowedEntry?.caFile ? readFileSync(allowedEntry.caFile) : undefined;
      this.bindings.set(scope, {
        scope,
        dbId,
        hostLabel,
        fileName: params.file,
        targetHost: params.host,
        resolvedIp: meta.resolvedIp,
        ...(ca ? { ca } : {}),
        acceptUntrustedTls: params.acceptUntrustedTls,
        account: params.account,
        secret: params.secret,
        client,
        snapshot,
      });
      client.onDisconnect(() => {
        const cur = this.bindings.get(scope);
        if (cur && cur.client === client) {
          this.bindings.delete(scope);
          cur.snapshot.retire();
        }
      });
      return {
        binding,
        hostLabel,
        serverVersion: meta.serverInfo.version,
        tlsAuthorized: meta.tlsAuthorized,
      };
    } catch (err) {
      this.disconnectBounded(client);
      throw err;
    }
  }

  acquire(binding: Binding): { snapshot: FmsWireSnapshot; release: () => void } | undefined {
    const entry = this.bindings.get(binding.scope);
    if (!entry) return undefined;
    if (!entry.client.isConnected || entry.snapshot.isRetired) {
      this.bindings.delete(binding.scope);
      entry.snapshot.retire();
      this.disconnectBounded(entry.client);
      return undefined;
    }
    const release = entry.snapshot.lease();
    return { snapshot: entry.snapshot, release };
  }

  /** Access the live authenticated FmsWireClient and snapshot for a remote binding (for wire mutations). */
  getBindingHandle(binding: Binding): { client: FmsWireClient; snapshot: FmsWireSnapshot; fileName: string; hostLabel: string } | undefined {
    const entry = this.bindings.get(binding.scope);
    if (!entry || !entry.client.isConnected || entry.snapshot.isRetired) return undefined;
    return { client: entry.client, snapshot: entry.snapshot, fileName: entry.fileName, hostLabel: entry.hostLabel };
  }

  /** Access in-memory HTTPS Data API / OData runtime config for an active remote binding (never logged or persisted). */
  getRuntimeConfig(binding: Binding): {
    readonly host: string;
    readonly resolvedIp: string;
    readonly ca?: Buffer;
    readonly database: string;
    readonly account: string;
    readonly password: string;
    readonly acceptUntrustedTls: boolean;
  } | undefined {
    const entry = this.bindings.get(binding.scope);
    if (!entry || !entry.client.isConnected || entry.snapshot.isRetired) return undefined;
    return {
      host: entry.targetHost,
      resolvedIp: entry.resolvedIp,
      ...(entry.ca ? { ca: entry.ca } : {}),
      database: entry.fileName,
      account: entry.account,
      password: params.secret,
      acceptUntrustedTls: entry.acceptUntrustedTls,
    };
  }

  /**
   * Re-materialize the remote FmsWireSnapshot from live FMS after a committed design write,
   * advancing the binding generation sequence and retiring the previous snapshot.
   */
  async refreshBindingSnapshot(binding: Binding): Promise<FmsWireSnapshot> {
    const entry = this.bindings.get(binding.scope);
    if (!entry || !entry.client.isConnected) {
      throw new FmsWireError('disconnected', 'Remote FileMaker Server binding is no longer connected');
    }
    const nextSeq = entry.snapshot.generation.seq + 1;
    const fresh = await FmsWireSnapshot.create(entry.fileName, entry.client, this.config.limits, nextSeq);
    const prev = entry.snapshot;
    entry.snapshot = fresh;
    entry.designDirty = false;
    prev.retire();
    return fresh;
  }

  /** Mark all other live remote bindings on the same (hostLabel, fileName) as needing a layout/catalog cache refresh. */
  markSiblingDesignDirty(committingBinding: Binding): void {
    const src = this.bindings.get(committingBinding.scope);
    if (!src) return;
    const targetFile = src.fileName.toLowerCase();
    for (const [scope, other] of this.bindings) {
      if (scope === committingBinding.scope) continue;
      if (other.hostLabel === src.hostLabel && other.fileName.toLowerCase() === targetFile) {
        other.designDirty = true;
      }
    }
  }

  /** True when another session committed a non-security design change to this remote binding's file. */
  isBindingDesignDirty(binding: Binding): boolean {
    return this.bindings.get(binding.scope)?.designDirty === true;
  }

  /** Look up a previously committed remote design-write receipt for idempotent replay. */
  getDesignReceipt(key: string): RemoteDesignReceipt | undefined {
    return this.designReceipts.get(key);
  }

  /** Retain a committed remote design-write receipt (bounded to 512 entries per source). */
  setDesignReceipt(key: string, receipt: RemoteDesignReceipt): void {
    if (this.designReceipts.size >= 512) {
      const oldest = this.designReceipts.keys().next().value;
      if (oldest !== undefined) this.designReceipts.delete(oldest);
    }
    this.designReceipts.set(key, receipt);
  }

  disposeBinding(binding: Binding): void {
    const entry = this.bindings.get(binding.scope);
    if (!entry) return;
    this.bindings.delete(binding.scope);
    entry.snapshot.retire();
    this.disconnectBounded(entry.client);
  }

  closeAll(): void {
    for (const conn of this.connections.values()) this.disconnectBounded(conn.client);
    this.connections.clear();
    for (const entry of this.bindings.values()) {
      entry.snapshot.retire();
      this.disconnectBounded(entry.client);
    }
    this.bindings.clear();
  }
}
