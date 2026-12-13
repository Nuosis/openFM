#!/usr/bin/env node
// Backend eval runner. Drives a running fm-rebuild server over HTTPS; never imports implementation modules.
//
// node evals/run.mjs --scenario S1-03|all --base https://127.0.0.1:7443 --oracle native \
//   --fixture-manifest fixtures/fixture-manifest.json --credentials-file fixtures/private/credentials.json \
//   --out fixtures/runs/<run-id> [--config runtime/config.json] [--ca runtime/tls/ca.pem] [--start-server] [--destructive]
//   [--native-reader <upstream-reader>/engine/packages/fmp12/src/index.ts]
// Exit status: 0 when no check FAILed (NOT ASSESSED items do not fail the run), 1 when any check failed, 2 on a
// harness error before the report could be written.
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Report } from './lib/report.mjs';
import { Context, sha256 } from './lib/context.mjs';

const S1_SCENARIOS = ['S1-01', 'S1-02', 'S1-03', 'S1-04', 'S1-05', 'S1-06', 'S1-07'];
const S2_SCENARIOS = ['S2-01', 'S2-02', 'S2-03', 'S2-04', 'S2-05', 'S2-06'];
const S3_SCENARIOS = ['S3-01', 'S3-02', 'S3-03', 'S3-04'];
const SCENARIOS = [...S1_SCENARIOS, ...S2_SCENARIOS, ...S3_SCENARIOS];

function parseArgs(argv) {
  const a = { 'native-reader': '<upstream-reader>/engine/packages/fmp12/src/index.ts', base: 'https://127.0.0.1:7443', oracle: 'native', config: 'runtime/config.json', ca: 'runtime/tls/ca.pem', 'fixture-manifest': 'fixtures/fixture-manifest.json', 'credentials-file': 'fixtures/private/credentials.json' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    if (['start-server', 'destructive'].includes(k)) a[k] = true;
    else a[k] = argv[++i];
  }
  if (!a.scenario || !a.out) throw new Error('--scenario and --out are required');
  return a;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error(String(e?.message ?? e));
  process.exit(2);
}
mkdirSync(args.out, { recursive: true, mode: 0o700 });
args.out = realpathSync(args.out);
const report = new Report(args.out);
const ctx = new Context(args, report);
const list = args.scenario === 'all' ? S1_SCENARIOS : args.scenario === 's2' ? S2_SCENARIOS : args.scenario === 's3' ? S3_SCENARIOS : args.scenario === 'parity' ? [] : args.scenario.split(',');
if (args.oracle === 'fms21') {
  // FMS 21.1.1 parity replay: evidence/oracle/fms21 against our server on equivalent hosted copies.
} else if (!args.oracle.startsWith('native')) {
  // fms=<url> / captures=<dir> are reserved for an isolated FileMaker Server 21; none exists on this host yet.
  report.notAssessed('setup', 'oracle', `oracle "${args.oracle}" is not implemented; parity checks are NOT ASSESSED`);
}

const manifest = {
  started: new Date().toISOString(),
  build: (() => { try { return execFileSync('git', ['-C', ctx.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return 'unknown'; } })(),
  dirty: (() => { try { return execFileSync('git', ['-C', ctx.repo, 'status', '--porcelain'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length; } catch { return 'unknown'; } })(),
  node: process.version, base: args.base, oracle: args.oracle, scenarios: list,
  credentials_file: args['credentials-file'], config: args.config,
  hosted: ctx.hostedFiles().map((f) => ({ name: f.name, sha256: sha256(f.path) })),
  fixtures: ctx.fixtures ? Object.fromEntries(Object.entries(ctx.fixtures.databases ?? {}).map(([k, v]) => [k, v.sha256])) : undefined,
};

try {
  if (ctx.managed) await ctx.start();
  if (args.oracle === 'fms21') {
    const mod = await import('./oracle/fms21.mjs');
    await mod.run(ctx);
  }
  const runS2Scenario = async (id, state) => {
    if (id === 'S2-01') { const m = await import('./crud.mjs'); state.s201 = await m.runS201(ctx); }
    else if (id === 'S2-02') { const m = await import('./crud.mjs'); await m.runS202(ctx, state.s201); }
    else if (id === 'S2-03') { const m = await import('./crud.mjs'); await m.runS203(ctx); }
    else if (id === 'S2-04') { const m = await import('./concurrency.mjs'); await m.run(ctx); }
    else if (id === 'S2-05') { const m = await import('./crash-recovery.mjs'); await m.runS205(ctx); }
    else if (id === 'S2-06') { const m = await import('./crash-recovery.mjs'); await m.runS206(ctx); }
    else throw new Error(`unknown scenario ${id}`);
  };
  const runS3Scenario = async (id) => {
    const m = await import('./privileges.mjs');
    if (id === 'S3-01') await m.runS301(ctx);
    else if (id === 'S3-02') await m.runS302(ctx);
    else if (id === 'S3-03') await m.runS303(ctx);
    else if (id === 'S3-04') await m.runS304(ctx);
    else throw new Error(`unknown scenario ${id}`);
  };
  const s2State = {};
  for (const id of (args.oracle === 'fms21' && args.scenario === 'parity') ? [] : list) {
    if (!SCENARIOS.includes(id)) throw new Error(`unknown scenario ${id}`);
    try {
      if (S2_SCENARIOS.includes(id)) await runS2Scenario(id, s2State);
      else if (S3_SCENARIOS.includes(id)) await runS3Scenario(id);
      else {
        const mod = await import(`./s1/${id.toLowerCase()}.mjs`);
        await mod.run(ctx);
      }
    } catch (e) {
      report.check(id, 'scenario completed without harness error', false, { error: String(e?.stack ?? e).slice(0, 2000) });
    }
  }
} finally {
  await ctx.stop();
  manifest.finished = new Date().toISOString();
  writeFileSync(join(args.out, 'manifest.json'), JSON.stringify(manifest, null, 1));
  const summary = report.summary();
  writeFileSync(join(args.out, 'report.json'), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary.scenarios, null, 1));
  if (report.failed) process.exitCode = 1;
}
