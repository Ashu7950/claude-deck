'use strict';
// Runs inside SessionLookout (electron --require): drives the real window and prints what it saw.
const { app, BrowserWindow, net, shell } = require('electron');
let release = async () => ({ ok: true, json: async () => ({ tag_name: 'v99.0.0' }) }); // GitHub's answer
net.fetch = () => release();
const opened = []; shell.openExternal = async (u) => { opened.push(u); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  let w; while (!(w = BrowserWindow.getAllWindows()[0])) await sleep(100);
  const ev = (js) => w.webContents.executeJavaScript(js);
  const seen = {};
  const cls = (i) => ev(`statusOf(sessions[${i}]).cls`);
  const say = (i, t) => ev(`views.get(sessions[${i}].key).term.input(${JSON.stringify(t + '\r')}); 0`);
  while (!(await ev(`typeof sessions !== 'undefined' && sessions.length === 2`).catch(() => false))) await sleep(100);
  await ev(`localStorage.clear(); localStorage.setItem('tourDone', '1'); window.confirm = () => true; 0`);

  // One session is open in the workspace, the other is only started; then the board.
  await ev(`select(sessions[0].key); 0`); await sleep(1000);
  await ev(`setMode('board'); ensureStarted(sessions[1].key); 0`); await sleep(4000);
  seen.justStarted = [await cls(0), await cls(1)];
  await say(0, 'one'); await sleep(3500);
  seen.askedOnBoard = await cls(0);
  seen.button = await ev(`document.getElementById('board-next').hidden ? '' : document.getElementById('board-next').textContent`);
  seen.away = await ev(`isAway(sessions[0].key)`);
  // Its pop-up is what's on screen now: finishing there is not news, for the other one it is.
  await ev(`openPeek(sessions[1].key); 0`); await sleep(300);
  seen.popupTitle = await ev(`document.querySelector('#peek .pane-title').textContent`); // never opened in the workspace
  await ev(`openPeek(sessions[0].key); 0`); await sleep(300);
  await say(0, 'two'); await say(1, 'three'); await sleep(3500);
  seen.popup = [await cls(0), await cls(1)];
  await ev(`setMode('workspace'); 0`);
  seen.backInWorkspace = [await cls(0), await cls(1)];

  // Links, through xterm's own handler.
  const click = (u) => ev(`views.get(sessions[0].key).term.options.linkHandler.activate(null, ${JSON.stringify(u)}); 0`);
  await click('https://example.com/x'); await click('file:///etc/passwd'); await sleep(300);
  seen.opened = [...opened];

  // A failed save is reported and changes nothing.
  await ev(`window.__alert = ''; window.alert = (t) => { window.__alert = t; }; 0`);
  const fs = require('fs'); const conf = process.env.SESSION_LOOKOUT_CONF; const before = fs.readFileSync(conf, 'utf8');
  const rename = fs.renameSync; fs.renameSync = () => { throw new Error('no space left'); };
  await ev(`saveList([])`); fs.renameSync = rename;
  seen.failedSave = { told: /could not be saved/.test(await ev('window.__alert')), kept: fs.readFileSync(conf, 'utf8') === before };

  // New version: shown, hidden once closed, quiet when offline.
  const notice = async () => { await ev('checkUpdate()'); return ev(`document.getElementById('update').hidden ? '' : document.getElementById('update-text').textContent`); };
  seen.update = [await notice()];
  if (process.env.DECK_TEST_SHOT) { await ev(`load()`); await sleep(400); fs.writeFileSync(process.env.DECK_TEST_SHOT, (await w.webContents.capturePage()).toPNG()); }
  opened.length = 0; await ev(`document.getElementById('update-get').click(); 0`); await sleep(200); seen.updateLink = [...opened];
  await ev(`document.getElementById('update-close').click(); 0`); seen.update.push(await notice());
  release = async () => ({ ok: true, json: async () => ({ tag_name: 'v99.0.1' }) }); seen.update.push(await notice());
  release = async () => { throw new Error('offline'); }; seen.update.push(await notice());

  const h = await ev(`deck.handoff(sessions[0].key, 'snapshot')`);
  seen.handover = h.error || { file: (fs.statSync(h.file).mode & 0o777).toString(8), folder: (fs.statSync(require('path').dirname(h.file)).mode & 0o777).toString(8), text: fs.readFileSync(h.file, 'utf8').includes('<b>pasted</b>') };
  fs.writeFileSync(process.env.DECK_TEST_OUT, JSON.stringify(seen));
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
