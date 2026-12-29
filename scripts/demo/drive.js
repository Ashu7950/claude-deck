'use strict';
// Runs inside SessionLookout (electron --require): plays the demo in the real window, with
// real clicks, and saves every frame. record.sh turns the frames into a video and a GIF.
const { app, BrowserWindow, net } = require('electron');
const fs = require('fs');
const path = require('path');
const [W, H, STRIP] = [1120, 700, 54]; // STRIP: the caption bar added under the app
const OUT = process.env.DEMO_FRAMES;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
net.fetch = async () => ({ ok: false }); // no update check while recording

app.whenReady().then(async () => {
  let w; while (!(w = BrowserWindow.getAllWindows()[0])) await sleep(50);
  w.setContentSize(W, H + STRIP);
  const wc = w.webContents;
  const ev = (js) => wc.executeJavaScript(js);
  while (!(await ev(`typeof sessions !== 'undefined' && sessions.length === 4 && typeof board !== 'undefined'`).catch(() => false))) await sleep(100);

  await sleep(1000); await ev(`endTour(); 0`); // the first-run tour opens by itself
  // Same start every time: tour done, the four cards laid out, two of them in a frame.
  await ev(`(() => {
    const at = [[50, 75], [500, 75], [50, 390], [500, 390]];
    sessions.forEach((s, i) => { board.cards[s.key] = { x: at[i][0], y: at[i][1] }; });
    board.frames.push({ id: 'demo', x: 26, y: 23, w: 798, h: 275, name: 'Gift cards' });
    saveBoard();
    document.hasFocus = () => true;
    document.body.style.height = '${H}px';
    const css = document.createElement('style');
    css.textContent = \`
      .demo { position: fixed; margin: 0; border: 0; padding: 0; inset: auto; overflow: visible; background: none; pointer-events: none; }
      #demo-cursor { left: 0; top: 0; }
      #demo-cursor.down svg { transform: scale(.82); }
      #demo-cursor.down::before { content: ''; position: absolute; left: -13px; top: -13px; width: 30px; height: 30px; border-radius: 50%; background: rgba(79,163,224,.45); }
      #demo-caption { left: 0; right: 0; bottom: 0; width: 100%; height: ${STRIP}px; box-sizing: border-box; border-top: 1px solid #3a3a3a; background: #111; color: #fff;
        font: 600 19px Ubuntu, 'Segoe UI', sans-serif; display: grid; place-items: center; }
      #demo-caption span { transition: opacity .25s; }
      #demo-end { inset: 0; width: 100%; height: 100%; max-width: none; max-height: none; background: #151515; color: #fff; display: none; place-content: center; text-align: center; font: 20px Ubuntu, 'Segoe UI', sans-serif; opacity: 0; transition: opacity .5s; }
      #demo-end:popover-open { display: grid; }
      #demo-end b { font-size: 46px; } #demo-end p { margin: 14px 0 0; } #demo-end .dim { color: #9a9a9a; font-size: 16px; } #demo-end .url { color: #6cb6ff; }\`;
    document.head.append(css);
    const put = (id, html) => { const e = document.createElement('div'); e.id = id; e.className = 'demo'; e.popover = 'manual'; e.innerHTML = html; document.body.append(e); return e; };
    put('demo-end', '<b>SessionLookout</b><p>Keep watch over all your Claude Code sessions.</p><p class="dim">Free and open source, for Linux and Windows</p><p class="url">github.com/Ashu7950/session-lookout</p><p class="dim" style="margin-top:40px">Demo project. Claude\\'s replies are scripted.</p>');
    put('demo-caption', '<span></span>').showPopover();
    const c = put('demo-cursor', '<svg width="22" height="28" viewBox="0 0 22 28"><path d="M2 2v20l5.2-4.6 3.4 8 3.8-1.6-3.4-7.8H18z" fill="#fff" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/></svg>');
    c.showPopover();
    // Popovers opened last are on top, also above dialogs.
    window.demoTop = () => { for (const id of ['demo-caption', 'demo-cursor']) { const e = document.getElementById(id); e.hidePopover(); e.showPopover(); } };
    window.demoSay = (t) => { const s = document.querySelector('#demo-caption span'); s.style.opacity = 0; setTimeout(() => { s.textContent = t; s.style.opacity = 1; }, 250); };
    return load();
  })()`);

  // ---- hands ----
  let at = { x: 640, y: 420 };
  const send = (type, more = {}) => wc.sendInputEvent({ type, x: Math.round(at.x), y: Math.round(at.y), ...more });
  const point = () => ev(`document.getElementById('demo-cursor').style.transform = 'translate(${at.x}px, ${at.y}px)'; 0`);
  async function moveTo(p, ms = 700, more = {}) {
    const from = at; const t0 = Date.now();
    for (;;) {
      const t = Math.min(1, (Date.now() - t0) / ms); const e = t < 0.5 ? 2 * t * t : 1 - ((2 - 2 * t) ** 2) / 2;
      at = { x: from.x + (p.x - from.x) * e, y: from.y + (p.y - from.y) * e };
      send('mouseMove', more); await point();
      if (t === 1) break;
      await sleep(16);
    }
  }
  // The middle of an element, found by selector (and text).
  async function find(sel, text = '') {
    for (let i = 0; i < 100; i++) {
      const p = await ev(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.offsetParent !== null && x.textContent.includes(${JSON.stringify(text)}));
        if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if (p) return p;
      await sleep(100);
    }
    throw new Error(`demo: nothing matches ${sel} ${text}`);
  }
  const press = async (down) => { await ev(`document.getElementById('demo-cursor').classList.toggle('down', ${down}); 0`); };
  async function click(sel, text, modifiers = []) {
    await moveTo(await find(sel, text)); await sleep(150);
    await press(true); send('mouseDown', { button: 'left', clickCount: 1, modifiers }); await sleep(110);
    send('mouseUp', { button: 'left', clickCount: 1, modifiers }); await press(false);
  }
  const key = (i) => ev(`sessions[${i}].key`);
  async function type(i, text) {
    const k = JSON.stringify(await key(i));
    for (const ch of text) { await ev(`views.get(${k}).term.input(${JSON.stringify(ch)}); 0`); await sleep(38); }
    await sleep(350); await ev(`views.get(${k}).term.input('\\r'); 0`);
  }
  const until = async (js, ms = 30000) => { const t0 = Date.now(); while (!(await ev(js))) { if (Date.now() - t0 > ms) throw new Error(`demo: waited too long for ${js}`); await sleep(100); } };
  const say = (t) => ev(`demoSay(${JSON.stringify(t)}); 0`);
  const card = (i) => `document.querySelectorAll('.card')[${i}]`;
  const screen = (i, text) => `screenLines(sessions[${i}].key).join(' ').replace(/\\s+/g, ' ').includes(${JSON.stringify(text)})`;

  // ---- camera ----
  let rolling = true; let last = null; const list = []; const t0 = Date.now();
  const camera = (async () => {
    while (rolling) {
      const t = Date.now() - t0; const png = (await wc.capturePage()).toPNG();
      if (!last || !png.equals(last)) { const f = path.join(OUT, `${String(list.length).padStart(5, '0')}.png`); await fs.promises.writeFile(f, png); list.push({ f, t }); last = png; }
      await sleep(Math.max(0, 66 - (Date.now() - t0 - t)));
    }
  })();
  const mark = (name) => console.log('DEMO', ((Date.now() - t0) / 1000).toFixed(1), name);

  // ---- the story ----
  await point();
  await say('Bean Street sells coffee online. Four services, one Claude session for each.');
  await sleep(3200);

  mark('open'); await say('Click a session and it picks up where you left off.');
  await click('.item', 'Gift card API'); await sleep(2200);
  await type(0, 'Yes please, add the endpoint'); await sleep(1200);

  mark('beside'); await say('Need two at once? Ctrl+click opens another beside it.');
  await click('.item', 'Fix double refunds', ['control']); await sleep(1800);
  await type(2, 'Great, go ahead and fix it'); await sleep(2600);

  mark('board'); await say('The board shows them all. Blue is working, orange is waiting for you.');
  await click('#view-toggle button', 'Board');
  await until(`statusOf(sessions[0]).cls === 'attention'`); await sleep(1800);

  mark('answer'); await say('Claude has a question. Answer it right there.');
  await click('#board-next'); await sleep(2600);
  await type(0, 'Yes, keep the rest on the card'); await until(screen(0, 'for next time'));
  await until(`views.get(sessions[0].key).state === 'ready'`); await sleep(300);
  await click('#peek-close'); await sleep(300); await click('#board-fit'); await sleep(500);

  mark('connect'); await say('The checkout page needs what this session knows. Connect the two…');
  const port = await ev(`(() => { const r = ${card(0)}.querySelector('.port').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await moveTo(port); await press(true); send('mouseDown', { button: 'left', clickCount: 1 }); await sleep(150);
  await moveTo(await find('.card', 'Gift card checkout'), 1000, { modifiers: ['leftButtonDown'] }); await sleep(250);
  send('mouseUp', { button: 'left', clickCount: 1 }); await press(false); await sleep(900);
  await say('…and send its context over. No copy and paste.');
  await click('.link-label'); await sleep(900);
  await click('#menu *', 'Send "'); await until(screen(1, 'read it before we continue')); await sleep(1800);
  await type(1, 'Build the gift card box'); await sleep(4200);
  await click('#peek-close'); await sleep(2400);

  mark('changes'); await say('See exactly what each session changed.');
  await click('.card:first-of-type [data-act="changes"], .card [data-act="changes"]');
  await sleep(300); await ev('demoTop(); 0'); await sleep(2200);
  await click('#ch-files li', 'routes.js'); await sleep(2600);

  mark('end'); await ev(`document.getElementById('demo-end').showPopover(); setTimeout(() => { document.getElementById('demo-end').style.opacity = 1; }, 30); 0`);
  await sleep(4200);

  rolling = false; await camera;
  const end = Date.now() - t0;
  // ffmpeg's list of frames, each with how long it stays on screen.
  fs.writeFileSync(path.join(OUT, 'frames.txt'), list.map((x, i) => `file '${x.f}'\nduration ${(((list[i + 1] || { t: end }).t - x.t) / 1000).toFixed(3)}`).join('\n') + `\nfile '${list[list.length - 1].f}'\n`);
  console.log(`DEMO recorded ${list.length} frames, ${(end / 1000).toFixed(1)} s`);
  app.exit(0);
}).catch((e) => { console.error('DEMO failed:', e.message); app.exit(1); });
