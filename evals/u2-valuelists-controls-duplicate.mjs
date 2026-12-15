#!/usr/bin/env node
// Wave U2B offline eval: value-list context (src/read/value-lists.ts), calendar and repeating-field controls
// (src/client/record-controls.ts) and duplicate-record values / repetition keys (src/native/record-duplicate.ts).
// No fixture file and no server: value lists run over an in-memory resolver stand-in with the methods entries() uses
// (tableOf, field, records, values, related); controls run over a minimal DOM shim.
//
// Scenarios:
//   VL-COMPAT       entries() without a context: whole-table distinct sorted values (unchanged behaviour)
//   VL-RELATED      related-values-only list: parent A gives only A's children, parent B only B's; canView applies;
//                   no parent record gives []; a parent on another occurrence is hopped to the starting occurrence
//   VL-SECOND-OCC   second field from another occurrence: display read from the related record; canViewSecond applies
//   CAL             toHtmlDateValue normalization; renderCalendarControl renders type=date, emits YYYY-MM-DD / '', onSave
//   REP             renderRepeatingFieldControl renders N inputs with data-repetition, labels, onChange(rep, val), onSave
//   DUP             buildDuplicateRecordValues copies/skips per the rules
//   REPKEY          formatRepetitionUpdateKey / parseRepetitionKey round-trip and rejection
//
// Usage: node --no-warnings --experimental-strip-types evals/u2-valuelists-controls-duplicate.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/u2-valuelists-controls-duplicate-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const J = (v) => JSON.stringify(v);
const CANCEL = { deadline: Number.MAX_SAFE_INTEGER, check() {} };
const SUPPORTED = { status: 'supported' };

async function section(name, fn) {
  try {
    await fn();
  } catch (e) {
    report.check(name, 'no-exception', false, { error: String(e?.stack ?? e) });
  }
}

// =============================================================================================
// Value lists over an in-memory resolver
// =============================================================================================
const { entries } = await import('../src/read/value-lists.ts');

const txt = (v) => ({ t: 'text', v });
const num = (v) => ({ t: 'number', v });
const rec = (id, fields) => ({ id, values: new Map(Object.entries(fields).map(([k, v]) => [Number(k), [v]])) });
const fld = (id, name, extra = {}) => ({ id, name, type: 'text', kind: 'normal', repetitions: 1, global: false, stored: true, ...extra });

// Tables: 1 Parents (occ 10), 2 Children (occ 20), 3 Colors (occ 30). Occ 11 is a second occurrence of Parents's
// "Layout" table: table 4 Layouts (occ 40) whose record points at a parent via field 1.
const TABLES = {
  1: { fields: [fld(1, 'id', { type: 'number' }), fld(2, 'name')], rows: [rec(1, { 1: num('1'), 2: txt('A') }), rec(2, { 1: num('2'), 2: txt('B') })] },
  2: {
    fields: [fld(1, 'parentId', { type: 'number' }), fld(2, 'name'), fld(3, 'colorId', { type: 'number' })],
    rows: [
      rec(1, { 1: num('1'), 2: txt('Apple'), 3: num('2') }),
      rec(2, { 1: num('1'), 2: txt('Avocado'), 3: num('1') }),
      rec(3, { 1: num('2'), 2: txt('Banana'), 3: num('3') }),
      rec(4, { 1: num('2'), 2: txt('Blueberry'), 3: num('2') }),
      rec(5, { 1: num('1'), 2: txt('Apricot'), 3: num('3') }),
    ],
  },
  3: { fields: [fld(1, 'id', { type: 'number' }), fld(2, 'label')], rows: [rec(1, { 1: num('1'), 2: txt('Green') }), rec(2, { 1: num('2'), 2: txt('Red') }), rec(3, { 1: num('3'), 2: txt('Yellow') })] },
  4: { fields: [fld(1, 'parentId', { type: 'number' })], rows: [rec(1, { 1: num('2') })] },
};
const OCC = { 10: 1, 20: 2, 30: 3, 40: 4 };
const relatedCalls = [];
const fake = {
  tableOf: (o) => { if (!(o in OCC)) throw new Error(`occ ${o}`); return OCC[o]; },
  field: (t, f) => TABLES[t]?.fields.find((x) => x.id === f),
  records: (t) => TABLES[t].rows,
  values: (t, f, r) => r?.values.get(f) ?? [],
  related(from, r, to, _cancel, budget) {
    relatedCalls.push({ from, to, rec: r.id, budget: !!budget });
    if (from === to) return [r];
    const v = (x, f) => x.values.get(f)?.[0]?.v;
    if (from === 10 && to === 20) return TABLES[2].rows.filter((c) => v(c, 1) === v(r, 1));
    if (from === 20 && to === 30) return TABLES[3].rows.filter((c) => v(c, 1) === v(r, 3));
    if (from === 40 && to === 10) return TABLES[1].rows.filter((p) => v(p, 1) === v(r, 1));
    throw new Error(`no path ${from}->${to}`);
  },
};
const childNames = (extra = {}) => ({ id: 1, name: 'Children', source: 'field', capability: SUPPORTED, field: { occurrenceId: 20, fieldId: 2, showSecondOnly: false, sortBy: 'first', ...extra } });
const vals = (list) => list.map((e) => e.value);

await section('VL-COMPAT', async () => {
  const got = vals(entries(fake, childNames(), CANCEL));
  report.check('VL-COMPAT', 'whole-table-sorted', J(got) === J(['Apple', 'Apricot', 'Avocado', 'Banana', 'Blueberry']), { got });
  const custom = entries(fake, { id: 2, name: 'C', source: 'custom', values: ['x', '-', 'y'], capability: SUPPORTED }, CANCEL);
  report.check('VL-COMPAT', 'custom-unchanged', J(custom) === J([{ value: 'x', display: 'x' }, { value: null, display: '-', separator: true }, { value: 'y', display: 'y' }]), { got: custom });
  const pA = TABLES[1].rows[0];
  const withCtx = vals(entries(fake, childNames(), CANCEL, undefined, { parentOccurrenceId: 10, parentRecord: pA }));
  report.check('VL-COMPAT', 'non-related-list-ignores-parent', J(withCtx) === J(got), { got: withCtx });
});

await section('VL-RELATED', async () => {
  const list = childNames({ relatedFromId: 10 });
  const [pA, pB] = TABLES[1].rows;
  const budget = { visits: 1000 };
  const a = vals(entries(fake, list, CANCEL, undefined, { parentOccurrenceId: 10, parentRecord: pA, budget }));
  const b = vals(entries(fake, list, CANCEL, undefined, { parentOccurrenceId: 10, parentRecord: pB, budget }));
  report.check('VL-RELATED', 'parent-A-only-related', J(a) === J(['Apple', 'Apricot', 'Avocado']), { got: a });
  report.check('VL-RELATED', 'parent-B-only-related', J(b) === J(['Banana', 'Blueberry']), { got: b });
  report.check('VL-RELATED', 'uses-resolver-related', relatedCalls.some((c) => c.from === 10 && c.to === 20 && c.budget));
  const none = entries(fake, list, CANCEL, undefined, { parentOccurrenceId: 10 });
  report.check('VL-RELATED', 'no-parent-empty', J(none) === '[]', { got: none });
  const noCtx = entries(fake, list, CANCEL);
  report.check('VL-RELATED', 'no-context-empty', J(noCtx) === '[]', { got: noCtx });
  const alias = vals(entries(fake, childNames({ relatedFromOccurrenceId: 10 }), CANCEL, undefined, { parentRecord: pB }));
  report.check('VL-RELATED', 'alias-and-default-parent-occ', J(alias) === J(['Banana', 'Blueberry']), { got: alias });
  const filtered = vals(entries(fake, list, CANCEL, (t, r) => !(t === 2 && r.id === 2), { parentOccurrenceId: 10, parentRecord: pA }));
  report.check('VL-RELATED', 'canView-applies', J(filtered) === J(['Apple', 'Apricot']), { got: filtered });
  const hop = vals(entries(fake, list, CANCEL, undefined, { parentOccurrenceId: 40, parentRecord: TABLES[4].rows[0] }));
  report.check('VL-RELATED', 'parent-on-other-occurrence-hops', J(hop) === J(['Banana', 'Blueberry']), { got: hop });
});

await section('VL-SECOND-OCC', async () => {
  const list = { id: 3, name: 'ColorOfChild', source: 'field', capability: SUPPORTED, field: { occurrenceId: 20, fieldId: 2, secondOccurrenceId: 30, secondFieldId: 2, showSecondOnly: true, sortBy: 'second' } };
  const got = entries(fake, list, CANCEL);
  const want = [
    { value: 'Avocado', display: 'Green' },
    { value: 'Apple', display: 'Red' },
    { value: 'Blueberry', display: 'Red' },
    { value: 'Apricot', display: 'Yellow' },
    { value: 'Banana', display: 'Yellow' },
  ];
  report.check('VL-SECOND-OCC', 'display-from-related-record', J(got) === J(want), { got });
  const hidden = entries(fake, list, CANCEL, undefined, { canViewSecond: (t, r) => !(t === 3 && r.id === 3) });
  const banana = hidden.find((e) => e.value === 'Banana');
  report.check('VL-SECOND-OCC', 'canViewSecond-hides-display', banana?.display === '', { got: hidden });
  const showBoth = entries(fake, { ...list, field: { ...list.field, showSecondOnly: false, sortBy: 'first' } }, CANCEL);
  report.check('VL-SECOND-OCC', 'first-value-shown-when-not-second-only', showBoth[0]?.value === 'Apple' && showBoth[0]?.display === 'Apple', { got: showBoth });
  const both = entries(fake, { ...list, field: { ...list.field, relatedFromId: 10 } }, CANCEL, undefined, { parentOccurrenceId: 10, parentRecord: TABLES[1].rows[1] });
  report.check('VL-SECOND-OCC', 'combined-with-related-only', J(both) === J([{ value: 'Blueberry', display: 'Red' }, { value: 'Banana', display: 'Yellow' }]), { got: both });
});

// =============================================================================================
// Controls over a minimal DOM shim
// =============================================================================================
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.attrs = new Map();
    this.children = [];
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.title = '';
    this._value = undefined;
    const self = this;
    this.classList = {
      add: (c) => { if (!self.className.split(' ').includes(c)) self.className = `${self.className} ${c}`.trim(); },
      contains: (c) => self.className.split(' ').includes(c),
    };
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new El('#text'), { textContent: x }) : x); }
  addEventListener(t, fn) { (this.listeners.get(t) ?? this.listeners.set(t, []).get(t)).push(fn); }
  fire(t, ev = {}) { let prevented = false; for (const fn of this.listeners.get(t) ?? []) fn({ preventDefault() { prevented = true; }, ...ev }); return prevented; }
  get value() { return this._value ?? this.getAttribute('value') ?? ''; }
  set value(v) { this._value = String(v); }
}
globalThis.document = { createElement: (t) => new El(t) };
const { toHtmlDateValue, renderCalendarControl, renderRepeatingFieldControl, renderChoiceControl, formatCheckboxToggle } = await import('../src/client/record-controls.ts');

await section('CAL', async () => {
  const cases = [
    ['2026-12-15', '2026-12-15'], ['12/15/2026', '2026-12-15'], ['1/5/2026', '2026-01-05'], ['01/05/2026', '2026-01-05'],
    ['2026/1/5', '2026-01-05'], ['2026-12-15T10:00:00', '2026-12-15'], ['2026-12-15 10:00:00', '2026-12-15'],
    ['2/29/2024', '2024-02-29'], ['2/29/2025', ''], ['13/1/2026', ''], ['12/15/26', ''], ['', ''], ['  ', ''], ['not a date', ''],
  ];
  const bad = cases.filter(([i, w]) => toHtmlDateValue(i) !== w).map(([i, w]) => ({ input: i, want: w, got: toHtmlDateValue(i) }));
  report.check('CAL', 'toHtmlDateValue-cases', bad.length === 0, { bad });

  const changes = [];
  let saves = 0;
  const el = renderCalendarControl({ fieldId: 7, recordId: 3, value: '12/15/2026', label: 'Due', dirty: false, onChange: (v, e) => changes.push([v, e === el]), onSave: () => saves++ });
  report.check('CAL', 'renders-date-input', el.tagName === 'INPUT' && el.getAttribute('type') === 'date' && el.className.includes('fm-calendar') && el.className.includes('fm-editable'), { cls: el.className });
  report.check('CAL', 'normalizes-initial', el.value === '2026-12-15', { got: el.value });
  report.check('CAL', 'aria-and-data', el.getAttribute('aria-label') === 'Due' && el.getAttribute('data-field-id') === '7' && el.getAttribute('data-record-id') === '3');
  el.value = '2027-01-02';
  el.fire('change');
  el.fire('input');
  report.check('CAL', 'emits-iso-once', J(changes) === J([['2027-01-02', true]]) && el.className.includes('fm-dirty'), { changes });
  el.value = '';
  el.fire('change');
  report.check('CAL', 'emits-empty-on-clear', changes.at(-1)?.[0] === '', { changes });
  const p1 = el.fire('keydown', { key: 'Enter' });
  el.fire('keydown', { key: 's', metaKey: true });
  el.fire('keydown', { key: 'S', ctrlKey: true });
  el.fire('keydown', { key: 'a' });
  report.check('CAL', 'onSave-enter-cmd-ctrl-s', saves === 3 && p1, { saves });
  const dis = renderCalendarControl({ fieldId: 7, recordId: 3, value: '', label: 'Due', dirty: true, disabled: true, onChange: () => changes.push('x') });
  dis.value = '2026-01-01';
  dis.fire('change');
  report.check('CAL', 'disabled-no-change', dis.hasAttribute('disabled') && changes.at(-1) !== 'x' && dis.className.includes('fm-dirty'));
});

await section('REP', async () => {
  const changes = [];
  let saves = 0;
  const box = renderRepeatingFieldControl({ fieldId: 9, recordId: 4, startRepetition: 2, count: 3, orientation: 'horizontal', values: ['b', 'c'], dirtyReps: new Set([3]), label: 'Phone', onChange: (rep, v, e) => changes.push([rep, v, e.getAttribute('data-repetition')]), onSave: () => saves++ });
  const inputs = box.children;
  report.check('REP', 'container-classes', box.className.includes('fm-repeating') && box.className.includes('fm-repeating-h') && box.getAttribute('aria-label') === 'Phone', { cls: box.className });
  report.check('REP', 'three-inputs', inputs.length === 3 && inputs.every((i) => i.tagName === 'INPUT'));
  report.check('REP', 'data-repetition', J(inputs.map((i) => i.getAttribute('data-repetition'))) === J(['2', '3', '4']));
  report.check('REP', 'labels', J(inputs.map((i) => i.getAttribute('aria-label'))) === J(['Phone [2]', 'Phone [3]', 'Phone [4]']));
  report.check('REP', 'values-and-missing-empty', J(inputs.map((i) => i.value)) === J(['b', 'c', '']));
  report.check('REP', 'dirty-reps', !inputs[0].className.includes('fm-dirty') && inputs[1].className.includes('fm-dirty'));
  inputs[0].value = 'B2';
  inputs[0].fire('input');
  inputs[2].value = 'D';
  inputs[2].fire('input');
  report.check('REP', 'onChange-per-slot', J(changes) === J([[2, 'B2', '2'], [4, 'D', '4']]), { changes });
  inputs[1].fire('keydown', { key: 'Enter' });
  inputs[2].fire('keydown', { key: 's', ctrlKey: true });
  report.check('REP', 'onSave', saves === 2, { saves });
  const v = renderRepeatingFieldControl({ fieldId: 9, recordId: 4, startRepetition: 1, count: 2, values: [], label: 'X', onChange: () => {} });
  report.check('REP', 'default-vertical', v.className.includes('fm-repeating-v') && v.children[0].getAttribute('data-repetition') === '1');
  report.check('REP', 'choice-control-still-exported', typeof renderChoiceControl === 'function' && formatCheckboxToggle('Red', 'Blue') === 'Red\rBlue');
});

// =============================================================================================
// Duplicate record
// =============================================================================================
const { buildDuplicateRecordValues, formatRepetitionUpdateKey, parseRepetitionKey } = await import('../src/native/record-duplicate.ts');

await section('DUP', async () => {
  const F = (id, name, extra = {}) => fld(id, name, { read: { status: 'supported' }, indexed: false, required: false, unique: false, alwaysValidate: false, keyCandidate: false, ...extra });
  const table = {
    id: 1, name: 'T',
    fields: [
      F(1, 'Name'),
      F(2, 'Amount', { type: 'number' }),
      F(3, 'Due', { type: 'date' }),
      F(4, 'Serial', { type: 'number', options: { autoEnter: { serial: { next: '10', increment: 1 } } } }),
      F(5, 'Created', { type: 'timestamp', options: { autoEnter: { value: 'creationTimestamp' } } }),
      F(6, 'ModBy', { autoEnter: { modificationAccountName: true } }),
      F(7, 'Total', { kind: 'calculation' }),
      F(8, 'gPref', { global: true }),
      F(9, 'Photo', { type: 'container' }),
      F(10, 'Secret'),
      F(11, 'Locked'),
      F(12, 'Empty'),
      F(13, 'Code', { unique: true }),
      F(14, 'Tags', { repetitions: 3 }),
      F(15, 'Uid', { options: { autoEnter: { uuid: true } } }),
      F(16, 'Sum', { kind: 'summary' }),
      F(17, 'At', { type: 'time' }),
      F(18, 'Default', { options: { autoEnter: { data: 'x' } } }),
    ],
  };
  const source = {
    id: 5,
    values: new Map([
      [1, [txt('Widget')]], [2, [num('12.50')]], [3, [{ t: 'date', v: '2026-12-15' }]], [4, [num('7')]],
      [5, [{ t: 'timestamp', v: '2026-01-01 00:00:00' }]], [6, [txt('admin')]], [7, [num('1')]], [8, [txt('g')]],
      [9, [txt('ref')]], [10, [txt('s')]], [11, [txt('l')]], [12, [txt('')]], [13, [txt('A-1')]],
      [14, [txt('t1'), { t: 'null' }, txt('t3')]], [15, [txt('UUID')]], [16, [num('9')]], [17, [{ t: 'time', v: '10:30:00' }]], [18, [txt('kept')]],
    ]),
  };
  const r = buildDuplicateRecordValues(table, source, { canReadField: (id) => id !== 10, canWriteField: (id) => id !== 11 });
  const want = { 1: 'Widget', 2: '12.50', 3: '2026-12-15', 13: 'A-1', 17: '10:30:00', 18: 'kept' };
  report.check('DUP', 'copied-values', J(r.values) === J(want), { got: r.values });
  const skipped = new Set(r.skippedFields);
  const mustSkip = ['Serial', 'Created', 'ModBy', 'Total', 'gPref', 'Photo', 'Secret', 'Locked', 'Tags', 'Uid', 'Sum'];
  report.check('DUP', 'skipped-fields', mustSkip.every((n) => skipped.has(n)) && !skipped.has('Code') && !skipped.has('Name'), { got: r.skippedFields });
  report.check('DUP', 'empty-omitted', !('12' in r.values));
  const reps = buildDuplicateRecordValues(table, source, { includeRepetitions: true });
  report.check('DUP', 'repetitions-keys', reps.values['14'] === 't1' && reps.values['14[3]'] === 't3' && !('14[2]' in reps.values), { got: reps.values });
  const viaLookup = buildDuplicateRecordValues({ id: 1, name: 'T', fields: [F(1, 'Name'), F(2, 'No')] }, source, { autoEnterOf: (id) => (id === 2 ? { serial: { next: '1', increment: 1 } } : undefined) });
  report.check('DUP', 'autoEnterOf-lookup', J(viaLookup.values) === J({ 1: 'Widget' }) && viaLookup.skippedFields.includes('No'), { got: viaLookup });
  const undecoded = buildDuplicateRecordValues({ id: 1, name: 'T', fields: [F(1, 'Name')] }, { id: 1, values: new Map([[1, [{ t: 'unparsed', raw: 'x', type: 'text' }]]]) });
  report.check('DUP', 'unparsed-skipped', J(undecoded.values) === '{}' && undecoded.skippedFields.includes('Name'));
});

await section('REPKEY', async () => {
  report.check('REPKEY', 'format', formatRepetitionUpdateKey(12, 1) === '12' && formatRepetitionUpdateKey(12, 0) === '12' && formatRepetitionUpdateKey(12, 3) === '12[3]');
  const rt = [[12, 1], [12, 3], [1, 100]].every(([f, rep]) => J(parseRepetitionKey(formatRepetitionUpdateKey(f, rep))) === J({ fieldId: f, repetition: rep }));
  report.check('REPKEY', 'round-trip', rt);
  report.check('REPKEY', 'explicit-rep-1', J(parseRepetitionKey('12[1]')) === J({ fieldId: 12, repetition: 1 }));
  const invalid = ['', 'abc', '0', '012', '12[0]', '12[]', '12[-1]', '12[a]', '12[3', '12 [3]', '-5', '1.5', '12[3][4]', 'Name[2]'];
  const accepted = invalid.filter((k) => parseRepetitionKey(k) !== undefined);
  report.check('REPKEY', 'invalid-rejected', accepted.length === 0, { accepted });
});

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const [k, v] of Object.entries(summary.scenarios)) console.log(`${k}: ${v.result} (${v.PASS} pass, ${v.FAIL} fail)`);
for (const c of summary.checks.filter((x) => x.result === 'FAIL')) console.log(`FAIL ${c.scenario}/${c.check} ${J(c)}`);
process.exit(report.failed ? 1 : 0);
