import { decodePayload, pathInt, pathValue } from '../../vendor/fmp12-reader/src/chunks.ts';
import { FmpDatabase, bufferSource, encryptionInfo, type RawRecord } from '../../vendor/fmp12-reader/src/index.ts';
import { decodeTextExact } from '../../vendor/fmp12-reader/src/scsu.ts';
import { BLOCK_SIZE, PAYLOAD_SIZE, assertPlainFmp12, blockCountOf, payload, readHeader } from './blocks.ts';
import { computedFree, leafChain, usedLength } from './btree.ts';
import { decodeSerialKey } from './encode.ts';

export type DeleteSpanFailureCode =
  | 'invalid-input'
  | 'invalid-source'
  | 'block-decode-error'
  | 'block-free-mismatch'
  | 'invalid-leaf-chain'
  | 'invalid-tree'
  | 'unknown-table'
  | 'target-record-not-found'
  | 'single-leaf-record'
  | 'multiple-target-pushes'
  | 'non-adjacent-target-leaves'
  | 'non-reciprocal-continuation'
  | 'unexpected-target-chunks'
  | 'missing-earlier-sibling'
  | 'malformed-left-seam'
  | 'malformed-continuation-prefix'
  | 'malformed-beginh'
  | 'empty-target-half'
  | 'unsupported-record-chunk'
  | 'invalid-field-order-or-key'
  | 'duplicate-meta-252'
  | 'malformed-meta-252'
  | 'meta-252-mismatch'
  | 'record-version-mismatch'
  | 'logical-row-mismatch'
  | 'unclosed-right-continuation'
  | 'missing-next-sibling'
  | 'next-sibling-missing-beginh'
  | 'empty-surviving-leaf'
  | 'projected-leaf-invalid'
  | 'neighbor-continuation-mismatch'
  | 'ambiguous-tree-shape'
  | 'separator-bound-violation';

export interface DeleteSpanOk {
  readonly ok: true;
  readonly leftBlock: number;
  readonly leftFrom: number;
  readonly leftTo: number;
  readonly rightBlock: number;
  readonly rightFrom: number;
  readonly rightTo: number;
}

export interface DeleteSpanRefused {
  readonly ok: false;
  readonly code: DeleteSpanFailureCode;
}

export type DeleteSpanResult = DeleteSpanOk | DeleteSpanRefused;

const MAX_PATH_INT = 0x4080 + (1 << 21);
const RECORD_SECTION = 5;
const RECORD_META_KEY = 252;

type LeafToken =
  | {
      kind: 'beginH';
      start: number;
      end: number;
      rawOp: number;
      combinedPop: false;
      path: Buffer[];
      depthBefore: number;
    }
  | {
      kind: 'noop88';
      start: number;
      end: number;
      rawOp: number;
      combinedPop: false;
      path: Buffer[];
      depthBefore: number;
    }
  | {
      kind: 'push';
      start: number;
      end: number;
      rawOp: number;
      combinedPop: boolean;
      path: Buffer[];
      depthBefore: number;
      pushKey: Buffer;
    }
  | {
      kind: 'pop';
      start: number;
      end: number;
      rawOp: number;
      combinedPop: false;
      standalone: boolean;
      path: Buffer[];
      depthBefore: number;
      depthAfter: number;
    }
  | {
      kind: 'kv';
      start: number;
      end: number;
      rawOp: number;
      combinedPop: boolean;
      path: Buffer[];
      depthBefore: number;
      kvKey: number;
      wide: boolean;
      rawKey: Buffer;
      data: Buffer;
      isNodeTagKv: boolean;
    }
  | {
      kind: 'segment';
      start: number;
      end: number;
      rawOp: number;
      combinedPop: boolean;
      path: Buffer[];
      depthBefore: number;
      segIndex: number;
      wide: boolean;
      rawKey?: Buffer;
      data: Buffer;
    }
  | {
      kind: 'kvlong';
      start: number;
      end: number;
      rawOp: number;
      combinedPop: boolean;
      path: Buffer[];
      depthBefore: number;
      longKey: Buffer;
      data: Buffer;
    }
  | {
      kind: 'data';
      start: number;
      end: number;
      rawOp: number;
      combinedPop: boolean;
      path: Buffer[];
      depthBefore: number;
      data: Buffer;
    };

interface ScannedLeaf {
  tokens: LeafToken[];
  endStack: Buffer[];
  hasTerminalDepthZeroClose: boolean;
}

interface LeafSlot {
  key: Buffer[];
  isBeginH: boolean;
  start: number;
  end: number;
  unkeyedData: boolean;
}

type IndexFinal =
  | { kind: 'kv'; key: number; wide: boolean; raw?: Buffer }
  | { kind: 'kvlong'; key: Buffer }
  | { kind: 'node'; tag: number };

interface IndexSeparator {
  path: Buffer[];
  final: IndexFinal;
  child: number;
}

interface AncestorStep {
  page: number;
  seps: IndexSeparator[];
  index: number;
}

interface BoundRef {
  page: number;
  index: number;
  sep: IndexSeparator;
}

interface TreeInfo {
  rootLevel: number;
  leafOrder: number[];
  ancestorsByLeaf: Map<number, AncestorStep[]>;
}

function fail(code: DeleteSpanFailureCode): DeleteSpanRefused {
  return Object.freeze({ ok: false as const, code });
}

function succeed(
  leftBlock: number,
  leftFrom: number,
  leftTo: number,
  rightBlock: number,
  rightFrom: number,
  rightTo: number,
): DeleteSpanOk {
  return Object.freeze({
    ok: true as const,
    leftBlock,
    leftFrom,
    leftTo,
    rightBlock,
    rightFrom,
    rightTo,
  });
}

function encodePathInt(n: number): Buffer {
  if (n < 0x80) return Buffer.of(n);
  if (n < 0x4080) return Buffer.of(0x80 | ((n - 0x80) >> 8), (n - 0x80) & 0xff);
  const v = n - 0x4080;
  return Buffer.of(0xc0 | (v >> 16), (v >> 8) & 0xff, v & 0xff);
}

function isCanonicalPathIntBytes(b: Uint8Array): boolean {
  if (b.length === 1) return b[0] < 0x80;
  if (b.length === 2) return (b[0] & 0xc0) === 0x80;
  if (b.length === 3) return (b[0] & 0xe0) === 0xc0;
  return false;
}

function canonicalPathIntValue(b: Uint8Array): number | undefined {
  if (!isCanonicalPathIntBytes(b)) return undefined;
  return pathInt(b);
}

function isCanonicalPushToken(tok: Extract<LeafToken, { kind: 'push' }>, expectedKey: Buffer): boolean {
  if (tok.combinedPop) return false;
  if (!tok.pushKey.equals(expectedKey)) return false;
  if (expectedKey.length === 1 && expectedKey[0] !== 0xfe) return tok.rawOp === 0x20;
  if (expectedKey.length === 2) return tok.rawOp === 0x28;
  if (expectedKey.length === 3) return tok.rawOp === 0x30;
  return false;
}

function samePath(a: readonly Buffer[], b: readonly Buffer[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!a[i].equals(b[i])) return false;
  }
  return true;
}

function isValueToken(tok: LeafToken): boolean {
  return tok.kind === 'kv' || tok.kind === 'segment' || tok.kind === 'kvlong' || tok.kind === 'data';
}

function cmpBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function cmpSeg(a: Uint8Array, b: Uint8Array): number {
  const va = canonicalPathIntValue(a);
  const vb = canonicalPathIntValue(b);
  if (va !== undefined && vb !== undefined) return Math.sign(va - vb);
  return Math.sign(cmpBytes(a, b));
}

function cmpKey(a: readonly Uint8Array[], b: readonly Uint8Array[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = cmpSeg(a[i], b[i]);
    if (c !== 0) return c;
  }
  return Math.sign(a.length - b.length);
}

function sepKeySegments(sep: IndexSeparator): Buffer[] {
  if (sep.final.kind === 'node') return sep.path;
  if (sep.final.kind === 'kvlong') return [...sep.path, sep.final.key];
  if (sep.final.wide && sep.final.raw) return [...sep.path, sep.final.raw];
  return [...sep.path, encodePathInt(sep.final.key)];
}

function cmpBoundVsSlot(sep: IndexSeparator, slot: LeafSlot): number | null {
  if (slot.unkeyedData) return null;
  if (sep.final.kind === 'node') {
    if (sep.final.tag !== 0x01 && sep.final.tag !== 0xff) return null;
    const prefixLen = Math.min(sep.path.length, slot.key.length);
    for (let i = 0; i < prefixLen; i++) {
      const c = cmpSeg(sep.path[i], slot.key[i]);
      if (c !== 0) return c;
    }
    if (sep.final.tag === 0x01) {
      if (slot.key.length < sep.path.length) return 1;
      if (slot.key.length === sep.path.length && slot.isBeginH) return 0;
      return -1;
    }
    return 1;
  }
  return cmpKey(sepKeySegments(sep), slot.key);
}

function cmpSepPair(a: IndexSeparator, b: IndexSeparator): number | null {
  if (a.final.kind === 'node' && a.final.tag !== 0x01 && a.final.tag !== 0xff) return null;
  if (b.final.kind === 'node' && b.final.tag !== 0x01 && b.final.tag !== 0xff) return null;
  const ka = sepKeySegments(a);
  const kb = sepKeySegments(b);
  const prefixLen = Math.min(ka.length, kb.length);
  for (let i = 0; i < prefixLen; i++) {
    const c = cmpSeg(ka[i], kb[i]);
    if (c !== 0) return c;
  }
  if (ka.length !== kb.length) {
    if (a.final.kind === 'node' && a.final.tag === 0xff && ka.length < kb.length) return 1;
    if (b.final.kind === 'node' && b.final.tag === 0xff && kb.length < ka.length) return -1;
    return Math.sign(ka.length - kb.length);
  }
  const rank = (f: IndexFinal): number => {
    if (f.kind === 'node' && f.tag === 0x01) return -1;
    if (f.kind === 'node' && f.tag === 0xff) return 1;
    return 0;
  };
  return Math.sign(rank(a.final) - rank(b.final));
}

function scanLeafTokens(
  p: Uint8Array,
  used: number,
  allowFinalChainClose = false,
): ScannedLeaf | null {
  if (used < 0 || used > p.length) return null;
  if (used < p.length) {
    if (p[used] !== 0x00) return null;
    if (used + 1 < p.length && p[used + 1] !== 0x00) return null;
  }
  const tokens: LeafToken[] = [];
  const stack: Buffer[] = [];
  let hasTerminalDepthZeroClose = false;
  let i = 0;

  const take = (n: number): Buffer | null => {
    if (i + n > used) return null;
    const out = Buffer.from(p.subarray(i, i + n));
    i += n;
    return out;
  };
  const u8 = (): number | null => {
    if (i >= used) return null;
    return p[i++];
  };
  const u16 = (): number | null => {
    if (i + 2 > used) return null;
    const v = (p[i] << 8) | p[i + 1];
    i += 2;
    return v;
  };

  while (i < used) {
    const start = i;
    const rawOp = p[i];
    if (rawOp === 0x80) {
      tokens.push({
        kind: 'beginH',
        start,
        end: i + 1,
        rawOp,
        combinedPop: false,
        path: stack.slice(),
        depthBefore: stack.length,
      });
      i += 1;
      continue;
    }
    if (rawOp === 0x88) {
      tokens.push({
        kind: 'noop88',
        start,
        end: i + 1,
        rawOp,
        combinedPop: false,
        path: stack.slice(),
        depthBefore: stack.length,
      });
      i += 1;
      continue;
    }

    const combinedPop = (rawOp & 0xc0) === 0xc0;
    const c = combinedPop ? rawOp & 0x3f : rawOp;
    i += 1;

    if (c === 0x3d || c === 0x40) {
      if (combinedPop) return null;
      if (stack.length === 0) {
        const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : undefined;
        if (
          allowFinalChainClose &&
          rawOp === 0x40 &&
          i === used &&
          prevTok !== undefined &&
          prevTok.kind === 'pop' &&
          prevTok.depthAfter === 0
        ) {
          hasTerminalDepthZeroClose = true;
          continue;
        }
        return null;
      }
      stack.pop();
      tokens.push({
        kind: 'pop',
        start,
        end: i,
        rawOp,
        combinedPop: false,
        standalone: true,
        path: stack.slice(),
        depthBefore: stack.length + 1,
        depthAfter: stack.length,
      });
      continue;
    }

    if (c === 0x20 || c === 0x28 || c === 0x30 || c === 0x38) {
      let key: Buffer | null = null;
      if (c === 0x20) {
        if (i < used && p[i] === 0xfe) {
          i += 1;
          key = take(8);
        } else {
          key = take(1);
        }
      } else if (c === 0x28) {
        key = take(2);
      } else if (c === 0x30) {
        key = take(3);
      } else {
        const klen = u8();
        if (klen === null) return null;
        key = take(klen);
      }
      if (!key) return null;
      tokens.push({
        kind: 'push',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        pushKey: key,
      });
      stack.push(key);
      if (combinedPop) {
        stack.pop();
        tokens.push({
          kind: 'pop',
          start: i,
          end: i,
          rawOp: -1,
          combinedPop: false,
          standalone: false,
          path: stack.slice(),
          depthBefore: stack.length + 1,
          depthAfter: stack.length,
        });
      }
      continue;
    }

    let tok: LeafToken | null = null;
    if (c === 0x00) {
      if (i >= used || p[i] === 0x00) return null;
      const data = take(1);
      if (!data) return null;
      tok = { kind: 'data', start, end: i, rawOp, combinedPop, path: stack.slice(), depthBefore: stack.length, data };
    } else if (c >= 0x01 && c <= 0x05) {
      const key = u8();
      if (key === null) return null;
      const data = take(c === 0x01 ? 1 : 2 * (c - 1));
      if (!data) return null;
      tok = {
        kind: 'kv',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        kvKey: key,
        wide: false,
        rawKey: Buffer.of(key),
        data,
        isNodeTagKv: false,
      };
    } else if (c === 0x06) {
      const key = u8();
      const len = u8();
      if (key === null || len === null) return null;
      const data = take(len);
      if (!data) return null;
      tok = {
        kind: 'kv',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        kvKey: key,
        wide: false,
        rawKey: Buffer.of(key),
        data,
        isNodeTagKv: false,
      };
    } else if (c === 0x07) {
      const index = u8();
      const len = u16();
      if (index === null || len === null) return null;
      const data = take(len);
      if (!data) return null;
      tok = {
        kind: 'segment',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        segIndex: index,
        wide: false,
        data,
      };
    } else if (c === 0x08) {
      const data = take(2);
      if (!data) return null;
      tok = { kind: 'data', start, end: i, rawOp, combinedPop, path: stack.slice(), depthBefore: stack.length, data };
    } else if (c === 0x0e && i < used && p[i] === 0xff) {
      const data = take(6);
      if (!data) return null;
      tok = { kind: 'data', start, end: i, rawOp, combinedPop, path: stack.slice(), depthBefore: stack.length, data };
    } else if (c >= 0x09 && c <= 0x0d) {
      const rawKey = take(2);
      if (!rawKey) return null;
      const key = 0x80 + ((rawKey[0] & 0x7f) << 8) + rawKey[1];
      const data = take(c === 0x09 ? 1 : 2 * (c - 9));
      if (!data) return null;
      tok = {
        kind: 'kv',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        kvKey: key,
        wide: true,
        rawKey,
        data,
        isNodeTagKv: false,
      };
    } else if (c === 0x0e) {
      const rawKey = take(2);
      const len = u8();
      if (!rawKey || len === null) return null;
      const key = 0x80 + ((rawKey[0] & 0x7f) << 8) + rawKey[1];
      const data = take(len);
      if (!data) return null;
      tok = {
        kind: 'kv',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        kvKey: key,
        wide: true,
        rawKey,
        data,
        isNodeTagKv: false,
      };
    } else if (c === 0x0f) {
      const rawKey = take(2);
      const len = u16();
      if (!rawKey || len === null) return null;
      const index = 0x80 + ((rawKey[0] & 0x7f) << 8) + rawKey[1];
      const data = take(len);
      if (!data) return null;
      tok = {
        kind: 'segment',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        segIndex: index,
        wide: true,
        rawKey,
        data,
      };
    } else if (c === 0x10) {
      const data = take(3);
      if (!data) return null;
      tok = { kind: 'data', start, end: i, rawOp, combinedPop, path: stack.slice(), depthBefore: stack.length, data };
    } else if (c >= 0x11 && c <= 0x15) {
      const data = take(3 + (c === 0x11 ? 1 : 0) + 2 * (c - 0x11));
      if (!data) return null;
      tok = { kind: 'data', start, end: i, rawOp, combinedPop, path: stack.slice(), depthBefore: stack.length, data };
    } else if (c === 0x16 || c === 0x17) {
      const key = take(3);
      const len = c === 0x16 ? u8() : u16();
      if (!key || len === null) return null;
      const data = take(len);
      if (!data) return null;
      if ((key[0] & 0xf0) === 0xc0) {
        const idx = pathValue(key);
        if (idx === undefined) return null;
        tok = {
          kind: 'segment',
          start,
          end: i,
          rawOp,
          combinedPop,
          path: stack.slice(),
          depthBefore: stack.length,
          segIndex: idx,
          wide: true,
          rawKey: key,
          data,
        };
      } else {
        tok = {
          kind: 'kvlong',
          start,
          end: i,
          rawOp,
          combinedPop,
          path: stack.slice(),
          depthBefore: stack.length,
          longKey: key,
          data,
        };
      }
    } else if (c === 0x18 || c === 0x23) {
      const len = u8();
      if (len === null) return null;
      const data = take(len);
      if (!data) return null;
      tok = { kind: 'data', start, end: i, rawOp, combinedPop, path: stack.slice(), depthBefore: stack.length, data };
    } else if (c === 0x1b && i < used && p[i] === 0x00) {
      i += 1;
      const key = u8();
      if (key === null) return null;
      const data = take(4);
      if (!data) return null;
      tok = {
        kind: 'kv',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        kvKey: key,
        wide: false,
        rawKey: Buffer.of(key),
        data,
        isNodeTagKv: true,
      };
    } else if (c >= 0x19 && c <= 0x1d) {
      const klen = u8();
      if (klen === null) return null;
      const key = take(klen);
      const data = take((c === 0x19 ? 1 : 0) + 2 * (c - 0x19));
      if (!key || !data) return null;
      tok = {
        kind: 'kvlong',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        longKey: key,
        data,
      };
    } else if (c === 0x1e || c === 0x1f) {
      const klen = u8();
      if (klen === null) return null;
      const key = take(klen);
      const len = c === 0x1e ? u8() : u16();
      if (!key || len === null) return null;
      const data = take(len);
      if (!data) return null;
      tok = {
        kind: 'kvlong',
        start,
        end: i,
        rawOp,
        combinedPop,
        path: stack.slice(),
        depthBefore: stack.length,
        longKey: key,
        data,
      };
    } else {
      return null;
    }

    tokens.push(tok);
    if (combinedPop) {
      if (stack.length === 0) return null;
      stack.pop();
      tokens.push({
        kind: 'pop',
        start: i,
        end: i,
        rawOp: -1,
        combinedPop: false,
        standalone: false,
        path: stack.slice(),
        depthBefore: stack.length + 1,
        depthAfter: stack.length,
      });
    }
  }

  return { tokens, endStack: stack.slice(), hasTerminalDepthZeroClose };
}

function extractLeafSlots(tokens: readonly LeafToken[]): LeafSlot[] | null {
  const slots: LeafSlot[] = [];
  for (const t of tokens) {
    if (t.kind === 'beginH') {
      slots.push({ key: t.path, isBeginH: true, start: t.start, end: t.end, unkeyedData: false });
      continue;
    }
    if (t.kind === 'kv') {
      if (t.isNodeTagKv) return null;
      const last = t.wide ? t.rawKey : encodePathInt(t.kvKey);
      slots.push({ key: [...t.path, last], isBeginH: false, start: t.start, end: t.end, unkeyedData: false });
      continue;
    }
    if (t.kind === 'segment') {
      const last = t.wide && t.rawKey ? t.rawKey : encodePathInt(t.segIndex);
      slots.push({ key: [...t.path, last], isBeginH: false, start: t.start, end: t.end, unkeyedData: false });
      continue;
    }
    if (t.kind === 'kvlong') {
      slots.push({ key: [...t.path, t.longKey], isBeginH: false, start: t.start, end: t.end, unkeyedData: false });
      continue;
    }
    if (t.kind === 'data') {
      if (isCanonicalPathIntBytes(t.data)) {
        slots.push({ key: [...t.path, t.data], isBeginH: false, start: t.start, end: t.end, unkeyedData: false });
      } else {
        slots.push({ key: t.path, isBeginH: false, start: t.start, end: t.end, unkeyedData: true });
      }
    }
  }
  return slots;
}

function extractLeadingShape(tokens: readonly LeafToken[]): {
  pushes: Buffer[];
  firstNonPush: LeafToken | undefined;
} {
  const pushes: Buffer[] = [];
  for (const t of tokens) {
    if (t.kind === 'push' && !t.combinedPop) {
      pushes.push(t.pushKey);
      continue;
    }
    return { pushes, firstNonPush: t };
  }
  return { pushes, firstNonPush: undefined };
}

function decodeIndexPageReadOnly(p: Uint8Array): IndexSeparator[] | null {
  const ends: number[] = [];
  const { chunks, error } = decodePayload(p, ends);
  if (error) return null;
  const st: { seg: Buffer; light: boolean }[] = [];
  const out: IndexSeparator[] = [];
  let prev = 0;
  for (let k = 0; k < chunks.length; k++) {
    const c = chunks[k];
    let o = prev;
    prev = ends[k];
    while (o < p.length && (p[o] === 0x80 || p[o] === 0x88)) o++;
    if (o >= p.length) return null;
    const flag = (p[o] & 0xc0) === 0xc0;
    const popAfter = (): boolean => {
      if (k + 1 >= chunks.length) return false;
      if (chunks[k + 1].type !== 'pop' || ends[k + 1] !== ends[k]) return false;
      const hadStack = st.length > 0;
      const allLight = hadStack && st.every((x) => x.light);
      const isFinalEntry = k + 2 === chunks.length;
      k += 1;
      prev = ends[k];
      while (st.length && st[st.length - 1].light) st.pop();
      if (st.length > 0) {
        st.pop();
        return true;
      }
      return allLight && isFinalEntry;
    };
    if (c.type === 'push') {
      st.push({ seg: Buffer.from(c.key), light: flag });
      if (flag) {
        if (k + 1 >= chunks.length) return null;
        if (chunks[k + 1].type !== 'pop' || ends[k + 1] !== ends[k]) return null;
        k += 1;
        prev = ends[k];
      }
      continue;
    }
    if (c.type === 'pop') {
      while (st.length && st[st.length - 1].light) st.pop();
      if (st.length === 0) return null;
      st.pop();
      continue;
    }
    if ((c.type === 'kv' || c.type === 'kvlong') && c.data.length === 4) {
      const child = Buffer.from(c.data).readUInt32BE(0);
      let final: IndexFinal;
      if (c.type === 'kvlong') {
        final = { kind: 'kvlong', key: Buffer.from(c.key) };
      } else if ((p[o] & 0x3f) === 0x1b) {
        final = { kind: 'node', tag: c.key };
      } else {
        final = {
          kind: 'kv',
          key: c.key,
          wide: c.wide,
          raw: c.wide ? Buffer.from(p.subarray(o + 1, o + 3)) : undefined,
        };
      }
      out.push({ path: st.map((x) => x.seg), final, child });
      if (flag && !popAfter()) return null;
      continue;
    }
    return null;
  }
  return out;
}

function inspectTree(source: Buffer, blockCount: number): TreeInfo | null {
  const rootHeader = readHeader(source, 1);
  if (rootHeader.level < 1 || rootHeader.prev !== 0 || rootHeader.next !== blockCount) return null;
  const leafOrder: number[] = [];
  const ancestorsByLeaf = new Map<number, AncestorStep[]>();
  const byLevel = new Map<number, number[]>();
  const visited = new Set<number>([1]);

  const walk = (pageId: number, level: number, chain: AncestorStep[]): boolean => {
    const seps = decodeIndexPageReadOnly(payload(source, pageId));
    if (!seps || seps.length === 0) return false;
    for (let i = 0; i < seps.length; i++) {
      if (i > 0) {
        const ord = cmpSepPair(seps[i - 1], seps[i]);
        if (ord === null || ord >= 0) return false;
      }
      const child = seps[i].child;
      if (child < 2 || child > blockCount || visited.has(child)) return false;
      visited.add(child);
      const ch = readHeader(source, child);
      if (ch.level !== level - 1) return false;
      const lvlList = byLevel.get(level - 1) ?? [];
      lvlList.push(child);
      byLevel.set(level - 1, lvlList);
      const nextChain = [...chain, { page: pageId, seps, index: i }];
      if (ch.level === 0) {
        leafOrder.push(child);
        ancestorsByLeaf.set(child, nextChain);
      } else {
        if (!walk(child, ch.level, nextChain)) return false;
      }
    }
    return true;
  };

  if (!walk(1, rootHeader.level, [])) return null;

  for (const [, ids] of byLevel) {
    for (let i = 0; i < ids.length; i++) {
      const h = readHeader(source, ids[i]);
      const wantPrev = i === 0 ? 0 : ids[i - 1];
      const wantNext = i + 1 === ids.length ? 0 : ids[i + 1];
      if (h.prev !== wantPrev || h.next !== wantNext) return null;
    }
  }

  return { rootLevel: rootHeader.level, leafOrder, ancestorsByLeaf };
}

function allLowerBounds(chain: readonly AncestorStep[]): BoundRef[] {
  const out: BoundRef[] = [];
  for (let i = chain.length - 1; i >= 0; i--) {
    const step = chain[i];
    if (step.index > 0) {
      out.push({ page: step.page, index: step.index, sep: step.seps[step.index] });
    }
  }
  return out;
}

function allUpperBounds(chain: readonly AncestorStep[]): BoundRef[] {
  const out: BoundRef[] = [];
  for (let i = chain.length - 1; i >= 0; i--) {
    const step = chain[i];
    if (step.index + 1 < step.seps.length) {
      out.push({ page: step.page, index: step.index + 1, sep: step.seps[step.index + 1] });
    }
  }
  return out;
}

function checkSingleSlotWithinBounds(
  slot: LeafSlot,
  lowers: readonly BoundRef[],
  uppers: readonly BoundRef[],
): DeleteSpanFailureCode | null {
  if (slot.unkeyedData) return 'ambiguous-tree-shape';
  for (const lower of lowers) {
    const cLow = cmpBoundVsSlot(lower.sep, slot);
    if (cLow === null) return 'ambiguous-tree-shape';
    if (cLow > 0) return 'separator-bound-violation';
  }
  for (const upper of uppers) {
    const cUp = cmpBoundVsSlot(upper.sep, slot);
    if (cUp === null) return 'ambiguous-tree-shape';
    if (cUp <= 0) return 'separator-bound-violation';
  }
  return null;
}

function checkSlotsWithinBounds(
  slots: readonly LeafSlot[],
  lowers: readonly BoundRef[],
  uppers: readonly BoundRef[],
): DeleteSpanFailureCode | null {
  if (slots.length === 0) return 'empty-surviving-leaf';
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (s.unkeyedData) return 'ambiguous-tree-shape';
    if (i > 0) {
      const prev = slots[i - 1];
      const ord = cmpKey(prev.key, s.key);
      if (ord >= 0) return 'separator-bound-violation';
    }
    const err = checkSingleSlotWithinBounds(s, lowers, uppers);
    if (err) return err;
  }
  return null;
}

function checkNeighborSeam(
  prevEndStack: readonly Buffer[],
  prevLast: LeafSlot,
  nextTokens: readonly LeafToken[],
  nextFirst: LeafSlot,
  targetPrefix: readonly Buffer[],
): DeleteSpanFailureCode | null {
  if (prevLast.unkeyedData || nextFirst.unkeyedData) return 'ambiguous-tree-shape';
  if (cmpKey(prevLast.key, nextFirst.key) >= 0) return 'separator-bound-violation';

  const lead = extractLeadingShape(nextTokens);
  const first = lead.firstNonPush;
  if (!first) return 'neighbor-continuation-mismatch';

  const prevOpenRecord =
    prevEndStack.length >= 3 && samePath(prevEndStack.slice(0, 2), targetPrefix);

  if (isValueToken(first)) {
    if (lead.pushes.length === 0) return 'neighbor-continuation-mismatch';
    if (!samePath(prevEndStack, lead.pushes)) return 'neighbor-continuation-mismatch';
    if (
      nextFirst.isBeginH ||
      nextFirst.start !== first.start ||
      nextFirst.key.length <= lead.pushes.length ||
      !samePath(nextFirst.key.slice(0, lead.pushes.length), lead.pushes)
    ) {
      return 'neighbor-continuation-mismatch';
    }
    if (prevOpenRecord) {
      if (
        prevLast.key.length < prevEndStack.length ||
        !samePath(prevLast.key.slice(0, prevEndStack.length), prevEndStack)
      ) {
        return 'neighbor-continuation-mismatch';
      }
    }
    return null;
  }

  if (first.kind === 'beginH') {
    if (lead.pushes.length === 0) return 'neighbor-continuation-mismatch';
    if (prevOpenRecord) return 'neighbor-continuation-mismatch';
    if (
      prevEndStack.length >= lead.pushes.length &&
      samePath(prevEndStack.slice(0, lead.pushes.length), lead.pushes)
    ) {
      return 'neighbor-continuation-mismatch';
    }
    if (
      !nextFirst.isBeginH ||
      nextFirst.start !== first.start ||
      !samePath(nextFirst.key, lead.pushes)
    ) {
      return 'neighbor-continuation-mismatch';
    }
    return null;
  }

  return 'neighbor-continuation-mismatch';
}

export function inspectDeleteSpan(
  source: Buffer,
  tableId: number,
  recordId: number,
  expectedModId: number,
): DeleteSpanResult {
  if (
    !Buffer.isBuffer(source) ||
    !Number.isSafeInteger(tableId) ||
    tableId <= 0 ||
    tableId >= MAX_PATH_INT ||
    !Number.isSafeInteger(recordId) ||
    recordId <= 0 ||
    recordId >= MAX_PATH_INT ||
    !Number.isSafeInteger(expectedModId) ||
    expectedModId < 0
  ) {
    return fail('invalid-input');
  }

  let blockCount: number;
  try {
    if (source.length < 2 * BLOCK_SIZE) return fail('invalid-source');
    if (encryptionInfo(source).encrypted) return fail('invalid-source');
    assertPlainFmp12(source);
    blockCount = blockCountOf(source);
    if (!Number.isSafeInteger(blockCount) || blockCount < 2) return fail('invalid-source');
  } catch {
    return fail('invalid-source');
  }

  for (let id = 1; id <= blockCount; id++) {
    const p = payload(source, id);
    const { error } = decodePayload(p);
    if (error) return fail('block-decode-error');
    try {
      const h = readHeader(source, id);
      if (h.free !== computedFree(source, id)) return fail('block-free-mismatch');
    } catch {
      return fail('block-free-mismatch');
    }
  }

  let leaves: number[];
  try {
    leaves = leafChain(source);
  } catch {
    return fail('invalid-leaf-chain');
  }
  if (leaves.length < 2) return fail('invalid-leaf-chain');

  const tree = inspectTree(source, blockCount);
  if (!tree) return fail('invalid-tree');
  if (tree.leafOrder.length !== leaves.length) return fail('invalid-tree');
  for (let i = 0; i < leaves.length; i++) {
    if (tree.leafOrder[i] !== leaves[i]) return fail('invalid-tree');
  }

  let db: FmpDatabase;
  let tableFields: Set<number>;
  let logicalMatches: RawRecord[];
  let totalLogicalRows: number;
  try {
    db = new FmpDatabase(bufferSource(source));
    const table = db.schema.tables.find((t) => t.id === tableId);
    if (!table) return fail('unknown-table');
    tableFields = new Set(table.fields.map((f) => f.id));
    logicalMatches = [];
    totalLogicalRows = 0;
    for (const row of db.rawRecords(tableId)) {
      totalLogicalRows += 1;
      if (row.id === recordId) logicalMatches.push(row);
    }
  } catch {
    return fail('invalid-source');
  }

  const tableSeg = encodePathInt(tableId);
  const sectionSeg = Buffer.of(RECORD_SECTION);
  const ridSeg = encodePathInt(recordId);
  const targetPrefix = [tableSeg, sectionSeg];
  const targetPath = [tableSeg, sectionSeg, ridSeg];

  const scannedByBlock = new Map<number, { used: number; scanned: ScannedLeaf }>();
  const targetPushes: { block: number; leafIdx: number; tokIdx: number; tok: Extract<LeafToken, { kind: 'push' }> }[] = [];
  const targetValueBlocks = new Set<number>();

  for (let li = 0; li < leaves.length; li++) {
    const block = leaves[li];
    const p = payload(source, block);
    let used: number;
    try {
      used = usedLength(p);
    } catch {
      return fail('block-decode-error');
    }
    const scanned = scanLeafTokens(p, used, li === leaves.length - 1);
    if (!scanned) return fail('block-decode-error');
    scannedByBlock.set(block, { used, scanned });

    for (let ti = 0; ti < scanned.tokens.length; ti++) {
      const tok = scanned.tokens[ti];
      if (tok.kind === 'push' && tok.depthBefore === 2) {
        const p0 = pathValue(tok.path[0]);
        const p1 = pathValue(tok.path[1]);
        const p2 = pathInt(tok.pushKey);
        if (p0 === tableId && p1 === RECORD_SECTION && p2 === recordId) {
          targetPushes.push({ block, leafIdx: li, tokIdx: ti, tok });
        }
      } else if (isValueToken(tok) && tok.path.length >= 3) {
        const p0 = pathValue(tok.path[0]);
        const p1 = pathValue(tok.path[1]);
        const p2 = pathInt(tok.path[2]);
        if (p0 === tableId && p1 === RECORD_SECTION && p2 === recordId) {
          targetValueBlocks.add(block);
        }
      }
    }
  }

  if (targetPushes.length === 0) return fail('target-record-not-found');
  if (targetPushes.length === 1) return fail('single-leaf-record');
  if (targetPushes.length !== 2) return fail('multiple-target-pushes');

  const leftRef = targetPushes[0];
  const rightRef = targetPushes[1];
  const leftBlock = leftRef.block;
  const rightBlock = rightRef.block;

  if (leftBlock === rightBlock || rightRef.leafIdx !== leftRef.leafIdx + 1) {
    return fail('non-adjacent-target-leaves');
  }

  for (const b of targetValueBlocks) {
    if (b !== leftBlock && b !== rightBlock) return fail('unexpected-target-chunks');
  }

  const leftHeader = readHeader(source, leftBlock);
  const rightHeader = readHeader(source, rightBlock);
  if (
    leftHeader.level !== 0 ||
    rightHeader.level !== 0 ||
    leftHeader.next !== rightBlock ||
    rightHeader.prev !== leftBlock
  ) {
    return fail('non-reciprocal-continuation');
  }

  const leftInfo = scannedByBlock.get(leftBlock)!;
  const rightInfo = scannedByBlock.get(rightBlock)!;
  if (leftInfo.scanned.hasTerminalDepthZeroClose || rightInfo.scanned.hasTerminalDepthZeroClose) {
    return fail('block-decode-error');
  }
  const leftTokens = leftInfo.scanned.tokens;
  const rightTokens = rightInfo.scanned.tokens;

  if (
    !samePath(leftRef.tok.path, targetPrefix) ||
    !isCanonicalPushToken(leftRef.tok, ridSeg)
  ) {
    return fail('malformed-left-seam');
  }

  if (leftRef.tokIdx === 0 || leftRef.tok.start === 0) return fail('missing-earlier-sibling');
  const prevTok = leftTokens[leftRef.tokIdx - 1];
  if (prevTok.kind !== 'pop' || prevTok.depthAfter !== 2 || prevTok.end !== leftRef.tok.start) {
    return fail('missing-earlier-sibling');
  }
  for (let i = 0; i < leftRef.tokIdx; i++) {
    const t = leftTokens[i];
    if (isValueToken(t) && t.path.length >= 3) {
      if (
        pathValue(t.path[0]) === tableId &&
        pathValue(t.path[1]) === RECORD_SECTION &&
        pathInt(t.path[2]) === recordId
      ) {
        return fail('unexpected-target-chunks');
      }
    }
  }

  let earlierPushIdx = -1;
  let earlierHasValue = false;
  for (let i = leftRef.tokIdx - 2; i >= 0; i--) {
    const t = leftTokens[i];
    if (t.kind === 'pop' && t.depthAfter < 2) break;
    if (t.kind === 'push' && t.depthBefore === 2 && !t.combinedPop) {
      earlierPushIdx = i;
      break;
    }
    if (isValueToken(t)) earlierHasValue = true;
  }
  if (earlierPushIdx < 0 || !earlierHasValue) return fail('missing-earlier-sibling');
  const earlierPush = leftTokens[earlierPushIdx];
  if (earlierPush.kind !== 'push' || !samePath(earlierPush.path, targetPrefix)) {
    return fail('missing-earlier-sibling');
  }
  const earlierRid = canonicalPathIntValue(earlierPush.pushKey);
  if (earlierRid === undefined || earlierRid <= 0 || earlierRid >= recordId) {
    return fail('missing-earlier-sibling');
  }

  if (leftRef.tokIdx + 1 >= leftTokens.length) return fail('malformed-beginh');
  const leftBeginH = leftTokens[leftRef.tokIdx + 1];
  if (
    leftBeginH.kind !== 'beginH' ||
    leftBeginH.start !== leftRef.tok.end ||
    !samePath(leftBeginH.path, targetPath)
  ) {
    return fail('malformed-beginh');
  }

  const leftKvs: Extract<LeafToken, { kind: 'kv' }>[] = [];
  for (let i = leftRef.tokIdx + 2; i < leftTokens.length; i++) {
    const t = leftTokens[i];
    if (t.kind === 'beginH' || t.kind === 'noop88') return fail('malformed-beginh');
    if (t.kind === 'pop') return fail('malformed-left-seam');
    if (t.kind !== 'kv' || t.wide || t.isNodeTagKv || t.combinedPop || (t.rawOp & 0x08) !== 0) {
      return fail('unsupported-record-chunk');
    }
    if (!samePath(t.path, targetPath)) return fail('malformed-left-seam');
    leftKvs.push(t);
  }
  if (leftKvs.length === 0) return fail('empty-target-half');
  if (!samePath(leftInfo.scanned.endStack, targetPath)) return fail('malformed-left-seam');

  if (rightRef.tokIdx !== 2 || rightTokens.length < 5) return fail('malformed-continuation-prefix');
  const r0 = rightTokens[0];
  const r1 = rightTokens[1];
  const r2 = rightTokens[2];
  if (
    r0.kind !== 'push' ||
    r1.kind !== 'push' ||
    r2.kind !== 'push' ||
    r0.start !== 0 ||
    r1.start !== r0.end ||
    r2.start !== r1.end ||
    !isCanonicalPushToken(r0, tableSeg) ||
    !isCanonicalPushToken(r1, sectionSeg) ||
    !isCanonicalPushToken(r2, ridSeg)
  ) {
    return fail('malformed-continuation-prefix');
  }

  const rightKvs: Extract<LeafToken, { kind: 'kv' }>[] = [];
  let rightCloseIdx = -1;
  for (let i = 3; i < rightTokens.length; i++) {
    const t = rightTokens[i];
    if (t.kind === 'beginH' || t.kind === 'noop88') return fail('malformed-beginh');
    if (t.kind === 'pop') {
      if (!t.standalone || t.depthAfter !== 2) return fail('unclosed-right-continuation');
      rightCloseIdx = i;
      break;
    }
    if (t.kind !== 'kv' || t.wide || t.isNodeTagKv || (t.rawOp & 0x08) !== 0) {
      return fail('unsupported-record-chunk');
    }
    if (!samePath(t.path, targetPath)) return fail('malformed-continuation-prefix');
    rightKvs.push(t);
    if (t.combinedPop) {
      if (i + 1 >= rightTokens.length) return fail('unclosed-right-continuation');
      const imp = rightTokens[i + 1];
      if (imp.kind !== 'pop' || imp.standalone || imp.depthAfter !== 2) {
        return fail('unclosed-right-continuation');
      }
      rightCloseIdx = i + 1;
      break;
    }
  }
  if (rightCloseIdx < 0) return fail('unclosed-right-continuation');
  if (rightKvs.length === 0) return fail('empty-target-half');

  const leftFrom = leftRef.tok.start;
  const leftTo = leftInfo.used;
  const rightFrom = r2.start;
  const rightTo = rightTokens[rightCloseIdx].end;

  if (rightCloseIdx + 2 >= rightTokens.length || rightTo >= rightInfo.used) {
    return fail('missing-next-sibling');
  }
  const nextPush = rightTokens[rightCloseIdx + 1];
  if (
    nextPush.kind !== 'push' ||
    nextPush.combinedPop ||
    nextPush.depthBefore !== 2 ||
    nextPush.start !== rightTo ||
    !samePath(nextPush.path, targetPrefix)
  ) {
    return fail('missing-next-sibling');
  }
  const nextRid = canonicalPathIntValue(nextPush.pushKey);
  if (nextRid === undefined || nextRid <= recordId || !isCanonicalPushToken(nextPush, encodePathInt(nextRid))) {
    return fail('missing-next-sibling');
  }
  const nextRecordPath = [tableSeg, sectionSeg, nextPush.pushKey];
  const nextBeginH = rightTokens[rightCloseIdx + 2];
  if (
    nextBeginH.kind !== 'beginH' ||
    nextBeginH.start !== nextPush.end ||
    !samePath(nextBeginH.path, nextRecordPath)
  ) {
    return fail('next-sibling-missing-beginh');
  }
  let nextHasValue = false;
  for (let i = rightCloseIdx + 3; i < rightTokens.length; i++) {
    const t = rightTokens[i];
    if (t.kind === 'pop' && t.depthAfter <= 2) break;
    if (t.kind === 'push' && t.depthBefore <= 2) break;
    if (
      isValueToken(t) &&
      t.path.length >= 3 &&
      samePath(t.path.slice(0, 3), nextRecordPath)
    ) {
      nextHasValue = true;
      break;
    }
  }
  if (!nextHasValue) return fail('missing-next-sibling');

  for (let i = rightCloseIdx + 1; i < rightTokens.length; i++) {
    const t = rightTokens[i];
    if (isValueToken(t) && t.path.length >= 3) {
      if (
        pathValue(t.path[0]) === tableId &&
        pathValue(t.path[1]) === RECORD_SECTION &&
        pathInt(t.path[2]) === recordId
      ) {
        return fail('unexpected-target-chunks');
      }
    }
  }

  const allTargetKvs = [...leftKvs, ...rightKvs];
  const fieldKvs: Extract<LeafToken, { kind: 'kv' }>[] = [];
  const metaKvs: Extract<LeafToken, { kind: 'kv' }>[] = [];
  let prevKey = -1;
  for (const kv of allTargetKvs) {
    if (kv.kvKey <= prevKey) return fail('invalid-field-order-or-key');
    prevKey = kv.kvKey;
    if (kv.kvKey === RECORD_META_KEY) {
      metaKvs.push(kv);
    } else {
      if (kv.kvKey >= RECORD_META_KEY || !tableFields.has(kv.kvKey)) {
        return fail('invalid-field-order-or-key');
      }
      fieldKvs.push(kv);
    }
  }
  if (fieldKvs.length === 0) return fail('invalid-field-order-or-key');
  if (metaKvs.length > 1) return fail('duplicate-meta-252');

  let streamChunkCount = 0;
  try {
    for (const { block } of db.file.chunks(undefined, [tableId, RECORD_SECTION, recordId])) {
      if (block !== leftBlock && block !== rightBlock) return fail('unexpected-target-chunks');
      streamChunkCount += 1;
    }
  } catch {
    return fail('invalid-source');
  }
  if (streamChunkCount !== allTargetKvs.length) return fail('unexpected-target-chunks');

  if (logicalMatches.length !== 1 || totalLogicalRows < 2) return fail('logical-row-mismatch');
  const logicalRow = logicalMatches[0];

  let actualModId = 0;
  if (metaKvs.length === 0) {
    if (logicalRow.meta !== undefined) return fail('meta-252-mismatch');
  } else {
    const rawMeta = metaKvs[0].data;
    if (logicalRow.meta === undefined || !Buffer.from(logicalRow.meta).equals(rawMeta)) {
      return fail('meta-252-mismatch');
    }
    try {
      actualModId = decodeSerialKey(rawMeta);
    } catch {
      return fail('malformed-meta-252');
    }
    if (!Number.isSafeInteger(actualModId) || actualModId < 0) return fail('malformed-meta-252');
  }
  if (actualModId !== expectedModId) return fail('record-version-mismatch');

  if (logicalRow.values.size !== fieldKvs.length) return fail('logical-row-mismatch');
  for (const kv of fieldKvs) {
    const reps = logicalRow.values.get(kv.kvKey);
    if (!reps || reps.length !== 1) return fail('logical-row-mismatch');
    let decoded: string;
    try {
      decoded = decodeTextExact(kv.data);
    } catch {
      return fail('logical-row-mismatch');
    }
    if (reps[0] !== decoded) return fail('logical-row-mismatch');
  }

  const leftPayload = payload(source, leftBlock);
  const rightPayload = payload(source, rightBlock);
  const projLeftLen = leftFrom;
  const projRightLen = rightFrom + (rightInfo.used - rightTo);
  if (
    projLeftLen <= 0 ||
    projLeftLen > PAYLOAD_SIZE - 2 ||
    projRightLen <= 0 ||
    projRightLen > PAYLOAD_SIZE - 2
  ) {
    return fail('projected-leaf-invalid');
  }

  const projLeftBuf = Buffer.alloc(PAYLOAD_SIZE);
  leftPayload.subarray(0, leftFrom).copy(projLeftBuf, 0);

  const projRightBuf = Buffer.alloc(PAYLOAD_SIZE);
  rightPayload.subarray(0, rightFrom).copy(projRightBuf, 0);
  rightPayload.subarray(rightTo, rightInfo.used).copy(projRightBuf, rightFrom);

  let projLeftUsed: number;
  let projRightUsed: number;
  try {
    projLeftUsed = usedLength(projLeftBuf);
    projRightUsed = usedLength(projRightBuf);
  } catch {
    return fail('projected-leaf-invalid');
  }
  if (projLeftUsed !== projLeftLen || projRightUsed !== projRightLen) {
    return fail('projected-leaf-invalid');
  }

  const projLeftScan = scanLeafTokens(projLeftBuf, projLeftUsed);
  const projRightScan = scanLeafTokens(projRightBuf, projRightUsed);
  if (!projLeftScan || !projRightScan) return fail('projected-leaf-invalid');

  const projLeftHasValue = projLeftScan.tokens.some(isValueToken);
  const projRightHasValue = projRightScan.tokens.some(isValueToken);
  if (!projLeftHasValue || !projRightHasValue) return fail('empty-surviving-leaf');

  if (!samePath(projLeftScan.endStack, targetPrefix)) return fail('projected-leaf-invalid');
  if (!samePath(projRightScan.endStack, rightInfo.scanned.endStack)) return fail('projected-leaf-invalid');

  const projRightLead = extractLeadingShape(projRightScan.tokens);
  if (
    projRightLead.pushes.length !== 3 ||
    !samePath(projRightLead.pushes, [tableSeg, sectionSeg, nextPush.pushKey]) ||
    projRightLead.firstNonPush?.kind !== 'beginH'
  ) {
    return fail('projected-leaf-invalid');
  }

  for (const scan of [projLeftScan, projRightScan]) {
    for (const t of scan.tokens) {
      if (t.kind === 'push' && t.depthBefore === 2) {
        if (
          pathValue(t.path[0]) === tableId &&
          pathValue(t.path[1]) === RECORD_SECTION &&
          pathInt(t.pushKey) === recordId
        ) {
          return fail('projected-leaf-invalid');
        }
      } else if (isValueToken(t) && t.path.length >= 3) {
        if (
          pathValue(t.path[0]) === tableId &&
          pathValue(t.path[1]) === RECORD_SECTION &&
          pathInt(t.path[2]) === recordId
        ) {
          return fail('projected-leaf-invalid');
        }
      }
    }
  }

  const origLeftSlots = extractLeafSlots(leftTokens);
  const origRightSlots = extractLeafSlots(rightTokens);
  const projLeftSlots = extractLeafSlots(projLeftScan.tokens);
  const projRightSlots = extractLeafSlots(projRightScan.tokens);
  if (!origLeftSlots || !origRightSlots || !projLeftSlots || !projRightSlots) {
    return fail('ambiguous-tree-shape');
  }

  const leftChainSteps = tree.ancestorsByLeaf.get(leftBlock);
  const rightChainSteps = tree.ancestorsByLeaf.get(rightBlock);
  if (!leftChainSteps || !rightChainSteps) return fail('invalid-tree');

  const leftLowers = allLowerBounds(leftChainSteps);
  const leftUppers = allUpperBounds(leftChainSteps);
  const rightLowers = allLowerBounds(rightChainSteps);
  const rightUppers = allUpperBounds(rightChainSteps);

  const leftNearestLower = leftLowers[0] ?? null;
  const leftNearestUpper = leftUppers[0] ?? null;
  const rightNearestLower = rightLowers[0] ?? null;
  const rightNearestUpper = rightUppers[0] ?? null;

  if (
    !leftNearestUpper ||
    !rightNearestLower ||
    leftNearestUpper.page !== rightNearestLower.page ||
    leftNearestUpper.index !== rightNearestLower.index
  ) {
    return fail('ambiguous-tree-shape');
  }

  const origLeftBoundErr = checkSlotsWithinBounds(origLeftSlots, leftLowers, leftUppers);
  if (origLeftBoundErr) return fail(origLeftBoundErr);
  const origRightBoundErr = checkSlotsWithinBounds(origRightSlots, rightLowers, rightUppers);
  if (origRightBoundErr) return fail(origRightBoundErr);

  const leftBoundErr = checkSlotsWithinBounds(projLeftSlots, leftLowers, leftUppers);
  if (leftBoundErr) return fail(leftBoundErr);
  const rightBoundErr = checkSlotsWithinBounds(projRightSlots, rightLowers, rightUppers);
  if (rightBoundErr) return fail(rightBoundErr);

  if (leftHeader.prev !== 0) {
    const prevBlock = leftHeader.prev;
    const prevHeader = readHeader(source, prevBlock);
    if (prevHeader.level !== 0 || prevHeader.next !== leftBlock) {
      return fail('neighbor-continuation-mismatch');
    }
    const prevInfo = scannedByBlock.get(prevBlock);
    if (!prevInfo) return fail('invalid-leaf-chain');
    const prevSlots = extractLeafSlots(prevInfo.scanned.tokens);
    if (!prevSlots || prevSlots.length === 0) return fail('ambiguous-tree-shape');
    const prevLast = prevSlots[prevSlots.length - 1];
    const prevChainSteps = tree.ancestorsByLeaf.get(prevBlock);
    if (!prevChainSteps) return fail('invalid-tree');
    const prevLowers = allLowerBounds(prevChainSteps);
    const prevUppers = allUpperBounds(prevChainSteps);
    const prevNearestUpper = prevUppers[0] ?? null;
    if (
      !leftNearestLower ||
      !prevNearestUpper ||
      prevNearestUpper.page !== leftNearestLower.page ||
      prevNearestUpper.index !== leftNearestLower.index
    ) {
      return fail('ambiguous-tree-shape');
    }
    const prevLastErr = checkSingleSlotWithinBounds(prevLast, prevLowers, prevUppers);
    if (prevLastErr) return fail(prevLastErr);

    const incomingSeamErr = checkNeighborSeam(
      prevInfo.scanned.endStack,
      prevLast,
      projLeftScan.tokens,
      projLeftSlots[0],
      targetPrefix,
    );
    if (incomingSeamErr) return fail(incomingSeamErr);
  } else {
    const projLeftLead = extractLeadingShape(projLeftScan.tokens);
    if (
      projLeftLead.pushes.length >= 3 &&
      samePath(projLeftLead.pushes.slice(0, 2), targetPrefix) &&
      projLeftLead.firstNonPush?.kind !== 'beginH'
    ) {
      return fail('neighbor-continuation-mismatch');
    }
  }

  if (rightHeader.next !== 0) {
    const nextBlock = rightHeader.next;
    const nextHeader = readHeader(source, nextBlock);
    if (nextHeader.level !== 0 || nextHeader.prev !== rightBlock) {
      return fail('neighbor-continuation-mismatch');
    }
    const nextInfo = scannedByBlock.get(nextBlock);
    if (!nextInfo) return fail('invalid-leaf-chain');
    const nextSlots = extractLeafSlots(nextInfo.scanned.tokens);
    if (!nextSlots || nextSlots.length === 0) return fail('ambiguous-tree-shape');
    const nextFirst = nextSlots[0];
    const nextChainSteps = tree.ancestorsByLeaf.get(nextBlock);
    if (!nextChainSteps) return fail('invalid-tree');
    const nextLowers = allLowerBounds(nextChainSteps);
    const nextUppers = allUpperBounds(nextChainSteps);
    const nextNearestLower = nextLowers[0] ?? null;
    if (
      !rightNearestUpper ||
      !nextNearestLower ||
      nextNearestLower.page !== rightNearestUpper.page ||
      nextNearestLower.index !== rightNearestUpper.index
    ) {
      return fail('ambiguous-tree-shape');
    }
    const nextFirstErr = checkSingleSlotWithinBounds(nextFirst, nextLowers, nextUppers);
    if (nextFirstErr) return fail(nextFirstErr);

    const outgoingSeamErr = checkNeighborSeam(
      projRightScan.endStack,
      projRightSlots[projRightSlots.length - 1],
      nextInfo.scanned.tokens,
      nextFirst,
      targetPrefix,
    );
    if (outgoingSeamErr) return fail(outgoingSeamErr);
  } else if (
    projRightScan.endStack.length >= 3 &&
    samePath(projRightScan.endStack.slice(0, 2), targetPrefix)
  ) {
    return fail('neighbor-continuation-mismatch');
  }

  return succeed(leftBlock, leftFrom, leftTo, rightBlock, rightFrom, rightTo);
}
