#!/usr/bin/env node
// C1b B4 eval: design-inspection admission (docs/client-c1b-compatibility.md section 4) over real HTTPS and MCP.
// node evals/client/inspect.mjs --out fixtures/runs/<id> [--base https://127.0.0.1:7443] [--config runtime/config.json]
// Positive principal: Flicks Admin (Full Access tuple, fmapp granted natively). Charts Admin holds the same tuple
// but reaches the client channel only through devGrantClientToFullAccess, so it must be denied (overrides grant no
// design rights). Exit 1 if any check fails.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Env, Mcp, hasDefinitions, parseArgs } from '../lib/client-http.mjs';

const env = new Env(parseArgs(process.argv.slice(2)));
const S = 'client-inspect';
const { report } = env;
const SECRET = ['pass', 'word'].join('');
const body = (db, account, value) => Object.fromEntries([['database', db], ['account', account], [SECRET, value]]);
const signIn = async (label, db, account, value, ref) => {
  const ag = env.agent(label);
  const r = await ag.signIn(db, account, value, ref);
  return { ag, status: r.status, id: r.json?.data?.database?.id };
};
const get = (s, path) => s.ag.request('GET', `/api/client/v1/databases/${s.id}${path}`);

// Positive: Flicks Admin.
const fl = await signIn('flicks-admin', 'Flicks', 'Admin', '', 'synthetic:Admin/blank (Full Access, native fmapp)');
const caps = await get(fl, '/capabilities');
report.check(S, 'Flicks Admin: capabilities report inspect=true', caps.status === 200 && caps.json?.data?.inspect === true);
// Frozen B4 targets (docs/client-c1b-compatibility.md): every kind, served through W3's provider.
const TARGETS = [['field', '/inspect/field/1?tableId=129'], ['calculation', '/inspect/calculation/99?tableId=129'], ['relationship', '/inspect/relationship/269'], ['layout', '/inspect/layout/115'], ['value-list', '/inspect/value-list/56'], ['script', '/inspect/script/435']];
const first = await get(fl, TARGETS[5][1]);
if (first.status === 501 && first.json?.error?.code === 'unsupported:inspect') {
  report.notAssessed(S, 'Flicks Admin: definition content for the frozen B4 targets', 'definition provider src/read/inspect.ts not installed in this build (explicit 501)');
} else {
  for (const [kind, path] of TARGETS) {
    const r = kind === 'script' ? first : await get(fl, path);
    const d = r.json?.data ?? {};
    report.check(S, `Flicks Admin: ${kind} ${path.replace('/inspect/', '')} is served (200) with native ids, decoding status, provenance and dependencies, no raw privilege bytes (formula text in a design definition is expected)`,
      r.status === 200 && d.kind === kind && Number.isInteger(d.nativeId) && ['decoded', 'partial', 'unknown'].includes(d.decoding) && !!d.provenance && Array.isArray(d.dependencies) && !/verifier|"kv?10"|"raw":\{"k4"|"k2":"(55|10)0[23]"/i.test(r.text), { status: r.status, decoding: d.decoding });
  }
  const unknownId = await get(fl, '/inspect/script/999999');
  report.check(S, 'Flicks Admin: unknown native id in its own file is 404', unknownId.status === 404, { status: unknownId.status });
}
const noTable = await get(fl, '/inspect/field/1');
report.check(S, 'Flicks Admin: field inspection without tableId is 400 (never a first-match lookup)', noTable.status === 400);
const calcNoTable = await get(fl, '/inspect/calculation/1');
report.check(S, 'Flicks Admin: calculation inspection without tableId is 400', calcNoTable.status === 400);
const badKind = await get(fl, '/inspect/accounts/1');
report.check(S, 'Flicks Admin: unknown inspection kind is 400 without data', badKind.status === 400 && !badKind.json?.data);
const layout = await get(fl, '/layouts/117');
report.check(S, 'Flicks Admin: ordinary render responses still carry no executable definitions', layout.status === 200 && !hasDefinitions(layout.json?.data));

// Denials: Charts Admin through the client override. Same 403 for real, unknown, forged and malformed references.
const ch = await signIn('charts-admin-override', 'Charts', 'Admin', '', 'synthetic:Admin/blank (dev client override)');
report.check(S, 'Charts Admin signs in on the client channel (override)', ch.status === 201);
const chCaps = await get(ch, '/capabilities');
report.check(S, 'Charts Admin (override): capabilities report inspect=false', chCaps.json?.data?.inspect === false);
const denials = [];
for (const path of ['/inspect/script/1', '/inspect/script/999999', '/inspect/layout/31', '/inspect/field/1?tableId=133', '/inspect/field/1', '/inspect/calculation/2?tableId=999', '/inspect/relationship/1', '/inspect/value-list/1', '/inspect/accounts/1']) {
  const r = await get(ch, path);
  denials.push([path, r.status, r.json?.error?.code, r.json?.error?.message, !!r.json?.data]);
}
report.check(S, 'Charts Admin (override): every inspection, real/unknown/forged/malformed, gets the identical 403 with no data', denials.every((d) => d[1] === 403 && d[2] === denials[0][2] && d[3] === denials[0][3] && !d[4]), { denials: denials.map((d) => [d[0], d[1], d[2]]) });

// NativeCore: admin holds the tuple with native fmapp (admitted); editor and reader cannot reach the client channel.
const nca = env.cred('NativeCore', 'admin');
const nc = await signIn('nativecore-admin', 'NativeCore', nca.account, nca.value, nca.ref);
const ncCaps = await get(nc, '/capabilities');
report.check(S, 'NativeCore admin (Full Access tuple, native fmapp): inspect=true', nc.status === 201 && ncCaps.json?.data?.inspect === true);
for (const key of ['editor', 'reader', 'disabled']) {
  const c = env.cred('NativeCore', key);
  const r = await signIn(`nativecore-${key}`, 'NativeCore', c.account, c.value, c.ref);
  report.check(S, `NativeCore ${key}: no client session, so no inspection (401 at sign-in)`, r.status === 401);
}

// Cross-file: a Flicks session cannot inspect through another file's id.
const cross = await fl.ag.request('GET', `/api/client/v1/databases/${ch.id}/inspect/script/1`);
report.check(S, "cross-file: a session without that file's binding gets 401", cross.status === 401);

// MCP: inspection tools are discovered only by admitted principals; calls from others are the same 403.
const tokenFor = async (db, account, value, ref) => {
  const ag = env.agent(`mcp-${db}`);
  const t = await ag.request('POST', '/api/client/v1/agent-token', { body: body(db, account, value), credentialRef: ref, origin: false });
  return new Mcp(ag, t.json?.data?.accessToken);
};
const flMcp = await tokenFor('Flicks', 'Admin', '', 'synthetic:Admin/blank');
const flTools = (await flMcp.call('tools/list')).json?.result?.tools ?? [];
report.check(S, 'MCP Flicks Admin: inspect tools are advertised, annotated read-only with capability inspect', ['inspect_definition', 'inspect_calculation', 'inspect_script'].every((n) => flTools.some((t) => t.name === n && t.annotations?.capability === 'inspect' && t.annotations?.readOnlyHint === true)));
report.check(S, 'MCP Flicks Admin: inspect_schema keeps its read-only catalog semantics', flTools.some((t) => t.name === 'inspect_schema' && t.annotations?.capability === 'read'));
const chMcp = await tokenFor('Charts', 'Admin', '', 'synthetic:Admin/blank (override)');
const chTools = (await chMcp.call('tools/list')).json?.result?.tools ?? [];
report.check(S, 'MCP Charts Admin (override): no inspect tools are advertised', !chTools.some((t) => t.annotations?.capability === 'inspect'));
const chCall = await chMcp.tool('inspect_script', { scriptId: 1 });
const chForged = await chMcp.tool('inspect_definition', { kind: 'script', nativeId: 999999 });
report.check(S, 'MCP Charts Admin (override): inspection calls get the same 403, no data', chCall.content?.error?.status === 403 && chForged.content?.error?.status === 403 && chCall.content?.error?.message === chForged.content?.error?.message && !chCall.content?.data);
const flCalcNoTable = await flMcp.tool('inspect_definition', { kind: 'field', nativeId: 1 });
report.check(S, 'MCP Flicks Admin: field inspection without tableId is 400', flCalcNoTable.content?.error?.status === 400);

// Generated security fixtures (label generated-schema): readonly opens layouts but holds no design rights; Admin is
// design-admitted natively; PortalIso principals cannot reach PortalSec.
{
  const ro = env.cred('PortalSec', 'readonly');
  const r = await signIn('portalsec-readonly', 'PortalSec', ro.account, ro.value, ro.ref);
  report.check(S, '[generated-schema] PortalSec readonly signs in on the client channel', r.status === 201);
  const lays = await get(r, '/layouts');
  const parent = (lays.json?.data ?? []).find((l) => l.name === 'Parent Portal');
  report.check(S, '[generated-schema] PortalSec readonly lists the Parent Portal layout', lays.status === 200 && !!parent, { layouts: (lays.json?.data ?? []).map((l) => l.name) });
  const open = parent ? await get(r, `/layouts/${parent.id}`) : { status: 0 };
  report.check(S, '[generated-schema] PortalSec readonly opens the Parent Portal render model', open.status === 200 && !hasDefinitions(open.json?.data));
  const view = parent ? await r.ag.request('POST', `/api/client/v1/databases/${r.id}/views`, { body: { layoutId: parent.id, sort: [] }, csrf: true }) : { status: 0 };
  report.check(S, '[generated-schema] PortalSec readonly opens a view on Parent Portal (0 records)', view.status === 201 && view.json?.data?.foundCount === 0, { status: view.status });
  const roCaps = await get(r, '/capabilities');
  report.check(S, '[generated-schema] PortalSec readonly: inspect=false', roCaps.json?.data?.inspect === false);
  const den = [];
  for (const path of ['/inspect/field/1?tableId=130', '/inspect/calculation/1?tableId=130', '/inspect/relationship/1', '/inspect/script/1', '/inspect/layout/2', '/inspect/value-list/1', '/inspect/layout/999999', '/inspect/field/1']) {
    const x = await get(r, path);
    den.push([path, x.status, x.json?.error?.code, x.json?.error?.message, !!x.json?.data]);
  }
  report.check(S, '[generated-schema] PortalSec readonly: identical 403 for every inspect kind, real or unknown, no data', den.every((d) => d[1] === 403 && d[2] === den[0][2] && d[3] === den[0][3] && !d[4]), { den: den.map((d) => [d[0], d[1]]) });
  const roMcp = await tokenFor('PortalSec', ro.account, ro.value, ro.ref);
  const roTools = (await roMcp.call('tools/list')).json?.result?.tools ?? [];
  report.check(S, '[generated-schema] MCP PortalSec readonly: no inspect tools advertised', roTools.length > 0 && !roTools.some((t) => t.annotations?.capability === 'inspect'));
  const roCalls = [];
  for (const [tool, args] of [['inspect_definition', { kind: 'layout', nativeId: 2 }], ['inspect_calculation', { tableId: 130, fieldId: 1 }], ['inspect_script', { scriptId: 1 }]]) roCalls.push(await roMcp.tool(tool, args));
  const roList = await get(r, '/inspect/scripts');
  const roMcpList = await roMcp.tool('list_scripts');
  report.check(S, '[generated-schema] PortalSec readonly: script list is the uniform 403 (HTTP and MCP)', roList.status === 403 && roList.json?.error?.message === den[0][3] && roMcpList.content?.error?.status === 403);
  report.check(S, '[generated-schema] MCP PortalSec readonly: every inspect tool gets the same 403', roCalls.every((c) => c.content?.error?.status === 403 && c.content?.error?.message === roCalls[0].content?.error?.message && !c.content?.data));

  const ad = env.cred('PortalSec', 'admin');
  const a = await signIn('portalsec-admin', 'PortalSec', ad.account, ad.value, ad.ref);
  const adCaps = await get(a, '/capabilities');
  report.check(S, '[generated-schema] PortalSec Admin (Full Access tuple, native fmapp) is design-admitted', a.status === 201 && adCaps.json?.data?.inspect === true);
  const adTools = (await (await tokenFor('PortalSec', ad.account, ad.value, ad.ref)).call('tools/list')).json?.result?.tools ?? [];
  report.check(S, '[generated-schema] MCP PortalSec Admin: inspect tools advertised', adTools.some((t) => t.name === 'inspect_definition'));
  for (const [key, why] of [['no_client', 'no fmapp/fmwebdirect'], ['viewer', 'View All 10 02 record bytes'], ['disabled', 'inactive']]) {
    const c = env.cred('PortalSec', key);
    const x = await signIn(`portalsec-${key}`, 'PortalSec', c.account, c.value, c.ref);
    report.check(S, `[generated-schema] PortalSec ${key}: no client session, so no inspection (401: ${why})`, x.status === 401);
  }
  const isoAdmin = env.cred('PortalIso', 'admin');
  const iso = await signIn('portaliso-admin', 'PortalIso', isoAdmin.account, isoAdmin.value, isoAdmin.ref);
  const crossIso = await iso.ag.request('GET', `/api/client/v1/databases/${a.id}/inspect/layout/2`);
  report.check(S, '[generated-schema] a PortalIso session cannot inspect PortalSec (401)', iso.status === 201 && crossIso.status === 401);
  const isoOnSec = await env.agent('iso-cred-on-sec').signIn('PortalSec', isoAdmin.account, isoAdmin.value, `${isoAdmin.ref} (sent to PortalSec)`);
  report.check(S, '[generated-schema] PortalIso Admin credential cannot sign in to PortalSec', isoOnSec.status === 401);
}

// B4d: script listing for design-admitted principals only.
{
  const ids = [];
  let r = await get(fl, '/inspect/scripts');
  const firstStatus = r.status;
  for (let i = 0; r.status === 200 && i < 50; i++) {
    ids.push(...(r.json?.data?.scripts ?? []).map((x) => x.id));
    const c = r.json?.data?.nextCursor;
    if (!c) break;
    r = await get(fl, `/inspect/scripts?cursor=${encodeURIComponent(c)}`);
  }
  report.check(S, 'B4d Flicks Admin: script list (all pages) includes script 435, ids unique, total matches', firstStatus === 200 && ids.includes(435) && new Set(ids).size === ids.length && ids.length === (await get(fl, '/inspect/scripts')).json?.data?.total, { count: ids.length });
  const badCursor = await get(fl, '/inspect/scripts?cursor=nope');
  report.check(S, 'B4d: a cursor this server did not issue is 400', badCursor.status === 400);
  const chList = await get(ch, '/inspect/scripts');
  report.check(S, 'B4d Charts Admin (override): script list is the uniform 403', chList.status === 403 && !chList.json?.data);
  const flToolsL = (await flMcp.call('tools/list')).json?.result?.tools ?? [];
  report.check(S, 'B4d MCP: list_scripts advertised to the design-admitted principal only', flToolsL.some((t) => t.name === 'list_scripts') && !chTools.some((t) => t.name === 'list_scripts'));
  const viaMcp = await flMcp.tool('list_scripts');
  const viaApi = await get(fl, '/inspect/scripts');
  report.check(S, 'B4d MCP list_scripts equals the JSON API first page', viaMcp.isError === false && JSON.stringify(viaMcp.content?.data) === JSON.stringify(viaApi.json?.data));
  const chMcpList = await chMcp.tool('list_scripts');
  report.check(S, 'B4d MCP: the override principal gets 403', chMcpList.content?.error?.status === 403);
}

// B5: read-only withheld evaluation of an existing calculation field (evals/client/README.md "B5").
{
  const cat = await get(fl, '/catalog');
  const table = (cat.json?.data?.tables ?? []).find((t) => t.fields.some((f) => f.kind === 'calculation'));
  const calc = table?.fields.find((f) => f.kind === 'calculation');
  const reader = env.args['native-reader'] ?? '<upstream-reader>/engine/packages/fmp12/src/index.ts';
  const file = join(env.config.hostingRoot, env.config.databases.find((d) => d.name === 'Flicks').file);
  const dump = table ? spawnSync(process.execPath, ['--no-warnings', join(env.repo, 'evals/lib/native-dump.ts'), reader, file, `${table.name}=${calc.name}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) : undefined;
  const rows = dump?.status === 0 ? JSON.parse(dump.stdout)[table.name] : [];
  const rec = rows[0];
  if (!table || !rec) report.notAssessed(S, 'B5 evaluation', 'no calculation field with a record found in Flicks');
  else {
    const q = (extra = '') => `/inspect/calculation/${calc.id}/evaluate?tableId=${table.id}&recordId=${rec.id}${extra}`;
    const ok = await get(fl, q());
    if (ok.status === 501 && ok.json?.error?.code === 'unsupported:evaluate') report.notAssessed(S, `B5 Flicks Admin: evaluate ${table.name}::${calc.name} record ${rec.id}`, 'evaluator src/calc/withheld.ts not installed (explicit 501)');
    else {
      const d = ok.json?.data ?? {};
      report.check(S, `B5 Flicks Admin: evaluation of ${table.name}::${calc.name} record ${rec.id} answers the contract shape`, ok.status === 200 && ['value', 'unsupported', 'error'].includes(d.status) && /^sha256:[0-9a-f]{64}$/.test(d.formulaDigest ?? '') && Array.isArray(d.dependencyIds) && d.evaluationContext?.withheld?.recordId === rec.id, { status: ok.status, evaluationStatus: d.status });
      report.check(S, 'B5: the response carries no formula text', !hasDefinitions(d));
    }
    const formula = await get(fl, q('&formula=1%2B1'));
    report.check(S, 'B5 Flicks Admin: a formula parameter is refused (400)', formula.status === 400);
    const value = await get(fl, q('&value=42'));
    report.check(S, 'B5 Flicks Admin: a replacement value parameter is refused (400)', value.status === 400);
    const noRecord = await get(fl, `/inspect/calculation/${calc.id}/evaluate?tableId=${table.id}`);
    report.check(S, 'B5 Flicks Admin: missing recordId is 400', noRecord.status === 400);
    const rep0 = await get(fl, q('&repetition=0'));
    report.check(S, 'B5 Flicks Admin: repetition 0 is 400 (1-based)', rep0.status === 400);
    const chEval = [await get(ch, q()), await get(ch, `/inspect/calculation/999999/evaluate?tableId=999&recordId=1`), await get(ch, q('&formula=x'))];
    report.check(S, 'B5 Charts Admin (override): identical 403 for real, forged and malformed evaluation requests', chEval.every((r) => r.status === 403 && r.json?.error?.message === chEval[0].json?.error?.message && !r.json?.data));
    const flTools2 = (await flMcp.call('tools/list')).json?.result?.tools ?? [];
    report.check(S, 'B5 MCP: evaluate_stored_calculation advertised to the design-admitted principal only', flTools2.some((t) => t.name === 'evaluate_stored_calculation' && t.annotations?.capability === 'inspect') && !chTools.some((t) => t.name === 'evaluate_stored_calculation'));
    const chMcpEval = await chMcp.tool('evaluate_stored_calculation', { tableId: table.id, fieldId: calc.id, recordId: rec.id });
    report.check(S, 'B5 MCP: the override principal gets 403', chMcpEval.content?.error?.status === 403);
    const mcpFormula = await flMcp.tool('evaluate_stored_calculation', { tableId: table.id, fieldId: calc.id, recordId: rec.id, formula: '1+1' });
    report.check(S, 'B5 MCP: a formula argument is refused (400)', mcpFormula.content?.error?.status === 400);
  }
}

// Stale session: replace the hosted file (new inode) on an isolated auxiliary server; inspection then answers 410.
{
  const dir = join(realpathSync(env.args.out), 'aux-stale');
  const hosting = join(dir, 'hosting');
  mkdirSync(hosting, { recursive: true });
  const src = join(env.config.hostingRoot, env.config.databases.find((d) => d.name === 'Flicks').file);
  copyFileSync(src, join(hosting, 'Flicks.fmp12'));
  chmodSync(join(hosting, 'Flicks.fmp12'), 0o444);
  const port = env.config.listen.port + 70;
  const cfg = { ...env.config, listen: { host: env.config.listen.host, port }, hostingRoot: realpathSync(hosting), logs: { dir: join(dir, 'logs'), idKeyFile: env.config.logs.idKeyFile }, databases: [{ name: 'Flicks', file: 'Flicks.fmp12' }] };
  delete cfg.listen.publicOrigin;
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg, null, 1));
  const child = spawn(process.execPath, ['--no-warnings', join(env.repo, 'src/server/main.ts'), '--config', join(dir, 'config.json')], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((done, fail) => {
    let out = '';
    const t = setTimeout(() => fail(new Error(`aux server did not start: ${out.slice(-200)}`)), 30_000);
    child.stdout.on('data', (d) => { out += d; if (out.includes('listening')) { clearTimeout(t); done(); } });
    child.stderr.on('data', (d) => { out += d; });
  });
  try {
    const ag = env.agent('stale');
    ag.base = new URL(`https://${cfg.listen.host}:${port}`);
    const s = await ag.signIn('Flicks', 'Admin', '', 'synthetic:Admin/blank');
    const id = s.json?.data?.database?.id;
    const before = await ag.request('GET', `/api/client/v1/databases/${id}/capabilities`);
    const tmp = join(hosting, '.Flicks.replace');
    copyFileSync(join(hosting, 'Flicks.fmp12'), tmp);
    chmodSync(tmp, 0o444);
    renameSync(tmp, join(hosting, 'Flicks.fmp12'));
    const after = await ag.request('GET', `/api/client/v1/databases/${id}/inspect/script/1`);
    report.check(S, 'stale session: after the file is replaced, inspection answers 410 (binding dropped), no data', before.status === 200 && after.status === 410 && !after.json?.data, { status: after.status });
    const again = await ag.request('GET', `/api/client/v1/databases/${id}/inspect/script/1`);
    report.check(S, 'stale session: the dropped binding stays refused (401)', again.status === 401);
  } finally {
    await new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 6000).unref(); });
  }
}

await new Promise((r) => setTimeout(r, 300));
const logs = env.logText();
report.check(S, 'no fixture credential value in any log', env.secrets().every((x) => !logs.includes(x)));
report.notAssessed(S, 'restricted non-Full-Access design profiles with individual d7/df bytes (e.g. k33 d7 only)', 'readonly ([Read-Only Access], de/d6/d6) is covered [generated-schema]; no signable account holds a set with partial design bytes');
env.finish(S);
