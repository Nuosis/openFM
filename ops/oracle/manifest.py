"""Build evidence/oracle/fms21/manifest.json (every capture directory, counts, hashes) and
evidence/oracle/fms21/expectations.json (one comparable row per captured exchange: request, auth reference,
FMS status, error code/message, content type, row count/value summary, exchange file).
usage: /usr/bin/python3 ops/oracle/manifest.py"""
import glob, hashlib, json, os

ROOT = '<repo-root>/evidence/oracle/fms21'


def sha(p):
    return hashlib.sha256(open(p, 'rb').read()).hexdigest()


def summarise(r):
    j = r.get('response_json')
    out = {'status': r['status'], 'content_type': (r.get('response_headers') or {}).get('Content-Type')}
    if isinstance(j, dict) and 'error' in j:
        out['error'] = j['error']
    elif isinstance(j, dict) and 'value' in j:
        out['rows'] = len(j['value'])
        for k in ('@count', '@odata.count'):
            if k in j:
                out['count'] = j[k]
        nl = [k for k in j if k.endswith('nextLink')]
        if nl:
            out['nextLink'] = j[nl[0]].split('/fmi/odata/v4', 1)[-1]
    elif isinstance(j, dict):
        out['entity_keys'] = sorted(k for k in j if not k.startswith('@'))
    else:
        t = r.get('response_text') or ''
        if '<m:error' in t:
            import re
            c = re.search(r'<m:code>(.*?)</m:code>', t)
            m = re.search(r'<m:message>(.*?)</m:message>', t)
            out['error'] = {'code': c and c.group(1), 'message': m and m.group(1), 'format': 'xml'}
        else:
            out['text_prefix'] = t[:80]
    if r.get('response_json_note'):
        out['invalid_json'] = True
    return out


dirs = sorted(d for d in glob.glob(ROOT + '/**/', recursive=True) if os.path.exists(os.path.join(d, 'index.json')))
manifest = {'schema': 'fm-rebuild/oracle-capture-manifest/1', 'label': 'fmr-OR1b FMS 21.1.1 OData captures',
            'oracle': 'FileMaker Server 21.1.1.40 on this host (production instance); only fmrOracle_* copies addressed',
            'credentials': 'request Authorization headers are redacted to references (credentials.json#<db>/<key> or synthetic:<description>)',
            'origin': 'https://localhost (FMS certificate not verified: issued for another host name)',
            'directories': {}}
expect = {'schema': 'fm-rebuild/oracle-expectations/1',
          'how_to_compare': 'For each row, send the same method/path with the referenced credential to our server and compare status, error code, row count/count and the raw body in the exchange file. Normalise only the origin (https://localhost -> our base) and generated keys/ROWIDs (map by CustomerNo / ID).',
          'sections': {}}
for d in dirs:
    rel = os.path.relpath(d, ROOT)
    idx = json.load(open(os.path.join(d, 'index.json'), encoding='utf-8'))
    files = sorted(f for f in os.listdir(d) if f[:4].isdigit())
    manifest['directories'][rel] = {'exchanges': len(files), 'index_sha256': sha(os.path.join(d, 'index.json')),
                                    'files_sha256': hashlib.sha256(b''.join(sha(os.path.join(d, f)).encode() for f in files)).hexdigest()}
    rows = []
    for e in idx['exchanges']:
        r = json.load(open(os.path.join(d, e['file']), encoding='utf-8'))
        rows.append({'seq': e['seq'], 'note': e['note'], 'method': r['method'], 'path': r['url'], 'auth': e.get('auth'),
                     'request_body': r.get('request_body'), 'file': f'{rel}/{e["file"]}', **summarise(r)})
    expect['sections'][rel] = rows
for f in ('snapshot-before.json', 'snapshot-after.json', 'hosting-log.jsonl', 'differentials.json', 'fms-populated-manifest.json', 'seeding/log.jsonl'):
    p = os.path.join(ROOT, f)
    if os.path.exists(p):
        manifest.setdefault('files', {})[f] = sha(p)
json.dump(manifest, open(os.path.join(ROOT, 'manifest.json'), 'w'), ensure_ascii=False, indent=1)
json.dump(expect, open(os.path.join(ROOT, 'expectations.json'), 'w'), ensure_ascii=False, indent=1, default=str)
print(json.dumps({k: v['exchanges'] for k, v in manifest['directories'].items()}))
