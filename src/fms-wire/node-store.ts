// Bounded per-session in-memory materialized HBAM node and table-chunk store.
// Strictly scoped to one authenticated remote browser binding; never shared across sessions or accounts.
import { Node, type Segment } from '../../vendor/fmp12-reader/src/index.ts';
import { FmsWireError } from './errors.ts';
import { mergeOpsIntoNode } from './hbam.ts';

export class FmsNodeStore {
  readonly root = new Node();
  private readonly maxBytes: number;
  private usedBytes = 0;
  private readonly tableRecordOps = new Map<number, { ops: Buffer[]; bytes: number }>();
  private readonly tableGlobalOps = new Map<number, { ops: Buffer[]; bytes: number }>();

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  get bytesUsed(): number {
    return this.usedBytes;
  }

  private account(deltaBytes: number): void {
    if (this.usedBytes + deltaBytes > this.maxBytes) {
      throw new FmsWireError('resource-limit', `Materialized remote cache (${this.usedBytes + deltaBytes} bytes) exceeds limit (${this.maxBytes})`);
    }
    this.usedBytes = Math.max(0, this.usedBytes + deltaBytes);
  }

  mergeSubtree(prefixSegments: readonly Segment[], opsBuffers: readonly Buffer[], byteCount: number): void {
    this.account(byteCount);
    mergeOpsIntoNode(this.root, prefixSegments, opsBuffers);
  }

  hasTableRecords(tableId: number): boolean {
    return this.tableRecordOps.has(tableId);
  }

  /**
   * Store or replace a table's materialized record ops.
   * Returns true if previously stored records existed and changed in content.
   */
  setTableRecords(tableId: number, opsBuffers: Buffer[], byteCount: number): boolean {
    const prev = this.tableRecordOps.get(tableId);
    const changed = prev !== undefined && (
      prev.bytes !== byteCount ||
      prev.ops.length !== opsBuffers.length ||
      prev.ops.some((buf, i) => Buffer.compare(buf, opsBuffers[i]!) !== 0)
    );
    const delta = byteCount - (prev?.bytes ?? 0);
    this.account(delta);
    this.tableRecordOps.set(tableId, { ops: opsBuffers, bytes: byteCount });
    return changed;
  }

  getTableRecords(tableId: number): readonly Buffer[] | undefined {
    return this.tableRecordOps.get(tableId)?.ops;
  }

  hasTableGlobals(tableId: number): boolean {
    return this.tableGlobalOps.has(tableId);
  }

  setTableGlobals(tableId: number, opsBuffers: Buffer[], byteCount: number): void {
    const prev = this.tableGlobalOps.get(tableId);
    const delta = byteCount - (prev?.bytes ?? 0);
    this.account(delta);
    this.tableGlobalOps.set(tableId, { ops: opsBuffers, bytes: byteCount });
  }

  getTableGlobals(tableId: number): readonly Buffer[] | undefined {
    return this.tableGlobalOps.get(tableId)?.ops;
  }

  clear(): void {
    this.root.children.clear();
    this.root.kv.clear();
    this.root.kvLong.length = 0;
    this.root.data.length = 0;
    this.root.segments.clear();
    this.tableRecordOps.clear();
    this.tableGlobalOps.clear();
    this.usedBytes = 0;
  }
}
