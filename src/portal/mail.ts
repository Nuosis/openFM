// Pluggable magic-link mailer for openFM Developer Portal.
// Supports Clarity backend send_system_mail, a generic HTTP webhook, or a local JSONL sink file for evals/dev.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface PortalMailConfig {
  clarityBackendUrl?: string;
  clarityBackendToken?: string;
  clarityBackendTokenFile?: string;
  mailjet?: {
    apiKeyFile: string;
    secretKeyFile: string;
    fromEmail: string;
    fromName?: string;
  };
  webhookUrl?: string;
  sinkFile?: string;
}

export interface SendMagicLinkInput {
  email: string;
  verifyUrl: string;
  token: string;
}

export async function sendMagicLinkEmail(cfg: PortalMailConfig | undefined, input: SendMagicLinkInput): Promise<{ ok: boolean; via: string; error?: string }> {
  const subject = 'Your openFM sign-in link';
  const text = `Sign in to openFM:\n\n${input.verifyUrl}\n\nThis link expires in 15 minutes and can only be used once.`;

  if (cfg?.sinkFile) {
    mkdirSync(dirname(cfg.sinkFile), { recursive: true });
    appendFileSync(
      cfg.sinkFile,
      JSON.stringify({ email: input.email, subject, verifyUrl: input.verifyUrl, token: input.token, sentAt: new Date().toISOString() }) + '\n',
      { mode: 0o600 },
    );
    return { ok: true, via: 'sink' };
  }

  if (cfg?.mailjet) {
    try {
      const apiKey = existsSync(cfg.mailjet.apiKeyFile) ? readFileSync(cfg.mailjet.apiKeyFile, 'utf8').trim() : '';
      const secretKey = existsSync(cfg.mailjet.secretKeyFile) ? readFileSync(cfg.mailjet.secretKeyFile, 'utf8').trim() : '';
      if (!apiKey || !secretKey) return { ok: false, via: 'mailjet', error: 'Mailjet key files missing or empty' };
      const basic = Buffer.from(`${apiKey}:${secretKey}`, 'utf8').toString('base64');
      const res = await fetch('https://api.mailjet.com/v3.1/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Basic ${basic}` },
        body: JSON.stringify({
          Messages: [{
            From: { Email: cfg.mailjet.fromEmail, Name: cfg.mailjet.fromName ?? 'openFM' },
            To: [{ Email: input.email }],
            Subject: subject,
            TextPart: text,
          }],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, via: 'mailjet', error: `Mailjet returned HTTP ${res.status}` };
      return { ok: true, via: 'mailjet' };
    } catch (e) {
      return { ok: false, via: 'mailjet', error: e instanceof Error ? e.message : 'Mailjet send failed' };
    }
  }

  const clarityUrl = cfg?.clarityBackendUrl ?? process.env.OPENFM_CLARITY_MAIL_URL;
  let clarityToken = cfg?.clarityBackendToken ?? process.env.OPENFM_CLARITY_MAIL_TOKEN;
  if (!clarityToken && cfg?.clarityBackendTokenFile && existsSync(cfg.clarityBackendTokenFile)) {
    clarityToken = readFileSync(cfg.clarityBackendTokenFile, 'utf8').trim() || undefined;
  }
  if (clarityUrl) {
    try {
      const res = await fetch(clarityUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(clarityToken ? { 'X-API-Key': clarityToken } : {}),
        },
        body: JSON.stringify({ to: [{ email: input.email }], subject, text, from_name: 'openFM' }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, via: 'clarity-backend', error: `Mail service returned HTTP ${res.status}` };
      return { ok: true, via: 'clarity-backend' };
    } catch (e) {
      return { ok: false, via: 'clarity-backend', error: e instanceof Error ? e.message : 'Mail send failed' };
    }
  }

  const webhookUrl = cfg?.webhookUrl ?? process.env.OPENFM_MAIL_WEBHOOK_URL;
  if (webhookUrl) {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: input.email, subject, text, verifyUrl: input.verifyUrl }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return { ok: false, via: 'webhook', error: `Mail webhook returned HTTP ${res.status}` };
      return { ok: true, via: 'webhook' };
    } catch (e) {
      return { ok: false, via: 'webhook', error: e instanceof Error ? e.message : 'Mail webhook failed' };
    }
  }

  return { ok: false, via: 'unconfigured', error: 'Magic-link email delivery is not configured on this server' };
}
