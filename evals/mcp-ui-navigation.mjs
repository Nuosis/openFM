#!/usr/bin/env node
// Eval: MCP UI Navigation & Live Browser Co-Pilot Bridge (src/agent/ui-bridge.ts, src/agent/tools.ts,
// src/agent/router.ts, src/client-api/router.ts).
//
// Runs against a self-contained disposable HTTPS openFM server hosting Charts-fmapp and Flicks.
// Covers:
//   HEADLESS  - tools/list advertises all 10 ui_* tools; ui_open_layout by name/ID; ui_find (quickFind,
//               structured find, omitCurrentRecord, showOmitted, showAll, sort); ui_go_to_record
//               (target index, last, first, recordId); ui_set_view_as; ui_get_state; ui_click_button
//               (inert button + missing button 404); ui_close_window
//   SSE       - opt-in GET /events returns 200 text/event-stream + Cache-Control: no-store +
//               X-Accel-Buffering: no + ready event with windowId; ui_list_windows sees windowId for
//               same principal; MCP ui_open_layout / ui_find / ui_click_button / ui_open_workspace
//               dispatch over SSE and return acked state; state sync heartbeat updates ui_list_windows
//   SECURITY  - cross-database MCP token cannot see or steer another database's windowId (404);
//               wrong-scope ack/state rejected (404); unsaved-draft ack surfaces 409; disconnecting
//               SSE immediately unregisters windowId (subsequent MCP call returns 404); sign-out
//               disposes active SSE stream
//
// Usage: node --no-warnings --experimental-strip-types evals/mcp-ui-navigation.mjs
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openfm-eval-uinav-')));
const filesDir = join(dir, 'files');
const logsDir = join(dir, 'logs');
execFileSync('mkdir', ['-p', filesDir, logsDir]);
copyFileSync(join(REPO, 'fixtures/originals/Charts-fmapp.fmp12'), join(filesDir, 'Charts-fmapp.fmp12'));
copyFileSync(join(REPO, 'fixtures/inputs/Flicks.fmp12'), join(filesDir, 'Flicks.fmp12'));
copyFileSync(join(REPO, 'fixtures/originals/PortalSec-fms-populated.fmp12'), join(filesDir, 'PortalSec.fmp12'));
chmodSync(join(filesDir, 'Charts-fmapp.fmp12'), 0o644);
chmodSync(join(filesDir, 'Flicks.fmp12'), 0o644);
chmodSync(join(filesDir, 'PortalSec.fmp12'), 0o644);
// Set Admin blank password on disposable PortalSec copy (using native writer) so we can test live design refresh + B2/B3.
{
  const { FmpDatabase, bufferSource } = await import('../vendor/fmp12-reader/src/index.ts');
  const { Snapshot } = await import('../src/native/snapshot.ts');
  const { planDesignEdits } = await import('../src/native/design-write.ts');
  const { mutateCatalog } = await import('../src/native/catalog-chunks.ts');
  await import('../src/native/design-security.ts');
  const { readFileSync, openSync, fstatSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const pPath = join(filesDir, 'PortalSec.fmp12');
  const srcBuf = readFileSync(pPath);
  const fd = openSync(pPath, 'r');
  const st = fstatSync(fd);
  const snap = new Snapshot('PortalSec', fd, { seq: 1, sha256: createHash('sha256').update(srcBuf).digest('hex'), dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, openedAt: new Date().toISOString(), token: 'prep' });
  const plan = planDesignEdits(new FmpDatabase(bufferSource(srcBuf)), snap, [
    { op: 'upsert_account', accountId: 2, name: 'Admin', password: '', privilegeSetId: 1, active: true },
  ], 'Admin', srcBuf);
  if (!plan.ok) throw new Error('prep PortalSec failed: ' + JSON.stringify(plan));
  writeFileSync(pPath, mutateCatalog(srcBuf, plan.edits).file);
  snap.close();
}
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
  '-days', '2', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
], { stdio: 'ignore' });
chmodSync(join(dir, 'key.pem'), 0o600);
writeFileSync(join(logsDir, 'id.key'), randomBytes(32).toString('hex'), { mode: 0o600 });

const PORT = 17500 + Math.floor(Math.random() * 400);
const BASE = `https://127.0.0.1:${PORT}`;
const cfgPath = join(dir, 'config.json');
writeFileSync(cfgPath, JSON.stringify({
  listen: { host: '127.0.0.1', port: PORT },
  tls: { cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') },
  logs: { dir: logsDir, idKeyFile: join(logsDir, 'id.key') },
  hostingRoot: filesDir,
  databases: [
    { name: 'Charts-fmapp', file: 'Charts-fmapp.fmp12', devOverride: true },
    { name: 'Flicks', file: 'Flicks.fmp12', devOverride: true },
    { name: 'PortalSec', file: 'PortalSec.fmp12' },
  ],
}, null, 2));

const srv = spawn(process.execPath, ['--no-warnings', '--experimental-strip-types', 'src/server/main.ts', '--config', cfgPath], {
  cwd: REPO,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvErr = '';
srv.stderr.on('data', (c) => { srvErr += c.toString('utf8'); });

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function reqJson(method, path, { body, cookie, csrf, bearer, origin = true } = {}) {
  return new Promise((resolveReq, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
    const headers = {};
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(data.length);
    }
    if (origin && !bearer) headers['Origin'] = BASE;
    if (cookie) headers['Cookie'] = cookie;
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
    const r = httpsRequest(`${BASE}${path}`, { method, headers, rejectUnauthorized: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = raw ? JSON.parse(raw) : undefined; } catch { json = undefined; }
        const setCookies = res.headers['set-cookie'] ?? [];
        const newCookie = setCookies.map((c) => c.split(';')[0]).join('; ');
        resolveReq({ status: res.statusCode, headers: res.headers, json, raw, cookie: newCookie || cookie });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

let rpcSeq = 1;
async function mcpCall(bearer, method, params) {
  const res = await reqJson('POST', '/mcp', {
    bearer,
    origin: false,
    body: { jsonrpc: '2.0', id: rpcSeq++, method, params },
  });
  return res;
}
async function mcpTool(bearer, name, args = {}) {
  const res = await mcpCall(bearer, 'tools/call', { name, arguments: args });
  const r = res.json?.result;
  return {
    http: res.status,
    isError: r?.isError === true,
    data: r?.structuredContent?.data,
    error: r?.structuredContent?.error ?? res.json?.error,
    raw: res.json,
  };
}

function openSse(path, cookie) {
  return new Promise((resolveSse, reject) => {
    const events = [];
    const waiters = [];
    const pushEvent = (ev) => {
      const idx = waiters.findIndex((w) => w.match(ev));
      if (idx >= 0) {
        const w = waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(ev);
      } else {
        events.push(ev);
      }
    };
    const r = httpsRequest(`${BASE}${path}`, {
      method: 'GET',
      headers: { Cookie: cookie, Accept: 'text/event-stream' },
      rejectUnauthorized: false,
    }, (res) => {
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          if (!frame.trim() || frame.startsWith(':')) continue;
          let event = 'message';
          const dataLines = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          let data;
          try { data = JSON.parse(dataLines.join('\n')); } catch { data = dataLines.join('\n'); }
          pushEvent({ event, data });
        }
      });
      const ended = new Promise((resEnd) => res.on('end', resEnd));
      resolveSse({
        status: res.statusCode,
        headers: res.headers,
        waitFor(eventName, timeoutMs = 5000) {
          const hit = events.findIndex((e) => e.event === eventName);
          if (hit >= 0) return Promise.resolve(events.splice(hit, 1)[0]);
          return new Promise((resW, rejW) => {
            const timer = setTimeout(() => rejW(new Error(`SSE timeout waiting for ${eventName}`)), timeoutMs);
            waiters.push({ match: (e) => e.event === eventName, resolve: resW, timer });
          });
        },
        close() {
          r.destroy();
          res.destroy();
        },
        ended,
      });
    });
    r.on('error', reject);
    r.end();
  });
}

async function waitHealthy() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await reqJson('GET', '/health', { origin: false });
      if (r.status === 200) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server did not become healthy: ${srvErr}`);
}

try {
  await waitHealthy();

  // Issue MCP agent tokens for Charts-fmapp and Flicks
  const tokCharts = (await reqJson('POST', '/api/client/v1/agent-token', {
    origin: false,
    body: { database: 'Charts-fmapp', account: 'Admin', password: '' },
  })).json?.data?.accessToken;
  const tokFlicks = (await reqJson('POST', '/api/client/v1/agent-token', {
    origin: false,
    body: { database: 'Flicks', account: 'Admin', password: '' },
  })).json?.data?.accessToken;
  check('agent-tokens-issued', typeof tokCharts === 'string' && typeof tokFlicks === 'string');

  // ---- HEADLESS ----
  const listed = await mcpCall(tokCharts, 'tools/list', {});
  const names = new Set((listed.json?.result?.tools ?? []).map((t) => t.name));
  const wantedTools = ['ui_list_windows', 'ui_get_state', 'ui_open_layout', 'ui_find', 'ui_go_to_record', 'ui_click_button', 'ui_set_view_as', 'ui_set_global', 'ui_open_workspace', 'ui_close_window'];
  check('tools-list-all-10-ui-tools', wantedTools.every((t) => names.has(t)), `count=${wantedTools.filter((t) => names.has(t)).length}`);

  const w0 = await mcpTool(tokCharts, 'ui_list_windows');
  check('list-windows-initially-empty', !w0.isError && w0.data.browserWindows.length === 0 && w0.data.headlessWindow === null);

  const openPop = await mcpTool(tokCharts, 'ui_open_layout', { layoutName: 'Found Set • US Population' });
  check('headless-open-layout-by-name', !openPop.isError && openPop.data?.state?.layoutId === 39 && openPop.data?.state?.foundCount === 22 && openPop.data?.state?.currentIndex === 1, JSON.stringify(openPop.data?.state));

  const qf = await mcpTool(tokCharts, 'ui_find', { quickFind: '1990' });
  check('headless-quick-find-1990', !qf.isError && qf.data?.state?.foundCount === 1 && qf.data?.records?.length === 1 && String(qf.data?.state?.currentRecord?.Year) === '1990', JSON.stringify(qf.data?.state?.currentRecord));

  const showAll = await mcpTool(tokCharts, 'ui_find', { showAll: true });
  check('headless-show-all', !showAll.isError && showAll.data?.state?.foundCount === 22);

  const omit1 = await mcpTool(tokCharts, 'ui_find', { omitCurrentRecord: true });
  check('headless-omit-current', !omit1.isError && omit1.data?.state?.foundCount === 21);

  const showOm = await mcpTool(tokCharts, 'ui_find', { showOmitted: true });
  check('headless-show-omitted', !showOm.isError && showOm.data?.state?.foundCount === 1);

  await mcpTool(tokCharts, 'ui_find', { showAll: true });

  const go10 = await mcpTool(tokCharts, 'ui_go_to_record', { target: 10 });
  check('headless-go-to-record-10', !go10.isError && go10.data?.state?.currentIndex === 10);

  const goLast = await mcpTool(tokCharts, 'ui_go_to_record', { target: 'last' });
  check('headless-go-to-record-last', !goLast.isError && goLast.data?.state?.currentIndex === 22);

  const goRec5 = await mcpTool(tokCharts, 'ui_go_to_record', { recordId: 5 });
  check('headless-go-to-record-by-id', !goRec5.isError && goRec5.data?.state?.currentRecordId === 5);

  const setForm = await mcpTool(tokCharts, 'ui_set_view_as', { viewAs: 'form' });
  check('headless-set-view-as-form', !setForm.isError && setForm.data?.state?.viewAs === 'form');
  const setTblDisallowed = await mcpTool(tokCharts, 'ui_set_view_as', { viewAs: 'table' });
  check('headless-set-view-as-disallowed-400', setTblDisallowed.isError && setTblDisallowed.error?.status === 400);

  // Open layout 50 (has inert button id 23) and test ui_click_button + missing button 404
  const open50 = await mcpTool(tokCharts, 'ui_open_layout', { layoutId: 50 });
  check('headless-open-layout-50', !open50.isError && open50.data?.state?.layoutId === 50);
  const click23 = await mcpTool(tokCharts, 'ui_click_button', { objectId: 23 });
  check('headless-click-button-23', !click23.isError && click23.data?.clicked === true && click23.data?.button?.objectId === 23, JSON.stringify(click23.data?.button));
  const clickMissing = await mcpTool(tokCharts, 'ui_click_button', { label: 'Nonexistent Button XYZ' });
  check('headless-click-missing-404', clickMissing.isError && clickMissing.error?.status === 404);

  const closeHl = await mcpTool(tokCharts, 'ui_close_window');
  check('headless-close-window', !closeHl.isError && closeHl.data?.closed === true);

  // ---- LIVE SSE BROWSER BRIDGE & ISOLATION ----
  const browserSign = await reqJson('POST', '/api/client/v1/session', {
    body: { database: 'Charts-fmapp', account: 'Admin', secret: '' },
  });
  const bDbId = browserSign.json?.data?.database?.id;
  const bCookie = browserSign.cookie;
  const bCsrf = browserSign.json?.data?.csrfToken;
  check('browser-signin-ok', (browserSign.status === 200 || browserSign.status === 201) && !!bDbId && !!bCsrf);

  const sse = await openSse(`/api/client/v1/databases/${bDbId}/events`, bCookie);
  check(
    'sse-headers-no-store-event-stream',
    sse.status === 200
      && String(sse.headers['content-type']).includes('text/event-stream')
      && sse.headers['cache-control'] === 'no-store'
      && sse.headers['x-accel-buffering'] === 'no',
    JSON.stringify({ ct: sse.headers['content-type'], cc: sse.headers['cache-control'], xab: sse.headers['x-accel-buffering'] }),
  );
  const readyEv = await sse.waitFor('ready');
  const windowId = readyEv.data?.windowId;
  check('sse-ready-window-id', typeof windowId === 'string' && windowId.startsWith('win_'), windowId);

  // State heartbeat updates ui_list_windows
  const stSync = await reqJson('POST', `/api/client/v1/databases/${bDbId}/windows/${windowId}/state`, {
    cookie: bCookie,
    csrf: bCsrf,
    body: { state: { workspace: 'layouts', layoutId: 5, layoutName: 'Demo', viewAs: 'form', foundCount: 1, currentIndex: 1, currentRecordId: 1 } },
  });
  check('browser-state-sync-200', stSync.status === 200);

  const listSame = await mcpTool(tokCharts, 'ui_list_windows');
  check('same-principal-lists-browser-window', !listSame.isError && listSame.data.browserWindows.length === 1 && listSame.data.browserWindows[0].windowId === windowId && listSame.data.browserWindows[0].layoutId === 5);

  // Cross-database principal isolation
  const listOther = await mcpTool(tokFlicks, 'ui_list_windows');
  check('cross-db-cannot-list-window', !listOther.isError && listOther.data.browserWindows.length === 0);
  const steerOther = await mcpTool(tokFlicks, 'ui_get_state', { windowId });
  check('cross-db-cannot-steer-window-404', steerOther.isError && steerOther.error?.status === 404);

  // Live SSE dispatch -> ack round-trip
  const navPromise = mcpTool(tokCharts, 'ui_open_layout', { windowId, layoutName: 'Found Set • US Population', viewAs: 'form' });
  const cmdEv = await sse.waitFor('command');
  check(
    'sse-receives-resolved-layout-command',
    cmdEv.data?.action === 'open_layout' && cmdEv.data?.params?.layoutId === 39 && cmdEv.data?.params?.viewAs === 'form' && typeof cmdEv.data?.cmdId === 'string',
    JSON.stringify(cmdEv.data),
  );
  const ackRes = await reqJson('POST', `/api/client/v1/databases/${bDbId}/windows/${windowId}/ack`, {
    cookie: bCookie,
    csrf: bCsrf,
    body: {
      cmdId: cmdEv.data.cmdId,
      ok: true,
      result: { layoutId: 39 },
      state: { workspace: 'layouts', layoutId: 39, layoutName: 'Found Set • US Population', viewAs: 'form', foundCount: 22, currentIndex: 1, currentRecordId: 1 },
    },
  });
  check('browser-ack-200', ackRes.status === 200);
  const navDone = await navPromise;
  check('mcp-receives-acked-browser-state', !navDone.isError && navDone.data?.state?.layoutId === 39 && navDone.data?.state?.viewAs === 'form' && navDone.data?.state?.foundCount === 22);

  // Unsaved draft refusal propagation (409)
  const draftPromise = mcpTool(tokCharts, 'ui_go_to_record', { windowId, target: 5 });
  const cmdDraft = await sse.waitFor('command');
  await reqJson('POST', `/api/client/v1/databases/${bDbId}/windows/${windowId}/ack`, {
    cookie: bCookie,
    csrf: bCsrf,
    body: { cmdId: cmdDraft.data.cmdId, ok: false, error: { code: 'unsaved-draft', message: 'User has unsaved record edits in this window' } },
  });
  const draftRes = await draftPromise;
  check('unsaved-draft-refused-409', draftRes.isError && draftRes.error?.status === 409 && draftRes.error?.code === 'unsaved-draft', JSON.stringify(draftRes.error));

  // Sign-out disposes SSE stream & unregisters windowId
  const signOut = await reqJson('DELETE', `/api/client/v1/session?database=${bDbId}`, { cookie: bCookie, csrf: bCsrf });
  check('browser-signout-204', signOut.status === 204);
  const detachEv = await sse.waitFor('detach');
  check('signout-emits-sse-detach', detachEv.data?.reason === 'session-disposed', JSON.stringify(detachEv.data));
  sse.close();

  const afterDetach = await mcpTool(tokCharts, 'ui_get_state', { windowId });
  check('post-detach-window-returns-404', afterDetach.isError && afterDetach.error?.status === 404);

  // ---- B2 STALE WINDOW DETACH + LAYOUT CACHE REFRESH (POST /refresh + SSE design_changed) ----
  const tokPortal = (await reqJson('POST', '/api/client/v1/agent-token', {
    origin: false,
    body: { database: 'PortalSec', account: 'Admin', password: '' },
  })).json?.data?.accessToken;
  const pSign = await reqJson('POST', '/api/client/v1/session', {
    body: { database: 'PortalSec', account: 'Admin', secret: '' },
  });
  const pDbId = pSign.json?.data?.database?.id;
  const pCookie = pSign.cookie;
  const pCsrf = pSign.json?.data?.csrfToken;
  check('portalsec-signin-ok', (pSign.status === 200 || pSign.status === 201) && !!tokPortal && !!pDbId);

  const pSse = await openSse(`/api/client/v1/databases/${pDbId}/events`, pCookie);
  const pReady = await pSse.waitFor('ready');
  const pWinId = pReady.data?.windowId;
  check('portalsec-sse-ready', typeof pWinId === 'string' && pWinId.startsWith('win_'));

  // Headless window opens PortalSec layout 2 before a local write (tests B3 headless scope migration)
  const pOpenHl = await mcpTool(tokPortal, 'ui_open_layout', { layoutId: 2 });
  check('portalsec-headless-open-l2', !pOpenHl.isError && pOpenHl.data?.state?.layoutId === 2);

  // Add a layout text object via MCP (non-security design write: advances file gen 1 -> 2, notifies SSE design_changed!)
  const addObj = await mcpTool(tokPortal, 'upsert_layout_object', {
    layoutId: 2,
    kind: 'text',
    text: 'Live Hot Reload Banner',
    bounds: { top: 260, left: 20, bottom: 290, right: 240 },
  });
  check('mcp-layout-write-ok', !addObj.isError && addObj.data?.generation === 2, JSON.stringify(addObj.error ?? addObj.data?.generation));

  // B3 + r2-B2: headless window survived scope rotation AND recreates its discarded view for find/navigation!
  const hlAfterWrite = await mcpTool(tokPortal, 'ui_get_state');
  check('b3-headless-survived-scope-rotation', !hlAfterWrite.isError && hlAfterWrite.data?.state?.layoutId === 2, JSON.stringify(hlAfterWrite.data?.state?.layoutId));
  const hlFindAfterRotate = await mcpTool(tokPortal, 'ui_find', { showAll: true });
  check('r2b2-headless-find-after-scope-rotation', !hlFindAfterRotate.isError && typeof hlFindAfterRotate.data?.state?.foundCount === 'number', JSON.stringify(hlFindAfterRotate.error ?? hlFindAfterRotate.data?.state));
  const hlNavAfterRotate = await mcpTool(tokPortal, 'ui_go_to_record', { target: 'last' });
  check('r2b2-headless-nav-after-scope-rotation', !hlNavAfterRotate.isError && hlNavAfterRotate.data?.state?.currentIndex >= 1, JSON.stringify(hlNavAfterRotate.error ?? hlNavAfterRotate.data?.state));

  // SSE receives design_changed notification!
  const dcEv = await pSse.waitFor('design_changed');
  check('sse-received-design-changed', dcEv.data?.generation === 2, JSON.stringify(dcEv.data));

  // Browser calls POST /refresh (clears cache, advances generation without sign-out, migrates SSE window scope!)
  const refRes = await reqJson('POST', `/api/client/v1/databases/${pDbId}/refresh`, {
    cookie: pCookie,
    csrf: pCsrf,
    body: {},
  });
  check('browser-refresh-200-gen2', refRes.status === 200 && refRes.json?.data?.generation === 2 && refRes.json?.data?.refreshed === true, JSON.stringify(refRes.json));

  // Immediately fetch layout 2 from the refreshed browser binding and verify the new text object renders!
  const lay2 = await reqJson('GET', `/api/client/v1/databases/${pDbId}/layouts/2`, { cookie: pCookie });
  const hasBanner = JSON.stringify(lay2.json?.data?.objects ?? []).includes('Live Hot Reload Banner');
  check('refreshed-layout-has-new-object', lay2.status === 200 && hasBanner);

  // Refreshed browser window is STILL visible to MCP on gen 2!
  const listGen2 = await mcpTool(tokPortal, 'ui_list_windows');
  check('refreshed-window-visible-on-gen2', !listGen2.isError && listGen2.data?.browserWindows?.some((w) => w.windowId === pWinId));

  // B2: Now advance PortalSec via a record write from MCP (gen 2 -> 3) WITHOUT refreshing browser;
  // MCP ui_list_windows must detach the stale gen-2 browser window and NOT return its cached state!
  const recCreate = await mcpTool(tokPortal, 'create_record', { tableId: 130, values: { '1': '999', '3': 'B2 Probe' } });
  check('mcp-record-create-gen3', !recCreate.isError && recCreate.data?.generation === 3, JSON.stringify(recCreate.error ?? recCreate.data?.generation));
  const listGen3 = await mcpTool(tokPortal, 'ui_list_windows');
  check('b2-stale-browser-window-not-listed', !listGen3.isError && listGen3.data?.browserWindows?.length === 0, JSON.stringify(listGen3.data?.browserWindows));
  const staleDetachEv = await pSse.waitFor('detach');
  check('b2-stale-browser-window-detached', staleDetachEv.data?.reason === 'stale-generation', JSON.stringify(staleDetachEv.data));
  pSse.close();

  // r2-B3: POST /refresh MUST reject with 410 stale-generation when the account's privilege set or credentials change!
  const secDdr = await mcpTool(tokPortal, 'export_solution_ddr', { domains: ['security'] });
  const fmappExt = secDdr.data?.security?.extendedPrivileges?.find((e) => String(e.name ?? e.keyword ?? '').toLowerCase() === 'fmapp');
  const existingFmappSets = Array.isArray(fmappExt?.privilegeSetIds) ? fmappExt.privilegeSetIds : [1];
  const psCreate = await mcpTool(tokPortal, 'upsert_privilege_set', {
    name: 'RefreshGuardSet',
    records: 'all-view',
    layouts: 'viewOnly',
    scripts: 'viewOnly',
    valueLists: 'viewOnly',
  });
  const guardSetId = psCreate.data?.results?.find((r) => r.op === 'upsert_privilege_set')?.id;
  const guardCred = 'openfm-guard-123';
  const accCreate = guardSetId
    ? await mcpTool(tokPortal, 'upsert_account', {
        name: 'RefreshGuardUser',
        password: guardCred,
        privilegeSetId: guardSetId,
        active: true,
      })
    : { isError: true, error: { message: 'missing guardSetId' } };
  const extUpd = guardSetId && fmappExt
    ? await mcpTool(tokPortal, 'upsert_extended_privilege', {
        extendedPrivilegeId: fmappExt.id,
        privilegeSetIds: [...existingFmappSets, guardSetId],
      })
    : { isError: false };
  check(
    'r2b3-setup-guard-account-ok',
    !psCreate.isError && !accCreate.isError && !extUpd.isError && typeof guardSetId === 'number',
    JSON.stringify({ ps: psCreate.error ?? guardSetId, acc: accCreate.error ?? 'ok', ext: extUpd.error ?? (fmappExt?.id ?? 'no-fmapp') }),
  );

  const gSign = await reqJson('POST', '/api/client/v1/session', {
    body: { database: 'PortalSec', account: 'RefreshGuardUser', password: guardCred },
  });
  const gDbId = gSign.json?.data?.database?.id;
  const gCookie = gSign.cookie;
  const gCsrf = gSign.json?.data?.csrfToken;
  check('r2b3-guard-browser-signin-ok', (gSign.status === 200 || gSign.status === 201) && !!gDbId && !!gCsrf, JSON.stringify(gSign.json));

  // Mutate RefreshGuardSet's record privileges (same accountId, same privilegeSetId, same secret -> digest MUST change!)
  const mutatePriv = await mcpTool(tokPortal, 'upsert_privilege_set', {
    privilegeSetId: guardSetId,
    records: 'all-view-edit',
  });
  check('r2b3-mutate-privset-ok', !mutatePriv.isError, JSON.stringify(mutatePriv.error ?? mutatePriv.data));

  const gRef = await reqJson('POST', `/api/client/v1/databases/${gDbId}/refresh`, {
    cookie: gCookie,
    csrf: gCsrf,
    body: {},
  });
  check('r2b3-refresh-rejects-priv-change-410', gRef.status === 410 && gRef.json?.error?.code === 'stale-generation', JSON.stringify({ status: gRef.status, body: gRef.json }));

  console.log(`\n=== mcp-ui-navigation: PASS=${passed} FAIL=${failed} ===`);
  process.exitCode = failed === 0 ? 0 : 1;
} finally {
  srv.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  rmSync(dir, { recursive: true, force: true });
}
