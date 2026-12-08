/**
 * Pure helpers of the view. The TUI itself is exercised by driving a real pi
 * instance in tmux (see README, Development).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { relativeAge } from "../src/index.ts";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const ago = (ms: number): string => relativeAge(NOW - ms, NOW);

test("relative age stays short and single-unit", () => {
	assert.equal(ago(12_000), "12s");
	assert.equal(ago(5 * 60_000), "5m");
	assert.equal(ago(3 * 3_600_000), "3h");
	assert.equal(ago(2 * 86_400_000), "2d");
	assert.equal(ago(9 * 86_400_000), "1w");
	assert.equal(ago(60 * 86_400_000), "2mo");
	assert.equal(ago(400 * 86_400_000), "1y");
});

test("relative age never goes negative for a future timestamp", () => {
	assert.equal(relativeAge(NOW + 60_000, NOW), "0s");
});
