// Layout-level and theme design operations: upsert_layout (create / duplicate / update), delete_layout,
// reorder_layouts (with folder creation), update_layout_parts, update_theme_style.
//
// Native paths (checked on Flicks, Charts and PortalSec):
//   [4, 1]            k0 = highest layout id (serial), k4 = u32 count, k252 = mod count
//   [4, 1, 1]         name index: kvlong collation weights + 00 00 00 (+ id bytes for a repeated name) -> serial id
//   [4, 1, 3]         display order: kvlong u32 position 1..n -> serial id (layouts, folders, folder ends, separators)
//   [4, 1, 7, L]      per-entry summary: k2 { 2 TO + 0x104000, 3 menu set }, k16 name, k48, k240 kind, k241 views
//   [4, 5, L]         k2/seg 2 settings protobuf (2 TO, 8 width), k11 theme [len][id], k16 name, k241 views,
//                     k252 mod count, [3, n] parts (k2 protobuf, k7 top-level objects in the part), [48] triggers
//   [6, 5, T, 22]     compiled theme style sheet (see vendor/fmp12-reader/src/styles.ts)
// k240 on summaries ends in 5 (folder, open), 1 (folder), 2 (folder end, named "--"); see schema.ts entryKind.

import { Node } from '../../vendor/fmp12-reader/src/index.ts';
import { Pb } from '../../vendor/fmp12-reader/src/proto.ts';
import { catalogCollationWeights, type CatalogEdit } from './catalog-chunks.ts';
import {
  CssEncodeError,
  LAYOUT_TRIGGER_EVENTS,
  cssToStyleProps,
  emitLayoutBlobEdits,
  fontLookupFor,
  getLayoutBlobState,
  layoutInfoOf,
  layoutNodeOf,
  layoutRegistry,
  lpFirstId,
  lpId,
  mergeStyleRules,
  nodeBlob,
  pbBytes,
  pbDouble,
  pbVarint,
  resolveStyleElement,
  setPbFieldRecords,
  slicePbFields,
  taggedId,
  tabOrderKey,
  themeSheetOf,
  writeThemeSheet,
  writeTriggers,
  type TriggerSpec,
} from './design-layout.ts';
import { catalogHeader, deleteNameIndexEntries, plannedKv, plannedKvLong, validateName } from './design-schema-ext.ts';
import {
  randomUuid16,
  readNode,
  registerDesignExtension,
  u32be,
  type DesignExtensionOperation,
  type DesignOperationResult,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import { decodeSerialKey, encodeSerialKey, encodeText, MAX_INLINE_VALUE } from './encode.ts';
import { encPathInt } from './split.ts';

const P = (...n: number[]): Buffer => Buffer.of(...n);
const TO_BASE = 0x104000;
const H = [P(4), P(1)];
const NAME_INDEX = [P(4), P(1), P(1)];
const ORDER_PATH = [P(4), P(1), P(3)];
const layPath = (id: number): Buffer[] => [P(4), P(5), encPathInt(id)];
const summaryPath = (id: number): Buffer[] => [P(4), P(1), P(7), encPathInt(id)];
const FOLDER_240 = Buffer.from('0000000000000005', 'hex');
const FOLDER_END_240 = Buffer.from('0000000000000002', 'hex');
const DEFAULT_241 = Buffer.from('0000000000f30801', 'hex');

function pushResult(ctx: DesignPlanningContext, r: Record<string, unknown>): void {
  ctx.results.push(r as unknown as DesignOperationResult);
}

const kvPut = (path: Buffer[], key: number, data: Buffer): CatalogEdit => ({ op: 'put', path, key: { kind: 'kv', key, ...(key > 255 ? { wide: true } : {}) }, data });
const kvDel = (path: Buffer[], key: number): CatalogEdit => ({ op: 'delete', path, key: { kind: 'kv', key, ...(key > 255 ? { wide: true } : {}) } });

// ---------------------------------------------------------------------------------------------------------------
// Layout catalog header, order and name index
// ---------------------------------------------------------------------------------------------------------------

interface ExtState {
  maxId?: number;
  header?: Node | null;
  names: Map<number, string>;
  kinds: Map<number, 'item' | 'folder' | 'folder-end' | 'separator'>;
  summaries: Map<number, Map<number, Buffer>>;
  settings: Map<number, { bytes: Buffer; kind: 'kv' | 'segment' | 'none' }>;
  parts: Map<number, Map<number, { kv: Set<number>; seg: Set<number> }>>;
}

const EXT_STATES = new WeakMap<DesignPlanningContext, ExtState>();

function ext(ctx: DesignPlanningContext): ExtState {
  let s = EXT_STATES.get(ctx);
  if (!s) EXT_STATES.set(ctx, (s = { names: new Map(), kinds: new Map(), summaries: new Map(), settings: new Map(), parts: new Map() }));
  return s;
}

function headerNode(ctx: DesignPlanningContext): Node | undefined {
  const s = ext(ctx);
  if (s.header === undefined) s.header = readNode(ctx.db, 4, 1) ?? null;
  return s.header ?? undefined;
}

function serialOrZero(b: Uint8Array | undefined | null): number {
  if (!b) return 0;
  try {
    return decodeSerialKey(b);
  } catch {
    return 0;
  }
}

function catalogState(ctx: DesignPlanningContext) {
  return catalogHeader(ctx, [4, 1], H, 0);
}

function nextLayoutId(ctx: DesignPlanningContext): number {
  const s = ext(ctx);
  if (s.maxId === undefined) {
    const planned = plannedKv(ctx, H, 0);
    let max = serialOrZero(planned ?? headerNode(ctx)?.kv.get(0));
    for (const o of catalogState(ctx).ordinals) max = Math.max(max, o.id);
    for (const id of headerNode(ctx)?.child(7)?.numbered().map(([k]) => k) ?? []) max = Math.max(max, id);
    for (const id of layoutRegistry(ctx).keys()) max = Math.max(max, id);
    s.maxId = max;
  }
  s.maxId += 1;
  return s.maxId;
}

/** Writes the header after adding/removing `delta` entries: k4 count, k252 mod count, k0 highest id. */
function writeHeader(ctx: DesignPlanningContext, delta: number): void {
  const hdr = catalogState(ctx);
  ctx.edits.push(kvPut(H, 4, u32be(Math.max(0, hdr.count + delta))), kvPut(H, 252, encodeSerialKey(hdr.modCount + 1)));
  const maxId = ext(ctx).maxId;
  if (maxId !== undefined && delta > 0) ctx.edits.push(kvPut(H, 0, encodeSerialKey(maxId)));
}

/** Rewrites the display order [4, 1, 3] as positions 1..n; never deletes a key it also writes. */
function writeOrder(ctx: DesignPlanningContext, ids: readonly number[]): void {
  const old = new Map(catalogState(ctx).ordinals.map((o) => [o.key.toString('hex'), o.id]));
  const keep = new Set<string>();
  ids.forEach((id, i) => {
    const key = u32be(i + 1);
    const hex = key.toString('hex');
    keep.add(hex);
    if (old.get(hex) === id) return;
    ctx.edits.push({ op: 'put', path: ORDER_PATH, key: { kind: 'kvlong', key }, data: encodeSerialKey(id) });
  });
  for (const hex of old.keys()) if (!keep.has(hex)) ctx.edits.push({ op: 'delete', path: ORDER_PATH, key: { kind: 'kvlong', key: Buffer.from(hex, 'hex') } });
}

function addNameIndex(ctx: DesignPlanningContext, name: string, id: number): void {
  const idData = encodeSerialKey(id);
  let key = Buffer.concat([catalogCollationWeights(name), P(0, 0, 0)]);
  const taken = plannedKvLong(ctx, NAME_INDEX, headerNode(ctx)?.child(1)?.kvLong ?? []).find((e) => e.key.equals(key));
  if (taken && !taken.data.equals(idData)) key = Buffer.concat([key, encPathInt(id)]); // a repeated name keys by id too
  ctx.edits.push({ op: 'put', path: NAME_INDEX, key: { kind: 'kvlong', key }, data: idData });
}

function removeNameIndex(ctx: DesignPlanningContext, id: number): void {
  deleteNameIndexEntries(ctx, NAME_INDEX, headerNode(ctx)?.child(1), encodeSerialKey(id), undefined);
}

function summaryNode(ctx: DesignPlanningContext, id: number): Node | undefined {
  return headerNode(ctx)?.child(7)?.child(id);
}

function entryKind(ctx: DesignPlanningContext, id: number): 'item' | 'folder' | 'folder-end' | 'separator' {
  const planned = ext(ctx).kinds.get(id);
  if (planned) return planned;
  const n = summaryNode(ctx, id) ?? layoutNodeOf(ctx, id);
  const v = n?.kv.get(240);
  const name = n?.text(16);
  if (!v || !v.length) return name === '-' ? 'separator' : 'item';
  const t = v[v.length - 1];
  if ((t & 0x07) === 2) return 'folder-end';
  if (t & 1) return 'folder';
  return name === '-' ? 'separator' : 'item';
}

function currentLayoutName(ctx: DesignPlanningContext, id: number): string | undefined {
  return ext(ctx).names.get(id) ?? layoutNodeOf(ctx, id)?.text(16) ?? summaryNode(ctx, id)?.text(16);
}

function encodeNameOrFail(ctx: DesignPlanningContext, name: string): Buffer {
  try {
    return encodeText(name);
  } catch (err) {
    ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : 'unsupported name');
  }
}

/** Effective summary kv entries of [4, 1, 7, L]. */
function summaryKv(ctx: DesignPlanningContext, id: number): Map<number, Buffer> {
  const s = ext(ctx);
  let m = s.summaries.get(id);
  if (!m) {
    m = new Map([...(summaryNode(ctx, id)?.kv ?? new Map<number, Uint8Array>())].map(([k, v]) => [k, Buffer.from(v)]));
    s.summaries.set(id, m);
  }
  return m;
}

function putSummary(ctx: DesignPlanningContext, id: number, key: number, data: Buffer): void {
  summaryKv(ctx, id).set(key, data);
  ctx.edits.push(kvPut(summaryPath(id), key, data));
}

// ---------------------------------------------------------------------------------------------------------------
// Settings (layout node k2 / segment 2)
// ---------------------------------------------------------------------------------------------------------------

function settingsOf(ctx: DesignPlanningContext, id: number, node: Node): { bytes: Buffer; kind: 'kv' | 'segment' | 'none' } {
  const s = ext(ctx);
  let st = s.settings.get(id);
  if (!st) {
    if (node.segments.get(2)) st = { bytes: Buffer.from(node.segments.get(2)!), kind: 'segment' };
    else if (node.kv.get(2)) st = { bytes: Buffer.from(node.kv.get(2)!), kind: 'kv' };
    else if (node.child(2)) ctx.fail('unsupported', 'unsupported-layout-settings-envelope', `layout ${id} stores its settings as a long value`);
    else st = { bytes: Buffer.alloc(0), kind: 'none' };
    s.settings.set(id, st);
  }
  return st;
}

/** Settings follow FileMaker's storage: kv up to an inline value, segment beyond; the other form is deleted. */
function writeSettings(ctx: DesignPlanningContext, id: number, node: Node, bytes: Buffer): void {
  const st = settingsOf(ctx, id, node);
  const path = layPath(id);
  const asKv = st.kind === 'kv' ? bytes.length <= MAX_INLINE_VALUE : st.kind === 'none' && bytes.length <= MAX_INLINE_VALUE;
  if (asKv) {
    ctx.edits.push(kvPut(path, 2, bytes));
    if (st.kind === 'segment') ctx.edits.push({ op: 'delete', path, key: { kind: 'segment', index: 2 } });
    st.kind = 'kv';
  } else {
    ctx.edits.push({ op: 'put', path, key: { kind: 'segment', index: 2 }, data: bytes });
    if (st.kind === 'kv') ctx.edits.push(kvDel(path, 2));
    st.kind = 'segment';
  }
  st.bytes = bytes;
}

function setViewsByte(base: Buffer, views: { form?: boolean; list?: boolean; table?: boolean }, ctx: DesignPlanningContext): Buffer {
  if (!views || typeof views !== 'object') ctx.fail('validation-error', 'invalid-views', 'views must be an object');
  const b = Buffer.from(base.length >= 8 ? base : DEFAULT_241);
  const cur = { form: !!(b[6] & 0x08), list: !!(b[6] & 0x02), table: !!(b[6] & 0x40) };
  const next = { form: views.form ?? cur.form, list: views.list ?? cur.list, table: views.table ?? cur.table };
  if (!next.form && !next.list && !next.table) ctx.fail('validation-error', 'invalid-views', 'at least one view must be allowed');
  b[6] = (b[6] & ~0x4a) | (next.form ? 0x08 : 0) | (next.list ? 0x02 : 0) | (next.table ? 0x40 : 0);
  return b;
}

function themeExists(ctx: DesignPlanningContext, themeId: number): boolean {
  return !!readNode(ctx.db, 6, 5, themeId);
}

function firstThemeId(ctx: DesignPlanningContext): number | undefined {
  return readNode(ctx.db, 6, 5)?.numbered()[0]?.[0];
}

function resolveOccurrence(ctx: DesignPlanningContext, ref: IdOrHandle | undefined, label: string): number {
  if (ref === undefined) ctx.fail('validation-error', 'missing-occurrence-id', `${label} is required`);
  const occ = ctx.resolveId(ref, label);
  if (!ctx.occurrences.has(occ)) ctx.fail('validation-error', 'unknown-occurrence', `occurrence ${occ} does not exist`);
  return occ;
}

// ---------------------------------------------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------------------------------------------

export type LayoutPartKind =
  | 'top-navigation' | 'title-header' | 'header' | 'leading-grand-summary' | 'sub-summary' | 'body'
  | 'trailing-grand-summary' | 'footer' | 'title-footer' | 'bottom-navigation';

export interface LayoutPartSpec {
  readonly kind: LayoutPartKind;
  readonly height: number;
  readonly breakOccurrenceId?: IdOrHandle;
  readonly breakFieldId?: IdOrHandle;
  readonly pageBreakBefore?: boolean;
  readonly pageBreakAfter?: boolean;
  readonly styleName?: string;
}

const PART_RANK: Record<string, number> = {
  'top-navigation': 0, 'title-header': 1, header: 2, 'leading-grand-summary': 3, body: 5,
  'trailing-grand-summary': 7, footer: 8, 'title-footer': 9, 'bottom-navigation': 10,
};
const PART_CODES: Record<string, number> = {
  'top-navigation': 12, 'title-header': 0, header: 1, 'leading-grand-summary': 2, body: 4,
  'trailing-grand-summary': 6, footer: 7, 'title-footer': 8, 'bottom-navigation': 13,
};
const PART_ELEMENTS: Record<number, number> = { 0: 31, 1: 32, 2: 33, 3: 36, 4: 34, 5: 36, 6: 37, 7: 38, 8: 39, 12: 40, 13: 41 };

const DEFAULT_PARTS: LayoutPartSpec[] = [
  { kind: 'header', height: 80 },
  { kind: 'body', height: 300 },
  { kind: 'footer', height: 40 },
];

interface PlannedPart {
  code: number;
  top: number;
  height: number;
  msg: Buffer;
}

/** Validates part specs (FileMaker's part order) and builds each part's protobuf (styles reused from `oldParts` by kind). */
function buildParts(
  ctx: DesignPlanningContext,
  specs: readonly LayoutPartSpec[],
  layoutOcc: number | undefined,
  oldParts: Node | undefined,
  reuseStyles: boolean,
): PlannedPart[] {
  if (!Array.isArray(specs) || specs.length === 0 || specs.length > 60) ctx.fail('validation-error', 'invalid-parts', 'parts must be an array of 1..60 parts');
  const oldStyles = new Map<number, { s10?: Buffer; s11?: Buffer }>();
  if (reuseStyles) {
    for (const [, p] of oldParts?.numbered() ?? []) {
      const m = Pb.parse(nodeBlob(p, 2));
      const code = m?.num(1);
      if (code === undefined || oldStyles.has(code)) continue;
      const s10 = m?.bytes(10);
      const s11 = m?.bytes(11);
      oldStyles.set(code, { ...(s10 ? { s10: Buffer.from(s10) } : {}), ...(s11 ? { s11: Buffer.from(s11) } : {}) });
    }
  }
  const bodyIdx = specs.findIndex((s) => s?.kind === 'body');
  if (specs.filter((s) => s?.kind === 'body').length > 1) ctx.fail('validation-error', 'invalid-parts', 'a layout has at most one body part');
  const out: PlannedPart[] = [];
  let top = 0;
  let lastRank = -1;
  const seen = new Set<string>();
  specs.forEach((s, i) => {
    if (!s || typeof s !== 'object') ctx.fail('validation-error', 'invalid-parts', `part ${i} must be an object`);
    const isSub = s.kind === 'sub-summary';
    if (!isSub && PART_CODES[s.kind] === undefined) ctx.fail('validation-error', 'invalid-part-kind', `unknown part kind "${String(s.kind)}"`);
    if (!isSub && seen.has(s.kind)) ctx.fail('validation-error', 'invalid-parts', `only one ${s.kind} part is allowed`);
    seen.add(s.kind);
    const after = isSub && bodyIdx >= 0 && i > bodyIdx;
    const rank = isSub ? (after ? 6 : 4) : PART_RANK[s.kind];
    if (rank < lastRank) ctx.fail('validation-error', 'invalid-part-order', `part ${i} (${s.kind}) is out of FileMaker's part order`);
    lastRank = rank;
    if (typeof s.height !== 'number' || !Number.isFinite(s.height) || s.height <= 0 || s.height > 10000) {
      ctx.fail('validation-error', 'invalid-part-height', `part ${i} height must be a number 0 < h <= 10000`);
    }
    if (s.pageBreakBefore || s.pageBreakAfter) {
      ctx.fail('unsupported', 'part-page-break-unsupported', 'part page-break options are not decoded from FileMaker files yet, so they cannot be written');
    }
    const code = isSub ? (after ? 5 : 3) : PART_CODES[s.kind];
    let brk: Buffer | undefined;
    if (isSub) {
      if (s.breakFieldId === undefined) ctx.fail('validation-error', 'missing-break-field', 'sub-summary parts require breakFieldId');
      const occ = s.breakOccurrenceId !== undefined ? resolveOccurrence(ctx, s.breakOccurrenceId, 'breakOccurrenceId') : layoutOcc;
      if (occ === undefined) ctx.fail('validation-error', 'missing-occurrence-id', 'sub-summary needs breakOccurrenceId (layout has no base occurrence)');
      const fieldId = ctx.resolveId(s.breakFieldId, 'breakFieldId');
      const table = ctx.tables.get(ctx.occurrences.get(occ)!.tableId);
      if (!table?.fields.has(fieldId)) ctx.fail('validation-error', 'unknown-field', `break field ${fieldId} does not exist on occurrence ${occ}`);
      // [8][length][0] then the table occurrence and field as length-prefixed ids (readParts in layouts.ts).
      const rest = Buffer.concat([P(0), lpId(occ), lpId(fieldId)]);
      brk = Buffer.concat([P(8, rest.length), rest]);
    }
    const el = PART_ELEMENTS[code] ?? 30;
    let s10: Buffer;
    let s11: Buffer;
    if (s.styleName !== undefined) {
      if (typeof s.styleName !== 'string' || !s.styleName) ctx.fail('validation-error', 'invalid-style-name', 'part styleName must be a non-empty string');
      const nm = Buffer.from(s.styleName, 'utf8');
      s10 = Buffer.concat([pbBytes(2, nm), pbVarint(3, el), pbBytes(4, nm), pbBytes(4, nm)]);
      s11 = pbVarint(3, el);
    } else {
      const old = oldStyles.get(code);
      s10 = old?.s10 ?? pbVarint(3, el);
      s11 = old?.s11 ?? pbVarint(3, code === 4 ? 35 : el);
    }
    const msg = Buffer.concat([
      pbVarint(1, code), pbVarint(2, 0), pbVarint(3, 0), pbDouble(4, top), pbDouble(5, s.height),
      ...(brk ? [pbBytes(6, brk)] : []), pbBytes(10, s10), pbBytes(11, s11),
    ]);
    out.push({ code, top, height: s.height, msg });
    top += s.height;
  });
  return out;
}

/** k7 of a part: [u32 count] then the top-level objects whose top lies in the part, as tagged ids. */
function partObjectList(blob: Buffer, part: PlannedPart, last: boolean): Buffer {
  const m = Pb.parse(blob);
  const ids: number[] = [];
  if (m) {
    const byId = new Map<number, Pb>();
    for (const o of m.msgs(2)) {
      const id = o.num(2);
      if (id !== undefined) byId.set(id, o);
    }
    const top = m.nums(1).length ? m.nums(1) : [...byId.keys()];
    for (const id of top) {
      const t = byId.get(id)?.msg(4)?.num(1) ?? 0;
      if (t >= part.top && (t < part.top + part.height || last)) ids.push(id);
    }
  }
  return Buffer.concat([u32be(ids.length), ...ids.map((id) => taggedId(id))]);
}

/** Writes parts [4, 5, L, 3, 1..n] leaf by leaf, emptying surplus old parts, and k0 = serial(n). */
function writeParts(ctx: DesignPlanningContext, layoutId: number, partsNode: Node | undefined, parts: PlannedPart[], blob: Buffer): Node {
  const s = ext(ctx);
  let leaves = s.parts.get(layoutId);
  if (!leaves) {
    leaves = new Map();
    for (const [n, p] of partsNode?.numbered() ?? []) leaves.set(n, { kv: new Set(p.kv.keys()), seg: new Set(p.segments.keys()) });
    s.parts.set(layoutId, leaves);
  }
  const base = [...layPath(layoutId), P(3)];
  const synthetic = new Node();
  synthetic.kv.set(0, encodeSerialKey(parts.length));
  parts.forEach((part, i) => {
    const n = i + 1;
    const path = [...base, encPathInt(n)];
    const old = leaves!.get(n) ?? { kv: new Set<number>(), seg: new Set<number>() };
    const k7 = partObjectList(blob, part, i === parts.length - 1);
    const asKv = part.msg.length <= MAX_INLINE_VALUE;
    ctx.edits.push(asKv ? kvPut(path, 2, part.msg) : { op: 'put', path, key: { kind: 'segment', index: 2 }, data: part.msg });
    ctx.edits.push(kvPut(path, 7, k7));
    for (const k of old.kv) if (k !== 7 && !(asKv && k === 2)) ctx.edits.push(kvDel(path, k));
    for (const k of old.seg) if (asKv || k !== 2) ctx.edits.push({ op: 'delete', path, key: { kind: 'segment', index: k } });
    leaves!.set(n, { kv: new Set(asKv ? [2, 7] : [7]), seg: new Set(asKv ? [] : [2]) });
    const pn = new Node();
    if (asKv) pn.kv.set(2, part.msg);
    else pn.segments.set(2, part.msg);
    pn.kv.set(7, k7);
    synthetic.children.set(n, pn);
  });
  for (const [n, old] of [...leaves]) {
    if (n <= parts.length) continue;
    const path = [...base, encPathInt(n)];
    for (const k of old.kv) ctx.edits.push(kvDel(path, k));
    for (const k of old.seg) ctx.edits.push({ op: 'delete', path, key: { kind: 'segment', index: k } });
    leaves.delete(n);
  }
  ctx.edits.push(kvPut(base, 0, encodeSerialKey(parts.length)));
  return synthetic;
}

// ---------------------------------------------------------------------------------------------------------------
// upsert_layout
// ---------------------------------------------------------------------------------------------------------------

type LayoutTriggerName = 'onRecordLoad' | 'onRecordCommit' | 'onRecordRevert' | 'onLayoutKeystroke' | 'onLayoutEnter' | 'onLayoutExit' | 'onModeEnter' | 'onModeExit' | 'onViewChange';

export interface UpsertLayoutOperation extends DesignExtensionOperation {
  readonly op: 'upsert_layout';
  readonly handle?: string;
  /** Update an existing layout. */
  readonly layoutId?: IdOrHandle;
  /** Duplicate this layout (with `name`). */
  readonly sourceLayoutId?: IdOrHandle;
  readonly name?: string;
  readonly occurrenceId?: IdOrHandle;
  readonly themeId?: IdOrHandle;
  readonly width?: number;
  readonly views?: { readonly form?: boolean; readonly list?: boolean; readonly table?: boolean };
  readonly parts?: readonly LayoutPartSpec[];
  readonly scriptTriggers?: Partial<Record<LayoutTriggerName, TriggerSpec>>;
}

function validateWidth(ctx: DesignPlanningContext, width: unknown): number {
  if (typeof width !== 'number' || !Number.isInteger(width) || width < 1 || width > 32000) ctx.fail('validation-error', 'invalid-layout-width', 'width must be an integer 1..32000');
  return width;
}

function pickTemplateLayout(ctx: DesignPlanningContext): number | undefined {
  for (const l of ctx.snapshot.presentation().catalog().layouts) {
    if (entryKind(ctx, l.id) !== 'item') continue;
    const n = layoutNodeOf(ctx, l.id);
    if (n && (n.segments.get(2) || n.kv.get(2))) return l.id;
  }
  return undefined;
}

function timestampEdits(ctx: DesignPlanningContext, path: Buffer[]): CatalogEdit[] {
  return [kvPut(path, 31874, encodeText(ctx.accountName)), kvPut(path, 31875, ctx.timestampBytes)];
}

function handleCreateLayout(op: UpsertLayoutOperation, ctx: DesignPlanningContext): void {
  const name = validateName(ctx, op.name, 'layout');
  const occId = resolveOccurrence(ctx, op.occurrenceId, 'occurrenceId');
  const templateId = pickTemplateLayout(ctx);
  if (templateId === undefined) ctx.fail('unsupported', 'no-template-layout', 'the file has no layout whose settings can serve as a template');
  const tNode = layoutNodeOf(ctx, templateId)!;
  const tSummary = summaryNode(ctx, templateId);
  const templateTheme = lpFirstId(tNode.kv.get(11));
  const themeId = op.themeId !== undefined ? ctx.resolveId(op.themeId, 'themeId') : firstThemeId(ctx) ?? templateTheme;
  if (themeId === undefined || !themeExists(ctx, themeId)) ctx.fail('validation-error', 'unknown-theme', `theme ${String(themeId)} does not exist`);
  const width = op.width !== undefined ? validateWidth(ctx, op.width) : 1024;

  const newId = nextLayoutId(ctx);
  ctx.registerHandle(op.handle, newId);
  const path = layPath(newId);
  const encName = encodeNameOrFail(ctx, name);

  // Settings: the template's, re-based (2), resized (8); its layout style (5, 6) only stays when the theme does.
  let settings = Buffer.from(nodeBlob(tNode, 2)!);
  settings = setPbFieldRecords(settings, 2, [pbVarint(2, TO_BASE + occId)]);
  settings = setPbFieldRecords(settings, 8, [pbVarint(8, width)]);
  if (themeId !== templateTheme) {
    settings = setPbFieldRecords(settings, 5, [pbBytes(5, Buffer.alloc(0))]);
    settings = setPbFieldRecords(settings, 6, [pbBytes(6, Buffer.alloc(0))]);
  }
  const node = new Node();
  ext(ctx).settings.set(newId, { bytes: Buffer.alloc(0), kind: 'none' });
  writeSettings(ctx, newId, node, settings);
  if (settings.length <= MAX_INLINE_VALUE) node.kv.set(2, settings);
  else node.segments.set(2, settings);

  const views241 = op.views !== undefined ? setViewsByte(Buffer.from(tNode.kv.get(241) ?? tSummary?.kv.get(241) ?? DEFAULT_241), op.views, ctx) : Buffer.from(tNode.kv.get(241) ?? tSummary?.kv.get(241) ?? DEFAULT_241);
  const themeRef = lpId(themeId);
  ctx.edits.push(
    kvPut(path, 11, themeRef),
    kvPut(path, 16, encName),
    kvPut(path, 216, randomUuid16()),
    kvPut(path, 217, randomUuid16()),
    kvPut(path, 241, views241),
    kvPut(path, 252, encodeSerialKey(1)),
    ...timestampEdits(ctx, path),
  );
  const t240 = tNode.kv.get(240);
  if (t240) ctx.edits.push(kvPut(path, 240, Buffer.from(t240)));
  const t31873 = tNode.kv.get(31873);
  if (t31873) ctx.edits.push(kvPut(path, 31873, Buffer.from(t31873)));
  node.kv.set(11, themeRef);
  node.kv.set(16, encName);
  node.kv.set(241, views241);
  node.kv.set(252, encodeSerialKey(1));

  const parts = buildParts(ctx, op.parts ?? DEFAULT_PARTS, occId, tNode.child(3), themeId === templateTheme);
  node.children.set(3, writeParts(ctx, newId, undefined, parts, Buffer.alloc(0)));

  // Summary [4, 1, 7, N]
  const tSum2 = tSummary?.kv.get(2);
  const sum2 = tSum2 ? setPbFieldRecords(Buffer.from(tSum2), 2, [pbVarint(2, TO_BASE + occId)]) : Buffer.concat([pbVarint(2, TO_BASE + occId), pbVarint(3, 0)]);
  ext(ctx).summaries.set(newId, new Map());
  putSummary(ctx, newId, 2, sum2);
  putSummary(ctx, newId, 16, encName);
  putSummary(ctx, newId, 48, Buffer.from(tSummary?.kv.get(48) ?? Buffer.alloc(4)));
  const s240 = tSummary?.kv.get(240);
  if (s240) putSummary(ctx, newId, 240, Buffer.from(s240));
  putSummary(ctx, newId, 241, views241);

  const order = catalogState(ctx).ordinals.map((o) => o.id);
  writeHeader(ctx, 1);
  addNameIndex(ctx, name, newId);
  writeOrder(ctx, [...order, newId]);

  const reg = layoutRegistry(ctx);
  reg.set(newId, { node, occurrenceId: occId, themeId, created: true, synthetic: true });
  ext(ctx).names.set(newId, name);
  ext(ctx).kinds.set(newId, 'item');

  if (op.scriptTriggers !== undefined) {
    writeTriggers(ctx, path, undefined, op.scriptTriggers as Record<string, TriggerSpec>, LAYOUT_TRIGGER_EVENTS, occId);
  }

  pushResult(ctx, { op: 'upsert_layout', ...(op.handle ? { handle: op.handle } : {}), id: newId, layoutId: newId, name, occurrenceId: occId, themeId, created: true });
}

function handleDuplicateLayout(op: UpsertLayoutOperation, ctx: DesignPlanningContext): void {
  const srcId = ctx.resolveId(op.sourceLayoutId!, 'sourceLayoutId');
  const info = layoutInfoOf(ctx, srcId);
  const srcNode = layoutNodeOf(ctx, srcId);
  if (!info || !srcNode) ctx.fail('validation-error', 'unknown-layout', `layout ${srcId} does not exist`);
  if (entryKind(ctx, srcId) !== 'item') ctx.fail('validation-error', 'invalid-source-layout', `entry ${srcId} is a folder or folder end, not a layout`);
  if (layoutRegistry(ctx).get(srcId)?.created) ctx.fail('unsupported', 'duplicate-planned-layout-unsupported', `layout ${srcId} was created in this batch; duplicate it in a later call`);
  const srcPath = layPath(srcId);
  if (ctx.edits.some((e) => e.path.length >= 3 && srcPath.every((s, i) => s.equals(e.path[i])))) {
    ctx.fail('unsupported', 'duplicate-modified-layout-unsupported', `layout ${srcId} was changed earlier in this batch; duplicate it in a separate call`);
  }
  if (ctx.db instanceof Node) {
    ctx.fail('unsupported', 'duplicate-layout-remote-unsupported', 'duplicating a layout needs the raw file chunks (raw child keys are not recoverable from a remote design tree)');
  }
  const name = validateName(ctx, op.name, 'layout');
  const encName = encodeNameOrFail(ctx, name);
  const newId = nextLayoutId(ctx);
  ctx.registerHandle(op.handle, newId);
  const newL = encPathInt(newId);

  let copied = 0;
  for (const { path, chunk } of ctx.db.file.chunks(undefined, [4, 5, srcId])) {
    if (path.length < 3) continue;
    const rel = path.slice(3).map((s) => Buffer.from(s));
    const dst = [P(4), P(5), newL, ...rel];
    if (chunk.type === 'kv' && rel.length === 1 && rel[0].equals(P(21)) && chunk.wide) {
      // Set Tab Order stops keep FileMaker's 00 nn key bytes (the chunk reader drops the raw key form).
      ctx.edits.push({ op: 'put', path: dst, key: tabOrderKey(chunk.key), data: Buffer.from(chunk.data) });
    } else if (chunk.type === 'kv') {
      let data = Buffer.from(chunk.data);
      if ((chunk.key === 216 || chunk.key === 217) && data.length === 16) data = randomUuid16();
      if (rel.length === 0) {
        if (chunk.key === 16) data = encName;
        else if (chunk.key === 252) data = encodeSerialKey(1);
        else if (chunk.key === 31874) data = encodeText(ctx.accountName);
        else if (chunk.key === 31875) data = ctx.timestampBytes;
      }
      ctx.edits.push({ op: 'put', path: dst, key: { kind: 'kv', key: chunk.key, ...(chunk.wide ? { wide: true } : {}) }, data });
    } else if (chunk.type === 'segment') {
      ctx.edits.push({ op: 'put', path: dst, key: { kind: 'segment', index: chunk.index, ...(chunk.wide ? { wide: true } : {}) }, data: Buffer.from(chunk.data) });
    } else if (chunk.type === 'kvlong') {
      ctx.edits.push({ op: 'put', path: dst, key: { kind: 'kvlong', key: Buffer.from(chunk.key) }, data: Buffer.from(chunk.data) });
    } else if (chunk.type === 'data') {
      const d = Buffer.from(chunk.data);
      ctx.edits.push({ op: 'put', path: dst, key: { kind: 'data', matchData: d }, data: d });
    }
    copied++;
  }
  if (copied === 0) ctx.fail('validation-error', 'layout-node-missing', `native layout node [4,5,${srcId}] not found`);

  // Summary entry
  ext(ctx).summaries.set(newId, new Map());
  for (const [k, v] of summaryNode(ctx, srcId)?.kv ?? []) putSummary(ctx, newId, k, k === 16 ? encName : Buffer.from(v));
  if (!summaryKv(ctx, newId).has(16)) putSummary(ctx, newId, 16, encName);

  const order = catalogState(ctx).ordinals.map((o) => o.id);
  const at = order.indexOf(srcId);
  const next = [...order];
  next.splice(at >= 0 ? at + 1 : next.length, 0, newId);
  writeHeader(ctx, 1);
  addNameIndex(ctx, name, newId);
  writeOrder(ctx, next);

  layoutRegistry(ctx).set(newId, { node: srcNode, ...(info.occurrenceId !== undefined ? { occurrenceId: info.occurrenceId } : {}), ...(info.themeId !== undefined ? { themeId: info.themeId } : {}), created: true });
  ext(ctx).names.set(newId, name);
  ext(ctx).kinds.set(newId, 'item');
  pushResult(ctx, { op: 'upsert_layout', ...(op.handle ? { handle: op.handle } : {}), id: newId, layoutId: newId, name, sourceLayoutId: srcId, created: true });
}

function handleUpdateLayout(op: UpsertLayoutOperation, ctx: DesignPlanningContext): void {
  const layoutId = ctx.resolveId(op.layoutId!, 'layoutId');
  const info = layoutInfoOf(ctx, layoutId);
  const node = layoutNodeOf(ctx, layoutId);
  if (!info || !node) ctx.fail('validation-error', 'unknown-layout', `layout ${layoutId} does not exist`);
  if (op.parts !== undefined) ctx.fail('validation-error', 'use-update-layout-parts', 'change parts of an existing layout with update_layout_parts');
  if ([op.name, op.occurrenceId, op.themeId, op.width, op.views, op.scriptTriggers].every((v) => v === undefined)) {
    ctx.fail('validation-error', 'empty-layout-update', 'upsert_layout on an existing layout requires name, occurrenceId, themeId, width, views or scriptTriggers');
  }
  const path = layPath(layoutId);
  const reg = layoutRegistry(ctx);
  const planned = reg.get(layoutId) ?? {};
  let settings: Buffer | undefined;
  const settingsNow = () => settings ?? settingsOf(ctx, layoutId, node).bytes;
  let headerTouched = false;

  if (op.name !== undefined) {
    const name = validateName(ctx, op.name, 'layout');
    const old = currentLayoutName(ctx, layoutId);
    if (old !== name) {
      const enc = encodeNameOrFail(ctx, name);
      ctx.edits.push(kvPut(path, 16, enc));
      putSummary(ctx, layoutId, 16, enc);
      removeNameIndex(ctx, layoutId);
      addNameIndex(ctx, name, layoutId);
      ext(ctx).names.set(layoutId, name);
      headerTouched = true;
    }
  }
  let occId = info.occurrenceId;
  if (op.occurrenceId !== undefined) {
    occId = resolveOccurrence(ctx, op.occurrenceId, 'occurrenceId');
    settings = setPbFieldRecords(settingsNow(), 2, [pbVarint(2, TO_BASE + occId)]);
    const sum2 = summaryKv(ctx, layoutId).get(2);
    putSummary(ctx, layoutId, 2, sum2 ? setPbFieldRecords(sum2, 2, [pbVarint(2, TO_BASE + occId)]) : Buffer.concat([pbVarint(2, TO_BASE + occId), pbVarint(3, 0)]));
    planned.occurrenceId = occId;
  }
  if (op.width !== undefined) settings = setPbFieldRecords(settingsNow(), 8, [pbVarint(8, validateWidth(ctx, op.width))]);
  if (settings) writeSettings(ctx, layoutId, node, settings);
  if (op.views !== undefined) {
    const cur = summaryKv(ctx, layoutId).get(241) ?? Buffer.from(node.kv.get(241) ?? DEFAULT_241);
    const v = setViewsByte(Buffer.from(node.kv.get(241) ?? cur), op.views, ctx);
    ctx.edits.push(kvPut(path, 241, v));
    putSummary(ctx, layoutId, 241, setViewsByte(cur, op.views, ctx));
  }
  if (op.themeId !== undefined) {
    const themeId = ctx.resolveId(op.themeId, 'themeId');
    if (!themeExists(ctx, themeId)) ctx.fail('validation-error', 'unknown-theme', `theme ${themeId} does not exist`);
    ctx.edits.push(kvPut(path, 11, lpId(themeId)));
    planned.themeId = themeId;
  }
  if (op.scriptTriggers !== undefined) {
    writeTriggers(ctx, path, node, op.scriptTriggers as Record<string, TriggerSpec>, LAYOUT_TRIGGER_EVENTS, occId);
  }
  reg.set(layoutId, planned);
  if (headerTouched) writeHeader(ctx, 0);
  const state = getLayoutBlobState(ctx, layoutId, node);
  emitLayoutBlobEdits(ctx, encPathInt(layoutId), state, state.blob, false);
  pushResult(ctx, {
    op: 'upsert_layout',
    ...(op.handle ? { handle: op.handle } : {}),
    id: layoutId,
    layoutId,
    ...(op.name !== undefined ? { name: op.name } : {}),
    ...(occId !== undefined ? { occurrenceId: occId } : {}),
  });
}

function handleUpsertLayout(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as UpsertLayoutOperation;
  if (op.layoutId !== undefined && op.sourceLayoutId !== undefined) {
    ctx.fail('validation-error', 'ambiguous-layout-upsert', 'pass layoutId (update) or sourceLayoutId (duplicate), not both');
  }
  if (op.layoutId !== undefined) handleUpdateLayout(op, ctx);
  else if (op.sourceLayoutId !== undefined) handleDuplicateLayout(op, ctx);
  else handleCreateLayout(op, ctx);
}

// ---------------------------------------------------------------------------------------------------------------
// delete_layout
// ---------------------------------------------------------------------------------------------------------------

export interface DeleteLayoutOperation extends DesignExtensionOperation {
  readonly op: 'delete_layout';
  readonly layoutId: IdOrHandle;
}

function handleDeleteLayout(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as DeleteLayoutOperation;
  const layoutId = ctx.resolveId(op.layoutId, 'layoutId');
  const order = catalogState(ctx).ordinals.map((o) => o.id);
  if (!order.includes(layoutId) && !layoutNodeOf(ctx, layoutId)) ctx.fail('validation-error', 'unknown-layout', `layout ${layoutId} does not exist`);
  const kind = entryKind(ctx, layoutId);
  if (kind === 'item') {
    const remaining = order.filter((id) => id !== layoutId && entryKind(ctx, id) === 'item');
    if (remaining.length === 0) ctx.fail('validation-error', 'last-layout', 'cannot delete the last remaining layout in the file');
  }
  ctx.edits.push({ op: 'delete', path: layPath(layoutId), key: { kind: 'subtree' } });
  ctx.edits.push({ op: 'delete', path: summaryPath(layoutId), key: { kind: 'subtree' } });
  removeNameIndex(ctx, layoutId);
  writeHeader(ctx, -1);
  writeOrder(ctx, order.filter((id) => id !== layoutId));
  layoutRegistry(ctx).set(layoutId, { deleted: true });
  ext(ctx).kinds.delete(layoutId);
  pushResult(ctx, { op: 'delete_layout', id: layoutId, layoutId, kind });
}

// ---------------------------------------------------------------------------------------------------------------
// reorder_layouts (+ createFolder)
// ---------------------------------------------------------------------------------------------------------------

export interface ReorderLayoutsOperation extends DesignExtensionOperation {
  readonly op: 'reorder_layouts';
  /** Every current display-order entry (layouts, folders, folder ends, separators), each exactly once. */
  readonly order: readonly IdOrHandle[];
  readonly createFolder?: { readonly name: string; readonly handle?: string; readonly insertAtIndex?: number };
}

/** A folder entry (header or end) cloned from an existing folder, else from a layout: root kv, settings and parts only. */
function createFolderEntry(ctx: DesignPlanningContext, id: number, name: string, kind240: Buffer, templateId: number): void {
  const tNode = layoutNodeOf(ctx, templateId)!;
  const path = layPath(id);
  const encName = encodeNameOrFail(ctx, name);
  const skip = new Set([16, 216, 217, 240, 241, 252, 31874, 31875, 7]);
  for (const [k, v] of tNode.kv) if (!skip.has(k)) ctx.edits.push(kvPut(path, k, Buffer.from(v)));
  for (const [k, v] of tNode.segments) if (k === 2) ctx.edits.push({ op: 'put', path, key: { kind: 'segment', index: k }, data: Buffer.from(v) });
  for (const d of tNode.data) ctx.edits.push({ op: 'put', path, key: { kind: 'data', matchData: Buffer.from(d) }, data: Buffer.from(d) });
  ctx.edits.push(
    kvPut(path, 16, encName),
    kvPut(path, 216, randomUuid16()),
    kvPut(path, 217, randomUuid16()),
    kvPut(path, 240, kind240),
    kvPut(path, 252, encodeSerialKey(1)),
    ...timestampEdits(ctx, path),
  );
  const parts = tNode.child(3);
  if (parts) {
    const base = [...path, P(3)];
    for (const [k, v] of parts.kv) ctx.edits.push(kvPut(base, k, Buffer.from(v)));
    for (const [n, p] of parts.numbered()) {
      const pp = [...base, encPathInt(n)];
      for (const [k, v] of p.kv) ctx.edits.push(kvPut(pp, k, k === 7 ? Buffer.alloc(4) : Buffer.from(v)));
      for (const [k, v] of p.segments) ctx.edits.push({ op: 'put', path: pp, key: { kind: 'segment', index: k }, data: Buffer.from(v) });
    }
  }
  const tSum = summaryNode(ctx, templateId);
  ext(ctx).summaries.set(id, new Map());
  const to = Pb.parse(nodeBlob(tNode, 2))?.num(2);
  putSummary(ctx, id, 2, Buffer.from(tSum?.kv.get(2) ?? Buffer.concat([pbVarint(2, to ?? TO_BASE + 1), pbVarint(3, 0)])));
  putSummary(ctx, id, 16, encName);
  putSummary(ctx, id, 48, Buffer.alloc(4));
  putSummary(ctx, id, 240, kind240);
  putSummary(ctx, id, 241, Buffer.alloc(8));
  const node = new Node();
  node.kv.set(16, encName);
  node.kv.set(240, kind240);
  layoutRegistry(ctx).set(id, { node, created: true, synthetic: true });
  ext(ctx).names.set(id, name);
}

function handleReorderLayouts(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as ReorderLayoutsOperation;
  if (!Array.isArray(op.order)) ctx.fail('validation-error', 'invalid-layout-order', 'order must be an array of layout ids');
  const current = catalogState(ctx).ordinals.map((o) => o.id);
  const order = op.order.map((r) => ctx.resolveId(r, 'order'));
  const sorted = (a: number[]) => [...a].sort((x, y) => x - y).join(',');
  if (order.length !== current.length || new Set(order).size !== order.length || sorted(order) !== sorted(current)) {
    ctx.fail('validation-error', 'invalid-layout-order', `order must list each of the ${current.length} current layout order entries exactly once`);
  }
  // Folder ends must close an open folder.
  let depth = 0;
  for (const id of order) {
    const k = entryKind(ctx, id);
    if (k === 'folder') depth++;
    else if (k === 'folder-end' && --depth < 0) ctx.fail('validation-error', 'invalid-folder-nesting', `folder end ${id} has no open folder before it`);
  }
  const next = [...order];
  let folder: { id: number; endId: number } | undefined;
  if (op.createFolder !== undefined) {
    const cf = op.createFolder;
    if (!cf || typeof cf !== 'object') ctx.fail('validation-error', 'invalid-create-folder', 'createFolder must be an object');
    const name = validateName(ctx, cf.name, 'folder');
    const idx = cf.insertAtIndex ?? next.length;
    if (!Number.isInteger(idx) || idx < 0 || idx > next.length) ctx.fail('validation-error', 'invalid-insert-index', `insertAtIndex must be 0..${next.length}`);
    const folderTemplate = current.find((id) => entryKind(ctx, id) === 'folder' && layoutNodeOf(ctx, id));
    const endTemplate = current.find((id) => entryKind(ctx, id) === 'folder-end' && layoutNodeOf(ctx, id));
    const fallback = pickTemplateLayout(ctx);
    if (fallback === undefined && folderTemplate === undefined) ctx.fail('unsupported', 'no-template-layout', 'the file has no layout to model a folder on');
    const id = nextLayoutId(ctx);
    const endId = nextLayoutId(ctx);
    ctx.registerHandle(cf.handle, id);
    const fv = folderTemplate !== undefined ? Buffer.from(layoutNodeOf(ctx, folderTemplate)!.kv.get(240) ?? summaryNode(ctx, folderTemplate)?.kv.get(240) ?? FOLDER_240) : FOLDER_240;
    const ev = endTemplate !== undefined ? Buffer.from(layoutNodeOf(ctx, endTemplate)!.kv.get(240) ?? summaryNode(ctx, endTemplate)?.kv.get(240) ?? FOLDER_END_240) : FOLDER_END_240;
    createFolderEntry(ctx, id, name, fv, folderTemplate ?? fallback!);
    createFolderEntry(ctx, endId, '--', ev, endTemplate ?? folderTemplate ?? fallback!);
    ext(ctx).kinds.set(id, 'folder');
    ext(ctx).kinds.set(endId, 'folder-end');
    addNameIndex(ctx, name, id);
    addNameIndex(ctx, '--', endId);
    next.splice(idx, 0, id, endId);
    writeHeader(ctx, 2);
    folder = { id, endId };
  } else {
    writeHeader(ctx, 0);
  }
  writeOrder(ctx, next);
  pushResult(ctx, {
    op: 'reorder_layouts',
    order: next,
    ...(folder ? { id: folder.id, folderId: folder.id, folderEndId: folder.endId, ...(op.createFolder?.handle ? { handle: op.createFolder.handle } : {}) } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// update_layout_parts
// ---------------------------------------------------------------------------------------------------------------

export interface UpdateLayoutPartsOperation extends DesignExtensionOperation {
  readonly op: 'update_layout_parts';
  readonly layoutId: IdOrHandle;
  readonly parts: readonly LayoutPartSpec[];
}

function handleUpdateLayoutParts(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as UpdateLayoutPartsOperation;
  const layoutId = ctx.resolveId(op.layoutId, 'layoutId');
  const info = layoutInfoOf(ctx, layoutId);
  const node = layoutNodeOf(ctx, layoutId);
  if (!info || !node) ctx.fail('validation-error', 'unknown-layout', `layout ${layoutId} does not exist`);
  const parts = buildParts(ctx, op.parts, info.occurrenceId, node.child(3), true);
  const state = getLayoutBlobState(ctx, layoutId, node);
  const synthetic = writeParts(ctx, layoutId, node.child(3), parts, state.blob);
  // A layout created in this batch stands on a synthetic node: give it the new parts (a duplicate shares its source's node, which stays untouched).
  const planned = layoutRegistry(ctx).get(layoutId);
  if (planned?.synthetic && planned.node) planned.node.children.set(3, synthetic);
  emitLayoutBlobEdits(ctx, encPathInt(layoutId), state, state.blob, false);
  pushResult(ctx, { op: 'update_layout_parts', id: layoutId, layoutId, parts: parts.map((p) => ({ kindId: p.code, top: p.top, height: p.height })) });
}

// ---------------------------------------------------------------------------------------------------------------
// update_theme_style
// ---------------------------------------------------------------------------------------------------------------

export interface UpdateThemeStyleOperation extends DesignExtensionOperation {
  readonly op: 'update_theme_style';
  readonly themeId: IdOrHandle;
  readonly styleName: string;
  readonly element: string | number;
  readonly css: Record<string, string>;
}

function handleUpdateThemeStyle(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as UpdateThemeStyleOperation;
  const themeId = ctx.resolveId(op.themeId, 'themeId');
  const st = themeSheetOf(ctx, themeId);
  if (!st) ctx.fail('validation-error', 'unknown-theme', `theme ${themeId} does not exist`);
  if (typeof op.styleName !== 'string' || op.styleName.trim() === '' || op.styleName.length > 200) {
    ctx.fail('validation-error', 'invalid-style-name', 'styleName must be a non-empty string of at most 200 characters');
  }
  const element = resolveStyleElement(op.element);
  if (element === undefined) ctx.fail('validation-error', 'invalid-style-element', `unknown theme element "${String(op.element)}"`);
  let props: Map<number, Buffer | null>;
  try {
    props = cssToStyleProps(op.css, fontLookupFor(ctx));
  } catch (err) {
    if (err instanceof CssEncodeError) ctx.fail('validation-error', 'invalid-css', err.message);
    throw err;
  }
  if (props.size === 0) ctx.fail('validation-error', 'empty-css', 'css must set at least one property');

  const fields = slicePbFields(st.sheet);
  const parts: Buffer[] = [];
  let created = true;
  for (const f of fields) {
    if (created && f.field === 2 && f.wire === 2) {
      const msg = Buffer.from(st.sheet.subarray(f.valueStart, f.valueEnd));
      const pb = Pb.parse(msg);
      const el = pb?.num(3);
      if (pb?.str(1) === op.styleName && (el === undefined || el === element)) {
        const rules = pb.bytes(2);
        let next = setPbFieldRecords(msg, 2, [pbBytes(2, mergeStyleRules(rules ? Buffer.from(rules) : undefined, 1, 1, props))]);
        if (el === undefined) next = setPbFieldRecords(next, 3, [pbVarint(3, element)]);
        parts.push(pbBytes(2, next));
        created = false;
        continue;
      }
    }
    parts.push(f.raw);
  }
  if (created) {
    parts.push(pbBytes(2, Buffer.concat([pbBytes(1, Buffer.from(op.styleName, 'utf8')), pbBytes(2, mergeStyleRules(undefined, 1, 1, props)), pbVarint(3, element)])));
  }
  writeThemeSheet(ctx, st, Buffer.concat(parts));
  pushResult(ctx, { op: 'update_theme_style', id: themeId, themeId, name: op.styleName, element, created });
}

registerDesignExtension('upsert_layout', handleUpsertLayout);
registerDesignExtension('delete_layout', handleDeleteLayout);
registerDesignExtension('reorder_layouts', handleReorderLayouts);
registerDesignExtension('update_layout_parts', handleUpdateLayoutParts);
registerDesignExtension('update_theme_style', handleUpdateThemeStyle);
