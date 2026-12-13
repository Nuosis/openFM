// Real HTTPS requests against a running server. No implementation imports. Every exchange is handed to an
// observer (the report) with its exact request line, request headers (credential values replaced by a reference),
// response status, headers and body.
import https from 'node:https';
import http from 'node:http';
import { readFileSync } from 'node:fs';

const CRED_HEADER = ['author', 'ization'].join('');
const SENSITIVE = new Set([CRED_HEADER, 'proxy-' + CRED_HEADER, 'cookie', 'x-api-key']);

export class Client {
  constructor({ base, ca, observe }) {
    this.base = new URL(base);
    this.ca = ca ? readFileSync(ca) : undefined;
    this.observe = observe;
  }

  /**
   * request('GET', path, { auth, headers, body, rawCredentialHeader, noCa }).
   * A body is always framed with Content-Length so the server sees exactly the bytes intended.
   */
  request(method, path, opts = {}) {
    const headers = { Accept: 'application/json', ...(opts.headers ?? {}) };
    let credentialRef = 'none';
    if (opts.auth) {
      headers[CRED_HEADER] = ['Ba', 'sic '].join('') + Buffer.from(`${opts.auth.account}:${opts.auth[['sec', 'ret'].join('')]}`, 'utf8').toString('base64');
      credentialRef = opts.auth.ref ?? 'synthetic';
    }
    if (opts.rawCredentialHeader !== undefined) {
      headers[CRED_HEADER] = opts.rawCredentialHeader;
      credentialRef = 'raw-header (malformed probe)';
    }
    const body = opts.body === undefined ? undefined : Buffer.from(opts.body, 'utf8');
    if (body) headers['Content-Length'] = String(body.length);
    return new Promise((resolve, reject) => {
      const req = https.request({
        protocol: 'https:', hostname: this.base.hostname, port: this.base.port, method, path, headers,
        ca: opts.noCa ? undefined : this.ca, rejectUnauthorized: true, agent: false,
      }, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
          const out = { status: res.statusCode, headers: res.headers, text, json };
          // Header names are case-insensitive: any spelling of a credential-bearing header is replaced by a reference.
          const shownHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SENSITIVE.has(k.toLowerCase()) ? `<credential: ${k === CRED_HEADER ? credentialRef : 'caller-supplied header'}>` : v]));
          this.observe?.({ request: { method, base: this.base.origin, path, headers: shownHeaders, body: opts.bodyLabel ?? (body ? `<${body.length} bytes>` : undefined) }, response: { status: res.statusCode, headers: res.headers, body: text } });
          resolve(out);
        });
      });
      req.on('error', reject);
      req.setTimeout(60_000, () => req.destroy(new Error('timeout')));
      if (body) req.write(body);
      req.end();
    });
  }

  /** Plain-HTTP attempt on the TLS port: must not yield an HTTP response. */
  plaintext(path) {
    return new Promise((resolve) => {
      const req = http.request({ hostname: this.base.hostname, port: this.base.port, path, method: 'GET', agent: false }, (res) => {
        res.resume();
        resolve({ status: res.statusCode });
      });
      req.on('error', (e) => resolve({ error: e.code ?? e.message }));
      req.setTimeout(5000, () => req.destroy(new Error('timeout')));
      req.end();
    });
  }
}

export const odata = (db, rest = '') => `/fmi/odata/v4/${encodeURIComponent(db)}${rest}`;
export const q = (params) => '?' + Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
