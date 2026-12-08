/**
 * Jumping to the tmux pane that owns a live session.
 *
 * Two pi processes cannot usefully share one session: the second one reads the
 * file as it was when it opened, so it never sees output the first one keeps
 * appending. Resuming a working session is therefore not an option — the only
 * honest move is to switch the user's terminal to the pane that is running it.
 */
import { execFileSync } from "node:child_process";

export interface TmuxTarget {
	/** Pane id, `%12`. */
	pane: string;
	/** Server socket from `$TMUX`, so we talk to the right server. */
	socket?: string;
}

/** `$TMUX` is `<socket>,<pid>,<index>`. */
export function tmuxSocketFromEnv(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const socket = value.split(",")[0];
	return socket.length > 0 ? socket : undefined;
}

/** Full argv for one tmux command, including `-S` when the socket is known. */
export function tmuxArgs(target: TmuxTarget, args: string[]): string[] {
	return target.socket === undefined ? args : ["-S", target.socket, ...args];
}

type Run = (args: string[]) => string;

const execRun: Run = (args) => execFileSync("tmux", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/**
 * Move the current client to the pane's window and select the pane. Failures are
 * non-fatal: a detached session cannot be switched to, but selecting the pane
 * still leaves the next attach in the right place.
 */
export function focusTmuxPane(target: TmuxTarget, run: Run = execRun): boolean {
	if (target.pane.length === 0) return false;
	let selected = false;
	try {
		const session = run(tmuxArgs(target, ["display-message", "-p", "-t", target.pane, "#{session_name}"])).trim();
		if (session.length > 0) {
			try {
				run(tmuxArgs(target, ["switch-client", "-t", session]));
			} catch {
				// Not attached anywhere: nothing to switch.
			}
		}
		try {
			run(tmuxArgs(target, ["select-window", "-t", target.pane]));
		} catch {
			// The window may already be current.
		}
		run(tmuxArgs(target, ["select-pane", "-t", target.pane]));
		selected = true;
	} catch {
		selected = false;
	}
	return selected;
}
