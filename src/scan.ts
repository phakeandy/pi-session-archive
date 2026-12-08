/**
 * A cached session index.
 *
 * `SessionManager.listAll()` reads and parses every session file on every call —
 * about 600 ms for a few hundred sessions. This does the same parse, but keeps
 * the result per file and only re-reads a file whose size or mtime changed, so a
 * scan is readdir + stat: ~20 ms. The index is persisted next to the archive so
 * even the first open after a restart is fast.
 *
 * The parse mirrors pi's `buildSessionInfo`: last activity time as `modified`,
 * the newest `session_info` name as the title, the first user text as the
 * fallback title.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { sessionIdFromFile } from "./core.ts";

/** One session, ready to render. */
export interface ScanEntry {
	path: string;
	id: string;
	cwd: string;
	title: string;
	/** Unix ms of the last message. */
	modified: number;
	messages: number;
	archived: boolean;
}

interface Cached {
	size: number;
	mtimeMs: number;
	id: string;
	cwd: string;
	name?: string;
	firstMessage: string;
	modified: number;
	messages: number;
}

interface Persisted {
	version: number;
	files: Record<string, Cached>;
}

const VERSION = 1;

/** Title for a row: an explicit name wins, then the first user message. */
export function sessionTitle(name: string | undefined, firstMessage: string): string {
	const title = (name ?? "").trim() || firstMessage.replace(/\s+/g, " ").trim();
	return title.length > 0 ? title : "(empty session)";
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
		.join(" ")
		.trim();
}

function activityTime(message: unknown, entryTimestamp: unknown): number | undefined {
	if (message === null || typeof message !== "object") return undefined;
	const timestamp = (message as { timestamp?: unknown }).timestamp;
	if (typeof timestamp === "number") return timestamp;
	if (typeof entryTimestamp !== "string") return undefined;
	const parsed = Date.parse(entryTimestamp);
	return Number.isNaN(parsed) ? undefined : parsed;
}

/** Parse one session file. Exported for tests; `undefined` means "not a session". */
export function parseSession(text: string, fallbackModified: number): Omit<Cached, "size" | "mtimeMs"> | undefined {
	let header: Record<string, unknown> | undefined;
	let name: string | undefined;
	let firstMessage = "";
	let messages = 0;
	let lastActivity: number | undefined;

	for (const line of text.split("\n")) {
		if (!line.startsWith("{")) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (header === undefined) {
			if (entry.type !== "session") return undefined;
			header = entry;
			continue;
		}
		if (entry.type === "session_info") {
			name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
			continue;
		}
		if (entry.type !== "message") continue;
		messages++;
		const message = entry.message as { role?: unknown; content?: unknown } | undefined;
		const activity = activityTime(message, entry.timestamp);
		if (activity !== undefined) lastActivity = Math.max(lastActivity ?? 0, activity);
		if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
		const text = textOf(message.content);
		if (text.length === 0) continue;
		if (firstMessage.length === 0 && message.role === "user") firstMessage = text;
	}

	if (header === undefined) return undefined;
	const headerTime = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : Number.NaN;
	return {
		id: typeof header.id === "string" ? header.id : "",
		cwd: typeof header.cwd === "string" ? header.cwd : "",
		name,
		firstMessage,
		modified: lastActivity ?? (Number.isNaN(headerTime) ? fallbackModified : headerTime),
		messages,
	};
}

/** Every `.jsonl` below the root's project directories, like the archive does. */
function walkJsonl(root: string): string[] {
	if (!existsSync(root)) return [];
	const out: string[] = [];
	const walk = (dir: string, depth: number): void => {
		let entries: ReturnType<typeof readdirSync>;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, String(entry.name));
			if (entry.isDirectory()) walk(path, depth + 1);
			else if (depth > 0 && entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
		}
	};
	walk(root, 0);
	return out;
}

export interface ScanResult {
	entries: ScanEntry[];
	/** Files read and parsed this time. */
	parsed: number;
	/** Files answered from the cache. */
	reused: number;
}

export interface IndexOptions {
	/** Where the cache is persisted. */
	cacheFile: string;
	/** Session directories to index, newest wins. */
	roots: Array<{ dir: string; archived: boolean }>;
}

export class SessionIndex {
	private readonly options: IndexOptions;
	private cache = new Map<string, Cached>();
	private loaded = false;
	private saveTimer?: ReturnType<typeof setTimeout>;

	constructor(options: IndexOptions) {
		this.options = options;
	}

	private load(): void {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const raw = JSON.parse(readFileSync(this.options.cacheFile, "utf8")) as Persisted;
			if (raw.version !== VERSION) return;
			for (const [path, cached] of Object.entries(raw.files ?? {})) {
				if (typeof cached?.size === "number" && typeof cached.mtimeMs === "number") this.cache.set(path, cached);
			}
		} catch {
			// No index yet, or it is unreadable: a cold scan is a valid fallback.
		}
	}

	/**
	 * Scan every root. Synchronous on purpose: the view wants rows before its
	 * first frame, and the steady state is a handful of milliseconds.
	 */
	scan(): ScanResult {
		this.load();
		const next = new Map<string, Cached>();
		const entries: ScanEntry[] = [];
		let parsed = 0;
		let reused = 0;

		for (const root of this.options.roots) {
			for (const path of walkJsonl(root.dir)) {
				let stats: ReturnType<typeof statSync>;
				try {
					stats = statSync(path);
				} catch {
					continue;
				}
				let cached = this.cache.get(path);
				if (cached === undefined || cached.size !== stats.size || cached.mtimeMs !== stats.mtimeMs) {
					const parsedFile = parseSession(readFileSyncSafe(path), stats.mtimeMs);
					cached = parsedFile === undefined ? undefined : { ...parsedFile, size: stats.size, mtimeMs: stats.mtimeMs };
					if (cached !== undefined) parsed++;
				} else {
					reused++;
				}
				if (cached === undefined) continue;
				next.set(path, cached);
				entries.push({
					path,
					id: cached.id || sessionIdFromFile(path),
					cwd: cached.cwd,
					title: sessionTitle(cached.name, cached.firstMessage),
					modified: cached.modified,
					messages: cached.messages,
					archived: root.archived,
				});
			}
		}

		this.cache = next;
		if (parsed > 0) this.scheduleSave();
		return { entries, parsed, reused };
	}

	private scheduleSave(): void {
		if (this.saveTimer !== undefined) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = undefined;
			this.save();
		}, 1000);
		this.saveTimer.unref?.();
	}

	/** Persist now; used on shutdown and by tests. */
	save(): void {
		const files: Record<string, Cached> = {};
		for (const [path, cached] of this.cache) files[path] = cached;
		const payload: Persisted = { version: VERSION, files };
		try {
			mkdirSync(join(this.options.cacheFile, ".."), { recursive: true });
			const temp = `${this.options.cacheFile}.tmp`;
			writeFileSync(temp, JSON.stringify(payload));
			renameSync(temp, this.options.cacheFile);
		} catch {
			// A cache that cannot be written is only slower, never broken.
		}
	}
}

function readFileSyncSafe(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}
