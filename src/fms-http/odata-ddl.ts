// FileMaker Server OData v4 Schema DDL client (/fmi/odata/v4/{db}/FileMaker_Tables & FileMaker_Indexes).
// Uses Node 26 built-in `node:https` only (zero external deps) and enforces the same FMS host/TLS policy.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { FmsHttpError } from './errors.ts';
import { resolveAndValidateTarget } from './policy.ts';
import type { FmsHttpConfig } from './types.ts';

export type ODataFieldType = 'varchar' | 'numeric' | 'date' | 'time' | 'timestamp' | 'varbinary';

export interface ODataFieldDef {
  name: string;
  type: ODataFieldType;
  nullable?: boolean;
  primary?: boolean;
  unique?: boolean;
  global?: boolean;
  repetitions?: number;
  externalSecurePath?: string;
}

export interface ODataDdlTarget {
  /** FMS hostname or IP (must match allowedHosts in FmsHttpConfig). */
  host: string;
  /** HTTPS port on FMS (default 443). */
  httpsPort?: number;
  /** Native wire port used to look up allowedHosts entry (default 5003). */
  wirePort?: number;
  /** Hosted database name (with or without .fmp12 suffix). */
  database: string;
  /** FileMaker account with Full Access + fmodata extended privilege. */
  account: string;
  /** Account password (never logged or persisted). */
  password: string;
  /** Explicit untrusted TLS opt-in (honored only if allowedHosts entry enables allowInsecureTlsOptIn). */
  acceptUntrustedTls?: boolean;
  /** Optional base URL override for loopback eval/mock servers. */
  baseUrlOverride?: string;
}

export interface ODataDdlResponse {
  status: number;
  body: unknown;
}

export class FmsODataDdlClient {
  private readonly config: FmsHttpConfig;

  constructor(config: FmsHttpConfig) {
    this.config = config;
  }

  private async request(
    target: ODataDdlTarget,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    odataPath: string,
    payload?: unknown,
  ): Promise<ODataDdlResponse> {
    const dbName = target.database.replace(/\.fmp12$/i, '');
    const fullPath = `/fmi/odata/v4/${encodeURIComponent(dbName)}${odataPath}`;
    const auth = Buffer.from(`${target.account}:${target.password}`, 'utf8').toString('base64');
    const bodyBuf = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload), 'utf8');

    if (target.baseUrlOverride) {
      const base = new URL(target.baseUrlOverride);
      const isHttps = base.protocol === 'https:';
      const mod = isHttps ? https : http;
      return new Promise<ODataDdlResponse>((resolve, reject) => {
        const headers: Record<string, string> = {
          Authorization: ['Basic', auth].join(' '),
          Accept: 'application/json',
          Host: base.host,
        };
        if (bodyBuf) {
          headers['Content-Type'] = 'application/json';
          headers['Content-Length'] = String(bodyBuf.length);
        }
        const req = mod.request(
          {
            hostname: base.hostname,
            port: base.port ? Number(base.port) : (isHttps ? 443 : 80),
            method,
            path: `${base.pathname.replace(/\/$/, '')}${fullPath}`,
            headers,
            ...(isHttps ? { rejectUnauthorized: !target.acceptUntrustedTls } : {}),
            timeout: this.config.limits.operationTimeoutMs,
          },
          (res) => {
            const chunks: Buffer[] = [];
            let total = 0;
            res.on('data', (c: Buffer) => {
              total += c.length;
              if (total > this.config.limits.maxResponseBytes) {
                req.destroy(new FmsHttpError('resource-limit', 'OData response exceeded maximum limit'));
                return;
              }
              chunks.push(c);
            });
            res.on('end', () => {
              const raw = Buffer.concat(chunks).toString('utf8');
              let parsed: unknown = undefined;
              try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = raw; }
              const status = res.statusCode ?? 0;
              if (status === 401 || status === 403) {
                reject(new FmsHttpError('sign-in-failed', `FMS OData denied (${status}): ${raw.slice(0, 200)}`));
                return;
              }
              if (status < 200 || status >= 300) {
                reject(new FmsHttpError('protocol-unsupported', `FMS OData ${method} ${odataPath} failed (${status}): ${raw.slice(0, 300)}`));
                return;
              }
              resolve({ status, body: parsed });
            });
          },
        );
        req.on('timeout', () => req.destroy(new FmsHttpError('timeout', `FMS OData ${method} ${odataPath} timed out`)));
        req.on('error', (err) => reject(err instanceof FmsHttpError ? err : new FmsHttpError('fms-unreachable', err.message)));
        if (bodyBuf) req.write(bodyBuf);
        req.end();
      });
    }

    const dest = await resolveAndValidateTarget(
      { host: target.host, port: target.httpsPort ?? 443 },
      this.config,
    );
    const insecureAllowed = target.acceptUntrustedTls === true && dest.entry.allowInsecureTlsOptIn === true;
    if (target.acceptUntrustedTls && !dest.entry.allowInsecureTlsOptIn) {
      throw new FmsHttpError('tls-untrusted', `Operator policy does not allow untrusted TLS opt-in for ${dest.host}`);
    }
    const ca = dest.entry.caFile ? readFileSync(dest.entry.caFile) : undefined;
    const servername = isIP(dest.host) === 0 ? dest.host : undefined;

    return new Promise<ODataDdlResponse>((resolve, reject) => {
      const headers: Record<string, string> = {
        Authorization: ['Basic', auth].join(' '),
        Accept: 'application/json',
        Host: dest.host,
      };
      if (bodyBuf) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(bodyBuf.length);
      }

      const req = https.request(
        {
          host: dest.resolvedIp,
          port: target.httpsPort ?? 443,
          family: dest.family,
          servername,
          method,
          path: fullPath,
          headers,
          ca,
          minVersion: 'TLSv1.2',
          maxVersion: 'TLSv1.2',
          rejectUnauthorized: !insecureAllowed,
          timeout: this.config.limits.operationTimeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (c: Buffer) => {
            total += c.length;
            if (total > this.config.limits.maxResponseBytes) {
              req.destroy(new FmsHttpError('resource-limit', 'OData response exceeded maximum limit'));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown = undefined;
            try {
              parsed = raw ? JSON.parse(raw) : undefined;
            } catch {
              parsed = raw;
            }
            const status = res.statusCode ?? 0;
            if (status === 401 || status === 403) {
              reject(new FmsHttpError('sign-in-failed', `FMS OData denied (${status}): ${raw.slice(0, 200)}`));
              return;
            }
            if (status < 200 || status >= 300) {
              reject(new FmsHttpError('protocol-unsupported', `FMS OData ${method} ${odataPath} failed (${status}): ${raw.slice(0, 300)}`));
              return;
            }
            resolve({ status, body: parsed });
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(new FmsHttpError('timeout', `FMS OData ${method} ${odataPath} timed out`));
      });
      req.on('error', (err) => {
        if (err instanceof FmsHttpError) {
          reject(err);
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (/cert|tls|ssl|self[- ]signed|unable to verify/i.test(msg)) {
          reject(new FmsHttpError('tls-untrusted', `FMS OData TLS verification failed: ${msg}`));
          return;
        }
        reject(new FmsHttpError('fms-unreachable', `FMS OData request failed: ${msg}`));
      });

      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  /** Create a new base table with fields via `POST /FileMaker_Tables`. */
  async createTable(target: ODataDdlTarget, tableName: string, fields: readonly ODataFieldDef[]): Promise<ODataDdlResponse> {
    return this.request(target, 'POST', '/FileMaker_Tables', { tableName, fields });
  }

  /** Add one or more fields to an existing base table via `PATCH /FileMaker_Tables('<name>')`. */
  async addFields(target: ODataDdlTarget, tableName: string, fields: readonly ODataFieldDef[]): Promise<ODataDdlResponse> {
    const encoded = encodeURIComponent(tableName);
    return this.request(target, 'PATCH', `/FileMaker_Tables('${encoded}')`, { fields });
  }

  /** Delete a base table via `DELETE /FileMaker_Tables('<name>')`. */
  async deleteTable(target: ODataDdlTarget, tableName: string): Promise<ODataDdlResponse> {
    const encoded = encodeURIComponent(tableName);
    return this.request(target, 'DELETE', `/FileMaker_Tables('${encoded}')`);
  }

  /** Delete a field from a base table via `DELETE /FileMaker_Tables('<name>')/<field>`. */
  async deleteField(target: ODataDdlTarget, tableName: string, fieldName: string): Promise<ODataDdlResponse> {
    const t = encodeURIComponent(tableName);
    const f = encodeURIComponent(fieldName);
    return this.request(target, 'DELETE', `/FileMaker_Tables('${t}')/${f}`);
  }

  /** Create an index on a field via `POST /FileMaker_Indexes('<tableName>')`. */
  async createIndex(target: ODataDdlTarget, tableName: string, fieldName: string): Promise<ODataDdlResponse> {
    const t = encodeURIComponent(tableName);
    return this.request(target, 'POST', `/FileMaker_Indexes('${t}')`, { indexName: fieldName });
  }
}

/** Map openFM's native field type to FileMaker OData DDL type. */
export function toODataFieldType(type: 'text' | 'number' | 'date' | 'time' | 'timestamp' | 'container'): ODataFieldType {
  switch (type) {
    case 'text': return 'varchar';
    case 'number': return 'numeric';
    case 'date': return 'date';
    case 'time': return 'time';
    case 'timestamp': return 'timestamp';
    case 'container': return 'varbinary';
  }
}
