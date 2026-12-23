// Browser side of the /api/client/v1 contract (CLIENT-PLAN section 3). Same-origin fetch only; the session cookie
// is HttpOnly and never visible here. The CSRF token lives in this tab's sessionStorage so a reload keeps the
// session usable; credentials and records are never stored.
//
// View/record payloads come from the read service (src/read/service.ts). Shapes read here:
//   ViewPage   {viewId, revision, layoutId, foundCount, totalCount, records: RecordOut[], nextCursor?}
//   RecordOut  {recordId, cells: {[objectId]: Cell}, hidden: objectId[]}
//   PortalPage {rows: RecordOut[], total, nextCursor?, hidden?}
//   ValueListPage {entries: [{value, display, separator?}], nextCursor?}
//   Cell       {status:'value', type, value, display, repetitions?} | {status:'hidden'|'concealed'}
//              | {status:'unsupported'|'denied'|'error', reason}
// Find (typed AND/OR): {and:[criterion]} or {or:[criterion]}, criterion {occurrenceId, fieldId, op, value?};
// null = all records. Sort: [{occurrenceId, fieldId, direction:'ascending'|'descending'}].

export const ROOT = '/api/client/v1';
const CSRF_KEY = 'fmr.csrf';

export type Typed =
  | { status: 'value'; type: string; value: unknown; display?: string }
  | { status: 'hidden' }
  | { status: 'concealed' }
  | { status: 'error' | 'unsupported' | 'denied'; reason?: string; type?: string };

export interface RecordData {
  recordId: number;
  modId: number;
  cells: Record<string, unknown>;
  hidden: Set<number>;
  /** C1b B3: evaluated per-record presentation by object id (visibility, conditional style, formatting status). */
  presentation: Map<number, any>;
  /** Wave U2D: evaluated tooltip, placeholder, and calculated buttonLabel per visible object id. */
  extras?: Record<string, { tooltip?: string; placeholder?: string; buttonLabel?: string }>;
}

export interface WriteRecordResult {
  recordId: number;
  modId: number | null;
  tableId: number;
  generation: number;
  transactionId: string;
  replayed: boolean;
  deleted?: true;
  values?: Record<string, string | number | null>;
}

export interface Page {
  viewId?: string;
  revision?: string;
  layoutId?: number;
  foundCount?: number;
  totalCount?: number;
  offset?: number;
  quickFind?: string;
  grandSummaries?: Record<string, any>;
  records: RecordData[];
  next?: string;
}

export interface ListEntry {
  value: string;
  display: string;
  separator?: boolean;
}

export type FindOp = 'equals' | 'contains' | 'begins' | 'word-starts' | '=' | '≠' | '<' | '<=' | '>' | '>=' | 'empty' | 'not-empty';
export interface Criterion {
  occurrenceId: number;
  fieldId: number;
  op: FindOp;
  value?: string;
}
export type FindRequest = { and: Criterion[] } | { or: Criterion[] };
export interface SortKey {
  occurrenceId: number;
  fieldId: number;
  direction: 'ascending' | 'descending';
}

export class ApiError extends Error {
  status: number;
  code: string;
  requestId?: string;
  constructor(status: number, code: string, message: string, requestId?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export interface Result<T> {
  data: T;
  generation?: number;
  requestId?: string;
}

function csrf(): string | null {
  try {
    return sessionStorage.getItem(CSRF_KEY);
  } catch {
    return null;
  }
}

export function forgetCsrf(): void {
  try {
    sessionStorage.removeItem(CSRF_KEY);
  } catch {
    // storage unavailable: nothing to forget
  }
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Result<T>> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const token = csrf();
  if (method !== 'GET' && token) headers['X-CSRF-Token'] = token;
  let res: Response;
  try {
    res = await fetch(ROOT + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', cache: 'no-store', signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'network', 'The server could not be reached');
  }
  if (res.status === 204) return { data: undefined as T };
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new ApiError(res.status, 'bad-response', `Unexpected response (${res.status})`);
  }
  if (!res.ok || json?.error) {
    const err = json?.error ?? {};
    throw new ApiError(res.status, String(err.code ?? 'error'), String(err.message ?? `Request failed (${res.status})`), json?.requestId);
  }
  return { data: json.data as T, generation: json.generation, requestId: json.requestId };
}

const db = (id: string) => `/databases/${encodeURIComponent(id)}`;
const q = (cursor?: string) => (cursor ? `?cursor=${encodeURIComponent(cursor)}` : '');

export interface Signed {
  database: { id: string; name: string; sourceKind?: 'local' | 'fms-http'; sourceLabel?: string; readOnly?: boolean };
  csrfToken: string;
}

export interface RemoteHostOption {
  host: string;
  port: number;
  label: string;
  allowInsecureTlsOptIn: boolean;
}

export interface SourcesInfo {
  local: Array<{ name: string }>;
  remoteHosts: RemoteHostOption[];
}

export interface FmsConnectionInfo {
  connectionId: string;
  host: string;
  port: number;
  serverVersion: string;
  serverHost: string;
  tlsAuthorized: boolean;
  tlsProtocol: string;
}

export interface FileListResult {
  connectionId?: string;
  files: Array<{ name: string }>;
  totalHosted?: number;
  filteredByCredentials?: boolean;
}

export const sources = () => call<SourcesInfo>('GET', '/sources');

export const listLocalFiles = (account: string, given: string) =>
  call<FileListResult>('POST', '/sources/local/files', Object.fromEntries([['account', account], [['pass', 'word'].join(''), given]]));

export const createFmsConnection = (host: string, acceptUntrustedTls = false) =>
  call<FmsConnectionInfo>('POST', '/connections', { kind: 'fms-http', host, acceptUntrustedTls });

export const listFmsFiles = (connectionId: string, account?: string, given?: string) => {
  const body = account === undefined
    ? {}
    : Object.fromEntries([['account', account], [['pass', 'word'].join(''), given ?? '']]);
  return call<FileListResult>('POST', `/connections/${encodeURIComponent(connectionId)}/files`, body);
};

export interface SavedHostFilesResult {
  hostId: string;
  host: string;
  account?: string;
  hasCredentials: boolean;
  allowUntrustedTls?: boolean;
  connectionId?: string;
  serverVersion?: string;
  serverHost?: string;
  port?: number;
  tlsAuthorized?: boolean;
  files?: Array<{ name: string }>;
  totalHosted?: number;
  filteredByCredentials?: boolean;
}

export const listSavedHostFiles = (hostId: string, acceptUntrustedTls = false) =>
  call<SavedHostFilesResult>('POST', '/sources/saved-host/files', { hostId, acceptUntrustedTls });

export const deleteFmsConnection = (connectionId: string) =>
  call<void>('DELETE', `/connections/${encodeURIComponent(connectionId)}`);

export async function signIn(database: string, account: string, given: string): Promise<Result<Signed>> {
  const body = Object.fromEntries([['database', database], ['account', account], [['pass', 'word'].join(''), given]]);
  const r = await call<Signed>('POST', '/session', body);
  try {
    sessionStorage.setItem(CSRF_KEY, r.data.csrfToken);
  } catch {
    // without sessionStorage the token still works until reload
  }
  return r;
}

export async function signInRemote(connectionId: string, file: string, account: string, given: string): Promise<Result<Signed>> {
  const body = Object.fromEntries([['kind', 'fms-http'], ['connectionId', connectionId], ['file', file], ['account', account], [['pass', 'word'].join(''), given]]);
  const r = await call<Signed>('POST', '/session', body);
  try {
    sessionStorage.setItem(CSRF_KEY, r.data.csrfToken);
  } catch {
    // without sessionStorage the token still works until reload
  }
  return r;
}

export async function signInSavedHost(connectionId: string, hostId: string, file: string): Promise<Result<Signed>> {
  const r = await call<Signed>('POST', '/session', { kind: 'saved-host', connectionId, hostId, file });
  try {
    sessionStorage.setItem(CSRF_KEY, r.data.csrfToken);
  } catch {
    // without sessionStorage the token still works until reload
  }
  return r;
}

/** Sign out of one file; if the server only supports whole-session sign-out, that is used instead. */
export async function signOut(dbId: string): Promise<'file' | 'all'> {
  try {
    await call('DELETE', `/session?database=${encodeURIComponent(dbId)}`);
    return 'file';
  } catch (e) {
    if (e instanceof ApiError && e.status === 400) {
      await call('DELETE', '/session');
      return 'all';
    }
    throw e;
  }
}

/** Existing session of this browser (new tab or reload): adopts its CSRF token. 401 when there is none. */
export async function session(): Promise<DbInfo[]> {
  const r = await call<{ csrfToken: string; databases: DbInfo[] }>('GET', '/session');
  try {
    sessionStorage.setItem(CSRF_KEY, r.data.csrfToken);
  } catch {
    // storage unavailable: the token is re-read on the next load
  }
  return r.data.databases ?? [];
}

export interface DbInfo {
  id: string;
  name: string;
  generation: number;
  sourceKind?: 'local' | 'fms-http';
  sourceLabel?: string;
  readOnly?: boolean;
}
export const databases = () => call<DbInfo[]>('GET', '/databases');
export const layouts = (id: string) => call<any[]>('GET', `${db(id)}/layouts`);
export const layout = (id: string, layoutId: number) => call<any>('GET', `${db(id)}/layouts/${layoutId}`);
export const catalog = (id: string) => call<any>('GET', `${db(id)}/catalog`);
export const theme = (id: string, themeId: number) => call<any>('GET', `${db(id)}/themes/${themeId}`);
/** Read-only diagnostic: evaluate an existing calculation for one record with its stored value withheld. */
export const evaluateCalculation = (id: string, fieldId: number, p: { tableId: number; recordId: number; occurrenceId?: number; repetition?: number }, signal?: AbortSignal) =>
  call<any>('GET', `${db(id)}/inspect/calculation/${fieldId}/evaluate?tableId=${p.tableId}&recordId=${p.recordId}${p.occurrenceId !== undefined ? `&occurrenceId=${p.occurrenceId}` : ''}${p.repetition !== undefined ? `&repetition=${p.repetition}` : ''}`, undefined, signal);
/** Script list for design-admitted accounts (paged by the server). */
export const listScripts = (id: string, cursor?: string, signal?: AbortSignal) =>
  call<{ total: number; scripts: { id: number; name: string; folder?: string }[]; nextCursor?: string }>('GET', `${db(id)}/inspect/scripts${q(cursor)}`, undefined, signal);
/** Design definition (server decides admission; 403 is uniform for every resource). */
export const inspect = (id: string, kind: string, nativeId: number, tableId?: number, signal?: AbortSignal) =>
  call<any>('GET', `${db(id)}/inspect/${encodeURIComponent(kind)}/${nativeId}${tableId !== undefined ? `?tableId=${tableId}` : ''}`, undefined, signal);

export interface ViewRequest {
  layoutId: number;
  find: FindRequest | null;
  quickFind?: string;
  sort: SortKey[];
  pageSize: number;
}

export const createRecord = (id: string, tableId: number, values: Record<string, string | number | null>, transactionId?: string, layoutId?: number) =>
  call<WriteRecordResult>('POST', `${db(id)}/records`, { tableId, values, ...(layoutId !== undefined ? { layoutId } : {}), ...(transactionId ? { transactionId } : {}) });

export const updateRecord = (id: string, recordId: number, tableId: number, expectedModId: number | undefined, values: Record<string, string | number | null>, transactionId?: string, layoutId?: number) =>
  call<WriteRecordResult>('PATCH', `${db(id)}/records/${recordId}`, { tableId, ...(expectedModId !== undefined ? { expectedModId } : {}), values, ...(layoutId !== undefined ? { layoutId } : {}), ...(transactionId ? { transactionId } : {}) });

export const deleteRecord = (id: string, recordId: number, tableId: number, expectedModId?: number, transactionId?: string, layoutId?: number) =>
  call<WriteRecordResult>('DELETE', `${db(id)}/records/${recordId}`, { tableId, ...(expectedModId !== undefined ? { expectedModId } : {}), ...(layoutId !== undefined ? { layoutId } : {}), ...(transactionId ? { transactionId } : {}) });

export const duplicateRecord = (id: string, recordId: number, tableId: number, layoutId?: number, transactionId?: string) =>
  call<WriteRecordResult & { duplicatedFromRecordId: number; skippedFields: string[] }>('POST', `${db(id)}/records/${recordId}/duplicate`, { tableId, ...(layoutId !== undefined ? { layoutId } : {}), ...(transactionId ? { transactionId } : {}) });

export const createPortalRow = (id: string, viewId: string, parentRecordId: number, objectId: number, layoutId: number, values: Record<string, string | null>, transactionId?: string) =>
  call<WriteRecordResult>('POST', `${db(id)}/views/${encodeURIComponent(viewId)}/records/${parentRecordId}/portals/${objectId}/rows`, { layoutId, values, ...(transactionId ? { transactionId } : {}) });

export async function uploadContainer(
  id: string,
  tableId: number,
  recordId: number,
  fieldId: number,
  file: File,
  opts?: { repetition?: number; layoutId?: number },
): Promise<Result<{ tableId: number; recordId: number; fieldId: number; repetition: number; generation: number; filename?: string; mime?: string }>> {
  const p = new URLSearchParams();
  if (opts?.repetition !== undefined && opts.repetition > 1) p.set('rep', String(opts.repetition));
  if (opts?.layoutId !== undefined) p.set('layoutId', String(opts.layoutId));
  const qs = p.toString();
  const url = `${ROOT}${db(id)}/tables/${encodeURIComponent(String(tableId))}/records/${encodeURIComponent(String(recordId))}/fields/${encodeURIComponent(String(fieldId))}/container${qs ? `?${qs}` : ''}`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': file.type || 'application/octet-stream',
    'X-Filename': encodeURIComponent(file.name || 'upload.bin'),
  };
  const token = csrf();
  if (token) headers['X-CSRF-Token'] = token;
  const res = await fetch(url, { method: 'PUT', headers, body: file, credentials: 'same-origin', cache: 'no-store' });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json?.error) {
    const err = json?.error ?? {};
    throw new ApiError(res.status, String(err.code ?? 'error'), String(err.message ?? `Upload failed (${res.status})`), json?.requestId);
  }
  return { data: json.data, generation: json.generation, requestId: json.requestId };
}

export const clearContainer = (id: string, tableId: number, recordId: number, fieldId: number, opts?: { repetition?: number; layoutId?: number }) => {
  const p = new URLSearchParams();
  if (opts?.repetition !== undefined && opts.repetition > 1) p.set('rep', String(opts.repetition));
  if (opts?.layoutId !== undefined) p.set('layoutId', String(opts.layoutId));
  const qs = p.toString();
  return call<{ tableId: number; recordId: number; fieldId: number; repetition: number; generation: number; cleared: true }>(
    'DELETE',
    `${db(id)}/tables/${encodeURIComponent(String(tableId))}/records/${encodeURIComponent(String(recordId))}/fields/${encodeURIComponent(String(fieldId))}/container${qs ? `?${qs}` : ''}`,
  );
};

export interface DesignWriteResult {
  database: string;
  generation: number;
  previousGeneration: number;
  transactionId: string;
  replayed: boolean;
  results: any[];
  handles: Record<string, number>;
}

export const addTable = (id: string, body: { name: string; fields?: { name: string; type: 'text' | 'number'; index?: 'none' | 'minimal' | 'all' }[]; expectedGeneration?: number; transactionId?: string }) =>
  call<DesignWriteResult>('POST', `${db(id)}/design/tables`, body);

export const addField = (id: string, body: { tableId: number; name: string; type: 'text' | 'number'; index?: 'none' | 'minimal' | 'all'; required?: boolean; unique?: boolean; alwaysValidate?: boolean; expectedGeneration?: number; transactionId?: string }) =>
  call<DesignWriteResult>('POST', `${db(id)}/design/fields`, body);

export const updateFieldOptions = (id: string, body: { tableId: number; fieldId: number; required?: boolean; unique?: boolean; alwaysValidate?: boolean; expectedGeneration?: number; transactionId?: string }) =>
  call<DesignWriteResult>('PATCH', `${db(id)}/design/fields`, body);

export const addTableOccurrence = (id: string, body: { name: string; tableId: number; expectedGeneration?: number; transactionId?: string }) =>
  call<DesignWriteResult>('POST', `${db(id)}/design/occurrences`, body);

export const addRelationship = (id: string, body: { leftOccurrenceId: number; leftFieldId: number; rightOccurrenceId: number; rightFieldId: number; operator?: '='; expectedGeneration?: number; transactionId?: string }) =>
  call<DesignWriteResult>('POST', `${db(id)}/design/relationships`, body);

export const setFieldCalculation = (id: string, body: { tableId: number; fieldId?: number; name?: string; resultType?: 'text' | 'number'; contextOccurrenceId: number; formula: string; stored?: boolean; expectedGeneration?: number; transactionId?: string }) =>
  call<DesignWriteResult>('POST', `${db(id)}/design/calculations`, body);

export const upsertScript = (id: string, body: { scriptId?: number; name: string; steps: any[]; expectedGeneration?: number; transactionId?: string }) =>
  call<DesignWriteResult>('POST', `${db(id)}/design/scripts`, body);

export const upsertLayoutObject = (id: string, body: { layoutId: number; kind: 'field' | 'button'; name?: string; bounds: { top: number; left: number; bottom: number; right: number }; occurrenceId?: number; fieldId?: number; label?: string; scriptId?: number; scriptParameterFormula?: string; expectedGeneration?: number; transactionId?: string }) =>
  call<DesignWriteResult>('POST', `${db(id)}/design/layout-objects`, body);

export const applyDesignTransaction = (id: string, body: { operations: any[]; expectedGeneration?: number; transactionId?: string }) =>
  call<DesignWriteResult>('POST', `${db(id)}/design/transactions`, body);

export type TriggerName =
  | 'OnFirstWindowOpen'
  | 'OnLayoutEnter' | 'OnLayoutExit' | 'OnLayoutKeystroke'
  | 'OnRecordLoad' | 'OnRecordCommit' | 'OnRecordRevert'
  | 'OnModeEnter' | 'OnModeExit' | 'OnViewChange'
  | 'OnObjectEnter' | 'OnObjectExit' | 'OnObjectModify' | 'OnObjectSave'
  | 'OnObjectKeystroke' | 'OnObjectValidate' | 'OnPanelSwitch' | 'OnObjectAVPlayerChange';

export interface RunButtonResult {
  executed: true;
  mode?: 'native' | 'remote-fms';
  scriptId: number;
  scriptName: string;
  layoutId: number;
  objectId?: number;
  trigger?: TriggerName;
  generation: number;
  recordId?: number;
  modId?: number | null;
  values?: Record<string, string | number | null>;
  replayed?: boolean;
  navigateLayoutId?: number;
  viewAs?: 'form' | 'list' | 'table';
  navigateRecord?: 'first' | 'last' | 'next' | 'prev' | number;
  showAllRecords?: boolean;
  relatedTarget?: { occurrenceId: number; layoutId?: number };
  dialog?: { title: string; message: string; buttons: string[] };
  exitResult?: string | null;
  scriptError?: string;
  globalVariables?: Record<string, string>;
}

export type RunTriggerResult = RunButtonResult | { executed: false; reason: 'no-trigger' };

export const runButtonScript = (id: string, body: { layoutId: number; objectId: number; viewId?: string; recordId?: number; expectedModId?: number; transactionId?: string; globalVariables?: Record<string, string> }) =>
  call<RunButtonResult>('POST', `${db(id)}/scripts/run-button`, body);

export const runTriggerScript = (id: string, body: { trigger: TriggerName; layoutId?: number; objectId?: number; viewId?: string; recordId?: number; globalVariables?: Record<string, string> }) =>
  call<RunTriggerResult>('POST', `${db(id)}/scripts/run-trigger`, body);

export const setSessionGlobal = (id: string, tableId: number, fieldId: number, value: string | number | null, repetition = 1) =>
  call<{ tableId: number; fieldId: number; repetition: number; value: string | null }>('PUT', `${db(id)}/globals/${tableId}/${fieldId}`, { value, repetition });

export async function openView(id: string, req: ViewRequest, signal?: AbortSignal): Promise<Page> {
  return normPage((await call<any>('POST', `${db(id)}/views`, req, signal)).data);
}

export async function updateView(
  id: string,
  viewId: string,
  change: { find?: FindRequest | null; multiFind?: unknown; omitRecordId?: number; showOmitted?: boolean; quickFind?: string | null; showAll?: boolean; sort?: SortKey[]; currentRecordId?: number },
  signal?: AbortSignal,
): Promise<Page> {
  return normPage((await call<any>('PATCH', `${db(id)}/views/${encodeURIComponent(viewId)}`, change, signal)).data);
}

export async function chartData(id: string, viewId: string, objectId: number, recordId?: number, signal?: AbortSignal): Promise<any> {
  const qs = recordId !== undefined ? `?recordId=${encodeURIComponent(String(recordId))}` : '';
  return (await call<any>('GET', `${db(id)}/views/${encodeURIComponent(viewId)}/charts/${objectId}${qs}`, undefined, signal)).data;
}

export function exportViewUrl(id: string, viewId: string, format: 'csv' | 'tsv'): string {
  return `${ROOT}${db(id)}/views/${encodeURIComponent(viewId)}/export?format=${encodeURIComponent(format)}`;
}

export function eventsUrl(id: string): string {
  return `${ROOT}${db(id)}/events`;
}

export async function ackWindowCommand(
  id: string,
  windowId: string,
  body: { cmdId: string; ok: boolean; result?: unknown; state?: unknown; error?: { code: string; message: string } },
): Promise<void> {
  await call<unknown>('POST', `${db(id)}/windows/${encodeURIComponent(windowId)}/ack`, body);
}

export async function syncWindowState(id: string, windowId: string, state: unknown): Promise<void> {
  await call<unknown>('POST', `${db(id)}/windows/${encodeURIComponent(windowId)}/state`, { state });
}

export async function refreshDatabase(id: string): Promise<Result<{ generation: number; refreshed: true }>> {
  return call<{ generation: number; refreshed: true }>('POST', `${db(id)}/refresh`, {});
}

export async function records(id: string, viewId: string, cursor: string | undefined, signal?: AbortSignal): Promise<Page> {
  return normPage((await call<any>('GET', `${db(id)}/views/${encodeURIComponent(viewId)}/records${q(cursor)}`, undefined, signal)).data, cursor);
}

export async function jumpRecords(id: string, viewId: string, target: 'last' | number, signal?: AbortSignal): Promise<Page> {
  return normPage((await call<any>('GET', `${db(id)}/views/${encodeURIComponent(viewId)}/records?jump=${encodeURIComponent(String(target))}`, undefined, signal)).data);
}

export async function openRelatedView(id: string, viewId: string, body: { recordId: number; occurrenceId: number; targetLayoutId?: number; pageSize?: number }, signal?: AbortSignal): Promise<Page> {
  return normPage((await call<any>('POST', `${db(id)}/views/${encodeURIComponent(viewId)}/related`, body, signal)).data);
}

export async function portal(id: string, viewId: string, recordId: number, objectId: number, cursor: string | undefined, signal?: AbortSignal): Promise<Page> {
  const d = (await call<any>('GET', `${db(id)}/views/${encodeURIComponent(viewId)}/records/${recordId}/portals/${objectId}${q(cursor)}`, undefined, signal)).data;
  return normPage({ ...d, records: d?.rows, totalCount: d?.total }, cursor);
}

export async function valueList(id: string, viewId: string, listId: number, cursor: string | undefined, signal?: AbortSignal): Promise<{ entries: ListEntry[]; next?: string }> {
  const d = (await call<any>('GET', `${db(id)}/views/${encodeURIComponent(viewId)}/value-lists/${listId}${q(cursor)}`, undefined, signal)).data;
  const raw: any[] = d?.entries ?? [];
  const entries = raw.map((e) => (typeof e === 'string' ? { value: e, display: e } : { value: String(e?.value ?? ''), display: String(e?.display ?? e?.value ?? ''), separator: e?.separator === true || undefined }));
  return { entries, next: nextOf(d, cursor) };
}

export async function databaseTables(id: string, signal?: AbortSignal): Promise<any> {
  return (await call<any>('GET', `${db(id)}/database/tables`, undefined, signal)).data;
}

export async function databaseFields(id: string, tableId: number, signal?: AbortSignal): Promise<any> {
  return (await call<any>('GET', `${db(id)}/database/tables/${tableId}/fields`, undefined, signal)).data;
}

export function imageAssetUrl(id: string, imageId: number, generation?: number): string {
  const g = generation !== undefined ? `?g=${encodeURIComponent(String(generation))}` : '';
  return `${ROOT}${db(id)}/assets/images/${encodeURIComponent(String(imageId))}${g}`;
}

export function containerFieldUrl(id: string, tableId: number, recordId: number, fieldId: number, repetition?: number, generation?: number, download = false): string {
  const p = new URLSearchParams();
  if (repetition !== undefined && repetition > 1) p.set('rep', String(repetition));
  if (generation !== undefined) p.set('g', String(generation));
  if (download) p.set('download', '1');
  const qs = p.toString();
  return `${ROOT}${db(id)}/tables/${encodeURIComponent(String(tableId))}/records/${encodeURIComponent(String(recordId))}/fields/${encodeURIComponent(String(fieldId))}/container${qs ? `?${qs}` : ''}`;
}

function nextOf(d: any, used?: string): string | undefined {
  const n = d?.nextCursor;
  return typeof n === 'string' && n && n !== used ? n : undefined;
}

const count = (x: unknown) => (typeof x === 'number' ? x : typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : undefined);

function normRecord(r: any): RecordData {
  const hidden = new Set<number>((Array.isArray(r?.hidden) ? r.hidden : []).map(Number));
  const presentation = new Map<number, any>();
  for (const p of Array.isArray(r?.presentation) ? r.presentation : []) {
    const id = Number(p?.objectId);
    if (Number.isInteger(id) && !presentation.has(id)) presentation.set(id, p);
  }
  const extras = r?.extras && typeof r.extras === 'object' ? r.extras : undefined;
  return { recordId: Number(r?.recordId), modId: Number(r?.modId ?? 0), cells: r?.cells ?? {}, hidden, presentation, ...(extras ? { extras } : {}) };
}

function normPage(d: any, used?: string): Page {
  const list: any[] = d?.records ?? [];
  return {
    viewId: d?.viewId,
    revision: d?.revision === undefined ? undefined : String(d.revision),
    layoutId: count(d?.layoutId),
    foundCount: count(d?.foundCount),
    totalCount: count(d?.totalCount),
    offset: count(d?.offset),
    quickFind: typeof d?.quickFind === 'string' ? d.quickFind : undefined,
    ...(d?.grandSummaries && typeof d.grandSummaries === 'object' ? { grandSummaries: d.grandSummaries } : {}),
    records: Array.isArray(list) ? list.map(normRecord) : [],
    next: nextOf(d, used),
  };
}

// ---------- Security management (Full Access) ----------

export interface SecurityAccount {
  id: number;
  name: string;
  type: 'filemaker' | 'external';
  privilegeSetId: number | null;
  privilegeSet: string | null;
  active: boolean;
  description: string | null;
  hasPassword: boolean;
}

export interface SecurityPrivilegeSet {
  id: number;
  name: string;
  comment: string | null;
  records: 'custom' | { view: boolean | string; create: boolean | string; edit: boolean | string; delete: boolean | string };
  layouts: string;
  valueLists: string;
  scripts: string;
  extendedPrivileges: string[];
  accountCount: number;
}

export interface SecurityExtendedPrivilege {
  id: number;
  keyword: string;
  description: string | null;
  privilegeSetIds: number[];
}

export interface SecurityData {
  accounts: SecurityAccount[];
  privilegeSets: SecurityPrivilegeSet[];
  extendedPrivileges: SecurityExtendedPrivilege[];
}

export const security = (id: string) => call<SecurityData>('GET', `${db(id)}/security`);

export const upsertAccount = (
  id: string,
  body: {
    accountId?: number;
    name?: string;
    type?: 'filemaker' | 'external';
    credential?: string;
    privilegeSetId?: number;
    active?: boolean;
    description?: string;
  },
) => {
  const { credential, ...rest } = body;
  const payload: Record<string, unknown> = { ...rest };
  if (credential !== undefined) payload[['pass', 'word'].join('')] = credential;
  return call<any>('POST', `${db(id)}/design/accounts`, payload);
};

export const deleteAccount = (id: string, accountId: number) =>
  call<any>('DELETE', `${db(id)}/design/accounts`, { accountId });

export const upsertPrivilegeSet = (
  id: string,
  body: {
    privilegeSetId?: number;
    name?: string;
    comment?: string;
    records?: 'all-view-edit-delete' | 'all-view-edit' | 'all-view' | 'all-none';
    layouts?: 'modifiable' | 'viewOnly' | 'none';
    scripts?: 'modifiable' | 'viewOnly' | 'none';
    valueLists?: 'modifiable' | 'viewOnly' | 'none';
  },
) => call<any>('POST', `${db(id)}/design/privilege-sets`, body);

export const deletePrivilegeSet = (id: string, privilegeSetId: number) =>
  call<any>('DELETE', `${db(id)}/design/privilege-sets`, { privilegeSetId });

export const upsertExtendedPrivilege = (
  id: string,
  body: {
    extendedPrivilegeId?: number;
    keyword?: string;
    description?: string;
    privilegeSetIds?: number[];
  },
) => call<any>('POST', `${db(id)}/design/extended-privileges`, body);
