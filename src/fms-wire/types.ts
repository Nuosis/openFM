// Types and defaults for openFM's outbound native FileMaker Server wire client (port 5003 / GIOP 1.2).

export type FmsWireState =
  | 'disconnected'
  | 'resolving'
  | 'tls'
  | 'interface-negotiated'
  | 'connected'
  | 'listing'
  | 'opening'
  | 'file-open'
  | 'authenticated'
  | 'ready'
  | 'closing'
  | 'closed';

export interface FmsAllowedHostConfig {
  /** Exact allowed FMS hostname (case-insensitive) or IP literal. */
  host: string;
  /** Allowed TCP port (default 5003). */
  port?: number;
  /** Optional explicit CIDR/IP allowlist for resolved addresses (required for private/LAN targets). */
  allowedCidrs?: string[];
  /** Optional path to a PEM CA bundle for trusting a private/self-signed FMS certificate. */
  caFile?: string;
  /** Operator opt-in permitting user-confirmed unverified TLS for this specific host only. Default false for configured entries. */
  allowInsecureTlsOptIn?: boolean;
  /** Optional human label shown in the client UI. */
  label?: string;
}

export interface FmsWireLimitsConfig {
  connectTimeoutMs: number;
  operationTimeoutMs: number;
  maxGiopFrameBytes: number;
  maxSubtreeBytes: number;
  maxMaterializedBytes: number;
  maxConnections: number;
}

export interface FmsWireConfig {
  /** Optional operator host presets and overrides (e.g., allowedCidrs for private/LAN targets, caFile, or label). */
  allowedHosts: FmsAllowedHostConfig[];
  /** Allow connecting to arbitrary public FileMaker Server hosts not listed in allowedHosts (SSRF private/loopback/metadata blocks still enforced). Default true. */
  allowPublicHosts?: boolean;
  limits: FmsWireLimitsConfig;
}

export const DEFAULT_FMS_WIRE_LIMITS: FmsWireLimitsConfig = Object.freeze({
  connectTimeoutMs: 10_000,
  operationTimeoutMs: 30_000,
  maxGiopFrameBytes: 16 * 1024 * 1024,
  maxSubtreeBytes: 64 * 1024 * 1024,
  maxMaterializedBytes: 128 * 1024 * 1024,
  maxConnections: 32,
});

export interface FmsTarget {
  host: string;
  port: number;
}

export interface FmsConnectOptions {
  target: FmsTarget;
  /** Explicit user opt-in for unverified TLS (only honored if operator enabled allowInsecureTlsOptIn for this host). */
  acceptUntrustedTls?: boolean;
  clientVersion?: string;
  clientHost?: string;
}

export interface FmsMachineInfo {
  exec: number;
  app: number;
  host: string;
  installCode: string;
  version: string;
  macs: string;
  language: number;
  protocol: number;
  persistentId: string;
  webServices: string;
  extra: string;
}

export interface FmsConnectionMetadata {
  host: string;
  port: number;
  resolvedIp: string;
  tlsProtocol: string | null;
  tlsAuthorized: boolean;
  connectionId: number;
  serverInfo: FmsMachineInfo;
}

export interface FmsHostedFileEntry {
  name: string;
  fileId?: number;
}

export interface FmsOpenFileResult {
  fileId: number;
  openValue: number;
  openFlags: number;
  serverHost: string;
  version: number;
}

export interface FmsLoginResult {
  accountKey: Buffer;
  version: number;
}

export interface FmsDownloadResult {
  status: number;
  ops: Buffer;
  value: Buffer;
  resumeKey: Buffer;
  depth: number;
  more: boolean;
  position: bigint;
  copyId: bigint;
}

/**
 * RCUploadToHost / RCUploadWithLock action mode (low 7 bits of flagsByte in PerformPopAddition):
 *  - 0: Delete targetKey + ForwardSchemaChanges
 *  - 1: Put inline leaf value at targetKey + ForwardSchemaChanges
 *  - 2: Upload subtree into temp HBTempPosition, then CopyFrom -> targetKey + ForwardSchemaChanges
 *  - 3: PutAnchor at targetKey + direct S_SlotUnpack merge into targetKey
 */
export type FmsUploadActionMode = 0 | 1 | 2 | 3;

export interface FmsUploadResult {
  lockError: number;
  resumeKey: Buffer;
  depth: number;
  position: bigint;
  copyId: bigint;
  downloadOps: Buffer;
}
