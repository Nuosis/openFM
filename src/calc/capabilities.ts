// Which calculations the C1a client can evaluate, decided before any evaluation (CP2).
//
// A formula is admitted only when every part is on the allowlist below and every field reference resolves to one
// native occurrence/field with a supported value source and relationship path. Anything else is a typed refusal
// carried to the client as `unsupported`, never an empty or guessed value. The allowlist is the C1a closure from
// docs/client-compatibility.md §4 (related Sum) plus the operators and functions needed by the frozen hide and
// conditional formulas in the public files; it is deliberately small and extended only with declared semantics.
// C1b B2 adds exactly the B0 deterministic closure in public use (docs/client-c1b-compatibility.md §2): List (Flicks
// FOCUS 99), StDev (Charts Congress 31/32, under the evidenced precision contract in evaluate.ts), Get ( RecordNumber )
// and Get ( FoundCount ) (MOVIE_GLOBAL_RATING 24/25; evaluated only from explicit view state), and a computed
// repetition index on a saved global repeating field (LIBRARY_CODE 38-42, FOCUS::x_rep[index]).
// Refusal reasons are fixed codes: no formula text, names, literals or parser diagnostics (formula source is design
// data reserved for design inspection; review CP2-2).
import { NameTable, parse, type Node } from '../../vendor/fmp12-calc/src/parser.ts';
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';
import { pathBetween } from '../native/layouts.ts';

export const FUNCTIONS = new Set(['Sum', 'Count', 'If', 'Case', 'IsEmpty', 'Abs', 'Int', 'Length', 'Upper', 'Lower', 'Trim', 'List', 'StDev']);
/** Functions that read every related record and every repetition of a field argument. */
export const AGGREGATES = new Set(['Sum', 'Count', 'List', 'StDev']);
export const GET_PARAMS = new Set(['AccountPrivilegeSetName', 'WindowMode', 'RecordNumber', 'FoundCount']);
export const BINARY = new Set(['+', '-', '*', '&', '=', '≠', '<>', '<', '>', '≤', '<=', '≥', '>=', 'and', 'or', 'xor']);
export const UNARY = new Set(['-', 'not', '+']);

export interface FieldRef {
  occurrenceId: number;
  tableId: number;
  fieldId: number;
  /** Relationship path from the context occurrence; [] for the context itself or a global. */
  path: number[];
  global: boolean;
  repetition: number;
  /** The formula names a repetition explicitly (Field[n]); aggregates then use only that repetition. */
  explicitRepetition: boolean;
  /**
   * Computed repetition index (Field[expr]), admitted only for saved global repeating fields (B2). Evaluated in the
   * formula's own context; `repetition` is then unused. An index that is empty, not an integer or outside
   * 1..repetitions is a per-record refusal (FileMaker's behaviour for those is not evidenced).
   */
  repetitionIndex?: Node;
}

export interface Prepared {
  status: 'supported';
  ast: Node;
  /** field node -> resolved reference */
  refs: Map<Node, FieldRef>;
  dependencies: FieldRef[];
}
export type Preparation = Prepared | { status: 'unsupported'; reason: string };

const cache = new WeakMap<Snapshot, Map<string, Preparation>>();

function names(snapshot: Snapshot, contextOcc: number) {
  const cat = snapshot.catalog();
  const tables = new Map(cat.tables.map((t) => [t.id, t]));
  const ctx = cat.occurrences.find((o) => o.id === contextOcc);
  return new NameTable({
    fields: ctx ? tables.get(ctx.tableId)?.fields.map((f) => f.name) ?? [] : [],
    occurrences: cat.occurrences.filter((o) => o.local).map((o) => [o.name, tables.get(o.tableId)?.fields.map((f) => f.name) ?? []] as [string, string[]]),
  });
}

export interface PrepareOptions {
  /** Enable record-access policy calculation extras (Get(AccountName) and division '/'). */
  allowPolicyExtras?: boolean;
}

/** Parse and bind a formula in a context occurrence; cached per snapshot. */
export function prepare(snapshot: Snapshot, text: string, contextOcc: number, opts?: PrepareOptions): Preparation {
  let m = cache.get(snapshot);
  if (!m) cache.set(snapshot, (m = new Map()));
  const key = `${opts?.allowPolicyExtras ? 'P:' : 'C:'}${contextOcc}\u0000${text}`;
  const hit = m.get(key);
  if (hit) return hit;
  const result = bind(snapshot, text, contextOcc, opts?.allowPolicyExtras === true);
  m.set(key, result);
  return result;
}

function bind(snapshot: Snapshot, text: string, contextOcc: number, allowPolicyExtras: boolean): Preparation {
  if (/<(Field|Table|Function) Missing>/.test(text)) return { status: 'unsupported', reason: 'formula-references-deleted-object' };
  if (/⟨[^⟩]*⟩/.test(text)) return { status: 'unsupported', reason: 'formula-not-decoded' };
  let ast: Node;
  try {
    ast = parse(text, names(snapshot, contextOcc));
  } catch (e) {
    return { status: 'unsupported', reason: 'formula-parse-error' };
  }
  const cat = snapshot.catalog();
  const occByName = new Map<string, typeof cat.occurrences>();
  for (const o of cat.occurrences) occByName.set(o.name, [...(occByName.get(o.name) ?? []), o]);
  const rels = snapshot.presentation().relationships;
  const refs = new Map<Node, FieldRef>();
  const fail = (reason: string): Preparation => ({ status: 'unsupported', reason });
  const walk = (n: Node, inAggregate: boolean): Preparation | undefined => {
    switch (n.k) {
      case 'num': case 'str': return undefined;
      case 'var': return fail('unbound-name');
      case 'let': return fail('let-not-supported');
      case 'get':
        return GET_PARAMS.has(n.param) || (allowPolicyExtras && n.param === 'AccountName')
          ? undefined
          : fail('get-function-not-supported');
      case 'unary': return UNARY.has(n.op) ? walk(n.a, inAggregate) : fail('operator-not-supported');
      case 'bin':
        return BINARY.has(n.op) || (allowPolicyExtras && n.op === '/')
          ? walk(n.a, inAggregate) ?? walk(n.b, inAggregate)
          : fail('operator-not-supported');
      case 'call': {
        if (!FUNCTIONS.has(n.name)) return fail('function-not-supported');
        const agg = AGGREGATES.has(n.name);
        for (const a of n.args) { const r = walk(a, agg); if (r) return r; }
        return undefined;
      }
      case 'field': {
        const occ = n.occurrence === undefined ? cat.occurrences.find((o) => o.id === contextOcc) : (occByName.get(n.occurrence)?.length === 1 ? occByName.get(n.occurrence)![0] : undefined);
        if (!occ || !occ.local) return fail('field-occurrence-unresolved');
        const table = cat.tables.find((t) => t.id === occ.tableId);
        const matches = table?.fields.filter((f) => f.name === n.name) ?? [];
        if (matches.length !== 1) return fail('field-unresolved');
        const f = matches[0];
        if (f.type === 'container' || f.type === 'unknown') return fail('field-type-not-supported');
        if (f.kind === 'summary') return fail('summary-in-formula');
        let rep = 1;
        let repetitionIndex: Node | undefined;
        if (n.rep) {
          if (n.rep.k === 'num') {
            if (!Number.isInteger(n.rep.value) || n.rep.value < 1 || n.rep.value > f.repetitions) return fail('computed-repetition');
            rep = n.rep.value;
          } else {
            // Computed index: only on a saved global repeating field (public use: FOCUS::x_rep[index]).
            if (!f.global || f.repetitions < 2) return fail('computed-repetition');
            const r = walk(n.rep, false);
            if (r) return r;
            repetitionIndex = n.rep;
          }
        }
        let path: number[] = [];
        if (!f.global && occ.id !== contextOcc) {
          const p = pathBetween(contextOcc, occ.id, rels);
          if (!p.path || p.capability.status !== 'supported') return fail('relationship-path-not-supported');
          path = p.path;
        }
        void inAggregate;
        refs.set(n, { occurrenceId: occ.id, tableId: occ.tableId, fieldId: f.id, path, global: f.global, repetition: rep, explicitRepetition: !!n.rep, ...(repetitionIndex ? { repetitionIndex } : {}) });
        return undefined;
      }
    }
  };
  const r = walk(ast, false);
  if (r) return r;
  return { status: 'supported', ast, refs, dependencies: [...refs.values()] };
}
