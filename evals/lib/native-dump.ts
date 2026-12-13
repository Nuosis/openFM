// Independent native-record oracle for the evals: reads stored text with the handoff repository's reader
// (<upstream-reader>/engine, not this repo's vendored copy or any src/ module). That reader's
// record API turns stored CR into LF, so this dump walks the record chunks itself with the engine's chunk and SCSU
// primitives and decodes each value exactly (CR and CRLF kept), the way the record layout is documented there
// (records.ts: short values as kv/segment chunks, long values as ordered parts one level deeper, key 252 = meta).
// usage: node native-dump.ts <readerIndex.ts> <file.fmp12> <table>=<field>,<field> ...
import { dirname, join } from 'node:path';

const [readerPath, file, ...specs] = process.argv.slice(2);
const { FmpDatabase } = await import(readerPath);
const { pathInt, pathValue } = await import(join(dirname(readerPath), 'chunks.ts'));
const { scsu } = await import(join(dirname(readerPath), 'scsu.ts'));
const exact = (raw: Uint8Array): string => scsu(raw, Infinity, 0x5a).text;

function fieldKey(key: number, wide: boolean, ids: Set<number>): [number, number] | undefined {
  if (ids.has(key)) return [key, 1];
  if (wide && key >= 0x80) {
    const field = (key - 0x80) >> 8;
    const rep = (key - 0x80) & 0xff;
    if (ids.has(field) && rep >= 1) return [field, rep];
  }
  return undefined;
}

type Rec = { id: number; values: Map<number, string[]> };
function* records(f: any, tableId: number, ids: Set<number>): Generator<Rec> {
  let current: Rec | undefined;
  let longKey: string | undefined;
  let longParts = new Map<number, Uint8Array>();
  let longTarget: [number, number] | undefined;
  let seen = false;
  const set = (rec: Rec, [field, rep]: [number, number], text: string) => {
    let reps = rec.values.get(field);
    if (!reps) rec.values.set(field, (reps = []));
    while (reps.length < rep) reps.push('');
    reps[rep - 1] = text;
  };
  const flush = () => {
    if (current && longTarget && longParts.size) {
      const keys = [...longParts.keys()].sort((a, b) => a - b);
      const buf = new Uint8Array(keys.reduce((n, k) => n + longParts.get(k)!.length, 0));
      let at = 0;
      for (const k of keys) { buf.set(longParts.get(k)!, at); at += longParts.get(k)!.length; }
      set(current, longTarget, exact(buf));
    }
    longKey = undefined;
    longTarget = undefined;
    longParts = new Map();
  };
  for (const { path, chunk } of f.chunks(undefined, [tableId, 5])) {
    const top = path.length ? pathValue(path[0]) : undefined;
    if (top !== tableId) {
      if (seen && top !== undefined && top > tableId) break;
      continue;
    }
    seen = true;
    if (path.length < 3 || pathValue(path[1]) !== 5) continue;
    const recordId = pathInt(path[2]);
    if (recordId === undefined) continue;
    if (!current || current.id !== recordId) {
      flush();
      if (current) yield current;
      current = { id: recordId, values: new Map() };
    }
    if (path.length === 3) {
      flush();
      if (chunk.type === 'kv') {
        if (!chunk.wide && chunk.key === 252) continue;
        const t = fieldKey(chunk.key, chunk.wide, ids);
        if (t) set(current, t, exact(chunk.data));
      } else if (chunk.type === 'segment') {
        const t = fieldKey(chunk.index, chunk.wide, ids);
        if (t) set(current, t, exact(chunk.data));
      }
    } else if (path.length === 4) {
      const seg = path[3];
      const id = `${seg.length}:${pathValue(seg)}`;
      if (id !== longKey) {
        flush();
        longKey = id;
        const v = pathValue(seg);
        longTarget = v === undefined ? undefined : fieldKey(v, seg.length === 2, ids);
      }
      if (chunk.type === 'kv' && chunk.key >= 1) longParts.set(chunk.key, chunk.data);
      else if (chunk.type === 'segment' && chunk.index >= 1) longParts.set(chunk.index, chunk.data);
    }
  }
  flush();
  if (current) yield current;
}

const db = FmpDatabase.open(file);
const out: Record<string, { id: number; values: Record<string, string[]> }[]> = {};
for (const spec of specs) {
  const [tableName, fieldList] = spec.split('=');
  const table = db.schema.tables.find((t: { name: string }) => t.name === tableName);
  if (!table) throw new Error(`no table ${tableName}`);
  const wanted = fieldList.split(',').map((n) => {
    const fld = table.fields.find((x: { name: string }) => x.name === n);
    if (!fld) throw new Error(`no field ${tableName}::${n}`);
    return fld;
  });
  const ids = new Set<number>(table.fields.map((x: { id: number }) => x.id));
  out[tableName] = [];
  for (const r of records(db.file, table.id, ids)) {
    const values: Record<string, string[]> = {};
    for (const fld of wanted) values[fld.name] = r.values.get(fld.id) ?? [];
    out[tableName].push({ id: r.id, values });
  }
}
db.close();
process.stdout.write(JSON.stringify(out));
