import { useQuery } from "@tanstack/react-query";
import { Download, FileCheck2, Link2, MessageSquare, Terminal } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { fetchRunResults, fetchRuns } from "@/lib/api";

export function Results() {
	const [params] = useSearchParams();
	const runs = useQuery({ queryKey: ["runs"], queryFn: () => fetchRuns(50) });
	const runId = params.get("run") ?? runs.data?.[0]?.id ?? null;
	const result = useQuery({
		queryKey: ["results", runId],
		queryFn: () => fetchRunResults(runId ?? ""),
		enabled: runId !== null,
		refetchInterval: 5000,
	});
	const data = result.data;
	function download() {
		if (!data) return;
		const text = [
			`# Run ${data.run.id}`,
			...data.messages.map((m) => `## ${m.subject}\n\n${m.body}`),
			...data.reports.map((r) => `## Report: ${r.taskId}\n\n${r.body}`),
			"## Sources",
			...data.sources,
			"## Files touched (tool evidence)",
			...data.touchedFiles,
			"## Recorded checks",
			...data.checks.map(
				(c) => `### ${c.agent}\n\n${c.command}\n\n${c.output ?? "No result recorded"}`,
			),
		].join("\n\n");
		const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
		const link = document.createElement("a");
		link.href = url;
		link.download = `${data.run.id}.md`;
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
	return (
		<div className="overview-page results-page">
			<div className="page-heading">
				<div>
					<h1>The work, collected</h1>
					<p>
						Answers, reports and the evidence behind them. Everything stays here after the run ends.
					</p>
				</div>
				<Button variant="outline" disabled={!data} onClick={download}>
					<Download className="size-4" />
					Export report
				</Button>
			</div>
			{(runs.error || result.error) && (
				<p role="alert" className="text-destructive">
					{runs.error?.message ?? result.error?.message}
				</p>
			)}
			{runs.isPending || (runId && result.isPending) ? (
				<p>Loading results…</p>
			) : !runId ? (
				<div className="panel p-8">
					<FileCheck2 className="size-7 text-primary mb-4" />
					<h2 className="font-semibold">Your results will have a home here</h2>
					<p className="text-sm text-muted-foreground mt-2 mb-5">
						Start a run to collect answers, reports and source links.
					</p>
					<Button asChild>
						<Link to="/coordinator?new=1">Start a run</Link>
					</Button>
				</div>
			) : null}
			{data && (
				<>
					<div className="overview-stats">
						{[
							{ label: "Answers & handoffs", value: data.messages.length, icon: MessageSquare },
							{ label: "Saved reports", value: data.reports.length, icon: FileCheck2 },
							{ label: "Sources", value: data.sources.length, icon: Link2 },
							{ label: "Recorded checks", value: data.checks.length, icon: Terminal },
						].map((item) => (
							<div className="panel overview-stat" key={item.label}>
								<div className="overview-stat-label">
									{item.label}
									<item.icon className="size-4" />
								</div>
								<p className="overview-stat-value">{item.value}</p>
							</div>
						))}
					</div>
					<p className="text-xs text-muted-foreground leading-6">
						Recorded usage:{" "}
						{data.usage.recordedCostUsd === null
							? "cost unavailable"
							: `US$${data.usage.recordedCostUsd.toFixed(2)} estimated`}{" "}
						· {data.usage.inputTokens.toLocaleString()} input /{" "}
						{data.usage.outputTokens.toLocaleString()} output tokens. Partial; may lag active
						agents.
					</p>
					<section className="panel p-6">
						<h2 className="font-semibold mb-3">Answers and handoffs</h2>
						{data.messages.length === 0 && (
							<p className="text-muted-foreground">No answers or handoffs saved yet.</p>
						)}
						{data.messages.map((m) => (
							<details key={m.id} className="border rounded-lg p-4 mb-3" open={m.to === "operator"}>
								<summary className="cursor-pointer font-medium">
									{m.subject}{" "}
									<span className="font-normal text-muted-foreground">
										· {m.from} · {m.type}
									</span>
								</summary>
								<p className="whitespace-pre-wrap break-words text-sm mt-3">{m.body}</p>
							</details>
						))}
					</section>
					<section className="panel p-6">
						<h2 className="font-semibold mb-3">Saved reports</h2>
						{data.reports.length === 0 && (
							<p className="text-muted-foreground">No task reports saved yet.</p>
						)}
						{data.reports.map((r) => (
							<details key={r.taskId} className="border rounded-lg p-4 mb-3">
								<summary className="cursor-pointer">{r.taskId}</summary>
								<p className="whitespace-pre-wrap break-words text-sm mt-3">{r.body}</p>
							</details>
						))}
					</section>
					<section className="panel p-6">
						<h2 className="font-semibold mb-3">Sources</h2>
						{data.sources.length === 0 && (
							<p className="text-muted-foreground">No source links recorded.</p>
						)}
						<ul className="space-y-2">
							{data.sources.map((url) => (
								<li key={url}>
									<a
										className="text-sm underline break-all"
										href={url}
										target="_blank"
										rel="noreferrer"
									>
										{url}
									</a>
								</li>
							))}
						</ul>
					</section>
					<section className="panel p-6">
						<h2 className="font-semibold mb-3">Files touched</h2>
						<p className="text-sm text-muted-foreground mb-2">
							Write/Edit tool evidence; shell edits and final Git changes may differ.
						</p>
						{data.touchedFiles.length ? (
							<pre className="text-xs whitespace-pre-wrap break-all">
								{data.touchedFiles.join("\n")}
							</pre>
						) : (
							<p className="text-muted-foreground">No file edits recorded.</p>
						)}
					</section>
					<section className="panel p-6">
						<h2 className="font-semibold mb-3">Checks</h2>
						{data.checks.length === 0 && (
							<p className="text-muted-foreground">No test, lint or typecheck commands recorded.</p>
						)}
						{data.checks.map((c, i) => (
							<details key={`${c.agent}-${i}`} className="border rounded-lg p-4 mb-3">
								<summary className="cursor-pointer text-sm break-words">
									{c.command} ·{" "}
									{c.output === null ? "No result" : c.isError ? "Tool error" : "Output recorded"}
								</summary>
								<pre className="whitespace-pre-wrap break-words text-xs mt-3">{c.output}</pre>
							</details>
						))}
					</section>
					{data.evidenceLimited && (
						<p className="text-sm text-muted-foreground">
							Activity evidence is limited to the first 5,000 events. Full logs remain in the agent
							timelines.
						</p>
					)}
				</>
			)}
		</div>
	);
}
