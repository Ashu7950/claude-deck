'use strict';
// The real app with a stand-in for Claude, in its own home folder: your sessions and
// settings are never touched. Needs a screen (or xvfb-run).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const skip = process.platform !== 'linux' ? 'Linux only' : !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? 'no display' : false;
test('the app', { skip, timeout: 60000 }, async (t) => {
  const root = path.join(__dirname, '..');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-app-'));
  try { await run(t, root, home); } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});
async function run(t, root, home) {
  const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const work = path.join(home, 'work'); fs.mkdirSync(work);
  const store = path.join(home, '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(store, { recursive: true });
  for (const id of ids) fs.writeFileSync(path.join(store, `${id}.jsonl`), JSON.stringify({ type: 'user', cwd: work, message: { content: '<b>pasted</b>' } }) + '\n');
  const conf = path.join(home, 'conf', 'sessions.conf'); fs.mkdirSync(path.dirname(conf));
  fs.writeFileSync(conf, `One | ${work} | ${ids[0]}\nTwo | ${work} | ${ids[1]}\n`);
  const out = path.join(home, 'out.json');
  const env = { ...process.env, HOME: home, SESSION_LOOKOUT_CONF: conf, SESSION_LOOKOUT_USER_DATA: path.join(home, 'ud'),
    SESSION_LOOKOUT_CLAUDE: path.join(__dirname, 'fixtures', 'claude'), DECK_TEST_OUT: out };
  delete env.CLAUDE_CONFIG_DIR; delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(require('electron'), [...(process.env.CI ? ['--no-sandbox'] : []), '--require', path.join(__dirname, 'fixtures', 'drive.js'), root], { env, timeout: 50000, encoding: 'utf8' });
  assert.ok(fs.existsSync(out), `the app did not finish:\n${r.stderr}`);
  const seen = JSON.parse(fs.readFileSync(out, 'utf8'));
  await t.test('a session that was only started is not waiting for you', () => assert.deepEqual(seen.justStarted, ['ready', 'ready']));
  await t.test('on the board, a session open in the workspace still asks for you', () => {
    assert.equal(seen.askedOnBoard, 'attention');
    assert.match(seen.button, /^1 needs you/);
    assert.equal(seen.away, true);
  });
  await t.test('the pop-up shows which session it is', () => assert.equal(seen.popupTitle, 'Two'));
  await t.test('the pop-up counts as seen, other cards do not', () => assert.deepEqual(seen.popup, ['ready', 'attention']));
  await t.test('back in the workspace, only hidden sessions still ask', () => assert.deepEqual(seen.backInWorkspace, ['ready', 'attention']));
  await t.test('web links open, others do not', () => assert.deepEqual(seen.opened, ['https://example.com/x']));
  await t.test('a failed save tells you and keeps the list', () => assert.deepEqual(seen.failedSave, { told: true, kept: true }));
  await t.test('a new version is mentioned once, quietly', () => {
    assert.deepEqual(seen.update, ['Version 99.0.0 is available', '', 'Version 99.0.1 is available', '']);
    assert.deepEqual(seen.updateLink, ['https://github.com/Ashu7950/session-lookout/releases/latest']);
  });
  await t.test('handovers are private and keep pasted text', () => assert.deepEqual(seen.handover, { file: '600', folder: '700', text: true }));
}
