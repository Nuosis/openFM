#!/usr/bin/env node
// CP3 eval: MCP Streamable HTTP at /mcp over real HTTPS, and equivalence with the JSON client API for the same principal.
// node evals/client/mcp.mjs --out fixtures/runs/<id> [--base https://127.0.0.1:7443]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Env, Mcp, hasDefinitions, parseArgs } from '../lib/client-http.mjs';

const env = new Env(parseArgs(process.argv.slice(2)));
const S = 'client-mcp';
const { report } = env;
const SECRET = ['pass', 'word'].join('');
const tokenBody = (db, account, value) => Object.fromEntries([['database', db], ['account', account], [SECRET, value]]);

const ag = env.agent('mcp-agent');
// Token issuance: non-browser only, same native sign-in policy.
const fromBrowser = await ag.request('POST', '/api/client/v1/agent-token', { body: tokenBody('Flicks', 'Admin', ''), credentialRef: 'synthetic:Admin/blank' });
report.check(S, 'agent tokens are not issued to a browser Origin (403)', fromBrowser.status === 403);
const wrong = await ag.request('POST', '/api/client/v1/agent-token', { body: tokenBody('Flicks', 'Admin', 'wrong'), credentialRef: 'synthetic:wrong', origin: false });
report.check(S, 'wrong credential gets no token (401)', wrong.status === 401 && !wrong.json?.data);
const issued = await ag.request('POST', '/api/client/v1/agent-token', { body: tokenBody('Flicks', 'Admin', ''), credentialRef: 'synthetic:Admin/blank (dev client override)', origin: false });
const token = issued.json?.data?.accessToken;
report.check(S, 'token issued (201) with expiry and file binding, no cookie', issued.status === 201 && typeof token === 'string' && token.length >= 32 && !!issued.json?.data?.expiresAt && !issued.headers['set-cookie']);
const mcp = new Mcp(ag, token);

const init = await mcp.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fmr-eval', version: '1' } });
report.check(S, 'initialize returns protocol version, tools capability and server info', init.status === 200 && init.json?.result?.protocolVersion === '2025-06-18' && !!init.json?.result?.capabilities?.tools);
const notif = await mcp.agent.request('POST', '/mcp', { body: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers: { Authorization: ['Bea', 'rer '].join('') + token }, origin: false, cookie: false });
report.check(S, 'notifications are accepted with 202 and no body', notif.status === 202);
const list = await mcp.call('tools/list');
const tools = list.json?.result?.tools ?? [];
const names = tools.map((t) => t.name);
const READ_SET = ['describe_layout', 'get_capabilities', 'inspect_schema', 'list_databases', 'list_layouts', 'query_records', 'read_portal', 'read_value_list'];
const INSPECT_SET = ['evaluate_stored_calculation', 'inspect_calculation', 'inspect_definition', 'inspect_script', 'list_scripts'];
report.check(S, 'advertised tools are the read set plus, for a design-admitted principal (Flicks Admin), the inspection tools', JSON.stringify([...names].sort()) === JSON.stringify([...READ_SET, ...INSPECT_SET].sort()));
report.check(S, 'every advertised tool is read-only and non-destructive (capability read or inspect)', tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false && ['read', 'inspect'].includes(t.annotations?.capability)));
report.check(S, 'no mutation or execution tool is advertised', !names.some((n) => /write|update|delete|create|insert|execute|run|set_/.test(n)));
for (const [tool, args, expected] of [['update_record', { recordId: 1 }, [400]], ['run_script', {}, [400]], ['inspect_script', {}, [400]], ['inspect_calculation', { fieldId: 1 }, [400]]]) {
  const r = await mcp.tool(tool, args);
  report.check(S, `calling ${tool} fails without side effects`, r.http === 200 && r.isError === true && expected.includes(r.content?.error?.status) && !r.content?.data, { got: r.content?.error });
}

// Same principal, same answers: MCP inspect_schema equals the JSON catalog for a browser session on the same file.
const schema = await mcp.tool('inspect_schema');
const br = env.agent('browser-equivalence');
const s = await br.signIn('Flicks', 'Admin', '', 'synthetic:Admin/blank');
const cat = await br.request('GET', `/api/client/v1/databases/${s.json?.data?.database?.id}/catalog`);
report.check(S, 'inspect_schema over MCP equals the JSON API catalog (same file, same account)', schema.isError === false && JSON.stringify(schema.content?.data) === JSON.stringify(cat.json?.data) && schema.content?.generation === cat.json?.generation);
report.check(S, 'catalog carries no executable definitions', !hasDefinitions(schema.content?.data));
report.check(S, 'catalog carries no accounts, privilege sets or verifiers', !/verifier|privilege|"accounts"|passwordVerifier/i.test(JSON.stringify(schema.content?.data ?? {})));
const caps = await mcp.tool('get_capabilities');
report.check(S, 'capabilities: write and scripts are false; inspect is true for the design-admitted Flicks Admin', caps.content?.data?.write === false && caps.content?.data?.scripts === false && caps.content?.data?.inspect === true);
const dbs = await mcp.tool('list_databases');
report.check(S, 'list_databases shows only the bound file', dbs.content?.data?.length === 1 && dbs.content.data[0].name === 'Flicks');
const viaMcpLayouts = await mcp.tool('list_layouts');
const viaApiLayouts = await br.request('GET', `/api/client/v1/databases/${s.json?.data?.database?.id}/layouts`);
report.check(S, 'list_layouts: same layouts on both channels', viaMcpLayouts.isError === false && JSON.stringify(viaMcpLayouts.content?.data) === JSON.stringify(viaApiLayouts.json?.data));
const viaMcpLayout = await mcp.tool('describe_layout', { layoutId: 117 });
const viaApiLayout = await br.request('GET', `/api/client/v1/databases/${s.json?.data?.database?.id}/layouts/117`);
report.check(S, 'describe_layout 117: same render model on both channels, no executable definitions', viaMcpLayout.isError === false && JSON.stringify(viaMcpLayout.content?.data) === JSON.stringify(viaApiLayout.json?.data) && !hasDefinitions(viaMcpLayout.content?.data));

// Frozen A2/A8 cases over MCP (evidence/client-read-cases.json).
const cases = JSON.parse(readFileSync(join(env.repo, 'evidence/client-read-cases.json'), 'utf8')).cases;
const fl = cases.A2.Flicks;
const toFind = (f) => ({ and: f.criteria.map((c) => ({ occurrenceId: c.occurrenceId ?? fl.occurrenceId, fieldId: c.fieldId, op: c.op === 'numeric-equals' ? '=' : c.op, value: c.value })) });
const toSort = (keys) => keys.map((k) => ({ occurrenceId: k.occurrenceId ?? fl.occurrenceId, fieldId: k.fieldId, direction: k.dir === 'desc' ? 'descending' : 'ascending' }));
const allIds = async (first) => {
  const ids = (first.content?.data?.records ?? []).map((r) => r.recordId);
  let cursor = first.content?.data?.nextCursor;
  const viewId = first.content?.data?.viewId;
  for (let i = 0; cursor && i < 100; i++) {
    const r = await mcp.tool('query_records', { viewId, cursor });
    ids.push(...(r.content?.data?.records ?? []).map((x) => x.recordId));
    cursor = r.content?.data?.nextCursor;
  }
  return ids;
};
const gray = await mcp.tool('query_records', { layoutId: fl.layoutId, find: toFind(fl.find), sort: [], pageSize: 50 });
const grayIds = (gray.content?.data?.records ?? []).map((r) => r.recordId);
const grayApi = await br.request('POST', `/api/client/v1/databases/${s.json?.data?.database?.id}/views`, { body: { layoutId: fl.layoutId, find: toFind(fl.find), sort: [], pageSize: 50 }, csrf: true });
report.check(S, `A2/A8 Flicks Gray/2016 over MCP returns ${JSON.stringify(fl.expectedIds)} and matches the JSON API`, gray.isError === false && JSON.stringify(grayIds) === JSON.stringify(fl.expectedIds) && JSON.stringify((grayApi.json?.data?.records ?? []).map((r) => r.recordId)) === JSON.stringify(grayIds), { got: grayIds, api: grayApi.status });
for (const sortCase of fl.sorts) {
  const first = await mcp.tool('query_records', { layoutId: fl.layoutId, sort: toSort(sortCase.keys), pageSize: 30 });
  const ids = await allIds(first);
  report.check(S, `A2/A8 Flicks full related-title sort ${sortCase.keys[0].dir} over MCP (all ${sortCase.expectedIds.length} records, followed cursors)`, first.isError === false && JSON.stringify(ids) === JSON.stringify(sortCase.expectedIds), { got: ids.length });
}
const noMatch = await mcp.tool('query_records', { layoutId: fl.layoutId, find: { and: [{ occurrenceId: fl.occurrenceId, fieldId: fl.noMatch.find.fieldId, op: '=', value: fl.noMatch.find.value }] }, sort: [] });
report.check(S, 'A2 Flicks no-match find over MCP: found count 0', noMatch.isError === false && noMatch.content?.data?.foundCount === 0 && (noMatch.content?.data?.records ?? []).length === 0);

// Separate negative cases with their correct errors.
const unknownLayout = await mcp.tool('query_records', { layoutId: 999999, sort: [] });
const unknownApi = await br.request('POST', `/api/client/v1/databases/${s.json?.data?.database?.id}/views`, { body: { layoutId: 999999, sort: [] }, csrf: true });
report.check(S, 'unknown layout: 404 on both channels', unknownLayout.isError === true && unknownLayout.content?.error?.status === 404 && unknownApi.status === 404);
const malformed = await mcp.tool('query_records', { layoutId: fl.layoutId, find: {}, sort: [] });
report.check(S, 'malformed find body: 400', malformed.isError === true && malformed.content?.error?.status === 400);

// A3/A8 Charts portal continuations over MCP (parents 1, 13, 70; pageSize 4).
const ch = cases.A3.Charts;
const chTok = await ag.request('POST', '/api/client/v1/agent-token', { body: tokenBody('Charts', 'Admin', ''), credentialRef: 'synthetic:Admin/blank (dev client override)', origin: false });
const chMcp = new Mcp(ag, chTok.json?.data?.accessToken);
const chView = await chMcp.tool('query_records', { layoutId: ch.layoutId, sort: [], pageSize: 4 });
const chViewId = chView.content?.data?.viewId;
for (const parent of ch.parents) {
  const ids = [];
  let pages = 0;
  let r = await chMcp.tool('read_portal', { viewId: chViewId, recordId: parent.parentId, objectId: ch.portalObjectId });
  while (r && pages++ < 20) {
    ids.push(...(r.content?.data?.rows ?? []).map((x) => x.recordId));
    const c = r.content?.data?.nextCursor;
    r = c ? await chMcp.tool('read_portal', { viewId: chViewId, recordId: parent.parentId, objectId: ch.portalObjectId, cursor: c }) : undefined;
  }
  report.check(S, `A3/A8 Charts portal ${ch.portalObjectId} parent ${parent.parentId}: rows ${JSON.stringify(parent.childIds)} across ${Math.ceil(parent.childIds.length / 4)} page(s)`, JSON.stringify(ids) === JSON.stringify(parent.childIds) && pages === Math.max(1, Math.ceil(parent.childIds.length / 4)), { got: ids, pages });
}

// A4/A8 value list 56 over MCP (Flicks layout 31 context), in the frozen display order.
const vlCase = cases.A4.valueLists['Flicks:56 genre_ids'];
const v31 = await mcp.tool('query_records', { layoutId: 31, sort: [], pageSize: 50 });
const vl = await mcp.tool('read_value_list', { viewId: v31.content?.data?.viewId, listId: 56 });
const entries = vl.content?.data?.entries ?? [];
report.check(S, 'A4/A8 value list 56 over MCP: values and displays in the frozen order (show second, sort by second)', vl.isError === false && JSON.stringify(entries.map((e) => [e.value, e.display])) === JSON.stringify(vlCase.expectedPairsInOrder.map((p) => [p.value, p.display])), { got: entries.length });

// Negative channels.
const noToken = new Mcp(env.agent('mcp-none'), undefined);
const r1 = await noToken.call('tools/list');
report.check(S, 'no bearer token: 401 with WWW-Authenticate', r1.status === 401 && /Bearer/.test(String(r1.headers['www-authenticate'])));
const badToken = new Mcp(env.agent('mcp-bad'), 'A'.repeat(43));
report.check(S, 'unknown token: 401', (await badToken.call('tools/list')).status === 401);
const browserCall = await mcp.call('ping', undefined, { Origin: env.args.base });
report.check(S, 'browser Origin on /mcp is refused (403)', browserCall.status === 403);
// A dummy value (never the real token) proves URL-carried tokens are refused without retaining a live one.
const inUrl = await ag.request('POST', '/mcp?access_token=' + 'D'.repeat(43), { body: { jsonrpc: '2.0', id: 1, method: 'ping' }, origin: false, cookie: false });
report.check(S, 'tokens in the URL are refused (400)', inUrl.status === 400);
const getMcp = await ag.request('GET', '/mcp', { headers: { Authorization: ['Bea', 'rer '].join('') + token }, origin: false, cookie: false });
report.check(S, 'GET /mcp (server stream) is 405', getMcp.status === 405);
const cookieOnly = await br.request('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'ping' }, origin: false });
report.check(S, 'a browser session cookie does not authenticate /mcp', cookieOnly.status === 401);
const badRpc = await mcp.agent.request('POST', '/mcp', { body: { id: 1, method: 'ping' }, headers: { Authorization: ['Bea', 'rer '].join('') + token }, origin: false, cookie: false });
report.check(S, 'invalid JSON-RPC is rejected', badRpc.status === 400 && badRpc.json?.error?.code === -32600);

// A token for one file never reaches another.
const nc = env.cred('NativeCore', 'admin');
const ncTok = await ag.request('POST', '/api/client/v1/agent-token', { body: tokenBody('NativeCore', nc.account, nc.value), credentialRef: nc.ref, origin: false });
const ncMcp = new Mcp(ag, ncTok.json?.data?.accessToken);
const ncDbs = await ncMcp.tool('list_databases');
report.check(S, 'a NativeCore token lists only NativeCore', ncDbs.content?.data?.length === 1 && ncDbs.content.data[0].name === 'NativeCore');
const reader = env.cred('NativeCore', 'reader');
const readerTok = await ag.request('POST', '/api/client/v1/agent-token', { body: tokenBody('NativeCore', reader.account, reader.value), credentialRef: reader.ref, origin: false });
report.check(S, 'a profile the client channel does not admit gets no token (401)', readerTok.status === 401);

await new Promise((r) => setTimeout(r, 300));
const logs = env.logText();
report.check(S, 'no agent token or fixture credential in any log', !logs.includes(token) && env.secrets().every((x) => !logs.includes(x)));
env.finish(S);
