<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/openfm-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/branding/openfm-logo-light.svg">
    <img alt="openFM — Native .fmp12 Server, PWA, CLI & MCP" src="assets/branding/openfm-logo-light.svg" width="460">
  </picture>
</p>

<p align="center">
  <strong>An open, native <code>.fmp12</code> database server, OData v4 API, MCP endpoint, installable PWA client, and CLI.</strong><br>
  Reads and writes real FileMaker <code>.fmp12</code> binary files directly — no shadow database, no SQLite mirror, and zero FileMaker runtime dependencies.
</p>

---

## Why openFM?

**openFM** treats the native `.fmp12` file as the **sole durable source of truth**:

- **Zero shadow stores:** Every record write and schema/design change is planned against the real `.fmp12` B-tree pages, verified by native readback, staged atomically with durable commit intents/receipts, and published via same-volume atomic rename + directory `fsync`.
- **Standalone FileMaker compatibility:** Stop openFM, hand **only** the committed `.fmp12` file back to FileMaker Server 21 / FileMaker 26, and it opens cleanly (`NORMAL`, zero recovery, `0 bad blocks` in `FMDeveloperTool --checkConsistency`) with native tables, fields, relationships, calculations, scripts, layout objects, and records intact.
- **Native security & selective privileges:** Authenticates directly against FileMaker's native account catalog (`[23,1,5]`), privilege-set definitions (`[23,2,5]`), and extended privileges (`fmodata`, `fmwebdirect`, `fmapp`). Enforces per-table, per-field (`NoAccess` / `ReadOnly` / `ReadWrite`), and record-calculation (`Get(AccountName)`) policies fail-closed across OData, Client API, MCP, and the PWA.
- **Four surfaces on one HTTPS server:**
  1. **OData v4 API** (`/fmi/odata/v4/{db}`) — Basic auth, full read parity (`$filter`, `$orderby`, `$top`, `$skip`, `$select`, `$expand`, `/$count`, `$metadata`), durable `POST` / `PATCH` / `DELETE`, `ETag` / `If-Match` optimistic concurrency, and idempotent `X-Transaction-Id` crash reconciliation.
  2. **Installable Browser PWA** (`/app/`) — Zero-bundler native layout renderer (form/list/table views, portals, tabs, themes, conditional formatting), find/sort, live record create/edit/delete, Design Inspector, Perform Script button execution, and the Schema/Logic/Layout design panel.
  3. **MCP Endpoint** (`/mcp`) — Streamable HTTP JSON-RPC tools gated per principal (`inspect_schema`, `query_records`, `create_record`, `update_record`, `delete_record`, `add_table`, `add_field`, `update_field_options`, `add_table_occurrence`, `add_relationship`, `set_field_calculation`, `upsert_script`, `upsert_layout_object`, `apply_design_transaction`).
  4. **CLI (`openfm`)** — Zero-dependency Python CLI ([`cli/README.md`](cli/README.md)) for querying, editing, running layout script buttons, authoring atomic native design batches, and invoking OData/MCP endpoints from the terminal.

---

## Architecture

```text
                    ┌─────────────────────────────────────────┐
                    │       openFM HTTPS Server (Node 26)     │
                    │  TLS · Rate Limits · Audit/Access Logs  │
                    ├──────────┬──────────┬──────────┬────────┤
                    │  OData   │  Client  │   MCP    │  PWA   │
                    │   v4     │  API v1  │ JSON-RPC │ /app/  │
                    └────┬─────┴────┬─────┴────┬─────┴────┬───┘
                         └──────────┴─────┬────┴──────────┘
                                          ▼
                    ┌─────────────────────────────────────────┐
                    │   Native Auth & Selective Policy Gate   │
                    │  Accounts · Privilege Sets · Record Calc│
                    └─────────────────────┬───────────────────┘
                                          ▼
                    ┌─────────────────────────────────────────┐
                    │   Native .fmp12 Engine (Pure TypeScript)│
                    │  Read Snapshots · Calc Eval · Script Run│
                    │  Record Planner · Lossless Catalog Write│
                    │  Atomic Stage → Intent → Rename → fsync │
                    └─────────────────────┬───────────────────┘
                                          ▼
                                  real_file.fmp12
                         (sole durable source of truth)
```

---

## Quick Start

### Prerequisites
- **Node.js `>= 26.14.0`** (uses built-in TypeScript type stripping — zero npm runtime dependencies!)
- **Python `>= 3.10`** (optional, for the [`openfm` CLI](cli/README.md))

### 1. Build the PWA and start the server

```bash
# Build the installable PWA shell into build/client/
npm run build:client

# Start the HTTPS server using your runtime config
node --no-warnings src/server/main.ts --config runtime/config.json
```

Minimal `runtime/config.json` example:

```json
{
  "listen": { "host": "127.0.0.1", "port": 7443 },
  "readOnly": false,
  "tls": {
    "cert": "runtime/tls/cert.pem",
    "key": "runtime/tls/key.pem"
  },
  "hostingRoot": "/absolute/path/to/hosted-fmp12-dir",
  "databases": [
    { "name": "MyApp", "file": "MyApp.fmp12", "readOnly": false }
  ],
  "logging": { "dir": "runtime/logs" }
}
```

> **Note:** Never point `hostingRoot` at live production FileMaker Server database folders (`/Library/FileMaker Server/Data/Databases`). Always host dedicated copies managed exclusively by `openFM`.

### 2. Open the installable PWA
Visit **`https://127.0.0.1:7443/app/`** in your browser, sign in with a native FileMaker account holding `fmwebdirect` or `fmapp` extended privileges, and use your browser's **Install App / Add to Dock** action to run `openFM` as a standalone desktop or mobile PWA.

### 3. Use the CLI
See [`cli/README.md`](cli/README.md) for full CLI documentation, or install from PyPI right away:

```bash
pip install openfm
# or run directly without installing:
uvx openfm --url https://127.0.0.1:7443 --ca runtime/tls/ca.pem -d MyApp -a Admin schema
```

---

## Self-Hosting Hardware & Sizing

`openFM` runs as a single lightweight Node.js 26 process with zero external database or JVM runtime dependencies. Primary resource drivers are `.fmp12` file size during in-memory write/EAR candidate builds and fast SSD/NVMe headroom for immutable generation clones, atomic write staging, and sandbox eval clones.

*(Engineering estimates for typical business `.fmp12` files up to ~250–500 MB each; not formal load-test SLAs.)*

| Deployment Profile | Minimum | Recommended | Notes |
| --- | --- | --- | --- |
| **1 file, up to 5 active users** | **1 vCPU · 1 GB RAM · 10 GB NVMe** | **2 vCPU · 2 GB RAM · 20 GB NVMe** | 2 GB RAM recommended if the file exceeds ~200 MB or uses EAR writes / sandbox evals. |
| **Up to 3 files, 20 active users** | **2 vCPU · 2 GB RAM · 20 GB NVMe** | **4 vCPU · 4 GB RAM · 40 GB NVMe** | Handles concurrent OData/Client API reads, calc evaluation, TLS, and EAR writes smoothly. |

**Scaling rules of thumb:**
- **RAM:** Budget at least `512 MB + (3 × largest single .fmp12 file size)` when using **EAR writes** or **Sandbox Evals** (e.g., a 1 GB EAR file needs 4 GB RAM even for 5 users).
- **Storage:** Keep at least **5× total `.fmp12` file size** free on SSD/NVMe (live files + generation clones + atomic staging + eval sandboxes + logs). Filesystems with copy-on-write reflinks (APFS, XFS, Btrfs) make generation clones instant with minimal extra disk usage.

---

## Connecting an Agent Harness / MCP Client (Alpha)

The recommended alpha workflow is **local-first**: run your own local openFM server over the `.fmp12` file copies you want to work on, connect your agent harness to that local server, and give the agent native FileMaker credentials only for the specific files it should access. Every read, record edit, and design change is enforced against that account's native FileMaker privilege set.

### 1. Start a local openFM server

Point `runtime/config.json` at your local `.fmp12` copies (see [Quick Start](#quick-start)) and launch the server:

```bash
openfm serve --repo /path/to/openFM --config runtime/config.json
```

This starts the local HTTPS server at `https://127.0.0.1:7443` with OData v4, the PWA (`/app/`), Client API (`/api/client/v1`), and the Streamable HTTP MCP endpoint (`POST /mcp`).

### 2. Connect your agent harness and grant file credentials

You can connect an agent harness to your local server in either of two ways:

#### Option A: Direct Streamable HTTP MCP (`POST /mcp`)

Mint a per-file Bearer token against a native FileMaker account using `POST /api/client/v1/agent-token` (for a locally hosted `.fmp12` file, or pass `"kind":"fms-http"` with `"host"` and `"file"` to bind a live remote FileMaker Server file over official HTTPS Data API / OData v4):

```bash
# Local hosted .fmp12 file
curl --cacert runtime/tls/ca.pem -X POST https://127.0.0.1:7443/api/client/v1/agent-token \
  -H "Content-Type: application/json" \
  -d '{"database":"MyApp","account":"Admin","password":"<your-fm-password>"}'

# Or bind a live remote FileMaker Server file over official HTTPS (fms-http)
curl --cacert runtime/tls/ca.pem -X POST https://127.0.0.1:7443/api/client/v1/agent-token \
  -H "Content-Type: application/json" \
  -d '{"kind":"fms-http","host":"fms.example.com","file":"MyApp","account":"Admin","password":"<your-fm-password>"}'
```

The response (`201 Created`) returns `data.accessToken` and `data.expiresAt`, binding that token to that single database and native FileMaker principal. Revoke a token early anytime with `DELETE /api/client/v1/agent-token` using the same `Authorization: Bearer <accessToken>` header.

Point your Streamable HTTP MCP client (Claude Code, Codex, Cursor, etc.) at `https://127.0.0.1:7443/mcp` (JSON-RPC 2.0, protocol `2025-06-18` / `2025-03-26`, JSON responses only — no SSE stream, no query parameters, and browser `Origin` headers are rejected):

```json
{
  "mcpServers": {
    "openfm": {
      "url": "https://127.0.0.1:7443/mcp",
      "headers": {
        "Authorization": "Bearer <accessToken>"
      }
    }
  }
}
```

*(Trust your local dev CA certificate in your OS/Node runtime, or swap in a remote/self-hosted openFM URL if you are not running locally.)*

#### Option B: Agent with shell access via the `openfm` CLI

If your agent harness can run terminal commands, give it the local server URL and the native FileMaker credentials for the target file(s) via environment variables:

```bash
export OPENFM_URL="https://127.0.0.1:7443"
export OPENFM_CA="/path/to/runtime/tls/ca.pem"
export OPENFM_DB="MyApp"
export OPENFM_ACCOUNT="Admin"
export OPENFM_PASSWORD="<your-fm-password>"
```

The agent can then work on that file directly using `openfm schema`, `openfm query`, `openfm record ...`, `openfm design ...`, or `openfm mcp tools` / `openfm mcp call <tool_name> --args '{...}'` — the CLI mints a fresh agent token automatically per command.

### 3. Tools advertised by privilege level

`tools/list` dynamically exposes only the tools permitted for the signed-in FileMaker account:

- **Read (all authorized accounts):** `get_capabilities`, `list_databases`, `inspect_schema`, `list_layouts`, `describe_layout`, `query_records`, `read_portal`, `read_value_list`
- **UI Navigation & Live Browser Co-Pilot (all authorized accounts):** `ui_list_windows`, `ui_get_state`, `ui_open_layout`, `ui_find`, `ui_go_to_record`, `ui_click_button`, `ui_set_view_as`, `ui_set_global`, `ui_open_workspace`, `ui_close_window` (runs headless or steers an open `/app/` browser window when the **Agent** toggle is enabled, with live layout cache hot-reload)
- **Design inspection, DDR & verification (`[Full Access]`):** `inspect_definition`, `inspect_calculation`, `inspect_script`, `list_scripts`, `evaluate_stored_calculation`, `verify_design_state`, `preview_design_transaction`, `export_solution_ddr`, `analyze_solution`
- **Record writes & remote runtime (write-admitted on writable DB):** `create_record`, `update_record`, `delete_record` (local), plus `run_script`, `remote_create_record`, `remote_update_record`, `remote_delete_record` (remote FMS)
- **Native design writes (`[Full Access]` on writable local/hosted `.fmp12`):** full schema/graph/relationship/value-list CRUD, calculation/auto-enter/validation/lookup setters, full script/layout/object/part/theme authoring, custom functions, file options, external data sources, container directories, custom menus, Security (`upsert_account`, `upsert_privilege_set`, `upsert_extended_privilege`), and atomic `apply_design_transaction` (remote `fms-http` supports official OData v4 table/field/index DDL; use **Dev on openFM, Promote to FMS** below for full script/layout/relationship releases to production FMS)

### Alpha notes

- **Token lifetime:** Agent tokens are short-lived and stored in memory only (60-minute default lifetime, 30-minute idle timeout; server restarts invalidate active tokens; revoke early via `DELETE /api/client/v1/agent-token`; no OAuth or refresh flow yet).
- **One token per database:** Each token is scoped to a single local `.fmp12` database or live remote FileMaker Server file (`fms-http`) and one native FileMaker account.
- **Generation pinning & hot-reload:** Local writes performed through the same MCP session advance its generation automatically (external writes to local files return `410` stale — re-mint to reconnect). On remote `fms-http` connections, OData v4 schema DDL writes refresh the metadata snapshot and mark sibling browser bindings dirty.

---

## Native Design Writes (`apply_design_transaction`)

Accounts admitted with native built-in `[Full Access]` design privileges can author schema, logic, and layout bindings atomically in a single generation using transaction-local `$handle` references:

| Operation | Native `.fmp12` Artifact Written |
|---|---|
| `add_table` | Base table catalog `[3,16]`, collation/ordinal indexes, empty table root & initial fields |
| `add_field` | Field definition `[T,3,5,F]` (`k2`, UUIDs, name/ordinal/type indexes) |
| `update_field_options` | Bounded `required` (text) & `unique` validation with populated-table preflight |
| `add_table_occurrence` | Occurrence node `[3,17,5,O]` (`k2` coordinates/base-table ref, name/ordinal/table indexes) |
| `add_relationship` | Equality relationship `[3,251,5,R]` + predicate node + TO adjacency updates |
| `set_field_calculation` | Unstored local calc `[T,3,5,F,5]` compiled natively to `k4` context, `k5` source tokens, and `k6` prefix-Polish bytecode |
| `upsert_script` | Straight-line script `[17,5,S]` (1–9 steps: `set_field`, `commit_records`, `go_to_layout`, `show_custom_dialog`, `exit_script`) + FileMaker's `[17,1] k8` integrity digest |
| `upsert_layout_object` | Lossless protobuf blob 7 splice (`[4,5,L]` segment 7) for local/related fields & Perform Script buttons |

Failed batches leave the hosted `.fmp12` file byte-identical with zero partial catalog changes.

---

## Working with Production FileMaker Server (EULA-Clean)

openFM interacts with production FileMaker Server using **only** Claris's official, documented interfaces (zero port-5003 wire traffic, zero client spoofing, zero FileMaker binary redistribution):

1. **Live Remote Access (`fms-http`, [`docs/REMOTE-FMS-HTTP-SPEC.md`](docs/REMOTE-FMS-HTTP-SPEC.md)):** Connect `/app/`, MCP, and CLI directly to hosted FMS databases over official **FileMaker Data API** (`/fmi/data/vLatest`) and **OData v4** (`/fmi/odata/v4`) for records, scripts, and table/field/index DDL.
2. **Dev on openFM, Promote to FMS ([`docs/FMS-DEV-PROMOTE-SPEC.md`](docs/FMS-DEV-PROMOTE-SPEC.md)):** For full live authoring of scripts, layouts, relationships, calculations, and security:
   - **Iterate live on openFM:** Work on a copy/clone hosted in openFM with instant native writes, live PWA preview, MCP, and `0 bad blocks` verification.
   - **Verify & Export (`openfm branch` / Portal):** Track content-fingerprinted diffs (`tables`, `fields`, `scripts`, `layouts`, `relationships`) and run the pre-promotion gate (`verifyDesignState` + `FMDeveloperTool --checkConsistency`) before exporting a verified clone or promoting.
   - **Atomic Production Promote (CLI or FMS Companion):** Run `openfm branch promote` or deploy the standalone **FMS Companion** (`npm run companion`) on your licensed FMS host to execute the 7-step atomic **FileMaker Admin API v2** (`CLOSED` → `OPENED`) + customer-licensed **`FMDataMigration`** pipeline with automatic rollback on any failure.

```bash
# Link a live openFM dev file to a production FMS target, verify, and promote:
openfm branch link ./CRMDev.fmp12 --host fms.example.com --database ProductionCRM
openfm branch diff CRMDev
openfm branch verify CRMDev
openfm branch export CRMDev --out ./release/ProductionCRM.fmp12
```

---

## Verification & Compatibility Bounds

All supported behaviors are verified by real end-to-end HTTPS eval suites in `evals/` (no mocked storage) plus external FileMaker consistency and XML readback checks:

- **OData read parity & CRUD:** `evals/run.mjs --scenario all`
- **Selective privileges (`S3-01`–`S3-04`):** `evals/run.mjs --scenario s3`
- **Client API & MCP record editing:** `evals/client/edit.mjs`
- **Native design writes (C2, C3, C4 atomic + held-out):** `evals/client/design-c2.mjs`, `evals/client/design-c3.mjs`, `evals/client/design-c4.mjs`

Explicit compatibility bounds (such as >228-byte segmented text writes, EAR encryption, containers, repeating fields, long-value layout blobs >1 KB, and stored calculation writes — all refused cleanly with HTTP `501` and zero file mutation) are documented in [`docs/compatibility.md`](docs/compatibility.md).

---

## Brand Assets

Vectorized brand marks and lockups live in [`assets/branding/`](assets/branding/):

- [`openfm-mark.svg`](assets/branding/openfm-mark.svg) — Full-color rounded app badge mark
- [`openfm-mark-monochrome.svg`](assets/branding/openfm-mark-monochrome.svg) — Single-color `currentColor` vector mark
- [`openfm-logo-dark.svg`](assets/branding/openfm-logo-dark.svg) — Dark-mode horizontal wordmark lockup
- [`openfm-logo-light.svg`](assets/branding/openfm-logo-light.svg) — Light-mode horizontal wordmark lockup

---

## License

**Functional Source License, Version 1.1, MIT Future License (`FSL-1.1-MIT`)** — see [`LICENSE`](LICENSE).

- **Allowed:** Free to self-host, modify, and use on internal projects, client projects, and paid consulting/development work for your customers.
- **Not allowed:** Repackaging or offering openFM as a competing commercial product or managed service (such as competing openFM hosting or hosted openFM MCP SaaS).
- **Future open source:** Each version automatically converts to the **MIT License** two years after publication.

---

### Trademark Notice

FileMaker and Claris are registered trademarks of Claris International Inc. openFM is an independent project and is not affiliated with, endorsed by, or sponsored by Claris International Inc. or Apple Inc.
