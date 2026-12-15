// Portal rendering and paging. Rows are fetched per (view revision, parent record, portal object); a response is
// applied only while it is still the latest request for that portal, so a slow answer for an earlier parent can
// never replace the rows of the parent now shown.
import { ApiError, portal as fetchPortal, type RecordData } from './api.ts';
import { h, place } from './dom.ts';
import { state, type PortalState } from './state.ts';
import type { RenderEnv } from './layout.ts';
import { applyBox, stylePart } from './theme.ts';

type DrawObject = (host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx?: number, dy?: number) => void;

/** Create a portal row for a parent record from the blank creation row's entered values (field id -> text). */
export type CreatePortalRow = (portal: any, parentRecordId: number, values: Record<string, string | null>) => void;
/** RenderEnv plus the optional row-creation hook (structural until RenderEnv declares it). */
type PortalEnv = RenderEnv & { createPortalRow?: CreatePortalRow };

/** Values typed into a portal's blank creation row, kept across redraws (portal key -> field id -> text). */
const newRowDrafts = new Map<string, Map<number, string>>();

/** Field objects among a portal's row objects (groups are walked). */
function rowFieldObjects(children: any[] | undefined, out: any[] = []): any[] {
  for (const c of children ?? []) {
    if (c?.binding && !c.portal) out.push(c);
    else if (c?.children?.length && !c.portal) rowFieldObjects(c.children, out);
  }
  return out;
}

/** A normal, non-global, single-value, non-container field of the portal's table, or undefined. */
function writableRowField(env: RenderEnv, tableId: number | undefined, fieldId: number): any {
  const field = env.file.tables.find((t) => t.id === tableId)?.fields?.find((f: any) => f.id === fieldId);
  return field && field.kind === 'normal' && !field.global && (field.repetitions ?? 1) === 1 && field.type !== 'container' ? field : undefined;
}

/** Portal row records → the portal object and the parent record they were drawn for (merge fallback, row edits). */
const rowContext = new WeakMap<RecordData, { portal: any; parent: RecordData }>();
export function portalRowOf(row: RecordData | undefined): { portal: any; parent: RecordData } | undefined {
  return row ? rowContext.get(row) : undefined;
}

const portalKey = (env: RenderEnv, recordId: number, objectId: number) => `${env.view.viewId}|${env.view.revision ?? ''}|${recordId}|${objectId}`;

async function load(env: RenderEnv, recordId: number, objectId: number, more: boolean): Promise<void> {
  const key = portalKey(env, recordId, objectId);
  const view = env.view;
  const prior = view.portals.get(key);
  const cursor = more ? prior?.next : undefined;
  if (more && (!cursor || prior?.more)) return;
  // One request per portal in form view (a new parent aborts the old one); list view loads every row's portal.
  const channel = view.model.view === 'form' ? `portal:${objectId}` : `portal:${objectId}:${recordId}`;
  const { ticket, signal } = state.latest.begin(channel);
  view.portals.set(key, more && prior ? { ...prior, more: true } : { status: 'loading', rows: [] });
  try {
    const page = await fetchPortal(env.dbId, view.viewId!, recordId, objectId, cursor, signal);
    const rows = more && prior ? [...prior.rows, ...page.records] : page.records;
    view.portals.set(key, { status: 'ready', rows, next: page.next, total: page.totalCount ?? prior?.total });
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      // superseded: forget the partial state so a later visit reloads it
      if (more && prior) view.portals.set(key, { ...prior, more: false });
      else view.portals.delete(key);
      return;
    }
    const reason = e instanceof ApiError ? `${e.message} (${e.status})` : 'request failed';
    view.portals.set(key, more && prior ? { ...prior, more: false, reason } : { status: 'unavailable', rows: [], reason });
  }
  if (state.latest.current(channel, ticket) && state.view === view) env.rerender();
}

/** Inputs of the blank creation row (laid out like row 1's objects) and its Add button. */
function newRowCells(obj: any, rec: RecordData, env: PortalEnv, fields: any[], top: number, width: number, rowH: number): HTMLElement {
  const key = portalKey(env, rec.recordId, obj.id);
  let draft = newRowDrafts.get(key);
  if (!draft) newRowDrafts.set(key, (draft = new Map()));
  const d = draft;
  const host = h('div', { class: 'fm-portal-cells fm-portal-new-cells' });
  place(host, 0, top, width, rowH);
  const inputs: Array<{ fieldId: number; inp: HTMLInputElement }> = [];
  const commit = () => {
    const values: Record<string, string | null> = {};
    for (const { fieldId, inp } of inputs) {
      const v = inp.value;
      if (v !== '') values[String(fieldId)] = v;
    }
    if (!Object.keys(values).length) return;
    newRowDrafts.delete(key);
    for (const { inp } of inputs) inp.value = '';
    env.createPortalRow!(obj, rec.recordId, values);
  };
  for (const c of fields) {
    const tableId = obj.portal?.tableId ?? env.file.occurrenceTables?.get(obj.portal?.occurrenceId);
    const field = writableRowField(env, tableId, c.binding.fieldId);
    const inp = h('input', {
      type: 'text', class: 'fm-field fm-editable fm-portal-new-input', 'data-field-id': String(field.id),
      'aria-label': `New ${field.name}`, autocomplete: 'off', spellcheck: 'false',
    }) as HTMLInputElement;
    inp.value = d.get(field.id) ?? '';
    const b = c.bounds;
    place(inp, b.left - obj.bounds.left, b.top - obj.bounds.top, b.right - b.left, Math.min(b.bottom - b.top, rowH));
    inp.addEventListener('input', () => { if (inp.value === '') d.delete(field.id); else d.set(field.id, inp.value); });
    inp.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      commit();
    });
    inputs.push({ fieldId: field.id, inp });
    host.append(inp);
  }
  const add = h('button', { type: 'button', class: 'fm-portal-row-add', 'aria-label': 'Add portal row', text: '+ Add', onclick: (e: Event) => { e.stopPropagation(); commit(); } });
  place(add, Math.max(0, width - 52), 2, 48, Math.max(0, Math.min(20, rowH - 4)));
  host.append(add);
  return host;
}

export function drawPortal(obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number, drawObject: DrawObject): HTMLElement {
  const desc = obj.portal ?? {};
  const width = obj.bounds.right - obj.bounds.left;
  const height = obj.bounds.bottom - obj.bounds.top;
  const visibleRows = Math.max(1, desc.rows ?? 1);
  const rowH = height / visibleRows;
  const box = h('div', { class: 'fm-obj fm-portal', role: 'grid', 'data-object-id': obj.id, 'aria-label': `Portal ${obj.id}`, tabindex: 0 });
  place(box, obj.bounds.left - dx, obj.bounds.top - dy, width, height);
  if (desc.scrolling) box.classList.add('fm-portal-scroll');
  applyBox(box, stylePart(obj.resolvedStyle, 'self'));
  const rowStyle = stylePart(obj.resolvedStyle, 'row');
  const altStyle = stylePart(obj.resolvedStyle, 'row_alt') ?? rowStyle;
  const activeStyle = stylePart(obj.resolvedStyle, 'row_active');
  let st: PortalState | undefined;
  if (rec && env.view.viewId) {
    const key = portalKey(env, rec.recordId, obj.id);
    st = env.view.portals.get(key);
    if (!st) {
      void load(env, rec.recordId, obj.id, false);
      st = env.view.portals.get(key);
    }
    box.dataset.parentRecordId = String(rec.recordId);
  }
  const rows = st?.rows ?? [];
  // Selected row: the row record id, kept per portal object in the view's panel map so a redraw keeps it.
  const selectedId = env.view.tabs.get(obj.id);
  const canDelete = !!(desc.allowDelete && env.deletePortalRow && rec);
  // Blank trailing row for creating related records: only on a ready portal that allows creation, with a hook, and
  // with at least one writable field of the portal's own occurrence among its row objects.
  const createRow = (env as PortalEnv).createPortalRow;
  const portalTable = desc.tableId ?? env.file.occurrenceTables?.get(desc.occurrenceId);
  const newFields = desc.allowCreate === true && typeof createRow === 'function' && rec && st?.status === 'ready' && !obj.hidden && !st.next
    ? rowFieldObjects(obj.children).filter((c) => c.binding.occurrenceId === desc.occurrenceId && (c.binding.repetitions ?? 1) === 1 && writableRowField(env, portalTable, c.binding.fieldId))
    : [];
  const canCreate = newFields.length > 0;
  const select = (i: number) => {
    const r = rows[i];
    if (!r) return;
    env.view.tabs.set(obj.id, r.recordId);
    env.rerender();
    (document.querySelector(`.fm-portal[data-object-id="${obj.id}"]`) as HTMLElement | null)?.focus();
  };
  const remove = (r: RecordData) => {
    if (!rec || !env.deletePortalRow) return;
    env.deletePortalRow(obj, rec.recordId, r.recordId);
  };
  box.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.target !== box) return;
    const at = rows.findIndex((r) => r.recordId === selectedId);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      select(at < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))));
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && canDelete && at >= 0) {
      e.preventDefault();
      remove(rows[at]);
    }
  });
  const inner = h('div', { class: 'fm-portal-rows' });
  inner.style.height = `${Math.max(height, rows.length * rowH + (st?.next || canCreate ? rowH : 0))}px`;
  for (let i = 0; i < Math.max(visibleRows, rows.length + (canCreate ? 1 : 0)); i++) {
    const row = h('div', { class: 'fm-portal-row', role: 'row', 'data-row': i + 1 });
    place(row, 0, i * rowH, width, rowH);
    applyBox(row, i % 2 ? altStyle : rowStyle);
    const r = rows[i];
    const selected = !!r && r.recordId === selectedId;
    if (r) {
      row.dataset.recordId = String(r.recordId);
      row.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        row.classList.add('fm-portal-row-active');
        applyBox(row, activeStyle);
      }
    }
    inner.append(row);
    if (!r && canCreate && i === rows.length && rec) {
      row.classList.add('fm-portal-row-new');
      inner.append(newRowCells(obj, rec, env as PortalEnv, newFields, i * rowH, width, rowH));
      continue;
    }
    if (!r) continue;
    if (rec) rowContext.set(r, { portal: obj, parent: rec });
    // Row objects are laid out relative to the first row; shift each row down by its index.
    const host = h('div', { class: 'fm-portal-cells' });
    place(host, 0, i * rowH, width, rowH);
    for (const child of obj.children ?? []) drawObject(host, child, r, env, obj.bounds.left, obj.bounds.top);
    host.addEventListener('click', (e: Event) => {
      if (selected || (e.target as HTMLElement).closest('input, textarea, select, button, a')) return;
      select(i);
    });
    if (selected && canDelete) {
      const del = h('button', { type: 'button', class: 'fm-portal-row-delete', 'aria-label': 'Delete row', title: 'Delete row', text: '×', onclick: (e: Event) => { e.stopPropagation(); remove(r); } });
      place(del, Math.max(0, width - 22), 2, 18, Math.max(0, Math.min(18, rowH - 4)));
      host.append(del);
    }
    inner.append(host);
  }
  if (st?.next) {
    const btn = h('button', { type: 'button', class: 'fm-portal-more', text: st.more ? 'Loading…' : 'More rows', disabled: !!st.more, onclick: () => rec && void load(env, rec.recordId, obj.id, true) });
    place(btn, 4, rows.length * rowH + 2, Math.min(120, width - 8), rowH - 4);
    inner.append(btn);
  }
  box.append(inner);
  // Keep the selected row in view when the portal scrolls.
  const selIndex = rows.findIndex((r) => r.recordId === selectedId);
  if (desc.scrolling && selIndex >= 0) queueMicrotask(() => {
    const top = selIndex * rowH;
    if (top < box.scrollTop || top + rowH > box.scrollTop + height) box.scrollTop = Math.max(0, top - (height - rowH) / 2);
  });
  if (st) {
    const countText = st.status === 'loading' ? '…' : st.status === 'unavailable' ? '⚠' : `${rows.length}${st.total !== undefined ? ` of ${st.total}` : st.next ? '+' : ''}`;
    const badge = h('span', { class: 'fm-portal-count', 'aria-live': 'polite', text: countText });
    if (st.reason) {
      badge.title = st.reason;
      badge.setAttribute('role', 'button');
      badge.tabIndex = 0;
      badge.addEventListener('click', () => env.notice(`Portal ${obj.id}: ${st!.reason}`));
    }
    box.setAttribute('aria-label', `Portal ${obj.id}: ${st.status === 'ready' ? `${rows.length}${st.total !== undefined ? ` of ${st.total}` : ''} rows` : st.status}`);
    box.append(badge);
  }
  return box;
}
