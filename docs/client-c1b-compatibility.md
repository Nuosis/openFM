# Client C1b compatibility (B0 freeze)

Status: **C1b cases and function coverage frozen before any implementation** (packet B0 of `docs/C1B-PLAN.md` §3). Captured 2026-12-11 PDT by Opus 5.5 worker W3. Machine-readable files: `evidence/client-function-coverage.json` (every site and the per-function ledger) and `evidence/client-c1b-cases.json` (B1–B6 targets, held-out records, blockers). Reproduction: `ops/client-cases/run-c1b.sh`. The C1a cases in `evidence/client-read-cases.json` are unchanged.

Inputs are the same public files as CP0: Charts `3dd0a1d6…01ea5`, Flicks `49006c63…c1421`, read on copies; both are unchanged. Sources:

- **Formula text:** the engine reader at `907e8f9`.
- **Independent census:** FileMaker's own XML export (CP0, FMSaveAsXML 2.3.0.0).
- **Status:** this repo's evaluator binder (`src/calc/capabilities.ts`) at capture time. It describes our implementation, not FileMaker.

Nothing here is a FileMaker observation of evaluated values.

## 1. Calculation-bearing sites (denominator)

A site is one formula slot. Every site the reader decodes is counted, and so is every FileMaker XML calculation the reader does not expose (role `xml-only`, status `unknown`). Nothing is dropped.

**Site sources:**
- Fields: stored, unstored and global calculations; auto-enter and validation formulas; summary definitions.
- Layout objects: hide, conditional-format, tooltip and placeholder formulas; portal filters; tab-panel labels; button step and parameter formulas; trigger parameters.
- Chart slots: title, axis titles, categories, y-range, and per-series data/name/x/size.
- Script-step formulas (inspection only) and custom-menu formulas.

| | Sites | Supported | Refused | Unknown |
|---|---|---|---|---|
| All | **1180** | **254** | **758** | **168** |
| Charts | 324 | 241 | 82 | 1 |
| Flicks | 856 | 13 | 676 | 167 |
| Presentation-evaluated roles only (fields, summaries, hide/conditional/tooltip/placeholder, charts, tab labels) | 336 | 254 | 81 | 1 |

**By role:**
- charts 254: 191 supported, 62 refused, 1 unknown (`Charts 33/61 series 5 name` holds the undecoded function token `⟨fn:c7⟩`)
- script steps 636 (refused: not executed)
- xml-only 167 (157 custom-menu, 9 script-step, 1 layout-object)
- auto-enter 36 and validation 1 (refused: write-time only)
- tab labels 33, all supported. The reader gives the label text, and the XML confirms each is a pure string literal.
- unstored calculations 20: 5 supported, 15 refused
- summaries 11, all supported modes
- stored calculations 6: 2 supported, 4 refused
- global calculations 3, all supported (saved values)
- tooltips 4, hides 3, conditional format 1, placeholder 1, all supported
- custom-menu 2, trigger parameter 1, button step 1 (refused)

535 sites are literal-only (they use no function), and they stay in the denominator.

**XML cross-check (per owner, whitespace-insensitive):**
- 726 match exactly, and 21 match apart from case (`Get(CurrentHostTimeStamp)` vs `…Timestamp`).
- 254 chart slots cannot be checked: the export writes all 50 `<Chart>` elements empty.
- 11 sites have no formula text (summary definitions).
- 1 differs.
- 167 XML calculations are not exposed by the reader.

## 2. Function coverage

- **Used:** 71 distinct functions, Get parameters and summary modes across all sites (full list in the ledger).
- **Implemented in our evaluator:** 13 of them.
  - Functions: Sum, Count, If, Case, IsEmpty, Abs, Length, Lower.
  - Get parameters: AccountPrivilegeSetName, WindowMode.
  - Summary modes: total, count, average.
- **Not implemented:** 58.
- **Implemented but unused in the public files:** Int, Trim, Upper.

The ledger has one row per function and context (role). Each row lists every site ID, its scenario IDs, implemented semantics, evidence source and expected-value derivation, plus supported/refused/unknown and context-unreproducible counts. Matched/mismatched stay `null` until B2/B5 compare values.

**Most-used non-implemented functions:**
- Flicks: JSONSetElement/JSONGetElement, GetAsText/GetAsNumber, Let, GetField, Substitute, ValueCount, List, GetValue, While and EvaluationError, mostly in scripts.
- Charts: Ceiling+Random in 55 chart slots, StDev in stored fields 31/32, ExecuteSQL in 4 chart slots.

**Public-use priorities for B2:**
- multi-hop Sum/Count (Charts 135/2, 137/2, 137/3), already supported
- List (Flicks FOCUS 99)
- indexed saved-global repetitions `FOCUS::x_rep[index]` (LIBRARY_CODE 38–42, now refused as `computed-repetition`)
- Get(RecordNumber/FoundCount) (MOVIE_GLOBAL_RATING 24/25)
- StDev (Congress 31/32)

**Named limitations:**
- LIBRARY_CODE 49 is container-dependent.
- GENRE 24 is historical `Get(AccountName)`.
- Deleted references (`<Field Missing>`) appear in MOVIE 29 and MOVIE_GLOBAL_RATING 22, 23, 33–36, plus auto-enter sites.
- `$$` session variables appear in MOVIE_GLOBAL_RATING 22, 23 and 36.

## 3. Frozen targets per packet

- **Held-out records:** fixed by rule before implementation, per table with calculation or summary sites. Development uses the first 3 ascending record IDs. Held-out uses the IDs at index ⌊k·n/6⌋ for k=1..5. Examples: Congress development 1/2/3, held-out 91/181/271/361/451. MOVIE development 661–663, held-out 677/694/711/727/744. The full list is in `heldOutRecords`.
- **B1 themes:**
  - Charts theme 1 Cool Gray (18 styles; layouts 4, 5, 17, 31, 32, 41–44) and theme 5 River (18 styles; 15 layouts including 45). Layout pair 31/45.
  - Flicks theme 6 decon.dark (133 styles; all 4 layouts) and theme 7 minimal_developer (17 styles, **referenced by no layout**).
  - XML theme digests are in the cases file.
- **B2:** multi-hop calculations, StDev 31/32, List 129/99, indexed repetitions 136/38–42, RecordNumber/FoundCount 183/24–25, the 11 Charts summaries and the 3 MOVIE global calculations. Negative cases: deleted references, computed repetitions, nonterminating averages, and number-field stored text.
- **B3:** Flicks 115/217 (conditional `Get ( WindowMode ) ≠ 4` with its AccountPrivilegeSetName hide and tooltip); hides 31/23 and 31/24; tooltips 115/211, Charts 30/58 and 33/58; placeholder 115/50.
- **B4:** positive definitions:
  - field Charts 135/2; calculation 138/3; stored calculation 132/31
  - relationships Charts 3 and Flicks 269
  - layouts Charts 45 and Flicks 115
  - value list Flicks 56
  - scripts Charts 6 "Show House" and Flicks 435
  - partial decode: Charts chart slot 33/61, and the Flicks xml-only menu/script formulas

  The table-qualified collision case is field ID 2, which exists in several Charts tables (135/2 vs 138/2).
- **B5:** six stored calculations.
  - Charts 132/31 and 132/32 (StDev, 540 records): the only non-constant deterministic targets.
  - Flicks 129/101 and 183/29: constant `1`.
  - Frozen exclusions: Flicks 136/49 (container) and 178/24 (historical AccountName).
  - Plus 3 global calculations, MOVIE 19–21.
- **B6:** 50 Charts chart objects:
  - 44 use the current record (column 8, pie 8, line 6, area 6, scatter 5, bar 4, bubble 3, stacked column 2, stacked bar 2).
  - 5 use the found set: 36/52 pie, 36/53 column, 36/54 line, 39/40 line, and 51/46 column (grouped).
  - 1 uses related records: 45/32 pie over NW SalespersonCustomers.
  - 34 objects use Random, and 30/58 and 30/59 use ExecuteSQL.
  - The reader misreads chart child 141 as a hide condition on 15/27, 26/46, 33/58 and 33/61. CP1 fixed this.

## 4. B4 design-inspection admission tuple — contract for W1 to sign

Design definitions (every inspect kind: field, calculation, relationship, layout, value list, script) are served only if **all** of the following hold, re-derived from raw bytes on every request.

1. **Client admission holds unchanged** (`docs/client-compatibility.md` §3, CP13-1):
   - Privilege node `[23,2,5,<setId>]` has child 9 with kv keys exactly {4, 17, 33}, and child 9 has no children, long values, segments or unkeyed data.
   - k4 is `df` or `de`; k17 and k33 are each `d6` or `d7`.
   - kv2 is `55 03` or `10 03`, and no child 5 exists in any form.
   - Extension gate: membership in `fmwebdirect` or `fmapp` with status `01 01`, or the audited `devGrantClientToFullAccess` on configured public copies only.
2. **Design tuple, exact bytes:** setId = **1**, kv10 = **`9f ff`** (exactly two bytes), kv2 = **`55 03`**, k4 = **`df`**, k17 = **`d7`**, k33 = **`d7`**. Nothing else admits design inspection: individual `d7`/`df` rights on another set are not evidence. Flicks set 4 (k33 `d7`) is **denied**, and so are sets 2 and 3.
3. **Overrides grant no design rights; the client extension must be the file's own (contract correction, accepted 2026-12-11, W1 `1a39c19`).** Design admission requires `fmapp` or `fmwebdirect` granted natively by the file to set 1. `devGrantClientToFullAccess` can admit a client for browsing, but a principal admitted through it is **denied** design inspection, and `devGrantFmodataToFullAccess` plays no part. **Charts** grants neither privilege, so Charts Admin, admitted only through the override, is **denied**. **Flicks** Admin (set 1, a native `fmapp` member, with the exact tuple) is the positive public case.
4. **Order and disclosure:**
   - Admission (1) and (2) is decided before any resource lookup.
   - A principal that fails gets the same 403 for every request, whether the resource exists, is unknown or is forged, and learns no names, formulas or dependencies.
   - An admitted principal gets 404 for an unknown native ID in its own file.
   - A cross-file request (another file's binding) is 401/404 as today.
5. **Identifiers:** `{kind, nativeId}` plus a required `tableId` for `field` and `calculation`. A missing `tableId` is 400, never a first-match lookup. IDs are native and file-scoped.
6. **Responses:** native IDs, decoded definition, dependencies, decoding status (`decoded` / `partial` / `unknown`) and a provenance category. Raw privilege bytes are never included. No execution, evaluation or mutation route.
7. **Stale grants:** if the per-request byte derivation disagrees with the grant recorded at sign-in, deny.

**Implemented** by W1 in `1a39c19` (`designAdmission` / `inspectDecision`: allow/deny only). Definitions come from `src/read/inspect.ts` `inspectDefinition(ctx, access, {kind, nativeId, tableId?})`, which is called only after admission and returns 404 for unknown IDs (W3, B4b).

## 5. Blockers and limits

| ID | Packet | Blocker |
|---|---|---|
| C1B-0-1 | B1 | Flicks references only theme 6. Theme 7, like 1, 5 and 8, is unreferenced and therefore not servable, and no two differently themed Flicks layouts exist. B-STYLE for Flicks can cover only one theme. |
| C1B-0-2 | B3 | No visible conditional rule with true and false records exists in the public files. The only rule (115/217) may be hidden by its own hide condition. A generated fixture is needed (C1B-PLAN §5). |
| C1B-0-3 | B4 | No record-only principal with layouts and records exists. Inspect-denial coverage for an admitted principal needs the generated fixture. |
| C1B-0-4 | B6 | Chart definitions are absent from FileMaker XML, so chart structure has native-reader evidence only. 55 chart formula slots use Random and 4 use ExecuteSQL. |
| C1B-0-5 | B2/B5 | StDev precision and rounding have no evidence beyond the persisted Congress 31/32 results, and nonterminating averages have none. |
| — | all | The reader does not expose 157 custom-menu formulas and 10 other XML calculations. They are counted as `unknown`. Script steps and menus are inspection-only and never executed. |

## 6. B1 native styles (2026-12-11 PDT)

- **Types.** The frozen types (commit `808f300`, `src/native/presentation-types.ts`) are `ThemePresentation`, `ObjectPresentation`, `ResolvedStyle`, `TypedStyle` and `UnsupportedStyle`. They are additive fields on the render model (`resolvedStyle` on the layout, parts and objects), and the `GET /themes/{id}` payload goes through `ReadService.theme`.
- **Allowlist (normal state only).**
  - Text and background colors, including transparency through alpha.
  - Font: family, mapped to a validated native name plus a generic fallback; size in points; weight; style.
  - Text alignment and decoration.
  - Border color, width and style for each side, and circular corner radius.
  - Padding.
- **Reported as unsupported, with a reason.** Every other property is listed: gradients, shadows (effect), text insets (margins), line height, vertical alignment, icon styling, non-normal states (one entry per rule), unknown native property IDs (from the vendor style probe), and unresolved provenance such as a named style missing from its theme. `fidelity` is `partial` whenever anything is listed.
- **Precedence.** Lowest first: theme element default, then theme contextual rule `[part element, object element]` for the part containing the object, then theme named style, then local rules. Longer contextual paths are not applied.
  - This order is inferred from the Save-as-XML structure: theme element and contextual selectors, `ThemeCustomStyle` names and `ObjectCustomStyle` `.self` blocks. It is not taken from rendered output.
- **Evidence (offline, on copies).** Compared against FileMaker's own theme CSS in the XML export for the `:normal .self` blocks of header, body, footer, edit box, text box, button and portal, every allowlisted property matches. That covers Charts themes 1 and 5 and Flicks theme 6. `evals/client/styles.mjs` repeats this check over HTTPS.
- **Blocker C1B-0-1 still applies.** Flicks theme 7 is referenced by no layout, so it is not served (404). There is no pair of differently themed Flicks layouts. Native pixel parity is NOT ASSESSED.

### B1b — unknown native style properties classified (2026-12-11 PDT)

**Evidence.** `evidence/client-style-gaps.json`, produced by `ops/client-cases/style-gaps.ts` and `style_gaps.py`, lists every native style property ID the vendor decoder leaves unconverted in both files. Across theme and object-local styles that is 61 IDs. For each ID it records occurrences, value forms, states, parts, and the CSS properties that FileMaker's own export declares in the same theme block (`<element>:<state> .<part>`) or object `LocalCSS` block but that we did not decode. It also records `noCounterpart`: how many times FileMaker's CSS for that block declares nothing beyond what we decoded.

**Classification** (`classifyGap` in `src/native/styles.ts`):

- **Decoded into the allowlist:**
  - 510 and 511, `-fm-tab-top-left/right-radius`, become the `tab` part radius.
  - 4 in its stored form `{16:{1:4,2:4}}`, which co-occurs only with `-fm-text-vertical-align: top` (23 of 23 theme blocks), becomes `verticalAlign: top`.
  - Known reader CSS that was previously refused is now converted too: line height (as a multiple of a FileMaker line, or in points), `--fm-vertical-align`, text-area insets from margins (pt or em), and padding in em (new `paddingLength`).
- **Ignored (no effect on normal-state rendering):**
  - Every rule for a non-normal state (hover, pressed, focus, checked, placeholder).
  - 123 with value 1: `box-sizing: border-box` (171 of 171 blocks).
  - 121 with value 3: `position: absolute` (73 of 73).
  - 117–120 with zero value: sub-part offsets of 0.
  - 109 and 110 at 100%: full-size sub-parts.
  - 36 with value 0: `border-image-source: none` (131 blocks).
  - 610, 619 and 620: `-fm-use-*-current-row-style`, switches that only affect the active row.
  - 507 and 508 with zero value: `-fm-paragraph-margin-*` of 0.
  - 613 with value 0: read as icon rotation in tenths of a degree. This meaning is **inferred**: 1800 occurs only on the 15 Charts navigation buttons with reversed arrow icons, and 0 occurs on every other object kind.
  - 66 and 68 with value 1, 75 with value 1, 506 with value 0, and 609 with a transparent color: FileMaker's own CSS export has no counterpart for these in most of their object occurrences (108/198, 108/198, 108/198, 90/127 and 108/198).
  - Ignored entries are counted in `ResolvedStyle.ignored` and never make a style `partial`.
- **Unsupported (visible, not converted):**
  - Gradients, border images (36 with an image, 37, 38, 40, 517), shadows (`box-shadow`, 618).
  - Icon styling (100, 512, 513, 613 ≠ 0, icon sub-part sizes).
  - Non-zero sub-part geometry, `-fm-tab-spacing` (515), `-fm-body-alt-background` (616), other vertical-alignment forms, non-zero paragraph margins.
  - The IDs still unexplained (2 outside icon parts, 3, 5, 6, 39, 60–76, 111–116, 124, 500–502, 516, 602, 612, 614, 615, 617) stay `unknown-native-property`.
- `ThemePresentation.unknownProperties[]` now carries `cssProperty` and `classification`. Theme `fidelity` is `partial` only when some element, named style or contextual style has a visible unsupported property.

**Result (on copies).**
- 8 Charts layouts (4, 17, 31, 32 and 41–44) now report only the header/footer `gradient` as their partial reason, on 2 styles each.
- Layouts with tab controls, buttons or River-theme border images report those visible gaps.
- Flicks (decon.dark) remains partial for real reasons: inner shadows (618), icon placement, non-zero paragraph margins and the unexplained ID 2.
- **Limitation:** theme gaps are attributed by element path, so a named style's unknown property is also counted against that element's default style. This errs toward `partial`.
- `evals/client/styles.mjs` now:
  - checks only string values for CSS syntax, fixing the false failures W1 found where JSON braces were matched;
  - checks that every unknown ID is classified;
  - checks that `partial` occurs only with visible unsupported properties;
  - checks the decoded tab radius against FileMaker's `-fm-tab-top-*-radius`.

## 7. B3 conditional formatting and evaluated visibility (2026-12-11 PDT)

**Decoding** (`src/native/layouts.ts`):
- Each object's stored rules are the numbered children (128 and up) of object child 138.
- A decoded rule carries its formula and the overlay of its ticked properties (the reader applies the rule's property mask), converted with the B1 allowlist as layer `conditional`.
- If any stored rule has no decoded formula, the object's formatting is `unsupported`. A rule is never skipped silently.
- Rules and formulas stay server-side in `LayoutDesign.conditions` and are never part of the render model.

**Evaluation** (`src/calc/presentation.ts`, using W5's exported evaluator through `src/read/service.ts`). Each record and each portal row gets `presentation: ObjectPresentation[]` for every object with a hide condition or conditional rules. It is bound to the response's generation and view revision, the record (`recordId`) and its occurrence (`occurrenceId`).
1. **Visibility first.**
   - A hide condition that is true makes the object `hidden`, and so are descendants of a hidden object.
   - A hide condition that cannot be decided (unknown form or refused formula) makes it `suppressed`.
   - Hidden and suppressed objects get no style and no rule evaluation, and their cells are withheld.
2. **Rules in native order, merged over the static B1 `resolvedStyle`.** When several true rules set the same property, the earlier rule wins. This is our declared contract; FileMaker's order for conflicting true rules is not established (NOT ASSESSED).
3. **Fallback.** An unsupported formula (`unsupported`) or a run-time failure (`error`) makes the whole object fall back to its static style, with that status and the rule index. A rule is never treated as false.

**Public anchors (on copies):**
- Flicks 31/23 and 31/24 are hidden on every record; their payload and style are withheld.
- Flicks 115/217 sits inside portal 215, a current-table portal that has been unsupported since CP1, so its rows, and with them 217's rule and hide condition, are not reachable through the API.
- Evaluated directly in a LIBRARY_CODE row context with a Full Access principal, 217's hide condition is false. Its rule `Get ( WindowMode ) ≠ 4` is true under the client's Browse-mode host value, and it applies the transparent `background-color` overlay.

**Blocker C1B-0-2 stands.** No visible conditional rule with true and false records is reachable in the public files. Visible conditional rendering, transitions, ordered conflicts, Self/repetition and portal-row rules stay NOT ASSESSED without a generated fixture. `evals/client/conditional-format.mjs` checks the hide anchors, the absence of formula text, revision binding and the 501 for portal 215, and records these NOT ASSESSED items.

## 8. B6 native charts — decision: NO-GO (2026-12-11 PDT)

**Inventory.** Charts has 50 chart objects: 44 use the current record, 5 the found set (one of them grouped) and 1 related records. 12 of them have every chart formula slot supported by the current evaluator and deterministic: 5/12, 5/14, 5/15, 5/16, 12/11, 21/11, 33/60, 36/52, 36/53, 36/54, 39/40 and 45/32. Of the rest, 34 use Random, 2 use ExecuteSQL, and 2 have other unsupported slots. Flicks has no charts.

**Why no-go.** The plan admits charts only when type, source, series, grouping, order, labels, empty handling and styles are all independently decodable and cross-checked against FileMaker's structure:
1. FileMaker's XML export writes every `<Chart>` element empty, so there is no independent structural evidence.
2. Series colours, axis and label number formats, and legend placement are not decoded.
3. Empty or non-numeric values, length mismatches and grouped found-set aggregation have no decoded or documented semantics.
4. No rendered FileMaker reference exists.

Drawing the 12 candidates would be a convincing approximation without a reference, which the plan forbids.

**Consequence.**
- All 50 charts keep their explicit `chart` capability placeholder.
- No chart code was added.
- B-CHART is **NOT ASSESSED**.

**Reopen when** an export with chart definitions (for example a Design Report) and rendered references exist for at least one deterministic candidate. The decision is recorded in `evidence/client-c1b-cases.json` → `B6.decision`.

### B1c (2026-12-11 PDT)

Theme gaps are now scanned directly from each compiled theme sheet (`scanThemeSheet`), keyed by element default or contextual path and, separately, by named style (`name:<style>`). The vendor probe reported both with the same element path, so zero-valued `-fm-tab-top-*-radius` from Flicks' named tab styles were overriding the theme 6 tab panel default (3pt). Flicks theme 6 now decodes tab radius 3/3, matching FileMaker's CSS, and over-attribution of named-style gaps to element defaults is gone.

Over HTTPS (isolated candidate on 127.0.0.1:7473, disposable copies, both input hashes unchanged): `styles.mjs` 39 PASS / 0 FAIL / 2 NOT ASSESSED; `conditional-format.mjs` 6 PASS / 0 FAIL / 2 NOT ASSESSED. Portal rows of Charts 45/23 carried no presentation entries and no hidden cell with a payload. Portal rows use the same `recordOut` path as records, so hidden or suppressed objects have no style and their cells are `hidden`, but no public portal row contains a hide condition to exercise this.

### Unit contract for TypedStyle (C1b review fixes C1b-4 and C1b-5; for W4 `src/client/theme.ts`)

The server emits a value only when it falls inside these ranges. A value outside its range is never emitted; the property goes into `unsupported` with reason `value-out-of-allowlist`, so `fidelity` is `partial`. The renderer must accept exactly these domains and must not rescale.

| Field | Unit on the wire | Range | Browser mapping |
|---|---|---|---|
| `lineHeight.multiple` | CSS unitless multiplier of the font size. One FileMaker "line" = **1.2**, so a 1-line native style arrives as `1.2`. | 0.1–10 | `line-height: <multiple>`, unchanged |
| `lineHeight.points` | points (= CSS px at 100%) | 1–400 | `<points>px` |
| `fontSize` | points | 1–400 | `<n>px` |
| `border.<side>.width` | points | 0–50 | `<n>px` |
| `radius.<corner>` (including the decoded `tab` part radius) | points, circular | 0–500 | `<n>px` |
| `padding.<side>` | points | 0–200 | `<n>px` |
| `paddingLength.<side>`, `textInset.<side>` | `StyleLength {value, unit: 'pt' \| 'em'}` | value −200..200; a `pt` padding side also obeys 0–200 | `pt` → `<v>px`, `em` → `<v>em` |
| colors | integer channels | 0–255, alpha 0–1 | `rgb(r g b / a)` |

The bounds live in `src/native/styles.ts` `STYLE_LIMITS`. Before this fix the server sent `multiple` as a count of FileMaker lines (the CSS value divided by 1.2), and it accepted points up to 2000; both are superseded by this table.
