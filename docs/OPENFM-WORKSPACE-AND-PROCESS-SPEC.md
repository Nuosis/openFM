# Flow Spec: `.openfm` Workspace, Development Process Skill & Hosted Extension Seam

## 1. User & Agent Flows

### Flow A: Agent Onboarding & Context Gathering (`.openfm` Workspace)
1. An agent connects to openFM over MCP (`/mcp`) and calls `initialize`.
2. `initialize` returns instructions directing the agent to:
   - Read `openfm://workspace/context` (or call `workspace_get_context`) to inspect existing user/project preferences and project context.
   - Read `openfm://skills/development-process` (or call `get_development_process`) alongside `openfm://skills/filemaker-best-practices`.
3. When `.openfm` is uninitialized or partial, `workspace_get_context` returns `initialized: false` and a `missingFields` checklist (e.g., `workflow.roles`, `ui.mode`, `project.summary`, `project.keyFlows`, `verification.uiEntry`) so the agent knows exactly what to ask the user (or invoke the `onboard_workspace` prompt).
4. The agent saves gathered preferences with `workspace_update_preferences` (`scope: 'project' | 'global'`) and durable project context with `workspace_save_context` (`mode: 'replace' | 'append' | 'upsert-section'`).
5. Raw secrets (passwords, API keys, tokens) are rejected by `workspace_update_preferences` — only credential references and account names are accepted.
6. Local mode stores global defaults in `~/.openfm/preferences.json` (overridable via `OPENFM_HOME`) and project files in `<workspaceDir>/.openfm/{preferences.json,context.md}`. Hosted mode (`portalAuth`) stores user global preferences and per-hosted-file (or active-host) project preferences/context in `PortalStore` behind the exact same MCP contract.

### Flow B: Development Process Skill (`openfm://skills/development-process`)
1. Agents can read the full skill or individual topics via MCP resources (`openfm://skills/development-process[/<topic>]`), tool (`get_development_process`), or prompts (`onboard_workspace`, `plan_change`, `diagnose_issue`, `verify_change`).
2. Five topics capture the proven development discipline:
   - `flow-driven-dev`: Write the user/business flow spec and acceptance criteria before code; keep specs fixed while implementation changes.
   - `kai-planning-diagnosis`: Use Kai (`kai_discover_flows`, `kai_list_documented_flows`, `kai_list_observations`) when hosted Kai tools are advertised for planning and diagnosing; fall back to `analyze_solution` + `verify_design_state` + `.openfm` context in local mode.
   - `evals-verification`: Because `.fmp12` has no unit-testing framework, prove backend behavior using sandbox Flow Eval Contracts (`kai_save_eval` + `kai_run_eval` on Clarity Hosted) and `verify_design_state` (`0 bad blocks`).
   - `functional-assessment`: Prove UI-reachable behavior via independent functional assessment driving the running UI + authoritative `.fmp12` readback.
   - `delegation-roles`: Separate Plan → Implement → Diagnose/Review → Assess roles using user preferences from `.openfm/preferences.json` (or structured separate-pass prompts when single-agent).

### Flow C: CLI Workspace Bootstrap (`openfm init`)
1. Running `node src/server/init-workspace.ts [dir]` (or `openfm init [dir]`) creates `.openfm/preferences.json`, `.openfm/context.md`, and `.openfm/.gitignore` (ignoring `local/` and `*.secret*`) without overwriting existing files unless `--force` is passed.

### Flow D: Optional Hosted Extension Seam (`src/extensions/hosted-plugin.ts`)
1. Public `openFM` contains zero proprietary Kai/Eval implementation code.
2. At server startup, `loadHostedExtension()` checks `OPENFM_HOSTED_EXTENSION` or `<repo>/extensions/kai/index.ts`.
3. When absent (public/self-hosted installs): `openFM` boots cleanly with zero extra portal routes, UI panels, or MCP tools.
4. When present (private `Nuosis/openFM-kai` checked out at gitignored `extensions/kai/`): `openFM` dynamically registers the extension's portal UI hooks, hosted-file HTTP subroutes, MCP tool definitions/handlers, and hosted-file deletion cleanup.

## 2. Acceptance Criteria
- **Workspace CRUD (local & hosted):** `workspace_get_context` returns merged global + project preferences, `contextMarkdown`, and `missingFields`. `workspace_update_preferences` persists to `.openfm/preferences.json` (local) or `PortalStore` (hosted) and rejects raw secrets (`password`, `apiKey`, `ofm_live_...`, `sk-...`). `workspace_save_context` supports `replace`, `append`, and `upsert-section`.
- **MCP Resources & Prompts:** `resources/list` advertises `openfm://skills/development-process`, its 5 topics, `openfm://workspace/context`, and `openfm://workspace/preferences`. `prompts/list` advertises `onboard_workspace`, `plan_change`, `diagnose_issue`, and `verify_change`.
- **Hosted Extension Isolation:** Running `openFM` without `extensions/kai/` boots and passes all public evals with zero `kai_*` tools advertised. Running with `extensions/kai/` present registers all `kai_*` MCP tools, portal routes, and portal UI hooks and passes `extensions/kai/evals/kai-flows-evals.mjs`.
