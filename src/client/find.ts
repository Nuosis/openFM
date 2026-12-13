// Find panel: typed criteria on the fields this layout shows, combined with AND (all) or OR (any). The request
// is sent as data ({and|or: [criterion]}), never as FileMaker find syntax or a calculation string.
import type { Criterion, FindOp, FindRequest } from './api.ts';
import { h } from './dom.ts';

export interface FieldChoice {
  occurrenceId: number;
  fieldId: number;
  label: string;
  type?: string;
}

const TEXT_OPS: [FindOp, string][] = [['word-starts', 'matches words'], ['equals', '= (whole value)'], ['contains', 'contains'], ['begins', 'begins with'], ['empty', 'is empty'], ['not-empty', 'is not empty']];
const VALUE_OPS: [FindOp, string][] = [['=', '='], ['≠', '≠'], ['<', '<'], ['<=', '≤'], ['>', '>'], ['>=', '≥'], ['empty', 'is empty'], ['not-empty', 'is not empty']];
const NO_VALUE = new Set<FindOp>(['empty', 'not-empty']);
const key = (f: { occurrenceId: number; fieldId: number }) => `${f.occurrenceId}:${f.fieldId}`;
const opsFor = (f: FieldChoice | undefined) => (!f?.type || f.type === 'text' ? TEXT_OPS : VALUE_OPS);
const PLACEHOLDER: Record<string, string> = { date: 'YYYY-MM-DD', time: 'HH:MM:SS', timestamp: 'YYYY-MM-DDTHH:MM:SS' };

export function findPanel(fields: FieldChoice[], current: FindRequest | null, apply: (r: FindRequest | null) => void, close: () => void): HTMLElement {
  const byKey = new Map(fields.map((f) => [key(f), f]));
  const rows = h('div', { class: 'rows' });
  const addRow = (c?: Criterion) => {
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
      h('button', { type: 'button', class: 'icon', 'aria-label': 'Remove criterion', text: '×', onclick: () => { row.remove(); if (!rows.children.length) addRow(); } }));
    rows.append(row);
    syncOps(c?.op);
    return fld;
  };
  const list = current ? ('and' in current ? current.and : current.or) : [];
  for (const c of list) addRow(c);
  if (!rows.children.length) addRow();
  const match = h('select', { 'aria-label': 'Match', class: 'match' },
    h('option', { value: 'and', text: 'All criteria', selected: !current || 'and' in current }),
    h('option', { value: 'or', text: 'Any criterion', selected: !!current && 'or' in current }));
  const form = h('form', { class: 'panel', 'aria-label': 'Find' },
    h('div', { class: 'panel-head' }, h('strong', { text: 'Find' }), match),
    rows,
    h('div', { class: 'panel-actions' },
      h('button', { type: 'button', text: 'Add criterion', onclick: () => addRow().focus() }),
      h('span', { class: 'grow' }),
      h('button', { type: 'button', text: 'Show all', onclick: () => apply(null) }),
      h('button', { type: 'button', text: 'Cancel', onclick: close }),
      h('button', { type: 'submit', class: 'primary', text: 'Find' })));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const criteria: Criterion[] = [];
    for (const row of Array.from(rows.children)) {
      const [occ, fld] = (row.querySelector('.fld') as HTMLSelectElement).value.split(':').map(Number);
      const op = (row.querySelector('.op') as HTMLSelectElement).value as FindOp;
      const value = (row.querySelector('.val') as HTMLInputElement).value;
      if (NO_VALUE.has(op)) criteria.push({ occurrenceId: occ, fieldId: fld, op });
      else if (value.trim()) criteria.push({ occurrenceId: occ, fieldId: fld, op, value });
    }
    if (!criteria.length) return apply(null);
    apply(match.value === 'or' ? { or: criteria } : { and: criteria });
  });
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  return form;
}
