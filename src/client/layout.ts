// Native layout renderer: draws a RenderModel (geometry, parts, objects, bindings, portals, tab panels) for the
// current record. Field controls are read-only. Objects the client cannot show faithfully become a capability notice
// in the object's own bounds; nothing is replaced with sample-specific content.
import type { RecordData } from './api.ts';
import { h, place } from './dom.ts';
import { rawText, show, type NumberFormat } from './format.ts';
import { drawPortal } from './portal.ts';
import { labelKey, type FileState, type ViewState } from './state.ts';
import { applyBox, applyFill, applyResolved, applyText, stylePart } from './theme.ts';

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
  saveRecord?(recordId?: number): void;
  /** Execute a supported Perform Script button object on the layout (C3). */
  runButton?(obj: any, recordId?: number): void;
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

function isEditableScalarField(obj: any, rec: RecordData | undefined, env: RenderEnv): { fieldId: number; type: string; multiline: boolean } | undefined {
  if (!env.editField || !rec) return undefined;
  const b = obj.binding;
  if (!b || b.occurrenceId !== env.view.model.occurrenceId || (b.repetitions ?? 1) !== 1 || obj.concealed || obj.portal) return undefined;
  const table = env.file.tables.find((t) => t.id === env.view.model.tableId);
  const field = table?.fields?.find((f: any) => f.id === b.fieldId);
  if (!field || field.kind !== 'normal' || field.global || (field.repetitions ?? 1) !== 1 || field.type === 'container') return undefined;
  const height = obj.bounds.bottom - obj.bounds.top;
  return { fieldId: field.id, type: field.type, multiline: height > 34 };
}

/** One repetition of a field control. */
function fieldControl(obj: any, v: unknown, env: RenderEnv, label: string, rec?: RecordData): HTMLElement {
  const fmt: NumberFormat | undefined = obj.format?.number;
  const list = listEntries(env, obj.valueListId);
  const shown = show(v, fmt);
  const empty = v === undefined;
  const problem = !empty && !shown.ok ? shown.reason : undefined;
  const display = obj.display ?? 'edit';
  const editable = !problem ? isEditableScalarField(obj, rec, env) : undefined;
  if (editable && rec && (display === 'edit' || display === 'dropdown' || display === 'popup' || !display)) {
    const recId = rec.recordId;
    const ownsDraft = env.view.draftRecordId === recId;
    const hasDraft = ownsDraft && env.view.draft.has(editable.fieldId);
    const currentText = hasDraft ? (env.view.draft.get(editable.fieldId) ?? '') : (rawText(v) ?? '');
    const ctrl = editable.multiline
      ? (h('textarea', { class: `fm-field fm-editable${hasDraft ? ' fm-dirty' : ''}`, 'aria-label': label, 'data-field-id': String(editable.fieldId), 'data-record-id': String(recId), spellcheck: 'false' }) as HTMLTextAreaElement)
      : (h('input', { type: 'text', class: `fm-field fm-editable${hasDraft ? ' fm-dirty' : ''}`, 'aria-label': label, 'data-field-id': String(editable.fieldId), 'data-record-id': String(recId), autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement);
    ctrl.value = currentText;
    ctrl.addEventListener('input', () => env.editField!(recId, editable.fieldId, ctrl.value, ctrl));
    ctrl.addEventListener('keydown', (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        env.saveRecord?.(recId);
      } else if (!editable.multiline && e.key === 'Enter' && env.view.draftRecordId === recId && env.view.draft.size > 0) {
        e.preventDefault();
        env.saveRecord?.(recId);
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
  if (reps === 1) {
    wrap.append(styled(fieldControl(obj, v, env, label, rec), obj));
  } else {
    // The server sends the first shown repetition's cell with all shown repetitions in `repetitions`.
    const cells = (v as { repetitions?: unknown[] } | undefined)?.repetitions;
    const first = b?.repetition ?? 1;
    for (let i = 0; i < reps; i++) {
      const rv = cells ? cells[i] : i === 0 || (v as { status?: string } | undefined)?.status !== 'value' ? v : null;
      const c = fieldControl(obj, rv, env, `${label} [${first + i}]`);
      c.style.height = `${height / reps}px`;
      wrap.append(styled(c, obj));
    }
  }
  return wrap;
}

/** Native style of the object on its control (box and text). */
function styled(el: HTMLElement, obj: any): HTMLElement {
  applyResolved(el, obj.resolvedStyle);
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
  for (const p of panels) {
    const selected = p.id === active;
    strip.append(h('button', {
      type: 'button', role: 'tab', class: 'fm-tab', 'aria-selected': selected ? 'true' : 'false', tabindex: selected ? 0 : -1, 'data-object-id': p.id,
      text: p.tabLabel ?? p.text ?? `Panel ${p.id}`,
      onclick: () => {
        env.view.tabs.set(obj.id, p.id);
        env.rerender();
        (document.querySelector(`.fm-tab[data-object-id="${p.id}"]`) as HTMLElement | null)?.focus();
      },
      onkeydown: (e: KeyboardEvent) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const i = panels.findIndex((x: any) => x.id === p.id);
        const next = panels[(i + (e.key === 'ArrowRight' ? 1 : panels.length - 1)) % panels.length];
        env.view.tabs.set(obj.id, next.id);
        env.rerender();
        (document.querySelector(`.fm-tab[data-object-id="${next.id}"]`) as HTMLElement | null)?.focus();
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
  const styled = pres?.style && status === 'applied' ? { ...obj, resolvedStyle: pres.style } : obj;
  return status === 'unsupported' || status === 'error' ? { visible: true, obj: styled, failure: { status, reason: pres.formattingStatus.reason } } : { visible: true, obj: styled };
}

/** Compact ⚠: the object's conditional formatting was not applied (static style shown). */
function formattingMark(obj: any, failure: { status: string; reason?: string }, env: RenderEnv): HTMLElement {
  const text = reasonText(failure.status === 'error' ? 'formatting-error' : 'formatting-unsupported');
  const rule = failure.reason && /^rule-(\d+)/.exec(failure.reason);
  const full = rule ? `${text} (rule ${rule[1]})` : text;
  return h('button', { type: 'button', class: 'fm-format-mark', title: full, 'aria-label': full, 'data-object-id': obj.id, 'data-formatting': failure.status, text: '⚠', onclick: (e: Event) => { e.stopPropagation(); env.notice(full); } });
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
      const el = h('div', { class: 'fm-obj fm-text', 'data-object-id': obj.id, text: obj.text ?? '' });
      applyResolved(el, obj.resolvedStyle);
      host.append(place(el, obj.bounds.left - dx, obj.bounds.top - dy, width, height));
      return;
    }
    case 'rectangle': case 'rounded-rectangle': case 'oval': case 'line': case 'graphic': {
      const el = h('div', { class: `fm-obj fm-shape fm-${obj.kind}`, 'data-object-id': obj.id, 'aria-hidden': 'true' });
      applyBox(el, stylePart(obj.resolvedStyle, 'self'));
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
    case 'button': {
      if (obj.action?.step === 'Perform Script' && obj.action?.scriptId !== undefined && env.runButton) {
        const label = obj.text || obj.name || obj.action.scriptName || 'Run Script';
        const el = h('button', {
          type: 'button',
          class: 'fm-obj fm-button',
          'data-object-id': obj.id,
          'data-script-id': String(obj.action.scriptId),
          ...(obj.name ? { 'data-object-name': obj.name } : {}),
          title: obj.action.scriptName ? `Run script: ${obj.action.scriptName}` : label,
          text: label,
          onclick: () => env.runButton!(obj, rec?.recordId),
        });
        applyResolved(el, obj.resolvedStyle);
        host.append(place(el, obj.bounds.left - dx, obj.bounds.top - dy, width, height));
        return;
      }
      host.append(unavailable(obj, 'script-action-not-run', env, dx, dy));
      return;
    }
    case 'popover-button': case 'button-bar':
      host.append(unavailable(obj, 'script-action-not-run', env, dx, dy));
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

function partBand(p: any, top: number, width: number): HTMLElement {
  const el = h('div', { class: `fm-part fm-part-${p.kind}`, 'data-part': p.kind });
  applyBox(el, stylePart(p.resolvedStyle, 'self'));
  return place(el, 0, top, width, p.height);
}

/** Render the layout for the view's current record (form), the loaded records (list) or a table. */
export function renderLayout(env: RenderEnv): HTMLElement {
  const { model } = env.view;
  const width = layoutWidth(model);
  const parts: any[] = [...(model.parts ?? [])].sort((a, b) => a.top - b.top);
  const canvas = h('div', { class: 'fm-canvas', 'data-layout-id': model.layoutId, 'data-theme-id': model.themeId ?? '', 'data-view': model.view });
  const themeName = model.themeId !== undefined ? (env.file.themes.get(model.themeId)?.name ?? env.file.themes.get(model.themeId)?.displayName) : undefined;
  if (themeName) canvas.dataset.themeName = themeName;
  canvas.style.width = `${width}px`;
  applyBox(canvas, stylePart(model.resolvedStyle, 'self'));
  const rec = env.view.records[env.view.index];
  const body = parts.find((p) => p.kind === 'body');
  if (model.view === 'form' || !body) {
    const height = parts.reduce((m, p) => Math.max(m, p.top + p.height), 0);
    canvas.style.height = `${height}px`;
    for (const p of parts) canvas.append(partBand(p, p.top, width));
    drawObjects(canvas, model.objects ?? [], rec, env);
    return canvas;
  }
  const byPart = new Map<any, any[]>();
  for (const o of model.objects ?? []) {
    const p = partOf(parts, o);
    byPart.set(p, [...(byPart.get(p) ?? []), o]);
  }
  const before = parts.filter((p) => p.top < body.top);
  const after = parts.filter((p) => p.top > body.top);
  let y = 0;
  for (const p of before) {
    canvas.append(partBand(p, y, width));
    drawObjects(canvas, byPart.get(p) ?? [], rec, env, 0, p.top - y);
    y += p.height;
  }
  if (model.view === 'table') {
    const grid = renderTable(env, byPart.get(body) ?? []);
    grid.style.top = `${y}px`;
    canvas.append(grid);
    y += Math.max(body.height, 28 * (env.view.records.length + 2));
    grid.style.height = `${Math.max(body.height, 28 * (env.view.records.length + 2))}px`;
  } else {
    const rows = env.view.records.length || 1;
    for (let i = 0; i < rows; i++) {
      const r = env.view.records[i];
      const band = partBand(body, y, width);
      band.classList.add('fm-list-row');
      if (r) band.dataset.recordId = String(r.recordId);
      if (r && i === env.view.index) band.classList.add('fm-current');
      if (r) band.addEventListener('click', () => env.select(i));
      canvas.append(band);
      drawObjects(canvas, byPart.get(body) ?? [], r, env, 0, body.top - y);
      y += body.height;
    }
    if (env.view.next) {
      canvas.append(place(h('button', { type: 'button', class: 'fm-more', text: 'More records', onclick: () => env.loadMore() }), 8, y + 4, 140, 24));
      y += 32;
    }
  }
  for (const p of after) {
    canvas.append(partBand(p, y, width));
    drawObjects(canvas, byPart.get(p) ?? [], rec, env, 0, p.top - y);
    y += p.height;
  }
  canvas.style.height = `${y}px`;
  return canvas;
}

/** Table view: one column per field object of the body, in tab order then left to right. */
function renderTable(env: RenderEnv, bodyObjects: any[]): HTMLElement {
  const order = new Map<number, number>((env.view.model.tabOrder ?? []).map((id: number, i: number) => [id, i]));
  const cols = walk(bodyObjects).filter((o) => o.kind === 'field' && o.binding && !(o.hide?.kind === 'constant' && o.hide.hidden))
    .sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9) || a.bounds.left - b.bounds.left || a.bounds.top - b.bounds.top);
  const wrap = h('div', { class: 'fm-table-wrap' });
  wrap.style.left = '0px';
  wrap.style.width = '100%';
  const table = h('table', { class: 'fm-table' });
  const head = h('tr', {}, h('th', { scope: 'col', class: 'fm-rowhead', 'aria-label': 'Record' }));
  for (const c of cols) head.append(h('th', { scope: 'col', 'data-object-id': c.id, text: fieldLabel(env.file, c.binding, c.binding.occurrenceId !== env.view.model.occurrenceId) }));
  table.append(h('thead', {}, head));
  const tbody = h('tbody');
  env.view.records.forEach((r, i) => {
    const tr = h('tr', { class: i === env.view.index ? 'fm-current' : '', 'data-record-id': r.recordId, onclick: () => env.select(i) }, h('td', { class: 'fm-rowhead', text: String(i + 1) }));
    if (i === env.view.index) tr.setAttribute('aria-current', 'true');
    for (const c of cols) {
      const v = valueOf(r, c);
      const td = h('td', { 'data-object-id': c.id });
      const p = presentationOf(c, r);
      if (!p.visible) {
        // not positively visible for this record: nothing shown
      } else if (v === undefined && c.binding.capability?.status !== 'supported') {
        td.classList.add('fm-field-na');
        td.title = reasonText(c.binding.capability?.reason);
        td.textContent = '⚠';
      } else {
        // Same validated style path as form objects: text properties and fill of the field's (possibly
        // conditional) style, then the formatting-failure mark.
        const self = stylePart(p.obj.resolvedStyle, 'self');
        applyText(td, self);
        applyText(td, stylePart(p.obj.resolvedStyle, 'text'));
        applyFill(td, self);
        const s = show(v, c.format?.number);
        if (s.ok) {
          let text = s.text;
          const list = listEntries(env, c.valueListId);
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
export function capabilityGaps(model: any): { id: number; kind: string; reason: string }[] {
  const out: { id: number; kind: string; reason: string }[] = [];
  for (const o of walk(model.objects)) {
    if (o.hide && o.hide.kind !== 'none') continue;
    let reason: string | undefined;
    if (o.capability?.status !== 'supported') reason = o.capability?.reason ?? 'unavailable';
    else if (o.kind === 'button' || o.kind === 'popover-button' || o.kind === 'button-bar') reason = 'script-action-not-run';
    else if (o.binding && o.binding.capability?.status !== 'supported') reason = o.binding.capability?.reason;
    if (reason) out.push({ id: o.id, kind: o.kind, reason: reasonText(reason) });
    if (o.triggers) out.push({ id: o.id, kind: o.kind, reason: 'Script triggers do not run in this client' });
  }
  return out;
}
