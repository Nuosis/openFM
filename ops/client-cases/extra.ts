const R = '<upstream-reader>/engine/packages/fmp12/src/index.ts';
const { FmpDatabase } = await import(R);
const [chartsPath, flicksPath] = process.argv.slice(2);
const one = (r: any, f: number) => (r.values.get(f) ?? [''])[0] ?? '';
const rows = (db: any, t: number) => [...db.rawRecords(t)];
{
  const db = FmpDatabase.open(chartsPath);
  const cust = rows(db, 135), spc = rows(db, 138), li = rows(db, 136);
  const k = (s: string) => s.toLowerCase();
  const nine = cust.filter((p) => spc.filter((c) => k(one(c, 2)) === k(one(p, 1))).length === 9);
  for (const p of nine) {
    const kids = spc.filter((c) => k(one(c, 2)) === k(one(p, 1)));
    console.log('NINE parent', p.id, one(p, 1), kids.map((c) => c.id), kids.map((c) => one(c, 1)));
    for (const c of kids) { const items = li.filter((l) => k(one(l, 7)) === k(one(c, 2)) && k(one(l, 14)) === k(one(c, 1))); console.log('   spc', c.id, one(c, 1), items.length, items.map((l) => one(l, 25)).join('+')); }
  }
  const one1 = cust.filter((p) => spc.filter((c) => k(one(c, 2)) === k(one(p, 1))).length === 1);
  console.log('ONE child parents', one1.map((p) => [p.id, one(p, 1), spc.filter((c) => k(one(c, 2)) === k(one(p, 1))).map((c) => c.id)]));
  console.log('first 3 customers', cust.slice(0, 3).map((p) => [p.id, one(p, 1)]));
  // whitespace / case variants in keys
  console.log('cust keys with CR or trailing space', cust.filter((p) => /[\r\n]|^\s|\s$/.test(one(p, 1))).length, 'spc', spc.filter((c) => /[\r\n]|^\s|\s$/.test(one(c, 2))).length);
  db.close();
}
{
  const db = FmpDatabase.open(flicksPath);
  const title = rows(db, 173), movie = rows(db, 172);
  const orig = title.filter((t) => one(t, 14) === 'original');
  for (const t of orig) { const m = movie.filter((m) => one(m, 6) === one(t, 15)); console.log('ORIGINAL title', t.id, one(t, 13), '-> movie', m.map((x) => [x.id, one(x, 24)]), 'display titles for that movie', title.filter((x) => one(x, 15) === one(t, 15)).map((x) => [x.id, one(x, 14), one(x, 13)])); }
  const unmatched = title.filter((t) => !movie.some((m) => one(m, 6) === one(t, 15)));
  console.log('titles without movie', unmatched.map((t) => [t.id, one(t, 14), one(t, 13)]));
  const y = movie.filter((m) => one(m, 24) === '2016').map((m) => [m.id, title.find((t) => one(t, 15) === one(m, 6) && one(t, 14) === 'display') ? one(title.find((t) => one(t, 15) === one(m, 6) && one(t, 14) === 'display'), 13) : null]);
  console.log('2016 movies', JSON.stringify(y));
  const grayish = title.filter((t) => /gr[ae]y/i.test(one(t, 13))).map((t) => [t.id, one(t, 13)]);
  console.log('gray/grey titles', grayish);
  db.close();
}
