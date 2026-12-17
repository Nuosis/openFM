// Remote FileMaker Server design writes over Claris's official OData v4 Schema DDL API
// (/fmi/odata/v4/{db}/FileMaker_Tables & FileMaker_Indexes).
// Zero port-5003 binary wire traffic. Operations not supported live by FMS OData DDL (scripts,
// layouts, relationships, security) fail cleanly with HTTP 501 `remote-design-unsupported-live`.
import type { Binding } from '../auth/sessions.ts';
import { ClientError, unsupported } from '../client-api/errors.ts';
import type { DesignOperation, DesignOperationResult } from '../native/design-write.ts';
import type { FmsHttpSource } from './http-source.ts';
import { FmsODataDdlClient, toODataFieldType, type ODataDdlTarget, type ODataFieldDef } from './odata-ddl.ts';

export interface RemoteHttpDesignWriteResult {
  readonly database: string;
  readonly generation: number;
  readonly previousGeneration: number;
  readonly transactionId: string;
  readonly replayed: boolean;
  readonly results: readonly DesignOperationResult[];
  readonly handles: Readonly<Record<string, number>>;
}

const SUPPORTED_LIVE_OPS = new Set<string>(['add_table', 'add_field', 'delete_table', 'delete_field']);

function mapFieldType(raw: unknown): 'text' | 'number' | 'date' | 'time' | 'timestamp' | 'container' {
  switch (raw) {
    case 'number':
    case 'date':
    case 'time':
    case 'timestamp':
    case 'container':
      return raw;
    default:
      return 'text';
  }
}

export async function executeRemoteHttpDesignWrite(
  fmsHttp: FmsHttpSource,
  binding: Binding,
  operations: readonly DesignOperation[],
  opts: { readonly transactionId: string; readonly expectedGeneration?: number; readonly dryRun?: boolean },
): Promise<RemoteHttpDesignWriteResult> {
  const unsupportedOps = operations.filter((o) => !SUPPORTED_LIVE_OPS.has(o.op));
  if (unsupportedOps.length > 0) {
    const names = [...new Set(unsupportedOps.map((o) => o.op))].join(', ');
    throw unsupported(
      'remote-design-unsupported-live',
      `Remote FileMaker Server official HTTPS APIs support live schema DDL (add_table, add_field, delete_table, delete_field) via OData v4, but do not expose a live API for: ${names}. Use a local or openFM-hosted .fmp12 file for live script/layout/relationship authoring.`,
    );
  }

  const rtCfg = fmsHttp.getRuntimeConfig(binding);
  const lease = fmsHttp.acquire(binding);
  if (!rtCfg || !lease) {
    throw new ClientError(409, 'stale-session', 'Remote FileMaker Server session is disconnected or expired');
  }
  const previousGeneration = lease.snapshot.generation.seq;
  if (opts.expectedGeneration !== undefined && opts.expectedGeneration !== previousGeneration) {
    lease.release();
    throw new ClientError(409, 'stale-generation', `Expected generation ${opts.expectedGeneration}, current is ${previousGeneration}`);
  }

  const catalog = lease.snapshot.catalog();
  lease.release();

  const ddlTarget: ODataDdlTarget = {
    host: rtCfg.host,
    httpsPort: rtCfg.httpsPort,
    database: rtCfg.database,
    account: rtCfg.account,
    password: rtCfg.password,
    acceptUntrustedTls: rtCfg.acceptUntrustedTls,
    baseUrlOverride: rtCfg.baseUrlOverride,
  };

  if (opts.dryRun) {
    return {
      database: binding.database,
      generation: previousGeneration,
      previousGeneration,
      transactionId: opts.transactionId,
      replayed: false,
      results: operations.map((op) => ({ op: op.op, id: 0, name: 'name' in op && typeof op.name === 'string' ? op.name : '' }) as DesignOperationResult),
      handles: {},
    };
  }

  const ddl = new FmsODataDdlClient(fmsHttp.fmsConfig);
  const tableIdToName = new Map<number, string>(catalog.tables.map((t) => [t.id, t.name]));
  const handleToTableName = new Map<string, string>();
  const handleToFieldRef = new Map<string, { tableName: string; fieldName: string }>();
  const pendingResults: Array<{ op: string; tableName: string; fieldName?: string; handle?: string; priorId?: number }> = [];

  const resolveTableName = (ref: { table?: string; tableId?: number | string; tableHandle?: string }): string | undefined => {
    if (typeof ref.table === 'string' && ref.table.trim()) return ref.table.trim();
    if (typeof ref.tableHandle === 'string' && handleToTableName.has(ref.tableHandle)) return handleToTableName.get(ref.tableHandle);
    if (typeof ref.tableId === 'string') {
      const h = ref.tableId.startsWith('$') ? ref.tableId.slice(1) : ref.tableId;
      if (handleToTableName.has(h)) return handleToTableName.get(h);
      if (handleToTableName.has(ref.tableId)) return handleToTableName.get(ref.tableId);
    }
    if (typeof ref.tableId === 'number') return tableIdToName.get(ref.tableId);
    return undefined;
  };

  for (const op of operations) {
    if (op.op === 'add_table') {
      const top = op as {
        name: string;
        handle?: string;
        fields?: Array<{ name: string; handle?: string; type?: string; required?: boolean; unique?: boolean; global?: boolean; repetitions?: number }>;
      };
      const name = String(top.name);
      const initialFields: ODataFieldDef[] =
        Array.isArray(top.fields) && top.fields.length > 0
          ? top.fields.map((f) => {
              if (f.handle) handleToFieldRef.set(f.handle, { tableName: name, fieldName: String(f.name) });
              return {
                name: String(f.name),
                type: toODataFieldType(mapFieldType(f.type)),
                ...(f.required ? { nullable: false } : {}),
                ...(f.unique ? { unique: true } : {}),
                ...(f.global ? { global: true } : {}),
                ...(typeof f.repetitions === 'number' && f.repetitions > 1 ? { repetitions: f.repetitions } : {}),
              };
            })
          : [{ name: 'PrimaryKey', type: 'varchar', primary: true }];
      await ddl.createTable(ddlTarget, name, initialFields);
      if (top.handle) handleToTableName.set(top.handle, name);
      pendingResults.push({ op: 'add_table', tableName: name, handle: top.handle });
    } else if (op.op === 'add_field') {
      const fop = op as {
        tableId?: number | string;
        tableHandle?: string;
        table?: string;
        handle?: string;
        name: string;
        type?: string;
        required?: boolean;
        unique?: boolean;
        global?: boolean;
        repetitions?: number;
      };
      const tableName = resolveTableName(fop);
      if (!tableName) {
        throw new ClientError(400, 'invalid-request', `add_field requires a known table, tableId, or tableHandle`);
      }
      const def: ODataFieldDef = {
        name: fop.name,
        type: toODataFieldType(mapFieldType(fop.type)),
        ...(fop.required ? { nullable: false } : {}),
        ...(fop.unique ? { unique: true } : {}),
        ...(fop.global ? { global: true } : {}),
        ...(typeof fop.repetitions === 'number' && fop.repetitions > 1 ? { repetitions: fop.repetitions } : {}),
      };
      await ddl.addFields(ddlTarget, tableName, [def]);
      if (fop.handle) handleToFieldRef.set(fop.handle, { tableName, fieldName: fop.name });
      pendingResults.push({ op: 'add_field', tableName, fieldName: fop.name, handle: fop.handle });
    } else if (op.op === 'delete_table') {
      const dop = op as { tableId?: number | string; tableHandle?: string; name?: string };
      const tableName = dop.name ?? resolveTableName(dop);
      if (!tableName) throw new ClientError(400, 'invalid-request', 'delete_table requires a known table name, tableId, or tableHandle');
      await ddl.deleteTable(ddlTarget, tableName);
      pendingResults.push({ op: 'delete_table', tableName, priorId: typeof dop.tableId === 'number' ? dop.tableId : 0 });
    } else if (op.op === 'delete_field') {
      const dop = op as {
        tableId?: number | string;
        tableHandle?: string;
        table?: string;
        fieldId?: number | string;
        fieldHandle?: string;
        name?: string;
      };
      const rawFieldHandle =
        typeof dop.fieldHandle === 'string'
          ? dop.fieldHandle
          : typeof dop.fieldId === 'string'
            ? (dop.fieldId.startsWith('$') ? dop.fieldId.slice(1) : dop.fieldId)
            : undefined;
      const handledRef = rawFieldHandle
        ? (handleToFieldRef.get(rawFieldHandle) ?? (typeof dop.fieldId === 'string' ? handleToFieldRef.get(dop.fieldId) : undefined))
        : undefined;
      const tableName = resolveTableName(dop) ?? handledRef?.tableName;
      const tbl = catalog.tables.find((t) => t.name === tableName || t.id === dop.tableId);
      const fieldName = dop.name ?? handledRef?.fieldName ?? (typeof dop.fieldId === 'number' ? tbl?.fields.find((f) => f.id === dop.fieldId)?.name : undefined);
      if (!tableName || !fieldName) {
        throw new ClientError(400, 'invalid-request', 'delete_field requires known table and field names/IDs/handles');
      }
      await ddl.deleteField(ddlTarget, tableName, fieldName);
      pendingResults.push({ op: 'delete_field', tableName, fieldName, priorId: typeof dop.fieldId === 'number' ? dop.fieldId : 0 });
    }
  }

  const refreshed = await fmsHttp.refreshBindingSnapshot(binding);
  const freshTables = refreshed.catalog().tables;
  const handles: Record<string, number> = {};
  const results: DesignOperationResult[] = pendingResults.map((pr) => {
    const tbl = freshTables.find((t) => t.name.toLowerCase() === pr.tableName.toLowerCase());
    if (pr.op === 'add_table') {
      const id = tbl?.id ?? 0;
      if (pr.handle && id > 0) handles[pr.handle] = id;
      return { op: 'add_table', id, name: pr.tableName } as DesignOperationResult;
    }
    if (pr.op === 'add_field') {
      const fld = tbl?.fields.find((f) => f.name.toLowerCase() === (pr.fieldName ?? '').toLowerCase());
      const id = fld?.id ?? 0;
      if (pr.handle && id > 0) handles[pr.handle] = id;
      return { op: 'add_field', tableId: tbl?.id ?? 0, id, name: pr.fieldName ?? '' } as DesignOperationResult;
    }
    return { op: pr.op, id: pr.priorId ?? 0, name: pr.fieldName ?? pr.tableName } as DesignOperationResult;
  });
  for (const [h, ref] of handleToFieldRef) {
    if (handles[h] === undefined) {
      const tbl = freshTables.find((t) => t.name.toLowerCase() === ref.tableName.toLowerCase());
      const fld = tbl?.fields.find((f) => f.name.toLowerCase() === ref.fieldName.toLowerCase());
      if (fld) handles[h] = fld.id;
    }
  }

  return {
    database: binding.database,
    generation: refreshed.generation.seq,
    previousGeneration,
    transactionId: opts.transactionId,
    replayed: false,
    results,
    handles,
  };
}
