# Client read evals (C1a)

These backend scenarios submit real HTTPS and MCP requests to a running candidate. They are not unit tests, and the repo holds no test runner. Outputs go to ignored run directories under `runs/` or `fixtures/runs/`. Scenario scripts (`catalog.mjs`, `views.mjs`, `portals.mjs`, `calc-fidelity.mjs`, `auth.mjs`, `mcp.mjs`, `read-only.mjs`) are added by packets CP1–CP3. This file covers the frozen inputs they use.

## Frozen inputs

- Cases: `evidence/client-read-cases.json` (cases A1–A8, layout-privilege forms, blockers B1–B7, the C1a support list). Narrative: `docs/client-compatibility.md`.
- Files: `fixtures/inputs/Charts.fmp12` (sha256 `3dd0a1d6dab1568ea2eb34b1e367a533e9d95a04df3d66f26c7b308a19101ea5`) and `fixtures/inputs/Flicks.fmp12` (`49006c6383b7d0708d5af4d6c5ebe8d4b6d43dd5811d38fe9bceecfb9efc1421`). Host them as disposable copies the way `ops/dev/prepare-runtime.sh` and `runtime/config.json` do (names `Charts` and `Flicks`). Never use the inputs or originals in place. Client admission (decision B7) requires `fmwebdirect` or `fmapp`, S1 record admission and the layout rule in `docs/client-compatibility.md` §3. Charts grants neither privilege, so its copy needs `devGrantClientToFullAccess: true`; `devGrantFmodataToFullAccess` covers OData only and does not admit a client. Flicks `Admin` is an `fmapp` member and needs no client override. Host NativeCore without any override for the denial cases: `editor` is denied (`fmodata` only), and `admin` is admitted with 0 layouts.
- `fixtures/originals/Charts-fmapp.fmp12` (database `Charts-fmapp`, no overrides; `evidence/charts-fmapp-manifest.json`): Charts with fmapp granted to [Full Access] by FMUpgradeTool. Use it **only for stored-calculation fidelity**. Its `--generateGUIDs` step dropped local CSS from 178 layout objects and surfaced the default custom-menu catalog, so it **must not be used for style, layout or browsing evidence**.
- Sign-in: `Admin` with the blank credential on Charts and Flicks (public samples). Fixture accounts for denial cases are in `fixtures/private/credentials.json` under `NativeCore.*` / `NativeOther.*`. Read values from the file at run time. Never print, log or commit them.

## How each expected value was produced (reproducible)

All captures used copies in `fixtures/runs/cp0-oracle/`. The helper scripts are committed in `ops/client-cases/` (`run.sh` runs them in order); outputs go to the ignored `fixtures/runs/cp0-oracle/`.

1. **FileMaker XML** (`fm-xml`). Copy the input, then run:
   `runtime/tools/fm26.0.3/bin/FMDeveloperTool --saveAsXML <copy> Admin "" -t <File>.xml -id -q`
   This rewrites its input file, so use a throwaway copy. Tool sha256 `b7f29c58…6cf7`. Charts.xml sha256 `70401262…494b` and Flicks.xml `c94b5d80…e334` (2026-12-10).
2. **Native reader** (`native-reader`). Run `node --no-warnings ops/client-cases/inventory.ts <copy> <out.json>` for the catalog/layout inventory, `privs.ts <copies…>` for raw privilege bytes, and `cases.ts <Charts copy> <Flicks copy> <out.json>` for the case derivations (joins, finds, sorts, decimal sums). They import `<upstream-reader>/engine/packages/fmp12/src/index.ts` (revision `907e8f9`) read-only. `ops/client-cases/build_cases.py`, run from the repo root, regenerates `evidence/client-read-cases.json` from those outputs.
3. Check the input hashes before and after a run. They were unchanged on 2026-12-10.

Without the helper scripts, every expected value can be re-derived from the rules stated in `docs/client-compatibility.md` §2 using any reader that returns raw stored text per record id.

## Scoring rules for later scenarios

- Compare ids and values exactly: decimal strings, never JS numbers. Stored CR/CRLF are served verbatim since CR1 (vendor `decodeTextExact`), as FMS 21 returns them; independent oracles that use the handoff engine reader still normalize CR to LF, so compare those after normalizing both sides and say so.
- A `native-reader`/`derived` match is evidence against the reader model, not FileMaker parity (blocker B4). Report FMS/FMP parity as NOT ASSESSED.
- Criteria covered by blockers B1–B3 are NOT ASSESSED unless the coordinator supplies a frozen fixture. Never substitute a fabricated portal or account.
- A layout grant that is not one of the observed byte forms must deny. A scenario that sees an unknown form admitted is a FAIL.
- Native input hashes must be unchanged after every scenario (A6).

## Auth note: new tabs and CSRF (CP3 fix2)

A new tab shares the session cookie but has no CSRF token, and adding a file binding (`POST /session` with an existing cookie) still requires one. The tab therefore first calls `GET /api/client/v1/session`, which returns `{csrfToken, databases}` for the cookie's session. CSRF is not weakened: the cookie is SameSite=Strict; there is no CORS, so only our origin can read the body; and a foreign `Origin` or `Sec-Fetch-Site` other than `same-origin`/`none` is refused with 403. `auth.mjs` checks the readback and these refusals.

## C1b frozen inputs (B0)

- Cases: `evidence/client-c1b-cases.json` contains the B1–B6 targets, held-out record IDs (frozen by rule before implementation), named limitations and blockers C1B-0-1 to C1B-0-5. Narrative and the B4 design-inspection admission tuple: `docs/client-c1b-compatibility.md`.
- Coverage: `evidence/client-function-coverage.json` lists every calculation-bearing site in both public files, including XML-only and undecodable sites, and one ledger row per function and context. Matched/mismatched counts are filled in by B2/B5 evals; they never shrink the denominator.
- Reproduce with `ops/client-cases/run-c1b.sh` (after `run.sh`). It runs `c1b-inventory.ts` (reader sites and our binder status), `c1b_xml_calcs.py` (FileMaker XML census) and `build_c1b.py`, all on copies.

## C1b B2: calculation and summary depth

- `summaries.mjs` (scenario B-SUM) checks every Charts summary on its layout (Congress 17, US Coasters 32, NW Line Items 42) over the complete found set, on every page, through find, sort and clear-find revisions and a no-match find. Expected values come from native stored text (`evals/lib/native-dump.ts`) under the rules in `src/calc/summary.ts`. Found sets holding number-field text, and nonterminating averages, expect their explicit refusals.
- `calc-fidelity.mjs` adds the frozen held-out records for each multi-hop site, portal-row binding on layout 45, the MOVIE global calculations on Flicks layout 117, and the StDev precision contract checked against the FileMaker-persisted Congress 31/32 results. List, indexed global repetitions and Get ( RecordNumber / FoundCount ) are NOT ASSESSED over the wire: no public layout shows them, so they wait for the B5 inspect/calculation route.
- Both scripts write per-site comparisons (`calc-ledger.json`, `summaries-ledger.json`) to the run directory. `ops/client-cases/b2-ledger.ts <Charts copy> <Flicks copy> <run dir> <build> <out>` merges them with the current binder status into `evidence/client-coverage-b2.json`. That file overlays the B0 ledger, which stays unchanged, and gives every B0 site one B2 disposition. Run both scripts with the same `--out` directory.

## B5: bounded read-only calculation evaluation (`inspect/calculation` evaluate mode) — contract (W1, for W5)

This evaluates an **existing** calculation field (stored or unstored) for one record. Its purpose is fidelity diagnosis: the target's own persisted value is withheld. The mode accepts no formula text, no replacement values and no code. It never changes a stored value or what the browser displays.

**HTTP:** `GET /api/client/v1/databases/{dbId}/inspect/calculation/{fieldId}/evaluate?tableId=T&recordId=R[&occurrenceId=O][&repetition=N]`

**MCP:** tool `evaluate_stored_calculation` with arguments `{tableId, fieldId, recordId, occurrenceId?, repetition?}` (integers). It is advertised only to design-admitted principals and annotated read-only with capability `inspect`.

**Order of checks:**
1. Design admission (C1b B4 tuple, native extension; no override). Every failure is the same 403, whatever the ids.
2. Request validation, answered with 400:
   - `tableId` and `recordId` are required.
   - `repetition` is 1-based and defaults to 1.
   - Any other parameter is refused (formula, value, expression, …).
3. The evaluator (404 for an unknown table, field, record or occurrence; 400 `not-a-calculation` when the field is not a calculation).
4. Budget, cancellation, the UTF-8 response bound and the generation are checked before publication, as for every client response.

**Evaluator contract (W5).** Module `src/calc/withheld.ts` exports:

```
evaluateFieldWithheld(ctx: ReadRequestContext, access: PresentationAccess,
  ref: { tableId: number; fieldId: number; recordId: number; occurrenceId?: number; repetition: number }) -> WithheldResult
```

- It is called only after admission and validation.
- It throws errors carrying `{status, code}`: 404 `not-found`, 400 `not-a-calculation`, 400 `repetition-out-of-range`. Cancellation throws through `ctx.cancellation`.
- **Withholding:** the evaluator must never read the stored cell of `(tableId, fieldId, recordId)`, in any repetition and through any path. That includes a related occurrence of the same table that resolves to the same record, and a cycle back to the target. Such a read yields `status: 'error'`, reason `withheld-target-referenced`. Legitimate dependencies are ordinary inputs.
- `occurrenceId` defaults to the field's calculation context occurrence. It must be a local occurrence of `tableId` (otherwise 400).

**Response** (`data`, inside the usual `{apiVersion, requestId, generation}` envelope, HTTP 200 for every evaluation outcome):

```
{
  status: 'value' | 'unsupported' | 'error',
  reason?: string,                 // code when status is not 'value' (e.g. 'function-not-supported:Foo', 'withheld-target-referenced', 'division-by-zero')
  value: null | { type: 'text'|'number'|'date'|'time'|'timestamp', value: string },   // decimal strings, ISO temporal text
  display: string | null,          // formatted per the field's display rules when known, else null
  formulaDigest: 'sha256:<hex>',   // over the UTF-8 formula text; the text itself is not returned here
  dependencyIds: [{ tableId, occurrenceId, fieldId }],
  evaluationContext: { tableId, fieldId, recordId, occurrenceId, repetition, generation, evaluationTime, withheld: { tableId, fieldId, recordId } }
}
```

The persisted value of the target never appears in the response. Evaluation never writes. A non-admitted principal never learns whether the ids exist. Until `src/calc/withheld.ts` exists, admitted requests return 501 `unsupported:evaluate`.

The `inspect.mjs` B5 checks cover: admitted evaluation, the uniform 403 for readonly and override principals, 400 for missing or extra parameters (including a formula parameter), 404 for unknown ids, and the absence of the stored value from responses. Expected values come from W5's fidelity ledger.

## C1b B5: stored-calculation fidelity ledger (W5)

- `ops/client-cases/stored-calcs.ts <Charts copy> <Flicks copy> evidence/client-stored-calc-cases.json` inventories every stored and global calculation field and records the persisted typed value and text on the frozen development and held-out records. It uses the handoff engine reader, independent of the service. Exclusions are frozen in the same file before any comparison: Flicks 136/49 (container size) and 178/24 (historical AccountName). It also derives expected values for the unstored B2 targets that no layout shows. Text limitation: the reader normalizes stored CR to LF while decoding, so raw CR bytes are not recoverable through this reader.
- `calc-fidelity.mjs` calls the evaluate route for every inventoried field and record. Each result is classified as matched, mismatch, unsupported or context-unreproducible, compared exactly as typed values with no tolerance. Per-record results go to `stored-calc-ledger.json` in the run directory. Charts stored calculations are evaluated on `Charts-fmapp` (FX3b), where Admin is design-admitted natively. That file has the same records and stored values, which `stored-calcs.ts` checks (4th argument: a copy of Charts-fmapp). Results are reported for the frozen sample and again for all records. Charts itself still needs the override and so cannot use the route. The StDev contract was fitted after seeing all records; the ledger and overlay carry this disclosure.
