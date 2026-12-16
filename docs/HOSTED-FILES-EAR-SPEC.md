# Hosted Files & EAR Read/Write Flow Specification

This specification defines the user flows, security boundaries, Encryption at Rest (EAR) read/write contract, and acceptance criteria for hosting and serving `.fmp12` files from the openFM Developer Portal (`/portal/`).

## 1. User Flows

### Flow 1 — Upload & Serve a Standard `.fmp12` File
1. Signed-in `/portal/` user opens the **Hosted Files** section of their dashboard.
2. User selects a `.fmp12` file (with optional display name and `readOnly` flag) and clicks **Upload & Host**.
3. Server validates the `.fmp12` header (`HBAM7` or `HBAMe`), stores the file atomically inside the user's isolated directory `<hostingRoot>/hosted/<userId>/<fileId>.fmp12`, registers it with `Host`, and opens it immediately (if `HBAM7`).
4. Dashboard displays the hosted file with status `Serving`, file size, OData/MCP endpoint name, and controls: **Open in Client (`/app/`)**, **Stop Serving**, **Read-Only toggle**, **Download**, **Replace**, and **Delete**.

### Flow 2 — Upload, Authenticate & Serve an EAR (`.fmp12` `HBAMe`) File
1. Signed-in `/portal/` user uploads an EAR-encrypted `.fmp12` file (`HBAMe` format).
2. Server detects `HBAMe` from sector 0, extracts any embedded hint text, stores the file encrypted on disk (never writing plaintext `.fmp12` bytes to disk), registers it with `Host` in `closed` state, and records `encrypted: true`, `hasStoredPassphrase: false`.
3. Dashboard displays the file with status `Locked (EAR)` and shows the file's hint (if present) alongside an **Unlock** control.
4. Submitting an invalid EAR key returns HTTP `401` (`ear-invalid-passphrase`) and keeps the file `Locked (EAR)` without persisting the key.
5. Submitting the valid EAR key verifies decryption against sector 1 and schema parse via `FmpDatabase`, encrypts the key at rest with `AES-256-GCM` (`PortalStore.encryptSecret` using the `0600` `portal.key`), supplies it to `Host`, opens the database, and transitions status to `Serving`.
6. Plaintext EAR keys are never returned in any API response or written to server logs.

### Flow 3 — Power-Cycle & Server Restart Persistence (No Re-Authentication)
1. For a `Serving` EAR file that was previously unlocked, the user clicks **Stop Serving**.
2. `Host.closeDatabase` drains in-flight writes, retires the snapshot, and releases the file lock. Status transitions to `Stopped` while the encrypted EAR key remains safely stored.
3. User clicks **Start Serving** (without re-entering the EAR key). Server decrypts the stored EAR key in memory, supplies it to `Host`, opens the file, and transitions status back to `Serving`.
4. Across a full openFM server process restart, any hosted file whose persisted desired state is `serving` is automatically re-registered and opened — including EAR files with a persisted encrypted key — without requiring user re-authentication.
5. Clicking **Lock & Forget Key** closes the database, clears the in-memory key in `Host`, and purges `encryptedEarPassphrase` from `PortalStore`, returning the file to `Locked (EAR)` so future serving requires re-authentication.

### Flow 4 — Full EAR Read + Write Support (Records & Native Design)
1. While an authenticated EAR file is `Serving`:
   - Native reads (Client API, OData, MCP, schema/layout/record queries) read seamlessly through `FmpDatabase(source, passphrase)`.
   - Native record writes (create, update, delete) and native design writes (e.g., `add_field`, `add_table`, layout/script edits) decrypt the current `HBAMe` bytes in memory to a working `HBAM7` buffer, run openFM's existing native write planner + consistency verification, verify no sector payload overflows into the 32-byte `HBAMe` trailer (`4064..4095`), re-encrypt modified/new sectors with fresh random 16-byte IVs under the file's derived AES-256-CBC key while preserving sector-0 `HBAMe` header/hint/salt and updated SCN, verify round-trip `FmpDatabase` readback on the re-encrypted buffer, and commit atomically through `Host`'s stage -> durable intent -> rename -> `fsync` pipeline.
2. On disk, the committed `.fmp12` file remains valid `HBAMe` ciphertext (`format === 'HBAMe'`); plaintext `.fmp12` bytes never touch disk.
3. Subsequent reads (and reads after a Stop -> Start power cycle or server restart) observe the committed record and design changes.

### Flow 5 — Core Server Hosting Operations & Tenant Isolation
- **Read-Only Toggle:** Toggling `readOnly` calls `Host.setDatabaseReadOnly` live and persists the flag; writes are refused while read-only is enabled.
- **Download:** Streams a consistent `.fmp12` backup of the hosted file (for EAR files, the encrypted `HBAMe` file on disk).
- **Atomic Replace:** Accepts a new `.fmp12` upload, validates it, closes/swaps/re-opens (re-checking EAR status and clearing any stale key if the new file is EAR and fails verification), and rolls back on failure.
- **Delete:** Closes the database, removes it from `Host`, deletes the `.fmp12` file and journal, and removes the `PortalStore` record.
- **Open in Client:** Launches `/app/?db=<dbName>` for any `Serving` file.
- **Tenant Isolation:** Every `/api/portal/v1/hosted-files/*` route enforces `record.userId === sessionUser.id`. Cross-user requests return `404`.

## 2. Acceptance Criteria (for Independent `gpt-6.1-sol` Assessment)

- **HF1 — Standard Upload & Serve:** Signed-in user uploads a standard `.fmp12` file in `/portal/`; file appears as `Serving`, persists across reload, and **Open in Client** navigates to `/app/` for that database.
- **HF2 — EAR Upload, Hint & Authentication:** Signed-in user uploads an EAR (`HBAMe`) `.fmp12` file; file appears as `Locked (EAR)` with its hint displayed; wrong key is rejected with clear error and remains locked; valid key unlocks it to `Serving`; disk `portal.json` contains `encryptedEarPassphrase` and zero plaintext key.
- **HF3 — Power Cycle Without Re-Authentication:** On the unlocked EAR file, user clicks **Stop Serving** (status becomes `Stopped`), then **Start Serving** (status returns to `Serving`) with zero re-authentication prompt.
- **HF4 — EAR Read + Record Write + Design Write Persistence:** While serving, the EAR file serves reads and accepts both a record write and a native design write; on-disk `.fmp12` header remains `HBAMe` (encrypted at rest); readback after Stop -> Start power cycle confirms both writes persisted.
- **HF5 — Lock/Forget, Read-Only, Download & Delete:** Read-Only toggle persists and updates badge; **Download** returns valid `.fmp12` bytes; **Lock & Forget Key** returns EAR file to `Locked (EAR)` and removes `encryptedEarPassphrase` from disk; **Delete** removes the file from UI, `Host`, and disk.
- **HF6 — Tenant Isolation & Clean Console:** A second signed-in portal user cannot see or control the first user's hosted files (UI list empty; API returns 404); zero uncaught browser exceptions or unexpected 4xx/5xx responses.
