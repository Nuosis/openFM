# Client read compatibility (CP0)

Status: **frozen public read cases for C1a**. Blockers B1–B4 are open; B5 and B6 were resolved in CP1, and B7 is decided (see §5). Packet CP0 of `docs/CLIENT-PLAN.md` §8, captured 2026-12-10 PDT by Opus 5.5 worker W3. Machine-readable cases: `evidence/client-read-cases.json`. Reproduction: `evals/client/README.md`.

Nothing here is a FileMaker Server or FileMaker Pro observation of records or rendering. No such oracle runs on this host (`evidence/oracle-manifest.json` → `infeasible_on_this_host_now`). Each value names its source:

| Source tag | Meaning |
|---|---|
| `fm-xml` | FileMaker's own export: FMDeveloperTool 26.0.3 `--saveAsXML … -id -q` on copies. Covers catalog, layouts, value lists and privileges. It has no record data. |
| `native-reader` | Engine reader at `907e8f9`, imported read-only on copies. This is the same decoder lineage as `vendor/fmp12-reader`, so it cannot catch a decoder fault the server shares. |
| `derived` | Computed from native-reader record values by a stated rule (join, find, sort, sum). The rule models FileMaker; it is not an observation. |

Inputs: `fixtures/inputs/Charts.fmp12` (sha256 `3dd0a1d6…01ea5`) and `fixtures/inputs/Flicks.fmp12` (`49006c63…c1421`). Both were unchanged after the run. All work used copies under `fixtures/runs/cp0-oracle/`. `--saveAsXML` rewrote the Charts copy, as P0 recorded for that tool. Sign-in for both public files is `Admin` with the blank credential the public samples ship with. This is the same as `evals/s1`, and it is not in `fixtures/private/credentials.json`.

## 1. Catalog inventory

Native table-occurrence ids are the reader ids. FileMaker XML ids equal the native id + 1064960. Layout, object, field, value-list and relationship ids are the same in both sources. XML and reader agree on every layout id, name, occurrence and part list, on both portals, on all value lists and on every tab panel, except where §6 says otherwise.

| | Charts | Flicks |
|---|---|---|
| Base tables / occurrences | 10 / 10 (one occurrence per table) | 8 / 11 (SOLUTION, LIBRARY_CODE and TITLE each have two occurrences) |
| Records | Untitled 1, US Population 22, Demo 1, Congress 540, Grades 67, US Coasters 250, NW Customers 89, NW Line Items 2156, NW Salespeople 9, NW SalespersonCustomers 464 | FOCUS 66, SOLUTION 1, LIBRARY_CODE 10, MOVIE 100, TITLE 101, GENRE 10, MOVIE_GENRE 302, MOVIE_GLOBAL_RATING 100 |
| Relationships | 1: NW Customers=SPC (Customer); 3: Line Items=SPC (Customer, Salesperson); 4: Line Items=Salespeople | 269: MOVIE→movie.TITLE~display (ID=id_movie and global const_display_gt=type); 26, 314, 348, 350 cartesian |
| Layouts | 24, plus folders and separators in the XML list | 4 |
| Parts | header/body/footer on every layout | header/body/footer (31), header/body (115), top-navigation/body (117, 149) |
| Objects | 408 XML layout objects: 105 field, 50 chart, 45 button, 33 tab panel, 8 tab control, 1 portal | 139 XML layout objects: 66 field, 8 button, 1 portal, 1 web viewer |
| Portals | layout 45 obj 23 → NW SalespersonCustomers (138), 9 rows, unsorted, unfiltered | layout 115 obj 215 → LIBRARY_CODE (136) on a LIBRARY_CODE layout: a current-table portal, 16 rows, delete allowed |
| Value lists | none | 1 boolean, 3 library_code_languages, 66 rating, 67 payload_mime (custom); 56 genre_ids, 59 movie_all, 60 movieYear_active (field); 57 genre_active (references a missing occurrence) |
| Tab/slide controls | 8 tab controls, 33 panels (layouts 22, 26–30, 33, 36). Each panel holds one chart | none |
| Conditional formatting | none | layout 115 obj 217: `Get ( WindowMode ) ≠ 4` → transparent background |
| Hide conditions (XML) | none | layout 31 objs 23, 24: `True`; layout 115 obj 217: `Get ( AccountPrivilegeSetName )` test (also in Find mode) |
| Script triggers | layout 51 OnLayoutEnter → script 6 "Show House" | layout 117 obj 29 OnObjectSave, obj 40 OnObjectModify |
| Web viewers | none | layout 31 obj 4 `wv_main` |
| Themes | 1 Cool Gray, 5 River | 6 decon.dark, 7 minimal_developer (custom) |
| Scripts / custom functions | 6 / 0 | 22 XML `<Script>` entries (folders not separated) vs 14 in the reader catalog / 0 |

### Calculations, summaries and globals

| Kind | Charts | Flicks |
|---|---|---|
| Stored calculations | Congress 31 `StDev(Conservative_*)`, 32 `StDev(Liberal_*)` | FOCUS 101 and MOVIE_GLOBAL_RATING 29 `1`; LIBRARY_CODE 49 payload size (container-dependent); GENRE 24 `Get ( AccountName )` (session-dependent, cannot be reproduced from context) |
| Global calculations | – | MOVIE 19/20/21 `"alternative"`/`"original"`/`"display"`; saved values match their formulas |
| Unstored calculations | NW Customers 2 `Sum ( NW Line Items::Extended Price )` (two hops from occurrence 135); NW Salespeople 2 `Count (SPC::Customer)`, 3 `Sum (SPC::Total Sales)` (both multi-hop); SPC 3 `Sum ( NW Line Items::Extended Price )` (direct, relationship 3) | FOCUS 99 `List(globals)`; LIBRARY_CODE 32, 38–42 (FOCUS repeating globals indexed by `index`); MOVIE 29 and MOVIE_GLOBAL_RATING 22–25, 33–36 (`<Field Missing>` references, `$$` variables, `Get ( RecordNumber/FoundCount )`) |
| Summaries | Congress 17, 18, 20–25 average, 30 count; US Coasters 11 count; NW Line Items 27 total | none |
| Saved globals | none | FOCUS: 36 global fields with saved values, including repeating ones; LIBRARY_CODE 44; GENRE 19, 21; MOVIE_GLOBAL_RATING 28 `Admin`, 32 `neutral` |

Formulas with `<Field Missing>`/`<Table Missing>` reference deleted objects. They must refuse and never evaluate to empty.

## 2. Frozen C1a cases (summary; exact ids are in the JSON)

| Row | Case | Expected | Source |
|---|---|---|---|
| A1 Charts | Layout 31 Grades (occurrence 133, theme 1, form). Records 1, 2, 3 = `Derick, Craig`/.1/.5, `Pilkington, Rosella`/.1/.5, `Baudry, Jim`/.2/1; 67 records, last id 67. Second layout: 45 (theme 5) | Values and order | native-reader; layout `fm-xml`+reader |
| A1 Flicks | Layout 117 (MOVIE 391, table view, theme 6). Record 661 then 662. 661: `movie.TITLE~display::title` = `A: The Gray Road` (TITLE record 1251, relationship 269); `SOLUTION__all::name` = `Flicks Web Viewer Framework` (SOLUTION record 1, cartesian relationship 314); `const_alternative_gt`/`const_original_gt`/`const_display_gt` = `alternative`/`original`/`display` (saved globals). 662: title `B: Star Forge` (TITLE 1252); 100 records, last 760 | Values | native-reader |
| A2 Charts | Congress (layout 17): State=California AND Party=D AND Chamber=House → 35 ids. Sort District↑ Name↑ and District↓ Name↓; no-match State=Atlantis → 0 | Full ordered id lists | derived |
| A2 Flicks | Related `movie.TITLE~display::title` contains `Gray` AND year=2016 → **[661]** (confirmed; it is the only gray/grey title; 10 movies have year 2016). Sort related title↑ year↑ and ↓↓ over all 100; no-match year=1800 → 0 | Full ordered id lists | derived |
| A3 Charts | Layout 45 portal 23 via relationship 1. Parent 1 → [89, 208, 283, 326]; parent 13 → [220]; parent 70 → [46, 84, 137, 198, 267, 314, 377, 424, 457] (page 4 → 4/4/1) | Row ids in order | derived |
| A4 | Value list 56 (pairs ordered by name, Action…Thriller); custom lists 1 and 67; relationship 269 through saved global `display` (661 → [1251]); `SPC::Total Sales` per portal row (parent 1: 933.5, 1208, 814.5, 1317); Charts tab controls and panels | Pairs, ids, decimals | derived, `fm-xml`+reader |
| A5 | Wrong credential; Charts disabled account 1; Flicks external accounts 27–29; NativeCore `reader` (10 02) and `editor` (fmodata only; no fmwebdirect/fmapp after decision B7) denied; NativeCore `admin` admitted with 0 layouts; cross-file tokens | Denials | policy bytes |
| A6 | Flicks web viewer 31/4 and buttons; Charts buttons and layout 51 OnLayoutEnter not run; write routes refused; input hashes unchanged | Notices, hashes | `fm-xml`+reader |
| A7 | Native themes per layout unchanged by the shell theme | Theme ids, hashes | `fm-xml`+reader |
| A8 | The A2 Flicks, A3 Charts and A4 list 56 cases over MCP; A5 negatives over MCP | Same ids as JSON | derived |

The rules behind derived values are: unsorted order is ascending record id (true of the stored id order in every table used). Text matching follows FileMaker's English index: case-insensitive, one key per return-separated line, and empty keys never match. Exact matching gives the same results here. Related sort uses the first related record (every movie has exactly one display title). Text sort uses ICU `en`, and plain lowercase code-point order gives the same result. Sums use exact decimal arithmetic on the stored text.

## 3. Layout privileges (admission)

Location: privilege set node `[23,2,5,<id>]`, child 9 — kv 4 layouts, kv 17 scripts, kv 33 value lists. Every set in the four files (16 sets) has exactly these three keys in child 9, with no children and no long values.

| Raw form | Meaning (FileMaker XML label) | Observed in | Layout view | Design inspect |
|---|---|---|---|---|
| k4 `df` | Layouts all modifiable | set 1 in Charts, Flicks, NativeCore, NativeOther | allow all | layouts: allow |
| k4 `de` | Layouts all view only | sets 2, 3 everywhere; Flicks 4; NativeCore/Other 4, 5, 6 | allow all | deny |
| k17 `d7`/`d6` | Scripts modifiable / executable only | all sets | – | scripts: d7 only |
| k33 `d7`/`d6` | Value lists modifiable / view only | all sets | – | value lists: d7 only |
| set 1, kv10 `9fff` | Full Access, manageDatabase=True | set 1 only | – | schema/calcs/relationships: this exact form only |

Flicks set 4 (`workgroup`) stores k17 `d6` and k33 `d7`, and its XML says Scripts View=ReadOnly and ValueLists Create/Edit/Delete. This pins k17 as scripts and k33 as value lists without relying on the reader.

**Unknown forms deny:** any other k4 byte, including FileMaker's "All no access" and per-layout Custom privileges (neither observed); child 9 missing, or with extra keys, children or long values; other k17/k33 bytes; any record profile S1 does not admit; manage-database on any set except id 1 with kv10 `9fff`. The XML `<Other value>` is not the raw kv10 word: the XML values are 65535/25348/24577 where the raw words are 9fff/0304/0001. Do not substitute it for the bytes.

**C1a admission rule (client channel).** A principal may view all layouts only if every one of these holds:

1. The privilege set has child 9.
2. Child 9's kv keys are exactly {4, 17, 33}.
3. Child 9 has no child nodes, long values or segments.
4. k4 is exactly `df` or `de`.
5. k17 and k33 are each exactly `d6` or `d7`.
6. S1 record admission: kv 2 is exactly `55 03` or `10 03`, and there is no per-table child 5.
7. Client extension gate (decision B7): the set is a member of `fmwebdirect` or `fmapp` (extended-privilege status `01 01`). The only alternative is the audited `devGrantClientToFullAccess` override, which applies to set 1 on configured public copies only. OData keeps requiring `fmodata`.

If any guard fails, no layout is listed, and direct layout, view, portal and value-list requests deny. C1a serves no design inspection. Implemented in `src/auth/presentation-policy.ts` (`designGrants` and `presentationAccess`).

Public-file principals: only `Admin` (set 1, Full Access) can sign in to Charts or Flicks. On the client channel, Flicks `Admin` is admitted natively because set 1 is an `fmapp` member. Charts grants neither `fmwebdirect` nor `fmapp`, so Charts `Admin` needs `devGrantClientToFullAccess`; `devGrantFmodataToFullAccess` alone does not admit a client. Charts account 1 is disabled. Flicks account 25 is Full Access with an unknown credential. Flicks accounts 27–29 are external (28 and 29 are disabled).

## 4. Bounded C1a support list

- **Objects:** header/body/footer/top-navigation parts; edit-box fields; checkbox and popup controls with custom lists 1 and 67; the list-56 popup after B5 is resolved; text; rectangles; portal 23; tab controls and panels; table view; currency/decimal number format (Charts 45/26); hide condition literal `True`.
- **Shown as unavailable with a notice:** charts; web viewer; buttons and script actions; script triggers; conditional formatting and the `Get ( AccountPrivilegeSetName )` hide condition (C1b; suppress the object's content with a notice); summaries (C1b); the current-table portal on Flicks 115.
- **Relationships:** single and two-predicate equi-joins; equi-join with a saved-global-calc predicate; cartesian join.
- **Functions:** `Sum` over a related set, in exact decimal. Global calculations are read from saved storage, not evaluated.
- **Find:** text equals; contains/word-start on a related field; number equals; AND of criteria; no-match.
- **Sort:** text and number in both directions; related field (first related record); record-id tie-break.

## 5. Blockers

| Id | Affects | Blocker |
|---|---|---|
| B1 | A3 | No public-file portal has a parent with no children. All 89 Charts parents have 1–9 children, and Flicks 215 is a current-table portal. Needs a coordinator decision: an authored fixture (records cannot be inserted headlessly) or NOT ASSESSED. |
| B2 | A3 | No portal uses same-table distinct occurrences. Such occurrences appear only in related fields (Flicks 393 vs 488) and cartesian joins. |
| B3 | A5, C1b | No non-Full-Access account with a known credential and layouts/records exists. No custom layout/field privileges exist anywhere. Coverage of restricted profiles is NOT ASSESSED without a frozen security fixture. |
| B4 | all record values | No FileMaker oracle for records, find/sort or rendering. Expected values share the server's decoder lineage. |
| B5 (resolved in CP1) | A4 list 56 | The reader drops show-second-only/sort-by-second, which the XML records. The list must refuse until CP1 decodes and verifies these flags. |
| B6 (resolved in CP1) | A1/A4 | The reader reports hide formulas on Charts charts (15/27, 26/46, 33/58, 33/61) that the XML does not have. Treat this as a decoder false positive and do not suppress those objects. |
| B7 | admission | **Decided** 2026-12-11 (CLIENT-PLAN.md, "Coordinator decisions after CP0"). Client admission requires `fmwebdirect` or `fmapp`, plus S1 record admission and the §3 layout rule; OData keeps `fmodata`. Charts (no member of either) needs `devGrantClientToFullAccess`. Flicks `Admin` (set 1, `fmapp`) needs no override. NativeCore `editor` (set 6: `fmodata` only) is denied client admission. |

### CP1 outcome (2026-12-11 PDT)

- **B5 resolved in `src/native/layouts.ts`:** value-list options are now read from the raw key-2 bytes. Across 21 field lists in seven files (Flicks plus the six Claris templates), flags `00` always pair with the XML's "first field shown, sorted by first, no second field". Flags `06` always pair with "first field hidden, second field shown, sorted by second". The two bits cannot be told apart in these samples, so only those two whole forms are admitted, with the observed tail `020100020100017a`. Everything else refuses: other flags, another tail (Claris Tasks list 5), a second field from another occurrence (Flicks 59), a missing occurrence (Flicks 57), or "related values only".
- **B6 resolved in `src/native/layouts.ts`:** a genuine hide condition stores its tokens directly in object child 141 (kv 5): Flicks 31/23, 31/24 and 115/217. Chart objects use children 128 and up as formula slots, with tokens one level deeper (141 → 5). The reader's nested fallback misread those slots as hide conditions. Chart child 141 is now never treated as a hide condition. Any other child-141 form is `undecoded` and suppresses the object.
- **B7 decided** (CLIENT-PLAN.md, "Coordinator decisions after CP0"): client admission requires fmwebdirect or fmapp, plus the layout rule in §3 and S1 record admission. NativeCore therefore admits `admin` (set 1 has fmapp) with 0 layouts, and denies `editor` (fmodata only).

## 6. Observed decoder disagreements

- The B5 and B6 disagreements above.
- Charts layout 51's OnLayoutEnter trigger and Flicks layout 117's object triggers are present in the XML. CP1 must confirm the reader exposes them before claiming that it shows notices for them.
- Flicks value list 57 and several calculations reference occurrence 402 / `<Table Missing>`, which no longer exists. Refuse them.

## 7. Stored text in number fields (C1a-fix1, 2026-12-11 PDT)

Charts Congress stores non-numeric text in number fields: District (14) `AL` on record 8 and six other records, and `*`, ` *`, `N/A*` or `?` in rating, rank and score fields (4–7, 9–11, 19, 26, 27). Charts Untitled stores `dad`. Flicks SOLUTION stores `v4.2` and `Context Demo`.

**Rule (inferred, not observed in FileMaker):** FileMaker's number index keeps only numeric characters, so text with no digit has no numeric value.

- In finds, such a value counts as present ("not empty") and never matches a numeric comparison.
- In sorts, it orders with the empty values: first when ascending, last when descending, with ties broken by record id.
- Its cell shows the stored text as entered, typed `stored-text`, with the notice `number-field-holds-text`. No number is invented, and no record is dropped.

Text that mixes digits with other characters (`v4.2`) would need FileMaker's digit extraction, which is not established here. Sorts or numeric finds that need its value are refused explicitly (501), and the refusal names the real table, field and record.

This rule is implemented in `src/read/views.ts` and `src/read/service.ts`. FileMaker parity is NOT ASSESSED (B4).
