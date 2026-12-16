// openFM Agentic Development Process skill, served over MCP as resources, prompts, initialize instructions,
// and the get_development_process tool. Distills flow-driven development, Kai planning/diagnosis (on Clarity
// Hosted), sandbox Eval Contracts, independent functional assessment, and role separation into a concise,
// workspace-aware workflow that works alongside openfm://skills/filemaker-best-practices.
import type { BestPracticesPromptResult, McpPromptDef, McpResourceDef } from './best-practices.ts';

export const DEVELOPMENT_PROCESS_URI = 'openfm://skills/development-process';
export const DEVELOPMENT_PROCESS_TOOL_NAME = 'get_development_process';
const MIME = 'text/markdown';

const TOPIC_ORDER = [
  'flow-driven-dev',
  'kai-planning-diagnosis',
  'evals-verification',
  'functional-assessment',
  'delegation-roles',
] as const;

type ProcessTopic = (typeof TOPIC_ORDER)[number];

export interface DevelopmentProcessTopicResult {
  topic: string;
  uri: string;
  title: string;
  markdown: string;
  topics: readonly string[];
}

export class UnknownDevelopmentProcessTopicError extends Error {
  readonly status = 400;
  readonly code = 'invalid-request';
  constructor(topic: string) {
    super(`Unknown development-process topic "${topic}". Use one of: ${['all', ...TOPIC_ORDER].join(', ')}`);
    this.name = 'UnknownDevelopmentProcessTopicError';
  }
}

const SECTIONS: Record<ProcessTopic, { title: string; summary: string; markdown: string }> = {
  'flow-driven-dev': {
    title: 'Flow-Driven Development & Acceptance Criteria',
    summary: 'Write the user or business flow spec before changing .fmp12 or UI code; keep specs fixed while implementation changes.',
    markdown: `## 1. Flow-Driven Development & Acceptance Criteria

**Rule:** The spec is the user flow or business process flow, written *before* changing schema, scripts, layouts, or UI code — and kept fixed while the implementation changes.

### Workflow
1. **Load context first:** Call \`workspace_get_context\` (or read \`openfm://workspace/context\`). If \`.openfm\` is uninitialized or missing key preferences, run a brief onboarding pass (\`onboard_workspace\`) to capture the user's preferences and project context.
2. **Write the flow spec before building:** State starting state, actor/role (credential reference, never raw secrets), user or API actions, expected visible result, authoritative \`.fmp12\` readback (table/record/field or OData response), and negative/held-out cases.
3. **Reproduce before repairing bugs:** Capture the failing observation or eval on the unchanged solution first, and keep it as the acceptance case.
4. **Never weaken the spec to pass:** A failing criterion changes the implementation, not the acceptance criteria (unless the user explicitly changes the intended flow).
5. **Change control on \`.fmp12\`:** Every design mutation follows \`verify_design_state\` -> \`preview_design_transaction\` -> \`apply_design_transaction\` (\`transactionId\` + \`expectedGeneration\`) -> \`verify_design_state\` (0 bad blocks).
`,
  },
  'kai-planning-diagnosis': {
    title: 'Planning & Diagnosing with Kai (Clarity Hosted)',
    summary: 'Use Kai mechanical discovery, documented flows, freshness checks, and runtime observations before planning or debugging.',
    markdown: `## 2. Planning & Diagnosing with Kai (Clarity Hosted)

When connected to a Clarity Hosted server that advertises \`kai_*\` tools, **always consult Kai before planning a change or diagnosing a failure**:

### Before planning a feature or change
1. Run \`kai_discover_flows\` on the target hosted file to inspect User Paths, Code Flows, Data Flows, Mermaid diagrams, and static gaps.
2. Run \`kai_list_documented_flows\` and check \`freshness\` (\`fresh\` vs \`stale\`): stale flows indicate the \`.fmp12\` file changed since the explanation was written.
3. Reuse existing scripts, anchor TOGs, and patterns revealed by Kai rather than duplicating logic.

### Before diagnosing a bug or regression
1. Run \`kai_list_observations\` (filtered by \`flowId\` when known) to inspect recent runtime and eval evidence.
2. Cross-check mechanical flow steps and static gaps from \`kai_discover_flows\` with \`verify_design_state\` and \`analyze_solution\`.
3. Never guess a root cause without observed evidence (eval output, snapshot readback, calculation evaluation, or runtime observation).

### After applying changes
- Update affected documented flows via \`kai_save_documented_flow\` (stamping them to the new revision SHA-256).
- Record meaningful verification or runtime findings via \`kai_record_observation\`.

### Local mode (without Clarity Hosted Kai)
When \`kai_*\` tools are not advertised, gather equivalent baseline evidence using \`analyze_solution\`, \`verify_design_state\`, \`inspect_schema\`, \`list_scripts\`, and \`.openfm/context.md\`.
`,
  },
  'evals-verification': {
    title: 'Backend Verification with Sandbox Evals',
    summary: 'FileMaker has no native unit-testing framework; prove .fmp12 backend behavior with isolated sandbox Flow Eval Contracts.',
    markdown: `## 3. Backend Verification with Sandbox Evals

FileMaker \`.fmp12\` solutions do not have a built-in unit testing framework — and self-written mocks prove the mock, not the solution.

### Proof rule for backend \`.fmp12\` behavior
- **On Clarity Hosted (\`kai_save_eval\` / \`kai_run_eval\`):**
  1. Define Flow Eval Contracts (\`kai_save_eval\`) directly from the flow spec — covering happy paths, negative/boundary cases, and data-integrity invariants (\`record_write\`, \`design_write\`, \`odata_query\`, \`flow_check\`).
  2. Run them via \`kai_run_eval\`, which clones the hosted \`.fmp12\` file into an isolated sandbox (never mutating live data), executes against the real native openFM engine, evaluates assertions, and logs an immutable observation.
  3. Require all relevant eval contracts + \`verify_design_state\` (0 bad blocks) to pass before claiming backend completion.
- **In Local Mode:**
  1. Always run \`verify_design_state\` before and after design writes.
  2. Exercise real record/OData/script paths against a disposable copy of the \`.fmp12\` file (in \`$TMPDIR\`, never mutating production data) and verify authoritative readback.
- **Never commit throwaway test scaffolding** into a user's application repository as a substitute for real evals.
`,
  },
  'functional-assessment': {
    title: 'Independent Functional Assessment (UI & End-to-End)',
    summary: 'Prove UI-reachable behavior by driving the running app independently and verifying authoritative .fmp12 readback.',
    markdown: `## 4. Independent Functional Assessment

A backend eval proves \`.fmp12\` data/logic, not UI rendering or user flow wiring. Conversely, a UI screenshot alone does not prove durable persistence.

### Proof matrix
| Claim | Required Proof |
|---|---|
| **Backend / \`.fmp12\` logic** (schema, calcs, scripts, OData, permissions) | Sandbox Flow Eval Contracts (\`kai_run_eval\`) + \`verify_design_state\` |
| **UI-reachable behavior** (web-native frontend or openFM client) | Independent functional assessment driving the running UI + authoritative \`.fmp12\` readback |
| **Code & design quality** (security, Anchor-Buoy, modularity, regressions) | Independent diff/design review against \`filemaker-best-practices\` |

### Rules for UI assessment
- The assessor should evaluate against the **written flow spec and acceptance criteria** without having written the implementation.
- Check both visible UI behavior (desktop & mobile where applicable) and authoritative readback in the \`.fmp12\` file (via MCP \`query_records\` / OData).
- Include negative cases (invalid input rejected, unauthorized role denied, unrelated records untouched).
- Report only observed evidence — never claim an unexercised criterion passed.
`,
  },
  'delegation-roles': {
    title: 'Role Separation & Workspace-Driven Delegation',
    summary: 'Separate Planning, Implementation, Diagnosis/Review, and Functional Assessment using preferences stored in .openfm.',
    markdown: `## 5. Role Separation & Workspace-Driven Delegation

When the same agent plans, implements, reviews, and certifies its own work, blind spots compound.

### Four distinct roles
1. **Plan:** Inspect \`.openfm\` context + Kai flows (\`kai_discover_flows\`), resolve design decisions, and write the flow spec + eval plan.
2. **Implement:** Build the \`.fmp12\` changes (via MCP change-control) and/or web-native UI against the fixed spec.
3. **Diagnose & Review:** Review the diff/design changes against \`filemaker-best-practices\` and diagnose any failures from observed evidence.
4. **Functional Assess:** Run the sandbox eval suite (\`kai_run_eval\`) and independently verify UI-reachable acceptance criteria against the running app.

### Reading user preferences from \`.openfm\`
- Check \`workflow.roles\` in \`workspace_get_context\` (\`plan\`, \`implement\`, \`diagnose\`, \`review\`, \`assess\`) to honor the user's preferred models, harnesses, or delegation policy.
- If the host harness supports subagents/delegation, hand off Review and Functional Assessment to a separate session/context that did not author the code, and retain end-to-end ownership in the coordinator.
- If running single-agent without subagent support, execute Plan, Implement, Review, and Assess as explicit, separated passes grounded in fresh readbacks and sandbox eval runs.
`,
  },
};

const ALL_MARKDOWN = [
  '# openFM Agentic Development Process',
  '',
  'Apply this development process alongside `openfm://skills/filemaker-best-practices` and the user’s `.openfm` workspace context (`openfm://workspace/context`).',
  '',
  ...TOPIC_ORDER.map((t) => SECTIONS[t].markdown.trim()),
].join('\n\n') + '\n';

export const DEVELOPMENT_PROCESS_TOPICS: readonly string[] = Object.freeze([...TOPIC_ORDER]);

export const DEVELOPMENT_PROCESS_INITIALIZE_INSTRUCTIONS = [
  'Agentic Development Process & Workspace Context:',
  `1. Call workspace_get_context (or read openfm://workspace/context) at session start to load the user's .openfm preferences and project context. If missingFields are reported, offer a brief onboarding pass (prompt: onboard_workspace) and save updates with workspace_update_preferences / workspace_save_context.`,
  `2. Read ${DEVELOPMENT_PROCESS_URI} (or call ${DEVELOPMENT_PROCESS_TOOL_NAME}) for flow-driven development, Kai planning/diagnosis (when kai_* tools are advertised on Clarity Hosted), sandbox Evals verification, independent functional assessment, and role separation.`,
].join('\n');

export const DEVELOPMENT_PROCESS_RESOURCES: readonly McpResourceDef[] = Object.freeze([
  {
    uri: DEVELOPMENT_PROCESS_URI,
    name: 'development-process',
    title: 'openFM Agentic Development Process',
    description: 'Flow-driven development, Kai planning/diagnosis, sandbox Evals verification, independent functional assessment, and role separation.',
    mimeType: MIME,
  },
  ...TOPIC_ORDER.map((t) => ({
    uri: `${DEVELOPMENT_PROCESS_URI}/${t}`,
    name: `development-process-${t}`,
    title: SECTIONS[t].title,
    description: SECTIONS[t].summary,
    mimeType: MIME,
  })),
]);

const resolveTopic = (topic?: string): ProcessTopic | 'all' => {
  const t = (topic ?? '').trim().toLowerCase();
  if (t === '' || t === 'all' || t === 'overview') return 'all';
  if ((TOPIC_ORDER as readonly string[]).includes(t)) return t as ProcessTopic;
  throw new UnknownDevelopmentProcessTopicError(topic ?? '');
};

export function getDevelopmentProcessTopic(topic?: string): DevelopmentProcessTopicResult {
  const t = resolveTopic(topic);
  if (t === 'all') {
    return {
      topic: 'all',
      uri: DEVELOPMENT_PROCESS_URI,
      title: 'openFM Agentic Development Process',
      markdown: ALL_MARKDOWN,
      topics: DEVELOPMENT_PROCESS_TOPICS,
    };
  }
  return {
    topic: t,
    uri: `${DEVELOPMENT_PROCESS_URI}/${t}`,
    title: SECTIONS[t].title,
    markdown: SECTIONS[t].markdown,
    topics: DEVELOPMENT_PROCESS_TOPICS,
  };
}

export function readDevelopmentProcessResource(uri: string): { uri: string; mimeType: string; text: string } | undefined {
  if (uri === DEVELOPMENT_PROCESS_URI) return { uri, mimeType: MIME, text: ALL_MARKDOWN };
  const prefix = `${DEVELOPMENT_PROCESS_URI}/`;
  if (!uri.startsWith(prefix)) return undefined;
  const t = uri.slice(prefix.length);
  if (!(TOPIC_ORDER as readonly string[]).includes(t)) return undefined;
  return { uri, mimeType: MIME, text: SECTIONS[t as ProcessTopic].markdown };
}

export const DEVELOPMENT_PROCESS_PROMPTS: readonly McpPromptDef[] = Object.freeze([
  {
    name: 'onboard_workspace',
    title: 'Onboard .openfm Workspace',
    description: 'Inspect existing .openfm preferences/context, discover solution flows, ask the user only for missing preferences, and persist them.',
    arguments: [
      { name: 'goal', description: 'Optional initial goal or feature the user wants to work on.', required: false },
    ],
  },
  {
    name: 'plan_change',
    title: 'Plan Solution Change (Flow-Driven + Kai)',
    description: 'Load .openfm workspace context, inspect Kai flows (or solution analysis), and write a flow spec and eval plan before implementing.',
    arguments: [
      { name: 'request', description: 'The feature, workflow, or change to plan.', required: true },
    ],
  },
  {
    name: 'diagnose_issue',
    title: 'Diagnose Solution Issue (Kai + Evidence)',
    description: 'Gather Kai flows/observations (when hosted) plus verify_design_state and analyze_solution to isolate root cause before changing code.',
    arguments: [
      { name: 'symptom', description: 'Observed error, wrong behavior, or failing flow.', required: true },
    ],
  },
  {
    name: 'verify_change',
    title: 'Verify Solution Change (Evals + Functional Assessment)',
    description: 'Run verify_design_state and hosted Kai sandbox evals, then prepare an independent review and functional assessment packet.',
    arguments: [
      { name: 'scope', description: 'Summary of what changed and which flows to verify.', required: false },
    ],
  },
]);

const userText = (text: string) => ({ role: 'user' as const, content: { type: 'text' as const, text } });

export function getDevelopmentProcessPrompt(
  name: string,
  args: Record<string, string | undefined> = {},
): BestPracticesPromptResult | undefined {
  if (name === 'onboard_workspace') {
    const goalLine = args.goal?.trim() ? `\nUser's stated goal: ${args.goal.trim()}\n` : '';
    return {
      description: 'Gather missing .openfm preferences and project context',
      messages: [
        userText(
          [
            'Onboard this .openfm workspace so future turns start with full context.',
            goalLine,
            'Steps:',
            '1. Call `workspace_get_context` to inspect current global + project preferences, `context.md`, and `missingFields`.',
            '2. Inspect the bound solution (`inspect_schema`, `list_layouts`, `list_scripts`; and `kai_discover_flows` / `kai_list_documented_flows` if `kai_*` tools are advertised).',
            '3. Ask the user concise, targeted questions ONLY for the unresolved items in `missingFields` (e.g., preferred UI architecture, delegation/model routing preferences, key user flows, external integrations, verification entry URL).',
            '4. Persist answers using `workspace_update_preferences` (never storing raw secrets) and `workspace_save_context`.',
          ].join('\n'),
        ),
      ],
    };
  }
  if (name === 'plan_change') {
    const req = args.request?.trim() || '<describe the requested change>';
    return {
      description: 'Plan a solution change using flow-driven development and Kai',
      messages: [
        userText(
          [
            `Plan the following change before modifying any .fmp12 or UI code: ${req}`,
            '',
            'Steps:',
            '1. Call `workspace_get_context` to load user preferences and `.openfm/context.md`.',
            '2. If `kai_*` tools are advertised, run `kai_discover_flows` and `kai_list_documented_flows` to map existing flows, freshness, and reuse points; otherwise run `analyze_solution` and `verify_design_state`.',
            '3. Consult `get_filemaker_best_practices` for applicable schema/graph/scripting/layout standards.',
            '4. Produce a concise Flow Spec: user/process steps, acceptance criteria with authoritative `.fmp12` readbacks, negative cases, and planned sandbox Flow Eval Contracts.',
            '',
            SECTIONS['flow-driven-dev'].markdown,
            SECTIONS['kai-planning-diagnosis'].markdown,
          ].join('\n'),
        ),
      ],
    };
  }
  if (name === 'diagnose_issue') {
    const symptom = args.symptom?.trim() || '<describe the observed symptom>';
    return {
      description: 'Diagnose a solution issue using Kai observations and design verification',
      messages: [
        userText(
          [
            `Diagnose this observed issue before making any code or design edits: ${symptom}`,
            '',
            'Steps:',
            '1. Call `workspace_get_context` for known project constraints and architecture.',
            '2. If `kai_*` tools are advertised, call `kai_list_observations` and `kai_discover_flows` to inspect recent runtime/eval failures and static gaps.',
            '3. Call `verify_design_state` and inspect the relevant tables, calculations (`inspect_calculation`, `evaluate_stored_calculation`), or scripts (`inspect_script`).',
            '4. Form falsifiable hypotheses and verify root cause from observed evidence before proposing a fix. Keep the failing reproduction as an eval/acceptance case.',
            '',
            SECTIONS['kai-planning-diagnosis'].markdown,
          ].join('\n'),
        ),
      ],
    };
  }
  if (name === 'verify_change') {
    const scope = args.scope?.trim() ? `Scope: ${args.scope.trim()}\n\n` : '';
    return {
      description: 'Verify changes via sandbox evals, verify_design_state, and independent assessment',
      messages: [
        userText(
          [
            `${scope}Verify the completed change before claiming done:`,
            '',
            '1. Run `verify_design_state` and confirm 0 integrity errors.',
            '2. If `kai_*` tools are advertised: create/update Flow Eval Contracts (`kai_save_eval`) covering happy + negative cases, execute them in isolated sandboxes (`kai_run_eval`), and update affected documented flows (`kai_save_documented_flow`).',
            '3. Check `workflow.roles` in `workspace_get_context` and route independent code/design review and UI functional assessment (driving the running UI + authoritative `.fmp12` readback) accordingly.',
            '',
            SECTIONS['evals-verification'].markdown,
            SECTIONS['functional-assessment'].markdown,
            SECTIONS['delegation-roles'].markdown,
          ].join('\n'),
        ),
      ],
    };
  }
  return undefined;
}

export const DEVELOPMENT_PROCESS_TOOL_DEF = Object.freeze({
  name: DEVELOPMENT_PROCESS_TOOL_NAME,
  description: `Return the openFM Agentic Development Process skill as Markdown: all topics, or one of ${TOPIC_ORDER.join(', ')}.`,
  inputSchema: {
    type: 'object',
    properties: { topic: { type: 'string', enum: ['all', ...TOPIC_ORDER] } },
    required: [],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, capability: 'read' as const },
});
