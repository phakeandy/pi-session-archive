/**
 * Tests for the session archive engine.
 *
 *   npm test
 *
 * Every test runs against a sandbox under /tmp. The round-trip test copies a
 * few dozen real session files read-only; set PI_SESSION_ARCHIVE_REAL_SESSIONS
 * to point at another sessions root, or it uses ~/.pi/agent/sessions. It skips
 * itself when there is nothing to copy, so CI stays green without fixtures.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";

import {
	type ArchiveOptions,
	archiveBatch,
	archiveTarget,
	listArchived,
	readJournal,
	restoreFile,
	sessionIdFromFile,
	undoLastBatch,
} from "../src/core.ts";

const REAL_SESSIONS = process.env.PI_SESSION_ARCHIVE_REAL_SESSIONS ?? join(process.env.HOME ?? "", ".pi/agent/sessions");

function sandbox(name: string): ArchiveOptions & { root: string } {
	const root = join("/tmp/sa-test", name);
	rmSync(root, { recursive: true, force: true });
	const sessionsDir = join(root, "agent", "sessions");
	const archiveDir = join(root, "agent", "session-archive");
	mkdirSync(join(sessionsDir, "--proj--"), { recursive: true });
	mkdirSync(join(sessionsDir, "--other--"), { recursive: true });
	return { root, sessionsDir, archiveDir, journalPath: join(archiveDir, "journal.jsonl") };
}

function fakeSession(dir: string, id: string, body = "x"): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `2026-12-01T00-00-00-000Z_${id}.jsonl`);
	writeFileSync(
		path,
		JSON.stringify({ type: "session", version: 3, id, cwd: "/tmp/proj", timestamp: "2026-12-01T00:00:00Z" }) +
			"\n" +
			JSON.stringify({
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-12-01T00:00:01Z",
				message: { role: "user", content: body },
			}) +
			"\n",
	);
	return path;
}

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

test("archive moves the file into a mirrored project dir", () => {
	const opts = sandbox("basic");
	const file = fakeSession(join(opts.sessionsDir, "--proj--"), "11111111-1111-1111-1111-111111111111");

	assert.equal(archiveTarget(file, opts), join(opts.archiveDir, "--proj--", "2026-12-01T00-00-00-000Z_11111111-1111-1111-1111-111111111111.jsonl"));

	const { batch, moved } = archiveBatch([file], opts);
	assert.equal(moved.length, 1);
	assert.equal(existsSync(file), false, "source must be gone");
	assert.equal(existsSync(moved[0]), true, "archived copy must exist");
	assert.deepEqual(listArchived(opts), moved);
	assert.equal(readJournal(opts.journalPath!).length, 1);
	assert.equal(readJournal(opts.journalPath!)[0].batch, batch);
});

test("archived files disappear from pi's own session listing", async (t) => {
	const opts = sandbox("listing");
	process.env.PI_CODING_AGENT_DIR = join(opts.root, "agent");
	// Resolve pi itself; skip when the package is not installed (tests are self-contained otherwise).
	const entry = process.env.PI_SESSION_ARCHIVE_PI_ENTRY ?? "@earendil-works/pi-coding-agent";
	let SessionManager: any;
	try {
		({ SessionManager } = await import(entry));
	} catch {
		t.skip("install @earendil-works/pi-coding-agent to run this test");
		return;
	}
	const visible = fakeSession(join(opts.sessionsDir, "--proj--"), "22222222-2222-2222-2222-222222222222");
	const hidden = fakeSession(join(opts.sessionsDir, "--proj--"), "33333333-3333-3333-3333-333333333333");

	const before = (await SessionManager.listAll()).length;
	assert.equal(before, 2);

	archiveBatch([hidden], opts);

	const after = await SessionManager.listAll();
	assert.equal(after.length, 1);
	assert.equal(after[0].path, visible);
});

test("round trip of real session files is byte-identical", (context) => {
	if (!existsSync(REAL_SESSIONS)) {
		context.skip(`no sessions at ${REAL_SESSIONS}`);
		return;
	}
	const opts = sandbox("roundtrip");
	const realDirs = readdirSync(REAL_SESSIONS).filter((d) => !d.startsWith("."));
	const files: string[] = [];
	for (const dir of realDirs) {
		const full = join(REAL_SESSIONS, dir);
		for (const f of readdirSync(full)) {
			if (!f.endsWith(".jsonl")) continue;
			const src = join(full, f);
			const dst = join(opts.sessionsDir, dir);
			mkdirSync(dst, { recursive: true });
			cpSync(src, join(dst, f));
			files.push(join(dst, f));
			if (files.length >= 60) break;
		}
		if (files.length >= 60) break;
	}
	if (files.length < 20) {
		context.skip(`only ${files.length} real session files to round-trip`);
		return;
	}

	const before = new Map(files.map((f) => [f, sha(f)]));
	const { moved } = archiveBatch(files, opts);
	assert.equal(moved.length, files.length);
	for (const f of files) assert.equal(existsSync(f), false);

	const undone = undoLastBatch(opts);
	assert.ok(undone);
	assert.equal(undone!.restored.length, files.length);
	for (const f of files) {
		assert.equal(existsSync(f), true, `not restored: ${f}`);
		assert.equal(sha(f), before.get(f), `content changed: ${f}`);
	}
	assert.deepEqual(listArchived(opts), []);
});

test("refuses when the archive target already exists, and moves nothing", () => {
	const opts = sandbox("collision");
	const a = fakeSession(join(opts.sessionsDir, "--proj--"), "44444444-4444-4444-4444-444444444444");
	const b = fakeSession(join(opts.sessionsDir, "--other--"), "55555555-5555-5555-5555-555555555555");
	const target = archiveTarget(b, opts);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, "occupied");

	assert.throws(() => archiveBatch([a, b], opts), /already exists/);
	assert.equal(existsSync(a), true, "first file must not be moved");
	assert.equal(existsSync(b), true);
	assert.equal(readFileSync(target, "utf8"), "occupied", "existing archive file must be untouched");
});

test("rejects files outside the sessions dir and non-jsonl paths", () => {
	const opts = sandbox("outside");
	const outside = fakeSession(join(opts.root, "elsewhere"), "66666666-6666-6666-6666-666666666666");
	assert.throws(() => archiveBatch([outside], opts), /outside sessionsDir/);
	const txt = join(opts.sessionsDir, "--proj--", "notes.txt");
	writeFileSync(txt, "hi");
	assert.throws(() => archiveBatch([txt], opts), /not a session file/);
});

test("cross-device archive is refused before any move", () => {
	if (!existsSync("/dev/shm")) return;
	const opts = sandbox("xdev");
	const file = fakeSession(join(opts.sessionsDir, "--proj--"), "77777777-7777-7777-7777-777777777777");
	const other = { ...opts, archiveDir: "/dev/shm/sa-xdev-archive" };
	rmSync(other.archiveDir, { recursive: true, force: true });
	assert.throws(() => archiveBatch([file], other), /cross-device/);
	assert.equal(existsSync(file), true, "source must be untouched");
	rmSync(other.archiveDir, { recursive: true, force: true });
});

test("undo refuses when the original path is occupied", () => {
	const opts = sandbox("undo-busy");
	const file = fakeSession(join(opts.sessionsDir, "--proj--"), "88888888-8888-8888-8888-888888888888");
	archiveBatch([file], opts);
	writeFileSync(file, "someone else's session");
	assert.throws(() => undoLastBatch(opts), /occupied/);
	assert.equal(readFileSync(file, "utf8"), "someone else's session");
});

test("undo twice: second call has nothing to do", () => {
	const opts = sandbox("undo-twice");
	const file = fakeSession(join(opts.sessionsDir, "--proj--"), "99999999-9999-9999-9999-999999999999");
	archiveBatch([file], opts);
	assert.equal(undoLastBatch(opts)!.restored.length, 1);
	assert.equal(undoLastBatch(opts), undefined);
	assert.equal(existsSync(file), true);
});

test("a torn journal tail does not break undo", () => {
	const opts = sandbox("torn");
	const file = fakeSession(join(opts.sessionsDir, "--proj--"), "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
	const { batch } = archiveBatch([file], opts);
	writeFileSync(opts.journalPath!, readFileSync(opts.journalPath!, "utf8") + '{"ts":"2026-12-01T00:00:0');
	const entries = readJournal(opts.journalPath!);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].batch, batch);
	assert.equal(undoLastBatch(opts)!.restored.length, 1);
});

test("archive is recoverable without a journal (self-describing layout)", () => {
	const opts = sandbox("no-journal");
	const file = fakeSession(join(opts.sessionsDir, "--proj--"), "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
	const { moved } = archiveBatch([file], { ...opts, journalPath: undefined });
	assert.deepEqual(listArchived(opts), moved);
	assert.equal(undoLastBatch(opts), undefined, "no journal means no undo stack");
});

test("session ids come from the filename", () => {
	assert.equal(
		sessionIdFromFile("/x/2026-07-07T06-07-47-598Z_019f3b30-958e-7043-8e10-a2e362147e57.jsonl"),
		"019f3b30-958e-7043-8e10-a2e362147e57",
	);
	assert.equal(sessionIdFromFile("/x/weird-name.jsonl"), "weird-name");
});

test("a single archived session can be restored without the journal", () => {
	const opts = sandbox("single-restore");
	const file = fakeSession(join(opts.sessionsDir, "--proj--"), "44444444-4444-4444-4444-444444444444");
	archiveBatch([file], opts);
	const archived = join(opts.archiveDir, "--proj--", basename(file));
	assert.equal(existsSync(file), false);

	const restored = restoreFile(archived, opts);
	assert.equal(restored, file);
	assert.equal(existsSync(file), true);
	assert.equal(existsSync(archived), false);
});

test("restore refuses a non-archived path and an occupied original", () => {
	const opts = sandbox("restore-guards");
	const file = fakeSession(join(opts.sessionsDir, "--proj--"), "55555555-5555-5555-5555-555555555555");
	assert.throws(() => restoreFile(file, opts), /outside archiveDir/);

	archiveBatch([file], opts);
	const archived = join(opts.archiveDir, "--proj--", basename(file));
	writeFileSync(file, "occupied");
	assert.throws(() => restoreFile(archived, opts), /occupied/);
});

test("undo still restores the rest after one item was restored by hand", () => {
	const opts = sandbox("undo-after-manual");
	const a = fakeSession(join(opts.sessionsDir, "--proj--"), "66666666-6666-6666-6666-666666666666");
	const b = fakeSession(join(opts.sessionsDir, "--proj--"), "77777777-7777-7777-7777-777777777777");
	archiveBatch([a, b], opts);

	restoreFile(join(opts.archiveDir, "--proj--", basename(b)), opts);
	const result = undoLastBatch(opts);
	assert.deepEqual(result?.restored, [a]);
	assert.equal(existsSync(a), true);
	assert.equal(existsSync(b), true);
});
