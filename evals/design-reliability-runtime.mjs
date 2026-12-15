// Backend eval for Wave 3C (Phase 7): design integrity audit, dry-run previews, snapshot-diff compensating rollback,
// and the remote record/script runtime (FMS Data API + OData v4).
// Offline only: local fixtures, an in-memory fault-injecting FMS key/value store, and a loopback mock HTTP server.
// Never connects to a real FileMaker Server.
//
//   1. verifyDesignState baseline on Flicks / NativeCore-schema, then a forced delete_field leaves <Field Missing>
//      in a calculation and the audit reports that exact field.
//   2. previewDesignTransaction (Buffer / FmpDatabase / Node sources): results, handles, wirePlanSummary,
//      newBrokenReferences, failure passthrough, and the source buffer stays byte-identical.
//   3. executeRemoteDesignWrite({ dryRun: true }): zero uploadLeaf/deleteKey/updateTable, zero receipts, no refresh.
//   4. Fault injection: captureRollbackPlan + executeCompensatingRollback restore the mock FMS store byte-for-byte
//      (4th uploadLeaf fails after 3 mixed puts; failure after a deleteKey; in-flight committed op), plus the
//      integrated executeRemoteDesignWrite rollback on an upload fault and on a readback-verification failure.
//   5. Mock FMS Data API + OData v4: create/update/delete/run_script, session login + DELETE /sessions/{token}
//      on success and error, and 401/403/404/409/501 error mapping.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fstatSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FmpDatabase, Node, bufferSource, metadataTree, segmentOf } from '../vendor/fmp12-reader/src/index.ts';
import { Snapshot } from '../src/native/snapshot.ts';
import { planDesignEdits } from '../src/native/design-write.ts';
import { mutateCatalog, encodeDataChunk, encodeKvChunk, encodeKvLongChunk, encodePush, encodeSegmentChunk } from '../src/native/catalog-chunks.ts';
import { previewDesignTransaction, verifyDesignState } from '../src/native/design-verify.ts';
import { buildRemotePrincipal } from '../src/auth/read-access.ts';
import { compileSafeWirePlan, encodeHbamKey } from '../src/fms-wire/hbam.ts';
import {
  RemoteDesignRollbackError,
  captureRemoteSubtreeLeaves,
  captureRollbackPlan,
  executeCompensatingRollback,
  executeRemoteDesignWrite,
  rawLeafKeyForChunk,
} from '../src/fms-wire/design-write.ts';
import {
  odataCreateRecord,
  odataDeleteRecord,
  odataUpdateRecord,
  remoteCreateRecord,
  remoteDeleteRecord,
  remoteRunScript,
  remoteUpdateRecord,
} from '../src/fms-wire/remote-runtime.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const FLICKS = join(REPO, 'fixtures/inputs/Flicks.fmp12');
const NATIVECORE = join(REPO, 'fixtures/originals/NativeCore-schema.fmp12');
const CHARTS = join(REPO, 'fixtures/originals/Charts-fmapp.fmp12');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
  return ok;
}
function info(name, detail) {
  console.log(`INFO ${name} — ${detail}`);
}
async function section(name, fn) {
  try {
    await fn();
  } catch (err) {
    failures++;
    console.log(`FAIL ${name} (threw) — ${err?.stack ?? err}`);
  }
}

const hex = (b) => Buffer.from(b).toString('hex');
const sha = (b) => createHash('sha256').update(b).digest('hex');

/** Open a fixture as a real local read Snapshot (implements ReadSnapshot incl. security for designAdmission). */
function openLocal(path, name) {
  const buf = readFileSync(path);
  const fd = openSync(path, 'r');
  const st = fstatSync(fd);
  const gen = {
    seq: 1,
    sha256: sha(buf),
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    openedAt: new Date().toISOString(),
    token: 'eval',
  };
  const snap = new Snapshot(name, fd, gen);
  const db = new FmpDatabase(bufferSource(buf));
  const tree = metadataTree(db.file);
  return { buf, snap, db, tree };
}

/**
 * Find a field the planner refuses to delete because a calculation references it; returns the forced op and the
 * referencing calculation (table name + field id) parsed from the planner's own `field-in-use` message.
 */
function findCalcReferencedField(db, snap, buf, maxAttempts = 12) {
  let attempts = 0;
  for (const t of db.schema.tables) {
    for (const f of t.fields) {
      if (f.kind !== 'calculation' || !f.calculation) continue;
      for (const g of t.fields) {
        if (g.id === f.id || g.name.length < 2 || !f.calculation.includes(g.name)) continue;
        if (++attempts > maxAttempts) return undefined;
        const probe = planDesignEdits(db, snap, [{ op: 'delete_field', tableId: t.id, fieldId: g.id }], 'Admin', buf);
        if (probe.ok || probe.code !== 'field-in-use') continue;
        const m = /calculation (.+?)::(.+?) \(field (\d+), child/.exec(probe.message);
        if (!m) continue;
        const refTable = db.schema.tables.find((x) => x.name === m[1]);
        if (!refTable) continue;
        return {
          op: { op: 'delete_field', tableId: t.id, fieldId: g.id, force: true },
          deleted: { tableId: t.id, fieldId: g.id, name: g.name },
          referencing: { tableId: refTable.id, fieldId: Number(m[3]), name: m[2] },
          unforcedMessage: probe.message,
        };
      }
    }
  }
  return undefined;
}

const isFieldMissingAt = (issue, ref) =>
  issue.marker === '<Field Missing>' && issue.ref.tableId === ref.tableId && issue.ref.fieldId === ref.fieldId && /:field-missing$/.test(issue.code);

// =============================================================================================
// 1 + 2. verifyDesignState and previewDesignTransaction
// =============================================================================================
for (const [label, path, name] of [
  ['flicks', FLICKS, 'Flicks'],
  ['nativecore', NATIVECORE, 'NativeCore-schema'],
]) {
  await section(`verify-${label}`, async () => {
    const { buf, snap, db, tree } = openLocal(path, name);
    const before = verifyDesignState(tree, db.schema);
    const again = verifyDesignState(metadataTree(db.file), db.schema);
    check(`verify-${label}-baseline-shape`, typeof before.ok === 'boolean' && before.issueCount === before.issues.length && typeof before.summary.error === 'number', `ok=${before.ok} issues=${before.issueCount} errors=${before.summary.error} warnings=${before.summary.warning}`);
    check(`verify-${label}-baseline-deterministic`, JSON.stringify(before.issues) === JSON.stringify(again.issues), `issues=${before.issueCount}/${again.issueCount}`);
    info(`verify-${label}-baseline-codes`, JSON.stringify(Object.fromEntries(Object.entries(before.summary).filter(([k]) => !k.startsWith('domain:')))));

    const target = findCalcReferencedField(db, snap, buf);
    if (!check(`verify-${label}-found-calc-referenced-field`, target !== undefined, target ? `${target.deleted.name} referenced by ${target.referencing.name} (field ${target.referencing.fieldId})` : 'no calc-referenced field found')) return;

    const baselineHit = before.issues.some((i) => isFieldMissingAt(i, target.referencing));
    check(`verify-${label}-baseline-has-no-target-issue`, !baselineHit);

    // 1. forced delete applied in memory via mutateCatalog -> audit catches the broken calculation
    const planned = planDesignEdits(db, snap, [target.op], 'Admin', buf);
    if (!check(`verify-${label}-forced-delete-plans`, planned.ok, planned.ok ? `edits=${planned.edits.length}` : `${planned.code}: ${planned.message}`)) return;
    const mutated = mutateCatalog(buf, planned.edits);
    const afterDb = new FmpDatabase(bufferSource(mutated.file));
    const after = verifyDesignState(metadataTree(afterDb.file), afterDb.schema);
    const hit = after.issues.find((i) => isFieldMissingAt(i, target.referencing));
    check(`verify-${label}-forced-delete-caught`, hit !== undefined && !after.ok, hit ? `${hit.code} on ${hit.ref.table}::${hit.ref.field}` : `after errors=${after.summary.error}`);

    // 2. previewDesignTransaction on each source kind
    const bufHashBefore = sha(buf);
    const pBuf = previewDesignTransaction(buf, snap, [target.op], 'Admin');
    check(`preview-${label}-buffer-ok`, pBuf.ok === true && pBuf.dryRun === true && pBuf.verification === 'mutate-catalog', pBuf.ok ? `verification=${pBuf.verification}${pBuf.verificationError ? ` err=${pBuf.verificationError}` : ''}` : `${pBuf.code}: ${pBuf.message}`);
    if (pBuf.ok) {
      check(`preview-${label}-buffer-results`, pBuf.results.length === 1 && pBuf.results[0].op === 'delete_field' && pBuf.results[0].fieldId === target.deleted.fieldId, JSON.stringify(pBuf.results[0]).slice(0, 160));
      check(`preview-${label}-buffer-editcount`, pBuf.editCount === planned.edits.length, `editCount=${pBuf.editCount} planned=${planned.edits.length}`);
      const wp = compileSafeWirePlan(planned.edits, tree);
      check(`preview-${label}-wire-plan-summary`, !pBuf.wirePlanSummary.error && pBuf.wirePlanSummary.leafPutCount === wp.leafPuts.length && pBuf.wirePlanSummary.deleteCount === wp.deletes.length && pBuf.wirePlanSummary.deleteCount > 0, JSON.stringify(pBuf.wirePlanSummary));
      check(`preview-${label}-buffer-new-broken-ref`, pBuf.newBrokenReferences.some((i) => isFieldMissingAt(i, target.referencing)), `new=${pBuf.newBrokenReferences.length}`);
    }
    check(`preview-${label}-buffer-unchanged`, sha(buf) === bufHashBefore && sha(readFileSync(path)) === bufHashBefore);

    const pDb = previewDesignTransaction(db, snap, [target.op], 'Admin');
    check(`preview-${label}-fmpdatabase-overlay`, pDb.ok === true && pDb.verification === 'tree-overlay' && pDb.newBrokenReferences.some((i) => isFieldMissingAt(i, target.referencing)), pDb.ok ? `verification=${pDb.verification} new=${pDb.newBrokenReferences.length}${pDb.verificationError ? ` err=${pDb.verificationError}` : ''}` : pDb.message);

    const treeBefore = JSON.stringify(verifyDesignState(tree, db.schema).issues);
    const pNode = previewDesignTransaction(tree, snap, [target.op], 'Admin');
    check(`preview-${label}-node-overlay`, pNode.ok === true && pNode.verification === 'tree-overlay' && pNode.newBrokenReferences.some((i) => isFieldMissingAt(i, target.referencing)), pNode.ok ? `new=${pNode.newBrokenReferences.length}${pNode.verificationError ? ` err=${pNode.verificationError}` : ''}` : pNode.message);
    check(`preview-${label}-node-tree-unchanged`, JSON.stringify(verifyDesignState(tree, db.schema).issues) === treeBefore);

    const pFail = previewDesignTransaction(buf, snap, [{ ...target.op, force: false }], 'Admin');
    check(`preview-${label}-failure-passthrough`, pFail.ok === false && pFail.dryRun === true && pFail.category === 'validation-error' && pFail.code === 'field-in-use', pFail.ok ? 'unexpected ok' : `${pFail.category}/${pFail.code}`);
    const pEmpty = previewDesignTransaction(buf, snap, [], 'Admin');
    check(`preview-${label}-empty-ops-rejected`, pEmpty.ok === false && pEmpty.code === 'empty-design-operations', pEmpty.ok ? 'unexpected ok' : pEmpty.code);
  });
}

// =============================================================================================
// Mock FMS wire store (in-memory HBAM key -> raw leaf), seeded from real fixture chunks with exact raw keys
// =============================================================================================
function decodeKey(key) {
  const segs = [];
  for (let at = 0; at < key.length; ) {
    const len = key[at];
    segs.push(Buffer.from(key.subarray(at + 1, at + 1 + len)));
    at += 1 + len;
  }
  return segs;
}

function seedStore(db) {
  const store = new Map(); // hex(targetKey) -> Buffer value
  const meta = new Map(); // hex(targetKey) -> chunk descriptor for re-encoding
  const ingest = ({ path, chunk }) => {
    const keySeg = rawLeafKeyForChunk(chunk);
    if (!keySeg) return;
    let targetKey;
    try {
      targetKey = encodeHbamKey([...path.map((p) => Buffer.from(p)), keySeg]);
    } catch {
      return; // keys beyond the 255-byte HBAM limit cannot be addressed on the wire either
    }
    const value = chunk.type === 'data' ? Buffer.alloc(0) : Buffer.from(chunk.data);
    store.set(hex(targetKey), value);
    meta.set(hex(targetKey), { ...chunk, data: Buffer.from(chunk.data) });
  };
  for (const c of db.file.catalogChunks()) ingest(c);
  for (const t of db.schema.tables) for (const c of db.file.chunks(undefined, [t.id, 3])) ingest(c);
  return { store, meta };
}

const snapshotStore = (store) => [...store.entries()].map(([k, v]) => `${k}=${v.toString('hex')}`).sort();

function storeDiff(a, b) {
  const A = new Map(a.map((e) => e.split('=')));
  const B = new Map(b.map((e) => e.split('=')));
  const out = [];
  for (const [k, v] of A) if (!B.has(k)) out.push(`missing ${k}`);
  else if (B.get(k) !== v) out.push(`changed ${k}`);
  for (const k of B.keys()) if (!A.has(k)) out.push(`extra ${k}`);
  return out;
}

/** Encode the stored leaves under `targetKey` as an HBAM opcode stream relative to it (for downloadSubtree). */
function encodeSubtreeOps(store, meta, targetKey) {
  const prefix = hex(targetKey);
  const baseDepth = decodeKey(targetKey).length;
  const entries = [...store.keys()].filter((k) => k.startsWith(prefix) && k !== prefix).sort();
  const parts = [];
  const stack = [];
  for (const k of entries) {
    const segs = decodeKey(Buffer.from(k, 'hex'));
    const rel = segs.slice(baseDepth, -1);
    let common = 0;
    while (common < stack.length && common < rel.length && stack[common].equals(rel[common])) common++;
    while (stack.length > common) {
      parts.push(Buffer.of(0x40));
      stack.pop();
    }
    for (let i = common; i < rel.length; i++) {
      parts.push(encodePush(rel[i]));
      stack.push(rel[i]);
    }
    const m = meta.get(k);
    const v = store.get(k);
    if (!m) continue;
    if (m.type === 'kv') parts.push(encodeKvChunk(m.key, v, m.wide));
    else if (m.type === 'segment') parts.push(encodeSegmentChunk(m.index, v, m.wide));
    else if (m.type === 'kvlong') parts.push(encodeKvLongChunk(m.key, v));
    else if (m.type === 'data') parts.push(encodeDataChunk(m.data));
  }
  while (stack.length) {
    parts.push(Buffer.of(0x40));
    stack.pop();
  }
  return { ops: Buffer.concat(parts), count: entries.length };
}

/** Rebuild a design Node tree from the store (stands in for FmsWireSnapshot.rootNode() after refresh). */
function storeTree(store, meta) {
  const root = new Node();
  for (const [k, v] of store) {
    const segs = decodeKey(Buffer.from(k, 'hex'));
    let n = root;
    for (const s of segs.slice(0, -1)) {
      const seg = segmentOf(s);
      let c = n.children.get(seg);
      if (!c) n.children.set(seg, (c = new Node()));
      n = c;
    }
    const m = meta.get(k);
    const last = segs[segs.length - 1];
    if (m?.type === 'kv') n.add({ type: 'kv', key: m.key, wide: m.wide, data: v });
    else if (m?.type === 'segment') n.add({ type: 'segment', index: m.index, wide: m.wide, data: v });
    else if (m?.type === 'kvlong' || (!m && last.length > 2)) n.add({ type: 'kvlong', key: last, data: v });
    else if (m?.type === 'data') n.add({ type: 'data', data: m.data });
    else n.add({ type: 'kv', key: last.length === 1 ? last[0] : 0x80 + ((last[0] & 0x7f) << 8) + last[1], wide: last.length === 2, data: v });
  }
  return root;
}

/**
 * Fault-injecting mock FmsWireClient. `fault(kind, nth)` returns 'throw' (fail before applying),
 * 'apply-then-throw' (commit then lose the reply), or undefined.
 */
function mockClient(store, meta, fault = () => undefined) {
  const log = [];
  const counts = { uploadLeaf: 0, deleteKey: 0, updateTable: 0, downloadSubtree: 0 };
  const client = {
    log,
    counts,
    async uploadLeaf(targetKey, value) {
      const nth = ++counts.uploadLeaf;
      const f = fault('uploadLeaf', nth, targetKey);
      if (f === 'throw') throw new Error(`injected uploadLeaf fault #${nth}`);
      store.set(hex(targetKey), Buffer.from(value));
      log.push(['upload', hex(targetKey), Buffer.from(value).toString('hex')]);
      if (f === 'apply-then-throw') throw new Error(`injected uploadLeaf lost reply #${nth}`);
      return { lockError: 0 };
    },
    async deleteKey(targetKey) {
      const nth = ++counts.deleteKey;
      const f = fault('deleteKey', nth, targetKey);
      if (f === 'throw') throw new Error(`injected deleteKey fault #${nth}`);
      const p = hex(targetKey);
      for (const k of [...store.keys()]) if (k.startsWith(p)) store.delete(k);
      log.push(['delete', p]);
      if (f === 'apply-then-throw') throw new Error(`injected deleteKey lost reply #${nth}`);
      return { lockError: 0 };
    },
    async updateTable(tableKey) {
      const nth = ++counts.updateTable;
      if (fault('updateTable', nth, tableKey) === 'throw') throw new Error(`injected updateTable fault #${nth}`);
      log.push(['updateTable', hex(tableKey)]);
    },
    async downloadSubtree(targetKey) {
      counts.downloadSubtree++;
      const { ops, count } = encodeSubtreeOps(store, meta, Buffer.from(targetKey));
      return { status: count > 0 ? 2 : 0, ops, value: Buffer.alloc(0), resumeKey: Buffer.alloc(0), depth: 0, more: false, position: 0n, copyId: 0n };
    },
  };
  return client;
}

// =============================================================================================
// 3 + 4. executeRemoteDesignWrite dry run, fault-injected rollback
// =============================================================================================
const charts = openLocal(CHARTS, 'Charts-fmapp');
charts.snap.rootNode = () => charts.tree;
charts.snap.prepareTable = async () => false;
const principalRes = buildRemotePrincipal(charts.snap, 'Admin', new Uint8Array(0));
check('setup-charts-principal', principalRes.ok === true, principalRes.ok ? `privilegeSet=${principalRes.principal.privilegeSetId}` : principalRes.reason);

function makeBinding() {
  return {
    dbId: 'fms_eval',
    database: 'Charts-fmapp',
    principal: principalRes.principal,
    generation: 1,
    createdAt: Date.now(),
    scope: 'eval-scope',
    sourceKind: 'fms-wire',
    sourceLabel: 'mock:5003',
    readOnly: true,
  };
}

function makeSource(client, { receipt, refresh } = {}) {
  const calls = { getDesignReceipt: 0, setDesignReceipt: 0, refresh: 0 };
  return {
    calls,
    getBindingHandle: () => ({ client, snapshot: charts.snap, fileName: 'Charts-fmapp', hostLabel: 'mock:5003' }),
    getDesignReceipt: () => {
      calls.getDesignReceipt++;
      return receipt;
    },
    setDesignReceipt: () => {
      calls.setDesignReceipt++;
    },
    refreshBindingSnapshot: async () => {
      calls.refresh++;
      if (!refresh) throw new Error('refreshBindingSnapshot must not be called');
      return refresh(calls.refresh);
    },
  };
}

const chartsTables = charts.db.schema.tables;
const chartsScripts = charts.db.schema.scripts;
const mixedOps = [
  { op: 'rename_table', tableId: chartsTables[0].id, name: `${chartsTables[0].name}_W3C` },
  { op: 'add_table', handle: 'nt', name: 'W3CRollbackEval', fields: [{ handle: 'nk', name: 'Key', type: 'text', index: 'all' }] },
  { op: 'delete_script', scriptId: chartsScripts[chartsScripts.length - 1].id },
];

await section('dry-run', async () => {
  if (!principalRes.ok) return;
  const { store, meta } = seedStore(charts.db);
  const seed = snapshotStore(store);
  const client = mockClient(store, meta);
  const existingReceipt = { requestDigest: 'x', result: { database: 'Charts-fmapp', generation: 9, previousGeneration: 8, transactionId: 'tx-dry', replayed: false, results: [], handles: {} } };
  const source = makeSource(client, { receipt: existingReceipt });
  const res = await executeRemoteDesignWrite(source, makeBinding(), mixedOps, { dryRun: true, transactionId: 'tx-dry' });
  check('dry-run-result', res.dryRun === true && res.replayed === false && res.results.length === mixedOps.length && res.editCount > 0, `editCount=${res.editCount} results=${res.results.map((r) => r.op).join(',')}`);
  check('dry-run-handles', typeof res.handles.nt === 'number' && typeof res.handles.nk === 'number', JSON.stringify(res.handles));
  check('dry-run-wire-summary', res.wirePlanSummary.leafPutCount > 0 && res.wirePlanSummary.deleteCount > 0 && res.wirePlanSummary.maxKeyBytes > 0, JSON.stringify(res.wirePlanSummary));
  check('dry-run-zero-wire-mutations', client.counts.uploadLeaf === 0 && client.counts.deleteKey === 0 && client.counts.updateTable === 0, JSON.stringify(client.counts));
  check('dry-run-zero-receipts-no-replay', source.calls.setDesignReceipt === 0 && source.calls.getDesignReceipt === 0 && source.calls.refresh === 0, JSON.stringify(source.calls));
  check('dry-run-store-unchanged', storeDiff(seed, snapshotStore(store)).length === 0);

  let stale;
  try {
    await executeRemoteDesignWrite(source, makeBinding(), mixedOps, { dryRun: true, expectedGeneration: 99 });
  } catch (e) {
    stale = e;
  }
  check('dry-run-expected-generation', stale?.status === 409 && stale?.code === 'stale-generation', `${stale?.status}/${stale?.code}`);

  const badPrincipal = { ...makeBinding(), principal: { ...principalRes.principal, generation: 42 } };
  let denied;
  try {
    await executeRemoteDesignWrite(source, badPrincipal, mixedOps, { dryRun: true });
  } catch (e) {
    denied = e;
  }
  check('dry-run-admission-enforced', denied?.status === 403 && client.counts.uploadLeaf === 0, `${denied?.status}/${denied?.code}`);
});

await section('rollback-direct', async () => {
  const planned = planDesignEdits(charts.tree, charts.snap, mixedOps, 'Admin');
  if (!check('rollback-plan', planned.ok, planned.ok ? `edits=${planned.edits.length}` : `${planned.code}: ${planned.message}`)) return;
  const plan = compileSafeWirePlan(planned.edits, charts.tree);
  const { store, meta } = seedStore(charts.db);
  const seed = snapshotStore(store);

  const wireSubtrees = await captureRemoteSubtreeLeaves(mockClient(store, meta), plan, charts.tree);
  const rb = captureRollbackPlan(charts.tree, plan, wireSubtrees);
  const rbTree = captureRollbackPlan(charts.tree, plan);
  const entry = (l) => rb.puts.get(hex(l.targetKey));
  const existing = plan.leafPuts.filter((l) => entry(l).existed);
  const fresh = plan.leafPuts.filter((l) => !entry(l).existed);
  const deletes = plan.deletes.map((d) => rb.deletes.get(hex(d.targetKey)));
  check('rollback-plan-mix', existing.length >= 2 && fresh.length >= 2 && deletes.length >= 1, `existingPuts=${existing.length} newPuts=${fresh.length} deletes=${deletes.length}`);
  check('rollback-existing-keys-in-store', existing.every((l) => store.has(hex(l.targetKey)) && store.get(hex(l.targetKey)).equals(entry(l).priorValue)), `missing=${existing.filter((l) => !store.has(hex(l.targetKey))).map((l) => hex(l.targetKey)).join(',')}`);
  check('rollback-new-keys-absent-from-store', fresh.every((l) => !store.has(hex(l.targetKey))));
  check('rollback-delete-prior-leaves-captured', deletes.every((d) => d.priorLeaves.length > 0 && d.capturedFrom === 'wire-download'), deletes.map((d) => `${d.capturedFrom}:${d.priorLeaves.length}`).join(','));
  // Tree-walk capture fidelity (fallback when live download is unavailable): informational.
  for (const d of deletes) {
    const tw = rbTree.deletes.get(hex(d.targetKey));
    const a = new Set(d.priorLeaves.map((l) => `${hex(l.targetKey)}=${l.value.toString('hex')}`));
    const b = new Set(tw.priorLeaves.map((l) => `${hex(l.targetKey)}=${l.value.toString('hex')}`));
    const same = a.size === b.size && [...a].every((x) => b.has(x));
    info('rollback-tree-walk-fidelity', `${hex(d.targetKey)} wire=${a.size} tree=${b.size} identical=${same}`);
  }
  if (existing.length < 2 || fresh.length < 2 || deletes.length < 1) return;

  const reset = () => {
    store.clear();
    for (const e of seed) {
      const [k, v] = e.split('=');
      store.set(k, Buffer.from(v, 'hex'));
    }
  };
  const leafOf = (l) => plan.leafPuts.find((x) => x.targetKey.equals(l.targetKey));

  // A. 4th uploadLeaf fails after 3 mixed puts (existing, new, existing)
  {
    reset();
    const client = mockClient(store, meta, (kind, nth) => (kind === 'uploadLeaf' && nth === 4 ? 'throw' : undefined));
    const seq = [existing[0], fresh[0], existing[1], fresh[1]];
    const applied = [];
    let thrown;
    for (const l of seq) {
      try {
        await client.uploadLeaf(l.targetKey, leafOf(l).value);
        applied.push(entry(l));
      } catch (e) {
        thrown = e;
        break;
      }
    }
    check('rollback-A-fault-on-4th-upload', thrown !== undefined && applied.length === 3 && client.counts.uploadLeaf === 4);
    const before = client.log.length;
    const tel = await executeCompensatingRollback(client, applied);
    const rlog = client.log.slice(before);
    const expected = [
      ['upload', hex(existing[1].targetKey), entry(existing[1]).priorValue.toString('hex')],
      ['delete', hex(fresh[0].targetKey)],
      ['upload', hex(existing[0].targetKey), entry(existing[0]).priorValue.toString('hex')],
    ];
    check('rollback-A-reverse-order', JSON.stringify(rlog) === JSON.stringify(expected), JSON.stringify(rlog.map((x) => x.slice(0, 2))));
    check('rollback-A-telemetry', tel.attempted && tel.succeeded && tel.restoredOps === 3 && tel.failures.length === 0, JSON.stringify(tel));
    const diff = storeDiff(seed, snapshotStore(store));
    check('rollback-A-byte-identical', diff.length === 0, diff.slice(0, 5).join('; '));
  }

  // B. failure after a deleteKey: put existing, put new, delete, then next uploadLeaf fails
  {
    reset();
    let deleted = false;
    const client = mockClient(store, meta, (kind) => (kind === 'uploadLeaf' && deleted ? 'throw' : undefined));
    const applied = [];
    await client.uploadLeaf(existing[0].targetKey, leafOf(existing[0]).value);
    applied.push(entry(existing[0]));
    await client.uploadLeaf(fresh[0].targetKey, leafOf(fresh[0]).value);
    applied.push(entry(fresh[0]));
    await client.deleteKey(deletes[0].targetKey);
    applied.push(deletes[0]);
    deleted = true;
    let thrown;
    try {
      await client.uploadLeaf(existing[1].targetKey, leafOf(existing[1]).value);
    } catch (e) {
      thrown = e;
    }
    check('rollback-B-fault-after-delete', thrown !== undefined && storeDiff(seed, snapshotStore(store)).length > 0);
    deleted = false;
    const before = client.log.length;
    const tel = await executeCompensatingRollback(client, applied);
    const rlog = client.log.slice(before);
    const expected = [
      ...deletes[0].priorLeaves.map((l) => ['upload', hex(l.targetKey), l.value.toString('hex')]),
      ['delete', hex(fresh[0].targetKey)],
      ['upload', hex(existing[0].targetKey), entry(existing[0]).priorValue.toString('hex')],
    ];
    check('rollback-B-reverse-order', JSON.stringify(rlog) === JSON.stringify(expected), `got=${rlog.length} expected=${expected.length}`);
    check('rollback-B-telemetry', tel.succeeded && tel.restoredOps === 3, JSON.stringify(tel));
    const diff = storeDiff(seed, snapshotStore(store));
    check('rollback-B-byte-identical', diff.length === 0, diff.slice(0, 5).join('; '));
  }

  // C. in-flight op committed on FMS but its reply was lost
  {
    reset();
    const client = mockClient(store, meta, (kind, nth) => (kind === 'uploadLeaf' && nth === 4 ? 'apply-then-throw' : undefined));
    const seq = [existing[0], fresh[0], existing[1], fresh[1]];
    const applied = [];
    for (const l of seq) {
      try {
        await client.uploadLeaf(l.targetKey, leafOf(l).value);
        applied.push(entry(l));
      } catch {
        applied.push({ ...entry(l), inFlight: true });
        break;
      }
    }
    const tel = await executeCompensatingRollback(client, applied);
    check('rollback-C-inflight-telemetry', tel.succeeded && tel.restoredOps === 4, JSON.stringify(tel));
    const diff = storeDiff(seed, snapshotStore(store));
    check('rollback-C-byte-identical', diff.length === 0, diff.slice(0, 5).join('; '));
  }

  // D. a failing inverse is reported, not swallowed, and the rest still runs
  {
    reset();
    const client = mockClient(store, meta);
    const applied = [];
    for (const l of [existing[0], fresh[0]]) {
      await client.uploadLeaf(l.targetKey, leafOf(l).value);
      applied.push(entry(l));
    }
    const failing = mockClient(store, meta, (kind) => (kind === 'deleteKey' ? 'throw' : undefined));
    const tel = await executeCompensatingRollback(failing, applied);
    check('rollback-D-failure-reported', !tel.succeeded && tel.failures.length === 1 && tel.restoredOps === 1 && store.get(hex(existing[0].targetKey)).equals(entry(existing[0]).priorValue), JSON.stringify(tel));
  }
});

await section('rollback-integrated', async () => {
  if (!principalRes.ok) return;
  const freshSnapshot = (store, meta, seq, brokenCatalog = false) => ({
    generation: { ...charts.snap.generation, seq: seq + 1 },
    catalog: () => (brokenCatalog ? { tables: [], occurrences: [], relationships: [] } : charts.snap.catalog()),
    designSchema: () => charts.snap.designSchema(),
    rootNode: () => storeTree(store, meta),
    retire() {},
  });

  // E. upload fault mid-transaction inside executeRemoteDesignWrite
  {
    const { store, meta } = seedStore(charts.db);
    const seed = snapshotStore(store);
    const client = mockClient(store, meta, (kind, nth) => (kind === 'uploadLeaf' && nth === 4 ? 'throw' : undefined));
    const source = makeSource(client, { refresh: (n) => freshSnapshot(store, meta, n) });
    let err;
    try {
      await executeRemoteDesignWrite(source, makeBinding(), mixedOps, { transactionId: 'tx-fault-E' });
    } catch (e) {
      err = e;
    }
    check('rollback-E-throws-rollback-error', err instanceof RemoteDesignRollbackError, `${err?.constructor?.name}: ${err?.message?.slice(0, 200)}`);
    check('rollback-E-telemetry', err?.rollback?.attempted === true && err?.rollback?.succeeded === true && err?.rollback?.restoredOps >= 3, JSON.stringify(err?.rollback));
    check('rollback-E-message', /injected uploadLeaf fault #4/.test(err?.message ?? '') && /compensating rollback succeeded/.test(err?.message ?? ''), err?.message?.slice(0, 240));
    check('rollback-E-no-receipt', source.calls.setDesignReceipt === 0 && client.counts.updateTable === 0, JSON.stringify(source.calls));
    const diff = storeDiff(seed, snapshotStore(store));
    check('rollback-E-byte-identical', diff.length === 0, diff.slice(0, 5).join('; '));
  }

  // F. every wire op succeeds but the live readback verification fails -> full rollback
  {
    const { store, meta } = seedStore(charts.db);
    const seed = snapshotStore(store);
    const client = mockClient(store, meta);
    const source = makeSource(client, { refresh: (n) => freshSnapshot(store, meta, n, n === 1) });
    let err;
    try {
      await executeRemoteDesignWrite(source, makeBinding(), mixedOps, { transactionId: 'tx-verify-F' });
    } catch (e) {
      err = e;
    }
    check('rollback-F-verify-failure-rolls-back', err instanceof RemoteDesignRollbackError && err.code === 'remote-verify-failed' && err.status === 502, `${err?.status}/${err?.code}`);
    check('rollback-F-telemetry', err?.rollback?.succeeded === true && client.counts.updateTable >= 1, JSON.stringify(err?.rollback));
    const diff = storeDiff(seed, snapshotStore(store));
    check('rollback-F-byte-identical', diff.length === 0, diff.slice(0, 5).join('; '));
    check('rollback-F-no-receipt', source.calls.setDesignReceipt === 0);
  }
});

// =============================================================================================
// 5. Mock FMS Data API + OData v4 server (loopback HTTP)
// =============================================================================================
const SECRET = `pw-${Date.now().toString(36)}`;
const DB = 'Demo DB';

function startMockFms() {
  const state = { sessions: new Set(), issued: [], loggedOut: [], nextRecord: 1, records: new Map(), odata: new Map(), requests: [] };
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const fm = (res, status, code, message, response = {}) => json(res, status, { response, messages: [{ code: String(code), message }] });
  const basicOk = (h) => {
    const m = /^Basic (.+)$/.exec(h ?? '');
    if (!m) return 'none';
    const [acct, pw] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
    if (pw !== SECRET) return 'bad';
    return acct;
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const path = decodeURIComponent(url.pathname);
      const body = raw ? JSON.parse(raw) : undefined;
      state.requests.push(`${req.method} ${path}`);
      const dataRoot = `/fmi/data/vLatest/databases/${DB}`;
      if (path.startsWith(dataRoot)) {
        const rest = path.slice(dataRoot.length);
        if (req.method === 'POST' && rest === '/sessions') {
          const who = basicOk(req.headers.authorization);
          if (who === 'bad' || who === 'none') return fm(res, 401, 212, 'Invalid user account and/or password; please try again');
          if (who === 'nofmrest') return fm(res, 401, 9, 'Insufficient privileges');
          const token = `tok-${state.issued.length + 1}`;
          state.sessions.add(token);
          state.issued.push(token);
          res.setHeader('X-FM-Data-Access-Token', token);
          return fm(res, 200, 0, 'OK', { token });
        }
        if (req.method === 'DELETE' && rest.startsWith('/sessions/')) {
          const token = rest.slice('/sessions/'.length);
          state.sessions.delete(token);
          state.loggedOut.push(token);
          return fm(res, 200, 0, 'OK');
        }
        const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
        if (!bearer || !state.sessions.has(bearer)) return fm(res, 401, 952, 'Invalid FileMaker Data API token (*)');
        const lay = /^\/layouts\/([^/]+)(\/records(?:\/(\d+))?|\/script\/(.+))$/.exec(rest);
        if (!lay) return fm(res, 404, 3, 'Command is unavailable');
        const [, layout, , recId, script] = lay;
        if (layout === 'Missing') return fm(res, 500, 105, 'Layout is missing');
        if (script !== undefined) {
          if (script === 'Missing') return fm(res, 500, 104, 'Script is missing');
          const p = url.searchParams.get('script.param');
          return fm(res, 200, 0, 'OK', { scriptError: script === 'Fails' ? '3' : '0', scriptResult: `echo:${p ?? ''}` });
        }
        const scriptOut = () => {
          const s = req.method === 'DELETE' ? url.searchParams.get('script') : body?.script;
          const p = req.method === 'DELETE' ? url.searchParams.get('script.param') : body?.['script.param'];
          return s ? { scriptError: '0', scriptResult: `${s}:${p ?? ''}` } : {};
        };
        if (req.method === 'POST' && recId === undefined) {
          const id = String(state.nextRecord++);
          state.records.set(id, { modId: 0, fieldData: body.fieldData, portalData: body.portalData });
          return fm(res, 200, 0, 'OK', { recordId: id, modId: '0', ...scriptOut() });
        }
        const rec = state.records.get(recId);
        if (!rec) return fm(res, 500, 101, 'Record is missing');
        if (req.method === 'PATCH') {
          if (body.modId !== undefined && Number(body.modId) !== rec.modId) return fm(res, 500, 306, 'Record modification ID does not match');
          rec.modId++;
          Object.assign(rec.fieldData, body.fieldData);
          return fm(res, 200, 0, 'OK', { modId: String(rec.modId), ...scriptOut() });
        }
        if (req.method === 'DELETE') {
          state.records.delete(recId);
          return fm(res, 200, 0, 'OK', scriptOut());
        }
        return fm(res, 405, 3, 'Command is unavailable');
      }
      const odataRoot = `/fmi/odata/v4/${DB}/`;
      if (path.startsWith(odataRoot)) {
        const who = basicOk(req.headers.authorization);
        if (who === 'bad' || who === 'none') return json(res, 401, { error: { code: '212', message: 'Invalid account' } });
        const m = /^([^()]+)(?:\((.+)\))?$/.exec(path.slice(odataRoot.length));
        const [, table, keyLit] = m ?? [];
        if (table !== 'Contacts') return json(res, 404, { error: { code: '106', message: 'Table is missing' } });
        if (req.method === 'POST' && keyLit === undefined) {
          const key = body.Key;
          state.odata.set(`'${String(key).replace(/'/g, "''")}'`, { ...body });
          return json(res, 201, { '@odata.context': 'x', ...body });
        }
        if (!state.odata.has(keyLit)) return json(res, 404, { error: { code: '101', message: 'Record is missing' } });
        if (req.method === 'PATCH') {
          Object.assign(state.odata.get(keyLit), body);
          return json(res, 200, state.odata.get(keyLit));
        }
        if (req.method === 'DELETE') {
          state.odata.delete(keyLit);
          res.writeHead(204);
          return res.end();
        }
      }
      json(res, 404, { error: { code: '3', message: 'unknown route' } });
    });
  });
  return new Promise((resolveStart) => server.listen(0, '127.0.0.1', () => resolveStart({ server, state, port: server.address().port })));
}

await section('remote-runtime', async () => {
  const { server, state, port } = await startMockFms();
  try {
    const cfg = { host: 'fms.invalid', database: DB, account: 'Admin', password: SECRET, baseUrlOverride: `http://127.0.0.1:${port}` };
    const openSessions = () => state.sessions.size;
    const expectErr = async (fn) => {
      try {
        await fn();
        return undefined;
      } catch (e) {
        return e;
      }
    };

    const created = await remoteCreateRecord(cfg, { layout: 'Contacts', fieldData: { Name: 'Ada' }, portalData: { Phones: [{ 'Phones::Number': '1' }] }, script: 'AfterCreate', scriptParam: 'p1' });
    check('runtime-create', created.recordId === '1' && created.modId === '0' && created.scriptResult === 'AfterCreate:p1', JSON.stringify(created).slice(0, 200));
    check('runtime-create-session-closed', openSessions() === 0 && state.loggedOut.includes(state.issued.at(-1)), `open=${openSessions()} issued=${state.issued.at(-1)}`);

    const updated = await remoteUpdateRecord(cfg, { layout: 'Contacts', recordId: created.recordId, modId: '0', fieldData: { Name: 'Ada L' } });
    check('runtime-update', updated.modId === '1' && updated.recordId === '1' && state.records.get('1').fieldData.Name === 'Ada L', JSON.stringify(updated).slice(0, 200));

    const conflict = await expectErr(() => remoteUpdateRecord(cfg, { layout: 'Contacts', recordId: 1, modId: 0, fieldData: { Name: 'stale' } }));
    check('runtime-409-modid', conflict?.status === 409 && conflict?.code === 'remote-modid-conflict', `${conflict?.status}/${conflict?.code}`);
    check('runtime-409-session-closed', openSessions() === 0 && state.loggedOut.includes(state.issued.at(-1)));

    const ran = await remoteRunScript(cfg, { layout: 'Contacts', script: 'Do Thing', scriptParam: 'a&b=c' });
    check('runtime-run-script', ran.scriptError === '0' && ran.scriptResult === 'echo:a&b=c', JSON.stringify(ran).slice(0, 200));
    const ranFail = await remoteRunScript(cfg, { layout: 'Contacts', script: 'Fails' });
    check('runtime-run-script-error-returned', ranFail.scriptError === '3', JSON.stringify(ranFail).slice(0, 120));

    const missingScript = await expectErr(() => remoteRunScript(cfg, { layout: 'Contacts', script: 'Missing' }));
    check('runtime-404-script', missingScript?.status === 404 && missingScript?.code === 'remote-script-not-found', `${missingScript?.status}/${missingScript?.code}`);
    const missingLayout = await expectErr(() => remoteCreateRecord(cfg, { layout: 'Missing', fieldData: {} }));
    check('runtime-404-layout', missingLayout?.status === 404 && missingLayout?.code === 'remote-layout-not-found', `${missingLayout?.status}/${missingLayout?.code}`);
    const missingRecord = await expectErr(() => remoteDeleteRecord(cfg, { layout: 'Contacts', recordId: 999 }));
    check('runtime-404-record', missingRecord?.status === 404 && missingRecord?.code === 'remote-record-not-found', `${missingRecord?.status}/${missingRecord?.code}`);
    check('runtime-404-sessions-closed', openSessions() === 0);

    const deleted = await remoteDeleteRecord(cfg, { layout: 'Contacts', recordId: 1, script: 'AfterDelete', scriptParam: 'z' });
    check('runtime-delete', deleted.recordId === '1' && !state.records.has('1') && deleted.scriptResult === 'AfterDelete:z', JSON.stringify(deleted).slice(0, 160));

    const badPw = await expectErr(() => remoteCreateRecord({ ...cfg, password: SECRET + 'x' }, { layout: 'Contacts', fieldData: {} }));
    check('runtime-401-credentials', badPw?.status === 401 && badPw?.code === 'remote-auth-failed', `${badPw?.status}/${badPw?.code}`);
    const noFmrest = await expectErr(() => remoteRunScript({ ...cfg, account: 'nofmrest' }, { layout: 'Contacts', script: 'x' }));
    check('runtime-403-fmrest-disabled', noFmrest?.status === 403 && noFmrest?.code === 'remote-denied', `${noFmrest?.status}/${noFmrest?.code}`);
    const noCreds = await expectErr(() => remoteCreateRecord({ ...cfg, password: undefined }, { layout: 'Contacts', fieldData: {} }));
    check('runtime-501-no-credentials', noCreds?.status === 501, `${noCreds?.status}/${noCreds?.code}`);
    const insecure = await expectErr(() => remoteCreateRecord({ ...cfg, baseUrlOverride: 'http://example.com' }, { layout: 'Contacts', fieldData: {} }));
    check('runtime-plain-http-non-loopback-refused', insecure?.status === 400, `${insecure?.status}/${insecure?.code}`);
    const leaked = [badPw, noFmrest, conflict, missingScript].some((e) => e && (String(e.message).includes(SECRET) || /tok-\d+/.test(String(e.message))));
    check('runtime-errors-carry-no-secrets', !leaked);
    check('runtime-every-session-logged-out', state.issued.length > 0 && state.issued.every((t) => state.loggedOut.includes(t)) && openSessions() === 0, `issued=${state.issued.length} loggedOut=${state.loggedOut.length}`);

    const oc = await odataCreateRecord(cfg, { table: 'Contacts', fieldData: { Key: "O'Brien", Name: 'Pat' } });
    check('odata-create', oc.status === 201 && oc.entity?.Name === 'Pat', JSON.stringify(oc).slice(0, 160));
    const ou = await odataUpdateRecord(cfg, { table: 'Contacts', key: "O'Brien", fieldData: { Name: 'Pat B' } });
    check('odata-update-quoted-key', ou.status === 200 && state.odata.get("'O''Brien'")?.Name === 'Pat B', JSON.stringify(ou).slice(0, 160));
    const od = await odataDeleteRecord(cfg, { table: 'Contacts', key: "O'Brien" });
    check('odata-delete', od.status === 204 && !state.odata.has("'O''Brien'"), `status=${od.status}`);
    const oMissing = await expectErr(() => odataDeleteRecord(cfg, { table: 'Contacts', key: 'nobody' }));
    check('odata-404-record', oMissing?.status === 404, `${oMissing?.status}/${oMissing?.code}`);
    const oTable = await expectErr(() => odataCreateRecord(cfg, { table: 'Nope', fieldData: {} }));
    check('odata-404-table', oTable?.status === 404 && oTable?.code === 'remote-table-not-found', `${oTable?.status}/${oTable?.code}`);
    const oAuth = await expectErr(() => odataCreateRecord({ ...cfg, password: SECRET + 'x' }, { table: 'Contacts', fieldData: {} }));
    check('odata-401', oAuth?.status === 401, `${oAuth?.status}/${oAuth?.code}`);
    check('odata-no-data-api-sessions', state.issued.length === state.loggedOut.length);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// =============================================================================================
// 6. [B2] HTTPS destination pinning: TCP goes to the policy-validated resolvedIp; Host/SNI keep the hostname
// =============================================================================================
await section('runtime-https-pinning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'w3c-pin-'));
  const PIN_HOST = 'fms.example.invalid';
  try {
    const keyPath = join(dir, 'key.pem');
    const certPath = join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', `/CN=${PIN_HOST}`, '-addext', `subjectAltName=DNS:${PIN_HOST}`], { stdio: 'ignore' });
    const certPem = readFileSync(certPath);
    const seen = [];
    const server = https.createServer({ key: readFileSync(keyPath), cert: certPem }, (req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        seen.push({ method: req.method, path: decodeURIComponent(new URL(req.url, 'https://x').pathname), host: req.headers.host, sni: req.socket.servername, remote: req.socket.remoteAddress });
        const send = (body) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'POST' && req.url.endsWith('/sessions')) return send({ response: { token: 'pin-tok' }, messages: [{ code: '0', message: 'OK' }] });
        if (req.method === 'DELETE') return send({ response: {}, messages: [{ code: '0', message: 'OK' }] });
        return send({ response: { scriptError: '0', scriptResult: 'pinned' }, messages: [{ code: '0', message: 'OK' }] });
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const pinBase = { host: PIN_HOST, httpsPort: port, database: DB, account: 'Admin', password: SECRET };
    const expectErr = async (fn) => {
      try {
        await fn();
        return undefined;
      } catch (e) {
        return e;
      }
    };
    try {
      // Proof 1: unresolvable hostname + resolvedIp 127.0.0.1 + untrusted TLS succeeds (system DNS never consulted).
      const ran = await remoteRunScript({ ...pinBase, resolvedIp: '127.0.0.1', acceptUntrustedTls: true }, { layout: 'Contacts', script: 'Pin' });
      check('pin-proof1-connects-to-resolved-ip', ran.scriptResult === 'pinned' && seen.length >= 3, `requests=${seen.length}`);
      check('pin-proof1-host-header-keeps-hostname', seen.length > 0 && seen.every((r) => r.host === `${PIN_HOST}:${port}`), JSON.stringify(seen.map((r) => r.host)));
      check('pin-proof1-sni-keeps-hostname', seen.length > 0 && seen.every((r) => r.sni === PIN_HOST), JSON.stringify(seen.map((r) => r.sni)));
      check('pin-proof1-loopback-tcp', seen.every((r) => /127\.0\.0\.1$/.test(String(r.remote))), JSON.stringify(seen.map((r) => r.remote)));
      check('pin-proof1-session-logged-out', seen.some((r) => r.method === 'DELETE' && r.path.endsWith('/sessions/pin-tok')));

      // Proof 1b: with the operator CA and TLS verification ON, the certificate is verified against the hostname.
      const before = seen.length;
      const verified = await remoteRunScript({ ...pinBase, resolvedIp: '127.0.0.1', ca: certPem }, { layout: 'Contacts', script: 'Pin' });
      check('pin-proof1b-ca-verified-hostname', verified.scriptResult === 'pinned' && seen.length > before);

      // Proof 2: no baseUrlOverride and no resolvedIp -> fail closed before any connection.
      const countBefore = seen.length;
      const noPin = await expectErr(() => remoteRunScript({ ...pinBase, acceptUntrustedTls: true }, { layout: 'Contacts', script: 'Pin' }));
      check('pin-proof2-missing-resolved-ip', noPin?.status === 403 && noPin?.code === 'host-not-allowed' && seen.length === countBefore, `${noPin?.status}/${noPin?.code}`);

      // Proof 3: invalid resolvedIp -> fail closed.
      const badPin = await expectErr(() => remoteRunScript({ ...pinBase, resolvedIp: 'not-an-ip', acceptUntrustedTls: true }, { layout: 'Contacts', script: 'Pin' }));
      check('pin-proof3-invalid-resolved-ip', badPin?.status === 403 && badPin?.code === 'host-not-allowed' && seen.length === countBefore, `${badPin?.status}/${badPin?.code}`);

      // IP-literal host that differs from the pinned address is refused (Node skips lookup for literals).
      const mismatch = await expectErr(() => remoteRunScript({ ...pinBase, host: '127.0.0.2', resolvedIp: '127.0.0.1', acceptUntrustedTls: true }, { layout: 'Contacts', script: 'Pin' }));
      check('pin-ip-literal-mismatch-refused', mismatch?.status === 403 && mismatch?.code === 'host-not-allowed', `${mismatch?.status}/${mismatch?.code}`);
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(failures === 0 ? '\nALL PASS design-reliability-runtime' : `\n${failures} FAILURE(S) design-reliability-runtime`);
process.exit(failures === 0 ? 0 : 1);
