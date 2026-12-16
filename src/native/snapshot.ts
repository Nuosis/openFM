// One immutable, read-only generation of a hosted .fmp12 file.
import { closeSync, readSync } from 'node:fs';
import { FmpDatabase, FmpError, buildTree, encryptionInfo, metadataTree, pathValue, type BlockSource, type DateStyle, type Node, type Schema } from '../../vendor/fmp12-reader/src/index.ts';
import { buildCatalog } from './catalog.ts';
import { decodeSerialKey } from './encode.ts';
import { unwrapEarForWrite } from './ear.ts';
import { readSavedGlobals, type SavedGlobals } from './globals.ts';
import { Presentation } from './layouts.ts';
import { MediaCache, containerKey, imageKey, readSingleContainerBlob, readSingleContainerPayload, readSingleImageAsset, type ContainerPayload, type MediaAsset } from './media.ts';
import { scanTable } from './records.ts';
import { NativeError, type Cancellation, type Catalog, type CatalogTable, type Generation, type NativeRecord } from './types.ts';
import type { ReadSnapshot } from './read-snapshot.ts';
import { buildWriteCatalog, type WriteCatalog } from './write-catalog.ts';

/** Calculation and summary definitions of one field (server side only). */
export interface FieldDefinition {
  calculation?: { text: string; contextOccurrenceId?: number };
  summary?: { type: string; fieldId: number; running: boolean; restartFieldId?: number };
}

/** Raw security nodes for the auth layer only; never exposed through the public catalog. */
export interface SecurityNodes {
  accounts?: Node;
  privilegeSets?: Node;
  extendedPrivileges?: Node;
}

function fdSource(fd: number, size: number): BlockSource {
  return {
    size,
    read(offset, length) {
      const out = new Uint8Array(length);
      const got = readSync(fd, out, 0, length, offset);
      if (got !== length && offset + length <= size) throw new FmpError(`short read at offset ${offset}`);
      return out;
    },
    close: () => {},
  };
}

export class Snapshot implements ReadSnapshot {
  readonly database: string;
  readonly generation: Generation;
  private readonly fd: number;
  private readonly db: FmpDatabase;
  private readonly earKey?: string;
  private catalogCache?: Catalog;
  private rootNodeCache?: Node;
  private securityCache?: SecurityNodes;
  private presentationCache?: Presentation;
  private globalsCache?: SavedGlobals;
  private definitionsCache?: Map<number, Map<number, FieldDefinition>>;
  private writeCatalogCache?: WriteCatalog;
  private dateStyle?: DateStyle;
  private readonly media = new MediaCache(128, 16 * 1024 * 1024);
  private readonly onClosed?: () => void;
  private leases = 0;
  private retired = false;
  private closed = false;

  constructor(database: string, fd: number, generation: Generation, onClosed?: () => void, earKey?: string) {
    this.database = database;
    this.fd = fd;
    this.generation = generation;
    this.onClosed = onClosed;
    this.earKey = earKey;
    const source = fdSource(fd, generation.size);
    const enc = encryptionInfo(source);
    if (enc.encrypted && earKey === undefined) {
      throw new NativeError('ear-locked', 'Encrypted (EAR) file requires encryption key to unlock');
    }
    this.db = new FmpDatabase(source, enc.encrypted ? earKey : undefined);
    // Force schema decoding now so a parse failure refuses the file at open, not mid-request.
    void this.db.schema;
  }

  catalog(): Catalog {
    if (!this.catalogCache) {
      this.dateStyle = this.db.dateStyle;
      this.catalogCache = buildCatalog(this.db.schema, typeof this.dateStyle === 'string' ? this.dateStyle : this.dateStyle.order, this.rawPredicates());
    }
    return this.catalogCache;
  }

  /**
   * Raw relationship predicates ([3,251,5,rel].3): per relationship, whether every stored predicate has operator byte
   * 0 ('=') and two decodable field references, and how many there are.
   */
  private rawPredicates(): Map<number, { count: number; complete: boolean }> {
    const out = new Map<number, { count: number; complete: boolean }>();
    const rels = metadataTree(this.db.file).child(3, 251, 5);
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

  /**
   * Layouts, portals, value lists and themes of this generation (CP1). Unfiltered: callers must apply
   * src/auth/presentation-policy.ts before exposing anything.
   */
  presentation(cancel?: Cancellation): Presentation {
    this.assertOpen();
    cancel?.check();
    // Built once per generation; a build that finishes past the deadline is kept for later requests, but this request
    // still fails with the explicit cancellation error rather than a late success (review CP13-6).
    this.presentationCache ??= new Presentation(this.db, this.catalog(), cancel);
    cancel?.check();
    return this.presentationCache;
  }

  /** The file's saved global values (read-only session globals start from these; C1a never edits them). */
  savedGlobals(): SavedGlobals {
    this.assertOpen();
    if (!this.globalsCache) {
      const catalog = this.catalog();
      this.globalsCache = readSavedGlobals(this.db, catalog, this.dateStyle!);
    }
    return this.globalsCache;
  }

  /**
   * Server-side field definitions for the client calculation service (CP2): calculation text with its context
   * occurrence, and summary definitions. Formula text is design data: never send it to clients without an inspect grant.
   */
  fieldDefinitions(): Map<number, Map<number, FieldDefinition>> {
    this.assertOpen();
    if (!this.definitionsCache) {
      const out = new Map<number, Map<number, FieldDefinition>>();
      for (const t of this.db.schema.tables) {
        const m = new Map<number, FieldDefinition>();
        for (const f of t.fields) {
          const d: FieldDefinition = {};
          if (f.kind === 'calculation' && f.calculation !== undefined) d.calculation = { text: f.calculation, contextOccurrenceId: f.calculationContextId };
          if (f.kind === 'summary' && f.summary) d.summary = { type: f.summary.type, fieldId: f.summary.fieldId, running: !!f.summary.running, restartFieldId: f.summary.restartFieldId };
          if (d.calculation || d.summary) m.set(f.id, d);
        }
        out.set(t.id, m);
      }
      this.definitionsCache = out;
    }
    return this.definitionsCache;
  }

  /**
   * The reader's full decoded schema (scripts, value lists, field options, relationships) for design inspection
   * (C1b B4, src/read/inspect.ts) only. Callers must have design admission; it is never serialized wholesale.
   */
  designSchema(): Schema {
    this.assertOpen();
    return this.db.schema;
  }

  /** Root metadata tree node for design verification and in-memory dry-run previews. */
  rootNode(): Node {
    this.assertOpen();
    this.rootNodeCache ??= metadataTree(this.db.file);
    return this.rootNodeCache;
  }

  /** Raw account/privilege/extended-privilege trees ([23,1,5], [23,2,5], [23,3,5]). */
  security(): SecurityNodes {
    if (!this.securityCache) {
      const file = this.db.file;
      const read = (prefix: number[]) => buildTree(file, () => true, file.chunks(undefined, prefix)).child(...prefix);
      this.securityCache = { accounts: read([23, 1, 5]), privilegeSets: read([23, 2, 5]), extendedPrivileges: read([23, 3, 5]) };
    }
    return this.securityCache;
  }

  /**
   * Private server-side raw+decoded write catalog for R6 preflight (src/native/write-plan.ts).
   * Never exposed through public catalog(), OData $metadata, or client API responses.
   */
  writeCatalog(): WriteCatalog {
    this.assertOpen();
    this.writeCatalogCache ??= buildWriteCatalog(this.db.file, this.db.schema);
    return this.writeCatalogCache;
  }

  /**
   * Server-side read of the immutable generation's raw bytes for R6 write preflight.
   * Always returns a freshly allocated Buffer and never mutates the generation fd or clone.
   */
  readRawBytes(): Buffer {
    this.assertOpen();
    const size = this.generation.size;
    const buf = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const got = readSync(this.fd, buf, offset, size - offset, offset);
      if (got <= 0) throw new NativeError('short-read', `short read at offset ${offset} of ${size}`);
      offset += got;
    }
    return buf;
  }

  /** Return a decrypted HBAM7 working buffer for write preflight when this generation is EAR-encrypted. */
  unwrapRawBytes(raw: Buffer): Buffer {
    return this.earKey !== undefined ? unwrapEarForWrite(raw, this.earKey).plainBytes : raw;
  }

  /**
   * Server-side streaming scan of raw stored text and decoded key-252 modification count (ROWMODID)
   * for R6 preflight (exact decimal uniqueness scans, proposed-row assembly, version checks).
   */
  *rawRecordsWithMeta(tableId: number, cancel?: Cancellation): Generator<{ id: number; modId?: number; values: Map<number, string[]> }> {
    this.assertOpen();
    const table = this.table(tableId);
    const ids = new Set(table.fields.map((f) => f.id));
    let n = 0;
    cancel?.check();
    for (const raw of this.db.rawRecords(table.id)) {
      if (++n % 256 === 0) cancel?.check();
      const values = new Map<number, string[]>();
      for (const [fieldId, reps] of raw.values) if (ids.has(fieldId)) values.set(fieldId, reps);
      let modId: number | undefined = raw.meta ? undefined : 0;
      if (raw.meta) {
        try {
          modId = decodeSerialKey(raw.meta);
        } catch {
          modId = undefined;
        }
      }
      yield { id: raw.id, values, ...(modId !== undefined ? { modId } : {}) };
    }
  }

  table(tableId: number): CatalogTable {
    const t = this.catalog().tables.find((x) => x.id === tableId);
    if (!t) throw new NativeError('no-table', `no table ${tableId}`);
    return t;
  }

  *scan(tableId: number, cancel: Cancellation): Generator<NativeRecord> {
    this.assertOpen();
    const table = this.table(tableId);
    this.catalog();
    yield* scanTable(this.db, table, this.dateStyle!, cancel);
  }

  /**
   * Stored text exactly as the reader decodes it (before typing), per record id and field id. The client shows
   * numbers "as entered" when a layout object has no number format (e.g. ".1"), which canonical decimals lose.
   */
  *scanText(tableId: number, cancel: Cancellation): Generator<{ id: number; values: Map<number, string[]> }> {
    this.assertOpen();
    const table = this.table(tableId);
    const ids = new Set(table.fields.map((f) => f.id));
    let n = 0;
    cancel.check();
    for (const raw of this.db.rawRecords(table.id)) {
      if (++n % 256 === 0) cancel.check();
      const values = new Map<number, string[]>();
      for (const [fieldId, reps] of raw.values) if (ids.has(fieldId)) values.set(fieldId, reps);
      yield { id: raw.id, values };
    }
  }

  record(tableId: number, id: number, cancel: Cancellation): NativeRecord | undefined {
    for (const r of this.scan(tableId, cancel)) {
      if (r.id === id) return r;
      if (r.id > id) return undefined; // records stream in ascending id order
    }
    return undefined;
  }

  /** Web-safe image of container blob [tableId, 31, 5, blobId]; reads only that subtree, cached per generation. */
  readContainerBlob(tableId: number, blobId: number): MediaAsset | undefined {
    this.assertOpen();
    return this.cachedMedia(containerKey(tableId, blobId), () => readSingleContainerBlob(this.db.file, tableId, blobId));
  }

  /** Container payload (image, PDF, or downloadable file) of [tableId, 31, 5, blobId]. */
  readContainerPayload(tableId: number, blobId: number, opts?: { download?: boolean }): ContainerPayload | undefined {
    this.assertOpen();
    return readSingleContainerPayload(this.db.file, tableId, blobId, opts);
  }

  /** Web-safe image of image-library entry [31, 5, imageId]; reads only that subtree, cached per generation. */
  readImageAsset(imageId: number): MediaAsset | undefined {
    this.assertOpen();
    return this.cachedMedia(imageKey(imageId), () => readSingleImageAsset(this.db.file, imageId));
  }

  private cachedMedia(key: string, load: () => MediaAsset | undefined): MediaAsset | undefined {
    const hit = this.media.get(key);
    if (hit !== undefined) return hit ?? undefined;
    const asset = load();
    this.assertOpen();
    this.media.set(key, asset ?? null);
    return asset;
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

  /** No new leases; closes once in-flight requests finish. */
  retire(): void {
    this.retired = true;
    if (this.leases === 0) this.close();
  }

  get isRetired(): boolean {
    return this.retired;
  }

  private assertOpen(): void {
    if (this.closed) throw new NativeError('closed', `${this.database} generation ${this.generation.seq} is closed`);
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.media.clear();
    try {
      closeSync(this.fd);
    } catch {
      /* already closed */
    }
    this.onClosed?.();
  }
}
