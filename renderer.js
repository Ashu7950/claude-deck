// Claude Deck — window: sidebar of sessions + one xterm.js terminal per session.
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
  hclose.addEventListener('click', (e) => { e.stopPropagation(); closePane(key); });
  head.append(hdot, htitle, hclose);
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
    theme: { background: '#1e1e1e', foreground: '#d4d4d4', cursor: '#d4d4d4', selectionBackground: '#264f78' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(el);
  term.onData((d) => deck.write(key, d));
  term.onResize(({ cols, rows }) => deck.resize(key, cols, rows));
  term.onBell(() => { const v = views.get(key); if (v && !isShown(key)) { v.unseen = true; renderItem(key); } });
  // Ctrl+Shift+C / Ctrl+Shift+V copy & paste, like GNOME Terminal.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyC') { navigator.clipboard.writeText(term.getSelection()); return false; }
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') { navigator.clipboard.readText().then((t) => deck.write(key, t)); return false; }
    if (handleNavKey(e)) return false;
    return true;
  });
  const v = { term, fit, pane, el, state: 'idle', unseen: false, lastOutput: 0, quietTimer: null };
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
    const ok = await deck.start(key, v.term.cols, v.term.rows);
    setState(key, ok ? 'busy' : 'missing');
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
  document.title = cur ? `${cur.title} — Claude Deck` : 'Claude Deck';
  if (refit) requestAnimationFrame(() => { for (const k of shown) views.get(k)?.fit.fit(); });
}

// Click: focus it if it's on screen, otherwise put it in the focused pane.
// beside = true (Ctrl+click / ⧉): add it as another pane.
async function select(key, beside = false) {
  if (!key) return;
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
  li.title = `${s.title}\n${s.folder}\n${st.label}\nCtrl+click: open beside`;
  const pane = views.get(key)?.pane;
  if (pane && !pane.hidden) pane.querySelector('.pane-head').className = `pane-head ${st.cls}`;
}

let ordered = [];          // sessions in sidebar order (what Ctrl+1…9 / Ctrl+Tab follow)
let recentDays = 7;
let recentOpen = localStorage.getItem('recentOpen') !== '0';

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
  stop.addEventListener('click', (e) => { e.stopPropagation(); deck.stop(s.key); });
  const beside = document.createElement('button'); beside.className = 'beside'; beside.textContent = '⧉';
  beside.title = 'Open beside (Ctrl+click)';
  beside.addEventListener('click', (e) => { e.stopPropagation(); select(s.key, true); });
  const parts = [dot, name];
  if (s.recent) {
    const meta = document.createElement('span'); meta.className = 'meta';
    const where = s.folder === '~' ? 'home' : s.folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    meta.textContent = `${where} · ${ago(s.mtimeMs)}`;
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
  li.addEventListener('click', (e) => select(s.key, e.ctrlKey || e.metaKey));
  li.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(s.key); } });
  return li;
}

function renderList() {
  listEl.textContent = '';
  ordered = [];
  const pinned = sessions.filter((s) => !s.recent);
  const recent = sessions.filter((s) => s.recent);
  const groups = new Map();
  pinned.forEach((s) => { if (!groups.has(s.folder)) groups.set(s.folder, []); groups.get(s.folder).push(s); });
  for (const [folder, items] of groups) {
    const h = document.createElement('div');
    h.className = 'group';
    h.title = folder;
    const label = document.createElement('span'); label.className = 'label';
    label.textContent = folder === '~' ? 'home' : folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const add = document.createElement('button'); add.className = 'add'; add.textContent = '+';
    add.title = `New session in ${folder}`;
    add.addEventListener('click', () => openNewDialog(items[0].dir));
    h.append(label, add);
    listEl.appendChild(h);
    for (const s of items) { ordered.push(s); listEl.appendChild(makeItem(s, ordered.length)); renderItem(s.key); }
  }
  if (recent.length) {
    const h = document.createElement('button');
    h.className = 'group recent-head';
    h.title = `Sessions from the last ${recentDays} days that aren't in your list. The pin button adds one to it.`;
    h.innerHTML = `<span class="chev">${recentOpen ? '▾' : '▸'}</span><span class="label">Recent</span><span class="count">${recent.length}</span>`;
    h.addEventListener('click', () => { recentOpen = !recentOpen; localStorage.setItem('recentOpen', recentOpen ? '1' : '0'); renderList(); });
    listEl.appendChild(h);
    for (const s of recent) {
      // A collapsed section still shows the sessions you have open.
      if (!recentOpen && !isShown(s.key) && !views.has(s.key)) continue;
      ordered.push(s);
      listEl.appendChild(makeItem(s, ordered.length));
      renderItem(s.key);
    }
  }
  if (!sessions.length) {
    const p = document.createElement('p');
    p.className = 'none';
    p.textContent = 'No sessions yet. Click + to start one.';
    listEl.appendChild(p);
  }
}

// ---- keyboard ----------------------------------------------------------------

function handleNavKey(e) {
  if (e.type !== 'keydown' || !e.ctrlKey || e.altKey) return false;
  if (e.shiftKey && e.code === 'KeyN') { openNewDialog(); return true; }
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

// ---- pty events ----------------------------------------------------------------

deck.onData(({ key, data }) => {
  const v = viewFor(key);
  v.term.write(data);
  v.lastOutput = Date.now();
  if (v.state !== 'busy') setState(key, 'busy');
  clearTimeout(v.quietTimer);
  v.quietTimer = setTimeout(() => {
    if (!isShown(key)) v.unseen = true;
    setState(key, 'ready');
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
    const where = document.createElement('span'); where.className = 'lfolder'; where.textContent = e.folder; where.title = e.folder;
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
  draft = sessions.filter((s) => !s.recent).map((s) => ({ title: s.title, folder: s.folder, sid: s.sid, hue: s.hue }));
  renderRows();
  listDlg.showModal();
  rowsEl.querySelector('input')?.focus();
});
listDlg.addEventListener('close', () => { const v = views.get(activeKey); if (v) v.term.focus(); });
document.getElementById('list-form').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'save') return;
  e.preventDefault();
  if (draft.some((d) => !d.title.trim())) { rowsEl.querySelector('input:placeholder-shown, input')?.focus(); return; }
  const res = await deck.saveList(draft.map(({ title, folder, sid }) => ({ title, folder, sid })));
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
  const res = await deck.create(titleIn.value, folderSel.value);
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
  recentDays = res.recentDays || recentDays;
  assignColours(sessions);
  for (const s of sessions) { const v = views.get(s.key); if (v) tint(v.pane, s); }
  shown = shown.filter((k) => keys.has(k));
  if (activeKey && !keys.has(activeKey)) activeKey = shown[0] ?? null;
  renderList();
  layoutPanes();
}

load();

// Pick up sessions started elsewhere (e.g. in a normal terminal) when you come back to the window.
let lastFocusLoad = 0;
window.addEventListener('focus', () => { if (Date.now() - lastFocusLoad > 5000) { lastFocusLoad = Date.now(); load(); } });
