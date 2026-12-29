'use strict';
// SessionLookout was called "Claude Deck" up to 0.3.7 and kept its files in two folders.
// On the first start they're copied into SessionLookout's own folder. The old ones are
// left as they are, as a backup.
const fs = require('fs');
const path = require('path');

const MARK = 'copied-from-claude-deck.txt';

// Is the old app still open? Copying under it could miss changes, and both apps could
// then run the same session.
function oldAppRunning(oldData) {
  if (process.platform === 'win32') { // Chromium holds this file open while it runs
    try { fs.closeSync(fs.openSync(path.join(oldData, 'lockfile'), 'r+')); return false; } catch (e) { return e.code !== 'ENOENT'; }
  }
  let pid = 0;
  try { pid = Number(fs.readlinkSync(path.join(oldData, 'SingletonLock')).split('-').pop()); } catch { return false; }
  if (!pid) return false;
  try { return /electron|claude-deck/i.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')); } catch { return false; } // left over from a crash
}

// -> '' (nothing to do), 'running' (quit the old app first) or 'copied'. Throws if a copy
// fails; it's then done again from the start next time.
function migrate({ oldData, oldConf, data }) {
  if (['sessions.conf', 'settings.json', MARK].some((f) => fs.existsSync(path.join(data, f))) && !fs.existsSync(path.join(data, `${MARK}.partial`))) return '';
  const jobs = [
    [path.join(oldConf, 'sessions.conf'), 'sessions.conf'],
    [path.join(oldConf, 'prompts.json'), 'prompts.json'],
    [path.join(oldConf, 'handoffs'), 'handoffs'],
    [path.join(oldData, 'Local Storage'), 'Local Storage'], // board, layout, colours
    [path.join(oldData, 'settings.json'), 'settings.json'],
  ].filter(([from]) => fs.existsSync(from));
  if (!jobs.length) return '';
  if (oldAppRunning(oldData)) return 'running';
  fs.mkdirSync(data, { recursive: true });
  const partial = path.join(data, `${MARK}.partial`);
  fs.writeFileSync(partial, '');
  for (const [from, name] of jobs) {
    const to = path.join(data, name);
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(fs.realpathSync(from), to, { recursive: true, preserveTimestamps: true });
  }
  const notes = path.join(data, 'handoffs');
  if (fs.existsSync(notes)) { // private from 0.3.6 on; older ones weren't
    fs.chmodSync(notes, 0o700);
    for (const f of fs.readdirSync(notes)) fs.chmodSync(path.join(notes, f), 0o600);
  }
  fs.writeFileSync(path.join(data, MARK), `Copied on ${new Date().toISOString()} from:\n${oldConf}\n${oldData}\nThose folders are no longer used by SessionLookout.\n`);
  fs.unlinkSync(partial);
  return 'copied';
}

module.exports = { migrate, oldAppRunning };
