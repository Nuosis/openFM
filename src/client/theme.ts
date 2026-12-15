// Shell theme (dark by default) persisted per browser profile; it styles only the app chrome. Native layout themes
// are applied inside the layout canvas from the server's allowlisted style data, independent of the shell theme.

const KEY = 'fmr.shellTheme';
export type ShellTheme = 'dark' | 'light';

export function shellTheme(): ShellTheme {
  try {
    return localStorage.getItem(KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyShellTheme(t: ShellTheme): void {
  document.documentElement.dataset.shellTheme = t;
}

export function setShellTheme(t: ShellTheme): void {
  try {
    localStorage.setItem(KEY, t);
  } catch {
    // storage unavailable: the choice lasts for this page only
  }
  applyShellTheme(t);
}

// ---- native layout styles (ResolvedStyle from the render model) ----
// Each allowlisted, typed property is validated and set as one style property through the CSSOM. No CSS text,
// selectors, class names or URLs from the server are ever applied. Lengths are FileMaker points (= CSS px).

// Domains are exactly the server's TypedStyle unit contract (src/native/styles.ts STYLE_LIMITS; docs/client-c1b-
// compatibility.md §6 "Unit contract"): lineHeight.multiple is the CSS multiplier applied unchanged (0.1–10),
// lineHeight.points 1–400, fontSize 1–400, border width 0–50, radius 0–500 (tab radius included), point padding
// 0–200, pt/em lengths −200..200, integer color channels 0–255 with alpha 0–1. Nothing is rescaled here.
const int255 = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 255 ? x : undefined);
const num = (x: unknown, min: number, max: number) => (typeof x === 'number' && Number.isFinite(x) && x >= min && x <= max ? x : undefined);
const FONT_NAME = /^[A-Za-z0-9 ._-]{1,64}$/;
const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'system-ui']);
const LINES = new Set(['none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset']);
const ALIGN = new Set(['left', 'center', 'right', 'justify']);
const SIDES = [['top', 'Top'], ['right', 'Right'], ['bottom', 'Bottom'], ['left', 'Left']] as const;
const CORNERS = [['topLeft', 'top-left'], ['topRight', 'top-right'], ['bottomRight', 'bottom-right'], ['bottomLeft', 'bottom-left']] as const;

function color(c: any): string | undefined {
  if (!c || typeof c !== 'object') return undefined;
  const r = int255(c.r), g = int255(c.g), b = int255(c.b), a = num(c.alpha, 0, 1);
  return r === undefined || g === undefined || b === undefined || a === undefined ? undefined : `rgba(${r}, ${g}, ${b}, ${a})`;
}

/**
 * A validated typed linear gradient as CSS (wire contract: src/native/styles.ts linearGradient / GRADIENT_LIMITS):
 * finite angle −360..360, 2–16 stops, each a valid color with an optional position 0–100. Anything else: undefined.
 */
export function gradient(g: any): string | undefined {
  if (!g || typeof g !== 'object' || g.kind !== 'linear') return undefined;
  const angle = num(g.angle, -360, 360);
  if (angle === undefined || !Array.isArray(g.stops) || g.stops.length < 2 || g.stops.length > 16) return undefined;
  const stops: string[] = [];
  for (const s of g.stops) {
    const c = s && typeof s === 'object' ? color(s.color) : undefined;
    if (!c) return undefined;
    if (s.position === undefined) { stops.push(c); continue; }
    const p = num(s.position, 0, 100);
    if (p === undefined) return undefined;
    stops.push(`${c} ${p}%`);
  }
  return `linear-gradient(${angle}deg, ${stops.join(', ')})`;
}

/**
 * Validated typed box shadows as CSS (wire contract: src/native/styles.ts boxShadow / SHADOW_LIMITS): 1-4 shadows,
 * offsets -64..64, blur 0..128, optional spread -64..64, valid color, boolean inset. `null` -> 'none'. Anything else
 * (including any string) -> undefined.
 */
export function shadowCss(list: any): string | undefined {
  if (list === null) return 'none';
  if (!Array.isArray(list) || list.length < 1 || list.length > 4) return undefined;
  const out: string[] = [];
  for (const x of list) {
    if (!x || typeof x !== 'object') return undefined;
    const ox = num(x.offsetX, -64, 64), oy = num(x.offsetY, -64, 64), b = num(x.blur, 0, 128);
    const sp = x.spread === undefined ? 0 : num(x.spread, -64, 64);
    const c = color(x.color);
    if (ox === undefined || oy === undefined || b === undefined || sp === undefined || !c) return undefined;
    if (x.inset !== undefined && typeof x.inset !== 'boolean') return undefined;
    out.push(`${x.inset ? 'inset ' : ''}${ox}px ${oy}px ${b}px ${sp}px ${c}`);
  }
  return out.join(', ');
}

function set(el: HTMLElement, prop: string, value: string | undefined): void {
  if (value !== undefined) el.style.setProperty(prop, value);
}

/** Background color only (table cells keep the grid's own borders and spacing). */
export function applyFill(el: HTMLElement, s: any): void {
  if (s && typeof s === 'object') set(el, 'background-color', color(s.backgroundColor));
}

/** Box properties: background, borders, corner radii, padding. */
export function applyBox(el: HTMLElement, s: any): void {
  if (!s || typeof s !== 'object') return;
  set(el, 'background-color', color(s.backgroundColor));
  if (s.backgroundGradient === null) set(el, 'background-image', 'none');
  else set(el, 'background-image', gradient(s.backgroundGradient));
  if (s.boxShadow !== undefined) set(el, 'box-shadow', shadowCss(s.boxShadow));
  for (const [k, css] of SIDES) {
    const side = s.border?.[k];
    if (!side || typeof side !== 'object') continue;
    const w = num(side.width, 0, 50);
    set(el, `border-${css.toLowerCase()}-width`, w === undefined ? undefined : `${w}px`);
    set(el, `border-${css.toLowerCase()}-style`, LINES.has(side.style) ? side.style : undefined);
    set(el, `border-${css.toLowerCase()}-color`, color(side.color));
  }
  for (const [k, css] of CORNERS) {
    const r = num(s.radius?.[k], 0, 500);
    set(el, `border-${css}-radius`, r === undefined ? undefined : `${r}px`);
  }
  for (const [k] of SIDES) {
    const v = num(s.padding?.[k], 0, 200);
    set(el, `padding-${k}`, v === undefined ? undefined : `${v}px`);
  }
}

/** A validated length: points (= px) or em. */
function length(l: any): string | undefined {
  if (!l || typeof l !== 'object') return undefined;
  const v = num(l.value, -200, 200);
  if (v === undefined) return undefined;
  return l.unit === 'pt' ? `${v}px` : l.unit === 'em' ? `${v}em` : undefined;
}

/**
 * Padding of the text area: the object's padding (point sides, or stored lengths) plus its text inset, per side.
 * Both are validated lengths, combined with calc() only from those values.
 */
function applyInsets(el: HTMLElement, s: any): void {
  for (const [k] of SIDES) {
    const pad = length(s.paddingLength?.[k]) ?? (num(s.padding?.[k], 0, 200) !== undefined ? `${s.padding[k]}px` : undefined);
    const inset = length(s.textInset?.[k]);
    if (pad === undefined && inset === undefined) continue;
    set(el, `padding-${k}`, pad && inset ? `calc(${pad} + ${inset})` : pad ?? inset);
  }
}

/** Line height and vertical placement of text. */
function applyLines(el: HTMLElement, s: any): void {
  const lh = s.lineHeight;
  if (lh && typeof lh === 'object') {
    const m = num(lh.multiple, 0.1, 10), p = num(lh.points, 1, 400);
    set(el, 'line-height', m !== undefined ? String(m) : p !== undefined ? `${p}px` : undefined);
  }
  const va = s.verticalAlign;
  if ((va === 'top' || va === 'center' || va === 'bottom') && el.tagName === 'TD') {
    // Table cells keep table layout; the cell's own vertical-align places the text.
    set(el, 'vertical-align', va === 'center' ? 'middle' : va);
  } else if ((va === 'top' || va === 'center' || va === 'bottom') && !el.classList.contains('fm-choices')) {
    set(el, 'display', 'flex');
    set(el, 'flex-direction', 'column');
    set(el, 'justify-content', va === 'top' ? 'flex-start' : va === 'center' ? 'center' : 'flex-end');
  }
}

/** Text properties: color, font, alignment, decoration, line height, vertical placement. */
export function applyText(el: HTMLElement, s: any): void {
  if (!s || typeof s !== 'object') return;
  set(el, 'color', color(s.color));
  const f = s.fontFamily;
  if (f && typeof f === 'object' && GENERIC.has(f.generic)) set(el, 'font-family', typeof f.native === 'string' && FONT_NAME.test(f.native) ? `"${f.native}", ${f.generic}` : f.generic);
  const size = num(s.fontSize, 1, 400);
  set(el, 'font-size', size === undefined ? undefined : `${size}px`);
  set(el, 'font-weight', s.fontWeight === 'bold' || s.fontWeight === 'normal' ? s.fontWeight : undefined);
  set(el, 'font-style', s.fontStyle === 'italic' || s.fontStyle === 'normal' ? s.fontStyle : undefined);
  set(el, 'text-align', ALIGN.has(s.textAlign) ? s.textAlign : undefined);
  if (Array.isArray(s.textDecoration)) {
    const d = s.textDecoration.filter((x: unknown) => x === 'underline' || x === 'line-through');
    set(el, 'text-decoration-line', d.length ? d.join(' ') : 'none');
  }
  applyLines(el, s);
}

/** One object part of a resolved style (e.g. 'self', 'text', 'row', 'tab'). */
export function stylePart(resolved: any, part: string): any {
  const p = resolved?.parts?.[part];
  return p && typeof p === 'object' ? p : undefined;
}

/**
 * The 'inner_border' part's shadows (U3A), drawn on the same element after the 'self' shadows: FileMaker's inner border
 * box is the area inside the border, where CSS draws inset shadows. Drop shadows of the inner border are drawn from
 * the outer edge instead (approximation). Only validated typed lists reach the CSSOM.
 */
function applyInnerShadow(el: HTMLElement, self: any, resolved: any): void {
  const inner = stylePart(resolved, 'inner_border');
  if (!inner || !Array.isArray(inner.boxShadow)) return;
  const b = shadowCss(inner.boxShadow);
  if (!b) return;
  const a = Array.isArray(self?.boxShadow) ? shadowCss(self.boxShadow) : undefined;
  set(el, 'box-shadow', a ? `${a}, ${b}` : b);
}

/** Apply a resolved style's 'self' part (box and text) and its 'text' part (text) to one element. */
export function applyResolved(el: HTMLElement, resolved: any, box = true): void {
  const self = stylePart(resolved, 'self');
  const text = stylePart(resolved, 'text');
  if (box) { applyBox(el, self); applyInnerShadow(el, self, resolved); }
  applyText(el, self);
  applyText(el, text);
  if (box) applyInsets(el, { padding: self?.padding, paddingLength: self?.paddingLength, textInset: text?.textInset ?? self?.textInset });
}

const TEXT_KEYS = ['color', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'textAlign', 'textDecoration', 'lineHeight', 'verticalAlign'];

/** `add` over `base` (add wins); border sides and nested side/corner maps merge field by field. */
function overlayPart(base: any, add: any): any {
  if (!add) return base;
  if (!base) return add;
  const out: any = { ...base };
  for (const [k, v] of Object.entries(add)) {
    if (k === 'border' && v && typeof v === 'object' && base.border && typeof base.border === 'object') {
      const b: any = { ...base.border };
      for (const [side] of SIDES) if ((v as any)[side]) b[side] = { ...(b[side] ?? {}), ...(v as any)[side] };
      out.border = b;
    } else if ((k === 'radius' || k === 'padding' || k === 'paddingLength' || k === 'textInset') && v && typeof v === 'object') {
      out[k] = { ...(base[k] ?? {}), ...(v as object) };
    } else out[k] = v;
  }
  return out;
}

/**
 * Active (checked) rendering of a button-bar segment or tab: the resolved 'self_active' part over 'self' (its fill,
 * gradient — `null` clears the default gradient — and text color win), then the 'text' part without overriding the
 * text properties the active part sets.
 */
export function applyActiveResolved(el: HTMLElement, resolved: any): void {
  const act = stylePart(resolved, 'self_active');
  const self = overlayPart(stylePart(resolved, 'self'), act);
  let text = stylePart(resolved, 'text');
  if (text && act) {
    text = { ...text };
    for (const k of TEXT_KEYS) if (k in act) delete text[k];
  }
  applyBox(el, self);
  applyInnerShadow(el, self, resolved);
  applyText(el, self);
  applyText(el, text);
  applyInsets(el, { padding: self?.padding, paddingLength: self?.paddingLength, textInset: text?.textInset ?? self?.textInset });
}

/** Icon tint and size of a button or segment ('icon' part; with `active`, 'icon_active' over it), validated. */
export function iconStyle(resolved: any, active = false): { color?: string; size?: string } {
  const p = overlayPart(stylePart(resolved, 'icon'), active ? stylePart(resolved, 'icon_active') : undefined);
  const out: { color?: string; size?: string } = {};
  const c = color(p?.iconColor);
  if (c) out.color = c;
  const l = p?.iconSize && typeof p.iconSize === 'object' && num(p.iconSize.value, 0, 200) !== undefined ? length(p.iconSize) : undefined;
  if (l) out.size = l;
  return out;
}

/** Unsupported native style properties on a layout, aggregated by reason (empty when fidelity is complete). */
export function styleGaps(model: any, walk: (o: any[]) => any[]): Map<string, number> {
  const out = new Map<string, number>();
  const add = (r: any) => {
    if (!r || r.fidelity !== 'partial') return;
    for (const u of Array.isArray(r.unsupported) ? r.unsupported : []) out.set(String(u.reason), (out.get(String(u.reason)) ?? 0) + 1);
  };
  add(model.resolvedStyle);
  for (const p of model.parts ?? []) add(p.resolvedStyle);
  for (const o of walk(model.objects ?? [])) add(o.resolvedStyle);
  return out;
}

// ---- per-record conditional formatting overlays ----
// A server-evaluated overlay for one object on one record: { fillColor, textColor, bold, italic, underline }.
// Colors arrive as a StyleColor object, '#rgb'/'#rrggbb' or 'rgb(r g b)' / 'rgb(r, g, b[, a])'; anything else is
// dropped. The overlay becomes typed style values that flow through applyBox/applyText like every other style.

function overlayColor(c: unknown): { r: number; g: number; b: number; alpha: number } | undefined {
  if (c && typeof c === 'object') return color(c) ? (c as { r: number; g: number; b: number; alpha: number }) : undefined;
  if (typeof c !== 'string') return undefined;
  const s = c.trim();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
  if (m) {
    const x = m[1].length === 3 ? m[1].split('').map((d) => d + d).join('') : m[1];
    return { r: parseInt(x.slice(0, 2), 16), g: parseInt(x.slice(2, 4), 16), b: parseInt(x.slice(4, 6), 16), alpha: 1 };
  }
  m = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:\s*[,/]\s*(\d*\.?\d+))?\s*\)$/i.exec(s);
  if (!m) return undefined;
  const out = { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), alpha: m[4] === undefined ? 1 : Number(m[4]) };
  return color(out) ? out : undefined;
}

/** Typed style values of one overlay (self part), or undefined when it sets nothing valid. */
export function overlayStyle(overlay: unknown): Record<string, unknown> | undefined {
  if (!overlay || typeof overlay !== 'object') return undefined;
  const o = overlay as Record<string, unknown>;
  const s: Record<string, unknown> = {};
  const fill = overlayColor(o.fillColor ?? o.backgroundColor);
  const text = overlayColor(o.textColor ?? o.color);
  if (fill) s.backgroundColor = fill;
  if (text) s.color = text;
  if (typeof o.bold === 'boolean') s.fontWeight = o.bold ? 'bold' : 'normal';
  if (typeof o.italic === 'boolean') s.fontStyle = o.italic ? 'italic' : 'normal';
  if (typeof o.underline === 'boolean' || typeof o.strikethrough === 'boolean') {
    s.textDecoration = [...(o.underline ? ['underline'] : []), ...(o.strikethrough ? ['line-through'] : [])];
  }
  return Object.keys(s).length ? s : undefined;
}

/** A copy of `resolved` with the overlay merged over its 'self' and 'text' parts (overlay wins). */
export function withOverlay(resolved: any, overlay: unknown): any {
  const s = overlayStyle(overlay);
  if (!s) return resolved;
  const parts = { ...(resolved?.parts ?? {}) };
  parts.self = { ...(stylePart(resolved, 'self') ?? {}), ...s };
  const text = stylePart(resolved, 'text');
  if (text) {
    const t = { ...text };
    for (const k of ['color', 'fontWeight', 'fontStyle', 'textDecoration']) if (k in s) t[k] = s[k];
    parts.text = t;
  }
  return { ...(resolved ?? {}), parts };
}

// ---- interactive states (U3A) ----
// Hover / pressed / focus rules arrive as synthetic parts self_hover, self_pressed, self_focus (and icon_*), typed like
// every other part. They become CSS custom properties on the element plus a class and a data attribute naming which
// properties the state sets, so app.css's :hover / :active / :focus-within rules switch them with no per-element
// listeners. Only properties the state part itself declares are set; everything else keeps its normal rendering.
// app.css rules (coordinator; `!important` because applyBox/applyText write inline styles):
//   .fm-has-hover[data-fm-hover~="bg"]:hover { background-color: var(--fm-hover-bg) !important; }
//   .fm-has-hover[data-fm-hover~="bg-image"]:hover { background-image: var(--fm-hover-bg-image) !important; }
//   .fm-has-hover[data-fm-hover~="color"]:hover { color: var(--fm-hover-color) !important; }
//   .fm-has-hover[data-fm-hover~="border"]:hover { border-color: var(--fm-hover-border) !important; }
//   .fm-has-hover[data-fm-hover~="shadow"]:hover { box-shadow: var(--fm-hover-shadow) !important; }
//   .fm-has-hover[data-fm-hover~="icon"]:hover .fm-icon { background-color: var(--fm-hover-icon-color) !important; }
// and the same six for pressed (`.fm-has-pressed[data-fm-pressed~=...]:active`, --fm-pressed-*) and focus
// (`.fm-has-focus[data-fm-focus~=...]:is(:focus-visible, :focus-within)`, --fm-focus-*). Order in app.css: hover,
// focus, pressed (pressed wins while the pointer is down).

const STATES = [['hover', 'self_hover', 'icon_hover'], ['pressed', 'self_pressed', 'icon_pressed'], ['focus', 'self_focus', 'icon_focus']] as const;

/** Sets the state custom properties and classes of one element from its resolved style (see the app.css rules above). */
export function applyInteractiveStates(el: HTMLElement, resolvedStyle: any): void {
  const self = stylePart(resolvedStyle, 'self');
  for (const [state, selfKey, iconKey] of STATES) {
    const p = stylePart(resolvedStyle, selfKey);
    const ip = stylePart(resolvedStyle, iconKey);
    const keys: string[] = [];
    const put = (key: string, value: string | undefined) => {
      if (value === undefined) return;
      el.style.setProperty(`--fm-${state}-${key}`, value);
      keys.push(key);
    };
    if (p) {
      put('bg', color(p.backgroundColor));
      if (p.backgroundGradient === null) put('bg-image', 'none');
      else put('bg-image', gradient(p.backgroundGradient));
      put('color', color(p.color));
      if (p.border && typeof p.border === 'object' && SIDES.some(([k]) => color(p.border[k]?.color))) {
        // border-color takes all four sides: sides the state leaves alone keep the normal side color (CSS initial
        // `currentcolor` when the normal style has none).
        put('border', SIDES.map(([k]) => color(p.border[k]?.color) ?? color(self?.border?.[k]?.color) ?? 'currentcolor').join(' '));
      }
      if (p.boxShadow !== undefined) put('shadow', shadowCss(p.boxShadow));
    }
    if (ip) put('icon-color', color(ip.iconColor));
    const attr = keys.map((k) => (k === 'icon-color' ? 'icon' : k));
    if (attr.length) {
      el.classList.add(`fm-has-${state}`);
      el.setAttribute(`data-fm-${state}`, attr.join(' '));
    }
  }
}

// ---- responsive anchoring (U3A) ----

/**
 * Anchors one absolutely positioned object inside a container of the layout's size, FileMaker-style: a right anchor
 * keeps the object's distance to the right edge (with the left anchor too it stretches); a bottom anchor keeps its
 * distance to the bottom edge (with the top anchor too it stretches). Left/top-only objects are left as placed.
 * Objects anchored on neither side of an axis are left as placed too (FileMaker centres them; not modelled here).
 * Bounds and layout sizes must be finite points within 0..32000; anything else leaves the element unchanged.
 */
export function applyAnchors(el: HTMLElement, obj: { bounds: { left: number; top: number; right: number; bottom: number }; anchors?: { left?: boolean; top?: boolean; right?: boolean; bottom?: boolean } }, layoutWidth: number, layoutHeight: number): void {
  const a = obj?.anchors;
  const b = obj?.bounds;
  if (!a || !b) return;
  const p = (x: unknown) => num(x, 0, 32000);
  if (a.right === true) {
    const lw = p(layoutWidth), l = p(b.left), r = p(b.right);
    if (lw !== undefined && l !== undefined && r !== undefined && r >= l) {
      el.style.right = `${Math.max(0, lw - r)}px`;
      if (a.left !== false) { el.style.left = `${l}px`; el.style.width = 'auto'; }
      else el.style.left = 'auto';
    }
  }
  if (a.bottom === true) {
    const lh = p(layoutHeight), t = p(b.top), bt = p(b.bottom);
    if (lh !== undefined && t !== undefined && bt !== undefined && bt >= t) {
      el.style.bottom = `${Math.max(0, lh - bt)}px`;
      if (a.top !== false) { el.style.top = `${t}px`; el.style.height = 'auto'; }
      else el.style.top = 'auto';
    }
  }
}
