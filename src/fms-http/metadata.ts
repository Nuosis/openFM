// Official Claris FileMaker Server HTTPS metadata discovery & ReadSnapshot synthesis.
// Fetches schema from OData v4 ($metadata CSDL XML) and layouts/scripts from FileMaker Data API
// (/fmi/data/vLatest/databases/{db}/layouts & /scripts). Zero port-5003 wire traffic.
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { Schema, Table as SchemaTable, Field as SchemaField, TableOccurrence as SchemaTO, Layout as SchemaLayout, Script as SchemaScript } from '../../vendor/fmp12-reader/src/index.ts';
import type { SavedGlobals } from '../native/globals.ts';
import type { Presentation, RelationshipSupport } from '../native/layouts.ts';
import {
  SUPPORTED,
  type FieldBinding,
  type LayoutDesign,
  type LayoutSummary,
  type PresentationCatalog,
  type RenderModel,
  type RenderObject,
  type ThemePresentation,
  type ValueListDescriptor,
} from '../native/presentation-types.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import type { FieldDefinition, SecurityNodes } from '../native/snapshot.ts';
import type { Cancellation, Catalog, CatalogField, CatalogOccurrence, CatalogTable, Generation, NativeRecord, NativeType } from '../native/types.ts';
import { FmsHttpError } from './errors.ts';
import { withDataApiSession, type FmsRemoteRuntimeConfig } from './remote-runtime.ts';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_META_BYTES = 16 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function makePinnedLookup(resolvedIp: string | undefined): LookupFunction | undefined {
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

export async function fmsHttpsGet(params: {
  host: string;
  port?: number;
  resolvedIp?: string;
  baseUrlOverride?: string;
  path: string;
  headers?: Record<string, string>;
  ca?: string | Buffer;
  acceptUntrustedTls?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<{ status: number; bodyText: string; headers: http.IncomingHttpHeaders }> {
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
  const lookup = params.baseUrlOverride ? undefined : makePinnedLookup(params.resolvedIp);
  const fullPath = `${url.pathname.replace(/\/$/, '')}${params.path}`;
  const maxBytes = params.maxBytes ?? MAX_META_BYTES;
  const servername = isIP(params.host) === 0 ? params.host : undefined;

  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        hostname: url.hostname,
        port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
        method: 'GET',
        path: fullPath,
        headers: { Host: url.host, ...(params.headers ?? {}) },
        timeout: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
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
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total > maxBytes) {
            req.destroy(new FmsHttpError('resource-limit', 'FMS HTTPS metadata response exceeded limit'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new FmsHttpError('timeout', `FMS HTTPS GET ${params.path} timed out`)));
    req.on('error', (err) => {
      if (err instanceof FmsHttpError) { reject(err); return; }
      const msg = err instanceof Error ? err.message : String(err);
      if (/cert|tls|ssl|self[- ]signed|unable to verify/i.test(msg)) {
        reject(new FmsHttpError('tls-untrusted', `FMS TLS verification failed: ${msg}`));
        return;
      }
      reject(new FmsHttpError('fms-unreachable', `FMS HTTPS request failed: ${msg}`));
    });
    req.end();
  });
}

/** Map OData EDM type string to openFM NativeType. */
function edmToNativeType(edm: string): NativeType {
  switch (edm) {
    case 'Edm.String': return 'text';
    case 'Edm.Decimal':
    case 'Edm.Double':
    case 'Edm.Int32':
    case 'Edm.Int64':
    case 'Edm.Single':
    case 'Edm.Boolean': return 'number';
    case 'Edm.Date': return 'date';
    case 'Edm.TimeOfDay': return 'time';
    case 'Edm.DateTimeOffset': return 'timestamp';
    case 'Edm.Binary':
    case 'Edm.Stream': return 'container';
    default: return 'text';
  }
}

export interface ParsedODataTable {
  name: string;
  fields: Array<{
    name: string;
    type: NativeType;
    required: boolean;
    unique: boolean;
    indexed: boolean;
    global: boolean;
    readOnly: boolean;
  }>;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z0-9_.:-]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    out[m[1]] = unescapeXml(m[2]);
  }
  return out;
}

/** Parse OData v4 CSDL $metadata XML into tables and fields. */
export function parseODataCsdlMetadata(xml: string): ParsedODataTable[] {
  const tables: ParsedODataTable[] = [];
  const entityRe = /<EntityType\b([^>]*)>([\s\S]*?)<\/EntityType>/g;
  let em: RegExpExecArray | null;
  while ((em = entityRe.exec(xml)) !== null) {
    const eAttrs = parseAttrs(em[1]);
    const rawName = eAttrs.Name;
    if (!rawName) continue;
    // FMS OData emits `<EntityType Name="Customers_">` with `<EntitySet Name="Customers" EntityType="...Customers_"/>`
    const name = rawName.endsWith('_') ? rawName.slice(0, -1) : rawName;
    const body = em[2];

    const keyNames = new Set<string>();
    const keyRe = /<PropertyRef\b([^>]*)\/?>/g;
    let km: RegExpExecArray | null;
    while ((km = keyRe.exec(body)) !== null) {
      const ka = parseAttrs(km[1]);
      if (ka.Name) keyNames.add(ka.Name);
    }

    const fields: ParsedODataTable['fields'] = [];
    const propRe = /<Property\b([^>]*)(?:\/>|>([\s\S]*?)<\/Property>)/g;
    let pm: RegExpExecArray | null;
    while ((pm = propRe.exec(body)) !== null) {
      const pa = parseAttrs(pm[1]);
      const pBody = pm[2] ?? '';
      const fname = pa.Name;
      if (!fname || fname === 'ROWID' || fname === 'ROWMODID') continue;
      const type = edmToNativeType(pa.Type ?? 'Edm.String');
      const required = pa.Nullable === 'false';
      const unique = keyNames.has(fname) || /Term="[^"]*Unique"/i.test(pBody);
      const indexed = /Term="[^"]*Index"/i.test(pBody) || unique;
      const global = /Term="[^"]*Global"/i.test(pBody);
      const readOnly = /Term="[^"]*Calculation"/i.test(pBody) || /Term="[^"]*Permissions"[^>]*Read/i.test(pBody);
      fields.push({ name: fname, type, required, unique, indexed, global, readOnly });
    }
    tables.push({ name, fields });
  }
  return tables;
}

export interface RemoteLayoutInfo {
  name: string;
  table?: string;
  fields: Array<{ name: string; type: NativeType }>;
}

export interface RemoteScriptInfo {
  name: string;
}

function flattenDataApiLayouts(entries: unknown[]): string[] {
  const names: string[] = [];
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (Array.isArray(rec.folderLayoutNames)) {
      names.push(...flattenDataApiLayouts(rec.folderLayoutNames));
    } else if (typeof rec.name === 'string' && rec.name.trim()) {
      names.push(rec.name);
    }
  }
  return names;
}

function flattenDataApiScripts(entries: unknown[]): string[] {
  const names: string[] = [];
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (Array.isArray(rec.folderScriptNames)) {
      names.push(...flattenDataApiScripts(rec.folderScriptNames));
    } else if (typeof rec.name === 'string' && rec.name.trim()) {
      names.push(rec.name);
    }
  }
  return names;
}

function dataApiResultType(raw: unknown): NativeType {
  switch (String(raw ?? '').toLowerCase()) {
    case 'number': return 'number';
    case 'date': return 'date';
    case 'time': return 'time';
    case 'timestamp': return 'timestamp';
    case 'container': return 'container';
    default: return 'text';
  }
}

export interface FmsHttpMetadataBundle {
  tables: ParsedODataTable[];
  layouts: RemoteLayoutInfo[];
  scripts: RemoteScriptInfo[];
  hasDataApi: boolean;
  hasOData: boolean;
}

/** Discover schema, layouts, and scripts from official Claris FMS Data API + OData v4 endpoints. */
export async function fetchRemoteHttpMetadata(cfg: FmsRemoteRuntimeConfig): Promise<FmsHttpMetadataBundle> {
  const dbName = cfg.database.replace(/\.fmp12$/i, '');
  let tables: ParsedODataTable[] = [];
  const layouts: RemoteLayoutInfo[] = [];
  const scripts: RemoteScriptInfo[] = [];
  let hasDataApi = false;
  let hasOData = false;
  let lastAuthErr: unknown;

  // 1. OData v4 $metadata (official schema discovery)
  try {
    const basic = Buffer.from(`${cfg.account}:${cfg.password}`, 'utf8').toString('base64');
    const res = await fmsHttpsGet({
      host: cfg.host,
      port: cfg.httpsPort,
      resolvedIp: cfg.resolvedIp,
      baseUrlOverride: cfg.baseUrlOverride,
      path: `/fmi/odata/v4/${encodeURIComponent(dbName)}/$metadata`,
      headers: {
        Authorization: ['Basic', basic].join(' '),
        Accept: 'application/xml, text/xml',
      },
      ca: cfg.ca,
      acceptUntrustedTls: cfg.acceptUntrustedTls,
      timeoutMs: cfg.timeoutMs,
    });
    if (res.status >= 200 && res.status < 300 && res.bodyText.includes('<EntityType')) {
      tables = parseODataCsdlMetadata(res.bodyText);
      hasOData = true;
    } else if (res.status === 401 || res.status === 403) {
      lastAuthErr = new FmsHttpError('sign-in-failed', `FMS OData denied (${res.status})`);
    }
  } catch (e) {
    lastAuthErr = e;
  }

  // 2. Data API layouts + layout metadata + scripts (official client/script discovery)
  try {
    await withDataApiSession(cfg, async (session) => {
      hasDataApi = true;
      const layReply = await session.call('GET', '/layouts');
      const layBody = layReply.body as { response?: { layouts?: unknown[] } } | undefined;
      const rawLayouts = Array.isArray(layBody?.response?.layouts) ? layBody!.response!.layouts : [];
      const layNames = flattenDataApiLayouts(rawLayouts).slice(0, 64);

      for (const layName of layNames) {
        try {
          const metaReply = await session.call('GET', `/layouts/${encodeURIComponent(layName)}`);
          const metaBody = metaReply.body as { response?: { fieldMetaData?: unknown[] } } | undefined;
          const fieldMeta = Array.isArray(metaBody?.response?.fieldMetaData) ? metaBody!.response!.fieldMetaData : [];
          const fields: Array<{ name: string; type: NativeType }> = [];
          for (const fm of fieldMeta) {
            if (!fm || typeof fm !== 'object') continue;
            const rec = fm as Record<string, unknown>;
            const name = typeof rec.name === 'string' ? rec.name : '';
            if (!name || name.includes('::')) continue;
            fields.push({ name, type: dataApiResultType(rec.result) });
          }
          layouts.push({ name: layName, fields });
        } catch {
          layouts.push({ name: layName, fields: [] });
        }
      }

      try {
        const scrReply = await session.call('GET', '/scripts');
        const scrBody = scrReply.body as { response?: { scripts?: unknown[] } } | undefined;
        const rawScripts = Array.isArray(scrBody?.response?.scripts) ? scrBody!.response!.scripts : [];
        for (const name of flattenDataApiScripts(rawScripts)) {
          scripts.push({ name });
        }
      } catch {
        // scripts list optional
      }
    });
  } catch (e) {
    if (!hasOData) {
      throw e;
    }
  }

  if (!hasOData && !hasDataApi) {
    throw lastAuthErr instanceof Error
      ? lastAuthErr
      : new FmsHttpError('sign-in-failed', 'Could not authenticate to FileMaker Server via Data API or OData v4');
  }

  // If OData was unavailable (e.g. only fmrest enabled), synthesize tables from Data API layouts
  if (tables.length === 0 && layouts.length > 0) {
    const byName = new Map<string, ParsedODataTable>();
    for (const lay of layouts) {
      const tname = lay.table ?? lay.name;
      const existing = byName.get(tname) ?? { name: tname, fields: [] };
      const seen = new Set(existing.fields.map((f) => f.name));
      for (const f of lay.fields) {
        if (!seen.has(f.name)) {
          seen.add(f.name);
          existing.fields.push({
            name: f.name,
            type: f.type,
            required: false,
            unique: false,
            indexed: false,
            global: false,
            readOnly: false,
          });
        }
      }
      byName.set(tname, existing);
    }
    tables = [...byName.values()];
  }

  return { tables, layouts, scripts, hasDataApi, hasOData };
}

/** ReadSnapshot synthesized strictly from official FMS Data API + OData v4 metadata (zero port-5003). */
export class FmsHttpSnapshot implements ReadSnapshot {
  readonly database: string;
  readonly generation: Generation;
  readonly isRemoteHttp = true as const;
  private retired = false;
  private readonly _catalog: Catalog;
  private readonly _schema: Schema;
  private readonly _presentation: Presentation;
  private readonly _fieldDefs = new Map<number, Map<number, FieldDefinition>>();

  constructor(database: string, seq: number, bundle: FmsHttpMetadataBundle) {
    this.database = database;
    this.generation = { seq, stamp: `fms-http:${seq}` };

    const catalogTables: CatalogTable[] = [];
    const catalogOccs: CatalogOccurrence[] = [];
    const schemaTables: SchemaTable[] = [];
    const schemaOccs: SchemaTO[] = [];
    const tableByName = new Map<string, CatalogTable>();

    bundle.tables.forEach((t, ti) => {
      const tid = 130 + ti;
      const fields: CatalogField[] = t.fields.map((f, fi) => ({
        id: fi + 1,
        name: f.name,
        type: f.type,
        kind: f.readOnly ? 'calculation' : 'normal',
        repetitions: 1,
        global: f.global,
        stored: true,
        read: { supported: true },
        indexed: f.indexed,
        required: f.required,
        unique: f.unique,
        alwaysValidate: f.required || f.unique,
        keyCandidate: !f.global && f.unique && f.required,
      }));
      const ct: CatalogTable = { id: tid, name: t.name, fields };
      catalogTables.push(ct);
      tableByName.set(t.name.toLowerCase(), ct);
      catalogOccs.push({ id: tid, name: t.name, tableId: tid, local: true });
      schemaTables.push({
        id: tid,
        name: t.name,
        fields: fields.map((f): SchemaField => ({
          id: f.id,
          name: f.name,
          type: f.type === 'unknown' ? 'text' : f.type,
          kind: f.kind === 'unknown' ? 'normal' : f.kind,
          repetitions: 1,
          global: f.global,
        })),
      });
      schemaOccs.push({ id: tid, name: t.name, baseTableId: tid });
    });

    const layoutSummaries: LayoutSummary[] = [];
    const layoutDesigns = new Map<number, LayoutDesign>();
    const schemaLayouts: SchemaLayout[] = [];

    const sourceLayouts: RemoteLayoutInfo[] = bundle.layouts.length > 0
      ? bundle.layouts
      : catalogTables.map((t) => ({
          name: t.name,
          table: t.name,
          fields: t.fields.map((f) => ({ name: f.name, type: f.type })),
        }));

    sourceLayouts.forEach((lay, li) => {
      const lid = li + 1;
      let matchedTable: CatalogTable | undefined =
        (lay.table ? tableByName.get(lay.table.toLowerCase()) : undefined) ??
        tableByName.get(lay.name.toLowerCase());
      if (!matchedTable && lay.fields.length > 0) {
        const layFieldSet = lay.fields.map((f) => f.name.toLowerCase());
        const candidates = catalogTables.filter((t) => {
          const tFields = new Set(t.fields.map((f) => f.name.toLowerCase()));
          return layFieldSet.every((fn) => tFields.has(fn));
        });
        if (candidates.length === 1) matchedTable = candidates[0];
      }
      const occId = matchedTable?.id;
      const tableId = matchedTable?.id;

      const summary: LayoutSummary = {
        id: lid,
        name: lay.name,
        ...(occId !== undefined ? { occurrenceId: occId, tableId } : {}),
        view: 'table',
        capability: occId !== undefined ? SUPPORTED : { status: 'unsupported', reason: 'layout-table-unknown' },
      };
      layoutSummaries.push(summary);
      schemaLayouts.push({
        id: lid,
        name: lay.name,
        labels: [],
        ...(occId !== undefined ? { tableOccurrenceId: occId } : {}),
      });

      const objects: RenderObject[] = [];
      let y = 16;
      if (matchedTable && occId !== undefined) {
        const displayFields = lay.fields.length > 0
          ? lay.fields
          : matchedTable.fields.map((f) => ({ name: f.name, type: f.type }));
        displayFields.forEach((lf, fi) => {
          const mf = matchedTable.fields.find((f) => f.name.toLowerCase() === lf.name.toLowerCase());
          if (!mf) return;
          const binding: FieldBinding = {
            occurrenceId: occId,
            fieldId: mf.id,
            repetition: 1,
            repetitions: 1,
            tableId: matchedTable.id,
            path: [],
            evaluation: mf.global ? 'global' : 'stored',
            capability: SUPPORTED,
          };
          objects.push({
            id: fi + 1,
            kind: 'field',
            bounds: { left: 16, top: y, right: 320, bottom: y + 26 },
            anchors: { left: true, top: true, right: false, bottom: false },
            binding,
            display: 'edit',
            entry: mf.kind === 'calculation' ? 'calculation' : 'edit',
            hide: { kind: 'none' },
            conditionalRules: 0,
            triggers: false,
            capability: SUPPORTED,
          });
          y += 34;
        });
      }

      const render: RenderModel = {
        layoutId: lid,
        name: lay.name,
        ...(occId !== undefined ? { occurrenceId: occId, tableId } : {}),
        view: 'table',
        viewsAllowed: ['form', 'list', 'table'],
        width: 1024,
        parts: [{ kind: 'body', kindId: 4, top: 0, height: Math.max(300, y + 24), capability: SUPPORTED }],
        objects,
        layoutTriggers: [],
        portals: [],
        valueListIds: [],
        capability: summary.capability,
      };
      layoutDesigns.set(lid, { render, formulas: new Map(), conditions: new Map() });
    });

    const schemaScripts: SchemaScript[] = bundle.scripts.map((s, idx) => ({
      id: idx + 1,
      name: s.name,
      steps: [],
    }));

    this._catalog = {
      tables: catalogTables,
      occurrences: catalogOccs,
      relationships: [],
      dateOrder: 'MDY',
    };

    this._schema = {
      header: { format: 'HBAM7', encrypted: false, versionNum: 12, versionDate: 'fms-http', creator: 'FileMaker Server HTTPS' },
      tables: schemaTables,
      tableOccurrences: schemaOccs,
      relationships: [],
      layouts: schemaLayouts,
      scripts: schemaScripts,
      valueLists: [],
      customFunctions: [],
    };

    const presCatalog: PresentationCatalog = {
      layouts: layoutSummaries,
      valueLists: [],
      themes: [],
    };

    const relMap = new Map<number, RelationshipSupport>();
    this._presentation = {
      relationships: relMap,
      catalog: () => presCatalog,
      design: (layoutId: number) => layoutDesigns.get(layoutId),
      valueList: (_id: number): ValueListDescriptor | undefined => undefined,
      themePresentation: (_themeId: number): ThemePresentation | undefined => undefined,
      buttonParameter: () => undefined,
    } as unknown as Presentation;
  }

  get isRetired(): boolean { return this.retired; }
  catalog(): Catalog { return this._catalog; }
  presentation(_cancel?: Cancellation): Presentation { return this._presentation; }
  savedGlobals(): SavedGlobals { return { values: new Map() }; }
  fieldDefinitions(): Map<number, Map<number, FieldDefinition>> { return this._fieldDefs; }
  designSchema(): Schema { return this._schema; }
  security(): SecurityNodes { return {}; }
  table(tableId: number): CatalogTable {
    const t = this._catalog.tables.find((x) => x.id === tableId);
    if (!t) throw new FmsHttpError('file-not-found', `Table ${tableId} not found in remote schema`);
    return t;
  }
  *scan(_tableId: number, _cancel: Cancellation): Generator<NativeRecord> { /* served via remote-read.ts */ }
  *scanText(_tableId: number, _cancel: Cancellation): Generator<{ id: number; values: Map<number, string[]> }> { /* served via remote-read.ts */ }
  record(_tableId: number, _id: number, _cancel: Cancellation): NativeRecord | undefined { return undefined; }
  /** Always route record reads through official Data API / OData v4 paging (remote-read.ts). */
  isTableOversized(_tableId: number): boolean { return true; }
  lease(): () => void { return () => {}; }
  retire(): void { this.retired = true; }
}
