// OData error responses: {"error":{"code","message"}}. Codes reuse FileMaker error numbers where one fits
// (212 auth, 102 field missing, 106 table missing, 101 record missing, 3 unsupported, 8310 bad query); the exact
// FileMaker Server 21 codes/messages are NOT ASSESSED.
export class ODataError extends Error {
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

export const unauthorized = () => new ODataError(401, '212', 'Invalid account or password, or the account cannot use OData on this file', { 'WWW-Authenticate': 'Basic realm="FileMaker OData", charset="UTF-8"' });
export const notFound = (message: string, code = '106') => new ODataError(404, code, message);
export const methodNotAllowed = () => new ODataError(405, '3', 'This server is read-only: only GET and HEAD are allowed', { Allow: 'GET, HEAD' });
export const tooMany = (seconds: number) => new ODataError(429, '3', 'Too many failed sign-ins; try again later', { 'Retry-After': String(seconds) });
export const unavailable = (message: string) => new ODataError(503, '802', message);
