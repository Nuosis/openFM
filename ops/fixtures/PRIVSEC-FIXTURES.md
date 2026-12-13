# Native Restricted Privilege Fixtures (`PrivSecA` & `PrivSecB`) — fmr-FX4

Prepared 2026-12-11 PDT for W2 S1-02/R2 fixture coverage (`runs/assess-S1/ASSESSMENT.md:404` correction item 3).

## 1. Generation pipeline (standard FileMaker tools, headless)

Builder: [build_privilege_fixtures.py](file://<repo-root>/ops/fixtures/build_privilege_fixtures.py)  
Local evaluator: [evaluate_privilege_fixtures.mjs](file://<repo-root>/ops/fixtures/evaluate_privilege_fixtures.mjs)

All authoring runs headlessly on local copies of Claris's bundled starter template (`/Applications/FileMaker Pro.app/Contents/Resources/DynamicTemplates/Contacts/en.fmp12`, SHA-256 `6f35888d3f3f05db42e8e184905203cc2a2529f6d8807ad41bbe5d6fbb58e78a`) with no FileMaker Pro GUI, no live FileMaker Server contact, and no customer files:

1. Copy starter template into a throwaway run directory under `fixtures/runs/fx4-privsec-build-<stamp>/`.
2. `runtime/tools/fm26.0.3/bin/FMDeveloperTool --saveAsXML` exports the base `FMSaveAsXML 2.3.0.0` structure.
3. Author schema + security XML (`<Db>.xml`) with two related base tables, unconditional built-in sets, four custom restricted privilege sets using FileMaker's native XML form:
   - `<Records Custom="True"><Custom><ObjectList>...</ObjectList></Custom></Records>`
   - `<Table type="existing">` (`View`, `Edit`, `Create`, `Delete` set to `ReadWrite` / `NoAccess` / `Calculation` with `<Calculation><TableOccurrenceReference .../><Text>Owner = Get ( AccountName )</Text></Calculation>`) plus `<Table type="New">`
   - `<Fields access="ReadWrite">` for all-fields on view-only/calc tables, or `<Fields access="Custom">` with direct `<Field type="existing" access="ReadOnly|NoAccess"><FieldReference .../></Field>` and `<Field type="New" access="NoAccess"/>` children. *(Tool quirk verified against `FMUpgradeTool 26.0.3`: `<Fields access="ReadOnly"/>` without `<Field>` children drops into the custom-field branch and persists `NoAccess` (`01`), whereas `<Fields access="ReadWrite"/>` persists `03` ("all fields"), matching FileMaker's built-in `[Read-Only Access]` `1003`.)*
4. Author sidecar `records_en.xml` (`<Data><AddAction><Records><BaseTableReference .../><RowList>...</RowList></Records></AddAction></Data>`) with completely distinct synthetic rows per file.
5. `runtime/tools/fm26.0.3/bin/FMUpgradeTool --generateDBFile -src_path <Db>.xml` generates the native `.fmp12` with populated synthetic records and native indexes (`Nodes succeeded: 67. Nodes failed: 0.`).
6. `runtime/tools/fm26.0.3/bin/FMDeveloperTool --changeAccountPassword` sets independent per-file synthetic passwords stored only in `fixtures/private/privsec-credentials.json` (mode `0600`, git-ignored, never printed or logged).
7. Verify on throwaway copies:
   - `runtime/tools/FMDeveloperTool-21.1.1 --checkConsistency` -> `no problems, 0 bad blocks`
   - Fresh `FMDeveloperTool 26 --saveAsXML` readback -> build script asserts every custom table rule, owner-predicate calculation text, and per-field access map persisted verbatim
   - Native readback via `vendor/fmp12-reader` confirms exact record counts, decoded synthetic values, and raw `[23,2,5,<set>]` bytes.
8. Freeze read-only (`0440`) into `fixtures/originals/` and write manifests.

## 2. Frozen originals & manifests (two-file isolation)

| Database | Frozen path | Bytes | SHA-256 | Synthetic records |
|---|---|---:|---|---|
| `PrivSecA` | `fixtures/originals/PrivSecA-populated.fmp12` | 294,912 | `d46268f23ddc1b3c3931ce088cd6abf2d14f584a5dd64395ab304570df206937` | `PublicItems`: 4 (`A-ITEM-001..004`), `RestrictedNotes`: 3 (`A-NOTE-001..003`) |
| `PrivSecB` | `fixtures/originals/PrivSecB-populated.fmp12` | 294,912 | `50d16d59ea0eb3e314c104b6f749f775aabd8864838e83d3d4b3051db9fb0f86` | `PublicItems`: 4 (`B-ITEM-001..004`), `RestrictedNotes`: 3 (`B-NOTE-001..003`) |

- Full build manifest (redacted log, git-ignored): `fixtures/privsec-fixture-manifest.json`
- Sanitized fixture manifest: `evidence/privsec-fixture-manifest.json`
- Sanitized local evaluation report: `evidence/privsec-eval-report.json`
- Private credentials file (mode `0600`, git-ignored): `fixtures/private/privsec-credentials.json`

Both files share identical table/occurrence/account structures with independent file/object UUIDs, independent per-file passwords, and distinct synthetic rows (`PrivSecA` has 2 `owner_alice` / 1 `owner_bob` / 1 `shared` items; `PrivSecB` has 1 `owner_alice` / 2 `owner_bob` / 1 `shared` items).

## 3. Schema, privilege sets, and observed native bytes

Tables & relationship:
- `PublicItems` (base table `130`, TO `1065090`): `PrimaryKey` (Text, unique + notEmpty), `ItemCode` (Text), `Title` (Text), `Owner` (Text), `SecretNote` (Text), `Salary` (Number)
- `RestrictedNotes` (base table `131`, TO `1065091`): `PrimaryKey` (Text, unique + notEmpty), `ItemFK` (Text), `Owner` (Text), `Body` (Text), `ConfidentialCode` (Text)
- Relationship `1`: `PublicItems::PrimaryKey = RestrictedNotes::ItemFK`

All listed accounts are enabled native FileMaker accounts whose privilege sets grant both `fmodata` and `fmapp` natively (so policy is the sole restriction):

| Account | PrivSet ID & Name | Authoring Intent | Raw `[23,2,5,id]` Bytes |
|---|---|---|---|
| `Admin` | `1` `[Full Access]` | Unconditional full access | root `k2=5503`, `k10=9fff`; no `child(5)` |
| `reader` | `3` `[Read-Only Access]` | Unconditional read-only all tables/fields | root `k2=1003`, `k10=0304`; no `child(5)` |
| `table_limited` | `4` `Table Restricted` | `PublicItems` View=all, all fields; `RestrictedNotes` NoAccess; New NoAccess | root `k2=0001`; `t130 k2=1003`; `t131 k2=0001` |
| `field_limited` | `5` `Field Restricted` | `PublicItems` View=all, `PrimaryKey`/`ItemCode`/`Title`/`Owner` ReadOnly, `SecretNote`/`Salary`/New NoAccess; `RestrictedNotes` NoAccess | root `k2=0001`; `t130 k2=1001`, `f1..f4=02`, `f5..f6=01`; `t131 k2=0001` |
| `owner_alice`, `owner_bob` | `6` `Owner Predicate` | `PublicItems` & `RestrictedNotes` View=`Owner = Get ( AccountName )`, all fields; New NoAccess | root `k2=0001`; `t130 k2=2003` + `child(7)` (`k4/k5/k6`); `t131 k2=2003` + `child(7)` (`k4/k5/k6`) |
| `combo_limited` | `7` `Table Field Owner Restricted` | `PublicItems` View=`Owner = Get ( AccountName )` + `SecretNote`/`Salary`/New NoAccess; `RestrictedNotes` NoAccess | root `k2=0001`; `t130 k2=2001`, `f1..f4=02`, `f5..f6=01`, `child(7)` (`k4/k5/k6`); `t131 k2=0001` |

## 4. Local HTTPS evaluation (`evaluate_privilege_fixtures.mjs`)

Run: `node ops/fixtures/evaluate_privilege_fixtures.mjs` (isolated local `fm-rebuild` HTTPS server on an ephemeral localhost port using read-only disposable hosting copies and `runtime/tls/ca.pem`).

- Latest run (served-build provenance + lossless 70-request readback + complete error-only denial validation, `fmr-FX4-readback`): `fixtures/runs/fx4-eval-20261211T231509` (prior runs `fixtures/runs/fx4-eval-20261211T230207` and `fixtures/runs/fx4-eval-20261211T231110` retained unchanged).
- Sanitized summary report: `evidence/privsec-eval-report.json` (`schema: fm-rebuild/privsec-eval-report/3`, zero credentials, zero raw allowed response payloads embedded in tracked repo JSON). Publication of tracked `evidence/privsec-eval-report.json` is gated on the secret/Basic-token/`Set-Cookie` scan across both run-local artifacts and the serialized candidate tracked JSON before writing any tracked bytes (`fmr-FX4-publication-B1`): on detection, tracked publication is suppressed completely (preserving any prior tracked report untouched, omitting headers, request IDs, and checks from tracked output), protected run-local evidence (`0600`) is retained, a non-sensitive withholding notice is emitted, and the evaluator exits nonzero. (Note: `evidence/privsec-eval-report.json` and `fixtures/runs/fx4-eval-20261211T231509/` are preserved from the prior run; this publication-boundary fix was verified offline with synthetic controls and did not rerun the server.)
- Run-local lossless readback artifacts (`0600`, under `fixtures/runs/fx4-eval-20261211T231509/`):
  - `served-build.json`: before/after effective runtime manifest covering all 105 files (`src/**`, `vendor/**`, `package.json`, `ops/fixtures/evaluate_privilege_fixtures.mjs`), `git HEAD` `b1cc81c5b36fabb79b5896277f50226f4b652107`, `git_dirty: true`, `immutable_commit: false`, `stable_during_run: true`, `effective_runtime_sha256: 0a223504be9341683abb70723993ec3db26d88ea249f8f40c65060d640fae840`, and all 8 dirty effective-runtime files with per-file SHA-256 digests.
  - `responses/001.bin` .. `responses/070.bin`: exact lossless raw HTTP response bytes for all 70 requests (20 allowed + 50 denied; `withheld_body_bytes_total: 0`).
  - `exchanges.json`: 70 correlated exchanges linking `index`, `db`, `account_ref`, `path`, `status`, fresh `request_id`, safe `response_headers`, explicit `withheld_request_headers: ["authorization"]`, `withheld_response_headers: []`, `body_file`, `body_bytes`, `body_sha256`, `body_utf8_lossless`, `withheld_body_bytes: 0`, and 1-to-1 verified `log_correlation` into `logs/access.jsonl` and `logs/audit.jsonl`.

Result: **76 PASS / 0 FAIL** across both `PrivSecA` and `PrivSecB`:
- **Normal allowed reads (`admin`, `reader` — 20/20 PASS):** `$metadata` (with `Permission/Read` annotations for `reader`), `PublicItems` (4 distinct file-specific synthetic rows + numeric `Salary`), `RestrictedNotes` (3 distinct rows), `$expand=RestrictedNotes`, and `$filter=Owner eq 'owner_alice'` (2 rows on `PrivSecA` vs 1 row on `PrivSecB`). All 20 exact raw bodies and safe headers are preserved losslessly in `responses/*.bin` and `exchanges.json` for independent verification.
- **Normal denied reads (`table_limited`, `field_limited`, `owner_alice`, `owner_bob`, `combo_limited` — 50/50 PASS):** every `$metadata`, table read, `$select` (public and hidden fields), hidden-field `$filter`/`$orderby`, cross-owner `$filter`, `$count`, and `$expand` request is validated by `validateDeniedResponse` against the complete error-only local S1 contract (HTTP `501`, exact expected `Content-Type`, exact JSON/XML error-only envelope with no extra fields/elements/records/counts/schema/trailing bytes, exact FMS code `9`, fixed non-data-bearing message `(9): Access denied`, exact byte-for-byte equality with the independently specified permitted local denial body, plus retained leak-marker checks):
  - **10/10 `$metadata` denials (XML):** `501`, `application/xml;charset=utf-8`, `171` bytes, SHA-256 `656bf3b2224efcbb9c44da059e8ed841d366a938937482f4c8df9ab475fcbda9`, exact body `<?xml version="1.0" encoding="utf-8"?><m:error xmlns:m="http://docs.oasis-open.org/odata/ns/metadata"><m:code>9</m:code><m:message>(9): Access denied</m:message></m:error>`.
  - **40/40 data/count/filter/orderby/expand denials (JSON):** `501`, `application/json;charset=utf-8`, `53` bytes, SHA-256 `6dc259efb756730ed4f3b27429767bd378ed1df033379cdc51e23f7f011df7fd`, exact body `{"error":{"code":"9","message":"(9): Access denied"}}`.
- **Provenance, readback, audit, redaction & digest integrity (6/6 PASS):** served runtime files stayed byte-identical before/after run; all 70 exchanges saved losslessly and correlated 1-to-1 with unique `request_id`s, `access.jsonl` (70 lines, exact status & byte length), and `audit.jsonl` (20 `authenticate` allows + 20 `authorize` allows + 50 `unsupported-policy:per-table-record-access-present (9)` denials); zero fixture passwords, Base64 Basic tokens, or `Set-Cookie` headers appear in any log or saved run artifact; original and hosted `.fmp12` SHA-256 digests are unchanged after shutdown.

### Bounded claim
This evaluation is bound to the exact dirty shared working tree at `HEAD` `b1cc81c5b36fabb79b5896277f50226f4b652107` identified by `effective_runtime_sha256` `0a223504be9341683abb70723993ec3db26d88ea249f8f40c65060d640fae840` (not an immutable commit) and proves only that this served build denies all 50 tested restricted-account requests on `PrivSecA` and `PrivSecB` at authentication with exact, fixed, non-data-bearing `501`/code-`9` JSON/XML error bodies while admitting unconditional `Admin` and `reader` accounts with isolated per-file synthetic records, with lossless run-local response/header readback for independent inspection. It does **not** prove FMS 21 parity for restricted profiles, partial-admission S3 enforcement, hidden-field inference resistance under an admitted restricted profile, or account-state/lockout behaviors listed in §5.

## 5. Remaining coverage for S1-02 (and adjacent S1-04 / S3 gates)

These fixtures close the **native restricted table, field, and record (owner predicate) privilege fixture gap** (R2 / S1-02 / S1-04 / future S3). The following S1-02 items remain uncovered and out of scope for this packet (not fabricated or probed):

1. **Account-state native fixtures (R1 / S1-02):**
   - `must-change` password account (`k10` bit `0x40000`)
   - `expired` password account (`k12` privilege-set expiry days exceeded relative to `k10` date)
   - `external` / group account (non-zero account type byte `k2`)
   - `malformed-verifier` native fixture (deliberately corrupted/non-standard `k6` verifier)
   - Note: creating these requires either FileMaker Pro/Admin authoring (for genuine must-change/expired/external states) or controlled binary crafting (for malformed-verifier), neither of which was performed here (no credential manipulation / no desktop FileMaker Pro).
2. **FMS 21 oracle captures for `PrivSecA` / `PrivSecB`:**
   - Local evaluation verified `fm-rebuild`'s S1 deny-until-decoded behavior (`501` / code `9`) against genuine FileMaker-authored restricted privilege sets.
   - Comparing FMS 21's live OData responses for `table_limited`, `field_limited`, `owner_alice`, `owner_bob`, and `combo_limited` (needed when S3 admits per-table/per-field/owner-predicate policies rather than denying them in S1) requires an authorized oracle capture run (no live FMS access was performed here).
3. **Lockout expiry timing (S1-02 / S1-06):**
   - The 5-minute lockout expiry window remains un-replayed (no authentication/lockout probing was performed here).
4. **S1-04 hidden-field inference under an *admitted* restricted profile:**
   - Currently S1 denies all custom per-table/per-field/owner-predicate privilege sets at authentication (`501` / code `9`), preventing hidden-field inference by full denial. Evaluating *admitted* partial field/record reads (filtering/sorting/counting/expanding when a user is allowed to sign in to a restricted profile) awaits S3 policy admission plus FMS 21 reference captures on these fixtures.
