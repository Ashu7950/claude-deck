// Fails if a native module needs a newer glibc than we support (Ubuntu 20.04 / Debian 11 = 2.31).
// Usage: node scripts/check-glibc.js [dir ...]   (default: node_modules/node-pty)
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const MAX = [2, 31];
const roots = process.argv.slice(2).length ? process.argv.slice(2) : ['node_modules/node-pty'];
const files = [];
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
  const p = path.join(d, e.name);
  if (e.isDirectory()) walk(p); else if (e.name.endsWith('.node')) files.push(p);
} };
roots.forEach((r) => fs.existsSync(r) && walk(r));

let bad = false;
for (const f of files) {
  if (!/linux/.test(execFileSync('file', [f]).toString()) && !/ELF/.test(execFileSync('file', [f]).toString())) continue;
  const syms = execFileSync('objdump', ['-T', f]).toString().match(/GLIBC_\d+(\.\d+)*/g) || [];
  const vers = syms.map((v) => v.slice(6).split('.').map(Number));
  const top = vers.sort((a, b) => a[0] - b[0] || (a[1] || 0) - (b[1] || 0)).pop() || [0, 0];
  const ok = top[0] < MAX[0] || (top[0] === MAX[0] && (top[1] || 0) <= MAX[1]);
  console.log(`${ok ? 'ok ' : 'BAD'}  GLIBC_${top.join('.')}  ${f}`);
  if (!ok) bad = true;
}
if (!files.length) { console.error('no .node files found'); process.exit(1); }
process.exit(bad ? 1 : 0);
