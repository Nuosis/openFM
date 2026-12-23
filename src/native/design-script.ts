// Native FileMaker script catalog & script step writer (WO-4 / R7 / C3, Wave 2B; Tier-B steps Wave 3A).
//
// Design operations registered here:
//   - upsert_script       create a script, or fully replace an existing script's steps (optionally rename it,
//                         set "Run script with full access privileges")
//   - patch_script_steps  surgical insert / replace / delete / enable-disable of steps on ANY existing script; untouched
//                         step records keep their bytes and their [17, 5, S, 5, inst] parameter subtrees are not rewritten
//   - delete_script       remove a script from the catalog
//   - organize_scripts    rename, full-access flag, new folder, display-order permutation
//
// Script catalog layout (read off FileMaker-written files: Flicks, Charts and a 179-entry production catalog):
//   [17, 1]        k0 = last allocated member id (serial key), k4 = u32 member count, k8 = integrity digest,
//                  k252 = modification count, k31875 = timestamp
//   [17, 1, 1]     name index: kvlong <collation weights> 00 00 00 [+ path int id when the name is taken] -> serial(id)
//   [17, 1, 3]     DISPLAY ORDER: kvlong u32(ordinal 1..count) -> serial(id) (folders and folder ends included)
//   [17, 1, 7, id] k16 name, k240 kind (u64: 1 folder, 2 folder end "--", bit 3 hidden from menu), k241 private
//                  flags (u64; 1 = run with full access privileges)
//   [17, 5, id]    k4 step table (28-byte records; kv <= 228 bytes, one segment <= 999, else child 4 holding
//                  k0 = u32 total length and 1000-byte parts), k5 child: k0 = last allocated step instance id and
//                  one parameter subtree per instance, k16 name, k19, k216 UUID, k240/k241 as above, k252, k3187x
//
// The [17, 1] k8 digest is an MD5 over every [17, 1, 7] member in raw
// B-tree key order (encPathInt(id)) of uint64_be(k241 flags) followed by UTF-16BE(name). Verified: Flicks (22
// members incl. folders), Charts, and a production file with 179 members (one without a [17, 5] node, three
// with k241 = 1) all reproduce their stored digest.
//
// Step record (28 bytes): 0 = size, 1 = length, 2.. = path-int step instance id (2 bytes from 128 on);
// 6.. = first reference [size][length][path int] (layout / script / table occurrence); 12.. = field reference;
// 19 = repetition; 20-21 = step id (0x10000 - id when disabled); 22-23 = choice; 24-27 = option flags.
// Parameter slots live at [17, 5, S, 5, inst, <00 nn>] where slot 128 + nn is written as the two raw bytes 00 nn
// (exactly as FileMaker writes them; the reader decodes 00 nn as 128 + nn). A slot holds a calculation at child 5
// (k4/k5/k6 via buildCalcNodeEdits) and/or text at key 1.
//
// Step coverage: Tier A is encoded in buildStep below; every other step type (Tier B: sort, transactions, Data API,
// web viewer, files / data files, PDF / Excel, windows / menus / OnTimer, insert / edit, accounts, AI, the
// catalog-driven zero-option steps and the raw_step escape hatch) is encoded by src/native/design-script-tierb.ts
// through the TierBKit built in buildStep's default branch. Unknown types are still refused as unsupported-script-step.
//
// Remote-wire safety: every catalog-level value (header, name index, ordinal index, step tables, member nodes) is
// re-emitted per batch as ONE diff against the file as it was read, replacing this module's earlier edits for the
// same group by identity. A key is therefore never both put and deleted in one transaction, and a subtree delete is
// only emitted for a path that receives no put (fresh instance ids are never reused).

import { createHash } from 'node:crypto';
import type { Node } from '../../vendor/fmp12-reader/src/tree.ts';
import { catalogCollationWeights, encodeToRef, type CatalogEdit } from './catalog-chunks.ts';
import {
  CALC_LONG_PART_SIZE,
  CalcCompileError,
  MAX_INLINE_CALC_SEGMENT,
  buildCalcContextFromPlanning,
  buildCalcNodeEdits,
  compileCalcFormula,
  type CalcCompileContext,
  type CompiledCalc,
} from './design-calc.ts';
import {
  randomUuid16,
  readNode,
  registerDesignExtension,
  u32be,
  type DesignExtensionOperation,
  type DesignOperationResult,
  type DesignPlanningContext,
  type IdOrHandle,
} from './design-write.ts';
import { MAX_INLINE_VALUE, decodeSerialKey, encodeSerialKey, encodeText } from './encode.ts';
import { encPathInt } from './split.ts';
import { encodeTierBStep, type TierBKit, type TierBScriptStepSpec } from './design-script-tierb.ts';

export { TIER_B_STEP_CATALOG, type TierBScriptStepSpec } from './design-script-tierb.ts';

// ---------------------------------------------------------------------------------------------------------------
// Public operation shapes
// ---------------------------------------------------------------------------------------------------------------

export type GoToWhich = 'first' | 'last' | 'prev' | 'next' | 'byCalculation';

interface StepBase {
  /** Store the step disabled (commented out in the Script Workspace). */
  readonly disabled?: boolean;
}

type Simple<T extends string> = StepBase & { readonly type: T };
type Toggle<T extends string> = StepBase & { readonly type: T; readonly on: boolean };
type DialogStep<T extends string> = StepBase & { readonly type: T; readonly noDialog?: boolean };
type PauseStep<T extends string> = StepBase & { readonly type: T; readonly pause?: boolean };

export type SupportedScriptStepSpec =
  // Control flow
  | (StepBase & { readonly type: 'if'; readonly conditionFormula: string })
  | (StepBase & { readonly type: 'else_if'; readonly conditionFormula: string })
  | Simple<'else'>
  | Simple<'end_if'>
  | Simple<'loop'>
  | (StepBase & { readonly type: 'exit_loop_if'; readonly conditionFormula: string })
  | Simple<'end_loop'>
  | Simple<'halt_script'>
  | (StepBase & { readonly type: 'exit_script'; readonly resultFormula?: string; readonly occurrenceId?: IdOrHandle })
  | (StepBase & { readonly type: 'pause_resume_script'; readonly indefinitely?: boolean; readonly durationFormula?: string })
  // Variables & environment
  | (StepBase & { readonly type: 'set_variable'; readonly name: string; readonly valueFormula: string; readonly repetitionFormula?: string })
  | (StepBase & { readonly type: 'comment'; readonly text?: string })
  | Toggle<'set_error_capture'>
  | Toggle<'allow_user_abort'>
  | Simple<'beep'>
  | Toggle<'set_use_system_formats'>
  // Script calls
  | (StepBase & { readonly type: 'perform_script'; readonly scriptId?: IdOrHandle; readonly scriptNameFormula?: string; readonly parameterFormula?: string })
  | (StepBase & {
      readonly type: 'perform_script_on_server';
      readonly scriptId?: IdOrHandle;
      readonly scriptNameFormula?: string;
      readonly parameterFormula?: string;
      readonly waitForCompletion?: boolean;
    })
  // Fields & records
  | (StepBase & {
      readonly type: 'set_field';
      readonly occurrenceId: IdOrHandle;
      readonly fieldId: IdOrHandle;
      readonly valueFormula: string;
      readonly repetitionFormula?: string;
    })
  | (StepBase & { readonly type: 'set_field_by_name'; readonly targetNameFormula: string; readonly valueFormula: string })
  | (StepBase & { readonly type: 'commit_records'; readonly noDialog?: boolean; readonly skipValidation?: boolean; readonly forceEssLock?: boolean })
  | DialogStep<'revert_record'>
  | Simple<'new_record'>
  | Simple<'duplicate_record'>
  | DialogStep<'delete_record'>
  | DialogStep<'delete_all_records'>
  | Simple<'open_record'>
  | DialogStep<'delete_portal_row'>
  // Navigation
  | (StepBase & {
      readonly type: 'go_to_layout';
      readonly layoutId?: IdOrHandle;
      readonly original?: boolean;
      readonly layoutNameFormula?: string;
      readonly layoutNumberFormula?: string;
    })
  | (StepBase & {
      readonly type: 'go_to_record';
      readonly which: GoToWhich;
      readonly calculationFormula?: string;
      readonly exitAfterLast?: boolean;
      readonly noDialog?: boolean;
    })
  | (StepBase & {
      readonly type: 'go_to_related_record';
      readonly occurrenceId: IdOrHandle;
      readonly layoutId?: IdOrHandle;
      readonly showOnlyRelated?: boolean;
      readonly matchFoundSet?: boolean;
      readonly newWindow?: boolean;
    })
  | (StepBase & { readonly type: 'go_to_field'; readonly occurrenceId?: IdOrHandle; readonly fieldId?: IdOrHandle; readonly selectPerform?: boolean })
  | (StepBase & { readonly type: 'go_to_object'; readonly objectNameFormula: string; readonly repetitionFormula?: string })
  | (StepBase & {
      readonly type: 'go_to_portal_row';
      readonly which: GoToWhich;
      readonly calculationFormula?: string;
      readonly select?: boolean;
      readonly exitAfterLast?: boolean;
      readonly noDialog?: boolean;
    })
  // Find & found sets
  | PauseStep<'enter_find_mode'>
  | PauseStep<'enter_browse_mode'>
  | PauseStep<'enter_preview_mode'>
  | Simple<'perform_find'>
  | Simple<'constrain_found_set'>
  | Simple<'extend_found_set'>
  | Simple<'show_all_records'>
  | Simple<'show_omitted_only'>
  | Simple<'omit_record'>
  | (StepBase & { readonly type: 'omit_multiple_records'; readonly countFormula: string; readonly noDialog?: boolean })
  | Simple<'unsort_records'>
  // Windows & UI
  | (StepBase & {
      readonly type: 'new_window';
      readonly nameFormula?: string;
      readonly style?: 'document' | 'floating' | 'dialog' | 'card';
      readonly layoutId?: IdOrHandle;
      readonly topFormula?: string;
      readonly leftFormula?: string;
      readonly heightFormula?: string;
      readonly widthFormula?: string;
    })
  | (StepBase & { readonly type: 'select_window'; readonly current?: boolean; readonly nameFormula?: string })
  | (StepBase & { readonly type: 'close_window'; readonly current?: boolean; readonly nameFormula?: string })
  | (StepBase & { readonly type: 'adjust_window'; readonly mode: 'resizeToFit' | 'maximize' | 'minimize' | 'restore' | 'hide' })
  | Simple<'freeze_window'>
  | (StepBase & { readonly type: 'refresh_window'; readonly flushCachedJoinResults?: boolean; readonly flushCachedExternalData?: boolean })
  | (StepBase & { readonly type: 'refresh_object'; readonly objectNameFormula: string; readonly repetitionFormula?: string })
  | (StepBase & { readonly type: 'refresh_portal'; readonly objectNameFormula: string })
  | (StepBase & {
      readonly type: 'show_custom_dialog';
      readonly titleFormula: string;
      readonly messageFormula: string;
      readonly button1?: string;
      readonly button2?: string;
      readonly button3?: string;
      /** C3 compatibility alias for button1. */
      readonly buttonLabel?: string;
      readonly occurrenceId?: IdOrHandle;
    })
  | Simple<'close_popover'>
  | (StepBase & { readonly type: 'set_window_title'; readonly titleFormula: string })
  // Network / URL
  | (StepBase & {
      readonly type: 'insert_from_url';
      readonly targetVariable?: string;
      readonly target?: { readonly occurrenceId: IdOrHandle; readonly fieldId: IdOrHandle };
      readonly urlFormula: string;
      readonly curlOptionsFormula?: string;
      readonly verifySsl?: boolean;
      readonly noDialog?: boolean;
      readonly select?: boolean;
      readonly doNotAutoEncode?: boolean;
    })
  // Tier B (design-script-tierb.ts)
  | TierBScriptStepSpec;

export interface UpsertScriptOperation extends DesignExtensionOperation {
  readonly op: 'upsert_script';
  readonly handle?: string;
  readonly scriptId?: IdOrHandle;
  readonly name: string;
  readonly contextOccurrenceId?: IdOrHandle;
  readonly grantFullAccess?: boolean;
  readonly steps: readonly SupportedScriptStepSpec[];
}

export type ScriptStepPatch =
  | { readonly action: 'insert'; readonly atIndex: number; readonly steps: readonly SupportedScriptStepSpec[] }
  | { readonly action: 'replace'; readonly index: number; readonly step: SupportedScriptStepSpec }
  | { readonly action: 'delete'; readonly index: number; readonly count?: number }
  | { readonly action: 'set_enabled'; readonly index: number; readonly enabled: boolean };

export interface PatchScriptStepsOperation extends DesignExtensionOperation {
  readonly op: 'patch_script_steps';
  readonly scriptId: IdOrHandle;
  readonly contextOccurrenceId?: IdOrHandle;
  /** Applied in order; each index refers to the step list as left by the previous patch. */
  readonly patches: readonly ScriptStepPatch[];
}

export interface DeleteScriptOperation extends DesignExtensionOperation {
  readonly op: 'delete_script';
  readonly scriptId: IdOrHandle;
}

export interface OrganizeScriptsOperation extends DesignExtensionOperation {
  readonly op: 'organize_scripts';
  readonly rename?: { readonly scriptId: IdOrHandle; readonly name: string };
  readonly setGrantFullAccess?: { readonly scriptId: IdOrHandle; readonly grantFullAccess: boolean };
  readonly createFolder?: { readonly name: string; readonly handle?: string; readonly insertAtIndex?: number };
  /** The complete display order ([17, 1, 3]) as an exact permutation of every script, folder and folder end. */
  readonly reorder?: readonly IdOrHandle[];
}

// ---------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------

const STEP_RECORD_SIZE = 28;
/** Steps accepted in one script (FileMaker-written production scripts reach several hundred). */
export const MAX_SCRIPT_STEPS = 10_000;
/** Step instance ids are read back from record bytes 2-3 as at most a 2-byte path integer. */
const MAX_STEP_INSTANCE_ID = 0x4080 - 1;
const MAX_SCRIPT_NAME_LENGTH = 100;
const FLAGS_FOLDER = Buffer.from('0000000000000001', 'hex');
const FLAGS_FOLDER_END = Buffer.from('0000000000000002', 'hex');
const FULL_ACCESS_FLAGS = Buffer.from('0000000000000001', 'hex');
const GO_TO_CHOICE: Record<GoToWhich, number> = { first: 1, last: 2, prev: 3, next: 4, byCalculation: 5 };
const ADJUST_CHOICE = { resizeToFit: 1, maximize: 2, minimize: 3, restore: 4, hide: 5 } as const;
/** New Window style options (slot 128 key 3) as FileMaker writes them for Document and Card windows. */
const WINDOW_STYLE_K3: Record<'document' | 'card', Buffer> = {
  document: Buffer.from('40270602', 'hex'),
  card: Buffer.from('c0010002', 'hex'),
};
/** Go to Related Record "new window" options observed on a FileMaker-written step. */
const GTRR_NEW_WINDOW_K3 = Buffer.from('40070202', 'hex');

const P17 = Buffer.of(17);
const P1 = Buffer.of(1);
const P3 = Buffer.of(3);
const P5 = Buffer.of(5);
const P7 = Buffer.of(7);

// ---------------------------------------------------------------------------------------------------------------
// Integrity digest
// ---------------------------------------------------------------------------------------------------------------

export interface ScriptCatalogMember {
  readonly id: number;
  readonly rawId: Buffer;
  name: string;
  privateFlags: bigint;
}

/**
 * Computes the 16-byte ScriptCatalog integrity digest stored at `[17, 1] k8`.
 * Computes the [17, 1] script-index MD5 digest over every member of `[17, 1, 7]` (scripts,
 * folders, folder ends, separators) in raw B-tree key order (`encPathInt(id)`), hashing
 * `uint64_be(privateMemberFlags)` (the member's k241 value, 0 when absent) followed by `UTF-16BE(name)`.
 */
export function computeScriptCatalogHash(members: Iterable<ScriptCatalogMember>): Buffer {
  const ordered = [...members].sort((a, b) => Buffer.compare(a.rawId, b.rawId));
  const hash = createHash('md5');
  const flagBuf = Buffer.alloc(8);
  for (const m of ordered) {
    flagBuf.writeBigUInt64BE(BigInt.asUintN(64, m.privateFlags), 0);
    hash.update(flagBuf);
    const nameUtf16 = Buffer.alloc(m.name.length * 2);
    for (let i = 0; i < m.name.length; i++) nameUtf16.writeUInt16BE(m.name.charCodeAt(i), i * 2);
    hash.update(nameUtf16);
  }
  return hash.digest();
}

// ---------------------------------------------------------------------------------------------------------------
// Long-value storage (step tables, long text) — same layout as calculation streams
// ---------------------------------------------------------------------------------------------------------------

type EntryKind = 'kv' | 'segment';

interface LongStorage {
  /** Inline representations of the value at the owner node's key. */
  readonly inline: Set<EntryKind>;
  /** Entries of the long-value child node (index 0 = length header). */
  readonly parts: Map<number, Set<EntryKind>>;
}

const emptyStorage = (): LongStorage => ({ inline: new Set(), parts: new Map() });

function storageOf(owner: Node | undefined, key: number): LongStorage {
  const st = emptyStorage();
  if (!owner) return st;
  if (owner.kv.has(key)) st.inline.add('kv');
  if (owner.segments.has(key)) st.inline.add('segment');
  const child = owner.children.get(key);
  if (child) {
    const add = (k: number, kind: EntryKind) => {
      let s = st.parts.get(k);
      if (!s) st.parts.set(k, (s = new Set()));
      s.add(kind);
    };
    for (const k of child.kv.keys()) add(k, 'kv');
    for (const k of child.segments.keys()) add(k, 'segment');
  }
  return st;
}

function readLongValue(owner: Node | undefined, key: number): Buffer | undefined {
  if (!owner) return undefined;
  const kv = owner.kv.get(key);
  if (kv) return Buffer.from(kv);
  const seg = owner.segments.get(key);
  if (seg) return Buffer.from(seg);
  const long = owner.children.get(key)?.longBytes();
  return long ? Buffer.from(long) : undefined;
}

const entryKey = (kind: EntryKind, index: number): CatalogEdit['key'] =>
  kind === 'kv' ? { kind: 'kv', key: index } : { kind: 'segment', index };

/**
 * Edits that store `bytes` at `owner[key]` (undefined = remove the value) given the representation the file
 * currently holds (`orig`). Inline kv up to 228 bytes; one segment up to 999 bytes (when allowed); otherwise a
 * child node `key` with k0 = u32 total length and 1000-byte parts. Stale entries are deleted by exact entry; no put
 * and delete ever name the same entry, and no subtree is deleted.
 */
function longValueEdits(owner: Buffer[], key: number, bytes: Buffer | undefined, orig: LongStorage, allowSegment = true): CatalogEdit[] {
  const out: CatalogEdit[] = [];
  const childPath = [...owner, encPathInt(key)];
  let inlineKind: EntryKind | undefined;
  const newParts = new Map<number, EntryKind>();
  if (bytes !== undefined && bytes.length > 0) {
    if (bytes.length <= MAX_INLINE_VALUE) inlineKind = 'kv';
    else if (allowSegment && bytes.length <= MAX_INLINE_CALC_SEGMENT) inlineKind = 'segment';
    if (inlineKind) {
      out.push({ op: 'put', path: owner, key: entryKey(inlineKind, key), data: bytes });
    } else {
      out.push({ op: 'put', path: childPath, key: { kind: 'kv', key: 0 }, data: u32be(bytes.length) });
      newParts.set(0, 'kv');
      const count = Math.ceil(bytes.length / CALC_LONG_PART_SIZE);
      for (let i = 1; i <= count; i++) {
        const slice = Buffer.from(bytes.subarray((i - 1) * CALC_LONG_PART_SIZE, i * CALC_LONG_PART_SIZE));
        const kind: EntryKind = slice.length <= MAX_INLINE_VALUE ? 'kv' : 'segment';
        newParts.set(i, kind);
        out.push({ op: 'put', path: childPath, key: entryKey(kind, i), data: slice });
      }
    }
  }
  for (const kind of orig.inline) if (kind !== inlineKind) out.push({ op: 'delete', path: owner, key: entryKey(kind, key) });
  for (const [idx, kinds] of orig.parts) {
    for (const kind of kinds) if (newParts.get(idx) !== kind) out.push({ op: 'delete', path: childPath, key: entryKey(kind, idx) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Batch state
// ---------------------------------------------------------------------------------------------------------------

type MemberKind = 'item' | 'folder' | 'folder-end' | 'separator';

interface MemberState {
  readonly id: number;
  name: string;
  readonly origName: string;
  readonly kind: MemberKind;
  flags: bigint;
  readonly origFlags: bigint;
  readonly isNew: boolean;
  /** The original name is stored as a long value (child 16) and cannot be rewritten in place. */
  readonly longName: boolean;
  /** [17, 5, id] exists in the file. */
  readonly hasDefinition: boolean;
  readonly origK252: number;
  touched: boolean;
  deleted: boolean;
}

interface StepRecord {
  bytes: Buffer;
  readonly inst: number;
}

interface ScriptState {
  readonly id: number;
  steps: StepRecord[];
  lastInst: number;
  readonly origLastInst: number;
  readonly origInsts: ReadonlySet<number>;
  readonly origK4: LongStorage;
  /** Instance ids created in this batch whose parameter edits are still live. */
  readonly newInsts: Set<number>;
  stepsChanged: boolean;
}

interface ScriptBatchState {
  readonly members: Map<number, MemberState>;
  order: number[];
  readonly origOrder: readonly number[];
  readonly orderTrusted: boolean;
  readonly origNameKeys: Map<number, Buffer>;
  readonly origLastId: number;
  lastId: number;
  readonly origCount: number;
  readonly origModCount: number;
  readonly headerExists: boolean;
  ops: number;
  readonly scripts: Map<number, ScriptState>;
  readonly groups: Map<string, CatalogEdit[]>;
}

const scriptBatchStates = new WeakMap<DesignPlanningContext, ScriptBatchState>();

function u64(buf: Uint8Array | undefined): bigint {
  if (!buf || buf.length === 0) return 0n;
  let v = 0n;
  for (const b of buf) v = (v << 8n) | BigInt(b);
  return v;
}

function kindOf(n: Node): MemberKind {
  const v = n.kv.get(240);
  const name = n.name;
  if (v && v.length) {
    const t = v[v.length - 1];
    if ((t & 0x07) === 2) return 'folder-end';
    if (t & 1) return 'folder';
  }
  return name === '-' ? 'separator' : 'item';
}

function getScriptBatchState(ctx: DesignPlanningContext): ScriptBatchState {
  let state = scriptBatchStates.get(ctx);
  if (state) return state;

  const hdr = readNode(ctx.db, 17, 1);
  const data = readNode(ctx.db, 17, 5);
  const members = new Map<number, MemberState>();
  const orderNode = hdr?.children.get(7);
  const memberSource = orderNode && orderNode.children.size > 0 ? orderNode : data;
  for (const [id, node] of memberSource?.numbered() ?? []) {
    const def = data?.children.get(id);
    const flags = u64(node.kv.get(241) ?? def?.kv.get(241));
    const name = node.name ?? def?.name ?? '';
    const k252 = def?.kv.get(252);
    let origK252 = 1;
    try {
      if (k252) origK252 = decodeSerialKey(k252);
    } catch {
      origK252 = 1;
    }
    members.set(id, {
      id,
      name,
      origName: name,
      kind: kindOf(node),
      flags,
      origFlags: flags,
      isNew: false,
      longName: !node.kv.has(16) && node.children.has(16),
      hasDefinition: !!def,
      origK252,
      touched: false,
      deleted: false,
    });
  }

  const existingK8 = hdr?.kv.get(8);
  if (existingK8 && existingK8.length > 0) {
    const computed = computeScriptCatalogHash([...members.values()].map(toHashMember));
    if (!computed.equals(Buffer.from(existingK8))) {
      ctx.fail(
        'unsupported',
        'unsupported-script-catalog-integrity-flags',
        'existing script catalog integrity digest does not match its members; refusing to rewrite it',
      );
    }
  }

  // Display order [17, 1, 3]
  const ordinals: { ord: number; id: number }[] = [];
  for (const e of hdr?.children.get(3)?.kvLong ?? []) {
    if (e.key.length !== 4) continue;
    try {
      ordinals.push({ ord: Buffer.from(e.key).readUInt32BE(0), id: decodeSerialKey(e.data) });
    } catch {
      // unreadable ordinal: leaves the order untrusted
    }
  }
  ordinals.sort((a, b) => a.ord - b.ord);
  const origOrder = ordinals.map((o) => o.id);
  const orderTrusted =
    ordinals.every((o, i) => o.ord === i + 1) &&
    origOrder.length === members.size &&
    new Set(origOrder).size === origOrder.length &&
    origOrder.every((id) => members.has(id));

  // Name index [17, 1, 1]
  const origNameKeys = new Map<number, Buffer>();
  for (const e of hdr?.children.get(1)?.kvLong ?? []) {
    try {
      const id = decodeSerialKey(e.data);
      if (!origNameKeys.has(id)) origNameKeys.set(id, Buffer.from(e.key));
    } catch {
      // not a serial reference
    }
  }

  let origLastId = 0;
  try {
    origLastId = hdr?.kv.get(0) ? decodeSerialKey(hdr.kv.get(0)!) : 0;
  } catch {
    origLastId = 0;
  }
  const maxId = Math.max(origLastId, 0, ...members.keys(), ...(data ? data.numbered().map(([id]) => id) : []));
  const origCount = hdr?.kv.get(4)?.length === 4 ? Buffer.from(hdr.kv.get(4)!).readUInt32BE(0) : members.size;
  let origModCount = 1;
  try {
    origModCount = hdr?.kv.get(252) ? decodeSerialKey(hdr.kv.get(252)!) : 1;
  } catch {
    origModCount = 1;
  }

  state = {
    members,
    order: [...origOrder],
    origOrder,
    orderTrusted,
    origNameKeys,
    origLastId,
    lastId: maxId,
    origCount,
    origModCount,
    headerExists: !!hdr,
    ops: 0,
    scripts: new Map(),
    groups: new Map(),
  };
  scriptBatchStates.set(ctx, state);
  return state;
}

const toHashMember = (m: MemberState): ScriptCatalogMember => ({ id: m.id, rawId: encPathInt(m.id), name: m.name, privateFlags: m.flags });

function recordInstance(rec: Uint8Array): number | undefined {
  const len = rec[1];
  if (rec[0] !== len + 1) return undefined;
  const b = rec.subarray(2, 2 + len);
  if (len === 1 && b[0] < 0x80) return b[0];
  if (len === 2 && (b[0] & 0xc0) === 0x80) return 0x80 + ((b[0] & 0x3f) << 8) + b[1];
  if (len === 3 && (b[0] & 0xe0) === 0xc0) return 0x4080 + ((b[0] & 0x1f) << 16) + (b[1] << 8) + b[2];
  return undefined;
}

function getScriptState(ctx: DesignPlanningContext, st: ScriptBatchState, id: number): ScriptState {
  let s = st.scripts.get(id);
  if (s) return s;
  const member = st.members.get(id);
  const node = member?.isNew ? undefined : readNode(ctx.db, 17, 5, id);
  const raw = readLongValue(node, 4);
  const steps: StepRecord[] = [];
  if (raw) {
    if (raw.length % STEP_RECORD_SIZE !== 0) {
      ctx.fail('unsupported', 'unsupported-script-step-table', `script ${id} step table is ${raw.length} bytes (not a whole number of 28-byte steps)`);
    }
    for (let at = 0; at < raw.length; at += STEP_RECORD_SIZE) {
      const bytes = Buffer.from(raw.subarray(at, at + STEP_RECORD_SIZE));
      const inst = recordInstance(bytes);
      if (inst === undefined) {
        ctx.fail('unsupported', 'unsupported-script-step-record', `script ${id} step ${at / STEP_RECORD_SIZE} has an unreadable instance id`);
      }
      steps.push({ bytes, inst });
    }
  }
  const params = node?.children.get(5);
  const origInsts = new Set<number>(params ? params.numbered().map(([k]) => k) : []);
  let k0 = 0;
  try {
    k0 = params?.kv.get(0) ? decodeSerialKey(params.kv.get(0)!) : 0;
  } catch {
    k0 = 0;
  }
  const lastInst = Math.max(k0, 0, ...origInsts, ...steps.map((r) => r.inst));
  s = {
    id,
    steps,
    lastInst,
    origLastInst: k0,
    origInsts,
    origK4: storageOf(node, 4),
    newInsts: new Set(),
    stepsChanged: false,
  };
  st.scripts.set(id, s);
  return s;
}

// ---------------------------------------------------------------------------------------------------------------
// Edit groups: re-emitted as whole diffs, replacing this module's earlier edits by identity
// ---------------------------------------------------------------------------------------------------------------

function setGroup(ctx: DesignPlanningContext, st: ScriptBatchState, key: string, edits: CatalogEdit[]): void {
  const old = st.groups.get(key);
  if (old && old.length) {
    const drop = new Set<CatalogEdit>(old);
    let w = 0;
    for (let r = 0; r < ctx.edits.length; r++) {
      const e = ctx.edits[r];
      if (!drop.has(e)) ctx.edits[w++] = e;
    }
    ctx.edits.length = w;
  }
  for (const e of edits) ctx.edits.push(e);
  if (edits.length) st.groups.set(key, edits);
  else st.groups.delete(key);
}

const instGroup = (sid: number, inst: number) => `script:${sid}:inst:${inst}`;

function scriptPath(sid: number): Buffer[] {
  return [P17, P5, encPathInt(sid)];
}

/**
 * Link FileMaker control-flow jump targets in bytes 22..23 of each 28-byte step record:
 *  - If (68) / Else If (125) -> index of matching Else If / Else / End If
 *  - Else (69) -> index of matching End If
 *  - End If (70) -> 0
 *  - Loop (71) / Exit Loop If (72) -> index of matching End Loop
 *  - End Loop (73) -> index of matching Loop
 */
function linkControlFlowJumps(steps: readonly { bytes: Buffer }[]): void {
  const stepIdAt = (i: number): number => {
    const raw = steps[i].bytes.readUInt16BE(20);
    return raw > 0x8000 ? 0x10000 - raw : raw;
  };
  const ifStack: number[] = [];
  const loopStack: { loopIdx: number; exits: number[] }[] = [];
  for (let i = 0; i < steps.length; i++) {
    const sid = stepIdAt(i);
    if (sid === 68) {
      steps[i].bytes.writeUInt16BE(0, 22);
      ifStack.push(i);
    } else if (sid === 125 || sid === 69) {
      if (ifStack.length > 0) {
        const prev = ifStack.pop()!;
        steps[prev].bytes.writeUInt16BE(i, 22);
      }
      steps[i].bytes.writeUInt16BE(0, 22);
      ifStack.push(i);
    } else if (sid === 70) {
      if (ifStack.length > 0) {
        const prev = ifStack.pop()!;
        steps[prev].bytes.writeUInt16BE(i, 22);
      }
      steps[i].bytes.writeUInt16BE(0, 22);
    } else if (sid === 71) {
      steps[i].bytes.writeUInt16BE(0, 22);
      loopStack.push({ loopIdx: i, exits: [] });
    } else if (sid === 72) {
      steps[i].bytes.writeUInt16BE(0, 22);
      if (loopStack.length > 0) loopStack[loopStack.length - 1].exits.push(i);
    } else if (sid === 73) {
      if (loopStack.length > 0) {
        const frame = loopStack.pop()!;
        steps[frame.loopIdx].bytes.writeUInt16BE(i, 22);
        for (const ex of frame.exits) steps[ex].bytes.writeUInt16BE(i, 22);
        steps[i].bytes.writeUInt16BE(frame.loopIdx, 22);
      } else {
        steps[i].bytes.writeUInt16BE(0, 22);
      }
    }
  }
}

function emitScriptSteps(ctx: DesignPlanningContext, st: ScriptBatchState, s: ScriptState): void {
  const base = scriptPath(s.id);
  const edits: CatalogEdit[] = [];
  if (s.stepsChanged) {
    linkControlFlowJumps(s.steps);
    const table = s.steps.length ? Buffer.concat(s.steps.map((r) => r.bytes)) : undefined;
    edits.push(...longValueEdits(base, 4, table, s.origK4));
    if (s.lastInst !== s.origLastInst) {
      edits.push({ op: 'put', path: [...base, P5], key: { kind: 'kv', key: 0 }, data: encodeSerialKey(s.lastInst) });
    }
    const live = new Set(s.steps.map((r) => r.inst));
    for (const inst of s.origInsts) {
      if (!live.has(inst)) edits.push({ op: 'delete', path: [...base, P5, encPathInt(inst)], key: { kind: 'subtree' } });
    }
  }
  setGroup(ctx, st, `script:${s.id}:steps`, edits);
}

function emitMember(ctx: DesignPlanningContext, st: ScriptBatchState, m: MemberState): void {
  const S = encPathInt(m.id);
  const defPath = [P17, P5, S];
  const orderPath = [P17, P1, P7, S];
  const edits: CatalogEdit[] = [];
  if (m.deleted) {
    if (!m.isNew) {
      if (m.hasDefinition) edits.push({ op: 'delete', path: defPath, key: { kind: 'subtree' } });
      edits.push({ op: 'delete', path: orderPath, key: { kind: 'subtree' } });
    }
    setGroup(ctx, st, `member:${m.id}`, edits);
    return;
  }
  const flagsBuf = Buffer.alloc(8);
  flagsBuf.writeBigUInt64BE(BigInt.asUintN(64, m.flags), 0);
  if (m.isNew) {
    const nameBytes = encodeText(m.name);
    edits.push({ op: 'put', path: orderPath, key: { kind: 'kv', key: 16 }, data: nameBytes });
    if (m.kind === 'folder') edits.push({ op: 'put', path: orderPath, key: { kind: 'kv', key: 240 }, data: FLAGS_FOLDER });
    if (m.kind === 'folder-end') edits.push({ op: 'put', path: orderPath, key: { kind: 'kv', key: 240 }, data: FLAGS_FOLDER_END });
    if (m.flags !== 0n) edits.push({ op: 'put', path: orderPath, key: { kind: 'kv', key: 241 }, data: flagsBuf });
    edits.push({ op: 'put', path: defPath, key: { kind: 'kv', key: 16 }, data: nameBytes });
    if (m.kind === 'item') edits.push({ op: 'put', path: defPath, key: { kind: 'kv', key: 19 }, data: Buffer.alloc(4) });
    edits.push({ op: 'put', path: defPath, key: { kind: 'kv', key: 216 }, data: randomUuid16() });
    if (m.kind === 'folder') edits.push({ op: 'put', path: defPath, key: { kind: 'kv', key: 240 }, data: FLAGS_FOLDER });
    if (m.kind === 'folder-end') edits.push({ op: 'put', path: defPath, key: { kind: 'kv', key: 240 }, data: FLAGS_FOLDER_END });
    if (m.flags !== 0n) edits.push({ op: 'put', path: defPath, key: { kind: 'kv', key: 241 }, data: flagsBuf });
    edits.push(
      { op: 'put', path: defPath, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(m.kind === 'folder-end' ? 1 : 2) },
      { op: 'put', path: defPath, key: { kind: 'kv', key: 31873, wide: true }, data: encodeText('fm-rebuild') },
      { op: 'put', path: defPath, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
      { op: 'put', path: defPath, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
    );
  } else {
    if (m.name !== m.origName) {
      const nameBytes = encodeText(m.name);
      edits.push({ op: 'put', path: orderPath, key: { kind: 'kv', key: 16 }, data: nameBytes });
      if (m.hasDefinition) edits.push({ op: 'put', path: defPath, key: { kind: 'kv', key: 16 }, data: nameBytes });
    }
    if (m.flags !== m.origFlags) {
      if (m.flags !== 0n) {
        edits.push({ op: 'put', path: orderPath, key: { kind: 'kv', key: 241 }, data: flagsBuf });
        if (m.hasDefinition) edits.push({ op: 'put', path: defPath, key: { kind: 'kv', key: 241 }, data: flagsBuf });
      } else {
        edits.push({ op: 'delete', path: orderPath, key: { kind: 'kv', key: 241 } });
        if (m.hasDefinition) edits.push({ op: 'delete', path: defPath, key: { kind: 'kv', key: 241 } });
      }
    }
    if (m.touched && m.hasDefinition) {
      edits.push(
        { op: 'put', path: defPath, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(m.origK252 + 1) },
        { op: 'put', path: defPath, key: { kind: 'kv', key: 31874, wide: true }, data: encodeText(ctx.accountName) },
        { op: 'put', path: defPath, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
      );
    }
  }
  setGroup(ctx, st, `member:${m.id}`, edits);
}

function nameKeyBase(name: string): Buffer {
  return Buffer.concat([catalogCollationWeights(name), Buffer.of(0, 0, 0)]);
}

function emitCatalog(ctx: DesignPlanningContext, st: ScriptBatchState): void {
  st.ops += 1;
  const live = [...st.members.values()].filter((m) => !m.deleted);

  // Header [17, 1]
  const hdrPath = [P17, P1];
  const hdr: CatalogEdit[] = [];
  if (st.lastId !== st.origLastId) hdr.push({ op: 'put', path: hdrPath, key: { kind: 'kv', key: 0 }, data: encodeSerialKey(st.lastId) });
  if (live.length !== st.origCount || !st.headerExists) hdr.push({ op: 'put', path: hdrPath, key: { kind: 'kv', key: 4 }, data: u32be(live.length) });
  hdr.push(
    { op: 'put', path: hdrPath, key: { kind: 'kv', key: 8 }, data: computeScriptCatalogHash(live.map(toHashMember)) },
    { op: 'put', path: hdrPath, key: { kind: 'kv', key: 252 }, data: encodeSerialKey(st.origModCount + st.ops) },
    { op: 'put', path: hdrPath, key: { kind: 'kv', key: 31875, wide: true }, data: ctx.timestampBytes },
  );
  setGroup(ctx, st, 'catalog:header', hdr);

  // Name index [17, 1, 1]: whole diff against the file's entries
  const idxPath = [P17, P1, P1];
  const desired = new Map<number, Buffer>();
  const used = new Set<string>();
  for (const m of live) {
    const orig = st.origNameKeys.get(m.id);
    if (!m.isNew && m.name === m.origName && orig) {
      desired.set(m.id, orig);
      used.add(orig.toString('hex'));
    }
  }
  for (const m of [...live].sort((a, b) => a.id - b.id)) {
    if (desired.has(m.id)) continue;
    const base = nameKeyBase(m.name);
    const key = used.has(base.toString('hex')) ? Buffer.concat([base, encPathInt(m.id)]) : base;
    desired.set(m.id, key);
    used.add(key.toString('hex'));
  }
  const names: CatalogEdit[] = [];
  for (const [id, key] of desired) {
    const orig = st.origNameKeys.get(id);
    if (!orig || !orig.equals(key)) names.push({ op: 'put', path: idxPath, key: { kind: 'kvlong', key }, data: encodeSerialKey(id) });
  }
  for (const [id, key] of st.origNameKeys) {
    const now = desired.get(id);
    if ((!now || !now.equals(key)) && !used.has(key.toString('hex'))) {
      names.push({ op: 'delete', path: idxPath, key: { kind: 'kvlong', key } });
    }
  }
  setGroup(ctx, st, 'catalog:names', names);

  // Display order [17, 1, 3]
  const ordPath = [P17, P1, P3];
  const ord: CatalogEdit[] = [];
  for (let i = 0; i < st.order.length; i++) {
    if (st.origOrder[i] !== st.order[i]) ord.push({ op: 'put', path: ordPath, key: { kind: 'kvlong', key: u32be(i + 1) }, data: encodeSerialKey(st.order[i]) });
  }
  for (let i = st.order.length; i < st.origOrder.length; i++) ord.push({ op: 'delete', path: ordPath, key: { kind: 'kvlong', key: u32be(i + 1) } });
  setGroup(ctx, st, 'catalog:order', ord);
}

// ---------------------------------------------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------------------------------------------

/** Results carry script-specific detail beyond the shared result fields. */
function pushResult(ctx: DesignPlanningContext, result: DesignOperationResult & Record<string, unknown>): void {
  ctx.results.push(result);
}

/** A FileMaker text literal for `text` (quotes and backslashes escaped). */
function fmString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function validateMemberName(ctx: DesignPlanningContext, name: unknown, what: string): string {
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > MAX_SCRIPT_NAME_LENGTH || name.trim() !== name) {
    ctx.fail('validation-error', 'invalid-script-name', `${what} name must be 1..${MAX_SCRIPT_NAME_LENGTH} trimmed characters`);
  }
  try {
    encodeText(name);
    catalogCollationWeights(name);
  } catch (err) {
    ctx.fail('unsupported', 'unsupported-catalog-name-characters', err instanceof Error ? err.message : `unsupported ${what} name`);
  }
  return name;
}

function checkDuplicateScriptName(ctx: DesignPlanningContext, st: ScriptBatchState, name: string, exceptId?: number): void {
  const lower = name.toLowerCase();
  for (const m of st.members.values()) {
    if (m.deleted || m.id === exceptId || m.kind !== 'item') continue;
    if (m.name.toLowerCase() === lower) ctx.fail('conflict', 'duplicate-script-name', `script "${name}" already exists`);
  }
}

function resolveScriptMember(ctx: DesignPlanningContext, st: ScriptBatchState, ref: IdOrHandle | undefined, label: string): MemberState {
  if (ref === undefined) ctx.fail('validation-error', 'missing-script-id', `${label} is required`);
  const id = ctx.resolveId(ref, label);
  const m = st.members.get(id);
  if (!m || m.deleted) ctx.fail('validation-error', 'unknown-script', `script ${id} does not exist`);
  return m;
}

function requireScriptItem(ctx: DesignPlanningContext, m: MemberState): void {
  if (m.kind !== 'item') ctx.fail('validation-error', 'not-a-script', `catalog entry ${m.id} ("${m.name}") is a ${m.kind}, not a script`);
}

function optBool(ctx: DesignPlanningContext, v: unknown, label: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') ctx.fail('validation-error', 'invalid-script-step-option', `${label} must be a boolean`);
  return v;
}

function reqString(ctx: DesignPlanningContext, v: unknown, label: string): string {
  if (typeof v !== 'string' || v.length === 0) ctx.fail('validation-error', 'invalid-script-step-option', `${label} must be a non-empty string`);
  return v;
}

function optString(ctx: DesignPlanningContext, v: unknown, label: string): string | undefined {
  if (v === undefined) return undefined;
  return reqString(ctx, v, label);
}

function checkIndex(ctx: DesignPlanningContext, v: unknown, max: number, label: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) {
    ctx.fail('validation-error', 'invalid-script-step-index', `${label} must be an integer in 0..${max}`);
  }
  return v;
}

// ---------------------------------------------------------------------------------------------------------------
// Step encoding
// ---------------------------------------------------------------------------------------------------------------

interface StepEnv {
  readonly ctx: DesignPlanningContext;
  readonly st: ScriptBatchState;
  readonly scriptId: number;
  /** Occurrence formulas are evaluated against when the step names none (op-level or carried from Set Field). */
  ctxOcc?: number;
  readonly explicitCtxOcc?: number;
  readonly calcContexts: Map<string, CalcCompileContext>;
}

interface BuiltStep {
  readonly rec: Buffer;
  readonly params: CatalogEdit[];
}

function encodeStepInstanceRef(instanceId: number): Buffer {
  const s = encodeSerialKey(instanceId);
  return Buffer.concat([Buffer.of(s.length), s]);
}

/** Raw parameter slot path segment: slot 128 + n is written as the two bytes 00 n. */
function slotSeg(slot: number): Buffer {
  const n = slot - 128;
  return Buffer.of((n >> 8) & 0xff, n & 0xff);
}

function writeRef(rec: Buffer, at: number, id: number): void {
  const s = encodeSerialKey(id);
  if (s.length > 4) throw new Error(`reference ${id} too wide`);
  rec[at] = s.length;
  s.copy(rec, at + 1);
}

/** Resolves an occurrence + field reference (any field kind). */
function resolveField(env: StepEnv, occRef: IdOrHandle, fieldRef: IdOrHandle, label: string) {
  const { ctx } = env;
  if (occRef === undefined || fieldRef === undefined) ctx.fail('validation-error', 'invalid-script-step-option', `${label}: occurrenceId and fieldId are required`);
  const occId = ctx.resolveId(occRef, 'occurrenceId');
  const fieldId = ctx.resolveId(fieldRef, 'fieldId');
  const occ = ctx.occurrences.get(occId);
  if (!occ) ctx.fail('validation-error', 'unknown-occurrence', `${label}: occurrence ${occId} does not exist`);
  const table = ctx.tables.get(occ.tableId);
  const field = table?.fields.get(fieldId);
  if (!field) ctx.fail('validation-error', 'unknown-field', `${label}: field ${fieldId} does not exist on table "${table?.name ?? occ.tableId}"`);
  return { occId, fieldId, field };
}

/** Writes the field target at rec 6 / 12 / 19; `writable` refuses calculation and summary fields. */
function writeFieldTarget(env: StepEnv, rec: Buffer, occRef: IdOrHandle, fieldRef: IdOrHandle, label: string, writable = true): number {
  const { ctx } = env;
  const { occId, fieldId, field } = resolveField(env, occRef, fieldRef, label);
  if (writable && field.kind !== 'normal') {
    ctx.fail('unsupported', 'unsupported-script-target-field', `${label}: target "${field.name}" (${field.kind}) is not a writable field`);
  }
  const toRef = encodeToRef(occId);
  rec[6] = toRef.length;
  toRef.copy(rec, 7);
  const fSer = encodeSerialKey(fieldId);
  if (fSer.length > 3) ctx.fail('unsupported', 'unsupported-field-id-width', `${label}: field id exceeds the 2-byte reference form`);
  rec[12] = fSer.length;
  fSer.copy(rec, 13);
  rec[19] = 0x01; // repetition 1
  return occId;
}

function compileIn(env: StepEnv, formula: string, label: string, occ?: number): CompiledCalc {
  const { ctx } = env;
  if (typeof formula !== 'string' || formula.length === 0) ctx.fail('validation-error', 'invalid-calculation', `${label}: formula must be a non-empty string`);
  const useOcc = occ ?? env.ctxOcc;
  const key = String(useOcc ?? '-');
  let cctx = env.calcContexts.get(key);
  if (!cctx) env.calcContexts.set(key, (cctx = buildCalcContextFromPlanning(ctx, useOcc)));
  try {
    return compileCalcFormula(formula, cctx);
  } catch (err) {
    if (err instanceof CalcCompileError) {
      const cat = err.code.startsWith('invalid-') || err.code.startsWith('unknown-calc-') ? 'validation-error' : 'unsupported';
      ctx.fail(cat, err.code, `${label}: ${err.message}`);
    }
    throw err;
  }
}

function calcSlotEdits(inst: Buffer[], slot: number, compiled: CompiledCalc): CatalogEdit[] {
  const prefix = [...inst, slotSeg(slot), P5];
  // buildCalcNodeEdits encodes its base path with encPathInt; build at a 1-segment placeholder and re-root under
  // the raw `00 nn` slot segment FileMaker uses. A fresh instance has no prior storage: no deletes are emitted.
  return buildCalcNodeEdits([0], compiled, { inline: new Map(), long: new Map() }).map((e) => ({ ...e, path: [...prefix, ...e.path.slice(1)] }));
}

function textSlotEdits(inst: Buffer[], slot: number, text: string): CatalogEdit[] {
  return longValueEdits([...inst, slotSeg(slot)], 1, encodeText(text), emptyStorage(), false);
}

function kvSlot(inst: Buffer[], slot: number, key: number, data: Buffer): CatalogEdit {
  return { op: 'put', path: [...inst, slotSeg(slot)], key: { kind: 'kv', key }, data };
}

/** Path segments of a layout definition node [4, 5, L]. */
function isLayoutDefPath(path: readonly Buffer[], id: number): boolean {
  return path.length === 3 && path[0].length === 1 && path[0][0] === 4 && path[1].length === 1 && path[1][0] === 5 && path[2].equals(encPathInt(id));
}

/**
 * Whether layout `id` exists in the transaction's effective state at this point of planning: the snapshot's
 * layouts, plus layouts created by earlier operations (upsert_layout results, puts on [4, 5, L]), minus layouts
 * deleted by earlier operations (delete_layout results, subtree deletes of [4, 5, L]), applied in operation order.
 * Evaluated on every reference, never cached across operations.
 */
function layoutExists(ctx: DesignPlanningContext, id: number): boolean {
  let exists = ctx.snapshot.presentation().catalog().layouts.some((l) => l.id === id);
  for (const r of ctx.results) {
    const rid = (r as { layoutId?: number }).layoutId ?? r.id;
    if (rid !== id) continue;
    if (r.op === 'upsert_layout') exists = true;
    else if (r.op === 'delete_layout') exists = false;
  }
  let deletedByEdit = false;
  for (const e of ctx.edits) {
    if (!isLayoutDefPath(e.path, id)) continue;
    if (e.op === 'delete' && e.key.kind === 'subtree') deletedByEdit = true;
    else if (e.op === 'put') exists = true;
  }
  // Remote execution applies puts before deletes: a subtree delete of [4, 5, L] wins over any put in the plan.
  if (deletedByEdit) exists = false;
  return exists;
}

function resolveLayout(env: StepEnv, ref: IdOrHandle, label: string): number {
  const id = env.ctx.resolveId(ref, 'layoutId');
  if (!layoutExists(env.ctx, id)) env.ctx.fail('validation-error', 'unknown-layout', `${label}: layout ${id} does not exist`);
  return id;
}

function resolveOccurrence(env: StepEnv, ref: IdOrHandle, label: string): number {
  const id = env.ctx.resolveId(ref, 'occurrenceId');
  if (!env.ctx.occurrences.has(id)) env.ctx.fail('validation-error', 'unknown-occurrence', `${label}: occurrence ${id} does not exist`);
  return id;
}

function writeScriptCall(env: StepEnv, step: { scriptId?: IdOrHandle; scriptNameFormula?: string; parameterFormula?: string }, rec: Buffer, inst: Buffer[], params: CatalogEdit[], label: string): void {
  const { ctx } = env;
  if ((step.scriptId === undefined) === (step.scriptNameFormula === undefined)) {
    ctx.fail('validation-error', 'invalid-script-step-option', `${label}: exactly one of scriptId or scriptNameFormula is required`);
  }
  if (step.scriptId !== undefined) {
    const target = resolveScriptMember(ctx, env.st, step.scriptId, 'scriptId');
    requireScriptItem(ctx, target);
    writeRef(rec, 6, target.id);
  } else {
    params.push(...calcSlotEdits(inst, 130, compileIn(env, step.scriptNameFormula!, `${label} script name`)));
    rec[26] |= 0x40;
  }
  if (step.parameterFormula !== undefined) {
    params.push(...calcSlotEdits(inst, 128, compileIn(env, step.parameterFormula, `${label} parameter`)));
    rec[26] |= 0x40;
  }
  rec[27] |= 0x40;
}

function buildStep(env: StepEnv, step: SupportedScriptStepSpec, idx: number, instId: number): BuiltStep {
  const { ctx } = env;
  if (!step || typeof step !== 'object' || typeof (step as { type?: unknown }).type !== 'string') {
    ctx.fail('validation-error', 'invalid-script-step', `step ${idx} must be an object with a type`);
  }
  const disabled = optBool(ctx, step.disabled, `step ${idx} disabled`) ?? false;
  const rec = Buffer.alloc(STEP_RECORD_SIZE);
  encodeStepInstanceRef(instId).copy(rec, 0);
  const inst = [...scriptPath(env.scriptId), P5, encPathInt(instId)];
  const params: CatalogEdit[] = [{ op: 'put', path: inst, key: { kind: 'kv', key: 216 }, data: randomUuid16() }];
  const label = `step ${idx} (${step.type})`;
  let stepId: number;
  const mainCalc = (slot: number, formula: string, what: string, occ?: number) => {
    params.push(...calcSlotEdits(inst, slot, compileIn(env, formula, `${label} ${what}`, occ)));
    rec[26] |= 0x40;
  };
  const noDialogBit = (v: unknown, def = false) => {
    if (optBool(ctx, v, `${label} noDialog`) ?? def) rec[27] |= 0x80;
  };

  switch (step.type) {
    // ---- control flow ----
    case 'if':
    case 'else_if':
    case 'exit_loop_if':
      stepId = step.type === 'if' ? 68 : step.type === 'else_if' ? 125 : 72;
      mainCalc(128, reqString(ctx, step.conditionFormula, `${label} conditionFormula`), 'condition');
      break;
    case 'else': stepId = 69; break;
    case 'end_if': stepId = 70; break;
    case 'loop': stepId = 71; break;
    case 'end_loop': stepId = 73; break;
    case 'halt_script': stepId = 90; break;
    case 'exit_script': {
      stepId = 103;
      const occ = step.occurrenceId !== undefined ? resolveOccurrence(env, step.occurrenceId, label) : undefined;
      if (step.resultFormula !== undefined) mainCalc(128, reqString(ctx, step.resultFormula, `${label} resultFormula`), 'result', occ);
      break;
    }
    case 'pause_resume_script': {
      stepId = 62;
      const indefinitely = optBool(ctx, step.indefinitely, `${label} indefinitely`);
      if (step.durationFormula !== undefined) {
        if (indefinitely) ctx.fail('validation-error', 'invalid-script-step-option', `${label}: indefinitely and durationFormula are exclusive`);
        mainCalc(128, reqString(ctx, step.durationFormula, `${label} durationFormula`), 'duration');
      }
      break;
    }
    // ---- variables & environment ----
    case 'set_variable': {
      stepId = 141;
      const name = reqString(ctx, step.name, `${label} name`);
      if (!/^\$\$?[^\s$\[\]][^\s\[\]]*$/.test(name) || name.length > 255) {
        ctx.fail('validation-error', 'invalid-variable-name', `${label}: variable name "${name}" must start with $ or $$ and contain no spaces or brackets`);
      }
      try {
        params.push(...textSlotEdits(inst, 128, name));
      } catch (err) {
        ctx.fail('unsupported', 'unsupported-variable-name-characters', `${label}: ${err instanceof Error ? err.message : 'unsupported characters'}`);
      }
      params.push(...calcSlotEdits(inst, 129, compileIn(env, reqString(ctx, step.valueFormula, `${label} valueFormula`), `${label} value`)));
      params.push(...calcSlotEdits(inst, 130, compileIn(env, step.repetitionFormula ?? '1', `${label} repetition`)));
      rec[26] |= 0x40;
      rec[27] |= 0x04;
      break;
    }
    case 'comment': {
      stepId = 89;
      if (step.text !== undefined) {
        if (typeof step.text !== 'string') ctx.fail('validation-error', 'invalid-script-step-option', `${label}: text must be a string`);
        if (step.text.length > 0) {
          try {
            params.push(...textSlotEdits(inst, 128, step.text));
          } catch (err) {
            ctx.fail('unsupported', 'unsupported-comment-characters', `${label}: ${err instanceof Error ? err.message : 'unsupported characters'}`);
          }
          rec[27] |= 0x04;
        }
      }
      break;
    }
    case 'set_error_capture':
    case 'allow_user_abort':
    case 'set_use_system_formats': {
      stepId = step.type === 'set_error_capture' ? 86 : step.type === 'allow_user_abort' ? 85 : 94;
      if (typeof step.on !== 'boolean') ctx.fail('validation-error', 'invalid-script-step-option', `${label}: on must be a boolean`);
      rec[25] = step.on ? 0x03 : 0x01;
      break;
    }
    case 'beep': stepId = 93; break;
    // ---- script calls ----
    case 'perform_script':
      stepId = 1;
      writeScriptCall(env, step, rec, inst, params, label);
      break;
    case 'perform_script_on_server':
      stepId = 164;
      writeScriptCall(env, step, rec, inst, params, label);
      if (optBool(ctx, step.waitForCompletion, `${label} waitForCompletion`) === false) rec[26] |= 0x01;
      break;
    // ---- fields & records ----
    case 'set_field': {
      stepId = 76;
      const occId = writeFieldTarget(env, rec, step.occurrenceId, step.fieldId, label);
      env.ctxOcc = env.explicitCtxOcc ?? occId;
      mainCalc(128, reqString(ctx, step.valueFormula, `${label} valueFormula`), 'value', occId);
      if (step.repetitionFormula !== undefined) {
        params.push(...calcSlotEdits(inst, 138, compileIn(env, reqString(ctx, step.repetitionFormula, `${label} repetitionFormula`), `${label} repetition`, occId)));
      }
      rec[27] |= 0x01;
      break;
    }
    case 'set_field_by_name':
      stepId = 147;
      params.push(...calcSlotEdits(inst, 128, compileIn(env, reqString(ctx, step.valueFormula, `${label} valueFormula`), `${label} value`)));
      params.push(...calcSlotEdits(inst, 129, compileIn(env, reqString(ctx, step.targetNameFormula, `${label} targetNameFormula`), `${label} target`)));
      rec[24] = 0x08;
      rec[26] |= 0x40;
      break;
    case 'commit_records':
      stepId = 75;
      noDialogBit(step.noDialog, true);
      if (optBool(ctx, step.skipValidation, `${label} skipValidation`)) rec[26] |= 0x01;
      if (optBool(ctx, step.forceEssLock, `${label} forceEssLock`)) rec[26] |= 0x02;
      break;
    case 'revert_record': stepId = 51; noDialogBit(step.noDialog); break;
    case 'new_record': stepId = 7; break;
    case 'duplicate_record': stepId = 8; break;
    case 'delete_record': stepId = 9; noDialogBit(step.noDialog); break;
    case 'delete_all_records': stepId = 10; noDialogBit(step.noDialog); break;
    case 'open_record': stepId = 133; break;
    case 'delete_portal_row': stepId = 104; noDialogBit(step.noDialog); break;
    // ---- navigation ----
    case 'go_to_layout': {
      stepId = 6;
      const modes = [step.layoutId !== undefined, step.original === true, step.layoutNameFormula !== undefined, step.layoutNumberFormula !== undefined];
      if (modes.filter(Boolean).length !== 1) {
        ctx.fail('validation-error', 'invalid-script-step-option', `${label}: exactly one of layoutId, original, layoutNameFormula, layoutNumberFormula is required`);
      }
      if (step.original === true) {
        rec.writeUInt16BE(1, 22);
        rec[27] = 0x02;
      } else if (step.layoutId !== undefined) {
        writeRef(rec, 6, resolveLayout(env, step.layoutId, label));
        rec.writeUInt16BE(5, 22);
        rec[27] = 0x0a;
      } else {
        const byName = step.layoutNameFormula !== undefined;
        rec.writeUInt16BE(byName ? 3 : 4, 22);
        mainCalc(133, byName ? step.layoutNameFormula! : step.layoutNumberFormula!, byName ? 'layout name' : 'layout number');
        rec[27] = 0x0a;
      }
      break;
    }
    case 'go_to_record':
    case 'go_to_portal_row': {
      stepId = step.type === 'go_to_record' ? 16 : 99;
      const choice = GO_TO_CHOICE[step.which as GoToWhich];
      if (!choice) ctx.fail('validation-error', 'invalid-script-step-option', `${label}: which must be first, last, prev, next or byCalculation`);
      rec.writeUInt16BE(choice, 22);
      rec[27] = 0x02;
      noDialogBit(step.noDialog);
      if (optBool(ctx, step.exitAfterLast, `${label} exitAfterLast`)) {
        if (step.which !== 'prev' && step.which !== 'next') ctx.fail('validation-error', 'invalid-script-step-option', `${label}: exitAfterLast applies to prev/next only`);
        rec[26] |= 0x20;
      }
      if (step.type === 'go_to_portal_row' && optBool(ctx, step.select, `${label} select`)) rec[26] |= 0x10;
      params.push(kvSlot(inst, 128, 3, Buffer.from('ffffffff', 'hex')));
      if (step.which === 'byCalculation') {
        mainCalc(128, reqString(ctx, step.calculationFormula, `${label} calculationFormula`), 'calculation');
      } else if (step.calculationFormula !== undefined) {
        ctx.fail('validation-error', 'invalid-script-step-option', `${label}: calculationFormula requires which: byCalculation`);
      }
      break;
    }
    case 'go_to_related_record': {
      stepId = 74;
      const occId = resolveOccurrence(env, step.occurrenceId, label);
      params.push(kvSlot(inst, 128, 17, encodeToRef(occId)));
      params.push({ op: 'put', path: inst, key: { kind: 'kv', key: 134 }, data: Buffer.alloc(4) });
      if (step.layoutId !== undefined) {
        writeRef(rec, 6, resolveLayout(env, step.layoutId, label));
        rec.writeUInt16BE(5, 22);
      } else {
        rec.writeUInt16BE(1, 22);
      }
      if (optBool(ctx, step.showOnlyRelated, `${label} showOnlyRelated`)) rec[24] |= 0x02;
      if (optBool(ctx, step.matchFoundSet, `${label} matchFoundSet`)) rec[24] |= 0x04;
      if (optBool(ctx, step.newWindow, `${label} newWindow`)) {
        rec[25] |= 0x02;
        params.push(kvSlot(inst, 128, 3, GTRR_NEW_WINDOW_K3));
      }
      rec[27] = 0x08;
      break;
    }
    case 'go_to_field': {
      stepId = 17;
      if ((step.occurrenceId === undefined) !== (step.fieldId === undefined)) {
        ctx.fail('validation-error', 'invalid-script-step-option', `${label}: occurrenceId and fieldId go together`);
      }
      if (step.occurrenceId !== undefined) writeFieldTarget(env, rec, step.occurrenceId, step.fieldId!, label);
      if (optBool(ctx, step.selectPerform, `${label} selectPerform`)) rec[26] |= 0x10;
      rec[27] = 0x01;
      break;
    }
    case 'go_to_object':
      stepId = 145;
      mainCalc(128, reqString(ctx, step.objectNameFormula, `${label} objectNameFormula`), 'object name');
      params.push(...calcSlotEdits(inst, 129, compileIn(env, step.repetitionFormula ?? '1', `${label} repetition`)));
      break;
    // ---- find & found sets ----
    case 'enter_find_mode':
    case 'enter_browse_mode':
    case 'enter_preview_mode':
      stepId = step.type === 'enter_find_mode' ? 22 : step.type === 'enter_browse_mode' ? 55 : 41;
      if (optBool(ctx, step.pause, `${label} pause`)) rec[25] = 0x01;
      break;
    case 'perform_find': stepId = 28; break;
    case 'constrain_found_set': stepId = 126; break;
    case 'extend_found_set': stepId = 127; break;
    case 'show_all_records': stepId = 23; break;
    case 'show_omitted_only': stepId = 27; break;
    case 'omit_record': stepId = 25; break;
    case 'omit_multiple_records':
      stepId = 26;
      mainCalc(128, reqString(ctx, step.countFormula, `${label} countFormula`), 'count');
      noDialogBit(step.noDialog);
      break;
    case 'unsort_records': stepId = 21; break;
    // ---- windows & UI ----
    case 'new_window': {
      stepId = 122;
      const style = step.style ?? 'document';
      if (style !== 'document' && style !== 'card') {
        ctx.fail('unsupported', 'unsupported-new-window-style', `${label}: window style "${String(style)}" has no established binary encoding (document and card are supported)`);
      }
      params.push(kvSlot(inst, 128, 3, WINDOW_STYLE_K3[style]));
      const slots: [number, string | undefined, string][] = [
        [128, step.nameFormula, 'name'],
        [129, step.heightFormula, 'height'],
        [130, step.widthFormula, 'width'],
        [131, step.topFormula, 'top'],
        [132, step.leftFormula, 'left'],
      ];
      for (const [slot, f, what] of slots) if (f !== undefined) mainCalc(slot, reqString(ctx, f, `${label} ${what}Formula`), what);
      if (step.layoutId !== undefined) {
        writeRef(rec, 6, resolveLayout(env, step.layoutId, label));
        rec.writeUInt16BE(5, 22);
        rec[27] = 0x0a;
      } else {
        rec.writeUInt16BE(1, 22);
        rec[27] = 0x02;
      }
      break;
    }
    case 'select_window':
    case 'close_window': {
      stepId = step.type === 'select_window' ? 123 : 121;
      const name = optString(ctx, step.nameFormula, `${label} nameFormula`);
      if (name !== undefined && step.current === true) ctx.fail('validation-error', 'invalid-script-step-option', `${label}: current and nameFormula are exclusive`);
      rec[24] = 0x80;
      rec[27] = 0x02;
      if (name !== undefined) {
        rec.writeUInt16BE(1, 22);
        mainCalc(128, name, 'window name');
      }
      break;
    }
    case 'adjust_window': {
      stepId = 31;
      const choice = ADJUST_CHOICE[step.mode as keyof typeof ADJUST_CHOICE];
      if (!choice) ctx.fail('validation-error', 'invalid-script-step-option', `${label}: mode must be resizeToFit, maximize, minimize, restore or hide`);
      rec.writeUInt16BE(choice, 22);
      rec[27] = 0x02;
      break;
    }
    case 'freeze_window': stepId = 79; break;
    case 'refresh_window':
      stepId = 80;
      if (optBool(ctx, step.flushCachedJoinResults, `${label} flushCachedJoinResults`)) rec[26] |= 0x01;
      if (optBool(ctx, step.flushCachedExternalData, `${label} flushCachedExternalData`)) rec[26] |= 0x02;
      break;
    case 'refresh_object':
      stepId = 167;
      mainCalc(128, reqString(ctx, step.objectNameFormula, `${label} objectNameFormula`), 'object name');
      if (step.repetitionFormula !== undefined) mainCalc(129, reqString(ctx, step.repetitionFormula, `${label} repetitionFormula`), 'repetition');
      break;
    case 'refresh_portal':
      stepId = 180;
      mainCalc(128, reqString(ctx, step.objectNameFormula, `${label} objectNameFormula`), 'object name');
      break;
    case 'show_custom_dialog': {
      stepId = 87;
      const occ = step.occurrenceId !== undefined ? resolveOccurrence(env, step.occurrenceId, label) : undefined;
      mainCalc(128, reqString(ctx, step.titleFormula, `${label} titleFormula`), 'title', occ);
      mainCalc(129, reqString(ctx, step.messageFormula, `${label} messageFormula`), 'message', occ);
      // Per-button commit flags as FileMaker writes them by default (the second button does not commit).
      params.push(kvSlot(inst, 131, 3, Buffer.of(1)), kvSlot(inst, 132, 3, Buffer.of(0)), kvSlot(inst, 133, 3, Buffer.of(0)));
      const b1 = step.button1 ?? step.buttonLabel ?? 'OK';
      const buttons: [number, string | undefined][] = [[133, b1], [134, step.button2], [135, step.button3]];
      for (const [slot, text] of buttons) {
        if (text === undefined) continue;
        if (typeof text !== 'string') ctx.fail('validation-error', 'invalid-script-step-option', `${label}: button labels must be strings`);
        params.push(...calcSlotEdits(inst, slot, compileIn(env, fmString(text), `${label} button`, occ)));
      }
      rec[27] = 0x04;
      break;
    }
    case 'close_popover': stepId = 169; break;
    case 'set_window_title':
      stepId = 124;
      mainCalc(129, reqString(ctx, step.titleFormula, `${label} titleFormula`), 'title');
      rec[24] = 0x80;
      rec[27] = 0x02;
      break;
    // ---- network ----
    case 'insert_from_url': {
      stepId = 160;
      const hasVar = step.targetVariable !== undefined;
      if (hasVar === (step.target !== undefined)) {
        ctx.fail('validation-error', 'invalid-script-step-option', `${label}: exactly one of targetVariable or target is required`);
      }
      if (hasVar) {
        const v = reqString(ctx, step.targetVariable, `${label} targetVariable`);
        if (!/^\$\$?[^\s$\[\]][^\s\[\]]*$/.test(v)) ctx.fail('validation-error', 'invalid-variable-name', `${label}: "${v}" is not a variable name`);
        params.push(...textSlotEdits(inst, 160, v));
        rec[6] = 0x02;
        rec[7] = 0x01;
        rec[8] = 0x00;
        rec[12] = 0x02;
        rec[13] = 0x01;
        rec[14] = 0x20;
        rec[19] = 0x01;
        rec[27] |= 0x04;
      } else {
        const t = step.target!;
        if (!t || typeof t !== 'object') ctx.fail('validation-error', 'invalid-script-step-option', `${label}: target must be { occurrenceId, fieldId }`);
        writeFieldTarget(env, rec, t.occurrenceId, t.fieldId, label);
      }
      mainCalc(128, reqString(ctx, step.urlFormula, `${label} urlFormula`), 'URL');
      if (step.curlOptionsFormula !== undefined) {
        params.push(...calcSlotEdits(inst, 129, compileIn(env, reqString(ctx, step.curlOptionsFormula, `${label} curlOptionsFormula`), `${label} cURL options`)));
      }
      if (optBool(ctx, step.select, `${label} select`) ?? true) rec[26] |= 0x10;
      if (optBool(ctx, step.verifySsl, `${label} verifySsl`)) rec[26] |= 0x01;
      if (optBool(ctx, step.doNotAutoEncode, `${label} doNotAutoEncode`)) rec[26] |= 0x02;
      rec[27] |= 0x01;
      noDialogBit(step.noDialog);
      break;
    }
    default: {
      const kit: TierBKit = {
        ctx,
        label,
        rec,
        inst,
        params,
        calc: (slot, formula, what, occ) => mainCalc(slot, formula, what, occ),
        text: (slot, text, what) => {
          try {
            params.push(...textSlotEdits(inst, slot, text));
          } catch (err) {
            ctx.fail('unsupported', 'unsupported-script-text-characters', `${label} ${what}: ${err instanceof Error ? err.message : 'unsupported characters'}`);
          }
        },
        fieldTarget: (occ, field, writable) => writeFieldTarget(env, rec, occ, field, label, writable),
        fieldIds: (occ, field) => {
          const r = resolveField(env, occ, field, label);
          return { occId: r.occId, fieldId: r.fieldId };
        },
        occurrence: (ref) => resolveOccurrence(env, ref, label),
        script: (ref) => {
          const target = resolveScriptMember(ctx, env.st, ref, 'scriptId');
          requireScriptItem(ctx, target);
          return target.id;
        },
        writeRef: (at, id) => writeRef(rec, at, id),
      };
      const tierB = encodeTierBStep(kit, step as TierBScriptStepSpec);
      if (tierB === undefined) {
        ctx.fail('unsupported', 'unsupported-script-step', `script step type "${String((step as { type?: unknown }).type)}" is not supported`);
      }
      stepId = tierB;
    }
  }

  rec.writeUInt16BE(disabled ? 0x10000 - stepId : stepId, 20);
  return { rec, params };
}

function makeEnv(ctx: DesignPlanningContext, st: ScriptBatchState, scriptId: number, contextOcc: IdOrHandle | undefined): StepEnv {
  let explicit: number | undefined;
  if (contextOcc !== undefined) {
    explicit = ctx.resolveId(contextOcc, 'contextOccurrenceId');
    if (!ctx.occurrences.has(explicit)) ctx.fail('validation-error', 'unknown-occurrence', `context occurrence ${explicit} does not exist`);
  }
  return {
    ctx,
    st,
    scriptId,
    ctxOcc: explicit,
    explicitCtxOcc: explicit,
    calcContexts: new Map(),
  };
}

function allocInst(ctx: DesignPlanningContext, s: ScriptState): number {
  const inst = s.lastInst + 1;
  if (inst > MAX_STEP_INSTANCE_ID) {
    ctx.fail('unsupported', 'too-many-script-step-instances', `script ${s.id} has used every step instance id the step record can address`);
  }
  s.lastInst = inst;
  return inst;
}

/** Builds steps with fresh instance ids; returns the records and registers their parameter groups. */
function buildSteps(env: StepEnv, s: ScriptState, specs: readonly SupportedScriptStepSpec[], firstIdx: number): { records: StepRecord[]; groups: [number, CatalogEdit[]][] } {
  const records: StepRecord[] = [];
  const groups: [number, CatalogEdit[]][] = [];
  for (let i = 0; i < specs.length; i++) {
    const inst = allocInst(env.ctx, s);
    const built = buildStep(env, specs[i], firstIdx + i, inst);
    records.push({ bytes: built.rec, inst });
    groups.push([inst, built.params]);
  }
  return { records, groups };
}

/** Removes a step instance from the batch: drops its parameter edits when created here (the steps group deletes originals). */
function dropInstance(ctx: DesignPlanningContext, st: ScriptBatchState, s: ScriptState, inst: number): void {
  if (s.newInsts.delete(inst)) setGroup(ctx, st, instGroup(s.id, inst), []);
}

function commitInstances(ctx: DesignPlanningContext, st: ScriptBatchState, s: ScriptState, groups: [number, CatalogEdit[]][]): void {
  for (const [inst, edits] of groups) {
    s.newInsts.add(inst);
    setGroup(ctx, st, instGroup(s.id, inst), edits);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// upsert_script
// ---------------------------------------------------------------------------------------------------------------

function handleUpsertScript(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as UpsertScriptOperation;
  const scriptName = validateMemberName(ctx, op.name, 'script');
  if (!Array.isArray(op.steps) || op.steps.length === 0 || op.steps.length > MAX_SCRIPT_STEPS) {
    ctx.fail('validation-error', 'invalid-script-steps', `script must contain 1..${MAX_SCRIPT_STEPS} steps`);
  }
  const grant = optBool(ctx, op.grantFullAccess, 'grantFullAccess');
  const st = getScriptBatchState(ctx);
  const isUpdate = op.scriptId !== undefined;
  let member: MemberState;

  if (isUpdate) {
    member = resolveScriptMember(ctx, st, op.scriptId, 'scriptId');
    requireScriptItem(ctx, member);
    if (member.name !== scriptName) {
      if (member.longName) ctx.fail('unsupported', 'unsupported-long-script-name', 'renaming a script whose name is stored as a long value is not supported');
      checkDuplicateScriptName(ctx, st, scriptName, member.id);
    }
  } else {
    checkDuplicateScriptName(ctx, st, scriptName);
    const id = ++st.lastId;
    member = {
      id,
      name: scriptName,
      origName: scriptName,
      kind: 'item',
      flags: 0n,
      origFlags: 0n,
      isNew: true,
      longName: false,
      hasDefinition: false,
      origK252: 1,
      touched: true,
      deleted: false,
    };
  }

  // Build every step before any state change: a refusal leaves the batch state untouched.
  const s = isUpdate ? getScriptState(ctx, st, member.id) : undefined;
  const scratch: ScriptState = s ?? {
    id: member.id,
    steps: [],
    lastInst: 0,
    origLastInst: 0,
    origInsts: new Set(),
    origK4: emptyStorage(),
    newInsts: new Set(),
    stepsChanged: false,
  };
  const savedLast = scratch.lastInst;
  const env = makeEnv(ctx, st, member.id, op.contextOccurrenceId);
  let built: ReturnType<typeof buildSteps>;
  try {
    built = buildSteps(env, scratch, op.steps, 0);
  } catch (err) {
    scratch.lastInst = savedLast;
    throw err;
  }

  if (!isUpdate) {
    st.members.set(member.id, member);
    st.scripts.set(member.id, scratch);
    st.order.push(member.id);
  }
  for (const r of scratch.steps) dropInstance(ctx, st, scratch, r.inst);
  scratch.steps = built.records;
  scratch.stepsChanged = true;
  commitInstances(ctx, st, scratch, built.groups);
  member.name = scriptName;
  if (grant !== undefined) member.flags = grant ? u64(FULL_ACCESS_FLAGS) : 0n;
  member.touched = true;
  ctx.registerHandle(op.handle, member.id);

  emitScriptSteps(ctx, st, scratch);
  emitMember(ctx, st, member);
  emitCatalog(ctx, st);

  pushResult(ctx, {
    op: 'upsert_script',
    ...(op.handle ? { handle: op.handle } : {}),
    id: member.id,
    scriptId: member.id,
    name: scriptName,
    stepCount: scratch.steps.length,
    fullAccess: member.flags !== 0n,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// patch_script_steps
// ---------------------------------------------------------------------------------------------------------------

function handlePatchScriptSteps(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as PatchScriptStepsOperation;
  const st = getScriptBatchState(ctx);
  const member = resolveScriptMember(ctx, st, op.scriptId, 'scriptId');
  requireScriptItem(ctx, member);
  if (!Array.isArray(op.patches) || op.patches.length === 0) ctx.fail('validation-error', 'invalid-script-patches', 'patches must be a non-empty array');
  const s = getScriptState(ctx, st, member.id);
  const env = makeEnv(ctx, st, member.id, op.contextOccurrenceId);

  // Work on copies; commit only when every patch validated.
  const steps = s.steps.map((r) => ({ bytes: r.bytes, inst: r.inst }));
  const savedLast = s.lastInst;
  const newGroups: [number, CatalogEdit[]][] = [];
  const removed: number[] = [];
  let inserted = 0;
  let replaced = 0;
  let deleted = 0;
  let toggled = 0;
  try {
    op.patches.forEach((p, pi) => {
      const label = `patch ${pi}`;
      if (!p || typeof p !== 'object') ctx.fail('validation-error', 'invalid-script-patch', `${label} must be an object`);
      switch (p.action) {
        case 'insert': {
          const at = checkIndex(ctx, p.atIndex, steps.length, `${label} atIndex`);
          if (!Array.isArray(p.steps) || p.steps.length === 0) ctx.fail('validation-error', 'invalid-script-patch', `${label}: steps must be a non-empty array`);
          const b = buildSteps(env, s, p.steps, at);
          steps.splice(at, 0, ...b.records);
          newGroups.push(...b.groups);
          inserted += b.records.length;
          break;
        }
        case 'replace': {
          const at = checkIndex(ctx, p.index, steps.length - 1, `${label} index`);
          const b = buildSteps(env, s, [p.step], at);
          removed.push(steps[at].inst);
          steps[at] = b.records[0];
          newGroups.push(...b.groups);
          replaced += 1;
          break;
        }
        case 'delete': {
          const at = checkIndex(ctx, p.index, steps.length - 1, `${label} index`);
          const count = p.count === undefined ? 1 : checkIndex(ctx, p.count, steps.length - at, `${label} count`);
          if (count === 0) ctx.fail('validation-error', 'invalid-script-patch', `${label}: count must be at least 1`);
          for (const r of steps.splice(at, count)) removed.push(r.inst);
          deleted += count;
          break;
        }
        case 'set_enabled': {
          const at = checkIndex(ctx, p.index, steps.length - 1, `${label} index`);
          if (typeof p.enabled !== 'boolean') ctx.fail('validation-error', 'invalid-script-patch', `${label}: enabled must be a boolean`);
          const rec = Buffer.from(steps[at].bytes);
          const stored = rec.readUInt16BE(20);
          const id = stored < 0x8000 ? stored : 0x10000 - stored;
          rec.writeUInt16BE(p.enabled ? id : 0x10000 - id, 20);
          steps[at] = { bytes: rec, inst: steps[at].inst };
          toggled += 1;
          break;
        }
        default:
          ctx.fail('validation-error', 'invalid-script-patch', `${label}: action must be insert, replace, delete or set_enabled`);
      }
    });
    if (steps.length > MAX_SCRIPT_STEPS) ctx.fail('validation-error', 'invalid-script-steps', `script must contain at most ${MAX_SCRIPT_STEPS} steps`);
  } catch (err) {
    s.lastInst = savedLast;
    throw err;
  }

  const newlyBuilt = new Set(newGroups.map(([inst]) => inst));
  s.steps = steps;
  s.stepsChanged = true;
  for (const inst of removed) {
    if (newlyBuilt.has(inst)) continue; // built and replaced within this op: its group was never committed
    dropInstance(ctx, st, s, inst);
  }
  const live = new Set(steps.map((r) => r.inst));
  commitInstances(ctx, st, s, newGroups.filter(([inst]) => live.has(inst)));
  member.touched = true;

  emitScriptSteps(ctx, st, s);
  emitMember(ctx, st, member);
  emitCatalog(ctx, st);

  pushResult(ctx, {
    op: 'patch_script_steps',
    id: member.id,
    scriptId: member.id,
    name: member.name,
    stepCount: steps.length,
    inserted,
    replaced,
    deleted,
    toggled,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// delete_script
// ---------------------------------------------------------------------------------------------------------------

function handleDeleteScript(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as DeleteScriptOperation;
  const st = getScriptBatchState(ctx);
  const member = resolveScriptMember(ctx, st, op.scriptId, 'scriptId');
  requireScriptItem(ctx, member);
  const pos = st.order.indexOf(member.id);
  if (pos < 0 && !member.isNew && !st.orderTrusted) {
    ctx.fail('unsupported', 'unsupported-script-order-index', 'the script display-order index does not list every catalog member');
  }

  member.deleted = true;
  if (pos >= 0) st.order.splice(pos, 1);
  const s = st.scripts.get(member.id);
  if (s) {
    for (const inst of [...s.newInsts]) dropInstance(ctx, st, s, inst);
    setGroup(ctx, st, `script:${member.id}:steps`, []);
  }
  emitMember(ctx, st, member);
  emitCatalog(ctx, st);
  pushResult(ctx, { op: 'delete_script', id: member.id, scriptId: member.id, name: member.name });
}

// ---------------------------------------------------------------------------------------------------------------
// organize_scripts
// ---------------------------------------------------------------------------------------------------------------

function handleOrganizeScripts(rawOp: DesignExtensionOperation, ctx: DesignPlanningContext): void {
  const op = rawOp as OrganizeScriptsOperation;
  if (op.rename === undefined && op.setGrantFullAccess === undefined && op.createFolder === undefined && op.reorder === undefined) {
    ctx.fail('validation-error', 'invalid-organize-scripts', 'organize_scripts needs at least one of rename, setGrantFullAccess, createFolder, reorder');
  }
  const st = getScriptBatchState(ctx);
  const changed = new Set<MemberState>();
  const result: DesignOperationResult & Record<string, unknown> = { op: 'organize_scripts' };

  // Validate everything first.
  let renameTarget: MemberState | undefined;
  let newName: string | undefined;
  if (op.rename !== undefined) {
    if (!op.rename || typeof op.rename !== 'object') ctx.fail('validation-error', 'invalid-organize-scripts', 'rename must be { scriptId, name }');
    renameTarget = resolveScriptMember(ctx, st, op.rename.scriptId, 'rename.scriptId');
    if (renameTarget.kind === 'folder-end') ctx.fail('validation-error', 'not-a-script', 'a folder end marker cannot be renamed');
    newName = validateMemberName(ctx, op.rename.name, renameTarget.kind === 'folder' ? 'folder' : 'script');
    if (renameTarget.longName && newName !== renameTarget.name) {
      ctx.fail('unsupported', 'unsupported-long-script-name', 'renaming a catalog entry whose name is stored as a long value is not supported');
    }
    if (renameTarget.kind === 'item') checkDuplicateScriptName(ctx, st, newName, renameTarget.id);
  }
  let accessTarget: MemberState | undefined;
  if (op.setGrantFullAccess !== undefined) {
    if (!op.setGrantFullAccess || typeof op.setGrantFullAccess !== 'object') {
      ctx.fail('validation-error', 'invalid-organize-scripts', 'setGrantFullAccess must be { scriptId, grantFullAccess }');
    }
    accessTarget = resolveScriptMember(ctx, st, op.setGrantFullAccess.scriptId, 'setGrantFullAccess.scriptId');
    requireScriptItem(ctx, accessTarget);
    if (typeof op.setGrantFullAccess.grantFullAccess !== 'boolean') {
      ctx.fail('validation-error', 'invalid-organize-scripts', 'grantFullAccess must be a boolean');
    }
  }
  let folderName: string | undefined;
  let folderAt: number | undefined;
  if (op.createFolder !== undefined) {
    if (!op.createFolder || typeof op.createFolder !== 'object') ctx.fail('validation-error', 'invalid-organize-scripts', 'createFolder must be { name, insertAtIndex? }');
    folderName = validateMemberName(ctx, op.createFolder.name, 'folder');
    if (op.createFolder.insertAtIndex !== undefined) {
      if (!st.orderTrusted) ctx.fail('unsupported', 'unsupported-script-order-index', 'the script display-order index does not list every catalog member');
      folderAt = checkIndex(ctx, op.createFolder.insertAtIndex, st.order.length, 'createFolder.insertAtIndex');
    }
  }
  let newOrder: number[] | undefined;
  if (op.reorder !== undefined) {
    if (!st.orderTrusted) ctx.fail('unsupported', 'unsupported-script-order-index', 'the script display-order index does not list every catalog member');
    if (!Array.isArray(op.reorder)) ctx.fail('validation-error', 'invalid-script-order', 'reorder must be an array of script / folder ids');
    newOrder = op.reorder.map((r) => ctx.resolveId(r, 'reorder'));
  }

  // Apply.
  if (renameTarget && newName !== undefined) {
    renameTarget.name = newName;
    renameTarget.touched = true;
    changed.add(renameTarget);
    result.renamed = { id: renameTarget.id, name: newName };
  }
  if (accessTarget) {
    accessTarget.flags = op.setGrantFullAccess!.grantFullAccess ? u64(FULL_ACCESS_FLAGS) : 0n;
    accessTarget.touched = true;
    changed.add(accessTarget);
    result.fullAccess = { id: accessTarget.id, grantFullAccess: op.setGrantFullAccess!.grantFullAccess };
  }
  if (folderName !== undefined) {
    const mk = (id: number, name: string, kind: MemberKind): MemberState => ({
      id,
      name,
      origName: name,
      kind,
      flags: 0n,
      origFlags: 0n,
      isNew: true,
      longName: false,
      hasDefinition: false,
      origK252: 1,
      touched: true,
      deleted: false,
    });
    const folder = mk(++st.lastId, folderName, 'folder');
    const end = mk(++st.lastId, '--', 'folder-end');
    st.members.set(folder.id, folder);
    st.members.set(end.id, end);
    st.order.splice(folderAt ?? st.order.length, 0, folder.id, end.id);
    changed.add(folder);
    changed.add(end);
    ctx.registerHandle(op.createFolder!.handle, folder.id);
    result.folder = { id: folder.id, endId: end.id, name: folderName, ...(op.createFolder!.handle ? { handle: op.createFolder!.handle } : {}) };
  }
  if (newOrder) {
    const current = new Set(st.order);
    const seen = new Set<number>();
    for (const id of newOrder) {
      if (!current.has(id)) ctx.fail('validation-error', 'invalid-script-order', `reorder names ${id}, which is not in the script catalog`);
      if (seen.has(id)) ctx.fail('validation-error', 'invalid-script-order', `reorder names ${id} more than once`);
      seen.add(id);
    }
    if (seen.size !== current.size) ctx.fail('validation-error', 'invalid-script-order', `reorder must list all ${current.size} catalog entries (got ${seen.size})`);
    let depth = 0;
    for (const id of newOrder) {
      const k = st.members.get(id)!.kind;
      if (k === 'folder') depth++;
      if (k === 'folder-end' && --depth < 0) ctx.fail('validation-error', 'invalid-script-order', 'a folder end comes before its folder');
    }
    if (depth !== 0) ctx.fail('validation-error', 'invalid-script-order', 'every folder needs its folder end after it');
    st.order = newOrder;
    result.order = [...newOrder];
  }

  for (const m of changed) emitMember(ctx, st, m);
  emitCatalog(ctx, st);
  pushResult(ctx, result);
}

registerDesignExtension('upsert_script', handleUpsertScript);
registerDesignExtension('patch_script_steps', handlePatchScriptSteps);
registerDesignExtension('delete_script', handleDeleteScript);
registerDesignExtension('organize_scripts', handleOrganizeScripts);
