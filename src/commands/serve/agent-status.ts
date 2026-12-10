import type { AgentSession, StoredEvent } from "../../types.ts";
import type { AgentLiveState } from "./agent-actions.ts";

export type DisplayState =
	| "queued"
	| "working"
	| "waiting"
	| "blocked"
	| "done"
	| "failed"
	| "stopped";

export function agentDisplayState(
	agent: AgentSession,
	live: AgentLiveState,
	latest: StoredEvent | undefined,
	runStopped = false,
): DisplayState {
	if (agent.state === "zombie") return "failed";
	if (agent.state === "completed") return runStopped ? "stopped" : "done";
	if (agent.state === "stalled") return "blocked";
	if (live.attached) return "waiting";
	if (live.turnActive) return "working";
	if (live.pendingFirstTurn || agent.state === "booting") return "queued";
	if (agent.tmuxSession) return agent.state === "working" ? "working" : "waiting";
	if (agent.state === "in_turn") return "blocked"; // session says busy, but its process is gone
	if (agent.state === "between_turns") return "waiting";
	if (!latest) return "waiting";
	return ["result", "turn_end", "session_end"].includes(latest.eventType) ? "waiting" : "working";
}
