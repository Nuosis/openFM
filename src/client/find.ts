// Find panel: typed criteria on the fields this layout shows, combined with AND (all) or OR (any). The request
// is sent as data ({and|or: [criterion]}), never as FileMaker find syntax or a calculation string.
// With opts.onMultiFind the panel also takes several requests (each optionally an Omit request) and a mode
// (Find / Constrain / Extend); anything beyond one include request in Find mode is sent as a MultiFindSpec.
import type { Criterion, FindOp, FindRequest } from './api.ts';
import { h } from './dom.ts';

export interface FieldChoice {
  occurrenceId: number;
  fieldId: number;
  label: string;
  type?: string;
}

// Same shape as src/read/multi-find.ts (the client bundle does not import server modules).
export type FindMode = 'replace' | 'constrain' | 'extend';
export interface MultiFindRequest {
  criteria: Criterion[];
  omit?: boolean;
}
export interface MultiFindSpec {
  requests: MultiFindRequest[];
  mode?: FindMode;
}
export interface FindPanelOptions {
  onMultiFind?: (spec: MultiFindSpec) => void;
  onOmitRecord?: () => void;
  onShowOmitted?: () => void;
  hasCurrentRecord?: boolean;
}

export const MAX_PANEL_REQUESTS = 16;

const TEXT_OPS: [FindOp, string][] = [['word-starts', 'matches words'], ['equals', '= (whole value)'], ['contains', 'contains'], ['begins', 'begins with'], ['empty', 'is empty'], ['not-empty', 'is not empty']];
const VALUE_OPS: [FindOp, string][] = [['=', '='], ['≠', '≠'], ['<', '<'], ['<=', '≤'], ['>', '>'], ['>=', '≥'], ['empty', 'is empty'], ['not-empty', 'is not empty']];
const NO_VALUE = new Set<FindOp>(['empty', 'not-empty']);
const key = (f: { occurrenceId: number; fieldId: number }) => `${f.occurrenceId}:${f.fieldId}`;
const opsFor = (f: FieldChoice | undefined) => (!f?.type || f.type === 'text' ? TEXT_OPS : VALUE_OPS);
const PLACEHOLDER: Record<string, string> = { date: 'YYYY-MM-DD', time: 'HH:MM:SS', timestamp: 'YYYY-MM-DDTHH:MM:SS' };

interface RequestBlock {
  rows: HTMLElement;
  omit?: HTMLInputElement;
  block?: HTMLElement;
  title?: HTMLElement;
}

export function findPanel(fields: FieldChoice[], current: FindRequest | null, apply: (r: FindRequest | null) => void, close: () => void, opts?: FindPanelOptions): HTMLElement {
  const byKey = new Map(fields.map((f) => [key(f), f]));
  const multi = !!opts?.onMultiFind;
  const requests: RequestBlock[] = [];
  const requestsHost = h('div', { class: 'requests' });

  const addRow = (rows: HTMLElement, c?: Criterion) => {
    const fld = h('select', { 'aria-label': 'Field', class: 'fld' });
    for (const f of fields) fld.append(h('option', { value: key(f), text: f.label, selected: c ? key(c) === key(f) : false }));
    const op = h('select', { 'aria-label': 'Operator', class: 'op' });
    const value = h('input', { type: 'text', 'aria-label': 'Value', class: 'val', value: c?.value ?? '', maxlength: 1000, autocomplete: 'off', spellcheck: 'false' });
    const syncOps = (selected?: FindOp) => {
      const f = byKey.get(fld.value);
      const list = opsFor(f);
      const keep = selected ?? (op.value as FindOp);
      op.replaceChildren(...list.map(([v, t]) => h('option', { value: v, text: t, selected: v === keep })));
      value.placeholder = PLACEHOLDER[f?.type ?? ''] ?? '';
      syncValue();
    };
    const syncValue = () => {
      value.disabled = NO_VALUE.has(op.value as FindOp);
    };
    fld.addEventListener('change', () => syncOps());
    op.addEventListener('change', syncValue);
    const row: HTMLElement = h('div', { class: 'row' }, fld, op, value,
      h('button', { type: 'button', class: 'icon', 'aria-label': 'Remove criterion', text: '×', onclick: () => { row.remove(); if (!rows.children.length) addRow(rows); } }));
    rows.append(row);
    syncOps(c?.op);
    return fld;
  };

  const renumber = () => requests.forEach((r, i) => {
    if (r.title) r.title.textContent = `Request ${i + 1}`;
    if (r.omit) r.omit.setAttribute('aria-label', `Omit request ${i + 1}`);
  });

  const addRequest = (initial: Criterion[] = [], omitted = false): RequestBlock => {
    const rows = h('div', { class: 'rows' });
    const req: RequestBlock = { rows };
    if (multi) {
      const index = requests.length;
      const omit = h('input', { type: 'checkbox', class: 'omit', 'aria-label': `Omit request ${index + 1}`, checked: omitted });
      omit.checked = omitted;
      const title = h('strong', { text: `Request ${index + 1}` });
      const head = h('div', { class: 'panel-head request-head' }, title, h('label', { class: 'omit-label' }, omit, ' Omit'));
      const block = h('div', { class: 'request' }, head, rows);
      if (index > 0) {
        head.append(h('button', { type: 'button', class: 'icon', 'aria-label': 'Remove request', text: '×', onclick: () => {
          block.remove();
          requests.splice(requests.indexOf(req), 1);
          renumber();
        } }));
      }
      Object.assign(req, { omit, block, title });
      requestsHost.append(block);
    }
    requests.push(req);
    for (const c of initial) addRow(rows, c);
    if (!rows.children.length) addRow(rows);
    return req;
  };

  addRequest(current ? ('and' in current ? current.and : current.or) : []);
  const first = requests[0];

  const match = h('select', { 'aria-label': 'Match', class: 'match' },
    h('option', { value: 'and', text: 'All criteria', selected: !current || 'and' in current }),
    h('option', { value: 'or', text: 'Any criterion', selected: !!current && 'or' in current }));
  const mode = multi
    ? h('select', { 'aria-label': 'Find mode', class: 'mode' },
      h('option', { value: 'replace', text: 'Find', selected: true }),
      h('option', { value: 'constrain', text: 'Constrain' }),
      h('option', { value: 'extend', text: 'Extend' }))
    : null;

  const extraActions: HTMLElement[] = [];
  if (opts?.onOmitRecord) {
    const onOmit = opts.onOmitRecord;
    extraActions.push(h('button', { type: 'button', class: 'omit-record', text: 'Omit Record', disabled: opts.hasCurrentRecord === false, onclick: () => onOmit() }));
  }
  if (opts?.onShowOmitted) {
    const onShow = opts.onShowOmitted;
    extraActions.push(h('button', { type: 'button', class: 'show-omitted', text: 'Show Omitted Only', onclick: () => onShow() }));
  }

  const form = h('form', { class: 'panel', 'aria-label': 'Find' },
    h('div', { class: 'panel-head' }, h('strong', { text: 'Find' }), match, mode),
    multi ? requestsHost : first.rows,
    h('div', { class: 'panel-actions' },
      h('button', { type: 'button', text: 'Add criterion', onclick: () => addRow(requests[requests.length - 1].rows).focus() }),
      multi ? h('button', { type: 'button', class: 'add-request', text: '+ Add Request', onclick: () => {
        if (requests.length >= MAX_PANEL_REQUESTS) return;
        (addRequest().rows.querySelector('.fld') as HTMLElement | null)?.focus();
      } }) : null,
      ...extraActions,
      h('span', { class: 'grow' }),
      h('button', { type: 'button', text: 'Show all', onclick: () => apply(null) }),
      h('button', { type: 'button', text: 'Cancel', onclick: close }),
      h('button', { type: 'submit', class: 'primary', text: 'Find' })));

  const readCriteria = (rows: HTMLElement): Criterion[] => {
    const out: Criterion[] = [];
    for (const row of Array.from(rows.children)) {
      const [occ, fld] = (row.querySelector('.fld') as HTMLSelectElement).value.split(':').map(Number);
      const op = (row.querySelector('.op') as HTMLSelectElement).value as FindOp;
      const value = (row.querySelector('.val') as HTMLInputElement).value;
      if (NO_VALUE.has(op)) out.push({ occurrenceId: occ, fieldId: fld, op });
      else if (value.trim()) out.push({ occurrenceId: occ, fieldId: fld, op, value });
    }
    return out;
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const any = match.value === 'or';
    const findMode = (mode?.value ?? 'replace') as FindMode;
    const filled = requests
      .map((r) => ({ criteria: readCriteria(r.rows), omit: !!r.omit?.checked }))
      .filter((r) => r.criteria.length);
    if (!filled.length) {
      if (findMode === 'replace') apply(null);
      return;
    }
    if (filled.length === 1 && !filled[0].omit && findMode === 'replace') {
      const criteria = filled[0].criteria;
      return apply(any ? { or: criteria } : { and: criteria });
    }
    if (!opts?.onMultiFind) {
      // Multi-request controls only render with onMultiFind; keep the single-request contract otherwise.
      const criteria = filled[0].criteria;
      return apply(any ? { or: criteria } : { and: criteria });
    }
    // Criteria within a request are ANDed. "Any criterion" splits each request into one request per criterion,
    // which matches (include) or removes (omit) the same records.
    const spec: MultiFindSpec = {
      requests: filled.flatMap((r) => (any && r.criteria.length > 1
        ? r.criteria.map((c) => (r.omit ? { criteria: [c], omit: true } : { criteria: [c] }))
        : [r.omit ? { criteria: r.criteria, omit: true } : { criteria: r.criteria }])),
      mode: findMode,
    };
    opts.onMultiFind(spec);
  });
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  return form;
}
