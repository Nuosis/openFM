// GitHub Issues & Pull Requests client for openFM MCP feedback tools (Nuosis/openFM).
import { existsSync, readFileSync } from 'node:fs';

export interface PortalGitHubConfig {
  repo?: string; // default 'Nuosis/openFM'
  apiBaseUrl?: string; // default 'https://api.github.com' (overridable for local evals)
  tokenFile?: string;
}

export interface BugReportInput {
  title: string;
  description: string;
  stepsToReproduce?: string;
  expectedBehavior?: string;
  actualBehavior?: string;
  labels?: string[];
  reporterEmail?: string;
}

export interface PullRequestInput {
  title: string;
  body: string;
  base?: string;
  head?: string;
  branchName?: string;
  commitMessage?: string;
  files?: Array<{ path: string; content: string }>;
  reporterEmail?: string;
}

function resolveGitHubToken(cfg?: PortalGitHubConfig): string | undefined {
  if (cfg?.tokenFile && existsSync(cfg.tokenFile)) {
    const t = readFileSync(cfg.tokenFile, 'utf8').trim();
    if (t) return t;
  }
  const envTok = process.env.OPENFM_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  return envTok?.trim() || undefined;
}

function resolveRepo(cfg?: PortalGitHubConfig): string {
  return (cfg?.repo || process.env.OPENFM_GITHUB_REPO || 'Nuosis/openFM').trim();
}

function resolveApiBase(cfg?: PortalGitHubConfig): string {
  return (cfg?.apiBaseUrl || process.env.OPENFM_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
}

async function ghFetch(apiBase: string, path: string, token: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${apiBase}${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'openFM-MCP/0.1',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
    signal: AbortSignal.timeout(15_000),
  });
  let data: Record<string, unknown> = {};
  try { data = (await res.json()) as Record<string, unknown>; } catch { /* ignore */ }
  return { ok: res.ok, status: res.status, data };
}

export async function submitBugReport(cfg: PortalGitHubConfig | undefined, input: BugReportInput): Promise<Record<string, unknown>> {
  const repo = resolveRepo(cfg);
  const apiBase = resolveApiBase(cfg);
  const token = resolveGitHubToken(cfg);
  const sections = [
    '## Summary',
    input.description.trim(),
    ...(input.stepsToReproduce ? ['', '## Steps to Reproduce', input.stepsToReproduce.trim()] : []),
    ...(input.expectedBehavior ? ['', '## Expected Behavior', input.expectedBehavior.trim()] : []),
    ...(input.actualBehavior ? ['', '## Actual Behavior', input.actualBehavior.trim()] : []),
    '',
    '---',
    `_Submitted via openFM MCP${input.reporterEmail ? ` by ${input.reporterEmail}` : ''}_`,
  ];
  const body = sections.join('\n');
  const labels = Array.from(new Set(['bug', ...(input.labels ?? []).map((l) => l.trim()).filter(Boolean)])).slice(0, 8);

  if (!token) {
    const q = new URLSearchParams({ title: input.title.trim(), body, labels: labels.join(',') });
    return {
      submitted: false,
      reason: 'github-not-configured',
      repo,
      manualUrl: `https://github.com/${repo}/issues/new?${q.toString()}`,
      message: 'GitHub token is not configured on this openFM server; open manualUrl to file this bug directly.',
    };
  }

  const res = await ghFetch(apiBase, `/repos/${repo}/issues`, token, {
    method: 'POST',
    body: JSON.stringify({ title: input.title.trim(), body, labels }),
  });
  if (!res.ok) {
    return {
      submitted: false,
      reason: 'github-api-error',
      status: res.status,
      message: String(res.data.message ?? `GitHub API returned HTTP ${res.status}`),
    };
  }
  return {
    submitted: true,
    repo,
    issueNumber: res.data.number,
    url: res.data.html_url,
    state: res.data.state,
  };
}

export async function submitPullRequest(cfg: PortalGitHubConfig | undefined, input: PullRequestInput): Promise<Record<string, unknown>> {
  const repo = resolveRepo(cfg);
  const apiBase = resolveApiBase(cfg);
  const token = resolveGitHubToken(cfg);
  const base = 'main';
  if (input.base && input.base.trim() !== 'main') {
    return { submitted: false, reason: 'invalid-request', message: 'Pull requests must target base branch "main".' };
  }
  const prBody = `${input.body.trim()}\n\n---\n_Submitted via openFM MCP (PR-only; requires owner review/merge)${input.reporterEmail ? ` by ${input.reporterEmail}` : ''}_`;

  if (!token) {
    return {
      submitted: false,
      reason: 'github-not-configured',
      repo,
      repoUrl: `https://github.com/${repo}/pulls`,
      message: 'GitHub token is not configured on this openFM server; fork the repo and open a PR at repoUrl.',
    };
  }

  let head = input.head?.trim();
  if (head && (head === 'main' || head === 'refs/heads/main')) {
    return { submitted: false, reason: 'invalid-request', message: 'Cannot submit a pull request with head "main".' };
  }
  if (!head) {
    if (!input.files || input.files.length === 0) {
      return {
        submitted: false,
        reason: 'invalid-request',
        message: 'Provide either an existing head branch name (e.g. forkuser:branch) or a non-empty files array to submit via a new contrib/ PR branch.',
      };
    }
    const rawSlug = (input.branchName || `pr-${Date.now()}`).replace(/^contrib\//, '').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 60);
    const slug = `contrib/${rawSlug || `pr-${Date.now()}`}`;
    // 1. Resolve base branch SHA
    const baseRef = await ghFetch(apiBase, `/repos/${repo}/git/ref/heads/${encodeURIComponent(base)}`, token);
    if (!baseRef.ok) {
      return { submitted: false, reason: 'github-api-error', status: baseRef.status, message: String(baseRef.data.message ?? 'Could not resolve base branch') };
    }
    const baseSha = (baseRef.data.object as { sha?: string } | undefined)?.sha;
    if (!baseSha) {
      return { submitted: false, reason: 'github-api-error', message: 'Base branch ref missing commit SHA' };
    }
    // 2. Create branch
    const createdRef = await ghFetch(apiBase, `/repos/${repo}/git/refs`, token, {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${slug}`, sha: baseSha }),
    });
    if (!createdRef.ok) {
      return { submitted: false, reason: 'github-api-error', status: createdRef.status, message: String(createdRef.data.message ?? 'Could not create PR branch') };
    }
    // 3. Commit each supplied file onto the new branch
    const commitMessage = (input.commitMessage || input.title).trim();
    for (const f of input.files) {
      const cleanPath = f.path.replace(/^\/+/, '');
      if (!cleanPath || cleanPath.includes('..')) {
        return { submitted: false, reason: 'invalid-request', message: `Invalid file path: ${f.path}` };
      }
      const existing = await ghFetch(apiBase, `/repos/${repo}/contents/${cleanPath}?ref=${encodeURIComponent(slug)}`, token);
      const existingSha = existing.ok ? (existing.data.sha as string | undefined) : undefined;
      const putRes = await ghFetch(apiBase, `/repos/${repo}/contents/${cleanPath}`, token, {
        method: 'PUT',
        body: JSON.stringify({
          message: commitMessage,
          content: Buffer.from(f.content, 'utf8').toString('base64'),
          branch: slug,
          ...(existingSha ? { sha: existingSha } : {}),
        }),
      });
      if (!putRes.ok) {
        return { submitted: false, reason: 'github-api-error', status: putRes.status, message: String(putRes.data.message ?? `Could not commit ${cleanPath}`) };
      }
    }
    head = slug;
  }

  const prRes = await ghFetch(apiBase, `/repos/${repo}/pulls`, token, {
    method: 'POST',
    body: JSON.stringify({ title: input.title.trim(), body: prBody, head, base }),
  });
  if (!prRes.ok) {
    return {
      submitted: false,
      reason: 'github-api-error',
      status: prRes.status,
      message: String(prRes.data.message ?? `GitHub API returned HTTP ${prRes.status}`),
    };
  }
  return {
    submitted: true,
    repo,
    branch: head,
    prNumber: prRes.data.number,
    url: prRes.data.html_url,
    state: prRes.data.state,
  };
}
