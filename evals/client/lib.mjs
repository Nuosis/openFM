// Shared helpers for the C1a client scenarios (catalog, views, portals, calc-fidelity). Real HTTPS only; no
// implementation imports. Wire shapes follow src/client-api (CP3): POST /api/client/v1/session with
// {database, account, <credential>} -> 201 {data:{database:{id}, csrfToken}} and a session cookie; JSON envelopes
// {apiVersion, requestId, generation, data}. Credential values never enter retained exchanges.
import { mkdirSync, readFileSync, realpathSync, writeFileSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { Client } from '../lib/http.mjs';
import { Report } from '../lib/report.mjs';

export const API = '/api/client/v1';
const SECRET_FIELD = ['pass', 'word'].join('');
const REPO = resolve(new URL('../..', import.meta.url).pathname);
export const ENGINE = '<upstream-reader>/engine/packages/fmp12/src/index.ts';

export function setup(defaults = {}) {
  const a = { base: 'https://127.0.0.1:7443', ca: 'runtime/tls/ca.pem', 'credentials-file': 'fixtures/private/credentials.json', cases: 'evidence/client-read-cases.json', ...defaults };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) a[argv[i].replace(/^--/, '')] = argv[++i];
  if (!a.out) throw new Error('--out is required');
  mkdirSync(a.out, { recursive: true, mode: 0o700 });
  const out = realpathSync(a.out);
  const report = new Report(out);
  const client = new Client({ base: a.base, ca: a.ca, observe: (ex) => report.exchange(redactExchange(ex)) });
  const creds = JSON.parse(readFileSync(a['credentials-file'], 'utf8'));
  const cases = JSON.parse(readFileSync(a.cases, 'utf8'));
  return { args: a, out, report, client, creds, cases };
}

export const data = (r) => r.json?.data;

const SESSION_HEADERS = new Set(['cookie', 'set-cookie', 'x-csrf-token', 'authorization', 'proxy-authorization']);
const SESSION_FIELDS = new Set(['csrfToken', 'accessToken', 'token', 'sessionToken']);

/**
 * Remove every session credential from an exchange before it is retained (review CP2-3): request Cookie/CSRF and
 * credential headers, response Set-Cookie, and token fields anywhere in a JSON response body. The transient session
 * objects used to drive the flow keep the real values in memory only.
 */
export function redactExchange(ex) {
  const headers = (h) => h && Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SESSION_HEADERS.has(k.toLowerCase()) ? '<redacted session credential>' : v]));
  const scrub = (v) => (Array.isArray(v) ? v.map(scrub) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SESSION_FIELDS.has(k) ? '<redacted>' : scrub(x)])) : v);
  let body = ex.response?.body;
  if (typeof body === 'string' && body) {
    try { body = JSON.stringify(scrub(JSON.parse(body))); } catch { /* non-JSON bodies carry no session fields */ }
  }
  return { ...ex, request: { ...ex.request, headers: headers(ex.request?.headers) }, response: { ...ex.response, headers: headers(ex.response?.headers), body } };
}

export async function signIn(client, database, account, secret, ref) {
  const body = JSON.stringify({ database, account, [SECRET_FIELD]: secret });
  const r = await client.request('POST', `${API}/session`, {
    headers: { 'Content-Type': 'application/json', Origin: client.base.origin }, body, bodyLabel: `<sign-in ${database}/${account}: credential ${ref}>`,
  });
  const cookie = [].concat(r.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, cookie, csrf: data(r)?.csrfToken, dbId: data(r)?.database?.id, json: r.json, client };
}

const headers = (s, write) => ({ Cookie: s.cookie, ...(write ? { 'Content-Type': 'application/json', Origin: s.client.base.origin, 'X-CSRF-Token': s.csrf } : {}) });
export const dbPath = (s, rest) => `${API}/databases/${encodeURIComponent(s.dbId)}${rest}`;
export const get = (s, rest) => s.client.request('GET', dbPath(s, rest), { headers: headers(s, false) });
export const post = (s, rest, body) => s.client.request('POST', dbPath(s, rest), { headers: headers(s, true), body: JSON.stringify(body) });
export const patch = (s, rest, body) => s.client.request('PATCH', dbPath(s, rest), { headers: headers(s, true), body: JSON.stringify(body) });

/** Follow nextCursor links; returns every record id in order. */
export async function allRecordIds(s, view) {
  const ids = view.records.map((r) => r.recordId);
  let cur = view.nextCursor;
  for (let i = 0; cur && i < 10_000; i++) {
    const r = await get(s, `/views/${encodeURIComponent(view.viewId)}/records?cursor=${encodeURIComponent(cur)}`);
    if (r.status !== 200) throw new Error(`records page -> ${r.status}`);
    ids.push(...data(r).records.map((x) => x.recordId));
    cur = data(r).nextCursor;
  }
  return ids;
}

export async function allPortalRows(s, viewId, recordId, objectId) {
  const rows = [];
  const pages = [];
  let cur;
  for (let i = 0; i < 10_000; i++) {
    const r = await get(s, `/views/${encodeURIComponent(viewId)}/records/${recordId}/portals/${objectId}${cur ? `?cursor=${encodeURIComponent(cur)}` : ''}`);
    if (r.status !== 200) return { status: r.status, rows, pages, error: r.json?.error };
    pages.push(data(r).rows.length);
    rows.push(...data(r).rows);
    cur = data(r).nextCursor;
    if (!cur) return { status: 200, rows, pages, total: data(r).total };
  }
  return { status: 0, rows, pages };
}

/**
 * Independent native records: copies the public input into the run directory and reads raw stored text with the
 * handoff engine reader (evals/lib/native-dump.ts), never with this repo's src/ or vendor/ modules.
 */
export function nativeDump(out, file, specs) {
  const copy = join(out, `oracle-${file}`);
  copyFileSync(join(REPO, 'fixtures/inputs', file), copy);
  const text = execFileSync(process.execPath, ['--no-warnings', join(REPO, 'evals/lib/native-dump.ts'), ENGINE, copy, ...specs], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return JSON.parse(text);
}

/** Exact decimal sum of decimal strings (empty ignored). */
export function decimalSum(values) {
  let n = 0n, scale = 0;
  for (const raw of values) {
    const t = String(raw).trim();
    if (!t) continue;
    const m = /^(-)?(\d*)(?:\.(\d*))?$/.exec(t);
    if (!m) throw new Error(`not decimal: ${t}`);
    const f = m[3] ?? '';
    if (f.length > scale) { n *= 10n ** BigInt(f.length - scale); scale = f.length; }
    n += BigInt((m[1] ?? '') + ((m[2] || '0') + f)) * 10n ** BigInt(scale - f.length);
  }
  const neg = n < 0n;
  let s = (neg ? -n : n).toString().padStart(scale + 1, '0');
  if (scale) s = (s.slice(0, -scale) + '.' + s.slice(-scale)).replace(/0+$/, '').replace(/\.$/, '');
  return (neg ? '-' : '') + s;
}

export function finish(report, out, name) {
  const s = report.summary();
  writeFileSync(join(out, `${name}-summary.json`), JSON.stringify(s, null, 1));
  console.log(JSON.stringify(s.scenarios));
  process.exitCode = report.checks.some((c) => c.result === 'FAIL') ? 1 : 0;
}

/** Charts and Flicks sessions (Charts needs devGrantClientToFullAccess on its hosted copy; Flicks Admin has fmapp). */
export async function publicSessions(client) {
  const charts = await signIn(client, 'Charts', 'Admin', '', 'public blank credential');
  const flicks = await signIn(client, 'Flicks', 'Admin', '', 'public blank credential');
  return { charts, flicks };
}
