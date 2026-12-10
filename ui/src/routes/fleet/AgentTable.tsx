import { ArrowUpRight, Bot, Search } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Input } from "@/components/ui/input";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { displayState, stateLabel } from "@/lib/agent-status";
import type { AgentRow } from "@/lib/api";
import { formatRelativeTime } from "./format";

const groups = [
	{ id: "all", label: "All agents", states: [] },
	{ id: "attention", label: "Need attention", states: ["blocked", "failed"] },
	{ id: "working", label: "Working", states: ["working"] },
	{ id: "waiting", label: "Waiting", states: ["queued", "waiting"] },
	{ id: "finished", label: "Finished", states: ["done", "stopped"] },
];
const priority: Record<string, number> = {
	blocked: 0,
	failed: 1,
	working: 2,
	queued: 3,
	waiting: 4,
	done: 5,
	stopped: 6,
};

export function AgentTable({ agents }: { agents: AgentRow[] }) {
	const [filter, setFilter] = useState("all");
	const [search, setSearch] = useState("");
	const selected = groups.find((group) => group.id === filter) ?? groups[0];
	const rows = agents
		.filter(
			(agent) =>
				(!selected?.states.length || selected.states.includes(displayState(agent))) &&
				[agent.agentName, agent.taskId, agent.capability]
					.join(" ")
					.toLowerCase()
					.includes(search.toLowerCase()),
		)
		.sort(
			(a, b) =>
				(priority[displayState(a)] ?? 7) - (priority[displayState(b)] ?? 7) ||
				a.agentName.localeCompare(b.agentName),
		);
	return (
		<div className="panel">
			<div className="panel-heading">
				<div>
					<h2>
						Your agent team{" "}
						<span className="ml-2 font-normal text-muted-foreground">{agents.length}</span>
					</h2>
					<p>Open an agent to see its activity or send direction.</p>
				</div>
			</div>
			<div className="agent-toolbar">
				<section className="agent-filters" aria-label="Filter agents by status">
					{groups.map((group) => (
						<button
							key={group.id}
							type="button"
							className="agent-filter"
							aria-pressed={filter === group.id}
							onClick={() => setFilter(group.id)}
						>
							{group.label}{" "}
							<span className="opacity-60 ml-1">
								{group.id === "all"
									? agents.length
									: agents.filter((agent) => group.states.includes(displayState(agent))).length}
							</span>
						</button>
					))}
				</section>
				<div className="relative agent-search">
					<Search
						className="absolute left-3 top-2.5 size-4 text-muted-foreground"
						aria-hidden="true"
					/>
					<Input
						aria-label="Search agents or tasks"
						placeholder="Find an agent…"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
						className="pl-9 h-9 text-xs"
					/>
				</div>
			</div>
			<Table>
				<TableHeader>
					<TableRow className="bg-muted/40 hover:bg-muted/40">
						<TableHead className="px-6">Agent</TableHead>
						<TableHead>Status</TableHead>
						<TableHead>Assigned task</TableHead>
						<TableHead className="pr-6 text-right">Last activity</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((agent) => (
						<TableRow key={agent.id}>
							<TableCell className="px-6 py-4">
								<div className="flex items-center gap-3">
									<span className="agent-avatar">
										<Bot className="size-4" aria-hidden="true" />
									</span>
									<div>
										<Link
											className="agent-name-link text-sm"
											to={
												"/agents/" +
												encodeURIComponent(agent.agentName) +
												(agent.runId ? `?run=${encodeURIComponent(agent.runId)}` : "")
											}
										>
											{agent.agentName}
											<ArrowUpRight className="size-3.5 text-muted-foreground" />
										</Link>
										<p className="text-xs text-muted-foreground mt-0.5 capitalize">
											{agent.capability}
											{agent.parentAgent ? ` · reports to ${agent.parentAgent}` : ""}
										</p>
									</div>
								</div>
							</TableCell>
							<TableCell>
								<span className={`status-chip status-${displayState(agent)}`}>
									{stateLabel(agent)}
								</span>
								{agent.waitingForCapacity && (
									<p className="text-xs text-muted-foreground mt-1">
										Waiting for a slot · starts automatically
									</p>
								)}
							</TableCell>
							<TableCell className="text-xs text-muted-foreground max-w-64">
								<span className="block truncate" title={agent.taskId}>
									{agent.taskId ||
										(agent.capability === "coordinator"
											? "Coordinating the run"
											: "No task assigned")}
								</span>
							</TableCell>
							<TableCell className="text-xs text-muted-foreground text-right pr-6 whitespace-nowrap">
								{formatRelativeTime(agent.lastActivity)}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			{rows.length === 0 && (
				<div className="py-10 px-6 text-center">
					<Bot className="size-7 mx-auto mb-3 text-muted-foreground" />
					<p className="font-medium">
						{agents.length === 0 ? "Your team will appear here" : "No agents match this view"}
					</p>
					<p className="text-sm text-muted-foreground mt-1">
						{agents.length === 0
							? "Give the coordinator a goal in Conversation to begin."
							: "Try a different status or search term."}
					</p>
				</div>
			)}
		</div>
	);
}
