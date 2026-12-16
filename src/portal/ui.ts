// Self-contained CIG-style dark-mode Developer Portal HTML/CSS/JS (/portal/).
// Passwordless email magic link + WebAuthn passkey sign-in, free local CLI copy-paste kit,
// paid API key + downloadable Skill/Setup kit, auto-saved hosts + optional encrypted creds,
// and one-click /app/ client launch.

export function renderPortalHtml(): string {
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

    /* CIG-style centered sign-in card */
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
    .field input, .field textarea {
      width: 100%;
      background: #07080a;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 11px 12px;
      font-size: 14px;
      font-family: inherit;
    }
    .field input:focus, .field textarea:focus { outline: 2px solid var(--accent); border-color: var(--accent); }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      border-radius: 8px;
      padding: 11px 16px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid transparent;
      text-decoration: none !important;
      transition: background 0.15s, border-color 0.15s;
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

    /* Dashboard */
    .dash-wrap { max-width: 960px; margin: 0 auto; padding: 28px 20px 64px; display: flex; flex-direction: column; gap: 20px; }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    .topbar-left { display: flex; align-items: center; gap: 14px; }
    .topbar-left img { width: 150px; height: auto; }
    .topbar-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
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

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 22px 24px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .card-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    .card h2 { margin: 0; font-size: 18px; font-weight: 600; }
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

    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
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
        <span id="user-email" style="font-size:13px;color:var(--muted);"></span>
        <button id="enroll-passkey-btn" type="button" class="btn btn-outline btn-sm hidden">Add passkey</button>
        <a href="/app/" class="btn btn-outline btn-sm">Open Client</a>
        <button id="signout-btn" type="button" class="btn btn-outline btn-sm">Sign out</button>
      </div>
    </header>

    <div id="portal-banner" class="alert hidden"></div>

    <!-- Free Tier: Copy-Paste Agent Prompt for Local CLI & Server -->
    <section id="free-kit-card" class="card hidden">
      <div class="card-head">
        <h2>Free Self-Hosted &amp; Local CLI Agent Kit</h2>
        <span class="badge badge-free">$0 · Self-Hosted (FSL-1.1-MIT)</span>
      </div>
      <p>Copy and paste this prompt into Claude Code, Codex, or Cursor so your agent installs the <code>openfm</code> CLI, spins up a local <code>openfm serve</code> instance, and connects to your local <code>.fmp12</code> files for free.</p>
      <pre id="free-prompt-box" class="code-box"></pre>
      <div class="row-actions">
        <button id="copy-free-prompt-btn" type="button" class="btn btn-primary btn-sm">Copy for Agent</button>
        <a href="/api/portal/v1/downloads/skill" class="btn btn-outline btn-sm" download="openfm-developer-SKILL.md">Download Skill (SKILL.md)</a>
        <a href="https://github.com/Nuosis/openFM" target="_blank" rel="noopener" class="btn btn-outline btn-sm">GitHub Repo &amp; Issues</a>
      </div>
      <p style="font-size:13px;">Want to connect from your phone, tablet or computer? <a href="/#start">See current remote MCP pricing</a>.</p>
    </section>

    <!-- Paid Dev Tier: API Key & Downloadable Harness Kit -->
    <section id="dev-kit-card" class="card hidden">
      <div class="card-head">
        <h2>Hosted MCP API Keys &amp; Harness Kit</h2>
        <span class="badge badge-dev">Dev Access</span>
      </div>
      <p>Generate a personal API key to stream openFM MCP directly from Claude Mobile, Claude.ai, Claude Desktop, Claude Code, Codex, or Cursor. Download the Skill and Setup file to point your coding harness at this server.</p>

      <div class="row-actions">
        <a href="/api/portal/v1/downloads/skill" class="btn btn-outline btn-sm" download="openfm-developer-SKILL.md">Download Skill (SKILL.md)</a>
        <a href="/api/portal/v1/downloads/setup" class="btn btn-outline btn-sm" download="openfm-mcp-setup.md">Download Setup &amp; API Config</a>
      </div>

      <form id="create-key-form" class="row-actions" style="margin-top:4px;">
        <input id="key-name-input" type="text" placeholder="Key label (e.g. Claude Code MacBook)" style="flex:1;min-width:200px;background:#07080a;color:var(--text);border:1px solid var(--border);border-radius:8px;padding:9px 12px;font-size:13.5px;">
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
    </section>

    <!-- Hosted .fmp12 Files (Core Server Hosting + EAR Support) -->
    <section id="hosted-files-card" class="card">
      <div class="card-head">
        <h2>Hosted FileMaker Files</h2>
        <button id="toggle-upload-hosted-btn" type="button" class="btn btn-primary btn-sm">Upload .fmp12</button>
      </div>
      <p>Host and serve standard or Encryption at Rest (EAR) .fmp12 files directly from your openFM account. Once unlocked, EAR files survive Stop/Start power cycles and server restarts without re-entering your encryption key.</p>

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
    </section>

    <!-- Saved FileMaker Server Hosts & Optional Encrypted Credentials -->
    <section class="card">
      <div class="card-head">
        <h2>Saved FileMaker Hosts</h2>
        <button id="toggle-add-host-btn" type="button" class="btn btn-outline btn-sm">Add Host</button>
      </div>
      <p>Hosts you connect to are saved here automatically. Credentials are optional — save them encrypted in your account for zero-prompt Claude Mobile/web access, or leave them blank to pass credentials per session. Launch any host in the openFM web client whenever you want, or keep using FileMaker Pro.</p>

      <form id="host-form" class="hidden" style="display:flex;flex-direction:column;gap:12px;padding:14px;background:var(--surface-2);border:1px solid var(--border);border-radius:10px;">
        <input type="hidden" id="host-edit-id">
        <div class="grid-2">
          <div class="field">
            <label for="host-addr">Host / IP (port 5003)</label>
            <input id="host-addr" type="text" required placeholder="fms.example.com">
          </div>
          <div class="field">
            <label for="host-file">FileMaker File Name</label>
            <input id="host-file" type="text" required placeholder="Invoices">
          </div>
          <div class="field">
            <label for="host-account">FM Account (optional)</label>
            <input id="host-account" type="text" placeholder="Admin">
          </div>
          <div class="field">
            <label for="host-secret">FM Password (optional, encrypted)</label>
            <input id="host-secret" type="password" placeholder="Leave blank for Keychain/prompt mode" autocomplete="new-password">
          </div>
        </div>
        <div class="row-actions">
          <button type="submit" class="btn btn-primary btn-sm">Save Host</button>
          <button id="cancel-host-btn" type="button" class="btn btn-outline btn-sm">Cancel</button>
        </div>
      </form>

      <div id="hosts-list" class="list"></div>
    </section>
  </div>

  <script>
    (function () {
      const $ = (id) => document.getElementById(id);
      const signinView = $('signin-view');
      const dashView = $('dash-view');
      const banner = $('portal-banner');
      let currentUser = null;
      let freePromptText = '';

      function showBanner(kind, text) {
        banner.className = 'alert ' + (kind === 'ok' ? 'alert-ok' : kind === 'warn' ? 'alert-warn' : 'alert-err');
        banner.textContent = text;
        banner.classList.remove('hidden');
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
          const msg = (data && (data.detail || (data.error && data.error.message))) || ('HTTP ' + res.status);
          const err = new Error(msg);
          err.status = res.status;
          throw err;
        }
        return data;
      }

      function passkeySupported() {
        return typeof window.PublicKeyCredential !== 'undefined' && !!navigator.credentials;
      }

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
        $('user-email').textContent = currentUser.email;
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
        if (passkeySupported() && !currentUser.hasPasskey) {
          $('enroll-passkey-btn').classList.remove('hidden');
        } else {
          $('enroll-passkey-btn').classList.add('hidden');
        }
        const acct = await api('GET', '/api/portal/v1/account');
        freePromptText = acct.freeLocalAgentPrompt || '';
        $('free-prompt-box').textContent = freePromptText;
        if (currentUser.plan === 'dev') await refreshApiKeys();
        await refreshHostedFiles();
        await refreshHosts();
      }

      function formatBytes(n) {
        if (!Number.isFinite(n) || n <= 0) return '0 B';
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
        return (n / (1024 * 1024)).toFixed(2) + ' MB';
      }

      let replaceTargetId = null;

      async function refreshHostedFiles() {
        const res = await api('GET', '/api/portal/v1/hosted-files');
        const list = $('hosted-files-list');
        list.innerHTML = '';
        if (!res.files || res.files.length === 0) {
          const p = document.createElement('p');
          p.textContent = 'No hosted .fmp12 files yet. Click Upload .fmp12 to host a database.';
          list.appendChild(p);
          return;
        }
        for (const f of res.files) {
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
          statusBadge.className = 'badge';
          if (f.status === 'serving') {
            statusBadge.textContent = 'Serving';
            statusBadge.style.background = '#0c2215';
            statusBadge.style.borderColor = '#1c5a35';
            statusBadge.style.color = '#86efac';
          } else if (f.status === 'locked') {
            statusBadge.textContent = 'Locked (EAR)';
            statusBadge.style.background = '#271b07';
            statusBadge.style.borderColor = '#6b4509';
            statusBadge.style.color = '#fde68a';
          } else if (f.status === 'refused') {
            statusBadge.textContent = 'Refused';
            statusBadge.style.background = '#2a1013';
            statusBadge.style.borderColor = '#6b1d24';
            statusBadge.style.color = '#fecaca';
          } else {
            statusBadge.textContent = 'Stopped';
            statusBadge.style.background = '#181b22';
            statusBadge.style.borderColor = '#2e3340';
            statusBadge.style.color = '#98a1b2';
          }
          titleRow.appendChild(statusBadge);

          if (f.encrypted) {
            const earBadge = document.createElement('span');
            earBadge.className = 'badge';
            earBadge.textContent = f.hasStoredEarKey ? 'EAR · Unlocked' : 'EAR';
            earBadge.style.background = '#141a2b';
            earBadge.style.borderColor = '#28395e';
            earBadge.style.color = '#93c5fd';
            titleRow.appendChild(earBadge);
          }

          if (f.readOnly) {
            const roBadge = document.createElement('span');
            roBadge.className = 'badge';
            roBadge.textContent = 'Read-Only';
            roBadge.style.background = '#1f1c12';
            roBadge.style.borderColor = '#52441b';
            roBadge.style.color = '#fcd34d';
            titleRow.appendChild(roBadge);
          }

          const sub = document.createElement('div');
          sub.className = 'item-sub';
          const parts = ['DB: ' + f.dbName, formatBytes(f.sizeBytes)];
          if (f.generation !== undefined) parts.push('Gen ' + f.generation);
          if (f.encrypted && f.earHint) parts.push('Hint: ' + f.earHint);
          if (f.refusedMessage) parts.push('Error: ' + f.refusedMessage);
          sub.textContent = parts.join(' · ');

          meta.appendChild(titleRow);
          meta.appendChild(sub);

          const actions = document.createElement('div');
          actions.className = 'row-actions';

          if (f.status === 'serving') {
            const openBtn = document.createElement('a');
            openBtn.className = 'btn btn-primary btn-sm';
            openBtn.textContent = 'Open in Client';
            openBtn.href = '/app/?db=' + encodeURIComponent(f.dbName);
            actions.appendChild(openBtn);

            const stopBtn = document.createElement('button');
            stopBtn.type = 'button';
            stopBtn.className = 'btn btn-outline btn-sm';
            stopBtn.textContent = 'Stop Serving';
            stopBtn.addEventListener('click', async () => {
              try {
                await api('POST', '/api/portal/v1/hosted-files/' + encodeURIComponent(f.id) + '/power', { action: 'stop' });
                showBanner('ok', f.displayName + ' stopped.');
                await refreshHostedFiles();
              } catch (err) {
                showBanner('err', err.message || 'Could not stop file.');
              }
            });
            actions.appendChild(stopBtn);
          } else if (f.status === 'stopped' || (f.status === 'refused' && (!f.encrypted || f.hasStoredEarKey))) {
            const startBtn = document.createElement('button');
            startBtn.type = 'button';
            startBtn.className = 'btn btn-primary btn-sm';
            startBtn.textContent = 'Start Serving';
            startBtn.addEventListener('click', async () => {
              try {
                await api('POST', '/api/portal/v1/hosted-files/' + encodeURIComponent(f.id) + '/power', { action: 'start' });
                showBanner('ok', f.displayName + ' is now serving.');
                await refreshHostedFiles();
              } catch (err) {
                showBanner('err', err.message || 'Could not start file.');
              }
            });
            actions.appendChild(startBtn);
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

          top.appendChild(meta);
          top.appendChild(actions);
          wrap.appendChild(top);

          if (f.encrypted && f.status === 'locked') {
            const unlockForm = document.createElement('form');
            unlockForm.className = 'row-actions';
            unlockForm.style.paddingTop = '6px';
            unlockForm.style.borderTop = '1px solid var(--border)';
            const inp = document.createElement('input');
            inp.type = 'password';
            inp.required = true;
            inp.autocomplete = 'off';
            inp.placeholder = f.earHint ? 'Enter EAR encryption key (Hint: ' + f.earHint + ')' : 'Enter EAR encryption key';
            inp.style.flex = '1';
            inp.style.minWidth = '220px';
            inp.style.background = '#07080a';
            inp.style.color = 'var(--text)';
            inp.style.border = '1px solid var(--border)';
            inp.style.borderRadius = '8px';
            inp.style.padding = '8px 11px';
            inp.style.fontSize = '13.5px';
            const btn = document.createElement('button');
            btn.type = 'submit';
            btn.className = 'btn btn-primary btn-sm';
            btn.textContent = 'Unlock & Serve';
            unlockForm.appendChild(inp);
            unlockForm.appendChild(btn);
            unlockForm.addEventListener('submit', async (ev) => {
              ev.preventDefault();
              const val = inp.value;
              if (!val) return;
              btn.disabled = true;
              try {
                await api('POST', '/api/portal/v1/hosted-files/' + encodeURIComponent(f.id) + '/unlock', { earKey: val });
                inp.value = '';
                showBanner('ok', f.displayName + ' unlocked and serving. Power cycles will no longer require re-authentication.');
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
      }

      async function refreshApiKeys() {
        const res = await api('GET', '/api/portal/v1/api-keys');
        const list = $('api-keys-list');
        list.innerHTML = '';
        if (!res.keys || res.keys.length === 0) {
          const p = document.createElement('p');
          p.textContent = 'No active API keys yet. Generate one above to connect your MCP client.';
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
          sub.textContent = k.prefix + '... · created ' + k.createdAt.slice(0, 10);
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

      async function refreshHosts() {
        const res = await api('GET', '/api/portal/v1/hosts');
        const list = $('hosts-list');
        list.innerHTML = '';
        if (!res.hosts || res.hosts.length === 0) {
          const p = document.createElement('p');
          p.textContent = 'No saved hosts yet. Connect to a FileMaker Server or click Add Host above.';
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
          title.textContent = h.file + ' @ ' + h.host;
          const sub = document.createElement('div');
          sub.className = 'item-sub';
          sub.textContent = (h.account ? 'Account: ' + h.account + ' · ' : '') + (h.hasCredentials ? 'Encrypted creds saved' : 'No stored password');
          meta.append(title, sub);

          const actions = document.createElement('div');
          actions.className = 'row-actions';
          const launch = document.createElement('a');
          launch.className = 'btn btn-primary btn-sm';
          launch.href = '/app/?host=' + encodeURIComponent(h.host) + '&file=' + encodeURIComponent(h.file);
          launch.textContent = 'Open in Client';

          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'btn btn-outline btn-sm';
          editBtn.textContent = 'Edit / Creds';
          editBtn.onclick = () => {
            $('host-edit-id').value = h.id;
            $('host-addr').value = h.host;
            $('host-file').value = h.file;
            $('host-account').value = h.account || '';
            $('host-secret').value = '';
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
              showBanner('ok', 'Stored credentials cleared for ' + h.file + '.');
              await refreshHosts();
            };
            actions.append(clrBtn);
          }

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn btn-danger btn-sm';
          delBtn.textContent = 'Delete';
          delBtn.onclick = async () => {
            await api('DELETE', '/api/portal/v1/hosts/' + encodeURIComponent(h.id));
            showBanner('ok', 'Removed saved host ' + h.host + '.');
            await refreshHosts();
          };
          actions.append(delBtn);

          div.append(meta, actions);
          list.appendChild(div);
        }
      }

      // Toggle Setup / Email form
      $('show-setup-btn').addEventListener('click', () => {
        $('setup-form').classList.remove('hidden');
        $('login-email').focus();
      });

      // Setup / Email submit -> returning paid customer gets magic link; new customer goes to Stripe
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

      // Passkey sign-in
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

      // Enroll passkey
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
          showBanner('ok', 'Passkey enrolled for passwordless sign-in.');
          $('enroll-passkey-btn').classList.add('hidden');
        } catch (err) {
          showBanner('err', err.message || 'Could not enroll passkey.');
        }
      });

      // Sign out
      $('signout-btn').addEventListener('click', async () => {
        await api('POST', '/auth/signout', {});
        window.location.href = '/portal/';
      });

      // Copy free prompt
      $('copy-free-prompt-btn').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(freePromptText);
          $('copy-free-prompt-btn').textContent = 'Copied!';
          setTimeout(() => { $('copy-free-prompt-btn').textContent = 'Copy for Agent'; }, 2000);
        } catch {
          showBanner('warn', 'Clipboard unavailable; select and copy the text box above.');
        }
      });

      // Create API key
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

      // Hosted files upload & atomic replace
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

      // Saved hosts form
      $('toggle-add-host-btn').addEventListener('click', () => {
        $('host-edit-id').value = '';
        $('host-addr').value = '';
        $('host-file').value = '';
        $('host-account').value = '';
        $('host-secret').value = '';
        $('host-form').classList.toggle('hidden');
      });
      $('cancel-host-btn').addEventListener('click', () => $('host-form').classList.add('hidden'));
      $('host-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const id = $('host-edit-id').value;
        const payload = {
          host: $('host-addr').value.trim(),
          file: $('host-file').value.trim(),
          account: $('host-account').value.trim() || undefined,
          password: $('host-secret').value || undefined,
        };
        try {
          if (id) {
            await api('PATCH', '/api/portal/v1/hosts/' + encodeURIComponent(id), payload);
            showBanner('ok', 'Saved host updated.');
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
