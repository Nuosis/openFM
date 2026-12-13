// Per-scenario results: PASS / FAIL / NOT ASSESSED. Every HTTP exchange is retained (mode 600, under <out>/ours)
// and each check lists the exchanges made since the previous check, so every verdict has its exact evidence.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class Report {
  constructor(out) {
    this.out = out;
    this.checks = [];
    this.n = 0;
    this.pending = [];
    mkdirSync(join(out, 'ours'), { recursive: true, mode: 0o700 });
  }
  /** Observer for Client: retain one exact exchange. */
  exchange(ex) {
    const name = `${String(++this.n).padStart(5, '0')}.json`;
    writeFileSync(join(this.out, 'ours', name), JSON.stringify(ex, null, 1), { mode: 0o600 });
    this.pending.push(name);
  }
  take() {
    const e = this.pending;
    this.pending = [];
    return e;
  }
  check(scenario, name, ok, detail = {}) {
    this.checks.push({ scenario, check: name, result: ok ? 'PASS' : 'FAIL', exchanges: this.take(), ...detail });
  }
  notAssessed(scenario, name, why) {
    this.checks.push({ scenario, check: name, result: 'NOT ASSESSED', why, exchanges: this.take() });
  }
  get failed() {
    return this.checks.some((c) => c.result === 'FAIL');
  }
  summary() {
    const by = {};
    for (const c of this.checks) {
      const s = (by[c.scenario] ??= { PASS: 0, FAIL: 0, 'NOT ASSESSED': 0 });
      s[c.result]++;
    }
    const scenarios = Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { ...v, result: v.FAIL ? 'FAIL' : v['NOT ASSESSED'] ? (v.PASS ? 'PASS (partial: NOT ASSESSED items)' : 'NOT ASSESSED') : 'PASS' }]));
    return { scenarios, checks: this.checks };
  }
}
