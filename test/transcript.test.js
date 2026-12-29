'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fresh = () => { delete require.cache[require.resolve('../transcript')]; return require('../transcript'); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-transcript-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const newFile = (text = '') => { const f = path.join(dir, `${n++}.jsonl`); fs.writeFileSync(f, text); return f; };
const you = (content, more = {}) => JSON.stringify({ type: 'user', cwd: '/w', message: { role: 'user', content }, ...more }) + '\n';
const claude = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n';
const edit = (id, file) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: file } }] } }) + '\n';

test('a file read as it grows gives the same result as one read whole', async () => {
  const text = you('fix the ünïcode 🙂 bug') + claude('Looking') + claude('x'.repeat(5 * 1024 * 1024)) + edit('t1', 'a.js')
    + JSON.stringify({ aiTitle: 'First title' }) + '\n' + you('thanks 🙂') + claude('Done') + claude('Really done') + edit('t2', '/w/b.js')
    + JSON.stringify({ customTitle: 'My "title"' }) + '\n';
  const bytes = Buffer.from(text);
  const cuts = [10, 27, 28, 29, 200, 3e6, bytes.length - 90, bytes.length - 3, bytes.length]; // mid-line and mid-character
  const grow = fresh(); const f = newFile();
  let at = 0;
  for (const c of cuts) {
    fs.appendFileSync(f, bytes.subarray(at, c)); at = c;
    await grow.readMeta(f); await grow.readPreview(f); await grow.editedFiles(f, '/w');
  }
  const whole = fresh();
  assert.deepEqual(await grow.readMeta(f), await whole.readMeta(f));
  assert.deepEqual(await grow.readPreview(f), await whole.readPreview(f));
  assert.deepEqual(await grow.editedFiles(f, '/w'), await whole.editedFiles(f, '/w'));
  assert.deepEqual(await grow.readMeta(f), { cwd: '/w', title: 'My "title"', hasPrompt: true });
  assert.deepEqual(await grow.readPreview(f), { claude: 'Done Really done', you: 'thanks 🙂' });
  assert.deepEqual((await grow.editedFiles(f, '/w')).map((x) => x.file), ['/w/a.js', '/w/b.js']);
});

test('a rewritten file is read again from the start', async () => {
  const t = fresh(); const f = newFile(you('old question') + claude('old answer'));
  assert.equal((await t.readPreview(f)).you, 'old question');
  fs.writeFileSync(f, you('new question that is longer than before') + claude('new answer, also longer than it was before'));
  assert.equal((await t.readPreview(f)).you, 'new question that is longer than before');
  fs.writeFileSync(f, you('short'));
  assert.deepEqual(await t.readPreview(f), { claude: '', you: 'short' });
});

test('a last line without a newline counts only once it is complete', async () => {
  const t = fresh(); const line = claude('the answer').trimEnd(); const f = newFile(you('q') + line.slice(0, 20));
  assert.equal((await t.readPreview(f)).claude, '');
  fs.appendFileSync(f, line.slice(20));
  assert.equal((await t.readPreview(f)).claude, 'the answer');
  fs.appendFileSync(f, '\n' + you('next'));
  assert.deepEqual(await t.readPreview(f), { claude: 'the answer', you: 'next' });
});

test('asking twice at once does not count anything twice', async () => {
  const t = fresh(); const f = newFile(edit('t1', 'a.js') + edit('t2', 'a.js'));
  const [a, b] = await Promise.all([t.editedFiles(f, '/w'), t.editedFiles(f, '/w')]);
  assert.deepEqual(a, [{ file: '/w/a.js', edits: 2 }]);
  assert.deepEqual(b, a);
});

test('an edit recorded twice is counted once', async () => {
  const f = newFile(edit('t1', 'a.js') + edit('t1', 'a.js') + edit('t2', 'a.js'));
  assert.deepEqual(await fresh().editedFiles(f, '/w'), [{ file: '/w/a.js', edits: 2 }]);
});

test('handover keeps pasted text and HTML, and drops what Claude Code wrote itself', async () => {
  const f = newFile([
    you('<pasted_content id="1">an error log</pasted_content>', { origin: { kind: 'human' } }), claude('a'),
    you('<div>why is this not centred?</div>'), claude('b'),
    you([{ type: 'text', text: '<ide_opened_file>x.js</ide_opened_file>' }, { type: 'text', text: 'explain this file' }]), claude('c'),
    you('<task-notification>done</task-notification>'), you('<command-name>/clear</command-name>'),
    you('<bash-stdout>ls</bash-stdout>'), you('relayed by another agent', { origin: { kind: 'task-notification' } }),
    you('meta', { isMeta: true }), you('side', { isSidechain: true }),
    you([{ type: 'tool_result', content: 'tool output' }]),
  ].join(''));
  const turns = await fresh().conversationTurns(f);
  assert.deepEqual(turns.filter((t) => t.who === 'you').map((t) => t.text), [
    '<pasted_content id="1">an error log</pasted_content>', '<div>why is this not centred?</div>', 'explain this file']);
});

test('a compaction summary is not shown as something you said', async () => {
  const f = newFile(you('real question') + claude('ok') + you('This session is being continued…', { isCompactSummary: true }) + claude('going on'));
  assert.deepEqual((await fresh().conversationTurns(f)).map((t) => t.who), ['you', 'claude', 'summary', 'claude']);
  assert.equal((await fresh().readPreview(f)).you, 'real question');
});
