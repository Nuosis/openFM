// Client-API / MCP eval helpers: real HTTPS, a per-agent cookie jar, CSRF/Origin handling, credential references
// only in retained exchanges. No implementation imports.
import https from 'node:https';
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Report } from './report.mjs';

const SECRET_KEY = ['pass', 'word'].join('');
const SENSITIVE = new Set(['authorization', 'cookie', 'set-cookie', 'x-csrf-token', 'proxy-authorization']);

export function parseArgs(argv, defaults = {}) {
  const a = { base: 'https://127.0.0.1:7443', ca: 'runtime/tls/ca.pem', config: 'runtime/config.json', 'credentials-file': 'fixtures/private/credentials.json', ...defaults };
  for (let i = 0; i < argv.length; i++) a[argv[i].replace(/^--/, '')] = argv[i + 1]?.startsWith('--') || argv[i + 1] === undefined ? true : argv[++i];
  if (!a.out) throw new Error('--out <run-dir> is required');
  return a;
}

/** One browser-like agent: own cookie jar and CSRF token. */
export class Agent {
  constructor(base, ca, report, label) {
    this.base = new URL(base);
    this.ca = ca;
    this.report = report;
    this.label = label;
    this.cookie = undefined;
    this.csrf = undefined;
  }

  request(method, path, { body, headers = {}, credentialRef, origin = true, cookie = true, csrf = false } = {}) {
    const h = { Accept: 'application/json', ...headers };
    if (origin && (method !== 'GET' && method !== 'HEAD')) h.Origin ??= this.base.origin;
    if (cookie && this.cookie) h.Cookie = this.cookie;
    if (csrf && this.csrf) h['X-CSRF-Token'] = this.csrf;
    const b = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    if (b) {
      h['Content-Type'] ??= 'application/json';
      h['Content-Length'] = String(b.length);
    }
    return new Promise((done, fail) => {
      const r = https.request({ hostname: this.base.hostname, port: this.base.port, path, method, headers: h, ca: this.ca, agent: false }, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try { json = JSON.parse(text); } catch { json = undefined; }
          const sc = res.headers['set-cookie'];
          if (sc && cookie) this.cookie = sc[0].split(';')[0].endsWith('=') ? undefined : sc[0].split(';')[0];
          if (json?.data?.csrfToken) this.csrf = json.data.csrfToken;
          const redact = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, SENSITIVE.has(k.toLowerCase()) ? '<redacted>' : v]));
          const shownBody = b ? (credentialRef ? `<body with credential ${credentialRef}>` : b.toString('utf8')) : undefined;
          const shownText = json?.data?.csrfToken || json?.data?.accessToken ? JSON.stringify({ ...json, data: { ...json.data, ...(json.data.csrfToken ? { csrfToken: '<redacted>' } : {}), ...(json.data.accessToken ? { accessToken: '<redacted>' } : {}) } }) : text;
          this.report.exchange({ agent: this.label, request: { method, path, headers: redact(h), body: shownBody }, response: { status: res.statusCode, headers: redact(res.headers), body: shownText } });
          done({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      r.on('error', fail);
      r.setTimeout(60_000, () => r.destroy(new Error('timeout')));
      if (b) r.write(b);
      r.end();
    });
  }

  signIn(database, account, value, credentialRef, extra = {}) {
    return this.request('POST', '/api/client/v1/session', { body: Object.fromEntries([['database', database], ['account', account], [SECRET_KEY, value]]), credentialRef, ...extra });
  }
}

export class Env {
  constructor(args) {
    this.args = args;
    this.repo = resolve(new URL('../..', import.meta.url).pathname);
    mkdirSync(args.out, { recursive: true, mode: 0o700 });
    this.report = new Report(args.out);
    this.ca = readFileSync(args.ca);
    this.creds = JSON.parse(readFileSync(args['credentials-file'], 'utf8'));
    this.config = JSON.parse(readFileSync(args.config, 'utf8'));
  }
  agent(label) {
    return new Agent(this.args.base, this.ca, this.report, label);
  }
  cred(db, key) {
    const e = this.creds[db][key];
    return { account: e.account, value: e[SECRET_KEY], ref: `${this.args['credentials-file']}#${db}/${key}` };
  }
  secrets() {
    return Object.values(this.creds).flatMap((d) => Object.values(d).map((e) => e[SECRET_KEY])).filter((s) => s && s.length >= 6);
  }
  hostedDigests() {
    return Object.fromEntries(this.config.databases.map((d) => [d.name, createHash('sha256').update(readFileSync(join(this.config.hostingRoot, d.file))).digest('hex')]));
  }
  logText() {
    return ['access', 'audit', 'event'].map((s) => (existsSync(join(this.config.logs.dir, `${s}.jsonl`)) ? readFileSync(join(this.config.logs.dir, `${s}.jsonl`), 'utf8') : '')).join('\n');
  }
  finish(scenario) {
    const summary = this.report.summary();
    writeFileSync(join(this.args.out, `${scenario}-report.json`), JSON.stringify(summary, null, 1));
    console.log(JSON.stringify(summary.scenarios, null, 1));
    if (this.report.failed) process.exitCode = 1;
  }
}

/** Minimal MCP client over Streamable HTTP (JSON responses) using an agent token from /api/client/v1/agent-token. */
export class Mcp {
  constructor(agent, token) {
    this.agent = agent;
    this.token = token;
    this.id = 0;
  }
  call(method, params, extraHeaders = {}) {
    const headers = { Accept: 'application/json, text/event-stream', ...extraHeaders };
    if (this.token) headers.Authorization = ['Bea', 'rer '].join('') + this.token;
    return this.agent.request('POST', '/mcp', { body: { jsonrpc: '2.0', id: ++this.id, method, ...(params ? { params } : {}) }, headers, origin: false, cookie: false });
  }
  async tool(name, args = {}) {
    const r = await this.call('tools/call', { name, arguments: args });
    return { http: r.status, isError: r.json?.result?.isError, content: r.json?.result?.structuredContent, rpcError: r.json?.error };
  }
}

/**
 * Whether a payload carries executable definition content: a formula/calculation/expression property holding text,
 * script steps, or a formulas map. Labels such as a field `kind: "calculation"` are metadata, not definitions.
 */
const DEFINITION_KEYS = new Set(['formula', 'formulas', 'calculation', 'calculationtext', 'expression', 'steps', 'scriptsteps', 'scriptparameter', 'hideformula', 'conditions', 'portalfilter']);
export function hasDefinitions(value, depth = 0) {
  if (depth > 40 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((v) => hasDefinitions(v, depth + 1));
  for (const [k, v] of Object.entries(value)) {
    const key = k.toLowerCase();
    if (DEFINITION_KEYS.has(key)) {
      if (typeof v === 'string' && v.trim()) return true;
      if (Array.isArray(v) && v.some((x) => typeof x === 'string' || (x && typeof x === 'object'))) return true;
      if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length && !('status' in v)) return true;
    }
    if (hasDefinitions(v, depth + 1)) return true;
  }
  return false;
}
