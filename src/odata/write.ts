// OData v4 HTTPS write handlers (POST / PATCH / DELETE) backed natively by Host + transact() (WO-1 / S2).
// Maps OData JSON payloads and conditional/idempotency headers into typed WriteOperationRequest calls,
// preserves exact numeric tokens ("4" vs "4.0", high-precision decimals), refuses unsupported shapes cleanly,
// and never bypasses authentication, write authorization, or durable publication.
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Principal } from '../auth/accounts.ts';
import type { Operation, WriteOperation } from '../auth/authorize.ts';
import { evaluateRecordAccess, makeRecordViewFilter } from '../auth/record-policy.ts';
import type { Host } from '../native/host.ts';
import type { Snapshot } from '../native/snapshot.ts';
import { lookupCommittedReceipt, transact, type CommitReceipt, type TransactFailure } from '../native/transaction.ts';
import { TX_ID_RE } from '../native/recover.ts';
import type { Cancellation } from '../native/types.ts';
import { canonicalDecimal } from '../native/values.ts';
import type { ExpectedVersion, WriteOperationRequest } from '../native/write-plan.ts';
import type { RecordViewFilter } from '../query/execute.ts';
import type { ServerConfig } from '../server/config.ts';
import type { Logs } from '../server/logs.ts';
import { ODataError } from './errors.ts';
import { BARE, encodeSet, fms, nameOf } from './fms.ts';
import { findProp, projectModelForPrincipal, projectSetForPrincipal, type EntitySet, type Model } from './metadata.ts';
import { entity, entityKey, stringify, type Format, type KeyLinkCheck, type Shape } from './serialize.ts';
import { resolveWriteTarget, type WriteTargetFailureCode } from './write-target.ts';

const JSON_TYPE = 'application/json;charset=utf-8';
const MAX_JSON_DEPTH = 16;

export type RawJsonValue =
  | { readonly kind: 'null' }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'number'; readonly raw: string }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'array'; readonly items: RawJsonValue[] }
  | { readonly kind: 'object'; readonly entries: Map<string, RawJsonValue> };

/**
 * Strict RFC 8259 JSON parser that preserves exact numeric lexemes ("4" vs "4.0", arbitrary-precision decimals)
 * and rejects duplicate keys in objects. Throws ODataError(400, '-1002') on syntax errors.
 */
export function parseJsonObjectRaw(text: string): Map<string, RawJsonValue> {
  const len = text.length;
  let pos = 0;

  const fail = (msg: string): never => {
    throw new ODataError(400, '-1002', `Invalid JSON request body: ${msg}`);
  };
  const skipWs = () => {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  };
  const parseString = (): string => {
    if (text.charCodeAt(pos) !== 0x22) fail('expected string');
    const start = pos;
    pos++;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        pos++;
        try {
          return JSON.parse(text.slice(start, pos)) as string;
        } catch {
          fail('malformed string escape');
        }
      }
      if (c === 0x5c) {
        pos += 2;
        if (pos > len) fail('unterminated escape');
        continue;
      }
      if (c < 0x20) fail('unescaped control character in string');
      pos++;
    }
    fail('unterminated string');
  };
  const parseNumber = (): RawJsonValue => {
    const start = pos;
    if (text.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) fail('incomplete number');
    if (text.charCodeAt(pos) === 0x30) {
      pos++;
      if (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) fail('leading zero in number');
    } else if (text.charCodeAt(pos) >= 0x31 && text.charCodeAt(pos) <= 0x39) {
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
    } else {
      fail('expected digit');
    }
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      pos++;
      const fracStart = pos;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
      if (pos === fracStart) fail('missing fraction digits');
    }
    if (pos < len && (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (text.charCodeAt(pos) === 0x2b || text.charCodeAt(pos) === 0x2d)) pos++;
      const expStart = pos;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) pos++;
      if (pos === expStart) fail('missing exponent digits');
    }
    return { kind: 'number', raw: text.slice(start, pos) };
  };
  const parseValue = (depth: number): RawJsonValue => {
    if (depth > MAX_JSON_DEPTH) fail('nesting depth exceeded');
    skipWs();
    if (pos >= len) fail('unexpected end of input');
    const c = text.charCodeAt(pos);
    if (c === 0x7b) {
      pos++;
      const entries = new Map<string, RawJsonValue>();
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x7d) {
        pos++;
        return { kind: 'object', entries };
      }
      for (;;) {
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x22) fail('expected object property name');
        const key = parseString();
        if (entries.has(key)) fail(`duplicate property '${key}'`);
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) fail('expected colon');
        pos++;
        const val = parseValue(depth + 1);
        entries.set(key, val);
        skipWs();
        if (pos >= len) fail('unterminated object');
        const next = text.charCodeAt(pos);
        if (next === 0x7d) {
          pos++;
          return { kind: 'object', entries };
        }
        if (next !== 0x2c) fail('expected comma or closing brace');
        pos++;
      }
    }
    if (c === 0x5b) {
      pos++;
      const items: RawJsonValue[] = [];
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x5d) {
        pos++;
        return { kind: 'array', items };
      }
      for (;;) {
        items.push(parseValue(depth + 1));
        skipWs();
        if (pos >= len) fail('unterminated array');
        const next = text.charCodeAt(pos);
        if (next === 0x5d) {
          pos++;
          return { kind: 'array', items };
        }
        if (next !== 0x2c) fail('expected comma or closing bracket');
        pos++;
      }
    }
    if (c === 0x22) return { kind: 'string', value: parseString() };
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return parseNumber();
    if (text.startsWith('true', pos)) {
      pos += 4;
      return { kind: 'boolean', value: true };
    }
    if (text.startsWith('false', pos)) {
      pos += 5;
      return { kind: 'boolean', value: false };
    }
    if (text.startsWith('null', pos)) {
      pos += 4;
      return { kind: 'null' };
    }
    fail(`unexpected token at offset ${pos}`);
  };

  const root = parseValue(0);
  skipWs();
  if (pos !== len) fail('trailing characters after JSON value');
  if (root.kind !== 'object') fail('request body must be a JSON object');
  return root.entries;
}

/** Read a bounded UTF-8 request body. */
export async function readBodyText(req: IncomingMessage, maxBytes: number): Promise<string> {
  const clHeader = req.headers['content-length'];
  if (clHeader !== undefined) {
    const n = Number(clHeader);
    if (!Number.isInteger(n) || n < 0) throw new ODataError(400, '-1002', 'Invalid Content-Length header');
    if (n > maxBytes) throw new ODataError(413, '-1002', `Request body exceeds limit (${maxBytes} bytes)`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) throw new ODataError(413, '-1002', `Request body exceeds limit (${maxBytes} bytes)`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 4000 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function formatNativeTimestamp(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:(Z)|([+-])(\d{2}):(\d{2}))?$/.exec(iso);
  if (!m) throw fms.incompatibleAssign();
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const frac = m[7] ?? '';
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    throw fms.incompatibleAssign();
  }
  if (m[9] !== undefined) {
    const offH = Number(m[10]);
    const offM = Number(m[11]);
    if (offH > 23 || offM > 59) throw fms.incompatibleAssign();
    if (offH !== 0 || offM !== 0) {
      throw new ODataError(501, '3', 'Non-UTC timestamp offsets are not supported for writes');
    }
  }
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${m[1]}-${m[2]}-${m[3]} ${h12}:${m[5]}:${m[6]}${frac} ${ampm}`;
}

const PLAIN_NUMBER_RE = /^-?(?:\d+(?:\.\d+)?)$/;

/** Map an OData JSON object to native field-id keyed string|null map. */
export function mapWriteFields(
  entries: Map<string, RawJsonValue>,
  set: EntitySet,
  ieee754: boolean,
  method: 'POST' | 'PATCH',
): Record<string, string | null> {
  if (method === 'PATCH' && entries.size === 0) {
    throw new ODataError(400, '-1002', 'PATCH body must specify at least one property');
  }
  const out: Record<string, string | null> = Object.create(null);
  for (const [key, val] of entries) {
    if (key.startsWith('@') || key.includes('@')) {
      throw new ODataError(501, '3', 'OData control annotations are not supported in write payloads');
    }
    if (/^rowid$/i.test(key) || /^rowmodid$/i.test(key)) {
      throw fms.fieldNotWritable();
    }
    const prop = findProp(set.props, key, true) ?? (BARE.test(key) ? findProp(set.props, key, false) : undefined);
    if (!prop) {
      if (set.deniedProps && (findProp(set.deniedProps, key, true) ?? (BARE.test(key) ? findProp(set.deniedProps, key, false) : undefined))) {
        throw fms.forbidden();
      }
      const refused =
        findProp(set.unsupported, key, true) ??
        findProp(set.streams, key, true) ??
        (BARE.test(key) ? findProp(set.unsupported, key, false) ?? findProp(set.streams, key, false) : undefined);
      if (refused) {
        throw new ODataError(501, '3', `${refused.name} is not writable (${'reason' in refused ? refused.reason : 'container-field'})`);
      }
      throw fms.filterField(key);
    }
    if (prop.calculation || prop.readOnly) {
      throw fms.fieldNotWritable();
    }
    if (prop.repetitions > 1) {
      throw new ODataError(501, '3', `Repeating field '${prop.name}' is not supported for writes`);
    }
    const fieldKey = String(prop.fieldId);
    if (Object.prototype.hasOwnProperty.call(out, fieldKey)) {
      throw new ODataError(400, '-1002', `Duplicate property mapping for '${prop.name}'`);
    }
    if (val.kind === 'null') {
      out[fieldKey] = null;
      continue;
    }
    switch (prop.type) {
      case 'text':
        if (val.kind !== 'string') throw fms.incompatibleAssign();
        out[fieldKey] = val.value;
        break;
      case 'number': {
        let rawNum: string;
        if (val.kind === 'number') rawNum = val.raw;
        else if (val.kind === 'string' && ieee754) rawNum = val.value.trim();
        else throw fms.incompatibleAssign();
        const canon = canonicalDecimal(rawNum);
        if (canon === undefined) throw fms.incompatibleAssign();
        // Preserve plain non-exponent spelling (e.g. "4" vs "4.0") for request identity; expand exponents.
        out[fieldKey] = PLAIN_NUMBER_RE.test(rawNum) ? rawNum : canon;
        break;
      }
      case 'date': {
        if (val.kind !== 'string') throw fms.incompatibleAssign();
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(val.value);
        if (!m || !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
          throw fms.incompatibleAssign();
        }
        out[fieldKey] = val.value;
        break;
      }
      case 'time': {
        if (val.kind !== 'string') throw fms.incompatibleAssign();
        const m = /^(\d{2}):(\d{2}):(\d{2})(\.\d+)?$/.exec(val.value);
        if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3]) > 59) {
          throw fms.incompatibleAssign();
        }
        out[fieldKey] = val.value;
        break;
      }
      case 'timestamp': {
        if (val.kind !== 'string') throw fms.incompatibleAssign();
        out[fieldKey] = formatNativeTimestamp(val.value);
        break;
      }
      default:
        throw new ODataError(501, '3', `Field '${prop.name}' of type '${prop.type}' is not supported for writes`);
    }
  }
  return out;
}

export type IfMatchCondition =
  | { readonly kind: 'none' }
  | { readonly kind: 'any' }
  | { readonly kind: 'modId'; readonly modId: number };

export function parseIfMatch(rawHeader: string | string[] | undefined): IfMatchCondition {
  if (rawHeader === undefined) return { kind: 'none' };
  const raw = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
  const trimmed = raw.trim();
  if (trimmed === '*') return { kind: 'any' };
  const m = /^(?:W\/)?"(\d+)"$/.exec(trimmed);
  if (!m) throw fms.preconditionFailed('Malformed If-Match header; expected W/"<rowmodid>", "<rowmodid>", or *');
  const modId = Number(m[1]);
  if (!Number.isSafeInteger(modId) || modId < 0) {
    throw fms.preconditionFailed('Malformed If-Match version');
  }
  return { kind: 'modId', modId };
}

function parseTransactionIdHeader(req: IncomingMessage): { txId: string; clientSupplied: boolean } {
  const xTx = typeof req.headers['x-transaction-id'] === 'string' ? req.headers['x-transaction-id'].trim() : undefined;
  const idem = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : undefined;
  if (xTx !== undefined && idem !== undefined && xTx !== idem) {
    throw new ODataError(400, '-1002', 'X-Transaction-Id and Idempotency-Key headers must match when both are provided');
  }
  const supplied = xTx ?? idem;
  if (supplied === undefined) {
    return { txId: randomUUID(), clientSupplied: false };
  }
  if (!TX_ID_RE.test(supplied)) {
    throw new ODataError(400, '-1002', 'Invalid X-Transaction-Id / Idempotency-Key format');
  }
  return { txId: supplied, clientSupplied: true };
}

function parseExpectedGenerationHeader(req: IncomingMessage): number | undefined {
  const raw = req.headers['x-expected-generation'];
  if (raw === undefined) return undefined;
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (!/^[1-9]\d{0,14}$/.test(text.trim())) {
    throw new ODataError(400, '-1002', 'Invalid X-Expected-Generation header');
  }
  const n = Number(text.trim());
  if (!Number.isSafeInteger(n) || n <= 0) throw new ODataError(400, '-1002', 'Invalid X-Expected-Generation header');
  return n;
}

function mapTargetFailure(code: WriteTargetFailureCode, method: 'PATCH' | 'DELETE'): ODataError {
  switch (code) {
    case 'record-not-found':
      return method === 'DELETE' ? fms.deleteNotFound() : fms.noRecord();
    case 'ambiguous-key-target':
      return new ODataError(409, '504', 'Specified key matches more than one record');
    case 'malformed-key':
      return fms.syntax('key');
    case 'unknown-key-field':
      return fms.selectField('key');
    case 'incompatible-key-type':
      return fms.incompatible();
    case 'unsupported-key-type':
    case 'unsupported-repeating-key':
    case 'unsupported-key-field':
    case 'unprovable-key-uniqueness':
    case 'invalid-record-id':
    case 'unprovable-record-version':
      return new ODataError(501, '3', `Target record key cannot be safely addressed for write (${code})`);
    default:
      return new ODataError(500, '-1', `Write target resolution failed (${code})`);
  }
}

export function mapTransactFailure(
  f: TransactFailure,
  method: 'POST' | 'PATCH' | 'DELETE',
  hasIfMatch: boolean,
  txId: string,
): ODataError {
  switch (f.category) {
    case 'auth-denied':
      if (f.code === 'stale-generation') {
        return hasIfMatch ? fms.preconditionFailed() : fms.conflict('Concurrent write advanced database generation');
      }
      if (f.code === 'read-only-privilege-set' || f.code === 'read-only-principal-profile') {
        return method === 'POST' ? fms.recordOpNotPermitted() : fms.writeAccessDenied();
      }
      if (f.code === 'field-not-modifiable') {
        return fms.fieldNotWritable();
      }
      if (f.code.startsWith('native-fmodata-not-granted')) return fms.accessDenied();
      if (f.code === 'dev-override-not-permitted-for-write') {
        return new ODataError(403, '9', '(9): Access denied (development override cannot authorize writes)');
      }
      return new ODataError(403, '9', '(9): Access denied');

    case 'validation-rejected':
      if (f.code === 'caller-cannot-supply-calculated-field' || f.code === 'field-prohibit-modification') {
        return fms.fieldNotWritable();
      }
      if (f.code === 'validation-required-empty') {
        return method === 'PATCH' ? fms.incompatibleAssign() : fms.requiredEmpty();
      }
      if (f.code === 'validation-unique-duplicate') {
        return fms.notUnique();
      }
      if (f.code === 'validation-incompatible-assignment' || f.code === 'validation-invalid-number') {
        return fms.incompatibleAssign();
      }
      return new ODataError(400, '8309', `Write validation rejected (${f.code})`);

    case 'version-conflict':
      if (f.code === 'record-not-found') {
        return method === 'DELETE' ? fms.deleteNotFound() : fms.noRecord();
      }
      if (hasIfMatch) return fms.preconditionFailed();
      return fms.conflict(`Write version conflict (${f.code})`);

    case 'conflict':
      return fms.conflict(`Transaction conflict (${f.code})`);

    case 'evidence-refusal':
    case 'write-gate-closed':
      if (f.code === 'caller-cannot-override-autoenter-serial') {
        return fms.fieldNotWritable();
      }
      return new ODataError(501, '3', `Write is not supported for this field or file profile (${f.code})`);

    case 'host-unavailable':
      if (f.code === 'no-database') return fms.noFile();
      if (f.code === 'cancelled') return new ODataError(503, '3', 'Request stopped', { 'Retry-After': '1' });
      return new ODataError(503, '802', `File unavailable (${f.code})`);

    case 'stage-failed':
    case 'commit-failed':
      if (f.code === 'stage-no-space' || f.code === 'journal-no-space') {
        return new ODataError(507, '800', `Insufficient storage to commit transaction (${f.code})`);
      }
      if (f.code === 'journal-permission-denied' || f.code === 'stage-permission-denied') {
        return new ODataError(503, '800', `Unable to persist transaction state (${f.code})`);
      }
      return new ODataError(503, '802', `Transaction failed before publication (${f.code})`);

    case 'candidate-build-failed':
      return new ODataError(501, '3', `Candidate build refused or failed (${f.code}${f.detailCode ? ':' + f.detailCode : ''})`);

    case 'commit-uncertain':
      return new ODataError(
        503,
        '802',
        `Transaction outcome is uncertain; retry with the same X-Transaction-Id to reconcile (${f.code})`,
        { 'X-Transaction-Id': txId },
      );

    default:
      return new ODataError(500, '-1', `Write transaction failed (${f.code})`);
  }
}

export interface WriteRouterDeps {
  readonly host: Host;
  readonly config: ServerConfig;
  readonly logs: Logs;
  readonly modelFor: (snapshot: Snapshot, dbName: string) => Model;
  readonly signIn: (req: IncomingMessage, dbName: string, snapshot: Snapshot) => Principal;
  readonly authz: (principal: Principal, op: Operation, set: EntitySet, snapshot?: Snapshot) => void;
  readonly canLinkCheck: (
    snapshot: Snapshot,
    record: { record: import('../native/types.ts').NativeRecord; expanded: Map<string, never> },
    set: EntitySet,
    shape: Shape,
    format: Format,
    cancel: Cancellation,
    canView?: RecordViewFilter,
  ) => KeyLinkCheck | undefined;
}

export interface WriteRequestContext {
  readonly requestId: string;
  readonly dbId: string;
  readonly accountId?: string;
  generation?: number;
}

export interface WriteResponse {
  readonly status: number;
  readonly body: string;
  readonly contentType: string;
  readonly headers: Record<string, string>;
}

const NAMED_KEY_RE = /^("[^"]*"|[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/s;
const QUOTED_TEXT_KEY_RE = /^'((?:[^']|'')*)'$/;
const NUMERIC_KEY_RE = /^-?\d+(\.\d+)?$/;
const POSITIVE_INT_KEY_RE = /^\d+$/;

/**
 * Canonical addressed entity key bound into the durable transaction requestDigest (B2).
 * Normalizes valid named/unnamed OData key syntax without querying records so idempotent replays
 * on a different URL key (e.g. DELETE Books(999) reusing DELETE Books(7)'s Idempotency-Key) always conflict.
 */
function canonicalRequestKey(method: 'POST' | 'PATCH' | 'DELETE', set: EntitySet, keyText: string | undefined): string {
  if (method === 'POST') return `t:${set.tableId}:insert`;
  let text = (keyText ?? '').trim();
  if (!text) throw fms.syntax('key');
  const named = NAMED_KEY_RE.exec(text);
  if (named) {
    const parsedName = nameOf(named[1]);
    if (!parsedName || !parsedName.name) throw fms.syntax('key');
    if (!set.key) throw fms.selectField(parsedName.name);
    const same = parsedName.quoted
      ? parsedName.name === set.key.name
      : parsedName.name.toLowerCase() === set.key.name.toLowerCase();
    if (!same) throw fms.selectField(parsedName.name);
    text = named[2].trim();
    if (!text) throw fms.syntax('key');
  }
  const quoted = QUOTED_TEXT_KEY_RE.exec(text);
  if (set.key) {
    if (set.key.type === 'text') {
      if (!quoted) {
        if (NUMERIC_KEY_RE.test(text)) throw fms.incompatible();
        throw fms.syntax('key');
      }
      const unescaped = quoted[1].replace(/''/g, "'");
      return `t:${set.tableId}:k:${set.key.fieldId}:str:${JSON.stringify(unescaped)}`;
    }
    if (set.key.type === 'number') {
      if (quoted) throw fms.incompatible();
      if (!NUMERIC_KEY_RE.test(text)) throw fms.syntax('key');
      const canon = canonicalDecimal(text);
      if (canon === undefined) throw fms.syntax('key');
      return `t:${set.tableId}:k:${set.key.fieldId}:num:${canon}`;
    }
    throw new ODataError(501, '3', `Target record key type '${set.key.type}' is not supported for writes`);
  }
  if (quoted) throw fms.incompatible();
  if (!POSITIVE_INT_KEY_RE.test(text)) throw fms.syntax('key');
  const big = BigInt(text);
  if (big <= 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) throw fms.syntax('key');
  return `t:${set.tableId}:rowid:${big.toString()}`;
}

/** Execute an authenticated OData POST, PATCH, or DELETE transaction against the native .fmp12 file. */
export async function executeODataWrite(
  req: IncomingMessage,
  method: 'POST' | 'PATCH' | 'DELETE',
  dbName: string,
  base: string,
  setName: string,
  quotedSet: boolean,
  keyText: string | undefined,
  format: Format,
  cancel: Cancellation,
  wctx: WriteRequestContext,
  deps: WriteRouterDeps,
): Promise<WriteResponse> {
  const { txId, clientSupplied } = parseTransactionIdHeader(req);
  const explicitGen = parseExpectedGenerationHeader(req);
  const ifMatch = method === 'POST' ? ({ kind: 'none' } as const) : parseIfMatch(req.headers['if-match']);
  const returnMinimal = /\breturn\s*=\s*minimal\b/i.test(String(req.headers.prefer ?? ''));
  const jsonType = JSON_TYPE + (format.noMetadata ? ';metadata=none' : '') + (format.ieee754 ? ';IEEE754Compatible=true' : '');

  if (method === 'DELETE') {
    if ((req.headers['content-length'] && req.headers['content-length'] !== '0') || req.headers['transfer-encoding']) {
      throw new ODataError(400, '-1002', 'DELETE requests carry no body');
    }
  } else {
    const ct = String(req.headers['content-type'] ?? '');
    if (!/^application\/json\b/i.test(ct.trim())) {
      throw new ODataError(415, '-1002', 'Content-Type must be application/json');
    }
  }

  let parsedBody: Map<string, RawJsonValue> | undefined;
  let bodyIeee754 = false;
  if (method === 'POST' || method === 'PATCH') {
    const ct = String(req.headers['content-type'] ?? '');
    bodyIeee754 = /IEEE754Compatible=true/i.test(ct);
    const rawBody = await readBodyText(req, deps.config.limits.maxWriteBodyBytes);
    if (rawBody.trim().length === 0) {
      throw new ODataError(400, '-1002', `${method} requires a JSON object body`);
    }
    parsedBody = parseJsonObjectRaw(rawBody);
  }

  const writeOp: WriteOperation = method === 'POST' ? 'create' : method === 'PATCH' ? 'update' : 'delete';
  const maxAttempts = method === 'POST' && explicitGen === undefined ? 3 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let snapshot: Snapshot;
    let principal: Principal;
    let set: EntitySet;
    let shownSet: EntitySet;
    let operation: WriteOperationRequest;
    let expectedVersion: ExpectedVersion;
    let requestKey: string;
    const reconcileByReceiptVersion = clientSupplied && explicitGen === undefined;
    let replayCheckArgs:
      | {
          principal: Principal;
          set: EntitySet;
          shownSet: EntitySet;
          requestKey: string;
          mappedFields?: Record<string, string | null>;
        }
      | undefined;

    const lease = deps.host.acquire(dbName);
    let leaseReleased = false;
    const releaseOnce = () => {
      if (!leaseReleased) {
        leaseReleased = true;
        lease.release();
      }
    };
    try {
      snapshot = lease.snapshot;
      wctx.generation = snapshot.generation.seq;
      principal = deps.signIn(req, dbName, snapshot);
      const rawModel = deps.modelFor(snapshot, dbName);
      const rawSet = rawModel.sets.find((s) => s.name === setName) ?? (quotedSet ? undefined : rawModel.sets.find((s) => s.name.toLowerCase() === setName.toLowerCase()));
      if (!rawSet) throw fms.noTable(setName);

      // Authorize write against current principal/profile before mapping fields, inspecting receipts, or looking up records.
      deps.authz(principal, writeOp, rawSet, snapshot);

      const projectedModel = projectModelForPrincipal(rawModel, principal, snapshot);
      const viewableNames = new Set(projectedModel.sets.map((s) => s.name));
      set = projectSetForPrincipal(rawSet, principal, viewableNames);
      shownSet = setName === set.name ? set : { ...set, name: setName };

      // Compute canonical addressed entity key (validates URL key syntax before any receipt lookup).
      requestKey = canonicalRequestKey(method, set, keyText);
      const mappedFields = method === 'DELETE' ? undefined : mapWriteFields(parsedBody!, set, bodyIeee754, method);

      // For client-supplied idempotency keys without an explicit generation pin, check whether this
      // transactionId already committed BEFORE evaluating current-row existence or current If-Match (B1/B2).
      if (clientSupplied && explicitGen === undefined) {
        replayCheckArgs = { principal, set, shownSet, requestKey, mappedFields };
      }

      if (replayCheckArgs) {
        releaseOnce();
        const prior = await lookupCommittedReceipt(deps.host, dbName, principal, writeOp, set.tableId, txId);
        if (prior) {
          const expectedOp = method === 'POST' ? 'insert' : method === 'PATCH' ? 'update' : 'delete';
          if (prior.operation !== expectedOp || prior.tableId !== set.tableId) {
            throw fms.conflict('Transaction ID was already committed with a different operation or table');
          }
          if (method !== 'POST' && ifMatch.kind === 'modId' && prior.expectedRecordModId !== null && ifMatch.modId !== prior.expectedRecordModId) {
            throw fms.conflict('Transaction ID was already committed with a different If-Match version');
          }
          const replayOp: WriteOperationRequest =
            method === 'POST'
              ? { kind: 'insert', tableId: set.tableId, values: mappedFields! }
              : method === 'DELETE'
                ? { kind: 'delete', tableId: set.tableId, recordId: prior.recordId }
                : { kind: 'update', tableId: set.tableId, recordId: prior.recordId, set: mappedFields! };
          const replayExpected: ExpectedVersion = {
            generation: prior.previousGeneration,
            sourceSha256: prior.previousSha256,
            ...(prior.expectedRecordModId !== null ? { recordModId: prior.expectedRecordModId } : {}),
          };
          const replayRes = await transact(deps.host, dbName, principal, replayExpected, [replayOp], {
            transactionId: txId,
            allowSplit: method !== 'DELETE',
            reconcileByReceiptVersion: true,
            requestKey,
          });
          if (replayRes.ok) {
            return buildWriteSuccessResponse(replayRes, principal, method, dbName, base, set, shownSet, format, returnMinimal, jsonType, cancel, wctx, deps);
          }
          throw mapTransactFailure(replayRes, method, ifMatch.kind !== 'none', txId);
        }
        // Not previously committed: re-acquire a fresh lease to resolve target & version cleanly.
        const freshLease = deps.host.acquire(dbName);
        try {
          snapshot = freshLease.snapshot;
          wctx.generation = snapshot.generation.seq;
          principal = deps.signIn(req, dbName, snapshot);
          deps.authz(principal, writeOp, set, snapshot);
          if (method === 'POST') {
            operation = { kind: 'insert', tableId: set.tableId, values: mappedFields! };
            expectedVersion = {
              generation: snapshot.generation.seq,
              sourceSha256: snapshot.generation.sha256,
            };
          } else {
            const target = resolveWriteTarget(snapshot, set, keyText ?? '', cancel);
            if (!target.ok) throw mapTargetFailure(target.code, method);
            if (principal.profile.kind === 'custom') {
              const targetRec = snapshot.record(set.tableId, target.recordId, cancel);
              if (targetRec) {
                const recAuth = evaluateRecordAccess(snapshot, principal, set.tableId, method === 'PATCH' ? 'edit' : 'delete', targetRec, cancel);
                if (!recAuth.allowed) throw recAuth.unsupported ? fms.accessDenied() : fms.forbidden();
              }
            }
            if (ifMatch.kind === 'modId' && ifMatch.modId !== target.recordModId) {
              throw fms.preconditionFailed(`If-Match W/"${ifMatch.modId}" does not match current ROWMODID ${target.recordModId} (306)`);
            }
            expectedVersion = {
              generation: target.generation,
              sourceSha256: target.sourceSha256,
              recordModId: target.recordModId,
            };
            operation =
              method === 'DELETE'
                ? { kind: 'delete', tableId: set.tableId, recordId: target.recordId }
                : { kind: 'update', tableId: set.tableId, recordId: target.recordId, set: mappedFields! };
          }
        } finally {
          freshLease.release();
        }
      } else {
        if (explicitGen !== undefined && explicitGen !== snapshot.generation.seq) {
          throw ifMatch.kind !== 'none'
            ? fms.preconditionFailed(`Expected generation ${explicitGen} does not match current ${snapshot.generation.seq}`)
            : fms.conflict(`Expected generation ${explicitGen} does not match current ${snapshot.generation.seq}`);
        }
        if (method === 'POST') {
          operation = { kind: 'insert', tableId: set.tableId, values: mappedFields! };
          expectedVersion = {
            generation: snapshot.generation.seq,
            sourceSha256: snapshot.generation.sha256,
          };
        } else {
          const target = resolveWriteTarget(snapshot, set, keyText ?? '', cancel);
          if (!target.ok) throw mapTargetFailure(target.code, method);
          if (principal.profile.kind === 'custom') {
            const targetRec = snapshot.record(set.tableId, target.recordId, cancel);
            if (targetRec) {
              const recAuth = evaluateRecordAccess(snapshot, principal, set.tableId, method === 'PATCH' ? 'edit' : 'delete', targetRec, cancel);
              if (!recAuth.allowed) throw recAuth.unsupported ? fms.accessDenied() : fms.forbidden();
            }
          }
          if (ifMatch.kind === 'modId' && ifMatch.modId !== target.recordModId) {
            throw fms.preconditionFailed(`If-Match W/"${ifMatch.modId}" does not match current ROWMODID ${target.recordModId} (306)`);
          }
          expectedVersion = {
            generation: target.generation,
            sourceSha256: target.sourceSha256,
            recordModId: target.recordModId,
          };
          operation =
            method === 'DELETE'
              ? { kind: 'delete', tableId: set.tableId, recordId: target.recordId }
              : { kind: 'update', tableId: set.tableId, recordId: target.recordId, set: mappedFields! };
        }
      }
    } finally {
      releaseOnce();
    }

    const result = await transact(deps.host, dbName, principal, expectedVersion, [operation], {
      transactionId: txId,
      allowSplit: method !== 'DELETE',
      requestKey,
      ...(reconcileByReceiptVersion ? { reconcileByReceiptVersion: true } : {}),
    });

    if (result.ok) {
      return buildWriteSuccessResponse(result, principal, method, dbName, base, set, shownSet, format, returnMinimal, jsonType, cancel, wctx, deps);
    }

    // Retry unpinned POST on concurrent generation advance (re-authenticating on fresh generation).
    if (
      method === 'POST' &&
      explicitGen === undefined &&
      attempt + 1 < maxAttempts &&
      (result.code === 'stale-generation' || result.code === 'source-digest-mismatch')
    ) {
      continue;
    }

    deps.logs.audit({
      requestId: wctx.requestId,
      db: wctx.dbId,
      account: wctx.accountId,
      stage: 'commit',
      decision: 'deny',
      reason: `${result.category}:${result.code}`,
      operation: writeOp,
      table: deps.logs.id('db', dbName.toLowerCase(), 'table', set.tableId).replace(/^db_/, 'tbl_'),
      generation: wctx.generation,
    });
    throw mapTransactFailure(result, method, ifMatch.kind !== 'none', txId);
  }

  throw fms.conflict('Concurrent write retries exhausted');
}

function buildWriteSuccessResponse(
  receipt: CommitReceipt,
  principal: Principal,
  method: 'POST' | 'PATCH' | 'DELETE',
  dbName: string,
  base: string,
  set: EntitySet,
  shownSet: EntitySet,
  format: Format,
  returnMinimal: boolean,
  jsonType: string,
  cancel: Cancellation,
  wctx: WriteRequestContext,
  deps: WriteRouterDeps,
): WriteResponse {
  wctx.generation = receipt.generation;
  deps.logs.audit({
    requestId: wctx.requestId,
    db: wctx.dbId,
    account: wctx.accountId,
    stage: 'commit',
    decision: 'allow',
    reason: receipt.replayed ? 'committed-replayed' : 'committed',
    operation: method === 'POST' ? 'create' : method === 'PATCH' ? 'update' : 'delete',
    table: deps.logs.id('db', dbName.toLowerCase(), 'table', set.tableId).replace(/^db_/, 'tbl_'),
    generation: receipt.generation,
  });

  const commonHeaders: Record<string, string> = {
    'X-Transaction-Id': receipt.transactionId,
    'X-Transaction-Replayed': String(receipt.replayed),
  };

  if (method === 'DELETE') {
    return {
      status: 204,
      body: '',
      contentType: JSON_TYPE,
      headers: { ...commonHeaders, 'fmodata.affected_rows': '1' },
    };
  }

  const readLease = deps.host.acquire(dbName);
  try {
    const snap = readLease.snapshot;
    const rawModel = deps.modelFor(snap, dbName);
    const projectedModel = projectModelForPrincipal(rawModel, principal, snap);
    const viewableNames = new Set(projectedModel.sets.map((s) => s.name));
    const rawFreshSet = rawModel.sets.find((s) => s.tableId === set.tableId && s.occurrenceId === set.occurrenceId);
    const freshSet = rawFreshSet ? projectSetForPrincipal(rawFreshSet, principal, viewableNames) : set;
    const freshShown = shownSet.name === freshSet.name ? freshSet : { ...freshSet, name: shownSet.name };
    const record = snap.record(freshSet.tableId, receipt.recordId, cancel);
    const canView = makeRecordViewFilter(snap, principal, cancel);
    const canSeeRecord = !!record && (!canView || canView(freshSet.tableId, record));
    const etagMod = record?.modId ?? receipt.nextRecordModId ?? 0;
    const etag = `W/"${etagMod}"`;
    const headers: Record<string, string> = {
      ...commonHeaders,
      ETag: etag,
      ...(method === 'PATCH' ? { 'fmodata.affected_rows': '1' } : {}),
    };

    if (!record) {
      // Edge case: record was deleted in a later generation before readback of a replayed receipt.
      return {
        status: returnMinimal ? 204 : method === 'POST' ? 201 : 200,
        body: returnMinimal ? '' : stringify({ '@context': `${base}/$metadata#${freshShown.name}/$entity`, ROWID: receipt.recordId, ROWMODID: etagMod }),
        contentType: jsonType,
        headers: returnMinimal ? { ...headers, 'Preference-Applied': 'return=minimal' } : headers,
      };
    }

    // S3: If post-write ownership/view predicate no longer admits viewing this record, never echo its fields.
    if (!canSeeRecord) {
      return {
        status: 204,
        body: '',
        contentType: jsonType,
        headers: returnMinimal ? { ...headers, 'Preference-Applied': 'return=minimal' } : headers,
      };
    }

    const row = { record, expanded: new Map<string, never>() };
    const shape: Shape = { props: freshShown.props, rowid: false, rowmodid: false, expand: [] };
    const canLink = deps.canLinkCheck(snap, row, freshShown, shape, format, cancel, canView);
    const key = entityKey(row, freshShown);
    const addressable = key !== undefined && (freshShown.key?.type !== 'number' || (canLink !== undefined && canLink(freshShown, key)));
    if (addressable && key !== undefined) {
      const entityUrl = `${base}/${encodeSet(freshShown.name)}(${key})`;
      if (method === 'POST') headers.Location = entityUrl;
      headers['OData-EntityId'] = entityUrl;
    }

    if (returnMinimal) {
      return {
        status: 204,
        body: '',
        contentType: jsonType,
        headers: { ...headers, 'Preference-Applied': 'return=minimal' },
      };
    }

    const body = {
      ...(format.noMetadata ? {} : { '@context': `${base}/$metadata#${freshShown.name}/$entity` }),
      ...entity(row, freshShown, shape, base, format, canLink),
    };
    return {
      status: method === 'POST' ? 201 : 200,
      body: stringify(body),
      contentType: jsonType,
      headers,
    };
  } finally {
    readLease.release();
  }
}
