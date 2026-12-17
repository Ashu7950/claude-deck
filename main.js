// Claude Deck — main process.
// Reads ~/.config/claude-workspace/sessions.conf, runs each Claude session in a
// pseudo-terminal on demand, and relays its I/O to the window.
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const pty = require('node-pty');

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
    out.push({ key: `${dir}|${id}`, title, folder, dir, sid: id, exists, missingSession });
  });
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
  sessions = readSessions();
  return { sessions, conf: CONF, running: [...ptys.keys()] };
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
ipcMain.handle('conf:open', () => {
  if (!fs.existsSync(CONF)) {
    fs.mkdirSync(path.dirname(CONF), { recursive: true });
    fs.writeFileSync(CONF, '# Title | folder | session-id\n');
  }
  return shell.openPath(CONF);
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
  win.loadFile('index.html');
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
app.whenReady().then(process.env.CLAUDE_DECK_SELFTEST ? selfTest : createWindow);
app.on('window-all-closed', () => {
  for (const p of ptys.values()) { try { p.kill(); } catch { /* gone */ } }
  app.quit();
});
