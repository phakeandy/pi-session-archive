/**
 * Pure helpers of the view. The TUI itself is exercised by driving a real pi
 * instance in tmux (see README, Development).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { relativeAge, sectionLayout } from "../src/index.ts";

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

test("section layout fills exactly one screen", () => {
	// rows - fixed(6) - filter should equal what the groups draw between them.
	for (const rows of [8, 10, 13, 24, 36, 60]) {
		for (const filter of [false, true]) {
			for (const [activeCount, archivedCount] of [
				[0, 0],
				[5, 0],
				[0, 5],
				[5, 1],
				[5, 40],
				[200, 40],
			]) {
				const layout = sectionLayout({ rows, filter, activeCount, archivedCount });
				const showsArchive = layout.archivedRows > 0;
				const groups =
					(activeCount > 0 ? 1 + layout.activeHeight : 0) +
					(showsArchive ? 1 + layout.archivedRows + (activeCount > 0 ? 1 : 0) : 0);
				// Blank rows fill whatever the groups do not use; the groups never
				// overflow the body and never leave the frame shorter than the screen.
				assert.equal(layout.body, rows - 6 - (filter ? 1 : 0));
				assert.ok(groups <= layout.body, `rows=${rows} filter=${filter} ${activeCount}/${archivedCount}`);
				assert.ok(layout.activeHeight >= 0 && layout.archivedRows >= 0);
				if (layout.archivedRows > 0) assert.ok(layout.archivedRows <= Math.max(2, Math.ceil(layout.body / 4)));
			}
		}
	}
});
