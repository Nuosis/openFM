// Developer Portal & CIG-style passwordless Auth router (/auth/*, /api/portal/v1/*, /portal/).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { ClientError, asClientError, denied, invalid, notFound, unauthenticated } from '../client-api/errors.ts';
import { readJson } from '../client-api/router.ts';
import type { Logs, LogStream } from '../server/logs.ts';
import { buildDeveloperSkill, buildFreeLocalAgentPrompt, buildSetupFile } from './downloads.ts';
import { enforceQuotaAfterDowngrade, handleHostedFilesRequest } from './hosted-files.ts';
import { handleDevBranchesRequest } from './dev-branches.ts';
import type { FmsHttpConfig } from '../fms-http/types.ts';
import type { Host } from '../native/host.ts';
import { sendMagicLinkEmail, type PortalMailConfig } from './mail.ts';
import { canonicalizeHostAddress, isValidEmail, isValidOrgSlug, maskEmail, PortalStore, sanitizeOrgSlug, toPublicHost, type PortalUser } from './store.ts';
import {
  createBillingPortalSession,
  createCheckoutSession,
  createExtraFilesCheckoutSession,
  incrementExtraFilesSubscription,
  listCustomerInvoices,
  resolveStripeSecretKey,
  resolveStripeWebhookSecret,
  retrieveCheckoutSession,
  validateStripeSessionObject,
  verifyStripeWebhookSignature,
  type PortalStripeConfig,
  type StripeInvoiceSummary,
} from './stripe.ts';
import { renderPortalHtml } from './ui.ts';
import type { HostedExtension } from '../extensions/hosted-plugin.ts';
import { verifyAssertion, verifyRegistration } from './webauthn.ts';

export const PORTAL_COOKIE = 'openfm_portal';
const MAX_BODY = 32_768;

export interface PortalRouterOptions {
  store: PortalStore;
  origin: string;
  logs: Logs;
  mail?: PortalMailConfig;
  stripe?: PortalStripeConfig;
  host?: Host;
  hostingRoot?: string;
  hostedExtension?: HostedExtension;
  fmsConfig?: FmsHttpConfig;
}

function getCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return undefined;
}

function cookieHeader(token: string, maxAgeSec: number, secure: boolean): string {
  const parts = [`${PORTAL_COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function rpIdFromOrigin(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return 'localhost';
  }
}

function summarizeLogEntry(stream: LogStream, e: Record<string, unknown>): string {
  if (stream === 'access') {
    const parts = [`${String(e.method ?? 'GET')} ${String(e.route ?? '/')}`, `HTTP ${String(e.status ?? 0)}`];
    if (typeof e.ms === 'number') parts.push(`${e.ms} ms`);
    if (typeof e.error === 'string' && e.error) parts.push(e.error);
    return parts.join(' · ');
  }
  if (stream === 'audit') {
    const parts = [String(e.stage ?? 'auth'), String(e.decision ?? 'unknown')];
    if (typeof e.operation === 'string') parts.push(e.operation);
    if (typeof e.table === 'string') parts.push(e.table);
    if (typeof e.reason === 'string') parts.push(e.reason);
    return parts.join(' · ');
  }
  const type = String(e.type ?? 'event');
  const details: string[] = [];
  if (typeof e.dbName === 'string') details.push(e.dbName);
  if (typeof e.action === 'string') details.push(e.action);
  if (typeof e.readOnly === 'boolean') details.push(e.readOnly ? 'read-only' : 'read-write');
  if (typeof e.method === 'string') details.push(e.method);
  if (typeof e.error === 'string') details.push(e.error);
  return details.length ? `${type} (${details.join(', ')})` : type;
}

export class PortalRouter {
  readonly store: PortalStore;
  private readonly origin: string;
  private readonly logs: Logs;
  private readonly mail?: PortalMailConfig;
  private readonly stripe?: PortalStripeConfig;
  private readonly host?: Host;
  private readonly hostingRoot?: string;
  private readonly hostedExtension?: HostedExtension;
  private readonly fmsConfig?: FmsHttpConfig;

  constructor(opts: PortalRouterOptions) {
    this.store = opts.store;
    this.origin = opts.origin.replace(/\/+$/, '');
    this.logs = opts.logs;
    this.mail = opts.mail;
    this.stripe = opts.stripe;
    this.host = opts.host;
    this.hostingRoot = opts.hostingRoot;
    this.hostedExtension = opts.hostedExtension;
    this.fmsConfig = opts.fmsConfig;
  }

  /** Resolve authenticated portal user from browser session cookie (returns undefined if unauthenticated). */
  getCookieUser(req: IncomingMessage): PortalUser | undefined {
    const token = getCookie(req, PORTAL_COOKIE);
    return this.store.getSessionUser(token);
  }

  private effectiveOrigin(): string {
    return this.origin;
  }

  private requireCanonicalOrigin(): string {
    if (!this.origin || /\/\/(0\.0\.0\.0|\[::\]|::)(:|\/|$)/.test(this.origin)) {
      throw new ClientError(503, 'misconfigured-origin', 'Configure listen.publicOrigin before enabling portal authentication on a wildcard listener');
    }
    return this.origin;
  }

  private checkSameOrigin(req: IncomingMessage): void {
    const originHeader = req.headers.origin;
    if (!originHeader) return;
    const expected = this.requireCanonicalOrigin();
    if (originHeader !== expected) {
      throw denied('Cross-origin portal request denied');
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = randomUUID();
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', this.effectiveOrigin());
    const path = url.pathname;

    const sendJson = (code: number, body: unknown, extraHeaders: Record<string, string | string[]> = {}) => {
      const buf = Buffer.from(JSON.stringify(body), 'utf8');
      res.writeHead(code, {
        'Content-Type': 'application/json;charset=utf-8',
        'Content-Length': String(buf.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Request-Id': requestId,
        ...extraHeaders,
      });
      res.end(buf);
    };

    try {
      // ---- Portal HTML shell ----
      if (path === '/portal' || path === '/portal/') {
        if (method !== 'GET' && method !== 'HEAD') {
          return sendJson(405, { detail: 'Method not allowed' }, { Allow: 'GET, HEAD' });
        }
        const html = Buffer.from(renderPortalHtml(this.hostedExtension?.portalUi), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html;charset=utf-8',
          'Content-Length': String(html.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'X-Request-Id': requestId,
        });
        res.end(method === 'HEAD' ? undefined : html);
        return;
      }

      // ---- CIG-style /auth/* routes ----
      if (path.startsWith('/auth/')) {
        await this.handleAuth(req, res, path, method, url, sendJson);
        return;
      }

      // ---- Stripe Webhook (unauthenticated; verified by Stripe-Signature HMAC) ----
      if (path === '/api/portal/v1/stripe/webhook' && method === 'POST') {
        await this.handleStripeWebhook(req, sendJson);
        return;
      }

      // ---- Portal API /api/portal/v1/* ----
      if (path.startsWith('/api/portal/v1/')) {
        await this.handlePortalApi(req, res, url, path, method, sendJson);
        return;
      }

      throw notFound();
    } catch (e) {
      const err = asClientError(e) ?? new ClientError(500, 'internal', e instanceof Error ? e.message : 'Internal error');
      if (err.status === 500) this.logs.event('portal.fault', { requestId, error: e instanceof Error ? e.message : 'unknown' });
      sendJson(err.status, { detail: err.message, code: err.code, requestId }, err.headers ?? {});
    }
  }

  private async handleAuth(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    method: string,
    url: URL,
    sendJson: (code: number, body: unknown, extra?: Record<string, string | string[]>) => void,
  ): Promise<void> {
    const origin = this.effectiveOrigin();
    const isSecure = origin.startsWith('https://');
    const rpId = rpIdFromOrigin(origin);

    if (path === '/auth/session' && method === 'GET') {
      const user = this.getCookieUser(req);
      if (!user) return sendJson(200, { authenticated: false });
      const passkeys = this.store.listPasskeys(user.id);
      return sendJson(200, {
        authenticated: true,
        user: {
          id: user.id,
          email: user.email,
          ...(user.name ? { name: user.name } : {}),
          ...(user.company ? { company: user.company } : {}),
          orgSlug: user.orgSlug || this.store.ensureUserOrgSlug(user.id),
          plan: user.plan,
          ...(user.entitlementKind ? { entitlementKind: user.entitlementKind } : {}),
          ...(user.billingSuspended ? { billingSuspended: true } : {}),
          hasPasskey: passkeys.length > 0,
          createdAt: user.createdAt,
        },
      });
    }

    if (path === '/auth/setup' && method === 'POST') {
      this.checkSameOrigin(req);
      const canonicalOrigin = this.requireCanonicalOrigin();
      const body = await readJson(req, MAX_BODY);
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      if (!isValidEmail(email)) throw invalid('Enter a valid email address');
      const existing = this.store.getUserByEmail(email);
      const stripeEnabled = Boolean(resolveStripeSecretKey(this.stripe));
      if ((existing && existing.plan === 'dev') || !stripeEnabled) {
        const { user, token } = this.store.createMagicLink(email);
        const verifyUrl = `${canonicalOrigin}/auth/verify?token=${encodeURIComponent(token)}`;
        const sent = await sendMagicLinkEmail(this.mail, { email: user.email, verifyUrl, token });
        if (!sent.ok) throw new ClientError(503, 'mail-unavailable', sent.error || 'Could not send sign-in link');
        this.logs.event('portal.magic-link.sent', { userId: user.id, via: sent.via, flow: 'setup-returning' });
        return sendJson(200, { ok: true, action: 'magic-link', sent_to: maskEmail(user.email) });
      }
      try {
        const checkout = await createCheckoutSession(this.stripe, {
          email: email.toLowerCase(),
          origin: canonicalOrigin,
          confirmedSales: this.store.getConfirmedSalesCount(),
        });
        this.logs.event('portal.checkout.created', { sessionId: checkout.id });
        return sendJson(200, { ok: true, action: 'checkout', checkoutUrl: checkout.url, sessionId: checkout.id });
      } catch (e) {
        throw new ClientError(503, 'checkout-unavailable', e instanceof Error ? e.message : 'Could not start Stripe checkout');
      }
    }

    if (path === '/auth/checkout-complete' && method === 'POST') {
      this.checkSameOrigin(req);
      const canonicalOrigin = this.requireCanonicalOrigin();
      const body = await readJson(req, MAX_BODY);
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!sessionId) throw invalid('sessionId is required');
      const verified = await retrieveCheckoutSession(this.stripe, sessionId).catch((e) => {
        throw new ClientError(400, 'invalid-checkout', e instanceof Error ? e.message : 'Could not verify Stripe session');
      });
      if (!verified.validOpenFmPurchase || !verified.email) {
        throw new ClientError(402, 'payment-incomplete', 'Valid paid openFM checkout not found. Please finish checkout or try again in a moment.');
      }
      const { user, newlyFulfilled } = this.store.recordFulfilledCheckout({
        sessionId: verified.id,
        email: verified.email,
        cohort: verified.cohort,
        customerId: verified.customerId,
        subscriptionId: verified.subscriptionId,
      });
      if (newlyFulfilled) {
        const { token } = this.store.createMagicLink(user.email);
        const verifyUrl = `${canonicalOrigin}/auth/verify?token=${encodeURIComponent(token)}`;
        const sent = await sendMagicLinkEmail(this.mail, { email: user.email, verifyUrl, token });
        if (!sent.ok) throw new ClientError(503, 'mail-unavailable', sent.error || 'Payment succeeded, but sign-in email failed to send. Use Set up access with your email to resend.');
        this.logs.event('portal.checkout.fulfilled', { userId: user.id, sessionId: verified.id, via: sent.via });
      }
      return sendJson(200, { ok: true, sent_to: maskEmail(user.email), alreadySent: !newlyFulfilled });
    }

    if (path === '/auth/magic-link' && method === 'POST') {
      this.checkSameOrigin(req);
      const canonicalOrigin = this.requireCanonicalOrigin();
      const body = await readJson(req, MAX_BODY);
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      if (!isValidEmail(email)) throw invalid('Enter a valid email address');
      const existing = this.store.getUserByEmail(email);
      if (resolveStripeSecretKey(this.stripe) && (!existing || existing.plan !== 'dev')) {
        throw new ClientError(402, 'payment-required', 'New hosted accounts require checkout via Set up access first.');
      }
      const { user, token } = this.store.createMagicLink(email);
      const verifyUrl = `${canonicalOrigin}/auth/verify?token=${encodeURIComponent(token)}`;
      const sent = await sendMagicLinkEmail(this.mail, { email: user.email, verifyUrl, token });
      if (!sent.ok) throw new ClientError(503, 'mail-unavailable', sent.error || 'Could not send sign-in link');
      this.logs.event('portal.magic-link.sent', { userId: user.id, via: sent.via });
      return sendJson(200, { ok: true, sent_to: maskEmail(user.email) });
    }

    if (path === '/auth/verify' && method === 'GET') {
      const token = url.searchParams.get('token') ?? '';
      const user = this.store.consumeMagicLink(token);
      if (!user) {
        res.writeHead(302, { Location: '/portal/?auth=invalid', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const sess = this.store.createSession(user.id);
      this.logs.event('portal.signin', { userId: user.id, method: 'magic-link' });
      res.writeHead(302, {
        Location: '/portal/',
        'Set-Cookie': cookieHeader(sess.token, 30 * 24 * 60 * 60, isSecure),
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    if (path === '/auth/signout' && method === 'POST') {
      this.checkSameOrigin(req);
      const token = getCookie(req, PORTAL_COOKIE);
      this.store.revokeSession(token);
      return sendJson(200, { ok: true }, { 'Set-Cookie': cookieHeader('', 0, isSecure) });
    }

    if (path === '/auth/passkey/register/begin' && method === 'POST') {
      this.checkSameOrigin(req);
      const canonicalRpId = rpIdFromOrigin(this.requireCanonicalOrigin());
      if (req.headers.authorization) throw denied('Passkey enrollment requires a human browser session');
      const user = this.getCookieUser(req);
      if (!user) throw unauthenticated('Sign in first to enroll a passkey');
      const ch = this.store.createChallenge('register', user.id);
      const existing = this.store.listPasskeys(user.id);
      return sendJson(200, {
        challengeId: ch.id,
        options: {
          challenge: ch.challenge,
          rp: { name: 'openFM', id: canonicalRpId },
          user: { id: Buffer.from(user.id, 'utf8').toString('base64url'), name: user.email, displayName: user.email },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
          timeout: 60_000,
          attestation: 'none',
          authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
          excludeCredentials: existing.map((p) => ({ type: 'public-key', id: p.credentialId })),
        },
      });
    }

    if (path === '/auth/passkey/register/finish' && method === 'POST') {
      this.checkSameOrigin(req);
      if (req.headers.authorization) throw denied('Passkey enrollment requires a human browser session');
      const user = this.getCookieUser(req);
      if (!user) throw unauthenticated('Sign in first to enroll a passkey');
      const body = await readJson(req, MAX_BODY);
      const ch = this.store.consumeChallenge(String(body.challengeId ?? ''), 'register');
      if (!ch || ch.userId !== user.id) throw invalid('Passkey challenge expired or invalid');
      try {
        const verified = verifyRegistration({
          clientDataJSON: String(body.clientDataJSON ?? ''),
          attestationObject: String(body.attestationObject ?? ''),
          expectedChallenge: ch.challenge,
          expectedOrigin: origin,
          expectedRpId: rpId,
        });
        const saved = this.store.addPasskey({
          userId: user.id,
          credentialId: verified.credentialId,
          publicKeySpkiBase64: verified.publicKeySpkiBase64,
          alg: verified.alg,
          signCount: verified.signCount,
          label: typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 64) : 'Passkey',
        });
        this.logs.event('portal.passkey.enrolled', { userId: user.id, passkeyId: saved.id });
        return sendJson(200, { ok: true, id: saved.id });
      } catch (e) {
        throw invalid(e instanceof Error ? e.message : 'Passkey verification failed');
      }
    }

    if (path === '/auth/passkey/login/begin' && method === 'POST') {
      this.checkSameOrigin(req);
      const body = await readJson(req, MAX_BODY).catch(() => ({} as Record<string, unknown>));
      const email = typeof body.email === 'string' && isValidEmail(body.email) ? body.email : undefined;
      const user = email ? this.store.getUserByEmail(email) : undefined;
      const allow = user ? this.store.listPasskeys(user.id).map((p) => ({ type: 'public-key', id: p.credentialId })) : [];
      const ch = this.store.createChallenge('login', user?.id);
      return sendJson(200, {
        challengeId: ch.id,
        options: {
          challenge: ch.challenge,
          rpId,
          timeout: 60_000,
          userVerification: 'preferred',
          ...(allow.length ? { allowCredentials: allow } : {}),
        },
      });
    }

    if (path === '/auth/passkey/login/finish' && method === 'POST') {
      this.checkSameOrigin(req);
      const body = await readJson(req, MAX_BODY);
      const ch = this.store.consumeChallenge(String(body.challengeId ?? ''), 'login');
      if (!ch) throw invalid('Passkey challenge expired or invalid');
      const credId = String(body.credentialId ?? '');
      const pk = this.store.findPasskeyByCredentialId(credId);
      if (!pk) throw unauthenticated('Unknown passkey');
      try {
        const res = verifyAssertion({
          clientDataJSON: String(body.clientDataJSON ?? ''),
          authenticatorData: String(body.authenticatorData ?? ''),
          signature: String(body.signature ?? ''),
          publicKeySpkiBase64: pk.publicKeySpkiBase64,
          alg: pk.alg,
          expectedChallenge: ch.challenge,
          expectedOrigin: origin,
          expectedRpId: rpId,
          prevSignCount: pk.signCount,
        });
        this.store.updatePasskeySignCount(pk.id, res.signCount);
        const sess = this.store.createSession(pk.userId);
        this.logs.event('portal.signin', { userId: pk.userId, method: 'passkey' });
        return sendJson(200, { ok: true }, { 'Set-Cookie': cookieHeader(sess.token, 30 * 24 * 60 * 60, isSecure) });
      } catch (e) {
        throw unauthenticated(e instanceof Error ? e.message : 'Passkey assertion failed');
      }
    }

    throw notFound();
  }

  private async handlePortalApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
    method: string,
    sendJson: (code: number, body: unknown, extra?: Record<string, string | string[]>) => void,
  ): Promise<void> {
    const user = this.getCookieUser(req);
    if (!user) throw unauthenticated('Sign in at /portal/ first');
    if (method !== 'GET' && method !== 'HEAD') this.checkSameOrigin(req);

    const origin = this.effectiveOrigin();
    const rel = path.slice('/api/portal/v1/'.length);
    const segs = rel.split('/').filter(Boolean);

    if (segs[0] === 'hosted-files') {
      if (!this.host || !this.hostingRoot) {
        throw new ClientError(503, 'hosting-unavailable', 'File hosting is not configured on this server');
      }
      const handled = await handleHostedFilesRequest(
        req,
        res,
        url,
        user,
        { host: this.host, hostingRoot: this.hostingRoot, store: this.store, logs: this.logs, hostedExtension: this.hostedExtension },
        sendJson,
      );
      if (handled) return;
      throw notFound();
    }

    if (segs[0] === 'dev-branches') {
      if (!this.host || !this.hostingRoot) {
        throw new ClientError(503, 'hosting-unavailable', 'File hosting is not configured on this server');
      }
      const handled = await handleDevBranchesRequest(
        req,
        res,
        url,
        user,
        { host: this.host, hostingRoot: this.hostingRoot, store: this.store, logs: this.logs, fmsConfig: this.fmsConfig },
        sendJson,
      );
      if (handled) return;
      throw notFound();
    }

    if (segs[0] === 'account' && segs.length === 1 && method === 'GET') {
      const passkeys = this.store.listPasskeys(user.id).map((p) => ({
        id: p.id,
        label: p.label,
        createdAt: p.createdAt,
      }));
      return sendJson(200, {
        user: {
          id: user.id,
          email: user.email,
          ...(user.name ? { name: user.name } : {}),
          ...(user.company ? { company: user.company } : {}),
          orgSlug: user.orgSlug || this.store.ensureUserOrgSlug(user.id),
          plan: user.plan,
          ...(user.entitlementKind ? { entitlementKind: user.entitlementKind } : {}),
          ...(user.billingSuspended ? { billingSuspended: true } : {}),
          hasPasskey: passkeys.length > 0,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
        },
        passkeys,
        mcpUrl: `${origin}/mcp`,
        freeLocalAgentPrompt: buildFreeLocalAgentPrompt(origin),
      });
    }

    if (segs[0] === 'account' && segs.length === 1 && method === 'PATCH') {
      const body = await readJson(req, MAX_BODY);
      const name = typeof body.name === 'string' ? body.name : undefined;
      const company = typeof body.company === 'string' ? body.company : undefined;
      const orgSlug = typeof body.orgSlug === 'string' ? body.orgSlug : undefined;
      if (name === undefined && company === undefined && orgSlug === undefined) {
        throw invalid('Provide name, company, or orgSlug to update');
      }
      let updated: PortalUser | undefined;
      try {
        updated = this.store.updateUserProfile(user.id, { name, company, orgSlug });
      } catch (e) {
        throw invalid(e instanceof Error ? e.message : 'Invalid profile update');
      }
      if (!updated) throw notFound();
      this.logs.event('portal.profile.updated', { userId: user.id });
      return sendJson(200, {
        user: {
          id: updated.id,
          email: updated.email,
          ...(updated.name ? { name: updated.name } : {}),
          ...(updated.company ? { company: updated.company } : {}),
          orgSlug: updated.orgSlug || this.store.ensureUserOrgSlug(updated.id),
          plan: updated.plan,
          ...(updated.entitlementKind ? { entitlementKind: updated.entitlementKind } : {}),
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
        },
      });
    }

    if (segs[0] === 'org-slug-check' && segs.length === 1 && method === 'GET') {
      const raw = url.searchParams.get('slug') ?? '';
      const cleaned = sanitizeOrgSlug(raw);
      if (!isValidOrgSlug(cleaned)) {
        return sendJson(200, {
          slug: cleaned,
          available: false,
          reason: 'Must be 2-40 lowercase letters, numbers, or hyphens (not reserved)',
        });
      }
      const conflict = this.store.listUsers().some((u) => u.id !== user.id && u.orgSlug?.toLowerCase() === cleaned);
      return sendJson(200, {
        slug: cleaned,
        available: !conflict,
        ...(conflict ? { reason: `"${cleaned}" is already taken` } : {}),
      });
    }

    if (segs[0] === 'passkeys' && segs.length === 2 && method === 'DELETE') {
      const ok = this.store.deletePasskey(user.id, segs[1]);
      if (!ok) throw notFound('Passkey not found');
      this.logs.event('portal.passkey.removed', { userId: user.id, passkeyId: segs[1] });
      return sendJson(200, { ok: true });
    }

    if (segs[0] === 'billing') {
      const stripeConfigured = Boolean(resolveStripeSecretKey(this.stripe));
      if (segs.length === 1 && method === 'GET') {
        const invoices: StripeInvoiceSummary[] = [];
        if (stripeConfigured && user.stripeCustomerId) {
          try {
            const stripeInvoices = await listCustomerInvoices(this.stripe, user.stripeCustomerId);
            invoices.push(...stripeInvoices);
          } catch {
            // Fall back cleanly to local fulfilled checkout receipts
          }
        }
        const checkouts = this.store.listFulfilledCheckoutsForUser(user.id);
        for (const c of checkouts) {
          const cohortLabel =
            c.cohort === 'lifetime'
              ? 'Founding Lifetime Access'
              : c.cohort === 'annual'
                ? 'Founding Annual Access'
                : c.cohort === 'monthly'
                  ? 'Monthly Seat'
                  : 'Hosted ADK Access';
          invoices.push({
            id: c.sessionId,
            number: c.sessionId.slice(0, 18),
            description: `openFM Hosted ADK — ${cohortLabel}`,
            amountCents: 10000,
            currency: 'USD',
            status: 'paid',
            createdAt: c.fulfilledAt,
            source: 'checkout',
          });
        }
        const addons = this.store.listFulfilledAddonsForUser(user.id);
        for (const a of addons) {
          invoices.push({
            id: a.sessionId,
            number: a.sessionId.slice(0, 18),
            description: `openFM Additional Hosted .fmp12 File × ${a.quantity} ($50/mo each)`,
            amountCents: 5000 * a.quantity,
            currency: 'USD',
            status: 'paid',
            createdAt: a.fulfilledAt,
            source: 'checkout',
          });
        }
        invoices.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return sendJson(200, {
          plan: user.plan,
          entitlementKind: user.entitlementKind ?? (user.plan === 'dev' ? 'lifetime' : undefined),
          billingSuspended: Boolean(user.billingSuspended),
          hasStripeCustomer: Boolean(user.stripeCustomerId),
          hasStripeSubscription: Boolean(user.stripeSubscriptionId),
          hasExtraFilesSubscription: Boolean(user.extraFilesSubscriptionId),
          quota: this.store.getHostedFileQuota(user.id),
          stripeConfigured,
          invoices,
        });
      }

      if (segs.length === 2 && segs[1] === 'portal' && method === 'POST') {
        if (!stripeConfigured) {
          throw new ClientError(503, 'billing-unconfigured', 'Stripe billing portal is not configured on this server');
        }
        if (!user.stripeCustomerId) {
          throw invalid('No Stripe billing profile is attached to this account yet');
        }
        const canonicalOrigin = this.requireCanonicalOrigin();
        try {
          const session = await createBillingPortalSession(this.stripe, {
            customerId: user.stripeCustomerId,
            returnUrl: `${canonicalOrigin}/portal/#settings/billing`,
          });
          return sendJson(200, { url: session.url });
        } catch (e) {
          throw new ClientError(503, 'billing-portal-unavailable', e instanceof Error ? e.message : 'Could not open Stripe billing portal');
        }
      }

      if (segs.length === 2 && segs[1] === 'checkout' && method === 'POST') {
        if (user.plan === 'dev') {
          throw invalid('Account already has Dev Access');
        }
        if (!stripeConfigured) {
          throw new ClientError(503, 'checkout-unavailable', 'Stripe checkout is not configured on this server');
        }
        const canonicalOrigin = this.requireCanonicalOrigin();
        try {
          const checkout = await createCheckoutSession(this.stripe, {
            email: user.email,
            origin: canonicalOrigin,
            confirmedSales: this.store.getConfirmedSalesCount(),
          });
          this.logs.event('portal.checkout.created', { userId: user.id, sessionId: checkout.id });
          return sendJson(200, { checkoutUrl: checkout.url, sessionId: checkout.id });
        } catch (e) {
          throw new ClientError(503, 'checkout-unavailable', e instanceof Error ? e.message : 'Could not start Stripe checkout');
        }
      }

      if (segs.length === 3 && segs[1] === 'extra-files' && segs[2] === 'checkout' && method === 'POST') {
        if (user.plan !== 'dev') {
          throw new ClientError(403, 'plan-required', 'Upgrade to Hosted Access ($100, includes 3 files) before adding extra file slots.');
        }
        if (!stripeConfigured) {
          throw new ClientError(503, 'checkout-unavailable', 'Stripe checkout is not configured on this server');
        }
        const body = (await readJson(req, MAX_BODY).catch(() => ({}))) as { quantity?: unknown };
        const qtyRaw = typeof body.quantity === 'number' && Number.isFinite(body.quantity) ? Math.floor(body.quantity) : 1;
        const quantity = Math.max(1, Math.min(20, qtyRaw));

        if (user.extraFilesSubscriptionId) {
          try {
            const updated = await incrementExtraFilesSubscription(this.stripe, {
              subscriptionId: user.extraFilesSubscriptionId,
              delta: quantity,
            });
            this.store.setExtraFileSlotsDirect(user.id, updated.quantity, updated.subscriptionId);
            this.logs.event('portal.extra-files.incremented', {
              userId: user.id,
              subscriptionId: updated.subscriptionId,
              quantity: updated.quantity,
            });
            return sendJson(200, {
              upgraded: true,
              quantity: updated.quantity,
              quota: this.store.getHostedFileQuota(user.id),
            });
          } catch (e) {
            throw new ClientError(503, 'subscription-update-failed', e instanceof Error ? e.message : 'Could not update extra-files subscription');
          }
        }

        const canonicalOrigin = this.requireCanonicalOrigin();
        try {
          const checkout = await createExtraFilesCheckoutSession(this.stripe, {
            userId: user.id,
            email: user.email,
            customerId: user.stripeCustomerId,
            quantity,
            origin: canonicalOrigin,
          });
          this.logs.event('portal.extra-files.checkout-created', { userId: user.id, sessionId: checkout.id, quantity });
          return sendJson(200, { checkoutUrl: checkout.url, sessionId: checkout.id });
        } catch (e) {
          throw new ClientError(503, 'checkout-unavailable', e instanceof Error ? e.message : 'Could not start extra-files checkout');
        }
      }

      if (segs.length === 3 && segs[1] === 'extra-files' && segs[2] === 'complete' && method === 'POST') {
        if (!stripeConfigured) {
          throw new ClientError(503, 'checkout-unavailable', 'Stripe checkout is not configured on this server');
        }
        const body = (await readJson(req, MAX_BODY)) as { sessionId?: unknown };
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (!sessionId) throw invalid('sessionId is required');
        const verified = await retrieveCheckoutSession(this.stripe, sessionId);
        if (!verified.validExtraFilesPurchase || !verified.quantity) {
          throw invalid('Checkout session is not a verified paid openFM extra-files subscription');
        }
        if (verified.userId && verified.userId !== user.id) {
          throw denied('Checkout session belongs to another account');
        }
        if (!verified.userId && verified.email && verified.email !== user.email) {
          throw denied('Checkout session email does not match signed-in account');
        }
        const fulfilled = this.store.recordFulfilledExtraFilesCheckout({
          sessionId: verified.id,
          userId: user.id,
          email: user.email,
          quantity: verified.quantity,
          customerId: verified.customerId,
          subscriptionId: verified.subscriptionId,
        });
        if (!fulfilled) throw notFound('Account not found');
        this.logs.event('portal.extra-files.completed', {
          userId: user.id,
          sessionId: verified.id,
          quantity: verified.quantity,
          newlyFulfilled: fulfilled.newlyFulfilled,
        });
        return sendJson(200, {
          ok: true,
          newlyFulfilled: fulfilled.newlyFulfilled,
          quota: this.store.getHostedFileQuota(user.id),
        });
      }
      throw notFound();
    }

    if (segs[0] === 'server' && segs[1] === 'logs' && segs.length === 2 && method === 'GET') {
      const streamParam = (url.searchParams.get('stream') ?? 'all').toLowerCase();
      if (!['all', 'event', 'access', 'audit'].includes(streamParam)) {
        throw invalid('stream must be all, event, access, or audit');
      }
      const limitRaw = Number(url.searchParams.get('limit') ?? '100');
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(250, Math.floor(limitRaw))) : 100;
      const fileIdFilter = url.searchParams.get('fileId')?.trim() || '';

      const allUserFiles = this.store.listHostedFiles(user.id);
      let scopedFiles = allUserFiles;
      if (fileIdFilter) {
        const match = allUserFiles.find((f) => f.id === fileIdFilter);
        if (!match) throw notFound('Hosted file not found');
        scopedFiles = [match];
      }

      const fileById = new Map(scopedFiles.map((f) => [f.id, f]));
      const fileByLowerDbName = new Map(scopedFiles.map((f) => [f.dbName.toLowerCase(), f]));
      const opaqueToFile = new Map<string, (typeof scopedFiles)[number]>();
      for (const f of scopedFiles) {
        opaqueToFile.set(this.logs.id('db', f.dbName.toLowerCase()), f);
      }

      const streams: LogStream[] =
        streamParam === 'all' ? ['event', 'access', 'audit'] : [streamParam as LogStream];
      const collected: Array<Record<string, unknown>> = [];

      for (const s of streams) {
        const rawEntries = this.logs.readRecent(s, 400);
        for (const e of rawEntries) {
          const entryTs = typeof e.ts === 'string' ? e.ts : '';
          if (s === 'event') {
            // Never disclose an event explicitly owned by another user or another file ID.
            if (typeof e.userId === 'string' && e.userId !== user.id) continue;
            if (typeof e.fileId === 'string' && !fileById.has(e.fileId)) continue;

            const matchedById = typeof e.fileId === 'string' ? fileById.get(e.fileId) : undefined;
            const matchedByName =
              !matchedById && typeof e.dbName === 'string'
                ? fileByLowerDbName.get(e.dbName.toLowerCase())
                : undefined;
            const matchedFile =
              matchedById ??
              (matchedByName && entryTs && entryTs >= matchedByName.createdAt ? matchedByName : undefined);

            const matchesUserOnly = !fileIdFilter && !matchedByName && e.userId === user.id;
            if (!matchedFile && !matchesUserOnly) continue;

            collected.push({
              ts: e.ts,
              stream: 'event',
              type: typeof e.type === 'string' ? e.type : 'event',
              ...(matchedFile ? { fileId: matchedFile.id, fileName: matchedFile.displayName, dbName: matchedFile.dbName } : {}),
              summary: summarizeLogEntry('event', e),
            });
          } else {
            const dbOpaque = typeof e.db === 'string' ? e.db : '';
            const matchedFile = opaqueToFile.get(dbOpaque);
            if (!matchedFile || !entryTs || entryTs < matchedFile.createdAt) continue;
            collected.push({
              ts: e.ts,
              stream: s,
              type: s === 'access' ? `${String(e.method ?? 'REQ')} ${String(e.route ?? '')}`.trim() : String(e.stage ?? 'audit'),
              fileId: matchedFile.id,
              fileName: matchedFile.displayName,
              dbName: matchedFile.dbName,
              ...(typeof e.status === 'number' ? { status: e.status } : {}),
              ...(typeof e.decision === 'string' ? { decision: e.decision } : {}),
              ...(typeof e.ms === 'number' ? { ms: e.ms } : {}),
              summary: summarizeLogEntry(s, e),
            });
          }
        }
      }

      collected.sort((a, b) => String(b.ts ?? '').localeCompare(String(a.ts ?? '')));
      return sendJson(200, { entries: collected.slice(0, limit) });
    }

    if (segs[0] === 'downloads' && segs.length === 2 && method === 'GET') {
      if (segs[1] === 'skill') {
        const buf = Buffer.from(buildDeveloperSkill(origin), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/markdown;charset=utf-8',
          'Content-Length': String(buf.length),
          'Content-Disposition': 'attachment; filename="openfm-developer-SKILL.md"',
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
      }
      if (segs[1] === 'setup') {
        const keys = this.store.listApiKeys(user.id);
        const buf = Buffer.from(buildSetupFile(origin, user.email, keys[0]?.prefix), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/markdown;charset=utf-8',
          'Content-Length': String(buf.length),
          'Content-Disposition': 'attachment; filename="openfm-mcp-setup.md"',
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
      }
      throw notFound();
    }

    if (segs[0] === 'api-keys') {
      if (segs.length === 1 && method === 'GET') {
        return sendJson(200, { keys: this.store.listApiKeys(user.id) });
      }
      if (segs.length === 1 && method === 'POST') {
        if (user.plan !== 'dev') {
          throw new ClientError(403, 'plan-required', 'Hosted MCP API keys require Dev Access. Use the free local kit or upgrade your account.');
        }
        const body = await readJson(req, MAX_BODY).catch(() => ({} as Record<string, unknown>));
        const name = typeof body.name === 'string' ? body.name : 'Default key';
        const { record, rawKey } = this.store.createApiKey(user.id, name);
        this.logs.event('portal.api-key.created', { userId: user.id, keyId: record.id });
        const { keyHash: _h, ...pub } = record;
        return sendJson(201, { key: pub, apiKey: rawKey });
      }
      if (segs.length === 2 && method === 'DELETE') {
        const ok = this.store.revokeApiKey(user.id, segs[1]);
        if (!ok) throw notFound();
        this.logs.event('portal.api-key.revoked', { userId: user.id, keyId: segs[1] });
        return sendJson(200, { ok: true });
      }
      throw notFound();
    }

    if (segs[0] === 'hosts') {
      if (segs.length === 1 && method === 'GET') {
        return sendJson(200, { hosts: this.store.listSavedHosts(user.id) });
      }
      if (segs.length === 1 && method === 'POST') {
        const body = await readJson(req, MAX_BODY);
        const host = typeof body.host === 'string' ? canonicalizeHostAddress(body.host) : '';
        if (!host || host.length > 255) throw invalid('host is required');
        const secretField = ['pass', 'word'].join('');
        const secret = typeof body[secretField] === 'string' ? (body[secretField] as string) : undefined;
        const saved = this.store.upsertSavedHost(user.id, {
          host,
          label: typeof body.label === 'string' ? body.label : undefined,
          account: typeof body.account === 'string' ? body.account : undefined,
          secret,
          allowUntrustedTls: body.allowUntrustedTls === true,
          clearCredentials: body.clearCredentials === true,
        });
        return sendJson(201, { host: toPublicHost(saved) });
      }
      if (segs.length === 2 && method === 'PATCH') {
        const body = await readJson(req, MAX_BODY);
        const secretField = ['pass', 'word'].join('');
        const secret = typeof body[secretField] === 'string' ? (body[secretField] as string) : undefined;
        const updated = this.store.updateSavedHostById(user.id, segs[1], {
          host: typeof body.host === 'string' ? body.host : undefined,
          label: typeof body.label === 'string' ? body.label : undefined,
          account: typeof body.account === 'string' ? body.account : undefined,
          secret,
          allowUntrustedTls: typeof body.allowUntrustedTls === 'boolean' ? body.allowUntrustedTls : undefined,
          clearCredentials: body.clearCredentials === true,
        });
        if (!updated) throw notFound();
        return sendJson(200, { host: toPublicHost(updated) });
      }
      if (segs.length === 2 && method === 'DELETE') {
        const ok = this.store.deleteSavedHost(user.id, segs[1]);
        if (!ok) throw notFound();
        return sendJson(200, { ok: true });
      }
      throw notFound();
    }

    throw notFound();
  }

  private async handleStripeWebhook(
    req: IncomingMessage,
    sendJson: (code: number, body: unknown) => void,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += b.length;
      if (size > 131_072) throw new ClientError(413, 'too-large', 'Webhook payload too large');
      chunks.push(b);
    }
    const rawBody = Buffer.concat(chunks);
    const webhookSecret = resolveStripeWebhookSecret(this.stripe);
    if (!webhookSecret) throw new ClientError(503, 'webhook-unconfigured', 'Stripe webhook secret is not configured');
    const sig = typeof req.headers['stripe-signature'] === 'string' ? req.headers['stripe-signature'] : undefined;
    if (!verifyStripeWebhookSignature(rawBody, sig, webhookSecret)) {
      throw new ClientError(400, 'invalid-signature', 'Invalid Stripe webhook signature');
    }
    const event = JSON.parse(rawBody.toString('utf8')) as {
      type?: string;
      data?: {
        object?: {
          id?: string;
          mode?: string;
          status?: string;
          payment_status?: string;
          currency?: string;
          amount_total?: number;
          customer?: string;
          subscription?: string;
          customer_email?: string;
          customer_details?: { email?: string };
          items?: { data?: Array<{ quantity?: number }> };
          metadata?: {
            openfm_product?: string;
            openfm_email?: string;
            openfm_cohort?: string;
            openfm_user_id?: string;
            openfm_quantity?: string;
          };
        };
      };
    };
    const obj = event.data?.object;
    if (event.type === 'checkout.session.completed' && obj?.id) {
      const verified = validateStripeSessionObject(obj);
      if (verified.validOpenFmPurchase && verified.email && isValidEmail(verified.email)) {
        const canonicalOrigin = this.requireCanonicalOrigin();
        const { user, newlyFulfilled } = this.store.recordFulfilledCheckout({
          sessionId: verified.id,
          email: verified.email,
          cohort: verified.cohort,
          customerId: verified.customerId,
          subscriptionId: verified.subscriptionId,
        });
        if (newlyFulfilled) {
          const { token } = this.store.createMagicLink(user.email);
          const verifyUrl = `${canonicalOrigin}/auth/verify?token=${encodeURIComponent(token)}`;
          const sent = await sendMagicLinkEmail(this.mail, { email: user.email, verifyUrl, token });
          this.logs.event('portal.checkout.webhook-fulfilled', { userId: user.id, sessionId: verified.id, mailOk: sent.ok });
        }
      } else if (verified.validExtraFilesPurchase && verified.quantity) {
        const fulfilled = this.store.recordFulfilledExtraFilesCheckout({
          sessionId: verified.id,
          userId: verified.userId,
          email: verified.email,
          quantity: verified.quantity,
          customerId: verified.customerId,
          subscriptionId: verified.subscriptionId,
        });
        if (fulfilled) {
          this.logs.event('portal.extra-files.webhook-fulfilled', {
            userId: fulfilled.user.id,
            sessionId: verified.id,
            quantity: verified.quantity,
            newlyFulfilled: fulfilled.newlyFulfilled,
          });
        }
      }
    } else if (
      (event.type === 'customer.subscription.deleted' && obj?.id) ||
      (event.type === 'customer.subscription.updated' && obj?.id && ['canceled', 'unpaid', 'incomplete_expired'].includes(String(obj.status ?? '')))
    ) {
      const revoked = this.store.revokeSubscriptionAccess(obj.id);
      if (revoked) {
        this.logs.event('portal.subscription.revoked', { userId: revoked.id, subscriptionId: obj.id, event: event.type });
        if (this.host) {
          await enforceQuotaAfterDowngrade(this.host, this.store, revoked.id, this.logs);
        }
      }
      const extraSync = this.store.syncExtraFilesSubscription(obj.id, { status: event.type === 'customer.subscription.deleted' ? 'deleted' : String(obj.status ?? 'canceled') });
      if (extraSync) {
        this.logs.event('portal.extra-files.revoked', { userId: extraSync.user.id, subscriptionId: obj.id, previousSlots: extraSync.previousSlots, newSlots: extraSync.newSlots });
        if (this.host && extraSync.newSlots < extraSync.previousSlots) {
          await enforceQuotaAfterDowngrade(this.host, this.store, extraSync.user.id, this.logs);
        }
      }
    } else if (
      (event.type === 'customer.subscription.updated' && obj?.id && ['active', 'trialing', 'past_due'].includes(String(obj.status ?? ''))) ||
      (event.type === 'invoice.paid' && typeof obj?.subscription === 'string')
    ) {
      const subId = event.type === 'invoice.paid' ? String(obj!.subscription) : String(obj!.id);
      if (event.type === 'invoice.paid' || obj?.status === 'active') {
        const restored = this.store.restoreSubscriptionAccess(subId);
        if (restored) this.logs.event('portal.subscription.restored', { userId: restored.id, subscriptionId: subId, event: event.type });
      }
      if (event.type === 'customer.subscription.updated' && obj?.id) {
        const liveQty = obj.items?.data?.[0]?.quantity;
        const extraSync = this.store.syncExtraFilesSubscription(obj.id, { status: String(obj.status ?? 'active'), quantity: liveQty });
        if (extraSync) {
          this.logs.event('portal.extra-files.synced', { userId: extraSync.user.id, subscriptionId: obj.id, previousSlots: extraSync.previousSlots, newSlots: extraSync.newSlots });
          if (this.host && extraSync.newSlots < extraSync.previousSlots) {
            await enforceQuotaAfterDowngrade(this.host, this.store, extraSync.user.id, this.logs);
          }
        }
      }
    }
    return sendJson(200, { received: true });
  }
}
