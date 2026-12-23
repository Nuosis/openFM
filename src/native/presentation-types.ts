// Presentation catalog and render-model types for the client read path (CP1). Everything here is derived from one
// generation-pinned snapshot. Ids are native numeric ids; names are display labels only.
//
// Two views exist of a layout:
// - LayoutDesign (server side only): carries hide/conditional/tooltip/placeholder formulas, button actions and
//   script-trigger references for evaluation and capability decisions. It is never serialized to a client.
// - RenderModel (client facing): geometry, parts, bindings, presentation options, theme references and capability
//   state. It carries no executable source; formulas are reduced to a status the server evaluates.

/** Per-resource capability state. `unsupported` = we cannot serve it faithfully; `denied` = policy forbids it. */
export type CapabilityState =
  | { status: 'supported' }
  | { status: 'unsupported'; reason: string }
  | { status: 'denied'; reason: string };

export const SUPPORTED: CapabilityState = Object.freeze({ status: 'supported' });
export const unsupported = (reason: string): CapabilityState => ({ status: 'unsupported', reason });
export const denied = (reason: string): CapabilityState => ({ status: 'denied', reason });

/** Where a field value is shown: occurrence-relative, never a bare table. */
export interface FieldBinding {
  occurrenceId: number;
  fieldId: number;
  /** 1-based repetition shown first by the object. */
  repetition: number;
  /** Repetitions the object shows (1 for a single value). */
  repetitions: number;
  /** Base table of the occurrence (resolved; absent when the occurrence is unknown/external). */
  tableId?: number;
  /**
   * Relationship ids from the layout's (or portal's) occurrence to this occurrence, in order; [] when the binding is
   * on the context occurrence itself. Absent when no unique path exists (then capability is unsupported).
   */
  path?: number[];
  /**
   * How the server produces the value: a stored read, a saved global, a server-side calculation (CP2 allowlist) or a
   * summary over the whole found set. Set once the capability is supported.
   */
  evaluation?: 'stored' | 'global' | 'calculated' | 'summary';
  capability: CapabilityState;
}

export interface Bounds {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export type PartKind =
  | 'title-header' | 'header' | 'leading-grand-summary' | 'sub-summary-leading' | 'body' | 'sub-summary-trailing'
  | 'trailing-grand-summary' | 'footer' | 'title-footer' | 'top-navigation' | 'bottom-navigation' | 'unknown';

export interface RenderPart {
  kind: PartKind;
  kindId: number;
  top: number;
  height: number;
  /** Theme style reference (name in the layout's theme), if any. */
  style?: string;
  /** Sub-summary: the break field. */
  breakField?: { occurrenceId: number; fieldId: number };
  /** Sub-summary placement: shown before (leading) or after (trailing) each group of records sorted by breakField. */
  summaryPlacement?: 'leading' | 'trailing';
  /** C1b B1: static resolved style of the part. */
  resolvedStyle?: ResolvedStyle;
  capability: CapabilityState;
}

/** How a hide condition is handled. The formula itself stays server side. */
export type HideState =
  | { kind: 'none' }
  /** Literal True/False decided at catalog time. */
  | { kind: 'constant'; hidden: boolean; inFind: boolean }
  /** A formula the server must evaluate per record before sending this object's payload. */
  | { kind: 'formula'; inFind: boolean }
  /** A stored hide form we cannot read: the object's content is suppressed (fail closed). */
  | { kind: 'undecoded'; reason: string };

export interface ValueListDescriptor {
  id: number;
  name: string;
  source: 'custom' | 'field' | 'external' | 'unknown';
  /** Custom lists: values in stored order ("-" entries are FileMaker separators). */
  values?: string[];
  /** Field lists, decoded from raw value-list bytes (k2), not from the reader's partial model. */
  field?: {
    occurrenceId: number;
    fieldId: number;
    /** Occurrence holding secondFieldId when different from occurrenceId. */
    secondOccurrenceId?: number;
    /** Second field shown with the value; with showSecondOnly the list displays only it. */
    secondFieldId?: number;
    showSecondOnly: boolean;
    sortBy: 'first' | 'second';
    /** Only values related to the current record, from this occurrence. */
    relatedFromId?: number;
  };
  /** Raw flags byte and source for provenance (hex). */
  raw?: string;
  capability: CapabilityState;
}

export interface PortalDescriptor {
  objectId: number;
  layoutId: number;
  /** Occurrence whose records the portal shows. */
  occurrenceId: number;
  tableId?: number;
  /**
   * 'related': rows are records of `occurrenceId` related to the current record through `path`.
   * 'current-table': the portal uses the layout's own occurrence (FileMaker 17+ shows the found set; not observed).
   */
  kind: 'related' | 'current-table';
  path?: number[];
  rows: number;
  initialRow: number;
  /** Portal Setup sort: decoded entries; absent when unsorted. */
  sort?: { occurrenceId: number; fieldId: number; descending: boolean; valueListId?: number }[];
  /** Portal filter present (evaluated server side; formula not in the render model). */
  filtered: boolean;
  scrolling: boolean;
  allowDelete: boolean;
  /** True when the single-hop relationship allows creating related records through this portal. */
  allowCreate?: boolean;
  /** Object ids of the portal's row objects. */
  rowObjectIds: number[];
  capability: CapabilityState;
}

export type ObjectKind =
  | 'field' | 'text' | 'graphic' | 'line' | 'rectangle' | 'rounded-rectangle' | 'oval' | 'group'
  | 'portal' | 'button' | 'tab-control' | 'tab-panel' | 'web-viewer' | 'chart' | 'popover-button'
  | 'popover' | 'slide-control' | 'slide-panel' | 'button-bar' | 'unknown';

/** Number display format (decoded data formatting on the field object; absent = as entered). */
export interface NumberFormat {
  decimalPoint: string;
  decimals?: number;
  thousands?: string;
  /** Currency symbol, or '%' (value multiplied by 100). */
  notation?: string;
  leading?: boolean;
  outside?: boolean;
  negativeStyle?: number;
  blankIfZero?: boolean;
  boolean?: { true: string; false: string };
}

/** One merge token of a text object (`<<TO::Field>>` or `<<Field>>`), in text order. */
export interface MergeToken {
  /** The token exactly as it appears in `text`, brackets included. */
  token: string;
  /** Resolved field binding; absent for tokens that do not name a field of this file. */
  binding?: FieldBinding;
  /** Why the token cannot be filled (unknown occurrence/field, unsupported binding). */
  reason?: string;
}

/** A non-script button action the client performs itself. */
export type ButtonNavigation =
  | { kind: 'layout'; layoutId: number }
  | { kind: 'related'; occurrenceId: number; layoutId?: number; newWindow?: boolean }
  | { kind: 'new-record' }
  | { kind: 'duplicate-record' }
  | { kind: 'delete-record'; noDialog?: boolean }
  | { kind: 'go-to-record'; location: 'first' | 'last' | 'previous' | 'next' }
  | { kind: 'enter-find' }
  | { kind: 'show-all' }
  | { kind: 'omit-record' }
  | { kind: 'show-omitted' }
  | { kind: 'view-as'; view: 'form' | 'list' | 'table' | 'cycle' }
  | { kind: 'revert-record' }
  | { kind: 'commit-record' }
  | { kind: 'close-popover' };

export interface RenderObject {
  id: number;
  kind: ObjectKind;
  bounds: Bounds;
  anchors: { left: boolean; top: boolean; right: boolean; bottom: boolean };
  name?: string;
  /** Static text/label (merge fields appear as <<TO::Field>> text; see `merges`). */
  text?: string;
  /** Merge tokens in `text`; the client fills them from the record (or portal row) it draws. */
  merges?: MergeToken[];
  /** Theme style name and element reference; the client maps them through /themes. */
  style?: { name?: string; element?: number };
  /** C1b B1: static resolved style (theme + local, allowlisted). */
  resolvedStyle?: ResolvedStyle;
  binding?: FieldBinding;
  /** Field control: edit box, pop-up, drop-down, checkbox, radio, calendar. Always read-only in C1a. */
  display?: 'edit' | 'popup' | 'dropdown' | 'checkbox' | 'radio' | 'calendar';
  valueListId?: number;
  /** Decoded number format, when one is stored on the object. */
  format?: { number?: NumberFormat; date?: Record<string, unknown>; time?: Record<string, unknown> };
  /** Browse-mode entry: 'view' means the field cannot be entered (read-only in C1a either way). */
  entry?: 'view' | 'select' | 'calculation' | 'edit';
  /** Concealed edit box: the client shows a mask; the value is not sent in ordinary view payloads. */
  concealed?: true;
  portal?: PortalDescriptor;
  /** Tab control: the panel shown first. */
  defaultPanelId?: number;
  /** Tab panel: its tab label. */
  tabLabel?: string;
  hide: HideState;
  /** Number of conditional-formatting rules (evaluated server side from C1b; C1a reports unsupported). */
  conditionalRules: number;
  /** Object has script triggers (see `objectTriggers` for the full event list). */
  triggers: boolean;
  /** Configured object/field/panel script triggers (events, scriptIds, modes; parameter formulas stay server-side). */
  objectTriggers?: { event: string; scriptId?: number; modes?: ('browse' | 'find' | 'preview')[] }[];
  /** Button/script action present (Perform Script buttons execute via /scripts/run-button in C3). */
  action?: { step: string; scriptId?: number; scriptName?: string; navigation?: ButtonNavigation };
  /** Popover button: the id of its popover object. */
  popoverId?: number;
  /** Popover: a title bar shows (its title is `text`). */
  titleBar?: true;
  /** Slide control: navigation dots and swipe gestures. */
  slide?: { dots: boolean; swipe: boolean };
  /** Button bar: the segment object shown active (absent: none, or decided by a calculation not sent). */
  activeSegmentId?: number;
  /**
   * Web viewer: `url` when the address is a literal http(s) or data:text/html URL; `dynamic` when it is a calculation
   * (the server may send its evaluated address as cell `web:<objectId>`).
   */
  web?: { url?: string; dynamic: boolean; allowInteraction?: boolean };
  /** Field edit box options forwarded from FieldBehavior. */
  scrollBar?: boolean;
  selectOnEntry?: boolean;
  locked?: boolean;
  hideWhenPrinting?: boolean;
  /** Button / button-bar segment icon: image library id ([31, 5, imageId]), size in points, and placement. */
  icon?: { imageId: number; size: number; display: 'label' | 'icon' | 'left' | 'right' | 'top' | 'bottom' };
  /** Graphic object: its image library id. */
  graphicImageId?: number;
  /** Container field: how the stored image is fitted to the object. */
  containerFormat?: 'crop' | 'reduce' | 'enlarge' | 'reduce-or-enlarge';
  /** Decoded chart descriptor (client-safe only; formulas live on LayoutDesign.charts server-side). */
  chart?: { objectId: number; chartType: import('./charts.ts').ChartType; dataSource: import('./charts.ts').ChartDataSource };
  children?: RenderObject[];
  capability: CapabilityState;
}

export interface RenderModel {
  layoutId: number;
  name: string;
  occurrenceId?: number;
  tableId?: number;
  view: 'form' | 'list' | 'table';
  viewsAllowed?: ('form' | 'list' | 'table')[];
  width?: number;
  themeId?: number;
  parts: RenderPart[];
  objects: RenderObject[];
  tabOrder?: number[];
  /** Layout-level script triggers (events, scriptIds, modes; parameter formulas stay server-side). */
  layoutTriggers: { event: string; scriptId?: number; modes?: ('browse' | 'find' | 'preview')[] }[];
  portals: PortalDescriptor[];
  valueListIds: number[];
  /** C1b B1: the layout's own background/border style. */
  resolvedStyle?: ResolvedStyle;
  capability: CapabilityState;
}

export interface LayoutSummary {
  id: number;
  name: string;
  occurrenceId?: number;
  tableId?: number;
  view: 'form' | 'list' | 'table';
  themeId?: number;
  capability: CapabilityState;
}

export interface ThemeSummary {
  id: number;
  name: string;
  displayName?: string;
}

/** File-level presentation catalog (unfiltered; presentation-policy filters it per principal). */
export interface PresentationCatalog {
  layouts: LayoutSummary[];
  valueLists: ValueListDescriptor[];
  themes: ThemeSummary[];
  fileOptions?: {
    openLayoutId?: number;
    hasOnFirstWindowOpen?: boolean;
  };
}

/** Server-side formula references kept beside a render object (never serialized to clients). */
export interface ObjectFormulas {
  hide?: string;
  conditions?: string[];
  tooltip?: string;
  placeholder?: string;
  buttonLabel?: string;
  portalFilter?: string;
  /** Web viewer address calculation. */
  webUrl?: string;
}

/** C1b B3: one decoded conditional-formatting rule (server side only; its formula never leaves the server). */
export interface ConditionRule {
  /** 1-based position in FileMaker's rule list. */
  index: number;
  formula: string;
  /** The rule's ticked properties as an allowlisted overlay (layer kind 'conditional'). */
  overlay: ResolvedStyle;
}

/** Server-side layout design: the render model plus formulas by object id. */
export interface LayoutDesign {
  render: RenderModel;
  formulas: Map<number, ObjectFormulas>;
  /**
   * C1b B3: conditional rules per object, in native order, and whether every stored rule decoded (a rule whose
   * formula the reader cannot decode makes the object's formatting 'unsupported', never silently skipped).
   */
  conditions?: Map<number, { rules: ConditionRule[]; complete: boolean; stored: number }>;
  /** Server-side decoded chart specs by object id (formulas never leave the server). */
  charts?: Map<number, import('./charts.ts').ChartSpec>;
}

// ---------------------------------------------------------------------------------------------------------------
// C1b B1: bounded native styles (frozen interface for W1 route wiring and W4 UI).
//
// Native theme/object styles are converted to a typed allowlist. Nothing here is CSS text: the browser maps these
// values to its own declarations. Anything outside the allowlist (non-linear gradients, shadows, text insets, line height,
// vertical alignment, icon styling, non-normal states, unknown native property ids, unresolved provenance) is
// listed in `unsupported` with a reason, and `fidelity` is 'partial' whenever that list is non-empty. Lengths are
// FileMaker points (= CSS px at 100%).

/** sRGB color, channels 0-255, alpha 0-1 (0 = transparent). */
export interface StyleColor {
  r: number;
  g: number;
  b: number;
  alpha: number;
}

export type BorderLineStyle = 'none' | 'hidden' | 'dotted' | 'dashed' | 'solid' | 'double' | 'groove' | 'ridge' | 'inset' | 'outset';

export interface BorderSide {
  color?: StyleColor;
  /** Points. */
  width?: number;
  style?: BorderLineStyle;
}

/**
 * Allowlisted properties of one object part in the normal state. Absent = not set at this layer/after resolution.
 * Units and ranges (shared with the browser renderer; src/native/styles.ts STYLE_LIMITS): points = CSS px at 100%;
 * border width 0-50, radius 0-500, padding 0-200, StyleLength value -200..200 (pt or em), fontSize 1-400,
 * lineHeight.multiple 0.1-10 (CSS multiplier), lineHeight.points 1-400; color channels integers 0-255, alpha 0-1.
 * Out-of-range values are never emitted; they are reported unsupported, so fidelity says 'partial'.
 */
export interface TypedStyle {
  color?: StyleColor;
  backgroundColor?: StyleColor;
  /** Native font name (validated plain name) and the generic family it falls back to; no remote fonts. */
  fontFamily?: { native: string; generic: 'serif' | 'sans-serif' | 'monospace' | 'system-ui' };
  /** Points. */
  fontSize?: number;
  fontWeight?: 'normal' | 'bold';
  fontStyle?: 'normal' | 'italic';
  textAlign?: 'left' | 'center' | 'right' | 'justify';
  /** Empty array = explicitly none. */
  textDecoration?: ('underline' | 'line-through')[];
  border?: { top?: BorderSide; right?: BorderSide; bottom?: BorderSide; left?: BorderSide };
  /** Circular corner radii, points. */
  radius?: { topLeft?: number; topRight?: number; bottomRight?: number; bottomLeft?: number };
  /** Points. */
  padding?: { top?: number; right?: number; bottom?: number; left?: number };
  /**
   * B1b/C1b-4 unit contract: `multiple` is the CSS line-height multiplier of the font size (unitless; one FileMaker
   * "line" = 1.2), range 0.1-10; `points` is an absolute line height in points (= CSS px), range 1-400.
   */
  lineHeight?: { multiple: number } | { points: number };
  /** B1b: vertical placement of text in the object. */
  verticalAlign?: 'top' | 'center' | 'bottom';
  /** B1b: padding as stored, in points or em (font-size relative); `padding` above carries the point-valued sides. */
  paddingLength?: { top?: StyleLength; right?: StyleLength; bottom?: StyleLength; left?: StyleLength };
  /** B1b: inset of the text area inside the object (FileMaker `.text` margins); em is relative to the font size. */
  textInset?: { top?: StyleLength; right?: StyleLength; bottom?: StyleLength; left?: StyleLength };
  /**
   * Linear gradient fill (FileMaker `background-image: linear-gradient(...)`), typed, never CSS text. `null` =
   * `background-image: none` at this layer: it clears a gradient inherited from a lower layer (e.g. an active
   * button-bar segment over the bar's default gradient). A background color alone never clears a gradient.
   */
  backgroundGradient?: StyleGradient | null;
  /** Icon tint (FileMaker `-fm-icon-color`). */
  iconColor?: StyleColor;
  /** Icon size (FileMaker `-fm-icon-size`), non-negative. */
  iconSize?: StyleLength;
  /** Typed allowlisted box-shadow list (`null` clears inherited shadows). */
  boxShadow?: import('./styles.ts').StyleShadow[] | null;
}

export interface StyleGradientStop {
  color: StyleColor;
  /** Stop position percentage 0..100. */
  position?: number;
}

export interface StyleGradient {
  kind: 'linear';
  /** Angle in degrees (0..360, e.g. 180 = top to bottom). */
  angle: number;
  stops: StyleGradientStop[];
}

/** A length in points or in em (font-size relative). */
export interface StyleLength {
  value: number;
  unit: 'pt' | 'em';
}

/** Object parts a style can target (FileMaker CSS part selectors, vendor/fmp12-reader styles.ts STYLE_PARTS). */
export type StylePart = 'self' | 'inner_border' | 'text' | 'icon' | 'repeat_border' | 'tab' | 'tab_inner_border' | 'contents' | 'row' | 'row_alt' | 'panel' | 'panel_inner_border' | 'row_active'
  /** Button-bar segment dividers (part 29). */
  | 'divider'
  /** Synthetic: the checked/active state (state 7) of the object itself and of its icon (active segment, active tab). */
  | 'self_active' | 'icon_active'
  /** Synthetic: interactive hover (state 2), pressed (state 3), and focus (state 4) states of self and icon. */
  | 'self_hover' | 'self_pressed' | 'self_focus' | 'icon_hover' | 'icon_pressed' | 'icon_focus';

/** A property we did not convert, and why. `property` is a CSS-like name or `native:<id>` for an unknown property id. */
export interface UnsupportedStyle {
  part: StylePart | 'unknown';
  /** 'normal' unless the rule targets another state (hover, pressed, focus, checked, placeholder, ...). */
  state: string;
  property: string;
  reason: 'gradient' | 'effect' | 'text-inset' | 'line-height' | 'vertical-align' | 'icon-style' | 'non-normal-state' | 'unknown-native-property' | 'value-out-of-allowlist' | 'unresolved-provenance' | 'unknown-part' | 'border-image' | 'part-geometry';
  /** Which layer it came from (see StyleLayer). */
  layer: StyleLayerKind;
}

export type StyleLayerKind = 'theme-element-default' | 'theme-contextual' | 'theme-named-style' | 'local' | 'conditional';

/** One contributing layer, lowest precedence first in ResolvedStyle.layers. */
export interface StyleLayer {
  kind: StyleLayerKind;
  /** Theme element id (theme defaults/contextual/named), or path for contextual rules (outermost first). */
  element?: number;
  path?: number[];
  /** Named style: its stored name and FileMaker display name. */
  name?: string;
  displayName?: string;
}

/**
 * The style of one layout object, part or the layout itself, after applying layers in decoded precedence:
 * theme element default < theme contextual (part element containing the object) < theme named style < local.
 */
export interface ResolvedStyle {
  themeId?: number;
  element?: number;
  /** Final allowlisted values per object part (normal state). */
  parts: Partial<Record<StylePart, TypedStyle>>;
  layers: StyleLayer[];
  /** Only properties that change normal-state rendering and are not converted. Empty => fidelity 'complete'. */
  unsupported: UnsupportedStyle[];
  /**
   * B1b: native properties met but provably without effect on normal-state rendering (hover/pressed/focus rules,
   * FileMaker's border-box/absolute sub-part model, zero offsets, "no border image", current-row switches), counted
   * by property and reason for transparency. They never make fidelity 'partial'.
   */
  ignored?: { property: string; reason: 'non-normal-state' | 'rendering-model' | 'zero-offset' | 'no-border-image' | 'state-only-switch' | 'full-size' | 'no-css-counterpart'; count: number }[];
  fidelity: 'complete' | 'partial';
}

/** GET /themes/{themeId}: only themes referenced by layouts the principal may view. */
export interface ThemePresentation {
  themeId: number;
  /** FileMaker display name and internal name (e.g. com.filemaker.theme.river). */
  name: string;
  internalName?: string;
  /** Element defaults (e.g. 61 edit_box, 70 text_box, 34 body). */
  elements: { element: number; elementName?: string; style: ResolvedStyle }[];
  /** Named styles of the theme that accessible layouts use. */
  namedStyles: { name: string; displayName?: string; element?: number; style: ResolvedStyle }[];
  /** Contextual selectors (e.g. text box inside a header). */
  contextual: { path: number[]; style: ResolvedStyle }[];
  /**
   * Native property ids outside the vendor decoder met while decoding this theme, with counts and the B1b
   * classification (docs/client-c1b-compatibility.md §6): the FileMaker CSS property each corresponds to (from the
   * XML export, when established) and whether it is decoded, ignored or unsupported.
   */
  unknownProperties: { propertyId: number; count: number; cssProperty?: string; classification?: 'decoded' | 'ignored' | 'unsupported' | 'unknown' }[];
  fidelity: 'complete' | 'partial';
}

/**
 * Per-record evaluated presentation of one object (B3 fills style overlays; B1 sends only visibility and the
 * static formatting status). Bound to generation, view revision, record, occurrence and repetition by the response
 * that carries it.
 */
export interface ObjectPresentation {
  objectId: number;
  /** 1-based repetition when the object shows several. */
  repetition?: number;
  /** Final style after conditional overlays (absent = the render model's static resolvedStyle applies). */
  style?: ResolvedStyle;
  /**
   * 'static' = no conditional rules; 'applied' = rules evaluated and merged; 'unsupported' = rules exist but are
   * not evaluated (declared fallback: static style); 'error' = a rule failed (declared fallback: static style).
   */
  formattingStatus: { status: 'static' | 'applied' | 'unsupported' | 'error'; reason?: string };
  /** 'hidden' = hide condition true; 'suppressed' = hide condition could not be decided (payload withheld). */
  visibility: 'visible' | 'hidden' | 'suppressed';
}
