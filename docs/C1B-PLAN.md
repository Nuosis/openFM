# C1b — calculated presentation and design inspection

Assignment `fmr-plan-03`, 2026-12-11. Coordinator: Claude Code overseer. This document is the only deliverable of this planning assignment; it dispatches nobody and authorizes no implementation, fixture mutation or service change. Future packets below are for coordinator-assigned Opus workers. `SCOPE.md`, `CLIENT-PLAN.md` (including the post-CP0 client-extension decision) and `PLAN.md` remain binding.

## 1. Decision and baseline

Deliver C1b as a read-only extension of `/app/`, `/api/client/v1` and the existing principal-bound MCP adapter. Keep the shared server-side evaluator and native snapshots; do not add browser calculations, SQLite persistence or another API architecture. C1b does not depend on S2. Native writes remain paused at the W1–W7 research checkpoint.

The accepted starting point is the public-fixture C1a re-assessment at `42bc601`: A1/A2/A4/A6/A7/A8 PASS, A3/A5 NOT ASSESSED for fixture gaps. The later section of `runs/assess-client/C1a-ASSESSMENT.md` supersedes its historical opening FAIL. Server/client review is clean through `21e4548` (`runs/codereview-S1/REVIEW-CP13.md`); S1 is accepted for assessable scope. These are bounded verdicts, not FileMaker parity or general restricted-account readiness.

Evidence to retain: `docs/client-compatibility.md`, `evidence/client-read-cases.json`, `docs/format-write-contract.md` §0, and `runs/review-P5/REVIEW.md` P5f. Number-field text semantics in compatibility §7 are inferred. Neither new summaries nor chart aggregation may silently treat `AL`, `*`, `N/A*`, or mixed text such as `v4.2` as zero or invent numeric coercion.

Current implementation already admits non-running total/count/minimum/maximum/average summaries, with explicit refusal of nonterminating averages and unsupported inputs. The function allowlist is Sum, Count, If, Case, IsEmpty, Abs, Int, Length, Upper, Lower, Trim; Get supports AccountPrivilegeSetName and WindowMode. Native styles, conditional formatting, charts and design inspection are not delivered; inspect returns 403 without a grant and 501 with one. Expand from this state rather than rebuilding CP1–CP4.

## 2. Ownership, interfaces and invariant contract

| Owner | Exclusive implementation responsibility |
|---|---|
| W1 — server/auth/client API | `src/auth/presentation-policy.ts`, transport/session policy, `src/client-api/{router,read-adapter,serialize,errors}.ts`, `src/agent/{router,tools}.ts`; server wiring only as necessary. |
| W3 — native read/calc/presentation | `src/native/{layouts,presentation-types,snapshot}.ts`, new pure native presentation decoders, `src/read/*`, `src/calc/*`, selected vendor closure and evidence derivations. No native writer expansion. |
| W4 — browser UI | `src/client/*`: native styles, evaluated object states, inspector navigation, supported chart drawing and notices. The browser neither evaluates business formulas nor decides access rights. |
| Coordinator | Freeze packet contracts, integrate W3 → W1 → W4, assign independent review/assessment, retain build identities and resolve blockers. Workers report to this coordinator; no further handoffs implied. |

W3 owns shared type definitions; W1 and W4 consume an agreed version before editing adapters/UI. Packet labels below are new C1b labels, not native-write W1–W7 stages. All workers preserve existing dirty files and return changed-file manifests, revision/build identity, commands, raw evidence, limitations and a completion callback to the coordinator.

Extend the existing service, not a parallel path:

- `theme(ctx, themeId) -> ThemePresentation`: referenced accessible theme only, bounded typed properties and per-property unsupported reasons.
- View record/portal responses add `ObjectPresentation {objectId, style, formattingStatus, visibility}` bound to generation, view revision, record, occurrence and repetition. Formula source stays server-side. Unknown hide conditions still suppress content.
- `inspect(ctx, {kind, nativeId, tableId?}) -> Definition`: native IDs, decoded definition, dependencies, decoding status and provenance category. Field/calculation IDs are table-local: require a table-qualified reference, not a first-match lookup. W1 must carry the identifier through router, adapter and MCP; the current kind-only refusal stub is insufficient.
- Optional `ChartPresentation` is delivered with the same view response or a bounded view/record/object-bound read route. W1 freezes its exact route before W4 starts. It contains typed category/series points, labels, supported style and provenance, never executable chart expressions.

Every response retains API version, generation, request ID and capability states. Keep principal/file/view-revision cache isolation, lease release, cancellation, byte/work/depth limits, immutable view revisions, stale-response rejection and decimal strings. Check dependency access before evaluation, joins, aggregates and source inspection. A denied dependency cannot be replaced with a filtered total presented as the native result. Preserve 401/403/404/410/429/501 semantics, no-store, CSP, session expiry/revocation and CSRF/Origin behavior. No raw security nodes, verifiers, credentials or formula fragments in ordinary render/error payloads.

## 3. Ordered worker packets

### B0 — freeze C1b cases and function coverage (W3; W1 signs admission contract)

First packet. Inputs are the two frozen public files, their native XML exports, CP0 derivations and the accepted C1a evidence. Create `evidence/client-c1b-cases.json`, `evidence/client-function-coverage.json`, `docs/client-c1b-compatibility.md`; extend reproducible derivations under `ops/client-cases/` and `evals/client/README.md`. Keep C1a cases unchanged.

Inventory **every calculation-bearing site** in both files: stored/global/unstored fields, summary definitions, hide/conditional/placeholder/display expressions, chart data/series, and decoded script-step expressions (inspection-only). Count undecodable sites; do not silently omit them from the denominator. Separate formulas actually present from library functions merely implemented. Record file SHA-256, native resource/occurrence/repetition IDs, XML reference, formula digest, token/function/Get-parameter/operator usage, dependencies and supported/refused/unknown status. Include literal-only formulas even though they use no functions.

The coverage ledger has one row per function/signature/context, linked to all uses and scenario IDs: implemented semantics, remaining argument shapes, evidence source, expected-value derivation, matched/mismatched/unsupported/context-unreproducible counts and owner. Report both function coverage and formula-site coverage. Freeze held-out record IDs and exclusions before implementation; do not select only successful formulas afterward.

Prioritize actual public use: multi-hop Sum/Count; List and indexed saved-global repetitions where decodable; Get(RecordNumber/FoundCount) with an explicit view context; StDev for Congress stored fields 31/32. Container-dependent LIBRARY_CODE 49, historical Get(AccountName) in GENRE 24, deleted references and `$$` session variables remain named limitations unless their required context is independently established. Script-only functions do not pull execution into C1b.

Exit: concrete native IDs/hashes, supported targets and negative cases exist for every packet; no fabricated IDs or claimed native observations. Public-file absences are marked, with supplemental fixtures separately identified.

### B1 — bounded native theme conversion (W3 → W1 → W4)

Depends B0. W3 extends `src/native/{layouts,presentation-types}.ts` and adds `src/native/styles.ts`; W1 wires existing theme/read routes; W4 updates `src/client/{layout,theme}.ts` and `app.css`. Add backend scenario `evals/client/styles.mjs`.

Convert decoded native theme/style references and local overrides to a typed allowlist: solid foreground/background colors including transparent, bounded font size/weight/style and locally mapped font family, text alignment/decoration, bounded border color/width/style/radius and padding. Preserve geometry separately. Decode and document native inheritance/default/object-local precedence; do not invent a cascade when provenance is unresolved. Conditional overlays come in B3.

Reject arbitrary CSS, selectors, URLs, imports, remote fonts, expressions, HTML and unsafe values. Gradients, effects and unknown states remain explicit unsupported properties, with deterministic neutral fallback. A partly supported theme is not labeled fully faithful. Native layout styles remain independent of the reversible per-user shell theme.

Exit: Charts themes 1/5 and Flicks 6/7 resolve their actual referenced style subsets; two differing layouts visibly retain their styles across shell-theme changes. API style readback matches decoded native/XML properties and exposes no arbitrary CSS. No claim of pixel parity without native reference screenshots.

### B2 — summary and calculation depth (W3; W1 for wire types)

Depends B0. Extend `src/calc/{capabilities,context,evaluate,summary,format}.ts`, `src/read/{service,relationships,views}.ts` and the actual pinned `vendor/fmp12-calc/` closure only as needed. Record source/local hashes and modification rationale in `vendor/MANIFEST.json`; do not import the broad upstream registry. Extend `evals/client/calc-fidelity.mjs`; add `evals/client/summaries.mjs`.

Implement the B0 deterministic formula closure, with per-site refusals for unresolved operands. Preserve exact decimal arithmetic, typed empties/repetitions, saved globals, occurrence identity, cycle/depth/scan limits and frozen evaluation time. Define Get values from our explicit view state, never process defaults. RecordNumber means full found-set position, not page position. Missing fields, globals or session variables are unsupported, not empty strings.

Finish public summary coverage over the complete filtered set, not a page. Distinguish related aggregates from root summaries. Define empty-input and repetition behavior explicitly. For nonterminating averages and StDev, freeze decimal precision/rounding and comparison semantics from independent evidence before admission; absent such evidence, retain typed refusal and report the exact blocked sites. Stored StDev matches can support a narrow stored-result subset, not general numeric parity. Running/restart/GetSummary behavior is admitted only if B0 identifies a required decodable case and its sort/break context is evidenced; otherwise defer it explicitly. Do not expand the function library speculatively.

Exit: every B0 formula site has a disposition, admitted deterministic cases pass full-set and held-out comparisons, and unsupported cases remain visible. Any required frozen target that cannot meet its contract is NOT ASSESSED or FAIL as appropriate, not removed from the denominator.

### B3 — conditional formatting and evaluated visibility (W3 → W1 → W4)

Depends B1/B2. W3 extends native rule decoding and `src/read/service.ts`, adding `src/calc/presentation.ts`; W1 serializes evaluated states; W4 applies them in `src/client/layout.ts`. Add `evals/client/conditional-format.mjs`.

Evaluate rules server-side in decoded native order and context; bind Self to the field, repetition and portal row that owns the object. Merge only B1 properties with documented precedence. Rule failure returns an explicit formatting status and declared fallback, never silent false. Hide evaluation precedes serialization, so hidden content/source is not merely concealed with CSS. Unknown hide expressions keep suppressing the payload.

Public anchor: Flicks layout 115 object 217, `Get(WindowMode) ≠ 4`, plus its AccountPrivilegeSetName hide condition. The actual signed-in profile may hide the object; a hidden object is not positive evidence of visible conditional styling. Retain that suppression case and use a separately frozen generated fixture for a visible true/false rule, ordered conflicting rules, Self/repetition and portal-context cases if the public files cannot expose them. Our find panel must not impersonate a native WindowMode change without a defined contract.

Exit: visible true/false results, transitions between records and no stale style carryover are assessed; hidden cases have no sensitive payload. If no visible rule fixture exists, conditional-render completion remains NOT ASSESSED even when backend evaluation passes.

### B4 — design-authorized inspection (W1 admission/transport → W3 definitions → W4 inspector)

Depends B0; uses B2 definition/dependency metadata. W1 changes `src/auth/presentation-policy.ts`, `src/client-api/{router,read-adapter}.ts` and `src/agent/{tools,router}.ts`; W3 adds `src/read/inspect.ts` using native snapshot decoders; W4 adds `src/client/inspect.ts` and entry controls in `main.ts`/`layout.ts`. Add `evals/client/inspect.mjs`.

**Admission is bytes, not the account or privilege-set name.** Preserve all existing record/client-channel admission guards. Privilege node `[23,2,5,<setId>]`, child 9, must have exactly keys 4/17/33 and no children, long values, segments or unkeyed data. Known layout k4 forms are `df` (modifiable) and `de` (view only); script k17 and value-list k33 forms are `d7` (modifiable) and `d6` (executable/view only). Record k2 must be an admitted `5503` or `1003` form with no child 5 at all. Unknown/custom forms deny.

For this C1b release, serve design definitions only under the positively evidenced **Full Access** tuple: set 1, k10 `9fff`, k2 `5503`, k4 `df`, k17 `d7`, k33 `d7`, with the structural guards above. These are the only design-authorized profiles in the two public files. Individual `d7` rights elsewhere are not evidence for admitting another profile. Layout viewing remains a separate permission; no change to existing admitted read-only profiles. Broader custom design rights wait for S3 evidence.

Client admission still requires `fmapp` or `fmwebdirect`, or the existing scoped/audited `devGrantClientToFullAccess` on configured public copies only. Charts needs that existing override; Flicks Full Access has fmapp. Neither the override nor `devGrantFmodataToFullAccess` grants design rights. Never add a design bypass.

Authorized definitions cover field/calculation, relationship, layout, value list and script metadata/decoded steps, with dependencies and partial/unknown decoding explicitly marked. No script execution, generic expression evaluator or mutation route. Reference resolution must be file-scoped and table-qualified where necessary. Check access rights before resource lookup; denied calls must not disclose definition existence, names, formulas or dependency graphs. Raw privilege provenance remains internal evidence, never inspector content.

Add an Inspector entry from the chosen layout and field details, then relationship/script selection through authorized lists. Definitions are escaped text, not executable HTML. Ordinary browsing remains source-free. MCP discovery and calls use the same policy; advertise only admitted inspection tools and retain existing read-only `inspect_schema` semantics rather than silently widening it to source disclosure.

Exit: an authorized person can navigate from `/app/` to each definition kind; JSON/MCP match native/XML evidence. A credentialed record-only account can browse but cannot inspect. Direct URL, forged resource ID, cross-file and stale-session requests reveal no definitions. Missing negative fixture means that criterion is NOT ASSESSED, not inferred from Full Access success.

### B5 — stored-calculation fidelity harness (W3; coordinator supplies independent review)

Depends B0/B2/B4. Extend `evals/client/calc-fidelity.mjs`; add offline derivation under `ops/client-cases/` and `evidence/client-stored-calc-cases.json`. Save per-record results under the run directory, not as a replacement native database.

Inventory every stored-calculation field in Charts and Flicks, including zero-record fields and unsupported formulas. Separately record global calculations. Capture persisted typed results and raw text from immutable input copies, independently of the evaluation response; obtain formula/dependency identity from native bytes and FileMaker XML where available. The same reader lineage is not an independent decoder oracle and must be labeled.

Re-evaluate with the target persisted result withheld: the target lookup must refuse, not return its stored cell; legitimate stored dependency fields remain inputs. Cycles cannot bypass that guard. Use the real production evaluator/context under the same design-authorized read service. A bounded read-only `inspect/calculation` evaluation mode may take field, record and occurrence references for an existing stored formula; it accepts no formula text, replacement values or arbitrary code. W1 freezes the request contract and limits; no eval-only bypass or privileged route. Never replace the browser's stored display value with the diagnostic result.

Each result includes file hash, build, field/table/record/occurrence/repetition IDs, formula digest, dependency IDs, context/exclusion classification, expected persisted value, actual value and status. Compare decimal/date/time/null/repetitions exactly; preserve raw and CR→LF-normalized text separately. No global epsilon. Any evidenced function-specific rounding is part of the declared arithmetic contract, not a post-hoc tolerance.

Statuses: matched, mismatch, unsupported, context-unreproducible. Freeze exclusions before comparison; GENRE's historical AccountName is not reproduced by current Admin identity, and container size cannot be guessed. Stale-storage suspicion remains an unresolved mismatch unless evidence supports classification. Include multiple records and held-out records, nested/related dependencies and different find/sort contexts. Empty-found-set behavior is a separate scenario; it cannot fabricate stored records.

Exit: ledger accounts for every inventoried field and every chosen record; zero unexplained mismatch in the admitted deterministic subset. Constants alone are insufficient for a claim of deeper calculation fidelity. Summary/conditional results require their own evidence; stored matches do not certify them.

### B6 — native charts, conditional admission (W3 decision → W1 → W4)

Depends B0–B3. W3 inventories all 50 Charts objects, then makes one bounded go/no-go decision. Proceed only for a declared chart type/data-source subset with independently decodable categories, series expressions, source mode, grouping/aggregation, order, labels, empty handling and styles. Cross-check XML/native structure; do not confuse chart child 141 with a hide condition (CP1 B6 correction).

If admitted, add `src/native/charts.ts`, `src/read/charts.ts`, `src/client/chart.ts`, shared presentation types and `evals/client/charts.mjs`. Start with the simplest actually present supported type, not an assumed bar chart. W3 computes series under the full authorized view context; W4 draws bounded SVG/canvas from typed points. Validate any decimal-to-plot-coordinate conversion, keeping exact values in accessible labels/readback. Sanitize labels and resource references.

Exit: a supported public chart shows independently derived series values/order, responds to applicable find/sort changes and has screenshot plus API/native-data readback. A second object/context is held out. Unsupported series/type/aggregation fails as a whole with a clear notice, not a convincing partial chart. If decoding is insufficient, stop this packet at the documented no-go; retain all chart placeholders and mark rendering NOT ASSESSED. No fixture-specific data, substitute HTML or hand-authored chart configuration. Native visual parity stays unassessed without rendered native references.

### B7 — independent acceptance handoff (all workers → coordinator)

Integrate a pinned running candidate on a separate coordinator-chosen HTTPS endpoint, without restarting the active assessor's runtime. W1 consolidates real-service backend evals; W3 finalizes evidence/coverage ledgers; W4 maps every new control and state to the criteria below. The coordinator sends a **source-free** brief to the gpt-6.1-sol client assessor and a separate diff to the gpt-6.1-sol code reviewer. No dispatch occurs in this planning turn.

The brief contains build/served hashes, `/app/` navigation, CA trust instructions, public-copy hashes, protected credential-file references, frozen IDs, expected values, readback endpoints and independent source artifacts. The assessor receives no implementation plan or diff. Require PASS/FAIL/NOT ASSESSED per criterion, screenshot paths and authoritative readback. Repair failures; reassess affected criteria only. Existing C1a evidence stands except where the change could invalidate it. Close disposable sessions/views and remove run-created application data after assessment; retain evidence and frozen fixtures.

## 4. Frozen observable completion and eval scenarios

All UI rows start at `/app/` → file sign-in → layout selection on the pinned candidate. Use the public Full Access credentials from the existing fixture contract; generated-profile credentials come from protected files, never the brief body. Screenshots prove visible behavior; readback establishes the file, principal, generation, view revision and native IDs behind it. Native parity is a separate evidence column.

| ID | User action and expected visible result | Readback and negative/held-out case |
|---|---|---|
| B-STYLE | Open two differently themed layouts in each file; switch shell light/dark and return. Native property subsets remain consistent and readable; unsupported properties have honest status. | Theme/layout JSON versus XML/raw property evidence; screenshot each state. Unknown styles cannot inject CSS/URLs. No native pixel-parity claim. |
| B-SUM | Congress find → sort → page → clear find; repeat NW Line Items totals and a no-match find. Totals/counts/averages change with the full set and remain stable across pages. | Complete expected record IDs and independently computed exact aggregate versus view cells. More records than page size; unsupported numeric text and nonterminating average remain explicit. |
| B-CALC | Browse multiple parents and portal rows, then a held-out record. Supported nested/related values and repetitions follow the correct occurrence and row. | Exact stored inputs, dependency paths and wire result; missing-field/global, wrong occurrence, cycle and resource-limit refusals; no blank-as-success. |
| B-COND | Visit Flicks 115/217 and its real hide state; on the visible-rule fixture move between true/false records and portal rows. Correct style changes, no stale overlay or hidden payload. | Evaluated rule/status and final allowed properties versus frozen rule/order/context; hidden-object payload absence. Public hidden case alone cannot pass visible formatting. |
| B-INSPECT | Use Inspector navigation to field/calculation, relationship, script and layout; inspect a partial decode and return to browsing. Definitions/dependencies are readable and unknowns explicit. | JSON/MCP versus XML/native definition digest/IDs. Record-only sign-in can browse but sees no source; direct, forged, table-ambiguous and cross-file requests denied/refused. No execution controls. |
| B-FIDELITY | Inspect a stored formula and its diagnostic result on selected and held-out records; displayed ordinary stored cell remains native. | Complete ledger plus persisted-byte expected values, withheld-target proof and service evaluation. Historical/session/container cases classified; every mismatch visible. |
| B-CHART | Only after B6 go: open supported chart, change applicable find/sort context, revisit a held-out chart; inspect an unsupported chart notice. | Categories, exact values, aggregation and order against independent derivation, plus screenshot; no truncated/partial chart passed as complete. No-go remains NOT ASSESSED. |
| B-SECURITY | Browse under generated view-only account, attempt inspection, logout and replay old links; repeat with unsupported custom profile. | Denials across UI/JSON/MCP, no formula/source leakage, native byte provenance. Unknown custom profile rejected at admission. Positive custom-layout/field behavior remains S3-gated. |
| B-READONLY | Repeat existing browse/find/sort/portals and new inspector/style controls; attempt writes and script actions. | Before/after input hashes, unchanged write gate and OData contract, explicit action refusal, no native mutation or new execution tools. Reuse unaffected A evidence. |

Backend evals call real HTTPS/MCP boundaries with the same principal and compare wire outcomes. Run style sanitization, rule order/Self/repetitions, full-set/page invariance, changed sort/global context, calc budgets, source nondisclosure, per-file ID collisions, session expiry/revocation, stale revisions, denied dependencies and read-only hashes. Use separately labeled synthetic cases for shapes absent from public files; never change public fixtures to manufacture success. Evals belong under `evals/client/`; temporary implementation scaffolding stays outside the repo. No unit/integration/E2E test suite or test dependencies are added.

C1b acceptance requires all admitted mandatory rows and the deterministic fidelity subset to pass, with no architectural/security flaws outstanding. Report no-go charts, missing fixture cases and native oracle parity separately as NOT ASSESSED. A bounded public-profile release may be accepted with those disclosed limits; it cannot be called unrestricted C1b/native compatibility. Do not retroactively weaken criteria to hide failures.

## 5. Cheapest A3/A5 fixture closure without FileMaker Pro

Use one minimal generated schema/security/portal fixture plus a second independently generated file for isolation, outside the public originals. `evidence/oracle/FMUpgradeTool-26.0.3.help.txt` documents `--generateDBFile -src_path <XML>`; `generateDBFile-NativeCore.log` records successful prior generation with 185 nodes and zero failures. This proves a schema-authoring route, not that arbitrary layouts/custom policies or record data are already supported. Reuse the existing XML authoring recipe, then verify each added construct through a fresh FileMaker XML export on a disposable copy.

1. **W3 authors XML, W1 defines security cases.** Include a simple self-related base table with distinct parent/child occurrences, an equality relationship and real portal layout. Data design: one parent with zero children, one with more children than the portal page size, and a second parent with overlapping-looking keys to catch wrong occurrence/parent binding. No scripts, auto-enter, stored calcs, required/unique rules, cascades or lookups in the record-insertion tables. Add a separate tiny conditional-style layout for B3 if practical.
2. **A5 accounts:** Full Access control; enabled known-credential all-layout-view/all-record-read profile with fmapp and no design grant; no-layout/custom-layout profile; custom-field/table-limited profile; disabled/no-client-extension negatives. Encode native policies through the authoring tool, never patch a production role or make a credential-specific branch. Freeze XML intended rights and the actual raw privilege bytes separately. The view-only account must satisfy existing admission guards to prove browse-allowed/inspect-denied.
3. **Freeze generated empty files first.** Capture tool/version/hash, source XML hash, output hash, log and zero failures; export XML on separate copies since native tools may rewrite input. Check actual layouts, relationship occurrence IDs, account status and policy forms. No hardcoded guessed IDs. Failure to generate a requested construct is a blocker, not permission to fake it in server JSON.
4. **Only after a coordinator fixture assignment:** use the existing research writer to insert the minimum known scalar rows into an offline copy, under `researchCandidate:true` and its current guards. This is a bounded fixture experiment, not resumption of broad writer research. Prefer a small shape requiring no split/root growth. If the fresh generated file is outside current writer support, stop and retain the empty security fixture; do not expand writer internals to unblock C1b.
5. Validate byte scope, record/master membership, tree/index bookkeeping and independent expected joins; run existing native consistency/XML/recovery diagnostics on separate copies with exact logs. Recovery is diagnostic only: a recovered candidate cannot replace the fixture as a passing input. Freeze the final candidate/hash and an independently declared seed-value manifest. Our server opens only designated read-only copies after authoring is finished.

**Evidence standard:** generation/XML gives independent native-tool evidence for schema/layout/security definitions. Writer-seeded records plus readback/derived joins give synthetic regression evidence for our reader/client, with shared-writer/reader correlation disclosed. Clean consistency/recovery reports do not establish native indexed finds, runtime privileges, calculated values, rendering or edit/save/reopen. Label all resulting rows `generated-schema/research-seeded`; never `FileMaker-authored-record-oracle`.

This can close A3 empty-parent/distinct-occurrence behavior **for the generated regression profile**, and A5 admitted view-only inspection denial plus fail-closed custom-profile rejection. It cannot honestly close A5's positive custom per-field/per-layout access semantics while S3 rejects those profiles. Preserve the original A3/A5 public-fixture verdicts and append supplemental assessed results; complete native/custom-policy closure still requires S3 and oracle evidence. Do not widen admission merely to turn A5 green. These fixtures also are not automatically held-out native-writer acceptance files once used to develop or calibrate the writer.

## 6. Deferred gates and protected state

- **Oracle/S2:** publication, P6, hosted native writes, OData CRUD, C1c editing and durability remain closed. Required evidence includes native authored record-edit/bookkeeping differentials, error-free open without recovery, indexed finds/sorts, native edit/save/reopen, a genuinely held-out file and R6 effects or enforced exclusions. W7 root growth remains unassessed. Static decoding and generated fixtures do not open this gate.
- **S3:** custom/per-record/per-field/per-layout privilege admission and broader design profiles; current fail-closed refusals stand. No general production readiness claim from Full Access samples.
- **R7/C2/C3:** schema, relationship, calculation, script and layout mutation/compilation remain deferred. Inspection is not authoring.
- **Script/bridge gate:** script execution, triggers, buttons, Flicks scripted web viewer and equivalent sample-specific HTML remain unsupported. Containers, missing references, ambient variables and unevidenced calc/summary/chart modes keep explicit refusals.
- **Native oracle references:** general number-text/collation behavior, nonterminating arithmetic semantics, native visual/conditional/chart parity and stored-history questions stay unassessed where no reference exists. C1b may report model agreement with its source limitations, never native observations it did not obtain.

Every packet protects `/Library/FileMaker Server/Data/Databases`, installed FileMaker applications/binaries, both handoff repositories, customer accounts/services, unrelated worktree changes and personal windows/tabs. All fixture mutations stay in explicitly assigned disposable paths under `<repo-root>/fixtures`; originals stay closed and immutable. Browser assessment is background and non-disruptive. Do not stop/reconfigure production FMS or choose an oracle on the operator's behalf. No Data API, port 5003, backups, Admin Console, WebDirect server, ODBC, SQLite persistence or write-gate changes. Do not restart an active assessor endpoint. Preserve `STATE.md` and existing run artifacts; coordinator owns state updates and later assignments.
