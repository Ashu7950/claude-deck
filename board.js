// Claude Deck — board view: every session as a card on a free-form canvas.
// Move cards around, connect two with an arrow (A → B), and hand A's context to B:
// either the conversation's messages, or a short note Claude writes first.
/* global deck, sessions, views, statusOf, select, openMenu, openChanges, tint, isShown, projectName, ago */

const boardEl = document.getElementById('board');
const canvasEl = document.getElementById('board-canvas');
const worldEl = document.getElementById('board-world');
const linksEl = document.getElementById('board-links');
const boardEmptyEl = document.getElementById('board-empty');
const boardStatusEl = document.getElementById('board-status');
const zoomEl = document.getElementById('board-zoom');

const CARD_W = 250;
const BOARD_KEY = 'board';
const board = (() => {
  try {
    const b = JSON.parse(localStorage.getItem(BOARD_KEY) || 'null');
    if (b && b.cards) return { cards: b.cards, links: b.links || [], view: b.view || { x: 0, y: 0, z: 1 } };
  } catch { /* start fresh */ }
  return { cards: {}, links: [], view: { x: 0, y: 0, z: 1 } };
})();
const saveBoard = () => localStorage.setItem(BOARD_KEY, JSON.stringify(board));
const dismissed = new Set(); // running sessions you took off the board (until they stop)
const previews = new Map();  // key -> { claude, you, at }
const busyLinks = new Map(); // link id -> 'Preparing…' | 'Summarising…'
let selected = null;         // { type: 'card' | 'link', id }

const isRunning = (key) => { const v = views.get(key); return !!(v && (v.state === 'busy' || v.state === 'ready')); };
const linkId = (l) => `${l.from}\u2192${l.to}`;
const shortTitle = (s) => s.title.replace(/^[^:]{1,20}:\s*/, '') || s.title;

// ---- workspace / board toggle --------------------------------------------------------

let mode = localStorage.getItem('view') === 'board' ? 'board' : 'workspace';
function setMode(m) {
  if (m === mode && document.body.classList.contains(`${m}-mode`)) return;
  mode = m;
  localStorage.setItem('view', m);
  document.body.classList.toggle('board-mode', m === 'board');
  document.body.classList.toggle('workspace-mode', m === 'workspace');
  for (const b of document.querySelectorAll('#view-toggle button')) b.classList.toggle('on', b.dataset.view === m);
  if (m === 'board') {
    document.activeElement?.blur?.();
    renderBoard();
    refreshPreviews(true);
    canvasEl.focus({ preventScroll: true });
  } else {
    requestAnimationFrame(() => {
      for (const k of shown) views.get(k)?.fit.fit();
      if (activeKey) views.get(activeKey)?.term.focus();
    });
  }
}
for (const b of document.querySelectorAll('#view-toggle button')) b.addEventListener('click', () => setMode(b.dataset.view));
const toggleMode = () => setMode(mode === 'board' ? 'workspace' : 'board');

// ---- placing cards -------------------------------------------------------------------

function cardRect(key) {
  const c = board.cards[key];
  const el = worldEl.querySelector(`.card[data-key="${CSS.escape(key)}"]`);
  return { x: c.x, y: c.y, w: el ? el.offsetWidth : CARD_W, h: el ? el.offsetHeight : 130 };
}
function freeSpot() {
  // First free cell of a 4-wide grid, scanning from the top left.
  const taken = Object.values(board.cards);
  for (let i = 0; i < 400; i++) {
    const x = 40 + (i % 4) * (CARD_W + 50);
    const y = 40 + Math.floor(i / 4) * 190;
    if (!taken.some((c) => Math.abs(c.x - x) < CARD_W && Math.abs(c.y - y) < 150)) return { x, y };
  }
  return { x: 40, y: 40 };
}
function placeRunning() {
  let added = false;
  for (const s of sessions) {
    if (board.cards[s.key] || dismissed.has(s.key) || !isRunning(s.key)) continue;
    board.cards[s.key] = freeSpot();
    added = true;
  }
  if (added) saveBoard();
}

// ---- drawing ---------------------------------------------------------------------------

function applyView() {
  const { x, y, z } = board.view;
  worldEl.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
  canvasEl.style.backgroundPosition = `${x}px ${y}px`;
  canvasEl.style.backgroundSize = `${24 * z}px ${24 * z}px`;
  zoomEl.textContent = `${Math.round(z * 100)}%`;
}

function makeCard(s) {
  const card = document.createElement('div');
  card.className = 'card';
  card.dataset.key = s.key;
  tint(card, s);
  card.innerHTML = '<div class="card-head"><span class="dot"></span><span class="card-title"></span><span class="card-ctx" hidden></span></div>'
    + '<div class="card-meta"></div><div class="card-body"></div>'
    + '<span class="port" title="Drag onto another card to connect them: this session\'s context can then be handed to that one"></span>';
  card.querySelector('.card-title').textContent = shortTitle(s);
  return card;
}

function paintCard(card, s) {
  const st = statusOf(s);
  const c = board.cards[s.key];
  card.style.left = `${c.x}px`;
  card.style.top = `${c.y}px`;
  card.className = `card ${st.cls}${selected?.type === 'card' && selected.id === s.key ? ' selected' : ''}${isShown(s.key) ? ' shown' : ''}`;
  card.title = `${s.title}\n${s.folder}\n${st.label}\nDouble-click to open · right-click for more`;
  card.querySelector('.card-title').textContent = shortTitle(s);
  const p = previews.get(s.key);
  const when = isRunning(s.key) ? st.label : p && p.at ? (ago(p.at) === 'now' ? 'just now' : `${ago(p.at)} ago`) : st.label;
  card.querySelector('.card-meta').textContent = `${projectName(s.folder)} · ${when}`;
  const body = card.querySelector('.card-body');
  body.textContent = '';
  if (p && (p.claude || p.you)) {
    const who = document.createElement('span'); who.className = 'who';
    who.textContent = p.claude ? 'Claude: ' : 'You: ';
    body.append(who, p.claude || p.you);
  } else {
    body.classList.add('none');
    body.textContent = s.sid === 'latest' ? 'Latest session in this folder' : 'No messages yet';
  }
  if (p && (p.claude || p.you)) body.classList.remove('none');
}

function linkPath(a, b) {
  // From the side of A that faces B to the facing side of B.
  const ac = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  const bc = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const horizontal = Math.abs(bc.x - ac.x) > Math.abs(bc.y - ac.y) * 1.2;
  let p1; let p2; let c1; let c2;
  if (horizontal) {
    const dir = bc.x > ac.x ? 1 : -1;
    p1 = { x: dir > 0 ? a.x + a.w : a.x, y: ac.y };
    p2 = { x: dir > 0 ? b.x - 6 : b.x + b.w + 6, y: bc.y };
    const k = Math.max(40, Math.abs(p2.x - p1.x) / 2);
    c1 = { x: p1.x + dir * k, y: p1.y }; c2 = { x: p2.x - dir * k, y: p2.y };
  } else {
    const dir = bc.y > ac.y ? 1 : -1;
    p1 = { x: ac.x, y: dir > 0 ? a.y + a.h : a.y };
    p2 = { x: bc.x, y: dir > 0 ? b.y - 6 : b.y + b.h + 6 };
    const k = Math.max(40, Math.abs(p2.y - p1.y) / 2);
    c1 = { x: p1.x, y: p1.y + dir * k }; c2 = { x: p2.x, y: p2.y - dir * k };
  }
  // Midpoint of the cubic, for the label.
  const mid = { x: (p1.x + 3 * c1.x + 3 * c2.x + p2.x) / 8, y: (p1.y + 3 * c1.y + 3 * c2.y + p2.y) / 8 };
  return { d: `M${p1.x},${p1.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${p2.x},${p2.y}`, mid };
}

const SVG = 'http://www.w3.org/2000/svg';
function drawLinks() {
  linksEl.querySelectorAll('path.link, path.link-hit').forEach((p) => p.remove());
  worldEl.querySelectorAll('.link-label').forEach((l) => l.remove());
  for (const l of board.links) {
    if (!worldEl.querySelector(`.card[data-key="${CSS.escape(l.from)}"]`) || !worldEl.querySelector(`.card[data-key="${CSS.escape(l.to)}"]`)) continue;
    const id = linkId(l);
    const { d, mid } = linkPath(cardRect(l.from), cardRect(l.to));
    const isSel = selected?.type === 'link' && selected.id === id;
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    path.setAttribute('class', `link${isSel ? ' selected' : ''}${busyLinks.has(id) ? ' busy' : ''}`);
    path.setAttribute('marker-end', `url(#${isSel ? 'arrow-sel' : 'arrow'})`);
    const hit = document.createElementNS(SVG, 'path'); // wide invisible stroke: easier to click
    hit.setAttribute('d', d);
    hit.setAttribute('class', 'link-hit');
    hit.dataset.link = id;
    linksEl.append(path, hit);
    const from = sessions.find((s) => s.key === l.from);
    const to = sessions.find((s) => s.key === l.to);
    const label = document.createElement('button');
    label.className = `link-label${busyLinks.has(id) ? ' busy' : ''}${isSel ? ' selected' : ''}`;
    label.dataset.link = id;
    label.textContent = busyLinks.get(id) || 'Send context';
    label.title = from && to ? `Hand "${shortTitle(from)}"'s context to "${shortTitle(to)}"` : '';
    label.style.left = `${mid.x}px`;
    label.style.top = `${mid.y}px`;
    worldEl.appendChild(label);
  }
}

function renderBoard() {
  if (mode !== 'board') return;
  placeRunning();
  const keep = new Set();
  for (const s of sessions) {
    if (!board.cards[s.key]) continue;
    keep.add(s.key);
    let card = worldEl.querySelector(`.card[data-key="${CSS.escape(s.key)}"]`);
    if (!card) { card = makeCard(s); worldEl.appendChild(card); }
    tint(card, s);
    paintCard(card, s);
  }
  worldEl.querySelectorAll('.card').forEach((c) => { if (!keep.has(c.dataset.key)) c.remove(); });
  boardEmptyEl.hidden = keep.size > 0;
  applyView();
  drawLinks();
}

// Called by the sidebar whenever a session's state changes.
function boardUpdate(key) {
  if (!isRunning(key)) dismissed.delete(key);
  if (mode !== 'board') return;
  const s = sessions.find((x) => x.key === key);
  const card = worldEl.querySelector(`.card[data-key="${CSS.escape(key)}"]`);
  if (!card && s && isRunning(key) && !dismissed.has(key)) { renderBoard(); return; }
  if (card && s) paintCard(card, s);
}

// ---- previews + context meters -------------------------------------------------------

let lastPreviewAll = 0;
async function refreshPreviews(all = false) {
  if (mode !== 'board') return;
  const keys = Object.keys(board.cards).filter((k) => sessions.some((s) => s.key === k) && (all || isRunning(k)));
  if (!keys.length) return;
  const [res, usage] = await Promise.all([deck.preview(keys), deck.usage(keys.filter((k) => views.has(k)))]);
  for (const k of keys) {
    if (res[k]) previews.set(k, res[k]);
    const card = worldEl.querySelector(`.card[data-key="${CSS.escape(k)}"]`);
    const s = sessions.find((x) => x.key === k);
    if (!card || !s) continue;
    paintCard(card, s);
    const u = usage && usage[k];
    const ctx = card.querySelector('.card-ctx');
    if (u) {
      const pct = Math.min(100, Math.round((u.used / u.limit) * 100));
      ctx.hidden = false;
      ctx.textContent = `${pct}%`;
      ctx.className = `card-ctx${pct >= 90 ? ' full' : pct >= 70 ? ' high' : ''}`;
      ctx.title = `Context: ${Math.round(u.used / 1000)}k of ${u.limit / 1000}k tokens`;
    } else ctx.hidden = true;
  }
  drawLinks(); // card heights may have changed
}
setInterval(() => {
  if (mode !== 'board' || !document.hasFocus()) return;
  const all = Date.now() - lastPreviewAll > 60000;
  if (all) lastPreviewAll = Date.now();
  refreshPreviews(all);
}, 4000);

// ---- pan, zoom, drag, connect --------------------------------------------------------

const toWorld = (cx, cy) => {
  const r = canvasEl.getBoundingClientRect();
  return { x: (cx - r.left - board.view.x) / board.view.z, y: (cy - r.top - board.view.y) / board.view.z };
};
function zoomAt(cx, cy, factor) {
  const r = canvasEl.getBoundingClientRect();
  const z = Math.max(0.3, Math.min(1.6, board.view.z * factor));
  const px = cx - r.left; const py = cy - r.top;
  board.view.x = px - ((px - board.view.x) / board.view.z) * z;
  board.view.y = py - ((py - board.view.y) / board.view.z) * z;
  board.view.z = z;
  applyView();
  saveBoard();
}
function fitBoard() {
  const keys = [...worldEl.querySelectorAll('.card')].map((c) => c.dataset.key);
  const r = canvasEl.getBoundingClientRect();
  if (!keys.length) { board.view = { x: 0, y: 0, z: 1 }; applyView(); saveBoard(); return; }
  const rects = keys.map(cardRect);
  const minX = Math.min(...rects.map((c) => c.x)); const minY = Math.min(...rects.map((c) => c.y));
  const maxX = Math.max(...rects.map((c) => c.x + c.w)); const maxY = Math.max(...rects.map((c) => c.y + c.h));
  const pad = 48;
  const z = Math.max(0.3, Math.min(1, (r.width - pad * 2) / (maxX - minX), (r.height - pad * 2) / (maxY - minY)));
  board.view = { z, x: (r.width - (maxX - minX) * z) / 2 - minX * z, y: (r.height - (maxY - minY) * z) / 2 - minY * z };
  applyView();
  saveBoard();
}
document.getElementById('board-fit').addEventListener('click', fitBoard);
document.getElementById('board-zoom-in').addEventListener('click', () => { const r = canvasEl.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, 1.2); });
document.getElementById('board-zoom-out').addEventListener('click', () => { const r = canvasEl.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, 1 / 1.2); });

canvasEl.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) { zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0025)); return; }
  board.view.x -= e.deltaX; board.view.y -= e.deltaY;
  applyView();
  clearTimeout(canvasEl.saveTimer); canvasEl.saveTimer = setTimeout(saveBoard, 300);
}, { passive: false });

function select1(sel) {
  selected = sel;
  // Update highlights in place: redrawing would replace the element being clicked.
  worldEl.querySelectorAll('.card').forEach((c) => c.classList.toggle('selected', sel?.type === 'card' && c.dataset.key === sel.id));
  worldEl.querySelectorAll('.link-label').forEach((l) => l.classList.toggle('selected', sel?.type === 'link' && l.dataset.link === sel.id));
  linksEl.querySelectorAll('path.link-hit').forEach((hit) => {
    const on = sel?.type === 'link' && hit.dataset.link === sel.id;
    const path = hit.previousElementSibling;
    path.classList.toggle('selected', on);
    path.setAttribute('marker-end', `url(#${on ? 'arrow-sel' : 'arrow'})`);
  });
}

let tempLink = null;
canvasEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  closeMenu();
  const port = e.target.closest('.port');
  const card = e.target.closest('.card');
  const label = e.target.closest('.link-label');
  const hit = e.target.closest('.link-hit');
  if (label || hit) {
    const id = (label || hit).dataset.link;
    select1({ type: 'link', id });
    return; // the label's menu opens on click (a menu opened on press would close on the same press)
  }
  canvasEl.setPointerCapture(e.pointerId);
  const start = { x: e.clientX, y: e.clientY };
  let moved = false;
  let move; let up;
  if (port && card) {
    // Drag a connection out of this card.
    const from = card.dataset.key;
    tempLink = document.createElementNS(SVG, 'path');
    tempLink.setAttribute('class', 'link temp');
    tempLink.setAttribute('marker-end', 'url(#arrow-sel)');
    linksEl.appendChild(tempLink);
    const a = cardRect(from);
    move = (ev) => {
      const p = toWorld(ev.clientX, ev.clientY);
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.card');
      worldEl.querySelectorAll('.card.link-target').forEach((c) => c.classList.remove('link-target'));
      if (over && over.dataset.key !== from) over.classList.add('link-target');
      tempLink.setAttribute('d', linkPath(a, { x: p.x, y: p.y, w: 0, h: 0 }).d);
    };
    up = (ev) => {
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.card');
      worldEl.querySelectorAll('.card.link-target').forEach((c) => c.classList.remove('link-target'));
      tempLink.remove(); tempLink = null;
      if (over && over.dataset.key !== from) addLink(from, over.dataset.key);
    };
  } else if (card) {
    // Move a card.
    const key = card.dataset.key;
    const c = board.cards[key];
    const orig = { x: c.x, y: c.y };
    card.classList.add('dragging');
    move = (ev) => {
      const dx = (ev.clientX - start.x) / board.view.z; const dy = (ev.clientY - start.y) / board.view.z;
      if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 4) return;
      moved = true;
      c.x = Math.round(orig.x + dx); c.y = Math.round(orig.y + dy);
      card.style.left = `${c.x}px`; card.style.top = `${c.y}px`;
      drawLinks();
    };
    up = () => {
      card.classList.remove('dragging');
      if (moved) saveBoard(); else select1({ type: 'card', id: key });
    };
  } else {
    // Pan the board.
    const orig = { ...board.view };
    canvasEl.classList.add('panning');
    move = (ev) => {
      if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 3) return;
      moved = true;
      board.view.x = orig.x + ev.clientX - start.x; board.view.y = orig.y + ev.clientY - start.y;
      applyView();
    };
    up = () => { canvasEl.classList.remove('panning'); if (moved) saveBoard(); else select1(null); };
  }
  const end = (ev) => {
    canvasEl.removeEventListener('pointermove', move);
    canvasEl.removeEventListener('pointerup', end);
    canvasEl.removeEventListener('pointercancel', end);
    up(ev);
  };
  canvasEl.addEventListener('pointermove', move);
  canvasEl.addEventListener('pointerup', end);
  canvasEl.addEventListener('pointercancel', end);
});

canvasEl.addEventListener('click', (e) => {
  const label = e.target.closest('.link-label');
  if (label) linkMenu(label.dataset.link, label);
});
canvasEl.addEventListener('dblclick', (e) => {
  const card = e.target.closest('.card');
  if (card && !e.target.closest('.port')) openFromBoard(card.dataset.key, e.ctrlKey || e.metaKey);
});

canvasEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const card = e.target.closest('.card');
  const link = e.target.closest('.link-label, .link-hit');
  if (link) { select1({ type: 'link', id: link.dataset.link }); linkMenu(link.dataset.link, { x: e.clientX, y: e.clientY }); return; }
  if (card) { select1({ type: 'card', id: card.dataset.key }); cardMenu(card.dataset.key, { x: e.clientX, y: e.clientY }); return; }
  openMenu({ x: e.clientX, y: e.clientY }, [
    { label: 'Fit everything in view', run: fitBoard },
    { label: 'Tidy up: arrange in a grid', run: tidyBoard },
  ]);
});

canvasEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { select1(null); return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
    e.preventDefault();
    if (selected.type === 'link') removeLink(selected.id); else removeCard(selected.id);
  }
  if (e.key === 'Enter' && selected?.type === 'card') openFromBoard(selected.id, e.ctrlKey);
});

// Drag a session from the sidebar onto the board to add it there.
canvasEl.addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes('application/x-deck-session')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  canvasEl.classList.add('drop-ok');
});
canvasEl.addEventListener('dragleave', (e) => { if (!canvasEl.contains(e.relatedTarget)) canvasEl.classList.remove('drop-ok'); });
canvasEl.addEventListener('drop', (e) => {
  canvasEl.classList.remove('drop-ok');
  document.body.classList.remove('dragging-session');
  const key = e.dataTransfer.getData('application/x-deck-session');
  if (!key) return;
  e.preventDefault();
  const p = toWorld(e.clientX, e.clientY);
  board.cards[key] = { x: Math.round(p.x - CARD_W / 2), y: Math.round(p.y - 30) };
  dismissed.delete(key);
  saveBoard();
  renderBoard();
  refreshPreviews(true);
  select1({ type: 'card', id: key });
});

// ---- card + connection actions -------------------------------------------------------

function openFromBoard(key, beside = false) {
  setMode('workspace');
  select(key, beside);
}
function removeCard(key) {
  delete board.cards[key];
  board.links = board.links.filter((l) => l.from !== key && l.to !== key);
  if (isRunning(key)) dismissed.add(key);
  if (selected?.id === key) selected = null;
  saveBoard();
  renderBoard();
}
function addLink(from, to) {
  if (board.links.some((l) => l.from === from && l.to === to)) return;
  board.links.push({ from, to });
  saveBoard();
  drawLinks();
  select1({ type: 'link', id: linkId({ from, to }) });
  const a = sessions.find((s) => s.key === from); const b = sessions.find((s) => s.key === to);
  if (a && b) status(`Connected: "${shortTitle(a)}" → "${shortTitle(b)}". Click "Send context" on the arrow to hand it over.`);
}
function removeLink(id) {
  board.links = board.links.filter((l) => linkId(l) !== id);
  if (selected?.id === id) selected = null;
  saveBoard();
  drawLinks();
}
function tidyBoard() {
  const keys = sessions.filter((s) => board.cards[s.key]).map((s) => s.key);
  keys.forEach((k, i) => { board.cards[k] = { x: 40 + (i % 4) * (CARD_W + 50), y: 40 + Math.floor(i / 4) * 190 }; });
  saveBoard();
  renderBoard();
  fitBoard();
}
function cardMenu(key, at) {
  const s = sessions.find((x) => x.key === key);
  if (!s) return;
  const outgoing = board.links.filter((l) => l.from === key);
  const items = [
    { label: 'Open', hint: 'Double-click', run: () => openFromBoard(key) },
    { label: 'Open beside', hint: 'Ctrl+double-click', run: () => openFromBoard(key, true) },
    { label: 'Changes', run: () => openChanges(key) },
  ];
  for (const l of outgoing) {
    const to = sessions.find((x) => x.key === l.to);
    if (to) items.push({ label: `Send context to "${shortTitle(to)}"`, run: () => sendContext(l, 'snapshot') });
  }
  items.push('-', { label: 'Remove from board', hint: 'Del', title: 'Only takes the card off the board. The session keeps running.', run: () => removeCard(key) });
  openMenu(at, items);
}
function linkMenu(id, at) {
  const l = board.links.find((x) => linkId(x) === id);
  if (!l) return;
  const a = sessions.find((s) => s.key === l.from); const b = sessions.find((s) => s.key === l.to);
  if (!a || !b) return;
  if (busyLinks.has(id)) { openMenu(at, [{ label: busyLinks.get(id), run: () => {} }]); return; }
  openMenu(at, [
    { label: `Send "${shortTitle(a)}" → "${shortTitle(b)}"`, title: 'Hands over the conversation\'s messages (you and Claude, without tool output). Instant.', run: () => sendContext(l, 'snapshot') },
    { label: 'Summarise first, then send', hint: '~30 s', title: 'Claude reads a copy of the conversation and writes a short handover note. The original session is not changed. Uses some tokens.', run: () => sendContext(l, 'summary') },
    '-',
    { label: 'Reverse direction', run: () => { removeLink(id); addLink(l.to, l.from); } },
    { label: 'Delete connection', hint: 'Del', danger: true, run: () => removeLink(id) },
  ]);
}

let statusTimer = null;
function status(text, kind = '') {
  boardStatusEl.textContent = text;
  boardStatusEl.className = kind;
  boardStatusEl.hidden = !text;
  clearTimeout(statusTimer);
  if (text && kind !== 'error') statusTimer = setTimeout(() => { boardStatusEl.hidden = true; }, 7000);
}

// Wait until a just-started Claude has drawn its prompt (quiet after its start-up output).
async function waitReady(key, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = views.get(key);
    if (v && v.state === 'ready' && Date.now() - v.startedAt > 1500) return true;
    if (v && (v.state === 'exited' || v.state === 'missing')) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
  return true;
}

async function sendContext(l, how) {
  const id = linkId(l);
  if (busyLinks.has(id)) return;
  const a = sessions.find((s) => s.key === l.from); const b = sessions.find((s) => s.key === l.to);
  if (!a || !b) return;
  if (!b.exists) { status(`"${shortTitle(b)}": its folder is missing.`, 'error'); return; }
  busyLinks.set(id, how === 'summary' ? 'Summarising…' : 'Preparing…');
  drawLinks();
  if (how === 'summary') status(`Claude is writing a handover note from "${shortTitle(a)}"… (about 30 s)`);
  let res;
  try { res = await deck.handoff(l.from, how); } catch (e) { res = { error: e.message }; }
  busyLinks.delete(id);
  drawLinks();
  if (res.error) { status(res.error, 'error'); return; }
  const ref = /\s/.test(res.file) ? `"${res.file}"` : `@${res.file}`;
  const what = how === 'summary' ? 'a handover note' : 'the conversation';
  const text = `Here is ${what} from my other Claude session "${shortTitle(a)}" (${a.folder}), for context: ${ref} — read it before we continue. `;
  // Into B's prompt, not sent: you read it, add your ask, and press Enter.
  const wasRunning = isRunning(l.to);
  openFromBoard(l.to);
  if (!wasRunning) await waitReady(l.to);
  const v = views.get(l.to);
  if (!v || !isRunning(l.to)) { status(`"${shortTitle(b)}" could not start.`, 'error'); return; }
  v.term.paste(text);
  v.term.focus();
  status('');
}

window.addEventListener('resize', () => { if (mode === 'board') drawLinks(); });

// Start in the view you left it in.
document.body.classList.add(`${mode}-mode`);
for (const b of document.querySelectorAll('#view-toggle button')) b.classList.toggle('on', b.dataset.view === mode);
applyView();
