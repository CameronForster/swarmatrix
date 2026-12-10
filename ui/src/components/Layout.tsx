import { useQuery } from "@tanstack/react-query";
import {
	Activity,
	ArrowUpRight,
	Compass,
	FileCheck2,
	Inbox,
	type LucideIcon,
	MessageSquare,
	Plus,
} from "lucide-react";
import { Link, NavLink, Outlet, useLocation, useSearchParams } from "react-router-dom";
import { ConnectionStatus } from "@/components/connection-status";
import { Logo } from "@/components/Logo";
import { RunControls } from "@/components/run-controls";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { fetchRuns } from "@/lib/api";
import { useWebSocket } from "@/lib/ws";
import { useGlobalWsStatus } from "@/lib/ws-status";
import { RunPicker } from "@/routes/fleet/RunPicker";

const sections: { to: string; label: string; detail: string; icon: LucideIcon }[] = [
	{ to: "/", label: "Overview", detail: "Your run at a glance", icon: Compass },
	{
		to: "/coordinator",
		label: "Conversation",
		detail: "Give direction and ask questions",
		icon: MessageSquare,
	},
	{ to: "/live", label: "Live activity", detail: "Follow the work as it happens", icon: Activity },
	{ to: "/results", label: "Results", detail: "Answers, reports and sources", icon: FileCheck2 },
	{ to: "/mail", label: "Messages", detail: "Agent handoffs and inbox", icon: Inbox },
];

export function Layout() {
	const location = useLocation();
	const [params, setParams] = useSearchParams();
	const runsQuery = useQuery({
		queryKey: ["runs"],
		queryFn: () => fetchRuns(50),
		refetchInterval: 5000,
	});
	const runs = runsQuery.data ?? [];
	const selectedRunId = params.get("run") ?? runs[0]?.id ?? null;
	const run = runs.find((row) => row.id === selectedRunId);
	const current = sections.find((section) => section.to === location.pathname);
	useWebSocket("/ws?mail=true");
	const wsStatus = useGlobalWsStatus();
	const newRunLink = "/coordinator?new=1";
	return (
		<div className="workspace-shell">
			<a className="skip-link" href="#workspace-main">
				Skip to content
			</a>
			<aside className="workspace-sidebar">
				<Link to="/" className="sidebar-brand" aria-label="Swarmatrix overview">
					<Logo size="sm" showWordmark />
				</Link>
				<div className="sidebar-intro">Your agent workspace</div>
				<Button asChild className="sidebar-new-run">
					<Link to={newRunLink}>
						<Plus className="size-4" />
						New run
					</Link>
				</Button>
				<nav aria-label="Main navigation" className="workspace-nav">
					{sections.map(({ to, label, icon: Icon }) => (
						<NavLink
							key={to}
							to={{
								pathname: to,
								search: selectedRunId ? new URLSearchParams({ run: selectedRunId }).toString() : "",
							}}
							end={to === "/"}
							className="workspace-nav-link"
						>
							<Icon className="size-[18px]" aria-hidden="true" />
							<span>{label}</span>
						</NavLink>
					))}
				</nav>
				<div className="sidebar-footer">
					<div className="flex items-center justify-between gap-2">
						<ConnectionStatus status={wsStatus} />
						<ThemeToggle />
					</div>
					<p>
						Plan the work. Follow the progress.
						<br />
						Keep the results.
					</p>
				</div>
			</aside>
			<div className="workspace-body">
				<header className="workspace-header">
					<div className="min-w-0">
						<p className="workspace-eyebrow">WORKSPACE</p>
						<p className="font-semibold text-base">{current?.label ?? "Agent details"}</p>
					</div>
					<div className="workspace-header-tools">
						<RunPicker
							runs={runs}
							selectedRunId={selectedRunId}
							onSelect={(id) =>
								setParams((prev) => {
									const next = new URLSearchParams(prev);
									next.set("run", id);
									return next;
								})
							}
						/>
						<Button asChild variant="outline" size="sm" className="mobile-new-run">
							<Link to={newRunLink}>
								<Plus className="size-4" />
								New run
							</Link>
						</Button>
					</div>
				</header>
				{run && <RunControls key={run.id} run={run} />}
				{runsQuery.error && (
					<div role="alert" className="workspace-alert">
						Could not load runs. {runsQuery.error.message}
					</div>
				)}
				{selectedRunId && !run && !runsQuery.isPending && (
					<div role="alert" className="workspace-alert">
						This run is not in the recent run list. Choose a run above.
					</div>
				)}
				<main id="workspace-main" className="workspace-main" tabIndex={-1}>
					<Outlet />
				</main>
				<footer className="workspace-mobile-footer">
					<span>Swarmatrix</span>
					<Link to="/results">
						Open results <ArrowUpRight className="size-3 inline" />
					</Link>
				</footer>
			</div>
		</div>
	);
}
