// Offline eval for Stream A2 (ui-record-crud-mcp-only):
//  (a) bindingCapabilities for local and fms-wire bindings;
//  (b) remote executeClientWrite create/update/delete through src/fms-wire/remote-runtime.ts against a loopback mock
//      FileMaker Data API + OData v4 server: Data API route, 409 modId conflict, 403 fmrest-denied -> OData fallback,
//      403 without an OData key, read-only refusal, auth failure without secret leakage, stale/missing runtime;
//  (c) renderChoiceControl / formatCheckboxToggle over a minimal DOM shim.
// No live FileMaker Server is contacted.
import { fstatSync, openSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { Snapshot } from '../src/native/snapshot.ts';
import { buildRemotePrincipal } from '../src/auth/read-access.ts';
import { authorizeWritePolicy } from '../src/auth/authorize.ts';
import { bindingCapabilities } from '../src/client-api/source.ts';
import { executeClientWrite } from '../src/client-api/write.ts';

const REPO = resolve(new URL('..', import.meta.url).pathname);
const SECRET = ['eval', 'Secret', '-', 'a2', '!'].join('');
const FIXTURES = ['Charts-fmapp', 'NativeCore-fms-populated', 'PrivSecA-populated', 'PortalSec-fms-populated'];

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
  return ok;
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
    await fn();
    return undefined;
  } catch (e) {
    return e;
  }
}

// =============================================================================================
// (a) bindingCapabilities
// =============================================================================================
await section('capabilities', async () => {
  const principal = { privilegeSetId: 1 };
  const local = { sourceKind: 'local', principal };
  const remote = { sourceKind: 'fms-wire', sourceLabel: 'fms:5003', principal, readOnly: true };
  const lw = bindingCapabilities(local, false);
  const lr = bindingCapabilities(local, true);
  const rw = bindingCapabilities(remote, false);
  const rr = bindingCapabilities(remote, true);
  check('cap-local-writable', lw.sourceKind === 'local' && lw.writes === true && lw.scripts === true && lw.designWrites === true && lw.readOnly === false, JSON.stringify(lw));
  check('cap-local-readonly', lr.writes === false && lr.designWrites === false && lr.readOnly === true, JSON.stringify(lr));
  check('cap-remote-writable', rw.sourceKind === 'fms-wire' && rw.sourceLabel === 'fms:5003' && rw.writes === true && rw.scripts === true && rw.readOnly === false && rw.designWrites === true, JSON.stringify(rw));
  check('cap-remote-readonly', rr.writes === false && rr.scripts === false && rr.readOnly === true, JSON.stringify(rr));
  const nonAdmin = bindingCapabilities({ ...remote, principal: { privilegeSetId: 7 } }, false);
  check('cap-remote-design-full-access-only', nonAdmin.designWrites === false && nonAdmin.writes === true, JSON.stringify(nonAdmin));
});

// =============================================================================================
// (b) remote executeClientWrite against a loopback mock FMS
// =============================================================================================
function openLocal(name) {
  const path = join(REPO, 'fixtures/originals', `${name}.fmp12`);
  const buf = readFileSync(path);
  const fd = openSync(path, 'r');
  const st = fstatSync(fd);
  const gen = { seq: 1, sha256: createHash('sha256').update(buf).digest('hex'), dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, openedAt: new Date().toISOString(), token: 'eval' };
  return new Snapshot(name, fd, gen);
}

/** First fixture/account/table where the remote principal is admitted to create, with a writable text field and a supported layout. */
function pickTarget() {
  const tried = [];
  for (const name of FIXTURES) {
    let snap;
    try {
      snap = openLocal(name);
    } catch (e) {
      tried.push(`${name}:open-failed`);
      continue;
    }
    for (const account of ['Admin', 'admin']) {
      const pr = buildRemotePrincipal(snap, account, new Uint8Array(0));
      if (!pr.ok) {
        tried.push(`${name}/${account}:${pr.reason}`);
        continue;
      }
      const layouts = snap.presentation().catalog().layouts;
      for (const table of snap.catalog().tables) {
        const text = table.fields.find((f) => f.kind === 'normal' && !f.global && f.repetitions <= 1 && f.type === 'text');
        const layout = layouts.find((l) => l.tableId === table.id && l.capability.status === 'supported');
        if (!text || !layout) continue;
        const decisions = ['create', 'update', 'delete'].map((op) => authorizeWritePolicy(snap, pr.principal, op, table.id));
        if (decisions.every((d) => d.effect === 'allow')) return { snap, principal: pr.principal, table, text, layout, name };
        tried.push(`${name}/${account}/${table.name}:${decisions.map((d) => d.reason ?? d.effect).join(',')}`);
        break;
      }
    }
  }
  return { tried };
}

function startMockFms(database, odataTable) {
  const state = { requests: [], issued: [], loggedOut: [], denyDataApi: false, modId: 3, odataPosts: [] };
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
      state.requests.push({ method: req.method, path, body, auth: req.headers.authorization });
      const dataRoot = `/fmi/data/vLatest/databases/${database}`;
      const odataRoot = `/fmi/odata/v4/${database}/${odataTable}`;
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
        const m = /\/records(?:\/(\d+))?$/.exec(path);
        if (!m) return fm(res, 404, 105, 'Layout is missing');
        if (req.method === 'POST') return fm(res, 200, 0, 'OK', { recordId: '77', modId: '0' });
        if (req.method === 'PATCH') {
          if (body?.modId !== undefined && Number(body.modId) !== state.modId) return fm(res, 500, 306, 'Record modification ID does not match');
          state.modId++;
          return fm(res, 200, 0, 'OK', { modId: String(state.modId) });
        }
        if (req.method === 'DELETE') return fm(res, 200, 0, 'OK');
      }
      if (path.startsWith(odataRoot)) {
        if (req.headers.authorization !== `Basic ${goodBasic}`) return send(res, 401, { error: { code: '212', message: 'Invalid account' } });
        if (req.method === 'POST') {
          state.odataPosts.push(body);
          return send(res, 201, { ...body, ROWID: 88, ROWMODID: 0 });
        }
        if (req.method === 'PATCH') return send(res, 200, { ...body });
        if (req.method === 'DELETE') {
          res.writeHead(204);
          return res.end();
        }
      }
      return fm(res, 404, 802, 'Unable to open file');
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, port: server.address().port })));
}

await section('remote-crud', async () => {
  const picked = pickTarget();
  if (!check('setup-remote-target', !!picked.snap, picked.snap ? `${picked.name}/${picked.table.name} via layout "${picked.layout.name}"` : picked.tried.join(' | '))) return;
  const { snap, principal, table, text, layout } = picked;
  const occ = snap.catalog().occurrences.find((o) => o.id === layout.occurrenceId);
  const database = 'Remote A2';
  const mock = await startMockFms(database, occ?.name ?? table.name);
  try {
    const audits = [];
    let refreshes = 0;
    const wireSnap = Object.create(snap);
    wireSnap.prepareTable = async () => {
      refreshes++;
      return false;
    };
    // Mock-committed rows exist only on the mock server, never in the fixture.
    wireSnap.record = () => undefined;
    wireSnap.scan = function* () {};
    let password = SECRET;
    const fmsWire = {
      enabled: true,
      getRuntimeConfig: () =>
        fmsWire.enabled
          ? { host: '127.0.0.1', resolvedIp: '127.0.0.1', baseUrlOverride: `http://127.0.0.1:${mock.port}`, database, account: 'Admin', password, acceptUntrustedTls: false }
          : undefined,
      getBindingHandle: () => (fmsWire.enabled ? { client: {}, snapshot: wireSnap, fileName: database, hostLabel: 'mock' } : undefined),
      acquire: () => ({ snapshot: snap, release: () => {} }),
    };
    const shared = {
      config: { readOnly: false },
      host: { config: () => undefined, acquire: () => { throw new Error('local host must not be used for remote writes'); } },
      fmsWire,
      logs: { id: (...parts) => parts.join('_'), audit: (e) => audits.push(e) },
    };
    let drops = 0;
    const binding = { dbId: 'db_remote', database: snap.database, principal, generation: snap.generation.seq, createdAt: Date.now(), scope: 'a2', sourceKind: 'fms-wire', sourceLabel: 'mock', readOnly: true };
    const cancel = { deadline: Date.now() + 60_000, check() {} };
    const write = (op, body, recId) => executeClientWrite(shared, binding, op, body, { requestId: `r-${op}` }, cancel, () => drops++, recId);
    const reqCount = () => mock.state.requests.length;

    // Create via Data API (field id key resolves to the field name on the wire).
    const created = await write('create', { tableId: table.id, values: { [String(text.id)]: 'A2 created' } });
    const createReq = mock.state.requests.find((r) => r.method === 'POST' && r.path.endsWith('/records'));
    check('create-data-api', created.recordId === 77 && created.tableId === table.id && created.replayed === false && created.generation === binding.generation, JSON.stringify(created));
    check('create-layout-route', !!createReq && createReq.path.endsWith(`/layouts/${layout.name}/records`), createReq?.path);
    check('create-field-name-mapping', createReq?.body?.fieldData?.[text.name] === 'A2 created' && Object.keys(createReq.body.fieldData).length === 1, JSON.stringify(createReq?.body));
    check('create-refreshes-table', refreshes === 1, `refreshes=${refreshes}`);

    // Update with matching modId, then a stale modId -> 409.
    const updated = await write('update', { tableId: table.id, expectedModId: 3, values: { [text.name]: 'A2 updated' } }, 77);
    const patchReq = mock.state.requests.filter((r) => r.method === 'PATCH').at(-1);
    check('update-data-api', updated.recordId === 77 && updated.modId === 4 && patchReq?.body?.modId === '3' && patchReq.path.endsWith(`/records/77`), JSON.stringify({ updated, body: patchReq?.body }));
    check('update-refreshes-table', refreshes === 2, `refreshes=${refreshes}`);
    const conflict = await expectErr(() => write('update', { tableId: table.id, expectedModId: 1, values: { [text.name]: 'stale' } }, 77));
    check('update-modid-conflict-409', conflict?.status === 409 && conflict?.code === 'remote-modid-conflict' && refreshes === 2, `${conflict?.status}/${conflict?.code}`);

    // Delete via Data API.
    const removed = await write('delete', { tableId: table.id }, 77);
    check('delete-data-api', removed.deleted === true && removed.recordId === 77 && mock.state.requests.some((r) => r.method === 'DELETE' && r.path.endsWith('/records/77')), JSON.stringify(removed));
    check('delete-refreshes-table', refreshes === 3, `refreshes=${refreshes}`);

    // Unknown field and calculation/unsupported field writes fail before any request.
    const before = reqCount();
    const unknown = await expectErr(() => write('create', { tableId: table.id, values: { NoSuchFieldA2: 'x' } }));
    check('unknown-field-400-no-request', unknown?.status === 400 && reqCount() === before, `${unknown?.status}/${unknown?.code}`);

    // fmrest denied (FileMaker error 9) -> OData fallback on create.
    mock.state.denyDataApi = true;
    const viaOData = await write('create', { tableId: table.id, values: { [text.name]: 'A2 odata' } });
    check('create-odata-fallback', viaOData.recordId === 88 && mock.state.odataPosts.at(-1)?.[text.name] === 'A2 odata', JSON.stringify(viaOData));
    check('create-odata-audit-route', audits.some((a) => a.stage === 'commit' && a.reason === 'remote-committed:odata'));
    // Update without an OData key returns the Data API denial unchanged.
    const noKey = await expectErr(() => write('update', { tableId: table.id, values: { [text.name]: 'x' } }, 88));
    check('update-denied-without-key-403', noKey?.status === 403 && noKey?.code === 'remote-denied', `${noKey?.status}/${noKey?.code}`);
    const withKey = await write('update', { tableId: table.id, key: 88, values: { [text.name]: 'A2 odata upd' } }, 88);
    const odataPatch = mock.state.requests.filter((r) => r.method === 'PATCH' && r.path.includes('/fmi/odata/v4/')).at(-1);
    check('update-odata-with-key', withKey.recordId === 88 && !!odataPatch && odataPatch.path.endsWith('(88)'), odataPatch?.path);

    // Browser UI update & delete over OData fallback WITHOUT explicit body.key: server resolves key from live record.
    const keyField = table.fields.find((f) => f.keyCandidate && f.read.supported);
    const fakeVals = new Map();
    if (keyField) fakeVals.set(keyField.id, [keyField.type === 'number' ? { t: 'number', v: '9001' } : { t: 'text', v: 'PK-9001' }]);
    wireSnap.record = (_tid, rid) => (rid === 89 ? { id: 89, modId: 5, values: fakeVals } : undefined);
    const autoUpd = await write('update', { tableId: table.id, expectedModId: 5, values: { [text.name]: 'A2 auto key' } }, 89);
    const autoPatch = mock.state.requests.filter((r) => r.method === 'PATCH' && r.path.includes('/fmi/odata/v4/')).at(-1);
    const wantKeySuffix = keyField ? (keyField.type === 'number' ? '(9001)' : "('PK-9001')") : '(89)';
    check('update-odata-server-resolved-key', autoUpd.recordId === 89 && !!autoPatch && autoPatch.path.endsWith(wantKeySuffix), `${autoPatch?.path} want=${wantKeySuffix}`);
    const autoDel = await write('delete', { tableId: table.id, expectedModId: 5 }, 89);
    const autoDelReq = mock.state.requests.filter((r) => r.method === 'DELETE' && r.path.includes('/fmi/odata/v4/')).at(-1);
    check('delete-odata-server-resolved-key', autoDel.deleted === true && !!autoDelReq && autoDelReq.path.endsWith(wantKeySuffix), `${autoDelReq?.path} want=${wantKeySuffix}`);
    wireSnap.record = () => undefined;

    mock.state.denyDataApi = false;

    // Read-only server refuses before any request.
    shared.config.readOnly = true;
    const ro0 = reqCount();
    const ro = await expectErr(() => write('create', { tableId: table.id, values: { [text.name]: 'x' } }));
    check('readonly-refused', ro?.status === 405 && ro?.code === 'read-only' && reqCount() === ro0, `${ro?.status}/${ro?.code}`);
    shared.config.readOnly = false;

    // Missing runtime (disconnected binding) and disabled fms-wire.
    fmsWire.enabled = false;
    const gone = await expectErr(() => write('create', { tableId: table.id, values: { [text.name]: 'x' } }));
    check('missing-runtime-409', gone?.status === 409 && gone?.code === 'stale-session', `${gone?.status}/${gone?.code}`);
    fmsWire.enabled = true;
    shared.fmsWire = undefined;
    const off = await expectErr(() => write('create', { tableId: table.id, values: { [text.name]: 'x' } }));
    check('fms-wire-disabled-501', off?.status === 501 && off?.code === 'fms-wire-disabled', `${off?.status}/${off?.code}`);
    shared.fmsWire = fmsWire;

    // Stale generation drops the binding.
    const staleBinding = { ...binding, generation: binding.generation + 5 };
    const staleErr = await expectErr(() => executeClientWrite(shared, staleBinding, 'create', { tableId: table.id, values: { [text.name]: 'x' } }, { requestId: 'r-stale' }, cancel, () => drops++));
    check('stale-generation-410-drop', staleErr?.status === 410 && drops === 1, `${staleErr?.status}/${staleErr?.code} drops=${drops}`);

    // Wrong password: 401 without the secret or the Basic credential anywhere in the error or audit trail.
    password = `${SECRET}-wrong`;
    const authErr = await expectErr(() => write('create', { tableId: table.id, values: { [text.name]: 'x' } }));
    const basic = Buffer.from(`Admin:${password}`, 'utf8').toString('base64');
    const surfaced = `${authErr?.message} ${JSON.stringify(authErr)} ${authErr?.stack} ${JSON.stringify(audits)}`;
    check('auth-failure-401', authErr?.status === 401 && authErr?.code === 'remote-auth-failed', `${authErr?.status}/${authErr?.code}`);
    check('secret-never-surfaced', !surfaced.includes(SECRET) && !surfaced.includes(basic));
    password = SECRET;

    check('data-api-sessions-logged-out', mock.state.issued.length > 0 && mock.state.issued.every((t) => mock.state.loggedOut.includes(t)), `issued=${mock.state.issued.length} out=${mock.state.loggedOut.length}`);
  } finally {
    await new Promise((r) => mock.server.close(r));
  }
});

// =============================================================================================
// (c) record controls over a minimal DOM shim
// =============================================================================================
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.attrs = new Map();
    this.children = [];
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.dataset = {};
    this.title = '';
    this.checked = false;
    this._value = undefined;
    const self = this;
    this.classList = {
      add: (c) => { if (!self.className.split(' ').includes(c)) self.className = `${self.className} ${c}`.trim(); },
      contains: (c) => self.className.split(' ').includes(c),
    };
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  append(...c) { for (const x of c) this.children.push(typeof x === 'string' ? Object.assign(new El('#text'), { textContent: x }) : x); }
  addEventListener(t, fn) { (this.listeners.get(t) ?? this.listeners.set(t, []).get(t)).push(fn); }
  fire(t, ev = {}) { for (const fn of this.listeners.get(t) ?? []) fn({ preventDefault() {}, ...ev }); }
  get value() {
    if (this.tagName === 'SELECT') return this._value ?? this.all('OPTION')[0]?.value ?? '';
    return this._value ?? this.getAttribute('value') ?? '';
  }
  set value(v) { this._value = String(v); }
  all(tag) {
    const out = [];
    for (const c of this.children) {
      if (c.tagName === tag) out.push(c);
      if (c.all) out.push(...c.all(tag));
    }
    return out;
  }
}
globalThis.document = { createElement: (t) => new El(t) };
const { renderChoiceControl, formatCheckboxToggle } = await import('../src/client/record-controls.ts');

await section('record-controls', async () => {
  check('toggle-add-first', formatCheckboxToggle('', 'Red') === 'Red');
  check('toggle-append-cr', formatCheckboxToggle('Red', 'Blue') === 'Red\rBlue');
  check('toggle-remove', formatCheckboxToggle('Red\rBlue\rGreen', 'Blue') === 'Red\rGreen');
  check('toggle-keeps-lf-separator', formatCheckboxToggle('Red\nBlue', 'Green') === 'Red\nBlue\nGreen');
  check('toggle-remove-duplicates', formatCheckboxToggle('Red\rRed\rBlue', 'Red') === 'Blue');

  const list = { status: 'ready', entries: [{ value: 'R', display: 'Red' }, { value: '-', display: '-', separator: true }, { value: 'B', display: 'Blue' }] };
  const changes = [];
  const cb = renderChoiceControl({ display: 'checkbox', label: 'Colors', list, value: 'R\rLegacy', editable: true, fieldId: 5, recordId: 9, onChange: (v) => changes.push(v) });
  const boxes = cb.all('INPUT');
  check('checkbox-group-a11y', cb.getAttribute('role') === 'group' && cb.getAttribute('aria-label') === 'Colors' && cb.getAttribute('data-field-id') === '5', cb.getAttribute('role'));
  check('checkbox-options-skip-separator-keep-unmapped', boxes.length === 3 && boxes.map((b) => b.getAttribute('value')).join(',') === 'R,B,Legacy', boxes.map((b) => b.getAttribute('value')).join(','));
  check('checkbox-initial-state', boxes[0].checked && !boxes[1].checked && boxes[2].checked);
  boxes[1].fire('change');
  check('checkbox-toggle-on', changes.at(-1) === 'R\rLegacy\rB' && boxes[1].checked && cb.classList.contains('fm-dirty'), JSON.stringify(changes));
  boxes[0].fire('change');
  check('checkbox-toggle-off', changes.at(-1) === 'Legacy\rB' && !boxes[0].checked, JSON.stringify(changes));

  const radioChanges = [];
  const rd = renderChoiceControl({ display: 'radio', label: 'Size', list, value: 'B', editable: true, onChange: (v) => radioChanges.push(v) });
  const radios = rd.all('INPUT');
  check('radio-group-role', rd.getAttribute('role') === 'radiogroup' && radios.every((r) => r.getAttribute('type') === 'radio' && r.getAttribute('name') === radios[0].getAttribute('name')));
  radios[0].checked = true;
  radios[0].fire('change');
  check('radio-select', radioChanges.at(-1) === 'R' && radios[0].checked && !radios[1].checked, JSON.stringify(radioChanges));

  for (const display of ['dropdown', 'popup']) {
    const sel = [];
    let commits = 0;
    const s = renderChoiceControl({ display, label: 'Status', list, value: 'Old', editable: true, onChange: (v) => sel.push(v), onCommit: () => commits++ });
    const opts = s.all('OPTION').map((o) => o.getAttribute('value'));
    check(`${display}-select-options`, s.tagName === 'SELECT' && opts.join(',') === ',R,B,Old' && s.value === 'Old', opts.join(','));
    s.value = 'B';
    s.fire('change');
    s.fire('keydown', { key: 's', metaKey: true });
    check(`${display}-change-and-commit`, sel.at(-1) === 'B' && commits === 1, `${JSON.stringify(sel)} commits=${commits}`);
  }

  // layout.ts ChoiceControlArgs shape: entries + onChange, no list/editable.
  const a1 = [];
  const a1el = renderChoiceControl({ display: 'checkbox', fieldId: 3, recordId: 4, value: '', entries: [{ value: 'R', display: 'Red' }], label: 'Colors', dirty: false, onChange: (v) => a1.push(v) });
  const a1box = a1el.all('INPUT')[0];
  a1box.fire('change');
  check('a1-args-shape-editable', !a1box.hasAttribute('disabled') && a1.at(-1) === 'R' && a1el.getAttribute('data-record-id') === '4', JSON.stringify(a1));

  const ro = renderChoiceControl({ display: 'checkbox', label: 'Colors', list, value: 'R', editable: false });
  check('readonly-disabled', ro.getAttribute('aria-readonly') === 'true' && ro.all('INPUT').every((i) => i.hasAttribute('disabled')));
  const na = renderChoiceControl({ display: 'popup', label: 'Status', list: { status: 'unavailable', reason: 'external' }, value: 'X', editable: true, onChange: () => {} });
  check('list-unavailable-readonly-text', na.tagName === 'DIV' && na.textContent === 'X' && na.getAttribute('aria-readonly') === 'true' && na.title.includes('external'));
});

console.log(failures === 0 ? '\nALL PASS ui-remote-record-crud' : `\n${failures} FAILURE(S) ui-remote-record-crud`);
process.exit(failures === 0 ? 0 : 1);
