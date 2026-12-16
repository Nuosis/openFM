// FileMaker Development Best Practices skill, served over MCP as resources, prompts, initialize instructions and the
// get_filemaker_best_practices tool. Grounded in the Claris FileMaker Development Conventions, the Claris performance
// and architecture white papers, and widely adopted FileMaker community standards (Anchor-Buoy, modular scripting).
// Zero runtime dependencies: src/agent/router.ts and src/agent/tools.ts wire these primitives into JSON-RPC.

export interface McpResourceDef {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
}

export interface McpPromptArgumentDef {
  name: string;
  description: string;
  required: boolean;
}

export interface McpPromptDef {
  name: string;
  title: string;
  description: string;
  arguments: McpPromptArgumentDef[];
}

export interface BestPracticesTopicResult {
  topic: string;
  uri: string;
  title: string;
  markdown: string;
  topics: readonly string[];
}

export interface BestPracticesPromptResult {
  description: string;
  messages: Array<{ role: 'user'; content: { type: 'text'; text: string } }>;
}

/** Thrown by getBestPracticesTopic for a topic outside BEST_PRACTICES_TOPICS (callers map it to a 400 invalid-request). */
export class UnknownBestPracticesTopicError extends Error {
  readonly status = 400;
  readonly code = 'invalid-request';
  constructor(topic: string) {
    super(`Unknown best-practices topic "${topic}". Use one of: ${['all', ...TOPIC_ORDER].join(', ')}`);
    this.name = 'UnknownBestPracticesTopicError';
  }
}

export const BEST_PRACTICES_URI = 'openfm://skills/filemaker-best-practices';
export const BEST_PRACTICES_TOOL_NAME = 'get_filemaker_best_practices';
const MIME = 'text/markdown';

const TOPIC_ORDER = ['anchor-buoy', 'scripting', 'schema', 'layouts', 'security', 'change-control'] as const;
type Topic = (typeof TOPIC_ORDER)[number];

const SECTIONS: Record<Topic, { title: string; summary: string; markdown: string }> = {
  'anchor-buoy': {
    title: 'Database & Relationship Graph Design (Anchor-Buoy)',
    summary: 'Anchor-Buoy table occurrence groups, TO naming, layout context and avoiding spiderweb graphs.',
    markdown: `## 1. Database & Relationship Graph Design (Anchor-Buoy)

**Rule:** every layout's context is an *anchor* table occurrence (TO); every other TO in its group is a *buoy* reached only through that anchor. The graph reads strictly left to right.

### Structure
- **Build one table occurrence group (TOG) per anchor.** The anchor is the leftmost TO of its group and is a TO of a base table. Buoys hang off it to the right; nothing points back left.
- **Never cross-connect anchor groups.** A relationship between two TOGs turns the graph into a spiderweb: context becomes ambiguous, relationship evaluation fans out, and changes ripple unpredictably.
- **No cycles.** FileMaker forbids cyclic relationship paths; do not work around that with duplicate TOs that recreate the cycle. If two contexts need the same related data, give each its own buoy.
- **Cross-entity work goes through dedicated utility TOGs**, not through buoys of a UI anchor: selector/connector TOGs (a global-field selector joined to the target), or a dedicated API/utility TOG used only by scripts. Keep them visually separate in the graph.
- **Layout context is always an anchor TO.** Never base a layout on a buoy. Scripts that need another context switch to that entity's anchor layout (see *Layouts*: blank utility layouts).

### Naming
- Anchor: the entity code or base table name in caps, e.g. \`INV\` (Invoices), \`CUS\` (Customers).
- First-hop buoy: \`ANCHOR__Child\` → \`INV__Customer\`, \`INV__LineItem\`.
- Deeper buoys: \`ANCHOR_Child__Grandchild\` (path segments joined with \`_\`, last hop after \`__\`) → \`INV_LineItem__Product\`.
- The name alone must tell a developer the context, the path and the target table. Never leave default names such as \`Invoices 2\`.

### Relationships
- Join on keys (\`id\` → \`id_*\`/\`_fk_*\`), not on business data such as names or emails.
- The match field on the side being *resolved* must be stored and indexed. Unstored calculations or globals are allowed only on the *originating* side (selector pattern).
- Use multi-predicate and range joins sparingly; prefer one stored key plus a portal filter for UI-only narrowing on small sets.
- Enable *Allow creation of records* and *Delete related records* only where the business rule demands it, and document it in the relationship's TO note.
- Sorted relationships cost on every evaluation. Sort in the portal unless several consumers need the same order.

### Graph hygiene
- Annotate each TOG with a graph note (purpose, owner). Colour-code by anchor/utility role.
- Delete orphan TOs: a TO no layout, script, calculation or value list references only adds evaluation and confusion.
- Keep each TOG shallow (≈3 hops). Deep chains signal a missing utility TOG or a script that should use \`ExecuteSQL\`/a server-side query.
`,
  },
  scripting: {
    title: 'Modular Script Architecture',
    summary: 'Script size limits, single responsibility, JSON parameters/results, controller/API/PSOS layering, error capture, transactions and context hygiene.',
    markdown: `## 2. Modular Script Architecture

### Size & responsibility
- **Hard ceiling: < 500 lines per script. Target: < 100–150 lines.** A script that exceeds the target is doing more than one thing; extract subscripts.
- **Single responsibility.** One script = one verb on one entity (\`Invoice.Create\`, \`Invoice.Post\`). Name scripts by \`Entity.Action\` and group them in folders: \`Triggers\`, \`Controllers\`, \`API\`, \`Server (PSOS)\`, \`Utilities\`.

### Layering
| Layer | Called by | Does | Never does |
|---|---|---|---|
| **Trigger / button** | layout object or layout event | collects UI state, calls one controller | business logic |
| **Controller** | trigger/button | validates UI preconditions, calls API, shows dialogs, navigates | write records directly in another context |
| **API** | controllers, other APIs, PSOS | business logic in its own context, returns JSON result | dialogs, UI navigation, \`Halt Script\` |
| **PSOS worker** | API via \`Perform Script on Server\` | batch/heavy work next to the data | assume client globals, windows or UI |

Layouts call thin controllers only. Every API script must run headless (server, Data API, OData, PSOS) without change.

### JSON parameters & results
- **Parameter in:** one JSON object built with \`JSONSetElement\`; read with \`JSONGetElement ( Get ( ScriptParameter ) ; "key" )\`.
- **Validate upfront**, before touching data: required keys present, types correct (\`JSONGetElementType\`), IDs non-empty. Fail fast with a typed error.
- **Result out:** always \`Exit Script [ Text Result: … ]\` with the envelope \`{ "ok": true|false, "error": "<message>", "code": <number>, "data": { … } }\`. Callers read \`Get ( ScriptResult )\` and branch on \`ok\` — never on \`Get ( LastError )\` of the subscript.
- Never pass pipe/return-delimited lists, positional parameters or \`Evaluate\`-able strings.

### Error handling
- \`Set Error Capture [ On ]\` at the top of every script that can fail; check \`Get ( LastError )\` (and \`Get ( LastErrorDetail )\`) **immediately** after each step that can fail — the value is overwritten by the next step.
- Use a single-pass loop (\`Loop\` … \`Exit Loop If\` … \`End Loop\`) or an early \`Exit Script\` to bail out cleanly; never leave a script halfway with records open.
- Map FileMaker error numbers to the envelope \`code\` so callers can react (e.g. 301 record locked → retry; 401 no records → empty \`data\`).

### Atomic writes
- Wrap multi-record changes in \`Open Transaction\` … \`Commit Transaction\`; on any error call \`Revert Transaction\` and return \`ok:false\`. All records commit or none do.
- Do not show dialogs, switch files or call \`Perform Script on Server\` inside an open transaction.
- On versions without transaction steps, use the classic pattern: create/edit children through a relationship from one parent record and commit once; \`Revert Record\` on failure.

### Context preservation
- An API script that changes context must restore it: open a **card or off-screen utility window** (\`New Window\` → work → \`Close Window\`), or save and restore layout, found set and record.
- \`Freeze Window\` before context switches; avoid \`Refresh Window [ Flush cached join results ]\` unless required.
- Do not rely on the user's found set or sort order inside an API — find what you need.

### Variables
- \`$local\` variables by default; they die with the script.
- \`$$GLOBAL\` variables only for documented session state (current user, preferences). Prefix and register them in one \`Startup\` script; clear them on close. Never use globals to pass parameters between scripts.
- \`Let\` variables (\`~name\`) for calculation scope only.

### No hardcoding
- No literal layout, field, TO, script or value-list names in calculations; resolve by reference (\`GetFieldName ( Table::Field )\`, \`Go to Layout\` by name-from-calculation only via a single lookup script/custom function).
- No magic IDs (record IDs, privilege-set IDs, layout numbers). Store configuration in a settings table or a JSON config record.
`,
  },
  schema: {
    title: 'Schema, Fields & Calculation Performance',
    summary: 'UUID keys, foreign key naming, audit fields, narrow tables, indexing discipline and unstored calculation / ExecuteSQL pitfalls.',
    markdown: `## 3. Schema, Fields & Calculation Performance

### Keys
- **Primary key:** \`id\` — text auto-enter \`Get ( UUID )\` (or number \`Get ( UUIDNumber )\` when numeric keys are required), *Prohibit modification of value during data entry*, validation *Unique* + *Not empty*. Never reuse or edit a primary key; never use a serial number as a public identifier.
- **Foreign keys:** \`id_<Entity>\` or \`_fk_<Entity>\` (pick one convention per file), same type as the referenced key, indexed.
- **Business identifiers** (invoice number, SKU) are separate data fields, never relationship keys.

### Audit fields (every table)
- \`CreationTimestamp\` (auto-enter creation timestamp), \`CreatedBy\` (auto-enter creation account name), \`ModificationTimestamp\`, \`ModifiedBy\` — all with *Prohibit modification*. Integrations sync on these; never overwrite them from scripts.

### Table shape
- **Narrow base tables.** Split wide monoliths (hundreds of fields) into related tables by lifecycle and access pattern. FileMaker downloads the whole record (except containers and unstored calcs) to the client when one field is displayed, so width costs every read.
- Separate rarely-used large text/container data into a 1:1 child table.
- Use \`g\`-prefixed global fields only for UI selectors and session state; never for data.
- Prefix utility fields (\`z_\`/\`zz_\`) and group them at the end of the field list.

### Indexing discipline
- Leave *Automatically create indexes as needed* on for fields used in finds, sorts and relationships; set **Indexing: None** (and turn off auto) for large text fields that are never searched.
- Use *Minimal* for keys only matched exactly; *All* only where word-level finds are needed.
- Unstored calculations **must not** drive relationship match fields (resolved side), sorts on large sets, finds, portal filters or conditional formatting in list views — each forces per-record evaluation on the client. Store the value (auto-enter calc or scripted update) instead.
- Summary fields and aggregate calcs (\`Sum ( Related::Field )\`) on lists evaluate per row; precompute totals on commit when lists grow.

### Calculations
- Use \`Let\` to evaluate once and name intermediate values; prefer \`Case\` over nested \`If\`.
- Use custom functions for reusable logic; keep them pure and documented. Avoid recursive custom functions on large data.
- **\`ExecuteSQL\`:** never evaluate it on a layout or in a calc while the user has open (uncommitted) records in the queried table — FileMaker then fetches all records of that table to the client. Run it in scripts after commit, or server-side.
- Avoid \`Evaluate\`, \`GetField\` with built strings and \`Get ( FoundCount )\` in stored calcs.
`,
  },
  layouts: {
    title: 'Web-Native Front-End First & FileMaker Layout Discipline',
    summary: 'Bespoke web-native user UI (mobile-ready, passkey auth) over served .fmp12 files; openFM client as legacy/developer observability; FileMaker themes, named styles and blank utility layouts.',
    markdown: `## 4. Web-Native Front-End First & FileMaker Layout Discipline

### Default UI Architecture (Web-Native First)
- **User-facing screens are bespoke web-native frontends** built against the served \`.fmp12\` file (hosted or local via \`openfm serve\`) using openFM's OData v4, Client API, or MCP backend — **not** FileMaker layouts.
- Apply modern web engineering standards to every user-facing frontend:
  - **Responsive & mobile-ready** layouts (fluid grids, touch-friendly targets, clean mobile navigation) with a deliberate, cohesive design system.
  - **Passkey (WebAuthn) user authentication** for human sign-in, backed by server-side sessions and least-privilege \`.fmp12\` service/account boundaries (never exposing API keys or raw FileMaker credentials to browser JavaScript).
  - **Print/PDF views** built with clean semantic HTML and \`@media print\` CSS stylesheets for invoices, statements, and reports.
- **The openFM \`/app/\` client is a legacy compatibility surface** for clients who explicitly require FileMaker layouts. Unless the user specifies otherwise, treat FileMaker layouts inside the \`.fmp12\` file as **developer utility screens, schema/data observability views, and blank script/API context layouts** — not the primary end-user UI.

### Themes & styles (for developer/legacy FileMaker layouts)
- One custom theme per solution (or per platform: desktop / mobile / WebDirect). All objects use **named styles** from that theme.
- **No local CSS overrides.** A red-triangle (modified) style is a defect: save it as a named style or revert it. Local overrides bloat layout CSS and slow rendering, especially in WebDirect.
- Keep the theme small: delete unused styles; avoid gradients, image fills and shadows on list rows.

### Layout roles
- **Utility / API / PSOS layouts** — blank: zero objects, zero triggers, no conditional formatting, on the anchor TO. Scripts and backend integrations switch to these for finds and edits: fast context switches, no trigger side effects, no record data rendered. Name them \`@API_<Anchor>\` (or similar) and hide them from the layout menu.
- **Developer observability / legacy UI layouts** — lightweight form or list layouts on the entity's anchor TO for inspecting data, testing scripts, or supporting legacy FileMaker client users when explicitly requested.
- Never use a UI layout as a script's working context.

### Lists & portals
- List and portal rows show only the fields needed; no unstored calcs, summaries or related-of-related fields per row.
- Use portal filtering only on small related sets; filter large sets with a relationship or a find.
- Show initial row count to fit the screen; let the portal scroll instead of loading hundreds of rows.
- Prefer *Form*/*List* view paging over giant portals for large related sets.

### Hide-when & conditional formatting
- Keep \`Hide object when\` and conditional-format formulas short and based on stored fields or \`$$\`/\`$\` state; they evaluate on every render.
- Prefer one hide condition on a grouped object over the same condition on each member. Use slide controls/popovers to defer heavy content.

### Script triggers
- **Layout-level** triggers (\`OnLayoutEnter\`, \`OnRecordLoad\`, \`OnRecordCommit\`) for layout-wide behaviour; **object-level** triggers (\`OnObjectModify\`, \`OnObjectExit\`) only for that object's behaviour.
- Triggers call controllers with a JSON parameter (see *Scripting*); never inline business logic.
- Scripts that navigate or edit for automation disable triggers via a documented \`$$\` flag checked by every trigger controller, or use trigger-free utility layouts (preferred).
- Avoid \`OnRecordLoad\` on list layouts: it fires per active-record change and blocks scrolling.
`,
  },
  security: {
    title: 'Security & Integration Hygiene',
    summary: 'Least privilege, granular privilege sets, [Guest]/[Full Access] rules, extended privileges, integration-owned fields and credentials.',
    markdown: `## 5. Security & Integration Hygiene

### Accounts & privilege sets
- **Principle of least privilege.** Every account gets the narrowest privilege set that covers its job.
- **Granular privilege sets** per role, with per-table record access (view/edit/create/delete, record-level calcs where needed), per-field access, and explicit layout/value list/script access. Avoid *All modifiable* for staff roles.
- **\`[Guest]\` stays disabled.** **\`[Full Access]\`** is for developers and break-glass admin only — never for daily staff or integrations. Keep at least two Full Access accounts with strong unique credentials, kept in a team credential vault.
- Prefer external authentication (Claris ID / OAuth / AD groups) mapped to privilege sets; one account per person, never shared.
- Turn on *Encryption at Rest* for files holding personal or financial data; enforce minimum length and rotation rules for internal account credentials.

### Extended privileges
- Grant only the access channels a role needs: \`fmapp\` (FileMaker Pro/Go), \`fmwebdirect\` (WebDirect), \`fmrest\` (Data API), \`fmodata\` (OData), \`fmxml\` (XML). Integration accounts get only their API keyword; staff accounts never get \`fmrest\`/\`fmodata\` unless they use them.
- Review extended privileges after every release; disable unused keywords.

### Scripts & privilege elevation
- *Run script with full access privileges* is a scalpel: allowed only on small, audited API scripts that validate their caller (\`Get ( AccountPrivilegeSetName )\`) and inputs. Never on scripts that accept arbitrary field names, layouts or \`Evaluate\` text.
- Security is enforced in privilege sets, not by hiding buttons. Assume every record and field the privilege set allows is reachable via Data API/OData.

### Integration hygiene
- Fields owned by a sidecar or integration (sync timestamps, external IDs, status mirrors) are **read-only for staff privilege sets** and are never written by UI scripts. Only the integration account (and its API scripts) writes them.
- Integrations use a dedicated account per system, with its own privilege set, so audit fields (\`ModifiedBy\`) identify the writer.
- **Never hardcode credentials** (passwords, API keys, tokens) in scripts, calculations, custom functions, layout objects or value lists. Store them in a restricted secrets table accessible only to the integration privilege set, or in server-side configuration, and never log them.
`,
  },
  'change-control': {
    title: 'openFM MCP Change-Control Workflow',
    summary: 'Mandatory analyze → verify → preview → atomic apply with transactionId/expectedGeneration → post-commit verify.',
    markdown: `## 6. openFM MCP Change-Control Workflow

Every design change made through openFM MCP follows this sequence. Do not skip steps; do not apply operations one tool call at a time when they belong together.

1. **Analyze.** Run \`analyze_solution\` where the server advertises it; otherwise build the picture from \`inspect_schema\`, \`list_layouts\`, \`list_scripts\`, \`inspect_script\` and \`inspect_calculation\`. Identify every object the change touches and check it against these standards.
2. **Verify the baseline.** Run \`verify_design_state\` and record the existing issues and the current \`generation\`. Pre-existing breakage is reported, not silently mixed into the change.
3. **Dry-run.** Call \`preview_design_transaction\` with the full \`operations\` array and \`expectedGeneration\` = the recorded generation. Fix every newly introduced broken reference before going further. Repeat until the preview is clean.
4. **Apply atomically.** Call \`apply_design_transaction\` once with the same \`operations\`, an idempotent \`transactionId\` (stable for retries of this exact change; a retry with the same id must not apply twice) and \`expectedGeneration\`. Use \`$handle\` references so new objects can be referenced inside the same transaction. A \`stale-generation\` error means someone else changed the file: go back to step 2 — never retry with a bumped generation blindly.
5. **Verify after commit.** Run \`verify_design_state\` again. The issue list must equal the baseline minus anything the change fixed; any new issue is a failed change — repair it in a new transaction (steps 2–5).
6. **Report.** State the transactionId, old → new generation, the operations applied, and the before/after verification result.

Rules:
- One logical change per transaction; batch all operations it needs (table + fields + TOs + relationships + layout + scripts).
- Never test design changes against production first; use a copy, then repeat the verified transaction on production.
- Remote FileMaker Server writes run compensating rollback on mid-flight failure; read the returned \`rollback\` block and report it.
`,
  },
};

const OVERVIEW = `# FileMaker Development Best Practices

Engineer-grade standards for building and changing FileMaker solutions, grounded in the Claris FileMaker Development Conventions, the Claris performance and architecture white papers, and established FileMaker community practice. Apply them when designing, reviewing or changing any FileMaker file through openFM.

Topics: ${TOPIC_ORDER.map((t) => `\`${t}\``).join(', ')}. Each is available as \`${BEST_PRACTICES_URI}/<topic>\` or through \`${BEST_PRACTICES_TOOL_NAME}\` with \`{ "topic": "<topic>" }\`.

### Non-negotiables
- Anchor-Buoy graph: one TOG per anchor, layouts on anchors only, no cross-connected groups.
- Scripts < 500 lines (target < 150), single responsibility, JSON parameter in and \`{ ok, error, code, data }\` JSON result out.
- \`Set Error Capture [ On ]\` + \`Get ( LastError )\` after every fallible step; transactions for multi-record writes.
- UUID primary keys, \`id_*\`/\`_fk_*\` foreign keys, four audit fields on every table.
- No unstored calculations in relationship keys, sorts, finds or portal filters; no \`ExecuteSQL\` against tables with open records.
- One theme, named styles, no local CSS overrides; blank utility layouts for scripts.
- Web-native frontend first: build bespoke, mobile-ready, passkey-authenticated web UIs over served \`.fmp12\` files; reserve the openFM \`/app/\` client for legacy needs and developer observability/utility screens unless specified otherwise.
- Least privilege: \`[Guest]\` off, \`[Full Access]\` never for staff, extended privileges per channel, no hardcoded credentials.
- Design changes: verify → preview → atomic apply (\`transactionId\` + \`expectedGeneration\`) → verify.
`;

const ALL_MARKDOWN = [OVERVIEW, ...TOPIC_ORDER.map((t) => SECTIONS[t].markdown)].join('\n');

export const BEST_PRACTICES_TOPICS: readonly string[] = Object.freeze([...TOPIC_ORDER]);

export const BEST_PRACTICES_INITIALIZE_INSTRUCTIONS = [
  'FileMaker Development Best Practices apply to every design or review task on this server.',
  `Read resource ${BEST_PRACTICES_URI} (or ${BEST_PRACTICES_URI}/<topic>: ${TOPIC_ORDER.join(', ')}) or call ${BEST_PRACTICES_TOOL_NAME} before designing or changing a solution.`,
  'Design changes follow verify_design_state -> preview_design_transaction -> apply_design_transaction (transactionId + expectedGeneration) -> verify_design_state.',
].join('\n');

export const BEST_PRACTICES_RESOURCES: readonly McpResourceDef[] = Object.freeze([
  {
    uri: BEST_PRACTICES_URI,
    name: 'filemaker-best-practices',
    title: 'FileMaker Development Best Practices',
    description: 'The complete FileMaker development standards: Anchor-Buoy, scripting, schema, layouts, security and openFM change control.',
    mimeType: MIME,
  },
  ...TOPIC_ORDER.map((t) => ({
    uri: `${BEST_PRACTICES_URI}/${t}`,
    name: `filemaker-best-practices-${t}`,
    title: SECTIONS[t].title,
    description: SECTIONS[t].summary,
    mimeType: MIME,
  })),
]);

const resolveTopic = (topic?: string): Topic | 'all' => {
  const t = (topic ?? '').trim().toLowerCase();
  if (t === '' || t === 'all' || t === 'overview') return 'all';
  if ((TOPIC_ORDER as readonly string[]).includes(t)) return t as Topic;
  throw new UnknownBestPracticesTopicError(topic ?? '');
};

/** The combined skill (topic omitted, "all" or "overview") or one topic. Throws UnknownBestPracticesTopicError otherwise. */
export function getBestPracticesTopic(topic?: string): BestPracticesTopicResult {
  const t = resolveTopic(topic);
  if (t === 'all') return { topic: 'all', uri: BEST_PRACTICES_URI, title: 'FileMaker Development Best Practices', markdown: ALL_MARKDOWN, topics: BEST_PRACTICES_TOPICS };
  return { topic: t, uri: `${BEST_PRACTICES_URI}/${t}`, title: SECTIONS[t].title, markdown: SECTIONS[t].markdown, topics: BEST_PRACTICES_TOPICS };
}

/** resources/read content for a best-practices URI, or undefined when the URI is not one of BEST_PRACTICES_RESOURCES. */
export function readBestPracticesResource(uri: string): { uri: string; mimeType: string; text: string } | undefined {
  if (uri === BEST_PRACTICES_URI) return { uri, mimeType: MIME, text: ALL_MARKDOWN };
  const prefix = `${BEST_PRACTICES_URI}/`;
  if (!uri.startsWith(prefix)) return undefined;
  const t = uri.slice(prefix.length);
  if (!(TOPIC_ORDER as readonly string[]).includes(t)) return undefined;
  return { uri, mimeType: MIME, text: SECTIONS[t as Topic].markdown };
}

export const BEST_PRACTICES_PROMPTS: readonly McpPromptDef[] = Object.freeze([
  {
    name: 'filemaker_best_practices',
    title: 'FileMaker Development Best Practices',
    description: 'Load the FileMaker development standards (all topics, or one topic) into the conversation.',
    arguments: [{ name: 'topic', description: `Optional topic: ${TOPIC_ORDER.join(', ')} (omit for all).`, required: false }],
  },
  {
    name: 'review_filemaker_solution',
    title: 'Review FileMaker Solution',
    description: 'Review the bound FileMaker solution against the best-practices standards, starting with analyze_solution and verify_design_state.',
    arguments: [{ name: 'focus', description: `Optional topic to focus the review on: ${TOPIC_ORDER.join(', ')}.`, required: false }],
  },
]);

const userText = (text: string) => ({ role: 'user' as const, content: { type: 'text' as const, text } });

/** prompts/get result, or undefined for an unknown prompt name. Throws UnknownBestPracticesTopicError for a bad topic/focus. */
export function getBestPracticesPrompt(name: string, args: Record<string, string> = {}): BestPracticesPromptResult | undefined {
  if (name === 'filemaker_best_practices') {
    const r = getBestPracticesTopic(args.topic);
    return {
      description: r.topic === 'all' ? 'FileMaker Development Best Practices (all topics)' : `FileMaker Development Best Practices: ${r.title}`,
      messages: [userText(`Apply these FileMaker development standards to all design and review work in this session.\n\n${r.markdown}`)],
    };
  }
  if (name === 'review_filemaker_solution') {
    const r = getBestPracticesTopic(args.focus);
    const scope = r.topic === 'all' ? 'all six topics' : `the \`${r.topic}\` topic`;
    const text = [
      `Review the bound FileMaker solution against the FileMaker Development Best Practices below, covering ${scope}.`,
      '',
      'Steps:',
      '1. Run `analyze_solution` to inventory the solution (if it is not advertised, use `inspect_schema`, `list_layouts`, `list_scripts`, `inspect_script` and `inspect_calculation`).',
      '2. Run `verify_design_state` and record existing integrity issues and the current generation.',
      '3. Compare what you found with each applicable standard. For every violation give: the standard, the exact object (table/field/TO/layout/script name and id), the evidence, the impact, and a concrete fix.',
      '4. Rank findings by impact (data integrity and security first, then performance, then maintainability).',
      '5. Do not change the design during the review. For fixes the user approves, follow the change-control workflow: preview_design_transaction, then one apply_design_transaction with transactionId and expectedGeneration, then verify_design_state.',
      '',
      r.markdown,
    ].join('\n');
    return { description: `Review the FileMaker solution against best practices (${r.topic === 'all' ? 'all topics' : r.topic})`, messages: [userText(text)] };
  }
  return undefined;
}

/** Tool definition for get_filemaker_best_practices, shaped like src/agent/tools.ts ToolDef (read capability). */
export const BEST_PRACTICES_TOOL_DEF = Object.freeze({
  name: BEST_PRACTICES_TOOL_NAME,
  description: `Return the FileMaker Development Best Practices skill as Markdown: all topics, or one of ${TOPIC_ORDER.join(', ')}.`,
  inputSchema: { type: 'object', properties: { topic: { type: 'string', enum: ['all', ...TOPIC_ORDER] } }, required: [], additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, capability: 'read' as const },
});
