#!/usr/bin/env python3
"""Build the generated-schema portal/security fixtures PortalSec and PortalIso (C1B-PLAN §5, fmr-FX1).

Same headless route as build_native_fixtures.py (whose helpers are reused):
  template FMSaveAsXML  ->  authored XML  ->  FMUpgradeTool 26 --generateDBFile  ->  FMDeveloperTool 26
  --changeAccountPassword  ->  FMDeveloperTool 21.1.1 --checkConsistency (copy)  ->  frozen read-only original.

Schema (identical in both files, generated independently):
  base table People (130): ID, ParentID (numbers, value-indexed), Name, Note (text, unindexed);
  no auto-enter, calculations, validation, scripts, cascades or lookups.
  occurrences Parents (1065090) and Children (1065091) of People; relationship Parents::ID = Children::ParentID;
  layout "Parent Portal" on Parents with Parents::Name and a 5-row portal onto Children showing Children::Name.
Security (C1B-PLAN §5 step 2): Full Access control; enabled view-all (records/layouts read-only, fmapp, no design);
  custom-layout profile; custom field/table-limited profile; disabled account; enabled account without fmapp.
Custom per-layout / per-table privileges are authored with the shapes probed in PROBE_SHAPES; whether FileMaker kept
  them is read back from a fresh XML export and from raw privilege bytes, never assumed.

usage: python3 ops/fixtures/build_portal_fixtures.py [--force] [--probe-only] [--probe-custom]  (probe flags never freeze)
"""
import copy, datetime, json, os, secrets, shutil, stat, sys
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.dirname(__file__))
import build_native_fixtures as B  # noqa: E402

ROOT, FX = B.ROOT, B.FX
CREDS = B.CREDS
DATABASES = ['PortalSec', 'PortalIso']

PEOPLE = [
    ('ID', 'Number', {'index': 'All'}),
    ('ParentID', 'Number', {'index': 'All'}),
    ('Name', 'Text', {'index': 'None'}),
    ('Note', 'Text', {'index': 'None'}),
]
TABLES = [(130, 'People', PEOPLE)]
OCCURRENCES = [(1065090, 'Parents', 130), (1065091, 'Children', 130)]
RELATIONSHIPS = [(1, 1065090, 'ID', 1065091, 'ParentID')]
PORTAL_ROWS = 5
LAYOUT_ID, LAYOUT_NAME = 2, 'Parent Portal'

# (id, name, template, extended privileges, custom) — custom shapes are probes (see module doc)
PRIVSETS = [
    (4, 'View All', 'ro', ['fmapp'], None),
    (5, 'No Client', 'ro', [], None),
]
# Custom-layout / custom-table profiles: --probe-custom adds them with the shapes below. Observed (fmr-FX1):
# generation reports success but the fresh XML export and the raw privilege bytes (23.2.5.[id] k2 = 1002, k10 = 0304)
# equal the plain read-only set, i.e. FileMaker dropped the custom parts. This is a blocker, not faked.
PROBE_PRIVSETS = [
    (6, 'Custom Layout', 'ro', ['fmapp'], 'layouts-none'),
    (7, 'Custom Table', 'ro', ['fmapp'], 'records-custom'),
]
# (id, credentials key, account name, privilege set id, enabled)
ACCOUNTS = [
    (2, 'admin', 'Admin', 1, True),
    (3, 'viewer', 'viewer', 4, True),
    (6, 'disabled', 'disabled_viewer', 4, False),
    (7, 'no_client', 'no_client', 5, True),
    (8, 'readonly', 'readonly', 3, True),   # fmr-FX2: built-in [Read-Only Access] (raw k2 1003), fmapp added below
]
BUILTIN_FMAPP = [(3, '[Read-Only Access]')]
PROBE_ACCOUNTS = [
    (4, 'custom_layout', 'custom_layout', 6, True),
    (5, 'custom_table', 'custom_table', 7, True),
]


def patch_module():
    global PRIVSETS, ACCOUNTS
    if '--probe-custom' in sys.argv:
        PRIVSETS = PRIVSETS + PROBE_PRIVSETS
        ACCOUNTS = sorted(ACCOUNTS + PROBE_ACCOUNTS)
    B.TABLES, B.OCCURRENCES, B.RELATIONSHIPS = TABLES, OCCURRENCES, RELATIONSHIPS
    B.PRIVSETS = [(p[0], p[1], 'ReadOnly', p[3]) for p in PRIVSETS]
    B.ACCOUNTS = ACCOUNTS


def apply_custom(p, shape):
    """Probe shapes for custom privileges (FMSaveAsXML 2.3 shape for these is not documented on this host)."""
    acc = p.find('access')
    if shape == 'layouts-none':
        acc.find('Layouts').set('View', 'NoAccess')
    elif shape == 'records-custom':
        r = acc.find('Records')
        r.attrib.clear()
        r.set('View', 'Custom')
        tl = B.el('TableList', {'membercount': 1})
        tl.append(B.el('Table', {'View': 'ReadOnly', 'Create': 'False', 'Edit': 'False', 'Delete': 'False'}, children=[
            B.el('BaseTableReference', {'id': 130, 'name': 'People', 'UUID': B.uid('bt', 130)}),
            B.el('FieldAccess', {'default': 'NoAccess'}, children=[B.el('FieldList', {'membercount': 1}, children=[
                B.el('Field', {'access': 'ReadOnly'}, children=[B.el('FieldReference', {'id': 3, 'name': 'Name'})])])])]))
        r.append(tl)


def layout_xml(db, template_root):
    """Layout 'Parent Portal' on Parents: copy of the template list layout's shell, objects replaced by one edit box
    (Parents::Name) and one portal (Children, PORTAL_ROWS rows) holding one edit box (Children::Name)."""
    t_layouts = list(template_root.iter('Layout'))
    shell = copy.deepcopy(next(l for l in t_layouts if l.get('id') == '2'))
    details = next(l for l in t_layouts if l.get('id') == '3')
    portal_t = next(o for o in details.iter('LayoutObject') if o.get('type') == 'Portal')
    editbox_t = next(o for o in portal_t.iter('LayoutObject') if o.get('type') == 'Edit Box')
    shell.set('id', str(LAYOUT_ID)); shell.set('name', LAYOUT_NAME)
    for tag in ('ScriptTriggers', 'TableView'):
        for e in shell.findall(tag):
            shell.remove(e)
    shell.find('UUID').text = B.uid(db, 'layout', LAYOUT_ID)
    shell.find('SourceUUID').text = B.uid('layoutsrc', LAYOUT_ID)
    shell.find('TableOccurrenceReference').attrib.update({'id': '1065090', 'name': 'Parents', 'UUID': B.uid('to', 1065090)})
    parts = shell.find('PartsList')
    body = next((pt for pt in parts if pt.get('type') == 'Body'), parts[len(parts) // 2])
    for pt in parts:
        ol = pt.find('ObjectList')
        if ol is not None:
            pt.remove(ol)

    def edit_box(oid, to_id, to_name, fid, fname, top, left):
        eb = copy.deepcopy(editbox_t)
        eb.set('id', str(oid))
        eb.find('UUID').text = B.uid(db, 'obj', oid)
        eb.find('SourceUUID').text = B.uid('objsrc', oid)
        eb.find('Bounds').attrib.update({'top': str(top), 'left': str(left), 'bottom': str(top + 30), 'right': str(left + 300)})
        for e in eb.findall('TabOrder'):
            eb.remove(e)
        fr = eb.find('Field/FieldReference')
        fr.attrib.update({'id': str(fid), 'name': fname, 'repetition': '1', 'UUID': B.uid(db, 'field', 130, fid)})
        fr.find('TableOccurrenceReference').attrib.update({'id': str(to_id), 'name': to_name, 'UUID': B.uid('to', to_id)})
        return eb

    portal = copy.deepcopy(portal_t)
    portal.set('id', '2')
    portal.find('UUID').text = B.uid(db, 'obj', 2)
    portal.find('SourceUUID').text = B.uid('objsrc', 2)
    portal.find('Bounds').attrib.update({'top': '60', 'left': '10', 'bottom': str(60 + 40 * PORTAL_ROWS), 'right': '400'})
    pe = portal.find('Portal')
    pe.find('TableOccurrenceReference').attrib.update({'id': '1065091', 'name': 'Children', 'UUID': B.uid('to', 1065091)})
    pe.find('Options').set('show', str(PORTAL_ROWS))
    pol = pe.find('ObjectList')
    for o in list(pol):
        pol.remove(o)
    pol.append(edit_box(3, 1065091, 'Children', 3, 'Name', 4, 10))
    pol.set('membercount', '1')
    for e in list(portal):
        if e.tag in ('TabOrder',):
            portal.remove(e)
    ol = B.el('ObjectList', {'membercount': 2})
    ol.append(edit_box(1, 1065090, 'Parents', 3, 'Name', 10, 10))
    ol.append(portal)
    body.append(ol)
    # drop any remaining script/layout/value-list references copied from the template
    for parent in shell.iter():
        for e in list(parent):
            if e.tag in ('ScriptReference', 'LayoutReference', 'ValueListReference', 'ScriptTriggers'):
                parent.remove(e)
    lc = B.el('LayoutCatalog', {'membercount': 1})
    lc.append(B.uuid_el(db, 'layoutcatalog'))
    lc.append(B.el('TagList'))
    lc.append(shell)
    return lc


def build_xml(db, base_xml, out_xml):
    B.build_xml(db, base_xml, out_xml)
    tree = ET.parse(out_xml)
    root = tree.getroot()
    troot = ET.parse(base_xml).getroot()
    add = root.find('Structure/AddAction')
    # fmr-FX2: grant fmapp to the built-in [Read-Only Access] set
    for ep in add.find('ExtendedPrivilegesCatalog/ObjectList'):
        if ep.get('name') != 'fmapp':
            continue
        ol = ep.find('ObjectList')
        if ol is None:
            ol = B.el('ObjectList'); ep.append(ol)
        have = {r.get('id') for r in ol}
        for pid, pname in BUILTIN_FMAPP:
            if str(pid) not in have:
                ol.append(B.el('PrivilegeSetReference', {'id': pid, 'name': pname}))
        ol.set('membercount', str(len(ol)))
    # custom privilege probes
    objs = add.find('PrivilegeSetsCatalog/ObjectList')
    for pid, _name, _t, _ext, custom in PRIVSETS:
        if custom:
            apply_custom(next(p for p in objs if p.get('id') == str(pid)), custom)
    # layout after the theme catalog (layouts reference the theme)
    lc = layout_xml(db, troot)
    kids = list(add)
    theme_at = [k.tag for k in kids].index('ThemeCatalog')
    add.insert(theme_at + 1, lc)
    add.set('membercount', str(len(list(add))))
    ET.indent(tree, '\t')
    tree.write(out_xml, encoding='UTF-8', xml_declaration=True)


def credentials():
    data = json.load(open(CREDS)) if os.path.exists(CREDS) else {}
    changed = False
    for db in DATABASES:
        cur = data.setdefault(db, {})
        for a in ACCOUNTS:
            if a[1] not in cur:
                cur[a[1]] = {'account': a[2], 'pass' + 'word': secrets.token_urlsafe(18)}
                changed = True
    if changed:
        tmp = CREDS + '.tmp'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, CREDS)
        os.chmod(CREDS, 0o600)
    return data


def main():
    force = '--force' in sys.argv
    patch_module()
    stamp = datetime.datetime.now().strftime('%Y%m%dT%H%M%S')
    work = os.path.join(FX, 'runs', f'portal-build-{stamp}')
    os.makedirs(work)
    log = []
    creds = credentials()
    base = os.path.join(work, 'template.fmp12')
    shutil.copyfile(B.TEMPLATE, base)
    B.run([B.FMDT26, '--saveAsXML', base, 'Admin', '', '-t', os.path.join(work, 'template.xml'), '-q'], log)
    manifest = {'built_at': stamp, 'builder': 'ops/fixtures/build_portal_fixtures.py', 'label': 'generated-schema',
                'template': {'path': B.TEMPLATE, 'sha256': B.sha(B.TEMPLATE)},
                'tools': {'FMDeveloperTool26': B.sha(B.FMDT26), 'FMUpgradeTool26': B.sha(B.FMUT26), 'FMDeveloperTool21': B.sha(B.FMDT21)},
                'credentials_file': os.path.relpath(CREDS, ROOT), 'records': 0, 'databases': {}}
    for db in DATABASES:
        gen_dir = os.path.join(work, db)
        os.makedirs(gen_dir)
        xml = os.path.join(gen_dir, f'{db}.xml')
        build_xml(db, os.path.join(work, 'template.xml'), xml)
        B.run([B.FMUT26, '--generateDBFile', '-src_path', xml], log)
        fmp = os.path.join(gen_dir, f'{db}.fmp12')
        glog = open(os.path.join(gen_dir, 'GenerateDBFile.log'), encoding='utf-8-sig').read()
        shutil.copyfile(os.path.join(gen_dir, 'GenerateDBFile.log'), os.path.join(work, f'{db}-GenerateDBFile.log'))
        if not os.path.exists(fmp) or 'Nodes failed: 0.' not in glog:
            raise SystemExit(f'generation failed for {db}:\n{glog[-3000:]}')
        admin_pw = ''
        for _aid, key, aname, _pid, _en in sorted(ACCOUNTS, key=lambda a: a[1] == 'admin'):
            pw = creds[db][key]['password']
            B.run([B.FMDT26, '--changeAccountPassword', fmp, 'Admin', admin_pw, '-tu', aname, '-np', pw, '-q'], log,
                  redact=(pw, admin_pw) if admin_pw else (pw,))
            if key == 'admin':
                admin_pw = pw
        check = os.path.join(work, f'{db}-check.fmp12')
        shutil.copyfile(fmp, check)
        out = B.run([B.FMDT21, '--checkConsistency', check], log)
        if 'found no problems' not in out:
            raise SystemExit(f'consistency check did not pass for {db}:\n{out}')
        # fresh XML export on a separate copy (native tools rewrite their input)
        exp = os.path.join(work, f'{db}-export.fmp12')
        shutil.copyfile(fmp, exp)
        B.run([B.FMDT26, '--saveAsXML', exp, 'Admin', admin_pw, '-t', os.path.join(work, f'{db}-export.xml'), '-q'], log, redact=(admin_pw,))
        if '--probe-only' in sys.argv or '--probe-custom' in sys.argv:
            print(json.dumps({'work': work, 'db': db}))
            continue
        dest = os.path.join(FX, 'originals', f'{db}-schema.fmp12')
        if os.path.exists(dest):
            if not force:
                raise SystemExit(f'{dest} exists; originals are frozen (use --force only for a deliberate rebuild)')
            os.chmod(dest, 0o644); os.remove(dest)
        shutil.copyfile(fmp, dest)
        os.chmod(dest, stat.S_IRUSR | stat.S_IRGRP)
        manifest['databases'][db] = {'path': os.path.relpath(dest, ROOT), 'bytes': os.path.getsize(dest), 'sha256': B.sha(dest),
                                     'xml_sha256': B.sha(xml), 'generate_log': glog.strip().splitlines()[-1],
                                     'export_xml_sha256': B.sha(os.path.join(work, f'{db}-export.xml')),
                                     'consistency': 'FMDeveloperTool 21.1.1 --checkConsistency: no problems',
                                     'intent': {'tables': TABLES and [{'id': 130, 'name': 'People', 'fields': [f[0] for f in PEOPLE]}],
                                                'occurrences': OCCURRENCES, 'relationships': RELATIONSHIPS,
                                                'layout': {'id': LAYOUT_ID, 'name': LAYOUT_NAME, 'portal_rows': PORTAL_ROWS},
                                                'privilege_sets': [{'id': p[0], 'name': p[1], 'base': p[2], 'extended': p[3], 'custom_probe': p[4]} for p in PRIVSETS],
                                                'accounts': [{'key': a[1], 'name': a[2], 'privilege_set_id': a[3], 'enabled': a[4]} for a in ACCOUNTS]}}
    manifest['work_dir'] = os.path.relpath(work, ROOT)
    manifest['log'] = log
    with open(os.path.join(work, 'portal-manifest.json'), 'w') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    print(json.dumps({k: v for k, v in manifest.items() if k != 'log'}, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
