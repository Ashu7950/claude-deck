// Claude Deck — main process.
// Reads ~/.config/claude-workspace/sessions.conf, runs each Claude session in a
// pseudo-terminal on demand, and relays its I/O to the window.
const { app, BrowserWindow, ipcMain, shell, dialog, Notification, Tray, Menu, nativeImage, globalShortcut } = require('electron');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

// Tests point this at a scratch folder so they never touch your real settings.
if (process.env.CLAUDE_DECK_USER_DATA) app.setPath('userData', process.env.CLAUDE_DECK_USER_DATA);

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

// "~" or "~/x" or "~\\x" -> absolute path, and back
const expandHome = (p) => p.replace(/^~(?=$|[\\/])/, HOME);
const tilde = (p) => (p === HOME ? '~' : p.startsWith(HOME + path.sep) ? `~${p.slice(HOME.length)}` : p);

// ---- Claude accounts ------------------------------------------------------------
// Each Claude account lives in its own config folder: ~/.claude by default, others
// through CLAUDE_CONFIG_DIR (commonly ~/.claude-work, ~/.claude-personal…). A
// session only exists in its own account's folder and must be resumed with it.
const NATIVE_CONFIG = path.join(HOME, '.claude');
const ENV_CONFIG = process.env.CLAUDE_CONFIG_DIR ? path.resolve(expandHome(process.env.CLAUDE_CONFIG_DIR)) : '';
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
let accounts = [];      // absolute config folders; [0] is the default
let DEFAULT_ACCOUNT = ENV_CONFIG || NATIVE_CONFIG;
function findAccounts() {
  const found = [ENV_CONFIG || NATIVE_CONFIG, NATIVE_CONFIG];
  try {
    for (const d of fs.readdirSync(HOME, { withFileTypes: true })) {
      if (!d.isDirectory() || !/^\.claude[-_.].+/i.test(d.name)) continue;
      const full = path.join(HOME, d.name);
      if (['projects', '.claude.json', '.credentials.json', 'settings.json'].some((f) => fs.existsSync(path.join(full, f)))) found.push(full);
    }
  } catch { /* unreadable home */ }
  // Accounts kept somewhere else: CLAUDE_DECK_ACCOUNTS=/path/one:/path/two (; on Windows)
  for (const p of (process.env.CLAUDE_DECK_ACCOUNTS || '').split(path.delimiter)) if (p.trim()) found.push(path.resolve(expandHome(p.trim())));
  accounts = [...new Set(found.map((p) => path.resolve(p)))].filter((p, i) => i === 0 || isDir(p));
  DEFAULT_ACCOUNT = accounts[0];
  return accounts;
}
findAccounts();
const accountName = (a) => (a === NATIVE_CONFIG ? 'default' : path.basename(a).replace(/^\.?claude[-_.]?/i, '') || path.basename(a));
const emailCache = new Map(); // config file -> { mtimeMs, email }
function accountEmail(a) {
  const file = a === NATIVE_CONFIG ? path.join(HOME, '.claude.json') : path.join(a, '.claude.json');
  try {
    const { mtimeMs } = fs.statSync(file);
    const c = emailCache.get(file);
    if (c && c.mtimeMs === mtimeMs) return c.email;
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const email = (j.oauthAccount && j.oauthAccount.emailAddress) || '';
    emailCache.set(file, { mtimeMs, email });
    return email;
  } catch { return ''; }
}
// The environment that makes `claude` use account `a`.
function accountEnv(env, a) {
  if (a === NATIVE_CONFIG) delete env.CLAUDE_CONFIG_DIR; else env.CLAUDE_CONFIG_DIR = a;
  return env;
}

// Claude stores sessions under <account>/projects/<folder path with every
// non-alphanumeric character turned into ->, e.g. /home/me/app.io -> -home-me-app-io,
// C:\\Users\\me\\app -> C--Users-me-app.
const projectStore = (dir, account = DEFAULT_ACCOUNT) => path.join(account, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));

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
const sessionFile = (dir, sid, account = DEFAULT_ACCOUNT) => path.join(projectStore(dir, account), `${sid}.jsonl`);
const accountOf = (dir, sid) => accounts.find((a) => fs.existsSync(sessionFile(dir, sid, a)));

// "Title | folder | session-id [| account folder]" per line; # starts a comment.
// Without an account the session's own file decides it (whichever account has it).
function readSessions() {
  if (!fs.existsSync(CONF)) return [];
  const out = [];
  fs.readFileSync(CONF, 'utf8').split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const [title, folder, sid, acct] = line.split('|').map((s) => (s || '').trim());
    if (!title || !folder) return;
    const dir = expandHome(folder);
    const id = sid || 'latest';
    let exists = fs.existsSync(dir);
    const account = acct ? path.resolve(expandHome(acct)) : (id !== 'latest' && accountOf(dir, id)) || DEFAULT_ACCOUNT;
    if (acct && !accounts.includes(account) && isDir(account)) accounts.push(account);
    let missingSession = false;
    if (exists && id !== 'latest') {
      missingSession = !fs.existsSync(sessionFile(dir, id, account));
    }
    // Keyed by folder + id (not line number), so editing the file keeps running sessions attached.
    const key = `${dir}|${id}`;
    if (out.some((o) => o.key === key)) return; // same session listed twice: show it once
    out.push({ key, title, folder, dir, sid: id, exists, missingSession, account, accountField: acct || '' });
  });
  return out;
}

// ---- discovery: recent sessions not in the list ---------------------------
// Claude writes one <id>.jsonl per session under ~/.claude/projects/<folder>/.
// Each line is JSON; we need the session's folder ("cwd"), a title (the last
// "custom-title" from /rename, else the last "ai-title"), else the first prompt.
const RECENT_DAYS = Number(process.env.CLAUDE_DECK_RECENT_DAYS || 7);
const RECENT_MAX = 80; // the sidebar shows a few per project, the rest behind '+N more'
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
  for (const account of accounts) {
    const PROJECTS = path.join(account, 'projects');
    let dirs = [];
    try { dirs = fs.readdirSync(PROJECTS, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { continue; }
    for (const d of dirs) {
      let files = [];
      try { files = fs.readdirSync(path.join(PROJECTS, d.name)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
      for (const f of files) {
        const sid = f.slice(0, -6);
        if (pinnedIds.has(sid)) continue;
        const file = path.join(PROJECTS, d.name, f);
        let st; try { st = fs.statSync(file); } catch { continue; }
        if (st.mtimeMs < since) continue;
        // Removed from the list: stays hidden until the conversation is used again.
        const hid = (settings.hidden || {})[sid];
        if (hid && st.mtimeMs <= hid + 1000) continue;
        found.push({ file, sid, mtimeMs: st.mtimeMs, account });
      }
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
    out.push({
      key: `${cwd}|${f.sid}`, title: title || f.sid.slice(0, 8), folder: tilde(cwd), dir: cwd, sid: f.sid,
      exists: fs.existsSync(cwd), missingSession: false, recent: true, mtimeMs: f.mtimeMs,
      account: f.account, accountField: '',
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
  else if (fs.existsSync(sessionFile(s.dir, s.sid, s.account))) resume = `--resume ${shq(s.sid)}`;
  else resume = `--session-id ${shq(s.sid)} -n ${shq(s.title.replace(/^[^:]{1,20}:\s*/, ''))}`;
  // Interactive bash so the user's profile (nvm, PATH…) is loaded; stay in a
  // shell after Claude exits so the tab is still useful.
  const claudeCmd = `${shq(CLAUDE)} ${resume}`;
  // Run Claude as the account that owns this session.
  const env = accountEnv({ ...process.env, COLORTERM: 'truecolor', TERM_PROGRAM: 'claude-deck' }, s.account || DEFAULT_ACCOUNT);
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
  watchConversation(key, s);
  p.onData((data) => { const w = watched.get(key); if (w) w.lastOut = Date.now(); send('pty:data', { key, data }); });
  p.onExit(({ exitCode }) => {
    ptys.delete(key);
    watched.delete(key);
    send('pty:exit', { key, exitCode });
  });
  send('pty:started', { key });
  return true;
}

// ---- continued in another terminal? ------------------------------------------------
// A session running here holds its conversation in memory. If it's resumed in
// another terminal and continued there, this copy is out of date and typing here
// would mix the two. We watch its file: new messages written while our own Claude
// has been quiet must come from somewhere else.
const EXTERNAL_QUIET_MS = Number(process.env.CLAUDE_DECK_EXTERNAL_QUIET_MS || 12000);
const watched = new Map(); // key -> { file, size, lastOut, flagged }
function fileSize(f) { try { return fs.statSync(f).size; } catch { return 0; } }
function watchConversation(key, s) {
  const file = s.sid === 'latest' ? '' : sessionFile(s.dir, s.sid, s.account);
  watched.set(key, { file, size: file ? fileSize(file) : 0, lastOut: Date.now(), flagged: false });
}
function checkExternal() {
  for (const [key, w] of watched) {
    if (!w.file || w.flagged) continue;
    const size = fileSize(w.file);
    if (size <= w.size) { w.size = size; continue; }
    if (Date.now() - w.lastOut < EXTERNAL_QUIET_MS) { w.size = size; continue; } // our own Claude is active: its writes
    let chunk = '';
    try {
      const len = Math.min(size - w.size, 1024 * 1024);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(w.file, 'r');
      try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
      chunk = buf.toString('utf8');
    } catch { continue; }
    w.size = size;
    // Only real conversation turns count, not titles or other bookkeeping lines.
    if (/"type":"(user|assistant)"/.test(chunk)) {
      w.flagged = true;
      log('continued elsewhere:', key);
      send('session:external', { key });
    }
  }
}
setInterval(checkExternal, Math.min(4000, EXTERNAL_QUIET_MS / 2));

function stopSession(key) {
  const p = ptys.get(key);
  if (p) { p.kill(); ptys.delete(key); }
}

ipcMain.handle('sessions:list', () => {
  findAccounts();
  const pinned = readSessions();
  const recent = discoverSessions(pinned).filter((r) => !pinned.some((p) => p.key === r.key));
  // Keep a running session visible even after it ages out of "recent".
  const keep = sessions.filter((s) => s.recent && ptys.has(s.key)
    && !recent.some((r) => r.key === s.key) && !pinned.some((p) => p.key === s.key || p.sid === s.sid));
  sessions = [...pinned, ...recent, ...keep];
  const accountList = accounts.map((a) => ({ dir: a, label: tilde(a), name: accountName(a), email: accountEmail(a), isDefault: a === DEFAULT_ACCOUNT }));
  return { sessions, accounts: accountList, conf: CONF, running: [...ptys.keys()], recentDays: RECENT_DAYS };
});

// Pin a discovered session: append it to the list file.
ipcMain.handle('session:pin', (_e, { key }) => {
  const s = sessions.find((x) => x.key === key);
  if (!s) return { error: 'Session not found.' };
  if (readSessions().some((p) => p.sid === s.sid)) return { key }; // already pinned
  const title = String(s.title).replace(/[|\n\r]/g, ' ').replace(/\s+/g, ' ').trim();
  fs.mkdirSync(path.dirname(CONF), { recursive: true });
  const prev = fs.existsSync(CONF) ? fs.readFileSync(CONF, 'utf8') : '';
  const acct = s.account && s.account !== DEFAULT_ACCOUNT ? ` | ${tilde(s.account)}` : '';
  fs.appendFileSync(CONF, `${prev && !prev.endsWith('\n') ? '\n' : ''}${title} | ${s.folder} | ${s.sid}${acct}\n`);
  return { key };
});
// Take a session off the sidebar (pinned or recent). The conversation file is never touched.
ipcMain.handle('session:hide', (_e, { sid }) => {
  if (!sid) return {};
  const hidden = { ...(settings.hidden || {}) };
  let mtime = Date.now();
  for (const a of accounts) {
    try {
      for (const d of fs.readdirSync(path.join(a, 'projects'))) {
        try { mtime = fs.statSync(path.join(a, 'projects', d, sid + '.jsonl')).mtimeMs; } catch { /* not here */ }
      }
    } catch { /* no projects dir */ }
  }
  hidden[sid] = mtime;
  // Forget entries older than the discovery window; they would not show anyway.
  const since = Date.now() - RECENT_DAYS * 86400e3;
  for (const k of Object.keys(hidden)) if (hidden[k] < since) delete hidden[k];
  settings.hidden = hidden;
  saveSettings();
  return {};
});
ipcMain.handle('pty:start', (_e, { key, cols, rows }) => startSession(key, cols, rows));
ipcMain.handle('pty:stop', (_e, { key }) => stopSession(key));
ipcMain.on('pty:write', (_e, { key, data }) => { const p = ptys.get(key); if (p) p.write(data); });
ipcMain.on('pty:resize', (_e, { key, cols, rows }) => {
  const p = ptys.get(key);
  if (p && cols > 0 && rows > 0) { try { p.resize(cols, rows); } catch { /* exited */ } }
});
// New session: pick an id now and save the entry, so it resumes like any other next time.
ipcMain.handle('session:create', (_e, { title, dir, account }) => {
  title = String(title || '').replace(/[|\n\r]/g, ' ').replace(/\s+/g, ' ').trim();
  dir = expandHome(String(dir || '').trim());
  if (!title) return { error: 'Give the session a title.' };
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { error: 'That folder does not exist.' };
  if (account && !accounts.includes(account)) return { error: 'That Claude account was not found.' };
  const sid = crypto.randomUUID();
  const folder = tilde(dir);
  const acct = account && account !== DEFAULT_ACCOUNT ? ` | ${tilde(account)}` : '';
  fs.mkdirSync(path.dirname(CONF), { recursive: true });
  const prev = fs.existsSync(CONF) ? fs.readFileSync(CONF, 'utf8') : '';
  fs.appendFileSync(CONF, `${prev && !prev.endsWith('\n') ? '\n' : ''}${title} | ${folder} | ${sid}${acct}\n`);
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
    .map((e) => ({ title: clean(e.title), folder: clean(e.folder), sid: clean(e.sid), account: clean(e.account) }))
    .filter((e) => e.title && e.folder && e.sid)
    .map((e) => `${e.title} | ${e.folder} | ${e.sid}${e.account ? ` | ${e.account}` : ''}`);
  while (head.length && !head[head.length - 1].trim()) head.pop();
  const out = [...head, ...(head.length ? [''] : []), ...body, ...(otherComments.length ? ['', ...otherComments] : [])].join('\n') + '\n';
  fs.mkdirSync(path.dirname(CONF), { recursive: true });
  if (prev) fs.writeFileSync(`${CONF}.bak`, prev);
  fs.writeFileSync(CONF, out);
  return { ok: true };
});


// ---- settings (userData/settings.json) ---------------------------------------
// Tests run extra copies next to your real one: no single-instance lock, tray or hotkey then.
const TEST_MODE = !!(process.env.CLAUDE_WORKSPACE_CONF || process.env.CLAUDE_DECK_SELFTEST || process.env.CLAUDE_DECK_SMOKE_WINDOW);
const DEFAULT_SETTINGS = { notifications: true, closeToTray: true, hotkey: 'CommandOrControl+Alt+D', startAtLogin: false };
let settings = { ...DEFAULT_SETTINGS };
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try { settings = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch { /* defaults */ }
}
function saveSettings() {
  try { fs.mkdirSync(path.dirname(settingsFile()), { recursive: true }); fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch (e) { log('settings save failed:', e.message); }
}

// ---- window show/hide, tray, hotkey -----------------------------------------
let tray = null;
let quitting = false;
let attentionCount = 0;
let hiddenOnceHint = false;

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function toggleWindow() {
  if (!win) return;
  if (win.isVisible() && win.isFocused()) win.hide(); else showWindow();
}
function quitApp() { quitting = true; app.quit(); }

function trayIcon() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png'));
  return img.isEmpty() ? img : img.resize({ width: IS_WIN ? 16 : 22, height: IS_WIN ? 16 : 22 });
}

function buildTrayMenu() {
  if (!tray) return;
  const hk = settings.hotkey.replace('CommandOrControl', IS_WIN ? 'Ctrl' : 'Ctrl');
  tray.setToolTip(attentionCount ? `Claude Deck — ${attentionCount} need${attentionCount === 1 ? 's' : ''} you` : 'Claude Deck');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: attentionCount ? `Show Claude Deck (${attentionCount} need you)` : 'Show Claude Deck', click: showWindow },
    { type: 'separator' },
    { label: 'Notifications', type: 'checkbox', checked: settings.notifications, click: (m) => { settings.notifications = m.checked; saveSettings(); } },
    { label: 'Keep running when the window is closed', type: 'checkbox', checked: settings.closeToTray, click: (m) => { settings.closeToTray = m.checked; saveSettings(); } },
    { label: 'Start at login', type: 'checkbox', checked: settings.startAtLogin, click: (m) => { settings.startAtLogin = m.checked; saveSettings(); applyLoginItem(); } },
    { label: `Show/hide: ${hk}`, enabled: false },
    { type: 'separator' },
    { label: 'Quit Claude Deck', click: quitApp },
  ]));
}

function setupTray() {
  if (TEST_MODE) return;
  try {
    tray = new Tray(trayIcon());
    tray.on('click', toggleWindow);
    buildTrayMenu();
  } catch (e) { tray = null; log('tray unavailable:', e.message); }
}

function setupHotkey() {
  if (TEST_MODE) return;
  try {
    if (!globalShortcut.register(settings.hotkey, toggleWindow)) log('hotkey already taken:', settings.hotkey);
  } catch (e) { log('hotkey failed:', e.message); }
}

// Start at login. Electron does this itself on Windows/macOS; on Linux we
// write an XDG autostart entry. Started that way the Deck stays in the tray.
function applyLoginItem() {
  if (TEST_MODE) return;
  try {
    if (process.platform === 'linux') {
      const dir = path.join(HOME, '.config', 'autostart');
      const file = path.join(dir, 'claude-deck.desktop');
      if (settings.startAtLogin) {
        const exe = process.env.APPIMAGE || process.execPath;
        const cmd = process.defaultApp ? `"${exe}" "${app.getAppPath()}" --hidden` : `"${exe}" --hidden`;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Claude Deck\nExec=${cmd}\nX-GNOME-Autostart-enabled=true\n`);
      } else if (fs.existsSync(file)) fs.unlinkSync(file);
    } else {
      app.setLoginItemSettings({ openAtLogin: settings.startAtLogin, args: ['--hidden'] });
    }
  } catch (e) { log('start-at-login failed:', e.message); }
}

// ---- notifications + attention badge -----------------------------------------
ipcMain.on('notify', (_e, { key, title, body }) => {
  if (!settings.notifications || !Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false });
  n.on('click', () => { showWindow(); send('focus-session', { key }); });
  n.show();
});
ipcMain.on('attention', (_e, { count }) => {
  attentionCount = count;
  try { app.setBadgeCount(count); } catch { /* not supported here */ }
  if (win && IS_WIN) win.flashFrame(count > 0 && !win.isFocused());
  buildTrayMenu();
});
ipcMain.on('app:quit', quitApp);
ipcMain.handle('settings:get', () => ({ ...settings, hotkeyLabel: settings.hotkey.replace('CommandOrControl', 'Ctrl'), tray: !!tray }));
ipcMain.handle('settings:set', (_e, patch) => {
  for (const k of ['notifications', 'closeToTray', 'startAtLogin']) if (k in patch) settings[k] = !!patch[k];
  saveSettings();
  if ('startAtLogin' in patch) applyLoginItem();
  buildTrayMenu();
  return settings;
});

// ---- git status per folder -----------------------------------------------------
const gitCache = new Map(); // dir -> { at, value }
function gitStatus(dir) {
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, 'status', '--porcelain=v1', '--branch'], { timeout: 4000, windowsHide: true }, (err, out) => {
      if (err) return resolve(null); // not a repo, or no git
      const lines = out.split('\n').filter(Boolean);
      const head = (lines[0] || '').replace(/^## /, '');
      const branch = head.startsWith('No commits yet on ') ? head.slice(18) : head.split('...')[0].split(' ')[0];
      const ahead = (/ahead (\d+)/.exec(head) || [])[1];
      const behind = (/behind (\d+)/.exec(head) || [])[1];
      resolve({ branch, changes: lines.length - 1, ahead: Number(ahead || 0), behind: Number(behind || 0) });
    });
  });
}
ipcMain.handle('git:status', async (_e, { dirs }) => {
  const out = {};
  await Promise.all((dirs || []).map(async (d) => {
    const c = gitCache.get(d);
    if (c && Date.now() - c.at < 15000) { out[d] = c.value; return; }
    const value = fs.existsSync(d) ? await gitStatus(d) : null;
    gitCache.set(d, { at: Date.now(), value });
    out[d] = value;
  }));
  return out;
});

// ---- context usage per session ---------------------------------------------------
// The last assistant message in a session file carries the token usage of that
// turn; input + cache tokens ≈ how full the context window is.
function readUsage(dir, sid, account) {
  const file = sessionFile(dir, sid, account);
  let fd;
  try {
    const size = fs.statSync(file).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"usage"') || !lines[i].includes('"assistant"')) continue;
      let o; try { o = JSON.parse(lines[i]); } catch { continue; }
      const u = o.message && o.message.usage;
      if (!u || o.isSidechain) continue;
      const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
      if (!used) continue;
      const model = String(o.message.model || '');
      return { used, model };
    }
  } catch { /* no file yet */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  return null;
}
// The context window isn't in the file. A model counts as 1M-token if its id
// says so or any of your sessions on it has gone past 200k; otherwise 200k.
// CLAUDE_DECK_CONTEXT_LIMIT overrides it.
const maxSeen = new Map(); // model -> highest usage seen
function contextLimit(model) {
  if (process.env.CLAUDE_DECK_CONTEXT_LIMIT) return Number(process.env.CLAUDE_DECK_CONTEXT_LIMIT);
  return /\[?1m\]?$/i.test(model) || (maxSeen.get(model) || 0) > 200000 ? 1000000 : 200000;
}
ipcMain.handle('session:usage', (_e, { keys }) => {
  const raw = {};
  for (const k of keys || []) {
    const s = sessions.find((x) => x.key === k);
    if (!s || s.sid === 'latest') continue;
    const u = readUsage(s.dir, s.sid, s.account);
    if (u) { raw[k] = u; maxSeen.set(u.model, Math.max(maxSeen.get(u.model) || 0, u.used)); }
  }
  const out = {};
  for (const [k, u] of Object.entries(raw)) out[k] = { ...u, limit: contextLimit(u.model) };
  return out;
});

// ---- open in editor --------------------------------------------------------------
// The first editor found on PATH; settings.editor (a command) overrides it.
const EDITORS = [['code', 'VS Code'], ['cursor', 'Cursor'], ['windsurf', 'Windsurf'], ['zed', 'Zed'], ['codium', 'VSCodium'], ['subl', 'Sublime Text'], ['idea', 'IntelliJ IDEA']];
function onPath(cmd) {
  const exts = IS_WIN ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const e of exts) { const f = path.join(dir, cmd + e); if (fs.existsSync(f)) return f; }
  }
  if (IS_WIN) { // VS Code's default per-user install isn't always on PATH for GUI apps
    const f = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd');
    if (cmd === 'code' && fs.existsSync(f)) return f;
  }
  return '';
}
let editorCache = null;
function findEditor() {
  if (settings.editor) return { cmd: settings.editor, name: path.basename(settings.editor).replace(/\.(cmd|exe|bat)$/i, '') };
  if (editorCache) return editorCache;
  for (const [cmd, name] of EDITORS) { const f = onPath(cmd); if (f) return (editorCache = { cmd: f, name, vscodeLike: ['code', 'cursor', 'windsurf', 'codium'].includes(cmd) }); }
  return (editorCache = { cmd: '', name: '' });
}
function openInEditor(target, line) {
  const ed = findEditor();
  if (!ed.cmd) { shell.openPath(target); return { opened: 'file manager' }; }
  // VS Code-like editors: open the folder (and the file at a line) in one window.
  const args = ed.vscodeLike && line ? ['-g', `${target}:${line}`] : [target];
  const child = require('child_process').spawn(ed.cmd, args, { detached: true, stdio: 'ignore', shell: IS_WIN, windowsHide: true });
  child.on('error', (e) => { log('editor failed:', e.message); shell.openPath(target); });
  child.unref();
  return { opened: ed.name };
}
ipcMain.handle('editor:info', () => findEditor().name);
ipcMain.handle('editor:open', (_e, { key, file, line }) => {
  const s = sessions.find((x) => x.key === key);
  if (file) return openInEditor(file, line);
  if (!s || !s.exists) return { error: 'Folder not found.' };
  return openInEditor(s.dir);
});

// ---- changes made by a session -----------------------------------------------------
// Files the session edited with Claude's edit tools (from its session file), plus
// other uncommitted changes in the same git repos — those may come from this
// session's shell commands or from other sessions, so they're listed separately.
const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 8000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...opts }, (err, out) => resolve(err && !out ? null : String(out)));
});
async function repoRoot(dir) {
  const out = await run('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
  return out ? path.resolve(out.trim()) : '';
}
function editedFiles(s) {
  const file = sessionFile(s.dir, s.sid, s.account);
  let text = ''; try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = new Map(); // path -> edit count
  const re = /"name":"(?:Edit|Write|MultiEdit|NotebookEdit)","input":\{"(?:file_path|notebook_path)":"((?:[^"\\]|\\.)*)"/g;
  for (const m of text.matchAll(re)) {
    let f; try { f = JSON.parse(`"${m[1]}"`); } catch { continue; }
    f = path.resolve(s.dir, f);
    out.set(f, (out.get(f) || 0) + 1);
  }
  return [...out.entries()].map(([f, edits]) => ({ file: f, edits }));
}
const STATUS = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', '?': 'new', U: 'conflict' };
ipcMain.handle('session:changes', async (_e, { key }) => {
  const s = sessions.find((x) => x.key === key);
  if (!s) return { error: 'Session not found.' };
  const edited = editedFiles(s);
  const roots = new Map(); // dir -> root
  const rootOf = async (d) => { if (!roots.has(d)) roots.set(d, await repoRoot(d)); return roots.get(d); };
  const mainRoot = s.exists ? await rootOf(s.dir) : '';
  const status = new Map(); // root -> Map(abs path -> code)
  const statusOf = async (root) => {
    if (status.has(root)) return status.get(root);
    const m = new Map();
    const out = await run('git', ['-C', root, 'status', '--porcelain=v1', '-uall', '-z']);
    const parts = (out || '').split('\0');
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i]; if (e.length < 4) continue;
      const code = (e[0] !== ' ' && e[0] !== '?' ? e[0] : e[1]) || '?';
      m.set(path.resolve(root, e.slice(3)), code === '?' ? '?' : code);
      if (e[0] === 'R' || e[0] === 'C') i++; // rename: next entry is the old name
    }
    status.set(root, m);
    return m;
  };
  const files = [];
  for (const { file, edits } of edited) {
    const root = await rootOf(fs.existsSync(path.dirname(file)) ? path.dirname(file) : s.dir);
    let st = 'not in git';
    if (root) { const c = (await statusOf(root)).get(file); st = c ? STATUS[c] || 'changed' : fs.existsSync(file) ? 'no uncommitted changes' : 'deleted'; }
    files.push({ file, rel: root ? path.relative(root, file) : tilde(file), repo: root ? path.basename(root) : '', edits, status: st, bySession: true });
  }
  const mine = new Set(files.map((f) => f.file));
  if (mainRoot) {
    for (const [file, c] of await statusOf(mainRoot)) {
      if (!mine.has(file)) files.push({ file, rel: path.relative(mainRoot, file), repo: path.basename(mainRoot), status: STATUS[c] || 'changed', bySession: false });
    }
  }
  let branch = '';
  if (mainRoot) branch = ((await run('git', ['-C', mainRoot, 'branch', '--show-current'])) || '').trim();
  return { files, repo: mainRoot ? path.basename(mainRoot) : '', repoDir: mainRoot, branch, editor: findEditor().name };
});
// Files that two or more sessions both edited and that still have uncommitted changes
// (or aren't in git at all): a sign the sessions may be overwriting each other's work.
const editedCache = new Map(); // conversation file -> { mtimeMs, files }
function editedFilesCached(s) {
  const f = sessionFile(s.dir, s.sid, s.account);
  let st; try { st = fs.statSync(f); } catch { return []; }
  const c = editedCache.get(f);
  if (c && c.mtimeMs === st.mtimeMs) return c.files;
  const files = editedFiles(s).map((x) => x.file);
  editedCache.set(f, { mtimeMs: st.mtimeMs, files });
  return files;
}
ipcMain.handle('board:overlaps', async (_e, { keys }) => {
  const byFile = new Map(); // file -> [key]
  for (const key of keys) {
    const s = sessions.find((x) => x.key === key);
    if (!s || s.sid === 'latest') continue;
    for (const f of editedFilesCached(s)) {
      if (!byFile.has(f)) byFile.set(f, []);
      if (!byFile.get(f).includes(key)) byFile.get(f).push(key);
    }
  }
  const shared = [...byFile.entries()].filter(([, ks]) => ks.length > 1);
  if (!shared.length) return [];
  const roots = new Map(); const dirty = new Map();
  const rootOf = async (d) => { if (!roots.has(d)) roots.set(d, await repoRoot(d)); return roots.get(d); };
  const dirtyIn = async (root) => {
    if (dirty.has(root)) return dirty.get(root);
    const set = new Set();
    const out = await run('git', ['-C', root, 'status', '--porcelain=v1', '-uall', '-z']);
    const parts = (out || '').split('\0');
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i]; if (e.length < 4) continue;
      set.add(path.resolve(root, e.slice(3)));
      if (e[0] === 'R' || e[0] === 'C') i++;
    }
    dirty.set(root, set);
    return set;
  };
  const pairs = new Map(); // "a\0b" -> { a, b, files: [] }
  for (const [file, ks] of shared) {
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) continue;
    const root = await rootOf(dir);
    if (root && !(await dirtyIn(root)).has(file)) continue; // committed since: no clash left
    if (!root && !fs.existsSync(file)) continue;
    const rel = root ? path.relative(root, file) : tilde(file);
    for (let i = 0; i < ks.length; i++) {
      for (let j = i + 1; j < ks.length; j++) {
        const [a, b] = [ks[i], ks[j]].sort();
        const id = `${a}\0${b}`;
        if (!pairs.has(id)) pairs.set(id, { a, b, files: [] });
        pairs.get(id).files.push({ file, rel });
      }
    }
  }
  return [...pairs.values()];
});
ipcMain.handle('changes:diff', async (_e, { file }) => {
  const dir = fs.existsSync(path.dirname(file)) ? path.dirname(file) : '';
  const root = dir ? await repoRoot(dir) : '';
  if (!root) {
    try { return { text: fs.readFileSync(file, 'utf8').slice(0, 200000), whole: true }; } catch { return { text: '' }; }
  }
  const rel = path.relative(root, file);
  let text = await run('git', ['-C', root, 'diff', 'HEAD', '--no-color', '--', rel]);
  if (!text) { // untracked: show it as all-new
    const tracked = await run('git', ['-C', root, 'ls-files', '--', rel]);
    if (!tracked || !tracked.trim()) text = await run('git', ['-C', root, 'diff', '--no-index', '--no-color', '--', IS_WIN ? 'NUL' : '/dev/null', rel], { cwd: root });
  }
  return { text: (text || '').slice(0, 300000), truncated: (text || '').length > 300000 };
});

// ---- saved prompts (~/.config/claude-workspace/prompts.json) ------------------
// ---- board: card previews + handing context from one session to another --------------

// The conversation as plain text turns: what you typed and what Claude wrote back.
// Tool calls, tool output, slash commands and sub-agent chatter are left out.
function conversationTurns(file) {
  let text = ''; try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const turns = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.isMeta || o.isSidechain || !o.message) continue;
    const who = o.type === 'assistant' ? 'claude' : o.type === 'user' ? 'you' : '';
    if (!who) continue;
    let c = o.message.content;
    if (Array.isArray(c)) c = c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n');
    if (typeof c !== 'string') continue;
    c = c.trim();
    if (!c || (who === 'you' && c.startsWith('<'))) continue; // slash commands, command output, reminders
    const last = turns[turns.length - 1];
    if (last && last.who === who) last.text += `\n\n${c}`; else turns.push({ who, text: c });
  }
  return turns;
}

// Last thing said in each session, for the cards on the board (cached by file mtime).
const previewCache = new Map(); // file -> { mtimeMs, value }
ipcMain.handle('session:preview', (_e, { keys }) => {
  const out = {};
  for (const key of keys) {
    const s = sessions.find((x) => x.key === key);
    if (!s || s.sid === 'latest') continue;
    const file = sessionFile(s.dir, s.sid, s.account);
    let st; try { st = fs.statSync(file); } catch { continue; }
    const c = previewCache.get(file);
    if (c && c.mtimeMs === st.mtimeMs) { out[key] = c.value; continue; }
    const turns = conversationTurns(file);
    const lastClaude = [...turns].reverse().find((t) => t.who === 'claude');
    const lastYou = [...turns].reverse().find((t) => t.who === 'you');
    const clip = (t) => (t ? t.text.replace(/\s+/g, ' ').slice(0, 280) : '');
    const value = { claude: clip(lastClaude), you: clip(lastYou), at: st.mtimeMs, turns: turns.length };
    previewCache.set(file, { mtimeMs: st.mtimeMs, value });
    out[key] = value;
  }
  return out;
});

const HANDOFFS = path.join(path.dirname(CONF), 'handoffs');
const HANDOFF_MAX_CHARS = 60000; // ~15k tokens: enough for the recent work without flooding the other session
const SUMMARY_PROMPT = 'Write a handover note about this conversation for another Claude Code session that will do related work. '
  + 'Cover: the goal; what was decided and why; what was done (files, commands); the current state; open questions and next steps; '
  + 'key facts the other session needs (names, paths, URLs, commands). Be specific and concise, at most about 500 words, in Markdown. '
  + 'Reply with the note only.';

function snapshotText(s, turns) {
  let body = '';
  const parts = turns.map((t) => `### ${t.who === 'you' ? 'User' : 'Claude'}\n\n${t.text}\n`);
  let kept = 0; let size = 0;
  for (let i = parts.length - 1; i >= 0 && size + parts[i].length <= HANDOFF_MAX_CHARS; i--) { size += parts[i].length; kept++; }
  kept = Math.max(kept, Math.min(1, parts.length));
  const dropped = parts.length - kept;
  if (dropped > 0) {
    // Keep the opening request too: it usually says what the whole session is about.
    body += `${parts[0]}\n_(${dropped - 1 > 0 ? `${dropped - 1} earlier turns left out` : 'earlier turns left out'})_\n\n`;
  }
  body += parts.slice(parts.length - kept).join('\n');
  return { body, truncated: dropped > 0 };
}

function runSummary(s) {
  return new Promise((resolve) => {
    // The prompt must come before --tools: a value after `--tools ""` is read as more tool names.
    const args = ['-p', SUMMARY_PROMPT, '--resume', s.sid, '--fork-session', '--no-session-persistence', '--tools', ''];
    const env = accountEnv({ ...process.env }, s.account || DEFAULT_ACCOUNT);
    const useShell = IS_WIN && /\.(cmd|bat)$/i.test(CLAUDE);
    execFile(CLAUDE, useShell ? args.map((a) => shq(a)) : args, { cwd: s.dir, env, timeout: 240000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, shell: useShell },
      (err, stdout, stderr) => {
        const text = String(stdout || '').trim();
        if (err && !text) resolve({ error: (String(stderr || '').trim().split('\n').pop() || err.message).slice(0, 300) });
        else resolve({ text });
      });
  });
}

ipcMain.handle('context:handoff', async (_e, { from, mode }) => {
  const s = sessions.find((x) => x.key === from);
  if (!s) return { error: 'Session not found.' };
  if (s.sid === 'latest') return { error: 'This entry follows "the latest session" in its folder; pin the actual session to hand it over.' };
  const file = sessionFile(s.dir, s.sid, s.account);
  if (!fs.existsSync(file)) return { error: 'This session has no saved conversation yet.' };
  const turns = conversationTurns(file);
  if (!turns.length) return { error: 'This session has no conversation to hand over yet.' };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
  const head = `# Handover from another Claude session\n\n- Session: ${s.title}\n- Folder: ${s.dir}\n- Session id: ${s.sid}\n- Written: ${new Date().toLocaleString()}\n`;
  let content; let truncated = false;
  if (mode === 'summary') {
    log('handoff summary start', s.sid);
    const r = await runSummary(s);
    if (r.error || !r.text) { log('handoff summary failed', r.error); return { error: `Claude could not write the summary: ${r.error || 'empty reply'}` }; }
    content = `${head}- Kind: summary written by Claude\n\n---\n\n${r.text}\n`;
  } else {
    const snap = snapshotText(s, turns);
    truncated = snap.truncated;
    content = `${head}- Kind: the conversation's messages (tool calls and their output left out)${truncated ? ', most recent part' : ''}\n\n---\n\n${snap.body}`;
  }
  try {
    fs.mkdirSync(HANDOFFS, { recursive: true });
    // Old handovers are only useful for a while; clear ones over 30 days old.
    for (const f of fs.readdirSync(HANDOFFS)) {
      const fp = path.join(HANDOFFS, f);
      try { if (f.endsWith('.md') && Date.now() - fs.statSync(fp).mtimeMs > 30 * 86400e3) fs.unlinkSync(fp); } catch { /* ignore */ }
    }
    const slug = s.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'session';
    const out = path.join(HANDOFFS, `${slug}-${stamp}${mode === 'summary' ? '-summary' : ''}.md`);
    fs.writeFileSync(out, content);
    return { file: out, chars: content.length, truncated, title: s.title, folder: s.folder };
  } catch (e) {
    return { error: `Could not write the handover file: ${e.message}` };
  }
});

const PROMPTS = path.join(path.dirname(CONF), 'prompts.json');
const DEFAULT_PROMPTS = [
  { name: 'Pull & summarise', text: 'Pull the latest changes from main and summarise what changed since you last looked.' },
  { name: 'Status update', text: "Give me a short status: what's done, what's in progress, and what's blocked." },
  { name: 'Run tests', text: 'Run the tests and fix anything that fails. Tell me what you changed.' },
  { name: 'Commit (no push)', text: "Commit the current changes with a clear message. Don't push." },
];
ipcMain.handle('prompts:get', () => {
  try { return JSON.parse(fs.readFileSync(PROMPTS, 'utf8')); } catch { return DEFAULT_PROMPTS; }
});
ipcMain.handle('prompts:save', (_e, { prompts }) => {
  const clean = (prompts || []).map((p) => ({ name: String(p.name || '').trim().slice(0, 60), text: String(p.text || '') }))
    .filter((p) => p.name && p.text.trim());
  fs.mkdirSync(path.dirname(PROMPTS), { recursive: true });
  fs.writeFileSync(PROMPTS, JSON.stringify(clean, null, 2) + '\n');
  return clean;
});

function createWindow() {
  const startHidden = process.argv.includes('--hidden') && !TEST_MODE;
  win = new BrowserWindow({
    show: !startHidden,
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
  // Closing hides to the tray (sessions keep running) unless you quit.
  win.on('close', (e) => {
    if (quitting || !tray || !settings.closeToTray) return;
    e.preventDefault();
    win.hide();
    if (!hiddenOnceHint && Notification.isSupported()) {
      hiddenOnceHint = true;
      new Notification({ title: 'Claude Deck is still running', body: `Your sessions keep going. Open it from the tray or with ${settings.hotkey.replace('CommandOrControl', 'Ctrl')}; quit from the tray menu.` }).show();
    }
  });
  win.on('focus', () => { if (IS_WIN) win.flashFrame(false); });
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
  + ` | claude=${CLAUDE} | accounts=${accounts.join(',')} | list=${CONF} | terminal module ${pty ? 'loaded' : `FAILED: ${ptyError && ptyError.stack}`}`);
app.on('child-process-gone', (_e, d) => log('child process gone:', JSON.stringify(d)));
// One Claude Deck at a time: launching it again brings the running one forward.
if (!TEST_MODE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.whenReady().then(() => {
    if (process.env.CLAUDE_DECK_SELFTEST) { selfTest(); return; }
    loadSettings();
    createWindow();
    setupTray();
    setupHotkey();
    if (!TEST_MODE) applyLoginItem();
  });
}
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch { /* not ready */ } });
app.on('window-all-closed', () => {
  for (const p of ptys.values()) { try { p.kill(); } catch { /* gone */ } }
  app.quit();
});
