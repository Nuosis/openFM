"""fmr-OR1b R0 oracle capture (PLAN §3 R0, §4 S1-01..S1-04) against this host's FMS 21.1.1 OData,
on the hosted fmrOracle_* copies only. Every exchange is written (credentials redacted to references)
under evidence/oracle/fms21/r0/<section>/NNNN.json with an index; run after seed.py.
usage: /usr/bin/python3 ops/oracle/capture.py
"""
import base64, json, os, re, time, unicodedata, urllib.parse
import fmslib

OUT = os.path.join(fmslib.REPO, 'evidence/oracle/fms21/r0')
NC, NO, PS, PI = 'fmrOracle_NativeCore', 'fmrOracle_NativeOther', 'fmrOracle_PortalSec', 'fmrOracle_PortalIso'
KEY = {NC: 'NativeCore', NO: 'NativeOther', PS: 'PortalSec', PI: 'PortalIso'}
SIMPLE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')


def Q(name):
    """FMS 21 addresses names that are not simple identifiers as double-quoted identifiers (naming-probes)."""
    return name if SIMPLE.match(name) else '"' + name + '"'


def enc(s):
    return urllib.parse.quote(s, safe="()',=$&?/:*;@!")


def qs(**opts):
    return '?' + '&'.join(f'${k}={urllib.parse.quote(v, safe="(),=/:$")}' for k, v in opts.items())


class Run:
    def __init__(self, section):
        self.cap = fmslib.Capture(os.path.join(OUT, section))
        self.section = section

    def get(self, db, path, auth='admin', note='', headers=None, raw_header=None, method='GET', body=None):
        ref = None if auth is None else f'{KEY[db]}/{auth}'
        return self.cap.odata(method, f'/{db}/' + path if path else f'/{db}', auth_ref=ref,
                              auth_header=raw_header, headers=headers, note=note, body=body)

    def done(self):
        self.cap.write_index({'section': self.section})


def synthetic(user, pw, desc):
    return (fmslib.basic(user, pw), f'synthetic:{desc}')


def s101():
    r = Run('S1-01-service-metadata')
    for db in (NC, NO, PS, PI):
        r.get(db, '', note=f'service document {db}')
        r.get(db, '$metadata', note=f'$metadata {db}')
    r.get(NC, '', note='service document, Accept: application/json;odata.metadata=full', headers={'Accept': 'application/json;odata.metadata=full'})
    r.get(NC, '$metadata?$format=json', note='$metadata as JSON (CSDL JSON) request')
    r.get(NC, '$metadata', note='$metadata Accept: application/json', headers={'Accept': 'application/json'})
    # service root and unknown files
    r.cap.odata('GET', '', auth_ref=f'{KEY[NC]}/admin', note='service root /fmi/odata/v4 with NativeCore admin')
    r.cap.odata('GET', '/', auth_ref=f'{KEY[NC]}/admin', note='service root /fmi/odata/v4/ with NativeCore admin')
    r.cap.odata('GET', '', note='service root, anonymous')
    r.cap.odata('GET', '/fmrOracle_Missing', auth_ref=f'{KEY[NC]}/admin', note='unknown database name')
    r.cap.odata('GET', '/fmrOracle_Missing/$metadata', auth_ref=f'{KEY[NC]}/admin', note='unknown database $metadata')
    r.cap.odata('GET', '/fmroracle_nativecore/$metadata', auth_ref=f'{KEY[NC]}/admin', note='database name case variant')
    r.cap.odata('GET', '/fmrOracle_NativeCore.fmp12/$metadata', auth_ref=f'{KEY[NC]}/admin', note='database name with .fmp12 extension')
    # cross-file credentials: NativeCore accounts against NativeOther (same names, different passwords)
    for k in ('admin', 'reader', 'editor', 'unicode'):
        u, p = fmslib.creds('NativeCore', k)
        r.cap.odata('GET', f'/{NO}/$metadata', auth_header=synthetic(u, p, f'NativeCore/{k} credentials sent to NativeOther'), note=f'cross-file: NativeCore/{k} on NativeOther $metadata')
        r.cap.odata('GET', f'/{NO}/Customers/$count', auth_header=synthetic(u, p, f'NativeCore/{k} credentials sent to NativeOther'), note=f'cross-file: NativeCore/{k} on NativeOther count')
        r.cap.odata('GET', f'/{NO}/', auth_header=synthetic(u, p, f'NativeCore/{k} credentials sent to NativeOther'), note=f'cross-file: NativeCore/{k} on NativeOther service document')
    # traversal and encoded path tricks (only toward our own files / nonexistent names)
    for p in ['/fmrOracle_NativeCore/../fmrOracle_NativeOther/$metadata', '/fmrOracle_NativeCore/%2e%2e/fmrOracle_NativeOther/$metadata',
              '/fmrOracle_NativeCore%2F..%2FfmrOracle_NativeOther/$metadata', '/fmrOracle_NativeCore/..%2FfmrOracle_NativeOther/$metadata',
              '/..%2F..%2Fadmin%2Fapi%2Fv2%2Fdatabases', '/fmrOracle_NativeCore%00/$metadata', '/fmrOracle_NativeCore/./$metadata',
              '/fmrOracle_NativeCore//$metadata', '/%66mrOracle_NativeCore/$metadata', '/fmrOracle_NativeCore/Customers/../Orders/$count']:
        r.cap.odata('GET', p, auth_ref=f'{KEY[NC]}/admin', note=f'path trick {p}')
    r.done()


def s102():
    r = Run('S1-02-auth')
    for db in (NC, NO):
        for k in ('admin', 'reader', 'editor', 'no_odata', 'disabled', 'unicode'):
            r.get(db, '$metadata', auth=k, note=f'{KEY[db]}/{k} $metadata')
            r.get(db, 'Customers/$count', auth=k, note=f'{KEY[db]}/{k} Customers count')
            r.get(db, '', auth=k, note=f'{KEY[db]}/{k} service document')
    for db in (PS, PI):
        for k in ('admin', 'viewer', 'custom_layout', 'custom_table', 'disabled', 'no_client', 'readonly'):
            r.get(db, '$metadata', auth=k, note=f'{KEY[db]}/{k} $metadata')
            r.get(db, 'Parents/$count', auth=k, note=f'{KEY[db]}/{k} Parents count')
    u, p = fmslib.creds('NativeCore', 'admin')
    ru, rp = fmslib.creds('NativeCore', 'reader')
    zu, zp = fmslib.creds('NativeCore', 'unicode')
    cases = [
        (u, p + 'x', 'admin, wrong password'),
        (u, '', 'admin, empty password'),
        (u.upper(), p, 'admin, account name upper case'),
        (u.lower(), p, 'admin, account name lower case'),
        (ru.capitalize(), rp, 'reader, capitalised account name'),
        (u, p.upper() if p.upper() != p else p.lower(), 'admin, password case changed'),
        ('', p, 'blank account name'),
        ('', '', 'blank account and password'),
        ('nobody_here', 'x', 'unknown account'),
        ('[Guest]', '', '[Guest] (disabled in fixture)'),
        ('Guest', '', 'Guest'),
        (unicodedata.normalize('NFD', zu), zp, 'unicode account name NFD'),
        (unicodedata.normalize('NFC', zu), zp, 'unicode account name NFC'),
        (zu.upper(), zp, 'unicode account name upper case'),
        (' ' + u, p, 'admin with leading space'),
        (u + ' ', p, 'admin with trailing space'),
    ]
    for au, ap, desc in cases:
        r.cap.odata('GET', f'/{NC}/$metadata', auth_header=synthetic(au, ap, desc), note=f'NativeCore $metadata: {desc}')
        r.cap.odata('GET', f'/{NC}/Customers/$count', auth_header=synthetic(au, ap, desc), note=f'NativeCore count: {desc}')
    # unicode password bytes: send Latin-1 encoded credentials instead of UTF-8
    try:
        hdr = 'Basic ' + base64.b64encode(f'{zu}:{zp}'.encode('latin-1')).decode()
        r.cap.odata('GET', f'/{NC}/$metadata', auth_header=(hdr, 'synthetic:unicode account, Latin-1 encoded'), note='unicode account Latin-1 encoded Basic')
    except UnicodeEncodeError:
        pass
    for hdr, desc in [(None, 'anonymous')]:
        r.cap.odata('GET', f'/{NC}/$metadata', note='anonymous $metadata')
        r.cap.odata('GET', f'/{NC}/', note='anonymous service document')
        r.cap.odata('GET', f'/{NC}/Customers', note='anonymous Customers')
    for hv, desc in [('Basic !!!notbase64', 'malformed base64'), ('Basic ' + base64.b64encode(b'nocolon').decode(), 'no colon'),
                     ('Bearer abc.def.ghi', 'Bearer scheme'), ('basic ' + fmslib.basic(u, p)[6:], 'lower-case scheme (valid admin)'),
                     ('Basic', 'scheme without token'), ('Digest username="x"', 'Digest scheme'),
                     ('FMID abc', 'FMID scheme with junk token')]:
        r.cap.odata('GET', f'/{NC}/$metadata', auth_header=(hv, f'synthetic:{desc}'), note=f'malformed Authorization: {desc}')
    # burst of failures (observe any lockout / rate limiting): 12 wrong passwords then the right one
    for i in range(12):
        r.cap.odata('GET', f'/{NO}/$metadata', auth_header=synthetic('reader', f'wrong{i}', 'NativeOther reader wrong password burst'), note=f'failure burst {i+1}/12 NativeOther reader')
    r.get(NO, '$metadata', auth='reader', note='NativeOther reader correct password after 12 failures')
    # write attempt with read-only account (privilege denial body)
    r.get(NC, 'Customers', auth='reader', method='POST', body={'Name': 'denied'}, note='reader POST (expect privilege denial)')
    r.get(NC, 'Customers', auth='no_odata', method='POST', body={'Name': 'denied'}, note='no_odata POST')
    r.done()


def s103():
    r = Run('S1-03-query')
    C = 'Customers'
    q = [
        ('plan query', C + '?$select=ROWID,Name&$filter=City eq \'Victoria\'&$orderby=Name,ROWID&$top=2&$skip=1&$count=true'),
        ('plan query without $top/$skip', C + '?$select=ROWID,Name&$filter=City eq \'Victoria\'&$orderby=Name,ROWID&$count=true'),
        ('count', C + '/$count'),
        ('count with filter', C + '/$count?$filter=City eq \'Victoria\''),
        ('$count=true only', C + '?$count=true&$select=Name'),
        ('$count=false', C + '?$count=false&$select=Name'),
        ('eq case-insensitive?', C + '?$select=Name,City&$filter=City eq \'VICTORIA\''),
        ('eq trailing space value', C + '?$select=Name,City&$filter=City eq \'Victoria \''),
        ('ne', C + '?$select=Name,City&$filter=City ne \'Victoria\''),
        ('gt number', C + '?$select=Name,Balance&$filter=Balance gt 0&$orderby=Balance'),
        ('ge/le number', C + '?$select=Name,Balance&$filter=Balance ge -42.75 and Balance le 100'),
        ('lt negative', C + '?$select=Name,Balance&$filter=Balance lt 0'),
        ('decimal literal', C + '?$select=Name,Balance&$filter=Balance eq 1234.5'),
        ('date eq', C + '?$select=Name,Born&$filter=Born eq 1980-02-29'),
        ('date range', C + '?$select=Name,Born&$filter=Born ge 1970-01-01 and Born lt 2000-01-01&$orderby=Born desc'),
        ('time eq', C + '?$select=Name,"Wake Time"&$filter="Wake Time" eq 06:30:00'),
        ('timestamp gt', C + '?$select=Name,"Last Seen"&$filter="Last Seen" gt 2026-01-01T00:00:00Z'),
        ('or', C + '?$select=Name&$filter=City eq \'Tokyo\' or City eq \'Vancouver\''),
        ('not', C + '?$select=Name&$filter=not (City eq \'Victoria\')'),
        ('and/or precedence', C + '?$select=Name&$filter=City eq \'Victoria\' and Balance gt 0 or City eq \'Tokyo\''),
        ('contains', C + '?$select=Name&$filter=contains(Name,\'o\')'),
        ('contains case', C + '?$select=Name&$filter=contains(Name,\'BOB\')'),
        ('startswith', C + '?$select=Name&$filter=startswith(Name,\'Al\')'),
        ('endswith', C + '?$select=Name&$filter=endswith(Name,\'Petrov\')'),
        ('tolower', C + '?$select=Name&$filter=tolower(City) eq \'victoria\''),
        ('toupper', C + '?$select=Name&$filter=toupper(Name) eq \'BOB BROWN\''),
        ('length', C + '?$select=Name&$filter=length(Name) gt 10'),
        ('trim', C + '?$select=Name,City&$filter=trim(City) eq \'Victoria\''),
        ('concat', C + '?$select=Name&$filter=concat(Name,\'!\') eq \'Bob Brown!\''),
        ('substring', C + '?$select=Name&$filter=substring(Name,0,3) eq \'Bob\''),
        ('year', C + '?$select=Name,Born&$filter=year(Born) eq 1980'),
        ('month/day', C + '?$select=Name,Born&$filter=month(Born) eq 2 and day(Born) eq 29'),
        ('round', C + '?$select=Name,Balance&$filter=round(Balance) eq -43'),
        ('unicode literal', C + '?$select=Name&$filter=Name eq \'Chloé Dubois\''),
        ('quote-escaped literal', C + '?$select=Name&$filter=Name eq \'O\'\'Brien & Sons, Ltd. #1\''),
        ('quoted field with space', C + '?$select="First Name",First_Name&$filter="First Name" eq \'Alice\''),
        ('collision: First_Name only', C + '?$select=First_Name&$filter=First_Name ne null'),
        ('unicode field name', C + '?$select="Café Ñame ü"&$filter="Café Ñame ü" ne null'),
        ('punctuation field name', C + '?$select="Phone #"&$orderby="Phone #" desc'),
        ('null eq', C + '?$select=Name,"First Name"&$filter="First Name" eq null'),
        ('empty-string eq', C + '?$select=Name,"First Name"&$filter="First Name" eq \'\''),
        ('ne null', C + '?$select=Name&$filter=Born ne null'),
        ('empty result', C + '?$select=Name&$filter=City eq \'Nowhere\'&$count=true'),
        ('orderby desc multi', C + '?$select=Name,City&$orderby=City desc,Name asc'),
        ('orderby null-bearing field', C + '?$select=Name,Born&$orderby=Born'),
        ('orderby number', C + '?$select=Name,Balance&$orderby=Balance desc'),
        ('orderby ROWID', C + '?$select=ROWID,ROWMODID,Name&$orderby=ROWID desc'),
        ('orderby calc field', C + '?$select="Name Upper"&$orderby="Name Upper"'),
        ('top 0', C + '?$top=0&$select=Name'),
        ('skip beyond', C + '?$skip=100&$select=Name'),
        ('top/skip no orderby', C + '?$top=3&$skip=2&$select=ROWID,Name'),
        ('select ROWID/ROWMODID', C + '?$select=ROWID,ROWMODID,PrimaryKey'),
        ('select *', C + '?$select=*&$top=1'),
        ('filter on ROWID', C + '?$select=ROWID,Name&$filter=ROWID le 3'),
        ('filter calc field', C + '?$select=Name&$filter="Name Upper" eq \'BOB BROWN\''),
        ('filter repetition field', C + '?$select=Name,Tags&$filter=Tags eq \'red\''),
        ('in operator', C + '?$select=Name&$filter=City in (\'Tokyo\',\'Vancouver\')'),
        ('arithmetic', C + '?$select=Name,Balance&$filter=Balance add 1 gt 100'),
        ('now()', C + '?$select=Name&$filter="Last Seen" lt now()'),
        ('cast', C + '?$select=Name&$filter=cast(CustomerNo,Edm.String) eq \'2\''),
        ('Orders by FK', 'Orders?$select=OrderNo,Item,Amount,"Order Date"&$orderby=OrderNo'),
        # malformed / unsupported
        ('bad: $top=-1', C + '?$top=-1'),
        ('bad: $top=abc', C + '?$top=abc'),
        ('bad: $skip=-5', C + '?$skip=-5'),
        ('bad: $filter syntax', C + '?$filter=Name eq'),
        ('bad: unknown field in filter', C + '?$filter=Nope eq 1'),
        ('bad: unknown field in select', C + '?$select=Nope'),
        ('bad: unknown field in orderby', C + '?$orderby=Nope'),
        ('bad: unquoted spaced field', C + '?$select=First Name'),
        ('bad: type mismatch', C + '?$filter=Balance eq \'abc\''),
        ('bad: unknown function', C + '?$filter=frobnicate(Name)'),
        ('unknown system option $foo', C + '?$foo=1'),
        ('unknown custom option foo', C + '?foo=1&$top=1&$select=Name'),
        ('$search', C + '?$search=Bob'),
        ('$apply', C + '?$apply=groupby((City))'),
        ('$compute', C + '?$compute=Balance add 1 as B1&$select=B1'),
        ('$format=json', C + '?$format=json&$top=1&$select=Name'),
        ('$format=xml', C + '?$format=xml&$top=1'),
        ('$levels', C + '?$expand=Orders($levels=2)&$top=1'),
        ('$skiptoken', C + '?$skiptoken=abc'),
        ('$crossjoin', '$crossjoin(Customers,Orders)'),
        ('$all', '$all'),
        ('$entity', '$entity?$id=Customers'),
        ('duplicate $top', C + '?$top=1&$top=2&$select=Name'),
        ('option case $TOP', C + '?$TOP=1&$select=Name'),
        ('option without $ (top=1)', C + '?top=1&$select=Name'),
        ('unknown entity set', 'Nope'),
        ('entity set case variant', 'customers?$top=1&$select=Name'),
        ('$value on entity set', C + '/$value'),
    ]
    for note, p in q:
        r.get(NC, enc(p), note=note)
    # key reads
    s, _, b = r.get(NC, enc(C + '?$select=PrimaryKey,Name&$orderby=CustomerNo'), note='keys for direct reads')
    keys = [v['PrimaryKey'] for v in (b or {}).get('value', [])] if isinstance(b, dict) else []
    if keys:
        k = keys[0]
        for note, p in [('key read', f"{C}('{k}')"), ('key read lower-case key', f"{C}('{k.lower()}')"),
                        ('key read with $select', f"{C}('{k}')?$select=Name"), ('key read property', f"{C}('{k}')/Name"),
                        ('key read property $value', f"{C}('{k}')/Name/$value"), ('key read Tags', f"{C}('{k}')/Tags"),
                        ('key read named key', f"{C}(PrimaryKey='{k}')"), ('key read unquoted', f"{C}({k})"),
                        ('key read missing', f"{C}('00000000-0000-0000-0000-000000000000')"), ('key read ROWID number', f"{C}(1)"),
                        ('key read in second occurrence', f'"Customers 2"(\'{k}\')'), ('key read $count on single', f"{C}('{k}')/$count")]:
            r.get(NC, enc(p), note=note)
    # empty-table behaviour on NativeOther (no records)
    for note, p in [('empty table count', C + '/$count'), ('empty table plan query', C + '?$select=ROWID,Name&$filter=City eq \'Victoria\'&$orderby=Name,ROWID&$top=2&$skip=1&$count=true'),
                    ('empty table bad field filter', C + '?$filter=Nope eq 1'), ('empty table type mismatch', C + '?$filter=Balance eq \'abc\''),
                    ('empty table short-circuit or with bad field', C + '?$filter=true or Nope eq 1'),
                    ('empty table expand', C + '?$expand=Orders')]:
        r.get(NO, enc(p), note='NativeOther ' + note)
    r.get(NC, enc(C + '?$filter=false and Nope eq 1'), note='short-circuited and with unknown field (populated)')
    r.get(NC, enc(C + '?$filter=true or Balance eq \'abc\''), note='short-circuited or with type mismatch (populated)')
    r.done()


def s104():
    r = Run('S1-04-read-values')
    C = 'Customers'
    for note, p in [
        ('all Customers full', C),
        ('all Customers ordered by CustomerNo', C + '?$orderby=CustomerNo'),
        ('all Orders', 'Orders?$orderby=OrderNo'),
        ('all Notes', '"Notes & Ünïcode-Table #2"'),
        ('all Customers 2 (second occurrence)', '"Customers 2"?$orderby=CustomerNo'),
        ('second occurrence count', '"Customers 2"/$count'),
        ('Tags only', C + '?$select=Name,Tags&$orderby=CustomerNo'),
        ('long text only', C + '?$select=Name,"Notes (long)"&$filter=CustomerNo eq 2'),
        ('numbers', C + '?$select=CustomerNo,Balance&$orderby=CustomerNo'),
        ('temporals', C + '?$select=CustomerNo,Born,"Wake Time","Last Seen"&$orderby=CustomerNo'),
        ('calc field', C + '?$select=Name,"Name Upper"&$orderby=CustomerNo'),
        ('expand Orders', C + '?$select=Name&$expand=Orders&$orderby=CustomerNo'),
        ('expand Orders with nested options', C + '?$select=Name&$expand=Orders($select=OrderNo,Amount;$orderby=OrderNo desc;$top=2)&$orderby=CustomerNo'),
        ('expand Orders nested filter', C + '?$select=Name&$expand=Orders($filter=Amount gt 0)&$orderby=CustomerNo'),
        ('expand Orders $count', C + '?$select=Name&$expand=Orders($count=true)&$orderby=CustomerNo'),
        ('expand from Orders to Customers', 'Orders?$select=OrderNo&$expand=Customers($select=Name)&$orderby=OrderNo'),
        ('expand Orders to second occurrence', 'Orders?$select=OrderNo&$expand="Customers 2"($select=Name)&$orderby=OrderNo'),
        ('expand two levels', C + '?$select=Name&$expand=Orders($expand=Customers($select=Name))&$top=1&$orderby=CustomerNo'),
        ('expand *', C + '?$select=Name&$expand=*&$top=2&$orderby=CustomerNo'),
        ('expand unknown nav', C + '?$expand=Nope'),
        ('filter any() on nav', C + '?$select=Name&$filter=Orders/any(o:o/Amount gt 100)'),
        ('filter on nav path', 'Orders?$select=OrderNo&$filter=Customers/Name eq \'Bob Brown\''),
        ('orderby $top before/after', C + '?$select=Name&$orderby=Name desc&$top=3'),
        ('maxpagesize 2', C + '?$select=ROWID,Name&$orderby=CustomerNo'),
        ('metadata=full', C + '?$select=Name&$top=2'),
        ('metadata=none', C + '?$select=Name&$top=2'),
    ]:
        h = None
        if note == 'maxpagesize 2':
            h = {'Prefer': 'odata.maxpagesize=2'}
        elif note == 'metadata=full':
            h = {'Accept': 'application/json;odata.metadata=full'}
        elif note == 'metadata=none':
            h = {'Accept': 'application/json;odata.metadata=none'}
        r.get(NC, enc(p), note=note, headers=h)
    # follow nextLink if present
    s, _, b = r.get(NC, enc(C + '?$select=ROWID,Name&$orderby=CustomerNo'), note='maxpagesize 2 again (follow nextLink)', headers={'Prefer': 'odata.maxpagesize=2'})
    hops = 0
    while isinstance(b, dict) and b.get('@odata.nextLink', b.get('@nextLink')) and hops < 10:
        link = b.get('@odata.nextLink', b.get('@nextLink'))
        path = link.split('/fmi/odata/v4', 1)[1] if '/fmi/odata/v4' in link else '/' + NC + '/' + link
        s, _, b = r.cap.odata('GET', path, auth_ref='NativeCore/admin', note=f'nextLink hop {hops+1}', headers={'Prefer': 'odata.maxpagesize=2'})
        hops += 1
    # navigation by key
    s, _, b = r.get(NC, enc(C + "?$select=PrimaryKey,CustomerNo&$orderby=CustomerNo"), note='keys for navigation')
    rows = (b or {}).get('value', []) if isinstance(b, dict) else []
    for row in rows:
        k = row['PrimaryKey']
        r.get(NC, enc(f"{C}('{k}')/Orders"), note=f"navigation Customers/Orders for CustomerNo {row['CustomerNo']}")
    if rows:
        k = rows[0]['PrimaryKey']
        r.get(NC, enc(f"{C}('{k}')/Orders/$count"), note='navigation $count')
        r.get(NC, enc(f"{C}('{k}')/Orders?$filter=Amount gt 0&$orderby=OrderNo desc&$top=1"), note='navigation with options')
        r.get(NC, enc(f"{C}('{k}')?$expand=Orders"), note='key read with expand')
        r.get(NC, enc(f'"Customers 2"(\'{k}\')/Orders'), note='navigation from second occurrence')
    s, _, b = r.get(NC, enc("Orders?$select=PrimaryKey&$orderby=OrderNo&$top=1"), note='order key')
    if isinstance(b, dict) and b.get('value'):
        ok = b['value'][0]['PrimaryKey']
        r.get(NC, enc(f"Orders('{ok}')/Customers"), note='navigation Orders/Customers')
        r.get(NC, enc(f"Orders('{ok}')/\"Customers 2\""), note='navigation Orders/Customers 2')
    # portal fixture: keyless entity sets, parent with 0 and >5 children, overlapping-looking keys
    for note, p in [
        ('Parents all', 'Parents?$orderby=ID'), ('Children all', 'Children?$orderby=ID'),
        ('Parents expand Children', 'Parents?$select=ID,Name&$expand=Children($select=ID,ParentID,Name;$orderby=ID)&$orderby=ID'),
        ('Parents expand Children $count', 'Parents?$select=ID&$expand=Children($count=true;$select=ID)&$orderby=ID'),
        ('Children expand Parents', 'Children?$select=ID,ParentID&$expand=Parents($select=ID,Name)&$orderby=ID'),
        ('Parents ID eq 11', 'Parents?$filter=ID eq 11'),
        ('Children ParentID eq 11', 'Children?$filter=ParentID eq 11&$orderby=ID'),
        ('Children ParentID eq 1', 'Children?$filter=ParentID eq 1&$orderby=ID'),
        ('Children ParentID eq 1.5', 'Children?$filter=ParentID eq 1.5'),
        ('Children ParentID null', 'Children?$filter=ParentID eq null'),
        ('Parents ROWID key read', 'Parents(1)'), ('Parents ROWID key read navigation', 'Parents(1)/Children'),
        ('Parents ROWID nav count', 'Parents(1)/Children/$count'),
        ('Parents key read nonexistent', 'Parents(9999)'),
        ('Parents maxpagesize 2 expand', 'Parents?$select=ID&$expand=Children($select=ID)&$filter=ID eq 1'),
    ]:
        h = {'Prefer': 'odata.maxpagesize=2'} if 'maxpagesize' in note else None
        r.get(PS, enc(p), note='PortalSec ' + note, headers=h)
    r.done()


def s105():
    """follow-ups after the first pass (reserved-looking names, nested expand options, lockout timing)."""
    import time as _t
    r = Run('S1-05-followups')
    r.get(NO, '$metadata', auth='reader', note=f'lockout recheck: NativeOther reader correct password at {_t.strftime("%H:%M:%S")}')
    for note, p in [
        ('quoted "ID" orderby', 'Parents?$orderby="ID"'),
        ('quoted "ID" filter', 'Parents?$filter="ID" eq 11'),
        ('ID filter unquoted', 'Parents?$filter=ID eq 11'),
        ('Name orderby', 'Parents?$orderby=Name'),
        ('ParentID orderby', 'Children?$orderby=ParentID'),
        ('ParentID eq 11', 'Children?$filter=ParentID eq 11'),
        ('ParentID eq 1 (decimal 1.0)', 'Children?$filter=ParentID eq 1.0'),
        ('all Parents', 'Parents'), ('all Children', 'Children'),
        ('expand Children quoted orderby', 'Parents?$select="ID",Name&$expand=Children($select="ID",ParentID,Name;$orderby="ID")&$orderby="ID"'),
        ('expand Children $count quoted', 'Parents?$select="ID"&$expand=Children($count=true;$select="ID")&$orderby="ID"'),
        ('Children expand Parents quoted', 'Children?$select="ID",ParentID&$expand=Parents($select="ID",Name)&$orderby="ID"'),
        ('Parents maxpagesize 2 expand', 'Parents(1)?$expand=Children'),
        ('Parents(1) children paged', 'Parents(1)/Children'),
        ('Parents(2) zero children', 'Parents(2)/Children'),
        ('Parents(2) zero children expand', 'Parents(2)?$expand=Children'),
    ]:
        h = {'Prefer': 'odata.maxpagesize=2'} if 'paged' in note or 'maxpagesize' in note else None
        r.get(PS, enc(p), note='PortalSec ' + note, headers=h)
    C = 'Customers'
    for note, p in [
        ('expand nested $select only', C + '?$select=Name&$expand=Orders($select=OrderNo,Amount)'),
        ('expand nested $orderby only', C + '?$select=Name&$expand=Orders($orderby=OrderNo desc)'),
        ('expand nested $top only', C + '?$select=Name&$expand=Orders($top=1)'),
        ('expand nested $select;$top', C + '?$select=Name&$expand=Orders($select=OrderNo;$top=1)'),
        ('expand nested options, no outer orderby', C + '?$select=Name&$expand=Orders($select=OrderNo,Amount;$orderby=OrderNo desc;$top=2)'),
        ('expand nested $count only', C + '?$select=Name&$expand=Orders($count=true)'),
        ('expand + outer $orderby', C + '?$select=Name&$expand=Orders&$orderby=CustomerNo'),
        ('expand + outer $top', C + '?$select=Name&$expand=Orders&$top=2'),
        ('expand with maxpagesize 1', C + '?$select=Name&$expand=Orders&$filter=CustomerNo eq 1'),
        ('current values: date eq', C + '?$select=Name,Born&$filter=Born eq 1980-03-01'),
        ('current values: decimal eq', C + '?$select=Name,Balance&$filter=Balance eq 0.1'),
        ('current values: decimal eq -100.25', C + '?$select=Name,Balance&$filter=Balance eq -100.25'),
        ('current values: time eq', C + '?$select=Name,"Wake Time"&$filter="Wake Time" eq 06:31:00'),
        ('current values: timestamp eq', C + '?$select=Name,"Last Seen"&$filter="Last Seen" eq 2026-12-11T14:00:00Z'),
        ('big decimal eq', C + '?$select=Name,Balance&$filter=Balance eq 12345678901234567890.123456789'),
        ('empty string literal in function', C + '?$select=Name&$filter=concat("First Name",\'\') eq \'Bob\''),
        ('length eq 0', C + '?$select=Name&$filter=length("First Name") eq 0'),
        ('IEEE754Compatible=true', C + '?$select=Name,Balance&$orderby=CustomerNo'),
        ('ETag present? metadata=full key read', C + '?$select=Name&$top=1'),
    ]:
        h = None
        if 'maxpagesize 1' in note:
            h = {'Prefer': 'odata.maxpagesize=1'}
        elif 'IEEE754' in note:
            h = {'Accept': 'application/json;IEEE754Compatible=true'}
        elif 'metadata=full' in note:
            h = {'Accept': 'application/json;odata.metadata=full'}
        r.get(NC, enc(p), note=note, headers=h)
    r.done()


def s106():
    import time as _t
    r = Run('S1-06-lockout-timing')
    r.get(NO, '$metadata', auth='reader', note=f'lockout recheck at {_t.strftime("%H:%M:%S%z")}')
    r.get(NO, '$metadata', auth='editor', note=f'other account same file at {_t.strftime("%H:%M:%S%z")}')
    r.done()


if __name__ == '__main__':
    import sys
    secs = sys.argv[1:] or ['s101', 's102', 's103', 's104']
    for s in secs:
        print('section', s)
        globals()[s]()
