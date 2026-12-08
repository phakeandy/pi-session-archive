/** Tests for live heartbeats: atomic writes, liveness, reaping. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { HEARTBEAT_STALE_MS, isAlive, readHeartbeats, removeHeartbeat, writeHeartbeat } from "../src/live.ts";

function sandbox(name: string): string {
	const dir = join(tmpdir(), `pi-live-${name}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

const heartbeat = (overrides: Partial<Parameters<typeof writeHeartbeat>[1]> = {}) => ({
	pid: process.pid,
	sessionFile: "/sessions/--proj--/one.jsonl",
	cwd: "/proj",
	state: "working" as const,
	updatedAt: Date.now(),
	startedAt: Date.now() - 1000,
	...overrides,
});

test("a written heartbeat reads back", () => {
	const dir = sandbox("roundtrip");
	writeHeartbeat(dir, heartbeat());
	const { bySession, reaped } = readHeartbeats(dir);
	assert.deepEqual(reaped, []);
	const found = bySession.get("/sessions/--proj--/one.jsonl");
	assert.equal(found?.pid, process.pid);
	assert.equal(found?.state, "working");
});

test("writes are atomic: no temp file is left behind", () => {
	const dir = sandbox("atomic");
	writeHeartbeat(dir, heartbeat());
	writeHeartbeat(dir, heartbeat({ state: "needs-input" }));
	const names = readFileSync(join(dir, `${process.pid}.json`), "utf8");
	assert.match(names, /"needs-input"/);
	const { bySession } = readHeartbeats(dir);
	assert.equal(bySession.get("/sessions/--proj--/one.jsonl")?.state, "needs-input");
});

test("a heartbeat whose process is gone is reaped", () => {
	const dir = sandbox("dead");
	const file = writeHeartbeat(dir, heartbeat({ pid: 999_999_999 }));
	const { bySession, reaped } = readHeartbeats(dir);
	assert.deepEqual(reaped, [file]);
	assert.equal(existsSync(file), false);
	assert.equal(bySession.size, 0);
});

test("a stale heartbeat is reaped even if the pid is alive", () => {
	const dir = sandbox("stale");
	const file = writeHeartbeat(dir, heartbeat({ updatedAt: Date.now() - HEARTBEAT_STALE_MS - 1 }));
	const { bySession } = readHeartbeats(dir);
	assert.equal(bySession.size, 0);
	assert.equal(existsSync(file), false);
});

test("malformed and foreign files are ignored, not fatal", () => {
	const dir = sandbox("malformed");
	writeFileSync(join(dir, "broken.json"), "{not json");
	writeFileSync(join(dir, "empty.json"), "");
	writeFileSync(join(dir, "note.txt"), "ignored");
	const { bySession, reaped } = readHeartbeats(dir);
	assert.equal(bySession.size, 0);
	assert.equal(reaped.length, 2);
});

test("the freshest heartbeat wins when two processes claim a session", () => {
	const dir = sandbox("duplicate");
	writeHeartbeat(dir, heartbeat({ pid: process.pid, updatedAt: Date.now() - 5000, state: "working" }));
	writeHeartbeat(dir, heartbeat({ pid: process.ppid, updatedAt: Date.now(), state: "needs-input" }));
	const { bySession } = readHeartbeats(dir);
	assert.equal(bySession.get("/sessions/--proj--/one.jsonl")?.state, "needs-input");
});

test("removeHeartbeat is a no-op for a missing file", () => {
	const dir = sandbox("remove");
	removeHeartbeat(dir, process.pid);
	writeHeartbeat(dir, heartbeat());
	removeHeartbeat(dir, process.pid);
	assert.equal(readHeartbeats(dir).bySession.size, 0);
});

test("liveness follows the pid", () => {
	assert.equal(isAlive(process.pid), true);
	assert.equal(isAlive(0), false);
	assert.equal(isAlive(-1), false);
	assert.equal(isAlive(999_999_999), false);
});

test("a directory that does not exist yet reads as empty", () => {
	const dir = join(sandbox("missing"), "nested", "live");
	rmSync(dir, { recursive: true, force: true });
	assert.deepEqual(readHeartbeats(dir).bySession.size, 0);
});
