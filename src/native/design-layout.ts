// Lossless native layout protobuf blob 7 patcher (`upsert_layout_object`, `update_layout_object`, `delete_layout_object`).
//
// Supports both inline segment 7 (`[4, 5, L]` segment 7, <= 3800B) and FileMaker's multi-segment
// blob 7 (`[4, 5, L, 7]` kv[0] length + 1000-byte parts 1..N) while preserving all untouched protobuf
// wire bytes, parts, theme/style references, portals, groups, and tab order.
//
// Object kinds written (type codes and messages as vendor/fmp12-reader/src/layouts.ts reads them):
//   field 1 (msg 8), text 2 (msg 7, companion k1 / long child 1), line 4, rectangle 5, rounded 6, oval 7 (msg 9),
//   portal 9 (msg 15, k10 sort, child 37 filter), button 10 (msg 16), tab control 11 (msg 13) + panels 12 (msg 14),
//   web viewer 13 (msg 11 WEBV, child [128,5] URL), popover button 14 (msg 17) + popover 15 (msg 18, child 2 title),
//   slide control 16 (msg 19) + panels 17, button bar 18 (msg 21) + segment buttons 10.
// Companion child keys follow the raw bytes FileMaker writes (checked on Flicks/Charts): 141 hide = 0x8d,
// 138 conditional formats = 0x8a with conditions at 2-byte slots 00 00.., 48 triggers = 0x30 with trigger
// nodes at slot 00 <event> and parameter 0x31, button parameter at [0x11, 00 00, 5], web viewer URL at [00 00, 5].
// Every calculation child is written with buildCalcNodeEdits (kv / segment / long child parts), so long
// formulas behave the same through mutateCatalog (puts before deletes).

import { Node } from '../../vendor/fmp12-reader/src/index.ts';
import { pbParse, Pb } from '../../vendor/fmp12-reader/src/proto.ts';
import { STYLE_ELEMENTS } from '../../vendor/fmp12-reader/src/styles.ts';
import { WEB_VIEWER_DEFAULTS, webViewerFlags, webViewerOptions } from '../../vendor/fmp12-reader/src/layouts.ts';
import { pathValue } from '../../vendor/fmp12-reader/src/chunks.ts';
import { catalogCollationWeights, encodeToSeg, type CatalogEdit } from './catalog-chunks.ts';
import {
  CalcCompileError,
  buildCalcContextFromPlanning,
  buildCalcNodeEdits,
  calcStorageStateOf,
  compileCalcFormula,
  type CalcStorageState,
  type CompiledCalc,
} from './design-calc.ts';
import {
  randomUuid16,
  readNode,
  registerDesignExtension,
  u32be,
  type DesignExtensionOperation,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import { emitTextOrLong } from './design-schema-ext.ts';
import { decodeSerialKey, encodeSerialKey, encodeText, MAX_INLINE_VALUE } from './encode.ts';
import { encPathInt } from './split.ts';

/** Real FileMaker encodes Perform Script button parameter slot 128 as 2-byte [0x00, 0x00]. */
const BUTTON_PARAM_SLOT_128 = Buffer.from([0x00, 0x00]);
const BLOB7_CHUNK_SIZE = 1000;
const THEME_CHUNK_SIZE = 1000;
const CONTAINER_OBJECT_TYPES = new Set([8, 9, 11, 12, 14, 15, 16, 17, 18]);
/** Objects that hold children directly in their field 6 list (tab/slide controls hold panels, popover buttons a popover). */
const CHILD_PARENT_TYPES = new Set([8, 9, 12, 15, 17]);
const TO_BASE = 0x104000;
const MAX_NEST = 128;

const P = (...n: number[]): Buffer => Buffer.of(...n);
/** 2-byte "slot" child key FileMaker writes for 128..383 under trigger, conditional-format and button nodes. */
export const slotKey = (n: number): Buffer => Buffer.of((n - 128) >> 8, (n - 128) & 0xff);
const KEY_HIDE = P(0x8d);
const KEY_COND = P(0x8a);
const KEY_TRIGGERS = P(0x30);
const KEY_TRIGGER_PARAM = P(0x31);
const KEY_LABEL = P(0x02);
const KEY_TOOLTIP = P(0x03);
const KEY_PLACEHOLDER = P(0x06);
const KEY_PORTAL_FILTER = P(0x25);
const KEY_BUTTON = P(0x11);
const KEY_TAB_ORDER = P(0x15);

// ---------------------------------------------------------------------------------------------------------------
// Protobuf wire helpers
// ---------------------------------------------------------------------------------------------------------------

export interface RawPbField {
  readonly field: number;
  readonly wire: number;
  readonly start: number;
  readonly end: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly varint?: number;
  readonly raw: Buffer;
}

function readVarintAt(buf: Uint8Array, pos: number): [number, number] {
  let val = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    val += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [val, pos];
    shift += 7;
    if (shift > 63) throw new Error('protobuf varint overflow');
  }
  throw new Error('truncated protobuf varint');
}

export function slicePbFields(buf: Buffer): RawPbField[] {
  const out: RawPbField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const [tag, p1] = readVarintAt(buf, pos);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      const [v, p2] = readVarintAt(buf, p1);
      out.push({ field, wire, start, end: p2, valueStart: p1, valueEnd: p2, varint: v, raw: buf.subarray(start, p2) });
      pos = p2;
    } else if (wire === 1) {
      if (p1 + 8 > buf.length) throw new Error('truncated protobuf fixed64');
      out.push({ field, wire, start, end: p1 + 8, valueStart: p1, valueEnd: p1 + 8, raw: buf.subarray(start, p1 + 8) });
      pos = p1 + 8;
    } else if (wire === 2) {
      const [len, p2] = readVarintAt(buf, p1);
      if (p2 + len > buf.length) throw new Error('truncated protobuf bytes');
      out.push({ field, wire, start, end: p2 + len, valueStart: p2, valueEnd: p2 + len, raw: buf.subarray(start, p2 + len) });
      pos = p2 + len;
    } else if (wire === 5) {
      if (p1 + 4 > buf.length) throw new Error('truncated protobuf fixed32');
      out.push({ field, wire, start, end: p1 + 4, valueStart: p1, valueEnd: p1 + 4, raw: buf.subarray(start, p1 + 4) });
      pos = p1 + 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return out;
}

/** Losslessly replaces the first occurrence of `fieldNum` (or appends it if absent) in a protobuf message. */
export function replacePbField(msg: Buffer, fieldNum: number, replacementRecord: Buffer): Buffer {
  const fields = slicePbFields(msg);
  let replaced = false;
  const parts: Buffer[] = [];
  for (const f of fields) {
    if (!replaced && f.field === fieldNum) {
      parts.push(replacementRecord);
      replaced = true;
    } else {
      parts.push(f.raw);
    }
  }
  if (!replaced) parts.push(replacementRecord);
  return Buffer.concat(parts);
}

/**
 * Replaces every record of `fieldNum` with `records` (placed where the first old record was, or before the first
 * field numbered above `fieldNum`, or at the end), keeping every other record's bytes.
 */
export function setPbFieldRecords(msg: Buffer, fieldNum: number, records: readonly Buffer[]): Buffer {
  const fields = slicePbFields(msg);
  const parts: Buffer[] = [];
  let placed = false;
  for (const f of fields) {
    if (f.field === fieldNum) {
      if (!placed) parts.push(...records);
      placed = true;
      continue;
    }
    if (!placed && f.field > fieldNum) {
      parts.push(...records);
      placed = true;
    }
    parts.push(f.raw);
  }
  if (!placed) parts.push(...records);
  return Buffer.concat(parts);
}

export function encodeVarint(value: number): Buffer {
  let n = BigInt(Math.trunc(value));
  if (n < 0n) n = (1n << 64n) + n;
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Buffer.from(out);
}

export function pbVarint(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(field * 8 + 0), encodeVarint(value)]);
}

export function pbDouble(field: number, value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(value, 0);
  return Buffer.concat([encodeVarint(field * 8 + 1), b]);
}

export function pbFloat(field: number, value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeFloatLE(value, 0);
  return Buffer.concat([encodeVarint(field * 8 + 5), b]);
}

export function pbBytes(field: number, value: Uint8Array): Buffer {
  return Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(value.length), value]);
}

function encodeBounds(bounds: { top: number; left: number; bottom: number; right: number }): Buffer {
  return Buffer.concat([
    pbDouble(1, bounds.top),
    pbDouble(2, bounds.left),
    pbDouble(3, bounds.bottom),
    pbDouble(4, bounds.right),
  ]);
}

/** Length-prefixed id: [len][path-int bytes]. */
export function lpId(id: number): Buffer {
  const b = encPathInt(id);
  return Buffer.concat([P(b.length), b]);
}

/** Tagged id: [len+1][len][path-int bytes] (trigger script ids, tab order stops, part object lists). */
export function taggedId(id: number): Buffer {
  const b = encPathInt(id);
  return Buffer.concat([P(b.length + 1, b.length), b]);
}

/** Sets or clears bit `n` of a non-negative integer without 32-bit truncation. */
export function withBit(flags: number, n: number, on: boolean): number {
  const has = Math.floor(flags / 2 ** n) % 2 === 1;
  if (on && !has) return flags + 2 ** n;
  if (!on && has) return flags - 2 ** n;
  return flags;
}

const hexOf = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const pathKey = (path: readonly Buffer[]): string => path.map((s) => s.toString('hex')).join('/');

// ---------------------------------------------------------------------------------------------------------------
// CSS -> FileMaker style property encoder (inverse of declare() in vendor/fmp12-reader/src/styles.ts)
// ---------------------------------------------------------------------------------------------------------------

const SIDES = ['top', 'right', 'bottom', 'left'];
const CORNERS = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
const BORDER_STYLE_CODES: Record<string, number> = {
  none: 1, hidden: 2, dotted: 3, dashed: 4, solid: 5, double: 6, groove: 7, ridge: 8, inset: 9, outset: 10,
};
const TEXT_ALIGN_CODES: Record<string, number> = { left: 1, center: 2, right: 3, justify: 4 };
const VERTICAL_ALIGN_CODES: Record<string, number> = { 'flex-start': 0, top: 0, center: 1, middle: 1, 'flex-end': 2, bottom: 2 };
const NAMED_COLORS: Record<string, [number, number, number, number]> = {
  transparent: [0, 0, 0, 0], black: [0, 0, 0, 1], white: [255, 255, 255, 1], red: [255, 0, 0, 1], green: [0, 128, 0, 1],
  blue: [0, 0, 255, 1], gray: [128, 128, 128, 1], grey: [128, 128, 128, 1], yellow: [255, 255, 0, 1], orange: [255, 165, 0, 1],
  silver: [192, 192, 192, 1], navy: [0, 0, 128, 1], purple: [128, 0, 128, 1], lime: [0, 255, 0, 1],
};

export class CssEncodeError extends Error {}

/** CSS color -> [r, g, b, a] with r/g/b 0..255 and a 0..1. */
export function parseCssColor(value: string): [number, number, number, number] {
  const v = value.trim().toLowerCase();
  if (NAMED_COLORS[v]) return NAMED_COLORS[v];
  let m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v);
  if (m) {
    let h = m[1];
    if (h.length <= 4) h = [...h].map((c) => c + c).join('');
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
  }
  m = /^rgba?\(\s*([^)]*)\)$/.exec(v);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length === 3 || parts.length === 4) {
      const ch = parts.slice(0, 3).map((p) => (p.endsWith('%') ? (parseFloat(p) * 255) / 100 : parseFloat(p)));
      const a = parts.length === 4 ? (parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3])) : 1;
      if ([...ch, a].every((x) => Number.isFinite(x))) {
        return [Math.max(0, Math.min(255, ch[0])), Math.max(0, Math.min(255, ch[1])), Math.max(0, Math.min(255, ch[2])), Math.max(0, Math.min(1, a))];
      }
    }
  }
  throw new CssEncodeError(`unsupported CSS color "${value}"`);
}

function colorMsg(value: string): Buffer {
  const [r, g, b, a] = parseCssColor(value);
  return Buffer.concat([pbFloat(1, r / 255), pbFloat(2, g / 255), pbFloat(3, b / 255), pbFloat(4, a)]);
}

/** A length message { 1: double value, 2: unit (1 %, 6 px, 7 em, 9 lines), 3: 0 }. */
function lengthMsg(value: string, lines = false): Buffer {
  const m = /^(-?\d*\.?\d+)\s*(px|pt|%|em)?$/.exec(value.trim().toLowerCase());
  if (!m) throw new CssEncodeError(`unsupported CSS length "${value}"`);
  let num = parseFloat(m[1]);
  let unit = 6;
  if (m[2] === '%') unit = 1;
  else if (m[2] === 'em') unit = 7;
  else if (!m[2] && lines) {
    unit = 9;
    num = num / 1.2; // styles.ts reads unit 9 as value * 1.2
  }
  return Buffer.concat([pbDouble(1, num), pbVarint(2, unit), pbVarint(3, 0)]);
}

function propRecord(id: number, payload: Buffer): Buffer {
  return Buffer.concat([pbVarint(1, id), payload]);
}

export type FontLookup = (family: string) => number | undefined;

/**
 * CSS declarations -> property id -> encoded property message (null: remove the property). Unknown properties are
 * refused with CssEncodeError. An empty value removes the property.
 */
export function cssToStyleProps(css: Record<string, string>, fontLookup?: FontLookup): Map<number, Buffer | null> {
  const out = new Map<number, Buffer | null>();
  if (!css || typeof css !== 'object') throw new CssEncodeError('css must be an object of property: value strings');
  const set = (id: number, value: string, enc: (v: string) => Buffer) => {
    out.set(id, value === '' ? null : propRecord(id, enc(value)));
  };
  const color = (v: string) => pbBytes(5, colorMsg(v));
  const len = (v: string) => pbBytes(6, lengthMsg(v));
  const enumOf = (codes: Record<string, number>, what: string) => (v: string) => {
    const c = codes[v.toLowerCase()];
    if (c === undefined) throw new CssEncodeError(`unsupported ${what} "${v}"`);
    return pbVarint(3, c);
  };
  const radius = (v: string) => {
    const parts = v.split(/\s+/).filter(Boolean);
    if (parts.length < 1 || parts.length > 2) throw new CssEncodeError(`unsupported border radius "${v}"`);
    return pbBytes(13, Buffer.concat([pbBytes(1, lengthMsg(parts[0])), pbBytes(2, lengthMsg(parts[1] ?? parts[0]))]));
  };
  for (const [rawKey, rawValue] of Object.entries(css)) {
    if (typeof rawValue !== 'string') throw new CssEncodeError(`css value for "${rawKey}" must be a string`);
    const k = rawKey.trim().toLowerCase();
    const v = rawValue.trim();
    let mm: RegExpExecArray | null;
    if (k === 'background-color' || k === 'background') set(7, v, color);
    else if (k === 'color') set(70, v, color);
    else if ((mm = /^border-(top|right|bottom|left)-color$/.exec(k))) set(20 + SIDES.indexOf(mm[1]), v, color);
    else if (k === 'border-color') for (let i = 0; i < 4; i++) set(20 + i, v, color);
    else if ((mm = /^border-(top|right|bottom|left)-style$/.exec(k))) set(24 + SIDES.indexOf(mm[1]), v, enumOf(BORDER_STYLE_CODES, 'border style'));
    else if (k === 'border-style') for (let i = 0; i < 4; i++) set(24 + i, v, enumOf(BORDER_STYLE_CODES, 'border style'));
    else if ((mm = /^border-(top|right|bottom|left)-width$/.exec(k))) set(28 + SIDES.indexOf(mm[1]), v, len);
    else if (k === 'border-width') for (let i = 0; i < 4; i++) set(28 + i, v, len);
    else if ((mm = /^border-(top-left|top-right|bottom-right|bottom-left)-radius$/.exec(k))) set(32 + CORNERS.indexOf(mm[1]), v, radius);
    else if (k === 'border-radius') for (let i = 0; i < 4; i++) set(32 + i, v, radius);
    else if (k === 'font-family') {
      set(64, v, (val) => {
        const fam = val.split(',')[0].trim().replace(/^["']|["']$/g, '');
        const id = fontLookup?.(fam);
        if (id === undefined || id < 128) throw new CssEncodeError(`font "${fam}" is not in the file's font table`);
        return pbVarint(3, id - 128);
      });
    } else if (k === 'font-weight') set(65, v, (val) => pbVarint(3, val === 'bold' || val === 'bolder' || Number(val) >= 600 ? 2 : 1));
    else if (k === 'font-style') set(67, v, (val) => pbVarint(3, val === 'italic' || val === 'oblique' ? 2 : 1));
    else if (k === 'text-decoration-line' || k === 'text-decoration') {
      const words = new Set(v.toLowerCase().split(/\s+/));
      if (v === '') {
        out.set(504, null);
        out.set(505, null);
      } else {
        out.set(505, propRecord(505, pbVarint(3, words.has('underline') ? 1 : 0)));
        out.set(504, propRecord(504, pbVarint(3, words.has('line-through') ? 1 : 0)));
      }
    } else if (k === 'font-size') set(69, v, len);
    else if (k === 'line-height') set(72, v, (val) => pbBytes(6, lengthMsg(val, true)));
    else if (k === 'text-align') set(74, v, enumOf(TEXT_ALIGN_CODES, 'text-align'));
    else if ((mm = /^padding-(top|right|bottom|left)$/.exec(k))) set(101 + SIDES.indexOf(mm[1]), v, len);
    else if (k === 'padding') for (let i = 0; i < 4; i++) set(101 + i, v, len);
    else if ((mm = /^margin-(top|right|bottom|left)$/.exec(k))) set(105 + SIDES.indexOf(mm[1]), v, len);
    else if (k === 'margin') for (let i = 0; i < 4; i++) set(105 + i, v, len);
    else if (k === '--fm-icon-color') set(514, v, color);
    else if (k === '--fm-vertical-align' || k === 'vertical-align') set(611, v, enumOf(VERTICAL_ALIGN_CODES, 'vertical alignment'));
    else if (k === '--fm-icon-size') set(621, v, len);
    else throw new CssEncodeError(`unsupported CSS property "${rawKey}"`);
  }
  return out;
}

function propsOfRule(rule: Buffer): { id: number | undefined; raw: Buffer }[] {
  const out: { id: number | undefined; raw: Buffer }[] = [];
  for (const f of slicePbFields(rule)) {
    if (f.field !== 3 || f.wire !== 2) continue;
    const props = rule.subarray(f.valueStart, f.valueEnd);
    for (const p of slicePbFields(Buffer.from(props))) {
      if (p.field !== 1 || p.wire !== 2) continue;
      const inner = Buffer.from(props.subarray(p.valueStart, p.valueEnd));
      out.push({ id: Pb.parse(inner)?.num(1), raw: Buffer.from(p.raw) });
    }
  }
  return out;
}

/**
 * Merges properties into the rule for (part, state) of a Rules message ({ repeated Rule 1 { 1 part; 2 state; 3 Props } }),
 * keeping every other rule's bytes and every untouched property of the target rule.
 */
export function mergeStyleRules(rules: Buffer | undefined, part: number, state: number, props: Map<number, Buffer | null>): Buffer {
  const recs = rules && rules.length ? slicePbFields(rules) : [];
  const out: Buffer[] = [];
  let found = false;
  const additions = [...props.values()].filter((v): v is Buffer => v !== null).map((v) => pbBytes(1, v));
  for (const r of recs) {
    if (!found && r.field === 1 && r.wire === 2) {
      const rule = Buffer.from(rules!.subarray(r.valueStart, r.valueEnd));
      const rf = slicePbFields(rule);
      const rp = rf.find((x) => x.field === 1 && x.wire === 0)?.varint ?? 1;
      const rs = rf.find((x) => x.field === 2 && x.wire === 0)?.varint ?? 1;
      if (rp === part && rs === state) {
        found = true;
        const kept = propsOfRule(rule).filter((p) => p.id === undefined || !props.has(p.id)).map((p) => p.raw);
        const propsRecord = pbBytes(3, Buffer.concat([...kept, ...additions]));
        const ruleParts: Buffer[] = [];
        let placed = false;
        for (const x of rf) {
          if (x.field === 3) {
            if (!placed) ruleParts.push(propsRecord);
            placed = true;
            continue;
          }
          ruleParts.push(x.raw);
        }
        if (!placed) ruleParts.push(propsRecord);
        out.push(pbBytes(1, Buffer.concat(ruleParts)));
        continue;
      }
    }
    out.push(r.raw);
  }
  if (!found && additions.length) {
    out.push(pbBytes(1, Buffer.concat([pbVarint(1, part), pbVarint(2, state), pbBytes(3, Buffer.concat(additions))])));
  }
  return Buffer.concat(out);
}

/** Font table lookup (25.5.[128+n] key 16 = family name) for font-family. */
export function fontLookupFor(ctx: DesignPlanningContext): FontLookup {
  let table: Map<string, number> | undefined;
  return (family) => {
    if (!table) {
      table = new Map();
      try {
        for (const [id, f] of readNode(ctx.db, 25, 5)?.numbered() ?? []) {
          const name = f.text(16);
          if (name) table.set(name.toLowerCase(), id);
        }
      } catch {
        // no font table
      }
    }
    return table.get(family.toLowerCase());
  };
}

/** Theme element id from a number or a STYLE_ELEMENTS name ("edit_box", "button", ...). */
export function resolveStyleElement(element: string | number): number | undefined {
  if (typeof element === 'number') return Number.isInteger(element) && element > 0 ? element : undefined;
  const want = String(element).trim().toLowerCase().replace(/[-\s]/g, '_');
  for (const [id, name] of Object.entries(STYLE_ELEMENTS)) if (name === want) return Number(id);
  return /^\d+$/.test(want) ? Number(want) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Planned layouts (shared with design-layout-ext.ts): layouts created, duplicated, re-based or deleted in this batch
// ---------------------------------------------------------------------------------------------------------------

export interface PlannedLayout {
  /** Tree node standing for [4, 5, L] (a synthetic node for layouts created in this batch). */
  node?: Node;
  occurrenceId?: number;
  themeId?: number;
  deleted?: boolean;
  created?: boolean;
  /** `node` was built by this batch (not a tree node shared with another layout). */
  synthetic?: boolean;
}

const LAYOUT_REGISTRY = new WeakMap<DesignPlanningContext, Map<number, PlannedLayout>>();
const LAYOUT_NODE_CACHE = new WeakMap<DesignPlanningContext, Map<number, Node | undefined>>();

export function layoutRegistry(ctx: DesignPlanningContext): Map<number, PlannedLayout> {
  let m = LAYOUT_REGISTRY.get(ctx);
  if (!m) LAYOUT_REGISTRY.set(ctx, (m = new Map()));
  return m;
}

/** A value stored inline as segment or kv `key`, or as a long value in child `key`. */
export function nodeBlob(n: Node | undefined, key: number): Uint8Array | undefined {
  return n?.segments.get(key) ?? n?.kv.get(key) ?? n?.child(key)?.longBytes();
}

/** [4, 5, L] as planned: synthetic for layouts created in this batch, undefined once deleted. */
export function layoutNodeOf(ctx: DesignPlanningContext, layoutId: number): Node | undefined {
  const planned = layoutRegistry(ctx).get(layoutId);
  if (planned?.deleted) return undefined;
  if (planned?.node) return planned.node;
  let cache = LAYOUT_NODE_CACHE.get(ctx);
  if (!cache) LAYOUT_NODE_CACHE.set(ctx, (cache = new Map()));
  if (!cache.has(layoutId)) cache.set(layoutId, readNode(ctx.db, 4, 5, layoutId));
  return cache.get(layoutId);
}

export interface LayoutInfo {
  readonly id: number;
  readonly occurrenceId?: number;
  readonly themeId?: number;
}

export function lpFirstId(b: Uint8Array | undefined): number | undefined {
  if (!b || b.length < 2 || b[0] === 0 || b[0] + 1 > b.length) return undefined;
  return pathValue(b.subarray(1, 1 + b[0]));
}

/** Layout summary as planned: catalog entry, settings field 2 of the node, or this batch's planned state. */
export function layoutInfoOf(ctx: DesignPlanningContext, layoutId: number): LayoutInfo | undefined {
  const planned = layoutRegistry(ctx).get(layoutId);
  if (planned?.deleted) return undefined;
  const node = layoutNodeOf(ctx, layoutId);
  const summary = ctx.snapshot.presentation().catalog().layouts.find((l) => l.id === layoutId);
  if (!summary && !node) return undefined;
  let occurrenceId = planned?.occurrenceId ?? summary?.occurrenceId;
  if (occurrenceId === undefined) {
    const to = Pb.parse(nodeBlob(node, 2))?.num(2);
    if (to !== undefined && to > TO_BASE) occurrenceId = to - TO_BASE;
  }
  const themeId = planned?.themeId ?? lpFirstId(node?.kv.get(11)) ?? summary?.themeId;
  return { id: layoutId, ...(occurrenceId !== undefined ? { occurrenceId } : {}), ...(themeId !== undefined ? { themeId } : {}) };
}

function requireLayout(ctx: DesignPlanningContext, layoutId: number): { info: LayoutInfo; node: Node } {
  const info = layoutInfoOf(ctx, layoutId);
  if (!info) ctx.fail('validation-error', 'unknown-layout', `layout ${layoutId} does not exist`);
  const node = layoutNodeOf(ctx, layoutId);
  if (!node) ctx.fail('validation-error', 'layout-node-missing', `native layout node [4,5,${layoutId}] not found`);
  return { info, node };
}

// ---------------------------------------------------------------------------------------------------------------
// Blob 7 state
// ---------------------------------------------------------------------------------------------------------------

export interface LayoutBlobState {
  blob: Buffer;
  mode: 'inline' | 'chunked';
  /** Inline storage kind: segment 7 (FileMaker's usual form), kv 7, or none yet (empty layout). */
  inlineKind: 'segment' | 'kv' | 'none';
  parts: Map<number, { kind: 'kv' | 'segment'; data: Buffer }>;
  modCount: number;
  maxObjId: number;
  /** Tracks each object's latest planned name within the current transaction (undefined = unnamed). */
  objectNames: Map<number, string | undefined>;
  /** Planned Set Tab Order stops ([4, 5, L, 21]) and the kv keys present, once read. */
  tabOrder?: { ids: number[]; keys: Set<number> };
}

function getCurrentObjectName(state: LayoutBlobState, layNode: Node, objectId: number): string | undefined {
  if (state.objectNames.has(objectId)) return state.objectNames.get(objectId);
  return layNode.child(5)?.child(objectId)?.text(16);
}

const LAYOUT_BLOB_STATES = new WeakMap<DesignPlanningContext, Map<number, LayoutBlobState>>();

export function getLayoutBlobState(ctx: DesignPlanningContext, layoutId: number, layNode: Node): LayoutBlobState {
  let byLayout = LAYOUT_BLOB_STATES.get(ctx);
  if (!byLayout) {
    byLayout = new Map();
    LAYOUT_BLOB_STATES.set(ctx, byLayout);
  }
  const cached = byLayout.get(layoutId);
  if (cached) return cached;

  let mode: 'inline' | 'chunked';
  let inlineKind: LayoutBlobState['inlineKind'] = 'none';
  let blob: Buffer;
  const parts = new Map<number, { kind: 'kv' | 'segment'; data: Buffer }>();

  const inlineSeg7 = layNode.segments.get(7);
  const inlineKv7 = layNode.kv.get(7);
  const child7 = layNode.child(7);
  if (inlineSeg7) {
    mode = 'inline';
    inlineKind = 'segment';
    blob = Buffer.from(inlineSeg7);
  } else if (inlineKv7) {
    mode = 'inline';
    inlineKind = 'kv';
    blob = Buffer.from(inlineKv7);
  } else if (child7) {
    mode = 'chunked';
    const assembled: Buffer[] = [];
    for (let idx = 1; ; idx++) {
      const seg = child7.segments.get(idx);
      const kv = seg ? undefined : child7.kv.get(idx);
      const chunk = seg ?? kv;
      if (!chunk) break;
      const buf = Buffer.from(chunk);
      parts.set(idx, { kind: seg ? 'segment' : 'kv', data: buf });
      assembled.push(buf);
    }
    if (assembled.length === 0) {
      ctx.fail('unsupported', 'unsupported-layout-blob-envelope', `layout ${layoutId} blob 7 child node has no numbered parts`);
    }
    blob = Buffer.concat(assembled);
    const k0 = child7.kv.get(0);
    if (k0 && k0.length === 4 && Buffer.from(k0).readUInt32BE(0) !== blob.length) {
      ctx.fail('unsupported', 'invalid-layout-blob7', `layout ${layoutId} chunked blob 7 length mismatch (${blob.length} vs ${Buffer.from(k0).readUInt32BE(0)})`);
    }
  } else {
    // A layout without objects (new layouts, folders) has no blob 7 yet; the first object writes segment 7.
    mode = 'inline';
    blob = Buffer.alloc(0);
  }

  const parsedBlob = pbParse(blob);
  if (!parsedBlob) {
    ctx.fail('unsupported', 'invalid-layout-blob7', `layout ${layoutId} blob 7 failed protobuf parse`);
  }

  let maxObjId = 0;
  const objTreeK0 = layNode.child(5)?.kv.get(0);
  if (objTreeK0) {
    try {
      maxObjId = Math.max(maxObjId, decodeSerialKey(objTreeK0));
    } catch {
      // non-serial k0: fall back to the object ids
    }
  }
  for (const id of layNode.child(5)?.numbered().map(([k]) => k) ?? []) maxObjId = Math.max(maxObjId, id);
  for (const f of parsedBlob) {
    if (f.n === 2 && f.wire === 2) {
      const idVal = Pb.parse(f.value as Uint8Array)?.num(2);
      if (idVal !== undefined) maxObjId = Math.max(maxObjId, idVal);
    }
  }
  let modCount = 1;
  try {
    modCount = layNode.kv.get(252) ? decodeSerialKey(layNode.kv.get(252)!) : 1;
  } catch {
    modCount = 1;
  }

  const state: LayoutBlobState = { blob, mode, inlineKind, parts, modCount, maxObjId, objectNames: new Map() };
  byLayout.set(layoutId, state);
  return state;
}

/** Writes the changed blob 7 (inline or chunked, part by part) and bumps the layout's mod count / modifier. */
export function emitLayoutBlobEdits(
  ctx: DesignPlanningContext,
  L: Buffer,
  state: LayoutBlobState,
  newBlob: Buffer,
  blobChanged: boolean,
): void {
  const layPath = [P(4), P(5), L];
  if (blobChanged) {
    if (!pbParse(newBlob)) {
      ctx.fail('validation-error', 'layout-blob7-corrupt', 'patched layout blob 7 failed protobuf verification');
    }
    if (state.mode === 'inline' && state.inlineKind === 'none') {
      // Remove any pre-existing bare/data slot-7 marker (00 07) so writing segment 7
      // or promoting to chunked blob 7 never leaves a duplicate slot key 7 in the node.
      ctx.edits.push({ op: 'delete', path: layPath, key: { kind: 'data', matchData: P(7) } });
    }
    let promoted = false;
    if (state.mode === 'inline' && newBlob.length > 3800) {
      if (state.inlineKind === 'kv') {
        ctx.edits.push({ op: 'delete', path: layPath, key: { kind: 'kv', key: 7 } });
      } else if (state.inlineKind === 'segment') {
        ctx.edits.push({ op: 'delete', path: layPath, key: { kind: 'segment', index: 7 } });
      }
      state.mode = 'chunked';
      state.parts.clear();
      promoted = true;
    }
    if (state.mode === 'inline') {
      if (state.inlineKind === 'kv' && newBlob.length <= MAX_INLINE_VALUE) {
        ctx.edits.push({ op: 'put', path: layPath, key: { kind: 'kv', key: 7 }, data: newBlob });
      } else {
        if (state.inlineKind === 'kv') ctx.edits.push({ op: 'delete', path: layPath, key: { kind: 'kv', key: 7 } });
        ctx.edits.push({ op: 'put', path: layPath, key: { kind: 'segment', index: 7 }, data: newBlob });
        state.inlineKind = 'segment';
      }
    } else {
      const newCount = Math.ceil(newBlob.length / BLOB7_CHUNK_SIZE);
      if (newCount === 0 || newCount > 255) {
        ctx.fail('unsupported', 'layout-blob7-too-large', `chunked layout blob 7 part count (${newCount}) out of supported 1..255 range`);
      }
      const blob7Path = [P(4), P(5), L, P(7)];
      for (let idx = 1; idx <= newCount; idx++) {
        const slice = Buffer.from(newBlob.subarray((idx - 1) * BLOB7_CHUNK_SIZE, idx * BLOB7_CHUNK_SIZE));
        const newKind: 'kv' | 'segment' = slice.length <= 255 ? 'kv' : 'segment';
        const prev = state.parts.get(idx);
        if (prev && prev.kind === newKind && prev.data.equals(slice)) continue;
        if (prev && prev.kind !== newKind) {
          ctx.edits.push({
            op: 'delete',
            path: blob7Path,
            key: prev.kind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx },
          });
        }
        ctx.edits.push({
          op: 'put',
          path: blob7Path,
          key: newKind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx },
          data: slice,
        });
        state.parts.set(idx, { kind: newKind, data: slice });
      }
      for (const idx of [...state.parts.keys()].sort((a, b) => a - b)) {
        if (idx > newCount) {
          const prev = state.parts.get(idx)!;
          ctx.edits.push({
            op: 'delete',
            path: blob7Path,
            key: prev.kind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx },
          });
          state.parts.delete(idx);
        }
      }
      if (promoted || newBlob.length !== state.blob.length) {
        ctx.edits.push({ op: 'put', path: blob7Path, key: { kind: 'kv', key: 0 }, data: u32be(newBlob.length) });
      }
    }
    state.blob = newBlob;
  }

  state.modCount += 1;
  ctx.edits.push(
    { op: 'put', path: layPath, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(state.modCount) },
    { op: 'put', path: layPath, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
    { op: 'put', path: layPath, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Theme style sheet state (6.5.[theme].22), shared with update_theme_style
// ---------------------------------------------------------------------------------------------------------------

export interface ThemeSheetState {
  themeId: number;
  sheet: Buffer;
  mode: 'long' | 'segment' | 'kv';
  parts: Map<number, { kind: 'kv' | 'segment'; data: Buffer }>;
  modCount: number;
}

const THEME_STATES = new WeakMap<DesignPlanningContext, Map<number, ThemeSheetState>>();

export function themeSheetOf(ctx: DesignPlanningContext, themeId: number): ThemeSheetState | undefined {
  let m = THEME_STATES.get(ctx);
  if (!m) THEME_STATES.set(ctx, (m = new Map()));
  const cached = m.get(themeId);
  if (cached) return cached;
  const node = readNode(ctx.db, 6, 5, themeId);
  if (!node) return undefined;
  const parts = new Map<number, { kind: 'kv' | 'segment'; data: Buffer }>();
  let mode: ThemeSheetState['mode'] = 'long';
  let sheet: Buffer;
  const c22 = node.child(22);
  if (c22) {
    for (const [k, v] of c22.kv) if (k >= 1) parts.set(k, { kind: 'kv', data: Buffer.from(v) });
    for (const [k, v] of c22.segments) if (k >= 1) parts.set(k, { kind: 'segment', data: Buffer.from(v) });
    sheet = Buffer.from(c22.longBytes() ?? new Uint8Array());
  } else if (node.segments.get(22)) {
    mode = 'segment';
    sheet = Buffer.from(node.segments.get(22)!);
  } else if (node.kv.get(22)) {
    mode = 'kv';
    sheet = Buffer.from(node.kv.get(22)!);
  } else {
    sheet = Buffer.alloc(0);
  }
  let modCount = 0;
  try {
    modCount = node.kv.get(252) ? decodeSerialKey(node.kv.get(252)!) : 0;
  } catch {
    modCount = 0;
  }
  const st: ThemeSheetState = { themeId, sheet, mode, parts, modCount };
  m.set(themeId, st);
  return st;
}

/** Named style names of a theme sheet (field 2 entries' field 1). */
export function themeStyleNames(st: ThemeSheetState): Set<string> {
  const out = new Set<string>();
  for (const s of Pb.parse(st.sheet)?.msgs(2) ?? []) {
    const n = s.str(1);
    if (n) out.add(n);
  }
  return out;
}

export function writeThemeSheet(ctx: DesignPlanningContext, st: ThemeSheetState, newSheet: Buffer): void {
  if (!pbParse(newSheet)) ctx.fail('validation-error', 'theme-sheet-corrupt', 'patched theme style sheet failed protobuf verification');
  const T = encPathInt(st.themeId);
  const themePath = [P(6), P(5), T];
  const longPath = [...themePath, P(22)];
  if (st.mode === 'kv' && newSheet.length <= MAX_INLINE_VALUE) {
    ctx.edits.push({ op: 'put', path: themePath, key: { kind: 'kv', key: 22 }, data: newSheet });
  } else if (st.mode === 'segment' && newSheet.length <= 3800) {
    ctx.edits.push({ op: 'put', path: themePath, key: { kind: 'segment', index: 22 }, data: newSheet });
  } else {
    if (st.mode === 'kv') ctx.edits.push({ op: 'delete', path: themePath, key: { kind: 'kv', key: 22 } });
    if (st.mode === 'segment') ctx.edits.push({ op: 'delete', path: themePath, key: { kind: 'segment', index: 22 } });
    st.mode = 'long';
    const count = Math.ceil(newSheet.length / THEME_CHUNK_SIZE);
    if (count > 4096) ctx.fail('unsupported', 'theme-sheet-too-large', `theme style sheet of ${newSheet.length} bytes is too large`);
    for (let idx = 1; idx <= count; idx++) {
      const slice = Buffer.from(newSheet.subarray((idx - 1) * THEME_CHUNK_SIZE, idx * THEME_CHUNK_SIZE));
      const kind: 'kv' | 'segment' = slice.length <= MAX_INLINE_VALUE ? 'kv' : 'segment';
      const prev = st.parts.get(idx);
      if (prev && prev.kind === kind && prev.data.equals(slice)) continue;
      if (prev && prev.kind !== kind) {
        ctx.edits.push({ op: 'delete', path: longPath, key: prev.kind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx } });
      }
      ctx.edits.push({ op: 'put', path: longPath, key: kind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx }, data: slice });
      st.parts.set(idx, { kind, data: slice });
    }
    for (const idx of [...st.parts.keys()]) {
      if (idx <= count) continue;
      const prev = st.parts.get(idx)!;
      ctx.edits.push({ op: 'delete', path: longPath, key: prev.kind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx } });
      st.parts.delete(idx);
    }
    if (newSheet.length !== st.sheet.length || count === 0) {
      ctx.edits.push({ op: 'put', path: longPath, key: { kind: 'kv', key: 0 }, data: u32be(newSheet.length) });
    }
  }
  st.sheet = newSheet;
  st.modCount += 1;
  ctx.edits.push(
    { op: 'put', path: themePath, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(st.modCount) },
    { op: 'put', path: themePath, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
    { op: 'put', path: themePath, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Calculations at raw companion paths
// ---------------------------------------------------------------------------------------------------------------

const CALC_STATES = new WeakMap<DesignPlanningContext, Map<string, CalcStorageState>>();

function calcStateAt(ctx: DesignPlanningContext, rawPath: readonly Buffer[], existing: Node | undefined): CalcStorageState {
  let m = CALC_STATES.get(ctx);
  if (!m) CALC_STATES.set(ctx, (m = new Map()));
  const k = pathKey(rawPath);
  let st = m.get(k);
  if (!st) m.set(k, (st = calcStorageStateOf(existing)));
  return st;
}

export function compileLayoutCalc(ctx: DesignPlanningContext, formula: unknown, occurrenceId: number | undefined, what: string): CompiledCalc {
  if (typeof formula !== 'string' || formula.trim() === '') {
    ctx.fail('validation-error', 'invalid-formula', `${what} must be a non-empty calculation string`);
  }
  try {
    return compileCalcFormula(formula, buildCalcContextFromPlanning(ctx, occurrenceId));
  } catch (err) {
    if (err instanceof CalcCompileError) ctx.fail('unsupported', err.code, `${what}: ${err.message}`);
    throw err;
  }
}

function compileLiteral(ctx: DesignPlanningContext, text: string, what: string): CompiledCalc {
  try {
    return compileCalcFormula(JSON.stringify(text), {});
  } catch (err) {
    if (err instanceof CalcCompileError) ctx.fail('unsupported', err.code, `${what}: ${err.message}`);
    throw err;
  }
}

/**
 * Writes a compiled calculation node at a raw path through buildCalcNodeEdits (k4, then k5/k6 inline or as long child
 * parts), deleting only the stale entries this node had (never a subtree), with per-plan storage state.
 */
export function putCalcAt(ctx: DesignPlanningContext, rawPath: readonly Buffer[], compiled: CompiledCalc, existing: Node | undefined): void {
  const st = calcStateAt(ctx, rawPath, existing);
  for (const e of buildCalcNodeEdits([0], compiled, st)) ctx.edits.push({ ...e, path: [...rawPath, ...e.path.slice(1)] });
}

/** Deletes a calculation node entry by entry (k4, k5/k6 inline and long parts). */
export function deleteCalcAt(ctx: DesignPlanningContext, rawPath: readonly Buffer[], existing: Node | undefined): void {
  const st = calcStateAt(ctx, rawPath, existing);
  ctx.edits.push({ op: 'delete', path: [...rawPath], key: { kind: 'kv', key: 4 } });
  for (const [key, kinds] of st.inline) {
    for (const kind of kinds) ctx.edits.push({ op: 'delete', path: [...rawPath], key: kind === 'kv' ? { kind: 'kv', key } : { kind: 'segment', index: key } });
  }
  for (const [key, parts] of st.long) {
    for (const [idx, kinds] of parts) {
      for (const kind of kinds) {
        ctx.edits.push({ op: 'delete', path: [...rawPath, encPathInt(key)], key: kind === 'kv' ? { kind: 'kv', key: idx } : { kind: 'segment', index: idx } });
      }
    }
  }
  st.inline.clear();
  st.long.clear();
}

function calcExistsAt(ctx: DesignPlanningContext, rawPath: readonly Buffer[], existing: Node | undefined): boolean {
  const st = calcStateAt(ctx, rawPath, existing);
  return st.inline.size > 0 || st.long.size > 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Script triggers (object node 48 / layout node 48): [48] k4 = u16 count, [48, 5, 00 <event>] k1 = trigger, [.., 49] parameter
// ---------------------------------------------------------------------------------------------------------------

export const OBJECT_TRIGGER_EVENTS: Record<string, number> = {
  onObjectEnter: 1, onObjectExit: 2, onObjectModify: 3, onObjectSave: 4, onObjectKeystroke: 5, onObjectValidate: 6,
  onPanelSwitch: 7, onObjectAVPlayerChange: 8,
};
export const LAYOUT_TRIGGER_EVENTS: Record<string, number> = {
  onLayoutEnter: 0x65, onLayoutKeystroke: 0x66, onRecordLoad: 0x67, onRecordCommit: 0x68, onRecordRevert: 0x69,
  onModeEnter: 0x6a, onModeExit: 0x6b, onViewChange: 0x6c, onLayoutExit: 0x6d,
};

export type TriggerModeSpec = 'browse' | 'find' | 'preview';
export type TriggerSpec = {
  readonly scriptId: IdOrHandle;
  readonly parameterFormula?: string;
  readonly modes?: readonly TriggerModeSpec[];
} | null;

const TRIGGER_STATES = new WeakMap<DesignPlanningContext, Map<string, Map<number, { kv1: Buffer }>>>();

export function scriptExists(ctx: DesignPlanningContext, scriptId: number): boolean {
  return (
    (ctx.snapshot.designSchema().scripts ?? []).some((s) => s.id === scriptId) ||
    ctx.results.some((r) => r.op === 'upsert_script' && r.scriptId === scriptId)
  );
}

function triggerModesMask(modes: readonly TriggerModeSpec[] | undefined, ctx: DesignPlanningContext): number {
  if (!modes || modes.length === 0) return 1; // browse default
  let mask = 0;
  for (const m of modes) {
    if (m === 'browse') mask |= 1;
    else if (m === 'find') mask |= 2;
    else if (m === 'preview') mask |= 4;
    else ctx.fail('validation-error', 'invalid-trigger-mode', `invalid trigger mode "${String(m)}" (expected browse, find, or preview)`);
  }
  return mask || 1;
}

function triggerKv1(event: number, scriptId: number, modeMask = 1): Buffer {
  return Buffer.concat([P(0x00, event), taggedId(scriptId), Buffer.alloc(4), P(modeMask), Buffer.alloc(6)]);
}

/**
 * Merges trigger specs (null removes an event, absent keeps it) into the trigger node under `ownerPath`
 * ([4,5,L] or an object companion) and writes the entries leaf by leaf.
 */
export function writeTriggers(
  ctx: DesignPlanningContext,
  ownerPath: readonly Buffer[],
  ownerNode: Node | undefined,
  specs: Record<string, TriggerSpec | undefined>,
  events: Record<string, number>,
  occurrenceId: number | undefined,
): void {
  if (!specs || typeof specs !== 'object') ctx.fail('validation-error', 'invalid-script-triggers', 'scriptTriggers must be an object');
  const base = [...ownerPath, KEY_TRIGGERS];
  let m = TRIGGER_STATES.get(ctx);
  if (!m) TRIGGER_STATES.set(ctx, (m = new Map()));
  const k = pathKey(base);
  let current = m.get(k);
  if (!current) {
    current = new Map();
    for (const [slot, t] of ownerNode?.child(48)?.child(5)?.numbered() ?? []) {
      const kv1 = t.kv.get(1);
      if (slot >= 128 && kv1) current.set(slot - 128, { kv1: Buffer.from(kv1) });
    }
    m.set(k, current);
  }
  const lowerEvents = new Map<string, number>(Object.entries(events).map(([k, v]) => [k.toLowerCase(), v]));
  const existingTrig = (ev: number) => ownerNode?.child(48)?.child(5)?.child(128 + ev);
  for (const [name, spec] of Object.entries(specs)) {
    const ev = events[name] ?? lowerEvents.get(name.toLowerCase());
    if (ev === undefined) ctx.fail('validation-error', 'unknown-trigger-event', `unknown trigger event "${name}" (supported: ${Object.keys(events).join(', ')})`);
    if (spec === undefined) continue;
    const trigPath = [...base, P(5), slotKey(128 + ev)];
    const paramPath = [...trigPath, KEY_TRIGGER_PARAM];
    const paramNode = existingTrig(ev)?.child(49);
    if (spec === null) {
      if (current.has(ev)) {
        ctx.edits.push({ op: 'delete', path: trigPath, key: { kind: 'kv', key: 1 } });
        if (calcExistsAt(ctx, paramPath, paramNode)) deleteCalcAt(ctx, paramPath, paramNode);
        current.delete(ev);
      }
      continue;
    }
    if (typeof spec !== 'object' || spec.scriptId === undefined) ctx.fail('validation-error', 'invalid-script-trigger', `trigger ${name} requires scriptId`);
    const scriptId = ctx.resolveId(spec.scriptId, 'scriptId');
    if (!scriptExists(ctx, scriptId)) ctx.fail('validation-error', 'unknown-script', `script ${scriptId} does not exist`);
    const modeMask = triggerModesMask(spec.modes, ctx);
    const kv1 = triggerKv1(ev, scriptId, modeMask);
    ctx.edits.push({ op: 'put', path: trigPath, key: { kind: 'kv', key: 1 }, data: kv1 });
    current.set(ev, { kv1 });
    if (spec.parameterFormula !== undefined && spec.parameterFormula !== null && spec.parameterFormula !== '') {
      putCalcAt(ctx, paramPath, compileLayoutCalc(ctx, spec.parameterFormula, occurrenceId, `${name} parameter`), paramNode);
    } else if (calcExistsAt(ctx, paramPath, paramNode)) {
      deleteCalcAt(ctx, paramPath, paramNode);
    }
  }
  const cnt = Buffer.alloc(2);
  cnt.writeUInt16BE(current.size, 0);
  ctx.edits.push({ op: 'put', path: base, key: { kind: 'kv', key: 4 }, data: cnt });
}

// ---------------------------------------------------------------------------------------------------------------
// Blob 7 editor: object messages by id, top-level z-order, parent lists (field 6), byte-preserving rebuild
// ---------------------------------------------------------------------------------------------------------------

class BlobEditor {
  private readonly fields: RawPbField[];
  private readonly msgs = new Map<number, Buffer>();
  private readonly changed = new Set<number>();
  private readonly removed = new Set<number>();
  private readonly appended: number[] = [];
  private readonly hadTop: boolean;
  top: number[] = [];
  private topTouched = false;

  constructor(blob: Buffer) {
    this.fields = slicePbFields(blob);
    for (const f of this.fields) {
      if (f.field === 2 && f.wire === 2) {
        const msg = Buffer.from(blob.subarray(f.valueStart, f.valueEnd));
        const id = Pb.parse(msg)?.num(2);
        if (id !== undefined) this.msgs.set(id, msg);
      } else if (f.field === 1 && f.wire === 0 && f.varint !== undefined) {
        this.top.push(f.varint);
      }
    }
    this.hadTop = this.top.length > 0;
    if (!this.hadTop) {
      // The reader treats every object as top-level when there is no z-order list; keep that if we have to write one.
      const nested = new Set<number>();
      for (const msg of this.msgs.values()) for (const c of Pb.parse(msg)?.nums(6) ?? []) nested.add(c);
      this.top = [...this.msgs.keys()].filter((id) => !nested.has(id));
    }
  }
  has(id: number): boolean {
    return this.msgs.has(id);
  }
  msg(id: number): Buffer {
    return this.msgs.get(id)!;
  }
  type(id: number): number {
    return Pb.parse(this.msgs.get(id))?.num(1) ?? 0;
  }
  set(id: number, msg: Buffer): void {
    this.msgs.set(id, msg);
    this.changed.add(id);
  }
  add(id: number, msg: Buffer): void {
    this.msgs.set(id, msg);
    this.appended.push(id);
  }
  remove(id: number): void {
    this.msgs.delete(id);
    this.removed.add(id);
    if (this.top.includes(id)) this.setTop(this.top.filter((x) => x !== id));
  }
  setTop(ids: number[]): void {
    this.top = ids;
    this.topTouched = true;
  }
  isTop(id: number): boolean {
    return this.top.includes(id);
  }
  children(id: number): number[] {
    return Pb.parse(this.msgs.get(id))?.nums(6) ?? [];
  }
  setChildren(id: number, kids: number[]): void {
    this.set(id, setPbFieldRecords(this.msg(id), 6, kids.map((k) => pbVarint(6, k))));
  }
  parentOf(id: number): number | undefined {
    for (const [pid, msg] of this.msgs) if (Pb.parse(msg)?.nums(6).includes(id)) return pid;
    return undefined;
  }
  descendants(id: number, out: number[] = [], depth = 0): number[] {
    if (depth > MAX_NEST) return out;
    for (const c of this.children(id)) {
      if (out.includes(c) || !this.msgs.has(c)) continue;
      out.push(c);
      this.descendants(c, out, depth + 1);
    }
    return out;
  }
  relBounds(id: number): { top: number; left: number; bottom: number; right: number } {
    const b = Pb.parse(this.msgs.get(id))?.msg(4);
    return { top: b?.num(1) ?? 0, left: b?.num(2) ?? 0, bottom: b?.num(3) ?? 0, right: b?.num(4) ?? 0 };
  }
  /** Absolute origin children of `id` are positioned from (portal rows start 1pt inside the border). */
  childOrigin(id: number, depth = 0): { top: number; left: number } {
    if (depth > MAX_NEST) return { top: 0, left: 0 };
    const pid = this.parentOf(id);
    const o = pid !== undefined ? this.childOrigin(pid, depth + 1) : { top: 0, left: 0 };
    const b = this.relBounds(id);
    const inset = this.type(id) === 9 ? 1 : 0;
    return { top: o.top + b.top + inset, left: o.left + b.left + inset };
  }
  originFor(id: number): { top: number; left: number } {
    const pid = this.parentOf(id);
    return pid !== undefined ? this.childOrigin(pid) : { top: 0, left: 0 };
  }
  build(): Buffer {
    const out: Buffer[] = [];
    let topEmitted = false;
    const topRecords = () => this.top.filter((id) => this.msgs.has(id)).map((id) => pbVarint(1, id));
    if (!this.hadTop && this.topTouched) {
      out.push(...topRecords());
      topEmitted = true;
    }
    for (const f of this.fields) {
      if (f.field === 1 && f.wire === 0) {
        if (!topEmitted) {
          out.push(...(this.topTouched ? topRecords() : this.fields.filter((x) => x.field === 1 && x.wire === 0).map((x) => x.raw)));
          topEmitted = true;
        }
        continue;
      }
      if (f.field === 2 && f.wire === 2) {
        const id = Pb.parse(f.raw.subarray(f.valueStart - f.start))?.num(2);
        if (id !== undefined) {
          if (this.removed.has(id) && !this.msgs.has(id)) continue;
          if (this.changed.has(id)) {
            out.push(pbBytes(2, this.msgs.get(id)!));
            continue;
          }
        }
      }
      out.push(f.raw);
    }
    if (!topEmitted && this.topTouched) out.unshift(...topRecords());
    for (const id of this.appended) if (this.msgs.has(id)) out.push(pbBytes(2, this.msgs.get(id)!));
    return Buffer.concat(out);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Object helpers
// ---------------------------------------------------------------------------------------------------------------

type BoundsSpec = { readonly top: number; readonly left: number; readonly bottom: number; readonly right: number };

function validateBounds(bounds: unknown, ctx: DesignPlanningContext, what = 'bounds', allowZeroThickness = false): { top: number; left: number; bottom: number; right: number } {
  const b = bounds as { top?: unknown; left?: unknown; bottom?: unknown; right?: unknown } | undefined;
  const finite = !!b && typeof b === 'object' && [b.top, b.left, b.bottom, b.right].every((v) => typeof v === 'number' && Number.isFinite(v));
  const ok = finite && (allowZeroThickness
    ? (b!.right as number) >= (b!.left as number) && (b!.bottom as number) >= (b!.top as number) && ((b!.right as number) > (b!.left as number) || (b!.bottom as number) > (b!.top as number))
    : (b!.right as number) > (b!.left as number) && (b!.bottom as number) > (b!.top as number));
  if (!ok) {
    ctx.fail('validation-error', 'invalid-bounds', `${what} must have finite ${allowZeroThickness ? 'top <= bottom and left <= right (non-zero length)' : 'top < bottom and left < right'}`);
  }
  return { top: b!.top as number, left: b!.left as number, bottom: b!.bottom as number, right: b!.right as number };
}

function validateObjectName(ctx: DesignPlanningContext, name: unknown): string {
  const objName = name !== undefined ? name : '';
  if (typeof objName !== 'string') ctx.fail('validation-error', 'invalid-object-name', 'object name must be a string');
  if (objName.length > 0) {
    if (objName.trim() !== objName || objName.length > 64) {
      ctx.fail('validation-error', 'invalid-object-name', 'object name must be 1..64 trimmed characters');
    }
    try {
      encodeText(objName);
      catalogCollationWeights(objName);
    } catch (err) {
      ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : 'unsupported object name');
    }
  }
  return objName;
}

function encodeTextOr(ctx: DesignPlanningContext, text: string, what: string): Buffer {
  try {
    return encodeText(text);
  } catch (err) {
    ctx.fail('unsupported', 'unsupported-text-characters', `${what}: ${err instanceof Error ? err.message : 'unsupported characters'}`);
  }
}

const MINIMAL_STYLE_RULES_PREFIX = Buffer.from('0a0f0a0d080110011a070a0508e5041800', 'hex');

/**
 * Finds an existing style protobuf message (field 5) of an object of `wantType` on the target layout so the new
 * object inherits the layout's own theme defaults instead of injecting a donor theme ID; falls back to any
 * object's rules with `element`, then to the minimal default observed in PortalSec.
 */
function findDefaultStyleBytes(blob7: Buffer, wantType: number, element: number): Buffer {
  const top = pbParse(blob7);
  if (top) {
    for (const f of top) {
      if (f.n === 2 && f.wire === 2) {
        const obj = Pb.parse(f.value as Uint8Array);
        if (obj && obj.num(1) === wantType) {
          const st = obj.bytes(5);
          if (st && st.length > 0) {
            const stb = Buffer.from(st);
            return Pb.parse(stb)?.num(3) === element ? stb : setPbFieldRecords(stb, 3, [pbVarint(3, element)]);
          }
        }
      }
    }
    for (const f of top) {
      if (f.n === 2 && f.wire === 2) {
        const obj = Pb.parse(f.value as Uint8Array);
        const st = obj?.bytes(5);
        if (st && st.length > 0) {
          const themePart = Pb.parse(st)?.bytes(1);
          if (themePart) return Buffer.concat([pbBytes(1, themePart), pbVarint(3, element)]);
        }
      }
    }
  }
  return Buffer.concat([MINIMAL_STYLE_RULES_PREFIX, pbVarint(3, element)]);
}

function baseObjectMsg(type: number, id: number, flags: number, rel: BoundsSpec, style: Buffer, extra: Buffer[]): Buffer {
  return Buffer.concat([pbVarint(1, type), pbVarint(2, id), pbVarint(3, flags), pbBytes(4, encodeBounds(rel)), pbBytes(5, style), ...extra]);
}

const DEFAULT_FLAGS = 0x30000000; // anchored left + top
const PANEL_FLAGS = 0xf0000000; // tab/slide panels follow their control on every side (Charts sample)

const FIELD_DISPLAY_CODES: Record<string, number> = { edit: 0, dropdown: 1, popup: 2, checkbox: 3, radio: 4, calendar: 6 };
const FIELD_DISPLAY_ELEMENTS: Record<string, number> = { edit: 61, dropdown: 62, popup: 63, checkbox: 64, radio: 65, calendar: 66 };

export interface FieldBehaviorSpec {
  readonly browse?: 'edit' | 'view' | 'select' | 'calculation';
  readonly find?: 'edit' | 'view' | 'select' | 'calculation';
  readonly selectOnEntry?: boolean;
  readonly noTab?: boolean;
  readonly quickFindOff?: boolean;
  readonly autoComplete?: boolean;
  readonly calendarIcon?: boolean;
  readonly otherValue?: boolean;
  readonly concealed?: boolean;
  readonly scrollBar?: boolean;
  readonly returnKey?: boolean;
  readonly enterKey?: boolean;
}

/** Applies the keys present in `b` to field options (bits as readFieldBehavior decodes them); absent keys keep their bits. */
function applyFieldBehavior(ctx: DesignPlanningContext, flags: number, b: FieldBehaviorSpec): number {
  if (!b || typeof b !== 'object') ctx.fail('validation-error', 'invalid-field-behavior', 'behavior must be an object');
  const entry = (v: unknown, low: number, high: number, what: string) => {
    if (!['edit', 'view', 'select', 'calculation'].includes(v as string)) ctx.fail('validation-error', 'invalid-field-behavior', `${what} must be edit, view, select or calculation`);
    flags = withBit(flags, low, v === 'view' || v === 'calculation');
    flags = withBit(flags, high, v === 'select' || v === 'calculation');
  };
  const bool = (key: keyof FieldBehaviorSpec, bit: number, invert = false) => {
    if (!(key in b) || b[key] === undefined) return;
    if (typeof b[key] !== 'boolean') ctx.fail('validation-error', 'invalid-field-behavior', `behavior.${key} must be boolean`);
    flags = withBit(flags, bit, invert ? !b[key] : (b[key] as boolean));
  };
  const known = new Set(['browse', 'find', 'selectOnEntry', 'noTab', 'quickFindOff', 'autoComplete', 'calendarIcon', 'otherValue', 'concealed', 'scrollBar', 'returnKey', 'enterKey']);
  for (const k of Object.keys(b)) if (!known.has(k)) ctx.fail('validation-error', 'invalid-field-behavior', `unknown behavior option "${k}"`);
  if (b.browse !== undefined) entry(b.browse, 2, 24, 'behavior.browse');
  if (b.find !== undefined) entry(b.find, 4, 25, 'behavior.find');
  bool('selectOnEntry', 1);
  bool('noTab', 5, true);
  bool('quickFindOff', 15);
  bool('autoComplete', 11);
  if (b.calendarIcon !== undefined) {
    flags = withBit(flags, 10, !!b.calendarIcon);
    flags = withBit(flags, 19, !!b.calendarIcon);
  }
  bool('otherValue', 0);
  bool('concealed', 21);
  bool('scrollBar', 8);
  bool('returnKey', 6);
  bool('enterKey', 7);
  return flags;
}

function valueListExists(ctx: DesignPlanningContext, id: number): boolean {
  return (
    (ctx.snapshot.designSchema().valueLists ?? []).some((v) => v.id === id) ||
    ctx.results.some((r) => r.valueListId === id && !String(r.op).startsWith('delete'))
  );
}

interface ObjCtx {
  readonly ctx: DesignPlanningContext;
  readonly layoutId: number;
  readonly L: Buffer;
  readonly layNode: Node;
  readonly info: LayoutInfo;
  readonly state: LayoutBlobState;
  readonly ed: BlobEditor;
}

const companionPathOf = (L: Buffer, objId: number): Buffer[] => [P(4), P(5), L, P(5), encPathInt(objId)];
const companionNodeOf = (c: ObjCtx, objId: number): Node | undefined => c.layNode.child(5)?.child(objId);

export interface ConditionalFormatSpec {
  readonly formula: string;
  readonly textColor?: string;
  readonly fillColor?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
}

const COND_STATES = new WeakMap<DesignPlanningContext, Map<string, Map<number, Set<string>>>>();

/** Conditional formatting format (k13): { 1 mask (1 | 2 text color | 4 fill), 2 style { 1 Rules }, 3: 0, 3: 0 }. */
function conditionFormatBytes(ctx: DesignPlanningContext, spec: ConditionalFormatSpec): Buffer {
  const props = new Map<number, Buffer | null>();
  try {
    let mask = 1;
    if (spec.textColor !== undefined) {
      props.set(70, propRecord(70, pbBytes(5, colorMsg(spec.textColor))));
      mask |= 2;
    }
    if (spec.fillColor !== undefined) {
      props.set(7, propRecord(7, pbBytes(5, colorMsg(spec.fillColor))));
      mask |= 4;
    }
    if (spec.bold !== undefined) props.set(65, propRecord(65, pbVarint(3, spec.bold ? 2 : 1)));
    if (spec.italic !== undefined) props.set(67, propRecord(67, pbVarint(3, spec.italic ? 2 : 1)));
    if (spec.underline !== undefined) props.set(505, propRecord(505, pbVarint(3, spec.underline ? 1 : 0)));
    const rules = mergeStyleRules(undefined, 1, 1, props);
    return Buffer.concat([pbVarint(1, mask), pbBytes(2, pbBytes(1, rules)), pbVarint(3, 0), pbVarint(3, 0)]);
  } catch (err) {
    if (err instanceof CssEncodeError) ctx.fail('validation-error', 'invalid-conditional-format', err.message);
    throw err;
  }
}

/**
 * Replaces an object's conditional formats ([O, 138]: k4 u16 count, slot 128+i: k13 format, data = referenced field
 * ids, child 5 the formula). Slots kept are rewritten entry by entry; surplus slots are emptied entry by entry.
 */
function writeConditions(c: ObjCtx, objId: number, specs: readonly ConditionalFormatSpec[] | null): void {
  const { ctx } = c;
  if (specs !== null && !Array.isArray(specs)) ctx.fail('validation-error', 'invalid-conditional-formatting', 'conditionalFormatting must be an array or null');
  const list = specs ?? [];
  if (list.length > 100) ctx.fail('validation-error', 'invalid-conditional-formatting', 'at most 100 conditions');
  const comp = companionPathOf(c.L, objId);
  const base = [...comp, KEY_COND];
  const node138 = companionNodeOf(c, objId)?.child(138);
  let m = COND_STATES.get(ctx);
  if (!m) COND_STATES.set(ctx, (m = new Map()));
  const k = pathKey(base);
  let current = m.get(k);
  if (!current) {
    current = new Map();
    for (const [slot, n] of node138?.numbered() ?? []) {
      if (slot >= 128) current.set(slot - 128, new Set(n.data.map((d) => hexOf(d))));
    }
    m.set(k, current);
  }
  list.forEach((spec, i) => {
    if (!spec || typeof spec !== 'object') ctx.fail('validation-error', 'invalid-conditional-formatting', `condition ${i} must be an object`);
    const slotPath = [...base, slotKey(128 + i)];
    const compiled = compileLayoutCalc(ctx, spec.formula, c.info.occurrenceId, `conditional format ${i} formula`);
    ctx.edits.push({ op: 'put', path: slotPath, key: { kind: 'kv', key: 13 }, data: conditionFormatBytes(ctx, spec) });
    const want = new Set([...new Set(compiled.referencedFieldIds)].map((id) => hexOf(encPathInt(id))));
    const had = current!.get(i) ?? new Set<string>();
    for (const h of had) if (!want.has(h)) ctx.edits.push({ op: 'delete', path: slotPath, key: { kind: 'data', matchData: Buffer.from(h, 'hex') } });
    for (const h of want) if (!had.has(h)) ctx.edits.push({ op: 'put', path: slotPath, key: { kind: 'data', matchData: Buffer.from(h, 'hex') }, data: Buffer.from(h, 'hex') });
    current!.set(i, want);
    putCalcAt(ctx, [...slotPath, P(5)], compiled, node138?.child(128 + i)?.child(5));
  });
  for (const i of [...current.keys()].sort((a, b) => a - b)) {
    if (i < list.length) continue;
    const slotPath = [...base, slotKey(128 + i)];
    ctx.edits.push({ op: 'delete', path: slotPath, key: { kind: 'kv', key: 13 } });
    for (const h of current.get(i)!) ctx.edits.push({ op: 'delete', path: slotPath, key: { kind: 'data', matchData: Buffer.from(h, 'hex') } });
    const calcNode = node138?.child(128 + i)?.child(5);
    deleteCalcAt(ctx, [...slotPath, P(5)], calcNode);
    current.delete(i);
  }
  if (list.length > 0) {
    const cnt = Buffer.alloc(2);
    cnt.writeUInt16BE(list.length, 0);
    ctx.edits.push({ op: 'put', path: base, key: { kind: 'kv', key: 4 }, data: cnt });
  } else {
    ctx.edits.push({ op: 'delete', path: base, key: { kind: 'kv', key: 4 } });
  }
}

/** Set Tab Order stops ([4, 5, L, 21]: kv 129.. = 00 [len+1][len][id] 00000000 01). */
function tabOrderOf(c: ObjCtx): { ids: number[]; keys: Set<number> } {
  if (c.state.tabOrder) return c.state.tabOrder;
  const n = c.layNode.child(21);
  const ids: number[] = [];
  const keys = new Set<number>();
  for (const k of [...(n?.kv.keys() ?? [])].sort((a, b) => a - b)) {
    keys.add(k);
    const v = n!.kv.get(k)!;
    if (v[0] === 0 && v.length >= 3) {
      const id = lpFirstId(v.subarray(2, 2 + v[1]));
      if (id !== undefined) ids.push(id);
    }
  }
  c.state.tabOrder = { ids, keys };
  return c.state.tabOrder;
}

/**
 * Physical key of a Set Tab Order stop: FileMaker stores keys 129.. under [4, 5, L, 21] as two-byte wide keys with the
 * high bit clear (00 01, 00 02, ...; every stop in PortalSec, Flicks and Charts), not encodeWideKey's 80 01 form and
 * not one-byte keys. Puts and deletes both use these exact bytes so an existing stop is replaced or removed in place.
 */
export function tabOrderKey(key: number): CatalogEdit['key'] {
  const v = key - 0x80;
  return { kind: 'kv', key, wide: true, rawKey: Buffer.of((v >> 8) & 0x7f, v & 0xff) };
}

function writeTabOrder(c: ObjCtx, ids: number[]): void {
  const t = tabOrderOf(c);
  const path = [P(4), P(5), c.L, KEY_TAB_ORDER];
  const newKeys = new Set<number>();
  ids.forEach((id, i) => {
    const key = 129 + i;
    newKeys.add(key);
    c.ctx.edits.push({ op: 'put', path, key: tabOrderKey(key), data: Buffer.concat([P(0), taggedId(id), Buffer.alloc(4), P(1)]) });
  });
  for (const k of t.keys) if (!newKeys.has(k)) c.ctx.edits.push({ op: 'delete', path, key: tabOrderKey(k) });
  c.state.tabOrder = { ids, keys: newKeys };
}

function setObjectTabOrder(c: ObjCtx, objId: number, position: number | null): void {
  if (position !== null && (!Number.isInteger(position) || position < 0)) {
    c.ctx.fail('validation-error', 'invalid-tab-order', 'tabOrder must be a non-negative integer position or null');
  }
  let ids = tabOrderOf(c).ids;
  if (ids.length === 0 && c.state.tabOrder!.keys.size === 0 && position !== null) {
    // No custom order yet: start from FileMaker's default order (fields, top to bottom, then left to right).
    ids = [...c.ed.top, ...c.ed.top.flatMap((id) => c.ed.descendants(id))]
      .filter((id) => id !== objId && c.ed.has(id) && c.ed.type(id) === 1)
      .map((id) => {
        const o = c.ed.originFor(id);
        const b = c.ed.relBounds(id);
        return { id, top: o.top + b.top, left: o.left + b.left };
      })
      .sort((a, b) => a.top - b.top || a.left - b.left)
      .map((x) => x.id);
  }
  const next = ids.filter((x) => x !== objId);
  if (position !== null) next.splice(Math.min(position, next.length), 0, objId);
  writeTabOrder(c, next);
}

function setZOrder(c: ObjCtx, objId: number, z: 'front' | 'back' | number): void {
  if (z !== 'front' && z !== 'back' && !(typeof z === 'number' && Number.isInteger(z) && z >= 0)) {
    c.ctx.fail('validation-error', 'invalid-z-order', "zOrder must be 'front', 'back' or a non-negative index");
  }
  const place = (list: number[]) => {
    const rest = list.filter((x) => x !== objId);
    const at = z === 'front' ? rest.length : z === 'back' ? 0 : Math.min(z as number, rest.length);
    rest.splice(at, 0, objId);
    return rest;
  };
  if (c.ed.isTop(objId)) {
    c.ed.setTop(place(c.ed.top));
    return;
  }
  const pid = c.ed.parentOf(objId);
  if (pid !== undefined) c.ed.setChildren(pid, place(c.ed.children(pid)));
}

function objectStyle(msg: Buffer): Buffer {
  const st = Pb.parse(msg)?.bytes(5);
  return st ? Buffer.from(st) : Buffer.alloc(0);
}

function setObjectStyle(msg: Buffer, style: Buffer): Buffer {
  return setPbFieldRecords(msg, 5, [pbBytes(5, style)]);
}

function setObjectFlagBits(msg: Buffer, bits: [number, boolean][]): Buffer {
  let flags = Pb.parse(msg)?.num(3) ?? 0;
  if (flags < 0) flags += 2 ** 64;
  for (const [bit, on] of bits) flags = withBit(flags, bit, on);
  return setPbFieldRecords(msg, 3, [pbVarint(3, flags)]);
}

export interface LayoutObjectAttributes {
  readonly display?: 'edit' | 'dropdown' | 'popup' | 'checkbox' | 'radio' | 'calendar';
  readonly valueListId?: IdOrHandle | null;
  readonly behavior?: FieldBehaviorSpec;
  readonly placeholderFormula?: string | null;
  readonly tooltipFormula?: string | null;
  readonly hideWhenFormula?: string | null;
  readonly hideInFindMode?: boolean;
  readonly hideWhenPrinting?: boolean;
  readonly locked?: boolean;
  readonly sliding?: { readonly up?: boolean; readonly left?: boolean; readonly resizePart?: boolean };
  readonly conditionalFormatting?: readonly ConditionalFormatSpec[] | null;
  readonly scriptTriggers?: Partial<Record<'onObjectEnter' | 'onObjectKeystroke' | 'onObjectModify' | 'onObjectValidate' | 'onObjectSave' | 'onObjectExit' | 'onPanelSwitch' | 'onObjectAVPlayerChange', TriggerSpec>>;
  readonly anchors?: { readonly top?: boolean; readonly bottom?: boolean; readonly left?: boolean; readonly right?: boolean };
  readonly styleName?: string | null;
  readonly localCss?: Record<string, string>;
  readonly zOrder?: 'front' | 'back' | number;
  readonly tabOrder?: number | null;
}

const ATTRIBUTE_KEYS: readonly (keyof LayoutObjectAttributes)[] = [
  'display', 'valueListId', 'behavior', 'placeholderFormula', 'tooltipFormula', 'hideWhenFormula', 'hideInFindMode',
  'hideWhenPrinting', 'locked', 'sliding', 'conditionalFormatting', 'scriptTriggers', 'anchors', 'styleName', 'localCss',
  'zOrder', 'tabOrder',
];

/** Field-only attributes: display, value list, behavior (field message 8: 1 options, 5 display, 6 value list). */
function applyFieldAttributes(c: ObjCtx, objId: number, a: LayoutObjectAttributes): void {
  const { ctx, ed } = c;
  if (a.display === undefined && a.valueListId === undefined && a.behavior === undefined) return;
  if (ed.type(objId) !== 1) ctx.fail('unsupported', 'field-attribute-on-non-field', `object ${objId} is not a field; display, valueListId and behavior apply to fields only`);
  let msg = ed.msg(objId);
  const fieldRaw = Pb.parse(msg)?.bytes(8);
  if (!fieldRaw) ctx.fail('unsupported', 'unsupported-field-object', `field object ${objId} has no field message`);
  let fieldMsg = Buffer.from(fieldRaw);
  if (a.display !== undefined) {
    const code = FIELD_DISPLAY_CODES[a.display];
    if (code === undefined) ctx.fail('validation-error', 'invalid-field-display', `display must be one of ${Object.keys(FIELD_DISPLAY_CODES).join(', ')}`);
    fieldMsg = setPbFieldRecords(fieldMsg, 5, [pbVarint(5, code)]);
    msg = setObjectStyle(msg, setPbFieldRecords(objectStyle(msg), 3, [pbVarint(3, FIELD_DISPLAY_ELEMENTS[a.display])]));
  }
  if (a.valueListId !== undefined) {
    if (a.valueListId === null) fieldMsg = setPbFieldRecords(fieldMsg, 6, []);
    else {
      const vl = ctx.resolveId(a.valueListId, 'valueListId');
      if (!valueListExists(ctx, vl)) ctx.fail('validation-error', 'unknown-value-list', `value list ${vl} does not exist`);
      fieldMsg = setPbFieldRecords(fieldMsg, 6, [pbVarint(6, vl)]);
    }
  }
  if (a.behavior !== undefined) {
    const flags = Pb.parse(fieldMsg)?.num(1) ?? 131296;
    fieldMsg = setPbFieldRecords(fieldMsg, 1, [pbVarint(1, applyFieldBehavior(ctx, flags, a.behavior))]);
  }
  ed.set(objId, setPbFieldRecords(msg, 8, [pbBytes(8, fieldMsg)]));
}

function applyOptionalCalc(c: ObjCtx, objId: number, key: Buffer, numKey: number, formula: string | null | undefined, what: string): void {
  if (formula === undefined) return;
  const path = [...companionPathOf(c.L, objId), key];
  const existing = companionNodeOf(c, objId)?.child(numKey);
  if (formula === null || formula === '') {
    if (calcExistsAt(c.ctx, path, existing)) deleteCalcAt(c.ctx, path, existing);
    return;
  }
  putCalcAt(c.ctx, path, compileLayoutCalc(c.ctx, formula, c.info.occurrenceId, what), existing);
}

/** Attributes shared by upsert_layout_object and update_layout_object. */
function applyCommonAttributes(c: ObjCtx, objId: number, a: LayoutObjectAttributes): void {
  const { ctx, ed } = c;
  applyFieldAttributes(c, objId, a);
  if (a.placeholderFormula !== undefined && ed.type(objId) !== 1) {
    ctx.fail('unsupported', 'placeholder-on-non-field', `object ${objId} is not a field; placeholder text applies to fields only`);
  }
  applyOptionalCalc(c, objId, KEY_PLACEHOLDER, 6, a.placeholderFormula, 'placeholder formula');
  applyOptionalCalc(c, objId, KEY_TOOLTIP, 3, a.tooltipFormula, 'tooltip formula');
  applyOptionalCalc(c, objId, KEY_HIDE, 141, a.hideWhenFormula, 'hide condition');
  const bits: [number, boolean][] = [];
  if (a.locked !== undefined) bits.push([1, !!a.locked]);
  if (a.sliding !== undefined) {
    if (!a.sliding || typeof a.sliding !== 'object') ctx.fail('validation-error', 'invalid-sliding', 'sliding must be an object');
    if (a.sliding.up !== undefined) bits.push([4, !!a.sliding.up]);
    if (a.sliding.left !== undefined) bits.push([5, !!a.sliding.left]);
    if (a.sliding.resizePart !== undefined) bits.push([6, !!a.sliding.resizePart]);
  }
  if (a.hideInFindMode !== undefined) bits.push([8, !!a.hideInFindMode]);
  if (a.hideWhenPrinting !== undefined) bits.push([9, !!a.hideWhenPrinting]);
  if (a.anchors !== undefined) {
    if (!a.anchors || typeof a.anchors !== 'object') ctx.fail('validation-error', 'invalid-anchors', 'anchors must be an object');
    const map: Record<string, number> = { left: 28, top: 29, right: 30, bottom: 31 };
    for (const [k, v] of Object.entries(a.anchors)) {
      if (map[k] === undefined || typeof v !== 'boolean') ctx.fail('validation-error', 'invalid-anchors', 'anchors keys are top, bottom, left, right with boolean values');
      bits.push([map[k], v]);
    }
  }
  if (bits.length) ed.set(objId, setObjectFlagBits(ed.msg(objId), bits));
  if (a.conditionalFormatting !== undefined) writeConditions(c, objId, a.conditionalFormatting);
  if (a.scriptTriggers !== undefined) {
    writeTriggers(ctx, companionPathOf(c.L, objId), companionNodeOf(c, objId), a.scriptTriggers as Record<string, TriggerSpec>, OBJECT_TRIGGER_EVENTS, c.info.occurrenceId);
  }
  if (a.styleName !== undefined) {
    let style = objectStyle(ed.msg(objId));
    if (a.styleName === null || a.styleName === '') {
      style = setPbFieldRecords(setPbFieldRecords(style, 2, []), 4, []);
    } else {
      if (typeof a.styleName !== 'string') ctx.fail('validation-error', 'invalid-style-name', 'styleName must be a string');
      const theme = c.info.themeId !== undefined ? themeSheetOf(ctx, c.info.themeId) : undefined;
      if (theme && !themeStyleNames(theme).has(a.styleName)) {
        ctx.fail('validation-error', 'unknown-style-name', `style "${a.styleName}" is not a named style of theme ${c.info.themeId}`);
      }
      const nameBytes = Buffer.from(a.styleName, 'utf8');
      style = setPbFieldRecords(style, 2, [pbBytes(2, nameBytes)]);
      style = setPbFieldRecords(style, 4, [pbBytes(4, nameBytes), pbBytes(4, nameBytes)]);
    }
    ed.set(objId, setObjectStyle(ed.msg(objId), style));
  }
  if (a.localCss !== undefined) {
    let props: Map<number, Buffer | null>;
    try {
      props = cssToStyleProps(a.localCss, fontLookupFor(ctx));
    } catch (err) {
      if (err instanceof CssEncodeError) ctx.fail('validation-error', 'invalid-local-css', err.message);
      throw err;
    }
    const style = objectStyle(ed.msg(objId));
    const rules = Pb.parse(style)?.bytes(1);
    const merged = mergeStyleRules(rules ? Buffer.from(rules) : undefined, 1, 1, props);
    ed.set(objId, setObjectStyle(ed.msg(objId), setPbFieldRecords(style, 1, [pbBytes(1, merged)])));
  }
  if (a.zOrder !== undefined) setZOrder(c, objId, a.zOrder);
  if (a.tabOrder !== undefined) setObjectTabOrder(c, objId, a.tabOrder);
}

/** Resolves where a new child goes: portals, groups, panels and popovers hold children; tab/slide controls by panel index; popover buttons their popover. */
function resolveParent(c: ObjCtx, ref: IdOrHandle, panelIndex: unknown): number {
  const { ctx, ed } = c;
  const id = ctx.resolveId(ref, 'parentObjectId');
  if (!ed.has(id)) ctx.fail('validation-error', 'unknown-parent-object', `parent object ${id} does not exist on layout ${c.layoutId}`);
  const t = ed.type(id);
  if (CHILD_PARENT_TYPES.has(t)) return id;
  if (t === 11 || t === 16) {
    const panels = ed.children(id);
    const idx = panelIndex === undefined ? 0 : panelIndex;
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= panels.length) {
      ctx.fail('validation-error', 'invalid-panel-index', `panelIndex must be 0..${panels.length - 1} for control ${id}`);
    }
    return panels[idx];
  }
  if (t === 14) {
    const pop = ed.children(id).find((k) => ed.has(k) && ed.type(k) === 15);
    if (pop !== undefined) return pop;
  }
  ctx.fail('validation-error', 'invalid-parent-object', `object ${id} (type ${t}) cannot hold child objects`);
}

/** Perform Script action message (button field 16 / segment) with its parameter calculation at [O, 17, 00 00, 5]. */
function buildButtonAction(c: ObjCtx, objId: number, scriptRef: IdOrHandle | undefined, paramFormula: string | undefined): Buffer {
  const { ctx } = c;
  if (scriptRef === undefined) {
    if (paramFormula !== undefined) ctx.fail('validation-error', 'missing-script-id', 'scriptParameterFormula requires scriptId');
    return Buffer.concat([pbVarint(1, 0), pbVarint(2, 0), pbVarint(5, 8), pbVarint(6, 0)]);
  }
  const scriptId = ctx.resolveId(scriptRef, 'scriptId');
  if (!scriptExists(ctx, scriptId)) ctx.fail('validation-error', 'unknown-script', `script ${scriptId} does not exist`);
  const comp = companionPathOf(c.L, objId);
  let paramCompiled: CompiledCalc | undefined;
  if (paramFormula !== undefined) paramCompiled = compileLayoutCalc(ctx, paramFormula, c.info.occurrenceId, 'button formula');
  // Action step f4 bytes (14 bytes): [sSer.length][serialKey(scriptId)][zeros...]
  const sSer = encodeSerialKey(scriptId);
  const paramBytes = Buffer.alloc(14);
  paramBytes[0] = sSer.length;
  sSer.copy(paramBytes, 1);
  const actionStepMsg = Buffer.concat([pbVarint(1, 1), pbVarint(2, 0), pbVarint(3, paramCompiled ? 16450 : 64), pbBytes(4, paramBytes)]);
  if (paramCompiled) {
    putCalcAt(ctx, [...comp, KEY_BUTTON, BUTTON_PARAM_SLOT_128, P(5)], paramCompiled, companionNodeOf(c, objId)?.child(17)?.child(128)?.child(5));
    ctx.edits.push({ op: 'put', path: [...comp, KEY_BUTTON], key: { kind: 'kv', key: 129, wide: true }, data: Buffer.alloc(4) });
  }
  return Buffer.concat([pbVarint(1, 0), pbVarint(2, 0), pbBytes(3, actionStepMsg), pbVarint(5, 8), pbVarint(6, 0)]);
}

function putLabelCalc(c: ObjCtx, objId: number, text: string, what: string): void {
  putCalcAt(c.ctx, [...companionPathOf(c.L, objId), KEY_LABEL], compileLiteral(c.ctx, text, what), companionNodeOf(c, objId)?.child(2));
}

function uuidEdits(c: ObjCtx, objId: number, both = true): void {
  const comp = companionPathOf(c.L, objId);
  c.ctx.edits.push({ op: 'put', path: comp, key: { kind: 'kv', key: 216 }, data: randomUuid16() });
  if (both) c.ctx.edits.push({ op: 'put', path: comp, key: { kind: 'kv', key: 217 }, data: randomUuid16() });
}

/** Portal sort (object k10): [u32 count] then per field [toLen][lp TO][fieldLen][lp field] 9 zero bytes [01][order] and 4 pad bytes. */
function portalSortBytes(c: ObjCtx, occId: number, sort: readonly { fieldId: IdOrHandle; order: 'asc' | 'desc' }[]): Buffer {
  const { ctx } = c;
  if (!Array.isArray(sort) || sort.length === 0 || sort.length > 50) ctx.fail('validation-error', 'invalid-portal-sort', 'sort must be a non-empty array (at most 50 fields)');
  const occ = ctx.occurrences.get(occId)!;
  const table = ctx.tables.get(occ.tableId);
  const parts: Buffer[] = [u32be(sort.length)];
  for (const s of sort) {
    const fieldId = ctx.resolveId(s?.fieldId, 'sort.fieldId');
    if (!table?.fields.has(fieldId)) ctx.fail('validation-error', 'unknown-field', `sort field ${fieldId} does not exist on the portal's table`);
    if (s.order !== 'asc' && s.order !== 'desc') ctx.fail('validation-error', 'invalid-portal-sort', "sort order must be 'asc' or 'desc'");
    const to = lpId(occId);
    const fld = lpId(fieldId);
    parts.push(P(to.length), to, P(fld.length), fld, Buffer.alloc(9), P(1, s.order === 'desc' ? 1 : 0), Buffer.alloc(4));
  }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------------------------------------------
// upsert_layout_object
// ---------------------------------------------------------------------------------------------------------------

export type LayoutObjectKind =
  | 'field' | 'button' | 'text' | 'graphic' | 'group' | 'rectangle' | 'rounded-rectangle' | 'oval' | 'line'
  | 'web-viewer' | 'chart' | 'portal' | 'tab-control' | 'slide-control' | 'popover-button' | 'button-bar';

const SUPPORTED_KINDS = new Set<string>([
  'field', 'button', 'text', 'graphic', 'group', 'rectangle', 'rounded-rectangle', 'oval', 'line', 'web-viewer', 'chart',
  'portal', 'tab-control', 'slide-control', 'popover-button', 'button-bar',
]);
const CHART_TYPE_CODES: Record<string, number> = {
  column: 0, bar: 1, line: 2, area: 3, pie: 4, 'stacked-column': 6, 'stacked-bar': 7, bubble: 8, scatter: 9,
};
const SHAPE_TYPES: Record<string, [number, number]> = { line: [4, 50], rectangle: [5, 51], 'rounded-rectangle': [6, 52], oval: [7, 53] };

/** A child object spec (an upsert_layout_object without op / layoutId / parentObjectId). */
export type LayoutChildSpec = Omit<UpsertLayoutObjectOperation, 'op' | 'layoutId' | 'parentObjectId'>;

export interface UpsertLayoutObjectOperation extends DesignExtensionOperation, LayoutObjectAttributes {
  readonly op: 'upsert_layout_object';
  readonly handle?: string;
  readonly layoutId: IdOrHandle;
  readonly kind: LayoutObjectKind;
  readonly name?: string;
  /** Absolute layout coordinates (points), also for objects placed inside a parent. */
  readonly bounds: BoundsSpec;
  /** Place inside a portal, group, tab/slide panel or popover (a tab/slide control picks `panelIndex`, a popover button its popover). */
  readonly parentObjectId?: IdOrHandle;
  readonly panelIndex?: number;
  // field
  readonly occurrenceId?: IdOrHandle;
  readonly fieldId?: IdOrHandle;
  // button / popover-button label; text: `text` (label accepted as fallback)
  readonly label?: string;
  readonly text?: string;
  readonly scriptId?: IdOrHandle;
  readonly scriptParameterFormula?: string;
  // graphic
  readonly imageId?: number;
  // web viewer
  readonly urlFormula?: string;
  readonly allowInteraction?: boolean;
  readonly showProgress?: boolean;
  readonly showStatus?: boolean;
  readonly autoEncode?: boolean;
  // chart
  readonly chartType?: 'column' | 'stacked-column' | 'bar' | 'stacked-bar' | 'line' | 'area' | 'pie' | 'scatter' | 'bubble';
  readonly dataSource?: 'found-set' | 'delimited' | 'record' | 'related';
  readonly relatedOccurrenceId?: IdOrHandle;
  readonly summarized?: boolean;
  readonly titleFormula?: string;
  readonly xAxisTitleFormula?: string;
  readonly yAxisTitleFormula?: string;
  readonly xFormula?: string;
  readonly series?: readonly { readonly yFormula: string; readonly nameFormula?: string; readonly xFormula?: string; readonly radiusFormula?: string }[];
  // portal
  readonly rows?: number;
  readonly scrollBar?: 'always' | 'whenScrolling' | 'never';
  readonly allowDelete?: boolean;
  readonly alternateRowState?: boolean;
  readonly activeRowState?: boolean;
  readonly filterFormula?: string;
  readonly sort?: readonly { readonly fieldId: IdOrHandle; readonly order: 'asc' | 'desc' }[];
  readonly children?: readonly LayoutChildSpec[];
  // tab / slide control
  readonly panels?: readonly { readonly title?: string; readonly handle?: string; readonly children?: readonly LayoutChildSpec[] }[];
  readonly tabHeight?: number;
  // popover button
  readonly popoverTitle?: string;
  readonly popoverBounds?: BoundsSpec;
  readonly popoverChildren?: readonly LayoutChildSpec[];
  // button bar
  readonly segments?: readonly { readonly label: string; readonly handle?: string; readonly scriptId?: IdOrHandle; readonly scriptParameterFormula?: string }[];
}

function handleUpsertLayoutObject(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as UpsertLayoutObjectOperation;
  const layoutId = ctx.resolveId(op.layoutId, 'layoutId');
  const { info, node: layNode } = requireLayout(ctx, layoutId);
  if (!SUPPORTED_KINDS.has(op.kind as string)) {
    ctx.fail('unsupported', 'unsupported-layout-object-kind', `layout object kind "${String(op.kind)}" is not supported (supported: ${[...SUPPORTED_KINDS].join(', ')})`);
  }
  const bounds = validateBounds(op.bounds, ctx, 'bounds', op.kind === 'line');
  const objName = validateObjectName(ctx, op.name);

  const L = encPathInt(layoutId);
  const edits: CatalogEdit[] = ctx.edits;
  const state = getLayoutBlobState(ctx, layoutId, layNode);
  const blob7 = state.blob;
  const ed = new BlobEditor(blob7);
  const c: ObjCtx = { ctx, layoutId, L, layNode, info, state, ed };

  const parentId = op.parentObjectId !== undefined ? resolveParent(c, op.parentObjectId, op.panelIndex) : undefined;
  const origin = parentId !== undefined ? ed.childOrigin(parentId) : { top: 0, left: 0 };
  const rel = { top: bounds.top - origin.top, left: bounds.left - origin.left, bottom: bounds.bottom - origin.top, right: bounds.right - origin.left };

  const objId = ++state.maxObjId;
  ctx.registerHandle(op.handle, objId);
  const O = encPathInt(objId);
  const SO = encodeSerialKey(objId);
  const companionPath = companionPathOf(L, objId);
  const extra: Record<string, unknown> = {};
  const nested: { parent: number; specs: readonly LayoutChildSpec[] }[] = [];
  const subObjects: [number, Buffer][] = [];
  let newObjMsg: Buffer;

  switch (op.kind) {
    case 'field': {
      if (op.fieldId === undefined) {
        ctx.fail('validation-error', 'missing-field-id', 'field layout object requires fieldId');
      }
      const occId = op.occurrenceId !== undefined ? ctx.resolveId(op.occurrenceId, 'occurrenceId') : info.occurrenceId;
      if (occId === undefined) ctx.fail('validation-error', 'missing-occurrence-id', 'layout has no base occurrence; specify occurrenceId');
      const occ = ctx.occurrences.get(occId);
      if (!occ) ctx.fail('validation-error', 'unknown-occurrence', `occurrence ${occId} does not exist`);
      const table = ctx.tables.get(occ.tableId);
      const fieldId = ctx.resolveId(op.fieldId, 'fieldId');
      const field = table?.fields.get(fieldId);
      if (!field) ctx.fail('validation-error', 'unknown-field', `field ${fieldId} does not exist on table "${table?.name ?? occ.tableId}"`);

      const styleBytes = findDefaultStyleBytes(blob7, 1, 61);
      const fieldRefMsg = Buffer.concat([
        pbVarint(1, TO_BASE + occId),
        pbVarint(2, fieldId),
        pbVarint(3, 1), // repetition 1
      ]);
      const fieldObjMsg = Buffer.concat([
        pbVarint(1, 131296), // enter in browse + find (observed on existing PortalSec fields)
        pbBytes(2, fieldRefMsg),
        pbVarint(3, 1),
        pbVarint(4, 0),
        pbVarint(5, 0), // Edit Box
        pbVarint(7, 1),
        pbVarint(8, 1),
      ]);
      newObjMsg = Buffer.concat([
        pbVarint(1, 1), // type 1 = Field
        pbVarint(2, objId),
        pbVarint(3, 1879195648),
        pbBytes(4, encodeBounds(rel)),
        pbBytes(5, styleBytes),
        pbBytes(8, fieldObjMsg),
      ]);
      edits.push(
        { op: 'put', path: companionPath, key: { kind: 'kv', key: 13 }, data: Buffer.of(0x00, 0x00) },
        { op: 'put', path: companionPath, key: { kind: 'kv', key: 216 }, data: randomUuid16() },
        { op: 'put', path: companionPath, key: { kind: 'kv', key: 217 }, data: randomUuid16() },
      );
      // Add object id to layout field-reference index [4, 5, L, 1, D(occId), P(fieldId)] data => P(objId)
      edits.push({
        op: 'put',
        path: [P(4), P(5), L, P(1), encodeToSeg(occId), encPathInt(fieldId)],
        key: { kind: 'data', matchData: O },
        data: O,
      });
      break;
    }
    case 'button': {
      // Perform Script or action-less button (scriptId is optional so developers can wire actions later)
      const labelText = typeof op.label === 'string' && op.label.length > 0 ? op.label : objName || 'Button';
      const styleBytes = findDefaultStyleBytes(blob7, 10, 80);
      const btnMsg = buildButtonAction(c, objId, op.scriptId, op.scriptParameterFormula);
      newObjMsg = Buffer.concat([
        pbVarint(1, 10), // type 10 = Button
        pbVarint(2, objId),
        pbVarint(3, 805306368),
        pbBytes(4, encodeBounds(rel)),
        pbBytes(5, styleBytes),
        pbBytes(16, btnMsg),
      ]);
      putLabelCalc(c, objId, labelText, 'button label');
      edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 13 }, data: Buffer.of(0x00, 0x00) });
      uuidEdits(c, objId);
      break;
    }
    case 'text': {
      const text = op.text ?? op.label;
      if (typeof text !== 'string' || text.length === 0 || text.length > 30000) {
        ctx.fail('validation-error', 'invalid-text', 'text object requires text (1..30000 characters)');
      }
      newObjMsg = baseObjectMsg(2, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 2, 70), [pbBytes(7, pbVarint(1, 2))]);
      edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 13 }, data: Buffer.of(0x00, 0x0c) });
      emitTextOrLong(ctx, companionPath, undefined, 1, encodeTextOr(ctx, text, 'text'));
      uuidEdits(c, objId, false);
      break;
    }
    case 'graphic': {
      if (typeof op.imageId !== 'number' || !Number.isInteger(op.imageId) || op.imageId < 1) {
        ctx.fail('validation-error', 'invalid-image-id', 'graphic object requires a positive integer imageId');
      }
      newObjMsg = baseObjectMsg(3, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 3, 55), [
        pbBytes(10, pbVarint(1, op.imageId)),
      ]);
      uuidEdits(c, objId, false);
      extra.imageId = op.imageId;
      break;
    }
    case 'group': {
      newObjMsg = baseObjectMsg(8, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 8, 54), []);
      uuidEdits(c, objId, false);
      if (op.children?.length) nested.push({ parent: objId, specs: op.children });
      break;
    }
    case 'rectangle':
    case 'rounded-rectangle':
    case 'oval':
    case 'line': {
      const [type, element] = SHAPE_TYPES[op.kind];
      newObjMsg = baseObjectMsg(type, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, type, element), [
        pbBytes(9, Buffer.concat([pbVarint(1, type), pbVarint(2, 0)])),
      ]);
      uuidEdits(c, objId, false);
      break;
    }
    case 'web-viewer': {
      const urlCompiled = compileLayoutCalc(ctx, op.urlFormula, info.occurrenceId, 'web viewer URL');
      const flags = webViewerFlags({
        ...WEB_VIEWER_DEFAULTS,
        ...(op.allowInteraction !== undefined ? { interaction: !!op.allowInteraction } : {}),
        ...(op.showProgress !== undefined ? { progressBar: !!op.showProgress } : {}),
        ...(op.showStatus !== undefined ? { statusMessages: !!op.showStatus } : {}),
        ...(op.autoEncode !== undefined ? { encodeUrl: !!op.autoEncode } : {}),
      });
      newObjMsg = baseObjectMsg(13, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 13, 86), [
        pbBytes(11, Buffer.concat([pbVarint(1, 0x57454256), pbVarint(2, 0), pbVarint(3, flags)])),
      ]);
      edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 13 }, data: Buffer.of(0x00, 0x10) });
      putCalcAt(ctx, [...companionPath, slotKey(128), P(5)], urlCompiled, undefined);
      uuidEdits(c, objId, false);
      break;
    }
    case 'chart': {
      const chartType = op.chartType ?? 'column';
      const typeCode = CHART_TYPE_CODES[chartType];
      if (typeCode === undefined) {
        ctx.fail('validation-error', 'invalid-chart-type', `chartType must be one of ${Object.keys(CHART_TYPE_CODES).join(', ')}`);
      }
      const dataSource = op.dataSource ?? 'found-set';
      const sourceCode = dataSource === 'related' ? 3 : dataSource === 'found-set' ? 2 : (dataSource === 'delimited' || dataSource === 'record') ? 1 : 0;
      if (!sourceCode) {
        ctx.fail('validation-error', 'invalid-chart-data-source', "dataSource must be 'found-set', 'delimited', 'record', or 'related'");
      }
      const series = op.series;
      if (!Array.isArray(series) || series.length < 1 || series.length > 32) {
        ctx.fail('validation-error', 'invalid-chart-series', 'chart requires series array with 1..32 entries');
      }
      let relOccId: number | undefined;
      if (sourceCode === 3) {
        if (op.relatedOccurrenceId === undefined) ctx.fail('validation-error', 'missing-related-occurrence', 'related chart requires relatedOccurrenceId');
        relOccId = ctx.resolveId(op.relatedOccurrenceId, 'relatedOccurrenceId');
        if (!ctx.occurrences.get(relOccId)) ctx.fail('validation-error', 'unknown-occurrence', `occurrence ${relOccId} does not exist`);
      }
      const formulaOccId = relOccId ?? info.occurrenceId;
      // Build 1110-byte Chart Setup descriptor matching readChart() / decodeChartSpec()
      const desc = Buffer.alloc(1110);
      desc.writeUInt32BE(typeCode, 8);
      // White background gradient (offsets 44 & 48)
      desc.set([255, 255, 255, 255, 255, 255, 255, 255], 44);
      if (sourceCode === 2 && op.summarized) desc.writeUInt32BE(3, 113);
      desc.writeUInt32BE(sourceCode, 117);
      if (relOccId !== undefined) {
        const toBytes = encPathInt(relOccId);
        desc[122] = 0x04;
        desc[123] = toBytes.length;
        toBytes.copy(desc, 124);
      }
      const font = 132;
      for (const off of [0, 40, 61, 101, 122, 147]) {
        desc.writeUInt32BE(13, font + off);
        desc.writeUInt32BE(off === 0 ? 14 : 11, font + off + 8);
        desc.set([34, 34, 34, 255], font + off + 12);
      }
      desc.writeUInt32BE(series.length, font + 164);

      newObjMsg = baseObjectMsg(13, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 13, 86), [
        pbBytes(11, Buffer.concat([pbVarint(1, 0x43485254), pbVarint(2, 0), pbVarint(3, 0)])),
      ]);
      edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 13 }, data: Buffer.of(0x00, 0x10) });
      // Write descriptor as long value at [companionPath, slotKey(139), slotKey(138)]
      const descPath = [...companionPath, slotKey(139), slotKey(138)];
      edits.push({ op: 'put', path: descPath, key: { kind: 'kv', key: 0 }, data: u32be(desc.length) });
      for (let off = 0, part = 1; off < desc.length; off += 1000, part++) {
        const chunk = desc.subarray(off, Math.min(off + 1000, desc.length));
        edits.push({ op: 'put', path: descPath, key: chunk.length > 255 ? { kind: 'segment', index: part } : { kind: 'kv', key: part }, data: chunk });
      }
      const putSlot = (slotNum: number, formula: string | undefined, what: string, occ = info.occurrenceId) => {
        if (formula === undefined || formula === '') return;
        putCalcAt(ctx, [...companionPath, slotKey(slotNum), P(5)], compileLayoutCalc(ctx, formula, occ, what), undefined);
      };
      putSlot(128, op.titleFormula, 'chart title');
      putSlot(129, op.xAxisTitleFormula, 'chart x-axis title');
      putSlot(130, op.yAxisTitleFormula, 'chart y-axis title');
      putSlot(131, op.xFormula, 'chart categories', formulaOccId);
      const isXY = chartType === 'scatter' || chartType === 'bubble';
      for (let i = 0; i < series.length; i++) {
        const s = series[i];
        if (!s || typeof s.yFormula !== 'string' || !s.yFormula.length) {
          ctx.fail('validation-error', 'invalid-chart-series', `series[${i}] requires yFormula`);
        }
        putSlot(133 + 2 * i, s.yFormula, `chart series ${i} data`, formulaOccId);
        putSlot(134 + 2 * i, s.nameFormula, `chart series ${i} name`);
        if (isXY) {
          if (typeof s.xFormula !== 'string' || !s.xFormula.length) {
            ctx.fail('validation-error', 'invalid-chart-series', `series[${i}] requires xFormula for ${chartType} charts`);
          }
          putSlot(133 + 2 * series.length + 2 * i, s.xFormula, `chart series ${i} x`, formulaOccId);
        }
        if (chartType === 'bubble') {
          if (typeof s.radiusFormula !== 'string' || !s.radiusFormula.length) {
            ctx.fail('validation-error', 'invalid-chart-series', `series[${i}] requires radiusFormula for bubble charts`);
          }
          putSlot(133 + 4 * series.length + 2 * i, s.radiusFormula, `chart series ${i} radius`, formulaOccId);
        }
      }
      uuidEdits(c, objId, false);
      extra.chartType = chartType;
      extra.dataSource = dataSource;
      break;
    }
    case 'portal': {
      if (op.occurrenceId === undefined) ctx.fail('validation-error', 'missing-occurrence-id', 'portal requires occurrenceId');
      const occId = ctx.resolveId(op.occurrenceId, 'occurrenceId');
      if (!ctx.occurrences.get(occId)) ctx.fail('validation-error', 'unknown-occurrence', `occurrence ${occId} does not exist`);
      const rows = op.rows ?? 1;
      if (!Number.isInteger(rows) || rows < 1 || rows > 500) ctx.fail('validation-error', 'invalid-portal-rows', 'rows must be an integer 1..500');
      const scroll = op.scrollBar ?? 'always';
      if (!['always', 'whenScrolling', 'never'].includes(scroll)) ctx.fail('validation-error', 'invalid-portal-scroll-bar', "scrollBar must be 'always', 'whenScrolling' or 'never'");
      // Portal Setup flags: 1 vertical scrolling, 4 deletion, 8 sort, 0x80 filter, 0x100 scroll bar only while scrolling.
      // 0x10 is set on every FileMaker-written portal sampled (PortalSec, Flicks' alternating-row portal) and is taken
      // as "use alternate row state"; 0x20 for "use active row state" is a HYPOTHESIS (no sample has it).
      let flags = 0;
      if (scroll !== 'never') flags |= 1;
      if (scroll === 'whenScrolling') flags |= 0x100;
      if (op.allowDelete) flags |= 4;
      if (op.alternateRowState !== false) flags |= 0x10;
      if (op.activeRowState === true) flags |= 0x20;
      if (op.sort !== undefined) {
        flags |= 8;
        edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 10 }, data: portalSortBytes(c, occId, op.sort) });
      }
      if (op.filterFormula !== undefined) {
        flags |= 0x80;
        putCalcAt(ctx, [...companionPath, KEY_PORTAL_FILTER], compileLayoutCalc(ctx, op.filterFormula, info.occurrenceId, 'portal filter'), undefined);
      }
      newObjMsg = baseObjectMsg(9, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 9, 83), [
        pbBytes(15, Buffer.concat([pbVarint(1, 0), pbVarint(2, TO_BASE + occId), pbVarint(3, flags), pbVarint(5, 1), pbVarint(6, rows), pbVarint(7, 1)])),
      ]);
      edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 13 }, data: Buffer.of(0x00, 0x00) });
      uuidEdits(c, objId);
      if (op.children?.length) nested.push({ parent: objId, specs: op.children });
      extra.occurrenceId = occId;
      break;
    }
    case 'tab-control':
    case 'slide-control': {
      const isTab = op.kind === 'tab-control';
      const panels = op.panels;
      if (!Array.isArray(panels) || panels.length < 1 || panels.length > 50) ctx.fail('validation-error', 'invalid-panels', 'panels must be an array of 1..50 panels');
      const w = rel.right - rel.left;
      const h = rel.bottom - rel.top;
      const panelIds: number[] = [];
      const panelResults: { id: number; title?: string; handle?: string }[] = [];
      let tabLeft = 0;
      for (const [i, p] of panels.entries()) {
        const pid = ++state.maxObjId;
        ctx.registerHandle(p?.handle, pid);
        panelIds.push(pid);
        const pRel = { top: 0, left: 0, bottom: h, right: w };
        const pComp = companionPathOf(L, pid);
        if (isTab) {
          const title = p?.title ?? `Panel ${i + 1}`;
          if (typeof title !== 'string' || title.length === 0 || title.length > 200) ctx.fail('validation-error', 'invalid-panel-title', 'panel titles must be 1..200 characters');
          const tabWidth = Math.max(60, Math.round(title.length * 7 + 30));
          subObjects.push([pid, baseObjectMsg(12, pid, PANEL_FLAGS, pRel, findDefaultStyleBytes(blob7, 12, 82), [
            pbBytes(14, Buffer.concat([pbVarint(1, 0), pbVarint(2, tabLeft), pbVarint(3, tabWidth), pbVarint(4, 0)])),
          ])]);
          tabLeft += tabWidth;
          emitTextOrLong(ctx, pComp, undefined, 1, encodeTextOr(ctx, title, 'panel title'));
          putLabelCalc(c, pid, title, 'panel title');
          panelResults.push({ id: pid, title, ...(p?.handle ? { handle: p.handle } : {}) });
        } else {
          subObjects.push([pid, baseObjectMsg(17, pid, PANEL_FLAGS, pRel, findDefaultStyleBytes(blob7, 17, 92), [])]);
          panelResults.push({ id: pid, ...(p?.title ? { title: p.title } : {}), ...(p?.handle ? { handle: p.handle } : {}) });
        }
        edits.push({ op: 'put', path: pComp, key: { kind: 'kv', key: 216 }, data: randomUuid16() });
        if (p?.children?.length) nested.push({ parent: pid, specs: p.children });
      }
      const kids = panelIds.map((pid) => pbVarint(6, pid));
      if (isTab) {
        const tabHeight = op.tabHeight ?? 21;
        if (!Number.isInteger(tabHeight) || tabHeight < 8 || tabHeight > 200) ctx.fail('validation-error', 'invalid-tab-height', 'tabHeight must be an integer 8..200');
        newObjMsg = baseObjectMsg(11, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 11, 81), [
          ...kids,
          pbBytes(13, Buffer.concat([pbVarint(1, 8), pbVarint(2, 0), pbVarint(3, tabHeight), pbVarint(5, panelIds[0])])),
        ]);
        edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 13 }, data: Buffer.of(0x00, 0x0c) });
      } else {
        newObjMsg = baseObjectMsg(16, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 16, 91), [...kids, pbBytes(19, pbVarint(1, 0))]);
      }
      uuidEdits(c, objId, false);
      extra.panels = panelResults;
      break;
    }
    case 'popover-button': {
      const label = typeof op.label === 'string' && op.label.length > 0 ? op.label : objName || 'Popover';
      const popId = ++state.maxObjId;
      const popAbs = op.popoverBounds !== undefined
        ? validateBounds(op.popoverBounds, ctx, 'popoverBounds')
        : { top: bounds.bottom + 4, left: bounds.left, bottom: bounds.bottom + 204, right: bounds.left + 300 };
      // The popover is the popover button's child: positioned from the button's top left corner.
      const popRel = { top: popAbs.top - bounds.top, left: popAbs.left - bounds.left, bottom: popAbs.bottom - bounds.top, right: popAbs.right - bounds.left };
      const title = op.popoverTitle;
      if (title !== undefined && (typeof title !== 'string' || title.length > 200)) ctx.fail('validation-error', 'invalid-popover-title', 'popoverTitle must be a string of at most 200 characters');
      subObjects.push([popId, baseObjectMsg(15, popId, DEFAULT_FLAGS, popRel, findDefaultStyleBytes(blob7, 15, 89), [
        pbBytes(18, pbVarint(1, title ? 0 : 2)),
      ])]);
      if (title) putLabelCalc(c, popId, title, 'popover title');
      ctx.edits.push({ op: 'put', path: companionPathOf(L, popId), key: { kind: 'kv', key: 216 }, data: randomUuid16() });
      newObjMsg = baseObjectMsg(14, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 14, 80), [
        pbVarint(6, popId),
        pbBytes(17, Buffer.concat([pbVarint(1, 0), pbVarint(2, 0), pbVarint(3, popId), pbVarint(5, 8), pbVarint(6, 0)])),
      ]);
      putLabelCalc(c, objId, label, 'popover button label');
      uuidEdits(c, objId, false);
      if (op.popoverChildren?.length) nested.push({ parent: popId, specs: op.popoverChildren });
      extra.popoverId = popId;
      break;
    }
    case 'button-bar': {
      const segs = op.segments;
      if (!Array.isArray(segs) || segs.length < 1 || segs.length > 50) ctx.fail('validation-error', 'invalid-segments', 'segments must be an array of 1..50 segments');
      const w = rel.right - rel.left;
      const segH = (rel.bottom - rel.top) / segs.length;
      const segIds: number[] = [];
      const segResults: { id: number; label: string; handle?: string }[] = [];
      for (const [i, s] of segs.entries()) {
        if (!s || typeof s.label !== 'string' || s.label.length === 0 || s.label.length > 200) ctx.fail('validation-error', 'invalid-segment-label', 'each segment needs a label of 1..200 characters');
        const sid = ++state.maxObjId;
        ctx.registerHandle(s.handle, sid);
        segIds.push(sid);
        // Segments are stored stacked top to bottom in the bar (the reader lays wide bars out left to right).
        const sRel = { top: i * segH, left: 0, bottom: (i + 1) * segH, right: w };
        const btnMsg = buildButtonAction(c, sid, s.scriptId, s.scriptParameterFormula);
        subObjects.push([sid, baseObjectMsg(10, sid, DEFAULT_FLAGS, sRel, findDefaultStyleBytes(blob7, 10, 79), [pbBytes(16, btnMsg)])]);
        putLabelCalc(c, sid, s.label, 'segment label');
        ctx.edits.push({ op: 'put', path: companionPathOf(L, sid), key: { kind: 'kv', key: 216 }, data: randomUuid16() });
        segResults.push({ id: sid, label: s.label, ...(s.handle ? { handle: s.handle } : {}) });
      }
      newObjMsg = baseObjectMsg(18, objId, DEFAULT_FLAGS, rel, findDefaultStyleBytes(blob7, 18, 78), [
        ...segIds.map((sid) => pbVarint(6, sid)),
        pbBytes(21, pbVarint(1, 1)), // active segment: none
      ]);
      uuidEdits(c, objId, false);
      extra.segments = segResults;
      break;
    }
    default:
      ctx.fail('unsupported', 'unsupported-layout-object-kind', `layout object kind "${String(op.kind)}" is not supported`);
  }

  if (objName.length > 0) {
    edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 16 }, data: encodeText(objName) });
  }
  ed.add(objId, newObjMsg);
  for (const [id, msg] of subObjects) ed.add(id, msg);
  if (parentId !== undefined) ed.setChildren(parentId, [...ed.children(parentId), objId]);
  else ed.setTop([...ed.top, objId]);

  applyCommonAttributes(c, objId, op);

  edits.push({ op: 'put', path: [P(4), P(5), L, P(5)], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(state.maxObjId) });
  if (objName.length > 0) {
    const cw = catalogCollationWeights(objName);
    edits.push({
      op: 'put',
      path: [P(4), P(5), L, P(8)],
      key: { kind: 'kvlong', key: Buffer.concat([cw, P(0, 0, 0)]) },
      data: SO,
    });
  }
  state.objectNames.set(objId, objName.length > 0 ? objName : undefined);
  emitLayoutBlobEdits(ctx, L, state, ed.build(), true);

  ctx.results.push({
    op: 'upsert_layout_object',
    ...(op.handle ? { handle: op.handle } : {}),
    id: objId,
    layoutId,
    objectId: objId,
    ...(objName ? { name: objName } : {}),
    ...(op.kind !== 'field' && op.kind !== 'button' ? { kind: op.kind } : {}),
    ...(parentId !== undefined ? { parentObjectId: parentId } : {}),
    ...extra,
  } as unknown as (typeof ctx.results)[number]);

  for (const n of nested) {
    for (const spec of n.specs) {
      handleUpsertLayoutObject({ ...(spec as object), op: 'upsert_layout_object', layoutId, parentObjectId: n.parent } as DesignExtensionOperation, ctx);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// update_layout_object
// ---------------------------------------------------------------------------------------------------------------

export interface UpdateLayoutObjectOperation extends DesignExtensionOperation, LayoutObjectAttributes {
  readonly op: 'update_layout_object';
  readonly layoutId: IdOrHandle;
  readonly objectId: IdOrHandle;
  readonly name?: string;
  /** Absolute layout coordinates (nested objects are converted to their parent's coordinates). */
  readonly bounds?: BoundsSpec;
  readonly label?: string;
  readonly text?: string;
  readonly imageId?: number;
  readonly scriptId?: IdOrHandle;
  readonly scriptParameterFormula?: string;
  // web viewer updates
  readonly urlFormula?: string;
  readonly allowInteraction?: boolean;
  readonly showProgress?: boolean;
  readonly showStatus?: boolean;
  readonly autoEncode?: boolean;
  // chart
  readonly chartType?: 'column' | 'stacked-column' | 'bar' | 'stacked-bar' | 'line' | 'area' | 'pie' | 'scatter' | 'bubble';
  readonly dataSource?: 'found-set' | 'delimited' | 'record' | 'related';
  readonly relatedOccurrenceId?: IdOrHandle;
  readonly summarized?: boolean;
  readonly titleFormula?: string;
  readonly xAxisTitleFormula?: string;
  readonly yAxisTitleFormula?: string;
  readonly xFormula?: string;
  readonly series?: readonly { readonly yFormula: string; readonly nameFormula?: string; readonly xFormula?: string; readonly radiusFormula?: string }[];
  // portal updates
  readonly rows?: number;
  readonly scrollBar?: 'always' | 'whenScrolling' | 'never';
  readonly allowDelete?: boolean;
  readonly alternateRowState?: boolean;
  readonly activeRowState?: boolean;
  readonly filterFormula?: string | null;
  readonly sort?: readonly { readonly fieldId: IdOrHandle; readonly order: 'asc' | 'desc' }[] | null;
  // popover updates
  readonly popoverTitle?: string | null;
}

function handleUpdateLayoutObject(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as UpdateLayoutObjectOperation;
  const layoutId = ctx.resolveId(op.layoutId, 'layoutId');
  const objectId = ctx.resolveId(op.objectId, 'objectId');
  const { info, node: layNode } = requireLayout(ctx, layoutId);
  const hasTypeSpecificUpdate =
    op.text !== undefined ||
    op.imageId !== undefined ||
    op.urlFormula !== undefined ||
    op.allowInteraction !== undefined ||
    op.showProgress !== undefined ||
    op.showStatus !== undefined ||
    op.autoEncode !== undefined ||
    op.rows !== undefined ||
    op.scrollBar !== undefined ||
    op.allowDelete !== undefined ||
    op.alternateRowState !== undefined ||
    op.activeRowState !== undefined ||
    op.filterFormula !== undefined ||
    op.sort !== undefined ||
    op.popoverTitle !== undefined;
  if (
    op.name === undefined &&
    op.bounds === undefined &&
    op.label === undefined &&
    op.scriptId === undefined &&
    op.scriptParameterFormula === undefined &&
    !hasTypeSpecificUpdate &&
    ATTRIBUTE_KEYS.every((k) => op[k] === undefined)
  ) {
    ctx.fail(
      'validation-error',
      'empty-layout-object-update',
      `update_layout_object requires at least one of name, bounds, label, text, imageId, scriptId, scriptParameterFormula, urlFormula, portal/popover options, or ${ATTRIBUTE_KEYS.join(', ')}`,
    );
  }

  const L = encPathInt(layoutId);
  const state = getLayoutBlobState(ctx, layoutId, layNode);
  const ed = new BlobEditor(state.blob);
  if (!ed.has(objectId)) {
    ctx.fail('validation-error', 'unknown-layout-object', `object ${objectId} does not exist on layout ${layoutId}`);
  }
  const c: ObjCtx = { ctx, layoutId, L, layNode, info, state, ed };
  const objType = ed.type(objectId);

  const SO = encodeSerialKey(objectId);
  const companionPath = companionPathOf(L, objectId);
  const companionNode = layNode.child(5)?.child(objectId);

  if (op.bounds !== undefined) {
    const bounds = validateBounds(op.bounds, ctx, 'bounds', objType === 4);
    const o = ed.originFor(objectId);
    const rel = { top: bounds.top - o.top, left: bounds.left - o.left, bottom: bounds.bottom - o.top, right: bounds.right - o.left };
    ed.set(objectId, replacePbField(ed.msg(objectId), 4, pbBytes(4, encodeBounds(rel))));
  }

  if (op.scriptId !== undefined || op.scriptParameterFormula !== undefined) {
    const actionFieldNum = objType === 10 ? 16 : objType === 8 ? 12 : objType === 14 ? 17 : 0;
    if (!actionFieldNum) {
      ctx.fail('unsupported', 'unsupported-layout-object-action', `object ${objectId} (type ${objType}) is not a button`);
    }
    if (op.scriptId === null) {
      // Clear button action (revert to action-less button)
      const clearedAction = Buffer.concat([pbVarint(1, 0), pbVarint(2, 0), pbVarint(5, 8), pbVarint(6, 0)]);
      ed.set(objectId, replacePbField(ed.msg(objectId), actionFieldNum, pbBytes(actionFieldNum, clearedAction)));
    } else {
    const objPb = Pb.parse(ed.msg(objectId));
    let actionRaw = objPb?.bytes(actionFieldNum) ? Buffer.from(objPb.bytes(actionFieldNum)!) : undefined;
    const stepRawExisting = actionRaw ? Pb.parse(actionRaw)?.bytes(3) : undefined;
    let stepPb = stepRawExisting ? Pb.parse(stepRawExisting) : undefined;
    let stepRaw = stepRawExisting ? Buffer.from(stepRawExisting) : undefined;
    if ((!actionRaw || !stepRaw || stepPb?.num(1) !== 1) && op.scriptId !== undefined) {
      // A button (or button bar segment / popover) without a Perform Script action gets a new Perform Script step.
      stepRaw = Buffer.concat([pbVarint(1, 1), pbVarint(2, 0), pbVarint(3, 64), pbBytes(4, Buffer.alloc(14))]);
      stepPb = Pb.parse(stepRaw);
      actionRaw = actionRaw ?? Buffer.concat([pbVarint(1, 0), pbVarint(2, 0), pbVarint(5, 8), pbVarint(6, 0)]);
    }
    if (!actionRaw || !stepRaw || stepPb?.num(1) !== 1) {
      ctx.fail('unsupported', 'unsupported-button-action', `object ${objectId} does not have a Perform Script button action`);
    }

    let newStepMsg = Buffer.from(stepRaw);
    let stepChanged = !stepRawExisting || stepPb?.num(1) !== 1;

    if (op.scriptId !== undefined) {
      if (companionNode?.child(17)?.kv.has(32)) {
        ctx.fail('unsupported', 'external-script-button-unsupported', `object ${objectId} targets an external-file script; updating scriptId is only supported for local scripts`);
      }
      const scriptId = ctx.resolveId(op.scriptId, 'scriptId');
      if (!scriptExists(ctx, scriptId)) {
        ctx.fail('validation-error', 'unknown-script', `script ${scriptId} does not exist`);
      }
      const oldF4 = stepPb!.bytes(4);
      const sSer = encodeSerialKey(scriptId);
      const paramBytes = Buffer.alloc(Math.max(14, oldF4?.length ?? 14));
      if (1 + sSer.length > paramBytes.length) {
        ctx.fail('unsupported', 'script-id-too-large', `scriptId ${scriptId} exceeds button action parameter buffer`);
      }
      paramBytes[0] = sSer.length;
      sSer.copy(paramBytes, 1);
      newStepMsg = replacePbField(newStepMsg, 4, pbBytes(4, paramBytes));
      stepChanged = true;
    }

    if (op.scriptParameterFormula !== undefined) {
      const paramCompiled = compileLayoutCalc(ctx, op.scriptParameterFormula, info.occurrenceId, 'button formula');
      putCalcAt(ctx, [...companionPath, KEY_BUTTON, BUTTON_PARAM_SLOT_128, P(5)], paramCompiled, companionNode?.child(17)?.child(128)?.child(5));
      if (!companionNode?.child(17)?.kv.has(129)) {
        ctx.edits.push({ op: 'put', path: [...companionPath, KEY_BUTTON], key: { kind: 'kv', key: 129, wide: true }, data: Buffer.alloc(4) });
      }
      const existingF3 = stepPb!.num(3) ?? 64;
      if ((existingF3 & 0x4000) === 0) {
        newStepMsg = replacePbField(newStepMsg, 3, pbVarint(3, existingF3 | 0x4000));
        stepChanged = true;
      }
    }

    if (stepChanged) {
      const newActionMsg = replacePbField(Buffer.from(actionRaw), 3, pbBytes(3, newStepMsg));
      ed.set(objectId, replacePbField(ed.msg(objectId), actionFieldNum, pbBytes(actionFieldNum, newActionMsg)));
    }
    }
  }

  const textOrLabel = op.label ?? (objType === 2 ? op.text : undefined);
  if (textOrLabel !== undefined) {
    if (typeof textOrLabel !== 'string' || textOrLabel.length === 0) {
      ctx.fail('validation-error', 'invalid-button-label', 'label/text must be a non-empty string');
    }
    if (objType === 2) {
      // Text objects: inline k1, or the long-text child 1 when the encoded text is longer than an inline value.
      if (textOrLabel.length > 30000) ctx.fail('validation-error', 'invalid-text', 'text must be at most 30000 characters');
      emitTextOrLong(ctx, companionPath, companionNode, 1, encodeTextOr(ctx, textOrLabel, 'label'));
    } else {
      if (textOrLabel.length > 200) ctx.fail('validation-error', 'invalid-button-label', 'label must be a non-empty string (<= 200 chars)');
      if (objType !== 8 && objType !== 10 && objType !== 12 && objType !== 14 && objType !== 15) {
        ctx.fail('unsupported', 'unsupported-label-object-type', `object ${objectId} (type ${objType}) does not support label updates`);
      }
      if (objType === 12) {
        // Tab panels keep the tab title as k1 text and as the child 2 label calculation.
        emitTextOrLong(ctx, companionPath, companionNode, 1, encodeTextOr(ctx, textOrLabel, 'label'));
        putLabelCalc(c, objectId, textOrLabel, 'label');
      } else if (companionNode?.kv.has(1) || companionNode?.children.has(1)) {
        emitTextOrLong(ctx, companionPath, companionNode, 1, encodeTextOr(ctx, textOrLabel, 'label'));
      } else {
        putLabelCalc(c, objectId, textOrLabel, 'label');
      }
    }
  }

  if (op.imageId !== undefined) {
    if (objType !== 3) ctx.fail('unsupported', 'image-id-on-non-graphic', `object ${objectId} is not a graphic`);
    if (typeof op.imageId !== 'number' || !Number.isInteger(op.imageId) || op.imageId < 1) {
      ctx.fail('validation-error', 'invalid-image-id', 'imageId must be a positive integer');
    }
    ed.set(objectId, setPbFieldRecords(ed.msg(objectId), 10, [pbBytes(10, pbVarint(1, op.imageId))]));
  }

  if (
    op.urlFormula !== undefined ||
    op.allowInteraction !== undefined ||
    op.showProgress !== undefined ||
    op.showStatus !== undefined ||
    op.autoEncode !== undefined
  ) {
    if (objType !== 13) ctx.fail('unsupported', 'web-viewer-update-on-non-web-viewer', `object ${objectId} is not a web viewer`);
    if (op.urlFormula !== undefined) {
      const urlCompiled = compileLayoutCalc(ctx, op.urlFormula, info.occurrenceId, 'web viewer URL');
      putCalcAt(ctx, [...companionPath, slotKey(128), P(5)], urlCompiled, companionNode?.child(128)?.child(5));
    }
    if (
      op.allowInteraction !== undefined ||
      op.showProgress !== undefined ||
      op.showStatus !== undefined ||
      op.autoEncode !== undefined
    ) {
      const extPb = Pb.parse(ed.msg(objectId))?.msg(11);
      const curFlags = extPb?.num(3);
      const curOpts = curFlags !== undefined ? webViewerOptions(curFlags) : WEB_VIEWER_DEFAULTS;
      const nextFlags = webViewerFlags({
        ...curOpts,
        ...(op.allowInteraction !== undefined ? { interaction: !!op.allowInteraction } : {}),
        ...(op.showProgress !== undefined ? { progressBar: !!op.showProgress } : {}),
        ...(op.showStatus !== undefined ? { statusMessages: !!op.showStatus } : {}),
        ...(op.autoEncode !== undefined ? { encodeUrl: !!op.autoEncode } : {}),
      });
      const extRaw = Pb.parse(ed.msg(objectId))?.bytes(11);
      const nextExt = extRaw
        ? setPbFieldRecords(Buffer.from(extRaw), 3, [pbVarint(3, nextFlags)])
        : Buffer.concat([pbVarint(1, 0x57454256), pbVarint(2, 0), pbVarint(3, nextFlags)]);
      ed.set(objectId, setPbFieldRecords(ed.msg(objectId), 11, [pbBytes(11, nextExt)]));
    }
  }

  if (
    op.rows !== undefined ||
    op.scrollBar !== undefined ||
    op.allowDelete !== undefined ||
    op.alternateRowState !== undefined ||
    op.activeRowState !== undefined ||
    op.filterFormula !== undefined ||
    op.sort !== undefined
  ) {
    if (objType !== 9) ctx.fail('unsupported', 'portal-update-on-non-portal', `object ${objectId} is not a portal`);
    const pRaw = Pb.parse(ed.msg(objectId))?.bytes(15);
    if (!pRaw) ctx.fail('unsupported', 'unsupported-portal-object', `portal object ${objectId} has no portal message`);
    let pMsg = Buffer.from(pRaw);
    const pPb = Pb.parse(pMsg);
    const rawTo = pPb?.num(2);
    const occId = rawTo !== undefined ? rawTo - TO_BASE : undefined;
    let flags = pPb?.num(3) ?? 0;
    if (op.rows !== undefined) {
      if (!Number.isInteger(op.rows) || op.rows < 1 || op.rows > 500) ctx.fail('validation-error', 'invalid-portal-rows', 'rows must be an integer 1..500');
      pMsg = setPbFieldRecords(pMsg, 6, [pbVarint(6, op.rows)]);
    }
    if (op.scrollBar !== undefined) {
      if (!['always', 'whenScrolling', 'never'].includes(op.scrollBar)) ctx.fail('validation-error', 'invalid-portal-scroll-bar', "scrollBar must be 'always', 'whenScrolling' or 'never'");
      flags = (flags & ~(1 | 0x100)) | (op.scrollBar !== 'never' ? 1 : 0) | (op.scrollBar === 'whenScrolling' ? 0x100 : 0);
    }
    if (op.allowDelete !== undefined) flags = op.allowDelete ? (flags | 4) : (flags & ~4);
    if (op.alternateRowState !== undefined) flags = op.alternateRowState ? (flags | 0x10) : (flags & ~0x10);
    if (op.activeRowState !== undefined) flags = op.activeRowState ? (flags | 0x20) : (flags & ~0x20);
    if (op.filterFormula !== undefined) {
      const fPath = [...companionPath, KEY_PORTAL_FILTER];
      const existingF = companionNode?.child(37);
      if (op.filterFormula === null || op.filterFormula === '') {
        flags &= ~0x80;
        if (calcExistsAt(ctx, fPath, existingF)) deleteCalcAt(ctx, fPath, existingF);
      } else {
        flags |= 0x80;
        putCalcAt(ctx, fPath, compileLayoutCalc(ctx, op.filterFormula, info.occurrenceId, 'portal filter'), existingF);
      }
    }
    if (op.sort !== undefined) {
      if (op.sort === null || op.sort.length === 0) {
        flags &= ~8;
        if (companionNode?.kv.has(10)) ctx.edits.push({ op: 'delete', path: companionPath, key: { kind: 'kv', key: 10 } });
      } else {
        if (occId === undefined) ctx.fail('unsupported', 'unknown-portal-occurrence', `portal ${objectId} has no table occurrence`);
        flags |= 8;
        ctx.edits.push({ op: 'put', path: companionPath, key: { kind: 'kv', key: 10 }, data: portalSortBytes(c, occId, op.sort) });
      }
    }
    pMsg = setPbFieldRecords(pMsg, 3, [pbVarint(3, flags)]);
    ed.set(objectId, setPbFieldRecords(ed.msg(objectId), 15, [pbBytes(15, pMsg)]));
  }

  if (op.popoverTitle !== undefined) {
    const popId = objType === 15 ? objectId : objType === 14 ? Pb.parse(ed.msg(objectId))?.msg(17)?.num(3) : undefined;
    if (popId === undefined || !ed.has(popId) || ed.type(popId) !== 15) {
      ctx.fail('unsupported', 'popover-title-on-non-popover', `object ${objectId} is not a popover or popover button`);
    }
    if (op.popoverTitle === null || op.popoverTitle === '') {
      ed.set(popId, setPbFieldRecords(ed.msg(popId), 18, [pbBytes(18, pbVarint(1, 2))]));
      const tPath = [...companionPathOf(L, popId), P(2)];
      const existingT = layNode.child(5)?.child(popId)?.child(2);
      if (calcExistsAt(ctx, tPath, existingT)) deleteCalcAt(ctx, tPath, existingT);
    } else {
      if (typeof op.popoverTitle !== 'string' || op.popoverTitle.length > 200) {
        ctx.fail('validation-error', 'invalid-popover-title', 'popoverTitle must be a string of at most 200 characters');
      }
      ed.set(popId, setPbFieldRecords(ed.msg(popId), 18, [pbBytes(18, pbVarint(1, 0))]));
      putLabelCalc(c, popId, op.popoverTitle, 'popover title');
    }
  }

  if (op.name !== undefined) {
    if (typeof op.name !== 'string' || op.name.trim() !== op.name || op.name.length > 64) {
      ctx.fail('validation-error', 'invalid-object-name', 'object name must be 0..64 trimmed characters');
    }
    const oldName = getCurrentObjectName(state, layNode, objectId);
    if (oldName && oldName !== op.name) {
      try {
        const oldCw = catalogCollationWeights(oldName);
        ctx.edits.push({
          op: 'delete',
          path: [P(4), P(5), L, P(8)],
          key: { kind: 'kvlong', key: Buffer.concat([oldCw, P(0, 0, 0)]) },
        });
      } catch {
        // Non-ASCII legacy object name cannot be encoded in ASCII collation weights; skip index cleanup.
      }
    }
    if (op.name.length === 0) {
      ctx.edits.push({ op: 'delete', path: companionPath, key: { kind: 'kv', key: 16 } });
      state.objectNames.set(objectId, undefined);
    } else {
      let encodedName: Buffer;
      let cw: Buffer;
      try {
        encodedName = encodeText(op.name);
        cw = catalogCollationWeights(op.name);
      } catch (err) {
        ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : 'unsupported object name');
      }
      ctx.edits.push(
        { op: 'put', path: companionPath, key: { kind: 'kv', key: 16 }, data: encodedName },
        {
          op: 'put',
          path: [P(4), P(5), L, P(8)],
          key: { kind: 'kvlong', key: Buffer.concat([cw, P(0, 0, 0)]) },
          data: SO,
        },
      );
      state.objectNames.set(objectId, op.name);
    }
  }

  applyCommonAttributes(c, objectId, op);

  const newBlob = ed.build();
  emitLayoutBlobEdits(ctx, L, state, newBlob, !newBlob.equals(state.blob));

  ctx.results.push({
    op: 'update_layout_object',
    id: objectId,
    layoutId,
    objectId,
    ...(op.name !== undefined ? { name: op.name } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// delete_layout_object
// ---------------------------------------------------------------------------------------------------------------

export interface DeleteLayoutObjectOperation extends DesignExtensionOperation {
  readonly op: 'delete_layout_object';
  readonly layoutId: IdOrHandle;
  readonly objectId: IdOrHandle;
  /** Required for containers (portal, group, tab/slide control or panel, popover button/popover, button bar): deletes every descendant too. */
  readonly recursive?: boolean;
}

function handleDeleteLayoutObject(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as DeleteLayoutObjectOperation;
  const layoutId = ctx.resolveId(op.layoutId, 'layoutId');
  const objectId = ctx.resolveId(op.objectId, 'objectId');
  const { info, node: layNode } = requireLayout(ctx, layoutId);

  const L = encPathInt(layoutId);
  const state = getLayoutBlobState(ctx, layoutId, layNode);
  const ed = new BlobEditor(state.blob);
  if (!ed.has(objectId)) {
    ctx.fail('validation-error', 'unknown-layout-object', `object ${objectId} does not exist on layout ${layoutId}`);
  }
  const c: ObjCtx = { ctx, layoutId, L, layNode, info, state, ed };
  const objType = ed.type(objectId);
  const recursive = op.recursive === true;
  if (CONTAINER_OBJECT_TYPES.has(objType) && !recursive) {
    ctx.fail('unsupported', 'delete-container-object-unsupported', `cannot delete container layout object ${objectId} (type ${objType}) without recursive: true`);
  }
  const targets = [objectId, ...(recursive ? ed.descendants(objectId) : [])];

  const parentId = ed.isTop(objectId) ? undefined : ed.parentOf(objectId);
  if (parentId !== undefined) ed.setChildren(parentId, ed.children(parentId).filter((k) => k !== objectId));

  const tab = tabOrderOf(c);
  if (tab.ids.some((id) => targets.includes(id))) writeTabOrder(c, tab.ids.filter((id) => !targets.includes(id)));

  for (const t of targets) {
    if (!ed.has(t)) continue;
    const tPb = Pb.parse(ed.msg(t));
    const O = encPathInt(t);
    // A field object (type 1): remove its entry from the layout field-reference index [4, 5, L, 1, D(occId), P(fieldId)].
    if (tPb?.num(1) === 1) {
      const fieldRef = tPb.msg(8)?.msg(2);
      const rawOcc = fieldRef?.num(1);
      const fieldId = fieldRef?.num(2);
      if (rawOcc !== undefined && fieldId !== undefined) {
        const occId = rawOcc >= 0x104080 ? rawOcc - TO_BASE : rawOcc;
        ctx.edits.push({
          op: 'delete',
          path: [P(4), P(5), L, P(1), encodeToSeg(occId), encPathInt(fieldId)],
          key: { kind: 'data', matchData: O },
        });
      }
    }
    // A registered name in [4, 5, L, 8]: clean up its latest planned name index entry.
    const oldName = getCurrentObjectName(state, layNode, t);
    if (oldName) {
      try {
        const oldCw = catalogCollationWeights(oldName);
        ctx.edits.push({
          op: 'delete',
          path: [P(4), P(5), L, P(8)],
          key: { kind: 'kvlong', key: Buffer.concat([oldCw, P(0, 0, 0)]) },
        });
      } catch {
        // Skip non-ASCII index cleanup
      }
    }
    state.objectNames.set(t, undefined);
    // The entire companion subtree [4, 5, L, 5, O] (nothing in it is written by this op).
    ctx.edits.push({ op: 'delete', path: companionPathOf(L, t), key: { kind: 'subtree' } });
    ed.remove(t);
  }

  emitLayoutBlobEdits(ctx, L, state, ed.build(), true);

  ctx.results.push({
    op: 'delete_layout_object',
    id: objectId,
    layoutId,
    objectId,
    ...(recursive ? { deletedObjectIds: targets } : {}),
  } as unknown as (typeof ctx.results)[number]);
}

registerDesignExtension('upsert_layout_object', handleUpsertLayoutObject);
registerDesignExtension('update_layout_object', handleUpdateLayoutObject);
registerDesignExtension('delete_layout_object', handleDeleteLayoutObject);
