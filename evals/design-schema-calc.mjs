#!/usr/bin/env node
// Wave 2A offline eval: calculation-backed field options, looked-up values and relationship sort
// (src/native/design-schema-calc.ts: set_field_auto_enter_calc, set_field_lookup, set_field_validation_calc,
// set_relationship_sort).
//
// Drives planDesignTransaction (mutateCatalog + reader readback) over copies of fixtures/originals/NativeCore-schema.fmp12
// and checks each op through readSchema() / metadataTree(). Every successful candidate is written to --out so
// `FMDeveloperTool --checkConsistency` can be run on each one; results.json lists every check.
//
// Usage: node --no-warnings evals/design-schema-calc.mjs [--out <dir>]
// Exit code 0 when every check passes.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree } from '../vendor/fmp12-reader/src/index.ts';
import { metadataTree, readSchema } from '../vendor/fmp12-reader/src/schema.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { planDesignEdits, planDesignTransaction } from '../src/native/design-write.ts';
import { mutateCatalog } from '../src/native/catalog-chunks.ts';
import '../src/native/design-calc.ts';
import '../src/native/design-schema-ext.ts';
import '../src/native/design-valuelist.ts';
import '../src/native/design-schema-calc.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const args = process.argv.slice(2);
const outDir = args.includes('--out') ? resolve(args[args.indexOf('--out') + 1]) : undefined;
if (outDir) mkdirSync(outDir, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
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

const written = [];
/** Plans ops against `buf`; returns { plan, buf, schema, tree } (candidate state when ok). */
function run(label, buf, ops) {
  const { snap } = snapshotOf(buf, label);
  const plan = planDesignTransaction(buf, snap, ops, 'Admin');
  if (!plan.ok) return { plan, buf, schema: undefined, tree: undefined };
  const db = new FmpDatabase(bufferSource(plan.candidate));
  if (outDir) {
    writeFileSync(join(outDir, `${label}.fmp12`), plan.candidate);
    written.push(`${label}.fmp12`);
  }
  return { plan, buf: plan.candidate, schema: readSchema(db.file), tree: metadataTree(db.file) };
}

function expectOk(name, r) {
  check(`${name}: plan ok`, r.plan.ok, r.plan.ok ? '' : `${r.plan.category}/${r.plan.code}: ${r.plan.message}`);
  return r.plan.ok;
}

function expectFail(name, r, code, category) {
  const ok = !r.plan.ok && r.plan.code === code && (!category || r.plan.category === category);
  check(`${name}: refused ${category ?? ''}/${code}`, ok, r.plan.ok ? 'unexpectedly ok' : `${r.plan.category}/${r.plan.code}: ${r.plan.message}`);
}

const tbl = (s, id) => s.tables.find((t) => t.id === id);
const fld = (s, tid, fid) => tbl(s, tid)?.fields.find((f) => f.id === fid);
const hex = (b) => (b ? Buffer.from(b).toString('hex') : '-');
const k2Of = (r, tid, fid) => Buffer.from(r.tree.child(tid, 3, 5, fid).kv.get(2));
/** k2 bytes other than the ones an op may change must stay as they were. */
function sameExcept(a, c, bytes) {
  for (let i = 0; i < Math.max(a.length, c.length); i++) if (!bytes.includes(i) && a[i] !== c[i]) return false;
  return true;
}

// ============================================================================
// Fixture: NativeCore-schema — tables 130 Customers, 131 Orders, 132 Notes; TOs 130 Customers, 131 Orders,
// 132 "Customers 2", 133 Notes; relationship 1 = TO130.PrimaryKey = TO131.CustomerFK, 2 = TO131 ~ TO132 (every TO is
// connected to Orders, so the unrelated-lookup negative adds its own disconnected occurrence).
// ============================================================================
const NATIVE = readFileSync(join(REPO, 'fixtures/originals/NativeCore-schema.fmp12'));
const CUSTOMERS = 130;
const ORDERS = 131;
const TO_CUSTOMERS = 130;
const TO_ORDERS = 131;
const ITEM = 4; // Orders::Item (text)
const AMOUNT = 5; // Orders::Amount (number)
const ORDER_NO = 3; // Orders::OrderNo (number)
const CUST_NAME = 3; // Customers::Name (text)
const CUST_CITY = 6; // Customers::City (text)
const NAME_UPPER = 15; // Customers::Name Upper (calculation)

const SEG_LIT = 's'.repeat(300); // tokens 229..999 B: inline segment
const LONG_LIT = 'l'.repeat(1500); // tokens >= 1000 B: long child node
const origK2 = (() => {
  const t = metadataTree(new FmpDatabase(bufferSource(NATIVE)).file);
  return { item: Buffer.from(t.child(ORDERS, 3, 5, ITEM).kv.get(2)), amount: Buffer.from(t.child(ORDERS, 3, 5, AMOUNT).kv.get(2)) };
})();

// ---------------------------------------------------------------------------
// A1 auto-enter calculation: short, default doNotReplaceExisting, prohibitModification
// ---------------------------------------------------------------------------
const a1 = run('a1-ae-short', NATIVE, [
  { op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: 'Upper ( Item ) & "-" & OrderNo', prohibitModification: true },
]);
if (expectOk('A1', a1)) {
  const f = fld(a1.schema, ORDERS, ITEM);
  check('A1 formula reads back (reader canonical form)', f?.calculation === 'Upper(Item) & "-" & OrderNo', f?.calculation);
  const ae = f?.options?.autoEnter;
  check('A1 auto-enter calculation, do not replace (no 0x80), prohibit', ae?.calculation === true && !ae?.replaceExisting && ae?.prohibitModification === true, JSON.stringify(ae));
  const k2 = k2Of(a1, ORDERS, ITEM);
  check('A1 k2[11] = 0x08, k2[10] bit0, other bytes unchanged', k2[11] === 0x08 && (k2[10] & 1) === 1 && sameExcept(origK2.item, k2, [10, 11]), hex(k2));
  const calc = a1.tree.child(ORDERS, 3, 5, ITEM, 5);
  check('A1 child 5 k4 = context TO ref 03 d0 00 03', hex(calc?.kv.get(4)) === '03d00003', hex(calc?.kv.get(4)));
  check('A1 child 5 k5/k6 inline kv', calc?.kv.has(5) && calc?.kv.has(6));
}

// A2 doNotReplaceExisting toggle: false -> replace bit; formula change without flag keeps it; true clears it
if (a1.plan.ok) {
  const a2a = run('a2-ae-replace', a1.buf, [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: 'Item & "!"', doNotReplaceExisting: false }]);
  if (expectOk('A2a', a2a)) {
    check('A2a replaceExisting on (k2[11] 0x88)', k2Of(a2a, ORDERS, ITEM)[11] === 0x88 && fld(a2a.schema, ORDERS, ITEM)?.options?.autoEnter?.replaceExisting === true, hex(k2Of(a2a, ORDERS, ITEM)));
    check('A2a prohibitModification kept', fld(a2a.schema, ORDERS, ITEM)?.options?.autoEnter?.prohibitModification === true);
    const a2b = run('a2-ae-keep-flag', a2a.buf, [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: 'Item & "?"' }]);
    if (expectOk('A2b', a2b)) {
      check('A2b replaceExisting preserved when flag omitted', fld(a2b.schema, ORDERS, ITEM)?.options?.autoEnter?.replaceExisting === true);
      check('A2b formula replaced', fld(a2b.schema, ORDERS, ITEM)?.calculation === 'Item & "?"', fld(a2b.schema, ORDERS, ITEM)?.calculation);
      const a2c = run('a2-ae-no-replace', a2b.buf, [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: 'Item & "?"', doNotReplaceExisting: true, prohibitModification: false }]);
      if (expectOk('A2c', a2c)) {
        const ae = fld(a2c.schema, ORDERS, ITEM)?.options?.autoEnter;
        check('A2c replaceExisting off, prohibit off', ae?.calculation === true && !ae?.replaceExisting && !ae?.prohibitModification, JSON.stringify(ae));
      }
    }
  }
}

// A3 storage transitions kv -> segment -> long -> kv -> cleared, each also applied puts-before-deletes
const aeChain = [
  ['a3-ae-segment', `Item & "${SEG_LIT}"`, 'segment'],
  ['a3-ae-long', `Item & "${LONG_LIT}"`, 'long'],
  ['a3-ae-back-to-kv', 'Item & "k"', 'kv'],
];
let chainBuf = a1.plan.ok ? a1.buf : undefined;
function remoteOrderCheck(label, buf, ops, verify) {
  const { db, snap } = snapshotOf(buf, label);
  const planned = planDesignEdits(db, snap, ops, 'Admin', buf);
  if (!check(`${label}: planDesignEdits ok`, planned.ok, planned.ok ? '' : `${planned.code}: ${planned.message}`)) return;
  check(`${label}: no subtree delete emitted`, !planned.edits.some((e) => e.op === 'delete' && e.key.kind === 'subtree'));
  const putKeys = new Set(planned.edits.filter((e) => e.op === 'put').map(leafId));
  const both = planned.edits.filter((e) => e.op === 'delete' && putKeys.has(leafId(e)));
  check(`${label}: no leaf both put and deleted`, both.length === 0, `${both.length} found`);
  try {
    const reordered = [...planned.edits.filter((e) => e.op === 'put'), ...planned.edits.filter((e) => e.op === 'delete')];
    const out = mutateCatalog(buf, reordered).file;
    const fdb = new FmpDatabase(bufferSource(out));
    verify(readSchema(fdb.file), metadataTree(fdb.file), `${label} puts-before-deletes`);
  } catch (err) {
    check(`${label}: puts-before-deletes mutateCatalog`, false, err instanceof Error ? err.message : String(err));
  }
}
for (const [label, formula, form] of aeChain) {
  if (!chainBuf) break;
  const ops = [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula }];
  const verify = (schema, tree, tag) => {
    check(`${tag}: formula reads back`, fld(schema, ORDERS, ITEM)?.calculation === formula, (fld(schema, ORDERS, ITEM)?.calculation ?? '').slice(0, 60));
    const calc = tree.child(ORDERS, 3, 5, ITEM, 5);
    const shape = calc?.kv.has(5) ? 'kv' : calc?.segments.has(5) ? 'segment' : calc?.child(5) ? 'long' : 'none';
    const stale = (form === 'long' && (calc?.kv.has(5) || calc?.segments.has(5))) || (form !== 'long' && calc?.child(5) && (calc.child(5).kv.size || calc.child(5).segments.size));
    check(`${tag}: k5 stored as ${form}, no stale form`, shape === form && !stale, `shape=${shape}`);
  };
  remoteOrderCheck(`${label} (remote order)`, chainBuf, ops, verify);
  const r = run(label, chainBuf, ops);
  if (!expectOk(label, r)) {
    chainBuf = undefined;
    break;
  }
  verify(r.schema, r.tree, label);
  chainBuf = r.buf;
}
// A4 clear from a long stored calculation
if (chainBuf) {
  const longBuf = run('a4-ae-long-again', chainBuf, [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: `Item & "${LONG_LIT}"` }]);
  if (expectOk('A4 long again', longBuf)) {
    const clearOps = [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: null }];
    const verify = (schema, tree, tag) => {
      const f = fld(schema, ORDERS, ITEM);
      check(`${tag}: auto-enter cleared`, !f?.options?.autoEnter?.calculation && !f?.options?.autoEnter?.prohibitModification && !f?.calculation, JSON.stringify(f?.options?.autoEnter));
      const calc = tree.child(ORDERS, 3, 5, ITEM, 5);
      const leaves = calc ? calc.kv.size + calc.segments.size + (calc.child(5)?.kv.size ?? 0) + (calc.child(5)?.segments.size ?? 0) + (calc.child(6)?.kv.size ?? 0) + (calc.child(6)?.segments.size ?? 0) : 0;
      check(`${tag}: child 5 leaves removed`, leaves === 0, `${leaves} left`);
      check(`${tag}: k2 back to original bytes 10/11`, sameExcept(origK2.item, Buffer.from(tree.child(ORDERS, 3, 5, ITEM).kv.get(2)), []), hex(tree.child(ORDERS, 3, 5, ITEM).kv.get(2)));
    };
    remoteOrderCheck('A4 clear (remote order)', longBuf.buf, clearOps, verify);
    const cleared = run('a4-ae-cleared', longBuf.buf, clearOps);
    if (expectOk('A4 clear', cleared)) verify(cleared.schema, cleared.tree, 'A4 clear');
  }
}
// A5 set then clear then set again in one batch (pending-edit storage state)
const a5 = run('a5-ae-batch', NATIVE, [
  { op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: `Item & "${LONG_LIT}"` },
  { op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: null },
  { op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: `Item & "${SEG_LIT}"` },
]);
if (expectOk('A5', a5)) {
  check('A5 final formula (segment) reads back', fld(a5.schema, ORDERS, ITEM)?.calculation === `Item & "${SEG_LIT}"`);
  const calc = a5.tree.child(ORDERS, 3, 5, ITEM, 5);
  check('A5 no long child leaves left', !(calc?.child(5)?.kv.size || calc?.child(5)?.segments.size));
}
// A6 auto-enter calc on a field created in the same batch, with a handle, and an explicit context TO
const a6 = run('a6-ae-new-field', NATIVE, [
  { op: 'create_field', handle: 'nf', tableId: ORDERS, name: 'W2 Stamp', type: 'text', index: 'none' },
  { op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: '$nf', contextOccurrenceId: TO_ORDERS, formula: 'Customers::Name & " / " & Item' },
]);
if (expectOk('A6', a6)) {
  const f = tbl(a6.schema, ORDERS).fields.find((x) => x.name === 'W2 Stamp');
  check('A6 related-field formula reads back', f?.calculation === 'Customers::Name & " / " & Item', f?.calculation);
}

// A negatives
expectFail('A neg calc field', run('an-calc', NATIVE, [{ op: 'set_field_auto_enter_calc', tableId: CUSTOMERS, fieldId: NAME_UPPER, formula: '1' }]), 'auto-enter-on-non-normal-field', 'validation-error');
expectFail('A neg summary field', run('an-summary', NATIVE, [
  { op: 'create_field', handle: 'sum', tableId: ORDERS, name: 'W2 Sum', kind: 'summary', type: 'number', summary: { type: 'total', fieldId: AMOUNT } },
  { op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: '$sum', formula: '1' },
]), 'auto-enter-on-non-normal-field', 'validation-error');
expectFail('A neg unknown field', run('an-unknown', NATIVE, [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: 99, formula: '1' }]), 'unknown-field', 'validation-error');
expectFail('A neg unknown table', run('an-unknown-t', NATIVE, [{ op: 'set_field_auto_enter_calc', tableId: 999, fieldId: 1, formula: '1' }]), 'unknown-table', 'validation-error');
{
  const r = run('an-bad-formula', NATIVE, [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: 'NoSuchField + 1' }]);
  check('A neg bad formula refused as validation-error', !r.plan.ok && r.plan.category === 'validation-error', r.plan.ok ? 'unexpectedly ok' : `${r.plan.category}/${r.plan.code}`);
}
{
  const r = run('an-syntax', NATIVE, [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: 'Item & ' }]);
  check('A neg syntax error refused', !r.plan.ok, r.plan.ok ? 'unexpectedly ok' : `${r.plan.category}/${r.plan.code}`);
}
expectFail('A neg context TO of another table', run('an-ctx', NATIVE, [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, contextOccurrenceId: TO_CUSTOMERS, formula: '1' }]), 'context-occurrence-mismatch', 'validation-error');
expectFail('A neg missing formula', run('an-missing', NATIVE, [{ op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM }]), 'missing-formula', 'validation-error');

// ---------------------------------------------------------------------------
// L lookups: Orders::Item looks up Customers::Name through relationship 1
// ---------------------------------------------------------------------------
const l1 = run('l1-lookup', NATIVE, [
  { op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: TO_CUSTOMERS, sourceFieldId: CUST_NAME, ifNoMatch: 'none', doNotCopyEmpty: true } },
]);
if (expectOk('L1', l1)) {
  const lk = fld(l1.schema, ORDERS, ITEM)?.options?.autoEnter?.lookup;
  check('L1 lookup reads back (occurrence, field, fromId)', lk?.occurrenceId === TO_CUSTOMERS && lk?.fieldId === CUST_NAME && lk?.fromId === TO_ORDERS, JSON.stringify(lk));
  const k2 = k2Of(l1, ORDERS, ITEM);
  check('L1 k2[11] lookup bit 0x10, other bytes unchanged', k2[11] === 0x10 && sameExcept(origK2.item, k2, [11]), hex(k2));
  check('L1 k8 bytes', hex(l1.tree.child(ORDERS, 3, 5, ITEM).kv.get(8)) === '00000403d000020002010300000000000403d0000300', hex(l1.tree.child(ORDERS, 3, 5, ITEM).kv.get(8)));
  // Replace with another source field, then clear
  const l2 = run('l2-lookup-replace', l1.buf, [
    { op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: TO_CUSTOMERS, sourceFieldId: CUST_CITY } },
  ]);
  if (expectOk('L2', l2)) check('L2 replaced source field', fld(l2.schema, ORDERS, ITEM)?.options?.autoEnter?.lookup?.fieldId === CUST_CITY);
  const l3 = run('l3-lookup-clear', l1.buf, [{ op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: null }]);
  if (expectOk('L3 clear', l3)) {
    check('L3 lookup gone, k8 removed, k2 restored', !fld(l3.schema, ORDERS, ITEM)?.options?.autoEnter?.lookup && !l3.tree.child(ORDERS, 3, 5, ITEM).kv.has(8) && sameExcept(origK2.item, k2Of(l3, ORDERS, ITEM), []), hex(k2Of(l3, ORDERS, ITEM)));
  }
}
// Lookup into a number field from a number field (Orders::OrderNo <- Customers::CustomerNo)
const l4 = run('l4-lookup-number', NATIVE, [{ op: 'set_field_lookup', tableId: ORDERS, fieldId: ORDER_NO, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: TO_CUSTOMERS, sourceFieldId: 2 } }]);
if (expectOk('L4', l4)) check('L4 number lookup reads back', fld(l4.schema, ORDERS, ORDER_NO)?.options?.autoEnter?.lookup?.fieldId === 2);
// Every ifNoMatch mode: none is written; the undecoded modes are refused
for (const mode of ['nextLower', 'nextHigher']) {
  expectFail(`L ifNoMatch ${mode}`, run(`ln-${mode}`, NATIVE, [{ op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: TO_CUSTOMERS, sourceFieldId: CUST_NAME, ifNoMatch: mode } }]), 'lookup-no-match-encoding-undecoded', 'unsupported');
}
expectFail('L ifNoMatch constant', run('ln-constant', NATIVE, [{ op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: TO_CUSTOMERS, sourceFieldId: CUST_NAME, ifNoMatch: 'constant', constant: 'n/a' } }]), 'lookup-no-match-encoding-undecoded', 'unsupported');
expectFail('L ifNoMatch constant without value', run('ln-constant-missing', NATIVE, [{ op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: TO_CUSTOMERS, sourceFieldId: CUST_NAME, ifNoMatch: 'constant' } }]), 'invalid-lookup-constant', 'validation-error');
expectFail('L copy empty', run('ln-copy-empty', NATIVE, [{ op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: TO_CUSTOMERS, sourceFieldId: CUST_NAME, doNotCopyEmpty: false } }]), 'lookup-copy-empty-encoding-undecoded', 'unsupported');
expectFail('L unrelated source TO', run('ln-unrelated', NATIVE, [
  { op: 'add_table_occurrence', handle: 'loneTo', name: 'W2 Lone Customers', tableId: CUSTOMERS },
  { op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: '$loneTo', sourceFieldId: CUST_NAME } },
]), 'lookup-source-not-related', 'validation-error');
expectFail('L unknown source field', run('ln-field', NATIVE, [{ op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: TO_CUSTOMERS, sourceFieldId: 99 } }]), 'unknown-field', 'validation-error');
expectFail('L calc field', run('ln-calc', NATIVE, [{ op: 'set_field_lookup', tableId: CUSTOMERS, fieldId: NAME_UPPER, lookup: null }]), 'lookup-on-non-normal-field', 'validation-error');
expectFail('L context TO mismatch', run('ln-ctx', NATIVE, [{ op: 'set_field_lookup', tableId: ORDERS, fieldId: ITEM, lookup: { contextOccurrenceId: TO_CUSTOMERS, sourceOccurrenceId: TO_ORDERS, sourceFieldId: ITEM } }]), 'context-occurrence-mismatch', 'validation-error');

// ---------------------------------------------------------------------------
// V validation calculation + calculated custom message on Orders::Amount
// ---------------------------------------------------------------------------
const v1 = run('v1-validation-short', NATIVE, [
  { op: 'set_field_validation_calc', tableId: ORDERS, fieldId: AMOUNT, formula: 'Amount > 0', messageFormula: '"Amount must be positive, not " & Amount', alwaysValidate: true, allowOverride: false },
]);
if (expectOk('V1', v1)) {
  const v = fld(v1.schema, ORDERS, AMOUNT)?.options?.validation;
  check('V1 validation calculation reads back', v?.calculation === 'Amount > 0', JSON.stringify(v));
  check('V1 message calculation reads back', v?.messageCalculation === true && v?.message === '"Amount must be positive, not " & Amount', v?.message);
  check('V1 always + strict', v?.always === true && v?.strict === true);
  const k2 = k2Of(v1, ORDERS, AMOUNT);
  check('V1 k2[14] 0x84, k2[15] 0x85, other bytes unchanged', k2[14] === 0x84 && k2[15] === 0x85 && sameExcept(origK2.amount, k2, [14, 15]), hex(k2));
  check('V1 child 25 and child 32 k4 = 03 d0 00 03', hex(v1.tree.child(ORDERS, 3, 5, AMOUNT, 25)?.kv.get(4)) === '03d00003' && hex(v1.tree.child(ORDERS, 3, 5, AMOUNT, 32)?.kv.get(4)) === '03d00003');

  // V2 long + segment forms, applied in remote order too
  const longOps = [{ op: 'set_field_validation_calc', tableId: ORDERS, fieldId: AMOUNT, formula: `Amount > 0 and Item <> "${LONG_LIT}"`, messageFormula: `"${SEG_LIT}"` }];
  const verifyLong = (schema, tree, tag) => {
    const v = fld(schema, ORDERS, AMOUNT)?.options?.validation;
    check(`${tag}: long validation formula`, v?.calculation === `Amount > 0 and Item <> "${LONG_LIT}"`);
    check(`${tag}: segment message formula`, v?.message === `"${SEG_LIT}"` && v?.messageCalculation === true);
    check(`${tag}: options kept (always, strict)`, v?.always === true && v?.strict === true);
    const c25 = tree.child(ORDERS, 3, 5, AMOUNT, 25);
    const c32 = tree.child(ORDERS, 3, 5, AMOUNT, 32);
    check(`${tag}: child 25 long, no inline k5`, !!c25?.child(5) && !c25.kv.has(5) && !c25.segments.has(5));
    check(`${tag}: child 32 segment, no kv k5`, !!c32?.segments.has(5) && !c32.kv.has(5));
  };
  remoteOrderCheck('V2 long (remote order)', v1.buf, longOps, verifyLong);
  const v2 = run('v2-validation-long', v1.buf, longOps);
  if (expectOk('V2', v2)) {
    verifyLong(v2.schema, v2.tree, 'V2');
    // V3 clear both, and options flipped
    const clearOps = [{ op: 'set_field_validation_calc', tableId: ORDERS, fieldId: AMOUNT, formula: null, messageFormula: null, alwaysValidate: false, allowOverride: true }];
    const verifyClear = (schema, tree, tag) => {
      check(`${tag}: validation fully cleared`, !fld(schema, ORDERS, AMOUNT)?.options?.validation, JSON.stringify(fld(schema, ORDERS, AMOUNT)?.options?.validation));
      const left = [25, 32].reduce((n, c) => {
        const node = tree.child(ORDERS, 3, 5, AMOUNT, c);
        return n + (node ? node.kv.size + node.segments.size + (node.child(5)?.kv.size ?? 0) + (node.child(5)?.segments.size ?? 0) + (node.child(6)?.kv.size ?? 0) + (node.child(6)?.segments.size ?? 0) : 0);
      }, 0);
      check(`${tag}: child 25/32 leaves removed`, left === 0, `${left} left`);
      check(`${tag}: k2 restored`, sameExcept(origK2.amount, Buffer.from(tree.child(ORDERS, 3, 5, AMOUNT).kv.get(2)), []));
    };
    remoteOrderCheck('V3 clear (remote order)', v2.buf, clearOps, verifyClear);
    const v3 = run('v3-validation-clear', v2.buf, clearOps);
    if (expectOk('V3', v3)) verifyClear(v3.schema, v3.tree, 'V3');
    // V4 clear only the message calc while a plain text message (k24) exists: custom message bit stays
    const v4 = run('v4-message-text-kept', v2.buf, [
      { op: 'update_field', tableId: ORDERS, fieldId: AMOUNT, validation: { message: 'Plain text message' } },
      { op: 'set_field_validation_calc', tableId: ORDERS, fieldId: AMOUNT, formula: 'Amount > 1', messageFormula: '"calc message"' },
      { op: 'set_field_validation_calc', tableId: ORDERS, fieldId: AMOUNT, messageFormula: null },
    ]);
    if (expectOk('V4', v4)) {
      const v = fld(v4.schema, ORDERS, AMOUNT)?.options?.validation;
      check('V4 text message shown, calc message gone, calc rule kept', v?.message === 'Plain text message' && !v?.messageCalculation && v?.calculation === 'Amount > 1', JSON.stringify(v));
    }
  }
}
// V5 option-only update (no formula)
const v5 = run('v5-validation-options-only', NATIVE, [{ op: 'set_field_validation_calc', tableId: ORDERS, fieldId: ITEM, alwaysValidate: true }]);
if (expectOk('V5', v5)) check('V5 always only', fld(v5.schema, ORDERS, ITEM)?.options?.validation?.always === true && !fld(v5.schema, ORDERS, ITEM)?.options?.validation?.calculation);

// V negatives
expectFail('V neg global field', run('vn-global', NATIVE, [
  { op: 'create_field', handle: 'g', tableId: ORDERS, name: 'W2 Global', type: 'number', global: true, index: 'none' },
  { op: 'set_field_validation_calc', tableId: ORDERS, fieldId: '$g', formula: '1' },
]), 'validation-on-global-field', 'validation-error');
expectFail('V neg calc field', run('vn-calc', NATIVE, [{ op: 'set_field_validation_calc', tableId: CUSTOMERS, fieldId: NAME_UPPER, formula: '1' }]), 'validation-on-non-normal-field', 'validation-error');
expectFail('V neg summary field', run('vn-summary', NATIVE, [
  { op: 'create_field', handle: 'sum', tableId: ORDERS, name: 'W2 Sum', kind: 'summary', type: 'number', summary: { type: 'total', fieldId: AMOUNT } },
  { op: 'set_field_validation_calc', tableId: ORDERS, fieldId: '$sum', formula: '1' },
]), 'validation-on-non-normal-field', 'validation-error');
expectFail('V neg empty update', run('vn-empty', NATIVE, [{ op: 'set_field_validation_calc', tableId: ORDERS, fieldId: AMOUNT }]), 'empty-validation-update', 'validation-error');
{
  const r = run('vn-bad-message', NATIVE, [{ op: 'set_field_validation_calc', tableId: ORDERS, fieldId: AMOUNT, formula: 'Amount > 0', messageFormula: 'Nope & ' }]);
  check('V neg bad message formula refuses the whole op', !r.plan.ok, r.plan.ok ? 'unexpectedly ok' : `${r.plan.category}/${r.plan.code}`);
}

// ---------------------------------------------------------------------------
// R relationship sort (relationship 1: left TO 130 Customers, right TO 131 Orders)
// ---------------------------------------------------------------------------
for (const [side, fieldId, order] of [['left', CUST_NAME, 'asc'], ['left', CUST_CITY, 'desc'], ['right', ITEM, 'asc'], ['right', AMOUNT, 'desc']]) {
  expectFail(`R ${side} ${order}`, run(`r-${side}-${order}`, NATIVE, [{ op: 'set_relationship_sort', relationshipId: 1, side, sort: [{ fieldId, order }] }]), 'relationship-sort-encoding-undecoded', 'unsupported');
}
for (const side of ['left', 'right']) {
  const r = run(`r-clear-${side}`, NATIVE, [{ op: 'set_relationship_sort', relationshipId: 1, side, sort: [] }]);
  if (expectOk(`R clear unsorted ${side}`, r)) {
    const res = r.plan.results.find((x) => x.op === 'set_relationship_sort');
    check(`R clear ${side} is a no-op`, res?.changed === false && r.schema.relationships.find((x) => x.id === 1)?.sorted === false, JSON.stringify(res));
  }
}
expectFail('R unknown sort field', run('rn-field', NATIVE, [{ op: 'set_relationship_sort', relationshipId: 1, side: 'right', sort: [{ fieldId: CUST_CITY + 50, order: 'asc' }] }]), 'unknown-field', 'validation-error');
expectFail('R bad side', run('rn-side', NATIVE, [{ op: 'set_relationship_sort', relationshipId: 1, side: 'middle', sort: [] }]), 'invalid-relationship-side', 'validation-error');
expectFail('R bad order', run('rn-order', NATIVE, [{ op: 'set_relationship_sort', relationshipId: 1, side: 'left', sort: [{ fieldId: CUST_NAME, order: 'up' }] }]), 'invalid-relationship-sort-order', 'validation-error');
expectFail('R value list missing', run('rn-vl', NATIVE, [{ op: 'set_relationship_sort', relationshipId: 1, side: 'left', sort: [{ fieldId: CUST_NAME, order: 'valueList' }] }]), 'missing-value-list', 'validation-error');
expectFail('R value list sort', run('rn-vl-ok', NATIVE, [
  { op: 'upsert_value_list', handle: 'vl', name: 'Sort Order', kind: 'custom', values: ['B', 'A'] },
  { op: 'set_relationship_sort', relationshipId: 1, side: 'left', sort: [{ fieldId: CUST_NAME, order: 'valueList', valueListId: '$vl' }] },
]), 'relationship-sort-encoding-undecoded', 'unsupported');
expectFail('R unknown relationship', run('rn-rel', NATIVE, [{ op: 'set_relationship_sort', relationshipId: 99, side: 'left', sort: [] }]), 'unknown-relationship', 'validation-error');

// ---------------------------------------------------------------------------
// M combined: auto-enter calc + lookup + validation calc on several fields in one transaction
// ---------------------------------------------------------------------------
const m1 = run('m1-combined', NATIVE, [
  { op: 'set_field_auto_enter_calc', tableId: ORDERS, fieldId: ITEM, formula: `"${SEG_LIT}"`, doNotReplaceExisting: false },
  { op: 'set_field_lookup', tableId: ORDERS, fieldId: ORDER_NO, lookup: { contextOccurrenceId: TO_ORDERS, sourceOccurrenceId: TO_CUSTOMERS, sourceFieldId: 2 } },
  { op: 'set_field_validation_calc', tableId: ORDERS, fieldId: AMOUNT, formula: 'Amount >= 0', messageFormula: '"no negatives"' },
]);
if (expectOk('M1', m1)) {
  check('M1 auto-enter', fld(m1.schema, ORDERS, ITEM)?.options?.autoEnter?.replaceExisting === true && fld(m1.schema, ORDERS, ITEM)?.calculation === `"${SEG_LIT}"`);
  check('M1 lookup', fld(m1.schema, ORDERS, ORDER_NO)?.options?.autoEnter?.lookup?.occurrenceId === TO_CUSTOMERS);
  check('M1 validation', fld(m1.schema, ORDERS, AMOUNT)?.options?.validation?.calculation === 'Amount >= 0');
}

function leafId(e) {
  const k = e.key.kind === 'kv' ? `kv${e.key.key}` : e.key.kind === 'segment' ? `seg${e.key.index}` : e.key.kind === 'kvlong' ? `kl${e.key.key.toString('hex')}` : e.key.kind === 'subtree' ? 'subtree' : `d${(e.key.matchData ?? e.data ?? Buffer.alloc(0)).toString('hex')}`;
  return `${e.path.map((s) => Buffer.from(s).toString('hex')).join('.')}|${k}`;
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (outDir) {
  writeFileSync(join(outDir, 'results.json'), JSON.stringify(results, null, 2));
  writeFileSync(join(outDir, 'candidates.txt'), `${written.join('\n')}\n`);
}
process.exit(failed.length ? 1 : 0);
