#!/usr/bin/env node
// Wave U2A offline eval: non-'=' relationship joins, unstored-calculation match keys and sorted relationships
// (src/read/relationships.ts), portal filters / portal row creation / current-table portals (src/read/portal-filter.ts)
// and the portal blank creation row (src/client/portal.ts drawPortal under a minimal DOM shim).
//
// Everything runs on a synthetic in-memory ReadSnapshot (no .fmp12 file, no server). Tables:
//   P (1): id, name, lo, hi, tags (multi-line text), cKey = Upper ( name ) (unstored calculation)
//   C (2): id, pid, val, code, label, cRight (unstored calculation)
// Occurrences: P=10; one occurrence of C per relationship (C=20, C_x=21, C_lt=22, ...), so every path is unique.
//
// Scenarios:
//   OPERATORS    normalizeJoinOperator spellings; '×' relates all; '<' '≤'+'≥' '>' '≠' by value; reverse navigation
//                flips the operator; raw operator bytes win over the reader's decoded operator; without a raw tree the
//                reader's operator is used
//   MULTILINE    '=' and '≠' on return-separated keys (ANY left line vs ANY right line); empty keys never match
//   BUDGET       budget.related caps a Cartesian hop; budget.rows and budget.visits cap comparisons (429);
//                cancellation is checked inside the comparison loop
//   CALC-KEY     an unstored calculation on the source side gives the match key; on the related side it is refused
//   SORT         relationshipSortKeys shapes; a sorted relationship orders related() (first related value follows);
//                a sorted relationship with no decoded spec is refused
//   PATH         Resolver.path admits a path whose only refusal is an evaluable non-'=' relationship
//   FILTER       evaluatePortalFilter keeps/drops rows; parent and portal references; 403 for a denied field/table;
//                501 for an unsupported formula
//   CREATE       portalCreateInfo extracts parent key values; refuses allowCreate=false and non-'=' predicates
//   CURRENT      currentTablePortalRows keeps found-set order, skips missing ids, applies the filter
//   UI           drawPortal renders .fm-portal-row-new only with allowCreate + createPortalRow on a ready portal,
//                calls createPortalRow with entered values (Add button and Enter), keeps rows/delete/More rows
//
// Usage: node --no-warnings --experimental-strip-types evals/u2-portals-relationships.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/u2-portals-relationships-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const J = (v) => JSON.stringify(v);
const CANCEL = { deadline: Number.MAX_SAFE_INTEGER, check() {} };
const big = () => ({ visits: 1e9 });
const ids = (recs) => recs.map((r) => r.id);
function thrown(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return { status: e.status, code: e.code, message: e.message, name: e.name };
  }
}

// ---- synthetic snapshot ----------------------------------------------------------------------------------------
const field = (id, name, type, extra = {}) => ({
  id, name, type, kind: 'normal', repetitions: 1, global: false, stored: true, read: { supported: true },
  indexed: false, required: false, unique: false, alwaysValidate: false, keyCandidate: false, ...extra,
});
const unstoredCalc = (id, name, type) => field(id, name, type, { kind: 'calculation', stored: false, read: { supported: false, reason: 'unstored-calculation' } });
const P_FIELDS = [field(1, 'id', 'number'), field(2, 'name', 'text'), field(3, 'lo', 'number'), field(4, 'hi', 'number'), field(5, 'tags', 'text'), unstoredCalc(6, 'cKey', 'text')];
const C_FIELDS = [field(1, 'id', 'number'), field(2, 'pid', 'number'), field(3, 'val', 'number'), field(4, 'code', 'text'), field(5, 'label', 'text'), unstoredCalc(6, 'cRight', 'text')];

const n = (v) => [{ t: 'number', v: String(v) }];
const s = (v) => (v === '' ? [] : [{ t: 'text', v }]);
const rec = (id, vals) => ({ id, values: new Map(Object.entries(vals).map(([k, v]) => [Number(k), v])) });
const P_ROWS = [
  rec(1, { 1: n(1), 2: s('Alpha'), 3: n(10), 4: n(20), 5: s('red\rblue') }),
  rec(2, { 1: n(2), 2: s('Beta'), 3: n(25), 4: n(30) }),
  rec(3, { 1: n(3), 2: s('Gamma'), 3: n(0), 4: n(0), 5: s('red') }),
];
const C_ROWS = [
  rec(1, { 1: n(1), 2: n(1), 3: n(5), 4: s('red'), 5: s('a') }),
  rec(2, { 1: n(2), 2: n(1), 3: n(15), 4: s('green'), 5: s('b') }),
  rec(3, { 1: n(3), 2: n(1), 3: n(20), 4: s('BLUE'), 5: s('c') }),
  rec(4, { 1: n(4), 2: n(2), 3: n(30), 4: s('alpha'), 5: s('d') }),
  rec(5, { 1: n(5), 2: n(2), 3: n(12), 4: s('beta'), 5: s('e') }),
];

// Relationship specs: id, right occurrence (+ name), predicates [leftField, op, rightField], raw operator bytes,
// presentation capability, flags.
const OPS = ['=', '≠', '<', '≤', '>', '≥', '×'];
const RELS = [
  { id: 100, occ: 20, name: 'C', preds: [[1, '=', 2]], rightCreate: true },
  { id: 101, occ: 21, name: 'C_x', preds: [[1, '×', 1]] },
  { id: 102, occ: 22, name: 'C_lt', preds: [[3, '<', 3]] },
  { id: 103, occ: 23, name: 'C_range', preds: [[3, '≤', 3], [4, '≥', 3]] },
  // The reader decodes '=' here (as it does for unknown bytes); the raw byte says '>'.
  { id: 104, occ: 24, name: 'C_gt', preds: [[3, '>', 3]], readerOps: ['='] },
  { id: 105, occ: 25, name: 'C_ne', preds: [[5, '≠', 4]] },
  { id: 106, occ: 26, name: 'C_calc', preds: [[6, '=', 4]], rightCreate: true },
  { id: 107, occ: 27, name: 'C_sorted', preds: [[1, '=', 2]], sorted: true, sortRight: [{ fieldId: 3, descending: true }] },
  { id: 108, occ: 28, name: 'C_sorted_undecoded', preds: [[1, '=', 2]], sorted: true },
  { id: 109, occ: 29, name: 'C_tags', preds: [[5, '=', 4]] },
  { id: 110, occ: 30, name: 'C_create_lt', preds: [[3, '<', 3]], rightCreate: true },
  { id: 111, occ: 31, name: 'C_nocreate', preds: [[1, '=', 2]], rightCreate: false },
  { id: 112, occ: 32, name: 'C_rightcalc', preds: [[2, '=', 6]] },
];
function presentationOf(r) {
  const ops = r.preds.map((p) => p[1]);
  const odd = ops.find((o) => o !== '=' && o !== '×');
  let capability = { status: 'supported' };
  if (odd) capability = { status: 'unsupported', reason: `join-operator-byte-0${OPS.indexOf(odd)}` };
  else if (r.sorted) capability = { status: 'unsupported', reason: 'relationship-sort-undecoded' };
  return { id: r.id, left: 10, right: r.occ, operators: capability.status === 'supported' ? ops : [], capability };
}
function makeSnapshot({ raw = true } = {}) {
  const occurrences = [{ id: 10, name: 'P', tableId: 1, local: true }, ...RELS.map((r) => ({ id: r.occ, name: r.name, tableId: 2, local: true }))];
  const catalog = {
    tables: [{ id: 1, name: 'P', fields: P_FIELDS }, { id: 2, name: 'C', fields: C_FIELDS }],
    occurrences,
    relationships: RELS.map((r) => ({
      id: r.id, leftOccurrenceId: 10, rightOccurrenceId: r.occ,
      predicates: r.preds.map(([l, op, rr]) => ({ leftFieldId: l, rightFieldId: rr, operator: op })),
      navigable: r.preds.every((p) => p[1] === '='), ...(r.preds.every((p) => p[1] === '=') ? {} : { refusal: 'predicate-field-missing' }),
    })),
    dateOrder: 'MDY',
  };
  const schema = {
    relationships: RELS.map((r) => ({
      id: r.id, leftTableOccurrenceId: 10, rightTableOccurrenceId: r.occ,
      predicates: r.preds.map(([l, op, rr], i) => ({ leftFieldId: l, operator: r.readerOps?.[i] ?? op, rightFieldId: rr, leftField: 'x', rightField: 'y' })),
      sorted: !!r.sorted, leftCreate: false, rightCreate: !!r.rightCreate,
      ...(r.sortRight ? { sortRight: r.sortRight } : {}),
    })),
  };
  const relationships = new Map(RELS.map((r) => [r.id, presentationOf(r)]));
  const node = (children = new Map(), kv = new Map()) => ({ children, kv, child(...path) { let x = this; for (const p of path) { x = x?.children.get(p); if (!x) return undefined; } return x; } });
  const relsNode = node(new Map(RELS.map((r) => [r.id, node(new Map([[3, node(new Map(), new Map(r.preds.map((p, i) => [i + 1, new Uint8Array([OPS.indexOf(p[1]), 0])])))]]))])));
  const root = node(new Map([[3, node(new Map([[251, node(new Map([[5, relsNode]]))]]))]]));
  const rows = { 1: P_ROWS, 2: C_ROWS };
  const defs = new Map([
    [1, new Map([[6, { calculation: { text: 'Upper ( name )', contextOccurrenceId: 10 } }]])],
    [2, new Map([[6, { calculation: { text: 'Lower ( code )', contextOccurrenceId: 20 } }]])],
  ]);
  return {
    database: 'u2a', generation: { seq: 1 }, isRetired: false,
    catalog: () => catalog,
    presentation: () => ({ relationships }),
    savedGlobals: () => new Map(),
    fieldDefinitions: () => defs,
    designSchema: () => schema,
    ...(raw ? { rootNode: () => root } : {}),
    table: (id) => catalog.tables.find((t) => t.id === id),
    *scan(tableId, cancel) { for (const r of rows[tableId] ?? []) { cancel.check(); yield r; } },
    *scanText(tableId) { for (const r of rows[tableId] ?? []) yield { id: r.id, values: new Map() }; },
    record: (tableId, id) => (rows[tableId] ?? []).find((r) => r.id === id),
    lease: () => () => {},
    retire() {},
  };
}

const { resolverFor, normalizeJoinOperator, relationshipSortKeys } = await import('../src/read/relationships.ts');
const { evaluatePortalFilter, portalCreateInfo, currentTablePortalRows } = await import('../src/read/portal-filter.ts');

try {
  const snap = makeSnapshot();
  const R = resolverFor(snap);
  const P = (id) => P_ROWS.find((r) => r.id === id);
  const C = (id) => C_ROWS.find((r) => r.id === id);
  const rel = (occ, p = 1, budget = big()) => ids(R.related(10, P(p), occ, CANCEL, budget));

  // ---- OPERATORS
  const spellings = { '=': '=', '<>': '≠', '!=': '≠', '≠': '≠', '<': '<', '<=': '≤', '≤': '≤', '>': '>', '>=': '≥', '≥': '≥', '×': '×', x: '×', X: '×' };
  report.check('OPERATORS', 'normalizeJoinOperator maps every FileMaker spelling', Object.entries(spellings).every(([k, v]) => normalizeJoinOperator(k) === v) && normalizeJoinOperator('~') === undefined);
  report.check('OPERATORS', "'=' unchanged: P1 -> C by id = pid", J(rel(20)) === J([1, 2, 3]), { got: rel(20) });
  report.check('OPERATORS', "'×' relates every record (also for a record with empty keys)", J(rel(21, 1)) === J([1, 2, 3, 4, 5]) && J(rel(21, 2)) === J([1, 2, 3, 4, 5]));
  report.check('OPERATORS', "'<' P.lo < C.val", J(rel(22, 1)) === J([2, 3, 4, 5]) && J(rel(22, 2)) === J([4]), { p1: rel(22, 1), p2: rel(22, 2) });
  report.check('OPERATORS', "'≤' and '≥' range join (lo ≤ val and hi ≥ val)", J(rel(23, 1)) === J([2, 3, 5]) && J(rel(23, 2)) === J([4]), { p1: rel(23, 1), p2: rel(23, 2) });
  report.check('OPERATORS', "raw byte '>' wins over the reader's '=' (P.lo > C.val)", J(rel(24, 1)) === J([1]), { got: rel(24, 1) });
  const back = (cid) => ids(R.related(22, C(cid), 10, CANCEL, big()));
  report.check('OPERATORS', 'reverse navigation flips the operator (C_lt -> P: P.lo < C.val)', J(back(2)) === J([1, 3]) && J(back(4)) === J([1, 2, 3]), { c2: back(2), c4: back(4) });
  const noRaw = resolverFor(makeSnapshot({ raw: false }));
  report.check('OPERATORS', "without a raw tree the reader's decoded operator is used", J(ids(noRaw.related(10, P(1), 22, CANCEL, big()))) === J([2, 3, 4, 5]));

  // ---- MULTILINE
  report.check('MULTILINE', "'=' on a multi-line key: any line matches (case-insensitive)", J(rel(29, 1)) === J([1, 3]), { got: rel(29, 1) });
  report.check('MULTILINE', "'≠' with two left lines: every non-empty right key differs from some line", J(rel(25, 1)) === J([1, 2, 3, 4, 5]), { got: rel(25, 1) });
  report.check('MULTILINE', "'≠' with one left line excludes the equal key", J(rel(25, 3)) === J([2, 3, 4, 5]), { got: rel(25, 3) });
  report.check('MULTILINE', 'an empty left key matches nothing under a comparison', J(rel(25, 2)) === J([]) && J(rel(29, 2)) === J([]));

  // ---- BUDGET
  const e1 = thrown(() => rel(21, 1, { visits: 1e9, related: 3 }));
  report.check('BUDGET', 'budget.related caps a Cartesian hop (429)', e1?.status === 429, { got: e1 });
  const e2 = thrown(() => rel(22, 1, { visits: 1e9, rows: 3 }));
  report.check('BUDGET', 'budget.rows caps comparisons of a range join (429)', e2?.status === 429, { got: e2 });
  const rowsBudget = { visits: 1e9, rows: 100 };
  rel(22, 1, rowsBudget);
  report.check('BUDGET', 'each comparison is charged to budget.rows', rowsBudget.rows === 95, { left: rowsBudget.rows });
  const e3 = thrown(() => rel(23, 1, { visits: 3 }));
  report.check('BUDGET', 'budget.visits caps comparisons (429)', e3?.status === 429, { got: e3 });
  let checks = 0;
  const cancelAt = { deadline: 0, check() { if (++checks > 3) { const err = new Error('cancelled'); err.name = 'Cancelled'; throw err; } } };
  R.records(2, CANCEL);
  const e4 = thrown(() => R.related(10, P(1), 22, cancelAt, big()));
  report.check('BUDGET', 'cancellation is checked inside the comparison loop', e4?.message === 'cancelled' && checks === 4, { got: e4, checks });
  const e5 = thrown(() => rel(23, 1, { visits: 1e9, related: 2 }));
  report.check('BUDGET', 'budget.related caps a range join (429)', e5?.status === 429, { got: e5 });

  // ---- CALC-KEY
  report.check('CALC-KEY', 'unstored calculation Upper ( name ) is the source key (P1 ALPHA -> C4 alpha)', J(rel(26, 1)) === J([4]) && J(rel(26, 2)) === J([5]), { p1: rel(26, 1), p2: rel(26, 2) });
  const scoped = resolverFor(snap, 'scope-a');
  report.check('CALC-KEY', 'a scoped view evaluates the same calculation key', J(ids(scoped.related(10, P(1), 26, CANCEL, big()))) === J([4]));
  const e6 = thrown(() => rel(32, 1));
  report.check('CALC-KEY', 'an unstored calculation on the related side is refused (501)', e6?.status === 501 && /unstored calculation on the related side/.test(e6.message), { got: e6 });
  report.check('CALC-KEY', 'matchValues returns the evaluated key', J(R.matchValues(10, 1, 6, P(2), CANCEL, big())) === J([{ t: 'text', v: 'BETA' }]));

  // ---- SORT
  report.check('SORT', 'relationshipSortKeys: sortRight array for leftToRight', J(relationshipSortKeys({ sortRight: [{ fieldId: 3, descending: true }] }, 'leftToRight')) === J([{ fieldId: 3, descending: true }]));
  report.check('SORT', 'relationshipSortKeys: sort.left with field ref and order', J(relationshipSortKeys({ sort: { left: [{ field: { id: 2 }, order: 'descending' }] } }, 'rightToLeft')) === J([{ fieldId: 2, descending: true }]));
  report.check('SORT', 'relationshipSortKeys: bare sort array is the right side only', J(relationshipSortKeys({ sort: [{ fieldId: 4 }] }, 'leftToRight')) === J([{ fieldId: 4, descending: false }]) && relationshipSortKeys({ sort: [{ fieldId: 4 }] }, 'rightToLeft') === undefined);
  report.check('SORT', 'relationshipSortKeys: boolean flags carry no spec', relationshipSortKeys({ sortLeft: true, sorted: true }, 'rightToLeft') === undefined);
  report.check('SORT', 'sorted relationship orders related records (val descending)', J(rel(27, 1)) === J([3, 2, 1]), { got: rel(27, 1) });
  report.check('SORT', 'first related record follows the sort', R.related(10, P(1), 27, CANCEL, big())[0]?.id === 3);
  const e7 = thrown(() => rel(28, 1));
  report.check('SORT', 'sorted relationship without a decoded spec stays refused (501)', e7?.status === 501 && /relationship-sort-undecoded/.test(e7.message), { got: e7 });
  report.check('SORT', 'reverse navigation of a right-sorted relationship is unsorted (ascending id)', J(ids(R.related(27, C(2), 10, CANCEL, big()))) === J([1]));

  // ---- PATH
  report.check('PATH', "path() admits an evaluable non-'=' relationship", J(R.path(10, 22)) === J([102]) && J(R.path(10, 27)) === J([107]));
  const e8 = thrown(() => R.path(10, 28));
  report.check('PATH', 'path() still refuses an undecoded sorted relationship', e8?.status === 501, { got: e8 });

  // ---- FILTER
  const host = { accountPrivilegeSetName: '[Full Access]', windowMode: 0 };
  const rows20 = R.related(10, P(1), 20, CANCEL, big());
  const filter = (formula, extra = {}) => evaluatePortalFilter({
    resolver: R, formula, parentOccurrenceId: 10, parentRecord: P(1), portalOccurrenceId: 20, rows: rows20, host,
    evaluationTime: '2026-12-15T00:00:00Z', cancel: CANCEL, budget: big(), steps: { left: 1e6 },
    isFieldAllowed: () => true, isTableAllowed: () => true, ...extra,
  });
  const f1 = filter('C::val > 12');
  report.check('FILTER', 'parent-context formula on portal rows keeps matches and drops the rest', f1.ok && J(ids(f1.rows)) === J([2, 3]), { got: f1.ok ? ids(f1.rows) : f1 });
  const f2 = filter('C::val > lo');
  report.check('FILTER', 'parent field (lo) and portal field together', f2.ok && J(ids(f2.rows)) === J([2, 3]), { got: f2.ok ? ids(f2.rows) : f2 });
  const f3 = filter('val > P::lo');
  report.check('FILTER', 'portal-context formula reading the parent record', f3.ok && J(ids(f3.rows)) === J([2, 3]), { got: f3.ok ? ids(f3.rows) : f3 });
  const f4 = filter('C::code = "red"');
  report.check('FILTER', 'text comparison', f4.ok && J(ids(f4.rows)) === J([1]), { got: f4.ok ? ids(f4.rows) : f4 });
  const f5 = filter('');
  report.check('FILTER', 'an empty formula keeps every row', f5.ok && J(ids(f5.rows)) === J([1, 2, 3]));
  const f6 = filter('C::val > 12', { isFieldAllowed: (t, f) => !(t === 2 && f === 3) });
  report.check('FILTER', 'a denied field refuses the filter (403)', !f6.ok && f6.status === 403, { got: f6 });
  const f7 = filter('C::val > 12', { isTableAllowed: (t) => t !== 2 });
  report.check('FILTER', 'a denied table refuses the filter (403)', !f7.ok && f7.status === 403, { got: f7 });
  const f8 = filter('Let ( x = 1 ; x )');
  report.check('FILTER', 'an unsupported formula is 501', !f8.ok && f8.status === 501, { got: f8 });
  const f9 = filter('C::label');
  report.check('FILTER', 'a non-numeric result drops every row', f9.ok && f9.rows.length === 0, { got: f9.ok ? ids(f9.rows) : f9 });

  // ---- CREATE
  const c1 = portalCreateInfo(snap, 10, 20, P(1));
  report.check('CREATE', 'allowCreate=true extracts the parent key into the child key field', c1.allowed && c1.tableId === 2 && J(c1.foreignKeys) === J({ 2: '1' }), { got: c1 });
  const c2 = portalCreateInfo(snap, 10, 31, P(1));
  report.check('CREATE', 'allowCreate=false is refused', !c2.allowed && c2.reason === 'relationship-does-not-allow-creation', { got: c2 });
  const c3 = portalCreateInfo(snap, 10, 30, P(1));
  report.check('CREATE', "a non-'=' predicate is refused", !c3.allowed && c3.reason === 'non-equality-predicate', { got: c3 });
  const c4 = portalCreateInfo(snap, 10, 26, P(2));
  report.check('CREATE', 'an unstored-calculation parent key gives its evaluated value', c4.allowed && J(c4.foreignKeys) === J({ 4: 'BETA' }), { got: c4 });
  const c5 = portalCreateInfo(snap, 10, 10, P(1));
  report.check('CREATE', 'a current-table portal is refused', !c5.allowed, { got: c5 });

  // ---- CURRENT
  report.check('CURRENT', 'found-set order kept, missing ids skipped', J(ids(currentTablePortalRows([3, 1, 99], R, 1, CANCEL))) === J([3, 1]));
  report.check('CURRENT', 'filter applied', J(ids(currentTablePortalRows([3, 1, 2], R, 1, CANCEL, (r) => r.id !== 3))) === J([1, 2]));
} catch (e) {
  report.check('RUN', 'read-side scenarios completed without an exception', false, { error: String(e?.stack ?? e) });
}

// ---- UI (minimal DOM shim) -------------------------------------------------------------------------------------
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attrs = new Map();
    this.className = '';
    this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.textContent = '';
    this.value = '';
    this.listeners = new Map();
    this.disabled = false;
  }
  get classList() {
    const el = this;
    const list = () => el.className.split(' ').filter(Boolean);
    return {
      add: (...c) => { el.className = [...new Set([...list(), ...c])].join(' '); },
      remove: (...c) => { el.className = list().filter((x) => !c.includes(x)).join(' '); },
      contains: (c) => list().includes(c),
    };
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'disabled') this.disabled = true; }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  addEventListener(t, f) { (this.listeners.get(t) ?? this.listeners.set(t, []).get(t)).push(f); }
  append(...xs) { for (const x of xs) this.children.push(typeof x === 'string' ? Object.assign(new El('#text'), { textContent: x }) : x); }
  focus() {}
  fire(type, init = {}) {
    let prevented = false;
    const ev = { type, target: this, key: init.key, preventDefault() { prevented = true; }, stopPropagation() {} };
    for (const f of this.listeners.get(type) ?? []) f(ev);
    return prevented;
  }
  click() { return this.fire('click'); }
  findAll(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.findAll?.(pred, out); } return out; }
  find(pred) { return this.findAll(pred)[0]; }
  byClass(cls) { return this.findAll((c) => (c.className ?? '').split(' ').includes(cls)); }
}
globalThis.document = { createElement: (t) => new El(t), querySelector: () => null, documentElement: { dataset: {} }, activeElement: null };
globalThis.location ??= { hash: '', pathname: '/' };
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };

try {
  const { drawPortal } = await import('../src/client/portal.ts');
  const portalObj = (desc = {}, extra = {}) => ({
    id: 50,
    bounds: { left: 0, top: 100, right: 300, bottom: 160 },
    portal: { occurrenceId: 20, tableId: 2, rows: 3, allowDelete: false, allowCreate: true, ...desc },
    children: [
      { id: 51, bounds: { left: 0, top: 100, right: 100, bottom: 120 }, binding: { occurrenceId: 20, fieldId: 3, repetitions: 1 } },
      { id: 52, bounds: { left: 100, top: 100, right: 200, bottom: 120 }, binding: { occurrenceId: 20, fieldId: 4, repetitions: 1 } },
      { id: 53, bounds: { left: 200, top: 100, right: 250, bottom: 120 }, binding: { occurrenceId: 20, fieldId: 6, repetitions: 1 } },
      { id: 54, bounds: { left: 250, top: 100, right: 300, bottom: 120 }, binding: { occurrenceId: 10, fieldId: 2, repetitions: 1 } },
    ],
    ...extra,
  });
  const calls = [];
  const deletes = [];
  const mkEnv = ({ create = true, del = false, st = { status: 'ready', rows: [{ recordId: 11 }, { recordId: 12 }] } } = {}) => {
    const view = { viewId: 'v1', revision: 1, portals: new Map(), tabs: new Map(), model: { view: 'form' } };
    view.portals.set('v1|1|1|50', st);
    return {
      dbId: 'db',
      file: {
        tables: [{ id: 2, name: 'C', fields: [
          { id: 3, name: 'val', kind: 'normal', type: 'number', global: false, repetitions: 1 },
          { id: 4, name: 'code', kind: 'normal', type: 'text', global: false, repetitions: 1 },
          { id: 6, name: 'cRight', kind: 'calculation', type: 'text', global: false, repetitions: 1 },
        ] }],
        occurrenceTables: new Map([[10, 1], [20, 2]]),
      },
      view,
      notice() {},
      rerender() {},
      select() {},
      loadMore() {},
      ...(create ? { createPortalRow: (portal, parentRecordId, values) => calls.push([portal.id, parentRecordId, values]) } : {}),
      ...(del ? { deletePortalRow: (portal, parentRecordId, rowId) => deletes.push([portal.id, parentRecordId, rowId]) } : {}),
    };
  };
  const drawn = [];
  const drawObject = (host, child, r) => { drawn.push([child.id, r?.recordId]); host.append(new El('span')); };
  const parent = { recordId: 1 };

  const box = drawPortal(portalObj(), parent, mkEnv(), 0, 0, drawObject);
  const newRows = box.byClass('fm-portal-row-new');
  const inputs = box.byClass('fm-portal-new-input');
  report.check('UI', 'one blank creation row after the loaded rows', newRows.length === 1 && newRows[0].getAttribute('data-row') === '3', { rows: newRows.length });
  report.check('UI', 'inputs only for writable fields of the portal occurrence', J(inputs.map((i) => i.getAttribute('data-field-id'))) === J(['3', '4']));
  report.check('UI', 'existing rows still drawn with their records', J(box.findAll((c) => c.getAttribute?.('role') === 'row' && c.dataset.recordId).map((c) => c.dataset.recordId)) === J(['11', '12']));
  const add = box.byClass('fm-portal-row-add')[0];
  report.check('UI', 'compact + Add button', add?.textContent === '+ Add');
  add.click();
  report.check('UI', 'Add with nothing entered does not create', calls.length === 0);
  inputs[0].value = '7';
  inputs[0].fire('input');
  add.click();
  report.check('UI', 'Add calls createPortalRow with the non-empty values', J(calls.splice(0)) === J([[50, 1, { 3: '7' }]]));
  report.check('UI', 'inputs are cleared after creating', inputs.every((i) => i.value === ''));
  inputs[1].value = 'xyz';
  const prevented = inputs[1].fire('keydown', { key: 'Enter' });
  report.check('UI', 'Enter on an input creates', prevented && J(calls.splice(0)) === J([[50, 1, { 4: 'xyz' }]]));

  const draftEnv = mkEnv();
  const b1 = drawPortal(portalObj(), parent, draftEnv, 0, 0, drawObject);
  const i1 = b1.byClass('fm-portal-new-input')[0];
  i1.value = '42';
  i1.fire('input');
  const b2 = drawPortal(portalObj(), parent, draftEnv, 0, 0, drawObject);
  report.check('UI', 'typed values survive a redraw', b2.byClass('fm-portal-new-input')[0].value === '42');

  const none = (box) => box.byClass('fm-portal-row-new').length === 0 && box.byClass('fm-portal-row-add').length === 0;
  report.check('UI', 'no creation row when allowCreate is false', none(drawPortal(portalObj({ allowCreate: false }), parent, mkEnv(), 0, 0, drawObject)));
  report.check('UI', 'no creation row when allowCreate is absent', none(drawPortal(portalObj({ allowCreate: undefined }), parent, mkEnv(), 0, 0, drawObject)));
  report.check('UI', 'no creation row without env.createPortalRow', none(drawPortal(portalObj(), parent, mkEnv({ create: false }), 0, 0, drawObject)));
  report.check('UI', 'no creation row while loading', none(drawPortal(portalObj(), parent, mkEnv({ st: { status: 'loading', rows: [] } }), 0, 0, drawObject)));
  report.check('UI', 'no creation row when unavailable', none(drawPortal(portalObj(), parent, mkEnv({ st: { status: 'unavailable', rows: [], reason: 'x' } }), 0, 0, drawObject)));
  report.check('UI', 'no creation row on a hidden portal', none(drawPortal(portalObj({}, { hidden: true }), parent, mkEnv(), 0, 0, drawObject)));
  const paged = drawPortal(portalObj(), parent, mkEnv({ st: { status: 'ready', rows: [{ recordId: 11 }], next: 'cur' } }), 0, 0, drawObject);
  report.check('UI', 'More rows kept and no creation row while more rows remain', none(paged) && paged.byClass('fm-portal-more')[0]?.textContent === 'More rows');
  const full = drawPortal(portalObj({ rows: 2 }), parent, mkEnv({ st: { status: 'ready', rows: [{ recordId: 11 }, { recordId: 12 }] } }), 0, 0, drawObject);
  report.check('UI', 'a full portal grows by one row for creation', full.byClass('fm-portal-row-new').length === 1 && full.byClass('fm-portal-row-new')[0].getAttribute('data-row') === '3');

  const delEnv = mkEnv({ del: true });
  delEnv.view.tabs.set(50, 12);
  const db = drawPortal(portalObj({ allowDelete: true }), parent, delEnv, 0, 0, drawObject);
  const active = db.byClass('fm-portal-row-active');
  const delBtn = db.byClass('fm-portal-row-delete')[0];
  delBtn?.click();
  report.check('UI', 'active row highlight and delete button unchanged', active.length === 1 && active[0].dataset.recordId === '12' && J(deletes) === J([[50, 1, 12]]));
} catch (e) {
  report.check('RUN', 'UI scenarios completed without an exception', false, { error: String(e?.stack ?? e) });
}

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const [sc, v] of Object.entries(summary.scenarios)) console.log(`${v.result.padEnd(6)} ${sc}  (${v.PASS} pass, ${v.FAIL} fail, ${v['NOT ASSESSED']} n/a)`);
for (const c of summary.checks.filter((c) => c.result === 'FAIL')) console.log('FAIL', c.scenario, c.check, JSON.stringify(c).slice(0, 600));
console.log(`report: ${join(outDir, 'report.json')}`);
process.exit(report.failed ? 1 : 0);
