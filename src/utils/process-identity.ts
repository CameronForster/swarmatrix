/**
 * Confirm what a PID is before acting on it.
 *
 * Session rows keep the PID of an agent process long after that process may
 * have exited, and Windows reuses PIDs quickly. Killing "the coordinator's
 * PID" with `taskkill /T /F` could therefore take down an unrelated program
 * and its children — including the operator's own Claude Code session or the
 * Claude desktop app, which also have "claude" in their command lines. So a
 * PID only counts as our headless agent when its command line carries the
 * headless flags we spawn with, and (when known) it was created no later than
 * the agent was recorded as started.
 */

import { readFileSync } from "node:fs";
import { IS_WINDOWS } from "./platform.ts";
import { readWindowsProcessInfo } from "./windows-process.ts";

export interface ProcessInfo {
	commandLine: string;
	/** Process creation time, when the platform reports it. */
	startedAt: Date | null;
}

export interface ProcessIdentityDeps {
	isAlive?: (pid: number) => boolean;
	info?: (pid: number) => Promise<ProcessInfo | null>;
}

export interface AgentProcessExpectation {
	/**
	 * When the agent was recorded as started. A process created more than a
	 * minute after this is a different process that reused the PID.
	 */
	startedBefore?: Date | null;
}

function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Command line (and creation time where available) of a running process. */
export async function processInfo(pid: number): Promise<ProcessInfo | null> {
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	if (IS_WINDOWS) return readWindowsProcessInfo(pid);
	try {
		const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
		return { commandLine: raw.split("\0").filter(Boolean).join(" "), startedAt: null };
	} catch {
		// macOS and other systems without /proc
	}
	try {
		const proc = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)], {
			stdout: "pipe",
			stderr: "ignore",
		});
		if (proc.exitCode !== 0) return null;
		const out = new TextDecoder().decode(proc.stdout).trim();
		return out.length > 0 ? { commandLine: out, startedAt: null } : null;
	} catch {
		return null;
	}
}

/** Command line of a running process, or null. */
export async function processCommandLine(pid: number): Promise<string | null> {
	return (await processInfo(pid))?.commandLine ?? null;
}

/** The Claude Code CLI: its executable, or its npm package entry point. */
const CLAUDE_CLI =
	/[\\/"\s]claude(\.exe|\.cmd)?["\s]|^claude(\.exe)?\s|@anthropic-ai[\\/]claude-code/i;
/** Flags `buildDirectSpawn` always passes; interactive sessions never have them. */
const HEADLESS_PRINT = /(^|\s)-p(\s|$)/;
const STREAM_JSON = /--output-format\s+stream-json/;
/** Allowed gap between process creation and the recorded start (clock skew, slow spawn). */
const START_SLACK_MS = 60_000;

/**
 * True only when `pid` is running AND is a headless Claude Code agent process
 * of the kind Overstory spawns (and not one created after `startedBefore`).
 */
export async function isAgentProcess(
	pid: number,
	expect: AgentProcessExpectation = {},
	deps: ProcessIdentityDeps = {},
): Promise<boolean> {
	const isAlive = deps.isAlive ?? defaultIsAlive;
	if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
	if (!isAlive(pid)) return false;
	const info = await (deps.info ?? processInfo)(pid);
	if (info === null) return false;
	const cmd = ` ${info.commandLine} `;
	if (!CLAUDE_CLI.test(cmd) || !HEADLESS_PRINT.test(cmd) || !STREAM_JSON.test(cmd)) return false;
	const recorded = expect.startedBefore ?? null;
	if (recorded !== null && info.startedAt !== null) {
		if (info.startedAt.getTime() > recorded.getTime() + START_SLACK_MS) return false;
	}
	return true;
}
