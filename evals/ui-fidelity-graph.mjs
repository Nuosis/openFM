#!/usr/bin/env node
// Stream F3 offline eval: FileMaker 3-state table occurrence box mode and relationship cardinality
// (src/read/graph-layout.ts).
//
// Scenarios:
//   DECODE-SYNTH    decodeOccurrenceBox on synthetic 35-byte k2 definitions with state 0 / 1 / 2 / 7 returns the exact
//                   x/y/width/height/colour and displayState expanded / keys / collapsed / keys (unknown value); a
//                   23-byte definition (no colour, no state) reads 'keys'; a non-form definition reads null
//   DECODE-CAPPS    the two k2 byte strings recorded from live Capps Dev (state 1, SOI_Orders state 2) decode to
//                   keys #787878 and collapsed #558e28 with their native boxes
//   GRAPH-STATE     per fixture (Flicks, Charts, PortalSec-schema): every occurrence has displayState in
//                   expanded / keys / collapsed; an occurrence with a 35-byte k2 carries the state read independently
//                   from bytes len-8..len-4 (when 0..2); fallback-placed occurrences read expanded up to 12 fields, else keys
//   GRAPH-CARD      every relationship has cardinalityLeft / cardinalityRight in one / many / unknown; a side is 'one'
//                   only when all predicates are '=' and one of its match fields is unique, serial, UUID-typed or
//                   auto-enters Get(UUID); a '×' relationship is many on both sides; an external side is unknown
//   SCOPE           an occurrence scope keeps only in-scope occurrences and relationships with both ends in scope, and
//                   their displayState / cardinality equal the unscoped build's
//   READ-ONLY       fixture bytes are unchanged; no output key carries security or formula data
//
// Usage: node --no-warnings evals/ui-fidelity-graph.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, metadataTree } from '../vendor/fmp12-reader/src/index.ts';
import { Snapshot } from '../src/native/snapshot.ts';
import { buildRelationshipGraphData, decodeOccurrenceBox } from '../src/read/graph-layout.ts';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/ui-fidelity-graph-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const STATES = new Set(['expanded', 'keys', 'collapsed']);
const CARDS = new Set(['one', 'many', 'unknown']);
const STATE_OF = ['expanded', 'keys', 'collapsed'];

// ---- DECODE-SYNTH ----------------------------------------------------------------------------------------------

/** A 35-byte form-2 k2: 7 header bytes, float32 BE x/y/w/h, 4 unknown bytes, u32 BE state, RGBA colour. */
function synthK2({ x, y, width, height, state, rgb }) {
  const b = Buffer.alloc(35);
  b.set([0x02, 0x01, 0x00, 0x03, 0x02, 0x80, 0x08], 0);
  b.writeFloatBE(x, 7);
  b.writeFloatBE(y, 11);
  b.writeFloatBE(width, 15);
  b.writeFloatBE(height, 19);
  b.writeUInt32BE(0xfffffff4, 23);
  b.writeUInt32BE(state, 27);
  b.set([...rgb, 0xff], 31);
  return new Uint8Array(b);
}

const synth = [
  { x: 288, y: 347, width: 131, height: 118, state: 0, rgb: [0x12, 0x34, 0x56], want: 'expanded', color: '#123456' },
  { x: -40.5, y: 12.25, width: 200, height: 90, state: 1, rgb: [0x78, 0x78, 0x78], want: 'keys', color: '#787878' },
  { x: 712, y: 1024, width: 150, height: 300, state: 2, rgb: [0x55, 0x8e, 0x28], want: 'collapsed', color: '#558e28' },
  { x: 1, y: 2, width: 3, height: 4, state: 7, rgb: [0xff, 0x00, 0xaa], want: 'keys', color: '#ff00aa' },
];
for (const c of synth) {
  const got = decodeOccurrenceBox(synthK2(c));
  const ok = !!got && got.x === c.x && got.y === c.y && got.width === c.width && got.height === c.height && got.color === c.color && got.displayState === c.want;
  report.check('DECODE-SYNTH', `state ${c.state} reads ${c.want}`, ok, { got });
}
{
  const short = synthK2(synth[0]).subarray(0, 23);
  const got = decodeOccurrenceBox(short);
  report.check('DECODE-SYNTH', '23-byte definition: box, no colour, keys', !!got && got.x === 288 && got.height === 118 && got.color === null && got.displayState === 'keys', { got });
  const bad = synthK2(synth[0]);
  bad[4] = 1;
  report.check('DECODE-SYNTH', 'non-form definition reads null', decodeOccurrenceBox(bad) === null && decodeOccurrenceBox(undefined) === null);
}

// ---- DECODE-CAPPS ----------------------------------------------------------------------------------------------

const capps = [
  { label: 'Capps k2 (state 1)', hex: '020100030280084390000043ad80004303000042ec0000fffffff400000001787878ff', want: 'keys', color: '#787878' },
  { label: 'Capps SOI_Orders k2 (state 2)', hex: '0201000302802b4432800043b3000042d2000042ec00000000004a00000002558e28ff', want: 'collapsed', color: '#558e28' },
];
for (const c of capps) {
  const buf = Buffer.from(c.hex, 'hex');
  const got = decodeOccurrenceBox(new Uint8Array(buf));
  const box = { x: buf.readFloatBE(7), y: buf.readFloatBE(11), width: buf.readFloatBE(15), height: buf.readFloatBE(19) };
  const ok = buf.length === 35 && !!got && got.displayState === c.want && got.color === c.color
    && got.x === box.x && got.y === box.y && got.width === box.width && got.height === box.height;
  report.check('DECODE-CAPPS', `${c.label}: ${c.want} ${c.color}`, ok, { got, box });
}

// ---- Fixtures --------------------------------------------------------------------------------------------------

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

/** The eval's own reading of the stored state: u32 BE at len-8 of a 35+ byte form-2 k2, when 0..2. */
function rawState(k2) {
  if (!k2 || k2.length < 35 || k2[4] !== 2) return null;
  return STATE_OF[Buffer.from(k2).readUInt32BE(k2.length - 8)] ?? null;
}

const UUID_CALC = /\bGet\s*\(\s*UUID(Number)?\s*\)/i;
/** Independent cardinality expectation for one side of a schema relationship. */
function expectSide(schema, r, side) {
  if (!r.predicates.length) return 'unknown';
  if (r.predicates.some((p) => p.operator === '×')) return 'many';
  const occId = side === 'left' ? r.leftTableOccurrenceId : r.rightTableOccurrenceId;
  const occ = schema.tableOccurrences.find((o) => o.id === occId);
  const table = occ && !occ.dataSourceId && occ.baseTableId !== undefined ? schema.tables.find((t) => t.id === occ.baseTableId) : undefined;
  const fields = r.predicates.map((p) => table?.fields.find((f) => f.id === (side === 'left' ? p.leftFieldId : p.rightFieldId)));
  if (fields.some((f) => !f)) return 'unknown';
  const ident = (f) => {
    const o = f.options;
    if (o?.global || o?.unstored) return false;
    return !!(o?.validation?.unique || o?.autoEnter?.serial || f.type === 'uuid' || (o?.autoEnter?.calculation && UUID_CALC.test(f.calculation ?? '')));
  };
  return r.predicates.every((p) => p.operator === '=') && fields.some(ident) ? 'one' : 'many';
}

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

const fixtures = [
  ['Flicks', 'fixtures/inputs/Flicks.fmp12'],
  ['Charts', 'fixtures/inputs/Charts.fmp12'],
  ['PortalSec', 'fixtures/originals/PortalSec-schema.fmp12'],
];
for (const [label, rel] of fixtures) {
  let fx;
  try {
    fx = openLocal(rel, label);
  } catch (e) {
    report.check(label, 'fixture opens', false, { error: String(e?.message ?? e) });
    continue;
  }
  const before = sha(fx.buf);
  const g = buildRelationshipGraphData(fx.snap);

  // GRAPH-STATE
  report.check(`${label}:GRAPH-STATE`, 'every occurrence has a valid displayState', g.occurrences.length > 0 && g.occurrences.every((o) => STATES.has(o.displayState)), {
    occurrences: g.occurrences.length,
    states: Object.fromEntries([...STATES].map((s) => [s, g.occurrences.filter((o) => o.displayState === s).length])),
  });
  const stateBad = [];
  let stored = 0;
  for (const o of g.occurrences) {
    const want = rawState(fx.tree.child(3, 17, 5, o.id)?.kv.get(2));
    if (want) {
      stored++;
      if (o.displayState !== want) stateBad.push({ id: o.id, got: o.displayState, want });
    } else if (o.coordSource === 'fallback') {
      const fb = o.fields.length <= 12 ? 'expanded' : 'keys';
      if (o.displayState !== fb) stateBad.push({ id: o.id, got: o.displayState, want: fb, fallback: true });
    }
  }
  report.check(`${label}:GRAPH-STATE`, 'displayState equals the raw k2 state (fallback rule otherwise)', stateBad.length === 0, { stored, bad: stateBad.slice(0, 10) });

  // Fallback build (no raw tree, no graph boxes).
  const bare = { ...fx.schema, tableOccurrences: fx.schema.tableOccurrences.map(({ graph, color, ...rest }) => rest) };
  const fb = buildRelationshipGraphData({ designSchema: () => bare, catalog: () => fx.snap.catalog(), rootNode: undefined });
  const fbBad = fb.occurrences.filter((o) => o.coordSource !== 'fallback' || o.displayState !== (o.fields.length <= 12 ? 'expanded' : 'keys'));
  report.check(`${label}:GRAPH-STATE`, 'fallback-placed: expanded up to 12 fields, else keys', fbBad.length === 0, { bad: fbBad.slice(0, 5).map((o) => ({ id: o.id, fields: o.fields.length, state: o.displayState })) });

  // GRAPH-CARD
  const cardShape = g.relationships.every((r) => CARDS.has(r.cardinalityLeft) && CARDS.has(r.cardinalityRight));
  report.check(`${label}:GRAPH-CARD`, 'every relationship has valid cardinality fields', cardShape, { relationships: g.relationships.length });
  const cardBad = [];
  for (const r of fx.schema.relationships) {
    const o = g.relationships.find((x) => x.id === r.id);
    const wl = expectSide(fx.schema, r, 'left'), wr = expectSide(fx.schema, r, 'right');
    if (!o || o.cardinalityLeft !== wl || o.cardinalityRight !== wr) cardBad.push({ id: r.id, got: o && [o.cardinalityLeft, o.cardinalityRight], want: [wl, wr] });
  }
  report.check(`${label}:GRAPH-CARD`, 'cardinality equals the independent field-option rule', cardBad.length === 0, {
    bad: cardBad.slice(0, 10),
    tally: Object.fromEntries(['one', 'many', 'unknown'].map((k) => [k, g.relationships.reduce((n, r) => n + (r.cardinalityLeft === k) + (r.cardinalityRight === k), 0)])),
  });
  const cross = g.relationships.filter((r) => r.predicates.some((p) => p.operator === '×'));
  if (cross.length) report.check(`${label}:GRAPH-CARD`, '× relationships are many on both sides', cross.every((r) => r.cardinalityLeft === 'many' && r.cardinalityRight === 'many'), { cross: cross.length });
  else report.notAssessed(`${label}:GRAPH-CARD`, '× relationships are many on both sides', 'fixture has no × relationship');

  // SCOPE
  const first = g.relationships[0];
  if (first) {
    const keep = new Set([first.leftOccurrenceId, first.rightOccurrenceId]);
    const sg = buildRelationshipGraphData(fx.snap, { occurrenceIds: keep });
    const occOk = sg.occurrences.length === keep.size && sg.occurrences.every((o) => keep.has(o.id) && o.displayState === g.occurrences.find((x) => x.id === o.id)?.displayState);
    const relOk = sg.relationships.length > 0 && sg.relationships.every((r) => {
      const full = g.relationships.find((x) => x.id === r.id);
      return keep.has(r.leftOccurrenceId) && keep.has(r.rightOccurrenceId) && full && r.cardinalityLeft === full.cardinalityLeft && r.cardinalityRight === full.cardinalityRight;
    });
    report.check(`${label}:SCOPE`, 'scoped build keeps only in-scope occurrences with the same displayState', occOk, { kept: sg.occurrences.map((o) => o.id) });
    report.check(`${label}:SCOPE`, 'scoped relationships have both ends in scope and the same cardinality', relOk, { kept: sg.relationships.map((r) => r.id) });
    const outside = g.occurrences.find((o) => !keep.has(o.id));
    if (outside) {
      const one = buildRelationshipGraphData(fx.snap, { occurrenceIds: new Set([outside.id]) });
      report.check(`${label}:SCOPE`, 'single-occurrence scope lists no relationship to hidden occurrences', one.occurrences.length === 1 && one.relationships.every((r) => r.leftOccurrenceId === outside.id && r.rightOccurrenceId === outside.id));
    }
  } else report.notAssessed(`${label}:SCOPE`, 'occurrence scope', 'fixture has no relationships');

  // READ-ONLY
  report.check(`${label}:READ-ONLY`, 'no security or formula data in outputs', leaks(g).length === 0, { found: leaks(g) });
  report.check(`${label}:READ-ONLY`, 'fixture bytes unchanged', sha(readFileSync(fx.path)) === before);
  closeSync(fx.fd);
}

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const c of summary.checks) console.log(`${c.result} [${c.scenario}] ${c.check}${c.result === 'FAIL' ? ` ${JSON.stringify({ ...c, scenario: undefined, check: undefined, result: undefined, exchanges: undefined }).slice(0, 600)}` : ''}`);
console.log(JSON.stringify(summary.scenarios, null, 1));
process.exit(report.failed ? 1 : 0);
