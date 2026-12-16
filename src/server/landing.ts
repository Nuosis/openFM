// Unauthenticated public status & landing routes:
//   - GET /health                         -> JSON liveness/version/uptime (no DB/tenant/path metadata)
//   - GET /                               -> MCP developer landing page (no DB/tenant/path metadata)
//   - GET /assets/openfm-logo-dark.svg    -> Official dark vectorized logo
//   - GET /assets/openfm-mark.svg         -> Official logo mark / favicon
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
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

const COPY_SCRIPT = `const button = document.getElementById('copy');
const promptText = document.getElementById('prompt');
const feedback = document.getElementById('feedback');
button.hidden = false;
button.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(promptText.value);
    feedback.textContent = 'Copied. Paste it into your coding agent on your computer.';
  } catch {
    document.getElementById('preview').open = true;
    promptText.focus();
    promptText.select();
    feedback.textContent = 'Copy the selected prompt manually, then paste it into your coding agent.';
  }
});`;

const LANDING_CSP =
  `default-src 'none'; script-src 'sha256-${createHash('sha256').update(COPY_SCRIPT).digest('base64')}'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

const ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function currentOffer() {
  const sales = Number(process.env.OPENFM_CONFIRMED_SALES ?? 0);
  if (!Number.isSafeInteger(sales) || sales < 0) return null;
  if (sales < 1000) return {
    label: 'Limited launch offer', period: 'USD · Pay once',
    terms: 'Access for the life of openFM. No renewals.',
  };
  if (sales < 2000) return {
    label: 'Annual access', period: 'USD per year',
    terms: 'Keep this rate for as long as your subscription stays current.',
  };
  return {
    label: 'Monthly access', period: 'USD per seat per month',
    terms: 'Billed monthly for each developer.',
  };
}

function renderLandingHtml(): string {
  const offer = currentOffer();
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>openFM MCP — Connect your AI agent to FileMaker</title>
  <meta name="description" content="Connect Claude, Codex or Cursor to FileMaker through openFM MCP. Trace scripts, diagnose calculation errors, clean up old logic and build changes in a development copy.">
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
    header, section { width: min(1160px, 90%); margin: auto; }
    header, nav, .brand, .actions, .bar, .row, .price { display: flex; align-items: center; gap: 24px; }
    header, .bar, .row { justify-content: space-between; }
    header { padding: 21px 0; position: relative; z-index: 1; }
    header, .actions { font-size: 15px; }
    .brand { gap: 9px; font-size: 24px; font-weight: 650; letter-spacing: -.055em; color: var(--paper); }
    a { color: inherit; text-underline-offset: 4px; }
    nav a, .brand, .button { text-decoration: none; }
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
    p, nav { color: var(--soft); }
    .tag { font: 600 12px/1.5 var(--mono); text-transform: uppercase; letter-spacing: .12em; color: var(--mint); }
    .hero, .plans { display: grid; grid-template-columns: 1fr 1fr; gap: 6%; }
    .hero { align-items: center; padding: clamp(64px, 7vw, 104px) 0; }
    .intro { position: relative; z-index: 1; }
    .intro p { max-width: 465px; font-size: clamp(18px, 1.5vw, 21px); }
    .actions { margin-top: 32px; flex-wrap: wrap; gap: 16px 24px; }
    .studio { position: relative; isolation: isolate; min-width: 0; }
    .wave { position: absolute; width: 174%; height: 165%; top: -32%; left: -29%; z-index: -1; background: radial-gradient(ellipse, #385fc45e, #15648529 46%, transparent 70%); }
    .demo { background: linear-gradient(125deg, #1b293a, #0d1622 60%); border: 1px solid #455b73; box-shadow: inset 0 1px #ffffff18, 0 26px 70px #0008; border-radius: 20px; padding: clamp(16px, 2vw, 28px); }
    .bar { flex-wrap: wrap; gap: 12px; margin-bottom: 22px; }
    .bar .tag { color: var(--soft); font-size: 11px; }
    .switch { display: flex; padding: 4px; background: #070c13; border-radius: 9px; }
    input { position: absolute; opacity: 0; width: 1px; height: 1px; }
    label { cursor: pointer; padding: 6px 13px; font-size: 14px; color: var(--soft); border-radius: 6px; }
    label:hover { color: white; }
    input:checked + label { background: #25384a; color: var(--mint); }
    .scene { display: none; }
    .demo:has(#build:checked) .build, .demo:has(#fix:checked) .fix,
    .demo:has(#trace:checked) .trace, .demo:has(#clean:checked) .clean { display: block; }
    .question { font-size: clamp(19px, 1.6vw, 23px); line-height: 1.35; letter-spacing: -.02em; min-height: 2.7em; color: white; }
    .result { margin: 22px 0 18px; padding: 0 18px; background: #080f19; border-radius: 11px; border: 1px solid #2a3c50; }
    .row { gap: 8px; min-height: 49px; font-size: 15px; }
    .row + .row { border-top: 1px solid #1e2b39; }
    .row:first-child { min-height: 58px; }
    .row span, .caption { font: 13px/1.5 var(--mono); color: #adbed4; }
    .row strong { color: var(--ink); background: var(--mint); padding: 6px 12px; font-size: 13px; border-radius: 6px; }
    .row .change, .caption::before { color: var(--mint); }
    .caption::before { content: '↳ '; }
    .start, .inside { border-top: 1px solid var(--line); padding: 64px 0; }
    .start h2 { margin-bottom: 16px; }
    .start > p { max-width: 66ch; font-size: 19px; }
    .plans { gap: 22px; margin-top: 36px; align-items: start; }
    .plan { min-width: 0; border-radius: 18px; padding: clamp(22px, 3vw, 40px); border: 1px solid var(--line); background: #101821; }
    .plan .tag { color: var(--soft); }
    .hosted { background: radial-gradient(ellipse at top right, #16423f, transparent 65%), #0e1c24; border-color: #397067; }
    .hosted .tag { color: var(--mint); }
    .plan h3 { margin: 15px 0; font-size: clamp(26px, 2.4vw, 34px); }
    .price { gap: 14px; margin: 26px 0 10px; color: var(--soft); font-size: 16px; }
    .price b { font-size: 52px; line-height: 1; color: white; letter-spacing: -.05em; }
    .plan .terms { color: var(--paper); font-size: 16px; }
    .plan .button { margin-top: 26px; width: 100%; cursor: pointer; font-family: inherit; line-height: 1.5; text-align: center; }
    button.button { background: transparent; }
    button[hidden] { display: none; }
    .plan details, .plan small, #feedback:not(:empty) { display: block; margin-top: 16px; color: var(--soft); font-size: 14px; }
    #feedback:not(:empty) { color: var(--mint); }
    summary { cursor: pointer; }
    summary:hover { color: var(--mint); }
    textarea { width: 100%; margin-top: 14px; padding: 14px; border-radius: 8px; border: 1px solid #455362; background: var(--ink); color: var(--paper); font: inherit; font-size: 16px; resize: vertical; }
    .inside { display: grid; grid-template-columns: 2fr 3fr; gap: 6%; }
    .inside details { padding: 20px 0; border-bottom: 1px solid var(--line); }
    .inside summary { font-size: 19px; font-weight: 550; letter-spacing: -.025em; }
    .inside p { margin: 12px 0 0; }
    @media (max-width: 900px) {
      .hero, .inside { grid-template-columns: 1fr; gap: 32px; }
      section { max-width: 620px; }
      .hero, .inside, .start { padding: 60px 0; }
      h1 { font-size: clamp(35px, 11vw, 72px); }
      .intro p { max-width: 520px; }
      .plans { grid-template-columns: 1fr; }
      .wave { height: 135%; top: -16%; }
    }
    @media (max-width: 620px) {
      header nav a:not(.button) { display: none; }
      .switch { width: 100%; }
      label { flex: 1 0 auto; text-align: center; padding: 8px 4px; }
      .result { padding: 0 11px; }
      .row { font-size: 14px; }
      .row span, .caption { font-size: 12px; }
      .price b { font-size: 44px; }
      .actions { gap: 14px; }
      .actions .button { padding: 12px 15px; }
    }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="/"><img src="/assets/openfm-mark.svg" alt="" width="38" height="38">openFM</a>
    <nav aria-label="Main">
      <a href="#start">Pricing</a><a href="#inside">Questions</a>
      <a class="button" href="/portal/">Sign in →</a>
    </nav>
  </header>
  <main>
    <section class="hero">
      <div class="intro">
        <div class="tag">openFM MCP · FileMaker 18+</div>
        <h1>What would you<br><em>fix in FileMaker?</em></h1>
        <p>Connect Claude, Codex or Cursor to FileMaker with openFM MCP. Your AI agent can trace the script that’s been giving you trouble, fix the calculation and build the button you’ve always wanted.</p>
        <div class="actions"><a class="button primary" href="#local">Start free <span aria-hidden="true">↓</span></a><a href="#remote">See remote access pricing →</a></div>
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
            <div class="tag">MCP examples</div>
            <div class="switch" role="radiogroup" aria-label="Choose a FileMaker example">
              <input type="radio" name="example" id="build" checked><label for="build">Build</label>
              <input type="radio" name="example" id="fix"><label for="fix">Fix</label>
              <input type="radio" name="example" id="clean"><label for="clean">Clean up</label>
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
            <div class="scene clean">
              <p class="question">“Three scripts decide when to follow up. Can we keep that rule in one place?”</p>
              <div class="result">
                <div class="row"><b>Proposed change</b><span>3 scripts</span></div>
                <div class="row">Call list<span class="change">→ FollowUpDue</span></div>
                <div class="row">Daily reminders<span class="change">→ FollowUpDue</span></div>
                <div class="row">Sales report<span class="change">→ FollowUpDue</span></div>
              </div>
              <div class="caption">One calculation to update when the rule changes</div>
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
    <section class="start" id="start">
      <div class="tag">Pricing</div>
      <h2>At your desk <em>or on the go?</em></h2>
      <p>Build your follow-up list on your computer for free. Want to check it from your phone before a meeting? Remote access lets your agent look up the latest quotes in FileMaker.</p>
      <div class="plans">
        <div class="plan" id="local">
          <div class="tag">Local MCP</div>
          <h3>On your computer</h3>
          <p>Work on a copy of your FileMaker file. Paste the setup prompt into your coding agent and let it guide you through the connection.</p>
          <div class="price"><b>Free</b></div>
          <p class="terms">No openFM account or credit card needed.</p>
          <button class="button" type="button" id="copy" hidden>Copy setup prompt <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="6" y="6" width="10" height="10" rx="2"/><path d="M3 12H2V2h10v1"/></svg></button>
          <div id="feedback" role="status"></div>
          <details id="preview">
            <summary>Read the setup prompt</summary>
            <textarea id="prompt" aria-label="Free local MCP setup prompt" readonly rows="10">Help me connect you to FileMaker using free local openFM MCP. Check the setup instructions at https://github.com/Nuosis/openFM and the requirements for my operating system. Explain what needs installing and ask before making changes to my computer.

Ask me for a separate development copy of my .fmp12 file. Never use the production file or a file already open elsewhere. Configure a local-only MCP connection for this agent. Guide me through signing in privately, without putting passwords in chat.

Verify the connection with a read-only schema inspection and explain what you found. Ask which workflow I want to improve. Show me a proposed change and wait for my approval before editing the copy.</textarea>
          </details>
        </div>
        <div class="plan hosted" id="remote">
          <div class="tag">${offer?.label ?? 'Remote MCP'}</div>
          <h3>On any device</h3>
          <p>Connect from any phone, tablet or computer that runs your remote MCP agent. We run the connection for you, so you can leave your laptop at home.</p>
          ${offer ? `<div class="price"><b>$100</b> ${offer.period}</div>
          <p class="terms">${offer.terms}</p>` : '<p class="terms">Pricing is temporarily unavailable.</p>'}
          <a class="button primary" href="/portal/">Sign in for remote access →</a>
          <small>Use your own AI account and a reachable FileMaker Server.</small>
        </div>
      </div>
    </section>
    <section class="inside" id="inside">
      <div>
        <div class="tag">Common questions</div>
        <h2>Before you connect</h2>
      </div>
      <div>
        <details>
          <summary>What does MCP let my agent do?</summary>
          <p>MCP is how your AI agent uses tools. With openFM, it can inspect your FileMaker fields, calculations and scripts instead of asking you to describe them. Try asking, “What happens when I click Send Quote? Explain it without running it.”</p>
        </details>
        <details>
          <summary>What am I paying for?</summary>
          <p>We run the MCP connection for you. Your agent can ask about live records using your FileMaker permissions without relying on a local copy at your desk. Your AI subscription and FileMaker licenses are separate.</p>
        </details>
        <details>
          <summary>Can I try a change before my team sees it?</summary>
          <p>Yes. Give your agent a separate development copy. Ask for a preview, then let it update the copy and test the result in FileMaker Pro before you roll it out.</p>
        </details>
        <details>
          <summary>Can I use the free option for client projects?</summary>
          <p>Yes. FSL-1.1-MIT allows paid client work. You can’t repackage openFM as a competing commercial product or service.</p>
        </details>
      </div>
    </section>
  </main>
  <script>${COPY_SCRIPT}</script>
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
  _startedAtMs: number,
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
    const body = Buffer.from(renderLandingHtml(), 'utf8');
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
