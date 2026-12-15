// Native .fmp12 writers (Wave 3B, Phase 6B) for the security catalog [23]:
//   upsert_account / delete_account                          [23,1]  accounts
//   upsert_privilege_set / delete_privilege_set              [23,2]  privilege sets
//   upsert_extended_privilege / delete_extended_privilege    [23,3]  extended privileges
//
// Inverts readAccounts, privilegeSets and items() in vendor/fmp12-reader/src/schema.ts, and the record-access /
// extended-privilege decoders openFM authenticates with (src/auth/accounts.ts, src/auth/policy.ts).
//
// Storage, read from every fixture (fixtures/originals/*.fmp12, fixtures/inputs/{Flicks,Charts}.fmp12):
//
//   [23,c,1]            k0 last id (serial), k4 count (u32), k252 modCount (serial), k31875 stamp
//                       [23,1,1] also keeps k16/k24/k32 and one data entry; they are left as they are
//   [23,c,1,1]          name index: kvlong <collation weights>000000 -> serial id      (c = 1, 2, 3)
//   [23,c,1,3]          ordinal index: kvlong u32(n) -> serial id                        (c = 1, 2 only)
//   [23,c,1,7]          id set: data <path int id>                                       (c = 1, 2, 3)
//   [23,2,1,8,<crc16>]  CRC index (M_DBCrcIndex): data <path int id>, one node per set   (c = 2 only)
//
//   [23,1,5,id]  account: k2 01 = external (absent = FileMaker), k3 description, k4 CRC, k6 sign-in verifier record,
//                k10 status (DBDateTimeKey: date and time the secret was set; microsecond bits 0x80000 disabled, 0x40000 must change),
//                k11 privilege set (serial key), k16 name, k216 uuid, k252 modCount, stamps
//   [23,2,5,id]  privilege set: k2 record access (2 bytes), k3 comment, k4 CRC, k10 other options (u16), k16 name,
//                child 5 per-table access (tables keyed by base table id: k2, child 5 per-field bytes, children 7/8/9
//                view/edit/delete calculations), child 9 design access (k4 layouts, k17 scripts, k33 value lists)
//   [23,3,5,id]  extended privilege: k2 01 01 when it lists sets, k3 description, k4 CRC, k16 keyword,
//                child 5 data entries: the privilege-set ids holding it
//
// Record access word (k2, at set level and per table; src/auth/policy.ts): byte 0 = create (bits 6-7), view (4-5),
// edit (2-3), delete (0-1), each 0 no / 1 yes / 2 limited by the calculation in child 7 (view), 8 (edit), 9 (delete);
// byte 1 = default field access, 1 none / 2 view only / 3 modifiable. A "custom" set stores 00 01 at set level (new
// tables: no access) and one entry per base table under child 5. Per-field bytes: 1 none, 2 view only, 3 modifiable.
//
// Integrity CRCs (DBEngine 19.6.3 arm64 disassembly, reproduced byte for byte on every member of every fixture):
//   all are MD5; HBAbstractKey::UpdateCRC feeds the in-memory key [length][bytes] (a key n is [02 01 n]); unistrings
//   are fed as UTF-16BE code units.
//   account   = MD5( seed, key(id), k2[0] or 00, name, k6[0..31) if present, k3 text, [len]k10, [len]k11 )
//               seed (DBFileUser::InitSecureCRC) = [23,4,1].k16 (auth-file catalog UUID) ++ [2].k254, and only when
//               [2].k5 reads as a u16 >= 11 (every fixture: 04b8 or 0578)
//   priv. set = MD5( access(k2), u32be([2].k254 + (k10 ^ 0x6000)), k3 text, k12 or 0000, k13 or 0000,
//                    per table (key order): key(table), access(table k2) + calcs, per field: key(field), byte,
//                    per child-9 entry (key order): key(k), byte )
//               access(k2) = the four 2-bit fields high to low, then byte 1 & 3 (00 00 00 00 01 when k2 is absent),
//               then for each field equal to 2 the calculation in child 6+i: k6 bytes ++ [len]k4
//   ext. priv = MD5( keyword, k3 text, sharing (k2 = 01 s -> s; absent -> 2), per member data d: [len+1][len]d )
//   Only privilege sets have a CRC index ([23,2,1,8]); accounts and extended privileges do not (no fixture has one).
//
// The k6 verifier is FileMaker's fixed 31-byte form [01][salt:10][PBKDF2-HMAC-SHA1(pepper-folded UTF-16BE
// HashDecompose(pw), salt, 1, 20)] (DBPassword::Read accepts exactly 31 bytes; FileMaker itself appends a checked
// tail, which Read also accepts). The salt comes from the CSPRNG. The hash is vendor/fm-auth's passwordHash, the
// same primitive src/auth/password.ts verifies with.
//
// Remote-wire safety: no subtree delete is emitted over a path that this module also writes in the same call; table
// entries, field entries and calculation nodes are removed leaf by leaf, and every put first drops an earlier pending
// delete of the same leaf, so puts-before-deletes (the fms-wire executor) gives the same result as in-order apply.
// Member subtrees ([23,c,5,id]) are deleted whole; ids are never reused within a transaction.

import { createHash, randomBytes } from 'node:crypto';
import {
  registerDesignExtension,
  readNode,
  u32be,
  type DesignExtensionOperation,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import {
  cachedNode,
  deleteNameIndexEntries,
  emitTextOrLong,
  encodeTextOrFail,
  plannedKvLong,
  plannedSubtreeTouched,
  serialOr,
  validateName,
} from './design-schema-ext.ts';
import { failCalc, nameKey, newNodeStampEdits, pushResult, removeOrdinalWireSafe, touchNodeStampEdits } from './design-meta.ts';
import {
  buildCalcContextFromPlanning,
  buildCalcNodeEdits,
  calcStorageStateOf,
  compileCalcFormula,
  type CalcStorageState,
} from './design-calc.ts';
import type { CatalogEdit } from './catalog-chunks.ts';
import { encodeSerialKey, encodeText } from './encode.ts';
import { encPathInt } from './split.ts';
import { bufferSource, encryptionInfo, type Node } from '../../vendor/fmp12-reader/src/index.ts';
import { accountNamesEqual } from '../auth/account-name.ts';
// @ts-ignore -- untyped .mjs (the primitive src/auth/password.ts verifies with)
import { passwordHash } from '../../vendor/fm-auth/password.mjs';

// ---------------------------------------------------------------------------------------------------------------
// Operation types
// ---------------------------------------------------------------------------------------------------------------

export type SecurityAccessLevel = 'modifiable' | 'viewOnly' | 'none';
export type RecordOpSpec = 'yes' | 'no' | { readonly formula: string; readonly contextOccurrenceId?: IdOrHandle };

export interface CustomTableAccessSpec {
  readonly tableId: IdOrHandle;
  readonly view: RecordOpSpec;
  readonly edit: RecordOpSpec;
  readonly create: boolean;
  readonly delete: RecordOpSpec;
  readonly fields?: 'all-modifiable' | 'all-view' | 'all-none' | readonly { readonly fieldId: IdOrHandle; readonly access: SecurityAccessLevel }[];
}

export type RecordAccessSpec =
  | 'all-view-edit-delete'
  | 'all-view-edit'
  | 'all-view'
  | 'all-none'
  | { readonly custom: readonly CustomTableAccessSpec[] };

export interface UpsertAccountOperation {
  readonly op: 'upsert_account';
  readonly accountId?: IdOrHandle;
  readonly handle?: string;
  readonly name?: string;
  readonly type?: 'filemaker' | 'external';
  readonly password?: string;
  readonly privilegeSetId?: IdOrHandle;
  readonly active?: boolean;
  readonly description?: string;
}

export interface DeleteAccountOperation {
  readonly op: 'delete_account';
  readonly accountId: IdOrHandle;
}

export interface UpsertPrivilegeSetOperation {
  readonly op: 'upsert_privilege_set';
  readonly privilegeSetId?: IdOrHandle;
  readonly handle?: string;
  readonly name?: string;
  readonly comment?: string;
  readonly records?: RecordAccessSpec;
  readonly layouts?: SecurityAccessLevel;
  readonly scripts?: SecurityAccessLevel;
  readonly valueLists?: SecurityAccessLevel;
  readonly printing?: boolean;
  readonly exporting?: boolean;
  readonly allowModifyPassword?: boolean;
  readonly idleDisconnect?: boolean;
  readonly menus?: 'all' | 'editingOnly' | 'minimum';
}

export interface DeletePrivilegeSetOperation {
  readonly op: 'delete_privilege_set';
  readonly privilegeSetId: IdOrHandle;
  readonly force?: boolean;
}

export interface UpsertExtendedPrivilegeOperation {
  readonly op: 'upsert_extended_privilege';
  readonly extendedPrivilegeId?: IdOrHandle;
  readonly handle?: string;
  readonly keyword?: string;
  readonly description?: string;
  readonly privilegeSetIds?: readonly IdOrHandle[];
}

export interface DeleteExtendedPrivilegeOperation {
  readonly op: 'delete_extended_privilege';
  readonly extendedPrivilegeId: IdOrHandle;
}

// ---------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------

const B = (...n: number[]): Buffer => Buffer.of(...n);
const P23 = B(23);
const P1 = B(1);
const P2 = B(2);
const P3 = B(3);
const P5 = B(5);
const P7 = B(7);
const P8 = B(8);
const P9 = B(9);

/** The built-in Guest account's stored name (a Private Use character FileMaker localises as [Guest]). */
const GUEST_NAME = '[]';
const FULL_ACCESS_SET = 1;
const BUILTIN_SET_IDS = new Set([1, 2, 3]);

/** Account status microsecond bits (DBUserAccount::GetStatusInfo). */
const STATUS_DISABLED = 0x80000;

/** Record-access presets (k2 at set level, no child 5). */
const RECORD_PRESETS: Record<string, Buffer> = {
  // Built-in [Full Access] / [Data Entry Only]: create, view, edit, delete; fields modifiable.
  'all-view-edit-delete': B(0x55, 0x03),
  // Create, view and edit, no delete (bit layout per src/auth/policy.ts; no fixture holds this byte).
  'all-view-edit': B(0x54, 0x03),
  // Built-in [Read-Only Access]: view only.
  'all-view': B(0x10, 0x03),
  // No access (the set-level word every custom set in the fixtures stores).
  'all-none': B(0x00, 0x01),
};
const CUSTOM_ROOT = B(0x00, 0x01);

const FIELD_DEFAULT: Record<string, number> = { 'all-modifiable': 3, 'all-view': 2, 'all-none': 1 };
const FIELD_ACCESS: Record<string, number> = { modifiable: 3, viewOnly: 2, none: 1 };

/** Child 9 keys and the bytes every fixture stores (presentation-policy.ts reads the same). */
const DESIGN_KEYS = { layouts: 4, scripts: 17, valueLists: 33 } as const;
const DESIGN_BYTES: Record<number, { modifiable: number; viewOnly: number }> = {
  4: { modifiable: 0xdf, viewOnly: 0xde },
  17: { modifiable: 0xd7, viewOnly: 0xd6 },
  33: { modifiable: 0xd7, viewOnly: 0xd6 },
};

/** Calculation child of a table entry for view / edit / delete (bits 4-5, 2-3, 0-1 of byte 0). */
const CALC_CHILD = { view: 7, edit: 8, delete: 9 } as const;

/** Other-options word bits (privilegeOther in schema.ts). */
const OPT_PRINT = 0x0100;
const OPT_EXPORT = 0x0200;
const OPT_MODIFY_PASSWORD = 0x0004;
const OPT_NO_IDLE_DISCONNECT = 0x0002;
const OPT_MENUS = 0x6000;
/** New set: printing and exporting off, may change own password, disconnect when idle, all menus. */
const OPT_DEFAULT = OPT_MODIFY_PASSWORD;

// ---------------------------------------------------------------------------------------------------------------
// Planned state per transaction
// ---------------------------------------------------------------------------------------------------------------

interface CalcM {
  k4: Buffer;
  k6: Buffer;
}

interface TableM {
  k2: Buffer;
  calcs: Map<number, CalcM>;
  fields: Map<number, number>;
}

interface AccountM {
  id: number;
  name: string;
  k2?: Buffer;
  desc?: string;
  k6?: Buffer;
  k10?: Buffer;
  k11?: Buffer;
  k252?: Buffer;
  crc?: Buffer;
}

interface SetM {
  id: number;
  name: string;
  k2?: Buffer;
  comment?: string;
  k10?: Buffer;
  k12?: Buffer;
  k13?: Buffer;
  k252?: Buffer;
  tables: Map<number, TableM>;
  app: Map<number, Buffer>;
  crc?: Buffer;
}

interface ExtM {
  id: number;
  name: string;
  k2?: Buffer;
  desc?: string;
  members: Buffer[];
  k252?: Buffer;
  crc?: Buffer;
}

interface CatHdr {
  readonly catalog: 1 | 2 | 3;
  lastId: number;
  count: number;
  modCount: number;
  hasOrdinals: boolean;
  ordinals: { key: Buffer; id: number }[];
}

interface SecState {
  accountSeed: Buffer;
  k254: number;
  accounts: Map<number, AccountM>;
  sets: Map<number, SetM>;
  exts: Map<number, ExtM>;
  hdr: Map<number, CatHdr>;
  calcStates: Map<string, CalcStorageState>;
}

const STATES = new WeakMap<DesignPlanningContext, SecState>();

const textOrUndefined = (n: Node, key: number): string | undefined => n.textOrLong(key);
const buf = (v: Uint8Array | undefined): Buffer | undefined => (v ? Buffer.from(v) : undefined);
const longOrInline = (n: Node, key: number): Buffer | undefined => buf(n.kv.get(key) ?? n.segments.get(key) ?? n.child(key)?.longBytes());

function loadTable(t: Node): TableM {
  const calcs = new Map<number, CalcM>();
  for (const key of [6, 7, 8, 9]) {
    const c = t.child(key);
    if (!c) continue;
    calcs.set(key, { k4: buf(c.kv.get(4)) ?? Buffer.alloc(0), k6: longOrInline(c, 6) ?? Buffer.alloc(0) });
  }
  const fields = new Map<number, number>();
  for (const [fid, v] of t.child(5)?.kv ?? []) fields.set(fid, v[0] ?? 0);
  return { k2: buf(t.kv.get(2)) ?? Buffer.alloc(0), calcs, fields };
}

function secState(ctx: DesignPlanningContext): SecState {
  let st = STATES.get(ctx);
  if (st) return st;
  if (ctx.source.length >= 4096 && encryptionInfo(bufferSource(ctx.source)).encrypted) {
    ctx.fail('unsupported', 'ear-encrypted-file', 'the file uses Encryption at Rest; its security catalog cannot be written');
  }
  const file = readNode(ctx.db, 2);
  const auth = readNode(ctx.db, 23, 4, 1);
  const k254raw = file?.kv.get(254);
  const k254 = k254raw?.length === 4 ? Buffer.from(k254raw).readUInt32BE(0) : 0;
  const k5 = file?.kv.get(5);
  const secure = k5?.length === 2 && Buffer.from(k5).readUInt16BE(0) >= 11;
  const uuid = auth?.kv.get(16);
  const accountSeed = secure
    ? Buffer.concat([uuid?.length === 16 ? Buffer.from(uuid) : Buffer.alloc(0), u32be(k254)])
    : Buffer.alloc(0);

  const accounts = new Map<number, AccountM>();
  for (const [id, n] of cachedNode(ctx, 23, 1, 5)?.numbered() ?? []) {
    accounts.set(id, {
      id,
      name: n.name ?? '',
      k2: buf(n.kv.get(2)),
      desc: textOrUndefined(n, 3),
      k6: buf(n.kv.get(6)),
      k10: buf(n.kv.get(10)),
      k11: buf(n.kv.get(11)),
      k252: buf(n.kv.get(252)),
      crc: buf(n.kv.get(4)),
    });
  }
  const sets = new Map<number, SetM>();
  for (const [id, n] of cachedNode(ctx, 23, 2, 5)?.numbered() ?? []) {
    const tables = new Map<number, TableM>();
    for (const [tid, t] of n.child(5)?.numbered() ?? []) tables.set(tid, loadTable(t));
    const app = new Map<number, Buffer>();
    for (const [k, v] of n.child(9)?.kv ?? []) app.set(k, Buffer.from(v));
    sets.set(id, {
      id,
      name: n.name ?? '',
      k2: buf(n.kv.get(2)),
      comment: textOrUndefined(n, 3),
      k10: buf(n.kv.get(10)),
      k12: buf(n.kv.get(12)),
      k13: buf(n.kv.get(13)),
      k252: buf(n.kv.get(252)),
      tables,
      app,
      crc: buf(n.kv.get(4)),
    });
  }
  const exts = new Map<number, ExtM>();
  for (const [id, n] of cachedNode(ctx, 23, 3, 5)?.numbered() ?? []) {
    exts.set(id, {
      id,
      name: n.name ?? '',
      k2: buf(n.kv.get(2)),
      desc: textOrUndefined(n, 3),
      members: (n.child(5)?.data ?? []).map((d) => Buffer.from(d)),
      k252: buf(n.kv.get(252)),
      crc: buf(n.kv.get(4)),
    });
  }
  const hdr = new Map<number, CatHdr>();
  for (const c of [1, 2, 3] as const) {
    const h = cachedNode(ctx, 23, c, 1);
    const members = c === 1 ? accounts : c === 2 ? sets : exts;
    const k4 = h?.kv.get(4);
    hdr.set(c, {
      catalog: c,
      lastId: Math.max(serialOr(h?.kv.get(0), 0), 0, ...members.keys()),
      count: k4?.length === 4 ? Buffer.from(k4).readUInt32BE(0) : members.size,
      modCount: serialOr(h?.kv.get(252), 1),
      hasOrdinals: !!h?.child(3),
      ordinals: (h?.child(3)?.kvLong ?? [])
        .map((e) => ({ key: Buffer.from(e.key), id: serialOr(e.data, -1) }))
        .sort((a, b) => Buffer.compare(a.key, b.key)),
    });
  }
  st = { accountSeed, k254, accounts, sets, exts, hdr, calcStates: new Map() };
  STATES.set(ctx, st);
  return st;
}

// ---------------------------------------------------------------------------------------------------------------
// Edit helpers (wire-safe)
// ---------------------------------------------------------------------------------------------------------------

const pathEq = (a: readonly Buffer[], b: readonly Buffer[]): boolean => a.length === b.length && a.every((s, i) => s.equals(b[i]));
const pathStarts = (a: readonly Buffer[], prefix: readonly Buffer[]): boolean => a.length >= prefix.length && prefix.every((s, i) => s.equals(a[i]));

function sameLeaf(a: CatalogEdit, b: CatalogEdit): boolean {
  if (!pathEq(a.path, b.path) || a.key.kind !== b.key.kind) return false;
  switch (a.key.kind) {
    case 'kv':
      return b.key.kind === 'kv' && a.key.key === b.key.key;
    case 'segment':
      return b.key.kind === 'segment' && a.key.index === b.key.index;
    case 'kvlong':
      return b.key.kind === 'kvlong' && a.key.key.equals(b.key.key);
    case 'data': {
      if (b.key.kind !== 'data') return false;
      const x = a.key.matchData ?? a.data;
      const y = b.key.matchData ?? b.data;
      return !!x && !!y && x.equals(y);
    }
    default:
      return false;
  }
}

/** Pushes puts, first dropping any earlier pending delete of the same leaf (so puts-before-deletes keeps them). */
function pushPuts(ctx: DesignPlanningContext, puts: readonly CatalogEdit[]): void {
  for (const p of puts) {
    if (p.op === 'put') {
      for (let i = ctx.edits.length - 1; i >= 0; i--) {
        const e = ctx.edits[i];
        if (e.op === 'delete' && e.key.kind !== 'subtree' && sameLeaf(e, p)) ctx.edits.splice(i, 1);
      }
    }
    ctx.edits.push(p);
  }
}

function putKv(ctx: DesignPlanningContext, path: Buffer[], key: number, data: Buffer): void {
  pushPuts(ctx, [{ op: 'put', path, key: key > 255 ? { kind: 'kv', key, wide: true } : { kind: 'kv', key }, data }]);
}

function putData(ctx: DesignPlanningContext, path: Buffer[], data: Buffer): void {
  pushPuts(ctx, [{ op: 'put', path, key: { kind: 'data', matchData: data }, data }]);
}

function delKv(ctx: DesignPlanningContext, path: Buffer[], key: number): void {
  ctx.edits.push({ op: 'delete', path, key: { kind: 'kv', key } });
}

function delData(ctx: DesignPlanningContext, path: Buffer[], data: Buffer): void {
  ctx.edits.push({ op: 'delete', path, key: { kind: 'data', matchData: data } });
}

/**
 * Removes every leaf beneath `path` (the tree's, unless a subtree delete already covers them, plus any put earlier in
 * this transaction) with leaf deletes only, so a later put under `path` in the same transaction is never shadowed.
 */
function removeLeaves(ctx: DesignPlanningContext, path: Buffer[], dbNode: Node | undefined): void {
  const out: CatalogEdit[] = [];
  const walk = (n: Node, p: Buffer[]): void => {
    for (const k of n.kv.keys()) out.push({ op: 'delete', path: p, key: k > 255 ? { kind: 'kv', key: k, wide: true } : { kind: 'kv', key: k } });
    for (const k of n.segments.keys()) out.push({ op: 'delete', path: p, key: { kind: 'segment', index: k } });
    for (const e of n.kvLong) out.push({ op: 'delete', path: p, key: { kind: 'kvlong', key: Buffer.from(e.key) } });
    for (const d of n.data) out.push({ op: 'delete', path: p, key: { kind: 'data', matchData: Buffer.from(d) } });
    for (const [k, c] of n.children) {
      if (typeof k === 'number') walk(c, [...p, encPathInt(k)]);
    }
  };
  if (dbNode && plannedSubtreeTouched(ctx, path) !== 'deleted') walk(dbNode, path);
  for (const e of ctx.edits) {
    if (e.op === 'put' && pathStarts(e.path, path) && e.key.kind !== 'subtree') {
      out.push({ op: 'delete', path: e.path, key: e.key.kind === 'data' ? { kind: 'data', matchData: e.key.matchData ?? e.data! } : e.key });
    }
  }
  const seen: CatalogEdit[] = [];
  for (const d of out) {
    if (seen.some((s) => sameLeaf(s, d))) continue;
    seen.push(d);
    ctx.edits.push(d);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------------------------------------------

const withLen = (b: Buffer): Buffer => Buffer.concat([B(b.length), b]);
const keyBytes = (n: number): Buffer => withLen(encodeSerialKey(n));
const utf16be = (s: string): Buffer => Buffer.from(s, 'utf16le').swap16();

function serialIdOf(v: Uint8Array | undefined): number | undefined {
  if (!v || v.length < 2 || v.length > 5 || v[0] !== v.length - 1) return undefined;
  let id = 0;
  for (const b of v.subarray(1)) id = id * 256 + b;
  return id;
}

/** k11 privilege-set reference as readAccounts decodes it: count byte, then the id big-endian. */
function setRef(id: number): Buffer {
  const bytes: number[] = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  if (!bytes.length) bytes.push(0);
  return Buffer.from([bytes.length, ...bytes]);
}

/** One-byte member id as the extended-privilege member lists store it (every fixture id is < 128). */
function memberData(ctx: DesignPlanningContext, id: number): Buffer {
  if (!Number.isInteger(id) || id < 1 || id > 127) {
    ctx.fail('unsupported', 'privilege-set-id-encoding', `privilege set id ${id} is outside the member encoding seen in FileMaker files (1..127)`);
  }
  return B(id);
}

function memberId(d: Buffer): number {
  let id = 0;
  for (const b of d) id = id * 256 + b;
  return id;
}

interface StatusKey {
  /** Raw 3-byte date. */
  date: Buffer;
  /** Integer seconds digits (no leading zeros; '' for 0). */
  seconds: string;
  micro: number;
}

/** Decodes a k10 account status DBDateTimeKey (same grammar as vendor/fm-auth/account-status.mjs). */
function decodeStatus(k10: Buffer | undefined): StatusKey | undefined {
  if (!k10 || k10.length < 6 || k10[0] !== k10.length - 1) return undefined;
  const word = (k10[4] << 8) | k10[5];
  if (!(word & 0x8000)) return undefined;
  const intDigits = word & 0x7fff;
  let digits = '';
  for (const byte of k10.subarray(6)) {
    if (byte <= 15) continue;
    const hi = (byte >>> 4) - 1;
    const lo = (byte & 15) - 1;
    if (hi > 9 || lo > 9) return undefined;
    digits += hi;
    if (lo >= 0) digits += lo;
  }
  if (intDigits > digits.length) return undefined;
  const fraction = digits.slice(intDigits);
  if (fraction.length > 6) return undefined;
  return { date: Buffer.from(k10.subarray(1, 4)), seconds: digits.slice(0, intDigits).replace(/^0+/, ''), micro: Number(fraction.padEnd(6, '0') || '0') };
}

/** Encodes a status key; undefined when the fraction would need a leading zero (a form not seen in files). */
function encodeStatus(s: StatusKey): Buffer | undefined {
  const fraction = s.micro ? String(s.micro).padStart(6, '0').replace(/0+$/, '') : '';
  if (fraction.startsWith('0')) return undefined;
  const digits = s.seconds + fraction;
  const nibbles: number[] = [];
  for (let i = 0; i < digits.length; i += 2) {
    const hi = Number(digits[i]) + 1;
    const lo = i + 1 < digits.length ? Number(digits[i + 1]) + 1 : 0;
    nibbles.push((hi << 4) | lo);
  }
  const word = 0x8000 | s.seconds.length;
  const body = Buffer.concat([s.date, B(word >> 8, word & 0xff), Buffer.from(nibbles)]);
  return Buffer.concat([B(body.length), body]);
}

function nowStatus(micro: number): StatusKey {
  const now = new Date();
  const d24 = 0x800000 | (now.getFullYear() << 10) | ((now.getMonth() + 1) << 6) | now.getDate();
  const secs = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  return { date: B((d24 >> 16) & 0xff, (d24 >> 8) & 0xff, d24 & 0xff), seconds: secs ? String(secs) : '', micro };
}

function isActive(a: AccountM): boolean {
  const s = decodeStatus(a.k10);
  if (a.k10 === undefined) return true;
  return !!s && !(s.micro & STATUS_DISABLED);
}

/** [01][salt:10][hash:20] for `password`, with a CSPRNG salt. */
function passwordVerifier(password: string): Buffer {
  const salt = randomBytes(10);
  const hash = passwordHash(password, salt) as Buffer;
  try {
    return Buffer.concat([B(1), salt, hash]);
  } finally {
    hash.fill(0);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// CRCs
// ---------------------------------------------------------------------------------------------------------------

function accountCrc(st: SecState, a: AccountM): Buffer {
  const h = createHash('md5');
  h.update(st.accountSeed);
  h.update(keyBytes(a.id));
  h.update(B(a.k2?.[0] ?? 0));
  h.update(utf16be(a.name));
  if (a.k6 && a.k6.length >= 31) h.update(a.k6.subarray(0, 31));
  h.update(utf16be(a.desc ?? ''));
  h.update(withLen(a.k10 ?? Buffer.alloc(0)));
  h.update(withLen(a.k11 ?? Buffer.alloc(0)));
  return h.digest();
}

function accessCrcBytes(k2: Buffer | undefined, calcs: Map<number, CalcM> | undefined): Buffer {
  const b0 = k2 && k2.length ? k2[0] : 0;
  const b1 = k2 && k2.length > 1 ? k2[1] : 1;
  const slots = [(b0 >> 6) & 3, (b0 >> 4) & 3, (b0 >> 2) & 3, b0 & 3];
  const parts = [B(...slots, b1 & 3)];
  slots.forEach((s, i) => {
    const c = calcs?.get(6 + i);
    if (s === 2 && c) parts.push(c.k6, withLen(c.k4));
  });
  return Buffer.concat(parts);
}

function setCrc(st: SecState, s: SetM): Buffer {
  const h = createHash('md5');
  h.update(accessCrcBytes(s.k2, undefined));
  const opts = s.k10?.length === 2 ? s.k10.readUInt16BE(0) : 0;
  h.update(u32be((st.k254 + ((opts ^ 0x6000) & 0xffff)) >>> 0));
  h.update(utf16be(s.comment ?? ''));
  h.update(s.k12?.length === 2 ? s.k12 : Buffer.alloc(2));
  h.update(s.k13?.length === 2 ? s.k13 : Buffer.alloc(2));
  for (const tid of [...s.tables.keys()].sort((a, b) => a - b)) {
    const t = s.tables.get(tid)!;
    h.update(keyBytes(tid));
    h.update(accessCrcBytes(t.k2, t.calcs));
    for (const fid of [...t.fields.keys()].sort((a, b) => a - b)) {
      h.update(keyBytes(fid));
      h.update(B(t.fields.get(fid)! & 0xff));
    }
  }
  for (const k of [...s.app.keys()].sort((a, b) => a - b)) {
    h.update(keyBytes(k));
    h.update(B(s.app.get(k)![0] ?? 0));
  }
  return h.digest();
}

function extCrc(e: ExtM): Buffer {
  const h = createHash('md5');
  h.update(utf16be(e.name));
  h.update(utf16be(e.desc ?? ''));
  h.update(B(e.k2 && e.k2.length === 2 && e.k2[0] === 1 ? e.k2[1] : 2));
  for (const d of e.members) h.update(Buffer.concat([B(d.length + 1, d.length), d]));
  return h.digest();
}

const accountPath = (id: number): Buffer[] => [P23, P1, P5, encPathInt(id)];
const setPath = (id: number): Buffer[] => [P23, P2, P5, encPathInt(id)];
const extPath = (id: number): Buffer[] => [P23, P3, P5, encPathInt(id)];

function writeAccountCrc(ctx: DesignPlanningContext, st: SecState, a: AccountM): void {
  const crc = accountCrc(st, a);
  if (a.crc && a.crc.equals(crc)) return;
  a.crc = crc;
  putKv(ctx, accountPath(a.id), 4, crc);
}

function writeSetCrc(ctx: DesignPlanningContext, st: SecState, s: SetM, isNew: boolean): void {
  const crc = setCrc(st, s);
  if (!isNew && s.crc && s.crc.equals(crc)) return;
  const idData = encPathInt(s.id);
  if (s.crc && !isNew) delData(ctx, [P23, P2, P1, P8, s.crc], idData);
  s.crc = crc;
  putKv(ctx, setPath(s.id), 4, crc);
  putData(ctx, [P23, P2, P1, P8, crc], idData);
}

function writeExtCrc(ctx: DesignPlanningContext, e: ExtM): void {
  const crc = extCrc(e);
  if (e.crc && e.crc.equals(crc)) return;
  e.crc = crc;
  putKv(ctx, extPath(e.id), 4, crc);
}

// ---------------------------------------------------------------------------------------------------------------
// Catalog header / indexes
// ---------------------------------------------------------------------------------------------------------------

function headerEdits(ctx: DesignPlanningContext, h: CatHdr, withLastId: boolean): void {
  const path = [P23, B(h.catalog), P1];
  if (withLastId) putKv(ctx, path, 0, encodeSerialKey(h.lastId));
  putKv(ctx, path, 4, u32be(h.count));
  putKv(ctx, path, 252, encodeSerialKey(h.modCount));
  putKv(ctx, path, 31875, ctx.timestampBytes);
}

function putNameIndex(ctx: DesignPlanningContext, catalog: number, id: number, name: string): void {
  const nk = nameKey(name);
  if (!nk) ctx.fail('unsupported', 'unsupported-catalog-name-characters', `name "${name}" has no catalog collation weights`);
  pushPuts(ctx, [{ op: 'put', path: [P23, B(catalog), P1, P1], key: { kind: 'kvlong', key: nk }, data: encodeSerialKey(id) }]);
}

function dropNameIndex(ctx: DesignPlanningContext, catalog: number, id: number, name: string | undefined): void {
  deleteNameIndexEntries(ctx, [P23, B(catalog), P1, P1], cachedNode(ctx, 23, catalog, 1)?.child(1), encodeSerialKey(id), name ? nameKey(name) : undefined);
}

function renameIndex(ctx: DesignPlanningContext, catalog: number, id: number, oldName: string, newName: string): void {
  const nk = nameKey(newName);
  if (!nk) ctx.fail('unsupported', 'unsupported-catalog-name-characters', `name "${newName}" has no catalog collation weights`);
  const ok = nameKey(oldName);
  if (ok && ok.equals(nk)) return;
  dropNameIndex(ctx, catalog, id, oldName);
  putNameIndex(ctx, catalog, id, newName);
}

function addMember(ctx: DesignPlanningContext, st: SecState, catalog: 1 | 2 | 3, id: number, name: string): void {
  const h = st.hdr.get(catalog)!;
  h.lastId = Math.max(h.lastId, id);
  h.count += 1;
  h.modCount += 1;
  headerEdits(ctx, h, true);
  putNameIndex(ctx, catalog, id, name);
  if (h.hasOrdinals) {
    const key = u32be(h.ordinals.length + 1);
    h.ordinals.push({ key, id });
    pushPuts(ctx, [{ op: 'put', path: [P23, B(catalog), P1, P3], key: { kind: 'kvlong', key }, data: encodeSerialKey(id) }]);
  }
  putData(ctx, [P23, B(catalog), P1, P7], encPathInt(id));
}

function deleteMember(ctx: DesignPlanningContext, st: SecState, catalog: 1 | 2 | 3, id: number, name: string): void {
  const h = st.hdr.get(catalog)!;
  dropNameIndex(ctx, catalog, id, name);
  if (h.hasOrdinals) removeOrdinalWireSafe(ctx, [P23, B(catalog), P1, P3], h.ordinals, id);
  delData(ctx, [P23, B(catalog), P1, P7], encPathInt(id));
  ctx.edits.push({ op: 'delete', path: [P23, B(catalog), P5, encPathInt(id)], key: { kind: 'subtree' } });
  h.count = Math.max(0, h.count - 1);
  h.modCount += 1;
  headerEdits(ctx, h, false);
}

function touchCatalog(ctx: DesignPlanningContext, st: SecState, catalog: 1 | 2 | 3): void {
  const h = st.hdr.get(catalog)!;
  h.modCount += 1;
  headerEdits(ctx, h, false);
}

function bumpMemberModCount(ctx: DesignPlanningContext, path: Buffer[], m: { k252?: Buffer }): void {
  if (!m.k252) return;
  m.k252 = encodeSerialKey(serialOr(m.k252, 1) + 1);
  putKv(ctx, path, 252, m.k252);
}

// ---------------------------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------------------------

function isGuest(a: AccountM): boolean {
  return a.name === GUEST_NAME;
}

/** An account that can sign in with [Full Access]: FileMaker-authenticated, active, set 1, not the Guest account. */
function isFullAccessLogin(a: { name: string; k2?: Buffer; k10?: Buffer; k11?: Buffer; id: number }): boolean {
  const external = !!a.k2 && !(a.k2.length === 1 && a.k2[0] === 0);
  return !external && a.name !== GUEST_NAME && serialIdOf(a.k11) === FULL_ACCESS_SET && isActive(a as AccountM);
}

function otherFullAccessLogins(st: SecState, exceptId: number): number {
  let n = 0;
  for (const a of st.accounts.values()) if (a.id !== exceptId && isFullAccessLogin(a)) n++;
  return n;
}

function namesClash(a: string, b: string): boolean {
  return accountNamesEqual(a.normalize('NFC'), b.normalize('NFC'));
}

function resolveSet(ctx: DesignPlanningContext, st: SecState, ref: IdOrHandle, label: string): number {
  const id = ctx.resolveId(ref, label);
  if (!st.sets.has(id)) ctx.fail('validation-error', 'unknown-privilege-set', `privilege set ${id} does not exist`);
  return id;
}

function handleUpsertAccount(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpsertAccountOperation;
  const st = secState(ctx);
  const isUpdate = op.accountId !== undefined;
  let a: AccountM;
  let id: number;
  if (op.type !== undefined && op.type !== 'filemaker' && op.type !== 'external') {
    ctx.fail('validation-error', 'invalid-account-type', 'type must be "filemaker" or "external"');
  }
  if (op.password !== undefined && (typeof op.password !== 'string' || op.password.length > 512)) {
    ctx.fail('validation-error', 'invalid-account-password', 'password must be a string of at most 512 characters');
  }
  if (op.active !== undefined && typeof op.active !== 'boolean') ctx.fail('validation-error', 'invalid-account-active', 'active must be a boolean');
  if (op.description !== undefined && typeof op.description !== 'string') ctx.fail('validation-error', 'invalid-account-description', 'description must be a string');

  if (isUpdate) {
    id = ctx.resolveId(op.accountId!, 'accountId');
    const found = st.accounts.get(id);
    if (!found) ctx.fail('validation-error', 'unknown-account', `account ${id} does not exist`);
    a = found;
    if (op.name === undefined && op.type === undefined && op.password === undefined && op.privilegeSetId === undefined && op.active === undefined && op.description === undefined) {
      ctx.fail('validation-error', 'empty-account-update', 'upsert_account on an existing account needs at least one property to change');
    }
    if (isGuest(a)) {
      if (op.name !== undefined && op.name !== a.name) ctx.fail('conflict', 'builtin-account', 'the built-in [Guest] account cannot be renamed');
      if (op.type !== undefined || op.password !== undefined) ctx.fail('conflict', 'builtin-account', 'the built-in [Guest] account has no password or authentication type to change');
    }
  } else {
    if (op.name === undefined) ctx.fail('validation-error', 'invalid-account-name', 'name is required when creating an account');
    if (op.privilegeSetId === undefined) ctx.fail('validation-error', 'missing-privilege-set', 'privilegeSetId is required when creating an account');
    if ((op.type ?? 'filemaker') === 'filemaker' && op.password === undefined) {
      ctx.fail('validation-error', 'missing-account-password', 'password is required when creating a FileMaker account');
    }
    id = st.hdr.get(1)!.lastId + 1;
    a = { id, name: '' };
  }

  const name = op.name !== undefined && op.name !== a.name ? validateName(ctx, op.name, 'account') : a.name;
  if (name !== a.name || !isUpdate) {
    if (name === GUEST_NAME || /^\[.*\]$/.test(name)) ctx.fail('conflict', 'builtin-account', `"${name}" is a built-in account name`);
    for (const other of st.accounts.values()) {
      if (other.id !== id && namesClash(other.name, name)) ctx.fail('conflict', 'duplicate-account-name', `account "${name}" already exists`);
    }
  }
  const setId = op.privilegeSetId !== undefined ? resolveSet(ctx, st, op.privilegeSetId, 'privilegeSetId') : serialIdOf(a.k11);
  const wasExternal = !!a.k2 && !(a.k2.length === 1 && a.k2[0] === 0);
  const external = op.type !== undefined ? op.type === 'external' : wasExternal;
  if (isUpdate && wasExternal && !external && op.password === undefined) {
    ctx.fail('validation-error', 'missing-account-password', 'changing an external account to a FileMaker account needs a password');
  }
  if (external && op.password !== undefined) ctx.fail('validation-error', 'external-account-password', 'an external account is authenticated by its group; it takes no password');
  const desc = op.description !== undefined ? op.description : a.desc;
  const descEnc = desc ? encodeTextOrFail(ctx, desc, 'account description') : undefined;

  // Status: keep the stored date/time and flags, set or clear the disabled bit; a new password restamps the date.
  const prior = decodeStatus(a.k10);
  if (isUpdate && a.k10 && !prior && (op.active !== undefined || op.password !== undefined)) {
    ctx.fail('unsupported', 'undecoded-account-status', `account ${id} has a status key (k10) in a form this writer cannot rewrite`);
  }
  const active = op.active !== undefined ? op.active : isUpdate ? isActive(a) : true;
  const flags = (prior?.micro ?? 0) & ~STATUS_DISABLED;
  let k10 = a.k10;
  if (!isUpdate || op.password !== undefined || active !== isActive(a)) {
    const base = !isUpdate || op.password !== undefined ? nowStatus(0) : prior!;
    const enc = encodeStatus({ ...base, micro: flags | (active ? 0 : STATUS_DISABLED) });
    if (!enc) ctx.fail('unsupported', 'undecoded-account-status', `account ${id}: its status flags cannot be re-encoded`);
    k10 = enc;
  }

  // Lockout guard: the change must leave at least one active FileMaker [Full Access] account that can sign in.
  const after = { id, name, k2: external ? B(1) : undefined, k10, k11: setId !== undefined ? setRef(setId) : undefined };
  if (isUpdate && isFullAccessLogin(a) && !isFullAccessLogin(after) && otherFullAccessLogins(st, id) === 0) {
    ctx.fail('validation-error', 'last-full-access-account', `account "${a.name}" is the last active [Full Access] account; deactivating, downgrading or converting it would lock the file`);
  }

  const path = accountPath(id);
  if (!isUpdate) {
    ctx.registerHandle(op.handle, id);
    addMember(ctx, st, 1, id, name);
    newNodeStampEdits(ctx, path);
    a.k252 = encodeSerialKey(1);
    putKv(ctx, path, 252, a.k252);
    st.accounts.set(id, a);
  } else {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    if (name !== a.name) renameIndex(ctx, 1, id, a.name, name);
    touchCatalog(ctx, st, 1);
    touchNodeStampEdits(ctx, path);
    bumpMemberModCount(ctx, path, a);
  }
  const previousName = a.name;
  if (name !== a.name || !isUpdate) {
    a.name = name;
    putKv(ctx, path, 16, encodeText(name));
  }
  if (external !== wasExternal || !isUpdate) {
    if (external) {
      a.k2 = B(1);
      putKv(ctx, path, 2, a.k2);
    } else if (a.k2) {
      a.k2 = undefined;
      delKv(ctx, path, 2);
    }
  }
  if (op.password !== undefined) {
    a.k6 = passwordVerifier(op.password);
    putKv(ctx, path, 6, a.k6);
  } else if (!isUpdate && external) {
    // FileMaker keeps a verifier on every account (the CRC reads one); an external account's is for a random secret.
    a.k6 = passwordVerifier(randomBytes(24).toString('base64'));
    putKv(ctx, path, 6, a.k6);
  }
  if (k10 && (!a.k10 || !k10.equals(a.k10))) {
    a.k10 = k10;
    putKv(ctx, path, 10, k10);
  }
  if (setId !== undefined && (!a.k11 || serialIdOf(a.k11) !== setId)) {
    a.k11 = setRef(setId);
    putKv(ctx, path, 11, a.k11);
  }
  if (op.description !== undefined || !isUpdate) {
    emitTextOrLong(ctx, path, cachedNode(ctx, 23, 1, 5)?.child(id), 3, descEnc);
    a.desc = desc || undefined;
  }
  writeAccountCrc(ctx, st, a);

  pushResult(ctx, {
    op: 'upsert_account',
    ...(op.handle ? { handle: op.handle } : {}),
    id,
    accountId: id,
    name,
    type: external ? 'external' : 'filemaker',
    privilegeSetId: setId,
    active,
    created: !isUpdate,
    ...(isUpdate && previousName !== name ? { previousName } : {}),
    ...(op.password !== undefined ? { passwordChanged: true } : {}),
  });
}

function handleDeleteAccount(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteAccountOperation;
  const st = secState(ctx);
  const id = ctx.resolveId(op.accountId, 'accountId');
  const a = st.accounts.get(id);
  if (!a) ctx.fail('validation-error', 'unknown-account', `account ${id} does not exist`);
  if (isGuest(a)) ctx.fail('conflict', 'builtin-account', 'the built-in [Guest] account cannot be deleted (deactivate it instead)');
  if (isFullAccessLogin(a) && otherFullAccessLogins(st, id) === 0) {
    ctx.fail('validation-error', 'last-full-access-account', `account "${a.name}" is the last active [Full Access] account; deleting it would lock the file`);
  }
  deleteMember(ctx, st, 1, id, a.name);
  st.accounts.delete(id);
  pushResult(ctx, { op: 'delete_account', id, accountId: id, name: a.name });
}

// ---------------------------------------------------------------------------------------------------------------
// Privilege sets
// ---------------------------------------------------------------------------------------------------------------

const foldSetName = (name: string): string => name.normalize('NFKC').toLowerCase();

interface PlannedCalc {
  key: number;
  formula: string;
  occurrenceId: number;
}

interface PlannedTable {
  k2: Buffer;
  calcs: PlannedCalc[];
  fields: Map<number, number>;
}

function opBits(ctx: DesignPlanningContext, v: RecordOpSpec, what: string): 0 | 1 | 2 {
  if (v === 'yes') return 1;
  if (v === 'no') return 0;
  if (v && typeof v === 'object' && typeof v.formula === 'string') return 2;
  ctx.fail('validation-error', 'invalid-record-access', `${what} must be "yes", "no" or { formula }`);
}

function planCustomTables(ctx: DesignPlanningContext, specs: unknown): Map<number, PlannedTable> {
  if (!Array.isArray(specs)) ctx.fail('validation-error', 'invalid-record-access', 'records.custom must be an array of table entries');
  const out = new Map<number, PlannedTable>();
  for (const raw of specs as CustomTableAccessSpec[]) {
    if (!raw || typeof raw !== 'object') ctx.fail('validation-error', 'invalid-record-access', 'each records.custom entry must be an object');
    const tid = ctx.resolveId(raw.tableId, 'tableId');
    const table = ctx.tables.get(tid);
    if (!table) ctx.fail('validation-error', 'unknown-table', `table ${tid} does not exist`);
    if (out.has(tid)) ctx.fail('validation-error', 'duplicate-table-access', `table ${tid} is listed twice in records.custom`);
    if (typeof raw.create !== 'boolean') ctx.fail('validation-error', 'invalid-record-access', `table ${tid}: create must be a boolean`);
    const view = opBits(ctx, raw.view, `table ${tid} view`);
    const edit = opBits(ctx, raw.edit, `table ${tid} edit`);
    const del = opBits(ctx, raw.delete, `table ${tid} delete`);
    const calcs: PlannedCalc[] = [];
    for (const [what, spec, key] of [['view', raw.view, CALC_CHILD.view], ['edit', raw.edit, CALC_CHILD.edit], ['delete', raw.delete, CALC_CHILD.delete]] as const) {
      if (typeof spec !== 'object') continue;
      let occ: number;
      if (spec.contextOccurrenceId !== undefined) {
        occ = ctx.resolveId(spec.contextOccurrenceId, 'contextOccurrenceId');
        const o = ctx.occurrences.get(occ);
        if (!o) ctx.fail('validation-error', 'unknown-occurrence', `table occurrence ${occ} does not exist`);
        if (o.tableId !== tid) ctx.fail('validation-error', 'occurrence-table-mismatch', `table occurrence ${occ} is not an occurrence of table ${tid}`);
      } else {
        const first = [...ctx.occurrences.values()].filter((o) => o.tableId === tid).sort((x, y) => x.id - y.id)[0];
        if (!first) ctx.fail('validation-error', 'no-occurrence-for-table', `table ${tid} has no table occurrence to evaluate the ${what} calculation in`);
        occ = first.id;
      }
      calcs.push({ key, formula: spec.formula, occurrenceId: occ });
    }
    const fields = new Map<number, number>();
    let fieldDefault: number;
    const f = raw.fields ?? 'all-modifiable';
    if (typeof f === 'string') {
      if (!(f in FIELD_DEFAULT)) ctx.fail('validation-error', 'invalid-field-access', `table ${tid}: fields must be all-modifiable, all-view, all-none or a list`);
      fieldDefault = FIELD_DEFAULT[f];
    } else if (Array.isArray(f)) {
      fieldDefault = FIELD_DEFAULT['all-none'];
      for (const e of f) {
        const fid = ctx.resolveId(e.fieldId, 'fieldId');
        if (!table.fields.has(fid)) ctx.fail('validation-error', 'unknown-field', `field ${fid} is not in table ${tid}`);
        if (!(e.access in FIELD_ACCESS)) ctx.fail('validation-error', 'invalid-field-access', `field ${fid}: access must be modifiable, viewOnly or none`);
        if (fields.has(fid)) ctx.fail('validation-error', 'duplicate-field-access', `field ${fid} is listed twice for table ${tid}`);
        fields.set(fid, FIELD_ACCESS[e.access]);
      }
    } else {
      ctx.fail('validation-error', 'invalid-field-access', `table ${tid}: fields must be all-modifiable, all-view, all-none or a list`);
    }
    const b0 = ((raw.create ? 1 : 0) << 6) | (view << 4) | (edit << 2) | del;
    out.set(tid, { k2: B(b0, fieldDefault), calcs, fields });
  }
  return out;
}

function calcState(ctx: DesignPlanningContext, st: SecState, basePath: number[]): CalcStorageState {
  const key = basePath.join('.');
  let s = st.calcStates.get(key);
  if (!s) {
    const touched = plannedSubtreeTouched(ctx, basePath.map((n) => encPathInt(n)));
    let n: Node | undefined = cachedNode(ctx, 23, 2, 5);
    for (const seg of basePath.slice(3)) n = n?.child(seg);
    s = calcStorageStateOf(touched === 'deleted' ? undefined : n);
    st.calcStates.set(key, s);
  }
  return s;
}

function dbSetNode(ctx: DesignPlanningContext, id: number, ...rest: number[]): Node | undefined {
  let n = cachedNode(ctx, 23, 2, 5)?.child(id);
  for (const seg of rest) n = n?.child(seg);
  return n;
}

/** Removes a table entry's calculation node leaf by leaf and forgets its storage state. */
function removeCalcNode(ctx: DesignPlanningContext, st: SecState, setId: number, tid: number, key: number): void {
  const base = [23, 2, 5, setId, 5, tid, key];
  removeLeaves(ctx, base.map((n) => encPathInt(n)), dbSetNode(ctx, setId, 5, tid, key));
  st.calcStates.set(base.join('.'), { inline: new Map(), long: new Map() });
}

/** Rewrites a set's per-table record access to `planned` (empty map: no per-table entries). */
function applyTables(ctx: DesignPlanningContext, st: SecState, s: SetM, planned: Map<number, PlannedTable>): void {
  const sp = setPath(s.id);
  for (const [tid, old] of [...s.tables]) {
    if (planned.has(tid)) continue;
    removeLeaves(ctx, [...sp, P5, encPathInt(tid)], dbSetNode(ctx, s.id, 5, tid));
    for (const key of old.calcs.keys()) st.calcStates.set([23, 2, 5, s.id, 5, tid, key].join('.'), { inline: new Map(), long: new Map() });
    s.tables.delete(tid);
  }
  for (const [tid, p] of planned) {
    const tp = [...sp, P5, encPathInt(tid)];
    const old = s.tables.get(tid);
    const t: TableM = { k2: p.k2, calcs: new Map(), fields: new Map(p.fields) };
    putKv(ctx, tp, 2, p.k2);
    // Calculations: compile and write the new ones, remove the ones no longer limited by a calculation.
    const wanted = new Set(p.calcs.map((c) => c.key));
    for (const key of old?.calcs.keys() ?? []) if (!wanted.has(key)) removeCalcNode(ctx, st, s.id, tid, key);
    for (const c of p.calcs) {
      let compiled;
      try {
        compiled = compileCalcFormula(c.formula, buildCalcContextFromPlanning(ctx, c.occurrenceId));
      } catch (err) {
        failCalc(ctx, err, `table ${tid} record-access calculation`);
      }
      const base = [23, 2, 5, s.id, 5, tid, c.key];
      pushPuts(ctx, buildCalcNodeEdits(base, compiled, calcState(ctx, st, base)));
      t.calcs.set(c.key, { k4: compiled.k4, k6: compiled.k6 });
    }
    // Per-field access: put the listed bytes, delete entries no longer listed.
    const fp = [...tp, P5];
    for (const fid of old?.fields.keys() ?? []) if (!p.fields.has(fid)) delKv(ctx, fp, fid);
    for (const [fid, v] of p.fields) if (old?.fields.get(fid) !== v) putKv(ctx, fp, fid, B(v));
    s.tables.set(tid, t);
  }
}

function designByte(ctx: DesignPlanningContext, key: number, level: unknown, what: string): Buffer {
  if (level === 'modifiable' || level === 'viewOnly') return B(DESIGN_BYTES[key][level]);
  if (level === 'none') {
    ctx.fail('unsupported', 'design-access-none-undecoded', `${what}: "none" is not stored in any FileMaker file seen, so its byte is not known`);
  }
  ctx.fail('validation-error', 'invalid-design-access', `${what} must be modifiable, viewOnly or none`);
}

function handleUpsertPrivilegeSet(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpsertPrivilegeSetOperation;
  const st = secState(ctx);
  const isUpdate = op.privilegeSetId !== undefined;
  let s: SetM;
  let id: number;
  if (isUpdate) {
    id = ctx.resolveId(op.privilegeSetId!, 'privilegeSetId');
    const found = st.sets.get(id);
    if (!found) ctx.fail('validation-error', 'unknown-privilege-set', `privilege set ${id} does not exist`);
    if (id === FULL_ACCESS_SET) ctx.fail('conflict', 'builtin-privilege-set', 'the built-in [Full Access] privilege set cannot be modified');
    s = found;
    const keys: (keyof UpsertPrivilegeSetOperation)[] = ['name', 'comment', 'records', 'layouts', 'scripts', 'valueLists', 'printing', 'exporting', 'allowModifyPassword', 'idleDisconnect', 'menus'];
    if (keys.every((k) => op[k] === undefined)) ctx.fail('validation-error', 'empty-privilege-set-update', 'upsert_privilege_set on an existing set needs at least one property to change');
    if (BUILTIN_SET_IDS.has(id) && op.name !== undefined && op.name !== s.name) {
      ctx.fail('conflict', 'builtin-privilege-set', `the built-in privilege set ${s.name} cannot be renamed`);
    }
  } else {
    if (op.name === undefined) ctx.fail('validation-error', 'invalid-privilege-set-name', 'name is required when creating a privilege set');
    id = st.hdr.get(2)!.lastId + 1;
    s = { id, name: '', tables: new Map(), app: new Map() };
  }
  const name = op.name !== undefined && op.name !== s.name ? validateName(ctx, op.name, 'privilege-set') : s.name;
  if (name !== s.name || !isUpdate) {
    if (/^\[.*\]$/.test(name)) ctx.fail('conflict', 'builtin-privilege-set', `"${name}" is a built-in privilege set name`);
    for (const other of st.sets.values()) {
      if (other.id !== id && foldSetName(other.name) === foldSetName(name)) ctx.fail('conflict', 'duplicate-privilege-set-name', `privilege set "${name}" already exists`);
    }
  }
  if (op.comment !== undefined && typeof op.comment !== 'string') ctx.fail('validation-error', 'invalid-privilege-set-comment', 'comment must be a string');
  for (const k of ['printing', 'exporting', 'allowModifyPassword', 'idleDisconnect'] as const) {
    if (op[k] !== undefined && typeof op[k] !== 'boolean') ctx.fail('validation-error', 'invalid-privilege-set-option', `${k} must be a boolean`);
  }
  if (op.menus !== undefined && op.menus !== 'all') {
    if (op.menus === 'editingOnly' || op.menus === 'minimum') {
      ctx.fail('unsupported', 'menu-access-undecoded', `menus "${op.menus}" is not stored in any FileMaker file seen, so its bits are not known (only "all" is)`);
    }
    ctx.fail('validation-error', 'invalid-menu-access', 'menus must be all, editingOnly or minimum');
  }

  // Record access.
  let rootK2: Buffer | undefined;
  let planned: Map<number, PlannedTable> | undefined;
  const records = op.records ?? (isUpdate ? undefined : 'all-none');
  if (records !== undefined) {
    if (typeof records === 'string') {
      if (!(records in RECORD_PRESETS)) ctx.fail('validation-error', 'invalid-record-access', 'records must be a preset or { custom: [...] }');
      rootK2 = RECORD_PRESETS[records];
      planned = new Map();
    } else if (records && typeof records === 'object' && 'custom' in records) {
      planned = planCustomTables(ctx, records.custom);
      rootK2 = CUSTOM_ROOT;
    } else {
      ctx.fail('validation-error', 'invalid-record-access', 'records must be a preset or { custom: [...] }');
    }
  }
  // Design access.
  const design = new Map<number, Buffer>();
  for (const [k, key] of Object.entries(DESIGN_KEYS)) {
    const level = op[k as keyof typeof DESIGN_KEYS];
    if (level !== undefined) design.set(key, designByte(ctx, key, level, k));
    else if (!isUpdate) design.set(key, B(DESIGN_BYTES[key].viewOnly));
  }
  // Other options.
  const touchesOptions = ['printing', 'exporting', 'allowModifyPassword', 'idleDisconnect', 'menus'].some((k) => op[k as keyof UpsertPrivilegeSetOperation] !== undefined);
  let k10 = s.k10;
  if (touchesOptions || !isUpdate) {
    if (isUpdate && s.k10 && s.k10.length !== 2) ctx.fail('unsupported', 'undecoded-privilege-set-options', `privilege set ${id} stores its options in a form this writer cannot rewrite`);
    let w = s.k10?.length === 2 ? s.k10.readUInt16BE(0) : OPT_DEFAULT;
    const setBit = (bit: number, on: boolean | undefined) => {
      if (on === undefined) return;
      w = on ? w | bit : w & ~bit;
    };
    setBit(OPT_PRINT, op.printing);
    setBit(OPT_EXPORT, op.exporting);
    setBit(OPT_MODIFY_PASSWORD, op.allowModifyPassword);
    setBit(OPT_NO_IDLE_DISCONNECT, op.idleDisconnect === undefined ? undefined : !op.idleDisconnect);
    if (op.menus === 'all') w &= ~OPT_MENUS;
    k10 = B((w >> 8) & 0xff, w & 0xff);
  }
  const commentEnc = op.comment ? encodeTextOrFail(ctx, op.comment, 'privilege set comment') : undefined;

  const path = setPath(id);
  if (!isUpdate) {
    ctx.registerHandle(op.handle, id);
    addMember(ctx, st, 2, id, name);
    newNodeStampEdits(ctx, path);
    st.sets.set(id, s);
  } else {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    if (name !== s.name) renameIndex(ctx, 2, id, s.name, name);
    touchCatalog(ctx, st, 2);
    touchNodeStampEdits(ctx, path);
    bumpMemberModCount(ctx, path, s);
  }
  const previousName = s.name;
  if (name !== s.name || !isUpdate) {
    s.name = name;
    putKv(ctx, path, 16, encodeText(name));
  }
  if (op.comment !== undefined) {
    emitTextOrLong(ctx, path, dbSetNode(ctx, id), 3, commentEnc);
    s.comment = op.comment || undefined;
  }
  if (rootK2 && planned) {
    s.k2 = rootK2;
    putKv(ctx, path, 2, rootK2);
    applyTables(ctx, st, s, planned);
  }
  for (const [key, v] of design) {
    s.app.set(key, v);
    putKv(ctx, [...path, P9], key, v);
  }
  if (k10 && (!s.k10 || !k10.equals(s.k10))) {
    s.k10 = k10;
    putKv(ctx, path, 10, k10);
  }
  writeSetCrc(ctx, st, s, !isUpdate);

  pushResult(ctx, {
    op: 'upsert_privilege_set',
    ...(op.handle ? { handle: op.handle } : {}),
    id,
    privilegeSetId: id,
    name,
    created: !isUpdate,
    ...(isUpdate && previousName !== name ? { previousName } : {}),
  });
}

function handleDeletePrivilegeSet(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeletePrivilegeSetOperation;
  const st = secState(ctx);
  const id = ctx.resolveId(op.privilegeSetId, 'privilegeSetId');
  const s = st.sets.get(id);
  if (!s) ctx.fail('validation-error', 'unknown-privilege-set', `privilege set ${id} does not exist`);
  if (id === FULL_ACCESS_SET) ctx.fail('conflict', 'builtin-privilege-set', 'the built-in [Full Access] privilege set cannot be deleted');
  const users = [...st.accounts.values()].filter((a) => serialIdOf(a.k11) === id).map((a) => a.id);
  if (users.length && op.force !== true) {
    ctx.fail('validation-error', 'privilege-set-in-use', `privilege set "${s.name}" is assigned to account(s) ${users.join(', ')}; pass force: true to delete it anyway`);
  }
  // Drop the set from every extended privilege that lists it.
  const removedFrom: number[] = [];
  for (const e of st.exts.values()) {
    const at = e.members.findIndex((d) => memberId(d) === id);
    if (at < 0) continue;
    const ep = extPath(e.id);
    delData(ctx, [...ep, P5], e.members[at]);
    e.members.splice(at, 1);
    if (!e.members.length && e.k2) {
      e.k2 = undefined;
      delKv(ctx, ep, 2);
    }
    touchNodeStampEdits(ctx, ep);
    writeExtCrc(ctx, e);
    removedFrom.push(e.id);
  }
  if (removedFrom.length) touchCatalog(ctx, st, 3);
  if (s.crc) delData(ctx, [P23, P2, P1, P8, s.crc], encPathInt(id));
  deleteMember(ctx, st, 2, id, s.name);
  for (const k of [...st.calcStates.keys()]) if (k.startsWith(`23.2.5.${id}.`)) st.calcStates.delete(k);
  st.sets.delete(id);
  pushResult(ctx, {
    op: 'delete_privilege_set',
    id,
    privilegeSetId: id,
    name: s.name,
    ...(users.length ? { orphanedAccountIds: users } : {}),
    ...(removedFrom.length ? { removedFromExtendedPrivilegeIds: removedFrom } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Extended privileges
// ---------------------------------------------------------------------------------------------------------------

const KEYWORD = /^[A-Za-z0-9_]+$/;

function handleUpsertExtendedPrivilege(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as UpsertExtendedPrivilegeOperation;
  const st = secState(ctx);
  const isUpdate = op.extendedPrivilegeId !== undefined;
  let e: ExtM;
  let id: number;
  if (isUpdate) {
    id = ctx.resolveId(op.extendedPrivilegeId!, 'extendedPrivilegeId');
    const found = st.exts.get(id);
    if (!found) ctx.fail('validation-error', 'unknown-extended-privilege', `extended privilege ${id} does not exist`);
    e = found;
    if (op.keyword === undefined && op.description === undefined && op.privilegeSetIds === undefined) {
      ctx.fail('validation-error', 'empty-extended-privilege-update', 'upsert_extended_privilege on an existing privilege needs keyword, description or privilegeSetIds');
    }
  } else {
    if (op.keyword === undefined) ctx.fail('validation-error', 'invalid-extended-privilege-keyword', 'keyword is required when creating an extended privilege');
    id = st.hdr.get(3)!.lastId + 1;
    e = { id, name: '', members: [] };
  }
  const name = op.keyword !== undefined && op.keyword !== e.name ? validateName(ctx, op.keyword, 'extended-privilege') : e.name;
  if (name !== e.name || !isUpdate) {
    if (!KEYWORD.test(name)) ctx.fail('validation-error', 'invalid-extended-privilege-keyword', 'keyword must be letters, digits or "_"');
    for (const other of st.exts.values()) {
      if (other.id !== id && other.name.toLowerCase() === name.toLowerCase()) ctx.fail('conflict', 'duplicate-extended-privilege', `extended privilege "${name}" already exists`);
    }
  }
  if (op.description !== undefined && typeof op.description !== 'string') ctx.fail('validation-error', 'invalid-extended-privilege-description', 'description must be a string');
  let members: Buffer[] | undefined;
  if (op.privilegeSetIds !== undefined) {
    if (!Array.isArray(op.privilegeSetIds)) ctx.fail('validation-error', 'invalid-privilege-set-ids', 'privilegeSetIds must be an array');
    const ids = new Set<number>();
    for (const ref of op.privilegeSetIds) ids.add(resolveSet(ctx, st, ref, 'privilegeSetIds'));
    members = [...ids].sort((a, b) => a - b).map((sid) => memberData(ctx, sid));
  }
  const descEnc = op.description ? encodeTextOrFail(ctx, op.description, 'extended privilege description') : undefined;

  const path = extPath(id);
  if (!isUpdate) {
    ctx.registerHandle(op.handle, id);
    addMember(ctx, st, 3, id, name);
    newNodeStampEdits(ctx, path);
    st.exts.set(id, e);
  } else {
    if (op.handle !== undefined) ctx.registerHandle(op.handle, id);
    if (name !== e.name) renameIndex(ctx, 3, id, e.name, name);
    touchCatalog(ctx, st, 3);
    touchNodeStampEdits(ctx, path);
    bumpMemberModCount(ctx, path, e);
  }
  const previousName = e.name;
  if (name !== e.name || !isUpdate) {
    e.name = name;
    putKv(ctx, path, 16, encodeText(name));
  }
  if (op.description !== undefined) {
    emitTextOrLong(ctx, path, cachedNode(ctx, 23, 3, 5)?.child(id), 3, descEnc);
    e.desc = op.description || undefined;
  }
  if (members) {
    const keep = new Set(members.map((m) => m.toString('hex')));
    const had = new Set(e.members.map((m) => m.toString('hex')));
    for (const m of e.members) if (!keep.has(m.toString('hex'))) delData(ctx, [...path, P5], m);
    for (const m of members) if (!had.has(m.toString('hex'))) putData(ctx, [...path, P5], m);
    e.members = members;
    if (members.length && !(e.k2 && e.k2.equals(B(1, 1)))) {
      e.k2 = B(1, 1);
      putKv(ctx, path, 2, e.k2);
    } else if (!members.length && e.k2) {
      e.k2 = undefined;
      delKv(ctx, path, 2);
    }
  }
  writeExtCrc(ctx, e);
  pushResult(ctx, {
    op: 'upsert_extended_privilege',
    ...(op.handle ? { handle: op.handle } : {}),
    id,
    extendedPrivilegeId: id,
    keyword: name,
    privilegeSetIds: e.members.map(memberId),
    created: !isUpdate,
    ...(isUpdate && previousName !== name ? { previousKeyword: previousName } : {}),
  });
}

function handleDeleteExtendedPrivilege(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as unknown as DeleteExtendedPrivilegeOperation;
  const st = secState(ctx);
  const id = ctx.resolveId(op.extendedPrivilegeId, 'extendedPrivilegeId');
  const e = st.exts.get(id);
  if (!e) ctx.fail('validation-error', 'unknown-extended-privilege', `extended privilege ${id} does not exist`);
  deleteMember(ctx, st, 3, id, e.name);
  st.exts.delete(id);
  pushResult(ctx, { op: 'delete_extended_privilege', id, extendedPrivilegeId: id, keyword: e.name });
}

registerDesignExtension('upsert_account', handleUpsertAccount);
registerDesignExtension('delete_account', handleDeleteAccount);
registerDesignExtension('upsert_privilege_set', handleUpsertPrivilegeSet);
registerDesignExtension('delete_privilege_set', handleDeletePrivilegeSet);
registerDesignExtension('upsert_extended_privilege', handleUpsertExtendedPrivilege);
registerDesignExtension('delete_extended_privilege', handleDeleteExtendedPrivilege);

/** Exposed for evals: the CRC recipes, so a candidate's stored CRCs can be recomputed from its own bytes. */
export const securityCrcInternals = { accountCrc, setCrc, extCrc, accessCrcBytes, decodeStatus, encodeStatus };
