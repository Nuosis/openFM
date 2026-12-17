# Dev on openFM, Promote to FMS — Flow Specification

**Status:** Active (spec-first, pre-implementation)  
**Date:** 2026-12-17 PDT  
**Compliance Boundary:** 100% EULA-clean. Uses **only** Claris's official, documented interfaces on the FileMaker Server side: **FileMaker Admin API** (`/fmi/admin/api/v2`), **FileMaker Data API** (`/fmi/data/vLatest`), **FileMaker OData v4** (`/fmi/odata/v4`), and customer-licensed **`FMDataMigration`** / **`FMDeveloperTool`** CLI tools on the FMS host. Zero port-5003 wire traffic, zero client spoofing.

---

## 1. Purpose & Problem Solved

Claris FileMaker Server exposes official live HTTPS APIs for records, scripts, and table/field/index DDL (`src/fms-http/`), but does **not** expose a live API for mutating scripts, layouts, relationships, custom functions, value lists, or security on an open hosted file.

**Dev on openFM, Promote to FMS** solves this cleanly without violating Claris EULAs:
1. **Branch / Pull:** Pull a clean copy or clone of the hosted `.fmp12` file into an **openFM dev workspace** (local `openFM` or `openHosting`).
2. **Live Native Iteration:** Developers and AI agents perform **instant, live native authoring** of tables, fields, relationships, calculations, scripts, layouts, themes, value lists, and security directly on the openFM-hosted `.fmp12` file — with live PWA preview, OData, MCP, and `0 bad blocks` native commit verification — without touching production FMS users.
3. **Verify & Promote:** When ready to release, promote the modified `.fmp12` file back to production FileMaker Server via a **rollback-safe, official `FMDataMigration` + Admin API workflow** (preserving 100% of production FMS records while applying every schema, script, layout, and relationship change).

---

## 2. User & Agent Flows

### Flow 1 — Create an openFM Dev Branch From a Hosted FMS File
1. User selects a saved FMS host/database (or enters FMS host + database name) in `/portal/` or via MCP/CLI (`openfm branch pull`).
2. User provides either:
   - **Direct upload** of a downloaded FMS backup/clone `.fmp12` file, OR
   - **Companion-assisted pull** (when the customer runs the optional openFM FMS Companion on their licensed FMS host): the companion triggers an official FMS Admin API backup/clone (`POST /fmi/admin/api/v2/schedules` or local FMS backup copy) and streams the `.fmp12` clone over HTTPS into openFM's dev workspace.
3. openFM registers the `.fmp12` file as a managed dev branch (`branchId`, `sourceHost`, `sourceDatabase`, `baseSha256`, `createdAt`, `earProtected`), mounts it in `Host`, and opens full native read/write access (PWA `/app/`, MCP `/mcp`, OData `/fmi/odata/v4`, CLI).
4. **Negative control:** Attempting to pull from an unlisted private/loopback/metadata host is rejected by `src/fms-http/policy.ts` (`403 host-not-allowed`).

### Flow 2 — Live Native Authoring & Pre-Promotion Verification
1. While the dev branch is hosted on openFM, users and agents execute any native design or data operation (`add_table`, `add_field`, `add_relationship`, `upsert_script`, `upsert_layout`, `upsert_layout_object`, `set_field_calculation`, `apply_design_transaction`, etc.) live and instantaneously.
2. Before promotion, openFM runs **Pre-Promotion Gate**:
   - Native design-integrity audit (`verifyDesignState` — zero new broken field/table/script/layout references).
   - If `FMDeveloperTool` is available on the build/companion host, `FMDeveloperTool --checkConsistency` on a disposable copy must report **`0 bad blocks`**.
   - Produces a human-readable **Promotion Diff Summary** (tables added/modified/deleted, fields, relationships, scripts, layouts, EAR status, and SHA-256 of the candidate clone).

### Flow 3 — Promote to Production FMS (Atomic `FMDataMigration` + Admin API Swap)
1. User clicks **Promote to FMS** (in `/portal/` with explicit confirmation showing target host, database name, and diff summary) or runs `openfm branch promote <branchId>`.
2. The customer's FMS Companion (running on the licensed FMS host with customer-supplied Admin API credentials + Full Access account + optional EAR key) executes the **7-step atomic promotion pipeline**:
   1. **Preflight:** Verify candidate `.fmp12` SHA-256, `FMDeveloperTool --checkConsistency` (`0 bad blocks`), disk headroom (>= 3x file size), and Admin API auth (`POST /fmi/admin/api/v2/user/auth`).
   2. **Stage Clone:** Strip dev-only sample records if requested (`FMDeveloperTool --clone`) or use the verified clone as `clone_path`.
   3. **Pre-Deploy Safety Backup:** Copy the current production `.fmp12` (after closing) to an immutable timestamped rollback archive on the FMS host.
   4. **Close Production Database:** Call official Admin API `PATCH /fmi/admin/api/v2/databases/{id}` with `{ status: "CLOSED", message: "Deploying update...", graceTime }` and wait until status is `CLOSED`.
   5. **Migrate Live Production Data:** Run official **`FMDataMigration`** (`-src_path <prod_copy> -clone_path <openfm_clone> -target_path <staged_target> -src_account ... -clone_account ...`, plus `-src_key` / `-clone_key` for EAR files — credentials passed via stdin/env/protected args, never logged). Abort immediately if exit code != 0 or error count > 0.
   6. **Atomic Swap & Reopen:** Verify `<staged_target>` with `FMDeveloperTool --checkConsistency` (`0 bad blocks`), atomically rename `<staged_target>` into the FMS database path, and reopen via official Admin API `PATCH /fmi/admin/api/v2/databases/{id}` with `{ status: "OPEN" }` (supplying EAR key via Admin API if encrypted).
   7. **Post-Deploy Verification & Logout:** Verify database status is `NORMAL` via Admin API (and optional Data API `/layouts` smoke check), then log out Admin API token (`DELETE /fmi/admin/api/v2/user/auth/{token}`) in `finally`.
3. **Automatic Rollback:** If step 5 (migration) or step 6 (consistency check / swap / reopen) fails for any reason, the companion restores the immutable pre-deploy backup, reopens the original production `.fmp12` via Admin API, verifies `NORMAL`, and returns a structured failure receipt with the exact failed step and `FMDataMigration` summary.

### Flow 4 — Export-Only Mode (No Companion Installed)
1. For customers who do not install the FMS Companion (or use OttoFMS / manual deployment), **Download Verified Clone** exports the openFM-modified `.fmp12` (with pre-promotion diff summary and SHA-256 receipt) so the customer can deploy via OttoFMS or `FMDataMigration` directly.

---

## 3. Security & Credential Boundaries

- **Zero credential logging:** Admin API passwords, Full Access passwords, and EAR passphrases are never written to logs, error messages, or promotion receipts.
- **Admin API session hygiene:** Every Admin API bearer token is explicitly logged out in `finally`.
- **SSRF & TLS:** All outbound FMS/companion connections go through `src/fms-http/policy.ts` (loopback/metadata blocked, DNS pinned, TLS verified unless operator-enabled opt-in).
- **Zero FileMaker binary redistribution (`FMS EULA §1(e)`):** `FMDataMigration` and `FMDeveloperTool` are **never** bundled into openFM releases or Docker images; the companion invokes the customer's own licensed installation on their FMS host.

---

## 4. Acceptance Criteria

- **DP1 — Branch Creation & Native Live Edits:** Importing a `.fmp12` into an openFM dev branch mounts it live; adding a table, field, relationship, script, and layout object succeeds natively with `verifyDesignState` passing and `FMDeveloperTool --checkConsistency` reporting `0 bad blocks`.
- **DP2 — Pre-Promotion Diff & Gate:** Promotion preview returns an accurate summary of added/modified objects and refuses promotion if `verifyDesignState` reports broken references or if the candidate file fails consistency check.
- **DP3 — Atomic `FMDataMigration` Promote (Preserves Production Data):** Running the promotion pipeline against a staging FMS/mock Admin API + real `FMDataMigration` migrates 100% of existing production records into the openFM-edited clone, preserves all new scripts/layouts/relationships, reopens as `NORMAL`, and logs out the Admin API token.
- **DP4 — Automatic Rollback on Migration/Consistency Failure:** Injecting a migration error or corrupted clone aborts before swap (or restores the immutable pre-deploy backup), reopens the untouched original production `.fmp12` as `NORMAL`, and returns a structured rollback receipt.
- **DP5 — Export-Only Clone Download:** Downloading the verified clone returns exact SHA-256-matching `.fmp12` bytes that open cleanly (`0 bad blocks`) without requiring the FMS Companion.
- **DP6 — UI Comprehension Gate (Portal Promote Screen):** Within 5 seconds of landing on the Dev Branch / Promote view, a user can see: (a) source FMS host/database vs. openFM dev branch name, (b) exact count of schema/script/layout changes ready to promote, (c) pre-promotion verification status (`Ready` vs. `Blocked`), and (d) clear primary actions (**Promote to FMS** / **Download Clone**), with no raw UUIDs or uncaught console errors.
