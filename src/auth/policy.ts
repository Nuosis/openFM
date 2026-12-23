// Privilege-set admission for S1–S3. Positively recognised unconditional profiles and positively decoded custom
// per-table / per-field / calculation-limited profiles are admitted; any unknown byte, child, or structure returns
// UnsupportedPolicy and denies fail-closed. Decisions come from raw native bytes, never from privilege-set names.
import { createHash } from 'node:crypto';
import { calcTokens, decodeCalc, pathValue, schemaFieldNamer, type Node } from '../../vendor/fmp12-reader/src/index.ts';
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';

export type FieldAccess = 'modifiable' | 'viewable' | 'no-access';

export interface CalcPredicate {
  contextOccurrenceId: number;
  formula: string;
}

export type RecordOpAccess =
  | { readonly kind: 'no' }
  | { readonly kind: 'yes' }
  | { readonly kind: 'calc'; readonly calc: CalcPredicate }
  | { readonly kind: 'unsupported-calc'; readonly reason: string };

export interface TablePolicy {
  readonly create: 'no' | 'yes';
  readonly view: RecordOpAccess;
  readonly edit: RecordOpAccess;
  readonly delete: RecordOpAccess;
  readonly defaultField: FieldAccess;
  /** Stringified fieldId -> explicit per-field access override (plain object for safe structured capture). */
  readonly fields: Readonly<Record<string, FieldAccess>>;
  /** Raw 2-byte k2 hex for this table entry. */
  readonly raw: string;
}

export type Profile =
  /** File-level record access: view, create, edit, delete in every table (key 2 = 55 03, as built-in [Full Access]/[Data Entry Only]). */
  | { readonly kind: 'all-records'; readonly raw: string }
  /** File-level view-only record access in every table (key 2 = 10 03 / 10 02, as built-in [Read-Only Access]). */
  | { readonly kind: 'view-records'; readonly raw: string }
  /** Custom per-table, per-field, and/or calculation-limited record privileges (positively decoded from raw bytes). */
  | {
      readonly kind: 'custom';
      readonly raw: string;
      readonly defaultTable: TablePolicy;
      /** Stringified baseTableId -> TablePolicy (plain object for safe structured capture). */
      readonly tables: Readonly<Record<string, TablePolicy>>;
    }
  | { readonly kind: 'unsupported'; readonly reason: string; readonly raw?: string };

const hex = (b?: Uint8Array) => (b ? Buffer.from(b).toString('hex') : undefined);

function decodeFieldByte(b: number): FieldAccess | undefined {
  if (b === 1) return 'no-access';
  if (b === 2) return 'viewable';
  if (b === 3) return 'modifiable';
  return undefined;
}

function decodeCalcNode(
  cnode: Node | undefined,
  tableId: number,
  snapshot: Snapshot | undefined,
): RecordOpAccess {
  if (!cnode) return { kind: 'unsupported-calc', reason: 'missing-policy-calc-node' };
  if (!snapshot) return { kind: 'unsupported-calc', reason: 'missing-snapshot-for-policy-calc' };
  const k4 = cnode.kv.get(4);
  if (!k4 || k4.length < 2 || k4[0] < 1 || 1 + k4[0] > k4.length) {
    return { kind: 'unsupported-calc', reason: 'invalid-policy-calc-context' };
  }
  const contextOccurrenceId = pathValue(k4.subarray(1, 1 + k4[0]));
  const cat = snapshot.catalog();
  const occ = cat.occurrences.find((o) => o.id === contextOccurrenceId);
  if (!occ || !occ.local || occ.tableId !== tableId) {
    return { kind: 'unsupported-calc', reason: 'policy-calc-context-mismatch' };
  }
  const tokens = calcTokens(cnode);
  if (!tokens || tokens.length === 0) {
    return { kind: 'unsupported-calc', reason: 'missing-policy-calc-tokens' };
  }
  const namer = schemaFieldNamer({
    tables: cat.tables.map((t) => ({ id: t.id, name: t.name, fields: t.fields.map((f) => ({ id: f.id, name: f.name })) })),
    tableOccurrences: cat.occurrences.map((o) => ({ id: o.id, name: o.name, baseTableId: o.tableId })),
  });
  let formula: string;
  try {
    formula = decodeCalc(tokens, namer).text;
  } catch {
    return { kind: 'unsupported-calc', reason: 'undecodable-policy-calc' };
  }
  if (!formula || /<(Field|Table|Function) Missing>/.test(formula) || /⟨[^⟩]*⟩/.test(formula)) {
    return { kind: 'unsupported-calc', reason: 'incomplete-policy-calc' };
  }
  return { kind: 'calc', calc: { contextOccurrenceId, formula } };
}

function decodeSimpleOp(bits: number): 'no' | 'yes' | undefined {
  if (bits === 0) return 'no';
  if (bits === 1) return 'yes';
  return undefined;
}

function decodeTablePolicy(
  k2: Uint8Array | undefined,
  tnode: Node | undefined,
  tableId: number | undefined,
  snapshot: Snapshot | undefined,
): { ok: true; policy: TablePolicy } | { ok: false; reason: string; raw?: string } {
  const raw = hex(k2);
  if (!k2 || k2.length !== 2) return { ok: false, reason: 'undecoded-record-access', raw };
  const [b0, b1] = k2;
  const defaultField = decodeFieldByte(b1);
  if (!defaultField) return { ok: false, reason: 'undecoded-field-default-access', raw };

  const create = decodeSimpleOp((b0 >> 6) & 0x03);
  if (!create) return { ok: false, reason: 'undecoded-create-bits', raw };

  const viewBits = (b0 >> 4) & 0x03;
  const editBits = (b0 >> 2) & 0x03;
  const deleteBits = b0 & 0x03;
  if (viewBits === 3 || editBits === 3 || deleteBits === 3) {
    return { ok: false, reason: 'undecoded-record-op-bits', raw };
  }
  // Root default table policy cannot carry calc predicates (no table context).
  if (tnode === undefined && (viewBits === 2 || editBits === 2 || deleteBits === 2)) {
    return { ok: false, reason: 'calc-bit-without-table-context', raw };
  }

  const fields: Record<string, FieldAccess> = {};
  if (tnode) {
    for (const k of tnode.kv.keys()) {
      if (k !== 2) return { ok: false, reason: `unknown-table-policy-kv:${k}`, raw };
    }
    if (tnode.kvLong.length > 0 || tnode.data.length > 0) {
      return { ok: false, reason: 'unknown-table-policy-data', raw };
    }
    for (const cid of tnode.children.keys()) {
      if (cid !== 5 && cid !== 7 && cid !== 8 && cid !== 9) {
        return { ok: false, reason: `unknown-table-policy-child:${cid}`, raw };
      }
    }
    const perField = tnode.child(5);
    if (perField) {
      if (perField.children.size > 0 || perField.kvLong.length > 0 || perField.data.length > 0) {
        return { ok: false, reason: 'unknown-field-policy-structure', raw };
      }
      for (const [fid, val] of perField.kv) {
        if (!Number.isInteger(fid) || fid < 1 || val.length !== 1) {
          return { ok: false, reason: `undecoded-field-access:${fid}`, raw };
        }
        const fa = decodeFieldByte(val[0]);
        if (!fa) return { ok: false, reason: `undecoded-field-access-byte:${fid}:${hex(val)}`, raw };
        fields[String(fid)] = fa;
      }
    }
    if ((viewBits === 2) !== (tnode.child(7) !== undefined)) {
      return { ok: false, reason: 'mismatched-view-calc-node', raw };
    }
    if ((editBits === 2) !== (tnode.child(8) !== undefined)) {
      return { ok: false, reason: 'mismatched-edit-calc-node', raw };
    }
    if ((deleteBits === 2) !== (tnode.child(9) !== undefined)) {
      return { ok: false, reason: 'mismatched-delete-calc-node', raw };
    }
  }

  const view: RecordOpAccess =
    viewBits === 0 ? { kind: 'no' } : viewBits === 1 ? { kind: 'yes' } : decodeCalcNode(tnode?.child(7), tableId!, snapshot);
  const edit: RecordOpAccess =
    editBits === 0 ? { kind: 'no' } : editBits === 1 ? { kind: 'yes' } : decodeCalcNode(tnode?.child(8), tableId!, snapshot);
  const del: RecordOpAccess =
    deleteBits === 0 ? { kind: 'no' } : deleteBits === 1 ? { kind: 'yes' } : decodeCalcNode(tnode?.child(9), tableId!, snapshot);

  return {
    ok: true,
    policy: { create, view, edit, delete: del, defaultField, fields, raw: raw! },
  };
}

function hashCustomPolicy(rootRaw: string, defaultTable: TablePolicy, tables: Record<string, TablePolicy>): string {
  const h = createHash('sha256');
  h.update(rootRaw);
  h.update('|');
  h.update(JSON.stringify(defaultTable));
  for (const tid of Object.keys(tables).sort((a, b) => Number(a) - Number(b))) {
    h.update('|');
    h.update(tid);
    h.update('=');
    h.update(JSON.stringify(tables[tid]));
  }
  return `custom:${h.digest('hex').slice(0, 24)}`;
}

/**
 * Record-access profile of one privilege set node ([23,2,5,id]).
 *
 * Admitted forms:
 * - Unconditional file-level sets without child(5): `5503` (all-records), `1003` / `1002` (view-records),
 *   or any other positively decoded 2-byte non-calc file-level record/field word (returned as `custom` with empty `tables`).
 * - Custom per-table sets with child(5): root `k2` is the new/unlisted-table default, each child(5)/tableId has its
 *   own 2-byte `k2`, optional per-field child(5) overrides (`01`=no-access, `02`=viewable, `03`=modifiable), and
 *   optional calc children `7` (view), `8` (edit), `9` (delete).
 * Any unknown byte, length, kv key, or child returns `unsupported` and fails closed.
 */
export function recordProfile(set: Node | undefined, snapshot?: Snapshot): Profile {
  if (!set) return { kind: 'unsupported', reason: 'no-privilege-set' };
  const k2 = set.kv.get(2);
  const raw = hex(k2);
  if (!k2) return { kind: 'unsupported', reason: 'custom-record-privileges-missing-k2', raw };

  const perTable = set.child(5);
  if (perTable === undefined) {
    if (raw === '5503') return { kind: 'all-records', raw };
    if (raw === '1003') return { kind: 'view-records', raw };
    if (raw === '1002') return { kind: 'view-records', raw };
    const decoded = decodeTablePolicy(k2, undefined, undefined, snapshot);
    if (!decoded.ok) return { kind: 'unsupported', reason: decoded.reason, raw: decoded.raw };
    return {
      kind: 'custom',
      raw: hashCustomPolicy(raw!, decoded.policy, {}),
      defaultTable: decoded.policy,
      tables: {},
    };
  }

  if (perTable.kv.size > 0 || perTable.kvLong.length > 0 || perTable.data.length > 0) {
    return { kind: 'unsupported', reason: 'unknown-per-table-container-data', raw };
  }
  const defRes = decodeTablePolicy(k2, undefined, undefined, snapshot);
  if (!defRes.ok) return { kind: 'unsupported', reason: `custom-default:${defRes.reason}`, raw: defRes.raw };

  const tables: Record<string, TablePolicy> = {};
  for (const [tableId, tnode] of perTable.numbered()) {
    const tres = decodeTablePolicy(tnode.kv.get(2), tnode, tableId, snapshot);
    if (!tres.ok) return { kind: 'unsupported', reason: `table-${tableId}:${tres.reason}`, raw: tres.raw };
    tables[String(tableId)] = tres.policy;
  }

  return {
    kind: 'custom',
    raw: hashCustomPolicy(raw!, defRes.policy, tables),
    defaultTable: defRes.policy,
    tables,
  };
}

/** Big-endian integer of a short byte string (ids in extended-privilege member lists). */
function intOf(b: Uint8Array): number | undefined {
  if (!b.length || b.length > 4) return undefined;
  let n = 0;
  for (const x of b) n = n * 256 + x;
  return n;
}

export type ExtendedDecision = { granted: true } | { granted: false; reason: string };

/**
 * Whether privilege set `setId` has the extended privilege `keyword` (exact stored name, e.g. fmodata).
 * Observed forms: key 2 = `01 01` or `01 00` (legacy FM files such as Clean Sweep.fmp12) with explicit
 * member privilege set IDs listed under child 5. Membership is always checked explicitly against child 5.
 */
export function extendedPrivilege(extended: Node | undefined, keyword: string, setId: number): ExtendedDecision {
  const entry = extended?.numbered().find(([, n]) => n.name === keyword)?.[1];
  if (!entry) return { granted: false, reason: `no-${keyword}-privilege-in-file` };
  const status = hex(entry.kv.get(2));
  if (status !== '0101' && status !== '0100') return { granted: false, reason: `undecoded-${keyword}-status` };
  const members = (entry.child(5)?.data ?? []).map(intOf);
  if (members.some((m) => m === undefined)) return { granted: false, reason: `undecoded-${keyword}-members` };
  return members.includes(setId) ? { granted: true } : { granted: false, reason: `${keyword}-not-granted` };
}
