// Offline eval for Wave U1A (hybrid button & trigger script runtime):
//  (a) calc script mode: prepare() without scriptMode is unchanged; script-mode Get parameters, $ / $$ variables and the
//      added text / value-list / number / JSON functions;
//  (b) Tier 1 native interpreter on a local fixture: Capps-style `Navigation` (Get ( ScriptParameter ) from the button
//      parameter, If / Else If / Else / End If, Go to Layout by name, Show/Hide Toolbars), `Order List` (Go to Layout,
//      View As, Show All Records, Go to Record, Sort Records), $local / $$global Set Variable, nested Perform Script +
//      Get ( ScriptResult ), Show Custom Dialog, Exit Script, bounded Loop;
//  (c) C3 Set Field + Commit through executeClientWrite on a temp copy (Host.open), field-permission denial, read-only;
//  (d) remote fms-wire bindings against a loopback mock Data API: Tier 1 navigation without FMS traffic, Tier 1 Set
//      Field via the Data API record PATCH, Tier 2 GET /layouts/{layout}/script/{script}?script.param=..., scriptResult,
//      session logout, 405 on read-only, fmrest denial; local refusal of the same Tier 2 script;
//  (e) executeTriggerScript: OnFirstWindowOpen, OnLayoutEnter (trigger parameter), no-trigger, 403 without script
//      privilege.
// Fixtures are opened read-only or copied to a temp directory; no live FileMaker Server is contacted.
//
// Usage: node --no-warnings evals/u1-hybrid-scripts.mjs
import { copyFileSync, fstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Snapshot } from '../src/native/snapshot.ts';
import { Host } from '../src/native/host.ts';
import { buildRemotePrincipal } from '../src/auth/read-access.ts';
import { presentationAccess } from '../src/auth/presentation-policy.ts';
import { authorizeWritePolicy } from '../src/auth/authorize.ts';
import { tablePolicyOf } from '../src/auth/record-policy.ts';
import { prepare } from '../src/calc/capabilities.ts';
import { evaluate } from '../src/calc/evaluate.ts';
import { resolverFor } from '../src/read/relationships.ts';
import { executeLayoutButtonScript, executeTriggerScript } from '../src/native/script-run.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const FIXTURES = ['PortalSec-fms-populated', 'Charts-fmapp', 'NativeCore-fms-populated'];
const SECRET = ['u1', 'Mock', '-', 'pw', '!'].join('');

let failures = 0;
let skips = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
  return ok;
}
function skip(name, why) {
  skips++;
  console.log(`SKIP ${name} — ${why}`);
}
async function section(name, fn) {
  try {
    await fn();
  } catch (err) {
    failures++;
    console.log(`FAIL ${name} (threw) — ${err?.stack ?? err}`);
  }
}
async function expectErr(fn) {
  try {
    const r = await fn();
    return { notThrown: r };
  } catch (e) {
    return e;
  }
}
const cancel = { deadline: Date.now() + 120_000, check() {} };
const q = (t) => `"${String(t).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const step = (stepId, name, params = {}) => ({ stepId, name, enabled: true, params });
const simpleName = (n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n);

// ---------------------------------------------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------------------------------------------
function openLocal(name) {
  const path = join(REPO, 'fixtures/originals', `${name}.fmp12`);
  const buf = readFileSync(path);
  const fd = openSync(path, 'r');
  const st = fstatSync(fd);
  const gen = { seq: 1, sha256: createHash('sha256').update(buf).digest('hex'), dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, openedAt: new Date().toISOString(), token: 'eval-u1' };
  return new Snapshot(name, fd, gen);
}

function adminPrincipal(snap) {
  for (const account of ['Admin', 'admin']) {
    const pr = buildRemotePrincipal(snap, account, new Uint8Array(0));
    if (pr.ok) return pr.principal;
  }
  return undefined;
}

/** A supported layout L1 whose table has a writable simple-named text field and a record, plus another supported layout L2. */
function pickContext(snap, principal) {
  const layouts = snap.presentation().catalog().layouts.filter((l) => l.capability.status === 'supported');
  const nameCount = new Map();
  for (const l of snap.presentation().catalog().layouts) nameCount.set(l.name.toLowerCase(), (nameCount.get(l.name.toLowerCase()) ?? 0) + 1);
  for (const l1 of layouts) {
    const table = snap.catalog().tables.find((t) => t.id === l1.tableId);
    if (table?.fields.some((f) => f.kind === 'calculation')) continue;
    const text = table?.fields.find((f) => f.kind === 'normal' && !f.global && f.repetitions <= 1 && f.type === 'text' && simpleName(f.name));
    if (!text) continue;
    if (authorizeWritePolicy(snap, principal, 'update', table.id).effect !== 'allow') continue;
    const l2 = layouts.find((l) => l.id !== l1.id && nameCount.get(l.name.toLowerCase()) === 1);
    if (!l2) continue;
    let record;
    for (const r of snap.scan(table.id, cancel)) { record = r; break; }
    if (!record) continue;
    const occ = snap.catalog().occurrences.find((o) => o.id === l1.occurrenceId);
    return { l1, l2, table, text, record, occ };
  }
  return undefined;
}

/**
 * Inject synthetic scripts, a Perform Script button (with its raw parameter formula) and layout triggers into an
 * in-memory snapshot instance. Nothing is written to any file.
 */
function patchSnapshot(snap, state) {
  const schema = snap.designSchema();
  const pres = snap.presentation();
  const origDesign = pres.design.bind(pres);
  const origReader = pres.readerDesigns;
  const button = (b) => ({
    id: b.id, kind: 'button', bounds: { top: 0, left: 0, bottom: 20, right: 80 }, anchors: { left: true, top: true, right: false, bottom: false },
    hide: { kind: 'none' }, conditionalRules: 0, triggers: false,
    action: { step: 'Perform Script', scriptId: b.scriptId }, capability: { status: 'supported' },
  });
  const rawButton = (b) => ({ id: b.id, kind: 'button', bounds: { top: 0, left: 0, bottom: 20, right: 80 }, action: { step: 'Perform Script', stepId: 1, scriptId: b.scriptId, ...(b.parameter !== undefined ? { parameter: b.parameter } : {}) } });
  const apply = () => {
    snap.designSchema = () => ({ ...schema, scripts: [...(schema.scripts ?? []), ...state.scripts], fileOptions: state.fileOptions });
    const copy = new Map(origReader);
    const orig = copy.get(state.layoutId);
    copy.set(state.layoutId, { ...orig, objects: [...(orig?.objects ?? []), ...state.buttons.map(rawButton)], triggers: state.triggers.map((t) => ({ event: t.event, scriptId: t.scriptId, ...(t.parameter !== undefined ? { parameter: t.parameter } : {}) })) });
    pres.readerDesigns = copy;
  };
  pres.design = (id, c) => {
    const d = origDesign(id, c);
    if (!d || id !== state.layoutId) return d;
    return { ...d, render: { ...d.render, objects: [...d.render.objects, ...state.buttons.map(button)], layoutTriggers: state.triggers.map((t) => ({ event: t.event, scriptId: t.scriptId })) } };
  };
  apply();
  return apply;
}

/** Synthetic scripts for one fixture context. */
function buildScripts(c) {
  const { l1, l2, occ, table, text } = c;
  const ids = { navigation: 9101, orderList: 9102, vars: 9103, child: 9104, loop: 9105, runaway: 9106, setField: 9107, serverSide: 9108, trigger: 9109, calc: 9110, denied: 9111 };
  const scripts = [
    { id: ids.navigation, name: 'U1 Navigation', steps: [
      step(68, 'If', { calculation: `Get ( ScriptParameter ) = ${q(l2.name)}` }),
      step(6, 'Go to Layout', { layoutDestination: 'name', layoutCalculation: 'Get ( ScriptParameter )' }),
      step(125, 'Else If', { calculation: 'Get ( ScriptParameter ) = "Original"' }),
      step(6, 'Go to Layout', { layoutDestination: 'original' }),
      step(69, 'Else'),
      step(6, 'Go to Layout', { layoutDestination: 'named', layout: { id: l1.id, name: l1.name } }),
      step(70, 'End If'),
      step(29, 'Show/Hide Toolbars', { showHide: 'hide' }),
      step(89, '# (comment)'),
    ] },
    { id: ids.orderList, name: 'U1 Order List', steps: [
      step(79, 'Freeze Window'),
      step(6, 'Go to Layout', { layoutDestination: 'named', layout: { id: l2.id, name: l2.name } }),
      step(30, 'View As', { view: 'table' }),
      step(23, 'Show All Records'),
      step(39, 'Sort Records', { noDialog: true }),
      step(16, 'Go to Record/Request/Page', { location: 'last', noDialog: true }),
    ] },
    { id: ids.vars, name: 'U1 Variables', steps: [
      step(141, 'Set Variable', { variable: '$x', value: '2' }),
      step(141, 'Set Variable', { variable: '$$count', value: '$$count + 1' }),
      step(1, 'Perform Script', { script: { id: ids.child, name: 'U1 Child' }, parameter: '$x * 3' }),
      step(141, 'Set Variable', { variable: '$r', value: 'Get ( ScriptResult )' }),
      step(87, 'Show Custom Dialog', { title: '"Result"', message: '"r=" & $r & " c=" & $$count & " x=" & $x', buttons: ['"OK"', '"Cancel"'] }),
      step(103, 'Exit Script', { calculation: '"done:" & $r' }),
      step(141, 'Set Variable', { variable: '$$never', value: '"unreached"' }),
    ] },
    { id: ids.child, name: 'U1 Child', steps: [
      // The parent's $x is not visible here ($ variables are per script); $$count is.
      step(141, 'Set Variable', { variable: '$$child', value: 'If ( IsEmpty ( $x ) ; "isolated" ; "leaked" )' }),
      step(103, 'Exit Script', { calculation: 'Get ( ScriptParameter ) + 1' }),
    ] },
    { id: ids.loop, name: 'U1 Loop', steps: [
      step(141, 'Set Variable', { variable: '$i', value: '0' }),
      step(71, 'Loop'),
      step(141, 'Set Variable', { variable: '$i', value: '$i + 1' }),
      step(72, 'Exit Loop If', { calculation: '$i >= 5' }),
      step(73, 'End Loop'),
      step(103, 'Exit Script', { calculation: '$i' }),
    ] },
    { id: ids.runaway, name: 'U1 Runaway', steps: [step(71, 'Loop'), step(89, '# spin'), step(73, 'End Loop')] },
    { id: ids.setField, name: 'U1 Set Field', steps: [
      step(76, 'Set Field', { field: { tableOccurrence: { id: occ.id, name: occ.name }, field: { id: text.id, name: text.name } }, calculation: '"U1 " & Get ( ScriptParameter )' }),
      step(75, 'Commit Records/Requests', { noDialog: true }),
      step(87, 'Show Custom Dialog', { title: '"Saved"', message: text.name }),
    ] },
    { id: ids.serverSide, name: 'U1 Server Side', steps: [
      step(28, 'Perform Find', {}),
      step(103, 'Exit Script', { calculation: 'Get ( ScriptParameter )' }),
    ] },
    { id: ids.trigger, name: 'U1 Trigger', steps: [
      step(141, 'Set Variable', { variable: '$$opened', value: '"yes:" & Get ( ScriptParameter )' }),
      step(103, 'Exit Script', { calculation: '"trig:" & Get ( ScriptParameter )' }),
    ] },
    { id: ids.calc, name: 'U1 Calc', steps: [
      step(103, 'Exit Script', { calculation: [
        'Left ( "Hello" ; 2 )',
        'Middle ( "abcdef" ; 2 ; 3 )',
        'PatternCount ( "Mississippi" ; "issi" )',
        'Substitute ( "a-b-c" ; "-" ; "+" )',
        'GetValue ( "x" & ¶ & "y" & ¶ & "z" ; 2 )',
        'Round ( 2.345 ; 2 )',
        'Mod ( -7 ; 3 )',
        'JSONGetElement ( JSONSetElement ( "{}" ; "a.b" ; 5 ; JSONNumber ) ; "a.b" )',
        'Choose ( 1 ; "zero" ; "one" )',
        'ValueCount ( "a" & ¶ & "b" & ¶ )',
        'Position ( "banana" ; "AN" ; 1 ; 2 )',
        'Floor ( -1.5 )',
        'Exact ( "a" ; "A" )',
        '10 / 4',
        'Max ( 3 ; 9 ; 4 )',
        'Get ( LayoutName )',
      ].join(' & "|" & ') }),
    ] },
    { id: ids.denied, name: 'U1 Denied Field', steps: [
      step(76, 'Set Field', { field: { tableOccurrence: { id: occ.id, name: occ.name }, field: { id: text.id, name: text.name } }, calculation: `${text.name} & "x"` }),
    ] },
  ];
  const buttons = [
    { id: 990001, scriptId: ids.navigation, parameter: q(l2.name) },
    { id: 990002, scriptId: ids.orderList },
    { id: 990003, scriptId: ids.vars },
    { id: 990004, scriptId: ids.loop },
    { id: 990005, scriptId: ids.runaway },
    { id: 990006, scriptId: ids.setField, parameter: '"button"' },
    { id: 990007, scriptId: ids.serverSide, parameter: '"srv-" & 41 + 1' },
    { id: 990008, scriptId: ids.calc },
    { id: 990009, scriptId: ids.denied },
    { id: 990010, scriptId: ids.navigation, parameter: '"Original"' },
  ];
  return { ids, scripts, buttons, expectedCalc: `He|bcd|2|a+b+c|y|2.35|2|5|one|2|4|-2|0|2.5|9|${l1.name}` };
}

function startMockFms(database) {
  const state = { requests: [], issued: [], loggedOut: [], denyDataApi: false, modId: 3 };
  const goodBasic = Buffer.from(`Admin:${SECRET}`, 'utf8').toString('base64');
  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const fm = (res, status, code, message, response = {}) => send(res, status, { response, messages: [{ code: String(code), message }] });
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const path = decodeURIComponent(url.pathname);
      const body = raw ? JSON.parse(raw) : undefined;
      state.requests.push({ method: req.method, path, query: Object.fromEntries(url.searchParams), body });
      const dataRoot = `/fmi/data/vLatest/databases/${database}`;
      if (req.method === 'POST' && path === `${dataRoot}/sessions`) {
        if (req.headers.authorization !== `Basic ${goodBasic}`) return fm(res, 401, 212, 'Invalid user account and/or password; please try again');
        const token = `tok-${state.issued.length + 1}`;
        state.issued.push(token);
        return fm(res, 200, 0, 'OK', { token });
      }
      if (req.method === 'DELETE' && path.startsWith(`${dataRoot}/sessions/`)) {
        state.loggedOut.push(path.slice(`${dataRoot}/sessions/`.length));
        return fm(res, 200, 0, 'OK');
      }
      if (path.startsWith(`${dataRoot}/layouts/`)) {
        if (!/^Bearer tok-\d+$/.test(req.headers.authorization ?? '')) return fm(res, 401, 952, 'Invalid FileMaker Data API token');
        if (state.denyDataApi) return fm(res, 401, 9, 'Insufficient privileges');
        if (req.method === 'GET' && /\/script\/[^/]+$/.test(path)) {
          return fm(res, 200, 0, 'OK', { scriptError: '0', scriptResult: `srv:${url.searchParams.get('script.param') ?? ''}` });
        }
        if (req.method === 'PATCH' && /\/records\/\d+$/.test(path)) {
          state.modId++;
          return fm(res, 200, 0, 'OK', { modId: String(state.modId) });
        }
        return fm(res, 404, 105, 'Layout is missing');
      }
      return fm(res, 404, 802, 'Unable to open file');
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, port: server.address().port })));
}

// ---------------------------------------------------------------------------------------------------------------
// Setup (read-only fixture snapshot)
// ---------------------------------------------------------------------------------------------------------------
let ctx;
for (const name of FIXTURES) {
  let snap;
  try {
    snap = openLocal(name);
  } catch {
    continue;
  }
  const principal = adminPrincipal(snap);
  if (!principal) continue;
  const c = pickContext(snap, principal);
  if (c) {
    ctx = { name, snap, principal, ...c };
    break;
  }
}
if (!check('setup-fixture-context', !!ctx, ctx ? `${ctx.name}: L1="${ctx.l1.name}" (#${ctx.l1.id}) L2="${ctx.l2.name}" (#${ctx.l2.id}) field=${ctx.text.name}` : 'no fixture with a writable text field, record and two supported layouts')) {
  process.exit(1);
}
const built = buildScripts(ctx);
const state = { layoutId: ctx.l1.id, scripts: built.scripts, buttons: built.buttons, triggers: [], fileOptions: { onFirstWindowOpen: { scriptId: built.ids.trigger } } };
const reapply = patchSnapshot(ctx.snap, state);

const audits = [];
const localShared = {
  config: { readOnly: false },
  host: { config: () => ({ name: ctx.snap.database, file: 'x', readOnly: false }), acquire: () => ({ snapshot: ctx.snap, release() {} }), currentGeneration: () => ctx.snap.generation.seq },
  logs: { id: (...p) => p.join('_'), audit: (e) => audits.push(e) },
};
const localBinding = { dbId: 'db_u1', database: ctx.snap.database, principal: ctx.principal, generation: ctx.snap.generation.seq, createdAt: Date.now(), scope: 'u1-local', sourceKind: 'local' };
let drops = 0;
const runButton = (shared, binding, objectId, extra = {}) =>
  executeLayoutButtonScript(shared, binding, { layoutId: ctx.l1.id, objectId, ...extra }, { requestId: `r-${objectId}` }, cancel, () => drops++);
const runTrigger = (shared, binding, body) => executeTriggerScript(shared, binding, body, { requestId: 'r-trigger' }, cancel, () => drops++);

// ---------------------------------------------------------------------------------------------------------------
// (a) calc script mode
// ---------------------------------------------------------------------------------------------------------------
await section('calc-script-mode', async () => {
  const occ = ctx.l1.occurrenceId;
  const plain = ['Left ( "a" ; 1 )', '$x', 'Get ( ScriptParameter )', '10 / 2', 'Get ( CurrentDate )'];
  const refused = plain.map((f) => prepare(ctx.snap, f, occ));
  check('calc-non-script-mode-unchanged', refused.every((p) => p.status === 'unsupported'), refused.map((p) => p.reason ?? p.status).join(','));
  const ok = plain.map((f) => prepare(ctx.snap, f, occ, { scriptMode: true }));
  check('calc-script-mode-admits', ok.every((p) => p.status === 'supported'), ok.map((p) => p.reason ?? p.status).join(','));
  const policy = prepare(ctx.snap, '$x', occ, { allowPolicyExtras: true });
  check('calc-policy-extras-no-variables', policy.status === 'unsupported');
  const ev = (f, host = {}, variables = new Map()) => {
    const p = prepare(ctx.snap, f, occ, { scriptMode: true });
    if (p.status !== 'supported') return `unsupported:${p.reason}`;
    return evaluate({
      resolver: resolverFor(ctx.snap), occurrenceId: occ, tableId: ctx.l1.tableId, record: undefined,
      host: { accountPrivilegeSetName: 'x', windowMode: 0, ...host }, evaluationTime: '2026-12-15T10:20:30.000Z', cancel,
      budget: { rows: 100, related: 100 }, steps: { left: 100_000 }, active: new Set(), depth: 0, variables,
    }, p);
  };
  const vars = new Map([['$a', { t: 'number', v: '4' }], ['$$g', { t: 'text', v: 'G' }]]);
  const a = ev('$A * 2 & $$G & $unset', {}, vars);
  check('calc-variables-case-insensitive-unset-empty', a.t === 'text' && a.v === '8G', JSON.stringify(a));
  const sp = ev('Get ( ScriptParameter ) & "/" & Get ( ScriptResult ) & "/" & Get ( LastError ) & "/" & Get ( SystemPlatform )', { scriptParameter: 'P', scriptResult: 'R', lastError: 0 });
  check('calc-get-script-params', sp.v === 'P/R/0/4', JSON.stringify(sp));
  const d = ev('Get ( CurrentDate )');
  const ts = ev('Get ( CurrentTimestamp )');
  check('calc-get-current-time-frozen', d.t === 'date' && d.v === '2026-12-15' && ts.v === '2026-12-15 10:20:30', `${JSON.stringify(d)} ${JSON.stringify(ts)}`);
  const json = ev('JSONSetElement ( "{\\"b\\":1}" ; [ "a[1]" ; "x" ; JSONString ] ; [ "c" ; 1 ; JSONBoolean ] )');
  check('calc-json-set-bracket-list', json.v === '{"a":[null,"x"],"b":1,"c":true}', JSON.stringify(json));
  const keys = ev('JSONListKeys ( "{\\"z\\":1,\\"a\\":{\\"k\\":2}}" ; "" ) & "|" & JSONListValues ( "[1,\\"t\\",{\\"q\\":0}]" ; "" )');
  check('calc-json-list', keys.v === 'a\rz|1\rt\r{"q":0}', JSON.stringify(keys));
  const bad = ev('JSONGetElement ( "{oops" ; "a" )');
  check('calc-json-malformed-question-mark', bad.t === 'text' && bad.v.startsWith('?'), JSON.stringify(bad));
  const vals = ev('LeftValues ( "a" & ¶ & "b" & ¶ & "c" ; 2 ) & "|" & FilterValues ( "a" & ¶ & "B" & ¶ & "c" ; "b" & ¶ & "c" ) & "|" & Code ( "ab" ) & "|" & Char ( 9800097 ) & "|" & GetAsNumber ( "abc-12.5x" )');
  check('calc-values-code-char-getasnumber', vals.v === 'a\rb\r|B\rc\r|9800097|ab|-12.5', JSON.stringify(vals));
});

// ---------------------------------------------------------------------------------------------------------------
// (b) Tier 1 on a local fixture
// ---------------------------------------------------------------------------------------------------------------
await section('tier1-local', async () => {
  const nav = await runButton(localShared, localBinding, 990001);
  check('navigation-param-if-go-to-layout-by-name', nav.executed === true && nav.mode === 'native' && nav.navigateLayoutId === ctx.l2.id && nav.scriptName === 'U1 Navigation' && nav.objectId === 990001, JSON.stringify(nav));
  const navOrig = await runButton(localShared, localBinding, 990010);
  check('navigation-else-if-original', navOrig.navigateLayoutId === ctx.l1.id, JSON.stringify(navOrig));

  const order = await runButton(localShared, localBinding, 990002);
  check('order-list-view-as-show-all-last', order.navigateLayoutId === ctx.l2.id && order.viewAs === 'table' && order.showAllRecords === true && order.navigateRecord === 'last', JSON.stringify(order));

  const v = await runButton(localShared, localBinding, 990003, { globalVariables: { $$count: '4', $$keep: 'kept' } });
  check('vars-perform-script-script-result', v.exitResult === 'done:7', JSON.stringify(v));
  check('vars-dialog', v.dialog?.title === 'Result' && v.dialog?.message === 'r=7 c=5 x=2' && v.dialog?.buttons?.join(',') === 'OK,Cancel', JSON.stringify(v.dialog));
  check('vars-globals-persist', v.globalVariables?.['$$count'] === '5' && v.globalVariables?.['$$keep'] === 'kept' && v.globalVariables?.['$$child'] === 'isolated' && !('$$never' in (v.globalVariables ?? {})), JSON.stringify(v.globalVariables));
  check('vars-locals-not-exported', !Object.keys(v.globalVariables ?? {}).some((k) => !k.startsWith('$$')), JSON.stringify(v.globalVariables));

  const badGlobals = await expectErr(() => runButton(localShared, localBinding, 990003, { globalVariables: { $local: 'x' } }));
  check('globals-input-sanitized-400', badGlobals?.status === 400, `${badGlobals?.status}/${badGlobals?.code}`);

  const loop = await runButton(localShared, localBinding, 990004);
  check('loop-exit-loop-if', loop.exitResult === '5', JSON.stringify(loop));
  const runaway = await expectErr(() => runButton(localShared, localBinding, 990005));
  check('loop-budget-bounded', runaway?.status === 501 && /script-(loop|step)-budget/.test(runaway?.code ?? ''), `${runaway?.status}/${runaway?.code}`);

  const calc = await runButton(localShared, localBinding, 990008);
  check('calc-functions-in-script', calc.exitResult === built.expectedCalc, `${calc.exitResult} want ${built.expectedCalc}`);

  const server = await expectErr(() => runButton(localShared, localBinding, 990007));
  check('local-tier2-step-refused', server?.status === 501 && server?.code === 'unsupported:script-step-unsupported', `${server?.status}/${server?.code}`);

  const notButton = await expectErr(() => runButton(localShared, localBinding, 123456789));
  check('unknown-object-404', notButton?.status === 404, `${notButton?.status}/${notButton?.code}`);

  const staleErr = await expectErr(() => runButton(localShared, { ...localBinding, generation: 99 }, 990001));
  check('stale-generation-410', staleErr?.status === 410, `${staleErr?.status}/${staleErr?.code}`);

  const needsRecord = await expectErr(() => runButton(localShared, localBinding, 990006));
  check('set-field-without-record-400', needsRecord?.status === 400, `${needsRecord?.status}/${needsRecord?.code}`);
});

// ---------------------------------------------------------------------------------------------------------------
// (c) C3 Set Field + Commit on a temp copy; field denial; read-only
// ---------------------------------------------------------------------------------------------------------------
await section('c3-set-field-local', async () => {
  // Field-permission denial and read-only refusal on the read-only fixture snapshot (no write is attempted).
  const base = tablePolicyOf({ kind: 'all-records' }, ctx.table.id);
  const pol = { ...base, fields: { ...base.fields, [String(ctx.text.id)]: 'no-access' } };
  const deniedPrincipal = { ...ctx.principal, profile: { kind: 'custom', tables: { [String(ctx.table.id)]: pol }, defaultTable: base } };
  const den = await expectErr(() => runButton(localShared, { ...localBinding, principal: deniedPrincipal }, 990009));
  check('set-field-field-permission-denied-403', den?.status === 403, `${den?.status}/${den?.code} ${den?.message ?? ''}`);
  localShared.config.readOnly = true;
  const ro = await expectErr(() => runButton(localShared, localBinding, 990006, { recordId: ctx.record.id }));
  localShared.config.readOnly = false;
  check('set-field-read-only-405', ro?.status === 405 && ro?.code === 'read-only', `${ro?.status}/${ro?.code}`);

  // Real commit through Host on a temp copy of a local-writable fixture (PortalSec-fms-populated).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'u1-scripts-')));
  const dbName = 'U1Scripts';
  copyFileSync(join(REPO, 'fixtures/originals/PortalSec-fms-populated.fmp12'), join(dir, `${dbName}.fmp12`));
  let host;
  try {
    host = await Host.open({ hostingRoot: dir, databases: [{ name: dbName, file: `${dbName}.fmp12` }] }, () => {});
    const lease = host.acquire(dbName);
    const hsnap = lease.snapshot;
    lease.release();
    const wLayout = hsnap.presentation().catalog().layouts.find((l) => l.capability.status === 'supported');
    const wTable = hsnap.catalog().tables.find((t) => t.id === wLayout.tableId);
    const wOcc = hsnap.catalog().occurrences.find((o) => o.id === wLayout.occurrenceId);
    const wField = wTable.fields.find((f) => f.kind === 'normal' && !f.global && f.type === 'text' && simpleName(f.name));
    let wRec;
    for (const r of hsnap.scan(wTable.id, cancel)) { wRec = r; break; }
    const wScript = {
      id: 9201,
      name: 'U1 Local Set Field',
      steps: [
        step(76, 'Set Field', { field: { tableOccurrence: { id: wOcc.id, name: wOcc.name }, field: { id: wField.id, name: wField.name } }, calculation: '"U1 " & Get ( ScriptParameter )' }),
        step(75, 'Commit Records/Requests', { noDialog: true }),
        step(87, 'Show Custom Dialog', { title: '"Saved"', message: wField.name }),
      ],
    };
    patchSnapshot(hsnap, {
      layoutId: wLayout.id,
      scripts: [wScript],
      buttons: [{ id: 990106, scriptId: 9201, parameter: '"button"' }],
      triggers: [],
      fileOptions: undefined,
    });
    const principal = adminPrincipal(hsnap);
    const binding = { dbId: 'db_u1h', database: dbName, principal, generation: hsnap.generation.seq, createdAt: Date.now(), scope: 'u1-host', sourceKind: 'local' };
    const shared = { config: { readOnly: false }, host, ops: { discardScope() {} }, logs: { id: (...p) => p.join('_'), audit: () => {} } };
    const before = hsnap.record(wTable.id, wRec.id, cancel);
    const res = await executeLayoutButtonScript(shared, binding, { layoutId: wLayout.id, objectId: 990106, recordId: wRec.id, ...(before?.modId !== undefined ? { expectedModId: before.modId } : {}) }, { requestId: 'r-c3' }, cancel, () => {});
    check('set-field-commit-result', res.mode === 'native' && res.recordId === wRec.id && res.values?.[wField.name] === 'U1 button' && res.dialog?.message === 'U1 button', JSON.stringify(res));
    const after = host.acquire(dbName);
    const rec = after.snapshot.record(wTable.id, wRec.id, cancel);
    after.release();
    const stored = rec?.values.get(wField.id)?.[0];
    check('set-field-durable-readback', stored?.t === 'text' && stored.v === 'U1 button' && after.snapshot.generation.seq > hsnap.generation.seq, JSON.stringify(stored));
  } finally {
    try { host?.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// (d) remote fms-wire bindings
// ---------------------------------------------------------------------------------------------------------------
await section('remote', async () => {
  const database = 'Remote U1';
  const mock = await startMockFms(database);
  try {
    let refreshes = 0;
    const wireSnap = Object.create(ctx.snap);
    wireSnap.prepareTable = async () => { refreshes++; return false; };
    wireSnap.record = () => undefined;
    wireSnap.scan = function* () {};
    const fmsHttp = {
      getRuntimeConfig: () => ({ host: '127.0.0.1', resolvedIp: '127.0.0.1', baseUrlOverride: `http://127.0.0.1:${mock.port}`, database, account: 'Admin', password: SECRET, acceptUntrustedTls: false }),
      getBindingHandle: () => ({ client: {}, snapshot: wireSnap, fileName: database, hostLabel: 'mock' }),
      acquire: () => ({ snapshot: ctx.snap, release() {} }),
    };
    const shared = {
      config: { readOnly: false },
      host: { config: () => undefined, acquire: () => { throw new Error('local host must not be used for remote bindings'); } },
      fmsHttp,
      logs: { id: (...p) => p.join('_'), audit: (e) => audits.push(e) },
    };
    const binding = { ...localBinding, scope: 'u1-remote', sourceKind: 'fms-http', sourceLabel: 'mock', readOnly: false };
    const reqs = () => mock.state.requests.length;

    const r0 = reqs();
    const nav = await runButton(shared, binding, 990001);
    check('remote-tier1-navigation-native', nav.mode === 'native' && nav.navigateLayoutId === ctx.l2.id && reqs() === r0, `${JSON.stringify(nav)} requests=${reqs() - r0}`);

    const t2 = await runButton(shared, binding, 990007);
    const scriptReq = mock.state.requests.find((r) => r.method === 'GET' && r.path.includes('/script/'));
    check('remote-tier2-data-api-script', t2.mode === 'remote-fms' && t2.scriptError === '0' && t2.exitResult === 'srv:srv-42', JSON.stringify(t2));
    check('remote-tier2-request-shape', !!scriptReq && scriptReq.path.endsWith(`/layouts/${ctx.l1.name}/script/U1 Server Side`) && scriptReq.query['script.param'] === 'srv-42', JSON.stringify(scriptReq));
    check('remote-tier2-refreshes-table', refreshes === 1, `refreshes=${refreshes}`);

    // Tier 1 Set Field on a remote binding commits through the Data API record PATCH.
    const sf = await runButton(shared, binding, 990006, { recordId: ctx.record.id });
    const patch = mock.state.requests.filter((r) => r.method === 'PATCH').at(-1);
    check('remote-tier1-set-field-patch', sf.mode === 'native' && patch?.body?.fieldData?.[ctx.text.name] === 'U1 button' && patch.path.endsWith(`/records/${ctx.record.id}`), `${JSON.stringify(sf)} ${JSON.stringify(patch?.body)}`);

    const r1 = reqs();
    const roErr = await expectErr(() => runButton(shared, { ...binding, readOnly: true }, 990007));
    check('remote-tier2-read-only-405-no-request', roErr?.status === 405 && reqs() === r1, `${roErr?.status}/${roErr?.code} requests=${reqs() - r1}`);
    shared.config.readOnly = true;
    const roErr2 = await expectErr(() => runButton(shared, binding, 990007));
    shared.config.readOnly = false;
    check('remote-tier2-server-read-only-405', roErr2?.status === 405 && reqs() === r1, `${roErr2?.status}/${roErr2?.code}`);

    mock.state.denyDataApi = true;
    const deniedErr = await expectErr(() => runButton(shared, binding, 990007));
    mock.state.denyDataApi = false;
    check('remote-tier2-fmrest-denied-403', deniedErr?.status === 403 && deniedErr?.code === 'remote-script-denied', `${deniedErr?.status}/${deniedErr?.code}`);

    // B1 regression: Go to Record [Last] followed by Set Field must NOT modify input.recordId natively.
    const navThenWrite = {
      id: 9199,
      name: 'U1 Nav Then Write',
      steps: [
        step(16, 'Go to Record/Request/Page', { location: 'last', noDialog: true }),
        step(76, 'Set Field', { field: { tableOccurrence: { id: ctx.occ.id, name: ctx.occ.name }, field: { id: ctx.text.id, name: ctx.text.name } }, calculation: '"WrongRec"' }),
      ],
    };
    state.scripts.push(navThenWrite);
    state.buttons.push({ id: 990099, scriptId: 9199 });
    reapply();
    const b1Local = await expectErr(() => runButton(localShared, localBinding, 990099, { recordId: ctx.record.id }));
    check('b1-go-to-record-then-set-field-refused-locally', b1Local?.status === 501 && b1Local?.code === 'unsupported:script-step-after-context-navigation', `${b1Local?.status}/${b1Local?.code}`);
    const b1Remote = await runButton(shared, binding, 990099, { recordId: ctx.record.id });
    check('b1-go-to-record-then-set-field-routes-tier2-remotely', b1Remote.mode === 'remote-fms' && b1Remote.scriptName === 'U1 Nav Then Write', JSON.stringify(b1Remote));

    // B3 regression: oversized remote table (no materialized snap.record) must not 404 on navigation button with recordId.
    const oversizedSnap = Object.create(ctx.snap);
    oversizedSnap.isTableOversized = () => true;
    oversizedSnap.record = () => undefined;
    oversizedSnap.prepareForLayout = async () => false;
    const oversizedShared = {
      ...shared,
      fmsHttp: {
        ...fmsHttp,
        getRuntimeConfig: () => undefined,
        acquire: () => ({ snapshot: oversizedSnap, release() {} }),
      },
    };
    const b3Nav = await runButton(oversizedShared, binding, 990001, { recordId: 99999 });
    check('b3-oversized-nav-button-succeeds-with-recordId', b3Nav.mode === 'native' && b3Nav.navigateLayoutId === ctx.l2.id, JSON.stringify(b3Nav));

    check('remote-data-api-sessions-logged-out', mock.state.issued.length > 0 && mock.state.issued.every((t) => mock.state.loggedOut.includes(t)), `issued=${mock.state.issued.length} out=${mock.state.loggedOut.length}`);
    const surfaced = JSON.stringify(audits) + String(deniedErr?.message) + String(roErr?.message);
    check('remote-secret-never-surfaced', !surfaced.includes(SECRET));
  } finally {
    await new Promise((r) => mock.server.close(r));
  }
});

// ---------------------------------------------------------------------------------------------------------------
// (e) executeTriggerScript
// ---------------------------------------------------------------------------------------------------------------
await section('triggers', async () => {
  const first = await runTrigger(localShared, localBinding, { trigger: 'OnFirstWindowOpen', layoutId: ctx.l1.id, globalVariables: { $$seed: '1' } });
  check('trigger-on-first-window-open', first.executed === true && first.trigger === 'OnFirstWindowOpen' && first.scriptId === built.ids.trigger && first.exitResult === 'trig:' && first.globalVariables?.['$$opened'] === 'yes:' && first.globalVariables?.['$$seed'] === '1', JSON.stringify(first));

  const none = await runTrigger(localShared, localBinding, { trigger: 'OnLayoutEnter', layoutId: ctx.l1.id });
  check('trigger-no-trigger', none.executed === false && none.reason === 'no-trigger', JSON.stringify(none));

  state.triggers = [{ event: 'OnLayoutEnter', scriptId: built.ids.trigger, parameter: '"enter"' }];
  reapply();
  const enter = await runTrigger(localShared, localBinding, { trigger: 'OnLayoutEnter', layoutId: ctx.l1.id, scriptId: built.ids.navigation });
  check('trigger-on-layout-enter-file-metadata-only', enter.executed === true && enter.trigger === 'OnLayoutEnter' && enter.scriptId === built.ids.trigger && enter.exitResult === 'trig:enter', JSON.stringify(enter));
  const load = await runTrigger(localShared, localBinding, { trigger: 'OnRecordLoad', layoutId: ctx.l1.id });
  check('trigger-on-record-load-absent', load.executed === false && load.reason === 'no-trigger', JSON.stringify(load));

  state.fileOptions = {};
  reapply();
  const noFirst = await runTrigger(localShared, localBinding, { trigger: 'OnFirstWindowOpen' });
  check('trigger-on-first-window-open-absent', noFirst.executed === false && noFirst.reason === 'no-trigger', JSON.stringify(noFirst));
  state.fileOptions = { onFirstWindowOpen: { scriptId: built.ids.trigger } };
  reapply();

  const badTrigger = await expectErr(() => runTrigger(localShared, localBinding, { trigger: 'OnWhatever', layoutId: ctx.l1.id }));
  check('trigger-invalid-name-400', badTrigger?.status === 400, `${badTrigger?.status}/${badTrigger?.code}`);

  // Script privilege denial: a privilege set admitted to the client without script execution (k17 not d6/d7).
  let restricted;
  for (const [id, node] of ctx.snap.security().privilegeSets?.numbered() ?? []) {
    const p = { ...ctx.principal, privilegeSetId: id, privilegeSetName: node.name ?? '', devOverride: false };
    delete p.layouts;
    const a = presentationAccess(ctx.snap, p);
    if (a.ok && a.access.grants.raw.k17 !== 'd6' && a.access.grants.raw.k17 !== 'd7') { restricted = p; break; }
  }
  if (!restricted) {
    skip('trigger-script-privilege-denied-403', `no privilege set in ${ctx.name} is admitted to the client without script execution`);
  } else {
    const den = await expectErr(() => runTrigger(localShared, { ...localBinding, principal: restricted }, { trigger: 'OnLayoutEnter', layoutId: ctx.l1.id }));
    check('trigger-script-privilege-denied-403', den?.status === 403, `${den?.status}/${den?.code}`);
    const denBtn = await expectErr(() => runButton(localShared, { ...localBinding, principal: restricted }, 990001));
    check('button-script-privilege-denied-403', denBtn?.status === 403, `${denBtn?.status}/${denBtn?.code}`);
  }
});

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}${skips ? ` (${skips} skipped)` : ''}`);
process.exit(failures === 0 ? 0 : 1);
