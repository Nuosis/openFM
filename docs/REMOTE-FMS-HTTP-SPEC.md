# Remote FileMaker Server Official HTTPS API Specification (`fms-http`)

**Status:** Active (replaces port-5003 binary wire `src/fms-wire/`)  
**Date:** 2026-12-17 PDT  

## 1. Objective & Compliance Boundary

Replace `openFM`'s undocumented port-5003 binary wire client (`IDL:RCFMP12:1.0` / `Go_iPhone` spoofing) with **100% official, documented, EULA-permitted Claris FileMaker Server HTTPS APIs**:

- **FileMaker Data API (`/fmi/data/vLatest/...`)** — server version probe (`productInfo`), hosted database listing (`GET /databases`), authentication (`POST /databases/{db}/sessions`), layout listing & metadata (`GET /layouts`, `GET /layouts/{layout}`), script listing & execution (`GET /scripts`, `GET /layouts/{layout}/script/{script}`), record CRUD, find/sort/paging, and container upload.
- **FileMaker OData v4 API (`/fmi/odata/v4/{db}/...`)** — schema metadata (`$metadata`), record CRUD fallback, and **live schema DDL** (`POST/PATCH/DELETE /FileMaker_Tables`, `POST/DELETE /FileMaker_Indexes`).
- **Zero port-5003 GIOP/CORBA traffic, zero `Go_iPhone` spoofing, zero binary-extracted auth tables in remote FMS connections.**

Standalone `openFM` hosting and local `.fmp12` mode (`Host`, `src/native/*`) are unaffected and continue to provide full native record, schema, calculation, script, layout, and security authoring.

---

## 2. User & Agent Flows (Acceptance Spec)

### Flow 1 — Connect to a Remote FileMaker Server & Discover Hosted Files
1. User (in `/app/` remote host tab or via `POST /api/client/v1/connections { kind: 'fms-http', host, acceptUntrustedTls }`) enters a bare FMS hostname (or `host:port`, default HTTPS `443`).
2. Server validates host/DNS/IP against SSRF policy (`policy.ts`: blocks loopback/link-local/cloud-metadata, requires operator `allowedCidrs` for private LAN IPs, allows public hosts when `allowPublicHosts !== false`) and probes official `GET /fmi/data/vLatest/productInfo` over TLS.
3. User submits FileMaker account credentials to `POST /api/client/v1/connections/{id}/files`; server calls official `GET /fmi/data/vLatest/databases` with Basic auth and returns the list of accessible hosted databases.
4. Negative controls: loopback/metadata targets are rejected (`403`/`400`); untrusted TLS without operator `allowInsecureTlsOptIn` is rejected (`502` `tls-untrusted`); invalid credentials return `401`.

### Flow 2 — Open Remote File Binding & Inspect Schema, Layouts, and Scripts
1. User signs into a remote hosted file via `POST /api/client/v1/session` or `POST /api/client/v1/agent-token` (or MCP `connect_saved_host`) with `kind: 'fms-http'`.
2. Server authenticates against official Data API (`POST /fmi/data/vLatest/databases/{db}/sessions`, immediately closing the session in `finally`) and/or OData v4 (`GET /fmi/odata/v4/{db}/$metadata`), then fetches:
   - OData `$metadata` CSDL XML (tables, fields, types, nullable/keys, navigation properties / relationships)
   - Data API `GET /layouts` + `GET /layouts/{layout}` (layouts, portals, value lists)
   - Data API `GET /scripts` (scripts)
3. Server constructs an `FmsHttpSnapshot` implementing `ReadSnapshot`, so `inspect_schema`, `/api/client/v1/databases/{dbId}/schema`, `/layouts`, `/records`, and PWA table/form views work over official HTTPS without port 5003.

### Flow 3 — Live Remote Record CRUD, Paging & Script Execution
1. Against an `fms-http` binding, record reads (`query_records`, `/records`), creates (`create_record` / `remote_create_record`), updates (`update_record` / `remote_update_record`), deletes (`delete_record` / `remote_delete_record`), and script runs (`run_script`) execute through official Data API / OData v4 (`remote-runtime.ts`, `remote-read.ts`).
2. Data API session tokens are always closed in `finally` and never logged.

### Flow 4 — Live Remote Schema DDL (OData v4) vs. Unsupported Live Design Ops
1. Against an `fms-http` binding, `add_table`, `add_field`, `delete_table`, and `delete_field` (and `apply_design_transaction` batches containing only those ops) execute live against official FMS OData v4 DDL (`POST/PATCH/DELETE /fmi/odata/v4/{db}/FileMaker_Tables`), then refresh `FmsHttpSnapshot` from `$metadata` and bump the binding generation.
2. Unsupported live remote design operations (`upsert_script`, `delete_script`, `upsert_layout`, `upsert_layout_object`, `add_relationship`, `upsert_account`, etc.) return HTTP `501` (`remote-design-unsupported-live`) with a clear message noting that Claris FMS does not expose a live HTTPS API for scripts/layouts/relationships (and that full native design authoring is available on local/openFM-hosted `.fmp12` files).
3. Local/openFM-hosted `.fmp12` files remain 100% unaffected and continue supporting every design operation natively.

### Flow 5 — Zero Port-5003 Residue
1. `src/fms-wire/` is completely deleted from the repository.
2. `rg "Go_iPhone|IDL:RCFMP12|omniINSPOA|FMRPO|RCUploadWithLock|RCDownloadWithLock|fms-wire" src/` returns zero matches.
3. Client PWA builds cleanly (`npm run build:client`) and all backend evals pass.
