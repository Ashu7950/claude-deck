'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { migrate } = require('../migrate');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lookout-migrate-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
function oldInstall() {
  const home = path.join(root, String(n++));
  const p = { oldData: path.join(home, 'Claude Deck'), oldConf: path.join(home, 'claude-workspace'), data: path.join(home, 'SessionLookout') };
  fs.mkdirSync(path.join(p.oldData, 'Local Storage', 'leveldb'), { recursive: true });
  fs.mkdirSync(path.join(p.oldConf, 'handoffs'), { recursive: true });
  fs.writeFileSync(path.join(p.oldData, 'Local Storage', 'leveldb', '1.log'), 'board');
  fs.writeFileSync(path.join(p.oldData, 'settings.json'), '{"notifications":false}');
  fs.writeFileSync(path.join(p.oldConf, 'sessions.conf'), 'One | ~/x | abc\n');
  fs.writeFileSync(path.join(p.oldConf, 'prompts.json'), '[]');
  fs.writeFileSync(path.join(p.oldConf, 'handoffs', 'a.md'), 'note');
  fs.mkdirSync(p.data); // Chromium has made the new folder by the time this runs
  return p;
}
const tree = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(path.join(d, e.name)) : [`${path.join(d, e.name)}=${fs.readFileSync(path.join(d, e.name), 'utf8')}`]));

test('everything is copied once, and the old files are left alone', () => {
  const p = oldInstall(); const before = [...tree(p.oldData), ...tree(p.oldConf)];
  assert.equal(migrate(p), 'copied');
  const read = (...f) => fs.readFileSync(path.join(p.data, ...f), 'utf8');
  assert.equal(read('sessions.conf'), 'One | ~/x | abc\n');
  assert.equal(read('settings.json'), '{"notifications":false}');
  assert.equal(read('prompts.json'), '[]');
  assert.equal(read('handoffs', 'a.md'), 'note');
  assert.equal(read('Local Storage', 'leveldb', '1.log'), 'board');
  assert.deepEqual([...tree(p.oldData), ...tree(p.oldConf)], before);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(p.data, 'handoffs', 'a.md')).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(p.data, 'sessions.conf'), 'changed since\n');
  assert.equal(migrate(p), '');
  assert.equal(read('sessions.conf'), 'changed since\n');
});

test('a copy that fails half-way is done again, not taken as finished', () => {
  const p = oldInstall(); const real = fs.cpSync;
  fs.cpSync = (from, to, o) => { if (/settings/.test(to)) throw new Error('disk full'); return real(from, to, o); };
  try { assert.throws(() => migrate(p), /disk full/); } finally { fs.cpSync = real; }
  assert.equal(migrate(p), 'copied');
  assert.ok(fs.existsSync(path.join(p.data, 'settings.json')));
});

test('a new user, or someone who already has SessionLookout data, is not affected', () => {
  const p = oldInstall();
  assert.equal(migrate({ oldData: path.join(root, 'none'), oldConf: path.join(root, 'none2'), data: p.data }), '');
  fs.writeFileSync(path.join(p.data, 'sessions.conf'), 'mine\n');
  assert.equal(migrate(p), '');
  assert.equal(fs.readFileSync(path.join(p.data, 'sessions.conf'), 'utf8'), 'mine\n');
});

test('waits for the old app to be closed', { skip: process.platform !== 'linux' }, async () => {
  const p = oldInstall(); const lock = path.join(p.oldData, 'SingletonLock');
  const old = spawn('bash', ['-c', 'exec -a claude-deck sleep 30']); await new Promise((r) => setTimeout(r, 300));
  fs.symlinkSync(`my-host-${old.pid}`, lock);
  assert.equal(migrate(p), 'running');
  assert.deepEqual(fs.readdirSync(p.data), []);
  old.kill(); await new Promise((r) => old.once('close', r));
  assert.equal(migrate(p), 'copied'); // the lock is left behind, as after a crash
});
