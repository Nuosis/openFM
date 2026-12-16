// Optional hosted extension seam for private Clarity Hosted capabilities (e.g., extensions/kai).
// Public openFM runs with zero extensions installed; when a compatible module is present at
// OPENFM_HOSTED_EXTENSION or <repo>/extensions/kai/index.ts, openFM loads it dynamically at startup.
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Host } from '../native/host.ts';
import type { HostedFileRecord, PortalStore, PortalUser, EncryptedBlob } from '../portal/store.ts';
import type { Logs } from '../server/logs.ts';

export interface HostedExtensionPortalTab {
  readonly id: string;
  readonly label: string;
  readonly paneHtml: string;
  readonly rowActionLabel?: string;
}

export interface HostedExtensionPortalUi {
  readonly css: string;
  readonly js: string;
  readonly serverTabs: readonly HostedExtensionPortalTab[];
  /** Optional JS snippet called when a server tab is activated (`tab` in scope). */
  readonly onServerTabChangeJs?: string;
  /** Optional JS snippet called when a serving hosted file row action is clicked (`tabId`, `f` in scope). */
  readonly onRowActionClickJs?: string;
}

export interface HostedExtensionMcpToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: Record<string, unknown>;
}

export interface HostedExtensionPortalRouteDeps {
  readonly host: Host;
  readonly hostingRoot: string;
  readonly store: PortalStore;
  readonly logs: Logs;
}

export interface HostedExtensionMcpContext {
  readonly user: PortalUser;
  readonly host: Host;
  readonly hostingRoot: string;
  readonly store: PortalStore;
  readonly logs: Logs;
  readonly requestId: string;
}

export interface HostedExtensionHostContext {
  /** Directory where portal.json lives, so the extension can persist its own sidecar store. */
  readonly portalDataDir: string;
  readonly encryptSecret: (plain: string) => EncryptedBlob;
  readonly decryptSecret: (blob: EncryptedBlob) => string;
}

export interface HostedExtension {
  readonly id: string;
  /** URL segment under /api/portal/v1/hosted-files/:id/<subroutePrefix>/... */
  readonly subroutePrefix: string;
  readonly portalUi?: HostedExtensionPortalUi;
  readonly mcpTools: readonly HostedExtensionMcpToolDef[];
  handlePortalSubroute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    user: PortalUser,
    rec: HostedFileRecord,
    tail: string,
    deps: HostedExtensionPortalRouteDeps,
    sendJson: (code: number, body: unknown, extraHeaders?: Record<string, string | string[]>) => void,
  ): Promise<boolean>;
  handleMcpTool(
    name: string,
    args: Record<string, unknown>,
    ctx: HostedExtensionMcpContext,
  ): Promise<unknown>;
  onHostedFileDeleted?(userId: string, hostedFileId: string): void;
}

export type HostedExtensionFactory = (ctx: HostedExtensionHostContext) => HostedExtension;

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

export function resolveHostedExtensionPath(): string | undefined {
  const envPath = process.env.OPENFM_HOSTED_EXTENSION?.trim();
  if (envPath === 'none' || envPath === 'off' || envPath === '0') return undefined;
  if (envPath) {
    const abs = resolve(envPath);
    return existsSync(abs) ? abs : undefined;
  }
  const defaultPath = join(REPO_ROOT, 'extensions', 'kai', 'index.ts');
  return existsSync(defaultPath) ? defaultPath : undefined;
}

export async function loadHostedExtension(
  ctx: HostedExtensionHostContext,
): Promise<HostedExtension | undefined> {
  const modPath = resolveHostedExtensionPath();
  if (!modPath) return undefined;
  const mod = (await import(pathToFileURL(modPath).href)) as {
    createHostedExtension?: HostedExtensionFactory;
    default?: HostedExtensionFactory;
  };
  const factory = mod.createHostedExtension ?? mod.default;
  if (typeof factory !== 'function') {
    throw new Error(`Hosted extension at ${modPath} must export createHostedExtension(ctx)`);
  }
  return factory(ctx);
}
