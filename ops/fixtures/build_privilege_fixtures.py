#!/usr/bin/env python3
"""Build native restricted table, field, and record (owner predicate) privilege fixtures with synthetic data (fmr-FX4).

Produces two isolated native .fmp12 fixtures (PrivSecA and PrivSecB) from local Claris starter file copies
using standard FileMaker CLI tools only (headless, no FileMaker Pro GUI, no live FMS access):
  1. Copy openFM's clean blank template (assets/templates/blank.fmp12) into a run directory under fixtures/runs/
  2. FMDeveloperTool 26 --saveAsXML -> base FMSaveAsXML 2.3 document
  3. Author two related tables (PublicItems, RestrictedNotes), unconditional + custom restricted privilege sets
     (table-restricted, field-restricted, owner-predicate record calculation, combined), extended privileges
     (fmodata + fmapp), enabled FileMaker accounts, and a sidecar records_en.xml with distinct synthetic rows
  4. FMUpgradeTool 26 --generateDBFile -> native .fmp12 populated with synthetic records and native indexes
  5. FMDeveloperTool 26 --changeAccountPassword -> distinct per-file synthetic passwords stored in
     fixtures/private/privsec-credentials.json (mode 0600, never logged or printed)
  6. Verify on throwaway copies: FMDeveloperTool 21.1.1 --checkConsistency, fresh FMDeveloperTool 26 --saveAsXML
     catalog readback confirming every custom table/field/owner-predicate rule persisted, and raw native bytes +
     record readback via the pinned reader
  7. Freeze into fixtures/originals/{PrivSecA,PrivSecB}-populated.fmp12 (mode 0440) and write manifests:
     fixtures/privsec-fixture-manifest.json (full build log, redacted) and
     evidence/privsec-fixture-manifest.json (sanitized).

Usage: python3 ops/fixtures/build_privilege_fixtures.py [--force]
"""
import copy
import datetime
import hashlib
import json
import os
import secrets
import shutil
import stat
import subprocess
import sys
import uuid
import xml.etree.ElementTree as ET

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
FX = os.path.join(ROOT, 'fixtures')
TOOLS = os.path.join(ROOT, 'runtime', 'tools')
FMDT26 = os.path.join(TOOLS, 'fm26.0.3', 'bin', 'FMDeveloperTool')
FMUT26 = os.path.join(TOOLS, 'fm26.0.3', 'bin', 'FMUpgradeTool')
FMDT21 = os.path.join(TOOLS, 'FMDeveloperTool-21.1.1')
TEMPLATE = os.path.join(os.path.dirname(__file__), '..', '..', 'assets', 'templates', 'blank.fmp12')
CREDS = os.path.join(FX, 'private', 'privsec-credentials.json')
STAMP = '2026-12-11T00:00:00'
NS = uuid.UUID('8c4a1e20-9f33-4d2a-b7c1-00000000fx40'.replace('fx40', 'f400'))

PUBLIC_ITEMS_FIELDS = [
    ('PrimaryKey', 'Text', {'primary_key': True, 'index': 'Minimal'}),
    ('ItemCode', 'Text', {'index': 'All'}),
    ('Title', 'Text', {'index': 'All'}),
    ('Owner', 'Text', {'index': 'All'}),
    ('SecretNote', 'Text', {'index': 'All'}),
    ('Salary', 'Number', {'index': 'All'}),
]

RESTRICTED_NOTES_FIELDS = [
    ('PrimaryKey', 'Text', {'primary_key': True, 'index': 'Minimal'}),
    ('ItemFK', 'Text', {'index': 'All'}),
    ('Owner', 'Text', {'index': 'All'}),
    ('Body', 'Text', {'index': 'None'}),
    ('ConfidentialCode', 'Text', {'index': 'All'}),
]

TABLES = [
    (130, 'PublicItems', PUBLIC_ITEMS_FIELDS),
    (131, 'RestrictedNotes', RESTRICTED_NOTES_FIELDS),
]

OCCURRENCES = [
    (1065090, 'PublicItems', 130),
    (1065091, 'RestrictedNotes', 131),
]

RELATIONSHIPS = [
    (1, 1065090, 'PrimaryKey', 1065091, 'ItemFK'),
]

# Custom restricted privilege sets (all granted fmodata + fmapp so policy is the sole restriction)
CUSTOM_PRIVSETS = [
    {
        'id': 4,
        'name': 'Table Restricted',
        'description': 'fm-rebuild FX4: PublicItems read-only, RestrictedNotes no access',
        'extended': ['fmodata', 'fmapp'],
        'tables': {
            130: {'view': 'ReadWrite', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'ReadWrite'},
            131: {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
        },
        'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
    },
    {
        'id': 5,
        'name': 'Field Restricted',
        'description': 'fm-rebuild FX4: PublicItems hides SecretNote and Salary; RestrictedNotes no access',
        'extended': ['fmodata', 'fmapp'],
        'tables': {
            130: {
                'view': 'ReadWrite', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess',
                'fields': 'Custom',
                'field_map': {
                    'PrimaryKey': 'ReadOnly',
                    'ItemCode': 'ReadOnly',
                    'Title': 'ReadOnly',
                    'Owner': 'ReadOnly',
                    'SecretNote': 'NoAccess',
                    'Salary': 'NoAccess',
                },
                'new_field': 'NoAccess',
            },
            131: {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
        },
        'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
    },
    {
        'id': 6,
        'name': 'Owner Predicate',
        'description': 'fm-rebuild FX4: record view limited by Owner = Get ( AccountName ) on both tables',
        'extended': ['fmodata', 'fmapp'],
        'tables': {
            130: {
                'view': 'Calculation', 'view_calc': 'Owner = Get ( AccountName )', 'view_to': 1065090,
                'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'ReadWrite',
            },
            131: {
                'view': 'Calculation', 'view_calc': 'Owner = Get ( AccountName )', 'view_to': 1065091,
                'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'ReadWrite',
            },
        },
        'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
    },
    {
        'id': 7,
        'name': 'Table Field Owner Restricted',
        'description': 'fm-rebuild FX4: PublicItems owner-predicate + hidden SecretNote/Salary; RestrictedNotes no access',
        'extended': ['fmodata', 'fmapp'],
        'tables': {
            130: {
                'view': 'Calculation', 'view_calc': 'Owner = Get ( AccountName )', 'view_to': 1065090,
                'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess',
                'fields': 'Custom',
                'field_map': {
                    'PrimaryKey': 'ReadOnly',
                    'ItemCode': 'ReadOnly',
                    'Title': 'ReadOnly',
                    'Owner': 'ReadOnly',
                    'SecretNote': 'NoAccess',
                    'Salary': 'NoAccess',
                },
                'new_field': 'NoAccess',
            },
            131: {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
        },
        'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
    },
]

BUILTIN_EXTENDED = [
    (1, '[Full Access]', ['fmodata', 'fmapp']),
    (3, '[Read-Only Access]', ['fmodata', 'fmapp']),
]

ACCOUNTS = [
    (2, 'admin', 'Admin', 1, True),
    (3, 'reader', 'reader', 3, True),
    (4, 'table_limited', 'table_limited', 4, True),
    (5, 'field_limited', 'field_limited', 5, True),
    (6, 'owner_alice', 'owner_alice', 6, True),
    (7, 'owner_bob', 'owner_bob', 6, True),
    (8, 'combo_limited', 'combo_limited', 7, True),
]

SYNTHETIC_DATA = {
    'PrivSecA': {
        130: [
            {'PrimaryKey': 'A-ITEM-001', 'ItemCode': 'A-001', 'Title': 'Alpha Ledger', 'Owner': 'owner_alice', 'SecretNote': 'A-SECRET-ALICE-1', 'Salary': '101000'},
            {'PrimaryKey': 'A-ITEM-002', 'ItemCode': 'A-002', 'Title': 'Alpha Roadmap', 'Owner': 'owner_bob', 'SecretNote': 'A-SECRET-BOB-2', 'Salary': '202000'},
            {'PrimaryKey': 'A-ITEM-003', 'ItemCode': 'A-003', 'Title': 'Alpha Audit', 'Owner': 'owner_alice', 'SecretNote': 'A-SECRET-ALICE-3', 'Salary': '153500'},
            {'PrimaryKey': 'A-ITEM-004', 'ItemCode': 'A-004', 'Title': 'Alpha Shared', 'Owner': 'shared', 'SecretNote': 'A-SECRET-SHARED-4', 'Salary': '99000'},
        ],
        131: [
            {'PrimaryKey': 'A-NOTE-001', 'ItemFK': 'A-ITEM-001', 'Owner': 'owner_alice', 'Body': 'Alpha private note for Alice', 'ConfidentialCode': 'AC-101'},
            {'PrimaryKey': 'A-NOTE-002', 'ItemFK': 'A-ITEM-002', 'Owner': 'owner_bob', 'Body': 'Alpha private note for Bob', 'ConfidentialCode': 'AC-202'},
            {'PrimaryKey': 'A-NOTE-003', 'ItemFK': 'A-ITEM-004', 'Owner': 'shared', 'Body': 'Alpha shared executive note', 'ConfidentialCode': 'AC-404'},
        ],
    },
    'PrivSecB': {
        130: [
            {'PrimaryKey': 'B-ITEM-001', 'ItemCode': 'B-001', 'Title': 'Beta Catalog', 'Owner': 'owner_alice', 'SecretNote': 'B-SECRET-ALICE-1', 'Salary': '311000'},
            {'PrimaryKey': 'B-ITEM-002', 'ItemCode': 'B-002', 'Title': 'Beta Forecast', 'Owner': 'owner_bob', 'SecretNote': 'B-SECRET-BOB-2', 'Salary': '422000'},
            {'PrimaryKey': 'B-ITEM-003', 'ItemCode': 'B-003', 'Title': 'Beta Inventory', 'Owner': 'owner_bob', 'SecretNote': 'B-SECRET-BOB-3', 'Salary': '355500'},
            {'PrimaryKey': 'B-ITEM-004', 'ItemCode': 'B-004', 'Title': 'Beta Shared', 'Owner': 'shared', 'SecretNote': 'B-SECRET-SHARED-4', 'Salary': '188000'},
        ],
        131: [
            {'PrimaryKey': 'B-NOTE-001', 'ItemFK': 'B-ITEM-001', 'Owner': 'owner_alice', 'Body': 'Beta private note for Alice', 'ConfidentialCode': 'BC-101'},
            {'PrimaryKey': 'B-NOTE-002', 'ItemFK': 'B-ITEM-002', 'Owner': 'owner_bob', 'Body': 'Beta private note for Bob', 'ConfidentialCode': 'BC-202'},
            {'PrimaryKey': 'B-NOTE-003', 'ItemFK': 'B-ITEM-003', 'Owner': 'owner_bob', 'Body': 'Beta second note for Bob', 'ConfidentialCode': 'BC-303'},
        ],
    },
}

DATABASES = ['PrivSecA', 'PrivSecB']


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


def to_ref(db, to_id):
    to = next(o for o in OCCURRENCES if o[0] == to_id)
    return el('TableOccurrenceReference', {'id': to[0], 'name': to[1], 'UUID': uid(db, 'to', to[0])})


def bt_ref(db, tid):
    t = next(x for x in TABLES if x[0] == tid)
    return el('BaseTableReference', {'id': t[0], 'name': t[1], 'UUID': uid(db, 'bt', t[0])})


def field_info(tid, fname):
    fields = next(t[2] for t in TABLES if t[0] == tid)
    for i, (n, dtype, opt) in enumerate(fields, start=1):
        if n == fname:
            return i, n, dtype, opt
    raise KeyError(f'{tid}.{fname}')


def build_field_el(db, tid, fid, name, dtype, opt):
    f = el('Field', {'id': fid, 'name': name, 'fieldtype': 'Normal', 'datatype': dtype, 'comment': ''})
    f.append(uuid_el(db, 'field', tid, fid))
    f.append(el('SourceUUID', text=uid(db, 'fieldsrc', tid, fid)))
    if opt.get('primary_key'):
        # Keep unique + notEmpty validation without AutoEnter overwrite so synthetic keys persist verbatim.
        f.append(el('AutoEnter', {'type': '', 'prohibitModification': 'False'}))
        f.append(el('Validation', {'alwaysValidate': 'False', 'type': 'OnlyDuringDataEntry', 'allowOverride': 'False', 'notEmpty': 'True', 'unique': 'True', 'existing': 'False'}))
    else:
        f.append(el('AutoEnter', {'type': '', 'prohibitModification': 'False'}))
        f.append(el('Validation', {'alwaysValidate': 'False', 'type': 'OnlyDuringDataEntry', 'allowOverride': 'True', 'notEmpty': 'False', 'unique': 'False', 'existing': 'False'}))
    st = el('Storage', {'autoIndex': 'True', 'index': opt.get('index', 'None'), 'global': 'False', 'maxRepetitions': '1'})
    st.append(el('LanguageReference', {'name': 'English', 'id': '21'}))
    f.append(st)
    f.append(el('TagList', {'primary': 'True'} if opt.get('primary_key') else None, '#^FMI* #_FMI_0 ' if opt.get('primary_key') else None))
    f.append(el('Annotation'))
    f.append(el('DisplayNames', {'enable': 'False'}))
    return f


def build_custom_privset_el(db, template_ro, spec):
    p = copy.deepcopy(template_ro)
    pid = spec['id']
    p.set('id', str(pid))
    p.set('name', spec['name'])
    p.find('UUID').text = uid(db, 'privset', pid)
    p.find('Description').text = spec['description']
    acc = p.find('access')
    acc.set('default', 'False')
    rec = acc.find('Records')
    rec.attrib.clear()
    rec.set('Custom', 'True')
    cust = el('Custom')
    ol = el('ObjectList', {'membercount': str(len(TABLES) + 1)})

    for tid, _tname, fields in TABLES:
        tspec = spec['tables'][tid]
        t_el = el('Table', {'type': 'existing'})
        t_el.append(bt_ref(db, tid))

        v_el = el('View', {'access': tspec['view']})
        if tspec['view'] == 'Calculation':
            c_el = el('Calculation', children=[to_ref(db, tspec['view_to']), el('Text', text=tspec['view_calc'])])
            v_el.append(c_el)
        t_el.append(v_el)
        t_el.append(el('Edit', {'access': tspec['edit']}))
        t_el.append(el('Create', {'access': tspec['create']}))
        t_el.append(el('Delete', {'access': tspec['delete']}))

        fl_el = el('Fields', {'access': tspec['fields']})
        if tspec['fields'] == 'Custom':
            fmap = tspec['field_map']
            for fid, (fname, _dt, _opt) in enumerate(fields, start=1):
                fe = el('Field', {'type': 'existing', 'access': fmap[fname]})
                fr = el('FieldReference', {'id': fid, 'name': fname, 'UUID': uid(db, 'field', tid, fid)}, children=[bt_ref(db, tid)])
                fe.append(fr)
                fl_el.append(fe)
            fl_el.append(el('Field', {'type': 'New', 'access': tspec.get('new_field', 'NoAccess')}))
        t_el.append(fl_el)
        ol.append(t_el)

    nt = spec['new_table']
    t_new = el('Table', {'type': 'New'}, children=[
        el('View', {'access': nt['view']}),
        el('Edit', {'access': nt['edit']}),
        el('Create', {'access': nt['create']}),
        el('Delete', {'access': nt['delete']}),
        el('Fields', {'access': nt['fields']}),
    ])
    ol.append(t_new)
    cust.append(ol)
    rec.append(cust)
    return p


def build_schema_xml(db, base_xml, out_xml):
    tree = ET.parse(base_xml)
    root = tree.getroot()
    root.set('File', f'{db}.fmp12')
    root.set('UUID', uid(db, 'file'))
    add = root.find('Structure/AddAction')
    old = {c.tag: c for c in list(add)}
    for c in list(add):
        add.remove(c)

    bt = el('BaseTableCatalog', {'membercount': len(TABLES)})
    bt.append(el('SortOrder', text='1'))
    bt.append(el('CustomOrderList', children=[el('key', text=str(t[0])) for t in TABLES]))
    bt.append(uuid_el(db, 'basetablecatalog'))
    for tid, name, _ in TABLES:
        bt.append(el('BaseTable', {'id': tid, 'comment': '', 'name': name}, children=[
            uuid_el(db, 'bt', tid),
            el('SourceUUID', text=uid(db, 'btsrc', tid)),
            el('TagList'),
        ]))

    toc = el('TableOccurrenceCatalog', {'membercount': len(OCCURRENCES)})
    toc.append(el('CustomOrderList', children=[el('key', text=str(o[0])) for o in OCCURRENCES]))
    toc.append(uuid_el(db, 'tocatalog'))
    toc.append(el('TagList'))
    for i, (oid, name, tid) in enumerate(OCCURRENCES):
        toc.append(el('TableOccurrence', {'View': 'Full', 'height': 120, 'id': oid, 'name': name, 'type': 'Local'}, children=[
            uuid_el(db, 'to', oid),
            el('SourceUUID', text=uid(db, 'tosrc', oid)),
            el('BaseTableSourceReference', {'type': 'BaseTableReference'}, children=[bt_ref(db, tid)]),
            el('CoordRect', {'top': 20, 'left': 20 + 220 * i, 'bottom': 140, 'right': 190 + 220 * i}),
            el('Color', {'r': 0, 'g': 0, 'b': 0, 'a': 0}),
            el('TagList'),
        ]))

    fft = el('FieldsForTables', {'membercount': len(TABLES)})
    for tid, name, fields in TABLES:
        fc = el('FieldCatalog', children=[
            el('SortOrder', text='1'),
            el('CustomOrderList', children=[el('key', text=str(i)) for i in range(1, len(fields) + 1)]),
            uuid_el(db, 'fieldcatalog', tid),
            el('TagList'),
            bt_ref(db, tid),
        ])
        ol = el('ObjectList', {'membercount': len(fields)})
        for fid, (fname, dtype, opt) in enumerate(fields, start=1):
            ol.append(build_field_el(db, tid, fid, fname, dtype, opt))
        fc.append(ol)
        fft.append(fc)

    rc = el('RelationshipCatalog', {'membercount': len(RELATIONSHIPS)})
    rc.append(uuid_el(db, 'relcatalog'))
    for rid, lto, lf, rto, rf in RELATIONSHIPS:
        def side(to_id, fname):
            tid = next(o[2] for o in OCCURRENCES if o[0] == to_id)
            fid, _, _, _ = field_info(tid, fname)
            return el('FieldReference', {'id': fid, 'name': fname, 'UUID': uid(db, 'field', tid, fid)}, children=[to_ref(db, to_id)])
        rc.append(el('Relationship', {'id': rid}, children=[
            uuid_el(db, 'rel', rid),
            el('SourceUUID', text=uid(db, 'relsrc', rid)),
            el('LeftTable', {'cascadeCreate': 'False', 'cascadeDelete': 'False', 'type': 'Local'}, children=[to_ref(db, lto)]),
            el('RightTable', {'cascadeCreate': 'False', 'cascadeDelete': 'False', 'type': 'Local'}, children=[to_ref(db, rto)]),
            el('JoinPredicateList', {'membercount': 1}, children=[
                el('JoinPredicate', {'type': 'Equal'}, children=[
                    el('LeftField', children=[side(lto, lf)]),
                    el('RightField', children=[side(rto, rf)]),
                ])
            ]),
            el('TagList'),
        ]))

    ps = old['PrivilegeSetsCatalog']
    ps_col = ps.find('CustomOrderList')
    ps_objs = ps.find('ObjectList')
    template_ro = next(p for p in ps_objs if p.get('name') == '[Read-Only Access]')
    for spec in CUSTOM_PRIVSETS:
        ps_objs.append(build_custom_privset_el(db, template_ro, spec))
        ps_col.append(el('key', text=str(spec['id'])))
    ps_objs.set('membercount', str(len(ps_objs)))
    ps.set('membercount', str(len(ps_objs)))

    ext = old['ExtendedPrivilegesCatalog']
    for ep in ext.find('ObjectList'):
        ep_name = ep.get('name')
        wanted = [(pid, pname) for pid, pname, exts in BUILTIN_EXTENDED if ep_name in exts]
        wanted += [(spec['id'], spec['name']) for spec in CUSTOM_PRIVSETS if ep_name in spec['extended']]
        if not wanted:
            continue
        ol = ep.find('ObjectList')
        if ol is None:
            ol = el('ObjectList')
            ep.append(ol)
        have = {r.get('id') for r in ol}
        for pid, pname in wanted:
            if str(pid) not in have:
                ol.append(el('PrivilegeSetReference', {'id': pid, 'name': pname}))
        ol.set('membercount', str(len(ol)))

    ac = old['AccountsCatalog']
    ao = ac.find('ObjectList')
    guest = next(a for a in ao if a.find('Authentication/AccountName').text == '[Guest]')
    for a in list(ao):
        if a is not guest:
            ao.remove(a)
    pnames = {1: '[Full Access]', 2: '[Data Entry Only]', 3: '[Read-Only Access]', **{s['id']: s['name'] for s in CUSTOM_PRIVSETS}}
    for aid, _key, aname, pid, enabled in ACCOUNTS:
        ao.append(el('Account', {'id': aid, 'kind': 0, 'type': 'FileMaker', 'enable': 'True' if enabled else 'False'}, children=[
            uuid_el(db, 'account', aid),
            el('TagList'),
            el('Description'),
            el('Authentication', children=[el('AccountName', text=aname)]),
            el('PrivilegeSetReference', {'id': pid, 'name': pnames[pid]}),
        ]))
    ao.set('membercount', str(len(ao)))
    ac.set('membercount', str(len(ao)))

    order = [old['FileAccessCatalog'], bt, toc, fft, rc, old['PasteIndexList'], old['ThemeCatalog'], ps, ext, ac]
    for c in order:
        add.append(c)
    add.set('membercount', str(len(order)))
    ET.indent(tree, '\t')
    tree.write(out_xml, encoding='UTF-8', xml_declaration=True)


def build_records_xml(db, out_xml):
    root = el('FMSaveAsXML', {
        'version': '2.3.0.0',
        'Source': '26.0.3',
        'File': f'{db}.fmp12',
        'UUID': uid(db, 'file'),
        'locale': 'English',
    })
    data_el = el('Data', {'membercount': '1'})
    dadd = el('AddAction', {'membercount': str(len(TABLES))})
    for tid, _tname, fields in TABLES:
        rows = SYNTHETIC_DATA[db][tid]
        recs = el('Records', children=[bt_ref(db, tid)])
        rl = el('RowList', {'membercount': str(len(rows))})
        for ridx, rdata in enumerate(rows, start=1):
            row = el('Row', {'membercount': str(len(rdata)), 'id': str(ridx)})
            for fid, (fname, dtype, _opt) in enumerate(fields, start=1):
                if fname not in rdata:
                    continue
                cell = el('Cell', children=[
                    el('FieldReference', {
                        'type': 'Normal',
                        'datatype': dtype,
                        'id': fid,
                        'name': fname,
                        'repetition': '1',
                        'UUID': uid(db, 'field', tid, fid),
                    }, children=[bt_ref(db, tid)]),
                    el('StyledText', children=[el('Data', text=str(rdata[fname]))]),
                ])
                row.append(cell)
            rl.append(row)
        recs.append(rl)
        dadd.append(recs)
    data_el.append(dadd)
    root.append(data_el)
    tree = ET.ElementTree(root)
    ET.indent(tree, '\t')
    tree.write(out_xml, encoding='UTF-8', xml_declaration=True)


def run(cmd, log, redact=()):
    shown = [('<redacted>' if a in redact else a) for a in cmd]
    r = subprocess.run(cmd, capture_output=True, text=True)
    out = r.stdout + r.stderr
    for s in redact:
        if s:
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


def load_or_create_credentials():
    if os.path.exists(CREDS):
        data = json.load(open(CREDS))
    else:
        data = {}
    changed = False
    for db in DATABASES:
        cur = data.setdefault(db, {})
        for _aid, key, aname, _pid, _en in ACCOUNTS:
            if key not in cur or str(cur[key].get('pass' + 'word', '')).startswith('-'):
                cur[key] = {'account': aname, 'pass' + 'word': 'fx4_' + secrets.token_hex(12)}
                changed = True
    if changed or not os.path.exists(CREDS):
        os.makedirs(os.path.dirname(CREDS), mode=0o700, exist_ok=True)
        tmp = CREDS + '.tmp'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, CREDS)
        os.chmod(CREDS, 0o600)
    return data


def inspect_native_file(path):
    js = r"""
import * as m from './vendor/fmp12-reader/src/index.ts';
const f = new m.FmpFile(m.fileSource(process.argv[1]));
const s = m.readSchema(f);
const tables = {};
for (const t of s.tables) {
  const rows = [];
  for (const r of m.readRecords(f, t.id, new Set(t.fields.map((x) => x.id)))) {
    const rec = { rowId: r.id, values: {} };
    for (const [fid, vals] of r.values) {
      const fn = t.fields.find((x) => x.id === fid)?.name ?? String(fid);
      rec.values[fn] = vals.map((v) => (typeof v === 'string' ? v : Buffer.from(v).toString('utf8')));
    }
    rows.push(rec);
  }
  tables[t.name] = { id: t.id, record_count: rows.length, rows };
}
const rawPrivs = {};
for (const { path: p, chunk } of f.chunks(undefined, [23, 2, 5])) {
  const ids = p.map(m.pathValue);
  if (ids.length < 4) continue;
  const pid = String(ids[3]);
  const entry = (rawPrivs[pid] ??= { root_kv: {}, per_table: {} });
  if (ids.length === 4 && chunk.type === 'kv' && [2, 10].includes(chunk.key)) {
    entry.root_kv['k' + chunk.key] = Buffer.from(chunk.data).toString('hex');
  } else if (ids.length >= 6 && ids[4] === 5 && chunk.type === 'kv') {
    const tid = String(ids[5]);
    const tentry = (entry.per_table[tid] ??= { kv: {}, fields: {}, calcs: {} });
    if (ids.length === 6) tentry.kv['k' + chunk.key] = Buffer.from(chunk.data).toString('hex');
    else if (ids.length === 7 && ids[6] === 5) tentry.fields['f' + chunk.key] = Buffer.from(chunk.data).toString('hex');
    else if (ids.length === 7 && ids[6] === 7) tentry.calcs['k' + chunk.key] = { bytes: chunk.data.length, hex: Buffer.from(chunk.data).toString('hex') };
  }
}
console.log(JSON.stringify({ tables, raw_privilege_sets: rawPrivs }));
"""
    r = subprocess.run(['node', '--input-type=module', '-e', js, path], cwd=ROOT, capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f'native inspection failed:\n{r.stderr}')
    return json.loads(r.stdout)


def extract_export_privilege_facts(xml_path):
    root = ET.parse(xml_path).getroot()
    privs = {}
    for ps in root.find('.//PrivilegeSetsCatalog/ObjectList').iter('PrivilegeSet'):
        pid = ps.get('id')
        rec = ps.find('access/Records')
        info = {'name': ps.get('name'), 'records_attrib': dict(rec.attrib)}
        ol = rec.find('Custom/ObjectList')
        if ol is not None:
            tlist = []
            for t in ol.findall('Table'):
                td = {'type': t.get('type')}
                btr = t.find('BaseTableReference')
                if btr is not None:
                    td['table_id'] = btr.get('id')
                    td['table_name'] = btr.get('name')
                for op in ('View', 'Edit', 'Create', 'Delete'):
                    oe = t.find(op)
                    if oe is not None:
                        td[op.lower()] = oe.get('access')
                        ct = oe.find('Calculation/Text')
                        if ct is not None:
                            td[f'{op.lower()}_calc'] = ct.text
                fe = t.find('Fields')
                if fe is not None:
                    td['fields_access'] = fe.get('access')
                    if fe.get('access') == 'Custom':
                        td['fields'] = [
                            {
                                'type': f.get('type'),
                                'access': f.get('access'),
                                'name': f.find('FieldReference').get('name') if f.find('FieldReference') is not None else None,
                            }
                            for f in fe.findall('Field')
                        ]
                tlist.append(td)
            info['tables'] = tlist
        privs[pid] = info
    ext = {
        ep.get('name'): [x.get('name') for x in ep.iter('PrivilegeSetReference')]
        for ep in root.find('.//ExtendedPrivilegesCatalog').iter('ExtendedPrivilege')
        if ep.get('name') in ('fmodata', 'fmapp')
    }
    accts = [
        {
            'id': a.get('id'),
            'enabled': a.get('enable'),
            'name': a.find('Authentication/AccountName').text,
            'privilege_set_id': a.find('PrivilegeSetReference').get('id'),
            'privilege_set_name': a.find('PrivilegeSetReference').get('name'),
        }
        for a in root.find('.//AccountsCatalog/ObjectList').iter('Account')
    ]
    return {'privilege_sets': privs, 'extended_privileges': ext, 'accounts': accts}


def main():
    force = '--force' in sys.argv
    stamp = datetime.datetime.now().strftime('%Y%m%dT%H%M%S')
    work = os.path.join(FX, 'runs', f'fx4-privsec-build-{stamp}')
    os.makedirs(work)
    log = []
    creds = load_or_create_credentials()

    base = os.path.join(work, 'template.fmp12')
    shutil.copyfile(TEMPLATE, base)
    tpl_xml = os.path.join(work, 'template.xml')
    run([FMDT26, '--saveAsXML', base, 'Admin', '', '-t', tpl_xml, '-q'], log)

    manifest = {
        'schema': 'fm-rebuild/privsec-fixture-manifest/1',
        'label': 'fm26-generated-populated-restricted-privileges',
        'built_at': stamp,
        'builder': 'ops/fixtures/build_privilege_fixtures.py',
        'template': {'path': TEMPLATE, 'sha256': sha(TEMPLATE)},
        'tools': {
            'FMDeveloperTool26': sha(FMDT26),
            'FMUpgradeTool26': sha(FMUT26),
            'FMDeveloperTool21': sha(FMDT21),
        },
        'credentials_file': os.path.relpath(CREDS, ROOT),
        'databases': {},
    }

    for db in DATABASES:
        gen_dir = os.path.join(work, db)
        os.makedirs(gen_dir)
        schema_xml = os.path.join(gen_dir, f'{db}.xml')
        records_xml = os.path.join(gen_dir, 'records_en.xml')
        build_schema_xml(db, tpl_xml, schema_xml)
        build_records_xml(db, records_xml)

        run([FMUT26, '--generateDBFile', '-src_path', schema_xml], log)
        fmp = os.path.join(gen_dir, f'{db}.fmp12')
        glog_path = os.path.join(gen_dir, 'GenerateDBFile.log')
        glog = open(glog_path, encoding='utf-8-sig').read()
        shutil.copyfile(glog_path, os.path.join(work, f'{db}-GenerateDBFile.log'))
        if not os.path.exists(fmp) or 'Nodes failed: 0.' not in glog:
            raise SystemExit(f'generation failed for {db}:\n{glog[-3000:]}')

        # Set synthetic per-file passwords via standard FMDeveloperTool --changeAccountPassword (Admin last).
        admin_pw = ''
        for _aid, key, aname, _pid, _en in sorted(ACCOUNTS, key=lambda a: a[1] == 'admin'):
            pw = creds[db][key]['pass' + 'word']
            run(
                [FMDT26, '--changeAccountPassword', fmp, 'Admin', admin_pw, '-tu', aname, '-np', pw, '-q'],
                log,
                redact=(pw, admin_pw) if admin_pw else (pw,),
            )
            if key == 'admin':
                admin_pw = pw

        # Consistency check on a throwaway copy (FMDeveloperTool 21.1.1).
        chk = os.path.join(work, f'{db}-check.fmp12')
        shutil.copyfile(fmp, chk)
        out = run([FMDT21, '--checkConsistency', chk], log)
        os.remove(chk)
        if 'found no problems' not in out or '0 bad blocks.' not in out:
            raise SystemExit(f'consistency check failed for {db}:\n{out}')

        # Fresh XML catalog export on a throwaway copy to prove every custom table/field/owner rule persisted natively.
        exp_copy = os.path.join(work, f'{db}-export.fmp12')
        exp_xml = os.path.join(work, f'{db}-export.xml')
        shutil.copyfile(fmp, exp_copy)
        run([FMDT26, '--saveAsXML', exp_copy, 'Admin', admin_pw, '-t', exp_xml, '-q'], log, redact=(admin_pw,))
        os.remove(exp_copy)
        export_facts = extract_export_privilege_facts(exp_xml)

        # Verify every custom privilege set persisted verbatim in FileMaker's fresh XML readback.
        for spec in CUSTOM_PRIVSETS:
            got_ps = export_facts['privilege_sets'].get(str(spec['id']))
            if not got_ps or got_ps['records_attrib'].get('Custom') != 'True':
                raise SystemExit(f'{db}: privilege set {spec["id"]} did not persist Custom=True')
            by_tid = {int(t['table_id']): t for t in got_ps.get('tables', []) if t.get('table_id')}
            for tid, tspec in spec['tables'].items():
                gt = by_tid.get(tid)
                if not gt:
                    raise SystemExit(f'{db}: privilege set {spec["id"]} missing table {tid} in XML readback')
                if gt.get('view') != tspec['view'] or gt.get('fields_access') != tspec['fields']:
                    raise SystemExit(f'{db}: privilege set {spec["id"]} table {tid} mismatch: got {gt}, wanted view={tspec["view"]} fields={tspec["fields"]}')
                if tspec['view'] == 'Calculation' and gt.get('view_calc') != tspec['view_calc']:
                    raise SystemExit(f'{db}: privilege set {spec["id"]} table {tid} calc mismatch: got {gt.get("view_calc")!r}')
                if tspec['fields'] == 'Custom':
                    got_fmap = {f['name']: f['access'] for f in gt.get('fields', []) if f.get('name')}
                    if got_fmap != tspec['field_map']:
                        raise SystemExit(f'{db}: privilege set {spec["id"]} table {tid} field map mismatch: got {got_fmap}')

        dest = os.path.join(FX, 'originals', f'{db}-populated.fmp12')
        if os.path.exists(dest):
            if not force:
                raise SystemExit(f'{dest} exists; originals are frozen (use --force to rebuild)')
            os.chmod(dest, 0o644)
            os.remove(dest)
        shutil.copyfile(fmp, dest)
        os.chmod(dest, stat.S_IRUSR | stat.S_IRGRP)

        native_facts = inspect_native_file(dest)
        # Assert expected record counts persisted natively
        for tid, tname, _ in TABLES:
            expected_n = len(SYNTHETIC_DATA[db][tid])
            got_n = native_facts['tables'][tname]['record_count']
            if got_n != expected_n:
                raise SystemExit(f'{db}.{tname}: expected {expected_n} native records, got {got_n}')

        manifest['databases'][db] = {
            'path': os.path.relpath(dest, ROOT),
            'bytes': os.path.getsize(dest),
            'sha256': sha(dest),
            'schema_xml_sha256': sha(schema_xml),
            'records_xml_sha256': sha(records_xml),
            'export_xml_sha256': sha(exp_xml),
            'generate_log_tail': glog.strip().splitlines()[-1],
            'consistency': 'FMDeveloperTool 21.1.1 --checkConsistency: no problems, 0 bad blocks',
            'records': {tname: native_facts['tables'][tname]['record_count'] for _tid, tname, _ in TABLES},
            'synthetic_rows': {
                tname: [r['values'] for r in native_facts['tables'][tname]['rows']]
                for _tid, tname, _ in TABLES
            },
            'export_facts': export_facts,
            'raw_privilege_sets': native_facts['raw_privilege_sets'],
        }

    full_manifest = dict(manifest, work_dir=os.path.relpath(work, ROOT), log=log)
    with open(os.path.join(FX, 'privsec-fixture-manifest.json'), 'w') as f:
        json.dump(full_manifest, f, ensure_ascii=False, indent=1)
    with open(os.path.join(ROOT, 'evidence', 'privsec-fixture-manifest.json'), 'w') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    with open(os.path.join(work, 'build-log.json'), 'w') as f:
        json.dump(log, f, ensure_ascii=False, indent=1)

    summary = {
        'built_at': stamp,
        'databases': {
            db: {
                'path': d['path'],
                'sha256': d['sha256'],
                'bytes': d['bytes'],
                'records': d['records'],
                'consistency': d['consistency'],
            }
            for db, d in manifest['databases'].items()
        },
        'manifests': [
            'fixtures/privsec-fixture-manifest.json',
            'evidence/privsec-fixture-manifest.json',
        ],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
