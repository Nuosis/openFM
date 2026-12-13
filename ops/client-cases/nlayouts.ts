const { FmpDatabase } = await import('<upstream-reader>/engine/packages/fmp12/src/index.ts');
for (const p of process.argv.slice(2)) { const db = FmpDatabase.open(p); console.log(p, db.schema.layouts.map((l: any) => [l.id, l.name, l.tableOccurrenceId]), db.schema.tables.map((t: any) => t.name)); db.close(); }
