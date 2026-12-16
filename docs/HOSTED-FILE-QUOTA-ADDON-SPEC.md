# Hosted File Quota (3 Files Included) & $50/mo Extra File Add-On Specification

This specification defines the hosted `.fmp12` file quota enforcement, Stripe `$50/mo` extra-file add-on billing lifecycle, downgrade/over-quota safeguards, and UI/landing updates for openFM.

## 1. Quota Model
- **Free plan (`plan: 'free'`):** `includedFileSlots = 0`, `extraFileSlots = 0`, `totalFileLimit = 0`. Users run `openADK` locally for free; uploading a hosted `.fmp12` file in `/portal/` returns HTTP `403` (`plan-required`) with an upgrade prompt to the `$100` Hosted Access plan.
- **Dev plan (`plan: 'dev'`, `$100` plan):** `includedFileSlots = 3`, `extraFileSlots = N` (`>= 0`, backed by Stripe `$50/mo` recurring subscription quantity), `totalFileLimit = 3 + extraFileSlots`.
- **What counts:** **All uploaded hosted `.fmp12` files** owned by the user (`serving` + `stopped` + `locked` + `refused`). Deleting a hosted file immediately frees a slot.
- **Over-quota upload refusal:** When `used >= totalFileLimit`, `POST /api/portal/v1/hosted-files/upload` returns HTTP `402` (`hosted-file-limit-reached`) with `{ used, includedFileSlots, extraFileSlots, totalFileLimit, extraFilePriceUsd: 50 }` and does NOT leave any temp or `.fmp12` file on disk.
- **Over-quota start refusal (downgrade safety):** If a user's `extraFileSlots` drops below their uploaded file count (e.g., subscription cancelled or quantity reduced), openFM **never deletes customer `.fmp12` files**. Excess serving files are stopped (`host.closeDatabase`), **Download** and **Delete** remain fully available so the user can export backups or free slots, and `POST /hosted-files/:id/power { action: 'start' }` refuses starting a file if `currentlyServingCount >= totalFileLimit` with HTTP `402` (`hosted-file-limit-reached`).

## 2. Stripe `$50/mo` Extra Hosted File Add-On Flow
1. **First extra slot (`extraFileSlots === 0` or no active `extraFilesSubscriptionId`):**
   - `POST /api/portal/v1/billing/extra-files/checkout` (optional `{ quantity: 1..20 }`, default `1`) creates a Stripe Checkout Session in `mode: 'subscription'` for `$50.00 USD / month` (`unit_amount: 5000`, `recurring.interval: 'month'`, `quantity`, `metadata: { openfm_product: 'extra_hosted_files', openfm_user_id: user.id, openfm_email: user.email, openfm_quantity: String(quantity) }`), returning `{ checkoutUrl, sessionId }`.
   - Success URL returns to `/portal/?addon=success&session_id={CHECKOUT_SESSION_ID}#server/files`.
   - Both `POST /api/portal/v1/billing/extra-files/complete` (authenticated return-URL confirmation) and `POST /auth/stripe-webhook` (`checkout.session.completed`) validate `openfm_product === 'extra_hosted_files'`, `payment_status === 'paid'`, `mode === 'subscription'`, `currency === 'usd'`, and `amount_total === 5000 * quantity` (idempotently by `sessionId`), persist `extraFilesSubscriptionId` + `extraFileSlots = quantity` (or increment if adding), and return updated quota.
2. **Additional extra slots (`extraFilesSubscriptionId` already active):**
   - `POST /api/portal/v1/billing/extra-files/checkout` (or `POST /api/portal/v1/billing/extra-files/add`) can either create a checkout session or increment the active Stripe subscription item's quantity (`+1` at `$50/mo` with proration via `POST /v1/subscriptions/:id`), immediately updating `extraFileSlots` to the confirmed Stripe quantity!
3. **Webhook synchronization (`customer.subscription.updated` / `customer.subscription.deleted`):**
   - Matches `user.extraFilesSubscriptionId === sub.id`:
     - On `active` / `trialing` / `past_due`: syncs `user.extraFileSlots` to the subscription's live item quantity.
     - On `deleted` / `canceled` / `unpaid` / `incomplete_expired`: sets `user.extraFileSlots = 0` and clears `extraFilesSubscriptionId`, then stops any excess serving files beyond `includedFileSlots` (3) without deleting any `.fmp12` file!

## 3. UI & Copy Flows
- **Landing page (`https://openfm.dev/`):** Hosted pricing card clearly states **"Includes up to 3 hosted `.fmp12` files · $50/mo per additional file."**
- **Portal Server -> Files tab (`/portal/#server/files`):**
  - Displays a live **Quota Badge** next to `Hosted Files`: e.g. `2 / 3 files used` (or `3 / 4 files used (+1 extra · $50/mo)`).
  - When at limit (`used >= totalFileLimit`), shows an inline upgrade callout with **Add File Slot (+$50/mo)** button (or **Upgrade to Hosted Access ($100)** for Free users).
  - On `?addon=success&session_id=...`, automatically calls `POST /api/portal/v1/billing/extra-files/complete`, shows confirmation banner, and refreshes quota + file list.
- **Portal Settings -> Billing tab (`/portal/#settings/billing`):**
  - Displays included file slots (`3`), active extra file slots (`N × $50/mo`), total file limit, and **Add Extra File Slot (+$50/mo)** button alongside existing **Manage Billing & Invoices**.
- **Setup download (`openfm-mcp-setup.md`):** Includes a short note referencing `kai_list_hosted_files`, `kai_discover_flows`, and `kai_run_eval` for openFM-hosted `.fmp12` files.

## 4. Acceptance Criteria (for Independent `gpt-6.1-sol` Assessment)
- **Q1 — Free-Tier Hosting Gate:** Free user sees `0 / 0 files` quota and Upgrade prompt; `POST /api/portal/v1/hosted-files/upload` returns HTTP `403` (`plan-required`) with zero files written to disk.
- **Q2 — 3-File Cap Enforcement on $100 Dev Plan:** Dev user uploads 3 `.fmp12` files (`3 / 3 files used`); attempting a 4th upload returns HTTP `402` (`hosted-file-limit-reached`) and UI surfaces **Add File Slot (+$50/mo)**; deleting 1 file frees a slot (`2 / 3 files used`) and allows uploading again.
- **Q3 — $50/mo Extra File Slot Checkout & Unlock:** Clicking **Add File Slot (+$50/mo)** starts a Stripe `$50/mo` subscription checkout; completing checkout (via return URL / webhook) updates quota to `3 / 4 files used (+1 extra · $50/mo)` and allows uploading and serving a 4th `.fmp12` file.
- **Q4 — Additional Slot Increment & Downgrade Data Safety:** Incrementing extra slots to 2 updates quota to `5`; cancelling the extra-files Stripe subscription via webhook drops `extraFileSlots` to `0` (`limit = 3`), stops excess serving files over 3 WITHOUT deleting any `.fmp12` file on disk, keeps **Download** working on all 4 files, and refuses starting a 4th serving file with HTTP `402`.
- **Q5 — Landing, Billing UI & Clean Console:** Landing page advertises `3 hosted .fmp12 files` and `$50/mo per additional file`; Billing tab displays quota breakdown; zero uncaught browser errors or unexpected 5xx responses.
