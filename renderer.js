// SessionLookout — window: sidebar of sessions + one xterm.js terminal per session.
/* global Terminal, FitAddon, deck */

const listEl = document.getElementById('list');
const stageEl = document.getElementById('stage');
const emptyEl = document.getElementById('empty');

const QUIET_MS = 2500; // no output for this long after activity = Claude is probably waiting for you

let sessions = [];
let appInfo = { platform: '', home: '' };
deck.info().then((i) => { appInfo = i; });
let activeKey = null;    // the pane with keyboard focus
let shown = [];           // sessions on screen, in layout order (1–4)
const MAX_PANES = 4;
const views = new Map(); // key -> { term, fit, pane, el, state, unseen, lastOutput, quietTimer }
const isShown = (key) => shown.includes(key);
// Really in front of you: on the board only the pop-up is, whatever the workspace has open.
const popupKey = () => (typeof peekKey === 'undefined' ? null : peekKey);
const onScreen = (key) => (document.body.classList.contains('board-mode') ? popupKey() === key : isShown(key));
const focusedKey = () => (document.body.classList.contains('board-mode') ? popupKey() : activeKey);

// state: 'idle' (not started) | 'busy' (output flowing) | 'ready' (running, quiet) | 'exited' | 'missing'
function setState(key, state) {
  const v = views.get(key);
  if (v) v.state = state;
  renderItem(key);
}

// ---- session colours -------------------------------------------------------
// 8 soft hues, same lightness and low chroma, so they tell sessions apart
// without competing with the status dots. Picked from a hash of the session
// id (stable day to day); sessions in the same folder never share one.
const HUES = [25, 70, 115, 160, 200, 245, 290, 335];
function hashStr(str) { let h = 2166136261; for (const ch of str) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function assignColours(list) {
  const usedByFolder = new Map();
  for (const s of list) {
    const used = usedByFolder.get(s.dir) || new Set();
    let i = hashStr(s.sid === 'latest' ? s.dir + s.title : s.sid) % HUES.length;
    for (let n = 0; n < HUES.length && used.has(i); n++) i = (i + 1) % HUES.length;
    used.add(i); usedByFolder.set(s.dir, used);
    s.hue = HUES[i];
  }
}
const tint = (el, s) => { if (s && s.hue != null) el.style.setProperty('--hue', s.hue); };

function viewFor(key) {
  if (views.has(key)) return views.get(key);
  // A pane = slim header (shown only in split view) + the terminal.
  const pane = document.createElement('section');
  pane.className = 'pane';
  tint(pane, sessions.find((x) => x.key === key));
  pane.hidden = true;
  const head = document.createElement('header');
  head.className = 'pane-head';
  const hdot = document.createElement('span'); hdot.className = 'dot';
  const htitle = document.createElement('span'); htitle.className = 'pane-title';
  const hclose = document.createElement('button'); hclose.className = 'pane-close'; hclose.textContent = '×';
  hclose.title = 'Close this pane (the session keeps running)';
  hclose.addEventListener('click', (e) => { e.stopPropagation(); if (typeof peekKey !== 'undefined' && peekKey === key) closePeek(); else closePane(key); });
  const hctx = document.createElement('span'); hctx.className = 'ctx'; hctx.hidden = true;
  hctx.innerHTML = '<span class="ctx-bar"><span class="ctx-fill"></span></span><span class="ctx-pct"></span>';
  const hprompt = document.createElement('button'); hprompt.className = 'pane-btn'; hprompt.textContent = '⚡';
  hprompt.title = 'Saved prompts (inserted, not sent)';
  hprompt.addEventListener('click', (e) => { e.stopPropagation(); openPromptMenu(key, hprompt); });
  const hchanges = document.createElement('button'); hchanges.className = 'pane-btn text'; hchanges.textContent = 'Changes';
  hchanges.title = 'Code changes made by this session';
  hchanges.addEventListener('click', (e) => { e.stopPropagation(); openChanges(key); });
  const hcode = document.createElement('button'); hcode.className = 'pane-btn text'; hcode.textContent = 'Open code';
  hcode.title = 'Open this folder in your code editor';
  hcode.addEventListener('click', (e) => { e.stopPropagation(); deck.openEditor(key); });
  head.append(hdot, htitle, hctx, hchanges, hcode, hprompt, hclose);
  const el = document.createElement('div');
  el.className = 'term';
  pane.append(head, el);
  stageEl.appendChild(pane);
  pane.addEventListener('mousedown', () => { if (activeKey !== key) { activeKey = key; renderList(); layoutPanes(false); } });
  new ResizeObserver(() => { if (!pane.hidden) fit.fit(); }).observe(el);
  const term = new Terminal({
    fontFamily: '"Cascadia Mono", Consolas, "Ubuntu Mono", "DejaVu Sans Mono", Menlo, monospace',
    fontSize: 14,
    cursorBlink: true,
    scrollback: 10000,
    allowProposedApi: true,
    // The text of a link can say anything, so show where it really goes. (xterm only offers http and https.)
    linkHandler: { activate: (_e, url) => { if (window.confirm(`Open this link in your browser?\n\n${url}`)) deck.openLink(url); } },
    theme: { background: '#1e1e1e', foreground: '#d4d4d4', cursor: '#d4d4d4', selectionBackground: '#264f78' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(el);
  term.onData((d) => { if (d.includes('\r')) views.get(key).asked = true; deck.write(key, d); });
  term.onResize(({ cols, rows }) => deck.resize(key, cols, rows));
  term.onBell(() => { const v = views.get(key); if (v && isAway(key)) { if (!onScreen(key)) v.unseen = true; notifyFinished(key, 'needs your attention'); renderItem(key); } });
  // Ctrl+Shift+C / Ctrl+Shift+V copy & paste, like GNOME Terminal.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyC') { navigator.clipboard.writeText(term.getSelection()); return false; }
    // Chromium also treats Ctrl+Shift+V as "paste as plain text"; cancel that, or the text arrives twice.
    // term.paste (not a raw write) so multi-line text goes in as one bracketed paste and isn't sent line by line.
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') { e.preventDefault(); navigator.clipboard.readText().then((t) => { if (t) term.paste(t); }); return false; }
    if (handleNavKey(e)) return false;
    return true;
  });
  const v = { term, fit, pane, el, state: 'idle', unseen: false, lastOutput: 0, quietTimer: null, burst: 0, startedAt: 0 };
  views.set(key, v);
  return v;
}

async function ensureStarted(key) {
  const s = sessions.find((x) => x.key === key);
  if (!s) return;
  const v = viewFor(key);
  if (!s.exists) {
    v.term.reset();
    v.term.write(`\x1b[31mFolder not found:\x1b[0m ${s.folder}\r\n\r\nFix or remove this line with "Edit list", then press ↻.\r\n`);
    setState(key, 'missing');
    return;
  }
  if (v.state === 'idle' || v.state === 'exited') {
    fitEvenIfHidden(v);
    v.term.reset();
    Object.assign(v, { asked: false, settled: false, startedAt: Date.now() });
    const ok = await deck.start(key, v.term.cols, v.term.rows);
    setState(key, ok ? 'busy' : 'missing');
    if (ok) saveWorkspace();
  }
}

function fitEvenIfHidden(v) {
  if (!v.pane.hidden) { v.fit.fit(); return; }
  // Measure a hidden session at the size the focused pane has, so Claude draws at the right width.
  v.pane.hidden = false;
  v.pane.style.cssText = 'position:absolute; inset:0; visibility:hidden';
  v.fit.fit();
  v.pane.style.cssText = '';
  v.pane.hidden = true;
}

// Show `shown` on screen: which panes are visible, their order, and the grid shape.
function layoutPanes(refit = true) {
  stageEl.dataset.count = String(shown.length);
  stageEl.classList.toggle('split', shown.length > 1);
  for (const [k, v] of views) {
    if (typeof peekKey !== 'undefined' && k === peekKey) continue; // popped up over the board
    const i = shown.indexOf(k);
    v.pane.hidden = i < 0;
    v.pane.style.order = String(i);
    v.pane.classList.toggle('first', i === 0);
    v.pane.classList.toggle('focused', k === activeKey && shown.length > 1);
    const s = sessions.find((x) => x.key === k);
    if (s) {
      v.pane.querySelector('.pane-title').textContent = s.title.replace(/^[^:]{1,20}:\s*/, '') || s.title;
      v.pane.querySelector('.pane-head').title = `${s.title}\n${s.folder}`;
      v.pane.querySelector('.pane-head').className = `pane-head ${statusOf(s).cls}`;
    }
  }
  emptyEl.hidden = shown.length > 0;
  const cur = sessions.find((s) => s.key === activeKey);
  document.title = cur ? `${cur.title} — SessionLookout` : 'SessionLookout';
  if (refit) requestAnimationFrame(() => { for (const k of shown) views.get(k)?.fit.fit(); });
  saveWorkspace();
}

// Click: focus it if it's on screen, otherwise put it in the focused pane.
// beside = true (Ctrl+click / ⧉): add it as another pane.
async function select(key, beside = false) {
  if (!key) return;
  if (typeof setMode === 'function' && document.body.classList.contains('board-mode')) setMode('workspace');
  const target = sessions.find((x) => x.key === key);
  if (target && activeElsewhere(target)
      && !window.confirm(`"${target.title}" was active ${ago(target.mtimeMs)} ago and may still be open in another terminal.\n\nOpening it here too can mix up the conversation. Open it anyway?`)) return;
  if (!isShown(key)) {
    if (beside && shown.length > 0 && shown.length < MAX_PANES) {
      shown.push(key);
    } else { // single view, or already 4 panes: replace the focused one
      const i = shown.indexOf(activeKey);
      if (i >= 0) shown[i] = key; else shown = [key];
    }
  }
  activeKey = key;
  const v = viewFor(key);
  v.unseen = false;
  layoutPanes(false);
  await ensureStarted(key);
  layoutPanes();
  renderList();
  requestAnimationFrame(() => v.term.focus());
}

function closePane(key) {
  const i = shown.indexOf(key);
  if (i < 0) return;
  shown.splice(i, 1);
  if (activeKey === key) activeKey = shown[Math.min(i, shown.length - 1)] ?? null;
  layoutPanes();
  renderList();
  if (activeKey) views.get(activeKey)?.term.focus();
}

// ---- sidebar -------------------------------------------------------------

function statusOf(s) {
  if (!s.exists) return { cls: 'missing', label: 'Folder not found' };
  const v = views.get(s.key);
  if (!v || v.state === 'idle') return { cls: 'idle', label: s.missingSession ? 'Not started (session file not found — will fail to resume)' : 'Not started — click to resume' };
  if (v.state === 'missing') return { cls: 'missing', label: 'Could not start' };
  if (v.state === 'exited') return { cls: 'exited', label: 'Exited — click to restart' };
  if (v.state === 'busy') return { cls: 'busy', label: 'Working…' };
  if (v.unseen) return { cls: 'attention', label: 'Finished — waiting for you' };
  return { cls: 'ready', label: 'Running' };
}

function renderItem(key) {
  const li = listEl.querySelector(`[data-key="${CSS.escape(key)}"]`);
  const s = sessions.find((x) => x.key === key);
  if (!li || !s) return;
  const st = statusOf(s);
  const v = views.get(key);
  const canStop = !!(v && (v.state === 'busy' || v.state === 'ready'));
  li.className = `item ${st.cls}${key === activeKey ? ' active' : ''}${isShown(key) ? ' shown' : ''}${canStop ? ' can-stop' : ''}`;
  li.querySelector('.dot').title = st.label;
  li.title = `${s.title}\n${s.folder}${multiAccount() ? `\nAccount: ${accountText(s)}` : ''}\n${st.label}\nCtrl+click: open beside`;
  const pane = views.get(key)?.pane;
  if (pane && !pane.hidden) pane.querySelector('.pane-head').className = `pane-head ${st.cls}`;
  updateAttention();
  if (typeof boardUpdate === 'function') boardUpdate(key);
}

// ---- Claude accounts -------------------------------------------------------------
// Only shown when there's more than one; each session runs as its own account.
let accounts = []; // [{ dir, label, name, email, isDefault }]
const multiAccount = () => accounts.length > 1;
const accountOfS = (s) => accounts.find((a) => a.dir === s.account);
const accountText = (s) => { const a = accountOfS(s); return a ? `${a.name}${a.email ? ` (${a.email})` : ''}` : ''; };
function accountTag(s) {
  const a = accountOfS(s);
  if (!multiAccount() || !a) return null;
  const t = document.createElement('span');
  t.className = `acct${a.isDefault ? ' default' : ''}`;
  t.textContent = a.name;
  t.title = `Claude account: ${accountText(s)}\n${a.label}`;
  return t;
}

let ordered = [];          // sessions in sidebar order (what Ctrl+1…9 / Ctrl+Tab follow)
let recentDays = 7;

// Recently written by a Claude that isn't running here: probably open in another terminal.
const ELSEWHERE_MS = 3 * 60 * 1000;
const activeElsewhere = (s) => s.recent && Date.now() - s.mtimeMs < ELSEWHERE_MS && !views.has(s.key);

function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 2) return 'now';
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h` : `${Math.round(h / 24)} d`;
}

function makeItem(s, n) {
  const li = document.createElement('div');
  li.dataset.key = s.key;
  tint(li, s);
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  const dot = document.createElement('span'); dot.className = 'dot';
  const name = document.createElement('span'); name.className = 'name';
  name.textContent = s.recent ? s.title : (s.title.replace(/^[^:]{1,20}:\s*/, '') || s.title);
  const num = document.createElement('span'); num.className = 'num'; num.textContent = n <= 9 ? String(n) : '';
  const stop = document.createElement('button'); stop.className = 'stop'; stop.textContent = '■'; stop.title = 'Stop this session';
  stop.addEventListener('click', (e) => { e.stopPropagation(); deck.stop(s.key).then(() => setTimeout(saveWorkspace, 300)); });
  const beside = document.createElement('button'); beside.className = 'beside'; beside.textContent = '⧉';
  beside.title = 'Open beside (Ctrl+click)';
  beside.addEventListener('click', (e) => { e.stopPropagation(); select(s.key, true); });
  const parts = [dot, name];
  const tag = accountTag(s);
  if (tag && !s.recent) parts.push(tag);
  if (s.recent) {
    const meta = document.createElement('span'); meta.className = 'meta';
    meta.textContent = filterEl.value.trim() ? `${projectName(s.folder)} · ${ago(s.mtimeMs)}` : ago(s.mtimeMs);
    if (tag) meta.prepend(tag, ' · ');
    if (activeElsewhere(s)) {
      const warn = document.createElement('span'); warn.className = 'elsewhere'; warn.textContent = ' · active elsewhere?';
      meta.append(warn);
      li.title = 'This session changed in the last few minutes, so it may still be open in another terminal.';
    }
    const pin = document.createElement('button'); pin.className = 'pin';
    pin.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M6 2h4M7 2v4l-2.5 3h7L9 6V2M8 9v5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    pin.title = 'Pin to your list';
    pin.addEventListener('click', async (e) => { e.stopPropagation(); pin.disabled = true; await deck.pin(s.key); load(); });
    const textCol = document.createElement('span'); textCol.className = 'textcol';
    textCol.append(name, meta);
    parts.splice(1, 1, textCol);
    parts.push(num, pin, beside, stop);
  } else {
    parts.push(num, beside, stop);
  }
  li.append(...parts);
  li.addEventListener('click', (e) => { if (!li.classList.contains('renaming')) select(s.key, e.ctrlKey || e.metaKey); });
  li.addEventListener('contextmenu', (e) => { e.preventDefault(); itemMenu(s, li, { x: e.clientX, y: e.clientY }); });
  // Drag onto the session area to open it side by side.
  li.draggable = true;
  li.addEventListener('dragstart', (e) => {
    if (li.classList.contains('renaming')) { e.preventDefault(); return; }
    e.dataTransfer.setData('application/x-deck-session', s.key);
    e.dataTransfer.effectAllowed = 'move';
    document.body.classList.add('dragging-session');
  });
  li.addEventListener('dragend', () => { document.body.classList.remove('dragging-session'); clearDropMarks(); });
  li.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(s.key); } });
  return li;
}

// ---- sidebar: every session grouped by project ---------------------------------
// Pinned sessions first (in list order), then recent ones (newest first, a few
// shown, the rest behind "+N more"). The filter box searches everything.

const RECENT_PER_GROUP = 3;
const collapsed = new Set(JSON.parse(localStorage.getItem('collapsedGroups') || '[]'));
const expanded = new Set(); // groups showing all their recent sessions (this run only)
const filterEl = document.getElementById('filter');
const projectName = (folder) => (folder === '~' ? 'home' : folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop());

function sessionGroups() {
  const groups = new Map(); // dir -> { dir, folder, pinned: [], recent: [], latest, order }
  sessions.forEach((s, i) => {
    if (!groups.has(s.dir)) groups.set(s.dir, { dir: s.dir, folder: s.folder, pinned: [], recent: [], latest: 0, order: Infinity });
    const g = groups.get(s.dir);
    if (s.recent) g.recent.push(s); else { g.pinned.push(s); g.order = Math.min(g.order, i); }
    g.latest = Math.max(g.latest, s.mtimeMs || 0, views.get(s.key)?.lastOutput || 0);
  });
  for (const g of groups.values()) g.recent.sort((x, y) => (y.mtimeMs || 0) - (x.mtimeMs || 0));
  // Projects you pinned keep your order; the rest follow, most recently used first.
  return [...groups.values()].sort((x, y) => (x.order - y.order) || (y.latest - x.latest));
}

function groupHeading(g, { count, isCollapsed, searching }) {
  const h = document.createElement('div');
  h.className = `group${isCollapsed ? ' collapsed' : ''}`;
  h.title = `${g.folder}${searching ? '' : '\nClick to collapse or expand'}`;
  h.dataset.dir = g.dir;
  const chev = document.createElement('span'); chev.className = 'chev'; chev.textContent = isCollapsed ? '▸' : '▾';
  const label = document.createElement('span'); label.className = 'label'; label.textContent = projectName(g.folder);
  const git = document.createElement('span'); git.className = 'git';
  const n = document.createElement('span'); n.className = 'count'; n.textContent = isCollapsed ? String(count) : '';
  const add = document.createElement('button'); add.className = 'add'; add.textContent = '+';
  add.title = `New session in ${g.folder}`;
  add.addEventListener('click', (e) => { e.stopPropagation(); openNewDialog(g.dir); });
  h.append(chev, label, git, n, add);
  if (!searching) {
    h.addEventListener('click', () => {
      if (collapsed.has(g.dir)) collapsed.delete(g.dir); else collapsed.add(g.dir);
      localStorage.setItem('collapsedGroups', JSON.stringify([...collapsed]));
      renderList();
    });
  }
  paintGit(h);
  return h;
}

function matches(s, words) {
  const a = accountOfS(s);
  const hay = `${s.title} ${s.folder} ${projectName(s.folder)} ${a && multiAccount() ? a.name : ''}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

function renderList() {
  updateAttention();
  listEl.textContent = '';
  ordered = [];
  const words = filterEl.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const add = (s) => { ordered.push(s); listEl.appendChild(makeItem(s, ordered.length)); renderItem(s.key); };
  const isOpen = (s) => views.has(s.key) || isShown(s.key);
  let anyShown = false;
  for (const g of sessionGroups()) {
    const all = [...g.pinned, ...g.recent];
    const hits = searching ? all.filter((s) => matches(s, words)) : all;
    if (!hits.length) continue;
    anyShown = true;
    const isCollapsed = !searching && collapsed.has(g.dir);
    listEl.appendChild(groupHeading(g, { count: all.length, isCollapsed, searching }));
    if (searching) { hits.forEach(add); continue; }
    if (isCollapsed) { all.filter(isOpen).forEach(add); continue; }   // a collapsed project still shows what's open
    g.pinned.forEach(add);
    const limit = expanded.has(g.dir) ? Infinity : RECENT_PER_GROUP;
    const visible = g.recent.filter((s, i) => i < limit || isOpen(s));
    visible.forEach(add);
    const hidden = g.recent.length - visible.length;
    if (hidden > 0 || expanded.has(g.dir) && g.recent.length > RECENT_PER_GROUP) {
      const more = document.createElement('button');
      more.className = 'more';
      more.textContent = hidden > 0 ? `+${hidden} more` : 'Show fewer';
      more.addEventListener('click', () => { if (hidden > 0) expanded.add(g.dir); else expanded.delete(g.dir); renderList(); });
      listEl.appendChild(more);
    }
  }
  if (!anyShown) {
    const p = document.createElement('p');
    p.className = 'none';
    p.textContent = searching ? 'No sessions match.' : 'No sessions yet. Click + to start one.';
    listEl.appendChild(p);
  }
}

filterEl.addEventListener('input', () => { renderList(); filterEl.parentElement.classList.toggle('has-text', !!filterEl.value); });
filterEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { filterEl.value = ''; filterEl.dispatchEvent(new Event('input')); views.get(activeKey)?.term.focus(); e.preventDefault(); }
  if (e.key === 'Enter' && ordered[0]) { e.preventDefault(); select(ordered[0].key, e.ctrlKey || e.shiftKey); }
  if (e.key === 'ArrowDown') { e.preventDefault(); listEl.querySelector('.item')?.focus(); }
});
document.getElementById('filter-clear').addEventListener('click', () => { filterEl.value = ''; filterEl.dispatchEvent(new Event('input')); filterEl.focus(); });

// ---- keyboard ----------------------------------------------------------------

// ---- resizable sidebar (drag its right edge; double-click resets) ---------------

const SIDE_MIN = 180, SIDE_MAX = 520, SIDE_DEFAULT = 240;
function setSideWidth(w, save = true) {
  w = Math.round(Math.max(SIDE_MIN, Math.min(SIDE_MAX, w, innerWidth - 300)));
  document.body.style.setProperty('--side-w', `${w}px`);
  if (save) localStorage.setItem('sideWidth', String(w));
}
setSideWidth(Number(localStorage.getItem('sideWidth')) || SIDE_DEFAULT, false);
{
  const handle = document.getElementById('side-resize');
  let fitTimer = null;
  const refit = () => { clearTimeout(fitTimer); fitTimer = setTimeout(() => { for (const k of shown) views.get(k)?.fit.fit(); }, 60); };
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    document.body.classList.add('resizing');
    const move = (ev) => { setSideWidth(ev.clientX); refit(); };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
      refit();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  handle.addEventListener('dblclick', () => { setSideWidth(SIDE_DEFAULT); refit(); });
}

// Alt+1…9: insert saved prompt N into the focused session.
window.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !/^Digit[1-9]$/.test(e.code) || !focusedKey()) return;
  if (document.querySelector('dialog[open]')) return;
  const p = prompts[Number(e.code.slice(5)) - 1];
  if (!p) return;
  e.preventDefault(); e.stopPropagation();
  insertPrompt(focusedKey(), p.text);
}, true);
loadPrompts();
document.getElementById('restore').addEventListener('click', restoreWorkspace);

function handleNavKey(e) {
  if (e.type !== 'keydown' || !e.ctrlKey || e.altKey) return false;
  // The focused terminal and the window both see a key; act on it only once.
  if (navHandled.has(e)) return true;
  const done = handleNavKeyOnce(e);
  if (done) navHandled.add(e);
  return done;
}
const navHandled = new WeakSet();
function handleNavKeyOnce(e) {
  if (e.shiftKey && e.code === 'KeyN') { openNewDialog(); return true; }
  if (!e.shiftKey && e.code === 'KeyQ') { deck.quit(); return true; }
  if (e.shiftKey && e.code === 'KeyK') { openSwitcher(); return true; }
  if (e.shiftKey && e.code === 'KeyB') { toggleMode(); return true; }
  if (e.shiftKey && e.code === 'KeyF') { filterEl.focus(); filterEl.select(); return true; }
  if (e.shiftKey && e.code === 'KeyG' && activeKey) { openChanges(activeKey); return true; }
  if (e.shiftKey && e.code === 'KeyE' && activeKey) { deck.openEditor(activeKey); return true; }
  if (e.shiftKey && e.code === 'KeyW') { if (shown.length > 1) closePane(activeKey); return true; }
  if (e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
    const s = ordered[Number(e.code.slice(5)) - 1];
    if (s) select(s.key, true);
    return true;
  }
  if (!e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
    const s = ordered[Number(e.code.slice(5)) - 1];
    if (s) select(s.key);
    return true;
  }
  if (e.code === 'Tab') {
    if (!ordered.length) return true;
    const i = Math.max(0, ordered.findIndex((s) => s.key === activeKey));
    const next = (i + (e.shiftKey ? -1 : 1) + ordered.length) % ordered.length;
    select(ordered[next].key);
    return true;
  }
  if (!e.shiftKey && e.code === 'KeyR' && document.activeElement?.closest('#sidebar')) { load(); return true; }
  return false;
}
window.addEventListener('keydown', (e) => { if (handleNavKey(e)) e.preventDefault(); });

// ---- continued in another terminal -------------------------------------------------
// Main tells us when a running session's conversation grew from somewhere else.

function staleBar(key) {
  const v = views.get(key);
  if (!v || v.pane.querySelector('.stale-bar')) return;
  const bar = document.createElement('div');
  bar.className = 'stale-bar';
  bar.innerHTML = '<span class="stale-text"><b>This conversation continued in another terminal.</b> What you see here is out of date — typing here would mix the two.</span>';
  const reload = document.createElement('button'); reload.className = 'primary'; reload.textContent = 'Reload latest';
  reload.title = 'Restart this session here from the latest saved conversation';
  reload.addEventListener('click', (e) => { e.stopPropagation(); reloadSession(key); });
  const dismiss = document.createElement('button'); dismiss.textContent = 'Keep this one';
  dismiss.title = 'Hide this warning';
  dismiss.addEventListener('click', (e) => { e.stopPropagation(); bar.remove(); });
  bar.append(reload, dismiss);
  v.pane.querySelector('.pane-head').after(bar);
  v.pane.classList.add('stale');
  renderItem(key);
}
async function reloadSession(key) {
  const v = views.get(key);
  if (!v) return;
  v.pane.querySelector('.stale-bar')?.remove();
  v.pane.classList.remove('stale');
  await deck.stop(key);
  for (let i = 0; i < 30 && v.state !== 'exited'; i++) await new Promise((r) => setTimeout(r, 100));
  v.state = 'exited';
  await ensureStarted(key);
  if (activeKey === key) v.term.focus();
}
deck.onExternal(({ key }) => {
  staleBar(key);
  const s = sessions.find((x) => x.key === key);
  if (s && !onScreen(key)) notifyFinished(key, 'continued in another terminal — reload it before typing here');
});

// ---- notifications + attention count --------------------------------------------

// "Away" from a session: it isn't on screen, or the whole window isn't in front.
const isAway = (key) => !onScreen(key) || !document.hasFocus();

function notifyFinished(key, what) {
  const s = sessions.find((x) => x.key === key);
  if (!s) return;
  const where = s.folder === '~' ? 'home' : s.folder.split(/[\\/]/).pop();
  deck.notify(key, s.title.replace(/^[^:]{1,20}:\s*/, '') || s.title, `${where} · ${what}`);
}

let lastAttention = -1;
function updateAttention() {
  const n = [...views.values()].filter((v) => v.unseen).length;
  if (n !== lastAttention) { lastAttention = n; deck.attention(n); }
}
deck.onFocusSession(({ key }) => { if (sessions.some((s) => s.key === key)) select(key); });
window.addEventListener('focus', () => {
  // Coming back to the window counts as seeing what's on screen.
  seenOnScreen();
  renderList();
});
function seenOnScreen() { for (const [k, v] of views) if (onScreen(k)) v.unseen = false; }

// ---- restore last workspace ----------------------------------------------------
// Remembers which sessions were running and the pane layout; offered on launch.

const WS_KEY = 'workspace';
let restoring = false;
function saveWorkspace() {
  if (restoring) return;
  const open = [...views.entries()].filter(([, v]) => v.state === 'busy' || v.state === 'ready').map(([k]) => k);
  if (!open.length && !shown.length) return; // don't overwrite yesterday's with an empty start
  localStorage.setItem(WS_KEY, JSON.stringify({ open, shown, active: activeKey, at: Date.now() }));
}
function savedWorkspace() {
  try { return JSON.parse(localStorage.getItem(WS_KEY) || 'null'); } catch { return null; }
}
function offerRestore() {
  const btn = document.getElementById('restore');
  const ws = savedWorkspace();
  const known = ws ? ws.open.filter((k) => sessions.some((s) => s.key === k && s.exists)) : [];
  const running = [...views.values()].some((v) => v.state === 'busy' || v.state === 'ready');
  btn.hidden = !known.length || running;
  if (!btn.hidden) {
    btn.textContent = `Restore last workspace · ${known.length} session${known.length === 1 ? '' : 's'}`;
    btn.title = known.map((k) => sessions.find((s) => s.key === k).title).join('\n');
  }
}
async function restoreWorkspace() {
  const ws = savedWorkspace();
  if (!ws) return;
  restoring = true;
  document.getElementById('restore').hidden = true;
  const known = ws.open.filter((k) => sessions.some((s) => s.key === k && s.exists));
  shown = (ws.shown || []).filter((k) => known.includes(k)).slice(0, MAX_PANES);
  activeKey = known.includes(ws.active) ? ws.active : shown[0] || known[0] || null;
  if (!shown.length && activeKey) shown = [activeKey];
  for (const k of shown) viewFor(k);
  layoutPanes(false);
  for (const k of known) {
    await ensureStarted(k);
    await new Promise((r) => setTimeout(r, 500)); // stagger the Claudes
  }
  restoring = false;
  layoutPanes();
  renderList();
  views.get(activeKey)?.term.focus();
}

// ---- git status on folder headings ---------------------------------------------

const gitInfo = new Map(); // dir -> { branch, changes, ahead, behind } | null
function paintGit(h) {
  const g = gitInfo.get(h.dataset.dir);
  const el = h.querySelector('.git');
  if (!el) return;
  if (!g) { el.textContent = ''; el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = '';
  const br = document.createElement('span'); br.className = 'branch'; br.textContent = g.branch;
  el.append(br);
  el.title = `git branch: ${g.branch}`;
}
async function refreshGit() {
  const dirs = [...new Set(sessions.filter((s) => s.exists).map((s) => s.dir))].slice(0, 40);
  if (!dirs.length) return;
  const res = await deck.gitStatus(dirs);
  for (const d of dirs) gitInfo.set(d, res[d] || null);
  listEl.querySelectorAll('.group[data-dir]').forEach(paintGit);
}
setInterval(() => { if (document.hasFocus()) refreshGit(); }, 30000);

// ---- context meter on each pane -------------------------------------------------

async function refreshUsage(keys) {
  keys = keys.filter((k) => views.has(k));
  if (!keys.length) return;
  const res = await deck.usage(keys);
  for (const k of keys) {
    const u = res[k];
    const el = views.get(k).pane.querySelector('.ctx');
    if (!u) { el.hidden = true; continue; }
    const pct = Math.min(100, Math.round((u.used / u.limit) * 100));
    el.hidden = false;
    el.className = `ctx${pct >= 90 ? ' full' : pct >= 70 ? ' high' : ''}`;
    el.querySelector('.ctx-fill').style.width = `${pct}%`;
    el.querySelector('.ctx-pct').textContent = `${pct}%`;
    el.title = `Context: ${Math.round(u.used / 1000)}k of ${u.limit / 1000}k tokens (${pct}%)`
      + (pct >= 70 ? '\nConsider /compact soon, or start a fresh session for a new task.' : '');
  }
}
setInterval(() => refreshUsage(shown), 20000);

// ---- quick switcher (Ctrl+Shift+K) ----------------------------------------------

const swDlg = document.getElementById('switcher');
const swInput = document.getElementById('sw-input');
const swList = document.getElementById('sw-list');
let swHits = [];
let swSel = 0;

function fuzzyScore(q, text) {
  // Every query word must appear; earlier and word-start matches rank higher.
  let score = 0;
  for (const w of q.toLowerCase().split(/\s+/).filter(Boolean)) {
    const i = text.indexOf(w);
    if (i < 0) return -1;
    score += 100 - Math.min(i, 90) + (i === 0 || /[\s:/\\·-]/.test(text[i - 1]) ? 30 : 0);
  }
  return score;
}
function renderSwitcher() {
  const q = swInput.value.trim();
  const pool = sessions.filter((s) => s.exists);
  swHits = q
    ? pool.map((s) => ({ s, sc: fuzzyScore(q, `${s.title} ${s.folder}`.toLowerCase()) })).filter((x) => x.sc >= 0)
      .sort((a, b) => b.sc - a.sc).map((x) => x.s)
    : [...pool].sort((a, b) => (views.get(b.key)?.lastOutput || b.mtimeMs || 0) - (views.get(a.key)?.lastOutput || a.mtimeMs || 0));
  swHits = swHits.slice(0, 12);
  swSel = Math.min(swSel, Math.max(0, swHits.length - 1));
  swList.textContent = '';
  swHits.forEach((s, i) => {
    const li = document.createElement('li');
    li.className = `sw-item ${statusOf(s).cls}${i === swSel ? ' sel' : ''}`;
    tint(li, s);
    li.innerHTML = '<span class="dot"></span><span class="sw-title"></span><span class="sw-meta"></span>';
    li.querySelector('.sw-title').textContent = s.title;
    li.querySelector('.sw-meta').textContent = `${s.folder === '~' ? 'home' : s.folder.split(/[\\/]/).pop()}${s.recent ? ' · recent' : ''}`;
    li.addEventListener('mousedown', (e) => { e.preventDefault(); pickSwitcher(i, e.ctrlKey || e.shiftKey); });
    swList.appendChild(li);
  });
  if (!swHits.length) swList.innerHTML = '<li class="sw-none">No matching session</li>';
}
function openSwitcher() {
  if (swDlg.open) return;
  swInput.value = '';
  swSel = 0;
  renderSwitcher();
  swDlg.showModal();
  swInput.focus();
}
function pickSwitcher(i, beside) {
  const s = swHits[i];
  swDlg.close();
  if (s) select(s.key, beside);
}
swInput.addEventListener('input', () => { swSel = 0; renderSwitcher(); });
swInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { swSel = Math.min(swSel + 1, swHits.length - 1); renderSwitcher(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { swSel = Math.max(swSel - 1, 0); renderSwitcher(); e.preventDefault(); }
  else if (e.key === 'Enter') { pickSwitcher(swSel, e.shiftKey || e.ctrlKey); e.preventDefault(); }
});
swDlg.addEventListener('close', () => { if (activeKey) views.get(activeKey)?.term.focus(); });
document.getElementById('find').addEventListener('click', openSwitcher);

// ---- popup menu (saved prompts, settings) -----------------------------------------

const menuEl = document.getElementById('menu');
function openMenu(anchor, items) {
  menuEl.textContent = '';
  for (const it of items) {
    if (it === '-') { menuEl.appendChild(document.createElement('hr')); continue; }
    const b = document.createElement('button');
    b.className = `menu-item${it.check !== undefined ? ' check' : ''}${it.check ? ' on' : ''}${it.danger ? ' danger' : ''}`;
    b.textContent = it.label;
    if (it.hint) { const h = document.createElement('span'); h.className = 'hint'; h.textContent = it.hint; b.appendChild(h); }
    if (it.title) b.title = it.title;
    b.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); it.run(); });
    menuEl.appendChild(b);
  }
  menuEl.hidden = false;
  const w = menuEl.offsetWidth; const h = menuEl.offsetHeight;
  const atPoint = anchor.x !== undefined && !anchor.getBoundingClientRect;
  const r = atPoint ? { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y } : anchor.getBoundingClientRect();
  menuEl.style.left = `${Math.max(6, Math.min(atPoint ? r.left : r.right - w, innerWidth - w - 6))}px`;
  menuEl.style.top = `${r.bottom + h + 6 > innerHeight ? Math.max(6, r.top - h - 4) : r.bottom + 4}px`;
  menuEl.querySelector('button')?.focus();
}
function closeMenu() { menuEl.hidden = true; }
document.addEventListener('mousedown', (e) => { if (!menuEl.hidden && !menuEl.contains(e.target)) closeMenu(); });
menuEl.addEventListener('keydown', (e) => {
  const btns = [...menuEl.querySelectorAll('button')];
  const i = btns.indexOf(document.activeElement);
  if (e.key === 'Escape') { closeMenu(); e.preventDefault(); }
  if (e.key === 'ArrowDown') { btns[(i + 1) % btns.length]?.focus(); e.preventDefault(); }
  if (e.key === 'ArrowUp') { btns[(i - 1 + btns.length) % btns.length]?.focus(); e.preventDefault(); }
});

// ---- changes made by a session ------------------------------------------------------

const chDlg = document.getElementById('changes-dialog');
const chList = document.getElementById('ch-files');
const chDiff = document.getElementById('ch-diff');
let chKey = null;
let chSel = null;

function diffHtml(text) {
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = text.replace(/\n+$/, '').split('\n');
  const out = [];
  let newLine = 0;
  for (const l of lines) {
    if (/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity|rename )/.test(l)) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
    if (h) { newLine = Number(h[1]); out.push(`<div class="d-hunk" data-line="${newLine}">${esc(l)}</div>`); continue; }
    if (l.startsWith('+')) { out.push(`<div class="d-add" data-line="${newLine}"><span class="ln">${newLine}</span>${esc(l)}</div>`); newLine++; }
    else if (l.startsWith('-')) out.push(`<div class="d-del"><span class="ln"></span>${esc(l)}</div>`);
    else if (l.startsWith('\\')) out.push(`<div class="d-meta">${esc(l)}</div>`);
    else if (l.length || newLine) { out.push(`<div class="d-ctx" data-line="${newLine}"><span class="ln">${newLine}</span>${esc(l)}</div>`); newLine++; }
  }
  return out.join('');
}

async function showDiff(f) {
  chSel = f;
  chList.querySelectorAll('.ch-file').forEach((li) => li.classList.toggle('sel', li.dataset.file === f.file));
  document.getElementById('ch-path').textContent = f.rel;
  document.getElementById('ch-path').title = f.file;
  chDiff.innerHTML = '<p class="ch-note">Loading…</p>';
  const res = await deck.diff(f.file);
  if (chSel !== f) return;
  if (!res.text || !res.text.trim()) {
    chDiff.innerHTML = `<p class="ch-note">${f.status === 'no uncommitted changes' ? 'No uncommitted changes — already committed, or changed back.' : f.status === 'deleted' ? 'This file was deleted.' : 'No differences to show.'}</p>`;
    return;
  }
  chDiff.innerHTML = res.whole
    ? `<p class="ch-note">Not in a git repo — showing the whole file.</p><pre class="d-whole"></pre>`
    : diffHtml(res.text) + (res.truncated ? '<p class="ch-note">Diff cut short — open the file to see the rest.</p>' : '');
  if (res.whole) chDiff.querySelector('pre').textContent = res.text;
  chDiff.scrollTop = 0;
}

async function openChanges(key) {
  chKey = key;
  const s = sessions.find((x) => x.key === key);
  document.getElementById('ch-title').textContent = `Changes — ${s ? s.title : ''}`;
  chList.innerHTML = '<li class="ch-note">Loading…</li>';
  chDiff.textContent = '';
  document.getElementById('ch-path').textContent = '';
  if (!chDlg.open) { chDlg.showModal(); chList.focus(); }
  const res = await deck.changes(key);
  if (chKey !== key) return;
  document.getElementById('ch-sub').textContent = res.repo ? `${res.repo}${res.branch ? ` · ${res.branch}` : ''}` : (s ? s.folder : '');
  const ed = res.editor || 'file manager';
  document.getElementById('ch-open-folder').textContent = `Open folder in ${ed}`;
  document.getElementById('ch-open-file').textContent = `Open file in ${ed}`;
  chList.textContent = '';
  const mine = (res.files || []).filter((f) => f.bySession);
  const other = (res.files || []).filter((f) => !f.bySession);
  const section = (label, hint, items) => {
    const h = document.createElement('li'); h.className = 'ch-head'; h.textContent = `${label} · ${items.length}`; h.title = hint;
    chList.appendChild(h);
    for (const f of items) {
      const li = document.createElement('li');
      li.className = `ch-file st-${f.status.replace(/\s+/g, '-')}`;
      li.dataset.file = f.file;
      const name = f.rel.split(/[\\/]/).pop();
      const dir = f.rel.slice(0, f.rel.length - name.length);
      li.innerHTML = '<span class="ch-name"></span><span class="ch-dir"></span><span class="ch-st"></span>';
      li.querySelector('.ch-name').textContent = name;
      li.querySelector('.ch-dir').textContent = dir;
      li.querySelector('.ch-st').textContent = f.status === 'no uncommitted changes' ? 'committed' : f.status;
      li.title = `${f.file}\n${f.status}${f.edits ? ` · edited ${f.edits}× by this session` : ''}`;
      li.addEventListener('click', () => showDiff(f));
      li.addEventListener('dblclick', () => deck.openEditor(key, f.file));
      chList.appendChild(li);
    }
  };
  if (mine.length) section('Edited by this session', "Files this session changed with Claude's edit tools", mine);
  if (other.length) section(mine.length ? 'Other uncommitted changes' : 'Uncommitted changes in this repo',
    "Changed in this repo but not through this session's edit tools — maybe by its shell commands, by another session, or by you", other);
  if (!mine.length && !other.length) {
    chList.innerHTML = `<li class="ch-note">${res.repo ? "No changes: this session hasn't edited files, and the repo has nothing uncommitted." : "This session hasn't edited any files."}</li>`;
    return;
  }
  const first = mine.find((f) => f.status !== 'no uncommitted changes') || other[0] || mine[0];
  showDiff(first);
}

document.getElementById('ch-open-folder').addEventListener('click', () => deck.openEditor(chKey));
document.getElementById('ch-open-file').addEventListener('click', () => {
  if (!chSel) return;
  const firstChange = chDiff.querySelector('.d-add, .d-hunk');
  deck.openEditor(chKey, chSel.file, firstChange ? Number(firstChange.dataset.line) || undefined : undefined);
});
document.getElementById('ch-refresh').addEventListener('click', () => chKey && openChanges(chKey));
chDiff.addEventListener('dblclick', (e) => {
  const row = e.target.closest('[data-line]');
  if (row && chSel) deck.openEditor(chKey, chSel.file, Number(row.dataset.line) || undefined);
});
chList.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...chList.querySelectorAll('.ch-file')];
  const i = items.findIndex((li) => li.classList.contains('sel'));
  const next = items[Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
  next?.click(); next?.scrollIntoView({ block: 'nearest' }); e.preventDefault();
});
chDlg.addEventListener('close', () => { chKey = null; if (activeKey) views.get(activeKey)?.term.focus(); });

// ---- drag a session onto the session area -------------------------------------------
// Drop on a pane's left/right half: open it on that side. Drop on the empty area: open it.

let dropTarget = null; // { key, side } or { empty: true }
function clearDropMarks() {
  stageEl.querySelectorAll('.pane.drop-left, .pane.drop-right').forEach((p) => p.classList.remove('drop-left', 'drop-right'));
  stageEl.classList.remove('drop-empty', 'drop-full');
  dropTarget = null;
}
function dropTargetAt(e) {
  const pane = e.target.closest && e.target.closest('.pane');
  if (!pane || pane.hidden) return shown.length ? null : { empty: true };
  const key = [...views.entries()].find(([, v]) => v.pane === pane)?.[0];
  const r = pane.getBoundingClientRect();
  return { key, side: e.clientX < r.left + r.width / 2 ? 'left' : 'right' };
}
stageEl.addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes('application/x-deck-session')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const t = dropTargetAt(e);
  if (JSON.stringify(t) === JSON.stringify(dropTarget)) return;
  clearDropMarks();
  dropTarget = t;
  if (!t) return;
  if (t.empty) { stageEl.classList.add('drop-empty'); return; }
  views.get(t.key)?.pane.classList.add(`drop-${t.side}`);
  stageEl.classList.toggle('drop-full', shown.length >= MAX_PANES);
});
stageEl.addEventListener('dragleave', (e) => { if (!stageEl.contains(e.relatedTarget)) clearDropMarks(); });
stageEl.addEventListener('drop', async (e) => {
  const key = e.dataTransfer.getData('application/x-deck-session');
  const t = dropTarget || dropTargetAt(e);
  clearDropMarks();
  document.body.classList.remove('dragging-session');
  if (!key || !t) return;
  e.preventDefault();
  if (t.empty || !shown.length) { select(key); return; }
  if (t.key === key) return;
  const target = sessions.find((x) => x.key === key);
  if (target && activeElsewhere(target) && !isShown(key)
      && !window.confirm(`"${target.title}" was active ${ago(target.mtimeMs)} ago and may still be open in another terminal.\n\nOpening it here too can mix up the conversation. Open it anyway?`)) return;
  const from = shown.indexOf(key);
  if (from >= 0) shown.splice(from, 1);               // dragging a visible session moves it
  let at = shown.indexOf(t.key);
  if (at < 0) at = shown.length;
  if (from < 0 && shown.length >= MAX_PANES) shown.splice(at, 1, key);   // full: replace the pane it was dropped on
  else shown.splice(t.side === 'right' ? at + 1 : at, 0, key);
  activeKey = key;
  const v = viewFor(key);
  v.unseen = false;
  layoutPanes(false);
  await ensureStarted(key);
  layoutPanes();
  renderList();
  requestAnimationFrame(() => v.term.focus());
});

// ---- right-click on a session: rename, remove, … ------------------------------------

async function saveList(entries) {
  const res = await deck.saveList(entries);
  if (res?.error) window.alert(res.error);
  return res;
}
function pinnedEntries() {
  return sessions.filter((s) => !s.recent).map((s) => ({ title: s.title, folder: s.folder, sid: s.sid, account: s.accountField }));
}
async function renameSession(s, li) {
  const name = li.querySelector('.name');
  if (!name || li.classList.contains('renaming')) return;
  li.classList.add('renaming');
  li.draggable = false;
  const input = document.createElement('input');
  input.className = 'rename';
  input.value = s.title;
  input.maxLength = 80;
  name.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const title = input.value.replace(/[|\n\r]/g, ' ').replace(/\s+/g, ' ').trim();
    if (save && title && title !== s.title) {
      if (s.recent) {
        await deck.pin(s.key);                       // renaming a recent session pins it under the new name
        const res = await deck.list();
        const entries = res.sessions.filter((x) => !x.recent).map((x) => ({ title: x.sid === s.sid ? title : x.title, folder: x.folder, sid: x.sid, account: x.accountField }));
        await saveList(entries);
      } else {
        await saveList(pinnedEntries().map((e) => (e.sid === s.sid && e.folder === s.folder ? { ...e, title } : e)));
      }
    }
    await load();
    views.get(activeKey)?.term.focus();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}
async function removeSession(s) {
  const v = views.get(s.key);
  const running = v && (v.state === 'busy' || v.state === 'ready');
  if (running && !window.confirm(`"${s.title}" is running. Stop it and remove it from the sidebar?\n\nThe conversation itself is kept: it comes back if you use it again, e.g. claude --resume.`)) return;
  if (running) await deck.stop(s.key);
  closePane(s.key);
  if (!s.recent) await saveList(pinnedEntries().filter((e) => !(e.sid === s.sid && e.folder === s.folder)));
  await deck.hide(s.sid);
  await load();
  saveWorkspace();
}
function itemMenu(s, li, at) {
  const v = views.get(s.key);
  const running = v && (v.state === 'busy' || v.state === 'ready');
  const items = [
    { label: 'Open beside', hint: 'Ctrl+click', run: () => select(s.key, true) },
    { label: 'Rename', hint: 'F2', run: () => renameSession(s, li) },
  ];
  if (s.recent) items.push({ label: 'Pin to list', run: async () => { await deck.pin(s.key); load(); } });
  items.push('-',
    { label: 'Changes', run: () => openChanges(s.key) },
    { label: 'Open code', run: () => deck.openEditor(s.key) });
  if (running) items.push('-', { label: 'Stop session', run: () => deck.stop(s.key).then(() => setTimeout(saveWorkspace, 300)) });
  items.push('-', { label: 'Remove from list', hint: 'Del', danger: true, title: 'Hides it from the sidebar. The conversation is kept and comes back if it is used again.', run: () => removeSession(s) });
  openMenu(at, items);
}
listEl.addEventListener('keydown', (e) => {
  const li = e.target.closest && e.target.closest('.item');
  if (!li || e.target.tagName === 'INPUT') return;
  const s = sessions.find((x) => x.key === li.dataset.key);
  if (!s) return;
  if (e.key === 'F2') { e.preventDefault(); renameSession(s, li); }
  if (e.key === 'Delete') { e.preventDefault(); removeSession(s); }
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const r = li.getBoundingClientRect(); itemMenu(s, li, { x: r.left + 24, y: r.bottom }); }
});

// ---- saved prompts ---------------------------------------------------------------
// Inserted into the session's prompt (as a paste), never sent: you press Enter.

let prompts = [];
async function loadPrompts() { prompts = await deck.getPrompts(); }
async function insertPrompt(key, text) {
  if (focusedKey() !== key || !onScreen(key)) await select(key);
  const v = views.get(key);
  if (!v || (v.state !== 'busy' && v.state !== 'ready')) return;
  v.term.paste(text);
  v.term.focus();
}
async function openPromptMenu(key, anchor) {
  await loadPrompts();
  const items = prompts.map((p, i) => ({ label: p.name, hint: i < 9 ? `Alt+${i + 1}` : '', title: p.text, run: () => insertPrompt(key, p.text) }));
  if (items.length) items.push('-');
  items.push({ label: 'Edit prompts…', run: openPromptsDialog });
  openMenu(anchor, items);
}

const prDlg = document.getElementById('prompts-dialog');
const prRows = document.getElementById('prompt-rows');
function promptRow(p = { name: '', text: '' }) {
  const li = document.createElement('li');
  li.className = 'prow';
  li.innerHTML = '<input class="p-name" maxlength="60" placeholder="Name"><textarea class="p-text" rows="2" placeholder="Text to insert"></textarea><button type="button" class="icon p-del" title="Delete">×</button>';
  li.querySelector('.p-name').value = p.name;
  li.querySelector('.p-text').value = p.text;
  li.querySelector('.p-del').addEventListener('click', () => li.remove());
  return li;
}
async function openPromptsDialog() {
  await loadPrompts();
  prRows.textContent = '';
  prompts.forEach((p) => prRows.appendChild(promptRow(p)));
  prDlg.showModal();
  prRows.querySelector('input')?.focus();
}
document.getElementById('prompt-add').addEventListener('click', () => {
  const r = promptRow(); prRows.appendChild(r); r.querySelector('input').focus();
});
document.getElementById('prompts-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'save') return;
  prompts = await deck.savePrompts([...prRows.querySelectorAll('.prow')].map((li) => ({
    name: li.querySelector('.p-name').value, text: li.querySelector('.p-text').value,
  })));
});
prDlg.addEventListener('close', () => { if (activeKey) views.get(activeKey)?.term.focus(); });

// ---- settings menu ---------------------------------------------------------------

document.getElementById('settings').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const st = await deck.getSettings();
  const toggle = (k) => async () => { await deck.setSettings({ [k]: !st[k] }); };
  openMenu(btn, [
    { label: 'Notifications', check: st.notifications, title: 'A system notification when a session finishes while you are looking elsewhere', run: toggle('notifications') },
    { label: 'Keep running when closed', check: st.closeToTray, title: 'Closing the window hides it; sessions keep running. Quit with Ctrl+Q.', run: toggle('closeToTray') },
    { label: 'Start at login', check: st.startAtLogin, title: 'Starts hidden; open it with the hotkey or the tray icon', run: toggle('startAtLogin') },
    { label: 'Tell me about new versions', check: st.updateCheck, title: 'Asks GitHub once a day and when the app starts. Nothing is installed by itself.', run: async () => { await toggle('updateCheck')(); checkUpdate(); } },
    '-',
    { label: 'Saved prompts…', run: openPromptsDialog },
    { label: 'Show the tour', title: 'A quick walk through what SessionLookout can do', run: () => showTour() },
    { label: `Show/hide from anywhere`, hint: st.hotkeyLabel, run: () => {} },
    '-',
    { label: 'Quit SessionLookout', hint: 'Ctrl+Q', run: () => deck.quit() },
  ]);
});

// ---- new version notice ---------------------------------------------------------

let newVersion = '';
async function checkUpdate() {
  newVersion = await deck.checkUpdate();
  document.getElementById('update').hidden = !newVersion || localStorage.getItem('skipVersion') === newVersion;
  document.getElementById('update-text').textContent = `Version ${newVersion} is available`;
}
document.getElementById('update-get').addEventListener('click', () => deck.openUpdate());
document.getElementById('update-close').addEventListener('click', () => {
  localStorage.setItem('skipVersion', newVersion);
  document.getElementById('update').hidden = true;
});
checkUpdate();
setInterval(checkUpdate, 24 * 3600 * 1000);

// ---- pty events ----------------------------------------------------------------

deck.onData(({ key, data }) => {
  const v = viewFor(key);
  v.term.write(data, () => { if (typeof boardData === 'function') boardData(key); });
  v.lastOutput = Date.now();
  v.burst += data.length;
  if (v.state !== 'busy') setState(key, 'busy');
  clearTimeout(v.quietTimer);
  v.quietTimer = setTimeout(() => {
    // A real turn produces a few KB; ignore tiny redraws and the history
    // replay right after a session is resumed.
    const meaningful = v.burst > 1500 && Date.now() - v.startedAt > 8000;
    v.burst = 0;
    // Drawing its screen after a start isn't Claude finishing something. That's over once it
    // has settled for a while, or as soon as you've sent it something.
    const starting = !v.asked && (!v.settled || Date.now() - v.startedAt < 8000);
    v.settled = true;
    if (!onScreen(key) && !starting) v.unseen = true;
    setState(key, 'ready');
    if (meaningful && isAway(key)) notifyFinished(key, 'finished — waiting for you');
    refreshUsage([key]);
  }, QUIET_MS);
});
deck.onExit(({ key }) => {
  const v = views.get(key);
  if (v) { clearTimeout(v.quietTimer); v.term.write('\r\n\x1b[2m[session ended — click it in the sidebar to start again]\x1b[0m\r\n'); }
  setState(key, 'exited');
});


// ---- buttons -------------------------------------------------------------------

// ---- edit list (in-app) -------------------------------------------------------

const listDlg = document.getElementById('list-dialog');
const rowsEl = document.getElementById('list-rows');
let draft = []; // [{ title, folder, sid, hue }]

function renderRows(focusIndex) {
  rowsEl.textContent = '';
  document.getElementById('list-empty').hidden = draft.length > 0;
  draft.forEach((e, i) => {
    const row = document.createElement('li');
    row.className = 'lrow';
    row.style.setProperty('--hue', e.hue ?? 250);
    const text = document.createElement('div'); text.className = 'ltext';
    const input = document.createElement('input');
    input.value = e.title; input.maxLength = 80; input.setAttribute('aria-label', 'Title');
    input.addEventListener('input', () => { e.title = input.value; });
    const where = document.createElement('span'); where.className = 'lfolder';
    where.textContent = e.acct ? `${e.folder} · ${e.acct} account` : e.folder; where.title = where.textContent;
    text.append(input, where);
    const btn = (label, title, fn, disabled) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'lbtn'; b.textContent = label; b.title = title;
      b.disabled = !!disabled; b.addEventListener('click', fn); return b;
    };
    const move = (d) => () => { const j = i + d; [draft[i], draft[j]] = [draft[j], draft[i]]; renderRows(j); };
    row.append(text,
      btn('▲', 'Move up', move(-1), i === 0),
      btn('▼', 'Move down', move(1), i === draft.length - 1),
      btn('×', 'Unpin', () => { draft.splice(i, 1); renderRows(Math.min(i, draft.length - 1)); }));
    rowsEl.appendChild(row);
  });
  if (focusIndex != null && focusIndex >= 0) rowsEl.children[focusIndex]?.querySelector('input')?.focus();
}

document.getElementById('edit').addEventListener('click', () => {
  if (listDlg.open) return;
  draft = sessions.filter((s) => !s.recent).map((s) => ({ title: s.title, folder: s.folder, sid: s.sid, hue: s.hue, account: s.accountField, acct: multiAccount() ? accountOfS(s)?.name : '' }));
  renderRows();
  listDlg.showModal();
  rowsEl.querySelector('input')?.focus();
});
listDlg.addEventListener('close', () => { const v = views.get(activeKey); if (v) v.term.focus(); });
document.getElementById('list-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'save') return;
  e.preventDefault();
  if (draft.some((d) => !d.title.trim())) { rowsEl.querySelector('input:placeholder-shown, input')?.focus(); return; }
  const res = await saveList(draft.map(({ title, folder, sid, account }) => ({ title, folder, sid, account })));
  if (res?.error) return;
  listDlg.close();
  load();
});
document.getElementById('reload').addEventListener('click', () => load());
document.getElementById('start-all').addEventListener('click', async () => {
  for (const s of sessions) {
    if (!s.exists || s.recent) continue;
    await ensureStarted(s.key);
    await new Promise((r) => setTimeout(r, 600)); // stagger, so 8 Claudes don't start in the same instant
  }
  if (!activeKey && sessions[0]) select(sessions[0].key);
});

// ---- new session ------------------------------------------------------------

const dlg = document.getElementById('new-dialog');
const titleIn = document.getElementById('new-title');
const folderSel = document.getElementById('new-folder');
const errEl = document.getElementById('new-error');
const acctRow = document.getElementById('new-account-row');
const acctSel = document.getElementById('new-account');

function addFolderOption(dir, label, select) {
  let opt = [...folderSel.options].find((o) => o.value === dir);
  if (!opt) {
    opt = new Option(label || dir, dir);
    folderSel.add(opt, folderSel.options.length - 1); // before "Other folder…"
  }
  if (select) folderSel.value = dir;
}

function openNewDialog(presetDir) {
  if (dlg.open) return;
  folderSel.textContent = '';
  folderSel.add(new Option('Other folder…', '__browse'));
  const seen = new Set();
  for (const s of sessions) {
    if (!s.exists || seen.has(s.dir)) continue;
    seen.add(s.dir);
    addFolderOption(s.dir, s.folder);
  }
  const current = sessions.find((s) => s.key === activeKey);
  const preset = presetDir || current?.dir || sessions.find((s) => s.exists)?.dir;
  if (preset) folderSel.value = preset;
  acctRow.hidden = !multiAccount();
  acctSel.textContent = '';
  for (const a of accounts) acctSel.add(new Option(`${a.name}${a.email ? ` — ${a.email}` : ''}${a.isDefault ? '  (default)' : ''}`, a.dir));
  // Same account as the session you're in, else the default.
  acctSel.value = (current && current.account) || accounts.find((a) => a.isDefault)?.dir || '';
  titleIn.value = '';
  errEl.hidden = true;
  dlg.showModal();
  titleIn.focus();
}

async function browseFolder() {
  const prev = folderSel.value !== '__browse' ? folderSel.value : undefined;
  const dir = await deck.pickFolder(prev);
  if (dir) addFolderOption(dir, appInfo.home && dir.startsWith(appInfo.home) ? '~' + dir.slice(appInfo.home.length) : dir, true);
  else folderSel.value = prev || folderSel.options[0]?.value;
}

// Cancel buttons are type="button" so Enter submits the form's real action, not Cancel.
for (const b of document.querySelectorAll('dialog button.dlg-cancel')) b.addEventListener('click', () => b.closest('dialog').close('cancel'));
document.getElementById('new').addEventListener('click', () => openNewDialog());
document.getElementById('new-browse').addEventListener('click', browseFolder);
folderSel.addEventListener('change', () => { if (folderSel.value === '__browse') browseFolder(); });
dlg.addEventListener('close', () => {
  const v = views.get(activeKey);
  if (v) v.term.focus();
});
document.getElementById('new-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'create') return; // Cancel / Esc just close
  e.preventDefault();
  if (folderSel.value === '__browse' || !folderSel.value) { errEl.textContent = 'Pick a folder.'; errEl.hidden = false; return; }
  const res = await deck.create(titleIn.value, folderSel.value, multiAccount() ? acctSel.value : undefined);
  if (res.error) { errEl.textContent = res.error; errEl.hidden = false; return; }
  dlg.close();
  await load();
  select(res.key);
});

async function load() {
  const res = await deck.list();
  // Keep running sessions; drop views for entries removed from the list.
  const keys = new Set(res.sessions.map((s) => s.key));
  for (const [k, v] of views) {
    if (!keys.has(k) && v.state !== 'busy' && v.state !== 'ready') { v.term.dispose(); v.pane.remove(); views.delete(k); }
  }
  sessions = res.sessions;
  accounts = res.accounts || [];
  recentDays = res.recentDays || recentDays;
  assignColours(sessions);
  for (const s of sessions) { const v = views.get(s.key); if (v) tint(v.pane, s); }
  shown = shown.filter((k) => keys.has(k));
  offerRestore();
  refreshGit();
  refreshUsage([...views.keys()]);
  if (activeKey && !keys.has(activeKey)) activeKey = shown[0] ?? null;
  renderList();
  layoutPanes();
  if (typeof renderBoard === 'function') renderBoard();
}

load();

// Pick up sessions started elsewhere (e.g. in a normal terminal) when you come back to the window.
let lastFocusLoad = 0;
window.addEventListener('focus', () => { if (Date.now() - lastFocusLoad > 5000) { lastFocusLoad = Date.now(); load(); } });
