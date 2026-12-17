// Claude Deck — main process.
// Reads ~/.config/claude-workspace/sessions.conf, runs each Claude session in a
// pseudo-terminal on demand, and relays its I/O to the window.
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

// ---- log + crash reporting ---------------------------------------------------
// A GUI app on Windows has no console, so startup problems would be silent.
// Everything goes to <userData>/claude-deck.log
// (Windows: %APPDATA%\\Claude Deck\\claude-deck.log, Linux: ~/.config/Claude Deck/claude-deck.log).
let LOG_FILE = '';
function log(...parts) {
  try {
    if (!LOG_FILE) LOG_FILE = path.join(app.getPath('userData'), 'claude-deck.log');
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${parts.join(' ')}\n`);
  } catch { /* logging must never crash the app */ }
}
process.on('uncaughtException', (e) => {
  log('uncaught exception:', e && e.stack ? e.stack : String(e));
  try { dialog.showErrorBox('Claude Deck hit an error', `${e && e.message ? e.message : e}\n\nDetails are in:\n${LOG_FILE}`); } catch { /* no UI yet */ }
  app.exit(1);
});
process.on('unhandledRejection', (e) => log('unhandled rejection:', e && e.stack ? e.stack : String(e)));

// The terminal module is native code; if it can't load on this machine
// (e.g. a missing Visual C++ runtime on Windows), still open the window and
// show why, instead of exiting before anything appears.
let pty = null;
let ptyError = null;
try { pty = require('node-pty'); } catch (e) { ptyError = e; }

const HOME = os.homedir();
const IS_WIN = process.platform === 'win32';
const CONF = process.env.CLAUDE_WORKSPACE_CONF
  || path.join(HOME, '.config', 'claude-workspace', 'sessions.conf');

// Claude stores sessions under ~/.claude/projects/<folder path with every
// non-alphanumeric character turned into ->, e.g. /home/me/app.io -> -home-me-app-io,
// C:\\Users\\me\\app -> C--Users-me-app.
const projectStore = (dir) => path.join(HOME, '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
// "~" or "~/x" or "~\\x" -> absolute path
const expandHome = (p) => p.replace(/^~(?=$|[\\/])/, HOME);

function findClaude() {
  if (process.env.CLAUDE_DECK_CLAUDE) return process.env.CLAUDE_DECK_CLAUDE; // for testing
  const candidates = IS_WIN
    ? [path.join(HOME, '.local', 'bin', 'claude.exe'),
       path.join(process.env.APPDATA || '', 'npm', 'claude.cmd')]
    : [path.join(HOME, '.local', 'bin', 'claude'), '/usr/local/bin/claude', '/usr/bin/claude', '/opt/homebrew/bin/claude'];
  return candidates.find((p) => p && fs.existsSync(p)) || 'claude';
}
const CLAUDE = findClaude();

// Quote one argument for the shell that runs it: bash on Linux/macOS, cmd.exe on Windows.
const shq = IS_WIN
  ? (v) => `"${String(v).replace(/["%^&|<>]/g, ' ')}"`
  : (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
const sessionFile = (dir, sid) => path.join(projectStore(dir), `${sid}.jsonl`);

// "Title | folder | session-id" per line; # starts a comment.
function readSessions() {
  if (!fs.existsSync(CONF)) return [];
  const out = [];
  fs.readFileSync(CONF, 'utf8').split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const [title, folder, sid] = line.split('|').map((s) => (s || '').trim());
    if (!title || !folder) return;
    const dir = expandHome(folder);
    const id = sid || 'latest';
    let exists = fs.existsSync(dir);
    let missingSession = false;
    if (exists && id !== 'latest') {
      missingSession = !fs.existsSync(sessionFile(dir, id));
    }
    // Keyed by folder + id (not line number), so editing the file keeps running sessions attached.
    const key = `${dir}|${id}`;
    if (out.some((o) => o.key === key)) return; // same session listed twice: show it once
    out.push({ key, title, folder, dir, sid: id, exists, missingSession });
  });
  return out;
}

// ---- discovery: recent sessions not in the list ---------------------------
// Claude writes one <id>.jsonl per session under ~/.claude/projects/<folder>/.
// Each line is JSON; we need the session's folder ("cwd"), a title (the last
// "custom-title" from /rename, else the last "ai-title"), else the first prompt.
const RECENT_DAYS = Number(process.env.CLAUDE_DECK_RECENT_DAYS || 7);
const RECENT_MAX = 20;
const PROJECTS = path.join(HOME, '.claude', 'projects');
const metaCache = new Map(); // file -> { mtimeMs, meta }

function readMeta(file) {
  const text = fs.readFileSync(file, 'utf8');
  let cwd = ''; let custom = ''; let ai = ''; let first = '';
  for (const m of text.matchAll(/"customTitle":"((?:[^"\\]|\\.)*)"/g)) custom = m[1];
  for (const m of text.matchAll(/"aiTitle":"((?:[^"\\]|\\.)*)"/g)) ai = m[1];
  for (const line of text.split('\n')) {
    if (cwd && first) break;
    if (!line.includes('"cwd"') && !line.includes('"type":"user"')) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (!cwd && typeof o.cwd === 'string') cwd = o.cwd;
    if (!first && o.type === 'user' && !o.isMeta && !o.isSidechain) {
      let c = o.message && o.message.content;
      if (Array.isArray(c)) c = c.filter((x) => x && x.type === 'text').map((x) => x.text).join(' ');
      if (typeof c === 'string' && c.trim() && !c.trimStart().startsWith('<')) first = c.replace(/\s+/g, ' ').trim();
    }
  }
  const unq = (t) => { try { return JSON.parse(`"${t}"`); } catch { return t; } };
  const title = custom ? unq(custom) : ai ? unq(ai) : first.slice(0, 60);
  return { cwd, title, hasPrompt: !!(custom || ai || first) };
}

function discoverSessions(pinned) {
  const pinnedIds = new Set(pinned.map((p) => p.sid));
  const since = Date.now() - RECENT_DAYS * 86400e3;
  const found = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return []; }
  for (const d of dirs) {
    let files = [];
    try { files = fs.readdirSync(path.join(PROJECTS, d.name)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const sid = f.slice(0, -6);
      if (pinnedIds.has(sid)) continue;
      const file = path.join(PROJECTS, d.name, f);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.mtimeMs < since) continue;
      found.push({ file, sid, mtimeMs: st.mtimeMs });
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = [];
  for (const f of found) {
    if (out.length >= RECENT_MAX) break;
    let c = metaCache.get(f.file);
    if (!c || c.mtimeMs !== f.mtimeMs) {
      try { c = { mtimeMs: f.mtimeMs, meta: readMeta(f.file) }; } catch { continue; }
      metaCache.set(f.file, c);
    }
    const { cwd, title, hasPrompt } = c.meta;
    if (!cwd || !hasPrompt) continue; // empty sessions (opened and closed) are noise
    const folder = cwd === HOME ? '~' : cwd.startsWith(HOME + path.sep) ? `~${cwd.slice(HOME.length)}` : cwd;
    out.push({
      key: `${cwd}|${f.sid}`, title: title || f.sid.slice(0, 8), folder, dir: cwd, sid: f.sid,
      exists: fs.existsSync(cwd), missingSession: false, recent: true, mtimeMs: f.mtimeMs,
    });
  }
  return out;
}

let win = null;
let sessions = [];
const ptys = new Map(); // key -> IPty

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function startSession(key, cols, rows) {
  if (ptys.has(key)) return true;
  if (!pty) {
    send('pty:data', { key, data: `\x1b[31mThe terminal component could not load on this machine:\x1b[0m\r\n${String(ptyError && ptyError.message).replace(/\n/g, '\r\n')}\r\n\r\nLog: ${LOG_FILE}\r\n` });
    return false;
  }
  const s = sessions.find((x) => x.key === key);
  if (!s || !s.exists) return false;
  // latest -> --continue; a saved session -> --resume; an id with no saved
  // conversation yet (just created here) -> start a new one under that id.
  let resume;
  if (s.sid === 'latest') resume = '--continue';
  else if (fs.existsSync(sessionFile(s.dir, s.sid))) resume = `--resume ${shq(s.sid)}`;
  else resume = `--session-id ${shq(s.sid)} -n ${shq(s.title.replace(/^[^:]{1,20}:\s*/, ''))}`;
  // Interactive bash so the user's profile (nvm, PATH…) is loaded; stay in a
  // shell after Claude exits so the tab is still useful.
  const claudeCmd = `${shq(CLAUDE)} ${resume}`;
  const env = { ...process.env, COLORTERM: 'truecolor', TERM_PROGRAM: 'claude-deck' };
  let file; let args;
  if (IS_WIN) {
    // cmd /k keeps a prompt open in the folder after Claude exits. Passed as one
    // string so node-pty doesn't re-escape it; /s makes cmd strip just the
    // outer quotes, so a quoted path with spaces survives.
    file = process.env.ComSpec || 'cmd.exe';
    args = `/d /s /k "${claudeCmd}"`;
  } else {
    // Interactive bash so the user's profile (nvm, PATH…) is loaded; stay in a
    // shell after Claude exits so the pane is still useful.
    file = '/bin/bash';
    args = ['-i', '-c', `${claudeCmd}; echo; echo ${shq(`[Claude exited — you're in a shell in ${s.folder}]`)}; exec bash`];
    if (!/utf-?8/i.test(env.LANG || '')) env.LANG = 'en_US.UTF-8'; // non-UTF-8 locales garble Claude's UI
  }
  const p = pty.spawn(file, args, {
    name: 'xterm-256color',
    cols: cols || 120,
    rows: rows || 34,
    cwd: s.dir,
    env,
    useConpty: true,
  });
  ptys.set(key, p);
  p.onData((data) => send('pty:data', { key, data }));
  p.onExit(({ exitCode }) => {
    ptys.delete(key);
    send('pty:exit', { key, exitCode });
  });
  send('pty:started', { key });
  return true;
}

function stopSession(key) {
  const p = ptys.get(key);
  if (p) { p.kill(); ptys.delete(key); }
}

ipcMain.handle('sessions:list', () => {
  const pinned = readSessions();
  const recent = discoverSessions(pinned).filter((r) => !pinned.some((p) => p.key === r.key));
  // Keep a running session visible even after it ages out of "recent".
  const keep = sessions.filter((s) => s.recent && ptys.has(s.key)
    && !recent.some((r) => r.key === s.key) && !pinned.some((p) => p.key === s.key || p.sid === s.sid));
  sessions = [...pinned, ...recent, ...keep];
  return { sessions, conf: CONF, running: [...ptys.keys()], recentDays: RECENT_DAYS };
});

// Pin a discovered session: append it to the list file.
ipcMain.handle('session:pin', (_e, { key }) => {
  const s = sessions.find((x) => x.key === key);
  if (!s) return { error: 'Session not found.' };
  if (readSessions().some((p) => p.sid === s.sid)) return { key }; // already pinned
  const title = String(s.title).replace(/[|\n\r]/g, ' ').replace(/\s+/g, ' ').trim();
  fs.mkdirSync(path.dirname(CONF), { recursive: true });
  const prev = fs.existsSync(CONF) ? fs.readFileSync(CONF, 'utf8') : '';
  fs.appendFileSync(CONF, `${prev && !prev.endsWith('\n') ? '\n' : ''}${title} | ${s.folder} | ${s.sid}\n`);
  return { key };
});
ipcMain.handle('pty:start', (_e, { key, cols, rows }) => startSession(key, cols, rows));
ipcMain.handle('pty:stop', (_e, { key }) => stopSession(key));
ipcMain.on('pty:write', (_e, { key, data }) => { const p = ptys.get(key); if (p) p.write(data); });
ipcMain.on('pty:resize', (_e, { key, cols, rows }) => {
  const p = ptys.get(key);
  if (p && cols > 0 && rows > 0) { try { p.resize(cols, rows); } catch { /* exited */ } }
});
// New session: pick an id now and save the entry, so it resumes like any other next time.
ipcMain.handle('session:create', (_e, { title, dir }) => {
  title = String(title || '').replace(/[|\n\r]/g, ' ').replace(/\s+/g, ' ').trim();
  dir = expandHome(String(dir || '').trim());
  if (!title) return { error: 'Give the session a title.' };
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { error: 'That folder does not exist.' };
  const sid = crypto.randomUUID();
  const folder = dir === HOME ? '~' : dir.startsWith(HOME + path.sep) ? `~${dir.slice(HOME.length)}` : dir;
  fs.mkdirSync(path.dirname(CONF), { recursive: true });
  const prev = fs.existsSync(CONF) ? fs.readFileSync(CONF, 'utf8') : '';
  fs.appendFileSync(CONF, `${prev && !prev.endsWith('\n') ? '\n' : ''}${title} | ${folder} | ${sid}\n`);
  return { key: `${dir}|${sid}` };
});
ipcMain.handle('folder:pick', async (_e, { start }) => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Folder for the new session',
    defaultPath: start || HOME,
    properties: ['openDirectory'],
  });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('app:info', () => ({ platform: process.platform, home: HOME }));
// Save the pinned list from the in-app editor: entries in the new order.
// Comment lines in the file are kept (the leading block on top, the rest
// at the end), and the previous file is kept as sessions.conf.bak.
ipcMain.handle('list:save', (_e, { entries }) => {
  if (!Array.isArray(entries)) return { error: 'Nothing to save.' };
  const clean = (v) => String(v || '').replace(/[|\n\r]/g, ' ').replace(/\s+/g, ' ').trim();
  const prev = fs.existsSync(CONF) ? fs.readFileSync(CONF, 'utf8') : '';
  const lines = prev.split('\n');
  const head = [];
  let i = 0;
  for (; i < lines.length && (lines[i].trim().startsWith('#') || !lines[i].trim()); i++) head.push(lines[i]);
  const otherComments = lines.slice(i).filter((l) => l.trim().startsWith('#'));
  const body = entries
    .map((e) => ({ title: clean(e.title), folder: clean(e.folder), sid: clean(e.sid) }))
    .filter((e) => e.title && e.folder && e.sid)
    .map((e) => `${e.title} | ${e.folder} | ${e.sid}`);
  while (head.length && !head[head.length - 1].trim()) head.pop();
  const out = [...head, ...(head.length ? [''] : []), ...body, ...(otherComments.length ? ['', ...otherComments] : [])].join('\n') + '\n';
  fs.mkdirSync(path.dirname(CONF), { recursive: true });
  if (prev) fs.writeFileSync(`${CONF}.bak`, prev);
  fs.writeFileSync(CONF, out);
  return { ok: true };
});


function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 700,
    minHeight: 400,
    title: 'Claude Deck',
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.webContents.on('did-fail-load', (_e, code, desc) => log('page failed to load:', code, desc));
  win.webContents.on('render-process-gone', (_e, d) => log('window process gone:', JSON.stringify(d)));
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 2) log('page error:', message); });
  win.loadFile('index.html');
  // CI: CLAUDE_DECK_SMOKE_WINDOW=1 opens the real window, checks the page came up, exits.
  if (process.env.CLAUDE_DECK_SMOKE_WINDOW) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      let ok = false; let detail = '';
      try {
        detail = await win.webContents.executeJavaScript(`[!!document.querySelector('#sidebar .brand'), typeof Terminal, typeof FitAddon].join(',')`);
        ok = detail === 'true,function,object';
      } catch (e) { detail = e.message; }
      const report = `window-smoke: ${ok ? 'ok' : 'FAILED'} (${detail}) pty=${pty ? 'loaded' : `missing: ${ptyError && ptyError.message}`}\n`;
      console.log(report);
      if (process.env.CLAUDE_DECK_SELFTEST_OUT) fs.writeFileSync(process.env.CLAUDE_DECK_SELFTEST_OUT, report);
      app.exit(ok && pty ? 0 : 1);
    }, 1500));
  }
  // Links printed in a terminal open in the normal browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

// Self-test (CLAUDE_DECK_SELFTEST=1): start the first listed session headless,
// print what its terminal outputs, exit 0 if it produced output. Proves the
// packaged app can load node-pty and run a session; used by CI.
function selfTest() {
  sessions = readSessions();
  const s = sessions.find((x) => x.exists);
  if (!s) { console.error('selftest: no usable session in', CONF); app.exit(2); return; }
  let out = '';
  win = null;
  startSession(s.key, 100, 30);
  const p = ptys.get(s.key);
  p.onData((d) => { out += d; });
  setTimeout(() => {
    const report = `selftest: claude=${CLAUDE}\n----\n${out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')}\n----\n`;
    console.log(report);
    if (process.env.CLAUDE_DECK_SELFTEST_OUT) fs.writeFileSync(process.env.CLAUDE_DECK_SELFTEST_OUT, report);
    try { p.kill(); } catch { /* exited */ }
    app.exit(out.trim() ? 0 : 1);
  }, Number(process.env.CLAUDE_DECK_SELFTEST_MS || 4000));
}

app.setName('Claude Deck');
log(`start v${app.getVersion()} electron ${process.versions.electron} ${process.platform} ${os.release()} ${process.arch}`
  + ` | claude=${CLAUDE} | list=${CONF} | terminal module ${pty ? 'loaded' : `FAILED: ${ptyError && ptyError.stack}`}`);
app.on('child-process-gone', (_e, d) => log('child process gone:', JSON.stringify(d)));
app.whenReady().then(process.env.CLAUDE_DECK_SELFTEST ? selfTest : createWindow);
app.on('window-all-closed', () => {
  for (const p of ptys.values()) { try { p.kill(); } catch { /* gone */ } }
  app.quit();
});
