const { FmpDatabase } = await import('<upstream-reader>/engine/packages/fmp12/src/index.ts');
const db = FmpDatabase.open(process.argv[2]);
const one = (r: any, f: number) => (r.values.get(f) ?? [''])[0] ?? '';
const sol = [...db.rawRecords(132)]; console.log('SOLUTION', sol.map((r: any) => [r.id, one(r, 10)]));
const mv = [...db.rawRecords(172)].slice(0, 2);
for (const r of mv) console.log(r.id, JSON.stringify(Object.fromEntries([6,7,8,9,10,11,12,14,18,22,23,24,25,26,27,28,31].map((f) => [f, one(r, f)]))));
db.close();
