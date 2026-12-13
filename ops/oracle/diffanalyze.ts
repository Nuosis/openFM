// fmr-P5g: logical analysis of FileMaker-written before/after differentials (fixtures/runs/or1-diff).
// Usage: node ops/oracle/diffanalyze.ts <before.fmp12> <after.fmp12> [--json]
import { readFileSync } from 'node:fs';
import { logicalChunks } from '../../src/native/validate.ts';
import { readHeader, blockCountOf, BLOCK_SIZE } from '../../src/native/blocks.ts';

const [bp, ap] = process.argv.slice(2);
const b = readFileSync(bp), a = readFileSync(ap);
const nb = blockCountOf(b), na = blockCountOf(a);
const out: string[] = [];
out.push(`blocks ${nb} -> ${na}; file SCN ${b.readBigUInt64BE(2050)} -> ${a.readBigUInt64BE(2050)}`);
const b0: string[] = [];
for (let j = 0; j < BLOCK_SIZE; j++) if (a[j] !== b[j]) b0.push(`${j}:${b[j].toString(16)}->${a[j].toString(16)}`);
if (b0.length) out.push(`block0 ${b0.join(' ')}`);
function lcs(x: string[], y: string[]): string[] {
  // simple diff via LCS table (blocks are small)
  const n = x.length, m = y.length;
  const t = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const r: string[] = []; let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) { i++; j++; continue; }
    if (j < m && (i >= n || t[i][j + 1] >= t[i + 1][j])) r.push('+ ' + y[j++]);
    else r.push('- ' + x[i++]);
  }
  return r;
}
for (let id = 1; id <= Math.max(nb, na); id++) {
  const isNew = id > nb;
  const sa = a.subarray(id * BLOCK_SIZE, (id + 1) * BLOCK_SIZE);
  const sb = isNew ? Buffer.alloc(BLOCK_SIZE) : b.subarray(id * BLOCK_SIZE, (id + 1) * BLOCK_SIZE);
  if (id > na) { out.push(`block ${id} removed`); continue; }
  if (sa.equals(sb)) continue;
  const ha = readHeader(a, id), hb = isNew ? null : readHeader(b, id);
  const h = (x: any) => x ? `prev=${x.prev} next=${x.next} lvl=${x.level} free=${x.free} seq=${x.seq} hi=${x.scnHigh}` : 'NEW';
  out.push(`== block ${id}: ${h(hb)}  ->  ${h(ha)}`);
  const la = logicalChunks(a, id), lb = isNew ? [] : logicalChunks(b, id);
  const d = lcs(lb, la);
  if (!d.length) out.push('   (stream logically identical; bytes differ only in header/encoding)');
  for (const l of d) out.push('   ' + (l.length > 220 ? l.slice(0, 220) + '…' : l));
}
console.log(out.join('\n'));
