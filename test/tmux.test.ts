/** Tests for jumping to the pane that owns a live session. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { focusTmuxPane, tmuxArgs, tmuxSocketFromEnv } from "../src/tmux.ts";

/** The command word, ignoring the leading `-S socket` pair. */
const commandOf = (args: string[]): string =>
	args.find((arg) => ["display-message", "switch-client", "select-window", "select-pane"].includes(arg)) ?? args[0];

test("the socket is taken from the front of $TMUX", () => {
	assert.equal(tmuxSocketFromEnv("/tmp/tmux-1000/default,4242,0"), "/tmp/tmux-1000/default");
	assert.equal(tmuxSocketFromEnv(undefined), undefined);
	assert.equal(tmuxSocketFromEnv(""), undefined);
});

test("commands target the server when a socket is known", () => {
	assert.deepEqual(tmuxArgs({ pane: "%3", socket: "/tmp/sock" }, ["select-pane"]), ["-S", "/tmp/sock", "select-pane"]);
	assert.deepEqual(tmuxArgs({ pane: "%3" }, ["select-pane"]), ["select-pane"]);
});

test("focusing switches the client, then the window and the pane", () => {
	const calls: string[][] = [];
	const run = (args: string[]): string => {
		calls.push(args);
		if (commandOf(args) === "display-message") return "work\n";
		return "";
	};
	assert.equal(focusTmuxPane({ pane: "%3", socket: "/tmp/sock" }, run), true);
	assert.deepEqual(calls, [
		["-S", "/tmp/sock", "display-message", "-p", "-t", "%3", "#{session_name}"],
		["-S", "/tmp/sock", "switch-client", "-t", "work"],
		["-S", "/tmp/sock", "select-window", "-t", "%3"],
		["-S", "/tmp/sock", "select-pane", "-t", "%3"],
	]);
});

test("a detached session still selects the pane", () => {
	// switch-client fails when nothing is attached; moving the pane is still useful.
	const calls: string[][] = [];
	const run = (args: string[]): string => {
		calls.push(args);
		if (commandOf(args) === "display-message") return "work\n";
		if (commandOf(args) === "switch-client") throw new Error("no current client");
		return "";
	};
	assert.equal(focusTmuxPane({ pane: "%3" }, run), true);
	assert.deepEqual(
		calls.map(commandOf),
		["display-message", "switch-client", "select-window", "select-pane"],
	);
});

test("an unknown pane fails without throwing", () => {
	const run = (): string => {
		throw new Error("can't find pane");
	};
	assert.equal(focusTmuxPane({ pane: "%999" }, run), false);
	assert.equal(focusTmuxPane({ pane: "" }, run), false);
});
