/**
 * Live session heartbeats.
 *
 * Each running pi with this extension installed drops one JSON file per session
 * in `<agentDir>/live/`, refreshed on every agent state change and every
 * `HEARTBEAT_INTERVAL_MS` after that. The `/agents` view reads them to tell
 * "working" from "needs input" from "completed", and reaps files whose process
 * is gone.
 *
 * No daemon, no lock files: the pid is the liveness proof. A file left behind by
 * a crash is harmless — the next reader unlinks it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** How often a live session rewrites its heartbeat. */
export const HEARTBEAT_INTERVAL_MS = 15_000;
/** A heartbeat older than this is stale even if the pid still exists. */
export const HEARTBEAT_STALE_MS = 10 * 60_000;

/** What a running session is doing. */
export type LiveState = "working" | "needs-input";

export interface Heartbeat {
	/** Process that owns the session. */
	pid: number;
	/** Session file, the key the view matches on. */
	sessionFile: string;
	cwd: string;
	state: LiveState;
	/** Unix ms of the last refresh. */
	updatedAt: number;
	/** Unix ms the process started this session. */
	startedAt: number;
}

/** Is a pid still around? EPERM means alive but owned by someone else. */
export function isAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function validate(value: unknown): Heartbeat | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.pid !== "number" || typeof raw.sessionFile !== "string" || raw.sessionFile.length === 0) {
		return undefined;
	}
	if (raw.state !== "working" && raw.state !== "needs-input") return undefined;
	const number = (field: unknown): number => (typeof field === "number" && Number.isFinite(field) ? field : 0);
	return {
		pid: raw.pid,
		sessionFile: raw.sessionFile,
		cwd: typeof raw.cwd === "string" ? raw.cwd : "",
		state: raw.state,
		updatedAt: number(raw.updatedAt),
		startedAt: number(raw.startedAt),
	};
}

/** Write a heartbeat atomically: a reader never sees half a file. */
export function writeHeartbeat(dir: string, heartbeat: Heartbeat): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${heartbeat.pid}.json`);
	const temp = `${file}.tmp`;
	writeFileSync(temp, `${JSON.stringify(heartbeat)}\n`);
	renameSync(temp, file);
	return file;
}

/** Remove one process's heartbeat. */
export function removeHeartbeat(dir: string, pid: number): void {
	const file = join(dir, `${pid}.json`);
	try {
		if (existsSync(file)) unlinkSync(file);
	} catch {
		// A leftover file is reaped by the next reader anyway.
	}
}

export interface LiveScan {
	/** Live heartbeats by session file. */
	bySession: Map<string, Heartbeat>;
	/** Files removed because their process is gone or the file was malformed. */
	reaped: string[];
}

/**
 * Read every heartbeat and drop the ones whose process is gone, whose file is
 * malformed, or that have not been refreshed in a long time.
 */
export function readHeartbeats(dir: string, now = Date.now(), alive = isAlive): LiveScan {
	const bySession = new Map<string, Heartbeat>();
	const reaped: string[] = [];
	if (!existsSync(dir)) return { bySession, reaped };

	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const file = join(dir, name);
		let heartbeat: Heartbeat | undefined;
		try {
			heartbeat = validate(JSON.parse(readFileSync(file, "utf8")));
		} catch {
			heartbeat = undefined;
		}
		const stale = heartbeat !== undefined && now - heartbeat.updatedAt > HEARTBEAT_STALE_MS;
		if (!heartbeat || stale || !alive(heartbeat.pid)) {
			try {
				unlinkSync(file);
				reaped.push(file);
			} catch {
				// Someone else reaped it first.
			}
			continue;
		}
		// Two processes cannot own one session; the freshest wins.
		const existing = bySession.get(heartbeat.sessionFile);
		if (!existing || existing.updatedAt < heartbeat.updatedAt) bySession.set(heartbeat.sessionFile, heartbeat);
	}
	return { bySession, reaped };
}

/**
 * Keeps this process's heartbeat current. One process owns one session at a
 * time, so the file is keyed by pid and overwritten on every change.
 */
export class HeartbeatWriter {
	private sessionFile?: string;
	private cwd = "";
	private state: LiveState = "needs-input";
	private readonly startedAt = Date.now();
	private timer?: ReturnType<typeof setInterval>;
	private readonly dir: string;

	constructor(dir: string) {
		this.dir = dir;
	}

	start(): void {
		this.timer = setInterval(() => this.flush(), HEARTBEAT_INTERVAL_MS);
		this.timer.unref?.();
	}

	/** Record the session this process is on and what it is doing. */
	update(sessionFile: string | undefined, cwd: string, state: LiveState): void {
		if (sessionFile) this.sessionFile = sessionFile;
		if (cwd) this.cwd = cwd;
		this.state = state;
		this.flush();
	}

	flush(): void {
		if (!this.sessionFile) return;
		try {
			writeHeartbeat(this.dir, {
				pid: process.pid,
				sessionFile: this.sessionFile,
				cwd: this.cwd,
				state: this.state,
				updatedAt: Date.now(),
				startedAt: this.startedAt,
			});
		} catch {
			// A missing live directory must never break a turn.
		}
	}

	stop(): void {
		if (this.timer !== undefined) clearInterval(this.timer);
		this.timer = undefined;
		removeHeartbeat(this.dir, process.pid);
	}
}
