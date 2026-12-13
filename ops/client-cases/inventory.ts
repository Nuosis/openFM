// Native-reader inventory (engine 907e8f9, read-only import). usage: node inventory.ts <file.fmp12> <out.json>
const R = '<upstream-reader>/engine/packages/fmp12/src/index.ts';
const { FmpDatabase, readLayoutDesigns } = await import(R);
const [path, outPath] = process.argv.slice(2);
const db = FmpDatabase.open(path);
const s = db.schema;
const fs = await import('node:fs');
const toName = new Map(s.tableOccurrences.map((t: any) => [t.id, t.name]));
const tables = s.tables.map((t: any) => {
  let count = 0; for (const _ of db.rawRecords(t.id)) count++;
  let globals: any = {};
  try { globals = Object.fromEntries([...db.rawGlobals(t.id)].map(([k, v]: any) => [k, v])); } catch (e: any) { globals = { error: String(e.message) }; }
  return { id: t.id, name: t.name, records: count, globals,
    fields: t.fields.map((f: any) => ({ id: f.id, name: f.name, kind: f.kind, type: f.type, global: !!f.options?.global, unstored: !!f.options?.unstored, repetitions: f.options?.repetitions ?? 1,
      calculation: f.calculation ?? null, contextId: f.calculationContextId ?? null, summary: f.summary ?? null, autoEnterCalc: !!f.options?.autoEnter?.calculation })) };
});
const designs = readLayoutDesigns(db.file, s);
const flat = (objs: any[], depth = 0, parent: any = null, out: any[] = []) => { for (const o of objs) { out.push({ o, depth, parent }); if (o.children) flat(o.children, depth + 1, o, out); } return out; };
const layouts = designs.layouts.map((l: any) => {
  const all = flat(l.objects);
  const kinds: Record<string, number> = {};
  for (const { o } of all) kinds[o.kind] = (kinds[o.kind] ?? 0) + 1;
  const pick = (o: any) => ({ id: o.id, kind: o.kind, name: o.name ?? null, bounds: o.bounds });
  return { id: l.id, name: l.name, tableOccurrenceId: l.tableOccurrenceId ?? null, tableOccurrence: toName.get(l.tableOccurrenceId) ?? null, view: l.view ?? null, themeId: l.themeId ?? null,
    parts: l.parts.map((p: any) => ({ kind: p.kind, kindId: p.kindId, top: p.top, height: p.height, breakField: p.breakField ?? null })),
    objectCounts: kinds, objectTotal: all.length,
    fields: all.filter(({ o }) => o.kind === 'field').map(({ o, parent }) => ({ ...pick(o), to: o.field.tableOccurrenceId, toName: o.field.tableOccurrence ?? toName.get(o.field.tableOccurrenceId), fieldId: o.field.fieldId, field: o.field.field ?? null, display: o.field.display, repetitions: o.field.repetitions, valueListId: o.field.valueListId ?? null, inPortal: parent?.kind === 'portal' ? parent.id : null })),
    portals: all.filter(({ o }) => o.kind === 'portal').map(({ o }) => ({ ...pick(o), portal: o.portal, childIds: (o.children ?? []).map((c: any) => c.id) })),
    conditions: all.filter(({ o }) => o.conditions?.length).map(({ o }) => ({ ...pick(o), conditions: o.conditions.map((c: any) => ({ formula: c.formula, rules: c.rules })) })),
    hides: all.filter(({ o }) => o.hide).map(({ o }) => ({ ...pick(o), hide: o.hide })),
    tabControls: all.filter(({ o }) => o.kind === 'tab-control' || o.kind === 'slide-control').map(({ o }) => ({ ...pick(o), target: o.target ?? null, panels: (o.children ?? []).filter((c: any) => c.kind === 'tab-panel' || c.kind === 'slide-panel').map((c: any) => ({ id: c.id, text: c.text ?? null, objects: flat(c.children ?? []).length })) })),
    buttons: all.filter(({ o }) => o.action).map(({ o }) => ({ ...pick(o), step: o.action.step, scriptId: o.action.scriptId ?? null, script: o.action.script ?? null })),
    webViewers: all.filter(({ o }) => o.kind === 'web-viewer').map(({ o }) => ({ ...pick(o), webUrl: o.webUrl ?? null })),
    charts: all.filter(({ o }) => o.kind === 'chart').map(({ o }) => ({ ...pick(o), type: o.chart?.type ?? null })),
    texts: all.filter(({ o }) => o.kind === 'text').map(({ o }) => ({ id: o.id, text: (o.text ?? '').slice(0, 80) })),
    triggers: l.triggers ?? [], tableView: !!l.tableView };
});
const out = {
  file: path, header: s.header,
  tables, tableOccurrences: s.tableOccurrences.map((t: any) => ({ id: t.id, name: t.name, baseTableId: t.baseTableId ?? null, dataSourceId: t.dataSourceId ?? null })),
  relationships: s.relationships, valueLists: s.valueLists, customFunctions: s.customFunctions.map((c: any) => ({ id: c.id, name: c.name, parameters: c.parameters, formula: c.formula })),
  scripts: s.scripts.map((x: any) => ({ id: x.id, name: x.name })), layoutsCatalog: s.layouts.map((l: any) => ({ id: l.id, name: l.name, tableOccurrenceId: l.tableOccurrenceId ?? null })),
  dataSources: s.dataSources, themes: designs.themes.map((t: any) => ({ id: t.id, name: t.name })), layouts,
};
fs.writeFileSync(outPath, JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v), 1));
db.close();
console.log('ok', path);
