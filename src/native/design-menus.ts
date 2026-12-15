// Native .fmp12 writers (Wave 2D) for custom menus (catalog 65) and custom menu sets (catalog 64):
//   upsert_custom_menu, delete_custom_menu, upsert_custom_menu_set, delete_custom_menu_set, set_default_menu_set
//
// Inverts vendor/fmp12-reader/src/menus.ts (menuItems, readCustomMenus). Storage:
//   [65,1]           k0 last id, k4 count, k252 modCount; [65,1,1] name index, [65,1,3] ordinals, [65,1,7] ids
//                    (as every FileMaker copy of the standard menus in fixtures/originals and the Capps file)
//   [65,5,M]         k16 name, k2 based-on (00 00 hi lo 00 00 00 78: the standard menu id, then a tail that is 0x78 in
//                    22 of 24 Capps menus), k3 comment, k7 items, child 37 "install when" (FileMaker writes "1" when
//                    unset), k216 uuid, stamps
//   k7               00 <count>, then per item: 19-byte header (0 kind 00/40/80, 3 override flags, 6-7 command id,
//                    9 shortcut key, 11 modifiers), a marker byte, the item node id [n+1][n][id] (or 00), the
//                    target [n+1][n][id] (or 00: the submenu, or the script of a script-backed item), zero padding up
//                    to marker + 15 + (node id size). Inline kv up to 228 bytes, a segment above.
//   [65,5,M,5,N]     item node: child 16 title formula, child 37 "install when", child 128/5 script parameter
//   [64,1]           k0 last id, k4 count (set 1, FileMaker's standard menus, counted), k24 default set [n][id],
//                    k252 modCount; [64,1,3] ordinals, [64,1,7] ids
//   [64,5,S]         k16 name, k3 comment, k7 00 <count> then [n+1][n][menu id] per menu, k216 uuid, stamps
//
// Item override bits (menus.ts): 0x01 title, 0x02 shortcut, 0x08 action (script). The marker byte and the header
// bytes other than 0, 3, 6, 7, 9 and 11 are not decoded; they are written as 00. No sample file holds a menu item
// record, so the item layout follows the reader only.

import {
  type DesignExtensionOperation,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import { registerDesignExtension } from './design-write.ts';
import {
  cachedNode,
  encodeRef,
  encodeTextOrFail,
  plannedLeaf,
  validateName,
} from './design-schema-ext.ts';
import { buildCalcContextFromPlanning, compileCalcFormula, type CompiledCalc } from './design-calc.ts';
import {
  P5,
  catAddMember,
  catDeleteMember,
  catRename,
  catState,
  catTouch,
  emitCalc,
  failCalc,
  forgetCalcStates,
  newNodeStampEdits,
  pushResult,
  scriptExists,
  touchNodeStampEdits,
  type CatMember,
  type CatState,
} from './design-meta.ts';
import { menuItems } from '../../vendor/fmp12-reader/src/menus.ts';
import { pathValue } from '../../vendor/fmp12-reader/src/chunks.ts';
import type { Node } from '../../vendor/fmp12-reader/src/tree.ts';
import { encodeText, MAX_INLINE_VALUE } from './encode.ts';
import { encPathInt } from './split.ts';

export interface CustomMenuItemSpec {
  readonly kind: 'command' | 'submenu' | 'separator';
  readonly commandId?: number;
  readonly titleFormula?: string;
  readonly installWhenFormula?: string;
  readonly submenuId?: IdOrHandle;
  readonly scriptId?: IdOrHandle;
  readonly parameterFormula?: string;
  readonly shortcut?: { readonly key: string; readonly modifiers: number };
  readonly flags?: number;
}

export interface UpsertCustomMenuOperation {
  readonly op: 'upsert_custom_menu';
  readonly menuId?: IdOrHandle;
  readonly handle?: string;
  readonly name?: string;
  readonly basedOn?: number;
  readonly comment?: string;
  readonly installWhenFormula?: string | null;
  readonly items?: readonly CustomMenuItemSpec[];
}

export interface DeleteCustomMenuOperation {
  readonly op: 'delete_custom_menu';
  readonly menuId: IdOrHandle;
  readonly force?: boolean;
}

export interface UpsertCustomMenuSetOperation {
  readonly op: 'upsert_custom_menu_set';
  readonly menuSetId?: IdOrHandle;
  readonly handle?: string;
  readonly name?: string;
  readonly comment?: string;
  readonly menuIds?: readonly IdOrHandle[];
}

export interface DeleteCustomMenuSetOperation {
  readonly op: 'delete_custom_menu_set';
  readonly menuSetId: IdOrHandle;
}

export interface SetDefaultMenuSetOperation {
  readonly op: 'set_default_menu_set';
  readonly menuSetId: IdOrHandle;
}

const P64 = Buffer.of(64);
const P65 = Buffer.of(65);
const STANDARD_SET = 1;
const KIND_BYTE = { command: 0x00, submenu: 0x40, separator: 0x80 } as const;
const FLAG_TITLE = 0x01;
const FLAG_SHORTCUT = 0x02;
const FLAG_ACTION = 0x08;
const DECODED_FLAGS = FLAG_TITLE | FLAG_SHORTCUT | FLAG_ACTION;
const ITEM_HEADER = 19;
const BASED_ON_TAIL = Buffer.of(0x00, 0x00, 0x00, 0x78);
/** Largest k7 written: one segment as FileMaker keeps inline (larger records would need an undecoded long form). */
const MAX_K7 = 999;

// ---------------------------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------------------------

type MenuMember = CatMember;
type SetMember = CatMember;

function menuState(ctx: DesignPlanningContext): CatState<MenuMember> {
  return catState<MenuMember>(ctx, 65, (id, n) => ({ id, name: n.name ?? '' }));
}

function setState(ctx: DesignPlanningContext): CatState<SetMember> {
  // Set 1 (the standard menus) has a bookkeeping node without a name, or no node at all; it is counted either way.
  return catState<SetMember>(ctx, 64, (id, n) => (n.name !== undefined || id === STANDARD_SET ? { id, name: n.name ?? '' } : undefined), {
    minLastId: STANDARD_SET,
    countFallback: (m) => Math.max(m.size, 1),
  });
}

function menuPath(id: number): Buffer[] {
  return [P65, P5, encPathInt(id)];
}

function setPath(id: number): Buffer[] {
  return [P64, P5, encPathInt(id)];
}

/** Effective k7 bytes of a node (kv or segment) after the pending edits of this transaction. */
function plannedK7(ctx: DesignPlanningContext, path: Buffer[], node: Node | undefined): { bytes?: Buffer; kv: boolean; segment: boolean } {
  const kvP = plannedLeaf(ctx, path, 'kv', 7);
  const segP = plannedLeaf(ctx, path, 'segment', 7);
  const kv = kvP === undefined ? node?.kv.get(7) : kvP ?? undefined;
  const seg = segP === undefined ? node?.segments.get(7) : segP ?? undefined;
  const bytes = kv ?? seg;
  return { ...(bytes ? { bytes: Buffer.from(bytes) } : {}), kv: kv !== undefined, segment: seg !== undefined };
}

/** Writes k7 inline (kv <= 228 bytes, else segment) and drops the other form. */
function emitK7(ctx: DesignPlanningContext, path: Buffer[], node: Node | undefined, bytes: Buffer): void {
  const cur = plannedK7(ctx, path, node);
  if (bytes.length <= MAX_INLINE_VALUE) {
    ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 7 }, data: bytes });
    if (cur.segment) ctx.edits.push({ op: 'delete', path, key: { kind: 'segment', index: 7 } });
  } else {
    ctx.edits.push({ op: 'put', path, key: { kind: 'segment', index: 7 }, data: bytes });
    if (cur.kv) ctx.edits.push({ op: 'delete', path, key: { kind: 'kv', key: 7 } });
  }
}

function emitText(ctx: DesignPlanningContext, path: Buffer[], node: Node | undefined, key: number, text: string | undefined, what: string): void {
  if (text !== undefined && text !== '') {
    ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key }, data: encodeTextOrFail(ctx, text, what) });
    return;
  }
  const p = plannedLeaf(ctx, path, 'kv', key);
  if (p || (p === undefined && node?.kv.has(key))) ctx.edits.push({ op: 'delete', path, key: { kind: 'kv', key } });
}

function compileMenuCalc(ctx: DesignPlanningContext, formula: unknown, what: string): CompiledCalc {
  if (typeof formula !== 'string' || formula.trim() === '') ctx.fail('validation-error', 'invalid-menu-formula', `${what} must be a non-empty formula`);
  try {
    return compileCalcFormula(formula, buildCalcContextFromPlanning(ctx));
  } catch (err) {
    failCalc(ctx, err, what);
  }
}

/** Menu ids a set lists, from its effective k7. */
function setMenuIds(ctx: DesignPlanningContext, setId: number): number[] {
  const node = cachedNode(ctx, 64, 5)?.child(setId);
  const p = plannedLeaf(ctx, setPath(setId), 'kv', 7);
  const raw = p === undefined ? node?.kv.get(7) : p ?? undefined;
  const out: number[] = [];
  for (let at = 2; raw && at < raw.length;) {
    const len = raw[at];
    if (len > 1) {
      const v = pathValue(raw.subarray(at + 2, at + 1 + len));
      if (v !== undefined) out.push(v);
    }
    at += len + 1;
  }
  return out;
}

function encodeSetK7(ids: number[]): Buffer {
  return Buffer.concat([Buffer.of(0x00, ids.length), ...ids.map((id) => encodeRef(encPathInt(id)))]);
}

function plannedDefaultSet(ctx: DesignPlanningContext): number | undefined {
  const p = plannedLeaf(ctx, [P64, Buffer.of(1)], 'kv', 24);
  const raw = p === undefined ? cachedNode(ctx, 64, 1)?.kv.get(24) : p ?? undefined;
  return raw && raw.length > 1 ? pathValue(raw.subarray(1, 1 + raw[0])) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------------------------

interface PlannedItem {
  kind: CustomMenuItemSpec['kind'];
  flags: number;
  commandId: number;
  key: number;
  modifiers: number;
  target?: number;
  node?: number;
  title?: CompiledCalc;
  installWhen?: CompiledCalc;
  parameter?: CompiledCalc;
  summary: Record<string, unknown>;
}

function planItems(ctx: DesignPlanningContext, menuId: number, items: unknown, menus: CatState<MenuMember>): PlannedItem[] {
  if (!Array.isArray(items)) ctx.fail('validation-error', 'invalid-menu-items', 'items must be an array');
  if (items.length > 255) ctx.fail('validation-error', 'invalid-menu-items', 'a menu holds at most 255 items');
  return (items as CustomMenuItemSpec[]).map((spec, i) => {
    const at = `items[${i}]`;
    if (!spec || typeof spec !== 'object' || !(spec.kind in KIND_BYTE)) ctx.fail('validation-error', 'invalid-menu-item-kind', `${at}.kind must be command, submenu or separator`);
    if (spec.flags !== undefined && (!Number.isInteger(spec.flags) || spec.flags < 0 || spec.flags > 0xff)) {
      ctx.fail('validation-error', 'invalid-menu-item-flags', `${at}.flags must be a byte`);
    }
    const item: PlannedItem = { kind: spec.kind, flags: (spec.flags ?? 0) & ~DECODED_FLAGS, commandId: 0, key: 0, modifiers: 0, summary: { kind: spec.kind } };
    if (spec.kind === 'separator') {
      for (const k of ['commandId', 'titleFormula', 'installWhenFormula', 'submenuId', 'scriptId', 'parameterFormula', 'shortcut'] as const) {
        if (spec[k] !== undefined) ctx.fail('validation-error', 'invalid-menu-separator', `${at}: a separator takes no ${k}`);
      }
      return item;
    }
    if (spec.commandId !== undefined) {
      if (spec.kind !== 'command') ctx.fail('validation-error', 'invalid-menu-item', `${at}: commandId is for command items`);
      if (!Number.isInteger(spec.commandId) || spec.commandId < 0 || spec.commandId > 0xffff) ctx.fail('validation-error', 'invalid-menu-command', `${at}.commandId must be 0..65535`);
      item.commandId = spec.commandId;
      item.summary.commandId = spec.commandId;
    }
    if (spec.kind === 'submenu') {
      if (spec.submenuId === undefined) ctx.fail('validation-error', 'invalid-menu-submenu', `${at}: a submenu item needs submenuId`);
      if (spec.scriptId !== undefined || spec.parameterFormula !== undefined) ctx.fail('validation-error', 'invalid-menu-submenu', `${at}: a submenu item cannot run a script`);
      const sub = ctx.resolveId(spec.submenuId, `${at}.submenuId`);
      if (sub === menuId) ctx.fail('validation-error', 'invalid-menu-submenu', `${at}: a menu cannot be its own submenu`);
      if (!menus.members.has(sub)) ctx.fail('validation-error', 'unknown-custom-menu', `${at}: custom menu ${sub} does not exist`);
      item.target = sub;
      item.summary.submenuId = sub;
    } else {
      if (spec.submenuId !== undefined) ctx.fail('validation-error', 'invalid-menu-item', `${at}: submenuId is for submenu items`);
      if (spec.scriptId !== undefined) {
        const sid = ctx.resolveId(spec.scriptId, `${at}.scriptId`);
        if (!scriptExists(ctx, sid)) ctx.fail('validation-error', 'unknown-script', `${at}: script ${sid} does not exist`);
        item.target = sid;
        item.flags |= FLAG_ACTION;
        item.summary.scriptId = sid;
        if (spec.parameterFormula !== undefined) item.parameter = compileMenuCalc(ctx, spec.parameterFormula, `${at}.parameterFormula`);
      } else if (spec.parameterFormula !== undefined) {
        ctx.fail('validation-error', 'invalid-menu-item', `${at}: parameterFormula needs scriptId`);
      } else if (spec.commandId === undefined) {
        ctx.fail('validation-error', 'invalid-menu-item', `${at}: a command item needs commandId or scriptId`);
      }
    }
    if (spec.titleFormula !== undefined) {
      item.title = compileMenuCalc(ctx, spec.titleFormula, `${at}.titleFormula`);
      item.flags |= FLAG_TITLE;
    }
    if (spec.installWhenFormula !== undefined) item.installWhen = compileMenuCalc(ctx, spec.installWhenFormula, `${at}.installWhenFormula`);
    if (spec.shortcut !== undefined) {
      const { key, modifiers } = spec.shortcut ?? ({} as { key?: unknown; modifiers?: unknown });
      if (typeof key !== 'string' || key.length !== 1 || key.charCodeAt(0) < 0x20 || key.charCodeAt(0) > 0xff) {
        ctx.fail('validation-error', 'invalid-menu-shortcut', `${at}.shortcut.key must be one character (U+0020..U+00FF)`);
      }
      if (!Number.isInteger(modifiers) || (modifiers as number) < 0 || (modifiers as number) > 0xff) {
        ctx.fail('validation-error', 'invalid-menu-shortcut', `${at}.shortcut.modifiers must be a byte`);
      }
      item.key = key.charCodeAt(0);
      item.modifiers = modifiers as number;
      item.flags |= FLAG_SHORTCUT;
      item.summary.shortcut = { key, modifiers };
    }
    return item;
  });
}

function encodeItems(items: PlannedItem[]): Buffer {
  const parts: Buffer[] = [Buffer.of(0x00, items.length)];
  for (const it of items) {
    const h = Buffer.alloc(ITEM_HEADER);
    h[0] = KIND_BYTE[it.kind];
    h[3] = it.flags;
    h.writeUInt16BE(it.commandId, 6);
    h[9] = it.key;
    h[11] = it.modifiers;
    const node = it.node !== undefined ? encodeRef(encPathInt(it.node)) : Buffer.of(0);
    const target = it.target !== undefined ? encodeRef(encPathInt(it.target)) : Buffer.of(0);
    // The next entry starts 15 + (node ref size) bytes after the marker.
    const pad = 14 - target.length;
    parts.push(h, Buffer.of(0x00), node, target, Buffer.alloc(Math.max(0, pad)));
  }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------------------------------------------
// upsert_custom_menu / delete_custom_menu
// ---------------------------------------------------------------------------------------------------------------

/** Highest item node id allocated per menu in this transaction, so replaced item nodes never share a path with new ones. */
const ITEM_NODE_HIGH = new WeakMap<DesignPlanningContext, Map<number, number>>();

function handleUpsertCustomMenu(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpsertCustomMenuOperation;
  const st = menuState(ctx);
  const isUpdate = op.menuId !== undefined;
  let member: MenuMember | undefined;
  let id: number;
  if (isUpdate) {
    id = ctx.resolveId(op.menuId!, 'menuId');
    member = st.members.get(id);
    if (!member) ctx.fail('validation-error', 'unknown-custom-menu', `custom menu ${id} does not exist`);
    if (op.name === undefined && op.basedOn === undefined && op.comment === undefined && op.installWhenFormula === undefined && op.items === undefined) {
      ctx.fail('validation-error', 'empty-custom-menu-update', 'upsert_custom_menu on an existing menu needs a change');
    }
  } else {
    if (op.name === undefined) ctx.fail('validation-error', 'invalid-custom-menu-name', 'name is required when creating a custom menu');
    id = st.lastId + 1;
  }
  const oldName = member?.name;
  const name = op.name !== undefined ? validateName(ctx, op.name, 'custom-menu') : oldName!;
  for (const m of st.members.values()) {
    if (m.id !== id && m.name.toLowerCase() === name.toLowerCase()) ctx.fail('conflict', 'duplicate-custom-menu-name', `custom menu "${name}" already exists`);
  }
  if (op.basedOn !== undefined && (!Number.isInteger(op.basedOn) || op.basedOn < 0 || op.basedOn > 0xffff)) {
    ctx.fail('validation-error', 'invalid-custom-menu-based-on', 'basedOn must be a standard menu id 0..65535');
  }
  if (op.comment !== undefined && typeof op.comment !== 'string') ctx.fail('validation-error', 'invalid-custom-menu-comment', 'comment must be a string');

  const path = menuPath(id);
  const node = cachedNode(ctx, 65, 5)?.child(id);
  // Every input is checked and compiled before any edit is emitted.
  const install =
    op.installWhenFormula === undefined ? (isUpdate ? undefined : compileMenuCalc(ctx, '1', 'installWhenFormula'))
    : op.installWhenFormula === null ? compileMenuCalc(ctx, '1', 'installWhenFormula')
    : compileMenuCalc(ctx, op.installWhenFormula, 'installWhenFormula');
  let items: PlannedItem[] | undefined;
  let k7: Buffer | undefined;
  let oldNodes: number[] = [];
  if (op.items !== undefined || !isUpdate) {
    // The new menu takes its id before its items are checked, so a submenu can only name another, existing menu.
    items = planItems(ctx, id, op.items ?? [], st);
    const prev = isUpdate ? plannedK7(ctx, path, node).bytes : undefined;
    oldNodes = [...new Set(menuItems(prev).map((it) => it.node).filter((n): n is number => n !== undefined))];
    let high = ITEM_NODE_HIGH.get(ctx)?.get(id) ?? 0;
    for (const n of oldNodes) high = Math.max(high, n);
    if (isUpdate) for (const [k] of node?.child(5)?.numbered() ?? []) high = Math.max(high, k);
    for (const it of items) if (it.title || it.installWhen || it.parameter) it.node = ++high;
    let perCtx = ITEM_NODE_HIGH.get(ctx);
    if (!perCtx) ITEM_NODE_HIGH.set(ctx, (perCtx = new Map()));
    perCtx.set(id, high);
    k7 = encodeItems(items);
    if (k7.length > MAX_K7) ctx.fail('unsupported', 'custom-menu-too-large', `the menu's item record is ${k7.length} bytes; at most ${MAX_K7} are written`);
  }

  if (!isUpdate) {
    ctx.registerHandle(op.handle, id);
    member = { id, name };
    catAddMember(ctx, st, member);
    ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) });
    newNodeStampEdits(ctx, path);
  } else {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    if (name !== member!.name) {
      catRename(ctx, 65, id, member!.name, name);
      ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) });
    }
    catTouch(ctx, st);
    touchNodeStampEdits(ctx, path);
    member!.name = name;
  }
  if (op.basedOn !== undefined) {
    const b = Buffer.alloc(4);
    b.writeUInt16BE(op.basedOn, 2);
    ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 2 }, data: Buffer.concat([b, BASED_ON_TAIL]) });
  }
  if (op.comment !== undefined || !isUpdate) emitText(ctx, path, node, 3, op.comment, 'custom menu comment');
  if (install) emitCalc(ctx, [65, 5, id, 37], install, isUpdate ? node?.child(37) : undefined);

  if (items && k7) {
    // Replaced item nodes go first; the new ones have fresh ids, so no delete covers a path written below.
    for (const n of oldNodes) {
      ctx.edits.push({ op: 'delete', path: [...path, P5, encPathInt(n)], key: { kind: 'subtree' } });
      forgetCalcStates(ctx, [65, 5, id, 5, n]);
    }
    emitK7(ctx, path, isUpdate ? node : undefined, k7);
    for (const it of items) {
      if (it.node === undefined) continue;
      const base = [65, 5, id, 5, it.node];
      if (it.title) emitCalc(ctx, [...base, 16], it.title, undefined);
      if (it.installWhen) emitCalc(ctx, [...base, 37], it.installWhen, undefined);
      if (it.parameter) emitCalc(ctx, [...base, 128, 5], it.parameter, undefined);
    }
  }

  pushResult(ctx, {
    op: 'upsert_custom_menu',
    ...(op.handle ? { handle: op.handle } : {}),
    id,
    menuId: id,
    name,
    created: !isUpdate,
    ...(items ? { items: items.map((it) => it.summary) } : {}),
    ...(oldName !== undefined && oldName !== name ? { previousName: oldName } : {}),
  });
}

/** Menus whose items show `menuId` as a submenu. */
function menusUsingSubmenu(ctx: DesignPlanningContext, st: CatState<MenuMember>, menuId: number): number[] {
  const out: number[] = [];
  for (const m of st.members.values()) {
    if (m.id === menuId) continue;
    const bytes = plannedK7(ctx, menuPath(m.id), cachedNode(ctx, 65, 5)?.child(m.id)).bytes;
    if (menuItems(bytes).some((it) => it.submenuId === menuId)) out.push(m.id);
  }
  return out;
}

function handleDeleteCustomMenu(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteCustomMenuOperation;
  const st = menuState(ctx);
  const sets = setState(ctx);
  const id = ctx.resolveId(op.menuId, 'menuId');
  const m = st.members.get(id);
  if (!m) ctx.fail('validation-error', 'unknown-custom-menu', `custom menu ${id} does not exist`);
  const inSets = [...sets.members.keys()].filter((s) => setMenuIds(ctx, s).includes(id));
  const asSubmenu = menusUsingSubmenu(ctx, st, id);
  if ((inSets.length || asSubmenu.length) && op.force !== true) {
    ctx.fail(
      'conflict',
      'custom-menu-in-use',
      `custom menu "${m.name}" is used by ${[inSets.length ? `menu sets ${inSets.join(', ')}` : '', asSubmenu.length ? `submenu items of menus ${asSubmenu.join(', ')}` : ''].filter(Boolean).join(' and ')}; pass force: true to delete it anyway`,
    );
  }
  // With force the menu is also taken out of the sets that list it (sets are separate nodes from the deleted subtree).
  for (const s of inSets) {
    const sp = setPath(s);
    ctx.edits.push({ op: 'put', path: sp, key: { kind: 'kv', key: 7 }, data: encodeSetK7(setMenuIds(ctx, s).filter((x) => x !== id)) });
    touchNodeStampEdits(ctx, sp);
  }
  if (inSets.length) catTouch(ctx, sets);
  catDeleteMember(ctx, st, id);
  forgetCalcStates(ctx, [65, 5, id]);
  ITEM_NODE_HIGH.get(ctx)?.delete(id);
  pushResult(ctx, {
    op: 'delete_custom_menu',
    id,
    menuId: id,
    name: m.name,
    ...(inSets.length ? { removedFromMenuSets: inSets } : {}),
    ...(asSubmenu.length ? { danglingSubmenuReferencesIn: asSubmenu } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Menu sets
// ---------------------------------------------------------------------------------------------------------------

function handleUpsertCustomMenuSet(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpsertCustomMenuSetOperation;
  const st = setState(ctx);
  const menus = menuState(ctx);
  const isUpdate = op.menuSetId !== undefined;
  let member: SetMember | undefined;
  let id: number;
  if (isUpdate) {
    id = ctx.resolveId(op.menuSetId!, 'menuSetId');
    if (id === STANDARD_SET) ctx.fail('validation-error', 'standard-menu-set', 'menu set 1 is FileMaker\'s standard menus and cannot be edited');
    member = st.members.get(id);
    if (!member) ctx.fail('validation-error', 'unknown-custom-menu-set', `custom menu set ${id} does not exist`);
    if (op.name === undefined && op.comment === undefined && op.menuIds === undefined) {
      ctx.fail('validation-error', 'empty-custom-menu-set-update', 'upsert_custom_menu_set on an existing set needs name, comment or menuIds');
    }
  } else {
    if (op.name === undefined) ctx.fail('validation-error', 'invalid-custom-menu-set-name', 'name is required when creating a custom menu set');
    id = Math.max(st.lastId, STANDARD_SET) + 1;
  }
  const oldName = member?.name;
  const name = op.name !== undefined ? validateName(ctx, op.name, 'custom-menu-set') : oldName!;
  for (const m of st.members.values()) {
    if (m.id !== id && m.name !== '' && m.name.toLowerCase() === name.toLowerCase()) ctx.fail('conflict', 'duplicate-custom-menu-set-name', `custom menu set "${name}" already exists`);
  }
  if (op.comment !== undefined && typeof op.comment !== 'string') ctx.fail('validation-error', 'invalid-custom-menu-set-comment', 'comment must be a string');
  let menuIds: number[] | undefined;
  if (op.menuIds !== undefined || !isUpdate) {
    const raw = op.menuIds ?? [];
    if (!Array.isArray(raw)) ctx.fail('validation-error', 'invalid-custom-menu-set-menus', 'menuIds must be an array');
    if (raw.length > 255) ctx.fail('validation-error', 'invalid-custom-menu-set-menus', 'a menu set holds at most 255 menus');
    menuIds = raw.map((r, i) => {
      const mid = ctx.resolveId(r, `menuIds[${i}]`);
      if (!menus.members.has(mid)) ctx.fail('validation-error', 'unknown-custom-menu', `menuIds[${i}]: custom menu ${mid} does not exist`);
      return mid;
    });
    if (new Set(menuIds).size !== menuIds.length) ctx.fail('validation-error', 'duplicate-custom-menu-set-menu', 'a menu appears twice in menuIds');
  }
  const path = setPath(id);
  const node = cachedNode(ctx, 64, 5)?.child(id);
  if (!isUpdate) {
    ctx.registerHandle(op.handle, id);
    member = { id, name };
    catAddMember(ctx, st, member);
    ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) });
    newNodeStampEdits(ctx, path);
  } else {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    if (name !== member!.name) {
      catRename(ctx, 64, id, member!.name, name);
      ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 16 }, data: encodeText(name) });
    }
    catTouch(ctx, st);
    touchNodeStampEdits(ctx, path);
    member!.name = name;
  }
  if (op.comment !== undefined) emitText(ctx, path, isUpdate ? node : undefined, 3, op.comment, 'custom menu set comment');
  if (menuIds) ctx.edits.push({ op: 'put', path, key: { kind: 'kv', key: 7 }, data: encodeSetK7(menuIds) });
  pushResult(ctx, {
    op: 'upsert_custom_menu_set',
    ...(op.handle ? { handle: op.handle } : {}),
    id,
    menuSetId: id,
    name,
    created: !isUpdate,
    ...(menuIds ? { menuIds } : {}),
    ...(oldName !== undefined && oldName !== name ? { previousName: oldName } : {}),
  });
}

function handleDeleteCustomMenuSet(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteCustomMenuSetOperation;
  const st = setState(ctx);
  const id = ctx.resolveId(op.menuSetId, 'menuSetId');
  if (id === STANDARD_SET) ctx.fail('validation-error', 'standard-menu-set', 'menu set 1 is FileMaker\'s standard menus and cannot be deleted');
  const m = st.members.get(id);
  if (!m) ctx.fail('validation-error', 'unknown-custom-menu-set', `custom menu set ${id} does not exist`);
  if (plannedDefaultSet(ctx) === id) {
    ctx.fail('conflict', 'default-menu-set', `custom menu set "${m.name}" is the file's default; set another default (set_default_menu_set) first`);
  }
  catDeleteMember(ctx, st, id);
  pushResult(ctx, { op: 'delete_custom_menu_set', id, menuSetId: id, name: m.name });
}

function handleSetDefaultMenuSet(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as SetDefaultMenuSetOperation;
  const st = setState(ctx);
  const id = ctx.resolveId(op.menuSetId, 'menuSetId');
  if (id !== STANDARD_SET && !st.members.has(id)) ctx.fail('validation-error', 'unknown-custom-menu-set', `custom menu set ${id} does not exist`);
  const previous = plannedDefaultSet(ctx);
  const enc = encPathInt(id);
  ctx.edits.push({ op: 'put', path: [P64, Buffer.of(1)], key: { kind: 'kv', key: 24 }, data: Buffer.concat([Buffer.of(enc.length), enc]) });
  catTouch(ctx, st);
  pushResult(ctx, { op: 'set_default_menu_set', menuSetId: id, ...(previous !== undefined ? { previousMenuSetId: previous } : {}) });
}

registerDesignExtension('upsert_custom_menu', handleUpsertCustomMenu);
registerDesignExtension('delete_custom_menu', handleDeleteCustomMenu);
registerDesignExtension('upsert_custom_menu_set', handleUpsertCustomMenuSet);
registerDesignExtension('delete_custom_menu_set', handleDeleteCustomMenuSet);
registerDesignExtension('set_default_menu_set', handleSetDefaultMenuSet);
