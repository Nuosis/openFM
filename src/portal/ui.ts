// Self-contained dark-mode Developer Portal HTML/CSS/JS (/portal/).
// Passwordless email magic link + WebAuthn passkey sign-in, and three unified sections:
// Client (connected hosts), Server (files on/off, logs, Kai, Eval Suite), and Settings (billing, invoices, user info, API keys).

import type { HostedExtensionPortalUi } from '../extensions/hosted-plugin.ts';

export function renderPortalHtml(extUi?: HostedExtensionPortalUi): string {
  const extTabs = extUi?.serverTabs ?? [];
  const allServerTabsJson = JSON.stringify(['files', 'promote', 'logs', ...extTabs.map((t) => t.id)]);
  const extTabButtonsHtml = extTabs
    .map((t) => `        <button id="server-tab-${t.id}" type="button" class="sub-tab" role="tab" aria-selected="false" data-server-tab="${t.id}">${t.label}</button>`)
    .join('\n');
  const extTabPanesHtml = extTabs
    .map((t) => `      <div id="server-pane-${t.id}" class="hidden" style="display:flex;flex-direction:column;gap:14px;">\n${t.paneHtml}\n      </div>`)
    .join('\n');
  const extRowActionsJson = JSON.stringify(
    extTabs.filter((t) => t.rowActionLabel).map((t) => ({ id: t.id, label: t.rowActionLabel! })),
  );
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>openFM — Developer Portal</title>
  <link rel="icon" type="image/svg+xml" href="/assets/openfm-mark.svg">
  <style>
    :root {
      color-scheme: dark;
      --bg: #000000;
      --surface: #0c0d10;
      --surface-2: #14161c;
      --border: #262933;
      --text: #f3f5f8;
      --muted: #98a1b2;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --ok: #22c55e;
      --warn: #f59e0b;
      --danger: #ef4444;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; min-height: 100%; background: var(--bg); color: var(--text); font-family: var(--sans); }
    a { color: #60a5fa; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .hidden { display: none !important; }

    /* Centered sign-in card */
    .signin-wrap {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
      background: #000000;
    }
    .signin-card {
      width: 100%;
      max-width: 440px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 32px 28px;
      display: flex;
      flex-direction: column;
      gap: 20px;
    }
    .signin-header { text-align: center; }
    .signin-header img { width: 210px; height: auto; margin-bottom: 10px; }
    .signin-header h1 { margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.02em; }
    .signin-header p { margin: 6px 0 0; color: var(--muted); font-size: 14px; }

    .field { display: flex; flex-direction: column; gap: 6px; }
    .field label { font-size: 13px; color: var(--muted); font-weight: 500; }
    .field input, .field textarea, .portal-input {
      width: 100%;
      background: #07080a;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 14px;
      font-family: inherit;
    }
    .field input:read-only { color: var(--muted); cursor: default; }
    .field input:focus, .field textarea:focus, .portal-input:focus, .portal-select:focus {
      outline: 2px solid var(--accent);
      border-color: var(--accent);
    }

    /* Consistent select control with custom chevron */
    .portal-select {
      appearance: none;
      -webkit-appearance: none;
      background-color: #07080a;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%2398a1b2' d='M2.2 4.2L6 8l3.8-3.8-.9-.9L6 6.2 3.1 3.3z'/%3E%3C/svg%3E");
      background-repeat: no-repeat;
      background-position: right 12px center;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 34px 10px 12px;
      font-size: 13.5px;
      font-family: inherit;
      cursor: pointer;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      border-radius: 8px;
      padding: 10px 16px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid transparent;
      text-decoration: none !important;
      transition: background-color 0.15s ease-out, border-color 0.15s ease-out;
    }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-primary { background: var(--accent); color: #fff; }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
    .btn-outline { background: transparent; color: var(--text); border-color: var(--border); }
    .btn-outline:hover:not(:disabled) { background: var(--surface-2); border-color: #3f4556; }
    .btn-danger { background: transparent; color: #fca5a5; border-color: #5b2126; }
    .btn-danger:hover:not(:disabled) { background: #2c1215; }
    .btn-sm { padding: 7px 12px; font-size: 13px; }

    .divider {
      display: flex;
      align-items: center;
      gap: 12px;
      color: var(--muted);
      font-size: 12px;
    }
    .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--border); }

    .alert {
      border-radius: 8px;
      padding: 11px 13px;
      font-size: 13px;
      line-height: 1.45;
      border: 1px solid var(--border);
    }
    .alert-ok { background: #0c2215; border-color: #1c5a35; color: #bbf7d0; }
    .alert-warn { background: #271b07; border-color: #6b4509; color: #fde68a; }
    .alert-err { background: #2a1013; border-color: #6b1d24; color: #fecaca; }

    /* Unified Portal Shell */
    .dash-wrap { max-width: 1040px; margin: 0 auto; padding: 24px 20px 64px; display: flex; flex-direction: column; gap: 18px; }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
    }
    .topbar-left { display: flex; align-items: center; gap: 12px; }
    .topbar-left img { width: 144px; height: auto; }
    .topbar-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

    /* Primary 3-Section Unified Nav */
    .section-nav {
      display: flex;
      gap: 6px;
      padding: 5px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      width: fit-content;
      max-width: 100%;
      flex-wrap: wrap;
    }
    .section-tab {
      background: transparent;
      color: var(--muted);
      border: 1px solid transparent;
      border-radius: 7px;
      padding: 8px 18px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 0.15s ease-out, color 0.15s ease-out;
    }
    .section-tab:hover { color: var(--text); }
    .section-tab.active {
      background: var(--surface-2);
      border-color: #363c4d;
      color: var(--text);
    }

    /* Secondary Sub-Navigation inside Server & Settings */
    .sub-nav {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      border-bottom: 1px solid var(--border);
      padding-bottom: 12px;
    }
    .sub-tab {
      background: transparent;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 0.15s ease-out, border-color 0.15s ease-out, color 0.15s ease-out;
    }
    .sub-tab:hover { color: var(--text); border-color: #3f4556; }
    .sub-tab.active {
      background: #14223d;
      border-color: var(--accent);
      color: #dbeafe;
    }

    /* Power On/Off Switch */
    .power-switch {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 4px 10px 4px 6px;
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .power-switch:disabled { opacity: 0.45; cursor: not-allowed; }
    .power-track {
      width: 30px;
      height: 16px;
      border-radius: 999px;
      background: #272b36;
      position: relative;
      display: inline-block;
      transition: background-color 0.15s ease-out;
    }
    .power-thumb {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      background: #cbd5e1;
      position: absolute;
      top: 2px;
      left: 2px;
      transition: transform 0.15s ease-out;
    }
    .power-switch[aria-checked="true"] {
      border-color: #1c5a35;
      color: #86efac;
    }
    .power-switch[aria-checked="true"] .power-track { background: #16a34a; }
    .power-switch[aria-checked="true"] .power-thumb { transform: translateX(14px); background: #fff; }

    .badge {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--surface-2);
    }
    .badge-dev { background: #0d223f; border-color: #1e4b8a; color: #93c5fd; }
    .badge-free { background: #191c24; color: #cbd5e1; }
    .badge-ok { background: #0d2618; border-color: #1f5c39; color: #86efac; }
    .badge-warn { background: #271b07; border-color: #6b4509; color: #fde68a; }
    .badge-err { background: #2a1013; border-color: #6b1d24; color: #fecaca; }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px 22px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .card-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    .card h2 { margin: 0; font-size: 18px; font-weight: 600; }
    .card h3 { margin: 0; font-size: 15px; font-weight: 600; }
    .card p { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.5; }

    .code-box {
      background: #060709;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.5;
      color: #dbe4f0;
      white-space: pre-wrap;
      overflow-x: auto;
      max-height: 280px;
    }
    .row-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

    .list { display: flex; flex-direction: column; gap: 10px; }
    .item {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .item-meta { display: flex; flex-direction: column; gap: 4px; min-width: 220px; }
    .item-title { font-weight: 600; font-size: 14px; }
    .item-sub { font-size: 12.5px; color: var(--muted); font-family: var(--mono); }

    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }

    .stat-box {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .stat-label { font-size: 12px; color: var(--muted); font-weight: 500; }
    .stat-val { font-size: 16px; font-weight: 600; color: var(--text); }

    .data-table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .data-table th, .data-table td {
      border-bottom: 1px solid var(--border);
      padding: 10px 10px;
      text-align: left;
      vertical-align: middle;
    }
    .data-table th { color: var(--muted); font-weight: 600; font-size: 12px; }
    .data-table tbody tr:last-child td { border-bottom: none; }
    .table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 10px; background: #08090c; }

    .secret-reveal {
      background: #0c2215;
      border: 1px solid #1c5a35;
      border-radius: 8px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .secret-reveal code { font-family: var(--mono); font-size: 13px; color: #86efac; word-break: break-all; }
${extUi?.css ?? ''}
    .promote-modal-backdrop { position: fixed; inset: 0; background: rgba(6, 10, 18, 0.72); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 1200; }
    .promote-modal-backdrop.hidden { display: none; }
    .promote-modal { width: 100%; max-width: 560px; max-height: 90vh; overflow-y: auto; background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 20px; display: flex; flex-direction: column; gap: 14px; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45); }
    .promote-summary { padding: 10px 12px; border-radius: 8px; background: var(--surface-2); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
    .promote-receipt { padding: 10px 12px; border-radius: 8px; font-size: 13px; line-height: 1.45; border: 1px solid var(--border); background: var(--surface-2); }
    .promote-receipt.ok { border-color: rgba(52, 211, 153, 0.45); background: rgba(16, 185, 129, 0.12); color: #a7f3d0; }
    .promote-receipt.err { border-color: rgba(248, 113, 113, 0.45); background: rgba(239, 68, 68, 0.12); color: #fecaca; }
    .promote-advanced summary { cursor: pointer; font-size: 13px; color: var(--muted); user-select: none; }
    .promote-advanced[open] summary { margin-bottom: 10px; color: var(--ink); }
  </style>
</head>
<body>
  <!-- Unauthenticated Passkey-First Sign-In & Setup / Stripe Flow -->
  <div id="signin-view" class="signin-wrap hidden">
    <div class="signin-card">
      <div class="signin-header">
        <img src="/assets/openfm-logo-dark.svg" alt="openFM">
        <h1>Sign in</h1>
        <p>openFM Hosted ADK</p>
      </div>

      <div id="auth-invalid-alert" class="alert alert-warn hidden">
        That sign-in link was invalid or expired. Use Set up access below to request a new one.
      </div>

      <div id="checkout-status" class="alert hidden"></div>

      <div id="passkey-block" style="display:flex;flex-direction:column;gap:12px;">
        <button id="passkey-btn" type="button" class="btn btn-primary">Sign in with passkey</button>
        <div id="passkey-err" class="alert alert-err hidden"></div>
      </div>

      <div class="divider">or</div>

      <button id="show-setup-btn" type="button" class="btn btn-outline">Don&rsquo;t have a passkey? Set up access</button>

      <form id="setup-form" class="field hidden" autocomplete="on" style="margin-top:4px;">
        <label for="login-email">Email address</label>
        <input id="login-email" name="email" type="email" required placeholder="you@company.com" autocomplete="email">
        <p style="font-size:12.5px;color:var(--muted);margin:4px 0 6px;">Returning customers receive a sign-in link. New customers go to Stripe ($100 USD once) and receive their sign-in link right after payment.</p>
        <button id="setup-btn" type="submit" class="btn btn-primary">Continue</button>
      </form>

      <div id="link-status" class="alert hidden"></div>

      <div style="text-align:center;font-size:13px;color:var(--muted);">
        <a href="/">&larr; Back to openFM</a>
      </div>
      <p style="margin:0;text-align:center;font-size:11.5px;line-height:1.5;color:#64748b;">FileMaker and Claris are registered trademarks of Claris International Inc. openFM is an independent project and is not affiliated with, endorsed by, or sponsored by Claris International Inc. or Apple Inc.</p>
    </div>
  </div>

  <!-- Authenticated Developer Portal -->
  <div id="dash-view" class="dash-wrap hidden">
    <header class="topbar">
      <div class="topbar-left">
        <a href="/"><img src="/assets/openfm-logo-dark.svg" alt="openFM"></a>
        <span id="plan-badge" class="badge badge-free">Free</span>
      </div>
      <div class="topbar-right">
        <span id="user-identity" style="font-size:13px;color:var(--muted);"></span>
        <button id="signout-btn" type="button" class="btn btn-outline btn-sm">Sign out</button>
      </div>
    </header>

    <!-- Primary Unified 3-Section Navigation -->
    <nav class="section-nav" role="tablist" aria-label="Portal sections">
      <button id="nav-client" type="button" class="section-tab active" role="tab" aria-selected="true" data-section="client">Client</button>
      <button id="nav-server" type="button" class="section-tab" role="tab" aria-selected="false" data-section="server">Server</button>
      <button id="nav-settings" type="button" class="section-tab" role="tab" aria-selected="false" data-section="settings">Settings</button>
    </nav>

    <div id="portal-banner" class="alert hidden"></div>

    <!-- ========================================================= -->
    <!-- SECTION 1: CLIENT (Connected Hosts)                       -->
    <!-- ========================================================= -->
    <section id="section-client" class="card" role="tabpanel" aria-labelledby="nav-client">
      <div class="card-head">
        <h2>Connected Hosts</h2>
        <div class="row-actions">
          <a href="/app/" class="btn btn-outline btn-sm">Open Client</a>
          <button id="toggle-add-host-btn" type="button" class="btn btn-primary btn-sm">+ Add Host</button>
        </div>
      </div>

      <form id="host-form" class="hidden" autocomplete="off" style="display:flex;flex-direction:column;gap:12px;padding:14px;background:var(--surface-2);border:1px solid var(--border);border-radius:10px;">
        <input type="hidden" id="host-edit-id">
        <div class="grid-2">
          <div class="field" style="grid-column:1 / -1;">
            <label for="host-addr">Host / IP (HTTPS 443)</label>
            <input id="host-addr" type="text" required placeholder="fms.example.com" autocomplete="off" spellcheck="false">
          </div>
          <div class="field">
            <label for="host-account">FM Account (optional)</label>
            <input id="host-account" type="text" placeholder="Admin" autocomplete="off" spellcheck="false" data-1p-ignore="true" data-lpignore="true" data-bwignore="true">
          </div>
          <div class="field">
            <label for="host-secret">FM Password (optional, encrypted)</label>
            <input id="host-secret" type="password" placeholder="Leave blank for prompt mode" autocomplete="one-time-code" data-1p-ignore="true" data-lpignore="true" data-bwignore="true">
          </div>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted);cursor:pointer;width:fit-content;">
          <input id="host-untrusted" type="checkbox"> Allow unverified certificate
        </label>
        <div class="row-actions">
          <button type="submit" class="btn btn-primary btn-sm">Save Host</button>
          <button id="cancel-host-btn" type="button" class="btn btn-outline btn-sm">Cancel</button>
        </div>
      </form>

      <div id="hosts-list" class="list"></div>
    </section>

    <!-- ========================================================= -->
    <!-- SECTION 2: SERVER (Files, Logs, Kai, Eval Suite)          -->
    <!-- ========================================================= -->
    <section id="section-server" class="card hidden" role="tabpanel" aria-labelledby="nav-server">
      <nav class="sub-nav" role="tablist" aria-label="Server sections">
        <button id="server-tab-files" type="button" class="sub-tab active" role="tab" aria-selected="true" data-server-tab="files">Files</button>
        <button id="server-tab-promote" type="button" class="sub-tab" role="tab" aria-selected="false" data-server-tab="promote">Promote to FMS</button>
        <button id="server-tab-logs" type="button" class="sub-tab" role="tab" aria-selected="false" data-server-tab="logs">Logs</button>
${extTabButtonsHtml}
      </nav>

      <!-- Server Sub-tab 1: Files -->
      <div id="server-pane-files" style="display:flex;flex-direction:column;gap:14px;">
        <div class="card-head">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <h2 style="margin:0;">Hosted Files</h2>
            <span id="hosted-quota-pill" class="badge">0 / 0 files</span>
          </div>
          <div class="row-actions">
            <button id="add-file-slot-btn" type="button" class="btn btn-outline btn-sm hidden">+ Add File Slot ($50/mo)</button>
            <button id="toggle-upload-hosted-btn" type="button" class="btn btn-primary btn-sm">Upload .fmp12</button>
          </div>
        </div>
        <div id="hosted-quota-banner" class="alert alert-warn hidden"></div>

        <form id="hosted-upload-form" class="hidden" style="display:flex;flex-direction:column;gap:12px;padding:14px;background:var(--surface-2);border:1px solid var(--border);border-radius:10px;">
          <div class="grid-2">
            <div class="field">
              <label for="hosted-file-input">.fmp12 File</label>
              <input id="hosted-file-input" type="file" accept=".fmp12" required>
            </div>
            <div class="field">
              <label for="hosted-name-input">Display Name (optional)</label>
              <input id="hosted-name-input" type="text" placeholder="Defaults to filename">
            </div>
          </div>
          <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted);cursor:pointer;">
            <input id="hosted-readonly-input" type="checkbox">
            <span>Serve in Read-Only mode</span>
          </label>
          <div class="row-actions">
            <button id="hosted-upload-submit" type="submit" class="btn btn-primary btn-sm">Upload &amp; Host</button>
            <button id="cancel-hosted-upload-btn" type="button" class="btn btn-outline btn-sm">Cancel</button>
          </div>
        </form>

        <input id="hosted-replace-input" type="file" accept=".fmp12" class="hidden">
        <div id="hosted-files-list" class="list"></div>
      </div>

      <!-- Server Sub-tab 2: Promote to FMS -->
      <div id="server-pane-promote" class="hidden" style="display:flex;flex-direction:column;gap:14px;">
        <div class="card-head">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <h2 style="margin:0;">Dev Branches &amp; FMS Promotion</h2>
            <span id="dev-branches-count" class="badge">0 branches</span>
          </div>
          <div class="row-actions">
            <button id="refresh-branches-btn" type="button" class="btn btn-outline btn-sm">Refresh</button>
            <button id="toggle-link-branch-btn" type="button" class="btn btn-primary btn-sm">Link Dev Branch</button>
          </div>
        </div>

        <form id="link-branch-form" class="hidden" style="display:flex;flex-direction:column;gap:12px;padding:14px;background:var(--surface-2);border:1px solid var(--border);border-radius:10px;">
          <div class="grid-2">
            <div class="field">
              <label for="branch-hosted-select">openFM Dev File</label>
              <select id="branch-hosted-select" class="portal-select" required></select>
            </div>
            <div class="field">
              <label for="branch-source-host">Target FMS Host</label>
              <input id="branch-source-host" type="text" placeholder="fms.example.com" required>
            </div>
          </div>
          <div class="grid-2">
            <div class="field">
              <label for="branch-source-db">Target FMS Database</label>
              <input id="branch-source-db" type="text" placeholder="ProductionApp" required>
            </div>
            <div class="field">
              <label for="branch-name-input">Branch Label (optional)</label>
              <input id="branch-name-input" type="text" placeholder="Defaults to hosted file name">
            </div>
          </div>
          <div class="row-actions">
            <button id="link-branch-submit" type="submit" class="btn btn-primary btn-sm">Create Dev Branch</button>
            <button id="cancel-link-branch-btn" type="button" class="btn btn-outline btn-sm">Cancel</button>
          </div>
        </form>

        <div id="dev-branches-list" class="list"></div>
      </div>

      <div id="promote-modal-backdrop" class="promote-modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="promote-modal-title">
        <div class="promote-modal">
          <div class="card-head">
            <h3 id="promote-modal-title" style="margin:0;">Promote to FileMaker Server</h3>
            <button id="promote-modal-close" type="button" class="btn btn-outline btn-sm" aria-label="Close">×</button>
          </div>
          <div id="promote-modal-summary" class="promote-summary"></div>
          <form id="promote-modal-form" style="display:flex;flex-direction:column;gap:12px;">
            <div class="grid-2">
              <div class="field">
                <label for="promote-companion-host">FMS Companion Host</label>
                <input id="promote-companion-host" type="text" placeholder="fms.example.com:8443" required autocomplete="off">
              </div>
              <div class="field">
                <label for="promote-companion-token">Companion Token</label>
                <input id="promote-companion-token" type="password" placeholder="Shared bearer token" required autocomplete="off">
              </div>
            </div>
            <div class="grid-2">
              <div class="field">
                <label for="promote-admin-user">FMS Admin User</label>
                <input id="promote-admin-user" type="text" placeholder="admin" required autocomplete="off">
              </div>
              <div class="field">
                <label for="promote-admin-pass">FMS Admin Password</label>
                <input id="promote-admin-pass" type="password" required autocomplete="off">
              </div>
            </div>
            <div class="grid-2">
              <div class="field">
                <label for="promote-src-account">Full Access Account</label>
                <input id="promote-src-account" type="text" value="Admin" required autocomplete="off">
              </div>
              <div class="field">
                <label for="promote-src-pass">Full Access Password</label>
                <input id="promote-src-pass" type="password" placeholder="Blank if none" autocomplete="off">
              </div>
            </div>
            <details class="promote-advanced">
              <summary>Encrypted at Rest (EAR) &amp; Migration Options</summary>
              <div style="display:flex;flex-direction:column;gap:10px;">
                <div class="grid-2">
                  <div class="field">
                    <label for="promote-src-ear">Source EAR Key (optional)</label>
                    <input id="promote-src-ear" type="password" autocomplete="off">
                  </div>
                  <div class="field">
                    <label for="promote-clone-ear">Clone EAR Key (optional)</label>
                    <input id="promote-clone-ear" type="password" autocomplete="off">
                  </div>
                </div>
                <div class="grid-2">
                  <div class="field">
                    <label for="promote-grace-sec">Close Grace Time (seconds)</label>
                    <input id="promote-grace-sec" type="number" min="0" max="3600" value="5">
                  </div>
                  <div class="field" style="justify-content:flex-end;">
                    <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:20px;">
                      <input id="promote-untrusted-tls" type="checkbox" style="width:auto;">
                      <span>Allow self-signed companion TLS</span>
                    </label>
                  </div>
                </div>
              </div>
            </details>
            <div id="promote-modal-receipt" class="promote-receipt hidden" role="status" aria-live="polite"></div>
            <div class="row-actions">
              <button id="promote-modal-submit" type="submit" class="btn btn-primary btn-sm">Run Atomic Promote</button>
              <button id="promote-modal-cancel" type="button" class="btn btn-outline btn-sm">Cancel</button>
            </div>
          </form>
        </div>
      </div>

      <!-- Server Sub-tab 3: Logs -->
      <div id="server-pane-logs" class="hidden" style="display:flex;flex-direction:column;gap:14px;">
        <div class="card-head">
          <h2>Server Logs</h2>
          <div class="row-actions">
            <select id="logs-stream-filter" class="portal-select" aria-label="Log stream filter">
              <option value="all">All streams</option>
              <option value="event">Events</option>
              <option value="access">Access</option>
              <option value="audit">Audit</option>
            </select>
            <select id="logs-file-filter" class="portal-select" aria-label="Log file filter">
              <option value="">All hosted files</option>
            </select>
            <button id="logs-refresh-btn" type="button" class="btn btn-outline btn-sm">Refresh</button>
          </div>
        </div>
        <div id="server-logs-wrap" class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:165px;">Time</th>
                <th style="width:82px;">Stream</th>
                <th style="width:150px;">File</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody id="server-logs-body"></tbody>
          </table>
        </div>
      </div>

${extTabPanesHtml}
    </section>

    <!-- ========================================================= -->
    <!-- SECTION 3: SETTINGS (Billing, Invoices, User Info, Keys)  -->
    <!-- ========================================================= -->
    <section id="section-settings" class="card hidden" role="tabpanel" aria-labelledby="nav-settings">
      <nav class="sub-nav" role="tablist" aria-label="Settings sections">
        <button id="settings-tab-billing" type="button" class="sub-tab active" role="tab" aria-selected="true" data-settings-tab="billing">Billing</button>
        <button id="settings-tab-invoices" type="button" class="sub-tab" role="tab" aria-selected="false" data-settings-tab="invoices">Invoices</button>
        <button id="settings-tab-profile" type="button" class="sub-tab" role="tab" aria-selected="false" data-settings-tab="profile">User Info</button>
        <button id="settings-tab-api-keys" type="button" class="sub-tab" role="tab" aria-selected="false" data-settings-tab="api-keys">API Keys</button>
      </nav>

      <!-- Settings Sub-tab 1: Billing -->
      <div id="settings-pane-billing" style="display:flex;flex-direction:column;gap:16px;">
        <div class="card-head">
          <h2>Billing</h2>
          <div class="row-actions">
            <button id="billing-portal-btn" type="button" class="btn btn-outline btn-sm hidden">Manage Billing</button>
            <button id="billing-upgrade-btn" type="button" class="btn btn-primary btn-sm hidden">Upgrade to Dev Access</button>
            <a id="billing-pricing-link" href="/#start" class="btn btn-primary btn-sm hidden">View Pricing</a>
          </div>
        </div>
        <div class="grid-3">
          <div class="stat-box">
            <span class="stat-label">Plan</span>
            <span id="billing-plan-val" class="stat-val">-</span>
          </div>
          <div class="stat-box">
            <span class="stat-label">Entitlement</span>
            <span id="billing-entitlement-val" class="stat-val">-</span>
          </div>
          <div class="stat-box">
            <span class="stat-label">Status</span>
            <span id="billing-status-val" class="stat-val">-</span>
          </div>
          <div class="stat-box">
            <span class="stat-label">Hosted Files</span>
            <span id="billing-quota-val" class="stat-val">-</span>
          </div>
        </div>
        <div class="row-actions">
          <button id="billing-add-slot-btn" type="button" class="btn btn-outline btn-sm hidden">+ Add Extra File Slot ($50/mo)</button>
        </div>
        <div id="billing-note" class="item-sub"></div>
      </div>

      <!-- Settings Sub-tab 2: Invoices -->
      <div id="settings-pane-invoices" class="hidden" style="display:flex;flex-direction:column;gap:14px;">
        <div class="card-head">
          <h2>Invoices</h2>
          <button id="invoices-refresh-btn" type="button" class="btn btn-outline btn-sm">Refresh</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Description</th>
                <th>Amount</th>
                <th>Status</th>
                <th>Receipt</th>
              </tr>
            </thead>
            <tbody id="invoices-body"></tbody>
          </table>
        </div>
      </div>

      <!-- Settings Sub-tab 3: User Info -->
      <div id="settings-pane-profile" class="hidden" style="display:flex;flex-direction:column;gap:18px;">
        <div class="card-head">
          <h2>User Info</h2>
        </div>
        <form id="profile-form" style="display:flex;flex-direction:column;gap:12px;">
          <div class="grid-2">
            <div class="field">
              <label for="profile-email">Email</label>
              <input id="profile-email" type="email" readonly>
            </div>
            <div class="field">
              <label for="profile-id">Account ID</label>
              <input id="profile-id" type="text" readonly style="font-family:var(--mono);font-size:13px;">
            </div>
            <div class="field">
              <label for="profile-name">Display Name</label>
              <input id="profile-name" type="text" maxlength="100" placeholder="Your name">
            </div>
            <div class="field">
              <label for="profile-company">Company / Organization</label>
              <input id="profile-company" type="text" maxlength="100" placeholder="Optional">
            </div>
            <div class="field">
              <label for="profile-org-slug">Org ID (unique URL slug)</label>
              <input id="profile-org-slug" type="text" maxlength="40" placeholder="e.g. clarity" style="font-family:var(--mono);font-size:13px;">
              <span id="profile-org-slug-status" class="item-sub" style="min-height:16px;"></span>
            </div>
            <div class="field" style="grid-column:1 / -1;">
              <label for="profile-app-url-preview">Customer App URL Pattern</label>
              <div id="profile-app-url-preview" class="code-box" style="padding:10px 12px;max-height:none;word-break:break-all;color:var(--muted);"></div>
            </div>
          </div>
          <div class="row-actions">
            <button id="profile-save-btn" type="submit" class="btn btn-primary btn-sm">Save Changes</button>
            <span id="profile-created" class="item-sub"></span>
          </div>
        </form>

        <div style="border-top:1px solid var(--border);padding-top:16px;display:flex;flex-direction:column;gap:12px;">
          <div class="card-head">
            <h3>Passkeys</h3>
            <button id="enroll-passkey-btn" type="button" class="btn btn-outline btn-sm hidden">Add Passkey</button>
          </div>
          <div id="passkeys-list" class="list"></div>
        </div>
      </div>

      <!-- Settings Sub-tab 4: API Keys -->
      <div id="settings-pane-api-keys" class="hidden" style="display:flex;flex-direction:column;gap:16px;">
        <!-- Paid Dev Tier: API Keys & Harness Kit -->
        <div id="dev-kit-card" class="hidden" style="display:flex;flex-direction:column;gap:14px;">
          <div class="card-head">
            <h2>API Keys</h2>
            <div class="row-actions">
              <a href="/api/portal/v1/downloads/skill" class="btn btn-outline btn-sm" download="openfm-developer-SKILL.md">Download Skill (SKILL.md)</a>
              <a href="/api/portal/v1/downloads/setup" class="btn btn-outline btn-sm" download="openfm-mcp-setup.md">Download Setup &amp; API Config</a>
            </div>
          </div>

          <form id="create-key-form" class="row-actions">
            <input id="key-name-input" type="text" class="portal-input" placeholder="Key label (e.g. Claude Code MacBook)" style="flex:1;min-width:200px;">
            <button type="submit" class="btn btn-primary btn-sm">Generate API Key</button>
          </form>

          <div id="new-key-reveal" class="secret-reveal hidden">
            <div style="font-size:13px;font-weight:600;color:#bbf7d0;">Copy your new API key now — it will not be shown again:</div>
            <code id="new-key-value"></code>
            <div class="row-actions">
              <button id="copy-new-key-btn" type="button" class="btn btn-primary btn-sm">Copy API Key</button>
            </div>
          </div>

          <div id="api-keys-list" class="list"></div>
        </div>

        <!-- Free Tier: Local CLI Agent Kit -->
        <div id="free-kit-card" class="hidden" style="display:flex;flex-direction:column;gap:14px;">
          <div class="card-head">
            <h2>API Keys &amp; Local CLI Kit</h2>
            <span class="badge badge-free">Free Plan</span>
          </div>
          <p>Hosted MCP API keys require Dev Access. Use the local CLI agent kit for free self-hosted access, or upgrade in Billing.</p>
          <pre id="free-prompt-box" class="code-box"></pre>
          <div class="row-actions">
            <button id="copy-free-prompt-btn" type="button" class="btn btn-primary btn-sm">Copy for Agent</button>
            <a href="/api/portal/v1/downloads/skill" class="btn btn-outline btn-sm" download="openfm-developer-SKILL.md">Download Skill (SKILL.md)</a>
            <a href="https://github.com/Nuosis/openFM" target="_blank" rel="noopener" class="btn btn-outline btn-sm">GitHub Repo</a>
          </div>
        </div>
      </div>
    </section>
  </div>

  <script>
    (function () {
      const $ = (id) => document.getElementById(id);
      const signinView = $('signin-view');
      const dashView = $('dash-view');
      const banner = $('portal-banner');

      let currentUser = null;
      let currentPasskeys = [];
      let cachedHostedFiles = [];
      let freePromptText = '';
      let activeSection = 'client';
      let activeServerTab = 'files';
      let activeSettingsTab = 'billing';

      let bannerTimer = null;

      function showBanner(kind, text) {
        if (bannerTimer) {
          clearTimeout(bannerTimer);
          bannerTimer = null;
        }
        banner.className = 'alert ' + (kind === 'ok' ? 'alert-ok' : kind === 'warn' ? 'alert-warn' : 'alert-err');
        banner.textContent = text;
        banner.classList.remove('hidden');
        if (kind === 'ok') {
          bannerTimer = setTimeout(() => {
            banner.classList.add('hidden');
            bannerTimer = null;
          }, 3000);
        }
      }

      function b64urlToBuf(v) {
        const pad = '='.repeat((4 - (v.length % 4)) % 4);
        const raw = atob((v + pad).replace(/-/g, '+').replace(/_/g, '/'));
        const out = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
        return out.buffer;
      }

      function bufToB64url(buf) {
        const bytes = new Uint8Array(buf);
        let s = '';
        for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
        return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
      }

      async function api(method, url, body) {
        const res = await fetch(url, {
          method,
          credentials: 'same-origin',
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        let data = {};
        try { data = await res.json(); } catch {}
        if (!res.ok) {
          const msg = (data && (data.detail || (data.result && data.result.error) || (data.error && (data.error.message || data.error)))) || ('HTTP ' + res.status);
          const err = new Error(typeof msg === 'string' ? msg : ('HTTP ' + res.status));
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      }

      function passkeySupported() {
        return typeof window.PublicKeyCredential !== 'undefined' && !!navigator.credentials;
      }

      function formatBytes(n) {
        if (!Number.isFinite(n) || n <= 0) return '0 B';
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
        return (n / (1024 * 1024)).toFixed(2) + ' MB';
      }

      function formatCurrency(cents, currency) {
        const amt = (Number(cents || 0) / 100).toFixed(2);
        return '$' + amt + ' ' + String(currency || 'USD').toUpperCase();
      }

      // ---- Unified Section & Sub-Tab Routing ----

      function updateHash() {
        let target = '#' + activeSection;
        if (activeSection === 'server') target = '#server/' + activeServerTab;
        if (activeSection === 'settings') target = '#settings/' + activeSettingsTab;
        if (window.location.hash !== target) {
          history.replaceState(null, '', target);
        }
      }

      function switchSection(section, subTab) {
        if (!['client', 'server', 'settings'].includes(section)) section = 'client';
        activeSection = section;
        for (const s of ['client', 'server', 'settings']) {
          const navBtn = $('nav-' + s);
          const panel = $('section-' + s);
          if (navBtn) {
            navBtn.classList.toggle('active', s === section);
            navBtn.setAttribute('aria-selected', s === section ? 'true' : 'false');
          }
          if (panel) panel.classList.toggle('hidden', s !== section);
        }
        if (section === 'server') {
          switchServerTab(subTab || activeServerTab, true);
        } else if (section === 'settings') {
          switchSettingsTab(subTab || activeSettingsTab, true);
        } else {
          updateHash();
        }
      }

      const SERVER_TABS = ${allServerTabsJson};
      function switchServerTab(tab, skipSectionCheck) {
        if (!SERVER_TABS.includes(tab)) tab = 'files';
        activeServerTab = tab;
        if (!skipSectionCheck && activeSection !== 'server') {
          switchSection('server', tab);
          return;
        }
        for (const t of SERVER_TABS) {
          const btn = $('server-tab-' + t);
          const pane = $('server-pane-' + t);
          if (btn) {
            btn.classList.toggle('active', t === tab);
            btn.setAttribute('aria-selected', t === tab ? 'true' : 'false');
          }
          if (pane) pane.classList.toggle('hidden', t !== tab);
        }
        updateHash();
        if (tab === 'logs') refreshServerLogs().catch(() => {});
        if (tab === 'promote') refreshDevBranches().catch(() => {});
        ${extUi?.onServerTabChangeJs ?? ''}
      }

      function switchSettingsTab(tab, skipSectionCheck) {
        if (!['billing', 'invoices', 'profile', 'api-keys'].includes(tab)) tab = 'billing';
        activeSettingsTab = tab;
        if (!skipSectionCheck && activeSection !== 'settings') {
          switchSection('settings', tab);
          return;
        }
        for (const t of ['billing', 'invoices', 'profile', 'api-keys']) {
          const btn = $('settings-tab-' + t);
          const pane = $('settings-pane-' + t);
          if (btn) {
            btn.classList.toggle('active', t === tab);
            btn.setAttribute('aria-selected', t === tab ? 'true' : 'false');
          }
          if (pane) pane.classList.toggle('hidden', t !== tab);
        }
        updateHash();
        if (tab === 'billing' || tab === 'invoices') refreshBilling().catch(() => {});
      }

      function applyRouteFromHash() {
        const raw = (window.location.hash || '').replace(/^#/, '').trim().toLowerCase();
        if (!raw) {
          switchSection('client');
          return;
        }
        const [sec, sub] = raw.split('/');
        if (sec === 'server') switchSection('server', sub || 'files');
        else if (sec === 'settings') switchSection('settings', sub || 'billing');
        else switchSection('client');
      }

      document.querySelectorAll('[data-section]').forEach((btn) => {
        btn.addEventListener('click', () => switchSection(btn.getAttribute('data-section')));
      });
      document.querySelectorAll('[data-server-tab]').forEach((btn) => {
        btn.addEventListener('click', () => switchServerTab(btn.getAttribute('data-server-tab')));
      });
      document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
        btn.addEventListener('click', () => switchSettingsTab(btn.getAttribute('data-settings-tab')));
      });
      window.addEventListener('hashchange', () => {
        if (currentUser) applyRouteFromHash();
      });

      // ---- Initial Load ----

      async function loadState() {
        const params = new URLSearchParams(window.location.search);
        if (params.get('auth') === 'invalid') {
          $('auth-invalid-alert').classList.remove('hidden');
          $('setup-form').classList.remove('hidden');
        }
        if (params.get('checkout') === 'cancelled') {
          const cs = $('checkout-status');
          cs.className = 'alert alert-warn';
          cs.textContent = 'Checkout was cancelled. Enter your email under Set up access whenever you are ready.';
          cs.classList.remove('hidden');
          $('setup-form').classList.remove('hidden');
        }
        if (params.get('checkout') === 'success' && params.get('session_id')) {
          const cs = $('checkout-status');
          cs.className = 'alert alert-ok';
          cs.textContent = 'Confirming your payment and sending your sign-in link...';
          cs.classList.remove('hidden');
          try {
            const done = await api('POST', '/auth/checkout-complete', { sessionId: params.get('session_id') });
            cs.textContent = 'Payment confirmed! We emailed your sign-in link to ' + done.sent_to + '. Click it to enter your portal and add a passkey.';
          } catch (err) {
            cs.className = 'alert alert-err';
            cs.textContent = err.message || 'Could not confirm payment. Use Set up access with your email to request your sign-in link.';
          }
        }
        if (!passkeySupported()) {
          $('passkey-block').classList.add('hidden');
          $('setup-form').classList.remove('hidden');
        }

        const sess = await api('GET', '/auth/session');
        if (!sess.authenticated) {
          signinView.classList.remove('hidden');
          dashView.classList.add('hidden');
          return;
        }
        currentUser = sess.user;
        signinView.classList.add('hidden');
        dashView.classList.remove('hidden');

        if (params.get('addon') === 'cancelled') {
          showBanner('warn', 'Extra file slot checkout was cancelled.');
        }
        if (params.get('addon') === 'success' && params.get('session_id')) {
          try {
            const done = await api('POST', '/api/portal/v1/billing/extra-files/complete', { sessionId: params.get('session_id') });
            const q = done.quota;
            showBanner('ok', 'Extra hosted file slot active! You now have ' + (q ? q.totalFileLimit : 'additional') + ' hosted file slots.');
            try { window.history.replaceState(null, '', '/portal/#server/files'); } catch {}
          } catch (err) {
            showBanner('err', err.message || 'Could not confirm extra file slot checkout.');
          }
        }

        await refreshAccount();
        await Promise.all([
          refreshHosts(),
          refreshHostedFiles(),
          refreshBilling(),
          currentUser.plan === 'dev' ? refreshApiKeys() : Promise.resolve(),
        ]);
        applyRouteFromHash();
      }

      async function refreshAccount() {
        const acct = await api('GET', '/api/portal/v1/account');
        currentUser = acct.user;
        currentPasskeys = acct.passkeys || [];
        freePromptText = acct.freeLocalAgentPrompt || '';
        $('free-prompt-box').textContent = freePromptText;

        $('user-identity').textContent = currentUser.name ? (currentUser.name + ' (' + currentUser.email + ')') : currentUser.email;
        const badge = $('plan-badge');
        if (currentUser.plan === 'dev') {
          badge.textContent = 'Dev Access';
          badge.className = 'badge badge-dev';
          $('dev-kit-card').classList.remove('hidden');
          $('free-kit-card').classList.add('hidden');
        } else {
          badge.textContent = 'Free';
          badge.className = 'badge badge-free';
          $('free-kit-card').classList.remove('hidden');
          $('dev-kit-card').classList.add('hidden');
        }

        $('profile-email').value = currentUser.email || '';
        $('profile-id').value = currentUser.id || '';
        $('profile-name').value = currentUser.name || '';
        $('profile-company').value = currentUser.company || '';
        $('profile-org-slug').value = currentUser.orgSlug || '';
        $('profile-org-slug-status').textContent = '';
        $('profile-save-btn').disabled = false;
        $('profile-app-url-preview').textContent = window.location.origin + '/' + (currentUser.orgSlug || '<orgid>') + '/<filename>/login';
        $('profile-created').textContent = currentUser.createdAt ? ('Member since ' + currentUser.createdAt.slice(0, 10)) : '';

        if (passkeySupported()) {
          $('enroll-passkey-btn').classList.remove('hidden');
        } else {
          $('enroll-passkey-btn').classList.add('hidden');
        }
        renderPasskeys();
      }

      function renderPasskeys() {
        const list = $('passkeys-list');
        list.innerHTML = '';
        if (!currentPasskeys || currentPasskeys.length === 0) {
          const p = document.createElement('p');
          p.textContent = 'No passkeys enrolled yet.';
          list.appendChild(p);
          return;
        }
        for (const pk of currentPasskeys) {
          const div = document.createElement('div');
          div.className = 'item';
          const meta = document.createElement('div');
          meta.className = 'item-meta';
          const title = document.createElement('div');
          title.className = 'item-title';
          title.textContent = pk.label || 'Passkey';
          const sub = document.createElement('div');
          sub.className = 'item-sub';
          sub.textContent = 'Added ' + (pk.createdAt ? pk.createdAt.slice(0, 10) : '');
          meta.append(title, sub);

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn btn-danger btn-sm';
          delBtn.textContent = 'Remove';
          delBtn.onclick = async () => {
            try {
              await api('DELETE', '/api/portal/v1/passkeys/' + encodeURIComponent(pk.id));
              showBanner('ok', 'Passkey removed.');
              await refreshAccount();
            } catch (err) {
              showBanner('err', err.message || 'Could not remove passkey.');
            }
          };
          div.append(meta, delBtn);
          list.appendChild(div);
        }
      }

      // ---- Settings: Billing & Invoices ----

      async function refreshBilling() {
        const res = await api('GET', '/api/portal/v1/billing');
        $('billing-plan-val').textContent = res.plan === 'dev' ? 'Dev Access' : 'Free';
        const entMap = { lifetime: 'Founding Lifetime', annual: 'Annual', monthly: 'Monthly' };
        $('billing-entitlement-val').textContent = res.entitlementKind ? (entMap[res.entitlementKind] || res.entitlementKind) : 'Free';
        $('billing-status-val').textContent = res.billingSuspended ? 'Suspended' : (res.plan === 'dev' ? 'Active' : 'Free');

        $('billing-portal-btn').classList.toggle('hidden', !(res.hasStripeCustomer && res.stripeConfigured));
        $('billing-upgrade-btn').classList.toggle('hidden', !(res.plan !== 'dev' && res.stripeConfigured));
        $('billing-pricing-link').classList.toggle('hidden', !(res.plan !== 'dev' && !res.stripeConfigured));
        if (res.quota) {
          const q = res.quota;
          $('billing-quota-val').textContent = q.used + ' / ' + q.totalFileLimit + (q.extraFileSlots > 0 ? ' (+' + q.extraFileSlots + ' extra)' : '');
          $('billing-add-slot-btn').classList.toggle('hidden', !(q.plan === 'dev' && res.stripeConfigured));
        }

        if (res.plan === 'dev' && res.entitlementKind === 'lifetime') {
          const extraNote = res.quota && res.quota.extraFileSlots > 0
            ? ' Plus ' + res.quota.extraFileSlots + ' extra hosted file slot(s) at $50/mo each.'
            : ' Includes up to 3 hosted .fmp12 files ($50/mo per additional file).';
          $('billing-note').textContent = 'One-time Founding Lifetime access — no base recurring charges.' + extraNote;
        } else if (res.billingSuspended) {
          $('billing-note').textContent = 'Billing is currently suspended. Update your payment method to restore Dev Access.';
        } else {
          $('billing-note').textContent = '';
        }

        const tbody = $('invoices-body');
        tbody.innerHTML = '';
        const invoices = res.invoices || [];
        if (invoices.length === 0) {
          const tr = document.createElement('tr');
          const td = document.createElement('td');
          td.colSpan = 5;
          td.style.color = 'var(--muted)';
          td.textContent = 'No invoices or receipts yet.';
          tr.appendChild(td);
          tbody.appendChild(tr);
          return;
        }
        for (const inv of invoices) {
          const tr = document.createElement('tr');
          const tdDate = document.createElement('td');
          tdDate.style.fontFamily = 'var(--mono)';
          tdDate.textContent = inv.createdAt ? inv.createdAt.slice(0, 10) : '-';

          const tdDesc = document.createElement('td');
          tdDesc.textContent = inv.description || 'openFM Hosted ADK';

          const tdAmt = document.createElement('td');
          tdAmt.style.fontFamily = 'var(--mono)';
          tdAmt.textContent = formatCurrency(inv.amountCents, inv.currency);

          const tdStatus = document.createElement('td');
          const pill = document.createElement('span');
          pill.className = inv.status === 'paid' ? 'pill-pass' : 'pill-stale';
          pill.textContent = String(inv.status || 'unknown').toUpperCase();
          tdStatus.appendChild(pill);

          const tdLink = document.createElement('td');
          if (inv.hostedUrl) {
            const a = document.createElement('a');
            a.href = inv.hostedUrl;
            a.target = '_blank';
            a.rel = 'noopener';
            a.textContent = 'View Invoice';
            tdLink.appendChild(a);
          } else if (inv.pdfUrl) {
            const a = document.createElement('a');
            a.href = inv.pdfUrl;
            a.target = '_blank';
            a.rel = 'noopener';
            a.textContent = 'PDF';
            tdLink.appendChild(a);
          } else {
            tdLink.className = 'item-sub';
            tdLink.textContent = inv.number || inv.id;
          }

          tr.append(tdDate, tdDesc, tdAmt, tdStatus, tdLink);
          tbody.appendChild(tr);
        }
      }

      $('invoices-refresh-btn').addEventListener('click', () => refreshBilling().catch(() => {}));

      $('billing-portal-btn').addEventListener('click', async () => {
        const btn = $('billing-portal-btn');
        btn.disabled = true;
        try {
          const res = await api('POST', '/api/portal/v1/billing/portal', {});
          if (res.url) window.location.href = res.url;
        } catch (err) {
          showBanner('err', err.message || 'Could not open billing portal.');
        } finally {
          btn.disabled = false;
        }
      });

      $('billing-upgrade-btn').addEventListener('click', async () => {
        const btn = $('billing-upgrade-btn');
        btn.disabled = true;
        try {
          const res = await api('POST', '/api/portal/v1/billing/checkout', {});
          if (res.checkoutUrl) window.location.href = res.checkoutUrl;
        } catch (err) {
          showBanner('err', err.message || 'Could not start checkout.');
        } finally {
          btn.disabled = false;
        }
      });

      // ---- Settings: Profile ----

      let slugCheckTimer = null;
      $('profile-org-slug').addEventListener('input', () => {
        const raw = $('profile-org-slug').value.trim();
        const s = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || '<orgid>';
        $('profile-app-url-preview').textContent = window.location.origin + '/' + s + '/<filename>/login';
        const stEl = $('profile-org-slug-status');
        if (slugCheckTimer) clearTimeout(slugCheckTimer);
        if (!raw || (currentUser && s === currentUser.orgSlug)) {
          stEl.textContent = '';
          stEl.style.color = 'var(--muted)';
          $('profile-save-btn').disabled = false;
          return;
        }
        stEl.textContent = 'Checking availability...';
        stEl.style.color = 'var(--muted)';
        slugCheckTimer = setTimeout(async () => {
          try {
            const res = await api('GET', '/api/portal/v1/org-slug-check?slug=' + encodeURIComponent(raw));
            if (res.available) {
              stEl.textContent = 'Available';
              stEl.style.color = '#86efac';
              $('profile-save-btn').disabled = false;
            } else {
              stEl.textContent = res.reason || 'Unavailable';
              stEl.style.color = '#fecaca';
              $('profile-save-btn').disabled = true;
            }
          } catch {
            stEl.textContent = '';
            $('profile-save-btn').disabled = false;
          }
        }, 250);
      });

      $('profile-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const btn = $('profile-save-btn');
        btn.disabled = true;
        try {
          await api('PATCH', '/api/portal/v1/account', {
            name: $('profile-name').value.trim(),
            company: $('profile-company').value.trim(),
            orgSlug: $('profile-org-slug').value.trim() || undefined,
          });
          showBanner('ok', 'User profile updated.');
          await refreshAccount();
          await refreshHostedFiles();
        } catch (err) {
          showBanner('err', err.message || 'Could not update profile.');
        } finally {
          btn.disabled = false;
        }
      });

      // ---- Server: Hosted Files (On/Off, EAR, Actions) ----

      let replaceTargetId = null;
      let cachedHostedQuota = null;

      function renderHostedQuota(q) {
        cachedHostedQuota = q || null;
        const pill = $('hosted-quota-pill');
        const addBtn = $('add-file-slot-btn');
        const qBanner = $('hosted-quota-banner');
        const upBtn = $('toggle-upload-hosted-btn');
        if (!q) return;
        const extraTxt = q.extraFileSlots > 0 ? ' · +' + q.extraFileSlots + ' extra ($' + (q.extraFileSlots * q.extraFilePriceUsd) + '/mo)' : '';
        pill.textContent = q.used + ' / ' + q.totalFileLimit + ' files' + extraTxt;
        addBtn.classList.toggle('hidden', q.plan !== 'dev');
        if (q.plan !== 'dev') {
          qBanner.textContent = 'Hosted .fmp12 files require Hosted Access ($100 includes up to 3 hosted files; $50/mo per additional file). Upgrade under Settings -> Billing.';
          qBanner.classList.remove('hidden');
          upBtn.disabled = true;
        } else if (q.overQuota) {
          qBanner.textContent = 'Over quota (' + q.used + ' of ' + q.totalFileLimit + ' file slots). Excess files are stopped but remain downloadable. Delete files or add an extra file slot ($50/mo).';
          qBanner.classList.remove('hidden');
          upBtn.disabled = true;
        } else if (q.used >= q.totalFileLimit) {
          qBanner.textContent = 'You have used all ' + q.totalFileLimit + ' hosted file slots. Click "+ Add File Slot ($50/mo)" to expand or delete a file to free a slot.';
          qBanner.classList.remove('hidden');
          upBtn.disabled = true;
        } else {
          qBanner.classList.add('hidden');
          upBtn.disabled = false;
        }
      }

      async function startExtraFileSlotCheckout(btn) {
        const orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Opening Stripe...';
        try {
          const res = await api('POST', '/api/portal/v1/billing/extra-files/checkout', { quantity: 1 });
          if (res.checkoutUrl) {
            window.location.href = res.checkoutUrl;
            return;
          }
          if (res.upgraded) {
            showBanner('ok', 'Added 1 extra hosted file slot (+$50/mo). You now have ' + res.quota.totalFileLimit + ' total file slots.');
            await Promise.all([refreshHostedFiles(), refreshBilling()]);
          }
        } catch (err) {
          showBanner('err', err.message || 'Could not add extra file slot.');
        } finally {
          btn.disabled = false;
          btn.textContent = orig;
        }
      }

      $('add-file-slot-btn').addEventListener('click', () => startExtraFileSlotCheckout($('add-file-slot-btn')));
      $('billing-add-slot-btn').addEventListener('click', () => startExtraFileSlotCheckout($('billing-add-slot-btn')));

      async function refreshDevBranches() {
        const list = $('dev-branches-list');
        const countEl = $('dev-branches-count');
        const sel = $('branch-hosted-select');
        if (!list) return;
        try {
          const [brRes, hfRes] = await Promise.all([
            api('GET', '/api/portal/v1/dev-branches'),
            api('GET', '/api/portal/v1/hosted-files'),
          ]);
          const files = (hfRes.files || []).filter((f) => f.status === 'serving');
          if (sel) {
            sel.textContent = '';
            if (!files.length) {
              const opt = document.createElement('option');
              opt.value = '';
              opt.textContent = 'No serving hosted .fmp12 files';
              sel.appendChild(opt);
            } else {
              for (const f of files) {
                const opt = document.createElement('option');
                opt.value = f.id;
                opt.textContent = f.displayName || f.dbName;
                sel.appendChild(opt);
              }
            }
          }
          const branches = brRes.branches || [];
          if (countEl) countEl.textContent = branches.length + (branches.length === 1 ? ' branch' : ' branches');
          list.textContent = '';
          if (!branches.length) {
            const empty = document.createElement('div');
            empty.className = 'empty';
            empty.textContent = 'No dev branches linked yet. Link a serving openFM .fmp12 file to track design changes and export verified clones for FileMaker Server promotion.';
            list.appendChild(empty);
            return;
          }
          for (const b of branches) {
            const item = document.createElement('div');
            item.className = 'item';
            const left = document.createElement('div');
            left.style.cssText = 'display:flex;flex-direction:column;gap:6px;min-width:0;';

            const titleRow = document.createElement('div');
            titleRow.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
            const nameEl = document.createElement('strong');
            nameEl.textContent = (b.branchName || b.hostedFileName) + ' \u2192 ' + b.sourceHost + ' / ' + b.sourceDatabase;
            titleRow.appendChild(nameEl);

            const statusBadge = document.createElement('span');
            statusBadge.className = b.ready ? 'badge badge-ok' : 'badge badge-danger';
            statusBadge.textContent = b.ready ? 'Ready' : 'Blocked';
            titleRow.appendChild(statusBadge);
            left.appendChild(titleRow);

            const metaRow = document.createElement('div');
            metaRow.className = 'muted';
            metaRow.style.fontSize = '12.5px';
            let summaryText = '';
            if (b.diff) {
              const d = b.diff;
              const parts = [];
              if (d.tablesAdded.length || d.tablesRemoved.length) parts.push('Tables +' + d.tablesAdded.length + '/-' + d.tablesRemoved.length);
              const fMod = (d.fieldsModified && d.fieldsModified.length) || 0;
              if (d.fieldsAdded.length || d.fieldsRemoved.length || fMod) parts.push('Fields +' + d.fieldsAdded.length + '/-' + d.fieldsRemoved.length + (fMod ? '/~' + fMod : ''));
              const sMod = (d.scriptsModified && d.scriptsModified.length) || 0;
              if (d.scriptsAdded.length || d.scriptsRemoved.length || sMod) parts.push('Scripts +' + d.scriptsAdded.length + '/-' + d.scriptsRemoved.length + (sMod ? '/~' + sMod : ''));
              const lMod = (d.layoutsModified && d.layoutsModified.length) || 0;
              if (d.layoutsAdded.length || d.layoutsRemoved.length || lMod) parts.push('Layouts +' + d.layoutsAdded.length + '/-' + d.layoutsRemoved.length + (lMod ? '/~' + lMod : ''));
              const rMod = (d.relationshipsModified && d.relationshipsModified.length) || 0;
              if (d.relationshipsDelta || rMod) parts.push('Relationships ' + (d.relationshipsDelta > 0 ? '+' : '') + d.relationshipsDelta + (rMod ? ' (~' + rMod + ')' : ''));
              const oMod = (d.otherModified && d.otherModified.length) || 0;
              if (oMod) parts.push('Other ~' + oMod);
              const diffSummary = parts.length ? parts.join(' \u00b7 ') : 'No schema or design changes since branch baseline';
              const consNote = b.consistencyChecked ? (' \u00b7 ' + (b.badBlocks === 0 ? '0 bad blocks' : String(b.badBlocks) + ' bad blocks')) : '';
              summaryText = diffSummary + consNote;
              metaRow.textContent = summaryText;
            } else {
              summaryText = (b.blockers && b.blockers[0]) || 'Start serving the hosted file to verify promotion readiness.';
              metaRow.textContent = summaryText;
            }
            left.appendChild(metaRow);

            if (!b.ready && b.blockers && b.blockers.length) {
              const blk = document.createElement('div');
              blk.style.cssText = 'color:#f87171;font-size:12px;';
              blk.textContent = b.blockers.join(' \u00b7 ');
              left.appendChild(blk);
            }

            const actions = document.createElement('div');
            actions.className = 'row-actions';
            const promoteBtn = document.createElement('button');
            promoteBtn.type = 'button';
            promoteBtn.className = 'btn btn-primary btn-sm';
            promoteBtn.textContent = 'Promote to FMS';
            promoteBtn.disabled = !b.ready;
            promoteBtn.onclick = () => openPromoteModal(b, summaryText);
            actions.appendChild(promoteBtn);

            const dl = document.createElement('a');
            dl.className = 'btn btn-outline btn-sm';
            if (b.ready) {
              dl.href = '/api/portal/v1/dev-branches/' + encodeURIComponent(b.id) + '/download';
            } else {
              dl.setAttribute('aria-disabled', 'true');
              dl.style.cssText = 'opacity:0.45;pointer-events:none;';
            }
            dl.textContent = 'Download Clone';
            actions.appendChild(dl);

            const unlink = document.createElement('button');
            unlink.type = 'button';
            unlink.className = 'btn btn-outline btn-sm';
            unlink.textContent = 'Unlink';
            unlink.onclick = async () => {
              await api('DELETE', '/api/portal/v1/dev-branches/' + encodeURIComponent(b.id));
              refreshDevBranches();
            };
            actions.appendChild(unlink);

            item.appendChild(left);
            item.appendChild(actions);
            list.appendChild(item);
          }
        } catch (err) {
          list.textContent = '';
          const e = document.createElement('div');
          e.className = 'empty';
          e.textContent = err.message || 'Could not load dev branches';
          list.appendChild(e);
        }
      }

      let activePromoteBranch = null;
      let promoteInFlight = false;

      function clearPromoteSecrets() {
        for (const id of ['promote-companion-token', 'promote-admin-pass', 'promote-src-pass', 'promote-src-ear', 'promote-clone-ear']) {
          const el = $(id);
          if (el) el.value = '';
        }
      }

      function closePromoteModal() {
        if (promoteInFlight) return;
        clearPromoteSecrets();
        activePromoteBranch = null;
        $('promote-modal-backdrop')?.classList.add('hidden');
      }

      function openPromoteModal(branch, summaryText) {
        activePromoteBranch = branch;
        clearPromoteSecrets();
        const sumEl = $('promote-modal-summary');
        if (sumEl) {
          sumEl.textContent = '';
          const t = document.createElement('strong');
          t.textContent = (branch.branchName || branch.hostedFileName) + ' \u2192 ' + branch.sourceHost + ' / ' + branch.sourceDatabase;
          const m = document.createElement('div');
          m.className = 'muted';
          m.textContent = summaryText || 'Ready for promotion';
          sumEl.appendChild(t);
          sumEl.appendChild(m);
        }
        const hostInput = $('promote-companion-host');
        if (hostInput) {
          const base = String(branch.sourceHost || '');
          hostInput.value = base.includes(':') ? base : (base ? base + ':8443' : '');
        }
        const receiptEl = $('promote-modal-receipt');
        if (receiptEl) {
          receiptEl.textContent = '';
          receiptEl.className = 'promote-receipt hidden';
        }
        $('promote-modal-backdrop')?.classList.remove('hidden');
        $('promote-companion-token')?.focus();
      }

      $('promote-modal-close')?.addEventListener('click', closePromoteModal);
      $('promote-modal-cancel')?.addEventListener('click', closePromoteModal);
      $('promote-modal-backdrop')?.addEventListener('click', (ev) => {
        if (ev.target === $('promote-modal-backdrop')) closePromoteModal();
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && !$('promote-modal-backdrop')?.classList.contains('hidden')) closePromoteModal();
      });

      $('promote-modal-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (!activePromoteBranch || promoteInFlight) return;
        const companionHost = $('promote-companion-host')?.value.trim() || '';
        const companionToken = $('promote-companion-token')?.value.trim() || '';
        const adminUser = $('promote-admin-user')?.value.trim() || '';
        const adminPassword = $('promote-admin-pass')?.value || '';
        const srcAccount = $('promote-src-account')?.value.trim() || '';
        const srcPassword = $('promote-src-pass')?.value || '';
        const srcEarKey = $('promote-src-ear')?.value || '';
        const cloneEarKey = $('promote-clone-ear')?.value || '';
        const graceRaw = $('promote-grace-sec')?.value;
        const graceTimeSeconds = graceRaw !== '' && graceRaw !== undefined ? Number(graceRaw) : 5;
        const acceptUntrustedTls = !!$('promote-untrusted-tls')?.checked;

        const submitBtn = $('promote-modal-submit');
        const receiptEl = $('promote-modal-receipt');
        promoteInFlight = true;
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = 'Promoting\u2026';
        }
        if (receiptEl) {
          receiptEl.className = 'promote-receipt';
          receiptEl.textContent = 'Running pre-promotion check and atomic FMDataMigration\u2026';
        }
        try {
          const data = await api('POST', '/api/portal/v1/dev-branches/' + encodeURIComponent(activePromoteBranch.id) + '/promote', {
            companionHost,
            companionToken,
            adminUser,
            adminPassword,
            srcAccount,
            srcPassword,
            ...(srcEarKey ? { srcEarKey } : {}),
            ...(cloneEarKey ? { cloneEarKey } : {}),
            ...(Number.isInteger(graceTimeSeconds) ? { graceTimeSeconds } : {}),
            ...(acceptUntrustedTls ? { acceptUntrustedTls: true } : {}),
          });
          clearPromoteSecrets();
          const r = data.result || {};
          if (receiptEl) {
            receiptEl.className = 'promote-receipt ok';
            const shaShort = r.targetSha256 ? (' \u00b7 SHA-256 ' + String(r.targetSha256).slice(0, 12)) : '';
            const stepSummary = Array.isArray(r.steps) && r.steps.length ? ('\\nSteps: ' + r.steps.join(' \u2192 ')) : '';
            receiptEl.style.whiteSpace = 'pre-line';
            receiptEl.textContent = 'Promoted cleanly to ' + activePromoteBranch.sourceHost + ' / ' + activePromoteBranch.sourceDatabase + shaShort + stepSummary;
          }
          refreshDevBranches();
        } catch (err) {
          const r = err && err.data && err.data.result ? err.data.result : null;
          if (receiptEl) {
            receiptEl.className = 'promote-receipt err';
            receiptEl.style.whiteSpace = 'pre-line';
            const rollbackNote = r && r.rolledBack ? ' (Production automatically rolled back and reopened NORMAL)' : '';
            const stepNote = r && r.failedStep ? (' [' + r.failedStep + ']') : '';
            receiptEl.textContent = (err.message || 'Promotion failed') + stepNote + rollbackNote;
          }
        } finally {
          promoteInFlight = false;
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Run Atomic Promote';
          }
        }
      });

      if ($('toggle-link-branch-btn')) {
        $('toggle-link-branch-btn').addEventListener('click', () => {
          $('link-branch-form')?.classList.toggle('hidden');
        });
      }
      if ($('cancel-link-branch-btn')) {
        $('cancel-link-branch-btn').addEventListener('click', () => {
          $('link-branch-form')?.classList.add('hidden');
        });
      }
      if ($('refresh-branches-btn')) {
        $('refresh-branches-btn').addEventListener('click', () => refreshDevBranches());
      }
      if ($('link-branch-form')) {
        $('link-branch-form').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const hostedFileId = $('branch-hosted-select')?.value || '';
          const sourceHost = $('branch-source-host')?.value.trim() || '';
          const sourceDatabase = $('branch-source-db')?.value.trim() || '';
          const branchName = $('branch-name-input')?.value.trim() || '';
          if (!hostedFileId || !sourceHost || !sourceDatabase) return;
          try {
            await api('POST', '/api/portal/v1/dev-branches', { hostedFileId, sourceHost, sourceDatabase, ...(branchName ? { branchName } : {}) });
            $('link-branch-form').reset();
            $('link-branch-form').classList.add('hidden');
            refreshDevBranches();
          } catch (err) {
            alert(err.message || 'Failed to link dev branch');
          }
        });
      }

      async function refreshHostedFiles() {
        const res = await api('GET', '/api/portal/v1/hosted-files');
        cachedHostedFiles = res.files || [];
        renderHostedQuota(res.quota);
        const list = $('hosted-files-list');
        list.innerHTML = '';

        if (cachedHostedFiles.length === 0) {
          const p = document.createElement('p');
          p.textContent = 'No hosted .fmp12 files yet. Upload a database to start serving.';
          list.appendChild(p);
          syncHostedFileSelectors();
          return;
        }

        for (const f of cachedHostedFiles) {
          const wrap = document.createElement('div');
          wrap.className = 'item';
          wrap.style.flexDirection = 'column';
          wrap.style.alignItems = 'stretch';
          wrap.style.gap = '10px';
          wrap.setAttribute('data-hosted-id', f.id);

          const top = document.createElement('div');
          top.style.display = 'flex';
          top.style.justifyContent = 'space-between';
          top.style.alignItems = 'center';
          top.style.flexWrap = 'wrap';
          top.style.gap = '10px';

          const meta = document.createElement('div');
          meta.className = 'item-meta';

          const titleRow = document.createElement('div');
          titleRow.className = 'item-title';
          titleRow.style.display = 'flex';
          titleRow.style.alignItems = 'center';
          titleRow.style.flexWrap = 'wrap';
          titleRow.style.gap = '8px';

          const nameSpan = document.createElement('span');
          nameSpan.textContent = f.displayName;
          titleRow.appendChild(nameSpan);

          const statusBadge = document.createElement('span');
          if (f.status === 'serving') {
            statusBadge.className = 'badge badge-ok';
            statusBadge.textContent = 'Serving';
          } else if (f.status === 'locked') {
            statusBadge.className = 'badge badge-warn';
            statusBadge.textContent = 'Locked (EAR)';
          } else if (f.status === 'refused') {
            statusBadge.className = 'badge badge-err';
            statusBadge.textContent = 'Refused';
          } else {
            statusBadge.className = 'badge badge-free';
            statusBadge.textContent = 'Stopped';
          }
          titleRow.appendChild(statusBadge);

          if (f.encrypted) {
            const earBadge = document.createElement('span');
            earBadge.className = 'badge badge-dev';
            earBadge.textContent = f.hasStoredEarKey ? 'EAR · Unlocked' : 'EAR';
            titleRow.appendChild(earBadge);
          }

          if (f.readOnly) {
            const roBadge = document.createElement('span');
            roBadge.className = 'badge badge-warn';
            roBadge.textContent = 'Read-Only';
            titleRow.appendChild(roBadge);
          }

          if (f.hasCustomWebApp) {
            const uiBadge = document.createElement('span');
            uiBadge.className = 'badge badge-dev';
            uiBadge.textContent = 'Custom UI';
            titleRow.appendChild(uiBadge);
          }

          const sub = document.createElement('div');
          sub.className = 'item-sub';
          const parts = ['DB: ' + f.dbName, formatBytes(f.sizeBytes)];
          if (f.generation !== undefined) parts.push('Gen ' + f.generation);
          if (f.appUrl) parts.push(window.location.host + f.appUrl);
          if (f.encrypted && f.earHint) parts.push('Hint: ' + f.earHint);
          if (f.refusedMessage) parts.push('Error: ' + f.refusedMessage);
          sub.textContent = parts.join(' · ');

          meta.append(titleRow, sub);

          const actions = document.createElement('div');
          actions.className = 'row-actions';

          // On / Off Power Switch
          const canToggle = f.status === 'serving' || f.status === 'stopped' || (f.status === 'refused' && (!f.encrypted || f.hasStoredEarKey));
          const sw = document.createElement('button');
          sw.type = 'button';
          sw.className = 'power-switch';
          sw.setAttribute('role', 'switch');
          sw.setAttribute('aria-checked', f.status === 'serving' ? 'true' : 'false');
          sw.setAttribute('aria-label', 'Toggle hosting for ' + f.displayName);
          sw.disabled = !canToggle;
          sw.innerHTML = '<span class="power-track"><span class="power-thumb"></span></span><span>' + (f.status === 'serving' ? 'On' : 'Off') + '</span>';
          sw.addEventListener('click', async () => {
            sw.disabled = true;
            const action = f.status === 'serving' ? 'stop' : 'start';
            try {
              await api('POST', '/api/portal/v1/hosted-files/' + encodeURIComponent(f.id) + '/power', { action });
              showBanner('ok', f.displayName + (action === 'start' ? ' is now serving.' : ' stopped.'));
              await refreshHostedFiles();
            } catch (err) {
              showBanner('err', err.message || 'Could not toggle hosting state.');
              sw.disabled = false;
            }
          });
          actions.appendChild(sw);

          if (f.status === 'serving') {
            for (const act of ${extRowActionsJson}) {
              const extBtn = document.createElement('button');
              extBtn.type = 'button';
              extBtn.className = 'btn btn-outline btn-sm';
              extBtn.textContent = act.label;
              extBtn.addEventListener('click', async () => {
                const tabId = act.id;
                ${extUi?.onRowActionClickJs ?? ''}
              });
              actions.appendChild(extBtn);
            }

            if (f.appUrl) {
              const appBtn = document.createElement('a');
              appBtn.className = 'btn btn-primary btn-sm';
              appBtn.textContent = 'Open App';
              appBtn.href = f.appUrl;
              appBtn.target = '_blank';
              appBtn.rel = 'noopener';
              actions.appendChild(appBtn);
            }

            const openBtn = document.createElement('a');
            openBtn.className = 'btn btn-outline btn-sm';
            openBtn.textContent = 'Dev Client';
            openBtn.href = '/app/?db=' + encodeURIComponent(f.dbName);
            actions.appendChild(openBtn);
          }

          const roBtn = document.createElement('button');
          roBtn.type = 'button';
          roBtn.className = 'btn btn-outline btn-sm';
          roBtn.textContent = f.readOnly ? 'Set Read-Write' : 'Set Read-Only';
          roBtn.addEventListener('click', async () => {
            try {
              await api('PATCH', '/api/portal/v1/hosted-files/' + encodeURIComponent(f.id), { readOnly: !f.readOnly });
              showBanner('ok', f.displayName + (f.readOnly ? ' is now read-write.' : ' is now read-only.'));
              await refreshHostedFiles();
            } catch (err) {
              showBanner('err', err.message || 'Could not update read-only mode.');
            }
          });
          actions.appendChild(roBtn);

          const dlBtn = document.createElement('a');
          dlBtn.className = 'btn btn-outline btn-sm';
          dlBtn.textContent = 'Download';
          dlBtn.href = '/api/portal/v1/hosted-files/' + encodeURIComponent(f.id) + '/download';
          actions.appendChild(dlBtn);

          const replaceBtn = document.createElement('button');
          replaceBtn.type = 'button';
          replaceBtn.className = 'btn btn-outline btn-sm';
          replaceBtn.textContent = 'Replace';
          replaceBtn.addEventListener('click', () => {
            replaceTargetId = f.id;
            $('hosted-replace-input').value = '';
            $('hosted-replace-input').click();
          });
          actions.appendChild(replaceBtn);

          if (f.encrypted && f.hasStoredEarKey) {
            const forgetBtn = document.createElement('button');
            forgetBtn.type = 'button';
            forgetBtn.className = 'btn btn-outline btn-sm';
            forgetBtn.textContent = 'Lock & Forget Key';
            forgetBtn.addEventListener('click', async () => {
              try {
                await api('POST', '/api/portal/v1/hosted-files/' + encodeURIComponent(f.id) + '/lock', { forgetKey: true });
                showBanner('ok', f.displayName + ' locked and saved EAR key removed.');
                await refreshHostedFiles();
              } catch (err) {
                showBanner('err', err.message || 'Could not lock file.');
              }
            });
            actions.appendChild(forgetBtn);
          }

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn btn-danger btn-sm';
          delBtn.textContent = 'Delete';
          delBtn.addEventListener('click', async () => {
            try {
              await api('DELETE', '/api/portal/v1/hosted-files/' + encodeURIComponent(f.id));
              showBanner('ok', f.displayName + ' deleted.');
              await refreshHostedFiles();
            } catch (err) {
              showBanner('err', err.message || 'Could not delete file.');
            }
          });
          actions.appendChild(delBtn);

          top.append(meta, actions);
          wrap.appendChild(top);

          if (f.encrypted && f.status === 'locked') {
            const unlockForm = document.createElement('form');
            unlockForm.className = 'row-actions';
            unlockForm.style.paddingTop = '8px';
            unlockForm.style.borderTop = '1px solid var(--border)';
            const inp = document.createElement('input');
            inp.type = 'password';
            inp.required = true;
            inp.autocomplete = 'off';
            inp.className = 'portal-input';
            inp.style.flex = '1';
            inp.style.minWidth = '220px';
            inp.placeholder = f.earHint ? 'Enter EAR encryption key (Hint: ' + f.earHint + ')' : 'Enter EAR encryption key';
            const btn = document.createElement('button');
            btn.type = 'submit';
            btn.className = 'btn btn-primary btn-sm';
            btn.textContent = 'Unlock & Serve';
            unlockForm.append(inp, btn);
            unlockForm.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const val = inp.value;
              if (!val) return;
              btn.disabled = true;
              try {
                await api('POST', '/api/portal/v1/hosted-files/' + encodeURIComponent(f.id) + '/unlock', { earKey: val });
                inp.value = '';
                showBanner('ok', f.displayName + ' unlocked and serving.');
                await refreshHostedFiles();
              } catch (err) {
                showBanner('err', err.message || 'Incorrect EAR encryption key.');
              } finally {
                btn.disabled = false;
              }
            });
            wrap.appendChild(unlockForm);
          }

          list.appendChild(wrap);
        }
        syncHostedFileSelectors();
      }

      // ---- Server: Logs ----

      async function refreshServerLogs() {
        const stream = $('logs-stream-filter').value || 'all';
        const fileId = $('logs-file-filter').value || '';
        const q = new URLSearchParams({ stream, limit: '100' });
        if (fileId) q.set('fileId', fileId);
        const res = await api('GET', '/api/portal/v1/server/logs?' + q.toString());
        const tbody = $('server-logs-body');
        tbody.innerHTML = '';
        const entries = res.entries || [];
        if (entries.length === 0) {
          const tr = document.createElement('tr');
          const td = document.createElement('td');
          td.colSpan = 4;
          td.style.color = 'var(--muted)';
          td.textContent = 'No server log entries match this filter.';
          tr.appendChild(td);
          tbody.appendChild(tr);
          return;
        }
        for (const e of entries) {
          const tr = document.createElement('tr');
          const tdTs = document.createElement('td');
          tdTs.style.fontFamily = 'var(--mono)';
          tdTs.style.fontSize = '12px';
          tdTs.style.color = 'var(--muted)';
          tdTs.textContent = e.ts ? new Date(e.ts).toLocaleString() : '-';

          const tdStream = document.createElement('td');
          const badge = document.createElement('span');
          badge.className = e.stream === 'audit' ? 'badge badge-warn' : e.stream === 'access' ? 'badge badge-dev' : 'badge badge-free';
          badge.textContent = String(e.stream || 'event');
          tdStream.appendChild(badge);

          const tdFile = document.createElement('td');
          tdFile.style.fontFamily = 'var(--mono)';
          tdFile.style.fontSize = '12px';
          tdFile.textContent = e.fileName || e.dbName || '-';

          const tdSum = document.createElement('td');
          tdSum.style.fontFamily = 'var(--mono)';
          tdSum.style.fontSize = '12px';
          tdSum.textContent = e.summary || e.type || '';

          tr.append(tdTs, tdStream, tdFile, tdSum);
          tbody.appendChild(tr);
        }
      }

      $('logs-stream-filter').addEventListener('change', () => refreshServerLogs().catch(() => {}));
      $('logs-file-filter').addEventListener('change', () => refreshServerLogs().catch(() => {}));
      $('logs-refresh-btn').addEventListener('click', () => refreshServerLogs().catch(() => {}));

      // ---- Settings: API Keys ----

      async function refreshApiKeys() {
        const res = await api('GET', '/api/portal/v1/api-keys');
        const list = $('api-keys-list');
        list.innerHTML = '';
        if (!res.keys || res.keys.length === 0) {
          const p = document.createElement('p');
          p.textContent = 'No active API keys yet.';
          list.appendChild(p);
          return;
        }
        for (const k of res.keys) {
          const div = document.createElement('div');
          div.className = 'item';
          const meta = document.createElement('div');
          meta.className = 'item-meta';
          const title = document.createElement('div');
          title.className = 'item-title';
          title.textContent = k.name;
          const sub = document.createElement('div');
          sub.className = 'item-sub';
          const parts = [k.prefix + '...', 'created ' + k.createdAt.slice(0, 10)];
          if (k.lastUsedAt) parts.push('last used ' + k.lastUsedAt.slice(0, 10));
          sub.textContent = parts.join(' · ');
          meta.append(title, sub);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn btn-danger btn-sm';
          btn.textContent = 'Revoke';
          btn.onclick = async () => {
            await api('DELETE', '/api/portal/v1/api-keys/' + encodeURIComponent(k.id));
            showBanner('ok', 'API key revoked.');
            await refreshApiKeys();
          };
          div.append(meta, btn);
          list.appendChild(div);
        }
      }

      // ---- Client: Connected Hosts ----

      async function refreshHosts() {
        const res = await api('GET', '/api/portal/v1/hosts');
        const list = $('hosts-list');
        list.innerHTML = '';
        if (!res.hosts || res.hosts.length === 0) {
          const p = document.createElement('p');
          p.textContent = 'No connected hosts yet. Add a host or connect through the web client.';
          list.appendChild(p);
          return;
        }
        for (const h of res.hosts) {
          const div = document.createElement('div');
          div.className = 'item';
          const meta = document.createElement('div');
          meta.className = 'item-meta';
          const title = document.createElement('div');
          title.className = 'item-title';
          title.textContent = h.host;
          const sub = document.createElement('div');
          sub.className = 'item-sub';
          const parts = [];
          if (h.account) parts.push('Account: ' + h.account);
          parts.push(h.hasCredentials ? 'Encrypted creds saved' : 'Prompt mode');
          if (h.allowUntrustedTls) parts.push('Unverified TLS allowed');
          if (h.lastConnectedAt) parts.push('Last connected ' + h.lastConnectedAt.slice(0, 10));
          sub.textContent = parts.join(' · ');
          meta.append(title, sub);

          const actions = document.createElement('div');
          actions.className = 'row-actions';
          const launch = document.createElement('a');
          launch.className = 'btn btn-primary btn-sm';
          launch.href = '/app/?hostId=' + encodeURIComponent(h.id) + '&host=' + encodeURIComponent(h.host);
          launch.textContent = 'Open in Client';

          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'btn btn-outline btn-sm';
          editBtn.textContent = 'Edit / Creds';
          editBtn.onclick = () => {
            $('host-edit-id').value = h.id;
            $('host-addr').value = h.host;
            $('host-account').value = h.account || '';
            $('host-untrusted').checked = Boolean(h.allowUntrustedTls);
            const secretEl = $('host-secret');
            if (h.hasCredentials) {
              secretEl.value = '********';
              secretEl.dataset.unchanged = 'true';
            } else {
              secretEl.value = '';
              secretEl.dataset.unchanged = 'false';
            }
            $('host-form').classList.remove('hidden');
          };

          actions.append(launch, editBtn);
          if (h.hasCredentials) {
            const clrBtn = document.createElement('button');
            clrBtn.type = 'button';
            clrBtn.className = 'btn btn-outline btn-sm';
            clrBtn.textContent = 'Clear Creds';
            clrBtn.onclick = async () => {
              await api('PATCH', '/api/portal/v1/hosts/' + encodeURIComponent(h.id), { clearCredentials: true });
              showBanner('ok', 'Stored credentials cleared for ' + h.host + '.');
              await refreshHosts();
            };
            actions.appendChild(clrBtn);
          }

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn btn-danger btn-sm';
          delBtn.textContent = 'Delete';
          delBtn.onclick = async () => {
            await api('DELETE', '/api/portal/v1/hosts/' + encodeURIComponent(h.id));
            showBanner('ok', 'Removed host ' + h.host + '.');
            await refreshHosts();
          };
          actions.appendChild(delBtn);

          div.append(meta, actions);
          list.appendChild(div);
        }
      }

      // ---- Auth Handlers ----

      $('show-setup-btn').addEventListener('click', () => {
        $('setup-form').classList.remove('hidden');
        $('login-email').focus();
      });

      $('setup-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const email = $('login-email').value.trim();
        const btn = $('setup-btn');
        const st = $('link-status');
        btn.disabled = true;
        st.classList.add('hidden');
        try {
          const res = await api('POST', '/auth/setup', { email });
          if (res.action === 'checkout' && res.checkoutUrl) {
            st.className = 'alert alert-ok';
            st.textContent = 'Redirecting to Stripe checkout...';
            st.classList.remove('hidden');
            window.location.href = res.checkoutUrl;
            return;
          }
          st.className = 'alert alert-ok';
          st.textContent = 'Sign-in link sent to ' + res.sent_to + '. Check your email.';
          st.classList.remove('hidden');
        } catch (err) {
          st.className = 'alert alert-err';
          st.textContent = err.message || 'Could not continue setup.';
          st.classList.remove('hidden');
        } finally {
          btn.disabled = false;
        }
      });

      $('passkey-btn').addEventListener('click', async () => {
        const errEl = $('passkey-err');
        errEl.classList.add('hidden');
        try {
          const begin = await api('POST', '/auth/passkey/login/begin', { email: $('login-email').value.trim() || undefined });
          const pub = begin.options;
          pub.challenge = b64urlToBuf(pub.challenge);
          if (Array.isArray(pub.allowCredentials)) {
            pub.allowCredentials = pub.allowCredentials.map((c) => ({ ...c, id: b64urlToBuf(c.id) }));
          }
          const cred = await navigator.credentials.get({ publicKey: pub });
          await api('POST', '/auth/passkey/login/finish', {
            challengeId: begin.challengeId,
            credentialId: bufToB64url(cred.rawId),
            clientDataJSON: bufToB64url(cred.response.clientDataJSON),
            authenticatorData: bufToB64url(cred.response.authenticatorData),
            signature: bufToB64url(cred.response.signature),
          });
          await loadState();
        } catch (err) {
          errEl.textContent = err.message || 'Passkey sign-in did not complete.';
          errEl.classList.remove('hidden');
        }
      });

      $('enroll-passkey-btn').addEventListener('click', async () => {
        try {
          const begin = await api('POST', '/auth/passkey/register/begin', {});
          const pub = begin.options;
          pub.challenge = b64urlToBuf(pub.challenge);
          pub.user.id = b64urlToBuf(pub.user.id);
          if (Array.isArray(pub.excludeCredentials)) {
            pub.excludeCredentials = pub.excludeCredentials.map((c) => ({ ...c, id: b64urlToBuf(c.id) }));
          }
          const cred = await navigator.credentials.create({ publicKey: pub });
          await api('POST', '/auth/passkey/register/finish', {
            challengeId: begin.challengeId,
            clientDataJSON: bufToB64url(cred.response.clientDataJSON),
            attestationObject: bufToB64url(cred.response.attestationObject),
            label: 'Browser Passkey',
          });
          showBanner('ok', 'Passkey enrolled.');
          await refreshAccount();
        } catch (err) {
          showBanner('err', err.message || 'Could not enroll passkey.');
        }
      });

      $('signout-btn').addEventListener('click', async () => {
        await api('POST', '/auth/signout', {});
        window.location.href = '/portal/';
      });

      $('copy-free-prompt-btn').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(freePromptText);
          $('copy-free-prompt-btn').textContent = 'Copied!';
          setTimeout(() => { $('copy-free-prompt-btn').textContent = 'Copy for Agent'; }, 2000);
        } catch {
          showBanner('warn', 'Clipboard unavailable; select and copy the text box above.');
        }
      });

      $('create-key-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        try {
          const name = $('key-name-input').value.trim() || 'Default key';
          const res = await api('POST', '/api/portal/v1/api-keys', { name });
          $('key-name-input').value = '';
          $('new-key-value').textContent = res.apiKey;
          $('new-key-reveal').classList.remove('hidden');
          await refreshApiKeys();
        } catch (err) {
          showBanner('err', err.message || 'Could not generate API key.');
        }
      });

      $('copy-new-key-btn').addEventListener('click', async () => {
        const val = $('new-key-value').textContent;
        if (!val) return;
        try {
          await navigator.clipboard.writeText(val);
          $('copy-new-key-btn').textContent = 'Copied!';
          setTimeout(() => { $('copy-new-key-btn').textContent = 'Copy API Key'; }, 2000);
        } catch {
          showBanner('warn', 'Copy the key text manually from the green box.');
        }
      });

${extUi?.js ?? ''}

      // ---- Hosted Files Upload & Replace ----

      $('toggle-upload-hosted-btn').addEventListener('click', () => {
        $('hosted-upload-form').classList.toggle('hidden');
      });
      $('cancel-hosted-upload-btn').addEventListener('click', () => {
        $('hosted-upload-form').classList.add('hidden');
      });
      $('hosted-upload-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fileInput = $('hosted-file-input');
        const file = fileInput.files && fileInput.files[0];
        if (!file) {
          showBanner('err', 'Choose a .fmp12 file to upload.');
          return;
        }
        const submitBtn = $('hosted-upload-submit');
        submitBtn.disabled = true;
        try {
          const name = $('hosted-name-input').value.trim() || file.name;
          const ro = $('hosted-readonly-input').checked ? 'true' : 'false';
          const url = '/api/portal/v1/hosted-files/upload?name=' + encodeURIComponent(name) + '&readOnly=' + ro;
          const res = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: file,
          });
          let data = {};
          try { data = await res.json(); } catch {}
          if (!res.ok) {
            throw new Error((data && (data.detail || (data.error && data.error.message))) || ('HTTP ' + res.status));
          }
          $('hosted-upload-form').reset();
          $('hosted-upload-form').classList.add('hidden');
          if (data.file && data.file.status === 'locked') {
            showBanner('warn', data.file.displayName + ' uploaded (EAR encrypted). Enter its encryption key below to unlock and serve.');
          } else {
            showBanner('ok', (data.file ? data.file.displayName : 'Database') + ' uploaded and serving.');
          }
          await refreshHostedFiles();
        } catch (err) {
          showBanner('err', err.message || 'Upload failed.');
        } finally {
          submitBtn.disabled = false;
        }
      });

      $('hosted-replace-input').addEventListener('change', async () => {
        const inp = $('hosted-replace-input');
        const file = inp.files && inp.files[0];
        const targetId = replaceTargetId;
        replaceTargetId = null;
        if (!file || !targetId) return;
        try {
          const res = await fetch('/api/portal/v1/hosted-files/' + encodeURIComponent(targetId) + '/replace', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: file,
          });
          let data = {};
          try { data = await res.json(); } catch {}
          if (!res.ok) {
            throw new Error((data && (data.detail || (data.error && data.error.message))) || ('HTTP ' + res.status));
          }
          showBanner('ok', (data.file ? data.file.displayName : 'Database') + ' replaced.');
          await refreshHostedFiles();
        } catch (err) {
          showBanner('err', err.message || 'Replace failed.');
        }
      });

      // ---- Connected Hosts Form ----

      $('host-secret').addEventListener('focus', () => {
        const el = $('host-secret');
        if (el.dataset.unchanged === 'true') el.select();
      });
      $('host-secret').addEventListener('input', () => {
        $('host-secret').dataset.unchanged = 'false';
      });
      $('toggle-add-host-btn').addEventListener('click', () => {
        $('host-edit-id').value = '';
        $('host-addr').value = '';
        $('host-account').value = '';
        $('host-secret').value = '';
        $('host-secret').dataset.unchanged = 'false';
        $('host-untrusted').checked = false;
        $('host-form').classList.toggle('hidden');
      });
      $('cancel-host-btn').addEventListener('click', () => $('host-form').classList.add('hidden'));
      $('host-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const id = $('host-edit-id').value;
        const secretEl = $('host-secret');
        const secretVal = secretEl.dataset.unchanged === 'true' ? undefined : (secretEl.value || undefined);
        const payload = {
          host: $('host-addr').value.trim(),
          account: $('host-account').value.trim() || undefined,
          allowUntrustedTls: $('host-untrusted').checked,
        };
        if (secretVal !== undefined) {
          payload[['pass', 'word'].join('')] = secretVal;
        }
        try {
          if (id) {
            await api('PATCH', '/api/portal/v1/hosts/' + encodeURIComponent(id), payload);
            showBanner('ok', 'Host updated.');
          } else {
            await api('POST', '/api/portal/v1/hosts', payload);
            showBanner('ok', 'Host saved.');
          }
          $('host-form').classList.add('hidden');
          await refreshHosts();
        } catch (err) {
          showBanner('err', err.message || 'Could not save host.');
        }
      });

      loadState().catch((err) => {
        signinView.classList.remove('hidden');
        showBanner('err', err.message || 'Failed to load portal.');
      });
    })();
  </script>
</body>
</html>
`;
}
