// Unauthenticated public status & landing routes:
//   - GET /health                         -> JSON liveness/version/uptime (no DB/tenant/path metadata)
//   - GET /                               -> FileMaker ADK landing page (no DB/tenant/path metadata)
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
  <title>openFM — openADK, openHosting &amp; openClient for .fmp12 files</title>
  <meta name="description" content="Keep your FileMaker apps. Drop the lock-in. openADK, openHosting, and openClient — native .fmp12 tools that respect your accounts, privileges, and encryption.">
  <link rel="icon" href="/assets/openfm-mark.svg">
  <style>
    :root {
      --ink: #050a14;
      --paper: #f3f7ff;
      --soft: #afc1da;
      --line: #22334f;
      --cyan: #62d9ff;
      --blue: #3889ff;
      --mono: ui-monospace, 'SFMono-Regular', Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--ink); color: var(--paper); font: 17px/1.55 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
    main { overflow: clip; }
    header, section { width: min(1120px, 90%); margin: auto; }
    header, nav, .brand, .actions, .bar, .price, .window, .toolbar, .phone-top { display: flex; align-items: center; gap: 24px; }
    header, .bar, .window, .toolbar, .phone-top { justify-content: space-between; }
    header { padding: 20px 0; position: relative; z-index: 1; font-size: 15px; }
    .brand { gap: 9px; font-size: 25px; font-weight: 680; letter-spacing: -.055em; }
    a { color: inherit; text-decoration: none; }
    a:hover, summary:hover, label:hover { color: var(--cyan); }
    :focus-visible, input:focus-visible + label { outline: 3px solid var(--cyan); outline-offset: 4px; }
    .button { display: inline-flex; justify-content: center; align-items: center; gap: 12px; padding: 14px 23px; background: #0b172b; border: 1px solid #385276; border-radius: 10px; color: white; font: inherit; font-size: 16px; font-weight: 600; line-height: 1.45; text-align: center; cursor: pointer; transition: background .2s, border-color .2s; }
    .button:hover { border-color: var(--cyan); background: #142a49; color: white; }
    .button[hidden] { display: none; }
    header .button { padding: 9px 16px; font-size: 14px; }
    .primary { background: linear-gradient(110deg,#86e6ff,#48bfff); color: #041229; border-color: #94e4ff; box-shadow: 0 4px 26px #1177ff30; }
    .primary:hover { color: #031022; background: #a3edff; }
    p, h1, h2, h3 { margin: 0; }
    h1, h2, h3 { line-height: 1.06; letter-spacing: -.05em; font-weight: 650; text-wrap: balance; }
    h1 { font-size: clamp(48px, 6.7vw, 90px); margin: 22px 0; line-height: 1; letter-spacing: -.065em; }
    h1 span, h2 span { color: var(--cyan); background: linear-gradient(106deg,#9decff 4%,#43c5ff 44%,#628fff 94%); background-clip: text; -webkit-text-fill-color: transparent; }
    h2 { font-size: clamp(36px, 4vw, 56px); margin: 16px 0 22px; }
    h3 { font-size: 29px; letter-spacing: -.035em; }
    p, nav, small { color: var(--soft); }
    .tag { font: 600 12px/1.5 var(--mono); text-transform: uppercase; letter-spacing: .12em; color: var(--cyan); }
    .hero { position: relative; isolation: isolate; padding: clamp(48px, 5vw, 78px) 0 0; text-align: center; }
    .hero::before, .mobile-art::before { content: ''; position: absolute; inset: 0 -30%; z-index: -1; background: radial-gradient(ellipse at 50% 65%,#1149b878,transparent 66%); mask-image: linear-gradient(#000 68%, transparent); }
    .hero::after { content: ''; position: absolute; inset: 0 -30%; z-index: -1; background: radial-gradient(#4d9eff42 1px, transparent 1px) center / 24px 24px; mask-image: linear-gradient(transparent,#000 65%,transparent); }
    .intro { font-size: clamp(18px, 1.6vw, 21px); max-width: 680px; margin: auto; text-wrap: pretty; }
    .actions { margin-top: 28px; gap: 14px; justify-content: center; flex-wrap: wrap; }
    .hero small { display: block; margin: 12px 0 0; font-size: 14px; }
    .signal { position: absolute; z-index: -1; left: 50%; transform: translateX(-50%); bottom: 0; width: max(100vw, 1300px); height: 720px; }
    .demo { margin: 60px auto 0; width: min(100%, 1000px); text-align: left; background: linear-gradient(115deg,#122744,#081327 56%); border: 1px solid #3a6498; border-radius: 22px; box-shadow: 0 0 0 7px #3988ed12, 0 32px 90px #010611b3, inset 0 1px #71c9ff4a; overflow: hidden; }
    .bar { background: #091428b8; padding: 15px 24px; border-bottom: 1px solid var(--line); gap: 12px; flex-wrap: wrap; }
    .bar .tag { color: #bed6f9; font-size: 11px; }
    .switch { display: flex; padding: 4px; background: #040c19; border: 1px solid #203556; border-radius: 10px; }
    input { position: absolute; opacity: 0; width: 1px; height: 1px; }
    label { cursor: pointer; padding: 6px 16px; font-size: 14px; color: var(--soft); border-radius: 6px; }
    input:checked + label { background: #17365e; color: #b4eeff; box-shadow: inset 0 0 0 1px #3e649c; }
    .scene { display: none; padding: clamp(22px, 3vw, 40px); align-items: center; grid-template-columns: 4fr 5fr; gap: 6%; }
    .demo:has(#build:checked) .build, .demo:has(#fix:checked) .fix, .demo:has(#trace:checked) .trace { display: grid; }
    .question { color: white; font-size: clamp(21px, 2vw, 27px); letter-spacing: -.035em; line-height: 1.28; font-weight: 550; margin: 12px 0 18px; }
    .scene p:last-child { font-size: 16px; }
    .result { min-width: 0; background: #080f1f; border: 1px solid #314970; border-radius: 13px; overflow: hidden; box-shadow: 0 10px 30px #01061140; }
    .window { font-size: 13px; color: #c2d5f4; padding: 12px 18px; background: #142643; }
    .dots { letter-spacing: 3px; font-size: 10px; color: #5881b3; }
    .toolbar { padding: 16px 18px; gap: 8px; }
    .toolbar label, .toolbar input:checked + label { display: inline-flex; align-items: center; gap: 7px; color: white; background: #195dc8; border: 1px solid #508ff1; font-weight: 550; padding: 7px 12px; }
    .toolbar label:hover, .toolbar input:checked + label:hover { background: #2874e9; }
    .toolbar input:checked + label span, .toolbar input:not(:checked) + label b, .build:has(#filter:checked) .skip,
    .build:has(#filter:checked) .before, .build:not(:has(#filter:checked)) .after { display: none; }
    .toolbar label b { font-weight: inherit; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; border-top: 1px solid #1c2b43; font-size: 15px; min-height: 44px; padding: 9px 18px; }
    .row span { font: 13px/1.5 var(--mono); color: var(--cyan); text-align: right; }
    .skip, .skip span { color: #97abc9; }
    .hint { color: var(--cyan); font-size: 13px; padding: 11px 18px; background: #0c1c34; }
    .build .result { min-height: 334px; }
    .after { display: block; padding: 32px 0; text-align: center; font-size: 15px; }
    .kit { max-width: 790px; text-align: center; padding: 84px 0; }
    .kit p { max-width: 66ch; margin: auto; text-wrap: pretty; }
    .kit a { display: inline-block; margin-top: 20px; color: var(--cyan); }
    .kit a:hover { text-decoration: underline; text-underline-offset: 5px; }
    .story, .inside, .plans { display: grid; grid-template-columns: 1fr 1fr; gap: 6%; }
    .story { border-top: 1px solid var(--line); align-items: center; padding: 108px 0; }
    .story p { max-width: 46ch; margin-bottom: 24px; font-size: 18px; }
    .story a { color: var(--cyan); font-weight: 550; }
    .story a:hover { text-decoration: underline; text-underline-offset: 5px; }
    .mobile-art { position: relative; isolation: isolate; padding: 16px 0 0; overflow: hidden; border-bottom: 1px solid #283e62; }
    .mobile-art::before { background: repeating-radial-gradient(circle at 50% 83%,transparent 0 36px,#3898ff28 37px,transparent 38px), radial-gradient(ellipse at 50% 85%,#1359cb,transparent 66%); mask-image: radial-gradient(ellipse 33% 105% at 50% 100%,#000 40%,transparent); }
    .phone { border: 1px solid #629ad9; border-bottom: 0; border-radius: 38px 38px 0 0; padding: 16px 20px 28px; margin: auto; width: min(336px,94%); background: linear-gradient(170deg,#122748,#070e20 58%); box-shadow: 0 0 0 5px #203759,0 0 0 6px #4774aa,0 10px 30px #02081b; }
    .phone-top { font-size: 13px; margin: 0 4px 22px; font-weight: 600; }
    .phone-top i { width: 82px; height: 20px; background: #030912; border-radius: 14px; }
    .phone-top svg { width: 34px; }
    .bubble { background: #185bc5; margin: 0 0 22px 12%; padding: 12px 15px; border-radius: 17px 17px 3px 17px; font-size: 16px; line-height: 1.4; }
    .phone .tag { font-size: 11px; }
    .phone p { font-size: 16px; line-height: 1.45; color: #e3ecff; margin: 8px 0 0; }
    .start, .inside { border-top: 1px solid var(--line); padding: 80px 0; }
    .start > .tag, .start h2 { text-align: center; }
    .plans { gap: 22px; margin-top: 42px; }
    .plan { min-width: 0; border-radius: 18px; padding: clamp(21px, 3vw, 40px); border: 1px solid #293b58; background: #0c1627; scroll-margin-top: 40px; }
    .plan .tag { color: #b5c8e4; }
    .hosted { background: radial-gradient(ellipse at top right,#184ba9,transparent 67%),#0c1c38; border-color: #387fee; box-shadow: 0 0 50px #096bff14; }
    .hosted .tag { color: #98ebff; }
    .plan h3 { margin: 14px 0; }
    .price { gap: 14px; margin: 26px 0 10px; color: #d0e0ff; font-size: 16px; }
    .price b { font-size: 52px; line-height: 1; color: white; letter-spacing: -.055em; }
    .plan .terms { color: var(--paper); font-size: 16px; }
    .plan .button { margin-top: 26px; width: 100%; }
    .plan details, .plan small, #feedback:not(:empty) { display: block; margin-top: 16px; color: var(--soft); font-size: 14px; }
    #feedback:not(:empty) { color: var(--cyan); }
    summary { cursor: pointer; }
    textarea { width: 100%; margin-top: 14px; padding: 14px; border-radius: 8px; border: 1px solid #455d85; background: var(--ink); color: var(--paper); font: inherit; font-size: 16px; resize: vertical; }
    .inside { grid-template-columns: 2fr 3fr; }
    .inside details { padding: 20px 0; border-bottom: 1px solid var(--line); }
    .inside summary { font-size: 19px; font-weight: 550; letter-spacing: -.025em; }
    .inside p { margin: 12px 0 0; }
    @media (max-width: 860px) {
      .story, .inside, .plans, .scene { grid-template-columns: 1fr; gap: 32px; }
      section { max-width: 620px; }
      .kit, .story, .inside, .start { padding: 60px 0; }
      .bar { padding: 14px 20px; }
      .hero small { font-size: 13px; }
      .demo { margin-top: 42px; }
      .signal { height: 840px; }
      .inside h2 { margin-bottom: 0; }
    }
    @media (max-width: 620px) {
      nav a:not(.button) { display: none; }
      header .button { font-size: 13px; padding: 8px 11px; }
      header { gap: 8px; }
      .brand { font-size: 21px; gap: 5px; }
      h1 { font-size: clamp(31px, 9.1vw, 51px); }
      .hero { padding-top: 36px; }
      .actions { gap: 10px; }
      .actions .button { padding: 12px 14px; font-size: 15px; }
      .switch { width: 100%; }
      label { flex: 1 0 auto; text-align: center; padding: 7px 4px; }
      .scene { padding: 21px 14px 14px; gap: 20px; }
      .scene > div:first-child { padding: 0 5px; }
      .row, .toolbar, .window, .hint { padding: 10px 12px; font-size: 13px; }
      .toolbar label { font-size: 12px; flex: none; }
      .row span { font-size: 12px; }
      .price b { font-size: 44px; }
      .plan { scroll-margin-top: 14px; }
    }
    @media (forced-colors: active) {
      h1 span, h2 span { -webkit-text-fill-color: currentColor; }
    }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="/"><img src="/assets/openfm-mark.svg" alt="" width="38" height="38">openFM</a>
    <nav aria-label="Main">
      <a href="#examples">Examples</a><a href="#start">Pricing</a><a href="#inside">FAQ</a>
      <a class="button" href="/portal/">Hosted sign-in →</a>
    </nav>
  </header>
  <main>
    <section class="hero">
      <div class="tag">openADK · openHosting · openClient</div>
      <h1>Keep your FileMaker apps.<br><span>Drop the lock-in.</span></h1>
      <p class="intro">openADK, openHosting, and openClient — native .fmp12 tools that respect your accounts, privileges, and encryption. That’s openFM.</p>
      <div class="actions">
        <a class="button primary" href="#local">Start free ↓</a>
        <a class="button" href="/portal/">Get hosted access →</a>
      </div>
      <small>Full openADK runs locally for free. No openFM sign-in.</small>
      <svg class="signal" viewBox="0 0 1600 720" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="light"><stop stop-color="#226cff" stop-opacity="0"/><stop offset=".22" stop-color="#328dff"/><stop offset=".5" stop-color="#6cdeff"/><stop offset=".8" stop-color="#328dff"/><stop offset="1" stop-color="#226cff" stop-opacity="0"/></linearGradient>
          <g id="lines" fill="none" stroke="url(#light)">
            ${Array.from({ length: 24 }, (_, index) => `<path opacity="${0.84 - index * .028}" d="M-60 ${140 + index * 14} C170 ${150 + index * 20} 140 ${440 - index * 14} 440 404 S980 160 1660 ${78 + index * 16}"/>`).join('')}
          </g>
        </defs>
        <use href="#lines"/><use href="#lines" transform="translate(1600 0) scale(-1 1)"/>
      </svg>
      <div class="demo" id="examples">
        <div class="bar">
          <div class="tag">Try an example</div>
          <div class="switch" role="radiogroup" aria-label="FileMaker examples">
            <input type="radio" name="example" id="build" checked><label for="build">Build</label>
            <input type="radio" name="example" id="fix"><label for="fix">Fix</label>
            <input type="radio" name="example" id="trace"><label for="trace">Explain</label>
          </div>
        </div>
        <div aria-live="polite">
          <div class="scene build">
            <div>
              <div class="tag">Your request</div>
              <p class="question">“Every Friday I sort through quotes by hand. Give me a button that finds the ones I need to follow up on.”</p>
              <p>You set the rule: still open, sent at least a week ago. Your agent builds the find script and adds a button to your Quotes layout.</p>
            </div>
            <div class="result">
              <div class="window"><span>Quotes</span><span class="dots" aria-hidden="true">● ● ●</span></div>
              <div class="toolbar">
                <strong>Sales</strong>
                <input type="checkbox" id="filter"><label for="filter"><span>Needs a call</span><b>Show all</b></label>
              </div>
              <div class="row">Maple Street Café<span>Open · 14 days</span></div>
              <div class="row skip">Cedar House<span>Won · 12 days</span></div>
              <div class="row">North Pier Bikes<span>Open · 7 days</span></div>
              <div class="row skip">Birch &amp; Co.<span>Open · 2 days</span></div>
              <div class="hint" role="status"><span class="before">Try the “Needs a call” button ↑</span><span class="after">Two calls. No more sorting on Fridays.</span></div>
            </div>
          </div>
          <div class="scene fix">
            <div>
              <div class="tag">Your request</div>
              <p class="question">“Why did a quote drop off my call list when I updated a phone number?”</p>
              <p>Your agent traces the calculation to the last edit date. Ask it to use the date you sent the quote instead. Now a phone number change won’t reset the clock.</p>
            </div>
            <div class="result">
              <div class="window">Days waiting<span>Calculation</span></div>
              <div class="row">Before<span>Today − LastModifiedDate</span></div>
              <div class="row">After<span>Today − SentDate</span></div>
              <div class="row">Maple Street Café<span>14 days</span></div>
              <div class="hint">Still on the list after a phone edit</div>
            </div>
          </div>
          <div class="scene trace">
            <div>
              <div class="tag">Your request</div>
              <p class="question">“I inherited this file. What actually happens when I click Send Quote?”</p>
              <p>Your agent follows the script and explains each step without sending an email. Now you know where the follow-up date comes from.</p>
            </div>
            <div class="result">
              <div class="window">Send Quote<span>Script steps</span></div>
              <div class="row">Save a PDF<span>Save Records as PDF</span></div>
              <div class="row">Email the quote<span>Send Mail</span></div>
              <div class="row">Stamp the date<span>Set Field</span></div>
              <div class="hint">The final step sets SentDate.</div>
            </div>
          </div>
        </div>
      </div>
    </section>
    <section class="kit">
      <div class="tag">Source available · FSL-1.1-MIT</div>
      <h2>openADK: a toolkit you can <span>make your own.</span></h2>
      <p>MCP connects your agent to your .fmp12 file. openADK gives it the tools to inspect your schema, preview changes, run sandbox evals, and write scripts, fields and layouts with your native FileMaker security intact. Read the source, adapt it to your business, and use it on paid client projects.</p>
      <a href="https://github.com/Nuosis/openFM">Explore the source on GitHub ↗</a>
    </section>
    <section class="story">
      <div>
        <div class="tag">Hosted openFM</div>
        <h2>Close your laptop.<br><span>Take the list with you.</span></h2>
        <p>You’re between meetings with ten minutes to spare. Ask your agent who needs a call and get the answer from FileMaker, right on your phone.</p>
        <p>We run your openFM server so you can connect from anywhere. Use your preferred remote MCP client on your phone, on the web or on another laptop.</p>
        <a href="#start">Compare free and hosted access ↓</a>
      </div>
      <div class="mobile-art">
        <div class="phone">
          <div class="phone-top" aria-hidden="true">10:50<i></i><svg viewBox="0 0 34 12" fill="currentColor"><path d="M0 9h2v3H0zm4-3h2v6H4zm4-3h2v9H8zm4-3h2v12h-2zM18 2h15v9H18z"/></svg></div>
          <div class="bubble">I’ve got ten minutes. Who needs a call?</div>
          <div class="tag">Your agent · Example</div>
          <p>Two calls today. Start with <strong>Maple Street Café</strong> — it’s been 14 days. <strong>North Pier Bikes</strong> hit the one-week mark today.</p>
        </div>
      </div>
    </section>
    <section class="start" id="start">
      <div class="tag">Pricing</div>
      <h2>Run it yourself or <span>let us host it.</span></h2>
      <div class="plans">
        <div class="plan" id="local">
          <div class="tag">Local openADK</div>
          <h3>On your computer</h3>
          <p>Run the full openADK locally on your computer. Paste the setup prompt into your coding agent to get connected.</p>
          <div class="price"><b>Free</b></div>
          <p class="terms">No openFM account or sign-in required.</p>
          <button class="button" type="button" id="copy" hidden>Copy setup prompt <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="6" y="6" width="10" height="10" rx="2"/><path d="M3 12H2V2h10v1"/></svg></button>
          <div id="feedback" role="status"></div>
          <details id="preview">
            <summary>Read the setup prompt</summary>
            <textarea id="prompt" aria-label="Free local openADK setup prompt" readonly rows="10">Set up the full openADK (openFM MCP server) locally on my computer. I don’t need an openFM account. Check the project instructions at https://github.com/Nuosis/openFM and the requirements for my operating system. Explain what needs installing and ask before making changes to my computer.

Ask which FileMaker file I want to work on and how it is hosted. Connect to my actual file using the supported method and my FileMaker permissions. If FileMaker Server hosts it, use the server connection, never direct disk access. For local file access, confirm exclusive access first. Keep passwords out of chat.

Start with a read-only inspection. Ask what I want to improve, show me the proposed changes and confirm a current backup before editing. Wait for my approval, then verify the result.</textarea>
          </details>
        </div>
        <div class="plan hosted" id="remote">
          <div class="tag">${offer?.label ?? 'Hosted openADK'}</div>
          <h3>From anywhere</h3>
          <p>Connect to a hosted openFM server from any remote MCP client. Use your phone, web browser or laptop without running openFM yourself.</p>
          ${offer ? `<div class="price"><b>$100</b> ${offer.period}</div>
          <p class="terms">${offer.terms}</p>` : '<p class="terms">Pricing is temporarily unavailable.</p>'}
          <a class="button primary" href="/portal/">Get hosted access →</a>
          <small>Includes up to 3 hosted .fmp12 files ($50/mo per additional file), or connect to any reachable FileMaker Server.</small>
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
          <summary>Does my agent change the actual FileMaker file?</summary>
          <p>Yes. openFM works directly with your real .fmp12 file. Start by asking your agent to explain what it finds. Before edits, confirm you have a current backup and ask to review the proposed changes.</p>
        </details>
        <details>
          <summary>Why pay if openADK is free?</summary>
          <p>You’re paying for hosting, not extra tools. With local setup, your computer runs openFM. With hosted access, we run it for you so your agent can connect even when that computer is off.</p>
        </details>
        <details>
          <summary>Which AI agents can I use?</summary>
          <p>Use an MCP client such as Claude, Codex or Cursor. For hosted access, choose a client that supports remote MCP connections. Your AI account and FileMaker licenses are separate.</p>
        </details>
        <details>
          <summary>How does openFM differ from the Claris FileMaker ADK?</summary>
          <p>Claris offers its ADK through FileMaker Pro. With openFM (openADK, openHosting, and openClient), you can inspect and modify the source, run it locally for free, or use a hosted instance. Built independently for the .fmp12 format (FileMaker 18+ files) with native accounts, privileges, and EAR encryption respected.</p>
        </details>
        <details>
          <summary>What does the openFM license allow?</summary>
          <p>Under FSL-1.1-MIT, you can modify openFM, self-host it and use it for paid client work. You can’t sell a competing product or service built on it. Each release becomes open source under the MIT License two years after publication.</p>
        </details>
      </div>
    </section>
    <p style="margin:36px 0 0;padding-top:20px;border-top:1px solid rgba(148,163,184,.16);color:#64748b;font-size:12px;line-height:1.6;">FileMaker and Claris are registered trademarks of Claris International Inc. openFM is an independent project and is not affiliated with, endorsed by, or sponsored by Claris International Inc. or Apple Inc. Software is provided “as is” under FSL-1.1-MIT without warranty; always maintain current backups before editing live .fmp12 files. Hosted access is subject to fair use and service availability.</p>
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
