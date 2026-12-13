// Client API error classes (CLIENT-PLAN section 3): 401 authentication, 403 denied, 404 unknown, 405 method,
// 410 stale generation/view, 400 invalid, 413 too large, 501 unsupported capability, 429 limit, 503 unavailable.
// Messages never carry credentials, raw policy bytes or concealed references.
export class ClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;
  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export const unauthenticated = () => new ClientError(401, 'unauthenticated', 'Sign in to this file first');
export const signInFailed = () => new ClientError(401, 'sign-in-failed', 'Invalid account or password, or the account cannot use the client on this file');
export const denied = (what = 'This operation is not permitted for this account') => new ClientError(403, 'denied', what);
export const notFound = (what = 'Not found') => new ClientError(404, 'not-found', what);
export const stale = (what = 'The file changed since you signed in; sign in again') => new ClientError(410, 'stale-generation', what);
export const invalid = (what: string) => new ClientError(400, 'invalid-request', what);
export const unsupported = (capability: string, what: string) => new ClientError(501, `unsupported:${capability}`, what);
export const readOnly = () => new ClientError(405, 'read-only', 'Records cannot be changed: the native write gate is closed', { Allow: 'GET, HEAD' });
export const tooMany = (seconds: number) => new ClientError(429, 'rate-limited', 'Too many failed sign-ins; try again later', { 'Retry-After': String(seconds) });

/** Errors from plugged-in services: anything carrying a numeric status and string code is passed through as is. */
export function asClientError(e: unknown): ClientError | undefined {
  if (e instanceof ClientError) return e;
  const x = e as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof x?.status === 'number' && x.status >= 400 && x.status < 600 && typeof x.code === 'string') return new ClientError(x.status, x.code, typeof x.message === 'string' ? x.message : x.code);
  return undefined;
}
