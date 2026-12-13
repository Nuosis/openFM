"""Open/close/list fmrOracle_* databases on the local FMS by exact file name.
usage: /usr/bin/python3 ops/oracle/hostctl.py list|open|close [fmrOracle_X.fmp12 ...]
Open status in Admin API v2 listings is NORMAL; closed is CLOSED."""
import sys, json, time, fmslib
cmd, names = sys.argv[1], sys.argv[2:]
a = fmslib.Admin()
try:
    if cmd == 'list':
        print(json.dumps([{k: d.get(k) for k in ('filename', 'status', 'enabledExtPrivileges', 'clients')} for d in a.databases() if (d.get('filename') or '').startswith(fmslib.PREFIX)], indent=1))
    for n in names:
        assert n.startswith(fmslib.PREFIX)
        want = {'open': 'NORMAL', 'close': 'CLOSED'}[cmd]
        s, j = a.set_status(n, {'open': 'OPENED', 'close': 'CLOSED'}[cmd])
        ok = a.wait_status(n, want, 180)
        d = a.find(n)
        print(json.dumps({'file': n, 'cmd': cmd, 'http': s, 'messages': j.get('messages') if isinstance(j, dict) else j, 'reached': ok, 'status': d and d.get('status'), 'enabledExtPrivileges': d and d.get('enabledExtPrivileges'), 'at': time.strftime('%Y-%m-%dT%H:%M:%S%z')}))
finally:
    a.logout()
