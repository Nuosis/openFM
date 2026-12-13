// Derives CP0 expected values from native bytes with the engine reader (907e8f9). usage: node cases.ts <Charts.fmp12> <Flicks.fmp12> <out.json>
const R = '<upstream-reader>/engine/packages/fmp12/src/index.ts';
const { FmpDatabase } = await import(R);
const fs = await import('node:fs');
const [chartsPath, flicksPath, outPath] = process.argv.slice(2);
const coll = new Intl.Collator('en', { sensitivity: 'variant', numeric: false });
const cpLower = (a: string, b: string) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0);
function load(db: any, tableId: number) {
  const rows: { id: number; v: Map<number, string[]> }[] = [];
  for (const r of db.rawRecords(tableId)) rows.push({ id: r.id, v: r.values });
  const order = rows.map((r) => r.id);
  return { rows, inIdOrder: order.every((x, i) => i === 0 || order[i - 1] < x), byId: new Map(rows.map((r) => [r.id, r])) };
}
const one = (r: any, f: number) => (r.v.get(f) ?? [''])[0] ?? '';
// FileMaker text match keys: each return-separated line, case-insensitive (English index). Empty never matches.
const keys = (s: string) => s.split(/\r\n|\r|\n/).map((x) => x.toLowerCase()).filter((x) => x !== '');
function joinIds(parentVals: string[][], child: any, preds: [number, number][], parentRow: any) {
  return child.rows.filter((c: any) => preds.every(([pf, cf]) => { const pk = keys(one(parentRow, pf)); const ck = new Set(keys(one(c, cf))); return pk.some((k) => ck.has(k)); })).map((c: any) => c.id);
}
// Decimal arithmetic on stored text (no float).
function dec(s: string): { n: bigint; scale: number } | null {
  const t = s.trim(); if (t === '') return null;
  const m = /^(-)?(\d*)(?:\.(\d*))?$/.exec(t); if (!m) throw new Error(`not decimal: ${JSON.stringify(s)}`);
  const frac = m[3] ?? ''; return { n: BigInt((m[1] ?? '') + ((m[2] || '0') + frac)), scale: frac.length };
}
function sum(vals: string[]): string {
  let n = 0n, scale = 0; for (const v of vals) { const d = dec(v); if (!d) continue; if (d.scale > scale) { n *= 10n ** BigInt(d.scale - scale); scale = d.scale; } n += d.n * 10n ** BigInt(scale - d.scale); }
  const neg = n < 0n; let s = (neg ? -n : n).toString().padStart(scale + 1, '0');
  let out = scale ? s.slice(0, -scale) + '.' + s.slice(-scale) : s; if (scale) out = out.replace(/0+$/, '').replace(/\.$/, '');
  return (neg ? '-' : '') + out;
}
const out: any = { reader: 'engine 907e8f9 (read-only import)', files: {} };

// ---------- Charts ----------
{
  const db = FmpDatabase.open(chartsPath);
  const grades = load(db, 133), congress = load(db, 132), cust = load(db, 135), spc = load(db, 138), li = load(db, 136), sp = load(db, 137);
  const C: any = (out.files.Charts = {});
  C.idOrder = { grades: grades.inIdOrder, congress: congress.inIdOrder, customers: cust.inIdOrder, spc: spc.inIdOrder, lineItems: li.inIdOrder };
  C.counts = { grades: grades.rows.length, congress: congress.rows.length, customers: cust.rows.length, spc: spc.rows.length, lineItems: li.rows.length, salespeople: sp.rows.length };
  const g = grades.rows.slice(0, 3).map((r) => ({ id: r.id, Name: one(r, 1), GPA: one(r, 2), StudyHours: one(r, 3) }));
  C.A1 = { layoutId: 31, firstThree: g, lastId: grades.rows.at(-1)!.id, count: grades.rows.length };
  // A2: Congress multi-field find, State == Washington and Party == R? (report distribution first)
  const dist: Record<string, number> = {}; for (const r of congress.rows) { const k = one(r, 2) + '|' + one(r, 3) + '|' + one(r, 15); dist[k] = (dist[k] ?? 0) + 1; }
  C.congressStatePartyChamber = Object.fromEntries(Object.entries(dist).filter(([k]) => k.startsWith('Washington') || k.startsWith('California')));
  C.congressParties = [...new Set(congress.rows.map((r) => one(r, 3)))]; C.congressChambers = [...new Set(congress.rows.map((r) => one(r, 15)))];
  const found = congress.rows.filter((r) => one(r, 2) === 'California' && one(r, 3) === 'D' && one(r, 15) === 'House');
  const foundCI = congress.rows.filter((r) => one(r, 2).toLowerCase() === 'california' && one(r, 3).toLowerCase() === 'd' && one(r, 15).toLowerCase() === 'house');
  const sortBy = (rows: any[], f1: number, d1: number, f2: number, d2: number, numeric2: boolean, c = coll.compare) => [...rows].sort((a, b) => {
    let x = c(one(a, f1), one(b, f1)) * d1; if (x) return x;
    if (numeric2) { const A = one(a, f2), B = one(b, f2); x = (A === '' ? (B === '' ? 0 : -1) : B === '' ? 1 : Number(A) - Number(B)) * d2; } else x = c(one(a, f2), one(b, f2)) * d2;
    return x || a.id - b.id; }).map((r) => r.id);
  C.A2 = { find: 'State == "California" AND Party == "D" AND Chamber == "House"', count: found.length, sameCaseInsensitive: foundCI.length === found.length,
    unsortedIds: found.map((r) => r.id),
    sortDistrictAscNameAsc: sortBy(found, 14, 1, 1, 1, false), // first key numeric handled below
    rows: found.map((r) => ({ id: r.id, Name: one(r, 1), District: one(r, 14), Liberal_Composite: one(r, 7) })) };
  const byNum = (rows: any[], dir: number, tieName: number) => [...rows].sort((a, b) => { const A = one(a, 14), B = one(b, 14); let x = (A === '' ? (B === '' ? 0 : -1) : B === '' ? 1 : Number(A) - Number(B)) * dir; if (x) return x; x = coll.compare(one(a, 1), one(b, 1)) * tieName; return x || a.id - b.id; }).map((r) => r.id);
  C.A2.sortDistrictAscNameAsc = byNum(found, 1, 1); C.A2.sortDistrictDescNameDesc = byNum(found, -1, -1);
  C.A2.districtValues = [...new Set(found.map((r) => one(r, 14)))].length;
  C.A2.noMatch = { find: 'State == "Atlantis"', count: congress.rows.filter((r) => one(r, 2).toLowerCase() === 'atlantis').length };
  // A3 portal: NW Customers (TO 135) -> NW SalespersonCustomers (TO 138), rel 1: Customers::Customer(1) = SPC::Customer(2). Unsorted portal: related creation order.
  const per = cust.rows.map((p) => { const ids = joinIds([], spc, [[1, 2]], p); return { parentId: p.id, customer: one(p, 1), childIds: ids }; });
  const exact = cust.rows.map((p) => spc.rows.filter((c) => one(c, 2) !== '' && one(c, 2) === one(p, 1)).map((c) => c.id));
  C.A3 = { layoutId: 45, portalObjectId: 23, portalRows: 9, relationshipId: 1,
    caseSensitiveMatchesSame: per.every((x, i) => JSON.stringify(x.childIds) === JSON.stringify(exact[i])),
    childCountHistogram: per.reduce((h: any, x) => ((h[x.childIds.length] = (h[x.childIds.length] ?? 0) + 1), h), {}),
    noChildren: per.filter((x) => x.childIds.length === 0).map((x) => ({ parentId: x.parentId, customer: x.customer })),
    moreThan9: per.filter((x) => x.childIds.length > 9).map((x) => ({ parentId: x.parentId, customer: x.customer, childIds: x.childIds })),
    parent1: per.find((x) => x.parentId === 1), firstParents: per.slice(0, 4), orphanSpcRows: spc.rows.filter((c) => !cust.rows.some((p) => keys(one(p, 1)).some((k) => keys(one(c, 2)).includes(k)))).length };
  // A4 calc: SPC::Total Sales = Sum(NW Line Items::Extended Price) via rel 3 (LI.Customer(7)=SPC.Customer(2) AND LI.Salesperson(14)=SPC.Salesperson(1))
  const totalFor = (s: any) => { const ids = li.rows.filter((l) => { const a = keys(one(l, 7)), b = keys(one(l, 14)); return keys(one(s, 2)).some((k) => a.includes(k)) && keys(one(s, 1)).some((k) => b.includes(k)); }); return { lineItemIds: ids.map((x) => x.id), total: sum(ids.map((x) => one(x, 25))) }; };
  const pick = [1, 13, 70].map((id) => per.find((x) => x.parentId === id)!);
  C.A4 = { portalTotals: pick.map((p: any) => ({ parentId: p.parentId, rows: p.childIds.map((id: number) => { const s = spc.byId.get(id)!; const t = totalFor(s); return { spcId: id, Salesperson: one(s, 1), Customer: one(s, 2), TotalSales: t.total, lineItemCount: t.lineItemIds.length }; }) })) };
  C.A4.extendedPriceSamples = li.rows.slice(0, 3).map((r) => ({ id: r.id, ExtendedPrice: one(r, 25), UnitPrice: one(r, 22), Quantity: one(r, 23), Discount: one(r, 24) }));
  db.close();
}
// ---------- Flicks ----------
{
  const db = FmpDatabase.open(flicksPath);
  const movie = load(db, 172), title = load(db, 173), genre = load(db, 178);
  const F: any = (out.files.Flicks = {});
  const globals = db.rawGlobals(172); const constDisplay = (globals.get(21) ?? [])[0];
  F.savedGlobals = { 'MOVIE::const_alternative_gt(19)': globals.get(19), 'MOVIE::const_original_gt(20)': globals.get(20), 'MOVIE::const_display_gt(21)': globals.get(21) };
  F.idOrder = { movie: movie.inIdOrder, title: title.inIdOrder, genre: genre.inIdOrder }; F.counts = { movie: movie.rows.length, title: title.rows.length, genre: genre.rows.length };
  // rel 269: MOVIE::ID(6) = TITLE::id_movie(15) AND MOVIE::const_display_gt(21, saved global) = TITLE::type(14)
  const related = (m: any) => title.rows.filter((t) => keys(one(m, 6)).some((k) => keys(one(t, 15)).includes(k)) && keys(constDisplay ?? '').some((k) => keys(one(t, 14)).includes(k))).map((t) => t.id);
  const relTitle = (m: any) => { const ids = related(m); return ids.length ? one(title.byId.get(ids[0]), 13) : ''; };
  const typeDist: Record<string, number> = {}; for (const t of title.rows) typeDist[one(t, 14)] = (typeDist[one(t, 14)] ?? 0) + 1; F.titleTypes = typeDist;
  const relCounts: Record<number, number> = {}; for (const m of movie.rows) { const n = related(m).length; relCounts[n] = (relCounts[n] ?? 0) + 1; } F.relatedTitleCountHistogram = relCounts;
  const wordPrefix = (s: string, q: string) => s.toLowerCase().split(/[^\p{L}\p{N}']+/u).some((w) => w.startsWith(q.toLowerCase()));
  const hitsWord = movie.rows.filter((m) => related(m).some((tid) => wordPrefix(one(title.byId.get(tid), 13), 'Gray')) && one(m, 24).trim() === '2016');
  const hitsSub = movie.rows.filter((m) => related(m).some((tid) => one(title.byId.get(tid), 13).toLowerCase().includes('gray')) && one(m, 24).trim() === '2016');
  const anyTitleGray = title.rows.filter((t) => one(t, 13).toLowerCase().includes('gray')).map((t) => ({ id: t.id, title: one(t, 13), type: one(t, 14), id_movie: one(t, 15) }));
  F.A2 = { find: 'movie.TITLE~display::title contains/word-starts "Gray" AND MOVIE::year == 2016', wordPrefixIds: hitsWord.map((m) => m.id), substringIds: hitsSub.map((m) => m.id),
    matches: hitsWord.map((m) => ({ id: m.id, ID: one(m, 6), year: one(m, 24), relatedTitleIds: related(m), relatedTitle: relTitle(m), title_year: one(m, 28) })), titlesContainingGray: anyTitleGray,
    year2016Count: movie.rows.filter((m) => one(m, 24).trim() === '2016').length };
  const sortRel = (dir1: number, dir2: number, c: (a: string, b: string) => number) => [...movie.rows].sort((a, b) => { let x = c(relTitle(a), relTitle(b)); if (relTitle(a) === '' || relTitle(b) === '') x = relTitle(a) === relTitle(b) ? 0 : relTitle(a) === '' ? -1 : 1; x *= dir1; if (x) return x; const A = one(a, 24), B = one(b, 24); x = (Number(A) - Number(B)) * dir2; return x || a.id - b.id; }).map((m) => m.id);
  F.A2.sortRelatedTitleAscYearAsc = sortRel(1, 1, coll.compare); F.A2.sortRelatedTitleDescYearDesc = sortRel(-1, -1, coll.compare);
  F.A2.sortStableAcrossCollators = JSON.stringify(sortRel(1, 1, coll.compare)) === JSON.stringify(sortRel(1, 1, cpLower));
  F.A2.relatedTitleTies = (() => { const m: Record<string, number> = {}; for (const r of movie.rows) m[relTitle(r)] = (m[relTitle(r)] ?? 0) + 1; return Object.entries(m).filter(([, n]) => n > 1); })();
  F.A2.multiTitleMovies = movie.rows.filter((m) => related(m).length > 1).map((m) => ({ id: m.id, relatedTitleIds: related(m) }));
  F.A2.noMatch = { find: 'MOVIE::year == 1800', count: movie.rows.filter((m) => one(m, 24).trim() === '1800').length };
  F.A1 = { layoutId: 117, firstTwo: movie.rows.slice(0, 2).map((m) => ({ id: m.id, ID: one(m, 6), year: one(m, 24), runtime: one(m, 25), title_year: one(m, 28), title_year_display: one(m, 31), description: one(m, 23).slice(0, 60), flag_toWatch: one(m, 14), created: one(m, 8), relatedTitleIds: related(m), relatedTitle: relTitle(m) })), lastId: movie.rows.at(-1)!.id };
  // A4 value list 56 genre_ids: GENRE::ID(6) value, GENRE::name(14) display, show second only, sort by second (XML)
  const vl = genre.rows.map((r) => ({ recordId: r.id, value: one(r, 6), display: one(r, 14) })).filter((x) => x.value !== '');
  const vlSorted = [...vl].sort((a, b) => coll.compare(a.display, b.display) || a.recordId - b.recordId);
  F.A4 = { valueList56: vlSorted, valueList56DistinctValues: new Set(vl.map((x) => x.value)).size,
    savedGlobalDependentRelationship: { relationshipId: 269, global: 'MOVIE::const_display_gt (field 21, global calc "display")', savedValue: constDisplay, movie661Related: movie.byId.get(661) ? related(movie.byId.get(661)) : null },
    focusGlobalOnLayout31: { 'FOCUS::g_wv_demo_genre_id(114)': db.rawGlobals(129).get(114) } };
  db.close();
}
fs.writeFileSync(outPath, JSON.stringify(out, null, 1));
console.log('ok');
