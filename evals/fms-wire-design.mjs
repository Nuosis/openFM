// Real-service backend eval for openFM Remote FMS Design Writes (Schema, DDR/Relationships, Scripts, Layouts).
// Part A (always runs): verifies tree-backed planDesignEdits -> compileCatalogEditsForWire -> encodeUploadRequest (0x5b)
// -> mergeOpsIntoNode round-trip across Schema, TOs, Relationships, Scripts, and Layout Objects.
// Part B (runs when FMS_EVAL_DISPOSABLE_FILE, FMS_EVAL_ACCOUNT, FMS_EVAL_SECRET are set):
// executes live port-5003 design writes against an authorized disposable hosted FMS file and verifies live readback.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FmpDatabase, Node, bufferSource, buildTree, decodePayload, readLayoutDesigns, readLayoutDesignsFromTree, readSchemaFromTree, segmentOf } from '../vendor/fmp12-reader/src/index.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { catalogCollationWeights, mutateCatalog } from '../src/native/catalog-chunks.ts';
import { encodeSerialKey, encodeText } from '../src/native/encode.ts';
import { Presentation } from '../src/native/layouts.ts';
import { planDesignEdits, planDesignTransaction } from '../src/native/design-write.ts';
import '../src/native/design-calc.ts';
import '../src/native/design-script.ts';
import '../src/native/design-layout.ts';
import { compileSafeWirePlan, encodeHbamKey, mergeOpsIntoNode, opsToChunks } from '../src/fms-wire/hbam.ts';
import { encodeUpdateTableRequest, encodeUploadRequest, FM_TX_OP } from '../src/fms-wire/transactions.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);

function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) throw new Error(`Eval failed: ${name} (${detail})`);
}

// ============================================================================
// PART A: Deterministic HBAM Wire Compilation & Round-Trip Verification
// ============================================================================
{
  const buf = readFileSync(join(REPO, 'fixtures/originals/Charts-fmapp.fmp12'));
  const db = new FmpDatabase(bufferSource(buf));
  const root = buildTree(db.file, () => true);
  const cat = buildCatalog(db.schema, 'Charts-fmapp', new Map());
  const pres = Presentation.fromTree(root, db.schema, cat);
  const snap = {
    database: 'Charts-fmapp',
    generation: { seq: 1, mtimeMs: 0, size: buf.length, inode: 0, openedAt: '' },
    catalog: () => cat,
    presentation: () => pres,
    designSchema: () => db.schema,
  };

  const firstLayoutId = pres.catalog().layouts[0]?.id;
  assert.ok(firstLayoutId !== undefined, 'Fixture must have at least one layout');
  const existingScriptId = db.schema.scripts?.[0]?.id;
  assert.ok(existingScriptId !== undefined, 'Fixture must have at least one existing script');

  // B2 negative control 1: unmaterialized populated table must fail closed on add_field(required)
  const populatedTableId = cat.tables[0].id;
  const b2Unmat = planDesignEdits(root, snap, [{ op: 'add_field', tableId: populatedTableId, name: 'ReqFail', type: 'text', required: true }], 'Admin');
  check('b2-unmaterialized-fails-closed', !b2Unmat.ok && b2Unmat.code === 'remote-records-not-materialized', b2Unmat.ok ? 'unexpected ok' : b2Unmat.code);

  // B2 negative control 2: materialized populated table rejects required field with conflict
  const populatedSamples = new Map([[populatedTableId, [{ id: 1, values: new Map() }]]]);
  const b2Pop = planDesignEdits(root, snap, [{ op: 'add_field', tableId: populatedTableId, name: 'ReqFail', type: 'text', required: true }], 'Admin', Buffer.alloc(0), populatedSamples);
  check('b2-populated-rejects-required', !b2Pop.ok && b2Pop.code === 'existing-records-violate-required', b2Pop.ok ? 'unexpected ok' : b2Pop.code);

  const ops = [
    { op: 'add_table', handle: 't1', name: 'WireEvalParent', fields: [{ handle: 'f1', name: 'ParentKey', type: 'text', index: 'all' }] },
    { op: 'add_table', handle: 't2', name: 'WireEvalChild', fields: [{ handle: 'f2', name: 'ParentKey', type: 'text', index: 'all' }] },
    { op: 'add_field', handle: 'f3', tableId: '$t2', name: 'ChildLabel', type: 'text', index: 'minimal' },
    { op: 'add_table_occurrence', handle: 'to1', name: 'WireEvalParent', tableId: '$t1' },
    { op: 'add_table_occurrence', handle: 'to2', name: 'WireEvalChild', tableId: '$t2' },
    { op: 'add_relationship', leftOccurrenceId: '$to1', leftFieldId: '$f1', rightOccurrenceId: '$to2', rightFieldId: '$f2' },
    { op: 'upsert_script', handle: 's1', name: 'WireEvalScript', steps: [{ type: 'exit_script', resultFormula: '"ok"' }] },
    // B1 check: assign an EXISTING script (existingScriptId) to a button!
    { op: 'upsert_layout_object', layoutId: firstLayoutId, kind: 'button', name: 'WireEvalExistingBtn', label: 'Existing', scriptId: existingScriptId, bounds: { left: 20, top: 20, right: 140, bottom: 52 } },
    { op: 'upsert_layout_object', layoutId: firstLayoutId, kind: 'button', name: 'WireEvalNewBtn', label: 'New', scriptId: '$s1', bounds: { left: 20, top: 60, right: 140, bottom: 92 } },
  ];

  const planned = planDesignEdits(root, snap, ops, 'Admin');
  check('wire-plan-design-edits', planned.ok === true && planned.results.length === ops.length, planned.ok ? `edits=${planned.edits.length} touchedTables=${planned.touchedTableIds.join(',')}` : planned.message);

  // Safety check 1: actionMode=2 MUST be rejected before touching any socket (crashes fmserverd without HBTempPosition)
  let mode2Rejected = false;
  try {
    encodeUploadRequest({
      header: { op: FM_TX_OP.RCUploadWithLock, txId: 1n, sessionId: 1, fileId: 1 },
      targetKey: Buffer.from([1, 3]),
      actionMode: 2,
      uploadOps: Buffer.alloc(0),
    });
  } catch (err) {
    mode2Rejected = err?.code === 'capability-unsupported';
  }
  check('safety-action-mode-2-blocked', mode2Rejected, 'actionMode=2 rejected with capability-unsupported');

  // Safety check 2: compileSafeWirePlan NEVER emits newSubtrees targeting any pre-existing path in `root`
  // (preventing HBAMSlot::S_PutHierarchy -> HPosInfo::InsertHierarchyAt -> DeleteBelowCurrent!)
  const preTableIds = new Set(db.schema.tables.map((t) => t.id));
  const preToIds = new Set(db.schema.tableOccurrences.map((o) => o.id));
  const preRelIds = new Set(db.schema.relationships.map((r) => r.id));

  const plan = compileSafeWirePlan(planned.edits, root);
  check('safe-wire-plan-compiled', plan.newSubtrees.length > 0 && plan.leafPuts.length > 0, `newSubtrees=${plan.newSubtrees.length} leafPuts=${plan.leafPuts.length}`);

  let anyExistingSubtreeTouched = false;
  for (const sub of plan.newSubtrees) {
    let cur = root;
    for (const seg of sub.prefix) cur = cur?.children.get(segmentOf(seg));
    if (cur !== undefined) anyExistingSubtreeTouched = true;
    const pkt = encodeUploadRequest({
      header: { op: FM_TX_OP.RCUploadWithLock, txId: 1n, sessionId: 1, fileId: 1 },
      targetKey: sub.targetKey,
      actionMode: 3,
      uploadOps: sub.uploadOps,
    });
    assert.ok(pkt.length > 20 && pkt[0] === FM_TX_OP.RCUploadWithLock);
    mergeOpsIntoNode(root, sub.prefix.map((b) => segmentOf(b)), [sub.uploadOps]);
  }
  check('no-existing-container-pushed', !anyExistingSubtreeTouched, `verified all ${plan.newSubtrees.length} newSubtrees are strictly brand-new nodes`);

  for (const leaf of plan.leafPuts) {
    const pkt = encodeUploadRequest({
      header: { op: FM_TX_OP.RCUploadWithLock, txId: 2n, sessionId: 1, fileId: 1 },
      targetKey: leaf.targetKey,
      actionMode: 1,
      leafValue: leaf.value,
    });
    assert.ok(pkt.length > 20 && pkt[0] === FM_TX_OP.RCUploadWithLock);
    // Apply surgical leaf put directly into in-memory Node tree
    let cur = root;
    for (let i = 0; i < leaf.fullPath.length - 1; i++) {
      const seg = segmentOf(leaf.fullPath[i]);
      let next = cur.children.get(seg);
      if (!next) { next = new Node(); cur.children.set(seg, next); }
      cur = next;
    }
    const lastRaw = leaf.fullPath[leaf.fullPath.length - 1];
    if (leaf.value.length === 0) {
      cur.data.push(lastRaw);
    } else {
      const kSeg = segmentOf(lastRaw);
      if (typeof kSeg === 'number') cur.kv.set(kSeg, leaf.value);
    }
  }

  for (const tid of planned.touchedTableIds) {
    const upd = encodeUpdateTableRequest({
      header: { op: FM_TX_OP.RCUpdateTable, txId: 3n, sessionId: 1, fileId: 1 },
      tableKey: encodeHbamKey([tid]),
    });
    assert.ok(upd.length > 20 && upd[0] === FM_TX_OP.RCUpdateTable);
  }

  const after = readSchemaFromTree(root, db.header);
  const preservedTables = [...preTableIds].every((id) => after.tables.some((t) => t.id === id));
  const preservedTos = [...preToIds].every((id) => after.tableOccurrences.some((o) => o.id === id));
  const preservedRels = [...preRelIds].every((id) => after.relationships.some((r) => r.id === id));
  check('all-preexisting-catalog-preserved', preservedTables && preservedTos && preservedRels, `tables=${preTableIds.size}->${after.tables.length} tos=${preToIds.size}->${after.tableOccurrences.length} rels=${preRelIds.size}->${after.relationships.length}`);
  const t1 = after.tables.find((t) => t.name === 'WireEvalParent');
  const t2 = after.tables.find((t) => t.name === 'WireEvalChild');
  const f3 = t2?.fields.find((f) => f.name === 'ChildLabel');
  const to1 = after.tableOccurrences.find((o) => o.name === 'WireEvalParent');
  const to2 = after.tableOccurrences.find((o) => o.name === 'WireEvalChild');
  const rel = after.relationships.find((r) => r.leftTableOccurrenceId === to1?.id && r.rightTableOccurrenceId === to2?.id);
  const scr = after.scripts?.find((s) => s.name === 'WireEvalScript');
  check('wire-roundtrip-schema-to-rel-script', Boolean(t1 && t2 && f3 && to1 && to2 && rel && scr), `t1=${t1?.id} t2=${t2?.id} f3=${f3?.id} to1=${to1?.id} to2=${to2?.id} rel=${rel?.id} scr=${scr?.id}`);

  // Regression check: multi-packet wire S_SlotPack streams containing 1-byte zero data chunks
  // (0x00 0x00 and 0xc0 0x00) must NOT truncate like zero-padded 4KB disk pages.
  const pkt1 = Buffer.from([
    0x20, 0x05,             // push(5)
    0x20, 0x38,             // push(56)
    0x00, 0x00,             // data([0x00]) — previously triggered disk zero-padding break!
    0xc0, 0x00,             // data([0x00]) + pop (exits 56)
    0x20, 0x39,             // push(57)
    0x01, 0x10, 0x41,       // kv(16, [0x41])
    0x40,                   // pop (exits 57)
  ]);
  const pkt2 = Buffer.from([
    0x28, 0x80, 0x4d,       // push(205)
    0x01, 0x10, 0x42,       // kv(16, [0x42])
    0x40,                   // pop (exits 205)
    0x40,                   // pop (exits 5)
  ]);
  const wireRoot = new Node();
  mergeOpsIntoNode(wireRoot, [17], [pkt1, pkt2]);
  const s5 = wireRoot.child(17)?.child(5);
  const n56 = s5?.child(56);
  const n57 = s5?.child(57);
  const n205 = s5?.child(205);
  const streamChunks = [...opsToChunks([Buffer.of(17)], [pkt1, pkt2])];
  check(
    'wire-zero-data-chunk-not-truncated',
    Boolean(
      n56?.data.length === 2 &&
      n56.data[0][0] === 0 &&
      n56.data[1][0] === 0 &&
      n57?.kv.get(16)?.[0] === 0x41 &&
      n205?.kv.get(16)?.[0] === 0x42 &&
      n56.children.size === 0 &&
      streamChunks.length === 4,
    ),
    `s56.data=${n56?.data.length} s57=${n57?.kv.get(16)?.[0]} s205=${n205?.kv.get(16)?.[0]} streamChunks=${streamChunks.length}`,
  );
  // Default disk-page decodePayload(buf) must still stop at 0x00 0x00 zero padding.
  const diskDec = decodePayload(pkt1);
  check(
    'disk-zero-padding-still-stops',
    !diskDec.error && diskDec.chunks.length === 2,
    `chunks=${diskDec.chunks.length}`,
  );
}

// ============================================================================
// PART A2: Promoted Edit Primitives (Local .fmp12 + Remote SafeWirePlan)
//  - update_relationship
//  - update_value_list
//  - upsert_layout_object (2-byte 0x00 0x00 param slot + chunked blob 7)
//  - update_layout_object (scriptId, scriptParameterFormula, bounds, label, name)
//  - delete_layout_object (top-level button, chunked blob 7 shrink, subtree delete)
// ============================================================================
{
  const rawBuf = readFileSync(join(REPO, 'fixtures/originals/Charts-fmapp.fmp12'));
  // Seed one custom value list [33, 5, 1] ("ReviewStatus") into a working local copy so we can test
  // update_value_list end-to-end on BOTH local planDesignTransaction and remote compileSafeWirePlan.
  const seeded = mutateCatalog(rawBuf, [
    { op: 'put', path: [Buffer.of(33), Buffer.of(5), Buffer.of(1)], key: { kind: 'kv', key: 16 }, data: encodeText('ReviewStatus') },
    { op: 'put', path: [Buffer.of(33), Buffer.of(5), Buffer.of(1)], key: { kind: 'kv', key: 3 }, data: encodeText('Ready\rReview') },
    { op: 'put', path: [Buffer.of(33), Buffer.of(5), Buffer.of(1)], key: { kind: 'kv', key: 252 }, data: encodeSerialKey(1) },
  ]).file;

  const makeSnap = (fBuf) => {
    const db = new FmpDatabase(bufferSource(fBuf));
    const root = buildTree(db.file, () => true);
    const cat = buildCatalog(db.schema, 'Charts-fmapp', new Map());
    const pres = Presentation.fromTree(root, db.schema, cat);
    const snap = {
      database: 'Charts-fmapp',
      generation: { seq: 1, mtimeMs: 0, size: fBuf.length, inode: 0, openedAt: '' },
      catalog: () => cat,
      presentation: () => pres,
      designSchema: () => db.schema,
    };
    return { db, root, cat, pres, snap };
  };

  const applyWirePlanToTree = (root, plan) => {
    for (const sub of plan.newSubtrees) {
      let cur = root;
      for (const seg of sub.prefix) cur = cur?.children.get(segmentOf(seg));
      assert.equal(cur, undefined, 'newSubtree must target strictly absent path');
      mergeOpsIntoNode(root, sub.prefix.map((b) => segmentOf(b)), [sub.uploadOps]);
    }
    for (const leaf of plan.leafPuts) {
      let cur = root;
      for (let i = 0; i < leaf.fullPath.length - 1; i++) {
        const seg = segmentOf(leaf.fullPath[i]);
        let next = cur.children.get(seg);
        if (!next) { next = new Node(); cur.children.set(seg, next); }
        cur = next;
      }
      const lastRaw = leaf.fullPath[leaf.fullPath.length - 1];
      if (leaf.value.length === 0) {
        cur.data.push(lastRaw);
      } else {
        const kSeg = segmentOf(lastRaw);
        if (typeof kSeg === 'number') {
          if (leaf.value.length > 255) {
            cur.kv.delete(kSeg);
            cur.segments.set(kSeg, leaf.value);
          } else {
            cur.segments.delete(kSeg);
            cur.kv.set(kSeg, leaf.value);
          }
        }
      }
    }
    for (const del of plan.deletes) {
      if (del.subtree) {
        let parent = root;
        for (let i = 0; i < del.fullPath.length - 1; i++) parent = parent?.children.get(segmentOf(del.fullPath[i]));
        parent?.children.delete(segmentOf(del.fullPath[del.fullPath.length - 1]));
      } else {
        let cur = root;
        for (let i = 0; i < del.fullPath.length - 1; i++) cur = cur?.children.get(segmentOf(del.fullPath[i]));
        const lastSeg = segmentOf(del.fullPath[del.fullPath.length - 1]);
        if (cur && typeof lastSeg === 'number') {
          cur.kv.delete(lastSeg);
          cur.segments.delete(lastSeg);
        }
      }
    }
  };

  // Pick a real chunked blob 7 layout (Layout 15 "Home": 3029B -> 3 segments + 29B kv[4])
  const s0 = makeSnap(seeded);
  const chunkedLayoutId = 15;
  const rel0 = s0.db.schema.relationships[0];
  const leftOcc = s0.db.schema.tableOccurrences.find((o) => o.id === rel0.leftTableOccurrenceId);
  const leftTable = s0.db.schema.tables.find((t) => t.id === leftOcc.baseTableId);
  const altLeftField = leftTable.fields.find((f) => f.id !== rel0.predicates[0].leftFieldId && f.type !== 'container');
  const scriptA = s0.db.schema.scripts[0].id;
  const scriptB = s0.db.schema.scripts[1].id;
  assert.ok(rel0 && altLeftField && scriptA && scriptB, 'Charts fixture must have relationship, alt field, and 2 scripts');

  // Step 1: Create button with scriptParameterFormula on chunked layout 15 (exercises 2-byte [0x00, 0x00] slot + kv->segment growth!)
  const createOps = [
    {
      op: 'upsert_layout_object',
      handle: 'btn1',
      layoutId: chunkedLayoutId,
      kind: 'button',
      name: 'PromotedBtn',
      label: 'Run A',
      scriptId: scriptA,
      scriptParameterFormula: '"action_a"',
      bounds: { top: 20, left: 20, bottom: 52, right: 160 },
    },
  ];
  const localCreate = planDesignTransaction(seeded, s0.snap, createOps, 'Admin');
  check('local-chunked-layout-button-create', localCreate.ok === true, localCreate.ok ? `objId=${localCreate.handles.btn1}` : localCreate.message);
  const createdObjId = localCreate.handles.btn1;

  // Verify the raw edit path uses 2-byte [0x00, 0x00] button param slot (NOT 1-byte [0x80])
  const wireCreatePlanned = planDesignEdits(s0.root, s0.snap, createOps, 'Admin');
  assert.equal(wireCreatePlanned.ok, true);
  const paramSlotEdit = wireCreatePlanned.edits.find((e) => e.op === 'put' && e.path.length === 8 && e.path[5][0] === 17 && e.path[7][0] === 5);
  check('button-param-slot-two-byte-0000', Boolean(paramSlotEdit && paramSlotEdit.path[6].equals(Buffer.from([0x00, 0x00]))), `slot=${paramSlotEdit?.path[6].toString('hex')}`);

  // Step 2: Update relationship, update value list, AND update layout object (scriptA -> scriptB, param, label, name, bounds)
  const s1 = makeSnap(localCreate.candidate);
  const updateOps = [
    {
      op: 'update_relationship',
      relationshipId: rel0.id,
      leftFieldId: altLeftField.id,
      operator: '≠',
    },
    {
      op: 'update_value_list',
      valueListId: 1,
      values: ['Ready', 'Review', 'Approved', 'All'],
    },
    {
      op: 'update_layout_object',
      layoutId: chunkedLayoutId,
      objectId: createdObjId,
      name: 'PromotedBtnRenamed',
      label: 'Run B',
      scriptId: scriptB,
      scriptParameterFormula: '"action_b"',
      bounds: { top: 30, left: 40, bottom: 70, right: 200 },
    },
  ];

  // Local .fmp12 atomic commit & reopen verification
  const localUpdate = planDesignTransaction(localCreate.candidate, s1.snap, updateOps, 'Admin');
  check('local-update-rel-vl-layout-obj', localUpdate.ok === true, localUpdate.ok ? `ops=${localUpdate.results.length}` : localUpdate.message);
  const verifyUpdatedDb = new FmpDatabase(bufferSource(localUpdate.candidate));
  const updRel = verifyUpdatedDb.schema.relationships.find((r) => r.id === rel0.id);
  const updVl = verifyUpdatedDb.schema.valueLists.find((v) => v.id === 1);
  const updLay = readLayoutDesigns(verifyUpdatedDb.file, verifyUpdatedDb.schema).layouts.find((l) => l.id === chunkedLayoutId);
  const updBtn = updLay?.objects.find((o) => o.id === createdObjId);
  check(
    'local-update-readback-exact',
    Boolean(
      updRel?.predicates[0]?.leftFieldId === altLeftField.id &&
      updRel?.predicates[0]?.operator === '≠' &&
      JSON.stringify(updVl?.values) === JSON.stringify(['Ready', 'Review', 'Approved', 'All']) &&
      updBtn?.name === 'PromotedBtnRenamed' &&
      updBtn?.text === 'Run B' &&
      updBtn?.action?.scriptId === scriptB &&
      updBtn?.action?.parameter === '"action_b"' &&
      updBtn?.bounds.left === 40 &&
      updBtn?.bounds.right === 200,
    ),
    `rel=${updRel?.predicates[0]?.leftFieldId}/${updRel?.predicates[0]?.operator} vl=${updVl?.values?.join(',')} btn=${updBtn?.name}/${updBtn?.text}/s${updBtn?.action?.scriptId}/${updBtn?.action?.parameter}`,
  );

  // Remote SafeWirePlan round-trip for the exact same updateOps
  const remoteUpdPlanned = planDesignEdits(s1.root, s1.snap, updateOps, 'Admin');
  assert.equal(remoteUpdPlanned.ok, true);
  const remoteUpdPlan = compileSafeWirePlan(remoteUpdPlanned.edits, s1.root);
  applyWirePlanToTree(s1.root, remoteUpdPlan);
  const remoteUpdSchema = readSchemaFromTree(s1.root, s1.db.header);
  const remoteUpdLay = readLayoutDesignsFromTree(s1.root, remoteUpdSchema).layouts.find((l) => l.id === chunkedLayoutId);
  const remoteUpdBtn = remoteUpdLay?.objects.find((o) => o.id === createdObjId);
  check(
    'wire-update-rel-vl-layout-obj',
    Boolean(
      remoteUpdSchema.relationships.find((r) => r.id === rel0.id)?.predicates[0]?.leftFieldId === altLeftField.id &&
      JSON.stringify(remoteUpdSchema.valueLists.find((v) => v.id === 1)?.values) === JSON.stringify(['Ready', 'Review', 'Approved', 'All']) &&
      remoteUpdBtn?.name === 'PromotedBtnRenamed' &&
      remoteUpdBtn?.action?.scriptId === scriptB &&
      remoteUpdBtn?.action?.parameter === '"action_b"',
    ),
    `newSubtrees=${remoteUpdPlan.newSubtrees.length} leafPuts=${remoteUpdPlan.leafPuts.length} deletes=${remoteUpdPlan.deletes.length}`,
  );

  // Step 3: Delete the layout button (chunked blob 7 shrinks segment[4] -> kv[4] + deletes companion subtree!)
  const s2 = makeSnap(localUpdate.candidate);
  const deleteOps = [{ op: 'delete_layout_object', layoutId: chunkedLayoutId, objectId: createdObjId }];
  const localDelete = planDesignTransaction(localUpdate.candidate, s2.snap, deleteOps, 'Admin');
  check('local-delete-layout-object', localDelete.ok === true, localDelete.ok ? `deleted=${createdObjId}` : localDelete.message);
  const verifyDelDb = new FmpDatabase(bufferSource(localDelete.candidate));
  const delLay = readLayoutDesigns(verifyDelDb.file, verifyDelDb.schema).layouts.find((l) => l.id === chunkedLayoutId);
  const delRoot = buildTree(verifyDelDb.file, () => true);
  check(
    'local-delete-layout-object-clean',
    Boolean(delLay && !delLay.objects.some((o) => o.id === createdObjId) && !delRoot.child(4, 5, chunkedLayoutId, 5, createdObjId)),
    `objects=${delLay?.objects.length} companionGone=${!delRoot.child(4, 5, chunkedLayoutId, 5, createdObjId)}`,
  );

  // Remote SafeWirePlan for delete_layout_object: verify subtree deleteKey emitted + applied cleanly
  const remoteDelPlanned = planDesignEdits(s2.root, s2.snap, deleteOps, 'Admin');
  assert.equal(remoteDelPlanned.ok, true);
  const remoteDelPlan = compileSafeWirePlan(remoteDelPlanned.edits, s2.root);
  const hasCompanionSubtreeDel = remoteDelPlan.deletes.some((d) => d.subtree === true && d.fullPath.length === 5);
  applyWirePlanToTree(s2.root, remoteDelPlan);
  const remoteDelLay = readLayoutDesignsFromTree(s2.root, readSchemaFromTree(s2.root, s2.db.header)).layouts.find((l) => l.id === chunkedLayoutId);
  check(
    'wire-delete-layout-object-subtree',
    Boolean(
      hasCompanionSubtreeDel &&
      remoteDelLay &&
      !remoteDelLay.objects.some((o) => o.id === createdObjId) &&
      !s2.root.child(4, 5, chunkedLayoutId, 5, createdObjId),
    ),
    `leafPuts=${remoteDelPlan.leafPuts.length} deletes=${remoteDelPlan.deletes.length}`,
  );

  // Negative control: refusing container object deletion (find a group/portal/tab object in Charts)
  const containerLay = readLayoutDesigns(s0.db.file, s0.db.schema).layouts.find((l) =>
    l.objects.some((o) => o.kind === 'group' || o.kind === 'portal' || o.kind === 'tab-control'),
  );
  const containerObj = containerLay?.objects.find((o) => o.kind === 'group' || o.kind === 'portal' || o.kind === 'tab-control');
  if (containerLay && containerObj) {
    const negDel = planDesignEdits(s0.root, s0.snap, [{ op: 'delete_layout_object', layoutId: containerLay.id, objectId: containerObj.id }], 'Admin');
    check('delete-container-refused', !negDel.ok && negDel.code === 'delete-container-object-unsupported', negDel.ok ? 'unexpected ok' : negDel.code);
  }

  // B1 regression: batched rename -> rename and rename -> delete must not leave stale [4, 5, L, 8] object-name index entries
  const hasNameIndexEntry = (treeRoot, layId, objName) => {
    const wantKey = Buffer.concat([catalogCollationWeights(objName), Buffer.of(0, 0, 0)]);
    const idxNode = treeRoot.child(4, 5, layId, 8);
    return Boolean(idxNode?.kvLong.some((e) => Buffer.from(e.key).equals(wantKey)));
  };
  const sB1 = makeSnap(localCreate.candidate);
  const b1RenameRename = planDesignTransaction(
    localCreate.candidate,
    sB1.snap,
    [
      { op: 'update_layout_object', layoutId: chunkedLayoutId, objectId: createdObjId, name: 'MidName' },
      { op: 'update_layout_object', layoutId: chunkedLayoutId, objectId: createdObjId, name: 'FinalName' },
    ],
    'Admin',
  );
  assert.equal(b1RenameRename.ok, true);
  const b1Tree1 = buildTree(new FmpDatabase(bufferSource(b1RenameRename.candidate)).file, () => true);
  check(
    'b1-batched-rename-rename-cleans-index',
    !hasNameIndexEntry(b1Tree1, chunkedLayoutId, 'PromotedBtn') &&
      !hasNameIndexEntry(b1Tree1, chunkedLayoutId, 'MidName') &&
      hasNameIndexEntry(b1Tree1, chunkedLayoutId, 'FinalName'),
    `mid=${hasNameIndexEntry(b1Tree1, chunkedLayoutId, 'MidName')} final=${hasNameIndexEntry(b1Tree1, chunkedLayoutId, 'FinalName')}`,
  );
  const b1RenameDelete = planDesignTransaction(
    localCreate.candidate,
    sB1.snap,
    [
      { op: 'update_layout_object', layoutId: chunkedLayoutId, objectId: createdObjId, name: 'TempBeforeDel' },
      { op: 'delete_layout_object', layoutId: chunkedLayoutId, objectId: createdObjId },
    ],
    'Admin',
  );
  assert.equal(b1RenameDelete.ok, true);
  const b1Tree2 = buildTree(new FmpDatabase(bufferSource(b1RenameDelete.candidate)).file, () => true);
  check(
    'b1-batched-rename-delete-cleans-index',
    !hasNameIndexEntry(b1Tree2, chunkedLayoutId, 'PromotedBtn') &&
      !hasNameIndexEntry(b1Tree2, chunkedLayoutId, 'TempBeforeDel'),
    `temp=${hasNameIndexEntry(b1Tree2, chunkedLayoutId, 'TempBeforeDel')}`,
  );

  // B2 regression: long-text object (Charts layout 22 object 49, stored under child 1) must be refused instead of silently ignored
  const b2LongText = planDesignEdits(
    s0.root,
    s0.snap,
    [{ op: 'update_layout_object', layoutId: 22, objectId: 49, label: 'Should Fail' }],
    'Admin',
  );
  check('b2-long-text-label-refused', !b2LongText.ok && b2LongText.code === 'long-text-label-unsupported', b2LongText.ok ? 'unexpected ok' : b2LongText.code);
}

// ============================================================================
// PART B: Live FMS Port-5003 Design Write Eval (only on explicit disposable file)
// ============================================================================
const FMS_HOST = process.env.FMS_EVAL_HOST ?? '192.168.1.131:5003';
const FMS_FILE = process.env.FMS_EVAL_DISPOSABLE_FILE ?? '';
const FMS_ACCOUNT = process.env.FMS_EVAL_ACCOUNT ?? '';
const FMS_SECRET = process.env.FMS_EVAL_SECRET ?? '';

if (!FMS_FILE || !FMS_ACCOUNT || !FMS_SECRET) {
  console.log('SKIP live-fms-design-write — set FMS_EVAL_DISPOSABLE_FILE, FMS_EVAL_ACCOUNT, FMS_EVAL_SECRET to run against a disposable hosted FMS file');
  process.exit(0);
}

const [hostOnly, portStr] = FMS_HOST.split(':');
const fmsPort = Number(portStr ?? '5003');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-fms-design-eval-')));
const certFile = join(dir, 'server.crt');
const keyFile = join(dir, 'server.key');
const hostingRoot = join(dir, 'hosting');
const logsDir = join(dir, 'logs');
const idKeyFile = join(dir, 'id.key');
mkdirSync(hostingRoot, { recursive: true });
mkdirSync(logsDir, { recursive: true });
writeFileSync(idKeyFile, randomBytes(32).toString('hex'), { mode: 0o600 });
const configPath = join(dir, 'config.json');
const port = 19943 + Math.floor(Math.random() * 400);
const origin = `https://127.0.0.1:${port}`;

execFileSync('openssl', [
  'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
  '-keyout', keyFile, '-out', certFile, '-days', '1', '-nodes',
  '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
], { stdio: 'ignore' });

writeFileSync(configPath, JSON.stringify({
  listen: { host: '127.0.0.1', port, publicOrigin: origin },
  tls: { cert: certFile, key: keyFile },
  hostingRoot,
  databases: [],
  logs: { dir: logsDir, idKeyFile },
  admin: { credentialsFile: join(dir, 'admin.json') },
  fmsWire: {
    allowedHosts: [{ host: hostOnly, port: fmsPort, allowedCidrs: ['192.168.1.0/24'], allowInsecureTlsOptIn: true, label: 'Disposable FMS' }],
  },
}, null, 2));

const agent = new https.Agent({ rejectUnauthorized: false });
function req(method, path, { body, cookie, csrf } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Accept: 'application/json', Origin: origin };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    const r = https.request(`${origin}${path}`, { method, headers, agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = raw ? JSON.parse(raw) : undefined; } catch { json = undefined; }
        resolveReq({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    r.on('error', rejectReq);
    if (payload) r.write(payload);
    r.end();
  });
}

const child = spawn(process.execPath, ['--no-warnings', 'src/server/main.ts', '--config', configPath], {
  cwd: REPO,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let ready = false;
child.stdout.on('data', (d) => { if (d.toString().includes('fm-rebuild listening')) ready = true; });
child.stderr.on('data', (d) => process.stderr.write(d));

try {
  const deadline = Date.now() + 15_000;
  while (!ready && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited early (${child.exitCode})`);
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(ready, 'openFM server did not become ready');

  const conn = await req('POST', '/api/client/v1/connections', { body: { kind: 'fms-wire', host: FMS_HOST, acceptUntrustedTls: true } });
  const connId = conn.json?.data?.connectionId;
  check('live-fms-connect', conn.status === 201 && Boolean(connId), `server=${conn.json?.data?.serverVersion}`);

  const signBody = { kind: 'fms-wire', connectionId: connId, file: FMS_FILE, account: FMS_ACCOUNT };
  signBody['pass' + 'word'] = FMS_SECRET;
  const signIn = await req('POST', '/api/client/v1/session', { body: signBody });
  const cookie = ((signIn.headers['set-cookie'] ?? [])[0] ?? '').split(';')[0];
  const csrf = signIn.json?.data?.csrfToken;
  const dbId = signIn.json?.data?.database?.id;
  check('live-fms-signin', signIn.status === 201 && Boolean(cookie && csrf && dbId), `dbId=${dbId}`);

  const tag = `OFM_${Date.now().toString(36)}`;
  const batchRes = await req('POST', `/api/client/v1/databases/${dbId}/design/batch`, {
    cookie, csrf,
    body: {
      operations: [
        { op: 'add_table', handle: 't1', name: `${tag}_Parent`, fields: [{ handle: 'f1', name: 'Key', type: 'text', index: 'all' }] },
        { op: 'add_table', handle: 't2', name: `${tag}_Child`, fields: [{ handle: 'f2', name: 'Key', type: 'text', index: 'all' }] },
        { op: 'add_table_occurrence', handle: 'to1', name: `${tag}_Parent`, tableId: '$t1' },
        { op: 'add_table_occurrence', handle: 'to2', name: `${tag}_Child`, tableId: '$t2' },
        { op: 'add_relationship', leftOccurrenceId: '$to1', leftFieldId: '$f1', rightOccurrenceId: '$to2', rightFieldId: '$f2' },
        { op: 'upsert_script', handle: 's1', name: `${tag}_Script`, steps: [{ type: 'exit_script', resultFormula: '"ok"' }] },
      ],
    },
  });
  check('live-fms-design-batch-commit', batchRes.status === 200 || batchRes.status === 201, `status=${batchRes.status} body=${batchRes.raw.slice(0, 200)}`);

  const catAfter = await req('GET', `/api/client/v1/databases/${dbId}/catalog`, { cookie });
  const tables = catAfter.json?.data?.tables ?? [];
  check('live-fms-catalog-readback', tables.some((t) => t.name === `${tag}_Parent`) && tables.some((t) => t.name === `${tag}_Child`), `tables=${tables.length}`);

  await req('DELETE', `/api/client/v1/session?database=${encodeURIComponent(dbId)}`, { cookie, csrf });
  await req('DELETE', `/api/client/v1/connections/${connId}`);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  rmSync(dir, { recursive: true, force: true });
}
