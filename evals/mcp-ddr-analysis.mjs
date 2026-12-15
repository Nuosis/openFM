#!/usr/bin/env node
// Stream B1 offline eval: fm2web-equivalent DDR export (src/read/solution-ddr.ts exportSolutionDdr) and 10-scope
// solution analysis (src/read/solution-analysis.ts analyzeSolution) over fixtures/inputs/Flicks.fmp12,
// fixtures/inputs/Charts.fmp12 and fixtures/originals/PortalSec-schema.fmp12.
//
// Proves, per fixture:
//   - every DDR domain is present and its counts match the reader's Schema (tables, fields, TOs, relationships,
//     scripts + steps, layouts, value lists, custom functions, menus, menu sets, themes, data sources, accounts,
//     privilege sets, extended privileges);
//   - domain filtering, includeScriptSteps / includeLayoutObjects, and unknown-domain rejection;
//   - all 10 analysis scopes report (byScope keys), the fm2web finding types are covered across the fixtures,
//     brokenReferences equals verifyDesignState, call-graph edges are well formed, the Anchor-Buoy audit partitions
//     every table occurrence exactly once, scope filtering, unknown-scope rejection, and byte-identical determinism;
//   - Anchor-Buoy detection on a schema copy with planted redundant relationships (circular / spiderweb findings);
//   - redaction: no account sign-in material (k6 hex, its salt and key slices, base64 of k6) and no 62-hex verifier
//     shape anywhere in the serialized DDR or analysis; then, on a PortalSec-schema candidate written through the real
//     design writers with a canary account password and canary Re-Login / Reset Account Password / Change Password /
//     Add Account / Configure AI Account formulas (positive control: the reader decodes them from the candidate),
//     none of the canary text appears in either serialized result while the whitelisted account description does.
//
// Usage: node --no-warnings evals/mcp-ddr-analysis.mjs [--out <dir>]
// Exit code 0 when every check passes.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FmpDatabase, bufferSource, buildTree } from '../vendor/fmp12-reader/src/index.ts';
import { metadataTree, readSchema } from '../vendor/fmp12-reader/src/schema.ts';
import { buildCatalog } from '../src/native/catalog.ts';
import { Presentation } from '../src/native/layouts.ts';
import { planDesignTransaction } from '../src/native/design-write.ts';
import { verifyDesignState } from '../src/native/design-verify.ts';
import { exportSolutionDdr, SOLUTION_DDR_DOMAINS } from '../src/read/solution-ddr.ts';
import { analyzeSolution, ANALYSIS_SCOPES, FM2WEB_FINDING_TYPE } from '../src/read/solution-analysis.ts';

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
function attempt(name, fn) {
  try {
    return fn();
  } catch (err) {
    check(`${name} (threw)`, false, err instanceof Error ? `${err.message}\n${err.stack?.split('\n').slice(1, 4).join('\n')}` : String(err));
    return undefined;
  }
}

const fixture = (rel) => readFileSync(join(REPO, rel));
const open = (buf) => {
  const db = new FmpDatabase(bufferSource(buf));
  return { db, root: metadataTree(db.file), schema: db.schema };
};

/** Every value of a key anywhere in a JSON tree. */
function keysWithText(node, names, path = '$', out = []) {
  if (Array.isArray(node)) node.forEach((v, i) => keysWithText(v, names, `${path}[${i}]`, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (names.has(k.toLowerCase()) && (typeof v === 'string' || (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length))) out.push(`${path}.${k}`);
      keysWithText(v, names, `${path}.${k}`, out);
    }
  }
  return out;
}
const SECRET_KEY_NAMES = new Set(['password', 'oldpassword', 'newpassword', 'apikey', 'passwordverifier', 'verifier', 'salt', 'hash', 'secret', 'token', 'k6']);

/** Every fragment of account sign-in material that must never appear in output. */
function secretNeedles(schema, root) {
  const needles = [];
  for (const a of schema.accounts ?? []) {
    const hex = a.passwordVerifier;
    if (hex) {
      needles.push(hex, hex.toUpperCase(), hex.slice(2, 22), hex.slice(22, 62));
      needles.push(Buffer.from(hex, 'hex').toString('base64'));
    }
    const raw = root.child(23, 1, 5, a.id)?.kv.get(6);
    if (raw?.length) {
      const h = Buffer.from(raw).toString('hex');
      needles.push(h, Buffer.from(raw).toString('base64'));
    }
  }
  return [...new Set(needles.filter((n) => n && n.length >= 16))];
}

function leakChecks(label, text, needles, parsed) {
  const hits = needles.filter((n) => text.includes(n));
  check(`${label}: no account sign-in material (${needles.length} needle(s)) in serialized output`, hits.length === 0, hits.slice(0, 2).map((h) => h.slice(0, 12)).join(', '));
  const shape = text.match(/(?<![0-9a-f])01[0-9a-f]{60}(?![0-9a-f])/i);
  check(`${label}: no 62-hex verifier-shaped string`, !shape, shape?.[0]?.slice(0, 12));
  const keys = keysWithText(parsed, SECRET_KEY_NAMES);
  check(`${label}: no secret-named keys with text values`, keys.length === 0, keys.slice(0, 3).join(', '));
}

const FIXTURES = ['fixtures/inputs/Flicks.fmp12', 'fixtures/inputs/Charts.fmp12', 'fixtures/originals/PortalSec-schema.fmp12'];
const findingTypesSeen = new Set();
const scopesWithFindings = new Set();
const summaryOut = {};

for (const rel of FIXTURES) {
  const L = rel.split('/').pop();
  const { root, schema } = open(fixture(rel));

  // ---------------------------------------------------------------------------------------------------------------
  // DDR export
  // ---------------------------------------------------------------------------------------------------------------
  const ddr = attempt(`${L} exportSolutionDdr`, () => exportSolutionDdr(root, schema));
  if (ddr) {
    const text = JSON.stringify(ddr);
    const again = JSON.stringify(exportSolutionDdr(root, schema));
    check(`${L} DDR: deterministic (byte-identical re-export)`, text === again);
    check(`${L} DDR: all ${SOLUTION_DDR_DOMAINS.length} domains present`, SOLUTION_DDR_DOMAINS.every((d) => ddr[d] !== undefined && ddr[d] !== null) && ddr.domains.length === SOLUTION_DDR_DOMAINS.length, SOLUTION_DDR_DOMAINS.filter((d) => ddr[d] === undefined || ddr[d] === null).join(','));
    const fieldCount = schema.tables.reduce((n, t) => n + t.fields.length, 0);
    check(`${L} DDR schema: ${schema.tables.length} tables / ${fieldCount} fields`, ddr.schema.tables.length === schema.tables.length && ddr.schema.tables.reduce((n, t) => n + t.fields.length, 0) === fieldCount);
    const calc = schema.tables.flatMap((t) => t.fields).find((f) => f.kind === 'calculation' && f.calculation);
    if (calc) {
      const out = ddr.schema.tables.flatMap((t) => t.fields).find((f) => f.id === calc.id && f.name === calc.name);
      check(`${L} DDR schema: calculation formula + context carried (${calc.name})`, out?.calculation?.formula === calc.calculation && out.calculation.contextOccurrenceId === calc.calculationContextId && typeof out.stored === 'boolean' && typeof out.global === 'boolean');
    }
    check(`${L} DDR relationshipGraph: ${schema.tableOccurrences.length} TOs / ${schema.relationships.length} relationships`, ddr.relationshipGraph.tableOccurrences.length === schema.tableOccurrences.length && ddr.relationshipGraph.relationships.length === schema.relationships.length);
    const withGraph = ddr.relationshipGraph.tableOccurrences.filter((o) => o.bounds && typeof o.bounds.x === 'number' && typeof o.bounds.w === 'number');
    check(`${L} DDR relationshipGraph: TO bounds carried where the reader has them`, withGraph.length === schema.tableOccurrences.filter((o) => o.graph).length, `${withGraph.length}`);
    check(`${L} DDR relationshipGraph: predicates with operators`, ddr.relationshipGraph.relationships.every((r, i) => Array.isArray(r.predicates) && r.predicates.every((p) => typeof p.operator === 'string')) && ddr.relationshipGraph.relationships.every((r) => typeof r.leftCreate === 'boolean' && typeof r.rightDelete === 'boolean'));
    const steps = schema.scripts.reduce((n, s) => n + s.steps.length, 0);
    check(`${L} DDR scripts: ${schema.scripts.length} scripts / ${steps} steps`, ddr.scripts.scripts.length === schema.scripts.length && ddr.scripts.scripts.reduce((n, s) => n + s.steps.length, 0) === steps && ddr.scripts.scripts.every((s) => s.stepCount === s.steps.length && Array.isArray(s.folderPath) && Array.isArray(s.callsScripts) && Array.isArray(s.referencesLayouts) && Array.isArray(s.referencesFields)));
    const performs = schema.scripts.flatMap((s) => s.steps.filter((x) => x.stepId === 1 && x.params?.script?.id > 0 && !x.params.script.file).map((x) => [s.id, x.params.script.id]));
    const extracted = ddr.scripts.scripts.flatMap((s) => s.callsScripts.filter((c) => !c.dynamic && !c.externalFile && c.stepName === 'Perform Script').map((c) => [s.id, c.scriptId]));
    check(`${L} DDR scripts: callsScripts covers every Perform Script (${performs.length})`, performs.length === extracted.length && performs.every(([a, b], i) => extracted[i][0] === a && extracted[i][1] === b));
    check(`${L} DDR scripts: steps carry index/stepId/name/enabled`, ddr.scripts.scripts.every((s) => s.steps.every((x, i) => x.index === i + 1 && typeof x.stepId === 'number' && typeof x.name === 'string' && typeof x.enabled === 'boolean')));
    check(`${L} DDR layouts: ${schema.layouts.length} layouts`, ddr.layouts.layouts.length === schema.layouts.length && ddr.layouts.layouts.every((l) => typeof l.objectCount === 'number'));
    const decoded = ddr.layouts.layouts.filter((l) => l.decoded);
    check(`${L} DDR layouts: designs decoded with parts and objects`, !ddr.layouts.decodeError && decoded.length > 0 && decoded.every((l) => Array.isArray(l.parts) && Array.isArray(l.objects)), ddr.layouts.decodeError ?? `${decoded.length}`);
    check(`${L} DDR valueLists / customFunctions / dataSources`, ddr.valueLists.length === schema.valueLists.length && ddr.customFunctions.length === (schema.customFunctions ?? []).length && ddr.dataSources.length === (schema.dataSources ?? []).length && ddr.valueLists.every((v) => ['custom', 'field', 'external'].includes(v.kind)));
    check(`${L} DDR menus / menu sets / themes / container dirs / file options`, ddr.customMenus.length === (schema.customMenus ?? []).length && ddr.customMenuSets.length === (schema.customMenuSets ?? []).length && ddr.themes.length === (schema.themes ?? []).length && Array.isArray(ddr.containerDirectories) && typeof ddr.fileOptions === 'object');
    const sec = ddr.security;
    check(`${L} DDR security: ${(schema.accounts ?? []).length} accounts / ${(schema.privilegeSets ?? []).length} sets / ${(schema.extendedPrivileges ?? []).length} extended`, sec.accounts.length === (schema.accounts ?? []).length && sec.privilegeSets.length === (schema.privilegeSets ?? []).length && sec.extendedPrivileges.length === (schema.extendedPrivileges ?? []).length);
    const ACCOUNT_KEYS = ['active', 'description', 'hasPassword', 'id', 'name', 'privilegeSet', 'privilegeSetId', 'type', 'undecoded'];
    check(`${L} DDR security: accounts carry only whitelisted keys`, sec.accounts.every((a) => Object.keys(a).sort().join() === ACCOUNT_KEYS.join()), JSON.stringify(sec.accounts[0] ? Object.keys(sec.accounts[0]) : []));
    check(`${L} DDR security: extended privileges list keyword + privilegeSetIds`, sec.extendedPrivileges.every((e) => typeof e.keyword === 'string' && Array.isArray(e.privilegeSetIds)));
    leakChecks(`${L} DDR`, text, secretNeedles(schema, root), ddr);
    if (outDir) writeFileSync(join(outDir, `${L}.ddr.json`), text);

    // Domain filtering
    const only = attempt(`${L} DDR domains filter`, () => exportSolutionDdr(root, schema, { domains: ['scripts', 'security'] }));
    if (only) check(`${L} DDR domains filter: only scripts + security`, only.domains.join() === 'scripts,security' && only.scripts && only.security && SOLUTION_DDR_DOMAINS.filter((d) => d !== 'scripts' && d !== 'security').every((d) => only[d] === undefined));
    const lean = attempt(`${L} DDR lean`, () => exportSolutionDdr(root, schema, { domains: ['scripts', 'layouts'], includeScriptSteps: false, includeLayoutObjects: false }));
    if (lean) check(`${L} DDR includeScriptSteps/includeLayoutObjects=false keep references and counts`, lean.scripts.scripts.every((s) => s.steps === undefined && Array.isArray(s.callsScripts) && typeof s.stepCount === 'number') && lean.layouts.layouts.every((l) => l.objects === undefined && typeof l.objectCount === 'number'));
    let threw = false;
    try { exportSolutionDdr(root, schema, { domains: ['nope'] }); } catch { threw = true; }
    check(`${L} DDR unknown domain rejected`, threw);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Analysis
  // ---------------------------------------------------------------------------------------------------------------
  const an = attempt(`${L} analyzeSolution`, () => analyzeSolution(root, schema));
  if (an) {
    const text = JSON.stringify(an);
    check(`${L} analysis: deterministic (byte-identical re-run)`, text === JSON.stringify(analyzeSolution(root, schema)));
    check(`${L} analysis: result shape`, ['summary', 'counts', 'brokenReferences', 'findings', 'callGraph', 'featureFlows', 'anchorBuoyAudit'].every((k) => k in an));
    check(`${L} analysis: all 10 scopes reported`, ANALYSIS_SCOPES.length === 10 && ANALYSIS_SCOPES.every((s) => s in an.counts.byScope), Object.keys(an.counts.byScope).join(','));
    for (const f of an.findings) { findingTypesSeen.add(f.findingType); scopesWithFindings.add(f.scope); }
    check(`${L} analysis: findings well formed and typed per fm2web`, an.findings.every((f) => f.id && ANALYSIS_SCOPES.includes(f.scope) && f.findingType === FM2WEB_FINDING_TYPE[f.scope] && ['info', 'warning', 'error'].includes(f.severity) && f.confidence > 0 && f.confidence <= 1));
    check(`${L} analysis: finding ids unique`, new Set(an.findings.map((f) => f.id)).size === an.findings.length);
    const overviews = ['schema_quality', 'script_call_graph', 'layouts', 'security', 'workflow_candidates'].filter((s) => !an.findings.some((f) => f.scope === s && f.code === 'overview'));
    check(`${L} analysis: fm2web overview findings present`, overviews.length === 0, overviews.join(','));
    const v = verifyDesignState(root, schema);
    check(`${L} analysis: brokenReferences equals verifyDesignState`, an.brokenReferences.issueCount === v.issueCount && an.brokenReferences.ok === v.ok && JSON.stringify(an.brokenReferences.summary) === JSON.stringify(v.summary));
    check(`${L} analysis: migration_risk embeds broken-reference summary`, an.findings.some((f) => f.scope === 'migration_risk' && f.code === 'broken-references' && f.payload.ok === v.ok));
    const ids = new Set(schema.scripts.map((s) => s.id));
    const cg = an.callGraph;
    check(`${L} callGraph: nodes = scripts, edges between existing scripts`, cg && cg.nodes.length === schema.scripts.length && cg.edges.every((e) => ids.has(e.from) && ids.has(e.to)) && cg.orphans.every((o) => ids.has(o)) && cg.entryPoints.every((o) => ids.has(o)));
    const performs = schema.scripts.flatMap((s) => s.steps.filter((x) => x.stepId === 1 && x.params?.script?.id > 0 && !x.params.script.file && ids.has(x.params.script.id)));
    check(`${L} callGraph: one Perform Script edge per resolvable Perform Script step (${performs.length})`, cg.edges.filter((e) => e.step === 'Perform Script').length === performs.length);
    const ab = an.anchorBuoyAudit;
    const covered = ab.groups.flatMap((g) => g.occurrenceIds).sort((a, b) => a - b);
    check(`${L} anchorBuoyAudit: groups partition every TO exactly once`, covered.join() === schema.tableOccurrences.map((o) => o.id).sort((a, b) => a - b).join());
    check(`${L} anchorBuoyAudit: verdict + score`, ['anchor-buoy', 'mixed', 'spiderweb', 'not-applicable'].includes(ab.verdict) && ab.adherenceScore >= 0 && ab.adherenceScore <= 1 && an.findings.some((f) => f.code === 'anchor-buoy-adherence'), `${ab.verdict} ${ab.adherenceScore}`);
    check(`${L} featureFlows: array with scripts drawn from the call graph`, Array.isArray(an.featureFlows) && an.featureFlows.every((f) => f.scripts.every((s) => ids.has(s)) && f.entries.length > 0));
    leakChecks(`${L} analysis`, text, secretNeedles(schema, root), an);
    summaryOut[L] = { counts: an.counts, verdict: ab.verdict, adherence: ab.adherenceScore };
    if (outDir) writeFileSync(join(outDir, `${L}.analysis.json`), text);

    // Scope filtering
    const secOnly = attempt(`${L} scopes filter`, () => analyzeSolution(root, schema, { scopes: ['security'] }));
    if (secOnly) check(`${L} scopes filter: security only, auxiliary graphs omitted`, secOnly.findings.length > 0 && secOnly.findings.every((f) => f.scope === 'security') && Object.keys(secOnly.counts.byScope).join() === 'security' && secOnly.callGraph === null && secOnly.featureFlows === null && secOnly.anchorBuoyAudit === null);
    const two = attempt(`${L} scopes filter 2`, () => analyzeSolution(root, schema, { scopes: ['script_call_graph', 'migration_risk'] }));
    if (two) check(`${L} scopes filter: call graph + migration risk`, two.findings.every((f) => f.scope === 'script_call_graph' || f.scope === 'migration_risk') && two.callGraph !== null && two.anchorBuoyAudit !== null && two.featureFlows === null);
    let threw = false;
    try { analyzeSolution(root, schema, { scopes: ['nope'] }); } catch { threw = true; }
    check(`${L} analysis unknown scope rejected`, threw);

    // Planted Anchor-Buoy violations: duplicate an existing relationship (same TO pair) 1x and 3x.
    const base = schema.relationships[0];
    if (base) {
      const maxId = Math.max(...schema.relationships.map((r) => r.id));
      const plant = (n) => ({ ...schema, relationships: [...schema.relationships, ...Array.from({ length: n }, (_, i) => ({ ...base, id: maxId + 1 + i }))] });
      const gid = an.anchorBuoyAudit.groups.find((g) => g.occurrenceIds.includes(base.leftTableOccurrenceId)).id;
      const before = an.anchorBuoyAudit.groups.find((g) => g.id === gid);
      const one = analyzeSolution(root, plant(1), { scopes: ['migration_risk'] });
      const g1 = one.anchorBuoyAudit.groups.find((g) => g.id === gid);
      check(`${L} Anchor-Buoy: one planted redundant relationship adds a cycle and is flagged`, g1.cyclomatic === before.cyclomatic + 1 && !g1.isTree && one.findings.some((f) => (f.code === 'circular-tog' || f.code === 'spiderweb-graph') && f.refs.occurrenceId === gid), `cyclomatic ${before.cyclomatic} -> ${g1.cyclomatic}`);
      const three = analyzeSolution(root, plant(3), { scopes: ['migration_risk'] });
      const g3 = three.anchorBuoyAudit.groups.find((g) => g.id === gid);
      check(`${L} Anchor-Buoy: three planted redundant relationships read as spiderweb`, g3.spiderweb && three.findings.some((f) => f.code === 'spiderweb-graph' && f.refs.occurrenceId === gid) && three.anchorBuoyAudit.spiderwebGroupIds.includes(gid));
    } else {
      check(`${L} Anchor-Buoy: fixture has no relationships (planted-cycle check not applicable)`, true);
    }
  }
}

const fm2webTypes = new Set(Object.values(FM2WEB_FINDING_TYPE));
check('all 10 analysis scopes produce findings across the fixtures', ANALYSIS_SCOPES.every((s) => scopesWithFindings.has(s)), ANALYSIS_SCOPES.filter((s) => !scopesWithFindings.has(s)).join(','));
check('every fm2web finding type is produced across the fixtures', [...fm2webTypes].every((t) => findingTypesSeen.has(t)), [...fm2webTypes].filter((t) => !findingTypesSeen.has(t)).join(','));

// ---------------------------------------------------------------------------------------------------------------
// Canary redaction proof on a candidate written through the real design writers
// ---------------------------------------------------------------------------------------------------------------
{
  const PORTAL = fixture('fixtures/originals/PortalSec-schema.fmp12');
  const db = new FmpDatabase(bufferSource(PORTAL));
  const tree = buildTree(db.file, () => true);
  const cat = buildCatalog(db.schema, 'MDY', new Map());
  const pres = Presentation.fromTree(tree, db.schema, cat);
  const snap = {
    database: 'canary',
    generation: { seq: 1, mtimeMs: 0, size: PORTAL.length, inode: 0, openedAt: '' },
    catalog: () => cat,
    presentation: () => pres,
    designSchema: () => db.schema,
  };
  const ACCOUNT_PW = 'CanaryAcctPw-7f3e1c';
  const STEP_PW = 'CanaryReLoginPw-91ab';
  const RESET_PW = 'CanaryResetPw-5d2c';
  const ADD_PW = 'CanaryAddPw-0e77';
  const OLD_PW = 'CanaryOldPw-44aa';
  const NEW_PW = 'CanaryNewPw-1b9f';
  const API_KEY = 'sk-canary-apikey-c0ffee1234';
  const DESCRIPTION = 'canary description visible';
  const setId = (db.schema.privilegeSets ?? []).map((p) => p.id).filter((id) => id !== 1).sort((a, b) => a - b)[0] ?? 1;
  const ops = [
    { op: 'upsert_account', handle: 'c', name: 'canary_user', password: ACCOUNT_PW, privilegeSetId: setId, description: DESCRIPTION },
    {
      op: 'upsert_script',
      handle: 's',
      name: 'Canary Credentials',
      steps: [
        { type: 're_login', accountNameFormula: '"canary_user"', passwordFormula: `"${STEP_PW}"`, noDialog: true },
        { type: 'reset_account_password', accountNameFormula: '"canary_user"', passwordFormula: `"${RESET_PW}"`, expirePassword: true },
        { type: 'add_account', accountNameFormula: '"canary_two"', passwordFormula: `"${ADD_PW}"`, privilegeSetId: setId, expirePassword: true },
        { type: 'change_password', oldPasswordFormula: `"${OLD_PW}"`, newPasswordFormula: `"${NEW_PW}"`, noDialog: true },
        { type: 'configure_ai_account', accountNameFormula: '"ai"', apiKeyFormula: `"${API_KEY}"` },
      ],
    },
  ];
  const plan = attempt('canary plan', () => planDesignTransaction(PORTAL, snap, ops, 'Admin'));
  if (check('canary: candidate written through design writers', plan?.ok, plan && !plan.ok ? `${plan.code}: ${plan.message}` : '')) {
    const cdb = new FmpDatabase(bufferSource(plan.candidate));
    const croot = metadataTree(cdb.file);
    const cschema = readSchema(cdb.file);
    const acct = cschema.accounts.find((a) => a.name === 'canary_user');
    const script = cschema.scripts.find((s) => s.name === 'Canary Credentials');
    const input = JSON.stringify(script?.steps ?? []);
    check('canary positive control: account has a k6 verifier', acct?.passwordVerifier?.length === 62);
    check('canary positive control: reader decodes the canary step formulas from the candidate', [STEP_PW, RESET_PW].every((c) => input.includes(c)), `not decoded by the reader (still checked for leaks): ${[STEP_PW, RESET_PW, ADD_PW, OLD_PW, NEW_PW, API_KEY].filter((c) => !input.includes(c)).length}`);
    const canaries = [ACCOUNT_PW, STEP_PW, RESET_PW, ADD_PW, OLD_PW, NEW_PW, API_KEY];
    const ddr = attempt('canary DDR', () => exportSolutionDdr(croot, cschema));
    const an = attempt('canary analysis', () => analyzeSolution(croot, cschema));
    for (const [label, out] of [['DDR', ddr], ['analysis', an]]) {
      if (!out) continue;
      const text = JSON.stringify(out);
      const hits = canaries.filter((c) => text.includes(c));
      check(`canary ${label}: no canary password / API key text`, hits.length === 0, hits.join(','));
      leakChecks(`canary ${label}`, text, secretNeedles(cschema, croot), out);
    }
    if (ddr) {
      const a = ddr.security.accounts.find((x) => x.name === 'canary_user');
      check('canary DDR: whitelisted account metadata present (description, set, active, hasPassword)', a?.description === DESCRIPTION && a.privilegeSetId === setId && a.active === true && a.hasPassword === true && a.type === 'filemaker', JSON.stringify(a));
      const s = ddr.scripts.scripts.find((x) => x.name === 'Canary Credentials');
      check('canary DDR: credential steps kept as redacted steps', s?.steps.length === 5 && s.steps.every((x) => x.line?.endsWith('[credentials redacted]') && x.params?.credentialsRedacted === true && x.calculations === undefined));
    }
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (outDir) writeFileSync(join(outDir, 'results.json'), JSON.stringify({ results, summary: summaryOut }, null, 2));
process.exit(failed.length ? 1 : 0);
