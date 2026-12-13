// C1b B5 offline derivation: every stored and global calculation field in the public files, with its persisted
// results on the frozen development and held-out records, read from immutable COPIES with the handoff engine reader
// (907e8f9, imported read-only) — independent of this repo's service, src/ and vendor/. usage:
//   node --no-warnings ops/client-cases/stored-calcs.ts <Charts copy> <Flicks copy> <out.json>
// Writes evidence/client-stored-calc-cases.json. Exclusions are frozen here, before any comparison.
// Text: the engine reader normalizes stored CR (and CRLF) to LF while decoding (scsu.ts), so raw CR bytes are not
// recoverable through this lineage; `readerText` is the reader's text and `normalizedText` applies CR→LF again
// (identical by construction). The same reader lineage as our vendored reader is NOT an independent decoder oracle.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const ENGINE = '<upstream-reader>/engine/packages/fmp12/src/index.ts';
const { FmpDatabase } = await import(ENGINE);
const REPO = new URL('../..', import.meta.url).pathname;
const [chartsPath, flicksPath, outPath, chartsFmappPath] = process.argv.slice(2);
// B5b: Charts-fmapp (fixtures/originals, evidence/charts-fmapp-manifest.json) hosts the Charts stored calculations under
// a natively design-admitted Admin. Expected values stay those of the frozen public Charts input; the fmapp copy's
// persisted values are checked identical on every record of every Charts stored-calculation table.
const FMAPP_SHA = '52eb70b26c3c35eed05acd92d3b7cd4dda68f7cc82d59eddf47cfe0d96e32806';
// Disclosure carried into the evidence and ledgers (C1b B2 review note).
const STDEV_DISCLOSURE = 'StDev precision contract (src/calc/evaluate.ts stdevContract) was FITTED AFTER SEEING ALL 1060 persisted Congress 31/32 results, held-out records included; record 515 (development side) alone fixes the 21-digit intermediate. Held-out agreement is therefore weak, not independent, validation.';
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const b0 = JSON.parse(readFileSync(REPO + 'evidence/client-function-coverage.json', 'utf8'));
const cases = JSON.parse(readFileSync(REPO + 'evidence/client-c1b-cases.json', 'utf8'));
const b0Sites = new Map(b0.sites.map((s: any) => [s.siteId, s]));

// Frozen before comparison (docs/C1B-PLAN.md §3 B5; evidence/client-c1b-cases.json B2.namedLimitations).
const EXCLUSIONS: Record<string, string> = {
  'Flicks:136/49': 'context-unreproducible: GetContainerAttribute file size of a container; container content is not served, size cannot be guessed',
  'Flicks:178/24': 'context-unreproducible: Get ( AccountName ) stored historically at record creation; the current Admin identity does not reproduce it',
};

/** Index rule frozen by B0: development = first 3 ascending ids; held-out = ids at floor(k*n/6), k=1..5, minus development. */
function choose(ids: number[]): { development: number[]; heldOut: number[] } {
  const development = ids.slice(0, 3);
  const heldOut = [...new Set([1, 2, 3, 4, 5].map((k) => ids[Math.floor((k * ids.length) / 6)]).filter((x) => x !== undefined && !development.includes(x)))];
  return { development, heldOut };
}

const DECIMAL = /^\s*(-)?(\d*)(?:\.(\d*))?\s*$/;
/** Typed persisted value under the field's result type (independent of src/native/values.ts). */
function typed(text: string | undefined, type: string): { type: string; value: string | null } {
  if (text === undefined || text === '') return { type: 'null', value: null };
  if (type === 'number') {
    const m = DECIMAL.exec(text);
    if (!m || (m[2] === '' && (m[3] ?? '') === '')) return { type: 'stored-text', value: text };
    let int = (m[2] || '0').replace(/^0+(?=\d)/, '');
    let frac = (m[3] ?? '').replace(/0+$/, '');
    const body = frac ? `${int}.${frac}` : int;
    return { type: 'number', value: m[1] && /[1-9]/.test(body) ? '-' + body : body };
  }
  if (type === 'text') return { type: 'text', value: text };
  return { type: `${type}-not-compared`, value: text };
}

const fields: any[] = [];
const probes: any[] = [];
const inputs: Record<string, string> = {};
for (const [file, path] of [['Charts', chartsPath], ['Flicks', flicksPath]] as const) {
  inputs[file] = sha(readFileSync(path));
  if (inputs[file] !== b0.provenance.inputs[file]) throw new Error(`${file}: copy hash differs from the frozen input`);
  const db = FmpDatabase.open(path);
  for (const t of db.schema.tables) {
    const calcs = t.fields.filter((f: any) => f.kind === 'calculation' && !f.options?.unstored);
    if (!calcs.length) continue;
    const records = [...db.rawRecords(t.id)].sort((a: any, b: any) => a.id - b.id);
    const ids = records.map((r: any) => r.id);
    const frozen = cases.heldOutRecords.tables[file]?.[String(t.id)];
    const chosen = frozen ? { development: frozen.development, heldOut: frozen.heldOut, source: 'evidence/client-c1b-cases.json heldOutRecords (frozen by B0)' } : { ...choose(ids), source: 'B0 index rule applied here (table not listed by B0)' };
    const globals = calcs.some((f: any) => f.options?.global) ? db.rawGlobals(t.id) : undefined;
    for (const f of calcs) {
      const global = !!f.options?.global;
      const key = `${file}:${t.id}/${f.id}`;
      const siteId = `${file}:${global ? 'global-saved' : 'stored-result'}:${t.id}/${f.id}`;
      const site: any = b0Sites.get(siteId);
      const text: string | undefined = f.calculation;
      const per = (id: number, set: string) => {
        const r = records.find((x: any) => x.id === id);
        const reps: string[] = global ? (globals?.get(f.id) ?? []) : (r?.values.get(f.id) ?? []);
        const readerText = reps[0];
        return {
          recordId: id, set, recordPresent: !!r,
          readerText: readerText ?? null, normalizedText: readerText === undefined ? null : readerText.replace(/\r\n?/g, '\n'),
          repetitionsStored: reps.length,
          expected: typed(readerText, f.type),
        };
      };
      fields.push({
        key, siteId, file, tableId: t.id, table: t.name, fieldId: f.id, field: f.name, resultType: f.type, global,
        repetitions: f.options?.repetitions ?? 1, recordCount: records.length, contextOccurrenceId: f.calculationContextId ?? null,
        formulaSha256: text === undefined ? null : sha(text), formulaDecoded: text !== undefined,
        b0: site ? { status: site.status, reason: site.reason ?? null, formulaSha256: site.formulaSha256 ?? null, xml: site.xml ?? null, digestAgrees: site.formulaSha256 === (text === undefined ? undefined : sha(text)) } : null,
        classification: EXCLUSIONS[key] ? 'excluded' : 'admitted-for-comparison',
        ...(EXCLUSIONS[key] ? { exclusion: EXCLUSIONS[key] } : {}),
        chosenRecords: { source: chosen.source, development: chosen.development, heldOut: chosen.heldOut },
        results: [...chosen.development.map((id: number) => per(id, 'development')), ...chosen.heldOut.map((id: number) => per(id, 'held-out'))],
        ...(file === 'Charts' && !global ? { evaluationDatabase: 'Charts-fmapp', fullSet: records.map((r: any) => ({ recordId: r.id, readerText: r.values.get(f.id)?.[0] ?? null, expected: typed(r.values.get(f.id)?.[0], f.type) })) } : {}),
        ...(/StDev/.test(text ?? '') ? { disclosure: STDEV_DISCLOSURE } : {}),
      });
    }
  }
  if (file === 'Flicks') probes.push(...unstoredProbes(db));
  db.close();
}

/**
 * Unstored B2 targets that no public layout shows, evaluated through the same route (no persisted value exists, so
 * expected values are derived here from saved globals and stored fields under the declared B2 rules):
 * List = non-empty values joined by CR (¶); FOCUS::x_rep[index] = saved global repetition `index` (empty beyond the
 * stored repetitions); Get ( RecordNumber / FoundCount ) without a found set = refusal get-requires-found-set-context.
 */
function unstoredProbes(db: any): any[] {
  const out: any[] = [];
  const focus = db.table('FOCUS'), lib = db.table('LIBRARY_CODE'), mgr = db.table('MOVIE_GLOBAL_RATING');
  const g = db.rawGlobals(focus.id);
  const fid = (t: any, n: string) => t.fields.find((f: any) => f.name === n).id;
  const pick = (t: any) => { const ids = [...db.rawRecords(t.id)].map((r: any) => r.id).sort((a: number, b: number) => a - b); const fr = cases.heldOutRecords.tables.Flicks[String(t.id)]; return fr ? [...fr.development, ...fr.heldOut] : ids.slice(0, 3); };
  const list = ['g_Pair_movieA', 'g_Pair_movieB', 'g_Pair_genreID'].map((n) => g.get(fid(focus, n))?.[0] ?? '').filter((x: string) => x !== '').join('\r'); // FileMaker List separator ¶ = CR
  for (const id of pick(focus)) out.push({ siteId: `Flicks:unstored-evaluated:${focus.id}/99`, tableId: focus.id, fieldId: 99, recordId: id, expected: list ? { type: 'text', value: list } : { type: 'null', value: null }, rule: 'List of three saved globals' });
  const recs = new Map([...db.rawRecords(lib.id)].map((r: any) => [r.id, r]));
  const reps: Record<number, string> = { 38: '••code_rep', 39: '••code_file_name_rep', 40: '••code_include_rep', 41: '••code_link_rep', 42: '••code_path_rep' };
  for (const [f, gname] of Object.entries(reps)) for (const id of pick(lib)) {
    const idx = (recs.get(id) as any)?.values.get(fid(lib, 'index'))?.[0] ?? '';
    const v = /^\d+$/.test(idx) ? (g.get(fid(focus, gname))?.[Number(idx) - 1] ?? '') : undefined;
    out.push({ siteId: `Flicks:unstored-evaluated:${lib.id}/${f}`, tableId: lib.id, fieldId: Number(f), recordId: id, index: idx, expected: v === undefined ? { refusal: 'repetition-index' } : v === '' ? { type: 'null', value: null } : { type: 'text', value: v }, rule: 'saved global repetition at LIBRARY_CODE::index' });
  }
  for (const f of [24, 25]) for (const id of pick(mgr)) out.push({ siteId: `Flicks:unstored-evaluated:${mgr.id}/${f}`, tableId: mgr.id, fieldId: f, recordId: id, expected: { refusal: 'get-requires-found-set-context' }, rule: 'no found set in a record-bound evaluation' });
  return out;
}

const out = {
  schema: 'fm-rebuild/client-stored-calc-cases/1',
  packet: 'C1b B5 (docs/C1B-PLAN.md §3)',
  derivation: 'ops/client-cases/stored-calcs.ts on copies; handoff engine reader 907e8f9 (same reader lineage as vendor/fmp12-reader: not an independent decoder oracle); no service, src/ or vendor/ code',
  inputs,
  chartsFmapp: fmappCheck(),
  textRule: 'readerText is the engine reader output (stored CR already normalized to LF by its SCSU decoder; raw CR bytes not recoverable in this lineage); normalizedText = readerText with CR/CRLF -> LF',
  typedRule: 'number: decimal text canonicalized (leading "." -> "0.", trailing fractional zeros and leading zeros removed); non-decimal text in a number result (FileMaker "?") is stored-text; empty is null; text as stored; other result types are not compared',
  exclusionsFrozen: EXCLUSIONS,
  comparisonStatuses: ['matched', 'mismatch', 'unsupported', 'context-unreproducible'],
  inventory: {
    storedCalculationFields: fields.filter((f) => !f.global).length,
    globalCalculationFields: fields.filter((f) => f.global).length,
    zeroRecordFields: fields.filter((f) => f.recordCount === 0).map((f) => f.key),
  },
  fields,
  unstoredProbes: probes,
};
writeFileSync(outPath, JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify(out.inventory), fields.map((f) => `${f.key}:${f.classification}`).join(' '));

/** Charts-fmapp copy: hash and per-record identity of every Charts stored calculation and its inputs. */
function fmappCheck() {
  if (!chartsFmappPath) throw new Error('Charts-fmapp copy path (4th argument) is required');
  const h = sha(readFileSync(chartsFmappPath));
  if (h !== FMAPP_SHA) throw new Error('Charts-fmapp copy hash differs from evidence/charts-fmapp-manifest.json');
  const a = FmpDatabase.open(chartsPath), b = FmpDatabase.open(chartsFmappPath);
  let compared = 0;
  const differences: any[] = [];
  for (const t of a.schema.tables) {
    if (!t.fields.some((f: any) => f.kind === 'calculation' && !f.options?.unstored && !f.options?.global)) continue;
    const other = new Map([...b.rawRecords(t.id)].map((r: any) => [r.id, r]));
    for (const r of a.rawRecords(t.id)) {
      const o: any = other.get(r.id);
      for (const f of t.fields) {
        compared++;
        if (JSON.stringify(r.values.get(f.id) ?? []) !== JSON.stringify(o?.values.get(f.id) ?? [])) differences.push({ tableId: t.id, recordId: r.id, fieldId: f.id });
      }
      other.delete(r.id);
    }
    for (const id of other.keys()) differences.push({ tableId: t.id, recordId: id, extraInFmapp: true });
  }
  a.close(); b.close();
  if (differences.length) throw new Error(`Charts-fmapp stored values differ: ${JSON.stringify(differences.slice(0, 5))}`);
  return { database: 'Charts-fmapp', sha256: h, manifest: 'evidence/charts-fmapp-manifest.json', scope: 'stored-calculation fidelity only', storedValuesIdenticalToCharts: true, fieldValuesCompared: compared };
}
