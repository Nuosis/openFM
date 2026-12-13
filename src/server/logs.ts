// Separate JSONL streams: access (one line per request), event (host lifecycle, parse failures, overrides) and audit
// (authentication and authorization decisions). Identities are opaque HMACs; bodies, headers, credentials, verifiers
// and query-option values are never written.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import type { SanitizedWriteReport } from '../native/write-plan.ts';

export class Logs {
  private readonly dir: string;
  private readonly key: Buffer;

  constructor(dir: string, keyFile: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.key = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'hex');
    if (this.key.length < 16) throw new Error('log identity key is too short');
  }

  /** Opaque, stable identifier: never the raw name. */
  id(kind: 'db' | 'account', ...parts: (string | number)[]): string {
    return kind + '_' + createHmac('sha256', this.key).update(parts.map(String).join('\u0000')).digest('hex').slice(0, 16);
  }

  private write(stream: 'access' | 'event' | 'audit', entry: Record<string, unknown>): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
    appendFileSync(join(this.dir, `${stream}.jsonl`), line, { mode: 0o600 });
  }

  access(entry: { requestId: string; method: string; route: string; options: string[]; status: number; ms: number; bytes: number; remote?: string; db?: string; account?: string; generation?: number; error?: string }): void {
    this.write('access', entry);
  }

  event(type: string, detail: Record<string, unknown>): void {
    this.write('event', { type, ...detail });
  }

  audit(entry: { requestId: string; db?: string; account?: string; decision: 'allow' | 'deny' | 'unsupported'; stage: 'authenticate' | 'authorize'; reason?: string; operation?: string; table?: string; generation?: number; devOverride?: boolean }): void {
    this.write('audit', entry);
  }

  /**
   * Server-only sanitized diagnostic event for R6-A write preflight / candidate outcomes.
   * Append-only without fsync: diagnostic logging only, never a durable commit receipt (P6).
   */
  writePreflight(report: SanitizedWriteReport): void {
    this.write('event', { type: 'write.preflight', ...report });
  }
}
