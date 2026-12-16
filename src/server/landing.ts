// Unauthenticated public status & landing routes:
//   - GET /health                         -> JSON liveness/version/uptime (no DB/tenant/path metadata)
//   - GET /                               -> FileMaker ADK landing page (no DB/tenant/path metadata)
//   - GET /assets/openfm-logo-dark.svg    -> Official dark vectorized logo
//   - GET /assets/openfm-mark.svg         -> Official logo mark / favicon
//   - GET /assets/building-fresh-web.mp4  -> Web-lite looping demo video (Range-capable)
//   - GET /assets/building-fresh-poster.jpg -> Demo video poster frame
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

interface StaticAsset {
  body: Buffer;
  contentType: string;
  sandboxCsp: boolean;
}

const BRAND_ASSETS = new Map<string, StaticAsset>();
for (const name of ['openfm-logo-dark.svg', 'openfm-mark.svg']) {
  const full = join(ROOT, 'assets', 'branding', name);
  if (existsSync(full)) {
    BRAND_ASSETS.set(`/assets/${name}`, {
      body: readFileSync(full),
      contentType: 'image/svg+xml; charset=utf-8',
      sandboxCsp: true,
    });
  }
}
for (const [name, contentType] of [
  ['building-fresh-web.mp4', 'video/mp4'],
  ['building-fresh-poster.jpg', 'image/jpeg'],
] as const) {
  const full = join(ROOT, 'assets', 'media', name);
  if (existsSync(full)) {
    BRAND_ASSETS.set(`/assets/${name}`, {
      body: readFileSync(full),
      contentType,
      sandboxCsp: false,
    });
  }
}

const LANDING_SCRIPT = `const button = document.getElementById('copy');
const promptText = document.getElementById('prompt');
const feedback = document.getElementById('feedback');
if (button && promptText && feedback) {
  button.hidden = false;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(promptText.value);
      feedback.textContent = 'Copied. Paste it into your coding agent on your computer.';
    } catch {
      const prev = document.getElementById('preview');
      if (prev) prev.open = true;
      promptText.focus();
      promptText.select();
      feedback.textContent = 'Copy the selected prompt manually, then paste it into your coding agent.';
    }
  });
}

const carousel = document.getElementById('hero-carousel');
if (carousel) {
  const slides = Array.from(carousel.querySelectorAll('.c-slide'));
  const tabs = Array.from(carousel.querySelectorAll('.c-tab'));
  const prevBtn = document.getElementById('c-prev');
  const nextBtn = document.getElementById('c-next');
  let index = 0;
  let timer = null;

  const show = (next) => {
    index = (next + slides.length) % slides.length;
    slides.forEach((el, i) => {
      el.hidden = i !== index;
      el.classList.toggle('active', i === index);
    });
    tabs.forEach((btn, i) => {
      const active = i === index;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  };

  const startAuto = () => {
    stopAuto();
    timer = window.setInterval(() => show(index + 1), 6500);
  };
  const stopAuto = () => {
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };

  tabs.forEach((btn, i) => btn.addEventListener('click', () => { show(i); startAuto(); }));
  if (prevBtn) prevBtn.addEventListener('click', () => { show(index - 1); startAuto(); });
  if (nextBtn) nextBtn.addEventListener('click', () => { show(index + 1); startAuto(); });
  carousel.addEventListener('mouseenter', stopAuto);
  carousel.addEventListener('mouseleave', startAuto);
  carousel.addEventListener('focusin', stopAuto);
  carousel.addEventListener('focusout', startAuto);
  carousel.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') { show(index + 1); startAuto(); }
    if (e.key === 'ArrowLeft') { show(index - 1); startAuto(); }
  });
  show(0);
  startAuto();
}

const howVideo = document.getElementById('how-video');
const muteBtn = document.getElementById('video-mute-toggle');
if (howVideo && muteBtn) {
  const syncMuteLabel = () => {
    muteBtn.textContent = howVideo.muted ? 'Unmute audio' : 'Mute audio';
    muteBtn.setAttribute('aria-pressed', String(!howVideo.muted));
  };
  muteBtn.addEventListener('click', () => {
    howVideo.muted = !howVideo.muted;
    if (howVideo.paused) howVideo.play().catch(() => {});
    syncMuteLabel();
  });
  howVideo.addEventListener('volumechange', syncMuteLabel);
  syncMuteLabel();
}`;

const LANDING_CSP =
  `default-src 'none'; script-src 'sha256-${createHash('sha256').update(LANDING_SCRIPT).digest('base64')}'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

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
    .bar { background: #091428b8; padding: 14px 20px; border-bottom: 1px solid var(--line); gap: 12px; flex-wrap: wrap; }
    .c-tabs { display: flex; gap: 6px; flex-wrap: wrap; padding: 4px; background: #040c19; border: 1px solid #203556; border-radius: 10px; }
    .c-tab { cursor: pointer; border: 1px solid transparent; background: transparent; padding: 7px 13px; font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: var(--soft); border-radius: 7px; transition: background .18s, color .18s, border-color .18s; }
    .c-tab:hover { color: var(--paper); }
    .c-tab.active { background: #17365e; color: #b4eeff; border-color: #3e649c; }
    .c-arrows { display: flex; gap: 6px; }
    .c-arrow { cursor: pointer; width: 34px; height: 34px; border-radius: 8px; border: 1px solid #2b4469; background: #0a172c; color: var(--paper); font: 600 16px/1 var(--mono); display: grid; place-items: center; }
    .c-arrow:hover { border-color: var(--cyan); color: var(--cyan); background: #132948; }
    .c-stage { padding: clamp(24px, 3.2vw, 42px); min-height: 360px; display: grid; align-items: center; }
    .c-slide { display: grid; grid-template-columns: 5fr 6fr; gap: 5%; align-items: center; }
    .c-slide[hidden] { display: none; }
    .c-slide h3 { font-size: clamp(24px, 2.5vw, 34px); margin: 10px 0 14px; color: white; }
    .c-slide h3 span { color: var(--cyan); background: linear-gradient(106deg,#9decff 4%,#43c5ff 44%,#628fff 94%); background-clip: text; -webkit-text-fill-color: transparent; }
    .c-slide p { font-size: 16px; }
    .c-cards-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    .c-cards-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
    .c-card { background: #081122; border: 1px solid #2a4368; border-radius: 14px; padding: 18px; }
    .c-card.glow { background: radial-gradient(ellipse at top right, #184ba980, transparent 70%), #0a1b36; border-color: #3e85f0; }
    .c-card strong { display: block; font-size: 16px; color: white; margin: 6px 0; }
    .c-card p { font-size: 14px; line-height: 1.45; }
    .c-list { background: #080f1f; border: 1px solid #314970; border-radius: 14px; overflow: hidden; }
    .c-code { background: #060d1b; border: 1px solid #2e4b73; border-radius: 14px; padding: 18px; font: 13px/1.6 var(--mono); color: #bfe8ff; overflow-x: auto; }
    .c-mcp-flow { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; flex-wrap: wrap; }
    .c-node { padding: 8px 14px; border-radius: 999px; background: #0f2544; border: 1px solid #4888d8; color: white; font: 600 13px/1.2 var(--mono); }
    .c-beam { flex: 1; height: 2px; min-width: 28px; background: linear-gradient(90deg, #3889ff, #62d9ff); }
    .c-ticks { display: flex; gap: 14px; flex-wrap: wrap; margin-top: 12px; font: 600 12px/1.4 var(--mono); color: #5ef2b6; }
    .c-final { grid-template-columns: 1fr; text-align: center; padding: 18px 0; }
    .c-final h3 { font-size: clamp(36px, 4.4vw, 56px); margin: 12px 0 14px; }
    .c-final p { max-width: 560px; margin: 0 auto 24px; font-size: 18px; }
    .how-works { border-top: 1px solid var(--line); padding: 84px 0; text-align: center; }
    .how-works .intro { margin-bottom: 34px; }
    .video-shell { width: min(100%, 980px); margin: 0 auto; background: linear-gradient(115deg,#122744,#081327 56%); border: 1px solid #3a6498; border-radius: 22px; box-shadow: 0 0 0 7px #3988ed12, 0 32px 90px #010611b3, inset 0 1px #71c9ff4a; overflow: hidden; }
    .video-shell video { display: block; width: 100%; aspect-ratio: 16 / 9; background: #050a14; }
    .video-bar { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 13px 20px; background: #091428d8; border-top: 1px solid var(--line); flex-wrap: wrap; text-align: left; }
    .video-bar span { font-size: 14px; color: var(--soft); }
    .video-bar .button { padding: 8px 14px; font-size: 13px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; border-top: 1px solid #1c2b43; font-size: 15px; min-height: 44px; padding: 9px 18px; }
    .row span { font: 13px/1.5 var(--mono); color: var(--cyan); text-align: right; }
    .window { font-size: 13px; color: #c2d5f4; padding: 12px 18px; background: #142643; }
    .dots { letter-spacing: 3px; font-size: 10px; color: #5881b3; }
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
      .story, .inside, .plans, .c-slide, .c-cards-2, .c-cards-3 { grid-template-columns: 1fr; gap: 22px; }
      section { max-width: 620px; }
      .kit, .story, .inside, .start, .how-works { padding: 60px 0; }
      .bar { padding: 14px 16px; }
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
      <a href="#hero-carousel">Overview</a><a href="#how-it-works">How it works</a><a href="#start">Pricing</a><a href="#inside">FAQ</a>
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
      <div class="demo" id="hero-carousel" aria-roledescription="carousel" aria-label="openFM highlights">
        <div class="bar">
          <div class="c-tabs" role="tablist" aria-label="Walkthrough steps">
            <button class="c-tab active" type="button" role="tab" aria-selected="true">Get Access</button>
            <button class="c-tab" type="button" role="tab" aria-selected="false">Connect</button>
            <button class="c-tab" type="button" role="tab" aria-selected="false">Plug in your Agent</button>
            <button class="c-tab" type="button" role="tab" aria-selected="false">Where will it take you</button>
            <button class="c-tab" type="button" role="tab" aria-selected="false">You Build. We Serve.</button>
          </div>
          <div class="c-arrows">
            <button class="c-arrow" id="c-prev" type="button" aria-label="Previous slide">←</button>
            <button class="c-arrow" id="c-next" type="button" aria-label="Next slide">→</button>
          </div>
        </div>
        <div class="c-stage" aria-live="polite">
          <div class="c-slide active" role="tabpanel">
            <div>
              <div class="tag">01 · Get Access</div>
              <h3>Two ways to run <span>openFM.</span></h3>
              <p>Start locally on your own hardware for free, or let Clarity host your .fmp12 files with managed HTTPS and remote MCP access.</p>
            </div>
            <div class="c-cards-2">
              <div class="c-card">
                <div class="tag">Self-Hosted · Free</div>
                <strong>On-prem with openFM</strong>
                <p>Full openADK, openServer &amp; openClient locally. No openFM account or per-seat lock-in.</p>
              </div>
              <div class="c-card glow">
                <div class="tag">Managed by Clarity</div>
                <strong>Hosted for you</strong>
                <p>Always-on HTTPS .fmp12 hosting and remote MCP from your phone, laptop, or web browser.</p>
              </div>
            </div>
          </div>

          <div class="c-slide" role="tabpanel" hidden>
            <div>
              <div class="tag">02 · Connect</div>
              <h3>Create, view, and host <span>.fmp12 files.</span></h3>
              <p>No porting and no file modification. Your existing accounts, privileges, and encryption at rest stay intact.</p>
            </div>
            <div class="c-list">
              <div class="window"><span>openFM CLI &amp; Server</span><span class="dots" aria-hidden="true">● ● ●</span></div>
              <div class="row">Create a file<span>openfm new App.fmp12</span></div>
              <div class="row">View a file<span>openClient (/app/)</span></div>
              <div class="row">Host a file<span>openfm serve App.fmp12</span></div>
            </div>
          </div>

          <div class="c-slide" role="tabpanel" hidden>
            <div>
              <div class="tag">03 · Plug in your Agent</div>
              <h3>One MCP URL for <span>Claude, Codex &amp; Grok.</span></h3>
              <p>Point your coding agent at openADK’s MCP endpoint with a per-file agent token (issued via <code>POST /api/client/v1/agent-token</code> or <a href="/portal/">your hosted portal</a>). It inspects schema, previews changes, and applies verified design transactions.</p>
            </div>
            <div class="c-code">
              <div class="c-mcp-flow">
                <span class="c-node">Claude · Codex · Grok</span>
                <span class="c-beam" aria-hidden="true"></span>
                <span class="c-node">openFM MCP</span>
              </div>
              <div>"mcpServers": { "openfm": { "url": "https://127.0.0.1:7443/mcp", "headers": { "Authorization": "Bearer &lt;agent-token&gt;" } } }</div>
              <div class="c-ticks"><span>✓ initialize</span><span>✓ best_practices</span><span>✓ verify → preview → apply</span></div>
            </div>
          </div>

          <div class="c-slide" role="tabpanel" hidden>
            <div>
              <div class="tag">04 · Where will it take you</div>
              <h3>Unlock what your data can <span>do next.</span></h3>
              <p>Move beyond manual layouts and brittle glue scripts — build modern web-native experiences directly over your live .fmp12 authority.</p>
            </div>
            <div class="c-cards-3">
              <div class="c-card">
                <div class="tag">01</div>
                <strong>New integrations</strong>
                <p>Sync live APIs, CRM pipelines, billing, and custom web UIs directly into .fmp12 tables.</p>
              </div>
              <div class="c-card">
                <div class="tag">02</div>
                <strong>New processes</strong>
                <p>Automate quoting, monthly invoicing, PDFs, and workflows in minutes instead of months.</p>
              </div>
              <div class="c-card glow">
                <div class="tag">03</div>
                <strong>New insights</strong>
                <p>Ask your agent real questions across live records and get grounded answers instantly.</p>
              </div>
            </div>
          </div>

          <div class="c-slide c-final" role="tabpanel" hidden>
            <div>
              <div class="tag">05 · openFM by Clarity</div>
              <h3>You Build. <span>We Serve.</span></h3>
              <p>Host on-prem for free using openFM — or have Clarity host it for you. Your .fmp12 files, your agents, your pace.</p>
              <div class="actions">
                <a class="button primary" href="#local">Start free ↓</a>
                <a class="button" href="/portal/">Get hosted access →</a>
              </div>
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
    <section class="how-works" id="how-it-works">
      <div class="tag">How's it work</div>
      <h2>Watch a CRM built from blank <span>in under 15 minutes.</span></h2>
      <p class="intro">Real .fmp12 file, Anchor-Buoy schema, MCP agent workflow, live API sync, bespoke web-native UI, and Desktop PDF invoicing — looping below.</p>
      <div class="video-shell">
        <video id="how-video" src="/assets/building-fresh-web.mp4" poster="/assets/building-fresh-poster.jpg" autoplay muted loop playsinline controls preload="metadata"></video>
        <div class="video-bar">
          <span>Building Fresh · Open ADK powered by openFM (looping muted by default)</span>
          <button class="button" id="video-mute-toggle" type="button" aria-pressed="false">Unmute audio</button>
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
  <script>${LANDING_SCRIPT}</script>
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
      const total = asset.body.length;
      const rangeHeader = req.headers.range;
      const baseHeaders: Record<string, string> = {
        'Content-Type': asset.contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Strict-Transport-Security': 'max-age=31536000',
        'X-Request-Id': requestId,
      };
      if (asset.sandboxCsp) {
        baseHeaders['Content-Security-Policy'] = ASSET_CSP;
      }
      if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        let start = Number.NaN;
        let end = Number.NaN;
        if (match && (match[1] !== '' || match[2] !== '')) {
          if (match[1] === '') {
            const suffix = Number(match[2]);
            start = suffix > 0 ? Math.max(0, total - suffix) : total;
            end = total - 1;
          } else {
            start = Number(match[1]);
            end = match[2] !== '' ? Math.min(Number(match[2]), total - 1) : total - 1;
          }
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
          status = 416;
          res.writeHead(416, {
            ...baseHeaders,
            'Content-Range': `bytes */${total}`,
            'Content-Length': '0',
          }).end();
        } else {
          const chunk = asset.body.subarray(start, end + 1);
          status = 206;
          bytes = req.method === 'HEAD' ? 0 : chunk.length;
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': String(chunk.length),
          });
          res.end(req.method === 'HEAD' ? undefined : chunk);
        }
      } else {
        bytes = req.method === 'HEAD' ? 0 : total;
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Length': String(total),
        });
        res.end(req.method === 'HEAD' ? undefined : asset.body);
      }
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
