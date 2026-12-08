/**
 * `/agents` — the archive-first session list.
 *
 * Rendering follows the same rules as pi's native selectors and
 * pi-context-view: full-width rules, an accent cursor without a selection
 * background, `j`/`k` navigation, `/` for a real `Input` filter so printable
 * keys stay free for actions, and hints that only advertise what the current
 * state allows.
 *
 * Three sections, nothing else: what is running now, what has finished, and
 * what has been archived. Only this view knows about the archive; pi's own
 * `/resume`, `--continue` and `-r` stay consistent because archiving moves the
 * file out of the sessions directory (see ./core.ts).
 */
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Input, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { join } from "node:path";

import { type ArchiveOptions, archiveBatch, restoreFile, undoLastBatch } from "./core.ts";
import { type Heartbeat, HeartbeatWriter, readHeartbeats, workDuration } from "./live.ts";
import { type ScanEntry, SessionIndex } from "./scan.ts";
import { focusTmuxPane } from "./tmux.ts";

/** Two-space body indent inside the frame. */
const BODY = "  ";
/** Narrowest frame that still keeps the inner padding. */
const MIN_WIDTH = 30;

type SessionRow = ScanEntry;

/** Where a row belongs: running now, finished, or moved out of the way. */
export type GroupKey = "working" | "completed" | "archived";

/** Display order. The archive is last and folded by default. */
export const GROUPS: ReadonlyArray<{ key: GroupKey; label: string }> = [
	{ key: "working", label: "Working" },
	{ key: "completed", label: "Completed" },
	{ key: "archived", label: "Archived" },
];

/** What the view asks the caller to do once it closes. */
export type ViewAction = { kind: "switch"; path: string } | { kind: "new"; text: string } | undefined;

export interface ViewHost {
	theme: Theme;
	options: ArchiveOptions;
	cwd: string;
	currentPath: string | undefined;
	terminalRows(): number;
	requestRender(): void;
	done(action: ViewAction): void;
}

/**
 * One index per process. The view and the background warm-up share it, so the
 * first `/agents` after a restart is already warm.
 */
let sharedIndex: SessionIndex | undefined;

function sessionIndex(options: ArchiveOptions): SessionIndex {
	if (sharedIndex === undefined) {
		sharedIndex = new SessionIndex({
			cacheFile: join(options.archiveDir, "index.json"),
			roots: [
				{ dir: options.sessionsDir, archived: false },
				{ dir: options.archiveDir, archived: true },
			],
		});
	}
	return sharedIndex;
}

function archiveOptions(): ArchiveOptions {
	const archiveDir = join(getAgentDir(), "session-archive");
	return {
		sessionsDir: join(getAgentDir(), "sessions"),
		archiveDir,
		journalPath: join(archiveDir, "journal.jsonl"),
	};
}

/** Compact age: 12s 5m 3h 2d 4w 6mo 1y. */
export function relativeAge(then: number, now: number): string {
	const seconds = Math.max(0, Math.round((now - then) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.round(hours / 24);
	if (days < 7) return `${days}d`;
	const weeks = Math.round(days / 7);
	if (days < 30) return `${weeks}w`;
	const months = Math.round(days / 30);
	if (days < 365) return `${months}mo`;
	return `${Math.round(days / 365)}y`;
}

/** Elapsed working time: 8s, 3m12s, 1h04m, 2d3h. */
export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
	const days = Math.floor(hours / 24);
	return `${days}d${hours % 24}h`;
}

/** Pad or clip one plain line to exactly `width` visible columns. */
function fit(text: string, width: number): string {
	const current = visibleWidth(text);
	if (current === width) return text;
	if (current > width) return truncateToWidth(text, width, "");
	return text + " ".repeat(width - current);
}

export interface GroupLayout {
	/** Rows between the leading blank and the trailing blank. */
	body: number;
	/** Content rows per group, in GROUPS order; headers and gaps not included. */
	heights: number[];
}

/**
 * Split the body between the groups. Working rows are never squeezed out, the
 * archive is capped at a quarter so it cannot grow into the working set, and the
 * rest goes to completed sessions. A group with a zero height is not drawn.
 */
export function groupHeights(input: { body: number; counts: number[] }): GroupLayout {
	const body = Math.max(1, input.body);
	const counts = [input.counts[0] ?? 0, input.counts[1] ?? 0, input.counts[2] ?? 0];
	const heights = new Array<number>(GROUPS.length).fill(0);
	const nonEmpty = counts.map((count, index) => (count > 0 ? index : -1)).filter((index) => index >= 0);
	if (nonEmpty.length === 0) return { body, heights };

	// Headers plus one blank line between neighbouring groups.
	const overhead = nonEmpty.length + Math.max(0, nonEmpty.length - 1);
	let available = body - overhead;
	if (available <= 0) {
		// Too short for every header: the most urgent group takes what fits.
		heights[nonEmpty[0]] = Math.max(0, Math.min(counts[nonEmpty[0]], body - 1));
		return { body, heights };
	}

	const [working, completed, archived] = [0, 1, 2];
	heights[working] = Math.min(counts[working], Math.max(2, Math.floor(available / 3)), available);
	available -= heights[working];
	const archiveCap = Math.max(1, Math.floor(body / 4));
	heights[archived] = Math.min(counts[archived], archiveCap, available);
	available -= heights[archived];
	heights[completed] = Math.min(counts[completed], available);
	available -= heights[completed];

	// Leftover rows: grow the archive, then the completed list.
	for (const index of [archived, completed, working]) {
		if (available <= 0) break;
		const grow = Math.min(available, counts[index] - heights[index]);
		if (grow > 0) {
			heights[index] += grow;
			available -= grow;
		}
	}
	return { body, heights };
}

export class AgentView {
	private readonly host: ViewHost;
	private readonly index: SessionIndex;
	private readonly filter = new Input({ prompt: "" });
	private readonly composer = new Input({ prompt: "" });
	private active: SessionRow[] = [];
	private archivedRows: SessionRow[] = [];
	private groups: Record<GroupKey, SessionRow[]> = { working: [], completed: [], archived: [] };
	private offsets: Record<GroupKey, number> = { working: 0, completed: 0, archived: 0 };
	private flat: SessionRow[] = [];
	private live: Map<string, Heartbeat> = new Map();
	private liveTimer?: ReturnType<typeof setInterval>;
	private cursor = 0;
	private scope: "all" | "cwd" = "cwd";
	private newestFirst = true;
	private filterText = "";
	private filtering = false;
	private composing = false;
	private archivedOpen = false;
	private syncTimer?: ReturnType<typeof setTimeout>;
	private flash?: { text: string; until: number };
	private confirm?: { text: string; run: () => void };

	constructor(host: ViewHost) {
		this.host = host;
		this.index = sessionIndex(host.options);
		this.refreshLive();
		this.reload();
		// Other sessions change state while this view is open; the snapshot we
		// loaded would go stale within seconds.
		this.liveTimer = setInterval(() => {
			if (this.refreshLive()) this.host.requestRender();
		}, 5000);
		this.liveTimer.unref?.();
	}

	dispose(): void {
		if (this.liveTimer !== undefined) clearInterval(this.liveTimer);
		this.liveTimer = undefined;
		if (this.syncTimer !== undefined) clearTimeout(this.syncTimer);
		this.syncTimer = undefined;
		this.index.save();
	}

	private get includeArchived(): boolean {
		return this.archivedOpen || this.filterText.length > 0;
	}

	// ---------------------------------------------------------------- data

	/**
	 * Re-read the index and the heartbeats. The index only re-parses files whose
	 * size or mtime changed, so this costs a few milliseconds and happens inline:
	 * the view paints real rows on its first frame instead of a spinner.
	 */
	reload(): void {
		try {
			const { entries } = this.index.scan();
			this.active = entries.filter((entry) => !entry.archived);
			this.archivedRows = entries.filter((entry) => entry.archived);
		} catch (error) {
			this.flashMessage(`Cannot list sessions: ${(error as Error).message}`, true);
		}
		this.refreshLive();
	}

	/** Re-read heartbeats; returns true when any grouping changed. */
	private refreshLive(): boolean {
		const scan = readHeartbeats(join(getAgentDir(), "live"));
		this.live = scan.bySession;
		const before = this.signature();
		this.apply();
		return scan.reaped.length > 0 || before !== this.signature();
	}

	private signature(): string {
		return GROUPS.map((group) => this.groups[group.key].map((row) => row.path).join("|")).join("/");
	}

	private visibleActive(): SessionRow[] {
		if (this.scope === "all") return this.active;
		return this.active.filter((row) => row.cwd === this.host.cwd);
	}

	private visibleArchived(): SessionRow[] {
		if (this.scope === "all") return this.archivedRows;
		return this.archivedRows.filter((row) => row.cwd === this.host.cwd);
	}

	private apply(): void {
		const query = this.filterText.trim().toLowerCase();
		const matches = (row: SessionRow): boolean =>
			query.length === 0 || row.title.toLowerCase().includes(query) || row.cwd.toLowerCase().includes(query);
		const order = (a: SessionRow, b: SessionRow): number =>
			this.newestFirst ? b.modified - a.modified : a.modified - b.modified;

		const working: SessionRow[] = [];
		const completed: SessionRow[] = [];
		for (const row of this.visibleActive().filter(matches).sort(order)) {
			if (this.live.get(row.path)?.state === "working") working.push(row);
			else completed.push(row);
		}
		this.groups = {
			working,
			completed,
			// The archive obeys the same folder scope, so `tab` is the only switch
			// that changes what the list covers.
			archived: this.visibleArchived().filter(matches).sort(order),
		};
		this.flat = [...working, ...completed];
		if (this.includeArchived) this.flat.push(...this.groups.archived);
		this.cursor = Math.max(0, Math.min(this.cursor, this.flat.length - 1));
	}

	private flashMessage(text: string, isError = false): void {
		this.flash = { text, until: Date.now() + (isError ? 5000 : 3000) };
		setTimeout(
			() => {
				if (this.flash && this.flash.until <= Date.now()) {
					this.flash = undefined;
					this.host.requestRender();
				}
			},
			isError ? 5000 : 3000,
		);
	}

	/** Flash and repaint, without touching the disk. */
	private notice(text: string, isError = false): void {
		this.flashMessage(text, isError);
		this.host.requestRender();
	}

	/**
	 * Reconcile with the disk after the view already showed the result. Mutation
	 * handlers update the in-memory rows first, so a key press repaints on the
	 * next frame instead of waiting for a scan.
	 */
	private scheduleSync(): void {
		if (this.syncTimer !== undefined) clearTimeout(this.syncTimer);
		this.syncTimer = setTimeout(() => {
			this.syncTimer = undefined;
			this.reload();
			this.host.requestRender();
		}, 500);
	}

	/** Move a row between the active and archived in-memory lists. */
	private moveRow(row: SessionRow, toArchived: boolean, newPath?: string): void {
		this.active = this.active.filter((candidate) => candidate.path !== row.path);
		this.archivedRows = this.archivedRows.filter((candidate) => candidate.path !== row.path);
		const moved: SessionRow = { ...row, path: newPath ?? row.path, archived: toArchived };
		if (toArchived) this.archivedRows = [...this.archivedRows, moved];
		else this.active = [...this.active, moved];
		this.apply();
	}

	/** Flash, repaint now, reconcile with the disk a moment later. */
	private finishMutation(flash: string, isError = false): void {
		this.flashMessage(flash, isError);
		this.host.requestRender();
		this.scheduleSync();
	}

	// -------------------------------------------------------------- actions

	private selected(): SessionRow | undefined {
		return this.flat[this.cursor];
	}

	/** A live session is owned by another process; its file must not move. */
	private isLive(row: SessionRow): boolean {
		return row.archived === false && this.live.has(row.path);
	}

	/**
	 * Open a session, or go to the pane that is already running it. Resuming a
	 * working session here would show a stale file while the other process keeps
	 * appending to it, so that is never offered.
	 */
	private openSelected(): void {
		const row = this.selected();
		if (!row) return;
		const heartbeat = this.live.get(row.path);
		if (heartbeat?.state === "working") {
			if (heartbeat.pid === process.pid) {
				this.host.done(undefined);
				return;
			}
			if (heartbeat.tmuxPane !== undefined && focusTmuxPane({ pane: heartbeat.tmuxPane, socket: heartbeat.tmuxSocket })) {
				this.host.done(undefined);
				return;
			}
			this.notice(`Live in pid ${heartbeat.pid} · resuming here would miss its output`, true);
			return;
		}
		let path = row.path;
		if (row.archived) {
			try {
				path = restoreFile(row.path, this.host.options);
			} catch (error) {
				this.finishMutation((error as Error).message, true);
				return;
			}
		}
		this.host.done({ kind: "switch", path });
	}

	private toggleArchive(): void {
		const row = this.selected();
		if (!row) return;
		if (this.isLive(row)) {
			this.notice("Session is running · not archived");
			return;
		}
		try {
			if (row.archived) {
				const restored = restoreFile(row.path, this.host.options);
				this.moveRow(row, false, restored);
				this.finishMutation("Restored 1 session");
			} else {
				archiveBatch([row.path], this.host.options);
				this.moveRow(row, true);
				this.finishMutation("Archived 1 · u to undo");
			}
		} catch (error) {
			this.finishMutation((error as Error).message, true);
		}
	}

	/** "Archive all" sweeps completed sessions, never one that is still running. */
	private archiveableAll(): SessionRow[] {
		return this.groups.completed.filter((row) => row.path !== this.host.currentPath && !this.isLive(row));
	}

	private undo(): void {
		try {
			const result = undoLastBatch(this.host.options);
			if (!result) {
				this.notice("Nothing to undo");
				return;
			}
			// Restored files keep their name, so the archived rows can be matched
			// without another directory scan.
			const byPath = new Map<string, SessionRow>();
			for (const row of this.archivedRows) byPath.set(row.path.slice(row.path.lastIndexOf("/") + 1), row);
			for (const restored of result.restored) {
				const row = byPath.get(restored.slice(restored.lastIndexOf("/") + 1));
				if (row) this.moveRow(row, false, restored);
			}
			this.apply();
			this.finishMutation(`Restored ${result.restored.length} session${result.restored.length === 1 ? "" : "s"}`);
		} catch (error) {
			this.finishMutation((error as Error).message, true);
		}
	}

	private askArchiveAll(): void {
		const rows = this.archiveableAll();
		if (rows.length === 0) {
			this.notice("Nothing completed to archive");
			return;
		}
		this.confirm = {
			text: `Archive ${rows.length} session${rows.length === 1 ? "" : "s"}?`,
			run: () => {
				try {
					archiveBatch(
						rows.map((row) => row.path),
						this.host.options,
					);
					for (const row of rows) this.moveRow(row, true);
					this.finishMutation(`Archived ${rows.length} · u to undo`);
				} catch (error) {
					this.finishMutation((error as Error).message, true);
				}
			},
		};
	}

	// --------------------------------------------------------------- input

	handleInput(data: string): void {
		if (this.confirm) {
			if (matchesKey(data, "y")) {
				const { run } = this.confirm;
				this.confirm = undefined;
				run();
			} else if (matchesKey(data, Key.escape) || matchesKey(data, "n")) {
				this.confirm = undefined;
			}
			return;
		}

		if (this.composing) {
			if (matchesKey(data, Key.escape)) {
				this.composing = false;
				this.composer.setValue("");
			} else if (matchesKey(data, Key.enter)) {
				const text = this.composer.getValue().trim();
				if (text.length === 0) this.notice("Type a task first");
				else this.host.done({ kind: "new", text });
			} else {
				this.composer.handleInput(data);
			}
			return;
		}

		if (this.filtering) {
			if (matchesKey(data, Key.escape)) {
				this.closeFilter(true);
			} else if (matchesKey(data, Key.enter)) {
				this.filtering = false;
			} else {
				this.filter.handleInput(data);
				this.filterText = this.filter.getValue();
				this.apply();
			}
			return;
		}

		if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
			if (this.filterText.length > 0) {
				this.closeFilter(true);
				return;
			}
			this.host.done(undefined);
			return;
		}
		if (matchesKey(data, Key.up) || matchesKey(data, "k")) this.moveBy(-1);
		else if (matchesKey(data, Key.down) || matchesKey(data, "j")) this.moveBy(1);
		else if (matchesKey(data, Key.pageUp) || matchesKey(data, "ctrl+u")) this.moveBy(-this.pageSize());
		else if (matchesKey(data, Key.pageDown) || matchesKey(data, "ctrl+d")) this.moveBy(this.pageSize());
		else if (matchesKey(data, Key.home) || matchesKey(data, "g")) this.moveTo(0);
		else if (matchesKey(data, Key.end) || matchesKey(data, "shift+g")) this.moveTo(this.flat.length - 1);
		else if (matchesKey(data, Key.enter)) this.openSelected();
		else if (matchesKey(data, "a")) this.toggleArchive();
		else if (matchesKey(data, "u")) this.undo();
		else if (matchesKey(data, "ctrl+l")) this.askArchiveAll();
		else if (matchesKey(data, "/")) {
			this.filtering = true;
			this.filter.setValue(this.filterText);
		} else if (matchesKey(data, "[")) this.jumpSection(false);
		else if (matchesKey(data, "]")) this.jumpSection(true);
		else if (matchesKey(data, "i")) {
			this.composing = true;
			this.composer.setValue("");
		} else if (matchesKey(data, "s")) {
			this.newestFirst = !this.newestFirst;
			this.apply();
		} else if (matchesKey(data, Key.tab)) {
			this.scope = this.scope === "all" ? "cwd" : "all";
			this.apply();
		}
	}

	private closeFilter(clear: boolean): void {
		this.filtering = false;
		if (clear) {
			this.filterText = "";
			this.filter.setValue("");
			this.apply();
		}
	}

	private moveBy(delta: number): void {
		this.moveTo(this.cursor + delta);
	}

	private moveTo(index: number): void {
		if (this.flat.length === 0) return;
		this.cursor = Math.max(0, Math.min(index, this.flat.length - 1));
		// Moving out of the archive folds it again, so it cannot silently eat the
		// bottom of the screen for the rest of the visit.
		if (this.archivedOpen && this.filterText.length === 0) {
			const archiveStart = this.flat.length - this.groups.archived.length;
			if (this.cursor < archiveStart) {
				this.archivedOpen = false;
				this.apply();
			}
		}
	}

	private pageSize(): number {
		return Math.max(1, Math.floor(this.layout().body / 2));
	}

	/** Where each visible group starts in `flat`. */
	private sections(): Array<{ key: GroupKey; start: number; length: number }> {
		const out: Array<{ key: GroupKey; start: number; length: number }> = [];
		let start = 0;
		for (const group of GROUPS) {
			const rows = this.groups[group.key];
			if (group.key === "archived" && !this.includeArchived) {
				// Folded, but still a jump target: `]` unfolds it.
				if (rows.length > 0) out.push({ key: "archived", start, length: rows.length });
				continue;
			}
			if (rows.length > 0) out.push({ key: group.key, start, length: rows.length });
			start += rows.length;
		}
		return out;
	}

	/** Unfold the archive and put the cursor on its first row. */
	private expandArchive(): void {
		if (this.groups.archived.length === 0) return;
		this.archivedOpen = true;
		this.apply();
		this.moveTo(this.flat.length - this.groups.archived.length);
	}

	/** Jump to the start of the next or previous visible group. */
	private jumpSection(forward: boolean): void {
		const sections = this.sections();
		if (sections.length === 0) return;
		const current = sections.findLastIndex((section) => section.start <= this.cursor);
		const target = current + (forward ? 1 : -1);
		if (target < 0 || target >= sections.length) return;
		const section = sections[target];
		if (section.key === "archived" && !this.includeArchived) {
			this.expandArchive();
			return;
		}
		this.moveTo(section.start);
	}

	// -------------------------------------------------------------- render

	/**
	 * Row budgets for the three groups, plus how many lines the folded archive
	 * needs. The archive folds to a single header, so the working set gets the
	 * screen until you ask for it.
	 */
	private layout(): { full: number; body: number; heights: number[]; folded: boolean } {
		const showFilter = this.filtering || this.filterText.length > 0;
		const full = Math.max(1, Math.max(8, this.host.terminalRows()) - 6 - (showFilter ? 1 : 0));
		const folded = !this.includeArchived && this.groups.archived.length > 0;
		const body = Math.max(1, full - (folded ? 2 : 0));
		const counts = [
			this.groups.working.length,
			this.groups.completed.length,
			this.includeArchived ? this.groups.archived.length : 0,
		];
		return { full, body, heights: groupHeights({ body, counts }).heights, folded };
	}

	/** A horizontal rule across the whole width, carrying the flash message. */
	private rule(width: number): string {
		const theme = this.host.theme;
		const flash = this.flash && this.flash.until > Date.now() ? this.flash.text : undefined;
		if (!flash) return theme.fg("border", "─".repeat(width));
		const label = ` ${truncateToWidth(flash, Math.max(4, width - 20), "…")} `;
		const used = visibleWidth(label) + 2;
		const right = Math.max(2, Math.min(6, width - 2 - used));
		const left = Math.max(0, width - 2 - used - right);
		return (
			theme.fg("border", "─".repeat(left)) + theme.fg("muted", `[${label}]`) + theme.fg("border", "─".repeat(right))
		);
	}

	private headerLine(width: number): string {
		const theme = this.host.theme;
		const left = `${BODY}${theme.bold("pi agents")}`;
		const scope = this.scope === "all" ? "all folders" : this.host.cwd.split("/").pop() || "this folder";
		const right = theme.fg("dim", scope);
		const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right) - 2);
		return `${left}${" ".repeat(gap)}${right}`;
	}

	private sectionHeader(label: string, count: number, width: number, suffix?: string): string {
		const theme = this.host.theme;
		const tail = suffix === undefined ? "" : `  ${theme.fg("dim", suffix)}`;
		const text = `${BODY}${theme.fg("muted", label.toUpperCase())} ${theme.fg("dim", String(count))}${tail}`;
		return fit(text, width);
	}

	private filterLine(width: number): string {
		const theme = this.host.theme;
		const prompt = `${BODY}${theme.fg("accent", "/")} `;
		const room = Math.max(8, width - visibleWidth(prompt) - 2);
		const rendered = truncateToWidth(this.filter.render(room)[0] ?? "", room, "");
		return `${prompt}${fit(rendered, room)}`;
	}

	private composerLine(width: number): string {
		const theme = this.host.theme;
		const prompt = `${BODY}${theme.fg("accent", "✎")} `;
		const room = Math.max(8, width - visibleWidth(prompt) - 2);
		const rendered = truncateToWidth(this.composer.render(room)[0] ?? "", room, "");
		return `${prompt}${fit(rendered, room)}`;
	}

	/**
	 * Hints for the current state. Hints are whole units: on a narrow terminal the
	 * optional ones at the end drop out instead of being cut mid-word.
	 */
	private hintsLine(width: number): string {
		const theme = this.host.theme;
		if (this.composing) {
			return `${BODY}${theme.fg("muted", "⏎")} ${theme.fg("dim", "new session with this task")}  ${theme.fg("muted", "esc")} ${theme.fg("dim", "cancel")}`;
		}
		if (this.confirm) {
			return `${BODY}${theme.fg("warning", this.confirm.text)} ${theme.fg("dim", "y confirm · n cancel")}`;
		}
		const selected = this.selected();
		const working = selected !== undefined && this.live.get(selected.path)?.state === "working";
		const hints: Array<{ key: string; label: string; optional?: boolean }> = [
			{ key: "a", label: selected?.archived ? "restore" : "archive" },
			{ key: "ctrl+l", label: "archive completed" },
			{ key: "u", label: "undo" },
			{ key: "⏎", label: working ? "jump to pane" : "open" },
			{ key: "/", label: "filter" },
			{ key: "[ ]", label: this.includeArchived ? "group" : "group · archive folded", optional: true },
			{ key: "i", label: "new session", optional: true },
			{ key: "tab", label: this.scope === "all" ? "this folder" : "all folders", optional: true },
		];
		const right = `${theme.fg("muted", "q")} ${theme.fg("dim", "close")}`;
		const render = (list: typeof hints): string =>
			`${BODY}${list.map((hint) => `${theme.fg("muted", hint.key)} ${theme.fg("dim", hint.label)}`).join(theme.fg("dim", "  "))}`;

		let shown = [...hints];
		const fits = (list: typeof hints): boolean => width - visibleWidth(render(list)) - visibleWidth(right) - 2 >= 1;
		while (!fits(shown)) {
			const optional = shown.map((hint) => hint.optional === true).lastIndexOf(true);
			if (optional >= 0) shown.splice(optional, 1);
			else if (shown.length > 1) shown = shown.slice(0, -1);
			else break;
		}
		const left = render(shown);
		const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right) - 2);
		return fit(`${left}${" ".repeat(gap)}${right}`, width);
	}

	private rowLine(row: SessionRow, index: number, width: number, now: number): string {
		const theme = this.host.theme;
		const isCursor = index === this.cursor;
		const marker = isCursor ? "▸" : " ";
		const heartbeat = this.live.get(row.path);
		// A working row says how long it has been working; every other row says
		// how long ago it was last touched.
		const stamp =
			heartbeat?.state === "working" ? formatDuration(workDuration(heartbeat, now)) : relativeAge(row.modified, now);
		const meta = `${stamp.padStart(3)} ${String(row.messages).padStart(4)}`;
		const project = this.scope === "all" ? (row.cwd.split("/").pop() || "—") : "";
		const right = project.length > 0 ? `${project}  ${meta}` : meta;
		const titleWidth = Math.max(4, width - 5 - visibleWidth(right));
		const title = truncateToWidth(row.title, titleWidth, "…");
		const gap = Math.max(1, width - 4 - visibleWidth(title) - visibleWidth(right));
		const styledTitle = row.archived
			? theme.fg("dim", title)
			: isCursor
				? theme.fg("accent", title)
				: heartbeat !== undefined
					? theme.fg("text", title)
					: theme.fg("text", title);
		const styledMarker = isCursor ? theme.fg("accent", marker) : theme.fg("dim", marker);
		const styledRight = heartbeat?.state === "working" ? theme.fg("accent", right) : isCursor ? theme.fg("muted", right) : theme.fg("dim", right);
		return `${BODY}${styledMarker} ${styledTitle}${" ".repeat(gap)}${styledRight}`;
	}

	render(width: number): string[] {
		const theme = this.host.theme;
		const safeWidth = Math.max(MIN_WIDTH, width);
		const now = Date.now();
		const { full, heights, folded } = this.layout();
		const showFilter = this.filtering || this.filterText.length > 0;
		const bodyStart = 3 + (showFilter ? 1 : 0);
		const out: string[] = [this.rule(safeWidth), fit(this.headerLine(safeWidth), safeWidth)];

		if (showFilter) out.push(fit(this.filterLine(safeWidth), safeWidth));
		out.push("");

		if (this.groups.working.length + this.groups.completed.length === 0) {
			const message =
				this.filterText.length > 0
					? "no session matches the filter"
					: this.scope === "cwd" && this.active.length > 0
						? "no sessions in this folder · tab for all folders"
						: "no sessions here";
			out.push(`${BODY}${theme.fg("dim", message)}`);
		} else {
			let firstIndex = 0;
			let drawn = 0;
			for (const [order, group] of GROUPS.entries()) {
				const rows = this.groups[group.key];
				const height = heights[order] ?? 0;
				if (rows.length === 0 || height === 0) {
					firstIndex += rows.length;
					continue;
				}
				if (drawn > 0) out.push("");
				drawn++;
				out.push(fit(this.sectionHeader(group.label, rows.length, safeWidth), safeWidth));
				const local = this.cursor - firstIndex;
				let offset = this.offsets[group.key];
				if (local >= 0 && local < rows.length) {
					if (local < offset) offset = local;
					else if (local >= offset + height) offset = local - height + 1;
				}
				offset = Math.max(0, Math.min(offset, Math.max(0, rows.length - height)));
				this.offsets[group.key] = offset;
				for (let i = 0; i < height; i++) {
					const row = rows[offset + i];
					out.push(fit(row ? this.rowLine(row, firstIndex + offset + i, safeWidth, now) : "", safeWidth));
				}
				firstIndex += rows.length;
			}
		}
		if (folded) {
			out.push("");
			out.push(fit(this.sectionHeader("Archived", this.groups.archived.length, safeWidth, "] open"), safeWidth));
		}

		// The overlay is exactly one screen tall: fill what the groups did not use,
		// so nothing shows through from behind it.
		while (out.length < bodyStart + full) out.push("");
		out.push(this.composing ? fit(this.composerLine(safeWidth), safeWidth) : "");
		out.push(fit(this.hintsLine(safeWidth), safeWidth));
		out.push(this.rule(safeWidth));
		return out;
	}
}

export default function sessionArchive(pi: ExtensionAPI): void {
	const writer = new HeartbeatWriter(join(getAgentDir(), "live"));
	// `/reload` loads a fresh module in the same process; stop the old timer so
	// two writers cannot fight over one heartbeat file.
	const stash = globalThis as typeof globalThis & { __piAgentsWriter?: HeartbeatWriter };
	stash.__piAgentsWriter?.stop();
	stash.__piAgentsWriter = writer;
	writer.start();

	const current = (ctx: { sessionManager: { getSessionFile(): string | undefined; getCwd(): string } }): {
		sessionFile: string | undefined;
		cwd: string;
	} => ({ sessionFile: ctx.sessionManager.getSessionFile(), cwd: ctx.sessionManager.getCwd() });

	pi.on("session_start", (_event, ctx) => {
		const { sessionFile, cwd } = current(ctx);
		writer.update(sessionFile, cwd, "needs-input");
		// Warm the session index while the user is reading the transcript: a cold
		// scan costs as much as pi's own `listAll`, a warm one a few milliseconds,
		// and this way nobody waits for it.
		const warm = setTimeout(() => {
			try {
				sessionIndex(archiveOptions()).scan();
			} catch {
				// A broken index only means the next open pays for the scan.
			}
		}, 1500);
		warm.unref?.();
	});
	pi.on("agent_start", (_event, ctx) => {
		const { sessionFile, cwd } = current(ctx);
		writer.update(sessionFile, cwd, "working");
	});
	pi.on("agent_settled", (_event, ctx) => {
		const { sessionFile, cwd } = current(ctx);
		writer.update(sessionFile, cwd, "needs-input");
	});
	pi.on("session_shutdown", () => writer.stop());

	pi.registerCommand("agents", {
		description: "Session list with archiving",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const currentPath = ctx.sessionManager.getSessionFile();
			const action = await ctx.ui.custom<ViewAction>(
				(tui, theme, _keybindings, done) => {
					const view = new AgentView({
						theme,
						options: archiveOptions(),
						cwd: ctx.sessionManager.getCwd(),
						currentPath,
						terminalRows: () => tui.terminal.rows,
						requestRender: () => tui.requestRender(),
						done,
					});
					return {
						render: (width: number) => view.render(width),
						invalidate: () => {},
						dispose: () => view.dispose(),
						handleInput: (data: string) => {
							view.handleInput(data);
							tui.requestRender();
						},
					};
				},
				{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } },
			);
			if (action?.kind === "switch" && action.path !== currentPath) {
				await ctx.switchSession(action.path);
			} else if (action?.kind === "new") {
				// Seed the real editor instead of sending: the task stays editable, and
				// image paste / @ completion / skills still apply before it goes out.
				const text = action.text;
				const result = await ctx.newSession({
					withSession: async (next) => {
						next.ui.setEditorText(text);
					},
				});
				if (result.cancelled) ctx.ui.setEditorText(text);
			}
		},
	});
}
