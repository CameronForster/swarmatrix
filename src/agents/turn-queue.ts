/**
 * Per-agent turn hand-off files shared by `ov sling`, `ov serve` and the
 * dashboard's "open in terminal".
 *
 * pending-turn.ndjson — a spawn-per-turn agent's first user turn, written by
 *   `ov sling` when a live `ov serve` owns the project. Sling returns at once
 *   and the server runs the turn, so several builders work in parallel instead
 *   of one after another (sling used to block for the whole first turn).
 *
 * attached.json — an operator has the agent's session open in an interactive
 *   terminal (`claude --resume`). The server holds mail and queued turns while
 *   it is open, so two processes never write the same conversation.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function stateDir(overstoryDir: string, agentName: string): string {
	return join(overstoryDir, "agents", agentName);
}

export function pendingTurnPath(overstoryDir: string, agentName: string): string {
	return join(stateDir(overstoryDir, agentName), "pending-turn.ndjson");
}

export function writePendingTurn(overstoryDir: string, agentName: string, ndjson: string): void {
	mkdirSync(stateDir(overstoryDir, agentName), { recursive: true });
	writeFileSync(pendingTurnPath(overstoryDir, agentName), ndjson);
}

/** The queued first turn, or null when there is none. */
export function readPendingTurn(overstoryDir: string, agentName: string): string | null {
	try {
		const text = readFileSync(pendingTurnPath(overstoryDir, agentName), "utf8");
		return text.trim().length > 0 ? text : null;
	} catch {
		return null;
	}
}

export function clearPendingTurn(overstoryDir: string, agentName: string): void {
	rmSync(pendingTurnPath(overstoryDir, agentName), { force: true });
}

// === Operator terminal ===

export interface AttachedState {
	/** PID of the interactive claude process, null while it is still being located. */
	pid: number | null;
	sessionId: string;
	startedAt: string;
}

/** How long a launch may take to show up as a process before the hold lapses. */
const ATTACH_GRACE_MS = 60_000;

export function attachedStatePath(overstoryDir: string, agentName: string): string {
	return join(stateDir(overstoryDir, agentName), "attached.json");
}

export function writeAttached(overstoryDir: string, agentName: string, state: AttachedState): void {
	mkdirSync(stateDir(overstoryDir, agentName), { recursive: true });
	writeFileSync(attachedStatePath(overstoryDir, agentName), `${JSON.stringify(state, null, 2)}\n`);
}

export function readAttached(overstoryDir: string, agentName: string): AttachedState | null {
	try {
		const parsed = JSON.parse(
			readFileSync(attachedStatePath(overstoryDir, agentName), "utf8"),
		) as Partial<AttachedState>;
		if (typeof parsed.sessionId !== "string") return null;
		return {
			pid: typeof parsed.pid === "number" ? parsed.pid : null,
			sessionId: parsed.sessionId,
			startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
		};
	} catch {
		return null;
	}
}

export function clearAttached(overstoryDir: string, agentName: string): void {
	rmSync(attachedStatePath(overstoryDir, agentName), { force: true });
}

function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * True while an operator terminal is open on the agent. A closed terminal (dead
 * PID) or a launch that never produced a process clears the state.
 */
export function isAgentAttached(
	overstoryDir: string,
	agentName: string,
	deps: { isAlive?: (pid: number) => boolean; now?: () => number } = {},
): boolean {
	const state = readAttached(overstoryDir, agentName);
	if (state === null) return false;
	const isAlive = deps.isAlive ?? defaultIsAlive;
	if (state.pid !== null) {
		if (isAlive(state.pid)) return true;
	} else {
		const started = Date.parse(state.startedAt);
		const now = (deps.now ?? Date.now)();
		if (!Number.isNaN(started) && now - started < ATTACH_GRACE_MS) return true;
	}
	clearAttached(overstoryDir, agentName);
	return false;
}
