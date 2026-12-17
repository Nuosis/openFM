// Types and defaults for openFM's outbound FileMaker Server official HTTPS client (Data API + OData v4).

export interface FmsAllowedHostConfig {
  /** Exact allowed FMS hostname (case-insensitive) or IP literal. */
  host: string;
  /** Allowed HTTPS TCP port (default 443). */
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

export interface FmsHttpLimitsConfig {
  connectTimeoutMs: number;
  operationTimeoutMs: number;
  maxResponseBytes: number;
  maxConnections: number;
}

export interface FmsHttpConfig {
  /** Optional operator host presets and overrides (e.g., allowedCidrs for private/LAN targets, caFile, or label). */
  allowedHosts: FmsAllowedHostConfig[];
  /** Allow connecting to arbitrary public FileMaker Server hosts not listed in allowedHosts (SSRF private/loopback/metadata blocks still enforced). Default true. */
  allowPublicHosts?: boolean;
  limits: FmsHttpLimitsConfig;
}

export const DEFAULT_FMS_HTTP_LIMITS: FmsHttpLimitsConfig = Object.freeze({
  connectTimeoutMs: 10_000,
  operationTimeoutMs: 30_000,
  maxResponseBytes: 32 * 1024 * 1024,
  maxConnections: 32,
});

export interface FmsTarget {
  host: string;
  port: number;
}

export interface FmsHostedFileEntry {
  name: string;
}
