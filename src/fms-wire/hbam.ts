// FileMaker HBAM key encoding and opcode-stream packing/unpacking for RCDownloadWithLock (0x5a) and RCUploadWithLock (0x5b).
import { decodePayload, Node, segmentOf, type Chunk, type Segment } from '../../vendor/fmp12-reader/src/index.ts';
import {
  cmpRawKey,
  encodeDataChunk,
  encodeKvChunk,
  encodeKvLongChunk,
  encodePush,
  encodeSegmentChunk,
  encodeWideKey,
  type CatalogEdit,
  type CatalogEntryKey,
} from '../native/catalog-chunks.ts';
import type { FmsWireClient } from './client.ts';
import { FmsWireError } from './errors.ts';

/** Encode a FileMaker path integer (0..127 -> 1 byte, 128..16511 -> 2 bytes +0x80, >=16512 -> 3 bytes +0x4080). */
export function encodePathInt(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0) {
    throw new FmsWireError('protocol-malformed', `Invalid HBAM path integer: ${n}`);
  }
  if (n < 0x80) return Uint8Array.from([n]);
  if (n < 0x4080) {
    const v = n - 0x80;
    return Uint8Array.from([0x80 | ((v >> 8) & 0x3f), v & 0xff]);
  }
  const v = n - 0x4080;
  return Uint8Array.from([0xc0 | ((v >> 16) & 0x1f), (v >> 8) & 0xff, v & 0xff]);
}

/** Encode an HBAbstractKey from numeric path segments (each segment prefixed by its byte length). */
export function encodeHbamKey(segments: readonly (number | Uint8Array)[]): Buffer {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const seg of segments) {
    const raw = typeof seg === 'number' ? encodePathInt(seg) : seg;
    if (raw.length === 0 || raw.length > 255) {
      throw new FmsWireError('protocol-malformed', `Invalid HBAM segment length: ${raw.length}`);
    }
    parts.push(Uint8Array.from([raw.length]), raw);
    total += 1 + raw.length;
  }
  if (total > 255) {
    throw new FmsWireError('protocol-malformed', `Encoded HBAM key length ${total} exceeds 255`);
  }
  const out = Buffer.allocUnsafe(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Convert an array of HBAM opcode buffers under `prefixRaw` into a stream of { path, chunk } entries. */
export function* opsToChunks(
  prefixRaw: readonly Uint8Array[],
  opsBuffers: readonly Uint8Array[],
): Generator<{ path: Uint8Array[]; chunk: Chunk }> {
  const path: Uint8Array[] = [...prefixRaw];
  const baseDepth = prefixRaw.length;
  for (const ops of opsBuffers) {
    if (!ops.length) continue;
    const { chunks, error } = decodePayload(ops, undefined, false);
    if (error) {
      throw new FmsWireError('protocol-malformed', `HBAM opcode decode error: ${error.message}`);
    }
    for (const chunk of chunks) {
      if (chunk.type === 'pop') {
        if (path.length > baseDepth) path.pop();
        continue;
      }
      if (chunk.type === 'push') {
        path.push(chunk.key);
        continue;
      }
      yield { path: path.slice(), chunk };
    }
  }
}

/** Merge HBAM opcode buffers downloaded for `prefixSegments` directly into `root`. */
export function mergeOpsIntoNode(
  root: Node,
  prefixSegments: readonly Segment[],
  opsBuffers: readonly Uint8Array[],
): void {
  const stack: Node[] = [root];
  for (const seg of prefixSegments) {
    let next = stack[stack.length - 1].children.get(seg);
    if (!next) {
      next = new Node();
      stack[stack.length - 1].children.set(seg, next);
    }
    stack.push(next);
  }
  const baseDepth = stack.length;
  for (const ops of opsBuffers) {
    if (!ops.length) continue;
    const { chunks, error } = decodePayload(ops, undefined, false);
    if (error) {
      throw new FmsWireError('protocol-malformed', `HBAM opcode decode error: ${error.message}`);
    }
    for (const chunk of chunks) {
      if (chunk.type === 'pop') {
        if (stack.length > baseDepth) stack.pop();
        continue;
      }
      if (chunk.type === 'push') {
        const seg = segmentOf(chunk.key);
        const cur = stack[stack.length - 1];
        let next = cur.children.get(seg);
        if (!next) {
          next = new Node();
          cur.children.set(seg, next);
        }
        stack.push(next);
        continue;
      }
      stack[stack.length - 1].add(chunk);
    }
  }
}

export interface SubtreeDownloadResult {
  status: number;
  opsBuffers: Buffer[];
  value: Buffer;
  totalBytes: number;
  packets: number;
}

/**
 * Download an entire HBAM subtree (following `more: true` continuations with `position` and `copyId`)
 * while enforcing `maxSubtreeBytes` so an oversized subtree fails closed.
 */
export async function downloadCompleteSubtree(
  client: FmsWireClient,
  targetKey: Uint8Array,
  maxSubtreeBytes: number,
  maxPackets = 256,
): Promise<SubtreeDownloadResult> {
  const opsBuffers: Buffer[] = [];
  let value: Buffer = Buffer.alloc(0);
  let status = 0;
  let totalBytes = 0;
  let position = 0n;
  let copyId = 0n;
  let depth: number | undefined;
  let resumeKey: Buffer | undefined;
  let packets = 0;

  while (true) {
    if (++packets > maxPackets) {
      throw new FmsWireError('resource-limit', `Subtree continuation exceeded ${maxPackets} packets`);
    }
    const rep = await client.downloadSubtree(targetKey, { resumeKey, position, copyId, depth });
    if (packets === 1) {
      status = rep.status;
      value = rep.value;
    }
    if (rep.ops.length > 0) {
      totalBytes += rep.ops.length;
      if (totalBytes > maxSubtreeBytes) {
        throw new FmsWireError('resource-limit', `Subtree download (${totalBytes} bytes) exceeded limit (${maxSubtreeBytes})`);
      }
      opsBuffers.push(rep.ops);
    }
    if (!rep.more || rep.position === 0n) break;
    resumeKey = rep.resumeKey;
    depth = rep.depth;
    position = rep.position;
    copyId = rep.copyId;
  }

  return { status, opsBuffers, value, totalBytes, packets };
}

/** Encode a CatalogEntryKey's leaf key segment as a raw HBAM path segment (for delete targetKey). */
export function catalogEntryKeySegment(key: CatalogEntryKey): Buffer {
  if (key.kind === 'kv') {
    if (key.rawKey) return Buffer.from(key.rawKey);
    if (key.wide || key.key > 255) return encodeWideKey(key.key);
    return Buffer.of(key.key);
  }
  if (key.kind === 'segment') {
    if (key.rawKey) return Buffer.from(key.rawKey);
    if (key.wide || key.index > 255) return encodeWideKey(key.index);
    return Buffer.of(key.index);
  }
  if (key.kind === 'kvlong') {
    return Buffer.from(key.key);
  }
  if (key.kind === 'data') {
    return key.matchData ? Buffer.from(key.matchData) : Buffer.alloc(0);
  }
  return Buffer.alloc(0);
}

/** Encode a single CatalogEdit (`op === 'put'`) payload chunk without combined pop. */
function encodePutChunk(edit: CatalogEdit): Buffer {
  const data = edit.data ?? Buffer.alloc(0);
  const k = edit.key;
  if (k.kind === 'kv') return encodeKvChunk(k.key, data, k.wide === true, k.rawKey, false);
  if (k.kind === 'segment') return encodeSegmentChunk(k.index, data, k.wide === true, k.rawKey, false);
  if (k.kind === 'kvlong') return encodeKvLongChunk(k.key, data, false);
  return encodeDataChunk(data, false);
}

export interface WireCatalogBatch {
  /** Individual leaf keys to delete via RCUploadWithLock(actionMode=0). */
  deletes: Buffer[];
  /** Subtree slot-pack uploads grouped by common anchor prefix for RCUploadWithLock(actionMode=3). */
  uploads: Array<{ anchorSegments: Buffer[]; targetKey: Buffer; uploadOps: Buffer }>;
}

/**
 * Compile openFM `CatalogEdit[]` into wire-ready HBAM slot-pack upload streams and deletes.
 * Groups puts by their 2-segment catalog root (e.g. `[3, 16]`, `[3, 17]`, `[3, 251]`, `[tableId, 3]`, `[17, 5]`, `[4, 5]`)
 * so each catalog area uploads as one atomic `RCUploadWithLock` (`HSubTxn::Begin .. Commit`) transaction.
 */
export function compileCatalogEditsForWire(edits: readonly CatalogEdit[]): WireCatalogBatch {
  const deletes: Buffer[] = [];
  const groups = new Map<string, { anchor: Buffer[]; puts: CatalogEdit[] }>();

  for (const edit of edits) {
    if (edit.op === 'delete') {
      const seg = catalogEntryKeySegment(edit.key);
      const fullPath = seg.length > 0 ? [...edit.path, seg] : [...edit.path];
      deletes.push(encodeHbamKey(fullPath));
      continue;
    }
    const anchorLen = Math.min(2, edit.path.length);
    const anchor = edit.path.slice(0, anchorLen);
    const groupKey = anchor.map((b) => b.toString('hex')).join('/');
    let g = groups.get(groupKey);
    if (!g) {
      g = { anchor, puts: [] };
      groups.set(groupKey, g);
    }
    g.puts.push(edit);
  }

  const uploads: WireCatalogBatch['uploads'] = [];
  for (const { anchor, puts } of groups.values()) {
    // Sort in FileMaker canonical B-tree key order so push/pop transitions are minimal and monotonic.
    puts.sort((a, b) => {
      const c = cmpRawKey(a.path, b.path);
      if (c !== 0) return c;
      return Buffer.compare(catalogEntryKeySegment(a.key), catalogEntryKeySegment(b.key));
    });

    const parts: Buffer[] = [];
    const stack: Buffer[] = [];
    const seenNodes = new Set<string>();

    for (const edit of puts) {
      const relPath = edit.path.slice(anchor.length);
      let common = 0;
      while (common < stack.length && common < relPath.length && stack[common].equals(relPath[common])) {
        common++;
      }
      while (stack.length > common) {
        parts.push(Buffer.of(0x40)); // Pop
        stack.pop();
      }
      for (let i = common; i < relPath.length; i++) {
        parts.push(encodePush(relPath[i]));
        stack.push(relPath[i]);
        const nodeKey = stack.map((b) => b.toString('hex')).join('/');
        if (edit.beginNode !== false && !seenNodes.has(nodeKey)) {
          parts.push(Buffer.of(0x80)); // BeginH (S_PutHierarchy)
          seenNodes.add(nodeKey);
        }
      }
      parts.push(encodePutChunk(edit));
    }
    while (stack.length > 0) {
      parts.push(Buffer.of(0x40));
      stack.pop();
    }

    const uploadOps = Buffer.concat(parts);
    // Self-check: ensure our generated slot-pack stream decodes cleanly before touching FMS.
    const check = decodePayload(uploadOps, undefined, false);
    if (check.error) {
      throw new FmsWireError('protocol-malformed', `Generated invalid HBAM upload stream: ${check.error.message}`);
    }
    uploads.push({
      anchorSegments: anchor,
      targetKey: encodeHbamKey(anchor),
      uploadOps,
    });
  }

  return { deletes, uploads };
}

/** Check whether a raw segment path already exists in `existingRoot`. */
function pathExistsInTree(root: Node, pathSegs: readonly Buffer[]): boolean {
  let cur: Node | undefined = root;
  for (const rawSeg of pathSegs) {
    if (!cur) return false;
    cur = cur.children.get(segmentOf(rawSeg));
  }
  return cur !== undefined;
}

export interface SafeWirePlan {
  /**
   * Deprecated (always empty): `actionMode=3` (`PutAnchor` + `S_SlotUnpack`) crashed live FMS 26.0.3 `fmserverd`
   * on new layout object subtrees; all puts now compile exclusively to crash-proof `actionMode=1` `leafPuts`.
   */
  newSubtrees: Array<{ prefix: Buffer[]; targetKey: Buffer; uploadOps: Buffer }>;
  /**
   * Surgical leaf puts (`RCUploadWithLock(actionMode=1)` -> `HBPosition::Put` -> `HBAMSlot::S_Put` -> `HPosInfo::InsertAt`
   * + `DBNotifications::ForwardSchemaChanges`). Safe for BOTH existing containers and brand-new subtrees:
   * never calls `PutAnchor`, `S_PutHierarchy -> DeleteBelowCurrent()`, or `S_SlotUnpack`.
   */
  leafPuts: Array<{ fullPath: Buffer[]; targetKey: Buffer; value: Buffer }>;
  /**
   * Surgical leaf or subtree deletes (`RCUploadWithLock(actionMode=0)` -> `HBPosition::Delete`)
   * for keys/subtrees that exist in `existingRoot` and are not superseded by a later put.
   */
  deletes: Array<{ fullPath: Buffer[]; targetKey: Buffer; subtree?: boolean }>;
}

function pathStartsWith(path: readonly Buffer[], prefix: readonly Buffer[]): boolean {
  return path.length >= prefix.length && prefix.every((s, idx) => s.equals(path[idx]));
}

/**
 * Compile `CatalogEdit[]` into a non-destructive wire upload plan for FileMaker Server interoperability:
 *  - Every `put` compiles to `actionMode=1` (`HBPosition::Put` -> `HBAMSlot::S_Put` -> `InsertAt` + `ForwardSchemaChanges`),
 *    which creates brand-new intermediate hierarchy paths automatically and updates existing leaves non-destructively.
 *  - Never emits `actionMode=2` or `actionMode=3` (`S_SlotUnpack` / `PutAnchor`), both of which crashed `fmserverd` on FMS 26.0.3.
 *  - Leaf and subtree deletes compile to `actionMode=0` (`deleteKey`), deduplicated against any subsequent put
 *    to the same HBAM key (e.g., when a chunked blob 7 part switches between kv and segment storage).
 *  - Fails closed if any leaf value exceeds the `s16` inline limit (32767 bytes).
 */
export function compileSafeWirePlan(
  edits: readonly CatalogEdit[],
  existingRoot: Node,
): SafeWirePlan {
  const leafPutsByTarget = new Map<
    string,
    { fullPath: Buffer[]; targetKey: Buffer; value: Buffer; keyKind: CatalogEdit['key']['kind'] }
  >();
  const deletesByTarget = new Map<string, { fullPath: Buffer[]; targetKey: Buffer; subtree?: boolean }>();

  for (const edit of edits) {
    if (edit.op === 'delete') {
      if (edit.key.kind === 'subtree') {
        if (edit.path.length === 0) {
          throw new FmsWireError('protocol-malformed', 'Cannot delete empty HBAM subtree path');
        }
        const fullPath = [...edit.path];
        const targetKey = encodeHbamKey(fullPath);
        const targetHex = targetKey.toString('hex');
        for (const [k, lp] of leafPutsByTarget) {
          if (pathStartsWith(lp.fullPath, fullPath)) leafPutsByTarget.delete(k);
        }
        if (pathExistsInTree(existingRoot, fullPath)) {
          deletesByTarget.set(targetHex, { fullPath, targetKey, subtree: true });
        }
        continue;
      }

      const keySeg = catalogEntryKeySegment(edit.key);
      if (keySeg.length === 0) {
        throw new FmsWireError('capability-unsupported', 'Cannot perform wire delete without an explicit key segment');
      }
      const fullPath = [...edit.path, keySeg];
      const targetKey = encodeHbamKey(fullPath);
      const targetHex = targetKey.toString('hex');
      const existingPut = leafPutsByTarget.get(targetHex);
      if (
        existingPut &&
        ((existingPut.keyKind === 'kv' && edit.key.kind === 'segment') ||
          (existingPut.keyKind === 'segment' && edit.key.kind === 'kv'))
      ) {
        // On FMS wire, HBPosition::Put at [path, key] atomically replaces both kv and segment encodings;
        // a local cleanup delete of the opposite inline representation must not cancel the wire put.
        continue;
      }
      leafPutsByTarget.delete(targetHex);
      if (pathExistsInTree(existingRoot, edit.path)) {
        deletesByTarget.set(targetHex, { fullPath, targetKey });
      }
      continue;
    }

    if (edit.key.kind === 'subtree') {
      throw new FmsWireError('protocol-malformed', 'Catalog put edit cannot target a subtree key');
    }

    let fullPath: Buffer[];
    let value: Buffer;
    if (edit.key.kind === 'data') {
      // In HBAM (`HBAMSlot::S_Put`), a `data` chunk stores its bytes as the final key segment
      // with an empty 0-byte value (`NullBlobProxy`).
      const dataBytes = edit.data ?? Buffer.alloc(0);
      if (dataBytes.length === 0 || dataBytes.length > 255) {
        throw new FmsWireError('protocol-malformed', `Invalid HBAM data-chunk key length: ${dataBytes.length}`);
      }
      fullPath = [...edit.path, dataBytes];
      value = Buffer.alloc(0);
    } else {
      const keySeg = catalogEntryKeySegment(edit.key);
      if (keySeg.length === 0) {
        throw new FmsWireError('capability-unsupported', 'Cannot perform surgical leaf put on empty key');
      }
      value = edit.data ?? Buffer.alloc(0);
      if (value.length > 0x7fff) {
        throw new FmsWireError('resource-limit', `Surgical leaf value (${value.length} bytes) exceeds inline wire limit (32767)`);
      }
      fullPath = [...edit.path, keySeg];
    }
    const targetKey = encodeHbamKey(fullPath);
    const targetHex = targetKey.toString('hex');
    // A subsequent put to the exact same HBAM key supersedes any earlier delete for that key.
    deletesByTarget.delete(targetHex);
    leafPutsByTarget.set(targetHex, { fullPath, targetKey, value, keyKind: edit.key.kind });
  }

  const leafPuts = [...leafPutsByTarget.values()].map(({ fullPath, targetKey, value }) => ({ fullPath, targetKey, value }));
  const deletes = [...deletesByTarget.values()];
  for (const del of deletes) {
    for (const put of leafPuts) {
      if (pathStartsWith(put.fullPath, del.fullPath)) {
        throw new FmsWireError(
          'capability-unsupported',
          'Remote FMS wire plan cannot delete an ancestor key after writing descendant keys in the same batch',
        );
      }
    }
  }

  return {
    newSubtrees: [],
    leafPuts,
    deletes,
  };
}
