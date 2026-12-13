import { types as utilTypes } from 'node:util';
import { decodePayload, pathInt, pathValue, type Chunk } from '../../vendor/fmp12-reader/src/chunks.ts';
import { FmpDatabase, bufferSource, encryptionInfo, type FmpFile, type RawRecord } from '../../vendor/fmp12-reader/src/index.ts';
import { decodeTextExact } from '../../vendor/fmp12-reader/src/scsu.ts';
import {
  BLOCK_SIZE,
  CLEAN_CLOSE_MARK,
  CLEAN_CLOSE_OFFSET,
  FILE_SCN_OFFSET,
  PAYLOAD_SIZE,
  assertPlainFmp12,
  blockCountOf,
  fileSeq,
  maxBlockSeq,
  payload,
  readHeader,
} from './blocks.ts';
import { computedFree, leafChain, usedLength } from './btree.ts';
import { decodeSerialKey } from './encode.ts';
import { checkTree, encodePathIntFor, semanticIndex } from './validate.ts';

export interface DeleteCandidateExpectation {
  readonly tableId: number;
  readonly recordId: number;
  readonly recordModId: number;
}

export type DeleteCandidateVerificationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string };

const MAX_PATH_INT = 0x4080 + (1 << 21);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const RECORD_META_KEY = 252;

type IndexKind = 0 | 1;

interface RawPostingChunk {
  readonly type: 'data' | 'kv' | 'segment';
  readonly rid?: number;
  readonly base?: number;
  readonly wide?: boolean;
  readonly rids: readonly number[];
  readonly rawData: Buffer;
  readonly block: number;
}

interface PostingState {
  readonly chunks: RawPostingChunk[];
  readonly rids: number[];
  hasSegment: boolean;
  duplicateRid: boolean;
  unorderedChunks: boolean;
  lastRid: number;
}

interface CounterState {
  count: number;
  malformed: boolean;
  entries?: number;
  distinctKeys?: number;
  block?: number;
}

interface KindIndexState {
  readonly counter: CounterState;
  readonly postings: Map<string, PostingState>;
  malformed: boolean;
  hasUnknownChunk: boolean;
  hasMalformedPath: boolean;
  emptyBitmapChunk: boolean;
}

interface FieldIndexState {
  readonly kinds: readonly [KindIndexState, KindIndexState];
}

type ExpectedPostingChunk =
  | { readonly type: 'data'; readonly rid: number; readonly rawData: Buffer }
  | { readonly type: 'kv'; readonly base: number; readonly wide: boolean; readonly rawData: Buffer };

function okResult(): DeleteCandidateVerificationResult {
  return Object.freeze({ ok: true as const });
}

function failResult(code: string): DeleteCandidateVerificationResult {
  return Object.freeze({ ok: false as const, code });
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function samePath(a: readonly Uint8Array[], b: readonly Uint8Array[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameBytes(a[i], b[i])) return false;
  }
  return true;
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameChunk(a: Chunk, b: Chunk): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'kv' && b.type === 'kv') {
    return a.key === b.key && a.wide === b.wide && sameBytes(a.data, b.data);
  }
  if (a.type === 'segment' && b.type === 'segment') {
    return a.index === b.index && a.wide === b.wide && sameBytes(a.data, b.data);
  }
  if (a.type === 'kvlong' && b.type === 'kvlong') {
    return sameBytes(a.key, b.key) && sameBytes(a.data, b.data);
  }
  if (a.type === 'data' && b.type === 'data') {
    return sameBytes(a.data, b.data);
  }
  return false;
}

function readOwnDataNumber(obj: object, key: string): number | undefined {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || desc.get !== undefined || desc.set !== undefined || !('value' in desc)) return undefined;
  return typeof desc.value === 'number' ? desc.value : undefined;
}

function decodeCanonicalRid(bytes: Uint8Array): number | undefined {
  if (bytes.length === 1) {
    if (bytes[0] >= 0x80) return undefined;
    return bytes[0];
  }
  if (bytes.length === 2) {
    if ((bytes[0] & 0xc0) !== 0x80) return undefined;
    return 0x80 + ((bytes[0] & 0x3f) << 8) + bytes[1];
  }
  if (bytes.length === 3) {
    if ((bytes[0] & 0xe0) !== 0xc0) return undefined;
    return 0x4080 + ((bytes[0] & 0x1f) << 16) + (bytes[1] << 8) + bytes[2];
  }
  return undefined;
}

function expandBitmapRids(base: number, data: Uint8Array): number[] | undefined {
  if (!Number.isSafeInteger(base) || base < 0) return undefined;
  if (data.length === 0 || data.length % 4 !== 0) return undefined;
  const buf = Buffer.from(data);
  const rids: number[] = [];
  for (let w = 0; w < buf.length / 4; w++) {
    const word = buf.readUInt32BE(w * 4);
    if (word === 0) continue;
    for (let b = 0; b < 32; b++) {
      if ((word >>> b) & 1) {
        const rid = base + w * 32 + b;
        if (!Number.isSafeInteger(rid) || rid <= 0) return undefined;
        rids.push(rid);
      }
    }
  }
  return rids;
}

function sameRawRecord(a: RawRecord, b: RawRecord): { ok: true } | { ok: false; kind: 'meta' | 'values' } {
  if ((a.meta === undefined) !== (b.meta === undefined)) {
    return { ok: false, kind: 'meta' };
  }
  if (a.meta !== undefined && b.meta !== undefined && !sameBytes(a.meta, b.meta)) {
    return { ok: false, kind: 'meta' };
  }
  if (a.values.size !== b.values.size) {
    return { ok: false, kind: 'values' };
  }
  for (const [fid, repsA] of a.values) {
    const repsB = b.values.get(fid);
    if (!repsB || repsA.length !== repsB.length) {
      return { ok: false, kind: 'values' };
    }
    for (let i = 0; i < repsA.length; i++) {
      if (repsA[i] !== repsB[i]) {
        return { ok: false, kind: 'values' };
      }
    }
  }
  return { ok: true };
}

function readTableSerialChunk(file: FmpFile, tableId: number): { count: number; data?: Buffer } {
  let count = 0;
  let data: Buffer | undefined;
  for (const { path, chunk } of file.chunks(undefined, [tableId])) {
    if (path.length === 1 && chunk.type === 'kv' && !chunk.wide && chunk.key === 0) {
      count++;
      data = Buffer.from(chunk.data);
    }
  }
  return { count, data };
}

function compareChunkStreamsEqual(
  iterA: Generator<{ path: Uint8Array[]; chunk: Chunk; block: number }>,
  iterB: Generator<{ path: Uint8Array[]; chunk: Chunk; block: number }>,
  skip?: (path: Uint8Array[], chunk: Chunk) => boolean,
): boolean {
  const nextKept = (
    iter: Generator<{ path: Uint8Array[]; chunk: Chunk; block: number }>,
  ): { path: Uint8Array[]; chunk: Chunk } | undefined => {
    for (;;) {
      const step = iter.next();
      if (step.done) return undefined;
      if (skip && skip(step.value.path, step.value.chunk)) continue;
      return step.value;
    }
  };
  for (;;) {
    const a = nextKept(iterA);
    const b = nextKept(iterB);
    if (!a && !b) return true;
    if (!a || !b) return false;
    if (!samePath(a.path, b.path) || !sameChunk(a.chunk, b.chunk)) return false;
  }
}

function createKindIndexState(): KindIndexState {
  return {
    counter: { count: 0, malformed: false },
    postings: new Map<string, PostingState>(),
    malformed: false,
    hasUnknownChunk: false,
    hasMalformedPath: false,
    emptyBitmapChunk: false,
  };
}

function inspectFieldIndex(file: FmpFile, tableId: number, fieldId: number): FieldIndexState {
  const kinds: [KindIndexState, KindIndexState] = [createKindIndexState(), createKindIndexState()];
  for (const { path, chunk, block } of file.chunks(undefined, [tableId, 1, fieldId])) {
    if (path.length === 3) {
      if (chunk.type === 'kv' && !chunk.wide && (chunk.key === 16 || chunk.key === 17)) {
        const k: IndexKind = chunk.key === 16 ? 0 : 1;
        const ctr = kinds[k].counter;
        ctr.count++;
        ctr.block = block;
        if (ctr.count > 1 || chunk.data.length !== 16) {
          ctr.malformed = true;
          continue;
        }
        const buf = Buffer.from(chunk.data);
        const entriesBig = buf.readBigUInt64BE(0);
        const keysBig = buf.readBigUInt64BE(8);
        if (entriesBig > MAX_SAFE_BIGINT || keysBig > MAX_SAFE_BIGINT) {
          ctr.malformed = true;
          continue;
        }
        ctr.entries = Number(entriesBig);
        ctr.distinctKeys = Number(keysBig);
      }
      continue;
    }
    if (path.length >= 4 && path[3].length === 1 && (path[3][0] === 0 || path[3][0] === 1)) {
      const k = path[3][0] as IndexKind;
      const ks = kinds[k];
      if (path.length !== 5) {
        ks.hasMalformedPath = true;
        continue;
      }
      const keyBytes = path[4];
      if (keyBytes.length === 0) {
        ks.malformed = true;
        continue;
      }
      const keyHex = hex(keyBytes);
      let posting = ks.postings.get(keyHex);
      if (!posting) {
        posting = {
          chunks: [],
          rids: [],
          hasSegment: false,
          duplicateRid: false,
          unorderedChunks: false,
          lastRid: 0,
        };
        ks.postings.set(keyHex, posting);
      }
      if (chunk.type === 'data') {
        const rid = decodeCanonicalRid(chunk.data);
        if (rid === undefined || rid <= 0) {
          ks.malformed = true;
          continue;
        }
        if (rid === posting.lastRid || posting.rids.includes(rid)) {
          posting.duplicateRid = true;
        }
        if (rid < posting.lastRid) {
          posting.unorderedChunks = true;
        }
        posting.lastRid = Math.max(posting.lastRid, rid);
        posting.rids.push(rid);
        posting.chunks.push({
          type: 'data',
          rid,
          rids: [rid],
          rawData: Buffer.from(chunk.data),
          block,
        });
      } else if (chunk.type === 'kv') {
        const rids = expandBitmapRids(chunk.key, chunk.data);
        if (!rids) {
          ks.malformed = true;
          continue;
        }
        if (rids.length === 0) {
          ks.emptyBitmapChunk = true;
        }
        for (const rid of rids) {
          if (rid === posting.lastRid || posting.rids.includes(rid)) {
            posting.duplicateRid = true;
          }
          if (rid < posting.lastRid) {
            posting.unorderedChunks = true;
          }
          posting.lastRid = Math.max(posting.lastRid, rid);
          posting.rids.push(rid);
        }
        posting.chunks.push({
          type: 'kv',
          base: chunk.key,
          wide: chunk.wide,
          rids,
          rawData: Buffer.from(chunk.data),
          block,
        });
      } else if (chunk.type === 'segment') {
        posting.hasSegment = true;
        const rids = expandBitmapRids(chunk.index, chunk.data);
        if (!rids) {
          ks.malformed = true;
          continue;
        }
        for (const rid of rids) {
          if (rid === posting.lastRid || posting.rids.includes(rid)) {
            posting.duplicateRid = true;
          }
          if (rid < posting.lastRid) {
            posting.unorderedChunks = true;
          }
          posting.lastRid = Math.max(posting.lastRid, rid);
          posting.rids.push(rid);
        }
        posting.chunks.push({
          type: 'segment',
          base: chunk.index,
          wide: chunk.wide,
          rids,
          rawData: Buffer.from(chunk.data),
          block,
        });
      } else {
        ks.hasUnknownChunk = true;
      }
    }
  }
  return { kinds };
}

function isCleanKindState(ks: KindIndexState): boolean {
  if (ks.malformed || ks.hasUnknownChunk || ks.hasMalformedPath || ks.emptyBitmapChunk) {
    return false;
  }
  for (const posting of ks.postings.values()) {
    if (posting.duplicateRid || posting.unorderedChunks) return false;
  }
  return true;
}

function deriveExpectedAffectedChunks(
  sourceChunks: readonly RawPostingChunk[],
  targetRid: number,
): ExpectedPostingChunk[] | undefined {
  const out: ExpectedPostingChunk[] = [];
  for (const ch of sourceChunks) {
    if (ch.type === 'segment') return undefined;
    if (!ch.rids.includes(targetRid)) {
      if (ch.type === 'data') {
        out.push({ type: 'data', rid: ch.rid!, rawData: ch.rawData });
      } else {
        out.push({ type: 'kv', base: ch.base!, wide: ch.wide === true, rawData: ch.rawData });
      }
      continue;
    }
    if (ch.type === 'data') {
      continue;
    }
    const base = ch.base!;
    const bit = targetRid - base;
    if (bit < 0 || bit >= ch.rawData.length * 8) return undefined;
    const words = Buffer.from(ch.rawData);
    const w = Math.floor(bit / 32);
    const mask = (1 << (bit % 32)) >>> 0;
    const oldWord = words.readUInt32BE(w * 4);
    if ((oldWord & mask) === 0) return undefined;
    words.writeUInt32BE((oldWord & ~mask) >>> 0, w * 4);
    const left = expandBitmapRids(base, words);
    if (!left) return undefined;
    if (left.length === 0) {
      continue;
    }
    if (left.length === 1) {
      out.push({ type: 'data', rid: left[0], rawData: Buffer.from(encodePathIntFor(left[0])) });
      continue;
    }
    out.push({ type: 'kv', base, wide: ch.wide === true, rawData: words });
  }
  return out;
}

function sameExpectedPostingChunks(
  actual: readonly RawPostingChunk[],
  expected: readonly ExpectedPostingChunk[],
): boolean {
  if (actual.length !== expected.length) return false;
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i];
    const e = expected[i];
    if (a.type !== e.type) return false;
    if (a.type === 'data' && e.type === 'data') {
      if (a.rid !== e.rid || !sameBytes(a.rawData, e.rawData)) return false;
    } else if (a.type === 'kv' && e.type === 'kv') {
      if (a.base !== e.base || a.wide !== e.wide || !sameBytes(a.rawData, e.rawData)) return false;
    } else {
      return false;
    }
  }
  return true;
}

interface ClosingKeySeam {
  readonly prevLeafId: number;
  readonly currLeafId: number;
  readonly fid: number;
  readonly kind: IndexKind;
  readonly keyHex: string;
  readonly path: readonly Buffer[];
}

function findClosingSeamAtBoundary(
  file: Buffer,
  prevLeafId: number,
  currLeafId: number,
  tableSeg: Uint8Array,
): ClosingKeySeam | undefined {
  const prevDecoded = decodePayload(payload(file, prevLeafId));
  if (prevDecoded.error) return undefined;
  const path: Uint8Array[] = [];
  const valueCounts: number[] = [];
  for (const c of prevDecoded.chunks) {
    if (c.type === 'push') {
      path.push(c.key);
      valueCounts.push(0);
    } else if (c.type === 'pop') {
      if (path.length === 0) return undefined;
      const count = valueCounts.pop() ?? 0;
      path.pop();
      if (valueCounts.length > 0) {
        valueCounts[valueCounts.length - 1] += count;
      }
    } else if (valueCounts.length > 0) {
      valueCounts[valueCounts.length - 1] += 1;
    }
  }
  if (
    path.length !== 5 ||
    valueCounts[4] <= 0 ||
    !sameBytes(path[0], tableSeg) ||
    path[1].length !== 1 ||
    path[1][0] !== 1 ||
    path[3].length !== 1 ||
    (path[3][0] !== 0 && path[3][0] !== 1) ||
    path[4].length === 0
  ) {
    return undefined;
  }
  const fid = pathInt(path[2]);
  if (fid === undefined) return undefined;

  const currDecoded = decodePayload(payload(file, currLeafId));
  if (currDecoded.error || currDecoded.chunks.length < 6) return undefined;
  for (let k = 0; k < 5; k++) {
    const ch = currDecoded.chunks[k];
    if (ch.type !== 'push' || !sameBytes(ch.key, path[k])) return undefined;
  }
  if (currDecoded.chunks[5].type !== 'pop') return undefined;

  return {
    prevLeafId,
    currLeafId,
    fid,
    kind: path[3][0] as IndexKind,
    keyHex: hex(path[4]),
    path: path.map((seg) => Buffer.from(seg)),
  };
}

function collectVerifiedClosingSeams(
  source: Buffer,
  candidate: Buffer,
  leaves: readonly number[],
  tableSeg: Uint8Array,
): Map<number, ClosingKeySeam> {
  const seams = new Map<number, ClosingKeySeam>();
  for (let i = 1; i < leaves.length; i++) {
    const prevLeafId = leaves[i - 1];
    const currLeafId = leaves[i];
    const candSeam = findClosingSeamAtBoundary(candidate, prevLeafId, currLeafId, tableSeg);
    if (!candSeam) continue;
    const srcSeam = findClosingSeamAtBoundary(source, prevLeafId, currLeafId, tableSeg);
    if (!srcSeam) continue;
    if (samePath(candSeam.path, srcSeam.path)) {
      seams.set(currLeafId, candSeam);
    }
  }
  return seams;
}

function extractOrderedPostingKeysByFieldKind(
  file: Buffer,
  leaves: readonly number[],
  tableId: number,
  verifiedClosingSeams: ReadonlyMap<number, ClosingKeySeam>,
): Map<string, string[]> | undefined {
  const tableSeg = encodePathIntFor(tableId);
  const out = new Map<string, string[]>();
  for (const id of leaves) {
    const { chunks, error } = decodePayload(payload(file, id));
    if (error) return undefined;
    const seam = verifiedClosingSeams.get(id);
    const path: Uint8Array[] = [];
    for (let idx = 0; idx < chunks.length; idx++) {
      const c = chunks[idx];
      if (c.type === 'push') {
        path.push(c.key);
        if (
          path.length === 5 &&
          sameBytes(path[0], tableSeg) &&
          path[1].length === 1 &&
          path[1][0] === 1 &&
          path[3].length === 1 &&
          (path[3][0] === 0 || path[3][0] === 1)
        ) {
          const fid = pathInt(path[2]);
          if (fid !== undefined) {
            if (idx === 4 && seam !== undefined && samePath(path, seam.path)) {
              continue;
            }
            const mapKey = `${fid}:${path[3][0]}`;
            let list = out.get(mapKey);
            if (!list) {
              list = [];
              out.set(mapKey, list);
            }
            list.push(hex(path[4]));
          }
        }
      } else if (c.type === 'pop') {
        path.pop();
      }
    }
  }
  return out;
}

function checkGhostNodesInCandidate(
  candidate: Buffer,
  candidateLeaves: readonly number[],
  tableId: number,
  recordId: number,
  affectedIndexKindsByField: ReadonlyMap<number, ReadonlySet<IndexKind>>,
  removedIndexKeysByFieldKind: ReadonlyMap<string, ReadonlySet<string>>,
  verifiedClosingSeams: ReadonlyMap<number, ClosingKeySeam>,
): string | undefined {
  const tableSeg = encodePathIntFor(tableId);
  const recordSeg = encodePathIntFor(recordId);
  for (const id of candidateLeaves) {
    const { chunks, error } = decodePayload(payload(candidate, id));
    if (error) return 'candidate-block-decode-failed';
    const seam = verifiedClosingSeams.get(id);
    const path: Uint8Array[] = [];
    const valueCounts: number[] = [];
    for (let idx = 0; idx < chunks.length; idx++) {
      const c = chunks[idx];
      if (c.type === 'push') {
        path.push(c.key);
        valueCounts.push(0);
        if (
          path.length === 3 &&
          sameBytes(path[0], tableSeg) &&
          path[1].length === 1 &&
          path[1][0] === 5 &&
          sameBytes(path[2], recordSeg)
        ) {
          return 'deleted-record-node-remains';
        }
        if (
          path.length === 5 &&
          sameBytes(path[0], tableSeg) &&
          path[1].length === 1 &&
          path[1][0] === 1 &&
          path[3].length === 1 &&
          (path[3][0] === 0 || path[3][0] === 1)
        ) {
          const fid = pathInt(path[2]);
          if (fid !== undefined) {
            const removed = removedIndexKeysByFieldKind.get(`${fid}:${path[3][0]}`);
            if (removed?.has(hex(path[4]))) {
              return 'emptied-index-key-node-remains';
            }
          }
        }
      } else if (c.type === 'pop') {
        const count = valueCounts.pop() ?? 0;
        if (
          count === 0 &&
          path.length === 5 &&
          sameBytes(path[0], tableSeg) &&
          path[1].length === 1 &&
          path[1][0] === 1 &&
          path[3].length === 1 &&
          (path[3][0] === 0 || path[3][0] === 1)
        ) {
          const fid = pathInt(path[2]);
          if (fid !== undefined && affectedIndexKindsByField.get(fid)?.has(path[3][0] as IndexKind)) {
            const isVerifiedSeamClose = idx === 5 && seam !== undefined && samePath(path, seam.path);
            if (!isVerifiedSeamClose) {
              return 'empty-index-key-node';
            }
          }
        }
        path.pop();
        if (valueCounts.length > 0) {
          valueCounts[valueCounts.length - 1] += count;
        }
      } else {
        if (valueCounts.length > 0) {
          valueCounts[valueCounts.length - 1] += 1;
        }
      }
    }
  }
  return undefined;
}

interface ExpectedTwoLeafDeletePlan {
  readonly leftBlock: number;
  readonly rightBlock: number;
  readonly expectedLeftUsed: number;
  readonly expectedRightUsed: number;
  readonly expectedLeftPayload: Buffer;
  readonly expectedRightPayload: Buffer;
  readonly fieldKvs: readonly { readonly key: number; readonly data: Buffer }[];
}

type VerifierLeafToken =
  | {
      readonly kind: 'beginH' | 'noop88';
      readonly start: number;
      readonly end: number;
      readonly rawOp: number;
      combinedPop: boolean;
      readonly path: Buffer[];
      readonly depthBefore: number;
    }
  | {
      readonly kind: 'push';
      readonly start: number;
      readonly end: number;
      readonly rawOp: number;
      combinedPop: boolean;
      readonly path: Buffer[];
      readonly depthBefore: number;
      readonly pushKey: Buffer;
    }
  | {
      readonly kind: 'pop';
      readonly start: number;
      readonly end: number;
      readonly rawOp: number;
      combinedPop: false;
      readonly standalone: boolean;
      readonly path: Buffer[];
      readonly depthBefore: number;
      readonly depthAfter: number;
    }
  | {
      readonly kind: 'kv';
      readonly start: number;
      readonly end: number;
      readonly rawOp: number;
      combinedPop: boolean;
      readonly path: Buffer[];
      readonly depthBefore: number;
      readonly kvKey: number;
      readonly wide: boolean;
      readonly rawKey: Buffer;
      readonly data: Buffer;
      readonly isNodeTagKv: boolean;
    }
  | {
      readonly kind: 'segment';
      readonly start: number;
      readonly end: number;
      readonly rawOp: number;
      combinedPop: boolean;
      readonly path: Buffer[];
      readonly depthBefore: number;
      readonly segIndex: number;
      readonly wide: boolean;
      readonly rawKey?: Buffer;
      readonly data: Buffer;
    }
  | {
      readonly kind: 'kvlong';
      readonly start: number;
      readonly end: number;
      readonly rawOp: number;
      combinedPop: boolean;
      readonly path: Buffer[];
      readonly depthBefore: number;
      readonly longKey: Buffer;
      readonly data: Buffer;
    }
  | {
      readonly kind: 'data';
      readonly start: number;
      readonly end: number;
      readonly rawOp: number;
      combinedPop: boolean;
      readonly path: Buffer[];
      readonly depthBefore: number;
      readonly data: Buffer;
    };

interface VerifierScannedLeaf {
  readonly tokens: VerifierLeafToken[];
  readonly endStack: Buffer[];
  readonly hasTerminalDepthZeroClose: boolean;
}

interface VerifierSlot {
  readonly key: Buffer[];
  readonly isBeginH: boolean;
  readonly start: number;
  readonly end: number;
  readonly unkeyedData: boolean;
}

type VerifierIndexFinal =
  | { readonly kind: 'kv'; readonly key: number; readonly wide: boolean; readonly raw?: Buffer }
  | { readonly kind: 'kvlong'; readonly key: Buffer }
  | { readonly kind: 'node'; readonly tag: number };

interface VerifierIndexSeparator {
  readonly path: Buffer[];
  readonly final: VerifierIndexFinal;
  readonly child: number;
}

interface VerifierAncestorStep {
  readonly page: number;
  readonly seps: readonly VerifierIndexSeparator[];
  readonly index: number;
}

interface VerifierBoundRef {
  readonly page: number;
  readonly index: number;
  readonly sep: VerifierIndexSeparator;
}

function isVerifierValueToken(tok: VerifierLeafToken): boolean {
  return tok.kind === 'kv' || tok.kind === 'segment' || tok.kind === 'kvlong' || tok.kind === 'data';
}

function isCanonicalVerifierPush(tok: Extract<VerifierLeafToken, { kind: 'push' }>, expectedKey: Uint8Array): boolean {
  if (tok.combinedPop || !sameBytes(tok.pushKey, expectedKey)) return false;
  if (expectedKey.length === 1 && expectedKey[0] !== 0xfe) return tok.rawOp === 0x20;
  if (expectedKey.length === 2) return tok.rawOp === 0x28;
  if (expectedKey.length === 3) return tok.rawOp === 0x30;
  return false;
}

function cmpSegBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function cmpVerifierSeg(a: Uint8Array, b: Uint8Array): number {
  const va = decodeCanonicalRid(a);
  const vb = decodeCanonicalRid(b);
  if (va !== undefined && vb !== undefined) return Math.sign(va - vb);
  return Math.sign(cmpSegBytes(a, b));
}

function cmpVerifierKey(a: readonly Uint8Array[], b: readonly Uint8Array[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = cmpVerifierSeg(a[i], b[i]);
    if (c !== 0) return c;
  }
  return Math.sign(a.length - b.length);
}

function cmpVerifierSlots(a: VerifierSlot, b: VerifierSlot): number | null {
  if (a.unkeyedData || b.unkeyedData) return null;
  const c = cmpVerifierKey(a.key, b.key);
  if (c !== 0) return c;
  if (a.isBeginH === b.isBeginH) return 0;
  return a.isBeginH ? -1 : 1;
}

function verifierSepKey(sep: VerifierIndexSeparator): Buffer[] {
  if (sep.final.kind === 'node') return sep.path;
  if (sep.final.kind === 'kvlong') return [...sep.path, sep.final.key];
  if (sep.final.wide && sep.final.raw) return [...sep.path, sep.final.raw];
  return [...sep.path, Buffer.from(encodePathIntFor(sep.final.key))];
}

function cmpVerifierBoundVsSlot(sep: VerifierIndexSeparator, slot: VerifierSlot): number | null {
  if (slot.unkeyedData) return null;
  if (sep.final.kind === 'node') {
    if (sep.final.tag !== 0x01 && sep.final.tag !== 0xff) return null;
    const prefixLen = Math.min(sep.path.length, slot.key.length);
    for (let i = 0; i < prefixLen; i++) {
      const c = cmpVerifierSeg(sep.path[i], slot.key[i]);
      if (c !== 0) return c;
    }
    if (sep.final.tag === 0x01) {
      if (slot.key.length < sep.path.length) return 1;
      if (slot.key.length === sep.path.length && slot.isBeginH) return 0;
      return -1;
    }
    return 1;
  }
  return cmpVerifierKey(verifierSepKey(sep), slot.key);
}

function scanExactLeafTokens(
  p: Uint8Array,
  used: number,
  allowFinalChainClose = false,
): VerifierScannedLeaf | null {
  if (used < 0 || used > p.length) return null;
  if (used < p.length) {
    if (p[used] !== 0x00) return null;
    if (used + 1 < p.length && p[used + 1] !== 0x00) return null;
  }
  const ends: number[] = [];
  const { chunks, error } = decodePayload(p, ends);
  if (error) return null;

  const tokens: VerifierLeafToken[] = [];
  const stack: Buffer[] = [];
  let hasTerminalDepthZeroClose = false;
  let cursor = 0;

  for (let k = 0; k < chunks.length; k++) {
    const c = chunks[k];
    const chunkEnd = ends[k];
    if (chunkEnd > used) return null;

    if (c.type === 'pop' && chunkEnd === cursor) {
      if (tokens.length === 0 || stack.length === 0) return null;
      const prev = tokens[tokens.length - 1];
      if (prev.kind === 'pop' || prev.kind === 'beginH' || prev.kind === 'noop88') return null;
      prev.combinedPop = true;
      stack.pop();
      tokens.push({
        kind: 'pop',
        start: cursor,
        end: cursor,
        rawOp: -1,
        combinedPop: false,
        standalone: false,
        path: stack.slice(),
        depthBefore: stack.length + 1,
        depthAfter: stack.length,
      });
      continue;
    }

    while (cursor < chunkEnd && (p[cursor] === 0x80 || p[cursor] === 0x88)) {
      tokens.push({
        kind: p[cursor] === 0x80 ? 'beginH' : 'noop88',
        start: cursor,
        end: cursor + 1,
        rawOp: p[cursor],
        combinedPop: false,
        path: stack.slice(),
        depthBefore: stack.length,
      });
      cursor++;
    }
    if (cursor >= chunkEnd) return null;

    const opStart = cursor;
    const rawOp = p[opStart];
    const opBase = (rawOp & 0xc0) === 0xc0 ? rawOp & 0x3f : rawOp;

    if (c.type === 'push') {
      const keyBuf = Buffer.from(c.key);
      tokens.push({
        kind: 'push',
        start: opStart,
        end: chunkEnd,
        rawOp,
        combinedPop: false,
        path: stack.slice(),
        depthBefore: stack.length,
        pushKey: keyBuf,
      });
      stack.push(keyBuf);
    } else if (c.type === 'pop') {
      if ((rawOp !== 0x40 && rawOp !== 0x3d) || chunkEnd !== opStart + 1) return null;
      if (stack.length === 0) {
        const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : undefined;
        if (
          allowFinalChainClose &&
          rawOp === 0x40 &&
          chunkEnd === used &&
          k === chunks.length - 1 &&
          prevTok !== undefined &&
          prevTok.kind === 'pop' &&
          prevTok.depthAfter === 0
        ) {
          hasTerminalDepthZeroClose = true;
          cursor = chunkEnd;
          continue;
        }
        return null;
      }
      stack.pop();
      tokens.push({
        kind: 'pop',
        start: opStart,
        end: chunkEnd,
        rawOp,
        combinedPop: false,
        standalone: true,
        path: stack.slice(),
        depthBefore: stack.length + 1,
        depthAfter: stack.length,
      });
    } else if (c.type === 'kv') {
      const isNodeTagKv = opBase === 0x1b && opStart + 1 < chunkEnd && p[opStart + 1] === 0x00;
      const rawKey = c.wide ? Buffer.from(p.subarray(opStart + 1, opStart + 3)) : Buffer.of(c.key);
      tokens.push({
        kind: 'kv',
        start: opStart,
        end: chunkEnd,
        rawOp,
        combinedPop: false,
        path: stack.slice(),
        depthBefore: stack.length,
        kvKey: c.key,
        wide: c.wide,
        rawKey,
        data: Buffer.from(c.data),
        isNodeTagKv,
      });
    } else if (c.type === 'segment') {
      let rawKey: Buffer | undefined;
      if (c.wide) {
        if (opBase === 0x0f && opStart + 3 <= chunkEnd) {
          rawKey = Buffer.from(p.subarray(opStart + 1, opStart + 3));
        } else if ((opBase === 0x16 || opBase === 0x17) && opStart + 4 <= chunkEnd) {
          rawKey = Buffer.from(p.subarray(opStart + 1, opStart + 4));
        }
      }
      tokens.push({
        kind: 'segment',
        start: opStart,
        end: chunkEnd,
        rawOp,
        combinedPop: false,
        path: stack.slice(),
        depthBefore: stack.length,
        segIndex: c.index,
        wide: c.wide,
        rawKey,
        data: Buffer.from(c.data),
      });
    } else if (c.type === 'kvlong') {
      tokens.push({
        kind: 'kvlong',
        start: opStart,
        end: chunkEnd,
        rawOp,
        combinedPop: false,
        path: stack.slice(),
        depthBefore: stack.length,
        longKey: Buffer.from(c.key),
        data: Buffer.from(c.data),
      });
    } else {
      tokens.push({
        kind: 'data',
        start: opStart,
        end: chunkEnd,
        rawOp,
        combinedPop: false,
        path: stack.slice(),
        depthBefore: stack.length,
        data: Buffer.from(c.data),
      });
    }
    cursor = chunkEnd;
  }

  while (cursor < used && (p[cursor] === 0x80 || p[cursor] === 0x88)) {
    tokens.push({
      kind: p[cursor] === 0x80 ? 'beginH' : 'noop88',
      start: cursor,
      end: cursor + 1,
      rawOp: p[cursor],
      combinedPop: false,
      path: stack.slice(),
      depthBefore: stack.length,
    });
    cursor++;
  }
  if (cursor !== used) return null;

  return { tokens, endStack: stack, hasTerminalDepthZeroClose };
}

function cmpVerifierSepPair(a: VerifierIndexSeparator, b: VerifierIndexSeparator): number | null {
  if (a.final.kind === 'node' && a.final.tag !== 0x01 && a.final.tag !== 0xff) return null;
  if (b.final.kind === 'node' && b.final.tag !== 0x01 && b.final.tag !== 0xff) return null;
  const ka = verifierSepKey(a);
  const kb = verifierSepKey(b);
  const prefixLen = Math.min(ka.length, kb.length);
  for (let i = 0; i < prefixLen; i++) {
    const c = cmpVerifierSeg(ka[i], kb[i]);
    if (c !== 0) return c;
  }
  if (ka.length !== kb.length) {
    if (a.final.kind === 'node' && a.final.tag === 0xff && ka.length < kb.length) return 1;
    if (b.final.kind === 'node' && b.final.tag === 0xff && kb.length < ka.length) return -1;
    return Math.sign(ka.length - kb.length);
  }
  const rank = (f: VerifierIndexFinal): number => {
    if (f.kind === 'node' && f.tag === 0x01) return -1;
    if (f.kind === 'node' && f.tag === 0xff) return 1;
    return 0;
  };
  return Math.sign(rank(a.final) - rank(b.final));
}

function decodeVerifierIndexPage(p: Uint8Array): VerifierIndexSeparator[] | null {
  const ends: number[] = [];
  const { chunks, error } = decodePayload(p, ends);
  if (error) return null;
  const st: { seg: Buffer; light: boolean }[] = [];
  const out: VerifierIndexSeparator[] = [];
  let prev = 0;
  for (let k = 0; k < chunks.length; k++) {
    const c = chunks[k];
    let o = prev;
    prev = ends[k];
    while (o < prev && (p[o] === 0x80 || p[o] === 0x88)) o++;
    if (o >= prev) return null;
    const flag = (p[o] & 0xc0) === 0xc0;
    if (c.type === 'push') {
      st.push({ seg: Buffer.from(c.key), light: flag });
      if (flag) {
        if (k + 1 >= chunks.length || chunks[k + 1].type !== 'pop' || ends[k + 1] !== ends[k]) return null;
        k++;
        prev = ends[k];
      }
      continue;
    }
    if (c.type === 'pop') {
      while (st.length > 0 && st[st.length - 1].light) st.pop();
      if (st.length === 0) return null;
      st.pop();
      continue;
    }
    if ((c.type === 'kv' || c.type === 'kvlong') && c.data.length === 4) {
      const child = Buffer.from(c.data).readUInt32BE(0);
      let final: VerifierIndexFinal;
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
      if (flag) {
        if (k + 1 >= chunks.length || chunks[k + 1].type !== 'pop' || ends[k + 1] !== ends[k]) return null;
        const hadStack = st.length > 0;
        const allLight = hadStack && st.every((x) => x.light);
        const isFinalEntry = k + 2 === chunks.length;
        k++;
        prev = ends[k];
        while (st.length > 0 && st[st.length - 1].light) st.pop();
        if (st.length > 0) {
          st.pop();
        } else if (!(allLight && isFinalEntry)) {
          return null;
        }
      }
      continue;
    }
    return null;
  }
  return out.length > 0 ? out : null;
}

function traverseVerifierTree(
  source: Buffer,
  blockCount: number,
  expectedLeaves: readonly number[],
): Map<number, VerifierAncestorStep[]> | null {
  const rootHdr = readHeader(source, 1);
  if (rootHdr.level < 1 || rootHdr.prev !== 0 || rootHdr.next !== blockCount) return null;

  const visited = new Set<number>([1]);
  const leafOrder: number[] = [];
  const ancestorsByLeaf = new Map<number, VerifierAncestorStep[]>();
  const pagesByLevel = new Map<number, number[]>();

  const walk = (page: number, level: number, steps: VerifierAncestorStep[]): boolean => {
    const seps = decodeVerifierIndexPage(payload(source, page));
    if (!seps || seps.length === 0) return false;
    for (let i = 0; i < seps.length; i++) {
      if (i > 0) {
        const ord = cmpVerifierSepPair(seps[i - 1], seps[i]);
        if (ord === null || ord >= 0) return false;
      }
      const child = seps[i].child;
      if (!Number.isSafeInteger(child) || child < 2 || child > blockCount || visited.has(child)) {
        return false;
      }
      visited.add(child);
      const ch = readHeader(source, child);
      if (ch.level !== level - 1) return false;
      let list = pagesByLevel.get(level - 1);
      if (!list) {
        list = [];
        pagesByLevel.set(level - 1, list);
      }
      list.push(child);
      const nextSteps: VerifierAncestorStep[] = [...steps, { page, seps, index: i }];
      if (ch.level === 0) {
        leafOrder.push(child);
        ancestorsByLeaf.set(child, nextSteps);
      } else if (!walk(child, ch.level, nextSteps)) {
        return false;
      }
    }
    return true;
  };

  if (!walk(1, rootHdr.level, [])) return null;
  if (!sameNumbers(leafOrder, expectedLeaves)) return null;

  for (const pages of pagesByLevel.values()) {
    for (let i = 0; i < pages.length; i++) {
      const hdr = readHeader(source, pages[i]);
      const wantPrev = i === 0 ? 0 : pages[i - 1];
      const wantNext = i + 1 === pages.length ? 0 : pages[i + 1];
      if (hdr.prev !== wantPrev || hdr.next !== wantNext) return null;
    }
  }
  return ancestorsByLeaf;
}

function extractVerifierSlots(tokens: readonly VerifierLeafToken[]): VerifierSlot[] | null {
  const slots: VerifierSlot[] = [];
  for (const tok of tokens) {
    if (tok.kind === 'beginH') {
      if (tok.path.length === 0) return null;
      slots.push({ key: tok.path, isBeginH: true, start: tok.start, end: tok.end, unkeyedData: false });
    } else if (tok.kind === 'kv') {
      if (tok.isNodeTagKv) return null;
      const seg = tok.wide ? tok.rawKey : Buffer.from(encodePathIntFor(tok.kvKey));
      slots.push({ key: [...tok.path, seg], isBeginH: false, start: tok.start, end: tok.end, unkeyedData: false });
    } else if (tok.kind === 'kvlong') {
      slots.push({ key: [...tok.path, tok.longKey], isBeginH: false, start: tok.start, end: tok.end, unkeyedData: false });
    } else if (tok.kind === 'segment') {
      const seg = tok.rawKey ?? Buffer.from(encodePathIntFor(tok.segIndex));
      slots.push({ key: [...tok.path, seg], isBeginH: false, start: tok.start, end: tok.end, unkeyedData: false });
    } else if (tok.kind === 'data') {
      if (tok.path.length === 0) return null;
      slots.push({ key: tok.path, isBeginH: false, start: tok.start, end: tok.end, unkeyedData: true });
    }
  }
  return slots;
}

function verifierLowerBounds(steps: readonly VerifierAncestorStep[]): VerifierBoundRef[] {
  const out: VerifierBoundRef[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.index > 0) out.push({ page: s.page, index: s.index, sep: s.seps[s.index] });
  }
  return out;
}

function verifierUpperBounds(steps: readonly VerifierAncestorStep[]): VerifierBoundRef[] {
  const out: VerifierBoundRef[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.index + 1 < s.seps.length) out.push({ page: s.page, index: s.index + 1, sep: s.seps[s.index + 1] });
  }
  return out;
}

function checkVerifierSlotBounds(
  slot: VerifierSlot,
  lowers: readonly VerifierBoundRef[],
  uppers: readonly VerifierBoundRef[],
): string | undefined {
  for (const lb of lowers) {
    const c = cmpVerifierBoundVsSlot(lb.sep, slot);
    if (c === null) return 'spanning-ambiguous-tree-shape';
    if (c > 0) return 'spanning-separator-bound-violation';
  }
  for (const ub of uppers) {
    const c = cmpVerifierBoundVsSlot(ub.sep, slot);
    if (c === null) return 'spanning-ambiguous-tree-shape';
    if (c <= 0) return 'spanning-separator-bound-violation';
  }
  return undefined;
}

function checkVerifierSlotsOrderedAndBounded(
  slots: readonly VerifierSlot[],
  lowers: readonly VerifierBoundRef[],
  uppers: readonly VerifierBoundRef[],
): string | undefined {
  if (slots.length === 0) return 'spanning-empty-surviving-leaf';
  for (let i = 0; i < slots.length; i++) {
    const err = checkVerifierSlotBounds(slots[i], lowers, uppers);
    if (err) return err;
    if (i > 0) {
      const ord = cmpVerifierSlots(slots[i - 1], slots[i]);
      if (ord === null || ord >= 0) return 'spanning-slot-order-violation';
    }
  }
  return undefined;
}

function extractLeadingPushesAndFirst(tokens: readonly VerifierLeafToken[]): {
  readonly pushes: Buffer[];
  readonly firstNonPush?: VerifierLeafToken;
} {
  const pushes: Buffer[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.kind !== 'push' || t.combinedPop) break;
    if (i === 0 ? t.start !== 0 : t.start !== tokens[i - 1].end) break;
    pushes.push(t.pushKey);
    i++;
  }
  return { pushes, firstNonPush: i < tokens.length ? tokens[i] : undefined };
}

function checkVerifierNeighborSeam(
  prevEndStack: readonly Buffer[],
  prevLastSlot: VerifierSlot,
  nextTokens: readonly VerifierLeafToken[],
  nextFirstSlot: VerifierSlot,
  targetPrefix: readonly Buffer[],
): string | undefined {
  const ord = cmpVerifierSlots(prevLastSlot, nextFirstSlot);
  if (ord === null || ord >= 0) return 'spanning-neighbor-continuation-mismatch';
  const lead = extractLeadingPushesAndFirst(nextTokens);
  const first = lead.firstNonPush;
  if (!first || lead.pushes.length === 0) {
    return 'spanning-neighbor-continuation-mismatch';
  }

  if (isVerifierValueToken(first)) {
    if (prevEndStack.length === 0) return 'spanning-neighbor-continuation-mismatch';
    if (prevEndStack.length >= 2 && samePath(prevEndStack.slice(0, 2), targetPrefix) && prevEndStack.length < 3) {
      return 'spanning-neighbor-continuation-mismatch';
    }
    if (!samePath(lead.pushes, prevEndStack)) return 'spanning-neighbor-continuation-mismatch';
    if (nextFirstSlot.isBeginH || first.start !== nextFirstSlot.start) {
      return 'spanning-neighbor-continuation-mismatch';
    }
    if (
      nextFirstSlot.key.length < prevEndStack.length ||
      !samePath(nextFirstSlot.key.slice(0, prevEndStack.length), prevEndStack)
    ) {
      return 'spanning-neighbor-continuation-mismatch';
    }
    if (
      prevLastSlot.key.length < prevEndStack.length ||
      !samePath(prevLastSlot.key.slice(0, prevEndStack.length), prevEndStack)
    ) {
      return 'spanning-neighbor-continuation-mismatch';
    }
    return undefined;
  }

  if (first.kind === 'beginH') {
    if (
      !nextFirstSlot.isBeginH ||
      nextFirstSlot.start !== first.start ||
      !samePath(nextFirstSlot.key, lead.pushes)
    ) {
      return 'spanning-neighbor-continuation-mismatch';
    }
    if (prevEndStack.length >= 3 && samePath(prevEndStack.slice(0, 2), targetPrefix)) {
      return 'spanning-neighbor-continuation-mismatch';
    }
    if (prevEndStack.length > 0 && samePath(lead.pushes, prevEndStack)) {
      return 'spanning-neighbor-continuation-mismatch';
    }
    if (
      prevEndStack.length > lead.pushes.length &&
      samePath(prevEndStack.slice(0, lead.pushes.length), lead.pushes)
    ) {
      return 'spanning-neighbor-continuation-mismatch';
    }
    if (
      prevLastSlot.key.length >= lead.pushes.length &&
      samePath(prevLastSlot.key.slice(0, lead.pushes.length), lead.pushes)
    ) {
      return 'spanning-neighbor-continuation-mismatch';
    }
    return undefined;
  }

  return 'spanning-neighbor-continuation-mismatch';
}

function classifySourceTwoLeafRecordSpan(
  source: Buffer,
  sourceLeaves: readonly number[],
  blockCount: number,
  tableId: number,
  recordId: number,
  expectedModId: number,
  tableFieldIds: ReadonlySet<number>,
  targetSourceBlocks: ReadonlySet<number>,
  targetSourceChunkCount: number,
): { readonly ok: true; readonly plan: ExpectedTwoLeafDeletePlan } | { readonly ok: false; readonly code: string } {
  const ancestorsByLeaf = traverseVerifierTree(source, blockCount, sourceLeaves);
  if (!ancestorsByLeaf) return { ok: false, code: 'spanning-source-tree-invalid' };

  const tableSeg = Buffer.from(encodePathIntFor(tableId));
  const sectionSeg = Buffer.of(5);
  const ridSeg = Buffer.from(encodePathIntFor(recordId));
  const targetPrefix = [tableSeg, sectionSeg];
  const targetPath = [tableSeg, sectionSeg, ridSeg];

  const scannedByBlock = new Map<number, { readonly used: number; readonly scanned: VerifierScannedLeaf }>();
  const targetPushes: {
    readonly block: number;
    readonly leafIdx: number;
    readonly tokIdx: number;
    readonly tok: Extract<VerifierLeafToken, { kind: 'push' }>;
  }[] = [];
  const targetValueBlocks = new Set<number>();

  for (let li = 0; li < sourceLeaves.length; li++) {
    const block = sourceLeaves[li];
    const p = payload(source, block);
    let used: number;
    try {
      used = usedLength(p);
    } catch {
      return { ok: false, code: 'source-block-invalid' };
    }
    const scanned = scanExactLeafTokens(p, used, li === sourceLeaves.length - 1);
    if (!scanned) return { ok: false, code: 'source-block-invalid' };
    scannedByBlock.set(block, { used, scanned });

    for (let ti = 0; ti < scanned.tokens.length; ti++) {
      const tok = scanned.tokens[ti];
      if (tok.kind === 'push' && tok.depthBefore === 2) {
        if (
          pathValue(tok.path[0]) === tableId &&
          pathValue(tok.path[1]) === 5 &&
          pathInt(tok.pushKey) === recordId
        ) {
          targetPushes.push({ block, leafIdx: li, tokIdx: ti, tok });
        }
      } else if (isVerifierValueToken(tok) && tok.path.length >= 3) {
        if (
          pathValue(tok.path[0]) === tableId &&
          pathValue(tok.path[1]) === 5 &&
          pathInt(tok.path[2]) === recordId
        ) {
          targetValueBlocks.add(block);
        }
      }
    }
  }

  if (targetPushes.length !== 2) {
    return { ok: false, code: 'record-spans-leaves-not-supported' };
  }
  const leftRef = targetPushes[0];
  const rightRef = targetPushes[1];
  const leftBlock = leftRef.block;
  const rightBlock = rightRef.block;
  if (
    leftBlock === rightBlock ||
    rightRef.leafIdx !== leftRef.leafIdx + 1 ||
    !targetSourceBlocks.has(leftBlock) ||
    !targetSourceBlocks.has(rightBlock)
  ) {
    return { ok: false, code: 'record-spans-leaves-not-supported' };
  }
  for (const b of targetValueBlocks) {
    if (b !== leftBlock && b !== rightBlock) {
      return { ok: false, code: 'spanning-unexpected-target-chunks' };
    }
  }

  const leftHeader = readHeader(source, leftBlock);
  const rightHeader = readHeader(source, rightBlock);
  if (
    leftHeader.level !== 0 ||
    rightHeader.level !== 0 ||
    leftHeader.next !== rightBlock ||
    rightHeader.prev !== leftBlock
  ) {
    return { ok: false, code: 'spanning-non-reciprocal-continuation' };
  }

  const leftInfo = scannedByBlock.get(leftBlock)!;
  const rightInfo = scannedByBlock.get(rightBlock)!;
  if (leftInfo.scanned.hasTerminalDepthZeroClose || rightInfo.scanned.hasTerminalDepthZeroClose) {
    return { ok: false, code: 'source-block-invalid' };
  }
  const leftTokens = leftInfo.scanned.tokens;
  const rightTokens = rightInfo.scanned.tokens;

  if (!samePath(leftRef.tok.path, targetPrefix) || !isCanonicalVerifierPush(leftRef.tok, ridSeg)) {
    return { ok: false, code: 'spanning-malformed-left-seam' };
  }
  if (leftRef.tokIdx === 0 || leftRef.tok.start === 0) {
    return { ok: false, code: 'spanning-missing-earlier-sibling' };
  }
  const prevTok = leftTokens[leftRef.tokIdx - 1];
  if (prevTok.kind !== 'pop' || prevTok.depthAfter !== 2 || prevTok.end !== leftRef.tok.start) {
    return { ok: false, code: 'spanning-missing-earlier-sibling' };
  }
  for (let i = 0; i < leftRef.tokIdx; i++) {
    const t = leftTokens[i];
    if (isVerifierValueToken(t) && t.path.length >= 3) {
      if (pathValue(t.path[0]) === tableId && pathValue(t.path[1]) === 5 && pathInt(t.path[2]) === recordId) {
        return { ok: false, code: 'spanning-unexpected-target-chunks' };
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
    if (isVerifierValueToken(t)) earlierHasValue = true;
  }
  if (earlierPushIdx < 0 || !earlierHasValue) {
    return { ok: false, code: 'spanning-missing-earlier-sibling' };
  }
  const earlierPush = leftTokens[earlierPushIdx];
  if (earlierPush.kind !== 'push' || !samePath(earlierPush.path, targetPrefix)) {
    return { ok: false, code: 'spanning-missing-earlier-sibling' };
  }
  const earlierRid = decodeCanonicalRid(earlierPush.pushKey);
  if (earlierRid === undefined || earlierRid <= 0 || earlierRid >= recordId) {
    return { ok: false, code: 'spanning-missing-earlier-sibling' };
  }

  if (leftRef.tokIdx + 1 >= leftTokens.length) {
    return { ok: false, code: 'spanning-malformed-beginh' };
  }
  const leftBeginH = leftTokens[leftRef.tokIdx + 1];
  if (
    leftBeginH.kind !== 'beginH' ||
    leftBeginH.start !== leftRef.tok.end ||
    !samePath(leftBeginH.path, targetPath)
  ) {
    return { ok: false, code: 'spanning-malformed-beginh' };
  }

  const leftKvs: Extract<VerifierLeafToken, { kind: 'kv' }>[] = [];
  for (let i = leftRef.tokIdx + 2; i < leftTokens.length; i++) {
    const t = leftTokens[i];
    if (t.kind === 'beginH' || t.kind === 'noop88') return { ok: false, code: 'spanning-malformed-beginh' };
    if (t.kind === 'pop') return { ok: false, code: 'spanning-malformed-left-seam' };
    if (t.kind !== 'kv' || t.wide || t.isNodeTagKv || t.combinedPop || (t.rawOp & 0x08) !== 0) {
      return { ok: false, code: 'spanning-unsupported-record-chunk' };
    }
    if (!samePath(t.path, targetPath)) return { ok: false, code: 'spanning-malformed-left-seam' };
    leftKvs.push(t);
  }
  if (leftKvs.length === 0 || !samePath(leftInfo.scanned.endStack, targetPath)) {
    return { ok: false, code: 'spanning-malformed-left-seam' };
  }

  if (rightRef.tokIdx !== 2 || rightTokens.length < 5) {
    return { ok: false, code: 'spanning-malformed-continuation-prefix' };
  }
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
    !isCanonicalVerifierPush(r0, tableSeg) ||
    !isCanonicalVerifierPush(r1, sectionSeg) ||
    !isCanonicalVerifierPush(r2, ridSeg)
  ) {
    return { ok: false, code: 'spanning-malformed-continuation-prefix' };
  }

  const rightKvs: Extract<VerifierLeafToken, { kind: 'kv' }>[] = [];
  let rightCloseIdx = -1;
  for (let i = 3; i < rightTokens.length; i++) {
    const t = rightTokens[i];
    if (t.kind === 'beginH' || t.kind === 'noop88') return { ok: false, code: 'spanning-malformed-beginh' };
    if (t.kind === 'pop') {
      if (!t.standalone || t.depthAfter !== 2) return { ok: false, code: 'spanning-unclosed-right-continuation' };
      rightCloseIdx = i;
      break;
    }
    if (t.kind !== 'kv' || t.wide || t.isNodeTagKv || (t.rawOp & 0x08) !== 0) {
      return { ok: false, code: 'spanning-unsupported-record-chunk' };
    }
    if (!samePath(t.path, targetPath)) return { ok: false, code: 'spanning-malformed-continuation-prefix' };
    rightKvs.push(t);
    if (t.combinedPop) {
      if (i + 1 >= rightTokens.length) return { ok: false, code: 'spanning-unclosed-right-continuation' };
      const imp = rightTokens[i + 1];
      if (imp.kind !== 'pop' || imp.standalone || imp.depthAfter !== 2) {
        return { ok: false, code: 'spanning-unclosed-right-continuation' };
      }
      rightCloseIdx = i + 1;
      break;
    }
  }
  if (rightCloseIdx < 0 || rightKvs.length === 0) {
    return { ok: false, code: 'spanning-unclosed-right-continuation' };
  }

  const leftCutFrom = leftRef.tok.start;
  const rightCutFrom = r2.start;
  const rightCutTo = rightTokens[rightCloseIdx].end;

  if (rightCloseIdx + 2 >= rightTokens.length || rightCutTo >= rightInfo.used) {
    return { ok: false, code: 'spanning-missing-next-sibling' };
  }
  const nextPush = rightTokens[rightCloseIdx + 1];
  if (
    nextPush.kind !== 'push' ||
    nextPush.combinedPop ||
    nextPush.depthBefore !== 2 ||
    nextPush.start !== rightCutTo ||
    !samePath(nextPush.path, targetPrefix)
  ) {
    return { ok: false, code: 'spanning-missing-next-sibling' };
  }
  const nextRid = decodeCanonicalRid(nextPush.pushKey);
  if (nextRid === undefined || nextRid <= recordId || !isCanonicalVerifierPush(nextPush, encodePathIntFor(nextRid))) {
    return { ok: false, code: 'spanning-missing-next-sibling' };
  }
  const nextRecordPath = [tableSeg, sectionSeg, nextPush.pushKey];
  const nextBeginH = rightTokens[rightCloseIdx + 2];
  if (
    nextBeginH.kind !== 'beginH' ||
    nextBeginH.start !== nextPush.end ||
    !samePath(nextBeginH.path, nextRecordPath)
  ) {
    return { ok: false, code: 'spanning-next-sibling-missing-beginh' };
  }
  let nextHasValue = false;
  for (let i = rightCloseIdx + 3; i < rightTokens.length; i++) {
    const t = rightTokens[i];
    if (t.kind === 'pop' && t.depthAfter <= 2) break;
    if (t.kind === 'push' && t.depthBefore <= 2) break;
    if (isVerifierValueToken(t) && t.path.length >= 3 && samePath(t.path.slice(0, 3), nextRecordPath)) {
      nextHasValue = true;
      break;
    }
  }
  if (!nextHasValue) return { ok: false, code: 'spanning-missing-next-sibling' };

  for (let i = rightCloseIdx + 1; i < rightTokens.length; i++) {
    const t = rightTokens[i];
    if (isVerifierValueToken(t) && t.path.length >= 3) {
      if (pathValue(t.path[0]) === tableId && pathValue(t.path[1]) === 5 && pathInt(t.path[2]) === recordId) {
        return { ok: false, code: 'spanning-unexpected-target-chunks' };
      }
    }
  }

  const allTargetKvs = [...leftKvs, ...rightKvs];
  if (allTargetKvs.length !== targetSourceChunkCount) {
    return { ok: false, code: 'spanning-unexpected-target-chunks' };
  }
  const fieldKvs: { readonly key: number; readonly data: Buffer }[] = [];
  const metaKvs: Extract<VerifierLeafToken, { kind: 'kv' }>[] = [];
  let prevKey = -1;
  for (const kv of allTargetKvs) {
    if (kv.kvKey <= prevKey) return { ok: false, code: 'spanning-invalid-field-order' };
    prevKey = kv.kvKey;
    if (kv.kvKey === RECORD_META_KEY) {
      metaKvs.push(kv);
    } else {
      if (kv.kvKey >= RECORD_META_KEY || !tableFieldIds.has(kv.kvKey)) {
        return { ok: false, code: 'spanning-invalid-field-order' };
      }
      fieldKvs.push({ key: kv.kvKey, data: kv.data });
    }
  }
  if (fieldKvs.length === 0) return { ok: false, code: 'spanning-invalid-field-order' };
  if (metaKvs.length > 1) return { ok: false, code: 'malformed-source-record-version' };
  let rawModId = 0;
  if (metaKvs.length === 1) {
    try {
      rawModId = decodeSerialKey(metaKvs[0].data);
    } catch {
      return { ok: false, code: 'malformed-source-record-version' };
    }
    if (!Number.isSafeInteger(rawModId) || rawModId < 0) {
      return { ok: false, code: 'malformed-source-record-version' };
    }
  }
  if (rawModId !== expectedModId) {
    return { ok: false, code: 'record-version-mismatch' };
  }

  const leftPayload = payload(source, leftBlock);
  const rightPayload = payload(source, rightBlock);
  const expectedLeftUsed = leftCutFrom;
  const expectedRightUsed = rightCutFrom + (rightInfo.used - rightCutTo);
  if (
    expectedLeftUsed <= 0 ||
    expectedLeftUsed > PAYLOAD_SIZE - 2 ||
    expectedRightUsed <= 0 ||
    expectedRightUsed > PAYLOAD_SIZE - 2
  ) {
    return { ok: false, code: 'spanning-projected-leaf-invalid' };
  }

  const expectedLeftPayload = Buffer.alloc(PAYLOAD_SIZE);
  leftPayload.subarray(0, leftCutFrom).copy(expectedLeftPayload, 0);

  const expectedRightPayload = Buffer.alloc(PAYLOAD_SIZE);
  rightPayload.subarray(0, rightCutFrom).copy(expectedRightPayload, 0);
  rightPayload.subarray(rightCutTo, rightInfo.used).copy(expectedRightPayload, rightCutFrom);

  let projLeftUsed: number;
  let projRightUsed: number;
  try {
    projLeftUsed = usedLength(expectedLeftPayload);
    projRightUsed = usedLength(expectedRightPayload);
  } catch {
    return { ok: false, code: 'spanning-projected-leaf-invalid' };
  }
  if (projLeftUsed !== expectedLeftUsed || projRightUsed !== expectedRightUsed) {
    return { ok: false, code: 'spanning-projected-leaf-invalid' };
  }

  const projLeftScan = scanExactLeafTokens(expectedLeftPayload, projLeftUsed);
  const projRightScan = scanExactLeafTokens(expectedRightPayload, projRightUsed);
  if (!projLeftScan || !projRightScan) {
    return { ok: false, code: 'spanning-projected-leaf-invalid' };
  }
  if (!projLeftScan.tokens.some(isVerifierValueToken) || !projRightScan.tokens.some(isVerifierValueToken)) {
    return { ok: false, code: 'spanning-empty-surviving-leaf' };
  }
  if (!samePath(projLeftScan.endStack, targetPrefix) || !samePath(projRightScan.endStack, rightInfo.scanned.endStack)) {
    return { ok: false, code: 'spanning-projected-leaf-invalid' };
  }

  const projRightLead = extractLeadingPushesAndFirst(projRightScan.tokens);
  if (
    projRightLead.pushes.length !== 3 ||
    !samePath(projRightLead.pushes, [tableSeg, sectionSeg, nextPush.pushKey]) ||
    projRightLead.firstNonPush?.kind !== 'beginH'
  ) {
    return { ok: false, code: 'spanning-projected-leaf-invalid' };
  }

  const origLeftSlots = extractVerifierSlots(leftTokens);
  const origRightSlots = extractVerifierSlots(rightTokens);
  const projLeftSlots = extractVerifierSlots(projLeftScan.tokens);
  const projRightSlots = extractVerifierSlots(projRightScan.tokens);
  if (!origLeftSlots || !origRightSlots || !projLeftSlots || !projRightSlots) {
    return { ok: false, code: 'spanning-ambiguous-tree-shape' };
  }

  const leftSteps = ancestorsByLeaf.get(leftBlock);
  const rightSteps = ancestorsByLeaf.get(rightBlock);
  if (!leftSteps || !rightSteps) return { ok: false, code: 'spanning-source-tree-invalid' };

  const leftLowers = verifierLowerBounds(leftSteps);
  const leftUppers = verifierUpperBounds(leftSteps);
  const rightLowers = verifierLowerBounds(rightSteps);
  const rightUppers = verifierUpperBounds(rightSteps);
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
    return { ok: false, code: 'spanning-ambiguous-tree-shape' };
  }

  const origLeftErr = checkVerifierSlotsOrderedAndBounded(origLeftSlots, leftLowers, leftUppers);
  if (origLeftErr) return { ok: false, code: origLeftErr };
  const origRightErr = checkVerifierSlotsOrderedAndBounded(origRightSlots, rightLowers, rightUppers);
  if (origRightErr) return { ok: false, code: origRightErr };
  const projLeftErr = checkVerifierSlotsOrderedAndBounded(projLeftSlots, leftLowers, leftUppers);
  if (projLeftErr) return { ok: false, code: projLeftErr };
  const projRightErr = checkVerifierSlotsOrderedAndBounded(projRightSlots, rightLowers, rightUppers);
  if (projRightErr) return { ok: false, code: projRightErr };

  if (leftHeader.prev !== 0) {
    const prevBlock = leftHeader.prev;
    const prevHeader = readHeader(source, prevBlock);
    if (prevHeader.level !== 0 || prevHeader.next !== leftBlock) {
      return { ok: false, code: 'spanning-neighbor-continuation-mismatch' };
    }
    const prevInfo = scannedByBlock.get(prevBlock);
    if (!prevInfo) return { ok: false, code: 'leaf-chain-invalid' };
    const prevSlots = extractVerifierSlots(prevInfo.scanned.tokens);
    if (!prevSlots || prevSlots.length === 0) return { ok: false, code: 'spanning-ambiguous-tree-shape' };
    const prevLast = prevSlots[prevSlots.length - 1];
    const prevSteps = ancestorsByLeaf.get(prevBlock);
    if (!prevSteps) return { ok: false, code: 'spanning-source-tree-invalid' };
    const prevLowers = verifierLowerBounds(prevSteps);
    const prevUppers = verifierUpperBounds(prevSteps);
    const prevNearestUpper = prevUppers[0] ?? null;
    if (
      !leftNearestLower ||
      !prevNearestUpper ||
      prevNearestUpper.page !== leftNearestLower.page ||
      prevNearestUpper.index !== leftNearestLower.index
    ) {
      return { ok: false, code: 'spanning-ambiguous-tree-shape' };
    }
    const prevLastErr = checkVerifierSlotBounds(prevLast, prevLowers, prevUppers);
    if (prevLastErr) return { ok: false, code: prevLastErr };
    const inSeamErr = checkVerifierNeighborSeam(
      prevInfo.scanned.endStack,
      prevLast,
      projLeftScan.tokens,
      projLeftSlots[0],
      targetPrefix,
    );
    if (inSeamErr) return { ok: false, code: inSeamErr };
  } else {
    const projLeftLead = extractLeadingPushesAndFirst(projLeftScan.tokens);
    const first = projLeftLead.firstNonPush;
    if (
      projLeftLead.pushes.length === 0 ||
      !first ||
      first.kind !== 'beginH' ||
      !projLeftSlots[0].isBeginH ||
      projLeftSlots[0].start !== first.start ||
      !samePath(projLeftSlots[0].key, projLeftLead.pushes)
    ) {
      return { ok: false, code: 'spanning-neighbor-continuation-mismatch' };
    }
  }

  if (rightHeader.next !== 0) {
    const nextBlock = rightHeader.next;
    const nextHeader = readHeader(source, nextBlock);
    if (nextHeader.level !== 0 || nextHeader.prev !== rightBlock) {
      return { ok: false, code: 'spanning-neighbor-continuation-mismatch' };
    }
    const nextInfo = scannedByBlock.get(nextBlock);
    if (!nextInfo) return { ok: false, code: 'leaf-chain-invalid' };
    const nextSlots = extractVerifierSlots(nextInfo.scanned.tokens);
    if (!nextSlots || nextSlots.length === 0) return { ok: false, code: 'spanning-ambiguous-tree-shape' };
    const nextFirst = nextSlots[0];
    const nextSteps = ancestorsByLeaf.get(nextBlock);
    if (!nextSteps) return { ok: false, code: 'spanning-source-tree-invalid' };
    const nextLowers = verifierLowerBounds(nextSteps);
    const nextUppers = verifierUpperBounds(nextSteps);
    const nextNearestLower = nextLowers[0] ?? null;
    if (
      !rightNearestUpper ||
      !nextNearestLower ||
      nextNearestLower.page !== rightNearestUpper.page ||
      nextNearestLower.index !== rightNearestUpper.index
    ) {
      return { ok: false, code: 'spanning-ambiguous-tree-shape' };
    }
    const nextFirstErr = checkVerifierSlotBounds(nextFirst, nextLowers, nextUppers);
    if (nextFirstErr) return { ok: false, code: nextFirstErr };
    const outSeamErr = checkVerifierNeighborSeam(
      projRightScan.endStack,
      projRightSlots[projRightSlots.length - 1],
      nextInfo.scanned.tokens,
      nextFirst,
      targetPrefix,
    );
    if (outSeamErr) return { ok: false, code: outSeamErr };
  } else if (projRightScan.endStack.length >= 3 && samePath(projRightScan.endStack.slice(0, 2), targetPrefix)) {
    return { ok: false, code: 'spanning-neighbor-continuation-mismatch' };
  }

  return {
    ok: true,
    plan: {
      leftBlock,
      rightBlock,
      expectedLeftUsed,
      expectedRightUsed,
      expectedLeftPayload,
      expectedRightPayload,
      fieldKvs,
    },
  };
}

export function verifyDeleteCandidate(
  source: Buffer,
  candidate: Buffer,
  expected: { readonly tableId: number; readonly recordId: number; readonly recordModId: number },
): DeleteCandidateVerificationResult {
  try {
    if (utilTypes.isProxy(source) || !Buffer.isBuffer(source)) {
      return failResult('invalid-source-buffer');
    }
    if (utilTypes.isProxy(candidate) || !Buffer.isBuffer(candidate)) {
      return failResult('invalid-candidate-buffer');
    }
    if (utilTypes.isProxy(expected) || !expected || typeof expected !== 'object' || Array.isArray(expected)) {
      return failResult('invalid-expected-delete');
    }
    const tableId = readOwnDataNumber(expected, 'tableId');
    if (tableId === undefined || !Number.isSafeInteger(tableId) || tableId <= 0 || tableId >= MAX_PATH_INT) {
      return failResult('invalid-table-id');
    }
    const recordId = readOwnDataNumber(expected, 'recordId');
    if (recordId === undefined || !Number.isSafeInteger(recordId) || recordId <= 0 || recordId >= MAX_PATH_INT) {
      return failResult('invalid-record-id');
    }
    const recordModId = readOwnDataNumber(expected, 'recordModId');
    if (recordModId === undefined || !Number.isSafeInteger(recordModId) || recordModId < 0) {
      return failResult('invalid-expected-record-version');
    }

    if (source.length >= BLOCK_SIZE && encryptionInfo(bufferSource(source)).encrypted) {
      return failResult('encrypted-file-not-supported');
    }
    if (candidate.length >= BLOCK_SIZE && encryptionInfo(bufferSource(candidate)).encrypted) {
      return failResult('encrypted-file-not-supported');
    }

    try {
      assertPlainFmp12(source);
    } catch {
      return failResult('invalid-source-file');
    }
    try {
      assertPlainFmp12(candidate);
    } catch {
      return failResult('invalid-candidate-file');
    }

    if (source.length !== candidate.length) {
      return failResult('file-length-changed');
    }
    const nBefore = blockCountOf(source);
    const nAfter = blockCountOf(candidate);
    if (nBefore !== nAfter) {
      return failResult('block-count-changed');
    }
    if (nBefore < 2) {
      return failResult('unsupported-block-layout');
    }

    const tailOffset = (nBefore + 1) * BLOCK_SIZE;
    if (!source.subarray(tailOffset).equals(candidate.subarray(tailOffset))) {
      return failResult('file-tail-changed');
    }

    if (source[CLEAN_CLOSE_OFFSET] !== CLEAN_CLOSE_MARK) {
      return failResult('invalid-source-header');
    }
    if (candidate[CLEAN_CLOSE_OFFSET] !== CLEAN_CLOSE_MARK) {
      return failResult('clean-close-marker-missing');
    }
    const b0Before = source.subarray(0, BLOCK_SIZE);
    const b0After = candidate.subarray(0, BLOCK_SIZE);
    for (let j = 0; j < BLOCK_SIZE; j++) {
      if (b0Before[j] !== b0After[j] && (j < FILE_SCN_OFFSET || j >= FILE_SCN_OFFSET + 8)) {
        return failResult('block-0-changed-outside-scn');
      }
    }

    let oldMax: number;
    try {
      oldMax = Math.max(fileSeq(source), maxBlockSeq(source));
    } catch {
      return failResult('invalid-source-header');
    }
    let newFileSeq: number;
    let newMaxBlock: number;
    try {
      newFileSeq = fileSeq(candidate);
      newMaxBlock = maxBlockSeq(candidate);
    } catch {
      return failResult('invalid-candidate-header');
    }
    if (newFileSeq < newMaxBlock) {
      return failResult('file-scn-below-block-scn');
    }
    if (newFileSeq <= oldMax) {
      return failResult('file-scn-did-not-advance');
    }

    let sourceLeaves: number[];
    let candidateLeaves: number[];
    try {
      sourceLeaves = leafChain(source);
      candidateLeaves = leafChain(candidate);
    } catch {
      return failResult('leaf-chain-invalid');
    }
    if (!sameNumbers(sourceLeaves, candidateLeaves)) {
      return failResult('leaf-chain-changed');
    }

    for (let i = 1; i <= nBefore; i++) {
      try {
        if (readHeader(source, i).free !== computedFree(source, i)) {
          return failResult('source-block-invalid');
        }
      } catch {
        return failResult('source-block-invalid');
      }
    }

    if (checkTree(candidate).length > 0) {
      return failResult('candidate-tree-invalid');
    }

    let dbBefore: FmpDatabase;
    let dbAfter: FmpDatabase;
    let schemaBefore: FmpDatabase['schema'];
    let schemaAfter: FmpDatabase['schema'];
    try {
      dbBefore = new FmpDatabase(bufferSource(source));
      dbAfter = new FmpDatabase(bufferSource(candidate));
      schemaBefore = dbBefore.schema;
      schemaAfter = dbAfter.schema;
    } catch {
      return failResult('database-parse-failed');
    }

    if (schemaBefore.tables.length !== schemaAfter.tables.length) {
      return failResult('schema-tables-changed');
    }
    for (let i = 0; i < schemaBefore.tables.length; i++) {
      if (schemaBefore.tables[i].id !== schemaAfter.tables[i].id) {
        return failResult('schema-tables-changed');
      }
    }

    const targetTableBefore = schemaBefore.tables.find((t) => t.id === tableId);
    if (!targetTableBefore) {
      return failResult('unknown-table');
    }
    if (!schemaAfter.tables.some((t) => t.id === tableId)) {
      return failResult('target-table-missing-in-candidate');
    }

    const targetSourceBlocks = new Set<number>();
    let targetSourceChunkCount = 0;
    const targetMod252Chunks: Buffer[] = [];
    for (const { path, chunk, block } of dbBefore.file.chunks(undefined, [tableId, 5, recordId])) {
      targetSourceChunkCount++;
      targetSourceBlocks.add(block);
      if (path.length === 3 && chunk.type === 'kv' && !chunk.wide && chunk.key === RECORD_META_KEY) {
        targetMod252Chunks.push(Buffer.from(chunk.data));
      }
    }
    if (targetSourceChunkCount === 0) {
      return failResult('target-record-not-found');
    }
    let twoLeafPlan: ExpectedTwoLeafDeletePlan | undefined;
    if (targetSourceBlocks.size === 2) {
      const spanCheck = classifySourceTwoLeafRecordSpan(
        source,
        sourceLeaves,
        nBefore,
        tableId,
        recordId,
        recordModId,
        new Set(targetTableBefore.fields.map((f) => f.id)),
        targetSourceBlocks,
        targetSourceChunkCount,
      );
      if (!spanCheck.ok) {
        return failResult(spanCheck.code);
      }
      twoLeafPlan = spanCheck.plan;
    } else if (targetSourceBlocks.size !== 1) {
      return failResult('record-spans-leaves-not-supported');
    }
    if (targetMod252Chunks.length > 1) {
      return failResult('malformed-source-record-version');
    }

    let sourceModId = 0;
    if (targetMod252Chunks.length === 1) {
      try {
        sourceModId = decodeSerialKey(targetMod252Chunks[0]);
      } catch {
        return failResult('malformed-source-record-version');
      }
      if (!Number.isSafeInteger(sourceModId) || sourceModId < 0) {
        return failResult('malformed-source-record-version');
      }
    }
    if (sourceModId !== recordModId) {
      return failResult('record-version-mismatch');
    }

    if (!dbAfter.file.chunks(undefined, [tableId, 5, recordId]).next().done) {
      return failResult('deleted-record-chunks-remain');
    }

    const beforeRows: RawRecord[] = [];
    const beforeMap = new Map<number, RawRecord>();
    let prevBeforeRid = 0;
    for (const row of dbBefore.rawRecords(tableId)) {
      if (row.id <= prevBeforeRid || beforeMap.has(row.id)) {
        return failResult('duplicate-source-record-id');
      }
      prevBeforeRid = row.id;
      beforeRows.push(row);
      beforeMap.set(row.id, row);
    }

    const targetRow = beforeMap.get(recordId);
    if (!targetRow) {
      return failResult('target-record-not-found');
    }
    if (targetMod252Chunks.length === 0) {
      if (targetRow.meta !== undefined) {
        return failResult('malformed-source-record-version');
      }
    } else {
      if (targetRow.meta === undefined || !sameBytes(targetRow.meta, targetMod252Chunks[0])) {
        return failResult('malformed-source-record-version');
      }
    }
    if (twoLeafPlan !== undefined) {
      if (targetRow.values.size !== twoLeafPlan.fieldKvs.length) {
        return failResult('spanning-logical-row-mismatch');
      }
      for (const kv of twoLeafPlan.fieldKvs) {
        const reps = targetRow.values.get(kv.key);
        if (!reps || reps.length !== 1) {
          return failResult('spanning-logical-row-mismatch');
        }
        let decoded: string;
        try {
          decoded = decodeTextExact(kv.data);
        } catch {
          return failResult('spanning-logical-row-mismatch');
        }
        if (reps[0] !== decoded) {
          return failResult('spanning-logical-row-mismatch');
        }
      }
    }
    if (beforeRows.length < 2) {
      return failResult('delete-last-record-not-supported');
    }

    const afterRows: RawRecord[] = [];
    const afterMap = new Map<number, RawRecord>();
    let prevAfterRid = 0;
    for (const row of dbAfter.rawRecords(tableId)) {
      if (row.id <= prevAfterRid || afterMap.has(row.id)) {
        return failResult('duplicate-candidate-record-id');
      }
      prevAfterRid = row.id;
      afterRows.push(row);
      afterMap.set(row.id, row);
    }

    if (afterMap.has(recordId)) {
      return failResult('target-record-still-present');
    }
    if (afterRows.length === 0) {
      return failResult('candidate-table-empty');
    }
    const expectedSurvivingRows = beforeRows.filter((r) => r.id !== recordId);
    if (afterRows.length !== expectedSurvivingRows.length) {
      return failResult('surviving-record-count-mismatch');
    }
    for (let i = 0; i < expectedSurvivingRows.length; i++) {
      const want = expectedSurvivingRows[i];
      const got = afterRows[i];
      if (got.id !== want.id) {
        return failResult('surviving-record-order-mismatch');
      }
      const cmp = sameRawRecord(want, got);
      if (!cmp.ok) {
        return failResult(cmp.kind === 'meta' ? 'surviving-record-meta-changed' : 'surviving-record-values-changed');
      }
    }

    for (const t of schemaBefore.tables) {
      if (t.id === tableId) continue;
      const beforeOther = [...dbBefore.rawRecords(t.id)];
      const afterOther = [...dbAfter.rawRecords(t.id)];
      if (beforeOther.length !== afterOther.length) {
        return failResult('unrelated-table-records-changed');
      }
      for (let i = 0; i < beforeOther.length; i++) {
        if (beforeOther[i].id !== afterOther[i].id || !sameRawRecord(beforeOther[i], afterOther[i]).ok) {
          return failResult('unrelated-table-records-changed');
        }
      }
    }

    const serialBefore = readTableSerialChunk(dbBefore.file, tableId);
    if (serialBefore.count !== 1 || !serialBefore.data) {
      return failResult('source-table-allocator-invalid');
    }
    let serialValBefore: number;
    try {
      serialValBefore = decodeSerialKey(serialBefore.data);
    } catch {
      return failResult('source-table-allocator-invalid');
    }
    if (serialValBefore < beforeRows[beforeRows.length - 1].id) {
      return failResult('source-table-allocator-invalid');
    }
    const serialAfter = readTableSerialChunk(dbAfter.file, tableId);
    if (serialAfter.count !== 1 || !serialAfter.data || !sameBytes(serialBefore.data, serialAfter.data)) {
      return failResult('table-allocator-changed');
    }

    for (const t of schemaBefore.tables) {
      const serialFilter = (path: Uint8Array[], chunk: Chunk): boolean =>
        !(path.length === 4 && pathInt(path[2]) === 5 && chunk.type === 'kv' && !chunk.wide && chunk.key === 12);
      if (
        !compareChunkStreamsEqual(
          dbBefore.file.chunks(undefined, [t.id, 3]),
          dbAfter.file.chunks(undefined, [t.id, 3]),
          serialFilter,
        )
      ) {
        return failResult('field-serial-changed');
      }
      if (
        !compareChunkStreamsEqual(
          dbBefore.file.chunks(undefined, [t.id, 3]),
          dbAfter.file.chunks(undefined, [t.id, 3]),
        )
      ) {
        return failResult('catalog-changed');
      }
    }

    let sourceMlCount = 0;
    let sourceMlKey = -1;
    let sourceMlData: Buffer | undefined;
    let sourceMlBlock = -1;
    for (const { path, chunk, block } of dbBefore.file.chunks(undefined, [tableId, 13])) {
      sourceMlCount++;
      if (path.length !== 2 || chunk.type !== 'kv' || chunk.wide) {
        return failResult('unsupported-master-list-shape');
      }
      sourceMlKey = chunk.key;
      sourceMlData = Buffer.from(chunk.data);
      sourceMlBlock = block;
    }
    if (sourceMlCount !== 1 || !sourceMlData || sourceMlData.length === 0 || sourceMlData.length % 4 !== 0) {
      return failResult('unsupported-master-list-shape');
    }
    const sourceMlIds = expandBitmapRids(sourceMlKey, sourceMlData);
    if (!sourceMlIds || !sameNumbers(sourceMlIds, beforeRows.map((r) => r.id))) {
      return failResult('source-master-list-mismatch');
    }
    const mlBit = recordId - sourceMlKey;
    if (mlBit < 0 || mlBit >= sourceMlData.length * 8) {
      return failResult('target-missing-from-master-list');
    }
    const mlWordIdx = Math.floor(mlBit / 32);
    const mlMask = (1 << (mlBit % 32)) >>> 0;
    const oldMlWord = sourceMlData.readUInt32BE(mlWordIdx * 4);
    if ((oldMlWord & mlMask) === 0) {
      return failResult('target-missing-from-master-list');
    }
    const expectedMlBytes = Buffer.from(sourceMlData);
    expectedMlBytes.writeUInt32BE((oldMlWord & ~mlMask) >>> 0, mlWordIdx * 4);
    if (expectedMlBytes.every((b) => b === 0)) {
      return failResult('delete-last-record-not-supported');
    }

    let candidateMlCount = 0;
    let candidateMlKey = -1;
    let candidateMlData: Buffer | undefined;
    for (const { path, chunk } of dbAfter.file.chunks(undefined, [tableId, 13])) {
      candidateMlCount++;
      if (path.length !== 2 || chunk.type !== 'kv' || chunk.wide) {
        return failResult('candidate-master-list-shape-changed');
      }
      candidateMlKey = chunk.key;
      candidateMlData = Buffer.from(chunk.data);
    }
    if (candidateMlCount !== 1 || !candidateMlData || candidateMlKey !== sourceMlKey) {
      return failResult('candidate-master-list-shape-changed');
    }
    if (!sameBytes(candidateMlData, expectedMlBytes)) {
      return failResult('candidate-master-list-mismatch');
    }
    const candidateMlIds = expandBitmapRids(candidateMlKey, candidateMlData);
    if (!candidateMlIds || !sameNumbers(candidateMlIds, expectedSurvivingRows.map((r) => r.id))) {
      return failResult('candidate-master-list-mismatch');
    }

    const allIndexFieldIds = new Set<number>(targetTableBefore.fields.map((f) => f.id));
    for (const { path } of dbBefore.file.chunks(undefined, [tableId, 1])) {
      if (path.length >= 3) {
        const fid = pathInt(path[2]);
        if (fid !== undefined) allIndexFieldIds.add(fid);
      }
    }
    for (const { path } of dbAfter.file.chunks(undefined, [tableId, 1])) {
      if (path.length >= 3) {
        const fid = pathInt(path[2]);
        if (fid !== undefined) allIndexFieldIds.add(fid);
      }
    }

    const permittedDirtyBlocks = new Set<number>([...targetSourceBlocks, sourceMlBlock]);
    const affectedIndexBlocks = new Set<number>();
    const affectedIndexKindsByField = new Map<number, Set<IndexKind>>();
    const affectedIndexKeysByFieldKind = new Map<string, Set<string>>();
    const removedIndexKeysByFieldKind = new Map<string, Set<string>>();
    const tableHex = hex(encodePathIntFor(tableId));

    for (const fid of [...allIndexFieldIds].sort((a, b) => a - b)) {
      const srcField = inspectFieldIndex(dbBefore.file, tableId, fid);
      const dstField = inspectFieldIndex(dbAfter.file, tableId, fid);
      const srcSem = semanticIndex(source, tableId, fid);
      const dstSem = semanticIndex(candidate, tableId, fid);
      const fieldHex = hex(encodePathIntFor(fid));

      for (const kind of [0, 1] as const) {
        const srcKind = srcField.kinds[kind];
        const dstKind = dstField.kinds[kind];
        const counterName = kind === 0 ? 'kv16' : 'kv17';
        const affectedKeys: string[] = [];

        for (const [keyHex, posting] of srcKind.postings) {
          if (posting.rids.includes(recordId)) {
            affectedKeys.push(keyHex);
          }
        }

        if (affectedKeys.length === 0) {
          if (
            srcKind.malformed !== dstKind.malformed ||
            srcKind.hasUnknownChunk !== dstKind.hasUnknownChunk ||
            srcKind.hasMalformedPath !== dstKind.hasMalformedPath ||
            srcKind.emptyBitmapChunk !== dstKind.emptyBitmapChunk ||
            srcKind.counter.count !== dstKind.counter.count ||
            srcKind.counter.malformed !== dstKind.counter.malformed ||
            srcKind.counter.entries !== dstKind.counter.entries ||
            srcKind.counter.distinctKeys !== dstKind.counter.distinctKeys ||
            srcKind.postings.size !== dstKind.postings.size
          ) {
            return failResult('unaffected-index-changed');
          }
          for (const [keyHex, dstPosting] of dstKind.postings) {
            const srcPosting = srcKind.postings.get(keyHex);
            if (!srcPosting || !sameNumbers(srcPosting.rids, dstPosting.rids)) {
              return failResult('unaffected-index-changed');
            }
          }
          continue;
        }

        if (!isCleanKindState(srcKind)) {
          return failResult('malformed-source-index');
        }
        if (srcKind.counter.count !== 1 || srcKind.counter.malformed || srcKind.counter.block === undefined) {
          return failResult('missing-source-index-counter');
        }
        let srcTotalEntries = 0;
        for (const posting of srcKind.postings.values()) {
          srcTotalEntries += posting.rids.length;
        }
        if (
          srcKind.counter.entries !== srcTotalEntries ||
          srcKind.counter.distinctKeys !== srcKind.postings.size
        ) {
          return failResult('source-index-counter-mismatch');
        }

        if (!isCleanKindState(dstKind)) {
          return failResult('malformed-candidate-index');
        }
        if (dstKind.counter.count !== 1 || dstKind.counter.malformed) {
          return failResult('candidate-index-counter-invalid');
        }

        const otherPrefix = `other.${tableHex}.01.${fieldHex}.0${kind}.`;
        const otherCounterPrefix = `other.${tableHex}.01.${fieldHex}.kv${16 + kind}.`;
        for (const semKey of dstSem.keys()) {
          if (semKey.startsWith(otherPrefix) || semKey.startsWith(otherCounterPrefix)) {
            return failResult('malformed-candidate-index');
          }
        }

        const affectedKeySet = new Set<string>(affectedKeys);
        const removedKeys = new Set<string>();
        const expectedPostings = new Map<string, number[]>();
        permittedDirtyBlocks.add(srcKind.counter.block);
        affectedIndexBlocks.add(srcKind.counter.block);

        for (const [keyHex, srcPosting] of srcKind.postings) {
          if (!affectedKeySet.has(keyHex)) {
            expectedPostings.set(keyHex, srcPosting.rids);
            continue;
          }
          if (srcPosting.hasSegment) {
            return failResult('unsupported-index-segment');
          }
          for (const ch of srcPosting.chunks) {
            permittedDirtyBlocks.add(ch.block);
            affectedIndexBlocks.add(ch.block);
          }
          const remaining = srcPosting.rids.filter((r) => r !== recordId);
          if (remaining.length === 0) {
            removedKeys.add(keyHex);
            continue;
          }
          const expectedChunks = deriveExpectedAffectedChunks(srcPosting.chunks, recordId);
          if (!expectedChunks || expectedChunks.length === 0) {
            return failResult('malformed-source-index');
          }
          const dstPosting = dstKind.postings.get(keyHex);
          if (!dstPosting) {
            return failResult('index-key-missing');
          }
          if (dstPosting.hasSegment) {
            return failResult('unsupported-index-segment');
          }
          if (!sameNumbers(dstPosting.rids, remaining)) {
            return failResult('index-posting-mismatch');
          }
          if (!sameExpectedPostingChunks(dstPosting.chunks, expectedChunks)) {
            return failResult('index-bitmap-semantics-mismatch');
          }
          expectedPostings.set(keyHex, remaining);
        }

        for (const keyHex of dstKind.postings.keys()) {
          if (removedKeys.has(keyHex)) {
            return failResult('emptied-index-key-not-removed');
          }
          if (!expectedPostings.has(keyHex)) {
            return failResult('extraneous-index-posting');
          }
        }
        if (dstKind.postings.size !== expectedPostings.size) {
          return failResult('index-key-missing');
        }

        let expectedEntries = 0;
        for (const rids of expectedPostings.values()) {
          expectedEntries += rids.length;
        }
        const expectedDistinctKeys = expectedPostings.size;
        if (
          dstKind.counter.entries !== expectedEntries ||
          dstKind.counter.distinctKeys !== expectedDistinctKeys
        ) {
          return failResult('candidate-index-counter-mismatch');
        }

        const srcSemCtr = srcSem.get(counterName);
        if (!srcSemCtr || srcSemCtr[0] !== srcTotalEntries || srcSemCtr[1] !== srcKind.postings.size) {
          return failResult('source-index-counter-mismatch');
        }
        const dstSemCtr = dstSem.get(counterName);
        if (!dstSemCtr || dstSemCtr[0] !== expectedEntries || dstSemCtr[1] !== expectedDistinctKeys) {
          return failResult('candidate-index-counter-mismatch');
        }
        let dstSemKindCount = 0;
        const kindPrefix = `${kind}.`;
        for (const [semKey, semRids] of dstSem) {
          if (!semKey.startsWith(kindPrefix)) continue;
          dstSemKindCount++;
          const keyHex = semKey.slice(kindPrefix.length);
          const wantRids = expectedPostings.get(keyHex);
          if (!wantRids || !sameNumbers(semRids, wantRids)) {
            return failResult('index-posting-mismatch');
          }
        }
        if (dstSemKindCount !== expectedPostings.size) {
          return failResult('index-key-missing');
        }

        let fieldKinds = affectedIndexKindsByField.get(fid);
        if (!fieldKinds) {
          fieldKinds = new Set<IndexKind>();
          affectedIndexKindsByField.set(fid, fieldKinds);
        }
        fieldKinds.add(kind);
        affectedIndexKeysByFieldKind.set(`${fid}:${kind}`, affectedKeySet);
        removedIndexKeysByFieldKind.set(`${fid}:${kind}`, removedKeys);
      }
    }

    const verifiedClosingSeams = collectVerifiedClosingSeams(
      source,
      candidate,
      candidateLeaves,
      encodePathIntFor(tableId),
    );
    const ghostProblem = checkGhostNodesInCandidate(
      candidate,
      candidateLeaves,
      tableId,
      recordId,
      affectedIndexKindsByField,
      removedIndexKeysByFieldKind,
      verifiedClosingSeams,
    );
    if (ghostProblem) {
      return failResult(ghostProblem);
    }

    const srcOrderedKeys = extractOrderedPostingKeysByFieldKind(
      source,
      sourceLeaves,
      tableId,
      verifiedClosingSeams,
    );
    if (!srcOrderedKeys) {
      return failResult('source-block-invalid');
    }
    const dstOrderedKeys = extractOrderedPostingKeysByFieldKind(
      candidate,
      candidateLeaves,
      tableId,
      verifiedClosingSeams,
    );
    if (!dstOrderedKeys) {
      return failResult('candidate-block-decode-failed');
    }
    for (const [fid, kinds] of affectedIndexKindsByField) {
      for (const kind of kinds) {
        const mapKey = `${fid}:${kind}`;
        const removedKeys = removedIndexKeysByFieldKind.get(mapKey) ?? new Set<string>();
        const srcList = srcOrderedKeys.get(mapKey) ?? [];
        const expectedOrdered = srcList.filter((k) => !removedKeys.has(k));
        const dstList = dstOrderedKeys.get(mapKey) ?? [];
        if (!sameStrings(expectedOrdered, dstList)) {
          return failResult('index-key-order-mismatch');
        }
      }
    }

    const isExcludedChunk = (path: Uint8Array[], chunk: Chunk): boolean => {
      if (path.length === 0 || pathInt(path[0]) !== tableId) return false;
      if (path.length >= 3 && pathInt(path[1]) === 5 && pathInt(path[2]) === recordId) {
        return true;
      }
      if (
        path.length === 2 &&
        pathInt(path[1]) === 13 &&
        chunk.type === 'kv' &&
        !chunk.wide &&
        chunk.key === sourceMlKey
      ) {
        return true;
      }
      if (path.length >= 3 && pathInt(path[1]) === 1) {
        const fid = pathInt(path[2]);
        if (fid === undefined) return false;
        if (path.length === 3) {
          const kinds = affectedIndexKindsByField.get(fid);
          if (!kinds || chunk.type !== 'kv' || chunk.wide) return false;
          if (chunk.key === 16) return kinds.has(0);
          if (chunk.key === 17) return kinds.has(1);
          return false;
        }
        if (path.length === 5 && path[3].length === 1 && (path[3][0] === 0 || path[3][0] === 1)) {
          const keys = affectedIndexKeysByFieldKind.get(`${fid}:${path[3][0]}`);
          return keys !== undefined && keys.has(hex(path[4]));
        }
      }
      return false;
    };

    if (!compareChunkStreamsEqual(dbBefore.file.chunks(), dbAfter.file.chunks(), isExcludedChunk)) {
      return failResult('protected-chunk-stream-changed');
    }

    if (twoLeafPlan !== undefined) {
      if (
        twoLeafPlan.leftBlock === sourceMlBlock ||
        twoLeafPlan.rightBlock === sourceMlBlock ||
        affectedIndexBlocks.has(twoLeafPlan.leftBlock) ||
        affectedIndexBlocks.has(twoLeafPlan.rightBlock)
      ) {
        return failResult('spanning-record-shares-block-not-supported');
      }
      if (!payload(candidate, twoLeafPlan.leftBlock).equals(twoLeafPlan.expectedLeftPayload)) {
        return failResult('spanning-left-payload-mismatch');
      }
      if (!payload(candidate, twoLeafPlan.rightBlock).equals(twoLeafPlan.expectedRightPayload)) {
        return failResult('spanning-right-payload-mismatch');
      }
      if (readHeader(candidate, twoLeafPlan.leftBlock).free !== PAYLOAD_SIZE - twoLeafPlan.expectedLeftUsed) {
        return failResult('block-free-count-mismatch');
      }
      if (readHeader(candidate, twoLeafPlan.rightBlock).free !== PAYLOAD_SIZE - twoLeafPlan.expectedRightUsed) {
        return failResult('block-free-count-mismatch');
      }
    }

    let changedBlocks = 0;
    for (let i = 1; i <= nBefore; i++) {
      const a = source.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE);
      const b = candidate.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE);
      if (a.equals(b)) continue;
      changedBlocks++;
      const ha = readHeader(source, i);
      const hb = readHeader(candidate, i);
      if (ha.level !== 0 || hb.level !== 0) {
        return failResult('index-page-changed');
      }
      if (ha.prev !== hb.prev || ha.next !== hb.next || ha.level !== hb.level || !ha.reserved.equals(hb.reserved)) {
        return failResult('block-header-changed');
      }
      if (!permittedDirtyBlocks.has(i)) {
        return failResult('unrelated-block-changed');
      }
      const pAfter = payload(candidate, i);
      const used = usedLength(pAfter);
      if (hb.free !== PAYLOAD_SIZE - used) {
        return failResult('block-free-count-mismatch');
      }
      if (hb.seq <= oldMax) {
        return failResult('block-scn-did-not-advance');
      }
      for (let k = used; k < PAYLOAD_SIZE; k++) {
        if (pAfter[k] !== 0) {
          return failResult('changed-block-trailing-garbage');
        }
      }
    }
    if (changedBlocks === 0) {
      return failResult('candidate-unchanged');
    }

    return okResult();
  } catch {
    return failResult('delete-verification-unexpected-error');
  }
}
