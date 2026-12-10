import type { AgentRow } from "./api";

export function displayState(agent: AgentRow): NonNullable<AgentRow["displayState"]> {
	if (agent.displayState) return agent.displayState;
	if (agent.state === "completed") return "done";
	if (agent.state === "zombie") return "failed";
	if (agent.state === "stalled") return "blocked";
	if (agent.turnActive) return "working";
	if (agent.pendingFirstTurn || agent.state === "booting") return "queued";
	if (agent.state === "between_turns") return "waiting";
	return "working";
}
export function stateLabel(agent: AgentRow): string {
	const state = displayState(agent);
	return state.charAt(0).toUpperCase() + state.slice(1);
}
