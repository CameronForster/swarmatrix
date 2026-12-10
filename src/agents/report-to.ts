/**
 * Who an agent reports to, and which run an agent belongs to.
 *
 * Several jobs (runs, each with its own named persistent coordinator) share one
 * project, so an agent without an explicit parent must report to its own job's
 * coordinator rather than a literal `coordinator`. These are pure functions;
 * callers pass `getRun` so this module needs no store.
 */

import type { AgentSession, Run } from "../types.ts";

type GetRun = (id: string) => Run | null;

/** `parentAgent`, else the run's coordinator name, else the literal `coordinator`. */
export function resolveReportTo(
	session: Pick<AgentSession, "parentAgent" | "runId">,
	getRun: GetRun,
): string {
	if (session.parentAgent) return session.parentAgent;
	if (session.runId) {
		const name = getRun(session.runId)?.coordinatorName;
		if (name) return name;
	}
	return "coordinator";
}

/**
 * Pick the run a newly slung agent joins, and who it reports to when it has no
 * explicit parent. Order: the parent's run, then the slinger's run when the
 * slinger is a coordinator, then the project's current run.
 */
export function resolveSpawnRun(opts: {
	parentSession: AgentSession | null;
	slingerSession: AgentSession | null;
	currentRunId: string | null;
}): { runId: string | null; reportTo: string | null } {
	const { parentSession, slingerSession, currentRunId } = opts;
	if (parentSession?.runId) {
		return { runId: parentSession.runId, reportTo: parentSession.agentName };
	}
	if (slingerSession?.capability === "coordinator" && slingerSession.runId) {
		return { runId: slingerSession.runId, reportTo: slingerSession.agentName };
	}
	return { runId: currentRunId, reportTo: null };
}

/** True when `existing` belongs to a different run that is still active. */
export function nameTakenByActiveJob(
	existing: AgentSession | null,
	targetRunId: string,
	getRun: GetRun,
): boolean {
	if (!existing?.runId || existing.runId === targetRunId) return false;
	return getRun(existing.runId)?.status === "active";
}
