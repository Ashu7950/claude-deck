// Claude Deck — board view: every session as a card on a free-form canvas.
// Move cards around, connect two with an arrow (A → B), and hand A's context to B:
// either the conversation's messages, or a short note Claude writes first.
/* global deck, sessions, views, statusOf, isAway, notifyFinished, select, openMenu, closeMenu, openChanges, openNewDialog, ensureStarted, renderItem, tint, isShown, projectName, ago, shown, activeKey */

const boardEl = document.getElementById('board');
const canvasEl = document.getElementById('board-canvas');
const worldEl = document.getElementById('board-world');
const linksEl = document.getElementById('board-links');
const boardEmptyEl = document.getElementById('board-empty');
const boardStatusEl = document.getElementById('board-status');
const zoomEl = document.getElementById('board-zoom');

const CARD_W = 300;      // a card; an expanded one is CARD_W_BIG
const CARD_W_BIG = 560;
const BOARD_KEY = 'board';
const board = (() => {
  try {
    const b = JSON.parse(localStorage.getItem(BOARD_KEY) || 'null');
    if (b && b.cards) return { cards: b.cards, links: b.links || [], frames: b.frames || [], view: b.view || { x: 0, y: 0, z: 1 } };
  } catch { /* start fresh */ }
  return { cards: {}, links: [], frames: [], view: { x: 0, y: 0, z: 1 } };
})();
const saveBoard = () => localStorage.setItem(BOARD_KEY, JSON.stringify(board));
const dismissed = new Set(); // running sessions you took off the board (until they stop)
const previews = new Map();  // key -> { claude, you, at } (last saved messages, for sessions that aren't running)
const screens = new Map();   // key -> { lines, menu } read from the live terminal
const busyLinks = new Map(); // link id -> 'Preparing…' | 'Summarising…'
let selected = null;         // { type: 'card' | 'link' | 'frame', id }
let overlaps = [];           // [{ a, b, files: [{ file, rel }] }] sessions editing the same uncommitted files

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
    refreshOverlaps();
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
    const y = 40 + Math.floor(i / 4) * 300;
    if (!taken.some((c) => Math.abs(c.x - x) < CARD_W && Math.abs(c.y - y) < 260)) return { x, y };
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

// ---- reading a running session's screen --------------------------------------------------
// Claude Code draws a TUI: the conversation, then an input line (❯) with status lines under it.
// When it asks you something (a permission, "trust this folder?"), the input line is replaced
// by a question and a list of choices, one marked with ❯. We read both from the terminal.

const BORDER_RE = /^\s*[─━═╌]{6,}/; // a rule line; Claude puts the session's name in the one above the input
function screenLines(key) {
  const v = views.get(key);
  if (!v) return [];
  const b = v.term.buffer.active;
  const out = [];
  // The screen plus some scrollback, so the card's view can be scrolled back a little.
  for (let i = Math.max(0, b.length - 400); i < b.length; i++) out.push((b.getLine(i)?.translateToString(true) ?? '').replace(/\s+$/, ''));
  return out;
}
function findMenu(lines) {
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  const from = Math.max(0, end - 30);
  const tail = lines.slice(from, end);
  const hasFooter = tail.some((l) => /esc to cancel|enter to (confirm|select)|esc to (go back|reject)/i.test(l));
  for (let i = tail.length - 1; i >= 0; i--) {
    const m = /^(\s*)❯ (\S.*)$/.exec(tail[i]);
    if (!m) continue;
    const ind = m[1].length;
    const numbered = /^\d+\.\s/.test(m[2]);
    if (!numbered && !hasFooter) return null; // that ❯ is the input line, not a list of choices
    // Choices: lines at the same indent, "❯ " on the chosen one and two spaces on the others.
    // A deeper-indented line continues the choice above it.
    const isOpt = (l) => l.length > ind + 2 && l.slice(0, ind).trim() === '' && /^(❯| ) \S/.test(l.slice(ind));
    const isCont = (l) => l.slice(0, ind + 3).trim() === '' && l.trim() !== '';
    let a = i;
    while (a > 0 && (isOpt(tail[a - 1]) || (isCont(tail[a - 1]) && a - 2 >= 0 && isOpt(tail[a - 2])))) a--;
    const options = []; let current = 0;
    let k = a;
    for (; k < tail.length; k++) {
      const l = tail[k];
      if (isOpt(l)) {
        if (l.slice(ind, ind + 1) === '❯') current = options.length;
        options.push(l.slice(ind + 2).trim().replace(/^\d+\.\s+/, ''));
      } else if (options.length && isCont(l) && !BORDER_RE.test(l)) {
        options[options.length - 1] += ` ${l.trim()}`;
      } else break;
    }
    if (options.length < 2 || options.length > 8) return null; // a long list is a full screen like /config, not a question
    // The question: the nearest line above ending in "?", else the nearest text above.
    let question = ''; let firstText = '';
    for (let q = a - 1; q >= Math.max(0, a - 12); q--) {
      const t = tail[q].trim();
      if (!t || BORDER_RE.test(t)) continue;
      if (!firstText) firstText = t;
      if (/\?$/.test(t)) { question = t; break; }
    }
    return { question: question || firstText || 'Claude is asking you to choose', options, current, top: from + a, numbered };
  }
  return null;
}
function readScreen(key) {
  const lines = screenLines(key);
  const menu = findMenu(lines);
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;   // the empty rows below a short conversation
  let cut = end;
  if (menu) {
    // Stop above the whole dialog: it starts at the rule line over the question.
    cut = menu.top;
    for (let i = menu.top - 1; i >= Math.max(0, menu.top - 14); i--) if (BORDER_RE.test(lines[i])) { cut = i; break; }
  } else {
    // Drop the input line, the border around it, and the status lines under it.
    // Claude's input line is "❯" plus a no-break space; your earlier messages use a plain space.
    let at = -1;
    for (let i = end - 1; i >= Math.max(0, end - 12) && at < 0; i--) if (/^❯(\u00a0|$)/.test(lines[i])) at = i;
    for (let i = end - 1; i >= Math.max(0, end - 12) && at < 0; i--) if (/^❯ /.test(lines[i])) at = i;
    if (at >= 0) cut = at;
    else {
      // No input line: Claude is showing a full screen of its own (/config, /resume, …) that takes keys.
      const foot = lines.slice(0, end).filter((l) => l.trim()).slice(-3).join(' ');
      if (/esc to |to navigate|enter to |space to /i.test(foot)) {
        const rows = views.get(key)?.term.rows || 40;   // just the current screen, not what scrolled away before it
        const screen = lines.slice(Math.max(0, end - rows), end);
        // Skip what's left of Claude's banner above the screen's own top rule (▔▔▔).
        const rule = screen.slice(0, 6).findIndex((l) => /^\s*[▔▁]{6,}/.test(l));
        if (rule >= 0) screen.splice(0, rule + 1);
        while (screen.length && (!screen[0].trim() || BORDER_RE.test(screen[0]))) screen.shift();
        // Columns padded for a wide terminal ("Auto-compact ……… on") would wrap in a card: close the gaps.
        return { lines: screen.map((l) => l.replace(/(\S) {3,}(?=\S)/g, '$1   ')), menu: null, panel: true };
      }
    }
  }
  while (cut > 0 && (!lines[cut - 1].trim() || BORDER_RE.test(lines[cut - 1]))) cut--;
  return { lines: lines.slice(0, cut), menu, panel: false };
}
const needsYou = (key) => {
  if (screens.get(key)?.menu) return true;
  const s = sessions.find((x) => x.key === key);
  return !!(s && statusOf(s).cls === 'attention');
};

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
  card.innerHTML = '<div class="card-head"><span class="dot"></span><span class="card-title"></span><span class="card-ctx" hidden></span>'
    + '<button class="card-icon card-expand" title="Bigger preview">⤢</button><button class="card-icon card-more" title="More">⋯</button></div>'
    + '<div class="card-meta"></div>'
    + '<div class="card-screen"><pre></pre></div><div class="card-body"></div>'
    + '<div class="card-ask" hidden><div class="ask-q"></div><div class="ask-opts"></div></div>'
    + '<div class="card-keys" hidden><span class="keys-hint">Claude is showing a screen that takes keys</span>'
    + '<button data-key="esc" title="Esc: go back / close">Esc</button><button data-key="up" title="Up">↑</button><button data-key="down" title="Down">↓</button>'
    + '<button data-key="space" title="Space: toggle">Space</button><button data-key="enter" title="Enter: choose">Enter</button></div>'
    + '<div class="card-reply" hidden><textarea rows="1" spellcheck="false" placeholder="Reply to Claude…  Enter sends · / for commands"></textarea></div>'
    + '<div class="card-actions"><button data-act="open" title="Open in the workspace (double-click the card)">Open</button>'
    + '<button data-act="run"></button><button data-act="changes" title="Code changes made by this session">Changes</button>'
    + '<button data-act="connect" title="Connect to another card, to hand this session\'s context to it">Connect</button></div>'
    + '<span class="port" title="Drag onto another card to connect them: this session\'s context can then be handed to that one"></span>';
  card.querySelector('.card-title').textContent = shortTitle(s);
  const ta = card.querySelector('textarea');
  ta.addEventListener('keydown', (e) => {
    e.stopPropagation();
    const key = s.key;
    const slash = mirrored.has(key);
    // While typing a /command, keys go to Claude's own suggestion list.
    if (slash && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Tab')) {
      e.preventDefault();
      deck.write(key, e.key === 'ArrowUp' ? '\x1b[A' : e.key === 'ArrowDown' ? '\x1b[B' : '\t');
      if (e.key === 'Tab') setTimeout(() => syncFromClaude(key, ta), 250);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (slash) { deck.write(key, '\r'); mirrored.delete(key); ta.value = ''; markSeen(key); return; }
      if (!ta.value.trim()) { deck.write(key, '\r'); return; }   // empty box: Enter goes to Claude
      sendReply(key, ta);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (slash) { clearMirror(key); ta.value = ''; deck.write(key, '\x1b'); return; }
      if (ta.value) { ta.value = ''; return; }
      deck.write(key, '\x1b');                                  // empty box: Esc goes to Claude
    }
  });
  ta.addEventListener('input', () => {
    ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 110)}px`;
    mirrorSlash(s.key, ta.value);
    drawLinks();
  });
  return card;
}

function paintCard(card, s) {
  const st = statusOf(s);
  const c = board.cards[s.key];
  card.style.left = `${c.x}px`;
  card.style.top = `${c.y}px`;
  const running = isRunning(s.key);
  const asking = running && !!screens.get(s.key)?.menu;
  card.className = `card ${asking ? 'attention asking' : st.cls}${c.big ? ' big' : ''}${running ? ' running' : ''}${running && screens.get(s.key)?.panel ? ' panel' : ''}${selected?.type === 'card' && selected.id === s.key ? ' selected' : ''}${connectFrom && connectFrom !== s.key ? ' connect-target' : ''}${connectFrom === s.key ? ' connect-source' : ''}`;
  card.title = `${s.title}\n${s.folder}`;
  card.querySelector('.card-title').textContent = shortTitle(s);
  const p = previews.get(s.key);
  const label = asking ? 'Asking you' : st.cls === 'attention' ? 'Waiting for you' : st.label.replace(/ — click.*$/, '');
  const when = running ? label : p && p.at ? (ago(p.at) === 'now' ? 'just now' : `${ago(p.at)} ago`) : label;
  card.querySelector('.card-meta').textContent = `${projectName(s.folder)} · ${when}`;
  const run = card.querySelector('[data-act="run"]');
  run.textContent = running ? 'Stop' : 'Start';
  run.title = running ? 'Stop this session (you can start it again; the conversation is kept)' : 'Start (resume) this session here, without leaving the board';
  run.disabled = !s.exists;
  card.querySelector('.card-expand').textContent = c.big ? '⤡' : '⤢';
  card.querySelector('.card-expand').title = c.big ? 'Smaller' : 'Bigger preview';
  card.querySelector('.card-screen').hidden = !running;
  card.querySelector('.card-body').hidden = running;
  card.querySelector('.card-reply').hidden = !running || asking || !!screens.get(s.key)?.panel;
  card.querySelector('.card-keys').hidden = !running || !screens.get(s.key)?.panel;
  paintLive(card, s.key);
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

// The live part of a card: the end of the terminal, and Claude's question if it's asking one.
function paintLive(card, key) {
  if (!isRunning(key)) { screens.delete(key); return; }
  const scr = readScreen(key);
  const prevMenu = JSON.stringify(screens.get(key)?.menu || null);
  const prevPanel = !!screens.get(key)?.panel;
  screens.set(key, scr);
  // The view scrolls; it follows new output unless you've scrolled up to read.
  const view = card.querySelector('.card-screen');
  const pre = view.querySelector('pre');
  const atBottom = !pre.textContent || view.scrollTop + view.clientHeight >= view.scrollHeight - 12;
  const text = scr.lines.join('\n');
  if (pre.textContent !== text) {
    pre.textContent = text;
    if (scr.panel) {
      // A full screen (like /config): keep its highlighted row in view as you move with ↑ ↓.
      const i = scr.lines.findIndex((l) => /^\s*❯ /.test(l));
      const lineH = parseFloat(getComputedStyle(pre).lineHeight) || 15;
      if (i >= 0) {
        const y = i * lineH;
        if (y < view.scrollTop + lineH || y > view.scrollTop + view.clientHeight - 2 * lineH) view.scrollTop = Math.max(0, y - view.clientHeight / 3);
      }
    } else if (atBottom) view.scrollTop = view.scrollHeight;
  }
  if (scr.panel !== prevPanel) {
    card.querySelector('.card-keys').hidden = !scr.panel;
    card.querySelector('.card-reply').hidden = scr.panel || !!scr.menu;
    card.classList.toggle('panel', scr.panel);
    if (scr.panel) view.scrollTop = 0;
    requestAnimationFrame(drawLinks);
  }
  const ask = card.querySelector('.card-ask');
  const m = scr.menu;
  if (JSON.stringify(m || null) !== prevMenu || ask.hidden === !!m) {
    ask.hidden = !m;
    card.querySelector('.card-reply').hidden = !!m || scr.panel;
    card.classList.toggle('asking', !!m);
    if (m) {
      card.querySelector('.ask-q').textContent = m.question;
      const opts = card.querySelector('.ask-opts');
      opts.textContent = '';
      m.options.forEach((o, i) => {
        const b = document.createElement('button');
        b.className = `ask-opt${i === m.current ? ' current' : ''}${/^no\b/i.test(o) ? ' no' : /^yes\b/i.test(o) ? ' yes' : ''}`;
        b.textContent = m.numbered ? `${i + 1}. ${o}` : o;
        b.title = o;
        b.addEventListener('click', (e) => { e.stopPropagation(); answer(key, i); });
        opts.appendChild(b);
      });
    }
    // Asking or not changes the card's state line and colour; flag it in the sidebar and notify if you're elsewhere.
    const s = sessions.find((x) => x.key === key);
    if (s) paintCard(card, s);
    if (m && prevMenu === 'null') {
      const v = views.get(key);
      if (v && !isShown(key)) { v.unseen = true; renderItem(key); }
      if (isAway(key)) notifyFinished(key, `is asking: ${m.question}`);
    }
    requestAnimationFrame(drawLinks);
    updateCounts();
  }
}
// Pick choice i in Claude's list the way a keyboard would: arrow keys to it, then Enter.
async function answer(key, i) {
  const m = screens.get(key)?.menu;
  if (!m) return;
  const steps = i - m.current;
  const arrow = steps > 0 ? '\x1b[B' : '\x1b[A';
  for (let n = 0; n < Math.abs(steps); n++) { deck.write(key, arrow); await new Promise((r) => setTimeout(r, 35)); }
  await new Promise((r) => setTimeout(r, 60));
  deck.write(key, '\r');
  markSeen(key);
}
// ---- /commands typed live -----------------------------------------------------------------
// A reply starting with "/" is typed into Claude as you go, so Claude shows its own suggestions
// (they appear in the card's view) and ↑ ↓ Tab Enter pick from them as in the terminal.
const mirrored = new Map(); // key -> text typed into Claude so far
function mirrorSlash(key, text) {
  const was = mirrored.get(key);
  const want = /^\/[^\n]*$/.test(text) ? text : null;
  if (was === undefined && want === null) return;
  const from = was || '';
  const to = want || '';
  let p = 0;
  while (p < from.length && p < to.length && from[p] === to[p]) p++;
  const back = [...from.slice(p)].length;
  deck.write(key, '\x7f'.repeat(back) + to.slice(p));
  if (want === null) mirrored.delete(key); else mirrored.set(key, to);
}
function clearMirror(key) {
  const was = mirrored.get(key);
  if (was) deck.write(key, '\x7f'.repeat([...was].length));
  mirrored.delete(key);
}
// After Tab completes a command in Claude, copy the completed text back into the box.
function syncFromClaude(key, ta) {
  const lines = screenLines(key);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 14); i--) {
    const m = /^❯\u00a0(\/.*)$/.exec(lines[i]);
    if (m) { ta.value = m[1].trimEnd(); mirrored.set(key, ta.value); return; }
  }
}
const KEYS = { esc: '\x1b', up: '\x1b[A', down: '\x1b[B', space: ' ', enter: '\r' };

function sendReply(key, ta) {
  const text = ta.value.replace(/\s+$/, '');
  if (!text || !isRunning(key)) return;
  const v = views.get(key);
  v.term.paste(text);                       // as a paste, so a multi-line reply stays one message
  setTimeout(() => deck.write(key, '\r'), 120);
  ta.value = '';
  ta.style.height = '';
  markSeen(key);
}
function markSeen(key) {
  const v = views.get(key);
  if (v && v.unseen) { v.unseen = false; renderItem(key); }
}
const liveTimers = new Map();
// Called for every bit of terminal output; repaints that card at most a few times a second.
function boardData(key) {
  if (mode !== 'board' || liveTimers.has(key)) return;
  liveTimers.set(key, setTimeout(() => {
    liveTimers.delete(key);
    const card = worldEl.querySelector(`.card[data-key="${CSS.escape(key)}"]`);
    if (card) paintLive(card, key);
  }, 250));
}

// ---- toolbar: who needs you -------------------------------------------------------------

const nextBtn = document.getElementById('board-next');
const workingEl = document.getElementById('board-working');
function updateCounts() {
  const keys = [...worldEl.querySelectorAll('.card')].map((c) => c.dataset.key);
  const need = keys.filter(needsYou);
  const working = keys.filter((k) => views.get(k)?.state === 'busy' && !screens.get(k)?.menu).length;
  nextBtn.hidden = !need.length;
  nextBtn.textContent = `${need.length} need${need.length === 1 ? 's' : ''} you →`;
  nextBtn.title = 'Go to the next session that is waiting for you';
  workingEl.textContent = working ? `${working} working` : '';
  workingEl.hidden = !working;
}
let nextIndex = 0;
nextBtn.addEventListener('click', () => {
  const keys = [...worldEl.querySelectorAll('.card')].map((c) => c.dataset.key).filter(needsYou);
  if (!keys.length) return;
  const key = keys[nextIndex++ % keys.length];
  centerOn(key);
  select1({ type: 'card', id: key });
  const card = worldEl.querySelector(`.card[data-key="${CSS.escape(key)}"]`);
  (card.querySelector('.card-ask:not([hidden]) .ask-opt') || card.querySelector('.card-reply:not([hidden]) textarea'))?.focus({ preventScroll: true });
});
document.getElementById('board-new').addEventListener('click', () => openNewDialog());
function centerOn(key) {
  const r = canvasEl.getBoundingClientRect();
  const c = cardRect(key);
  board.view.x = r.width / 2 - (c.x + c.w / 2) * board.view.z;
  board.view.y = r.height / 2 - (c.y + c.h / 2) * board.view.z;
  applyView();
  saveBoard();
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
  drawOverlaps();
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

// ---- frames: named areas that group cards ---------------------------------------------

function drawFrames() {
  const keep = new Set();
  for (const f of board.frames) {
    keep.add(f.id);
    let el = worldEl.querySelector(`.frame[data-id="${f.id}"]`);
    if (!el) {
      el = document.createElement('div');
      el.className = 'frame';
      el.dataset.id = f.id;
      el.innerHTML = '<div class="frame-head"><span class="frame-name"></span></div><span class="frame-resize" title="Drag to resize"></span>';
      worldEl.insertBefore(el, linksEl); // behind the lines and the cards
    }
    el.style.left = `${f.x}px`; el.style.top = `${f.y}px`;
    el.style.width = `${f.w}px`; el.style.height = `${f.h}px`;
    el.classList.toggle('selected', selected?.type === 'frame' && selected.id === f.id);
    const name = el.querySelector('.frame-name');
    if (!name.isContentEditable) name.textContent = f.name || 'Untitled';
    el.querySelector('.frame-head').title = 'Drag to move the frame and the cards in it · double-click to rename · right-click for more';
  }
  worldEl.querySelectorAll('.frame').forEach((el) => { if (!keep.has(el.dataset.id)) el.remove(); });
}
function cardsInFrame(f) {
  return Object.keys(board.cards).filter((k) => {
    if (!worldEl.querySelector(`.card[data-key="${CSS.escape(k)}"]`)) return false;
    const r = cardRect(k);
    const cx = r.x + r.w / 2; const cy = r.y + r.h / 2;
    return cx > f.x && cx < f.x + f.w && cy > f.y && cy < f.y + f.h;
  });
}
// A frame's box around some cards: room for its name on top.
function boundsAround(keys) {
  const rs = keys.map(cardRect);
  const minX = Math.min(...rs.map((r) => r.x)); const minY = Math.min(...rs.map((r) => r.y));
  const maxX = Math.max(...rs.map((r) => r.x + r.w)); const maxY = Math.max(...rs.map((r) => r.y + r.h));
  return { x: minX - 24, y: minY - 52, w: maxX - minX + 48, h: maxY - minY + 76 };
}
function addFrame(at, around) {
  const f = around && around.length ? boundsAround(around) : { x: Math.round(at.x - 40), y: Math.round(at.y - 30), w: 620, h: 380 };
  f.id = `f${Date.now().toString(36)}`;
  f.name = '';
  board.frames.push(f);
  saveBoard();
  drawFrames();
  renameFrame(f.id);
}
function renameFrame(id) {
  const f = board.frames.find((x) => x.id === id);
  const name = worldEl.querySelector(`.frame[data-id="${id}"] .frame-name`);
  if (!f || !name) return;
  name.contentEditable = 'true';
  name.textContent = f.name;
  name.dataset.placeholder = 'Name this frame, e.g. Auth refactor';
  name.focus();
  document.getSelection().selectAllChildren(name);
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    name.contentEditable = 'false';
    if (save) f.name = name.textContent.replace(/\s+/g, ' ').trim().slice(0, 60);
    name.textContent = f.name || 'Untitled';
    saveBoard();
    canvasEl.focus({ preventScroll: true });
  };
  name.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  name.onblur = () => finish(true);
}
function removeFrame(id) {
  board.frames = board.frames.filter((f) => f.id !== id);
  if (selected?.id === id) selected = null;
  saveBoard();
  drawFrames();
}
function frameMenu(id, at) {
  const f = board.frames.find((x) => x.id === id);
  if (!f) return;
  openMenu(at, [
    { label: 'Rename', hint: 'Double-click', run: () => renameFrame(id) },
    { label: 'Fit to its cards', run: () => {
      const ks = cardsInFrame(f);
      if (!ks.length) return;
      Object.assign(f, boundsAround(ks));
      saveBoard(); drawFrames();
    } },
    { label: 'Start all in this frame', title: 'Resume every session in this frame that is not running', run: async () => {
      for (const k of cardsInFrame(f)) {
        if (isRunning(k) || !sessions.find((x) => x.key === k)?.exists) continue;
        await ensureStarted(k);
        await new Promise((r) => setTimeout(r, 600)); // stagger, so several Claudes don't start at once
      }
    } },
    '-',
    { label: 'Delete frame', hint: 'Del', danger: true, title: 'The cards in it stay on the board.', run: () => removeFrame(id) },
  ]);
}

// ---- warning lines: two sessions editing the same files ---------------------------------

async function refreshOverlaps() {
  if (mode !== 'board') return;
  const keys = [...worldEl.querySelectorAll('.card')].map((c) => c.dataset.key);
  const res = keys.length > 1 ? await deck.overlaps(keys) : [];
  const before = JSON.stringify(overlaps);
  overlaps = res || [];
  if (JSON.stringify(overlaps) !== before) drawLinks();
}
setInterval(() => { if (mode === 'board' && document.hasFocus()) refreshOverlaps(); }, 15000);

function drawOverlaps() {
  linksEl.querySelectorAll('path.clash, path.clash-hit').forEach((p) => p.remove());
  worldEl.querySelectorAll('.clash-label').forEach((l) => l.remove());
  for (const o of overlaps) {
    if (!worldEl.querySelector(`.card[data-key="${CSS.escape(o.a)}"]`) || !worldEl.querySelector(`.card[data-key="${CSS.escape(o.b)}"]`)) continue;
    const a = cardRect(o.a); const b = cardRect(o.b);
    const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 }; const cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    // Only the stretch between the two cards' edges, so the badge sits in the gap and not on a card.
    const edge = (r, from, to) => {
      const dx = to.x - from.x; const dy = to.y - from.y;
      const t = Math.min(dx ? (r.w / 2) / Math.abs(dx) : Infinity, dy ? (r.h / 2) / Math.abs(dy) : Infinity, 1);
      return { x: from.x + dx * t, y: from.y + dy * t };
    };
    const p1 = edge(a, ca, cb); const p2 = edge(b, cb, ca);
    const d = `M${p1.x},${p1.y} L${p2.x},${p2.y}`;
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    path.setAttribute('class', 'clash');
    linksEl.insertBefore(path, linksEl.querySelector('path.link, path.link-hit'));
    const sa = sessions.find((s) => s.key === o.a); const sb = sessions.find((s) => s.key === o.b);
    const label = document.createElement('button');
    label.className = 'clash-label';
    label.dataset.a = o.a; label.dataset.b = o.b;
    label.textContent = `⚠ ${o.files.length} same file${o.files.length === 1 ? '' : 's'}`;
    label.title = `"${sa ? shortTitle(sa) : ''}" and "${sb ? shortTitle(sb) : ''}" both edited, and the changes aren't committed yet:\n`
      + o.files.slice(0, 12).map((f) => `  ${f.rel}`).join('\n') + (o.files.length > 12 ? `\n  …and ${o.files.length - 12} more` : '')
      + '\n\nThey may be overwriting each other. Click for details.';
    // Midway; nearer one end when a "Send context" arrow joins the same two cards.
    const along = board.links.some((l) => (l.from === o.a && l.to === o.b) || (l.from === o.b && l.to === o.a)) ? 0.3 : 0.5;
    label.style.left = `${p1.x + (p2.x - p1.x) * along}px`;
    label.style.top = `${p1.y + (p2.y - p1.y) * along}px`;
    worldEl.appendChild(label);
  }
}
function clashMenu(a, b, at) {
  const o = overlaps.find((x) => x.a === a && x.b === b);
  const sa = sessions.find((s) => s.key === a); const sb = sessions.find((s) => s.key === b);
  if (!o || !sa || !sb) return;
  const items = [{ label: `Both "${shortTitle(sa)}" and "${shortTitle(sb)}" edited:`, run: () => {} }];
  for (const f of o.files.slice(0, 10)) items.push({ label: `   ${f.rel}`, title: `${f.file}\nOpen in your editor`, run: () => deck.openEditor(a, f.file) });
  if (o.files.length > 10) items.push({ label: `   …and ${o.files.length - 10} more`, run: () => openChanges(a) });
  items.push('-',
    { label: `Changes by "${shortTitle(sa)}"`, run: () => openChanges(a) },
    { label: `Changes by "${shortTitle(sb)}"`, run: () => openChanges(b) });
  openMenu(at, items);
}

function renderBoard() {
  if (mode !== 'board') return;
  placeRunning();
  drawFrames();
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
  updateCounts();
}

// Called by the sidebar whenever a session's state changes.
function boardUpdate(key) {
  if (!isRunning(key)) dismissed.delete(key);
  if (mode !== 'board') return;
  const s = sessions.find((x) => x.key === key);
  const card = worldEl.querySelector(`.card[data-key="${CSS.escape(key)}"]`);
  if (!card && s && isRunning(key) && !dismissed.has(key)) { renderBoard(); return; }
  if (card && s) paintCard(card, s);
  updateCounts();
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
  const rects = keys.map(cardRect).concat(board.frames.map((f) => ({ x: f.x, y: f.y, w: f.w, h: f.h })));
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
  const view = e.target.closest('.card-screen');
  if (view && !e.ctrlKey && !e.metaKey && view.scrollHeight > view.clientHeight) return; // scroll the card's view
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
  worldEl.querySelectorAll('.frame').forEach((f) => f.classList.toggle('selected', sel?.type === 'frame' && f.dataset.id === sel.id));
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
  if (e.target.closest('.clash-label') || e.target.closest('.frame-name[contenteditable="true"]')) return; // handled on click / typing
  if (e.target.closest('.card button, .card textarea, .card-ask') || e.target.classList.contains('card-screen')) return; // the card's own controls (and its view's scrollbar)
  if (connectFrom) {
    // Connect mode: the next card clicked receives the connection.
    const from = connectFrom;
    endConnect();
    if (card && card.dataset.key !== from) addLink(from, card.dataset.key);
    return;
  }
  if (label || hit) {
    const id = (label || hit).dataset.link;
    select1({ type: 'link', id });
    return; // the label's menu opens on click (a menu opened on press would close on the same press)
  }
  // Track the drag on the window, not by capturing the pointer: capturing would make the
  // browser send the following click/double-click to the board instead of the card.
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
  } else if (!card && (e.target.closest('.frame-head') || e.target.closest('.frame-resize'))) {
    // Move a frame (with the cards in it), or resize it.
    const fel = e.target.closest('.frame');
    const f = board.frames.find((x) => x.id === fel.dataset.id);
    const resizing = !!e.target.closest('.frame-resize');
    const orig = { x: f.x, y: f.y, w: f.w, h: f.h };
    const inside = resizing ? [] : cardsInFrame(f).map((k) => ({ k, x: board.cards[k].x, y: board.cards[k].y }));
    move = (ev) => {
      if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 4) return;
      moved = true;
      const dx = Math.round((ev.clientX - start.x) / board.view.z); const dy = Math.round((ev.clientY - start.y) / board.view.z);
      if (resizing) { f.w = Math.max(240, orig.w + dx); f.h = Math.max(140, orig.h + dy); } else {
        f.x = orig.x + dx; f.y = orig.y + dy;
        for (const c of inside) {
          board.cards[c.k].x = c.x + dx; board.cards[c.k].y = c.y + dy;
          const el = worldEl.querySelector(`.card[data-key="${CSS.escape(c.k)}"]`);
          if (el) { el.style.left = `${c.x + dx}px`; el.style.top = `${c.y + dy}px`; }
        }
      }
      drawFrames();
      if (inside.length) drawLinks();
    };
    up = () => { if (moved) saveBoard(); else select1({ type: 'frame', id: f.id }); };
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
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    up(ev);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
});

canvasEl.addEventListener('click', (e) => {
  const btn = e.target.closest('.card button');
  if (btn && btn.dataset.key && btn.closest('.card-keys')) {
    deck.write(btn.closest('.card').dataset.key, KEYS[btn.dataset.key]);
    return;
  }
  if (btn && !btn.closest('.card-ask')) {
    const key = btn.closest('.card').dataset.key;
    if (btn.classList.contains('card-more')) { select1({ type: 'card', id: key }); cardMenu(key, btn); return; }
    if (btn.classList.contains('card-expand')) { board.cards[key].big = !board.cards[key].big; saveBoard(); renderBoard(); return; }
    const act = btn.dataset.act;
    if (act === 'open') openFromBoard(key);
    if (act === 'changes') openChanges(key);
    if (act === 'connect') startConnect(key);
    if (act === 'run') {
      if (isRunning(key)) deck.stop(key);
      else ensureStarted(key);
    }
    return;
  }
  const label = e.target.closest('.link-label');
  if (label) linkMenu(label.dataset.link, label);
  const clash = e.target.closest('.clash-label');
  if (clash) clashMenu(clash.dataset.a, clash.dataset.b, clash);
});
canvasEl.addEventListener('dblclick', (e) => {
  const head = e.target.closest('.frame-head');
  if (head && !e.target.closest('.card')) { renameFrame(head.parentElement.dataset.id); return; }
  const card = e.target.closest('.card');
  if (card && !e.target.closest('.port, button, textarea, .card-ask')) openFromBoard(card.dataset.key, e.ctrlKey || e.metaKey);
});

canvasEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const card = e.target.closest('.card');
  const link = e.target.closest('.link-label, .link-hit');
  if (link) { select1({ type: 'link', id: link.dataset.link }); linkMenu(link.dataset.link, { x: e.clientX, y: e.clientY }); return; }
  if (card) { select1({ type: 'card', id: card.dataset.key }); cardMenu(card.dataset.key, { x: e.clientX, y: e.clientY }); return; }
  const clash = e.target.closest('.clash-label');
  if (clash) { clashMenu(clash.dataset.a, clash.dataset.b, { x: e.clientX, y: e.clientY }); return; }
  const fhead = e.target.closest('.frame-head, .frame-resize');
  if (fhead) { const id = fhead.parentElement.dataset.id; select1({ type: 'frame', id }); frameMenu(id, { x: e.clientX, y: e.clientY }); return; }
  const at = toWorld(e.clientX, e.clientY);
  openMenu({ x: e.clientX, y: e.clientY }, [
    { label: 'New frame here', title: 'A named area to group related sessions. Moving the frame moves the cards in it.', run: () => addFrame(at) },
    '-',
    { label: 'Fit everything in view', run: fitBoard },
    { label: 'Tidy up: arrange in a grid', run: tidyBoard },
  ]);
});

canvasEl.addEventListener('keydown', (e) => {
  if (e.target.closest('textarea, input, [contenteditable="true"]')) return;
  if (e.key === 'Escape') { if (connectFrom) endConnect(); select1(null); return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
    e.preventDefault();
    if (selected.type === 'link') removeLink(selected.id);
    else if (selected.type === 'frame') removeFrame(selected.id);
    else removeCard(selected.id);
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
  refreshOverlaps();
  select1({ type: 'card', id: key });
});

// ---- card + connection actions -------------------------------------------------------

let connectFrom = null;
function startConnect(key) {
  connectFrom = key;
  canvasEl.classList.add('connecting');
  const s = sessions.find((x) => x.key === key);
  status(`Click the card that should get "${s ? shortTitle(s) : ''}"'s context · Esc to cancel`);
  renderBoard();
}
function endConnect() {
  connectFrom = null;
  canvasEl.classList.remove('connecting');
  status('');
  renderBoard();
}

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
  keys.forEach((k, i) => { board.cards[k] = { ...board.cards[k], x: 40 + (i % 4) * (CARD_W + 50), y: 40 + Math.floor(i / 4) * 300 }; });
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
  items.push('-', { label: 'New frame around this card', run: () => addFrame(null, [key]) });
  items.push({ label: 'Remove from board', hint: 'Del', title: 'Only takes the card off the board. The session keeps running.', run: () => removeCard(key) });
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
