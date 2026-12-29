#!/usr/bin/env bash
# Records the demo: scripts/demo/record.sh -> docs/demo.mp4 and docs/demo.gif (takes about 2 minutes).
# Nothing opens on your screen, and your own sessions and settings aren't touched. Needs ffmpeg, git and node.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/lookout-demo.XXXXXX"); trap '[ -n "${KEEP:-}" ] || rm -rf "$T"' EXIT
mkdir -p "$T/frames" "$T/home/.config/SessionLookout" "$REPO/docs"
# The project: a folder with its own git repo per service, and a saved Claude conversation for each.
HOME=$T/home node - "$HERE/story.js" "$T" <<'JS'
const fs = require('fs'); const path = require('path'); const { execFileSync } = require('child_process');
const [, , story, T] = process.argv; const conf = [];
for (const s of require(story)) {
  const dir = path.join(T, 'home', 'beanstreet', s.dir);
  for (const [f, text] of Object.entries(s.files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', ...a], { stdio: 'ignore' });
  git('init'); git('checkout', '-b', 'main'); git('add', '.'); git('commit', '-m', 'Start');
  const store = path.join(T, 'home', '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, `${s.sid}.jsonl`), s.history.map(([who, text]) => `${JSON.stringify(who === 'you'
    ? { type: 'user', cwd: dir, message: { role: 'user', content: text } }
    : { type: 'assistant', cwd: dir, message: { role: 'assistant', model: 'demo', content: [{ type: 'text', text }], usage: { input_tokens: s.used, output_tokens: 400 } } })}\n`).join(''));
  conf.push(`${s.title} | ~/beanstreet/${s.dir} | ${s.sid}`);
}
fs.writeFileSync(path.join(T, 'home', '.config', 'SessionLookout', 'sessions.conf'), `${conf.join('\n')}\n`);
fs.writeFileSync(path.join(T, 'home', '.config', 'SessionLookout', 'settings.json'), '{"notifications":false}');
JS
env -u CLAUDE_CONFIG_DIR -u DBUS_SESSION_BUS_ADDRESS HOME="$T/home" SESSION_LOOKOUT_USER_DATA="$T/home/.config/SessionLookout" SESSION_LOOKOUT_CONF="$T/home/.config/SessionLookout/sessions.conf" \
  SESSION_LOOKOUT_CLAUDE="$HERE/claude" DEMO_FRAMES="$T/frames" \
  timeout 150 "$REPO/node_modules/electron/dist/electron" --ozone-platform=headless --require "$HERE/drive.js" "$REPO" 2>&1 | grep DEMO
IN=(-loglevel error -y -f concat -safe 0 -i "$T/frames/frames.txt")
ffmpeg "${IN[@]}" -threads 4 -vf "fps=30,format=yuv420p" -c:v libx264 -crf 20 -preset medium -movflags +faststart "$REPO/docs/demo.mp4"
ffmpeg "${IN[@]}" -threads 4 -vf "fps=8,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" "$REPO/docs/demo.gif"
ls -lh "$REPO/docs"; [ -z "${KEEP:-}" ] || echo "kept: $T"
