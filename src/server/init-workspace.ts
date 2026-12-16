#!/usr/bin/env node
// CLI helper: initialize a .openfm/ workspace directory (preferences.json, context.md, .gitignore).
// Usage: node --no-warnings src/server/init-workspace.ts [targetDir] [--force]
import { resolve } from 'node:path';
import { scaffoldWorkspaceDir } from '../agent/workspace.ts';

const args = process.argv.slice(2);
const force = args.includes('--force');
const dirArg = args.find((a) => !a.startsWith('-'));
const targetDir = resolve(dirArg ?? process.cwd());

const res = scaffoldWorkspaceDir(targetDir, { force });
console.log(`Initialized .openfm workspace at ${res.workspaceDir}`);
if (res.created.length) {
  for (const p of res.created) console.log(`  + ${p}`);
}
if (res.skipped.length) {
  for (const p of res.skipped) console.log(`  = ${p} (exists; use --force to overwrite)`);
}
