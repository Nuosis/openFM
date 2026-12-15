#!/usr/bin/env node
// Wave U1B offline eval: session-editable global fields (src/read/session-globals.ts) and scoped relationship
// resolution (src/read/relationships.ts resolverFor(snapshot, scope, store)) on fixtures/inputs/Flicks.fmp12 and
// fixtures/inputs/Charts.fmp12.
//
// Scenarios:
//   OVERRIDE     a session global set in scopeA is read by resolverFor(snap, 'scopeA', store).values() at once
//   ISOLATION    scopeB, the unscoped resolver and the shared default store still read the file's saved default
//   CLEAR        clearScope('scopeA') restores the saved default
//   EMPTY        a global with no saved value holds a session value
//   REPETITION   a per-repetition override merges over saved repetitions; the saved array is not mutated
//   TYPED        parseGlobalInput accepts valid text/number/date/time/timestamp/null and rejects invalid input with
//                400 'invalid-global-value'
//   RELATED      MOVIE -> movie.TITLE~display (left key MOVIE::const_display_gt, a global) follows scopeA's session
//                value, equals an independent scan for each key, and leaves scopeB and the unscoped resolver unchanged
//   SHARED       a scoped view shares the base resolver's record arrays; non-global fields read identically (Charts)
//   LIMITS       value size, fields per scope and scope count are bounded
//   READ-ONLY    fixture bytes are unchanged
//
// Usage: node --no-warnings evals/u1-session-globals.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Snapshot } from '../src/native/snapshot.ts';
import { resolverFor } from '../src/read/relationships.ts';
import {
  MAX_FIELDS_PER_SCOPE, MAX_SCOPES, MAX_VALUE_BYTES,
  createSessionGlobalStore, overlayGlobalValues, parseGlobalInput, sessionGlobals,
} from '../src/read/session-globals.ts';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/u1-session-globals-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const CANCEL = { deadline: Number.MAX_SAFE_INTEGER, check() {} };
const budget = () => ({ visits: 1e9 });
const J = (v) => JSON.stringify(v);

function openLocal(rel, name) {
  const path = join(REPO, rel);
  const buf = readFileSync(path);
  const fd = openSync(path, 'r');
  const st = fstatSync(fd);
  const gen = { seq: 1, sha256: sha(buf), dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, openedAt: new Date().toISOString(), token: 'eval' };
  return { path, before: sha(buf), fd, snap: new Snapshot(name, fd, gen) };
}

function tableNamed(snap, name) {
  const t = snap.catalog().tables.find((x) => x.name === name);
  if (!t) throw new Error(`table ${name} missing`);
  return t;
}
function fieldNamed(table, name) {
  const f = table.fields.find((x) => x.name === name);
  if (!f) throw new Error(`field ${table.name}::${name} missing`);
  return f;
}

/** Throws -> { status, code } of the error, or null when it did not throw. */
function thrown(fn) {
  try {
    fn();
    return null;
  } catch (e) {
    return { status: e.status, code: e.code, message: e.message };
  }
}
const rejected = (fn) => {
  const e = thrown(fn);
  return e !== null && e.status === 400 && e.code === 'invalid-global-value';
};

const flicks = openLocal('fixtures/inputs/Flicks.fmp12', 'Flicks');
const charts = openLocal('fixtures/inputs/Charts.fmp12', 'Charts');

try {
  const snap = flicks.snap;
  const store = createSessionGlobalStore();
  const FOCUS = tableNamed(snap, 'FOCUS');
  const ctx = fieldNamed(FOCUS, 'g_genreFilter_context');
  const idMovie = fieldNamed(FOCUS, 'g_id_movie');
  const gNumber = fieldNamed(FOCUS, 'gNumber');
  const saved = (t, f) => snap.savedGlobals().get(t)?.get(f)?.values;
  const savedCtx = saved(FOCUS.id, ctx.id);
  const base = resolverFor(snap);
  const A = () => resolverFor(snap, 'scopeA', store);
  const B = () => resolverFor(snap, 'scopeB', store);

  // ---- OVERRIDE / ISOLATION / CLEAR
  report.check('OVERRIDE', 'fixture saved default is "ranked"', J(savedCtx) === J([{ t: 'text', v: 'ranked' }]), { saved: savedCtx });
  report.check('ISOLATION', 'resolverFor(snap) with no scope is the cached snapshot resolver', resolverFor(snap) === base && base.scope === undefined);
  store.set('scopeA', FOCUS.id, ctx.id, parseGlobalInput('popular', ctx.type, 'MDY'));
  report.check('OVERRIDE', 'scopeA reads its session value', J(A().values(FOCUS.id, ctx.id, undefined)) === J([{ t: 'text', v: 'popular' }]), { got: A().values(FOCUS.id, ctx.id, undefined) });
  report.check('ISOLATION', 'scopeB reads the saved default', J(B().values(FOCUS.id, ctx.id, undefined)) === J(savedCtx));
  report.check('ISOLATION', 'unscoped resolver reads the saved default', J(base.values(FOCUS.id, ctx.id, undefined)) === J(savedCtx));
  report.check('ISOLATION', 'the shared default store holds nothing for scopeA', sessionGlobals.get('scopeA', FOCUS.id, ctx.id) === undefined
    && J(resolverFor(snap, 'scopeA').values(FOCUS.id, ctx.id, undefined)) === J(savedCtx));
  report.check('ISOLATION', 'snapshot saved globals are not mutated', J(saved(FOCUS.id, ctx.id)) === J([{ t: 'text', v: 'ranked' }]));
  const copy = store.get('scopeA', FOCUS.id, ctx.id);
  copy.set(1, { t: 'text', v: 'tampered' });
  report.check('ISOLATION', 'get() returns a copy', J(A().values(FOCUS.id, ctx.id, undefined)) === J([{ t: 'text', v: 'popular' }]));
  store.set('scopeA', FOCUS.id, ctx.id, parseGlobalInput(null, ctx.type, 'MDY'));
  report.check('OVERRIDE', 'a cleared session value reads empty, not the saved default', J(A().values(FOCUS.id, ctx.id, undefined)) === J([]));
  store.clearScope('scopeA');
  report.check('CLEAR', 'clearScope restores the saved default', J(A().values(FOCUS.id, ctx.id, undefined)) === J(savedCtx) && store.getAll('scopeA') === undefined);

  // ---- EMPTY
  report.check('EMPTY', 'g_id_movie has no saved value', J(saved(FOCUS.id, idMovie.id)) === J([]));
  store.set('scopeA', FOCUS.id, idMovie.id, parseGlobalInput('MOVIE-X', idMovie.type, 'MDY'));
  report.check('EMPTY', 'scopeA holds a value for an unsaved global', J(A().values(FOCUS.id, idMovie.id, undefined)) === J([{ t: 'text', v: 'MOVIE-X' }]));
  report.check('EMPTY', 'scopeB still reads empty', J(B().values(FOCUS.id, idMovie.id, undefined)) === J([]));

  // ---- REPETITION
  const savedNum = saved(FOCUS.id, gNumber.id);
  const savedNumBefore = J(savedNum);
  store.set('scopeA', FOCUS.id, gNumber.id, parseGlobalInput('7', gNumber.type, 'MDY'), 3);
  const reps = A().values(FOCUS.id, gNumber.id, undefined);
  report.check('REPETITION', 'repetition 3 merges over saved repetition 1', J(reps) === J([savedNum[0] ?? { t: 'null' }, { t: 'null' }, { t: 'number', v: '7' }]), { got: reps, saved: savedNum });
  report.check('REPETITION', 'saved repetitions unchanged', J(saved(FOCUS.id, gNumber.id)) === savedNumBefore);
  const s0 = [{ t: 'text', v: 'a' }, { t: 'text', v: 'b' }];
  const merged = overlayGlobalValues(s0, new Map([[2, { t: 'text', v: 'B' }], [5, { t: 'text', v: 'E' }]]), 3);
  report.check('REPETITION', 'overlay ignores repetitions above the field maximum and returns a new array',
    J(merged) === J([{ t: 'text', v: 'a' }, { t: 'text', v: 'B' }]) && merged !== s0 && J(s0) === J([{ t: 'text', v: 'a' }, { t: 'text', v: 'b' }]));
  report.check('REPETITION', 'overlay without overrides equals saved', J(overlayGlobalValues(s0, undefined, 3)) === J(s0));
  report.check('REPETITION', 'repetition 0 rejected', rejected(() => store.set('scopeA', FOCUS.id, gNumber.id, { t: 'number', v: '1' }, 0)));
  store.clearScope('scopeA');

  // ---- TYPED
  const ok = [
    ['text', 'hello', 'MDY', { t: 'text', v: 'hello' }],
    ['text', 42, 'MDY', { t: 'text', v: '42' }],
    ['number', '0012.50', 'MDY', { t: 'number', v: '12.5' }],
    ['number', -3, 'MDY', { t: 'number', v: '-3' }],
    ['number', '1e3', 'MDY', { t: 'number', v: '1000' }],
    ['date', '12/31/2026', 'MDY', { t: 'date', v: '2026-12-31' }],
    ['date', '31/12/2026', 'DMY', { t: 'date', v: '2026-12-31' }],
    ['date', '2026-12-31', 'MDY', { t: 'date', v: '2026-12-31' }],
    ['time', '14:05', 'MDY', { t: 'time', v: '14:05:00' }],
    ['time', '2:05:09 PM', 'MDY', { t: 'time', v: '14:05:09' }],
    ['timestamp', '12/31/2026 14:05:09', 'MDY', { t: 'timestamp', v: '2026-12-31T14:05:09' }],
    ['timestamp', '2026-12-31T14:05:09', 'MDY', { t: 'timestamp', v: '2026-12-31T14:05:09' }],
    ['number', null, 'MDY', { t: 'null' }],
    ['date', '', 'MDY', { t: 'null' }],
  ];
  const typedBad = [];
  for (const [type, raw, order, want] of ok) {
    const e = thrown(() => parseGlobalInput(raw, type, order));
    const got = e ? e : parseGlobalInput(raw, type, order);
    if (J(got) !== J(want)) typedBad.push({ type, raw, order, want, got });
  }
  report.check('TYPED', 'valid input typed per field type', typedBad.length === 0, { bad: typedBad });
  const bad = [
    ['number', 'v4.2'], ['number', '12abc'], ['number', Number.NaN], ['date', '13/45/2026'], ['date', '2026-02-30'],
    ['date', 'tomorrow'], ['date', 5], ['time', '25:61'], ['time', 'noon'], ['timestamp', '12/31/2026 99:99'],
    ['timestamp', 'yesterday'], ['container', 'x'], ['text', true],
  ];
  const notRejected = bad.filter(([type, raw]) => !rejected(() => parseGlobalInput(raw, type, 'MDY')));
  report.check('TYPED', 'invalid input rejected with 400 invalid-global-value', notRejected.length === 0, { notRejected });
  report.check('TYPED', 'unparsed values are not stored', rejected(() => store.set('scopeA', 1, 1, { t: 'unparsed', raw: 'x', type: 'number' })));

  // ---- RELATED
  const MOVIE = tableNamed(snap, 'MOVIE');
  const keyField = fieldNamed(MOVIE, 'const_display_gt');
  const rel = snap.catalog().relationships.find((r) => r.predicates.some((p) => p.leftFieldId === keyField.id)
    && snap.catalog().occurrences.find((o) => o.id === r.leftOccurrenceId)?.tableId === MOVIE.id);
  if (!rel) {
    report.notAssessed('RELATED', 'relationship keyed on MOVIE::const_display_gt', 'not found in Flicks');
  } else {
    const fromOcc = rel.leftOccurrenceId, toOcc = rel.rightOccurrenceId;
    const toTable = snap.catalog().occurrences.find((o) => o.id === toOcc).tableId;
    const movies = base.records(MOVIE.id, CANCEL);
    const titles = base.records(toTable, CANCEL);
    // Independent scan: every '=' predicate must share a case-insensitive text line between the two sides.
    const lines = (vals) => (vals ?? []).flatMap((v) => (v.t === 'text' ? v.v.split(/\r\n|\r|\n/) : v.t === 'null' ? [] : [v.v])).filter((x) => x !== '').map((x) => x.toLowerCase());
    const expected = (movie, globalVals) => titles.filter((t) => rel.predicates.every((p) => {
      const left = p.leftFieldId === keyField.id ? lines(globalVals) : lines(movie.values.get(p.leftFieldId));
      const right = new Set(lines(t.values.get(p.rightFieldId)));
      return left.some((k) => right.has(k));
    })).map((t) => t.id);
    const relatedIds = (res, m) => res.related(fromOcc, m, toOcc, CANCEL, budget()).map((r) => r.id);
    const compare = (res, globalVals) => {
      const mism = [];
      let total = 0;
      for (const m of movies) {
        const got = relatedIds(res, m);
        const want = expected(m, globalVals);
        total += got.length;
        if (J(got) !== J(want)) mism.push({ movie: m.id, got, want });
      }
      return { mism, total };
    };
    const savedKey = saved(MOVIE.id, keyField.id);
    const b0 = compare(base, savedKey);
    report.check('RELATED', 'unscoped related rows equal the independent scan (saved key)', b0.mism.length === 0 && b0.total > 0, { total: b0.total, mism: b0.mism.slice(0, 5), savedKey });

    const runs = [['original', 'MDY'], ['DISPLAY', 'MDY'], ['no-such-type', 'MDY'], [null, 'MDY']];
    for (const [raw] of runs) {
      store.set('scopeA', MOVIE.id, keyField.id, parseGlobalInput(raw, keyField.type, 'MDY'));
      const gv = A().values(MOVIE.id, keyField.id, undefined);
      const a = compare(A(), gv);
      const b = compare(B(), savedKey);
      const u = compare(resolverFor(snap), savedKey);
      report.check('RELATED', `scopeA key ${J(raw)}: related rows follow the session value`, a.mism.length === 0, { total: a.total, mism: a.mism.slice(0, 5) });
      report.check('RELATED', `scopeA key ${J(raw)}: scopeB and unscoped unchanged`, b.mism.length === 0 && u.mism.length === 0 && b.total === b0.total && u.total === b0.total, { scopeB: b.total, unscoped: u.total, baseline: b0.total });
    }
    store.set('scopeA', MOVIE.id, keyField.id, parseGlobalInput('original', keyField.type, 'MDY'));
    const changed = compare(A(), [{ t: 'text', v: 'original' }]).total !== b0.total;
    report.check('RELATED', 'scopeA "original" changes the related set from the saved key', changed);
    store.clearScope('scopeA');
    const back = compare(A(), savedKey);
    report.check('RELATED', 'after clearScope scopeA follows the saved key again', back.mism.length === 0 && back.total === b0.total);
  }

  // ---- SHARED (Flicks + Charts)
  report.check('SHARED', 'scoped view shares record arrays with the base resolver (Flicks)', A().records(MOVIE.id, CANCEL) === base.records(MOVIE.id, CANCEL));
  {
    const cs = charts.snap;
    const cb = resolverFor(cs);
    const cA = resolverFor(cs, 'scopeA', store);
    const globals = [...cs.savedGlobals().values()].reduce((n, m) => n + m.size, 0);
    const mism = [];
    let checked = 0;
    const skipped = [];
    for (const t of cs.catalog().tables) {
      let rows;
      try {
        rows = cb.records(t.id, CANCEL);
      } catch (e) {
        skipped.push({ table: t.id, why: e.code ?? String(e) });
        continue;
      }
      if (cA.records(t.id, CANCEL) !== rows) mism.push({ table: t.id, why: 'records not shared' });
      for (const r of rows.slice(0, 20)) for (const f of t.fields) {
        if (f.global) continue;
        checked++;
        if (J(cA.values(t.id, f.id, r)) !== J(cb.values(t.id, f.id, r))) mism.push({ table: t.id, field: f.id, record: r.id });
      }
    }
    report.check('SHARED', 'Charts: scoped and unscoped read identical non-global values over shared records', mism.length === 0 && checked > 0, { checked, globals, skipped, mism: mism.slice(0, 5) });
  }

  // ---- LIMITS
  const lim = createSessionGlobalStore();
  report.check('LIMITS', `value over ${MAX_VALUE_BYTES} bytes rejected`, rejected(() => lim.set('s', 1, 1, { t: 'text', v: 'x'.repeat(MAX_VALUE_BYTES + 1) }))
    && rejected(() => parseGlobalInput('x'.repeat(MAX_VALUE_BYTES + 1), 'text', 'MDY')));
  for (let i = 0; i < MAX_FIELDS_PER_SCOPE; i++) lim.set('s', 1, i + 1, { t: 'text', v: 'v' });
  const over = thrown(() => lim.set('s', 1, MAX_FIELDS_PER_SCOPE + 1, { t: 'text', v: 'v' }));
  report.check('LIMITS', `field ${MAX_FIELDS_PER_SCOPE + 1} in one scope refused (429), existing field still settable`,
    over?.status === 429 && thrown(() => lim.set('s', 1, 1, { t: 'text', v: 'w' }, 2)) === null, { over });
  lim.clearScope('s');
  for (let i = 0; i <= MAX_SCOPES; i++) lim.set(`scope-${i}`, 1, 1, { t: 'text', v: String(i) });
  report.check('LIMITS', `at most ${MAX_SCOPES} scopes; the least recently used is dropped`,
    lim.size === MAX_SCOPES && lim.get('scope-0', 1, 1) === undefined && J(lim.get(`scope-${MAX_SCOPES}`, 1, 1)?.get(1)) === J({ t: 'text', v: String(MAX_SCOPES) }));
} catch (e) {
  report.check('RUN', 'eval completed without an exception', false, { error: String(e?.stack ?? e) });
} finally {
  closeSync(flicks.fd);
  closeSync(charts.fd);
}

// ---- READ-ONLY
for (const f of [flicks, charts]) report.check('READ-ONLY', `${f.path.split('/').pop()} sha256 unchanged`, sha(readFileSync(f.path)) === f.before, { sha256: f.before });

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const [s, v] of Object.entries(summary.scenarios)) console.log(`${v.result.padEnd(6)} ${s}  (${v.PASS} pass, ${v.FAIL} fail, ${v['NOT ASSESSED']} n/a)`);
for (const c of summary.checks.filter((c) => c.result === 'FAIL')) console.log('FAIL', c.scenario, c.check, JSON.stringify(c).slice(0, 600));
console.log(`report: ${join(outDir, 'report.json')}`);
process.exit(report.failed ? 1 : 0);
