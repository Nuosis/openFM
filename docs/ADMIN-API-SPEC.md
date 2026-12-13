# openFM Server Admin API & Remote CLI — Flow Spec

Status: **active** (requested by Marcus, 2026-12-13 PDT)

## Scope

Extend openFM with a FileMaker Admin API v2-equivalent HTTPS administration interface (`/fmi/admin/api/v2/...`) and matching remote `openfm admin ...` CLI commands, while preserving all existing OData v4, Client API v1, PWA (`/app/`), MCP (`/mcp`), and OS locking (`flock(2)` / `O_EXLOCK`) guarantees.

## Actors & Credentials

- **Server Administrator**: Operator holding server-level admin credentials bootstrapped out-of-band on the server host into a private `0600` credentials file (`admin.credentialsFile`, defaulting to `runtime/admin.json`, never in git, scrypt-hashed).
- **Unauthenticated / Wrong-Credential Caller**: Caller with missing, malformed, expired, revoked, or wrong credentials.
- **Database Client**: Existing OData v4 / Client API v1 / MCP caller authenticating against native `.fmp12` accounts.

## API Surface (`/fmi/admin/api/v2`)

All endpoints are HTTPS-only, return JSON envelopes (`{ response, messages }` on success; `{ response: {}, messages, error: { code, message } }` on failure), never emit CORS headers, and set `Cache-Control: no-store`.

1. **Authentication**
   - `POST /fmi/admin/api/v2/user/auth`: HTTP Basic Auth (`Authorization: Basic <base64(user:pass)>`). Issues an `HS256` JWT Bearer token bound to an active server-side session (`jti`) with configurable TTL (default 15 minutes).
   - `DELETE /fmi/admin/api/v2/user/auth` (with `Authorization: Bearer <token>`) and `DELETE /fmi/admin/api/v2/user/auth/:token`: Immediately revokes the admin token.

2. **Server Metadata / Status**
   - `GET /fmi/admin/api/v2/server/metadata` (and alias `GET /fmi/admin/api/v2/server/status`): Returns server health, version, Node/platform metadata, uptime, `publicOrigin`, `readOnly`, `hostingRoot`, database counts, and active transaction count.

3. **Database Lifecycle**
   - `GET /fmi/admin/api/v2/databases`: Lists all configured databases with live status (`NORMAL` | `CLOSED` | `REFUSED`), `isOpen`, `file`, `readOnly`, `generation`, `sha256`, `sizeBytes`, `openedAt`, and refusal info if any.
   - `GET /fmi/admin/api/v2/databases/:name`: Returns live status and metadata for one database (`404` if unknown).
   - `POST /fmi/admin/api/v2/databases/upload`: Streams raw `.fmp12` bytes (`Content-Type: application/octet-stream`) with query parameters `name` (required), `file` (optional, defaults to `<name>.fmp12`), `open` (`true`|`false`, default `true`), `readOnly` (`true`|`false`, default `false`). Validates filename/name (no path traversal, no symlinks, `.fmp12` suffix, not `.fmr-*`), stages to a `0600` exclusive-locked temp file in `hostingRoot`, enforces `maxUploadBytes`, validates native `.fmp12` structure & schema, atomically links into place without overwriting existing files, persists `config.json`, and admits/opens live if `open=true`.
   - `PATCH` / `POST /fmi/admin/api/v2/databases/:name/operations` (and direct `PATCH /fmi/admin/api/v2/databases/:name`): JSON body supporting:
     - `operation`: `"open"` | `"close"` | `"remove"` | `"readonly"` (plus optional `force`, `keepFile` for `remove`)
     - `status`: `"OPENED"` (admits/locks/opens a closed database) or `"CLOSED"` (drains in-flight transactions on that database, retires snapshot, releases per-file lock, revokes client/MCP bindings for that database, marks closed).
     - `readOnly`: `true | false` (serialized with the database's write queue; persisted to `config.json`).
   - `DELETE /fmi/admin/api/v2/databases/:name`: Removes a database from config and deletes its `.fmp12` file (unless `?keepFile=true`) plus its `.fmr-state` tx journal. Refuses with `409` if open unless `?force=true` (which cleanly closes/drains first).

## CLI Surface (`openfm admin ...`)

- `openfm admin init --config <path> --username <user>`: Local bootstrap utility (invokes server bootstrap or writes scrypt credentials file atomically with `0600`).
- `openfm admin login`: Authenticates against `/fmi/admin/api/v2/user/auth` and prints token metadata (or saves to `--token-file` with `0600`).
- `openfm admin logout`: Revokes an active admin token.
- `openfm admin status`: Displays `GET /fmi/admin/api/v2/server/status`.
- `openfm admin databases` / `openfm admin db list|get`: Lists or inspects hosted databases.
- `openfm admin upload <local.fmp12> --name <db> [--file <name.fmp12>] [--closed] [--read-only]`: Uploads and hosts a `.fmp12` file over HTTPS.
- `openfm admin open <name>`: Opens a closed database.
- `openfm admin close <name>`: Closes an open database.
- `openfm admin readonly <name> --on|--off`: Toggles per-database read-only mode.
- `openfm admin remove <name> [--force] [--keep-file]`: Removes a database.

## Flow Acceptance Criteria & Authoritative Readbacks

1. **Uninitialized Fail-Closed**: Starting openFM without an initialized admin credentials file (or with a missing/unreadable/world-readable credentials file) causes all `/fmi/admin/api/v2/*` endpoints to fail closed (`503 admin-uninitialized`), while OData v4, Client API v1, PWA, and MCP continue operating normally.
2. **Bootstrap & Login**: Running `src/server/admin-init.ts` creates a `0600` scrypt credentials file (no plaintext password). `POST /fmi/admin/api/v2/user/auth` with valid Basic Auth returns `200` and a JWT Bearer token; `GET /fmi/admin/api/v2/server/status` with that token returns `200` and live server metadata.
3. **Auth Negative Cases, Expiry, Revocation & Lockout**:
   - Missing/malformed/tampered/wrong-alg Bearer tokens return `401`.
   - Wrong username or password returns `401` with uniform message.
   - Repeated failed logins trigger lockout (`429` with `Retry-After`).
   - Short-TTL token expires and returns `401`.
   - `DELETE /fmi/admin/api/v2/user/auth` immediately revokes the token; subsequent calls return `401`.
   - Audit and access logs contain zero plaintext passwords, Basic headers, or Bearer tokens.
4. **Upload Validation & Atomic Hosting**:
   - Uploading non-`.fmp12` bytes, truncated data, path-traversal names (`../evil.fmp12`), `.fmr-*` names, or oversized payloads is rejected (`400`/`413`) with zero leftover temp files in `hostingRoot` and unchanged `config.json`.
   - Uploading a valid `.fmp12` file with `open=true` places the file in `hostingRoot`, persists it in `config.json`, opens it live, and immediately makes it queryable via OData v4 (`/fmi/odata/v4/<name>/$metadata`) and Client API v1.
   - Uploading a duplicate database name or existing filename returns `409` without touching the existing file.
5. **Live Close, ReadOnly Toggle, Re-Open & Remove**:
   - `PATCH .../databases/:name` with `{ "readOnly": true }` immediately causes OData/Client writes to return `405` while reads succeed; `{ "readOnly": false }` restores writes.
   - `PATCH .../databases/:name` with `{ "status": "CLOSED" }` drains in-flight work, revokes active client/MCP sessions for that database, releases the per-file OS lock (readback: another process or file open is no longer blocked by `EAGAIN`), and causes OData/Client requests to return unavailable (`503`).
   - `PATCH .../databases/:name` with `{ "status": "OPENED" }` re-acquires the lock and restores OData/Client availability.
   - Server restart preserves `databases` list, `readOnly`, and `closed` state from `config.json`.
   - `DELETE .../databases/:name` refuses while open (`409`); succeeds when closed (or with `?force=true`), removes the entry from `config.json`, unlinks the `.fmp12` file (unless `?keepFile=true`), and cleans up `.fmr-state` tx journal so re-uploading the same name succeeds cleanly.
6. **CLI End-to-End & Linux/Docker Parity**:
   - `openfm admin status|databases|upload|close|open|readonly|remove` work end-to-end over HTTPS against both macOS (`O_EXLOCK`) and Linux/Docker (`node:26-slim`, `flock(2)`).
   - Live deployment on `https://openfm.claritycustomsoftware.com` passes smoke/lifecycle verification with clean teardown of any test database.
