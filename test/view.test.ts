/**
 * Pure helpers of the view. The TUI itself is exercised by driving a real pi
 * instance in tmux (see README, Development).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { formatDuration, groupHeights, relativeAge } from "../src/index.ts";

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

test("group heights never overflow the body", () => {
	// counts are [working, completed, archived]
	const cases = [
		[0, 0, 0],
		[0, 5, 0],
		[1, 5, 0],
		[1, 5, 6],
		[2, 400, 6],
		[400, 400, 400],
		[300, 0, 0],
		[0, 0, 3],
	];
	for (const bodies of [1, 2, 4, 6, 10, 18, 30, 60]) {
		for (const counts of cases) {
			const { heights } = groupHeights({ body: bodies, counts });
			const drawn = heights.filter((height, index) => height > 0 && counts[index] > 0).length;
			const overhead = drawn + Math.max(0, drawn - 1);
			const used = heights.reduce((sum, height) => sum + height, 0) + overhead;
			assert.ok(used <= bodies, `body=${bodies} counts=${counts} used=${used}`);
			for (const [index, height] of heights.entries()) {
				assert.ok(height <= counts[index], `group ${index} got ${height} of ${counts[index]}`);
			}
		}
	}
});

test("working rows are never squeezed out by a long completed list", () => {
	const { heights } = groupHeights({ body: 24, counts: [3, 400, 40] });
	assert.equal(heights[0], 3, "all three working sessions stay visible");
});

test("the archive window stays small next to a long completed list", () => {
	const { heights } = groupHeights({ body: 30, counts: [0, 400, 50] });
	assert.ok(heights[2] <= Math.max(1, Math.floor(30 / 4)), `archive got ${heights[2]}`);
	assert.ok(heights[1] >= 20, `completed got ${heights[1]}`);
});

test("a working group keeps the body when the terminal is short", () => {
	const { heights } = groupHeights({ body: 4, counts: [2, 300, 9] });
	assert.ok(heights[0] > 0);
});

test("work duration reads as a clock, not a decimal", () => {
	assert.equal(formatDuration(0), "0s");
	assert.equal(formatDuration(8_400), "8s");
	assert.equal(formatDuration(59_600), "1m00s");
	assert.equal(formatDuration(192_000), "3m12s");
	assert.equal(formatDuration(3_840_000), "1h04m");
	assert.equal(formatDuration(183_600_000), "2d3h");
});
