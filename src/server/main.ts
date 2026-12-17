// Entry point: node src/server/main.ts --config runtime/config.json
import { createServer } from 'node:https';
import { dirname, resolve } from 'node:path';
import { Host } from '../native/host.ts';
import { Router } from '../odata/router.ts';
import { AgentRouter } from '../agent/router.ts';
import { SessionStore } from '../auth/sessions.ts';
import { CLIENT_ROOT, ClientRouter, FailureLimiter, type Shared } from '../client-api/router.ts';
import { ADMIN_ROOT, AdminRouter } from '../admin/router.ts';
import { loadAdminCredentialsFile } from '../admin/auth.ts';
import { ReadOperations } from '../client-api/read-adapter.ts';
import { sessionGlobals } from '../read/session-globals.ts';
import { UiNavigationBridge } from '../agent/ui-bridge.ts';
import { FmsHttpSource } from '../fms-http/http-source.ts';
import { PortalStore } from '../portal/store.ts';
import { PortalRouter } from '../portal/router.ts';
import { HostedAppRouter } from '../portal/hosted-app.ts';
import { restorePersistedHostedFiles } from '../portal/hosted-files.ts';
import { loadHostedExtension } from '../extensions/hosted-plugin.ts';
import { serveShell } from './shell.ts';
import { isBrandAssetPath, serveBrandAsset, serveHealth, serveLanding } from './landing.ts';
import { loadConfig } from './config.ts';
import { buildLocalFileConfig, type LocalServeBootstrap } from './local-config.ts';
import { Logs } from './logs.ts';
import { tlsOptions } from './tls.ts';

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const hasFlag = (name: string) => process.argv.includes(name);
const fileTarget = arg('--file') ?? arg('--dir');
let configPath: string;
let config;
let localBootstrap: LocalServeBootstrap | undefined;
try {
  if (fileTarget) {
    const portRaw = arg('--port');
    const port = portRaw !== undefined ? Number(portRaw) : undefined;
    localBootstrap = buildLocalFileConfig({
      targetPath: fileTarget,
      host: arg('--host'),
      port,
      readOnly: hasFlag('--read-only'),
      dbName: arg('--name'),
      stateDir: arg('--state-dir'),
    });
    config = localBootstrap.config;
    configPath = localBootstrap.configPath;
  } else {
    configPath = resolve(arg('--config') ?? 'runtime/config.json');
    config = loadConfig(configPath);
  }
} catch (e) {
  console.error(`fm-rebuild: ${(e as Error).message}`);
  process.exit(1);
}
const logs = new Logs(config.logs.dir, config.logs.idKeyFile);
logs.event('server.starting', { pid: process.pid, node: process.version });

let host: Host;
try {
  host = await Host.open(config, (type, detail) => {
    // Database names are configuration, not secrets, but logs use opaque ids for files.
    const { db, ...rest } = detail as { db?: string };
    logs.event(type, { ...(db ? { db: logs.id('db', db.toLowerCase()) } : {}), ...rest });
  });
} catch (e) {
  const code = (e as { code?: string }).code ?? 'error';
  logs.event('server.refused', { code, message: (e as Error).message });
  // Stable refusal contract: "refused (<code>)" on stderr; exit 3 when another process owns the hosting root or a file.
  console.error(`fm-rebuild: refused (${code}): ${(e as Error).message}`);
  process.exit(code === 'owned-elsewhere' ? 3 : 1);
}

const router = new Router(host, config, logs);
const origin = config.listen.publicOrigin ?? `https://${config.listen.host.includes(':') ? `[${config.listen.host}]` : config.listen.host}:${config.listen.port}`;
const ops = await ReadOperations.load(host, resolve(new URL('../..', import.meta.url).pathname));
logs.event('client.read-service', { source: ops.source });
const uiBridge = new UiNavigationBridge();
const sessions = new SessionStore({ idleMs: (config.client.sessionIdleSeconds ?? config.client.sessionIdleMinutes * 60) * 1000, absoluteMs: (config.client.sessionAbsoluteSeconds ?? config.client.sessionAbsoluteMinutes * 60) * 1000, agentMs: (config.client.agentTokenSeconds ?? config.client.agentTokenMinutes * 60) * 1000, maxSessions: config.client.maxSessions }, (binding, why) => {
  ops.discardScope(binding.scope);
  sessionGlobals.clearScope(binding.scope);
  uiBridge.disposeScope(binding.scope);
  fmsHttp.disposeBinding(binding);
  logs.event('client.binding-disposed', { db: binding.dbId, reason: why });
});
const fmsHttp = new FmsHttpSource(config.fmsHttp, () => sessions.sweepExpired());
const sessionSweepTimer = setInterval(() => {
  sessions.sweepExpired();
  agent.sweepExpiredApiKeyBindings();
}, 30_000);
sessionSweepTimer.unref();
const portalStore = new PortalStore(config.portal!.dataFile!, config.portal!.keyFile!);
const hostedExtension = await loadHostedExtension({
  portalDataDir: dirname(config.portal!.dataFile!),
  encryptSecret: (plain) => portalStore.encryptSecret(plain),
  decryptSecret: (blob) => portalStore.decryptSecret(blob),
});
if (hostedExtension) {
  portalStore.onHostedFileDeleted((userId, fileId) => hostedExtension.onHostedFileDeleted?.(userId, fileId));
  logs.event('server.hosted-extension', { id: hostedExtension.id });
}
await restorePersistedHostedFiles(host, config.hostingRoot, portalStore, logs);
const workspaceDir = arg('--workspace')
  ? resolve(arg('--workspace')!)
  : process.env.OPENFM_WORKSPACE_DIR?.trim()
    ? resolve(process.env.OPENFM_WORKSPACE_DIR.trim())
    : localBootstrap?.hostingRoot;
const portal = new PortalRouter({
  store: portalStore,
  origin,
  logs,
  mail: config.portal?.mail,
  stripe: config.portal?.stripe,
  host,
  hostingRoot: config.hostingRoot,
  hostedExtension,
  fmsConfig: config.fmsHttp,
});
const hostedApps = new HostedAppRouter({
  host,
  hostingRoot: config.hostingRoot,
  store: portalStore,
  origin,
  logs,
});
const shared: Shared = {
  host, fmsHttp, uiBridge, config, logs, ops, origin,
  sessions,
  accountLimiter: new FailureLimiter(config.limits.failuresPerMinute),
  ipLimiter: new FailureLimiter(config.limits.failuresPerMinute * 10),
  portalStore,
  hostedExtension,
  workspaceDir,
  localWorkspaceAuthorized: Boolean(localBootstrap || arg('--workspace') || process.env.OPENFM_WORKSPACE_DIR?.trim()),
};
const client = new ClientRouter(shared);
const agent = new AgentRouter(shared);
const startedAtMs = Date.now();
const admin = new AdminRouter({ host, config, configPath, logs, sessions: shared.sessions, origin, startedAtMs, portalStore });
const adminInit = loadAdminCredentialsFile(config.admin.credentialsFile!);
logs.event('admin.status', { initialized: adminInit.ok, ...(adminInit.ok ? {} : { reason: adminInit.reason }) });
// One HTTPS listener: OData stays on its own router unchanged; public status/landing, Admin API, Client API, MCP and app shell are separate.
const server = createServer({ ...tlsOptions(config.tls), requestTimeout: 300_000, headersTimeout: 10_000, maxHeaderSize: 16_384 }, (req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  const handler = path === '/health' ? serveHealth(req, res, logs, startedAtMs)
    : path === '/' ? serveLanding(req, res, logs, startedAtMs)
    : isBrandAssetPath(path) ? serveBrandAsset(req, res, logs)
    : path === ADMIN_ROOT || path.startsWith(ADMIN_ROOT + '/') ? admin.handle(req, res)
    : path === CLIENT_ROOT || path.startsWith(CLIENT_ROOT + '/') ? client.handle(req, res)
    : path === '/mcp' ? agent.handle(req, res)
    : path === '/portal' || path === '/portal/' || path.startsWith('/auth/') || path.startsWith('/api/portal/v1/') ? portal.handle(req, res)
    : path === '/app' || path.startsWith('/app/') ? serveShell(req, res, logs)
    : (() => {
        const appRoute = hostedApps.resolveRoute(path);
        return appRoute ? hostedApps.handle(req, res, appRoute) : router.handle(req, res);
      })();
  handler.catch(() => {
    if (!res.headersSent) res.writeHead(500).end();
  });
});
server.on('tlsClientError', () => logs.event('tls.client-error', {}));
server.listen(config.listen.port, config.listen.host, () => {
  logs.event('server.listening', { host: config.listen.host, port: config.listen.port, databases: host.status().map((s) => ({ db: logs.id('db', s.name.toLowerCase()), generation: s.generation, refused: s.refused })) });
  console.log(`fm-rebuild listening on https://${config.listen.host}:${config.listen.port}/fmi/odata/v4 (${host.status().map((s) => `${s.name}${s.refused ? ` REFUSED:${s.refused}` : ''}`).join(', ')})`);
  if (localBootstrap) {
    const base = `https://${config.listen.host.includes(':') ? `[${config.listen.host}]` : config.listen.host}:${config.listen.port}`;
    const dbNames = localBootstrap.databases.map((d) => d.name).join(', ');
    console.log(`openFM local mode: ${dbNames}`);
    console.log(`  PWA:   ${base}/app/`);
    console.log(`  MCP:   ${base}/mcp`);
    console.log(`  OData: ${base}/fmi/odata/v4`);
    console.log(`  CA:    ${localBootstrap.caPath}`);
  }
});

const stop = (signal: string) => {
  logs.event('server.stopping', { signal });
  clearInterval(sessionSweepTimer);
  uiBridge.closeAll();
  fmsHttp.closeAll();
  server.close(() => {
    void host.closeAndDrain().finally(() => {
      logs.event('server.stopped', {});
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
