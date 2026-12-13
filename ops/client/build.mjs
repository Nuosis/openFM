// Build the browser client: strip TypeScript types from src/client/*.ts with Node's built-in stripper (no bundler,
// no dependencies), rewrite relative '.ts' imports to '.js', and copy index.html and app.css. Output: build/client/
// (ignored), plus build.json with the source commit and per-file sha256 for build identity.
// Usage: node ops/client/build.mjs [--out <dir>]
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.removeAllListeners('warning');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const i = process.argv.indexOf('--out');
const out = resolve(i >= 0 ? process.argv[i + 1] : join(root, 'build/client'));
const src = join(root, 'src/client');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const files = {};
const emit = (name, body) => {
  writeFileSync(join(out, name), body);
  files[name] = createHash('sha256').update(body).digest('hex');
};
for (const name of readdirSync(src).sort()) {
  if (name.endsWith('.ts')) {
    const text = readFileSync(join(src, name), 'utf8');
    const js = stripTypeScriptTypes(text, { mode: 'strip' }).replace(/(from\s+['"]\.\/[\w-]+)\.ts(['"])/g, '$1.js$2');
    emit(name.replace(/\.ts$/, '.js'), js);
  } else if (/\.(html|css|js|svg|webmanifest)$/.test(name)) {
    emit(name, readFileSync(join(src, name), 'utf8'));
  } else if (/\.png$/.test(name)) {
    emit(name, readFileSync(join(src, name)));
  }
}
let commit = 'unknown';
let dirty = false;
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  dirty = execFileSync('git', ['status', '--porcelain', '--', 'src/client'], { cwd: root, encoding: 'utf8' }).trim() !== '';
} catch {
  // not a git checkout
}
const build = { commit, sourceDirty: dirty, builtAt: new Date().toISOString(), files };
writeFileSync(join(out, 'build.json'), JSON.stringify(build, null, 1) + '\n');
console.log(`client built: ${out} (${Object.keys(files).length} files, commit ${commit.slice(0, 7)}${dirty ? '+dirty' : ''})`);
