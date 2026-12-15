#!/usr/bin/env node
// Wave 1A offline eval: full FileMaker calculation compiler (src/native/design-calc.ts).
//
// Scenarios:
//   K6-ORACLE   formulas whose k6 FileMaker itself wrote (Flicks.fmp12 / Charts.fmp12 / a FileMaker 26 file):
//               our k6 must equal FileMaker's bytes exactly, and our k5 must decode through decodeCalc()
//   CORPUS      every field calculation in fixtures/inputs/{Flicks,Charts}.fmp12: decoded text recompiled in
//               the field's own context must give FileMaker's stored k6 byte for byte (refusals are listed)
//   COMPILE     numbers, operators, Get, $/$$ vars with repetitions, Let, If, Case, Choose, While, variadic calls,
//               cross-table TO::Field[rep], custom function call, round trip through decodeCalc()
//   STORAGE     buildCalcNodeEdits(): kv <= 228 bytes, one segment <= 999, child node of 1000-byte parts beyond,
//               and removal of the storage form being replaced
//   WRITE       set_field_calculation through planDesignTransaction on fixtures/originals/NativeCore-schema.fmp12:
//               create for all six result types, stored and unstored, cross-table refs, long formula (> 228 and
//               > 1000 bytes) read back through calcTokens(), in-place update (formula, result type, storage,
//               long -> short), existing FileMaker calc field update
//   REFUSE      unknown function / field / occurrence / Get parameter, self reference, bad arity, stored calc on a
//               populated table (PortalSec-fms-populated) -> clean refusals with the expected code and category
//
// Usage: node --no-warnings evals/design-calc-full.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json when --out is given.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree, calcTokens, decodeCalc } from '../vendor/fmp12-reader/src/index.ts';
import { metadataTree, readSchema } from '../vendor/fmp12-reader/src/schema.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { planDesignTransaction } from '../src/native/design-write.ts';
import { mutateCatalog } from '../src/native/catalog-chunks.ts';
import {
  CALC_LONG_PART_SIZE,
  CalcCompileError,
  buildCalcNodeEdits,
  compileCalcFormula,
} from '../src/native/design-calc.ts';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : undefined;
if (outDir) mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir ?? join(REPO, 'fixtures/runs/design-calc-full-scratch'));

const hex = (b) => (b ? Buffer.from(b).toString('hex') : undefined);
const fixture = (rel) => readFileSync(join(REPO, rel));
const NUM1_K6 = '100200010010000000010000000000000000';
const numK6 = (n) => `10020001001${n.toString(16).padStart(9, '0')}0000000000000000`;

function tryCompile(formula, ctx) {
  try {
    return { ok: true, c: compileCalcFormula(formula, ctx) };
  } catch (err) {
    return { ok: false, err, code: err instanceof CalcCompileError ? err.code : `THROW:${err?.message}` };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Independent k6 structural walker (grammar read off FileMaker-written formulas; see design-calc.ts header)
// ---------------------------------------------------------------------------------------------------------------
const FIXED = {
  0x1e: 1, 0x1f: 2, 0x20: 2, 0x21: 2, 0x22: 0, 0x23: 0, 0x24: 0, 0x25: 2, 0x26: 2, 0x27: 2, 0x28: 2, 0x29: 2, 0x2a: 2, 0x2b: 2, 0x2c: 1,
  0x2d: 1, 0x2f: 1, 0x30: 1, 0x31: 0, 0x32: 2, 0x33: 1, 0x36: 1, 0x37: 1, 0x3a: 1, 0x3e: 1, 0x3f: 2, 0x41: 2, 0x42: 2, 0x43: 2, 0x44: 2,
  0x45: 2, 0x46: 2, 0x47: 2, 0x48: 2, 0x49: 2, 0x4a: 1, 0x4b: 3, 0x4e: 1, 0x4f: 1, 0x50: 2, 0x51: 2, 0x52: 1, 0x53: 1, 0x54: 1, 0x55: 1,
  0x56: 1, 0x57: 2, 0x58: 3, 0x59: 2, 0x5a: 2, 0x5b: 3, 0x5c: 2, 0x5d: 2, 0x5e: 3, 0x5f: 2, 0x60: 2, 0x61: 4, 0x62: 4, 0x64: 1, 0x65: 2,
  0x66: 2, 0x68: 1, 0x69: 1, 0x6a: 1, 0x6b: 1, 0x6d: 1, 0x6e: 1, 0x6f: 2, 0x70: 3, 0x71: 1, 0x72: 1, 0x73: 1, 0x74: 1, 0x75: 1, 0x76: 1,
  0x77: 1, 0x78: 2, 0x79: 1, 0x7a: 1, 0x7b: 1, 0x7c: 1, 0x7d: 3, 0x7e: 2, 0x86: 2, 0x88: 1, 0x8b: 2, 0xa3: 2, 0xa4: 2, 0xa5: 2, 0xa6: 2,
  0xa7: 3, 0xbb: 1, 0xde: 1, 0xe2: 1, 0xec: 3, 0xf3: 3,
  0xf910: 1, 0xfb00: 1, 0xfb01: 1, 0xfb02: 1, 0xfb03: 1, 0xfb07: 1, 0xfb09: 1, 0xfc00: 2, 0xfc01: 2, 0xfc02: 2, 0xfc03: 2, 0xfc04: 2,
  0xfc05: 2, 0xfc06: 2, 0xfc07: 2, 0xfc0c: 2, 0xfc0d: 2, 0xfc0e: 2, 0xfc10: 2, 0xfd00: 3, 0xfd02: 3, 0xfd04: 3,
};
for (let c = 0xaa; c <= 0xb9; c++) FIXED[c] = 0;
for (let c = 0xfa00; c <= 0xfa0a; c++) FIXED[c] = 0;
const VARIADIC = new Set([0x4d, 0x63, 0x80, 0x81, 0x82, 0x83, 0x85, 0x87, 0xf901, 0xf902, 0xf903, 0xf905, 0xf906, 0xf907, 0xf908, 0xfc12]);

function walkK6(buf) {
  const b = Buffer.from(buf);
  let i = 0;
  const u16 = () => { const v = b.readUInt16BE(i); i += 2; return v; };
  const need = (n) => { if (i + n > b.length) throw new Error(`truncated at ${i}`); };
  const expr = () => {
    need(1);
    const c = b[i];
    if (c === 0x13) { i++; let n = b[i++]; if (n & 0x80) n = ((n & 0x7f) << 8) | b[i++]; i += n; if (b[i++] !== 0) throw new Error('string terminator'); return; }
    if (c === 0x10) { const limbs = b.readUInt16BE(i + 2); i += 6 + (limbs + 2) * 4; return; }
    if (c === 0x16 || c === 0x17) { i += 2; while (b[i] === 2 || b[i] === 3 || b[i] === 4) i += 1 + b[i]; i += 2; return; }
    if (c === 0x1a) { i += 2 + b[i + 1]; return; }
    if (c === 0x18) { i += 3; return; }
    if (c === 0x00) { i++; return; }
    if (c === 0x9b) { i += 2; return; }
    if (c === 0x1d) { i++; const n = u16(); i += 7; for (let k = 0; k < n; k++) expr(); return; }
    if (c === 0x1c) { i++; const n = u16(); if (b[i] !== 0x14) throw new Error('custom function token'); i += 2 + b[i + 1]; for (let k = 0; k < n; k++) expr(); return; }
    if (c === 0x19) { i++; const n = u16(); for (let k = 0; k < n; k++) expr(); return; }
    if (c === 0x89 || c === 0xe4) { i++; expr(); expr(); return; }
    if (c === 0x4c) { i++; const n = u16(); for (let k = 0; k < 2 * n; k++) expr(); return; }
    if (c === 0x4d) { i++; const n = u16(); for (let k = 0; k <= n; k++) expr(); return; }
    if (c === 0xdf) { i++; const n = u16(); for (let k = 0; k < n; k++) bind(); expr(); return; }
    if (c === 0xdc) { i++; const n = u16(); i += 2; for (let k = 0; k < n; k++) expr(); return; }
    if (c === 0xdd) { i += 3; expr(); return; }
    let id = c;
    if (c >= 0xf8 && c <= 0xfd) { id = (c << 8) | b[i + 1]; i += 2; } else i++;
    if (id === 0xf800) { const n = u16(); for (let k = 0; k < n; k++) bind(); expr(); const m = u16(); for (let k = 0; k < m; k++) bind(); expr(); return; }
    if (VARIADIC.has(id)) { const n = u16(); for (let k = 0; k < n; k++) expr(); return; }
    const n = FIXED[id];
    if (n === undefined) throw new Error(`unknown k6 token ${id.toString(16)} at ${i}`);
    for (let k = 0; k < n; k++) expr();
  };
  const bind = () => { if (b[i] === 0xe3) { i++; expr(); expr(); expr(); } else expr(); };
  expr();
  if (i !== b.length) throw new Error(`trailing bytes at ${i}/${b.length}`);
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Context helpers
// ---------------------------------------------------------------------------------------------------------------
function fieldMap(t) {
  return new Map(t.fields.map((f) => [f.name.toLowerCase(), { id: f.id, name: f.name, kind: f.kind, type: f.type }]));
}

/** CalcCompileContext from a readSchema() result, the way buildCalcContextFromPlanning builds it from planning state. */
function schemaContext(schema, contextToId, targetFieldId, customFunctions) {
  const tables = new Map(schema.tables.map((t) => [t.id, t]));
  const occurrences = new Map();
  for (const o of schema.tableOccurrences) {
    const t = tables.get(o.baseTableId);
    if (!t || o.dataSourceId) continue;
    occurrences.set(o.name.toLowerCase(), { id: o.id, name: o.name, fields: fieldMap(t) });
  }
  const cfs =
    customFunctions ??
    new Map((schema.customFunctions ?? []).map((c) => [c.name.toLowerCase(), { id: c.id, name: c.name, parameterCount: c.parameters.length }]));
  const to = schema.tableOccurrences.find((o) => o.id === contextToId);
  const t = to ? tables.get(to.baseTableId) : undefined;
  return {
    ...(to && t ? { contextOccurrenceId: to.id, contextOccurrenceName: to.name, localFields: fieldMap(t) } : {}),
    ...(targetFieldId !== undefined ? { targetFieldId } : {}),
    occurrences,
    customFunctions: cfs,
  };
}

function decodeWith(schema, k5, cfNames = new Map()) {
  const tos = new Map(schema.tableOccurrences.map((o) => [o.id, o]));
  const tables = new Map(schema.tables.map((t) => [t.id, t]));
  return decodeCalc(
    k5,
    (toId, fieldId, qualified) => {
      const to = tos.get(toId);
      const f = tables.get(to?.baseTableId)?.fields.find((x) => x.id === fieldId);
      return qualified ? `${to?.name}::${f?.name}` : f?.name ?? '?';
    },
    (id) => cfNames.get(id) ?? `⟨cf:${id}⟩`,
  );
}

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

function plan(label, buf, ops) {
  const p = planDesignTransaction(buf, snapshotOf(buf, label), ops, 'Admin');
  if (!p.ok) return { p };
  if (outDir) writeFileSync(join(outDir, `${label}.fmp12`), p.candidate, { mode: 0o600 });
  const db = new FmpDatabase(bufferSource(p.candidate));
  return { p, buf: p.candidate, schema: readSchema(db.file), tree: metadataTree(db.file) };
}

const calcNode = (tree, tableId, fieldId) => tree?.child(tableId, 3, 5, fieldId, 5);
const k6Of = (n) => n && (n.kv.get(6) ?? n.segments.get(6) ?? n.child(6)?.longBytes());
const fieldOf = (schema, tableId, name) => schema?.tables.find((t) => t.id === tableId)?.fields.find((f) => f.name === name);

// ---------------------------------------------------------------------------------------------------------------
// K6-ORACLE: FileMaker-written k6 bytes (formulas without field references compile in an empty context)
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'K6-ORACLE';
  const cases = [
    ['Get ( ScriptParameter )', '9b3e'],
    ['$_i > $_n', '491a037e05331a037e0534'],
    ['not $_pEnd or $_pEnd ≤ $_pStart', '201e1a067e052a1f343e431a067e052a1f343e1a087e052a092e3b282e'],
    ['"byIndex." & $_index', '501308382313343e3f2274001a077e0533343e3f22'],
    ['-10000', '2c100200010010000027100000000000000000'],
    ['2000.5', '100200010010000007d01dcd650000000000'],
    ['0.5', '100200010010000000001dcd650000000000'],
    ['True', '22'],
    ['$cid[$n]', 'e41a027e341a047e39333e'],
    ['Evaluate($data)', 'dc000100001a057e3e3b2e3b'],
    ['GetField($table & "::" & $field)', 'dd000050501a067e2e3b38363f13026060001a067e3c333f363e'],
    ['LayoutNames ( Get ( FileName ) )', '1d000115464d4452000a9b05'],
    ['Left ( $_rows_text ; 1 ) = "?"', `44571a0b7e0528352d29052e3f222e${NUM1_K6}13016500`],
    ['Ceiling ( Random * 5 )', `372731${numK6(5)}`],
    ['If( Abs(Get( SystemPlatform )) <> 2; 1; 0 )', `4b452d9b10${numK6(2)}${NUM1_K6}${numK6(0)}`],
    [
      'Case ( IsEmpty ( $_context_json ) ; "{}" ; $_context_json )',
      `4c00024e1a0e7e053935342e3f222e05302935341302212700${NUM1_K6}1a0e7e053935342e3f222e0530293534`,
    ],
    ['Substitute ( $_html ; $_token ; $_refCode )', '6300031a097e05283f3c19353e3f1a077e052e35313f341a067e05322e3736'],
    ['Substitute ( $$layoutList ; "-¶" ; "" )', '63000313000013027757001a0c7e7e363b23352f2e1633292e'],
    ['JSONSetElement ( "{}" ; [ "index" ; $_index ; JSONNumber ] )', 'f9070002190003fa021a077e0533343e3f22130533343e3f22001302212700'],
    [
      'Let ( [ ~w = Get ( WindowName ) ; ~to = GetLayoutObjectAttribute ( "" ; "tableName" ) ; ~to = Case ( IsEmpty ( ~to ) ; Get ( LayoutTableName ) ; ~to ) ]; ~w & "¶" & ~to & "¶" & $_object_name )',
      `df00039b30f901000213092e3b38363f143b373f00130000e34c00024e1800019b3d${NUM1_K6}180001${NUM1_K6}1800015050505018000013015700180001130157001a0d7e053538303f392e05343b373f`,
    ],
    [
      'Let ( [ pos = Position ( "¶" & $$layoutList & "¶" ; "¶" & Get ( LayoutName ) & "¶" ; 1 ; 1 ); subList = Left ( $$layoutList ; pos-1 ) ]; GetValue ( subList ; ValueCount ( subList ) ) )',
      `df0002615050130157001a0c7e7e363b23352f2e1633292e130157005050130157009b0a13015700${NUM1_K6}${NUM1_K6}571a0c7e7e363b23352f2e1633292e26180000${NUM1_K6}3f1800016e180001`,
    ],
    [
      'Let ( [\n  n = ValueCount ( JSONListKeys ( $_rows_json ; "" ) )\n] ;\n  While (\n    [ i = 0 ; found = 0 ] ;\n    i < n and not found ;\n    [\n      found = GetAsText ( JSONGetElement ( $_rows_json ; "[" & i & "].movie_id" ) ) = $_movie_id ;\n      i = i + 1\n    ] ;\n    found\n  )\n)',
      `df00016efc031a0b7e0528352d290530293534130000f8000002${numK6(0)}${numK6(0)}1f411800011800001e1800020002e34430fc011a0b7e0528352d290530293534505013010100180001130a077437352c333f05333e001a0a7e0537352c333f05333e${NUM1_K6}180002e325180001${NUM1_K6}${NUM1_K6}180001180002`,
    ],
  ];
  for (const [formula, expected] of cases) {
    const r = tryCompile(formula, {});
    const got = r.ok ? hex(r.c.k6) : undefined;
    let decoded;
    try {
      decoded = r.ok ? decodeCalc(r.c.k5) : undefined;
    } catch (e) {
      decoded = { text: `DECODE ERROR ${e.message}`, unknown: ['error'] };
    }
    report.check(S, `k6 equals FileMaker's bytes: ${formula.replace(/\s+/g, ' ').slice(0, 80)}`, r.ok && got === expected && decoded?.unknown.length === 0, {
      expected,
      got: got ?? r.code,
      k5Text: decoded?.text,
    });
  }
  const n = tryCompile('2000.5', {});
  report.check(S, 'k5 number literal carries the 00 20 trailer FileMaker writes', n.ok && hex(n.c.k5) === '100200010010000007d01dcd6500000000000020', {
    got: n.ok ? hex(n.c.k5) : n.code,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// CORPUS: recompile FileMaker's own field calculations and compare k6 byte for byte
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'CORPUS';
  for (const rel of ['fixtures/inputs/Flicks.fmp12', 'fixtures/inputs/Charts.fmp12']) {
    const db = new FmpDatabase(bufferSource(fixture(rel)));
    const schema = readSchema(db.file);
    const tree = metadataTree(db.file);
    const cfNames = new Map((schema.customFunctions ?? []).map((c) => [c.id, c.name]));
    let compiled = 0;
    let matched = 0;
    const mismatches = [];
    const refused = [];
    for (const t of schema.tables) {
      for (const f of t.fields) {
        if (f.calculation === undefined || f.calculationContextId === undefined) continue;
        const node = calcNode(tree, t.id, f.id);
        const fmK6 = k6Of(node);
        if (!fmK6) continue;
        const ctx = schemaContext(schema, f.calculationContextId, f.kind === 'calculation' ? f.id : undefined);
        const r = tryCompile(f.calculation, ctx);
        if (!r.ok) {
          refused.push({ field: `${t.name}::${f.name}`, code: r.code, message: r.err?.message?.slice(0, 160) });
          continue;
        }
        compiled++;
        if (r.c.k6.equals(Buffer.from(fmK6))) matched++;
        else mismatches.push({ field: `${t.name}::${f.name}`, formula: f.calculation.slice(0, 200), fm: hex(fmK6).slice(0, 240), ours: hex(r.c.k6).slice(0, 240) });
        const text = decodeWith(schema, r.c.k5, cfNames);
        if (text.unknown.length) mismatches.push({ field: `${t.name}::${f.name}`, k5Unknown: text.unknown });
      }
    }
    report.check(S, `${rel}: every recompiled field calculation matches FileMaker's k6`, compiled > 0 && mismatches.length === 0, {
      compiled,
      matched,
      mismatches: mismatches.slice(0, 25),
      refusedCount: refused.length,
      refused: refused.slice(0, 40),
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// COMPILE: language coverage against NativeCore-schema names
// ---------------------------------------------------------------------------------------------------------------
const coreBuf = fixture('fixtures/originals/NativeCore-schema.fmp12');
const coreSchema = readSchema(new FmpDatabase(bufferSource(coreBuf)).file);
const CF = new Map([['formatphone', { id: 1, name: 'FormatPhone', parameterCount: 2 }], ['nowstamp', { id: 2, name: 'NowStamp', parameterCount: 0 }]]);
const CF_NAMES = new Map([[1, 'FormatPhone'], [2, 'NowStamp']]);
const custCtx = schemaContext(coreSchema, 130, undefined, CF);
{
  const S = 'COMPILE';
  const cases = [
    // numbers
    ['0', null], ['42', null], ['-7', null], ['3.25', null], ['.5', null], ['1234567890123', null], ['123456789012345678901234567890', null],
    ['1e3', null], ['0.000000000000000001', null],
    // operators
    ['-Balance', null], ['+Balance', null], ['not IsEmpty ( Name )', null], ['Balance + 1 - 2 * 3 / 4 ^ 2', null], ['Name & " " & City', null],
    ['Balance = 1', null], ['Balance ≠ 1', null], ['Balance <> 1', null], ['Balance != 1', null], ['Balance < 1', null], ['Balance ≤ 1', null],
    ['Balance <= 1', null], ['Balance > 1', null], ['Balance ≥ 1', null], ['Balance >= 1', null], ['Balance > 1 and Balance < 9', null],
    ['Balance > 1 or Balance < 9', null], ['Balance > 1 xor Balance < 9', null], ['( Balance + 1 ) * 2', null], ['-( Balance + 1 )', null],
    ['not ( IsEmpty ( Name ) or IsEmpty ( City ) )', null], ['2 ^ 3 ^ 2', null], ['-not IsEmpty ( Name ) + 1', null],
    // Get, variables
    ['Get ( AccountName ) & Get ( CurrentTimestamp ) & Get ( uuid )', null], ['$local & $$global', null], ['$x[2] & $$y[$i]', null],
    // Let, If, Case, Choose, While
    ['Let ( x = 1 ; x + 1 )', null], ['Let ( [ a = Balance ; b = a * 2 ; a = a + b ] ; a & b )', null],
    ['Let ( [ $x = 1 ; $$y[3] = 2 ; z = $x ] ; Let ( z = z + 1 ; z ) )', null],
    ['If ( Balance > 0 ; "pos" )', null], ['If ( Balance > 0 ; "pos" ; "neg" )', null],
    ['Case ( Balance > 10 ; "big" ; Balance > 0 ; "small" )', null], ['Case ( Balance > 10 ; "big" ; Balance > 0 ; "small" ; "none" )', null],
    ['Choose ( CustomerNo ; "a" ; "b" ; "c" )', null],
    ['While ( [ i = 0 ; s = "" ] ; i < 3 ; [ i = i + 1 ; s = s & i ] ; s )', null],
    // variadic and multi-argument functions
    ['List ( Name ; City ; Notes (long) )', null], ['Substitute ( Name ; [ "a" ; "b" ] ; [ "c" ; "d" ] )', null], ['Substitute ( Name ; "a" ; "b" )', null],
    ['JSONSetElement ( "{}" ; [ "a" ; Name ; JSONString ] ; [ "b" ; Balance ; JSONNumber ] )', null],
    ['JSONGetElement ( Tags ; "a.b" )', null], ['ExecuteSQL ( "SELECT 1 FROM Orders WHERE x = ?" ; "" ; "" ; Name )', null],
    ['Middle ( Name ; 2 ; 3 ) & Position ( Name ; "a" ; 1 ; 1 ) & Replace ( Name ; 1 ; 1 ; "x" )', null],
    ['Date ( 1 ; 2 ; 2026 ) + Time ( 1 ; 2 ; 3 )', null], ['TextColor ( Name ; RGB ( 255 ; 0 ; 0 ) )', null], ['TextStyleAdd ( Name ; Bold )', null],
    ['Round ( Balance / 3 ; 2 )', null], ['GetAsText ( Self )', null], ['Evaluate ( "1+1" )', null], ['GetField ( "Name" )', null],
    ['Sum ( Orders::Amount ) & Count ( Orders::OrderNo ) & Max ( Orders::Amount )', null],
    // cross-table, qualified local, repetitions, names with spaces / symbols
    ['Orders::Amount[2] + Customers 2::Balance', null], ['Customers::Name & Customers::Phone #', null], ['Name[2] & First Name & Café Ñame ü', null],
    ['Notes & Ünïcode-Table #2::Text', null], ['GetNthRecord ( Orders::Item ; 2 )', null],
    // custom functions
    ['FormatPhone ( Phone # ; "###-###-####" )', '1c000214020101'], ['NowStamp & ""', null],
    // long text constants (two-byte length prefix)
    [`"${'x'.repeat(200)}"`, null], [`"${'y'.repeat(5000)}"`, null],
  ];
  for (const [formula, k6Prefix] of cases) {
    const r = tryCompile(formula, custCtx);
    let walkOk = false;
    let walkErr;
    let decoded;
    if (r.ok) {
      try { walkOk = walkK6(r.c.k6); } catch (e) { walkErr = e.message; }
      try { decoded = decodeWith(coreSchema, r.c.k5, CF_NAMES); } catch (e) { decoded = { text: '', unknown: [`decode error: ${e.message}`] }; }
    }
    report.check(
      S,
      `compiles, k6 walks, k5 decodes: ${formula.slice(0, 80)}`,
      r.ok && walkOk && decoded.unknown.length === 0 && (!k6Prefix || hex(r.c.k6).startsWith(k6Prefix)),
      { code: r.ok ? undefined : r.code, message: r.ok ? undefined : r.err?.message, walkErr, k5Text: decoded?.text?.slice(0, 200), k6: r.ok ? hex(r.c.k6).slice(0, 200) : undefined },
    );
  }
  // Specific byte expectations derived from the FileMaker forms above
  const exp = (formula, test, label) => {
    const r = tryCompile(formula, custCtx);
    report.check(S, label, r.ok && test(hex(r.c.k6), r.c), { k6: r.ok ? hex(r.c.k6).slice(0, 240) : r.code });
  };
  exp('List ( Name ; City )', (h) => h.startsWith('870002170004') && h.includes('17000403d000020201060001'), 'List: count 2, args reversed, fields as 17');
  exp('Orders::Amount[2]', (h) => h.startsWith('8917040403d000030201050001') && h.endsWith(numK6(2)), 'TO::Field[rep] -> 89 17<field> <rep>');
  exp('$x[2]', (h) => h === `e4${numK6(2)}1a027e22`, '$var[rep] -> e4 <rep> <var>');
  exp('Let ( [ $x[3] = 1 ] ; $x[3] )', (h) => h === `df0001e3${NUM1_K6}${numK6(3)}1a027e22e4${numK6(3)}1a027e22`, 'Let $var[rep] binding -> e3 value rep var');
  exp('Let ( [ a = 1 ; a = a + 1 ] ; a )', (h) => h === `df0002${NUM1_K6}e325180000${NUM1_K6}${NUM1_K6}180000180000`, 'Let rebinding -> e3 value 1 18 slot');
  exp('Let ( a = 1 ; Let ( a = 2 ; a ) ) & Let ( b = 3 ; b )', (h) => h.includes('180001') && h.includes('180002'), 'Let slots number across the formula');
  exp('If ( 1 ; 2 )', (h) => h === `4b${NUM1_K6}${numK6(2)}00`, 'If without else -> 00 placeholder');
  exp('Choose ( 1 ; "a" ; "b" )', (h) => h.startsWith(`4d0002${NUM1_K6}`), 'Choose -> count of results, in order');
  exp('Case ( 1 ; "a" ; 0 ; "b" )', (h) => h.startsWith('4c0002') && !h.endsWith(NUM1_K6), 'Case without default -> pairs only');
  exp('1234567890123', (h, c) => h === `100200020010${(1234).toString(16).padStart(8, '0')}${(567890123).toString(16).padStart(8, '0')}${'0'.repeat(16)}` && c.k5.length === 24, 'two-limb integer');
  exp('Balance - 1', (h) => h.startsWith('2616000403d000020201'), 'unqualified local field flags 00');
  exp('Customers::Balance', (h) => h.startsWith('16040403d00002020'), 'qualified field flags 04');
}

// ---------------------------------------------------------------------------------------------------------------
// STORAGE: buildCalcNodeEdits forms
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'STORAGE';
  const mk = (n) => ({ k4: Buffer.from('03d00002', 'hex'), k5: Buffer.alloc(n, 0x22), k6: Buffer.alloc(n, 0x22), referencedFieldIds: [] });
  const kinds = (edits, key) =>
    edits
      .filter((e) => (e.key.kind === 'kv' && e.key.key === key && e.path.length === 5) || (e.key.kind === 'segment' && e.key.index === key && e.path.length === 5) || (e.path.length === 6 && e.path[5][0] === key))
      .map((e) => `${e.op}:${e.path.length}:${e.key.kind}:${e.key.key ?? e.key.index}:${e.data?.length ?? ''}`);
  const small = buildCalcNodeEdits([130, 3, 5, 16, 5], mk(228));
  report.check(S, '228 bytes -> inline kv (plus no-op delete of the other inline form when existing is omitted)', kinds(small, 5).join() === 'put:5:kv:5:228,delete:5:segment:5:', { edits: kinds(small, 5) });
  const mid = buildCalcNodeEdits([130, 3, 5, 16, 5], mk(229));
  report.check(S, '229 bytes -> inline segment', kinds(mid, 5).join() === 'put:5:segment:5:229,delete:5:kv:5:', { edits: kinds(mid, 5) });
  const big = buildCalcNodeEdits([130, 3, 5, 16, 5], mk(2100));
  report.check(
    S,
    '2100 bytes -> child node k0 length + 1000-byte parts',
    kinds(big, 5).join() === `delete:5:kv:5:,delete:5:segment:5:,put:6:kv:0:4,put:6:segment:1:${CALC_LONG_PART_SIZE},put:6:segment:2:${CALC_LONG_PART_SIZE},put:6:kv:3:100`,
    { edits: kinds(big, 5) },
  );
  const fakeLong = { kv: new Map([[4, Buffer.alloc(4)]]), segments: new Map(), child: (k) => (k === 5 ? { kv: new Map([[0, Buffer.alloc(4)], [3, Buffer.alloc(5)]]), segments: new Map([[1, Buffer.alloc(1000)], [2, Buffer.alloc(1000)]]) } : undefined) };
  const shrink = buildCalcNodeEdits([130, 3, 5, 16, 5], mk(10), fakeLong);
  report.check(S, 'long -> short deletes every part of the child node', kinds(shrink, 5).filter((x) => x.startsWith('delete:6')).length === 4 && kinds(shrink, 5).includes('put:5:kv:5:10'), { edits: kinds(shrink, 5) });
  const fakeInline = { kv: new Map([[5, Buffer.alloc(10)]]), segments: new Map(), child: () => undefined };
  const grow = buildCalcNodeEdits([130, 3, 5, 16, 5], mk(1500), fakeInline);
  report.check(S, 'inline -> long deletes the inline value first', kinds(grow, 5)[0] === 'delete:5:kv:5:', { edits: kinds(grow, 5) });
}

// ---------------------------------------------------------------------------------------------------------------
// WRITE: set_field_calculation on NativeCore-schema (no records)
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'WRITE';
  const types = ['text', 'number', 'date', 'time', 'timestamp', 'container'];
  const typeFormulas = { text: 'Upper ( Name )', number: 'Balance * 2', date: 'Born + 1', time: 'Wake Time', timestamp: 'Last Seen', container: '""' };
  const ops = types.map((t) => ({ op: 'set_field_calculation', handle: `c_${t}`, tableId: 130, name: `Calc ${t}`, resultType: t, contextOccurrenceId: 130, formula: typeFormulas[t] }));
  ops.push(
    { op: 'set_field_calculation', handle: 'stored', tableId: 130, name: 'Calc Stored', resultType: 'number', contextOccurrenceId: 130, formula: 'CustomerNo + 1', stored: true },
    { op: 'set_field_calculation', handle: 'cross', tableId: 130, name: 'Calc Cross', resultType: 'text', contextOccurrenceId: 130, formula: 'Orders::Item[2] & " " & Sum ( Orders::Amount ) & Customers 2::City' },
    { op: 'set_field_calculation', handle: 'mid', tableId: 130, name: 'Calc Mid', resultType: 'text', contextOccurrenceId: 130, formula: `"${'m'.repeat(400)}" & Name` },
    { op: 'set_field_calculation', handle: 'long', tableId: 130, name: 'Calc Long', resultType: 'text', contextOccurrenceId: 130, formula: `Let ( [ a = "${'a'.repeat(1500)}" ; b = Name ] ; a & b & "${'z'.repeat(900)}" )` },
  );
  const r1 = plan('calc-create', coreBuf, ops);
  report.check(S, 'create: plan ok', r1.p.ok, r1.p.ok ? {} : { code: r1.p.code, category: r1.p.category, message: r1.p.message });
  if (r1.p.ok) {
    for (const t of types) {
      const f = fieldOf(r1.schema, 130, `Calc ${t}`);
      report.check(S, `create ${t}: reads back as unstored ${t} calculation with its formula and context`, f?.kind === 'calculation' && f.type === t && f.options?.unstored === true && f.calculationContextId === 130 && typeof f.calculation === 'string', {
        field: f && { kind: f.kind, type: f.type, unstored: f.options?.unstored, calc: f.calculation, ctx: f.calculationContextId },
      });
    }
    const st = fieldOf(r1.schema, 130, 'Calc Stored');
    report.check(S, 'stored calculation on an empty table reads back stored', st?.kind === 'calculation' && st.options?.unstored === false && st.type === 'number', { st: st && { unstored: st.options?.unstored, type: st.type } });
    const cross = fieldOf(r1.schema, 130, 'Calc Cross');
    report.check(S, 'cross-table formula decodes with TO::Field names', /Orders::Item/.test(cross?.calculation ?? '') && /Customers 2::City/.test(cross?.calculation ?? ''), { calc: cross?.calculation });
    for (const [name, label] of [['Calc Mid', 'segment'], ['Calc Long', 'child node']]) {
      const f = fieldOf(r1.schema, 130, name);
      const node = calcNode(r1.tree, 130, f?.id);
      const k5 = calcTokens(node);
      const k6 = k6Of(node);
      const op = ops.find((o) => o.name === name);
      const expected = tryCompile(op.formula, schemaContext(coreSchema, 130, f?.id, new Map()));
      report.check(S, `${name}: k5/k6 stored as ${label} and read back byte for byte`, expected.ok && k5 && k6 && Buffer.from(k5).equals(expected.c.k5) && Buffer.from(k6).equals(expected.c.k6) && (label === 'segment' ? node.segments.has(5) : !!node.child(5)), {
        k5Len: k5?.length,
        k6Len: k6?.length,
        segments: node ? [...node.segments.keys()] : undefined,
        child5: node?.child(5) ? [...node.child(5).kv.keys(), ...node.child(5).segments.keys()] : undefined,
      });
    }

    // In-place updates: formula + result type, long -> short, unstored -> stored, existing FileMaker calc field 15
    const textId = r1.p.handles.c_text;
    const longId = r1.p.handles.long;
    const r2 = plan('calc-update', r1.buf, [
      { op: 'set_field_calculation', tableId: 130, fieldId: textId, resultType: 'number', contextOccurrenceId: 130, formula: 'Length ( Name ) + CustomerNo' },
      { op: 'set_field_calculation', tableId: 130, fieldId: longId, contextOccurrenceId: 130, formula: 'Lower ( City )' },
      { op: 'set_field_calculation', tableId: 130, fieldId: r1.p.handles.c_number, contextOccurrenceId: 130, formula: 'Balance * 3', stored: true },
      { op: 'set_field_calculation', tableId: 130, fieldId: 15, contextOccurrenceId: 130, formula: 'Upper ( Name ) & " / " & Orders::Item' },
    ]);
    report.check(S, 'update: plan ok', r2.p.ok, r2.p.ok ? {} : { code: r2.p.code, category: r2.p.category, message: r2.p.message });
    if (r2.p.ok) {
      const t = r2.schema.tables.find((x) => x.id === 130);
      const byId = (id) => t.fields.find((f) => f.id === id);
      const upd = byId(textId);
      report.check(S, 'update keeps the field id and name, changes formula and result type', upd?.name === 'Calc text' && upd.type === 'number' && /Length/.test(upd.calculation ?? ''), { upd: upd && { name: upd.name, type: upd.type, calc: upd.calculation } });
      const shortNode = calcNode(r2.tree, 130, longId);
      report.check(S, 'long -> short update leaves no child node parts', shortNode && !shortNode.child(5) && !shortNode.child(6) && shortNode.kv.has(5), {
        kv: shortNode ? [...shortNode.kv.keys()] : undefined,
        child5: shortNode?.child(5) ? [...shortNode.child(5).kv.keys()] : undefined,
      });
      const toStored = byId(r1.p.handles.c_number);
      report.check(S, 'unstored -> stored update on an empty table', toStored?.options?.unstored === false && /\* 3/.test(toStored.calculation ?? ''), { calc: toStored?.calculation, unstored: toStored?.options?.unstored });
      const f15 = byId(15);
      report.check(S, 'existing FileMaker calculation field updated in place', f15?.name === 'Name Upper' && /Orders::Item/.test(f15.calculation ?? ''), { calc: f15?.calculation });
      const fieldCount = t.fields.length;
      report.check(S, 'updates add no fields', fieldCount === r1.schema.tables.find((x) => x.id === 130).fields.length, { fieldCount });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// B1: storage transitions leave no stale tokens (kv <-> segment, long -> shorter long under puts-before-deletes)
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'B1-STORAGE-TRANSITIONS';
  const entries = (node, key) => ({
    kv: node?.kv.has(key) ?? false,
    segment: node?.segments.has(key) ?? false,
    child: node?.child(key) ? [...node.child(key).kv.keys()].map((k) => `kv${k}`).concat([...node.child(key).segments.keys()].map((k) => `seg${k}`)) : [],
  });
  const base = { op: 'set_field_calculation', tableId: 130, contextOccurrenceId: 130, resultType: 'text' };
  const ra = plan('b1-create-old', coreBuf, [{ ...base, handle: 'b1', name: 'B1 Calc', formula: '"old"' }]);
  report.check(S, 'create "old" (kv storage): plan ok', ra.p.ok, ra.p.ok ? {} : { code: ra.p.code, message: ra.p.message });
  if (ra.p.ok) {
    const fid = ra.p.handles.b1;
    const longText = 'L'.repeat(360);
    const rb = plan('b1-kv-to-segment', ra.buf, [{ ...base, fieldId: fid, formula: `"${longText}"` }]);
    const fb = rb.p.ok ? rb.schema.tables.find((t) => t.id === 130).fields.find((f) => f.id === fid) : undefined;
    const nb = rb.p.ok ? calcNode(rb.tree, 130, fid) : undefined;
    const e5b = entries(nb, 5);
    const e6b = entries(nb, 6);
    report.check(
      S,
      'kv "old" -> 360-char segment: readSchema reads the new formula and the stale kv is gone (k5 and k6)',
      rb.p.ok && fb?.calculation === `"${longText}"` && !e5b.kv && e5b.segment && !e6b.kv && e6b.segment,
      { plan: rb.p.ok ? 'ok' : `${rb.p.code}: ${rb.p.message}`, calc: fb?.calculation?.slice(0, 40), k5: e5b, k6: e6b },
    );
    if (rb.p.ok) {
      const rc = plan('b1-segment-to-kv', rb.buf, [{ ...base, fieldId: fid, formula: '"back"' }]);
      const fc = rc.p.ok ? rc.schema.tables.find((t) => t.id === 130).fields.find((f) => f.id === fid) : undefined;
      const nc = rc.p.ok ? calcNode(rc.tree, 130, fid) : undefined;
      const e5c = entries(nc, 5);
      const e6c = entries(nc, 6);
      report.check(
        S,
        '360-char segment -> kv "back": stale segment is gone (k5 and k6)',
        rc.p.ok && fc?.calculation === '"back"' && e5c.kv && !e5c.segment && e6c.kv && !e6c.segment,
        { plan: rc.p.ok ? 'ok' : `${rc.p.code}: ${rc.p.message}`, calc: fc?.calculation, k5: e5c, k6: e6c },
      );
      if (rc.p.ok) {
        // long (4 parts) -> long (3 parts), with the edits applied puts-first as remote FMS execution does
        const rd = plan('b1-to-long4', rc.buf, [{ ...base, fieldId: fid, formula: `"${'A'.repeat(3500)}"` }]);
        const nd = rd.p.ok ? calcNode(rd.tree, 130, fid) : undefined;
        const e5d = entries(nd, 5);
        report.check(S, 'kv -> long (4 parts): no inline k5/k6 left, child node holds parts 1..4', rd.p.ok && !e5d.kv && !e5d.segment && ['seg1', 'seg2', 'seg3', 'seg4'].every((x) => e5d.child.includes(x)) && !entries(nd, 6).kv, {
          plan: rd.p.ok ? 'ok' : `${rd.p.code}: ${rd.p.message}`,
          k5: e5d,
          k6: entries(nd, 6),
        });
        if (rd.p.ok) {
          const formula = `"${'B'.repeat(2200)}"`;
          const target = tryCompile(formula, schemaContext(coreSchema, 130, fid, new Map()));
          if (target.ok) {
            const edits = buildCalcNodeEdits([130, 3, 5, fid, 5], target.c, nd);
            const remoteOrder = [...edits.filter((e) => e.op === 'put'), ...edits.filter((e) => e.op === 'delete')];
            let applied;
            let applyErr;
            try {
              applied = mutateCatalog(rd.buf, remoteOrder).file;
            } catch (e) {
              applyErr = e.message;
            }
            const ne = applied ? calcNode(metadataTree(new FmpDatabase(bufferSource(applied)).file), 130, fid) : undefined;
            const k5 = calcTokens(ne);
            const k6 = k6Of(ne);
            const e5e = entries(ne, 5);
            const e6e = entries(ne, 6);
            report.check(
              S,
              'long (4 parts) -> long (3 parts), puts before deletes: replacement parts survive, part 4 deleted, no subtree delete',
              !!applied &&
                edits.every((e) => e.key.kind !== 'subtree') &&
                k5 && Buffer.from(k5).equals(target.c.k5) &&
                k6 && Buffer.from(k6).equals(target.c.k6) &&
                !e5e.child.includes('seg4') && !e5e.child.includes('kv4') && !e6e.child.includes('seg4') && !e6e.child.includes('kv4'),
              { applyErr, k5Len: k5?.length, expectedK5Len: target.c.k5.length, k5: e5e, k6: e6e },
            );
            const rl = plan('b1-long4-to-long3', rd.buf, [{ ...base, fieldId: fid, formula }]);
            const fl = rl.p.ok ? rl.schema.tables.find((t) => t.id === 130).fields.find((f) => f.id === fid) : undefined;
            report.check(S, 'long (4 parts) -> long (3 parts) through set_field_calculation reads back the new formula', rl.p.ok && fl?.calculation === formula && !entries(calcNode(rl.tree, 130, fid), 5).child.includes('seg4'), {
              plan: rl.p.ok ? 'ok' : `${rl.p.code}: ${rl.p.message}`,
              k5: rl.p.ok ? entries(calcNode(rl.tree, 130, fid), 5) : undefined,
            });
          } else {
            report.check(S, 'long target formula compiles', false, { code: target.code });
          }
        }
      }
    }
    // Same field written twice in one batch: the second write must delete what the first wrote.
    const rt = plan('b1-same-batch', ra.buf, [
      { ...base, fieldId: fid, formula: `"${'S'.repeat(360)}"` },
      { ...base, fieldId: fid, formula: '"again"' },
    ]);
    const nt = rt.p.ok ? calcNode(rt.tree, 130, fid) : undefined;
    report.check(S, 'two writes of one field in a batch: only the last representation remains', rt.p.ok && entries(nt, 5).kv && !entries(nt, 5).segment && entries(nt, 6).kv && !entries(nt, 6).segment, {
      plan: rt.p.ok ? 'ok' : `${rt.p.code}: ${rt.p.message}`,
      k5: entries(nt, 5),
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// REFUSE: clean refusals
// ---------------------------------------------------------------------------------------------------------------
{
  const S = 'REFUSE';
  const refuse = (label, buf, op, code, category) => {
    const r = plan(`refuse-${label}`, buf, [op]);
    report.check(S, `${label}: ${category}/${code}`, !r.p.ok && r.p.code === code && r.p.category === category, r.p.ok ? { unexpected: 'ok' } : { got: `${r.p.category}/${r.p.code}`, message: r.p.message });
  };
  const base = { op: 'set_field_calculation', tableId: 130, contextOccurrenceId: 130, resultType: 'text' };
  refuse('unknown function', coreBuf, { ...base, name: 'Bad1', formula: 'NoSuchFunction ( Name )' }, 'unknown-calc-function', 'validation-error');
  refuse('unknown field', coreBuf, { ...base, name: 'Bad2', formula: 'NoSuchField & "x"' }, 'unknown-calc-field', 'validation-error');
  refuse('unknown occurrence', coreBuf, { ...base, name: 'Bad3', formula: 'Nowhere::Name' }, 'unknown-calc-occurrence', 'validation-error');
  refuse('unknown Get parameter', coreBuf, { ...base, name: 'Bad4', formula: 'Get ( NoSuchThing )' }, 'unknown-calc-get-parameter', 'validation-error');
  refuse('self reference', coreBuf, { ...base, fieldId: 15, formula: 'Name Upper & "x"' }, 'calc-cycle', 'unsupported');
  refuse('bad arity', coreBuf, { ...base, name: 'Bad5', formula: 'Left ( Name )' }, 'invalid-calc-arity', 'validation-error');
  refuse('syntax', coreBuf, { ...base, name: 'Bad6', formula: 'Name & ' }, 'invalid-calculation-syntax', 'validation-error');
  refuse('bad result type', coreBuf, { ...base, name: 'Bad7', resultType: 'boolean', formula: '1' }, 'unsupported-calc-result-type', 'unsupported');
  refuse(
    'stored on populated table',
    fixture('fixtures/originals/PortalSec-fms-populated.fmp12'),
    { op: 'set_field_calculation', tableId: 130, contextOccurrenceId: 130, name: 'BadStored', resultType: 'text', formula: 'Upper ( Name )', stored: true },
    'stored-calculation-populated-table',
    'unsupported',
  );
  const tooLong = tryCompile(`"${'q'.repeat(30_001)}"`, {});
  report.check(S, 'formula over 30,000 characters refused', !tooLong.ok && tooLong.code === 'invalid-calculation', { code: tooLong.code });
  const nonLatin = tryCompile('"日本"', {});
  report.check(S, 'text outside the single-byte range refused cleanly', !nonLatin.ok && nonLatin.code === 'unsupported-calc-string-characters', { code: nonLatin.code });
}

const summary = report.summary();
if (outDir) writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const c of summary.checks) console.log(`${c.result} [${c.scenario}] ${c.check}${c.result === 'FAIL' ? ` ${JSON.stringify({ ...c, scenario: undefined, check: undefined, result: undefined, exchanges: undefined }).slice(0, 600)}` : ''}`);
console.log(JSON.stringify(summary.scenarios, null, 1));
process.exit(report.failed ? 1 : 0);
