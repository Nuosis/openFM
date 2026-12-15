#!/usr/bin/env node
// Wave 2D offline eval: custom functions, File Options, external data sources, container base directories, custom
// menus and custom menu sets. Drives planDesignTransaction (mutateCatalog + reader readback) over copies of fixture
// .fmp12 files and checks every op registered by src/native/design-meta.ts and src/native/design-menus.ts through
// readSchema(). Every multi-op scenario is also replayed puts-before-deletes (the fms-wire executor's order) and must
// read back identically.
//
// Usage: node --no-warnings evals/design-meta-menus.mjs [--out <dir>]
//   --out writes each candidate .fmp12 (for FMDeveloperTool --checkConsistency) and results.json.
// Exit code 0 when every check passes.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree } from '../vendor/fmp12-reader/src/index.ts';
import { metadataTree, readSchema } from '../vendor/fmp12-reader/src/schema.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { planDesignEdits, planDesignTransaction } from '../src/native/design-write.ts';
import { mutateCatalog } from '../src/native/catalog-chunks.ts';
import { encodeSerialKey } from '../src/native/encode.ts';
import { compileSafeWirePlan } from '../src/fms-wire/hbam.ts';
import '../src/native/design-calc.ts';
import '../src/native/design-script.ts';
import '../src/native/design-schema-ext.ts';
import '../src/native/design-meta.ts';
import '../src/native/design-menus.ts';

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

const fixture = (rel) => readFileSync(join(REPO, rel));

function snapshotOf(buf, label) {
  const db = new FmpDatabase(bufferSource(buf));
  const root = buildTree(db.file, () => true);
  const cat = buildCatalog(db.schema, 'MDY', new Map());
  const pres = Presentation.fromTree(root, db.schema, cat);
  return {
    db,
    root,
    snap: {
      database: label,
      generation: { seq: 1, mtimeMs: 0, size: buf.length, inode: 0, openedAt: '' },
      catalog: () => cat,
      presentation: () => pres,
      designSchema: () => db.schema,
    },
  };
}

/** The design state this eval compares between edit orders. */
function metaView(buf) {
  const file = new FmpDatabase(bufferSource(buf)).file;
  const s = readSchema(file);
  const t = metadataTree(file);
  const idx = (...p) => {
    const n = t.child(...p);
    if (!n) return null;
    return {
      kv: [...n.kv].map(([k, v]) => `${k}=${Buffer.from(v).toString('hex')}`).filter((x) => !x.startsWith('31875=')).sort(),
      kl: n.kvLong.map((e) => `${Buffer.from(e.key).toString('hex')}>${Buffer.from(e.data).toString('hex')}`).sort(),
      d: n.data.map((d) => Buffer.from(d).toString('hex')).sort(),
    };
  };
  return JSON.stringify({
    customFunctions: s.customFunctions,
    dataSources: s.dataSources,
    containerDirectories: s.containerDirectories,
    customMenus: s.customMenus,
    customMenuSets: s.customMenuSets,
    defaultMenuSetId: s.defaultMenuSetId,
    fileOptions: s.fileOptions,
    k24: t.child(2)?.kv.get(24) ? Buffer.from(t.child(2).kv.get(24)).toString('hex') : null,
    idx: [16, 32, 38, 64, 65].map((c) => [idx(c, 1), idx(c, 1, 1), idx(c, 1, 3), idx(c, 1, 7)]),
  });
}

const pathKey = (p) => p.map((s) => Buffer.from(s).toString('hex')).join('.');
function leafId(e) {
  const k = e.key.kind === 'kv' ? `kv${e.key.key}` : e.key.kind === 'segment' ? `seg${e.key.index}` : e.key.kind === 'kvlong' ? `kl${e.key.key.toString('hex')}` : `d${(e.key.matchData ?? e.data ?? Buffer.alloc(0)).toString('hex')}`;
  return `${pathKey(e.path)}|${k}`;
}

/** Plans ops against `buf`; writes the candidate; replays the edits puts-before-deletes and compares. */
function run(label, buf, ops) {
  const { db, root, snap } = snapshotOf(buf, label);
  const plan = planDesignTransaction(buf, snap, ops, 'Admin');
  if (!plan.ok) return { plan, buf, schema: undefined, tree: undefined };
  const cdb = new FmpDatabase(bufferSource(plan.candidate));
  if (outDir) writeFileSync(join(outDir, `${label}.fmp12`), plan.candidate);
  const r = { plan, buf: plan.candidate, schema: readSchema(cdb.file), tree: metadataTree(cdb.file) };
  const planned = planDesignEdits(db, snap, ops, 'Admin', buf);
  if (check(`${label}: planDesignEdits ok`, planned.ok, planned.ok ? '' : `${planned.code}: ${planned.message}`)) {
    const puts = planned.edits.filter((e) => e.op === 'put');
    // Judge the final wire effect (what the fms-wire executor uploads), so superseded intermediate edits of a batch
    // (create then update, put then subtree delete of a deleted item) do not count against it.
    try {
      const wirePlan = compileSafeWirePlan(planned.edits, root);
      const putHex = new Set(wirePlan.leafPuts.map((l) => l.targetKey.toString('hex')));
      const leafBoth = wirePlan.deletes.filter((d) => !d.subtree && putHex.has(d.targetKey.toString('hex')));
      check(`${label}: wire plan has no leaf both put and deleted`, leafBoth.length === 0, leafBoth.map((d) => pathKey(d.fullPath)).slice(0, 3).join(', '));
      const shadowing = wirePlan.deletes.filter(
        (d) => d.subtree && wirePlan.leafPuts.some((l) => l.fullPath.length >= d.fullPath.length && d.fullPath.every((seg, i) => Buffer.from(seg).equals(Buffer.from(l.fullPath[i])))),
      );
      check(`${label}: wire plan has no subtree delete shadowing a leaf put`, shadowing.length === 0, shadowing.map((d) => pathKey(d.fullPath)).join(', '));
    } catch (err) {
      check(`${label}: compileSafeWirePlan`, false, err instanceof Error ? err.message : String(err));
    }
    try {
      const inOrder = mutateCatalog(buf, planned.edits).file;
      const wire = mutateCatalog(buf, [...puts, ...planned.edits.filter((e) => e.op === 'delete')]).file;
      check(`${label}: puts-before-deletes reads back the same`, metaView(inOrder) === metaView(wire));
    } catch (err) {
      check(`${label}: mutateCatalog replay`, false, err instanceof Error ? err.message : String(err));
    }
  }
  return r;
}

function expectOk(name, r) {
  check(`${name}: plan ok`, r.plan.ok, r.plan.ok ? '' : `${r.plan.category}/${r.plan.code}: ${r.plan.message}`);
  return r.plan.ok;
}

function expectFail(name, buf, ops, code, category) {
  const { snap } = snapshotOf(buf, name);
  const plan = planDesignTransaction(buf, snap, ops, 'Admin');
  const ok = !plan.ok && plan.code === code && (!category || plan.category === category);
  check(`${name}: refused ${category ?? ''}/${code}`, ok, plan.ok ? 'unexpectedly ok' : `${plan.category}/${plan.code}: ${plan.message}`);
}

const squash = (s) => (s ?? '').replace(/\s+/g, '');
const handleOf = (r, h) => (r.plan.ok ? r.plan.handles[h] : undefined);
const cfByName = (s, n) => s.customFunctions.find((c) => c.name === n);
const dsByName = (s, n) => s.dataSources.find((d) => d.name === n);
const menuByName = (s, n) => s.customMenus.find((m) => m.name === n);
const setByName = (s, n) => s.customMenuSets.find((m) => m.name === n);
const hex = (b) => (b ? Buffer.from(b).toString('hex') : undefined);
const ordinalIds = (tree, cat) => (tree.child(cat, 1, 3)?.kvLong ?? []).map((e) => [Buffer.from(e.key).readUInt32BE(0), Buffer.from(e.data).toString('hex')]);
const denseOrdinals = (tree, cat) => ordinalIds(tree, cat).every(([k], i) => k === i + 1);

const FLICKS = fixture('fixtures/inputs/Flicks.fmp12');
const CHARTS = fixture('fixtures/inputs/Charts.fmp12');
const NATIVE = fixture('fixtures/originals/NativeCore-schema.fmp12');
const flicks0 = readSchema(new FmpDatabase(bufferSource(FLICKS)).file);
const charts0 = readSchema(new FmpDatabase(bufferSource(CHARTS)).file);

// ============================================================================
// CF1: custom functions — simple, multi-param, recursive, calling a batch-created function, Let inside, >228 B body
// ============================================================================
const LONG_TEXT = 'x'.repeat(400);
const cf1 = run('cf1-create', FLICKS, [
  { op: 'upsert_custom_function', handle: 'pi', name: 'W2_PiApprox', parameters: [], formula: '3.14159' },
  { op: 'upsert_custom_function', handle: 'add', name: 'W2_Add', parameters: ['a', 'b'], formula: 'a + b' },
  { op: 'upsert_custom_function', handle: 'fact', name: 'W2_Fact', parameters: ['n'], formula: 'If ( n <= 1 ; 1 ; n * W2_Fact ( n - 1 ) )' },
  { op: 'upsert_custom_function', handle: 'twice', name: 'W2_Twice', parameters: ['x'], formula: 'W2_Add ( x ; x )' },
  { op: 'upsert_custom_function', handle: 'let', name: 'W2_Let', parameters: ['p', 'q'], formula: 'Let ( [ y = p * 2 ] ; y + q )' },
  { op: 'upsert_custom_function', handle: 'long', name: 'W2_Long', parameters: ['t'], formula: `t & "${LONG_TEXT}"` },
]);
if (expectOk('CF1', cf1)) {
  const s = cf1.schema;
  const want = {
    W2_PiApprox: [[], '3.14159'],
    W2_Add: [['a', 'b'], 'a + b'],
    W2_Fact: [['n'], 'If ( n <= 1 ; 1 ; n * W2_Fact ( n - 1 ) )'],
    W2_Twice: [['x'], 'W2_Add ( x ; x )'],
    W2_Let: [['p', 'q'], 'Let ( [ y = p * 2 ] ; y + q )'],
    W2_Long: [['t'], `t & "${LONG_TEXT}"`],
  };
  for (const [name, [params, formula]] of Object.entries(want)) {
    const cf = cfByName(s, name);
    check(`CF1 ${name} reads back`, cf && JSON.stringify(cf.parameters) === JSON.stringify(params) && squash(cf.formula) === squash(formula), JSON.stringify(cf));
  }
  const factId = handleOf(cf1, 'fact');
  const fact = cf1.tree.child(16, 5, factId, 35);
  const factK6 = fact?.kv.get(6) ?? fact?.segments.get(6);
  const factIdBytes = encodeSerialKey(factId).subarray(1);
  const factRef = Buffer.concat([Buffer.of(0x1c, 0x00, 0x01, 0x14, factIdBytes.length + 1, factIdBytes.length), factIdBytes]).toString('hex');
  check('CF1 recursive call stored as custom function token with own id', hex(factK6)?.includes(factRef), `${factRef} in ${hex(factK6)}`);
  check('CF1 parameter reference is slot 0 (18 00 00)', hex(factK6)?.includes('180000'), hex(factK6));
  check('CF1 body has no k4', fact && !fact.kv.has(4));
  const letNode = cf1.tree.child(16, 5, handleOf(cf1, 'let'), 35);
  const letK6 = hex(letNode?.kv.get(6) ?? letNode?.segments.get(6));
  check('CF1 Let variable numbered after the 2 parameters (slot 2)', letK6?.startsWith('df0001') && letK6.includes('180002') && letK6.includes('180000') && letK6.includes('180001'), letK6);
  const longNode = cf1.tree.child(16, 5, handleOf(cf1, 'long'), 35);
  check('CF1 >228 B body stored outside an inline kv', longNode && !longNode.kv.has(5) && (longNode.segments.has(5) || longNode.child(5)));
  const cfNode = cf1.tree.child(16, 5, handleOf(cf1, 'add'));
  check('CF1 node keys k16/k32/k33/k36/k216', cfNode && ['16', '32', '33', '36', '216'].every((k) => cfNode.kv.has(Number(k))), cfNode ? [...cfNode.kv.keys()].join(',') : 'missing');
  check('CF1 header count 6', hex(cf1.tree.child(16, 1)?.kv.get(4)) === '00000006');
  check('CF1 ordinals dense 1..6', ordinalIds(cf1.tree, 16).length === 6 && denseOrdinals(cf1.tree, 16), JSON.stringify(ordinalIds(cf1.tree, 16)));
  check('CF1 name index has 6 entries', (cf1.tree.child(16, 1, 1)?.kvLong.length ?? 0) === 6);
  check('CF1 id set has 6 entries', (cf1.tree.child(16, 1, 7)?.data.length ?? 0) === 6);

  // CF2: update (rename + parameters + formula), formula-only update, delete
  const addId = handleOf(cf1, 'add');
  const cf2 = run('cf2-update-delete', cf1.buf, [
    { op: 'upsert_custom_function', customFunctionId: addId, name: 'W2_Sum3', parameters: ['a', 'b', 'c'], formula: 'a + b + c' },
    { op: 'upsert_custom_function', customFunctionId: handleOf(cf1, 'long'), formula: 't & "short"' },
    { op: 'delete_custom_function', customFunctionId: handleOf(cf1, 'pi') },
  ]);
  if (expectOk('CF2', cf2)) {
    const s2 = cf2.schema;
    const sum = cfByName(s2, 'W2_Sum3');
    check('CF2 rename + new parameters + formula', sum?.id === addId && JSON.stringify(sum.parameters) === '["a","b","c"]' && squash(sum.formula) === 'a+b+c', JSON.stringify(sum));
    check('CF2 old name gone', !cfByName(s2, 'W2_Add'));
    check('CF2 long body shrunk to inline', squash(cfByName(s2, 'W2_Long')?.formula) === squash('t & "short"'));
    const ln = cf2.tree.child(16, 5, handleOf(cf1, 'long'), 35);
    check('CF2 long child parts removed', ln && !ln.child(5)?.kv.has(1) && !ln.child(5)?.segments.has(1));
    check('CF2 deleted function gone', !cfByName(s2, 'W2_PiApprox') && !cf2.tree.child(16, 5, handleOf(cf1, 'pi')));
    check('CF2 header count 5', hex(cf2.tree.child(16, 1)?.kv.get(4)) === '00000005');
    check('CF2 ordinals dense after delete', ordinalIds(cf2.tree, 16).length === 5 && denseOrdinals(cf2.tree, 16), JSON.stringify(ordinalIds(cf2.tree, 16)));
    check('CF2 name index 5 entries', (cf2.tree.child(16, 1, 1)?.kvLong.length ?? 0) === 5);
    check('CF2 W2_Twice still calls the renamed function', squash(cfByName(s2, 'W2_Twice')?.formula) === squash('W2_Sum3 ( x ; x )') || squash(cfByName(s2, 'W2_Twice')?.formula).startsWith('W2_Sum3('), cfByName(s2, 'W2_Twice')?.formula);
  }
}
// B3 regression: a parameters-only update recompiles the latest formula of the transaction, for a function created in
// the batch and for an existing one whose formula was edited earlier in the batch.
const cfB3 = run('cf-b3-batch-params', FLICKS, [
  { op: 'upsert_custom_function', handle: 'b3', name: 'W2_B3', parameters: ['x'], formula: 'x * 2' },
  { op: 'upsert_custom_function', customFunctionId: '$b3', formula: 'x * 3' },
  { op: 'upsert_custom_function', customFunctionId: '$b3', parameters: ['x', 'z'] },
]);
if (expectOk('CF-B3 created in batch', cfB3)) {
  const cf = cfByName(cfB3.schema, 'W2_B3');
  check('CF-B3 created in batch: parameters-only update keeps x * 3', squash(cf?.formula) === 'x*3' && JSON.stringify(cf?.parameters) === '["x","z"]', JSON.stringify(cf));
}
if (cf1.plan.ok) {
  const cfB3b = run('cf-b3-existing-params', cf1.buf, [
    { op: 'upsert_custom_function', customFunctionId: handleOf(cf1, 'twice'), formula: 'x * 3' },
    { op: 'upsert_custom_function', customFunctionId: handleOf(cf1, 'twice'), parameters: ['x', 'z'] },
  ]);
  if (expectOk('CF-B3 existing', cfB3b)) {
    const cf = cfByName(cfB3b.schema, 'W2_Twice');
    check('CF-B3 existing: parameters-only update keeps x * 3 (not the pre-transaction body)', squash(cf?.formula) === 'x*3' && JSON.stringify(cf?.parameters) === '["x","z"]', JSON.stringify(cf));
  }
}

expectFail('CF arity mismatch', FLICKS, [
  { op: 'upsert_custom_function', name: 'W2_Add', parameters: ['a', 'b'], formula: 'a + b' },
  { op: 'upsert_custom_function', name: 'W2_Bad', parameters: ['x'], formula: 'W2_Add ( x )' },
], 'invalid-calc-arity', 'validation-error');
expectFail('CF duplicate name', FLICKS, [
  { op: 'upsert_custom_function', name: 'W2_Dup', parameters: [], formula: '1' },
  { op: 'upsert_custom_function', name: 'W2_Dup', parameters: [], formula: '2' },
], 'duplicate-custom-function-name', 'conflict');
expectFail('CF unknown name in body', FLICKS, [
  { op: 'upsert_custom_function', name: 'W2_Unk', parameters: ['a'], formula: 'a + nope' },
], 'unknown-calc-field');

// A batch-created custom function is callable from a field calculation in the same batch.
const cf3 = run('cf3-field-calc-calls-cf', NATIVE, [
  { op: 'upsert_custom_function', name: 'W2_Double', parameters: ['v'], formula: 'v * 2' },
  { op: 'set_field_calculation', tableId: 131, name: 'W2 Uses CF', resultType: 'number', formula: 'W2_Double ( 21 )' },
]);
if (expectOk('CF3', cf3)) {
  const f = cf3.schema.tables.find((t) => t.id === 131)?.fields.find((x) => x.name === 'W2 Uses CF');
  check('CF3 field calculation decodes the batch-created function', squash(f?.calculation) === 'W2_Double(21)', f?.calculation);
}

// ============================================================================
// FO: File Options ([2] k24) — set scripts and layout, clear individually, untouched bytes preserved
// ============================================================================
function k24Parts(buf) {
  const b = Buffer.from(metadataTree(new FmpDatabase(bufferSource(buf)).file).child(2).kv.get(24));
  let at = 6;
  for (let i = 0; i < 3; i++) at += b[at] + 1;
  return { head: b.subarray(0, 6).toString('hex'), tail: b.subarray(at).toString('hex') };
}
const chartsK24 = k24Parts(CHARTS);
const s1 = charts0.scripts[0].id;
const s2 = charts0.scripts[1].id;
const lay = charts0.layouts[0].id;
const fo1 = run('fo1-set', CHARTS, [{ op: 'update_file_options', onFirstWindowOpenScriptId: s1, onLastWindowCloseScriptId: s2, openLayoutId: lay }]);
if (expectOk('FO1', fo1)) {
  const fo = fo1.schema.fileOptions;
  check('FO1 open/close scripts and layout read back', fo?.onFirstWindowOpen?.scriptId === s1 && fo?.onLastWindowClose?.scriptId === s2 && fo?.openLayoutId === lay, JSON.stringify(fo));
  const p = k24Parts(fo1.buf);
  check('FO1 6 header bytes and trailing bytes preserved', p.head === chartsK24.head && p.tail === chartsK24.tail, `${p.head}/${p.tail} vs ${chartsK24.head}/${chartsK24.tail}`);
  const fo2 = run('fo2-clear-one', fo1.buf, [{ op: 'update_file_options', onFirstWindowOpenScriptId: null }]);
  if (expectOk('FO2', fo2)) {
    const f2 = fo2.schema.fileOptions;
    check('FO2 cleared open script only', !f2?.onFirstWindowOpen && f2?.onLastWindowClose?.scriptId === s2 && f2?.openLayoutId === lay, JSON.stringify(f2));
    const fo3 = run('fo3-clear-rest', fo2.buf, [{ op: 'update_file_options', onLastWindowCloseScriptId: null, openLayoutId: null }]);
    if (expectOk('FO3', fo3)) {
      check('FO3 everything cleared', fo3.schema.fileOptions === undefined, JSON.stringify(fo3.schema.fileOptions));
      const p3 = k24Parts(fo3.buf);
      check('FO3 header and tail still preserved', p3.head === chartsK24.head && p3.tail === chartsK24.tail);
    }
  }
}
const bigScript = flicks0.scripts.find((s) => s.id >= 0x80)?.id;
const fo4 = run('fo4-multibyte-script', FLICKS, [{ op: 'update_file_options', onFirstWindowOpenScriptId: bigScript }]);
if (expectOk('FO4', fo4)) {
  check('FO4 script id >= 128 round-trips', fo4.schema.fileOptions?.onFirstWindowOpen?.scriptId === bigScript && fo4.schema.fileOptions?.openLayoutId === flicks0.fileOptions?.openLayoutId, JSON.stringify(fo4.schema.fileOptions));
}
expectFail('FO unknown script', CHARTS, [{ op: 'update_file_options', onFirstWindowOpenScriptId: 9999 }], 'unknown-script', 'validation-error');
expectFail('FO unknown layout', CHARTS, [{ op: 'update_file_options', openLayoutId: 9999 }], 'unknown-layout', 'validation-error');

// ============================================================================
// DS: external data sources (catalog 32)
// ============================================================================
const ds1 = run('ds1-create', FLICKS, [
  { op: 'upsert_data_source', handle: 'ds', name: 'W2 Other', paths: ['file:Other.fmp12', 'fmnet:/host.example/Other'] },
]);
if (expectOk('DS1', ds1)) {
  const d = dsByName(ds1.schema, 'W2 Other');
  check('DS1 multi-path source reads back', d && JSON.stringify(d.paths) === JSON.stringify(['file:Other.fmp12', 'fmnet:/host.example/Other']), JSON.stringify(d));
  check('DS1 existing sources untouched', JSON.stringify(flicks0.dataSources) === JSON.stringify(ds1.schema.dataSources.filter((x) => x.name !== 'W2 Other')));
  check('DS1 header count 3 + dense ordinals', hex(ds1.tree.child(32, 1)?.kv.get(4)) === '00000003' && ordinalIds(ds1.tree, 32).length === 3 && denseOrdinals(ds1.tree, 32));
  const id = handleOf(ds1, 'ds');
  const ds2 = run('ds2-update', ds1.buf, [{ op: 'upsert_data_source', dataSourceId: id, name: 'W2 Renamed', paths: ['file:Renamed.fmp12'] }]);
  if (expectOk('DS2', ds2)) {
    const d2 = dsByName(ds2.schema, 'W2 Renamed');
    check('DS2 rename + paths', d2?.id === id && JSON.stringify(d2.paths) === '["file:Renamed.fmp12"]' && !dsByName(ds2.schema, 'W2 Other'), JSON.stringify(d2));
    check('DS2 name index still 3 entries', (ds2.tree.child(32, 1, 1)?.kvLong.length ?? 0) === 3);
    const ds3 = run('ds3-delete', ds2.buf, [{ op: 'delete_data_source', dataSourceId: id }]);
    if (expectOk('DS3', ds3)) {
      check('DS3 deleted', !ds3.schema.dataSources.some((x) => x.id === id) && JSON.stringify(ds3.schema.dataSources) === JSON.stringify(flicks0.dataSources));
      check('DS3 header count 2 + dense ordinals', hex(ds3.tree.child(32, 1)?.kv.get(4)) === '00000002' && ordinalIds(ds3.tree, 32).length === 2 && denseOrdinals(ds3.tree, 32));
    }
  }
}
expectFail('DS bad path', FLICKS, [{ op: 'upsert_data_source', name: 'W2 Bad', paths: ['Other.fmp12'] }], 'invalid-data-source-path', 'validation-error');

// ============================================================================
// CD: container base directories (catalog 38)
// ============================================================================
const cd1 = run('cd1-create', FLICKS, [{ op: 'upsert_container_directory', handle: 'dir', path: 'W2Files/' }]);
if (expectOk('CD1', cd1)) {
  const dirs = cd1.schema.containerDirectories ?? [];
  const id = handleOf(cd1, 'dir');
  check('CD1 new directory reads back', dirs.some((d) => d.id === id && d.path === 'W2Files/') && id === 1, JSON.stringify(dirs));
  check('CD1 default directory untouched', JSON.stringify(dirs.find((d) => d.id === 0)) === JSON.stringify(flicks0.containerDirectories?.find((d) => d.id === 0)));
  check('CD1 header k0 last id 1 and count 2', hex(cd1.tree.child(38, 1)?.kv.get(0)) === '0400000001' && hex(cd1.tree.child(38, 1)?.kv.get(4)) === '00000002');
  const cd2 = run('cd2-update', cd1.buf, [{ op: 'upsert_container_directory', directoryId: id, path: 'W2Moved/Sub/' }]);
  if (expectOk('CD2', cd2)) {
    check('CD2 path updated', (cd2.schema.containerDirectories ?? []).some((d) => d.id === id && d.path === 'W2Moved/Sub/'));
    const cd3 = run('cd3-delete', cd2.buf, [{ op: 'delete_container_directory', directoryId: id }]);
    if (expectOk('CD3', cd3)) {
      check('CD3 deleted, default kept', JSON.stringify(cd3.schema.containerDirectories) === JSON.stringify(flicks0.containerDirectories));
      check('CD3 count back to 1', hex(cd3.tree.child(38, 1)?.kv.get(4)) === '00000001');
    }
  }
}
expectFail('CD delete default without force', FLICKS, [{ op: 'delete_container_directory', directoryId: 0 }], 'default-container-directory', 'conflict');

// ============================================================================
// MN: custom menus (catalog 65) and menu sets (catalog 64)
// ============================================================================
const script = flicks0.scripts[0].id;
const menusBefore = flicks0.customMenus.length;
const NEW_RECORD = 0xc3ed;
const FIND_MODE = 0xc006;
const mn1 = run('mn1-create', FLICKS, [
  { op: 'upsert_custom_menu', handle: 'sub', name: 'W2 Sub', items: [{ kind: 'command', commandId: FIND_MODE }, { kind: 'command', commandId: 0xc003 }] },
  {
    op: 'upsert_custom_menu', handle: 'main', name: 'W2 Main', basedOn: 2, comment: 'wave 2 menu', installWhenFormula: 'Get ( WindowMode ) = 0',
    items: [
      { kind: 'command', commandId: NEW_RECORD },
      { kind: 'command', commandId: NEW_RECORD, scriptId: script, titleFormula: '"Run " & "It"', installWhenFormula: 'Get ( WindowMode ) = 0', parameterFormula: '"p" & 1', shortcut: { key: 'R', modifiers: 4 } },
      { kind: 'separator' },
      { kind: 'submenu', submenuId: '$sub', titleFormula: '"More"' },
      { kind: 'command', scriptId: script },
      { kind: 'command', commandId: 0xc3f1, shortcut: { key: 'D', modifiers: 5 } },
      { kind: 'command', commandId: 0xc3ee },
      { kind: 'command', commandId: 0xc3ef },
    ],
  },
  { op: 'upsert_custom_menu_set', handle: 'set', name: 'W2 Set', comment: 'set comment', menuIds: ['$main', '$sub'] },
  { op: 'set_default_menu_set', menuSetId: '$set' },
]);
if (expectOk('MN1', mn1)) {
  const s = mn1.schema;
  const subId = handleOf(mn1, 'sub');
  const mainId = handleOf(mn1, 'main');
  const setId = handleOf(mn1, 'set');
  const sub = menuByName(s, 'W2 Sub');
  check('MN1 small menu reads back (k7 inline kv)', sub?.items.length === 2 && sub.items[0].commandId === FIND_MODE && sub.items[0].command === 'Find Mode' && mn1.tree.child(65, 5, subId)?.kv.has(7), JSON.stringify(sub));
  const main = menuByName(s, 'W2 Main');
  check('MN1 main menu basedOn/comment/installWhen', main?.basedOn === 2 && main.comment === 'wave 2 menu' && squash(main.installWhen) === squash('Get ( WindowMode ) = 0'), JSON.stringify({ ...main, items: undefined }));
  check('MN1 8 items, k7 stored as a segment (>228 B)', main?.items.length === 8 && mn1.tree.child(65, 5, mainId)?.segments.has(7) && !mn1.tree.child(65, 5, mainId)?.kv.has(7));
  const [a, b, c, d, e, f] = main?.items ?? [];
  check('MN1 plain command', a?.kind === 'command' && a.commandId === NEW_RECORD && a.command === 'New Record' && !a.scriptId && a.flags === 0, JSON.stringify(a));
  check(
    'MN1 script override with title/installWhen/parameter/shortcut',
    b?.kind === 'command' && b.commandId === NEW_RECORD && b.scriptId === script && squash(b.title) === squash('"Run " & "It"') && squash(b.installWhen) === squash('Get ( WindowMode ) = 0') && squash(b.parameter) === squash('"p" & 1') && b.shortcut?.key === 'R' && b.shortcut?.modifiers === 4 && b.flags === 0x0b,
    JSON.stringify(b),
  );
  check('MN1 separator', c?.kind === 'separator' && c.flags === 0, JSON.stringify(c));
  check('MN1 submenu with title', d?.kind === 'submenu' && d.submenuId === subId && d.submenu === 'W2 Sub' && squash(d.title) === '"More"', JSON.stringify(d));
  check('MN1 script-only item', e?.kind === 'command' && e.scriptId === script && !e.commandId && e.flags === 0x08, JSON.stringify(e));
  check('MN1 shortcut-only item', f?.shortcut?.key === 'D' && f.shortcut.modifiers === 5 && f.flags === 0x02, JSON.stringify(f));
  check('MN1 menus header count', hex(mn1.tree.child(65, 1)?.kv.get(4)) === (menusBefore + 2).toString(16).padStart(8, '0') && ordinalIds(mn1.tree, 65).length === menusBefore + 2 && denseOrdinals(mn1.tree, 65));
  const set = setByName(s, 'W2 Set');
  check('MN1 menu set reads back', set?.id === setId && set.comment === 'set comment' && JSON.stringify(set.menuIds) === JSON.stringify([mainId, subId]), JSON.stringify(set));
  check('MN1 default menu set', s.defaultMenuSetId === setId, String(s.defaultMenuSetId));
  check('MN1 set id is not 1', setId > 1);
  check('MN1 existing menus untouched', JSON.stringify(flicks0.customMenus) === JSON.stringify(s.customMenus.filter((m) => m.id !== subId && m.id !== mainId)));

  // MN2: update items (fewer, new title), rename, menu installWhen reset, set membership change
  const oldNodes = [...(mn1.tree.child(65, 5, mainId, 5)?.children.keys() ?? [])];
  const mn2 = run('mn2-update', mn1.buf, [
    { op: 'upsert_custom_menu', menuId: mainId, name: 'W2 Main Renamed', installWhenFormula: null, items: [{ kind: 'command', commandId: NEW_RECORD, titleFormula: '"Add"' }, { kind: 'separator' }] },
    { op: 'upsert_custom_menu_set', menuSetId: setId, menuIds: [mainId] },
  ]);
  if (expectOk('MN2', mn2)) {
    const m2 = menuByName(mn2.schema, 'W2 Main Renamed');
    check('MN2 renamed, items replaced', m2?.id === mainId && m2.items.length === 2 && squash(m2.items[0].title) === '"Add"' && m2.items[1].kind === 'separator' && !menuByName(mn2.schema, 'W2 Main'), JSON.stringify(m2));
    check('MN2 menu installWhen reset to always', m2 && m2.installWhen === undefined);
    check('MN2 k7 back to inline kv', mn2.tree.child(65, 5, mainId)?.kv.has(7) && !mn2.tree.child(65, 5, mainId)?.segments.has(7));
    const newNodes = [...(mn2.tree.child(65, 5, mainId, 5)?.children.keys() ?? [])];
    check('MN2 old item nodes removed', oldNodes.every((n) => !newNodes.includes(n)) && newNodes.length === 1, `${oldNodes} -> ${newNodes}`);
    check('MN2 set membership updated', JSON.stringify(setByName(mn2.schema, 'W2 Set')?.menuIds) === JSON.stringify([mainId]));

    // MN3: refusals, then forced menu delete, default reassignment, set delete
    expectFail('MN3 delete menu used by a set', mn2.buf, [{ op: 'delete_custom_menu', menuId: mainId }], 'custom-menu-in-use', 'conflict');
    expectFail('MN3 delete default set', mn2.buf, [{ op: 'delete_custom_menu_set', menuSetId: setId }], 'default-menu-set', 'conflict');
    expectFail('MN3 delete standard set', mn2.buf, [{ op: 'delete_custom_menu_set', menuSetId: 1 }], 'standard-menu-set', 'validation-error');
    expectFail('MN3 set with unknown menu', mn2.buf, [{ op: 'upsert_custom_menu_set', name: 'W2 Bad', menuIds: [99999] }], 'unknown-custom-menu', 'validation-error');
    const mn3 = run('mn3-delete', mn2.buf, [
      { op: 'delete_custom_menu', menuId: subId },
      { op: 'delete_custom_menu', menuId: mainId, force: true },
      { op: 'set_default_menu_set', menuSetId: 1 },
      { op: 'delete_custom_menu_set', menuSetId: setId },
    ]);
    if (expectOk('MN3', mn3)) {
      const s3 = mn3.schema;
      check('MN3 menus deleted', !s3.customMenus.some((m) => m.id === subId || m.id === mainId) && JSON.stringify(s3.customMenus) === JSON.stringify(flicks0.customMenus));
      check('MN3 set deleted, default back to 1', !s3.customMenuSets.some((x) => x.id === setId) && s3.defaultMenuSetId === 1, `${JSON.stringify(s3.customMenuSets)} ${s3.defaultMenuSetId}`);
      check('MN3 menus header count back', hex(mn3.tree.child(65, 1)?.kv.get(4)) === menusBefore.toString(16).padStart(8, '0') && denseOrdinals(mn3.tree, 65));
    }
  }
}
expectFail('MN submenu needs an existing menu', FLICKS, [{ op: 'upsert_custom_menu', name: 'W2 X', items: [{ kind: 'submenu', submenuId: 99999 }] }], 'unknown-custom-menu', 'validation-error');
expectFail('MN separator with a title', FLICKS, [{ op: 'upsert_custom_menu', name: 'W2 X', items: [{ kind: 'separator', titleFormula: '"x"' }] }], 'invalid-menu-separator', 'validation-error');

// Same-batch create -> update -> delete of a menu set and default reassignment on NativeCore (no 64.1 k0/k4).
const mn4 = run('mn4-batch', NATIVE, [
  { op: 'upsert_custom_menu', handle: 'm', name: 'W2 Batch Menu', items: [{ kind: 'command', commandId: NEW_RECORD }] },
  { op: 'upsert_custom_menu_set', handle: 's', name: 'W2 Batch Set', menuIds: ['$m'] },
  { op: 'upsert_custom_menu_set', menuSetId: '$s', name: 'W2 Batch Set 2' },
  { op: 'set_default_menu_set', menuSetId: '$s' },
]);
if (expectOk('MN4', mn4)) {
  const set = setByName(mn4.schema, 'W2 Batch Set 2');
  check('MN4 set created + renamed in one batch', set && set.id >= 2 && !setByName(mn4.schema, 'W2 Batch Set') && mn4.schema.defaultMenuSetId === set.id, JSON.stringify(mn4.schema.customMenuSets));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (outDir) writeFileSync(join(outDir, 'results.json'), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);
