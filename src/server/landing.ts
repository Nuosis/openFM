// Unauthenticated public status & landing routes:
//   - GET /health                         -> JSON liveness/version/uptime (no DB/tenant/path metadata)
//   - GET /                               -> Dark-mode branded landing & status page (no DB/tenant/path metadata)
//   - GET /assets/openfm-logo-dark.svg    -> Official dark vectorized logo
//   - GET /assets/openfm-mark.svg         -> Official logo mark / favicon
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logs } from './logs.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const SERVER_VERSION = readVersion();

const BRAND_ASSETS = new Map<string, Buffer>();
for (const name of ['openfm-logo-dark.svg', 'openfm-mark.svg']) {
  const full = join(ROOT, 'assets', 'branding', name);
  if (existsSync(full)) {
    BRAND_ASSETS.set(`/assets/${name}`, readFileSync(full));
  }
}

const LANDING_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;',
  );
}

function formatUptime(uptimeSeconds: number): string {
  const total = Math.max(0, Math.floor(uptimeSeconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function renderLandingHtml(version: string, uptimeSeconds: number): string {
  const ver = escapeHtml(version);
  const up = escapeHtml(formatUptime(uptimeSeconds));
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>openFM | Your AI agent for FileMaker</title>
  <meta name="description" content="Connect your AI agent to FileMaker 18+ to trace scripts, fix calculations and build new workflows. Self-host for free or use hosted MCP Dev Access.">
  <link rel="icon" type="image/svg+xml" href="/assets/openfm-mark.svg">
  <style>
    :root {
      color-scheme: dark;
      --surface: #0c0d10;
      --border: #262933;
      --muted: #abb4c4;
      --blue: #88baff;
    }
    * { box-sizing: border-box; }
    body {
      margin: auto;
      padding: 0 clamp(16px, 5vw, 64px);
      max-width: 1240px;
      background: #000;
      color: #f3f5f8;
      font: 1rem/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    header, nav, footer, .actions, .price {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 16px 24px;
    }
    header, .price { justify-content: space-between; }
    header, footer { padding: 24px 0; font-size: .94rem; }
    header a, .actions a, .online { text-decoration: none; }
    a { color: var(--blue); text-underline-offset: 4px; }
    a:hover { color: white; text-decoration: underline; }
    a:focus-visible { outline: 3px solid var(--blue); outline-offset: 4px; }
    .button {
      display: inline-block;
      border-radius: 8px;
      background: #2563eb;
      color: white;
      font-weight: 600;
      padding: 12px 24px;
    }
    .button:hover { background: #1d4ed8; text-decoration: none; }
    section, footer { border-top: 1px solid var(--border); }
    section { padding: clamp(40px, 6vw, 64px) 0; }
    .hero, .grid, .comparison { display: grid; gap: 32px 48px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .hero { grid-template-columns: 1.25fr 1fr; align-items: center; }
    h1, h2, h3, p, blockquote, dl, dd { margin: 0; }
    h1, h2, h3, strong { font-weight: 600; line-height: 1.12; text-wrap: balance; }
    h1 { font-size: clamp(2.5rem, 6vw, 4.75rem); letter-spacing: -.055em; }
    h1 span { color: var(--blue); }
    h2 { font-size: clamp(1.8rem, 4vw, 2.5rem); letter-spacing: -.04em; margin-bottom: 32px; }
    h3 { font-size: 1.25rem; letter-spacing: -.02em; }
    p, footer, dt { color: var(--muted); }
    p { margin-top: 12px; max-width: 58ch; }
    .hero p { margin: 24px 0 32px; font-size: 1.15rem; max-width: 44ch; }
    .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: clamp(20px, 3vw, 32px); }
    blockquote { font-size: 1.25rem; line-height: 1.4; border-left: 3px solid #3b82f6; padding-left: 16px; }
    dl { margin-top: 24px; font-size: .94rem; }
    dl div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; padding: 12px 0; border-top: 1px solid var(--border); }
    dd { font-weight: 500; }
    dl div:last-child { padding-bottom: 0; }
    dl div:last-child dd { color: #74e5ba; }
    .comparison { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .price strong { font-size: 1.5rem; color: var(--blue); }
    .hero .offer { display: inline-block; margin-top: 24px; }
    #pricing > p:first-of-type { margin: 0 0 24px; max-width: none; }
    #pricing .actions { margin-top: 24px; }
    .founding { border-color: #36598b; }
    .founding strong { display: block; margin-top: 12px; font-size: 1.5rem; color: var(--blue); }
    .panel p { margin: 20px 0; }
    .license { max-width: none; margin-top: 24px; font-size: .94rem; }
    .online { border: 1px solid #215441; border-radius: 24px; padding: 4px 12px; color: #74e5ba; background: #081d17; }
    footer { font-variant-numeric: tabular-nums; }
    @media (max-width: 800px) {
      .hero, .comparison, .grid { grid-template-columns: 1fr; }
      nav { gap: 16px; }
    }
  </style>
</head>
<body>
  <header>
    <img src="/assets/openfm-logo-dark.svg" alt="openFM" width="160" height="40">
    <nav aria-label="Main">
      <a href="#pricing">Pricing</a>
      <a href="https://github.com/Nuosis/openFM">GitHub</a>
      <a href="/portal/">Sign in</a>
    </nav>
  </header>
  <main>
    <section class="hero">
      <div>
        <h1>Become a <span>FileMaker process wizard.</span></h1>
        <p>You know how your business runs. Tell your AI agent what should work differently. With openFM, it can read your data and build the change right in FileMaker.</p>
        <div class="actions">
          <a class="button" href="/portal/">Get started</a>
          <a href="/app/">Open openFM Client</a>
        </div>
        <a class="offer" href="#pricing">First 1,000 paid signups: $100 USD once for the life of the product</a>
      </div>
      <div class="panel">
        <blockquote>“I keep a sticky note for every quote I need to chase. Can we put that on the quote itself?”</blockquote>
        <dl aria-label="Example FileMaker changes">
          <div><dt>New field</dt><dd>Follow-up date</dd></div>
          <div><dt>Button on quote layout</dt><dd>Follow up in 7 days</dd></div>
          <div><dt>Script</dt><dd>Set date to today + 7</dd></div>
          <div><dt>Calculated reminder</dt><dd>Follow up today</dd></div>
        </dl>
      </div>
    </section>
    <section>
      <h2>What needs fixing in FileMaker?</h2>
      <div class="grid">
        <article>
          <h3>Build your process wish list</h3>
          <p>Still tracking callbacks in a spreadsheet? Ask your agent to add a table for calls, fields for notes and a button on the customer layout.</p>
        </article>
        <article>
          <h3>Troubleshoot and repair</h3>
          <p>When an invoice total looks wrong, trace the live record back to the calculation. Test the fix on a copy against an invoice you know is right.</p>
        </article>
        <article>
          <h3>Untangle legacy spaghetti</h3>
          <p>Three buttons mark a job complete. Compare their scripts, keep the rules your team still needs and give everyone one clear way to close a job.</p>
        </article>
        <article>
          <h3>Understand an inherited file</h3>
          <p>Inherited a file or forgotten how you built it five years ago? Export a Database Design Report (DDR) and ask which fields, scripts and calculations decide who gets a discount.</p>
        </article>
      </div>
    </section>
    <section>
      <h2>openFM or FileMaker ADK?</h2>
      <div class="comparison">
        <article>
          <h3>Keep your version</h3>
          <p>openFM works with FileMaker 18 and later. Claris offers its <a href="https://www.claris.com/filemaker/agentic-development/">Agentic Development Kit</a> in a FileMaker Pro preview. After the preview, Claris requires the latest version of FileMaker 2026.</p>
        </article>
        <article>
          <h3>Skip the desktop install</h3>
          <p>Instead of installing the ADK preview, sign in, generate a key and download the Skill and setup guide. Hosted openFM connects your agent to your existing FileMaker Server.</p>
        </article>
        <article>
          <h3>Change the tools, too</h3>
          <p>Read the openFM source, adapt it or self-host it. Send a fix on <a href="https://github.com/Nuosis/openFM">GitHub</a> or ask your agent to submit a bug report or pull request.</p>
        </article>
      </div>
    </section>
    <section id="pricing">
      <h2>Founding launch pricing</h2>
      <p>Hosted MCP Dev Access connects your agent to your FileMaker Server. Your place in the paid signup order sets your price.</p>
      <div class="grid">
        <article class="panel founding">
          <h3>Founding Lifetime</h3>
          <strong>$100 USD one-time</strong>
          <p>The first 1,000 paid signups get access for the life of the product.</p>
        </article>
        <article class="panel founding">
          <h3>Founding Annual</h3>
          <strong>$100 USD / year</strong>
          <p>For the next 1,000 paid signups (#1,001–#2,000). Keep this rate for as long as you stay current.</p>
        </article>
        <article class="panel">
          <div class="price"><h3>Standard</h3><strong>$100 USD / seat / month</strong></div>
          <p>Standard pricing starts after the first 2,000 paid signups.</p>
        </article>
        <article class="panel">
          <div class="price"><h3>Self-hosted CLI &amp; local server</h3><strong>Free ($0)</strong></div>
          <p>Run openFM locally for internal and paid customer work under FSL-1.1-MIT.</p>
        </article>
      </div>
      <div class="actions">
        <a class="button" href="/portal/">Get Dev Access</a>
        <a href="/portal/">Get the free kit</a>
      </div>
      <p class="license">Design changes require Full Access. Back up your file before making changes.</p>
      <p class="license"><a href="https://github.com/Nuosis/openFM/blob/main/LICENSE">FSL-1.1-MIT</a> lets you use and modify openFM for free in your business and for paid client work. You can’t resell it as a competing product or service. Each version becomes open source under MIT after two years.</p>
    </section>
  </main>
  <footer aria-label="Server status">
    <a class="online" href="/health"><span role="status" aria-live="polite">Online</span></a>
    <span>Version v${ver}</span>
    <span>Uptime ${up}</span>
  </footer>
</body>
</html>
`;
}

export function isBrandAssetPath(path: string): boolean {
  return BRAND_ASSETS.has(path);
}

export async function serveHealth(
  req: IncomingMessage,
  res: ServerResponse,
  logs: Logs,
  startedAtMs: number,
): Promise<void> {
  const requestId = randomUUID();
  const started = performance.now();
  let status = 200;
  let bytes = 0;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    status = 405;
    res.writeHead(405, {
      Allow: 'GET, HEAD',
      'Content-Length': '0',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Request-Id': requestId,
    }).end();
  } else {
    const uptimeS = Math.round(((Date.now() - startedAtMs) / 1000) * 10) / 10;
    const body = Buffer.from(
      JSON.stringify({ status: 'ok', service: 'openfm', version: SERVER_VERSION, uptime_s: uptimeS }),
      'utf8',
    );
    bytes = req.method === 'HEAD' ? 0 : body.length;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Request-Id': requestId,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  logs.access({
    requestId,
    method: String(req.method).slice(0, 10),
    route: '/health',
    options: [],
    status,
    ms: Math.round(performance.now() - started),
    bytes,
    remote: req.socket.remoteAddress,
  });
}

export async function serveLanding(
  req: IncomingMessage,
  res: ServerResponse,
  logs: Logs,
  startedAtMs: number,
): Promise<void> {
  const requestId = randomUUID();
  const started = performance.now();
  let status = 200;
  let bytes = 0;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    status = 405;
    res.writeHead(405, {
      Allow: 'GET, HEAD',
      'Content-Length': '0',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Request-Id': requestId,
    }).end();
  } else {
    const uptimeS = (Date.now() - startedAtMs) / 1000;
    const body = Buffer.from(renderLandingHtml(SERVER_VERSION, uptimeS), 'utf8');
    bytes = req.method === 'HEAD' ? 0 : body.length;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(body.length),
      'Content-Security-Policy': LANDING_CSP,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Strict-Transport-Security': 'max-age=31536000',
      'X-Request-Id': requestId,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  logs.access({
    requestId,
    method: String(req.method).slice(0, 10),
    route: '/',
    options: [],
    status,
    ms: Math.round(performance.now() - started),
    bytes,
    remote: req.socket.remoteAddress,
  });
}

export async function serveBrandAsset(
  req: IncomingMessage,
  res: ServerResponse,
  logs: Logs,
): Promise<void> {
  const requestId = randomUUID();
  const started = performance.now();
  const path = (req.url ?? '/').split('?')[0];
  let status = 200;
  let bytes = 0;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    status = 405;
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': '0', 'X-Request-Id': requestId }).end();
  } else {
    const asset = BRAND_ASSETS.get(path);
    if (!asset) {
      status = 404;
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': '9', 'X-Request-Id': requestId }).end(req.method === 'HEAD' ? undefined : 'Not found');
    } else {
      bytes = req.method === 'HEAD' ? 0 : asset.length;
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Length': String(asset.length),
        'Content-Security-Policy': ASSET_CSP,
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Strict-Transport-Security': 'max-age=31536000',
        'X-Request-Id': requestId,
      });
      res.end(req.method === 'HEAD' ? undefined : asset);
    }
  }
  logs.access({
    requestId,
    method: String(req.method).slice(0, 10),
    route: '/assets/{brand}',
    options: [],
    status,
    ms: Math.round(performance.now() - started),
    bytes,
    remote: req.socket.remoteAddress,
  });
}
