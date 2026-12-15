// Value-list-backed record field controls: checkbox set, radio set, and drop-down / pop-up menus.
// Checkbox sets store multiple values as return-separated text (FileMaker ¶ is CR); a stored value that matches no
// list entry is kept and shown so editing never silently drops data.
import type { ListEntry } from './api.ts';
import { h } from './dom.ts';
import type { ListState } from './state.ts';

export type ChoiceDisplay = 'checkbox' | 'radio' | 'dropdown' | 'popup';

/**
 * Accepts layout.ts's `ChoiceControlArgs` as-is (`entries` + `onChange`); `list`, `editable` and `onCommit` are
 * optional extras for other callers.
 */
export interface ChoiceControlOptions {
  display: ChoiceDisplay;
  /** Accessible name of the control (field label). */
  label: string;
  /** Current raw field text (pending draft text when one exists, otherwise the stored value). */
  value: string;
  /** Value list entries; separators are skipped. Takes precedence over `list`. */
  entries?: ReadonlyArray<ListEntry>;
  /** Value list state, used when `entries` is absent. */
  list?: ListState;
  /** Defaults to true when `onChange` is given; false renders a disabled control. */
  editable?: boolean;
  /** Marks the control as holding unsaved draft text. */
  dirty?: boolean;
  fieldId?: number;
  recordId?: number;
  /** Called with the full next field text after every user change. */
  onChange?: (next: string, el: HTMLElement) => void;
  /** Called on Cmd/Ctrl+S or Enter to save the pending record draft. */
  onCommit?: () => void;
}

const LINE_SPLIT = /\r\n|\r|\n/;
let groupSeq = 0;

function splitValues(text: string): string[] {
  return text === '' ? [] : text.split(LINE_SPLIT).filter((v) => v !== '');
}

function separatorOf(text: string): string {
  const m = /\r\n|\r|\n/.exec(text);
  return m ? m[0] : '\r';
}

/**
 * Toggle `optionValue` in a return-separated checkbox value: removes every occurrence when present, otherwise
 * appends it (FileMaker keeps checked values in the order they were checked). Keeps the existing line separator,
 * defaulting to CR.
 */
export function formatCheckboxToggle(current: string, optionValue: string): string {
  const sep = separatorOf(current ?? '');
  const values = splitValues(current ?? '');
  const next = values.includes(optionValue) ? values.filter((v) => v !== optionValue) : [...values, optionValue];
  return next.join(sep);
}

function choices(o: ChoiceControlOptions): ListEntry[] | undefined {
  const all = o.entries ?? (o.list?.status === 'ready' ? o.list.entries : undefined);
  return all?.filter((e) => !e.separator);
}

const canEdit = (o: ChoiceControlOptions) => (o.editable ?? true) && !!o.onChange;

function dataAttrs(o: ChoiceControlOptions): Record<string, string | undefined> {
  return {
    'data-field-id': o.fieldId !== undefined ? String(o.fieldId) : undefined,
    'data-record-id': o.recordId !== undefined ? String(o.recordId) : undefined,
  };
}

function bindCommitKeys(el: HTMLElement, o: ChoiceControlOptions, enterCommits: boolean): void {
  if (!o.onCommit) return;
  el.addEventListener('keydown', (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      o.onCommit!();
    } else if (enterCommits && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      o.onCommit!();
    }
  });
}

function renderGroup(o: ChoiceControlOptions, entries: ListEntry[]): HTMLElement {
  const radio = o.display === 'radio';
  const editable = canEdit(o);
  const group = h('div', {
    class: `fm-field fm-choices${o.dirty ? ' fm-dirty' : ''}`,
    role: radio ? 'radiogroup' : 'group',
    'aria-label': o.label,
    ...(editable ? {} : { 'aria-readonly': 'true', 'aria-disabled': 'true' }),
    ...dataAttrs(o),
  });
  const name = `fm-choice-${++groupSeq}`;
  let current = o.value;
  const inputs: HTMLInputElement[] = [];

  const sync = () => {
    const chosen = new Set(splitValues(current));
    const single = radio ? current : undefined;
    for (const input of inputs) input.checked = radio ? single === input.value : chosen.has(input.value);
  };

  const add = (value: string, display: string, extra: boolean) => {
    const input = h('input', { type: radio ? 'radio' : 'checkbox', name, value, disabled: !editable }) as HTMLInputElement;
    inputs.push(input);
    if (editable) {
      input.addEventListener('change', () => {
        current = radio ? (input.checked ? value : current) : formatCheckboxToggle(current, value);
        sync();
        group.classList.add('fm-dirty');
        o.onChange!(current, group);
      });
    }
    group.append(h('label', { class: `fm-choice${extra ? ' fm-choice-extra' : ''}` }, input, h('span', { text: display })));
  };

  const known = new Set<string>();
  for (const e of entries) {
    known.add(e.value);
    add(e.value, e.display, false);
  }
  const stored = radio ? (o.value === '' ? [] : [o.value]) : splitValues(o.value);
  for (const v of stored) {
    if (known.has(v)) continue;
    known.add(v);
    add(v, v, true);
  }
  sync();
  bindCommitKeys(group, o, false);
  return group;
}

function renderMenu(o: ChoiceControlOptions, entries: ListEntry[]): HTMLElement {
  const editable = canEdit(o);
  const select = h('select', {
    class: `fm-field fm-${o.display} fm-editable${o.dirty ? ' fm-dirty' : ''}`,
    'aria-label': o.label,
    disabled: !editable,
    ...dataAttrs(o),
  }) as HTMLSelectElement;
  select.append(h('option', { value: '', text: '' }));
  let matched = o.value === '';
  for (const e of entries) {
    const opt = h('option', { value: e.value, text: e.display }) as HTMLOptionElement;
    if (e.value === o.value) matched = true;
    select.append(opt);
  }
  if (!matched) select.append(h('option', { value: o.value, text: o.value }));
  select.value = o.value;
  if (editable) {
    select.addEventListener('change', () => {
      select.classList.add('fm-dirty');
      o.onChange!(select.value, select);
    });
  }
  bindCommitKeys(select, o, true);
  return select;
}

function renderUnavailable(o: ChoiceControlOptions): HTMLElement {
  const el = h('div', { class: `fm-field fm-${o.display} fm-list-na`, role: 'textbox', 'aria-readonly': 'true', tabindex: 0, 'aria-label': o.label, ...dataAttrs(o) });
  el.textContent = o.value;
  if (o.list?.status === 'unavailable') el.title = `Value list unavailable: ${o.list.reason}`;
  return el;
}

/**
 * Render a value-list-backed field control. Checkbox and radio sets render as labelled input groups; drop-down and
 * pop-up menus render as a native `<select>`. Without a ready value list the stored text is shown read-only.
 */
export function renderChoiceControl(o: ChoiceControlOptions): HTMLElement {
  const entries = choices(o);
  if (!entries) return renderUnavailable(o);
  return o.display === 'checkbox' || o.display === 'radio' ? renderGroup(o, entries) : renderMenu(o, entries);
}

// ---------------------------------------------------------------------------------------------------------------
// Drop-down calendar and repeating-field controls (U2B).

function bindSaveKeys(el: HTMLElement, onSave: (() => void) | undefined): void {
  if (!onSave) return;
  el.addEventListener('keydown', (e: KeyboardEvent) => {
    if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') || (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
      e.preventDefault();
      onSave();
    }
  });
}

const pad2 = (n: number) => String(n).padStart(2, '0');

function validYmd(y: number, m: number, d: number): string {
  if (!Number.isInteger(y) || y < 1 || y > 9999 || m < 1 || m > 12 || d < 1) return '';
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  if (d > days) return '';
  return `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;
}

/**
 * Normalize FileMaker / ISO date text to the `YYYY-MM-DD` an `<input type="date">` accepts: `YYYY-MM-DD` (a trailing
 * time, as in an ISO timestamp, is ignored), `YYYY/M/D`, and US-order `M/D/YYYY`, `M-D-YYYY` or `M.D.YYYY`. Two-digit
 * years are not guessed. Anything else, including impossible dates, gives `''`.
 */
export function toHtmlDateValue(raw: string): string {
  const s = (raw ?? '').trim();
  if (s === '') return '';
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ].*)?$/.exec(s);
  if (m) return validYmd(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?:[T ].*)?$/.exec(s);
  if (m) return validYmd(+m[4], +m[1], +m[3]);
  return '';
}

export interface CalendarControlOptions {
  fieldId: number;
  recordId: number;
  /** Stored or draft date text, in FileMaker or ISO form. */
  value: string;
  label: string;
  dirty: boolean;
  disabled?: boolean;
  /** Called with `YYYY-MM-DD`, or `''` when the date is cleared. */
  onChange: (nextIsoValue: string, el: HTMLElement) => void;
  /** Called on Cmd/Ctrl+S or Enter. */
  onSave?: () => void;
}

/** A date field shown as a drop-down calendar (native `<input type="date">`). */
export function renderCalendarControl(o: CalendarControlOptions): HTMLElement {
  const input = h('input', {
    type: 'date',
    class: `fm-field fm-calendar fm-editable${o.dirty ? ' fm-dirty' : ''}`,
    'aria-label': o.label,
    'data-field-id': String(o.fieldId),
    'data-record-id': String(o.recordId),
    disabled: !!o.disabled,
  }) as HTMLInputElement;
  const initial = toHtmlDateValue(o.value);
  input.value = initial;
  // Stored text that is not a readable date stays visible as a hint so it is not silently lost from view.
  if (initial === '' && (o.value ?? '').trim() !== '') input.title = o.value;
  if (!o.disabled) {
    let last = initial;
    const emit = () => {
      const next = input.value === '' ? '' : toHtmlDateValue(input.value);
      if (next === last) return;
      last = next;
      input.classList.add('fm-dirty');
      o.onChange(next, input);
    };
    input.addEventListener('change', emit);
    input.addEventListener('input', emit);
    bindSaveKeys(input, o.onSave);
  }
  return input;
}

export interface RepeatingControlOptions {
  fieldId: number;
  recordId: number;
  /** First repetition shown (1-based). */
  startRepetition: number;
  /** Repetitions shown. */
  count: number;
  orientation?: 'vertical' | 'horizontal';
  /** Values of the shown repetitions, index 0 = `startRepetition`. */
  values: readonly string[];
  /** Repetition numbers (absolute, 1-based) holding unsaved draft text. */
  dirtyReps?: ReadonlySet<number>;
  label: string;
  disabled?: boolean;
  onChange: (repetition: number, nextValue: string, el: HTMLElement) => void;
  onSave?: () => void;
}

/** A repeating field: one text input per shown repetition, stacked vertically or laid out horizontally. */
export function renderRepeatingFieldControl(o: RepeatingControlOptions): HTMLElement {
  const horizontal = o.orientation === 'horizontal';
  const start = Math.max(1, Math.trunc(o.startRepetition) || 1);
  const count = Math.max(0, Math.trunc(o.count) || 0);
  const box = h('div', {
    class: `fm-field fm-repeating ${horizontal ? 'fm-repeating-h' : 'fm-repeating-v'}`,
    role: 'group',
    'aria-label': o.label,
    'data-field-id': String(o.fieldId),
    'data-record-id': String(o.recordId),
  });
  for (let i = 0; i < count; i++) {
    const rep = start + i;
    const input = h('input', {
      type: 'text',
      class: `fm-repetition fm-editable${o.dirtyReps?.has(rep) ? ' fm-dirty' : ''}`,
      'aria-label': `${o.label} [${rep}]`,
      'data-repetition': String(rep),
      'data-field-id': String(o.fieldId),
      'data-record-id': String(o.recordId),
      disabled: !!o.disabled,
    }) as HTMLInputElement;
    input.value = o.values[i] ?? '';
    if (!o.disabled) {
      input.addEventListener('input', () => {
        input.classList.add('fm-dirty');
        o.onChange(rep, input.value, input);
      });
      bindSaveKeys(input, o.onSave);
    }
    box.append(input);
  }
  return box;
}
