// GET /app/ — static shell only. No data, no catalog enumeration before sign-in. Strict CSP: no inline script, no
// remote content, no framing. The CP4 client is served from build/client (node ops/client/build.mjs), read once at
// startup into memory: only the files found there with an allowlisted name and type are served; without a build the
// placeholder is served.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logs } from './logs.ts';

const TYPES: Record<string, string> = {
  html: 'text/html;charset=utf-8',
  js: 'text/javascript;charset=utf-8',
  css: 'text/css;charset=utf-8',
  json: 'application/json;charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  webmanifest: 'application/manifest+json;charset=utf-8',
};
const BUILD = fileURLToPath(new URL('../../build/client/', import.meta.url));
const FILES = new Map<string, { type: string; body: Buffer }>();
if (existsSync(join(BUILD, 'index.html'))) {
  for (const name of readdirSync(BUILD)) {
    const m = /^[a-z0-9-]{1,40}\.(html|js|css|json|svg|png|webmanifest)$/.exec(name);
    if (m) FILES.set(name, { type: TYPES[m[1]], body: readFileSync(join(BUILD, name)) });
  }
}

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; frame-src https: http: data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const PLACEHOLDER = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>FileMaker client</title></head>
<body>
<main>
<h1>FileMaker client</h1>
<p>The browser client is not installed in this build. The client API is available at /api/client/v1.</p>
</main>
</body>
</html>
`;

export async function serveShell(req: IncomingMessage, res: ServerResponse, logs: Logs): Promise<void> {
  const requestId = randomUUID();
  const started = performance.now();
  const path = (req.url ?? '/').split('?')[0];
  let status: number;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    status = 405;
    res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': '0', 'X-Request-Id': requestId }).end();
  } else if (path === '/app') {
    status = 308;
    res.writeHead(308, { Location: '/app/', 'Content-Length': '0', 'X-Request-Id': requestId }).end();
  } else if (path !== '/app/' && !FILES.has(path.slice(5))) {
    status = 404;
    res.writeHead(404, { 'Content-Type': 'text/plain;charset=utf-8', 'Content-Length': '9', 'X-Request-Id': requestId }).end(req.method === 'HEAD' ? undefined : 'Not found');
  } else {
    status = 200;
    const file = FILES.get(path === '/app/' ? 'index.html' : path.slice(5));
    const body = file?.body ?? Buffer.from(PLACEHOLDER, 'utf8');
    res.writeHead(200, {
      'Content-Type': file?.type ?? 'text/html;charset=utf-8', 'Content-Length': String(body.length), 'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY',
      'Strict-Transport-Security': 'max-age=31536000', 'X-Request-Id': requestId,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  logs.access({ requestId, method: String(req.method).slice(0, 10), route: path === '/app/' || path === '/app' ? path : FILES.has(path.slice(5)) ? '/app/{asset}' : '/app/{other}', options: [], status, ms: Math.round(performance.now() - started), bytes: 0, remote: req.socket.remoteAddress });
}
