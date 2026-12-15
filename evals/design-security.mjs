#!/usr/bin/env node
// Wave 3B offline eval: security catalog writers (src/native/design-security.ts) — accounts [23,1], privilege sets
// [23,2], extended privileges [23,3]. Drives planDesignTransaction (mutateCatalog + reader readback) over copies of
// fixture .fmp12 files and checks each op through readSchema(), openFM's own sign-in path (src/auth/accounts.ts
// authenticate + src/auth/password.ts verifyPassword) and record-access decoder (src/auth/policy.ts recordProfile /
// extendedPrivilege).
//
// Every candidate is also checked for:
//   - member integrity CRCs (k4) recomputed here, independently of the writer, from the candidate's own bytes (the
//     recipes are first checked against every untouched fixture member, so the checker is itself proven);
//   - [23,c,1] header / name index / ordinal index / id set / [23,2,1,8] CRC index consistency;
//   - the fms-wire executor's order: replaying the planned edits puts-before-deletes reads back byte-identical, and the
//     compiled safe wire plan has no subtree delete over a leaf it also puts.
//
// Usage: node --no-warnings evals/design-security.mjs [--out <dir>]
//   --out writes each candidate .fmp12 (for FMDeveloperTool --checkConsistency) and results.json.
// Exit code 0 when every check passes.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree } from '../vendor/fmp12-reader/src/index.ts';
import { metadataTree, readSchema } from '../vendor/fmp12-reader/src/schema.ts';
import { decodeText } from '../vendor/fmp12-reader/src/scsu.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { planDesignEdits, planDesignTransaction } from '../src/native/design-write.ts';
import { mutateCatalog } from '../src/native/catalog-chunks.ts';
import { encodeSerialKey } from '../src/native/encode.ts';
import { compileSafeWirePlan } from '../src/fms-wire/hbam.ts';
import { authenticate } from '../src/auth/accounts.ts';
import { verifyPassword } from '../src/auth/password.ts';
import { extendedPrivilege, recordProfile } from '../src/auth/policy.ts';
import '../src/native/design-calc.ts';
import '../src/native/design-schema-ext.ts';
import '../src/native/design-security.ts';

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
const hex = (b) => (b ? Buffer.from(b).toString('hex') : undefined);
const B = (x) => Buffer.from(x ?? []);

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

/** A Snapshot-shaped object for src/auth (authenticate / recordProfile) over a candidate buffer. */
function authSnapshot(buf, label = 'eval') {
  const db = new FmpDatabase(bufferSource(buf));
  const tree = metadataTree(db.file);
  const cat = buildCatalog(db.schema, 'MDY', new Map());
  return {
    database: label,
    generation: { seq: 1, mtimeMs: 0, size: buf.length, inode: 0, openedAt: '' },
    catalog: () => cat,
    designSchema: () => db.schema,
    security: () => ({ accounts: tree.child(23, 1, 5), privilegeSets: tree.child(23, 2, 5), extendedPrivileges: tree.child(23, 3, 5) }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Independent CRC + index checker (recipes from DBEngine: DBUserAccount/DBPrivileges/DBPrivilegeExtensions::ComputeCRC)
// ---------------------------------------------------------------------------------------------------------------

const withLen = (b) => Buffer.concat([Buffer.of(b.length), b]);
const keyBytes = (n) => withLen(encodeSerialKey(n));
const u16be = (s) => Buffer.from(s, 'utf16le').swap16();
const textOf = (n, k) => n.textOrLong(k) ?? '';
const longOrInline = (n, k) => n.kv.get(k) ?? n.segments.get(k) ?? n.child(k)?.longBytes();

function accountSeed(t) {
  const k5 = t.child(2)?.kv.get(5);
  if (!(k5?.length === 2 && B(k5).readUInt16BE(0) >= 11)) return Buffer.alloc(0);
  const uuid = t.child(23, 4, 1)?.kv.get(16);
  const k254 = t.child(2)?.kv.get(254);
  return Buffer.concat([uuid?.length === 16 ? B(uuid) : Buffer.alloc(0), k254?.length === 4 ? B(k254) : Buffer.alloc(4)]);
}

function accountCrcOf(t, id, n) {
  const k6 = n.kv.get(6);
  return createHash('md5').update(Buffer.concat([
    accountSeed(t), keyBytes(id), Buffer.of(n.kv.get(2)?.[0] ?? 0), u16be(n.name ?? ''),
    k6 && k6.length >= 31 ? B(k6).subarray(0, 31) : Buffer.alloc(0),
    u16be(textOf(n, 3)), withLen(B(n.kv.get(10))), withLen(B(n.kv.get(11))),
  ])).digest('hex');
}

function accessBytes(k2, tn) {
  const b0 = k2?.length ? k2[0] : 0;
  const b1 = k2?.length > 1 ? k2[1] : 1;
  const slots = [(b0 >> 6) & 3, (b0 >> 4) & 3, (b0 >> 2) & 3, b0 & 3];
  const parts = [Buffer.of(...slots, b1 & 3)];
  slots.forEach((s, i) => {
    const c = tn?.child(6 + i);
    if (s === 2 && c) parts.push(B(longOrInline(c, 6)), withLen(B(c.kv.get(4))));
  });
  return Buffer.concat(parts);
}

function setCrcOf(t, n) {
  const k254 = t.child(2)?.kv.get(254);
  const base = k254?.length === 4 ? B(k254).readUInt32BE(0) : 0;
  const k10 = n.kv.get(10);
  const opts = ((k10?.length === 2 ? B(k10).readUInt16BE(0) : 0) ^ 0x6000) & 0xffff;
  const v = Buffer.alloc(4);
  v.writeUInt32BE((base + opts) >>> 0);
  const parts = [accessBytes(n.kv.get(2)), v, u16be(textOf(n, 3)), n.kv.get(12) ? B(n.kv.get(12)) : Buffer.alloc(2), n.kv.get(13) ? B(n.kv.get(13)) : Buffer.alloc(2)];
  for (const [tid, tn] of n.child(5)?.numbered() ?? []) {
    parts.push(keyBytes(tid), accessBytes(tn.kv.get(2), tn));
    for (const [fid, fv] of [...(tn.child(5)?.kv ?? [])].sort((a, b) => a[0] - b[0])) parts.push(keyBytes(fid), B(fv));
  }
  for (const [k, v2] of [...(n.child(9)?.kv ?? [])].sort((a, b) => a[0] - b[0])) parts.push(keyBytes(k), B(v2));
  return createHash('md5').update(Buffer.concat(parts)).digest('hex');
}

function extCrcOf(n) {
  const k2 = n.kv.get(2);
  const sharing = k2?.length === 2 && k2[0] === 1 ? k2[1] : 2;
  const members = (n.child(5)?.data ?? []).map((d) => Buffer.concat([Buffer.of(d.length + 1, d.length), B(d)]));
  return createHash('md5').update(Buffer.concat([u16be(n.name ?? ''), u16be(textOf(n, 3)), Buffer.of(sharing), ...members])).digest('hex');
}

/** Every integrity CRC and index problem in a file's [23] catalog (empty when consistent). */
function securityProblems(buf) {
  const t = metadataTree(new FmpDatabase(bufferSource(buf)).file);
  const out = [];
  const cats = { 1: (id, n) => accountCrcOf(t, id, n), 2: (id, n) => setCrcOf(t, n), 3: (id, n) => extCrcOf(n) };
  for (const c of [1, 2, 3]) {
    const members = t.child(23, c, 5)?.numbered() ?? [];
    const ids = members.map(([id]) => id);
    for (const [id, n] of members) {
      const want = cats[c](id, n);
      if (hex(n.kv.get(4)) !== want) out.push(`[23,${c},5,${id}] k4 ${hex(n.kv.get(4))} != ${want}`);
    }
    const h = t.child(23, c, 1);
    if (!h) continue;
    const count = h.kv.get(4)?.length === 4 ? B(h.kv.get(4)).readUInt32BE(0) : undefined;
    if (count !== ids.length) out.push(`[23,${c},1] k4 count ${count} != ${ids.length}`);
    const lastId = h.kv.get(0) ? B(h.kv.get(0)).readUIntBE(1, h.kv.get(0).length - 1) : 0;
    if (ids.some((id) => id > lastId)) out.push(`[23,${c},1] k0 last id ${lastId} < max member id ${Math.max(...ids)}`);
    const nameIds = (h.child(1)?.kvLong ?? []).map((e) => hex(e.data)).sort();
    const wantIds = ids.map((id) => hex(encodeSerialKey(id))).sort();
    if (JSON.stringify(nameIds) !== JSON.stringify(wantIds)) out.push(`[23,${c},1,1] name index ids ${nameIds} != ${wantIds}`);
    if (h.child(3)) {
      const ords = h.child(3).kvLong.map((e) => [B(e.key).readUInt32BE(0), hex(e.data)]).sort((a, b) => a[0] - b[0]);
      if (!ords.every(([k], i) => k === i + 1)) out.push(`[23,${c},1,3] ordinals not dense ${JSON.stringify(ords)}`);
      if (JSON.stringify(ords.map(([, d]) => d).sort()) !== JSON.stringify(wantIds)) out.push(`[23,${c},1,3] ordinal ids differ from members`);
    }
    const idSet = (h.child(7)?.data ?? []).map((d) => hex(d)).sort();
    const wantSet = ids.map((id) => hex(Buffer.of(id))).sort();
    if (ids.every((id) => id < 128) && JSON.stringify(idSet) !== JSON.stringify(wantSet)) out.push(`[23,${c},1,7] id set ${idSet} != ${wantSet}`);
    if (c === 2) {
      const idx = [...(h.child(8)?.children ?? new Map())].flatMap(([k, n]) => n.data.map((d) => `${String(k).replace(/^0x/, '')}>${hex(d)}`)).sort();
      const wantIdx = members.map(([id, n]) => `${hex(n.kv.get(4))}>${hex(Buffer.of(id))}`).sort();
      if (JSON.stringify(idx) !== JSON.stringify(wantIdx)) out.push(`[23,2,1,8] CRC index ${JSON.stringify(idx)} != ${JSON.stringify(wantIdx)}`);
    }
  }
  return out;
}

/** The whole [23] subtree as text, for comparing edit orders. */
function secView(buf) {
  const t = metadataTree(new FmpDatabase(bufferSource(buf)).file);
  const lines = [];
  const walk = (n, p) => {
    for (const [k, v] of [...n.kv].sort((a, b) => a[0] - b[0])) lines.push(`${p} k${k}=${hex(v)}`);
    for (const [k, v] of [...n.segments].sort((a, b) => a[0] - b[0])) lines.push(`${p} s${k}=${hex(v)}`);
    for (const e of [...n.kvLong].map((e) => `${hex(e.key)}>${hex(e.data)}`).sort()) lines.push(`${p} L${e}`);
    for (const d of n.data.map((d) => hex(d)).sort()) lines.push(`${p} D${d}`);
    for (const [k, c] of [...n.children].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) walk(c, `${p}.${k}`);
  };
  const s = t.child(23);
  if (s) walk(s, '23');
  return lines.join('\n');
}

const pathKey = (p) => p.map((s) => Buffer.from(s).toString('hex')).join('.');

/** Plans ops against `buf`; writes the candidate; checks CRCs/indexes; replays puts-before-deletes and compares. */
function run(label, buf, ops) {
  const { db, root, snap } = snapshotOf(buf, label);
  const plan = planDesignTransaction(buf, snap, ops, 'Admin');
  if (!plan.ok) return { plan, buf, schema: undefined, tree: undefined };
  if (outDir) writeFileSync(join(outDir, `${label}.fmp12`), plan.candidate);
  const cdb = new FmpDatabase(bufferSource(plan.candidate));
  const r = { plan, buf: plan.candidate, schema: readSchema(cdb.file), tree: metadataTree(cdb.file) };
  const problems = securityProblems(plan.candidate);
  check(`${label}: CRCs and indexes consistent`, problems.length === 0, problems.slice(0, 4).join(' | '));
  const planned = planDesignEdits(db, snap, ops, 'Admin', buf);
  if (check(`${label}: planDesignEdits ok`, planned.ok, planned.ok ? '' : `${planned.code}: ${planned.message}`)) {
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
      const puts = planned.edits.filter((e) => e.op === 'put');
      const inOrder = mutateCatalog(buf, planned.edits).file;
      const wire = mutateCatalog(buf, [...puts, ...planned.edits.filter((e) => e.op === 'delete')]).file;
      check(`${label}: puts-before-deletes reads back the same`, secView(inOrder) === secView(wire));
      const wireProblems = securityProblems(wire);
      check(`${label}: puts-before-deletes CRCs and indexes consistent`, wireProblems.length === 0, wireProblems.slice(0, 3).join(' | '));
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

const handleOf = (r, h) => (r.plan.ok ? r.plan.handles[h] : undefined);
const acctByName = (s, n) => s.accounts.find((a) => a.name === n);
const acctById = (s, id) => s.accounts.find((a) => a.id === id);
const setById = (s, id) => s.privilegeSets.find((p) => p.id === id);
const setByName = (s, n) => s.privilegeSets.find((p) => p.name === n);
const signIn = (buf, account, secret, channel = 'odata') => authenticate(authSnapshot(buf), { account, secret }, { channel });

// ---------------------------------------------------------------------------------------------------------------
// Fixtures; the checker against untouched FileMaker-written files
// ---------------------------------------------------------------------------------------------------------------

const PRIVSEC = fixture('fixtures/originals/PrivSecA-populated.fmp12');
const FLICKS = fixture('fixtures/inputs/Flicks.fmp12');
const sec0 = readSchema(new FmpDatabase(bufferSource(PRIVSEC)).file);
const [T1, T2] = sec0.tables;
const fieldId = (t, name) => t.fields.find((f) => f.name === name)?.id;
const ADMIN = acctByName(sec0, 'Admin');
const GUEST = sec0.accounts.find((a) => a.name === '[Guest]');
const READ_ONLY = 3;
const FMODATA = sec0.extendedPrivileges.find((e) => e.name === 'fmodata');

for (const rel of ['fixtures/originals/PrivSecA-populated.fmp12', 'fixtures/originals/PrivSecB-populated.fmp12', 'fixtures/originals/NativeCore-schema.fmp12', 'fixtures/inputs/Flicks.fmp12', 'fixtures/inputs/Charts.fmp12']) {
  const p = securityProblems(fixture(rel));
  check(`baseline ${rel}: checker reproduces every stored CRC and index`, p.length === 0, p.slice(0, 3).join(' | '));
}
check('fixture shape: PrivSecA has Admin on [Full Access] as the only full-access account, [Guest] id 1, fmodata',
  ADMIN?.privilegeSetId === 1 && GUEST?.id === 1 && FMODATA && sec0.accounts.filter((a) => a.privilegeSetId === 1 && !a.inactive && a.name !== '[Guest]').length === 1,
  JSON.stringify(sec0.accounts.map((a) => [a.id, a.name, a.privilegeSetId, a.inactive ?? false])));

// ---------------------------------------------------------------------------------------------------------------
// A1: create a FileMaker account; readSchema + openFM sign-in accept the password and reject a wrong one
// ---------------------------------------------------------------------------------------------------------------
const PW = 'Corr3ct horse ✓ Zoë';
const a1 = run('a1-create-account', PRIVSEC, [
  { op: 'upsert_account', handle: 'u', name: 'eval_user', password: PW, privilegeSetId: READ_ONLY, description: 'Eval account' },
]);
let a1Id;
if (expectOk('A1', a1)) {
  a1Id = handleOf(a1, 'u');
  const acct = acctById(a1.schema, a1Id);
  check('A1 readSchema account', acct?.name === 'eval_user' && acct.privilegeSetId === READ_ONLY && !acct.inactive && !acct.external && acct.passwordVerifier?.length === 62, JSON.stringify(acct));
  const node = a1.tree.child(23, 1, 5, a1Id);
  check('A1 k6 is the 31-byte fixed verifier', node?.kv.get(6)?.length === 31 && node.kv.get(6)[0] === 1);
  check('A1 src/auth verifyPassword accepts the password', verifyPassword(PW, node.kv.get(6)));
  check('A1 src/auth verifyPassword rejects a wrong password', !verifyPassword(`${PW}x`, node.kv.get(6)) && !verifyPassword('', node.kv.get(6)));
  const ok = signIn(a1.buf, 'eval_user', PW);
  check('A1 authenticate (odata) signs in on [Read-Only Access] with fmodata', ok.ok && ok.principal.accountId === a1Id && ok.principal.privilegeSetId === READ_ONLY, JSON.stringify(ok.ok ? ok.principal.profile : ok));
  const ci = signIn(a1.buf, 'EVAL_USER', PW);
  check('A1 authenticate matches the name case-insensitively', ci.ok, JSON.stringify(ci.ok ? '' : ci));
  const bad = signIn(a1.buf, 'eval_user', 'wrong');
  check('A1 authenticate rejects a wrong password', !bad.ok && bad.reason === 'wrong-password', JSON.stringify(bad));
  check('A1 description stored as k3', node && decodeText(node.kv.get(3)) === 'Eval account');
  check('A1 header count +1', hex(a1.tree.child(23, 1, 1)?.kv.get(4)) === (sec0.accounts.length + 1).toString(16).padStart(8, '0'));
  check('A1 other accounts untouched', sec0.accounts.every((a) => JSON.stringify(acctById(a1.schema, a.id)) === JSON.stringify(a)));
}

// A2: external account; [Guest] deactivate/reactivate and set assignment
const a2 = run('a2-external-guest', PRIVSEC, [
  { op: 'upsert_account', handle: 'g', name: 'eval_group', type: 'external', privilegeSetId: READ_ONLY },
  { op: 'upsert_account', accountId: GUEST.id, active: true, privilegeSetId: 2 },
]);
if (expectOk('A2', a2)) {
  const ext = acctById(a2.schema, handleOf(a2, 'g'));
  check('A2 external account reads external', ext?.external === true && ext.privilegeSetId === READ_ONLY && !ext.inactive, JSON.stringify(ext));
  const s = signIn(a2.buf, 'eval_group', 'anything');
  check('A2 openFM refuses external sign-in', !s.ok && s.reason === 'external-account-unsupported', JSON.stringify(s));
  const g = acctById(a2.schema, GUEST.id);
  check('A2 [Guest] active on [Data Entry Only]', g && !g.inactive && g.privilegeSetId === 2 && g.name === '[Guest]', JSON.stringify(g));
  const a2b = run('a2b-guest-off', a2.buf, [{ op: 'upsert_account', accountId: GUEST.id, active: false }]);
  if (expectOk('A2b', a2b)) {
    check('A2b [Guest] inactive again', acctById(a2b.schema, GUEST.id)?.inactive === true);
    check('A2b [Guest] k10 restores the original status bytes', hex(a2b.tree.child(23, 1, 5, GUEST.id)?.kv.get(10)) === hex(metadataTree(new FmpDatabase(bufferSource(PRIVSEC)).file).child(23, 1, 5, GUEST.id).kv.get(10)));
  }
}

// A3: reset password, update description, rename, then delete (on A1's candidate)
if (a1.plan.ok) {
  const PW2 = 'n3w-secret';
  const a3 = run('a3-reset-rename', a1.buf, [
    { op: 'upsert_account', accountId: a1Id, password: PW2, description: 'Renamed eval account', name: 'eval_renamed' },
  ]);
  if (expectOk('A3', a3)) {
    const k6 = a3.tree.child(23, 1, 5, a1Id)?.kv.get(6);
    check('A3 new password accepted, old rejected', verifyPassword(PW2, k6) && !verifyPassword(PW, k6));
    check('A3 sign-in by new name with new password', signIn(a3.buf, 'eval_renamed', PW2).ok);
    const old = signIn(a3.buf, 'eval_user', PW2);
    check('A3 old name no longer signs in', !old.ok && old.reason === 'unknown-account', JSON.stringify(old));
    check('A3 description updated', decodeText(a3.tree.child(23, 1, 5, a1Id).kv.get(3)) === 'Renamed eval account');
    const a3b = run('a3b-deactivate', a3.buf, [{ op: 'upsert_account', accountId: a1Id, active: false }]);
    if (expectOk('A3b', a3b)) {
      const s = signIn(a3b.buf, 'eval_renamed', PW2);
      check('A3b deactivated account refused (210)', acctById(a3b.schema, a1Id)?.inactive === true && !s.ok && s.reason === 'account-disabled', JSON.stringify(s));
    }
    const a4 = run('a4-delete-account', a3.buf, [{ op: 'delete_account', accountId: a1Id }]);
    if (expectOk('A4', a4)) {
      check('A4 account gone', !acctById(a4.schema, a1Id) && !a4.tree.child(23, 1, 5, a1Id));
      check('A4 accounts back to the fixture set', JSON.stringify(a4.schema.accounts) === JSON.stringify(sec0.accounts));
    }
  }
}

// A5: create -> rename -> password -> delete in one transaction, plus a surviving account
const a5 = run('a5-batch', PRIVSEC, [
  { op: 'upsert_account', handle: 'x', name: 'eval_tmp', password: 'p1', privilegeSetId: READ_ONLY },
  { op: 'upsert_account', handle: 'y', name: 'eval_keep', password: 'p2', privilegeSetId: READ_ONLY },
  { op: 'upsert_account', accountId: '$x', name: 'eval_tmp2', password: 'p3' },
  { op: 'upsert_account', accountId: '$y', active: false },
  { op: 'upsert_account', accountId: '$y', active: true, description: 'kept' },
  { op: 'delete_account', accountId: '$x' },
]);
if (expectOk('A5', a5)) {
  check('A5 only eval_keep survives', acctByName(a5.schema, 'eval_keep') && !acctByName(a5.schema, 'eval_tmp') && !acctByName(a5.schema, 'eval_tmp2'));
  check('A5 eval_keep signs in', signIn(a5.buf, 'eval_keep', 'p2').ok);
}

// ---------------------------------------------------------------------------------------------------------------
// Safety refusals
// ---------------------------------------------------------------------------------------------------------------
expectFail('S1 delete last active Full Access account', PRIVSEC, [{ op: 'delete_account', accountId: ADMIN.id }], 'last-full-access-account', 'validation-error');
expectFail('S2 deactivate last active Full Access account', PRIVSEC, [{ op: 'upsert_account', accountId: ADMIN.id, active: false }], 'last-full-access-account', 'validation-error');
expectFail('S3 downgrade last active Full Access account', PRIVSEC, [{ op: 'upsert_account', accountId: ADMIN.id, privilegeSetId: READ_ONLY }], 'last-full-access-account', 'validation-error');
expectFail('S4 convert last Full Access account to external', PRIVSEC, [{ op: 'upsert_account', accountId: ADMIN.id, type: 'external' }], 'last-full-access-account', 'validation-error');
expectFail('S5 modify [Full Access]', PRIVSEC, [{ op: 'upsert_privilege_set', privilegeSetId: 1, comment: 'x' }], 'builtin-privilege-set', 'conflict');
expectFail('S6 delete [Full Access]', PRIVSEC, [{ op: 'delete_privilege_set', privilegeSetId: 1, force: true }], 'builtin-privilege-set', 'conflict');
expectFail('S7 delete in-use privilege set', PRIVSEC, [{ op: 'delete_privilege_set', privilegeSetId: READ_ONLY }], 'privilege-set-in-use', 'validation-error');
expectFail('S8 delete [Guest]', PRIVSEC, [{ op: 'delete_account', accountId: GUEST.id }], 'builtin-account', 'conflict');
expectFail('S9 rename [Guest]', PRIVSEC, [{ op: 'upsert_account', accountId: GUEST.id, name: 'guest2' }], 'builtin-account', 'conflict');
expectFail('S10 duplicate account name (case-insensitive)', PRIVSEC, [{ op: 'upsert_account', name: 'ADMIN', password: 'x', privilegeSetId: 1 }], 'duplicate-account-name', 'conflict');
expectFail('S11 account on unknown set', PRIVSEC, [{ op: 'upsert_account', name: 'eval_x', password: 'x', privilegeSetId: 999 }], 'unknown-privilege-set', 'validation-error');
expectFail('S12 delete Admin after deactivating the second Full Access account in the batch', PRIVSEC, [
  { op: 'upsert_account', handle: 'fa', name: 'eval_admin2', password: 'x', privilegeSetId: 1 },
  { op: 'upsert_account', accountId: '$fa', active: false },
  { op: 'delete_account', accountId: ADMIN.id },
], 'last-full-access-account', 'validation-error');
const s13 = run('s13-second-full-access', PRIVSEC, [
  { op: 'upsert_account', name: 'eval_admin2', password: 'second', privilegeSetId: 1 },
  { op: 'upsert_account', accountId: ADMIN.id, active: false },
]);
if (expectOk('S13 deactivating Admin is allowed once another Full Access account exists', s13)) {
  check('S13 the new Full Access account signs in', signIn(s13.buf, 'eval_admin2', 'second').ok);
}
const s14 = run('s14-force-delete-in-use', PRIVSEC, [{ op: 'delete_privilege_set', privilegeSetId: READ_ONLY, force: true }]);
if (expectOk('S14 force-delete an in-use set', s14)) {
  check('S14 set gone; fmodata no longer lists it', !setById(s14.schema, READ_ONLY) && !extendedPrivilege(s14.tree.child(23, 3, 5), 'fmodata', READ_ONLY).granted);
  check('S14 accounts on it can no longer sign in', !signIn(s14.buf, 'reader', 'anything').ok);
}

// ---------------------------------------------------------------------------------------------------------------
// Privilege sets
// ---------------------------------------------------------------------------------------------------------------
const p1 = run('p1-preset-set', PRIVSEC, [
  {
    op: 'upsert_privilege_set', handle: 'p', name: 'Eval Preset', comment: 'Eval preset set', records: 'all-view-edit-delete',
    layouts: 'modifiable', scripts: 'viewOnly', valueLists: 'modifiable', printing: true, exporting: false, allowModifyPassword: true, idleDisconnect: false, menus: 'all',
  },
]);
let presetId;
if (expectOk('P1', p1)) {
  presetId = handleOf(p1, 'p');
  const p = setById(p1.schema, presetId);
  check('P1 readSchema set', p?.name === 'Eval Preset' && p.comment === 'Eval preset set' && p.records.view && p.records.create && p.records.edit && p.records.delete && !p.undecoded, JSON.stringify(p));
  check('P1 design access', p?.layouts === 'modifiable' && p.scripts === 'viewOnly' && p.valueLists === 'modifiable');
  check('P1 other options', p?.printing === true && p.exporting === false && p.allowModifyPassword === true && p.idleDisconnect === false, JSON.stringify(p));
  check('P1 recordProfile all-records', recordProfile(p1.tree.child(23, 2, 5, presetId)).kind === 'all-records');
}

const custom = {
  custom: [
    {
      tableId: T1.id, view: 'yes', edit: { formula: 'Owner = Get ( AccountName )' }, create: true, delete: 'no',
      fields: [{ fieldId: fieldId(T1, 'Title'), access: 'modifiable' }, { fieldId: fieldId(T1, 'Owner'), access: 'viewOnly' }, { fieldId: fieldId(T1, 'Salary'), access: 'none' }],
    },
    { tableId: T2.id, view: { formula: 'Owner = Get ( AccountName )' }, edit: 'no', create: false, delete: 'no', fields: 'all-view' },
  ],
};
const p2 = run('p2-custom-set', PRIVSEC, [
  { op: 'upsert_privilege_set', handle: 'c', name: 'Eval Custom', records: custom, layouts: 'viewOnly', scripts: 'viewOnly', valueLists: 'viewOnly' },
  { op: 'upsert_extended_privilege', extendedPrivilegeId: FMODATA.id, privilegeSetIds: [1, 3, 4, 5, 6, 7, '$c'] },
  { op: 'upsert_account', handle: 'cu', name: 'eval_custom_user', password: 'cpw', privilegeSetId: '$c' },
]);
let customId;
if (expectOk('P2', p2)) {
  customId = handleOf(p2, 'c');
  const snap = authSnapshot(p2.buf);
  const prof = recordProfile(p2.tree.child(23, 2, 5, customId), snap);
  const t1 = prof.tables?.[String(T1.id)];
  const t2 = prof.tables?.[String(T2.id)];
  check('P2 recordProfile custom', prof.kind === 'custom', JSON.stringify(prof));
  check('P2 table 1: view yes, create yes, delete no, edit by calculation', t1?.view.kind === 'yes' && t1.create === 'yes' && t1.delete.kind === 'no' && t1.edit.kind === 'calc' && t1.edit.calc.formula.replace(/\s+/g, '') === 'Owner=Get(AccountName)' && t1.edit.calc.contextOccurrenceId === T1.id, JSON.stringify(t1));
  check('P2 table 1 fields', t1?.defaultField === 'no-access' && t1.fields[String(fieldId(T1, 'Title'))] === 'modifiable' && t1.fields[String(fieldId(T1, 'Owner'))] === 'viewable' && t1.fields[String(fieldId(T1, 'Salary'))] === 'no-access', JSON.stringify(t1?.fields));
  check('P2 table 2: view by calculation, fields view only', t2?.view.kind === 'calc' && t2.edit.kind === 'no' && t2.create === 'no' && t2.defaultField === 'viewable', JSON.stringify(t2));
  const fixtureCustom = setById(sec0, 4);
  check('P2 readSchema reads the set as it reads FileMaker-written custom sets', JSON.stringify(setById(p2.schema, customId)?.undecoded) === JSON.stringify(fixtureCustom.undecoded) && setById(p2.schema, customId).layouts === 'viewOnly', JSON.stringify(setById(p2.schema, customId)));
  check('P2 readSchema shows fmodata on the new set', setById(p2.schema, customId)?.extendedPrivileges.includes('fmodata'));
  const s = signIn(p2.buf, 'eval_custom_user', 'cpw');
  check('P2 account on the custom set signs in with a custom profile', s.ok && s.principal.profile.kind === 'custom', JSON.stringify(s.ok ? s.principal.profile.kind : s));
}

if (p2.plan.ok) {
  const p3 = run('p3-update-custom', p2.buf, [
    {
      op: 'upsert_privilege_set', privilegeSetId: customId, name: 'Eval Custom 2', comment: 'updated',
      records: { custom: [{ tableId: T1.id, view: 'yes', edit: 'yes', create: false, delete: { formula: 'Owner = Get ( AccountName )' }, fields: 'all-modifiable' }] },
      printing: true, exporting: true,
    },
  ]);
  if (expectOk('P3', p3)) {
    const n = p3.tree.child(23, 2, 5, customId);
    const prof = recordProfile(n, authSnapshot(p3.buf));
    const t1 = prof.tables?.[String(T1.id)];
    check('P3 renamed + comment', setById(p3.schema, customId)?.name === 'Eval Custom 2' && setById(p3.schema, customId).comment === 'updated');
    check('P3 table 1 edit yes, delete by calculation, fields modifiable', t1?.edit.kind === 'yes' && t1.delete.kind === 'calc' && t1.defaultField === 'modifiable' && Object.keys(t1.fields).length === 0, JSON.stringify(t1));
    check('P3 edit calculation node and per-field entries removed', !n.child(5, T1.id, 8) && !n.child(5, T1.id, 5)?.kv.size);
    check('P3 table 2 entry removed', !n.child(5, T2.id) && !prof.tables?.[String(T2.id)], JSON.stringify(Object.keys(prof.tables ?? {})));
    check('P3 printing + exporting on', setById(p3.schema, customId)?.printing && setById(p3.schema, customId).exporting);
  }
  // Preset -> custom -> preset in one transaction on a new set, then delete an unused set.
  const p4 = run('p4-batch-and-delete', p2.buf, [
    { op: 'upsert_privilege_set', handle: 'b', name: 'Eval Batch', records: 'all-view' },
    { op: 'upsert_privilege_set', privilegeSetId: '$b', records: custom },
    { op: 'upsert_privilege_set', privilegeSetId: '$b', records: 'all-view-edit' },
    { op: 'upsert_privilege_set', handle: 'd', name: 'Eval Doomed', records: 'all-none' },
    { op: 'delete_privilege_set', privilegeSetId: '$d' },
  ]);
  if (expectOk('P4', p4)) {
    const id = handleOf(p4, 'b');
    const n = p4.tree.child(23, 2, 5, id);
    const prof = recordProfile(n, authSnapshot(p4.buf));
    check('P4 final preset create+view+edit, no per-table entries', !n.child(5)?.numbered().length && hex(n.kv.get(2)) === '5403' && prof.kind === 'custom' && prof.defaultTable.edit.kind === 'yes' && prof.defaultTable.delete.kind === 'no', JSON.stringify(prof));
    check('P4 deleted set gone', !setByName(p4.schema, 'Eval Doomed'));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Extended privileges
// ---------------------------------------------------------------------------------------------------------------
const e1 = run('e1-create-ext', PRIVSEC, [
  { op: 'upsert_privilege_set', handle: 's', name: 'Eval Ext Set', records: 'all-view' },
  { op: 'upsert_extended_privilege', handle: 'e', keyword: 'evalcustom', description: 'Eval keyword', privilegeSetIds: ['$s', READ_ONLY] },
  { op: 'upsert_extended_privilege', extendedPrivilegeId: FMODATA.id, privilegeSetIds: [1, 3, 4, 5, 6, 7, '$s'] },
]);
if (expectOk('E1', e1)) {
  const sid = handleOf(e1, 's');
  const eid = handleOf(e1, 'e');
  const ext = e1.schema.extendedPrivileges.find((x) => x.id === eid);
  check('E1 extended privilege listed', ext?.name === 'evalcustom');
  check('E1 readSchema privilegeSets show evalcustom on the two sets', setById(e1.schema, sid)?.extendedPrivileges.includes('evalcustom') && setById(e1.schema, READ_ONLY)?.extendedPrivileges.includes('evalcustom') && !setById(e1.schema, 1)?.extendedPrivileges.includes('evalcustom'));
  check('E1 fmodata now on the new set', setById(e1.schema, sid)?.extendedPrivileges.includes('fmodata') && extendedPrivilege(e1.tree.child(23, 3, 5), 'fmodata', sid).granted);
  check('E1 description and k2', decodeText(e1.tree.child(23, 3, 5, eid).kv.get(3)) === 'Eval keyword' && hex(e1.tree.child(23, 3, 5, eid).kv.get(2)) === '0101');
  const e2 = run('e2-update-delete-ext', e1.buf, [
    { op: 'upsert_extended_privilege', extendedPrivilegeId: eid, keyword: 'evalrenamed', privilegeSetIds: [] },
    { op: 'upsert_extended_privilege', handle: 'tmp', keyword: 'evaltmp' },
    { op: 'delete_extended_privilege', extendedPrivilegeId: '$tmp' },
  ]);
  if (expectOk('E2', e2)) {
    const n = e2.tree.child(23, 3, 5, eid);
    check('E2 renamed with no sets: k2 and members removed', n?.name === 'evalrenamed' && !n.kv.has(2) && !n.child(5)?.data.length && !e2.schema.privilegeSets.some((p) => p.extendedPrivileges.includes('evalrenamed')));
    check('E2 temporary privilege gone', !e2.schema.extendedPrivileges.some((x) => x.name === 'evaltmp'));
    const e3 = run('e3-delete-ext', e2.buf, [{ op: 'delete_extended_privilege', extendedPrivilegeId: eid }]);
    if (expectOk('E3', e3)) check('E3 deleted', !e3.schema.extendedPrivileges.some((x) => x.id === eid) && !e3.tree.child(23, 3, 5, eid));
  }
  const e4 = run('e4-delete-set-in-ext', e1.buf, [{ op: 'delete_privilege_set', privilegeSetId: sid }]);
  if (expectOk('E4', e4)) {
    check('E4 deleting a set removes it from extended privilege lists', !extendedPrivilege(e4.tree.child(23, 3, 5), 'fmodata', sid).granted && !(e4.tree.child(23, 3, 5, eid).child(5)?.data ?? []).some((d) => d[0] === sid));
  }
}
expectFail('E duplicate keyword', PRIVSEC, [{ op: 'upsert_extended_privilege', keyword: 'FMODATA' }], 'duplicate-extended-privilege', 'conflict');

// ---------------------------------------------------------------------------------------------------------------
// A second file (Flicks: CRC seed from [2].k5 = 0578, external accounts, header k32)
// ---------------------------------------------------------------------------------------------------------------
const f1 = run('f1-flicks', FLICKS, [
  { op: 'upsert_privilege_set', handle: 's', name: 'Eval Flicks', records: 'all-view', comment: 'x' },
  { op: 'upsert_account', handle: 'a', name: 'eval_flicks', password: 'flicks-pw', privilegeSetId: '$s' },
  { op: 'upsert_extended_privilege', handle: 'e', keyword: 'evalflicks', privilegeSetIds: ['$s'] },
]);
if (expectOk('F1', f1)) {
  const k6 = f1.tree.child(23, 1, 5, handleOf(f1, 'a'))?.kv.get(6);
  check('F1 password verifies', verifyPassword('flicks-pw', k6));
  check('F1 extended privilege on the new set', setById(f1.schema, handleOf(f1, 's'))?.extendedPrivileges.includes('evalflicks'));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (outDir) writeFileSync(join(outDir, 'results.json'), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);
