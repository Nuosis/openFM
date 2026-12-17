// Shared read-only snapshot interface implemented by both local Snapshot (src/native/snapshot.ts)
// and remote FmsHttpSnapshot (src/fms-http/metadata.ts). Disk writer paths stay on local Snapshot/Host only.
import type { Node, Schema } from '../../vendor/fmp12-reader/src/index.ts';
import type { SavedGlobals } from './globals.ts';
import type { Presentation } from './layouts.ts';
import type { ContainerPayload, MediaAsset } from './media.ts';
import type { FieldDefinition, SecurityNodes } from './snapshot.ts';
import type { Cancellation, Catalog, CatalogTable, Generation, NativeRecord } from './types.ts';

export interface ReadSnapshot {
  readonly database: string;
  readonly generation: Generation;
  readonly isRetired: boolean;
  /** True when synthesized from remote FileMaker Server official HTTPS APIs (Data API / OData v4). */
  readonly isRemoteHttp?: true;

  catalog(): Catalog;
  presentation(cancel?: Cancellation): Presentation;
  savedGlobals(): SavedGlobals;
  fieldDefinitions(): Map<number, Map<number, FieldDefinition>>;
  designSchema(): Schema;
  rootNode?(): Node;
  readRawBytes?(): Buffer;
  security(): SecurityNodes;
  table(tableId: number): CatalogTable;
  scan(tableId: number, cancel: Cancellation): Generator<NativeRecord>;
  scanText(tableId: number, cancel: Cancellation): Generator<{ id: number; values: Map<number, string[]> }>;
  record(tableId: number, id: number, cancel: Cancellation): NativeRecord | undefined;
  lease(): () => void;
  retire(): void;

  /** Optional async pre-materialization hooks for remote wire snapshots (called before sync publishTwoPhase). */
  prepareTable?(tableId: number): Promise<boolean | void>;
  prepareForLayout?(layoutId: number): Promise<boolean | void>;
  isTableOversized?(tableId: number): boolean;
  onMaterializationChanged?(fn: () => void): () => void;

  /** Web-safe image of container blob [tableId, 31, 5, blobId] (src/native/media.ts); remote snapshots answer only cached entries. */
  readContainerBlob?(tableId: number, blobId: number): MediaAsset | undefined;
  /** Container payload (image, PDF, or downloadable file) of [tableId, 31, 5, blobId]. */
  readContainerPayload?(tableId: number, blobId: number, opts?: { download?: boolean }): ContainerPayload | undefined;
  /** Web-safe image of image-library entry [31, 5, imageId]; remote snapshots answer only cached entries. */
  readImageAsset?(imageId: number): MediaAsset | undefined;
  /** Remote snapshots: download (bounded, cached, deduplicated) and extract one container blob. */
  fetchContainerBlob?(tableId: number, blobId: number): Promise<MediaAsset | undefined>;
  /** Remote snapshots: download (bounded) and extract one container payload (image, PDF, or downloadable file). */
  fetchContainerPayload?(tableId: number, blobId: number, opts?: { download?: boolean }): Promise<ContainerPayload | undefined>;
  /** Remote snapshots: download (bounded, cached, deduplicated) and extract one image-library entry. */
  fetchImageAsset?(imageId: number): Promise<MediaAsset | undefined>;
}
