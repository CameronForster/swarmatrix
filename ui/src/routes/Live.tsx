import { useQuery } from "@tanstack/react-query";
import { LayoutGrid } from "lucide-react";
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingCard } from "@/components/ui/loading-card";
import { displayState, stateLabel } from "@/lib/agent-status";
import { type AgentRow, fetchAgentDetail, fetchAgents, fetchRuns } from "@/lib/api";
import { AgentControls } from "@/routes/agent/AgentControls";
import { AgentTimeline } from "@/routes/agent/AgentTimeline";
import { formatRelativeTime } from "./fleet/format";

const FINISHED = new Set(["completed", "zombie"]);

/** Coordinator first, then leads, then everyone else; oldest first within a tier. */
function rank(agent: AgentRow): number {
	if (agent.capability === "coordinator" || agent.capability === "orchestrator") return 0;
	if (agent.capability === "lead") return 1;
	return 2;
}

function AgentPanel({ agent }: { agent: AgentRow }) {
	const detail = useQuery({
		queryKey: ["agent", agent.agentName],
		queryFn: () => fetchAgentDetail(agent.agentName),
		refetchInterval: 3000,
	});
	const current = detail.data ?? null;
	const busy = displayState(current ?? agent) === "working";
	const live = stateLabel(current ?? agent);

	return (
		<section
			className="flex flex-col rounded-xl border border-border bg-card ring-1 ring-foreground/5 overflow-hidden h-[30rem]"
			aria-label={agent.agentName}
		>
			<header className="flex items-center gap-2 px-3 py-2 border-b border-border">
				<span
					aria-hidden="true"
					className={`size-2 rounded-full ${busy ? "bg-success animate-pulse motion-reduce:animate-none" : FINISHED.has(agent.state) ? "bg-muted-foreground/40" : "bg-warning"}`}
				/>
				<Link
					to={`/agents/${encodeURIComponent(agent.agentName)}${agent.runId ? `?run=${encodeURIComponent(agent.runId)}` : ""}`}
					className="font-mono text-sm font-medium hover:underline underline-offset-4 truncate"
				>
					{agent.agentName}
				</Link>
				<Badge variant="outline" className="shrink-0">
					{agent.capability}
				</Badge>
				<span className="ml-auto truncate text-xs text-muted-foreground">
					{live ?? agent.state.replace(/_/g, " ")}
				</span>
			</header>
			<div className="px-3 py-2 text-xs text-muted-foreground flex justify-between gap-2">
				<span className="truncate" title={agent.taskId}>
					{agent.taskId || "Coordinator"}
				</span>
				<span className="shrink-0">
					Activity {formatRelativeTime((current ?? agent).lastActivity)}
				</span>
			</div>
			{detail.error && (
				<p role="alert" className="px-3 text-xs text-destructive">
					{detail.error.message}
				</p>
			)}
			<AgentTimeline
				agentName={agent.agentName}
				limit={150}
				maxItems={60}
				compact
				className="flex-1"
			/>
			<footer className="border-t border-border p-2">
				<AgentControls agent={current ?? agent} compact />
			</footer>
		</section>
	);
}

/**
 * Every agent in the run side by side, each streaming its own activity — the
 * dashboard counterpart of watching a grid of tmux panes.
 */
export function Live() {
	const [params] = useSearchParams();
	const [showFinished, setShowFinished] = useState(false);
	const runsQuery = useQuery({
		queryKey: ["runs"],
		queryFn: () => fetchRuns(50),
		refetchInterval: 5000,
	});
	const runId = params.get("run") ?? runsQuery.data?.[0]?.id ?? null;
	const agentsQuery = useQuery({
		queryKey: ["agents", runId],
		queryFn: () => fetchAgents({ runId: runId ?? undefined }),
		enabled: runId !== null,
		refetchInterval: 3000,
	});

	const all = [...(agentsQuery.data ?? [])].sort(
		(a, b) => rank(a) - rank(b) || a.startedAt.localeCompare(b.startedAt),
	);
	const active = all.filter((a) => !FINISHED.has(a.state));
	const shown = showFinished || active.length === 0 ? all : active;
	const hiddenCount = all.length - shown.length;

	return (
		<div className="overview-page">
			<div className="page-heading">
				<div>
					<h1>Follow the work</h1>
					<p>
						{all.filter((a) => displayState(a) === "working").length} working ·{" "}
						{all.filter((a) => ["waiting", "queued"].includes(displayState(a))).length}{" "}
						waiting/queued ·{" "}
						{all.filter((a) => ["blocked", "failed"].includes(displayState(a))).length} need
						attention
					</p>
				</div>
				{(hiddenCount > 0 || showFinished) && (
					<Button variant="ghost" size="sm" onClick={() => setShowFinished((v) => !v)}>
						{showFinished ? "Hide finished" : `Show ${hiddenCount} finished`}
					</Button>
				)}
			</div>
			{(runsQuery.isLoading || agentsQuery.isLoading) && <LoadingCard label="Loading agents" />}
			{(runsQuery.error || agentsQuery.error) && (
				<p role="alert" className="text-destructive">
					{runsQuery.error?.message ?? agentsQuery.error?.message}
				</p>
			)}
			{!agentsQuery.isLoading && all.length === 0 && (
				<EmptyState
					icon={LayoutGrid}
					title="No agents in this run"
					description="Agents appear here as the coordinator assigns work. Start a run or open Conversation to give your team direction."
				/>
			)}
			<div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,26rem),1fr))]">
				{shown.map((agent) => (
					<AgentPanel key={agent.id} agent={agent} />
				))}
			</div>
		</div>
	);
}
