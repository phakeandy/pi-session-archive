/** Tests for the cached session index: parse, reuse, invalidate, persist. */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseSession, SessionIndex, sessionTitle } from "../src/scan.ts";

function sandbox(name: string): string {
	const dir = join(tmpdir(), `pi-scan-${name}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

const header = (id: string, cwd: string) =>
	JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd });
const user = (text: string, at: string) =>
	JSON.stringify({
		type: "message",
		id: `m-${text}`,
		timestamp: at,
		message: { role: "user", content: [{ type: "text", text }], timestamp: Date.parse(at) },
	});
const assistant = (text: string, at: string) =>
	JSON.stringify({
		type: "message",
		id: `a-${text}`,
		timestamp: at,
		message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.parse(at) },
	});

function writeSession(root: string, project: string, file: string, lines: string[]): string {
	mkdirSync(join(root, project), { recursive: true });
	const path = join(root, project, file);
	writeFileSync(path, `${lines.join("\n")}\n`);
	return path;
}

test("a session parses the way pi's selector reads it", () => {
	const text = [
		header("id-1", "/proj"),
		user("first question", "2026-01-01T00:00:05.000Z"),
		assistant("first answer", "2026-01-01T00:00:06.000Z"),
		JSON.stringify({ type: "session_info", name: "a clearer title" }),
		user("second question", "2026-01-01T10:00:00.000Z"),
	].join("\n");
	const parsed = parseSession(text, 0);
	assert.equal(parsed?.id, "id-1");
	assert.equal(parsed?.cwd, "/proj");
	assert.equal(parsed?.name, "a clearer title");
	assert.equal(parsed?.firstMessage, "first question");
	assert.equal(parsed?.messages, 3);
	// modified is the last message's time, not the header's.
	assert.equal(parsed?.modified, Date.parse("2026-01-01T10:00:00.000Z"));
});

test("a file that does not start with a session header is not a session", () => {
	assert.equal(parseSession(user("hi", "2026-01-01T00:00:00.000Z"), 0), undefined);
	assert.equal(parseSession("", 0), undefined);
});

test("titles prefer the name, then the first user text, then a placeholder", () => {
	assert.equal(sessionTitle("named", "first"), "named");
	assert.equal(sessionTitle(undefined, "first\n  message"), "first message");
	assert.equal(sessionTitle(undefined, ""), "(empty session)");
});

test("fresh files are parsed once and reused afterwards", () => {
	const root = sandbox("reuse");
	const cacheFile = join(root, "index.json");
	writeSession(root, "--proj--", "one.jsonl", [header("id-1", "/proj"), user("hello", "2026-01-01T00:00:00.000Z")]);
	writeSession(root, "--proj--", "two.jsonl", [header("id-2", "/proj"), user("bye", "2026-01-02T00:00:00.000Z")]);
	const index = new SessionIndex({ cacheFile, roots: [{ dir: root, archived: false }] });

	const first = index.scan();
	assert.equal(first.parsed, 2);
	assert.equal(first.reused, 0);

	const second = index.scan();
	assert.equal(second.parsed, 0, "nothing changed, nothing re-read");
	assert.equal(second.reused, 2);
	assert.equal(second.entries.length, 2);
});

test("a changed file is re-parsed, the rest stay cached", () => {
	const root = sandbox("invalidate");
	const cacheFile = join(root, "index.json");
	const path = writeSession(root, "--proj--", "one.jsonl", [header("id-1", "/proj"), user("hello", "2026-01-01T00:00:00.000Z")]);
	writeSession(root, "--proj--", "two.jsonl", [header("id-2", "/proj"), user("bye", "2026-01-02T00:00:00.000Z")]);
	const index = new SessionIndex({ cacheFile, roots: [{ dir: root, archived: false }] });
	index.scan();

	appendFileSync(path, `${user("again", "2026-01-03T00:00:00.000Z")}\n`);
	const changed = index.scan();
	assert.equal(changed.parsed, 1);
	assert.equal(changed.reused, 1);
	const row = changed.entries.find((entry) => entry.path === path);
	assert.equal(row?.messages, 2);
	assert.equal(row?.modified, Date.parse("2026-01-03T00:00:00.000Z"));
});

test("the index survives a restart", () => {
	const root = sandbox("persist");
	const cacheFile = join(root, "index.json");
	writeSession(root, "--proj--", "one.jsonl", [header("id-1", "/proj"), user("hello", "2026-01-01T00:00:00.000Z")]);
	const first = new SessionIndex({ cacheFile, roots: [{ dir: root, archived: false }] });
	first.scan();
	first.save();

	const second = new SessionIndex({ cacheFile, roots: [{ dir: root, archived: false }] });
	const result = second.scan();
	assert.equal(result.parsed, 0, "the persisted parse is reused");
	assert.equal(result.reused, 1);
	assert.equal(result.entries[0]?.title, "hello");
});

test("a corrupt cache is ignored instead of failing the scan", () => {
	const root = sandbox("corrupt");
	const cacheFile = join(root, "index.json");
	writeFileSync(cacheFile, "{oops");
	writeSession(root, "--proj--", "one.jsonl", [header("id-1", "/proj"), user("hello", "2026-01-01T00:00:00.000Z")]);
	const index = new SessionIndex({ cacheFile, roots: [{ dir: root, archived: false }] });
	const result = index.scan();
	assert.equal(result.parsed, 1);
	assert.equal(result.entries.length, 1);
});

test("roots are tagged archived or not, and top-level files are ignored", () => {
	const root = sandbox("roots");
	const sessions = join(root, "sessions");
	const archive = join(root, "archive");
	writeSession(sessions, "--proj--", "one.jsonl", [header("id-1", "/proj"), user("live", "2026-01-01T00:00:00.000Z")]);
	writeSession(archive, "--proj--", "two.jsonl", [header("id-2", "/proj"), user("old", "2026-01-02T00:00:00.000Z")]);
	// The journal and the cache live at the top level of the archive and must not
	// be mistaken for sessions.
	writeFileSync(join(archive, "journal.jsonl"), '{"op":"archive"}\n');
	const index = new SessionIndex({
		cacheFile: join(root, "index.json"),
		roots: [
			{ dir: sessions, archived: false },
			{ dir: archive, archived: true },
		],
	});
	const { entries } = index.scan();
	assert.equal(entries.length, 2);
	assert.equal(entries.filter((entry) => entry.archived).length, 1);
	assert.equal(entries.find((entry) => entry.archived)?.title, "old");
});

test("a deleted file disappears from the index", () => {
	const root = sandbox("delete");
	const path = writeSession(root, "--proj--", "one.jsonl", [header("id-1", "/proj"), user("hello", "2026-01-01T00:00:00.000Z")]);
	const index = new SessionIndex({ cacheFile: join(root, "index.json"), roots: [{ dir: root, archived: false }] });
	assert.equal(index.scan().entries.length, 1);
	rmSync(path);
	assert.equal(index.scan().entries.length, 0);
});
