# openFM Developer Portal, CIG-Style Sign-In & GitHub Feedback MCP Spec

**Status:** Active flow specification (written before implementation per `functional-assessment`)  
**Date:** 2026-12-15 PDT

---

## 1. User Flows

### Flow P1 — Passkey-First Sign-In & Setup / Stripe `$100` Onboarding (`/portal/` & `/auth/*`)
1. Opening `/portal/` unauthenticated renders a centered dark-mode sign-in card (`#000000` background, max-width `440px`, openFM logo):
   - **Primary action:** **"Sign in with passkey"** (`POST /auth/passkey/login/begin` → WebAuthn → `/finish`).
   - **Secondary action:** **"Don't have a passkey? Set up access"** button which reveals the **Setup / Email** form.
   - Invalid/expired link query (`?auth=invalid`) displays a warning alert; cancelled checkout (`?checkout=cancelled`) displays an informational notice.
2. In the Setup form, the user enters their **Email** and submits (`POST /auth/setup`):
   - **Returning paid customer (`user` exists with `plan === 'dev'`):** immediately emails a single-use magic link (15-minute TTL, SHA-256 hashed at rest) and returns `{ action: "magic-link", sent_to: masked }`.
   - **New customer (email not found, or existing `plan === 'free'`):** creates a Stripe Checkout Session for the active Founding offer (`$100 USD` one-time for first 1,000 confirmed sales; `$100 USD/year` for #1,001–#2,000; `$100 USD/month` thereafter) and returns `{ action: "checkout", checkoutUrl }`, redirecting the browser to Stripe Checkout.
3. On Stripe Checkout success:
   - Both the Stripe return flow (`GET /portal/?checkout=success&session_id=...` → `POST /auth/checkout-complete`) and `POST /api/portal/v1/stripe/webhook` verify payment with Stripe (`payment_status === 'paid'`), idempotently create/upgrade the user to `plan: 'dev'` (incrementing `confirmedSales` once per `checkoutSessionId`), and email their single-use magic link **once**.
   - `/portal/?checkout=success` confirms payment and tells the user to check their email for the sign-in link.
4. Opening `GET /auth/verify?token=...` consumes the token, sets a `Secure; HttpOnly; SameSite=Lax` session cookie, and redirects to `/portal/`.
5. Authenticated human sessions can enroll a passkey (`POST /auth/passkey/register/begin|finish`); API-key or non-human sessions are rejected with `403`.
6. Clicking **Sign out** (`POST /auth/signout`) clears the cookie and returns to the passkey-first sign-in card.

### Flow P2 — Free Tier: Copy-Paste Local CLI & Server Agent Kit
1. New accounts start on `plan: "free"`.
2. On `/portal/`, free accounts see a **Free Local / Self-Host Kit** card containing:
   - A ready-to-paste instruction block telling any coding agent how to install the `openfm` CLI, start a local `openfm serve` server, and connect locally for free.
   - A one-click **Copy for Agent** button (with visual copied confirmation) and a **Download Skill (`openfm-developer-SKILL.md`)** button.
3. Free accounts cannot mint hosted `ofm_live_` MCP API keys (`403 plan-required` if called directly); the UI explains the `$100/seat/mo` Dev Access upgrade path.

### Flow P3 — Paid Dev Tier (`$100/seat/mo`): API Key + Downloadable Harness Kit
1. Accounts upgraded to `plan: "dev"` (via Admin API `PATCH /fmi/admin/api/v2/portal/users/:id` or billing webhook) unlock the **Hosted MCP & API Key** section on `/portal/`.
2. Clicking **Generate API Key** (`POST /api/portal/v1/api-keys`) mints an `ofm_live_<random>` key, stores only its SHA-256 hash + prefix, and displays the raw secret once with a one-click **Copy** button.
3. Users can **Revoke** any key (`DELETE /api/portal/v1/api-keys/:id`); revoked keys immediately fail with `401` on `/mcp`.
4. Users can download:
   - **Skill file** (`GET /api/portal/v1/downloads/skill` → `openfm-developer-SKILL.md`): teaches the coding harness how to connect, use saved or Keychain credentials, inspect schema/DDR, preview/apply design transactions, and submit bugs/PRs.
   - **Setup & API config file** (`GET /api/portal/v1/downloads/setup` → `openfm-mcp-setup.md`): pre-populated with this server's `/mcp` URL, key prefix/header format, and drop-in config snippets for Claude Code, Codex, Cursor, Claude Desktop, and Claude Mobile.

### Flow P4 — Auto-Saved Hosts, Optional Encrypted Credentials & One-Click Client Launch
1. Whenever a signed-in portal user connects successfully to a remote FileMaker Server host/file (via `/app/` `POST /api/client/v1/session` or `/mcp` `fms-wire` connect), that `{ host, file }` is **automatically upserted** into their account's Saved Hosts list (`GET /api/portal/v1/hosts`).
2. Users can also add, edit, or delete saved hosts manually in `/portal/`, and optionally save native FileMaker `account` + `password` for any host:
   - Passwords are encrypted at rest with `AES-256-GCM` using a `0600` server-side key file; `GET /api/portal/v1/hosts` **never** returns plaintext passwords (only `account` and `hasCredentials: boolean`).
   - Users can clear stored credentials at any time while keeping the saved host.
3. Each saved host row has an **Open in Client** action (`/app/?host=<host>&file=<file>`) that opens the openFM PWA pre-filled with that host/file so the user can launch the openFM renderer if desired (or stay in FileMaker Pro).

### Flow P5 — MCP Durable API Keys & GitHub Bug/PR Submission Tools
1. `POST /mcp` accepts a paid developer's personal API key (`Authorization: Bearer ofm_live_...`) in addition to per-file agent tokens:
   - Free-tier or revoked keys return `403` / `401`.
   - Exposes `list_saved_hosts`, `connect_saved_host`, `submit_bug_report`, and `submit_pull_request`; once connected to a saved host (or bound to a file), all standard openFM read/design/DDR/UI tools are available for that connection.
2. `submit_bug_report` (available on both personal API key and per-file agent-token MCP sessions):
   - Accepts `{ title, description, stepsToReproduce?, expectedBehavior?, actualBehavior?, labels? }`.
   - When GitHub integration is configured (`GITHUB_TOKEN` / `portal.github.tokenFile`), creates a real issue on `Nuosis/openFM` via GitHub REST API and returns `{ submitted: true, issueNumber, url }`.
   - When no GitHub token is configured, returns `{ submitted: false, reason: 'github-not-configured', manualUrl }` with a pre-filled GitHub new-issue URL (no crash, no fake success).
3. `submit_pull_request` (available on both personal API key and per-file agent-token MCP sessions):
   - Accepts `{ title, body, base?, head?, branchName?, commitMessage?, files?: [{ path, content }] }`.
   - When configured, opens a PR against `Nuosis/openFM` (either from an existing `head` branch, or by creating a branch from `base`, committing the provided `files`, and opening the PR) and returns `{ submitted: true, prNumber, url, branch }`.
   - When unconfigured, returns `{ submitted: false, reason: 'github-not-configured', repoUrl }`.

---

## 2. Acceptance Criteria (for Independent `gpt-6.1-sol` Assessment)

- **AC1 (Landing → Portal Sign-In UI):** Visiting `/` shows a link to `/portal/`. Opening `/portal/` unauthenticated renders the CIG-style dark-mode card (`Email a sign-in link` + passkey button when supported). Submitting an email sends a magic link (captured in the local mail sink in test mode) and shows masked-email confirmation.
- **AC2 (Magic-Link Verify + Free Tier Copy-Paste Kit):** Visiting the emailed `/auth/verify?token=...` link signs the user in and redirects to `/portal/`. Reusing the same token redirects to `/portal/?auth=invalid` with the expired-link warning. Free account sees the **Copy for Agent** local CLI/server prompt block, can download `openfm-developer-SKILL.md`, and cannot mint a hosted API key (API returns `403`).
- **AC3 (Paid Dev Tier — API Key Lifecycle & Downloads):** Upgrading the account via Admin API (`plan: "dev"`) unlocks API key generation in `/portal/`. Generating a key displays the `ofm_live_` secret once; reloading shows only the prefix, never the secret. Downloading the Skill (`openfm-developer-SKILL.md`) and Setup file (`openfm-mcp-setup.md`) returns HTTP `200` with non-empty, server-URL-populated content. Revoking the key removes it and causes `/mcp` to return `401`.
- **AC4 (Saved Hosts, Optional Encrypted Creds & Launch Client):** Adding a host with optional credentials saves it; `GET /api/portal/v1/hosts` returns `hasCredentials: true` and never leaks the password; disk storage contains encrypted ciphertext, not plaintext password. Clicking **Open in Client** navigates to `/app/?host=...&file=...` with the host pre-populated in the sign-in flow. Clearing credentials sets `hasCredentials: false`.
- **AC5 (MCP Personal API Key + GitHub Bug/PR Tools):** Calling `POST /mcp` (`tools/list`, `tools/call`) with a valid `ofm_live_` key lists `list_saved_hosts`, `connect_saved_host`, `submit_bug_report`, `submit_pull_request`. Calling `list_saved_hosts` returns the user's saved hosts without passwords. Calling `submit_bug_report` and `submit_pull_request` against a local mock GitHub API endpoint creates the expected issue/PR payloads and returns `submitted: true` with URLs; calling without GitHub configured returns `submitted: false` cleanly.
- **AC6 (Negative / Isolation & Clean Console):** A second user cannot view, edit, or delete User 1's saved hosts or API keys (`404`/`403`). No uncaught page errors or unexpected 4xx/5xx on user actions (ignoring `/favicon.ico` 404 and expected unauthenticated 401/403 checks).
