"""Summarise fixtures/runs/or1-diff/<step>/{before,after}.fmp12 as changed 4096-byte blocks.
usage: /usr/bin/python3 ops/oracle/blockdiff.py > evidence/oracle/fms21/differentials.json
Raw .fmp12 copies stay in fixtures/runs (never committed); this summary carries hashes and block indexes only."""
import hashlib, json, os, sys

REPO = '<repo-root>'
DIFF = os.path.join(REPO, 'fixtures/runs/or1-diff')
BS = 4096


def summary(before, after):
    a, b = open(before, 'rb').read(), open(after, 'rb').read()
    n = max(len(a), len(b)) // BS
    changed = []
    for i in range(n):
        x, y = a[i * BS:(i + 1) * BS], b[i * BS:(i + 1) * BS]
        if x != y:
            nb = sum(1 for p, q in zip(x, y) if p != q) + abs(len(x) - len(y))
            changed.append({'block': i, 'bytes_changed': nb, 'new': not x})
    return {'before_sha256': hashlib.sha256(a).hexdigest(), 'after_sha256': hashlib.sha256(b).hexdigest(),
            'before_bytes': len(a), 'after_bytes': len(b), 'blocks_changed': len(changed), 'changed': changed}


steps = {}
log = {}
for line in open(os.path.join(REPO, 'evidence/oracle/fms21/seeding/log.jsonl'), encoding='utf-8'):
    r = json.loads(line)
    if r.get('kind') in ('diff-before', 'diff-after'):
        log.setdefault(r['step'], {})['desc'] = r.get('desc')
        log[r['step']]['db'] = r.get('db')
    if r.get('kind') == 'op' and r.get('step') in log:
        log[r['step']]['op'] = {k: r.get(k) for k in ('method', 'path', 'status', 'exchange')}
for step in sorted(os.listdir(DIFF)):
    d = os.path.join(DIFF, step)
    if os.path.exists(os.path.join(d, 'before.fmp12')) and os.path.exists(os.path.join(d, 'after.fmp12')):
        steps[step] = {**log.get(step, {}), 'copies': f'fixtures/runs/or1-diff/{step}/{{before,after}}.fmp12',
                       **summary(os.path.join(d, 'before.fmp12'), os.path.join(d, 'after.fmp12'))}
json.dump({'schema': 'fm-rebuild/or1-differentials/1', 'block_size': BS,
           'method': 'FMS 21.1.1 closes the file (Admin API v2 PATCH status CLOSED), closed file copied, reopened; one OData operation; close/copy/reopen again',
           'steps': steps}, sys.stdout, ensure_ascii=False, indent=1)
