// Bounded native style conversion (C1b B1). Turns the vendored reader's decoded theme/local style rules into the
// typed allowlist of presentation-types.ts (ResolvedStyle). No CSS text crosses this boundary.
//
// Precedence (lowest first), per object part, normal state:
//   1. theme element default (theme sheet message 1, single-element path)
//   2. theme contextual rule [part element, object element] for the part that contains the object
//   3. theme named style (the object's stored style name, e.g. "FM-<uuid>")
//   4. the object's local rules
// Basis: FileMaker's theme CSS is element selectors, contextual selectors (".header .text_box") and named-style
// classes, and the Save-as-XML export writes object-local CSS as `self:normal .self {...}` blocks of type
// ObjectCustomStyle on top of ThemeCustomStyle names (CP0 Flicks/Charts XML). That ordering is CSS specificity of
// those selectors; it is inferred from the exported structure, not from rendered FileMaker output. Longer
// contextual paths are reported unsupported rather than guessed. Hover (2), pressed (3), focus (4) and checked (7)
// rules of the object itself and of its icon become synthetic parts (self_hover, icon_pressed, self_active, ...);
// other non-normal states (placeholder, 6, 15, 16, and states of text/inner_border/... parts) stay ignored.
// State numbers are vendor STYLE_STATES, confirmed on the Flicks/Charts theme sheets (U3A): 1 is normal and carries
// 683 self rules in Flicks; 2/3/4/7 carry 155/126/148/60 self rules and 68/74/41/49 icon rules.
import { Pb, STYLE_ELEMENTS, STYLE_PARTS, STYLE_STATES, type StyleRule, type Theme } from '../../vendor/fmp12-reader/src/index.ts';
import type { BorderLineStyle, ResolvedStyle, StyleColor, StyleGradient, StyleGradientStop, StyleLayer, StyleLayerKind, StyleLength, StylePart, ThemePresentation, TypedStyle, UnsupportedStyle } from './presentation-types.ts';

const BORDER = new Set<BorderLineStyle>(['none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset']);
const SIDES = ['top', 'right', 'bottom', 'left'] as const;
const CORNERS: Record<string, 'topLeft' | 'topRight' | 'bottomRight' | 'bottomLeft'> = { 'top-left': 'topLeft', 'top-right': 'topRight', 'bottom-right': 'bottomRight', 'bottom-left': 'bottomLeft' };
const MAX_LEN = 2000;

/**
 * Wire unit and range contract for TypedStyle (C1b fix, shared with src/client/theme.ts; docs §6 "Unit contract").
 * A value outside its range is not emitted: the property is reported unsupported ('value-out-of-allowlist').
 */
export const STYLE_LIMITS = {
  borderWidth: { min: 0, max: 50 },          // points
  radius: { min: 0, max: 500 },              // points
  padding: { min: 0, max: 200 },             // points (TypedStyle.padding)
  length: { min: -200, max: 200 },           // StyleLength.value, pt or em (paddingLength, textInset)
  fontSize: { min: 1, max: 400 },            // points
  lineHeightMultiple: { min: 0.1, max: 10 }, // CSS line-height multiplier of the font size
  lineHeightPoints: { min: 1, max: 400 },    // points
} as const;
const within = (v: number | undefined, r: { min: number; max: number }) => (v !== undefined && v >= r.min && v <= r.max ? v : undefined);

/**
 * One typed box shadow (U3A). Lengths are points (= CSS px); `color` is the allowlisted StyleColor. Never CSS text.
 * Wire contract shared with src/client/theme.ts shadowCss(): SHADOW_LIMITS below, at most `count.max` shadows.
 */
export interface StyleShadow {
  inset?: boolean;
  offsetX: number;
  offsetY: number;
  blur: number;
  spread?: number;
  color: StyleColor;
}

export const SHADOW_LIMITS = { offset: { min: -64, max: 64 }, blur: { min: 0, max: 128 }, spread: { min: -64, max: 64 }, count: { min: 1, max: 4 } } as const;

/** Synthetic interactive-state parts (U3A), beside the presentation-types StylePart union. */
export type InteractiveStylePart = 'self_hover' | 'self_pressed' | 'self_focus' | 'icon_hover' | 'icon_pressed' | 'icon_focus';
/** StylePart plus the interactive-state parts; coordinator folds these into presentation-types StylePart. */
export type StylePartExt = StylePart | InteractiveStylePart;
/** TypedStyle plus `boxShadow` (U3A); `null` = `box-shadow: none` at this layer (clears an inherited shadow). */
export interface TypedStyleExt extends TypedStyle {
  boxShadow?: StyleShadow[] | null;
}

/** Synthetic part of an object/icon rule per state: 7 checked -> *_active; 2 hover, 3 pressed, 4 focus. */
const STATE_PARTS: Record<number, { self: StylePartExt; icon: StylePartExt }> = {
  2: { self: 'self_hover', icon: 'icon_hover' },
  3: { self: 'self_pressed', icon: 'icon_pressed' },
  4: { self: 'self_focus', icon: 'icon_focus' },
  7: { self: 'self_active', icon: 'icon_active' },
};

/** Default theme element per object kind and field display (vendor STYLE_ELEMENTS), used when the object stores none. */
export function defaultElement(kind: string, display?: string): number | undefined {
  if (kind === 'field') return ({ edit: 61, dropdown: 62, popup: 63, checkbox: 64, radio: 65, calendar: 66 } as Record<string, number>)[display ?? 'edit'] ?? 61;
  return ({ text: 70, line: 50, rectangle: 51, 'rounded-rectangle': 52, oval: 53, button: 80, 'button-bar': 78, 'tab-control': 81, 'tab-panel': 82, portal: 83, graphic: 84, 'web-viewer': 85, chart: 86, group: 87, popover: 89, 'slide-control': 91, 'slide-panel': 92 } as Record<string, number>)[kind];
}

/** Theme element of a layout part kind (when the part stores none). */
export function partElement(kind: string): number | undefined {
  return ({ 'title-header': 31, header: 32, 'leading-grand-summary': 33, body: 34, 'sub-summary-leading': 36, 'sub-summary-trailing': 36, 'trailing-grand-summary': 37, footer: 38, 'title-footer': 39, 'top-navigation': 40, 'bottom-navigation': 41 } as Record<string, number>)[kind];
}

function color(v: string): StyleColor | undefined {
  const m = /^rgb\((\d{1,3}) (\d{1,3}) (\d{1,3})(?: \/ (0|1|0?\.\d+))?\)$/.exec(v);
  if (!m) return undefined;
  const [r, g, b] = [m[1], m[2], m[3]].map(Number);
  if (r > 255 || g > 255 || b > 255) return undefined;
  return { r, g, b, alpha: m[4] === undefined ? 1 : Number(m[4]) };
}

function points(v: string): number | undefined {
  if (v === '0') return 0;
  const m = /^(\d{1,4}(?:\.\d{1,3})?)px$/.exec(v);
  const n = m ? Number(m[1]) : undefined;
  return n !== undefined && n <= MAX_LEN ? n : undefined;
}

function fontFamily(v: string): TypedStyle['fontFamily'] | undefined {
  const fams = v.split(',').map((s) => s.trim().replace(/^"(.*)"$/, '$1'));
  const generic = fams.at(-1);
  if (generic !== 'serif' && generic !== 'sans-serif' && generic !== 'monospace' && generic !== 'system-ui') return undefined;
  const native = fams[0];
  if (!native || !/^[\p{L}\p{N} ._-]{1,64}$/u.test(native)) return undefined;
  return { native, generic };
}

type Unsupported = Omit<UnsupportedStyle, 'layer'>;
type Ignored = NonNullable<ResolvedStyle['ignored']>[number]['reason'];

function styleLength(v: string): StyleLength | undefined {
  const m = /^(\d{1,4}(?:\.\d{1,3})?)(px|em)$/.exec(v);
  if (v === '0') return { value: 0, unit: 'pt' };
  return m ? { value: Number(m[1]), unit: m[2] === 'px' ? 'pt' : 'em' } : undefined;
}

/** Splits at commas outside parentheses. */
function topLevelCommas(v: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '(') depth++;
    else if (c === ')') { if (--depth < 0) return []; }
    else if (c === ',' && depth === 0) { out.push(v.slice(start, i).trim()); start = i + 1; }
  }
  if (depth !== 0) return [];
  out.push(v.slice(start).trim());
  return out;
}

/** A gradient stop color: the reader's `rgb(r g b[ / a])`, `rgba(r g b / a)` or comma `rgb[a](r, g, b[, a])`. */
function stopColor(v: string): StyleColor | undefined {
  const c = color(v) ?? color(v.replace(/^rgba\(/, 'rgb('));
  if (c) return c;
  const m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(0|1|0?\.\d+|1\.0+))?\s*\)$/.exec(v);
  if (!m) return undefined;
  const [r, g, b] = [m[1], m[2], m[3]].map(Number);
  if (r > 255 || g > 255 || b > 255) return undefined;
  return { r, g, b, alpha: m[4] === undefined ? 1 : Number(m[4]) };
}

export const GRADIENT_LIMITS = { angle: { min: -360, max: 360 }, stops: { min: 2, max: 16 }, position: { min: 0, max: 100 } } as const;

/**
 * Parses the reader's `linear-gradient(<angle>deg, <color> <pos>%, ...)` (vendor styles.ts gradient()) into a typed
 * gradient. Anything else (url(), radial, other angle units, out-of-range values) yields undefined.
 */
export function linearGradient(v: string): StyleGradient | undefined {
  const m = /^linear-gradient\((.*)\)$/.exec(v.trim());
  if (!m || m[1].length > 1000) return undefined;
  const args = topLevelCommas(m[1]);
  const a = /^(-?\d{1,3}(?:\.\d{1,4})?)deg$/.exec(args[0] ?? '');
  const angle = a ? within(Number(a[1]), GRADIENT_LIMITS.angle) : undefined;
  if (angle === undefined) return undefined;
  const list = args.slice(1);
  if (list.length < GRADIENT_LIMITS.stops.min || list.length > GRADIENT_LIMITS.stops.max) return undefined;
  const stops: StyleGradientStop[] = [];
  for (const x of list) {
    const sm = /^(rgba?\([^()]*\))(?:\s+(\d{1,3}(?:\.\d{1,4})?)%)?$/.exec(x);
    const c = sm ? stopColor(sm[1]) : undefined;
    if (!c) return undefined;
    const pos = sm![2] === undefined ? undefined : within(Number(sm![2]), GRADIENT_LIMITS.position);
    if (sm![2] !== undefined && pos === undefined) return undefined;
    stops.push(pos === undefined ? { color: c } : { color: c, position: pos });
  }
  return { kind: 'linear', angle: angle < 0 ? angle + 360 : angle, stops };
}

/** Splits at whitespace outside parentheses. */
function topLevelTokens(v: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = '';
  for (const c of v) {
    if (c === '(') depth++;
    else if (c === ')') depth--;
    if (depth < 0) return [];
    if (/\s/.test(c) && depth === 0) { if (cur) out.push(cur); cur = ''; }
    else cur += c;
  }
  if (depth !== 0) return [];
  if (cur) out.push(cur);
  return out;
}

/** A shadow length: `0` or a signed px value (the reader writes points as px). */
function shadowLength(v: string): number | undefined {
  if (v === '0') return 0;
  const m = /^(-?\d{1,3}(?:\.\d{1,3})?)px$/.exec(v);
  return m ? Number(m[1]) + 0 : undefined;
}

/**
 * Parses a CSS `box-shadow` value as the reader writes it (vendor styles.ts property 122:
 * `[inset ]<x> <y> <blur> <spread> <color>`), also accepting 2-4 lengths, `inset` first or last and the color first or
 * last, comma-separated up to SHADOW_LIMITS.count.max shadows. `none` -> null. Anything else (other units, out-of-range
 * values, non-rgb colors, extra tokens) -> undefined.
 */
export function boxShadow(v: string): StyleShadow[] | null | undefined {
  const t = v.trim();
  if (t === 'none') return null;
  if (t.length > 600) return undefined;
  const list = topLevelCommas(t);
  if (list.length < SHADOW_LIMITS.count.min || list.length > SHADOW_LIMITS.count.max) return undefined;
  const out: StyleShadow[] = [];
  for (const one of list) {
    const toks = topLevelTokens(one);
    let inset = false;
    if (toks[0] === 'inset') { inset = true; toks.shift(); } else if (toks.at(-1) === 'inset') { inset = true; toks.pop(); }
    let c: StyleColor | undefined;
    if (/^rgba?\(/.test(toks.at(-1) ?? '')) c = stopColor(toks.pop()!);
    else if (/^rgba?\(/.test(toks[0] ?? '')) c = stopColor(toks.shift()!);
    if (!c || toks.length < 2 || toks.length > 4) return undefined;
    const n = toks.map(shadowLength);
    if (n.some((x) => x === undefined)) return undefined;
    const [x, y, blur = 0, spread] = n as number[];
    if (within(x, SHADOW_LIMITS.offset) === undefined || within(y, SHADOW_LIMITS.offset) === undefined || within(blur, SHADOW_LIMITS.blur) === undefined) return undefined;
    if (spread !== undefined && within(spread, SHADOW_LIMITS.spread) === undefined) return undefined;
    out.push({ ...(inset ? { inset: true } : {}), offsetX: x, offsetY: y, blur, ...(spread !== undefined ? { spread } : {}), color: c });
  }
  return out;
}

/** Convert one rule's CSS map into an allowlisted style for its part, collecting what is not converted. */
export function convertRule(rule: StyleRule, unsupported: Unsupported[], ignored: { property: string; reason: Ignored }[] = []): { part?: StylePartExt; style: TypedStyleExt } {
  const partName = STYLE_PARTS[rule.part] as StylePart | undefined;
  const state = STYLE_STATES[rule.state] ?? `state-${rule.state}`;
  const style: TypedStyleExt = {};
  // Checked (7), hover (2), pressed (3) and focus (4) rules of the object and its icon become synthetic parts
  // (self_active / icon_active, self_hover / icon_hover, ...): the active segment or tab and the interactive states.
  // None of them changes normal-state rendering, so each such rule is also counted as ignored (non-normal-state) for
  // transparency, and its unconverted properties are ignored, never unsupported.
  const synthetic = (partName === 'self' || partName === 'icon') && STATE_PARTS[rule.state] ? STATE_PARTS[rule.state][partName] : undefined;
  const target: StylePartExt | undefined = synthetic ?? partName;
  const miss = (property: string, reason: UnsupportedStyle['reason']) => {
    if (synthetic) ignored.push({ property: `${partName}:${state}`, reason: 'non-normal-state' });
    else unsupported.push({ part: partName ?? 'unknown', state, property, reason });
  };
  if (!partName) { for (const k of Object.keys(rule.css)) miss(k, 'unknown-part'); return { style }; }
  // Other non-normal rules (placeholder, text/inner_border/... in any non-normal state) do not change normal-state
  // rendering (B1b): counted as ignored, not unsupported.
  if (rule.state !== 1 && !synthetic) { ignored.push({ property: `${partName}:${state}`, reason: 'non-normal-state' }); return { part: partName, style }; }
  if (synthetic) ignored.push({ property: `${partName}:${state}`, reason: 'non-normal-state' });
  const side = (s: string) => ((style.border ??= {})[s as 'top'] ??= {});
  for (const [k, v] of Object.entries(rule.css)) {
    let ok = true;
    let m: RegExpExecArray | null;
    if (k === 'color') ok = !!(style.color = color(v));
    else if (k === 'background-color') ok = !!(style.backgroundColor = color(v));
    else if (k === 'background-image') {
      // `none` clears an inherited gradient (merge keeps the explicit null); only typed linear gradients pass.
      if (v === 'none') style.backgroundGradient = null;
      else { const g = linearGradient(v); if (g) style.backgroundGradient = g; else { miss(k, /^(?:repeating-)?(?:radial|conic)-gradient\(/.test(v) ? 'gradient' : 'value-out-of-allowlist'); continue; } }
    }
    else if ((m = /^border-(top|right|bottom|left)-(color|style|width)$/.exec(k))) {
      if (m[2] === 'color') ok = !!(side(m[1]).color = color(v));
      else if (m[2] === 'style') ok = BORDER.has(v as BorderLineStyle) && !!(side(m[1]).style = v as BorderLineStyle);
      else { const p = within(points(v), STYLE_LIMITS.borderWidth); ok = p !== undefined; if (ok) side(m[1]).width = p; }
    } else if ((m = /^border-(top-left|top-right|bottom-right|bottom-left)-radius$/.exec(k))) {
      const p = within(points(v), STYLE_LIMITS.radius); ok = p !== undefined;
      if (ok) (style.radius ??= {})[CORNERS[m[1]]] = p;
    } else if ((m = /^padding-(top|right|bottom|left)$/.exec(k))) {
      const l = styleLength(v);
      ok = l !== undefined && within(l.value, STYLE_LIMITS.length) !== undefined && (l.unit !== 'pt' || within(l.value, STYLE_LIMITS.padding) !== undefined);
      if (ok && l) { (style.paddingLength ??= {})[m[1] as 'top'] = l; if (l.unit === 'pt') (style.padding ??= {})[m[1] as 'top'] = l.value; }
    } else if (k === 'font-family') ok = !!(style.fontFamily = fontFamily(v));
    else if (k === 'font-size') { const p = within(points(v), STYLE_LIMITS.fontSize); ok = p !== undefined; if (ok) style.fontSize = p; }
    else if (k === 'font-weight') ok = (v === 'normal' || v === 'bold') && !!(style.fontWeight = v);
    else if (k === 'font-style') ok = (v === 'normal' || v === 'italic') && !!(style.fontStyle = v);
    else if (k === 'text-align') ok = ['left', 'center', 'right', 'justify'].includes(v) && !!(style.textAlign = v as TypedStyle['textAlign']);
    else if (k === 'text-decoration-line') {
      const words = v === 'none' ? [] : v.split(' ');
      ok = words.every((w) => w === 'underline' || w === 'line-through');
      if (ok) style.textDecoration = words as ('underline' | 'line-through')[];
    } else if ((m = /^margin-(top|right|bottom|left)$/.exec(k))) {
      const l = styleLength(v); ok = l !== undefined && within(l.value, STYLE_LIMITS.length) !== undefined;
      if (ok) (style.textInset ??= {})[m[1] as 'top'] = l;
    } else if (k === 'line-height') {
      // The reader writes FileMaker "lines" already as the CSS multiplier (one FileMaker line = 1.2 x font size, so
      // "1.2"), else px. Wire contract: `multiple` IS that CSS multiplier, passed through unchanged (review C1b-4).
      if (/^\d{1,3}(\.\d{1,4})?$/.test(v)) { const x = within(Number(v), STYLE_LIMITS.lineHeightMultiple); ok = x !== undefined; if (ok) style.lineHeight = { multiple: x! }; }
      else { const p = within(points(v), STYLE_LIMITS.lineHeightPoints); ok = p !== undefined; if (ok) style.lineHeight = { points: p! }; }
    }
    else if (k === 'box-shadow') {
      // Typed shadows only (U3A); `none` clears an inherited shadow. Malformed / out-of-range values stay an effect gap.
      const sh = boxShadow(v);
      if (sh === undefined) { miss(k, 'effect'); continue; }
      style.boxShadow = sh;
    }
    else if (k === 'filter' || k === 'backdrop-filter' || k === 'text-shadow' || k === 'mix-blend-mode') { miss(k, 'effect'); continue; }
    else if (k === '--fm-vertical-align') {
      const a = ({ 'flex-start': 'top', center: 'center', 'flex-end': 'bottom' } as Record<string, 'top' | 'center' | 'bottom'>)[v];
      ok = !!a; if (a) style.verticalAlign = a;
    }
    else if (k === '--fm-icon-color') ok = !!(style.iconColor = color(v));
    else if (k === '--fm-icon-size') { const l = styleLength(v); ok = l !== undefined && within(l.value, STYLE_LIMITS.length) !== undefined && l.value >= 0; if (ok) style.iconSize = l; }
    else if (k.startsWith('--fm-icon')) { miss(k, 'icon-style'); continue; }
    else ok = false;
    if (!ok) miss(k, 'value-out-of-allowlist');
  }
  return { part: target, style };
}

/**
 * Merge `add` over `into` (later wins), per part property; nested sides/corners merge field by field.
 * `backgroundGradient: null` (background-image: none) clears an inherited gradient; a background color alone does not
 * (FileMaker headers declare a transparent background-color beside their gradient).
 */
export function merge(into: TypedStyleExt, add: TypedStyleExt): void {
  for (const [k, v] of Object.entries(add) as [keyof TypedStyleExt, unknown][]) {
    if (k === 'boxShadow') into.boxShadow = add.boxShadow ? add.boxShadow.map((x) => ({ ...x, color: { ...x.color } })) : add.boxShadow;
    else if (k === 'backgroundGradient') into.backgroundGradient = add.backgroundGradient ? { ...add.backgroundGradient, stops: add.backgroundGradient.stops.map((s) => ({ ...s })) } : add.backgroundGradient;
    else if (k === 'border') {
      const b = (into.border ??= {});
      for (const s of SIDES) if (add.border?.[s]) b[s] = { ...b[s], ...add.border[s] };
    } else if (k === 'radius' || k === 'padding' || k === 'paddingLength' || k === 'textInset') (into as Record<string, unknown>)[k] = { ...(into[k] as object), ...(v as object) };
    else (into as Record<string, unknown>)[k] = v;
  }
}

/** One layer's rules with its provenance. */
export interface LayerInput {
  layer: StyleLayer;
  rules: StyleRule[];
  /** Native properties outside the vendor decoder met while decoding this layer (vendor style probe). */
  unknowns?: GapEntry[];
}

/** One native property the vendor decoder does not convert: id, raw value (plain form), rule part and state. */
export interface GapEntry {
  id: number;
  value: unknown;
  part?: number;
  state?: number;
}

type Classified =
  | { kind: 'decoded'; part: StylePart; apply: (s: TypedStyle) => void }
  | { kind: 'ignored'; property: string; reason: Ignored }
  | { kind: 'unsupported'; property: string; reason: UnsupportedStyle['reason'] };

/**
 * B1b classification of native property ids the vendor decoder leaves unconverted. Each id's FileMaker CSS
 * property was established by co-occurrence with FileMaker's own theme CSS in the Save-as-XML export of both public
 * files (ops/client-cases/style-gaps.ts; docs/client-c1b-compatibility.md §6): every block holding the id also
 * declares that property, and the listed value forms match the declared values.
 */
export const NATIVE_PROPERTIES: Record<number, string> = {
  2: '(mixed: background-position/-fm-icon-padding/-fm-text-vertical-align)', 4: '-fm-text-vertical-align', 36: 'border-image-source', 37: 'border-image-slice', 38: 'border-image-width', 40: 'border-image (repeat)',
  66: '(text attribute; no CSS counterpart)', 68: '(text attribute; no CSS counterpart)', 75: '-fm-text-vertical-align / (no CSS counterpart)', 506: '(no CSS counterpart)', 609: '(transparent color; no CSS counterpart)', 100: '-fm-icon', 109: 'width (sub-part)', 110: 'height (sub-part)', 117: 'top (sub-part)', 118: 'right (sub-part)', 119: 'bottom (sub-part)', 120: 'left (sub-part)',
  121: 'position', 123: 'box-sizing', 613: '(icon rotation, inferred)', 507: '-fm-paragraph-margin-left', 508: '-fm-paragraph-margin-right', 510: '-fm-tab-top-left-radius', 511: '-fm-tab-top-right-radius', 512: '-fm-icon', 513: '-fm-icon-color',
  515: '-fm-tab-spacing', 517: 'border-image (color)', 610: '-fm-use-portal-current-row-style', 616: '-fm-body-alt-background', 618: 'box-shadow (inner)', 619: '-fm-use-body-current-row-style', 620: '-fm-use-portal-current-row-style',
};

const num = (v: unknown, ...path: string[]): number | undefined => { let x: unknown = v; for (const k of path) x = (x as Record<string, unknown> | undefined)?.[k]; return typeof x === 'number' ? x : undefined; };

export function classifyGap(e: GapEntry): Classified {
  const css = NATIVE_PROPERTIES[e.id] ?? `native:${e.id}`;
  if ((e.state ?? 1) !== 1) return { kind: 'ignored', property: css, reason: 'non-normal-state' };
  const part = STYLE_PARTS[e.part ?? 1] as StylePart | undefined;
  switch (e.id) {
    case 123: return num(e.value, '3') === 1 ? { kind: 'ignored', property: css, reason: 'rendering-model' } : { kind: 'unsupported', property: css, reason: 'value-out-of-allowlist' };
    case 121: return num(e.value, '3') === 3 ? { kind: 'ignored', property: css, reason: 'rendering-model' } : { kind: 'unsupported', property: css, reason: 'part-geometry' };
    case 117: case 118: case 119: case 120: return num(e.value, '6', '1') === 0 ? { kind: 'ignored', property: css, reason: 'zero-offset' } : { kind: 'unsupported', property: css, reason: 'part-geometry' };
    case 109: case 110: return num(e.value, '6', '1') === 100 && num(e.value, '6', '2') === 1 ? { kind: 'ignored', property: css, reason: 'full-size' } : { kind: 'unsupported', property: css, reason: part === 'icon' ? 'icon-style' : 'part-geometry' };
    case 36: return num(e.value, '12', '1') === 0 ? { kind: 'ignored', property: css, reason: 'no-border-image' } : { kind: 'unsupported', property: css, reason: 'border-image' };
    case 37: case 38: case 40: case 517: return { kind: 'unsupported', property: css, reason: 'border-image' };
    // 4 = -fm-text-vertical-align: the stored form {16:{1:4,2:4}} co-occurs only with `top` (23 of 23 theme blocks);
    // no other form has an observed meaning.
    case 4: return num(e.value, '16', '1') === 4 && num(e.value, '16', '2') === 4 && part ? { kind: 'decoded', part, apply: (s) => { s.verticalAlign = 'top'; } } : { kind: 'unsupported', property: css, reason: 'vertical-align' };
    case 507: case 508: return num(e.value, '6', '1') === 0 ? { kind: 'ignored', property: css, reason: 'zero-offset' } : { kind: 'unsupported', property: css, reason: 'text-inset' };
    case 510: case 511: {
      const a = num(e.value, '13', '1', '1'), b = num(e.value, '13', '2', '1');
      const unitsOk = num(e.value, '13', '1', '2') === 6 && num(e.value, '13', '2', '2') === 6;
      if (a === undefined || a !== b || !unitsOk || within(a, STYLE_LIMITS.radius) === undefined) return { kind: 'unsupported', property: css, reason: 'value-out-of-allowlist' };
      const corner = e.id === 510 ? 'topLeft' : 'topRight';
      return { kind: 'decoded', part: 'tab', apply: (s) => { (s.radius ??= {})[corner] = a; } };
    }
    case 100: case 512: case 513: return { kind: 'unsupported', property: css, reason: 'icon-style' };
    case 515: return { kind: 'unsupported', property: css, reason: 'part-geometry' };
    case 610: case 619: case 620: return { kind: 'ignored', property: css, reason: 'state-only-switch' };
    case 616: return { kind: 'unsupported', property: css, reason: 'value-out-of-allowlist' };
    // 613: object-local, 0 on 470 objects of every kind, 1800 only on the 15 Charts navigation buttons whose arrow
    // icons point the other way; read as icon rotation in tenths of a degree (inferred). 0 = no rotation.
    case 613: return num(e.value, '3') === 0 ? { kind: 'ignored', property: css, reason: 'zero-offset' } : { kind: 'unsupported', property: css, reason: 'icon-style' };
    case 2: return part === 'icon' ? { kind: 'unsupported', property: css, reason: 'icon-style' } : { kind: 'unsupported', property: css, reason: 'unknown-native-property' };
    // Object-local properties FileMaker's own CSS export omits for the majority of their occurrences
    // (evidence/client-style-gaps.json noCounterpartObjectOccurrences / objectOccurrences >= 0.5, these value forms).
    case 66: case 68: case 75: return num(e.value, '3') === 1 ? { kind: 'ignored', property: css, reason: 'no-css-counterpart' } : { kind: 'unsupported', property: css, reason: e.id === 75 ? 'vertical-align' : 'unknown-native-property' };
    case 506: return num(e.value, '3') === 0 ? { kind: 'ignored', property: css, reason: 'no-css-counterpart' } : { kind: 'unsupported', property: css, reason: 'unknown-native-property' };
    case 609: return num(e.value, '5', '4') === 0 ? { kind: 'ignored', property: css, reason: 'no-css-counterpart' } : { kind: 'unsupported', property: css, reason: 'unknown-native-property' };
    case 618: return { kind: 'unsupported', property: css, reason: 'effect' };
    default: return { kind: 'unsupported', property: css, reason: 'unknown-native-property' };
  }
}

/** Apply layers lowest first. */
export function resolve(themeId: number | undefined, element: number | undefined, layers: LayerInput[], extra: UnsupportedStyle[] = []): ResolvedStyle {
  const parts: Partial<Record<StylePartExt, TypedStyleExt>> = {};
  const unsupported: UnsupportedStyle[] = [...extra];
  const ignored = new Map<string, { property: string; reason: Ignored; count: number }>();
  const ignore = (property: string, reason: Ignored) => { const k = `${property}|${reason}`; const e = ignored.get(k); if (e) e.count++; else ignored.set(k, { property, reason, count: 1 }); };
  for (const l of layers) {
    for (const rule of l.rules) {
      const u: Unsupported[] = [];
      const ig: { property: string; reason: Ignored }[] = [];
      const { part, style } = convertRule(rule, u, ig);
      for (const x of u) unsupported.push({ ...x, layer: l.layer.kind });
      for (const x of ig) ignore(x.property, x.reason);
      if (part && Object.keys(style).length) merge((parts[part] ??= {}), style);
    }
    for (const g of l.unknowns ?? []) {
      const c = classifyGap(g);
      if (c.kind === 'decoded') { const s: TypedStyle = {}; c.apply(s); merge((parts[c.part] ??= {}), s); }
      else if (c.kind === 'ignored') ignore(c.property, c.reason);
      else unsupported.push({ part: (STYLE_PARTS[g.part ?? 1] as StylePart | undefined) ?? 'unknown', state: STYLE_STATES[g.state ?? 1] ?? 'unknown', property: c.property, reason: c.reason, layer: l.layer.kind });
    }
  }
  const seen = new Set<string>();
  const unique = unsupported.filter((u) => { const k = `${u.part}|${u.state}|${u.property}|${u.reason}|${u.layer}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return {
    ...(themeId !== undefined ? { themeId } : {}), ...(element !== undefined ? { element } : {}), parts, layers: layers.map((l) => l.layer), unsupported: unique,
    ...(ignored.size ? { ignored: [...ignored.values()] } : {}), fidelity: unique.length ? 'partial' : 'complete',
  };
}

export const unresolved = (property: string, layer: StyleLayerKind): UnsupportedStyle => ({ part: 'unknown', state: 'normal', property, reason: 'unresolved-provenance', layer });

/** Theme gaps keyed by element path ("61", "32,70") from the vendor style probe. */
/**
 * Theme gaps keyed by scope: element default / contextual path ("61", "32,70") or named style ("name:<style>").
 * Built by scanThemeSheet from the compiled sheet itself, so a named style's properties are never attributed to its
 * element's default (B1c: the vendor probe reports both with the same element path).
 */
export type ThemeGaps = Map<string, GapEntry[]>;

/** Property ids the vendor decoder converts (copy of vendor styles.ts KNOWN, 907e8f9). */
const VENDOR_KNOWN = (id: number) => id === 1 || id === 7 || (id >= 20 && id <= 35) || id === 64 || id === 65 || id === 67 || id === 504 || id === 505 ||
  id === 69 || id === 70 || id === 72 || id === 74 || (id >= 101 && id <= 108) || id === 122 || id === 514 || id === 611 || id === 621;

function plainFields(p: Pb, skipId: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of p.fields) {
    if (skipId && f.n === 1) continue;
    if (f.wire !== 2) out[f.n] = f.value;
    else {
      const m = Pb.parse(f.value as Uint8Array);
      out[f.n] = m && m.fields.length ? plainFields(m, false) : [...(f.value as Uint8Array)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
  }
  return out;
}

/** Unconverted properties of a compiled theme sheet (6.5.[id].22), per default/contextual path and named style. */
export function scanThemeSheet(sheet: Uint8Array | undefined): { gaps: ThemeGaps; counts: Map<number, number> } {
  const gaps: ThemeGaps = new Map();
  const counts = new Map<number, number>();
  const m = Pb.parse(sheet);
  const rulesOf = (rules: Pb | undefined, key: string) => {
    for (const r of rules?.msgs(1) ?? []) for (const props of r.msgs(3)) for (const p of props.msgs(1)) {
      const id = p.num(1);
      if (id === undefined || VENDOR_KNOWN(id)) continue;
      gaps.set(key, [...(gaps.get(key) ?? []), { id, value: plainFields(p, true), part: r.num(1) ?? 1, state: r.num(2) ?? 1 }]);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  };
  for (const d of m?.msgs(1) ?? []) rulesOf(d.msg(2), d.nums(1).join(','));
  for (const n of m?.msgs(2) ?? []) rulesOf(n.msg(2), `name:${n.str(1) ?? ''}`);
  return { gaps, counts };
}

/** Theme layers for an element, optionally within a containing part element, and a named style. */
export function themeLayers(theme: Theme | undefined, gaps: ThemeGaps | undefined, element: number | undefined, containerElement: number | undefined, styleName: string | undefined, displayName: string | undefined): { layers: LayerInput[]; extra: UnsupportedStyle[] } {
  const layers: LayerInput[] = [];
  const extra: UnsupportedStyle[] = [];
  if (!theme) { extra.push(unresolved('theme', 'theme-element-default')); return { layers, extra }; }
  if (element !== undefined && theme.defaults[element]) layers.push({ layer: { kind: 'theme-element-default', element }, rules: theme.defaults[element], unknowns: gaps?.get(String(element)) });
  if (element !== undefined && containerElement !== undefined) {
    const c = theme.contextual?.find((x) => x.path.length === 2 && x.path[0] === containerElement && x.path[1] === element);
    if (c) layers.push({ layer: { kind: 'theme-contextual', path: c.path }, rules: c.rules, unknowns: gaps?.get(c.path.join(',')) });
  }
  if (styleName) {
    const named =
      (element !== undefined ? theme.styles.find((s) => s.name === styleName && s.element === element) : undefined) ??
      theme.styles.find((s) => s.name === styleName);
    if (named) layers.push({ layer: { kind: 'theme-named-style', name: styleName, ...(displayName ? { displayName } : {}), ...(named.element !== undefined ? { element: named.element } : {}) }, rules: named.rules, unknowns: gaps?.get(`name:${styleName}`) });
    else extra.push(unresolved(`named-style:${displayName ?? 'unnamed'}`, 'theme-named-style'));
  }
  return { layers, extra };
}

/** Typed presentation of a theme: element defaults, the named styles in use, and contextual rules. */
export function themePresentation(theme: Theme, gaps: ThemeGaps, usedNames: Map<string, string | undefined>, gapCounts: Map<number, number>): ThemePresentation {
  const elements = Object.entries(theme.defaults).map(([el, rules]) => {
    const element = Number(el);
    return { element, ...(STYLE_ELEMENTS[element] ? { elementName: STYLE_ELEMENTS[element] } : {}), style: resolve(theme.id, element, [{ layer: { kind: 'theme-element-default', element }, rules, unknowns: gaps.get(el) }]) };
  });
  const namedStyles = theme.styles.filter((s) => usedNames.has(s.name)).map((s) => ({
    name: s.name, ...(usedNames.get(s.name) ? { displayName: usedNames.get(s.name) } : {}), ...(s.element !== undefined ? { element: s.element } : {}),
    style: resolve(theme.id, s.element, [{ layer: { kind: 'theme-named-style', name: s.name, ...(s.element !== undefined ? { element: s.element } : {}) }, rules: s.rules, unknowns: gaps.get(`name:${s.name}`) }]),
  }));
  const contextual = (theme.contextual ?? []).map((c) => ({ path: c.path, style: resolve(theme.id, c.path.at(-1), [{ layer: { kind: 'theme-contextual', path: c.path }, rules: c.rules, unknowns: gaps.get(c.path.join(',')) }]) }));
  const kinds = new Map<number, Set<string>>();
  for (const list of gaps.values()) for (const g of list) { const k = kinds.get(g.id) ?? new Set(); k.add(classifyGap(g).kind); kinds.set(g.id, k); }
  const unknownProperties = [...gapCounts].sort((a, b) => a[0] - b[0]).map(([propertyId, count]) => {
    const k = kinds.get(propertyId);
    const classification = !k ? 'unknown' as const : k.has('unsupported') ? (NATIVE_PROPERTIES[propertyId] ? 'unsupported' as const : 'unknown' as const) : k.has('decoded') ? 'decoded' as const : 'ignored' as const;
    return { propertyId, count, ...(NATIVE_PROPERTIES[propertyId] ? { cssProperty: NATIVE_PROPERTIES[propertyId] } : {}), classification };
  });
  // Partial only when something visible in the normal state is not converted (B1b).
  const partial = [...elements, ...namedStyles, ...contextual].some((x) => x.style.fidelity === 'partial');
  return { themeId: theme.id, name: theme.name, ...(theme.internalName ? { internalName: theme.internalName } : {}), elements, namedStyles, contextual, unknownProperties, fidelity: partial ? 'partial' : 'complete' };
}
