#!/usr/bin/env node
// Wave 2C offline eval: layouts, parts, controls, portals, behaviors and themes
// (src/native/design-layout.ts, src/native/design-layout-ext.ts) through planDesignTransaction.
//
// Scenarios (every check reads the candidate back through vendor/fmp12-reader: readLayoutDesigns / readThemes /
// readSchema, or the raw catalog tree):
//   LAYOUT-CREATE   upsert_layout create (TO, width, views, default parts, OnRecordLoad trigger) + objects on it in
//                   the same batch; catalog header count, name index and display order [4,1,3]
//   LAYOUT-UPDATE   rename, base TO change, width, OnLayoutEnter trigger on an existing layout
//   LAYOUT-DUP      duplicate (objects copied, fresh UUIDs, placed after the source in the order)
//   LAYOUT-PARTS    update_layout_parts header / sub-summary (break field) / body / footer
//   LAYOUT-ORDER    reorder_layouts with createFolder; folder kinds read back
//   LAYOUT-DELETE   delete_layout; refusal of deleting the last layout
//   OBJ-FIELD       field: dropdown + value list + behavior + placeholder + tooltip + hide + conditional format +
//                   object trigger + anchors + localCss + tab order; then clearing hide / conditions
//   OBJ-KINDS       text (short, long update), shapes, web viewer, button with > 228-byte parameter, portal with
//                   filter + sort + child field, tab control with a child placed on panel 2, slide control,
//                   popover button with popover child, button bar with segments, z-order
//   OBJ-DELETE      container refusal without recursive; recursive delete of portal + child (field index cleaned)
//   THEME           update_theme_style: new named style and an update of an existing one; object styleName
//   CHUNKED         object add / update / delete on a Flicks layout whose blob 7 is chunked [4,5,L,7]
//   COMPAT          the C3 request shapes (field, button with parameter, update name/bounds/label, delete)
//
// Usage: node --no-warnings evals/design-layouts-full.mjs [--out fixtures/runs/<id>]
// Writes every candidate as <out>/<label>.fmp12 (for FMDeveloperTool --checkConsistency) and <out>/report.json.
// Exit status: 0 when no check failed, 1 otherwise.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree } from '../vendor/fmp12-reader/src/index.ts';
import { readSchema } from '../vendor/fmp12-reader/src/schema.ts';
import { readLayoutDesigns, readThemes } from '../vendor/fmp12-reader/src/layouts.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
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
const report = new Report(outDir ?? join(REPO, 'fixtures/runs/design-layouts-full-scratch'));
const fixture = (rel) => readFileSync(join(REPO, rel));
const PORTAL = fixture('fixtures/originals/PortalSec-schema.fmp12');
const FLICKS = fixture('fixtures/inputs/Flicks.fmp12');

function snapshotOf(buf, label) {
  const db = new FmpDatabase(bufferSource(buf));
  const root = buildTree(db.file, () => true);
  const cat = buildCatalog(db.schema, 'MDY', new Map());
  const pres = Presentation.fromTree(root, db.schema, cat);
  return {
    database: label,
    generation: { seq: 1, mtimeMs: 0, size: buf.length, inode: 0, openedAt: '' },
    catalog: () => cat,
    presentation: () => pres,
    designSchema: () => db.schema,
  };
}

function plan(label, buf, ops) {
  let p;
  try {
    p = planDesignTransaction(buf, snapshotOf(buf, label), ops, 'Admin');
  } catch (err) {
    return { p: { ok: false, category: 'THROW', code: 'THROW', message: err?.stack ?? String(err) } };
  }
  if (!p.ok) return { p };
  if (outDir) writeFileSync(join(outDir, `${label}.fmp12`), p.candidate, { mode: 0o600 });
  const db = new FmpDatabase(bufferSource(p.candidate));
  const schema = readSchema(db.file);
  return {
    p,
    buf: p.candidate,
    schema,
    designs: readLayoutDesigns(db.file, schema),
    themes: readThemes(db.file),
    tree: buildTree(db.file, () => true, db.file.chunks(undefined, [4])),
  };
}

const planMsg = (r) => (r.p.ok ? 'ok' : `${r.p.category}/${r.p.code}: ${r.p.message}`);
const handle = (r, h) => r.p.ok && r.p.handles[h];
const layoutOf = (r, id) => r.designs?.layouts.find((l) => l.id === id);
function findObj(objs, id) {
  for (const o of objs ?? []) {
    if (o.id === id) return o;
    const k = findObj(o.children, id);
    if (k) return k;
  }
  return undefined;
}
const objOf = (r, layoutId, id) => findObj(layoutOf(r, layoutId)?.objects, id);
const resultOf = (r, op, pred = () => true) => r.p.ok && r.p.results.find((x) => x.op === op && pred(x));
const orderIds = (r) => [...(r.tree?.child(4, 1, 3)?.kvLong ?? [])]
  .sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
  .map((e) => (e.data.length === 2 ? e.data[1] : e.data.length === 3 ? 0x80 + ((e.data[1] & 0x3f) << 8) + e.data[2] : -1));
const layoutCount = (r) => Buffer.from(r.tree?.child(4, 1)?.kv.get(4) ?? []).readUInt32BE(0);
const nameIndexHas = (r, id) => (r.tree?.child(4, 1, 1)?.kvLong ?? []).some((e) => e.data.length === 2 && e.data[1] === id);
const near = (a, b) => Math.abs(a - b) < 0.02;
/** Formulas compared without whitespace: the reader prints its own canonical spacing (IsEmpty(Name) vs IsEmpty ( Name )). */
const sameCalc = (got, want) => typeof got === 'string' && got.replace(/\s+/g, '') === want.replace(/\s+/g, '');
const boundsEq = (b, want) => b && ['top', 'left', 'bottom', 'right'].every((k) => near(b[k], want[k]));

/** Raw tab-order chunks of a layout, one per physical entry (a one-byte key 129 and a wide 00 01 both decode as 129). */
function tabOrderChunks(buf, layoutId) {
  const db = new FmpDatabase(bufferSource(buf));
  const out = [];
  for (const { path, chunk } of db.file.chunks(undefined, [4, 5, layoutId])) {
    if (path.length === 4 && path[3].length === 1 && path[3][0] === 21 && chunk.type === 'kv') {
      out.push({ key: chunk.key, wide: chunk.wide, data: Buffer.from(chunk.data).toString('hex') });
    }
  }
  return out;
}

function planned(S, label, r) {
  report.check(S, `${label}: plan succeeds and candidate reads back`, r.p.ok, { plan: planMsg(r) });
  return r.p.ok;
}

const SCRIPT = { op: 'upsert_script', handle: 's1', name: 'Wave2C Trigger', steps: [{ type: 'exit_script', resultFormula: 'Get ( ScriptParameter )' }] };

// ---------------------------------------------------------------------------------------------------------------
// LAYOUT-CREATE
// ---------------------------------------------------------------------------------------------------------------
let created;
{
  const S = 'LAYOUT-CREATE';
  const before = plan('lc-baseline', PORTAL, [{ op: 'upsert_layout', layoutId: 2, width: 1024 }]);
  const r = plan('layout-create', PORTAL, [
    SCRIPT,
    {
      op: 'upsert_layout', handle: 'newL', name: 'Wave2C Detail', occurrenceId: 130, width: 800,
      views: { form: true, list: true, table: false },
      scriptTriggers: { onRecordLoad: { scriptId: '$s1', parameterFormula: '"load"' } },
    },
    { op: 'upsert_layout_object', handle: 'nameObj', layoutId: '$newL', kind: 'field', fieldId: 3, name: 'NameBox', bounds: { top: 100, left: 20, bottom: 124, right: 220 } },
    { op: 'upsert_layout_object', handle: 'lbl', layoutId: '$newL', kind: 'text', text: 'Name', bounds: { top: 100, left: 230, bottom: 120, right: 300 } },
  ]);
  created = r;
  if (planned(S, 'create layout + objects', r)) {
    const id = handle(r, 'newL');
    const lay = layoutOf(r, id);
    report.check(S, 'new layout read back with name, base TO 130, width 800', lay?.name === 'Wave2C Detail' && lay?.tableOccurrenceId === 130 && lay?.width === 800, { lay: lay && { name: lay.name, to: lay.tableOccurrenceId, width: lay.width } });
    report.check(S, 'default parts header / body / footer', JSON.stringify(lay?.parts.map((p) => p.kind)) === '["header","body","footer"]', { parts: lay?.parts.map((p) => [p.kind, p.top, p.height]) });
    report.check(S, 'views allowed form + list', JSON.stringify(lay?.viewsAllowed) === '["form","list"]', { viewsAllowed: lay?.viewsAllowed });
    const scriptId = resultOf(r, 'upsert_script')?.scriptId;
    const trig = lay?.triggers?.find((t) => t.event === 'OnRecordLoad');
    report.check(S, 'OnRecordLoad trigger with script and parameter', trig?.scriptId === scriptId && trig?.parameter === '"load"', { triggers: lay?.triggers });
    const f = objOf(r, id, handle(r, 'nameObj'));
    report.check(S, 'field object placed on the new layout in the same batch', f?.field?.fieldId === 3 && f?.name === 'NameBox' && boundsEq(f?.bounds, { top: 100, left: 20, bottom: 124, right: 220 }), { obj: f && { field: f.field, bounds: f.bounds, name: f.name } });
    report.check(S, 'text label on the new layout', objOf(r, id, handle(r, 'lbl'))?.text === 'Name');
    report.check(S, 'readSchema lists the layout', r.schema.layouts.some((l) => l.id === id && l.name === 'Wave2C Detail'));
    const order = orderIds(r);
    report.check(S, 'display order ends with the new layout', order[order.length - 1] === id, { order });
    report.check(S, 'header count +1 and name index entry', before.p.ok && layoutCount(r) === layoutCount(before) + 1 && nameIndexHas(r, id), { count: layoutCount(r) });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// LAYOUT-UPDATE
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'LAYOUT-UPDATE';
  const r = plan('layout-update', PORTAL, [
    SCRIPT,
    { op: 'upsert_layout', layoutId: 2, name: 'Parents Main', occurrenceId: 131, width: 900, scriptTriggers: { onLayoutEnter: { scriptId: '$s1' } } },
  ]);
  if (planned(S, 'rename + re-base + trigger', r)) {
    const lay = layoutOf(r, 2);
    report.check(S, 'renamed in the layout node and the schema', lay?.name === 'Parents Main' && r.schema.layouts.some((l) => l.id === 2 && l.name === 'Parents Main'), { name: lay?.name });
    report.check(S, 'base TO changed to 131 and width 900', lay?.tableOccurrenceId === 131 && lay?.width === 900, { to: lay?.tableOccurrenceId, width: lay?.width });
    const scriptId = resultOf(r, 'upsert_script')?.scriptId;
    report.check(S, 'OnLayoutEnter trigger', lay?.triggers?.some((t) => t.event === 'OnLayoutEnter' && t.scriptId === scriptId), { triggers: lay?.triggers });
    report.check(S, 'objects untouched', layoutOf(r, 2)?.objects.length === 2);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// LAYOUT-DUP
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'LAYOUT-DUP';
  const r = plan('layout-duplicate', PORTAL, [{ op: 'upsert_layout', handle: 'dup', sourceLayoutId: 2, name: 'Parent Portal Copy' }]);
  if (planned(S, 'duplicate layout 2', r)) {
    const id = handle(r, 'dup');
    const src = layoutOf(r, 2);
    const dup = layoutOf(r, id);
    const shape = (l) => JSON.stringify(l?.objects.map((o) => [o.kind, o.bounds, o.children?.length ?? 0]));
    report.check(S, 'copy has the same objects, parts and base TO', dup?.name === 'Parent Portal Copy' && shape(dup) === shape(src) && dup?.parts.length === src?.parts.length && dup?.tableOccurrenceId === src?.tableOccurrenceId, { dup: dup && { name: dup.name, objects: dup.objects.length } });
    const u = (L) => Buffer.from(r.tree.child(4, 5, L)?.kv.get(216) ?? []).toString('hex');
    report.check(S, 'fresh layout UUID', u(id) && u(id) !== u(2));
    const order = orderIds(r);
    report.check(S, 'placed right after the source in the order', order[order.indexOf(2) + 1] === id, { order });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// LAYOUT-PARTS
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'LAYOUT-PARTS';
  const r = plan('layout-parts', PORTAL, [{
    op: 'update_layout_parts', layoutId: 2, parts: [
      { kind: 'header', height: 40 },
      { kind: 'sub-summary', height: 30, breakOccurrenceId: 130, breakFieldId: 3 },
      { kind: 'body', height: 200 },
      { kind: 'footer', height: 30 },
    ],
  }]);
  if (planned(S, 'header / sub-summary / body / footer', r)) {
    const parts = layoutOf(r, 2)?.parts ?? [];
    report.check(S, 'four parts in order with tops and heights', JSON.stringify(parts.map((p) => [p.kind, p.top, p.height])) === JSON.stringify([['header', 0, 40], ['sub-summary-leading', 40, 30], ['body', 70, 200], ['footer', 270, 30]]), { parts: parts.map((p) => [p.kind, p.top, p.height]) });
    const sub = parts.find((p) => p.kind === 'sub-summary-leading');
    report.check(S, 'sub-summary break field People::Name', sub?.breakField?.tableOccurrenceId === 130 && sub?.breakField?.fieldId === 3, { breakField: sub?.breakField });
    report.check(S, 'no surplus part nodes', (r.tree.child(4, 5, 2, 3)?.numbered().length ?? 0) === 4, { parts: r.tree.child(4, 5, 2, 3)?.numbered().map(([n]) => n) });
  }
  const bad = plan('layout-parts-bad-order', PORTAL, [{ op: 'update_layout_parts', layoutId: 2, parts: [{ kind: 'footer', height: 30 }, { kind: 'body', height: 100 }] }]);
  report.check(S, 'out-of-order parts refused', !bad.p.ok && bad.p.code === 'invalid-part-order', { plan: planMsg(bad) });
}

// ---------------------------------------------------------------------------------------------------------------
// LAYOUT-ORDER
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'LAYOUT-ORDER';
  const base = created?.p.ok ? created.buf : undefined;
  if (!base) report.notAssessed(S, 'reorder with folder', 'LAYOUT-CREATE candidate unavailable');
  else {
    const newId = created.p.handles.newL;
    const r = plan('layout-order', base, [{ op: 'reorder_layouts', order: [newId, 2], createFolder: { name: 'Wave2C Folder', handle: 'fold', insertAtIndex: 1 } }]);
    if (planned(S, 'reorder + createFolder', r)) {
      const res = resultOf(r, 'reorder_layouts');
      const order = orderIds(r);
      report.check(S, 'order: new layout, folder, folder end, layout 2', JSON.stringify(order) === JSON.stringify([newId, res.folderId, res.folderEndId, 2]), { order, res });
      const lo = r.schema.layoutOrder;
      report.check(S, 'folder kinds read back', lo.some((o) => o.id === res.folderId && o.kind === 'folder' && o.name === 'Wave2C Folder'), { layoutOrder: lo });
      report.check(S, 'layouts still readable', r.schema.layouts.length === 2 && layoutCount(r) === 4, { layouts: r.schema.layouts.map((l) => l.id), count: layoutCount(r) });
    }
    const bad = plan('layout-order-bad', base, [{ op: 'reorder_layouts', order: [2] }]);
    report.check(S, 'non-permutation refused', !bad.p.ok && bad.p.code === 'invalid-layout-order', { plan: planMsg(bad) });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// LAYOUT-DELETE
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'LAYOUT-DELETE';
  const last = plan('layout-delete-last', PORTAL, [{ op: 'delete_layout', layoutId: 2 }]);
  report.check(S, 'deleting the last layout refused', !last.p.ok && last.p.code === 'last-layout', { plan: planMsg(last) });
  if (!created?.p.ok) report.notAssessed(S, 'delete created layout', 'LAYOUT-CREATE candidate unavailable');
  else {
    const id = created.p.handles.newL;
    const r = plan('layout-delete', created.buf, [{ op: 'delete_layout', layoutId: id }]);
    if (planned(S, 'delete layout', r)) {
      report.check(S, 'gone from schema, layout tree, order, name index; count back', !r.schema.layouts.some((l) => l.id === id) && !r.tree.child(4, 5, id) && !orderIds(r).includes(id) && !nameIndexHas(r, id) && layoutCount(r) === layoutCount(created) - 1, { order: orderIds(r) });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// OBJ-FIELD
// ---------------------------------------------------------------------------------------------------------------
let fieldRun;
{
  const S = 'OBJ-FIELD';
  const r = plan('obj-field', PORTAL, [
    SCRIPT,
    { op: 'upsert_value_list', handle: 'vl', name: 'Wave2C Notes', kind: 'custom', values: ['Alpha', 'Beta'] },
    {
      op: 'upsert_layout_object', handle: 'note', layoutId: 2, kind: 'field', fieldId: 4, name: 'NoteBox',
      bounds: { top: 270, left: 10, bottom: 294, right: 310 },
      display: 'dropdown', valueListId: '$vl', behavior: { browse: 'select', autoComplete: true, noTab: true },
      placeholderFormula: '"Type a note"', tooltipFormula: 'Name & " note"', hideWhenFormula: 'IsEmpty ( Name )', hideInFindMode: true,
      conditionalFormatting: [{ formula: 'Name = "x"', textColor: '#ff0000', fillColor: 'rgb(255 255 0)', bold: true }],
      scriptTriggers: { onObjectModify: { scriptId: '$s1', parameterFormula: '"mod"' } },
      anchors: { right: true }, localCss: { 'font-size': '14px', color: '#336699' }, tabOrder: 0,
    },
  ]);
  fieldRun = r;
  if (planned(S, 'field with every attribute', r)) {
    const id = handle(r, 'note');
    const o = objOf(r, 2, id);
    const vlId = handle(r, 'vl');
    report.check(S, 'drop-down list with the value list', o?.field?.display === 'dropdown' && o?.field?.valueListId === vlId, { field: o?.field });
    const b = o?.field?.behavior ?? {};
    report.check(S, 'behavior: select-only browse, auto-complete, no tab', b.browse === 'select' && b.autoComplete === true && b.noTab === true, { behavior: b });
    report.check(S, 'placeholder and tooltip formulas', o?.placeholder === '"Type a note"' && o?.tooltip === 'Name & " note"', { placeholder: o?.placeholder, tooltip: o?.tooltip });
    report.check(S, 'hide condition applied in Find mode', sameCalc(o?.hide?.formula, 'IsEmpty ( Name )') && o?.hide?.inFind === true, { hide: o?.hide });
    const cond = o?.conditions?.[0];
    const css = Object.assign({}, ...(cond?.rules ?? []).map((x) => x.css));
    report.check(S, 'conditional format: formula, text color, fill, bold', cond?.formula === 'Name = "x"' && css.color === 'rgb(255 0 0)' && css['background-color'] === 'rgb(255 255 0)' && css['font-weight'] === 'bold', { cond });
    const scriptId = resultOf(r, 'upsert_script')?.scriptId;
    report.check(S, 'OnObjectModify trigger with parameter', o?.triggers?.some((t) => t.event === 'OnObjectModify' && t.scriptId === scriptId && t.parameter === '"mod"'), { triggers: o?.triggers });
    report.check(S, 'anchors: right added to left + top', o?.anchors?.right === true && o?.anchors?.left === true && o?.anchors?.top === true, { anchors: o?.anchors });
    const local = Object.assign({}, ...(o?.style?.rules ?? []).filter((x) => x.part === 1 && x.state === 1).map((x) => x.css));
    report.check(S, 'local CSS font-size and color', local['font-size'] === '14px' && local.color === 'rgb(51 102 153)', { rules: o?.style?.rules });
    report.check(S, 'first in Set Tab Order', layoutOf(r, 2)?.tabOrder?.[0] === id, { tabOrder: layoutOf(r, 2)?.tabOrder });
    report.check(S, 'field index entry written', (r.tree.child(4, 5, 2, 1, 130, 4)?.data ?? []).some((d) => Buffer.from(d).equals(Buffer.from([id]))));

    const r2 = plan('obj-field-clear', r.buf, [
      { op: 'update_layout_object', layoutId: 2, objectId: id, hideWhenFormula: null, conditionalFormatting: null, tooltipFormula: null, scriptTriggers: { onObjectModify: null }, display: 'popup', tabOrder: null },
    ]);
    if (planned(S, 'clear hide / conditions / tooltip / trigger', r2)) {
      const o2 = objOf(r2, 2, id);
      report.check(S, 'hide, conditions, tooltip and trigger removed; display pop-up', !o2?.hide && !o2?.conditions && !o2?.tooltip && !o2?.triggers && o2?.field?.display === 'popup', { o2: o2 && { hide: o2.hide, conditions: o2.conditions, tooltip: o2.tooltip, triggers: o2.triggers, display: o2.field?.display } });
      report.check(S, 'removed from tab order', !(layoutOf(r2, 2)?.tabOrder ?? []).includes(id), { tabOrder: layoutOf(r2, 2)?.tabOrder });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// OBJ-KINDS
// ---------------------------------------------------------------------------------------------------------------
let kindsRun;
{
  const S = 'OBJ-KINDS';
  const longParam = `"${'p'.repeat(400)}"`;
  const r = plan('obj-kinds', PORTAL, [
    SCRIPT,
    { op: 'upsert_layout_object', handle: 'txt', layoutId: 2, kind: 'text', text: 'Hello', bounds: { top: 300, left: 10, bottom: 320, right: 120 } },
    { op: 'upsert_layout_object', handle: 'rect', layoutId: 2, kind: 'rectangle', bounds: { top: 330, left: 10, bottom: 360, right: 60 } },
    { op: 'upsert_layout_object', handle: 'rrect', layoutId: 2, kind: 'rounded-rectangle', bounds: { top: 330, left: 70, bottom: 360, right: 120 } },
    { op: 'upsert_layout_object', handle: 'oval', layoutId: 2, kind: 'oval', bounds: { top: 330, left: 130, bottom: 360, right: 180 } },
    { op: 'upsert_layout_object', handle: 'line', layoutId: 2, kind: 'line', bounds: { top: 365, left: 10, bottom: 366, right: 180 } },
    { op: 'upsert_layout_object', handle: 'wv', layoutId: 2, kind: 'web-viewer', urlFormula: '"https://example.com/?q=" & Name', allowInteraction: true, showProgress: false, bounds: { top: 370, left: 10, bottom: 470, right: 310 } },
    { op: 'upsert_layout_object', handle: 'btn', layoutId: 2, kind: 'button', label: 'Go', scriptId: '$s1', scriptParameterFormula: longParam, bounds: { top: 300, left: 130, bottom: 322, right: 200 } },
    {
      op: 'upsert_layout_object', handle: 'portal', layoutId: 2, kind: 'portal', occurrenceId: 131, rows: 4, allowDelete: true,
      filterFormula: 'not IsEmpty ( Children::Name )', sort: [{ fieldId: 3, order: 'desc' }],
      bounds: { top: 480, left: 10, bottom: 600, right: 310 },
      children: [{ handle: 'pfield', kind: 'field', occurrenceId: 131, fieldId: 3, bounds: { top: 485, left: 20, bottom: 505, right: 300 } }],
    },
    { op: 'upsert_layout_object', handle: 'tabs', layoutId: 2, kind: 'tab-control', panels: [{ title: 'One', handle: 'p1' }, { title: 'Two', handle: 'p2' }], bounds: { top: 610, left: 10, bottom: 760, right: 410 } },
    { op: 'upsert_layout_object', handle: 'onTwo', layoutId: 2, kind: 'text', text: 'On two', parentObjectId: '$tabs', panelIndex: 1, bounds: { top: 650, left: 30, bottom: 670, right: 130 } },
    { op: 'upsert_layout_object', handle: 'slides', layoutId: 2, kind: 'slide-control', panels: [{ handle: 's1p' }, { handle: 's2p' }], bounds: { top: 770, left: 10, bottom: 870, right: 210 } },
    { op: 'upsert_layout_object', handle: 'pop', layoutId: 2, kind: 'popover-button', label: 'More', popoverTitle: 'Details', bounds: { top: 300, left: 210, bottom: 322, right: 280 }, popoverChildren: [{ handle: 'popTxt', kind: 'text', text: 'Inside', bounds: { top: 340, left: 220, bottom: 360, right: 300 } }] },
    { op: 'upsert_layout_object', handle: 'bar', layoutId: 2, kind: 'button-bar', segments: [{ label: 'A', handle: 'segA', scriptId: '$s1' }, { label: 'B', handle: 'segB' }], bounds: { top: 880, left: 10, bottom: 902, right: 210 } },
  ]);
  kindsRun = r;
  if (planned(S, 'every object kind in one batch', r)) {
    const o = (h) => objOf(r, 2, handle(r, h));
    report.check(S, 'text', o('txt')?.kind === 'text' && o('txt')?.text === 'Hello');
    report.check(S, 'shapes', o('rect')?.kind === 'rectangle' && o('rrect')?.kind === 'rounded-rectangle' && o('oval')?.kind === 'oval' && o('line')?.kind === 'line', { kinds: ['rect', 'rrect', 'oval', 'line'].map((h) => o(h)?.kind) });
    const wv = o('wv');
    report.check(S, 'web viewer URL and options', wv?.kind === 'web-viewer' && wv?.webUrl === '"https://example.com/?q=" & Name' && wv?.webOptions?.interaction === true && wv?.webOptions?.progressBar === false, { wv: wv && { kind: wv.kind, url: wv.webUrl, options: wv.webOptions } });
    const btn = o('btn');
    report.check(S, 'button with a > 228-byte script parameter', btn?.action?.scriptId === resultOf(r, 'upsert_script')?.scriptId && btn?.action?.parameter === longParam && btn?.text === 'Go', { action: btn?.action && { ...btn.action, parameter: btn.action.parameter?.length } });
    const portal = o('portal');
    report.check(S, 'portal: TO, rows, delete, filter, sort', portal?.portal?.tableOccurrenceId === 131 && portal?.portal?.rows === 4 && portal?.portal?.allowDelete === true && sameCalc(portal?.portal?.filter, 'not IsEmpty ( Children::Name )') && portal?.portal?.sort?.[0]?.field?.fieldId === 3 && portal?.portal?.sort?.[0]?.descending === true, { portal: portal?.portal });
    const pf = o('pfield');
    report.check(S, 'portal child field at its absolute bounds', portal?.children?.some((c) => c.id === handle(r, 'pfield')) && pf?.field?.tableOccurrenceId === 131 && boundsEq(pf?.bounds, { top: 485, left: 20, bottom: 505, right: 300 }), { bounds: pf?.bounds });
    const tabs = o('tabs');
    report.check(S, 'tab control with two titled panels', tabs?.kind === 'tab-control' && JSON.stringify(tabs?.children?.map((p) => [p.kind, p.text])) === JSON.stringify([['tab-panel', 'One'], ['tab-panel', 'Two']]) && tabs?.target === handle(r, 'p1'), { panels: tabs?.children?.map((p) => [p.kind, p.text]) });
    const two = tabs?.children?.[1];
    report.check(S, 'text placed on panel 2 at its absolute bounds', two?.children?.some((c) => c.id === handle(r, 'onTwo') && c.text === 'On two' && boundsEq(c.bounds, { top: 650, left: 30, bottom: 670, right: 130 })), { kids: two?.children?.map((c) => [c.id, c.text, c.bounds]) });
    const slides = o('slides');
    report.check(S, 'slide control with two panels', slides?.kind === 'slide-control' && slides?.children?.length === 2 && slides.children.every((p) => p.kind === 'slide-panel'));
    const pop = o('pop');
    const popover = pop?.children?.[0];
    report.check(S, 'popover button label, popover with title and child', pop?.kind === 'popover-button' && pop?.text === 'More' && popover?.kind === 'popover' && popover?.text === 'Details' && popover?.titleBar === true && pop?.target === popover?.id && popover?.children?.some((c) => c.text === 'Inside'), { pop: pop && { kind: pop.kind, text: pop.text, target: pop.target }, popover: popover && { kind: popover.kind, text: popover.text, titleBar: popover.titleBar, kids: popover.children?.length } });
    const bar = o('bar');
    report.check(S, 'button bar segments with labels and script', bar?.kind === 'button-bar' && JSON.stringify(bar?.children?.map((s) => s.text)) === '["A","B"]' && bar?.children?.[0]?.action?.scriptId === resultOf(r, 'upsert_script')?.scriptId, { segs: bar?.children?.map((s) => [s.text, s.action?.scriptId]) });

    // Long text update, z-order back, styleName refusal
    const longText = 'Long label '.repeat(40).trim();
    const r2 = plan('obj-kinds-update', r.buf, [
      { op: 'update_layout_object', layoutId: 2, objectId: handle(r, 'txt'), label: longText, zOrder: 'back' },
    ]);
    if (planned(S, 'long text update + z-order', r2)) {
      const t = objOf(r2, 2, handle(r, 'txt'));
      report.check(S, 'text read back from long-text child 1', t?.text === longText && !!r2.tree.child(4, 5, 2, 5, handle(r, 'txt'), 1), { len: t?.text?.length });
      report.check(S, 'sent to back of the z-order', layoutOf(r2, 2)?.objects[0]?.id === handle(r, 'txt'), { first: layoutOf(r2, 2)?.objects[0]?.id });
      const r3 = plan('obj-kinds-short-again', r2.buf, [{ op: 'update_layout_object', layoutId: 2, objectId: handle(r, 'txt'), label: 'Short' }]);
      if (planned(S, 'long -> short text', r3)) {
        report.check(S, 'short text inline, long child emptied', objOf(r3, 2, handle(r, 'txt'))?.text === 'Short' && !r3.tree.child(4, 5, 2, 5, handle(r, 'txt'), 1)?.kv.size, {});
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// OBJ-DELETE
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'OBJ-DELETE';
  if (!kindsRun?.p.ok) report.notAssessed(S, 'recursive delete', 'OBJ-KINDS candidate unavailable');
  else {
    const portalId = kindsRun.p.handles.portal;
    const childId = kindsRun.p.handles.pfield;
    const refuse = plan('obj-delete-refuse', kindsRun.buf, [{ op: 'delete_layout_object', layoutId: 2, objectId: portalId }]);
    report.check(S, 'container delete refused without recursive', !refuse.p.ok && refuse.p.code === 'delete-container-object-unsupported', { plan: planMsg(refuse) });
    const r = plan('obj-delete-recursive', kindsRun.buf, [
      { op: 'delete_layout_object', layoutId: 2, objectId: portalId, recursive: true },
      { op: 'delete_layout_object', layoutId: 2, objectId: kindsRun.p.handles.tabs, recursive: true },
    ]);
    if (planned(S, 'recursive delete of portal and tab control', r)) {
      const gone = [portalId, childId, kindsRun.p.handles.tabs, kindsRun.p.handles.p1, kindsRun.p.handles.p2, kindsRun.p.handles.onTwo];
      report.check(S, 'container and descendants gone from blob 7', gone.every((id) => !objOf(r, 2, id)));
      report.check(S, 'companion nodes gone', gone.every((id) => !r.tree.child(4, 5, 2, 5, id)));
      report.check(S, 'child field index entry removed', !(r.tree.child(4, 5, 2, 1, 131, 3)?.data ?? []).some((d) => Buffer.from(d).equals(Buffer.from([childId]))));
      report.check(S, 'other objects kept', !!objOf(r, 2, kindsRun.p.handles.bar) && !!objOf(r, 2, 1) && !!objOf(r, 2, 2));
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// THEME
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'THEME';
  const theme0 = readThemes(new FmpDatabase(bufferSource(PORTAL)).file).find((t) => t.id === 1);
  const existing = theme0?.styles.find((s) => s.name && s.element !== undefined);
  const r = plan('theme', PORTAL, [
    { op: 'update_theme_style', themeId: 1, styleName: 'Wave2C Label', element: 'text_box', css: { color: '#112233', 'font-size': '18px', 'text-align': 'center' } },
    ...(existing ? [{ op: 'update_theme_style', themeId: 1, styleName: existing.name, element: existing.element, css: { 'background-color': '#abcdef' } }] : []),
    { op: 'upsert_layout_object', handle: 'styled', layoutId: 2, kind: 'text', text: 'Styled', styleName: 'Wave2C Label', bounds: { top: 900, left: 10, bottom: 920, right: 110 } },
  ]);
  if (planned(S, 'new style, existing style update, object using the style', r)) {
    const t = r.themes.find((x) => x.id === 1);
    const st = t?.styles.find((s) => s.name === 'Wave2C Label');
    const css = Object.assign({}, ...(st?.rules ?? []).map((x) => x.css));
    report.check(S, 'new named style read back (element 70)', st?.element === 70 && css.color === 'rgb(17 34 51)' && css['font-size'] === '18px' && css['text-align'] === 'center', { st });
    if (existing) {
      const ex = t?.styles.find((s) => s.name === existing.name && s.element === existing.element);
      const exCss = Object.assign({}, ...(ex?.rules.filter((x) => x.part === 1 && x.state === 1) ?? []).map((x) => x.css));
      report.check(S, 'existing style updated, other rules kept', exCss['background-color'] === 'rgb(171 205 239)' && (ex?.rules.length ?? 0) >= existing.rules.length, { before: existing.rules.length, after: ex?.rules.length });
    } else report.notAssessed(S, 'existing style update', 'theme 1 has no named style with an element');
    report.check(S, 'other theme styles untouched', (t?.styles.length ?? 0) === (theme0?.styles.length ?? 0) + 1, { before: theme0?.styles.length, after: t?.styles.length });
    report.check(S, 'object uses the new style', objOf(r, 2, handle(r, 'styled'))?.style?.name === 'Wave2C Label');
  }
  const bad = plan('theme-unknown-style', PORTAL, [{ op: 'upsert_layout_object', layoutId: 2, kind: 'text', text: 'x', styleName: 'No Such Style', bounds: { top: 900, left: 10, bottom: 920, right: 110 } }]);
  report.check(S, 'unknown style name refused', !bad.p.ok && bad.p.code === 'unknown-style-name', { plan: planMsg(bad) });
  const badCss = plan('theme-bad-css', PORTAL, [{ op: 'update_theme_style', themeId: 1, styleName: 'x', element: 70, css: { 'no-such': '1' } }]);
  report.check(S, 'unsupported CSS property refused', !badCss.p.ok && badCss.p.code === 'invalid-css', { plan: planMsg(badCss) });
}

// ---------------------------------------------------------------------------------------------------------------
// CHUNKED (Flicks)
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'CHUNKED';
  const fdb = new FmpDatabase(bufferSource(FLICKS));
  const ftree = buildTree(fdb.file, () => true, fdb.file.chunks(undefined, [4, 5]));
  const chunkedId = ftree.child(4, 5)?.numbered().find(([, l]) => l.child(7) && !l.segments.get(7))?.[0];
  if (chunkedId === undefined) report.notAssessed(S, 'chunked layout', 'Flicks has no chunked blob 7 layout');
  else {
    const lay0 = readLayoutDesigns(fdb.file, fdb.schema).layouts.find((l) => l.id === chunkedId);
    const r = plan('chunked-add', FLICKS, [
      { op: 'upsert_layout_object', handle: 't', layoutId: chunkedId, kind: 'text', text: 'Chunked ok', hideWhenFormula: '1 = 0', bounds: { top: 5, left: 5, bottom: 25, right: 105 } },
      { op: 'upsert_layout_object', handle: 'r', layoutId: chunkedId, kind: 'rectangle', bounds: { top: 30, left: 5, bottom: 50, right: 105 } },
      { op: 'update_layout_object', layoutId: chunkedId, objectId: '$t', bounds: { top: 6, left: 6, bottom: 26, right: 106 }, localCss: { 'background-color': 'white' } },
      { op: 'delete_layout_object', layoutId: chunkedId, objectId: '$r' },
    ]);
    if (planned(S, `add / update / delete on chunked layout ${chunkedId}`, r)) {
      const lay = layoutOf(r, chunkedId);
      const t = objOf(r, chunkedId, handle(r, 't'));
      report.check(S, 'text object read back with bounds, hide and local style', t?.text === 'Chunked ok' && boundsEq(t?.bounds, { top: 6, left: 6, bottom: 26, right: 106 }) && t?.hide?.formula === '1 = 0', { t: t && { text: t.text, bounds: t.bounds, hide: t.hide } });
      report.check(S, 'rectangle deleted, other objects intact', !objOf(r, chunkedId, handle(r, 'r')) && lay?.objects.length === (lay0?.objects.length ?? 0) + 1, { before: lay0?.objects.length, after: lay?.objects.length });
      const c7 = r.tree.child(4, 5, chunkedId, 7);
      const k0 = Buffer.from(c7?.kv.get(0) ?? []).readUInt32BE(0);
      report.check(S, 'chunked k0 equals assembled length', k0 === (c7?.longBytes()?.length ?? -1), { k0, len: c7?.longBytes()?.length });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// COMPAT (design-c3 request shapes)
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'COMPAT';
  const r = plan('compat', PORTAL, [
    SCRIPT,
    { op: 'upsert_layout_object', handle: 'f', layoutId: 2, kind: 'field', name: 'StatusBox', occurrenceId: 130, fieldId: 3, bounds: { left: 20, top: 112, right: 180, bottom: 136 } },
    { op: 'upsert_layout_object', handle: 'rel', layoutId: 2, kind: 'field', name: 'ChildNameBox', occurrenceId: 131, fieldId: 3, bounds: { left: 570, top: 112, right: 720, bottom: 136 } },
    { op: 'upsert_layout_object', handle: 'b', layoutId: 2, kind: 'button', name: 'ApproveBtn', label: 'Approve', scriptId: '$s1', scriptParameterFormula: 'Name', bounds: { left: 730, top: 112, right: 840, bottom: 140 } },
  ]);
  if (planned(S, 'C3 batch', r)) {
    const f = objOf(r, 2, handle(r, 'f'));
    const b = objOf(r, 2, handle(r, 'b'));
    report.check(S, 'field and related field', f?.field?.fieldId === 3 && f?.name === 'StatusBox' && objOf(r, 2, handle(r, 'rel'))?.field?.tableOccurrenceId === 131);
    report.check(S, 'button: script, parameter, caption', b?.action?.scriptId === resultOf(r, 'upsert_script')?.scriptId && b?.action?.parameter === 'Name' && b?.text === 'Approve', { action: b?.action, text: b?.text });
    const r2 = plan('compat-update', r.buf, [
      { op: 'update_layout_object', layoutId: 2, objectId: handle(r, 'b'), name: 'ApproveButton', label: 'OK', bounds: { left: 730, top: 150, right: 840, bottom: 178 }, scriptParameterFormula: 'Name & "!"' },
      { op: 'delete_layout_object', layoutId: 2, objectId: handle(r, 'f') },
    ]);
    if (planned(S, 'C3 update + delete', r2)) {
      const b2 = objOf(r2, 2, handle(r, 'b'));
      report.check(S, 'button updated', b2?.name === 'ApproveButton' && b2?.text === 'OK' && b2?.bounds?.top === 150 && b2?.action?.parameter === 'Name & "!"', { b2: b2 && { name: b2.name, text: b2.text, bounds: b2.bounds, parameter: b2.action?.parameter } });
      report.check(S, 'field deleted', !objOf(r2, 2, handle(r, 'f')));
    }
  }
  const nested = plan('compat-nested-delete', PORTAL, [{ op: 'delete_layout_object', layoutId: 2, objectId: 3 }]);
  report.check(S, 'deleting a portal row field (nested) now succeeds', nested.p.ok && !objOf(nested, 2, 3) && !!objOf(nested, 2, 2), { plan: planMsg(nested) });
  if (nested.p.ok) {
    // B2: Set Tab Order stops [4, 5, 2, 21] must keep one physical entry per key, all in FileMaker's wide form.
    const stops = tabOrderChunks(nested.buf, 2);
    const keys = stops.map((c) => c.key);
    report.check(S, 'B2: no duplicate physical tab-order keys, all wide', keys.length === new Set(keys).size && stops.every((c) => c.wide), { stops });
    report.check(S, 'B2: deleted object 3 left the tab order, object 1 kept at key 129', JSON.stringify(stops.map((c) => [c.key, c.data])) === JSON.stringify([[129, '000201010000000001']]) && JSON.stringify(layoutOf(nested, 2)?.tabOrder) === '[1]', { stops, tabOrder: layoutOf(nested, 2)?.tabOrder });
  }
}

const summary = report.summary();
if (outDir) writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const c of summary.checks) console.log(`${c.result} [${c.scenario}] ${c.check}${c.result === 'FAIL' ? ` ${JSON.stringify({ ...c, scenario: undefined, check: undefined, result: undefined, exchanges: undefined }).slice(0, 800)}` : ''}`);
console.log(JSON.stringify(summary.scenarios, null, 1));
process.exit(report.failed ? 1 : 0);
