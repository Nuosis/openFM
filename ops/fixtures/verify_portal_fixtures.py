#!/usr/bin/env python3
"""Verify the frozen PortalSec / PortalIso originals and write the sanitized evidence manifest (fmr-FX1).

All native tools run on private copies under fixtures/runs/<run>/; originals are only read.
Checks: sha256; FMDT 21.1.1 --checkConsistency; fresh FMDT 26 --saveAsXML export (layouts, portal, occurrences,
relationship, accounts, privilege sets, extended privileges); raw privilege bytes (23.2.5.[id] keys 2 and 10) and
account rows read with the pinned reader; per-account authentication outcome (FMDT 21.1.1 --saveAsXML -f, exit code
and FileMaker error number only); record-writer seeding attempt on a copy (research writer, researchCandidate only).
Credentials are read from fixtures/private/credentials.json and never printed or written to evidence.

usage: python3 ops/fixtures/verify_portal_fixtures.py <portal-build work dir>
"""
import datetime, json, os, re, shutil, subprocess, sys
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.dirname(__file__))
import build_native_fixtures as B  # noqa: E402

ROOT = B.ROOT
DBS = ['PortalSec', 'PortalIso']


def sh(cmd, cwd=None, secret=None):
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd)
    out = r.stdout + r.stderr
    if secret:
        out = out.replace(secret, '<redacted>')
    return r.returncode, out


def raw_privileges(path):
    js = r"""
const m = await import(process.argv[1] + '/vendor/fmp12-reader/src/index.ts');
const f = new m.FmpFile(m.fileSource(process.argv[2]));
const out = { privilege_sets: {}, accounts: {} };
for (const {path, chunk} of f.chunks(undefined, [23])) {
  if (chunk.type !== 'kv' || path.length !== 4) continue;
  const cat = m.pathValue(path[1]), id = m.pathValue(path[3]);
  const hex = Buffer.from(chunk.data).toString('hex');
  if (cat === 2 && [2, 10].includes(chunk.key)) (out.privilege_sets[id] ??= {})['k' + chunk.key] = hex;
  if (cat === 1 && [2, 11].includes(chunk.key)) (out.accounts[id] ??= {})['k' + chunk.key] = hex;
}
console.log(JSON.stringify(out));
"""
    r = subprocess.run(['node', '--input-type=module', '-e', js, ROOT, path], capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(r.stderr)
    return json.loads(r.stdout)


def export_facts(xml):
    r = ET.parse(xml).getroot()
    lay = []
    for L in r.iter('Layout'):
        to = L.find('TableOccurrenceReference')
        lay.append({'id': L.get('id'), 'name': L.get('name'), 'occurrence': to.get('name') if to is not None else None,
                    'objects': [o.get('type') for o in L.iter('LayoutObject')],
                    'portals': [{'occurrence': p.find('TableOccurrenceReference').get('name'), 'rows': p.find('Options').get('show')} for p in L.iter('Portal')],
                    'fields': [f"{fr.find('TableOccurrenceReference').get('name')}::{fr.get('name')}" for fr in L.iter('FieldReference')]})
    return {
        'layouts': lay,
        'occurrences': [{'id': t.get('id'), 'name': t.get('name'), 'base': t.find('.//BaseTableReference').get('name')} for t in r.iter('TableOccurrence')],
        'relationships': [{'occurrences': [x.get('name') for x in rel.find('LeftTable').iter('TableOccurrenceReference')] + [x.get('name') for x in rel.find('RightTable').iter('TableOccurrenceReference')],
                           'predicates': [j.get('type') for j in rel.iter('JoinPredicate')],
                           'fields': [x.get('name') for x in rel.iter('FieldReference')]} for rel in r.iter('Relationship')],
        'privilege_sets': {p.get('id'): {'name': p.get('name'), 'access': {c.tag: dict(c.attrib) for c in p.find('access') if c.tag != 'Other'}}
                           for p in r.find('.//PrivilegeSetsCatalog').iter('PrivilegeSet')},
        'accounts': [{'id': a.get('id'), 'enabled': a.get('enable'), 'name': a.find('Authentication/AccountName').text,
                      'privilege_set': a.find('PrivilegeSetReference').get('name')} for a in r.find('.//AccountsCatalog').iter('Account')],
        'extended': {ep.get('name'): [x.get('name') for x in ep.iter('PrivilegeSetReference')] for ep in r.find('.//ExtendedPrivilegesCatalog').iter('ExtendedPrivilege')
                     if ep.get('name') in ('fmapp', 'fmodata')},
    }


def main():
    work = os.path.abspath(sys.argv[1])
    creds = json.load(open(B.CREDS))
    run = os.path.join(ROOT, 'fixtures', 'runs', 'fx1-verify-' + datetime.datetime.now().strftime('%Y%m%dT%H%M%S'))
    os.makedirs(run)
    built = json.load(open(os.path.join(work, 'portal-manifest.json')))
    ev = {'schema': 'fm-rebuild/portal-fixture-manifest/1', 'label': 'generated-schema (no records)', 'captured_by': 'Opus 5.5 worker W2, fmr-FX1',
          'builder': 'ops/fixtures/build_portal_fixtures.py', 'verifier': 'ops/fixtures/verify_portal_fixtures.py',
          'tools': built['tools'], 'template_sha256': built['template']['sha256'], 'credentials_file': built['credentials_file'], 'databases': {}}
    for db in DBS:
        orig = os.path.join(ROOT, 'fixtures', 'originals', f'{db}-schema.fmp12')
        d = {'path': os.path.relpath(orig, ROOT), 'sha256': B.sha(orig), 'bytes': os.path.getsize(orig),
             'source_xml_sha256': built['databases'][db]['xml_sha256'], 'generate_log': built['databases'][db]['generate_log'],
             'intent': built['databases'][db]['intent']}
        if d['sha256'] != built['databases'][db]['sha256']:
            raise SystemExit(f'{db}: original changed since build')
        c = os.path.join(run, f'{db}-c.fmp12'); shutil.copyfile(orig, c); os.chmod(c, 0o600)
        rc, out = sh([B.FMDT21, '--checkConsistency', c])
        d['consistency'] = {'exit': rc, 'summary': [l for l in out.splitlines() if 'bad blocks' in l or 'problems' in l]}
        admin_pw = creds[db]['admin']['password']
        x = os.path.join(run, f'{db}-x.fmp12'); shutil.copyfile(orig, x); os.chmod(x, 0o600)
        rc, out = sh([B.FMDT26, '--saveAsXML', x, 'Admin', admin_pw, '-t', os.path.join(run, f'{db}.xml'), '-q'], secret=admin_pw)
        d['export'] = {'exit': rc, 'facts': export_facts(os.path.join(run, f'{db}.xml')) if rc == 0 else None}
        d['raw'] = raw_privileges(orig)
        auth = {}
        for key, v in creds[db].items():
            if key not in [a['key'] for a in d['intent']['accounts']]:
                continue
            a = os.path.join(run, f'{db}-auth-{key}.fmp12'); shutil.copyfile(orig, a); os.chmod(a, 0o600)
            rc, out = sh([B.FMDT21, '--saveAsXML', a, v['account'], v['password'], '-t', os.path.join(run, f'{db}-auth-{key}.xml'), '-f'], secret=v['password'])
            errs = sorted(set(re.findall(r'\((\d{3,4})\)', out)))
            auth[key] = {'exit': rc, 'filemaker_errors': errs, 'full_access_message': "doesn't have Full Access" in out}
        d['authentication'] = auth
        ev['databases'][db] = d
    # writer seeding attempt (research writer, offline copy, current guards only)
    s = os.path.join(run, 'seed-src.fmp12'); shutil.copyfile(os.path.join(ROOT, 'fixtures', 'originals', 'PortalSec-schema.fmp12'), s); os.chmod(s, 0o600)
    rc, out = sh(['node', 'src/native/record-write.ts', '--insert', s, os.path.join(run, 'seed1.fmp12'), '130', json.dumps({'1': '1', '2': '0', '3': 'Parent A'})], cwd=ROOT)
    m = re.search(r'NativeWriteError: ([^\n]+)', out)
    ev['seeding'] = {'attempt': 'insertRecord(PortalSec People, {ID 1, ParentID 0, Name "Parent A"}) on an offline copy, researchCandidate:true',
                     'exit': rc, 'refusal': m.group(1) if m else None, 'rows_seeded': 0,
                     'reason': 'a generated empty table has no record-id serial ([table] key 0) and no master record list ([table].13); creating them is outside the current writer guards (fmr-FX1 stop rule)'}
    out_path = os.path.join(ROOT, 'evidence', 'portal-fixture-manifest.json')
    with open(out_path, 'w') as f:
        json.dump(ev, f, ensure_ascii=False, indent=1)
    print(json.dumps({'run': os.path.relpath(run, ROOT), 'evidence': os.path.relpath(out_path, ROOT)}))


if __name__ == '__main__':
    main()
