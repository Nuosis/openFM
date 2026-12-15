// Build the browser client: strip TypeScript types from src/client/*.ts with Node's built-in stripper (no bundler,
// no dependencies), rewrite relative '.ts' imports to '.js', and copy index.html and app.css. Output: build/client/
// (ignored), plus build.json with the source commit and per-file sha256 for build identity. sw.js is emitted last:
// its cache key gets buildHash (12 hex chars of a sha256 over every other emitted file) and its SHELL list the exact
// emitted file list, so the service worker cache is replaced on every change.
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
let swSource;
const pending = [];
for (const name of readdirSync(src).sort()) {
  if (name === 'sw.js') swSource = readFileSync(join(src, name), 'utf8');
  else if (name.endsWith('.ts')) {
    const text = readFileSync(join(src, name), 'utf8');
    const js = stripTypeScriptTypes(text, { mode: 'strip' }).replace(/(from\s+['"]\.\/[\w-]+)\.ts(['"])/g, '$1.js$2');
    pending.push([name.replace(/\.ts$/, '.js'), js, 'js']);
  } else if (name === 'index.html') {
    pending.push([name, readFileSync(join(src, name), 'utf8'), 'html']);
  } else if (/\.(html|css|js|svg|webmanifest)$/.test(name)) {
    pending.push([name, readFileSync(join(src, name), 'utf8'), 'text']);
  } else if (/\.png$/.test(name)) {
    pending.push([name, readFileSync(join(src, name)), 'bin']);
  }
}
const preHash = createHash('sha256')
  .update(pending.map(([n, b]) => `${n}:${createHash('sha256').update(b).digest('hex')}`).join('\n'))
  .digest('hex')
  .slice(0, 12);
for (const [name, body, kind] of pending) {
  if (kind === 'js') {
    emit(name, body.replace(/(from\s+['"]\.\/[\w-]+\.js)(['"])/g, `$1?v=${preHash}$2`));
  } else if (kind === 'html') {
    const stamped = body
      .replace(/(href=["'])([\w-]+\.css)(["'])/g, `$1$2?v=${preHash}$3`)
      .replace(/(src=["'])(main\.js)(["'])/g, `$1$2?v=${preHash}$3`);
    emit(name, stamped);
  } else {
    emit(name, body);
  }
}
const shellNames = Object.keys(files).sort();
const buildHash = createHash('sha256').update(shellNames.map((n) => `${n}:${files[n]}`).join('\n')).digest('hex').slice(0, 12);
if (swSource !== undefined) {
  const shellList = /\[\/\* __OPENFM_SHELL_FILES__ \*\/[^\]]*\]/;
  if (!swSource.includes('__OPENFM_BUILD_HASH__') || !shellList.test(swSource)) throw new Error('src/client/sw.js: build placeholders __OPENFM_BUILD_HASH__ / __OPENFM_SHELL_FILES__ missing');
  const shell = ['./', ...shellNames.map((n) => `./${n}`)];
  emit('sw.js', swSource.replaceAll('__OPENFM_BUILD_HASH__', buildHash).replace(shellList, () => JSON.stringify(shell, null, 2)));
}
let commit = 'unknown';
let dirty = false;
try {
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  dirty = execFileSync('git', ['status', '--porcelain', '--', 'src/client'], { cwd: root, encoding: 'utf8' }).trim() !== '';
} catch {
  // not a git checkout
}
const build = { commit, sourceDirty: dirty, builtAt: new Date().toISOString(), buildHash, files };
writeFileSync(join(out, 'build.json'), JSON.stringify(build, null, 1) + '\n');
console.log(`client built: ${out} (${Object.keys(files).length} files, build ${buildHash}, commit ${commit.slice(0, 7)}${dirty ? '+dirty' : ''})`);
