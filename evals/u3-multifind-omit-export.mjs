#!/usr/bin/env node
// Wave U3B offline eval: multi-request find / Omit / Constrain / Extend (src/read/multi-find.ts), Export Records
// CSV/TSV (src/read/export-records.ts) and the Find panel's multi-request controls (src/client/find.ts, DOM shim).
// No fixture file and no server.
//
// Scenarios:
//   PARSE       parseMultiFind accepts single/multi/omit/constrain/extend; rejects empty, >16 requests, bad mode,
//               >maxCriteria, malformed criteria, nested groups, unknown keys
//   APPLY       OR union; include + omit; leading omit; constrain (current order); extend (all-records order)
//   OMIT        omitRecordIds and showOmittedOnly
//   EXPORT      CSV escaping + BOM, TSV, formula neutralization, caps (400 / 429), response headers
//   PANEL       findPanel: legacy 4-arg path unchanged; multi controls; Omit request; Add Request; Constrain/Extend;
//               Any-criterion split; Omit Record / Show Omitted Only buttons
//
// Usage: node --no-warnings --experimental-strip-types evals/u3-multifind-omit-export.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/u3-multifind-omit-export-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const J = (v) => JSON.stringify(v);
const CANCEL = { deadline: Number.MAX_SAFE_INTEGER, check() {} };

async function section(name, fn) {
  try {
    await fn();
  } catch (e) {
    report.check(name, 'no-exception', false, { error: String(e?.stack ?? e) });
  }
}
const throwsStatus = (fn, status) => {
  try { fn(); return false; } catch (e) { return e?.status === status; }
};

const { parseMultiFind, applyMultiFind, omitRecordIds, showOmittedOnly, multiFindCriteria, MAX_FIND_REQUESTS } = await import('../src/read/multi-find.ts');
const { VIEW_LIMITS } = await import('../src/read/views.ts');
const { formatExportTable, exportResponseHeaders, MAX_EXPORT_ROWS, MAX_EXPORT_COLS } = await import('../src/read/export-records.ts');

const C = (fieldId, op, value) => (value === undefined ? { occurrenceId: 1, fieldId, op } : { occurrenceId: 1, fieldId, op, value });

// =============================================================================================
// PARSE
// =============================================================================================
await section('PARSE', async () => {
  const single = parseMultiFind({ requests: [{ criteria: [C(1, 'equals', 'A')] }] });
  report.check('PARSE', 'single', J(single) === J({ requests: [{ criteria: [C(1, 'equals', 'A')] }] }), { got: single });
  const multi = parseMultiFind({ requests: [{ criteria: [C(1, 'equals', 'A')] }, { criteria: [C(1, 'equals', 'B'), C(2, 'empty')], omit: true }], mode: 'replace' });
  report.check('PARSE', 'multi-omit', multi.requests.length === 2 && multi.requests[1].omit === true && multi.requests[1].criteria.length === 2 && !('value' in multi.requests[1].criteria[1]) && multi.mode === 'replace', { got: multi });
  report.check('PARSE', 'omit-false-dropped', !('omit' in parseMultiFind({ requests: [{ criteria: [C(1, 'contains', 'x')], omit: false }] }).requests[0]));
  report.check('PARSE', 'constrain', parseMultiFind({ requests: [{ criteria: [C(1, 'contains', 'x')] }], mode: 'constrain' }).mode === 'constrain');
  report.check('PARSE', 'extend', parseMultiFind({ requests: [{ criteria: [C(1, 'contains', 'x')] }], mode: 'extend' }).mode === 'extend');
  report.check('PARSE', 'null-undefined', parseMultiFind(undefined) === undefined && parseMultiFind(null) === undefined);
  report.check('PARSE', 'flat-criteria', J(multiFindCriteria(multi)) === J([C(1, 'equals', 'A'), C(1, 'equals', 'B'), C(2, 'empty')]));

  const ok = { criteria: [C(1, 'equals', 'A')] };
  const rejects = {
    'empty-requests': { requests: [] },
    'no-requests': {},
    'too-many-requests': { requests: Array.from({ length: MAX_FIND_REQUESTS + 1 }, () => ok) },
    'bad-mode': { requests: [ok], mode: 'merge' },
    'too-many-criteria': { requests: [{ criteria: Array.from({ length: VIEW_LIMITS.maxCriteria - 1 }, () => C(1, 'empty')) }, { criteria: [C(1, 'empty'), C(1, 'empty')] }] },
    'empty-criteria': { requests: [{ criteria: [] }] },
    'missing-value': { requests: [{ criteria: [{ occurrenceId: 1, fieldId: 1, op: 'equals' }] }] },
    'bad-ids': { requests: [{ criteria: [{ occurrenceId: 0, fieldId: 1, op: 'empty' }] }] },
    'nested-group': { requests: [{ criteria: [{ or: [C(1, 'empty')] }] }] },
    'unknown-key': { requests: [ok], extra: 1 },
    'unknown-request-key': { requests: [{ ...ok, and: [] }] },
    'omit-not-bool': { requests: [{ ...ok, omit: 'yes' }] },
    'not-object': [ok],
  };
  const accepted = Object.entries(rejects).filter(([, raw]) => !throwsStatus(() => parseMultiFind(raw), 400)).map(([k]) => k);
  report.check('PARSE', 'rejects-400', accepted.length === 0, { accepted });
  report.check('PARSE', 'max-requests-ok', !!parseMultiFind({ requests: Array.from({ length: MAX_FIND_REQUESTS }, () => ok) }));
  report.check('PARSE', 'bad-operator-501', throwsStatus(() => parseMultiFind({ requests: [{ criteria: [C(1, 'like', 'x')] }] }), 501));
});

// =============================================================================================
// APPLY over in-memory records: field 1 = city, field 2 = status
// =============================================================================================
const R = (id, city, status) => ({ id, city, status });
const ALL = [R(1, 'Boston', 'open'), R(2, 'Denver', 'closed'), R(3, 'Boston', 'closed'), R(4, 'Austin', 'open'), R(5, 'Denver', 'open'), R(6, 'Austin', 'closed')];
const matchCriterion = (rec, c) => {
  const v = c.fieldId === 1 ? rec.city : rec.status;
  if (c.op === 'empty') return !v;
  if (c.op === 'equals') return v.toLowerCase() === c.value.toLowerCase();
  throw new Error(`op ${c.op}`);
};
const ids = (spec, currentFoundIds) => applyMultiFind({ allRecords: ALL, currentFoundIds, spec, matchCriterion, cancel: CANCEL }).map((r) => r.id);

await section('APPLY', async () => {
  const or = ids({ requests: [{ criteria: [C(1, 'equals', 'Boston')] }, { criteria: [C(1, 'equals', 'Austin')] }] });
  report.check('APPLY', 'or-union', J(or) === J([1, 3, 4, 6]), { got: or });
  const and = ids({ requests: [{ criteria: [C(1, 'equals', 'Boston'), C(2, 'equals', 'open')] }] });
  report.check('APPLY', 'and-within-request', J(and) === J([1]), { got: and });
  const incOmit = ids({ requests: [{ criteria: [C(1, 'equals', 'Boston')] }, { criteria: [C(1, 'equals', 'Austin')] }, { criteria: [C(2, 'equals', 'closed')], omit: true }] });
  report.check('APPLY', 'include-then-omit', J(incOmit) === J([1, 4]), { got: incOmit });
  // Omit requests subtract across all include requests regardless of request order (include-OR minus omits).
  const reAdd = ids({ requests: [{ criteria: [C(1, 'equals', 'Boston')] }, { criteria: [C(2, 'equals', 'closed')], omit: true }, { criteria: [C(1, 'equals', 'Denver')] }] });
  report.check('APPLY', 'omit-applies-across-later-includes', J(reAdd) === J([1, 5]), { got: reAdd });
  const lead = ids({ requests: [{ criteria: [C(2, 'equals', 'closed')], omit: true }] });
  report.check('APPLY', 'leading-omit', J(lead) === J([1, 4, 5]), { got: lead });
  const leadTwo = ids({ requests: [{ criteria: [C(2, 'equals', 'closed')], omit: true }, { criteria: [C(1, 'equals', 'Denver')], omit: true }] });
  report.check('APPLY', 'all-omit', J(leadTwo) === J([1, 4]), { got: leadTwo });
  const constrain = ids({ requests: [{ criteria: [C(2, 'equals', 'open')] }], mode: 'constrain' }, [5, 3, 1, 99]);
  report.check('APPLY', 'constrain', J(constrain) === J([5, 1]), { got: constrain });
  const extend = ids({ requests: [{ criteria: [C(1, 'equals', 'Austin')] }], mode: 'extend' }, [5, 1, 4]);
  report.check('APPLY', 'extend', J(extend) === J([1, 4, 5, 6]), { got: extend });
  const noneConstrain = ids({ requests: [{ criteria: [C(2, 'equals', 'open')] }], mode: 'constrain' });
  report.check('APPLY', 'constrain-no-current', J(noneConstrain) === '[]', { got: noneConstrain });
  let checks = 0;
  applyMultiFind({ allRecords: ALL, spec: { requests: [{ criteria: [C(1, 'equals', 'x')] }] }, matchCriterion, cancel: { deadline: 0, check() { checks++; } } });
  report.check('APPLY', 'cancel-checked', checks >= ALL.length, { checks });
});

// =============================================================================================
// OMIT
// =============================================================================================
await section('OMIT', async () => {
  report.check('OMIT', 'omit-record', J(omitRecordIds([5, 1, 3, 4], new Set([1, 4]))) === J([5, 3]));
  report.check('OMIT', 'omit-missing-noop', J(omitRecordIds([5, 1], new Set([9]))) === J([5, 1]));
  report.check('OMIT', 'show-omitted', J(showOmittedOnly([1, 2, 3, 4, 5, 6], [5, 1, 3])) === J([2, 4, 6]));
  report.check('OMIT', 'show-omitted-all-found', J(showOmittedOnly([1, 2], [2, 1])) === '[]');
});

// =============================================================================================
// EXPORT
// =============================================================================================
await section('EXPORT', async () => {
  const cols = [{ id: 'a', label: 'Name' }, { id: 'b', label: 'Note, "quoted"' }, { id: 'c', label: 'Amount' }];
  const rows = [
    { a: 'Zoë', b: 'line1\nline2', c: '-42.5' },
    { a: 'He said "hi"', b: null, c: undefined },
    { a: '=CMD|\' /C calc\'!A0', b: '+1+1', c: '@SUM(A1:A2)' },
    { a: '-x', b: '\tlead', c: '-3.14' },
  ];
  const csvBuf = formatExportTable({ format: 'csv', columns: cols, rows });
  const csv = csvBuf.toString('utf8');
  report.check('EXPORT', 'bom', csvBuf[0] === 0xef && csvBuf[1] === 0xbb && csvBuf[2] === 0xbf);
  const want = '﻿Name,"Note, ""quoted""",Amount\r\n'
    + 'Zoë,"line1\nline2",-42.5\r\n'
    + '"He said ""hi""",,\r\n'
    + '\'=CMD|\' /C calc\'!A0,\'+1+1,\'@SUM(A1:A2)\r\n'
    + '\'-x,\'\tlead,-3.14\r\n';
  report.check('EXPORT', 'csv-exact', csv === want, { got: J(csv), want: J(want) });
  report.check('EXPORT', 'no-bom', formatExportTable({ format: 'csv', columns: cols.slice(0, 1), rows: [], includeBom: false }).toString('utf8') === 'Name\r\n');
  const tsv = formatExportTable({ format: 'tsv', columns: cols, rows: rows.slice(0, 2), includeBom: false }).toString('utf8');
  const wantTsv = 'Name\tNote, "quoted"\tAmount\r\n'.replace('Note, "quoted"', '"Note, ""quoted"""') + 'Zoë\t"line1\nline2"\t-42.5\r\n"He said ""hi"""\t\t\r\n';
  report.check('EXPORT', 'tsv-exact', tsv === wantTsv, { got: J(tsv), want: J(wantTsv) });
  const tsvTab = formatExportTable({ format: 'tsv', columns: [{ id: 'a', label: 'A' }], rows: [{ a: 'x\ty' }, { a: 'a,b' }], includeBom: false }).toString('utf8');
  report.check('EXPORT', 'tsv-tab-quoted-comma-plain', tsvTab === 'A\r\n"x\ty"\r\na,b\r\n', { got: J(tsvTab) });

  const manyCols = Array.from({ length: MAX_EXPORT_COLS + 1 }, (_, i) => ({ id: `c${i}`, label: `C${i}` }));
  report.check('EXPORT', 'col-cap-400', throwsStatus(() => formatExportTable({ format: 'csv', columns: manyCols, rows: [] }), 400));
  report.check('EXPORT', 'col-cap-exact-ok', formatExportTable({ format: 'csv', columns: manyCols.slice(0, MAX_EXPORT_COLS), rows: [] }).length > 0);
  report.check('EXPORT', 'no-cols-400', throwsStatus(() => formatExportTable({ format: 'csv', columns: [], rows: [] }), 400));
  const manyRows = Array.from({ length: MAX_EXPORT_ROWS + 1 }, () => ({}));
  report.check('EXPORT', 'row-cap-429', throwsStatus(() => formatExportTable({ format: 'csv', columns: cols, rows: manyRows }), 429));
  report.check('EXPORT', 'bad-format-400', throwsStatus(() => formatExportTable({ format: 'xlsx', columns: cols, rows: [] }), 400));

  const hdr = exportResponseHeaders('../Q4 "Report"\r\nX-Evil: 1', 'csv', 123);
  const cd = hdr['Content-Disposition'];
  report.check('EXPORT', 'headers-csv', hdr['Cache-Control'] === 'no-store' && hdr['X-Content-Type-Options'] === 'nosniff' && hdr['Content-Type'] === 'text/csv; charset=utf-8' && hdr['Content-Length'] === '123', { got: hdr });
  report.check('EXPORT', 'disposition-sanitized', /^attachment; filename="[A-Za-z0-9 ._-]+\.csv"$/.test(cd) && !/[\r\n"\/]/.test(cd.slice('attachment; filename="'.length, -1)) && !cd.includes('..'), { got: cd });
  const tsvHdr = exportResponseHeaders('', 'tsv', 0);
  report.check('EXPORT', 'headers-tsv', tsvHdr['Content-Type'] === 'text/tab-separated-values; charset=utf-8' && tsvHdr['Content-Disposition'] === 'attachment; filename="export.tsv"', { got: tsvHdr });
});

// =============================================================================================
// PANEL over a minimal DOM shim
// =============================================================================================
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.attrs = new Map();
    this.children = [];
    this.parent = null;
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.placeholder = '';
    this.disabled = false;
    this._value = undefined;
    this._checked = undefined;
    this.focused = false;
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'disabled') this.disabled = true; }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  append(...c) {
    for (const x of c) {
      const n = typeof x === 'string' ? Object.assign(new El('#text'), { textContent: x }) : x;
      if (n.parent) n.remove();
      n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...c) { for (const x of this.children) x.parent = null; this.children = []; this.append(...c); }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter((x) => x !== this); this.parent = null; } }
  addEventListener(t, fn) { (this.listeners.get(t) ?? this.listeners.set(t, []).get(t)).push(fn); }
  fire(t, ev = {}) { for (const fn of this.listeners.get(t) ?? []) fn({ preventDefault() {}, ...ev }); }
  click() { this.fire('click'); }
  focus() { this.focused = true; }
  all(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.all(pred, out); } return out; }
  querySelectorAll(sel) { const cls = sel.replace(/^\./, ''); return this.all((e) => e.className.split(' ').includes(cls)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  get text() { return this.tagName === '#TEXT' ? this.textContent : this.textContent + this.children.map((c) => c.text).join(''); }
  get checked() { return this._checked ?? this.attrs.has('checked'); }
  set checked(v) { this._checked = !!v; }
  get value() {
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'SELECT') { const opts = this.children.filter((c) => c.tagName === 'OPTION'); return (opts.find((o) => o.attrs.has('selected')) ?? opts[0])?.value ?? ''; }
    return this.getAttribute('value') ?? '';
  }
  set value(v) { this._value = String(v); }
}
globalThis.document = { createElement: (t) => new El(t) };
const { findPanel } = await import('../src/client/find.ts');

const FIELDS = [{ occurrenceId: 1, fieldId: 1, label: 'City', type: 'text' }, { occurrenceId: 1, fieldId: 2, label: 'Status', type: 'text' }];
const button = (root, label) => root.all((e) => e.tagName === 'BUTTON' && e.textContent === label)[0];
const submit = (form) => form.fire('submit');
const setRow = (row, fieldKey, op, value) => {
  const fld = row.querySelector('.fld'); fld.value = fieldKey; fld.fire('change');
  const o = row.querySelector('.op'); o.value = op; o.fire('change');
  if (value !== undefined) row.querySelector('.val').value = value;
};

await section('PANEL', async () => {
  // Legacy 4-argument call: no multi controls; same {and|or} contract.
  let applied = 'unset';
  const legacy = findPanel(FIELDS, { and: [C(1, 'equals', 'Boston')] }, (r) => { applied = r; }, () => {});
  report.check('PANEL', 'legacy-no-multi-controls', !button(legacy, '+ Add Request') && !legacy.querySelector('.mode') && !legacy.querySelector('.omit') && !button(legacy, 'Omit Record') && !button(legacy, 'Show Omitted Only'));
  report.check('PANEL', 'legacy-rows-direct-child', legacy.children[1].className === 'rows' && legacy.children[1].children.length === 1);
  submit(legacy);
  report.check('PANEL', 'legacy-apply-and', J(applied) === J({ and: [C(1, 'equals', 'Boston')] }), { got: applied });
  legacy.querySelector('.match').value = 'or';
  submit(legacy);
  report.check('PANEL', 'legacy-apply-or', J(applied) === J({ or: [C(1, 'equals', 'Boston')] }), { got: applied });

  // Multi: one include request in Find mode still goes through apply.
  let multiSpec = null;
  applied = 'unset';
  let omitClicks = 0, showClicks = 0;
  const opts = { onMultiFind: (s) => { multiSpec = s; }, onOmitRecord: () => { omitClicks++; }, onShowOmitted: () => { showClicks++; }, hasCurrentRecord: true };
  const p = findPanel(FIELDS, { and: [C(1, 'equals', 'Boston')] }, (r) => { applied = r; }, () => {}, opts);
  const modeSel = p.querySelector('.mode');
  report.check('PANEL', 'multi-controls', !!button(p, '+ Add Request') && !!modeSel && p.querySelectorAll('.omit').length === 1 && p.querySelectorAll('.request').length === 1
    && J(modeSel.children.map((o) => o.textContent)) === J(['Find', 'Constrain', 'Extend']));
  report.check('PANEL', 'request-label', p.querySelector('.request').text.includes('Request 1') && p.querySelector('.omit-label').text.includes('Omit'));
  submit(p);
  report.check('PANEL', 'single-request-uses-apply', J(applied) === J({ and: [C(1, 'equals', 'Boston')] }) && multiSpec === null, { got: applied });

  // Add Request: second request, removable; first has no remove button.
  button(p, '+ Add Request').click();
  const reqs = p.querySelectorAll('.request');
  report.check('PANEL', 'add-request', reqs.length === 2 && reqs[1].text.includes('Request 2') && !reqs[0].all((e) => e.getAttribute('aria-label') === 'Remove request').length && reqs[1].all((e) => e.getAttribute('aria-label') === 'Remove request').length === 1);
  setRow(reqs[1].querySelector('.row'), '1:2', 'equals', 'closed');
  reqs[1].querySelector('.omit').checked = true;
  submit(p);
  report.check('PANEL', 'omit-request-spec', J(multiSpec) === J({ requests: [{ criteria: [C(1, 'equals', 'Boston')] }, { criteria: [C(2, 'equals', 'closed')], omit: true }], mode: 'replace' }), { got: multiSpec });

  // Two include requests → multi (OR across requests).
  reqs[1].querySelector('.omit').checked = false;
  multiSpec = null;
  submit(p);
  report.check('PANEL', 'two-includes-spec', J(multiSpec) === J({ requests: [{ criteria: [C(1, 'equals', 'Boston')] }, { criteria: [C(2, 'equals', 'closed')] }], mode: 'replace' }), { got: multiSpec });

  // Remove request 2 and renumber; Constrain with one request goes to onMultiFind.
  reqs[1].all((e) => e.getAttribute('aria-label') === 'Remove request')[0].click();
  report.check('PANEL', 'remove-request', p.querySelectorAll('.request').length === 1);
  modeSel.value = 'constrain';
  multiSpec = null; applied = 'unset';
  submit(p);
  report.check('PANEL', 'constrain-spec', J(multiSpec) === J({ requests: [{ criteria: [C(1, 'equals', 'Boston')] }], mode: 'constrain' }) && applied === 'unset', { got: multiSpec });
  modeSel.value = 'extend';
  submit(p);
  report.check('PANEL', 'extend-spec', multiSpec?.mode === 'extend', { got: multiSpec });

  // Any criterion in multi mode splits a request into one request per criterion.
  modeSel.value = 'replace';
  button(p, 'Add criterion').click();
  const rows1 = p.querySelector('.request').querySelector('.rows');
  setRow(rows1.children[1], '1:1', 'equals', 'Austin');
  p.querySelector('.omit').checked = true;
  p.querySelector('.match').value = 'or';
  submit(p);
  report.check('PANEL', 'any-split-omit', J(multiSpec) === J({ requests: [{ criteria: [C(1, 'equals', 'Boston')], omit: true }, { criteria: [C(1, 'equals', 'Austin')], omit: true }], mode: 'replace' }), { got: multiSpec });

  // Quick actions.
  button(p, 'Omit Record').click();
  button(p, 'Show Omitted Only').click();
  report.check('PANEL', 'quick-actions', omitClicks === 1 && showClicks === 1);
  const noRec = findPanel(FIELDS, null, () => {}, () => {}, { ...opts, hasCurrentRecord: false });
  report.check('PANEL', 'omit-record-disabled-without-record', button(noRec, 'Omit Record').disabled === true);
  const actionsOnly = findPanel(FIELDS, null, () => {}, () => {}, { onShowOmitted: () => {} });
  report.check('PANEL', 'actions-without-multi', !!button(actionsOnly, 'Show Omitted Only') && !button(actionsOnly, 'Omit Record') && !button(actionsOnly, '+ Add Request'));

  // Request cap.
  const cap = findPanel(FIELDS, null, () => {}, () => {}, opts);
  for (let i = 0; i < 20; i++) button(cap, '+ Add Request').click();
  report.check('PANEL', 'request-cap-16', cap.querySelectorAll('.request').length === MAX_FIND_REQUESTS, { got: cap.querySelectorAll('.request').length });
});

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const [k, v] of Object.entries(summary.scenarios)) console.log(`${k}: ${v.result} (${v.PASS} pass, ${v.FAIL} fail)`);
for (const c of summary.checks.filter((x) => x.result === 'FAIL')) console.log(`FAIL ${c.scenario}/${c.check} ${J(c)}`);
process.exit(report.failed ? 1 : 0);
