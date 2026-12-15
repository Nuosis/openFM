#!/usr/bin/env node
// Stream A1 offline eval: the client render model (src/native/layouts.ts Presentation) for layout render parity.
//
// Scenarios (every check reads Presentation.design(...) built over a real file or a planned design candidate):
//   FLICKS      web viewer supported with address metadata (formula kept server side); Perform Script buttons keep
//               their script; other one-step buttons stay refused; conditional rules decoded; hide states intact
//   CHARTS      tab controls supported, charts refused, an action-less button supported (inert)
//   PORTALSEC   the stored sub-summary whose break field is not decoded is refused explicitly
//   DESIGNED    a PortalSec candidate (planDesignTransaction) with a sub-summary on People::Name, merge-field text,
//               popover button + popover, slide control, button bar, literal and calculated web viewers, a field
//               with conditional formatting and a right anchor; no formula text reaches the render model
//   NAVIGATION  Go to Layout / Go to Related Record button capability and navigation metadata (synthetic reader
//               objects: no fixture holds such a button and the design writer only writes Perform Script buttons)
//
// Usage: node --no-warnings evals/ui-layout-render-model.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree } from '../vendor/fmp12-reader/src/index.ts';
import { readLayoutDesigns } from '../vendor/fmp12-reader/src/layouts.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation, buttonNavigation, mergeTokens, objectKindCapability } from '../src/native/layouts.ts';
import { planDesignTransaction } from '../src/native/design-write.ts';
import '../src/native/design-calc.ts';
import '../src/native/design-script.ts';
import '../src/native/design-layout.ts';
import '../src/native/design-layout-ext.ts';
import '../src/native/design-schema-ext.ts';
import '../src/native/design-valuelist.ts';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : undefined;
if (outDir) mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir ?? join(REPO, 'fixtures/runs/ui-layout-render-model-scratch'));
const fixture = (rel) => readFileSync(join(REPO, rel));

function load(buf) {
  const db = new FmpDatabase(bufferSource(buf));
  const root = buildTree(db.file, () => true);
  const catalog = buildCatalog(db.schema, 'MDY', new Map());
  const pres = Presentation.fromTree(root, db.schema, catalog);
  return { db, catalog, pres, reader: readLayoutDesigns(db.file, db.schema) };
}

function snapshotOf(buf, label) {
  const { db, catalog, pres } = load(buf);
  return {
    database: label,
    generation: { seq: 1, mtimeMs: 0, size: buf.length, inode: 0, openedAt: '' },
    catalog: () => catalog,
    presentation: () => pres,
    designSchema: () => db.schema,
  };
}

function walk(objs, out = []) {
  for (const o of objs ?? []) { out.push(o); walk(o.children, out); }
  return out;
}
const find = (model, pred) => walk(model?.objects).find(pred);
const cap = (o) => o?.capability?.status === 'supported' ? 'supported' : `${o?.capability?.status}:${o?.capability?.reason}`;

// ---------------------------------------------------------------------------------------------------------------
// FLICKS
{
  const S = 'FLICKS';
  const { pres, reader } = load(fixture('fixtures/inputs/Flicks.fmp12'));
  const d31 = pres.design(31);
  const wv = find(d31?.render, (o) => o.kind === 'web-viewer');
  const readerWv = walk(reader.layouts.find((l) => l.id === 31)?.objects).find((o) => o.kind === 'web-viewer');
  report.check(S, 'web viewer supported with address metadata', wv?.capability?.status === 'supported' && !!wv?.web && (wv.web.url !== undefined || wv.web.dynamic === !!readerWv?.webUrl), { web: wv?.web, capability: cap(wv) });
  report.check(S, 'web viewer address formula stays server side', !readerWv?.webUrl || (d31.formulas.get(wv.id)?.webUrl === readerWv.webUrl && (wv.web.url !== undefined || !JSON.stringify(d31.render).includes(readerWv.webUrl))), { formula: readerWv?.webUrl?.slice(0, 80) });
  const scripts = walk(d31?.render.objects).filter((o) => o.kind === 'button' && o.action?.step === 'Perform Script');
  report.check(S, 'Perform Script buttons supported with their script and no navigation', scripts.length >= 3 && scripts.every((o) => o.capability.status === 'supported' && o.action.scriptId !== undefined && !o.action.navigation), { buttons: scripts.map((o) => [o.id, o.action]) });
  const d115 = pres.design(115);
  const others = walk(d115?.render.objects).filter((o) => o.kind === 'button' && ['Set Field', 'Commit Records/Requests', 'Delete Record/Request'].includes(o.action?.step));
  report.check(S, 'other one-step buttons stay refused (script-action-not-run)', others.length === 3 && others.every((o) => o.capability.reason === 'script-action-not-run'), { buttons: others.map((o) => [o.id, o.action?.step, cap(o)]) });
  // Conditional formatting: every object with stored rules has decoded rules with an overlay; content is not withheld.
  let condObjects = 0, condOk = true;
  const condDetail = [];
  let hideOk = true;
  const hideDetail = [];
  for (const l of reader.layouts) {
    const d = pres.design(l.id);
    if (!d) continue;
    for (const ro of walk(l.objects)) {
      const o = find(d.render, (x) => x.id === ro.id);
      if (ro.conditions?.length) {
        condObjects++;
        const c = d.conditions?.get(ro.id);
        const ok = !!o && o.conditionalRules === ro.conditions.length && !!c && c.rules.every((r) => r.overlay && typeof r.formula === 'string') && o.capability.reason !== 'conditional-formatting';
        if (!ok) condOk = false;
        condDetail.push({ layout: l.id, id: ro.id, rules: c?.rules.length, stored: c?.stored, complete: c?.complete, capability: cap(o) });
      }
      if (ro.hide && ro.kind !== 'chart' && (!o || o.hide.kind === 'none')) { hideOk = false; hideDetail.push({ layout: l.id, id: ro.id }); }
    }
  }
  report.check(S, 'conditional rules decoded with overlays, content not withheld', condObjects > 0 && condOk, { condDetail });
  report.check(S, 'hide conditions keep a non-none hide state', hideOk, { hideDetail });
}

// ---------------------------------------------------------------------------------------------------------------
// CHARTS
{
  const S = 'CHARTS';
  const { pres } = load(fixture('fixtures/inputs/Charts.fmp12'));
  const d22 = pres.design(22);
  const tabs = find(d22?.render, (o) => o.kind === 'tab-control');
  report.check(S, 'tab control and panels supported', tabs?.capability.status === 'supported' && tabs.children.every((p) => p.capability.status === 'supported'), { tabs: cap(tabs) });
  const charts = pres.catalog().layouts.flatMap((l) => {
    const d = pres.design(l.id);
    return walk(d?.render.objects).filter((o) => o.kind === 'chart').map((o) => ({ o, spec: d?.charts?.get(o.id), renderJson: JSON.stringify(d?.render ?? {}) }));
  });
  const supportedCharts = charts.filter((c) => c.o.capability.status === 'supported');
  const refusedCharts = charts.filter((c) => c.o.capability.status !== 'supported');
  report.check(
    S,
    'decoded charts supported with server-side specs; undecoded charts stay refused',
    charts.length === 50
      && supportedCharts.length === 49
      && refusedCharts.length === 1
      && supportedCharts.every((c) => c.o.chart && c.spec && !c.renderJson.includes('xFormula') && !c.renderJson.includes('yFormula'))
      && refusedCharts.every((c) => c.o.capability.status === 'unsupported'),
    { total: charts.length, supported: supportedCharts.length, refused: refusedCharts.length },
  );
  const inert = find(pres.design(50)?.render, (o) => o.id === 23);
  report.check(S, 'button without an action is supported (does nothing, as in FileMaker)', inert?.kind === 'button' && !inert.action && inert.capability.status === 'supported', { capability: cap(inert) });
}

// ---------------------------------------------------------------------------------------------------------------
// PORTALSEC
const PORTAL = fixture('fixtures/originals/PortalSec-schema.fmp12');
{
  const S = 'PORTALSEC';
  const { pres } = load(PORTAL);
  const sub = pres.design(2)?.render.parts.find((p) => p.kind === 'sub-summary-leading');
  report.check(S, 'stored sub-summary without a decoded break field is refused explicitly', !!sub && !sub.breakField && sub.capability.reason === 'sub-summary-break-field-undecoded' && sub.summaryPlacement === 'leading', { sub });
}

// ---------------------------------------------------------------------------------------------------------------
// DESIGNED
{
  const S = 'DESIGNED';
  const base = load(PORTAL);
  const people = base.catalog.occurrences.find((o) => o.id === 130);
  const peopleTable = base.catalog.tables.find((t) => t.id === people?.tableId);
  const nameField = peopleTable?.fields.find((f) => f.id === 3);
  const layoutOcc = base.pres.catalog().layouts.find((l) => l.id === 2)?.occurrenceId;
  const mergeText = `Hello <<${people?.name}::${nameField?.name}>> / <<${nameField?.name}>> / <<NoSuchTO::X>> on <<//>>`;
  const ops = [
    { op: 'upsert_script', handle: 's1', name: 'A1 Render', steps: [{ type: 'exit_script', resultFormula: '1' }] },
    { op: 'update_layout_parts', layoutId: 2, parts: [
      { kind: 'header', height: 40 },
      { kind: 'sub-summary', height: 30, breakOccurrenceId: 130, breakFieldId: 3 },
      { kind: 'body', height: 1000 },
      { kind: 'footer', height: 30 },
    ] },
    { op: 'upsert_layout_object', handle: 'merge', layoutId: 2, kind: 'text', text: mergeText, bounds: { top: 100, left: 10, bottom: 120, right: 400 } },
    { op: 'upsert_layout_object', handle: 'pop', layoutId: 2, kind: 'popover-button', label: 'More', popoverTitle: 'Details', bounds: { top: 130, left: 10, bottom: 152, right: 80 }, popoverChildren: [{ handle: 'popTxt', kind: 'text', text: 'Inside', bounds: { top: 160, left: 20, bottom: 180, right: 120 } }] },
    { op: 'upsert_layout_object', handle: 'slides', layoutId: 2, kind: 'slide-control', panels: [{ handle: 's1p' }, { handle: 's2p' }], bounds: { top: 200, left: 10, bottom: 300, right: 210 } },
    { op: 'upsert_layout_object', handle: 'bar', layoutId: 2, kind: 'button-bar', segments: [{ label: 'A', handle: 'segA', scriptId: '$s1' }, { label: 'B', handle: 'segB' }], bounds: { top: 310, left: 10, bottom: 332, right: 210 } },
    { op: 'upsert_layout_object', handle: 'wvLit', layoutId: 2, kind: 'web-viewer', urlFormula: '"https://example.com/docs"', bounds: { top: 340, left: 10, bottom: 440, right: 310 } },
    { op: 'upsert_layout_object', handle: 'wvCalc', layoutId: 2, kind: 'web-viewer', urlFormula: '"https://example.com/?q=" & Name', bounds: { top: 450, left: 10, bottom: 550, right: 310 } },
    { op: 'upsert_layout_object', handle: 'cf', layoutId: 2, kind: 'field', fieldId: 3, bounds: { top: 560, left: 10, bottom: 584, right: 310 },
      conditionalFormatting: [{ formula: 'Name = "x"', textColor: '#ff0000', fillColor: 'rgb(255 255 0)', bold: true, italic: true, underline: true }], anchors: { left: true, right: true } },
  ];
  let p;
  try {
    p = planDesignTransaction(PORTAL, snapshotOf(PORTAL, 'a1-designed'), ops, 'Admin');
  } catch (err) {
    p = { ok: false, code: 'THROW', message: err?.stack ?? String(err) };
  }
  report.check(S, 'candidate plans', !!p.ok, { plan: p.ok ? 'ok' : `${p.category}/${p.code}: ${p.message}` });
  if (p.ok) {
    if (outDir) writeFileSync(join(outDir, 'a1-designed.fmp12'), p.candidate, { mode: 0o600 });
    const { pres } = load(p.candidate);
    const d = pres.design(2);
    const model = d.render;
    const byId = (h) => find(model, (o) => o.id === p.handles[h]);

    const sub = model.parts.find((x) => x.kind === 'sub-summary-leading');
    report.check(S, 'sub-summary: supported, break field People::Name, leading placement', sub?.capability.status === 'supported' && sub.breakField?.occurrenceId === 130 && sub.breakField?.fieldId === 3 && sub.summaryPlacement === 'leading', { sub: sub && { kind: sub.kind, breakField: sub.breakField, summaryPlacement: sub.summaryPlacement, capability: sub.capability } });

    const merge = byId('merge');
    const m = merge?.merges ?? [];
    report.check(S, 'merge text supported (no merge-field-text refusal)', merge?.capability.status === 'supported' && merge.text === mergeText, { capability: cap(merge) });
    report.check(S, 'qualified merge token bound to People::Name', m[0]?.token === `<<${people?.name}::${nameField?.name}>>` && m[0]?.binding?.occurrenceId === 130 && m[0]?.binding?.fieldId === 3 && m[0]?.binding?.capability.status === 'supported', { m0: m[0] });
    report.check(S, 'unqualified merge token bound in the layout context', m[1]?.binding?.occurrenceId === layoutOcc && m[1]?.binding?.fieldId === (layoutOcc === 130 ? 3 : m[1]?.binding?.fieldId) && (layoutOcc === 130 ? m[1]?.binding?.capability.status === 'supported' : true), { m1: m[1], layoutOcc });
    report.check(S, 'unknown occurrence reported, date symbol not a field token', m.length === 3 && m[2]?.reason === 'merge-occurrence-missing' && !m[2]?.binding, { tokens: m.map((x) => [x.token, x.reason]) });

    const pop = byId('pop');
    const popover = pop?.children?.find((c) => c.kind === 'popover');
    report.check(S, 'popover button supported and linked to its popover', pop?.capability.status === 'supported' && !!popover && pop.popoverId === popover.id && pop.text === 'More', { pop: pop && { popoverId: pop.popoverId, text: pop.text, capability: cap(pop) } });
    report.check(S, 'popover supported with title bar and child text', popover?.capability.status === 'supported' && popover.titleBar === true && popover.text === 'Details' && popover.children?.some((c) => c.text === 'Inside' && c.capability.status === 'supported'), { popover: popover && { titleBar: popover.titleBar, text: popover.text, capability: cap(popover) } });

    const slides = byId('slides');
    report.check(S, 'slide control supported with dots/swipe and two supported panels', slides?.capability.status === 'supported' && slides.slide?.dots === true && slides.slide?.swipe === true && slides.children?.length === 2 && slides.children.every((x) => x.kind === 'slide-panel' && x.capability.status === 'supported'), { slide: slides?.slide, capability: cap(slides) });

    const bar = byId('bar');
    const segs = bar?.children ?? [];
    report.check(S, 'button bar supported; script segment and action-less segment supported', bar?.capability.status === 'supported' && segs.length === 2 && segs[0].action?.scriptId !== undefined && segs.every((x) => x.capability.status === 'supported'), { segs: segs.map((x) => [x.text, x.action, cap(x)]) });

    const lit = byId('wvLit');
    const calc = byId('wvCalc');
    report.check(S, 'literal web viewer address sent as a URL', lit?.capability.status === 'supported' && lit.web?.url === 'https://example.com/docs' && lit.web.dynamic === false, { web: lit?.web });
    report.check(S, 'calculated web viewer address: dynamic, formula server side only', calc?.capability.status === 'supported' && calc.web?.dynamic === true && calc.web.url === undefined && typeof d.formulas.get(calc.id)?.webUrl === 'string', { web: calc?.web });

    const cf = byId('cf');
    const rules = d.conditions?.get(cf?.id)?.rules ?? [];
    const self = rules[0]?.overlay?.parts?.self ?? {};
    report.check(S, 'conditional rule overlay: fill, text color, bold, italic, underline', cf?.conditionalRules === 1 && rules.length === 1 && !!self.backgroundColor && !!self.color && self.fontWeight === 'bold' && self.fontStyle === 'italic' && Array.isArray(self.textDecoration) && self.textDecoration.includes('underline'), { overlay: rules[0]?.overlay?.parts, unsupported: rules[0]?.overlay?.unsupported });
    report.check(S, 'anchors carried (left + right)', cf?.anchors?.left === true && cf?.anchors?.right === true, { anchors: cf?.anchors });

    const json = JSON.stringify(model);
    report.check(S, 'no formula text in the render model', !json.includes('Name = \\"x\\"') && !json.includes('& Name'), {});
  }
}

// ---------------------------------------------------------------------------------------------------------------
// NAVIGATION (synthetic reader objects)
{
  const S = 'NAVIGATION';
  const gtl = { kind: 'button', action: { stepId: 6, step: 'Go to Layout', layoutId: 2 } };
  report.check(S, 'Go to Layout to a fixed layout: supported, navigation layout 2', objectKindCapability(gtl).status === 'supported' && JSON.stringify(buttonNavigation(gtl.action)) === '{"kind":"layout","layoutId":2}', { nav: buttonNavigation(gtl.action) });
  const gtlCalc = { kind: 'button', action: { stepId: 6, step: 'Go to Layout', params: { layoutDestination: 'name', layoutCalculation: '"X"' } } };
  report.check(S, 'Go to Layout by calculation stays refused', objectKindCapability(gtlCalc).status === 'unsupported' && buttonNavigation(gtlCalc.action) === undefined, {});
  const gtrr = { kind: 'button', action: { stepId: 74, step: 'Go to Related Record', params: { tableOccurrence: { id: 131, name: 'Children' }, useLayout: true, layout: { id: 2, name: 'L' }, newWindow: true } } };
  report.check(S, 'Go to Related Record: decodes navigation target and is supported', objectKindCapability(gtrr).status === 'supported' && JSON.stringify(buttonNavigation(gtrr.action)) === '{"kind":"related","occurrenceId":131,"layoutId":2,"newWindow":true}', { cap: objectKindCapability(gtrr), nav: buttonNavigation(gtrr.action) });
  const seg = { kind: 'popover-button' };
  report.check(S, 'popover button without action supported', objectKindCapability(seg).status === 'supported', {});
  const toks = mergeTokens('<<A::B>> <<C>> <<##>> <<@@>> <<$x>> <<::>>');
  report.check(S, 'merge token parser: fields only', JSON.stringify(toks) === JSON.stringify([{ token: '<<A::B>>', occurrence: 'A', field: 'B' }, { token: '<<C>>', field: 'C' }]), { toks });
}

const summary = report.summary();
if (outDir) writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const c of summary.checks) console.log(`${c.result} [${c.scenario}] ${c.check}${c.result === 'FAIL' ? ` ${JSON.stringify({ ...c, scenario: undefined, check: undefined, result: undefined, exchanges: undefined }).slice(0, 800)}` : ''}`);
console.log(JSON.stringify(summary.scenarios, null, 1));
process.exit(report.failed ? 1 : 0);
