// .openfm Workspace preferences & project context manager for MCP agents.
// Supports two storage backends behind one uniform MCP contract:
//  1. Local filesystem: ~/.openfm/preferences.json (global) + <projectDir>/.openfm/{preferences.json,context.md}
//  2. Hosted PortalStore: per-user global preferences + per-target (hostedFileId or database) project preferences/context
// Enforces secret-hygiene validation so raw passwords, API keys, or bearer tokens are never saved to .openfm.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { McpResourceDef } from './best-practices.ts';

export const WORKSPACE_CONTEXT_URI = 'openfm://workspace/context';
export const WORKSPACE_PREFERENCES_URI = 'openfm://workspace/preferences';

export interface WorkspaceRolePreference {
  model?: string;
  harness?: string;
  effort?: 'low' | 'medium' | 'high';
  notes?: string;
}

export interface WorkspacePreferences {
  version?: 1;
  workflow?: {
    roles?: {
      plan?: WorkspaceRolePreference;
      implement?: WorkspaceRolePreference;
      diagnose?: WorkspaceRolePreference;
      review?: WorkspaceRolePreference;
      assess?: WorkspaceRolePreference;
    };
    requireKaiBeforePlan?: boolean;
    requireEvalsBeforeDone?: boolean;
    requireIndependentReview?: boolean;
    requireFunctionalAssessment?: boolean;
  };
  ui?: {
    mode?: 'web-native' | 'legacy-client' | 'hybrid';
    auth?: 'passkey' | 'oauth' | 'session' | 'custom';
    theme?: 'dark' | 'light' | 'system';
    stack?: string;
    notes?: string;
  };
  conventions?: {
    anchorBuoyPrefixes?: Record<string, string>;
    auditFields?: string[];
    scriptFolders?: string[];
    notes?: string;
  };
  verification?: {
    uiEntryUrl?: string;
    accountReference?: string;
    evalNotes?: string;
  };
  deployment?: {
    target?: 'local' | 'clarity-hosted' | 'self-hosted';
    notes?: string;
  };
  custom?: Record<string, unknown>;
}

export interface WorkspaceProfileData {
  preferences: WorkspacePreferences;
  contextMarkdown: string;
  updatedAt?: string;
}

export interface WorkspaceContextSnapshot {
  mode: 'local' | 'hosted';
  targetId: string;
  workspaceDir?: string;
  initialized: boolean;
  preferences: WorkspacePreferences;
  globalPreferences: WorkspacePreferences;
  projectPreferences: WorkspacePreferences;
  contextMarkdown: string;
  missingFields: Array<{ field: string; reason: string }>;
  kaiAvailable: boolean;
}

export class WorkspaceValidationError extends Error {
  readonly status = 400;
  readonly code = 'invalid-request';
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceValidationError';
  }
}

const SECRET_KEY_RE = /(?:^|[_-])(pass(word|phrase)?|secret|token|api[_-]?key|private[_-]?key|bearer|cookie|session[_-]?key|auth[_-]?header)(?:$|[_-])/i;
const SECRET_VALUE_PATTERNS = [
  /\bofm_live_[A-Za-z0-9_-]{8,}/,
  /\bsk-(?:live|test|proj)?-?[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}/i,
];

export function assertNoSecrets(value: unknown, path = 'preferences'): void {
  if (typeof value === 'string') {
    for (const pat of SECRET_VALUE_PATTERNS) {
      if (pat.test(value)) {
        throw new WorkspaceValidationError(
          `Refusing to save potential raw secret at ${path}. Store only account names or credential references, never raw keys/passwords/tokens.`,
        );
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoSecrets(item, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k) && k !== 'accountReference') {
        throw new WorkspaceValidationError(
          `Refusing secret-like preference key "${path}.${k}". Store credential references under verification.accountReference instead.`,
        );
      }
      assertNoSecrets(v, `${path}.${k}`);
    }
  }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function deepMergePreferences(
  base: WorkspacePreferences,
  override: WorkspacePreferences,
): WorkspacePreferences {
  const merge = (a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...a };
    for (const [k, v] of Object.entries(b)) {
      if (v === undefined) continue;
      if (v === null) {
        delete out[k];
      } else if (isPlainObject(v) && isPlainObject(out[k])) {
        out[k] = merge(out[k] as Record<string, unknown>, v);
      } else {
        out[k] = v;
      }
    }
    return out;
  };
  return merge(base as Record<string, unknown>, override as Record<string, unknown>) as WorkspacePreferences;
}

export function computeMissingFields(
  merged: WorkspacePreferences,
  contextMarkdown: string,
): Array<{ field: string; reason: string }> {
  const missing: Array<{ field: string; reason: string }> = [];
  if (!merged.ui?.mode) {
    missing.push({
      field: 'ui.mode',
      reason: 'Specify whether users interact through a web-native UI, legacy openFM client, or hybrid.',
    });
  }
  if (!merged.workflow?.roles || Object.keys(merged.workflow.roles).length === 0) {
    missing.push({
      field: 'workflow.roles',
      reason: 'Optional preferred models/harnesses for plan, implement, diagnose, review, and assess roles.',
    });
  }
  if (!merged.deployment?.target) {
    missing.push({
      field: 'deployment.target',
      reason: 'Specify whether this solution targets local, clarity-hosted, or self-hosted deployment.',
    });
  }
  if (!merged.verification?.uiEntryUrl && merged.ui?.mode !== 'legacy-client') {
    missing.push({
      field: 'verification.uiEntryUrl',
      reason: 'Running UI URL (or entry note) used for independent functional assessment.',
    });
  }
  const trimmedCtx = contextMarkdown.trim();
  if (trimmedCtx.length < 40) {
    missing.push({
      field: 'context.md',
      reason: 'Add project overview, key user flows, domain glossary, and external integration constraints.',
    });
  }
  return missing;
}

export function upsertMarkdownSection(existing: string, heading: string, body: string): string {
  const cleanHeading = heading.replace(/^#+\s*/, '').trim();
  if (!cleanHeading) throw new WorkspaceValidationError('section heading must be non-empty');
  const sectionBlock = `## ${cleanHeading}\n\n${body.trim()}\n`;
  if (!existing.trim()) {
    return `# Project Context\n\n${sectionBlock}`;
  }
  const lines = existing.split('\n');
  const target = `## ${cleanHeading}`.toLowerCase();
  const startIdx = lines.findIndex((l) => l.trim().toLowerCase() === target);
  if (startIdx < 0) {
    return `${existing.trimEnd()}\n\n${sectionBlock}`;
  }
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  const before = lines.slice(0, startIdx).join('\n').trimEnd();
  const after = lines.slice(endIdx).join('\n').trimStart();
  const parts = [before, sectionBlock.trimEnd(), after].filter((p) => p.length > 0);
  return `${parts.join('\n\n')}\n`;
}

export function defaultOpenfmHomeDir(): string {
  const envHome = process.env.OPENFM_HOME?.trim();
  if (envHome) return resolve(envHome);
  return join(homedir(), '.openfm');
}

function readJsonPrefs(filePath: string): WorkspacePreferences {
  if (!existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    return isPlainObject(raw) ? (raw as WorkspacePreferences) : {};
  } catch {
    return {};
  }
}

function writeAtomic(filePath: string, content: string, mode = 0o644): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, filePath);
}

export function readLocalWorkspaceContext(
  projectDir: string,
  targetId: string,
  kaiAvailable: boolean,
): WorkspaceContextSnapshot {
  const homeDir = defaultOpenfmHomeDir();
  const globalPath = join(homeDir, 'preferences.json');
  const wsDir = join(resolve(projectDir), '.openfm');
  const projPrefsPath = join(wsDir, 'preferences.json');
  const ctxPath = join(wsDir, 'context.md');

  const globalPreferences = readJsonPrefs(globalPath);
  const projectPreferences = readJsonPrefs(projPrefsPath);
  const contextMarkdown = existsSync(ctxPath) ? readFileSync(ctxPath, 'utf8') : '';
  const initialized = existsSync(projPrefsPath) || existsSync(ctxPath);
  const preferences = deepMergePreferences(globalPreferences, projectPreferences);
  return {
    mode: 'local',
    targetId,
    workspaceDir: wsDir,
    initialized,
    preferences,
    globalPreferences,
    projectPreferences,
    contextMarkdown,
    missingFields: computeMissingFields(preferences, contextMarkdown),
    kaiAvailable,
  };
}

export function updateLocalWorkspacePreferences(
  projectDir: string,
  scope: 'project' | 'global',
  patch: WorkspacePreferences,
  replace = false,
): { scope: 'project' | 'global'; path: string; preferences: WorkspacePreferences } {
  if (!isPlainObject(patch)) throw new WorkspaceValidationError('preferences must be an object');
  assertNoSecrets(patch, 'preferences');
  const targetPath =
    scope === 'global'
      ? join(defaultOpenfmHomeDir(), 'preferences.json')
      : join(resolve(projectDir), '.openfm', 'preferences.json');
  const current = replace ? {} : readJsonPrefs(targetPath);
  const next: WorkspacePreferences = { version: 1, ...deepMergePreferences(current, patch) };
  writeAtomic(targetPath, `${JSON.stringify(next, null, 2)}\n`, scope === 'global' ? 0o600 : 0o644);
  return { scope, path: targetPath, preferences: next };
}

export function saveLocalWorkspaceContext(
  projectDir: string,
  input: { markdown: string; mode?: 'replace' | 'append' | 'upsert-section'; section?: string },
): { path: string; bytes: number; contextMarkdown: string } {
  if (typeof input.markdown !== 'string') throw new WorkspaceValidationError('markdown must be a string');
  if (input.markdown.length > 65_536) throw new WorkspaceValidationError('markdown exceeds 64 KiB limit');
  assertNoSecrets(input.markdown, 'context.md');
  const wsDir = join(resolve(projectDir), '.openfm');
  const ctxPath = join(wsDir, 'context.md');
  const existing = existsSync(ctxPath) ? readFileSync(ctxPath, 'utf8') : '';
  const mode = input.mode ?? 'replace';
  let next: string;
  if (mode === 'append') {
    next = existing.trim() ? `${existing.trimEnd()}\n\n${input.markdown.trim()}\n` : `${input.markdown.trim()}\n`;
  } else if (mode === 'upsert-section') {
    if (!input.section?.trim()) throw new WorkspaceValidationError('section is required when mode is upsert-section');
    next = upsertMarkdownSection(existing, input.section, input.markdown);
  } else {
    next = `${input.markdown.trimEnd()}\n`;
  }
  writeAtomic(ctxPath, next, 0o644);
  return { path: ctxPath, bytes: Buffer.byteLength(next, 'utf8'), contextMarkdown: next };
}

export const STARTER_PREFERENCES: WorkspacePreferences = {
  version: 1,
  workflow: {
    requireKaiBeforePlan: true,
    requireEvalsBeforeDone: true,
    requireIndependentReview: true,
    requireFunctionalAssessment: true,
    roles: {},
  },
  ui: {
    mode: 'web-native',
    theme: 'dark',
  },
  deployment: {
    target: 'local',
  },
};

export const STARTER_CONTEXT_MD = `# Project Context

## Overview
<!-- Briefly describe what this .fmp12 solution does and who uses it. -->

## Key User Flows
<!-- List the core end-to-end workflows and their authoritative tables. -->

## External Integrations & Constraints
<!-- Document APIs, auth conventions, or compliance constraints (never paste raw secrets). -->
`;

export const STARTER_GITIGNORE = `# Local runtime state and sensitive overrides — never commit
local/
*.secret*
*.pem
*.key
`;

export function scaffoldWorkspaceDir(
  projectDir: string,
  options: { force?: boolean } = {},
): { workspaceDir: string; created: string[]; skipped: string[] } {
  const wsDir = join(resolve(projectDir), '.openfm');
  mkdirSync(wsDir, { recursive: true });
  const files: Array<{ name: string; content: string }> = [
    { name: 'preferences.json', content: `${JSON.stringify(STARTER_PREFERENCES, null, 2)}\n` },
    { name: 'context.md', content: STARTER_CONTEXT_MD },
    { name: '.gitignore', content: STARTER_GITIGNORE },
  ];
  const created: string[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    const abs = join(wsDir, f.name);
    if (!existsSync(abs) || options.force) {
      writeAtomic(abs, f.content, 0o644);
      created.push(abs);
    } else {
      skipped.push(abs);
    }
  }
  return { workspaceDir: wsDir, created, skipped };
}

export const WORKSPACE_RESOURCES: readonly McpResourceDef[] = Object.freeze([
  {
    uri: WORKSPACE_CONTEXT_URI,
    name: 'workspace-context',
    title: '.openfm Workspace Context & Preferences',
    description: 'Merged global + project .openfm preferences, project context.md, and missingFields checklist for agent onboarding.',
    mimeType: 'application/json',
  },
  {
    uri: WORKSPACE_PREFERENCES_URI,
    name: 'workspace-preferences',
    title: '.openfm Merged Preferences',
    description: 'Merged global + project .openfm preferences JSON (workflow roles, UI defaults, conventions, verification).',
    mimeType: 'application/json',
  },
]);

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, capability: 'read' as const };
const MUTATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, capability: 'mutate' as const };

export const WORKSPACE_TOOL_DEFS = Object.freeze([
  {
    name: 'workspace_get_context',
    description: 'Read merged global (~/.openfm) + project (.openfm or hosted profile) preferences, context.md, and missingFields checklist so the agent can gather missing context.',
    inputSchema: {
      type: 'object',
      properties: {
        targetId: { type: 'string', maxLength: 128, description: 'Optional hostedFileId or project target id (defaults to active file/workspace).' },
      },
      required: [],
      additionalProperties: false,
    },
    annotations: READ,
  },
  {
    name: 'workspace_update_preferences',
    description: 'Validate and save user/project preferences into .openfm/preferences.json (or ~/.openfm/preferences.json when scope="global"; hosted PortalStore when using a personal API key). Rejects raw secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['project', 'global'], description: 'Target scope (default "project").' },
        targetId: { type: 'string', maxLength: 128, description: 'Optional hostedFileId or project target id for project scope.' },
        preferences: { type: 'object', description: 'Preference patch object (deep-merged unless replace=true; set a key to null to delete it).' },
        replace: { type: 'boolean', description: 'Replace the entire preference document at this scope instead of deep-merging.' },
      },
      required: ['preferences'],
      additionalProperties: false,
    },
    annotations: MUTATE,
  },
  {
    name: 'workspace_save_context',
    description: 'Create or update durable project context in .openfm/context.md (or hosted project profile). Supports replace, append, or upsert-section.',
    inputSchema: {
      type: 'object',
      properties: {
        targetId: { type: 'string', maxLength: 128, description: 'Optional hostedFileId or project target id.' },
        markdown: { type: 'string', maxLength: 65536, description: 'Markdown content to write.' },
        mode: { type: 'string', enum: ['replace', 'append', 'upsert-section'], description: 'Write mode (default "replace").' },
        section: { type: 'string', maxLength: 120, description: 'Section heading (required when mode="upsert-section").' },
      },
      required: ['markdown'],
      additionalProperties: false,
    },
    annotations: MUTATE,
  },
]);

export const WORKSPACE_TOOL_NAMES = new Set(WORKSPACE_TOOL_DEFS.map((t) => t.name));
