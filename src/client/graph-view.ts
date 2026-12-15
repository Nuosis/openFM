// Read-only Relationship Graph in FileMaker's Manage Database style: table occurrence boxes at their native graph
// coordinates in their stored 3-state display mode (header bar only / match fields / all fields; cycled per box or for
// every box from the toolbar, in memory only), elbow connectors with a white square operator badge, crow's-foot / bar
// end markers from each side's cardinality and create (+) / delete (×) markers, a table occurrence group filter, search
// with focus, pan and zoom, and a predicate popover on each badge.
// Data: buildRelationshipGraphData (src/read/graph-layout.ts).
import { ROOT } from './api.ts';
import { clear, h, place } from './dom.ts';

export type GraphDisplayState = 'expanded' | 'keys' | 'collapsed';
export type GraphCardinality = 'one' | 'many' | 'unknown';
export interface GraphField { id: number; name: string; type: string; kind: string; isKey: boolean }
export interface GraphOccurrence {
  id: number;
  name: string;
  baseTableId: number | null;
  baseTableName: string | null;
  local: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  coordSource: 'native' | 'fallback';
  color: string | null;
  displayState?: GraphDisplayState;
  fields: GraphField[];
  groupId: number;
  groupName: string;
  isAnchor: boolean;
}
export interface GraphPredicate { leftFieldId: number; leftFieldName: string | null; operator: string; rightFieldId: number; rightFieldName: string | null }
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
  cardinalityLeft?: GraphCardinality;
  cardinalityRight?: GraphCardinality;
}
export interface GraphGroup { id: number; name: string; anchorId: number; occurrenceIds: number[] }
export interface RelationshipGraphData {
  occurrences: GraphOccurrence[];
  relationships: GraphRelationship[];
  groups: GraphGroup[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface RelationshipGraphOptions {
  /** Database id for the default loader (GET <ROOT>/databases/:dbId/graph). */
  dbId?: string;
  load?: () => Promise<RelationshipGraphData>;
}

export interface RelationshipGraphHandle {
  focusOccurrence(occurrenceId: number): void;
  destroy(): void;
}

const SVG = 'http://www.w3.org/2000/svg';
const PAD = 60;
const HEADER = 22;
const ROW = 16;
const BODY_PAD = 2;
/** Card top border + header + field list top border, before the list's padding. */
const BODY_TOP = 1 + HEADER + 1;
const KEYS_FALLBACK_ROWS = 4;
const EXPANDED_MIN = 90;
const STUB = 14;
const BADGE = 18;
const MIN_SCALE = 0.05;
const MAX_SCALE = 4;
const DEFAULT_HEADER = '#5b5f66';

const STATES: readonly GraphDisplayState[] = ['collapsed', 'keys', 'expanded'];
const STATE_GLYPH: Record<GraphDisplayState, string> = { collapsed: '▭', keys: '≡', expanded: '−' };
const STATE_LABEL: Record<GraphDisplayState, string> = { collapsed: 'Header only', keys: 'Match fields', expanded: 'All fields' };
const nextState = (s: GraphDisplayState): GraphDisplayState => STATES[(STATES.indexOf(s) + 1) % STATES.length];
const nativeState = (o: GraphOccurrence): GraphDisplayState => (o.displayState && STATES.includes(o.displayState) ? o.displayState : 'keys');

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

/** Dark text on light headers, light text on dark ones (WCAG relative luminance). */
function lightHeader(hex: string): boolean {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] > 0.4;
}

async function fetchGraph(dbId: string, signal: AbortSignal): Promise<RelationshipGraphData> {
  const res = await fetch(`${ROOT}/databases/${encodeURIComponent(dbId)}/graph`, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store', signal });
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new Error(`Unexpected response (${res.status})`);
  }
  if (!res.ok || json?.error) throw new Error(String(json?.error?.message ?? `Request failed (${res.status})`));
  return json.data as RelationshipGraphData;
}

interface Card {
  occ: GraphOccurrence;
  el: HTMLElement;
  list: HTMLUListElement;
  toggle: HTMLButtonElement;
  /** Row index of each listed field in the current mode. */
  rowIndex: Map<number, number>;
  state: GraphDisplayState;
  left: number;
  baseTop: number;
  top: number;
  width: number;
  height: number;
}

interface Edge {
  rel: GraphRelationship;
  g: SVGGElement;
  path: SVGPathElement;
  hit: SVGPathElement;
  pill: SVGGElement;
  marks: SVGGElement;
}

export function renderRelationshipGraph(host: HTMLElement, opts: RelationshipGraphOptions = {}): RelationshipGraphHandle {
  const abort = new AbortController();
  const load = opts.load ?? (() => (opts.dbId !== undefined ? fetchGraph(opts.dbId, abort.signal) : Promise.reject(new Error('No database selected'))));

  const groupSel = h('select', { class: 'gv-groups', 'aria-label': 'Table occurrence group' });
  const search = h('input', { type: 'search', class: 'gv-search', placeholder: 'Find table occurrence', 'aria-label': 'Find table occurrence', list: 'gv-names', spellcheck: 'false' });
  const names = h('datalist', { id: 'gv-names' });
  const modeNative = h('button', { type: 'button', text: 'Native', title: 'Each box as stored in the file' });
  const modeCompact = h('button', { type: 'button', text: 'Compact', title: 'Header bars only' });
  const modeExpand = h('button', { type: 'button', text: 'Expand all', title: 'All fields in every box' });
  const modes = h('div', { class: 'gv-modes', role: 'group', 'aria-label': 'Box display' }, modeNative, modeCompact, modeExpand);
  const zoomOut = h('button', { type: 'button', 'aria-label': 'Zoom out', title: 'Zoom out', text: '−' });
  const zoomLabel = h('button', { type: 'button', class: 'gv-zoom', title: 'Actual size', text: '100%' });
  const zoomIn = h('button', { type: 'button', 'aria-label': 'Zoom in', title: 'Zoom in', text: '+' });
  const fit = h('button', { type: 'button', text: 'Fit' });
  const toolbar = h('div', { class: 'gv-toolbar' }, groupSel, search, names, modes, h('span', { class: 'grow' }), zoomOut, zoomLabel, zoomIn, fit);
  const edgesSvg = svg('svg', { class: 'gv-edges' });
  const cardsLayer = h('div', { class: 'gv-cards' });
  const world = h('div', { class: 'gv-world' }, edgesSvg, cardsLayer);
  const pop = h('div', { class: 'gv-pop', role: 'dialog', 'aria-label': 'Relationship' });
  pop.hidden = true;
  const error = h('p', { class: 'error gv-error', role: 'alert' });
  error.hidden = true;
  const viewport = h('div', { class: 'gv-viewport', tabindex: '0', 'aria-label': 'Relationship graph' }, world, pop, error);
  const root = h('div', { class: 'viewer gv' }, toolbar, viewport);
  clear(host);
  host.append(root);

  let data: RelationshipGraphData | undefined;
  const cards = new Map<number, Card>();
  const edges: Edge[] = [];
  let scale = 1, tx = 0, ty = 0;
  let group: number | null = null;
  let selectedCard: number | null = null;
  let fitted = false;
  let topZ = 1;
  let baseWorldW = 0, baseWorldH = 0;

  const raiseCard = (card: Card) => {
    card.el.style.zIndex = String(++topZ);
  };

  /** Push vertically overlapping visible cards downward cleanly so expanded/keys fields are never occluded. */
  function resolveOverlaps(): void {
    const shown = [...cards.values()]
      .filter((c) => visible(c.occ.id))
      .sort((a, b) => a.baseTop - b.baseTop || a.left - b.left || a.occ.id - b.occ.id);
    const placed: Card[] = [];
    let maxBottom = baseWorldH;
    for (const c of shown) {
      let y = c.baseTop;
      for (const prev of placed) {
        const xOverlap = prev.left < c.left + c.width + 6 && c.left < prev.left + prev.width + 6;
        if (xOverlap && y < prev.top + prev.height + 8) {
          y = prev.top + prev.height + 8;
        }
      }
      c.top = y;
      c.el.style.top = `${y}px`;
      placed.push(c);
      maxBottom = Math.max(maxBottom, y + c.height + PAD);
    }
    if (baseWorldW > 0) {
      world.style.height = `${maxBottom}px`;
      edgesSvg.setAttribute('height', String(maxBottom));
    }
  }

  const apply = () => {
    world.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  };

  const zoomAt = (next: number, cx: number, cy: number) => {
    next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
    tx = cx - ((cx - tx) * next) / scale;
    ty = cy - ((cy - ty) * next) / scale;
    scale = next;
    apply();
  };
  const zoomCenter = (factor: number) => zoomAt(scale * factor, viewport.clientWidth / 2, viewport.clientHeight / 2);

  const visible = (id: number) => group === null || cards.get(id)?.occ.groupId === group;

  function fitView(): void {
    const shown = [...cards.values()].filter((c) => visible(c.occ.id));
    if (!shown.length || !viewport.clientWidth) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const c of shown) {
      x0 = Math.min(x0, c.left);
      y0 = Math.min(y0, c.top);
      x1 = Math.max(x1, c.left + c.width);
      y1 = Math.max(y1, c.top + c.height);
    }
    const m = 24;
    const s = Math.min((viewport.clientWidth - 2 * m) / Math.max(1, x1 - x0), (viewport.clientHeight - 2 * m) / Math.max(1, y1 - y0), 1.5);
    scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
    tx = (viewport.clientWidth - (x1 - x0) * scale) / 2 - x0 * scale;
    ty = (viewport.clientHeight - (y1 - y0) * scale) / 2 - y0 * scale;
    apply();
  }

  function centerOn(card: Card): void {
    if (scale < 0.75) scale = 1;
    const cx = card.left + card.width / 2, cy = card.top + Math.min(card.height, 200) / 2;
    tx = viewport.clientWidth / 2 - cx * scale;
    ty = viewport.clientHeight / 2 - cy * scale;
    apply();
  }

  function focusOccurrence(id: number): void {
    const card = cards.get(id);
    if (!card) return;
    if (!visible(id)) {
      group = null;
      groupSel.value = '';
      applyGroup(false);
    }
    selectCard(id);
    centerOn(card);
    card.el.classList.remove('flash');
    void card.el.offsetWidth;
    card.el.classList.add('flash');
  }

  /** Highlights the card's relationships and their other ends; everything else dims. */
  function selectCard(id: number | null): void {
    selectedCard = id;
    const related = new Set<number>(id === null ? [] : [id]);
    for (const e of edges) {
      const on = id !== null && (e.rel.leftOccurrenceId === id || e.rel.rightOccurrenceId === id);
      e.g.classList.toggle('related', on);
      if (on) (related.add(e.rel.leftOccurrenceId), related.add(e.rel.rightOccurrenceId));
    }
    for (const c of cards.values()) {
      c.el.classList.toggle('selected', c.occ.id === id);
      c.el.classList.toggle('related', id !== null && c.occ.id !== id && related.has(c.occ.id));
    }
    if (id !== null) {
      const sel = cards.get(id);
      if (sel) raiseCard(sel);
    }
    root.classList.toggle('has-selection', id !== null);
  }

  // ---- Boxes ----------------------------------------------------------------------------------------------------

  /** Fields listed in a mode: match fields only (or the first few when there are none), or all with match fields pinned first. */
  function listedFields(o: GraphOccurrence, state: GraphDisplayState): GraphField[] {
    if (state === 'collapsed') return [];
    const keys = o.fields.filter((f) => f.isKey);
    if (state === 'keys') return keys.length ? keys : o.fields.slice(0, KEYS_FALLBACK_ROWS);
    return [...keys, ...o.fields.filter((f) => !f.isKey)];
  }

  function setState(card: Card, state: GraphDisplayState): void {
    const o = card.occ;
    card.state = state;
    const fields = listedFields(o, state);
    clear(card.list);
    card.rowIndex.clear();
    let pinned = 0;
    fields.forEach((f, i) => {
      const cls = [f.isKey ? 'key' : '', state === 'expanded' && !f.isKey && i > 0 && pinned === i ? 'first-rest' : ''].filter(Boolean).join(' ');
      if (f.isKey) pinned++;
      card.list.append(h('li', { class: cls || undefined, title: `${f.name} (${f.kind === 'normal' ? f.type : `${f.kind}, ${f.type}`})`, text: f.name }));
      card.rowIndex.set(f.id, i);
    });
    card.list.scrollTop = 0;
    const content = BODY_TOP + (fields.length ? 2 * BODY_PAD + fields.length * ROW : 0) + 1;
    card.height = state === 'collapsed' ? HEADER + 2 : state === 'keys' ? content : Math.min(content, Math.max(o.height, EXPANDED_MIN));
    for (const s of STATES) card.el.classList.toggle(s, s === state);
    card.el.style.height = `${card.height}px`;
    card.toggle.textContent = STATE_GLYPH[state];
    card.toggle.title = `${STATE_LABEL[state]} — click for ${STATE_LABEL[nextState(state)].toLowerCase()}`;
    card.toggle.setAttribute('aria-label', `${o.name}: ${STATE_LABEL[state]}`);
  }

  function buildCard(o: GraphOccurrence, ox: number, oy: number): Card {
    const toggle = h('button', { type: 'button', class: 'gv-toggle' });
    const icon = h('span', { class: 'gv-icon', 'aria-hidden': 'true', text: o.local ? '▸' : '⇢' });
    const name = h('span', { class: 'gv-name', text: o.name });
    const header = h('div', { class: 'gv-head', title: o.baseTableName && o.baseTableName !== o.name ? `${o.name} (${o.baseTableName})` : o.name }, icon, name, toggle);
    const color = o.color ?? DEFAULT_HEADER;
    header.style.backgroundColor = color;
    header.classList.add(lightHeader(color) ? 'on-light' : 'on-dark');
    const list = h('ul', { class: 'gv-fields' });
    const cls = ['gv-card'];
    if (!o.local) cls.push('external');
    if (o.isAnchor) cls.push('anchor');
    const el = h('div', { class: cls.join(' '), 'data-occ': o.id }, header, list);
    const left = o.x - ox + PAD, top = o.y - oy + PAD;
    const width = Math.max(o.width, 80);
    place(el, left, top, width, HEADER + 2);
    const card: Card = { occ: o, el, list, toggle, rowIndex: new Map(), state: 'collapsed', left, baseTop: top, top, width, height: HEADER + 2 };
    setState(card, nativeState(o));
    toggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      setState(card, nextState(card.state));
      raiseCard(card);
      resolveOverlaps();
      layoutEdges();
    });
    list.addEventListener('scroll', () => layoutEdges(o.id), { passive: true });
    header.addEventListener('click', () => selectCard(selectedCard === o.id ? null : o.id));
    return card;
  }

  /** Port Y on a card: the header bar's centre, or the first listed match field's row (clamped inside the box). */
  function portY(card: Card, fieldIds: number[]): number {
    const headerMid = card.top + 1 + HEADER / 2;
    if (card.state === 'collapsed') return headerMid;
    for (const f of fieldIds) {
      const i = card.rowIndex.get(f);
      if (i === undefined) continue;
      const y = BODY_TOP + BODY_PAD + i * ROW + ROW / 2 - (card.state === 'expanded' ? card.list.scrollTop : 0);
      return card.top + Math.max(HEADER + ROW / 2, Math.min(y, card.height - ROW / 2));
    }
    return headerMid;
  }

  // ---- Connectors -----------------------------------------------------------------------------------------------

  /** Crow's foot ('many') or a single bar ('one') next to the box edge; dir points away from the box. */
  function endMark(x: number, y: number, dir: number, card: GraphCardinality | undefined): string {
    if (card === 'many') return `M${x + dir * 10},${y} L${x},${y - 5} M${x + dir * 10},${y} L${x},${y + 5}`;
    if (card === 'one') return `M${x + dir * 6},${y - 5} L${x + dir * 6},${y + 5}`;
    return '';
  }

  function layoutEdge(e: Edge): void {
    const a = cards.get(e.rel.leftOccurrenceId), b = cards.get(e.rel.rightOccurrenceId);
    const show = !!a && !!b && visible(a.occ.id) && visible(b.occ.id);
    e.g.style.display = show ? '' : 'none';
    if (!show) return;
    const ay = portY(a, e.rel.predicates.map((p) => p.leftFieldId));
    const by = portY(b, e.rel.predicates.map((p) => p.rightFieldId));
    const aR = a.left + a.width, bR = b.left + b.width;
    let d: string, mx: number, my: number, x1: number, x2: number, dir1: number, dir2: number;
    if (aR + 2 * STUB <= b.left || bR + 2 * STUB <= a.left) {
      // Side by side: stub out, straight run between the stubs, stub in.
      const aLeftOfB = aR + 2 * STUB <= b.left;
      x1 = aLeftOfB ? aR : a.left;
      x2 = aLeftOfB ? b.left : bR;
      dir1 = aLeftOfB ? 1 : -1;
      dir2 = -dir1;
      const s1 = x1 + dir1 * STUB, s2 = x2 + dir2 * STUB;
      d = `M${x1},${ay} L${s1},${ay} L${s2},${by} L${x2},${by}`;
      mx = (s1 + s2) / 2;
      my = (ay + by) / 2;
    } else if (a === b) {
      // Self-join: a loop off the right edge.
      x1 = x2 = aR;
      dir1 = dir2 = 1;
      const s = aR + 2 * STUB;
      const y2 = ay === by ? ay + ROW : by;
      d = `M${x1},${ay} L${s},${ay} L${s},${y2} L${x2},${y2}`;
      mx = s;
      my = (ay + y2) / 2;
    } else {
      // Overlapping columns: both ends leave the right edges and meet in a bracket past the wider one.
      x1 = aR;
      x2 = bR;
      dir1 = dir2 = 1;
      const s = Math.max(aR, bR) + 2 * STUB;
      d = `M${x1},${ay} L${s},${ay} L${s},${by} L${x2},${by}`;
      mx = s;
      my = (ay + by) / 2;
    }
    e.path.setAttribute('d', d);
    e.hit.setAttribute('d', d);
    e.pill.setAttribute('transform', `translate(${mx},${my})`);
    clear(e.marks);
    const ends = endMark(x1, ay, dir1, e.rel.cardinalityLeft) + ' ' + endMark(x2, a === b && ay === by ? ay + ROW : by, dir2, e.rel.cardinalityRight);
    if (ends.trim()) e.marks.append(svg('path', { class: 'gv-end', d: ends.trim() }));
    const mark = (x: number, y: number, dir: number, create: boolean, del: boolean) => {
      const text = `${create ? '+' : ''}${del ? '×' : ''}`;
      if (!text) return;
      const t = svg('text', { x: x + dir * (STUB + 6), y: y - 5, class: 'gv-mark', 'text-anchor': 'middle' });
      t.textContent = text;
      e.marks.append(t);
    };
    mark(x1, ay, dir1, e.rel.allowCreateLeft, e.rel.deleteLeft);
    mark(x2, by, dir2, e.rel.allowCreateRight, e.rel.deleteRight);
  }

  const layoutEdges = (only?: number) => {
    for (const e of edges) if (only === undefined || e.rel.leftOccurrenceId === only || e.rel.rightOccurrenceId === only) layoutEdge(e);
  };

  function showPopover(e: Edge, clientX: number, clientY: number): void {
    const a = cards.get(e.rel.leftOccurrenceId)!.occ, b = cards.get(e.rel.rightOccurrenceId)!.occ;
    clear(pop);
    const table = h('table', { class: 'gv-preds' },
      h('thead', {}, h('tr', {}, h('th', { text: a.name }), h('th', {}), h('th', { text: b.name }))),
      h('tbody', {}, ...e.rel.predicates.map((p) => h('tr', {},
        h('td', { text: p.leftFieldName ?? `#${p.leftFieldId}` }),
        h('td', { class: 'op', text: p.operator }),
        h('td', { text: p.rightFieldName ?? `#${p.rightFieldId}` })))));
    const flags: [string, string][] = [];
    const sides = (l: boolean, r: boolean) => [l ? a.name : null, r ? b.name : null].filter(Boolean).join(', ');
    if (e.rel.allowCreateLeft || e.rel.allowCreateRight) flags.push(['Allow creation in', sides(e.rel.allowCreateLeft, e.rel.allowCreateRight)]);
    if (e.rel.deleteLeft || e.rel.deleteRight) flags.push(['Delete related records in', sides(e.rel.deleteLeft, e.rel.deleteRight)]);
    if (e.rel.sorted) flags.push(['Sorted', 'Yes']);
    const close = h('button', { type: 'button', class: 'gv-pop-close', 'aria-label': 'Close', text: '×', onclick: () => hidePopover() });
    pop.append(close, table);
    if (flags.length) pop.append(h('dl', { class: 'gv-opts' }, ...flags.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])));
    pop.hidden = false;
    const r = viewport.getBoundingClientRect();
    const x = Math.min(clientX - r.left + 8, viewport.clientWidth - pop.offsetWidth - 8);
    const y = Math.min(clientY - r.top + 8, viewport.clientHeight - pop.offsetHeight - 8);
    pop.style.left = `${Math.max(8, x)}px`;
    pop.style.top = `${Math.max(8, y)}px`;
    for (const other of edges) other.g.classList.toggle('active', other === e);
    close.focus();
  }

  function hidePopover(): void {
    pop.hidden = true;
    for (const e of edges) e.g.classList.remove('active');
  }

  function buildEdge(rel: GraphRelationship): Edge {
    const g = svg('g', { class: 'gv-edge' });
    const hit = svg('path', { class: 'gv-hit' });
    const path = svg('path', { class: 'gv-line' });
    const ops = [...new Set(rel.predicates.map((p) => p.operator))];
    const label = ops.length ? ops.join('') : '=';
    const w = Math.max(BADGE, 9 * label.length + 8);
    const pill = svg('g', { class: 'gv-pill', tabindex: 0, role: 'button', 'aria-label': `Relationship ${label}` });
    pill.append(svg('rect', { x: -w / 2, y: -BADGE / 2, width: w, height: BADGE, rx: 3 }));
    const t = svg('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central', y: 0.5 });
    t.textContent = label;
    pill.append(t);
    const marks = svg('g', { class: 'gv-marks' });
    g.append(hit, path, marks, pill);
    const e: Edge = { rel, g, path, hit, pill, marks };
    const open = (ev: MouseEvent) => {
      ev.stopPropagation();
      showPopover(e, ev.clientX, ev.clientY);
    };
    hit.addEventListener('click', open);
    pill.addEventListener('click', open);
    pill.addEventListener('keydown', (ev) => {
      if ((ev as KeyboardEvent).key !== 'Enter' && (ev as KeyboardEvent).key !== ' ') return;
      ev.preventDefault();
      const r = pill.getBoundingClientRect();
      showPopover(e, r.right, r.bottom);
    });
    return e;
  }

  function setAll(pick: (o: GraphOccurrence) => GraphDisplayState): void {
    for (const c of cards.values()) setState(c, pick(c.occ));
    resolveOverlaps();
    layoutEdges();
  }

  function applyGroup(refit: boolean): void {
    for (const c of cards.values()) c.el.hidden = !visible(c.occ.id);
    hidePopover();
    resolveOverlaps();
    layoutEdges();
    if (refit) fitView();
  }

  function render(d: RelationshipGraphData): void {
    data = d;
    const { minX, minY, maxX, maxY } = d.bounds;
    const w = maxX - minX + 2 * PAD, hgt = maxY - minY + 2 * PAD;
    baseWorldW = w;
    baseWorldH = hgt;
    world.style.width = `${w}px`;
    world.style.height = `${hgt}px`;
    edgesSvg.setAttribute('width', String(w));
    edgesSvg.setAttribute('height', String(hgt));
    clear(groupSel);
    groupSel.append(h('option', { value: '', text: `All groups (${d.occurrences.length})` }));
    for (const g of d.groups) groupSel.append(h('option', { value: String(g.id), text: `${g.name} (${g.occurrenceIds.length})` }));
    groupSel.disabled = d.groups.length < 2;
    clear(names);
    for (const o of [...d.occurrences].sort((a, b) => a.name.localeCompare(b.name))) names.append(h('option', { value: o.name }));
    const frag = document.createDocumentFragment();
    for (const o of d.occurrences) {
      const c = buildCard(o, minX, minY);
      cards.set(o.id, c);
      frag.append(c.el);
    }
    cardsLayer.append(frag);
    for (const r of d.relationships) {
      if (!cards.has(r.leftOccurrenceId) || !cards.has(r.rightOccurrenceId)) continue;
      const e = buildEdge(r);
      edges.push(e);
      edgesSvg.append(e.g);
    }
    resolveOverlaps();
    layoutEdges();
    if (viewport.clientWidth) {
      fitView();
      fitted = true;
    }
  }

  // Pan with the pointer on the background; wheel zooms around the cursor (scrolls a field list under it instead).
  let drag: { x: number; y: number; tx: number; ty: number; moved: boolean } | null = null;
  viewport.addEventListener('pointerdown', (ev) => {
    const t = ev.target as Element;
    if (ev.button !== 0 || t.closest('.gv-card, .gv-pop, .gv-pill, .gv-hit')) return;
    drag = { x: ev.clientX, y: ev.clientY, tx, ty, moved: false };
    viewport.setPointerCapture(ev.pointerId);
    viewport.classList.add('panning');
  });
  viewport.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    tx = drag.tx + dx;
    ty = drag.ty + dy;
    apply();
  });
  const endDrag = (ev: PointerEvent) => {
    if (!drag) return;
    if (!drag.moved) {
      hidePopover();
      selectCard(null);
    }
    drag = null;
    viewport.classList.remove('panning');
    if (viewport.hasPointerCapture(ev.pointerId)) viewport.releasePointerCapture(ev.pointerId);
  };
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);
  viewport.addEventListener('wheel', (ev) => {
    const list = (ev.target as Element).closest('.gv-fields') as HTMLElement | null;
    if (!ev.ctrlKey && list && list.scrollHeight > list.clientHeight) return;
    ev.preventDefault();
    const r = viewport.getBoundingClientRect();
    zoomAt(scale * Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015)), ev.clientX - r.left, ev.clientY - r.top);
  }, { passive: false });
  viewport.addEventListener('keydown', (ev) => {
    if (ev.target !== viewport) {
      if (ev.key === 'Escape' && !pop.hidden) {
        hidePopover();
        viewport.focus();
      }
      return;
    }
    const step = 60;
    switch (ev.key) {
      case 'ArrowLeft': tx += step; break;
      case 'ArrowRight': tx -= step; break;
      case 'ArrowUp': ty += step; break;
      case 'ArrowDown': ty -= step; break;
      case '+': case '=': zoomCenter(1.2); return;
      case '-': zoomCenter(1 / 1.2); return;
      case '0': fitView(); return;
      case 'Escape': hidePopover(); selectCard(null); return;
      default: return;
    }
    ev.preventDefault();
    apply();
  });

  zoomIn.addEventListener('click', () => zoomCenter(1.2));
  zoomOut.addEventListener('click', () => zoomCenter(1 / 1.2));
  zoomLabel.addEventListener('click', () => zoomAt(1, viewport.clientWidth / 2, viewport.clientHeight / 2));
  fit.addEventListener('click', () => fitView());
  modeNative.addEventListener('click', () => setAll(nativeState));
  modeCompact.addEventListener('click', () => setAll(() => 'collapsed'));
  modeExpand.addEventListener('click', () => setAll(() => 'expanded'));
  groupSel.addEventListener('change', () => {
    group = groupSel.value === '' ? null : Number(groupSel.value);
    applyGroup(true);
  });

  const findMatch = (q: string): Card | undefined => {
    const all = [...cards.values()];
    const s = q.trim().toLowerCase();
    if (!s) return undefined;
    return all.find((c) => c.occ.name.toLowerCase() === s) ?? all.find((c) => c.occ.name.toLowerCase().startsWith(s)) ?? all.find((c) => c.occ.name.toLowerCase().includes(s));
  };
  search.addEventListener('input', () => {
    const s = search.value.trim().toLowerCase();
    for (const c of cards.values()) c.el.classList.toggle('match', s !== '' && c.occ.name.toLowerCase().includes(s));
    // A pick from the suggestion list arrives as an input event with the full name.
    const exact = [...cards.values()].find((c) => c.occ.name.toLowerCase() === s);
    if (exact && selectedCard !== exact.occ.id) focusOccurrence(exact.occ.id);
  });
  search.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      const c = findMatch(search.value);
      if (c) focusOccurrence(c.occ.id);
    } else if (ev.key === 'Escape') {
      search.value = '';
      for (const c of cards.values()) c.el.classList.remove('match');
    }
  });

  const onDocDown = (ev: PointerEvent) => {
    if (!pop.hidden && !pop.contains(ev.target as Node) && !(ev.target as Element).closest?.('.gv-pill, .gv-hit')) hidePopover();
  };
  document.addEventListener('pointerdown', onDocDown, true);
  const onDocKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && !pop.hidden && !viewport.contains(ev.target as Node)) hidePopover();
  };
  document.addEventListener('keydown', onDocKey);

  const ro = new ResizeObserver(() => {
    if (data && !fitted && viewport.clientWidth) {
      fitView();
      fitted = true;
    }
  });
  ro.observe(viewport);

  apply();
  load().then(render, (e) => {
    if ((e as Error)?.name === 'AbortError') return;
    error.textContent = (e as Error)?.message ?? String(e);
    error.hidden = false;
  });

  return {
    focusOccurrence,
    destroy: () => {
      abort.abort();
      ro.disconnect();
      document.removeEventListener('pointerdown', onDocDown, true);
      document.removeEventListener('keydown', onDocKey);
      root.remove();
    },
  };
}
