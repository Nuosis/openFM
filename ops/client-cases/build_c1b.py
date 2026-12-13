#!/usr/bin/env python3
"""C1b B0 builder: evidence/client-function-coverage.json and evidence/client-c1b-cases.json.

Run from the repo root after ops/client-cases/run-c1b.sh produced fixtures/runs/c1b-b0/{Charts,Flicks}.{sites,xmlcalcs}.json.
Reader sites and XML calculations are joined per owner key; XML calculations the reader does not expose are added
to the denominator as 'unknown' sites, never dropped.
"""
import collections, hashlib, json, re
import xml.etree.ElementTree as ET

R = 'fixtures/runs/c1b-b0/'
FILES = ['Charts', 'Flicks']
norm = lambda s: re.sub(r'\s+', '', s or '')
caps = open('src/calc/capabilities.ts').read()
IMPLEMENTED = set(re.findall(r"'(\w+)'", re.search(r'export const FUNCTIONS = new Set\(\[(.*?)\]\)', caps).group(1)))
GETS = set(re.findall(r"'(\w+)'", re.search(r'export const GET_PARAMS = new Set\(\[(.*?)\]\)', caps).group(1)))
SUMMARIES = {'total', 'count', 'minimum', 'maximum', 'average'}

SEMANTICS = {
    'Sum': 'exact decimal sum of non-empty values; related field = every related record (all repetitions unless Field[n]); multi-hop via unique path',
    'Count': 'count of non-empty values, same reach as Sum',
    'If': 'boolean test (number non-zero), 2 or 3 arguments', 'Case': 'first true test, optional default',
    'IsEmpty': 'null or empty text', 'Abs': 'decimal absolute value', 'Int': 'truncate toward zero',
    'Length': 'Unicode code points', 'Upper': 'locale-independent upper case', 'Lower': 'locale-independent lower case', 'Trim': 'leading/trailing spaces only',
    'Get(AccountPrivilegeSetName)': "principal's own privilege-set name", 'Get(WindowMode)': '0 (Browse); client never changes mode',
    'Summary:total': 'exact total over the full found set', 'Summary:count': 'non-empty count over the found set',
    'Summary:minimum': 'number fields', 'Summary:maximum': 'number fields', 'Summary:average': 'exact when terminating, else refused',
}
SCENARIO = {'stored-result': ['B-FIDELITY'], 'global-saved': ['B-CALC', 'B-FIDELITY'], 'unstored-evaluated': ['B-CALC'], 'summary': ['B-SUM'],
            'hide': ['B-COND'], 'conditional-format': ['B-COND'], 'tooltip': ['B-COND'], 'placeholder': ['B-COND'], 'chart': ['B-CHART'],
            'tab-label': ['B-STYLE'], 'auto-enter': ['B-INSPECT'], 'validation': ['B-INSPECT'], 'script-step': ['B-INSPECT'], 'button-step': ['B-INSPECT', 'B-READONLY'],
            'trigger-parameter': ['B-INSPECT', 'B-READONLY'], 'custom-menu': ['B-INSPECT'], 'web-viewer-url': ['B-READONLY'], 'portal-filter': ['B-CALC'],
            'button-label': ['B-COND'], 'button-active-segment': ['B-COND'], 'xml-only': ['B-INSPECT']}

def xml_role(c):
    k = c['ownerKey'][0]
    ctx = ' '.join(c['context'])
    if k == 'M': return 'custom-menu'
    if k == 'S': return 'script-step'
    if k == 'F': return 'auto-enter' if 'AutoEnter' in ctx else 'validation' if 'Validation' in ctx else 'field-calculation'
    if k == 'O': return 'layout-object'
    return 'other'

files, all_sites, theme_xml = {}, [], {}
for f in FILES:
    d = json.load(open(R + f + '.sites.json'))
    x = json.load(open(R + f + '.xmlcalcs.json'))
    files[f] = d
    by_key = collections.defaultdict(list)
    for c in x['calculations']:
        if c['hasText']: by_key[c['ownerKey']].append(c)
    used = set()
    for s in d['sites']:
        if s['role'] == 'chart':
            s['xml'] = 'not-in-export'  # FMSaveAsXML writes empty <Chart> elements (50 in Charts)
        else:
            n = '"' + norm(s.get('labelText')) + '"' if s['role'] == 'tab-label' else norm(s.get('text')) if 'text' in s else None
            cands = by_key.get(s['ownerKey'], [])
            hit = next((c for c in cands if id(c) not in used and c['norm'] == n), None) if n is not None else None
            hit_ci = None if hit or n is None else next((c for c in cands if id(c) not in used and c['norm'].lower() == n.lower()), None)
            if hit: used.add(id(hit)); s['xml'] = 'match'
            elif hit_ci: used.add(id(hit_ci)); s['xml'] = 'match-case-insensitive'
            elif n is None: s['xml'] = 'no-formula-text'
            elif cands: s['xml'] = 'differs'
            else: s['xml'] = 'absent-or-no-text-in-export'
            if s['role'] == 'tab-label' and s['xml'] == 'match':
                s['status'], s['reason'] = 'supported', None  # XML confirms a pure string literal equal to the decoded label
        s.pop('reason', None) if s.get('reason') is None else None
        all_sites.append(s)
    # XML calculations no reader site accounts for: undecodable by the native reader, kept in the denominator.
    for c in x['calculations']:
        if c['hasText'] and id(c) not in used and c['ownerKey'] != 'other':
            all_sites.append({'siteId': f"{f}:xml-only:{c['ownerKey']}:{c['sha256'][:12]}", 'file': f, 'fileSha256': d['sha256'], 'role': 'xml-only',
                              'xmlRole': xml_role(c), 'ownerKey': c['ownerKey'], 'decoded': False, 'formulaSha256': c['sha256'], 'xml': 'xml-only',
                              'status': 'unknown', 'reason': 'not-exposed-by-native-reader'})
        elif not c['hasText'] and c['ownerKey'] != 'other':
            pass  # DDRREF-only calculation elements (text elsewhere or none): counted in xmlCensus below
    root = ET.parse(f'fixtures/runs/cp0-oracle/{f}.xml').getroot()
    theme_xml[f] = {t.get('id'): {'display': t.get('Display'), 'name': t.get('name'), 'sha256': hashlib.sha256(ET.tostring(t)).hexdigest()} for t in root.iter('Theme')}
    files[f]['xmlCensus'] = {'calculationElements': len(x['calculations']), 'withText': sum(1 for c in x['calculations'] if c['hasText']), 'chartElements': len(x['chartElements']), 'chartElementsEmpty': sum(1 for c in x['chartElements'] if c['empty'])}

# ---- totals ----
def tally(sites):
    st = collections.Counter(s['status'] for s in sites)
    return {'sites': len(sites), 'supported': st['supported'], 'refused': st['refused'], 'unknown': st['unknown']}
totals = {'all': tally(all_sites)}
for f in FILES: totals[f] = tally([s for s in all_sites if s['file'] == f])
by_role = collections.defaultdict(list)
for s in all_sites: by_role[s['role']].append(s)
totals['byRole'] = {r: tally(v) for r, v in sorted(by_role.items())}
totals['presentationEvaluated'] = tally([s for s in all_sites if s['role'] in ('stored-result', 'global-saved', 'unstored-evaluated', 'summary', 'hide', 'conditional-format', 'tooltip', 'placeholder', 'chart', 'tab-label', 'portal-filter')])
totals['literalOnly'] = sum(1 for s in all_sites if s.get('usage', {}).get('literalOnly'))
totals['undecodable'] = sum(1 for s in all_sites if s['status'] == 'unknown')

# ---- per-function ledger ----
rows = {}
def add(name, kind, s):
    key = (name, s['role'])
    r = rows.setdefault(key, {'function': name, 'kind': kind, 'context': s['role'], 'siteIds': [], 'statusCounts': collections.Counter(), 'contextUnreproducible': 0})
    r['siteIds'].append(s['siteId']); r['statusCounts'][s['status']] += 1
    if 'nondeterministic-or-session' in s.get('flags', []): r['contextUnreproducible'] += 1
for s in all_sites:
    u = s.get('usage') or {}
    for fn in u.get('functions', []): add(fn, 'summary' if fn.startswith('Summary:') else 'function', s)
    for g in u.get('getParams', []): add(f'Get({g})', 'get', s)
    if u.get('literalOnly') and s['role'] not in ('summary',): add('(literal only)', 'literal', s)
ledger = []
for (name, role), r in sorted(rows.items()):
    impl = name in IMPLEMENTED or (name.startswith('Get(') and name[4:-1] in GETS) or (name.startswith('Summary:') and name.split(':')[1] in SUMMARIES and ':running' not in name) or name == '(literal only)'
    sc = r['statusCounts']
    ledger.append({
        'function': name, 'kind': r['kind'], 'context': role, 'implemented': impl,
        'semantics': SEMANTICS.get(name, 'literal values only' if name == '(literal only)' else None),
        'remainingShapes': None if impl else 'not implemented (no admitted semantics)',
        'evidenceSource': 'native-reader formula text (engine 907e8f9); FileMaker XML text where the export carries it',
        'expectedValueDerivation': {'stored-result': 'persisted stored result (B5, target withheld)', 'global-saved': 'saved global value',
                                    'unstored-evaluated': 'independent recomputation from native rows', 'summary': 'independent aggregate over frozen found set',
                                    'chart': 'independent series derivation (B6, if admitted)'}.get(role, 'not evaluated (inspection only)'),
        'sites': len(r['siteIds']), 'supportedSites': sc['supported'], 'refusedSites': sc['refused'], 'unknownSites': sc['unknown'],
        'matched': None, 'mismatched': None, 'unsupported': sc['refused'] + sc['unknown'], 'contextUnreproducible': r['contextUnreproducible'],
        'scenarioIds': SCENARIO.get(role, []), 'owner': 'W3', 'siteIdList': r['siteIds'],
    })
fn_names = {l['function'] for l in ledger if l['kind'] in ('function', 'get', 'summary')}
func_totals = {'distinctFunctionsGetsSummariesUsed': len(fn_names),
               'implemented': len({l['function'] for l in ledger if l['implemented'] and l['kind'] != 'literal'}),
               'notImplemented': len({l['function'] for l in ledger if not l['implemented']}),
               'implementedButUnused': sorted(IMPLEMENTED - fn_names) + [f'Get({g})' for g in sorted(GETS) if f'Get({g})' not in fn_names]}

def compact(s):
    out = {k: v for k, v in s.items() if k not in ('text',)}
    if 'text' in s and s['role'] not in ('script-step', 'custom-menu'):
        out['text'] = s['text']
    return out

coverage = {
    'schema': 'fm-rebuild/client-function-coverage/1', 'packet': 'C1b B0 (docs/C1B-PLAN.md §3)', 'captured': '2026-12-11 PDT', 'capturedBy': 'Opus 5.5 worker W3 (fmr-C1b-B0)',
    'provenance': {
        'sites': 'ops/client-cases/c1b-inventory.ts on copies (engine reader 907e8f9, read-only); status = this repo\'s src/calc/capabilities.ts binder at the capture commit (an implementation statement, not FileMaker behaviour)',
        'xml': 'ops/client-cases/c1b_xml_calcs.py over FMSaveAsXML exports fixtures/runs/cp0-oracle/{Charts,Flicks}.xml (CP0, sha256 in evidence/client-read-cases.json)',
        'statusMeaning': {'supported': 'binds within the current evaluator allowlist in its evaluation context (or summary mode admitted)', 'refused': 'decoded, but outside the allowlist, write-time/script/menu-only, or missing context', 'unknown': 'not decoded (undecoded tokens, parse error, or present only in FileMaker XML)'},
        'inputs': {f: files[f]['sha256'] for f in FILES}, 'xmlCensus': {f: files[f]['xmlCensus'] for f in FILES},
        'implementedFunctions': sorted(IMPLEMENTED), 'implementedGetParameters': sorted(GETS), 'admittedSummaryModes': sorted(SUMMARIES),
    },
    'totals': {'formulaSites': totals, 'functions': func_totals},
    'ledger': ledger,
    'sites': [compact(s) for s in all_sites],
}
json.dump(coverage, open('evidence/client-function-coverage.json', 'w'), indent=1, ensure_ascii=False)

# ---- held-out records (frozen before implementation) ----
def split(ids):
    ids = sorted(ids)
    dev = ids[:3]
    held = []
    for k in range(1, 6):
        if ids:
            x = ids[min(len(ids) - 1, (k * len(ids)) // 6)]
            if x not in dev and x not in held: held.append(x)
    return {'development': dev, 'heldOut': held, 'count': len(ids)}
calc_tables = collections.defaultdict(set)
for s in all_sites:
    if s['role'] in ('stored-result', 'unstored-evaluated', 'summary', 'global-saved') and 'owner' in s: calc_tables[s['file']].add(s['owner']['tableId'])
held = {f: {str(t): {**split(files[f]['recordIds'][str(t)]), 'table': next(x['name'] for x in [] ) if False else None} for t in sorted(calc_tables[f])} for f in FILES}
for f in FILES:
    for t in held[f]: held[f][t].pop('table')

charts = files['Charts']['chartObjects']
site_by_id = {s['siteId']: s for s in all_sites}
def sites_of(f, role, pred=lambda s: True): return [s['siteId'] for s in all_sites if s['file'] == f and s['role'] == role and pred(s)]

cases = {
    'schema': 'fm-rebuild/client-c1b-cases/1', 'packet': 'C1b B0', 'captured': '2026-12-11 PDT', 'capturedBy': 'Opus 5.5 worker W3 (fmr-C1b-B0)',
    'status': 'frozen before B1-B6 implementation; C1a cases (evidence/client-read-cases.json) unchanged',
    'inputs': {f: {'path': f'fixtures/inputs/{f}.fmp12', 'sha256': files[f]['sha256']} for f in FILES},
    'heldOutRecords': {'rule': 'per table with calculation/summary sites: ascending native record ids; development = first 3; held out = ids at index floor(k*n/6), k=1..5, excluding development. Frozen 2026-12-11 before any C1b implementation.', 'tables': held},
    'B1': {'themes': {
        'Charts': [{**t, 'xml': theme_xml['Charts'].get(str(t['id']))} for t in files['Charts']['themes'] if t['id'] in (1, 5)],
        'Flicks': [{**t, 'xml': theme_xml['Flicks'].get(str(t['id']))} for t in files['Flicks']['themes'] if t['id'] in (6, 7)]},
        'layoutPairs': {'Charts': [31, 45], 'Flicks': [117, 115]},
        'note': 'Flicks theme 7 (minimal_developer) is referenced by no layout; every Flicks layout uses theme 6. "Referenced accessible theme only" means theme 7 is not servable: B1 Flicks has one theme, and two differently themed Flicks layouts do not exist (blocker C1B-0-1).'},
    'B2': {
        'targets': {
            'multiHop': sites_of('Charts', 'unstored-evaluated'),
            'stdev': ['Charts:stored-result:132/31', 'Charts:stored-result:132/32'],
            'list': ['Flicks:unstored-evaluated:129/99'],
            'indexedGlobalRepetitions': [f'Flicks:unstored-evaluated:136/{i}' for i in (38, 39, 40, 41, 42)],
            'recordNumberFoundCount': ['Flicks:unstored-evaluated:183/24', 'Flicks:unstored-evaluated:183/25'],
            'summaries': sites_of('Charts', 'summary'),
            'globalCalculations': sites_of('Flicks', 'global-saved'),
        },
        'namedLimitations': {
            'Flicks:stored-result:136/49': 'container attribute (GetContainerAttribute) - container size cannot be guessed',
            'Flicks:stored-result:178/24': 'Get ( AccountName ) stored historically - context-unreproducible',
            'deletedReferences': [s['siteId'] for s in all_sites if 'deleted-reference' in s.get('flags', [])],
            'sessionVariables': [s['siteId'] for s in all_sites if 'global-session-variable' in s.get('flags', []) and s['role'] in ('unstored-evaluated', 'stored-result')],
        },
        'negativeCases': ['missing field/global reference (deleted references above)', 'computed repetition FOCUS::x_rep[index] until indexed repetition is admitted', 'nonterminating average (Congress Comp_* averages over California/D/House)', 'number-field stored text (Congress District AL, ratings *) never coerced'],
    },
    'B3': {'public': {'layoutId': 115, 'objectId': 217, 'conditional': 'Flicks:conditional-format:115/217/1', 'hide': 'Flicks:hide:115/217', 'tooltip': 'Flicks:tooltip:115/217',
                      'otherHides': ['Flicks:hide:31/23', 'Flicks:hide:31/24'], 'otherTooltips': sites_of('Flicks', 'tooltip') + sites_of('Charts', 'tooltip'), 'placeholder': sites_of('Flicks', 'placeholder')},
           'visibleRuleFixture': 'not in public files: the only conditional rule (115/217) sits on an object whose hide condition may suppress it; a visible true/false rule needs the generated fixture (C1B-PLAN §5) - blocker C1B-0-2'},
    'B4': {'admissionTuple': 'docs/client-c1b-compatibility.md §4 (W1 to sign)',
           'positiveTargets': {'field': {'file': 'Charts', 'tableId': 135, 'fieldId': 2}, 'calculation': {'file': 'Charts', 'tableId': 138, 'fieldId': 3}, 'storedCalculation': {'file': 'Charts', 'tableId': 132, 'fieldId': 31},
                               'relationship': [{'file': 'Charts', 'id': 3}, {'file': 'Flicks', 'id': 269}], 'layout': [{'file': 'Charts', 'id': 45}, {'file': 'Flicks', 'id': 115}],
                               'valueList': {'file': 'Flicks', 'id': 56}, 'script': [{'file': 'Charts', 'id': 6, 'name': 'Show House'}, {'file': 'Flicks', 'id': 435}],
                               'partialDecode': [{'file': 'Charts', 'site': next((s['siteId'] for s in all_sites if s['file'] == 'Charts' and s['status'] == 'unknown' and s['role'] == 'chart'), None)}, {'file': 'Flicks', 'note': 'xml-only custom-menu/script calculations not exposed by the reader'}]},
           'tableQualifiedCollision': {'note': 'field id 2 exists in several Charts tables (e.g. 135/2 Total Sales, 138/2 Customer): an unqualified fieldId must be refused'},
           'negativeTargets': ['record-only principal: generated fixture view-only account (C1B-PLAN §5) - public files have none (blocker C1B-0-3)', 'forged ids: Charts field 135/999, layout 999999, script 999', 'cross-file: Flicks ids under a Charts binding']},
    'B5': {'storedCalculations': [{'siteId': s['siteId'], 'tableId': s['owner']['tableId'], 'fieldId': s['owner']['fieldId'], 'formulaSha256': s.get('formulaSha256'), 'status': s['status'], 'reason': s.get('reason'),
                                   'records': len(files[s['file']]['recordIds'][str(s['owner']['tableId'])]), 'xml': s.get('xml')} for s in all_sites if s['role'] == 'stored-result'],
           'globalCalculations': [{'siteId': s['siteId'], 'formulaSha256': s.get('formulaSha256'), 'xml': s.get('xml')} for s in all_sites if s['role'] == 'global-saved'],
           'exclusionsFrozen': {'Flicks:stored-result:178/24': 'context-unreproducible (historical Get(AccountName))', 'Flicks:stored-result:136/49': 'container-dependent'},
           'note': 'Charts Congress 31/32 (StDev) are the only non-constant deterministic stored targets; Flicks 129/101 and 183/29 are the constant 1 (insufficient alone for a fidelity claim).'},
    'B6': {'chartObjects': charts,
           'distribution': dict(collections.Counter(f"{c['type']}/{c['source']}{'/grouped' if c['grouped'] else ''}" for c in charts)),
           'xmlCrossCheck': 'not possible: FMSaveAsXML 2.3.0.0 writes all 50 <Chart> elements empty, so chart structure has native-reader evidence only',
           'nondeterministic': sorted({f"{s['owner']['layoutId']}/{s['owner']['objectId']}" for s in all_sites if s['file'] == 'Charts' and s['role'] == 'chart' and 'nondeterministic-or-session' in s.get('flags', [])}),
           'executeSql': sorted({f"{s['owner']['layoutId']}/{s['owner']['objectId']}" for s in all_sites if s['file'] == 'Charts' and s['role'] == 'chart' and 'ExecuteSQL' in s.get('usage', {}).get('functions', [])}),
           'readerHideMisreadOnCharts': [f"{c['layoutId']}/{c['objectId']}" for c in charts if c['readerHideIsChartSlot']],
           'candidateSimplest': 'record-source charts whose series/categories are literal or stored-field formulas (e.g. Demo layout 5 objects 12, 15); found-set charts 36/52-54, 39/40, 51/46 and related 45/32 for context changes',
           'decision': json.load(open('evidence/client-c1b-cases.json'))['B6']['decision'] if False else 'go/no-go is the B6 packet decision (see evidence/client-c1b-cases.json B6.decision, recorded by B6 on 2026-12-11)'},
    'blockers': [
        {'id': 'C1B-0-1', 'packet': 'B1', 'what': 'Flicks references only theme 6; theme 7 (and 1,5,8) are unreferenced, so no second Flicks theme is servable and no two differently themed Flicks layouts exist.'},
        {'id': 'C1B-0-2', 'packet': 'B3', 'what': 'No visible conditional rule with true/false records in public files; needs the generated fixture.'},
        {'id': 'C1B-0-3', 'packet': 'B4', 'what': 'No record-only (view-only, no design) principal with layouts/records in public files; negative inspection needs the generated fixture.'},
        {'id': 'C1B-0-4', 'packet': 'B6', 'what': 'Chart definitions are absent from FileMaker XML; structure evidence is native-reader only. 55 chart formula sites use Random (nondeterministic) and 4 use ExecuteSQL.'},
        {'id': 'C1B-0-5', 'packet': 'B2/B5', 'what': 'StDev precision/rounding has no independent evidence beyond persisted Congress 31/32 results; nonterminating averages have none.'},
    ],
}
json.dump(cases, open('evidence/client-c1b-cases.json', 'w'), indent=1, ensure_ascii=False)
print(json.dumps(coverage['totals'], indent=1)[:3000])
