// Read-only design views for the browser client (Stream A3): the relationship graph and the script workspace.
//
// Relationship graph: one entry per table occurrence with its graph box read from the raw definition
// [3, 17, 5, occ].k2 (float32 BE x/y/width/height at bytes 7/11/15/19, colour at bytes len-4..len-2: the layout
// design-schema-ext.ts writes and schema.ts reads), its base table's fields, an anchor-buoy group (connected component
// of the relationship graph) and every relationship with its predicates and create/delete options. Occurrences whose
// box is missing or zero-sized get a deterministic anchor-buoy placement (coordSource 'fallback'). Each occurrence also
// carries FileMaker's 3-state box display mode (u32BE at k2 bytes len-8..len-4, just before the colour: 0 all fields,
// 1 match fields only, 2 header bar only) and each relationship a per-side cardinality inferred from its match fields'
// options (unique / serial / UUID auto-enter: one; otherwise many).
//
// Script workspace: the Scripts menu order ([17, 1, 7]) as a folder tree, each script's step count, full-access flag
// and line count, and per script the decoded steps with control-structure indentation and link targets.
//
// Strictly read-only. Nothing here reads accounts, privilege sets, formulas or field comments. Callers that must
// restrict what a principal sees pass a scope (ids it may see); without one every object is listed.
import type { Node, Schema, ScriptStep } from '../../vendor/fmp12-reader/src/index.ts';
import type { ReadSnapshot } from '../native/read-snapshot.ts';

export type GraphOperator = '=' | '≠' | '<' | '≤' | '>' | '≥' | '×';

/** FileMaker's table occurrence box mode: all fields, match fields only, or the header bar only. */
export type GraphDisplayState = 'expanded' | 'keys' | 'collapsed';

export type GraphCardinality = 'one' | 'many' | 'unknown';

export interface GraphField {
  id: number;
  name: string;
  type: string;
  kind: string;
  /** Used as a match field by a relationship on this occurrence. */
  isKey: boolean;
}

export interface GraphOccurrence {
  id: number;
  name: string;
  baseTableId: number | null;
  baseTableName: string | null;
  /** Base table of this file (false: an external data source). */
  local: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 'native' when the box comes from the file; 'fallback' when it was placed here. */
  coordSource: 'native' | 'fallback';
  /** Header colour #rrggbb, or null when the definition stores none. */
  color: string | null;
  /** Box display mode stored in the file (fallback-placed boxes: 'expanded' up to 12 fields, else 'keys'). */
  displayState: GraphDisplayState;
  fields: GraphField[];
  groupId: number;
  groupName: string;
  isAnchor: boolean;
}

export interface GraphPredicate {
  leftFieldId: number;
  leftFieldName: string | null;
  operator: GraphOperator;
  rightFieldId: number;
  rightFieldName: string | null;
}

export interface GraphRelationship {
  id: number;
  leftOccurrenceId: number;
  rightOccurrenceId: number;
  predicates: GraphPredicate[];
  allowCreateLeft: boolean;
  allowCreateRight: boolean;
  deleteLeft: boolean;
  deleteRight: boolean;
  sorted: boolean;
  /** Records each side may match: 'one' when its match fields identify a record, 'unknown' when they cannot be read. */
  cardinalityLeft?: GraphCardinality;
  cardinalityRight?: GraphCardinality;
}

export interface GraphGroup {
  id: number;
  name: string;
  anchorId: number;
  occurrenceIds: number[];
}

export interface RelationshipGraphData {
  occurrences: GraphOccurrence[];
  relationships: GraphRelationship[];
  groups: GraphGroup[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface GraphScope {
  /** Occurrences the caller may see; relationships are kept only when both ends are visible. */
  occurrenceIds?: ReadonlySet<number>;
}

const OPERATORS = new Set<string>(['=', '≠', '<', '≤', '>', '≥', '×']);
const FALLBACK = {
  width: 210,
  header: 24,
  bodyPad: 4,
  row: 16,
  maxRows: 8,
  colGap: 140,
  rowGap: 26,
  groupGap: 56,
  groupColGap: 120,
  soloCols: 4,
  soloColGap: 48,
};

interface RawBox {
  x: number;
  y: number;
  width: number;
  height: number;
  color: string | null;
  displayState: GraphDisplayState;
}

const DISPLAY_STATES: readonly GraphDisplayState[] = ['expanded', 'keys', 'collapsed'];
const FALLBACK_EXPANDED_MAX_FIELDS = 12;

/** The stored display mode (u32BE right before the 4-byte RGBA colour), or null when absent or not a known value. */
function storedDisplayState(k2: Uint8Array): GraphDisplayState | null {
  if (k2.length < 35) return null;
  const v = new DataView(k2.buffer, k2.byteOffset, k2.byteLength).getUint32(k2.length - 8, false);
  return DISPLAY_STATES[v] ?? null;
}

/** Graph box, colour and display mode from a raw [3, 17, 5, occ].k2 definition (null when it is not a form schema.ts reads). */
export function decodeOccurrenceBox(k2: Uint8Array | undefined): RawBox | null {
  if (!k2 || k2.length < 23 || k2[4] !== 2) return null;
  const dv = new DataView(k2.buffer, k2.byteOffset, k2.byteLength);
  const color = k2.length >= 35 ? '#' + [...k2.subarray(k2.length - 4, k2.length - 1)].map((x) => x.toString(16).padStart(2, '0')).join('') : null;
  return {
    x: dv.getFloat32(7, false),
    y: dv.getFloat32(11, false),
    width: dv.getFloat32(15, false),
    height: dv.getFloat32(19, false),
    color,
    displayState: storedDisplayState(k2) ?? 'keys',
  };
}

const usable = (b: { x: number; y: number; width: number; height: number } | null | undefined): boolean =>
  !!b && [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0 && Math.abs(b.x) < 1e7 && Math.abs(b.y) < 1e7;

export function buildRelationshipGraphData(snapshot: ReadSnapshot, scope: GraphScope = {}): RelationshipGraphData {
  const schema = snapshot.designSchema();
  const catalog = snapshot.catalog();
  const root: Node | undefined = snapshot.rootNode?.();
  const occNodes = root?.child(3, 17, 5);
  const localById = new Map(catalog.occurrences.map((o) => [o.id, o.local]));
  const tables = new Map(schema.tables.map((t) => [t.id, t]));
  const visible = (id: number) => !scope.occurrenceIds || scope.occurrenceIds.has(id);

  const tos = schema.tableOccurrences.filter((o) => visible(o.id));
  const toIds = new Set(tos.map((o) => o.id));
  const rels = schema.relationships.filter((r) => toIds.has(r.leftTableOccurrenceId) && toIds.has(r.rightTableOccurrenceId));

  // Match fields per occurrence.
  const keys = new Map<number, Set<number>>();
  const addKey = (occ: number, field: number) => {
    let s = keys.get(occ);
    if (!s) keys.set(occ, (s = new Set()));
    s.add(field);
  };
  for (const r of rels) {
    for (const p of r.predicates) {
      if (p.operator === '×') continue;
      addKey(r.leftTableOccurrenceId, p.leftFieldId);
      addKey(r.rightTableOccurrenceId, p.rightFieldId);
    }
  }

  // Undirected adjacency, connected components (anchor-buoy table occurrence groups).
  const adj = new Map<number, number[]>(tos.map((o) => [o.id, []]));
  for (const r of rels) {
    adj.get(r.leftTableOccurrenceId)!.push(r.rightTableOccurrenceId);
    adj.get(r.rightTableOccurrenceId)!.push(r.leftTableOccurrenceId);
  }
  const layoutCount = new Map<number, number>();
  for (const l of schema.layouts) if (l.tableOccurrenceId !== undefined) layoutCount.set(l.tableOccurrenceId, (layoutCount.get(l.tableOccurrenceId) ?? 0) + 1);
  const byId = new Map(tos.map((o) => [o.id, o]));
  const baseName = (id: number) => {
    const t = byId.get(id)?.baseTableId;
    return t === undefined ? undefined : tables.get(t)?.name;
  };
  // Anchor: the occurrence most layouts are based on, then one named like its base table, then most connected, then lowest id.
  const anchorScore = (id: number): [number, number, number, number] => [
    layoutCount.get(id) ?? 0,
    byId.get(id)?.name.toLowerCase() === baseName(id)?.toLowerCase() ? 1 : 0,
    adj.get(id)!.length,
    -id,
  ];
  const better = (a: number, b: number) => {
    const sa = anchorScore(a), sb = anchorScore(b);
    for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return sa[i] > sb[i];
    return false;
  };
  const groupOf = new Map<number, number>();
  const groups: GraphGroup[] = [];
  for (const o of [...tos].sort((a, b) => a.id - b.id)) {
    if (groupOf.has(o.id)) continue;
    const members: number[] = [];
    const stack = [o.id];
    groupOf.set(o.id, -1);
    while (stack.length) {
      const id = stack.pop()!;
      members.push(id);
      for (const n of adj.get(id)!) if (!groupOf.has(n)) (groupOf.set(n, -1), stack.push(n));
    }
    members.sort((a, b) => a - b);
    let anchor = members[0];
    for (const m of members) if (better(m, anchor)) anchor = m;
    const g: GraphGroup = { id: anchor, name: byId.get(anchor)!.name, anchorId: anchor, occurrenceIds: members };
    for (const m of members) groupOf.set(m, g.id);
    groups.push(g);
  }
  groups.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id - b.id);
  const groupById = new Map(groups.map((g) => [g.id, g]));

  const fieldsOf = (o: Schema['tableOccurrences'][number]): GraphField[] => {
    const t = o.dataSourceId ? undefined : o.baseTableId === undefined ? undefined : tables.get(o.baseTableId);
    const k = keys.get(o.id);
    return (t?.fields ?? []).map((f) => ({ id: f.id, name: f.name, type: f.type, kind: f.kind, isKey: !!k?.has(f.id) }));
  };

  const occurrences: GraphOccurrence[] = tos.map((o) => {
    const k2 = occNodes?.child(o.id)?.kv.get(2);
    const raw = decodeOccurrenceBox(k2);
    const box = usable(raw) ? raw : usable(o.graph ? { x: o.graph.left, y: o.graph.top, width: o.graph.width, height: o.graph.height } : null)
      ? { x: o.graph!.left, y: o.graph!.top, width: o.graph!.width, height: o.graph!.height, color: o.color ?? null }
      : null;
    const g = groupById.get(groupOf.get(o.id)!)!;
    const local = o.dataSourceId ? false : (localById.get(o.id) ?? true);
    const fields = fieldsOf(o);
    const stored = raw && k2 ? storedDisplayState(k2) : null;
    const displayState: GraphDisplayState = stored ?? (box ? 'keys' : fields.length <= FALLBACK_EXPANDED_MAX_FIELDS ? 'expanded' : 'keys');
    return {
      id: o.id,
      name: o.name,
      baseTableId: o.baseTableId ?? null,
      baseTableName: local && o.baseTableId !== undefined ? (tables.get(o.baseTableId)?.name ?? null) : null,
      local,
      x: box?.x ?? 0,
      y: box?.y ?? 0,
      width: box?.width ?? 0,
      height: box?.height ?? 0,
      coordSource: box ? 'native' : 'fallback',
      color: raw?.color ?? o.color ?? null,
      displayState,
      fields,
      groupId: g.id,
      groupName: g.name,
      isAnchor: g.anchorId === o.id,
    } satisfies GraphOccurrence;
  });

  placeFallbacks(occurrences, groups, adj);

  const fieldName = (occ: number, field: number): string | null => {
    const o = byId.get(occ);
    if (!o || o.dataSourceId || o.baseTableId === undefined) return null;
    return tables.get(o.baseTableId)?.fields.find((f) => f.id === field)?.name ?? null;
  };
  // Cardinality per side: 'one' when every predicate is '=' and a match field on that side identifies a record (unique
  // validation, serial or UUID auto-enter, UUID type); 'unknown' when that side's fields cannot be read (external
  // source or unresolved field); otherwise 'many' (ordinary foreign keys, globals, unstored calculations, '×' and ranges).
  const fieldOf = (occ: number, field: number) => {
    const o = byId.get(occ);
    if (!o || o.dataSourceId || o.baseTableId === undefined) return undefined;
    return tables.get(o.baseTableId)?.fields.find((f) => f.id === field);
  };
  const UUID_CALC = /\bGet\s*\(\s*UUID(Number)?\s*\)/i;
  const identifies = (f: NonNullable<ReturnType<typeof fieldOf>>): boolean => {
    const opt = f.options;
    if (opt?.global || opt?.unstored) return false;
    if (opt?.validation?.unique || opt?.autoEnter?.serial || f.type === 'uuid') return true;
    return !!opt?.autoEnter?.calculation && typeof f.calculation === 'string' && UUID_CALC.test(f.calculation);
  };
  const cardinality = (r: Schema['relationships'][number], side: 'left' | 'right'): GraphCardinality => {
    if (!r.predicates.length) return 'unknown';
    if (r.predicates.some((p) => p.operator === '×')) return 'many';
    const occ = side === 'left' ? r.leftTableOccurrenceId : r.rightTableOccurrenceId;
    const fields = r.predicates.map((p) => fieldOf(occ, side === 'left' ? p.leftFieldId : p.rightFieldId));
    if (fields.some((f) => !f)) return 'unknown';
    if (r.predicates.every((p) => p.operator === '=') && fields.some((f) => identifies(f!))) return 'one';
    return 'many';
  };

  const relationships: GraphRelationship[] = rels.map((r) => ({
    id: r.id,
    leftOccurrenceId: r.leftTableOccurrenceId,
    rightOccurrenceId: r.rightTableOccurrenceId,
    predicates: r.predicates.map((p) => ({
      leftFieldId: p.leftFieldId,
      leftFieldName: p.leftField ?? fieldName(r.leftTableOccurrenceId, p.leftFieldId),
      operator: (OPERATORS.has(p.operator) ? p.operator : '=') as GraphOperator,
      rightFieldId: p.rightFieldId,
      rightFieldName: p.rightField ?? fieldName(r.rightTableOccurrenceId, p.rightFieldId),
    })),
    allowCreateLeft: !!r.leftCreate,
    allowCreateRight: !!r.rightCreate,
    deleteLeft: !!r.leftDelete,
    deleteRight: !!r.rightDelete,
    sorted: !!r.sorted,
    cardinalityLeft: cardinality(r, 'left'),
    cardinalityRight: cardinality(r, 'right'),
  }));

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const o of occurrences) {
    minX = Math.min(minX, o.x);
    minY = Math.min(minY, o.y);
    maxX = Math.max(maxX, o.x + o.width);
    maxY = Math.max(maxY, o.y + o.height);
  }
  const bounds = occurrences.length ? { minX, minY, maxX, maxY } : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return { occurrences, relationships, groups, bounds };
}

function hasOverlappingBoxes(boxes: GraphOccurrence[]): boolean {
  const margin = 4;
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i];
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j];
      if (
        a.x < b.x + b.width + margin &&
        b.x < a.x + a.width + margin &&
        a.y < b.y + b.height + margin &&
        b.y < a.y + a.height + margin
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Places occurrences cleanly in a Parent -> Child (Anchor -> Buoy) left-to-right layout when native coordinates are
 * missing or overlap each other. Multi-node groups flow left-to-right with anchors vertically centered beside their
 * children; standalone occurrences sit in a tidy horizontal grid below.
 */
function placeFallbacks(occs: GraphOccurrence[], groups: GraphGroup[], adj: Map<number, number[]>): void {
  const native = occs.filter((o) => o.coordSource === 'native');
  const relayoutAll = native.length > 1 && hasOverlappingBoxes(native);
  if (relayoutAll) {
    for (const o of occs) o.coordSource = 'fallback';
  }
  const missing = occs.filter((o) => o.coordSource === 'fallback');
  if (!missing.length) return;

  const placed = occs.filter((o) => o.coordSource === 'native');
  const baseTop = placed.length ? Math.max(...placed.map((o) => o.y + o.height)) + FALLBACK.groupGap : 0;
  const baseLeft = placed.length ? Math.min(...placed.map((o) => o.x)) : 0;
  const need = new Map(missing.map((o) => [o.id, o]));

  const heightOf = (o: GraphOccurrence): number => {
    if (o.displayState === 'collapsed') return FALLBACK.header;
    let rows: number;
    if (o.displayState === 'keys') {
      const keyCount = o.fields.filter((f) => f.isKey).length;
      rows = keyCount > 0 ? keyCount : Math.min(o.fields.length, 4);
    } else {
      rows = Math.min(o.fields.length, FALLBACK.maxRows);
    }
    return FALLBACK.header + (rows > 0 ? FALLBACK.bodyPad + rows * FALLBACK.row : 0) + 2;
  };

  interface LaidOutGroup {
    group: GraphGroup;
    width: number;
    height: number;
    nodes: Array<{ occ: GraphOccurrence; dx: number; dy: number }>;
  }

  const multiGroups: LaidOutGroup[] = [];
  const soloOccs: GraphOccurrence[] = [];

  for (const g of groups) {
    const members = g.occurrenceIds.filter((id) => need.has(id));
    if (!members.length) continue;
    if (members.length === 1) {
      soloOccs.push(need.get(members[0])!);
      continue;
    }

    const dist = new Map<number, number>([[g.anchorId, 0]]);
    const parent = new Map<number, number>();
    const queue = [g.anchorId];
    while (queue.length) {
      const id = queue.shift()!;
      for (const n of [...adj.get(id)!].sort((a, b) => a - b)) {
        if (!dist.has(n)) {
          dist.set(n, dist.get(id)! + 1);
          parent.set(n, id);
          queue.push(n);
        }
      }
    }

    const columns = new Map<number, GraphOccurrence[]>();
    for (const id of members) {
      const d = dist.get(id) ?? 0;
      const col = columns.get(d) ?? [];
      col.push(need.get(id)!);
      columns.set(d, col);
    }

    const colKeys = [...columns.keys()].sort((a, b) => a - b);
    const parentOrder = new Map<number, number>();
    const colHeights = new Map<number, number>();
    let maxColHeight = 0;

    for (const d of colKeys) {
      const col = columns.get(d)!;
      col.sort((a, b) => {
        const pa = parent.has(a.id) ? (parentOrder.get(parent.get(a.id)!) ?? Number.MAX_SAFE_INTEGER) : -1;
        const pb = parent.has(b.id) ? (parentOrder.get(parent.get(b.id)!) ?? Number.MAX_SAFE_INTEGER) : -1;
        if (pa !== pb) return pa - pb;
        return a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id - b.id;
      });
      col.forEach((o, idx) => {
        parentOrder.set(o.id, idx);
        o.width = FALLBACK.width;
        o.height = heightOf(o);
      });
      const h = col.reduce((sum, o) => sum + o.height, 0) + Math.max(0, col.length - 1) * FALLBACK.rowGap;
      colHeights.set(d, h);
      maxColHeight = Math.max(maxColHeight, h);
    }

    const nodes: Array<{ occ: GraphOccurrence; dx: number; dy: number }> = [];
    let maxRight = 0;
    for (let ci = 0; ci < colKeys.length; ci++) {
      const d = colKeys[ci];
      const col = columns.get(d)!;
      const ch = colHeights.get(d) ?? 0;
      let y = Math.round((maxColHeight - ch) / 2);
      const x = ci * (FALLBACK.width + FALLBACK.colGap);
      for (const o of col) {
        nodes.push({ occ: o, dx: x, dy: y });
        y += o.height + FALLBACK.rowGap;
        maxRight = Math.max(maxRight, x + o.width);
      }
    }

    multiGroups.push({ group: g, width: maxRight, height: maxColHeight, nodes });
  }

  // Largest Anchor-Buoy groups first, then alphabetical by anchor name.
  multiGroups.sort(
    (a, b) =>
      b.nodes.length - a.nodes.length ||
      a.group.name.localeCompare(b.group.name, 'en', { sensitivity: 'base' }) ||
      a.group.id - b.group.id,
  );

  let nextTop = baseTop;
  if (multiGroups.length > 0) {
    const numCols = multiGroups.length >= 3 ? 2 : 1;
    const colBuckets: LaidOutGroup[][] = Array.from({ length: numCols }, () => []);
    const colY = new Array<number>(numCols).fill(baseTop);
    const colMaxW = new Array<number>(numCols).fill(0);

    for (const lg of multiGroups) {
      let best = 0;
      for (let c = 1; c < numCols; c++) {
        if (colY[c] < colY[best]) best = c;
      }
      colBuckets[best].push(lg);
      colMaxW[best] = Math.max(colMaxW[best], lg.width);
      colY[best] += lg.height + FALLBACK.groupGap;
    }

    let colX = baseLeft;
    for (let c = 0; c < numCols; c++) {
      let y = baseTop;
      for (const lg of colBuckets[c]) {
        for (const n of lg.nodes) {
          n.occ.x = colX + n.dx;
          n.occ.y = y + n.dy;
        }
        y += lg.height + FALLBACK.groupGap;
      }
      nextTop = Math.max(nextTop, y);
      colX += colMaxW[c] + FALLBACK.groupColGap;
    }
  }

  // Standalone occurrences in a clean horizontal grid below multi-node groups.
  if (soloOccs.length > 0) {
    soloOccs.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id - b.id);
    let y = nextTop;
    for (let i = 0; i < soloOccs.length; i += FALLBACK.soloCols) {
      const row = soloOccs.slice(i, i + FALLBACK.soloCols);
      let rowH = 0;
      for (let j = 0; j < row.length; j++) {
        const o = row[j];
        o.width = FALLBACK.width;
        o.height = heightOf(o);
        o.x = baseLeft + j * (FALLBACK.width + FALLBACK.soloColGap);
        o.y = y;
        rowH = Math.max(rowH, o.height);
      }
      y += rowH + FALLBACK.rowGap;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Script workspace

export interface WorkspaceEntry {
  id: number;
  name: string;
  kind: 'script' | 'folder';
  depth: number;
  /** Names of the enclosing folders, outermost first. */
  folderPath: string[];
  /** Id of the enclosing folder (null at top level). */
  parentId: number | null;
  stepCount: number;
  fullAccess: boolean;
  /** Lines the steps take in the script workspace (a multi-line comment takes one per line). */
  lineCount: number;
  exceeds500Lines: boolean;
}

export interface ScriptsWorkspaceData {
  entries: WorkspaceEntry[];
  scriptCount: number;
  folderCount: number;
}

export interface WorkspaceStep {
  index: number;
  stepId: number;
  name: string;
  line: string;
  enabled: boolean;
  indent: number;
  isComment: boolean;
  targetScriptId: number | null;
  targetLayoutId: number | null;
  targetOccurrenceId: number | null;
}

export interface ScriptDetail {
  id: number;
  name: string;
  folderPath: string[];
  fullAccess: boolean;
  stepCount: number;
  lineCount: number;
  exceeds500Lines: boolean;
  steps: WorkspaceStep[];
}

export interface ScriptScope {
  /** Scripts the caller may see; folders left empty by the filter are dropped. */
  scriptIds?: ReadonlySet<number>;
}

const COMMENT = '# (comment)';
const OPENS = new Set(['If', 'Loop', 'Open Transaction']);
const MIDDLES = new Set(['Else If', 'Else']);
const CLOSES = new Set(['End If', 'End Loop', 'Commit Transaction']);

const stepText = (s: ScriptStep): string => (s.name === COMMENT ? (s.text !== undefined ? `# ${s.text}` : '#') : (s.line ?? s.name));
const linesOf = (steps: ScriptStep[]): number => steps.reduce((n, s) => n + stepText(s).split(/\r\n|\r|\n/).length, 0);

export function buildScriptsWorkspaceData(snapshot: ReadSnapshot, scope: ScriptScope = {}): ScriptsWorkspaceData {
  const schema = snapshot.designSchema();
  const scripts = new Map(schema.scripts.map((s) => [s.id, s]));
  const visible = (id: number) => !scope.scriptIds || scope.scriptIds.has(id);
  const entries: WorkspaceEntry[] = [];
  const listed = new Set<number>();
  const stack: { id: number; name: string; depth: number }[] = [];
  const scriptEntry = (id: number, depth: number, path: string[], parentId: number | null): WorkspaceEntry | undefined => {
    const s = scripts.get(id);
    if (!s || !visible(id)) return undefined;
    listed.add(id);
    const lineCount = linesOf(s.steps);
    return { id, name: s.name, kind: 'script', depth, folderPath: path, parentId, stepCount: s.steps.length, fullAccess: !!s.fullAccess, lineCount, exceeds500Lines: lineCount > 500 };
  };
  for (const item of schema.scriptOrder) {
    while (stack.length && stack[stack.length - 1].depth >= item.depth) stack.pop();
    const path = stack.map((f) => f.name);
    const parentId = stack.length ? stack[stack.length - 1].id : null;
    if (item.kind === 'folder') {
      entries.push({ id: item.id, name: item.name, kind: 'folder', depth: item.depth, folderPath: path, parentId, stepCount: 0, fullAccess: false, lineCount: 0, exceeds500Lines: false });
      stack.push({ id: item.id, name: item.name, depth: item.depth });
    } else if (item.kind === 'item' || item.kind === 'unknown') {
      const e = scriptEntry(item.id, item.depth, path, parentId);
      if (e) entries.push(e);
    }
  }
  // Scripts missing from the menu order (or a file without one) go last, at top level, in id order.
  for (const s of schema.scripts) {
    if (listed.has(s.id)) continue;
    const e = scriptEntry(s.id, 0, [], null);
    if (e) entries.push(e);
  }
  const kept = scope.scriptIds ? dropEmptyFolders(entries) : entries;
  return { entries: kept, scriptCount: kept.filter((e) => e.kind === 'script').length, folderCount: kept.filter((e) => e.kind === 'folder').length };
}

function dropEmptyFolders(entries: WorkspaceEntry[]): WorkspaceEntry[] {
  const nonEmpty = new Set<number>();
  const parent = new Map(entries.filter((e) => e.kind === 'folder').map((e) => [e.id, e.parentId]));
  for (const e of entries) {
    if (e.kind !== 'script') continue;
    for (let p = e.parentId; p !== null && p !== undefined && !nonEmpty.has(p); p = parent.get(p) ?? null) nonEmpty.add(p);
  }
  return entries.filter((e) => e.kind === 'script' || nonEmpty.has(e.id));
}

/** Decoded steps of one script, or undefined when it does not exist or is outside the scope. */
export function buildScriptDetail(snapshot: ReadSnapshot, scriptId: number, scope: ScriptScope = {}): ScriptDetail | undefined {
  if (scope.scriptIds && !scope.scriptIds.has(scriptId)) return undefined;
  const schema = snapshot.designSchema();
  const s = schema.scripts.find((x) => x.id === scriptId);
  if (!s) return undefined;
  const scriptIds = new Set(schema.scripts.map((x) => x.id).filter((id) => !scope.scriptIds || scope.scriptIds.has(id)));
  const layoutIds = new Set(schema.layouts.map((l) => l.id));
  const occIds = new Set(schema.tableOccurrences.map((o) => o.id));
  const entry = buildScriptsWorkspaceData(snapshot, scope).entries.find((e) => e.kind === 'script' && e.id === scriptId);

  let depth = 0;
  const steps: WorkspaceStep[] = s.steps.map((st, index) => {
    let indent: number;
    if (CLOSES.has(st.name)) indent = depth = Math.max(0, depth - 1);
    else if (MIDDLES.has(st.name)) indent = Math.max(0, depth - 1);
    else {
      indent = depth;
      if (OPENS.has(st.name)) depth++;
    }
    const p = st.params;
    const script = p?.script && !p.script.file && scriptIds.has(p.script.id) ? p.script.id : null;
    const layout = p?.layout && layoutIds.has(p.layout.id) ? p.layout.id : null;
    const toRef = p?.tableOccurrence?.id ?? p?.field?.tableOccurrence?.id;
    const occ = toRef !== undefined && occIds.has(toRef) ? toRef : null;
    return {
      index,
      stepId: st.stepId,
      name: st.name,
      line: stepText(st),
      enabled: st.enabled,
      indent,
      isComment: st.name === COMMENT,
      targetScriptId: script,
      targetLayoutId: layout,
      targetOccurrenceId: occ,
    };
  });
  const lineCount = linesOf(s.steps);
  return {
    id: s.id,
    name: s.name,
    folderPath: entry?.folderPath ?? [],
    fullAccess: !!s.fullAccess,
    stepCount: s.steps.length,
    lineCount,
    exceeds500Lines: lineCount > 500,
    steps,
  };
}
