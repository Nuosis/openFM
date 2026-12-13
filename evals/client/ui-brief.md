# C1a browser client — UI assessment brief (source-free)

For the independent UI assessor. Drive the running app through a **headless/background** browser only; never take focus on the host desktop, never open FileMaker Pro, never touch `/Library/FileMaker Server`. Score each criterion PASS / FAIL / NOT ASSESSED with a screenshot and an authoritative readback. Do not read `src/`, diffs or commit contents; this brief plus the frozen cases are the reference.

## 1. Candidate

| Item | Value |
|---|---|
| Entry | `https://127.0.0.1:7443/app/` (or the candidate base URL the coordinator gives you) |
| Build identity | `GET <base>/app/build.json`: source commit, `sourceDirty`, build time and sha256 of every served file. Record it with your verdict. |
| Start (coordinator) | `sh ops/dev/prepare-runtime.sh` once, then `npm start` (builds the client into `build/client/`, then serves `runtime/config.json`). The server reads the client build at startup, so a rebuild needs a restart. |
| Hosted files | `Charts`, `Flicks` (public sample copies), `NativeCore`, `NativeOther` (schema fixtures, no layouts or records) |
| Frozen reference | `evidence/client-read-cases.json` (cases A1–A8) and `docs/client-compatibility.md` §1–§5 |

### TLS trust (local CA)

The server certificate is issued by the local CA at `runtime/tls/ca.pem` (SAN `127.0.0.1`, `localhost`). Do not add it to the system keychain.

1. Prove the chain outside the browser: `curl --cacert runtime/tls/ca.pem -sS -o /dev/null -w '%{http_code}\n' <base>/app/` → `200`; without `--cacert` curl must fail verification.
2. In the browser, pin only this server's key: compute `openssl x509 -in runtime/tls/server.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64` and launch a throwaway profile with `--ignore-certificate-errors-spki-list=<that value>` (or an automation context that ignores certificate errors, only after step 1 passed).

### Credentials

- Charts and Flicks: account `Admin` with the blank credential the public samples ship with. Charts is admitted through the audited development override `devGrantClientToFullAccess`; Flicks `Admin` is admitted natively.
- Denial cases: `fixtures/private/credentials.json` → `NativeCore.{admin, editor, reader}` (mode 600). Read at run time; never print, log or put values in reports.

### Readback (same origin, outside the browser)

Sign in with curl and a cookie jar; send `Origin: <base>` on every state-changing request and `X-CSRF-Token` from the sign-in response.

| Purpose | Request |
|---|---|
| Sign in | `POST /api/client/v1/session` body `{"database","account", <credential field>}` → `data.database.id`, `data.csrfToken`, cookie |
| Files of this session | `GET /api/client/v1/databases` |
| Layouts / render model | `GET /api/client/v1/databases/{dbId}/layouts`, `/layouts/{layoutId}` |
| View (ephemeral, no write) | `POST /api/client/v1/databases/{dbId}/views` `{"layoutId","find","sort","pageSize"}`; `PATCH /views/{viewId}` `{"find","sort"}`; `GET /views/{viewId}/records?cursor=` |
| Portal rows | `GET /views/{viewId}/records/{recordId}/portals/{objectId}?cursor=` |
| Value list entries | `GET /views/{viewId}/value-lists/{listId}` |
| Sign out | `DELETE /api/client/v1/session?database={dbId}` |
| MCP | `POST /api/client/v1/agent-token` (no `Origin` header) → bearer token; then JSON-RPC at `/mcp` (`initialize`, `tools/list`, `tools/call`) |

Find body: `{"and":[{"occurrenceId","fieldId","op","value"}]}` or `{"or":[…]}`; text ops `word-starts`, `equals`, `contains`, `begins`, `empty`, `not-empty`; number/date ops `=`, `≠`, `<`, `<=`, `>`, `>=`, `empty`, `not-empty`. Sort: `[{"occurrenceId","fieldId","direction":"ascending"|"descending"}]`.

Page readbacks in the UI: the canvas carries `data-layout-id`, `data-theme-id` and `data-theme-name`; each object carries `data-object-id`; the record position element `#pos` carries `data-record-id` of the current record; table-view rows and portal rows carry `data-record-id`; a portal carries `data-parent-record-id`.

Hosted-copy hashes (A6): Charts `3dd0a1d6dab1568ea2eb34b1e367a533e9d95a04df3d66f26c7b308a19101ea5`, Flicks `49006c6383b7d0708d5af4d6c5ebe8d4b6d43dd5811d38fe9bceecfb9efc1421`. Hash the hosted copies under the candidate's hosting root before and after.

## 2. Controls and criteria

Every shipped control maps to a criterion:

| Control | Criterion |
|---|---|
| Sign-in form (File, Account, Password) | A1, A5 |
| File selector, `+` (sign in to another file) | A1, A5 |
| Layout selector | A1, A3, A4, A7 |
| First / Previous / Next, position `n / N`, found/total and sorted/unsorted text | A1, A2, A3 |
| Find panel (field, operator, value, All/Any, Add criterion, Show all, Find) | A2 |
| Sort panel (field, Ascending/Descending, Add key, Unsort, Sort) | A2 |
| "More records" (list and table view) | A2 |
| Portal rows, count badge, "More rows" | A3 |
| Tab strip (tab panels) | A4 |
| Read-only field controls; unavailable-object notices; "N unavailable on this layout" list | A6 |
| Light/Dark shell theme | A7 |
| Sign out | A5 |

## 3. Steps and expected values

Unsorted order is ascending record id. Record-level values are native-reader/derived (no FileMaker record oracle exists: FMS/FMP parity is NOT ASSESSED).

### A1 — browse native layouts, both files
1. Open the entry, sign in to `Charts` as `Admin`. Choose layout **Grades** (31). Expect parts header/body/footer, labels Name, GPA, Study Hours per Week; position `1 / 67`; record 1 = `Derick, Craig` / `.1` / `.5`. Next → record 2 `Pilkington, Rosella` / `.1` / `.5`; Next → record 3 `Baudry, Jim` / `.2` / `1`; Previous → record 2; First → record 1.
2. Choose **Related records • Pie** (45): Customer field, the portal (object 23) and a chart notice; record 1 Customer `Alfreds Futterkiste`.
3. `+` → sign in to `Flicks` as `Admin`. Choose **WV Framework - Sample Data** (117, table view; top-navigation + body). Current record 661: ID `MOVIE-04EA1869-4A0D-4C84-B7C1-63503BE9EC30`, created and modified `2/15/2026 6:24:27 PM`, `title` (movie.TITLE~display) `A: The Gray Road`, top-navigation `Flicks Web Viewer Framework` (SOLUTION__all::name), const_alternative_gt / const_original_gt / const_display_gt = `alternative` / `original` / `display`; 100 records, last 760. Next → 662, title `B: Star Forge`, year 2019.
4. Readback: frozen `cases.A1`; `GET …/layouts/31` and `/layouts/117`; a view on each with the same ids; the response `generation` matches across calls.

### A2 — find, sort, paging, clear, no match
1. Charts **Congress** (17): Find with All criteria: State `=` (whole value) `California`, Party `=` `D`, Chamber `=` `House` → `35` found (540 total). Expected ids (unsorted) in `cases.A2.Charts.expectedIdsUnsorted`.
2. Sort District ascending, Name ascending → order `cases.A2.Charts.sorts[0].expectedIds`; then both descending → `sorts[1]` (first record 74). Page with Next through all 35 and back.
3. Find State `=` `Atlantis` → `0 / 0`, the message "No records match this find." and empty fields (no previous values left). Find → Show all → 540.
4. Flicks layout 117: Find All: `movie.TITLE~display::title` contains `Gray` AND `year` `=` `2016` → exactly **[661]**. Show all; Sort `movie.TITLE~display::title` ascending, `year` ascending → `cases.A2.Flicks.sorts[0].expectedIds` (starts 661, 687, 688 … 712, 662); both descending → `sorts[1]` (starts 686). Find `year` `=` `1800` → 0.
5. Readback: same find/sort over `POST …/views` returns the full id lists (page with `nextCursor`).

### A3 — portals
1. Charts layout 45, portal 23 (9 visible rows). Parent 1 → rows 89, 208, 283, 326 (Janet Leverling, Margaret Peacock, Michael Suyama, Nancy Davolio), badge `4 of 4`. Move to parent 13 → [220] (`1 of 1`); parent 70 → 46, 84, 137, 198, 267, 314, 377, 424, 457 (`9 of 9`).
2. Press Next rapidly (10+ times) while rows load; the portal must end showing the rows of the record in `#pos` (`data-parent-record-id` equals `#pos[data-record-id]`), never a previous parent's rows.
3. The UI pages a portal by its visible row count, so "More rows" appears only when a parent has more related rows than the portal shows. No public parent exceeds 9 rows, so check continuation by readback: a view with `pageSize: 4` on layout 45, portal rows for parent 70 → pages 4 / 4 / 1 through `nextCursor`.
4. Parent with no children (B1) and same-table distinct occurrences in a portal (B2): NOT ASSESSED unless the coordinator supplies a frozen fixture. Flicks layout 115 portal 215 (current-table portal) shows an unavailable notice.

### A4 — value lists, saved-global relationship, calculated display, tabs
1. Flicks **WV Framework - Demo** (31): `genre` popup (object 19, list 56, saved global) shows `Sci-Fi`. Readback `GET …/value-lists/56`: 10 pairs ordered by display, Action … Thriller (`cases.A4.valueLists["Flicks:56 genre_ids"].expectedPairsInOrder`).
2. Flicks **WV Framework - Modules** (115): `Payload Mime` popup (list 67) shows the stored value (e.g. `text/html`); `Enabled` / `Payload Public` checkboxes (list 1, value `1`).
3. Saved-global relationship 269: layout 117 record 661 title `A: The Gray Road` (related TITLE 1251).
4. Calculated display: Charts layout 45 portal column Total Sales (unstored `Sum`), currency 2 decimals: parent 1 → `$933.50`, `$1208.00`, `$814.50`, `$1317.00` (expected decimals 933.5, 1208, 814.5, 1317); parent 70 per `cases.A4.calculatedDisplay`.
5. Tabs: Charts **Chart Types • Column** (22): tabs Example 1–5 and Tips, Example 1 selected first; switch panels with click and with Left/Right arrows. Panels hold charts, shown as "Chart unavailable".

### A5 — sign-out, stale link, wrong credentials, cross-file, denied profiles
1. Wrong credential for Charts `Admin` → stays on sign-in with an error; no layout or data appears.
2. Sign out (current file): the file leaves the selector; when none remain the sign-in form shows. Re-open the copied link `…/app/#/<dbId>/<layoutId>` → sign-in prompt, no canvas. Readback: `GET …/databases/{dbId}/layouts` with the old cookie → 401.
3. Cross-file: use a Flicks `viewId` under the Charts `dbId` path (and the reverse) → refused (no rows).
4. `NativeCore` `editor` → sign-in refused. `NativeCore` `admin` → admitted with no layouts ("This account has no layouts in this file."). Restricted layout/field profiles (B3): NOT ASSESSED.

### A6 — no writes, unsupported controls
1. Focus a field and type or paste: nothing changes; a "Read-only" notice appears.
2. Flicks layout 31: web viewer (object 4) and buttons Build Context / Load Web Viewer / Push Context / Run show "unavailable"; clicking shows why. Flicks 115: Rebuild Library and portal-row buttons likewise. Charts 45/22: footer buttons. Flicks 117: objects 29 and 40 listed as having script triggers that do not run.
3. Charts **Found Set Summarized • Congress** (51): notice "OnLayoutEnter script not run".
4. Readback: `POST`/`PATCH`/`DELETE` on `/databases/{dbId}/records…` and `POST …/views/{id}/records` → 405 read-only. Hosted hashes unchanged. Restart the server, sign in again and browse: same values.

### A7 — shell theme
1. Shell starts dark. Light → reload → still light, same file/layout (from the link). Open another layout: canvas `data-theme-id` unchanged by the shell theme (Charts 31 → 1, 45 → 5; Flicks 117 → 6). Restore Dark.
2. Storage holds only the theme (`localStorage` key `fmr.shellTheme`) and this tab's CSRF token (`sessionStorage`, re-read from `GET /api/client/v1/session` on every load); no credentials or records. A second browser profile keeps its own theme.
5. Second tab: open `/app/` in a new tab of the same profile while signed in. It shows the signed-in files and can browse, find and sign in to another file. Signing out of every file in one tab sends the other tab to sign-in on reload.
3. Keyboard: Tab reaches every toolbar control, find/sort fields and buttons, tabs (arrows switch) and fields (focus ring). Escape closes a panel.
4. Native theme styles are not decoded yet: the canvas uses a neutral default (`data-native-styles="unavailable"`). Visual theme fidelity is NOT ASSESSED.

### A8 — agent parity
1. With an agent token for Flicks `Admin`: `query_records` on layout 117 with the A2 Flicks find → [661]; related-title sort ids as in A2. `read_portal` (Charts token) parents 1, 13, 70 with `pageSize: 4`. `read_value_list` 56 → same pairs as A4.
2. Compare ids/values with what the UI showed. Cross-file, expired and missing tokens → errors, no data.

## 4. Known limits (report, do not repair)

- Native theme styles, fonts and colours are not rendered; geometry, parts, bindings and values are.
- Dates, times and timestamps show the server's FileMaker-format display text; where the file's display format cannot be read or is unsupported, the field shows a ⚠ notice (hover/click gives the reason).
- Charts, web viewers, buttons, script triggers, conditional formatting and current-table portals are notices by design (C1b or later).

---

# C1b additions (native styles, evaluated presentation, design inspector)

Same candidate, entry, TLS trust, credentials and readback as above. Criteria are the rows of the C1b plan (§4); frozen targets come from `evidence/client-c1b-cases.json` and `docs/client-c1b-compatibility.md` (§3–§8). Restart the candidate after a client rebuild, and record `GET /app/build.json`.

Extra credentials: `fixtures/private/credentials.json` → `PortalSec.readonly` (generated fixture; read at run time, never in reports). Hosted name `PortalSec`.

Extra readback:

| Purpose | Request |
|---|---|
| Render model with styles | `GET …/layouts/{layoutId}`: `resolvedStyle` on the layout, every part and object (`parts.self/text/row/tab…`, `unsupported[]`, `fidelity`) |
| Theme | `GET …/themes/{themeId}` (`elements`, `namedStyles`, `contextual`, `unknownProperties`, `fidelity`) |
| Per-record presentation | view records and portal rows: `presentation[]` = `{objectId, visibility, formattingStatus, style?}`, plus `hidden[]` |
| Definition | `GET …/databases/{dbId}/inspect/{kind}/{id}` with `?tableId=` for `field` and `calculation` |
| Script list | `GET …/databases/{dbId}/inspect/scripts` (paged with `nextCursor`) |

Page readbacks: the canvas carries `data-native-styles` (`complete` / `partial`); a field with a cell notice carries `data-notice`; a formatting mark carries `data-formatting` (`unsupported` / `error`); the location hash of an open definition is `#/<dbId>/<layoutId>/inspect/<kind>/<id>[/<tableId>]`.

## New controls and criteria

| Control | Criterion |
|---|---|
| Native styling on the canvas (no control); "Styling partly supported" list | B-STYLE |
| ⚠ on a field with a cell notice (e.g. number field holding text) | B-SUM / B-CALC (explicit numeric-text refusal) |
| ⚠ formatting mark at an object's corner | B-COND |
| Inspect button (shown only for design-admitted accounts); Back, Index, Close | B-INSPECT, B-SECURITY |
| Double-click or Enter on a field → its definition | B-INSPECT |
| Index: current layout, value lists on this layout, relationships, tables/fields, Scripts picker, open-by-id form (kind, id, table) | B-INSPECT |
| Dependency links inside a definition | B-INSPECT |
| Evaluate on record (record id, Current quick pick, occurrence/repetition when applicable, Evaluate) | B-FIDELITY |

## B-STYLE
1. Charts `Admin`: open **Grades** (31, theme 1 Cool Gray) and **Related records • Pie** (45, theme 5 River). Expected (computed style, points = px): 31 — body background `rgb(242, 242, 242)`, field border `rgb(204, 204, 204)` with 5px radius, labels `rgb(102, 102, 102)` 12px Tahoma (generic sans-serif fallback); 45 — layout background `rgb(117, 145, 173)`, title "Related Records" 64px `rgb(57, 72, 105)`, field border `rgb(173, 165, 144)`. The two must differ visibly.
2. Switch the shell Light ↔ Dark and back on each layout: the values in step 1 do not change. Screenshot each state.
3. Flicks `Admin`: **WV Framework - Modules** (115, theme 6 decon.dark): dark parts (header `rgb(26, 26, 26)`, body `rgb(20, 20, 20)`), light labels, field font "Helvetica Neue". Flicks has only one served theme (blocker C1B-0-1): a second differently themed Flicks layout is NOT ASSESSED.
4. Partial-styling semantics: the collapsed line "Styling partly supported" appears only when some style on the layout has `fidelity: "partial"`; expanding it lists the unsupported reasons with counts (Charts 31 currently lists only Gradients, from the header/footer). A layout whose styles are all `complete` shows no such line. Readback: compare with `resolvedStyle.unsupported[]`/`fidelity` from the render model.
5. Safety readback: no style value in the layout/theme JSON is applied as CSS text; inspect any element's inline style and confirm only plain properties (colors, px/em lengths, font names) appear.
6. Pixel parity with FileMaker: NOT ASSESSED (no native rendered reference).

## B-SUM / stored-text notices
1. Charts **Congress** (17): find State `=` California, Party `=` D, Chamber `=` House (35 records); the summary fields recompute over the whole found set (e.g. "party count" 35) and stay the same on every page. Show all → 540; values change accordingly. Readback: view cells for objects of fields 132/17–30 versus `evidence/client-c1b-cases.json` → `B2`.
2. Unsort, go to record 8: District shows `AL` with ⚠; hover/click reads "Number field contains text" (`data-notice="number-field-holds-text"`). Nonterminating averages and other refusals show ⚠ with their reason, never a blank.

## B-COND (hidden objects and formatting notices)
1. Flicks **WV Framework - Demo** (31): objects 23 and 24 (`module_index` field and label) are absent from the page on every record you visit (records 1–4 at least): no box, no notice, not in the "unavailable" list. Readback: each record's `presentation[]` has `{objectId:23|24, visibility:"hidden"}` and `hidden` includes 23, 24; their cells carry no value.
2. Flicks 115 object 217 sits in current-table portal 215 (unsupported): its rule and hide condition are not reachable through the UI or API.
3. A visible conditional rule with true/false records, transitions without stale overlay, ordered conflicts and portal-row rules: NOT ASSESSED (blocker C1B-0-2, no fixture). The ⚠ formatting mark (static style shown, rule number in the tooltip) appears only when a record reports `formattingStatus` `unsupported` or `error`; no public record does.

## B-INSPECT (Flicks `Admin`, design-admitted)
1. Inspect button visible. On layout 115, Inspect → layout definition "WV Framework - Modules" #115 with status `decoded`, parts, objects and formulas (e.g. placeholder of object 50 as text).
2. Double-click the `Index` field (object 35) → Field "index" #11 · table 136 with its auto-enter formula as text.
3. Navigate (via Index, dependency links or the hash form) and check each target: field `#/…/inspect/field/1/129` → "ID" (auto-enter `"FOCUS-" & Get ( UUID )`); calculation `calculation/99/129` → "focus_pair_summary" (`List ( … )`); relationship `relationship/269` → "MOVIE — movie.TITLE~display", predicates 6 = 15 and 21 = 14; layout `layout/115`; value list `value-list/56` → "genre_ids", source field GENRE::ID with display GENRE::name; script `script/435` → "library_json . ensure cache ( -force_rebuild ) : json" with its steps and comments as text.
4. Scripts picker: Index → Scripts → `Scripts (14)`, in the file's script order; choosing "library_json . ensure cache ( -force_rebuild ) : json" opens script 435.
5. Each definition shows its decoding status; partial ones list "Not decoded" parts. Back returns to the previous definition; Close returns to browsing. There are no execution controls anywhere. Formula text containing markup is shown literally (no HTML is rendered).
6. Readback: the same `GET …/inspect/{kind}/{id}` JSON (and MCP `inspect_*` tools) for the same principal; IDs and names must match what the panel shows. Unknown id in an admitted file → "Not found."

## B-SECURITY (inspection refused)
1. `PortalSec` as `readonly`: browsing works, no Inspect button. Open `#/<dbId>/<layoutId>/inspect/layout/<layoutId>` and a forged `…/inspect/field/1/999999`: both show only "Design inspection is not available for this account." Readback: the API returns the same 403 body for existing, unknown and forged ids.
2. Charts `Admin` (admitted for browsing only through the development override): no Inspect button; `#/…/inspect/field/2/135` → the same refusal. The Charts positive targets in the frozen cases (135/2, 138/3, relationship 3, layout 45, script 6) are therefore refused by design (override grants no design rights).
3. Sign out, then reopen a copied inspector link → sign-in prompt, no definition.

## B-FIDELITY (Evaluate on record)
The definition of any calculation field (stored or unstored) ends with **Evaluate on record**: a record id (prefilled with, and a "Current (n)" quick pick for, the open layout's current record when the layout belongs to that table), an occurrence selector only when the table has several occurrences, a repetition selector only for repeating fields, and Evaluate. There is no formula input. The result shows two columns: **Diagnostic — stored value withheld** (table, field, occurrence, repetition, record, status with reason code, value and type, display, formula digest, dependency ids, evaluation time) and **Stored value (as displayed)**, read from the open layout through a separate ephemeral view (the layout's own record and cells do not change). Readback: `GET …/inspect/calculation/{fieldId}/evaluate?tableId=&recordId=[&occurrenceId=][&repetition=]` returns the same diagnostic and never the stored value.
1. Flicks `Admin`: open `#/…/inspect/calculation/101/129` (FOCUS `c_one`, stored `1`). Evaluate development record 2 and held-out record 133 → status `value`, value `1 (number)`, formula digest `sha256:6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b`, no dependencies. Stored column: "Not shown on the open layout." (no Flicks layout shows FOCUS in its own context).
2. `Charts-fmapp` `Admin` (Charts copy whose Full Access natively has fmapp; design-admitted): open **Congress** (17), then `#/…/17/inspect/calculation/31/132` (`Conservative_StdDev`). "Current (1)" is offered. Record 1 → `value` `13.228756555322953`, stored column `13.228756555322953`, dependencies Conservative_Economic/Social/Foreign (132/9, 132/10, 132/11). Record 271 (held-out) → `error: undecodable-stored-text` (its inputs hold non-numeric text), stored column `15.5563491861040455`. Both show the disclosure "StDev precision rule fitted after seeing all stored results; not independent validation." The Congress layout still shows record 1 with its original value afterwards.
3. Compare every evaluated record with the B5 fidelity ledger (`evidence/client-stored-calc-cases.json`, frozen development and held-out ids in `evidence/client-c1b-cases.json` → `heldOutRecords`).
4. `PortalSec` `readonly`: a calculation link shows only the refusal; no evaluate panel. Charts (override) likewise refuses.

## Not assessed by design
- B-CHART: chart rendering is NO-GO; every chart stays a "Chart unavailable" notice.
- Visible conditional formatting (C1B-0-2), a second Flicks theme (C1B-0-1), native pixel parity, FileMaker parity of rule-conflict order.
