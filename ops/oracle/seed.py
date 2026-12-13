"""fmr-OR1 step 4: seed FileMaker-authored records into the hosted fmrOracle_ copies through FMS OData,
with closed-file before/after copies around selected single operations.
usage: /usr/bin/python3 ops/oracle/seed.py   (run once; refuses if records already exist)"""
import hashlib, json, os, shutil, subprocess, time, urllib.parse
import fmslib

REPO = fmslib.REPO
DBDIR = '/Library/FileMaker Server/Data/Databases'
DIFF = os.path.join(REPO, 'fixtures/runs/or1-diff')
EVID = os.path.join(REPO, 'evidence/oracle/fms21/seeding')
NC, PS = 'fmrOracle_NativeCore', 'fmrOracle_PortalSec'
os.makedirs(EVID, exist_ok=True)
os.makedirs(DIFF, exist_ok=True)
cap = fmslib.Capture(os.path.join(EVID, 'exchanges'))
LOG = open(os.path.join(EVID, 'log.jsonl'), 'a', encoding='utf-8')

def now():
    return time.strftime('%Y-%m-%dT%H:%M:%S%z')

def log(**kw):
    kw['at'] = now()
    LOG.write(json.dumps(kw, ensure_ascii=False, cls=fmslib._Enc) + '\n'); LOG.flush()
    print(json.dumps(kw, ensure_ascii=False, cls=fmslib._Enc)[:300])

def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()

def cycle_copy(db, dest):
    """close db by exact name, copy the closed file to dest, reopen."""
    fn = db + '.fmp12'
    a = fmslib.Admin()
    try:
        s, j = a.set_status(fn, 'CLOSED')
        if not a.wait_status(fn, 'CLOSED', 180):
            raise RuntimeError(f'{fn} did not close: {s} {j}')
        time.sleep(1)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.copyfile(os.path.join(DBDIR, fn), dest)
        os.chmod(dest, 0o600)
        digest = sha(dest)
        s2, j2 = a.set_status(fn, 'OPENED')
        if not a.wait_status(fn, 'NORMAL', 180):
            raise RuntimeError(f'{fn} did not reopen: {s2} {j2}')
    finally:
        a.logout()
    return {'copy': os.path.relpath(dest, REPO), 'sha256': digest, 'bytes': os.path.getsize(dest)}

def q(s):
    return urllib.parse.quote(s, safe="()',=$")

def odata(method, path, body=None, note='', auth='admin', db=NC, prefer=None):
    dbkey = {NC: 'NativeCore', PS: 'PortalSec'}[db]
    h = {'Prefer': prefer} if prefer else {}
    s, rh, b = cap.odata(method, f'/{db}/' + path, auth_ref=f'{dbkey}/{auth}', body=body, headers=h, note=note)
    return s, rh, b

def entity_path(resp):
    """POST response -> relative entity path (from @id / @odata.id)."""
    for k in ('@id', '@odata.id', '@editLink', '@odata.editLink'):
        if isinstance(resp, dict) and k in resp:
            v = resp[k]
            v = v.split('/fmi/odata/v4/', 1)[1].split('/', 1)[1] if '/fmi/odata/v4/' in v else v
            es, rest = v.split('(', 1)
            es = urllib.parse.unquote(es)
            # FMS @id carries raw names; addressing needs double-quoted identifiers for non-simple names
            if not es.replace('_', 'a').isalnum() or not es.isascii():
                es = '"' + es + '"'
            return q(es) + '(' + rest
    return None

def readback(db, epath, note):
    s, _, b = odata('GET', epath + '?$select=ROWID,ROWMODID', note=note, db=db)
    return b if s == 200 else {'status': s, 'body': b}

def op(step, db, method, path, body=None, note='', auth='admin'):
    if path is None:
        log(kind='skip', step=step, reason='target record was not created')
        return None, {}
    s, rh, b = odata(method, path, body, note or step, auth=auth, db=db)
    rec = {'step': step, 'db': db, 'method': method, 'path': path, 'status': s, 'exchange': cap.n, 'auth': f'credentials.json#{auth}'}
    ep = entity_path(b) if method == 'POST' else (path if method != 'DELETE' else None)
    if s in (200, 201) and isinstance(b, dict):
        rec['entity'] = ep
        rec['PrimaryKey'] = b.get('PrimaryKey')
        rec['rb'] = readback(db, ep, step + ' readback')
    if s not in (200, 201, 204):
        rec['error'] = b
    log(kind='op', **rec)
    if s not in (200, 201, 204):
        # recorded as evidence; seeding continues (dependent steps skip when their target is missing)
        return None, (b if isinstance(b, dict) else {'error': b})
    return ep, b

def diffed(step, db, fn, desc):
    before = cycle_copy(db, os.path.join(DIFF, step, 'before.fmp12'))
    log(kind='diff-before', step=step, db=db, desc=desc, **before)
    result = fn()
    after = cycle_copy(db, os.path.join(DIFF, step, 'after.fmp12'))
    log(kind='diff-after', step=step, db=db, desc=desc, **after)
    return result

# ---------- data ----------
# FMS 21 OData refuses supplementary-plane characters (8310, format-probes-2/3), so seed text uses BMP only (☺ U+263A)
LONG = ''.join(f'Line {i:04d} — Ünïcode ✓ 東京 ☺ naïve café; ' + ('\r\n' if i % 3 == 0 else ('\r' if i % 3 == 1 else '\n')) for i in range(800))
LONG2 = 'Lorem ipsum ' * 450  # 5400 chars ASCII

def cust_json(d):
    # raw JSON text so numeric literals (precision, large, negative) reach FMS exactly as written
    parts = []
    for k, v in d.items():
        if k == 'Tags':  # FMS 21 rejects JSON arrays for repeating fields (-1012); it accepts "Field[n]" keys
            for i, r in enumerate(v, 1):
                if r is not None:
                    parts.append(json.dumps(f'Tags[{i}]') + ': ' + json.dumps(r, ensure_ascii=False))
        elif isinstance(v, tuple) and v[0] == 'raw':
            parts.append(json.dumps(k, ensure_ascii=False) + ': ' + v[1])
        else:
            parts.append(json.dumps(k, ensure_ascii=False) + ': ' + json.dumps(v, ensure_ascii=False))
    return '{' + ', '.join(parts) + '}'

CUSTOMERS = {
 'C1': {'CustomerNo': ('raw', '1'), 'Name': 'Alice Ångström', 'First Name': 'Alice', 'First_Name': 'alice-underscore', 'City': 'Victoria',
        'Café Ñame ü': 'Crème brûlée', 'Phone #': '+1 (250) 555-0101', 'Notes (long)': 'Short note.\rSecond line (CR).\nThird line (LF).',
        'Balance': ('raw', '1234.50'), 'Born': '1980-02-29', 'Wake Time': '06:30:00', 'Last Seen': '2026-12-01T08:15:30Z', 'Tags': ['red', 'green', 'blue']},
 'C2': {'CustomerNo': ('raw', '2'), 'Name': 'Bob Brown', 'First Name': 'Bob', 'City': 'Victoria', 'Notes (long)': LONG,
        'Balance': ('raw', '-42.75'), 'Born': '1975-12-31', 'Wake Time': '23:59:59', 'Last Seen': '2026-01-01T00:00:00Z', 'Tags': ['solo']},
 'C3': {'CustomerNo': ('raw', '3'), 'Name': 'Chloé Dubois', 'First Name': 'Chloé', 'City': 'Victoria',
        'Balance': ('raw', '100'), 'Born': '1900-01-01', 'Wake Time': '00:00:00', 'Last Seen': '1999-12-31T23:59:59.123Z'},
 'C4': {'CustomerNo': ('raw', '4'), 'Name': 'Dmitri Petrov', 'First Name': 'Дмитрий', 'City': 'Vancouver', 'Café Ñame ü': 'Дмитрий Петров',
        'Balance': ('raw', '12345678901234567890.123456789'), 'Born': '2000-01-01', 'Tags': [None, 'second-only', None]},
 'C5': {'CustomerNo': ('raw', '5'), 'Name': 'Eve Empty'},
 'C6': {'CustomerNo': ('raw', '6'), 'Name': "O'Brien & Sons, Ltd. #1", 'First Name': '', 'City': 'victoria', 'Phone #': '250-555-0106',
        'Balance': ('raw', '-0.000001'), 'Born': '2024-02-29', 'Wake Time': '12:00:00', 'Last Seen': '2024-02-29T12:00:00Z'},
 'C7': {'CustomerNo': ('raw', '7'), 'Name': '東京 Taro ☺', 'First Name': 'Taro', 'City': 'Tokyo', 'Café Ñame ü': '☺ smiley (BMP)',
        'Balance': ('raw', '0'), 'Born': '1969-07-20', 'Wake Time': '07:05:09', 'Last Seen': '2026-06-15T18:30:00Z', 'Tags': ['a', 'b', 'c']},
 'C8': {'CustomerNo': ('raw', '-8'), 'Name': 'Zed Last', 'First Name': 'Zed', 'First_Name': 'Zed', 'City': 'Victoria ',
        'Balance': ('raw', '99999999999999.99'), 'Born': '2026-12-11', 'Wake Time': '13:14:15', 'Last Seen': '2026-12-11T13:14:15Z'},
}
ORDERS = [  # (customer, OrderNo, Item, Amount, Order Date)
 ('C1', '1001', 'Widget', '19.99', '2026-11-01'),
 ('C1', '1002', 'Gadget ✓', '0.10', '2026-11-02'),
 ('C1', '1003', 'Thing & Co', '-5', '2026-11-03'),
 ('C2', '2001', 'Bob item', '1000000.005', '2026-10-31'),
 ('C4', '4001', 'Самовар', '250', '2025-01-15'),
]
NOTES = ['First note', 'Ünïcode note — ✓ ☺', '']

def need(ep, step):
    if not ep:
        log(kind='skip', step=step, reason='target record was not created')
    return ep

def existing_customers():
    s, _, b = odata('GET', 'Customers?$select=PrimaryKey,CustomerNo&$top=1000', note='resume: existing customers')
    out = {}
    for r in (b or {}).get('value', []):
        out['C%s' % str(r['CustomerNo']).replace('-', '')] = (f"Customers('{r['PrimaryKey']}')", r['PrimaryKey'])
    return out

def seed_nativecore():
    keys = existing_customers()
    if keys:
        log(kind='resume', db=NC, existing=sorted(keys), note='earlier run (06:30 PDT) stopped after seed-C6 on a client-side JSON parse error; d00/d01 already captured')
    else:
        # control: open/close with no operation
        diffed('d00-control-nativecore', NC, lambda: None, 'no-op close/copy/open/close control')
        ep, b = diffed('d01-insert-first-customer', NC,
                       lambda: op('d01-insert-first-customer', NC, 'POST', 'Customers', cust_json(CUSTOMERS['C1'])),
                       'POST first record into empty Customers (C1, all field types)')
        keys['C1'] = (ep, b.get('PrimaryKey'))
    for c in ['C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8']:
        if c in keys:
            continue
        ep, b = op('seed-' + c, NC, 'POST', 'Customers', cust_json(CUSTOMERS[c]))
        keys[c] = (ep, b.get('PrimaryKey') if isinstance(b, dict) else None)
    # oracle behaviour on record: a supplementary-plane character is refused (expected 400 / 8310)
    op('reject-supplementary-char', NC, 'POST', 'Customers', cust_json({'CustomerNo': ('raw', '99'), 'Name': 'Emoji 😀 refused'}))
    for (c, no, item, amt, dt) in ORDERS:
        body = '{"CustomerFK": %s, "OrderNo": %s, "Item": %s, "Amount": %s, "Order Date": "%s"}' % (
            json.dumps(keys[c][1]), no, json.dumps(item, ensure_ascii=False), amt, dt)
        op(f'seed-order-{no}', NC, 'POST', 'Orders', body)
    for i, t in enumerate(NOTES):
        op(f'seed-note-{i+1}', NC, 'POST', q('Notes & Ünïcode-Table #2'), {'Text': t} if t else {})
    op('seed-second-occurrence', NC, 'POST', q('Customers 2'),
       cust_json({'CustomerNo': ('raw', '10'), 'Name': 'Via Second Occurrence', 'City': 'Victoria', 'Tags': ['x', None, 'z']}))
    diffed('d02-update-text-equal-length', NC,
           lambda: op('d02-update-text-equal-length', NC, 'PATCH', keys['C4'][0], {'Name': 'Dmitry Petrov'}),
           "PATCH C4 Name 'Dmitri Petrov'->'Dmitry Petrov' (indexed, feeds stored calc Name Upper)")
    diffed('d03-update-text-longer', NC,
           lambda: op('d03-update-text-longer', NC, 'PATCH', keys['C5'][0], {'Notes (long)': LONG2}),
           'PATCH C5 Notes (long) empty -> 5400 chars')
    diffed('d04-update-number', NC,
           lambda: op('d04-update-number', NC, 'PATCH', keys['C3'][0], '{"Balance": -100.25}'),
           'PATCH C3 Balance 100 -> -100.25 (indexed number)')
    diffed('d05-update-to-null', NC,
           lambda: op('d05-update-to-null', NC, 'PATCH', keys['C6'][0], {'Phone #': None}),
           'PATCH C6 Phone # -> null')
    ep9 = diffed('d06-insert-customer', NC,
                 lambda: op('d06-insert-customer', NC, 'POST', 'Customers', cust_json({'CustomerNo': ('raw', '9'), 'Name': 'Temp Nine', 'City': 'Victoria'})),
                 'POST C9 into populated Customers')[0]
    if ep9:
        diffed('d07-delete-customer', NC,
               lambda: op('d07-delete-customer', NC, 'DELETE', ep9),
               'DELETE C9')
    diffed('d08-insert-related-order', NC,
           lambda: op('d08-insert-related-order', NC, 'POST', 'Orders',
                      '{"CustomerFK": %s, "OrderNo": 2002, "Item": "Second for Bob", "Amount": 12.5, "Order Date": "2026-12-11"}' % json.dumps(keys['C2'][1])),
           'POST second Order for C2')
    log(kind='keys', db=NC, keys={k: {'entity': v[0], 'PrimaryKey': v[1]} for k, v in keys.items()})

PEOPLE_PARENTS = [(1, 0, 'Parent One (7 kids)'), (2, 0, 'Parent Two (no kids)'), (11, 0, 'Parent Eleven'), (111, 0, 'Parent 111'), (10, 0, None)]
PEOPLE_CHILDREN = [(100 + i, '1', f'Kid {i} of 1') for i in range(1, 9)] + [
    (201, '11', 'Kid A of 11'), (202, '11.0', 'Kid B of 11 (ParentID 11.0)'), (301, '111', 'Kid of 111'),
    (401, '0', 'Orphan (ParentID 0)'), (402, None, 'Orphan (ParentID null)'), (403, '1.5', 'Kid of 1.5 (no parent)')]

def seed_portalsec():
    ids = {}
    diffed('p00-control-portalsec', PS, lambda: None, 'no-op close/copy/open/close control')
    pid, pk, nm = PEOPLE_PARENTS[0]
    ep, _ = diffed('p01-insert-first-person', PS,
                   lambda: op('p01-insert-first-person', PS, 'POST', 'Parents', '{"ID": %d, "ParentID": %d, "Name": %s}' % (pid, pk, json.dumps(nm))),
                   'POST first record into empty People (via Parents occurrence)')
    ids[pid] = ep
    for pid, pk, nm in PEOPLE_PARENTS[1:]:
        body = '{"ID": %d, "ParentID": %d%s}' % (pid, pk, (', "Name": ' + json.dumps(nm)) if nm else '')
        ids[pid] = op(f'seed-parent-{pid}', PS, 'POST', 'Parents', body)[0]
    for cid, ppk, nm in PEOPLE_CHILDREN:
        body = '{"ID": %d, "ParentID": %s, "Name": %s}' % (cid, ppk if ppk is not None else 'null', json.dumps(nm))
        ids[cid] = op(f'seed-child-{cid}', PS, 'POST', 'Children', body)[0]
    diffed('p02-update-child-note', PS,
           lambda: op('p02-update-child-note', PS, 'PATCH', ids[101], {'Note': 'edited note'}),
           'PATCH child 101 Note null -> text')
    diffed('p03-delete-child', PS,
           lambda: op('p03-delete-child', PS, 'DELETE', ids[108]),
           'DELETE child 108 (parent 1 keeps 7 children)')
    log(kind='keys', db=PS, keys={str(k): v for k, v in ids.items()})

if __name__ == '__main__':
    s, _, b = odata('GET', 'Orders/$count', note='precheck: NativeCore Orders empty (resume allowed for Customers)', db=NC)
    if str(b).strip() != '0':
        raise SystemExit(f'Orders not empty ({b}); refusing to reseed')
    s, _, b = odata('GET', 'Parents/$count', note='precheck empty', db=PS)
    if str(b).strip() != '0':
        raise SystemExit(f'PortalSec not empty ({b}); refusing to reseed')
    log(kind='start', note='fmr-OR1 seeding')
    try:
        seed_nativecore()
        seed_portalsec()
    finally:
        cap.write_index()
        log(kind='end')
