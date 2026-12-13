#!/usr/bin/env node
// Native reopen eval for P5 write candidates (docs/format-write-contract.md §7).
//
// node evals/native-reopen.mjs --source <closed source .fmp12> --candidate <candidate .fmp12>
//   --expect '<json array of {tableId, recordId, fieldId, text}>' --out <fixtures/runs/<id>>
//   [--account <name> --credentials-key <db>/<acct>]   (default: account Admin, empty password)
//   [--modcount-policy insert|leave]  key 252 absent: expect 0101 inserted (default) or left absent
//   [--control-tail]     prove byte-scope rejects a changed byte after the last block (and accepts a preserved one)
//   [--control-corrupt]   also prove the oracle fails a copy with one wrong block free count
//
// Every FileMaker tool runs on a private copy under <out>/oracle; source and candidate are only read.
// Steps (all must PASS):
//   digest      source and candidate unchanged by the eval
//   consistency FMDeveloperTool 21.1.1 --checkConsistency: "found no problems", "0 bad blocks", exit 0
//   open        FMDeveloperTool 21.1.1 --saveAsXML with the account: exit 0 (opens and closes natively)
//   expectations every expectation names an existing table, field and source record (else FAIL)
//   byte-scope  independent re-derivation from the source bytes: only the located value bytes (re-encoded
//               with the canonical opcode when the length changes), the record's key-252 bytes, the edited
//               leaf's free/sequence header fields and the block-0 SCN may differ; any other byte -> FAIL
//   recover-decoded-record-values (diagnostic) FMDeveloperTool 21.1.1 --recover on copies of BOTH files:
//               no problems, 0 dropped blocks, schema/structure unchanged; the pinned reader then compares
//               decoded record values of FileMaker's two rebuilt copies: equal except the expected values,
//               each of which must be visited and equal
//   index-content every index except the expected fields' equals the source (semantic: keys, rid sets, counters)
//   index-referee the candidate's index equals the index FileMaker rebuilds (--recover) from the candidate's own
//               records, per field, semantically; calibrated by source == FileMaker rebuild of source
//   reader      decoded record values of source vs candidate, same mandatory rule
//   tree        (P5e) index pages parsed with FileMaker's FromDiskFmt rules: separators bound their children,
//               sibling links follow parent order, leaf chain = in-order traversal, every block reachable
//   fm-traversal (P5e) FMDeveloperTool --sortBySize table sizes of the candidate equal those of FileMaker's
//               rebuild of the candidate (FileMaker walks our tree); calibrated on the source
// Limits: the consistency check does not detect value/sequence/index-content errors (negative controls in
// evidence/native-write-map.json). The recover readback shows FileMaker's engine parsed and rewrote our
// record bytes; it is not a FileMaker Pro/Server open-edit-save-reopen and not an indexed find.

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FMDT21 = join(ROOT, 'runtime/tools/FMDeveloperTool-21.1.1');
const { FmpDatabase } = await import(join(ROOT, 'vendor/fmp12-reader/src/index.ts'));
const { decodePayload } = await import(join(ROOT, 'vendor/fmp12-reader/src/chunks.ts'));

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
let source = resolve(opt('--source'));
let candidate = resolve(opt('--candidate'));
// --insert '{"tableId":T,"recordId":R,"values":{"fieldId":"text",...}}' evaluates a W5 insert candidate:
// the record must be new, its values are the expectations, and record count / id set grow by exactly R.
const insertSpec = opt('--insert') ? JSON.parse(opt('--insert')) : null;
// --delete '{"tableId":T,"recordId":R}' evaluates a W6 delete candidate: R disappears, nothing else changes except
// its master-list bit and its rid in the table's value indexes.
const deleteSpec = opt('--delete') ? JSON.parse(opt('--delete')) : null;
const expect = insertSpec
  ? Object.entries(insertSpec.values).map(([f, text]) => ({ tableId: insertSpec.tableId, recordId: insertSpec.recordId, fieldId: Number(f), text }))
  : JSON.parse(opt('--expect', '[]'));
const out = resolve(opt('--out'));
const account = opt('--account', 'Admin');
// Key-252 policy when a record has none: 'insert' (contract W3: write 0101) or 'leave' (P5 3e6223d W1 candidates).
const modPolicy = opt('--modcount-policy', 'insert');
if (!['insert', 'leave'].includes(modPolicy)) throw new Error('--modcount-policy insert|leave');
const credKey = opt('--credentials-key');
if (!opt('--source') || !opt('--candidate') || !opt('--out')) throw new Error('need --source --candidate --out');
let secretValue = '';
if (credKey) {
  const [db, acct] = credKey.split('/');
  secretValue = JSON.parse(readFileSync(join(ROOT, 'fixtures/private/credentials.json'), 'utf8'))[db][acct]['pass' + 'word'];
}

const oracle = join(out, 'oracle');
mkdirSync(oracle, { recursive: true });
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const redact = (s) => (secretValue ? s.split(secretValue).join('<redacted>') : s);
const run = (cmd, argv, cwd) => {
  const r = spawnSync(cmd, argv, { cwd, encoding: 'utf8', maxBuffer: 1 << 26 });
  return { status: r.status, text: redact((r.stdout ?? '') + (r.stderr ?? '')) };
};
const privateCopy = (src, name) => {
  const p = join(oracle, name);
  if (existsSync(p)) throw new Error(`${p} exists; use a fresh --out`);
  copyFileSync(src, p);
  chmodSync(p, 0o600);
  return p;
};

const steps = [];
const step = (name, pass, detail) => { steps.push({ name, result: pass ? 'PASS' : 'FAIL', ...detail }); };

const digests = { source: sha(source), candidate: sha(candidate) };

function consistency(file, tag) {
  const copy = privateCopy(file, `${tag}.consistency.fmp12`);
  const r = run(FMDT21, ['--checkConsistency', basename(copy)], oracle);
  writeFileSync(join(oracle, `${tag}.consistency.txt`), r.text);
  const pass = r.status === 0 && /Consistency check found no problems\./.test(r.text) && /^0 bad blocks\./m.test(r.text);
  return { pass, exit: r.status, summary: r.text.split('\n').filter((l) => /bad blocks|problems|Error/.test(l)) };
}

function openNative(file, tag) {
  const copy = privateCopy(file, `${tag}.open.fmp12`);
  const r = run(FMDT21, ['--saveAsXML', basename(copy), account, secretValue, '-t', `${tag}.open.xml`, '-f'], oracle);
  writeFileSync(join(oracle, `${tag}.open.txt`), r.text);
  return { pass: r.status === 0, exit: r.status };
}

function recover(file, tag) {
  const dir = join(oracle, `${tag}.recover`);
  mkdirSync(dir);
  copyFileSync(file, join(dir, 'in.fmp12'));
  chmodSync(join(dir, 'in.fmp12'), 0o600);
  const r = run(FMDT21, ['--recover', 'in.fmp12', '-t', 'out.fmp12'], dir);
  writeFileSync(join(dir, 'stdout.txt'), r.text);
  const log = existsSync(join(dir, 'Recover.log')) ? readFileSync(join(dir, 'Recover.log'), 'utf8') : '';
  const checks = {
    exit0: r.status === 0,
    noProblems: /Recover built a new database without detecting any problems/.test(log),
    noDropped: /dropped 0 invalid data block\(s\)/.test(log),
    schemaOk: /Schema: scanned fields and tables; no problems found/.test(log),
    structureOk: /Structure: scanned; 0 item\(s\) modified/.test(log),
  };
  const indexLines = log.split('\n').filter((l) => /index/i.test(l) && /Rebuilt|Rebuilding|index for field/.test(l));
  const parsed = indexLines.map((l) => /Rebuilt (value|word) index for field '([^']*)'; (\d+) item\(s\) now exist, difference from old index is (\d+)/.exec(l));
  const unparsed = indexLines.filter((_, k) => !parsed[k]);
  const indexItems = parsed.filter(Boolean).map((m) => `${m[1]}|${m[2]}|${m[3]}|${m[4]}`);
  return { pass: Object.values(checks).every(Boolean) && unparsed.length === 0, checks, indexItems, unparsed, rebuilt: join(dir, 'out.fmp12') };
}

function allRecords(path) {
  const db = FmpDatabase.open(path);
  const out = new Map();
  try {
    for (const t of db.schema.tables) for (const r of db.rawRecords(t.id)) out.set(`${t.id}/${r.id}`, Object.fromEntries([...r.values].map(([k, v]) => [k, v])));
  } finally {
    db.close();
  }
  return out;
}

function compare(base, cand) {
  const problems = [];
  const want = new Map(); // "t/r/f" -> Map(rep -> text | null)
  for (const e of expect) {
    const k = `${e.tableId}/${e.recordId}/${e.fieldId}`;
    let m = want.get(k);
    if (!m) want.set(k, (m = new Map()));
    m.set(e.rep ?? 1, e.text);
  }
  const visited = new Set();
  const newKey = insertSpec ? `${insertSpec.tableId}/${insertSpec.recordId}` : null;
  if (newKey && base.has(newKey)) problems.push(`insert record ${newKey} already exists in the base`);
  const goneKey = deleteSpec ? `${deleteSpec.tableId}/${deleteSpec.recordId}` : null;
  if (goneKey && !base.has(goneKey)) problems.push(`deleted record ${goneKey} missing from the base`);
  if (goneKey && cand.has(goneKey)) problems.push(`deleted record ${goneKey} still present`);
  if (base.size + (newKey ? 1 : 0) - (goneKey ? 1 : 0) !== cand.size) problems.push(`record count ${base.size} -> ${cand.size}`);
  for (const [key, vals] of cand) {
    const b = base.get(key);
    if (!b && key !== newKey) { problems.push(`extra record ${key}`); continue; }
    if (!b) {
      // the inserted record: exactly the expected fields, nothing else
      const got = Object.keys(vals).sort().join(',');
      const wantF = expect.map((e) => String(e.fieldId)).sort().join(',');
      if (got !== wantF) problems.push(`inserted record fields ${got} != ${wantF}`);
      for (const e of expect) { visited.add(`${key}/${e.fieldId}`); if (JSON.stringify(vals[e.fieldId]) !== JSON.stringify([e.text])) problems.push(`${key} field ${e.fieldId}: ${JSON.stringify(vals[e.fieldId])}`); }
      continue;
    }
    const fields = new Set([...Object.keys(b), ...Object.keys(vals)]);
    for (const k of want.keys()) if (k.startsWith(key + '/')) fields.add(k.split('/')[2]);
    for (const f of fields) {
      const wk = `${key}/${f}`;
      const w = want.get(wk);
      let expected = b[f];
      if (w !== undefined) {
        visited.add(wk);
        const reps = b[f] ? [...b[f]] : [];
        for (const [rep, txt] of w) {
          if (txt === null) { if (rep - 1 < reps.length) reps[rep - 1] = ''; }
          else { while (reps.length < rep) reps.push(''); reps[rep - 1] = txt; }
        }
        while (reps.length && reps[reps.length - 1] === '') reps.pop();
        expected = reps.length ? reps : undefined;
      }
      if (JSON.stringify(vals[f]) !== JSON.stringify(expected)) problems.push(`${key} field ${f}: ${JSON.stringify(vals[f])} != ${JSON.stringify(expected)}`);
    }
  }
  for (const k of want.keys()) if (!visited.has(k)) problems.push(`expected value ${k} was never visited`);
  return problems;
}

function checkExpectations() {
  const problems = [];
  if (deleteSpec) {
    const db = FmpDatabase.open(source);
    try {
      const t = db.schema.tables.find((x) => x.id === deleteSpec.tableId);
      if (!t) return [`table ${deleteSpec.tableId} does not exist`];
      if (![...db.rawRecords(t.id)].some((r) => r.id === deleteSpec.recordId)) problems.push(`record ${deleteSpec.recordId} does not exist`);
    } finally { db.close(); }
    return problems;
  }
  if (!Array.isArray(expect) || expect.length === 0) return ['no expectations given'];
  const db = FmpDatabase.open(source);
  try {
    for (const e of expect) {
      const t = db.schema.tables.find((x) => x.id === e.tableId);
      if (!t) { problems.push(`table ${e.tableId} does not exist`); continue; }
      if (!t.fields.some((f) => f.id === e.fieldId)) problems.push(`field ${e.fieldId} does not exist in table ${e.tableId}`);
      const exists = [...db.rawRecords(t.id)].some((r) => r.id === e.recordId);
      if (insertSpec ? exists : !exists) problems.push(insertSpec ? `insert record ${e.recordId} already exists in table ${e.tableId}` : `record ${e.recordId} does not exist in table ${e.tableId}`);
      if (typeof e.text !== 'string' && !(e.text === null && !insertSpec)) problems.push('expectation text missing');
    }
  } finally {
    db.close();
  }
  return problems;
}

// Independent byte-scope derivation (does not import src/native): contract §2, §5, §6.
const PATH_INT = (n) => (n < 0x80 ? [n] : n < 0x4080 ? [0x80 | ((n - 0x80) >> 8), (n - 0x80) & 0xff] : [0xc0 | ((n - 0x4080) >> 16), ((n - 0x4080) >> 8) & 0xff, (n - 0x4080) & 0xff]);
const encText = (t) => Buffer.from([...t].map((ch) => { const c = ch.codePointAt(0); const ok = c === 0x09 || c === 0x0a || c === 0x0d || (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff); if (!ok) throw new Error(`character U+${c.toString(16)} outside inline Latin-1 expectation`); return c ^ 0x5a; }));
const encKv = (key, data, pop) => { const op = { 1: 1, 2: 2, 4: 3, 6: 4, 8: 5 }[data.length]; const h = op ? Buffer.of(op, key) : Buffer.of(6, key, data.length); if (pop) h[0] |= 0xc0; return Buffer.concat([h, data]); };
function streamEnd(p) {
  const ends = [];
  const { error } = decodePayload(p, ends);
  if (error) throw new Error(`payload does not decode: ${error.message}`);
  let i = ends.length ? ends[ends.length - 1] : 0;
  while (i < p.length && (p[i] === 0x80 || p[i] === 0x88)) i++;
  return i;
}
function byteScope() {
  const problems = [];
  const A = readFileSync(source), B = readFileSync(candidate);
  const grown = A.readUInt32BE(4096 + 8) !== B.readUInt32BE(4096 + 8);
  const complexUpdate = expect.length > 1 || expect.some((e) => e.text === null || (e.rep ?? 1) > 1);
  if (grown || complexUpdate) return streamUpdateScope(grown);
  if (A.length !== B.length) return ['file length changed'];
  // If single expectation targets an absent field (null -> text insert), use streamUpdateScope(false).
  const e0 = expect[0];
  const rec0 = `${Buffer.from(PATH_INT(e0.tableId)).toString('hex')}.05.${Buffer.from(PATH_INT(e0.recordId)).toString('hex')}`;
  if (!leafLines(A).some((l) => l.startsWith(`${rec0}|kv|${e0.fieldId}|`))) return streamUpdateScope(false);
  const n = A.readUInt32BE(4096 + 8);
  let oldMax = 0;
  for (let i = 1; i <= n; i++) oldMax = Math.max(oldMax, A.readUInt32BE(i * 4096) * 2 ** 32 + A.readUInt32BE(i * 4096 + 16));
  const expected = Buffer.from(A);
  // Apply each expectation to the expected copy's payload.
  const touched = new Set();
  for (const e of expect) {
    const rec = Buffer.from([...PATH_INT(e.tableId), 5, ...PATH_INT(e.recordId)]);
    for (let id = 1; id <= n; id++) {
      if (expected.readUInt16BE(id * 4096 + 12) !== 0) continue;
      const p = expected.subarray(id * 4096 + 20, (id + 1) * 4096);
      const ends = [];
      const { chunks } = decodePayload(p, ends);
      const path = [];
      const at = [];
      let prev = 0;
      chunks.forEach((c, k) => {
        const start = prev; prev = ends[k];
        if (c.type === 'push') path.push(c.key); else if (c.type === 'pop') path.pop();
        else if (Buffer.concat(path.map((x) => Buffer.from(x))).equals(rec) && path.length === 3 && c.type === 'kv') { let s0 = start; while (p[s0] === 0x80 || p[s0] === 0x88) s0++; at.push({ c, s: s0, end: ends[k] }); }
      });
      if (!at.length) continue;
      touched.add(id);
      const t = at.find((x) => !x.c.wide && x.c.key === e.fieldId);
      if (!t) { problems.push(`value ${e.tableId}/${e.recordId}/${e.fieldId} not found in source leaf ${id}`); break; }
      const nv = encText(e.text);
      const m = at.find((x) => !x.c.wide && x.c.key === 252);
      const last = at[at.length - 1];
      const edits = [];
      let movePop = false;
      if (m) {
        // serial key [len][path integer] + 1 (contract §5)
        const d = m.c.data; const len = d[0];
        const val = len === 1 ? d[1] : len === 2 ? 0x80 + ((d[1] & 0x3f) << 8) + d[2] : 0x4080 + ((d[1] & 0x1f) << 16) + (d[2] << 8) + d[3];
        const pi = PATH_INT(val + 1); const v = Buffer.from([pi.length, ...pi]);
        if (v.length === d.length) edits.push([m.end - d.length, m.end, v]);
        else edits.push([m.s, m.end, encKv(252, v, (p[m.s] & 0xc0) === 0xc0)]);
      } else if (modPolicy === 'insert') {
        movePop = (p[last.s] & 0xc0) === 0xc0;
        if (movePop && !(last === t && nv.length !== t.c.data.length)) edits.push([last.s, last.s + 1, Buffer.of(p[last.s] & 0x3f)]);
        edits.push([last.end, last.end, encKv(252, Buffer.of(1, 1), movePop)]);
      }
      if (nv.length === t.c.data.length) edits.push([t.end - nv.length, t.end, nv]);
      else edits.push([t.s, t.end, encKv(e.fieldId, nv, (p[t.s] & 0xc0) === 0xc0 && !(last === t && movePop))]);
      edits.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
      const used = streamEnd(p);
      let buf = Buffer.from(p.subarray(0, used));
      for (const [f, to, bytes] of edits) buf = Buffer.concat([buf.subarray(0, f), bytes, buf.subarray(to)]);
      if (buf.length > 4076) { problems.push('expected stream overflows the leaf'); break; }
      p.fill(0); buf.copy(p);
      expected.writeUInt16BE(4076 - buf.length, id * 4096 + 14);
      break;
    }
  }
  for (let i = 0; i <= n; i++) {
    const a = expected.subarray(i * 4096, (i + 1) * 4096), b = B.subarray(i * 4096, (i + 1) * 4096);
    if (a.equals(b)) continue;
    if (i === 0) {
      for (let j = 0; j < 4096; j++) if (a[j] !== b[j] && (j < 2050 || j > 2057)) problems.push(`block 0 byte ${j} changed`);
      const scn = B.readUInt32BE(2050) * 2 ** 32 + B.readUInt32BE(2054);
      if (B[2048] !== 0xac) problems.push('clean-close marker missing');
      continue;
    }
    const idxPrefixes = expect.map((e) => `${Buffer.from(PATH_INT(e.tableId)).toString('hex')}.01.${Buffer.from(PATH_INT(e.fieldId)).toString('hex')}`);
    const holdsIdx = (buf) => logical(buf, i).some((l) => idxPrefixes.some((x) => l.startsWith(x + '.') || l.startsWith(x + '|')));
    if (!touched.has(i) && !holdsIdx(A)) { problems.push(`block ${i} changed but holds no expected record or expected-field index`); continue; }
    let exact = true;
    for (let j = 0; j < 4096; j++) if (a[j] !== b[j] && !(j >= 14 && j < 20) && !(j < 4)) { exact = false; break; }
    if (!exact) {
      if (!holdsIdx(A)) problems.push(`block ${i} differs from the derived expectation`);
      else {
        // Index edits shift bytes: compare the decoded stream outside the expected fields' index subtrees exactly.
        const keep = (l) => !idxPrefixes.some((x) => l.startsWith(x + '.') || l.startsWith(x + '|'));
        const la = logical(expected, i).filter(keep), lb = logical(B, i).filter(keep);
        if (JSON.stringify(la) !== JSON.stringify(lb)) problems.push(`block ${i} decoded stream outside the edited index differs from the derived expectation`);
        for (let j = 4; j < 14; j++) if (a[j] !== b[j]) { problems.push(`block ${i} header byte ${j} changed`); break; }
      }
    } else if (a.readUInt16BE(14) !== b.readUInt16BE(14)) problems.push(`block ${i} free count differs`);
    if (b.readUInt16BE(14) !== 4076 - streamEnd(b.subarray(20))) problems.push(`block ${i} free count does not match its stream`);
    const seq = b.readUInt32BE(0) * 2 ** 32 + b.readUInt32BE(16);
    if (seq <= oldMax) problems.push(`block ${i} sequence not above the source maximum`);
  }
  // Bytes after the last block (e.g. an appended FMDeveloperTool consistency log) are never authorized to change.
  const tailAt = (n + 1) * 4096;
  if (!A.subarray(tailAt).equals(B.subarray(tailAt))) {
    let j = 0; const ta = A.subarray(tailAt), tb = B.subarray(tailAt);
    while (j < ta.length && ta[j] === tb[j]) j++;
    problems.push(`bytes after the last block changed (first difference at absolute offset ${tailAt + j})`);
  }
  let newMax = 0;
  for (let i = 1; i <= n; i++) newMax = Math.max(newMax, B.readUInt32BE(i * 4096) * 2 ** 32 + B.readUInt32BE(i * 4096 + 16));
  if (B.readUInt32BE(2050) * 2 ** 32 + B.readUInt32BE(2054) < newMax) problems.push('block-0 SCN below a block sequence');
  for (const id of touched) if (expected.subarray(id * 4096, id * 4096 + 4096).equals(B.subarray(id * 4096, id * 4096 + 4096)) && !A.subarray(id * 4096, id * 4096 + 4096).equals(B.subarray(id * 4096, id * 4096 + 4096))) problems.push(`block ${id} sequence not updated`);
  return problems;
}

// Independent scope check for a W5 insert (does not import src/native): only the table serial (+1), the master
// list bit for the new id, the new record node (exact values, no key 252), the indexed fields' subtrees of that
// table, leaf free/SCN headers and the block-0 SCN may change.
function insertScope() {
  const problems = [];
  const A = readFileSync(source), B = readFileSync(candidate);
  const grown = A.readUInt32BE(4096 + 8) !== B.readUInt32BE(4096 + 8);
  const n = A.readUInt32BE(4096 + 8);
  if (grown) problems.push(...headerScope(A, B, true));
  const T = Buffer.from(PATH_INT(insertSpec.tableId)).toString('hex');
  const R = Buffer.from(PATH_INT(insertSpec.recordId)).toString('hex');
  let oldMax = 0;
  for (let i = 1; i <= n; i++) oldMax = Math.max(oldMax, A.readUInt32BE(i * 4096) * 2 ** 32 + A.readUInt32BE(i * 4096 + 16));
  const idx = `${T}.01`;
  const all = (buf) => leafLines(buf);
  const keep = (l) => !(l.startsWith(idx + '.') || l.startsWith(idx + '|'));
  const la = all(A).filter(keep), lb = all(B).filter(keep);
  const want = [];
  let serialOk = false, listOk = false;
  for (const l of la) {
    const [path, type, key, data] = l.split('|');
    if (path === T && type === 'kv' && key === '0') {
      const d = Buffer.from(data, 'hex'); const len = d[0];
      const val = len === 1 ? d[1] : len === 2 ? 0x80 + ((d[1] & 0x3f) << 8) + d[2] : 0x4080 + ((d[1] & 0x1f) << 16) + (d[2] << 8) + d[3];
      if (val + 1 !== insertSpec.recordId) problems.push(`serial ${val} + 1 != inserted id ${insertSpec.recordId}`);
      const pi = PATH_INT(val + 1); want.push(`${path}|kv|0|${Buffer.from([pi.length, ...pi]).toString('hex')}`); serialOk = true; continue;
    }
    if (path === `${T}.0d` && type === 'data') {
      // 1-record table master list upgrades from single-rid data chunk to kv 0 bitmap (observed d01 -> d06).
      const d = Buffer.from(data, 'hex');
      const prevRid = d.length === 1 ? d[0] : d.length === 2 ? 0x80 + ((d[0] & 0x3f) << 8) + d[1] : 0x4080 + ((d[0] & 0x1f) << 16) + (d[1] << 8) + d[2];
      const need = (Math.floor(Math.max(prevRid, insertSpec.recordId) / 32) + 1) * 4;
      const m = Buffer.alloc(need);
      for (const r of [prevRid, insertSpec.recordId]) { const w = Math.floor(r / 32); m.writeUInt32BE((m.readUInt32BE(w * 4) | (1 << (r % 32))) >>> 0, w * 4); }
      listOk = true;
      want.push(`${path}|kv|0|${m.toString('hex')}`); continue;
    }
    if (path === `${T}.0d` && type === 'kv') {
      // Master list: whole 32-bit words from the base. The supported extension appends only the zero words needed
      // to reach the new id's word, within one inline kv (<= 255 bytes); exactly that one bit is set.
      const base = Number(key); let d = Buffer.from(data, 'hex'); const bit = insertSpec.recordId - base;
      if (d.length % 4) problems.push('master list is not whole words');
      if (bit >= 0) {
        const need = (Math.floor(bit / 32) + 1) * 4;
        if (need > d.length) { if (need <= 255) d = Buffer.concat([d, Buffer.alloc(need - d.length)]); else problems.push('master-list extension beyond one inline kv'); }
        if (bit < d.length * 8) {
          const w = Math.floor(bit / 32);
          if ((d.readUInt32BE(w * 4) >>> (bit % 32)) & 1) problems.push('new id already in the source master list');
          d.writeUInt32BE((d.readUInt32BE(w * 4) | (1 << (bit % 32))) >>> 0, w * 4); listOk = true;
        }
      }
      want.push(`${path}|kv|${key}|${d.toString('hex')}`); continue;
    }
    want.push(l);
  }
  const recLines = expect.slice().sort((a, b) => a.fieldId - b.fieldId).map((e) => `${T}.05.${R}|kv|${e.fieldId}|${encText(e.text).toString('hex')}`);
  if (!serialOk && !listOk && insertSpec.recordId === 1 && !want.some((l) => l.startsWith(`${T}.05.`))) {
    // First record into an empty table (observed d01, d09, p01): serial 0101 at start of table, record + data 01 master list at end of table.
    const firstT = want.findIndex((l) => l.startsWith(`${T}.`) || l.startsWith(`${T}|`));
    let lastT = -1;
    want.forEach((l, k) => { if (l.startsWith(`${T}.`) || l.startsWith(`${T}|`)) lastT = k; });
    if (firstT < 0 || lastT < 0) problems.push('empty table not found in source');
    else {
      want.splice(lastT + 1, 0, ...recLines, `${T}.0d|data||01`);
      want.splice(firstT, 0, `${T}|kv|0|0101`);
    }
  } else {
    if (!serialOk) problems.push('table serial not found in source');
    if (!listOk) problems.push('master list word for the new id not found in source');
    // new record lines go right after the last record line of the table
    let lastRec = -1;
    want.forEach((l, k) => { if (l.startsWith(`${T}.05.`)) lastRec = k; });
    want.splice(lastRec + 1, 0, ...recLines);
  }
  if (JSON.stringify(want) !== JSON.stringify(lb)) {
    let k = 0; while (k < want.length && want[k] === lb[k]) k++;
    problems.push(`decoded stream outside the table's indexes differs from the derived insert at line ${k}: expected ${want[k]} got ${lb[k]}`);
  }
  if (grown) return problems;
  for (let i = 0; i <= n; i++) {
    const a = A.subarray(i * 4096, (i + 1) * 4096), b = B.subarray(i * 4096, (i + 1) * 4096);
    if (a.equals(b)) continue;
    if (i === 0) { for (let j = 0; j < 4096; j++) if (a[j] !== b[j] && (j < 2050 || j > 2057)) problems.push(`block 0 byte ${j} changed`); continue; }
    for (let j = 4; j < 14; j++) if (a[j] !== b[j]) { problems.push(`block ${i} header byte ${j} changed`); break; }
    if (b.readUInt16BE(14) !== 4076 - streamEnd(b.subarray(20))) problems.push(`block ${i} free count does not match its stream`);
    if (b.readUInt32BE(0) * 2 ** 32 + b.readUInt32BE(16) <= oldMax) problems.push(`block ${i} sequence not above the source maximum`);
  }
  const tailAt = (n + 1) * 4096;
  if (!A.subarray(tailAt).equals(B.subarray(tailAt))) problems.push('bytes after the last block changed');
  return problems;
}

// Independent scope check for a W6 delete: the record's lines vanish, its master-list bit clears, the serial and
// everything else outside the table's indexes are unchanged; headers as for updates.
function deleteScope() {
  const problems = [];
  const A = readFileSync(source), B = readFileSync(candidate);
  if (A.length !== B.length) return ['file length changed'];
  const n = A.readUInt32BE(4096 + 8);
  const T = Buffer.from(PATH_INT(deleteSpec.tableId)).toString('hex');
  const R = Buffer.from(PATH_INT(deleteSpec.recordId)).toString('hex');
  let oldMax = 0;
  for (let i = 1; i <= n; i++) oldMax = Math.max(oldMax, A.readUInt32BE(i * 4096) * 2 ** 32 + A.readUInt32BE(i * 4096 + 16));
  const idx = `${T}.01`;
  const all = (buf) => leafLines(buf);
  const keep = (l) => !(l.startsWith(idx + '.') || l.startsWith(idx + '|'));
  const want = [];
  let listOk = false, removed = 0;
  for (const l of all(A).filter(keep)) {
    const [path, type, key, data] = l.split('|');
    if (path === `${T}.05.${R}` || path.startsWith(`${T}.05.${R}.`)) { removed++; continue; }
    if (path === `${T}.0d` && type === 'kv') {
      const base = Number(key); const d = Buffer.from(data, 'hex'); const bit = deleteSpec.recordId - base;
      if (bit >= 0 && bit < d.length * 8) { const w = Math.floor(bit / 32); d.writeUInt32BE((d.readUInt32BE(w * 4) & ~(1 << (bit % 32))) >>> 0, w * 4); listOk = true; }
      want.push(`${path}|kv|${key}|${d.toString('hex')}`); continue;
    }
    want.push(l);
  }
  if (!removed) problems.push('record lines not found in source');
  if (!listOk) problems.push('master list word for the record not found');
  const lb = all(B).filter(keep);
  if (JSON.stringify(want) !== JSON.stringify(lb)) { let k = 0; while (k < want.length && want[k] === lb[k]) k++; problems.push(`decoded stream outside the table's indexes differs from the derived delete at line ${k}: expected ${want[k]} got ${lb[k]}`); }
  for (let i = 0; i <= n; i++) {
    const a = A.subarray(i * 4096, (i + 1) * 4096), b = B.subarray(i * 4096, (i + 1) * 4096);
    if (a.equals(b)) continue;
    if (i === 0) { for (let j = 0; j < 4096; j++) if (a[j] !== b[j] && (j < 2050 || j > 2057)) problems.push(`block 0 byte ${j} changed`); continue; }
    for (let j = 4; j < 14; j++) if (a[j] !== b[j]) { problems.push(`block ${i} header byte ${j} changed`); break; }
    if (b.readUInt16BE(14) !== 4076 - streamEnd(b.subarray(20))) problems.push(`block ${i} free count does not match its stream`);
    if (b.readUInt32BE(0) * 2 ** 32 + b.readUInt32BE(16) <= oldMax) problems.push(`block ${i} sequence not above the source maximum`);
  }
  const tailAt = (n + 1) * 4096;
  if (!A.subarray(tailAt).equals(B.subarray(tailAt))) problems.push('bytes after the last block changed');
  return problems;
}

// ---- P5e: grown files (leaf/index splits, root growth) ----
// Leaf lines in key order: follow the leaf chain from the first leaf (level 0, prev 0).
function leafLines(buf) {
  const n = buf.readUInt32BE(4096 + 8);
  let id = 0;
  for (let i = 2; i <= n && !id; i++) if (buf.readUInt16BE(i * 4096 + 12) === 0 && buf.readUInt32BE(i * 4096 + 4) === 0) id = i;
  const out = [];
  const seen = new Set();
  while (id) {
    if (seen.has(id)) { out.push('CYCLE'); break; }
    seen.add(id);
    out.push(...logical(buf, id));
    id = buf.readUInt32BE(id * 4096 + 8);
  }
  return out;
}
// Header and tail rules for a candidate that may have appended blocks: block 0 changes only in its SCN; changed
// blocks get SCNs above the source maximum and free counts that match their streams; link/level/root-count bytes
// may change only when blocks were appended (the tree step checks them); appended blocks follow the old ones;
// the bytes after the last block are unchanged.
function headerScope(A, B, allowLinks) {
  const problems = [];
  const nA = A.readUInt32BE(4096 + 8), nB = B.readUInt32BE(4096 + 8);
  if (nB < nA) problems.push('block count shrank');
  if (B.length - (nB + 1) * 4096 !== A.length - (nA + 1) * 4096 || !A.subarray((nA + 1) * 4096).equals(B.subarray((nB + 1) * 4096))) problems.push('bytes after the last block changed');
  let oldMax = 0;
  for (let i = 1; i <= nA; i++) oldMax = Math.max(oldMax, A.readUInt32BE(i * 4096) * 2 ** 32 + A.readUInt32BE(i * 4096 + 16));
  for (let i = 0; i <= nB; i++) {
    const b = B.subarray(i * 4096, (i + 1) * 4096);
    if (i <= nA && A.subarray(i * 4096, (i + 1) * 4096).equals(b)) continue;
    if (i === 0) { const a = A.subarray(0, 4096); for (let j = 0; j < 4096; j++) if (a[j] !== b[j] && (j < 2050 || j > 2057)) problems.push(`block 0 byte ${j} changed`); continue; }
    if (i <= nA && !allowLinks) { const a = A.subarray(i * 4096, (i + 1) * 4096); for (let j = 4; j < 14; j++) if (a[j] !== b[j]) { problems.push(`block ${i} header byte ${j} changed`); break; } }
    if (b.readUInt16BE(14) !== 4076 - streamEnd(b.subarray(20))) problems.push(`block ${i} free count does not match its stream`);
    if (b.readUInt32BE(0) * 2 ** 32 + b.readUInt32BE(16) <= oldMax) problems.push(`block ${i} sequence not above the source maximum`);
  }
  let newMax = 0;
  for (let i = 1; i <= nB; i++) newMax = Math.max(newMax, B.readUInt32BE(i * 4096) * 2 ** 32 + B.readUInt32BE(i * 4096 + 16));
  if (B.readUInt32BE(2050) * 2 ** 32 + B.readUInt32BE(2054) < newMax) problems.push('block-0 SCN below a block sequence');
  return problems;
}
// Update scope via decoded leaf lines in key order (used for grown files and for multi-field / null / absent /
// repetition updates): headerScope checks headers, SCNs and preserved tail; decoded leaf lines outside the edited
// fields' index subtrees must equal the source's with the exact field changes and one key-252 bump per record.
function streamUpdateScope(allowLinks) {
  const A = readFileSync(source), B = readFileSync(candidate);
  const problems = headerScope(A, B, allowLinks);
  const idxPrefixes = expect.map((e) => `${Buffer.from(PATH_INT(e.tableId)).toString('hex')}.01.${Buffer.from(PATH_INT(e.fieldId)).toString('hex')}`);
  const keep = (l) => !idxPrefixes.some((x) => l.startsWith(x + '.') || l.startsWith(x + '|'));
  const want = leafLines(A).filter(keep);
  const kvKeyOf = (e) => (e.rep ?? 1) > 1 ? String(0x80 + (e.fieldId << 8) + e.rep) : String(e.fieldId);
  const refOfLine = (rec, l) => {
    const [path, type, key] = l.split('|');
    if (path === rec && type === 'kv') {
      const k = Number(key);
      if (k === 252) return { fid: 252, rep: 1 };
      if (k >= 0x80) return { fid: (k - 0x80) >> 8, rep: (k - 0x80) & 0xff };
      return { fid: k, rep: 1 };
    }
    if (path.startsWith(rec + '.')) {
      const seg = path.slice(rec.length + 1).split('.')[0];
      return { fid: parseInt(seg, 16), rep: 1 };
    }
    return null;
  };
  const editedRecs = new Set();
  for (const e of expect) {
    const rec = `${Buffer.from(PATH_INT(e.tableId)).toString('hex')}.05.${Buffer.from(PATH_INT(e.recordId)).toString('hex')}`;
    editedRecs.add(rec);
    const kk = kvKeyOf(e);
    const ti = want.findIndex((l) => l.startsWith(`${rec}|kv|${kk}|`));
    if (e.text === null) {
      if (ti >= 0) want.splice(ti, 1);
      else problems.push(`value ${rec}/${kk} not in source to clear`);
    } else if (ti >= 0) {
      want[ti] = `${rec}|kv|${kk}|${encText(e.text).toString('hex')}`;
    } else {
      // insert in (fid, rep) order inside the record
      const targetRef = { fid: e.fieldId, rep: e.rep ?? 1 };
      let first = -1, pos = -1;
      for (let i = 0; i < want.length; i++) {
        const r = refOfLine(rec, want[i]);
        if (!r) { if (first >= 0) { if (pos < 0) pos = i; break; } continue; }
        if (first < 0) first = i;
        if (pos < 0 && (r.fid > targetRef.fid || (r.fid === targetRef.fid && r.rep > targetRef.rep))) pos = i;
      }
      if (first < 0) problems.push(`record ${rec} not found in source`);
      else want.splice(pos >= 0 ? pos : want.length, 0, `${rec}|kv|${kk}|${encText(e.text).toString('hex')}`);
    }
  }
  for (const rec of editedRecs) {
    const mi = want.findIndex((l) => l.startsWith(`${rec}|kv|252|`));
    if (mi >= 0) {
      const d = Buffer.from(want[mi].split('|')[3], 'hex'); const len = d[0];
      const val = len === 1 ? d[1] : len === 2 ? 0x80 + ((d[1] & 0x3f) << 8) + d[2] : 0x4080 + ((d[1] & 0x1f) << 16) + (d[2] << 8) + d[3];
      const pi = PATH_INT(val + 1); want[mi] = `${rec}|kv|252|${Buffer.from([pi.length, ...pi]).toString('hex')}`;
    } else if (modPolicy === 'insert') { let last = -1; want.forEach((l, k) => { if (l.startsWith(`${rec}|`) || l.startsWith(`${rec}.`)) last = k; }); want.splice(last + 1, 0, `${rec}|kv|252|0101`); }
  }
  const got = leafLines(B).filter(keep);
  if (JSON.stringify(want) !== JSON.stringify(got)) { let k = 0; while (k < want.length && want[k] === got[k]) k++; problems.push(`leaf lines differ from the derived update at ${k}: expected ${want[k]} got ${got[k]}`); }
  return problems;
}

// Tree step (independent of src/native): index pages parsed with FileMaker's FromDiskFmt rules (0x40 pops, 0x80
// skipped, 0x20-family opens a level, a flagged opcode closes its level again when parsing returns to it).
function indexSeps(buf, id) {
  const p = buf.subarray(id * 4096 + 20, (id + 1) * 4096);
  const used = 4076 - buf.readUInt16BE(id * 4096 + 14);
  const ends = []; const { chunks, error } = decodePayload(p.subarray(0, used), ends);
  if (error) throw new Error(`index page ${id} does not decode`);
  const path = []; const pending = []; const out = []; let prev = 0;
  for (let k = 0; k < chunks.length; k++) {
    const c = chunks[k]; let o = prev; prev = ends[k]; while (p[o] === 0x80 || p[o] === 0x88) o++;
    const flagged = (p[o] & 0xc0) === 0xc0;
    const closeTo = () => { while (pending[path.length]) { pending[path.length] = false; path.pop(); } };
    if (c.type === 'push') { if (flagged) { pending[path.length] = true; k++; prev = ends[k]; } path.push(Buffer.from(c.key)); continue; }
    if (c.type === 'pop') { path.pop(); closeTo(); continue; }
    if ((c.type === 'kv' || c.type === 'kvlong') && c.data.length === 4) {
      const node = c.type === 'kv' && (p[o] & 0x3f) === 0x1b;
      const key = path.map((x) => x);
      if (!node) key.push(c.type === 'kvlong' ? Buffer.from(c.key) : Buffer.from(PATH_INT(c.key)));
      out.push({ key, child: Buffer.from(c.data).readUInt32BE(0), node });
      if (flagged) { k++; prev = ends[k]; path.pop(); closeTo(); }
      continue;
    }
    throw new Error(`index page ${id}: unexpected ${c.type}`);
  }
  return out;
}
const segVal = (s) => s.length === 1 ? s[0] : s.length === 2 && (s[0] & 0xc0) === 0x80 ? 0x80 + ((s[0] & 0x3f) << 8) + s[1] : s.length === 3 && (s[0] & 0xe0) === 0xc0 ? 0x4080 + ((s[0] & 0x1f) << 16) + (s[1] << 8) + s[2] : undefined;
const cmpS = (a, b) => { const x = segVal(a), y = segVal(b); if (x !== undefined && y !== undefined) return x - y; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i]; return a.length - b.length; };
const cmpK = (a, b) => { for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = cmpS(a[i], b[i]); if (c) return Math.sign(c); } return Math.sign(a.length - b.length); };
function leafFirstLast(buf, id) {
  const p = buf.subarray(id * 4096 + 20, (id + 1) * 4096); const { chunks } = decodePayload(p.subarray(0, 4076 - buf.readUInt16BE(id * 4096 + 14)));
  const path = []; let first, last;
  for (const c of chunks) {
    if (c.type === 'push') path.push(Buffer.from(c.key)); else if (c.type === 'pop') path.pop();
    else { const k = [...path]; if (c.type === 'kv') k.push(Buffer.from(PATH_INT(c.key))); else if (c.type === 'segment') k.push(Buffer.from(PATH_INT(c.index))); else if (c.type === 'kvlong') k.push(Buffer.from(c.key)); else if (c.type === 'data') k.push(Buffer.from(c.data)); first ??= k; last = k; }
  }
  return { first, last };
}
function treeCheck(buf) {
  const problems = [];
  const n = buf.readUInt32BE(4096 + 8);
  if ((n + 1) * 4096 > buf.length) problems.push('root block count exceeds the file');
  const fl = (id) => buf.readUInt16BE(id * 4096 + 12) === 0 ? leafFirstLast(buf, id) : (() => { const s = indexSeps(buf, id); return { first: fl(s[0].child).first, last: fl(s[s.length - 1].child).last }; })();
  const levels = new Map(); const inorder = [];
  const walk = (id, lvl) => {
    const seps = indexSeps(buf, id);
    seps.forEach((s, i) => {
      const cl = buf.readUInt16BE(s.child * 4096 + 12);
      if (s.child < 2 || s.child > n) { problems.push(`page ${id} points outside the file`); return; }
      if (cl !== lvl - 1) problems.push(`page ${id} child ${s.child} level ${cl} != ${lvl - 1}`);
      const c = fl(s.child);
      if (i > 0 && cmpK(s.key, c.first) > 0) problems.push(`page ${id} separator ${i} above child ${s.child}'s first key`);
      if (i > 0 && !s.node && cmpK(s.key, fl(seps[i - 1].child).last) <= 0) problems.push(`page ${id} separator ${i} not above the previous child's last key`);
      const l = levels.get(lvl - 1) ?? []; l.push(s.child); levels.set(lvl - 1, l);
      if (cl === 0) inorder.push(s.child); else walk(s.child, cl);
    });
  };
  try { walk(1, buf.readUInt16BE(4096 + 12)); } catch (e) { problems.push(`tree walk failed: ${e}`); }
  for (const [lvl, ids] of levels) ids.forEach((id, i) => { const pr = buf.readUInt32BE(id * 4096 + 4), nx = buf.readUInt32BE(id * 4096 + 8); const ep = i ? ids[i - 1] : 0, en = i + 1 < ids.length ? ids[i + 1] : 0; if (pr !== ep || nx !== en) problems.push(`level ${lvl} page ${id} links ${pr}/${nx} expected ${ep}/${en}`); });
  const chain = []; let id = 0; for (let i = 2; i <= n && !id; i++) if (buf.readUInt16BE(i * 4096 + 12) === 0 && buf.readUInt32BE(i * 4096 + 4) === 0) id = i;
  const seen = new Set(); while (id && !seen.has(id)) { seen.add(id); chain.push(id); id = buf.readUInt32BE(id * 4096 + 8); }
  if (JSON.stringify(chain) !== JSON.stringify(inorder)) problems.push('leaf chain differs from the index in-order traversal');
  const reached = new Set([1, ...[...levels.values()].flat()]);
  for (let i = 1; i <= n; i++) if (!reached.has(i)) problems.push(`block ${i} is not reachable from the root`);
  return problems.slice(0, 20);
}

function logical(buf, id) {
  const p = buf.subarray(id * 4096 + 20, (id + 1) * 4096);
  const { chunks, error } = decodePayload(p);
  if (error) return [`DECODE ERROR ${error.message}`];
  const out = []; const path = [];
  for (const c of chunks) {
    if (c.type === 'push') path.push(Buffer.from(c.key).toString('hex'));
    else if (c.type === 'pop') path.pop();
    else out.push(`${path.join('.')}|${c.type}|${c.key ?? c.index ?? (c.key && Buffer.from(c.key).toString('hex')) ?? ''}|${Buffer.from(c.data).toString('hex')}`);
  }
  return out;
}

// Semantic index of every field: "table|field|kind|keyhex" -> sorted rids; "table|field|kvN" -> hex.
function semAll(file) {
  const db = FmpDatabase.open(file);
  const m = new Map();
  const hx = (u) => Buffer.from(u).toString('hex');
  try {
    for (const t of db.schema.tables) for (const { path, chunk } of db.file.chunks(undefined, [t.id, 1])) {
      if (path.length === 3) { m.set(`${t.id}|${hx(path[2])}|${chunk.type}${chunk.key ?? ''}`, hx(chunk.data ?? [])); continue; }
      if (path.length !== 5) { m.set(`${t.id}|${path.map(hx).join('.')}|${chunk.type}|other`, hx(chunk.data ?? [])); continue; }
      const k = `${t.id}|${hx(path[2])}|${hx(path[3])}|${hx(path[4])}`;
      const s = m.get(k) ?? [];
      const d = chunk.data;
      if (chunk.type === 'data') s.push(d.length === 1 ? d[0] : d.length === 2 ? 0x80 + ((d[0] & 0x3f) << 8) + d[1] : 0x4080 + ((d[0] & 0x1f) << 16) + (d[1] << 8) + d[2]);
      else if (chunk.type === 'kv' || chunk.type === 'segment') { const base = chunk.type === 'kv' ? chunk.key : chunk.index; for (let w = 0; w < d.length / 4; w++) { const word = Buffer.from(d).readUInt32BE(w * 4); for (let b = 0; b < 32; b++) if ((word >>> b) & 1) s.push(base + w * 32 + b); } }
      else s.push(`?${chunk.type}`);
      m.set(k, s);
    }
  } finally { db.close(); }
  for (const [k, v] of m) if (Array.isArray(v)) m.set(k, v.sort((a, b) => a - b).join(','));
  return m;
}
const semDiff = (a, b) => { const out = []; for (const k of new Set([...a.keys(), ...b.keys()])) if (a.get(k) !== b.get(k)) out.push(`${k}: ${a.get(k)} != ${b.get(k)}`); return out; };

function indexChunks(path) {
  const db = FmpDatabase.open(path);
  const out = [];
  try {
    for (const t of db.schema.tables) for (const { path: pp, chunk } of db.file.chunks(undefined, [t.id, 1])) out.push(`${t.id}|${pp.map((x) => Buffer.from(x).toString('hex')).join('.')}|${chunk.type}|${chunk.key ?? chunk.index ?? ''}|${Buffer.from(chunk.data ?? []).toString('hex')}`);
  } finally {
    db.close();
  }
  return out;
}

// 0. expectations and independent byte scope
const ep = checkExpectations();
step('expectations', ep.length === 0, { problems: ep });
let bp;
try { bp = insertSpec ? insertScope() : deleteSpec ? deleteScope() : byteScope(); } catch (e) { bp = [`byte-scope derivation failed: ${e}`]; }
step('byte-scope', bp.length === 0, { problems: bp.slice(0, 20) });

// 1. consistency + open of the candidate
const c = consistency(candidate, 'candidate');
step('consistency', c.pass, c);
const o = openNative(candidate, 'candidate');
step('open', o.pass, o);

// 2. recover both (diagnostic), compare decoded record values of FileMaker's rebuilt copies
const rs = recover(source, 'source');
const rc = recover(candidate, 'candidate');
let readbackProblems = [];
try {
  readbackProblems = compare(allRecords(rs.rebuilt), allRecords(rc.rebuilt));
} catch (e) {
  readbackProblems = [`reader on rebuilt copies failed: ${e}`];
}
// Index item-count lines of the edited fields may legitimately change (keys added/removed); all others must match.
const expectedNames = (() => { const db = FmpDatabase.open(source); try { if (deleteSpec || insertSpec) return new Set(db.schema.tables.find((t) => t.id === (deleteSpec ?? insertSpec).tableId)?.fields.map((f) => f.name)); return new Set(expect.map((e) => db.schema.tables.find((t) => t.id === e.tableId)?.fields.find((f) => f.id === e.fieldId)?.name)); } finally { db.close(); } })();
const notExpected = (l) => !expectedNames.has(l.split('|')[1]);
const lenOk = insertSpec?.recordId === 1 ? rc.indexItems.length >= rs.indexItems.length : rs.indexItems.length === rc.indexItems.length;
const itemsEqual = lenOk && JSON.stringify(rs.indexItems.filter(notExpected)) === JSON.stringify(rc.indexItems.filter(notExpected));
step('recover-decoded-record-values', rs.pass && rc.pass && itemsEqual && readbackProblems.length === 0, { note: 'diagnostic: FileMaker parsed and rewrote the records; not an open/edit/save or indexed find', source: { ...rs, rebuilt: undefined, indexItems: rs.indexItems.length }, candidate: { ...rc, rebuilt: undefined, indexItems: rc.indexItems.length }, indexItemLinesEqual: itemsEqual, readbackProblems: readbackProblems.slice(0, 20), readbackProblemCount: readbackProblems.length });

// 2b. original-vs-candidate index content: unchanged except the expected fields' own index subtrees
let ip = [];
try {
  const exp = new Set(expect.map((e) => `${e.tableId}|${Buffer.from(PATH_INT(e.fieldId)).toString('hex')}`));
  if (deleteSpec) {
    // derived: the rid leaves every value- and word-index key of its table; emptied keys vanish; kv16/kv17 counters follow
    const a = semAll(source), b = semAll(candidate), r = deleteSpec.recordId, T = `${deleteSpec.tableId}|`;
    const emptied = new Map();
    for (const [k, v] of [...a]) {
      if (!k.startsWith(T) || k.split('|').length !== 4) continue;
      const ids = v.split(',').filter((x) => x !== '' && Number(x) !== r);
      if (ids.length !== v.split(',').filter((x) => x !== '').length) {
        const [, f, kindHex] = k.split('|');
        const ck = `${f}|${kindHex === '01' ? 'kv17' : 'kv16'}`;
        const e = emptied.get(ck) ?? { entries: 0, keys: 0 }; e.entries++;
        if (!ids.length) { a.delete(k); e.keys++; } else a.set(k, ids.join(','));
        emptied.set(ck, e);
      }
    }
    for (const [ck, e] of emptied) {
      const k = `${deleteSpec.tableId}|${ck}`; const d = Buffer.from(a.get(k) ?? '', 'hex');
      if (d.length === 16) { d.writeBigUInt64BE(d.readBigUInt64BE(0) - BigInt(e.entries), 0); d.writeBigUInt64BE(d.readBigUInt64BE(8) - BigInt(e.keys), 8); a.set(k, d.toString('hex')); }
    }
    ip = semDiff(a, b);
  } else if (insertSpec) {
    // On insert, omitted indexed fields of insertSpec.tableId also receive EMPTY_KEY; check all other tables here
    // and rely on index-referee for exact verification of every field of insertSpec.tableId against FileMaker's rebuild.
    ip = semDiff(semAll(source), semAll(candidate)).filter((d) => !d.startsWith(`${insertSpec.tableId}|`));
  } else
  ip = semDiff(semAll(source), semAll(candidate)).filter((d) => !exp.has(d.split('|').slice(0, 2).join('|')));
  if (ip.length) ip = [`index content changed outside the expected fields (${ip.length})`, ...ip.slice(0, 10)];
} catch (e) {
  ip = [`index comparison failed: ${e}`];
}
step('index-content', ip.length === 0, { problems: ip, scope: 'every index except the expected fields must equal the source semantically' });

// 2c. index referee: FileMaker's own rebuild of the candidate's records must produce exactly the candidate's index
let rp = [];
let calib = [];
try {
  calib = semDiff(semAll(source), semAll(rs.rebuilt));
  rp = semDiff(semAll(candidate), semAll(rc.rebuilt));
} catch (e) {
  rp = [`referee failed: ${e}`];
}
step('index-referee', rp.length === 0 && calib.length === 0, { note: 'semantic per-field comparison (keys, rid sets incl. bitmaps, kv16/kv17 counters) against FileMaker --recover rebuild; calibration: source vs its rebuild', calibrationProblems: calib.slice(0, 10), problems: rp.slice(0, 20), problemCount: rp.length });

// 2d. record bookkeeping referee: per table, record-id serial ([table] key 0) and master record list ([table].13,
// as an id set) must equal what FileMaker's rebuild holds; calibrated on the source.
function bookkeeping(file) {
  const db = FmpDatabase.open(file);
  const m = new Map();
  try {
    for (const t of db.schema.tables) {
      const ids = [];
      let serial = null;
      for (const { path, chunk } of db.file.chunks(undefined, [t.id])) {
        if (path.length === 1 && chunk.type === 'kv' && chunk.key === 0) serial = Buffer.from(chunk.data).toString('hex');
        if (path.length === 2 && path[1].length === 1 && path[1][0] === 13) {
          const d = chunk.data;
          if (chunk.type === 'data') ids.push(d.length === 1 ? d[0] : d.length === 2 ? 0x80 + ((d[0] & 0x3f) << 8) + d[1] : 0x4080 + ((d[0] & 0x1f) << 16) + (d[1] << 8) + d[2]);
          else { const base = chunk.type === 'kv' ? chunk.key : chunk.index; for (let w = 0; w < d.length / 4; w++) { const word = Buffer.from(d).readUInt32BE(w * 4); for (let b = 0; b < 32; b++) if ((word >>> b) & 1) ids.push(base + w * 32 + b); } }
        }
      }
      const recs = [...db.rawRecords(t.id)].map((r) => r.id);
      m.set(t.id, { serial, masterList: ids.sort((a, b) => a - b).join(','), records: recs.sort((a, b) => a - b).join(',') });
    }
  } finally { db.close(); }
  return m;
}
let bk = [];
try {
  const sb = bookkeeping(source), cb = bookkeeping(candidate), rsb = bookkeeping(rs.rebuilt), rcb = bookkeeping(rc.rebuilt);
  for (const [t, v] of cb) {
    if (v.masterList !== v.records) bk.push(`table ${t}: master list != record ids in candidate`);
    if (JSON.stringify(v) !== JSON.stringify(rcb.get(t))) bk.push(`table ${t}: candidate ${JSON.stringify(v).slice(0, 120)} != rebuilt ${JSON.stringify(rcb.get(t)).slice(0, 120)}`);
    if (JSON.stringify(sb.get(t)) !== JSON.stringify(rsb.get(t))) bk.push(`table ${t}: calibration (source vs its rebuild) differs`);
    if (!insertSpec && !deleteSpec && JSON.stringify(v) !== JSON.stringify(sb.get(t))) bk.push(`table ${t}: bookkeeping changed by an update`);
    if ((insertSpec || deleteSpec) && t !== (insertSpec ?? deleteSpec).tableId && JSON.stringify(v) !== JSON.stringify(sb.get(t))) bk.push(`table ${t}: bookkeeping of another table changed`);
    if (deleteSpec && t === deleteSpec.tableId && v.serial !== sb.get(t).serial) bk.push(`table ${t}: serial changed by a delete`);
  }
} catch (e) {
  bk = [`bookkeeping check failed: ${e}`];
}
step('record-bookkeeping', bk.length === 0, { problems: bk.slice(0, 12), note: 'serial and master record list vs candidate records and vs FileMaker rebuild' });

// 2e. tree structure (independent parse with FileMaker's FromDiskFmt rules), calibrated on the source
let tp;
try { tp = [...treeCheck(readFileSync(source)).map((x) => `source: ${x}`), ...treeCheck(readFileSync(candidate))]; } catch (e) { tp = [`tree check failed: ${e}`]; }
step('tree', tp.length === 0, { problems: tp });

// 2f. FileMaker traversal: --sortBySize walks every table through the index tree; the candidate's table sizes must
// equal those of FileMaker's own rebuild of the candidate (calibration: source vs its rebuild)
function sizes(file, tag) {
  const copy = privateCopy(file, `${tag}.sizes.fmp12`);
  const r = run(FMDT21, ['--sortBySize', basename(copy), account, secretValue, '-cf'], oracle);
  writeFileSync(join(oracle, `${tag}.sizes.csv`), r.text);
  return { exit: r.status, csv: r.text.split('\n').filter((l) => l.startsWith('"')).sort().join('\n') };
}
let tv = [];
try {
  const a = sizes(source, 'source'), ar = sizes(rs.rebuilt, 'source-rebuilt'), b = sizes(candidate, 'candidate'), br = sizes(rc.rebuilt, 'candidate-rebuilt');
  if (a.exit || ar.exit || b.exit || br.exit) tv.push(`sortBySize exit ${a.exit}/${ar.exit}/${b.exit}/${br.exit}`);
  if (a.csv !== ar.csv) tv.push('calibration: source sizes differ from its rebuild');
  if (b.csv !== br.csv) tv.push(`candidate table sizes differ from FileMaker's rebuild of the candidate`);
  if (!b.csv) tv.push('no table sizes reported');
} catch (e) { tv = [`traversal check failed: ${e}`]; }
step('fm-traversal', tv.length === 0, { problems: tv });

// 3. reader on the candidate itself
let readerProblems;
try {
  readerProblems = compare(allRecords(source), allRecords(candidate));
} catch (e) {
  readerProblems = [`reader failed: ${e}`];
}
step('reader', readerProblems.length === 0, { problems: readerProblems.slice(0, 20) });

// 4. optional negative control: the same oracle must fail a copy with one wrong free count
if (args.includes('--control-corrupt')) {
  const bad = Buffer.from(readFileSync(candidate));
  const blk = 2;
  bad.writeUInt16BE(bad.readUInt16BE(blk * 4096 + 14) + 1, blk * 4096 + 14);
  const badPath = join(oracle, 'control-corrupt.fmp12');
  writeFileSync(badPath, bad, { mode: 0o600 });
  const cc = consistency(badPath, 'control');
  step('control-corrupt-detected', !cc.pass, cc);
}

// 4b. optional negative control: byte-scope must reject an unauthorized change after the last block
if (args.includes('--control-tail')) {
  const A0 = readFileSync(source), B0 = readFileSync(candidate);
  const tail = Buffer.from('fmr-P5c tail control\n');
  const srcT = join(oracle, 'control-tail.source.fmp12'), candT = join(oracle, 'control-tail.candidate.fmp12');
  const badTail = Buffer.from(tail); badTail[0] ^= 0x01;
  writeFileSync(srcT, Buffer.concat([A0, tail]), { mode: 0o600 });
  writeFileSync(candT, Buffer.concat([B0, badTail]), { mode: 0o600 });
  const saved = [source, candidate];
  [source, candidate] = [srcT, candT];
  let tp;
  try { tp = byteScope(); } catch (e) { tp = [`byte-scope failed: ${e}`]; }
  // same tail on both sides must still pass
  writeFileSync(candT, Buffer.concat([B0, tail]), { mode: 0o600 });
  let ok;
  try { ok = byteScope(); } catch (e) { ok = [`byte-scope failed: ${e}`]; }
  [source, candidate] = saved;
  step('control-tail-detected', tp.some((x) => /after the last block/.test(x)) && ok.length === 0, { changedTail: tp, preservedTail: ok });
}

step('digest', sha(source) === digests.source && sha(candidate) === digests.candidate, { before: digests, after: { source: sha(source), candidate: sha(candidate) } });

const report = {
  eval: 'native-reopen',
  tool: { FMDeveloperTool: '21.1.1.40', sha256: sha(FMDT21) },
  source: { path: source, sha256: digests.source },
  candidate: { path: candidate, sha256: digests.candidate },
  expect,
  modPolicy,
  steps,
  result: steps.every((s) => s.result === 'PASS') ? 'PASS' : 'FAIL',
};
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 1));
console.log(JSON.stringify({ result: report.result, steps: steps.map((s) => `${s.name}:${s.result}`) }));
process.exitCode = report.result === 'PASS' ? 0 : 1;
