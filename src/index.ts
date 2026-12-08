/**
 * `/agents` — the archive-first session list.
 *
 * Rendering follows the same rules as pi's native selectors and
 * pi-context-view: a bordered frame, accent cursor without a selection
 * background, `j`/`k` navigation, `/` for a real `Input` filter so printable
 * keys stay free for actions, and hints that only advertise what the current
 * state allows.
 *
 * Only this view knows about the archive. Pi's own `/resume`, `--continue` and
 * `-r` stay consistent because archiving moves the file out of the sessions
 * directory; see ./core.ts.
 */
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type Theme,
	getAgentDir,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Input, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import {
	type ArchiveOptions,
	archiveBatch,
	listArchived,
	restoreFile,
	sessionIdFromFile,
	undoLastBatch,
} from "./core.ts";
import {
	type Heartbeat,
	HeartbeatWriter,
	type LiveState,
	readHeartbeats,
} from "./live.ts";

/** Two-space body indent inside the frame. */
const BODY = "  ";
/** Narrowest frame that still keeps the inner padding. */
const MIN_WIDTH = 30;
/** One navigable session row. */
interface SessionRow {
	path: string;
	id: string;
	cwd: string;
	title: string;
	modified: number;
	messages: number;
	archived: boolean;
}

/**
 * Where a row belongs. A live heartbeat decides the first two; everything that
 * is not running right now is completed, which is what "archive all" sweeps.
 */
export type GroupKey = "needs" | "working" | "completed" | "archived";

/** Display order: the two live groups first, then the working set, then the archive. */
export const GROUPS: ReadonlyArray<{ key: GroupKey; label: string }> = [
	{ key: "needs", label: "Needs input" },
	{ key: "working", label: "Working" },
	{ key: "completed", label: "Completed" },
	{ key: "archived", label: "Archived" },
];

/** What the view asks the caller to do once it closes. */
export type ViewAction = { kind: "switch"; path: string } | { kind: "new"; text: string } | undefined;

function archiveOptions(): ArchiveOptions {
	const archiveDir = join(getAgentDir(), "session-archive");
	return {
		sessionsDir: join(getAgentDir(), "sessions"),
		archiveDir,
		journalPath: join(archiveDir, "journal.jsonl"),
	};
}

function plainText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
			.join(" ");
	}
	return "";
}

function sessionTitle(name: string | undefined, firstMessage: string): string {
	const title = (name ?? "").trim() || firstMessage.replace(/\s+/g, " ").trim();
	return title.length > 0 ? title : "(empty session)";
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

/** Pad or clip one plain line to exactly `width` visible columns. */
function fit(text: string, width: number): string {
	const current = visibleWidth(text);
	if (current === width) return text;
	if (current > width) return truncateToWidth(text, width, "");
	return text + " ".repeat(width - current);
}

/** Read one archived session far enough to show it in the list. */
async function readArchivedRow(path: string): Promise<SessionRow | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return undefined;
	}
	let cwd = "";
	let name: string | undefined;
	let firstMessage = "";
	let messages = 0;
	for (const line of text.split("\n")) {
		if (!line.startsWith("{")) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (entry.type === "session") cwd = String(entry.cwd ?? "");
		else if (entry.type === "session_info") name = typeof entry.name === "string" ? entry.name : undefined;
		else if (entry.type === "message") {
			messages++;
			const message = entry.message as Record<string, unknown> | undefined;
			if (!firstMessage && message?.role === "user") firstMessage = plainText(message.content);
		}
	}
	const { mtimeMs } = await stat(path);
	return {
		path,
		id: sessionIdFromFile(path),
		cwd,
		title: sessionTitle(name, firstMessage),
		modified: mtimeMs,
		messages,
		archived: true,
	};
}

/** Row budget for each group, in GROUPS order. */
export interface GroupLayout {
	/** Rows between the leading blank and the trailing blank. */
	body: number;
	/** Content rows per group, headers and gaps not included. */
	heights: number[];
}

/**
 * Split the body between the groups. Live groups come first, the archive is
 * capped at a quarter so it never grows into the working set, and whatever is
 * left goes to completed sessions. A group with a zero height is not drawn.
 */
export function groupHeights(input: { body: number; counts: number[] }): GroupLayout {
	const body = Math.max(1, input.body);
	const counts = input.counts.slice(0, GROUPS.length);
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

	const [needs, working, completed, archived] = [0, 1, 2, 3];
	const liveCap = Math.max(2, Math.floor(available / 3));
	for (const index of [needs, working]) {
		heights[index] = Math.min(counts[index], liveCap, available);
		available -= heights[index];
	}
	const archiveCap = Math.max(1, Math.floor(body / 4));
	heights[archived] = Math.min(counts[archived], archiveCap, available);
	available -= heights[archived];
	heights[completed] = Math.min(counts[completed], available);
	available -= heights[completed];

	// Leftover rows: grow the archive, then the completed list.
	for (const index of [archived, completed, needs, working]) {
		if (available <= 0) break;
		const grow = Math.min(available, counts[index] - heights[index]);
		if (grow > 0) {
			heights[index] += grow;
			available -= grow;
		}
	}
	return { body, heights };
}

/** Everything the view needs from its host. *//** Everything the view needs from its host. */
export interface ViewHost {
	theme: Theme;
	options: ArchiveOptions;
	/** Directory of the running session, for the "this folder" scope. */
	cwd: string;
	/** File of the running session; never archived by "archive all". */
	currentPath?: string;
	terminalRows: () => number;
	requestRender: () => void;
	done: (action: ViewAction) => void;
}

/** One rendered content line; `row` links it to a navigable session. */
interface Line {
	text: string;
	row?: number;
}

export class AgentView {
	private readonly host: ViewHost;
	private readonly filter = new Input({ prompt: "" });
	private readonly composer = new Input({ prompt: "" });
	private active: SessionRow[] = [];
	private archived: SessionRow[] = [];
	private groups: Record<GroupKey, SessionRow[]> = { needs: [], working: [], completed: [], archived: [] };
	private offsets: Record<GroupKey, number> = { needs: 0, working: 0, completed: 0, archived: 0 };
	private flat: SessionRow[] = [];
	private live: Map<string, Heartbeat> = new Map();
	private liveTimer?: ReturnType<typeof setInterval>;
	private cursor = 0;
	private scope: "all" | "cwd" = "all";
	private newestFirst = true;
	private filterText = "";
	private filtering = false;
	private composing = false;
	private syncTimer?: ReturnType<typeof setTimeout>;
	private loading = true;
	private flash?: { text: string; until: number };
	private confirm?: { text: string; run: () => void };

	constructor(host: ViewHost) {
		this.host = host;
		this.refreshLive();
		void this.reload();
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
	}

	/** Re-read heartbeats; returns true when any grouping changed. */
	private refreshLive(): boolean {
		const scan = readHeartbeats(join(getAgentDir(), "live"));
		const changed = scan.reaped.length > 0;
		this.live = scan.bySession;
		const before = JSON.stringify(Object.keys(this.groups).map((key) => this.groups[key as GroupKey].map((row) => row.path)));
		this.apply();
		const after = JSON.stringify(Object.keys(this.groups).map((key) => this.groups[key as GroupKey].map((row) => row.path)));
		return changed || before !== after;
	}

	// ---------------------------------------------------------------- data

	/**
	 * Re-read both directories. `silent` keeps the current frame on screen while
	 * it runs, so a background reconcile never flickers back to "loading".
	 */
	async reload(options: { silent?: boolean } = {}): Promise<void> {
		const anchor = this.selected()?.path;
		if (!options.silent) {
			this.loading = true;
			this.host.requestRender();
		}
		try {
			const infos = await SessionManager.listAll();
			this.active = infos.map((info) => ({
				path: info.path,
				id: info.id,
				cwd: info.cwd,
				title: sessionTitle(info.name, info.firstMessage),
				modified: info.modified.getTime(),
				messages: info.messageCount,
				archived: false,
			}));
			const archived = await Promise.all(listArchived(this.host.options).map(readArchivedRow));
			this.archived = archived.filter((row): row is SessionRow => row !== undefined);
			this.live = readHeartbeats(join(getAgentDir(), "live")).bySession;
		} catch (error) {
			this.flashMessage(`Cannot list sessions: ${(error as Error).message}`, true);
		} finally {
			this.loading = false;
		}
		this.apply();
		if (anchor !== undefined) {
			const index = this.flat.findIndex((row) => row.path === anchor);
			if (index >= 0) this.cursor = index;
		}
		this.host.requestRender();
	}

	private visibleActive(): SessionRow[] {
		if (this.scope === "all") return this.active;
		return this.active.filter((row) => row.cwd === this.host.cwd);
	}

	private apply(): void {
		const query = this.filterText.trim().toLowerCase();
		const matches = (row: SessionRow): boolean =>
			query.length === 0 ||
			row.title.toLowerCase().includes(query) ||
			row.cwd.toLowerCase().includes(query);
		const order = (a: SessionRow, b: SessionRow): number =>
			this.newestFirst ? b.modified - a.modified : a.modified - b.modified;

		const needs: SessionRow[] = [];
		const working: SessionRow[] = [];
		const completed: SessionRow[] = [];
		for (const row of this.visibleActive().filter(matches).sort(order)) {
			const heartbeat = this.live.get(row.path);
			if (heartbeat?.state === "working") working.push(row);
			else if (heartbeat?.state === "needs-input") needs.push(row);
			else completed.push(row);
		}
		this.groups = {
			needs,
			working,
			completed,
			archived: this.archived.filter(matches).sort(order),
		};
		this.flat = [...needs, ...working, ...completed, ...this.groups.archived];
		this.cursor = Math.max(0, Math.min(this.cursor, this.flat.length - 1));
	}

	private flashMessage(text: string, isError = false): void {
		this.flash = { text, until: Date.now() + (isError ? 5000 : 3000) };
		setTimeout(() => {
			if (this.flash && this.flash.until <= Date.now()) {
				this.flash = undefined;
				this.host.requestRender();
			}
		}, isError ? 5000 : 3000);
	}

	/**
	 * Reconcile with the disk after the view already showed the result. Mutation
	 * handlers update the in-memory rows first, so a key press repaints on the
	 * next frame instead of after a full `SessionManager.listAll()` scan.
	 */
	private scheduleSync(): void {
		if (this.syncTimer !== undefined) clearTimeout(this.syncTimer);
		this.syncTimer = setTimeout(() => {
			this.syncTimer = undefined;
			void this.reload({ silent: true });
		}, 500);
	}

	/** Move a row between the active and archived in-memory lists. */
	private moveRow(row: SessionRow, toArchived: boolean, newPath?: string): void {
		this.active = this.active.filter((candidate) => candidate !== row);
		this.archived = this.archived.filter((candidate) => candidate !== row);
		const moved: SessionRow = { ...row, path: newPath ?? row.path, archived: toArchived };
		if (toArchived) this.archived = [...this.archived, moved];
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

	/** Open a session. An archived one is put back first, so new turns are not
	 * appended to a file the native pickers cannot see. */
	private openSelected(): void {
		const row = this.selected();
		if (!row) return;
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

	/** A live session keeps its file: the running process still writes to it. */
	private isLive(row: SessionRow): boolean {
		return row.archived === false && this.live.has(row.path);
	}

	private toggleArchive(): void {
		const row = this.selected();
		if (!row) return;
		if (this.isLive(row)) {
			this.finishMutation("Session is running · not archived");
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

	/** Every active session except the running one. */
	/** "Archive all" sweeps completed sessions, never one that is still running. */
	private archiveableAll(): SessionRow[] {
		return this.groups.completed.filter((row) => row.path !== this.host.currentPath);
	}

	private undo(): void {
		try {
			const result = undoLastBatch(this.host.options);
			if (!result) {
				this.finishMutation("Nothing to undo");
				return;
			}
			// Restored files keep their name, so the archived rows can be matched by
			// file name without another directory scan.
			const byFile = new Map<string, SessionRow>();
			for (const row of this.archived) byFile.set(basename(row.path), row);
			for (const restored of result.restored) {
				const row = byFile.get(basename(restored));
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
			this.flashMessage("Nothing to archive");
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
				if (text.length === 0) this.flashMessage("Type a task first");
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
	}

	private pageSize(): number {
		return Math.max(1, Math.floor(this.layout().activeHeight / 2));
	}

	/** Jump to the other group: the archived tail or the working list. */
	/** Jump to the start of the next or previous non-empty group. */
	private jumpSection(forward: boolean): void {
		const starts: number[] = [];
		let index = 0;
		for (const group of GROUPS) {
			const rows = this.groups[group.key];
			if (rows.length > 0) starts.push(index);
			index += rows.length;
		}
		if (starts.length < 2) return;
		const current = starts.findLastIndex((start) => start <= this.cursor);
		const target = forward ? current + 1 : current - 1;
		if (target >= 0 && target < starts.length) this.moveTo(starts[target]);
	}

	// -------------------------------------------------------------- render

	/**
	 * Rows available for each group. The archived list keeps a small pinned
	 * window at the bottom instead of pushing the working list off screen.
	 */
	private layout(): GroupLayout {
		return groupHeights({
			body: Math.max(1, Math.max(8, this.host.terminalRows()) - 6 - (this.filtering || this.filterText.length > 0 ? 1 : 0)),
			counts: GROUPS.map((group) => this.groups[group.key].length),
		});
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
			theme.fg("border", "─".repeat(left)) +
			theme.fg("muted", `[${label}]`) +
			theme.fg("border", "─".repeat(right))
		);
	}

	private headerLine(width: number): string {
		const theme = this.host.theme;
		const left = `${BODY}${theme.bold("pi agents")}`;
		const scope = this.scope === "all" ? "all folders" : basename(this.host.cwd) || "this folder";
		const live = this.groups.needs.length + this.groups.working.length;
		const right = theme.fg("dim", `${scope}${live > 0 ? ` · ${live} live` : ""}`);
		const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right) - 2);
		return `${left}${" ".repeat(gap)}${right}`;
	}

	private sectionHeader(label: string, count: number, width: number): string {
		const theme = this.host.theme;
		const text = `${BODY}${theme.fg("muted", label.toUpperCase())} ${theme.fg("dim", String(count))}`;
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
		const hints: Array<{ key: string; label: string; optional?: boolean }> = [
			{ key: "a", label: selected?.archived ? "restore" : "archive" },
			{ key: "ctrl+l", label: "archive completed" },
			{ key: "u", label: "undo" },
			{ key: "⏎", label: "open" },
			{ key: "/", label: "filter" },
			{ key: "[ ]", label: "group", optional: true },
			{ key: "i", label: "new session", optional: true },
			{ key: "tab", label: this.scope === "all" ? "this folder" : "all folders", optional: true },
		];
		const right = `${theme.fg("muted", "q")} ${theme.fg("dim", "close")}`;
		const render = (list: typeof hints): string =>
			`${BODY}${list.map((hint) => `${theme.fg("muted", hint.key)} ${theme.fg("dim", hint.label)}`).join(theme.fg("dim", "  "))}`;

		let shown = [...hints];
		const fits = (list: typeof hints): boolean =>
			width - visibleWidth(render(list)) - visibleWidth(right) - 2 >= 1;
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
		const age = relativeAge(row.modified, now);
		const meta = `${age.padStart(3)} ${String(row.messages).padStart(4)}`;
		const project = this.scope === "all" ? basename(row.cwd) || "—" : "";
		const right = project.length > 0 ? `${project}  ${meta}` : meta;
		const titleWidth = Math.max(4, width - 5 - visibleWidth(right));
		const title = truncateToWidth(row.title, titleWidth, "…");
		const gap = Math.max(1, width - 4 - visibleWidth(title) - visibleWidth(right));
		const styledTitle = row.archived
			? theme.fg("dim", title)
			: isCursor
				? theme.fg("accent", title)
				: theme.fg("text", title);
		const styledMarker = isCursor ? theme.fg("accent", marker) : theme.fg("dim", marker);
		const styledRight = isCursor ? theme.fg("muted", right) : theme.fg("dim", right);
		return `${BODY}${styledMarker} ${styledTitle}${" ".repeat(gap)}${styledRight}`;
	}

	render(width: number): string[] {
		const theme = this.host.theme;
		const safeWidth = Math.max(MIN_WIDTH, width);
		const now = Date.now();
		const { body, heights } = this.layout();
		const showFilter = this.filtering || this.filterText.length > 0;
		const bodyStart = 3 + (showFilter ? 1 : 0);
		const out: string[] = [this.rule(safeWidth), fit(this.headerLine(safeWidth), safeWidth)];

		if (showFilter) out.push(fit(this.filterLine(safeWidth), safeWidth));
		out.push("");

		if (this.loading && this.flat.length === 0) {
			out.push(`${BODY}${theme.fg("dim", "loading sessions…")}`);
		} else if (this.flat.length === 0) {
			out.push(
				`${BODY}${theme.fg("dim", this.filterText.length > 0 ? "no session matches the filter" : "no sessions here")}`,
			);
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

		// The overlay is exactly one screen tall: fill what the groups did not use,
		// so nothing shows through from behind it.
		while (out.length < bodyStart + body) out.push("");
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
			const action = await ctx.ui.custom<ViewAction>((tui, theme, _keybindings, done) => {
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
			}, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } });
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
