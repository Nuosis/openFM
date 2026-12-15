#!/usr/bin/env node
// Wave 2B offline eval: native scripts (src/native/design-script.ts).
//
// Scenarios (every candidate is written to --out as <label>.fmp12 for `FMDeveloperTool --checkConsistency`):
//   CREATE     upsert_script on fixtures/originals/PortalSec-schema.fmp12: a helper script plus a complex script
//              (If / Else If / Else / End If, Loop / Exit Loop If / End Loop, Set Variable, Perform Script with a
//              > 250-byte and a > 1000-byte parameter formula, Enter Find Mode + Set Field + Perform Find, Go to
//              Related Record, New / Close Window, Insert from URL, Comment, Set Error Capture, Exit Script and
//              the rest of Tier A); each step reads back through readSchema() / decodeStepParams()
//   BIG        > 127 step instances (multi-byte instance ids, long-form step table) and a 2,000-step script
//   PATCH      patch_script_steps on Flicks' largest FileMaker-written script: insert, replace, delete (count 2),
//              set_enabled on a step outside Tier A; untouched step records and their [17, 5, S, 5, inst]
//              subtrees stay byte-identical, removed instances' subtrees are gone
//   ORGANIZE   organize_scripts on Flicks (folders present): rename, grantFullAccess on/off, createFolder,
//              reorder (move a script into the new folder)
//   DELETE     delete_script on Flicks: catalog member, name index, ordinal index, count
//   BATCH      several script operations in one transaction (create, patch, rename, delete a script created
//              in the same batch): no key is both put and deleted, no subtree delete covers a put
//   LAYOUT-REF upsert_layout (handle newL) then a script whose Go to Layout / New Window / Go to Related Record use
//              $newL, in one transaction; a layout deleted earlier in the batch is refused as unknown-layout
//   REFUSE     unsupported step type, unsupported window style, unknown script, bad reorder, bad patch index
// After every write: [17, 1] k8 equals computeScriptCatalogHash over [17, 1, 7] (names + k241 flags), and the
// plan's edits applied puts-first-then-deletes (remote FMS order) give the same scripts as the local candidate.
//
// Usage: node --no-warnings evals/design-scripts-full.mjs --out fixtures/runs/<id> [--consistency]
//   --consistency  also runs runtime/tools/FMDeveloperTool-21.1.1 --checkConsistency on each candidate when present
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree } from '../vendor/fmp12-reader/src/index.ts';
import { metadataTree, readSchema } from '../vendor/fmp12-reader/src/schema.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { planDesignEdits, planDesignTransaction } from '../src/native/design-write.ts';
import { mutateCatalog } from '../src/native/catalog-chunks.ts';
import { computeScriptCatalogHash } from '../src/native/design-script.ts';
import { encPathInt } from '../src/native/split.ts';
import { Report } from './lib/report.mjs';
import { checkConsistency } from './lib/s2-harness.mjs';
import '../src/native/design-layout-ext.ts'; // registers upsert_layout / delete_layout for the LAYOUT-REF scenario

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/design-scripts-full-scratch');
const runConsistency = argv.includes('--consistency');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);

const fixture = (rel) => readFileSync(join(REPO, rel));
const hex = (b) => (b ? Buffer.from(b).toString('hex') : undefined);
/** Formula text with whitespace removed: the reader renders canonical spacing (e.g. `Get(FoundCount) = 0`). */
const norm = (f) => (typeof f === 'string' ? f.replace(/\s+/g, '') : f);
const sameFormula = (a, b) => typeof a === 'string' && norm(a) === norm(b);
const TIER_A = new Set([
  1, 6, 7, 8, 9, 10, 16, 17, 21, 22, 23, 25, 26, 27, 28, 31, 41, 51, 55, 62, 68, 69, 70, 71, 72, 73, 74, 75, 76, 79, 80, 85, 86, 87, 89,
  90, 93, 94, 99, 103, 104, 121, 122, 123, 124, 125, 126, 127, 133, 141, 145, 147, 160, 164, 167, 169, 180,
]);

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------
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

function readBack(buf) {
  const db = new FmpDatabase(bufferSource(buf));
  return { buf, schema: readSchema(db.file), tree: metadataTree(db.file) };
}

/** Plans `ops` on `buf`: the local candidate, plus the same edits applied in remote order (puts first). */
function plan(label, buf, ops) {
  const p = planDesignTransaction(buf, snapshotOf(buf, label), ops, 'Admin');
  if (!p.ok) return { p };
  writeFileSync(join(outDir, `${label}.fmp12`), p.candidate, { mode: 0o600 });
  const edits = planDesignEdits(new FmpDatabase(bufferSource(buf)), snapshotOf(buf, label), ops, 'Admin', buf);
  let remote;
  let remoteErr;
  if (edits.ok) {
    try {
      remote = readBack(mutateCatalog(buf, [...edits.edits.filter((e) => e.op === 'put'), ...edits.edits.filter((e) => e.op === 'delete')]).file);
    } catch (e) {
      remoteErr = e.message;
    }
  } else remoteErr = `${edits.code}: ${edits.message}`;
  return { p, ...readBack(p.candidate), edits: edits.ok ? edits.edits : [], remote, remoteErr, label };
}

const planText = (r) => (r.p.ok ? 'ok' : `${r.p.category}/${r.p.code}: ${r.p.message}`);
const resultOf = (r, op) => r.p.ok && r.p.results.find((x) => x.op === op);

/** [17, 1, 7] members with name and k241 flags, as the integrity digest covers them. */
function catalogMembers(tree) {
  return (tree.child(17, 1, 7)?.numbered() ?? []).map(([id, n]) => ({
    id,
    rawId: encPathInt(id),
    name: n.name ?? '',
    privateFlags: n.kv.get(241)?.length ? Buffer.from(n.kv.get(241)).readBigUInt64BE(0) : 0n,
    k240: hex(n.kv.get(240)),
  }));
}

function hashCheck(tree) {
  const stored = tree.child(17, 1)?.kv.get(8);
  const computed = computeScriptCatalogHash(catalogMembers(tree));
  return { ok: !!stored && computed.equals(Buffer.from(stored)), stored: hex(stored), computed: hex(computed) };
}

function ordinals(tree) {
  const ser = (v) => (v[0] === 1 ? v[1] : v[0] === 2 ? 0x80 + ((v[1] & 0x3f) << 8) + v[2] : 0x4080 + ((v[1] & 0x1f) << 16) + (v[2] << 8) + v[3]);
  const rows = (tree.child(17, 1, 3)?.kvLong ?? []).map((e) => ({ ord: Buffer.from(e.key).readUInt32BE(0), id: ser(e.data) })).sort((a, b) => a.ord - b.ord);
  return { ids: rows.map((r) => r.id), dense: rows.every((r, i) => r.ord === i + 1) };
}

function catalogInvariants(tree) {
  const members = catalogMembers(tree);
  const ord = ordinals(tree);
  const k4 = tree.child(17, 1)?.kv.get(4);
  const count = k4 ? Buffer.from(k4).readUInt32BE(0) : undefined;
  const nameIds = new Set((tree.child(17, 1, 1)?.kvLong ?? []).map((e) => (e.data[0] === 1 ? e.data[1] : 0x80 + ((e.data[1] & 0x3f) << 8) + e.data[2])));
  const memberIds = new Set(members.map((m) => m.id));
  return {
    ok:
      hashCheck(tree).ok &&
      ord.dense &&
      ord.ids.length === members.length &&
      ord.ids.every((id) => memberIds.has(id)) &&
      count === members.length &&
      nameIds.size === members.length &&
      [...nameIds].every((id) => memberIds.has(id)),
    hash: hashCheck(tree),
    ordDense: ord.dense,
    ordinals: ord.ids.length,
    members: members.length,
    count,
    nameIndex: nameIds.size,
  };
}

function stepTable(tree, sid) {
  const s = tree.child(17, 5, sid);
  const raw = s?.kv.get(4) ?? s?.segments.get(4) ?? s?.child(4)?.longBytes();
  if (!raw) return [];
  const out = [];
  for (let at = 0; at + 28 <= raw.length; at += 28) {
    const rec = Buffer.from(raw.subarray(at, at + 28));
    const inst = rec[2] & 0x80 ? 0x80 + ((rec[2] & 0x3f) << 8) + rec[3] : rec[2];
    out.push({ rec, inst });
  }
  return out;
}

/** Canonical signature of a node subtree (every kv, segment, kvlong and child), for byte-identity checks. */
function nodeSig(n) {
  if (!n) return null;
  const kv = [...n.kv].sort((a, b) => a[0] - b[0]).map(([k, v]) => `k${k}=${hex(v)}`);
  const seg = [...n.segments].sort((a, b) => a[0] - b[0]).map(([k, v]) => `s${k}=${hex(v)}`);
  const kl = n.kvLong.map((e) => `L${hex(e.key)}=${hex(e.data)}`).sort();
  const ch = [...n.children].map(([k, c]) => [String(k), nodeSig(c)]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return JSON.stringify([kv, seg, kl, ch]);
}

/** Edit-safety for remote execution: no entry put and deleted in one plan; no subtree delete over a put. */
function editSafety(edits) {
  const keyOf = (e) => `${e.path.map(hex).join('/')}|${e.key.kind}:${e.key.kind === 'kvlong' ? hex(e.key.key) : e.key.kind === 'kv' ? e.key.key : e.key.kind === 'segment' ? e.key.index : ''}`;
  const puts = new Set(edits.filter((e) => e.op === 'put').map(keyOf));
  const both = edits.filter((e) => e.op === 'delete' && e.key.kind !== 'subtree' && puts.has(keyOf(e))).map(keyOf);
  const subtreeOverPut = [];
  for (const d of edits.filter((e) => e.op === 'delete' && e.key.kind === 'subtree')) {
    const pre = d.path.map(hex).join('/');
    for (const p of edits.filter((e) => e.op === 'put')) {
      const pp = p.path.map(hex).join('/');
      if (pp === pre || pp.startsWith(`${pre}/`)) subtreeOverPut.push(`${pre} <- ${keyOf(p)}`);
    }
  }
  return { ok: both.length === 0 && subtreeOverPut.length === 0, both: both.slice(0, 5), subtreeOverPut: subtreeOverPut.slice(0, 5) };
}

/** Scripts as readSchema decodes them (ids, names, steps with params), for local vs remote comparison. */
const scriptsSig = (schema) => JSON.stringify(schema.scripts.map((s) => ({ id: s.id, name: s.name, full: !!s.fullAccess, steps: s.steps.map((x) => [x.stepId, x.enabled, x.params ?? null, x.text ?? null]) })));

function standardChecks(S, r, what) {
  report.check(S, `${what}: plan succeeds`, r.p.ok, { plan: planText(r) });
  if (!r.p.ok) return false;
  report.check(S, `${what}: [17, 1] k8 equals computeScriptCatalogHash; ordinal / name indexes and count consistent`, catalogInvariants(r.tree).ok, catalogInvariants(r.tree));
  const safety = editSafety(r.edits);
  report.check(S, `${what}: no entry both put and deleted, no subtree delete over a put`, safety.ok, safety);
  report.check(S, `${what}: edits applied puts-first (remote order) read back identically`, !!r.remote && scriptsSig(r.remote.schema) === scriptsSig(r.schema) && hashCheck(r.remote.tree).ok, {
    remoteErr: r.remoteErr,
  });
  if (runConsistency) {
    const c = checkConsistency(REPO, join(outDir, `${r.label}.fmp12`), join(outDir, 'consistency'), r.label);
    if (!c.available) report.notAssessed(S, `${what}: FMDeveloperTool --checkConsistency`, c.reason);
    else report.check(S, `${what}: FMDeveloperTool --checkConsistency`, c.ok, { output: c.output });
  }
  return true;
}

const scriptByName = (schema, name) => schema.scripts.find((s) => s.name === name);

// ---------------------------------------------------------------------------------------------------------------
// CREATE
// ---------------------------------------------------------------------------------------------------------------
const portal = fixture('fixtures/originals/PortalSec-schema.fmp12');
const LONG_PARAM = `"${'p'.repeat(300)}" & Parents::Name`; // > 250 bytes of k5
const VERY_LONG_PARAM = `"${'q'.repeat(1500)}" & Get ( ScriptName )`; // > 1000 bytes: long child node
let created;
{
  const S = 'CREATE';
  const steps = [
    { type: 'comment', text: 'Wave 2B complex script' },
    { type: 'set_error_capture', on: true },
    { type: 'allow_user_abort', on: false },
    { type: 'set_variable', name: '$count', valueFormula: '0' },
    { type: 'set_variable', name: '$$total', valueFormula: 'Get ( FoundCount )', repetitionFormula: '2' },
    { type: 'if', conditionFormula: 'Get ( FoundCount ) = 0' },
    { type: 'show_custom_dialog', titleFormula: '"Empty"', messageFormula: '"No records"', button1: 'OK', button2: 'Cancel' },
    { type: 'else_if', conditionFormula: 'Get ( FoundCount ) > 100' },
    { type: 'beep' },
    { type: 'else' },
    { type: 'go_to_record', which: 'first' },
    { type: 'end_if' },
    { type: 'loop' },
    { type: 'set_variable', name: '$count', valueFormula: '$count + 1' },
    { type: 'exit_loop_if', conditionFormula: '$count ≥ 10' },
    { type: 'go_to_record', which: 'next', exitAfterLast: true },
    { type: 'end_loop' },
    { type: 'perform_script', scriptId: '$helper', parameterFormula: LONG_PARAM },
    { type: 'perform_script', scriptId: '$helper', parameterFormula: VERY_LONG_PARAM },
    { type: 'perform_script', scriptNameFormula: '"Helper"' },
    { type: 'perform_script_on_server', scriptId: '$helper', parameterFormula: '$count', waitForCompletion: false },
    { type: 'enter_find_mode', pause: false },
    { type: 'set_field', occurrenceId: 130, fieldId: 3, valueFormula: '"=Smith"' },
    { type: 'perform_find' },
    { type: 'constrain_found_set' },
    { type: 'extend_found_set' },
    { type: 'show_all_records' },
    { type: 'omit_record' },
    { type: 'omit_multiple_records', countFormula: '2', noDialog: true },
    { type: 'show_omitted_only' },
    { type: 'unsort_records' },
    { type: 'enter_browse_mode' },
    { type: 'enter_preview_mode', pause: true },
    { type: 'go_to_layout', layoutId: 2 },
    { type: 'go_to_layout', original: true },
    { type: 'go_to_layout', layoutNameFormula: '"Parent Portal"' },
    { type: 'go_to_related_record', occurrenceId: 131, layoutId: 2, showOnlyRelated: true, newWindow: true },
    { type: 'go_to_field', occurrenceId: 130, fieldId: 4 },
    { type: 'go_to_object', objectNameFormula: '"obj"' },
    { type: 'go_to_portal_row', which: 'last' },
    { type: 'set_field_by_name', targetNameFormula: '"Parents::Note"', valueFormula: '"x"' },
    { type: 'new_record' },
    { type: 'duplicate_record' },
    { type: 'open_record' },
    { type: 'revert_record', noDialog: true },
    { type: 'commit_records', noDialog: true, skipValidation: true },
    { type: 'delete_portal_row', noDialog: true },
    { type: 'delete_record', noDialog: true },
    { type: 'delete_all_records', noDialog: true },
    { type: 'new_window', nameFormula: '"Detail"', style: 'document', layoutId: 2, topFormula: '10', leftFormula: '20', heightFormula: '400', widthFormula: '600' },
    { type: 'new_window', style: 'card' },
    { type: 'select_window', nameFormula: '"Detail"' },
    { type: 'adjust_window', mode: 'resizeToFit' },
    { type: 'freeze_window' },
    { type: 'refresh_window', flushCachedJoinResults: true },
    { type: 'refresh_object', objectNameFormula: '"obj"' },
    { type: 'refresh_portal', objectNameFormula: '"portal"' },
    { type: 'set_window_title', titleFormula: '"Wave 2B"' },
    { type: 'close_popover' },
    { type: 'close_window', nameFormula: '"Detail"' },
    { type: 'close_window', current: true },
    { type: 'insert_from_url', targetVariable: '$response', urlFormula: '"https://example.invalid/api"', curlOptionsFormula: '"--max-time 5"', noDialog: true },
    { type: 'insert_from_url', target: { occurrenceId: 130, fieldId: 4 }, urlFormula: '"https://example.invalid/note"' },
    { type: 'set_use_system_formats', on: true },
    { type: 'pause_resume_script', durationFormula: '0.1' },
    { type: 'pause_resume_script', indefinitely: true },
    { type: 'comment' },
    { type: 'halt_script', disabled: true },
    { type: 'exit_script', resultFormula: '$count' },
  ];
  const ops = [
    { op: 'upsert_script', handle: 'helper', name: 'Helper', steps: [{ type: 'exit_script', resultFormula: 'Get ( ScriptParameter )' }] },
    { op: 'upsert_script', handle: 'main', name: 'Wave2B Complex', contextOccurrenceId: 130, steps },
  ];
  const r = plan('create-complex', portal, ops);
  if (standardChecks(S, r, 'helper + complex script')) {
    created = r;
    const helperId = resultOf(r, 'upsert_script')?.scriptId;
    const main = scriptByName(r.schema, 'Wave2B Complex');
    const expectIds = [
      89, 86, 85, 141, 141, 68, 87, 125, 93, 69, 16, 70, 71, 141, 72, 16, 73, 1, 1, 1, 164, 22, 76, 28, 126, 127, 23, 25, 26, 27, 21, 55, 41, 6, 6, 6,
      74, 17, 145, 99, 147, 7, 8, 133, 51, 75, 104, 9, 10, 122, 122, 123, 31, 79, 80, 167, 180, 124, 169, 121, 121, 160, 160, 94, 62, 62, 89, 90, 103,
    ];
    const got = main?.steps.map((s) => s.stepId) ?? [];
    report.check(S, `all ${steps.length} steps read back in order with their FileMaker step ids`, JSON.stringify(got) === JSON.stringify(expectIds), { got, expectIds });
    const st = main?.steps ?? [];
    const p = (i) => st[i]?.params ?? {};
    report.check(S, 'If / Else If / Exit Loop If conditions and Exit Script result decode', sameFormula(p(5).calculation, 'Get ( FoundCount ) = 0') && sameFormula(p(7).calculation, 'Get ( FoundCount ) > 100') && sameFormula(p(14).calculation, '$count ≥ 10') && sameFormula(p(68).calculation, '$count'), {
      if: p(5), elseIf: p(7), exitLoopIf: p(14), exit: p(68),
    });
    report.check(S, 'Set Variable name / value / repetition decode', p(3).variable === '$count' && p(3).value === '0' && p(4).variable === '$$total' && p(4).repetition === '2', { a: p(3), b: p(4) });
    report.check(S, 'Comment text and Set Error Capture / Allow User Abort decode', st[0]?.text === 'Wave 2B complex script' && p(1).on === true && p(2).on === false, { comment: st[0]?.text, ec: p(1), ua: p(2) });
    report.check(S, 'Perform Script names the helper script and keeps the > 250-byte and > 1000-byte parameters', p(17).script?.id === helperId && sameFormula(p(17).parameter, LONG_PARAM) && sameFormula(p(18).parameter, VERY_LONG_PARAM) && sameFormula(p(19).scriptCalculation, '"Helper"'), {
      helperId,
      script: p(17).script,
      paramLen: p(17).parameter?.length,
      expectedParamLen: LONG_PARAM.length,
      longParamLen: p(18).parameter?.length,
      expectedLongParamLen: VERY_LONG_PARAM.length,
      byName: p(19).scriptCalculation ?? null,
      byNameParams: p(19),
    });
    const longNode = r.tree.child(17, 5, main?.id, 5, stepTable(r.tree, main?.id)[18]?.inst, 128, 5);
    report.check(S, '> 1000-byte parameter is stored as a long child node (k5 child with 1000-byte parts)', !!longNode?.child(5)?.kv.get(0) && !longNode?.kv.get(5), { k5child: !!longNode?.child(5) });
    report.check(S, 'Perform Script on Server: wait off, parameter', p(20).wait === false && p(20).parameter === '$count', p(20));
    report.check(S, 'Set Field target and value decode', p(22).field?.tableOccurrence?.id === 130 && p(22).field?.field?.id === 3 && p(22).calculation === '"=Smith"', p(22));
    report.check(S, 'Go to Layout named / original / by name decode', p(33).layoutDestination === 'named' && p(33).layout?.id === 2 && p(34).layoutDestination === 'original' && p(35).layoutDestination === 'name' && p(35).layoutCalculation === '"Parent Portal"', {
      named: p(33), original: p(34), byName: p(35),
    });
    report.check(S, 'Go to Related Record occurrence / layout / new window decode', p(36).tableOccurrence?.id === 131 && p(36).layout?.id === 2 && p(36).newWindow === true, p(36));
    report.check(S, 'Go to Record next + exit after last; Go to Portal Row last', p(15).location === 'next' && p(15).exitAfterLast === true && p(39).location === 'last', { gtr: p(15), gtpr: p(39) });
    report.check(S, 'New Window name / layout and card style read back', p(49).slots?.[128] === '"Detail"' && p(49).layout?.id === 2 && p(49).slots?.[131] === '10', { doc: p(49), card: p(50) });
    report.check(S, 'Insert from URL: variable target, URL and cURL options; field target', p(61).variable === '$response' && p(61).calculation === '"https://example.invalid/api"' && p(61).slots?.[129] === '"--max-time 5"' && p(62).field?.field?.id === 4, { v: p(61), f: p(62) });
    report.check(S, 'Show Custom Dialog title / message / buttons', p(6).title === '"Empty"' && p(6).message === '"No records"' && JSON.stringify(p(6).buttons) === JSON.stringify(['"OK"', '"Cancel"']), p(6));
    report.check(S, 'disabled step stores the negated step id', st[67]?.stepId === 90 && st[67]?.enabled === false && st.filter((x) => !x.enabled).length === 1, { step: st[67] });
    const recs = stepTable(r.tree, main?.id);
    const k0 = r.tree.child(17, 5, main?.id, 5)?.kv.get(0);
    report.check(S, '[17, 5, S, 5] k0 is the last allocated instance id; every instance has its own k216 UUID', k0 && k0[1] === recs.length && recs.every((x) => r.tree.child(17, 5, main?.id, 5, x.inst)?.kv.get(216)?.length === 16), { k0: hex(k0), n: recs.length });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// BIG
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'BIG';
  const many = (n) => Array.from({ length: n }, (_, i) => (i % 2 ? { type: 'comment', text: `line ${i}` } : { type: 'set_variable', name: '$i', valueFormula: String(i) }));
  const r = plan('big-300', portal, [{ op: 'upsert_script', name: 'Big300', steps: many(300) }]);
  if (standardChecks(S, r, '300-step script')) {
    const sc = scriptByName(r.schema, 'Big300');
    const recs = stepTable(r.tree, sc?.id);
    const r200 = recs[199]?.rec;
    report.check(S, '300 steps read back; instance 200 is stored as 03 02 80 48 and decodes its own parameters', sc?.steps.length === 300 && hex(r200?.subarray(0, 4)) === '03028048' && sc.steps[299].text === 'line 299' && sc.steps[298].params?.value === '298', {
      steps: sc?.steps.length, rec200: hex(r200?.subarray(0, 4)), last: sc?.steps[299],
    });
    const node = r.tree.child(17, 5, sc?.id);
    report.check(S, 'step table of 8,400 bytes is a long child node (k0 = length, 1000-byte parts)', !node?.kv.get(4) && !node?.segments.get(4) && Buffer.from(node?.child(4)?.kv.get(0) ?? []).readUInt32BE(0) === 8400, {});
  }
  const r2 = plan('big-2000', portal, [{ op: 'upsert_script', name: 'Big2000', steps: many(2000) }]);
  if (standardChecks(S, r2, '2,000-step script')) {
    const sc = scriptByName(r2.schema, 'Big2000');
    report.check(S, '2,000 steps read back with their parameters', sc?.steps.length === 2000 && sc.steps[1999].text === 'line 1999' && sc.steps[1998].params?.value === '1998', { steps: sc?.steps.length });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// PATCH (FileMaker-written script)
// ---------------------------------------------------------------------------------------------------------------
const flicks = fixture('fixtures/inputs/Flicks.fmp12');
{
  const S = 'PATCH';
  const before = readBack(flicks);
  const target = [...before.schema.scripts].sort((a, b) => b.steps.length - a.steps.length)[0];
  const sid = target.id;
  const origRecs = stepTable(before.tree, sid);
  const sigOf = (tree, inst) => nodeSig(tree.child(17, 5, sid, 5, inst));
  const toggleIdx = target.steps.findIndex((s, i) => i > 12 && s.enabled && !TIER_A.has(s.stepId));
  const ti = toggleIdx >= 0 ? toggleIdx : 20;
  const patches = [
    { action: 'insert', atIndex: 0, steps: [{ type: 'comment', text: 'patched in' }, { type: 'set_variable', name: '$patched', valueFormula: '1' }] },
    { action: 'replace', index: 5, step: { type: 'set_variable', name: '$replaced', valueFormula: '"r"' } },
    { action: 'delete', index: 10, count: 2 },
    { action: 'set_enabled', index: ti, enabled: false },
    { action: 'insert', atIndex: origRecs.length, steps: [{ type: 'exit_script', resultFormula: '$patched' }] },
  ];
  // Expected list of original record indexes (or markers) after applying the same patches.
  const exp = origRecs.map((_, i) => ({ orig: i }));
  exp.splice(0, 0, { added: 'comment' }, { added: 'set_variable' });
  const replacedOrig = exp[5].orig;
  exp[5] = { added: 'replace' };
  const deletedOrig = exp.splice(10, 2).map((x) => x.orig);
  const toggledOrig = exp[ti].orig;
  exp[ti] = { ...exp[ti], toggled: true };
  exp.splice(origRecs.length, 0, { added: 'exit' });
  const r = plan('patch-flicks', flicks, [{ op: 'patch_script_steps', scriptId: sid, patches }]);
  if (standardChecks(S, r, `patch Flicks script ${sid} (${origRecs.length} steps)`)) {
    const after = stepTable(r.tree, sid);
    const untouched = exp.map((e, i) => ({ e, i })).filter(({ e }) => e.orig !== undefined && !e.toggled);
    const recDiff = untouched.filter(({ e, i }) => !after[i] || !after[i].rec.equals(origRecs[e.orig].rec)).map(({ i }) => i);
    const treeDiff = untouched.filter(({ e, i }) => sigOf(r.tree, after[i]?.inst) !== sigOf(before.tree, origRecs[e.orig].inst)).map(({ i }) => i);
    report.check(S, `step count ${origRecs.length} -> ${exp.length}`, after.length === exp.length, { after: after.length, expected: exp.length });
    report.check(S, `${untouched.length} untouched step records are byte-identical`, recDiff.length === 0, { recDiff: recDiff.slice(0, 10) });
    report.check(S, 'untouched steps keep their instance ids and byte-identical [17, 5, S, 5, inst] subtrees', treeDiff.length === 0, { treeDiff: treeDiff.slice(0, 10) });
    const tRec = after[ti]?.rec;
    const oRec = origRecs[toggledOrig].rec;
    report.check(S, `set_enabled on step ${ti} (step id ${target.steps[toggledOrig].stepId}, outside Tier A: ${!TIER_A.has(target.steps[toggledOrig].stepId)}) flips only bytes 20-21; its parameters are untouched`, !!tRec && tRec.readUInt16BE(20) === 0x10000 - oRec.readUInt16BE(20) && Buffer.compare(tRec.subarray(0, 20), oRec.subarray(0, 20)) === 0 && Buffer.compare(tRec.subarray(22), oRec.subarray(22)) === 0 && sigOf(r.tree, after[ti].inst) === sigOf(before.tree, origRecs[toggledOrig].inst) && r.schema.scripts.find((s) => s.id === sid)?.steps[ti]?.enabled === false, {
      before: hex(oRec), after: hex(tRec),
    });
    const goneInsts = [origRecs[replacedOrig].inst, ...deletedOrig.map((i) => origRecs[i].inst)];
    report.check(S, 'replaced and deleted steps\' parameter subtrees are removed', goneInsts.every((inst) => !r.tree.child(17, 5, sid, 5, inst)), { goneInsts });
    const origMax = Math.max(...origRecs.map((x) => x.inst), ...(before.tree.child(17, 5, sid, 5)?.numbered().map(([k]) => k) ?? []));
    const newInsts = exp.map((e, i) => (e.added ? after[i]?.inst : undefined)).filter((x) => x !== undefined);
    report.check(S, 'inserted / replacing steps get fresh instance ids above every existing one', newInsts.length === 4 && newInsts.every((i) => i > origMax), { newInsts, origMax });
    const sc = r.schema.scripts.find((s) => s.id === sid);
    report.check(S, 'inserted / replacing steps decode', sc?.steps[0]?.text === 'patched in' && sc?.steps[1]?.params?.variable === '$patched' && sc?.steps[5]?.params?.variable === '$replaced' && sc?.steps[origRecs.length]?.params?.calculation === '$patched', {
      s0: sc?.steps[0], s1: sc?.steps[1]?.params, s5: sc?.steps[5]?.params,
    });
    const others = before.schema.scripts.filter((s) => s.id !== sid);
    report.check(S, 'every other script is unchanged', others.every((o) => nodeSig(before.tree.child(17, 5, o.id)) === nodeSig(r.tree.child(17, 5, o.id))), {});
  }
}

// ---------------------------------------------------------------------------------------------------------------
// ORGANIZE
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'ORGANIZE';
  const before = readBack(flicks);
  const items = before.schema.scripts;
  const a = items[0];
  const b = items[1];
  const r = plan('organize-1', flicks, [
    {
      op: 'organize_scripts',
      rename: { scriptId: a.id, name: 'Wave2B Renamed' },
      setGrantFullAccess: { scriptId: b.id, grantFullAccess: true },
      createFolder: { name: 'Wave2B Folder', handle: 'fold', insertAtIndex: 0 },
    },
  ]);
  if (standardChecks(S, r, 'rename + full access + folder')) {
    const res = resultOf(r, 'organize_scripts');
    const ord = ordinals(r.tree).ids;
    const o7 = (id) => r.tree.child(17, 1, 7, id);
    report.check(S, 'rename: [17, 1, 7] and [17, 5] names and readSchema', o7(a.id)?.name === 'Wave2B Renamed' && r.tree.child(17, 5, a.id)?.name === 'Wave2B Renamed' && r.schema.scripts.some((s) => s.id === a.id && s.name === 'Wave2B Renamed'), {});
    report.check(S, 'grantFullAccess: k241 = 1 on [17, 1, 7] and [17, 5]; readSchema fullAccess', hex(o7(b.id)?.kv.get(241)) === '0000000000000001' && hex(r.tree.child(17, 5, b.id)?.kv.get(241)) === '0000000000000001' && r.schema.scripts.find((s) => s.id === b.id)?.fullAccess === true, {});
    report.check(S, 'createFolder: folder + "--" end marker members (k240 1 / 2) at display positions 1 and 2', res?.folder && ord[0] === res.folder.id && ord[1] === res.folder.endId && hex(o7(res.folder.id)?.kv.get(240)) === '0000000000000001' && hex(o7(res.folder.endId)?.kv.get(240)) === '0000000000000002' && o7(res.folder.endId)?.name === '--' && ord.length === ordinals(before.tree).ids.length + 2, { folder: res?.folder, first: ord.slice(0, 3) });
    if (res?.folder) {
      // Move script a into the new folder (between its start and end markers).
      const moved = ord.filter((id) => id !== a.id);
      moved.splice(1, 0, a.id);
      const r2 = plan('organize-2', r.buf, [{ op: 'organize_scripts', reorder: moved, setGrantFullAccess: { scriptId: b.id, grantFullAccess: false } }]);
      if (standardChecks(S, r2, 'reorder into folder + full access off')) {
        report.check(S, 'reorder: [17, 1, 3] is exactly the requested permutation', JSON.stringify(ordinals(r2.tree).ids) === JSON.stringify(moved), { got: ordinals(r2.tree).ids.slice(0, 5) });
        report.check(S, 'grantFullAccess off removes k241', !r2.tree.child(17, 1, 7, b.id)?.kv.get(241) && !r2.tree.child(17, 5, b.id)?.kv.get(241), {});
        // The script whose grantFullAccess was toggled in the same op legitimately changes (k241, k252, stamps).
        const unchangedIds = items.filter((s) => s.id !== b.id).map((s) => s.id);
        report.check(S, 'reorder leaves every script definition untouched (except the one whose full access was toggled)', unchangedIds.every((id) => nodeSig(r.tree.child(17, 5, id)) === nodeSig(r2.tree.child(17, 5, id))), {
          changed: unchangedIds.filter((id) => nodeSig(r.tree.child(17, 5, id)) !== nodeSig(r2.tree.child(17, 5, id))),
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// DELETE
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'DELETE';
  const before = readBack(flicks);
  const victim = before.schema.scripts[2];
  const r = plan('delete-flicks', flicks, [{ op: 'delete_script', scriptId: victim.id }]);
  if (standardChecks(S, r, `delete Flicks script ${victim.id}`)) {
    const ord = ordinals(r.tree).ids;
    report.check(S, 'script gone from [17, 5], [17, 1, 7], [17, 1, 3] and readSchema; count decremented', !r.tree.child(17, 5, victim.id) && !r.tree.child(17, 1, 7, victim.id) && !ord.includes(victim.id) && ord.length === ordinals(before.tree).ids.length - 1 && !r.schema.scripts.some((s) => s.id === victim.id), {
      ordinals: ord.length,
    });
    report.check(S, 'remaining display order keeps its relative order', JSON.stringify(ord) === JSON.stringify(ordinals(before.tree).ids.filter((id) => id !== victim.id)), {});
  }
}

// ---------------------------------------------------------------------------------------------------------------
// BATCH
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'BATCH';
  const r = plan('batch', portal, [
    { op: 'upsert_script', handle: 'a', name: 'BatchA', steps: [{ type: 'comment', text: 'a' }, { type: 'exit_script' }] },
    { op: 'upsert_script', handle: 'b', name: 'BatchB', steps: [{ type: 'beep' }] },
    { op: 'patch_script_steps', scriptId: '$a', patches: [{ action: 'insert', atIndex: 1, steps: [{ type: 'perform_script', scriptId: '$b' }] }, { action: 'delete', index: 0 }] },
    { op: 'organize_scripts', rename: { scriptId: '$a', name: 'BatchA Renamed' }, createFolder: { name: 'BatchFolder' } },
    { op: 'delete_script', scriptId: '$b' },
    { op: 'upsert_script', scriptId: '$a', name: 'BatchA Renamed', grantFullAccess: true, steps: [{ type: 'set_variable', name: '$x', valueFormula: '1' }, { type: 'exit_script', resultFormula: '$x' }] },
  ]);
  if (standardChecks(S, r, 'create, patch, rename, folder, delete, replace in one transaction')) {
    const a = scriptByName(r.schema, 'BatchA Renamed');
    const ids = (r.tree.child(17, 1, 7)?.numbered() ?? []).map(([id, n]) => n.name);
    report.check(S, 'final state: BatchA renamed with 2 steps and full access, BatchB absent, folder present', a?.steps.length === 2 && a.fullAccess === true && !scriptByName(r.schema, 'BatchB') && ids.includes('BatchFolder'), { names: ids, steps: a?.steps.map((s) => s.stepId) });
    report.check(S, 'only the 2 final step instances have parameter subtrees', (r.tree.child(17, 5, a?.id, 5)?.numbered() ?? []).length === 2, { insts: r.tree.child(17, 5, a?.id, 5)?.numbered().map(([k]) => k) });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// LAYOUT-REF: scripts see layouts created / deleted earlier in the same transaction
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'LAYOUT-REF';
  const r = plan('layout-ref-create', portal, [
    { op: 'upsert_layout', handle: 'newL', name: 'Wave2B Layout', occurrenceId: 130 },
    {
      op: 'upsert_script',
      name: 'Uses New Layout',
      steps: [
        { type: 'go_to_layout', layoutId: '$newL' },
        { type: 'new_window', layoutId: '$newL', nameFormula: '"W"' },
        { type: 'go_to_related_record', occurrenceId: 131, layoutId: '$newL' },
      ],
    },
  ]);
  if (standardChecks(S, r, 'upsert_layout then a script referencing $newL')) {
    const newL = r.p.handles?.newL;
    const sc = scriptByName(r.schema, 'Uses New Layout');
    const st = sc?.steps ?? [];
    report.check(S, 'Go to Layout / New Window / Go to Related Record decode the new layout id', Number.isInteger(newL) && st[0]?.params?.layoutDestination === 'named' && st[0]?.params?.layout?.id === newL && st[1]?.params?.layout?.id === newL && st[2]?.params?.layout?.id === newL && r.schema.layouts.some((l) => l.id === newL), {
      newL,
      params: st.map((x) => x.params),
    });
  }
  const p = planDesignTransaction(portal, snapshotOf(portal, 'layout-ref-deleted'), [
    { op: 'upsert_layout', handle: 'keep', name: 'Wave2B Keep', occurrenceId: 130 },
    { op: 'delete_layout', layoutId: 2 },
    { op: 'upsert_script', name: 'Uses Deleted Layout', steps: [{ type: 'go_to_layout', layoutId: 2 }] },
  ], 'Admin');
  report.check(S, 'a layout deleted earlier in the batch is refused as unknown-layout', !p.ok && p.code === 'unknown-layout' && p.category === 'validation-error', { got: p.ok ? 'ok' : `${p.category}/${p.code}: ${p.message}` });
}

// ---------------------------------------------------------------------------------------------------------------
// REFUSE
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'REFUSE';
  const refuse = (name, buf, ops, code, category) => {
    const p = planDesignTransaction(buf, snapshotOf(buf, name), ops, 'Admin');
    report.check(S, `${name} -> ${category}/${code}`, !p.ok && p.code === code && p.category === category, { got: p.ok ? 'ok' : `${p.category}/${p.code}: ${p.message}` });
  };
  refuse('unsupported step type', portal, [{ op: 'upsert_script', name: 'Bad', steps: [{ type: 'nonexistent_step_xyz' }] }], 'unsupported-script-step', 'unsupported');
  refuse('floating window style', portal, [{ op: 'upsert_script', name: 'Bad', steps: [{ type: 'new_window', style: 'floating' }] }], 'unsupported-new-window-style', 'unsupported');
  refuse('unknown script in Perform Script', portal, [{ op: 'upsert_script', name: 'Bad', steps: [{ type: 'perform_script', scriptId: 9999 }] }], 'unknown-script', 'validation-error');
  refuse('unknown field in a step formula', portal, [{ op: 'upsert_script', name: 'Bad', contextOccurrenceId: 130, steps: [{ type: 'if', conditionFormula: 'NoSuchField = 1' }] }], 'unknown-calc-field', 'validation-error');
  const flicksBefore = readBack(flicks);
  const order = ordinals(flicksBefore.tree).ids;
  refuse('reorder that drops an entry', flicks, [{ op: 'organize_scripts', reorder: order.slice(1) }], 'invalid-script-order', 'validation-error');
  const folderEnd = catalogMembers(flicksBefore.tree).find((m) => m.k240 === '0000000000000002');
  if (folderEnd) refuse('reorder with a folder end first', flicks, [{ op: 'organize_scripts', reorder: [folderEnd.id, ...order.filter((id) => id !== folderEnd.id)] }], 'invalid-script-order', 'validation-error');
  refuse('patch index out of range', flicks, [{ op: 'patch_script_steps', scriptId: flicksBefore.schema.scripts[0].id, patches: [{ action: 'delete', index: 100000 }] }], 'invalid-script-step-index', 'validation-error');
  const plainName = flicksBefore.schema.scripts.find((s) => /^[A-Za-z0-9_ ]+$/.test(s.name))?.name;
  if (plainName) refuse('duplicate script name', flicks, [{ op: 'upsert_script', name: plainName, steps: [{ type: 'beep' }] }], 'duplicate-script-name', 'conflict');
  else report.notAssessed(S, 'duplicate script name', 'no Flicks script name inside the supported collation profile');
}

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const c of summary.checks) console.log(`${c.result} [${c.scenario}] ${c.check}${c.result === 'FAIL' ? ` ${JSON.stringify({ ...c, scenario: undefined, check: undefined, result: undefined, exchanges: undefined }).slice(0, 600)}` : ''}`);
console.log(JSON.stringify(summary.scenarios, null, 1));
process.exit(report.failed ? 1 : 0);
