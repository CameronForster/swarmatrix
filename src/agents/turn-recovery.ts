/**
 * Recover spawn-per-turn workers whose turn was cut off by an `ov serve` stop.
 *
 * Since `ov serve` now runs workers' first turns (and always ran their mail
 * turns), stopping the server mid-turn leaves a session in `in_turn` with no
 * process. Nothing would ever wake it again: its parent waits for a
 * `worker_done` that never comes. At startup the server settles such sessions
 * to `between_turns` and mails the agent a note to carry on; the normal
 * dispatcher then resumes its claude session with that note.
 */

import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createEventStore } from "../events/store.ts";
import { createMailClient } from "../mail/client.ts";
import { createMailStore } from "../mail/store.ts";
import { openSessionStore } from "../sessions/compat.ts";
import { createRunStore } from "../sessions/store.ts";
import type { AgentSession } from "../types.ts";
import { isTaskScopedCapability, terminalMailTypesFor } from "./capabilities.ts";
import { resolveReportTo } from "./report-to.ts";
import { readTurnLock } from "./turn-lock.ts";
import { clearPendingTurn, readPendingTurn } from "./turn-queue.ts";

export interface TurnRecoveryDeps {
	isAlive?: (pid: number) => boolean;
	/** PID holding the agent's turn lock, or null (test injection). */
	lockHolder?: (agentName: string) => number | null;
}

const CONTINUE_SUBJECT = "Your last turn was interrupted";
const CONTINUE_BODY =
	"The Overstory server stopped while you were working, so your previous turn was cut off part-way. Check where you got to (git status, your task, your mail) and continue your assigned task. Send worker_done to your parent when it is finished, as usual.";

function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readTurnPid(overstoryDir: string, agentName: string): number | null {
	try {
		const value = Number.parseInt(
			readFileSync(join(overstoryDir, "agents", agentName, "turn.pid"), "utf8").trim(),
			10,
		);
		return Number.isSafeInteger(value) && value > 0 ? value : null;
	} catch {
		return null;
	}
}

/**
 * A queued first turn failed `attempts` times and is abandoned: mark the agent
 * `zombie` (it never started, so it must not keep a concurrency slot, look
 * "booting" forever, or be woken by later mail), record an error event on its
 * timeline, and tell the parent waiting on it.
 */
export function abandonFirstTurn(
	overstoryDir: string,
	session: AgentSession,
	attempts: number,
	error: unknown,
): void {
	const reason = error instanceof Error ? error.message : String(error);
	try {
		const { store } = openSessionStore(overstoryDir);
		try {
			store.updateState(session.agentName, "zombie");
		} finally {
			store.close();
		}
	} catch {
		// best effort — the event and mail below still surface the failure
	}
	try {
		const events = createEventStore(join(overstoryDir, "events.db"));
		try {
			events.insert({
				runId: session.runId,
				agentName: session.agentName,
				sessionId: null,
				eventType: "error",
				toolName: null,
				toolArgs: null,
				toolDurationMs: null,
				level: "error",
				data: JSON.stringify({ type: "first_turn_failed", attempts, reason }),
			});
		} finally {
			events.close();
		}
	} catch {
		// best effort
	}
	try {
		const mail = createMailStore(join(overstoryDir, "mail.db"));
		try {
			const to = resolveReportTo(session, (id) => {
				const runs = createRunStore(join(overstoryDir, "sessions.db"));
				try {
					return runs.getRun(id);
				} finally {
					runs.close();
				}
			});
			createMailClient(mail).send({
				from: session.agentName,
				to,
				subject: `${session.agentName} could not start`,
				body: `The first turn of ${session.agentName} failed ${attempts} times and was abandoned (${reason}). Its task was not done. Sling a new agent for it under a different name, or handle it another way.`,
				type: "error",
				priority: "high",
			});
		} finally {
			mail.close();
		}
	} catch {
		// best effort
	}
}

/** When the interrupted turn started: turn.pid is written at turn start. */
function turnPidMtime(overstoryDir: string, agentName: string): Date | null {
	try {
		return statSync(join(overstoryDir, "agents", agentName, "turn.pid")).mtime;
	} catch {
		return null;
	}
}

/** Did the agent send its capability's terminal mail after `since`? */
function sentTerminalMailSince(
	overstoryDir: string,
	agentName: string,
	capability: string,
	since: Date,
): boolean {
	const types = new Set<string>(terminalMailTypesFor(capability));
	const mail = createMailStore(join(overstoryDir, "mail.db"));
	try {
		return mail
			.getAll({ from: agentName })
			.some((m) => types.has(m.type) && Date.parse(m.createdAt) >= since.getTime());
	} finally {
		mail.close();
	}
}

/**
 * A spawn-per-turn session left `in_turn` by a runner that no longer exists:
 * no live process holds its turn lock (the runner — this server, another
 * server or a CLI `ov sling` — holds it until the turn is settled) and no
 * orphaned claude from that turn is still running.
 */
function isInterrupted(
	overstoryDir: string,
	session: AgentSession,
	isAlive: (pid: number) => boolean,
	lockHolder: (agentName: string) => number | null,
): boolean {
	if (!isTaskScopedCapability(session.capability)) return false;
	if (session.tmuxSession !== "") return false;
	if (session.state !== "in_turn") return false;
	const holder = lockHolder(session.agentName);
	if (holder !== null && isAlive(holder)) return false;
	// An orphaned claude that is still running finishes its turn by itself.
	const turnPid = readTurnPid(overstoryDir, session.agentName);
	return !(turnPid !== null && isAlive(turnPid));
}

function defaultLockHolder(overstoryDir: string, agentName: string): number | null {
	try {
		return readTurnLock(overstoryDir, agentName).heldByPid;
	} catch {
		return null;
	}
}

/** Names of agents whose turn was cut off (no side effects). */
export function findInterruptedTurns(overstoryDir: string, deps: TurnRecoveryDeps = {}): string[] {
	const isAlive = deps.isAlive ?? defaultIsAlive;
	const lockHolder = deps.lockHolder ?? ((name: string) => defaultLockHolder(overstoryDir, name));
	const { store } = openSessionStore(overstoryDir);
	try {
		return store
			.getAll()
			.filter((s) => isInterrupted(overstoryDir, s, isAlive, lockHolder))
			.map((s) => s.agentName);
	} finally {
		store.close();
	}
}

/**
 * Periodic check while `ov serve` runs (startup handles the common case). An
 * agent is recovered only when two consecutive ticks both find it
 * interrupted, so a turn that is just settling is never touched.
 */
export function createTurnRecoveryWatcher(
	overstoryDir: string,
	deps: TurnRecoveryDeps = {},
): { tick(): string[] } {
	let previous = new Set<string>();
	return {
		tick() {
			const current = new Set(findInterruptedTurns(overstoryDir, deps));
			const confirmed = [...current].filter((name) => previous.has(name));
			previous = current;
			if (confirmed.length === 0) return [];
			return recoverInterruptedTurns(overstoryDir, { ...deps, only: new Set(confirmed) });
		},
	};
}

/** Returns the names of the agents that were recovered (mailed to continue). */
export function recoverInterruptedTurns(
	overstoryDir: string,
	deps: TurnRecoveryDeps & { only?: ReadonlySet<string> } = {},
): string[] {
	const isAlive = deps.isAlive ?? defaultIsAlive;
	const lockHolder = deps.lockHolder ?? ((name: string) => defaultLockHolder(overstoryDir, name));
	const recovered: string[] = [];
	const { store } = openSessionStore(overstoryDir);
	try {
		for (const session of store.getAll()) {
			const name = session.agentName;
			if (deps.only && !deps.only.has(name)) continue;
			if (!isInterrupted(overstoryDir, session, isAlive, lockHolder)) continue;

			// A queued first turn that had already started would otherwise be
			// replayed from the top; the continue note replaces it.
			if (readPendingTurn(overstoryDir, name) !== null) clearPendingTurn(overstoryDir, name);
			const turnStartedAt = turnPidMtime(overstoryDir, name);
			rmSync(join(overstoryDir, "agents", name, "turn.pid"), { force: true });

			// The turn may have been cut off just after the agent reported done
			// (seen in the restart test: worker_done 2 s before the crash). Finish
			// it the way the turn-runner would have, instead of waking it again.
			if (
				turnStartedAt !== null &&
				sentTerminalMailSince(overstoryDir, name, session.capability, turnStartedAt)
			) {
				store.tryTransitionState(name, "completed");
				continue;
			}
			store.tryTransitionState(name, "between_turns");

			const mail = createMailStore(join(overstoryDir, "mail.db"));
			try {
				createMailClient(mail).send({
					from: "overstory",
					to: name,
					subject: CONTINUE_SUBJECT,
					body: CONTINUE_BODY,
					type: "status",
					priority: "high",
				});
			} finally {
				mail.close();
			}
			recovered.push(name);
		}
	} finally {
		store.close();
	}
	return recovered;
}
