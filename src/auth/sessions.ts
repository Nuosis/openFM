// Browser sessions and agent tokens for the client API and MCP (CP3).
//
// - A browser session is an opaque random id carried in a Secure/HttpOnly/SameSite=Strict cookie, plus a separate
//   CSRF token returned in the sign-in response body. It holds per-file bindings: one native principal per file,
//   each pinned to the generation it signed in on. A generation change drops the binding (410); a new sign-in is
//   required (never auto-upgraded).
// - An agent token is an opaque bearer token bound to exactly one file binding, with its own shorter expiry.
// - Only SHA-256 digests of ids/tokens are kept as map keys; credentials are never stored. Everything is in memory,
//   so a process restart invalidates every session and token.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Principal } from './accounts.ts';

export interface Binding {
  /** Opaque file id used in client URLs. */
  dbId: string;
  /** Configured database name (server side only). */
  database: string;
  principal: Principal;
  /** Generation sequence the principal signed in on. */
  generation: number;
  createdAt: number;
  /**
   * Opaque, random view scope of this binding. A new binding (including a re-sign-in to the same file) always gets a
   * new scope, so views of a previous account/generation can never be reached through the replacement.
   */
  scope: string;
  /** Source kind: local hosted .fmp12 (default) or remote FileMaker Server native wire ('fms-wire'). */
  sourceKind?: 'local' | 'fms-wire';
  /** Human-readable remote host label when sourceKind === 'fms-wire'. */
  sourceLabel?: string;
  /** True when the binding is strictly read-only (Phase 1 remote FMS wire bindings). */
  readOnly?: boolean;
  /** SHA-256 digest of the account's auth-type + verifier + privilege-set id at sign-in (never a secret; used to reject refresh if credentials changed). */
  accountCredentialDigest?: string;
}

interface Session {
  kind: 'browser' | 'agent';
  csrf?: string;
  bindings: Map<string, Binding>;
  createdAt: number;
  lastSeen: number;
  absoluteDeadline: number;
}

export interface SessionLimits {
  idleMs: number;
  absoluteMs: number;
  agentMs: number;
  maxSessions: number;
}

/** Called once for every binding that leaves the store (expiry, eviction, revocation, replacement, staleness). */
export type DisposeBinding = (binding: Binding, why: string) => void;

export const newScope = () => randomBytes(16).toString('hex');

const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');

export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly limits: SessionLimits;
  private readonly dispose: DisposeBinding;

  constructor(limits: SessionLimits, dispose: DisposeBinding) {
    this.limits = limits;
    this.dispose = dispose;
  }

  /** Remove a whole session, disposing every binding it held. */
  private drop(key: string, s: Session, why: string): void {
    this.sessions.delete(key);
    for (const b of s.bindings.values()) this.dispose(b, why);
    s.bindings.clear();
  }

  private sweep(now: number): number {
    let dropped = 0;
    for (const [k, s] of this.sessions) {
      if (this.expired(s, now)) {
        this.drop(k, s, 'expired');
        dropped++;
      }
    }
    return dropped;
  }

  /** Proactively expire idle/past-deadline sessions and dispose their bindings. */
  sweepExpired(): number {
    return this.sweep(Date.now());
  }

  private expired(s: Session, now: number): boolean {
    return now > s.absoluteDeadline || now - s.lastSeen > this.limits.idleMs || s.bindings.size === 0;
  }

  private room(now: number): void {
    if (this.sessions.size < this.limits.maxSessions) return;
    this.sweep(now);
    if (this.sessions.size >= this.limits.maxSessions) {
      // Evict the least recently used session rather than refusing every new sign-in.
      let oldest: [string, Session] | undefined;
      for (const e of this.sessions) if (!oldest || e[1].lastSeen < oldest[1].lastSeen) oldest = e;
      if (oldest) this.drop(oldest[0], oldest[1], 'evicted');
    }
  }

  /** Look up a live session by its presented id/token; refreshes the idle timer. */
  get(token: string | undefined, kind: Session['kind']): Session | undefined {
    if (!token || token.length > 200) return undefined;
    const key = digest(token);
    const s = this.sessions.get(key);
    const now = Date.now();
    if (!s || s.kind !== kind) return undefined;
    if (this.expired(s, now)) {
      this.drop(key, s, 'expired');
      return undefined;
    }
    s.lastSeen = now;
    return s;
  }

  /** Add a file binding to an existing browser session, or create a new session. Returns the cookie value when new. */
  bindBrowser(existing: string | undefined, binding: Binding): { token?: string; csrf: string; session: Session } {
    const now = Date.now();
    const current = this.get(existing, 'browser');
    if (current) {
      const previous = current.bindings.get(binding.dbId);
      if (previous) this.dispose(previous, 'replaced');
      current.bindings.set(binding.dbId, binding);
      return { csrf: current.csrf!, session: current };
    }
    this.room(now);
    const token = newToken();
    const session: Session = { kind: 'browser', csrf: newToken(), bindings: new Map([[binding.dbId, binding]]), createdAt: now, lastSeen: now, absoluteDeadline: now + this.limits.absoluteMs };
    this.sessions.set(digest(token), session);
    return { token, csrf: session.csrf!, session };
  }

  /** A bearer token bound to one file principal, for MCP. */
  issueAgent(binding: Binding): { token: string; expiresAt: number } {
    const now = Date.now();
    this.room(now);
    const token = newToken();
    const deadline = now + Math.min(this.limits.agentMs, this.limits.absoluteMs);
    this.sessions.set(digest(token), { kind: 'agent', bindings: new Map([[binding.dbId, binding]]), createdAt: now, lastSeen: now, absoluteDeadline: deadline });
    return { token, expiresAt: deadline };
  }

  checkCsrf(session: Session, presented: string | undefined): boolean {
    if (!session.csrf || !presented) return false;
    const a = Buffer.from(session.csrf);
    const b = Buffer.from(presented);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Remove one binding; the session ends when it has none left. */
  unbind(token: string, kind: Session['kind'], dbId: string): { removed: boolean; ended: boolean } {
    const key = digest(token);
    const s = this.sessions.get(key);
    if (!s || s.kind !== kind) return { removed: false, ended: false };
    const b = s.bindings.get(dbId);
    const removed = s.bindings.delete(dbId);
    if (b) this.dispose(b, 'revoked');
    if (s.bindings.size === 0) this.sessions.delete(key);
    return { removed, ended: s.bindings.size === 0 };
  }

  revoke(token: string, why = 'revoked'): void {
    const key = digest(token);
    const s = this.sessions.get(key);
    if (s) this.drop(key, s, why);
  }

  /** Revoke all browser/agent bindings for a database (e.g. when closed or removed by an administrator). */
  revokeDatabase(database: string, why = 'database-closed'): number {
    const target = database.toLowerCase();
    let count = 0;
    for (const [key, s] of [...this.sessions.entries()]) {
      for (const [dbId, b] of [...s.bindings.entries()]) {
        if (b.database.toLowerCase() === target) {
          s.bindings.delete(dbId);
          this.dispose(b, why);
          count += 1;
        }
      }
      if (s.bindings.size === 0) this.sessions.delete(key);
    }
    return count;
  }
}
