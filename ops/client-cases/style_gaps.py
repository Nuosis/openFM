#!/usr/bin/env python3
"""C1b B1b: join native style gaps (style-gaps.ts) with FileMaker's own CSS from the Save-as-XML exports.

usage (repo root): python3 ops/client-cases/style_gaps.py fixtures/runs/c1b-b0 fixtures/runs/cp0-oracle evidence/client-style-gaps.json
For each native property id: occurrences, sample values, and the CSS properties FileMaker declares in the same block
(theme `<element>:<state> .<part>` or object `self:<state> .<part>` LocalCSS) that the decoder did not produce.
`noCounterpart` counts object occurrences whose FileMaker CSS block declares nothing beyond the decoded properties:
FileMaker's own CSS serialization has no counterpart for the property there.
"""
import collections, json, re, sys
import xml.etree.ElementTree as ET

runs, oracle, out = sys.argv[1:4]
STD_ALIASES = {'text-decoration': 'text-decoration-line'}

def blocks(css):
    res = {}
    for m in re.finditer(r'(?:^|\n)\s*([a-z_]+):([a-z]+) \.([a-z_0-9]+)\s*\{([^}]*)\}', css):
        d = {}
        for x in m.group(4).split(';'):
            if ':' in x:
                k, v = x.split(':', 1); d[k.strip()] = v.strip()
        res[f'{m.group(1)}:{m.group(2)} .{m.group(3)}'] = d
    return res

def uncovered(decl, decoded):
    dec = set(decoded) | {STD_ALIASES.get(k, k) for k in decoded}
    # The decoder writes `--fm-*` custom properties for FileMaker's `-fm-*` ones and "background-image" for both forms.
    dec |= {k.replace('--fm-', '-fm-') for k in decoded}
    return {k: v for k, v in decl.items() if k not in dec and STD_ALIASES.get(k, k) not in dec and k not in ('box-sizing',) or k == 'box-sizing' and 'box-sizing' not in dec}

stats = collections.defaultdict(lambda: {'themeOccurrences': 0, 'objectOccurrences': 0, 'values': collections.Counter(), 'themeCooccurrence': collections.Counter(), 'objectCooccurrence': collections.Counter(), 'noCounterpart': 0, 'states': collections.Counter(), 'parts': collections.Counter(), 'samples': []})
for f in ['Charts', 'Flicks']:
    g = json.load(open(f'{runs}/{f}.stylegaps.json'))
    root = ET.parse(f'{oracle}/{f}.xml').getroot()
    theme_css = {}
    for t in root.iter('Theme'):
        c = t.find('CSS')
        theme_css[int(t.get('id'))] = blocks(c.text or '') if c is not None else {}
    obj_css = {}
    for lay in root.iter('Layout'):
        for o in lay.iter('LayoutObject'):
            lc = o.find('LocalCSS')
            if lc is not None and (lc.text or '').strip():
                obj_css[(int(lay.get('id')), int(o.get('id')))] = blocks(lc.text)
    for e in g['themeGaps']:
        s = stats[e['id']]
        s['themeOccurrences'] += 1; s['values'][json.dumps(e['value'], sort_keys=True)] += 1; s['states'][e['state'] or 1] += 1; s['parts'][e['part'] or 1] += 1
        decl = theme_css.get(e['theme'], {}).get(e['selector'] or '')
        if decl is not None:
            for k in uncovered(decl, e['decodedKeys']): s['themeCooccurrence'][k] += 1
    for e in g['objectGaps']:
        s = stats[e['id']]
        s['objectOccurrences'] += 1; s['values'][json.dumps(e['value'], sort_keys=True)] += 1; s['states'][e['state'] or 1] += 1; s['parts'][e['part'] or 1] += 1
        decl = obj_css.get((e['layoutId'], e['objectId']), {}).get(e['selector'])
        if decl is None:
            continue
        unc = uncovered(decl, e['decodedKeys'])
        for k in unc: s['objectCooccurrence'][k] += 1
        if not unc: s['noCounterpart'] += 1
        if len(s['samples']) < 3: s['samples'].append({'file': f, 'layoutId': e['layoutId'], 'objectId': e['objectId'], 'value': e['value'], 'fileMakerCss': decl})
res = []
for pid, s in sorted(stats.items()):
    res.append({'propertyId': pid, 'themeOccurrences': s['themeOccurrences'], 'objectOccurrences': s['objectOccurrences'], 'noCounterpartObjectOccurrences': s['noCounterpart'],
                'states': dict(s['states']), 'parts': dict(s['parts']), 'values': dict(s['values'].most_common(5)),
                'themeCooccurringCss': dict(s['themeCooccurrence'].most_common(5)), 'objectCooccurringCss': dict(s['objectCooccurrence'].most_common(5)), 'samples': s['samples']})
json.dump({'schema': 'fm-rebuild/client-style-gaps/1', 'captured': '2026-12-11 PDT', 'capturedBy': 'Opus 5.5 worker W3 (fmr-C1b-B1b)',
           'method': __doc__.strip(), 'properties': res}, open(out, 'w'), indent=1)
print(len(res), 'property ids')
