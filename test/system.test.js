'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { writeSafe, commandFor, webUrl, newerVersion, claimInstance } = require('../system');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-system-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a save that fails half-way leaves the old file untouched', () => {
  const f = path.join(dir, 'sessions.conf'); fs.writeFileSync(f, 'my sessions');
  const real = fs.writeFileSync;
  fs.writeFileSync = (fd, text) => { real(fd, String(text).slice(0, 3)); throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
  try { assert.throws(() => writeSafe(f, 'new list'), /no space/); } finally { fs.writeFileSync = real; }
  assert.equal(fs.readFileSync(f, 'utf8'), 'my sessions');
  assert.deepEqual(fs.readdirSync(dir), ['sessions.conf']);
  writeSafe(f, 'new list');
  assert.equal(fs.readFileSync(f, 'utf8'), 'new list');
});

test('saving keeps permissions and symlinks; private files are private', { skip: process.platform === 'win32' }, () => {
  const f = path.join(dir, 'real'); fs.writeFileSync(f, 'a'); fs.chmodSync(f, 0o640);
  const link = path.join(dir, 'link'); fs.symlinkSync(f, link);
  writeSafe(link, 'b');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(f, 'utf8'), 'b');
  assert.equal(fs.statSync(f).mode & 0o777, 0o640);
  const note = path.join(dir, 'note.md'); writeSafe(note, 'x', 0o600);
  assert.equal(fs.statSync(note).mode & 0o777, 0o600);
});

test('Windows: programs and files with spaces or & are quoted', () => {
  const code = 'C:\\Users\\Jo Smith\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd';
  assert.deepEqual(commandFor(code, ['-g', 'C:\\my app\\a&calc.js:3'], true),
    { cmd: `"${code}"`, args: ['"-g"', '"C:\\my app\\a&calc.js:3"'], shell: true });
  assert.deepEqual(commandFor('x.cmd', ['C:\\', ''], true).args, ['"C:\\\\"', '""']);
  assert.deepEqual(commandFor('C:\\a b\\zed.exe', ['C:\\c d'], true), { cmd: 'C:\\a b\\zed.exe', args: ['C:\\c d'], shell: false });
  assert.deepEqual(commandFor('/usr/bin/code', ['/a b'], false), { cmd: '/usr/bin/code', args: ['/a b'], shell: false });
});

test('a quoted command with spaces really runs through a shell', () => {
  const d = path.join(dir, 'Microsoft VS Code'); fs.mkdirSync(d);
  const win = process.platform === 'win32';
  const prog = path.join(d, win ? 'code.cmd' : 'code');
  // Hands its arguments on to a real program, like VS Code's own code.cmd.
  const show = path.join(d, 'show.js'); fs.writeFileSync(show, 'console.log(JSON.stringify(process.argv.slice(2)))');
  fs.writeFileSync(prog, win ? `@echo off\r\n"${process.execPath}" "${show}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${show}" "$@"\n`, { mode: 0o755 });
  const files = ['a b & c', 'x&echo hacked', 'plain'];
  const c = win ? commandFor(prog, files, true) : { cmd: `"${prog}"`, args: files.map((f) => `"${f}"`) };
  assert.deepEqual(JSON.parse(spawnSync(c.cmd, c.args, { shell: true }).stdout.toString()), files);
});

test('only web links are opened', () => {
  assert.equal(webUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'vscode://x', 'about:blank', '', null]) assert.equal(webUrl(u), '');
});

test('a second copy is refused and wakes the first; the claim ends with the process', { skip: process.platform !== 'linux' }, async () => {
  const name = `session-lookout-test-${process.pid}`;
  const code = `require(${JSON.stringify(path.join(__dirname, '..', 'system.js'))}).claimInstance('${name}', () => console.log('show')).then((ok) => { console.log(ok ? 'first' : 'refused'); setInterval(() => {}, 1000); })`;
  const p = spawn(process.execPath, ['-e', code]);
  let out = ''; const heard = async (w) => { while (!out.includes(w)) await new Promise((r) => { p.stdout.once('data', (d) => { out += d; r(); }); }); };
  await heard('first');
  assert.equal(await claimInstance(name, () => {}), false);
  await heard('show');
  p.kill('SIGKILL'); await new Promise((r) => p.once('close', r));
  assert.equal(await claimInstance(name, () => {}), true);
});

test('only a later version counts as new', () => {
  for (const [a, b] of [['v0.10.0', '0.9.9'], ['1.0.0', '0.9.9'], ['0.3.8', '0.3.7']]) { assert.equal(newerVersion(a, b), true); assert.equal(newerVersion(b, a), false); }
  for (const a of ['0.3.7', '', 'nightly', '1.0.0-beta', undefined]) assert.equal(newerVersion(a, '0.3.7'), false);
});
