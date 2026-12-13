// Design inspector (C1b B4): read-only definitions of fields, calculations, relationships, layouts, value lists and
// scripts. The server decides admission on every request; this panel only renders what it returns. All definition
// content (names, formulas, script steps) is set as text nodes. Nothing here runs or evaluates anything.
import { ApiError, evaluateCalculation, inspect as fetchDefinition, listScripts } from './api.ts';
import { clear, h } from './dom.ts';
import { labelKey, state, type FileState, type InspectRef } from './state.ts';

export interface InspectorHost {
  panel: HTMLElement;
  file(): FileState | undefined;
  layoutId(): number | undefined;
  /** Record the shown target in the location (or clear it). */
  location(ref: InspectRef | undefined): void;
  closed(): void;
  /** Current record of the open layout and the base table it belongs to. */
  currentRecord(): { recordId: number; tableId: number } | undefined;
  /**
   * The persisted value of a field as the ordinary record read displays it, when the open layout shows that field in
   * its own context; never changes what the layout shows.
   */
  storedValue(tableId: number, fieldId: number, recordId: number, repetition: number, signal: AbortSignal): Promise<{ text: string } | { reason: string }>;
}

const KIND_LABEL: Record<string, string> = { field: 'Field', calculation: 'Calculation', relationship: 'Relationship', layout: 'Layout', 'value-list': 'Value list', script: 'Script' };
const DENIED = 'Design inspection is not available for this account.';

export class Inspector {
  private readonly host: InspectorHost;
  private history: InspectRef[] = [];
  private current?: InspectRef;

  constructor(host: InspectorHost) {
    this.host = host;
  }

  get isOpen(): boolean {
    return !this.host.panel.hidden;
  }

  close(): void {
    this.host.panel.hidden = true;
    clear(this.host.panel);
    this.history = [];
    this.current = undefined;
    state.latest.begin('inspect');
    state.latest.begin('evaluate');
    this.host.location(undefined);
    this.host.closed();
  }

  /** Field reference from a layout binding: field ids are table-scoped, so the base table comes from the catalog. */
  fieldRef(file: FileState, occurrenceId: number, fieldId: number): InspectRef | undefined {
    const tableId = file.occurrenceTables.get(occurrenceId);
    if (tableId === undefined) return undefined;
    const kind = file.labels.get(labelKey(occurrenceId, fieldId))?.kind === 'calculation' ? 'calculation' : 'field';
    return { kind, id: fieldId, tableId };
  }

  /** Open the index (no target) or a definition. */
  async open(ref?: InspectRef, push = true): Promise<void> {
    const panel = this.host.panel;
    panel.hidden = false;
    if (push && this.current) this.history.push(this.current);
    this.current = ref;
    this.host.location(ref);
    // Every navigation (index, missing file, new definition) supersedes and aborts a pending definition request and
    // any evaluation started from the previous definition.
    state.latest.begin('evaluate');
    const { ticket, signal } = state.latest.begin('inspect');
    if (!ref) return this.index();
    clear(panel);
    panel.append(this.header(`${KIND_LABEL[ref.kind] ?? ref.kind} ${ref.id}`), h('p', { class: 'note', text: 'Loading…' }));
    const file = this.host.file();
    if (!file) return;
    try {
      const r = await fetchDefinition(file.id, ref.kind, ref.id, ref.tableId, signal);
      if (!state.latest.current('inspect', ticket)) return;
      this.definition(file, r.data);
    } catch (e) {
      if ((e as Error).name === 'AbortError' || !state.latest.current('inspect', ticket)) return;
      clear(panel);
      const msg = e instanceof ApiError ? (e.status === 403 ? DENIED : e.status === 404 ? 'Not found.' : e.message) : 'The definition could not be loaded.';
      panel.append(this.header(`${KIND_LABEL[ref.kind] ?? ref.kind} ${ref.id}`), h('p', { class: e instanceof ApiError && e.status === 403 ? 'warn' : 'error', role: 'alert', text: msg }));
    }
  }

  private header(title: string): HTMLElement {
    return h('div', { class: 'insp-head' },
      h('button', { type: 'button', class: 'icon', 'aria-label': 'Back', text: '‹', disabled: !this.history.length, onclick: () => this.back() }),
      h('strong', { class: 'insp-title', text: title }),
      h('button', { type: 'button', text: 'Index', onclick: () => void this.open(undefined) }),
      h('button', { type: 'button', class: 'icon', 'aria-label': 'Close inspector', text: '×', onclick: () => this.close() }));
  }

  private back(): void {
    const prev = this.history.pop();
    this.current = undefined;
    void this.open(prev, false);
  }

  private link(text: string, ref: InspectRef | undefined): HTMLElement {
    return ref ? h('button', { type: 'button', class: 'link', text, onclick: () => void this.open(ref) }) : h('span', { text });
  }

  /** Index: current layout, value lists it uses, relationships and tables/fields from the authorized catalog. */
  private index(): void {
    const panel = this.host.panel;
    const file = this.host.file();
    clear(panel);
    panel.append(this.header('Inspector'));
    if (!file) return;
    const layoutId = this.host.layoutId();
    const layout = file.layouts.find((l) => l.id === layoutId);
    if (layout) panel.append(h('p', {}, this.link(`Layout: ${layout.name}`, { kind: 'layout', id: layout.id })));
    const lists = (state.view?.layoutId === layoutId ? state.view?.model.valueListIds : undefined) ?? [];
    if (lists.length) {
      const ul = h('ul');
      for (const id of lists) ul.append(h('li', {}, this.link(`Value list ${id}`, { kind: 'value-list', id })));
      panel.append(h('details', { open: true }, h('summary', { text: 'Value lists on this layout' }), ul));
    }
    if (file.relationships.length) {
      const ul = h('ul');
      for (const r of file.relationships) {
        const name = `${file.occurrences.get(r.leftOccurrenceId) ?? r.leftOccurrenceId} — ${file.occurrences.get(r.rightOccurrenceId) ?? r.rightOccurrenceId}`;
        ul.append(h('li', {}, this.link(name, { kind: 'relationship', id: r.id })));
      }
      panel.append(h('details', {}, h('summary', { text: `Relationships (${file.relationships.length})` }), ul));
    }
    for (const t of file.tables) {
      const ul = h('ul');
      for (const f of t.fields) ul.append(h('li', {}, this.link(f.name, { kind: f.kind === 'calculation' ? 'calculation' : 'field', id: f.id, tableId: t.id })));
      panel.append(h('details', {}, h('summary', { text: `${t.name} (${t.fields.length})` }), ul));
    }
    // Scripts: the server's design-admitted list, loaded when opened.
    const scripts = h('details', { class: 'insp-scripts' }, h('summary', { text: 'Scripts' }));
    let loaded = false;
    scripts.addEventListener('toggle', () => {
      if (!scripts.open || loaded) return;
      loaded = true;
      void this.loadScripts(file, scripts);
    });
    panel.append(scripts);
    // Open any definition by native id (the server decides whether it may be shown).
    const kind = h('select', { 'aria-label': 'Kind' }, ...Object.entries(KIND_LABEL).map(([v, t]) => h('option', { value: v, text: t })));
    const id = h('input', { type: 'text', inputmode: 'numeric', 'aria-label': 'Id', size: 6, pattern: '\\d{1,9}', required: true });
    const table = h('input', { type: 'text', inputmode: 'numeric', 'aria-label': 'Table id', size: 6, pattern: '\\d{1,9}', placeholder: 'table' });
    const form = h('form', { class: 'insp-open' }, kind, id, table, h('button', { type: 'submit', text: 'Open' }));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const tableId = /^\d{1,9}$/.test(table.value) ? Number(table.value) : undefined;
      if (/^\d{1,9}$/.test(id.value)) void this.open({ kind: kind.value, id: Number(id.value), ...(tableId !== undefined ? { tableId } : {}) });
    });
    panel.append(form);
  }

  private async loadScripts(file: FileState, box: HTMLDetailsElement): Promise<void> {
    const status = h('p', { class: 'note', text: 'Loading…' });
    box.append(status);
    const ul = h('ul');
    let cursor: string | undefined;
    let total = 0;
    try {
      for (let i = 0; i < 50; i++) {
        const r = await listScripts(file.id, cursor);
        total = r.data.total;
        for (const s of r.data.scripts ?? []) ul.append(h('li', {}, s.folder ? h('span', { class: 'muted', text: `${s.folder} / ` }) : '', this.link(s.name, { kind: 'script', id: s.id })));
        cursor = r.data.nextCursor;
        if (!cursor) break;
      }
      status.remove();
      (box.querySelector('summary') as HTMLElement).textContent = `Scripts (${total})`;
      box.append(ul);
    } catch (e) {
      status.className = 'warn';
      status.textContent = e instanceof ApiError && e.status === 403 ? DENIED : e instanceof ApiError ? e.message : 'The script list could not be loaded.';
    }
  }

  private definition(file: FileState, d: any): void {
    const panel = this.host.panel;
    clear(panel);
    panel.append(this.header(`${KIND_LABEL[d.kind] ?? d.kind}: ${d.name ?? d.nativeId}`));
    const meta = h('p', { class: 'insp-meta' }, h('span', { text: `#${d.nativeId}${d.tableId !== undefined ? ` · table ${d.tableId}` : ''}` }), ' ', status(d.decoding));
    panel.append(meta);
    if (Array.isArray(d.unknowns) && d.unknowns.length) {
      const ul = h('ul', { class: 'insp-unknowns' });
      for (const u of d.unknowns) ul.append(h('li', { text: String(u) }));
      panel.append(h('div', { class: 'warn' }, h('strong', { text: 'Not decoded' }), ul));
    }
    const body = h('div', { class: 'insp-body' });
    if (d.kind === 'script') body.append(this.steps(d.definition?.steps ?? []));
    else body.append(this.value(file, d.definition, d.kind));
    panel.append(body);
    if (Array.isArray(d.dependencies) && d.dependencies.length) {
      const ul = h('ul', { class: 'insp-deps' });
      for (const dep of d.dependencies) ul.append(h('li', {}, this.dependency(file, dep), h('span', { class: 'muted', text: dep.via ? ` · ${dep.via}` : '' })));
      panel.append(h('details', { open: true }, h('summary', { text: `Dependencies (${d.dependencies.length})` }), ul));
    }
    if (d.definition?.fieldKind === 'calculation' && typeof d.tableId === 'number') panel.append(this.evaluatePanel(file, d));
  }

  /** "Evaluate on record": the B5 diagnostic, beside the ordinary stored display. Ids only; no formula input. */
  private evaluatePanel(file: FileState, d: any): HTMLElement {
    const tableId: number = d.tableId;
    const fieldId: number = d.nativeId;
    const box = h('section', { class: 'insp-eval', 'aria-label': 'Evaluate on record' }, h('strong', { text: 'Evaluate on record' }));
    const record = h('input', { type: 'text', inputmode: 'numeric', pattern: '\\d{1,9}', size: 7, 'aria-label': 'Record id', required: true });
    const controls: Node[] = [h('label', {}, 'Record ', record)];
    const current = this.host.currentRecord();
    if (current && current.tableId === tableId) {
      controls.push(h('button', { type: 'button', text: `Current (${current.recordId})`, onclick: () => setTarget(() => { record.value = String(current.recordId); }) }));
    }
    const occs = [...file.occurrenceTables].filter(([, t]) => t === tableId).map(([o]) => o);
    let occ: HTMLSelectElement | undefined;
    if (occs.length > 1) {
      occ = h('select', { 'aria-label': 'Occurrence' }, h('option', { value: '', text: 'Calculation context' }), ...occs.map((o) => h('option', { value: String(o), text: file.occurrences.get(o) ?? String(o) })));
      controls.push(h('label', {}, 'Occurrence ', occ));
    }
    const stored = d.definition?.storage ?? {};
    const declared = Number(stored.repetitions);
    const reps = Number.isInteger(declared) && declared >= 1 ? Math.min(declared, 1000) : 1;
    let rep: HTMLSelectElement | undefined;
    if (reps > 1) {
      rep = h('select', { 'aria-label': 'Repetition' }, ...Array.from({ length: reps }, (_, i) => h('option', { value: String(i + 1), text: String(i + 1) })));
      controls.push(h('label', {}, 'Repetition ', rep));
    }
    controls.push(h('button', { type: 'submit', class: 'primary', text: 'Evaluate' }));
    const out = h('div', { class: 'insp-eval-out', 'aria-live': 'polite' });
    const form = h('form', { class: 'insp-eval-form' }, ...controls);
    // StDev results come from a calibrated precision rule (disclosed by the server's documentation).
    const stdev = (d.dependencies ?? []).some((x: any) => x.kind === 'function' && String(x.name).toLowerCase() === 'stdev');
    // An unstored calculation has no persisted result: the companion column is the ordinary computed display.
    const companion = stored.unstored === true ? 'Displayed value (calculated, not stored)' : 'Stored value (as displayed)';
    // Changing the target invalidates (and aborts) the previous evaluation and its stored-value read.
    const invalidate = () => {
      state.latest.begin('evaluate');
      clear(out);
    };
    // The one way the target changes outside typing (buttons, prefill): supersede and abort pending work first.
    const setTarget = (apply: () => void) => {
      invalidate();
      apply();
    };
    if (current && current.tableId === tableId) setTarget(() => { record.value = String(current.recordId); });
    record.addEventListener('input', invalidate);
    occ?.addEventListener('change', invalidate);
    rep?.addEventListener('change', invalidate);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!/^\d{1,9}$/.test(record.value)) return;
      const recordId = Number(record.value);
      const repetition = rep ? Number(rep.value) : undefined;
      const occurrenceId = occ?.value ? Number(occ.value) : undefined;
      const { ticket, signal } = state.latest.begin('evaluate');
      clear(out);
      out.append(h('p', { class: 'note', text: 'Evaluating…' }));
      try {
        const [r, storedResult] = await Promise.all([
          evaluateCalculation(file.id, fieldId, { tableId, recordId, ...(occurrenceId !== undefined ? { occurrenceId } : {}), ...(repetition !== undefined ? { repetition } : {}) }, signal),
          this.host.storedValue(tableId, fieldId, recordId, repetition ?? 1, signal),
        ]);
        if (!state.latest.current('evaluate', ticket) || !out.isConnected) return;
        clear(out);
        out.append(evaluationResult(file, r.data, storedResult, stdev, companion));
      } catch (err) {
        if ((err as Error).name === 'AbortError' || !state.latest.current('evaluate', ticket)) return;
        clear(out);
        out.append(h('p', { class: 'warn', role: 'alert', text: err instanceof ApiError ? (err.status === 403 ? DENIED : `${err.message} (${err.code})`) : 'The evaluation failed.' }));
      }
    });
    box.append(form, out);
    return box;
  }

  private steps(steps: any[]): HTMLElement {
    const ol = h('ol', { class: 'insp-steps', start: 1 });
    for (const s of steps) {
      const li = h('li', { class: s.enabled === false ? 'disabled' : '' }, h('code', { text: s.line ?? s.name ?? `step ${s.stepId}` }));
      if (s.enabled === false) li.append(h('span', { class: 'muted', text: ' (disabled)' }));
      if (typeof s.comment === 'string' && !s.line) li.append(h('div', { class: 'muted', text: s.comment }));
      for (const c of s.calculations ?? []) if (c) li.append(formulaBlock(c));
      if (Array.isArray(s.undecodedOptions) && s.undecodedOptions.length) li.append(h('div', { class: 'warn', text: `Not decoded: ${s.undecodedOptions.join(', ')}` }));
      ol.append(li);
    }
    return ol;
  }

  /** Generic definition rendering: nested key/value lists, formulas as code blocks, field references as links. */
  private value(file: FileState, v: any, kind: string, depth = 0): Node {
    if (v === null || v === undefined) return document.createTextNode('—');
    if (typeof v !== 'object') return document.createTextNode(String(v));
    if (isFormula(v)) return formulaBlock(v);
    if (depth > 6) return document.createTextNode('…');
    if (Array.isArray(v)) {
      if (v.every((x) => x === null || typeof x !== 'object')) return document.createTextNode(v.map(String).join(', '));
      const ol = h('ol', { class: 'insp-list' });
      for (const x of v.slice(0, 500)) ol.append(h('li', {}, this.value(file, x, kind, depth + 1)));
      if (v.length > 500) ol.append(h('li', { text: `… ${v.length - 500} more` }));
      return v.length > 20 ? h('details', {}, h('summary', { text: `${v.length} items` }), ol) : ol;
    }
    const dl = h('dl', { class: 'insp-dl' });
    for (const [k, x] of Object.entries(v)) {
      let dd: Node;
      if (k === 'field' && x && typeof x === 'object' && typeof (x as any).occurrenceId === 'number' && typeof (x as any).fieldId === 'number') {
        const f = x as { occurrenceId: number; fieldId: number };
        dd = this.link(`${file.occurrences.get(f.occurrenceId) ?? f.occurrenceId}::${file.labels.get(labelKey(f.occurrenceId, f.fieldId))?.label ?? f.fieldId}`, this.fieldRef(file, f.occurrenceId, f.fieldId));
      } else dd = this.value(file, x, kind, depth + 1);
      dl.append(h('dt', { text: k }), h('dd', {}, dd));
    }
    return dl;
  }

  private dependency(file: FileState, d: any): HTMLElement {
    switch (d.kind) {
      case 'field': {
        const occ = typeof d.occurrenceId === 'number' ? file.occurrences.get(d.occurrenceId) ?? `#${d.occurrenceId}` : '?';
        const name = typeof d.occurrenceId === 'number' && typeof d.fieldId === 'number' ? file.labels.get(labelKey(d.occurrenceId, d.fieldId))?.label : undefined;
        const text = `${occ}::${name ?? (d.fieldId ?? '?')}${d.resolved === false ? ' (unresolved)' : ''}`;
        const tableId = typeof d.tableId === 'number' ? d.tableId : typeof d.occurrenceId === 'number' ? file.occurrenceTables.get(d.occurrenceId) : undefined;
        const kind = typeof d.occurrenceId === 'number' && file.labels.get(labelKey(d.occurrenceId, d.fieldId))?.kind === 'calculation' ? 'calculation' : 'field';
        return this.link(text, d.resolved !== false && tableId !== undefined && typeof d.fieldId === 'number' ? { kind, id: d.fieldId, tableId } : undefined);
      }
      case 'relationship': return this.link(`Relationship ${d.relationshipId}`, { kind: 'relationship', id: d.relationshipId });
      case 'script': return this.link(`Script ${d.scriptId}`, { kind: 'script', id: d.scriptId });
      case 'layout': return this.link(`Layout ${file.layouts.find((l) => l.id === d.layoutId)?.name ?? d.layoutId}`, { kind: 'layout', id: d.layoutId });
      case 'value-list': return this.link(`Value list ${d.valueListId}`, { kind: 'value-list', id: d.valueListId });
      case 'occurrence': return h('span', { text: `Occurrence ${file.occurrences.get(d.occurrenceId) ?? d.occurrenceId}` });
      case 'variable': return h('code', { text: String(d.name) });
      case 'function': return h('code', { text: `${d.name}()` });
      case 'get': return h('code', { text: `Get ( ${d.name} )` });
      default: return h('span', { text: String(d.kind) });
    }
  }
}

function evaluationResult(file: FileState, r: any, stored: { text: string } | { reason: string }, stdev: boolean, companion: string): HTMLElement {
  const c = r?.evaluationContext ?? {};
  const fieldName = file.labels.get(labelKey(c.occurrenceId, c.fieldId))?.label ?? String(c.fieldId);
  const tableName = file.tables.find((t) => t.id === c.tableId)?.name ?? String(c.tableId);
  const status = String(r?.status ?? 'error');
  const value = r?.value && typeof r.value === 'object' ? `${r.value.value} (${r.value.type})` : r?.status === 'value' ? '(empty)' : '—';
  const dl = h('dl', { class: 'insp-dl' });
  const row = (k: string, v: Node | string) => dl.append(h('dt', { text: k }), h('dd', {}, v));
  row('Table', `${tableName} (${c.tableId})`);
  row('Field', `${fieldName} (${c.fieldId})`);
  row('Occurrence', `${file.occurrences.get(c.occurrenceId) ?? c.occurrenceId} (${c.occurrenceId})`);
  row('Repetition', String(c.repetition ?? 1));
  row('Record', String(c.recordId));
  row('Status', h('span', { class: `insp-status insp-${status === 'value' ? 'ok' : 'partial'}`, text: r?.reason ? `${status}: ${r.reason}` : status }));
  row('Value', value);
  row('Display', typeof r?.display === 'string' ? r.display : '—');
  row('Formula digest', h('code', { text: String(r?.formulaDigest ?? '—') }));
  const deps = Array.isArray(r?.dependencyIds) ? r.dependencyIds : [];
  row('Dependencies', deps.length ? deps.map((x: any) => `${file.occurrences.get(x.occurrenceId) ?? x.occurrenceId}::${file.labels.get(labelKey(x.occurrenceId, x.fieldId))?.label ?? x.fieldId} (${x.tableId}/${x.fieldId})`).join(', ') : 'none');
  row('Evaluated at', String(c.evaluationTime ?? '—'));
  const diag = h('div', { class: 'insp-eval-col' }, h('div', { class: 'insp-prov', text: 'Diagnostic — stored value withheld' }), dl);
  const storedCol = h('div', { class: 'insp-eval-col' }, h('div', { class: 'insp-prov', text: companion }),
    'text' in stored ? h('p', { class: 'insp-stored', text: stored.text || '(empty)' }) : h('p', { class: 'muted', text: stored.reason }));
  const wrap = h('div', { class: 'insp-eval-result', 'data-status': status }, diag, storedCol);
  if (stdev || /stdev/i.test(String(r?.reason ?? ''))) wrap.append(h('p', { class: 'warn insp-disclosure', text: 'StDev precision rule fitted after seeing all stored results; not independent validation.' }));
  return wrap;
}

function isFormula(v: any): boolean {
  return v && typeof v === 'object' && typeof v.text === 'string' && typeof v.decoding === 'string';
}

function status(decoding: unknown): HTMLElement {
  const s = typeof decoding === 'string' ? decoding : 'unknown';
  return h('span', { class: `insp-status insp-${s === 'decoded' ? 'ok' : 'partial'}`, text: s });
}

function formulaBlock(f: any): HTMLElement {
  const wrap = h('div', { class: 'insp-formula' }, h('pre', {}, h('code', { text: f.text })));
  if (f.decoding !== 'decoded') wrap.append(status(f.decoding));
  return wrap;
}
