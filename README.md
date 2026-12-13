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
See [`cli/README.md`](cli/README.md) for full CLI documentation, or install locally right away:

```bash
pip install ./cli
openfm --url https://127.0.0.1:7443 --ca runtime/tls/ca.pem -d MyApp -a Admin schema
```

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

MIT — see [`LICENSE`](LICENSE).
