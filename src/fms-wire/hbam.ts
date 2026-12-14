// FileMaker HBAM key encoding and opcode-stream unpacking for RCDownloadWithLock (0x5a).
import { decodePayload, Node, segmentOf, type Chunk, type Segment } from '../../vendor/fmp12-reader/src/index.ts';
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
    const { chunks, error } = decodePayload(ops);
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
    const { chunks, error } = decodePayload(ops);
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
