# Flow Spec: openFM Core Hardening (Waves 1, 2, and 3)

## Wave 1: Client UI & Table Mode Polish
1. **Table Mode (`src/client/layout.ts`, `src/client/app.css`, `src/client/main.ts`):**
   - **Portal exclusion:** Top-level Table columns include only layout body fields outside portals (never related portal child fields).
   - **Blank layout fallback:** When a layout body contains 0 field objects, Table mode falls back to the layout's base-table fields (in field order) so blank utility layouts still display records cleanly.
   - **Full-width responsive layout & auto height:** Table mode expands to fill the available viewport width (`min-width: layoutWidth`) with no hardcoded `28 * (records + 2)` height clipping.
   - **Inline editing:** Editable scalar fields (text, number, date, time, timestamp, choice lists, calendar pickers, and session globals) render inline interactive controls in Table cells and persist changes through the same optimistic-concurrency write path as Form/List views.
   - **Active row highlight:** Selecting a row highlights the entire row (`tr.fm-current`) even when fields have explicit background fill styles.
   - **Container cells:** Container fields render thumbnail/filename/download links instead of `⚠`.
   - **Column sorting:** Clicking a Table column header sorts ascending/descending via the existing view sort pipeline and shows a sort direction indicator.
2. **Core Single-Step Button Actions (`src/client/layout.ts`, `src/client/main.ts`):**
   - Buttons bound to single native steps (`New Record/Request`, `Delete Record/Request`, `Duplicate Record/Request`, `Go to Record/Request/Page`, `Show All Records`, `Commit Records/Requests`, `Revert Record/Request`, `Enter Find Mode`, `Perform Find`, `Close Popover`, `View As`) render as active buttons and execute the corresponding client action instead of rendering as dashed `unavailable`.

## Wave 2: Calculation Engine Core Closure (`src/calc/capabilities.ts`, `src/calc/evaluate.ts`)
1. **Unified Function Closure:** Promote the 28 deterministic text/number/value-list/JSON functions + `/` division + safe `Get()` parameters (`CurrentDate`, `CurrentTime`, `CurrentTimestamp`, `AccountName`, `LayoutName`, `TotalRecordCount`, `SystemPlatform`, `UUID`, `UUIDNumber`, `RecordID`, `CurrentHostTimestamp`, `LastErrorDetail`) from script-only to all field, hide, conditional-format, and portal-filter formulas.
2. **`Let` & `While`:** Implement lexical-scoped `Let ( [ a = ... ; b = ... ] ; body )` (sequential bindings, nested `Let`, `$local`/`$$global` bindings in script mode) and bounded `While ( init ; condition ; logic ; result )`.
3. **Date, Time & Timestamp Functions:** Implement `Date(m; d; y)`, `Year`, `Month`, `Day`, `DayOfWeek`, `DayName`, `MonthName`, `Time(h; m; s)`, `Hour`, `Minute`, `Seconds`, `Timestamp(date; time)`, `GetAsDate`, `GetAsTime`, `GetAsTimestamp`.
4. **Core Math, Text, JSON & Utility Functions:** Implement `Average`, `Div`, `Random`, `Filter`, `Proper`, `TrimAll`, `WordCount`, `LeftWords`, `RightWords`, `MiddleWords`, `Quote`, `SerialIncrement`, `JSONDeleteElement`, `JSONFormatElements`, `JSONGetElementType`, `Base64Encode`, `Base64Decode`.

## Wave 3: Native Script Engine Core Closure (`src/native/script-run.ts`)
1. **Record Lifecycle Steps:** Execute `New Record/Request` (7), `Duplicate Record/Request` (8), `Delete Record/Request` (9), and `Revert Record/Request` (51) natively with full privilege/validation enforcement.
2. **Found Set, Find, Omit & Sort Steps:** Execute `Enter Find Mode` (22), `Perform Find` (28), `Omit Record` (25), `Show Omitted Only` (27), `Constrain Found Set` (126), `Extend Found Set` (127), and `Sort Records` (39) natively against the live snapshot and working record set.
3. **Looping & Multi-Record Mutations:** Allow `Set Field` (76), `Set Field By Name` (147), `Go to Record/Request/Page` (16, including `exitAfterLast`), `New Record/Request` (7), `Delete Record/Request` (9), and `Commit Records/Requests` (75) inside `Loop`s.
4. **Expanded `Set Field` & Batch Updates:** Support `date`, `time`, `timestamp`, and session `global` fields in `Set Field` (76); add `Set Field By Name` (147) and `Replace Field Contents` (91).
5. **Error Capture & Practical Limits:** Propagate accurate FileMaker error codes into `Get(LastError)` (e.g. `101` record missing / end of found set, `401` no records match find, `102` field missing) and raise execution caps (`MAX_EXEC_STEPS = 5000`, `MAX_LOOP_ITERS = 2000`, `MAX_CALL_DEPTH = 16`).

## Verification Criteria
- **Backend Evals (`evals/core-waves-1-2-3.mjs`):** Exercises Wave 2 calculations (stored/unstored fields + `Let`, `While`, Date/Time/Timestamp, JSON, text/math/UUID) and Wave 3 native scripts (loops updating found sets, `New/Duplicate/Delete/Revert Record`, `Enter Find Mode` + `Perform Find`, `Omit`/`Show Omitted`, `Set Field By Name`, `Replace Field Contents`, `Get(LastError)`) against real native `.fmp12` files with authoritative readback.
- **UI Functional Assessment (`gpt-6.1-sol` via `assess.sh`):** Drives the running openFM web client (`/app/`) in Form, List, and Table modes verifying Table inline editing, column sorting, active-row highlight, full-width rendering, portal column exclusion, and single-step buttons with authoritative `.fmp12` readback.
- **Code Review (`gpt-6.1-sol` via `review.sh`):** Independent review of the full diff before push and deploy to `openfm.dev`.
