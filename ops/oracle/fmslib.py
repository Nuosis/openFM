"""Helpers for the fmr-OR1 FileMaker Server 21 oracle (this host's production FMS).

Credentials are read from fixtures/private/*.json at run time and never printed,
logged or placed on a command line. Recorded exchanges carry credential
*references* only (e.g. credentials.json#NativeCore/admin).
Run with /usr/bin/python3 (Homebrew Python 3.15 OpenSSL handshakes fail against FMS: TLSV1_ALERT_DECODE_ERROR).
Touches only databases whose file name starts with fmrOracle_.
"""
import base64, json, os, ssl, time, urllib.request, urllib.error, urllib.parse

REPO = '<repo-root>'
BASE = 'https://localhost'
PREFIX = 'fmrOracle_'
CTX = ssl.create_default_context()
CTX.check_hostname = False          # FMS certificate is not issued for "localhost"
CTX.verify_mode = ssl.CERT_NONE

def _load(name):
    with open(os.path.join(REPO, 'fixtures/private', name), encoding='utf-8') as f:
        return json.load(f)

def creds(db, key):
    c = _load('credentials.json')[db][key]
    return c['account'], c['password']

def lenient_json(text):
    """FMS 21 OData emits decimals like -.000001 / .5 (invalid JSON). Insert the missing 0 outside strings,
    parse floats as exact strings-preserving Decimals rendered back to their literal."""
    out, ins, esc, prev = [], False, False, ''
    for ch in text:
        if ins:
            out.append(ch)
            if esc: esc = False
            elif ch == '\\': esc = True
            elif ch == '"': ins = False
            continue
        if ch == '"':
            ins = True
        elif ch == '.' and (prev in '-:,[' or prev.isspace() or prev == ''):
            out.append('0')
        out.append(ch)
        if not ch.isspace():
            prev = ch
    import decimal
    return json.loads(''.join(out), parse_float=decimal.Decimal)

class _Enc(json.JSONEncoder):
    def default(self, o):
        import decimal
        if isinstance(o, decimal.Decimal):
            return {'$decimal': str(o)}
        return super().default(o)

def basic(user, pw):
    return 'Basic ' + base64.b64encode(f'{user}:{pw}'.encode('utf-8')).decode('ascii')

def raw(method, url, headers=None, body=None, timeout=60):
    data = None
    if body is not None:
        data = body if isinstance(body, bytes) else (json.dumps(body).encode() if not isinstance(body, str) else body.encode('utf-8'))
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, context=CTX, timeout=timeout) as r:
            return r.status, dict(r.headers.items()), r.read(), time.time() - t0
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers.items()), e.read(), time.time() - t0

# ---------------- Admin API v2 ----------------
class Admin:
    def __init__(self):
        a = _load('fms-admin.json')
        s, h, b, _ = raw('POST', BASE + '/fmi/admin/api/v2/user/auth',
                         {'Authorization': basic(a['user'], a['password']), 'Content-Type': 'application/json'}, b'{}')
        del a
        if s != 200:
            raise RuntimeError(f'admin login failed: {s}')
        self.token = json.loads(b)['response']['token']

    def call(self, method, path, body=None):
        h = {'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'}
        s, _, b, _ = raw(method, BASE + '/fmi/admin/api/v2' + path, h, body if body is not None else (b'{}' if method in ('POST', 'PATCH') else None))
        try:
            return s, json.loads(b)
        except Exception:
            return s, b.decode('utf-8', 'replace')

    def databases(self):
        s, j = self.call('GET', '/databases')
        if s != 200:
            raise RuntimeError(f'GET /databases {s}: {j}')
        return j['response']['databases']

    def snapshot(self):
        return sorted(({'filename': d.get('filename'), 'status': d.get('status')} for d in self.databases()),
                      key=lambda d: d['filename'] or '')

    def find(self, filename):
        assert filename.startswith(PREFIX), filename
        for d in self.databases():
            if d.get('filename') == filename:
                return d
        return None

    def set_status(self, filename, status):
        """status: OPENED | CLOSED. Only for fmrOracle_* files, addressed by exact name."""
        assert filename.startswith(PREFIX), filename
        d = self.find(filename)
        if d is None:
            raise RuntimeError(f'{filename} not listed')
        body = {'status': status}
        if status == 'CLOSED':
            body['messageText'] = ''
            body['force'] = False
        s, j = self.call('PATCH', f"/databases/{d['id']}", body)
        return s, j

    def wait_status(self, filename, want, timeout=120):
        t0 = time.time()
        while time.time() - t0 < timeout:
            d = self.find(filename)
            if d and d.get('status') == want:
                return True
            time.sleep(1)
        return False

    def logout(self):
        self.call('DELETE', '/user/auth/' + self.token)
        self.token = None

# ---------------- OData with capture ----------------
class Capture:
    def __init__(self, outdir):
        self.dir = outdir
        os.makedirs(outdir, exist_ok=True)
        self.n = 0
        self.index = []
        ip = os.path.join(outdir, 'index.json')
        if os.path.exists(ip):   # continue numbering; never overwrite earlier exchanges
            self.index = json.load(open(ip, encoding='utf-8'))['exchanges']
        nums = [int(f[:4]) for f in os.listdir(outdir) if f[:4].isdigit()]
        self.n = max(nums + [0])

    def odata(self, method, path, auth_ref=None, auth_header=None, body=None, headers=None, note='', raw_path=False):
        """auth_ref: 'db/key' from credentials.json, or None. auth_header: synthetic header value with a description ref."""
        h = dict(headers or {})
        ref = 'none'
        if auth_ref:
            db, key = auth_ref.split('/')
            u, p = creds(db, key)
            h['Authorization'] = basic(u, p)
            ref = f'credentials.json#{auth_ref}'
        elif auth_header:
            h['Authorization'] = auth_header[0]
            ref = auth_header[1]
        if body is not None and 'Content-Type' not in h:
            h['Content-Type'] = 'application/json'
        url = BASE + (path if raw_path else '/fmi/odata/v4' + path)
        s, rh, rb, dt = raw(method, url, h, body)
        self.n += 1
        ctype = (rh.get('Content-Type') or '').lower()
        bj, btxt = None, None
        lenient = False
        if 'json' in ctype and rb:
            btxt = rb.decode('utf-8', 'replace')   # raw text always kept (exact numeric literals)
            try:
                bj = json.loads(rb)
            except Exception:
                try:
                    bj = lenient_json(btxt); lenient = True
                except Exception:
                    bj = None
        elif rb:
            btxt = rb.decode('utf-8', 'replace')
        rec = {
            'seq': self.n, 'note': note, 'method': method, 'url': url.replace(BASE, ''),
            'request_headers': {k: (f'<redacted: {ref}>' if k.lower() == 'authorization' else v) for k, v in h.items()},
            'request_body': body if not isinstance(body, bytes) else body.decode('utf-8', 'replace'),
            'status': s, 'response_headers': rh, 'ms': round(dt * 1000),
        }
        if btxt is not None: rec['response_text'] = btxt
        if bj is not None: rec['response_json'] = bj
        if lenient: rec['response_json_note'] = 'body is not valid JSON (leading-dot decimals); response_json parsed leniently, decimals as {"$decimal": literal}'
        fn = f'{self.n:04d}.json'
        with open(os.path.join(self.dir, fn), 'w', encoding='utf-8') as f:
            json.dump(rec, f, ensure_ascii=False, indent=1, cls=_Enc)
        self.index.append({'seq': self.n, 'file': fn, 'note': note, 'method': method, 'url': rec['url'], 'auth': ref, 'status': s, 'invalid_json': lenient})
        return s, rh, (bj if bj is not None else btxt)

    def write_index(self, extra=None):
        with open(os.path.join(self.dir, 'index.json'), 'w', encoding='utf-8') as f:
            json.dump({'exchanges': self.index, **(extra or {})}, f, ensure_ascii=False, indent=1)
