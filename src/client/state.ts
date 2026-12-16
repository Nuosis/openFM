// Per-tab client state. Nothing here is persisted except the location hash (file id and layout id): no
// credentials, no records. Each tab owns its own views.
import type { FindRequest, ListEntry, RecordData, SortKey } from './api.ts';

/**
 * Stale-response guard: every request on a channel takes a ticket; only the latest ticket may apply its result, and
 * starting a new one aborts the previous fetch.
 */
export class Latest {
  private readonly seq = new Map<string, number>();
  private readonly ctl = new Map<string, AbortController>();
  begin(channel: string): { ticket: number; signal: AbortSignal } {
    this.ctl.get(channel)?.abort();
    const c = new AbortController();
    this.ctl.set(channel, c);
    const ticket = (this.seq.get(channel) ?? 0) + 1;
    this.seq.set(channel, ticket);
    return { ticket, signal: c.signal };
  }
  current(channel: string, ticket: number): boolean {
    return this.seq.get(channel) === ticket;
  }
  cancelAll(): void {
    for (const c of this.ctl.values()) c.abort();
    this.ctl.clear();
    for (const k of this.seq.keys()) this.seq.set(k, (this.seq.get(k) ?? 0) + 1);
  }
}

export interface FieldLabel {
  occurrenceId: number;
  fieldId: number;
  label: string;
  type?: string;
  kind?: string;
}

export interface FileState {
  id: string;
  name: string;
  generation: number;
  layouts: any[];
  labels: Map<string, FieldLabel>;
  occurrences: Map<number, string>;
  /** Occurrence id -> base table id. */
  occurrenceTables: Map<number, number>;
  tables: { id: number; name: string; fields: any[] }[];
  relationships: any[];
  /** Server's design-inspection decision for this principal (catalog operations.inspect); never decided here. */
  inspect: boolean;
  /** Server's record-write decision for this principal (catalog operations.write); never decided here. */
  writable: boolean;
  /** Server's design-write decision for this principal (catalog operations.designWrite); never decided here. */
  designWrite: boolean;
  /** Optional File Options startup metadata from catalog. */
  fileOptions?: { openLayoutId?: number; hasOnFirstWindowOpen?: boolean };
  /** Session $$global variables carried across script executions in this tab. */
  globalVariables: Record<string, string>;
  /** Whether OnFirstWindowOpen has already been triggered for this file in this tab. */
  openedOnce?: boolean;
  /** Last script dialog and exit result scoped strictly to this file binding. */
  lastDialog?: { title: string; message: string; buttons: string[] } | null;
  lastExitResult?: string | null;
  themes: Map<number, any>;
}

/** An inspector target: native ids; field/calculation also carry the base table id. */
export interface InspectRef {
  kind: string;
  id: number;
  tableId?: number;
}

export type ListState = { status: 'loading' } | { status: 'ready'; entries: ListEntry[] } | { status: 'unavailable'; reason: string };

export interface PortalState {
  status: 'loading' | 'ready' | 'unavailable';
  rows: RecordData[];
  next?: string;
  total?: number;
  reason?: string;
  more?: boolean;
}

export interface ViewState {
  layoutId: number;
  model: any;
  viewId?: string;
  revision?: string;
  /** Explicit reason when records cannot be shown (e.g. read service not installed). */
  unavailable?: string;
  loading: boolean;
  foundCount: number;
  totalCount?: number;
  /** 0-based offset of `records[0]` within the full found set (nonzero after jump/last). */
  offset: number;
  records: RecordData[];
  next?: string;
  index: number;
  /** User- or script-selected View As override (defaults to `model.view`). */
  viewAs?: 'form' | 'list' | 'table';
  find: FindRequest | null;
  quickFind?: string;
  /** True when the current view is restricted to a related found set (GTRR). */
  restricted?: boolean;
  sort: SortKey[];
  tabs: Map<number, number>;
  lists: Map<number, ListState>;
  portals: Map<string, PortalState>;
  charts: Map<string, { status: 'loading' | 'ready' | 'unavailable'; data?: any; reason?: string }>;
  grandSummaries?: Record<string, any>;
  /** Record id that owns `draft`; a draft can never be saved to a different record. */
  draftRecordId?: number;
  /** Pending unsaved field edits for `draftRecordId` ("fieldId" or "fieldId[rep]" -> edited string or null to clear). */
  draft: Map<string, string | null>;
}

export function clearDraft(view: ViewState | undefined): void {
  if (!view) return;
  view.draft.clear();
  view.draftRecordId = undefined;
}

export function hasDraft(view: ViewState | undefined): boolean {
  return !!view && view.draftRecordId !== undefined && view.draft.size > 0;
}

export const state = {
  files: new Map<string, FileState>(),
  fileId: undefined as string | undefined,
  view: undefined as ViewState | undefined,
  latest: new Latest(),
};

export const labelKey = (occurrenceId: number, fieldId: number) => `${occurrenceId}:${fieldId}`;

export function newView(layoutId: number, model: any): ViewState {
  const allowed = model?.viewsAllowed;
  const formAllowed = Array.isArray(allowed)
    ? allowed.length === 0 || allowed.includes('form')
    : allowed?.form !== false;
  const fallbackView = (Array.isArray(allowed) && allowed.length ? allowed[0] : undefined) ?? model?.view ?? 'form';
  const defaultViewAs: 'form' | 'list' | 'table' = formAllowed ? 'form' : fallbackView;
  return { layoutId, model, loading: true, foundCount: 0, offset: 0, records: [], index: 0, viewAs: defaultViewAs, find: null, sort: [], tabs: new Map(), lists: new Map(), portals: new Map(), charts: new Map(), draft: new Map() };
}

/** Location hash: #/<fileId>/<layoutId>[/inspect/<kind>/<id>[/<tableId>]]. Only ids, never data. */
export function readHash(): { fileId?: string; layoutId?: number; inspect?: InspectRef } {
  const m = /^#\/([A-Za-z0-9_-]{1,100})(?:\/(\d{1,9})(?:\/inspect\/([a-z-]{1,20})\/(\d{1,9})(?:\/(\d{1,9}))?)?)?$/.exec(location.hash);
  if (!m) return {};
  return { fileId: m[1], layoutId: m[2] ? Number(m[2]) : undefined, inspect: m[3] ? { kind: m[3], id: Number(m[4]), ...(m[5] ? { tableId: Number(m[5]) } : {}) } : undefined };
}

export function writeHash(fileId?: string, layoutId?: number, inspect?: InspectRef): void {
  const i = inspect && layoutId !== undefined ? `/inspect/${inspect.kind}/${inspect.id}${inspect.tableId !== undefined ? `/${inspect.tableId}` : ''}` : '';
  const h = fileId ? `#/${fileId}${layoutId !== undefined ? `/${layoutId}` : ''}${i}` : '';
  if (location.hash !== h) history.replaceState(null, '', h || location.pathname);
}
