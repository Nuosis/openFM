// Remote ReadSnapshot backed by a live authenticated FmsWireClient and bounded FmsNodeStore.
import {
  Node,
  inferDateOrder,
  inferDatePadding,
  pathValue,
  readGlobalsFromChunks,
  readRecordsFromChunks,
  readSchemaFromTree,
  type DateOrder,
  type DateStyle,
  type Header,
  type RawRecord,
  type Schema,
} from '../../vendor/fmp12-reader/src/index.ts';
import { buildCatalog } from '../native/catalog.ts';
import { readSavedGlobalsFromMap, type SavedGlobals } from '../native/globals.ts';
import { Presentation } from '../native/layouts.ts';
import { MediaCache, containerKey, imageKey, readSingleBlobFromNode, readSinglePayloadFromNode, type ContainerPayload, type MediaAsset } from '../native/media.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';
import { scanRawRecords } from '../native/records.ts';
import type { FieldDefinition, SecurityNodes } from '../native/snapshot.ts';
import { NativeError, type Cancellation, type Catalog, type CatalogTable, type Generation, type NativeRecord } from '../native/types.ts';
import { invalidateResolver } from '../read/relationships.ts';
import type { FmsWireClient } from './client.ts';
import { FmsWireError } from './errors.ts';
import { downloadCompleteSubtree, encodeHbamKey, encodePathInt, mergeOpsIntoNode, opsToChunks } from './hbam.ts';
import { FmsNodeStore } from './node-store.ts';
import type { FmsWireLimitsConfig } from './types.ts';

const METADATA_ROOT_KEYS: readonly number[] = [2, 3, 4, 6, 16, 17, 23, 25, 32, 33, 64, 65];

export class FmsWireSnapshot implements ReadSnapshot {
  readonly database: string;
  readonly generation: Generation;
  private readonly client: FmsWireClient;
  private readonly limits: FmsWireLimitsConfig;
  private readonly store: FmsNodeStore;
  private readonly schema: Schema;
  private catalogCache?: Catalog;
  private presentationCache?: Presentation;
  private globalsCache?: SavedGlobals;
  private definitionsCache?: Map<number, Map<number, FieldDefinition>>;
  private dateStyleCache?: DateStyle;
  private dateStyleConfirmed = false;
  private readonly inFlightTables = new Map<number, Promise<boolean>>();
  /** Tables whose record subtree exceeded `maxSubtreeBytes`; their records are served by paged remote reads. */
  private readonly oversizedTables = new Set<number>();
  private readonly materializationListeners = new Set<() => void>();
  private readonly media = new MediaCache(128, 16 * 1024 * 1024);
  private readonly inFlightMedia = new Map<string, Promise<MediaAsset | undefined>>();
  private readonly unsubDisconnect: () => void;
  private leases = 0;
  private retired = false;
  private closed = false;

  private constructor(
    database: string,
    generation: Generation,
    client: FmsWireClient,
    limits: FmsWireLimitsConfig,
    store: FmsNodeStore,
    schema: Schema,
  ) {
    this.database = database;
    this.generation = generation;
    this.client = client;
    this.limits = limits;
    this.store = store;
    this.schema = schema;
    this.unsubDisconnect = client.onDisconnect(() => {
      this.retire();
    });
  }

  /**
   * Materialize metadata, table field definitions, and saved globals for an already-authenticated FmsWireClient.
   */
  static async create(
    database: string,
    client: FmsWireClient,
    limits: FmsWireLimitsConfig,
    seq = 1,
  ): Promise<FmsWireSnapshot> {
    const store = new FmsNodeStore(limits.maxMaterializedBytes);
    for (const rootId of METADATA_ROOT_KEYS) {
      const key = encodeHbamKey([rootId]);
      const dl = await downloadCompleteSubtree(client, key, limits.maxSubtreeBytes);
      if (dl.status === 2 && dl.opsBuffers.length > 0) {
        store.mergeSubtree([rootId], dl.opsBuffers, dl.totalBytes);
      }
    }
    // Download each base table's field definitions ([tableId, 3])
    for (const [tableId] of store.root.child(3, 16, 5)?.numbered() ?? []) {
      const key = encodeHbamKey([tableId, 3]);
      const dl = await downloadCompleteSubtree(client, key, limits.maxSubtreeBytes);
      if (dl.status === 2 && dl.opsBuffers.length > 0) {
        store.mergeSubtree([tableId, 3], dl.opsBuffers, dl.totalBytes);
      }
    }
    const header: Header = {
      format: 'fmp12',
      version: client.connectionMetadata?.serverInfo.version ?? 'FMS',
      blockSize: 4096,
      pageCount: 0,
      rootBlock: 0,
      encrypted: false,
    };
    const schema = readSchemaFromTree(store.root, header);
    // Preload saved globals ([tableId, 8]) for tables that define global fields
    for (const table of schema.tables) {
      if (!table.fields.some((f) => f.options?.global)) continue;
      const key = encodeHbamKey([table.id, 8]);
      const dl = await downloadCompleteSubtree(client, key, limits.maxSubtreeBytes);
      store.setTableGlobals(table.id, dl.status === 2 ? dl.opsBuffers : [], dl.totalBytes);
    }
    const generation: Generation = {
      seq,
      mtimeMs: Date.now(),
      size: store.bytesUsed,
      inode: 0,
      openedAt: new Date().toISOString(),
    };
    const snap = new FmsWireSnapshot(database, generation, client, limits, store, schema);
    // B3: if saved globals did not provide stored date samples, sample date-bearing tables so dateOrder is inferred
    // from real stored dates before any catalog/view response is cached.
    await snap.ensureDateOrderEvidence();
    return snap;
  }

  /** Sample stored date fields when globals did not establish an unambiguous date order. */
  private async ensureDateOrderEvidence(): Promise<void> {
    this.resolveDateStyle();
    if (this.dateStyleConfirmed) return;
    for (const table of this.schema.tables) {
      const hasDate = table.fields.some((f) => f.type === 'date' || f.type === 'timestamp');
      if (!hasDate) continue;
      try {
        await this.prepareTable(table.id, false);
      } catch {
        // Bounded sampling: skip tables that exceed limits and continue checking other date tables.
        continue;
      }
      this.resolveDateStyle();
      if (this.dateStyleConfirmed) break;
    }
  }

  /** Subscribe to notifications when already-materialized table records change on refresh. */
  onMaterializationChanged(fn: () => void): () => void {
    this.materializationListeners.add(fn);
    return () => { this.materializationListeners.delete(fn); };
  }

  /** Async materialization of a base table's records ([tableId, 5]) prior to synchronous ReadService calls. */
  async prepareTable(tableId: number, forceRefresh = false): Promise<boolean> {
    this.assertOpen();
    if (!this.client.isConnected) {
      this.retire();
      throw new NativeError('closed', `${this.database} remote FMS connection closed`);
    }
    if (!forceRefresh && this.store.hasTableRecords(tableId)) return false;
    // A table already known to exceed the subtree budget is not re-downloaded on every view open; callers page it
    // remotely (isTableOversized).
    if (this.oversizedTables.has(tableId)) return false;
    let pending = this.inFlightTables.get(tableId);
    if (!pending) {
      pending = (async () => {
        const key = encodeHbamKey([tableId, 5]);
        let dl: Awaited<ReturnType<typeof downloadCompleteSubtree>>;
        try {
          dl = await downloadCompleteSubtree(this.client, key, this.limits.maxSubtreeBytes);
        } catch (e) {
          if (e instanceof FmsWireError && e.code === 'resource-limit') {
            this.oversizedTables.add(tableId);
            return false;
          }
          throw e;
        }
        // setTableRecords still enforces maxMaterializedBytes for tables that fit the subtree budget.
        const changed = this.store.setTableRecords(tableId, dl.status === 2 ? dl.opsBuffers : [], dl.totalBytes);
        // Always invalidate cached Resolver so newly loaded or refreshed records are visible immediately (B2).
        invalidateResolver(this);
        // Re-evaluate date style if it was not yet confirmed from stored records
        if (!this.dateStyleConfirmed) {
          const prev = this.dateStyleCache;
          this.dateStyleCache = undefined;
          const next = this.resolveDateStyle();
          if (prev !== undefined && JSON.stringify(prev) !== JSON.stringify(next)) {
            this.catalogCache = undefined;
          }
        }
        if (changed) {
          for (const fn of this.materializationListeners) {
            try { fn(); } catch { /* ignore listener errors */ }
          }
        }
        return changed;
      })().finally(() => {
        this.inFlightTables.delete(tableId);
      });
      this.inFlightTables.set(tableId, pending);
    }
    return await pending;
  }

  /** True when the table's record subtree exceeded `maxSubtreeBytes`; page its records via `remoteFetchPage`. */
  isTableOversized(tableId: number): boolean {
    return this.oversizedTables.has(tableId);
  }

  /**
   * Pre-materialize the base table, all related field/portal/value-list occurrence tables, and any intermediate
   * relationship-graph tables required to evaluate a layout. Always refreshes tables from FMS so concurrent native
   * edits are visible on new views (B1 + B2). Returns true if any previously materialized table changed.
   */
  async prepareForLayout(layoutId: number): Promise<boolean> {
    this.assertOpen();
    if (!this.client.isConnected) {
      this.retire();
      throw new NativeError('closed', `${this.database} remote FMS connection closed`);
    }
    const pres = this.presentation();
    const design = pres.design(layoutId);
    if (!design) return false;
    const render = design.render;
    const cat = this.catalog();
    const occById = new Map(cat.occurrences.map((o) => [o.id, o]));
    const neededTables = new Set<number>();
    const targetOccs = new Set<number>();
    if (render.tableId !== undefined) neededTables.add(render.tableId);
    if (render.occurrenceId !== undefined) targetOccs.add(render.occurrenceId);

    const addOcc = (occId?: number) => {
      if (occId === undefined) return;
      targetOccs.add(occId);
      const occ = occById.get(occId);
      if (occ?.local) neededTables.add(occ.tableId);
    };

    const walk = (objs: typeof render.objects) => {
      for (const o of objs) {
        if (o.binding) addOcc(o.binding.occurrenceId);
        if (o.portal) addOcc(o.portal.occurrenceId);
        if (o.children?.length) walk(o.children);
      }
    };
    walk(render.objects);

    for (const vl of pres.catalog().valueLists) {
      if (vl.field) {
        addOcc(vl.field.occurrenceId);
        if (vl.field.relatedFromId !== undefined) addOcc(vl.field.relatedFromId);
      }
    }

    // Include intermediate occurrence tables along relationship paths from the layout occurrence
    if (render.occurrenceId !== undefined && targetOccs.size > 1) {
      const adj = new Map<number, number[]>();
      for (const r of cat.relationships) {
        const l = adj.get(r.leftOccurrenceId) ?? [];
        l.push(r.rightOccurrenceId);
        adj.set(r.leftOccurrenceId, l);
        const rr = adj.get(r.rightOccurrenceId) ?? [];
        rr.push(r.leftOccurrenceId);
        adj.set(r.rightOccurrenceId, rr);
      }
      const parent = new Map<number, number | null>([[render.occurrenceId, null]]);
      const q: number[] = [render.occurrenceId];
      while (q.length > 0) {
        const cur = q.shift()!;
        for (const nxt of adj.get(cur) ?? []) {
          if (!parent.has(nxt)) {
            parent.set(nxt, cur);
            q.push(nxt);
          }
        }
      }
      for (const occId of targetOccs) {
        let cur: number | null | undefined = occId;
        while (cur !== undefined && cur !== null) {
          const occ = occById.get(cur);
          if (occ?.local) neededTables.add(occ.tableId);
          cur = parent.get(cur);
        }
      }
    }

    let changed = false;
    for (const tableId of neededTables) {
      if (await this.prepareTable(tableId, true)) changed = true;
    }
    return changed;
  }

  private resolveDateStyle(): DateStyle {
    if (this.dateStyleConfirmed && this.dateStyleCache) return this.dateStyleCache;
    const samples: string[] = [];
    for (const table of this.schema.tables) {
      const dateFields = table.fields.filter((f) => f.type === 'date' || f.type === 'timestamp');
      if (!dateFields.length) continue;
      const globals = this.rawGlobals(table.id);
      for (const f of dateFields) {
        for (const v of globals.get(f.id) ?? []) samples.push(v);
      }
      const ops = this.store.getTableRecords(table.id);
      if (ops?.length) {
        const dateFieldIds = new Set(dateFields.map((f) => f.id));
        const prefix = [encodePathInt(table.id), encodePathInt(5)];
        let count = 0;
        for (const r of readRecordsFromChunks(opsToChunks(prefix, ops), table.id, dateFieldIds)) {
          for (const f of dateFields) {
            for (const v of r.values.get(f.id) ?? []) samples.push(v);
          }
          if (++count >= 200) break;
        }
      }
    }
    let order: DateOrder = 'MDY';
    try {
      order = inferDateOrder(samples);
    } catch {
      order = 'MDY';
    }
    const style: DateStyle = inferDatePadding(samples) ? { order, padded: true } : order;
    this.dateStyleCache = style;
    const hasUnambiguousSample = samples.some((s) => {
      const m = s.trim().match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
      if (!m) return false;
      const a = Number(m[1]);
      const b = Number(m[2]);
      return (a > 12 && b <= 12) || (b > 12 && a <= 12);
    });
    const allDateTablesLoaded = this.schema.tables
      .filter((t) => t.fields.some((f) => f.type === 'date' || f.type === 'timestamp'))
      .every((t) => this.store.hasTableRecords(t.id));
    if (hasUnambiguousSample || allDateTablesLoaded) {
      this.dateStyleConfirmed = true;
    }
    return style;
  }

  private rawPredicates(): Map<number, { count: number; complete: boolean }> {
    const out = new Map<number, { count: number; complete: boolean }>();
    const rels = this.store.root.child(3, 251, 5);
    const ref = (b: Uint8Array, at: number) => {
      const len = b[at + 1];
      if (len === undefined || at + 2 + len > b.length) return { ok: false, next: b.length };
      return { ok: pathValue(b.subarray(at + 2, at + 2 + len)) !== undefined, next: at + 2 + len };
    };
    for (const [id, r] of rels?.numbered() ?? []) {
      const preds = [...(r.child(3)?.kv.values() ?? [])];
      const complete = preds.length > 0 && preds.every((p) => {
        if (p[0] !== 0) return false;
        const l = ref(p, 1);
        const rr = ref(p, l.next);
        return l.ok && rr.ok;
      });
      out.set(id, { count: preds.length, complete });
    }
    return out;
  }

  catalog(): Catalog {
    this.assertOpen();
    if (!this.catalogCache) {
      const ds = this.resolveDateStyle();
      this.catalogCache = buildCatalog(this.schema, typeof ds === 'string' ? ds : ds.order, this.rawPredicates());
    }
    return this.catalogCache;
  }

  presentation(cancel?: Cancellation): Presentation {
    this.assertOpen();
    cancel?.check();
    this.presentationCache ??= Presentation.fromTree(this.store.root, this.schema, this.catalog(), cancel);
    cancel?.check();
    return this.presentationCache;
  }

  private rawGlobals(tableId: number): Map<number, string[]> {
    const ops = this.store.getTableGlobals(tableId);
    if (!ops?.length) return new Map();
    const table = this.schema.tables.find((t) => t.id === tableId);
    if (!table) return new Map();
    const fieldIds = new Set(table.fields.filter((f) => f.options?.global).map((f) => f.id));
    if (!fieldIds.size) return new Map();
    const prefix = [encodePathInt(tableId), encodePathInt(8)];
    return readGlobalsFromChunks(opsToChunks(prefix, ops), tableId, fieldIds);
  }

  savedGlobals(): SavedGlobals {
    this.assertOpen();
    if (!this.globalsCache) {
      const catalog = this.catalog();
      const map = new Map<number, Map<number, string[]>>();
      for (const t of catalog.tables) {
        if (t.fields.some((f) => f.global)) map.set(t.id, this.rawGlobals(t.id));
      }
      this.globalsCache = readSavedGlobalsFromMap(map, catalog, this.resolveDateStyle());
    }
    return this.globalsCache;
  }

  fieldDefinitions(): Map<number, Map<number, FieldDefinition>> {
    this.assertOpen();
    if (!this.definitionsCache) {
      const out = new Map<number, Map<number, FieldDefinition>>();
      for (const t of this.schema.tables) {
        const m = new Map<number, FieldDefinition>();
        for (const f of t.fields) {
          const d: FieldDefinition = {};
          if (f.kind === 'calculation' && f.calculation !== undefined) {
            d.calculation = { text: f.calculation, contextOccurrenceId: f.calculationContextId };
          }
          if (f.kind === 'summary' && f.summary) {
            d.summary = { type: f.summary.type, fieldId: f.summary.fieldId, running: !!f.summary.running, restartFieldId: f.summary.restartFieldId };
          }
          if (d.calculation || d.summary) m.set(f.id, d);
        }
        out.set(t.id, m);
      }
      this.definitionsCache = out;
    }
    return this.definitionsCache;
  }

  designSchema(): Schema {
    this.assertOpen();
    return this.schema;
  }

  security(): SecurityNodes {
    this.assertOpen();
    return {
      accounts: this.store.root.child(23, 1, 5),
      privilegeSets: this.store.root.child(23, 2, 5),
      extendedPrivileges: this.store.root.child(23, 3, 5),
    };
  }

  table(tableId: number): CatalogTable {
    const t = this.catalog().tables.find((x) => x.id === tableId);
    if (!t) throw new NativeError('no-table', `no table ${tableId}`);
    return t;
  }

  private *rawRecords(tableId: number): Generator<RawRecord> {
    const ops = this.store.getTableRecords(tableId);
    if (!ops?.length) return;
    const table = this.table(tableId);
    const ids = new Set(table.fields.map((f) => f.id));
    const prefix = [encodePathInt(tableId), encodePathInt(5)];
    yield* readRecordsFromChunks(opsToChunks(prefix, ops), tableId, ids);
  }

  *scan(tableId: number, cancel: Cancellation): Generator<NativeRecord> {
    this.assertOpen();
    const table = this.table(tableId);
    yield* scanRawRecords(this.rawRecords(table.id), table, this.resolveDateStyle(), cancel);
  }

  *scanText(tableId: number, cancel: Cancellation): Generator<{ id: number; values: Map<number, string[]> }> {
    this.assertOpen();
    const table = this.table(tableId);
    const ids = new Set(table.fields.map((f) => f.id));
    let n = 0;
    cancel.check();
    for (const raw of this.rawRecords(table.id)) {
      if (++n % 256 === 0) cancel.check();
      const values = new Map<number, string[]>();
      for (const [fieldId, reps] of raw.values) if (ids.has(fieldId)) values.set(fieldId, reps);
      yield { id: raw.id, values };
    }
  }

  record(tableId: number, id: number, cancel: Cancellation): NativeRecord | undefined {
    for (const r of this.scan(tableId, cancel)) {
      if (r.id === id) return r;
      if (r.id > id) return undefined;
    }
    return undefined;
  }

  lease(): () => void {
    this.assertOpen();
    this.leases++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.leases--;
      if (this.retired && this.leases === 0) this.close();
    };
  }

  retire(): void {
    this.retired = true;
    if (this.leases === 0) this.close();
  }

  get isRetired(): boolean {
    return this.retired || this.closed || !this.client.isConnected;
  }

  /** Cached web-safe image of container blob [tableId, 31, 5, blobId] (undefined until fetchContainerBlob ran). */
  readContainerBlob(tableId: number, blobId: number): MediaAsset | undefined {
    this.assertOpen();
    return this.media.get(containerKey(tableId, blobId)) ?? undefined;
  }

  /** Cached web-safe image of image-library entry [31, 5, imageId] (undefined until fetchImageAsset ran). */
  readImageAsset(imageId: number): MediaAsset | undefined {
    this.assertOpen();
    return this.media.get(imageKey(imageId)) ?? undefined;
  }

  /** Download only [tableId, 31, 5, blobId] from FMS and extract its web-safe image. */
  fetchContainerBlob(tableId: number, blobId: number): Promise<MediaAsset | undefined> {
    return this.fetchMedia(containerKey(tableId, blobId), [tableId, 31, 5, blobId]);
  }

  /** Download only [tableId, 31, 5, blobId] from FMS and extract image, PDF, or downloadable file payload. */
  async fetchContainerPayload(tableId: number, blobId: number, opts?: { download?: boolean }): Promise<ContainerPayload | undefined> {
    this.assertOpen();
    if (!Number.isSafeInteger(tableId) || tableId <= 0 || !Number.isSafeInteger(blobId) || blobId <= 0) return undefined;
    let dl: Awaited<ReturnType<typeof downloadCompleteSubtree>>;
    try {
      dl = await downloadCompleteSubtree(this.client, encodeHbamKey([tableId, 31, 5, blobId]), Math.min(this.limits.maxSubtreeBytes, 24 * 1024 * 1024));
    } catch (e) {
      if (e instanceof FmsWireError && e.code === 'resource-limit') return undefined;
      throw e;
    }
    this.assertOpen();
    if (dl.status !== 2 || dl.opsBuffers.length === 0) return undefined;
    const blob = new Node();
    mergeOpsIntoNode(blob, [], dl.opsBuffers);
    return readSinglePayloadFromNode(blobId, blob, opts);
  }

  /** Download only [31, 5, imageId] from FMS and extract its web-safe image. */
  fetchImageAsset(imageId: number): Promise<MediaAsset | undefined> {
    return this.fetchMedia(imageKey(imageId), [31, 5, imageId]);
  }

  private async fetchMedia(key: string, path: number[]): Promise<MediaAsset | undefined> {
    this.assertOpen();
    if (!path.every((n) => Number.isSafeInteger(n) && n > 0)) return undefined;
    const hit = this.media.get(key);
    if (hit !== undefined) return hit ?? undefined;
    let pending = this.inFlightMedia.get(key);
    if (!pending) {
      pending = (async () => {
        const id = path[path.length - 1];
        let dl: Awaited<ReturnType<typeof downloadCompleteSubtree>>;
        try {
          dl = await downloadCompleteSubtree(this.client, encodeHbamKey(path), Math.min(this.limits.maxSubtreeBytes, 12 * 1024 * 1024));
        } catch (e) {
          // An oversized blob is refused like any non-servable one; transport failures propagate uncached.
          if (e instanceof FmsWireError && e.code === 'resource-limit') {
            this.assertOpen();
            this.media.set(key, null);
            return undefined;
          }
          throw e;
        }
        this.assertOpen();
        let asset: MediaAsset | undefined;
        if (dl.status === 2 && dl.opsBuffers.length > 0) {
          // Only this one blob's subtree: a temporary tree, never merged into the snapshot's node store.
          const blob = new Node();
          mergeOpsIntoNode(blob, [], dl.opsBuffers);
          asset = readSingleBlobFromNode(id, blob);
        }
        this.media.set(key, asset ?? null);
        return asset;
      })().finally(() => {
        this.inFlightMedia.delete(key);
      });
      this.inFlightMedia.set(key, pending);
    }
    const out = await pending;
    this.assertOpen();
    return out;
  }

  /** Expose the materialized HBAM Node tree for tree-based catalog/design planning. */
  rootNode() {
    this.assertOpen();
    return this.store.root;
  }

  private assertOpen(): void {
    if (this.closed || !this.client.isConnected) throw new NativeError('closed', `${this.database} remote snapshot is closed`);
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubDisconnect();
    this.materializationListeners.clear();
    this.media.clear();
    this.inFlightMedia.clear();
    invalidateResolver(this);
    this.store.clear();
  }
}
