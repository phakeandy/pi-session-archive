# pi-session-archive

Archive [pi](https://pi.dev) sessions **without deleting them**, from a vim-like
agent view that keeps the active list small.

Pi's session picker scans a directory. So the only archive mechanism that stays
consistent with every pi surface — `/resume`, `--continue`, `-r` — is to *move
the file out of that directory*. That is what this extension does, the same way
Codex CLI moves rollouts into `~/.codex/archived_sessions/`.

> **Status:** the archive engine is implemented and tested. The agent view (TUI)
> is in progress — see [Roadmap](#roadmap).

## Install

Not installable yet: this release ships the tested archive engine only. The
`/agents` view lands in the next commit and adds the `pi` manifest, after a
tmux-driven smoke test. Watch the repo, or read [Roadmap](#roadmap).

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
└── session-archive-journal.jsonl                          ← audit log + undo stack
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

## Keymap (planned, vim-like)

Following [pi-context-view](https://github.com/dimk90/pi-context-view)'s reading
of pi's own UI rules: bordered frame, accent cursor without a selection
background, `j`/`k` navigation, `/` for a real `Input` filter so printable keys
stay free for actions.

| Key | Action |
| --- | --- |
| `j` `k` `↓` `↑` | move |
| `PgUp`/`PgDn`, `ctrl+u`/`ctrl+d`, `Home`/`End` | page / jump |
| `⏎` | open the session |
| `a` | archive the selected session |
| `u` | undo the last archive batch |
| `ctrl+l` | archive every **completed** session (confirmed) |
| `d` | delete a session (pi's own confirmation, not archive) |
| `r` | rename |
| `/` | filter |
| `s` | cycle sort |
| `tab` | current folder / all folders |
| `i` | focus the composer (type a task for a new session) |
| `c` | copy `pi --session <path>` |
| `q` `esc` | close |

Sections are grouped headings inside one list — not a dashboard: `Needs input`,
`Working`, `Completed`, `Archived`.

## Roadmap

- [x] Archive engine: transactional batches, undo journal, safety guards.
- [ ] `pi agents` view over `ctx.ui.custom()`, vim keymap, sections, composer.
- [ ] Left arrow on an empty editor opens the view.
- [ ] Live sections via heartbeat files `~/.pi/agent/live/<id>.json`
      (`agent_start` / `agent_settled` / `ui_prompt_*`), dead pids reaped.
- [ ] Spawn a session from the composer in tmux / Herdr.

## Development

Tests need no dependencies; `node --test test/` runs them. The listing test
imports pi itself and is skipped unless the package resolves — point
`PI_SESSION_ARCHIVE_PI_ENTRY` at a `dist/index.js` to run it from a checkout.

```bash
node --test test/
```

## License

MIT
