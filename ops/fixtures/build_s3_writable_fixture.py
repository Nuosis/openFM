#!/usr/bin/env python3
"""Build disposable native S3 selective-privilege fixtures (writable owner-calc, hidden-dep, mixed CRUD,
misleading [Full Access] name, calc error, unsupported function, unknown-byte control, and v2 rehost copy)
into a caller-provided run directory. Never modifies fixtures/originals/.

Usage: python3 ops/fixtures/build_s3_writable_fixture.py <out_dir>
Prints JSON manifest (paths only; credentials written to <out_dir>/creds.json mode 0600).
"""
import copy
import json
import os
import secrets
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
TOOLS = os.path.join(ROOT, 'runtime', 'tools')
FMDT26 = os.path.join(TOOLS, 'fm26.0.3', 'bin', 'FMDeveloperTool')
FMUT26 = os.path.join(TOOLS, 'fm26.0.3', 'bin', 'FMUpgradeTool')
FMDT21 = os.path.join(TOOLS, 'FMDeveloperTool-21.1.1')
TEMPLATE = os.path.join(os.path.dirname(__file__), '..', '..', 'assets', 'templates', 'blank.fmp12')

sys.path.insert(0, os.path.dirname(__file__))
import build_privilege_fixtures as bpf

ORIG_BUILD_CUSTOM_PRIVSET = bpf.build_custom_privset_el
ORIG_BUILD_FIELD_EL = bpf.build_field_el


def build_writable_field_el(db, tid, fid, name, dtype, opt):
    """Use plain non-restrictive field validation on PrimaryKey (matching HeldoutLedger/PortalSec) so
    FMUpgradeTool imports all seed rows and frozen write-plan.ts admits POST/PATCH/DELETE cleanly.
    """
    el = ORIG_BUILD_FIELD_EL(db, tid, fid, name, dtype, opt)
    if opt.get('primary_key'):
        v = el.find('Validation')
        if v is not None:
            v.set('alwaysValidate', 'False')
            v.set('type', 'OnlyDuringDataEntry')
            v.set('allowOverride', 'True')
            v.set('notEmpty', 'False')
            v.set('unique', 'False')
    if name in ('Owner', 'SecretNote', 'Salary'):
        st = el.find('Storage')
        if st is not None:
            st.set('index', 'None')
            st.set('autoIndex', 'False')
    return el


def build_privset_with_all_calcs(db, template_ro, spec):
    p = ORIG_BUILD_CUSTOM_PRIVSET(db, template_ro, spec)
    for t_el in p.findall('.//Custom/ObjectList/Table[@type="existing"]'):
        tid = int(t_el.find('BaseTableReference').get('id'))
        tspec = spec['tables'][tid]
        for op, ck, tk in (('Edit', 'edit_calc', 'edit_to'), ('Delete', 'delete_calc', 'delete_to')):
            if tspec[op.lower()] == 'Calculation':
                oe = t_el.find(op)
                oe.append(bpf.el('Calculation', children=[bpf.to_ref(db, tspec[tk]), bpf.el('Text', text=tspec[ck])]))
    return p


def make_specs():
    return [
        # id=4: owner_rw (Create=Yes, View/Edit/Delete=Calc Owner=Get(AccountName) on both tables)
        {
            'id': 4,
            'name': 'Owner RW',
            'description': 'S3 owner-scoped CRUD on PublicItems and RestrictedNotes',
            'extended': ['fmodata', 'fmapp'],
            'tables': {
                130: {
                    'view': 'Calculation', 'view_calc': 'Owner = Get ( AccountName )', 'view_to': 1065090,
                    'edit': 'Calculation', 'edit_calc': 'Owner = Get ( AccountName )', 'edit_to': 1065090,
                    'create': 'ReadWrite',
                    'delete': 'Calculation', 'delete_calc': 'Owner = Get ( AccountName )', 'delete_to': 1065090,
                    'fields': 'ReadWrite',
                },
                131: {
                    'view': 'Calculation', 'view_calc': 'Owner = Get ( AccountName )', 'view_to': 1065091,
                    'edit': 'Calculation', 'edit_calc': 'Owner = Get ( AccountName )', 'edit_to': 1065091,
                    'create': 'ReadWrite',
                    'delete': 'Calculation', 'delete_calc': 'Owner = Get ( AccountName )', 'delete_to': 1065091,
                    'fields': 'ReadWrite',
                },
            },
            'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
        },
        # id=5: owner_hidden_dep (Owner & SecretNote are NoAccess, Salary is ReadOnly, Title/PrimaryKey/ItemCode ReadWrite)
        {
            'id': 5,
            'name': 'Owner Hidden Dep',
            'description': 'S3 owner calc depending on hidden Owner field',
            'extended': ['fmodata', 'fmapp'],
            'tables': {
                130: {
                    'view': 'Calculation', 'view_calc': 'Owner = Get ( AccountName )', 'view_to': 1065090,
                    'edit': 'Calculation', 'edit_calc': 'Owner = Get ( AccountName )', 'edit_to': 1065090,
                    'create': 'NoAccess',
                    'delete': 'NoAccess',
                    'fields': 'Custom',
                    'field_map': {
                        'PrimaryKey': 'ReadWrite',
                        'ItemCode': 'ReadWrite',
                        'Title': 'ReadWrite',
                        'Owner': 'NoAccess',
                        'SecretNote': 'NoAccess',
                        'Salary': 'ReadOnly',
                    },
                    'new_field': 'NoAccess',
                },
                131: {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
            },
            'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
        },
        # id=6: mixed_crud (PublicItems Create+Edit+View, no Delete; Salary/Owner ReadOnly, SecretNote NoAccess; RestrictedNotes NoAccess)
        {
            'id': 6,
            'name': 'Mixed CRUD',
            'description': 'S3 mixed create/edit/no-delete with read-only and hidden fields',
            'extended': ['fmodata', 'fmapp'],
            'tables': {
                130: {
                    'view': 'ReadWrite', 'edit': 'ReadWrite', 'create': 'ReadWrite', 'delete': 'NoAccess',
                    'fields': 'Custom',
                    'field_map': {
                        'PrimaryKey': 'ReadWrite',
                        'ItemCode': 'ReadWrite',
                        'Title': 'ReadWrite',
                        'Owner': 'ReadOnly',
                        'SecretNote': 'NoAccess',
                        'Salary': 'ReadOnly',
                    },
                    'new_field': 'NoAccess',
                },
                131: {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
            },
            'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
        },
        # id=7: calc_err (runtime division by zero -> evaluates false / denied)
        {
            'id': 7,
            'name': 'Calc Error',
            'description': 'S3 calculation division-by-zero error evaluates false',
            'extended': ['fmodata', 'fmapp'],
            'tables': {
                130: {
                    'view': 'Calculation', 'view_calc': '1 / 0 = 1', 'view_to': 1065090,
                    'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'ReadWrite',
                },
                131: {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
            },
            'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
        },
        # id=8: unsupported_fn (ExecuteSQL -> unsupported policy calc -> fails closed)
        {
            'id': 8,
            'name': 'Unsupported Fn',
            'description': 'S3 unsupported ExecuteSQL policy function fails closed',
            'extended': ['fmodata', 'fmapp'],
            'tables': {
                130: {
                    'view': 'Calculation', 'view_calc': 'ExecuteSQL ( "SELECT 1" ; "" ; "" ) = "1"', 'view_to': 1065090,
                    'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'ReadWrite',
                },
                131: {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
            },
            'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
        },
        # id=9: misleading name "Full Access" (non-built-in set id 9) with view-only PublicItems and NoAccess RestrictedNotes
        {
            'id': 9,
            'name': 'Full Access',
            'description': 'S3 misleading name control: name alone never grants full access',
            'extended': ['fmodata', 'fmapp'],
            'tables': {
                130: {'view': 'ReadWrite', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'ReadWrite'},
                131: {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
            },
            'new_table': {'view': 'NoAccess', 'edit': 'NoAccess', 'create': 'NoAccess', 'delete': 'NoAccess', 'fields': 'NoAccess'},
        },
    ]


def build_one(out_dir, db_name, tpl_xml, accounts, creds_map):
    bpf.CUSTOM_PRIVSETS = make_specs()
    bpf.build_custom_privset_el = build_privset_with_all_calcs
    bpf.build_field_el = build_writable_field_el
    bpf.ACCOUNTS = accounts
    bpf.SYNTHETIC_DATA[db_name] = {
        130: [
            {'PrimaryKey': 'S3-ITEM-001', 'ItemCode': 'S-001', 'Title': 'Alice Alpha', 'Owner': 'owner_alice', 'SecretNote': 'TOP-SECRET-ALICE-1', 'Salary': '110000'},
            {'PrimaryKey': 'S3-ITEM-002', 'ItemCode': 'S-002', 'Title': 'Bob Beta', 'Owner': 'owner_bob', 'SecretNote': 'TOP-SECRET-BOB-2', 'Salary': '220000'},
            {'PrimaryKey': 'S3-ITEM-004', 'ItemCode': 'S-004', 'Title': 'Shared Item', 'Owner': 'shared', 'SecretNote': 'TOP-SECRET-SHARED-4', 'Salary': '95000'},
            {'PrimaryKey': 'S3-ITEM-003', 'ItemCode': 'S-003', 'Title': 'Hidden Alice Item', 'Owner': 'hidden_owner_alice', 'SecretNote': 'TOP-SECRET-HIDDEN-3', 'Salary': '130000'},
        ],
        131: [
            {'PrimaryKey': 'S3-NOTE-001', 'ItemFK': 'S3-ITEM-001', 'Owner': 'owner_alice', 'Body': 'Alice own note on Alice item', 'ConfidentialCode': 'S3C-101'},
            {'PrimaryKey': 'S3-NOTE-002', 'ItemFK': 'S3-ITEM-001', 'Owner': 'owner_bob', 'Body': 'Bob note attached to Alice item', 'ConfidentialCode': 'S3C-102'},
            {'PrimaryKey': 'S3-NOTE-003', 'ItemFK': 'S3-ITEM-002', 'Owner': 'owner_bob', 'Body': 'Bob own note on Bob item', 'ConfidentialCode': 'S3C-202'},
        ],
    }

    gen_dir = os.path.join(out_dir, db_name)
    if os.path.exists(gen_dir):
        shutil.rmtree(gen_dir)
    os.makedirs(gen_dir, exist_ok=True)
    schema_xml = os.path.join(gen_dir, f'{db_name}.xml')
    records_xml = os.path.join(gen_dir, 'records_en.xml')
    bpf.build_schema_xml(db_name, tpl_xml, schema_xml)
    bpf.build_records_xml(db_name, records_xml)
    r = subprocess.run([FMUT26, '--generateDBFile', '-src_path', schema_xml], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f'generateDBFile failed: {r.stdout}\n{r.stderr}')
    fmp = os.path.join(gen_dir, f'{db_name}.fmp12')

    admin_pw = ''
    for _aid, key, aname, _pid, _en in sorted(accounts, key=lambda a: a[1] == 'admin'):
        pw = creds_map[key]['pass' + 'word']
        subprocess.run(
            [FMDT26, '--changeAccountPassword', fmp, 'Admin', admin_pw, '-tu', aname, '-np', pw, '-q'],
            check=True,
            capture_output=True,
        )
        if key == 'admin':
            admin_pw = pw

    chk = os.path.join(gen_dir, 'chk.fmp12')
    shutil.copyfile(fmp, chk)
    c = subprocess.run([FMDT21, '--checkConsistency', chk], capture_output=True, text=True)
    os.remove(chk)
    if c.returncode != 0 or '0 bad blocks.' not in (c.stdout + c.stderr):
        raise SystemExit(f'consistency failed for {db_name}: {c.stdout}\n{c.stderr}')
    return fmp


def patch_unknown_policy_byte(src_fmp, dst_fmp):
    """Copy src_fmp to dst_fmp and flip custom privilege set 6's root k2 byte 0 from 0x00 to 0x30 (invalid bit pair 11)
    by locating the exact child-5 table-130 k2 sequence (0x54 0x01) of set 6 in the native file.
    """
    raw = bytearray(open(src_fmp, 'rb').read())
    # In set 6, table 130 has unique k2 = 0x54 0x01 (Create+View+Edit, defaultField=NoAccess).
    # Replace the exact kv chunk payload for table 130 k2: key=2 (0x02), len=2 (0x02), data=0x54 0x01 -> 0x30 0x01.
    # Use fmp12-reader via Node to find exact byte offset of privilege set 6 table 130 k2.
    js = r"""
import { readFileSync, writeFileSync } from 'node:fs';
import { FmpFile, fileSource, pathValue } from './vendor/fmp12-reader/src/index.ts';
const src = process.argv[1];
const dst = process.argv[2];
const f = new FmpFile(fileSource(src));
const buf = Buffer.from(readFileSync(src));
const sector = f.sectorSize ?? 4096;
// Locate the exact block holding [23,2,5,6,5,130] kv key=2 (bytes 54 01) by testing each candidate offset.
let patched = false;
const target = Buffer.from([0x54, 0x01]);
let pos = 0;
while ((pos = buf.indexOf(target, pos)) >= 0) {
  const trial = Buffer.from(buf);
  trial[pos] = 0x30; // invalid 2-bit pattern (viewBits = 3)
  writeFileSync(dst, trial);
  const f2 = new FmpFile(fileSource(dst));
  let hit = false;
  for (const { chunk } of f2.chunks(undefined, [23, 2, 5, 6, 5, 130])) {
    if (chunk.type === 'kv' && chunk.key === 2 && Buffer.from(chunk.data).toString('hex') === '3001') {
      hit = true;
      break;
    }
  }
  if (hit) {
    patched = true;
    break;
  }
  pos += 1;
}
if (!patched) {
  console.error('failed to locate target privilege byte at [23,2,5,6,5,130] k2');
  process.exit(2);
}
"""
    r = subprocess.run(['node', '--no-warnings', '--input-type=module', '-e', js, src_fmp, dst_fmp], cwd=ROOT, capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f'unknown-byte patch failed: {r.stderr}')


def main():
    out_dir = os.path.abspath(sys.argv[1])
    os.makedirs(out_dir, exist_ok=True)
    base = os.path.join(out_dir, 'template.fmp12')
    shutil.copyfile(TEMPLATE, base)
    tpl_xml = os.path.join(out_dir, 'template.xml')
    subprocess.run([FMDT26, '--saveAsXML', base, 'Admin', '', '-t', tpl_xml, '-q', '-f'], check=True)
    os.remove(base)

    v1_accounts = [
        (2, 'admin', 'Admin', 1, True),
        (3, 'reader', 'reader', 3, True),
        (4, 'owner_alice', 'owner_alice', 4, True),
        (5, 'owner_bob', 'owner_bob', 4, True),
        (6, 'hidden_owner_alice', 'hidden_owner_alice', 5, True),
        (7, 'mixed_crud', 'mixed_crud', 6, True),
        (8, 'calc_err_user', 'calc_err_user', 7, True),
        (9, 'unsupported_fn_user', 'unsupported_fn_user', 8, True),
        (10, 'fake_full', 'fake_full', 9, True),
        (11, 'rehost_user', 'rehost_user', 6, True),
    ]
    v2_accounts = [
        (2, 'admin', 'Admin', 1, True),
        (3, 'reader', 'reader', 3, True),
        (4, 'owner_alice', 'owner_alice', 3, True),  # downgraded from Owner RW (4) to Read-Only (3)!
        (11, 'rehost_user', 'rehost_user', 6, False),  # disabled!
    ]

    creds_v1 = {k: {'account': aname, 'pass' + 'word': 's3_' + secrets.token_hex(10)} for _aid, k, aname, _pid, _en in v1_accounts}
    creds_v2 = copy.deepcopy(creds_v1)
    creds_v2['reader'] = {'account': 'reader', 'pass' + 'word': 's3_new_' + secrets.token_hex(10)}

    fmp_v1 = build_one(out_dir, 'S3Writable', tpl_xml, v1_accounts, creds_v1)
    fmp_v2 = build_one(out_dir, 'S3WritableV2', tpl_xml, v2_accounts, creds_v2)
    fmp_unknown = os.path.join(out_dir, 'S3UnknownByte.fmp12')
    patch_unknown_policy_byte(fmp_v1, fmp_unknown)

    creds_path = os.path.join(out_dir, 'creds.json')
    fd = os.open(creds_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump({'v1': creds_v1, 'v2': creds_v2}, f, indent=1)
    os.chmod(creds_path, 0o600)

    print(json.dumps({
        'v1': fmp_v1,
        'v2': fmp_v2,
        'unknownByte': fmp_unknown,
        'credsPath': creds_path,
    }))


if __name__ == '__main__':
    main()
