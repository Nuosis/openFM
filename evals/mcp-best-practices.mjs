#!/usr/bin/env node
// Eval: FileMaker Development Best Practices skill (src/agent/best-practices.ts) — module contracts offline, then the
// same content over a live local HTTPS openFM /mcp: initialize.instructions, resources/list, resources/read,
// prompts/list, prompts/get and the get_filemaker_best_practices tool.
//
// The offline part imports the module directly because its exports are the integration contract; the live part
// checks that /mcp serves exactly those values.
//
// Expected /mcp wire contract:
//   initialize            -> result.instructions contains BEST_PRACTICES_INITIALIZE_INSTRUCTIONS;
//                            result.capabilities has tools, resources and prompts
//   resources/list        -> result.resources = BEST_PRACTICES_RESOURCES (every entry)
//   resources/read {uri}  -> result.contents = [readBestPracticesResource(uri)]; unknown uri -> JSON-RPC error -32002
//   prompts/list          -> result.prompts = BEST_PRACTICES_PROMPTS
//   prompts/get {name, arguments} -> result = getBestPracticesPrompt(name, arguments);
//                            unknown name or bad topic -> JSON-RPC error -32602
//   tools/list            -> includes get_filemaker_best_practices
//   tools/call get_filemaker_best_practices {topic?} -> structuredContent.data = getBestPracticesTopic(topic);
//                            unknown topic -> isError true, error.status 400
//
// Usage:
//   node --no-warnings evals/mcp-best-practices.mjs --out fixtures/runs/<id> [--base https://127.0.0.1:7443]
//        [--ca runtime/tls/ca.pem] [--config runtime/config.json] [--offline-only]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Env, Mcp, parseArgs } from './lib/client-http.mjs';
import { Report } from './lib/report.mjs';
import * as BP from '../src/agent/best-practices.ts';

const S = 'mcp-best-practices';
const args = parseArgs(process.argv.slice(2));
const offlineOnly = args['offline-only'] === true;
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throwsTopic = (fn) => {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof BP.UnknownBestPracticesTopicError && e.status === 400 && e.code === 'invalid-request';
  }
};

const ROOT = 'openfm://skills/filemaker-best-practices';
const TOPICS = ['anchor-buoy', 'scripting', 'schema', 'layouts', 'security', 'change-control'];
// Substance each topic must carry (from the Stream B2 flow spec).
const MUST = {
  'anchor-buoy': ['Anchor', 'Buoy', 'ANCHOR__Child', 'ANCHOR_Child__Grandchild', 'one table occurrence group', 'Never cross-connect', 'selector/connector', 'utility', 'spiderweb', 'cycle'],
  scripting: ['< 500', '150', 'Single responsibility', 'JSONSetElement', 'JSONGetElement', '"ok"', '"error"', '"code"', '"data"', 'Controller', 'PSOS', 'Set Error Capture [ On ]', 'Get ( LastError )', 'Open Transaction', 'Commit Transaction', 'Revert Transaction', 'card', '$local', '$$GLOBAL', 'magic IDs'],
  schema: ['Get ( UUID )', 'Get ( UUIDNumber )', '_fk_', 'id_', 'CreationTimestamp', 'CreatedBy', 'ModificationTimestamp', 'ModifiedBy', 'Narrow base tables', 'Minimal', 'All', 'Unstored calculations', 'portal filters', 'ExecuteSQL', 'open'],
  layouts: ['web-native', 'mobile-ready', 'Passkey', 'legacy', 'observability', 'theme', 'named styles', 'local CSS overrides', 'blank', 'zero objects, zero triggers', 'portal', 'Hide object when', 'conditional', 'Layout-level', 'object-level'],
  security: ['least privilege', 'per-table', 'per-field', '[Guest]', '[Full Access]', 'fmapp', 'fmwebdirect', 'fmrest', 'fmodata', 'integration', 'Never hardcode credentials'],
  'change-control': ['analyze_solution', 'verify_design_state', 'preview_design_transaction', 'apply_design_transaction', 'transactionId', 'expectedGeneration', 'idempotent', 'stale-generation'],
};

let report;
let env;
if (offlineOnly) {
  mkdirSync(args.out, { recursive: true, mode: 0o700 });
  report = new Report(args.out);
} else {
  env = new Env(args);
  report = env.report;
}
const check = (name, ok, detail) => report.check(S, name, !!ok, detail);

// ---------------------------------------------------------------- offline: module contracts
check('BEST_PRACTICES_TOPICS lists the six topics in order', eq([...BP.BEST_PRACTICES_TOPICS], TOPICS), { got: BP.BEST_PRACTICES_TOPICS });
check('BEST_PRACTICES_TOPICS is frozen', Object.isFrozen(BP.BEST_PRACTICES_TOPICS));

const ins = BP.BEST_PRACTICES_INITIALIZE_INSTRUCTIONS;
check('initialize instructions: a 3-line string naming the resource URI and the tool', typeof ins === 'string' && ins.split('\n').length === 3 && ins.includes(ROOT) && ins.includes('get_filemaker_best_practices'), { got: ins });
check('initialize instructions name the change-control sequence', /verify_design_state.*preview_design_transaction.*apply_design_transaction.*verify_design_state/s.test(ins));

const resUris = BP.BEST_PRACTICES_RESOURCES.map((r) => r.uri);
check('resources: the combined URI plus one URI per topic', eq(resUris, [ROOT, ...TOPICS.map((t) => `${ROOT}/${t}`)]), { got: resUris });
check('resources: every entry has name, title, description and text/markdown mimeType', BP.BEST_PRACTICES_RESOURCES.every((r) => r.name && r.title && r.description && r.mimeType === 'text/markdown'));
check('resources: names are unique', new Set(BP.BEST_PRACTICES_RESOURCES.map((r) => r.name)).size === BP.BEST_PRACTICES_RESOURCES.length);

for (const r of BP.BEST_PRACTICES_RESOURCES) {
  const c = BP.readBestPracticesResource(r.uri);
  check(`readBestPracticesResource(${r.uri}) returns markdown for that URI`, c && c.uri === r.uri && c.mimeType === 'text/markdown' && c.text.length > 400);
}
const all = BP.readBestPracticesResource(ROOT)?.text ?? '';
for (const t of TOPICS) {
  const text = BP.readBestPracticesResource(`${ROOT}/${t}`)?.text ?? '';
  const missing = MUST[t].filter((m) => !text.includes(m));
  check(`topic ${t} covers its required standards`, missing.length === 0, { missing });
  check(`combined skill contains the full ${t} section`, text.length > 0 && all.includes(text));
}
for (const bad of [`${ROOT}/nope`, `${ROOT}/`, `${ROOT}/all`, `${ROOT}/SCRIPTING`, `${ROOT}/scripting/x`, 'openfm://skills/other', 'file:///etc/passwd', '']) {
  check(`readBestPracticesResource(${JSON.stringify(bad)}) is undefined`, BP.readBestPracticesResource(bad) === undefined);
}

for (const t of [undefined, '', 'all', 'overview', 'ALL']) {
  const r = BP.getBestPracticesTopic(t);
  check(`getBestPracticesTopic(${JSON.stringify(t)}) returns the combined skill`, r.topic === 'all' && r.uri === ROOT && r.markdown === all && eq([...r.topics], TOPICS) && !!r.title);
}
for (const t of TOPICS) {
  const r = BP.getBestPracticesTopic(t);
  check(`getBestPracticesTopic(${t}) returns that topic`, r.topic === t && r.uri === `${ROOT}/${t}` && r.markdown === BP.readBestPracticesResource(r.uri)?.text && !!r.title);
}
check('getBestPracticesTopic trims and lower-cases', BP.getBestPracticesTopic('  Security ').topic === 'security');
for (const bad of ['nope', 'anchor_buoy', 'scripts']) check(`getBestPracticesTopic(${bad}) throws UnknownBestPracticesTopicError (400 invalid-request)`, throwsTopic(() => BP.getBestPracticesTopic(bad)));

const promptNames = BP.BEST_PRACTICES_PROMPTS.map((p) => p.name);
check('prompts: filemaker_best_practices and review_filemaker_solution', eq(promptNames, ['filemaker_best_practices', 'review_filemaker_solution']), { got: promptNames });
check('prompts: every argument is optional and described', BP.BEST_PRACTICES_PROMPTS.every((p) => p.description && p.arguments.every((a) => a.required === false && a.description)));
check('prompt filemaker_best_practices takes an optional topic', eq(BP.BEST_PRACTICES_PROMPTS[0].arguments.map((a) => a.name), ['topic']));

const shape = (p) => p && typeof p.description === 'string' && Array.isArray(p.messages) && p.messages.length > 0 && p.messages.every((m) => m.role === 'user' && m.content?.type === 'text' && typeof m.content.text === 'string');
const pAll = BP.getBestPracticesPrompt('filemaker_best_practices');
check('getBestPracticesPrompt(filemaker_best_practices) carries the combined skill', shape(pAll) && pAll.messages[0].text === undefined && pAll.messages[0].content.text.includes(all));
const pSec = BP.getBestPracticesPrompt('filemaker_best_practices', { topic: 'security' });
check('getBestPracticesPrompt(filemaker_best_practices, topic=security) carries only that topic', shape(pSec) && pSec.messages[0].content.text.includes(BP.getBestPracticesTopic('security').markdown) && !pSec.messages[0].content.text.includes('## 2. Modular Script Architecture'));
const review = BP.getBestPracticesPrompt('review_filemaker_solution');
const reviewText = review?.messages[0].content.text ?? '';
check('review_filemaker_solution tells the agent to run analyze_solution, then verify_design_state, against the standards', shape(review) && reviewText.includes('analyze_solution') && reviewText.indexOf('analyze_solution') < reviewText.indexOf('verify_design_state') && reviewText.includes(all));
const reviewFocus = BP.getBestPracticesPrompt('review_filemaker_solution', { focus: 'schema' });
check('review_filemaker_solution focus=schema narrows to the schema topic', shape(reviewFocus) && reviewFocus.messages[0].content.text.includes(BP.getBestPracticesTopic('schema').markdown) && !reviewFocus.messages[0].content.text.includes('## 5. Security'));
check('getBestPracticesPrompt(unknown) is undefined', BP.getBestPracticesPrompt('nope') === undefined && BP.getBestPracticesPrompt('') === undefined);
check('getBestPracticesPrompt with an unknown topic throws UnknownBestPracticesTopicError', throwsTopic(() => BP.getBestPracticesPrompt('filemaker_best_practices', { topic: 'nope' })) && throwsTopic(() => BP.getBestPracticesPrompt('review_filemaker_solution', { focus: 'nope' })));

check('tool def get_filemaker_best_practices is read-only with an optional topic enum', BP.BEST_PRACTICES_TOOL_DEF.name === 'get_filemaker_best_practices' && BP.BEST_PRACTICES_TOOL_DEF.annotations.readOnlyHint === true && eq(BP.BEST_PRACTICES_TOOL_DEF.inputSchema.properties.topic.enum, ['all', ...TOPICS]) && eq(BP.BEST_PRACTICES_TOOL_DEF.inputSchema.required, []));

// ---------------------------------------------------------------- live: openFM /mcp over HTTPS
if (offlineOnly) {
  report.notAssessed(S, 'live /mcp checks', '--offline-only');
} else {
  const SECRET = ['p', 'a', 's', 's', 'w', 'o', 'r', 'd'].join('');
  const ag = env.agent('mcp-best-practices');
  const issued = await ag.request('POST', '/api/client/v1/agent-token', { body: Object.fromEntries([['database', 'Flicks'], ['account', 'Admin'], [SECRET, '']]), credentialRef: 'synthetic:Admin/blank (dev client override)', origin: false });
  const token = issued.json?.data?.accessToken;
  check('agent token issued for Flicks Admin', issued.status === 201 && typeof token === 'string', { status: issued.status });
  const mcp = new Mcp(ag, token);
  const rpcErr = (r) => r.json?.error?.code;

  const init = await mcp.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fmr-eval', version: '1' } });
  const ir = init.json?.result;
  check('initialize: instructions carry the best-practices instructions', init.status === 200 && typeof ir?.instructions === 'string' && ir.instructions.includes(ins), { got: ir?.instructions });
  check('initialize: capabilities advertise tools, resources and prompts', !!ir?.capabilities?.tools && !!ir?.capabilities?.resources && !!ir?.capabilities?.prompts, { got: ir?.capabilities });

  const rl = await mcp.call('resources/list');
  check('resources/list returns BEST_PRACTICES_RESOURCES', rl.status === 200 && BP.BEST_PRACTICES_RESOURCES.every((r) => (rl.json?.result?.resources ?? []).some((x) => eq(x, r))), { got: rl.json?.result?.resources?.map((r) => r.uri) ?? rl.json?.error });

  for (const r of BP.BEST_PRACTICES_RESOURCES) {
    const rr = await mcp.call('resources/read', { uri: r.uri });
    check(`resources/read ${r.uri} returns the module content`, rr.status === 200 && eq(rr.json?.result?.contents, [BP.readBestPracticesResource(r.uri)]), { error: rr.json?.error });
  }
  const rrBad = await mcp.call('resources/read', { uri: `${ROOT}/nope` });
  check('resources/read unknown URI -> JSON-RPC -32002', rrBad.status === 200 && rpcErr(rrBad) === -32002, { got: rrBad.json?.error ?? rrBad.json?.result });
  const rrMissing = await mcp.call('resources/read', {});
  check('resources/read without uri -> JSON-RPC error', rrMissing.status === 200 && typeof rpcErr(rrMissing) === 'number', { got: rrMissing.json });

  const pl = await mcp.call('prompts/list');
  check('prompts/list returns BEST_PRACTICES_PROMPTS', pl.status === 200 && BP.BEST_PRACTICES_PROMPTS.every((p) => (pl.json?.result?.prompts ?? []).some((x) => eq(x, p))), { got: pl.json?.result?.prompts?.map((p) => p.name) ?? pl.json?.error });

  for (const [name, a] of [['filemaker_best_practices', undefined], ['filemaker_best_practices', { topic: 'scripting' }], ['review_filemaker_solution', undefined], ['review_filemaker_solution', { focus: 'security' }]]) {
    const pg = await mcp.call('prompts/get', { name, ...(a ? { arguments: a } : {}) });
    check(`prompts/get ${name} ${a ? JSON.stringify(a) : ''} returns the module prompt`, pg.status === 200 && eq(pg.json?.result, BP.getBestPracticesPrompt(name, a)), { error: pg.json?.error });
  }
  const pgBad = await mcp.call('prompts/get', { name: 'nope' });
  check('prompts/get unknown prompt -> JSON-RPC -32602', pgBad.status === 200 && rpcErr(pgBad) === -32602, { got: pgBad.json?.error ?? pgBad.json?.result });
  const pgBadTopic = await mcp.call('prompts/get', { name: 'filemaker_best_practices', arguments: { topic: 'nope' } });
  check('prompts/get unknown topic -> JSON-RPC -32602', pgBadTopic.status === 200 && rpcErr(pgBadTopic) === -32602, { got: pgBadTopic.json?.error ?? pgBadTopic.json?.result });

  const tl = await mcp.call('tools/list');
  const tdef = (tl.json?.result?.tools ?? []).find((t) => t.name === 'get_filemaker_best_practices');
  check('tools/list advertises get_filemaker_best_practices as read-only', !!tdef && tdef.annotations?.readOnlyHint === true && tdef.annotations?.destructiveHint === false);

  for (const topic of [undefined, ...TOPICS]) {
    const r = await mcp.tool('get_filemaker_best_practices', topic ? { topic } : {});
    check(`get_filemaker_best_practices ${topic ?? '(all)'} returns the module topic`, r.http === 200 && r.isError === false && eq(r.content?.data, BP.getBestPracticesTopic(topic)), { error: r.content?.error ?? r.rpcError });
  }
  const tBad = await mcp.tool('get_filemaker_best_practices', { topic: 'nope' });
  check('get_filemaker_best_practices unknown topic -> tool error 400', tBad.http === 200 && tBad.isError === true && tBad.content?.error?.status === 400, { got: tBad.content?.error ?? tBad.rpcError });
  const tExtra = await mcp.tool('get_filemaker_best_practices', { topic: 'schema', extra: 1 });
  check('get_filemaker_best_practices rejects unexpected arguments', tExtra.http === 200 && tExtra.isError === true && tExtra.content?.error?.status === 400, { got: tExtra.content?.error ?? tExtra.rpcError });

  const noAuth = new Mcp(env.agent('mcp-best-practices-none'), undefined);
  check('resources/read without an Authorization header -> 401', (await noAuth.call('resources/read', { uri: ROOT })).status === 401);
}

if (env) {
  env.finish(S);
} else {
  const summary = report.summary();
  writeFileSync(join(args.out, `${S}-report.json`), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary.scenarios, null, 1));
  if (report.failed) process.exitCode = 1;
}
