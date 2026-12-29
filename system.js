'use strict';
// Small pieces that touch the operating system: safe file writes, commands on Windows,
// and making sure only one Claude Deck runs.
const fs = require('fs');
const net = require('net');
const path = require('path');

// Write a file so that it's either fully replaced or left as it was, even if the disk is
// full or the power goes: write a copy next to it, then swap it in.
function writeSafe(file, text, mode) {
  let target = file;
  try { target = fs.realpathSync(file); } catch { /* new file */ } // keep symlinks (dotfile managers)
  if (mode === undefined) { try { mode = fs.statSync(target).mode & 0o777; } catch { mode = 0o666; } }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'w', mode);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never created */ }
    throw e;
  }
}

// How to run a program that may be a .cmd/.bat on Windows. Those only run through
// cmd.exe, which needs every part quoted: paths have spaces ("Microsoft VS Code"), and
// an unquoted & in a file name would start another command.
function commandFor(cmd, args, isWin = process.platform === 'win32') {
  if (!isWin || /\.exe$/i.test(cmd)) return { cmd, args, shell: false };
  // A quote can't be part of a Windows path; a trailing \ would escape the closing quote.
  const q = (v) => `"${String(v).replace(/["\r\n]/g, ' ').replace(/\\+$/, '$&$&')}"`;
  return { cmd: q(cmd), args: args.map(q), shell: true };
}

// Only web links may leave the app.
function webUrl(url) {
  try { const u = new URL(String(url)); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : ''; } catch { return ''; }
}

// Is version a later than b? ("v0.10.0" > "0.9.9"). Anything that isn't x.y.z is never newer.
function newerVersion(a, b) {
  const n = (v) => (/^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v).trim()) || []).slice(1).map(Number);
  const [x, y] = [n(a), n(b)];
  if (!x.length || !y.length) return false;
  const i = x.findIndex((v, k) => v !== y[k]);
  return i >= 0 && x[i] > y[i];
}

// Linux: Electron's own single-instance lock is lost when /tmp is cleaned. This one is an
// abstract socket: it isn't a file, and the kernel frees it when the app ends.
// Resolves false if another copy has it (that copy is asked to show itself).
function claimInstance(name, onShow) {
  if (process.platform !== 'linux') return Promise.resolve(true);
  return new Promise((resolve) => {
    const server = net.createServer((c) => { c.on('error', () => {}); c.end(); onShow(); });
    server.on('error', (e) => {
      if (e.code !== 'EADDRINUSE') { resolve(true); return; } // can't tell: better to open than not
      const c = net.connect(`\0${name}`, () => { c.end(); resolve(false); });
      c.on('error', () => resolve(true));
    });
    server.listen(`\0${name}`, () => { server.unref(); resolve(true); });
  });
}

module.exports = { writeSafe, commandFor, webUrl, newerVersion, claimInstance };
