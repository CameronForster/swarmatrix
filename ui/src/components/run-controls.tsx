import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock3, Loader2, Pause, Play, Square, Users } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { fetchRunControl, postRunControl, type Run } from "@/lib/api";

export function RunControls({ run }: { run: Run }) {
	const client = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirmStop, setConfirmStop] = useState(false);
	const query = useQuery({
		queryKey: ["run-control", run.id],
		queryFn: () => fetchRunControl(run.id),
		refetchInterval: 2000,
	});
	const control = query.data?.control;
	const status =
		control?.state === "stopped" || control?.state === "stopping"
			? control.state
			: run.endReason === "stopped"
				? "stopped"
				: run.status !== "active"
					? run.status
					: (control?.state ?? "active");
	const stopped = run.status !== "active" || status === "stopped" || status === "stopping";
	const paused = status === "paused";
	const minutes = control
		? Math.max(0, Math.ceil((control.deadline - (control.pausedAt ?? Date.now())) / 60000))
		: null;
	async function act(action: "pause" | "resume" | "stop") {
		setBusy(true);
		setError(null);
		try {
			await postRunControl(run.id, action);
			setConfirmStop(false);
			await Promise.all(
				[
					"run-control",
					"runs",
					"agents",
					"agent",
					"coordinator",
					"coordinator-state-page",
					"results",
				].map((key) => client.invalidateQueries({ queryKey: [key] })),
			);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	}
	return (
		<section className="run-toolbar" aria-label="Run controls">
			<span className={`status-chip capitalize status-${status}`}>
				{status === "active" ? "Running" : status}
			</span>
			<div className="run-toolbar-meta">
				{control && <span className="capitalize">{control.preset} run</span>}
				{control && !stopped && (
					<>
						<span>
							<Users className="size-3.5" />
							Up to {control.maxWorkers} workers
						</span>
						<span>
							<Clock3 className="size-3.5" />
							{minutes} min left
						</span>
					</>
				)}
				{!control && !query.isPending && !query.isError && !stopped && (
					<span>No run limits configured</span>
				)}
			</div>
			{!stopped && (
				<div className="run-toolbar-actions">
					<Button
						size="sm"
						variant="outline"
						disabled={busy || query.isPending || query.isError}
						onClick={() => void act(paused ? "resume" : "pause")}
					>
						{busy ? (
							<Loader2 className="size-3.5 animate-spin" />
						) : paused ? (
							<Play className="size-3.5" />
						) : (
							<Pause className="size-3.5" />
						)}
						{paused ? "Resume run" : "Pause run"}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						className="text-destructive hover:text-destructive"
						disabled={busy}
						onClick={() => setConfirmStop(true)}
					>
						<Square className="size-3.5" />
						Stop all
					</Button>
				</div>
			)}
			{paused && (
				<p className="run-notice">
					Paused. Current turns may finish; new work waits until you resume.
				</p>
			)}
			{control?.reason && <p className="run-notice">{control.reason}</p>}
			{(error || query.error) && (
				<p role="alert" className="w-full text-sm text-destructive">
					{error ?? query.error?.message}
				</p>
			)}
			<Dialog
				open={confirmStop}
				onOpenChange={(open) => {
					if (!busy) setConfirmStop(open);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Stop this run?</DialogTitle>
						<DialogDescription>
							This stops the coordinator and all agents in this run. Your work and saved reports
							will remain available in Results. Start a new run when you are ready to continue.
						</DialogDescription>
					</DialogHeader>
					{error && (
						<p role="alert" className="text-sm text-destructive">
							{error}
						</p>
					)}
					<DialogFooter>
						<Button variant="outline" disabled={busy} onClick={() => setConfirmStop(false)}>
							Keep running
						</Button>
						<Button variant="destructive" disabled={busy} onClick={() => void act("stop")}>
							{busy ? "Stopping…" : "Stop all agents"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}
