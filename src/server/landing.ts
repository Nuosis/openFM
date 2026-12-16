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
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>openFM — Build in FileMaker with your AI agent</title>
  <meta name="description" content="Give Claude, Codex or Cursor a way to read live FileMaker data, explain old scripts and build new workflows in a native .fmp12 copy. Self-host for free.">
  <link rel="icon" href="/assets/openfm-mark.svg">
  <style>
    :root {
      --ink: #080d13;
      --paper: #f4f6f9;
      --soft: #afbdce;
      --line: #283443;
      --mint: #80f5d1;
      --mono: ui-monospace, 'SFMono-Regular', Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--ink); color: var(--paper); font: 17px/1.55 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
    main { overflow: clip; }
    header, section, footer { width: min(1160px, 90%); margin: auto; }
    header, footer, nav, .brand, .actions, .bar, .row, .price { display: flex; align-items: center; gap: 24px; }
    header, footer, .bar, .row { justify-content: space-between; }
    header { padding: 21px 0; position: relative; z-index: 1; }
    header, footer, .actions { font-size: 15px; }
    .brand { gap: 9px; font-size: 24px; font-weight: 650; letter-spacing: -.055em; color: var(--paper); }
    a { color: inherit; text-underline-offset: 4px; }
    nav a, .brand, .button, footer a { text-decoration: none; }
    a:hover { color: var(--mint); }
    :focus-visible, input:focus-visible + label { outline: 3px solid #b4a6ff; outline-offset: 4px; }
    .button { display: inline-flex; justify-content: center; align-items: center; gap: 18px; border: 1px solid #455362; border-radius: 9px; padding: 13px 21px; color: white; font-size: 16px; font-weight: 600; text-decoration: none; }
    .button:hover { border-color: var(--mint); }
    header .button { padding: 8px 16px; font-size: 14px; }
    .primary { color: var(--ink); background: var(--mint); border-color: transparent; }
    .primary:hover { color: var(--ink); background: #baffeb; }
    p, h1, h2, h3 { margin: 0; }
    h1, h2, h3 { line-height: 1.06; letter-spacing: -.055em; font-weight: 600; text-wrap: balance; }
    h1 { font-size: clamp(50px, 5.5vw, 73px); margin: 24px 0; }
    em { font-family: Georgia, 'Times New Roman', serif; font-weight: 400; color: var(--mint); letter-spacing: -.045em; }
    h2 { font-size: clamp(37px, 4vw, 56px); margin: 19px 0 30px; }
    h3 { font-size: 26px; letter-spacing: -.035em; }
    p, footer, nav { color: var(--soft); }
    .tag { font: 600 12px/1.5 var(--mono); text-transform: uppercase; letter-spacing: .12em; color: var(--mint); }
    .hero, .inside, .plans { display: grid; grid-template-columns: 1fr 1fr; gap: 6%; }
    .hero { align-items: center; padding: clamp(78px, 9vw, 132px) 0; }
    .intro { position: relative; z-index: 1; }
    .intro p { max-width: 465px; font-size: clamp(18px, 1.5vw, 21px); }
    .actions { margin-top: 32px; flex-wrap: wrap; gap: 16px 24px; }
    .studio { position: relative; isolation: isolate; min-width: 0; }
    .wave { position: absolute; width: 174%; height: 165%; top: -32%; left: -29%; z-index: -1; background: radial-gradient(ellipse, #385fc45e, #15648529 46%, transparent 70%); }
    .demo { background: linear-gradient(125deg, #1b293a, #0d1622 60%); border: 1px solid #455b73; box-shadow: inset 0 1px #ffffff18, 0 26px 70px #0008; border-radius: 20px; padding: clamp(16px, 2vw, 28px); }
    .bar { gap: 6px; margin-bottom: 22px; }
    .bar .tag { color: var(--soft); font-size: 11px; }
    .switch { display: flex; padding: 4px; background: #070c13; border-radius: 9px; }
    input { position: absolute; opacity: 0; width: 1px; height: 1px; }
    label { cursor: pointer; padding: 6px 13px; font-size: 14px; color: var(--soft); border-radius: 6px; }
    label:hover { color: white; }
    input:checked + label { background: #25384a; color: var(--mint); }
    .scene { display: none; }
    .demo:has(#build:checked) .build, .demo:has(#fix:checked) .fix, .demo:has(#trace:checked) .trace { display: block; }
    .question { font-size: clamp(19px, 1.6vw, 23px); line-height: 1.35; letter-spacing: -.02em; min-height: 2.7em; color: white; }
    .result { margin: 22px 0 18px; padding: 0 18px; background: #080f19; border-radius: 11px; border: 1px solid #2a3c50; }
    .row { gap: 8px; min-height: 49px; font-size: 15px; }
    .row + .row { border-top: 1px solid #1e2b39; }
    .row:first-child { min-height: 58px; }
    .row span, .caption { font: 13px/1.5 var(--mono); color: #adbed4; }
    .row strong { color: var(--ink); background: var(--mint); padding: 6px 12px; font-size: 13px; border-radius: 6px; }
    .row .change, .caption::before { color: var(--mint); }
    .caption::before { content: '↳ '; }
    .inside, .start, footer { border-top: 1px solid var(--line); padding: 88px 0; }
    .inside p, .plan p { max-width: 47ch; }
    .inside a { display: inline-block; margin-top: 22px; color: var(--mint); }
    .detail { padding-left: 46px; position: relative; }
    .detail .tag { position: absolute; left: 0; top: 5px; }
    .detail p { margin-top: 11px; }
    .detail + .detail { margin-top: 36px; }
    .plans { gap: 20px; }
    .plan { border-radius: 16px; padding: clamp(24px, 3vw, 42px); border: 1px solid var(--line); background: #101821; display: flex; flex-direction: column; align-items: start; }
    .hosted { background: linear-gradient(115deg, #102724, #0e1924); border-color: #27534c; }
    .price { gap: 14px; margin: 24px 0 16px; color: var(--soft); font-size: 15px; }
    .price b { font-size: 42px; line-height: 1; color: white; letter-spacing: -.05em; }
    .plan p { flex: 1; margin-bottom: 26px; }
    .terms { margin-top: 24px; font-size: 14px; }
    footer { flex-wrap: wrap; padding: 30px 0; font: 13px/1.6 var(--mono); }
    footer nav { flex-wrap: wrap; gap: 12px 20px; }
    .status::before { content: '● '; color: var(--mint); }
    @media (max-width: 900px) {
      .hero, .inside { grid-template-columns: 1fr; gap: 54px; }
      section { max-width: 620px; }
      .hero, .inside, .start { padding: 60px 0; }
      h1 { font-size: clamp(35px, 11vw, 72px); }
      .intro p { max-width: 520px; }
      .plans { grid-template-columns: 1fr; }
      .wave { height: 135%; top: -16%; }
    }
    @media (max-width: 620px) {
      header nav a:not(.button) { display: none; }
      .bar .tag { font-size: 10px; letter-spacing: .06em; }
      label { padding: 6px 9px; }
      .result { padding: 0 11px; }
      .row { font-size: 14px; }
      .row span, .caption { font-size: 12px; }
      .detail { padding-left: 34px; }
      .actions { gap: 14px; }
      .actions .button { padding: 12px 15px; }
    }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="/"><img src="/assets/openfm-mark.svg" alt="" width="38" height="38">openFM</a>
    <nav aria-label="Main">
      <a href="#inside">How it works</a><a href="#start">Pricing</a>
      <a href="https://github.com/Nuosis/openFM">GitHub ↗</a><a class="button" href="/portal/">Portal →</a>
    </nav>
  </header>
  <main>
    <section class="hero">
      <div class="intro">
        <div class="tag">AI tools for FileMaker 18+</div>
        <h1>Build the button<br><em>you wish you had.</em></h1>
        <p>Tell Claude, Codex or Cursor what you want FileMaker to do. openFM lets your agent read live records, trace the logic and build the change in a copy of your file.</p>
        <div class="actions"><a class="button primary" href="/portal/">Start free <span aria-hidden="true">→</span></a><a href="#inside">How it works ↓</a></div>
      </div>
      <div class="studio">
        <svg class="wave" aria-hidden="true" viewBox="0 0 900 600" preserveAspectRatio="none">
          <defs>
            <linearGradient id="tide"><stop stop-color="#49e5d9" stop-opacity="0"/><stop offset=".23" stop-color="#49e5d9"/><stop offset=".65" stop-color="#7294ff"/><stop offset="1" stop-color="#a587ff" stop-opacity="0"/></linearGradient>
          </defs>
          <g fill="none" stroke="url(#tide)" stroke-width=".85" opacity=".72">
            ${Array.from({ length: 48 }, (_, index) => {
              return `<path d="M0 ${360 + index * 3} C250 ${370 - index * 9} 220 ${-160 + index * 12} 450 300 S710 ${590 - index * 12} 900 ${120 + index * 6}"/>`;
            }).join('')}
          </g>
        </svg>
        <div class="demo">
          <div class="bar">
            <div class="tag">Example</div>
            <div class="switch" role="radiogroup" aria-label="Choose a FileMaker example">
              <input type="radio" name="example" id="build" checked><label for="build">Build</label>
              <input type="radio" name="example" id="fix"><label for="fix">Fix</label>
              <input type="radio" name="example" id="trace"><label for="trace">Explain</label>
            </div>
          </div>
          <div aria-live="polite">
            <div class="scene build">
              <p class="question">“Give me a button that finds open quotes we sent at least a week ago.”</p>
              <div class="result">
                <div class="row"><b>Quotes</b><strong>Who needs a call?</strong></div>
                <div class="row">Maple Street Café<span>14 days ago</span></div>
                <div class="row">North Pier Bikes<span>10 days ago</span></div>
                <div class="row">Birch &amp; Co.<span>7 days ago</span></div>
              </div>
              <div class="caption">New find script + button on Quotes</div>
            </div>
            <div class="scene fix">
              <p class="question">“Why do quotes disappear from my call list when I edit a phone number?”</p>
              <div class="result">
                <div class="row"><b>Days waiting</b><span>Calculation</span></div>
                <div class="row">Today minus…<span>Get ( CurrentDate ) −</span></div>
                <div class="row">Before<span>LastModifiedDate</span></div>
                <div class="row">After<span class="change">SentDate</span></div>
              </div>
              <div class="caption">Count from the send date, not the last edit</div>
            </div>
            <div class="scene trace">
              <p class="question">“I inherited this file. What happens when I click Send Quote?”</p>
              <div class="result">
                <div class="row"><b>Send Quote</b><span>Script steps</span></div>
                <div class="row">Save a PDF<span>Save Records as PDF</span></div>
                <div class="row">Email the quote<span>Send Mail</span></div>
                <div class="row">Stamp the date<span>Set Field</span></div>
              </div>
              <div class="caption">Read the steps without sending an email</div>
            </div>
          </div>
        </div>
      </div>
    </section>
    <section class="inside" id="inside">
      <div>
        <div class="tag">Under the hood</div>
        <h2>Live answers.<br>Changes on a copy.</h2>
        <p>openFM connects your agent to FileMaker through MCP. You decide what it can see and when a change is ready for your team.</p>
        <a href="/app/">Open the web client ↗</a>
      </div>
      <div>
        <div class="detail">
          <span class="tag">01</span><h3>Start with a question.</h3>
          <p>Ask which quotes are still open. openFM reads FileMaker Server over port 5003 with your account’s permissions. No spreadsheet export.</p>
        </div>
        <div class="detail">
          <span class="tag">02</span><h3>Find the rule behind the result.</h3>
          <p>Give your agent a development copy or a Database Design Report (DDR). It can follow fields, calculations and scripts to explain why a quote went missing.</p>
        </div>
        <div class="detail">
          <span class="tag">03</span><h3>Try the button yourself.</h3>
          <p>The native engine writes tables, fields, calculations, scripts and layout objects directly into your separate .fmp12 copy. Review it in the browser or reopen the copy in FileMaker Pro.</p>
        </div>
      </div>
    </section>
    <section class="start" id="start">
      <div class="tag">Get started</div>
      <h2>Where should openFM run?</h2>
      <div class="plans">
        <div class="plan">
          <h3>On your machine</h3>
          <div class="price"><b>Free</b> Self-hosted</div>
          <p>Get the local setup prompt from the portal. Paste it into your coding agent to install the CLI and start your own openFM server.</p>
          <a class="button" href="/portal/">Get the setup prompt →</a>
        </div>
        <div class="plan hosted">
          <h3>Hosted MCP</h3>
          <div class="price"><b>$100</b> USD once · Lifetime access</div>
          <p>Connect your agent, even Claude on your phone, without running a local server. Founding access is limited to the first 1,000 paid signups.</p>
          <a class="button primary" href="/portal/">Explore Founding access →</a>
        </div>
      </div>
      <p class="terms">Free to self-host, modify and use for paid client work. You can’t sell a competing product or service built on openFM. <a href="https://github.com/Nuosis/openFM">Source &amp; license · FSL-1.1-MIT ↗</a></p>
    </section>
  </main>
  <footer>
    <nav aria-label="Resources"><a href="/portal/">Portal</a><a href="/app/">Web client</a><a href="https://github.com/Nuosis/openFM">GitHub</a><a href="/health" class="status">Health</a></nav>
    <span>openFM v${escapeHtml(version)} · Up ${escapeHtml(formatUptime(uptimeSeconds))}</span>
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
