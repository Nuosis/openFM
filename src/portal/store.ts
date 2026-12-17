// Durable developer-portal store (users, magic links, WebAuthn passkeys, sessions, API keys, saved FMS hosts).
// Pure Node 26 built-ins only; credentials are encrypted at rest with AES-256-GCM using a 0600 server key file.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type PortalPlan = 'free' | 'dev';
export const DEV_INCLUDED_HOSTED_FILES = 3;
export const EXTRA_HOSTED_FILE_PRICE_USD = 50;
export const EXTRA_HOSTED_FILE_PRICE_CENTS = 5000;

export interface HostedFileQuota {
  plan: PortalPlan;
  used: number;
  includedFileSlots: number;
  extraFileSlots: number;
  totalFileLimit: number;
  remaining: number;
  overQuota: boolean;
  extraFilePriceUsd: number;
  hasExtraFilesSubscription: boolean;
}

export interface PortalUser {
  id: string;
  email: string;
  name?: string;
  company?: string;
  orgSlug?: string;
  plan: PortalPlan;
  entitlementKind?: 'lifetime' | 'annual' | 'monthly';
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  extraFileSlots?: number;
  extraFilesSubscriptionId?: string;
  billingSuspended?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MagicLinkRecord {
  id: string;
  tokenHash: string;
  userId: string;
  email: string;
  expiresAt: number;
  usedAt?: number;
}

export interface PasskeyRecord {
  id: string;
  userId: string;
  credentialId: string;
  publicKeySpkiBase64: string;
  alg: number;
  signCount: number;
  label: string;
  createdAt: string;
}

export interface PortalSessionRecord {
  id: string;
  tokenHash: string;
  userId: string;
  kind: 'human';
  createdAt: number;
  expiresAt: number;
}

export interface ApiKeyRecord {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  keyHash: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface EncryptedBlob {
  iv: string;
  tag: string;
  ct: string;
}

export interface SavedHostRecord {
  id: string;
  userId: string;
  host: string;
  file?: string;
  label?: string;
  account?: string;
  encryptedPassword?: EncryptedBlob;
  allowUntrustedTls?: boolean;
  lastConnectedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicSavedHost {
  id: string;
  host: string;
  label?: string;
  account?: string;
  hasCredentials: boolean;
  allowUntrustedTls: boolean;
  lastConnectedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FulfilledCheckoutRecord {
  sessionId: string;
  userId: string;
  email: string;
  cohort?: 'lifetime' | 'annual' | 'monthly';
  customerId?: string;
  subscriptionId?: string;
  fulfilledAt: string;
}

export interface FulfilledAddonRecord {
  sessionId: string;
  userId: string;
  email: string;
  quantity: number;
  customerId?: string;
  subscriptionId?: string;
  fulfilledAt: string;
}

import {
  assertNoSecrets,
  computeMissingFields,
  deepMergePreferences,
  isPlainObject,
  upsertMarkdownSection,
  WorkspaceValidationError,
  type WorkspaceContextSnapshot,
  type WorkspacePreferences,
  type WorkspaceProfileData,
} from '../agent/workspace.ts';

export interface HostedFileRecord {
  id: string;
  userId: string;
  dbName: string;
  displayName: string;
  relPath: string;
  encrypted: boolean;
  earHint?: string;
  encryptedEarPassphrase?: EncryptedBlob;
  desiredServing: boolean;
  readOnly: boolean;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface PublicHostedFile {
  id: string;
  dbName: string;
  displayName: string;
  status: 'serving' | 'stopped' | 'locked' | 'refused';
  encrypted: boolean;
  earHint?: string;
  hasStoredEarKey: boolean;
  readOnly: boolean;
  sizeBytes: number;
  generation?: number;
  openedAt?: string;
  refusedMessage?: string;
  appUrl?: string;
  hasCustomWebApp?: boolean;
  createdAt: string;
  updatedAt: string;
}

import type { SchemaDigest } from '../fms-http/promote.ts';

export interface DevBranchRecord {
  id: string;
  userId: string;
  hostedFileId: string;
  branchName: string;
  sourceHost: string;
  sourceDatabase: string;
  baseSha256: string;
  baseDigest: SchemaDigest;
  lastPromotedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceProfileRecord extends WorkspaceProfileData {
  userId: string;
  /** '__global__' for user-level defaults, or a hostedFileId / database targetId for project scope. */
  targetId: string;
}

interface PortalDbData {
  version: 1;
  users: PortalUser[];
  magicLinks: MagicLinkRecord[];
  passkeys: PasskeyRecord[];
  sessions: PortalSessionRecord[];
  apiKeys: ApiKeyRecord[];
  savedHosts: SavedHostRecord[];
  fulfilledCheckouts?: FulfilledCheckoutRecord[];
  fulfilledAddons?: FulfilledAddonRecord[];
  hostedFiles?: HostedFileRecord[];
  devBranches?: DevBranchRecord[];
  workspaceProfiles?: WorkspaceProfileRecord[];
  /** Preserve any legacy/extension top-level fields in portal.json across saves. */
  [legacyKey: string]: unknown;
}

interface WebAuthnChallenge {
  id: string;
  challenge: string;
  kind: 'register' | 'login';
  userId?: string;
  expiresAt: number;
}

const MAGIC_LINK_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export const hashSecret = (raw: string): string => createHash('sha256').update(raw, 'utf8').digest('hex');

const RESERVED_ORG_SLUGS = new Set([
  'app',
  'portal',
  'auth',
  'api',
  'fmi',
  'mcp',
  'health',
  'assets',
  'static',
  'admin',
  'login',
  'logout',
  'favicon.ico',
  'robots.txt',
]);

export function sanitizeOrgSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 40);
}

export function isValidOrgSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9-]{1,39}$/.test(slug) && !RESERVED_ORG_SLUGS.has(slug);
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidEmail(raw: string): boolean {
  const email = normalizeEmail(raw);
  return email.length >= 5 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) return '***';
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${'*'.repeat(Math.max(1, local.length - visible.length))}@${domain}`;
}

export function canonicalizeHostAddress(raw: string): string {
  return raw.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
}

export function normalizeHostKey(raw: string): string {
  const s = canonicalizeHostAddress(raw).toLowerCase();
  return s.endsWith(':5003') ? s.slice(0, -5) : s;
}

export function toPublicHost(h: SavedHostRecord): PublicSavedHost {
  return {
    id: h.id,
    host: h.host,
    ...(h.label ? { label: h.label } : {}),
    ...(h.account ? { account: h.account } : {}),
    hasCredentials: Boolean(h.encryptedPassword),
    allowUntrustedTls: Boolean(h.allowUntrustedTls),
    ...(h.lastConnectedAt ? { lastConnectedAt: h.lastConnectedAt } : {}),
    createdAt: h.createdAt,
    updatedAt: h.updatedAt,
  };
}

export function toPublicHostedFile(
  rec: HostedFileRecord,
  live?: {
    status: 'NORMAL' | 'CLOSED' | 'REFUSED';
    isOpen: boolean;
    readOnly: boolean;
    generation?: number;
    sizeBytes?: number;
    openedAt?: string;
    refusedCode?: string;
    refusedMessage?: string;
  },
): PublicHostedFile {
  let status: PublicHostedFile['status'];
  if (live?.isOpen) {
    status = 'serving';
  } else if (rec.encrypted && !rec.encryptedEarPassphrase) {
    status = 'locked';
  } else if (live?.status === 'REFUSED') {
    status = live.refusedCode === 'ear-locked' ? 'locked' : 'refused';
  } else {
    status = 'stopped';
  }
  return {
    id: rec.id,
    dbName: rec.dbName,
    displayName: rec.displayName,
    status,
    encrypted: rec.encrypted,
    ...(rec.earHint ? { earHint: rec.earHint } : {}),
    hasStoredEarKey: Boolean(rec.encryptedEarPassphrase),
    readOnly: live ? live.readOnly : rec.readOnly,
    sizeBytes: live?.sizeBytes ?? rec.sizeBytes,
    ...(live?.generation !== undefined ? { generation: live.generation } : {}),
    ...(live?.openedAt ? { openedAt: live.openedAt } : {}),
    ...(status === 'refused' && live?.refusedMessage ? { refusedMessage: live.refusedMessage } : {}),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export class PortalStore {
  private readonly dataFile: string;
  private readonly masterKey: Buffer;
  private data: PortalDbData;
  private readonly challenges = new Map<string, WebAuthnChallenge>();
  private readonly keyRevokeListeners: Array<(keyId: string) => void> = [];
  private readonly hostedFileDeletedListeners: Array<(userId: string, fileId: string) => void> = [];

  onKeyRevoked(listener: (keyId: string) => void): void {
    this.keyRevokeListeners.push(listener);
  }

  onHostedFileDeleted(listener: (userId: string, fileId: string) => void): void {
    this.hostedFileDeletedListeners.push(listener);
  }

  private emitKeyRevoked(keyId: string): void {
    for (const fn of this.keyRevokeListeners) {
      try { fn(keyId); } catch { /* ignore */ }
    }
  }

  constructor(dataFile: string, keyFile: string) {
    this.dataFile = dataFile;
    mkdirSync(dirname(dataFile), { recursive: true });
    mkdirSync(dirname(keyFile), { recursive: true });
    this.masterKey = this.loadOrCreateKey(keyFile);
    this.data = this.loadData();
  }

  private loadOrCreateKey(keyFile: string): Buffer {
    if (existsSync(keyFile)) {
      const hex = readFileSync(keyFile, 'utf8').trim();
      const buf = Buffer.from(hex, 'hex');
      if (buf.length === 32) return buf;
    }
    const key = randomBytes(32);
    const tmp = `${keyFile}.tmp.${process.pid}`;
    writeFileSync(tmp, key.toString('hex') + '\n', { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
    renameSync(tmp, keyFile);
    return key;
  }

  private loadData(): PortalDbData {
    if (!existsSync(this.dataFile)) {
      return {
        version: 1,
        users: [],
        magicLinks: [],
        passkeys: [],
        sessions: [],
        apiKeys: [],
        savedHosts: [],
        fulfilledCheckouts: [],
        fulfilledAddons: [],
        hostedFiles: [],
        workspaceProfiles: [],
      };
    }
    const parsed = JSON.parse(readFileSync(this.dataFile, 'utf8')) as Partial<PortalDbData>;
    return {
      ...parsed,
      version: 1,
      users: Array.isArray(parsed.users) ? parsed.users : [],
      magicLinks: Array.isArray(parsed.magicLinks) ? parsed.magicLinks : [],
      passkeys: Array.isArray(parsed.passkeys) ? parsed.passkeys : [],
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      apiKeys: Array.isArray(parsed.apiKeys) ? parsed.apiKeys : [],
      savedHosts: Array.isArray(parsed.savedHosts) ? parsed.savedHosts : [],
      fulfilledCheckouts: Array.isArray(parsed.fulfilledCheckouts) ? parsed.fulfilledCheckouts : [],
      fulfilledAddons: Array.isArray(parsed.fulfilledAddons) ? parsed.fulfilledAddons : [],
      hostedFiles: Array.isArray(parsed.hostedFiles) ? parsed.hostedFiles : [],
      workspaceProfiles: Array.isArray(parsed.workspaceProfiles) ? parsed.workspaceProfiles : [],
    };
  }

  private save(): void {
    const tmp = `${this.dataFile}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
    renameSync(tmp, this.dataFile);
  }

  encryptSecret(plaintext: string): EncryptedBlob {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return { iv: iv.toString('base64'), tag: tag.toString('base64'), ct: ct.toString('base64') };
  }

  decryptSecret(blob: EncryptedBlob): string {
    const decipher = createDecipheriv('aes-256-gcm', this.masterKey, Buffer.from(blob.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(blob.ct, 'base64')), decipher.final()]).toString('utf8');
  }

  // ---- Users ----

  findOrCreateUser(rawEmail: string, defaultPlan: PortalPlan = 'free'): PortalUser {
    const email = normalizeEmail(rawEmail);
    let user = this.data.users.find((u) => u.email === email);
    if (!user) {
      const now = new Date().toISOString();
      const id = `usr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const orgSlug = this.allocateOrgSlug(email.split('@')[0] || id, id);
      user = { id, email, orgSlug, plan: defaultPlan, createdAt: now, updatedAt: now };
      this.data.users.push(user);
      this.save();
    } else if (!user.orgSlug) {
      user.orgSlug = this.allocateOrgSlug(user.company || user.email.split('@')[0] || user.id, user.id);
      this.save();
    }
    return user;
  }

  private allocateOrgSlug(seed: string, excludeUserId?: string): string {
    const taken = new Set(
      this.data.users
        .filter((u) => u.id !== excludeUserId && u.orgSlug)
        .map((u) => u.orgSlug!.toLowerCase()),
    );
    const base = sanitizeOrgSlug(seed);
    if (base && isValidOrgSlug(base) && !taken.has(base)) return base;
    const prefix = base && base.length >= 2 && !RESERVED_ORG_SLUGS.has(base) ? base.slice(0, 32) : 'org';
    for (let i = 0; i < 32; i++) {
      const suffix = randomBytes(3).toString('hex');
      const candidate = `${prefix}-${suffix}`;
      if (isValidOrgSlug(candidate) && !taken.has(candidate)) return candidate;
    }
    return `org-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  }

  ensureUserOrgSlug(userId: string): string {
    const user = this.getUserById(userId);
    if (!user) return '';
    if (user.orgSlug && isValidOrgSlug(user.orgSlug)) return user.orgSlug;
    user.orgSlug = this.allocateOrgSlug(user.company || user.email.split('@')[0] || user.id, user.id);
    this.save();
    return user.orgSlug;
  }

  getUserById(userId: string): PortalUser | undefined {
    const u = this.data.users.find((x) => x.id === userId);
    if (u && !u.orgSlug) {
      u.orgSlug = this.allocateOrgSlug(u.company || u.email.split('@')[0] || u.id, u.id);
      this.save();
    }
    return u;
  }

  getUserByEmail(rawEmail: string): PortalUser | undefined {
    const email = normalizeEmail(rawEmail);
    const u = this.data.users.find((x) => x.email === email);
    if (u && !u.orgSlug) {
      u.orgSlug = this.allocateOrgSlug(u.company || u.email.split('@')[0] || u.id, u.id);
      this.save();
    }
    return u;
  }

  listUsers(): PortalUser[] {
    return [...this.data.users];
  }

  updateUserProfile(userId: string, patch: { name?: string; company?: string; orgSlug?: string }): PortalUser | undefined {
    const user = this.data.users.find((u) => u.id === userId);
    if (!user) return undefined;
    if (patch.name !== undefined) {
      const cleaned = patch.name.trim().slice(0, 100);
      user.name = cleaned || undefined;
    }
    if (patch.company !== undefined) {
      const cleaned = patch.company.trim().slice(0, 100);
      user.company = cleaned || undefined;
    }
    if (patch.orgSlug !== undefined) {
      const cleaned = sanitizeOrgSlug(patch.orgSlug);
      if (!isValidOrgSlug(cleaned)) {
        throw new Error('Org ID must be 2-40 lowercase letters, numbers, or hyphens and cannot be a reserved name');
      }
      const conflict = this.data.users.find((u) => u.id !== userId && u.orgSlug?.toLowerCase() === cleaned);
      if (conflict) {
        throw new Error(`Org ID "${cleaned}" is already in use`);
      }
      user.orgSlug = cleaned;
    } else if (!user.orgSlug) {
      user.orgSlug = this.allocateOrgSlug(user.company || user.email.split('@')[0] || user.id, user.id);
    }
    user.updatedAt = new Date().toISOString();
    this.save();
    return user;
  }

  findHostedFileByOrgAndSlug(orgSegment: string, fileSegment: string): { user: PortalUser; file: HostedFileRecord } | undefined {
    const orgLower = orgSegment.trim().toLowerCase();
    const fileLower = fileSegment.trim().toLowerCase();
    if (!orgLower || !fileLower) return undefined;
    const user = this.data.users.find(
      (u) => u.orgSlug?.toLowerCase() === orgLower || u.id.toLowerCase() === orgLower,
    );
    if (!user) return undefined;
    const files = (this.data.hostedFiles ?? []).filter((f) => f.userId === user.id);
    const file =
      files.find((f) => f.dbName.toLowerCase() === fileLower) ??
      files.find((f) => f.displayName.toLowerCase() === fileLower);
    if (!file) return undefined;
    return { user, file };
  }

  listFulfilledCheckoutsForUser(userId: string): FulfilledCheckoutRecord[] {
    return (this.data.fulfilledCheckouts ?? [])
      .filter((c) => c.userId === userId)
      .sort((a, b) => b.fulfilledAt.localeCompare(a.fulfilledAt));
  }

  setUserPlan(userIdOrEmail: string, plan: PortalPlan, opts?: { billingSuspended?: boolean }): PortalUser | undefined {
    const target = this.data.users.find((u) => u.id === userIdOrEmail || u.email === normalizeEmail(userIdOrEmail));
    if (!target) return undefined;
    const prevPlan = target.plan;
    target.plan = plan;
    target.billingSuspended = opts?.billingSuspended === true ? true : undefined;
    target.updatedAt = new Date().toISOString();
    this.save();
    if (prevPlan === 'dev' && plan !== 'dev') {
      for (const k of this.data.apiKeys) {
        if (k.userId === target.id && !k.revokedAt) this.emitKeyRevoked(k.id);
      }
    }
    return target;
  }

  // ---- Stripe Checkout Fulfillment (Idempotent) ----

  getConfirmedSalesCount(): number {
    const envBase = Number(process.env.OPENFM_CONFIRMED_SALES ?? '0');
    const base = Number.isFinite(envBase) && envBase > 0 ? Math.floor(envBase) : 0;
    return Math.max(base, (this.data.fulfilledCheckouts ?? []).length);
  }

  recordFulfilledCheckout(params: {
    sessionId: string;
    email: string;
    cohort?: 'lifetime' | 'annual' | 'monthly';
    customerId?: string;
    subscriptionId?: string;
  }): { user: PortalUser; newlyFulfilled: boolean } {
    this.data.fulfilledCheckouts ??= [];
    const existing = this.data.fulfilledCheckouts.find((c) => c.sessionId === params.sessionId);
    if (existing) {
      // Never re-upgrade an admin-downgraded user on a replayed checkout session.
      const priorUser = this.getUserById(existing.userId) ?? this.getUserByEmail(existing.email) ?? this.findOrCreateUser(existing.email, 'free');
      return { user: priorUser, newlyFulfilled: false };
    }
    const user = this.findOrCreateUser(params.email, 'dev');
    user.plan = 'dev';
    if (params.cohort) user.entitlementKind = params.cohort;
    if (params.customerId) user.stripeCustomerId = params.customerId;
    if (params.subscriptionId) user.stripeSubscriptionId = params.subscriptionId;
    user.updatedAt = new Date().toISOString();
    this.data.fulfilledCheckouts.push({
      sessionId: params.sessionId,
      userId: user.id,
      email: user.email,
      ...(params.cohort ? { cohort: params.cohort } : {}),
      ...(params.customerId ? { customerId: params.customerId } : {}),
      ...(params.subscriptionId ? { subscriptionId: params.subscriptionId } : {}),
      fulfilledAt: new Date().toISOString(),
    });
    this.save();
    return { user, newlyFulfilled: true };
  }

  revokeSubscriptionAccess(subscriptionId: string): PortalUser | undefined {
    const user = this.data.users.find((u) => u.stripeSubscriptionId === subscriptionId);
    if (!user || user.entitlementKind === 'lifetime' || user.plan !== 'dev') return undefined;
    return this.setUserPlan(user.id, 'free', { billingSuspended: true });
  }

  restoreSubscriptionAccess(subscriptionId: string): PortalUser | undefined {
    const user = this.data.users.find((u) => u.stripeSubscriptionId === subscriptionId);
    if (!user || user.billingSuspended !== true) return undefined;
    return this.setUserPlan(user.id, 'dev', { billingSuspended: false });
  }

  // ---- Hosted File Quota & $50/mo Extra File Slots ----

  getHostedFileQuota(userId: string): HostedFileQuota {
    const user = this.getUserById(userId);
    const plan: PortalPlan = user?.plan === 'dev' ? 'dev' : 'free';
    const includedFileSlots = plan === 'dev' ? DEV_INCLUDED_HOSTED_FILES : 0;
    const extraFileSlots = plan === 'dev' && typeof user?.extraFileSlots === 'number' && user.extraFileSlots > 0
      ? Math.floor(user.extraFileSlots)
      : 0;
    const totalFileLimit = includedFileSlots + extraFileSlots;
    const used = this.listHostedFiles(userId).length;
    return {
      plan,
      used,
      includedFileSlots,
      extraFileSlots,
      totalFileLimit,
      remaining: Math.max(0, totalFileLimit - used),
      overQuota: used > totalFileLimit,
      extraFilePriceUsd: EXTRA_HOSTED_FILE_PRICE_USD,
      hasExtraFilesSubscription: Boolean(user?.extraFilesSubscriptionId),
    };
  }

  recordFulfilledExtraFilesCheckout(params: {
    sessionId: string;
    userId?: string;
    email?: string;
    quantity: number;
    customerId?: string;
    subscriptionId?: string;
  }): { user: PortalUser; newlyFulfilled: boolean } | undefined {
    this.data.fulfilledAddons ??= [];
    const existing = this.data.fulfilledAddons.find((a) => a.sessionId === params.sessionId);
    if (existing) {
      const u = this.getUserById(existing.userId) ?? this.getUserByEmail(existing.email);
      return u ? { user: u, newlyFulfilled: false } : undefined;
    }
    const user =
      (params.userId ? this.getUserById(params.userId) : undefined) ??
      (params.email ? this.getUserByEmail(params.email) : undefined);
    if (!user) return undefined;
    const qty = Math.max(1, Math.floor(params.quantity));
    if (params.customerId && !user.stripeCustomerId) user.stripeCustomerId = params.customerId;
    if (params.subscriptionId) user.extraFilesSubscriptionId = params.subscriptionId;
    user.extraFileSlots = qty;
    user.updatedAt = new Date().toISOString();
    this.data.fulfilledAddons.push({
      sessionId: params.sessionId,
      userId: user.id,
      email: user.email,
      quantity: qty,
      ...(params.customerId ? { customerId: params.customerId } : {}),
      ...(params.subscriptionId ? { subscriptionId: params.subscriptionId } : {}),
      fulfilledAt: new Date().toISOString(),
    });
    this.save();
    return { user, newlyFulfilled: true };
  }

  setExtraFileSlotsDirect(userId: string, slots: number, subscriptionId?: string): PortalUser | undefined {
    const user = this.getUserById(userId);
    if (!user) return undefined;
    user.extraFileSlots = Math.max(0, Math.floor(slots));
    if (subscriptionId !== undefined) {
      if (subscriptionId) user.extraFilesSubscriptionId = subscriptionId;
      else delete user.extraFilesSubscriptionId;
    }
    user.updatedAt = new Date().toISOString();
    this.save();
    return user;
  }

  syncExtraFilesSubscription(
    subscriptionId: string,
    params: { status: string; quantity?: number },
  ): { user: PortalUser; previousSlots: number; newSlots: number } | undefined {
    const user = this.data.users.find((u) => u.extraFilesSubscriptionId === subscriptionId);
    if (!user) return undefined;
    const previousSlots = typeof user.extraFileSlots === 'number' ? user.extraFileSlots : 0;
    const st = params.status.toLowerCase();
    if (st === 'deleted' || st === 'canceled' || st === 'incomplete_expired') {
      user.extraFileSlots = 0;
      delete user.extraFilesSubscriptionId;
      user.updatedAt = new Date().toISOString();
      this.save();
      return { user, previousSlots, newSlots: 0 };
    }
    if (st === 'unpaid') {
      // Suspend extra slots while retaining extraFilesSubscriptionId so payment recovery restores them.
      user.extraFileSlots = 0;
      user.updatedAt = new Date().toISOString();
      this.save();
      return { user, previousSlots, newSlots: 0 };
    }
    if ((st === 'active' || st === 'trialing' || st === 'past_due') && typeof params.quantity === 'number' && Number.isFinite(params.quantity)) {
      const next = Math.max(0, Math.floor(params.quantity));
      user.extraFileSlots = next;
      user.updatedAt = new Date().toISOString();
      this.save();
      return { user, previousSlots, newSlots: next };
    }
    return undefined;
  }

  listFulfilledAddonsForUser(userId: string): FulfilledAddonRecord[] {
    return (this.data.fulfilledAddons ?? []).filter((a) => a.userId === userId);
  }

  // ---- Magic Links ----

  createMagicLink(rawEmail: string): { user: PortalUser; token: string; expiresAt: number } {
    const now = Date.now();
    this.data.magicLinks = this.data.magicLinks.filter((m) => m.expiresAt > now && !m.usedAt);
    const user = this.findOrCreateUser(rawEmail);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + MAGIC_LINK_TTL_MS;
    this.data.magicLinks.push({
      id: randomUUID(),
      tokenHash: hashSecret(token),
      userId: user.id,
      email: user.email,
      expiresAt,
    });
    this.save();
    return { user, token, expiresAt };
  }

  consumeMagicLink(token: string): PortalUser | undefined {
    if (!token || token.length > 200) return undefined;
    const now = Date.now();
    const h = hashSecret(token);
    const row = this.data.magicLinks.find((m) => {
      if (m.usedAt || m.expiresAt <= now) return false;
      const a = Buffer.from(m.tokenHash, 'hex');
      const b = Buffer.from(h, 'hex');
      return a.length === b.length && timingSafeEqual(a, b);
    });
    if (!row) return undefined;
    row.usedAt = now;
    this.save();
    return this.getUserById(row.userId);
  }

  // ---- Human Sessions ----

  createSession(userId: string): { token: string; expiresAt: number } {
    const now = Date.now();
    this.data.sessions = this.data.sessions.filter((s) => s.expiresAt > now);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + SESSION_TTL_MS;
    this.data.sessions.push({
      id: randomUUID(),
      tokenHash: hashSecret(token),
      userId,
      kind: 'human',
      createdAt: now,
      expiresAt,
    });
    this.save();
    return { token, expiresAt };
  }

  getSessionUser(token: string | undefined): PortalUser | undefined {
    if (!token || token.length > 200) return undefined;
    const now = Date.now();
    const h = hashSecret(token);
    const row = this.data.sessions.find((s) => {
      if (s.expiresAt <= now) return false;
      const a = Buffer.from(s.tokenHash, 'hex');
      const b = Buffer.from(h, 'hex');
      return a.length === b.length && timingSafeEqual(a, b);
    });
    if (!row) return undefined;
    return this.getUserById(row.userId);
  }

  revokeSession(token: string | undefined): void {
    if (!token) return;
    const h = hashSecret(token);
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter((s) => s.tokenHash !== h);
    if (this.data.sessions.length !== before) this.save();
  }

  // ---- Passkeys ----

  createChallenge(kind: 'register' | 'login', userId?: string): WebAuthnChallenge {
    const now = Date.now();
    for (const [k, v] of this.challenges) if (v.expiresAt <= now) this.challenges.delete(k);
    const rec: WebAuthnChallenge = {
      id: randomUUID(),
      challenge: randomBytes(32).toString('base64url'),
      kind,
      userId,
      expiresAt: now + CHALLENGE_TTL_MS,
    };
    this.challenges.set(rec.id, rec);
    return rec;
  }

  consumeChallenge(id: string, kind: 'register' | 'login'): WebAuthnChallenge | undefined {
    const rec = this.challenges.get(id);
    this.challenges.delete(id);
    if (!rec || rec.kind !== kind || rec.expiresAt <= Date.now()) return undefined;
    return rec;
  }

  listPasskeys(userId: string): PasskeyRecord[] {
    return this.data.passkeys.filter((p) => p.userId === userId);
  }

  findPasskeyByCredentialId(credentialId: string): PasskeyRecord | undefined {
    return this.data.passkeys.find((p) => p.credentialId === credentialId);
  }

  addPasskey(rec: Omit<PasskeyRecord, 'id' | 'createdAt'>): PasskeyRecord {
    const existing = this.data.passkeys.find((p) => p.credentialId === rec.credentialId);
    if (existing) return existing;
    const created: PasskeyRecord = { ...rec, id: `pk_${randomUUID().replace(/-/g, '').slice(0, 12)}`, createdAt: new Date().toISOString() };
    this.data.passkeys.push(created);
    this.save();
    return created;
  }

  updatePasskeySignCount(id: string, signCount: number): void {
    const pk = this.data.passkeys.find((p) => p.id === id);
    if (pk) {
      pk.signCount = signCount;
      this.save();
    }
  }

  deletePasskey(userId: string, passkeyId: string): boolean {
    const before = this.data.passkeys.length;
    this.data.passkeys = this.data.passkeys.filter((p) => !(p.id === passkeyId && p.userId === userId));
    if (this.data.passkeys.length === before) return false;
    this.save();
    return true;
  }

  // ---- API Keys ----

  createApiKey(userId: string, name: string): { record: ApiKeyRecord; rawKey: string } {
    const rawKey = `ofm_live_${randomBytes(24).toString('base64url')}`;
    const prefix = rawKey.slice(0, 16);
    const record: ApiKeyRecord = {
      id: `key_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      userId,
      name: name.trim().slice(0, 80) || 'Default key',
      prefix,
      keyHash: hashSecret(rawKey),
      createdAt: new Date().toISOString(),
    };
    this.data.apiKeys.push(record);
    this.save();
    return { record, rawKey };
  }

  listApiKeys(userId: string): Array<Omit<ApiKeyRecord, 'keyHash'>> {
    return this.data.apiKeys
      .filter((k) => k.userId === userId && !k.revokedAt)
      .map(({ keyHash: _h, ...rest }) => rest);
  }

  revokeApiKey(userId: string, keyId: string): boolean {
    const k = this.data.apiKeys.find((r) => r.id === keyId && r.userId === userId && !r.revokedAt);
    if (!k) return false;
    k.revokedAt = new Date().toISOString();
    this.save();
    this.emitKeyRevoked(k.id);
    return true;
  }

  authenticateApiKey(rawKey: string | undefined): { user: PortalUser; key: ApiKeyRecord } | undefined {
    if (!rawKey || !rawKey.startsWith('ofm_live_') || rawKey.length > 160) return undefined;
    const h = hashSecret(rawKey);
    const key = this.data.apiKeys.find((k) => {
      if (k.revokedAt) return false;
      const a = Buffer.from(k.keyHash, 'hex');
      const b = Buffer.from(h, 'hex');
      return a.length === b.length && timingSafeEqual(a, b);
    });
    if (!key) return undefined;
    const user = this.getUserById(key.userId);
    if (!user) return undefined;
    key.lastUsedAt = new Date().toISOString();
    this.save();
    return { user, key };
  }

  // ---- Saved Hosts ----

  listSavedHosts(userId: string): PublicSavedHost[] {
    return this.data.savedHosts
      .filter((h) => h.userId === userId)
      .sort((a, b) => (b.lastConnectedAt ?? b.updatedAt).localeCompare(a.lastConnectedAt ?? a.updatedAt))
      .map(toPublicHost);
  }

  getSavedHost(userId: string, hostId: string): SavedHostRecord | undefined {
    return this.data.savedHosts.find((h) => h.id === hostId && h.userId === userId);
  }

  getSavedHostCredentials(
    userId: string,
    hostId: string,
  ): { id: string; host: string; account?: string; secret?: string; allowUntrustedTls: boolean } | undefined {
    const row = this.getSavedHost(userId, hostId);
    if (!row) return undefined;
    let secret: string | undefined;
    if (row.encryptedPassword) {
      try {
        secret = this.decryptSecret(row.encryptedPassword);
      } catch {
        secret = undefined;
      }
    }
    return {
      id: row.id,
      host: row.host,
      ...(row.account ? { account: row.account } : {}),
      ...(secret !== undefined ? { secret } : {}),
      allowUntrustedTls: Boolean(row.allowUntrustedTls),
    };
  }

  touchSavedHostConnected(userId: string, hostId: string): void {
    const row = this.getSavedHost(userId, hostId);
    if (!row) return;
    const now = new Date().toISOString();
    row.lastConnectedAt = now;
    row.updatedAt = now;
    this.save();
  }

  upsertSavedHost(
    userId: string,
    input: {
      host: string;
      label?: string;
      account?: string;
      secret?: string;
      allowUntrustedTls?: boolean;
      clearCredentials?: boolean;
      connected?: boolean;
    },
  ): SavedHostRecord {
    const host = canonicalizeHostAddress(input.host);
    const hostKey = normalizeHostKey(host);
    const now = new Date().toISOString();
    let row = this.data.savedHosts.find(
      (h) => h.userId === userId && normalizeHostKey(h.host) === hostKey,
    );
    if (!row) {
      row = {
        id: `hst_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        userId,
        host,
        createdAt: now,
        updatedAt: now,
      };
      this.data.savedHosts.push(row);
    } else if (!input.connected) {
      row.host = host;
    }
    delete row.file;
    if (input.label !== undefined) row.label = input.label.trim() || undefined;
    if (input.clearCredentials) {
      delete row.encryptedPassword;
      if (input.account === undefined) delete row.account;
    }
    const isAutoConnectOnly = input.connected === true && input.secret === undefined && !input.clearCredentials;
    if (input.account !== undefined) {
      // Preserve existing stored (account, encryptedPassword) pair during automatic connect saves.
      if (!isAutoConnectOnly || !row.encryptedPassword) {
        row.account = input.account.trim() || undefined;
      }
    }
    if (input.secret !== undefined && input.secret.length > 0) {
      row.encryptedPassword = this.encryptSecret(input.secret);
    }
    if (input.allowUntrustedTls === true && !isAutoConnectOnly) {
      row.allowUntrustedTls = true;
    }
    if (input.connected) row.lastConnectedAt = now;
    row.updatedAt = now;
    this.save();
    return row;
  }

  updateSavedHostById(
    userId: string,
    hostId: string,
    patch: { host?: string; label?: string; account?: string; secret?: string; allowUntrustedTls?: boolean; clearCredentials?: boolean },
  ): SavedHostRecord | undefined {
    const row = this.getSavedHost(userId, hostId);
    if (!row) return undefined;
    if (patch.host !== undefined) {
      const nextHost = canonicalizeHostAddress(patch.host);
      if (nextHost) row.host = nextHost;
    }
    delete row.file;
    if (patch.label !== undefined) row.label = patch.label.trim() || undefined;
    if (patch.clearCredentials) {
      delete row.encryptedPassword;
      if (patch.account === undefined) delete row.account;
    }
    if (patch.account !== undefined) row.account = patch.account.trim() || undefined;
    if (patch.secret !== undefined && patch.secret.length > 0) {
      row.encryptedPassword = this.encryptSecret(patch.secret);
    }
    if (patch.allowUntrustedTls !== undefined) {
      if (patch.allowUntrustedTls) row.allowUntrustedTls = true;
      else delete row.allowUntrustedTls;
    }
    row.updatedAt = new Date().toISOString();
    this.save();
    return row;
  }

  deleteSavedHost(userId: string, hostId: string): boolean {
    const before = this.data.savedHosts.length;
    this.data.savedHosts = this.data.savedHosts.filter((h) => !(h.id === hostId && h.userId === userId));
    if (this.data.savedHosts.length === before) return false;
    this.save();
    return true;
  }

  // ---- Hosted .fmp12 Files (Per-User Isolated) ----

  listHostedFiles(userId: string): HostedFileRecord[] {
    return (this.data.hostedFiles ?? [])
      .filter((f) => f.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  listAllHostedFiles(): HostedFileRecord[] {
    return [...(this.data.hostedFiles ?? [])];
  }

  getHostedFile(userId: string, fileId: string): HostedFileRecord | undefined {
    return (this.data.hostedFiles ?? []).find((f) => f.id === fileId && f.userId === userId);
  }

  getHostedFileByDbName(dbName: string): HostedFileRecord | undefined {
    const lower = dbName.toLowerCase();
    return (this.data.hostedFiles ?? []).find((f) => f.dbName.toLowerCase() === lower);
  }

  createHostedFile(input: {
    id: string;
    userId: string;
    dbName: string;
    displayName: string;
    relPath: string;
    encrypted: boolean;
    earHint?: string;
    desiredServing: boolean;
    readOnly: boolean;
    sizeBytes: number;
  }): HostedFileRecord {
    this.data.hostedFiles ??= [];
    const now = new Date().toISOString();
    const rec: HostedFileRecord = {
      id: input.id,
      userId: input.userId,
      dbName: input.dbName,
      displayName: input.displayName,
      relPath: input.relPath,
      encrypted: input.encrypted,
      ...(input.earHint ? { earHint: input.earHint } : {}),
      desiredServing: input.desiredServing,
      readOnly: input.readOnly,
      sizeBytes: input.sizeBytes,
      createdAt: now,
      updatedAt: now,
    };
    this.data.hostedFiles.push(rec);
    this.save();
    return rec;
  }

  updateHostedFile(
    userId: string,
    fileId: string,
    patch: {
      displayName?: string;
      encrypted?: boolean;
      earHint?: string | null;
      desiredServing?: boolean;
      readOnly?: boolean;
      sizeBytes?: number;
    },
  ): HostedFileRecord | undefined {
    const rec = this.getHostedFile(userId, fileId);
    if (!rec) return undefined;
    if (patch.displayName !== undefined) rec.displayName = patch.displayName;
    if (patch.encrypted !== undefined) rec.encrypted = patch.encrypted;
    if (patch.earHint === null) delete rec.earHint;
    else if (patch.earHint !== undefined) rec.earHint = patch.earHint;
    if (patch.desiredServing !== undefined) rec.desiredServing = patch.desiredServing;
    if (patch.readOnly !== undefined) rec.readOnly = patch.readOnly;
    if (patch.sizeBytes !== undefined) rec.sizeBytes = patch.sizeBytes;
    rec.updatedAt = new Date().toISOString();
    this.save();
    return rec;
  }

  setHostedFileEarKey(userId: string, fileId: string, earKey: string | undefined): HostedFileRecord | undefined {
    const rec = this.getHostedFile(userId, fileId);
    if (!rec) return undefined;
    if (earKey === undefined) {
      delete rec.encryptedEarPassphrase;
    } else {
      rec.encryptedEarPassphrase = this.encryptSecret(earKey);
    }
    rec.updatedAt = new Date().toISOString();
    this.save();
    return rec;
  }

  getHostedFileEarKey(userId: string, fileId: string): string | undefined {
    const rec = this.getHostedFile(userId, fileId);
    if (!rec?.encryptedEarPassphrase) return undefined;
    try {
      return this.decryptSecret(rec.encryptedEarPassphrase);
    } catch {
      return undefined;
    }
  }

  getHostedFileEarKeyInternal(rec: HostedFileRecord): string | undefined {
    if (!rec.encryptedEarPassphrase) return undefined;
    try {
      return this.decryptSecret(rec.encryptedEarPassphrase);
    } catch {
      return undefined;
    }
  }

  deleteHostedFile(userId: string, fileId: string): HostedFileRecord | undefined {
    this.data.hostedFiles ??= [];
    const idx = this.data.hostedFiles.findIndex((f) => f.id === fileId && f.userId === userId);
    if (idx < 0) return undefined;
    const [removed] = this.data.hostedFiles.splice(idx, 1);
    this.data.workspaceProfiles = (this.data.workspaceProfiles ?? []).filter(
      (p) => !(p.userId === userId && p.targetId === fileId),
    );
    this.data.devBranches = (this.data.devBranches ?? []).filter(
      (b) => !(b.userId === userId && b.hostedFileId === fileId),
    );
    this.save();
    for (const fn of this.hostedFileDeletedListeners) {
      try {
        fn(userId, fileId);
      } catch {
        // listener errors must not abort hosted-file deletion
      }
    }
    return removed;
  }

  // ---- Dev Branches (Dev on openFM -> Promote to FMS) ----

  listDevBranches(userId: string): DevBranchRecord[] {
    return (this.data.devBranches ?? [])
      .filter((b) => b.userId === userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getDevBranch(userId: string, branchId: string): DevBranchRecord | undefined {
    return (this.data.devBranches ?? []).find((b) => b.id === branchId && b.userId === userId);
  }

  createDevBranch(input: {
    userId: string;
    hostedFileId: string;
    branchName: string;
    sourceHost: string;
    sourceDatabase: string;
    baseSha256: string;
    baseDigest: SchemaDigest;
  }): DevBranchRecord {
    this.data.devBranches ??= [];
    const now = new Date().toISOString();
    const rec: DevBranchRecord = {
      id: `br_${randomBytes(8).toString('hex')}`,
      userId: input.userId,
      hostedFileId: input.hostedFileId,
      branchName: input.branchName,
      sourceHost: input.sourceHost,
      sourceDatabase: input.sourceDatabase,
      baseSha256: input.baseSha256,
      baseDigest: input.baseDigest,
      createdAt: now,
      updatedAt: now,
    };
    this.data.devBranches.push(rec);
    this.save();
    return rec;
  }

  deleteDevBranch(userId: string, branchId: string): boolean {
    this.data.devBranches ??= [];
    const idx = this.data.devBranches.findIndex((b) => b.id === branchId && b.userId === userId);
    if (idx < 0) return false;
    this.data.devBranches.splice(idx, 1);
    this.save();
    return true;
  }

  // ---- Hosted .openfm Workspace Preferences & Context ----

  private getWorkspaceProfile(userId: string, targetId: string): WorkspaceProfileRecord | undefined {
    return (this.data.workspaceProfiles ?? []).find((p) => p.userId === userId && p.targetId === targetId);
  }

  getWorkspaceContext(userId: string, targetId: string, kaiAvailable: boolean): WorkspaceContextSnapshot {
    const globalRec = this.getWorkspaceProfile(userId, '__global__');
    const projRec = this.getWorkspaceProfile(userId, targetId);
    const globalPreferences = globalRec?.preferences ?? {};
    const projectPreferences = projRec?.preferences ?? {};
    const contextMarkdown = projRec?.contextMarkdown ?? '';
    const preferences = deepMergePreferences(globalPreferences, projectPreferences);
    const initialized = Boolean(projRec && (Object.keys(projectPreferences).length > 0 || contextMarkdown.trim().length > 0));
    return {
      mode: 'hosted',
      targetId,
      initialized,
      preferences,
      globalPreferences,
      projectPreferences,
      contextMarkdown,
      missingFields: computeMissingFields(preferences, contextMarkdown),
      kaiAvailable,
    };
  }

  updateWorkspacePreferences(
    userId: string,
    scope: 'project' | 'global',
    targetId: string,
    patch: WorkspacePreferences,
    replace = false,
  ): { scope: 'project' | 'global'; targetId: string; preferences: WorkspacePreferences } {
    if (!isPlainObject(patch)) throw new WorkspaceValidationError('preferences must be an object');
    assertNoSecrets(patch, 'preferences');
    const key = scope === 'global' ? '__global__' : targetId;
    this.data.workspaceProfiles ??= [];
    let rec = this.getWorkspaceProfile(userId, key);
    const base = replace ? {} : (rec?.preferences ?? {});
    const next: WorkspacePreferences = { version: 1, ...deepMergePreferences(base, patch) };
    const now = new Date().toISOString();
    if (rec) {
      rec.preferences = next;
      rec.updatedAt = now;
    } else {
      rec = { userId, targetId: key, preferences: next, contextMarkdown: '', updatedAt: now };
      this.data.workspaceProfiles.push(rec);
    }
    this.save();
    return { scope, targetId: key, preferences: next };
  }

  saveWorkspaceContext(
    userId: string,
    targetId: string,
    input: { markdown: string; mode?: 'replace' | 'append' | 'upsert-section'; section?: string },
  ): { targetId: string; bytes: number; contextMarkdown: string } {
    if (typeof input.markdown !== 'string') throw new WorkspaceValidationError('markdown must be a string');
    if (input.markdown.length > 65_536) throw new WorkspaceValidationError('markdown exceeds 64 KiB limit');
    assertNoSecrets(input.markdown, 'context.md');
    this.data.workspaceProfiles ??= [];
    let rec = this.getWorkspaceProfile(userId, targetId);
    const existing = rec?.contextMarkdown ?? '';
    const mode = input.mode ?? 'replace';
    let next: string;
    if (mode === 'append') {
      next = existing.trim() ? `${existing.trimEnd()}\n\n${input.markdown.trim()}\n` : `${input.markdown.trim()}\n`;
    } else if (mode === 'upsert-section') {
      if (!input.section?.trim()) throw new WorkspaceValidationError('section is required when mode is upsert-section');
      next = upsertMarkdownSection(existing, input.section, input.markdown);
    } else {
      next = `${input.markdown.trimEnd()}\n`;
    }
    const now = new Date().toISOString();
    if (rec) {
      rec.contextMarkdown = next;
      rec.updatedAt = now;
    } else {
      rec = { userId, targetId, preferences: {}, contextMarkdown: next, updatedAt: now };
      this.data.workspaceProfiles.push(rec);
    }
    this.save();
    return { targetId, bytes: Buffer.byteLength(next, 'utf8'), contextMarkdown: next };
  }
}
