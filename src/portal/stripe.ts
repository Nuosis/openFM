// Zero-dependency Stripe Checkout & webhook verification helper for openFM Hosted ADK ($100 Founding offer).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

export interface PortalStripeConfig {
  secretKeyFile?: string;
  webhookSecretFile?: string;
  apiBaseUrl?: string; // default 'https://api.stripe.com' (overridable for local evals)
}

export interface StripeCheckoutResult {
  id: string;
  url: string;
}

export interface VerifiedCheckoutSession {
  id: string;
  paid: boolean;
  validOpenFmPurchase: boolean;
  email?: string;
  customerId?: string;
  subscriptionId?: string;
  cohort?: 'lifetime' | 'annual' | 'monthly';
}

function readKeyFile(path: string | undefined, envName: string): string | undefined {
  if (path && existsSync(path)) {
    const v = readFileSync(path, 'utf8').trim();
    if (v) return v;
  }
  return process.env[envName]?.trim() || undefined;
}

export function resolveStripeSecretKey(cfg?: PortalStripeConfig): string | undefined {
  return readKeyFile(cfg?.secretKeyFile, 'OPENFM_STRIPE_SECRET_KEY');
}

export function resolveStripeWebhookSecret(cfg?: PortalStripeConfig): string | undefined {
  return readKeyFile(cfg?.webhookSecretFile, 'OPENFM_STRIPE_WEBHOOK_SECRET');
}

function resolveApiBase(cfg?: PortalStripeConfig): string {
  return (cfg?.apiBaseUrl || process.env.OPENFM_STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '');
}

export function currentOfferForSales(confirmedSales: number): {
  cohort: 'lifetime' | 'annual' | 'monthly';
  mode: 'payment' | 'subscription';
  unitAmountCents: number;
  interval?: 'year' | 'month';
  productName: string;
} {
  if (confirmedSales < 1000) {
    return {
      cohort: 'lifetime',
      mode: 'payment',
      unitAmountCents: 10000,
      productName: 'openFM Hosted ADK — Founding Lifetime Access',
    };
  }
  if (confirmedSales < 2000) {
    return {
      cohort: 'annual',
      mode: 'subscription',
      unitAmountCents: 10000,
      interval: 'year',
      productName: 'openFM Hosted ADK — Founding Annual Access',
    };
  }
  return {
    cohort: 'monthly',
    mode: 'subscription',
    unitAmountCents: 10000,
    interval: 'month',
    productName: 'openFM Hosted ADK — Monthly Seat',
  };
}

export async function createCheckoutSession(
  cfg: PortalStripeConfig | undefined,
  params: { email: string; origin: string; confirmedSales: number },
): Promise<StripeCheckoutResult> {
  const secretKey = resolveStripeSecretKey(cfg);
  if (!secretKey) {
    throw new Error('Stripe checkout is not configured on this server');
  }
  const offer = currentOfferForSales(params.confirmedSales);
  const cleanOrigin = params.origin.replace(/\/+$/, '');
  const form = new URLSearchParams();
  form.set('mode', offer.mode);
  form.set('customer_email', params.email);
  form.set('success_url', `${cleanOrigin}/portal/?checkout=success&session_id={CHECKOUT_SESSION_ID}`);
  form.set('cancel_url', `${cleanOrigin}/portal/?checkout=cancelled`);
  form.set('line_items[0][quantity]', '1');
  form.set('line_items[0][price_data][currency]', 'usd');
  form.set('line_items[0][price_data][unit_amount]', String(offer.unitAmountCents));
  form.set('line_items[0][price_data][product_data][name]', offer.productName);
  if (offer.interval) {
    form.set('line_items[0][price_data][recurring][interval]', offer.interval);
  }
  form.set('metadata[openfm_product]', 'hosted_adk');
  form.set('metadata[openfm_email]', params.email);
  form.set('metadata[openfm_cohort]', offer.cohort);

  const res = await fetch(`${resolveApiBase(cfg)}/v1/checkout/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as { id?: string; url?: string; error?: { message?: string } };
  if (!res.ok || !data.id || !data.url) {
    throw new Error(data.error?.message || `Stripe returned HTTP ${res.status}`);
  }
  return { id: data.id, url: data.url };
}

export async function retrieveCheckoutSession(
  cfg: PortalStripeConfig | undefined,
  sessionId: string,
): Promise<VerifiedCheckoutSession> {
  const secretKey = resolveStripeSecretKey(cfg);
  if (!secretKey) throw new Error('Stripe checkout is not configured on this server');
  if (!sessionId || !/^[A-Za-z0-9_-]{8,200}$/.test(sessionId)) {
    throw new Error('Invalid Stripe checkout session id');
  }
  const res = await fetch(`${resolveApiBase(cfg)}/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${secretKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    mode?: string;
    payment_status?: string;
    currency?: string;
    amount_total?: number;
    customer?: string;
    subscription?: string;
    customer_email?: string;
    customer_details?: { email?: string };
    metadata?: { openfm_product?: string; openfm_email?: string; openfm_cohort?: string };
    error?: { message?: string };
  };
  if (!res.ok || !data.id) {
    throw new Error(data.error?.message || `Stripe session lookup returned HTTP ${res.status}`);
  }
  return validateStripeSessionObject(data);
}

export function validateStripeSessionObject(data: {
  id?: string;
  mode?: string;
  payment_status?: string;
  currency?: string;
  amount_total?: number;
  customer?: string;
  subscription?: string;
  customer_email?: string;
  customer_details?: { email?: string };
  metadata?: { openfm_product?: string; openfm_email?: string; openfm_cohort?: string };
}): VerifiedCheckoutSession {
  const cohortRaw = data.metadata?.openfm_cohort;
  const cohort = cohortRaw === 'lifetime' || cohortRaw === 'annual' || cohortRaw === 'monthly' ? cohortRaw : undefined;
  const expectedMode = cohort === 'lifetime' ? 'payment' : cohort ? 'subscription' : undefined;
  const paid = data.payment_status === 'paid';
  const validOpenFmPurchase =
    paid &&
    data.metadata?.openfm_product === 'hosted_adk' &&
    Boolean(cohort) &&
    data.mode === expectedMode &&
    String(data.currency ?? '').toLowerCase() === 'usd' &&
    data.amount_total === 10000;
  const email = (data.metadata?.openfm_email || data.customer_details?.email || data.customer_email || '').trim().toLowerCase() || undefined;
  return {
    id: String(data.id ?? ''),
    paid,
    validOpenFmPurchase,
    email,
    customerId: typeof data.customer === 'string' ? data.customer : undefined,
    subscriptionId: typeof data.subscription === 'string' ? data.subscription : undefined,
    cohort,
  };
}

export interface StripeInvoiceSummary {
  id: string;
  number?: string;
  description: string;
  amountCents: number;
  currency: string;
  status: string;
  createdAt: string;
  hostedUrl?: string;
  pdfUrl?: string;
  source: 'stripe' | 'checkout';
}

export async function listCustomerInvoices(
  cfg: PortalStripeConfig | undefined,
  customerId: string,
): Promise<StripeInvoiceSummary[]> {
  const secretKey = resolveStripeSecretKey(cfg);
  if (!secretKey || !customerId) return [];
  const res = await fetch(
    `${resolveApiBase(cfg)}/v1/invoices?customer=${encodeURIComponent(customerId)}&limit=20`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(10_000),
    },
  );
  const data = (await res.json().catch(() => ({}))) as {
    data?: Array<{
      id?: string;
      number?: string | null;
      status?: string | null;
      currency?: string | null;
      amount_paid?: number;
      amount_due?: number;
      created?: number;
      hosted_invoice_url?: string | null;
      invoice_pdf?: string | null;
      lines?: { data?: Array<{ description?: string | null }> };
    }>;
  };
  if (!res.ok || !Array.isArray(data.data)) return [];
  return data.data
    .filter((inv) => typeof inv.id === 'string')
    .map((inv) => ({
      id: inv.id!,
      ...(inv.number ? { number: inv.number } : {}),
      description: inv.lines?.data?.[0]?.description || 'openFM Hosted ADK',
      amountCents: typeof inv.amount_paid === 'number' && inv.amount_paid > 0 ? inv.amount_paid : Number(inv.amount_due ?? 0),
      currency: String(inv.currency ?? 'usd').toUpperCase(),
      status: String(inv.status ?? 'unknown'),
      createdAt: inv.created ? new Date(inv.created * 1000).toISOString() : new Date().toISOString(),
      ...(inv.hosted_invoice_url ? { hostedUrl: inv.hosted_invoice_url } : {}),
      ...(inv.invoice_pdf ? { pdfUrl: inv.invoice_pdf } : {}),
      source: 'stripe' as const,
    }));
}

export async function createBillingPortalSession(
  cfg: PortalStripeConfig | undefined,
  params: { customerId: string; returnUrl: string },
): Promise<{ url: string }> {
  const secretKey = resolveStripeSecretKey(cfg);
  if (!secretKey) {
    throw new Error('Stripe billing portal is not configured on this server');
  }
  const form = new URLSearchParams();
  form.set('customer', params.customerId);
  form.set('return_url', params.returnUrl);
  const res = await fetch(`${resolveApiBase(cfg)}/v1/billing_portal/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as { url?: string; error?: { message?: string } };
  if (!res.ok || !data.url) {
    throw new Error(data.error?.message || `Stripe billing portal returned HTTP ${res.status}`);
  }
  return { url: data.url };
}

export function verifyStripeWebhookSignature(rawBody: Buffer, sigHeader: string | undefined, webhookSecret: string): boolean {
  if (!sigHeader || !webhookSecret) return false;
  let timestamp = '';
  const v1Sigs: string[] = [];
  for (const part of sigHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') timestamp = v;
    else if (k === 'v1') v1Sigs.push(v);
  }
  if (!timestamp || v1Sigs.length === 0) return false;
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > 300) return false;
  const expected = createHmac('sha256', webhookSecret).update(`${timestamp}.${rawBody.toString('utf8')}`, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  return v1Sigs.some((sig) => {
    try {
      const b = Buffer.from(sig, 'hex');
      return b.length === expectedBuf.length && timingSafeEqual(b, expectedBuf);
    } catch {
      return false;
    }
  });
}
