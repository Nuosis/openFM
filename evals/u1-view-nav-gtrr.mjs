#!/usr/bin/env node
// Wave U1D offline eval: Quick Find find-tree builder, GTRR record-id restriction, direct record-index cursors
// (src/read/views.ts) and the toolbar navigation controls (src/client/quick-nav.ts) over a minimal DOM shim.
//
// Scenarios:
//   QF-BUILD   buildQuickFindGroup: empty/whitespace -> undefined; single token across text/number/date/time/timestamp
//              fields (type-appropriate ops, non-applicable fields skipped); multi-token AND of ORs; quoted phrase is
//              one token; >256 chars and >6 tokens rejected with `invalid`; a token no field can take matches nothing;
//              80-field layout capped within VIEW_LIMITS.maxCriteria and accepted by parseFind
//   GTRR       filterByRecordIds keeps order and drops ids outside the allowlist; restrictRecordIds/quickFind survive
//              stageNew + stageRevision (copied, not shared); clearViewFilters drops find/quickFind/restriction
//   CURSOR     pageOffsetForIndex clamping; cursorForRecordIndex / lastRecordCursor / cursorForOffset round-trip
//              through readCursor; bad offsets rejected; cursors bound to the revision
//   QUICKNAV   createQuickNav: View-As aria-pressed + viewsAllowed disabling + click; jump input clamp, Enter submit
//              without double jump on change; Last button; Show All visibility; Quick Find Enter, native clear and
//              clear button; disabled state; destroy
//
// Usage: node --no-warnings evals/u1-view-nav-gtrr.mjs
// Exit status: 0 when no check failed, 1 otherwise.
import {
  VIEW_LIMITS,
  ViewStore,
  buildQuickFindGroup,
  clearViewFilters,
  criteria,
  filterByRecordIds,
  pageOffsetForIndex,
  parseFind,
  quickFindTokens,
} from '../src/read/views.ts';

let failures = 0;
let current = '';
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${current}/${name}${!ok && detail !== '' ? `  -- ${detail}` : ''}`);
}
async function section(name, fn) {
  current = name;
  try { await fn(); } catch (e) { failures++; console.log(`FAIL ${name}/threw  -- ${e?.stack ?? e}`); }
}
const throwsInvalid = (fn) => { try { fn(); return false; } catch (e) { return e?.status === 400 && e?.code === 'invalid-request'; } };
const J = (x) => JSON.stringify(x);

// =============================================================================================
// QF-BUILD
// =============================================================================================
const T = { occurrenceId: 1, fieldId: 1, type: 'text' };
const N = { occurrenceId: 1, fieldId: 2, type: 'number' };
const D = { occurrenceId: 1, fieldId: 3, type: 'date' };
const TM = { occurrenceId: 1, fieldId: 4, type: 'time' };
const TS = { occurrenceId: 1, fieldId: 5, type: 'timestamp' };
const C = { occurrenceId: 1, fieldId: 6, type: 'container' };
const T2 = { occurrenceId: 7, fieldId: 9, type: 'text' };

await section('QF-BUILD', async () => {
  check('empty-undefined', buildQuickFindGroup('', [T]) === undefined);
  check('whitespace-undefined', buildQuickFindGroup('   \t ', [T]) === undefined);
  check('empty-no-fields-undefined', buildQuickFindGroup('', []) === undefined);

  const word = buildQuickFindGroup('acme', [T, N, D, C, T2]);
  check('text-token-shape', J(word) === J({ and: [{ or: [
    { occurrenceId: 1, fieldId: 1, op: 'contains', value: 'acme' },
    { occurrenceId: 7, fieldId: 9, op: 'contains', value: 'acme' },
  ] }] }), J(word));

  const num = buildQuickFindGroup('42', [T, N, D]);
  check('number-token-text-and-number', J(num) === J({ and: [{ or: [
    { occurrenceId: 1, fieldId: 1, op: 'contains', value: '42' },
    { occurrenceId: 1, fieldId: 2, op: '=', value: '42' },
  ] }] }), J(num));

  const date = buildQuickFindGroup('2024-02-29', [N, D, TS]);
  check('date-token-date-field-only', J(date) === J({ and: [{ or: [{ occurrenceId: 1, fieldId: 3, op: '=', value: '2024-02-29' }] }] }), J(date));
  const badDate = criteria(buildQuickFindGroup('2023-02-29', [T, D]));
  check('invalid-calendar-date-skips-date-field', badDate.length === 1 && badDate[0].fieldId === 1, J(badDate));
  const time = criteria(buildQuickFindGroup('13:45', [TM, D]));
  check('time-token', time.length === 1 && time[0].fieldId === 4 && time[0].op === '=', J(time));
  const ts = criteria(buildQuickFindGroup('2024-01-02T03:04:05', [TS, TM, D]));
  check('timestamp-token', ts.length === 1 && ts[0].fieldId === 5, J(ts));

  const multi = buildQuickFindGroup('acme 42', [T, N]);
  check('multi-token-and-of-ors', 'and' in multi && multi.and.length === 2 && multi.and.every((g) => 'or' in g)
    && J(multi.and[0]) === J({ or: [{ occurrenceId: 1, fieldId: 1, op: 'contains', value: 'acme' }] })
    && multi.and[1].or.length === 2, J(multi));

  const phrase = buildQuickFindGroup('"acme corp" west', [T]);
  check('quoted-phrase-one-token', phrase.and.length === 2 && phrase.and[0].or[0].value === 'acme corp' && phrase.and[1].or[0].value === 'west', J(phrase));
  check('tokens-helper', J(quickFindTokens('  "a b"  c "d')) === J(['a b', 'c', 'd']), J(quickFindTokens('  "a b"  c "d')));

  check('over-256-rejected', throwsInvalid(() => buildQuickFindGroup('x'.repeat(257), [T])));
  check('exactly-256-ok', buildQuickFindGroup('x'.repeat(256), [T]) !== undefined);
  check('over-6-tokens-rejected', throwsInvalid(() => buildQuickFindGroup('a b c d e f g', [T])));
  check('6-tokens-ok', buildQuickFindGroup('a b c d e f', [T]).and.length === 6);
  check('no-searchable-fields-rejected', throwsInvalid(() => buildQuickFindGroup('acme', [])));

  const none = buildQuickFindGroup('acme', [N, D]);
  const nc = criteria(none);
  check('unmatchable-token-contradiction', nc.length === 2 && nc.map((c) => c.op).sort().join(',') === 'empty,not-empty' && !!parseFind(none), J(none));

  // Wide layout (80 text fields), like a 100-field Customers layout.
  const wide = Array.from({ length: 80 }, (_, i) => ({ occurrenceId: 3, fieldId: i + 1, type: 'text' }));
  for (const q of ['smith', 'john smith', 'a b c', 'a b c d e f']) {
    let g, err;
    try { g = buildQuickFindGroup(q, wide); parseFind(g); } catch (e) { err = e; }
    const n = g ? criteria(g).length : -1;
    const tokens = quickFindTokens(q).length;
    const cap = Math.max(1, Math.floor(VIEW_LIMITS.maxCriteria / tokens));
    check(`wide-80-capped:${tokens}-tokens`, !err && n <= VIEW_LIMITS.maxCriteria && g.and.every((x) => x.or.length === cap)
      && g.and[0].or.map((c) => c.fieldId).join(',') === Array.from({ length: cap }, (_, i) => i + 1).join(','), err ? String(err) : `n=${n}`);
  }
  const mixedWide = [...Array.from({ length: 40 }, (_, i) => ({ occurrenceId: 3, fieldId: i + 1, type: 'number' })), ...wide];
  const mw = buildQuickFindGroup('acme', mixedWide);
  check('wide-cap-counts-applicable-fields', mw.and[0].or.length === VIEW_LIMITS.maxCriteria && mw.and[0].or[0].fieldId === 1 && mw.and[0].or[0].op === 'contains', J(mw.and[0].or.slice(0, 2)));
});

// =============================================================================================
// GTRR + CURSOR
// =============================================================================================
const store = new ViewStore();
const baseView = (over = {}) => store.stageNew({
  scope: 's1', database: 'db', accountId: 1, generation: 7, layoutId: 3, sort: [], pageSize: 10,
  foundIds: Array.from({ length: 100 }, (_, i) => i + 1), currentRecordId: 1, totalCount: 100, ...over,
});

await section('GTRR', async () => {
  check('filter-keeps-order', J(filterByRecordIds([9, 3, 7, 1, 5], new Set([1, 7, 9, 42]))) === J([9, 7, 1]));
  check('filter-empty-allow', filterByRecordIds([1, 2, 3], new Set()).length === 0);

  const restrict = [4, 8, 15, 16, 23, 42];
  const v = baseView({ restrictRecordIds: restrict, quickFind: 'acme', foundIds: filterByRecordIds(Array.from({ length: 100 }, (_, i) => i + 1), new Set(restrict)), totalCount: 100, currentRecordId: 4 });
  check('stage-new-keeps-restriction', J(v.restrictRecordIds) === J(restrict) && v.quickFind === 'acme' && J(v.foundIds) === J(restrict));
  check('commit-new', store.commitNew(v));
  const got = store.get(v.id, 's1', 7);
  check('get-returns-restricted', J(got.foundIds) === J(restrict) && J(got.restrictRecordIds) === J(restrict));

  const rev = store.stageRevision(got);
  check('revision-copies-restriction', J(rev.restrictRecordIds) === J(restrict) && rev.restrictRecordIds !== got.restrictRecordIds && rev.quickFind === 'acme');
  rev.find = { and: [{ occurrenceId: 1, fieldId: 1, op: 'contains', value: 'x' }] };
  clearViewFilters(rev);
  check('show-all-clears', !('find' in rev) && !('quickFind' in rev) && !('restrictRecordIds' in rev));
  check('show-all-base-untouched', J(got.restrictRecordIds) === J(restrict) && got.quickFind === 'acme');
  check('revision-commit', store.commitRevision(rev) && !('restrictRecordIds' in store.get(v.id, 's1', 7)));
});

await section('CURSOR', async () => {
  check('offset-first', pageOffsetForIndex(100, 10, 1) === 0);
  check('offset-42', pageOffsetForIndex(100, 10, 42) === 40);
  check('offset-last', pageOffsetForIndex(100, 10, 100) === 90);
  check('offset-clamp-high', pageOffsetForIndex(95, 10, 1000) === 90);
  check('offset-clamp-low', pageOffsetForIndex(100, 10, 0) === 0 && pageOffsetForIndex(100, 10, -5) === 0);
  check('offset-empty', pageOffsetForIndex(0, 10, 5) === 0);
  check('offset-nan', pageOffsetForIndex(100, 10, NaN) === 0);

  const v = baseView();
  store.commitNew(v);
  check('record-42-cursor', store.readCursor(v, 'records', store.cursorForRecordIndex(v, 42)) === 40);
  check('last-cursor', store.readCursor(v, 'records', store.lastRecordCursor(v)) === 90);
  check('direct-offset-cursor', store.readCursor(v, 'records', store.cursorForOffset(v, 41)) === 41);
  check('offset-clamped-to-found', store.readCursor(v, 'records', store.cursorForOffset(v, 5000)) === 99);
  check('negative-offset-rejected', throwsInvalid(() => store.cursorForOffset(v, -1)));
  check('fractional-offset-rejected', throwsInvalid(() => store.cursorForOffset(v, 1.5)));

  const odd = baseView({ foundIds: Array.from({ length: 95 }, (_, i) => i + 1), totalCount: 95 });
  store.commitNew(odd);
  check('last-partial-page', store.readCursor(odd, 'records', store.lastRecordCursor(odd)) === 90);
  const empty = baseView({ foundIds: [], currentRecordId: null, totalCount: 0 });
  store.commitNew(empty);
  check('empty-last-cursor', store.readCursor(empty, 'records', store.lastRecordCursor(empty)) === 0);

  const c = store.lastRecordCursor(v);
  const next = store.stageRevision(v);
  store.commitRevision(next);
  let status;
  try { store.readCursor(next, 'records', c); } catch (e) { status = e?.status; }
  check('cursor-bound-to-revision', status === 410, String(status));
  let other;
  try { store.readCursor(odd, 'records', store.lastRecordCursor(v)); } catch (e) { other = e?.status; }
  check('cursor-bound-to-view', other === 400, String(other));
});

// =============================================================================================
// QUICKNAV over a minimal DOM shim
// =============================================================================================
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.attrs = new Map();
    this.children = [];
    this.listeners = new Map();
    this.className = '';
    this._text = '';
    this.value = '';
    this.disabled = false;
    this.hidden = false;
    this.parent = null;
    this.selected = false;
  }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  append(...c) { for (const x of c) { const n = typeof x === 'string' ? Object.assign(new El('#text'), { textContent: x }) : x; n.parent = this; this.children.push(n); } }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; } this.removed = true; }
  addEventListener(t, fn) { (this.listeners.get(t) ?? this.listeners.set(t, []).get(t)).push(fn); }
  fire(t, ev = {}) { let prevented = false; for (const fn of this.listeners.get(t) ?? []) fn({ preventDefault() { prevented = true; }, target: this, ...ev }); return prevented; }
  click() { if (!this.disabled) this.fire('click'); }
  focus() { globalThis.document.activeElement = this; }
  blur() { if (globalThis.document.activeElement === this) globalThis.document.activeElement = null; }
  select() { this.selected = true; }
  find(pred) {
    for (const c of this.children) {
      if (pred(c)) return c;
      const r = c.find?.(pred);
      if (r) return r;
    }
    return undefined;
  }
  byClass(cls) { return this.find((c) => (c.className ?? '').split(' ').includes(cls)); }
}
globalThis.document = { createElement: (t) => new El(t), activeElement: null };
const { createQuickNav } = await import('../src/client/quick-nav.ts');

await section('QUICKNAV', async () => {
  const calls = [];
  const host = {
    onViewAs: (m) => calls.push(['viewAs', m]),
    onJumpRecord: (i) => calls.push(['jump', i]),
    onLastRecord: () => calls.push(['last']),
    onQuickFind: (q) => calls.push(['quickFind', q]),
    onShowAll: () => calls.push(['showAll']),
  };
  const nav = createQuickNav(host);
  const el = nav.el;
  const group = el.find((c) => c.getAttribute?.('role') === 'group');
  const btn = (m) => el.find((c) => c.getAttribute?.('data-mode') === m);
  const jump = el.find((c) => c.getAttribute?.('aria-label') === 'Jump to record');
  const last = el.find((c) => c.getAttribute?.('aria-label') === 'Last record');
  const showAll = el.byClass('fm-qn-showall');
  const search = el.find((c) => c.getAttribute?.('aria-label') === 'Quick Find');
  const clearBtn = el.find((c) => c.getAttribute?.('aria-label') === 'Clear Quick Find');
  const take = () => calls.splice(0);

  check('structure', group?.getAttribute('aria-label') === 'View as' && btn('form') && btn('list') && btn('table') && jump && last && showAll && search && clearBtn);
  check('search-attrs', search.getAttribute('type') === 'search' && search.className === 'fm-quickfind' && search.getAttribute('placeholder') === 'Quick Find…');
  check('last-glyph', last.textContent === '⇥');

  nav.update({ viewAs: 'list', viewsAllowed: { form: true, list: true, table: false }, currentIndex: 4, foundCount: 100, totalCount: 200, hasFilter: false });
  check('aria-pressed', btn('list').getAttribute('aria-pressed') === 'true' && btn('form').getAttribute('aria-pressed') === 'false' && btn('table').getAttribute('aria-pressed') === 'false');
  check('views-allowed-disables', btn('table').disabled && !btn('form').disabled && !btn('list').disabled);
  btn('table').fire('click');
  check('disallowed-click-ignored', take().length === 0);
  btn('list').click();
  check('current-mode-click-ignored', take().length === 0);
  btn('form').click();
  check('view-as-click', J(take()) === J([['viewAs', 'form']]));
  nav.update({ viewAs: 'list', viewsAllowed: { table: false }, currentIndex: 4, foundCount: 100, hasFilter: false });
  check('views-allowed-undefined-means-allowed', !btn('form').disabled && btn('table').disabled);

  check('jump-shows-one-based', jump.value === '5');
  jump.value = '42';
  const prevented = jump.fire('keydown', { key: 'Enter' });
  jump.fire('change');
  check('jump-enter-once', J(take()) === J([['jump', 42]]) && prevented, J(calls));
  nav.update({ viewAs: 'list', currentIndex: 41, foundCount: 100, hasFilter: false });
  jump.value = '1000';
  jump.fire('change');
  check('jump-clamp-high', J(take()) === J([['jump', 100]]) && jump.value === '100');
  nav.update({ viewAs: 'list', currentIndex: 41, foundCount: 100, hasFilter: false });
  jump.value = '0';
  jump.fire('keydown', { key: 'Enter' });
  check('jump-clamp-low', J(take()) === J([['jump', 1]]));
  nav.update({ viewAs: 'list', currentIndex: 41, foundCount: 100, hasFilter: false });
  jump.value = 'abc';
  jump.fire('keydown', { key: 'Enter' });
  check('jump-garbage-reverts', take().length === 0 && jump.value === '42');
  jump.value = '42';
  jump.fire('change');
  check('jump-same-no-call', take().length === 0);
  jump.value = '7';
  jump.fire('keydown', { key: 'Escape' });
  check('jump-escape-reverts', jump.value === '42' && take().length === 0);

  check('count-text', el.byClass('fm-qn-count').textContent === '/ 100');
  nav.update({ viewAs: 'list', currentIndex: 41, foundCount: 10, totalCount: 100, hasFilter: true });
  check('count-found-and-total', el.byClass('fm-qn-count').textContent === '/ 10 (100)', el.byClass('fm-qn-count').textContent);

  nav.update({ viewAs: 'list', currentIndex: 41, foundCount: 100, hasFilter: false });
  check('last-enabled', !last.disabled);
  last.click();
  check('last-click', J(take()) === J([['last']]));
  nav.update({ viewAs: 'list', currentIndex: 99, foundCount: 100, hasFilter: false });
  check('last-disabled-on-last', last.disabled);
  nav.update({ viewAs: 'list', currentIndex: -1, foundCount: 0, hasFilter: true });
  check('empty-disables-jump-and-last', last.disabled && jump.disabled && jump.value === '');

  nav.update({ viewAs: 'list', currentIndex: 0, foundCount: 100, hasFilter: false });
  check('show-all-hidden-without-filter', showAll.hidden && showAll.disabled);
  showAll.fire('click');
  check('show-all-hidden-click-ignored', take().length === 0);
  nav.update({ viewAs: 'list', currentIndex: 0, foundCount: 10, hasFilter: true });
  check('show-all-visible-with-filter', !showAll.hidden && !showAll.disabled);
  showAll.click();
  check('show-all-click', J(take()) === J([['showAll']]));

  check('clear-hidden-when-empty', clearBtn.hidden);
  search.value = '  acme corp ';
  search.fire('input');
  check('clear-visible-when-typed', !clearBtn.hidden);
  const qp = search.fire('keydown', { key: 'Enter' });
  check('quick-find-enter', J(take()) === J([['quickFind', 'acme corp']]) && qp);
  nav.update({ viewAs: 'list', currentIndex: 0, foundCount: 3, quickFind: 'acme corp', hasFilter: true });
  check('quick-find-reflected', search.value === 'acme corp' && !clearBtn.hidden);
  search.value = '';
  search.fire('search');
  check('native-clear-submits-empty', J(take()) === J([['quickFind', '']]));
  nav.update({ viewAs: 'list', currentIndex: 0, foundCount: 100, quickFind: '', hasFilter: false });
  search.value = '';
  search.fire('search');
  check('native-clear-noop-when-nothing-applied', take().length === 0);
  nav.update({ viewAs: 'list', currentIndex: 0, foundCount: 3, quickFind: 'x', hasFilter: true });
  clearBtn.click();
  check('clear-button', J(take()) === J([['quickFind', '']]) && search.value === '' && clearBtn.hidden && document.activeElement === search);

  document.activeElement = search;
  search.value = 'typing';
  nav.update({ viewAs: 'list', currentIndex: 0, foundCount: 3, quickFind: 'old', hasFilter: true });
  check('focused-search-not-overwritten', search.value === 'typing');
  document.activeElement = null;

  nav.update({ viewAs: 'form', currentIndex: 2, foundCount: 10, hasFilter: true, disabled: true });
  check('disabled-all', btn('list').disabled && jump.disabled && last.disabled && showAll.disabled && search.disabled);
  search.value = 'z';
  search.fire('keydown', { key: 'Enter' });
  showAll.fire('click');
  btn('list').fire('click');
  check('disabled-no-calls', take().length === 0);

  nav.update({ viewAs: 'form', currentIndex: 0, foundCount: 10, hasFilter: false });
  document.activeElement = null;
  nav.focusQuickFind();
  check('focus-quick-find', document.activeElement === search && search.selected);

  const parent = new El('div');
  parent.append(el);
  nav.destroy();
  search.value = 'after';
  search.fire('keydown', { key: 'Enter' });
  last.fire('click');
  check('destroy-removes-and-silences', el.removed && parent.children.length === 0 && take().length === 0);
});

console.log(failures === 0 ? '\nALL PASS u1-view-nav-gtrr' : `\n${failures} FAILURE(S) u1-view-nav-gtrr`);
process.exit(failures === 0 ? 0 : 1);
