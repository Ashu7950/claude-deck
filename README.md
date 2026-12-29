# SessionLookout

Keep watch over all your [Claude Code](https://docs.claude.com/en/docs/claude-code) sessions in one window: a side panel lists them, a click resumes one, and you can watch up to four side by side.

![SessionLookout demo: four services of a coffee shop, a Claude session for each](docs/demo.gif)

[Watch it as a video](docs/demo.mp4) (71 seconds, sharper). The project is made up and Claude's replies are scripted; the app is the real one.

- **Side panel** grouped by project folder, each session with its own colour
- **Status at a glance**: blue = working · green = idle · orange = finished while you were elsewhere · hollow = not started
- **Split view**: Ctrl+click (or ⧉) to show a session beside the current one, up to 4 (2 side by side, 3 = one tall + two stacked, 4 = 2×2)
- **Finds your sessions, grouped by project**: every Claude session from the last 7 days shows up under its project folder — pinned ones first (in your order), then the 3 newest others with their age, the rest behind *+N more*. Click a project heading to collapse it. Pin (or rename) a session to keep it permanently. Sessions changed in the last few minutes are marked *active elsewhere?* and ask before opening, so you don't run one conversation in two places
- **Filter box** at the top of the sidebar (Ctrl+Shift+F): type part of a title or project name; Enter opens the first match, Esc clears
- **New sessions** from the app (`+`, or the `+` on a folder heading), saved so they resume next time
- **Notifications**: when a session finishes while you're in another app or looking at another session, you get a desktop notification; click it to jump there. The taskbar/dock shows how many are waiting
- **Restore last workspace**: SessionLookout remembers which sessions were running and your pane layout; on the next launch one click brings them all back
- **Quick switcher**: Ctrl+Shift+K (or 🔍), type a few letters, Enter (Shift+Enter opens it beside)
- **Git branch** on each project heading
- **Several Claude accounts**: if you keep accounts in separate config folders (`~/.claude`, `~/.claude-work`… used through `CLAUDE_CONFIG_DIR`), SessionLookout finds them all, lists sessions from every account, starts each one as its own account, and asks which account a new session should use. Each session shows a small account tag. Folders elsewhere: set `SESSION_LOOKOUT_ACCOUNTS` to a list of paths
- **Changes** (on a pane, or Ctrl+Shift+G): the files this session edited, with their uncommitted diff, plus the repo's other uncommitted changes listed separately (shell commands and other sessions aren't tracked per session). Double-click a file or a diff line to open it in your editor
- **Open code** (Ctrl+Shift+E): opens the session's folder in your editor — VS Code, Cursor, Windsurf, Zed, VSCodium, Sublime or IntelliJ, whichever is found first; else the file manager. `"editor": "/path/to/command"` in the app's `settings.json` picks a different one
- **Continued elsewhere?** If a session running here is resumed and continued in another terminal, its pane shows a bar: what's on screen is out of date, and typing there would mix the two. **Reload latest** restarts it from the newest saved conversation
- **Drag a session** from the sidebar onto a pane's left or right half to open it on that side (or drag a visible one to move it); onto the empty area to open it
- **Right-click a session**: Rename (F2), Remove from list (Delete — hides it from the sidebar; the conversation is kept and comes back if you use it again), Open beside, Changes, Open code, Stop. Renaming a Recent session pins it under the new name
- **Resizable sidebar**: drag its right edge (180–520 px, remembered); double-click the edge to reset
- **Context meter** on each pane: how full the session's context window is; amber from 70 %, red from 90 % — time to `/compact`
- **Saved prompts**: ⚡ on a pane or Alt+1…9 inserts one into Claude's prompt — it's never sent until you press Enter. Edit them from ⚡ → *Edit prompts…* (stored in `prompts.json` next to `sessions.conf`)
- **Tray + hotkey**: Ctrl+Alt+D shows/hides SessionLookout from anywhere. Closing the window keeps it (and your sessions) running in the tray; **Ctrl+Q** or *Quit* in the ⚙ / tray menu really exits. ⚙ also has *Start at login* and turns notifications off
- Sessions start only when you open them (or **Start all**); quitting ends them — Claude keeps the conversations

## Board view

A short tour of the main features opens on first launch; replay it from ⚙ → *Show the tour*.

Switch with **Workspace | Board** at the top of the sidebar, or **Ctrl+Shift+B**.

- Every running session is a card with a read-only view of its terminal (scroll it with the wheel; ⤢ makes it bigger), its state and context use. Cards waiting for you have an orange outline.
- **Double-click a card (or Open) and its real terminal pops up over the board.** Type, use /commands, answer Claude — it's the same terminal as in the workspace. Click outside or × to close it; *Open in workspace* moves to the workspace.
- **Buttons on every card:** Open, Start/Stop (without leaving the board), Changes, Connect, and ⋯ for the rest.
- **Toolbar:** *+ New session*; *N need you →* opens the next session waiting for you; how many are working.
- Drag cards to arrange them, drag the empty space to pan, scroll to pan, Ctrl+scroll to zoom, **Fit** to see everything. The layout is remembered.
- Drag any session from the sidebar onto the board to add it, even one that isn't running. Right-click → Remove from board takes it off; the session keeps running.
- Ctrl+double-click opens a card in the workspace, beside what's there.
- **Connect two sessions:** click Connect on a card, then the card that should get its context (or drag the ○ on a card's right edge onto it). The arrow A → B means B can take A's context.
- **Send context** on the arrow:
  - *Send* writes A's conversation (your messages and Claude's replies; tool calls and their output are left out; the most recent ~60k characters) to a file and puts `@that-file` into B's prompt.
  - *Summarise first, then send* has Claude write a short handover note from a copy of A (`claude -p --resume A --fork-session --no-session-persistence`, no tools; A is not changed). Takes a few seconds and some tokens.
  - B's terminal pops up with the line in its prompt. Nothing is sent until you add your ask and press Enter. If B isn't running it's started first.
- **Frames:** right-click empty space → *New frame here*, or right-click a card → *New frame around this card*. Name it (double-click the name to rename). Dragging a frame's title moves the cards inside it; drag its corner to resize. Its menu has *Start all in this frame*. Delete removes only the frame.
- **Same-file warning:** an orange dotted line joins two sessions on the board that both edited a file that still has uncommitted changes (or isn't in git). Click its badge to see the files and open them or either session's Changes. It goes away once the changes are committed.
- Handover files are kept in `handoffs/` next to `sessions.conf` and removed after 30 days.

## Install

Download from the [Releases](../../releases) page.

| System | File |
|---|---|
| Windows 10 / 11 (64-bit) | `SessionLookout-Setup-x.y.z.exe` (installer) or `SessionLookout-Portable-x.y.z.exe` (no install) |
| Linux, any distro (Ubuntu 20.04+, Debian 11+, Fedora…) | `SessionLookout-x.y.z-x86_64.AppImage` — `chmod +x` it and run |
| Debian / Ubuntu | `session-lookout_x.y.z_amd64.deb` — `sudo apt install ./session-lookout_*.deb` |

You need Claude Code installed and signed in (`claude` works in a terminal). Windows 7 / 8 / 8.1 are not supported by Electron or by Claude Code.

### Coming from Claude Deck?

SessionLookout is the new name of Claude Deck (0.3.7 and earlier). Quit Claude Deck, then open SessionLookout: your sessions, settings, saved prompts and board are copied over the first time. The old files stay where they are, as a backup. Your system sees two different apps, so uninstall Claude Deck afterwards.

## Your session list

`~/.config/SessionLookout/sessions.conf` (on Windows `%APPDATA%\SessionLookout\sessions.conf`). The `+` button, the pin on Recent sessions and **Edit list** (rename, reorder, unpin) manage it for you; by hand it is one session per line:

```
# Title            | folder        | session id
API: auth refactor | ~/code/api    | 4f9c2a1e-…
Web: landing page  | ~/code/web    | latest
```

`latest` resumes the most recent session in that folder (`claude --continue`). Text before `:` in a title is dropped in the side panel, since sessions are already grouped by folder. A new session gets an id up front and starts with `claude --session-id <id> -n <title>`; afterwards it resumes with `--resume <id>`.

To find a session id: run `claude --resume` in the folder, or look in `~/.claude/projects/<folder>/` — each `<id>.jsonl` is one session.

In `sessions.conf` a 4th field names the account folder, e.g. `Fix login | ~/app | <id> | ~/.claude-work`. Without it, the account that has the session's file is used.

## Keys

| | |
|---|---|
| Ctrl+1…9 | go to session 1…9 |
| Ctrl+Shift+1…9 / Ctrl+click | open beside the current one |
| Ctrl+Tab / Ctrl+Shift+Tab | next / previous session |
| Ctrl+Shift+K | find a session |
| Ctrl+Shift+B | switch between workspace and board |
| Ctrl+Shift+F | filter the sidebar |
| Ctrl+Shift+G | changes made by the focused session |
| Ctrl+Shift+E | open the focused session's folder in your editor |
| Alt+1…9 | insert saved prompt 1…9 (not sent) |
| Ctrl+Alt+D | show / hide SessionLookout from anywhere |
| Ctrl+Q | quit (closing the window only hides it) |
| Ctrl+Shift+N | new session |
| Ctrl+Shift+W | close the focused pane (the session keeps running) |
| Ctrl+Shift+C / V | copy / paste |

## Develop

```sh
npm ci
npm start                 # run from source
npm run dist:linux        # AppImage + deb into dist/
npm run dist:win          # on Windows: installer + portable exe
```

Node 22. `node-pty` (the terminal) is a native module built against Node's stable N-API, so the build `npm ci` produces runs in Electron as is — no electron-rebuild step (which also fails with the g++ 9 of Ubuntu 20.04).

`SESSION_LOOKOUT_SELFTEST=1` starts the first listed session headless, prints its output and exits; CI uses it to check the packaged app on both systems. `SESSION_LOOKOUT_CONF` and `SESSION_LOOKOUT_CLAUDE` override the list file and the `claude` binary.

### Demo

`scripts/demo/record.sh` records `docs/demo.gif` and `docs/demo.mp4` again, for example after the look changes. The story is in `scripts/demo/story.js`. Nothing opens on your screen; it needs ffmpeg.

### Windows build on Linux (no CI)

`scripts/build-windows-local.sh [commit]` builds the installer and portable exe into `dist-windows/`, matching the GitHub Actions build: every installed file was verified byte-for-byte against CI's. It builds a clean copy of the commit, so commit your changes first.

### Releases

CI (`.github/workflows/build.yml`) builds and self-tests every push on Linux and Windows. Push a tag to publish a release:

```sh
npm version patch         # bumps package.json and tags vX.Y.Z
git push --follow-tags
```

Linux builds run in a Debian 11 container, so the app needs only glibc ≤ 2.31; `npm run check-glibc` enforces that for the native module.

## New versions

When the app starts, and once a day after that, it asks GitHub for the latest release and shows a small notice if there is one. Nothing is downloaded or installed by itself, and nothing about you or your sessions is sent. Turn it off in ⚙ → *Tell me about new versions*.

## Tests

`npm test` checks the session-file reading, the operating-system parts, and the real app window with a stand-in for Claude. It uses its own temporary home folder, so your sessions and settings aren't touched. The app test needs Linux with a display.

## License

[MIT](LICENSE)

---

SessionLookout is an independent project. It is not affiliated with, endorsed by or supported by Anthropic. Claude is a trademark of Anthropic.
