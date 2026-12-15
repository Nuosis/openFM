#!/usr/bin/env node
// Wave 1B offline eval: non-calc schema, relationship-graph, table and value-list design writers.
// Drives planDesignTransaction (mutateCatalog + reader readback) over copies of fixture .fmp12 files and checks every
// op registered by src/native/design-schema-ext.ts and src/native/design-valuelist.ts through readSchema().
//
// Usage: node --no-warnings evals/design-schema-vl.mjs [--out <dir>]
// Exit code 0 when every scenario passes; failures are listed with the plan result that caused them.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree, readRecords } from '../vendor/fmp12-reader/src/index.ts';
import { metadataTree, readSchema } from '../vendor/fmp12-reader/src/schema.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { planDesignEdits, planDesignTransaction } from '../src/native/design-write.ts';
import { mutateCatalog } from '../src/native/catalog-chunks.ts';
import '../src/native/design-calc.ts';
import '../src/native/design-script.ts';
import '../src/native/design-layout.ts';
import '../src/native/design-schema-ext.ts';
import '../src/native/design-valuelist.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const args = process.argv.slice(2);
const outDir = args.includes('--out') ? resolve(args[args.indexOf('--out') + 1]) : undefined;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
}

function fixture(rel) {
  return readFileSync(join(REPO, rel));
}

function snapshotOf(buf, label) {
  const db = new FmpDatabase(bufferSource(buf));
  const root = buildTree(db.file, () => true);
  const cat = buildCatalog(db.schema, 'MDY', new Map());
  const pres = Presentation.fromTree(root, db.schema, cat);
  return {
    db,
    snap: {
      database: label,
      generation: { seq: 1, mtimeMs: 0, size: buf.length, inode: 0, openedAt: '' },
      catalog: () => cat,
      presentation: () => pres,
      designSchema: () => db.schema,
    },
  };
}

/** Plans ops against `buf`; returns { plan, buf, schema, tree } (candidate state when ok). */
function run(label, buf, ops) {
  const { snap } = snapshotOf(buf, label);
  const plan = planDesignTransaction(buf, snap, ops, 'Admin');
  if (!plan.ok) return { plan, buf, schema: undefined, tree: undefined };
  const db = new FmpDatabase(bufferSource(plan.candidate));
  if (outDir) writeFileSync(join(outDir, `${label}.fmp12`), plan.candidate);
  return { plan, buf: plan.candidate, schema: readSchema(db.file), tree: metadataTree(db.file), db };
}

function expectOk(name, r) {
  check(`${name}: plan ok`, r.plan.ok, r.plan.ok ? '' : `${r.plan.category}/${r.plan.code}: ${r.plan.message}`);
  return r.plan.ok;
}

function expectFail(name, r, code, category) {
  const ok = !r.plan.ok && r.plan.code === code && (!category || r.plan.category === category);
  check(`${name}: refused ${category ?? ''}/${code}`, ok, r.plan.ok ? 'unexpectedly ok' : `${r.plan.category}/${r.plan.code}`);
}

const table = (s, id) => s.tables.find((t) => t.id === id);
const field = (s, tid, name) => table(s, tid)?.fields.find((f) => f.name === name);
const vlByName = (s, name) => s.valueLists.find((v) => v.name === name);
const handleOf = (r, h) => r.plan.ok ? r.plan.handles[h] : undefined;

if (outDir) mkdirSync(outDir, { recursive: true });

// ============================================================================
// Base fixture: NativeCore-schema (tables 130 Customers, 131 Orders, 132 Notes; TOs 130..133; relationships 1, 2)
// ============================================================================
const NATIVE = fixture('fixtures/originals/NativeCore-schema.fmp12');
const ORDERS = 131;
const AMOUNT = 5; // Orders::Amount (number)
const LONG_DATA = 'L'.repeat(320);

// ---------------------------------------------------------------------------
// S1 create_field: all six types, global, repetitions, auto-enter, validation, summaries, VL member-of via handle
// ---------------------------------------------------------------------------
const s1 = run('s1-create-fields', NATIVE, [
  { op: 'upsert_value_list', handle: 'vlColors', name: 'Colors', kind: 'custom', values: ['Red', 'Green', 'Blue'] },
  { op: 'create_field', handle: 'fText', tableId: ORDERS, name: 'W1 Text', type: 'text', index: 'all', comment: 'wave1 text' },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Number Global', type: 'number', global: true, index: 'none' },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Date Rep', type: 'date', repetitions: 3, index: 'none' },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Time', type: 'time', index: 'none', autoEnter: { modificationTime: true } },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Created', type: 'timestamp', index: 'none', autoEnter: { creationTimestamp: true, prohibitModification: true } },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Container', type: 'container' },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Serial', type: 'number', index: 'none', autoEnter: { serial: { nextValue: 1000, increment: 5 } } },
  { op: 'create_field', tableId: ORDERS, name: 'W1 UUID', type: 'text', index: 'none', autoEnter: { uuid: true, prohibitModification: true } },
  { op: 'create_field', tableId: ORDERS, name: 'W1 UUIDNumber', type: 'number', index: 'none', autoEnter: { uuidNumber: true } },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Constant', type: 'text', index: 'none', autoEnter: { data: 'n/a' } },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Long Constant', type: 'text', index: 'none', autoEnter: { data: LONG_DATA } },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Modifier', type: 'text', index: 'none', autoEnter: { modificationAccountName: true } },
  {
    op: 'create_field', tableId: ORDERS, name: 'W1 Validated', type: 'number', index: 'none',
    validation: { required: true, unique: true, alwaysValidate: true, allowOverride: false, strictDataType: true, maxLength: 12, range: { min: '1', max: '99' }, memberOfValueListId: '$vlColors', message: 'Pick 1..99' },
  },
  { op: 'create_field', handle: 'sumTotal', tableId: ORDERS, name: 'W1 Total Amount', kind: 'summary', type: 'number', summary: { type: 'total', fieldId: AMOUNT } },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Count Items', kind: 'summary', type: 'number', summary: { type: 'count', fieldId: 4 } },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Item List', kind: 'summary', type: 'text', summary: { type: 'list', fieldId: 4 } },
]);
if (expectOk('S1', s1)) {
  const s = s1.schema;
  const types = ['W1 Text', 'W1 Number Global', 'W1 Date Rep', 'W1 Time', 'W1 Created', 'W1 Container'].map((n) => field(s, ORDERS, n)?.type);
  check('S1 six field types read back', JSON.stringify(types) === JSON.stringify(['text', 'number', 'date', 'time', 'timestamp', 'container']), JSON.stringify(types));
  check('S1 text index all + comment', JSON.stringify(field(s, ORDERS, 'W1 Text')?.options?.index) === JSON.stringify({ value: true, word: true }) && field(s, ORDERS, 'W1 Text')?.comment === 'wave1 text');
  check('S1 global', field(s, ORDERS, 'W1 Number Global')?.options?.global === true);
  check('S1 repetitions 3', field(s, ORDERS, 'W1 Date Rep')?.options?.repetitions === 3);
  check('S1 auto-enter modificationTime', field(s, ORDERS, 'W1 Time')?.options?.autoEnter?.value === 'modificationTime');
  const created = field(s, ORDERS, 'W1 Created')?.options?.autoEnter;
  check('S1 auto-enter creationTimestamp + prohibitModification', created?.value === 'creationTimestamp' && created?.prohibitModification === true, JSON.stringify(created));
  const serial = field(s, ORDERS, 'W1 Serial')?.options?.autoEnter?.serial;
  check('S1 serial next 1000 increment 5', serial?.next === '1000' && serial?.increment === 5, JSON.stringify(serial));
  const uuid = field(s, ORDERS, 'W1 UUID');
  check('S1 UUID auto-enter calc', uuid?.calculation === 'Get ( UUID )' && uuid?.options?.autoEnter?.calculation === true && uuid?.options?.autoEnter?.prohibitModification === true, `${uuid?.calculation} ${JSON.stringify(uuid?.options?.autoEnter)}`);
  check('S1 UUIDNumber auto-enter calc', field(s, ORDERS, 'W1 UUIDNumber')?.calculation === 'Get ( UUIDNumber )', field(s, ORDERS, 'W1 UUIDNumber')?.calculation);
  check('S1 constant data', field(s, ORDERS, 'W1 Constant')?.options?.autoEnter?.data === 'n/a');
  check('S1 long constant data (>228B, long child)', field(s, ORDERS, 'W1 Long Constant')?.options?.autoEnter?.data === LONG_DATA);
  check('S1 modificationAccountName', field(s, ORDERS, 'W1 Modifier')?.options?.autoEnter?.value === 'modificationAccountName');
  const v = field(s, ORDERS, 'W1 Validated')?.options?.validation;
  const vlId = handleOf(s1, 'vlColors');
  check(
    'S1 validation options',
    v?.notEmpty && v?.unique && v?.always && v?.strict && v?.type === 'number' && v?.maxLength === 12 && v?.range?.min === '1' && v?.range?.max === '99' && v?.valueList === vlId && v?.message === 'Pick 1..99',
    JSON.stringify(v),
  );
  const total = field(s, ORDERS, 'W1 Total Amount');
  check('S1 summary total of Amount', total?.kind === 'summary' && total?.summary?.type === 'total' && total?.summary?.fieldId === AMOUNT, JSON.stringify(total?.summary));
  check('S1 summary count', field(s, ORDERS, 'W1 Count Items')?.summary?.type === 'count');
  check('S1 summary list', field(s, ORDERS, 'W1 Item List')?.summary?.type === 'list');
  check('S1 field count', table(s, ORDERS)?.fields.length === 6 + 16, String(table(s, ORDERS)?.fields.length));
}

// Refusals on create_field
expectFail('S1 duplicate field name', run('s1-dup', NATIVE, [{ op: 'create_field', tableId: ORDERS, name: 'Item', type: 'text' }]), 'duplicate-field-name', 'conflict');
expectFail('S1 serial onCommit', run('s1-oncommit', NATIVE, [{ op: 'create_field', tableId: ORDERS, name: 'X', type: 'number', autoEnter: { serial: { nextValue: 1, increment: 1, onCommit: true } } }]), 'serial-on-commit-encoding-undecoded', 'unsupported');
expectFail('S1 running summary', run('s1-running', NATIVE, [{ op: 'create_field', tableId: ORDERS, name: 'X', kind: 'summary', type: 'number', summary: { type: 'total', fieldId: AMOUNT, running: true } }]), 'summary-running-encoding-undecoded', 'unsupported');
expectFail('S1 two auto-enter sources', run('s1-two-ae', NATIVE, [{ op: 'create_field', tableId: ORDERS, name: 'X', type: 'text', autoEnter: { data: 'a', uuid: true } }]), 'conflicting-auto-enter', 'validation-error');

// ---------------------------------------------------------------------------
// S2 update_field: rename, comment, type (empty table), index, global, repetitions, auto-enter swap, validation clear,
// summary type change
// ---------------------------------------------------------------------------
if (s1.plan.ok) {
  const fText = handleOf(s1, 'fText');
  const sumTotal = handleOf(s1, 'sumTotal');
  const serialId = field(s1.schema, ORDERS, 'W1 Serial').id;
  const validatedId = field(s1.schema, ORDERS, 'W1 Validated').id;
  const repId = field(s1.schema, ORDERS, 'W1 Date Rep').id;
  const globalId = field(s1.schema, ORDERS, 'W1 Number Global').id;
  const s2 = run('s2-update-fields', s1.buf, [
    { op: 'update_field', tableId: ORDERS, fieldId: fText, name: 'W1 Text Renamed', comment: 'renamed', type: 'number', index: 'none' },
    { op: 'update_field', tableId: ORDERS, fieldId: globalId, global: false },
    { op: 'update_field', tableId: ORDERS, fieldId: repId, repetitions: 5 },
    { op: 'update_field', tableId: ORDERS, fieldId: serialId, autoEnter: { data: 'swapped' } },
    { op: 'update_field', tableId: ORDERS, fieldId: validatedId, validation: null },
    { op: 'update_field', tableId: ORDERS, fieldId: sumTotal, summary: { type: 'average', fieldId: AMOUNT } },
  ]);
  if (expectOk('S2', s2)) {
    const s = s2.schema;
    const renamed = table(s, ORDERS).fields.find((f) => f.id === fText);
    check('S2 rename + comment + type + index', renamed?.name === 'W1 Text Renamed' && renamed?.comment === 'renamed' && renamed?.type === 'number' && !renamed?.options?.index, JSON.stringify({ n: renamed?.name, c: renamed?.comment, t: renamed?.type, i: renamed?.options?.index }));
    check('S2 old name gone', !field(s, ORDERS, 'W1 Text'));
    check('S2 global off', table(s, ORDERS).fields.find((f) => f.id === globalId)?.options?.global === false);
    check('S2 repetitions 5', table(s, ORDERS).fields.find((f) => f.id === repId)?.options?.repetitions === 5);
    const ae = table(s, ORDERS).fields.find((f) => f.id === serialId)?.options?.autoEnter;
    check('S2 auto-enter serial -> data', ae?.data === 'swapped' && !ae?.serial, JSON.stringify(ae));
    check('S2 validation cleared', !table(s, ORDERS).fields.find((f) => f.id === validatedId)?.options?.validation);
    check('S2 summary total -> average', table(s, ORDERS).fields.find((f) => f.id === sumTotal)?.summary?.type === 'average');
    // Untouched kv/children preserved: UUID field calc and long constant still read back after other updates.
    check('S2 untouched fields preserved', field(s, ORDERS, 'W1 UUID')?.calculation === 'Get ( UUID )' && field(s, ORDERS, 'W1 Long Constant')?.options?.autoEnter?.data === LONG_DATA);
    const fn = s2.tree.child(ORDERS, 3, 5, serialId);
    check('S2 stale serial k12 removed', !fn?.kv.has(12));
  }
  expectFail('S2 duplicate rename', run('s2-dup', s1.buf, [{ op: 'update_field', tableId: ORDERS, fieldId: fText, name: 'Item' }]), 'duplicate-field-name', 'conflict');

  // -------------------------------------------------------------------------
  // S3 delete_field: refusal when referenced (summary, relationship), success unreferenced, force
  // -------------------------------------------------------------------------
  expectFail('S3 delete summarized field', run('s3-ref-summary', s1.buf, [{ op: 'delete_field', tableId: ORDERS, fieldId: AMOUNT }]), 'field-in-use', 'validation-error');
  expectFail('S3 delete relationship key', run('s3-ref-rel', s1.buf, [{ op: 'delete_field', tableId: ORDERS, fieldId: 2 }]), 'field-in-use', 'validation-error');
  const s3 = run('s3-delete-fields', s1.buf, [
    { op: 'delete_field', tableId: ORDERS, fieldId: fText },
    { op: 'delete_field', tableId: ORDERS, fieldId: AMOUNT, force: true },
  ]);
  if (expectOk('S3', s3)) {
    check('S3 unreferenced field deleted', !table(s3.schema, ORDERS).fields.some((f) => f.id === fText));
    check('S3 forced field deleted', !table(s3.schema, ORDERS).fields.some((f) => f.id === AMOUNT));
    check('S3 field count decremented', table(s3.schema, ORDERS).fields.length === table(s1.schema, ORDERS).fields.length - 2);
    const idx = s3.tree.child(ORDERS, 3, 1, 3)?.kvLong ?? [];
    check('S3 ordinal index renumbered 1..n', idx.length === table(s3.schema, ORDERS).fields.length && idx.every((e, i) => Buffer.from(e.key).readUInt32BE(0) === i + 1), `${idx.length} entries`);
  }
}

// ---------------------------------------------------------------------------
// S4 table occurrences: rename + geometry + colour, collapsed refused, delete refused when referenced, force, unreferenced
// ---------------------------------------------------------------------------
const s4 = run('s4-to-update', NATIVE, [
  { op: 'update_table_occurrence', occurrenceId: 133, name: 'Notes TO', x: 640, y: 200, width: 180, height: 90, color: '#3366cc' },
]);
if (expectOk('S4 update TO', s4)) {
  const to = s4.schema.tableOccurrences.find((o) => o.id === 133);
  check('S4 TO name + graph + colour', to?.name === 'Notes TO' && to?.graph?.left === 640 && to?.graph?.top === 200 && to?.graph?.width === 180 && to?.graph?.height === 90 && to?.color === '#3366cc', JSON.stringify(to));
}
expectFail('S4 collapsed', run('s4-collapsed', NATIVE, [{ op: 'update_table_occurrence', occurrenceId: 133, collapsed: true }]), 'occurrence-collapsed-encoding-undecoded', 'unsupported');
expectFail('S4 delete referenced TO', run('s4-del-ref', NATIVE, [{ op: 'delete_table_occurrence', occurrenceId: 132 }]), 'occurrence-in-use', 'validation-error');
const s4b = run('s4-to-delete', NATIVE, [
  { op: 'delete_table_occurrence', occurrenceId: 132, force: true },
  { op: 'delete_table_occurrence', occurrenceId: 133 },
]);
if (expectOk('S4 delete TOs', s4b)) {
  check('S4 TOs gone', !s4b.schema.tableOccurrences.some((o) => o.id === 132 || o.id === 133));
  check('S4 cascaded relationship 2 gone', !s4b.schema.relationships.some((r) => r.id === 2) && s4b.schema.relationships.some((r) => r.id === 1));
  const reach = s4b.tree.child(3, 17, 1, 8);
  check('S4 reachability entries for deleted TOs removed', !reach?.children.has(132) && !reach?.children.has(133));
}
// Layout base TO refusal (PortalSec: layout 2 is based on TO 130)
const PORTAL = fixture('fixtures/originals/PortalSec-schema.fmp12');
expectFail('S4 delete layout-based TO', run('s4-layout', PORTAL, [{ op: 'delete_relationship', relationshipId: 1 }, { op: 'delete_table_occurrence', occurrenceId: 130 }]), 'occurrence-in-use', 'validation-error');

// ---------------------------------------------------------------------------
// S5 relationships: allowCreate / cascadeDelete, sort refused, delete
// ---------------------------------------------------------------------------
const s5 = run('s5-rel-options', NATIVE, [
  { op: 'update_relationship_options', relationshipId: 1, leftAllowCreate: true, rightAllowCreate: true, rightCascadeDelete: true },
]);
if (expectOk('S5 options', s5)) {
  const r = s5.schema.relationships.find((x) => x.id === 1);
  check('S5 flags read back', r?.leftCreate === true && r?.rightCreate === true && r?.rightDelete === true && !r?.leftDelete, JSON.stringify(r));
  const s5b = run('s5-rel-options-off', s5.buf, [{ op: 'update_relationship_options', relationshipId: 1, leftAllowCreate: false, leftCascadeDelete: true }]);
  if (expectOk('S5 options toggle', s5b)) {
    const r2 = s5b.schema.relationships.find((x) => x.id === 1);
    check('S5 toggled flags', !r2?.leftCreate && r2?.rightCreate === true && r2?.leftDelete === true && r2?.rightDelete === true, JSON.stringify(r2));
  }
}
expectFail('S5 sort refused', run('s5-sort', NATIVE, [{ op: 'update_relationship_options', relationshipId: 1, rightSort: [{ fieldId: 3, order: 'asc' }] }]), 'relationship-sort-encoding-undecoded', 'unsupported');
const s5c = run('s5-rel-delete', NATIVE, [{ op: 'delete_relationship', relationshipId: 2 }]);
if (expectOk('S5 delete', s5c)) {
  check('S5 relationship deleted', !s5c.schema.relationships.some((r) => r.id === 2) && s5c.schema.relationships.length === 1);
  const adj = s5c.tree.child(3, 17, 5, 132, 251)?.data ?? [];
  check('S5 adjacency on TO 132 removed', adj.length === 0, `${adj.length} entries`);
  const hdr = s5c.tree.child(3, 251, 1)?.kv.get(4);
  check('S5 relationship count 1', hdr && Buffer.from(hdr).readUInt32BE(0) === 1);
}

// ---------------------------------------------------------------------------
// S6 tables: rename, delete refused when TOs exist, force delete cascades TOs
// ---------------------------------------------------------------------------
const s6 = run('s6-table-rename', NATIVE, [{ op: 'rename_table', tableId: 132, name: 'Notes Renamed' }]);
if (expectOk('S6 rename', s6)) check('S6 table renamed', table(s6.schema, 132)?.name === 'Notes Renamed');
expectFail('S6 rename to existing', run('s6-dup', NATIVE, [{ op: 'rename_table', tableId: 132, name: 'orders' }]), 'duplicate-table-name', 'conflict');
expectFail('S6 delete table with TOs', run('s6-del-ref', NATIVE, [{ op: 'delete_table', tableId: 132 }]), 'table-in-use', 'validation-error');
const s6b = run('s6-table-delete', NATIVE, [{ op: 'delete_table', tableId: 132, force: true }]);
if (expectOk('S6 delete', s6b)) {
  check('S6 table gone', !table(s6b.schema, 132) && s6b.schema.tables.length === 2);
  check('S6 its TO gone', !s6b.schema.tableOccurrences.some((o) => o.id === 133));
}

// ---------------------------------------------------------------------------
// S7 value lists: custom short / long (>300B), inline <-> long swaps, rename, field-based, external, batch, delete
// ---------------------------------------------------------------------------
const LONG_VALUES = Array.from({ length: 40 }, (_, i) => `Long value number ${String(i).padStart(2, '0')}`); // ~ 800 bytes
const s7 = run('s7-vl-create', NATIVE, [
  { op: 'upsert_value_list', handle: 'short', name: 'Short VL', kind: 'custom', values: ['A', 'B', 'C'] },
  { op: 'upsert_value_list', handle: 'long', name: 'Long VL', kind: 'custom', values: LONG_VALUES },
  {
    op: 'upsert_value_list', handle: 'fieldVl', name: 'Order Items', kind: 'field',
    primaryOccurrenceId: 131, primaryFieldId: 4, secondaryOccurrenceId: 131, secondaryFieldId: 3, relatedOnlyFromOccurrenceId: 130,
  },
  { op: 'upsert_value_list', handle: 'allVl', name: 'All Items', kind: 'field', primaryOccurrenceId: 131, primaryFieldId: 4, includeAllValues: true },
]);
if (expectOk('S7 create', s7)) {
  const s = s7.schema;
  check('S7 custom short', JSON.stringify(vlByName(s, 'Short VL')?.values) === JSON.stringify(['A', 'B', 'C']));
  check('S7 custom long (>300B, chunked)', JSON.stringify(vlByName(s, 'Long VL')?.values) === JSON.stringify(LONG_VALUES) && s7.tree.child(33, 5, handleOf(s7, 'long'), 3) !== undefined);
  const f = vlByName(s, 'Order Items')?.field;
  check('S7 field VL 1st + 2nd + relatedOnly', f?.occurrenceId === 131 && f?.fieldId === 4 && f?.secondFieldId === 3 && f?.relatedFromId === 130, JSON.stringify(f));
  const all = vlByName(s, 'All Items')?.field;
  check('S7 field VL include all', all?.occurrenceId === 131 && all?.fieldId === 4 && !all?.secondFieldId && !all?.relatedFromId, JSON.stringify(all));
  const hdr = s7.tree.child(33, 1);
  check('S7 header count 4', hdr?.kv.get(4) && Buffer.from(hdr.kv.get(4)).readUInt32BE(0) === 4);

  const s7b = run('s7-vl-update', s7.buf, [
    { op: 'upsert_value_list', valueListId: handleOf(s7, 'short'), kind: 'custom', values: LONG_VALUES },
    { op: 'upsert_value_list', valueListId: handleOf(s7, 'long'), name: 'Long VL Renamed', kind: 'custom', values: ['x', 'y'] },
    { op: 'upsert_value_list', valueListId: handleOf(s7, 'allVl'), kind: 'custom', values: ['converted'] },
  ]);
  if (expectOk('S7 update', s7b)) {
    const s2 = s7b.schema;
    check('S7 short -> long', JSON.stringify(vlByName(s2, 'Short VL')?.values) === JSON.stringify(LONG_VALUES));
    const shortNode = s7b.tree.child(33, 5, handleOf(s7, 'short'));
    check('S7 short -> long: inline k3 removed', !shortNode?.kv.has(3) && shortNode?.children.has(3));
    check('S7 long -> short + rename', JSON.stringify(vlByName(s2, 'Long VL Renamed')?.values) === JSON.stringify(['x', 'y']) && !vlByName(s2, 'Long VL'));
    const longNode = s7b.tree.child(33, 5, handleOf(s7, 'long'));
    check('S7 long -> short: long child removed', longNode?.kv.has(3) && !longNode?.children.has(3));
    const conv = vlByName(s2, 'All Items');
    check('S7 field -> custom', JSON.stringify(conv?.values) === JSON.stringify(['converted']) && !conv?.field && !s7b.tree.child(33, 5, handleOf(s7, 'allVl'))?.kv.has(2));
  }

  const s7c = run('s7-vl-delete', s7.buf, [{ op: 'delete_value_list', valueListId: handleOf(s7, 'fieldVl') }]);
  if (expectOk('S7 delete', s7c)) {
    check('S7 deleted', !vlByName(s7c.schema, 'Order Items') && s7c.schema.valueLists.length === 3);
    const idx = s7c.tree.child(33, 1, 3)?.kvLong ?? [];
    check('S7 ordinal index renumbered', idx.length === 3 && idx.every((e, i) => Buffer.from(e.key).readUInt32BE(0) === i + 1));
  }
}
const s7d = run('s7-vl-batch', NATIVE, [
  { op: 'upsert_value_list', handle: 'tmp', name: 'Temp VL', kind: 'custom', values: ['1'] },
  { op: 'upsert_value_list', valueListId: '$tmp', name: 'Temp VL 2' },
  { op: 'delete_value_list', valueListId: '$tmp' },
  { op: 'upsert_value_list', name: 'Kept VL', kind: 'custom', values: ['k'] },
]);
if (expectOk('S7 batch create->rename->delete', s7d)) {
  check('S7 batch: temp gone, kept present', !vlByName(s7d.schema, 'Temp VL') && !vlByName(s7d.schema, 'Temp VL 2') && vlByName(s7d.schema, 'Kept VL')?.values?.[0] === 'k');
}
expectFail('S7 show only second', run('s7-show2', NATIVE, [{ op: 'upsert_value_list', name: 'X', kind: 'field', primaryOccurrenceId: 131, primaryFieldId: 4, secondaryFieldId: 3, showOnlySecond: true }]), 'value-list-show-second-encoding-undecoded', 'unsupported');
expectFail('S7 duplicate VL name', run('s7-dup', NATIVE, [{ op: 'upsert_value_list', name: 'Dup', kind: 'custom', values: ['a'] }, { op: 'upsert_value_list', name: 'dup', kind: 'custom', values: ['b'] }]), 'duplicate-value-list-name', 'conflict');

// External value list (Flicks has data sources 1 and 2)
const FLICKS = fixture('fixtures/inputs/Flicks.fmp12');
const s7e = run('s7-vl-external', FLICKS, [{ op: 'upsert_value_list', name: 'W1 External', kind: 'external', dataSourceId: 2, externalValueListId: 5, externalValueListName: 'remote list' }]);
if (expectOk('S7 external', s7e)) {
  const ext = vlByName(s7e.schema, 'W1 External')?.external;
  check('S7 external reads back', ext?.dataSourceId === 2 && ext?.valueListId === 5, JSON.stringify(ext));
  check('S7 existing Flicks lists untouched', s7e.schema.valueLists.length === new FmpDatabase(bufferSource(FLICKS)).schema.valueLists.length + 1);
}

// Populated-table refusals (Flicks: first table that has records)
{
  const fdb = new FmpDatabase(bufferSource(FLICKS));
  const populated = fdb.schema.tables.find((t) => {
    for (const _ of readRecords(fdb.file, t.id, new Set(t.fields.map((f) => f.id)))) return true;
    return false;
  });
  if (populated) {
    expectFail('S8 required on populated table', run('s8-required', FLICKS, [{ op: 'create_field', tableId: populated.id, name: 'W1 Required', type: 'text', index: 'none', validation: { required: true } }]), 'existing-records-violate-required', 'conflict');
    expectFail('S8 index on populated table', run('s8-index', FLICKS, [{ op: 'create_field', tableId: populated.id, name: 'W1 Indexed', type: 'text', index: 'all' }]), 'index-rebuild-on-populated-table-unsupported', 'unsupported');
    const s8 = run('s8-unindexed', FLICKS, [{ op: 'create_field', tableId: populated.id, name: 'W1 Plain', type: 'text', index: 'none' }]);
    if (expectOk('S8 unindexed field on populated table', s8)) check('S8 field present', !!field(s8.schema, populated.id, 'W1 Plain'));
  } else {
    check('S8 populated Flicks table found', false, 'no table with records');
  }
}

// ============================================================================
// Regressions from wave1-batch-review (B2 batched header/ordinals, B3 long-value replacement order, B4 calc refs)
// ============================================================================

/** [..,1] k4 count and [..,1,3] ordinal keys of a catalog header node in a re-read tree. */
function headerShape(node) {
  const k4 = node?.kv.get(4);
  const keys = (node?.child(3)?.kvLong ?? []).map((e) => Buffer.from(e.key).readUInt32BE(0)).sort((a, b) => a - b);
  return { count: k4?.length === 4 ? Buffer.from(k4).readUInt32BE(0) : undefined, keys };
}
const contiguous = (keys) => keys.every((k, i) => k === i + 1);

// B2: base add_table + extension delete_table + base add_table in one batch
const b2t = run('b2-tables', NATIVE, [
  { op: 'add_table', handle: 'nt1', name: 'W1 New One', fields: [{ name: 'A', type: 'text' }] },
  { op: 'delete_table', tableId: 132, force: true },
  { op: 'add_table', name: 'W1 New Two', fields: [{ name: 'B', type: 'text' }] },
]);
if (expectOk('B2 tables', b2t)) {
  const h = headerShape(b2t.tree.child(3, 16, 1));
  const n = b2t.schema.tables.length;
  check('B2 table header count == tables', h.count === n && n === 4, `k4=${h.count} tables=${n}`);
  check('B2 table ordinals 1..n', h.keys.length === n && contiguous(h.keys), JSON.stringify(h.keys));
}
// B2: base add_table_occurrence + extension deletes in one batch
const b2o = run('b2-occurrences', NATIVE, [
  { op: 'add_table_occurrence', handle: 'nto', name: 'W1 TO', tableId: 131 },
  { op: 'delete_table_occurrence', occurrenceId: 133 },
  { op: 'add_table_occurrence', name: 'W1 TO 2', tableId: 130 },
  { op: 'delete_table_occurrence', occurrenceId: '$nto' },
]);
if (expectOk('B2 occurrences', b2o)) {
  const h = headerShape(b2o.tree.child(3, 17, 1));
  const n = b2o.schema.tableOccurrences.length;
  check('B2 TO header count == occurrences', h.count === n && n === 4, `k4=${h.count} TOs=${n}`);
  check('B2 TO ordinals 1..n', h.keys.length === n && contiguous(h.keys), JSON.stringify(h.keys));
}
// B2: base add_field + extension delete_field / create_field in one batch
const b2f = run('b2-fields', NATIVE, [
  { op: 'add_field', tableId: ORDERS, name: 'W1 Base Field', type: 'text' },
  { op: 'delete_field', tableId: ORDERS, fieldId: 4 },
  { op: 'create_field', tableId: ORDERS, name: 'W1 Ext Field', type: 'number', index: 'none' },
]);
if (expectOk('B2 fields', b2f)) {
  const h = headerShape(b2f.tree.child(ORDERS, 3, 1));
  const n = table(b2f.schema, ORDERS).fields.length;
  check('B2 field header count == fields', h.count === n && n === 7, `k4=${h.count} fields=${n}`);
  check('B2 field ordinals 1..n', h.keys.length === n && contiguous(h.keys), JSON.stringify(h.keys));
}

// B3: long (3 parts) -> long (1 part) value list replacement: no subtree delete over the child being written, and the
// same result whether edits apply in order or puts-before-deletes (the fms-wire executor's order).
const LONG3 = Array.from({ length: 120 }, (_, i) => `Three part value ${String(i).padStart(3, '0')}`); // ~2.6 KB
const b3a = run('b3-create', NATIVE, [{ op: 'upsert_value_list', handle: 'l3', name: 'Three Parts', kind: 'custom', values: LONG3 }]);
if (expectOk('B3 create 3-part list', b3a)) {
  const vlId = handleOf(b3a, 'l3');
  check('B3 3-part list reads back', JSON.stringify(vlByName(b3a.schema, 'Three Parts')?.values) === JSON.stringify(LONG3));
  const { db, snap } = snapshotOf(b3a.buf, 'b3');
  const ops = [{ op: 'upsert_value_list', valueListId: vlId, kind: 'custom', values: LONG_VALUES }];
  const planned = planDesignEdits(db, snap, ops, 'Admin', b3a.buf);
  if (check('B3 plan edits ok', planned.ok, planned.ok ? '' : `${planned.code}: ${planned.message}`)) {
    const child = [Buffer.of(33), Buffer.of(5), Buffer.from(encPath(vlId)), Buffer.of(3)];
    const covers = (p) => p.length <= child.length && p.every((s, i) => Buffer.from(s).equals(child[i]));
    const subtreeOverChild = planned.edits.filter((e) => e.op === 'delete' && e.key.kind === 'subtree' && covers(e.path));
    check('B3 no subtree delete over the written child node', subtreeOverChild.length === 0, `${subtreeOverChild.length} found`);
    const putKeys = new Set(planned.edits.filter((e) => e.op === 'put').map(leafId));
    const deletesOfPuts = planned.edits.filter((e) => e.op === 'delete' && e.key.kind !== 'subtree' && putKeys.has(leafId(e)));
    check('B3 no leaf both put and deleted', deletesOfPuts.length === 0, `${deletesOfPuts.length} found`);
    for (const [label, edits] of [
      ['in-order', planned.edits],
      ['puts-before-deletes', [...planned.edits.filter((e) => e.op === 'put'), ...planned.edits.filter((e) => e.op === 'delete')]],
    ]) {
      try {
        const out = mutateCatalog(b3a.buf, edits).file;
        const s = readSchema(new FmpDatabase(bufferSource(out)).file);
        check(`B3 ${label}: values intact`, JSON.stringify(vlByName(s, 'Three Parts')?.values) === JSON.stringify(LONG_VALUES));
        const node = metadataTree(new FmpDatabase(bufferSource(out)).file).child(33, 5, vlId, 3);
        check(`B3 ${label}: surplus parts 2..3 removed`, node && !node.kv.has(2) && !node.segments.has(2) && !node.kv.has(3) && !node.segments.has(3));
      } catch (err) {
        check(`B3 ${label}: mutateCatalog`, false, err instanceof Error ? err.message : String(err));
      }
    }
  }
}

// B4: a calculation referencing Orders::Item blocks delete_field without force; force lists it as dangling
const b4 = run('b4-calc', NATIVE, [{ op: 'set_field_calculation', tableId: ORDERS, name: 'W1 Item Calc', resultType: 'text', formula: 'Item & "x"' }]);
if (expectOk('B4 create calc', b4)) {
  expectFail('B4 delete calc-referenced field', run('b4-refused', b4.buf, [{ op: 'delete_field', tableId: ORDERS, fieldId: 4 }]), 'field-in-use', 'validation-error');
  const b4f = run('b4-forced', b4.buf, [{ op: 'delete_field', tableId: ORDERS, fieldId: 4, force: true }]);
  if (expectOk('B4 forced delete', b4f)) {
    const r = b4f.plan.results.find((x) => x.op === 'delete_field');
    check('B4 calculation listed in danglingReferences', (r?.danglingReferences ?? []).some((d) => d.includes('W1 Item Calc')), JSON.stringify(r?.danglingReferences));
  }
}
// B4 in one batch: calc created earlier in the same transaction still blocks the delete
expectFail('B4 same-batch calc blocks delete', run('b4-batch', NATIVE, [
  { op: 'set_field_calculation', tableId: ORDERS, name: 'W1 Item Calc', resultType: 'text', formula: 'Item & "x"' },
  { op: 'delete_field', tableId: ORDERS, fieldId: 4 },
]), 'field-in-use', 'validation-error');
// B4 same batch, calc tokens stored as an inline segment (~300-char literal: 229..999 B) and as a long child node
// (~1,500-char literal: >= 1000 B); both must still block the delete.
expectFail('B4 same-batch segment calc blocks delete', run('b4-batch-segment', NATIVE, [
  { op: 'set_field_calculation', tableId: ORDERS, name: 'W1 Seg Calc', resultType: 'text', formula: `Item & "${'s'.repeat(300)}"` },
  { op: 'delete_field', tableId: ORDERS, fieldId: 4 },
]), 'field-in-use', 'validation-error');
expectFail('B4 same-batch long calc blocks delete', run('b4-batch-long', NATIVE, [
  { op: 'set_field_calculation', tableId: ORDERS, name: 'W1 Long Calc', resultType: 'text', formula: `Item & "${'l'.repeat(1500)}"` },
  { op: 'delete_field', tableId: ORDERS, fieldId: 4 },
]), 'field-in-use', 'validation-error');
// B4 for occurrences: deleting the calc's context TO is refused
const b4o = run('b4-to', NATIVE, [
  { op: 'add_table_occurrence', handle: 'ctxTo', name: 'W1 Calc Context', tableId: ORDERS },
  { op: 'set_field_calculation', tableId: ORDERS, name: 'W1 Ctx Calc', resultType: 'text', contextOccurrenceId: '$ctxTo', formula: 'Item & "y"' },
  { op: 'delete_table_occurrence', occurrenceId: '$ctxTo' },
]);
expectFail('B4 delete calc context TO', b4o, 'occurrence-in-use', 'validation-error');

function encPath(n) {
  return n < 0x80 ? [n] : [0x80 | ((n - 0x80) >> 8), (n - 0x80) & 0xff];
}
function leafId(e) {
  const k = e.key.kind === 'kv' ? `kv${e.key.key}` : e.key.kind === 'segment' ? `seg${e.key.index}` : e.key.kind === 'kvlong' ? `kl${e.key.key.toString('hex')}` : `d${(e.key.matchData ?? e.data ?? Buffer.alloc(0)).toString('hex')}`;
  return `${e.path.map((s) => Buffer.from(s).toString('hex')).join('.')}|${k}`;
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (outDir) writeFileSync(join(outDir, 'results.json'), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);
