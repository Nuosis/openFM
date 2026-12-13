#!/usr/bin/env python3
"""C1b B0: every <Calculation><Text> in a FileMaker XML export, keyed by its owner, as an independent site census.

usage: python3 ops/client-cases/c1b_xml_calcs.py <export.xml> <out.json>
Owner keys match c1b-inventory.ts: F:<table>:<field>, O:<layout>:<object>, L:<layout>, S:<script>:<stepIndex>,
M:<customMenu>.
Texts are FileMaker's own decompiled formulas (FMSaveAsXML 2.3.0.0); compared after removing all whitespace.
"""
import hashlib, json, re, sys
import xml.etree.ElementTree as ET

src, out = sys.argv[1], sys.argv[2]
root = ET.parse(src).getroot()
parent = {c: p for p in root.iter() for c in p}

def ancestors(e):
    while e in parent:
        e = parent[e]
        yield e

def owner(calc):
    step = layout = obj = field = table = script = menu = None
    role = []
    for a in ancestors(calc):
        t = a.tag
        role.append(t)
        if t == 'Step' and step is None: step = a.get('index')
        elif t == 'LayoutObject' and obj is None: obj = a.get('id')
        elif t == 'Layout' and layout is None: layout = a.get('id')
        elif t == 'Field' and field is None and a.get('fieldtype') is not None: field = a.get('id')
        elif t in ('FieldsForTable', 'FieldCatalog') and table is None:
            ref = a.find('BaseTableReference')
            table = ref.get('id') if ref is not None else None
        elif t == 'CustomMenu' and menu is None: menu = a.get('id')
        elif t == 'Script' and script is None:
            ref = a.find('ScriptReference')
            script = ref.get('id') if ref is not None else a.get('id')
    if menu is not None: return f'M:{menu}', role[:4]
    if field and table: return f'F:{table}:{field}', role[:4]
    if layout and obj: return f'O:{layout}:{obj}', role[:4]
    if layout: return f'L:{layout}', role[:4]
    if script is not None and step is not None: return f'S:{script}:{step}', role[:4]
    return 'other', role[:6]

norm = lambda s: re.sub(r'\s+', '', s)
sites = []
for calc in root.iter('Calculation'):
    t = calc.find('Text')
    key, path = owner(calc)
    text = t.text if t is not None and t.text is not None else None
    sites.append({'ownerKey': key, 'context': path, 'hasText': text is not None,
                  'norm': norm(text) if text is not None else None,
                  'sha256': hashlib.sha256(text.encode()).hexdigest() if text is not None else None})
charts = [{'layoutObject': (parent[c].get('id') if c in parent else None), 'empty': len(list(c)) == 0} for c in root.iter('Chart')]
json.dump({'source': src, 'calculations': sites, 'chartElements': charts}, open(out, 'w'), indent=1, ensure_ascii=False)
print(src, len(sites), 'calculations;', sum(1 for s in sites if not s['hasText']), 'without text;', len(charts), 'Chart elements')
