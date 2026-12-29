'use strict';
// Reads Claude's session files (<sid>.jsonl, one JSON object per line).
// They only ever grow and can pass 100 MB, so nothing here reads one in one go on
// the main thread: files are read in pieces, and what the app shows repeatedly
// (titles, card previews, edited files) remembers where it stopped and reads only
// the new lines. The result is the same as reading the whole file every time.
const fs = require('fs');
const path = require('path');

const CHUNK = 2 * 1024 * 1024;
const MARK = 64; // bytes before the stop point, to notice a file that was rewritten

// Calls onText(text) with whole lines from byte `from` on; returns where it stopped.
// A last line without its newline is used only if it is complete JSON.
async function readLines(file, from, onText) {
  const fh = await fs.promises.open(file, 'r');
  let off = from;
  let left = []; let leftLen = 0; // pieces of a line that isn't finished yet
  try {
    for (;;) {
      const buf = Buffer.allocUnsafe(CHUNK);
      const { bytesRead } = await fh.read(buf, 0, CHUNK, off + leftLen);
      if (!bytesRead) break;
      const got = buf.subarray(0, bytesRead);
      const nl = got.lastIndexOf(10);
      if (nl < 0) { left.push(got); leftLen += bytesRead; continue; }
      const whole = Buffer.concat([...left, got.subarray(0, nl + 1)]);
      onText(whole.toString('utf8'));
      off += whole.length;
      const rest = got.subarray(nl + 1);
      left = rest.length ? [rest] : []; leftLen = rest.length;
    }
    if (leftLen) {
      const text = Buffer.concat(left).toString('utf8');
      let ok = false; try { JSON.parse(text); ok = true; } catch { /* still being written */ }
      if (ok) { onText(text); off += leftLen; }
    }
    const mark = Buffer.alloc(Math.min(MARK, off));
    if (mark.length) await fh.read(mark, 0, mark.length, off - mark.length);
    return { off, mark };
  } finally { await fh.close(); }
}
async function continues(file, st) {
  if (!st.mark.length) return true;
  const fh = await fs.promises.open(file, 'r');
  try {
    const b = Buffer.alloc(st.mark.length);
    const { bytesRead } = await fh.read(b, 0, b.length, st.off - b.length);
    return bytesRead === b.length && b.equals(st.mark);
  } finally { await fh.close(); }
}

// follow(blank, onText, result) -> async (file) => result(state), reading only new lines.
function follow(blank, onText, result) {
  const files = new Map(); // file -> { mtimeMs, size, off, mark, state, value }
  const queue = new Map(); // file -> the update in progress (one at a time per file)
  async function update(file) {
    const st = await fs.promises.stat(file);
    let f = files.get(file);
    if (f && f.mtimeMs === st.mtimeMs && f.size === st.size) return f.value;
    if (!f || st.size < f.off || !(await continues(file, f))) f = { off: 0, mark: Buffer.alloc(0), state: blank() };
    files.delete(file); // if reading fails half-way, start over next time
    const at = await readLines(file, f.off, (text) => onText(f.state, text));
    Object.assign(f, at, { mtimeMs: st.mtimeMs, size: st.size, value: result(f.state) });
    files.set(file, f);
    return f.value;
  }
  return (file) => {
    const p = (queue.get(file) || Promise.resolve()).catch(() => {}).then(() => update(file));
    queue.set(file, p);
    const done = () => { if (queue.get(file) === p) queue.delete(file); };
    p.then(done, done);
    return p;
  };
}

// ---- title and folder, for the sidebar --------------------------------------------
// The folder is the first "cwd"; the title is the last "custom-title" (from /rename),
// else the last "ai-title", else the first prompt.
const readMeta = follow(
  () => ({ cwd: '', first: '', custom: '', ai: '' }),
  (st, text) => {
    for (const m of text.matchAll(/"customTitle":"((?:[^"\\]|\\.)*)"/g)) st.custom = m[1];
    for (const m of text.matchAll(/"aiTitle":"((?:[^"\\]|\\.)*)"/g)) st.ai = m[1];
    if (st.cwd && st.first) return;
    for (const line of text.split('\n')) {
      if (st.cwd && st.first) break;
      if (!line.includes('"cwd"') && !line.includes('"type":"user"')) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (!st.cwd && typeof o.cwd === 'string') st.cwd = o.cwd;
      if (!st.first && o.type === 'user' && !o.isMeta && !o.isSidechain) {
        let c = o.message && o.message.content;
        if (Array.isArray(c)) c = c.filter((x) => x && x.type === 'text').map((x) => x.text).join(' ');
        if (typeof c === 'string' && c.trim() && !c.trimStart().startsWith('<')) st.first = c.replace(/\s+/g, ' ').trim();
      }
    }
  },
  ({ cwd, first, custom, ai }) => {
    const unq = (t) => { try { return JSON.parse(`"${t}"`); } catch { return t; } };
    return { cwd, title: custom ? unq(custom) : ai ? unq(ai) : first.slice(0, 60), hasPrompt: !!(custom || ai || first) };
  },
);

// ---- the conversation as plain text -------------------------------------------------
// What you typed and what Claude wrote back. Tool calls and output, slash commands and
// sub-agent chatter are left out. Messages Claude Code itself wrote in your name start
// with one of these tags; anything else starting with "<" (pasted text, HTML…) is yours.
const MACHINE_TAG = /^<(task-notification|command-(name|message|args|contents)|local-command-[a-z]+|bash-(input|stdout|stderr)|system-reminder|artifact-content-[a-z-]+|ide_[a-z_]+)\b/;
function turnOf(line) {
  if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return null;
  let o; try { o = JSON.parse(line); } catch { return null; }
  if (o.isMeta || o.isSidechain || !o.message) return null;
  let who = o.type === 'assistant' ? 'claude' : o.type === 'user' ? 'you' : '';
  if (!who) return null;
  if (who === 'you' && o.origin && o.origin.kind && o.origin.kind !== 'human') return null;
  if (o.isCompactSummary) who = 'summary'; // written by Claude when the conversation was compacted
  const c = o.message.content;
  const blocks = Array.isArray(c) ? c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text) : typeof c === 'string' ? [c] : [];
  const text = (who === 'you' ? blocks.filter((t) => !MACHINE_TAG.test(t.trimStart())) : blocks).join('\n').trim();
  return text ? { who, text } : null;
}
// Consecutive messages from the same side become one turn.
function addTurn(last, t) {
  if (last && last.who === t.who) { last.text += `\n\n${t.text}`; return null; }
  return t;
}
async function conversationTurns(file) {
  const turns = [];
  await readLines(file, 0, (text) => {
    for (const line of text.split('\n')) {
      const t = turnOf(line);
      const next = t && addTurn(turns[turns.length - 1], t);
      if (next) turns.push(next);
    }
  });
  return turns;
}
// Last thing each side said, for the cards on the board.
const clip = (t) => (t ? t.text.replace(/\s+/g, ' ').slice(0, 280) : '');
const readPreview = follow(
  () => ({ last: null, claude: null, you: null }),
  (st, text) => {
    for (const line of text.split('\n')) {
      const t = turnOf(line);
      const next = t && addTurn(st.last, t);
      if (next) { st.last = next; if (next.who !== 'summary') st[next.who] = next; }
    }
  },
  (st) => ({ claude: clip(st.claude), you: clip(st.you) }),
);

// ---- files a session edited ------------------------------------------------------------
// Paths as Claude gave them -> number of edits. The same edit can be recorded more than
// once in the file, so edits are counted by their id.
const EDIT = /(?:"id":"([^"]+)",)?"name":"(?:Edit|Write|MultiEdit|NotebookEdit)","input":\{"(?:file_path|notebook_path)":"((?:[^"\\]|\\.)*)"/g;
const readEdits = follow(
  () => ({ ids: new Set(), files: new Map() }),
  (st, text) => {
    for (const m of text.matchAll(EDIT)) {
      let f; try { f = JSON.parse(`"${m[2]}"`); } catch { continue; }
      if (m[1] && st.ids.has(m[1])) continue;
      if (m[1]) st.ids.add(m[1]);
      st.files.set(f, (st.files.get(f) || 0) + 1);
    }
  },
  (st) => [...st.files.entries()],
);
async function editedFiles(file, dir) {
  const out = new Map();
  for (const [f, n] of await readEdits(file)) { const p = path.resolve(dir, f); out.set(p, (out.get(p) || 0) + n); }
  return [...out.entries()].map(([f, edits]) => ({ file: f, edits }));
}

module.exports = { readMeta, conversationTurns, readPreview, editedFiles };
