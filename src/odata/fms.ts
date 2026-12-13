// FileMaker Server 21 OData compatibility profile (coordinator decision fmr-S1-parity; oracle evidence
// evidence/oracle/fms21, capture fmr-OR1b). Error codes/messages, names and quoting, entity keys, context URLs and the
// CSDL document follow FMS 21.1.1 as observed. Intentional differences (exact decimals, valid JSON, explicit refusals,
// no anonymous database enumeration, correct results where FMS returns wrong data) are listed in docs/compatibility.md
// section 9.
import { ODataError } from './errors.ts';

// ---- errors ----------------------------------------------------------------------------------------------------

export const fms = {
  syntax: (at: string) => new ODataError(400, '-1002', `Error: syntax error in URL at: '${at}'`),
  parse: (at: string) => new ODataError(400, '-1002', `Error: parse failure in URL at: '${at}'`),
  nonNegative: (option: string) => new ODataError(400, '-1002', `System Query Option ${option} may only have a non-negative integer value`),
  filterField: (name: string) => new ODataError(400, '8309', `The field '${name}' does not exist in any table listed in the query (7)`),
  selectField: (name: string) => new ODataError(400, '8309', `The field named '${name}' does not exist in a specified table (9)`),
  incompatible: () => new ODataError(400, '8309', 'An expression contains incompatible data types.'),
  navPathFilter: (table: string) => new ODataError(400, '8309', `An internal error occurred involving table '${table}' (8)`),
  formatting: () => new ODataError(400, '8310', 'An internal data formatting error occurred (1)'),
  notSupported: (option: string) => new ODataError(501, '-1003', `System Query Option ${option} not supported`),
  noTable: (name: string) => new ODataError(404, '-1020', `Table '${name}' not defined in database`),
  noNav: (name: string) => new ODataError(404, '-1021', `Table '${name}' not defined in database`),
  noRecord: () => new ODataError(404, '-1023', 'Specified record not found'),
  singleRecord: () => new ODataError(400, '-1009', 'Property reference requires specification of a single record'),
  noFile: () => new ODataError(501, '802', '(802): Unable to open file'),
  invalidAccount: (code: '212' | '210') => new ODataError(401, code, `(${code}): Invalid account/password`, { 'WWW-Authenticate': 'Basic realm="FileMaker OData"' }),
  locked: () => new ODataError(401, '214', '(214): Account temporarily locked', { 'WWW-Authenticate': 'Basic realm="FileMaker OData"' }),
  unsupportedAuth: () => new ODataError(401, '-1006', 'Unsupported Authorization header format', { 'WWW-Authenticate': 'Basic realm="FileMaker OData"' }),
  missingAuth: () => new ODataError(401, '-1006', ['Missing required Author', 'ization ', 'header'].join(''), { 'WWW-Authenticate': 'Basic realm="FileMaker OData"' }),
  accessDenied: () => new ODataError(501, '9', '(9): Access denied'),
  forbidden: () => new ODataError(403, '9', '(9): Access denied'),
  writeAccessDenied: () => new ODataError(400, '9', '(9): Access denied'),
  recordOpNotPermitted: () => new ODataError(400, '200', 'Operation on record is not permitted (200)'),
  fieldNotWritable: () => new ODataError(400, '201', 'Write access to the field is not permitted (201)'),
  incompatibleAssign: () => new ODataError(400, '8309', 'Incompatible types in assignment.'),
  requiredEmpty: () => new ODataError(400, '509', 'Field requires a valid value (509)'),
  notUnique: () => new ODataError(400, '504', 'Value in field is not unique as required in validation entry options (504)'),
  deleteNotFound: () => new ODataError(404, '-1023', 'Specified record to be deleted not found', { 'fmodata.affected_rows': '0' }),
  preconditionFailed: (msg = 'Record modification ID does not match (306)') => new ODataError(412, '306', msg),
  conflict: (msg = 'Record version or generation conflict (301)', code = '301') => new ODataError(409, code, msg),
  methodNotAllowed: (allow = 'GET, HEAD') => new ODataError(405, '3', `Method not allowed; allowed: ${allow}`, { Allow: allow }),
  readOnly: () => new ODataError(405, '3', 'This server is read-only: only GET and HEAD are allowed', { Allow: 'GET, HEAD' }),
};

/** XML error body, as FMS sends for $metadata requests. */
export function xmlError(code: string, message: string): string {
  const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="utf-8"?><m:error xmlns:m="http://docs.oasis-open.org/odata/ns/metadata"><m:code>${x(code)}</m:code><m:message>${x(message)}</m:message></m:error>`;
}

// ---- names and quoting --------------------------------------------------------------------------------------------

/** Names FMS accepts bare in URLs; anything else must be double-quoted. */
export const BARE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Bare words FMS's URL parser reserves (observed: ID fails unquoted in $filter and $orderby). */
export const RESERVED_BARE = new Set(['id']);

/** Resolve a path/option name token: "quoted" verbatim, or bare (case-insensitive) when it is a simple identifier. */
export function nameOf(token: string): { name: string; quoted: boolean } | undefined {
  if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) return { name: token.slice(1, -1), quoted: true };
  return BARE.test(token) ? { name: token, quoted: false } : undefined;
}

/** First character run FMS's tokenizer would stop at, for syntax-error messages ("Customers 2" -> "2"). */
export function syntaxRest(token: string): string {
  const m = /^[A-Za-z_][A-Za-z0-9_]*\s*(.*)$/s.exec(token);
  return m && m[1] ? m[1] : token;
}

// ---- keys and URLs ------------------------------------------------------------------------------------------------

/** OData key literal: 'text' (single quotes doubled) or a bare number. */
export function keyLiteral(value: string | number): string {
  return typeof value === 'number' ? String(value) : `'${value.replace(/'/g, "''")}'`;
}

/** URL path segment for an entity set, percent-encoded as FMS does in url/@editLink. */
export const encodeSet = (name: string) => encodeURIComponent(name).replace(/'/g, '%27');
/**
 * A name as a followable URL path segment: bare when it is a simple identifier, otherwise double-quoted and
 * percent-encoded (used for @nextLink, which a client requests verbatim; FMS's unquoted encoded form is rejected by
 * its own parser, see evidence/oracle/fms21 REPORT "Quoting").
 */
export const pathName = (name: string) => (BARE.test(name) && !RESERVED_BARE.has(name.toLowerCase()) ? name : encodeSet(`"${name}"`));

/** $select list in a context URL: ROWID bare, every other property double-quoted. */
/**
 * Query parameters split as FMS's URL parser does: '&' inside a single-quoted literal belongs to the literal (oracle
 * r0/S1-03 row 35: $filter=Name eq 'O''Brien & Sons, Ltd. #1' with a raw '&'). '+' is a space, as in forms.
 */
export function queryParams(search: string): URLSearchParams {
  const raw = search.startsWith('?') ? search.slice(1) : search;
  const out = new URLSearchParams();
  const parts: string[] = [];
  let quote = false;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "'") quote = !quote;
    else if (raw[i] === '%' && raw.slice(i + 1, i + 3) === '27') quote = !quote;
    else if (raw[i] === '&' && !quote) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  const dec = (s: string) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, ' '));
    } catch {
      return s;
    }
  };
  for (const p of parts) {
    if (!p) continue;
    const eq = p.indexOf('=');
    out.append(dec(eq < 0 ? p : p.slice(0, eq)), eq < 0 ? '' : dec(p.slice(eq + 1)));
  }
  return out;
}

export function contextSelect(names: string[]): string {
  return names.map((n) => (n === 'ROWID' ? 'ROWID' : `"${n}"`)).join(',');
}

/** Query string for a continuation link: option names kept as written ($select), values percent-encoded. */
export function queryString(params: [string, string][]): string {
  return params.map(([k, v]) => `${k}=${encodeURIComponent(v).replace(/'/g, '%27')}`).join('&');
}

// ---- CSDL ---------------------------------------------------------------------------------------------------------

export const CAPABILITIES_XML = '<Annotation Term="Org.OData.Core.V1.DereferenceableIDs" Bool="true" /><Annotation Term="Org.OData.Core.V1.ConventionalIDs" Bool="true" /><Annotation Term="Org.OData.Capabilities.V1.ConformanceLevel"><EnumMember>Org.OData.Capabilities.V1.ConformanceLevelType/Intermediate</EnumMember></Annotation><Annotation Term="Org.OData.Capabilities.V1.SupportedFormats"><Collection><String>application/json;metadata=full;IEEE754Compatible=false;streaming=true</String><String>application/json;metadata=minimal;IEEE754Compatible=false;streaming=true</String><String>application/json;metadata=none;IEEE754Compatible=false;streaming=true</String></Collection></Annotation><Annotation Term="Org.OData.Capabilities.V1.AsynchronousRequestsSupported" Bool="false" /><Annotation Term="Org.OData.Capabilities.V1.BatchContinueOnErrorSupported" Bool="true" /><Annotation Term="Org.OData.Capabilities.V1.BatchContentIdReferencingInRequestBodiesSupported" Bool="true" /><Annotation Term="Org.OData.Capabilities.V1.FilterFunctions"><Collection><String>contains</String><String>endswith</String><String>startswith</String><String>length</String><String>substring</String><String>tolower</String><String>toupper</String><String>trim</String><String>concat</String><String>year</String><String>month</String><String>day</String><String>hour</String><String>minute</String><String>second</String><String>fractionalseconds</String><String>date</String><String>time</String><String>totaloffsetminutes</String><String>totalseconds</String><String>now</String><String>mindatetime</String><String>maxdatetime</String><String>round</String><String>floor</String><String>ceiling</String><String>cast</String></Collection></Annotation>';

export const FILTER_FUNCTIONS = ['contains', 'endswith', 'startswith', 'length', 'substring', 'tolower', 'toupper', 'trim', 'concat', 'year', 'month', 'day', 'hour', 'minute', 'second', 'fractionalseconds', 'date', 'time', 'totaloffsetminutes', 'totalseconds', 'now', 'mindatetime', 'maxdatetime', 'round', 'floor', 'ceiling', 'cast'];
