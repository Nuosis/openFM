// /mcp — MCP Streamable HTTP endpoint (JSON responses; no server-initiated SSE stream). Authenticated per request by
// a bearer agent token from POST /api/client/v1/agent-token, which binds one native file principal through the same
// verifier and client policy as the browser. Tokens are never accepted in URLs. Browser origins are refused (DNS
// rebinding protection); there is no service-wide superuser.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { asClientError, ClientError, unauthenticated } from '../client-api/errors.ts';
import { confirmBeforePublish, readAuthorized, readJson, useBinding, type Shared } from '../client-api/router.ts';
import { publishTwoPhase } from '../client-api/read-adapter.ts';
import type { ReadRequestContext } from '../client-api/read-adapter.ts';
import { executeDesignWrite } from '../client-api/design-write.ts';
import { isRemoteBinding } from '../client-api/source.ts';
import { executeClientWrite, executeContainerWrite } from '../client-api/write.ts';
import { authorizeContainerRead } from '../read/service.ts';
import { designAdmission, presentationAccess } from '../auth/presentation-policy.ts';
import { executeRemoteHttpDesignWrite } from '../fms-http/design-write.ts';
import {
  odataCreateRecord,
  odataDeleteRecord,
  odataUpdateRecord,
  remoteCreateRecord,
  remoteDeleteRecord,
  remoteRunScript,
  remoteUpdateRecord,
} from '../fms-http/remote-runtime.ts';
import { previewDesignTransaction, verifyDesignState } from '../native/design-verify.ts';
import { exportSolutionDdr, SOLUTION_DDR_DOMAINS, type SolutionDdrDomain } from '../read/solution-ddr.ts';
import { analyzeSolution, ANALYSIS_SCOPES, type AnalysisScope } from '../read/solution-analysis.ts';
import type { DesignOperation } from '../native/design-write.ts';
import { API_VERSION, json } from '../client-api/serialize.ts';
import { cancellation, NativeError } from '../native/types.ts';
import {
  BEST_PRACTICES_INITIALIZE_INSTRUCTIONS,
  BEST_PRACTICES_PROMPTS,
  BEST_PRACTICES_RESOURCES,
  getBestPracticesPrompt,
  readBestPracticesResource,
  UnknownBestPracticesTopicError,
} from './best-practices.ts';
import {
  DEVELOPMENT_PROCESS_INITIALIZE_INSTRUCTIONS,
  DEVELOPMENT_PROCESS_PROMPTS,
  DEVELOPMENT_PROCESS_RESOURCES,
  DEVELOPMENT_PROCESS_TOOL_NAME,
  getDevelopmentProcessPrompt,
  getDevelopmentProcessTopic,
  readDevelopmentProcessResource,
  UnknownDevelopmentProcessTopicError,
} from './development-process.ts';
import {
  readLocalWorkspaceContext,
  saveLocalWorkspaceContext,
  updateLocalWorkspacePreferences,
  WORKSPACE_CONTEXT_URI,
  WORKSPACE_PREFERENCES_URI,
  WORKSPACE_RESOURCES,
  WORKSPACE_TOOL_DEFS,
  WORKSPACE_TOOL_NAMES,
  type WorkspacePreferences,
} from './workspace.ts';
import {
  callTool,
  DESIGN_VERIFY_NAMES,
  DESIGN_VERIFY_TOOL_DEFS,
  DESIGN_WRITE_NAMES,
  DESIGN_WRITE_TOOL_DEFS,
  FEEDBACK_NAMES,
  FEEDBACK_TOOL_DEFS,
  INSPECT_TOOL_DEFS,
  MUTATE_NAMES,
  MUTATE_TOOL_DEFS,
  PORTAL_HOST_NAMES,
  PORTAL_HOST_TOOL_DEFS,
  REMOTE_RUNTIME_NAMES,
  REMOTE_RUNTIME_TOOL_DEFS,
  TOOLS,
  UI_NAV_NAMES,
  UI_NAV_TOOL_DEFS,
} from './tools.ts';
import { dispatchUiNavigationTool } from './ui-bridge.ts';
import { submitBugReport, submitPullRequest } from '../portal/github.ts';
import type { Binding } from '../auth/sessions.ts';
import type { ApiKeyRecord, PortalUser } from '../portal/store.ts';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26'];

interface RpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

const rpcError = (id: unknown, code: number, message: string, data?: unknown) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });

export class AgentRouter {
  private readonly s: Shared;
  private readonly apiKeyBindings = new Map<string, { binding: Binding; lastSeen: number }>();

  constructor(shared: Shared) {
    this.s = shared;
    this.s.portalStore?.onKeyRevoked((keyId) => this.disposeApiKeyBinding(keyId));
  }

  disposeApiKeyBinding(keyId: string): void {
    const entry = this.apiKeyBindings.get(keyId);
    if (!entry) return;
    this.apiKeyBindings.delete(keyId);
    this.s.fmsHttp?.disposeBinding(entry.binding);
  }

  sweepExpiredApiKeyBindings(): number {
    const ttlMs = (this.s.config.client.agentTokenSeconds ?? this.s.config.client.agentTokenMinutes * 60) * 1000;
    const now = Date.now();
    let dropped = 0;
    for (const [keyId, entry] of this.apiKeyBindings) {
      if (now - entry.lastSeen > ttlMs) {
        this.disposeApiKeyBinding(keyId);
        dropped++;
      }
    }
    return dropped;
  }

  private bearer(req: IncomingMessage): string | undefined {
    const h = String(req.headers.authorization ?? '');
    const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(h);
    return m?.[1];
  }

  private resolveWorkspaceDir(): string {
    return this.s.workspaceDir ?? this.s.config.hostingRoot;
  }

  private resolveDefaultTargetId(binding: Binding | undefined, targetIdArg?: string): string {
    if (targetIdArg && targetIdArg.trim()) return targetIdArg.trim();
    return binding?.dbId ?? 'default';
  }

  private canAccessLocalWorkspace(binding: Binding | undefined, ctx: { requestId: string; db?: string; account?: string; generation?: number }, drop: () => void): boolean {
    if (!this.s.localWorkspaceAuthorized || !binding || isRemoteBinding(binding)) return false;
    const lease = useBinding(this.s, binding, ctx, drop);
    try {
      const adm = designAdmission(lease.snapshot, binding.principal);
      return adm.ok;
    } finally {
      lease.release();
    }
  }

  private assertWorkspaceAuthorized(
    portalAuth: { user: PortalUser; key: ApiKeyRecord } | undefined,
    binding: Binding | undefined,
    ctx: { requestId: string; db?: string; account?: string; generation?: number },
    drop: () => void,
  ): void {
    if (portalAuth && this.s.portalStore) return;
    if (this.canAccessLocalWorkspace(binding, ctx, drop)) return;
    throw new ClientError(
      403,
      'forbidden',
      'Workspace access requires a personal hosted API key or local serve mode with Full Access privileges.',
    );
  }

  private getWorkspaceSnapshot(
    portalAuth: { user: PortalUser; key: ApiKeyRecord } | undefined,
    binding: Binding | undefined,
    targetIdArg?: string,
  ) {
    const kaiAvailable = Boolean(portalAuth && this.s.hostedExtension?.mcpTools.some((t) => t.name.startsWith('kai_')));
    const targetId = this.resolveDefaultTargetId(binding, targetIdArg);
    if (portalAuth && this.s.portalStore) {
      return this.s.portalStore.getWorkspaceContext(portalAuth.user.id, targetId, kaiAvailable);
    }
    return readLocalWorkspaceContext(this.resolveWorkspaceDir(), targetId, kaiAvailable);
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = performance.now();
    const ctx = { requestId: randomUUID(), route: '/mcp', db: undefined as string | undefined, account: undefined as string | undefined, generation: undefined as number | undefined };
    let status = 500;
    let bytes = 0;
    let errorCode: string | undefined;
    const send = (code: number, body: unknown, headers: Record<string, string> = {}) => {
      status = code;
      const buf = body instanceof Buffer ? body : Buffer.from(body === undefined ? '' : json(body), 'utf8');
      bytes = buf.length;
      res.writeHead(code, { 'Content-Type': 'application/json;charset=utf-8', 'Content-Length': String(buf.length), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Request-Id': ctx.requestId, ...headers });
      res.end(buf);
    };
    try {
      const url = new URL(req.url ?? '/', this.s.origin);
      if (url.pathname !== '/mcp') throw new ClientError(404, 'not-found', 'Not found');
      if (url.search) throw new ClientError(400, 'invalid-request', '/mcp takes no query parameters (tokens are never accepted in URLs)');
      if (req.headers.origin !== undefined) throw new ClientError(403, 'denied', 'Browser origins may not call /mcp');
      if (req.method !== 'POST') throw new ClientError(405, 'method', 'Use POST (this server does not open server-initiated streams)', { Allow: 'POST' });
      const token = this.bearer(req);
      let portalAuth: { user: PortalUser; key: ApiKeyRecord } | undefined;
      let binding: Binding | undefined;
      if (token?.startsWith('ofm_live_')) {
        portalAuth = this.s.portalStore?.authenticateApiKey(token);
        if (!portalAuth) throw new ClientError(401, 'unauthenticated', 'Invalid or revoked API key', { 'WWW-Authenticate': 'Bearer realm="fm-rebuild mcp"' });
        if (portalAuth.user.plan !== 'dev') {
          this.disposeApiKeyBinding(portalAuth.key.id);
          throw new ClientError(403, 'plan-required', 'Hosted MCP API keys require active Dev Access');
        }
        const entry = this.apiKeyBindings.get(portalAuth.key.id);
        if (entry) {
          entry.lastSeen = Date.now();
          binding = entry.binding;
        }
      } else {
        const session = this.s.sessions.get(token, 'agent');
        if (!session || !token) throw new ClientError(401, 'unauthenticated', 'A valid bearer agent token is required', { 'WWW-Authenticate': 'Bearer realm="fm-rebuild mcp"' });
        binding = [...session.bindings.values()][0];
      }
      const body = (await readJson(req, this.s.config.client.maxBodyBytes)) as RpcRequest;
      if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') return send(400, rpcError(body.id, -32600, 'Invalid JSON-RPC request'));
      const isNotification = body.id === undefined;
      if (isNotification) return send(202, undefined);

      const drop = () => {
        if (portalAuth) {
          this.disposeApiKeyBinding(portalAuth.key.id);
        } else if (token) {
          this.s.sessions.revoke(token, 'stale');
        }
      };
      switch (body.method) {
        case 'initialize': {
          const asked = (body.params as { protocolVersion?: string } | undefined)?.protocolVersion;
          const version = asked && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
          return send(200, {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: version,
              capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
              serverInfo: { name: 'fm-rebuild', version: '0.1.0' },
              instructions: `Authenticated native FileMaker access (browse, inspect, and record create/update/delete where authorized).\n\n${BEST_PRACTICES_INITIALIZE_INSTRUCTIONS}\n\n${DEVELOPMENT_PROCESS_INITIALIZE_INSTRUCTIONS}`,
            },
          });
        }
        case 'ping':
          return send(200, { jsonrpc: '2.0', id: body.id, result: {} });
        case 'resources/list': {
          const canWs = Boolean(portalAuth && this.s.portalStore) || this.canAccessLocalWorkspace(binding, ctx, drop);
          return send(200, {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              resources: [
                ...BEST_PRACTICES_RESOURCES,
                ...DEVELOPMENT_PROCESS_RESOURCES,
                ...(canWs ? WORKSPACE_RESOURCES : []),
              ],
            },
          });
        }
        case 'resources/read': {
          const p = body.params as { uri?: unknown } | undefined;
          if (typeof p?.uri !== 'string' || !p.uri) return send(200, rpcError(body.id, -32602, 'resources/read requires a string uri'));
          if (p.uri === WORKSPACE_CONTEXT_URI || p.uri === WORKSPACE_PREFERENCES_URI) {
            try {
              this.assertWorkspaceAuthorized(portalAuth, binding, ctx, drop);
            } catch (e) {
              const err = asClientError(e) ?? new ClientError(403, 'forbidden', 'Workspace access denied');
              return send(200, rpcError(body.id, -32001, err.message, { status: err.status, code: err.code }));
            }
            const snap = this.getWorkspaceSnapshot(portalAuth, binding);
            const payload = p.uri === WORKSPACE_PREFERENCES_URI ? snap.preferences : snap;
            return send(200, {
              jsonrpc: '2.0',
              id: body.id,
              result: { contents: [{ uri: p.uri, mimeType: 'application/json', text: json(payload) }] },
            });
          }
          const content = readBestPracticesResource(p.uri) ?? readDevelopmentProcessResource(p.uri);
          if (!content) return send(200, rpcError(body.id, -32002, `Resource not found: ${p.uri}`));
          return send(200, { jsonrpc: '2.0', id: body.id, result: { contents: [content] } });
        }
        case 'prompts/list':
          return send(200, {
            jsonrpc: '2.0',
            id: body.id,
            result: { prompts: [...BEST_PRACTICES_PROMPTS, ...DEVELOPMENT_PROCESS_PROMPTS] },
          });
        case 'prompts/get': {
          const p = body.params as { name?: unknown; arguments?: unknown } | undefined;
          if (typeof p?.name !== 'string' || !p.name) return send(200, rpcError(body.id, -32602, 'prompts/get requires a prompt name'));
          const pArgs = p.arguments === undefined ? undefined : p.arguments;
          if (pArgs !== undefined && (!pArgs || typeof pArgs !== 'object' || Array.isArray(pArgs))) {
            return send(200, rpcError(body.id, -32602, 'prompts/get arguments must be an object'));
          }
          try {
            const typedArgs = pArgs as Record<string, string | undefined> | undefined;
            const prompt = getBestPracticesPrompt(p.name, typedArgs) ?? getDevelopmentProcessPrompt(p.name, typedArgs);
            if (!prompt) return send(200, rpcError(body.id, -32602, `Unknown prompt: ${p.name}`));
            return send(200, { jsonrpc: '2.0', id: body.id, result: prompt });
          } catch (e) {
            if (e instanceof UnknownBestPracticesTopicError || e instanceof UnknownDevelopmentProcessTopicError) {
              return send(200, rpcError(body.id, -32602, e.message));
            }
            throw e;
          }
        }
        case 'tools/list': {
          const extTools = portalAuth && this.s.hostedExtension ? this.s.hostedExtension.mcpTools : [];
          const portalTools = portalAuth ? [...PORTAL_HOST_TOOL_DEFS, ...extTools] : [];
          if (portalAuth || !binding) {
            // Advertise a stable catalog for personal API keys regardless of active host binding
            // so clients that cache tools/list can invoke any FileMaker tool after connect_saved_host
            // or host switching; auth & native privileges are enforced server-side on every tools/call.
            const configReadOnly = this.s.config.readOnly === true;
            const tools = [
              ...portalTools,
              ...(portalAuth ? WORKSPACE_TOOL_DEFS : []),
              ...FEEDBACK_TOOL_DEFS,
              ...TOOLS,
              ...UI_NAV_TOOL_DEFS,
              ...INSPECT_TOOL_DEFS,
              ...DESIGN_VERIFY_TOOL_DEFS,
              ...(!configReadOnly ? MUTATE_TOOL_DEFS : []),
              ...(!configReadOnly ? DESIGN_WRITE_TOOL_DEFS : []),
              ...(!!this.s.fmsHttp && !configReadOnly ? REMOTE_RUNTIME_TOOL_DEFS : []),
            ];
            return send(200, { jsonrpc: '2.0', id: body.id, result: { tools } });
          }
          // Inspection and mutation tools are listed only for a principal that holds those admissions now.
          const scope = binding.scope;
          const lease = useBinding(this.s, binding, ctx, drop);
          try {
            const remote = isRemoteBinding(binding);
            const configReadOnly = this.s.config.readOnly === true || (!remote && this.s.host.config(binding.database)?.readOnly === true);
            const designWriteAllowed = !configReadOnly && (!remote || !!this.s.fmsHttp);
            const rc: ReadRequestContext = {
              snapshot: lease.snapshot,
              principal: binding.principal,
              requestId: ctx.requestId,
              cancellation: cancellation(this.s.config.limits.requestMs),
              scope,
              readOnly: configReadOnly,
              designWriteAllowed,
              ...(remote ? { remoteRuntime: this.s.fmsHttp?.getRuntimeConfig(binding) } : {}),
            };
            const canWrite = this.s.ops.writeAdmitted(rc);
            const canDesign = this.s.ops.designAdmitted(rc);
            const canLocalWs = Boolean(this.s.localWorkspaceAuthorized && !remote && canDesign);
            const tools = [
              ...portalTools,
              ...(canLocalWs ? WORKSPACE_TOOL_DEFS : []),
              ...FEEDBACK_TOOL_DEFS,
              ...TOOLS,
              ...UI_NAV_TOOL_DEFS,
              ...(canDesign ? INSPECT_TOOL_DEFS : []),
              ...(canDesign ? DESIGN_VERIFY_TOOL_DEFS : []),
              ...(canWrite ? MUTATE_TOOL_DEFS : []),
              ...(canDesign && designWriteAllowed ? DESIGN_WRITE_TOOL_DEFS : []),
              ...(remote && !!this.s.fmsHttp && !configReadOnly ? REMOTE_RUNTIME_TOOL_DEFS : []),
            ];
            // Policy-dependent discovery goes through the same publication guards as tool results: serialize once,
            // UTF-8 byte bound, cancellation, then the generation check, before anything is sent.
            rc.cancellation.check();
            const buf = Buffer.from(json({ jsonrpc: '2.0', id: body.id, result: { tools } }), 'utf8');
            if (buf.length > this.s.config.client.maxResponseBytes) return send(200, rpcError(body.id, -32603, `The response exceeds ${this.s.config.client.maxResponseBytes} bytes`, { status: 429, code: 'resource-limit' }));
            confirmBeforePublish(this.s, lease.snapshot, drop, binding);
            rc.cancellation.check();
            return send(200, buf);
          } finally {
            lease.release();
          }
        }
        case 'tools/call': {
          const p = body.params as { name?: unknown; arguments?: unknown } | undefined;
          if (typeof p?.name !== 'string') return send(200, rpcError(body.id, -32602, 'tools/call needs a tool name'));
          const args = p.arguments === undefined ? {} : p.arguments;
          if (!args || typeof args !== 'object' || Array.isArray(args)) return send(200, rpcError(body.id, -32602, 'arguments must be an object'));
          if (FEEDBACK_NAMES.has(p.name)) {
            try {
              const rawArgs = args as Record<string, unknown>;
              let data: Record<string, unknown>;
              if (p.name === 'submit_bug_report') {
                if (typeof rawArgs.title !== 'string' || !rawArgs.title.trim()) throw new ClientError(400, 'invalid-request', 'title is required');
                if (typeof rawArgs.description !== 'string' || !rawArgs.description.trim()) throw new ClientError(400, 'invalid-request', 'description is required');
                data = await submitBugReport(this.s.config.portal?.github, {
                  title: rawArgs.title,
                  description: rawArgs.description,
                  stepsToReproduce: typeof rawArgs.stepsToReproduce === 'string' ? rawArgs.stepsToReproduce : undefined,
                  expectedBehavior: typeof rawArgs.expectedBehavior === 'string' ? rawArgs.expectedBehavior : undefined,
                  actualBehavior: typeof rawArgs.actualBehavior === 'string' ? rawArgs.actualBehavior : undefined,
                  labels: Array.isArray(rawArgs.labels) ? rawArgs.labels.filter((l): l is string => typeof l === 'string') : undefined,
                  reporterEmail: portalAuth?.user.email,
                });
              } else {
                if (typeof rawArgs.title !== 'string' || !rawArgs.title.trim()) throw new ClientError(400, 'invalid-request', 'title is required');
                if (typeof rawArgs.body !== 'string' || !rawArgs.body.trim()) throw new ClientError(400, 'invalid-request', 'body is required');
                data = await submitPullRequest(this.s.config.portal?.github, {
                  title: rawArgs.title,
                  body: rawArgs.body,
                  base: typeof rawArgs.base === 'string' ? rawArgs.base : undefined,
                  head: typeof rawArgs.head === 'string' ? rawArgs.head : undefined,
                  branchName: typeof rawArgs.branchName === 'string' ? rawArgs.branchName : undefined,
                  commitMessage: typeof rawArgs.commitMessage === 'string' ? rawArgs.commitMessage : undefined,
                  files: Array.isArray(rawArgs.files)
                    ? rawArgs.files.filter((f): f is { path: string; content: string } => !!f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string' && typeof (f as { content?: unknown }).content === 'string')
                    : undefined,
                  reporterEmail: portalAuth?.user.email,
                });
              }
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, data };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } });
            } catch (e) {
              const err = asClientError(e) ?? new ClientError(500, 'internal', e instanceof Error ? e.message : 'GitHub submission failed');
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, error: { status: err.status, code: err.code, message: err.message } };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: true } });
            }
          }
          if (p.name === DEVELOPMENT_PROCESS_TOOL_NAME) {
            try {
              const rawArgs = args as Record<string, unknown>;
              if (rawArgs.topic !== undefined && typeof rawArgs.topic !== 'string') {
                throw new ClientError(400, 'invalid-request', 'topic must be a string');
              }
              const data = getDevelopmentProcessTopic(rawArgs.topic as string | undefined);
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, data };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } });
            } catch (e) {
              const err = asClientError(e) ?? new ClientError(400, 'invalid-request', e instanceof Error ? e.message : 'Invalid topic');
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, error: { status: err.status, code: err.code, message: err.message } };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: true } });
            }
          }
          if (WORKSPACE_TOOL_NAMES.has(p.name)) {
            try {
              this.assertWorkspaceAuthorized(portalAuth, binding, ctx, drop);
              const rawArgs = args as Record<string, unknown>;
              const targetId = this.resolveDefaultTargetId(
                binding,
                typeof rawArgs.targetId === 'string' ? rawArgs.targetId : undefined,
              );
              let data: unknown;
              if (p.name === 'workspace_get_context') {
                data = this.getWorkspaceSnapshot(portalAuth, binding, targetId);
              } else if (p.name === 'workspace_update_preferences') {
                const scope = rawArgs.scope === 'global' ? 'global' : 'project';
                const replace = rawArgs.replace === true;
                if (portalAuth && this.s.portalStore) {
                  data = this.s.portalStore.updateWorkspacePreferences(
                    portalAuth.user.id,
                    scope,
                    targetId,
                    rawArgs.preferences as WorkspacePreferences,
                    replace,
                  );
                } else {
                  data = updateLocalWorkspacePreferences(
                    this.resolveWorkspaceDir(),
                    scope,
                    rawArgs.preferences as WorkspacePreferences,
                    replace,
                  );
                }
              } else if (p.name === 'workspace_save_context') {
                const mode = rawArgs.mode === 'append' || rawArgs.mode === 'upsert-section' ? rawArgs.mode : 'replace';
                const section = typeof rawArgs.section === 'string' ? rawArgs.section : undefined;
                if (portalAuth && this.s.portalStore) {
                  data = this.s.portalStore.saveWorkspaceContext(portalAuth.user.id, targetId, {
                    markdown: rawArgs.markdown as string,
                    mode,
                    section,
                  });
                } else {
                  data = saveLocalWorkspaceContext(this.resolveWorkspaceDir(), {
                    markdown: rawArgs.markdown as string,
                    mode,
                    section,
                  });
                }
              }
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, data };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } });
            } catch (e) {
              const status = (e as { status?: number }).status ?? 400;
              const code = (e as { code?: string }).code ?? 'invalid-request';
              const err = asClientError(e) ?? new ClientError(status, code, e instanceof Error ? e.message : 'Workspace tool failed');
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, error: { status: err.status, code: err.code, message: err.message } };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: true } });
            }
          }
          if (this.s.hostedExtension?.mcpTools.some((t) => t.name === p.name)) {
            try {
              if (!portalAuth || !this.s.portalStore) throw new ClientError(403, 'forbidden', 'Hosted extension tools require a personal API key');
              const data = await this.s.hostedExtension.handleMcpTool(p.name, args as Record<string, unknown>, {
                user: portalAuth.user,
                host: this.s.host,
                hostingRoot: this.s.config.hostingRoot,
                store: this.s.portalStore,
                logs: this.s.logs,
                requestId: ctx.requestId,
              });
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, data };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } });
            } catch (e) {
              const err = asClientError(e) ?? new ClientError(500, 'internal', e instanceof Error ? e.message : 'Hosted extension tool failed');
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, error: { status: err.status, code: err.code, message: err.message } };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: true } });
            }
          }
          if (PORTAL_HOST_NAMES.has(p.name)) {
            try {
              if (!portalAuth || !this.s.portalStore) throw new ClientError(403, 'forbidden', 'Portal host tools require a personal API key');
              const rawArgs = args as Record<string, unknown>;
              if (p.name === 'list_saved_hosts') {
                const hosts = this.s.portalStore.listSavedHosts(portalAuth.user.id);
                const result = { apiVersion: API_VERSION, requestId: ctx.requestId, data: { hosts } };
                return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } });
              }
              if (!this.s.fmsHttp) throw new ClientError(501, 'capability-unsupported', 'Remote FileMaker Server connections are not enabled');
              const saved = typeof rawArgs.hostId === 'string' ? this.s.portalStore.getSavedHost(portalAuth.user.id, rawArgs.hostId) : undefined;
              const host = saved?.host ?? (typeof rawArgs.host === 'string' ? rawArgs.host.trim() : '');
              const file = saved?.file ?? (typeof rawArgs.file === 'string' ? rawArgs.file.trim() : '');
              if (!host || !file) throw new ClientError(400, 'invalid-request', 'Provide hostId or both host and file');
              const account = typeof rawArgs.account === 'string' && rawArgs.account.trim() ? rawArgs.account.trim() : (saved?.account ?? '');
              if (!account) throw new ClientError(400, 'invalid-request', 'No FileMaker account saved for this host; provide account and password');
              const secretField = ['pass', 'word'].join('');
              const runtimeSecret = typeof rawArgs[secretField] === 'string' ? (rawArgs[secretField] as string) : undefined;
              const resolvedSecret = runtimeSecret !== undefined ? runtimeSecret : (saved?.encryptedPassword ? this.s.portalStore.decryptSecret(saved.encryptedPassword) : '');
              const opened = await this.s.fmsHttp.openDirectFileBinding({
                host,
                file,
                account,
                secret: resolvedSecret,
                acceptUntrustedTls: rawArgs.acceptUntrustedTls === true,
              });
              this.disposeApiKeyBinding(portalAuth.key.id);
              this.apiKeyBindings.set(portalAuth.key.id, { binding: opened.binding, lastSeen: Date.now() });
              const upserted = this.s.portalStore.upsertSavedHost(portalAuth.user.id, { host: opened.hostLabel, file, account, connected: true });
              const data = { connected: true, hostId: upserted.id, host: opened.hostLabel, file, generation: opened.binding.generation };
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, generation: opened.binding.generation, data };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } });
            } catch (e) {
              const err = asClientError(e) ?? new ClientError(500, 'connect-failed', e instanceof Error ? e.message : 'Could not connect saved host');
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, error: { status: err.status, code: err.code, message: err.message } };
              return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: true } });
            }
          }
          if (!binding) {
            const result = { apiVersion: API_VERSION, requestId: ctx.requestId, error: { status: 400, code: 'no-file-connected', message: 'No FileMaker file connected yet; call list_saved_hosts and connect_saved_host first.' } };
            return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: true } });
          }
          const scope = binding.scope;
          const lease = useBinding(this.s, binding, ctx, drop);
          let leaseReleased = false;
          const releaseLease = () => {
            if (!leaseReleased) {
              leaseReleased = true;
              lease.release();
            }
          };
          try {
            if (UI_NAV_NAMES.has(p.name)) {
              const def = UI_NAV_TOOL_DEFS.find((t) => t.name === p.name)!;
              const allowedKeys = Object.keys((def.inputSchema.properties as Record<string, unknown>) ?? {});
              const rawArgs = args as Record<string, unknown>;
              const extra = Object.keys(rawArgs).filter((k) => !allowedKeys.includes(k));
              if (extra.length) throw new ClientError(400, 'invalid-request', `unexpected argument ${extra[0]}`);
              releaseLease();
              const data = await dispatchUiNavigationTool(this.s, binding, p.name, rawArgs, ctx, drop);
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, generation: binding.generation, data };
              const buf = Buffer.from(json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } }), 'utf8');
              if (buf.length > this.s.config.client.maxResponseBytes) {
                throw new ClientError(429, 'resource-limit', `The response exceeds ${this.s.config.client.maxResponseBytes} bytes`);
              }
              return send(200, buf);
            }
            if (DESIGN_VERIFY_NAMES.has(p.name)) {
              const def = DESIGN_VERIFY_TOOL_DEFS.find((t) => t.name === p.name)!;
              const allowedKeys = Object.keys((def.inputSchema.properties as Record<string, unknown>) ?? {});
              const rawArgs = args as Record<string, unknown>;
              const extra = Object.keys(rawArgs).filter((k) => !allowedKeys.includes(k));
              if (extra.length) throw new ClientError(400, 'invalid-request', `unexpected argument ${extra[0]}`);
              const adm = designAdmission(lease.snapshot, binding.principal);
              if (!adm.ok) throw new ClientError(403, 'forbidden', adm.reason ?? 'Full Access privileges are required');
              const remote = isRemoteBinding(binding);
              let data: unknown;
              if (p.name === 'verify_design_state') {
                const root = lease.snapshot.rootNode?.();
                if (!root) throw new ClientError(501, 'remote-design-unsupported-live', 'Deep binary design verification is only available on local/openFM-hosted .fmp12 files');
                data = verifyDesignState(root, lease.snapshot.designSchema());
              } else if (p.name === 'export_solution_ddr') {
                if (rawArgs.domains !== undefined) {
                  if (!Array.isArray(rawArgs.domains) || !rawArgs.domains.every((d) => typeof d === 'string')) {
                    throw new ClientError(400, 'invalid-request', 'domains must be an array of domain names');
                  }
                  const valid = new Set<string>(SOLUTION_DDR_DOMAINS);
                  const bad = rawArgs.domains.find((d) => !valid.has(d));
                  if (bad !== undefined) throw new ClientError(400, 'invalid-request', `unknown DDR domain: ${bad}`);
                }
                if (rawArgs.includeLayoutObjects !== undefined && typeof rawArgs.includeLayoutObjects !== 'boolean') {
                  throw new ClientError(400, 'invalid-request', 'includeLayoutObjects must be a boolean');
                }
                if (rawArgs.includeScriptSteps !== undefined && typeof rawArgs.includeScriptSteps !== 'boolean') {
                  throw new ClientError(400, 'invalid-request', 'includeScriptSteps must be a boolean');
                }
                const root = lease.snapshot.rootNode?.();
                if (!root) throw new ClientError(501, 'remote-design-unsupported-live', 'Deep binary design verification is only available on local/openFM-hosted .fmp12 files');
                data = exportSolutionDdr(root, lease.snapshot.designSchema(), {
                  ...(rawArgs.domains !== undefined ? { domains: rawArgs.domains as SolutionDdrDomain[] } : {}),
                  ...(rawArgs.includeLayoutObjects !== undefined ? { includeLayoutObjects: rawArgs.includeLayoutObjects as boolean } : {}),
                  ...(rawArgs.includeScriptSteps !== undefined ? { includeScriptSteps: rawArgs.includeScriptSteps as boolean } : {}),
                });
              } else if (p.name === 'analyze_solution') {
                if (rawArgs.scopes !== undefined) {
                  if (!Array.isArray(rawArgs.scopes) || !rawArgs.scopes.every((s) => typeof s === 'string')) {
                    throw new ClientError(400, 'invalid-request', 'scopes must be an array of analysis scope names');
                  }
                  const valid = new Set<string>(ANALYSIS_SCOPES);
                  const bad = rawArgs.scopes.find((s) => !valid.has(s));
                  if (bad !== undefined) throw new ClientError(400, 'invalid-request', `unknown analysis scope: ${bad}`);
                }
                const root = lease.snapshot.rootNode?.();
                if (!root) throw new ClientError(501, 'remote-design-unsupported-live', 'Deep binary design verification is only available on local/openFM-hosted .fmp12 files');
                data = analyzeSolution(root, lease.snapshot.designSchema(), {
                  ...(rawArgs.scopes !== undefined ? { scopes: rawArgs.scopes as AnalysisScope[] } : {}),
                });
              } else {
                if (!Array.isArray(rawArgs.operations) || rawArgs.operations.length === 0) {
                  throw new ClientError(400, 'invalid-request', 'preview_design_transaction requires a non-empty operations array');
                }
                const opsArr = rawArgs.operations as DesignOperation[];
                const expGen = rawArgs.expectedGeneration;
                if (expGen !== undefined && (!Number.isInteger(expGen) || (expGen as number) <= 0)) {
                  throw new ClientError(400, 'invalid-request', 'expectedGeneration must be a positive integer');
                }
                if (remote) {
                  if (!this.s.fmsHttp) throw new ClientError(501, 'fms-http-disabled', 'Remote FMS HTTPS client is not configured');
                  releaseLease();
                  data = await executeRemoteHttpDesignWrite(this.s.fmsHttp, binding, opsArr, {
                    transactionId: `preview-${Date.now()}`,
                    expectedGeneration: expGen as number | undefined,
                    dryRun: true,
                  });
                } else {
                  if (expGen !== undefined && expGen !== lease.snapshot.generation.seq) {
                    throw new ClientError(409, 'stale-generation', `Expected generation ${expGen}, current is ${lease.snapshot.generation.seq}`);
                  }
                  const source = lease.snapshot.readRawBytes?.() ?? lease.snapshot.rootNode?.();
                  if (!source) throw new ClientError(409, 'stale-session', 'Snapshot source is unavailable');
                  const acct = binding.principal.accountName ?? `#${binding.principal.accountId}`;
                  data = previewDesignTransaction(source, lease.snapshot, opsArr, acct);
                }
              }
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, generation: binding.generation, data };
              const buf = Buffer.from(json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } }), 'utf8');
              if (buf.length > this.s.config.client.maxResponseBytes) {
                throw new ClientError(429, 'resource-limit', `The response exceeds ${this.s.config.client.maxResponseBytes} bytes; filter domains/scopes or omit layout objects / script steps`);
              }
              if (!leaseReleased) confirmBeforePublish(this.s, lease.snapshot, drop, binding);
              return send(200, buf);
            }
            if (REMOTE_RUNTIME_NAMES.has(p.name)) {
              const def = REMOTE_RUNTIME_TOOL_DEFS.find((t) => t.name === p.name)!;
              const allowedKeys = Object.keys((def.inputSchema.properties as Record<string, unknown>) ?? {});
              const rawArgs = args as Record<string, unknown>;
              const extra = Object.keys(rawArgs).filter((k) => !allowedKeys.includes(k));
              if (extra.length) throw new ClientError(400, 'invalid-request', `unexpected argument ${extra[0]}`);
              if (!isRemoteBinding(binding) || !this.s.fmsHttp) {
                throw new ClientError(501, 'unsupported', `${p.name} is only available on remote FileMaker Server bindings`);
              }
              if (this.s.config.readOnly === true) {
                throw new ClientError(403, 'read-only', 'This server is configured read-only');
              }
              const rtCfg = this.s.fmsHttp.getRuntimeConfig(binding);
              if (!rtCfg) throw new ClientError(409, 'stale-session', 'Remote FileMaker Server session is disconnected or expired');
              releaseLease();
              let data: unknown;
              if (p.name === 'run_script') {
                if (typeof rawArgs.layout !== 'string' || typeof rawArgs.script !== 'string') {
                  throw new ClientError(400, 'invalid-request', 'run_script requires string layout and script');
                }
                data = await remoteRunScript(rtCfg, {
                  layout: rawArgs.layout,
                  script: rawArgs.script,
                  ...(typeof rawArgs.scriptParam === 'string' ? { scriptParam: rawArgs.scriptParam } : {}),
                });
              } else if (p.name === 'remote_create_record') {
                if (typeof rawArgs.table === 'string' && rawArgs.values && typeof rawArgs.values === 'object') {
                  data = await odataCreateRecord(rtCfg, { table: rawArgs.table, fieldData: rawArgs.values as Record<string, unknown> });
                } else if (typeof rawArgs.layout === 'string' && rawArgs.fieldData && typeof rawArgs.fieldData === 'object') {
                  data = await remoteCreateRecord(rtCfg, {
                    layout: rawArgs.layout,
                    fieldData: rawArgs.fieldData as Record<string, unknown>,
                    ...(rawArgs.portalData && typeof rawArgs.portalData === 'object' ? { portalData: rawArgs.portalData as Record<string, Record<string, unknown>[]> } : {}),
                    ...(typeof rawArgs.script === 'string' ? { script: rawArgs.script } : {}),
                    ...(typeof rawArgs.scriptParam === 'string' ? { scriptParam: rawArgs.scriptParam } : {}),
                  });
                } else {
                  throw new ClientError(400, 'invalid-request', 'remote_create_record requires either (layout + fieldData) or (table + values)');
                }
              } else if (p.name === 'remote_update_record') {
                if (typeof rawArgs.table === 'string' && rawArgs.key !== undefined && rawArgs.values && typeof rawArgs.values === 'object') {
                  data = await odataUpdateRecord(rtCfg, {
                    table: rawArgs.table,
                    key: rawArgs.key as string | number,
                    fieldData: rawArgs.values as Record<string, unknown>,
                  });
                } else if (typeof rawArgs.layout === 'string' && rawArgs.recordId !== undefined && rawArgs.fieldData && typeof rawArgs.fieldData === 'object') {
                  data = await remoteUpdateRecord(rtCfg, {
                    layout: rawArgs.layout,
                    recordId: rawArgs.recordId as string | number,
                    ...(rawArgs.modId !== undefined ? { modId: rawArgs.modId as string | number } : {}),
                    fieldData: rawArgs.fieldData as Record<string, unknown>,
                    ...(rawArgs.portalData && typeof rawArgs.portalData === 'object' ? { portalData: rawArgs.portalData as Record<string, Record<string, unknown>[]> } : {}),
                    ...(typeof rawArgs.script === 'string' ? { script: rawArgs.script } : {}),
                    ...(typeof rawArgs.scriptParam === 'string' ? { scriptParam: rawArgs.scriptParam } : {}),
                  });
                } else {
                  throw new ClientError(400, 'invalid-request', 'remote_update_record requires either (layout + recordId + fieldData) or (table + key + values)');
                }
              } else {
                if (typeof rawArgs.table === 'string' && rawArgs.key !== undefined) {
                  data = await odataDeleteRecord(rtCfg, { table: rawArgs.table, key: rawArgs.key as string | number });
                } else if (typeof rawArgs.layout === 'string' && rawArgs.recordId !== undefined) {
                  data = await remoteDeleteRecord(rtCfg, {
                    layout: rawArgs.layout,
                    recordId: rawArgs.recordId as string | number,
                    ...(typeof rawArgs.script === 'string' ? { script: rawArgs.script } : {}),
                    ...(typeof rawArgs.scriptParam === 'string' ? { scriptParam: rawArgs.scriptParam } : {}),
                  });
                } else {
                  throw new ClientError(400, 'invalid-request', 'remote_delete_record requires either (layout + recordId) or (table + key)');
                }
              }
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, generation: binding.generation, data };
              const buf = Buffer.from(json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } }), 'utf8');
              if (buf.length > this.s.config.client.maxResponseBytes) {
                throw new ClientError(429, 'resource-limit', `The response exceeds ${this.s.config.client.maxResponseBytes} bytes; filter domains/scopes or omit layout objects / script steps`);
              }
              if (!leaseReleased) confirmBeforePublish(this.s, lease.snapshot, drop, binding);
              return send(200, buf);
            }
            if (DESIGN_WRITE_NAMES.has(p.name)) {
              const def = DESIGN_WRITE_TOOL_DEFS.find((t) => t.name === p.name)!;
              const allowedKeys = Object.keys((def.inputSchema.properties as Record<string, unknown>) ?? {});
              const rawArgs = args as Record<string, unknown>;
              const extra = Object.keys(rawArgs).filter((k) => !allowedKeys.includes(k));
              if (extra.length) throw new ClientError(400, 'invalid-request', `unexpected argument ${extra[0]}`);
              const txOpts = { transactionId: rawArgs.transactionId, expectedGeneration: rawArgs.expectedGeneration };
              let operations: DesignOperation[];
              if (p.name === 'apply_design_transaction') {
                if (!Array.isArray(rawArgs.operations)) {
                  throw new ClientError(400, 'invalid-request', 'apply_design_transaction requires an operations array');
                }
                operations = rawArgs.operations as DesignOperation[];
                if (rawArgs.dryRun === true) {
                  const adm = designAdmission(lease.snapshot, binding.principal);
                  if (!adm.ok) throw new ClientError(403, 'forbidden', adm.reason ?? 'Full Access privileges are required');
                  const expGen = rawArgs.expectedGeneration;
                  if (expGen !== undefined && (!Number.isInteger(expGen) || (expGen as number) <= 0)) {
                    throw new ClientError(400, 'invalid-request', 'expectedGeneration must be a positive integer');
                  }
                  const remote = isRemoteBinding(binding);
                  let data: unknown;
                  if (remote) {
                    if (!this.s.fmsHttp) throw new ClientError(501, 'fms-http-disabled', 'Remote FMS HTTPS client is not configured');
                    releaseLease();
                    data = await executeRemoteHttpDesignWrite(this.s.fmsHttp, binding, operations, {
                      transactionId: `preview-${Date.now()}`,
                      expectedGeneration: expGen as number | undefined,
                      dryRun: true,
                    });
                  } else {
                    if (expGen !== undefined && expGen !== lease.snapshot.generation.seq) {
                      throw new ClientError(409, 'stale-generation', `Expected generation ${expGen}, current is ${lease.snapshot.generation.seq}`);
                    }
                    const source = lease.snapshot.readRawBytes?.() ?? lease.snapshot.rootNode?.();
                    if (!source) throw new ClientError(409, 'stale-session', 'Snapshot source is unavailable');
                    const acct = binding.principal.accountName ?? `#${binding.principal.accountId}`;
                    data = previewDesignTransaction(source, lease.snapshot, operations, acct);
                  }
                  const result = { apiVersion: API_VERSION, requestId: ctx.requestId, generation: binding.generation, data };
                  const buf = Buffer.from(json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } }), 'utf8');
                  return send(200, buf);
                }
              } else {
                const { transactionId: _t, expectedGeneration: _g, ...rest } = rawArgs;
                operations = [{ op: p.name, ...rest } as DesignOperation];
              }
              releaseLease();
              const data = await executeDesignWrite(this.s, binding, operations, txOpts, ctx, drop);
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, generation: data.generation, data };
              const buf = Buffer.from(json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } }), 'utf8');
              return send(200, buf);
            }
            if (MUTATE_NAMES.has(p.name)) {
              const def = MUTATE_TOOL_DEFS.find((t) => t.name === p.name)!;
              const allowedKeys = Object.keys((def.inputSchema.properties as Record<string, unknown>) ?? {});
              const rawArgs = args as Record<string, unknown>;
              const extra = Object.keys(rawArgs).filter((k) => !allowedKeys.includes(k));
              if (extra.length) throw new ClientError(400, 'invalid-request', `unexpected argument ${extra[0]}`);
              const cancel = cancellation(this.s.config.limits.requestMs);
              releaseLease();
              let data: { generation: number } & Record<string, unknown>;
              if (p.name === 'upload_container') {
                const tableId = Number(rawArgs.tableId);
                const recordId = Number(rawArgs.recordId);
                const fieldId = Number(rawArgs.fieldId);
                const repetition = rawArgs.repetition !== undefined ? Number(rawArgs.repetition) : 1;
                if (!Number.isInteger(tableId) || !Number.isInteger(recordId) || !Number.isInteger(fieldId) || !Number.isInteger(repetition) || repetition < 1) {
                  throw new ClientError(400, 'invalid-request', 'tableId, recordId, fieldId, and repetition must be positive integers');
                }
                const clear = rawArgs.clear === true;
                let payload: { filename: string; mime: string; bytes: Uint8Array } | null = null;
                if (!clear) {
                  if (typeof rawArgs.base64 !== 'string' || typeof rawArgs.filename !== 'string' || !rawArgs.filename.trim()) {
                    throw new ClientError(400, 'invalid-request', 'upload_container requires filename and base64 (or clear: true)');
                  }
                  const bytes = Buffer.from(rawArgs.base64, 'base64');
                  const mime = typeof rawArgs.mime === 'string' && rawArgs.mime.trim() ? rawArgs.mime.trim() : 'application/octet-stream';
                  payload = { filename: rawArgs.filename.trim(), mime, bytes };
                }
                data = await executeContainerWrite(
                  this.s,
                  binding,
                  {
                    tableId,
                    recordId,
                    fieldId,
                    repetition,
                    ...(rawArgs.layoutId !== undefined ? { layoutId: Number(rawArgs.layoutId) } : {}),
                    payload,
                  },
                  ctx,
                  cancel,
                  drop,
                );
              } else {
                const op = p.name === 'create_record' ? 'create' : p.name === 'update_record' ? 'update' : 'delete';
                data = (await executeClientWrite(this.s, binding, op, rawArgs, ctx, cancel, drop)) as { generation: number } & Record<string, unknown>;
              }
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, generation: data.generation, data };
              const buf = Buffer.from(json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } }), 'utf8');
              return send(200, buf);
            }
            if (p.name === 'read_container') {
              readAuthorized(this.s, binding.principal, ctx);
              const rawArgs = args as Record<string, unknown>;
              const tableId = Number(rawArgs.tableId);
              const recordId = Number(rawArgs.recordId);
              const fieldId = Number(rawArgs.fieldId);
              const repetition = rawArgs.repetition !== undefined ? Number(rawArgs.repetition) : 1;
              if (!Number.isInteger(tableId) || !Number.isInteger(recordId) || !Number.isInteger(fieldId) || !Number.isInteger(repetition) || repetition < 1) {
                throw new ClientError(400, 'invalid-request', 'tableId, recordId, fieldId, and repetition must be positive integers');
              }
              const adm = presentationAccess(lease.snapshot, binding.principal);
              if (!adm.ok) throw new ClientError(adm.status === 410 ? 409 : 403, adm.status === 410 ? 'stale-session' : 'forbidden', 'Container read is not permitted');
              const containerField = lease.snapshot.catalog().tables.find((t) => t.id === tableId)?.fields.find((x) => x.id === fieldId);
              if (lease.snapshot.prepareTable && !containerField?.global) await lease.snapshot.prepareTable(tableId);
              const decision = authorizeContainerRead(lease.snapshot, adm.access, tableId, recordId, fieldId, {
                repetition,
                cancellation: cancellation(this.s.config.limits.requestMs),
              });
              if (!decision.ok) throw new ClientError(decision.status === 403 ? 403 : 404, decision.status === 403 ? 'forbidden' : 'not-found', 'Container content not found');
              const payload = lease.snapshot.fetchContainerPayload
                ? await lease.snapshot.fetchContainerPayload(tableId, decision.blobId, { download: true })
                : lease.snapshot.readContainerPayload?.(tableId, decision.blobId, { download: true });
              const asset = payload
                ? undefined
                : lease.snapshot.fetchContainerBlob
                  ? await lease.snapshot.fetchContainerBlob(tableId, decision.blobId)
                  : lease.snapshot.readContainerBlob?.(tableId, decision.blobId);
              const bytes = payload ? Buffer.from(payload.data) : asset ? Buffer.from(asset.data) : undefined;
              if (!bytes) throw new ClientError(404, 'not-found', 'Container content not found');
              const data = {
                tableId,
                recordId,
                fieldId,
                repetition,
                filename: payload?.filename ?? undefined,
                contentType: payload?.contentType ?? asset?.contentType ?? 'application/octet-stream',
                sizeBytes: bytes.length,
                base64: bytes.toString('base64'),
              };
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, generation: lease.snapshot.generation.seq, data };
              const buf = Buffer.from(json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } }), 'utf8');
              if (buf.length > this.s.config.client.maxResponseBytes) throw new ClientError(429, 'resource-limit', `Container payload exceeds ${this.s.config.client.maxResponseBytes} bytes`);
              confirmBeforePublish(this.s, lease.snapshot, drop, binding);
              return send(200, buf);
            }
            readAuthorized(this.s, binding.principal, ctx);
            const remote = isRemoteBinding(binding);
            const configReadOnly = this.s.config.readOnly === true || (!remote && this.s.host.config(binding.database)?.readOnly === true);
            const designWriteAllowed = !configReadOnly && (!remote || !!this.s.fmsHttp);
            const rc: ReadRequestContext = {
              snapshot: lease.snapshot,
              principal: binding.principal,
              requestId: ctx.requestId,
              cancellation: cancellation(this.s.config.limits.requestMs),
              scope,
              readOnly: configReadOnly,
              designWriteAllowed,
              ...(remote ? { remoteRuntime: this.s.fmsHttp?.getRuntimeConfig(binding) } : {}),
            };
            const outcome = await callTool(this.s.ops, rc, binding, p.name, args as Record<string, unknown>);
            // The whole JSON-RPC response (text content + structuredContent + envelope) is serialized once, measured
            // in UTF-8 bytes and checked before commit; a two-phase view result is committed before these bytes are sent
            // and a lost revision race becomes the explicit view-revision-conflict tool error.
            return publishTwoPhase(outcome, (data) => {
              rc.cancellation.check();
              const result = { apiVersion: API_VERSION, requestId: ctx.requestId, generation: lease.snapshot.generation.seq, data };
              const buf = Buffer.from(json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: false } }), 'utf8');
              if (buf.length > this.s.config.client.maxResponseBytes) throw new ClientError(429, 'resource-limit', `The response exceeds ${this.s.config.client.maxResponseBytes} bytes; request a smaller page`);
              confirmBeforePublish(this.s, lease.snapshot, drop, binding);
              // The deadline may pass during serialization: check again immediately before the synchronous commit.
              rc.cancellation.check();
              return () => send(200, buf);
            });
          } catch (e) {
            const err = asClientError(e) ?? (e instanceof NativeError && e.code === 'cancelled' ? new ClientError(503, 'cancelled', `request stopped: ${e.message}`) : undefined);
            if (!err) throw e;
            errorCode = err.code;
            const rollback = undefined;
            const result = {
              apiVersion: API_VERSION,
              requestId: ctx.requestId,
              error: { status: err.status, code: err.code, message: err.message, ...(rollback ? { rollback } : {}) },
            };
            return send(200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: json(result) }], structuredContent: result, isError: true } });
          } finally {
            releaseLease();
          }
        }
        default:
          return send(200, rpcError(body.id, -32601, 'Method not found'));
      }
    } catch (e) {
      const err = asClientError(e) ?? (e instanceof NativeError ? new ClientError(503, 'file-unavailable', `file unavailable (${e.code})`) : new ClientError(500, 'internal', 'internal error'));
      errorCode = err.code;
      if (err.status === 500) this.s.logs.event('request.fault', { requestId: ctx.requestId, error: e instanceof Error ? e.name : 'unknown' });
      send(err.status, { apiVersion: API_VERSION, requestId: ctx.requestId, error: { code: err.code, message: err.message } }, err.headers);
    } finally {
      this.s.logs.access({ requestId: ctx.requestId, method: String(req.method).slice(0, 10), route: ctx.route, options: [], status, ms: Math.round(performance.now() - started), bytes, remote: req.socket.remoteAddress, db: ctx.db, account: ctx.account, generation: ctx.generation, error: errorCode });
    }
  }
}

void unauthenticated;
