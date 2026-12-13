// C1b B1b derivation: every native style property the vendor decoder leaves unconverted, with its value, scope and
// the CSS keys the decoder did produce for the same rule. Run on a COPY:
//   node --no-warnings ops/client-cases/style-gaps.ts <copy.fmp12> <dbName> <out.json>
// Joined with FileMaker's own CSS (Save-as-XML) by ops/client-cases/style_gaps.py.
import { writeFileSync } from 'node:fs';
const ENGINE = '<upstream-reader>/engine/packages/fmp12/src/index.ts';
const { FmpDatabase, readThemes, readLayoutDesigns, withStyleProbe, STYLE_PARTS, STYLE_STATES, STYLE_ELEMENTS } = await import(ENGINE);
const [path, dbName, out] = process.argv.slice(2);
const db = FmpDatabase.open(path);
const themeGaps: any[] = [];
const themes = withStyleProbe(() => readThemes(db.file), (g: any) => { if (!g.known && g.theme !== undefined) themeGaps.push({ id: g.id, value: g.value, theme: g.theme, element: g.element, part: g.part, state: g.state }); });
const ruleKeys = (rules: any[], part: number, state: number) => Object.keys(rules.find((r: any) => r.part === part && r.state === state)?.css ?? {});
for (const g of themeGaps) {
  const t = themes.find((x: any) => x.id === g.theme);
  const rules = g.element?.length === 1 ? t?.defaults[g.element[0]] ?? [] : [];
  g.selector = g.element?.length === 1 ? `${STYLE_ELEMENTS[g.element[0]] ?? g.element[0]}:${STYLE_STATES[g.state ?? 1] ?? g.state} .${STYLE_PARTS[g.part ?? 1] ?? g.part}` : null;
  g.decodedKeys = ruleKeys(rules, g.part ?? 1, g.state ?? 1);
}
const objectGaps: any[] = [];
for (const l of db.schema.layouts) {
  const local: any[] = [];
  const d = withStyleProbe(() => readLayoutDesigns(db.file, db.schema, new Set([l.id])), (g: any) => { if (!g.known && g.theme === undefined && g.object !== undefined) local.push(g); });
  const objs = new Map<number, any>();
  const walk = (os: any[]) => { for (const o of os) { objs.set(o.id, o); walk(o.children ?? []); } };
  walk(d.layouts[0]?.objects ?? []);
  const seen = new Set<string>();
  for (const g of local) {
    const k = `${g.object}|${g.id}|${g.part}|${g.state}`;
    if (seen.has(k)) continue;
    seen.add(k);
    objectGaps.push({ layoutId: l.id, objectId: g.object, id: g.id, value: g.value, part: g.part, state: g.state, selector: `self:${STYLE_STATES[g.state ?? 1] ?? g.state} .${STYLE_PARTS[g.part ?? 1] ?? g.part}`, decodedKeys: ruleKeys(objs.get(g.object)?.style?.rules ?? [], g.part ?? 1, g.state ?? 1) });
  }
}
writeFileSync(out, JSON.stringify({ file: dbName, themeGaps, objectGaps }));
db.close();
console.log(dbName, 'theme gaps', themeGaps.length, 'object gaps', objectGaps.length);
