#!/usr/bin/env node
// Stream F1 offline eval (flow spec VF1, VF2 icon styling, VF6): typed theme gradients, button-bar dividers
// (part 29), checked-state parts (self_active / icon_active), icon color/size, the browser-side style applier, and
// the service-worker build hash.
//
// Scenarios:
//   CONVERT   src/native/styles.ts convertRule/resolve: header and button linear gradients become typed
//             backgroundGradient; `background-image: none` clears an inherited gradient; url()/radial/malformed
//             values are rejected and no raw CSS string reaches the typed style; --fm-icon-color/--fm-icon-size;
//             part 29 -> 'divider'; state 7 self/icon -> self_active/icon_active; other states stay ignored
//   CLIENT    src/client/theme.ts applyBox/applyActiveResolved/iconStyle on a minimal DOM shim
//   SW        ops/client/build.mjs --out <tmp>: sw.js carries a 12-char build hash equal to build.json buildHash and
//             lists every emitted file
//   FIXTURES  Flicks.fmp12 and Charts.fmp12: every layout design and theme presentation resolves; no raw CSS
//             function text in any typed style; no unknown-part for part 29; no unsupported checked-state rules
//
// Usage: node --no-warnings evals/ui-fidelity-theme.mjs [--out <dir>]
// Exit status: 0 when no check failed, 1 otherwise.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { FmpDatabase, bufferSource, buildTree, STYLE_PARTS } from '../vendor/fmp12-reader/src/index.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { convertRule, resolve as resolveStyle } from '../src/native/styles.ts';
import { applyActiveResolved, applyBox, gradient, iconStyle } from '../src/client/theme.ts';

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

const rule = (part, state, css) => ({ part, state, css });
const layer = (kind, rules) => ({ layer: { kind }, rules });
const RAW_CSS = /(gradient\(|url\(|javascript:|expression\(|var\(|calc\()/i;
const rawStrings = (v, out = []) => {
  if (typeof v === 'string') { if (RAW_CSS.test(v)) out.push(v); }
  else if (Array.isArray(v)) for (const x of v) rawStrings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) rawStrings(x, out);
  return out;
};

// FileMaker "Light"-like values in the reader's emitted form (vendor styles.ts gradient()/rgba()).
const HEADER_GRADIENT = 'linear-gradient(180deg, rgb(255 255 255) 0%, rgb(62 88 121) 100%)';
const BUTTON_GRADIENT = 'linear-gradient(180deg, rgb(250 250 250) 0%, rgb(230 230 230) 50%, rgb(210 210 210 / 0.5) 100%)';
const NAVY = { r: 62, g: 88, b: 121, alpha: 1 };
const WHITE = { r: 255, g: 255, b: 255, alpha: 1 };
const OLIVE = { r: 128, g: 128, b: 0, alpha: 1 };

// ---------------------------------------------------------------- CONVERT
guard('CONVERT', 'header gradient beside transparent background-color', () => {
  const u = [];
  const { part, style } = convertRule(rule(1, 1, { 'background-color': 'rgb(0 0 0 / 0)', 'background-image': HEADER_GRADIENT }), u);
  const g = style.backgroundGradient;
  check('CONVERT', 'header gradient -> typed backgroundGradient', part === 'self' && u.length === 0 && g?.kind === 'linear' && g.angle === 180 && g.stops.length === 2
    && JSON.stringify(g.stops[1]) === JSON.stringify({ color: NAVY, position: 100 }) && style.backgroundColor?.alpha === 0, { part, style, unsupported: u });
});

guard('CONVERT', 'button gradient (3 stops, alpha)', () => {
  const u = [];
  const { style } = convertRule(rule(1, 1, { 'background-image': BUTTON_GRADIENT }), u);
  const s = style.backgroundGradient?.stops;
  check('CONVERT', 'button gradient 3 stops with alpha', u.length === 0 && s?.length === 3 && s[1].position === 50 && s[2].color.alpha === 0.5, { style, unsupported: u });
});

guard('CONVERT', 'other accepted forms', () => {
  const forms = [
    'linear-gradient(90.5deg, rgba(10, 20, 30, 0.25) 0%, rgb(1, 2, 3) 33.3%)',
    'linear-gradient(0deg, rgba(10 20 30 / 0.5), rgb(1 2 3))',
    'linear-gradient(-90deg, rgb(1 2 3) 0%, rgb(4 5 6) 100%)',
  ];
  const got = forms.map((v) => { const u = []; return { v, g: convertRule(rule(1, 1, { 'background-image': v }), u).style.backgroundGradient, u }; });
  check('CONVERT', 'rgba / decimal degrees / no positions / negative angle accepted', got.every((x) => x.g?.kind === 'linear' && x.u.length === 0) && got[2].g.angle === 270, got);
});

guard('CONVERT', 'rejected background-image values', () => {
  const bad = [
    'url(https://evil.example/x.png)',
    'url(javascript:alert(1))',
    'javascript:alert(1)',
    'radial-gradient(rgb(1 2 3), rgb(4 5 6))',
    'linear-gradient(to bottom, rgb(1 2 3), rgb(4 5 6))',
    'linear-gradient(180deg, rgb(1 2 3) 0%)',
    'linear-gradient(999deg, rgb(1 2 3) 0%, rgb(4 5 6) 100%)',
    'linear-gradient(180deg, rgb(1 2 3) 0%, rgb(4 5 6) 140%)',
    'linear-gradient(180deg, rgb(300 2 3) 0%, rgb(4 5 6) 100%)',
    'linear-gradient(180deg, rgb(1 2 3) 0%, url(x) 100%)',
    `linear-gradient(180deg, ${Array.from({ length: 17 }, () => 'rgb(1 2 3)').join(', ')})`,
    'linear-gradient(180deg, rgb(1 2 3) 0%, rgb(4 5 6) 100%), url(x)',
  ];
  const rows = bad.map((v) => {
    const u = [];
    const { style } = convertRule(rule(1, 1, { 'background-image': v }), u);
    return { v, style, reasons: u.map((x) => x.reason) };
  });
  check('CONVERT', 'non-allowlisted background-image rejected, no typed gradient', rows.every((r) => r.style.backgroundGradient === undefined && r.reasons.length === 1
    && (r.reasons[0] === 'value-out-of-allowlist' || r.reasons[0] === 'gradient')), rows);
  check('CONVERT', 'url()/javascript: rejected as value-out-of-allowlist', rows.slice(0, 3).every((r) => r.reasons[0] === 'value-out-of-allowlist'), rows.slice(0, 3));
  check('CONVERT', 'zero raw CSS strings in typed styles', rows.every((r) => rawStrings(r.style).length === 0), rows.flatMap((r) => rawStrings(r.style)));
});

guard('CONVERT', 'none clears inherited gradient', () => {
  const r = resolveStyle(1, 78, [
    layer('theme-element-default', [rule(1, 1, { 'background-image': HEADER_GRADIENT })]),
    layer('local', [rule(1, 1, { 'background-image': 'none', 'background-color': 'rgb(62 88 121)' })]),
  ]);
  check('CONVERT', 'background-image:none -> backgroundGradient null after merge', r.parts.self?.backgroundGradient === null && r.parts.self?.backgroundColor?.b === 121 && r.fidelity === 'complete', r);
  const r2 = resolveStyle(1, 32, [
    layer('theme-element-default', [rule(1, 1, { 'background-image': HEADER_GRADIENT })]),
    layer('local', [rule(1, 1, { 'background-color': 'rgb(0 0 0 / 0)' })]),
  ]);
  check('CONVERT', 'background-color alone keeps inherited gradient', r2.parts.self?.backgroundGradient?.kind === 'linear', r2);
  check('CONVERT', 'null survives JSON (wire)', JSON.parse(JSON.stringify(r)).parts.self.backgroundGradient === null);
});

guard('CONVERT', 'icon color and size', () => {
  const u = [];
  const { part, style } = convertRule(rule(4, 1, { '--fm-icon-color': 'rgb(128 128 0)', '--fm-icon-size': '16px' }), u);
  check('CONVERT', 'icon part iconColor/iconSize typed', part === 'icon' && u.length === 0 && JSON.stringify(style.iconColor) === JSON.stringify(OLIVE)
    && style.iconSize?.value === 16 && style.iconSize?.unit === 'pt', { part, style, unsupported: u });
  const u2 = [];
  const bad = convertRule(rule(4, 1, { '--fm-icon-color': 'red', '--fm-icon-size': '-4px', '--fm-icon-other': 'x' }), u2);
  check('CONVERT', 'invalid icon values rejected; other --fm-icon* stay icon-style', bad.style.iconColor === undefined && bad.style.iconSize === undefined
    && u2.filter((x) => x.reason === 'value-out-of-allowlist').length === 2 && u2.some((x) => x.property === '--fm-icon-other' && x.reason === 'icon-style'), u2);
});

guard('CONVERT', 'divider part 29', () => {
  check('CONVERT', 'vendor STYLE_PARTS[29] === divider', STYLE_PARTS[29] === 'divider');
  const u = [];
  const { part, style } = convertRule(rule(29, 1, { 'border-left-color': 'rgb(200 200 200)', 'border-left-style': 'solid', 'border-left-width': '1px' }), u);
  check('CONVERT', 'part 29 rule -> divider border', part === 'divider' && u.length === 0 && style.border?.left?.width === 1 && style.border.left.style === 'solid', { part, style, unsupported: u });
});

guard('CONVERT', 'state 7 checked', () => {
  const r = resolveStyle(1, 78, [layer('theme-element-default', [
    rule(1, 1, { 'background-image': HEADER_GRADIENT, color: 'rgb(0 0 0)' }),
    rule(1, 7, { 'background-image': 'none', 'background-color': 'rgb(62 88 121)', color: 'rgb(255 255 255)', 'box-shadow': '0 0 0 rgb(0 0 0)' }),
    rule(4, 1, { '--fm-icon-color': 'rgb(0 0 0)' }),
    rule(4, 7, { '--fm-icon-color': 'rgb(128 128 0)' }),
    rule(3, 7, { color: 'rgb(1 2 3)' }),
    rule(1, 2, { 'background-color': 'rgb(9 9 9)' }),
  ])]);
  const p = r.parts;
  check('CONVERT', 'state 7 self -> self_active', p.self_active?.backgroundGradient === null && JSON.stringify(p.self_active?.backgroundColor) === JSON.stringify(NAVY)
    && JSON.stringify(p.self_active?.color) === JSON.stringify(WHITE), p.self_active);
  check('CONVERT', 'state 7 icon -> icon_active', JSON.stringify(p.icon_active?.iconColor) === JSON.stringify(OLIVE) && p.icon?.iconColor?.r === 0, { icon: p.icon, icon_active: p.icon_active });
  check('CONVERT', 'normal self untouched by state 7', p.self?.backgroundGradient?.kind === 'linear' && p.self?.color?.r === 0 && p.self?.backgroundColor === undefined, p.self);
  check('CONVERT', 'state 7 text / state 2 stay ignored; unconverted checked props not unsupported', r.fidelity === 'complete'
    && (r.ignored ?? []).some((x) => x.property === 'text:checked') && (r.ignored ?? []).some((x) => x.property === 'self:hover')
    && (r.ignored ?? []).some((x) => x.property === 'self:checked'), r);
});

// ---------------------------------------------------------------- CLIENT
function el(tag = 'DIV') {
  const props = {};
  return { tagName: tag, props, classList: { contains: () => false }, style: { setProperty: (k, v) => { props[k] = v; }, getPropertyValue: (k) => props[k] ?? '' } };
}

guard('CLIENT', 'applyBox gradient', () => {
  const g = { kind: 'linear', angle: 180, stops: [{ color: WHITE, position: 0 }, { color: NAVY, position: 100 }] };
  const a = el();
  applyBox(a, { backgroundGradient: g });
  check('CLIENT', 'valid gradient applied', a.props['background-image'] === 'linear-gradient(180deg, rgba(255, 255, 255, 1) 0%, rgba(62, 88, 121, 1) 100%)', a.props);
  const b = el();
  applyBox(b, { backgroundGradient: null });
  check('CLIENT', 'null -> background-image: none', b.props['background-image'] === 'none', b.props);
  const bad = [
    'url(https://evil.example/x.png)',
    { kind: 'radial', angle: 0, stops: g.stops },
    { kind: 'linear', angle: 'url(x)', stops: g.stops },
    { kind: 'linear', angle: 999, stops: g.stops },
    { kind: 'linear', angle: 0, stops: [g.stops[0]] },
    { kind: 'linear', angle: 0, stops: [g.stops[0], { color: 'url(x)' }] },
    { kind: 'linear', angle: 0, stops: [g.stops[0], { color: NAVY, position: 'url(x)' }] },
    { kind: 'linear', angle: 0, stops: [g.stops[0], { color: { r: 1.5, g: 0, b: 0, alpha: 1 } }] },
  ];
  const rows = bad.map((x) => { const e = el(); applyBox(e, { backgroundGradient: x }); return { x, set: e.props['background-image'], g: gradient(x) }; });
  check('CLIENT', 'url()/invalid gradients never reach CSSOM', rows.every((r) => r.set === undefined && r.g === undefined), rows);
});

guard('CLIENT', 'active nav bar segment', () => {
  const resolved = resolveStyle(1, 78, [layer('theme-element-default', [
    rule(1, 1, { 'background-image': HEADER_GRADIENT, color: 'rgb(0 0 0)' }),
    rule(1, 7, { 'background-image': 'none', 'background-color': 'rgb(62 88 121)', color: 'rgb(255 255 255)' }),
    rule(3, 1, { color: 'rgb(20 20 20)' }),
    rule(4, 1, { '--fm-icon-color': 'rgb(0 0 0)', '--fm-icon-size': '14px' }),
    rule(4, 7, { '--fm-icon-color': 'rgb(128 128 0)' }),
  ])]);
  const wire = JSON.parse(JSON.stringify(resolved));
  const a = el();
  applyActiveResolved(a, wire);
  check('CLIENT', 'active segment: navy fill, gradient cleared, white text', a.props['background-color'] === 'rgba(62, 88, 121, 1)' && a.props['background-image'] === 'none'
    && a.props.color === 'rgba(255, 255, 255, 1)', a.props);
  const on = iconStyle(wire, true), off = iconStyle(wire, false);
  check('CLIENT', 'active icon olive, inactive icon black, size kept', on.color === 'rgba(128, 128, 0, 1)' && on.size === '14px' && off.color === 'rgba(0, 0, 0, 1)' && off.size === '14px', { on, off });
  const n = el();
  applyBox(n, wire.parts.self);
  check('CLIENT', 'inactive segment keeps gradient', /^linear-gradient\(180deg, /.test(n.props['background-image'] ?? ''), n.props);
  const bad = iconStyle({ parts: { icon: { iconColor: 'url(x)', iconSize: { value: -3, unit: 'pt' } } } });
  check('CLIENT', 'invalid icon style dropped', bad.color === undefined && bad.size === undefined, bad);
});

// ---------------------------------------------------------------- SW
guard('SW', 'build', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'openfm-f1-build-'));
  try {
    execFileSync(process.execPath, ['--no-warnings', join(REPO, 'ops/client/build.mjs'), '--out', tmp], { stdio: 'pipe' });
    const sw = readFileSync(join(tmp, 'sw.js'), 'utf8');
    const build = JSON.parse(readFileSync(join(tmp, 'build.json'), 'utf8'));
    const m = /const CACHE = 'openfm-shell-([0-9a-f]{12})';/.exec(sw);
    check('SW', 'sw.js cache key carries a 12-char build hash', !!m, { head: sw.slice(0, 600) });
    check('SW', 'build hash matches build.json', !!m && build.buildHash === m[1], { sw: m?.[1], buildJson: build.buildHash });
    check('SW', 'no placeholders left', !sw.includes('__OPENFM_'));
    const emitted = readdirSync(tmp).filter((n) => n !== 'sw.js' && n !== 'build.json');
    const missing = emitted.filter((n) => !sw.includes(`'./${n}'`) && !sw.includes(`"./${n}"`));
    check('SW', 'SHELL lists every emitted file', missing.length === 0 && emitted.some((n) => n.endsWith('.js')) && emitted.some((n) => n.endsWith('.css')), { emitted, missing });
    let parsed = true;
    try { new vm.Script(sw); } catch { parsed = false; }
    check('SW', 'built sw.js parses', parsed);
    let srcParsed = true;
    try { new vm.Script(readFileSync(join(REPO, 'src/client/sw.js'), 'utf8')); } catch { srcParsed = false; }
    check('SW', 'unbuilt src/client/sw.js parses', srcParsed);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- FIXTURES
function walk(objs, out = []) {
  for (const o of objs ?? []) { out.push(o); walk(o.children, out); }
  return out;
}

for (const file of ['Flicks.fmp12', 'Charts.fmp12']) {
  guard('FIXTURES', file, () => {
    const buf = readFileSync(join(REPO, 'fixtures/inputs', file));
    const db = new FmpDatabase(bufferSource(buf));
    const root = buildTree(db.file, () => true);
    const catalog = buildCatalog(db.schema, 'MDY', new Map());
    const pres = Presentation.fromTree(root, db.schema, catalog);
    const cat = pres.catalog();
    const styles = [];
    const errors = [];
    for (const l of cat.layouts) {
      try {
        const d = pres.design(l.id);
        if (!d) continue;
        styles.push(d.render.resolvedStyle, ...d.render.parts.map((p) => p.resolvedStyle), ...walk(d.render.objects).map((o) => o.resolvedStyle));
      } catch (e) { errors.push({ layout: l.id, error: String(e) }); }
    }
    for (const t of cat.themes) {
      try {
        const tp = pres.themePresentation(t.id);
        if (tp) styles.push(...tp.elements.map((x) => x.style), ...tp.namedStyles.map((x) => x.style), ...tp.contextual.map((x) => x.style));
      } catch (e) { errors.push({ theme: t.id, error: String(e) }); }
    }
    const present = styles.filter(Boolean);
    const raw = present.flatMap((s) => rawStrings(s.parts));
    const unsupported = present.flatMap((s) => s.unsupported ?? []);
    const byReason = {};
    for (const u of unsupported) byReason[u.reason] = (byReason[u.reason] ?? 0) + 1;
    const gradients = present.filter((s) => Object.values(s.parts ?? {}).some((p) => p?.backgroundGradient)).length;
    check('FIXTURES', `${file}: layouts and themes resolve without errors`, errors.length === 0 && cat.layouts.length > 0, { errors, layouts: cat.layouts.length, themes: cat.themes.length });
    check('FIXTURES', `${file}: zero raw CSS strings in typed parts`, raw.length === 0, raw.slice(0, 10));
    check('FIXTURES', `${file}: no unknown-part for divider, no unsupported checked self/icon`, !unsupported.some((u) => u.reason === 'unknown-part' && u.part === 'divider')
      && !unsupported.some((u) => u.state === 'checked' && (u.part === 'self' || u.part === 'icon')), { byReason });
    check('FIXTURES', `${file}: every typed gradient is valid for the client`, present.every((s) => Object.values(s.parts ?? {}).every((p) => p?.backgroundGradient == null || gradient(p.backgroundGradient) !== undefined)),
      { stylesWithGradient: gradients, unsupportedByReason: byReason });
  });
}

// ---------------------------------------------------------------- report
const failed = checks.filter((c) => c.result === 'FAIL');
const summary = { eval: 'ui-fidelity-theme', total: checks.length, passed: checks.length - failed.length, failed: failed.length };
if (outDir) {
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(outDir, 'ui-fidelity-theme.json'), JSON.stringify({ summary, checks }, null, 1) + '\n');
}
for (const c of checks) console.log(`${c.result.padEnd(4)}  ${c.scenario.padEnd(8)}  ${c.check}${c.result === 'FAIL' ? `\n      ${JSON.stringify(c.detail).slice(0, 2000)}` : ''}`);
console.log(JSON.stringify(summary));
process.exit(failed.length ? 1 : 0);
