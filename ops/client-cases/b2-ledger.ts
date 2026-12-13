// C1b B2 coverage overlay: the frozen B0 ledger (evidence/client-function-coverage.json) is NOT modified. This script
// re-binds every evaluated B0 site with the current evaluator binder (src/calc/capabilities.ts) and merges the
// per-site wire comparisons of a B2 eval run (calc-ledger.json from evals/client/calc-fidelity.mjs and
// summaries-ledger.json from evals/client/summaries.mjs). Run on COPIES of the public inputs:
//   node --no-warnings ops/client-cases/b2-ledger.ts <Charts copy> <Flicks copy> <run dir> <build id> <out.json>
// Every B0 site keeps its place in the denominator and receives exactly one B2 disposition.
import { createHash } from 'node:crypto';
import { openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
const REPO = new URL('../..', import.meta.url).pathname;
const { Snapshot } = await import(REPO + 'src/native/snapshot.ts');
const { prepare, FUNCTIONS, GET_PARAMS } = await import(REPO + 'src/calc/capabilities.ts');

const [chartsPath, flicksPath, runDir, build, outPath] = process.argv.slice(2);
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const b0 = JSON.parse(readFileSync(REPO + 'evidence/client-function-coverage.json', 'utf8'));
const files: Record<string, string> = { Charts: chartsPath, Flicks: flicksPath };
const snaps: Record<string, any> = {};
for (const [name, p] of Object.entries(files)) {
  if (sha(readFileSync(p)) !== b0.provenance.inputs[name]) throw new Error(`${name} copy does not match the frozen input hash`);
  snaps[name] = new Snapshot(name, openSync(p, 'r'), { seq: 1, size: statSync(p).size } as any);
}

// Same evaluated roles and role refusals as ops/client-cases/c1b-inventory.ts (B0).
const EVALUATED = new Set(['stored-result', 'unstored-evaluated', 'global-saved', 'hide', 'conditional-format', 'tooltip', 'placeholder', 'portal-filter', 'button-label', 'button-active-segment', 'chart']);
// Named limitations frozen by B0 (evidence/client-c1b-cases.json B2.namedLimitations): context cannot be reproduced.
const CONTEXT_UNREPRODUCIBLE: Record<string, string> = {
  'Flicks:stored-result:136/49': 'container attribute: container size cannot be guessed',
  'Flicks:stored-result:178/24': 'Get ( AccountName ) stored historically',
};
// Which packet compares a supported site that B2 does not compare over the wire.
const OWNER: Record<string, string> = { hide: 'B3', 'conditional-format': 'B3', tooltip: 'B3', placeholder: 'B3', chart: 'B6', 'stored-result': 'B5', 'tab-label': 'B1/B4' };

const wire = new Map<string, any[]>();
for (const f of ['calc-ledger.json', 'summaries-ledger.json']) {
  for (const e of JSON.parse(readFileSync(`${runDir}/${f}`, 'utf8'))) wire.set(e.siteId, [...(wire.get(e.siteId) ?? []), e]);
}
// C1b B5/B5b: stored-calculation ledger of the evaluate route (when the run produced one). Stored fields become one
// entry per frozen sample (and the full table when evaluated); unstored probes are grouped per site.
import { existsSync } from 'node:fs';
const storedPath = `${runDir}/stored-calc-ledger.json`;
const disclosures = new Map<string, string>();
if (existsSync(storedPath)) {
  const probes = new Map<string, any[]>();
  for (const e of JSON.parse(readFileSync(storedPath, 'utf8'))) {
    if (e.probe) { probes.set(e.siteId, [...(probes.get(e.siteId) ?? []), e]); continue; }
    if (e.disclosure) disclosures.set(e.siteId, e.disclosure);
    if (e.classification === 'excluded') continue;
    const sample = { context: `evaluate route (${e.evaluationDatabase}), frozen development + held-out records`, records: e.rows.length, matched: e.matched, mismatched: e.mismatch, unsupported: e.unsupported, bySet: e.bySet };
    const entries = [sample, ...(e.fullSet ? [{ context: `evaluate route (${e.evaluationDatabase}), all records`, records: e.fullSet.records, matched: e.fullSet.matched, mismatched: e.fullSet.mismatch, unsupported: e.fullSet.unsupported, unsupportedReasons: e.fullSet.unsupportedReasons }] : [])];
    wire.set(e.siteId, [...(wire.get(e.siteId) ?? []), ...entries]);
  }
  for (const [siteId, rows] of probes) {
    const refusal = rows[0].expected?.refusal;
    wire.set(siteId, [...(wire.get(siteId) ?? []), { context: 'evaluate route probe (no layout shows this field)', records: rows.length, matched: rows.filter((r) => r.status !== 'mismatch').length, mismatched: rows.filter((r) => r.status === 'mismatch').length, ...(refusal ? { expected: { reason: refusal } } : {}) }]);
  }
}
const runSummaries = Object.fromEntries(['calc-fidelity', 'summaries'].map((n) => [n, JSON.parse(readFileSync(`${runDir}/${n}-summary.json`, 'utf8')).scenarios]));

const sites = b0.sites.map((s: any) => {
  let status = s.status, reason = s.reason;
  const reboundable = EVALUATED.has(s.role) && s.decoded && s.text !== undefined && s.contextOccurrenceId !== null && s.contextOccurrenceId !== undefined && s.usage?.parse === 'ok';
  if (reboundable && s.status !== 'unknown') {
    const p = prepare(snaps[s.file], s.text, s.contextOccurrenceId);
    status = p.status === 'supported' ? 'supported' : 'refused';
    reason = p.status === 'supported' ? undefined : p.reason;
  }
  const w = wire.get(s.siteId) ?? [];
  let disposition: string;
  const evidence: Record<string, unknown> = {};
  if (CONTEXT_UNREPRODUCIBLE[s.siteId]) { disposition = 'context-unreproducible'; evidence.why = CONTEXT_UNREPRODUCIBLE[s.siteId]; }
  else if (status === 'unknown') disposition = 'unknown';
  else if (status === 'refused') disposition = 'refused';
  else if (w.some((e) => e.matched !== undefined || e.mismatches !== undefined)) {
    const compared = w.filter((e) => e.matched !== undefined || e.mismatches !== undefined);
    const mism = compared.reduce((a, e) => a + (e.mismatched ?? e.mismatches ?? 0), 0);
    if (disclosures.has(s.siteId)) evidence.disclosure = disclosures.get(s.siteId);
    const valueContexts = compared.filter((e) => e.expected === undefined || e.expected.value !== undefined).length;
    disposition = mism ? 'mismatched' : valueContexts ? 'matched' : 'refusal-confirmed';
    evidence.contexts = compared.map((e) => ({ context: e.context, records: e.records, mismatched: e.mismatched ?? e.mismatches ?? 0, ...(e.unsupported !== undefined ? { matched: e.matched, unsupported: e.unsupported } : {}), ...(e.bySet ? { bySet: e.bySet } : {}), ...(e.unsupportedReasons ? { unsupportedReasons: e.unsupportedReasons } : {}), ...(e.expected ? { expected: e.expected } : {}), ...(e.heldOut ? { heldOut: e.heldOut } : {}) }));
  } else {
    disposition = 'not-compared';
    evidence.owner = OWNER[s.role] ?? 'B5 (no layout shows this field; needs the inspect/calculation route)';
    const contract = w.find((e) => e.contractAgreement !== undefined);
    if (contract) evidence.precisionContract = { inContract: contract.records, agree: contract.contractAgreement, mismatch: contract.contractMismatch, outsideContract: contract.outsideContract, source: 'FileMaker-persisted stored results' };
  }
  return { siteId: s.siteId, role: s.role, b0Status: s.status, b2Status: status, ...(reason ? { b2Reason: reason } : {}), disposition, ...(Object.keys(evidence).length ? { evidence } : {}) };
});
const bySite = new Map(sites.map((s: any) => [s.siteId, s]));

const count = (list: any[], k: string, v: string) => list.filter((x) => x[k] === v).length;
const ledger = b0.ledger.map((row: any) => {
  const rs = row.siteIdList.map((id: string) => bySite.get(id)).filter(Boolean);
  const name = String(row.function);
  const getParam = /^Get\((\w+)\)$/.exec(name)?.[1];
  const implemented = row.kind === 'function' ? FUNCTIONS.has(name) : row.kind === 'get' ? GET_PARAMS.has(getParam ?? '') : row.implemented;
  return {
    function: row.function, kind: row.kind, context: row.context, implemented, sites: row.sites,
    supportedSites: count(rs, 'b2Status', 'supported'), refusedSites: count(rs, 'b2Status', 'refused'), unknownSites: count(rs, 'b2Status', 'unknown'),
    matched: count(rs, 'disposition', 'matched'), mismatched: count(rs, 'disposition', 'mismatched'), refusalConfirmed: count(rs, 'disposition', 'refusal-confirmed'),
    unsupported: count(rs, 'disposition', 'refused') + count(rs, 'disposition', 'unknown'), contextUnreproducible: count(rs, 'disposition', 'context-unreproducible'),
    notCompared: count(rs, 'disposition', 'not-compared'),
    b0: { supportedSites: row.supportedSites, refusedSites: row.refusedSites, unknownSites: row.unknownSites },
  };
});

const tally = (list: any[]) => ({ sites: list.length, supported: count(list, 'b2Status', 'supported'), refused: count(list, 'b2Status', 'refused'), unknown: count(list, 'b2Status', 'unknown'),
  matched: count(list, 'disposition', 'matched'), mismatched: count(list, 'disposition', 'mismatched'), refusalConfirmed: count(list, 'disposition', 'refusal-confirmed'),
  notCompared: count(list, 'disposition', 'not-compared'), contextUnreproducible: count(list, 'disposition', 'context-unreproducible') });
const used = b0.ledger.filter((r: any) => r.kind !== 'literal');
const usedNames = [...new Set(used.map((r: any) => String(r.function)))] as string[];
const out = {
  schema: 'fm-rebuild/client-coverage-b2/1',
  packet: 'C1b B2 (docs/C1B-PLAN.md §3)',
  overlayOf: 'evidence/client-function-coverage.json (B0, unchanged; denominator kept)',
  build,
  inputs: b0.provenance.inputs,
  provenance: {
    status: 'src/calc/capabilities.ts binder at the build above, applied to the frozen B0 formula text (an implementation statement, not FileMaker behaviour)',
    comparisons: `real-HTTPS eval run ${runDir} (evals/client/calc-fidelity.mjs incl. the B5 evaluate-route ledger, evals/client/summaries.mjs) against values derived independently from native stored text (handoff reader 907e8f9) and frozen B0 formula literals`,
    runResults: runSummaries,
    dispositions: {
      matched: 'supported, and every wire comparison over the found set/rows (including frozen held-out records) equals the independent value',
      'refusal-confirmed': 'supported formula, but every compared context expects and returns the declared explicit refusal',
      mismatched: 'a wire comparison differed',
      'not-compared': 'supported by the binder, not compared over the wire in B2 (owner packet named)',
      refused: 'typed refusal by the binder (per-site reason)',
      unknown: 'not decoded (B0)',
      'context-unreproducible': 'B0 named limitation',
    },
  },
  functionCoverage: {
    usedDistinct: usedNames.length,
    implementedUsed: usedNames.filter((n) => (/^Get\((\w+)\)$/.exec(n) ? GET_PARAMS.has(/^Get\((\w+)\)$/.exec(n)![1]) : n.startsWith('Summary:') ? ['total', 'count', 'average', 'minimum', 'maximum'].includes(n.slice(8)) : FUNCTIONS.has(n))).sort(),
  },
  totals: {
    all: tally(sites), Charts: tally(sites.filter((s: any) => s.siteId.startsWith('Charts:'))), Flicks: tally(sites.filter((s: any) => s.siteId.startsWith('Flicks:'))),
    changedFromB0: sites.filter((s: any) => s.b0Status !== s.b2Status).map((s: any) => ({ siteId: s.siteId, from: s.b0Status, to: s.b2Status, ...(s.b2Reason ? { reason: s.b2Reason } : {}) })),
  },
  ledger,
  sites,
};
writeFileSync(outPath, JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify(out.totals.all), out.totals.changedFromB0.length, 'changed');
