// Design definitions for authorized inspection (C1b B4; docs/client-c1b-compatibility.md §4).
//
// Called by src/client-api/read-adapter.ts only after design admission (exact Full Access tuple with the file's own
// client extension); this module never decides access. It reads decoded native design data and returns definitions
// with dependencies, a decoding status and a provenance category. It never evaluates formulas, runs scripts or
// changes anything. Raw privilege data is never read here. Unknown ids answer 404.
import { NameTable, parse, type Node as Ast } from '../../vendor/fmp12-calc/src/parser.ts';
import type { Schema, Field } from '../../vendor/fmp12-reader/src/index.ts';
import type { PresentationAccess } from '../auth/presentation-policy.ts';
import type { RenderObject } from '../native/presentation-types.ts';
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';
import { notFound } from './errors.ts';
import type { ReadRequestContext } from './service.ts';

export type InspectKind = 'field' | 'calculation' | 'relationship' | 'script' | 'layout' | 'value-list';
export interface InspectRef { kind: InspectKind; nativeId: number; tableId?: number }

export type Decoding = 'decoded' | 'partial' | 'unknown';

/** A dependency on another native object, by file-scoped native ids. */
export type Dependency =
  | { kind: 'field'; occurrenceId?: number; tableId?: number; fieldId?: number; via: string; resolved: boolean }
  | { kind: 'occurrence'; occurrenceId: number; via: string }
  | { kind: 'relationship'; relationshipId: number; via: string }
  | { kind: 'script'; scriptId: number; via: string }
  | { kind: 'layout'; layoutId: number; via: string }
  | { kind: 'value-list'; valueListId: number; via: string }
  | { kind: 'variable' | 'function' | 'get'; name: string; via: string };

export interface Formula {
  text: string;
  /** Context occurrence the formula binds names in, when known. */
  contextOccurrenceId?: number;
  decoding: Decoding;
  dependencies: Dependency[];
}

export interface Definition {
  kind: InspectKind;
  nativeId: number;
  tableId?: number;
  name: string;
  decoding: Decoding;
  /** Where the definition comes from: always the native file bytes through the pinned reader in C1b. */
  provenance: 'native-decoded';
  definition: Record<string, unknown>;
  dependencies: Dependency[];
  /** Parts the reader could not decode, by description. */
  unknowns: string[];
}

const worst = (...d: Decoding[]): Decoding => (d.includes('unknown') ? 'unknown' : d.includes('partial') ? 'partial' : 'decoded');

function names(schema: Schema, ctxOcc: number | undefined): NameTable {
  const tables = new Map(schema.tables.map((t) => [t.id, t]));
  const ctx = ctxOcc !== undefined ? schema.tableOccurrences.find((o) => o.id === ctxOcc) : undefined;
  return new NameTable({
    fields: ctx?.baseTableId !== undefined ? tables.get(ctx.baseTableId)?.fields.map((f) => f.name) ?? [] : [],
    occurrences: schema.tableOccurrences.filter((o) => !o.dataSourceId).map((o) => [o.name, tables.get(o.baseTableId ?? -1)?.fields.map((f) => f.name) ?? []] as [string, string[]]),
  });
}

/** Parse-level dependencies of a formula (names resolved to native ids; unresolved names are reported, not guessed). */
export function formula(schema: Schema, text: string | undefined, ctxOcc: number | undefined, via: string): Formula | undefined {
  if (text === undefined) return undefined;
  const deps: Dependency[] = [];
  let decoding: Decoding = /⟨[^⟩]*⟩|<(Field|Table|Function) Missing>/.test(text) ? 'partial' : 'decoded';
  let ast: Ast | undefined;
  try { ast = parse(text, names(schema, ctxOcc)); } catch { decoding = 'partial'; }
  const occByName = new Map(schema.tableOccurrences.map((o) => [o.name, o]));
  const tables = new Map(schema.tables.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const add = (d: Dependency) => { const k = JSON.stringify(d); if (!seen.has(k)) { seen.add(k); deps.push(d); } };
  const walk = (n: Ast) => {
    switch (n.k) {
      case 'num': case 'str': return;
      case 'var': add({ kind: 'variable', name: n.name, via }); if (n.rep) walk(n.rep); return;
      case 'get': add({ kind: 'get', name: n.param, via }); return;
      case 'unary': walk(n.a); return;
      case 'bin': walk(n.a); walk(n.b); return;
      case 'call': add({ kind: 'function', name: n.name, via }); n.args.forEach(walk); return;
      case 'let': for (const b of n.binds) { walk(b[1]); if (b[2]) walk(b[2]); } walk(n.body); return;
      case 'field': {
        const occ = n.occurrence !== undefined ? occByName.get(n.occurrence) : schema.tableOccurrences.find((o) => o.id === ctxOcc);
        const f = occ ? tables.get(occ.baseTableId ?? -1)?.fields.find((x) => x.name === n.name) : undefined;
        add({ kind: 'field', ...(occ ? { occurrenceId: occ.id, tableId: occ.baseTableId } : {}), ...(f ? { fieldId: f.id } : {}), via, resolved: !!f });
        if (!f) decoding = 'partial';
        if (n.rep) walk(n.rep);
        return;
      }
    }
  };
  if (ast) walk(ast);
  return { text, ...(ctxOcc !== undefined ? { contextOccurrenceId: ctxOcc } : {}), decoding, dependencies: deps };
}

function fieldDefinition(schema: Schema, tableId: number, f: Field): Omit<Definition, 'kind' | 'nativeId'> {
  const o = f.options;
  const ctx = f.calculationContextId ?? schema.tableOccurrences.find((x) => x.baseTableId === tableId && !x.dataSourceId)?.id;
  const formulas: Formula[] = [];
  const def: Record<string, unknown> = {
    type: f.type, fieldKind: f.kind, ...(f.comment ? { comment: f.comment } : {}),
    storage: { global: !!o?.global, unstored: !!o?.unstored, repetitions: o?.repetitions ?? 1, ...(o?.index ? { index: o.index } : {}), ...(o?.indexLanguage ? { indexLanguage: o.indexLanguage } : {}) },
  };
  if (f.kind === 'calculation') {
    const c = formula(schema, f.calculation, ctx, 'calculation');
    def.calculation = c ?? null;
    if (c) formulas.push(c);
    if (o?.evaluateWhenEmpty !== undefined) def.evaluateWhenEmpty = o.evaluateWhenEmpty;
  }
  if (f.kind === 'summary') def.summary = f.summary ?? null;
  if (o?.autoEnter) {
    const ae: Record<string, unknown> = { ...o.autoEnter };
    if (o.autoEnter.calculation) { const c = formula(schema, f.calculation, ctx, 'auto-enter'); ae.formula = c ?? null; if (c) formulas.push(c); }
    if (o.autoEnter.lookup) ae.lookup = o.autoEnter.lookup;
    def.autoEnter = ae;
  }
  if (o?.validation) {
    const v: Record<string, unknown> = { ...o.validation };
    if (o.validation.calculation) { const c = formula(schema, o.validation.calculation, ctx, 'validation'); v.calculation = c ?? null; if (c) formulas.push(c); }
    if (o.validation.messageCalculation && o.validation.message) { const c = formula(schema, o.validation.message, ctx, 'validation-message'); v.message = c ?? null; if (c) formulas.push(c); }
    def.validation = v;
  }
  const unknowns = [...(f.kind === 'unknown' ? ['field kind'] : []), ...(f.type === 'unknown' ? ['field type'] : []), ...(f.kind === 'calculation' && f.calculation === undefined ? ['calculation formula'] : [])];
  const decoding = worst(...formulas.map((x) => x.decoding), unknowns.length ? 'partial' : 'decoded');
  return { tableId, name: f.name, decoding, provenance: 'native-decoded', definition: def, dependencies: formulas.flatMap((x) => x.dependencies), unknowns };
}

function layoutDependencies(objs: RenderObject[], out: Dependency[]): void {
  for (const o of objs) {
    if (o.binding) out.push({ kind: 'field', occurrenceId: o.binding.occurrenceId, ...(o.binding.tableId !== undefined ? { tableId: o.binding.tableId } : {}), fieldId: o.binding.fieldId, via: `object ${o.id}`, resolved: o.binding.tableId !== undefined });
    if (o.portal) out.push({ kind: 'occurrence', occurrenceId: o.portal.occurrenceId, via: `portal ${o.id}` });
    if (o.valueListId !== undefined) out.push({ kind: 'value-list', valueListId: o.valueListId, via: `object ${o.id}` });
    if (o.action?.scriptId !== undefined) out.push({ kind: 'script', scriptId: o.action.scriptId, via: `button ${o.id}` });
    if (o.children) layoutDependencies(o.children, out);
  }
}

export function inspectDefinition(ctx: ReadRequestContext, _access: PresentationAccess, ref: InspectRef): Definition {
  const snap: Snapshot = ctx.snapshot;
  const schema = snap.designSchema();
  ctx.cancellation.check();
  const missing = () => notFound(`No such ${ref.kind} in this file`);
  switch (ref.kind) {
    case 'field':
    case 'calculation': {
      const t = schema.tables.find((x) => x.id === ref.tableId);
      const f = t?.fields.find((x) => x.id === ref.nativeId);
      if (!t || !f || (ref.kind === 'calculation' && f.kind !== 'calculation')) throw missing();
      return { kind: ref.kind, nativeId: f.id, ...fieldDefinition(schema, t.id, f) };
    }
    case 'relationship': {
      const r = schema.relationships.find((x) => x.id === ref.nativeId);
      if (!r) throw missing();
      const support = snap.presentation(ctx.cancellation).relationships.get(r.id);
      const left = schema.tableOccurrences.find((o) => o.id === r.leftTableOccurrenceId), right = schema.tableOccurrences.find((o) => o.id === r.rightTableOccurrenceId);
      const deps: Dependency[] = [{ kind: 'occurrence', occurrenceId: r.leftTableOccurrenceId, via: 'left' }, { kind: 'occurrence', occurrenceId: r.rightTableOccurrenceId, via: 'right' }];
      for (const p of r.predicates) {
        deps.push({ kind: 'field', occurrenceId: r.leftTableOccurrenceId, tableId: left?.baseTableId, fieldId: p.leftFieldId, via: 'predicate', resolved: p.leftField !== undefined });
        deps.push({ kind: 'field', occurrenceId: r.rightTableOccurrenceId, tableId: right?.baseTableId, fieldId: p.rightFieldId, via: 'predicate', resolved: p.rightField !== undefined });
      }
      const unknowns = [...(support && support.capability.status !== 'supported' ? [`predicates: ${'reason' in support.capability ? support.capability.reason : ''}`] : []), ...(r.sorted ? ['relationship sort specification'] : [])];
      return {
        kind: 'relationship', nativeId: r.id, name: `${r.leftTableOccurrence ?? r.leftTableOccurrenceId} — ${r.rightTableOccurrence ?? r.rightTableOccurrenceId}`,
        decoding: unknowns.length ? 'partial' : 'decoded', provenance: 'native-decoded',
        definition: { leftOccurrenceId: r.leftTableOccurrenceId, rightOccurrenceId: r.rightTableOccurrenceId, predicates: r.predicates.map((p) => ({ leftFieldId: p.leftFieldId, operator: p.operator, rightFieldId: p.rightFieldId })), sorted: r.sorted, leftCreate: r.leftCreate ?? false, rightCreate: r.rightCreate ?? false, leftDelete: r.leftDelete ?? false, rightDelete: r.rightDelete ?? false },
        dependencies: deps, unknowns,
      };
    }
    case 'layout': {
      const design = snap.presentation(ctx.cancellation).design(ref.nativeId, ctx.cancellation);
      if (!design) throw missing();
      const r = design.render;
      const deps: Dependency[] = r.occurrenceId !== undefined ? [{ kind: 'occurrence', occurrenceId: r.occurrenceId, via: 'layout context' }] : [];
      layoutDependencies(r.objects, deps);
      const formulas: Record<string, Formula | undefined>[] = [];
      for (const [objectId, f] of design.formulas) {
        const entry: Record<string, unknown> = { objectId };
        const ctxOcc = r.occurrenceId;
        if (f.hide) entry.hide = formula(schema, f.hide, ctxOcc, `hide ${objectId}`);
        if (f.conditions) entry.conditions = f.conditions.map((c, i) => formula(schema, c, ctxOcc, `condition ${objectId}/${i + 1}`));
        if (f.tooltip) entry.tooltip = formula(schema, f.tooltip, ctxOcc, `tooltip ${objectId}`);
        if (f.placeholder) entry.placeholder = formula(schema, f.placeholder, ctxOcc, `placeholder ${objectId}`);
        if (f.portalFilter) entry.portalFilter = formula(schema, f.portalFilter, ctxOcc, `portal filter ${objectId}`);
        formulas.push(entry as Record<string, Formula | undefined>);
      }
      for (const t of r.layoutTriggers) if (t.scriptId !== undefined) deps.push({ kind: 'script', scriptId: t.scriptId, via: `layout trigger ${t.event}` });
      const flat = (os: RenderObject[]): RenderObject[] => os.flatMap((o) => [o, ...flat(o.children ?? [])]);
      const unsupportedObjects = flat(r.objects).filter((o) => o.capability.status === 'unsupported' && o.kind === 'unknown').map((o) => `object ${o.id} kind`);
      const decoding = worst(r.capability.status === 'unsupported' ? 'partial' : 'decoded', unsupportedObjects.length ? 'partial' : 'decoded', ...formulas.flatMap((x) => Object.values(x).filter((v): v is Formula => !!v && typeof v === 'object' && 'decoding' in v).map((v) => v.decoding)));
      return {
        kind: 'layout', nativeId: r.layoutId, name: r.name, decoding, provenance: 'native-decoded',
        definition: { occurrenceId: r.occurrenceId ?? null, view: r.view, width: r.width ?? null, themeId: r.themeId ?? null, parts: r.parts.map((p) => ({ kind: p.kind, top: p.top, height: p.height })), objectCount: flat(r.objects).length, objects: flat(r.objects).map((o) => ({ id: o.id, kind: o.kind, bounds: o.bounds, ...(o.binding ? { field: { occurrenceId: o.binding.occurrenceId, fieldId: o.binding.fieldId } } : {}), ...(o.portal ? { portalOccurrenceId: o.portal.occurrenceId } : {}), ...(o.action ? { action: o.action } : {}) })), formulas, layoutTriggers: r.layoutTriggers, tabOrder: r.tabOrder ?? null },
        dependencies: deps, unknowns: unsupportedObjects,
      };
    }
    case 'value-list': {
      const v = schema.valueLists.find((x) => x.id === ref.nativeId);
      const d = snap.presentation(ctx.cancellation).valueList(ref.nativeId);
      if (!v || !d) throw missing();
      const deps: Dependency[] = [];
      if (d.field) {
        deps.push({ kind: 'field', occurrenceId: d.field.occurrenceId, fieldId: d.field.fieldId, via: 'values', resolved: d.capability.status === 'supported' });
        if (d.field.secondFieldId !== undefined) deps.push({ kind: 'field', occurrenceId: d.field.occurrenceId, fieldId: d.field.secondFieldId, via: 'display', resolved: d.capability.status === 'supported' });
      }
      const unknowns = d.capability.status === 'supported' ? [] : [`options: ${'reason' in d.capability ? d.capability.reason : ''}`];
      return { kind: 'value-list', nativeId: v.id, name: v.name, decoding: unknowns.length ? 'partial' : 'decoded', provenance: 'native-decoded', definition: { source: d.source, ...(d.values ? { values: d.values } : {}), ...(d.field ? { field: d.field } : {}), ...(v.external ? { external: v.external } : {}) }, dependencies: deps, unknowns };
    }
    case 'script': {
      const sc = schema.scripts.find((x) => x.id === ref.nativeId);
      if (!sc) throw missing();
      const deps: Dependency[] = [];
      const unknowns: string[] = [];
      const steps = sc.steps.map((st, i) => {
        const p = st.params as Record<string, unknown> | undefined;
        const und = [...((p?.undecodedOptions as string[]) ?? []), ...((p?.unsupportedOptions as string[]) ?? []), ...((p?.unreadOptions as string[]) ?? [])];
        if (und.length) unknowns.push(`step ${i}: ${und.join(', ')}`);
        const calcs = (st.calculations ?? []).map((c) => formula(schema, c, undefined, `step ${i}`)!);
        for (const c of calcs) deps.push(...c.dependencies);
        const scriptId = p?.scriptId ?? (p?.script as { id?: number } | undefined)?.id;
        if (typeof scriptId === 'number') deps.push({ kind: 'script', scriptId, via: `step ${i}` });
        const layout = p?.layout as { id?: number } | undefined;
        if (typeof layout?.id === 'number') deps.push({ kind: 'layout', layoutId: layout.id, via: `step ${i}` });
        return { index: i, stepId: st.stepId, name: st.name, enabled: st.enabled, ...(st.line ? { line: st.line } : {}), ...(st.text && st.stepId === 89 ? { comment: st.text } : {}), calculations: calcs, ...(und.length ? { undecodedOptions: und } : {}) };
      });
      const decoding = worst(unknowns.length ? 'partial' : 'decoded', ...steps.flatMap((s) => s.calculations.map((c) => c.decoding)));
      return { kind: 'script', nativeId: sc.id, name: sc.name, decoding, provenance: 'native-decoded', definition: { fullAccess: sc.fullAccess ?? false, stepCount: steps.length, steps, executable: false }, dependencies: deps, unknowns };
    }
  }
}
