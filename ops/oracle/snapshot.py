"""Production open-state snapshot (customer and our files) for fmr-P5g; read-only Admin API v2 calls.
usage: /usr/bin/python3 ops/oracle/snapshot.py <out.json>"""
import sys, json, datetime, fmslib
a = fmslib.Admin()
try:
    snap = {'taken': datetime.datetime.now().astimezone().isoformat(),
            'databases': [{'filename': d.get('filename'), 'status': d.get('status'), 'clients': d.get('clients')} for d in sorted(a.databases(), key=lambda d: d.get('filename') or '')]}
    s, j = a.call('GET', '/server/metadata'); snap['server_metadata'] = j
    s, j = a.call('GET', '/fmodata/config'); snap['fmodata_config'] = j
finally:
    a.logout()
json.dump(snap, open(sys.argv[1], 'w'), indent=1)
print(json.dumps({'n': len(snap['databases']), 'dbs': [(d['filename'], d['status']) for d in snap['databases']]}))
