// R6-A/R6-B private write catalog: complete raw + decoded inventory of tables, occurrences, fields,
// options, formulas and relationships for server-side semantic preflight (src/native/write-plan.ts).
//
// DRAFT — research only; product write gate CLOSED. Never exposed through Snapshot.catalog(),
// OData $metadata, or client API responses. Absence in decoded schema never proves absence of effects:
// every raw catalog entry under [3,16,5], [3,17,5], [3,251,5] and [table,3,5] is inspected and
// reconciled against the reader's decoded Schema.

import { createHash } from 'node:crypto';
import {
  calcTokens,
  decodeCalc,
  getParameterName,
  metadataTree,
  pathValue,
  readLookup,
  schemaFieldNamer,
  type AutoEnterValue,
  type Field,
  type FieldKind,
  type FieldLookup,
  type FieldType,
  type FmpFile,
  type Node,
  type Schema,
} from '../../vendor/fmp12-reader/src/index.ts';
import { decodeTextChars, decodeTextExact } from '../../vendor/fmp12-reader/src/scsu.ts';
import { NameTable, parse, type Node as CalcNode } from '../../vendor/fmp12-calc/src/parser.ts';

const FIELD_KINDS: Record<number, FieldKind> = { 1: 'normal', 2: 'calculation', 3: 'summary' };
const FIELD_TYPES: Record<number, FieldType> = {
  1: 'text',
  2: 'number',
  3: 'date',
  4: 'time',
  5: 'timestamp',
  6: 'container',
};
const AUTO_ENTER_VALUES: readonly AutoEnterValue[] = [
  'creationDate',
  'creationTime',
  'creationTimestamp',
  'creationName',
  'creationAccountName',
  'modificationDate',
  'modificationTime',
  'modificationTimestamp',
  'modificationName',
  'modificationAccountName',
];
const JOIN_OPERATORS = ['=', '≠', '<', '≤', '>', '≥', '×'] as const;
const INDEX_LANGUAGES: Record<number, string> = { 21: 'English', 31: 'Japanese' };

/**
 * Functions whose evaluation can dynamically reference fields, cross tables without relationships,
 * invoke custom/external logic, or depend on non-local evaluation context.
 */
const DYNAMIC_OR_CROSS_TABLE_FUNCTIONS = new Set([
  'evaluate',
  'getfield',
  'executesql',
  'getnthrecord',
  'getsummary',
  'getlayoutobjectattribute',
  'valuelistitems',
  'lookup',
  'lookupnext',
  'getfieldname',
  'self',
  'while',
  'isvalidexpression',
  'mbs',
]);

export interface FormulaFieldRef {
  readonly occurrenceId: number;
  readonly tableId: number;
  readonly fieldId: number;
  readonly fieldName: string;
  readonly sameOccurrence: boolean;
  readonly sameTable: boolean;
  readonly global: boolean;
  readonly kind: FieldKind;
  readonly type: FieldType;
  readonly unstored: boolean;
  readonly repetitions: number;
  readonly hasExplicitRep: boolean;
}

export type AnalyzedFormula =
  | {
      readonly ok: true;
      readonly contextOccurrenceId: number;
      readonly contextTableId: number;
      readonly text: string;
      readonly ast: CalcNode;
      readonly refs: readonly FormulaFieldRef[];
      readonly getParams: readonly string[];
      readonly calls: readonly string[];
      readonly hasDynamicOrExternalCall: boolean;
      readonly hasVariables: boolean;
      readonly hasLet: boolean;
      readonly unresolvedRefs: boolean;
      readonly hasExternalRef: boolean;
      /** Presence and verified consistency status of sibling compiled key 6 alongside source key 5. */
      readonly siblingK6: 'absent' | 'consistent';
      /** SHA-256 of raw key-5 source token stream (never raw formula text). */
      readonly k5Sha256: string;
      /** SHA-256 of raw key-6 sibling stream when present. */
      readonly k6Sha256?: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly contextOccurrenceId?: number;
    };

export type SerialModeSignature = 'on-commit-evidenced' | 'on-creation-evidenced' | 'unknown';

export interface RawAutoEnter {
  readonly rawByte10: number;
  readonly rawByte11: number;
  readonly rawByte3: number;
  readonly hasValue: boolean;
  readonly value?: AutoEnterValue;
  readonly valueUnknown: boolean;
  readonly hasSerial: boolean;
  readonly serialNextPresent: boolean;
  readonly serialNextLongOrSegment: boolean;
  readonly serialNextRaw?: string;
  /** Exact SCSU single-byte decoded text of inline [table,3,5,field] k12 when present and decodable. */
  readonly serialNextExact?: string;
  /** Hex-encoded raw bytes of inline [table,3,5,field] k12 when present. */
  readonly serialNextRawBytesHex?: string;
  readonly serialIncrementRaw: number;
  /**
   * XML-correlated raw signature for numeric field-serial timing within bounded R6-B evidence:
   *  - defLength >= 26 && def[10] === 0x03 && def[11] === 0x02 => 'on-commit-evidenced'
   *  - defLength >= 26 && def[10] === 0x01 && def[11] === 0x02 => 'on-creation-evidenced'
   *  - otherwise => 'unknown' (not generalized as a universal native flag decode).
   */
  readonly serialModeSignature: SerialModeSignature;
  /** Native onCommit flag is not decoded by vendor/fmp12-reader/src/schema.ts. */
  readonly serialOnCommitDecoded: false;
  readonly hasData: boolean;
  readonly dataRawPresent: boolean;
  readonly hasCalculation: boolean;
  readonly hasLookupBit: boolean;
  readonly lookupActive: boolean;
  readonly lookupUndecodable: boolean;
  readonly lookup?: FieldLookup;
  readonly evaluateWhenEmpty: boolean;
  /** Bit 0x40 of def[11] (candidate lastVisited; not decoded in schema.ts). */
  readonly hasUnknownBit40: boolean;
  readonly replaceExisting: boolean;
  readonly prohibitModification: boolean;
}

export interface RawValidation {
  readonly rawByte14: number;
  readonly rawByte15: number;
  readonly anyFlag: boolean;
  readonly valueList: boolean;
  readonly maxLength: boolean;
  readonly always: boolean;
  readonly unknownV1Bit08: boolean;
  readonly strictType?: 'number' | 'date4' | 'time';
  readonly multipleStrictTypes: boolean;
  readonly messageCalculation: boolean;
  readonly calculationBits: number;
  readonly hasCalculation: boolean;
  readonly hasRawChild25: boolean;
  readonly strict: boolean;
  readonly notEmpty: boolean;
  readonly unique: boolean;
  readonly existing: boolean;
  readonly range: boolean;
  readonly hasMessage: boolean;
}

export interface WriteCatalogField {
  readonly id: number;
  readonly tableId: number;
  readonly name?: string;
  readonly kind: FieldKind;
  readonly type: FieldType;
  readonly defLength: number;
  readonly global: boolean;
  readonly unstored: boolean;
  readonly repetitions: number;
  readonly index: {
    readonly value: boolean;
    readonly word: boolean;
    readonly noAutoIndex: boolean;
    readonly languageId: number;
    readonly language?: string;
  };
  readonly autoEnter: RawAutoEnter;
  readonly validation: RawValidation;
  readonly hasRawChild5: boolean;
  readonly calculation?: AnalyzedFormula;
  readonly validationCalculation?: AnalyzedFormula;
  readonly issues: readonly string[];
}

export interface WriteCatalogTable {
  readonly id: number;
  readonly name?: string;
  readonly fields: readonly WriteCatalogField[];
  readonly fieldsById: ReadonlyMap<number, WriteCatalogField>;
  readonly issues: readonly string[];
}

export interface WriteCatalogOccurrence {
  readonly id: number;
  readonly name?: string;
  readonly baseTableId?: number;
  readonly dataSourceId?: number;
  readonly local: boolean;
  readonly issues: readonly string[];
}

export interface WriteCatalogPredicate {
  readonly operatorByte: number;
  readonly operator?: (typeof JOIN_OPERATORS)[number];
  readonly leftFieldId?: number;
  readonly rightFieldId?: number;
  readonly valid: boolean;
}

export interface WriteCatalogRelationship {
  readonly id: number;
  readonly leftOccurrenceId?: number;
  readonly rightOccurrenceId?: number;
  readonly leftTableId?: number;
  readonly rightTableId?: number;
  readonly leftCreate: boolean;
  readonly rightCreate: boolean;
  readonly leftDelete: boolean;
  readonly rightDelete: boolean;
  readonly leftSort: boolean;
  readonly rightSort: boolean;
  readonly unknownOptionBits: number;
  readonly predicates: readonly WriteCatalogPredicate[];
  readonly issues: readonly string[];
}

export interface WriteCatalog {
  readonly tables: readonly WriteCatalogTable[];
  readonly tablesById: ReadonlyMap<number, WriteCatalogTable>;
  readonly occurrences: readonly WriteCatalogOccurrence[];
  readonly occurrencesById: ReadonlyMap<number, WriteCatalogOccurrence>;
  readonly occurrencesByTable: ReadonlyMap<number, readonly number[]>;
  readonly relationships: readonly WriteCatalogRelationship[];
  readonly customFunctionNames: ReadonlySet<string>;
  readonly globalIssues: readonly string[];
  /** Deterministic SHA-256 digest of the raw+decoded write-catalog inventory. */
  readonly catalogDigest: string;
}

function u32(b: Uint8Array, at: number): number {
  return ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
}

function readTaggedRef(b: Uint8Array, at: number): { ok: boolean; tag: number; value: number | undefined; next: number } {
  if (at + 2 > b.length) return { ok: false, tag: 0, value: undefined, next: b.length };
  const tag = b[at];
  const len = b[at + 1];
  if (len === 0 || at + 2 + len > b.length) return { ok: false, tag, value: undefined, next: b.length };
  const value = pathValue(b.subarray(at + 2, at + 2 + len));
  return { ok: value !== undefined, tag, value, next: at + 2 + len };
}

function nonNumberedSegments(n: Node | undefined): string[] {
  if (!n) return [];
  const out: string[] = [];
  for (const k of n.children.keys()) if (typeof k !== 'number') out.push(String(k));
  return out;
}

function foldFieldName(name: string): string {
  return name.toLowerCase().replace(/ς/g, 'σ');
}

function sha256Bytes(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

/** Sibling compiled form of a calculation node: key 6, inline or as a segment/long value. */
function calcCompiledTokens(n: Node | undefined): Uint8Array | undefined {
  return n && (n.kv.get(6) ?? n.segments.get(6) ?? n.child(6)?.longBytes());
}

type CalcStreamToken =
  | { readonly kind: 'punct'; readonly code: number }
  | { readonly kind: 'str'; readonly text: string }
  | { readonly kind: 'num'; readonly text: string }
  | { readonly kind: 'var'; readonly opcode: 0x0b | 0x1a; readonly name: string }
  | {
      readonly kind: 'field';
      readonly flags: number;
      readonly to: number | undefined;
      readonly field: number | undefined;
      readonly missingField: boolean;
      readonly rep: number;
    }
  | { readonly kind: 'ext'; readonly rawHex: string }
  | { readonly kind: 'cf'; readonly id: number | undefined }
  | { readonly kind: 'get-op' }
  | { readonly kind: 'get-compact'; readonly paramId: number }
  | { readonly kind: 'get-param'; readonly paramId: number }
  | { readonly kind: 'fn2'; readonly id: number }
  | { readonly kind: 'fn1'; readonly id: number };

type TokenizeResult =
  | { readonly ok: true; readonly tokens: readonly CalcStreamToken[] }
  | { readonly ok: false; readonly reason: string };

/**
 * Tokenize a raw calculation stream (k5 or k6) using the evidenced token grammar in
 * vendor/fmp12-reader/src/calc.ts. Whitespace/comment tokens (0x0c/0x0d/0x0e) are skipped only
 * when `allowWhitespace` is true (k5) and refused in k6.
 */
function tokenizeCalcStream(b: Uint8Array, allowWhitespace: boolean): TokenizeResult {
  const out: CalcStreamToken[] = [];
  let i = 0;

  const parseLiteral = (at: number): { text: string; end: number } | undefined => {
    if (at >= b.length || b[at] !== 0x13) return undefined;
    let p = at + 1;
    if (p >= b.length) return undefined;
    let n = b[p++];
    if (n & 0x80) {
      if (p >= b.length) return undefined;
      n = ((n & 0x7f) << 8) | b[p++];
    }
    let decoded: { text: string; end: number };
    try {
      decoded = decodeTextChars(b.subarray(p), n);
    } catch {
      return undefined;
    }
    if (p + decoded.end >= b.length || b[p + decoded.end] !== 0) return undefined;
    return { text: decoded.text, end: p + decoded.end + 1 };
  };

  while (i < b.length) {
    const c = b[i];
    if (c === 0x0c || c === 0x0d || c === 0x0e) {
      if (!allowWhitespace) return { ok: false, reason: 'formula-sibling-k6-unexpected-whitespace' };
      const lit = parseLiteral(i + 1);
      if (!lit) return { ok: false, reason: 'formula-token-stream-malformed' };
      i = lit.end;
      continue;
    }
    if (c === 0x13) {
      const lit = parseLiteral(i);
      if (!lit) return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      out.push({ kind: 'str', text: lit.text });
      i = lit.end;
      continue;
    }
    if (c === 0x1a || c === 0x0b) {
      if (i + 2 > b.length) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      let decoded: { text: string; end: number };
      try {
        decoded = decodeTextChars(b.subarray(i + 2), b[i + 1]);
      } catch {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      if (c === 0x0b) {
        if (i + 2 + decoded.end + 2 > b.length || b[i + 2 + decoded.end] !== 0 || b[i + 3 + decoded.end] !== 0) {
          return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
        }
      }
      out.push({ kind: 'var', opcode: c, name: decoded.text });
      i += 2 + decoded.end + (c === 0x0b ? 2 : 0);
      continue;
    }
    if (c === 0x10) {
      if (i + 6 > b.length) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const intLimbs = dv.getUint16(i + 2);
      const numEnd = i + 6 + (intLimbs + 2) * 4 + 2;
      if (numEnd > b.length) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      try {
        const res = decodeCalc(b.subarray(i, numEnd));
        if (res.unknown.length > 0) {
          return { ok: false, reason: allowWhitespace ? 'formula-undecoded-tokens' : 'formula-sibling-k6-unknown-token' };
        }
        out.push({ kind: 'num', text: res.text });
      } catch {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      i = numEnd;
      continue;
    }
    if (c === 0x16) {
      if (i + 2 > b.length) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      const flags = b[i + 1];
      let j = i + 2;
      let to: number | undefined;
      let field: number | undefined;
      let missingField = false;
      while (j < b.length && (b[j] === 0x02 || b[j] === 0x03 || b[j] === 0x04)) {
        const tag = b[j];
        if (j + 2 > b.length) {
          return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
        }
        const n = b[j + 1];
        if (j + 2 + n > b.length) {
          return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
        }
        const val = pathValue(b.subarray(j + 2, j + 2 + n));
        if (tag === 0x04) to = val;
        else if (tag === 0x02) field = val;
        else missingField = true;
        j += 2 + n;
      }
      if (j + 2 > b.length) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      const rep = (b[j] << 8) | b[j + 1];
      out.push({ kind: 'field', flags, to, field, missingField, rep });
      i = j + 2;
      continue;
    }
    if (c === 0x1d) {
      if (i + 10 > b.length) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      try {
        const res = decodeCalc(b.subarray(i, i + 10));
        if (res.unknown.length > 0) {
          return { ok: false, reason: allowWhitespace ? 'formula-undecoded-tokens' : 'formula-sibling-k6-unknown-token' };
        }
      } catch {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      out.push({ kind: 'ext', rawHex: Buffer.from(b.subarray(i, i + 10)).toString('hex') });
      i += 10;
      continue;
    }
    if (c === 0x1b) {
      if (i + 4 > b.length || b[i + 1] !== 0x14) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      const n = b[i + 3];
      const total = 3 + b[i + 2];
      if (i + 4 + n > b.length || i + total > b.length || total < 4 + n) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      const id = pathValue(b.subarray(i + 4, i + 4 + n));
      out.push({ kind: 'cf', id });
      i += total;
      continue;
    }
    if (c >= 0x03 && c <= 0x07) {
      out.push({ kind: 'punct', code: c });
      i += 1;
      continue;
    }
    if (c === 0x9b) {
      if (!allowWhitespace) {
        const isParenPrefixed = i + 2 < b.length && b[i + 1] === 0x04 && b[i + 2] === 0x9c;
        const isTagPrefixed = i + 2 < b.length && b[i + 1] === 0x9c;
        if (!isParenPrefixed && !isTagPrefixed) {
          if (i + 2 > b.length) {
            return { ok: false, reason: 'formula-sibling-k6-malformed' };
          }
          if (getParameterName(b[i + 1]) === undefined) {
            return { ok: false, reason: 'formula-sibling-k6-unknown-token' };
          }
          out.push({ kind: 'get-compact', paramId: b[i + 1] });
          i += 2;
          continue;
        }
      }
      out.push({ kind: 'get-op' });
      i += 1;
      continue;
    }
    if (c === 0x9c) {
      if (i + 2 > b.length) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      if (getParameterName(b[i + 1]) === undefined) {
        return { ok: false, reason: allowWhitespace ? 'formula-undecoded-tokens' : 'formula-sibling-k6-unknown-token' };
      }
      out.push({ kind: 'get-param', paramId: b[i + 1] });
      i += 2;
      continue;
    }
    if (c >= 0xf8 && c <= 0xfd) {
      if (i + 2 > b.length) {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      try {
        const res = decodeCalc(b.subarray(i, i + 2));
        if (res.unknown.length > 0) {
          return { ok: false, reason: allowWhitespace ? 'formula-undecoded-tokens' : 'formula-sibling-k6-unknown-token' };
        }
      } catch {
        return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
      }
      out.push({ kind: 'fn2', id: (c << 8) | b[i + 1] });
      i += 2;
      continue;
    }
    try {
      const res = decodeCalc(b.subarray(i, i + 1));
      if (res.unknown.length > 0) {
        return { ok: false, reason: allowWhitespace ? 'formula-undecoded-tokens' : 'formula-sibling-k6-unknown-token' };
      }
    } catch {
      return { ok: false, reason: allowWhitespace ? 'formula-token-stream-malformed' : 'formula-sibling-k6-malformed' };
    }
    out.push({ kind: 'fn1', id: c });
    i += 1;
  }

  return { ok: true, tokens: out };
}

function isAtomToken(t: CalcStreamToken): boolean {
  return t.kind === 'str' || t.kind === 'num' || t.kind === 'field';
}

function isPunctToken(t: CalcStreamToken, code: number): boolean {
  return t.kind === 'punct' && t.code === code;
}

function sameAtomToken(a: CalcStreamToken, b: CalcStreamToken): boolean {
  if (a.kind === 'str' && b.kind === 'str') return a.text === b.text;
  if (a.kind === 'num' && b.kind === 'num') return a.text === b.text;
  if (a.kind === 'field' && b.kind === 'field') {
    // Allow display-qualification bit 0x04 to differ between source (k5) and compiled (k6) while
    // requiring identical TO id, field id, repetition, and all non-display flag bits.
    return (
      !a.missingField &&
      !b.missingField &&
      a.to !== undefined &&
      a.field !== undefined &&
      a.to === b.to &&
      a.field === b.field &&
      a.rep === b.rep &&
      (a.flags & ~0x04) === (b.flags & ~0x04)
    );
  }
  return false;
}

function sameFnToken(a: CalcStreamToken, b: CalcStreamToken): boolean {
  if (a.kind === 'fn1' && b.kind === 'fn1') return a.id === b.id;
  if (a.kind === 'fn2' && b.kind === 'fn2') return a.id === b.id;
  return false;
}

/**
 * Bound raw sibling k6 consistency against k5 without assuming k6 executes, without assuming
 * universal k5===k6 byte equality, and without hardcoding fixtures or offsets.
 * Admits only the evidenced prefix/non-whitespace sibling pairs (atomic literal/field,
 * Get(<param>), and unary built-in call <fn>(<atom>)); refuses inconsistent, malformed,
 * unknown-token, or unestablished complex sibling representations fail-closed.
 */
function verifyFormulaSiblingK6(k5: Uint8Array, k6: Uint8Array): { ok: true } | { ok: false; reason: string } {
  if (k6.length === 0) return { ok: false, reason: 'formula-sibling-k6-empty' };
  const t5Res = tokenizeCalcStream(k5, true);
  if (!t5Res.ok) return { ok: false, reason: t5Res.reason };
  const t6Res = tokenizeCalcStream(k6, false);
  if (!t6Res.ok) return { ok: false, reason: t6Res.reason };

  const t5 = t5Res.tokens;
  const t6 = t6Res.tokens;
  if (t6.length === 0) return { ok: false, reason: 'formula-sibling-k6-empty' };

  // Evidenced pair 1: single atomic literal or field reference.
  if (t5.length === 1 && isAtomToken(t5[0])) {
    if (t6.length === 1 && sameAtomToken(t5[0], t6[0])) return { ok: true };
    return { ok: false, reason: 'formula-sibling-k6-mismatch' };
  }

  // Evidenced pair 2: Get ( <param> ) — prefix compiled form with or without call parens (or param token).
  if (
    t5.length === 4 &&
    t5[0].kind === 'get-op' &&
    isPunctToken(t5[1], 0x04) &&
    t5[2].kind === 'get-param' &&
    isPunctToken(t5[3], 0x05)
  ) {
    const paramId = t5[2].paramId;
    const matchCompact = t6.length === 1 && t6[0].kind === 'get-compact' && t6[0].paramId === paramId;
    const matchWithParens =
      t6.length === 4 &&
      t6[0].kind === 'get-op' &&
      isPunctToken(t6[1], 0x04) &&
      t6[2].kind === 'get-param' &&
      t6[2].paramId === paramId &&
      isPunctToken(t6[3], 0x05);
    const matchPrefix =
      t6.length === 2 && t6[0].kind === 'get-op' && t6[1].kind === 'get-param' && t6[1].paramId === paramId;
    const matchParamOnly = t6.length === 1 && t6[0].kind === 'get-param' && t6[0].paramId === paramId;
    if (matchCompact || matchWithParens || matchPrefix || matchParamOnly) return { ok: true };
    return { ok: false, reason: 'formula-sibling-k6-mismatch' };
  }

  // Evidenced pair 3: unary built-in call <fn> ( <atom> ) — e.g. Upper ( Name ) or Upper ( TO::Name ).
  if (
    t5.length === 4 &&
    (t5[0].kind === 'fn1' || t5[0].kind === 'fn2') &&
    isPunctToken(t5[1], 0x04) &&
    isAtomToken(t5[2]) &&
    isPunctToken(t5[3], 0x05)
  ) {
    const matchWithParens =
      t6.length === 4 &&
      sameFnToken(t5[0], t6[0]) &&
      isPunctToken(t6[1], 0x04) &&
      sameAtomToken(t5[2], t6[2]) &&
      isPunctToken(t6[3], 0x05);
    const matchPrefix = t6.length === 2 && sameFnToken(t5[0], t6[0]) && sameAtomToken(t5[2], t6[1]);
    if (matchWithParens || matchPrefix) return { ok: true };
    return { ok: false, reason: 'formula-sibling-k6-mismatch' };
  }

  // Evidenced pair 4 (WO-4 / C3): empirically verified infix k5 <-> prefix-Polish k6 equivalence for
  // the bounded C3 expression subset (atoms, parens, unary Upper/Lower/Trim/Length, binary =, &, +, -, *).
  const C3_UNARY_FN1 = new Set([0x52, 0x54, 0x55, 0x64]); // Length, Lower, Upper, Trim
  const sameToken = (a: CalcStreamToken, b: CalcStreamToken): boolean =>
    (isAtomToken(a) && isAtomToken(b) && sameAtomToken(a, b)) ||
    ((a.kind === 'fn1' || a.kind === 'fn2') && (b.kind === 'fn1' || b.kind === 'fn2') && sameFnToken(a, b));
  const compileT5ToPrefix = (): CalcStreamToken[] | undefined => {
    let pos = 0;
    const peek = () => t5[pos];
    const isFn1 = (t: CalcStreamToken | undefined, ...ids: number[]) =>
      t !== undefined && t.kind === 'fn1' && ids.includes(t.id);
    const parsePrimary = (): CalcStreamToken[] | undefined => {
      const t = peek();
      if (!t) return undefined;
      if (isAtomToken(t)) {
        pos += 1;
        return [t];
      }
      if (isPunctToken(t, 0x04)) {
        pos += 1;
        const inner = parseEq();
        if (!inner || !isPunctToken(peek(), 0x05)) return undefined;
        pos += 1;
        return inner;
      }
      if (t.kind === 'fn1' && C3_UNARY_FN1.has(t.id) && isPunctToken(t5[pos + 1], 0x04)) {
        pos += 2;
        const arg = parseEq();
        if (!arg || !isPunctToken(peek(), 0x05)) return undefined;
        pos += 1;
        return [t, ...arg];
      }
      return undefined;
    };
    const parseMul = (): CalcStreamToken[] | undefined => {
      let left = parsePrimary();
      if (!left) return undefined;
      while (isFn1(peek(), 0x27)) {
        const op = t5[pos++];
        const right = parsePrimary();
        if (!right) return undefined;
        left = [op, ...left, ...right];
      }
      return left;
    };
    const parseAdd = (): CalcStreamToken[] | undefined => {
      let left = parseMul();
      if (!left) return undefined;
      while (isFn1(peek(), 0x25, 0x26)) {
        const op = t5[pos++];
        const right = parseMul();
        if (!right) return undefined;
        left = [op, ...left, ...right];
      }
      return left;
    };
    const parseConcat = (): CalcStreamToken[] | undefined => {
      let left = parseAdd();
      if (!left) return undefined;
      while (isFn1(peek(), 0x50)) {
        const op = t5[pos++];
        const right = parseAdd();
        if (!right) return undefined;
        left = [op, ...left, ...right];
      }
      return left;
    };
    const parseEq = (): CalcStreamToken[] | undefined => {
      let left = parseConcat();
      if (!left) return undefined;
      while (isFn1(peek(), 0x44)) {
        const op = t5[pos++];
        const right = parseConcat();
        if (!right) return undefined;
        left = [op, ...left, ...right];
      }
      return left;
    };
    const out = parseEq();
    return out && pos === t5.length ? out : undefined;
  };
  const expectedPrefix = compileT5ToPrefix();
  if (expectedPrefix) {
    if (expectedPrefix.length === t6.length && expectedPrefix.every((tok, idx) => sameToken(tok, t6[idx]))) {
      return { ok: true };
    }
    return { ok: false, reason: 'formula-sibling-k6-mismatch' };
  }

  // General k5/k6 prefix equivalence and native execution authority are not established beyond the bounded pairs above.
  return { ok: false, reason: 'formula-sibling-k6-unverified-representation' };
}

function analyzeFormulaNode(
  calcNode: Node | undefined,
  ownerTableId: number,
  fallbackContextOccurrenceId: number | undefined,
  namer: { field: ReturnType<typeof schemaFieldNamer>; customFunction: (id: number) => string },
  tablesById: Map<number, WriteCatalogTable>,
  occurrencesById: Map<number, WriteCatalogOccurrence>,
  occurrencesByFoldedName: Map<string, WriteCatalogOccurrence[]>,
  customFunctionNamesLower: Set<string>,
): AnalyzedFormula {
  if (!calcNode) return { ok: false, reason: 'formula-node-missing' };
  const ctxBytes = calcNode.kv.get(4);
  let contextOccurrenceId: number | undefined;
  if (ctxBytes !== undefined) {
    if (ctxBytes.length < 2 || 1 + ctxBytes[0] > ctxBytes.length) {
      return { ok: false, reason: 'formula-context-malformed' };
    }
    contextOccurrenceId = pathValue(ctxBytes.subarray(1, 1 + ctxBytes[0]));
    if (contextOccurrenceId === undefined) return { ok: false, reason: 'formula-context-malformed' };
  } else {
    contextOccurrenceId = fallbackContextOccurrenceId;
  }
  if (contextOccurrenceId === undefined) return { ok: false, reason: 'formula-context-missing' };
  const ctxOcc = occurrencesById.get(contextOccurrenceId);
  if (!ctxOcc || !ctxOcc.local || ctxOcc.baseTableId === undefined) {
    return { ok: false, reason: 'formula-context-unresolved-or-external', contextOccurrenceId };
  }

  const tokens = calcTokens(calcNode);
  if (!tokens || tokens.length === 0) {
    return { ok: false, reason: 'formula-tokens-missing', contextOccurrenceId };
  }
  const hasRawK6 = calcNode.kv.has(6) || calcNode.segments.has(6) || calcNode.children.has(6);
  const compiledTokens = calcCompiledTokens(calcNode);
  if (hasRawK6) {
    if (!compiledTokens || compiledTokens.length === 0) {
      return { ok: false, reason: 'formula-sibling-k6-empty', contextOccurrenceId };
    }
    const sib = verifyFormulaSiblingK6(tokens, compiledTokens);
    if (!sib.ok) {
      return { ok: false, reason: sib.reason, contextOccurrenceId };
    }
  }
  let decodedText: string;
  try {
    const decoded = decodeCalc(tokens, namer.field, namer.customFunction);
    if (decoded.unknown.length > 0 || /⟨[^⟩]*⟩/.test(decoded.text)) {
      return { ok: false, reason: 'formula-undecoded-tokens', contextOccurrenceId };
    }
    decodedText = decoded.text;
  } catch {
    return { ok: false, reason: 'formula-decode-error', contextOccurrenceId };
  }

  if (/<(Field|Table|Function) Missing>/.test(decodedText)) {
    return { ok: false, reason: 'formula-missing-object-ref', contextOccurrenceId };
  }
  if (/<plugin:/i.test(decodedText)) {
    return { ok: false, reason: 'formula-plugin-ref', contextOccurrenceId };
  }

  const ctxTable = tablesById.get(ctxOcc.baseTableId);
  const nameTable = new NameTable({
    fields: ctxTable ? ctxTable.fields.filter((f) => f.name !== undefined).map((f) => f.name!) : [],
    occurrences: [...occurrencesById.values()]
      .filter((o) => o.local && o.name !== undefined && o.baseTableId !== undefined)
      .map((o) => [
        o.name!,
        tablesById.get(o.baseTableId!)?.fields.filter((f) => f.name !== undefined).map((f) => f.name!) ?? [],
      ] as [string, string[]]),
  });

  let ast: CalcNode;
  try {
    ast = parse(decodedText, nameTable);
  } catch {
    return { ok: false, reason: 'formula-parse-error', contextOccurrenceId };
  }

  const refs: FormulaFieldRef[] = [];
  const getParams: string[] = [];
  const calls: string[] = [];
  let hasDynamicOrExternalCall = false;
  let hasVariables = false;
  let hasLet = false;
  let unresolvedRefs = false;
  let hasExternalRef = false;

  const walk = (n: CalcNode, letLocals: Set<string>): void => {
    switch (n.k) {
      case 'num':
      case 'str':
        return;
      case 'get':
        getParams.push(n.param);
        return;
      case 'var':
        if (n.name.startsWith('$') || !letLocals.has(foldFieldName(n.name))) {
          hasVariables = true;
        }
        if (n.rep) walk(n.rep, letLocals);
        return;
      case 'let': {
        hasLet = true;
        const inner = new Set(letLocals);
        for (const [name, value, rep] of n.binds) {
          walk(value, inner);
          if (rep) walk(rep, inner);
          if (name.startsWith('$')) hasVariables = true;
          else inner.add(foldFieldName(name));
        }
        walk(n.body, inner);
        return;
      }
      case 'unary':
        walk(n.a, letLocals);
        return;
      case 'bin':
        walk(n.a, letLocals);
        walk(n.b, letLocals);
        return;
      case 'call': {
        calls.push(n.name);
        const low = n.name.toLowerCase();
        if (DYNAMIC_OR_CROSS_TABLE_FUNCTIONS.has(low) || customFunctionNamesLower.has(low) || low.startsWith('<plugin:')) {
          hasDynamicOrExternalCall = true;
        }
        for (const a of n.args) walk(a, letLocals);
        return;
      }
      case 'field': {
        let occ: WriteCatalogOccurrence | undefined;
        if (n.occurrence === undefined) {
          occ = ctxOcc;
        } else {
          const matches = occurrencesByFoldedName.get(foldFieldName(n.occurrence)) ?? [];
          if (matches.length === 1) occ = matches[0];
          else {
            unresolvedRefs = true;
            return;
          }
        }
        if (!occ.local || occ.baseTableId === undefined) {
          hasExternalRef = true;
          unresolvedRefs = true;
          return;
        }
        const tbl = tablesById.get(occ.baseTableId);
        if (!tbl) {
          unresolvedRefs = true;
          return;
        }
        const exact = tbl.fields.filter((f) => f.name === n.name);
        const folded = exact.length === 1 ? exact : tbl.fields.filter((f) => f.name !== undefined && foldFieldName(f.name) === foldFieldName(n.name));
        if (folded.length !== 1) {
          unresolvedRefs = true;
          return;
        }
        const f = folded[0];
        refs.push({
          occurrenceId: occ.id,
          tableId: occ.baseTableId,
          fieldId: f.id,
          fieldName: f.name ?? '',
          sameOccurrence: occ.id === contextOccurrenceId,
          sameTable: occ.baseTableId === ownerTableId,
          global: f.global,
          kind: f.kind,
          type: f.type,
          unstored: f.unstored,
          repetitions: f.repetitions,
          hasExplicitRep: n.rep !== undefined,
        });
        if (n.rep) walk(n.rep, letLocals);
        return;
      }
    }
  };

  walk(ast, new Set());

  return {
    ok: true,
    contextOccurrenceId,
    contextTableId: ctxOcc.baseTableId,
    text: decodedText,
    ast,
    refs,
    getParams,
    calls,
    hasDynamicOrExternalCall,
    hasVariables,
    hasLet,
    unresolvedRefs,
    hasExternalRef,
    siblingK6: hasRawK6 ? 'consistent' : 'absent',
    k5Sha256: sha256Bytes(tokens),
    ...(hasRawK6 && compiledTokens ? { k6Sha256: sha256Bytes(compiledTokens) } : {}),
  };
}

/**
 * Build the complete raw+decoded write catalog from an open FmpFile and its decoded Schema.
 * Compares every raw base table, occurrence, field, option, formula and relationship against
 * the reader's decoded output so omitted/skipped/lossy reader entries become explicit issues.
 */
export function buildWriteCatalog(file: FmpFile, schema: Schema): WriteCatalog {
  const root = metadataTree(file);
  const globalIssues: string[] = [];

  // 1. Raw base tables [3,16,5]
  const rawTablesNode = root.child(3, 16, 5);
  for (const s of nonNumberedSegments(rawTablesNode)) globalIssues.push(`raw-table-non-numbered:${s}`);
  const decodedTablesById = new Map(schema.tables.map((t) => [t.id, t]));
  const rawTableIds = new Set<number>();
  for (const [id] of rawTablesNode?.numbered() ?? []) rawTableIds.add(id);
  for (const t of schema.tables) {
    if (!rawTableIds.has(t.id)) globalIssues.push(`decoded-table-missing-raw:${t.id}`);
  }

  // 2. Raw table occurrences [3,17,5]
  const rawOccsNode = root.child(3, 17, 5);
  for (const s of nonNumberedSegments(rawOccsNode)) globalIssues.push(`raw-occurrence-non-numbered:${s}`);
  const decodedOccsById = new Map(schema.tableOccurrences.map((o) => [o.id, o]));
  const occurrences: WriteCatalogOccurrence[] = [];
  const occurrencesById = new Map<number, WriteCatalogOccurrence>();
  const occurrencesByTableMut = new Map<number, number[]>();
  const occurrencesByFoldedName = new Map<string, WriteCatalogOccurrence[]>();

  for (const [id, node] of rawOccsNode?.numbered() ?? []) {
    const issues: string[] = [];
    const name = node.name;
    if (name === undefined) issues.push('raw-occurrence-missing-name');
    const def = node.kv.get(2);
    let baseTableId: number | undefined;
    let dataSourceId: number | undefined;
    if (!def || def.length < 23 || def[4] !== 2) {
      issues.push('raw-occurrence-malformed-def');
    } else {
      baseTableId = 0x80 + ((def[5] & 0x7f) << 8) + def[6];
      if (def[2]) dataSourceId = def[2];
    }
    const local = dataSourceId === undefined && baseTableId !== undefined && rawTableIds.has(baseTableId);
    const decoded = decodedOccsById.get(id);
    if (!decoded) issues.push('raw-occurrence-missing-in-decoded');
    else if (decoded.baseTableId !== baseTableId || decoded.dataSourceId !== dataSourceId) {
      issues.push('raw-occurrence-decoded-mismatch');
    }
    const occ: WriteCatalogOccurrence = { id, name, baseTableId, dataSourceId, local, issues };
    occurrences.push(occ);
    occurrencesById.set(id, occ);
    if (local && baseTableId !== undefined) {
      const list = occurrencesByTableMut.get(baseTableId) ?? [];
      list.push(id);
      occurrencesByTableMut.set(baseTableId, list);
    }
    if (name !== undefined) {
      const k = foldFieldName(name);
      occurrencesByFoldedName.set(k, [...(occurrencesByFoldedName.get(k) ?? []), occ]);
    }
  }
  for (const o of schema.tableOccurrences) {
    if (!occurrencesById.has(o.id)) globalIssues.push(`decoded-occurrence-missing-raw:${o.id}`);
  }

  // 3. Raw tables & fields pass 1 (raw structure, options, decoded parity — formulas analyzed in pass 2)
  const rawFieldNodes = new Map<string, Node>();
  const tablesMut: { id: number; name?: string; fields: WriteCatalogField[]; issues: string[] }[] = [];
  const tablesById = new Map<number, WriteCatalogTable>();

  for (const [tableId, tableNode] of rawTablesNode?.numbered() ?? []) {
    const tIssues: string[] = [];
    const tableName = tableNode.name;
    if (tableName === undefined) tIssues.push('raw-table-missing-name');
    const decodedTable = decodedTablesById.get(tableId);
    if (!decodedTable) tIssues.push('raw-table-missing-in-decoded');
    const decodedFieldsById = new Map<number, Field>((decodedTable?.fields ?? []).map((f) => [f.id, f]));

    const fieldsNode = root.child(tableId, 3, 5);
    for (const s of nonNumberedSegments(fieldsNode)) tIssues.push(`raw-field-non-numbered:${s}`);

    const fields: WriteCatalogField[] = [];
    const seenFieldIds = new Set<number>();

    for (const [fieldId, fNode] of fieldsNode?.numbered() ?? []) {
      seenFieldIds.add(fieldId);
      rawFieldNodes.set(`${tableId}:${fieldId}`, fNode);
      const fIssues: string[] = [];
      const name = fNode.name;
      if (name === undefined) fIssues.push('raw-field-missing-name');

      const def = fNode.kv.get(2);
      const defLength = def?.length ?? 0;
      if (!def || def.length < 26) {
        fIssues.push('raw-field-def-short');
      }

      const kind: FieldKind = def && def.length >= 1 && FIELD_KINDS[def[0]] ? FIELD_KINDS[def[0]] : 'unknown';
      const type: FieldType = def && def.length >= 2 && FIELD_TYPES[def[1]] ? FIELD_TYPES[def[1]] : 'unknown';
      if (kind === 'unknown') fIssues.push('raw-field-unknown-kind');
      if (type === 'unknown') fIssues.push('raw-field-unknown-type');

      const global = def && def.length >= 10 ? (def[9] & 0x01) !== 0 : false;
      const unstored = def && def.length >= 10 ? (def[9] & 0x02) !== 0 : false;
      const repetitions = def && def.length >= 26 ? (def[24] << 8) | def[25] : 0;
      if (def && def.length >= 26 && repetitions < 1) fIssues.push('raw-field-invalid-repetitions');

      const langId = def && def.length >= 8 ? def[7] : 0;
      const idxByte = def && def.length >= 9 ? def[8] : 0;
      const index = {
        value: (idxByte & 0x80) !== 0,
        word: (idxByte & 0x20) !== 0,
        noAutoIndex: (idxByte & 0x40) !== 0,
        languageId: langId,
        language: INDEX_LANGUAGES[langId],
      };

      const calcField = kind === 'calculation';
      const rawByte10 = def && def.length >= 11 ? def[10] : 0;
      const rawByte11 = def && def.length >= 12 ? def[11] : 0;
      const rawByte3 = def && def.length >= 4 ? def[3] : 0;
      const prohibitModification = def && def.length >= 11 ? (rawByte10 & 0x01) !== 0 : false;

      const aeFlags = calcField ? 0 : rawByte11;
      const hasValue = !calcField && (aeFlags & 0x01) !== 0;
      const aeValue = hasValue ? AUTO_ENTER_VALUES[rawByte3] : undefined;
      const valueUnknown = hasValue && aeValue === undefined;
      if (valueUnknown) fIssues.push(`raw-autoenter-unknown-value-kind:${rawByte3}`);

      const hasSerial = !calcField && (aeFlags & 0x02) !== 0;
      const k12Raw = fNode.kv.get(12);
      const serialNextPresent = k12Raw !== undefined;
      const serialNextLongOrSegment = fNode.segments.has(12) || fNode.children.has(12);
      const serialNextRaw = fNode.text(12);
      let serialNextExact: string | undefined;
      if (k12Raw !== undefined) {
        try {
          serialNextExact = decodeTextExact(k12Raw);
        } catch {
          serialNextExact = undefined;
        }
      }
      const serialNextRawBytesHex = k12Raw !== undefined ? Buffer.from(k12Raw).toString('hex') : undefined;
      const serialIncrementRaw = def && def.length >= 20 ? u32(def, 16) : 0;
      const serialModeSignature: SerialModeSignature = !hasSerial
        ? 'unknown'
        : def && def.length >= 26 && rawByte10 === 0x03 && rawByte11 === 0x02
          ? 'on-commit-evidenced'
          : def && def.length >= 26 && rawByte10 === 0x01 && rawByte11 === 0x02
            ? 'on-creation-evidenced'
            : 'unknown';

      const hasData = !calcField && (aeFlags & 0x04) !== 0;
      const dataRawPresent = fNode.kv.has(13) || fNode.children.has(13);
      const hasCalculation = !calcField && (aeFlags & 0x08) !== 0;
      const hasLookupBit = !calcField && (aeFlags & 0x10) !== 0;
      const evaluateWhenEmpty = (rawByte11 & 0x20) !== 0;
      const hasUnknownBit40 = (rawByte11 & 0x40) !== 0;
      if (hasUnknownBit40) fIssues.push('raw-autoenter-undecoded-bit-0x40');
      const replaceExisting = !calcField && (aeFlags & 0x80) !== 0;

      const k8 = fNode.kv.get(8);
      let lookupActive = false;
      let lookupUndecodable = false;
      let lookup: FieldLookup | undefined;
      if (!calcField && (hasLookupBit || (k8 !== undefined && (aeFlags & 0x0f) === 0))) {
        lookupActive = true;
        lookup = k8 ? readLookup(k8) : undefined;
        if (!lookup) {
          lookupUndecodable = true;
          fIssues.push('raw-lookup-undecodable');
        }
      }

      const autoEnter: RawAutoEnter = {
        rawByte10,
        rawByte11,
        rawByte3,
        hasValue,
        value: aeValue,
        valueUnknown,
        hasSerial,
        serialNextPresent,
        serialNextLongOrSegment,
        serialNextRaw,
        serialNextExact,
        serialNextRawBytesHex,
        serialIncrementRaw,
        serialModeSignature,
        serialOnCommitDecoded: false,
        hasData,
        dataRawPresent,
        hasCalculation,
        hasLookupBit,
        lookupActive,
        lookupUndecodable,
        lookup,
        evaluateWhenEmpty,
        hasUnknownBit40,
        replaceExisting,
        prohibitModification,
      };

      const v1 = def && def.length >= 15 ? def[14] : 0;
      const v2 = def && def.length >= 16 ? def[15] : 0;
      const unknownV1Bit08 = (v1 & 0x08) !== 0;
      if (unknownV1Bit08) fIssues.push('raw-validation-unknown-v1-bit-0x08');
      const strictTypeCount = ((v1 & 0x10) ? 1 : 0) + ((v1 & 0x20) ? 1 : 0) + ((v1 & 0x40) ? 1 : 0);
      const multipleStrictTypes = strictTypeCount > 1;
      if (multipleStrictTypes) fIssues.push('raw-validation-multiple-strict-types');
      const strictType = (v1 & 0x10) ? 'number' : (v1 & 0x20) ? 'date4' : (v1 & 0x40) ? 'time' : undefined;
      const calculationBits = v2 & 0x03;
      const hasValCalc = calculationBits !== 0;
      const hasRawChild25 = fNode.children.has(25);
      if (hasValCalc && !hasRawChild25) fIssues.push('raw-validation-calc-node-missing');

      const validation: RawValidation = {
        rawByte14: v1,
        rawByte15: v2,
        anyFlag: (v1 | v2) !== 0,
        valueList: (v1 & 0x01) !== 0,
        maxLength: (v1 & 0x02) !== 0,
        always: (v1 & 0x04) !== 0,
        unknownV1Bit08,
        strictType,
        multipleStrictTypes,
        messageCalculation: (v1 & 0x80) !== 0,
        calculationBits,
        hasCalculation: hasValCalc,
        hasRawChild25,
        strict: (v2 & 0x04) !== 0,
        notEmpty: (v2 & 0x08) !== 0,
        unique: (v2 & 0x10) !== 0,
        existing: (v2 & 0x20) !== 0,
        range: (v2 & 0x40) !== 0,
        hasMessage: (v2 & 0x80) !== 0,
      };

      const hasRawChild5 = fNode.children.has(5);
      if (kind === 'normal' && !hasCalculation && hasRawChild5) {
        fIssues.push('raw-unexpected-calc-node');
      }

      // Compare against decoded schema field
      const decoded = decodedFieldsById.get(fieldId);
      if (!decoded) {
        fIssues.push('raw-field-missing-in-decoded');
      } else if (decoded.name !== name || decoded.kind !== kind || decoded.type !== type) {
        fIssues.push('raw-field-decoded-mismatch');
      }

      fields.push({
        id: fieldId,
        tableId,
        name,
        kind,
        type,
        defLength,
        global,
        unstored,
        repetitions,
        index,
        autoEnter,
        validation,
        hasRawChild5,
        issues: fIssues,
      });
    }

    for (const f of decodedTable?.fields ?? []) {
      if (!seenFieldIds.has(f.id)) tIssues.push(`decoded-field-missing-raw:${f.id}`);
    }

    tablesMut.push({ id: tableId, name: tableName, fields, issues: tIssues });
  }

  for (const t of tablesMut) {
    tablesById.set(t.id, {
      id: t.id,
      name: t.name,
      fields: t.fields,
      fieldsById: new Map(t.fields.map((f) => [f.id, f])),
      issues: t.issues,
    });
  }

  // 4. Custom functions & formula analysis pass 2 (now that all tables/fields/occurrences exist)
  const cfNames = new Map(root.child(16, 5)?.numbered().map(([id, c]) => [id, c.name ?? `⟨cf:${id}⟩`]) ?? []);
  const customFunctionNames = new Set<string>([...cfNames.values()]);
  const customFunctionNamesLower = new Set<string>([...cfNames.values()].map((n) => n.toLowerCase()));
  const namer = {
    field: schemaFieldNamer({ tables: schema.tables, tableOccurrences: schema.tableOccurrences }),
    customFunction: (id: number) => cfNames.get(id) ?? '<Function Missing>',
  };

  const tables: WriteCatalogTable[] = [];
  for (const t of tablesMut) {
    const defaultOccId = occurrencesByTableMut.get(t.id)?.[0];
    const finalizedFields: WriteCatalogField[] = t.fields.map((f) => {
      const fNode = rawFieldNodes.get(`${t.id}:${f.id}`);
      let calculation: AnalyzedFormula | undefined;
      let validationCalculation: AnalyzedFormula | undefined;
      const extraIssues: string[] = [];

      if (f.kind === 'calculation' || f.autoEnter.hasCalculation || f.hasRawChild5) {
        calculation = analyzeFormulaNode(
          fNode?.child(5),
          t.id,
          undefined, // field/auto-enter calculations MUST carry explicit context kv 4
          namer,
          tablesById,
          occurrencesById,
          occurrencesByFoldedName,
          customFunctionNamesLower,
        );
        if (!calculation.ok && (f.kind === 'calculation' || f.autoEnter.hasCalculation)) {
          extraIssues.push(`raw-formula:${calculation.reason}`);
        }
      }

      if (f.validation.hasCalculation || f.validation.hasRawChild25) {
        validationCalculation = analyzeFormulaNode(
          fNode?.child(25),
          t.id,
          defaultOccId,
          namer,
          tablesById,
          occurrencesById,
          occurrencesByFoldedName,
          customFunctionNamesLower,
        );
        if (!validationCalculation.ok && f.validation.hasCalculation) {
          extraIssues.push(`raw-validation-formula:${validationCalculation.reason}`);
        }
      }

      return {
        ...f,
        ...(calculation ? { calculation } : {}),
        ...(validationCalculation ? { validationCalculation } : {}),
        issues: extraIssues.length ? [...f.issues, ...extraIssues] : f.issues,
      };
    });

    const tableObj: WriteCatalogTable = {
      id: t.id,
      name: t.name,
      fields: finalizedFields,
      fieldsById: new Map(finalizedFields.map((f) => [f.id, f])),
      issues: t.issues,
    };
    tables.push(tableObj);
    tablesById.set(t.id, tableObj);
  }

  // 5. Raw relationships [3,251,5]
  const rawRelsNode = root.child(3, 251, 5);
  for (const s of nonNumberedSegments(rawRelsNode)) globalIssues.push(`raw-relationship-non-numbered:${s}`);
  const decodedRelsById = new Map(schema.relationships.map((r) => [r.id, r]));
  const relationships: WriteCatalogRelationship[] = [];
  const seenRelIds = new Set<number>();

  for (const [id, rNode] of rawRelsNode?.numbered() ?? []) {
    seenRelIds.add(id);
    const issues: string[] = [];
    const def = rNode.kv.get(2);
    let leftOccurrenceId: number | undefined;
    let rightOccurrenceId: number | undefined;
    let leftCreate = false;
    let rightCreate = false;
    let leftDelete = false;
    let rightDelete = false;
    let leftSort = false;
    let rightSort = false;
    let unknownOptionBits = 0;

    if (!def || def.length < 1 || def[0] !== 4) {
      issues.push('raw-relationship-malformed-def');
    } else {
      const left = readTaggedRef(def, 0);
      const right = readTaggedRef(def, left.next);
      if (!left.ok || !right.ok || left.value === undefined || right.value === undefined) {
        issues.push('raw-relationship-malformed-endpoints');
      } else {
        leftOccurrenceId = left.value;
        rightOccurrenceId = right.value;
      }
      const opt = def[def.length - 1];
      rightDelete = (opt & 0x01) !== 0;
      leftDelete = (opt & 0x02) !== 0;
      rightCreate = (opt & 0x10) !== 0;
      leftCreate = (opt & 0x20) !== 0;
      rightSort = (opt & 0x40) !== 0;
      leftSort = (opt & 0x80) !== 0;
      unknownOptionBits = opt & 0x0c;
      if (unknownOptionBits !== 0) issues.push(`raw-relationship-unknown-option-bits:0x${unknownOptionBits.toString(16)}`);
    }

    const predNode = rNode.child(3);
    if (predNode && (predNode.children.size > 0 || predNode.segments.size > 0 || predNode.kvLong.length > 0 || predNode.data.length > 0)) {
      issues.push('raw-relationship-unexpected-predicate-shape');
    }
    const rawPredEntries = [...(predNode?.kv ?? new Map<number, Uint8Array>())].sort((a, b) => a[0] - b[0]);
    if (rawPredEntries.length === 0) issues.push('raw-relationship-no-predicates');
    const predicates: WriteCatalogPredicate[] = rawPredEntries.map(([, p]) => {
      if (p.length < 1) {
        issues.push('raw-relationship-predicate-empty');
        return { operatorByte: -1, valid: false };
      }
      const opByte = p[0];
      const operator = opByte >= 0 && opByte < JOIN_OPERATORS.length ? JOIN_OPERATORS[opByte] : undefined;
      if (!operator) issues.push(`raw-relationship-unknown-operator:${opByte}`);
      const lf = readTaggedRef(p, 1);
      const rf = readTaggedRef(p, lf.next);
      const valid = !!operator && lf.ok && rf.ok && lf.value !== undefined && rf.value !== undefined;
      if (!valid) issues.push('raw-relationship-predicate-malformed');
      return { operatorByte: opByte, operator, leftFieldId: lf.value, rightFieldId: rf.value, valid };
    });

    const leftOcc = leftOccurrenceId !== undefined ? occurrencesById.get(leftOccurrenceId) : undefined;
    const rightOcc = rightOccurrenceId !== undefined ? occurrencesById.get(rightOccurrenceId) : undefined;
    if (!leftOcc || !rightOcc || !leftOcc.local || !rightOcc.local) {
      issues.push('raw-relationship-external-or-unresolved-occurrence');
    }

    const decoded = decodedRelsById.get(id);
    if (!decoded) {
      issues.push('raw-relationship-missing-in-decoded');
    } else if (
      decoded.leftTableOccurrenceId !== leftOccurrenceId ||
      decoded.rightTableOccurrenceId !== rightOccurrenceId ||
      decoded.predicates.length !== predicates.length ||
      !!decoded.leftDelete !== leftDelete ||
      !!decoded.rightDelete !== rightDelete ||
      !!decoded.leftCreate !== leftCreate ||
      !!decoded.rightCreate !== rightCreate
    ) {
      issues.push('raw-relationship-decoded-mismatch');
    }

    relationships.push({
      id,
      leftOccurrenceId,
      rightOccurrenceId,
      leftTableId: leftOcc?.local ? leftOcc.baseTableId : undefined,
      rightTableId: rightOcc?.local ? rightOcc.baseTableId : undefined,
      leftCreate,
      rightCreate,
      leftDelete,
      rightDelete,
      leftSort,
      rightSort,
      unknownOptionBits,
      predicates,
      issues,
    });
  }
  for (const r of schema.relationships) {
    if (!seenRelIds.has(r.id)) globalIssues.push(`decoded-relationship-missing-raw:${r.id}`);
  }

  // 6. Deterministic catalog profile digest (never contains record values or credentials).
  const digestMaterial = {
    globalIssues,
    tables: tables.map((t) => ({
      id: t.id,
      name: t.name,
      issues: t.issues,
      fields: t.fields.map((f) => ({
        id: f.id,
        name: f.name,
        kind: f.kind,
        type: f.type,
        global: f.global,
        unstored: f.unstored,
        repetitions: f.repetitions,
        index: f.index,
        ae: [
          f.autoEnter.rawByte10,
          f.autoEnter.rawByte11,
          f.autoEnter.rawByte3,
          f.autoEnter.prohibitModification,
          f.autoEnter.serialModeSignature,
          f.autoEnter.serialNextPresent,
          f.autoEnter.serialNextLongOrSegment,
          f.autoEnter.serialNextRawBytesHex ?? null,
          f.autoEnter.serialIncrementRaw,
          f.autoEnter.lookupActive,
          f.autoEnter.lookupUndecodable,
        ],
        val: [f.validation.rawByte14, f.validation.rawByte15, f.validation.hasRawChild25],
        calc: f.calculation
          ? f.calculation.ok
            ? [true, f.calculation.contextOccurrenceId, f.calculation.siblingK6, f.calculation.k5Sha256, f.calculation.k6Sha256 ?? null]
            : [false, f.calculation.reason]
          : null,
        valCalc: f.validationCalculation
          ? f.validationCalculation.ok
            ? [
                true,
                f.validationCalculation.contextOccurrenceId,
                f.validationCalculation.siblingK6,
                f.validationCalculation.k5Sha256,
                f.validationCalculation.k6Sha256 ?? null,
              ]
            : [false, f.validationCalculation.reason]
          : null,
        issues: f.issues,
      })),
    })),
    occurrences: occurrences.map((o) => ({ id: o.id, baseTableId: o.baseTableId, dataSourceId: o.dataSourceId, local: o.local, issues: o.issues })),
    relationships: relationships.map((r) => ({
      id: r.id,
      l: r.leftOccurrenceId,
      r: r.rightOccurrenceId,
      flags: [r.leftCreate, r.rightCreate, r.leftDelete, r.rightDelete, r.unknownOptionBits],
      preds: r.predicates.map((p) => [p.operatorByte, p.leftFieldId, p.rightFieldId, p.valid]),
      issues: r.issues,
    })),
  };
  const catalogDigest = createHash('sha256').update(JSON.stringify(digestMaterial)).digest('hex');

  return {
    tables,
    tablesById,
    occurrences,
    occurrencesById,
    occurrencesByTable: occurrencesByTableMut,
    relationships,
    customFunctionNames,
    globalIssues,
    catalogDigest,
  };
}
