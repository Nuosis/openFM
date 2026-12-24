// Dev on openFM, Promote to FMS — EULA-clean promotion engine.
// Uses ONLY official Claris FileMaker interfaces:
//  - FileMaker Admin API (/fmi/admin/api/v2) for close/open/status
//  - Customer-licensed FMDataMigration & FMDeveloperTool CLIs on the FMS host
// Zero port-5003 wire traffic, zero client spoofing, zero credential logging.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, chownSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { readLayoutDesignsFromTree, type Node, type Schema } from '../../vendor/fmp12-reader/src/index.ts';
import { verifyDesignState, type DesignVerifyIssue, type DesignVerifyReport } from '../native/design-verify.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import { syncDirectory } from '../native/recover.ts';
import { FmsHttpError } from './errors.ts';
import { parseFmsTarget, resolveAndValidateTarget } from './policy.ts';
import type { FmsHttpConfig } from './types.ts';

export interface SchemaTableDigest {
  readonly name: string;
  readonly fields: readonly string[];
}

export interface SchemaDigest {
  readonly tables: readonly SchemaTableDigest[];
  readonly relationshipsCount: number;
  readonly scripts: readonly string[];
  readonly layouts: readonly string[];
  readonly fieldDigests?: Readonly<Record<string, string>>;
  readonly scriptDigests?: Readonly<Record<string, string>>;
  readonly layoutDigests?: Readonly<Record<string, string>>;
  readonly relationshipDigests?: Readonly<Record<string, string>>;
  readonly otherDigests?: Readonly<Record<string, string>>;
}

export interface PromotionDiffSummary {
  readonly tablesAdded: readonly string[];
  readonly tablesRemoved: readonly string[];
  readonly fieldsAdded: readonly string[];
  readonly fieldsRemoved: readonly string[];
  readonly fieldsModified: readonly string[];
  readonly scriptsAdded: readonly string[];
  readonly scriptsRemoved: readonly string[];
  readonly scriptsModified: readonly string[];
  readonly layoutsAdded: readonly string[];
  readonly layoutsRemoved: readonly string[];
  readonly layoutsModified: readonly string[];
  readonly relationshipsDelta: number;
  readonly relationshipsModified: readonly string[];
  readonly otherModified: readonly string[];
  readonly totalChanges: number;
}

export interface PrePromotionGateResult {
  readonly ready: boolean;
  readonly blockers: readonly string[];
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly diff: PromotionDiffSummary;
  readonly designVerify: Pick<DesignVerifyReport, 'ok' | 'issueCount' | 'summary'>;
  readonly consistencyChecked: boolean;
  readonly badBlocks: number | null;
}

export function sha256File(filePath: string): { sha256: string; sizeBytes: number } {
  const buf = readFileSync(filePath);
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.length,
  };
}

function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return { __hex: Buffer.from(value).toString('hex') };
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Map) {
    return [...value.entries()]
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
      .map(([k, v]) => [k, canonicalize(v)]);
  }
  if (value instanceof Set) {
    return [...value].map(canonicalize);
  }
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k];
    if (v !== undefined) out[k] = canonicalize(v);
  }
  return out;
}

function digestValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex').slice(0, 16);
}

export function captureSchemaDigest(schema: Schema, rootNode?: Node): SchemaDigest {
  const fieldDigests: Record<string, string> = {};
  for (const t of schema.tables) {
    for (const f of t.fields) {
      fieldDigests[`${t.name}.${f.name}`] = digestValue(f);
    }
  }

  const scriptDigests: Record<string, string> = {};
  for (const s of schema.scripts) {
    scriptDigests[s.name] = digestValue({
      id: s.id,
      fullAccess: s.fullAccess ?? false,
      steps: s.steps,
    });
  }

  const layoutDesignsById = new Map(
    (rootNode ? readLayoutDesignsFromTree(rootNode, schema).layouts : []).map((d) => [d.id, d]),
  );
  const layoutDigests: Record<string, string> = {};
  for (const l of schema.layouts) {
    const design = layoutDesignsById.get(l.id);
    layoutDigests[l.name] = digestValue({
      id: l.id,
      tableOccurrenceId: l.tableOccurrenceId,
      labels: l.labels,
      ...(design ? { design } : {}),
    });
  }

  const relationshipDigests: Record<string, string> = {};
  for (const r of schema.relationships) {
    const label = `${r.id}:${r.leftTableOccurrence ?? r.leftTableOccurrenceId}->${r.rightTableOccurrence ?? r.rightTableOccurrenceId}`;
    relationshipDigests[label] = digestValue({
      leftTableOccurrenceId: r.leftTableOccurrenceId,
      rightTableOccurrenceId: r.rightTableOccurrenceId,
      predicates: r.predicates,
      sorted: r.sorted,
      leftCreate: r.leftCreate ?? false,
      rightCreate: r.rightCreate ?? false,
      leftDelete: r.leftDelete ?? false,
      rightDelete: r.rightDelete ?? false,
    });
  }

  const otherDigests: Record<string, string> = {};
  for (const to of schema.tableOccurrences) {
    otherDigests[`to:${to.name}`] = digestValue({
      baseTableId: to.baseTableId,
      dataSourceId: to.dataSourceId,
      color: to.color,
      graph: to.graph,
    });
  }
  for (const vl of schema.valueLists) {
    otherDigests[`vl:${vl.name}`] = digestValue({
      values: vl.values,
      field: vl.field,
      external: vl.external,
    });
  }
  for (const cf of schema.customFunctions) {
    otherDigests[`cf:${cf.name}`] = digestValue({
      parameters: cf.parameters,
      formula: cf.formula,
      language: cf.language,
    });
  }

  return {
    tables: schema.tables.map((t) => ({
      name: t.name,
      fields: t.fields.map((f) => f.name).sort(),
    })).sort((a, b) => a.name.localeCompare(b.name)),
    relationshipsCount: schema.relationships.length,
    scripts: schema.scripts.map((s) => s.name).sort(),
    layouts: schema.layouts.map((l) => l.name).sort(),
    fieldDigests,
    scriptDigests,
    layoutDigests,
    relationshipDigests,
    otherDigests,
  };
}

function diffDigestMap(
  baseMap: Readonly<Record<string, string>> | undefined,
  currMap: Readonly<Record<string, string>> | undefined,
  keysToCheck?: Iterable<string>,
): string[] {
  if (!baseMap || !currMap) return [];
  const modified: string[] = [];
  const keys = keysToCheck ? [...keysToCheck] : Object.keys(currMap);
  for (const k of keys) {
    if (k in baseMap && k in currMap && baseMap[k] !== currMap[k]) {
      modified.push(k);
    }
  }
  return modified.sort();
}

export function diffSchemaDigests(base: SchemaDigest, current: SchemaDigest): PromotionDiffSummary {
  const baseTables = new Map(base.tables.map((t) => [t.name, new Set(t.fields)]));
  const currTables = new Map(current.tables.map((t) => [t.name, new Set(t.fields)]));

  const tablesAdded: string[] = [];
  const tablesRemoved: string[] = [];
  const fieldsAdded: string[] = [];
  const fieldsRemoved: string[] = [];
  const commonFields: string[] = [];

  for (const [tname, currFields] of currTables) {
    const prevFields = baseTables.get(tname);
    if (!prevFields) {
      tablesAdded.push(tname);
      for (const f of currFields) fieldsAdded.push(`${tname}.${f}`);
    } else {
      for (const f of currFields) {
        if (!prevFields.has(f)) fieldsAdded.push(`${tname}.${f}`);
        else commonFields.push(`${tname}.${f}`);
      }
      for (const f of prevFields) {
        if (!currFields.has(f)) fieldsRemoved.push(`${tname}.${f}`);
      }
    }
  }
  for (const tname of baseTables.keys()) {
    if (!currTables.has(tname)) tablesRemoved.push(tname);
  }
  const fieldsModified = diffDigestMap(base.fieldDigests, current.fieldDigests, commonFields);

  const baseScripts = new Set(base.scripts);
  const currScripts = new Set(current.scripts);
  const scriptsAdded = [...currScripts].filter((s) => !baseScripts.has(s)).sort();
  const scriptsRemoved = [...baseScripts].filter((s) => !currScripts.has(s)).sort();
  const commonScripts = [...currScripts].filter((s) => baseScripts.has(s));
  const scriptsModified = diffDigestMap(base.scriptDigests, current.scriptDigests, commonScripts);

  const baseLayouts = new Set(base.layouts);
  const currLayouts = new Set(current.layouts);
  const layoutsAdded = [...currLayouts].filter((l) => !baseLayouts.has(l)).sort();
  const layoutsRemoved = [...baseLayouts].filter((l) => !currLayouts.has(l)).sort();
  const commonLayouts = [...currLayouts].filter((l) => baseLayouts.has(l));
  const layoutsModified = diffDigestMap(base.layoutDigests, current.layoutDigests, commonLayouts);

  const relationshipsDelta = current.relationshipsCount - base.relationshipsCount;
  let relationshipsChangeCount = Math.abs(relationshipsDelta);
  const relationshipsModified: string[] = [];
  if (base.relationshipDigests && current.relationshipDigests) {
    const baseRels = base.relationshipDigests;
    const currRels = current.relationshipDigests;
    let addedOrRemoved = 0;
    for (const k of Object.keys(currRels)) {
      if (!(k in baseRels)) addedOrRemoved++;
      else if (baseRels[k] !== currRels[k]) relationshipsModified.push(k);
    }
    for (const k of Object.keys(baseRels)) {
      if (!(k in currRels)) addedOrRemoved++;
    }
    relationshipsModified.sort();
    relationshipsChangeCount = addedOrRemoved + relationshipsModified.length;
  }

  const otherModified: string[] = [];
  if (base.otherDigests && current.otherDigests) {
    const baseOther = base.otherDigests;
    const currOther = current.otherDigests;
    for (const k of Object.keys(currOther)) {
      if (!(k in baseOther) || baseOther[k] !== currOther[k]) otherModified.push(k);
    }
    for (const k of Object.keys(baseOther)) {
      if (!(k in currOther)) otherModified.push(k);
    }
    otherModified.sort();
  }

  const totalChanges =
    tablesAdded.length +
    tablesRemoved.length +
    fieldsAdded.length +
    fieldsRemoved.length +
    fieldsModified.length +
    scriptsAdded.length +
    scriptsRemoved.length +
    scriptsModified.length +
    layoutsAdded.length +
    layoutsRemoved.length +
    layoutsModified.length +
    relationshipsChangeCount +
    otherModified.length;

  return {
    tablesAdded: tablesAdded.sort(),
    tablesRemoved: tablesRemoved.sort(),
    fieldsAdded: fieldsAdded.sort(),
    fieldsRemoved: fieldsRemoved.sort(),
    fieldsModified,
    scriptsAdded,
    scriptsRemoved,
    scriptsModified,
    layoutsAdded,
    layoutsRemoved,
    layoutsModified,
    relationshipsDelta,
    relationshipsModified,
    otherModified,
    totalChanges,
  };
}

function isEarEncryptedFile(filePath: string): boolean {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const hdr = Buffer.alloc(20);
      const n = readSync(fd, hdr, 0, 20, 0);
      return n >= 20 && hdr.subarray(15, 20).toString('latin1') === 'HBAMe';
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function checkFmp12Consistency(
  filePath: string,
  fmdtPath = '/usr/local/bin/FMDeveloperTool',
  earKey?: string,
): { checked: boolean; ok: boolean; badBlocks: number | null; detail?: string } {
  if (!existsSync(fmdtPath)) {
    return { checked: false, ok: true, badBlocks: null };
  }
  const tmpCopy = join(tmpdir(), `openfm-cons-${randomBytes(8).toString('hex')}.fmp12`);
  try {
    copyFileSync(filePath, tmpCopy);
    const needKey = Boolean(earKey && isEarEncryptedFile(tmpCopy));
    const args = ['--checkConsistency', tmpCopy, ...(needKey ? ['-encryption_key', earKey!] : [])];
    const out = execFileSync(fmdtPath, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
    const m = out.match(/(\d+)\s+bad\s+blocks/i);
    const badBlocks = m ? Number(m[1]) : null;
    const ok = badBlocks === 0;
    return { checked: true, ok, badBlocks, ...(ok ? {} : { detail: out.trim().slice(0, 400) }) };
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const out = [e.stdout, e.stderr].map((x) => (x ? String(x).trim() : '')).filter(Boolean).join('\n');
    const m = out.match(/(\d+)\s+bad\s+blocks/i);
    const badBlocks = m ? Number(m[1]) : null;
    const detail = (out || e.message || String(err)).slice(0, 400);
    return { checked: true, ok: false, badBlocks, detail };
  } finally {
    try { if (existsSync(tmpCopy)) unlinkSync(tmpCopy); } catch { /* ignore */ }
  }
}

export function fingerprintDesignIssue(
  issue: Pick<DesignVerifyIssue, 'domain' | 'code' | 'ref' | 'marker'>,
): string {
  const refParts = Object.keys(issue.ref)
    .sort()
    .map((k) => `${k}=${JSON.stringify(issue.ref[k])}`)
    .join(',');
  return `${issue.domain}|${issue.code}|${refParts}${issue.marker ? `|${issue.marker}` : ''}`;
}

export function captureDesignErrorKeys(report: Pick<DesignVerifyReport, 'issues'>): string[] {
  return report.issues
    .filter((i) => i.severity === 'error')
    .map((i) => fingerprintDesignIssue(i))
    .sort();
}

export function runPrePromotionGate(params: {
  snapshot: ReadSnapshot;
  filePath: string;
  baseDigest: SchemaDigest;
  baselineErrorKeys?: readonly string[];
  baselineErrorCount?: number;
  earKey?: string;
  fmdtPath?: string;
}): PrePromotionGateResult {
  const blockers: string[] = [];
  const schema = params.snapshot.designSchema();
  const root = params.snapshot.rootNode?.();
  const currentDigest = captureSchemaDigest(schema, root);
  const diff = diffSchemaDigests(params.baseDigest, currentDigest);
  const { sha256, sizeBytes } = sha256File(params.filePath);

  let designVerify: Pick<DesignVerifyReport, 'ok' | 'issueCount' | 'summary'> & {
    preExistingErrorCount?: number;
    newErrorCount?: number;
  } = {
    ok: true,
    issueCount: 0,
    summary: {},
  };
  if (root) {
    const rep = verifyDesignState(root, schema);
    const errCount = rep.summary.error ?? (rep.ok ? 0 : rep.issueCount);
    if (params.baselineErrorKeys !== undefined) {
      const remaining = new Map<string, number>();
      for (const k of params.baselineErrorKeys) remaining.set(k, (remaining.get(k) ?? 0) + 1);
      let preExisting = 0;
      let newErrors = 0;
      for (const k of captureDesignErrorKeys(rep)) {
        const left = remaining.get(k) ?? 0;
        if (left > 0) {
          remaining.set(k, left - 1);
          preExisting++;
        } else {
          newErrors++;
        }
      }
      designVerify = {
        ok: newErrors === 0,
        issueCount: rep.issueCount,
        summary: rep.summary,
        preExistingErrorCount: preExisting,
        newErrorCount: newErrors,
      };
      if (newErrors > 0) {
        blockers.push(
          `Design integrity check found ${newErrors} new broken reference(s) (${errCount} total, ${preExisting} pre-existing)`,
        );
      }
    } else {
      const baseline = params.baselineErrorCount;
      const newErrors = baseline !== undefined ? Math.max(0, errCount - baseline) : errCount;
      designVerify = {
        ok: baseline !== undefined ? newErrors === 0 : rep.ok,
        issueCount: rep.issueCount,
        summary: rep.summary,
        ...(baseline !== undefined ? { preExistingErrorCount: Math.min(errCount, baseline), newErrorCount: newErrors } : {}),
      };
      if (newErrors > 0) {
        blockers.push(
          baseline !== undefined
            ? `Design integrity check found ${newErrors} new broken reference(s) (${errCount} total, ${baseline} pre-existing)`
            : `Design integrity check found ${errCount || rep.issueCount} broken reference(s)`,
        );
      }
    }
  }

  let consistencyChecked = false;
  let badBlocks: number | null = null;
  if (params.fmdtPath !== '') {
    const c = checkFmp12Consistency(params.filePath, params.fmdtPath, params.earKey);
    consistencyChecked = c.checked;
    badBlocks = c.badBlocks;
    if (c.checked && !c.ok) {
      const suffix = c.badBlocks === null && c.detail ? `: ${c.detail}` : '';
      blockers.push(`FMDeveloperTool consistency check failed (${c.badBlocks ?? 'unknown'} bad blocks)${suffix}`);
    }
  }

  return {
    ready: blockers.length === 0,
    blockers,
    sha256,
    sizeBytes,
    diff,
    designVerify,
    consistencyChecked,
    badBlocks,
  };
}

// ---------------------------------------------------------------------------------------------
// Official FileMaker Admin API (/fmi/admin/api/v2) + FMDataMigration Atomic Promote Pipeline
// ---------------------------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function pinnedLookup(resolvedIp: string | undefined): LookupFunction | undefined {
  if (!resolvedIp) return undefined;
  const family = isIP(resolvedIp);
  if (family !== 4 && family !== 6) return undefined;
  return ((_host, options, cb) => {
    const fn = typeof options === 'function' ? options : cb;
    const all = typeof options === 'object' && options !== null && options.all === true;
    if (all) (fn as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address: resolvedIp, family }]);
    else (fn as (e: null, a: string, f: number) => void)(null, resolvedIp, family);
  }) as LookupFunction;
}

async function adminApiRequest(params: {
  host: string;
  port?: number;
  resolvedIp?: string;
  baseUrlOverride?: string;
  ca?: Buffer;
  acceptUntrustedTls?: boolean;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  let url: URL;
  if (params.baseUrlOverride) {
    url = new URL(params.baseUrlOverride);
    if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
      throw new FmsHttpError('invalid-target', 'Plain http baseUrlOverride is only allowed for loopback hosts');
    }
  } else {
    const port = params.port ?? 443;
    const h = params.host.includes(':') && !params.host.startsWith('[') ? `[${params.host}]` : params.host;
    url = new URL(`https://${h}${port === 443 ? '' : `:${port}`}`);
  }
  const isHttps = url.protocol === 'https:';
  const mod = isHttps ? https : http;
  const lookup = params.baseUrlOverride ? undefined : pinnedLookup(params.resolvedIp);
  const fullPath = `${url.pathname.replace(/\/$/, '')}${params.path}`;
  const bodyBuf = params.body === undefined ? undefined : Buffer.from(JSON.stringify(params.body), 'utf8');
  const servername = isIP(params.host) === 0 ? params.host : undefined;

  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Host: url.host,
      ...(params.headers ?? {}),
    };
    if (bodyBuf) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(bodyBuf.length);
    }
    const req = mod.request(
      {
        hostname: url.hostname,
        port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
        method: params.method,
        path: fullPath,
        agent: false,
        headers,
        timeout: params.timeoutMs ?? 30_000,
        ...(lookup ? { lookup } : {}),
        ...(isHttps
          ? {
              ...(servername && !params.baseUrlOverride ? { servername } : !params.baseUrlOverride ? { servername: '' } : {}),
              ...(params.ca ? { ca: params.ca } : {}),
              rejectUnauthorized: !params.acceptUntrustedTls,
              minVersion: 'TLSv1.2' as const,
              maxVersion: 'TLSv1.2' as const,
            }
          : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> = {};
          try { parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}; } catch { /* ignore */ }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('timeout', () => req.destroy(new FmsHttpError('timeout', `Admin API ${params.method} ${params.path} timed out`)));
    req.on('error', (err) => reject(err instanceof FmsHttpError ? err : new FmsHttpError('fms-unreachable', err.message)));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export interface PromoteToFmsOptions {
  /** FMS hostname or host:port for official Admin API. */
  readonly host: string;
  readonly fmsConfig: FmsHttpConfig;
  readonly acceptUntrustedTls?: boolean;
  /** Optional loopback base URL override for eval/staging mocks. */
  readonly baseUrlOverride?: string;
  /** FileMaker Admin Console username & password. */
  readonly adminUser: string;
  readonly adminPassword: string;
  /** Target database name hosted on FMS (without .fmp12). */
  readonly databaseName: string;
  /** Absolute path to the production .fmp12 on the FMS host. */
  readonly productionFilePath: string;
  /** Absolute path to the openFM-edited candidate .fmp12 file. */
  readonly candidateFilePath: string;
  /** Optional expected SHA-256 of candidateFilePath. */
  readonly expectedCandidateSha256?: string;
  /** Directory for immutable pre-deploy backups and staging. */
  readonly stagingDir: string;
  /** Full Access / FMMigration account credentials for FMDataMigration. */
  readonly srcAccount: string;
  readonly srcPassword: string;
  readonly srcEarKey?: string;
  readonly cloneAccount?: string;
  readonly clonePassword?: string;
  readonly cloneEarKey?: string;
  /** Optional CLI binary paths (defaults to standard macOS FMS locations). */
  readonly fmDataMigrationPath?: string;
  readonly fmDeveloperToolPath?: string;
  /** Admin API close grace time in seconds (default 5). */
  readonly graceTimeSeconds?: number;
}

export interface PromoteToFmsResult {
  readonly ok: boolean;
  readonly rolledBack: boolean;
  readonly steps: readonly string[];
  readonly backupPath?: string;
  readonly targetSha256?: string;
  readonly failedStep?: string;
  readonly error?: string;
}

/**
 * Execute the 7-step EULA-clean atomic promotion pipeline:
 *  1. Preflight (candidate SHA-256 + FMDeveloperTool consistency + Admin API auth)
 *  2. Locate target database via Admin API
 *  3. Stage clean clone (FMDeveloperTool --clone)
 *  4. Close production database via Admin API
 *  5. Copy production file to immutable pre-deploy backup
 *  6. Run official FMDataMigration + verify migrated file consistency (0 bad blocks)
 *  7. Atomic swap + reopen via Admin API + verify NORMAL (with automatic rollback on failure)
 */
export async function promoteToFms(opts: PromoteToFmsOptions): Promise<PromoteToFmsResult> {
  const fmdt = opts.fmDeveloperToolPath ?? '/usr/local/bin/FMDeveloperTool';
  const fmdm = opts.fmDataMigrationPath ?? '/usr/local/bin/FMDataMigration';
  const steps: string[] = [];
  mkdirSync(opts.stagingDir, { recursive: true });

  // Resolve & validate destination (unless loopback baseUrlOverride)
  let resolvedIp: string | undefined;
  let ca: Buffer | undefined;
  let insecureAllowed = false;
  let targetHost = opts.host;
  let targetPort = 443;
  if (opts.baseUrlOverride) {
    insecureAllowed = opts.acceptUntrustedTls === true;
  } else {
    const parsed = parseFmsTarget(opts.host);
    const dest = await resolveAndValidateTarget(parsed, opts.fmsConfig);
    insecureAllowed = opts.acceptUntrustedTls === true && dest.entry.allowInsecureTlsOptIn === true;
    if (opts.acceptUntrustedTls && !dest.entry.allowInsecureTlsOptIn) {
      throw new FmsHttpError('tls-untrusted', `Operator policy does not allow untrusted TLS opt-in for ${dest.host}`);
    }
    resolvedIp = dest.resolvedIp;
    ca = dest.entry.caFile ? readFileSync(dest.entry.caFile) : undefined;
    targetHost = dest.host;
    targetPort = dest.port;
  }

  const adminCall = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, headers?: Record<string, string>, body?: unknown) =>
    adminApiRequest({
      host: targetHost,
      port: targetPort,
      resolvedIp,
      baseUrlOverride: opts.baseUrlOverride,
      ca,
      acceptUntrustedTls: insecureAllowed,
      method,
      path,
      headers,
      body,
    });

  // Step 1: Candidate preflight
  if (!existsSync(opts.candidateFilePath)) {
    return { ok: false, rolledBack: false, steps, failedStep: 'preflight', error: 'Candidate .fmp12 file not found' };
  }
  const candInfo = sha256File(opts.candidateFilePath);
  if (opts.expectedCandidateSha256 && candInfo.sha256 !== opts.expectedCandidateSha256) {
    return { ok: false, rolledBack: false, steps, failedStep: 'preflight', error: 'Candidate SHA-256 mismatch' };
  }
  const candCheck = checkFmp12Consistency(opts.candidateFilePath, fmdt, opts.cloneEarKey ?? opts.srcEarKey);
  if (candCheck.checked && !candCheck.ok) {
    return { ok: false, rolledBack: false, steps, failedStep: 'preflight', error: `Candidate consistency check failed (${candCheck.badBlocks ?? 'unknown'} bad blocks)` };
  }
  steps.push('preflight:candidate-verified');

  // Admin API login
  const basic = Buffer.from(`${opts.adminUser}:${opts.adminPassword}`, 'utf8').toString('base64');
  const authRes = await adminCall('POST', '/fmi/admin/api/v2/user/auth', { Authorization: ['Basic', basic].join(' ') });
  const token = (authRes.body.response as { token?: string } | undefined)?.token;
  if (authRes.status < 200 || authRes.status >= 300 || !token) {
    return { ok: false, rolledBack: false, steps, failedStep: 'admin-auth', error: `Admin API sign-in failed (HTTP ${authRes.status})` };
  }
  const bearerHeaders = { Authorization: ['Bearer', token].join(' ') };
  steps.push('admin-auth:ok');

  let dbId: string | number | undefined;
  let closedProd = false;
  let backupPath: string | undefined;
  const origStat = existsSync(opts.productionFilePath) ? statSync(opts.productionFilePath) : undefined;
  const origMode = origStat ? (origStat.mode & 0o7777) : 0o644;
  const runId = randomBytes(6).toString('hex');
  const clonePath = join(opts.stagingDir, `clone-${runId}.fmp12`);
  const migratedPath = join(opts.stagingDir, `migrated-${runId}.fmp12`);

  const restoreMetadata = (targetPath: string): void => {
    chmodSync(targetPath, origMode);
    if (origStat) {
      try { chownSync(targetPath, origStat.uid, origStat.gid); } catch { /* non-root same-user */ }
    }
  };

  const rollback = async (failedStep: string, error: string): Promise<PromoteToFmsResult> => {
    let rolledBack = false;
    try {
      if (backupPath && existsSync(backupPath)) {
        const tmpRestore = `${opts.productionFilePath}.restore-${runId}.tmp`;
        copyFileSync(backupPath, tmpRestore);
        restoreMetadata(tmpRestore);
        renameSync(tmpRestore, opts.productionFilePath);
        syncDirectory(dirname(opts.productionFilePath));
        steps.push('rollback:file-restored');
      }
      if (closedProd && dbId !== undefined) {
        const openBody: Record<string, unknown> = { status: 'OPENED', ...(opts.srcEarKey ? { key: opts.srcEarKey } : {}) };
        const re = await adminCall('PATCH', `/fmi/admin/api/v2/databases/${encodeURIComponent(String(dbId))}`, bearerHeaders, openBody);
        if (re.status >= 200 && re.status < 300) {
          rolledBack = true;
          steps.push('rollback:reopened');
        }
      }
    } catch {
      /* best-effort rollback */
    }
    return { ok: false, rolledBack, steps, ...(backupPath ? { backupPath } : {}), failedStep, error };
  };

  try {
    // Step 2: Locate database ID
    const listRes = await adminCall('GET', '/fmi/admin/api/v2/databases', bearerHeaders);
    const dbs = ((listRes.body.response as { databases?: Array<{ id?: string | number; filename?: string; status?: string }> } | undefined)?.databases) ?? [];
    const want = opts.databaseName.replace(/\.fmp12$/i, '').toLowerCase();
    const match = dbs.find((d) => String(d.filename ?? '').replace(/\.fmp12$/i, '').toLowerCase() === want);
    if (!match || match.id === undefined) {
      return { ok: false, rolledBack: false, steps, failedStep: 'locate-db', error: `Database "${opts.databaseName}" not found on FileMaker Server` };
    }
    dbId = match.id;
    steps.push(`locate-db:${dbId}`);

    // Step 3: Stage clean clone using FMDeveloperTool --clone (positional <username> <password>, no -force).
    // If production is EAR-encrypted (HBAMe) while the dev candidate is unencrypted (HBAM7), run
    // --enableEncryption BEFORE --clone so FMDataMigration receives a Claris-native encrypted clone.
    let encCandPath: string | undefined;
    if (existsSync(fmdt)) {
      const cloneUser = opts.cloneAccount ?? opts.srcAccount ?? 'Admin';
      const clonePass = opts.clonePassword ?? opts.srcPassword ?? '';
      const earKey = opts.cloneEarKey ?? opts.srcEarKey;
      let cloneSourcePath = opts.candidateFilePath;
      let cloneEar = earKey && isEarEncryptedFile(cloneSourcePath) ? earKey : undefined;
      if (earKey && isEarEncryptedFile(opts.productionFilePath) && !isEarEncryptedFile(cloneSourcePath)) {
        encCandPath = join(opts.stagingDir, `enc-cand-${runId}.fmp12`);
        const sharedId = opts.databaseName.replace(/[^A-Za-z0-9_-]/g, '_') || 'openfm';
        try {
          execFileSync(fmdt, [
            '--enableEncryption',
            cloneSourcePath,
            cloneUser,
            clonePass,
            '-target_filename',
            encCandPath,
            '-sharedID',
            sharedId,
            '-passcode',
            earKey,
          ], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 120_000,
          });
        } catch (err) {
          const e = err as { stdout?: string | Buffer; stderr?: string | Buffer };
          const detail = [e.stdout, e.stderr].map((x) => (x ? String(x).trim() : '')).filter(Boolean).join(' | ').slice(0, 240);
          return { ok: false, rolledBack: false, steps, failedStep: 'stage-clone', error: `FMDeveloperTool --enableEncryption failed${detail ? `: ${detail}` : ''}` };
        }
        cloneSourcePath = encCandPath;
        cloneEar = earKey;
      }
      const cloneArgs = [
        '--clone',
        cloneSourcePath,
        cloneUser,
        clonePass,
        '-target_filename',
        clonePath,
        ...(cloneEar ? ['-encryption_key', cloneEar] : []),
      ];
      try {
        execFileSync(fmdt, cloneArgs, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 120_000,
        });
      } catch {
        // Fallback if candidate is already a clone or --clone failed
        copyFileSync(cloneSourcePath, clonePath);
      } finally {
        if (encCandPath) {
          try { if (existsSync(encCandPath)) unlinkSync(encCandPath); } catch { /* ignore */ }
        }
      }
    } else {
      copyFileSync(opts.candidateFilePath, clonePath);
    }
    steps.push('stage-clone:ok');

    // Step 4: Close production database via Admin API and confirm CLOSED before touching the file
    const graceSec = opts.graceTimeSeconds ?? 5;
    const closeRes = await adminCall('PATCH', `/fmi/admin/api/v2/databases/${encodeURIComponent(String(dbId))}`, bearerHeaders, {
      status: 'CLOSED',
      message: 'Applying openFM deployment update...',
      graceTime: graceSec,
    });
    if (closeRes.status < 200 || closeRes.status >= 300) {
      return { ok: false, rolledBack: false, steps, failedStep: 'close-db', error: `Admin API close failed (HTTP ${closeRes.status})` };
    }
    const closeDeadline = Date.now() + Math.max(5_000, (graceSec + 30) * 1000);
    let confirmedClosed = false;
    while (Date.now() <= closeDeadline) {
      const pollRes = await adminCall('GET', '/fmi/admin/api/v2/databases', bearerHeaders);
      const pollDbs = ((pollRes.body.response as { databases?: Array<{ id?: string | number; status?: string }> } | undefined)?.databases) ?? [];
      const cur = pollDbs.find((d) => String(d.id) === String(dbId));
      if (cur && String(cur.status ?? '').toUpperCase() === 'CLOSED') {
        confirmedClosed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!confirmedClosed) {
      return { ok: false, rolledBack: false, steps, failedStep: 'close-db', error: 'Timed out waiting for FileMaker Server database status to reach CLOSED' };
    }
    closedProd = true;
    steps.push('close-db:CLOSED');

    // Step 5: Immutable pre-deploy backup
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = join(opts.stagingDir, `${basename(opts.productionFilePath, '.fmp12')}.pre-promote-${stamp}.fmp12`);
    copyFileSync(opts.productionFilePath, backupPath);
    chmodSync(backupPath, 0o400);
    steps.push('backup:ok');

    // Step 6: Run official FMDataMigration
    if (!existsSync(fmdm)) {
      return await rollback('migrate', `FMDataMigration CLI not found at ${fmdm}`);
    }
    const dmArgs = [
      '-src_path', backupPath,
      '-clone_path', clonePath,
      '-target_path', migratedPath,
      '-src_account', opts.srcAccount,
      '-src_pwd', opts.srcPassword,
      '-clone_account', opts.cloneAccount ?? opts.srcAccount,
      '-clone_pwd', opts.clonePassword ?? opts.srcPassword,
      '-force',
      '-q',
    ];
    if (opts.srcEarKey && isEarEncryptedFile(opts.productionFilePath)) dmArgs.push('-src_key', opts.srcEarKey);
    const effectiveCloneEar = opts.cloneEarKey ?? opts.srcEarKey;
    if (effectiveCloneEar && isEarEncryptedFile(clonePath)) dmArgs.push('-clone_key', effectiveCloneEar);

    try {
      execFileSync(fmdm, dmArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000 });
    } catch (err) {
      const e = err as { status?: unknown; stdout?: string | Buffer; stderr?: string | Buffer };
      const exitCode = typeof e?.status === 'number' ? e.status : 'unknown';
      const detail = [e?.stdout, e?.stderr].map((x) => (x ? String(x).trim() : '')).filter(Boolean).join(' | ').slice(0, 240);
      return await rollback('migrate', `FMDataMigration failed (exit code ${exitCode})${detail ? `: ${detail}` : ''}`);
    }
    if (!existsSync(migratedPath)) {
      return await rollback('migrate', 'FMDataMigration did not produce target file');
    }
    const postCheck = checkFmp12Consistency(migratedPath, fmdt, opts.cloneEarKey ?? opts.srcEarKey);
    if (postCheck.checked && !postCheck.ok) {
      return await rollback('post-verify', `Migrated file failed consistency check (${postCheck.badBlocks ?? 'unknown'} bad blocks)`);
    }
    steps.push('migrate-and-verify:ok');

    // Step 7: Atomic swap (preserving original mode/owner) + reopen via Admin API (OPENED) + verify NORMAL
    const swapTmp = `${opts.productionFilePath}.swap-${runId}.tmp`;
    copyFileSync(migratedPath, swapTmp);
    restoreMetadata(swapTmp);
    renameSync(swapTmp, opts.productionFilePath);
    syncDirectory(dirname(opts.productionFilePath));
    steps.push('swap:ok');

    const openRes = await adminCall('PATCH', `/fmi/admin/api/v2/databases/${encodeURIComponent(String(dbId))}`, bearerHeaders, {
      status: 'OPENED',
      ...(opts.cloneEarKey ?? opts.srcEarKey ? { key: opts.cloneEarKey ?? opts.srcEarKey } : {}),
    });
    if (openRes.status < 200 || openRes.status >= 300) {
      return await rollback('reopen-db', `Admin API reopen failed (HTTP ${openRes.status})`);
    }
    const verifyList = await adminCall('GET', '/fmi/admin/api/v2/databases', bearerHeaders);
    const verifyDbs = ((verifyList.body.response as { databases?: Array<{ id?: string | number; status?: string }> } | undefined)?.databases) ?? [];
    const after = verifyDbs.find((d) => String(d.id) === String(dbId));
    if (after && String(after.status ?? '').toUpperCase() !== 'NORMAL') {
      return await rollback('verify-normal', `Reopened database status is "${after.status}", expected NORMAL`);
    }
    steps.push('reopen-and-verify:NORMAL');

    const finalInfo = sha256File(opts.productionFilePath);
    return {
      ok: true,
      rolledBack: false,
      steps,
      backupPath,
      targetSha256: finalInfo.sha256,
    };
  } finally {
    // Always log out Admin API session and remove temporary clone/migrated files (keep immutable backup)
    try {
      await adminCall('DELETE', `/fmi/admin/api/v2/user/auth/${encodeURIComponent(token)}`, bearerHeaders);
    } catch { /* best-effort logout */ }
    for (const p of [clonePath, migratedPath]) {
      try { if (existsSync(p)) unlinkSync(p); } catch { /* ignore */ }
    }
  }
}
