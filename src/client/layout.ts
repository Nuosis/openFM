// Native layout renderer: draws a RenderModel (geometry, parts, objects, bindings, portals, tab panels, popovers,
// slide controls, button bars, web viewer cards, sub-summary bands) for the current record. Fields are read-only
// unless the env admits writes. Objects the client cannot show faithfully become a capability notice in the object's
// own bounds; nothing is replaced with sample-specific content.
import type { RecordData } from './api.ts';
import { h, place } from './dom.ts';
import { rawText, show, type NumberFormat } from './format.ts';
import { drawPortal, portalRowOf } from './portal.ts';
import { renderChartSvg } from './chart-view.ts';
import { renderContainerControl } from './container-control.ts';
import { renderCalendarControl, renderRepeatingFieldControl } from './record-controls.ts';
import { labelKey, type FileState, type ViewState } from './state.ts';
import { applyActiveResolved, applyAnchors, applyBox, applyFill, applyInteractiveStates, applyResolved, applyText, iconStyle, stylePart, withOverlay } from './theme.ts';

export type ChoiceDisplay = 'checkbox' | 'radio' | 'dropdown' | 'popup';

export interface ChoiceControlArgs {
  display: ChoiceDisplay;
  fieldId: number;
  recordId: number;
  value: string;
  entries: ReadonlyArray<{ value: string; display: string }>;
  label: string;
  dirty: boolean;
  onChange: (nextValue: string, el: HTMLElement) => void;
}

export interface RenderEnv {
  dbId: string;
  file: FileState;
  view: ViewState;
  notice(message: string): void;
  rerender(): void;
  select(index: number): void;
  loadMore(): void;
  /** Present only when the server admits design inspection for this file. */
  inspectField?(binding: any): void;
  /** Present only when the server admits native record writes for this file (C1c). */
  editField?(recordId: number, fieldId: number, value: string, el: HTMLElement): void;
  /** Edit a repetition (>= 1) of a repeating field on the current record. */
  editRepeatingField?(recordId: number, fieldId: number, repetition: number, value: string, el: HTMLElement): void;
  /** Session-scoped global field edit (commits immediately to in-memory server store without writing the file). */
  editGlobal?(tableId: number, fieldId: number, value: string, repetition?: number): void;
  saveRecord?(recordId?: number): void;
  /** Execute a supported Perform Script button object on the layout (C3). */
  runButton?(obj: any, recordId?: number): void;
  /** Execute an object/field/panel script trigger; returns false when the script cancels the event (Exit Script [False/0]). */
  fireObjectTrigger?(event: string, objectId: number, recordId?: number): Promise<boolean>;
  /** Go to Layout button: switch the window to this layout. */
  navigateLayout?: (layoutId: number) => void;
  /** Go to Related Record button: `obj.action.navigation` names the occurrence and optional target layout. */
  openRelated?: (obj: any, recordId?: number) => void;
  /** Editable checkbox/radio/drop-down/pop-up control (record-controls.ts); the built-in control is used when absent. */
  renderChoiceControl?: (args: ChoiceControlArgs) => HTMLElement;
  /** Edit one field of a portal row (the hook owns persistence and redraw). */
  editPortalRow?: (portal: any, parentRecordId: number, rowRecordId: number, fieldId: number, value: string, el: HTMLElement) => void;
  /** Create a new related row through a portal with allowCreate enabled. */
  createPortalRow?: (portal: any, parentRecordId: number, values: Record<string, string | null>) => void;
  /** Delete a portal row (only offered when the portal allows deletion; the hook confirms with the user). */
  deletePortalRow?: (portal: any, parentRecordId: number, rowRecordId: number) => void;
  /** Authenticated URL for an image library asset (button icons, embedded layout graphics). */
  imageUrl?: (imageId: number) => string;
  /** Authenticated URL for a container field inline preview on a specific record. */
  containerUrl?: (ref: { tableId: number; recordId: number; fieldId: number; repetition?: number }) => string;
  /** Authenticated URL for downloading a container field payload as an attachment. */
  containerDownloadUrl?: (ref: { tableId: number; recordId: number; fieldId: number; repetition?: number }) => string;
  /** Upload/replace a container cell's file. */
  uploadContainer?: (tableId: number, recordId: number, fieldId: number, repetition: number, file: File) => void;
  /** Clear a container cell. */
  clearContainer?: (tableId: number, recordId: number, fieldId: number, repetition: number) => void;
  /** Load evaluated chart data from the server for a supported chart object. */
  loadChart?: (obj: any, recordId?: number) => void;
  /** Execute a single-step client navigation/record action button (New/Delete/Duplicate/GoTo/ShowAll/Commit/etc.). */
  runNavAction?: (nav: any, recordId?: number) => void;
  /** Toggle ascending/descending sort on a field from Table mode column headers. */
  sortByField?: (fieldId: number) => void;
}

const REASONS: Record<string, string> = {
  chart: 'Charts are not rendered in this client yet',
  'web-viewer': 'Web viewers do not run in this client',
  'script-action-not-run': 'Buttons do not run scripts in this client',
  'current-table-portal': 'Portals on the layout’s own table are not supported yet',
  'summary-field': 'Summary fields are not calculated yet',
  'unstored-calculation': 'Unstored calculations are not available yet',
  'global-field': 'Global field values are not available yet',
  'number-field-holds-text': 'Number field contains text',
  'temporal-display-source-unavailable': 'The file’s date/time display format could not be read',
  'date-time-format-not-supported': 'This date/time display format is not supported yet',
  'conditional-formatting': 'Conditional formatting is not supported yet; content withheld',
  'formatting-unsupported': 'Conditional formatting is not supported here; base style shown',
  'formatting-error': 'Conditional formatting failed; base style shown',
  'navigation-unavailable': 'This button’s navigation is not available here',
  'web-viewer-address-unavailable': 'The web address is not available',
  'sub-summary-total': 'Group totals are not calculated yet',
  'merge-field-missing': 'A merged field no longer exists',
  'merge-occurrence-missing': 'A merged field’s table occurrence no longer exists',
};

const KIND_LABEL: Record<string, string> = {
  chart: 'Chart', 'web-viewer': 'Web viewer', button: 'Button', 'popover-button': 'Popover button', 'button-bar': 'Button bar',
  portal: 'Portal', 'slide-control': 'Slide control', popover: 'Popover', field: 'Field', unknown: 'Object',
};

export function reasonText(reason: string | undefined): string {
  return (reason && REASONS[reason]) ?? reason ?? 'Not available';
}

/** All objects (recursively) in document order. */
export function walk(objects: any[] | undefined, out: any[] = []): any[] {
  for (const o of objects ?? []) {
    out.push(o);
    walk(o.children, out);
  }
  return out;
}

export function fieldLabel(file: FileState, binding: any, qualified: boolean): string {
  const l = file.labels.get(labelKey(binding.occurrenceId, binding.fieldId));
  const occ = file.occurrences.get(binding.occurrenceId) ?? `#${binding.occurrenceId}`;
  const name = l?.label ?? `field ${binding.fieldId}`;
  return qualified ? `${occ}::${name}` : name;
}

function valueOf(rec: RecordData | undefined, obj: any): unknown {
  if (!rec) return undefined;
  if (rec.hidden.has(obj.id)) return { status: 'hidden' };
  return rec.cells[String(obj.id)];
}

// ---- merge fields ----

/** Object ids by bound field (labelKey), per model: where a record's cell for a merged field can be found. */
const bindingIndexes = new WeakMap<object, Map<string, number[]>>();
function bindingIndex(model: any): Map<string, number[]> {
  let idx = bindingIndexes.get(model);
  if (!idx) {
    idx = new Map();
    for (const o of walk(model.objects)) {
      const b = o.binding;
      if (!b || (b.repetition ?? 1) !== 1) continue;
      const k = labelKey(b.occurrenceId, b.fieldId);
      idx.set(k, [...(idx.get(k) ?? []), o.id]);
    }
    bindingIndexes.set(model, idx);
  }
  return idx;
}

/** A record's value for a field: an explicit cell `key`, else the cell of any object bound to that field. */
function fieldValue(rec: RecordData | undefined, env: RenderEnv, occurrenceId: number, fieldId: number, key?: string): unknown {
  for (let r = rec; r; r = portalRowOf(r)?.parent) {
    if (key && key in r.cells) return r.cells[key];
    for (const id of bindingIndex(env.view.model).get(labelKey(occurrenceId, fieldId)) ?? []) {
      const v = r.cells[String(id)];
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

/** Display text of a cell for interpolation ('' for empty, hidden, concealed or refused cells). */
function cellText(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  const first = (v as { repetitions?: unknown[] } | null)?.repetitions?.[0] ?? v;
  const st = (first as { status?: string } | null)?.status;
  if (st === 'hidden' || st === 'concealed') return '';
  const s = show(first, undefined);
  return s.ok ? s.text : '';
}

/** Resolve FileMaker layout merge symbols (<<$$var>>, <<@@>>, <<RecordNumber>>, <<FoundCount>>, etc.). */
function resolveClientSymbols(text: string, env: RenderEnv): string {
  if (!text.includes('<<') && !text.includes('{{')) return text;
  const now = new Date();
  const mm = now.getMonth() + 1;
  const dd = now.getDate();
  const yyyy = now.getFullYear();
  const h24 = now.getHours();
  const h12 = h24 % 12 || 12;
  const min = String(now.getMinutes()).padStart(2, '0');
  const sec = String(now.getSeconds()).padStart(2, '0');
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const dateStr = `${mm}/${dd}/${yyyy}`;
  const timeStr = `${h12}:${min}:${sec} ${ampm}`;
  const recNum = env.view.records.length ? String(env.view.offset + env.view.index + 1) : '';
  const found = String(env.view.foundCount ?? env.view.records.length);
  const total = env.view.totalCount !== undefined ? String(env.view.totalCount) : found;
  const globals = new Map<string, string>();
  for (const [k, v] of Object.entries(env.file.globalVariables ?? {})) globals.set(k.toLowerCase(), v);
  const resolveInner = (inner: string): string | undefined => {
    if (inner.startsWith('$')) return globals.get(inner.toLowerCase()) ?? '';
    switch (inner.toLowerCase()) {
      case '@@': case 'recordnumber': return recNum;
      case 'foundcount': return found;
      case 'totalrecordcount': return total;
      case '##': case 'pagenumber': return '1';
      case '//': case 'currentdate': return dateStr;
      case '::': case 'currenttime': return timeStr;
      case 'currenttimestamp': return `${dateStr} ${timeStr}`;
      case 'layoutname': return env.view.model?.name ?? '';
      case 'filename': return env.file.name ?? '';
      default: return undefined;
    }
  };
  return text.replace(/<<([^<>]{1,200})>>|\{\{([^{}]{1,200})\}\}/g, (full, a, b) => {
    const val = resolveInner(String(a ?? b));
    return val === undefined ? full : val;
  });
}

/** `obj.text` with its merge tokens and FileMaker symbols filled from the record (or portal row, then its parent record). */
export function mergedText(obj: any, rec: RecordData | undefined, env: RenderEnv): { text: string; gaps: string[] } {
  let text: string = obj.text ?? '';
  const gaps: string[] = [];
  (obj.merges ?? []).forEach((m: any, i: number) => {
    let value: string | undefined;
    if (m.binding && m.binding.capability?.status === 'supported') value = cellText(fieldValue(rec, env, m.binding.occurrenceId, m.binding.fieldId, `m:${obj.id}:${i}`));
    if (value === undefined) gaps.push(m.reason ?? (rec ? 'merge-value-not-sent' : 'no-record'));
    text = text.split(m.token).join(value ?? '');
  });
  return { text: resolveClientSymbols(text, env), gaps };
}

const isHidden = (v: unknown) => !!v && typeof v === 'object' && (v as { status?: string }).status === 'hidden';

/** Notice box occupying an object's bounds. */
function unavailable(obj: any, reason: string | undefined, env: RenderEnv, dx: number, dy: number): HTMLElement {
  const kind = KIND_LABEL[obj.kind] ?? 'Object';
  const text = reasonText(reason);
  const label = obj.kind === 'button' && obj.text ? obj.text : `${kind} unavailable`;
  const narrow = obj.bounds.right - obj.bounds.left < 60;
  const el = h('button', { type: 'button', class: `fm-obj fm-na fm-na-${obj.kind}`, title: text, 'aria-label': `${label}: ${text}`, 'data-object-id': obj.id, 'data-capability': reason ?? 'unavailable', onclick: () => env.notice(`${label}: ${text}`) },
    h('span', { class: 'fm-na-label', text: narrow ? '⊘' : label }));
  place(el, obj.bounds.left - dx, obj.bounds.top - dy, obj.bounds.right - obj.bounds.left, obj.bounds.bottom - obj.bounds.top);
  return el;
}

function readOnlyKeys(el: HTMLElement, env: RenderEnv): void {
  el.addEventListener('keydown', (e: KeyboardEvent) => {
    if ((e.key.length === 1 && !e.ctrlKey && !e.metaKey) || e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      env.notice('Read-only: records cannot be changed in this client');
    }
  });
  el.addEventListener('paste', (e) => {
    e.preventDefault();
    env.notice('Read-only: records cannot be changed in this client');
  });
}

function listEntries(env: RenderEnv, listId: number | undefined) {
  return listId === undefined ? undefined : env.view.lists.get(listId);
}

interface EditTarget {
  fieldId: number;
  type: string;
  multiline: boolean;
  recordId: number;
  dirty: boolean;
  /** Global fields commit on blur/Enter/choice change rather than keeping a record draft. */
  isGlobal?: boolean;
  /** Text shown in the control (pending draft, else the stored value). */
  current: string;
  write(value: string, el: HTMLElement): void;
  save(): void;
}

function scalarField(env: RenderEnv, tableId: number | undefined, fieldId: number): any {
  const field = env.file.tables.find((t) => t.id === tableId)?.fields?.find((f: any) => f.id === fieldId);
  return field && field.kind === 'normal' && !field.global && (field.repetitions ?? 1) === 1 && field.type !== 'container' ? field : undefined;
}

function editableGlobalField(env: RenderEnv, occurrenceId: number, fieldId: number): { tableId: number; field: any } | undefined {
  const tableId = env.file.occurrenceTables.get(occurrenceId);
  if (tableId === undefined) return undefined;
  const field = env.file.tables.find((t) => t.id === tableId)?.fields?.find((f: any) => f.id === fieldId);
  return field && field.kind === 'normal' && field.global === true && field.type !== 'container' ? { tableId, field } : undefined;
}

/** Where an edit of this field control goes: a session global, the current record (draft), or a portal row; else read-only. */
function editTarget(obj: any, rec: RecordData | undefined, env: RenderEnv, v: unknown): EditTarget | undefined {
  const b = obj.binding;
  if (!b || (b.repetitions ?? 1) !== 1 || obj.concealed || obj.portal) return undefined;
  const multiline = obj.bounds.bottom - obj.bounds.top > 34;
  // Session-editable global fields work on any occurrence (even when no record is loaded or binding is read-only).
  if (env.editGlobal) {
    const g = editableGlobalField(env, b.occurrenceId, b.fieldId);
    if (g) {
      const rep = b.repetition ?? 1;
      let latest = rawText(v) ?? '';
      let committed = latest;
      return {
        fieldId: g.field.id, type: g.field.type, multiline, recordId: rec?.recordId ?? 0, dirty: false, isGlobal: true,
        current: latest,
        write: (value) => { latest = value; },
        save: () => {
          if (latest === committed) return;
          committed = latest;
          env.editGlobal!(g.tableId, g.field.id, latest, rep);
        },
      };
    }
  }
  if (!rec) return undefined;
  const row = portalRowOf(rec);
  if (row) {
    if (!env.editPortalRow || b.occurrenceId !== row.portal.portal?.occurrenceId) return undefined;
    const field = scalarField(env, row.portal.portal?.tableId, b.fieldId);
    if (!field) return undefined;
    return {
      fieldId: field.id, type: field.type, multiline, recordId: rec.recordId, dirty: false, current: rawText(v) ?? '',
      write: (value, el) => env.editPortalRow!(row.portal, row.parent.recordId, rec.recordId, field.id, value, el),
      save: () => env.saveRecord?.(row.parent.recordId),
    };
  }
  if (!env.editField || b.occurrenceId !== env.view.model.occurrenceId) return undefined;
  const field = scalarField(env, env.view.model.tableId, b.fieldId);
  if (!field) return undefined;
  const recId = rec.recordId;
  const draftKey = String(field.id);
  const dirty = env.view.draftRecordId === recId && env.view.draft.has(draftKey);
  return {
    fieldId: field.id, type: field.type, multiline, recordId: recId, dirty,
    current: dirty ? (env.view.draft.get(draftKey) ?? '') : (rawText(v) ?? ''),
    write: (value, el) => env.editField!(recId, field.id, value, el),
    save: () => env.saveRecord?.(recId),
  };
}

const LINE = /\r\n|\r|\n/;

/** Built-in editable checkbox set, radio set, pop-up menu or drop-down list (when env.renderChoiceControl is absent). */
function builtInChoice(a: ChoiceControlArgs): HTMLElement {
  const known = new Set(a.entries.map((e) => e.value));
  if (a.display === 'popup') {
    const sel = h('select', { class: `fm-field fm-popup fm-editable${a.dirty ? ' fm-dirty' : ''}`, 'aria-label': a.label, 'data-field-id': a.fieldId, 'data-record-id': a.recordId }) as HTMLSelectElement;
    sel.append(h('option', { value: '', text: '' }));
    if (a.value && !known.has(a.value)) sel.append(h('option', { value: a.value, text: a.value }));
    for (const e of a.entries) sel.append(h('option', { value: e.value, text: e.display }));
    sel.value = a.value;
    sel.addEventListener('change', () => a.onChange(sel.value, sel));
    return sel;
  }
  if (a.display === 'dropdown') {
    const id = `fm-dl-${a.fieldId}-${a.recordId}-${Math.random().toString(36).slice(2, 8)}`;
    const input = h('input', { type: 'text', class: 'fm-editable', list: id, 'aria-label': a.label, autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
    input.value = a.value;
    input.style.width = '100%';
    input.style.height = '100%';
    const dl = h('datalist', { id });
    for (const e of a.entries) dl.append(h('option', { value: e.value, label: e.display === e.value ? undefined : e.display }));
    const wrap = h('div', { class: `fm-field fm-dropdown${a.dirty ? ' fm-dirty' : ''}`, 'data-field-id': a.fieldId, 'data-record-id': a.recordId }, input, dl);
    input.addEventListener('input', () => a.onChange(input.value, wrap));
    return wrap;
  }
  const radio = a.display === 'radio';
  const chosen = new Set(a.value.split(LINE).filter((x) => x !== ''));
  const group = h('div', { class: `fm-field fm-choices fm-editable${a.dirty ? ' fm-dirty' : ''}`, role: radio ? 'radiogroup' : 'group', 'aria-label': a.label, 'data-field-id': a.fieldId, 'data-record-id': a.recordId });
  const name = `fm-r-${a.fieldId}-${a.recordId}-${Math.random().toString(36).slice(2, 8)}`;
  const inputs: HTMLInputElement[] = [];
  const emit = () => {
    const picked = inputs.filter((i) => i.checked).map((i) => i.value);
    // Values not in the list stay stored (FileMaker keeps them); checkbox values are return-separated.
    const extra = radio ? [] : [...chosen].filter((x) => !known.has(x));
    a.onChange(radio ? (picked[0] ?? '') : [...picked, ...extra].join('\r'), group);
  };
  for (const e of a.entries) {
    const input = h('input', { type: radio ? 'radio' : 'checkbox', name: radio ? name : undefined, value: e.value, checked: chosen.has(e.value) }) as HTMLInputElement;
    input.addEventListener('change', emit);
    inputs.push(input);
    group.append(h('label', { class: 'fm-choice' }, input, h('span', { text: e.display })));
  }
  for (const x of chosen) if (!known.has(x)) group.append(h('span', { class: 'fm-choice-extra', text: x }));
  return group;
}

function choiceControl(obj: any, target: EditTarget, list: { entries: any[] }, env: RenderEnv, label: string): HTMLElement {
  const display = obj.display as ChoiceDisplay;
  const args: ChoiceControlArgs = {
    display, fieldId: target.fieldId, recordId: target.recordId, value: target.current,
    entries: list.entries.filter((e: any) => !e.separator).map((e: any) => ({ value: e.value, display: e.display })),
    label, dirty: target.dirty, onChange: (next, el) => {
      target.write(next, el);
      if (target.isGlobal) target.save();
    },
  };
  const el = env.renderChoiceControl ? env.renderChoiceControl(args) : builtInChoice(args);
  el.addEventListener('keydown', (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      target.save();
    }
  });
  return el;
}

/** One repetition of a field control. */
function fieldControl(obj: any, v: unknown, env: RenderEnv, label: string, rec?: RecordData): HTMLElement {
  const b = obj.binding;
  const boundTableId = b ? env.file.occurrenceTables.get(b.occurrenceId) : undefined;
  const boundField = boundTableId !== undefined ? env.file.tables.find((t) => t.id === boundTableId)?.fields?.find((f: any) => f.id === b.fieldId) : undefined;
  const isContainerCell = (v && typeof v === 'object' && (v as any).status === 'value' && (v as any).type === 'container')
    || (boundField?.type === 'container' && (!v || (v as any).status === 'value'));
  if (isContainerCell) {
    const ref = (v as any)?.type === 'container' ? (v as any).value : undefined;
    const tId = ref?.tableId ?? boundTableId ?? 0;
    const rId = ref?.recordId ?? rec?.recordId ?? 0;
    const fId = ref?.fieldId ?? b?.fieldId ?? 0;
    const rep = ref?.repetition ?? b?.repetition ?? 1;
    const canEditContainer = !!env.file.writable && !boundField?.global && !portalRowOf(rec) && rId > 0 && tId > 0 && fId > 0;
    const ctrl = renderContainerControl({
      label,
      tableId: tId,
      recordId: rId,
      fieldId: fId,
      repetition: rep,
      hasValue: !!ref,
      filename: ref?.filename,
      mime: ref?.mime,
      kind: ref?.payloadKind,
      crop: obj.containerFormat === 'crop',
      viewUrl: ref && env.containerUrl ? env.containerUrl(ref) : undefined,
      downloadUrl: ref && env.containerDownloadUrl ? env.containerDownloadUrl(ref) : undefined,
      writable: canEditContainer,
      onUpload: canEditContainer && env.uploadContainer ? (file) => env.uploadContainer!(tId, rId, fId, rep, file) : undefined,
      onClear: canEditContainer && env.clearContainer ? () => env.clearContainer!(tId, rId, fId, rep) : undefined,
    });
    return ctrl;
  }
  const fmt: NumberFormat | undefined = obj.format?.number;
  const list = listEntries(env, obj.valueListId);
  const shown = show(v, fmt);
  const empty = v === undefined;
  const problem = !empty && !shown.ok ? shown.reason : undefined;
  const display = obj.display ?? 'edit';
  const editable = !problem ? editTarget(obj, rec, env, v) : undefined;
  const choice = display === 'checkbox' || display === 'radio' || display === 'dropdown' || display === 'popup';
  const extraPlaceholder = rec?.extras?.[String(obj.id)]?.placeholder;
  if (editable && choice && list?.status === 'ready') return choiceControl(obj, editable, list, env, label);
  if (editable && display === 'calendar') {
    return renderCalendarControl({
      fieldId: editable.fieldId,
      recordId: editable.recordId,
      value: editable.current,
      label,
      dirty: editable.dirty,
      onChange: (next, el) => {
        editable.write(next, el);
        if (editable.isGlobal) editable.save();
      },
      onSave: () => editable.save(),
    });
  }
  if (editable && (display === 'edit' || display === 'dropdown' || display === 'popup')) {
    const recId = editable.recordId;
    const cls = `fm-field fm-editable${editable.isGlobal ? ' fm-global-edit' : ''}${editable.dirty ? ' fm-dirty' : ''}`;
    const ctrl = editable.multiline
      ? (h('textarea', { class: cls, 'aria-label': label, ...(extraPlaceholder ? { placeholder: extraPlaceholder } : {}), 'data-field-id': String(editable.fieldId), 'data-record-id': String(recId), spellcheck: 'false' }) as HTMLTextAreaElement)
      : (h('input', { type: 'text', class: cls, 'aria-label': label, ...(extraPlaceholder ? { placeholder: extraPlaceholder } : {}), 'data-field-id': String(editable.fieldId), 'data-record-id': String(recId), autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement);
    ctrl.value = editable.current;
    if (obj.scrollBar) ctrl.style.overflowY = 'auto';
    const hasTrig = (ev: string) => (obj.objectTriggers ?? []).some((t: any) => t.event === ev);
    let modifiedSinceFocus = false;
    ctrl.addEventListener('focus', () => {
      modifiedSinceFocus = false;
      if (obj.selectOnEntry) ctrl.select();
      if (hasTrig('OnObjectEnter')) void env.fireObjectTrigger?.('OnObjectEnter', obj.id, recId);
    });
    ctrl.addEventListener('input', () => {
      modifiedSinceFocus = true;
      editable.write(ctrl.value, ctrl);
      if (hasTrig('OnObjectModify')) void env.fireObjectTrigger?.('OnObjectModify', obj.id, recId);
    });
    ctrl.addEventListener('blur', () => {
      if (editable.isGlobal) editable.save();
      if (modifiedSinceFocus && hasTrig('OnObjectValidate')) void env.fireObjectTrigger?.('OnObjectValidate', obj.id, recId);
      if (modifiedSinceFocus && hasTrig('OnObjectSave')) void env.fireObjectTrigger?.('OnObjectSave', obj.id, recId);
      if (hasTrig('OnObjectExit')) void env.fireObjectTrigger?.('OnObjectExit', obj.id, recId);
    });
    ctrl.addEventListener('keydown', (e: KeyboardEvent) => {
      if (hasTrig('OnObjectKeystroke') && !e.metaKey && !e.ctrlKey && e.key.length === 1) {
        void env.fireObjectTrigger?.('OnObjectKeystroke', obj.id, recId);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        editable.save();
      } else if (!editable.multiline && e.key === 'Enter' && (editable.isGlobal || portalRowOf(rec) || (env.view.draftRecordId === recId && env.view.draft.size > 0))) {
        e.preventDefault();
        editable.save();
      }
    });
    return ctrl;
  }
  if ((display === 'checkbox' || display === 'radio') && list?.status === 'ready') {
    const raw = rawText(v);
    const chosen = new Set((raw ?? '').split(/\r\n|\r|\n/));
    const group = h('div', { class: `fm-field fm-choices`, role: 'group', tabindex: 0, 'aria-label': label, 'aria-readonly': 'true' });
    const options = new Set<string>();
    for (const e of list.entries) {
      if (e.separator) continue;
      options.add(e.value);
      group.append(h('label', { class: 'fm-choice' }, h('input', { type: display === 'radio' ? 'radio' : 'checkbox', disabled: true, checked: !empty && chosen.has(e.value), tabindex: -1 }), h('span', { text: e.display })));
    }
    // A stored value that maps to no option, a cell notice or a refused cell is shown, not dropped.
    const unmapped = raw === undefined ? [] : [...chosen].filter((x) => x !== '' && !options.has(x));
    const why = problem ?? (shown.ok ? shown.notice : undefined);
    if (unmapped.length || why) {
      const extra = h('span', { class: 'fm-choice-extra', text: shown.ok ? shown.text : '' });
      group.append(extra);
      if (why) {
        const reason = reasonText(why);
        group.title = reason;
        group.dataset.notice = why;
        group.setAttribute('aria-label', `${label}: ${shown.ok ? `${shown.text} (${reason})` : reason}`);
        extra.append(h('span', { class: 'fm-na-mark-inline', 'aria-hidden': 'true', text: ' ⚠' }));
        group.addEventListener('click', () => env.notice(`${label}: ${reason}`));
      }
    }
    readOnlyKeys(group, env);
    return group;
  }
  const el = h('div', { class: `fm-field fm-${display}`, role: 'textbox', 'aria-readonly': 'true', tabindex: 0, 'aria-label': label });
  if (obj.concealed || (v as { status?: string } | undefined)?.status === 'concealed') el.textContent = empty ? '' : '••••••';
  else if (problem) {
    el.classList.add('fm-field-na');
    el.title = reasonText(problem);
    el.setAttribute('aria-label', `${label}: ${reasonText(problem)}`);
    el.append(h('span', { class: 'fm-na-mark', 'aria-hidden': 'true', text: '⚠' }));
    el.addEventListener('click', () => env.notice(`${label}: ${reasonText(problem)}`));
  } else if (shown.ok) {
    let text = shown.text;
    if ((display === 'popup' || display === 'dropdown' || display === 'checkbox' || display === 'radio') && obj.valueListId !== undefined) {
      if (list?.status === 'ready') {
        const raw = rawText(v);
        const hit = list.entries.find((e) => !e.separator && e.value === raw);
        if (hit) text = hit.display;
      } else if (list?.status === 'unavailable' && !empty) {
        el.title = `Value list unavailable: ${list.reason}`;
        el.classList.add('fm-list-na');
      }
    }
    el.textContent = text;
    if (shown.notice) {
      const why = reasonText(shown.notice);
      el.title = why;
      el.setAttribute('aria-label', `${label}: ${text} (${why})`);
      el.dataset.notice = shown.notice;
      el.append(h('span', { class: 'fm-na-mark', 'aria-hidden': 'true', text: '⚠' }));
      el.addEventListener('click', () => env.notice(`${label}: ${why}`));
    }
  }
  if (display === 'popup' || display === 'dropdown') el.append(h('span', { class: 'fm-popup-arrow', 'aria-hidden': 'true', text: '▾' }));
  readOnlyKeys(el, env);
  return el;
}

function drawField(obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number): HTMLElement {
  const b = obj.binding;
  const label = b ? fieldLabel(env.file, b, false) : 'field';
  const v = valueOf(rec, obj);
  const width = obj.bounds.right - obj.bounds.left;
  const height = obj.bounds.bottom - obj.bounds.top;
  // A binding we cannot serve, with no value from the server either, is an honest notice.
  if (v === undefined && b?.capability?.status && b.capability.status !== 'supported') return unavailable(obj, b.capability.reason, env, dx, dy);
  const reps = Math.max(1, b?.repetitions ?? 1);
  const wrap = h('div', { class: 'fm-obj fm-field-wrap', 'data-object-id': obj.id, 'data-binding': b ? labelKey(b.occurrenceId, b.fieldId) : undefined });
  place(wrap, obj.bounds.left - dx, obj.bounds.top - dy, width, height);
  if (height > 34 && reps === 1) wrap.classList.add('fm-multiline');
  if (env.inspectField && b) {
    wrap.addEventListener('dblclick', () => env.inspectField!(b));
    wrap.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') env.inspectField!(b);
    });
  }
  const tip = rec?.extras?.[String(obj.id)]?.tooltip;
  if (tip) wrap.title = tip;
  if (reps === 1) {
    wrap.append(styled(fieldControl(obj, v, env, label, rec), obj));
  } else {
    // The server sends the first shown repetition's cell with all shown repetitions in `repetitions`.
    const cells = (v as { repetitions?: unknown[] } | undefined)?.repetitions;
    const first = b?.repetition ?? 1;
    const tableId = b ? env.file.occurrenceTables.get(b.occurrenceId) : undefined;
    const field = tableId !== undefined ? env.file.tables.find((t) => t.id === tableId)?.fields?.find((f: any) => f.id === b.fieldId) : undefined;
    const canEditRep = !!rec && !portalRowOf(rec) && !!env.editRepeatingField && b?.occurrenceId === env.view.model.occurrenceId
      && field && field.kind === 'normal' && !field.global && field.type !== 'container' && !obj.concealed;
    if (canEditRep) {
      const dirtyReps = new Set<number>();
      const vals = Array.from({ length: reps }, (_, i) => {
        const rep = first + i;
        const dKey = rep <= 1 ? String(field.id) : `${field.id}[${rep}]`;
        if (env.view.draftRecordId === rec.recordId && env.view.draft.has(dKey)) {
          dirtyReps.add(rep);
          return env.view.draft.get(dKey) ?? '';
        }
        const rv = cells ? cells[i] : i === 0 ? v : null;
        return rawText(rv) ?? '';
      });
      const ctrl = renderRepeatingFieldControl({
        fieldId: field.id,
        recordId: rec.recordId,
        startRepetition: first,
        count: reps,
        orientation: width > height * 1.5 ? 'horizontal' : 'vertical',
        values: vals,
        dirtyReps,
        label,
        onChange: (rep, val, el) => env.editRepeatingField!(rec.recordId, field.id, rep, val, el),
        onSave: () => env.saveRecord?.(rec.recordId),
      });
      wrap.append(styled(ctrl, obj));
    } else {
      for (let i = 0; i < reps; i++) {
        const rv = cells ? cells[i] : i === 0 || (v as { status?: string } | undefined)?.status !== 'value' ? v : null;
        const c = fieldControl(obj, rv, env, `${label} [${first + i}]`);
        c.style.height = `${height / reps}px`;
        wrap.append(styled(c, obj));
      }
    }
  }
  return wrap;
}

/** Native style of the object on its control (box, text, and interactive states). */
function styled(el: HTMLElement, obj: any): HTMLElement {
  applyResolved(el, obj.resolvedStyle);
  applyInteractiveStates(el, obj.resolvedStyle);
  return el;
}

function drawTabs(obj: any, rec: RecordData | undefined, env: RenderEnv, host: HTMLElement, dx: number, dy: number): void {
  const panels = (obj.children ?? []).filter((c: any) => c.kind === 'tab-panel');
  const active = env.view.tabs.get(obj.id) ?? obj.defaultPanelId ?? panels[0]?.id;
  const box = h('div', { class: 'fm-obj fm-tabcontrol', 'data-object-id': obj.id });
  place(box, obj.bounds.left - dx, obj.bounds.top - dy, obj.bounds.right - obj.bounds.left, obj.bounds.bottom - obj.bounds.top);
  applyBox(box, stylePart(obj.resolvedStyle, 'self'));
  applyBox(box, stylePart(obj.resolvedStyle, 'panel'));
  const strip = h('div', { class: 'fm-tabstrip', role: 'tablist' });
  const tabStyle = stylePart(obj.resolvedStyle, 'tab');
  const hasPanelSwitch = (obj.objectTriggers ?? []).some((t: any) => t.event === 'OnPanelSwitch');
  const switchTab = async (panelId: number) => {
    if (panelId === active) return;
    if (hasPanelSwitch && env.fireObjectTrigger) {
      const ok = await env.fireObjectTrigger('OnPanelSwitch', obj.id, rec?.recordId);
      if (!ok) return;
    }
    env.view.tabs.set(obj.id, panelId);
    env.rerender();
    (document.querySelector(`.fm-tab[data-object-id="${panelId}"]`) as HTMLElement | null)?.focus();
  };
  for (const p of panels) {
    const selected = p.id === active;
    strip.append(h('button', {
      type: 'button', role: 'tab', class: 'fm-tab', 'aria-selected': selected ? 'true' : 'false', tabindex: selected ? 0 : -1, 'data-object-id': p.id,
      text: p.tabLabel ?? p.text ?? `Panel ${p.id}`,
      onclick: () => { void switchTab(p.id); },
      onkeydown: (e: KeyboardEvent) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const i = panels.findIndex((x: any) => x.id === p.id);
        const next = panels[(i + (e.key === 'ArrowRight' ? 1 : panels.length - 1)) % panels.length];
        void switchTab(next.id);
      },
    }));
  }
  for (const t of Array.from(strip.children) as HTMLElement[]) {
    applyBox(t, tabStyle);
    applyText(t, tabStyle ?? stylePart(obj.resolvedStyle, 'self'));
  }
  box.append(strip);
  host.append(box);
  const panel = panels.find((p: any) => p.id === active);
  if (panel) drawObjects(host, panel.children ?? [], rec, env, dx, dy);
}

/** Draw one object (and its children) into `host`, offset by (dx, dy) from layout coordinates. */
export function drawObject(host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx = 0, dy = 0): void {
  const p = presentationOf(obj, rec);
  if (!p.visible) return;
  const before = host.childElementCount;
  drawVisible(host, p.obj, rec, env, dx, dy);
  if (dx === 0 && host.classList.contains('fm-canvas')) anchor(host, before, obj);
  if (p.failure && host.childElementCount > before) {
    const mark = formattingMark(obj, p.failure, env);
    mark.style.left = `${obj.bounds.right - dx - 14}px`;
    mark.style.top = `${obj.bounds.top - dy}px`;
    host.append(mark);
  }
}

/**
 * One per-record presentation decision for every view (form, list, table, portal rows):
 * 1. visibility — anything the server did not positively decide as visible is not drawn at all (no revealing box);
 * 2. style — an applied conditional overlay replaces the static style for this record only (fresh elements per
 *    record, so nothing carries over); otherwise the static resolvedStyle;
 * 3. an unsupported/failed rule is reported (static style shown).
 */
export function presentationOf(obj: any, rec: RecordData | undefined): { visible: boolean; obj: any; failure?: { status: string; reason?: string } } {
  const hide = obj.hide ?? { kind: 'none' };
  if (hide.kind === 'constant' && hide.hidden) return { visible: false, obj };
  if (hide.kind === 'undecoded' || (hide.kind === 'formula' && !rec)) return { visible: false, obj };
  const pres = rec?.presentation.get(obj.id);
  if (pres && pres.visibility !== 'visible') return { visible: false, obj };
  if (rec?.hidden.has(obj.id) || isHidden(valueOf(rec, obj))) return { visible: false, obj };
  const status = pres?.formattingStatus?.status;
  let styled = pres?.style && status === 'applied' ? { ...obj, resolvedStyle: pres.style } : obj;
  // A simple server-evaluated overlay ({ fillColor, textColor, bold, italic, underline }) for this record only.
  const overlay = (rec as { conditionalStyles?: Record<string, unknown> } | undefined)?.conditionalStyles?.[String(obj.id)];
  if (overlay) styled = { ...styled, resolvedStyle: withOverlay(styled.resolvedStyle, overlay) };
  return status === 'unsupported' || status === 'error' ? { visible: true, obj: styled, failure: { status, reason: pres.formattingStatus.reason } } : { visible: true, obj: styled };
}

/** Compact ⚠: the object's conditional formatting was not applied (static style shown). */
function formattingMark(obj: any, failure: { status: string; reason?: string }, env: RenderEnv): HTMLElement {
  const text = reasonText(failure.status === 'error' ? 'formatting-error' : 'formatting-unsupported');
  const rule = failure.reason && /^rule-(\d+)/.exec(failure.reason);
  const full = rule ? `${text} (rule ${rule[1]})` : text;
  return h('button', { type: 'button', class: 'fm-format-mark', title: full, 'aria-label': full, 'data-object-id': obj.id, 'data-formatting': failure.status, text: '⚠', onclick: (e: Event) => { e.stopPropagation(); env.notice(full); } });
}

// ---- responsive anchoring ----
// Objects anchored right/bottom keep their distance to the canvas edges (stretching when anchored on both sides).
const layoutDims = new WeakMap<HTMLElement, { width: number; height: number }>();

function anchor(host: HTMLElement, from: number, obj: any): void {
  const dims = layoutDims.get(host);
  const a = obj.anchors;
  if (!dims || (!a?.right && !a?.bottom)) return;
  const effObj = dims.height > 0 ? obj : { ...obj, anchors: { ...a, bottom: false } };
  for (let i = from; i < host.childElementCount; i++) {
    const el = host.children[i] as HTMLElement;
    if (el.dataset.objectId !== String(obj.id)) continue;
    applyAnchors(el, effObj, dims.width, dims.height);
  }
}

function hasRightAnchor(objects: any[] | undefined): boolean {
  return (objects ?? []).some((o) => o.anchors?.right);
}

function hasBottomAnchor(objects: any[] | undefined): boolean {
  return (objects ?? []).some((o) => o.anchors?.bottom);
}

// ---- buttons, button bars, popovers, slide controls, web viewers ----

/** Click behavior of a supported button, or the reason it cannot act here. */
function buttonAction(obj: any, rec: RecordData | undefined, env: RenderEnv): { run?: () => void; title?: string; reason?: string } {
  const a = obj.action;
  if (!a) return {};
  if (a.step === 'Perform Script' && a.scriptId !== undefined) {
    return env.runButton ? { run: () => env.runButton!(obj, rec?.recordId), title: a.scriptName ? `Run script: ${a.scriptName}` : undefined } : { reason: 'script-action-not-run' };
  }
  const nav = a.navigation;
  if (nav?.kind === 'layout') return env.navigateLayout ? { run: () => env.navigateLayout!(nav.layoutId) } : { reason: 'navigation-unavailable' };
  if (nav?.kind === 'related') return env.openRelated ? { run: () => env.openRelated!(obj, rec?.recordId) } : { reason: 'navigation-unavailable' };
  if (nav?.kind === 'close-popover') {
    return { run: () => { env.view.tabs.clear(); env.rerender(); }, title: 'Close Popover' };
  }
  if (nav) {
    return env.runNavAction
      ? { run: () => env.runNavAction!(nav, rec?.recordId), title: a.step || nav.kind }
      : { reason: 'navigation-unavailable' };
  }
  return { reason: 'script-action-not-run' };
}

function buildButtonContent(el: HTMLElement, label: string, obj: any, active: boolean, env: RenderEnv): void {
  const ic = obj.icon;
  const showIcon = ic && ic.display !== 'label' && typeof ic.imageId === 'number' && !!env.imageUrl;
  const showText = !showIcon || ic.display !== 'icon';
  if (!showIcon) {
    el.textContent = label;
    return;
  }
  const dir = ic.display === 'right' ? 'right' : ic.display === 'top' ? 'top' : ic.display === 'bottom' ? 'bottom' : ic.display === 'icon' ? 'only' : 'left';
  el.classList.add(`fm-btn-icon-${dir}`);
  const st = iconStyle(obj.resolvedStyle, active);
  const url = env.imageUrl!(ic.imageId);
  const px = typeof ic.size === 'number' && Number.isFinite(ic.size) && ic.size > 0 && ic.size <= 128 ? `${ic.size}px` : (st.size ?? '16px');
  const iconEl = h('span', { class: 'fm-icon', 'aria-hidden': 'true' });
  iconEl.style.width = px;
  iconEl.style.height = px;
  iconEl.style.backgroundColor = st.color ?? 'currentColor';
  iconEl.style.setProperty('-webkit-mask-image', `url("${url}")`);
  iconEl.style.setProperty('mask-image', `url("${url}")`);
  const textEl = showText && label ? h('span', { class: 'fm-btn-label', text: label }) : null;
  if (dir === 'right' || dir === 'bottom') {
    if (textEl) el.append(textEl);
    el.append(iconEl);
  } else {
    el.append(iconEl);
    if (textEl) el.append(textEl);
  }
}

function drawButton(host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number, extra: Record<string, string | undefined> = {}, active = false, dividerStyle?: any): void {
  const act = buttonAction(obj, rec, env);
  if (act.reason) return void host.append(unavailable(obj, act.reason, env, dx, dy));
  const extraLabel = rec?.extras?.[String(obj.id)]?.buttonLabel;
  const extraTip = rec?.extras?.[String(obj.id)]?.tooltip;
  const label = extraLabel !== undefined
    ? extraLabel
    : obj.merges
      ? mergedText(obj, rec, env).text
      : resolveClientSymbols(obj.text || obj.name || obj.action?.scriptName || '', env);
  const titleText = extraTip ?? act.title;
  const el = h('button', {
    type: 'button', class: 'fm-obj fm-button', 'data-object-id': obj.id,
    ...(obj.action?.scriptId !== undefined ? { 'data-script-id': String(obj.action.scriptId) } : {}),
    ...(obj.action?.navigation ? { 'data-navigation': obj.action.navigation.kind } : {}),
    ...(obj.name ? { 'data-object-name': obj.name } : {}),
    ...(titleText ? { title: titleText } : {}),
    ...(!label || obj.icon?.display === 'icon' ? { 'aria-label': label || obj.name || obj.action?.step || 'Button' } : {}),
    ...extra,
    onclick: (e: Event) => { e.stopPropagation(); act.run?.(); },
  });
  if (active) applyActiveResolved(el, obj.resolvedStyle);
  else applyResolved(el, obj.resolvedStyle);
  applyInteractiveStates(el, obj.resolvedStyle);
  if (dividerStyle?.border?.right) {
    const r = dividerStyle.border.right;
    if (typeof r.width === 'number') el.style.borderRightWidth = `${r.width}px`;
    if (typeof r.style === 'string') el.style.borderRightStyle = r.style;
    if (r.color && typeof r.color === 'object') el.style.borderRightColor = `rgba(${r.color.r}, ${r.color.g}, ${r.color.b}, ${r.color.alpha})`;
  }
  buildButtonContent(el, label, obj, active, env);
  host.append(place(el, obj.bounds.left - dx, obj.bounds.top - dy, obj.bounds.right - obj.bounds.left, obj.bounds.bottom - obj.bounds.top));
}

function drawButtonBar(host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number): void {
  const bar = h('div', { class: 'fm-obj fm-buttonbar', role: 'group', 'data-object-id': obj.id, ...(obj.name ? { 'aria-label': obj.name } : {}) });
  applyBox(bar, stylePart(obj.resolvedStyle, 'self'));
  host.append(place(bar, obj.bounds.left - dx, obj.bounds.top - dy, obj.bounds.right - obj.bounds.left, obj.bounds.bottom - obj.bounds.top));
  const divider = stylePart(obj.resolvedStyle, 'divider');
  const visible = (obj.children ?? []).map((seg: any) => ({ seg, p: presentationOf(seg, rec) })).filter((x: any) => x.p.visible);
  for (let i = 0; i < visible.length; i++) {
    const { seg, p } = visible[i];
    if (p.obj.capability?.status !== 'supported') { host.append(unavailable(p.obj, p.obj.capability?.reason, env, dx, dy)); continue; }
    const active = seg.id === obj.activeSegmentId;
    const isLast = i === visible.length - 1;
    drawButton(host, p.obj, rec, env, dx, dy, { 'aria-pressed': active ? 'true' : 'false', class: `fm-obj fm-button fm-segment${active ? ' fm-segment-active' : ''}` }, active, isLast ? undefined : divider);
  }
}

const openPopovers = (env: RenderEnv) => new Set(env.view.tabs.values());

function drawPopoverButton(host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number): void {
  const popover = (obj.children ?? []).find((c: any) => c.id === obj.popoverId) ?? walk(env.view.model.objects).find((c) => c.id === obj.popoverId);
  const open = !!popover && env.view.tabs.get(obj.id) === popover.id;
  const label = obj.merges ? mergedText(obj, rec, env).text : (obj.text || obj.name || '');
  const toggle = () => {
    if (!popover) return;
    if (open) env.view.tabs.delete(obj.id);
    else env.view.tabs.set(obj.id, popover.id);
    env.rerender();
    (document.querySelector(open ? `.fm-popover-button[data-object-id="${obj.id}"]` : `.fm-popover[data-object-id="${popover.id}"]`) as HTMLElement | null)?.focus();
  };
  const btn = h('button', {
    type: 'button', class: 'fm-obj fm-button fm-popover-button', 'data-object-id': obj.id, 'aria-haspopup': 'dialog', 'aria-expanded': open ? 'true' : 'false',
    ...(!label ? { 'aria-label': obj.name || 'Popover' } : {}), text: label, disabled: !popover,
    onclick: (e: Event) => { e.stopPropagation(); toggle(); },
  });
  applyResolved(btn, obj.resolvedStyle);
  applyInteractiveStates(btn, obj.resolvedStyle);
  host.append(place(btn, obj.bounds.left - dx, obj.bounds.top - dy, obj.bounds.right - obj.bounds.left, obj.bounds.bottom - obj.bounds.top));
  if (open && popover && (obj.children ?? []).includes(popover)) drawPopover(host, popover, rec, env, dx, dy, obj.id);
}

function drawPopover(host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number, buttonId?: number): void {
  const owner = buttonId ?? [...env.view.tabs.entries()].find(([, v]) => v === obj.id)?.[0];
  if (owner === undefined) return;
  const p = presentationOf(obj, rec);
  if (!p.visible) return;
  const pop = p.obj;
  const w = pop.bounds.right - pop.bounds.left, hgt = pop.bounds.bottom - pop.bounds.top;
  const title = pop.titleBar ? (pop.merges ? mergedText(pop, rec, env).text : pop.text ?? '') : '';
  const box = h('div', { class: 'fm-obj fm-popover', role: 'dialog', tabindex: -1, 'data-object-id': pop.id, 'aria-label': title || pop.name || 'Popover' });
  applyBox(box, stylePart(pop.resolvedStyle, 'self'));
  box.style.zIndex = '20';
  box.style.overflow = 'hidden';
  const close = () => {
    env.view.tabs.delete(owner);
    env.rerender();
    (document.querySelector(`.fm-popover-button[data-object-id="${owner}"]`) as HTMLElement | null)?.focus();
  };
  box.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    close();
  });
  box.addEventListener('click', (e: Event) => e.stopPropagation());
  if (title) {
    const bar = h('div', { class: 'fm-popover-title', text: title });
    applyText(bar, stylePart(pop.resolvedStyle, 'self'));
    box.append(bar);
  }
  // Children are drawn inside the popover box, offset by its origin, so they stay above the layout.
  drawObjects(box, pop.children ?? [], rec, env, pop.bounds.left, pop.bounds.top);
  host.append(place(box, pop.bounds.left - dx, pop.bounds.top - dy, w, hgt));
}

function drawSlides(host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number): void {
  const panels = (obj.children ?? []).filter((c: any) => c.kind === 'slide-panel');
  const current = env.view.tabs.get(obj.id);
  const index = Math.max(0, panels.findIndex((p: any) => p.id === current));
  const panel = panels[index];
  const w = obj.bounds.right - obj.bounds.left, hgt = obj.bounds.bottom - obj.bounds.top;
  const hasPanelSwitch = (obj.objectTriggers ?? []).some((t: any) => t.event === 'OnPanelSwitch');
  const go = async (i: number) => {
    if (!panels.length) return;
    const next = panels[(i + panels.length) % panels.length];
    if (next.id === panel?.id) return;
    if (hasPanelSwitch && env.fireObjectTrigger) {
      const ok = await env.fireObjectTrigger('OnPanelSwitch', obj.id, rec?.recordId);
      if (!ok) return;
    }
    env.view.tabs.set(obj.id, next.id);
    env.rerender();
    (document.querySelector(`.fm-slidecontrol[data-object-id="${obj.id}"]`) as HTMLElement | null)?.focus();
  };
  const box = h('div', {
    class: 'fm-obj fm-slidecontrol', role: 'region', tabindex: 0, 'data-object-id': obj.id, 'aria-roledescription': 'carousel',
    'aria-label': obj.name ? `${obj.name}: ${index + 1} of ${panels.length}` : `${index + 1} of ${panels.length}`,
    onkeydown: (e: KeyboardEvent) => {
      if (e.target !== box) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); go(index + 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); go(index - 1); }
    },
  });
  applyBox(box, stylePart(obj.resolvedStyle, 'self'));
  applyBox(box, stylePart(panel?.resolvedStyle, 'self'));
  if (obj.slide?.swipe !== false && panels.length > 1) {
    let startX: number | undefined;
    box.addEventListener('pointerdown', (e: PointerEvent) => { startX = e.clientX; });
    box.addEventListener('pointerup', (e: PointerEvent) => {
      if (startX === undefined) return;
      const d = e.clientX - startX;
      startX = undefined;
      if (Math.abs(d) > 40) go(index + (d < 0 ? 1 : -1));
    });
  }
  host.append(place(box, obj.bounds.left - dx, obj.bounds.top - dy, w, hgt));
  if (panel) drawObjects(host, panel.children ?? [], rec, env, dx, dy);
  if (obj.slide?.dots !== false && panels.length > 1) {
    const dots = h('div', { class: 'fm-slide-dots', role: 'tablist', 'data-object-id': obj.id });
    panels.forEach((p: any, i: number) => {
      const on = i === index;
      dots.append(h('button', { type: 'button', role: 'tab', class: `fm-slide-dot${on ? ' fm-slide-dot-active' : ''}`, 'aria-selected': on ? 'true' : 'false', 'aria-label': `${i + 1} of ${panels.length}`, tabindex: on ? 0 : -1, text: on ? '●' : '○', onclick: (e: Event) => { e.stopPropagation(); go(i); } }));
    });
    dots.style.position = 'absolute';
    dots.style.display = 'flex';
    dots.style.justifyContent = 'center';
    dots.style.gap = '4px';
    dots.style.zIndex = '5';
    host.append(place(dots, obj.bounds.left - dx, obj.bounds.bottom - dy - 16, w, 14));
  }
}

/** Sandboxed embedded web viewer: supports https/http iframes and data:text/html srcdoc. */
function decodeDataHtml(raw: string): string | undefined {
  const m = /^data:text\/html(?:;[^,]*)?,([\s\S]*)$/i.exec(raw);
  if (!m) return undefined;
  const isB64 = /;base64,/i.test(raw.slice(0, raw.indexOf(',') + 1));
  try {
    return isB64 ? atob(m[1]) : decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

function drawWebViewer(host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number): void {
  let url: string | undefined = obj.web?.url;
  if (!url && obj.web?.dynamic && rec) {
    const v = cellText(rec.cells[`web:${obj.id}`]);
    if (v) url = v;
  }
  const htmlDoc = url && /^data:text\/html/i.test(url) ? decodeDataHtml(url) : undefined;
  let safe: URL | undefined;
  if (!htmlDoc) {
    try {
      const u = url ? new URL(url) : undefined;
      if (u && (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) safe = u;
    } catch {
      safe = undefined;
    }
  }
  if (!htmlDoc && !safe) return void host.append(unavailable(obj, 'web-viewer-address-unavailable', env, dx, dy));
  const interactive = obj.web?.allowInteraction !== false;
  const extraTip = rec?.extras?.[String(obj.id)]?.tooltip;
  const card = h('div', {
    class: 'fm-obj fm-webviewer',
    'data-object-id': obj.id,
    role: 'group',
    'aria-label': obj.name || 'Web viewer',
    ...(extraTip ? { title: extraTip } : {}),
  });
  if (htmlDoc !== undefined) {
    const frame = document.createElement('iframe');
    frame.className = 'fm-webviewer-frame';
    frame.setAttribute('sandbox', interactive ? 'allow-scripts allow-forms' : '');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = obj.name || 'Web viewer';
    frame.srcdoc = htmlDoc;
    if (!interactive) frame.style.pointerEvents = 'none';
    card.append(frame);
  } else if (safe) {
    const frame = document.createElement('iframe');
    frame.className = 'fm-webviewer-frame';
    frame.setAttribute('sandbox', interactive ? 'allow-scripts allow-forms allow-popups allow-same-origin' : '');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = obj.name || safe.host;
    frame.src = safe.href;
    if (!interactive) frame.style.pointerEvents = 'none';
    const openLink = h('a', {
      href: safe.href,
      target: '_blank',
      rel: 'noopener noreferrer nofollow',
      referrerpolicy: 'no-referrer',
      class: 'fm-webviewer-open',
      title: `Open ${safe.host} in new tab`,
      'aria-label': `Open ${safe.host} in new tab`,
      text: '↗',
    });
    card.append(frame, openLink);
  }
  applyBox(card, stylePart(obj.resolvedStyle, 'self'));
  host.append(place(card, obj.bounds.left - dx, obj.bounds.top - dy, obj.bounds.right - obj.bounds.left, obj.bounds.bottom - obj.bounds.top));
}

/** Server-evaluated SVG chart (formulas stay on the server; client receives EvaluatedChartData only). */
function chartKey(obj: any, rec: RecordData | undefined, env: RenderEnv): string {
  const rev = env.view.revision ?? '0';
  return obj.chart?.dataSource === 'found-set' ? `${rev}:${obj.id}` : `${rev}:${obj.id}:${rec?.recordId ?? 0}`;
}

function drawChart(host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number): void {
  const width = obj.bounds.right - obj.bounds.left;
  const height = obj.bounds.bottom - obj.bounds.top;
  const key = chartKey(obj, rec, env);
  const entry = env.view.charts.get(key);
  if (!entry) {
    if (env.view.viewId) env.loadChart?.(obj, rec?.recordId);
    const loading = h('div', { class: 'fm-obj fm-chart-wrap fm-chart-loading', 'data-object-id': obj.id, text: 'Loading chart…' });
    applyBox(loading, stylePart(obj.resolvedStyle, 'self'));
    host.append(place(loading, obj.bounds.left - dx, obj.bounds.top - dy, width, height));
    return;
  }
  if (entry.status === 'loading') {
    const loading = h('div', { class: 'fm-obj fm-chart-wrap fm-chart-loading', 'data-object-id': obj.id, text: 'Loading chart…' });
    applyBox(loading, stylePart(obj.resolvedStyle, 'self'));
    host.append(place(loading, obj.bounds.left - dx, obj.bounds.top - dy, width, height));
    return;
  }
  if (entry.status === 'unavailable' || !entry.data) {
    host.append(unavailable(obj, entry.reason ?? 'chart', env, dx, dy));
    return;
  }
  const wrap = renderChartSvg(entry.data, width, height);
  wrap.classList.add('fm-obj');
  wrap.dataset.objectId = String(obj.id);
  applyBox(wrap, stylePart(obj.resolvedStyle, 'self'));
  host.append(place(wrap, obj.bounds.left - dx, obj.bounds.top - dy, width, height));
}

function drawVisible(host: HTMLElement, obj: any, rec: RecordData | undefined, env: RenderEnv, dx: number, dy: number): void {
  if (obj.capability?.status !== 'supported') return void host.append(unavailable(obj, obj.capability?.reason, env, dx, dy));
  const width = obj.bounds.right - obj.bounds.left;
  const height = obj.bounds.bottom - obj.bounds.top;
  switch (obj.kind) {
    case 'field':
      host.append(drawField(obj, rec, env, dx, dy));
      return;
    case 'text': {
      const merged = obj.merges ? mergedText(obj, rec, env) : undefined;
      const textContent = merged ? merged.text : resolveClientSymbols(obj.text ?? '', env);
      const el = h('div', { class: 'fm-obj fm-text', 'data-object-id': obj.id, text: textContent });
      const extraTip = rec?.extras?.[String(obj.id)]?.tooltip;
      if (extraTip) el.title = extraTip;
      if (merged?.gaps.length) {
        el.dataset.mergeGap = String(merged.gaps.length);
        el.title = [...new Set(merged.gaps)].map(reasonText).join('; ');
      }
      applyResolved(el, obj.resolvedStyle);
      host.append(place(el, obj.bounds.left - dx, obj.bounds.top - dy, width, height));
      return;
    }
    case 'rectangle': case 'rounded-rectangle': case 'oval': {
      const extraTip = rec?.extras?.[String(obj.id)]?.tooltip;
      const el = h('div', {
        class: `fm-obj fm-shape fm-${obj.kind}`,
        'data-object-id': obj.id,
        'aria-hidden': extraTip ? 'false' : 'true',
        ...(extraTip ? { title: extraTip } : {}),
      });
      applyBox(el, stylePart(obj.resolvedStyle, 'self'));
      host.append(place(el, obj.bounds.left - dx, obj.bounds.top - dy, width, height));
      return;
    }
    case 'line': {
      const extraTip = rec?.extras?.[String(obj.id)]?.tooltip;
      const selfStyle = stylePart(obj.resolvedStyle, 'self');
      const b = selfStyle?.border?.top ?? selfStyle?.border?.left ?? selfStyle?.border?.bottom ?? selfStyle?.border?.right;
      const strokeWidth = typeof b?.width === 'number' && b.width > 0 ? b.width : 1;
      const strokeColor = b?.color && typeof b.color === 'object'
        ? `rgba(${b.color.r}, ${b.color.g}, ${b.color.b}, ${b.color.alpha})`
        : '#666';
      const svgW = Math.max(width, strokeWidth);
      const svgH = Math.max(height, strokeWidth);
      const el = h('div', {
        class: 'fm-obj fm-shape fm-line',
        'data-object-id': obj.id,
        'aria-hidden': extraTip ? 'false' : 'true',
        ...(extraTip ? { title: extraTip } : {}),
      });
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'fm-line-svg');
      svg.setAttribute('width', String(svgW));
      svg.setAttribute('height', String(svgH));
      svg.setAttribute('viewBox', `0 0 ${svgW} ${svgH}`);
      const line = document.createElementNS(ns, 'line');
      if (height <= 2) {
        line.setAttribute('x1', '0');
        line.setAttribute('y1', String(svgH / 2));
        line.setAttribute('x2', String(svgW));
        line.setAttribute('y2', String(svgH / 2));
      } else if (width <= 2) {
        line.setAttribute('x1', String(svgW / 2));
        line.setAttribute('y1', '0');
        line.setAttribute('x2', String(svgW / 2));
        line.setAttribute('y2', String(svgH));
      } else {
        line.setAttribute('x1', '0');
        line.setAttribute('y1', '0');
        line.setAttribute('x2', String(svgW));
        line.setAttribute('y2', String(svgH));
      }
      line.setAttribute('stroke', strokeColor);
      line.setAttribute('stroke-width', String(strokeWidth));
      if (b?.style === 'dashed') line.setAttribute('stroke-dasharray', `${strokeWidth * 4} ${strokeWidth * 3}`);
      else if (b?.style === 'dotted') line.setAttribute('stroke-dasharray', `${strokeWidth} ${strokeWidth * 2}`);
      svg.append(line);
      el.append(svg);
      host.append(place(el, obj.bounds.left - dx, obj.bounds.top - dy, svgW, svgH));
      return;
    }
    case 'graphic': {
      const extraTip = rec?.extras?.[String(obj.id)]?.tooltip;
      const el = h('div', { class: 'fm-obj fm-shape fm-graphic', 'data-object-id': obj.id, ...(extraTip ? { title: extraTip } : {}) });
      applyBox(el, stylePart(obj.resolvedStyle, 'self'));
      if (obj.graphicImageId !== undefined && env.imageUrl) {
        const img = h('img', { class: 'fm-graphic-img', src: env.imageUrl(obj.graphicImageId), alt: obj.name || '', loading: 'lazy' });
        el.append(img);
      }
      host.append(place(el, obj.bounds.left - dx, obj.bounds.top - dy, width, height));
      return;
    }
    case 'group':
      drawObjects(host, obj.children ?? [], rec, env, dx, dy);
      return;
    case 'tab-control':
      drawTabs(obj, rec, env, host, dx, dy);
      return;
    case 'portal':
      host.append(drawPortal(obj, rec, env, dx, dy, drawObject));
      return;
    case 'button':
      drawButton(host, obj, rec, env, dx, dy);
      return;
    case 'button-bar':
      drawButtonBar(host, obj, rec, env, dx, dy);
      return;
    case 'popover-button':
      drawPopoverButton(host, obj, rec, env, dx, dy);
      return;
    case 'popover':
      // A popover outside its button's children is drawn where it stands, only while open.
      if (openPopovers(env).has(obj.id)) drawPopover(host, obj, rec, env, dx, dy);
      return;
    case 'slide-control':
      drawSlides(host, obj, rec, env, dx, dy);
      return;
    case 'web-viewer':
      drawWebViewer(host, obj, rec, env, dx, dy);
      return;
    case 'chart':
      drawChart(host, obj, rec, env, dx, dy);
      return;
    default:
      host.append(unavailable(obj, obj.kind, env, dx, dy));
  }
}

export function drawObjects(host: HTMLElement, objects: any[], rec: RecordData | undefined, env: RenderEnv, dx = 0, dy = 0): void {
  for (const o of objects) drawObject(host, o, rec, env, dx, dy);
}

function partOf(parts: any[], obj: any): any {
  let found = parts[0];
  for (const p of parts) if (obj.bounds.top >= p.top) found = p;
  return found;
}

function layoutWidth(model: any): number {
  return model.width ?? Math.max(400, ...walk(model.objects).map((o) => o.bounds.right));
}

function partBand(p: any, top: number, width: number, stretch = false): HTMLElement {
  const el = h('div', { class: `fm-part fm-part-${p.kind}`, 'data-part': p.kind });
  applyBox(el, stylePart(p.resolvedStyle, 'self'));
  place(el, 0, top, width, p.height);
  if (stretch) {
    el.style.width = 'auto';
    el.style.right = '0px';
  }
  return el;
}

const isSubSummary = (p: any) => p.kind === 'sub-summary-leading' || p.kind === 'sub-summary-trailing';
const isGrandSummary = (p: any) => p.kind === 'leading-grand-summary' || p.kind === 'trailing-grand-summary';

function withGrandSummaries(rec: RecordData | undefined, env: RenderEnv): RecordData | undefined {
  const gs = env.view.grandSummaries;
  if (!gs || !Object.keys(gs).length) return rec;
  if (!rec) return { recordId: 0, cells: { ...gs }, hidden: new Set(), presentation: new Map() };
  const merged = { ...rec.cells };
  for (const [k, v] of Object.entries(gs)) {
    if (!rec.hidden.has(Number(k)) && !(k in merged)) merged[k] = v;
  }
  return { ...rec, cells: merged };
}

/** Group key of a record for a sub-summary's break field (cell `break:<occ>:<field>`, else a bound object's cell). */
function breakKey(rec: RecordData | undefined, part: any, env: RenderEnv): string | undefined {
  const bf = part.breakField;
  if (!rec || !bf) return undefined;
  const v = fieldValue(rec, env, bf.occurrenceId, bf.fieldId, `break:${bf.occurrenceId}:${bf.fieldId}`);
  return v === undefined ? undefined : (rawText(v) ?? cellText(v) ?? '');
}

/** Sub-summary parts shown in list view: those whose break field is in the current sort. */
function activeSubSummaries(parts: any[], env: RenderEnv): any[] {
  return parts.filter((p) => isSubSummary(p) && p.capability?.status === 'supported' && p.breakField
    && env.view.sort.some((k) => k.occurrenceId === p.breakField.occurrenceId && k.fieldId === p.breakField.fieldId));
}

/** Objects of a sub-summary band: per-group totals are not computed, so summary-field values are a notice. */
function subSummaryObjects(objects: any[]): any[] {
  const mark = (o: any): any => {
    if (o.binding?.evaluation === 'summary') return { ...o, capability: { status: 'unsupported', reason: 'sub-summary-total' } };
    return o.children ? { ...o, children: o.children.map(mark) } : o;
  };
  return objects.map(mark);
}

/** Render the layout for the view's current record (form), the loaded records (list) or a table. */
export function renderLayout(env: RenderEnv): HTMLElement {
  const { model } = env.view;
  const activeView: 'form' | 'list' | 'table' = env.view.viewAs ?? model.view ?? 'form';
  const width = layoutWidth(model);
  const parts: any[] = [...(model.parts ?? [])].sort((a, b) => a.top - b.top);
  const canvas = h('div', { class: 'fm-canvas', 'data-layout-id': model.layoutId, 'data-theme-id': model.themeId ?? '', 'data-view': activeView });
  const themeName = model.themeId !== undefined ? (env.file.themes.get(model.themeId)?.name ?? env.file.themes.get(model.themeId)?.displayName) : undefined;
  if (themeName) canvas.dataset.themeName = themeName;
  canvas.style.width = `${width}px`;
  // Right-anchored objects follow the window: the canvas fills the available width, never narrower than the layout.
  const allObjects = walk(model.objects);
  const stretch = activeView === 'table' || hasRightAnchor(allObjects);
  const stretchBottom = activeView === 'form' && hasBottomAnchor(allObjects);
  if (stretch) {
    canvas.style.width = '100%';
    canvas.style.minWidth = `${width}px`;
    canvas.dataset.anchored = 'true';
  }
  applyBox(canvas, stylePart(model.resolvedStyle, 'self'));
  const rec = env.view.records[env.view.index];
  const body = parts.find((p) => p.kind === 'body');
  if (activeView === 'form' || !body) {
    const height = parts.reduce((m, p) => Math.max(m, p.top + p.height), 0);
    canvas.style.height = `${height}px`;
    if (stretchBottom) {
      canvas.style.minHeight = `${height}px`;
      canvas.dataset.anchored = 'true';
    }
    if (stretch || stretchBottom) layoutDims.set(canvas, { width, height });
    for (const p of parts) {
      const bandEl = partBand(p, p.top, width, stretch);
      if (isGrandSummary(p)) bandEl.classList.add('fm-grand-summary');
      canvas.append(bandEl);
    }
    drawObjects(canvas, model.objects ?? [], withGrandSummaries(rec, env), env);
    return canvas;
  }
  if (stretch) layoutDims.set(canvas, { width, height: 0 });
  const byPart = new Map<any, any[]>();
  for (const o of model.objects ?? []) {
    const p = partOf(parts, o);
    byPart.set(p, [...(byPart.get(p) ?? []), o]);
  }
  // Sub-summary parts never draw as fixed bands: in list view they repeat per group of the sorted break field.
  const before = parts.filter((p) => p.top < body.top && !isSubSummary(p));
  const after = parts.filter((p) => p.top > body.top && !isSubSummary(p));
  const subs = activeView === 'list' ? activeSubSummaries(parts, env) : [];
  const leading = subs.filter((p) => p.kind === 'sub-summary-leading');
  const trailing = subs.filter((p) => p.kind === 'sub-summary-trailing');
  let y = 0;
  const band = (p: any, r: RecordData | undefined, group?: string) => {
    const el = partBand(p, y, width, stretch);
    el.classList.add('fm-sub-summary');
    if (group !== undefined) el.dataset.group = group;
    canvas.append(el);
    drawObjects(canvas, subSummaryObjects(byPart.get(p) ?? []), r, env, 0, p.top - y);
    y += p.height;
  };
  for (const p of before) {
    const bandEl = partBand(p, y, width, stretch);
    if (isGrandSummary(p)) bandEl.classList.add('fm-grand-summary');
    canvas.append(bandEl);
    drawObjects(canvas, byPart.get(p) ?? [], isGrandSummary(p) ? withGrandSummaries(rec, env) : rec, env, 0, p.top - y);
    y += p.height;
  }
  if (activeView === 'table') {
    const grid = renderTable(env, byPart.get(body) ?? []);
    if (before.length === 0 && after.length === 0) {
      // Pure table view: flow naturally so height never clips tall rows or leaves dead whitespace.
      grid.classList.add('fm-table-flow');
      canvas.style.height = 'auto';
      canvas.style.overflow = 'visible';
      canvas.append(grid);
      return canvas;
    }
    grid.classList.add('fm-table-flow');
    grid.style.marginTop = `${y}px`;
    canvas.append(grid);
    for (const p of after) {
      const bandWrap = h('div', { class: 'fm-table-after-band' });
      bandWrap.style.position = 'relative';
      bandWrap.style.height = `${p.height}px`;
      const bandEl = partBand(p, 0, width, stretch);
      if (isGrandSummary(p)) bandEl.classList.add('fm-grand-summary');
      bandWrap.append(bandEl);
      drawObjects(bandWrap, byPart.get(p) ?? [], isGrandSummary(p) ? withGrandSummaries(rec, env) : rec, env, 0, p.top);
      canvas.append(bandWrap);
    }
    canvas.style.height = 'auto';
    canvas.style.overflow = 'visible';
    return canvas;
  } else {
    const rows = env.view.records.length || 1;
    const recs = env.view.records;
    for (let i = 0; i < rows; i++) {
      const r = recs[i];
      // Leading sub-summaries open a group when the break value changes (outer parts first).
      for (const p of leading) {
        const k = breakKey(r, p, env);
        if (k !== undefined && (i === 0 || breakKey(recs[i - 1], p, env) !== k)) band(p, r, k);
      }
      const row = partBand(body, y, width, stretch);
      row.classList.add('fm-list-row');
      if (r) row.dataset.recordId = String(r.recordId);
      if (r && i === env.view.index) row.classList.add('fm-current');
      if (r) row.addEventListener('click', () => env.select(i));
      canvas.append(row);
      drawObjects(canvas, byPart.get(body) ?? [], r, env, 0, body.top - y);
      y += body.height;
      // Trailing sub-summaries close a group; the last loaded group stays open while more records can follow.
      for (const p of trailing) {
        const k = breakKey(r, p, env);
        const last = i === rows - 1;
        if (k !== undefined && ((last && !env.view.next) || (!last && breakKey(recs[i + 1], p, env) !== k))) band(p, r, k);
      }
    }
    if (env.view.next) {
      canvas.append(place(h('button', { type: 'button', class: 'fm-more', text: 'More records', onclick: () => env.loadMore() }), 8, y + 4, 140, 24));
      y += 32;
    }
  }
  for (const p of after) {
    const bandEl = partBand(p, y, width, stretch);
    if (isGrandSummary(p)) bandEl.classList.add('fm-grand-summary');
    canvas.append(bandEl);
    drawObjects(canvas, byPart.get(p) ?? [], isGrandSummary(p) ? withGrandSummaries(rec, env) : rec, env, 0, p.top - y);
    y += p.height;
  }
  canvas.style.height = `${y}px`;
  return canvas;
}

/** Collect field objects for Table view columns, excluding fields nested inside portals or popovers. */
function collectTableFields(objects: any[] | undefined): any[] {
  const out: any[] = [];
  const visit = (list: any[] | undefined) => {
    for (const o of list ?? []) {
      if (o.kind === 'portal' || o.kind === 'popover' || o.kind === 'popover-button') continue;
      if (o.kind === 'field' && o.binding && !(o.hide?.kind === 'constant' && o.hide.hidden)) out.push(o);
      else if (o.children?.length) visit(o.children);
    }
  };
  visit(objects);
  return out;
}

/** Table view: one column per body field (excluding portal children), inline editable, sortable headers. */
function renderTable(env: RenderEnv, bodyObjects: any[]): HTMLElement {
  const order = new Map<number, number>((env.view.model.tabOrder ?? []).map((id: number, i: number) => [id, i]));
  let cols = collectTableFields(bodyObjects)
    .sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9) || a.bounds.left - b.bounds.left || a.bounds.top - b.bounds.top);
  // If body has no non-portal fields (e.g., fields placed in header/footer), use all non-portal layout fields.
  if (cols.length === 0) {
    cols = collectTableFields(env.view.model.objects)
      .sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9) || a.bounds.left - b.bounds.left || a.bounds.top - b.bounds.top);
  }
  // Fallback for blank/utility layouts with no field objects anywhere: synthesize columns from base table fields.
  if (cols.length === 0 && env.view.model.tableId !== undefined) {
    const tbl = env.file.tables.find((t) => t.id === env.view.model.tableId);
    cols = (tbl?.fields ?? [])
      .filter((f: any) => f.kind !== 'summary')
      .map((f: any) => ({
        id: -f.id,
        kind: 'field',
        bounds: { left: 0, top: 0, right: 160, bottom: 24 },
        binding: { occurrenceId: env.view.model.occurrenceId, fieldId: f.id, capability: { status: 'supported' } },
        display: 'edit',
        syntheticTableCol: true,
      }));
  }
  const activeSort = env.view.sort?.[0];
  const wrap = h('div', { class: 'fm-table-wrap' });
  const table = h('table', { class: 'fm-table' });
  const head = h('tr', {}, h('th', { scope: 'col', class: 'fm-rowhead', 'aria-label': 'Record' }));
  for (const c of cols) {
    const label = fieldLabel(env.file, c.binding, c.binding.occurrenceId !== env.view.model.occurrenceId);
    const sameOcc = c.binding.occurrenceId === env.view.model.occurrenceId;
    const sortable = sameOcc && !!env.sortByField;
    const isSorted = sortable && activeSort?.fieldId === c.binding.fieldId;
    const isDesc = isSorted && (activeSort.direction === 'descending' || (activeSort.direction as string) === 'desc');
    const arrow = isSorted ? (isDesc ? ' ▼' : ' ▲') : '';
    const th = h('th', {
      scope: 'col',
      'data-object-id': c.id,
      'data-field-id': c.binding.fieldId,
      ...(sortable ? { class: 'fm-th-sortable', title: `Sort by ${label}` } : {}),
      ...(isSorted ? { 'aria-sort': isDesc ? 'descending' : 'ascending' } : {}),
      text: `${label}${arrow}`,
    });
    if (sortable) {
      th.addEventListener('click', (e: Event) => {
        e.stopPropagation();
        env.sortByField!(c.binding.fieldId);
      });
    }
    head.append(th);
  }
  table.append(h('thead', {}, head));
  const tbody = h('tbody');
  env.view.records.forEach((r, i) => {
    const isCurrent = i === env.view.index;
    const tr = h('tr', { class: isCurrent ? 'fm-current' : '', 'data-record-id': r.recordId, onclick: () => env.select(i) }, h('td', { class: 'fm-rowhead', text: String(i + 1) }));
    if (isCurrent) tr.setAttribute('aria-current', 'true');
    for (const c of cols) {
      const v = c.syntheticTableCol ? (r.cells?.[`f:${c.binding.fieldId}`] ?? r.fields?.[c.binding.fieldId]) : valueOf(r, c);
      const td = h('td', { 'data-object-id': c.id, 'data-field-id': c.binding.fieldId });
      const p = c.syntheticTableCol ? { visible: true, obj: c, failure: undefined } : presentationOf(c, r);
      const boundTableId = env.file.occurrenceTables.get(c.binding.occurrenceId);
      const boundField = boundTableId !== undefined ? env.file.tables.find((t) => t.id === boundTableId)?.fields?.find((f: any) => f.id === c.binding.fieldId) : undefined;
      if (!p.visible) {
        // not positively visible for this record: nothing shown
      } else if (v === undefined && c.binding.capability?.status !== 'supported') {
        td.classList.add('fm-field-na');
        td.title = reasonText(c.binding.capability?.reason);
        td.textContent = '⚠';
      } else if (boundField?.type === 'container' || (v && typeof v === 'object' && (v as any).type === 'container')) {
        const ref = v && typeof v === 'object' && (v as any).value && typeof (v as any).value === 'object' ? (v as any).value : undefined;
        const tId = ref?.tableId ?? boundTableId ?? 0;
        const rId = ref?.recordId ?? r.recordId;
        const fId = ref?.fieldId ?? c.binding.fieldId;
        const rep = ref?.repetition ?? c.binding.repetition ?? 1;
        const ctrl = renderContainerControl({
          value: v as any,
          tableId: tId,
          recordId: rId,
          fieldId: fId,
          repetition: rep,
          label: fieldLabel(env.file, c.binding),
          previewUrl: env.containerUrl && rId > 0 && tId > 0 && fId > 0 ? env.containerUrl({ tableId: tId, recordId: rId, fieldId: fId, repetition: rep }) : undefined,
          downloadUrl: env.containerDownloadUrl && rId > 0 && tId > 0 && fId > 0 ? env.containerDownloadUrl({ tableId: tId, recordId: rId, fieldId: fId, repetition: rep }) : undefined,
          writable: !!env.file.writable && !boundField?.global && rId > 0 && tId > 0 && fId > 0,
          onUpload: env.uploadContainer ? (f) => env.uploadContainer!(tId, rId, fId, rep, f) : undefined,
          onClear: env.clearContainer ? () => env.clearContainer!(tId, rId, fId, rep) : undefined,
        });
        ctrl.classList.add('fm-table-container');
        td.append(ctrl);
      } else {
        const self = stylePart(p.obj.resolvedStyle, 'self');
        applyText(td, self);
        applyText(td, stylePart(p.obj.resolvedStyle, 'text'));
        // Preserve active-row highlight on current row instead of clobbering it with an inline cell fill.
        if (!isCurrent) applyFill(td, self);
        const editable = editTarget(c, r, env, v);
        const display = c.display ?? 'edit';
        const list = listEntries(env, c.valueListId);
        const choice = display === 'checkbox' || display === 'radio' || display === 'dropdown' || display === 'popup';
        if (editable && choice && list?.status === 'ready') {
          const ctrl = choiceControl(c, editable, list, env, fieldLabel(env.file, c.binding));
          ctrl.classList.add('fm-table-cell-edit');
          ctrl.addEventListener('click', (e: Event) => { e.stopPropagation(); if (!isCurrent) env.select(i); });
          td.append(ctrl);
        } else if (editable && (display === 'edit' || display === 'dropdown' || display === 'popup' || display === 'calendar')) {
          const inp = h('input', {
            type: 'text',
            class: `fm-table-cell-edit${editable.dirty ? ' fm-dirty' : ''}${editable.isGlobal ? ' fm-global-edit' : ''}`,
            'aria-label': fieldLabel(env.file, c.binding),
            'data-field-id': String(editable.fieldId),
            'data-record-id': String(editable.recordId),
            autocomplete: 'off',
            spellcheck: 'false',
          }) as HTMLInputElement;
          inp.value = editable.current;
          inp.addEventListener('focus', () => { if (env.view.index !== i) env.select(i); });
          inp.addEventListener('click', (e: Event) => e.stopPropagation());
          inp.addEventListener('input', () => editable.write(inp.value, inp));
          inp.addEventListener('blur', () => {
            if (editable.isGlobal || (env.view.draftRecordId === editable.recordId && env.view.draft.size > 0)) {
              editable.save();
            }
          });
          inp.addEventListener('keydown', (e: KeyboardEvent) => {
            if (e.key === 'Enter' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's')) {
              e.preventDefault();
              editable.save();
            }
          });
          td.append(inp);
        } else {
          const s = show(v, c.format?.number);
          if (s.ok) {
            let text = s.text;
            if (list?.status === 'ready') text = list.entries.find((e) => !e.separator && e.value === rawText(v))?.display ?? text;
            td.textContent = text;
            if (s.notice) {
              td.title = reasonText(s.notice);
              td.dataset.notice = s.notice;
              td.append(h('span', { class: 'fm-cell-mark', 'aria-hidden': 'true', text: ' ⚠' }));
            }
          } else {
            td.classList.add('fm-field-na');
            td.title = reasonText(s.reason);
            td.textContent = '⚠';
          }
        }
        if (p.failure) {
          td.dataset.formatting = p.failure.status;
          td.append(formattingMark(c, p.failure, env));
        }
      }
      tr.append(td);
    }
    tbody.append(tr);
  });
  table.append(tbody);
  wrap.append(table);
  if (env.view.next) wrap.append(h('button', { type: 'button', class: 'fm-more fm-more-static', text: 'More records', onclick: () => env.loadMore() }));
  return wrap;
}

/** Objects the client shows as unavailable on this layout, for the capability summary. */
export function capabilityGaps(model: any, env?: RenderEnv): { id: number; kind: string; reason: string }[] {
  const out: { id: number; kind: string; reason: string }[] = [];
  for (const o of walk(model.objects)) {
    if (o.hide && o.hide.kind !== 'none') continue;
    let reason: string | undefined;
    if (o.capability?.status !== 'supported') reason = o.capability?.reason ?? 'unavailable';
    else if (o.kind === 'button' && o.action) reason = env ? buttonAction(o, undefined, env).reason : undefined;
    else if (o.binding && o.binding.capability?.status !== 'supported') reason = o.binding.capability?.reason;
    else if (o.merges?.some((m: any) => m.reason)) reason = o.merges.find((m: any) => m.reason).reason;
    if (reason) out.push({ id: o.id, kind: o.kind, reason: reasonText(reason) });
  }
  return out;
}
