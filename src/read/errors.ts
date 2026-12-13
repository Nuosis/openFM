// Errors thrown by the read service. The client adapter (src/client-api) passes through anything carrying a numeric
// status and a string code, so these map onto the §3 error classes without importing transport code.
export class ReadError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const invalid = (what: string) => new ReadError(400, 'invalid-request', what);
export const denied = (what = 'This operation is not permitted for this account') => new ReadError(403, 'denied', what);
export const notFound = (what = 'Not found') => new ReadError(404, 'not-found', what);
export const gone = (what: string) => new ReadError(410, 'stale-view', what);
export const unsupported = (capability: string, what: string) => new ReadError(501, `unsupported:${capability}`, what);
export const limit = (what: string) => new ReadError(429, 'resource-limit', what);
