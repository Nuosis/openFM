#!/usr/bin/env node
// Wave 3A offline eval: Tier-B script steps (src/native/design-script-tierb.ts through src/native/design-script.ts).
//
// Scenarios (every candidate is written to --out as <label>.fmp12 for `FMDeveloperTool --checkConsistency`):
//   FIXTURE      Tier-B steps re-authored next to their FileMaker-written originals: Sort Records on Charts (key 10
//                bytes), Set Web Viewer and Perform JavaScript in Web Viewer on Flicks (record bytes 6-27 and the
//                [17, 5, S, 5, inst] slot subtrees, calculations included) must equal FileMaker's bytes
//   RECORDS      sort_records, sort_records_by_field, replace_field_contents, relookup, set_next_serial_value,
//                truncate_table, copy_record, copy_all_records, flush_cache_to_disk
//   TRANSACTION  open_transaction (+ skip flags), commit_transaction, revert_transaction (plain and with options),
//                set_revert_transaction_on_error on / off
//   FIND         perform_quick_find, find_matching_records, modify_last_find, perform_find_replace, set_selection,
//                go_to_next_field, go_to_previous_field
//   WEB          execute_data_api (variable and field target), execute_sql (Flicks data source), open_url,
//                set_web_viewer (every action), perform_javascript_in_web_viewer, flush_web_viewer_cookies
//   FILES        save_records_as_pdf / excel, export_field_contents, save_a_copy_as(_xml), open_file / close_file
//                (Flicks), get_folder_path, get_file_exists / size, create / open / write / read / position /
//                close data file, delete_file, rename_file
//   INSERT       insert_text / calculated result / current date, time, user name / file / picture / PDF,
//                undo_redo, cut, copy, paste, clear, select_all
//   UI           move_resize_window, arrange_all_windows, scroll_window, view_as, show/hide toolbars / menubar,
//                allow_formatting_bar, set_zoom_level, set_layout_object_animation, install_menu_set,
//                install_ontimer_script, print_setup, print, send_mail, exit_application, set_error_logging,
//                set_session_identifier, perform_script_on_server_with_callback
//   ACCOUNTS     add_account, delete_account, reset_account_password, enable_account, re_login, change_password
//   AI           configure_ai_account, insert_embedding (in found set), set_ai_call_logging, perform_semantic_find,
//                perform_rag_action, generate_response_from_model, perform_find_by_natural_language,
//                configure_prompt_template, go_to_list_of_records, trigger_claris_connect_flow, send_event,
//                perform_applescript, speak
//   SIMPLE       every catalog-driven zero-option step type, plus raw_step by id and by name with slots
//   LONG         Tier-B calculation slots with > 228-byte and > 1000-byte formulas (segment / long child node)
//   PATCH        patch_script_steps inserting and replacing Tier-B steps in a FileMaker-written Flicks script:
//                untouched records and subtrees stay byte-identical
//   REFUSE       nonexistent step type, raw_step with an unknown id / name, undecoded options (custom value-list
//                sort, Replace with serial numbers, Open hidden, Keep in sorted order, folder paths), unknown
//                privilege set / menu set / data source
// After every write: [17, 1] k8 equals computeScriptCatalogHash over [17, 1, 7]; no entry is both put and deleted;
// the plan's edits applied puts-first-then-deletes (remote FMS order) read back the same scripts as the local
// candidate.
//
// Usage: node --no-warnings evals/design-scripts-tierb.mjs --out fixtures/runs/<id> [--consistency]
//   --consistency  also runs FMDeveloperTool --checkConsistency on each candidate when present
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree } from '../vendor/fmp12-reader/src/index.ts';
import { metadataTree, readSchema } from '../vendor/fmp12-reader/src/schema.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { planDesignEdits, planDesignTransaction } from '../src/native/design-write.ts';
import { mutateCatalog } from '../src/native/catalog-chunks.ts';
import { TIER_B_STEP_CATALOG, computeScriptCatalogHash } from '../src/native/design-script.ts';
import { encPathInt } from '../src/native/split.ts';
import { Report } from './lib/report.mjs';
import { checkConsistency } from './lib/s2-harness.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/design-scripts-tierb-scratch');
const runConsistency = argv.includes('--consistency');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);

const fixture = (rel) => readFileSync(join(REPO, rel));
const hex = (b) => (b ? Buffer.from(b).toString('hex') : undefined);
const norm = (f) => (typeof f === 'string' ? f.replace(/\s+/g, '') : f);
const same = (a, b) => typeof a === 'string' && norm(a) === norm(b);

// ---------------------------------------------------------------------------------------------------------------
// Helpers (same shape as evals/design-scripts-full.mjs)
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

function plan(label, buf, ops) {
  const p = planDesignTransaction(buf, snapshotOf(buf, label), ops, 'Admin');
  if (!p.ok) return { p, label };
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

function catalogMembers(tree) {
  return (tree.child(17, 1, 7)?.numbered() ?? []).map(([id, n]) => ({
    id,
    rawId: encPathInt(id),
    name: n.name ?? '',
    privateFlags: n.kv.get(241)?.length ? Buffer.from(n.kv.get(241)).readBigUInt64BE(0) : 0n,
  }));
}

function hashCheck(tree) {
  const stored = tree.child(17, 1)?.kv.get(8);
  const computed = computeScriptCatalogHash(catalogMembers(tree));
  return { ok: !!stored && computed.equals(Buffer.from(stored)), stored: hex(stored), computed: hex(computed) };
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
function nodeSig(n, skipKeys = []) {
  if (!n) return null;
  const kv = [...n.kv].filter(([k]) => !skipKeys.includes(k)).sort((a, b) => a[0] - b[0]).map(([k, v]) => `k${k}=${hex(v)}`);
  const seg = [...n.segments].sort((a, b) => a[0] - b[0]).map(([k, v]) => `s${k}=${hex(v)}`);
  const kl = n.kvLong.map((e) => `L${hex(e.key)}=${hex(e.data)}`).sort();
  const ch = [...n.children].map(([k, c]) => [String(k), nodeSig(c)]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return JSON.stringify([kv, seg, kl, ch]);
}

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

const scriptsSig = (schema) =>
  JSON.stringify(schema.scripts.map((s) => ({ id: s.id, name: s.name, steps: s.steps.map((x) => [x.stepId, x.enabled, x.params ?? null, x.text ?? null]) })));

function standardChecks(S, r, what) {
  report.check(S, `${what}: plan succeeds`, r.p.ok, { plan: planText(r) });
  if (!r.p.ok) return false;
  report.check(S, `${what}: [17, 1] k8 equals computeScriptCatalogHash`, hashCheck(r.tree).ok, hashCheck(r.tree));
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
const stepIdOf = (type) => TIER_B_STEP_CATALOG.get(type)?.stepId;

/**
 * Creates one script of `steps` (plus a helper script) and checks that it plans, that the step ids read back in
 * order and that each `expect(params, step, rec)` holds. Returns the read-back state.
 */
function scenario(S, label, buf, steps, expects, { contextOccurrenceId, extraOps = [], name = `W3 ${label}` } = {}) {
  const ops = [
    ...extraOps,
    { op: 'upsert_script', handle: 'w3', name, ...(contextOccurrenceId ? { contextOccurrenceId } : {}), steps },
  ];
  const r = plan(label, buf, ops);
  if (!standardChecks(S, r, `${label} (${steps.length} steps)`)) return undefined;
  const sc = scriptByName(r.schema, name);
  const recs = stepTable(r.tree, sc?.id);
  const expectIds = steps.map((s) => (s.type === 'raw_step' ? s.expectId : stepIdOf(s.type) ?? s.expectId));
  const got = sc?.steps.map((s) => s.stepId) ?? [];
  report.check(S, `${label}: every step reads back in order with its FileMaker step id`, JSON.stringify(got) === JSON.stringify(expectIds), { got, expectIds });
  for (const [i, desc, fn] of expects) {
    const st = sc?.steps[i];
    let ok = false;
    let err;
    try {
      ok = !!fn(st?.params ?? {}, st, recs[i]?.rec, r.tree.child(17, 5, sc?.id, 5, recs[i]?.inst));
    } catch (e) {
      err = e.message;
    }
    report.check(S, `${label} step ${i} (${steps[i].type}): ${desc}`, ok, { params: st?.params ?? null, rec: hex(recs[i]?.rec), err });
  }
  return { r, sc, recs };
}

const portal = fixture('fixtures/originals/PortalSec-schema.fmp12');
const flicks = fixture('fixtures/inputs/Flicks.fmp12');
const charts = fixture('fixtures/inputs/Charts.fmp12');
const P = 130; // PortalSec: Parents (table People: 1 ID, 2 ParentID, 3 Name, 4 Note); 131 Children
const HELPER = { op: 'upsert_script', handle: 'helper', name: 'W3 Helper', steps: [{ type: 'exit_script', resultFormula: 'Get ( ScriptParameter )' }] };

// ---------------------------------------------------------------------------------------------------------------
// FIXTURE: re-author FileMaker-written Tier-B steps and compare bytes
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'FIXTURE';
  // Sort Records on Charts: Congress::Liberal_Rank, Congress::Name ascending (no reorder-by-summary field).
  const before = readBack(charts);
  const orig = before.schema.scripts.flatMap((s) => stepTable(before.tree, s.id).map((x, i) => ({ s, x, step: s.steps[i] })))
    .find(({ step }) => step?.stepId === 39 && step.params?.sort?.length === 2 && step.params.sort.every((f) => f.order === 'ascending'));
  if (!orig) report.notAssessed(S, 'Charts Sort Records bytes', 'no two-field ascending Sort Records in Charts');
  else {
    const fields = orig.step.params.sort.map((f) => ({ occurrenceId: f.field.tableOccurrence.id, fieldId: f.field.field.id, order: 'asc' }));
    const r = plan('fixture-charts-sort', charts, [{ op: 'patch_script_steps', scriptId: orig.s.id, patches: [{ action: 'insert', atIndex: 0, steps: [{ type: 'sort_records', noDialog: true, fields }] }] }]);
    if (standardChecks(S, r, 'Charts sort_records')) {
      const rec = stepTable(r.tree, orig.s.id)[0];
      const k10 = r.tree.child(17, 5, orig.s.id, 5, rec.inst)?.kv.get(10);
      const fk10 = before.tree.child(17, 5, orig.s.id, 5, orig.x.inst)?.kv.get(10);
      report.check(S, 'sort_records key 10 equals the FileMaker-written sort order byte for byte', !!k10 && hex(k10) === hex(fk10), { ours: hex(k10), filemaker: hex(fk10) });
      report.check(S, 'sort_records record bytes 6-27 equal the FileMaker-written step', rec.rec.subarray(6).equals(orig.x.rec.subarray(6)), { ours: hex(rec.rec), filemaker: hex(orig.x.rec) });
      report.check(S, 'sort_records decodes (no dialog, restore, two ascending fields)', JSON.stringify(r.schema.scripts.find((s) => s.id === orig.s.id).steps[0].params) === JSON.stringify(orig.step.params), {
        ours: r.schema.scripts.find((s) => s.id === orig.s.id).steps[0].params,
      });
    }
  }

  // Set Web Viewer [Go to URL] and Perform JavaScript in Web Viewer on Flicks.
  const fb = readBack(flicks);
  const findStep = (id) => fb.schema.scripts.flatMap((s) => stepTable(fb.tree, s.id).map((x, i) => ({ s, x, step: s.steps[i] }))).find(({ step }) => step?.stepId === id);
  const wv = findStep(146);
  const js = findStep(175);
  if (!wv || !js) report.notAssessed(S, 'Flicks web viewer steps', 'Flicks has no Set Web Viewer / Perform JavaScript step');
  else {
    const steps = [
      { type: 'set_web_viewer', objectNameFormula: wv.step.params.objectName, action: 'setUrl', urlFormula: wv.step.params.viewerUrl },
      { type: 'perform_javascript_in_web_viewer', objectNameFormula: js.step.params.objectName, functionNameFormula: js.step.params.functionName, parameters: js.step.params.jsParameters },
    ];
    const r = plan('fixture-flicks-webviewer', flicks, [{ op: 'patch_script_steps', scriptId: wv.s.id, patches: [{ action: 'insert', atIndex: 0, steps }] }]);
    if (standardChecks(S, r, 'Flicks set_web_viewer + perform_javascript_in_web_viewer')) {
      const recs = stepTable(r.tree, wv.s.id);
      for (const [i, o, what] of [[0, wv, 'Set Web Viewer'], [1, js, 'Perform JavaScript in Web Viewer']]) {
        const ours = r.tree.child(17, 5, wv.s.id, 5, recs[i].inst);
        const theirs = fb.tree.child(17, 5, o.s.id, 5, o.x.inst);
        report.check(S, `${what}: record bytes 6-27 equal FileMaker's`, recs[i].rec.subarray(6).equals(o.x.rec.subarray(6)), { ours: hex(recs[i].rec), filemaker: hex(o.x.rec) });
        report.check(S, `${what}: parameter subtree (slots, k3, compiled calculations) equals FileMaker's apart from the k216 UUID`, nodeSig(ours, [216]) === nodeSig(theirs, [216]), {
          ours: nodeSig(ours, [216]),
          filemaker: nodeSig(theirs, [216]),
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// RECORDS
// ---------------------------------------------------------------------------------------------------------------
scenario('RECORDS', 'records', portal, [
  { type: 'sort_records', noDialog: true, fields: [{ occurrenceId: P, fieldId: 3, order: 'asc' }, { occurrenceId: 131, fieldId: 1, order: 'desc' }] },
  { type: 'sort_records' },
  { type: 'sort_records_by_field', occurrenceId: P, fieldId: 3, order: 'desc' },
  { type: 'replace_field_contents', occurrenceId: P, fieldId: 4, mode: 'calculation', calculationFormula: 'Parents::Name & "!"', noDialog: true },
  { type: 'replace_field_contents', occurrenceId: P, fieldId: 4, mode: 'current' },
  { type: 'relookup_field_contents', occurrenceId: P, fieldId: 2, noDialog: true },
  { type: 'set_next_serial_value', occurrenceId: P, fieldId: 1, valueFormula: '1000' },
  { type: 'truncate_table', tableId: 130, noDialog: true },
  { type: 'truncate_table', occurrenceId: 131 },
  { type: 'copy_record' },
  { type: 'copy_all_records' },
  { type: 'flush_cache_to_disk' },
], [
  [0, 'sort order: no dialog, restore, Parents::Name asc, Children::ID desc', (p) => p.noDialog === true && p.restore === true && p.sort?.length === 2 && p.sort[0].field.tableOccurrence.id === P && p.sort[0].field.field.id === 3 && p.sort[0].order === 'ascending' && p.sort[1].field.tableOccurrence.id === 131 && p.sort[1].order === 'descending'],
  [1, 'no sort order: no restore', (p) => !p.restore && !p.sort && p.noDialog === false],
  [2, 'field and descending order', (p) => p.sort?.[0]?.field.field.id === 3 && p.sort[0].order === 'descending'],
  [3, 'target, calculation and no dialog', (p) => p.field?.field.id === 4 && same(p.calculation, 'Parents::Name & "!"') && p.noDialog === true],
  [4, 'target, no calculation (current contents, choice 1)', (p, s, rec) => p.field?.field.id === 4 && p.calculation === undefined && rec.readUInt16BE(22) === 1],
  [5, 'field target in the record and no dialog bit', (p, s, rec) => rec[13] === 1 && rec[14] === 2 && (rec[27] & 0x80) !== 0],
  [6, 'target and value', (p) => p.field?.field.id === 1 && p.calculation === '1000'],
  [7, 'base table 130 and no dialog', (p) => p.table?.id === 130 && p.noDialog === true],
  [8, 'occurrence resolves to its base table', (p) => p.table?.id === 130],
]);

// ---------------------------------------------------------------------------------------------------------------
// TRANSACTION
// ---------------------------------------------------------------------------------------------------------------
scenario('TRANSACTION', 'transactions', portal, [
  { type: 'set_revert_transaction_on_error', on: true },
  { type: 'open_transaction', skipValidation: true, skipAutoEnter: true },
  { type: 'set_field', occurrenceId: P, fieldId: 3, valueFormula: '"T"', expectId: 76 },
  { type: 'revert_transaction' },
  { type: 'revert_transaction', conditionFormula: 'Get ( LastError ) ≠ 0', errorCodeFormula: '5001', errorMessageFormula: '"custom"' },
  { type: 'commit_transaction' },
  { type: 'open_transaction' },
  { type: 'set_revert_transaction_on_error', on: false },
], [
  [0, 'byte 25 on (0x03); reader keeps it undecoded', (p, s, rec) => rec[25] === 0x03 && p.undecodedOptions?.includes('On/Off')],
  [1, 'skip validation and skip auto-enter', (p) => p.skipValidation === true && p.skipAutoEnter === true],
  [3, 'plain revert has no options', (p, s) => !s.params || (!p.undecodedOptions && !p.slots)],
  [4, 'condition / error code bits and slots 128-130 hold the formulas', (p, s, rec) => (rec[26] & 0x03) === 0x03 && same(p.slots?.[128], 'Get ( LastError ) ≠ 0') && p.slots?.[129] === '5001' && p.slots?.[130] === '"custom"'],
  [6, 'no skip flags', (p) => !p.skipValidation && !p.skipAutoEnter],
  [7, 'byte 25 off (0x01)', (p, s, rec) => rec[25] === 0x01],
], { contextOccurrenceId: P });

// ---------------------------------------------------------------------------------------------------------------
// FIND
// ---------------------------------------------------------------------------------------------------------------
scenario('FIND', 'find', portal, [
  { type: 'perform_quick_find', searchFormula: '"Smith"' },
  { type: 'find_matching_records', occurrenceId: P, fieldId: 3, mode: 'constrain' },
  { type: 'modify_last_find' },
  { type: 'perform_find_replace', noDialog: false },
  { type: 'set_selection', occurrenceId: P, fieldId: 4, startFormula: '1', endFormula: 'Length ( Parents::Note )' },
  { type: 'set_selection', startFormula: '2' },
  { type: 'go_to_next_field' },
  { type: 'go_to_previous_field' },
], [
  [0, 'search formula', (p) => p.calculation === '"Smith"'],
  [1, 'field and constrain choice', (p, s, rec) => rec.readUInt16BE(22) === 2 && rec[14] === 3],
  [4, 'field, start and end', (p) => p.field?.field.id === 4 && p.selectionStart === '1' && same(p.selectionEnd, 'Length ( Parents::Note )')],
  [5, 'active field, start only', (p) => !p.field && p.selectionStart === '2' && p.selectionEnd === undefined],
], { contextOccurrenceId: P });

// ---------------------------------------------------------------------------------------------------------------
// WEB (Flicks: has external data sources)
// ---------------------------------------------------------------------------------------------------------------
scenario('WEB', 'web', flicks, [
  { type: 'execute_data_api', targetVariable: '$result', requestFormula: '"{}"' },
  { type: 'execute_data_api', target: { occurrenceId: 136, fieldId: 3 }, requestFormula: '$req', select: true },
  { type: 'execute_sql', dataSourceId: 1, sqlFormula: '"SELECT 1"', noDialog: true },
  { type: 'open_url', urlFormula: '"https://example.invalid"', noDialog: true },
  { type: 'set_web_viewer', objectNameFormula: '"wv"', action: 'reset' },
  { type: 'set_web_viewer', objectNameFormula: '"wv"', action: 'reload' },
  { type: 'set_web_viewer', objectNameFormula: '"wv"', action: 'goBack' },
  { type: 'set_web_viewer', objectNameFormula: '"wv"', action: 'goForward' },
  { type: 'set_web_viewer', objectNameFormula: '"wv"', action: 'setUrl', urlFormula: '"https://example.invalid/2"' },
  { type: 'perform_javascript_in_web_viewer', objectNameFormula: '"wv"', functionNameFormula: '"f"', parameters: ['1', '"two"', '$three'] },
  { type: 'perform_javascript_in_web_viewer', objectNameFormula: '"wv"', functionNameFormula: '"noArgs"' },
  { type: 'flush_web_viewer_cookies' },
], [
  [0, 'variable target and request (slot 128)', (p) => p.variable === '$result' && p.slots?.[128] === '"{}"'],
  [1, 'field target, select bit', (p, s, rec) => rec[14] === 3 && (rec[26] & 0x10) !== 0 && p.slots?.[128] === '$req'],
  [2, 'SQL formula and data source key 32', (p, s, rec, node) => p.calculation === '"SELECT 1"' && hex(node?.kv.get(32)) === '0101'],
  [3, 'URL and no dialog bit', (p, s, rec) => p.calculation === '"https://example.invalid"' && (rec[27] & 0x80) !== 0],
  [4, 'Reset: choice 1, object name', (p, s, rec) => rec.readUInt16BE(22) === 1 && p.objectName === '"wv"'],
  [7, 'Go Forward: choice 4', (p, s, rec) => rec.readUInt16BE(22) === 4],
  [8, 'Go to URL decodes', (p) => p.viewerAction === 'Go to URL' && p.viewerUrl === '"https://example.invalid/2"'],
  [9, 'function and three parameters', (p) => p.functionName === '"f"' && JSON.stringify(p.jsParameters) === JSON.stringify(['1', '"two"', '$three'])],
  [10, 'no parameters: count 0', (p) => p.functionName === '"noArgs"' && JSON.stringify(p.jsParameters) === '[]'],
]);

// ---------------------------------------------------------------------------------------------------------------
// FILES
// ---------------------------------------------------------------------------------------------------------------
scenario('FILES', 'files', flicks, [
  { type: 'save_records_as_pdf', path: '$pdfPath', append: true, createFolders: true, noDialog: true },
  { type: 'save_records_as_excel', path: 'file:export.xlsx', noDialog: true },
  { type: 'export_field_contents', occurrenceId: 136, fieldId: 3, path: '$out', createFolders: true },
  { type: 'save_a_copy_as', path: '$copy', mode: 'clone' },
  { type: 'save_a_copy_as_xml', pathFormula: '$xml' },
  { type: 'open_file', dataSourceId: 2 },
  { type: 'close_file', dataSourceId: 2 },
  { type: 'close_file', current: true },
  { type: 'get_folder_path', targetVariable: '$folder', titleFormula: '"Pick"' },
  { type: 'get_file_exists', path: '$f', targetVariable: '$exists' },
  { type: 'get_file_size', path: '$f', targetVariable: '$size' },
  { type: 'create_data_file', path: '$f', createFolders: true },
  { type: 'open_data_file', path: '$f', targetVariable: '$fileId' },
  { type: 'write_to_data_file', fileIdFormula: '$fileId', dataVariable: '$data', utf8: true, appendLineFeed: true },
  { type: 'read_from_data_file', fileIdFormula: '$fileId', targetVariable: '$read', amountFormula: '100', readAs: 'bytes' },
  { type: 'get_data_file_position', fileIdFormula: '$fileId', targetVariable: '$pos' },
  { type: 'set_data_file_position', fileIdFormula: '$fileId', positionFormula: '0' },
  { type: 'close_data_file', fileIdFormula: '$fileId' },
  { type: 'rename_file', path: '$f', newNameFormula: '"renamed.txt"' },
  { type: 'delete_file', path: '$f' },
], [
  [0, 'path, append, create folders, no dialog', (p) => JSON.stringify(p.filePaths) === '["$pdfPath"]' && p.appendPdf === true && p.createFolders === true && p.noDialog === true],
  [1, 'kind:name path list entry', (p, s, rec, node) => node?.child(128)?.kv.get(130) && (rec[27] & 0x80) !== 0],
  [2, 'field, path and create folders', (p) => p.field?.field.id === 3 && JSON.stringify(p.filePaths) === '["$out"]' && p.createFolders === true],
  [3, 'clone', (p) => p.copyKind === 'clone' && JSON.stringify(p.filePaths) === '["$copy"]'],
  [5, 'Open File names data source 2', (p) => p.dataSource?.id === 2],
  [6, 'Close File names data source 2', (p) => p.dataSource?.id === 2],
  [7, 'Close File current: no data source', (p) => !p.dataSource],
  [9, 'path and variable target', (p) => JSON.stringify(p.filePaths) === '["$f"]' && p.variable === '$exists'],
  [11, 'create folders', (p) => p.createFolders === true && JSON.stringify(p.filePaths) === '["$f"]'],
  [12, 'Open Data File target', (p) => p.variable === '$fileId'],
  [13, 'file ID, UTF-8, line feed, data variable', (p) => p.fileId === '$fileId' && p.encoding === 'utf-8' && p.appendLineFeed === true && p.variable === '$data'],
  [14, 'file ID, bytes, amount, target', (p) => p.fileId === '$fileId' && p.encoding === 'bytes' && p.amount === '100' && p.variable === '$read'],
  [15, 'position target', (p) => p.variable === '$pos' && p.fileId === '$fileId'],
  [16, 'set position', (p) => p.calculation === '0' && p.fileId === '$fileId'],
  [17, 'close', (p) => p.fileId === '$fileId'],
  [18, 'rename: path and new name', (p) => p.newName === '"renamed.txt"' && JSON.stringify(p.filePaths) === '["$f"]'],
  [19, 'delete: path', (p) => JSON.stringify(p.filePaths) === '["$f"]'],
]);

// ---------------------------------------------------------------------------------------------------------------
// INSERT
// ---------------------------------------------------------------------------------------------------------------
scenario('INSERT', 'insert', portal, [
  { type: 'insert_text', occurrenceId: P, fieldId: 4, text: 'hello "world"', select: true },
  { type: 'insert_calculated_result', occurrenceId: P, fieldId: 4, valueFormula: 'Parents::Name & " x"' },
  { type: 'insert_current_date', occurrenceId: P, fieldId: 4, select: true },
  { type: 'insert_current_time' },
  { type: 'insert_current_user_name', select: true },
  { type: 'insert_file', occurrenceId: P, fieldId: 4 },
  { type: 'insert_picture', occurrenceId: P, fieldId: 4 },
  { type: 'insert_pdf' },
  { type: 'undo_redo', mode: 'redo' },
  { type: 'cut', occurrenceId: P, fieldId: 3, select: true },
  { type: 'copy' },
  { type: 'paste', occurrenceId: P, fieldId: 4 },
  { type: 'clear', select: true },
  { type: 'select_all' },
], [
  [0, 'field and text', (p) => p.field?.field.id === 4 && p.text === 'hello "world"'],
  [1, 'field and value, select by default', (p, s, rec) => p.field?.field.id === 4 && same(p.calculation, 'Parents::Name & " x"') && (rec[26] & 0x10) !== 0],
  [2, 'select entire contents', (p, s, rec) => p.selectEntireContents === true && rec[14] === 4],
  [4, 'select entire contents', (p) => p.selectEntireContents === true],
  [8, 'redo', (p) => p.undo === 'redo'],
  [9, 'cut: field target', (p) => p.field?.field.id === 3],
  [11, 'paste: field target', (p) => p.field?.field.id === 4],
], { contextOccurrenceId: P });

// ---------------------------------------------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------------------------------------------
scenario('UI', 'ui', portal, [
  { type: 'move_resize_window', current: true, heightFormula: '400', widthFormula: '600', topFormula: '10', leftFormula: '20' },
  { type: 'move_resize_window', nameFormula: '"Main"', widthFormula: '800' },
  { type: 'arrange_all_windows', mode: 'cascade' },
  { type: 'scroll_window', mode: 'toSelection' },
  { type: 'view_as', mode: 'table' },
  { type: 'show_hide_toolbars', mode: 'hide', lock: true },
  { type: 'show_hide_menubar', mode: 'toggle' },
  { type: 'allow_formatting_bar', on: false },
  { type: 'set_zoom_level', level: 150, lock: true },
  { type: 'set_zoom_level', level: 'out' },
  { type: 'set_layout_object_animation', on: true },
  { type: 'install_menu_set', menuSetId: 1, useAsDefault: true },
  { type: 'install_ontimer_script', scriptId: '$helper', parameterFormula: '"tick"', intervalFormula: '5' },
  { type: 'install_ontimer_script' },
  { type: 'print_setup', noDialog: true },
  { type: 'print', noDialog: true },
  { type: 'send_mail', toFormula: '"a@example.invalid"', subjectFormula: '"S"', messageFormula: '"M"', noDialog: true },
  { type: 'set_error_logging', on: true, customDebugInfoFormula: 'Get ( ScriptName )' },
  { type: 'set_session_identifier', identifierFormula: '"session"' },
  { type: 'perform_script_on_server_with_callback', scriptId: '$helper', parameterFormula: '1' },
  { type: 'exit_application' },
], [
  [0, 'bounds, current window', (p) => p.calculation === undefined && p.bounds?.height === '400' && p.bounds.width === '600' && p.bounds.top === '10' && p.bounds.left === '20'],
  [1, 'window name and width', (p) => p.calculation === '"Main"' && p.bounds?.width === '800'],
  [3, 'to selection', (p) => p.scroll === 'to selection'],
  [4, 'table', (p) => p.view === 'table'],
  [5, 'hide + lock', (p) => p.showHide === 'hide' && p.lock === true],
  [6, 'toggle', (p) => p.showHide === 'toggle' && !p.lock],
  [8, '150% + lock', (p) => p.zoom === 150 && p.lock === true],
  [9, 'zoom out', (p) => p.zoom === 'out'],
  [11, 'standard menus, file default', (p) => p.menuSet?.id === 1 && p.fileDefault === true],
  [12, 'script, parameter, interval', (p, s, rec) => p.script?.name === 'W3 Helper' && p.parameter === '"tick"' && p.calculation === '5'],
  [13, 'cancel timer: no script', (p) => !p.script],
  [16, 'mail to / subject / message and no dialog', (p) => p.mail?.to === '"a@example.invalid"' && p.mail.subject === '"S"' && p.mail.message === '"M"' && p.noDialog === true],
  [17, 'on and debug info slot', (p, s, rec) => rec[25] === 0x03 && same(p.slots?.[128], 'Get ( ScriptName )')],
  [19, 'script reference in the record', (p, s, rec) => rec[6] === 2],
], { extraOps: [HELPER] });

// ---------------------------------------------------------------------------------------------------------------
// ACCOUNTS
// ---------------------------------------------------------------------------------------------------------------
scenario('ACCOUNTS', 'accounts', portal, [
  { type: 'add_account', accountNameFormula: '"newuser"', passwordFormula: '$pw', privilegeSetId: 2, expirePassword: true },
  { type: 'delete_account', accountNameFormula: '"newuser"', noDialog: true },
  { type: 'reset_account_password', accountNameFormula: '"newuser"', passwordFormula: '$pw', expirePassword: true },
  { type: 'enable_account', accountNameFormula: '"newuser"', activate: true },
  { type: 'enable_account', accountNameFormula: '"newuser"', activate: false },
  { type: 're_login', accountNameFormula: '"newuser"', passwordFormula: '$pw', noDialog: true },
  { type: 'change_password', oldPasswordFormula: '$old', newPasswordFormula: '$new', noDialog: true },
], [
  [0, 'privilege set 2 in the record, name / password slots', (p, s, rec) => rec[6] === 2 && rec[8] === 2 && same(p.slots?.[128], '"newuser"') && p.slots?.[129] === '$pw'],
  [1, 'account name', (p) => p.accountName === '"newuser"'],
  [2, 'account, password, expire', (p) => p.accountName === '"newuser"' && p.password === '$pw' && p.expirePassword === true],
  [3, 'activate', (p) => p.activate === true],
  [4, 'deactivate', (p) => p.activate === false],
  [5, 'account, password, no dialog', (p) => p.accountName === '"newuser"' && p.password === '$pw' && p.noDialog === true],
  [6, 'old / new password slots', (p) => p.slots?.[128] === '$old' && p.slots?.[129] === '$new'],
]);

// ---------------------------------------------------------------------------------------------------------------
// AI & misc
// ---------------------------------------------------------------------------------------------------------------
scenario('AI', 'ai', portal, [
  { type: 'configure_ai_account', accountNameFormula: '"ai"', apiKeyFormula: '$key' },
  { type: 'insert_embedding', targetVariable: '$vec', accountNameFormula: '"ai"', modelFormula: '"text-embedding-3-small"', inputFormula: 'Parents::Note' },
  { type: 'insert_embedding_in_found_set', occurrenceId: P, fieldId: 4, accountNameFormula: '"ai"', modelFormula: '"m"', sourceField: { occurrenceId: P, fieldId: 3 } },
  { type: 'set_ai_call_logging', on: true },
  { type: 'perform_semantic_find', occurrenceId: P, fieldId: 4, accountNameFormula: '"ai"', modelFormula: '"m"', inputFormula: '"query"', returnCountFormula: '5', condition: 'greaterThanOrEqualTo', thresholdFormula: '.8', recordSet: 'currentFoundSet' },
  { type: 'perform_semantic_find', occurrenceId: P, fieldId: 4, accountNameFormula: '"ai"', queryBy: 'vectorData', vectorFormula: '$vec' },
  { type: 'perform_rag_action', targetVariable: '$rag', ragAccountNameFormula: '"rag"', spaceIdFormula: '"space"', action: 'addData', dataSource: 'fromContainer', tokensPerChunkFormula: '200' },
  { type: 'generate_response_from_model', targetVariable: '$answer', accountNameFormula: '"ai"', modelFormula: '"m"', promptFormula: '"hi"', instructionsFormula: '"be brief"', messagesVariable: '$msgs', historyVariable: '$hist', historyCountFormula: '10' },
  { type: 'perform_find_by_natural_language', accountNameFormula: '"ai"', modelFormula: '"m"', promptFormula: '"people named Smith"', templateNameFormula: '"t"' },
  { type: 'configure_prompt_template', templateNameFormula: '"t"', sqlPromptFormula: '"sql"', naturalLanguagePromptFormula: '"nl"', requestType: 'sqlQuery' },
  { type: 'go_to_list_of_records' },
  { type: 'trigger_claris_connect_flow' },
  { type: 'send_event', textFormula: '"open"' },
  { type: 'perform_applescript', textFormula: '"beep"' },
  { type: 'speak', textFormula: '"hello"' },
], [
  [0, 'account and API key', (p) => p.ai?.accountName === '"ai"' && p.ai.apiKey === '$key'],
  [1, 'variable target, account, model, input', (p) => p.variable === '$vec' && p.ai?.model === '"text-embedding-3-small"' && same(p.ai.input, 'Parents::Note')],
  [2, 'target field and source field', (p) => p.field?.field.id === 4 && p.ai?.sourceField?.field.id === 3 && p.ai.sourceField.tableOccurrence.id === P],
  [3, 'on', (p, s, rec) => rec[25] === 0x03],
  [4, 'natural language query, count, condition, threshold, record set', (p) => p.ai?.input === '"query"' && p.ai.returnCount === '5' && p.ai.condition === 'greater than or equal to' && Number(p.ai.threshold) === 0.8 && p.ai.recordSet === 'current found set' && p.ai.queryBy === 'natural language'],
  [5, 'vector query', (p) => p.ai?.queryBy === 'vector data' && p.ai.vector === '$vec'],
  [6, 'RAG account, space, action, data source, tokens, target', (p) => p.ai?.ragAccountName === '"rag"' && p.ai.spaceId === '"space"' && p.ai.ragAction === 'add data' && p.ai.dataSource === 'from container' && p.ai.tokensPerChunk === '200' && p.variable === '$rag'],
  [7, 'response, prompt, instructions, message variables, count', (p) => p.variable === '$answer' && p.ai?.input === '"hi"' && p.ai.instructions === '"be brief"' && p.ai.messagesVariable === '$msgs' && p.ai.historyVariable === '$hist' && p.ai.historyCount === '10'],
  [8, 'prompt and template', (p) => p.ai?.prompt === '"people named Smith"' && p.ai.templateName === '"t"'],
  [9, 'template, prompts, request type', (p) => p.ai?.templateName === '"t"' && p.ai.sqlPrompt === '"sql"' && p.ai.naturalLanguagePrompt === '"nl"' && p.ai.requestType === 'SQL query'],
  [12, 'event text in slot 128', (p) => p.slots?.[128] === '"open"'],
  [14, 'speak text in slot 128', (p) => p.slots?.[128] === '"hello"'],
], { contextOccurrenceId: P });

// ---------------------------------------------------------------------------------------------------------------
// SIMPLE + raw_step
// ---------------------------------------------------------------------------------------------------------------
{
  const simpleTypes = [...TIER_B_STEP_CATALOG].filter(([, v]) => v.evidence === 'simple').map(([t]) => t);
  const steps = [
    ...simpleTypes.map((type) => ({ type })),
    { type: 'raw_step', stepName: 'Open Manage Database', expectId: 38 },
    { type: 'raw_step', stepId: 84, choice: 2, expectId: 84 },
    { type: 'raw_step', stepId: 64, slots: { 128: '"svc"', 129: '"topic"' }, textSlots: { 131: 'note' }, noDialog: true, expectId: 64 },
    { type: 'open_manage_database', disabled: true },
  ];
  const last = steps.length - 1;
  const res = scenario('SIMPLE', 'simple', portal, steps, [
    [simpleTypes.length + 1, 'raw choice 2', (p, s, rec) => rec.readUInt16BE(22) === 2],
    [simpleTypes.length + 2, 'raw slots and text slot', (p, s, rec, node) => p.slots?.[128] === '"svc"' && p.slots?.[129] === '"topic"' && !!node?.child(131) && (rec[27] & 0x80) !== 0],
    [last, 'disabled step is stored negated', (p, s, rec) => s.enabled === false && rec.readUInt16BE(20) === 0x10000 - 38],
  ]);
  report.check('SIMPLE', `${simpleTypes.length} catalog-driven simple step types are listed`, simpleTypes.length >= 35, { simpleTypes });
  void res;
}

// ---------------------------------------------------------------------------------------------------------------
// LONG formulas in Tier-B slots
// ---------------------------------------------------------------------------------------------------------------
{
  const LONG = `"${'u'.repeat(300)}" & Parents::Name`;
  const VERY_LONG = `"${'v'.repeat(1500)}" & Get ( ScriptName )`;
  const res = scenario('LONG', 'long', portal, [
    { type: 'open_url', urlFormula: LONG },
    { type: 'perform_javascript_in_web_viewer', objectNameFormula: '"wv"', functionNameFormula: '"f"', parameters: [VERY_LONG, LONG] },
    { type: 'revert_transaction', conditionFormula: VERY_LONG },
  ], [
    [0, '> 228-byte URL formula reads back', (p) => same(p.calculation, LONG)],
    [1, '> 1000-byte and > 228-byte JavaScript parameters read back', (p) => same(p.jsParameters?.[0], VERY_LONG) && same(p.jsParameters?.[1], LONG)],
    [2, '> 1000-byte condition reads back', (p) => same(p.slots?.[128], VERY_LONG)],
  ], { contextOccurrenceId: P });
  if (res) {
    const node = res.r.tree.child(17, 5, res.sc.id, 5, res.recs[1].inst, 138, 5);
    report.check('LONG', '> 1000-byte parameter is stored as a long child node', !!node?.child(5)?.kv.get(0) && !node?.kv.get(5), {});
  }
}

// ---------------------------------------------------------------------------------------------------------------
// PATCH a FileMaker-written Flicks script with Tier-B steps
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'PATCH';
  const before = readBack(flicks);
  const target = [...before.schema.scripts].sort((a, b) => b.steps.length - a.steps.length)[0];
  const sid = target.id;
  const orig = stepTable(before.tree, sid);
  const sig = (tree, inst) => nodeSig(tree.child(17, 5, sid, 5, inst));
  const patches = [
    { action: 'insert', atIndex: 0, steps: [{ type: 'open_transaction' }, { type: 'sort_records', fields: [{ occurrenceId: 136, fieldId: 11 }] }, { type: 'open_url', urlFormula: '"https://example.invalid"' }] },
    { action: 'replace', index: 6, step: { type: 'set_web_viewer', objectNameFormula: '"wv"', action: 'reload' } },
    { action: 'insert', atIndex: orig.length + 3, steps: [{ type: 'commit_transaction' }, { type: 'flush_web_viewer_cookies' }] },
  ];
  const r = plan('patch-flicks-tierb', flicks, [{ op: 'patch_script_steps', scriptId: sid, patches }]);
  if (standardChecks(S, r, `patch Flicks script ${sid} (${orig.length} steps)`)) {
    const after = stepTable(r.tree, sid);
    // Original index i lands at i + 3; original step 3 (now index 6) was replaced.
    const keep = orig.map((o, i) => ({ o, i, at: i + 3 })).filter(({ i }) => i !== 3);
    const recDiff = keep.filter(({ o, at }) => !after[at]?.rec.equals(o.rec)).map(({ i }) => i);
    const treeDiff = keep.filter(({ o, at }) => sig(r.tree, after[at]?.inst) !== sig(before.tree, o.inst)).map(({ i }) => i);
    report.check(S, `step count ${orig.length} -> ${orig.length + 5}`, after.length === orig.length + 5, { after: after.length });
    report.check(S, `${keep.length} untouched records are byte-identical`, recDiff.length === 0, { recDiff: recDiff.slice(0, 10) });
    report.check(S, 'untouched [17, 5, S, 5, inst] subtrees are byte-identical', treeDiff.length === 0, { treeDiff: treeDiff.slice(0, 10) });
    report.check(S, 'the replaced step\'s subtree is removed', !r.tree.child(17, 5, sid, 5, orig[3].inst), { inst: orig[3].inst });
    const sc = r.schema.scripts.find((s) => s.id === sid);
    const ids = sc.steps.map((s) => s.stepId);
    report.check(S, 'inserted / replacing Tier-B steps read back', ids[0] === 205 && ids[1] === 39 && ids[2] === 111 && ids[6] === 146 && ids[orig.length + 3] === 206 && ids[orig.length + 4] === 237 && sc.steps[1].params?.sort?.[0]?.field.field.id === 11, {
      head: ids.slice(0, 8), tail: ids.slice(-3),
    });
    const others = before.schema.scripts.filter((s) => s.id !== sid);
    report.check(S, 'every other script is unchanged', others.every((o) => nodeSig(before.tree.child(17, 5, o.id)) === nodeSig(r.tree.child(17, 5, o.id))), {});
  }
}

// ---------------------------------------------------------------------------------------------------------------
// REFUSE
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'REFUSE';
  const refuse = (name, buf, steps, code, category) => {
    const p = planDesignTransaction(buf, snapshotOf(buf, name), [{ op: 'upsert_script', name: 'Bad', steps }], 'Admin');
    report.check(S, `${name} -> ${category}/${code}`, !p.ok && p.code === code && p.category === category, { got: p.ok ? 'ok' : `${p.category}/${p.code}: ${p.message}` });
  };
  refuse('nonexistent step type', portal, [{ type: 'nonexistent_step_xyz' }], 'unsupported-script-step', 'unsupported');
  refuse('raw_step with an unknown id', portal, [{ type: 'raw_step', stepId: 9999 }], 'unsupported-script-step', 'unsupported');
  refuse('raw_step with an unknown name', portal, [{ type: 'raw_step', stepName: 'Make Coffee' }], 'unsupported-script-step', 'unsupported');
  refuse('custom value-list sort order', portal, [{ type: 'sort_records', fields: [{ occurrenceId: P, fieldId: 3, order: 'valueList', valueListId: 1 }] }], 'unsupported-script-step-option-encoding', 'unsupported');
  refuse('keep records in sorted order', portal, [{ type: 'sort_records', keepInSortedOrder: true }], 'unsupported-script-step-option-encoding', 'unsupported');
  refuse('replace with serial numbers', portal, [{ type: 'replace_field_contents', occurrenceId: P, fieldId: 4, mode: 'serial' }], 'unsupported-script-step-option-encoding', 'unsupported');
  refuse('open file hidden', flicks, [{ type: 'open_file', dataSourceId: 2, hidden: true }], 'unsupported-script-step-option-encoding', 'unsupported');
  refuse('path with a folder', portal, [{ type: 'delete_file', path: 'file:docs/x.txt' }], 'unsupported-file-path-folder', 'unsupported');
  refuse('unknown privilege set', portal, [{ type: 'add_account', accountNameFormula: '"x"', passwordFormula: '"y"', privilegeSetId: 999 }], 'unknown-privilege-set', 'validation-error');
  refuse('unknown menu set', portal, [{ type: 'install_menu_set', menuSetId: 999 }], 'unknown-menu-set', 'validation-error');
  refuse('unknown data source', portal, [{ type: 'open_file', dataSourceId: 5 }], 'unknown-data-source', 'validation-error');
  refuse('bad set_web_viewer action', portal, [{ type: 'set_web_viewer', objectNameFormula: '"wv"', action: 'explode' }], 'invalid-script-step-option', 'validation-error');
  refuse('result target missing', portal, [{ type: 'get_file_exists', path: '$f' }], 'invalid-script-step-option', 'validation-error');
}

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const c of summary.checks) console.log(`${c.result} [${c.scenario}] ${c.check}${c.result === 'FAIL' ? ` ${JSON.stringify({ ...c, scenario: undefined, check: undefined, result: undefined, exchanges: undefined }).slice(0, 600)}` : ''}`);
console.log(JSON.stringify(summary.scenarios, null, 1));
process.exit(report.failed ? 1 : 0);
