// Sort panel: ordered keys, each ascending or descending. The server breaks ties by record id.
import type { SortKey } from './api.ts';
import { h } from './dom.ts';
import type { FieldChoice } from './find.ts';

const key = (f: { occurrenceId: number; fieldId: number }) => `${f.occurrenceId}:${f.fieldId}`;

export function sortPanel(fields: FieldChoice[], current: SortKey[], apply: (keys: SortKey[]) => void, close: () => void): HTMLElement {
  const rows = h('ol', { class: 'rows' });
  const addRow = (k?: SortKey) => {
    const fld = h('select', { 'aria-label': 'Sort field', class: 'fld' });
    for (const f of fields) fld.append(h('option', { value: key(f), text: f.label, selected: k ? key(k) === key(f) : false }));
    const dir = h('select', { 'aria-label': 'Direction', class: 'dir' },
      h('option', { value: 'ascending', text: 'Ascending', selected: k?.direction !== 'descending' }),
      h('option', { value: 'descending', text: 'Descending', selected: k?.direction === 'descending' }));
    const row: HTMLElement = h('li', { class: 'row' }, fld, dir,
      h('button', { type: 'button', class: 'icon', 'aria-label': 'Remove sort key', text: '×', onclick: () => row.remove() }));
    rows.append(row);
    return fld;
  };
  for (const k of current) addRow(k);
  if (!rows.children.length) addRow();
  const form = h('form', { class: 'panel', 'aria-label': 'Sort' },
    h('div', { class: 'panel-head' }, h('strong', { text: 'Sort' })),
    rows,
    h('div', { class: 'panel-actions' },
      h('button', { type: 'button', text: 'Add key', onclick: () => addRow().focus() }),
      h('span', { class: 'grow' }),
      h('button', { type: 'button', text: 'Unsort', onclick: () => apply([]) }),
      h('button', { type: 'button', text: 'Cancel', onclick: close }),
      h('button', { type: 'submit', class: 'primary', text: 'Sort' })));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const keys: SortKey[] = [];
    for (const row of Array.from(rows.children)) {
      const [occ, fld] = (row.querySelector('.fld') as HTMLSelectElement).value.split(':').map(Number);
      keys.push({ occurrenceId: occ, fieldId: fld, direction: (row.querySelector('.dir') as HTMLSelectElement).value === 'descending' ? 'descending' : 'ascending' });
    }
    apply(keys);
  });
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  return form;
}
