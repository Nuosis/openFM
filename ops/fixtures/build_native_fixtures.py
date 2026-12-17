#!/usr/bin/env python3
"""Build the synthetic native fixtures NativeCore / NativeOther without any GUI.

Route (all headless, all on copies under fixtures/):
  1. copy Claris' bundled starter file (FileMaker Pro.app DynamicTemplates/Contacts/en.fmp12)
  2. FMDeveloperTool 26 --saveAsXML  -> FMSaveAsXML base (Admin, blank password on the template)
  3. replace tables / occurrences / fields / relationships / privilege sets / accounts in that XML
  4. FMUpgradeTool 26 --generateDBFile (undocumented subcommand) -> native .fmp12
  5. FMDeveloperTool 26 --changeAccountPassword for every account, passwords from the protected
     credentials file (fixtures/private/credentials.json, mode 600; generated if missing)
  6. FMDeveloperTool 21.1.1 --checkConsistency on a throwaway copy
  7. freeze into fixtures/originals (read-only) and write fixtures/fixture-manifest.json

Records cannot be created by any headless tool found on this host (see docs/compatibility.md);
the files produced here are schema + accounts only.

usage: python3 ops/fixtures/build_native_fixtures.py [--force]
"""
import copy, datetime, hashlib, json, os, secrets, shutil, stat, subprocess, sys, uuid
import xml.etree.ElementTree as ET

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
FX = os.path.join(ROOT, 'fixtures')
TOOLS = os.path.join(ROOT, 'runtime', 'tools')
FMDT26 = os.path.join(TOOLS, 'fm26.0.3', 'bin', 'FMDeveloperTool')
FMUT26 = os.path.join(TOOLS, 'fm26.0.3', 'bin', 'FMUpgradeTool')
FMDT21 = os.path.join(TOOLS, 'FMDeveloperTool-21.1.1')
TEMPLATE = os.path.join(os.path.dirname(__file__), '..', '..', 'assets', 'templates', 'blank.fmp12')
CREDS = os.path.join(FX, 'private', 'credentials.json')
STAMP = '2026-12-10T00:00:00'
NS = uuid.UUID('6f1d1c0e-5b7a-4d0c-9a51-00000000f120')

# ---------------------------------------------------------------- fixture spec
# Field tuple: (name, datatype, options). Names deliberately include spaces, punctuation,
# Unicode and an OData sanitisation collision ("First Name" vs "First_Name").
CUSTOMER_FIELDS = [
    ('PrimaryKey', 'Text', {'uuid_key': True, 'index': 'Minimal'}),
    ('CustomerNo', 'Number', {'index': 'All'}),
    ('Name', 'Text', {'index': 'All'}),
    ('First Name', 'Text', {}),
    ('First_Name', 'Text', {}),
    ('City', 'Text', {'index': 'All'}),
    ('Café Ñame ü', 'Text', {}),
    ('Phone #', 'Text', {}),
    ('Notes (long)', 'Text', {'index': 'None'}),
    ('Balance', 'Number', {'index': 'All'}),
    ('Born', 'Date', {'index': 'All'}),
    ('Wake Time', 'Time', {}),
    ('Last Seen', 'Timestamp', {'index': 'All'}),
    ('Tags', 'Text', {'reps': 3}),
    ('Name Upper', 'Text', {'calc': 'Upper ( Name )'}),
]
ORDER_FIELDS = [
    ('PrimaryKey', 'Text', {'uuid_key': True, 'index': 'Minimal'}),
    ('CustomerFK', 'Text', {'index': 'All'}),
    ('OrderNo', 'Number', {'index': 'All'}),
    ('Item', 'Text', {'index': 'All'}),
    ('Amount', 'Number', {}),
    ('Order Date', 'Date', {}),
]
NOTE_FIELDS = [
    ('PrimaryKey', 'Text', {'uuid_key': True, 'index': 'Minimal'}),
    ('Text', 'Text', {}),
]
TABLES = [  # (base table id, name, fields)
    (130, 'Customers', CUSTOMER_FIELDS),
    (131, 'Orders', ORDER_FIELDS),
    (132, 'Notes & Ünïcode-Table #2', NOTE_FIELDS),
]
OCCURRENCES = [  # (TO id, name, base table id)
    (1065090, 'Customers', 130),
    (1065091, 'Orders', 131),
    (1065092, 'Customers 2', 130),   # second occurrence of one table
    (1065093, 'Notes & Ünïcode-Table #2', 132),
]
RELATIONSHIPS = [  # (id, left TO, left field, right TO, right field)
    (1, 1065090, 'PrimaryKey', 1065091, 'CustomerFK'),   # Customers -> Orders
    (2, 1065091, 'CustomerFK', 1065092, 'PrimaryKey'),   # Orders -> Customers 2
]
# Custom privilege sets: (id, name, records-view, extended privileges)
PRIVSETS = [
    (4, 'OData Reader', 'ReadOnly', ['fmodata']),
    (5, 'No OData Reader', 'ReadOnly', ['fmapp']),
    (6, 'OData Editor', 'Edit', ['fmodata']),
]
# Accounts: (id, key in credentials file, account name, privilege set id, enabled)
ACCOUNTS = [
    (2, 'admin', 'Admin', 1, True),
    (3, 'reader', 'reader', 4, True),
    (4, 'editor', 'editor', 6, True),
    (5, 'no_odata', 'no_odata', 5, True),
    (6, 'disabled', 'disabled_reader', 4, False),
    (7, 'unicode', 'Zoë Ølsen', 4, True),
]
DATABASES = ['NativeCore', 'NativeOther']   # same accounts/IDs, different credentials


def uid(*parts):
    return str(uuid.uuid5(NS, '/'.join(map(str, parts)))).upper()


def el(tag, attrib=None, text=None, children=()):
    e = ET.Element(tag, {k: str(v) for k, v in (attrib or {}).items()})
    if text is not None:
        e.text = text
    for c in children:
        e.append(c)
    return e


def uuid_el(db, *parts):
    return el('UUID', {'modifications': '0', 'userName': 'fm-rebuild', 'accountName': 'Admin', 'timestamp': STAMP}, uid(db, *parts))


def to_ref(to_id):
    to = next(o for o in OCCURRENCES if o[0] == to_id)
    return el('TableOccurrenceReference', {'id': to[0], 'name': to[1], 'UUID': uid('to', to[0])})


def field_id(table_id, name):
    fields = next(t[2] for t in TABLES if t[0] == table_id)
    return 1 + [f[0] for f in fields].index(name)


def field(db, table_id, fid, name, dtype, opt):
    home_to = next(o[0] for o in OCCURRENCES if o[2] == table_id)
    calc = opt.get('calc')
    f = el('Field', {'id': fid, 'name': name, 'fieldtype': 'Calculated' if calc else 'Normal', 'datatype': dtype, 'comment': ''})
    f.append(uuid_el(db, 'field', table_id, fid))
    f.append(el('SourceUUID', text=uid('fieldsrc', table_id, fid)))
    if calc:
        f.append(el('AutoEnter', {'alwaysEvaluate': 'False'}))
        st = el('Storage', {'storeCalculationResults': 'True', 'autoIndex': 'True', 'index': 'All', 'global': 'False', 'maxRepetitions': 1})
        st.append(el('LanguageReference', {'name': 'English', 'id': 21}))
        f.append(st)
        f.append(el('Calculation', children=[to_ref(home_to), el('Text', text=calc)]))
    else:
        if opt.get('uuid_key'):
            ae = el('AutoEnter', {'type': 'Calculated', 'prohibitModification': 'True', 'overwriteExisting': 'True', 'alwaysEvaluate': 'False'})
            ae.append(el('Calculated', {'enable': 'True'}, children=[el('Calculation', children=[to_ref(home_to), el('Text', text='Get ( UUID )')])]))
            f.append(ae)
            f.append(el('Validation', {'alwaysValidate': 'False', 'type': 'OnlyDuringDataEntry', 'allowOverride': 'False', 'notEmpty': 'True', 'unique': 'True', 'existing': 'False'}))
        else:
            f.append(el('AutoEnter', {'type': '', 'prohibitModification': 'False'}))
            f.append(el('Validation', {'alwaysValidate': 'False', 'type': 'OnlyDuringDataEntry', 'allowOverride': 'True', 'notEmpty': 'False', 'unique': 'False', 'existing': 'False'}))
        st = el('Storage', {'autoIndex': 'True', 'index': opt.get('index', 'None'), 'global': 'False', 'maxRepetitions': opt.get('reps', 1)})
        st.append(el('LanguageReference', {'name': 'English', 'id': 21}))
        f.append(st)
    f.append(el('TagList', {'primary': 'True'} if opt.get('uuid_key') else None, '#^FMI* #_FMI_0 ' if opt.get('uuid_key') else None))
    f.append(el('Annotation'))
    f.append(el('DisplayNames', {'enable': 'False'}))
    return f


def build_xml(db, base_xml, out_xml):
    tree = ET.parse(base_xml)
    root = tree.getroot()
    root.set('File', f'{db}.fmp12')
    root.set('UUID', uid(db, 'file'))
    add = root.find('Structure/AddAction')
    keep = {'FileAccessCatalog', 'PasteIndexList', 'ThemeCatalog', 'ExtendedPrivilegesCatalog'}
    old = {c.tag: c for c in list(add)}
    for c in list(add):
        add.remove(c)

    def catalog(tag, members):
        return el(tag, {'membercount': len(members)})

    bt = catalog('BaseTableCatalog', TABLES)
    bt.append(el('SortOrder', text='1'))
    bt.append(el('CustomOrderList', children=[el('key', text=str(t[0])) for t in TABLES]))
    bt.append(uuid_el(db, 'basetablecatalog'))
    for tid, name, _ in TABLES:
        bt.append(el('BaseTable', {'id': tid, 'comment': '', 'name': name}, children=[
            el('UUID', {'modifications': '0', 'userName': 'fm-rebuild', 'accountName': 'Admin', 'timestamp': STAMP}, uid('bt', tid)),
            el('SourceUUID', text=uid('btsrc', tid)), el('TagList')]))

    toc = catalog('TableOccurrenceCatalog', OCCURRENCES)
    toc.append(el('CustomOrderList', children=[el('key', text=str(o[0])) for o in OCCURRENCES]))
    toc.append(uuid_el(db, 'tocatalog'))
    toc.append(el('TagList'))
    for i, (oid, name, tid) in enumerate(OCCURRENCES):
        btname = next(t[1] for t in TABLES if t[0] == tid)
        toc.append(el('TableOccurrence', {'View': 'Full', 'height': 120, 'id': oid, 'name': name, 'type': 'Local'}, children=[
            el('UUID', {'modifications': '0', 'userName': 'fm-rebuild', 'accountName': 'Admin', 'timestamp': STAMP}, uid('to', oid)),
            el('SourceUUID', text=uid('tosrc', oid)),
            el('BaseTableSourceReference', {'type': 'BaseTableReference'}, children=[
                el('BaseTableReference', {'id': tid, 'name': btname, 'UUID': uid('bt', tid)})]),
            el('CoordRect', {'top': 20, 'left': 20 + 200 * i, 'bottom': 140, 'right': 170 + 200 * i}),
            el('Color', {'r': 0, 'g': 0, 'b': 0, 'a': 0}),
            el('TagList')]))

    fft = catalog('FieldsForTables', TABLES)
    for tid, name, fields in TABLES:
        fc = el('FieldCatalog')
        fc.append(el('SortOrder', text='1'))
        fc.append(el('CustomOrderList', children=[el('key', text=str(i + 1)) for i in range(len(fields))]))
        fc.append(uuid_el(db, 'fieldcatalog', tid))
        fc.append(el('TagList'))
        fc.append(el('BaseTableReference', {'id': tid, 'name': name, 'UUID': uid('bt', tid)}))
        ol = el('ObjectList', {'membercount': len(fields)})
        for i, (fname, dtype, opt) in enumerate(fields):
            ol.append(field(db, tid, i + 1, fname, dtype, opt))
        fc.append(ol)
        fft.append(fc)

    rc = catalog('RelationshipCatalog', RELATIONSHIPS)
    rc.append(uuid_el(db, 'relcatalog'))
    for rid, lto, lf, rto, rf in RELATIONSHIPS:
        def side(to_id, fname):
            tid = next(o[2] for o in OCCURRENCES if o[0] == to_id)
            fid = field_id(tid, fname)
            return el('FieldReference', {'id': fid, 'name': fname, 'UUID': uid(db, 'field', tid, fid)}, children=[to_ref(to_id)])
        rc.append(el('Relationship', {'id': rid}, children=[
            uuid_el(db, 'rel', rid), el('SourceUUID', text=uid('relsrc', rid)),
            el('LeftTable', {'cascadeCreate': 'False', 'cascadeDelete': 'False', 'type': 'Local'}, children=[to_ref(lto)]),
            el('RightTable', {'cascadeCreate': 'False', 'cascadeDelete': 'False', 'type': 'Local'}, children=[to_ref(rto)]),
            el('JoinPredicateList', {'membercount': 1}, children=[el('JoinPredicate', {'type': 'Equal'}, children=[
                el('LeftField', children=[side(lto, lf)]), el('RightField', children=[side(rto, rf)])])]),
            el('TagList')]))

    ps = old['PrivilegeSetsCatalog']
    ps.set('membercount', str(3 + len(PRIVSETS)))
    col = ps.find('CustomOrderList')
    objs = ps.find('ObjectList')
    objs.set('membercount', str(3 + len(PRIVSETS)))
    template_ro = next(p for p in objs if p.get('name') == '[Read-Only Access]')
    template_de = next(p for p in objs if p.get('name') == '[Data Entry Only]')
    for pid, pname, view, _ in PRIVSETS:
        p = copy.deepcopy(template_de if view == 'Edit' else template_ro)
        p.set('id', str(pid)); p.set('name', pname)
        p.find('UUID').text = uid(db, 'privset', pid)
        p.find('Description').text = f'fm-rebuild fixture: {pname}'
        p.find('access').set('default', 'False')
        objs.append(p)
        col.append(el('key', text=str(pid)))

    ext = old['ExtendedPrivilegesCatalog']
    for ep in ext.find('ObjectList'):
        wanted = [(1, '[Full Access]')] if ep.get('name') in ('fmodata', 'fmapp') else []
        wanted += [(pid, pname) for pid, pname, _, exts in PRIVSETS if ep.get('name') in exts]
        if not wanted:
            continue
        ol = ep.find('ObjectList')
        if ol is None:
            ol = el('ObjectList'); ep.append(ol)
        have = {r.get('id') for r in ol}
        for pid, pname in wanted:
            if str(pid) not in have:
                ol.append(el('PrivilegeSetReference', {'id': pid, 'name': pname}))
        ol.set('membercount', str(len(ol)))

    ac = old['AccountsCatalog']
    ac.set('membercount', str(1 + len(ACCOUNTS)))
    ao = ac.find('ObjectList')
    guest = next(a for a in ao if a.find('Authentication/AccountName').text == '[Guest]')
    for a in list(ao):
        if a is not guest:
            ao.remove(a)
    pnames = {1: '[Full Access]', 2: '[Data Entry Only]', 3: '[Read-Only Access]', **{p[0]: p[1] for p in PRIVSETS}}
    for aid, _key, aname, pid, enabled in ACCOUNTS:
        ao.append(el('Account', {'id': aid, 'kind': 0, 'type': 'FileMaker', 'enable': 'True' if enabled else 'False'}, children=[
            uuid_el(db, 'account', aid), el('TagList'), el('Description'),
            el('Authentication', children=[el('AccountName', text=aname)]),
            el('PrivilegeSetReference', {'id': pid, 'name': pnames[pid]})]))
    ao.set('membercount', str(1 + len(ACCOUNTS)))

    order = [old['FileAccessCatalog'], bt, toc, fft, rc, old['PasteIndexList'], old['ThemeCatalog'], ps, ext, ac]
    for c in order:
        add.append(c)
    add.set('membercount', str(len(order)))
    ET.indent(tree, '\t')
    tree.write(out_xml, encoding='UTF-8', xml_declaration=True)


def run(cmd, log, redact=()):
    shown = [('<redacted>' if a in redact else a) for a in cmd]
    r = subprocess.run(cmd, capture_output=True, text=True)
    out = r.stdout + r.stderr
    for s in redact:
        out = out.replace(s, '<redacted>')
    log.append({'cmd': shown, 'rc': r.returncode, 'output': out[-4000:]})
    if r.returncode != 0:
        raise SystemExit(f'command failed rc={r.returncode}: {shown}\n{out}')
    return out


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def credentials():
    if os.path.exists(CREDS):
        return json.load(open(CREDS))
    os.makedirs(os.path.dirname(CREDS), mode=0o700, exist_ok=True)
    data = {db: {a[1]: {'account': a[2], 'password': secrets.token_urlsafe(12)} for a in ACCOUNTS} for db in DATABASES}
    # one non-ASCII password to exercise Unicode password handling
    for db in DATABASES:
        data[db]['unicode']['password'] = 'Ünï-' + secrets.token_urlsafe(9)
    fd = os.open(CREDS, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    return data


def main():
    force = '--force' in sys.argv
    stamp = datetime.datetime.now().strftime('%Y%m%dT%H%M%S')
    work = os.path.join(FX, 'runs', f'build-{stamp}')
    os.makedirs(work)
    log = []
    creds = credentials()
    base = os.path.join(work, 'template.fmp12')
    shutil.copyfile(TEMPLATE, base)
    run([FMDT26, '--saveAsXML', base, 'Admin', '', '-t', os.path.join(work, 'template.xml'), '-q'], log)
    manifest = {'built_at': stamp, 'builder': 'ops/fixtures/build_native_fixtures.py', 'template': {'path': TEMPLATE, 'sha256': sha(TEMPLATE)},
                'tools': {'FMDeveloperTool26': sha(FMDT26), 'FMUpgradeTool26': sha(FMUT26), 'FMDeveloperTool21': sha(FMDT21)},
                'credentials_file': os.path.relpath(CREDS, ROOT), 'records': 0, 'databases': {}}
    for db in DATABASES:
        # --generateDBFile ignores -dest_path: it writes "<File attribute>.fmp12" next to the XML
        # (or "<name> Copy.fmp12" if that name exists) plus GenerateDBFile.log.
        gen_dir = os.path.join(work, db)
        os.makedirs(gen_dir)
        xml = os.path.join(gen_dir, f'{db}.xml')
        build_xml(db, os.path.join(work, 'template.xml'), xml)
        run([FMUT26, '--generateDBFile', '-src_path', xml, '-dest_path', os.path.join(gen_dir, f'{db}.fmp12')], log)
        fmp = os.path.join(gen_dir, f'{db}.fmp12')
        if not os.path.exists(fmp):
            raise SystemExit(f'no generated file for {db}: {os.listdir(gen_dir)}')
        glog = open(os.path.join(gen_dir, 'GenerateDBFile.log'), encoding='utf-8-sig').read()
        if 'Nodes failed: 0.' not in glog:
            raise SystemExit(f'generation reported failures for {db}:\n{glog[-3000:]}')
        # passwords: Admin last, since every call authenticates as Admin
        accounts = sorted(ACCOUNTS, key=lambda a: a[1] == 'admin')
        admin_pw = ''
        for _aid, key, aname, _pid, _en in accounts:
            pw = creds[db][key]['password']
            run([FMDT26, '--changeAccountPassword', fmp, 'Admin', admin_pw, '-tu', aname, '-np', pw, '-q'], log, redact=(pw, admin_pw) if admin_pw else (pw,))
            if key == 'admin':
                admin_pw = pw
        check = os.path.join(work, f'{db}-check.fmp12')
        shutil.copyfile(fmp, check)
        out = run([FMDT21, '--checkConsistency', check], log)
        os.remove(check)
        if 'found no problems' not in out:
            raise SystemExit(f'consistency check did not pass for {db}:\n{out}')
        dest = os.path.join(FX, 'originals', f'{db}-schema.fmp12')
        if os.path.exists(dest):
            if not force:
                raise SystemExit(f'{dest} exists; originals are frozen (use --force only for a deliberate rebuild)')
            os.chmod(dest, 0o644); os.remove(dest)
        shutil.copyfile(fmp, dest)
        os.chmod(dest, stat.S_IRUSR | stat.S_IRGRP)
        manifest['databases'][db] = {'path': os.path.relpath(dest, ROOT), 'bytes': os.path.getsize(dest), 'sha256': sha(dest),
                                     'xml_sha256': sha(xml), 'consistency': 'FMDeveloperTool 21.1.1 --checkConsistency: no problems',
                                     'tables': [t[1] for t in TABLES], 'occurrences': [o[1] for o in OCCURRENCES],
                                     'accounts': [{'key': a[1], 'name': a[2], 'privilege_set_id': a[3], 'enabled': a[4]} for a in ACCOUNTS],
                                     'privilege_sets': [{'id': p[0], 'name': p[1], 'records': p[2], 'extended': p[3]} for p in PRIVSETS]}
    manifest['log'] = log
    with open(os.path.join(FX, 'fixture-manifest.json'), 'w') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    with open(os.path.join(work, 'build-log.json'), 'w') as f:
        json.dump(log, f, ensure_ascii=False, indent=1)
    print(json.dumps({k: v for k, v in manifest.items() if k != 'log'}, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
