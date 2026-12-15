#!/usr/bin/env node
// Stream F4 offline eval: read-only Manage Database builders (src/read/database-schema.ts) on
// fixtures/inputs/Flicks.fmp12, fixtures/inputs/Charts.fmp12 and fixtures/originals/NativeCore-schema.fmp12.
//
// Scenarios (per fixture):
//   TABLES-ORDER   tables follow the eval's own decode of [3,16,1,3] (kvLong: u32 BE position key, length-prefixed
//                  path value table id), unlisted tables after in id order; customOrder strictly increases
//   TABLES-META    source 'FileMaker'; fieldCount equals the schema's field count; occurrences equal the sorted names
//                  of local occurrences on the base table; recordCount null; no record scan/read is made
//   FIELDS-TYPE    every field listed in id order with typeLabel per FileMaker's Manage Database naming
//   FIELDS-OPTIONS optionsSummary carries Global / Indexed / auto-enter labels / Can't Modify Auto / summary
//                  "<Type> of <field>" / calculation "= <collapsed formula>" when the schema has them (coverage of
//                  each kind is required across all fixtures)
//   SECURITY       includeDesignDetails false: no formula text, no "= ", no design-only labels, all comments null
//   SCOPE          restricted tableIds hides other tables (fields → undefined); fieldIdsByTable omits other fields
//   READ-ONLY      fixture bytes unchanged
//
// Usage: node --no-warnings evals/ui-fidelity-database.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, metadataTree, pathValue } from '../vendor/fmp12-reader/src/index.ts';
import { Snapshot } from '../src/native/snapshot.ts';
import { buildDatabaseFieldsData, buildDatabaseTablesData } from '../src/read/database-schema.ts';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/ui-fidelity-database-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const sha = (b) => createHash('sha256').update(b).digest('hex');

const FIXTURES = [
  ['Flicks', 'fixtures/inputs/Flicks.fmp12'],
  ['Charts', 'fixtures/inputs/Charts.fmp12'],
  ['NativeCore', 'fixtures/originals/NativeCore-schema.fmp12'],
];

const TYPE = { text: 'Text', number: 'Number', date: 'Date', time: 'Time', timestamp: 'Timestamp', container: 'Container', boolean: 'Boolean', integer: 'Integer', decimal: 'Decimal', json: 'JSON', uuid: 'UUID', unknown: 'Unknown' };
const AUTO = {
  creationDate: 'Creation Date', creationTime: 'Creation Time', creationTimestamp: 'Creation Timestamp', creationName: 'Creation Name', creationAccountName: 'Creation Account Name',
  modificationDate: 'Modification Date', modificationTime: 'Modification Time', modificationTimestamp: 'Modification Timestamp', modificationName: 'Modification Name', modificationAccountName: 'Modification Account Name',
};
const SUMMARY = { total: 'Total', average: 'Average', count: 'Count', minimum: 'Minimum', maximum: 'Maximum', stdDev: 'Standard Deviation', fractionOfTotal: 'Fraction of Total', stdDevP: 'Standard Deviation by Population', list: 'List' };
const DESIGN_ONLY_LABELS = ['Auto-enter Value', 'Auto-enter Calculation', 'Lookup', 'Validated by Calculation'];
const collapse = (s) => s.replace(/\s+/g, ' ').trim();
const FULL = { includeDesignDetails: true };
const LIMITED = { includeDesignDetails: false };

function openLocal(rel, name) {
  const path = join(REPO, rel);
  const buf = readFileSync(path);
  const fd = openSync(path, 'r');
  const st = fstatSync(fd);
  const gen = { seq: 1, sha256: sha(buf), dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, openedAt: new Date().toISOString(), token: 'eval' };
  const inner = new Snapshot(name, fd, gen);
  const recordCalls = [];
  // Any record access is recorded: the builders must stay on metadata.
  const snap = new Proxy(inner, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (prop === 'scan' || prop === 'scanText' || prop === 'record') return (...a) => { recordCalls.push(String(prop)); return v.apply(target, a); };
      return v.bind(target);
    },
  });
  const db = new FmpDatabase(bufferSource(buf));
  return { path, buf, fd, snap, recordCalls, schema: db.schema, tree: metadataTree(db.file) };
}

/** The eval's own decode of the [3,16,1,3] table display order. */
function expectedOrder(tree, tables) {
  const known = new Set(tables.map((t) => t.id));
  const ord = tree.child(3, 16, 1, 3);
  const listed = [];
  for (const e of ord?.kvLong ?? []) {
    if (e.key.length !== 4 || e.data.length < 2 || e.data[0] + 1 > e.data.length) continue;
    const pos = Buffer.from(e.key).readUInt32BE(0);
    const id = pathValue(e.data.subarray(1, 1 + e.data[0]));
    listed.push({ pos, id });
  }
  listed.sort((a, b) => a.pos - b.pos);
  const out = [];
  for (const { id } of listed) if (id !== undefined && known.has(id) && !out.includes(id)) out.push(id);
  for (const t of [...tables].sort((a, b) => a.id - b.id)) if (!out.includes(t.id)) out.push(t.id);
  return { order: out, listedCount: listed.length };
}

/** Every formula text the schema holds for a table (calculations, auto-enter calculations, validation calculations). */
function formulas(table) {
  const out = [];
  for (const f of table.fields) {
    if (f.calculation) out.push(collapse(f.calculation));
    if (f.options?.validation?.calculation) out.push(collapse(f.options.validation.calculation));
    if (f.options?.autoEnter?.data) out.push(collapse(f.options.autoEnter.data));
  }
  return out.filter((s) => s.length >= 12);
}

const coverage = { global: 0, indexed: 0, calcFormula: 0, summary: 0, autoEnter: 0, prohibit: 0 };

for (const [label, rel] of FIXTURES) {
  let fx;
  try {
    fx = openLocal(rel, label);
  } catch (e) {
    report.check(label, 'fixture opens', false, { error: String(e?.message ?? e) });
    continue;
  }
  const before = sha(fx.buf);
  const { schema, tree } = fx;
  const occ = new Map(schema.tableOccurrences.map((o) => [o.id, o]));

  // TABLES-ORDER
  const td = buildDatabaseTablesData(fx.snap, FULL);
  const exp = expectedOrder(tree, schema.tables);
  const got = td.tables.map((t) => t.id);
  report.check(`${label}:TABLES-ORDER`, 'tables follow [3,16,1,3] display order', JSON.stringify(got) === JSON.stringify(exp.order), { got, expected: exp.order, listedEntries: exp.listedCount });
  report.check(`${label}:TABLES-ORDER`, 'customOrder strictly increases', td.tables.every((t, i) => i === 0 || t.customOrder > td.tables[i - 1].customOrder));
  if (exp.listedCount === 0) report.notAssessed(`${label}:TABLES-ORDER`, 'custom order present in file', '[3,16,1,3] has no entries; id order only');

  // TABLES-META
  const metaBad = [];
  for (const t of td.tables) {
    const st = schema.tables.find((x) => x.id === t.id);
    const names = schema.tableOccurrences.filter((o) => o.baseTableId === t.id && !o.dataSourceId).map((o) => o.name).sort((a, b) => a.localeCompare(b));
    if (t.source !== 'FileMaker' || t.name !== st.name || t.fieldCount !== st.fields.length || JSON.stringify(t.occurrences) !== JSON.stringify(names) || t.recordCount !== null) {
      metaBad.push({ id: t.id, got: t, expected: { name: st.name, fieldCount: st.fields.length, occurrences: names } });
    }
  }
  report.check(`${label}:TABLES-META`, 'source, field count, occurrences, null record count', metaBad.length === 0 && td.tables.length === schema.tables.length && td.designVisible === true, { bad: metaBad.slice(0, 5) });

  // FIELDS-TYPE / FIELDS-OPTIONS
  const typeBad = [];
  const optBad = [];
  const commentBad = [];
  for (const st of schema.tables) {
    const fd = buildDatabaseFieldsData(fx.snap, st.id, FULL);
    if (!fd) { typeBad.push({ table: st.id, missing: true }); continue; }
    const ids = fd.fields.map((f) => f.id);
    const expIds = st.fields.map((f) => f.id).sort((a, b) => a - b);
    if (JSON.stringify(ids) !== JSON.stringify(expIds) || fd.tableName !== st.name) typeBad.push({ table: st.id, ids, expIds });
    const names = new Map(st.fields.map((f) => [f.id, f.name]));
    for (const e of fd.fields) {
      const f = st.fields.find((x) => x.id === e.id);
      const expLabel = f.kind === 'calculation' ? `Calculation - ${TYPE[f.type]}` : f.kind === 'summary' ? 'Summary' : TYPE[f.type];
      if (e.typeLabel !== expLabel || e.kind !== f.kind || e.type !== f.type) typeBad.push({ table: st.id, field: f.name, got: e.typeLabel, expected: expLabel });
      if (e.comment !== (f.comment ?? null)) commentBad.push({ table: st.id, field: f.name });
      const parts = e.optionsSummary ? e.optionsSummary.split(', ') : [];
      const s = e.optionsSummary;
      const o = f.options;
      const miss = [];
      if (o?.global) { coverage.global++; if (!parts.includes('Global')) miss.push('Global'); }
      if (o?.index && !o.global && !o.unstored) { coverage.indexed++; if (!parts.includes('Indexed')) miss.push('Indexed'); }
      if (o?.unstored && !parts.includes('Unstored')) miss.push('Unstored');
      if (o?.repetitions > 1 && !parts.includes(`Repeating[${o.repetitions}]`)) miss.push('Repeating');
      const ae = o?.autoEnter;
      if (ae?.value) { coverage.autoEnter++; if (!parts.includes(AUTO[ae.value])) miss.push(AUTO[ae.value]); }
      if (ae?.serial) { coverage.autoEnter++; if (!parts.includes('Auto-enter Serial')) miss.push('Auto-enter Serial'); }
      if (ae?.calculation && !parts.includes('Auto-enter Calculation')) miss.push('Auto-enter Calculation');
      if (ae?.prohibitModification) { coverage.prohibit++; if (!parts.includes("Can't Modify Auto")) miss.push("Can't Modify Auto"); }
      if (o?.validation?.notEmpty && !parts.includes('Not Empty')) miss.push('Not Empty');
      if (o?.validation?.unique && !parts.includes('Unique')) miss.push('Unique');
      if (f.kind === 'calculation' && f.calculation) {
        coverage.calcFormula++;
        const c = collapse(f.calculation);
        const prefix = c.slice(0, Math.min(40, c.length));
        if (!s.includes(`= ${prefix}`)) miss.push('formula');
        if (c.length > 180 && !s.endsWith('…')) miss.push('formula truncation');
        const ctx = f.calculationContextId !== undefined ? occ.get(f.calculationContextId) : undefined;
        if (ctx && !s.includes(`from ${ctx.name}`)) miss.push('from context');
      }
      if (f.kind === 'summary' && f.summary) {
        coverage.summary++;
        const want = names.get(f.summary.fieldId) ? `${SUMMARY[f.summary.type]} of ${names.get(f.summary.fieldId)}` : SUMMARY[f.summary.type];
        if (!s.includes(want)) miss.push(`summary "${want}"`);
      }
      if (miss.length) optBad.push({ table: st.name, field: f.name, missing: miss, got: s.slice(0, 200) });
    }
  }
  report.check(`${label}:FIELDS-TYPE`, 'fields in creation order with FileMaker type labels', typeBad.length === 0, { bad: typeBad.slice(0, 8) });
  report.check(`${label}:FIELDS-OPTIONS`, 'options summary carries every schema option', optBad.length === 0, { bad: optBad.slice(0, 8) });
  report.check(`${label}:FIELDS-OPTIONS`, 'full-access comments equal schema comments', commentBad.length === 0, { bad: commentBad.slice(0, 8) });

  // SECURITY
  const lt = buildDatabaseTablesData(fx.snap, LIMITED);
  const secBad = [];
  if (lt.designVisible !== false) secBad.push('designVisible');
  for (const t of lt.tables) if (t.comment !== null) secBad.push({ table: t.id, comment: true });
  for (const st of schema.tables) {
    const fd = buildDatabaseFieldsData(fx.snap, st.id, LIMITED);
    const texts = formulas(st);
    const blob = JSON.stringify(fd);
    for (const e of fd?.fields ?? []) {
      if (e.comment !== null) secBad.push({ field: e.name, comment: true });
      if (e.optionsSummary.includes('= ')) secBad.push({ field: e.name, formula: e.optionsSummary.slice(0, 120) });
      for (const l of DESIGN_ONLY_LABELS) if (e.optionsSummary.split(', ').includes(l)) secBad.push({ field: e.name, label: l });
    }
    for (const t of texts) if (blob.includes(JSON.stringify(t.slice(0, 24)).slice(1, -1))) secBad.push({ table: st.name, leaked: t.slice(0, 60) });
  }
  report.check(`${label}:SECURITY`, 'no formulas, design-only labels or comments without design access', secBad.length === 0, { bad: secBad.slice(0, 8) });

  // SCOPE
  if (schema.tables.length >= 2) {
    const keep = schema.tables[0];
    const other = schema.tables[1];
    const keepFields = new Set(keep.fields.slice(0, 2).map((f) => f.id));
    const scope = { includeDesignDetails: true, tableIds: new Set([keep.id]), fieldIdsByTable: new Map([[keep.id, keepFields]]) };
    const sTables = buildDatabaseTablesData(fx.snap, scope);
    const visibleOccs = schema.tableOccurrences.filter((o) => o.baseTableId === keep.id && !o.dataSourceId).map((o) => o.name).sort((a, b) => a.localeCompare(b));
    report.check(`${label}:SCOPE`, 'tables list keeps only scoped tables', sTables.tables.length === 1 && sTables.tables[0].id === keep.id && sTables.tables[0].fieldCount === keepFields.size && JSON.stringify(sTables.tables[0].occurrences) === JSON.stringify(visibleOccs), { got: sTables.tables });
    report.check(`${label}:SCOPE`, 'excluded table fields → undefined', buildDatabaseFieldsData(fx.snap, other.id, scope) === undefined);
    report.check(`${label}:SCOPE`, 'unknown table → undefined', buildDatabaseFieldsData(fx.snap, 999999, FULL) === undefined);
    const sFields = buildDatabaseFieldsData(fx.snap, keep.id, scope);
    report.check(`${label}:SCOPE`, 'excluded fields omitted', !!sFields && sFields.fields.length === keepFields.size && sFields.fields.every((f) => keepFields.has(f.id)), { got: sFields?.fields.map((f) => f.id) });
  } else report.notAssessed(`${label}:SCOPE`, 'table scope', 'fixture has fewer than two tables');

  // READ-ONLY
  report.check(`${label}:READ-ONLY`, 'no record scan or read', fx.recordCalls.length === 0, { calls: fx.recordCalls });
  report.check(`${label}:READ-ONLY`, 'fixture bytes unchanged', sha(readFileSync(fx.path)) === before);
  closeSync(fx.fd);
}

for (const [k, n] of Object.entries(coverage)) report.check('COVERAGE', `fixtures exercise ${k}`, n > 0, { count: n });

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const c of summary.checks) console.log(`${c.result} [${c.scenario}] ${c.check}${c.result === 'FAIL' ? ` ${JSON.stringify({ ...c, scenario: undefined, check: undefined, result: undefined, exchanges: undefined }).slice(0, 600)}` : ''}`);
console.log(JSON.stringify(summary.scenarios, null, 1));
process.exit(report.failed ? 1 : 0);
