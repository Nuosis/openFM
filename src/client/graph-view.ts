// Read-only Relationship Graph: table occurrence boxes at their native graph coordinates (header colour, collapsible
// field list), curved connectors with the join operator and create (+) / delete (×) markers, a table occurrence
// group filter, search with focus, pan and zoom, and a predicate popover on each connector.
// Data: buildRelationshipGraphData (src/read/graph-layout.ts).
import { ROOT } from './api.ts';
import { clear, h, place } from './dom.ts';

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
const MIN_SCALE = 0.05;
const MAX_SCALE = 4;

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
  rows: Map<number, HTMLLIElement>;
  collapsed: boolean;
  left: number;
  top: number;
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
  const zoomOut = h('button', { type: 'button', 'aria-label': 'Zoom out', title: 'Zoom out', text: '−' });
  const zoomLabel = h('button', { type: 'button', class: 'gv-zoom', title: 'Actual size', text: '100%' });
  const zoomIn = h('button', { type: 'button', 'aria-label': 'Zoom in', title: 'Zoom in', text: '+' });
  const fit = h('button', { type: 'button', text: 'Fit' });
  const toolbar = h('div', { class: 'gv-toolbar' }, groupSel, search, names, h('span', { class: 'grow' }), zoomOut, zoomLabel, zoomIn, fit);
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
      x1 = Math.max(x1, c.left + c.el.offsetWidth);
      y1 = Math.max(y1, c.top + c.el.offsetHeight);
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
    const cx = card.left + card.el.offsetWidth / 2, cy = card.top + Math.min(card.el.offsetHeight, 200) / 2;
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

  function selectCard(id: number | null): void {
    selectedCard = id;
    for (const c of cards.values()) c.el.classList.toggle('selected', c.occ.id === id);
    for (const e of edges) e.g.classList.toggle('related', id !== null && (e.rel.leftOccurrenceId === id || e.rel.rightOccurrenceId === id));
  }

  /** Connector end on a card: the first match field's row when the list shows it, else the header. */
  function anchorY(card: Card, fieldIds: number[]): number {
    const headerMid = card.top + HEADER / 2;
    if (card.collapsed) return headerMid;
    for (const f of fieldIds) {
      const row = card.rows.get(f);
      if (!row) continue;
      const y = card.list.offsetTop + row.offsetTop - card.list.scrollTop + row.offsetHeight / 2;
      const max = card.el.offsetHeight - 4;
      return card.top + Math.max(HEADER, Math.min(y, max));
    }
    return headerMid;
  }

  function layoutEdge(e: Edge): void {
    const a = cards.get(e.rel.leftOccurrenceId), b = cards.get(e.rel.rightOccurrenceId);
    const show = !!a && !!b && visible(a.occ.id) && visible(b.occ.id);
    e.g.style.display = show ? '' : 'none';
    if (!show) return;
    const aw = a.el.offsetWidth, bw = b.el.offsetWidth;
    const aRight = a.left + aw / 2 <= b.left + bw / 2;
    const ay = anchorY(a, e.rel.predicates.map((p) => p.leftFieldId));
    const by = anchorY(b, e.rel.predicates.map((p) => p.rightFieldId));
    const x1 = aRight ? a.left + aw : a.left, x2 = aRight ? b.left : b.left + bw;
    const dir1 = aRight ? 1 : -1, dir2 = -dir1;
    const k = Math.max(40, Math.abs(x2 - x1) / 2);
    const c1x = x1 + dir1 * k, c2x = x2 + dir2 * k;
    const d = `M${x1},${ay} C${c1x},${ay} ${c2x},${by} ${x2},${by}`;
    e.path.setAttribute('d', d);
    e.hit.setAttribute('d', d);
    const mx = (x1 + 3 * c1x + 3 * c2x + x2) / 8, my = (ay + 3 * ay + 3 * by + by) / 8;
    e.pill.setAttribute('transform', `translate(${mx},${my})`);
    clear(e.marks);
    const mark = (x: number, y: number, dir: number, create: boolean, del: boolean) => {
      const text = `${create ? '+' : ''}${del ? '×' : ''}`;
      if (!text) return;
      const t = svg('text', { x: x + dir * 12, y: y - 5, class: 'gv-mark', 'text-anchor': 'middle' });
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

  function buildCard(o: GraphOccurrence, ox: number, oy: number): Card {
    const toggle = h('button', { type: 'button', class: 'gv-toggle', 'aria-expanded': 'true', 'aria-label': `Fields of ${o.name}`, text: '▾' });
    const header = h('div', { class: 'gv-head' }, toggle, h('span', { class: 'gv-name', text: o.name, title: o.name }));
    if (o.color) {
      header.style.backgroundColor = o.color;
      header.classList.add(lightHeader(o.color) ? 'on-light' : 'on-dark');
    }
    const list = h('ul', { class: 'gv-fields' });
    const rows = new Map<number, HTMLLIElement>();
    for (const f of o.fields) {
      const li = h('li', { class: f.isKey ? 'key' : undefined, title: `${f.name} (${f.kind === 'normal' ? f.type : `${f.kind}, ${f.type}`})` },
        h('span', { class: 'gv-fname', text: f.name }));
      rows.set(f.id, li);
      list.append(li);
    }
    const cls = ['gv-card'];
    if (!o.local) cls.push('external');
    if (o.isAnchor) cls.push('anchor');
    const el = h('div', { class: cls.join(' '), 'data-occ': o.id }, header);
    if (o.baseTableName && o.baseTableName !== o.name) el.append(h('div', { class: 'gv-base', text: o.baseTableName }));
    el.append(list);
    const left = o.x - ox + PAD, top = o.y - oy + PAD;
    place(el, left, top, o.width, Math.max(o.height, HEADER + 2));
    const card: Card = { occ: o, el, list, rows, collapsed: false, left, top };
    toggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      card.collapsed = !card.collapsed;
      el.classList.toggle('collapsed', card.collapsed);
      el.style.height = card.collapsed ? `${HEADER}px` : `${Math.max(o.height, HEADER + 2)}px`;
      toggle.textContent = card.collapsed ? '▸' : '▾';
      toggle.setAttribute('aria-expanded', String(!card.collapsed));
      layoutEdges(o.id);
    });
    list.addEventListener('scroll', () => layoutEdges(o.id), { passive: true });
    el.addEventListener('click', () => selectCard(selectedCard === o.id ? null : o.id));
    return card;
  }

  function buildEdge(rel: GraphRelationship): Edge {
    const g = svg('g', { class: 'gv-edge' });
    const hit = svg('path', { class: 'gv-hit' });
    const path = svg('path', { class: 'gv-line' });
    const ops = [...new Set(rel.predicates.map((p) => p.operator))];
    const label = ops.length ? ops.join(' ') : '=';
    const w = Math.max(18, 9 * label.length + 8);
    const pill = svg('g', { class: 'gv-pill', tabindex: 0, role: 'button' });
    pill.append(svg('rect', { x: -w / 2, y: -9, width: w, height: 18, rx: 9 }));
    const t = svg('text', { 'text-anchor': 'middle', y: 4 });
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

  function applyGroup(refit: boolean): void {
    for (const c of cards.values()) c.el.hidden = !visible(c.occ.id);
    hidePopover();
    layoutEdges();
    if (refit) fitView();
  }

  function render(d: RelationshipGraphData): void {
    data = d;
    const { minX, minY, maxX, maxY } = d.bounds;
    const w = maxX - minX + 2 * PAD, hgt = maxY - minY + 2 * PAD;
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
      root.remove();
    },
  };
}
