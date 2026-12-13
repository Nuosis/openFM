const R = '<upstream-reader>/engine/packages/fmp12/src/index.ts';
const { FmpDatabase, buildTree } = await import(R);
const hex = (b?: Uint8Array) => (b ? Buffer.from(b).toString('hex') : null);
const out: any = {};
for (const path of process.argv.slice(2)) {
  const db = FmpDatabase.open(path);
  const root = buildTree(db.file, () => true, db.file.catalogChunks());
  const sets = root.child(23, 2, 5);
  const res: any[] = [];
  for (const [id, n] of sets.numbered()) {
    const c9 = n.child(9);
    res.push({ id, name: n.name ?? null,
      kv: Object.fromEntries([...n.kv].map(([k, v]) => [k, hex(v)])),
      children: [...n.children.keys()],
      child9: c9 ? { kv: Object.fromEntries([...c9.kv].map(([k, v]) => [k, hex(v)])), children: [...c9.children.keys()], kvLong: c9.kvLong.length } : null,
      child5: n.child(5)?.numbered().map(([t]) => t) ?? null,
    });
  }
  const reader = db.schema.privilegeSets.map((p: any) => ({ id: p.id, name: p.name, layouts: p.layouts, valueLists: p.valueLists, scripts: p.scripts, records: p.records, undecoded: p.undecoded ?? [] }));
  out[path.split('/').pop()!] = { raw: res, reader, accounts: db.schema.accounts.map((a: any) => ({ id: a.id, privilegeSetId: a.privilegeSetId, external: !!a.external, inactive: !!a.inactive })) };
  db.close();
}
console.log(JSON.stringify(out, null, 1));
