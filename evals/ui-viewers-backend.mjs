#!/usr/bin/env node
// Stream A3 offline eval: read builders behind the Script Workspace and the Relationship Graph viewers
// (src/read/graph-layout.ts) on fixtures/inputs/Flicks.fmp12 and fixtures/inputs/Charts.fmp12.
//
// Scenarios (per fixture):
//   GRAPH-COORDS   every table occurrence is listed once; a box decoded independently from the raw [3,17,5,occ].k2
//                  (float32 BE at bytes 7/11/15/19, colour at len-4..len-2) equals the builder's x/y/width/height and
//                  color with coordSource 'native'; occurrences without a usable box are 'fallback'
//   GRAPH-GROUPS   groups partition the occurrences; each group has exactly one anchor, which is a member; both ends
//                  of every relationship share a group; groups are connected components (no relationship crosses)
//   GRAPH-RELS     every relationship is listed with its predicates (operator in = ≠ < ≤ > ≥ ×, field names
//                  resolved for local tables) and create/delete/sorted flags equal to the schema's
//   GRAPH-FALLBACK the same schema with no raw tree and no graph boxes: every occurrence is placed ('fallback'),
//                  boxes do not overlap, each anchor sits in its group's leftmost column, two builds are identical
//   SCRIPTS-TREE   every script appears exactly once; folder entries follow the Scripts menu order ([17,1,7]);
//                  depth = parent depth + 1 and folderPath = parent folderPath + parent name
//   SCRIPTS-DETAIL every script's steps: indentation matches an independent If/Else If/Else/End If, Loop/End Loop and
//                  Open/Commit Transaction nesting check; Perform Script / Go to Layout targets equal the step
//                  params' ids; at least one clickable target of each kind exists in Flicks
//   SCOPE          a scripts scope of one script keeps only it and its ancestor folders; an occurrence scope keeps
//                  only relationships with both ends in scope
//   READ-ONLY      fixture bytes are unchanged after all builds; no output carries account, privilege, password or
//                  formula data
//
// Usage: node --no-warnings evals/ui-viewers-backend.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, metadataTree } from '../vendor/fmp12-reader/src/index.ts';
import { Snapshot } from '../src/native/snapshot.ts';
import { buildRelationshipGraphData, buildScriptDetail, buildScriptsWorkspaceData } from '../src/read/graph-layout.ts';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/ui-viewers-backend-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const OPS = new Set(['=', '≠', '<', '≤', '>', '≥', '×']);

function openLocal(rel, name) {
  const path = join(REPO, rel);
  const buf = readFileSync(path);
  const fd = openSync(path, 'r');
  const st = fstatSync(fd);
  const gen = { seq: 1, sha256: sha(buf), dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, openedAt: new Date().toISOString(), token: 'eval' };
  const snap = new Snapshot(name, fd, gen);
  const db = new FmpDatabase(bufferSource(buf));
  return { path, buf, fd, snap, schema: db.schema, tree: metadataTree(db.file) };
}

/** Independent raw decode of an occurrence box (the eval's own reading of the documented byte layout). */
function rawBox(k2) {
  if (!k2 || k2.length < 23 || k2[4] !== 2) return null;
  const b = Buffer.from(k2);
  const box = { x: b.readFloatBE(7), y: b.readFloatBE(11), width: b.readFloatBE(15), height: b.readFloatBE(19) };
  const color = b.length >= 35 ? '#' + b.subarray(b.length - 4, b.length - 1).toString('hex') : null;
  return { ...box, color, usable: [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 0 && box.height > 0 && Math.abs(box.x) < 1e7 && Math.abs(box.y) < 1e7 };
}

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

function graphChecks(label, fx) {
  const S = `${label}:GRAPH`;
  const g = buildRelationshipGraphData(fx.snap);
  const tos = fx.schema.tableOccurrences;

  // GRAPH-COORDS
  const ids = g.occurrences.map((o) => o.id);
  report.check(`${S}-COORDS`, 'every table occurrence listed once', ids.length === tos.length && new Set(ids).size === ids.length && tos.every((t) => ids.includes(t.id)), { listed: ids.length, schema: tos.length });
  const mism = [];
  let native = 0, colored = 0;
  for (const o of g.occurrences) {
    const raw = rawBox(fx.tree.child(3, 17, 5, o.id)?.kv.get(2));
    if (raw?.usable) {
      native++;
      if (o.coordSource !== 'native' || o.x !== raw.x || o.y !== raw.y || o.width !== raw.width || o.height !== raw.height) mism.push({ id: o.id, got: [o.coordSource, o.x, o.y, o.width, o.height], raw: [raw.x, raw.y, raw.width, raw.height] });
    } else if (o.coordSource !== 'fallback') mism.push({ id: o.id, got: o.coordSource, raw: raw ?? null });
    if (raw?.color) {
      colored++;
      if (o.color !== raw.color) mism.push({ id: o.id, color: o.color, rawColor: raw.color });
    }
  }
  report.check(`${S}-COORDS`, 'native boxes and colours equal the raw k2 decode', mism.length === 0 && native > 0, { native, colored, mismatches: mism.slice(0, 10) });
  report.check(`${S}-COORDS`, 'bounds enclose every box', g.occurrences.every((o) => o.x >= g.bounds.minX && o.y >= g.bounds.minY && o.x + o.width <= g.bounds.maxX && o.y + o.height <= g.bounds.maxY));
  const fieldsOk = g.occurrences.every((o) => {
    const t = o.local && o.baseTableId != null ? fx.schema.tables.find((x) => x.id === o.baseTableId) : undefined;
    return !t || (o.fields.length === t.fields.length && o.fields.every((f, i) => f.id === t.fields[i].id && f.name === t.fields[i].name));
  });
  report.check(`${S}-COORDS`, 'field summaries equal the base table fields', fieldsOk);

  // GRAPH-GROUPS
  const groupOf = new Map(g.occurrences.map((o) => [o.id, o.groupId]));
  const members = g.groups.flatMap((x) => x.occurrenceIds);
  report.check(`${S}-GROUPS`, 'groups partition the occurrences', members.length === g.occurrences.length && new Set(members).size === members.length);
  const anchorsOk = g.groups.every((x) => x.occurrenceIds.includes(x.anchorId) && g.occurrences.filter((o) => o.groupId === x.id && o.isAnchor).length === 1 && g.occurrences.find((o) => o.id === x.anchorId)?.isAnchor && x.occurrenceIds.every((id) => groupOf.get(id) === x.id));
  report.check(`${S}-GROUPS`, 'one anchor per group, a member of it', anchorsOk, { groups: g.groups.length });
  report.check(`${S}-GROUPS`, 'relationship ends share a group', g.relationships.every((r) => groupOf.get(r.leftOccurrenceId) === groupOf.get(r.rightOccurrenceId)));
  // Connected: BFS inside each group reaches all its members.
  const adj = new Map(g.occurrences.map((o) => [o.id, []]));
  for (const r of g.relationships) (adj.get(r.leftOccurrenceId).push(r.rightOccurrenceId), adj.get(r.rightOccurrenceId).push(r.leftOccurrenceId));
  const connected = g.groups.every((x) => {
    const seen = new Set([x.anchorId]);
    const q = [x.anchorId];
    while (q.length) for (const n of adj.get(q.shift())) if (!seen.has(n)) (seen.add(n), q.push(n));
    return seen.size === x.occurrenceIds.length;
  });
  report.check(`${S}-GROUPS`, 'each group is one connected component', connected);

  // GRAPH-RELS
  const rels = fx.schema.relationships;
  report.check(`${S}-RELS`, 'every relationship listed', g.relationships.length === rels.length, { listed: g.relationships.length, schema: rels.length });
  const relBad = [];
  for (const r of rels) {
    const o = g.relationships.find((x) => x.id === r.id);
    const ok = o && o.leftOccurrenceId === r.leftTableOccurrenceId && o.rightOccurrenceId === r.rightTableOccurrenceId
      && o.predicates.length === r.predicates.length
      && o.predicates.every((p, i) => OPS.has(p.operator) && p.operator === r.predicates[i].operator && p.leftFieldId === r.predicates[i].leftFieldId && p.rightFieldId === r.predicates[i].rightFieldId)
      && o.allowCreateLeft === !!r.leftCreate && o.allowCreateRight === !!r.rightCreate && o.deleteLeft === !!r.leftDelete && o.deleteRight === !!r.rightDelete && o.sorted === !!r.sorted;
    if (!ok) relBad.push(r.id);
  }
  report.check(`${S}-RELS`, 'predicates, operators and options equal the schema', relBad.length === 0, { bad: relBad.slice(0, 10) });
  const localOcc = new Set(g.occurrences.filter((o) => o.local).map((o) => o.id));
  const namesOk = g.relationships.every((r) => r.predicates.every((p) => p.operator === '×'
    || ((!localOcc.has(r.leftOccurrenceId) || typeof p.leftFieldName === 'string') && (!localOcc.has(r.rightOccurrenceId) || typeof p.rightFieldName === 'string'))));
  report.check(`${S}-RELS`, 'local predicate field names resolved', namesOk);
  report.check(`${S}-RELS`, 'operators seen', true, { operators: [...new Set(g.relationships.flatMap((r) => r.predicates.map((p) => p.operator)))] });

  // GRAPH-FALLBACK: same snapshot without raw tree and graph boxes.
  const bare = {
    ...fx.schema,
    tableOccurrences: fx.schema.tableOccurrences.map(({ graph, color, ...rest }) => rest),
  };
  const fake = { designSchema: () => bare, catalog: () => fx.snap.catalog(), rootNode: undefined };
  const f1 = buildRelationshipGraphData(fake), f2 = buildRelationshipGraphData(fake);
  report.check(`${label}:GRAPH-FALLBACK`, 'every occurrence placed by the fallback', f1.occurrences.every((o) => o.coordSource === 'fallback' && o.width > 0 && o.height > 0));
  let overlap = 0;
  for (let i = 0; i < f1.occurrences.length; i++) for (let j = i + 1; j < f1.occurrences.length; j++) if (overlaps(f1.occurrences[i], f1.occurrences[j])) overlap++;
  report.check(`${label}:GRAPH-FALLBACK`, 'fallback boxes do not overlap', overlap === 0, { overlap });
  const leftmost = f1.groups.every((x) => {
    const occs = f1.occurrences.filter((o) => o.groupId === x.id);
    const a = occs.find((o) => o.isAnchor);
    return a && a.x === Math.min(...occs.map((o) => o.x));
  });
  report.check(`${label}:GRAPH-FALLBACK`, 'anchor in its group\'s leftmost column', leftmost);
  report.check(`${label}:GRAPH-FALLBACK`, 'deterministic', JSON.stringify(f1) === JSON.stringify(f2));
  report.check(`${label}:GRAPH-FALLBACK`, 'groups match the native build', JSON.stringify(f1.groups) === JSON.stringify(g.groups));
  return g;
}

function scriptChecks(label, fx, expectTargets) {
  const S = `${label}:SCRIPTS`;
  const w = buildScriptsWorkspaceData(fx.snap);
  const scripts = w.entries.filter((e) => e.kind === 'script');
  const folders = w.entries.filter((e) => e.kind === 'folder');
  report.check(`${S}-TREE`, 'every script listed once', scripts.length === fx.schema.scripts.length && new Set(scripts.map((s) => s.id)).size === scripts.length, { listed: scripts.length, schema: fx.schema.scripts.length, folders: folders.length });
  const orderFolders = fx.schema.scriptOrder.filter((o) => o.kind === 'folder').map((o) => o.id);
  report.check(`${S}-TREE`, 'folders follow the Scripts menu order', JSON.stringify(folders.map((f) => f.id)) === JSON.stringify(orderFolders), { folders: folders.length });
  const byId = new Map(folders.map((f) => [f.id, f]));
  const hierBad = w.entries.filter((e) => {
    if (e.parentId === null) return e.depth !== 0 || e.folderPath.length !== 0;
    const p = byId.get(e.parentId);
    return !p || e.depth !== p.depth + 1 || JSON.stringify(e.folderPath) !== JSON.stringify([...p.folderPath, p.name]);
  });
  report.check(`${S}-TREE`, 'depth and folderPath follow the parent folder', hierBad.length === 0, { bad: hierBad.slice(0, 5).map((e) => ({ id: e.id, depth: e.depth, parentId: e.parentId, folderPath: e.folderPath })) });
  if (label === 'Flicks') report.check(`${S}-TREE`, 'Flicks has nested folders', folders.length > 0 && w.entries.some((e) => e.folderPath.length > 0));
  const statsOk = scripts.every((e) => {
    const s = fx.schema.scripts.find((x) => x.id === e.id);
    return s && e.stepCount === s.steps.length && e.fullAccess === !!s.fullAccess && e.lineCount >= e.stepCount && e.exceeds500Lines === (e.lineCount > 500);
  });
  report.check(`${S}-TREE`, 'step count, full access and line count', statsOk, { fullAccess: scripts.filter((s) => s.fullAccess).length, over500: scripts.filter((s) => s.exceeds500Lines).length });

  // SCRIPTS-DETAIL
  const OPEN = new Set(['If', 'Loop', 'Open Transaction']);
  const MID = new Set(['Else If', 'Else']);
  const CLOSE = { 'End If': 'If', 'End Loop': 'Loop', 'Commit Transaction': 'Open Transaction' };
  const indentBad = [], targetBad = [];
  let scriptTargets = 0, layoutTargets = 0, nested = 0, disabled = 0, comments = 0;
  const layoutIds = new Set(fx.schema.layouts.map((l) => l.id));
  const scriptIds = new Set(fx.schema.scripts.map((s) => s.id));
  for (const s of fx.schema.scripts) {
    const d = buildScriptDetail(fx.snap, s.id);
    if (!d || d.steps.length !== s.steps.length) {
      indentBad.push({ script: s.id, reason: 'missing detail' });
      continue;
    }
    const stack = [];
    for (const st of d.steps) {
      if (st.indent < 0) indentBad.push({ script: s.id, step: st.index });
      if (st.indent > 0) nested++;
      if (!st.enabled) disabled++;
      if (st.isComment) comments++;
      if (st.name in CLOSE) {
        const top = stack[stack.length - 1];
        if (top && top.name === CLOSE[st.name]) {
          if (st.indent !== top.indent) indentBad.push({ script: s.id, step: st.index, name: st.name, indent: st.indent, opener: top.indent });
          stack.pop();
        }
      } else if (MID.has(st.name)) {
        const top = stack[stack.length - 1];
        if (top?.name === 'If' && st.indent !== top.indent) indentBad.push({ script: s.id, step: st.index, name: st.name, indent: st.indent, opener: top.indent });
      } else {
        const expect = stack.length ? stack[stack.length - 1].indent + 1 : 0;
        if (stack.length && st.indent !== expect) indentBad.push({ script: s.id, step: st.index, name: st.name, indent: st.indent, expect });
        if (OPEN.has(st.name)) stack.push({ name: st.name, indent: st.indent });
      }
      const raw = s.steps[st.index];
      const wantScript = raw.params?.script && !raw.params.script.file && scriptIds.has(raw.params.script.id) ? raw.params.script.id : null;
      const wantLayout = raw.params?.layout && layoutIds.has(raw.params.layout.id) ? raw.params.layout.id : null;
      if (st.targetScriptId !== wantScript || st.targetLayoutId !== wantLayout) targetBad.push({ script: s.id, step: st.index, name: st.name, got: [st.targetScriptId, st.targetLayoutId], want: [wantScript, wantLayout] });
      if (st.name === 'Perform Script' && st.targetScriptId !== null) scriptTargets++;
      if (st.name === 'Go to Layout' && st.targetLayoutId !== null) layoutTargets++;
    }
  }
  report.check(`${S}-DETAIL`, 'indentation follows control-structure nesting', indentBad.length === 0, { nestedSteps: nested, bad: indentBad.slice(0, 10) });
  report.check(`${S}-DETAIL`, 'clickable targets equal the step params', targetBad.length === 0, { performScript: scriptTargets, goToLayout: layoutTargets, disabled, comments, bad: targetBad.slice(0, 10) });
  if (expectTargets) {
    report.check(`${S}-DETAIL`, 'Perform Script and Go to Layout targets present', scriptTargets > 0 && layoutTargets > 0, { performScript: scriptTargets, goToLayout: layoutTargets });
    report.check(`${S}-DETAIL`, 'nested steps present', nested > 0, { nestedSteps: nested });
  }
  report.check(`${S}-DETAIL`, 'unknown script id gives undefined', buildScriptDetail(fx.snap, 0x7fffffff) === undefined);

  // SCOPE
  const deep = scripts.find((e) => e.folderPath.length > 0) ?? scripts[0];
  if (deep) {
    const scoped = buildScriptsWorkspaceData(fx.snap, { scriptIds: new Set([deep.id]) });
    const keptScripts = scoped.entries.filter((e) => e.kind === 'script').map((e) => e.id);
    const keptFolders = scoped.entries.filter((e) => e.kind === 'folder').map((e) => e.name);
    report.check(`${label}:SCOPE`, 'script scope keeps one script and its folders', JSON.stringify(keptScripts) === JSON.stringify([deep.id]) && JSON.stringify(keptFolders) === JSON.stringify(deep.folderPath), { keptFolders, folderPath: deep.folderPath });
    const other = scripts.find((e) => e.id !== deep.id);
    if (other) report.check(`${label}:SCOPE`, 'out-of-scope script detail refused', buildScriptDetail(fx.snap, other.id, { scriptIds: new Set([deep.id]) }) === undefined);
  } else report.notAssessed(`${label}:SCOPE`, 'script scope', 'fixture has no scripts');
  return w;
}

/** Object keys that would carry security or formula data (values such as a field kind 'calculation' are fine). */
const leaks = (obj) => {
  const banned = /privilege|account|password|calculation|formula/i;
  const found = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (banned.test(k) && found.add(k), walk(x));
  };
  walk(obj);
  return [...found];
};

for (const [label, rel, expectTargets] of [['Flicks', 'fixtures/inputs/Flicks.fmp12', true], ['Charts', 'fixtures/inputs/Charts.fmp12', false]]) {
  let fx;
  try {
    fx = openLocal(rel, label);
  } catch (e) {
    report.check(label, 'fixture opens', false, { error: String(e?.message ?? e) });
    continue;
  }
  const before = sha(fx.buf);
  const g = graphChecks(label, fx);
  const w = scriptChecks(label, fx, expectTargets);

  // Occurrence scope.
  const first = fx.schema.relationships[0];
  if (first) {
    const keep = new Set([first.leftTableOccurrenceId, first.rightTableOccurrenceId]);
    const sg = buildRelationshipGraphData(fx.snap, { occurrenceIds: keep });
    report.check(`${label}:SCOPE`, 'occurrence scope keeps only in-scope ends', sg.occurrences.every((o) => keep.has(o.id)) && sg.relationships.every((r) => keep.has(r.leftOccurrenceId) && keep.has(r.rightOccurrenceId)) && sg.relationships.some((r) => r.id === first.id));
  } else report.notAssessed(`${label}:SCOPE`, 'occurrence scope', 'fixture has no relationships');

  const details = fx.schema.scripts.slice(0, 50).map((s) => buildScriptDetail(fx.snap, s.id));
  report.check(`${label}:READ-ONLY`, 'no security or formula data in outputs', leaks([g, w, details]).length === 0, { found: leaks([g, w, details]) });
  report.check(`${label}:READ-ONLY`, 'fixture bytes unchanged', sha(readFileSync(fx.path)) === before);
  closeSync(fx.fd);
}

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const c of summary.checks) console.log(`${c.result} [${c.scenario}] ${c.check}${c.result === 'FAIL' ? ` ${JSON.stringify({ ...c, scenario: undefined, check: undefined, result: undefined, exchanges: undefined }).slice(0, 600)}` : ''}`);
console.log(JSON.stringify(summary.scenarios, null, 1));
process.exit(report.failed ? 1 : 0);
