import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { stateLabel } from "@/lib/agent-status";
import { type AgentDetailRow, type AgentState, fetchAgentDetail } from "@/lib/api";
import { AgentControls } from "@/routes/agent/AgentControls";
import { AgentTimeline } from "@/routes/agent/AgentTimeline";

const STATE_VARIANT: Record<AgentState, "default" | "secondary" | "outline" | "destructive"> = {
	working: "default",
	in_turn: "default",
	between_turns: "secondary",
	booting: "secondary",
	completed: "outline",
	stalled: "destructive",
	zombie: "destructive",
};

/** What the agent is doing right now, in words. */
export function liveLabel(agent: AgentDetailRow): string | null {
	if (agent.attached) return "open in a terminal — mail held";
	if (agent.state === "completed") return "finished";
	if (agent.state === "zombie") return "stopped";
	// The queued first-turn file stays until that turn completes, so a running
	// turn must win over "starting".
	if (agent.turnActive) return "working now";
	if (agent.pendingFirstTurn) return "starting…";
	if (agent.state === "between_turns") return "idle — wakes on new mail";
	return null;
}

export function AgentDetail() {
	const { name } = useParams<{ name: string }>();
	const agentQuery = useQuery({
		queryKey: ["agent", name],
		queryFn: () => fetchAgentDetail(name ?? ""),
		enabled: Boolean(name),
		refetchInterval: 3000,
	});
	const agent = agentQuery.data;
	const live = agent ? liveLabel(agent) : null;

	if (!name) return null;

	return (
		<div className="flex flex-col h-full">
			<div className="flex flex-col gap-3 px-6 py-4 border-b border-border shrink-0">
				<div className="flex flex-wrap items-center gap-3">
					<h1 className="text-xl font-semibold tracking-tight font-mono">{name}</h1>
					{agent && <Badge variant={STATE_VARIANT[agent.state]}>{stateLabel(agent)}</Badge>}
					{live && <span className="text-sm text-muted-foreground">{live}</span>}
				</div>
				{agent && (
					<div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
						<span>
							Role: <span className="text-foreground">{agent.capability}</span>
						</span>
						{agent.parentAgent && (
							<span>
								Parent:{" "}
								<Link
									className="text-foreground underline-offset-4 hover:underline"
									to={`/agents/${encodeURIComponent(agent.parentAgent)}`}
								>
									{agent.parentAgent}
								</Link>
							</span>
						)}
						{agent.taskId && (
							<span>
								Task: <span className="font-mono text-foreground">{agent.taskId}</span>
							</span>
						)}
						{agent.branchName && (
							<span>
								Branch: <span className="font-mono text-foreground">{agent.branchName}</span>
							</span>
						)}
					</div>
				)}
				{agent && <AgentControls key={agent.agentName} agent={agent} className="max-w-3xl" />}
				{agentQuery.error && (
					<p className="text-sm text-destructive">
						{agentQuery.error instanceof Error ? agentQuery.error.message : "Agent not found"}
					</p>
				)}
			</div>
			<AgentTimeline agentName={name} className="flex-1" />
		</div>
	);
}
