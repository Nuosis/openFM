// C1b B0 derivation: every calculation-bearing site in a public file, with parse-level usage and the current
// evaluator's disposition. Run on a COPY. usage:
//   node --no-warnings ops/client-cases/c1b-inventory.ts <copy.fmp12> <dbName> <out.json>
// Formula text comes from the handoff engine reader (907e8f9, imported read-only). The supported/refused status is
// this repo's own evaluator binder (src/calc/capabilities.ts) applied to that text, i.e. a statement about our
// implementation, not about FileMaker. XML cross-checks are done separately by build_c1b.py.
import { createHash } from 'node:crypto';
import { openSync, statSync, writeFileSync, readFileSync } from 'node:fs';
const ENGINE = '<upstream-reader>/engine/packages/fmp12/src/index.ts';
const { FmpDatabase, readLayoutDesigns } = await import(ENGINE);
const REPO = new URL('../..', import.meta.url).pathname;
const { Snapshot } = await import(REPO + 'src/native/snapshot.ts');
const { prepare } = await import(REPO + 'src/calc/capabilities.ts');
const { NameTable, parse } = await import(REPO + 'vendor/fmp12-calc/src/parser.ts');

const [path, dbName, outPath] = process.argv.slice(2);
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const fileSha = sha(readFileSync(path));
const db = FmpDatabase.open(path);
const snap = new Snapshot(dbName, openSync(path, 'r'), { seq: 1, size: statSync(path).size } as any);
const s = db.schema;
const tables = new Map(s.tables.map((t: any) => [t.id, t]));
const tos = new Map(s.tableOccurrences.map((o: any) => [o.id, o]));
const toByTable = (tid: number) => s.tableOccurrences.find((o: any) => o.baseTableId === tid && !o.dataSourceId)?.id;

function names(ctxOcc: number | undefined) {
  const ctx = ctxOcc !== undefined ? tos.get(ctxOcc) as any : undefined;
  return new NameTable({
    fields: ctx ? (tables.get(ctx.baseTableId) as any)?.fields.map((f: any) => f.name) ?? [] : [],
    occurrences: s.tableOccurrences.filter((o: any) => !o.dataSourceId).map((o: any) => [o.name, (tables.get(o.baseTableId) as any)?.fields.map((f: any) => f.name) ?? []]),
  });
}

const ZERO_ARG = new Set(['Random', 'Pi']);
interface Usage { functions: string[]; getParams: string[]; operators: string[]; fieldRefs: { occurrence: string | null; field: string; occurrenceId: number | null; fieldId: number | null; repetition: string | null }[]; variables: string[]; letNames: number; literalOnly: boolean; parse: 'ok' | 'error' }

function usage(text: string, ctxOcc: number | undefined): Usage {
  const u: Usage = { functions: [], getParams: [], operators: [], fieldRefs: [], variables: [], letNames: 0, literalOnly: true, parse: 'ok' };
  let ast: any;
  try { ast = parse(text, names(ctxOcc)); } catch {
    u.parse = 'error';
    u.functions = [...new Set([...text.matchAll(/\b([A-Z][A-Za-z0-9]*)\s*\(/g)].map((m) => m[1]).filter((n) => n !== 'Get'))];
    u.getParams = [...new Set([...text.matchAll(/Get\s*\(\s*(\w+)\s*\)/g)].map((m) => m[1]))];
    u.literalOnly = false;
    return u;
  }
  const occByName = new Map(s.tableOccurrences.map((o: any) => [o.name, o]));
  const walk = (n: any) => {
    switch (n.k) {
      case 'num': case 'str': return;
      case 'var':
        // Zero-argument functions written without parentheses parse as names.
        if (ZERO_ARG.has(n.name)) { u.functions.push(n.name); u.literalOnly = false; return; }
        u.variables.push(n.name); u.literalOnly = false; if (n.rep) walk(n.rep); return;
      case 'get': u.getParams.push(n.param); u.literalOnly = false; return;
      case 'unary': u.operators.push(`unary ${n.op}`); walk(n.a); return;
      case 'bin': u.operators.push(n.op); walk(n.a); walk(n.b); return;
      case 'call': u.functions.push(n.name); u.literalOnly = false; n.args.forEach(walk); return;
      case 'let': u.functions.push('Let'); u.literalOnly = false; u.letNames += n.binds.length; for (const b of n.binds) { walk(b[1]); if (b[2]) walk(b[2]); } walk(n.body); return;
      case 'field': {
        u.literalOnly = false;
        const occ: any = n.occurrence !== undefined ? occByName.get(n.occurrence) : (ctxOcc !== undefined ? tos.get(ctxOcc) : undefined);
        const f = occ ? (tables.get(occ.baseTableId) as any)?.fields.find((x: any) => x.name === n.name) : undefined;
        u.fieldRefs.push({ occurrence: n.occurrence ?? null, field: n.name, occurrenceId: occ?.id ?? null, fieldId: f?.id ?? null, repetition: n.rep ? (n.rep.k === 'num' ? String(n.rep.value) : 'computed') : null });
        if (n.rep) walk(n.rep);
        return;
      }
    }
  };
  walk(ast);
  u.functions = [...new Set(u.functions)].sort();
  u.getParams = [...new Set(u.getParams)].sort();
  u.operators = [...new Set(u.operators)].sort();
  u.variables = [...new Set(u.variables)].sort();
  return u;
}

type Role = 'custom-menu' | 'tab-label' | 'stored-result' | 'unstored-evaluated' | 'global-saved' | 'summary' | 'auto-enter' | 'validation' | 'hide' | 'conditional-format' | 'tooltip' | 'placeholder' | 'portal-filter' | 'button-label' | 'button-active-segment' | 'web-viewer-url' | 'chart' | 'button-step' | 'trigger-parameter' | 'script-step';
const EVALUATED = new Set<Role>(['stored-result', 'unstored-evaluated', 'global-saved', 'hide', 'conditional-format', 'tooltip', 'placeholder', 'portal-filter', 'button-label', 'button-active-segment', 'chart']);
const sites: any[] = [];

function site(role: Role, owner: Record<string, unknown>, ownerKey: string, text: string | undefined, ctxOcc: number | undefined, extra: Record<string, unknown> = {}) {
  const id = `${dbName}:${role}:${Object.values(owner).join('/')}${extra.slot !== undefined ? '/' + extra.slot : ''}`;
  const base: any = { siteId: id, file: dbName, fileSha256: fileSha, role, owner, ownerKey, contextOccurrenceId: ctxOcc ?? null, ...extra };
  if (text === undefined) { sites.push({ ...base, decoded: false, status: 'unknown', reason: 'formula-not-decoded' }); return; }
  const undecodedTokens = /⟨[^⟩]*⟩/.test(text);
  const u = usage(text, ctxOcc);
  const flags: string[] = [];
  if (/<(Field|Table|Function) Missing>/.test(text)) flags.push('deleted-reference');
  if (u.variables.some((v) => v.startsWith('$$'))) flags.push('global-session-variable');
  else if (u.variables.some((v) => v.startsWith('$'))) flags.push('local-script-variable');
  if (u.functions.some((f) => ['Random', 'Get'].includes(f)) || u.getParams.some((g) => /Current|UUID|AccountName|UserName|ScriptParameter|ScriptResult|LastError/.test(g)) || /\bRandom\b/.test(text)) flags.push('nondeterministic-or-session');
  let status: 'supported' | 'refused' | 'unknown';
  let reason: string | undefined;
  if (undecodedTokens) { status = 'unknown'; reason = 'formula-tokens-not-decoded'; }
  else if (u.parse === 'error') { status = 'unknown'; reason = 'formula-parse-error'; }
  else if (!EVALUATED.has(role)) { status = 'refused'; reason = role === 'script-step' || role === 'button-step' || role === 'trigger-parameter' ? 'script-not-executed' : role === 'web-viewer-url' ? 'web-viewer-not-rendered' : role === 'custom-menu' ? 'custom-menus-not-served' : 'write-time-only'; }
  else if (ctxOcc === undefined) { status = 'refused'; reason = 'no-evaluation-context'; }
  else {
    const p = prepare(snap, text, ctxOcc);
    status = p.status === 'supported' ? 'supported' : 'refused';
    reason = p.status === 'supported' ? undefined : p.reason;
  }
  sites.push({ ...base, decoded: !undecodedTokens, formulaSha256: sha(text), formulaChars: text.length, text, usage: u, flags, status, ...(reason ? { reason } : {}) });
}

// ---- fields ----
for (const t of s.tables as any[]) {
  const occ0 = toByTable(t.id);
  for (const f of t.fields) {
    const owner = { tableId: t.id, fieldId: f.id };
    const key = `F:${t.id}:${f.id}`;
    const ctx = f.calculationContextId ?? occ0;
    if (f.kind === 'calculation') {
      const role: Role = f.options?.global ? 'global-saved' : f.options?.unstored ? 'unstored-evaluated' : 'stored-result';
      site(role, owner, key, f.calculation, ctx, { fieldName: f.name, resultType: f.type, repetitions: f.options?.repetitions ?? 1 });
    } else if (f.kind === 'summary') {
      const sm = f.summary;
      const admitted = sm && !sm.running && !sm.restartFieldId && ['total', 'count', 'minimum', 'maximum', 'average'].includes(sm.type);
      sites.push({ siteId: `${dbName}:summary:${t.id}/${f.id}`, file: dbName, fileSha256: fileSha, role: 'summary', owner, ownerKey: key, fieldName: f.name, contextOccurrenceId: occ0 ?? null, decoded: !!sm, summary: sm ?? null, usage: { functions: sm ? [`Summary:${sm.type}${sm.running ? ':running' : ''}`] : [], getParams: [], operators: [], fieldRefs: sm ? [{ occurrence: null, field: sm.field ?? null, occurrenceId: occ0 ?? null, fieldId: sm.fieldId, repetition: null }] : [], variables: [], letNames: 0, literalOnly: false, parse: 'ok' }, flags: [], status: !sm ? 'unknown' : admitted ? 'supported' : 'refused', ...(sm && !admitted ? { reason: 'summary-mode-not-admitted' } : !sm ? { reason: 'summary-not-decoded' } : {}) });
    } else if (f.options?.autoEnter?.calculation) {
      site('auto-enter', owner, key, f.calculation, ctx, { fieldName: f.name });
    }
    const v = f.options?.validation;
    if (v?.calculation) site('validation', { ...owner, part: 'calculation' }, key, v.calculation, ctx, { fieldName: f.name, slot: 'calc' });
    if (v?.messageCalculation && v.message) site('validation', { ...owner, part: 'message' }, key, v.message, ctx, { fieldName: f.name, slot: 'message' });
  }
}

// ---- layouts ----
const designs = readLayoutDesigns(db.file, s);
const flat = (objs: any[], ctx: number | undefined, out: any[] = []): any[] => { for (const o of objs) { out.push({ o, ctx }); if (o.children) flat(o.children, o.portal ? o.portal.tableOccurrenceId : ctx, out); } return out; };
const chartObjects: any[] = [];
for (const l of designs.layouts as any[]) {
  for (const t of l.triggers ?? []) if (t.parameter) site('trigger-parameter', { layoutId: l.id, event: t.event }, `L:${l.id}`, t.parameter, l.tableOccurrenceId);
  for (const { o, ctx } of flat(l.objects, l.tableOccurrenceId)) {
    const owner = { layoutId: l.id, objectId: o.id };
    const key = `O:${l.id}:${o.id}`;
    if (o.kind === 'chart') {
      const c = o.chart;
      chartObjects.push({ layoutId: l.id, objectId: o.id, layoutName: l.name, type: c?.type ?? null, source: c?.source ?? null, grouped: !!c?.grouped, occurrence: c?.occurrence ?? null, seriesCount: c?.series?.length ?? 0, decoded: !!c, readerHideIsChartSlot: !!o.hide });
      if (!c) { sites.push({ siteId: `${dbName}:chart:${l.id}/${o.id}`, file: dbName, fileSha256: fileSha, role: 'chart', owner, ownerKey: key, decoded: false, status: 'unknown', reason: 'chart-not-decoded' }); continue; }
      const slots: [string, string | undefined][] = [['title', c.title], ['xTitle', c.xTitle], ['yTitle', c.yTitle], ['categories', c.categories], ['yMin', c.yMin], ['yMax', c.yMax]];
      c.series.forEach((sr: any, i: number) => slots.push([`series${i + 1}.data`, sr.data], [`series${i + 1}.name`, sr.name], [`series${i + 1}.x`, sr.x], [`series${i + 1}.sizes`, sr.sizes]));
      for (const [slot, text] of slots) if (text !== undefined) site('chart', owner, key, text, ctx, { slot, chartType: c.type, chartSource: c.source });
    }
    // A chart's child 141 is a chart formula slot, never a hide condition (CP1 B6): the reader's `hide` is ignored there.
    if (o.hide && o.kind !== 'chart') site('hide', owner, key, o.hide.formula, ctx, { inFind: o.hide.inFind });
    (o.conditions ?? []).forEach((c: any, i: number) => site('conditional-format', owner, key, c.formula, ctx, { slot: i + 1 }));
    if (o.tooltip) site('tooltip', owner, key, o.tooltip, ctx);
    if (o.placeholder) site('placeholder', owner, key, o.placeholder, ctx);
    if (o.portal?.filter) site('portal-filter', owner, key, o.portal.filter, o.portal.tableOccurrenceId);
    if (o.kind === 'button-bar' || o.label) { if (o.label) site('button-label', owner, key, o.label, ctx); }
    if (o.activeSegmentFormula) site('button-active-segment', owner, key, o.activeSegmentFormula, ctx);
    if (o.webUrl) site('web-viewer-url', owner, key, o.webUrl, ctx);
    if (o.action) {
      if (o.action.parameter) site('button-step', { ...owner, part: 'script-parameter' }, key, o.action.parameter, ctx, { slot: 'parameter' });
      const p = o.action.params ?? {};
      for (const [k, v] of Object.entries(p)) if (typeof v === 'string' && /calculation|value|repetition|errorCode|errorMessage|fieldName|layoutCalculation/i.test(k)) site('button-step', { ...owner, part: k }, key, v, ctx, { slot: k, step: o.action.step });
    }
    for (const t of o.triggers ?? []) if (t.parameter) site('trigger-parameter', { ...owner, event: t.event }, key, t.parameter, ctx);
  }
}

// ---- tab panel labels (FileMaker stores them as calculations; the reader exposes the label text) ----
for (const l of designs.layouts as any[]) for (const { o } of flat(l.objects, l.tableOccurrenceId)) {
  if (o.kind !== 'tab-panel' && o.kind !== 'slide-panel') continue;
  sites.push({ siteId: `${dbName}:tab-label:${l.id}/${o.id}`, file: dbName, fileSha256: fileSha, role: 'tab-label', owner: { layoutId: l.id, objectId: o.id }, ownerKey: `O:${l.id}:${o.id}`, contextOccurrenceId: l.tableOccurrenceId ?? null, decoded: o.text !== undefined, labelText: o.text ?? null, usage: { functions: [], getParams: [], operators: [], fieldRefs: [], variables: [], letNames: 0, literalOnly: true, parse: 'ok' }, flags: [], status: 'unknown', reason: 'label-formula-confirmed-by-xml-only' });
}

// ---- custom menus (not served by the client; inspection-only) ----
for (const m of (s.customMenus ?? []) as any[]) {
  if (m.installWhen) site('custom-menu', { menuId: m.id, part: 'installWhen' }, `M:${m.id}`, m.installWhen, undefined, { slot: 'menu.installWhen' });
  m.items.forEach((it: any, i: number) => {
    for (const k of ['title', 'installWhen', 'parameter']) if (it[k]) site('custom-menu', { menuId: m.id, item: i, part: k }, `M:${m.id}`, it[k], undefined, { slot: `item${i}.${k}` });
  });
}

// ---- scripts ----
for (const sc of s.scripts as any[]) {
  sc.steps.forEach((st: any, i: number) => (st.calculations ?? []).forEach((text: string, j: number) => site('script-step', { scriptId: sc.id, stepIndex: i, stepId: st.stepId }, `S:${sc.id}:${i}`, text, undefined, { slot: j + 1, step: st.name, enabled: st.enabled })));
}

// ---- record ids for held-out selection ----
const recordIds: Record<string, number[]> = {};
for (const t of s.tables as any[]) { const ids: number[] = []; for (const r of db.rawRecords(t.id)) ids.push(r.id); recordIds[t.id] = ids.sort((a, b) => a - b); }

const themes = designs.themes.map((t: any) => ({ id: t.id, name: t.name, internalName: t.internalName ?? null, styles: t.styles.length, layouts: designs.layouts.filter((l: any) => l.themeId === t.id).map((l: any) => l.id) }));
writeFileSync(outPath, JSON.stringify({ file: dbName, path, sha256: fileSha, sites, chartObjects, themes, recordIds, scripts: s.scripts.map((x: any) => ({ id: x.id, name: x.name, steps: x.steps.length })), layouts: designs.layouts.map((l: any) => ({ id: l.id, name: l.name, tableOccurrenceId: l.tableOccurrenceId ?? null, themeId: l.themeId ?? null })), relationships: s.relationships.map((r: any) => ({ id: r.id, left: r.leftTableOccurrenceId, right: r.rightTableOccurrenceId, predicates: r.predicates.length })), valueLists: s.valueLists.map((v: any) => ({ id: v.id, name: v.name })) }, null, 1));
db.close();
console.log(dbName, 'sites', sites.length, 'charts', chartObjects.length);
