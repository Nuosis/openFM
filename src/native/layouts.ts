// Native presentation catalog for the client read path (CP1): layouts, parts, objects, portals, value lists and
// themes, decoded through the vendored reader and checked against raw bytes where the reader is known to be partial.
//
// Raw-byte checks layered over the reader (evidence: docs/client-compatibility.md, evidence/client-read-cases.json):
// - Hide conditions (CP0 blocker B6). A genuine "Hide object when" stores its calculation tokens directly in the
//   object node's child 141 (kv 5). Chart objects use children 128.. as numbered formula slots with the tokens one
//   level deeper (child 141 -> child 5); the reader's calcTokens falls back to that nested form and reports chart
//   series formulas as hide conditions (Charts layouts 15/26/33). FileMaker's XML has no hide condition on those
//   charts. So: only the direct form is a hide condition; a chart's child 141 is a chart slot, never a hide; any
//   other child-141 form on a non-chart object is `undecoded` and suppresses the object (fail closed).
// - Value lists (CP0 blocker B5). The reader drops the display/sort options. Key 2 of a field list is
//   01 00 <flags> then tagged references. Across 21 field lists in seven files (Flicks plus six Claris templates)
//   flags 00 pair with FileMaker XML "first field shown, sorted by first, no second field" and flags 06 with
//   "first hidden, second shown, sorted by second". The two bits are not separable from these samples, so only
//   those two whole forms are admitted, with the observed tail 02 01 00 02 01 00 01 7a; anything else refuses.
// - Relationship joins. Raw predicate operator bytes 00 (FileMaker XML "Equal") and 06 ("CartesianProduct") are
//   labelled; others are unsupported. Sorted relationships are unsupported (their sort spec is not decoded).
import { buildTree, metadataTree, pathValue, readLayoutDesigns, readLayoutDesignsFromTree, withStyleProbe, type FmpDatabase, type FmpFile, type Theme, type LayoutDesign as ReaderDesign, type LayoutObject as ReaderObject, type Node, type Schema } from '../../vendor/fmp12-reader/src/index.ts';
import {
  SUPPORTED, unsupported,
  type ButtonNavigation, type CapabilityState, type ConditionRule, type FieldBinding, type MergeToken, type HideState, type LayoutDesign, type LayoutSummary, type ObjectFormulas,
  type PortalDescriptor, type PresentationCatalog, type RenderModel, type RenderObject, type RenderPart, type ThemeSummary, type ValueListDescriptor,
} from './presentation-types.ts';
import type { ResolvedStyle, ThemePresentation } from './presentation-types.ts';
import { defaultElement, partElement, resolve, scanThemeSheet, themeLayers, themePresentation, type GapEntry, type LayerInput, type ThemeGaps } from './styles.ts';
import { decodeChartSpec, type ChartSpec } from './charts.ts';
import type { Cancellation, Catalog, CatalogField } from './types.ts';
import { isMergeSymbolToken } from '../read/merge-symbols.ts';

const TO_XML_OFFSET = 1064960; // FileMaker XML occurrence id = native id + this (documentation only)
void TO_XML_OFFSET;

/** Join operators mapped from FileMaker raw predicate bytes (0..6). */
const JOIN_BYTES: Record<number, '=' | '≠' | '<' | '≤' | '>' | '≥' | '×'> = {
  0: '=', 1: '≠', 2: '<', 3: '≤', 4: '>', 5: '≥', 6: '×',
};
const VALUE_LIST_TAIL = '020100020100017a';

export interface RelationshipSupport {
  id: number;
  left: number;
  right: number;
  operators: ('=' | '≠' | '<' | '≤' | '>' | '≥' | '×')[];
  capability: CapabilityState;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

function readRef(b: Uint8Array, at: number): { value: number | undefined; next: number } | undefined {
  const len = b[at + 1];
  if (len === undefined || at + 2 + len > b.length) return undefined;
  return { value: pathValue(b.subarray(at + 2, at + 2 + len)), next: at + 2 + len };
}

/** Raw relationship predicates ([3,251,5,rel].3) checked against labelled operator bytes and the reader's model. */
function relationshipSupport(root: Node, schema: Schema, catalog: Catalog): Map<number, RelationshipSupport> {
  const out = new Map<number, RelationshipSupport>();
  const raw = root.child(3, 251, 5);
  const local = new Set(catalog.occurrences.filter((o) => o.local).map((o) => o.id));
  for (const r of schema.relationships) {
    const preds = [...(raw?.child(r.id)?.child(3)?.kv.values() ?? [])];
    const operators: ('=' | '≠' | '<' | '≤' | '>' | '≥' | '×')[] = [];
    let capability: CapabilityState = SUPPORTED;
    if (!local.has(r.leftTableOccurrenceId) || !local.has(r.rightTableOccurrenceId)) capability = unsupported('relationship-not-local');
    else if (!preds.length || preds.length !== r.predicates.length) capability = unsupported('relationship-predicates-not-decoded');
    else {
      for (const p of preds) {
        const op = JOIN_BYTES[p[0]];
        const l = readRef(p, 1);
        const rr = l && readRef(p, l.next);
        if (!op) { capability = unsupported(`join-operator-byte-${p[0].toString(16).padStart(2, '0')}`); break; }
        if (!l || l.value === undefined || !rr || rr.value === undefined) { capability = unsupported('join-field-reference-undecoded'); break; }
        operators.push(op);
      }
      if (capability.status === 'supported' && !r.predicates.every((p) => p.leftField !== undefined && p.rightField !== undefined)) capability = unsupported('join-field-missing');
      if (capability.status === 'supported' && r.sorted) capability = unsupported('relationship-sort-undecoded');
    }
    out.set(r.id, { id: r.id, left: r.leftTableOccurrenceId, right: r.rightTableOccurrenceId, operators, capability });
  }
  return out;
}

/** Raw value lists ([33,5]); field-list options from key 2 bytes (see header). */
function valueLists(root: Node, catalog: Catalog): ValueListDescriptor[] {
  const occ = new Map(catalog.occurrences.map((o) => [o.id, o]));
  const out: ValueListDescriptor[] = [];
  for (const [id, n] of root.child(33, 5)?.numbered() ?? []) {
    const name = n.name ?? '';
    const custom = n.textOrLong(3);
    if (custom !== undefined) {
      out.push({ id, name, source: 'custom', values: custom.split('\n'), capability: SUPPORTED });
      continue;
    }
    const k2 = n.kv.get(2);
    if (!k2) { out.push({ id, name, source: 'unknown', capability: unsupported('value-list-source-undecoded') }); continue; }
    if (k2[0] === 2) { out.push({ id, name, source: 'external', raw: hex(k2), capability: unsupported('external-value-list') }); continue; }
    if (k2[0] !== 1 || k2[1] !== 0 || k2.length < 4) { out.push({ id, name, source: 'unknown', raw: hex(k2), capability: unsupported('value-list-source-undecoded') }); continue; }
    const flags = k2[2];
    const nums: number[] = [];
    let at = 3;
    let broken = false;
    while (at < k2.length && nums.length < 5) {
      if (k2[at] === 0) { at += 2; continue; }
      const r = readRef(k2, at);
      if (!r) { broken = true; break; }
      nums.push(r.value ?? -1);
      at = r.next;
    }
    const tail = hex(k2.subarray(at));
    const [occurrenceId, fieldId, secondOccurrenceId, secondFieldId, relatedFromId] = nums;
    const raw = hex(k2);
    const base = { id, name, source: 'field' as const, raw };
    let capability: CapabilityState = SUPPORTED;
    let field: ValueListDescriptor['field'];
    if (broken || nums.length < 5 || nums.includes(-1) || tail !== VALUE_LIST_TAIL) capability = unsupported('value-list-layout-undecoded');
    else if (!occurrenceId || !fieldId) capability = unsupported('value-list-field-missing');
    else if (flags === 0x00 && !secondFieldId && !secondOccurrenceId) field = { occurrenceId, fieldId, showSecondOnly: false, sortBy: 'first' };
    else if (flags === 0x06 && secondFieldId && secondOccurrenceId === occurrenceId) field = { occurrenceId, fieldId, secondFieldId, showSecondOnly: true, sortBy: 'second' };
    else if (flags === 0x06 && secondFieldId && secondOccurrenceId && secondOccurrenceId !== occurrenceId) field = { occurrenceId, fieldId, secondOccurrenceId, secondFieldId, showSecondOnly: true, sortBy: 'second' };
    else capability = unsupported(`value-list-options-undecoded:${flags.toString(16).padStart(2, '0')}`);
    if (field && relatedFromId) field.relatedFromId = relatedFromId;
    if (field && capability.status === 'supported') {
      const o = occ.get(occurrenceId);
      const table = o && catalog.tables.find((t) => t.id === o.tableId);
      if (!o || !o.local || !table) capability = unsupported('value-list-occurrence-missing');
      else if (!table.fields.some((f) => f.id === fieldId)) capability = unsupported('value-list-field-missing');
      else if (field.secondFieldId) {
        const so = field.secondOccurrenceId ? occ.get(field.secondOccurrenceId) : o;
        const stable = so && catalog.tables.find((t) => t.id === so.tableId);
        if (!so || !so.local || !stable || !stable.fields.some((f) => f.id === field!.secondFieldId)) capability = unsupported('value-list-field-missing');
      }
      if (capability.status === 'supported' && field.relatedFromId) {
        const ro = occ.get(field.relatedFromId);
        if (!ro || !ro.local) capability = unsupported('value-list-occurrence-missing');
      }
    }
    out.push({ ...base, ...(field ? { field } : {}), capability });
  }
  return out;
}

/** Unique relationship path between two occurrences, or why there is none. */
export function pathBetween(from: number, to: number, rels: Map<number, RelationshipSupport>): { path?: number[]; capability: CapabilityState } {
  if (from === to) return { path: [], capability: SUPPORTED };
  const edges = new Map<number, { rel: number; other: number }[]>();
  for (const r of rels.values()) {
    edges.set(r.left, [...(edges.get(r.left) ?? []), { rel: r.id, other: r.right }]);
    edges.set(r.right, [...(edges.get(r.right) ?? []), { rel: r.id, other: r.left }]);
  }
  const found: number[][] = [];
  const walk = (at: number, seen: Set<number>, path: number[]) => {
    if (found.length > 1 || path.length > 12) return;
    if (at === to) { found.push([...path]); return; }
    for (const e of edges.get(at) ?? []) if (!seen.has(e.other)) { seen.add(e.other); path.push(e.rel); walk(e.other, seen, path); path.pop(); seen.delete(e.other); }
  };
  walk(from, new Set([from]), []);
  if (!found.length) return { capability: unsupported('no-relationship-path') };
  if (found.length > 1) return { capability: unsupported('ambiguous-relationship-path') };
  const bad = found[0].map((id) => rels.get(id)!).find((r) => r.capability.status !== 'supported');
  return { path: found[0], capability: bad ? bad.capability : SUPPORTED };
}

export function fieldCapability(f: CatalogField | undefined): CapabilityState {
  if (!f) return unsupported('field-missing');
  if (f.type === 'container') return f.kind === 'normal' ? SUPPORTED : unsupported('container-field');
  if (f.type === 'unknown' || f.kind === 'unknown') return unsupported('unknown-field');
  if (f.kind === 'summary') return unsupported('summary-field');
  if (f.kind === 'calculation' && !f.stored && !f.global) return unsupported('unstored-calculation');
  return SUPPORTED; // stored values, saved globals (globals.ts), and container blobs (media.ts) are native reads
}

/**
 * Merge tokens of a text object: `<<TO::Field>>` or `<<Field>>`. FileMaker's symbols (`<<//>>`, `<<::>>`, `<<##>>`,
 * `<<@@>>`, `<<||>>`, `<<$var>>` …) start with a non-name character and are not field tokens.
 */
export function mergeTokens(text: string): { token: string; occurrence?: string; field: string }[] {
  const out: { token: string; occurrence?: string; field: string }[] = [];
  for (const m of text.matchAll(/<<([^<>]{1,400})>>/g)) {
    const inner = m[1];
    if (/^[\/:#@|$?{}\s]/.test(inner)) continue;
    const at = inner.lastIndexOf('::');
    out.push(at > 0 ? { token: m[0], occurrence: inner.slice(0, at), field: inner.slice(at + 2) } : { token: m[0], field: inner });
  }
  return out;
}

/** A literal http(s) or data:text/html address, or undefined when the web viewer address is a calculation. */
export function literalWebUrl(formula: string | undefined): string | undefined {
  const m = formula && /^\s*"((?:[^"\\]|\\.)*)"\s*$/.exec(formula);
  if (!m) return undefined;
  const raw = m[1].replace(/\\(.)/g, '$1');
  if (/^data:text\/html/i.test(raw)) return raw;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/** Non-script button steps the client performs itself. */
export function buttonNavigation(action: ReaderObject['action']): ButtonNavigation | undefined {
  if (!action) return undefined;
  const p = (action.params ?? {}) as Record<string, any>;
  if (action.stepId === 6 && action.layoutId !== undefined) return { kind: 'layout', layoutId: action.layoutId };
  const to = p.tableOccurrence?.id;
  if (action.stepId === 74 && to !== undefined) {
    const layoutId = p.useLayout ? p.layout?.id : undefined;
    return { kind: 'related', occurrenceId: to, ...(layoutId !== undefined ? { layoutId } : {}), ...(p.newWindow ? { newWindow: true } : {}) };
  }
  switch (action.stepId) {
    case 7: return { kind: 'new-record' };
    case 8: return { kind: 'duplicate-record' };
    case 9: return { kind: 'delete-record', ...(p.noDialog ? { noDialog: true } : {}) };
    case 16: {
      const loc = p.location;
      if (loc === 'first' || loc === 'last' || loc === 'previous' || loc === 'next') return { kind: 'go-to-record', location: loc };
      return undefined;
    }
    case 22: return { kind: 'enter-find' };
    case 23: return { kind: 'show-all' };
    case 25: return { kind: 'omit-record' };
    case 27: return { kind: 'show-omitted' };
    case 30: {
      const v = p.view;
      if (v === 'form' || v === 'list' || v === 'table' || v === 'cycle') return { kind: 'view-as', view: v };
      return { kind: 'view-as', view: 'cycle' };
    }
    case 51: return { kind: 'revert-record' };
    case 75: return { kind: 'commit-record' };
    case 169: return { kind: 'close-popover' };
    default: return undefined;
  }
}

/** Capability of an object by its kind and action (bindings and portals refine it in Presentation.build). */
export function objectKindCapability(o: Pick<ReaderObject, 'kind' | 'action' | 'imageId'>): CapabilityState {
  switch (o.kind) {
    case 'text': case 'rectangle': case 'rounded-rectangle': case 'oval': case 'line': case 'group': case 'tab-control': case 'tab-panel':
    case 'field': case 'portal': case 'popover': case 'slide-control': case 'slide-panel': case 'button-bar': case 'web-viewer':
      return SUPPORTED;
    case 'graphic': return o.imageId !== undefined ? SUPPORTED : unsupported('image-asset-not-served');
    case 'button': case 'popover-button': {
      // No action: the button does nothing when clicked, as in FileMaker (a popover button opens its popover).
      if (!o.action) return SUPPORTED;
      if (o.action.stepId === 1 && o.action.scriptId !== undefined) return SUPPORTED;
      const nav = buttonNavigation(o.action);
      if (nav) return SUPPORTED;
      return unsupported('script-action-not-run');
    }
    case 'chart': return unsupported('chart');
    default: return unsupported('unknown-object-kind');
  }
}

const CONSTANT_TRUE = new Set(['True', '1']);
const CONSTANT_FALSE = new Set(['False', '0']);

export class Presentation {
  private readonly designs = new Map<number, LayoutDesign>();
  readonly relationships: Map<number, RelationshipSupport>;
  private readonly summary: PresentationCatalog;
  private readonly layoutNodes: Node | undefined;
  private readonly readerDesigns: Map<number, ReaderDesign>;
  private readonly catalogRef: Catalog;
  private readonly file?: FmpFile;
  private readonly treeRoot?: Node;
  private readonly schema: Schema;
  private readonly themes: Map<number, Theme>;
  private themeGapCache?: Map<number, { byPath: ThemeGaps; counts: Map<number, number> }>;
  private readonly layoutGapCache = new Map<number, { objects: Map<number, GapEntry[]>; layout: GapEntry[] }>();
  private readonly themePresentations = new Map<number, ThemePresentation>();

  /**
   * `cancel` (the request's Cancellation: {deadline, check()}) is checked between decoding stages. The reader decodes
   * all layout designs in one call that cannot be interrupted; when that call finishes past the deadline the caller
   * still caches this instance (the work is reusable) and the request fails with the explicit cancellation error.
   */
  constructor(db: FmpDatabase, catalog: Catalog, cancel?: Cancellation);
  constructor(tree: { root: Node; schema: Schema }, catalog: Catalog, cancel?: Cancellation);
  constructor(source: FmpDatabase | { root: Node; schema: Schema }, catalog: Catalog, cancel?: Cancellation) {
    this.catalogRef = catalog;
    const isTree = 'root' in source;
    const schema = source.schema;
    const meta = isTree ? source.root : metadataTree(source.file);
    this.relationships = relationshipSupport(meta, schema, catalog);
    const lists = valueLists(meta, catalog);
    cancel?.check();
    const decoded = isTree ? readLayoutDesignsFromTree(source.root, schema) : readLayoutDesigns(source.file, schema);
    this.readerDesigns = new Map(decoded.layouts.map((l) => [l.id, l]));
    if (isTree) {
      this.treeRoot = source.root;
      this.layoutNodes = source.root.child(4, 5);
    } else {
      this.file = source.file;
      this.layoutNodes = buildTree(source.file, () => true, source.file.chunks(undefined, [4, 5])).child(4, 5);
    }
    this.schema = schema;
    this.themes = new Map(decoded.themes.map((t) => [t.id, t]));
    const themes: ThemeSummary[] = decoded.themes.map((t) => ({ id: t.id, name: t.internalName ?? t.name, ...(t.name ? { displayName: t.name } : {}) }));
    const occ = new Map(catalog.occurrences.map((o) => [o.id, o]));
    const layouts: LayoutSummary[] = schema.layouts.map((l) => {
      const d = this.readerDesigns.get(l.id);
      const o = d?.tableOccurrenceId !== undefined ? occ.get(d.tableOccurrenceId) : undefined;
      const capability = !d ? unsupported('layout-design-undecoded') : !o ? unsupported('layout-occurrence-missing') : !o.local ? unsupported('layout-occurrence-external') : SUPPORTED;
      return { id: l.id, name: l.name, ...(o ? { occurrenceId: o.id, tableId: o.tableId } : {}), view: d?.view ?? 'form', ...(d?.themeId !== undefined ? { themeId: d.themeId } : {}), capability };
    });
    const fo = schema.fileOptions;
    const fileOptions = fo && (fo.openLayoutId !== undefined || fo.onFirstWindowOpen?.scriptId !== undefined)
      ? {
          ...(fo.openLayoutId !== undefined ? { openLayoutId: fo.openLayoutId } : {}),
          ...(fo.onFirstWindowOpen?.scriptId !== undefined ? { hasOnFirstWindowOpen: true } : {}),
        }
      : undefined;
    this.summary = { layouts, valueLists: lists, themes, ...(fileOptions ? { fileOptions } : {}) };
  }

  static fromTree(root: Node, schema: Schema, catalog: Catalog, cancel?: Cancellation): Presentation {
    return new Presentation({ root, schema }, catalog, cancel);
  }

  catalog(): PresentationCatalog {
    return this.summary;
  }

  /** Server-side button script-parameter formula (never serialized on RenderObject). */
  buttonParameter(layoutId: number, objectId: number): string | undefined {
    const d = this.readerDesigns.get(layoutId);
    if (!d) return undefined;
    const find = (objs: readonly ReaderObject[]): ReaderObject | undefined => {
      for (const o of objs) {
        if (o.id === objectId) return o;
        if (o.children?.length) {
          const hit = find(o.children);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    const p = find(d.objects)?.action?.parameter;
    return typeof p === 'string' && p.length > 0 ? p : undefined;
  }

  /** Server-side layout trigger parameter formula (never serialized on RenderModel). */
  triggerParameter(layoutId: number, event: string): string | undefined {
    const d = this.readerDesigns.get(layoutId);
    const p = d?.triggers?.find((t) => t.event === event)?.parameter;
    return typeof p === 'string' && p.length > 0 ? p : undefined;
  }

  /** Server-side object/field/panel trigger parameter formula (never serialized on RenderModel). */
  objectTriggerParameter(layoutId: number, objectId: number, event: string): string | undefined {
    const d = this.readerDesigns.get(layoutId);
    if (!d) return undefined;
    const find = (objs: ReaderObject[]): ReaderObject | undefined => {
      for (const o of objs) {
        if (o.id === objectId) return o;
        if (o.children?.length) {
          const hit = find(o.children);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    const p = find(d.objects)?.triggers?.find((t) => t.event === event)?.parameter;
    return typeof p === 'string' && p.length > 0 ? p : undefined;
  }

  valueList(id: number): ValueListDescriptor | undefined {
    return this.summary.valueLists.find((v) => v.id === id);
  }

  /** Server-side design (render model + formulas). Undefined for an unknown layout id. */
  /** Unknown native style property ids per theme and element path (vendor style probe; computed once). */
  private themeGaps(): Map<number, { byPath: ThemeGaps; counts: Map<number, number> }> {
    if (!this.themeGapCache) {
      // Scan each compiled theme sheet directly (B1c): named-style gaps are kept apart from element defaults.
      const out = new Map<number, { byPath: ThemeGaps; counts: Map<number, number> }>();
      const root = this.treeRoot ?? buildTree(this.file!, () => true, this.file!.chunks(undefined, [6, 5]));
      for (const [id, t] of root.child(6, 5)?.numbered() ?? []) {
        const sheet = t.segments.get(22) ?? t.kv.get(22) ?? t.child(22)?.longBytes();
        const { gaps, counts } = scanThemeSheet(sheet);
        out.set(id, { byPath: gaps, counts });
      }
      this.themeGapCache = out;
    }
    return this.themeGapCache;
  }

  /** Unknown native style property ids on one layout's objects and its own/part styles (one extra decode, cached). */
  private layoutGaps(layoutId: number): { objects: Map<number, GapEntry[]>; layout: GapEntry[] } {
    let g = this.layoutGapCache.get(layoutId);
    if (!g) {
      const found = { objects: new Map<number, GapEntry[]>(), layout: [] as GapEntry[] };
      const seen = new Set<string>();
      withStyleProbe(() => (this.treeRoot ? readLayoutDesignsFromTree(this.treeRoot, this.schema, new Set([layoutId])) : readLayoutDesigns(this.file!, this.schema, new Set([layoutId]))), (x) => {
        if (x.known || x.theme !== undefined) return;
        // The table view decodes objects a second time: keep one entry per object/property/part/state/value.
        const key = `${x.object}|${x.id}|${x.part}|${x.state}|${JSON.stringify(x.value)}`;
        if (seen.has(key)) return;
        seen.add(key);
        const e: GapEntry = { id: x.id, value: x.value, part: x.part, state: x.state };
        if (x.object !== undefined) found.objects.set(x.object, [...(found.objects.get(x.object) ?? []), e]);
        else found.layout.push(e);
      });
      this.layoutGapCache.set(layoutId, (g = found));
    }
    return g;
  }

  /** GET /themes/{id} payload (callers must check the theme is referenced by an accessible layout). */
  themePresentation(themeId: number): ThemePresentation | undefined {
    const cached = this.themePresentations.get(themeId);
    if (cached) return cached;
    const theme = this.themes.get(themeId);
    if (!theme) return undefined;
    const used = new Map<string, string | undefined>();
    const walk = (objs: ReaderObject[]) => { for (const o of objs) { if (o.style?.name) used.set(o.style.name, o.style.displayName); walk(o.children ?? []); } };
    for (const d of this.readerDesigns.values()) {
      if (d.themeId !== themeId) continue;
      if (d.style?.name) used.set(d.style.name, d.style.displayName);
      for (const p of d.parts) if (p.style?.name) used.set(p.style.name, p.style.displayName);
      walk(d.objects);
    }
    const gaps = this.themeGaps().get(themeId) ?? { byPath: new Map(), counts: new Map() };
    const tp = themePresentation(theme, gaps.byPath, used, gaps.counts);
    this.themePresentations.set(themeId, tp);
    return tp;
  }

  /** `cancel` is checked while converting objects; a cancelled build is not cached. */
  design(layoutId: number, cancel?: Cancellation): LayoutDesign | undefined {
    const cached = this.designs.get(layoutId);
    if (cached) return cached;
    const summary = this.summary.layouts.find((l) => l.id === layoutId);
    const d = this.readerDesigns.get(layoutId);
    if (!summary || !d) return undefined;
    cancel?.check();
    const built = this.build(summary, d, cancel);
    this.designs.set(layoutId, built);
    return built;
  }

  private build(summary: LayoutSummary, d: ReaderDesign, cancel?: Cancellation): LayoutDesign {
    let converted = 0;
    const formulas = new Map<number, ObjectFormulas>();
    const conditions = new Map<number, { rules: ConditionRule[]; complete: boolean; stored: number }>();
    const charts = new Map<number, ChartSpec>();
    const portals: PortalDescriptor[] = [];
    const valueListIds = new Set<number>();
    const rawObjects = this.layoutNodes?.child(d.id)?.child(5);
    const occ = new Map(this.catalogRef.occurrences.map((o) => [o.id, o]));
    const tables = new Map(this.catalogRef.tables.map((t) => [t.id, t]));

    const binding = (ref: { tableOccurrenceId: number; fieldId: number }, repetitions: number, context: number | undefined): FieldBinding => {
      const o = occ.get(ref.tableOccurrenceId);
      const table = o ? tables.get(o.tableId) : undefined;
      const base = { occurrenceId: ref.tableOccurrenceId, fieldId: ref.fieldId, repetition: 1, repetitions: Math.max(1, repetitions) };
      if (!o || !table) return { ...base, capability: unsupported('occurrence-missing') };
      if (!o.local) return { ...base, tableId: o.tableId, capability: unsupported('occurrence-external') };
      const f = table.fields.find((x) => x.id === ref.fieldId);
      // Globals are reachable from any context without a relationship (FileMaker shows them on unrelated layouts).
      if (f?.global) return { ...base, tableId: o.tableId, capability: fieldCapability(f) };
      if (context === undefined) return { ...base, tableId: o.tableId, capability: unsupported('no-layout-context') };
      const p = pathBetween(context, ref.tableOccurrenceId, this.relationships);
      const fc = fieldCapability(f);
      const capability = p.capability.status !== 'supported' ? p.capability : fc;
      return { ...base, tableId: o.tableId, ...(p.path ? { path: p.path } : {}), capability };
    };

    const hideOf = (o: ReaderObject): { state: HideState; formula?: string } => {
      const node141 = rawObjects?.child(o.id)?.child(141);
      if (o.kind === 'chart') return { state: { kind: 'none' } }; // child 141 is a chart formula slot (B6)
      if (!node141) return { state: { kind: 'none' } };
      const direct = node141.kv.get(5) ?? node141.segments.get(5);
      if (!direct || !o.hide) return { state: { kind: 'undecoded', reason: 'hide-condition-form-undecoded' } };
      const text = o.hide.formula.trim();
      if (CONSTANT_TRUE.has(text)) return { state: { kind: 'constant', hidden: true, inFind: o.hide.inFind }, formula: o.hide.formula };
      if (CONSTANT_FALSE.has(text)) return { state: { kind: 'constant', hidden: false, inFind: o.hide.inFind }, formula: o.hide.formula };
      return { state: { kind: 'formula', inFind: o.hide.inFind }, formula: o.hide.formula };
    };

    const occByName = new Map(this.catalogRef.occurrences.map((o) => [o.name, o]));
    const merges = (text: string, context: number | undefined): MergeToken[] => {
      const out: MergeToken[] = [];
      for (const t of mergeTokens(text)) {
        const occurrenceId = t.occurrence !== undefined ? occByName.get(t.occurrence)?.id : context;
        const table = occurrenceId !== undefined ? tables.get(occ.get(occurrenceId)?.tableId ?? -1) : undefined;
        const field = table?.fields.find((x) => x.name === t.field);
        // Unqualified named merge symbols (<<RecordNumber>>, <<LayoutName>>, etc.) are resolved separately unless a
        // real field on the layout's table carries that exact name.
        if (t.occurrence === undefined && !field && isMergeSymbolToken(t.field)) continue;
        if (occurrenceId === undefined) {
          out.push({ token: t.token, reason: t.occurrence !== undefined ? 'merge-occurrence-missing' : 'no-layout-context' });
          continue;
        }
        if (!field) {
          out.push({ token: t.token, reason: 'merge-field-missing' });
          continue;
        }
        const b = binding({ tableOccurrenceId: occurrenceId, fieldId: field.id }, 1, context);
        out.push({ token: t.token, binding: b, ...('reason' in b.capability ? { reason: b.capability.reason } : {}) });
      }
      return out;
    };

    const theme = d.themeId !== undefined ? this.themes.get(d.themeId) : undefined;
    const tgaps = d.themeId !== undefined ? this.themeGaps().get(d.themeId)?.byPath : undefined;
    const lgaps = this.layoutGaps(d.id);
    const styleOf = (st: ReaderObject['style'] | undefined, element: number | undefined, container: number | undefined, localGaps: GapEntry[] | undefined): ResolvedStyle => {
      const { layers, extra } = themeLayers(theme, tgaps, element, container, st?.name, st?.displayName);
      const local: LayerInput = { layer: { kind: 'local' }, rules: st?.rules ?? [], unknowns: localGaps };
      return resolve(d.themeId, element, [...layers, local], extra);
    };
    const partEls = d.parts.map((p) => ({ top: p.top, bottom: p.top + p.height, element: p.style?.element ?? partElement(p.kind) }));
    const containerOf = (o: ReaderObject) => partEls.find((p) => o.bounds.top >= p.top && o.bounds.top < p.bottom)?.element;
    const partOf = new Map<number, number | undefined>();
    for (const o of d.objects) partOf.set(o.id, containerOf(o));
    const convert = (o: ReaderObject, context: number | undefined, container: number | undefined = partOf.get(o.id)): RenderObject => {
      if ((++converted & 63) === 0) cancel?.check();
      const hide = hideOf(o);
      const f: ObjectFormulas = {};
      if (hide.formula) f.hide = hide.formula;
      if (o.conditions?.length) f.conditions = o.conditions.map((c) => c.formula);
      if (o.tooltip) f.tooltip = o.tooltip;
      if (o.placeholder) f.placeholder = o.placeholder;
      if (o.label && o.kind === 'button') f.buttonLabel = o.label;
      let capability = objectKindCapability(o);
      const out: RenderObject = {
        id: o.id, kind: o.kind, bounds: { ...o.bounds }, anchors: { ...o.anchors },
        ...(o.name ? { name: o.name } : {}),
        ...(o.text !== undefined && o.kind !== 'field' ? { text: o.text } : {}),
        ...(o.style?.name || o.style?.element !== undefined ? { style: { ...(o.style.name ? { name: o.style.name } : {}), ...(o.style.element !== undefined ? { element: o.style.element } : {}) } } : {}),
        hide: hide.state,
        conditionalRules: o.conditions?.length ?? 0,
        triggers: !!o.triggers?.length,
        ...(o.triggers?.length
          ? {
              objectTriggers: o.triggers.map((t) => ({
                event: t.event,
                ...(t.scriptId !== undefined ? { scriptId: t.scriptId } : {}),
                ...(t.modes?.length ? { modes: [...t.modes] } : {}),
              })),
            }
          : {}),
        capability,
      };
      if (o.action) {
        const scriptName = o.action.scriptId !== undefined
          ? this.schema.scripts?.find((s) => s.id === o.action!.scriptId)?.name
          : undefined;
        const navigation = buttonNavigation(o.action);
        out.action = {
          step: o.action.step,
          ...(o.action.scriptId !== undefined ? { scriptId: o.action.scriptId } : {}),
          ...(scriptName ? { scriptName } : {}),
          ...(navigation ? { navigation } : {}),
        };
      }
      if (o.text && o.kind !== 'field' && o.text.includes('<<')) {
        const m = merges(o.text, context);
        if (m.length) out.merges = m;
      }
      if (o.kind === 'popover-button' && o.target !== undefined) out.popoverId = o.target;
      if (o.kind === 'popover' && o.titleBar) out.titleBar = true;
      if (o.kind === 'slide-control') out.slide = { dots: !o.noDots, swipe: !o.noSwipe };
      if (o.kind === 'button-bar' && o.activeSegment !== undefined) out.activeSegmentId = o.activeSegment;
      if (o.kind === 'web-viewer') {
        const url = literalWebUrl(o.webUrl);
        out.web = {
          ...(url ? { url } : {}),
          dynamic: !url && !!o.webUrl,
          allowInteraction: o.webOptions?.interaction !== false,
        };
        if (o.webUrl) f.webUrl = o.webUrl;
      }
      if (o.locked) out.locked = true;
      if (o.hideWhenPrinting) out.hideWhenPrinting = true;
      if (o.icon) {
        out.icon = { imageId: o.icon.imageId, size: o.icon.size, display: o.icon.display };
      }
      if (o.kind === 'graphic' && o.imageId !== undefined) {
        out.graphicImageId = o.imageId;
      }
      if (o.kind === 'chart') {
        const spec = decodeChartSpec(rawObjects?.child(o.id), this.schema, summary.occurrenceId);
        if (spec) {
          charts.set(o.id, spec);
          out.chart = { objectId: o.id, chartType: spec.chartType, dataSource: spec.dataSource };
          capability = SUPPORTED;
        }
      }
      if (o.field) {
        out.binding = binding(o.field, o.field.repetitions, context);
        out.display = o.field.display;
        if (o.field.valueListId !== undefined) { out.valueListId = o.field.valueListId; valueListIds.add(o.field.valueListId); }
        if (o.field.format) out.format = { ...(o.field.format.number ? { number: { ...o.field.format.number } } : {}), ...(o.field.format.date ? { date: { ...o.field.format.date } } : {}), ...(o.field.format.time ? { time: { ...o.field.format.time } } : {}) };
        if (o.field.behavior?.browse) out.entry = o.field.behavior.browse;
        if (o.field.behavior?.concealed) out.concealed = true;
        if (o.field.behavior?.scrollBar) out.scrollBar = true;
        if (o.field.behavior?.selectOnEntry) out.selectOnEntry = true;
        if (o.field.format?.container) {
          out.containerFormat = o.field.format.container === 'fit' ? 'reduce-or-enlarge' : o.field.format.container;
        }
      }
      if (o.kind === 'tab-control' && o.target !== undefined) out.defaultPanelId = o.target;
      if (o.kind === 'tab-panel' && o.text !== undefined) out.tabLabel = o.text;
      let childContext = context;
      if (o.portal) {
        const p = o.portal;
        const po = occ.get(p.tableOccurrenceId);
        const current = context !== undefined && p.tableOccurrenceId === context;
        const path = current || context === undefined ? undefined : pathBetween(context, p.tableOccurrenceId, this.relationships);
        // Distinct refusals: missing/external occurrence, no resolved layout context (CP13-7), current-table portal.
        let pc: CapabilityState = !po ? unsupported('portal-occurrence-missing')
          : !po.local ? unsupported('portal-occurrence-external')
          : context === undefined ? unsupported('portal-without-layout-context')
          : current ? SUPPORTED
          : path ? path.capability : unsupported('no-relationship-path');
        if (pc.status === 'supported' && p.sort?.some((s) => s.valueListId !== undefined)) pc = unsupported('portal-sort-by-value-list');
        if (p.filter) f.portalFilter = p.filter;
        let allowCreate = false;
        if (!current && path?.path?.length === 1) {
          const sr = this.schema.relationships.find((r) => r.id === path.path![0]);
          const rs = this.relationships.get(path.path[0]);
          if (sr && rs && rs.operators.length > 0 && rs.operators.every((op) => op === '=')) {
            allowCreate = sr.leftTableOccurrenceId === context && sr.rightTableOccurrenceId === p.tableOccurrenceId
              ? sr.rightCreate === true
              : sr.rightTableOccurrenceId === context && sr.leftTableOccurrenceId === p.tableOccurrenceId
                ? sr.leftCreate === true
                : false;
          }
        }
        const desc: PortalDescriptor = {
          objectId: o.id, layoutId: d.id, occurrenceId: p.tableOccurrenceId, ...(po ? { tableId: po.tableId } : {}),
          kind: current ? 'current-table' : 'related', ...(path?.path ? { path: path.path } : {}),
          rows: p.rows, initialRow: p.initialRow,
          ...(p.sort?.length ? { sort: p.sort.map((s) => ({ occurrenceId: s.field.tableOccurrenceId, fieldId: s.field.fieldId, descending: !!s.descending, ...(s.valueListId !== undefined ? { valueListId: s.valueListId } : {}) })) } : {}),
          filtered: !!p.filter, scrolling: !!p.scrolling, allowDelete: !!p.allowDelete,
          ...(allowCreate ? { allowCreate: true } : {}),
          rowObjectIds: (o.children ?? []).map((c) => c.id), capability: pc,
        };
        out.portal = desc;
        portals.push(desc);
        capability = pc;
        childContext = p.tableOccurrenceId;
      }
      out.capability = capability;
      if (Object.keys(f).length) formulas.set(o.id, f);
      out.resolvedStyle = styleOf(o.style, o.style?.element ?? defaultElement(o.kind, o.field?.display), container, lgaps.objects.get(o.id));
      // C1b B3: stored rules = numbered children >= 128 of object child 138 (the reader's own rule list); decoded
      // rules carry a formula. A stored rule without a decoded formula makes the object's formatting unsupported.
      const stored = [...(rawObjects?.child(o.id)?.child(138)?.numbered() ?? [])].filter(([n]) => n >= 128).length;
      if (stored || o.conditions?.length) {
        const element = out.resolvedStyle.element;
        const rules: ConditionRule[] = (o.conditions ?? []).map((c, i) => ({ index: i + 1, formula: c.formula, overlay: resolve(d.themeId, element, [{ layer: { kind: 'conditional' }, rules: c.rules }]) }));
        conditions.set(o.id, { rules, complete: rules.length === stored, stored });
      }
      if (o.children?.length) out.children = o.children.map((c) => convert(c, childContext, container));
      return out;
    };

    const context = summary.capability.status === 'supported' ? summary.occurrenceId : undefined;
    const objects = d.objects.map((o) => convert(o, context));
    const parts: RenderPart[] = d.parts.map((p) => {
      const isGrand = p.kind === 'leading-grand-summary' || p.kind === 'trailing-grand-summary';
      const isSub = p.kind === 'sub-summary-leading' || p.kind === 'sub-summary-trailing';
      return {
        kind: p.kind, kindId: p.kindId, top: p.top, height: p.height,
        resolvedStyle: styleOf(p.style, p.style?.element ?? partElement(p.kind), undefined, undefined),
        ...(p.style?.name ? { style: p.style.name } : {}),
        ...(p.breakField ? { breakField: { occurrenceId: p.breakField.tableOccurrenceId, fieldId: p.breakField.fieldId } } : {}),
        ...(isSub ? { summaryPlacement: p.kind === 'sub-summary-leading' ? 'leading' as const : 'trailing' as const } : {}),
        capability: isGrand ? SUPPORTED
          : isSub ? (p.breakField ? SUPPORTED : unsupported('sub-summary-break-field-undecoded'))
          : p.kind === 'unknown' ? unsupported('unknown-part') : SUPPORTED,
      };
    });
    const render: RenderModel = {
      layoutId: d.id, name: summary.name,
      ...(summary.occurrenceId !== undefined ? { occurrenceId: summary.occurrenceId, tableId: summary.tableId } : {}),
      view: summary.view, ...(d.viewsAllowed ? { viewsAllowed: d.viewsAllowed } : {}),
      ...(d.width ? { width: d.width } : {}), ...(d.themeId !== undefined ? { themeId: d.themeId } : {}),
      parts, objects, ...(d.tabOrder ? { tabOrder: d.tabOrder } : {}),
      layoutTriggers: (d.triggers ?? []).map((t) => ({
        event: t.event,
        ...(t.scriptId !== undefined ? { scriptId: t.scriptId } : {}),
        ...(t.modes?.length ? { modes: [...t.modes] } : {}),
      })),
      portals, valueListIds: [...valueListIds].sort((a, b) => a - b),
      // Unknown property ids on the layout or its parts cannot be told apart by the probe: attributed to the layout.
      resolvedStyle: styleOf(d.style, d.style?.element ?? 20, undefined, lgaps.layout),
      capability: summary.capability,
    };
    return { render, formulas, conditions, ...(charts.size ? { charts } : {}) };
  }
}
