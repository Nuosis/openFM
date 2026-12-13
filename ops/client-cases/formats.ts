const { FmpDatabase, readLayoutDesigns } = await import('<upstream-reader>/engine/packages/fmp12/src/index.ts');
const [p, ...ids] = process.argv.slice(2);
const db = FmpDatabase.open(p); const d = readLayoutDesigns(db.file, db.schema, new Set(ids.map(Number)));
const walk = (o: any[]): any[] => o.flatMap((x) => [x, ...walk(x.children ?? [])]);
for (const l of d.layouts) { console.log('L', l.id, l.name, 'theme', l.themeId, 'parts', JSON.stringify(l.parts.map((x: any) => [x.kind, x.top, x.height])));
  for (const o of walk(l.objects)) if (o.field) console.log('  ', o.id, o.field.tableOccurrence ?? o.field.tableOccurrenceId, o.field.field ?? o.field.fieldId, JSON.stringify(o.field.format ?? null), JSON.stringify(o.bounds), o.field.behavior ? JSON.stringify(o.field.behavior) : ''); }
db.close();
