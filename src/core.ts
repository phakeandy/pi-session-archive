/**
 * Session archive engine — pure filesystem logic, no pi imports.
 *
 * Design invariants:
 *  - Never delete. Only rename within one filesystem.
 *  - The archive directory is self-describing (mirrors the session dir layout),
 *    so a lost journal never loses data.
 *  - The journal is an audit log + undo stack, not the source of truth.
 */
import {
	appendFileSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

export interface JournalEntry {
	ts: string;
	op: "archive" | "undo";
	batch: string;
	id: string;
	from: string;
	to: string;
}

export interface ArchiveOptions {
	/** Root of pi's sessions, e.g. ~/.pi/agent/sessions */
	sessionsDir: string;
	/** Root of the archive, e.g. ~/.pi/agent/session-archive */
	archiveDir: string;
	/** Optional audit journal path */
	journalPath?: string;
}

function isUnder(child: string, parent: string): boolean {
	const p = resolve(parent);
	const c = resolve(child);
	return c === p || c.startsWith(p + sep);
}

function fsyncDir(dir: string): void {
	try {
		const fd = openSync(dir, "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Best effort: some filesystems refuse fsync on directories.
	}
}

function appendJournal(path: string, entry: JournalEntry): void {
	mkdirSync(dirname(path), { recursive: true });
	const fd = openSync(path, "a");
	try {
		writeSync(fd, JSON.stringify(entry) + "\n");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/** Where a session file lives once archived. */
export function archiveTarget(file: string, opts: ArchiveOptions): string {
	const projectDir = basename(dirname(resolve(file)));
	return join(resolve(opts.archiveDir), projectDir, basename(file));
}

/** Session id from `<timestamp>_<uuid>.jsonl`; falls back to the filename. */
export function sessionIdFromFile(file: string): string {
	const name = basename(file).replace(/\.jsonl$/, "");
	const m = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(name);
	return m ? m[1] : name;
}

interface PlannedMove {
	from: string;
	to: string;
	id: string;
}

function plan(files: string[], opts: ArchiveOptions): PlannedMove[] {
	const sessions = resolve(opts.sessionsDir);
	const archive = resolve(opts.archiveDir);
	if (isUnder(archive, sessions) || isUnder(sessions, archive)) {
		throw new Error("archiveDir and sessionsDir must not contain each other");
	}
	return files.map((file) => {
		const from = resolve(file);
		if (!existsSync(from)) throw new Error(`missing session file: ${from}`);
		if (!from.endsWith(".jsonl")) throw new Error(`not a session file: ${from}`);
		if (!isUnder(from, sessions)) throw new Error(`outside sessionsDir: ${from}`);
		if (!statSync(from).isFile()) throw new Error(`not a file: ${from}`);
		const to = archiveTarget(from, opts);
		if (existsSync(to)) throw new Error(`archive target already exists: ${to}`);
		return { from, to, id: sessionIdFromFile(from) };
	});
}

/** Refuse before touching anything when source and target are on different devices. */
function assertSameDevice(moves: PlannedMove[], opts: ArchiveOptions): void {
	mkdirSync(resolve(opts.archiveDir), { recursive: true });
	const archiveDev = statSync(resolve(opts.archiveDir)).dev;
	for (const move of moves) {
		const dev = statSync(dirname(move.from)).dev;
		if (dev !== archiveDev) {
			throw new Error(
				`cross-device archive is not supported (source dev ${dev}, archive dev ${archiveDev}): ${move.from}`,
			);
		}
	}
}

function newBatchId(): string {
	return `${new Date().toISOString()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Move sessions into the archive. All-or-nothing: any failure reverts the moves
 * already done in this batch and rethrows.
 */
export function archiveBatch(files: string[], opts: ArchiveOptions): { batch: string; moved: string[] } {
	if (files.length === 0) return { batch: newBatchId(), moved: [] };
	const moves = plan(files, opts);
	assertSameDevice(moves, opts);
	const batch = newBatchId();
	const done: PlannedMove[] = [];
	try {
		for (const move of moves) {
			mkdirSync(dirname(move.to), { recursive: true });
			renameSync(move.from, move.to);
			done.push(move);
			fsyncDir(dirname(move.to));
			fsyncDir(dirname(move.from));
		}
	} catch (error) {
		for (const move of done.reverse()) {
			try {
				renameSync(move.to, move.from);
			} catch {
				// Leaving the file in the archive is the safe failure: data is never lost.
			}
		}
		throw error;
	}
	if (opts.journalPath) {
		const ts = new Date().toISOString();
		for (const move of done) {
			appendJournal(opts.journalPath, { ts, op: "archive", batch, id: move.id, from: move.from, to: move.to });
		}
	}
	return { batch, moved: done.map((m) => m.to) };
}

/** Read a journal, skipping a malformed tail (e.g. a write interrupted by a crash). */
export function readJournal(path: string): JournalEntry[] {
	if (!existsSync(path)) return [];
	const entries: JournalEntry[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as JournalEntry;
			if (entry && typeof entry.batch === "string" && (entry.op === "archive" || entry.op === "undo")) {
				entries.push(entry);
			}
		} catch {
			// Interrupted write: ignore this line only.
		}
	}
	return entries;
}

/** The most recent archive batch that has not been undone yet. */
export function lastUndoableBatch(entries: JournalEntry[]): string | undefined {
	const undone = new Set(entries.filter((e) => e.op === "undo").map((e) => e.batch));
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.op === "archive" && !undone.has(entry.batch)) return entry.batch;
	}
	return undefined;
}

/**
 * Restore the most recent archive batch. All-or-nothing like archiveBatch.
 * Returns the restored paths, or undefined when there is nothing to undo.
 */
export function undoLastBatch(opts: ArchiveOptions): { batch: string; restored: string[] } | undefined {
	if (!opts.journalPath) return undefined;
	const entries = readJournal(opts.journalPath);
	const batch = lastUndoableBatch(entries);
	if (!batch) return undefined;
	// A file already put back by hand is not a conflict: skip it, restore the rest.
	const items = entries
		.filter((e) => e.op === "archive" && e.batch === batch)
		.filter((e) => existsSync(e.to) || !existsSync(e.from));
	if (items.length === 0) return undefined;
	for (const item of items) {
		if (!existsSync(item.to)) throw new Error(`archived file is gone: ${item.to}`);
		if (existsSync(item.from)) throw new Error(`original path is occupied: ${item.from}`);
	}
	assertSameDevice(items.map((i) => ({ from: i.to, to: i.from, id: i.id })), {
		...opts,
		sessionsDir: opts.archiveDir,
		archiveDir: opts.sessionsDir,
	});
	const done: JournalEntry[] = [];
	try {
		for (const item of items) {
			mkdirSync(dirname(item.from), { recursive: true });
			renameSync(item.to, item.from);
			done.push(item);
			fsyncDir(dirname(item.from));
			fsyncDir(dirname(item.to));
		}
	} catch (error) {
		for (const item of done.reverse()) {
			try {
				renameSync(item.from, item.to);
			} catch {
				// Same safe failure mode as archiveBatch.
			}
		}
		throw error;
	}
	appendJournal(opts.journalPath, {
		ts: new Date().toISOString(),
		op: "undo",
		batch,
		id: "",
		from: "",
		to: "",
	});
	return { batch, restored: items.map((i) => i.from) };
}

/**
 * Move one archived file back into the project directory it came from. Used by
 * single-session restore; whole batches go through undoLastBatch(). Not
 * journalled: the moved file is self-describing, and undoLastBatch() tolerates
 * items that are already back.
 */
export function restoreFile(file: string, opts: ArchiveOptions): string {
	const from = resolve(file);
	if (!isUnder(from, resolve(opts.archiveDir))) throw new Error(`outside archiveDir: ${from}`);
	if (!from.endsWith(".jsonl")) throw new Error(`not a session file: ${from}`);
	const to = join(resolve(opts.sessionsDir), basename(dirname(from)), basename(from));
	if (existsSync(to)) throw new Error(`original path is occupied: ${to}`);
	assertSameDevice([{ from, to, id: sessionIdFromFile(from) }], opts);
	mkdirSync(dirname(to), { recursive: true });
	renameSync(from, to);
	fsyncDir(dirname(to));
	fsyncDir(dirname(from));
	return to;
}

/** Everything currently archived, newest first. Root-level files (such as a journal) are ignored. */
export function listArchived(opts: ArchiveOptions): string[] {
	const root = resolve(opts.archiveDir);
	if (!existsSync(root)) return [];
	const out: string[] = [];
	const walk = (dir: string, depth = 0): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path, depth + 1);
			else if (depth > 0 && entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
		}
	};
	walk(root);
	return out.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}
