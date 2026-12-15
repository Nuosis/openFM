#!/usr/bin/env node
// Wave U2D offline eval: layout merge symbols / merge variables (src/read/merge-symbols.ts) and permission-checked
// tooltip / placeholder / button label formulas (src/read/object-formulas.ts). No fixture file and no server: the
// formulas run against an in-memory snapshot (catalog, relationship, field definitions, records) through the real
// Resolver, prepare() and evaluate().
//
// In-memory model:
//   table 1 Invoice: 1 Name, 2 Secret (field denied to the principal), 3 CalcName = INV2::Name & "!" (unstored, context INV2),
//                    4 CalcSecret = INV2::Secret (unstored, context INV2), 5 id, 6 Long (3000 chars)
//   table 2 Line:    1 invId, 2 Desc
//   occurrences 1 INV (Invoice), 2 INV2 (Invoice, no relationship to INV), 3 LINE (Line); relationship 10 INV::id = LINE::invId
//   CalcName only prepares in its own context INV2: evaluated from INV (dep.occurrenceId) it has no path, so a
//   correct result proves def.calculation.contextOccurrenceId is used when nested dependencies are checked.
//
// Scenarios:
//   SYMBOL-PARSE     every symbol kind and spelling, case-insensitive names, variables with repetitions; ordinary
//                    merge fields are not symbols
//   SYMBOL-RESOLVE   formatted values, unset values and unset $$var -> '', <<TO::Field>> left untouched
//   EXTRAS-EVAL      literal, field, $$var, Get ( AccountName ), Left (...), nested calc via contextOccurrenceId
//   EXTRAS-DENY      no-access field directly and through a nested calculation, denied table, record view filter
//   EXTRAS-REFUSAL   unsupported function, runtime refusal: omitted, raw formula text never returned
//   EXTRAS-TRUNCATE  > 2048-character result ends in '…' at exactly 2048 code points
//
// Usage: node --no-warnings --experimental-strip-types evals/u2-symbols-placeholders-tooltips.mjs [--out fixtures/runs/<id>]
// Exit status: 0 when no check failed, 1 otherwise. Writes <out>/report.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMergeSymbolToken, parseMergeSymbols, resolveMergeSymbols } from '../src/read/merge-symbols.ts';
import { evaluateObjectExtras, MAX_EXTRA_TEXT } from '../src/read/object-formulas.ts';
import { Resolver } from '../src/read/relationships.ts';
import { Report } from './lib/report.mjs';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const argv = process.argv.slice(2);
const outDir = argv.includes('--out') ? resolve(argv[argv.indexOf('--out') + 1]) : join(REPO, 'fixtures/runs/u2-symbols-placeholders-tooltips-scratch');
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const report = new Report(outDir);
const J = (v) => JSON.stringify(v);
const CANCEL = { deadline: Number.MAX_SAFE_INTEGER, check() {} };

// ---- SYMBOL-PARSE
{
  const cases = [
    ['<<@@>>', 'record-number'], ['<<RecordNumber>>', 'record-number'], ['<<recordnumber>>', 'record-number'],
    ['<<FoundCount>>', 'found-count'], ['<<TOTALRECORDCOUNT>>', 'total-record-count'],
    ['<<##>>', 'page-number'], ['<<PageNumber>>', 'page-number'],
    ['<<//>>', 'current-date'], ['<<CurrentDate>>', 'current-date'],
    ['<<::>>', 'current-time'], ['<<CurrentTime>>', 'current-time'], ['<<CurrentTimestamp>>', 'current-timestamp'],
    ['<<AccountName>>', 'account-name'], ['<<PrivilegeSetName>>', 'privilege-set-name'],
    ['<<LayoutName>>', 'layout-name'], ['<<FileName>>', 'file-name'], ['<<HostName>>', 'host-name'],
    ['<<UserName>>', 'user-name'], ['<<||>>', 'user-name'], ['{{PageNumber}}', 'page-number'],
    ['<<$$Var>>', 'variable'], ['<<$local>>', 'variable'],
  ];
  for (const [tok, kind] of cases) {
    const got = parseMergeSymbols(`x ${tok} y`);
    report.check('SYMBOL-PARSE', `${tok} -> ${kind}`, got.length === 1 && got[0].kind === kind && got[0].token === tok, { got });
  }
  const v = parseMergeSymbols('<<$$Count[2]>>')[0];
  report.check('SYMBOL-PARSE', '<<$$Count[2]>> variable name lowercased with prefix, repetition 2', v?.variableName === '$$count' && v?.repetition === 2, { got: v });
  const l = parseMergeSymbols('<<$Local>>')[0];
  report.check('SYMBOL-PARSE', '<<$Local>> variable name $local, no repetition', l?.variableName === '$local' && l?.repetition === undefined, { got: l });
  const fields = parseMergeSymbols('<<Name>> <<Invoice::Total>> <<TO::RecordNumber>> <<Record Number>>');
  report.check('SYMBOL-PARSE', 'merge fields are not symbols', fields.length === 0, { got: fields });
  report.check('SYMBOL-PARSE', 'isMergeSymbolToken: symbols true, fields false',
    isMergeSymbolToken('@@') && isMergeSymbolToken('$$x') && isMergeSymbolToken('FoundCount') && !isMergeSymbolToken('Name') && !isMergeSymbolToken('TO::Field'));
  const order = parseMergeSymbols('<<##>> of <<FoundCount>> <<$$a>>').map((t) => t.kind);
  report.check('SYMBOL-PARSE', 'several symbols in order', J(order) === J(['page-number', 'found-count', 'variable']), { got: order });
}

// ---- SYMBOL-RESOLVE
{
  const ctx = {
    recordNumber: 3, foundCount: 12, totalRecordCount: 40, pageNumber: 2, evaluationTime: '2026-12-15T21:05:09Z',
    accountName: 'alice', privilegeSetName: '[Data Entry Only]', layoutName: 'Invoices', fileName: 'Billing',
    hostName: 'fms.example', userName: 'Alice A', globalVariables: { '$$Greeting': 'hello', '$$count[2]': 'second', '$$count': 'first' },
  };
  const cases = [
    ['<<@@>>', '3'], ['<<RecordNumber>>', '3'], ['<<FoundCount>>', '12'], ['<<TotalRecordCount>>', '40'],
    ['<<##>>', '2'], ['<<PageNumber>>', '2'], ['<<//>>', '12/15/2026'], ['<<CurrentDate>>', '12/15/2026'],
    ['<<::>>', '9:05:09 PM'], ['<<CurrentTime>>', '9:05:09 PM'], ['<<CurrentTimestamp>>', '12/15/2026 9:05:09 PM'],
    ['<<AccountName>>', 'alice'], ['<<PrivilegeSetName>>', '[Data Entry Only]'], ['<<LayoutName>>', 'Invoices'],
    ['<<FileName>>', 'Billing'], ['<<HostName>>', 'fms.example'], ['<<UserName>>', 'Alice A'],
    ['<<$$greeting>>', 'hello'], ['<<$$GREETING>>', 'hello'], ['<<$$count>>', 'first'], ['<<$$count[2]>>', 'second'],
    ['<<foundcount>>', '12'],
  ];
  for (const [tok, want] of cases) {
    const got = resolveMergeSymbols(`[${tok}]`, ctx);
    report.check('SYMBOL-RESOLVE', `${tok} = ${J(want)}`, got === `[${want}]`, { got });
  }
  const mixed = 'Record <<@@>> of <<FoundCount>> for <<Invoice::Customer>> / <<Name>>';
  const got = resolveMergeSymbols(mixed, ctx);
  report.check('SYMBOL-RESOLVE', 'merge fields untouched beside symbols', got === 'Record 3 of 12 for <<Invoice::Customer>> / <<Name>>', { got });
  report.check('SYMBOL-RESOLVE', 'unset $$var -> empty', resolveMergeSymbols('a<<$$missing>>b', ctx) === 'ab');
  const empty = resolveMergeSymbols('<<@@>>|<<FoundCount>>|<<//>>|<<AccountName>>|<<$$x>>', {});
  report.check('SYMBOL-RESOLVE', 'empty context -> every symbol empty', empty === '||||', { got: empty });
}

// ---- in-memory snapshot for object formulas
const T = (v) => ({ t: 'text', v });
const N = (v) => ({ t: 'number', v });
const field = (id, name, type, extra = {}) => ({
  id, name, type, kind: 'normal', repetitions: 1, global: false, stored: true,
  read: { status: 'supported' }, indexed: false, required: false, unique: false, ...extra,
});
const unstored = { kind: 'calculation', stored: false };
const catalog = {
  tables: [
    { id: 1, name: 'Invoice', fields: [
      field(1, 'Name', 'text'), field(2, 'Secret', 'text'), field(3, 'CalcName', 'text', unstored),
      field(4, 'CalcSecret', 'text', unstored), field(5, 'id', 'number'), field(6, 'Long', 'text'),
    ] },
    { id: 2, name: 'Line', fields: [field(1, 'invId', 'number'), field(2, 'Desc', 'text')] },
  ],
  occurrences: [
    { id: 1, name: 'INV', tableId: 1, local: true },
    { id: 2, name: 'INV2', tableId: 1, local: true },
    { id: 3, name: 'LINE', tableId: 2, local: true },
  ],
  relationships: [{ id: 10, leftOccurrenceId: 1, rightOccurrenceId: 3, predicates: [{ leftFieldId: 5, rightFieldId: 1, operator: '=' }], navigable: true }],
  dateOrder: 'MDY',
};
const defs = new Map([[1, new Map([
  [3, { calculation: { text: 'INV2::Name & "!"', contextOccurrenceId: 2 } }],
  [4, { calculation: { text: 'INV2::Secret', contextOccurrenceId: 2 } }],
])]]);
const invoice = { id: 1, modId: 0, values: new Map([[1, [T('Acme')]], [2, [T('TOPSECRET')]], [5, [N('7')]], [6, [T('x'.repeat(3000))]]]) };
const lines = [
  { id: 1, modId: 0, values: new Map([[1, [N('7')]], [2, [T('HIDDENLINE')]]]) },
  { id: 2, modId: 0, values: new Map([[1, [N('7')]], [2, [T('visible line')]]]) },
];
const snapshot = {
  database: 'eval',
  catalog: () => catalog,
  presentation: () => ({ relationships: new Map([[10, { id: 10, left: 1, right: 3, operators: ['='], capability: { status: 'supported' } }]]) }),
  fieldDefinitions: () => defs,
  savedGlobals: () => new Map(),
  scan: (tableId) => (tableId === 1 ? [invoice] : tableId === 2 ? lines : []),
  scanText: () => [],
};
const resolver = new Resolver(snapshot);
const host = { accountName: 'alice', accountPrivilegeSetName: '[Data Entry Only]', windowMode: 0 };
const run = (formulas, over = {}) => evaluateObjectExtras({
  resolver, occurrenceId: 1, record: invoice, formulas, host, evaluationTime: '2026-12-15T21:05:09Z',
  cancel: CANCEL, budget: { visits: 1e6 }, steps: { left: 1e6 },
  variables: new Map([['$$greeting', T('hi')]]),
  isTableAllowed: () => true,
  isFieldAllowed: (t, f) => !(t === 1 && f === 2),
  ...over,
});
const outputs = [];
const keep = (r) => (outputs.push(r), r);

// ---- EXTRAS-EVAL
{
  const r = keep(run({ tooltip: '"Customer name"', placeholder: 'Name', buttonLabel: 'Left ( Name ; 2 ) & " " & $$greeting & " " & Get ( AccountName )' }));
  report.check('EXTRAS-EVAL', 'literal tooltip', r.tooltip === 'Customer name', { got: r });
  report.check('EXTRAS-EVAL', 'field placeholder', r.placeholder === 'Acme', { got: r });
  report.check('EXTRAS-EVAL', 'button label with Left, $$var and Get ( AccountName )', r.buttonLabel === 'Ac hi alice', { got: r });
  const n = keep(run({ tooltip: 'CalcName' }));
  report.check('EXTRAS-EVAL', 'nested unstored calc authorized and evaluated in its contextOccurrenceId (INV2)', n.tooltip === 'Acme!', { got: n });
  const rel = keep(run({ tooltip: 'LINE::Desc' }));
  report.check('EXTRAS-EVAL', 'related field without a record view filter reads the first related record', rel.tooltip === 'HIDDENLINE', { got: rel });
  const none = keep(run({}));
  report.check('EXTRAS-EVAL', 'no formulas -> no extras', J(none) === '{}', { got: none });
}

// ---- EXTRAS-DENY
{
  const d = keep(run({ tooltip: 'Secret', placeholder: 'Name' }));
  report.check('EXTRAS-DENY', 'no-access field directly: tooltip omitted, placeholder kept', !('tooltip' in d) && d.placeholder === 'Acme', { got: d });
  const nd = keep(run({ tooltip: 'CalcSecret', buttonLabel: '"Go " & CalcSecret' }));
  report.check('EXTRAS-DENY', 'no-access field through a nested calculation: omitted', J(nd) === '{}', { got: nd });
  const td = keep(run({ tooltip: 'LINE::Desc', placeholder: 'Name' }, { isTableAllowed: (t) => t !== 2 }));
  report.check('EXTRAS-DENY', 'related table denied: omitted', !('tooltip' in td) && td.placeholder === 'Acme', { got: td });
  const rv = keep(run({ tooltip: 'LINE::Desc' }, { isRecordAllowed: (t, rec) => !(t === 2 && rec.id === 1) }));
  report.check('EXTRAS-DENY', 'record view filter hides the protected related record', rv.tooltip === 'visible line', { got: rv });
  const self = keep(run({ tooltip: '"x"' }, { isRecordAllowed: (t) => t !== 1 }));
  report.check('EXTRAS-DENY', 'context record not viewable: nothing evaluated', J(self) === '{}', { got: self });
}

// ---- EXTRAS-REFUSAL
{
  const u = keep(run({ tooltip: 'Foo ( Name )', placeholder: '1 / 0', buttonLabel: 'Get ( LayoutName )' }));
  report.check('EXTRAS-REFUSAL', 'unsupported function, division by zero, unavailable Get: all omitted', J(u) === '{}', { got: u });
  const leaked = outputs.flatMap((o) => Object.values(o)).filter((v) => /TOPSECRET|Secret|Foo \(|INV2::|LINE::|\$\$greeting|Get \(/.test(v));
  report.check('EXTRAS-REFUSAL', 'no output carries a protected value or formula text', leaked.length === 0, { leaked });
}

// ---- EXTRAS-TRUNCATE
{
  const t = keep(run({ tooltip: 'Long' }));
  const cps = Array.from(t.tooltip ?? '');
  report.check('EXTRAS-TRUNCATE', `3000 chars -> ${MAX_EXTRA_TEXT} code points ending in '…'`, cps.length === MAX_EXTRA_TEXT && cps.at(-1) === '…' && cps.slice(0, -1).every((c) => c === 'x'), { length: cps.length });
  const s = keep(run({ tooltip: 'Left ( Long ; 2048 )' }));
  report.check('EXTRAS-TRUNCATE', 'exactly 2048 chars kept whole', s.tooltip?.length === 2048 && !s.tooltip.endsWith('…'), { length: s.tooltip?.length });
}

const summary = report.summary();
writeFileSync(join(outDir, 'report.json'), JSON.stringify(summary, null, 1), { mode: 0o600 });
for (const [s, v] of Object.entries(summary.scenarios)) console.log(`${v.result.padEnd(6)} ${s}  (${v.PASS} pass, ${v.FAIL} fail, ${v['NOT ASSESSED']} n/a)`);
for (const c of summary.checks.filter((c) => c.result === 'FAIL')) console.log('FAIL', c.scenario, c.check, JSON.stringify(c).slice(0, 600));
console.log(`report: ${join(outDir, 'report.json')}`);
process.exit(report.failed ? 1 : 0);
