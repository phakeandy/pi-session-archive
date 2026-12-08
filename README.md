# pi-session-archive

Archive [pi](https://pi.dev) sessions **without deleting them**, from a vim-like
agent view that keeps the active list small.

Pi's session picker scans a directory. So the only archive mechanism that stays
consistent with every pi surface — `/resume`, `--continue`, `-r` — is to *move
the file out of that directory*. That is what this extension does, the same way
Codex CLI moves rollouts into `~/.codex/archived_sessions/`.

## Install

```bash
pi install git:github.com/phakeandy/pi-session-archive
```

Or run it once without touching `settings.json`:

```bash
pi -e /path/to/pi-session-archive
```

Then type `/agents`.

### Why a command, not a shortcut

`/agents` needs an `ExtensionCommandContext` — that is where `switchSession` and
`newSession` live — and shortcut handlers do not get one. So the view is a command,
and pi's own keybinding conflict rules stay untouched. To open it from a key, wrap
the editor (`ctx.ui.setEditorComponent`) and dispatch the command text, which is how
`←` on an empty prompt is wired in the author's setup; see
[my-powerline](https://github.com/phakeandy/dotfiles/blob/main/pi/.pi/agent/extensions/my-powerline.ts).

## Why not an "archived ids" list?

DSH keeps a durable `archivedSessionIds` set and never moves logs. That works
because DSH owns its whole UI. Pi's picker reads the sessions directory directly
(`SessionManager.listAll()`), and an extension cannot inject a filter into it —
names that collide with built-in commands are even dropped from autocomplete.
A sidecar id list would therefore hide sessions from *this* view and from
nothing else. Moving files is the only approach that is consistent everywhere,
and it is also the fastest: fewer files to parse on every `/resume`.

## Where things go

```
~/.pi/agent/
├── sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl        ← active
├── session-archive/<encoded-cwd>/<timestamp>_<uuid>.jsonl ← archived (same name)
    └── journal.jsonl                                      ← audit log + undo stack
```

`session-archive/` is a sibling of `sessions/`, so `rename()` is atomic. Resume
an archived file directly with `pi --session <path>`, or restore it from the view.

## Safety

- **Never deletes.** Only `rename()` within one filesystem.
- **All-or-nothing batches.** Every move is preflighted (source exists, target
  free, same device); a failure mid-batch reverts what already moved.
- **Cross-device is refused** up front (`stat().dev`), never degraded into copy
  + delete.
- **Never overwrites.** An occupied archive target aborts the batch.
- **The archive is self-describing.** Even with a lost journal, `mv` the file
  back and nothing is gone; the journal is audit + undo only.
- **Torn journal tails are tolerated** (a write interrupted by a crash).
- Refuses files outside the sessions root and non-`.jsonl` paths.

## Keymap

Following [pi-context-view](https://github.com/dimk90/pi-context-view)'s reading of
pi's own UI rules: a full-width rule top and bottom instead of a box, accent
cursor without a selection background, `j`/`k` navigation, `/` for a real `Input`
filter so printable keys stay free for actions, and hints that only advertise
what the current state allows and drop whole units on a narrow terminal.

The view is a 100% overlay, so it owns the screen: pi's transcript, editor and
status bar are not visible behind it while it is open.

| Key | Action |
| --- | --- |
| `j` `k` `↓` `↑` | move |
| `PgUp`/`PgDn`, `ctrl+u`/`ctrl+d` | page |
| `g` `G`, `Home`/`End` | first / last row |
| `⏎` | open the session; on a working session, jump to its tmux pane instead (see below) |
| `a` | archive the selected session; on an archived row, restore it |
| `u` | undo the last archive batch |
| `ctrl+l` | archive every **completed** session in the current scope, behind a confirm |
| `i` | type a task for a new session (⏎ starts the session with the text in the editor, `esc` cancels) |
| `/` | filter by title or directory |
| `s` | newest first / oldest first |
| `[` `]` | jump to the previous / next group (`]` unfolds the archive) |
| `tab` | all folders / this folder (starts on this folder) |
| `q` `esc` | close (`esc` clears a kept filter first) |

Rows are grouped by what the session is doing right now — three sections, and
nothing else:

| Group | Meaning |
| --- | --- |
| `Working` | running, the agent is mid-turn; shows how long it has been working |
| `Completed` | everything that is not running |
| `Archived` | moved out of the sessions directory, folded by default |

The archive folds to a single header line (`ARCHIVED 6  ] open`) and unfolds when
you jump into it; leaving it folds it again. Archiving a session that is still
running is refused — its process would keep writing to a file the pickers can no
longer see.

Live state comes from heartbeats: each running pi with this extension writes
`<agentDir>/live/<pid>.json` (state, session file, cwd, work time, tmux pane) on
every state change and every 15 s. Readers drop files whose process is gone, so a
crash leaves nothing behind. A session running **without** this extension reports
as `Completed` — the honest answer, since nothing is reporting for it.

### Working rows open in tmux, not here

Two pi processes cannot usefully share one session: the second process reads the
file as it was when it opened, so it never sees the output the first one keeps
appending. Resuming a working session is therefore not an option. `⏎` on a
working row switches your tmux client to the pane that owns it, which is what you
wanted anyway. Outside tmux it refuses with `Live in pid 1234 · resuming here
would miss its output`.

### Listing is cached

`SessionManager.listAll()` re-parses every session file on every call (~900 ms for
470 sessions). This view keeps its own index — same parse, cached per file by
size and mtime, persisted to `session-archive/index.json` — so opening the view
costs readdir + stat: **~10 ms** cold-start-after-restart, ~7 ms warm, versus
~900 ms for the native scan. The index is also warmed in the background at
session start, so the first `/agents` does not pay even that.

A finished action flashes on the right end of the top border
(`─ [ Archived 1 · u to undo ] ─`) and expires on its own.

## Roadmap

- [x] Archive engine: transactional batches, undo journal, safety guards.
- [x] `/agents` view over `ctx.ui.custom()`: vim keymap, sections, flash, filter.
- [x] Working / completed / archived sections via heartbeats, with work time.
- [x] `⏎` on a working session jumps to its tmux pane.
- [x] Cached session index: the view opens in ~10 ms instead of ~900 ms.
- [x] Composer: `i` types a task, ⏎ starts a new session and seeds the real editor
      (so image paste, `@` completion and skill expansion still apply).
- [ ] Left arrow on an empty editor opens the view.
- [ ] Spawn a session from the composer in tmux / Herdr.
- [ ] Read tmux/Herdr panes to find sessions the extension did not start.

## Development

Tests need no dependencies; `node --test test/` runs them. The listing test
imports pi itself and is skipped unless the package resolves — point
`PI_SESSION_ARCHIVE_PI_ENTRY` at a `dist/index.js` to run it from a checkout.

```bash
node --test test/
```

The TUI is tested by driving a real pi instance, not by asserting strings:

```bash
# a throwaway agent dir with a handful of copied sessions
PI_CODING_AGENT_DIR=/tmp/sa/agent pi -e ./pi-session-archive
# tmux send-keys: i (compose) → ⏎ → new session with the text in the editor
#                 a (archive) → list shrinks to 7 and an Archived section appears
#                 u (undo)    → back to 8, files back under sessions/
#                 ctrl+l      → "Archive 6 sessions? y confirm" → y → completed archived
#                 ⏎ on a working row  → client switches to that session's tmux pane
#                 ⏎ on a completed row → switched to that session
#                 ]           → unfolds the archive; [ folds it back
```

## License

MIT
