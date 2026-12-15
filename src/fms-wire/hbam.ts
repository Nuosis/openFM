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
   * Brand-new object subtrees whose root prefix `targetKey` does NOT exist in `existingRoot`.
   * Safe for `RCUploadWithLock(actionMode=3)` (`PutAnchor` + `S_SlotUnpack`)
   * because `targetKey` has no pre-existing children to wipe.
   */
  newSubtrees: Array<{ prefix: Buffer[]; targetKey: Buffer; uploadOps: Buffer }>;
  /**
   * Surgical leaf puts under paths that ALREADY exist in `existingRoot`.
   * MUST use `RCUploadWithLock(actionMode=1)` (`HBPosition::Put` -> `HPosInfo::InsertAt` + `ForwardSchemaChanges`)
   * because `S_SlotUnpack` calls `S_PutHierarchy` -> `InsertHierarchyAt` -> `DeleteBelowCurrent()` on EVERY
   * `push` opcode (`0x20..0x38`), which would wipe existing sibling entries if pushed onto an existing container.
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
 * Compile `CatalogEdit[]` into a 100% non-destructive wire upload plan grounded in `DBEngine.framework`:
 *  - Never emits `S_SlotUnpack` `push` (`0x20..0x38`) against any pre-existing hierarchy node in `existingRoot`
 *    (which would invoke `HPosInfo::InsertHierarchyAt` -> `DeleteBelowCurrent()` and wipe siblings!).
 *  - Brand-new subtrees (shallowest prefix absent from `existingRoot`) upload atomically via `actionMode=3`.
 *  - Leaf writes under existing containers upload surgically via `actionMode=1` (`HBPosition::Put` -> `InsertAt`).
 *  - Leaf and subtree deletes compile to `actionMode=0` (`deleteKey`), deduplicated against any subsequent put
 *    to the same HBAM key (e.g., when a chunked blob 7 part switches between kv and segment storage).
 *  - Fails closed if any leaf value exceeds the `s16` inline limit (32767 bytes).
 */
export function compileSafeWirePlan(
  edits: readonly CatalogEdit[],
  existingRoot: Node,
): SafeWirePlan {
  const newSubtreeGroups = new Map<string, { prefix: Buffer[]; putsByKey: Map<string, CatalogEdit> }>();
  const leafPutsByTarget = new Map<string, { fullPath: Buffer[]; targetKey: Buffer; value: Buffer }>();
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
        // Drop any earlier staged puts or newSubtrees under this deleted prefix.
        for (const [k, lp] of leafPutsByTarget) {
          if (pathStartsWith(lp.fullPath, fullPath)) leafPutsByTarget.delete(k);
        }
        for (const [gk, g] of newSubtreeGroups) {
          if (pathStartsWith(g.prefix, fullPath)) {
            newSubtreeGroups.delete(gk);
          } else {
            for (const [pk, pe] of g.putsByKey) {
              if (pathStartsWith(pe.path, fullPath)) g.putsByKey.delete(pk);
            }
            if (g.putsByKey.size === 0) newSubtreeGroups.delete(gk);
          }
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
      leafPutsByTarget.delete(targetHex);
      // Also strip matching staged put inside any brand-new subtree group.
      const entryKeyId = `${edit.path.map((b) => b.toString('hex')).join('/')}\0${keySeg.toString('hex')}`;
      for (const [gk, g] of newSubtreeGroups) {
        g.putsByKey.delete(entryKeyId);
        if (g.putsByKey.size === 0) newSubtreeGroups.delete(gk);
      }
      if (pathExistsInTree(existingRoot, edit.path)) {
        deletesByTarget.set(targetHex, { fullPath, targetKey });
      }
      continue;
    }

    if (edit.key.kind === 'subtree') {
      throw new FmsWireError('protocol-malformed', 'Catalog put edit cannot target a subtree key');
    }

    // Find the shallowest prefix of `edit.path` that does NOT exist in `existingRoot`.
    let newPrefixLen = -1;
    for (let len = 1; len <= edit.path.length; len++) {
      if (!pathExistsInTree(existingRoot, edit.path.slice(0, len))) {
        newPrefixLen = len;
        break;
      }
    }

    if (newPrefixLen !== -1) {
      const prefix = edit.path.slice(0, newPrefixLen);
      const groupKey = prefix.map((b) => b.toString('hex')).join('/');
      let g = newSubtreeGroups.get(groupKey);
      if (!g) {
        g = { prefix, putsByKey: new Map() };
        newSubtreeGroups.set(groupKey, g);
      }
      const keySeg = edit.key.kind === 'data' ? (edit.data ?? Buffer.alloc(0)) : catalogEntryKeySegment(edit.key);
      const entryKeyId = `${edit.path.map((b) => b.toString('hex')).join('/')}\0${keySeg.toString('hex')}`;
      g.putsByKey.set(entryKeyId, edit);
    } else {
      // Every segment of `edit.path` already exists in `existingRoot`: MUST use surgical `actionMode=1` Put!
      let fullPath: Buffer[];
      let value: Buffer;
      if (edit.key.kind === 'data') {
        // In HBAM (`HBAMSlot::S_SlotUnpack` 0x13e8f00), a `data` chunk stores its bytes as the final key segment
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
          throw new FmsWireError('capability-unsupported', 'Cannot perform surgical leaf put on empty key inside existing node');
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
      leafPutsByTarget.set(targetHex, { fullPath, targetKey, value });
    }
  }

  const newSubtrees: SafeWirePlan['newSubtrees'] = [];
  for (const { prefix, putsByKey } of newSubtreeGroups.values()) {
    const puts = [...putsByKey.values()];
    puts.sort((a, b) => {
      const c = cmpRawKey(a.path, b.path);
      if (c !== 0) return c;
      return Buffer.compare(catalogEntryKeySegment(a.key), catalogEntryKeySegment(b.key));
    });

    const parts: Buffer[] = [];
    const stack: Buffer[] = [];
    for (const edit of puts) {
      const relPath = edit.path.slice(prefix.length);
      let common = 0;
      while (common < stack.length && common < relPath.length && stack[common].equals(relPath[common])) {
        common++;
      }
      while (stack.length > common) {
        parts.push(Buffer.of(0x40));
        stack.pop();
      }
      for (let i = common; i < relPath.length; i++) {
        parts.push(encodePush(relPath[i]));
        stack.push(relPath[i]);
      }
      parts.push(encodePutChunk(edit));
    }
    while (stack.length > 0) {
      parts.push(Buffer.of(0x40));
      stack.pop();
    }

    const uploadOps = Buffer.concat(parts);
    const check = decodePayload(uploadOps, undefined, false);
    if (check.error) {
      throw new FmsWireError('protocol-malformed', `Generated invalid HBAM subtree upload stream: ${check.error.message}`);
    }
    newSubtrees.push({
      prefix,
      targetKey: encodeHbamKey(prefix),
      uploadOps,
    });
  }

  return {
    newSubtrees,
    leafPuts: [...leafPutsByTarget.values()],
    deletes: [...deletesByTarget.values()],
  };
}
