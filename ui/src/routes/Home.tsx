import { useQuery } from "@tanstack/react-query";
import {
	Activity,
	ArrowRight,
	BookOpen,
	CheckCheck,
	CircleHelp,
	Clock3,
	FileText,
	MessageSquare,
	Search,
	TriangleAlert,
	Wrench,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import { LoadingCard } from "@/components/ui/loading-card";
import { displayState } from "@/lib/agent-status";
import { fetchAgents, fetchRunResults, fetchRuns } from "@/lib/api";
import { AgentTable } from "./fleet/AgentTable";
import { formatAbsoluteTime, formatRelativeTime } from "./fleet/format";

export function Home() {
	const [params] = useSearchParams();
	const runsQuery = useQuery({
		queryKey: ["runs"],
		queryFn: () => fetchRuns(50),
		refetchInterval: 5000,
	});
	const runs = runsQuery.data ?? [];
	const runId = params.get("run") ?? runs[0]?.id ?? null;
	const run = runs.find((row) => row.id === runId);
	const agentsQuery = useQuery({
		queryKey: ["agents", runId],
		queryFn: () => fetchAgents({ runId: runId ?? undefined }),
		enabled: runId !== null,
		refetchInterval: 5000,
	});
	const results = useQuery({
		queryKey: ["results", runId],
		queryFn: () => fetchRunResults(runId ?? ""),
		enabled: run !== undefined,
		refetchInterval: 10000,
	});
	const agents = agentsQuery.data ?? [];
	const working = agents.filter((a) => displayState(a) === "working");
	const done = agents.filter((a) => displayState(a) === "done");
	const waiting = agents.filter((a) => ["waiting", "queued"].includes(displayState(a)));
	const attention = agents.filter((a) => ["blocked", "failed"].includes(displayState(a)));
	const stopped = agents.filter((a) => displayState(a) === "stopped");
	const href = (path: string) => path + (runId ? `?run=${encodeURIComponent(runId)}` : "");
	const answers = results.data?.messages.filter((m) => m.to === "operator") ?? [];
	const latestAnswer = [...answers].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
	const recentMessages = [...(results.data?.messages ?? [])]
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		.slice(0, 3);
	const error = runsQuery.error ?? agentsQuery.error;

	if (runsQuery.isPending || (runId && agentsQuery.isPending))
		return (
			<div className="overview-page">
				<LoadingCard label="Loading your workspace" />
			</div>
		);
	if (!error && runs.length === 0)
		return (
			<div className="overview-page">
				<section className="panel welcome-panel">
					<Logo size="md" />
					<p className="workspace-eyebrow mt-6">WELCOME TO SWARMATRIX</p>
					<h1>
						Give your agents a goal.
						<br />
						Keep the whole picture.
					</h1>
					<p className="text-muted-foreground max-w-lg leading-7">
						Start a run with what you want to achieve. Follow each agent’s progress here, give
						direction in the conversation, and keep the finished work in Results.
					</p>
					<Button asChild className="mt-6">
						<Link to="/coordinator?new=1">
							Start your first run <ArrowRight className="size-4" />
						</Link>
					</Button>
					<div className="welcome-options">
						{[
							{
								mode: "research",
								title: "Research a question",
								body: "Gather sources and compare what you find.",
								icon: Search,
							},
							{
								mode: "build",
								title: "Build something",
								body: "Make a change and verify the result.",
								icon: Wrench,
							},
							{
								mode: "review",
								title: "Get a second look",
								body: "Inspect existing work and report findings.",
								icon: BookOpen,
							},
						].map((item) => (
							<Link
								className="welcome-option"
								to={`/coordinator?new=1&preset=${item.mode}`}
								key={item.mode}
							>
								<item.icon className="size-5 text-primary" />
								<strong>{item.title}</strong>
								<p>{item.body}</p>
							</Link>
						))}
					</div>
				</section>
			</div>
		);
	return (
		<div className="overview-page">
			<div className="page-heading">
				<div>
					<p className="workspace-eyebrow">RUN OVERVIEW</p>
					<h1>{run?.title || "Your run, at a glance"}</h1>
					<p>
						{run
							? "Started " +
								formatAbsoluteTime(run.startedAt) +
								". Progress, handoffs and results in one place."
							: "Choose a run to follow its progress."}
					</p>
				</div>
				<Button asChild variant="outline">
					<Link to={href("/coordinator")}>
						<MessageSquare className="size-4" />
						Open conversation
					</Link>
				</Button>
			</div>
			{error && (
				<p role="alert" className="workspace-alert rounded-lg">
					{error.message}
				</p>
			)}
			{attention.length > 0 && (
				<div className="attention-banner">
					<TriangleAlert className="size-5 text-amber-600 shrink-0" />
					<div className="flex-1">
						<strong className="text-sm">
							{attention.length} {attention.length === 1 ? "agent needs" : "agents need"} attention
						</strong>
						<p>Review blocked or failed agents before deciding what to do next.</p>
					</div>
					<a href="#agent-team" className="panel-link">
						Review agents <ArrowRight className="size-4" />
					</a>
				</div>
			)}
			<div className="overview-stats">
				{[
					{
						label: "Working now",
						value: working.length,
						caption: "Agents with active work",
						icon: Activity,
					},
					{
						label: "Waiting / queued",
						value: waiting.length,
						caption: "Ready or waiting for direction",
						icon: Clock3,
					},
					{
						label: "Finished",
						value: done.length,
						caption: stopped.length
							? `${stopped.length} others stopped`
							: "Agents that completed their work",
						icon: CheckCheck,
					},
					{
						label: "Need attention",
						value: attention.length,
						caption: "Blocked or failed agents",
						icon: CircleHelp,
					},
				].map((item) => (
					<section key={item.label} className="panel overview-stat">
						<div className="overview-stat-label">
							<span>{item.label}</span>
							<item.icon className="size-4" aria-hidden="true" />
						</div>
						<p
							className={
								"overview-stat-value " +
								(item.label === "Need attention" && item.value ? "text-destructive" : "")
							}
						>
							{item.value}
						</p>
						<p className="overview-stat-caption">{item.caption}</p>
					</section>
				))}
			</div>
			<section id="agent-team">
				<AgentTable key={runId} agents={agents} />
			</section>
			<div className="overview-bottom">
				<section className="panel">
					<div className="panel-heading">
						<div>
							<h2>Latest answer</h2>
							<p>The most recent reply addressed to you</p>
						</div>
						<Link to={href("/results")} className="panel-link">
							All results <ArrowRight className="size-3.5" />
						</Link>
					</div>
					<div className="p-6">
						{results.error ? (
							<p role="alert" className="text-destructive text-sm">
								{results.error.message}
							</p>
						) : results.isPending ? (
							<p className="text-muted-foreground">Loading saved answers…</p>
						) : latestAnswer ? (
							<>
								<p className="font-semibold mb-2">{latestAnswer.subject}</p>
								<p className="whitespace-pre-wrap break-words text-sm leading-7 line-clamp-6">
									{latestAnswer.body}
								</p>
								<p className="text-xs text-muted-foreground mt-4">
									{latestAnswer.from} · {formatRelativeTime(latestAnswer.createdAt)}
								</p>
							</>
						) : (
							<div className="flex gap-4">
								<FileText className="size-6 text-muted-foreground shrink-0" />
								<div>
									<p className="font-medium">The next answer will appear here</p>
									<p className="text-muted-foreground text-sm mt-1 leading-6">
										Keep an eye on live activity while the team works. Reports and source links are
										saved in Results.
									</p>
									<Link to={href("/live")} className="panel-link mt-3">
										Follow live activity <ArrowRight className="size-3.5" />
									</Link>
								</div>
							</div>
						)}
					</div>
					{results.data && (
						<div className="border-t border-border px-6 py-3 text-xs text-muted-foreground flex flex-wrap gap-5">
							<span>{results.data.reports.length} saved reports</span>
							<span>{results.data.sources.length} sources</span>
							<span>{results.data.checks.length} recorded checks</span>
						</div>
					)}
				</section>
				<section className="panel">
					<div className="panel-heading">
						<div>
							<h2>Recent handoffs</h2>
							<p>Saved updates from the team</p>
						</div>
						<Link to={href("/mail")} className="panel-link">
							Messages <ArrowRight className="size-3.5" />
						</Link>
					</div>
					<div className="px-6">
						{recentMessages.length === 0 ? (
							<p className="py-6 text-sm text-muted-foreground">
								Agent reports and handoffs will appear as they arrive.
							</p>
						) : (
							recentMessages.map((message) => (
								<div key={message.id} className="py-4 border-b border-border last:border-0">
									<div className="flex items-start gap-3">
										<span className="agent-avatar">
											<MessageSquare className="size-4" />
										</span>
										<div className="min-w-0 flex-1">
											<p className="text-sm font-medium truncate">{message.subject}</p>
											<p className="text-xs text-muted-foreground mt-1">
												{message.from} · {formatRelativeTime(message.createdAt)}
											</p>
										</div>
									</div>
								</div>
							))
						)}
					</div>
				</section>
			</div>
		</div>
	);
}
