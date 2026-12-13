// P5 RESEARCH PROTOTYPE: scalar update of one stored record value, on a candidate copy.
// Contract: docs/format-write-contract.md §6 (W1 fixed-size, W2 variable-length within one leaf, W3 key-252 bookkeeping).
// WRITE GATE CLOSED (contract §0): not for publication, OData CRUD or any hosted file. Callers must pass
// { researchCandidate: true }; every shape outside the proven profile is refused.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { types as utilTypes } from 'node:util';
import { FmpDatabase, bufferSource, encryptionInfo, pathInt, type RawRecord } from '../../vendor/fmp12-reader/src/index.ts';
import { checkCandidate, checkInsertCandidate, checkTree, encodePathIntFor, semanticIndex } from './validate.ts';
import { NativeWriteError, assertPlainFmp12, fileSeq, maxBlockSeq, payload, stampCommit } from './blocks.ts';
import { chunksAt, opcodeStart, splicePayload, type Located } from './btree.ts';
import { MAX_INLINE_VALUE, checkNumberText, decodeSerialKey, encodeKv, encodeSerialKey, encodeText, incrementModCount } from './encode.ts';
import { hasWordIndex, indexKinds, keyChanges, planValueIndexUpdate, streamItems, valueIndexKey, type IndexPlan, type IndexedType, type KeyChange } from './indexes.ts';
import { leafChain } from './btree.ts';
import { inspectDeleteSpan } from './delete-span.ts';
import { applyEdits } from './split.ts';
import { decodeTextExact } from '../../vendor/fmp12-reader/src/scsu.ts';

export interface ScalarUpdate {
  tableId: number;
  recordId: number;
  fieldId: number;
  /** New value as FileMaker stores it (number text as typed, e.g. "3929215"). */
  text: string;
}

export interface ScalarUpdateReport {
  case: 'W1-fixed-size' | 'W2-variable-length' | 'W4-value-indexed';
  dirtyBlocks: number[];
  oldHex: string;
  newHex: string;
  freeBefore: number;
  freeAfter: number;
  modCount: { before?: string; after: string; rule: 'incremented' | 'inserted-0101' };
  index?: IndexPlan;
  newBlocks?: number[];
  splitNotes?: string[];
  /** The candidate bytes (longer than the source when a split appended blocks). */
  candidate?: Buffer;
  fileSeq: number;
}

/** Key 252 holds the record modification count (Draco::KModCount); see contract §5. */
export const RECORD_MOD_KEY = 252;
/** Value written when key 252 is absent: KBegin (serial key 01 00) incremented once (static RE, contract §5). */
const FIRST_MOD_COUNT = incrementModCount(Uint8Array.of(0x01, 0x00));

/** Mutates `file` (a private candidate buffer) in place. Throws NativeWriteError for any unsupported shape. */
export function updateScalar(file: Buffer, u: ScalarUpdate, gate: { researchCandidate: true; allowSplit?: boolean }): ScalarUpdateReport {
  if (gate?.researchCandidate !== true) throw new NativeWriteError('native write gate is closed: research candidates only (contract §0)');
  assertPlainFmp12(file);
  const db = new FmpDatabase(bufferSource(file));
  const table = db.schema.tables.find((t) => t.id === u.tableId);
  if (!table) throw new NativeWriteError(`no table ${u.tableId}`);
  const field = table.fields.find((f) => f.id === u.fieldId);
  if (!field) throw new NativeWriteError(`no field ${u.fieldId} in table ${u.tableId}`);
  if (field.kind !== 'normal') throw new NativeWriteError('only normal (non-calculation, non-summary) fields');
  if (field.type !== 'text' && field.type !== 'number') throw new NativeWriteError(`field type ${field.type} not established`);
  if (field.type === 'number') checkNumberText(u.text);
  if (u.fieldId >= 128) throw new NativeWriteError('field ids >= 128 use wide keys (not established)');
  const o = field.options;
  if (o?.global) throw new NativeWriteError('global fields are stored at [table].8, not established');
  if ((o?.repetitions ?? 1) !== 1) throw new NativeWriteError('repeating fields not established');
  const tableSeg = encodePathIntFor(u.tableId);
  // W4: value-indexed fields are maintained; word indexes are refused until separately proven.
  const indexed = anyChunkUnder(db, [u.tableId, 1, u.fieldId]);
  if (o?.index?.word || hasWordIndex(file, u.tableId, u.fieldId)) throw new NativeWriteError('word-indexed field (word index maintenance not established)');
  if (o?.index?.value && !indexed) throw new NativeWriteError('index declared but absent in the file (lazy/auto index state not established)');
  // Dependent effects (R6) are not implemented: refuse tables where an edit would trigger them.
  for (const f of table.fields) {
    if (f.kind === 'calculation' && !f.options?.unstored) throw new NativeWriteError(`table has stored calculation "${f.name}" (R6)`);
    const ae = f.options?.autoEnter;
    if (ae?.value?.startsWith('modification') || (ae?.calculation && ae.replaceExisting)) throw new NativeWriteError(`table has modification auto-enter "${f.name}" (R6)`);
  }

  const recordPath = [tableSeg, Uint8Array.of(5), encodePathIntFor(u.recordId)];
  const here = chunksAt(file, recordPath);
  if (!here.length) throw new NativeWriteError(`record ${u.recordId} not found`);
  const blocks = new Set(here.map((c) => c.block));
  if (blocks.size !== 1) throw new NativeWriteError('record spans more than one leaf (not established)');
  if (anyChunkUnder(db, [u.tableId, 5, u.recordId, u.fieldId])) throw new NativeWriteError('value is stored as a long (segmented) value');
  const kvs = here.filter((c) => c.chunk.type === 'kv');
  if (kvs.length !== here.length) throw new NativeWriteError('record holds non-kv chunks at its own level (not established)');
  if (kvs.some((c) => c.chunk.type === 'kv' && c.chunk.wide)) throw new NativeWriteError('record holds wide keys (not established)');
  const target = kvs.filter((c) => c.chunk.type === 'kv' && c.chunk.key === u.fieldId);
  if (target.length !== 1) throw new NativeWriteError(target.length ? 'duplicate value chunks' : 'field has no stored value (insert of a value is not established)');
  const block = here[0].block;
  const p = payload(file, block);
  const freeBefore = file.readUInt16BE(block * 4096 + 14);

  const newBytes = encodeText(u.text);
  if (newBytes.length === 0) throw new NativeWriteError('empty value means removing the chunk (not established)');
  if (newBytes.length > MAX_INLINE_VALUE) throw new NativeWriteError(`value of ${newBytes.length} bytes exceeds the inline limit ${MAX_INLINE_VALUE}`);
  const t = target[0];
  const oldBytes = Buffer.from(p.subarray(t.dataStart, t.end));
  if (newBytes.equals(oldBytes)) throw new NativeWriteError('value unchanged');

  // Key-252 change first planned on the pre-edit offsets; edits are applied back to front so offsets stay valid.
  const mod = kvs.filter((c) => c.chunk.type === 'kv' && c.chunk.key === RECORD_MOD_KEY);
  if (mod.length > 1) throw new NativeWriteError('duplicate modification counts');
  const edits: { from: number; to: number; bytes: Buffer }[] = [];
  let modCount: ScalarUpdateReport['modCount'];
  let lastPops = false;
  let lastIsTarget = false;
  if (mod.length === 1) {
    const m = mod[0];
    const before = Buffer.from(p.subarray(m.dataStart, m.end));
    const after = incrementModCount(before);
    if (after.length === before.length) edits.push({ from: m.dataStart, to: m.end, bytes: after });
    else {
      const ms = opcodeStart(p, m);
      edits.push({ from: ms, to: m.end, bytes: encodeKv(RECORD_MOD_KEY, after, (p[ms] & 0xc0) === 0xc0) });
    }
    modCount = { before: before.toString('hex'), after: after.toString('hex'), rule: 'incremented' };
  } else {
    // Insert 252 after the record's last kv; every other key must sort before 252.
    if (kvs.some((c) => c.chunk.type === 'kv' && c.chunk.key > RECORD_MOD_KEY)) throw new NativeWriteError('record has keys above 252 (insert position not established)');
    const last = kvs[kvs.length - 1];
    const lastOp = opcodeStart(p, last);
    lastPops = (p[lastOp] & 0xc0) === 0xc0;
    // The record's closing pop moves from its last kv onto the inserted 252 (no-op when that kv is re-encoded below).
    lastIsTarget = last === t;
    if (lastPops && !(lastIsTarget && newBytes.length !== oldBytes.length)) edits.push({ from: lastOp, to: lastOp + 1, bytes: Buffer.of(p[lastOp] & 0x3f) });
    edits.push({ from: last.end, to: last.end, bytes: encodeKv(RECORD_MOD_KEY, FIRST_MOD_COUNT, lastPops) });
    modCount = { after: Buffer.from(FIRST_MOD_COUNT).toString('hex'), rule: 'inserted-0101' };
  }
  // The value: in place when the length is the same, else re-encoded with the canonical opcode for its length.
  const sameLength = newBytes.length === oldBytes.length;
  if (sameLength) edits.push({ from: t.dataStart, to: t.end, bytes: newBytes });
  else {
    const s = opcodeStart(p, t);
    const pops = (p[s] & 0xc0) === 0xc0 && !(lastIsTarget && lastPops);
    edits.push({ from: s, to: t.end, bytes: encodeKv(u.fieldId, newBytes, pops) });
  }
  let index: IndexPlan | undefined;
  const all: { block: number; from: number; to: number; bytes: Buffer }[] = edits.map((e) => ({ block, ...e }));
  if (indexed) {
    const oldText = decodeTextExact(oldBytes);
    if (oldText.trim() === '' || u.text.trim() === '') throw new NativeWriteError('empty indexed values not established');
    if (/[\r\n]/.test(oldText) || /[\r\n]/.test(u.text)) throw new NativeWriteError('multi-line text in indexed field (index rule not established)');
    const type = field.type as 'text' | 'number';
    index = planValueIndexUpdate(file, u.tableId, u.fieldId, u.recordId, valueIndexKey(type, oldText), valueIndexKey(type, u.text));
    all.push(...index.edits);
  }
  const applied = applyEdits(file, all, gate.allowSplit === true);
  const out = applied.file;
  const dirty = applied.dirty;
  const freeAfter = out.readUInt16BE(block * 4096 + 14);
  const fileSeq = stampCommit(out, dirty);
  if (out === file) void 0;
  else if (out.length === file.length) out.copy(file);
  return {
    case: index ? 'W4-value-indexed' : sameLength ? 'W1-fixed-size' : 'W2-variable-length',
    dirtyBlocks: dirty,
    newBlocks: applied.newBlocks,
    splitNotes: applied.notes,
    candidate: out,
    index,
    oldHex: oldBytes.toString('hex'),
    newHex: newBytes.toString('hex'),
    freeBefore,
    freeAfter,
    modCount,
    fileSeq,
  };
}

/** Gate for the P5g record writers. `dependents: 'caller-supplied'` admits tables with stored calculations,
 * auto-enter and validation: the writer does NOT compute any of them (R6 is not implemented); the caller supplies
 * every dependent stored value (used to replay FileMaker-authored operations, contract §6a). */
export interface WriteGate { researchCandidate: true; allowSplit?: boolean; dependents?: 'caller-supplied' }

const STORED_TYPES = new Set(['text', 'number', 'date', 'time', 'timestamp']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const TS_RE = /^\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}(:\d{2}(\.\d+)?)? (AM|PM)$/;

/** Checks a stored text for a field type (observed stored forms, contract §5) and returns its bytes. */
function storedBytes(type: string, text: string): Buffer {
  if (type === 'number') checkNumberText(text);
  else if (type === 'date' && !DATE_RE.test(text)) throw new NativeWriteError(`date "${text}" not in the observed stored form`);
  else if (type === 'time' && !TIME_RE.test(text)) throw new NativeWriteError(`time "${text}" not in the observed stored form`);
  else if (type === 'timestamp' && !TS_RE.test(text)) throw new NativeWriteError(`timestamp "${text}" not in the observed stored form`);
  const b = encodeText(text);
  if (b.length > MAX_INLINE_VALUE) throw new NativeWriteError(`value of ${b.length} bytes exceeds the inline limit ${MAX_INLINE_VALUE}`);
  return b;
}

/** Field reference "fid" or "fid:rep" (rep >= 2 is a wide key [fid, rep], observed d10: 0e 02 / 0e 03; fid < 128). */
interface FieldRef { fid: number; rep: number }
function parseRef(k: string): FieldRef {
  const m = /^(\d+)(?::(\d+))?$/.exec(k);
  if (!m) throw new NativeWriteError(`bad field reference ${k}`);
  return { fid: +m[1], rep: m[2] ? +m[2] : 1 };
}
const refOrder = (a: FieldRef, b: FieldRef) => a.fid - b.fid || a.rep - b.rep;

/** kv chunk for a field repetition: plain key for rep 1, wide key [fid, rep] otherwise (opcodes 09/0a/0b/0c/0d/0e, observed d10: 09, 0b, 0e). */
function encodeFieldKv(ref: FieldRef, data: Uint8Array): Buffer {
  if (ref.rep === 1) return encodeKv(ref.fid, data);
  if (ref.fid >= 128 || ref.rep < 2 || ref.rep > 255) throw new NativeWriteError('repetition key outside the observed wide form');
  if (data.length === 0 || data.length > 255) throw new NativeWriteError('repetition value length not encodable inline');
  const fixed: Record<number, number> = { 1: 0x09, 2: 0x0a, 4: 0x0b, 6: 0x0c, 8: 0x0d };
  const key = Buffer.of(ref.fid, ref.rep);
  const op = fixed[data.length];
  return Buffer.concat([op ? Buffer.of(op) : Buffer.of(0x0e), key, op ? Buffer.alloc(0) : Buffer.of(data.length), data]);
}

interface Child { ref: FieldRef; kind: 'kv' | 'node'; prefix: Buffer; raw: Buffer }
interface RecordSpan { block: number; start: number; end: number; push: Buffer; header: Buffer; children: Child[]; combinedClose: boolean }

/** Locates [t,5,rid] in one leaf and splits it into its direct children (kvs and child nodes) with their raw bytes. */
function locateRecord(file: Buffer, tableId: number, rid: number): RecordSpan {
  const prefix = [Buffer.from(encodePathIntFor(tableId)), Buffer.of(5)];
  const ridSeg = Buffer.from(encodePathIntFor(rid));
  for (const block of leafChain(file)) {
    const p = payload(file, block);
    const its = streamItems(p);
    const stack: Buffer[] = [];
    for (let i = 0; i < its.length; i++) {
      const it = its[i];
      if (it.type === 'pop') { stack.pop(); continue; }
      if (it.type !== 'push') continue;
      const match = stack.length === 2 && stack.every((s, j) => s.equals(prefix[j])) && it.key!.equals(ridSeg);
      stack.push(it.key!);
      if (!match) continue;
      const depth = it.depth;
      let j = i + 1;
      while (j < its.length && !(its[j].type === 'pop' && its[j].depth === depth)) j++;
      if (j >= its.length) throw new NativeWriteError('record continues into the next leaf (not established)');
      if (block !== leafChain(file).find((b) => b === block)) void 0;
      const close = its[j];
      const combinedClose = close.op === -1;
      const end = combinedClose ? its[j - 1].end : close.end;
      const children: Child[] = [];
      let k = i + 1;
      let prevEnd = it.end;
      let header: Buffer | undefined;
      while (k < j) {
        const c = its[k];
        const lead = Buffer.from(p.subarray(prevEnd, c.start));
        if (c.type === 'kv') {
          const wideRaw = c.op !== undefined && (c.op & 0x3f) >= 0x09 && (c.op & 0x3f) <= 0x0e;
          if (wideRaw && (p[c.start + 1] & 0x80) !== 0) throw new NativeWriteError('wide key outside the observed repetition form');
          const ref = wideRaw ? { fid: p[c.start + 1], rep: p[c.start + 2] } : { fid: c.kvKey!, rep: 1 };
          if (header === undefined) { header = lead; children.push({ ref, kind: 'kv', prefix: Buffer.alloc(0), raw: Buffer.from(p.subarray(c.start, c.end)) }); }
          else children.push({ ref, kind: 'kv', prefix: lead, raw: Buffer.from(p.subarray(c.start, c.end)) });
          prevEnd = c.end;
          k++;
          continue;
        }
        if (c.type === 'push') {
          if (c.key!.length !== 1 || c.key![0] >= 0x80) throw new NativeWriteError('record child node key outside the observed form');
          let m = k + 1;
          while (m < j && !(its[m].type === 'pop' && its[m].depth === c.depth)) m++;
          if (m >= j) throw new NativeWriteError('record child node not closed inside the record');
          const nend = its[m].op === -1 ? its[m - 1].end : its[m].end;
          const ch: Child = { ref: { fid: c.key![0], rep: 1 }, kind: 'node', prefix: header === undefined ? Buffer.alloc(0) : lead, raw: Buffer.from(p.subarray(c.start, nend)) };
          if (header === undefined) header = lead;
          children.push(ch);
          prevEnd = nend;
          k = m + 1;
          continue;
        }
        throw new NativeWriteError(`record holds a ${c.type} chunk at its own level (not established)`);
      }
      if (combinedClose && children.length && children[children.length - 1].kind === 'node') throw new NativeWriteError('record closes with a combined pop after a child node (not established)');
      return { block, start: it.start, end, push: Buffer.from(p.subarray(it.start, it.end)), header: header ?? Buffer.alloc(0), children, combinedClose };
    }
  }
  throw new NativeWriteError(`record ${rid} not found`);
}

function encodeRecordSpan(r: RecordSpan): Buffer {
  const kids = r.children.map((c, i) => {
    const raw = Buffer.from(c.raw);
    // a combined close moves to the (new) last child; it is cleared everywhere else
    if (c.kind === 'kv') raw[0] = (raw[0] & 0x3f) | (r.combinedClose && i === r.children.length - 1 ? 0xc0 : 0);
    return Buffer.concat([c.prefix, raw]);
  });
  return Buffer.concat([r.push, r.header, ...kids, r.combinedClose ? Buffer.alloc(0) : Buffer.of(0x40)]);
}

function checkTableForWrite(table: { fields: { kind: string; name: string; options?: any }[] }, gate: WriteGate, mode: 'update' | 'insert' | 'delete'): string[] {
  const deps: string[] = [];
  for (const f of table.fields) {
    const o = f.options ?? {};
    if (f.kind === 'calculation' && !o.unstored) deps.push(`stored calculation "${f.name}"`);
    const ae = o.autoEnter;
    if (ae && (mode === 'insert' ? (ae.value || ae.serial || ae.data !== undefined || ae.calculation || ae.lastVisited) : (ae.value?.startsWith?.('modification') || (ae.calculation && ae.replaceExisting)))) deps.push(`auto-enter "${f.name}"`);
    if (mode !== 'delete' && o.validation) deps.push(`validation "${f.name}"`);
  }
  if (deps.length && gate.dependents !== 'caller-supplied') throw new NativeWriteError(`table has ${deps[0]} (R6; dependents must be caller-supplied)`);
  return deps;
}

/** Applies index key changes one at a time on the working buffer (each plan is made against the current bytes). */
function applyKeyChanges(buf: Buffer, tableId: number, rid: number, changes: KeyChange[], allowSplit: boolean, dirty: Set<number>, newBlocks: number[], notes: string[]): { buf: Buffer; plans: IndexPlan[] } {
  const plans: IndexPlan[] = [];
  for (const c of changes) {
    const plan = planValueIndexUpdate(buf, tableId, c.fieldId, rid, c.oldKey, c.newKey, c.kind);
    plans.push(plan);
    if (!plan.edits.length) continue;
    const r = applyEdits(buf, plan.edits, allowSplit);
    buf = r.file;
    r.dirty.forEach((d) => dirty.add(d));
    newBlocks.push(...r.newBlocks);
    notes.push(...r.notes);
  }
  return { buf, plans };
}

export interface RecordUpdate {
  tableId: number;
  recordId: number;
  /** "fid" or "fid:rep" -> new stored text; null or '' empties the value (the kv is removed, observed d05). */
  set: Record<string, string | null>;
}
export interface RecordUpdateReport {
  case: 'P5g-update';
  candidate: Buffer;
  dirtyBlocks: number[];
  newBlocks: number[];
  modCount: { before?: string; after: string };
  keyChanges: { fieldId: number; kind: number; oldKey: string; newKey: string }[];
  dependents: string[];
  notes: string[];
  fileSeq: number;
}

export interface CoreUpdateOptions {
  allowSplit: boolean;
  /** 'all' for legacy research replay ('caller-supplied'); explicit set of planner-computed field ids for R6-A. */
  allowedCalculatedFieldIds: 'all' | ReadonlySet<number>;
  /** When true (R6-A), refuse if a schema-declared value/word index is missing its kv 16/17 counter in the file. */
  requireDeclaredIndexes?: boolean;
  /** When true (R6-A), refuse any repeating field write. */
  refuseRepeatingFields?: boolean;
}

/** Bounded R6-B field-serial catalog KV replacement at [tableId, 3, 5, fieldId] key 12 (non-wide inline kv). */
export interface FieldSerialCatalogEdit {
  fieldId: number;
  oldBytes: Buffer;
  newBytes: Buffer;
}

export interface CoreInsertOptions {
  allowSplit: boolean;
  /** 'all' for legacy research replay ('caller-supplied'); explicit set of planner-computed field ids for R6. */
  allowedCalculatedFieldIds: 'all' | ReadonlySet<number>;
  /** When true (R6), refuse if a schema-declared value/word index is missing its kv 16/17 counter in the file. */
  requireDeclaredIndexes?: boolean;
  /** Optional R6-B planner-computed field-serial catalog k12 replacements at [tableId, 3, 5, fieldId]@12. */
  fieldSerialUpdates?: readonly FieldSerialCatalogEdit[];
}

export interface UpdatePreflightSummary {
  keyChanges: KeyChange[];
  modCountBefore: number | null;
  modCountAfter: number;
  modCountRule: 'incremented' | 'inserted-0101';
}

export interface InsertPreflightSummary {
  nextRecordId: number;
  tableSerialBefore: number | null;
  tableSerialAfter: number;
  keyChanges: KeyChange[];
}

export interface CoreUpdateResult {
  candidate: Buffer;
  dirtyBlocks: number[];
  newBlocks: number[];
  modCount: { before?: string; after: string };
  keyChanges: { fieldId: number; kind: number; oldKey: string; newKey: string }[];
  notes: string[];
  fileSeq: number;
}

export interface CoreInsertResult {
  recordId: number;
  dirtyBlocks: number[];
  serial: { before: string; after: string };
  masterList: string;
  indexes: IndexPlan[];
  newBlocks: number[];
  splitNotes: string[];
  candidate: Buffer;
  fileSeq: number;
}

function isCalcFieldAllowed(fieldId: number, allowed: 'all' | ReadonlySet<number>): boolean {
  return allowed === 'all' || allowed.has(fieldId);
}

/**
 * Prepares the record-span edits, key-252 change, and index key changes for a single-record update
 * without mutating `buf`. Used by both `preflightUpdateCore` (read-only) and `applyUpdateCore`.
 */
function prepareUpdatePlan(buf: Buffer, u: RecordUpdate, opts: CoreUpdateOptions) {
  const db = new FmpDatabase(bufferSource(buf));
  const table = db.schema.tables.find((t) => t.id === u.tableId);
  if (!table) throw new NativeWriteError(`no table ${u.tableId}`);
  const old = [...db.rawRecords(u.tableId)].find((r) => r.id === u.recordId);
  if (!old) throw new NativeWriteError(`record ${u.recordId} not found`);
  const entries = Object.entries(u.set).map(([k, v]) => ({ ref: parseRef(k), text: v === null || v === '' ? null : v }));
  if (!entries.length) throw new NativeWriteError('nothing to set');
  const span = locateRecord(buf, u.tableId, u.recordId);
  const changes: KeyChange[] = [];
  for (const e of entries) {
    const f = table.fields.find((x) => x.id === e.ref.fid);
    if (!f) throw new NativeWriteError(`no field ${e.ref.fid}`);
    if (f.kind === 'summary' || (f.kind === 'calculation' && f.options?.unstored)) throw new NativeWriteError(`field "${f.name}" is not stored`);
    if (f.kind === 'calculation' && !isCalcFieldAllowed(f.id, opts.allowedCalculatedFieldIds)) {
      throw new NativeWriteError(`calculation "${f.name}" can only be written as a caller-supplied dependent`);
    }
    if (!STORED_TYPES.has(f.type)) throw new NativeWriteError(`field type ${f.type} not established`);
    if (f.options?.global) throw new NativeWriteError('global fields are stored at [table].8, not established');
    if (e.ref.fid >= 128) throw new NativeWriteError('field ids >= 128 use wide keys (not established)');
    if (opts.refuseRepeatingFields && ((f.options?.repetitions ?? 1) !== 1 || e.ref.rep !== 1)) {
      throw new NativeWriteError(`repeating field "${f.name}" not supported`);
    }
    if (e.ref.rep > (f.options?.repetitions ?? 1)) throw new NativeWriteError(`field "${f.name}" has no repetition ${e.ref.rep}`);
    const kinds = indexKinds(buf, u.tableId, f.id);
    if (opts.requireDeclaredIndexes) {
      if (f.options?.index?.value && !kinds.value) throw new NativeWriteError(`declared value index absent in file for "${f.name}"`);
      if (f.options?.index?.word && !kinds.word) throw new NativeWriteError(`declared word index absent in file for "${f.name}"`);
    }
    if ((f.options?.repetitions ?? 1) !== 1 && (kinds.value || kinds.word)) throw new NativeWriteError('indexed repeating field (not established)');
    const at = span.children.findIndex((c) => c.ref.fid === e.ref.fid && c.ref.rep === e.ref.rep);
    if (at >= 0 && span.children[at].kind === 'node') throw new NativeWriteError(`field "${f.name}" is stored as a child node (long, multi-line or non-Latin-1 value; not established)`);
    const before = old.values.get(f.id)?.[e.ref.rep - 1];
    const beforeText = before === undefined || before === '' ? null : before;
    if (e.text !== null) {
      const kv = encodeFieldKv(e.ref, storedBytes(f.type, e.text));
      if (at >= 0) span.children[at] = { ...span.children[at], raw: kv };
      else {
        let pos = span.children.findIndex((c) => refOrder(c.ref, e.ref) > 0);
        if (pos < 0) pos = span.children.length;
        span.children.splice(pos, 0, { ref: e.ref, kind: 'kv', prefix: Buffer.alloc(0), raw: kv });
      }
    } else if (at >= 0) span.children.splice(at, 1);
    if (kinds.value || kinds.word) {
      if ((beforeText && /[\r\n]/.test(beforeText)) || (e.text && /[\r\n]/.test(e.text))) throw new NativeWriteError(`indexed field "${f.name}" holds multi-line text (index rule not established)`);
      changes.push(...keyChanges(kinds, f.type as IndexedType, f.id, beforeText, e.text));
    }
  }
  // key 252
  const mi = span.children.findIndex((c) => c.ref.fid === RECORD_MOD_KEY && c.ref.rep === 1);
  let modCount: RecordUpdateReport['modCount'];
  let modCountBefore: number | null;
  let modCountAfter: number;
  let modCountRule: 'incremented' | 'inserted-0101';
  if (mi >= 0) {
    const c = span.children[mi];
    if (c.kind !== 'kv' || c.raw[0] & 0x08) throw new NativeWriteError('key 252 shape not established');
    const beforeVal = decodeKvData(c.raw);
    modCountBefore = decodeSerialKey(beforeVal);
    modCountAfter = modCountBefore + 1;
    modCountRule = 'incremented';
    const after = incrementModCount(beforeVal);
    span.children[mi] = { ...c, raw: encodeKv(RECORD_MOD_KEY, after) };
    modCount = { before: Buffer.from(beforeVal).toString('hex'), after: after.toString('hex') };
  } else {
    if (span.children.some((c) => c.ref.fid > RECORD_MOD_KEY)) throw new NativeWriteError('record has keys above 252 (insert position not established)');
    modCountBefore = null;
    modCountAfter = 1;
    modCountRule = 'inserted-0101';
    span.children.push({ ref: { fid: RECORD_MOD_KEY, rep: 1 }, kind: 'kv', prefix: Buffer.alloc(0), raw: encodeKv(RECORD_MOD_KEY, FIRST_MOD_COUNT) });
    modCount = { after: Buffer.from(FIRST_MOD_COUNT).toString('hex') };
  }
  if (!span.children.some((c) => c.ref.fid !== RECORD_MOD_KEY)) throw new NativeWriteError('record would hold no values (not established)');
  return { span, changes, modCount, modCountBefore, modCountAfter, modCountRule };
}

/**
 * Read-only preflight of all record, encoding, key-252 and index shapes for an update (R6-A).
 * Does not mutate `source`.
 */
export function preflightUpdateCore(source: Buffer, u: RecordUpdate, opts: CoreUpdateOptions): UpdatePreflightSummary {
  assertPlainFmp12(source);
  fileSeq(source);
  maxBlockSeq(source);
  const prepared = prepareUpdatePlan(source, u, opts);
  encodeRecordSpan(prepared.span);
  for (const c of prepared.changes) {
    planValueIndexUpdate(source, u.tableId, c.fieldId, u.recordId, c.oldKey, c.newKey, c.kind);
  }
  return {
    keyChanges: prepared.changes,
    modCountBefore: prepared.modCountBefore,
    modCountAfter: prepared.modCountAfter,
    modCountRule: prepared.modCountRule,
  };
}

/**
 * Reusable low-level record-update core (server-internal; publication gate CLOSED).
 * Consumes pre-computed effects on an owned private buffer without touching WriteGate or caller-supplied bypasses.
 */
export function applyUpdateCore(ownedBuf: Buffer, u: RecordUpdate, opts: CoreUpdateOptions): CoreUpdateResult {
  assertPlainFmp12(ownedBuf);
  let buf = ownedBuf;
  const prepared = prepareUpdatePlan(buf, u, opts);
  const dirty = new Set<number>();
  const newBlocks: number[] = [];
  const notes: string[] = [];
  const r = applyEdits(buf, [{ block: prepared.span.block, from: prepared.span.start, to: prepared.span.end, bytes: encodeRecordSpan(prepared.span) }], opts.allowSplit);
  buf = r.file; r.dirty.forEach((d) => dirty.add(d)); newBlocks.push(...r.newBlocks); notes.push(...r.notes);
  const k = applyKeyChanges(buf, u.tableId, u.recordId, prepared.changes, opts.allowSplit, dirty, newBlocks, notes);
  buf = k.buf;
  const seq = stampCommit(buf, dirty);
  return {
    candidate: buf,
    dirtyBlocks: [...dirty].sort((a, b) => a - b),
    newBlocks,
    modCount: prepared.modCount,
    keyChanges: prepared.changes.map((c) => ({ fieldId: c.fieldId, kind: c.kind, oldKey: c.oldKey?.toString('hex') ?? '', newKey: c.newKey?.toString('hex') ?? '' })),
    notes: [...notes, ...k.plans.flatMap((p) => p.notes)],
    fileSeq: seq,
  };
}

/**
 * P5g research update of one record: any number of stored values (set, change or empty), key 252 incremented or
 * inserted as 0101 (observed FMS 21: every committed PATCH, incl. a same-value one), value- and word-index
 * maintenance for every changed indexed field. Returns a new candidate buffer; the input is not modified.
 */
export function updateRecord(source: Buffer, u: RecordUpdate, gate: WriteGate): RecordUpdateReport {
  if (gate?.researchCandidate !== true) throw new NativeWriteError('native write gate is closed: research candidates only (contract §0)');
  assertPlainFmp12(source);
  const buf = Buffer.from(source);
  const db = new FmpDatabase(bufferSource(buf));
  const table = db.schema.tables.find((t) => t.id === u.tableId);
  if (!table) throw new NativeWriteError(`no table ${u.tableId}`);
  const deps = checkTableForWrite(table as any, gate, 'update');
  const res = applyUpdateCore(buf, u, {
    allowSplit: gate.allowSplit === true,
    allowedCalculatedFieldIds: gate.dependents === 'caller-supplied' ? 'all' : new Set(),
  });
  return {
    case: 'P5g-update',
    ...res,
    dependents: deps,
  };
}

/** Data bytes of a raw (non-wide) kv chunk. */
function decodeKvData(raw: Buffer): Buffer {
  const op = raw[0] & 0x3f;
  const fixed: Record<number, number> = { 1: 1, 2: 2, 3: 4, 4: 6, 5: 8 };
  if (fixed[op]) return raw.subarray(2, 2 + fixed[op]);
  if (op === 6) return raw.subarray(3, 3 + raw[2]);
  throw new NativeWriteError('kv opcode not established');
}

export interface RecordInsert { tableId: number; values: Record<string, string> }
export interface InsertReport {
  case: 'W5-insert';
  recordId: number;
  dirtyBlocks: number[];
  serial: { before: string; after: string };
  masterList: string;
  indexes: IndexPlan[];
  newBlocks: number[];
  splitNotes: string[];
  candidate: Buffer;
  fileSeq: number;
}

/**
 * Prepares the record-node, serial k0, master-list [table].13, and index key changes for a single-record
 * insert without mutating `file`. Used by both `preflightInsertCore` and `applyInsertCore`.
 */
function prepareInsertPlan(file: Buffer, ins: RecordInsert, opts: CoreInsertOptions) {
  const db = new FmpDatabase(bufferSource(file));
  const table = db.schema.tables.find((t) => t.id === ins.tableId);
  if (!table) throw new NativeWriteError(`no table ${ins.tableId}`);
  const vals = Object.entries(ins.values).map(([k, v]) => [Number(k), v] as [number, string]).filter(([, v]) => v !== '' && v !== null).sort((a, b) => a[0] - b[0]);
  if (!vals.length) throw new NativeWriteError('an empty record is not established');
  const body: Buffer[] = [];
  for (const [fid, text] of vals) {
    const f = table.fields.find((x) => x.id === fid);
    if (!f || f.kind === 'summary' || (f.kind === 'calculation' && (f.options?.unstored || !isCalcFieldAllowed(f.id, opts.allowedCalculatedFieldIds))) || !STORED_TYPES.has(f.type) || f.options?.global || (f.options?.repetitions ?? 1) !== 1 || fid >= 128) throw new NativeWriteError(`field ${fid} outside the insert profile`);
    body.push(encodeKv(fid, storedBytes(f.type, text)));
  }
  // Index key changes for every indexed field: the value index gets the value's key or the empty key 01 (observed d06).
  const changes: KeyChange[] = [];
  for (const f of table.fields) {
    if (f.kind === 'summary' || (f.kind === 'calculation' && f.options?.unstored) || f.options?.global) continue;
    const kinds = indexKinds(file, ins.tableId, f.id);
    if (opts.requireDeclaredIndexes) {
      if (f.options?.index?.value && !kinds.value) throw new NativeWriteError(`declared value index absent in file for "${f.name}"`);
      if (f.options?.index?.word && !kinds.word) throw new NativeWriteError(`declared word index absent in file for "${f.name}"`);
    }
    if (!kinds.value && !kinds.word) continue;
    if ((f.options?.repetitions ?? 1) !== 1) throw new NativeWriteError(`indexed repeating field "${f.name}" (not established)`);
    if (!STORED_TYPES.has(f.type)) throw new NativeWriteError(`indexed field type ${f.type} not established`);
    const v = ins.values[String(f.id)];
    if (v && /[\r\n]/.test(v)) throw new NativeWriteError(`indexed field "${f.name}" holds multi-line text (index rule not established)`);
    changes.push(...keyChanges(kinds, f.type as IndexedType, f.id, undefined, v === undefined || v === '' ? null : v));
  }

  const tableSeg = encodePathIntFor(ins.tableId);
  const edits: { block: number; from: number; to: number; bytes: Buffer }[] = [];
  // Serial at [table] key 0.
  const ser = chunksAt(file, [tableSeg]).filter((c) => c.chunk.type === 'kv' && !c.chunk.wide && c.chunk.key === 0);
  let rid: number;
  let tableSerialBefore: number | null;
  let serBefore: Buffer;
  let serAfter: Buffer;
  let mwords: Buffer;
  if (ser.length === 0) {
    // First record into an empty table (observed d01, d09, p01): create [table] kv 0 = 0101, [table].5.1 and [table].13 data 01.
    if ([...db.rawRecords(ins.tableId)].length || anyChunkUnder(db, [ins.tableId, 5]) || anyChunkUnder(db, [ins.tableId, 13])) {
      throw new NativeWriteError('table serial [table] key 0 missing on a non-empty table');
    }
    rid = 1;
    tableSerialBefore = null;
    serBefore = Buffer.alloc(0);
    serAfter = encodeSerialKey(1);
    mwords = Buffer.of(0x01);
    const tKey = Buffer.from(tableSeg);
    let startEdit: { block: number; at: number } | undefined;
    let endEdit: { block: number; at: number } | undefined;
    for (const block of leafChain(file)) {
      const its = streamItems(payload(file, block));
      for (let i = 0; i < its.length; i++) {
        const it = its[i];
        if (it.type === 'push' && it.depth === 0 && it.key!.equals(tKey)) {
          if (!startEdit) {
            if (i + 1 >= its.length) throw new NativeWriteError('empty table push has no child in its leaf');
            startEdit = { block, at: its[i + 1].start };
          }
          // check whether the table closes in this leaf; refuse if any section > 3 already exists
          for (let j = i + 1; j < its.length; j++) {
            if (its[j].type === 'push' && its[j].depth === 1 && its[j].key!.length === 1 && its[j].key![0] > 3) {
              throw new NativeWriteError(`empty table already has section ${its[j].key![0]} (insert order not established)`);
            }
            if (its[j].type === 'pop' && its[j].depth === 0) {
              if (its[j].op === -1) throw new NativeWriteError('empty table closes with a combined pop (not established)');
              endEdit = { block, at: its[j].start };
              break;
            }
          }
        }
      }
    }
    if (!startEdit || !endEdit) throw new NativeWriteError('could not locate empty table boundaries');
    edits.push({ block: startEdit.block, from: startEdit.at, to: startEdit.at, bytes: encodeKv(0, serAfter) });
    const recAndMl = Buffer.concat([
      Buffer.of(0x20, 0x05, 0x80, 0x20, 0x01, 0x80),
      ...body,
      Buffer.of(0x40, 0x40, 0x20, 0x0d, 0x80, 0x00, 0x01, 0x40),
    ]);
    edits.push({ block: endEdit.block, from: endEdit.at, to: endEdit.at, bytes: recAndMl });
  } else {
    if (ser.length !== 1) throw new NativeWriteError('duplicate table serial [table] key 0');
    const sp = payload(file, ser[0].block);
    serBefore = Buffer.from(sp.subarray(ser[0].dataStart, ser[0].end));
    tableSerialBefore = decodeSerialKey(serBefore);
    rid = tableSerialBefore + 1;
    serAfter = encodeSerialKey(rid);
    if (serAfter.length === serBefore.length) edits.push({ block: ser[0].block, from: ser[0].dataStart, to: ser[0].end, bytes: serAfter });
    else {
      const ss = opcodeStart(sp, ser[0]);
      edits.push({ block: ser[0].block, from: ss, to: ser[0].end, bytes: encodeKv(0, serAfter, (sp[ss] & 0xc0) === 0xc0) });
    }
    // Master record list [table].13: either one kv bitmap or (after a first insert) a single-rid data chunk.
    const ml = chunksAt(file, [tableSeg, Uint8Array.of(13)]);
    if (ml.length !== 1) throw new NativeWriteError('master record list shape not established (expected one chunk)');
    if (ml[0].chunk.type === 'data') {
      const d = ml[0].chunk.data;
      const prevRid = d.length === 1 ? d[0] : d.length === 2 ? 0x80 + ((d[0] & 0x3f) << 8) + d[1] : 0x4080 + ((d[0] & 0x1f) << 16) + (d[1] << 8) + d[2];
      const need = (Math.floor(Math.max(prevRid, rid) / 32) + 1) * 4;
      if (need > 255) throw new NativeWriteError('master-list extension beyond one inline kv (segment form not established)');
      mwords = Buffer.alloc(need);
      for (const r of [prevRid, rid]) {
        const w = Math.floor(r / 32);
        mwords.writeUInt32BE((mwords.readUInt32BE(w * 4) | (1 << (r % 32))) >>> 0, w * 4);
      }
      const mp = payload(file, ml[0].block);
      const ms = opcodeStart(mp, ml[0]);
      edits.push({ block: ml[0].block, from: ms, to: ml[0].end, bytes: encodeKv(0, mwords, (mp[ms] & 0xc0) === 0xc0) });
    } else if (ml[0].chunk.type === 'kv' && !ml[0].chunk.wide) {
      const base = ml[0].chunk.key;
      const words = Buffer.from(payload(file, ml[0].block).subarray(ml[0].dataStart, ml[0].end));
      const bit = rid - base;
      if (bit < 0) throw new NativeWriteError('new record id below the master-list base');
      mwords = words;
      if (bit >= words.length * 8) {
        // extend with zero words (observed: master lists are whole 32-bit words from the base; FileMaker's rebuild is the referee)
        const need = (Math.floor(bit / 32) + 1) * 4;
        if (need > 255) throw new NativeWriteError('master-list extension beyond one inline kv (segment form not established)');
        mwords = Buffer.concat([words, Buffer.alloc(need - words.length)]);
      }
      const w = Math.floor(bit / 32);
      if ((mwords.readUInt32BE(w * 4) >>> (bit % 32)) & 1) throw new NativeWriteError('new record id already present in the master list');
      mwords.writeUInt32BE((mwords.readUInt32BE(w * 4) | (1 << (bit % 32))) >>> 0, w * 4);
      if (mwords.length === words.length) edits.push({ block: ml[0].block, from: ml[0].dataStart, to: ml[0].end, bytes: mwords });
      else {
        const mp = payload(file, ml[0].block);
        const ms = opcodeStart(mp, ml[0]);
        edits.push({ block: ml[0].block, from: ms, to: ml[0].end, bytes: encodeKv(base, mwords, (mp[ms] & 0xc0) === 0xc0) });
      }
    } else throw new NativeWriteError('master record list shape not established (expected one kv bitmap or data rid)');
    // Record node after the last existing record (observed d06/d08: appended after the table's last record, no key 252).
    let lastRid = 0;
    for (const r of db.rawRecords(ins.tableId)) lastRid = Math.max(lastRid, r.id);
    if (!lastRid || lastRid >= rid) throw new NativeWriteError('serial is not above the last record id');
    const last = locateRecord(file, ins.tableId, lastRid);
    const ridSeg = encodePathIntFor(rid);
    const pushOp = ridSeg.length === 1 ? 0x20 : ridSeg.length === 2 ? 0x28 : 0x30;
    const node = Buffer.concat([Buffer.of(pushOp), ridSeg, Buffer.of(0x80), ...body, Buffer.of(0x40)]);
    edits.push({ block: last.block, from: last.end, to: last.end, bytes: node });
  }
  return { rid, tableSerialBefore, serBefore, serAfter, mwords, edits, changes };
}

/**
 * Locates [tableId, 3, 5, fieldId] key 12 on the current `file` bytes (never reusing stale offsets across prior edits)
 * and builds a width-aware inline KV replacement edit preserving combined-pop flags.
 */
function locateFieldSerialK12(
  file: Buffer,
  tableId: number,
  fieldId: number,
  expectedOldBytes: Buffer,
  newBytes: Buffer,
): { block: number; from: number; to: number; bytes: Buffer } {
  if (!Number.isInteger(fieldId) || fieldId <= 0 || fieldId >= 128) {
    throw new NativeWriteError(`field serial k12 fieldId ${fieldId} outside bounded inline form`);
  }
  if (expectedOldBytes.length === 0 || expectedOldBytes.length > MAX_INLINE_VALUE) {
    throw new NativeWriteError('field serial k12 old value outside inline bounds');
  }
  if (newBytes.length === 0 || newBytes.length > MAX_INLINE_VALUE) {
    throw new NativeWriteError('field serial k12 new value outside inline bounds');
  }
  const db = new FmpDatabase(bufferSource(file));
  if (anyChunkUnder(db, [tableId, 3, 5, fieldId, 12])) {
    throw new NativeWriteError(`field serial k12 at [${tableId},3,5,${fieldId}] has child node (not established)`);
  }
  const path = [encodePathIntFor(tableId), Uint8Array.of(3), Uint8Array.of(5), encodePathIntFor(fieldId)];
  const here = chunksAt(file, path);
  if (here.some((c) => c.chunk.type === 'segment' && c.chunk.index === 12)) {
    throw new NativeWriteError(`field serial k12 at [${tableId},3,5,${fieldId}] uses segment form (not established)`);
  }
  if (here.some((c) => c.chunk.type === 'kv' && c.chunk.wide && c.chunk.key === 12)) {
    throw new NativeWriteError(`field serial k12 at [${tableId},3,5,${fieldId}] uses wide key (not established)`);
  }
  const matches = here.filter((c) => c.chunk.type === 'kv' && !c.chunk.wide && c.chunk.key === 12);
  if (matches.length !== 1) {
    throw new NativeWriteError(`field serial k12 at [${tableId},3,5,${fieldId}] missing or duplicated (${matches.length})`);
  }
  const loc = matches[0];
  const p = payload(file, loc.block);
  const cur = Buffer.from(p.subarray(loc.dataStart, loc.end));
  if (!cur.equals(expectedOldBytes)) {
    throw new NativeWriteError(`field serial k12 at [${tableId},3,5,${fieldId}] bytes do not match planned source`);
  }
  if (newBytes.length === expectedOldBytes.length) {
    return { block: loc.block, from: loc.dataStart, to: loc.end, bytes: Buffer.from(newBytes) };
  }
  const s = opcodeStart(p, loc);
  const pops = (p[s] & 0xc0) === 0xc0;
  return { block: loc.block, from: s, to: loc.end, bytes: encodeKv(12, newBytes, pops) };
}

/**
 * Read-only preflight of all record, serial k0, master-list, encoding, index, and optional field-serial k12
 * shapes for an insert (R6-A/R6-B). Does not mutate `source`.
 */
export function preflightInsertCore(source: Buffer, ins: RecordInsert, opts: CoreInsertOptions): InsertPreflightSummary {
  assertPlainFmp12(source);
  fileSeq(source);
  maxBlockSeq(source);
  const prepared = prepareInsertPlan(source, ins, opts);
  for (const c of prepared.changes) {
    planValueIndexUpdate(source, ins.tableId, c.fieldId, prepared.rid, c.oldKey, c.newKey, c.kind);
  }
  if (opts.fieldSerialUpdates && opts.fieldSerialUpdates.length > 0) {
    const seen = new Set<number>();
    for (const su of opts.fieldSerialUpdates) {
      if (seen.has(su.fieldId)) throw new NativeWriteError(`duplicate field serial k12 update for field ${su.fieldId}`);
      seen.add(su.fieldId);
      locateFieldSerialK12(source, ins.tableId, su.fieldId, su.oldBytes, su.newBytes);
    }
  }
  return {
    nextRecordId: prepared.rid,
    tableSerialBefore: prepared.tableSerialBefore,
    tableSerialAfter: prepared.rid,
    keyChanges: prepared.changes,
  };
}

/**
 * Reusable low-level record-insert core (server-internal; publication gate CLOSED).
 * Operates only on `ownedBuf` (caller supplies an owned private copy); never touches WriteGate or caller-supplied bypasses.
 */
export function applyInsertCore(ownedBuf: Buffer, ins: RecordInsert, opts: CoreInsertOptions): CoreInsertResult {
  assertPlainFmp12(ownedBuf);
  const prepared = prepareInsertPlan(ownedBuf, ins, opts);
  const dirty = new Set<number>();
  const newBlocks: number[] = [];
  const notes: string[] = [];
  const applied = applyEdits(ownedBuf, prepared.edits, opts.allowSplit);
  let buf = applied.file;
  applied.dirty.forEach((d) => dirty.add(d)); newBlocks.push(...applied.newBlocks); notes.push(...applied.notes);
  const k = applyKeyChanges(buf, ins.tableId, prepared.rid, prepared.changes, opts.allowSplit, dirty, newBlocks, notes);
  buf = k.buf;
  // Re-locate each field-serial k12 chunk fresh on current `buf` after record/index edits (never reuse pre-edit offsets).
  if (opts.fieldSerialUpdates && opts.fieldSerialUpdates.length > 0) {
    const seen = new Set<number>();
    for (const su of opts.fieldSerialUpdates) {
      if (seen.has(su.fieldId)) throw new NativeWriteError(`duplicate field serial k12 update for field ${su.fieldId}`);
      seen.add(su.fieldId);
      const edit = locateFieldSerialK12(buf, ins.tableId, su.fieldId, su.oldBytes, su.newBytes);
      const sr = applyEdits(buf, [edit], opts.allowSplit);
      buf = sr.file;
      sr.dirty.forEach((d) => dirty.add(d));
      newBlocks.push(...sr.newBlocks);
      notes.push(...sr.notes);
    }
  }
  const seq = stampCommit(buf, dirty);
  return {
    recordId: prepared.rid,
    dirtyBlocks: [...dirty].sort((a, b) => a - b),
    newBlocks,
    splitNotes: notes,
    candidate: buf,
    serial: { before: prepared.serBefore.toString('hex'), after: prepared.serAfter.toString('hex') },
    masterList: prepared.mwords.toString('hex'),
    indexes: k.plans,
    fileSeq: seq,
  };
}

/**
 * W5 research insert: new record id from the table serial ([table] key 0, GenerateSerialKey), bit in the
 * master record list ([table].13), record node [table].5.[rid] appended after the last record in its leaf,
 * value-index entries for indexed fields. A new record gets no key 252 (observed: Flicks records whose
 * creation and modification timestamps are equal carry none). Refuses anything outside that profile.
 */
export function insertRecord(file: Buffer, ins: RecordInsert, gate: WriteGate): InsertReport {
  if (gate?.researchCandidate !== true) throw new NativeWriteError('native write gate is closed: research candidates only (contract §0)');
  assertPlainFmp12(file);
  const db = new FmpDatabase(bufferSource(file));
  const table = db.schema.tables.find((t) => t.id === ins.tableId);
  if (!table) throw new NativeWriteError(`no table ${ins.tableId}`);
  checkTableForWrite(table as any, gate, 'insert');
  const res = applyInsertCore(file, ins, {
    allowSplit: gate.allowSplit === true,
    allowedCalculatedFieldIds: gate.dependents === 'caller-supplied' ? 'all' : new Set(),
  });
  if (res.candidate !== file && res.candidate.length === file.length) res.candidate.copy(file);
  return { case: 'W5-insert', ...res };
}

export interface DeleteReport { case: 'W6-delete'; recordId: number; dirtyBlocks: number[]; masterList: string; indexes: IndexPlan[]; fileSeq: number }

export interface DeleteTarget {
  readonly tableId: number;
  readonly recordId: number;
  readonly recordModId: number;
}

export interface DeletePreflightSummary {
  tableId: number;
  recordId: number;
  recordModId: number;
  keyChanges: KeyChange[];
}

const MAX_DELETE_PATH_INT = 0x4080 + (1 << 21);

interface PreparedDeletePlan {
  edits: { block: number; from: number; to: number; bytes: Buffer }[];
  words: Buffer;
  changes: KeyChange[];
  spanBlocks?: { readonly leftBlock: number; readonly rightBlock: number };
}

function validateDeleteBuffer(buf: Buffer): void {
  if (!Buffer.isBuffer(buf) || utilTypes.isProxy(buf)) {
    throw new NativeWriteError('invalid delete buffer');
  }
  if (encryptionInfo(buf).encrypted) {
    throw new NativeWriteError('Encryption at Rest files are not writable (R8 not established)');
  }
}

function validateDeleteTarget(expected: DeleteTarget): void {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected) || utilTypes.isProxy(expected)) {
    throw new NativeWriteError('invalid delete target');
  }
  const proto = Object.getPrototypeOf(expected);
  if (proto !== Object.prototype && proto !== null) {
    throw new NativeWriteError('invalid delete target');
  }
  const keys = Reflect.ownKeys(expected);
  for (const key of keys) {
    if (key === 'researchCandidate' || key === 'dependents' || key === 'callerSupplied') {
      throw new NativeWriteError('research or caller-supplied flags are not accepted by delete core');
    }
  }
  if (keys.length !== 3) {
    throw new NativeWriteError('invalid delete target');
  }
  for (const key of keys) {
    if (key !== 'tableId' && key !== 'recordId' && key !== 'recordModId') {
      throw new NativeWriteError('invalid delete target');
    }
  }
  const tableIdDesc = Object.getOwnPropertyDescriptor(expected, 'tableId');
  const recordIdDesc = Object.getOwnPropertyDescriptor(expected, 'recordId');
  const recordModIdDesc = Object.getOwnPropertyDescriptor(expected, 'recordModId');
  if (
    !tableIdDesc ||
    !recordIdDesc ||
    !recordModIdDesc ||
    !('value' in tableIdDesc) ||
    'get' in tableIdDesc ||
    'set' in tableIdDesc ||
    !('value' in recordIdDesc) ||
    'get' in recordIdDesc ||
    'set' in recordIdDesc ||
    !('value' in recordModIdDesc) ||
    'get' in recordModIdDesc ||
    'set' in recordModIdDesc
  ) {
    throw new NativeWriteError('invalid delete target');
  }
  const tableId = tableIdDesc.value;
  const recordId = recordIdDesc.value;
  const recordModId = recordModIdDesc.value;
  if (typeof tableId !== 'number' || !Number.isSafeInteger(tableId) || tableId <= 0 || tableId >= MAX_DELETE_PATH_INT) {
    throw new NativeWriteError('invalid delete tableId');
  }
  if (typeof recordId !== 'number' || !Number.isSafeInteger(recordId) || recordId <= 0 || recordId >= MAX_DELETE_PATH_INT) {
    throw new NativeWriteError('invalid delete recordId');
  }
  if (typeof recordModId !== 'number' || !Number.isSafeInteger(recordModId) || recordModId < 0) {
    throw new NativeWriteError('invalid delete recordModId');
  }
}

function countRecordNodes(file: Buffer, tableId: number, rid: number): number {
  const prefix = [Buffer.from(encodePathIntFor(tableId)), Buffer.of(5)];
  const ridSeg = Buffer.from(encodePathIntFor(rid));
  let count = 0;
  for (const block of leafChain(file)) {
    const its = streamItems(payload(file, block));
    const stack: Buffer[] = [];
    for (let i = 0; i < its.length; i++) {
      const it = its[i];
      if (it.type === 'pop') { stack.pop(); continue; }
      if (it.type !== 'push') continue;
      if (stack.length === 2 && stack.every((s, j) => s.equals(prefix[j])) && it.key!.equals(ridSeg)) count++;
      stack.push(it.key!);
    }
  }
  return count;
}

function prepareDeletePlan(
  file: Buffer,
  tableId: number,
  rid: number,
  strict?: { expectedModId: number },
): PreparedDeletePlan {
  const db = new FmpDatabase(bufferSource(file));
  const table = db.schema.tables.find((t) => t.id === tableId);
  if (!table) throw new NativeWriteError(`no table ${tableId}`);
  for (const f of table.fields) if (f.type === 'container') throw new NativeWriteError('container tables not established');

  const matches: RawRecord[] = [];
  let totalRecords = 0;
  for (const r of db.rawRecords(tableId)) {
    totalRecords++;
    if (r.id === rid) matches.push(r);
  }
  if (!matches.length) throw new NativeWriteError(`record ${rid} not found`);
  if (strict && matches.length !== 1) throw new NativeWriteError(`duplicate record ${rid}`);
  if (strict && totalRecords <= 1) throw new NativeWriteError('deleting the last record (empty master list shape not established)');
  const rec = matches[0];

  const tableSeg = encodePathIntFor(tableId);
  let edits: { block: number; from: number; to: number; bytes: Buffer }[];
  let spanBlocks: { readonly leftBlock: number; readonly rightBlock: number } | undefined;

  if (strict) {
    const nodeCount = countRecordNodes(file, tableId, rid);
    if (nodeCount === 1) {
      const span = locateRecord(file, tableId, rid);
      const p = payload(file, span.block);
      if (span.start === firstContentOffset(p)) throw new NativeWriteError('record starts its leaf (separator change not established)');

      const modChunks = span.children.filter((c) => c.ref.fid === RECORD_MOD_KEY);
      if (modChunks.length > 1) throw new NativeWriteError('duplicate record modification count key 252');
      let actualModId: number;
      if (modChunks.length === 0) {
        if (rec.meta !== undefined) throw new NativeWriteError('record modification count key 252 mismatch');
        actualModId = 0;
      } else {
        const mc = modChunks[0];
        if (mc.kind !== 'kv' || mc.ref.rep !== 1 || (mc.raw[0] & 0x08) !== 0) {
          throw new NativeWriteError('key 252 shape not established');
        }
        const rawMeta = decodeKvData(mc.raw);
        if (rec.meta === undefined || !Buffer.from(rec.meta).equals(rawMeta)) {
          throw new NativeWriteError('record modification count key 252 mismatch');
        }
        actualModId = decodeSerialKey(rawMeta);
      }
      if (actualModId !== strict.expectedModId) {
        throw new NativeWriteError(`record ${rid} modId ${actualModId} does not match expected ${strict.expectedModId}`);
      }
      edits = [{ block: span.block, from: span.start, to: span.end, bytes: Buffer.alloc(0) }];
    } else if (nodeCount === 2) {
      const span = inspectDeleteSpan(file, tableId, rid, strict.expectedModId);
      if (!span.ok) {
        if (span.code === 'record-version-mismatch') {
          throw new NativeWriteError(`record ${rid} modId value does not match expected ${strict.expectedModId}`);
        }
        if (
          span.code === 'duplicate-meta-252' ||
          span.code === 'malformed-meta-252' ||
          span.code === 'meta-252-mismatch'
        ) {
          throw new NativeWriteError(`record modification count key 252 mismatch (${span.code})`);
        }
        throw new NativeWriteError(`record ${rid} spans more than one leaf (${span.code})`);
      }
      if (
        span.leftBlock === span.rightBlock ||
        span.leftFrom < 0 ||
        span.leftTo <= span.leftFrom ||
        span.rightFrom < 0 ||
        span.rightTo <= span.rightFrom
      ) {
        throw new NativeWriteError(`record ${rid} spans more than one leaf (invalid-span-cuts)`);
      }
      spanBlocks = { leftBlock: span.leftBlock, rightBlock: span.rightBlock };
      edits = [
        { block: span.leftBlock, from: span.leftFrom, to: span.leftTo, bytes: Buffer.alloc(0) },
        { block: span.rightBlock, from: span.rightFrom, to: span.rightTo, bytes: Buffer.alloc(0) },
      ];
    } else {
      throw new NativeWriteError(`record ${rid} does not have a single record node`);
    }

    const ser = chunksAt(file, [tableSeg]).filter((c) => c.chunk.type === 'kv' && !c.chunk.wide && c.chunk.key === 0);
    if (ser.length !== 1) throw new NativeWriteError('table serial [table] key 0 missing or duplicated');
    const tableSerial = decodeSerialKey(payload(file, ser[0].block).subarray(ser[0].dataStart, ser[0].end));
    if (tableSerial < rid) throw new NativeWriteError('table serial [table] key 0 below target record id');
  } else {
    const span = locateRecord(file, tableId, rid);
    const p = payload(file, span.block);
    if (span.start === firstContentOffset(p)) throw new NativeWriteError('record starts its leaf (separator change not established)');
    edits = [{ block: span.block, from: span.start, to: span.end, bytes: Buffer.alloc(0) }];
  }

  const ml = chunksAt(file, [tableSeg, Uint8Array.of(13)]);
  if (ml.length !== 1 || ml[0].chunk.type !== 'kv' || ml[0].chunk.wide) throw new NativeWriteError('master record list shape not established');
  if (spanBlocks && (ml[0].block === spanBlocks.leftBlock || ml[0].block === spanBlocks.rightBlock)) {
    throw new NativeWriteError('spanning record shares leaf with master list (not established)');
  }
  const words = Buffer.from(payload(file, ml[0].block).subarray(ml[0].dataStart, ml[0].end));
  if (strict && (words.length === 0 || words.length % 4 !== 0)) throw new NativeWriteError('master record list shape not established');
  const bit = rid - ml[0].chunk.key;
  if (bit < 0 || bit >= words.length * 8 || !((words.readUInt32BE(Math.floor(bit / 32) * 4) >>> (bit % 32)) & 1)) {
    throw new NativeWriteError('record id not in the master list');
  }
  const w = Math.floor(bit / 32);
  words.writeUInt32BE((words.readUInt32BE(w * 4) & ~(1 << (bit % 32))) >>> 0, w * 4);
  if (words.every((b) => b === 0)) throw new NativeWriteError('deleting the last record (empty master list shape not established)');
  edits.push({ block: ml[0].block, from: ml[0].dataStart, to: ml[0].end, bytes: words });

  const rawIndexFieldIds = new Set<number>();
  if (strict) {
    const kv16Counts = new Map<number, number>();
    const kv17Counts = new Map<number, number>();
    for (const { path, chunk } of db.file.chunks(undefined, [tableId, 1])) {
      if (path.length < 3) continue;
      const fid = pathInt(path[2]);
      if (fid === undefined || fid <= 0) throw new NativeWriteError('malformed table index field id');
      rawIndexFieldIds.add(fid);
      if (path.length === 3 && chunk.type === 'kv' && (chunk.key === 16 || chunk.key === 17)) {
        if (chunk.wide || chunk.data.length !== 16) throw new NativeWriteError(`malformed index counter kv ${chunk.key}`);
        const counts = chunk.key === 16 ? kv16Counts : kv17Counts;
        const next = (counts.get(fid) ?? 0) + 1;
        if (next > 1) throw new NativeWriteError(`duplicate index counter kv ${chunk.key} for field ${fid}`);
        counts.set(fid, next);
      }
    }
  }

  const checkedStoredFieldIds = new Set<number>();
  const tableHex = Buffer.from(tableSeg).toString('hex');
  const changes: KeyChange[] = [];
  for (const f of table.fields) {
    if (f.kind === 'summary' || (f.kind === 'calculation' && f.options?.unstored) || f.options?.global) continue;
    checkedStoredFieldIds.add(f.id);
    const kinds = indexKinds(file, tableId, f.id);
    let actualTargetKeys: Set<string> | undefined;
    if (strict) {
      if (f.options?.index?.value && !kinds.value) throw new NativeWriteError(`declared value index absent in file for "${f.name}"`);
      if (f.options?.index?.word && !kinds.word) throw new NativeWriteError(`declared word index absent in file for "${f.name}"`);
      const sem = semanticIndex(file, tableId, f.id);
      const fieldHex = Buffer.from(encodePathIntFor(f.id)).toString('hex');
      const otherP0 = `other.${tableHex}.01.${fieldHex}.00.`;
      const otherP1 = `other.${tableHex}.01.${fieldHex}.01.`;
      const otherK16 = `other.${tableHex}.01.${fieldHex}.kv16.`;
      const otherK17 = `other.${tableHex}.01.${fieldHex}.kv17.`;
      if (sem.has('kv16') !== kinds.value) throw new NativeWriteError(`value index counter mismatch for field ${f.id}`);
      if (sem.has('kv17') !== kinds.word) throw new NativeWriteError(`word index counter mismatch for field ${f.id}`);
      actualTargetKeys = new Set<string>();
      for (const [k, rids] of sem) {
        if (k === 'kv16' || k === 'kv17') continue;
        if (k.startsWith('other.')) {
          if (k.startsWith(otherP0) || k.startsWith(otherP1) || k.startsWith(otherK16) || k.startsWith(otherK17)) {
            throw new NativeWriteError(`malformed index chunk for field ${f.id}`);
          }
          continue;
        }
        if (k.startsWith('0.')) {
          if (!kinds.value) throw new NativeWriteError(`value index postings without kv 16 for field ${f.id}`);
        } else if (k.startsWith('1.')) {
          if (!kinds.word) throw new NativeWriteError(`word index postings without kv 17 for field ${f.id}`);
        } else {
          throw new NativeWriteError(`malformed index key for field ${f.id}`);
        }
        if (rids.includes(-1)) throw new NativeWriteError(`malformed index posting for field ${f.id}`);
        let hits = 0;
        for (const r of rids) if (r === rid) hits++;
        if (hits > 1) throw new NativeWriteError(`duplicate target record id in index posting for field ${f.id}`);
        if (hits === 1) actualTargetKeys.add(k);
      }
      if (!kinds.value && !kinds.word) {
        if (actualTargetKeys.size > 0) throw new NativeWriteError(`unexpected target membership in unindexed field ${f.id}`);
        continue;
      }
    } else if (!kinds.value && !kinds.word) {
      continue;
    }
    if ((f.options?.repetitions ?? 1) !== 1) throw new NativeWriteError(`indexed repeating field "${f.name}" (not established)`);
    if (!STORED_TYPES.has(f.type)) throw new NativeWriteError(`indexed field type ${f.type} not established`);
    const reps = rec.values.get(f.id);
    if (strict && reps && reps.length > 1) throw new NativeWriteError(`indexed repeating value on field "${f.name}" (not established)`);
    const v = reps?.[0];
    if (v && /[\r\n]/.test(v)) throw new NativeWriteError(`indexed field "${f.name}" holds multi-line text (index rule not established)`);
    const fieldChanges = keyChanges(kinds, f.type as IndexedType, f.id, v === undefined || v === '' ? null : v, undefined);
    if (strict && actualTargetKeys) {
      const expectedKeys = new Set<string>();
      for (const kc of fieldChanges) {
        if (!kc.oldKey || kc.newKey !== null) throw new NativeWriteError(`invalid delete key change for field ${f.id}`);
        const tag = `${kc.kind}.${kc.oldKey.toString('hex')}`;
        if (expectedKeys.has(tag)) throw new NativeWriteError(`duplicate delete key change for field ${f.id}`);
        expectedKeys.add(tag);
      }
      for (const k of expectedKeys) {
        if (!actualTargetKeys.has(k)) throw new NativeWriteError(`missing target membership ${k} in index for field ${f.id}`);
      }
      for (const k of actualTargetKeys) {
        if (!expectedKeys.has(k)) throw new NativeWriteError(`extra target membership ${k} in index for field ${f.id}`);
      }
    }
    changes.push(...fieldChanges);
  }

  if (strict) {
    for (const fid of rawIndexFieldIds) {
      if (checkedStoredFieldIds.has(fid)) continue;
      const sem = semanticIndex(file, tableId, fid);
      for (const [k, rids] of sem) {
        if ((k.startsWith('0.') || k.startsWith('1.')) && (rids.includes(rid) || rids.includes(-1))) {
          throw new NativeWriteError(`unexpected target membership in non-stored or unknown field ${fid} index`);
        }
      }
    }
  }

  return { edits, words, changes, ...(spanBlocks ? { spanBlocks } : {}) };
}

function executeDeletePlan(file: Buffer, tableId: number, rid: number, prepared: PreparedDeletePlan): DeleteReport {
  const dirty = new Set<number>();
  const r = applyEdits(file, prepared.edits, false);
  if (r.file !== file || r.newBlocks.length > 0) throw new NativeWriteError('delete unexpectedly grew the file');
  r.dirty.forEach((d) => dirty.add(d));
  const k = applyKeyChanges(r.file, tableId, rid, prepared.changes, false, dirty, [], []);
  if (k.buf !== file) throw new NativeWriteError('delete unexpectedly grew the file');
  const seq = stampCommit(file, dirty);
  return {
    case: 'W6-delete',
    recordId: rid,
    dirtyBlocks: [...dirty].sort((a, b) => a - b),
    masterList: prepared.words.toString('hex'),
    indexes: k.plans,
    fileSeq: seq,
  };
}

export function preflightDeleteCore(source: Buffer, expected: DeleteTarget): DeletePreflightSummary {
  validateDeleteBuffer(source);
  validateDeleteTarget(expected);
  assertPlainFmp12(source);
  fileSeq(source);
  maxBlockSeq(source);
  const prepared = prepareDeletePlan(source, expected.tableId, expected.recordId, { expectedModId: expected.recordModId });
  for (const c of prepared.changes) {
    const idxPlan = planValueIndexUpdate(source, expected.tableId, c.fieldId, expected.recordId, c.oldKey, c.newKey, c.kind);
    if (
      prepared.spanBlocks &&
      idxPlan.edits.some((e) => e.block === prepared.spanBlocks!.leftBlock || e.block === prepared.spanBlocks!.rightBlock)
    ) {
      throw new NativeWriteError('spanning record shares leaf with affected index (not established)');
    }
  }
  return {
    tableId: expected.tableId,
    recordId: expected.recordId,
    recordModId: expected.recordModId,
    keyChanges: prepared.changes,
  };
}

export function applyDeleteCore(ownedBuf: Buffer, expected: DeleteTarget): DeleteReport {
  validateDeleteBuffer(ownedBuf);
  validateDeleteTarget(expected);
  assertPlainFmp12(ownedBuf);
  fileSeq(ownedBuf);
  maxBlockSeq(ownedBuf);
  const prepared = prepareDeletePlan(ownedBuf, expected.tableId, expected.recordId, { expectedModId: expected.recordModId });
  for (const c of prepared.changes) {
    const idxPlan = planValueIndexUpdate(ownedBuf, expected.tableId, c.fieldId, expected.recordId, c.oldKey, c.newKey, c.kind);
    if (
      prepared.spanBlocks &&
      idxPlan.edits.some((e) => e.block === prepared.spanBlocks!.leftBlock || e.block === prepared.spanBlocks!.rightBlock)
    ) {
      throw new NativeWriteError('spanning record shares leaf with affected index (not established)');
    }
  }
  return executeDeletePlan(ownedBuf, expected.tableId, expected.recordId, prepared);
}

/**
 * W6 research delete: remove the record node [table].5.[rid], clear its master-list bit, remove its rid from every
 * value index; the record-id serial is left unchanged (static-RE: CommitTable delete branch removes the rid and the
 * node only; observed: serials above the largest surviving id, e.g. Charts 130 k0 = 25 with 22 records).
 */
export function deleteRecord(file: Buffer, tableId: number, rid: number, gate: WriteGate): DeleteReport {
  if (gate?.researchCandidate !== true) throw new NativeWriteError('native write gate is closed: research candidates only (contract §0)');
  assertPlainFmp12(file);
  const db = new FmpDatabase(bufferSource(file));
  const table = db.schema.tables.find((t) => t.id === tableId);
  if (!table) throw new NativeWriteError(`no table ${tableId}`);
  // Stored calculations are deleted with the record; their indexes are maintained below. Related/cascading deletes are R6.
  checkTableForWrite(table as any, gate, 'delete');
  const prepared = prepareDeletePlan(file, tableId, rid);
  return executeDeletePlan(file, tableId, rid, prepared);
}

/** Offset of the first value chunk in a leaf (after the leading path pushes). */
function firstContentOffset(p: Uint8Array): number {
  let i = 0;
  // leading pushes: 0x20 x, 0x28 xx, 0x30 xxx, 0x38 n ..., possibly separated by 0x80 no-ops
  for (;;) {
    while (p[i] === 0x80 || p[i] === 0x88) i++;
    const c = p[i];
    if (c === 0x20) i += 2; else if (c === 0x28) i += 3; else if (c === 0x30) i += 4; else if (c === 0x38) i += 2 + p[i + 1]; else return i;
  }
}

/** True when any chunk lives at or below the path of integers `prefix`. */
function anyChunkUnder(db: FmpDatabase, prefix: number[]): boolean {
  for (const _ of db.file.chunks(undefined, prefix)) return true;
  return false;
}

export type { Located };

/**
 * Candidate CLI: node src/native/record-write.ts <source.fmp12> <candidate.fmp12> <tableId> <recordId> <fieldId> <text>
 * Reads the closed source, applies the update to a private buffer, validates it against the source and writes a
 * new candidate file (never an existing path). Publication (P6) is not part of this prototype.
 */
if (import.meta.main && process.argv[2] === '--insert') {
  const [, src, out, t, json] = process.argv.slice(2);
  if (json === undefined) throw new Error('usage: record-write.ts --insert <source> <candidate> <tableId> <json {fieldId:text}>');
  if (existsSync(out)) throw new Error(`candidate ${out} already exists`);
  const before = readFileSync(src);
  const cand = Buffer.from(before);
  const report = insertRecord(cand, { tableId: +t, values: JSON.parse(json) }, { researchCandidate: true, allowSplit: process.argv.includes('--split') });
  const check = checkInsertCandidate(before, report.candidate, +t, report.recordId, JSON.parse(json));
  for (const p of checkTree(report.candidate)) { check.ok = false; check.problems.push(p); }
  const shown = { ...report, candidate: undefined };
  if (!check.ok) { console.log(JSON.stringify({ report: shown, check }, null, 1)); throw new Error('candidate failed structural validation; not written'); }
  writeFileSync(out, report.candidate, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ report: shown, check }, null, 1));
} else if (import.meta.main && process.argv[2] === '--delete') {
  const [, src, out, t, r] = process.argv.slice(2);
  if (r === undefined) throw new Error('usage: record-write.ts --delete <source> <candidate> <tableId> <recordId>');
  if (existsSync(out)) throw new Error(`candidate ${out} already exists`);
  const cand = Buffer.from(readFileSync(src));
  const report = deleteRecord(cand, +t, +r, { researchCandidate: true });
  writeFileSync(out, cand, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ report }, null, 1));
} else if (import.meta.main && process.argv[2] === '--split-update') {
  const [, src, out, t, r, f, text] = process.argv.slice(2);
  if (existsSync(out)) throw new Error(`candidate ${out} already exists`);
  const before = readFileSync(src);
  const u = { tableId: +t, recordId: +r, fieldId: +f, text };
  const report = updateScalar(Buffer.from(before), u, { researchCandidate: true, allowSplit: true });
  const cand = report.candidate!;
  const tree = checkTree(cand);
  const shown = { ...report, candidate: undefined };
  if (tree.length) { console.log(JSON.stringify({ report: shown, tree }, null, 1)); throw new Error('candidate failed tree validation; not written'); }
  writeFileSync(out, cand, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ report: shown, tree }, null, 1));
} else if (import.meta.main) {
  const [src, out, t, r, f, text] = process.argv.slice(2);
  if (text === undefined) throw new Error('usage: record-write.ts <source> <candidate> <tableId> <recordId> <fieldId> <text>');
  if (existsSync(out)) throw new Error(`candidate ${out} already exists`);
  const before = readFileSync(src);
  const cand = Buffer.from(before);
  const u = { tableId: +t, recordId: +r, fieldId: +f, text };
  const report = updateScalar(cand, u, { researchCandidate: true });
  const check = checkCandidate(before, cand, report.dirtyBlocks, u, report.index);
  if (!check.ok) {
    console.log(JSON.stringify({ report, check }, null, 1));
    throw new Error('candidate failed structural validation; not written');
  }
  writeFileSync(out, cand, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ update: u, report, check }, null, 1));
}
