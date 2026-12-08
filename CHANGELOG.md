# Changelog

## [1.0.0] - 2026-12-08

First public release.

A vim-like `/agents` view that archives pi sessions by moving their files out of
the sessions directory, so `/resume`, `--continue` and `-r` stay consistent, and
nothing is ever deleted.

**Sections**

- `Working` — the agent is mid-turn right now; shows how long it has been working
  (`12s`, `3m12s`, `1h04m`, `2d3h`), accumulated across turns.
- `Completed` — everything that is not running.
- `Archived` — folded to one header line, unfolded with `]`.

Sections come from per-process heartbeats (`<agentDir>/live/<pid>.json`), refreshed
on every state change and every 15 s; files left by a crash are reaped by the next
reader.

**Actions**

- `a` archive / restore one session, `ctrl+l` archive every completed session
  (confirmed), `u` undo the last batch.
- `⏎` opens a session; on a working one it switches your tmux client to the pane
  that owns it, because a second pi would only see the file as it was when it
  opened. Outside tmux it refuses rather than showing a stale copy.
- `/` filters, `s` sorts, `[`/`]` jump sections, `tab` switches folder scope
  (starts on the current folder), `i` starts a new session from a one-line task.

**Speed**

`SessionManager.listAll()` re-parses every session file on every call (~900 ms for
470 sessions). The view keeps its own index — same parse, cached per file by size
and mtime, persisted to `session-archive/index.json`, warmed in the background at
session start — so opening it costs ~10 ms.

**Safety**

Every move is preflighted (source exists, target free, same device), all-or-nothing
with rollback, refuses cross-device moves, and is journalled to
`session-archive/journal.jsonl` for undo. The archive is self-describing: even
without the journal, `mv` the file back and nothing is gone.

## [0.7.0] - 2026-12-08

### Changed

- **Three sections instead of four.** `Needs input` is gone: it invited jumping
  into a session that was merely idle, which resurfaced it as completed. The
  list is now `Working` / `Completed` / `Archived`.
- Working rows show how long the agent has been working on them (12s, 3m12s,
  1h04m, 2d3h), accumulating across turns, instead of "last touched".
- The archive is folded by default to one header line and unfolds on `]`.
- The view opens on the current folder; `tab` still shows every folder.

### Added

- `⏎` on a working row jumps the tmux client to the pane that owns the session,
  because a second pi cannot see that session's live output. Without a pane it
  refuses instead of opening a stale copy.
- Cached session index (`session-archive/index.json`): parses each file once,
  keyed by size and mtime, warmed at session start. Opening the view is ~10 ms
  instead of ~900 ms for a few hundred sessions.

## [0.6.0] - 2026-12-08

### Added

- Live grouping: `Needs input`, `Working`, `Completed`, `Archived`, driven by
  `live/<pid>.json` heartbeats written on `session_start` / `agent_start` /
  `agent_settled` and refreshed every 15 s. Dead, stale and malformed heartbeats
  are reaped by whoever reads them; a crash leaves nothing behind.
- The view re-reads heartbeats every 5 s, so another session starting or
  finishing moves between groups while the list is open.
- `ctrl+l` now sweeps exactly the completed group, and archiving a session that
  is still running is refused.

### Changed

- Group row budgets: live groups first, the archive capped at a quarter of the
  list area, completed takes the rest; nothing overflows the screen.

## [0.5.0] - 2026-12-08

### Changed

- The archive is a pinned window at the bottom instead of the tail of one long
  list, so it stays visible however many sessions are active. It never takes
  more than a quarter of the list area, and yields entirely on a very short
  terminal.
- Empty rows are filled so the overlay always covers exactly one screen.

### Added

- `[` / `]` jump between the working list and the archive.
- `←` on an empty editor opens `/agents` (wired in the user's editor wrapper;
  the recipe is in the README).
- `sectionLayout()` covered by a test across sizes and group combinations.

## [0.4.0] - 2026-12-08

### Changed

- The view is a full-screen overlay (`width: 100%`, `maxHeight: 100%`), so the
  transcript, editor and status bar are hidden while it is open.
- Framing is two full-width rules instead of a box: no side borders, content uses
  the whole width.
- Hints drop whole units when the terminal is narrow, instead of being cut
  mid-word.

### Added

- `g` / `G` jump to the first and last row, next to `Home` / `End`.

## [0.3.1] - 2026-12-08

### Changed

- Archive, restore and undo now repaint from memory in the same frame as the key
  press and reconcile with the disk 500 ms later, instead of waiting for a full
  `SessionManager.listAll()` scan (≈600 ms on a 475-session library) before the
  row moved.
- The background reconcile keeps the cursor on the same session.

## [0.3.0] - 2026-12-08

### Added

- Composer: `i` opens a one-line task prompt; ⏎ starts a new session and seeds
  the text into the real editor instead of sending it, so image paste, `@`
  completion, skills and prompt templates still apply. `esc` cancels.
- The composer replaces the blank row above the hints, so the list never jumps.

### Fixed

- Row layout clipped the message-count column by two characters.

## [0.2.0] - 2026-12-08

### Added

- `/agents`: a full-page session list over `ctx.ui.custom()` — bordered frame,
  `j`/`k` navigation, `/` filter on a real `Input`, `tab` scope switch, `s` sort.
- Archive, restore (single row) and undo the last batch, all from the list.
- `ctrl+l` archives the whole scope except the running session, behind a confirm.
- Flash messages on the top border; archived rows are dim and grouped apart.
- Opening an archived session restores it first, so new turns are not appended to
  a file the native pickers cannot see.
- `restoreFile()`; `undoLastBatch()` now tolerates items already restored by hand.
- Tests: 16 (engine, restore, undo-after-manual-restore, relative age).

## [0.1.0] - 2026-12-08

### Added

- Archive engine: transactional `archiveBatch()` (preflight, same-device check,
  revert on failure) and `undoLastBatch()`.
- Append-only journal with `fsync`, tolerant of a torn tail.
- Self-describing archive layout: `~/.pi/agent/session-archive/<project>/<file>`.
- `listArchived()` and `sessionIdFromFile()` helpers.
- 11 tests, including a byte-identical round trip of real session files, a
  cross-device refusal, a collision refusal, and recovery without a journal.
