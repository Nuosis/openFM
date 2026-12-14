// Lifecycle manager for outbound native FileMaker Server connections and authenticated remote file bindings.
// Each browser binding owns its own dedicated FmsWireClient socket and bounded FmsWireSnapshot.
import { createHash, randomUUID } from 'node:crypto';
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
  client: FmsWireClient;
  snapshot: FmsWireSnapshot;
}

const DISCOVERY_IDLE_MS = 5 * 60_000;
const DISCONNECT_TIMEOUT_MS = 3_000;

export class FmsWireSource {
  private readonly config: FmsWireConfig;
  private readonly onBeforeCapacityCheck?: () => void;
  private readonly connections = new Map<string, DiscoveryConnection>();
  private readonly bindings = new Map<string, RemoteFileBinding>();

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

  async listFiles(connectionId: string): Promise<{ connectionId: string; files: FmsHostedFileEntry[] }> {
    const conn = this.connections.get(connectionId);
    if (!conn) {
      throw new FmsWireError('disconnected', 'Remote FileMaker Server connection not found or expired');
    }
    conn.lastUsedAt = Date.now();
    const files = await conn.client.listHostedFiles();
    return { connectionId, files };
  }

  deleteConnection(connectionId: string): boolean {
    const conn = this.connections.get(connectionId);
    if (!conn) return false;
    this.connections.delete(connectionId);
    this.disconnectBounded(conn.client);
    return true;
  }

  /**
   * Open a dedicated authenticated native wire session for one browser file binding.
   * Re-validates destination/TLS policy on the new socket so discovery and file sessions stay isolated.
   */
  async openFileBinding(params: {
    connectionId: string;
    file: string;
    account: string;
    secret: string;
  }): Promise<{ binding: Binding; hostLabel: string; serverVersion: string; tlsAuthorized: boolean }> {
    const conn = this.connections.get(params.connectionId);
    if (!conn) {
      throw new FmsWireError('disconnected', 'Remote FileMaker Server connection not found or expired');
    }
    conn.lastUsedAt = Date.now();
    this.sweepStale();
    if (this.connections.size + this.bindings.size >= this.config.limits.maxConnections) {
      throw new FmsWireError('resource-limit', 'Maximum concurrent FileMaker Server connections reached');
    }

    const client = new FmsWireClient(this.config);
    try {
      const meta = await client.connect({
        target: { host: conn.targetHost, port: conn.targetPort },
        acceptUntrustedTls: conn.acceptUntrustedTls,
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
        readOnly: true,
      };
      this.bindings.set(scope, {
        scope,
        dbId,
        hostLabel,
        fileName: params.file,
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
