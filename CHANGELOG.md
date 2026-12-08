# Changelog

## [0.1.0] - 2026-12-08

### Added

- Archive engine: transactional `archiveBatch()` (preflight, same-device check,
  revert on failure) and `undoLastBatch()`.
- Append-only journal with `fsync`, tolerant of a torn tail.
- Self-describing archive layout: `~/.pi/agent/session-archive/<project>/<file>`.
- `listArchived()` and `sessionIdFromFile()` helpers.
- 11 tests, including a byte-identical round trip of real session files, a
  cross-device refusal, a collision refusal, and recovery without a journal.
