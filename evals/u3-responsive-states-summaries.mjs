#!/usr/bin/env node
// Wave U3A offline eval: interactive-state style parts, typed box shadows, running / group summaries, and the
// browser-side shadow, interactive-state and anchor appliers.
//
// Scenarios:
//   STATES    src/native/styles.ts convertRule/resolve: state 2/3/4 rules of self/icon become self_hover/self_pressed/
//             self_focus and icon_hover/icon_pressed/icon_focus; state 7 still self_active/icon_active; text-part and
//             placeholder states stay ignored; normal self untouched; fidelity stays complete
//   SHADOW    boxShadow(): reader form, inset, drop, multi-shadow, `none` -> null, out-of-range / malformed / url()
//             refused as an `effect` gap; zero raw CSS strings in typed styles; merge clears with null
//   SUMMARY   src/calc/summary.ts summarizeRunning (running total/count/average over 4 records; restart per sorted group)
//             and summarizeGroup (sub-summary totals, fraction of grand total); summarize unchanged
//   CLIENT    src/client/theme.ts applyBox box-shadow, applyInteractiveStates vars/classes, applyAnchors right-only,
//             left+right stretch, bottom-only, top+bottom stretch
//   FIXTURES  Flicks.fmp12 / Charts.fmp12: hover/pressed/focus parts appear; no raw CSS; every typed shadow valid for
//             the client; no unsupported hover/pressed/focus self/icon rules
//
// Usage: node --no-warnings evals/u3-responsive-states-summaries.mjs [--out <dir>]
// Exit status: 0 when no check failed, 1 otherwise.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree } from '../vendor/fmp12-reader/src/index.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { boxShadow, convertRule, merge, resolve as resolveStyle } from '../src/native/styles.ts';
import { summarize, summarizeGroup, summarizeRunning } from '../src/calc/summary.ts';
import { applyAnchors, applyBox, applyInteractiveStates, applyResolved, shadowCss } from '../src/client/theme.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : undefined;

const checks = [];
const check = (scenario, name, ok, detail) => {
  checks.push({ scenario, check: name, result: ok ? 'PASS' : 'FAIL', ...(detail !== undefined ? { detail } : {}) });
};
const guard = (scenario, name, fn) => {
  try { fn(); } catch (e) { check(scenario, name, false, { error: String(e?.stack ?? e) }); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const rule = (part, state, css) => ({ part, state, css });
const layer = (kind, rules) => ({ layer: { kind }, rules });
const RAW_CSS = /(gradient\(|url\(|javascript:|expression\(|var\(|calc\(|\dpx\b|rgba?\()/i;
const rawStrings = (v, out = []) => {
  if (typeof v === 'string') { if (RAW_CSS.test(v)) out.push(v); }
  else if (Array.isArray(v)) for (const x of v) rawStrings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) rawStrings(x, out);
  return out;
};
const BLUE = { r: 55, g: 111, b: 224, alpha: 1 };
const RED = { r: 200, g: 0, b: 0, alpha: 1 };
const SHADE = { r: 0, g: 0, b: 0, alpha: 0.24 };

// ---------------------------------------------------------------- STATES
guard('STATES', 'synthetic interactive parts', () => {
  const r = resolveStyle(1, 80, [layer('theme-element-default', [
    rule(1, 1, { 'background-color': 'rgb(255 255 255)', color: 'rgb(0 0 0)' }),
    rule(1, 2, { 'background-color': 'rgb(55 111 224)', color: 'rgb(255 255 255)' }),
    rule(1, 3, { 'background-color': 'rgb(200 0 0)', 'box-shadow': 'inset 0px 0px 9px 0px rgb(0 0 0 / 0.24)' }),
    rule(1, 4, { 'border-top-color': 'rgb(55 111 224)', 'box-shadow': 'inset 0px 0px 2px 1px rgb(55 111 224)' }),
    rule(1, 7, { 'background-color': 'rgb(62 88 121)' }),
    rule(4, 1, { '--fm-icon-color': 'rgb(0 0 0)' }),
    rule(4, 2, { '--fm-icon-color': 'rgb(55 111 224)' }),
    rule(4, 3, { '--fm-icon-color': 'rgb(200 0 0)' }),
    rule(4, 4, { '--fm-icon-color': 'rgb(1 2 3)' }),
    rule(4, 7, { '--fm-icon-color': 'rgb(128 128 0)' }),
    rule(3, 2, { color: 'rgb(9 9 9)' }),
    rule(1, 18, { color: 'rgb(8 8 8)' }),
  ])]);
  const p = r.parts;
  check('STATES', 'self_hover from state 2', same(p.self_hover?.backgroundColor, BLUE) && p.self_hover?.color?.r === 255, p.self_hover);
  check('STATES', 'self_pressed from state 3 with typed inset shadow', same(p.self_pressed?.backgroundColor, RED)
    && same(p.self_pressed?.boxShadow, [{ inset: true, offsetX: 0, offsetY: 0, blur: 9, spread: 0, color: SHADE }]), p.self_pressed);
  check('STATES', 'self_focus from state 4', same(p.self_focus?.border?.top?.color, BLUE) && p.self_focus?.boxShadow?.[0]?.spread === 1, p.self_focus);
  check('STATES', 'icon_hover / icon_pressed / icon_focus', same(p.icon_hover?.iconColor, BLUE) && same(p.icon_pressed?.iconColor, RED) && p.icon_focus?.iconColor?.b === 3, { icon_hover: p.icon_hover, icon_pressed: p.icon_pressed, icon_focus: p.icon_focus });
  check('STATES', 'state 7 still self_active / icon_active', p.self_active?.backgroundColor?.r === 62 && p.icon_active?.iconColor?.r === 128, { self_active: p.self_active, icon_active: p.icon_active });
  check('STATES', 'normal self / icon untouched', p.self?.backgroundColor?.r === 255 && p.self?.color?.r === 0 && p.self?.boxShadow === undefined && p.icon?.iconColor?.r === 0, { self: p.self, icon: p.icon });
  const ig = (r.ignored ?? []).map((x) => x.property);
  check('STATES', 'text:hover and self:placeholder stay ignored, no text_hover part', ig.includes('text:hover') && ig.includes('self:placeholder') && !('text_hover' in p) && p.text === undefined, r.ignored);
  check('STATES', 'fidelity complete, nothing unsupported', r.fidelity === 'complete' && r.unsupported.length === 0, r.unsupported);
});

guard('STATES', 'unconverted state properties are ignored, not unsupported', () => {
  const u = [], ig = [];
  const { part, style } = convertRule(rule(1, 2, { 'box-shadow': 'url(x)', 'background-color': 'rgb(1 2 3)' }), u, ig);
  check('STATES', 'bad hover shadow -> ignored; valid hover fill kept', part === 'self_hover' && u.length === 0 && style.boxShadow === undefined && style.backgroundColor?.r === 1
    && ig.every((x) => x.reason === 'non-normal-state'), { part, style, u, ig });
});

// ---------------------------------------------------------------- SHADOW
guard('SHADOW', 'parse forms', () => {
  check('SHADOW', 'reader inset form', same(boxShadow('inset 0px 1px 4px 1px rgb(0 0 0 / 0.1)'), [{ inset: true, offsetX: 0, offsetY: 1, blur: 4, spread: 1, color: { r: 0, g: 0, b: 0, alpha: 0.1 } }]));
  check('SHADOW', 'drop shadow (no inset key)', same(boxShadow('2px 3px 5px 0px rgb(10 20 30)'), [{ offsetX: 2, offsetY: 3, blur: 5, spread: 0, color: { r: 10, g: 20, b: 30, alpha: 1 } }]));
  check('SHADOW', 'two lengths, negative offset, comma rgba', same(boxShadow('-2px 0 rgba(1, 2, 3, 0.5)'), [{ offsetX: -2, offsetY: 0, blur: 0, color: { r: 1, g: 2, b: 3, alpha: 0.5 } }]));
  const multi = boxShadow('inset 0px 0px 2px 1px rgb(55 111 224), 0px 4px 8px 0px rgb(0 0 0 / 0.24), 1px 1px 0px 0px rgb(0 0 0)');
  check('SHADOW', 'multi-shadow (3)', multi?.length === 3 && multi[0].inset === true && multi[1].inset === undefined && multi[1].blur === 8 && same(multi[1].color, SHADE), multi);
  check('SHADOW', 'none -> null', boxShadow('none') === null);
  const bad = [
    '0px 65px 0px 0px rgb(0 0 0)', '0px 0px 129px 0px rgb(0 0 0)', '0px 0px 0px 65px rgb(0 0 0)', '0px 0px -1px 0px rgb(0 0 0)',
    '0px 0px 1px 0px rgb(0 0 0), 0px 0px 1px 0px rgb(0 0 0), 0px 0px 1px 0px rgb(0 0 0), 0px 0px 1px 0px rgb(0 0 0), 0px 0px 1px 0px rgb(0 0 0)',
    '1em 0px 0px 0px rgb(0 0 0)', '0px 0px 0px 0px red', '0px 0px url(x)', '0px rgb(0 0 0)', '0px 0px 0px 0px 0px rgb(0 0 0)',
    '0px 0px 0px 0px rgb(300 0 0)', 'inset inset 0px 0px rgb(0 0 0)', '0px 0px 0px 0px rgb(0 0 0) extra', 'var(--x)', '',
  ];
  const rows = bad.map((v) => ({ v, got: boxShadow(v) }));
  check('SHADOW', 'out-of-range / malformed refused', rows.every((x) => x.got === undefined), rows.filter((x) => x.got !== undefined));
  const u = [];
  const { style } = convertRule(rule(1, 1, { 'box-shadow': '0px 99px 0px 0px rgb(0 0 0)', filter: 'blur(2px)' }), u);
  check('SHADOW', 'normal-state bad shadow and filter -> effect gaps', style.boxShadow === undefined && u.length === 2 && u.every((x) => x.reason === 'effect'), u);
  const u2 = [];
  const ok = convertRule(rule(2, 1, { 'box-shadow': 'inset 0px 0px 6px 0px rgb(55 111 224)' }), u2);
  check('SHADOW', 'valid normal shadow on inner_border: typed, no effect gap', ok.part === 'inner_border' && u2.length === 0 && ok.style.boxShadow?.[0]?.blur === 6, { ok, u2 });
  check('SHADOW', 'zero raw CSS strings in typed shadows', rawStrings([multi, ok.style]).length === 0, rawStrings([multi, ok.style]));
  const into = { boxShadow: multi };
  merge(into, { boxShadow: null });
  const into2 = {};
  merge(into2, { boxShadow: multi });
  check('SHADOW', 'merge: null clears inherited shadow; copy not shared', into.boxShadow === null && same(into2.boxShadow, multi) && into2.boxShadow !== multi);
});

// ---------------------------------------------------------------- SUMMARY
// Duck-typed resolver: table 1, field 10 Amount (number), field 11 Region (text), field 12 Note (text).
const FIELDS = { 10: { id: 10, kind: 'normal', type: 'number', global: false, repetitions: 1 }, 11: { id: 11, kind: 'normal', type: 'text', global: false, repetitions: 1 }, 12: { id: 12, kind: 'normal', type: 'text', global: false, repetitions: 1 } };
const resolver = { field: (_t, f) => FIELDS[f], values: (_t, f, rec) => rec?.values.get(f) ?? [] };
const rec = (id, amount, region) => ({ id, values: new Map([[10, amount === null ? [] : [{ t: 'number', v: amount }]], [11, [{ t: 'text', v: region }]]]) });
const FOUND = [rec(1, '10', 'East'), rec(2, '20', 'East'), rec(3, '5', 'West'), rec(4, '15', 'West')];
const val = (fn) => { try { return fn(); } catch (e) { return { refused: e?.reason ?? e?.code ?? String(e?.message ?? e) }; } };

guard('SUMMARY', 'running', () => {
  const total = { type: 'total', fieldId: 10, running: true };
  const count = { type: 'count', fieldId: 10, running: true };
  const avg = { type: 'average', fieldId: 10, running: true };
  const t = FOUND.map((_, i) => val(() => summarizeRunning(resolver, 1, total, FOUND, i)).v);
  const c = FOUND.map((_, i) => val(() => summarizeRunning(resolver, 1, count, FOUND, i)).v);
  const a = FOUND.map((_, i) => val(() => summarizeRunning(resolver, 1, avg, FOUND, i)).v);
  check('SUMMARY', 'running total 10,30,35,50', same(t, ['10', '30', '35', '50']), t);
  check('SUMMARY', 'running count 1,2,3,4', same(c, ['1', '2', '3', '4']), c);
  check('SUMMARY', 'running average 10,15,11.666.. refused,12.5', a[0] === '10' && a[1] === '15' && a[2] === undefined && a[3] === '12.5', { a, third: val(() => summarizeRunning(resolver, 1, avg, FOUND, 2)) });
  const rt = { type: 'total', fieldId: 10, running: true, restartFieldId: 11 };
  const r = FOUND.map((_, i) => val(() => summarizeRunning(resolver, 1, rt, FOUND, i)).v);
  check('SUMMARY', 'restart per Region group 10,30,5,20', same(r, ['10', '30', '5', '20']), r);
  const rc = FOUND.map((_, i) => val(() => summarizeRunning(resolver, 1, { type: 'count', fieldId: 10, running: true, restartFieldId: 11 }, FOUND, i)).v);
  check('SUMMARY', 'restart count 1,2,1,2', same(rc, ['1', '2', '1', '2']), rc);
  const oob = val(() => summarizeRunning(resolver, 1, total, FOUND, 4));
  check('SUMMARY', 'index out of range refused', oob.refused !== undefined, oob);
  const plain = val(() => summarize(resolver, 1, { type: 'total', fieldId: 10, running: false }, FOUND));
  const refusedRunning = val(() => summarize(resolver, 1, total, FOUND));
  check('SUMMARY', 'summarize unchanged: total 50, running still refused', plain.v === '50' && refusedRunning.refused !== undefined, { plain, refusedRunning });
});

guard('SUMMARY', 'groups', () => {
  const east = FOUND.slice(0, 2), west = FOUND.slice(2);
  const total = { type: 'total', fieldId: 10 };
  const g = [east, west, FOUND].map((x) => val(() => summarizeGroup(resolver, 1, total, x)).v);
  check('SUMMARY', 'sub-summary totals 30 / 20, grand 50', same(g, ['30', '20', '50']), g);
  const mm = [val(() => summarizeGroup(resolver, 1, { type: 'minimum', fieldId: 10 }, west)).v, val(() => summarizeGroup(resolver, 1, { type: 'maximum', fieldId: 10 }, east)).v, val(() => summarizeGroup(resolver, 1, { type: 'average', fieldId: 10 }, west)).v];
  check('SUMMARY', 'group min/max/average', same(mm, ['5', '20', '10']), mm);
  const frac = { type: 'fractionOfTotal', fieldId: 10 };
  const f = [val(() => summarizeGroup(resolver, 1, frac, east, FOUND)).v, val(() => summarizeGroup(resolver, 1, frac, west, FOUND)).v, val(() => summarizeGroup(resolver, 1, frac, FOUND)).v];
  check('SUMMARY', 'fraction of grand total 0.6 / 0.4 / 1', same(f, ['0.6', '0.4', '1']), f);
  const third = val(() => summarizeGroup(resolver, 1, frac, [FOUND[0]], FOUND.slice(0, 2)));
  check('SUMMARY', 'nonterminating fraction (10/30) refused', third.refused !== undefined, third);
  const zero = val(() => summarizeGroup(resolver, 1, frac, [rec(20, '0', 'Z')], [rec(20, '0', 'Z')]));
  check('SUMMARY', 'fraction of zero total refused', zero.refused !== undefined, zero);
  const run = val(() => summarizeGroup(resolver, 1, { type: 'total', fieldId: 10, running: true }, east));
  check('SUMMARY', 'running definition refused in a group', run.refused !== undefined, run);
  const empty = val(() => summarizeGroup(resolver, 1, total, []));
  check('SUMMARY', 'empty group total 0', empty.v === '0', empty);
});

// ---------------------------------------------------------------- CLIENT
function el(tag = 'DIV') {
  const props = {}, attrs = {}, classes = new Set();
  return {
    tagName: tag, props, attrs, classes,
    classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c) },
    setAttribute: (k, v) => { attrs[k] = String(v); },
    style: new Proxy({ setProperty: (k, v) => { props[k] = v; }, getPropertyValue: (k) => props[k] ?? '' }, {
      set: (t, k, v) => { props[k] = v; return true; },
      get: (t, k) => (k in t ? t[k] : props[k]),
    }),
  };
}

guard('CLIENT', 'applyBox box-shadow', () => {
  const a = el();
  applyBox(a, { boxShadow: [{ inset: true, offsetX: 0, offsetY: 1, blur: 4, spread: 1, color: { r: 0, g: 0, b: 0, alpha: 0.1 } }, { offsetX: -2, offsetY: 3, blur: 5, color: BLUE }] });
  check('CLIENT', 'two shadows rendered', a.props['box-shadow'] === 'inset 0px 1px 4px 1px rgba(0, 0, 0, 0.1), -2px 3px 5px 0px rgba(55, 111, 224, 1)', a.props);
  const n = el();
  applyBox(n, { boxShadow: null });
  check('CLIENT', 'null -> none', n.props['box-shadow'] === 'none', n.props);
  const bad = ['0 0 4px red', [{ offsetX: 0, offsetY: 0, blur: 999, color: BLUE }], [{ offsetX: 'url(x)', offsetY: 0, blur: 0, color: BLUE }], [{ offsetX: 0, offsetY: 0, blur: 0, color: 'red' }],
    [{ offsetX: 0, offsetY: 0, blur: 0, color: BLUE, inset: 'yes' }], [], new Array(5).fill({ offsetX: 0, offsetY: 0, blur: 0, color: BLUE })];
  const rows = bad.map((x) => { const e = el(); applyBox(e, { boxShadow: x }); return { x, set: e.props['box-shadow'], css: shadowCss(x) }; });
  check('CLIENT', 'invalid shadows never reach CSSOM', rows.every((r) => r.set === undefined && r.css === undefined), rows);
  const u = el();
  applyBox(u, { backgroundColor: BLUE });
  check('CLIENT', 'no boxShadow key -> box-shadow untouched', !('box-shadow' in u.props), u.props);
  const f = el();
  applyResolved(f, { parts: { self: { boxShadow: [{ offsetX: 0, offsetY: 1, blur: 2, color: BLUE }] }, inner_border: { boxShadow: [{ inset: true, offsetX: 0, offsetY: 0, blur: 6, spread: 0, color: BLUE }] } } });
  check('CLIENT', 'applyResolved draws self then inner_border shadows', f.props['box-shadow'] === '0px 1px 2px 0px rgba(55, 111, 224, 1), inset 0px 0px 6px 0px rgba(55, 111, 224, 1)', f.props);
});

guard('CLIENT', 'applyInteractiveStates', () => {
  const resolved = JSON.parse(JSON.stringify(resolveStyle(1, 80, [layer('theme-element-default', [
    rule(1, 1, { 'background-color': 'rgb(255 255 255)', 'border-top-color': 'rgb(1 1 1)', 'border-left-color': 'rgb(4 4 4)' }),
    rule(1, 2, { 'background-color': 'rgb(55 111 224)', color: 'rgb(255 255 255)', 'border-top-color': 'rgb(200 0 0)', 'box-shadow': '0px 2px 4px 0px rgb(0 0 0 / 0.24)', 'background-image': 'none' }),
    rule(1, 3, { 'background-color': 'rgb(200 0 0)', color: 'rgb(0 0 0)' }),
    rule(1, 4, { 'box-shadow': 'inset 0px 0px 2px 1px rgb(55 111 224)', 'border-bottom-color': 'rgb(55 111 224)' }),
    rule(4, 2, { '--fm-icon-color': 'rgb(55 111 224)' }),
  ])])));
  const a = el();
  applyInteractiveStates(a, resolved);
  const p = a.props;
  check('CLIENT', 'hover vars', p['--fm-hover-bg'] === 'rgba(55, 111, 224, 1)' && p['--fm-hover-color'] === 'rgba(255, 255, 255, 1)' && p['--fm-hover-bg-image'] === 'none'
    && p['--fm-hover-shadow'] === '0px 2px 4px 0px rgba(0, 0, 0, 0.24)' && p['--fm-hover-border'] === 'rgba(200, 0, 0, 1) currentcolor currentcolor rgba(4, 4, 4, 1)'
    && p['--fm-hover-icon-color'] === 'rgba(55, 111, 224, 1)', p);
  check('CLIENT', 'pressed vars', p['--fm-pressed-bg'] === 'rgba(200, 0, 0, 1)' && p['--fm-pressed-color'] === 'rgba(0, 0, 0, 1)' && !('--fm-pressed-shadow' in p), p);
  check('CLIENT', 'focus vars', p['--fm-focus-shadow'] === 'inset 0px 0px 2px 1px rgba(55, 111, 224, 1)' && p['--fm-focus-border'] === 'rgba(1, 1, 1, 1) currentcolor rgba(55, 111, 224, 1) rgba(4, 4, 4, 1)' && !('--fm-focus-bg' in p), p);
  check('CLIENT', 'classes and data attributes', a.classes.has('fm-has-hover') && a.classes.has('fm-has-pressed') && a.classes.has('fm-has-focus')
    && a.attrs['data-fm-hover'] === 'bg bg-image color border shadow icon' && a.attrs['data-fm-pressed'] === 'bg color' && a.attrs['data-fm-focus'] === 'border shadow', { classes: [...a.classes], attrs: a.attrs });
  const plain = el();
  applyInteractiveStates(plain, { parts: { self: { backgroundColor: BLUE } } });
  check('CLIENT', 'no state parts -> nothing set', Object.keys(plain.props).length === 0 && plain.classes.size === 0, { props: plain.props, classes: [...plain.classes] });
  const hostile = el();
  applyInteractiveStates(hostile, { parts: { self_hover: { backgroundColor: 'url(x)', color: { r: 999, g: 0, b: 0, alpha: 1 }, boxShadow: 'inset 0 0 9px red', backgroundGradient: 'linear-gradient(red, blue)' } } });
  check('CLIENT', 'hostile state values dropped', Object.keys(hostile.props).length === 0 && hostile.classes.size === 0, hostile.props);
});

guard('CLIENT', 'applyAnchors', () => {
  const W = 800, H = 600, bounds = { left: 100, top: 50, right: 300, bottom: 150 };
  const run = (anchors) => { const e = el(); applyAnchors(e, { bounds, anchors }, W, H); return e.props; };
  const right = run({ left: false, top: true, right: true, bottom: false });
  check('CLIENT', 'right only: fixed right, left auto', right.right === '500px' && right.left === 'auto' && right.width === undefined && right.bottom === undefined, right);
  const stretch = run({ left: true, top: true, right: true, bottom: false });
  check('CLIENT', 'left+right: stretch', stretch.left === '100px' && stretch.right === '500px' && stretch.width === 'auto', stretch);
  const bottom = run({ left: true, top: false, right: false, bottom: true });
  check('CLIENT', 'bottom only: fixed bottom, top auto', bottom.bottom === '450px' && bottom.top === 'auto' && bottom.height === undefined && bottom.right === undefined, bottom);
  const vstretch = run({ left: true, top: true, right: false, bottom: true });
  check('CLIENT', 'top+bottom: stretch', vstretch.top === '50px' && vstretch.bottom === '450px' && vstretch.height === 'auto', vstretch);
  const both = run({ left: true, top: true, right: true, bottom: true });
  check('CLIENT', 'all four: stretch both axes', both.width === 'auto' && both.height === 'auto' && both.right === '500px' && both.bottom === '450px', both);
  const def = run({ left: true, top: true, right: false, bottom: false });
  check('CLIENT', 'left+top default: untouched', Object.keys(def).length === 0, def);
  const bad = el();
  applyAnchors(bad, { bounds: { left: 0, top: 0, right: 'x', bottom: 1e9 }, anchors: { right: true, bottom: true } }, NaN, H);
  check('CLIENT', 'invalid bounds / sizes: untouched', Object.keys(bad.props).length === 0, bad.props);
});

// ---------------------------------------------------------------- FIXTURES
function walk(objs, out = []) {
  for (const o of objs ?? []) { out.push(o); walk(o.children, out); }
  return out;
}
const STATE_PARTS = ['self_hover', 'self_pressed', 'self_focus', 'icon_hover', 'icon_pressed', 'icon_focus'];

for (const file of ['Flicks.fmp12', 'Charts.fmp12']) {
  guard('FIXTURES', file, () => {
    const db = new FmpDatabase(bufferSource(readFileSync(join(REPO, 'fixtures/inputs', file))));
    const root = buildTree(db.file, () => true);
    const pres = Presentation.fromTree(root, db.schema, buildCatalog(db.schema, 'MDY', new Map()));
    const cat = pres.catalog();
    const styles = [];
    const errors = [];
    for (const l of cat.layouts) {
      try {
        const d = pres.design(l.id);
        if (d) styles.push(d.render.resolvedStyle, ...d.render.parts.map((p) => p.resolvedStyle), ...walk(d.render.objects).map((o) => o.resolvedStyle));
      } catch (e) { errors.push({ layout: l.id, error: String(e) }); }
    }
    for (const t of cat.themes) {
      try {
        const tp = pres.themePresentation(t.id);
        if (tp) styles.push(...tp.elements.map((x) => x.style), ...tp.namedStyles.map((x) => x.style), ...tp.contextual.map((x) => x.style));
      } catch (e) { errors.push({ theme: t.id, error: String(e) }); }
    }
    const present = styles.filter(Boolean);
    const counts = Object.fromEntries(STATE_PARTS.map((k) => [k, present.filter((s) => s.parts?.[k]).length]));
    const shadows = present.flatMap((s) => Object.values(s.parts ?? {}).filter((p) => p && p.boxShadow !== undefined).map((p) => p.boxShadow));
    const raw = present.flatMap((s) => rawStrings(s.parts));
    const stateGaps = present.flatMap((s) => s.unsupported ?? []).filter((u) => ['hover', 'pressed', 'focus'].includes(u.state) && (u.part === 'self' || u.part === 'icon'));
    check('FIXTURES', `${file}: resolves without errors`, errors.length === 0 && cat.layouts.length > 0, { errors: errors.slice(0, 5) });
    check('FIXTURES', `${file}: hover/pressed/focus parts present`, counts.self_hover > 0 && counts.self_pressed > 0 && counts.self_focus > 0, counts);
    check('FIXTURES', `${file}: zero raw CSS strings in typed parts`, raw.length === 0, raw.slice(0, 10));
    check('FIXTURES', `${file}: every typed shadow valid for the client`, shadows.every((x) => shadowCss(x) !== undefined), { shadows: shadows.length, invalid: shadows.filter((x) => shadowCss(x) === undefined).slice(0, 5) });
    check('FIXTURES', `${file}: no unsupported hover/pressed/focus self/icon`, stateGaps.length === 0, stateGaps.slice(0, 5));
  });
}

// ---------------------------------------------------------------- report
const failed = checks.filter((c) => c.result === 'FAIL');
const summary = { eval: 'u3-responsive-states-summaries', total: checks.length, passed: checks.length - failed.length, failed: failed.length };
if (outDir) {
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(outDir, 'u3-responsive-states-summaries.json'), JSON.stringify({ summary, checks }, null, 1) + '\n');
}
for (const c of checks) console.log(`${c.result.padEnd(4)}  ${c.scenario.padEnd(8)}  ${c.check}${c.result === 'FAIL' ? `\n      ${JSON.stringify(c.detail).slice(0, 2000)}` : ''}`);
console.log(JSON.stringify(summary));
process.exit(failed.length ? 1 : 0);
