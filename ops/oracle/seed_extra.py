"""fmr-OR1b seeding, part 2 (after seed.py): writes that seed.py could not address because FMS 21 needs
double-quoted identifiers for entity-set names with spaces/punctuation (naming-probes), plus further
single-operation differentials. Same log/exchange directories as seed.py.
usage: /usr/bin/python3 ops/oracle/seed_extra.py   (refuses if the Notes table already has rows)"""
import json, os
import fmslib, seed
from seed import NC, PS, op, diffed, log, odata, q, cap

NOTES_SET = q('"Notes & Ünïcode-Table #2"')
C2_SET = q('"Customers 2"')


def key_of(entity_set, filt):
    s, _, b = odata('GET', f'{entity_set}?$select=PrimaryKey&$filter=' + q(filt), note='lookup ' + filt)
    v = (b or {}).get('value', []) if isinstance(b, dict) else []
    return f"{entity_set}('{v[0]['PrimaryKey']}')" if v else None


if __name__ == '__main__':
    s, _, b = odata('GET', NOTES_SET + '/$count', note='precheck: Notes empty')
    resume = str(b).strip() == '1' and os.path.exists(os.path.join(seed.DIFF, 'd09-insert-other-table/before.fmp12'))
    if str(b).strip() != '0' and not resume:
        raise SystemExit(f'Notes not empty ({b}); refusing')
    log(kind='start', note='fmr-OR1b seeding part 2 (quoted entity-set names, more differentials)' + (' - resume' if resume else ''))
    try:
        if resume:
            # first run: POST 201 (exchange 92) then the client-side readback failed on FMS's raw-space @id;
            # nothing else touched the file, so the after copy is taken now
            log(kind='op', step='d09-insert-other-table', db=NC, method='POST', path=NOTES_SET, status=201, exchange=92,
                note='recorded after the fact; readback skipped (client URL error on raw @id)')
            after = seed.cycle_copy(NC, os.path.join(seed.DIFF, 'd09-insert-other-table', 'after.fmp12'))
            log(kind='diff-after', step='d09-insert-other-table', db=NC, desc='POST first record into empty "Notes & Ünïcode-Table #2"', **after)
        else:
            diffed('d09-insert-other-table', NC,
                   lambda: op('d09-insert-other-table', NC, 'POST', NOTES_SET, {'Text': 'First note'}),
                   'POST first record into empty "Notes & Ünïcode-Table #2"')
        op('seed-note-2', NC, 'POST', NOTES_SET, {'Text': 'Ünïcode note — ✓ ☺'})
        op('seed-note-3', NC, 'POST', NOTES_SET, {})
        op('seed-note-4', NC, 'POST', NOTES_SET, {'Text': ''})
        op('seed-second-occurrence', NC, 'POST', C2_SET,
           '{"CustomerNo": 10, "Name": "Via Second Occurrence", "City": "Victoria", "Tags[1]": "x", "Tags[3]": "z"}')
        c7 = key_of('Customers', 'CustomerNo eq 7')
        diffed('d10-update-repetition', NC,
               lambda: op('d10-update-repetition', NC, 'PATCH', c7, {'Tags[2]': 'B-two'}),
               "PATCH C7 Tags[2] 'b' -> 'B-two' (repetition 2 only)")
        o1003 = key_of('Orders', 'OrderNo eq 1003')
        diffed('d11-delete-order', NC,
               lambda: op('d11-delete-order', NC, 'DELETE', o1003),
               'DELETE Order 1003 (C1 keeps 2 orders)')
        c1 = key_of('Customers', 'CustomerNo eq 1')
        diffed('d12-update-multi-field', NC,
               lambda: op('d12-update-multi-field', NC, 'PATCH', c1,
                          '{"City": "Saanich", "Balance": 0.1, "Born": "1980-03-01", "Wake Time": "06:31:00", "Last Seen": "2026-12-11T14:00:00Z"}'),
               'PATCH C1 City/Balance/Born/Wake Time/Last Seen in one request')
        # write-contract error behaviour on record (no state change expected)
        c8 = key_of('Customers', 'CustomerNo eq -8')
        op('reject-supplementary-patch', NC, 'PATCH', c8, {'Name': 'Zed 😀'})
        s, rh, b = cap.odata('PATCH', f'/{NC}/' + c8, auth_ref='NativeCore/admin', body={'City': 'Stale'},
                             headers={'If-Match': 'W/"0"'}, note='PATCH with stale If-Match W/"0"')
        log(kind='op', step='etag-stale-if-match', db=NC, method='PATCH', path=c8, status=s, exchange=cap.n)
        s, rh, b = cap.odata('PATCH', f'/{NC}/' + c8, auth_ref='NativeCore/editor', body={'City': 'Victoria'},
                             note='PATCH by editor account (OData Editor privilege set), same value')
        log(kind='op', step='editor-patch-same-value', db=NC, method='PATCH', path=c8, status=s, exchange=cap.n)
        s, rh, b = cap.odata('PATCH', f'/{NC}/' + c8, auth_ref='NativeCore/reader', body={'City': 'Denied'},
                             note='PATCH by reader account (read-only) - expect denial')
        log(kind='op', step='reader-patch-denied', db=NC, method='PATCH', path=c8, status=s, exchange=cap.n)
        s, rh, b = cap.odata('PATCH', f'/{NC}/' + c8, auth_ref='NativeCore/admin', body={'Name Upper': 'X'},
                             note='PATCH calculation field - expect refusal')
        log(kind='op', step='calc-field-patch', db=NC, method='PATCH', path=c8, status=s, exchange=cap.n)
        s, rh, b = cap.odata('POST', f'/{NC}/Customers', auth_ref='NativeCore/admin', body={'Nope': 1},
                             note='POST unknown field - expect refusal')
        log(kind='op', step='unknown-field-post', db=NC, method='POST', path='Customers', status=s, exchange=cap.n)
        s, rh, b = cap.odata('POST', f'/{NC}/Customers', auth_ref='NativeCore/admin', body='{"Born": "not-a-date"}',
                             note='POST invalid date literal - expect refusal')
        log(kind='op', step='bad-date-post', db=NC, method='POST', path='Customers', status=s, exchange=cap.n)
        s, rh, b = cap.odata('DELETE', f"/{NC}/Customers('00000000-0000-0000-0000-000000000000')", auth_ref='NativeCore/admin',
                             note='DELETE nonexistent key')
        log(kind='op', step='delete-missing', db=NC, method='DELETE', status=s, exchange=cap.n)
    finally:
        cap.write_index()
        log(kind='end')
