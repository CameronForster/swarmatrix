import { join } from "node:path";
import { clearPendingTurn, readAttached } from "../../agents/turn-queue.ts";
import {
	getRunControl,
	listRunControls,
	recordStoppedSession,
	setRunControl,
} from "../../runs/control.ts";
import { createRunStore, createSessionStore } from "../../sessions/store.ts";
import { type AgentActionDeps, stopAgentAction } from "./agent-actions.ts";

const inProgress = new Map<string, Promise<string[]>>();

/** Persist the stop before touching processes, so no mail, recovery or spawn can restart work. */
export async function stopRun(
	deps: AgentActionDeps,
	runId: string,
	reason = "Stopped by operator",
): Promise<string[]> {
	const dir = join(deps.projectRoot, ".overstory");
	const key = `${dir}:${runId}`;
	const pending = inProgress.get(key);
	if (pending) return pending;
	setRunControl(dir, runId, "stop", reason);
	const work = (async () => {
		const sessions = createSessionStore(join(dir, "sessions.db"));
		const failures: string[] = [];
		const initialRuns = createRunStore(join(dir, "sessions.db"));
		let wasActive = false;
		try {
			wasActive = initialRuns.getRun(runId)?.status === "active";
		} finally {
			initialRuns.close();
		}
		try {
			// Stop the coordinator first. All children, including failed ones with a
			// leftover process, are then stopped without deleting their worktrees.
			const agents = sessions.getByRun(runId).sort((a, b) => a.depth - b.depth);
			for (const agent of agents) {
				const current = sessions.getByName(agent.agentName);
				if (current?.id !== agent.id || current.runId !== runId) continue;
				clearPendingTurn(dir, agent.agentName);
				if (agent.state === "completed" && !readAttached(dir, agent.agentName)) continue;
				try {
					await stopAgentAction(deps, agent.agentName);
					recordStoppedSession(dir, runId, agent.id);
				} catch (error) {
					failures.push(`${agent.agentName}: ${String(error)}`);
				}
			}
			if (failures.length === 0) {
				setRunControl(dir, runId, "settled");
				const runs = createRunStore(join(dir, "sessions.db"));
				try {
					if (wasActive || runs.getRun(runId)?.endReason === "stopped")
						runs.endRun(runId, "stopped");
				} finally {
					runs.close();
				}
			}
			return failures;
		} finally {
			sessions.close();
		}
	})();
	inProgress.set(key, work);
	try {
		return await work;
	} finally {
		inProgress.delete(key);
	}
}

/** Also reconciles stopped runs after a crash or a spawn that was already in flight. */
export async function enforceRunControls(deps: AgentActionDeps, now = Date.now()): Promise<void> {
	const dir = join(deps.projectRoot, ".overstory");
	for (const control of listRunControls(dir)) {
		const runs = createRunStore(join(dir, "sessions.db"));
		let ended = false;
		try {
			ended = runs.getRun(control.runId)?.status === "completed";
		} finally {
			runs.close();
		}
		if (ended && (control.state === "running" || control.state === "paused")) continue;
		if (control.state === "running" && now >= control.deadline) {
			await stopRun(deps, control.runId, "Time limit reached");
		} else if (control.state === "stopping") {
			await stopRun(deps, control.runId, control.reason ?? undefined);
		} else if (control.state === "stopped") {
			const sessions = createSessionStore(join(dir, "sessions.db"));
			let remaining = false;
			try {
				remaining = sessions
					.getByRun(control.runId)
					.some((s) => s.state !== "completed" || readAttached(dir, s.agentName) !== null);
			} finally {
				sessions.close();
			}
			if (remaining)
				await stopRun(deps, control.runId, getRunControl(dir, control.runId)?.reason ?? undefined);
		}
	}
}
