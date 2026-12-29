'use strict';
// A short welcome tour, shown once on first launch (again from ⚙ → Show the tour).
// Each step is a little card in the corner and an outline around the part it talks about;
// the app stays usable underneath.

const TOUR = [
  { title: 'Welcome to SessionLookout',
    text: 'All your Claude sessions in one window: no more opening terminals and typing resume. A quick tour of what\'s here; it takes a minute.' },
  { target: '#list', title: 'Your sessions',
    text: 'Sessions you\'ve used recently show up here by themselves, grouped by project. Click one to open it; it resumes where you left off.<br><br>'
      + 'The dot tells you the state: <b class="t-busy">blue</b> = working, <b class="t-att">orange</b> = finished and waiting for you. Right-click a session to rename, pin or remove it.' },
  { target: '#sidebar header .tools', title: 'Find and create',
    text: '<b>+</b> starts a new session in any folder. The magnifier finds a session by name (Ctrl+Shift+K). Ctrl+1…9 jumps straight to a session.' },
  { target: '#stage', title: 'Side by side',
    text: 'Drag a session from the list onto this area (or Ctrl+click it) to see two or more at once.<br><br>'
      + 'Each terminal\'s header shows how full its context is, <b>Changes</b> (the code that session edited) and <b>Open code</b> (its folder in your editor).' },
  { target: '#view-toggle', title: 'The board',
    text: 'Board shows every session as a card you can arrange. You see at a glance which ones need you; double-click a card to use its terminal right there.<br><br>'
      + 'Connect two cards to hand one session\'s context to the other.' },
  { target: '#settings', title: 'Settings',
    text: 'Notifications when a session finishes, keeping sessions running when the window is closed, start at login, and saved prompts.<br><br>You can replay this tour from here any time.' },
];

let tourStep = -1;
let tourEl = null;

function showTour() {
  if (!tourEl) {
    tourEl = document.createElement('div');
    tourEl.id = 'tour';
    tourEl.innerHTML = '<div class="tour-count"></div><h3></h3><p></p>'
      + '<div class="tour-buttons"><button type="button" class="tour-skip">Skip</button><span class="tour-gap"></span>'
      + '<button type="button" class="tour-back">Back</button><button type="button" class="tour-next primary">Next</button></div>';
    document.body.appendChild(tourEl);
    tourEl.querySelector('.tour-skip').addEventListener('click', endTour);
    tourEl.querySelector('.tour-back').addEventListener('click', () => tourGo(tourStep - 1));
    tourEl.querySelector('.tour-next').addEventListener('click', () => (tourStep === TOUR.length - 1 ? endTour() : tourGo(tourStep + 1)));
  }
  tourEl.hidden = false;
  tourGo(0);
}

function tourGo(i) {
  document.querySelector('.tour-target')?.classList.remove('tour-target');
  tourStep = Math.max(0, Math.min(TOUR.length - 1, i));
  const s = TOUR[tourStep];
  tourEl.querySelector('.tour-count').textContent = `${tourStep + 1} of ${TOUR.length}`;
  tourEl.querySelector('h3').textContent = s.title;
  tourEl.querySelector('p').innerHTML = s.text;
  tourEl.querySelector('.tour-back').hidden = tourStep === 0;
  tourEl.querySelector('.tour-skip').hidden = tourStep === TOUR.length - 1;
  tourEl.querySelector('.tour-next').textContent = tourStep === TOUR.length - 1 ? 'Done' : tourStep === 0 ? 'Show me' : 'Next';
  const t = s.target && document.querySelector(s.target);
  if (t && t.offsetParent !== null) t.classList.add('tour-target');
  tourEl.querySelector('.tour-next').focus();
}

function endTour() {
  document.querySelector('.tour-target')?.classList.remove('tour-target');
  if (tourEl) tourEl.hidden = true;
  tourStep = -1;
  localStorage.setItem('tourDone', '1');
}

document.addEventListener('keydown', (e) => {
  if (tourStep < 0 || !tourEl.contains(document.activeElement)) return;
  if (e.key === 'Escape') { e.preventDefault(); endTour(); }
  if (e.key === 'ArrowRight') tourGo(tourStep + 1);
  if (e.key === 'ArrowLeft') tourGo(tourStep - 1);
});

if (!localStorage.getItem('tourDone')) setTimeout(showTour, 800);
