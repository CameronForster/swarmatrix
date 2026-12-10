import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import type { RunSettings } from "@/lib/api";

interface NewRunDialogProps {
	initialPreset?: RunSettings["preset"];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onStart: (subject: string, body: string, settings: RunSettings) => Promise<void>;
	isStarting: boolean;
	error: string | null;
}

function deriveSubject(subject: string, body: string): string {
	const trimmed = subject.trim();
	if (trimmed !== "") return trimmed;
	const firstLine = body.split("\n")[0]?.slice(0, 80).trim() ?? "";
	if (firstLine !== "") return firstLine;
	return "new run";
}

export function NewRunDialog({
	initialPreset = "build",
	open,
	onOpenChange,
	onStart,
	isStarting,
	error,
}: NewRunDialogProps) {
	const [subject, setSubject] = useState("");
	const [body, setBody] = useState("");
	const [preset, setPreset] = useState<RunSettings["preset"]>("build");
	const [maxWorkers, setMaxWorkers] = useState(4);
	const [timeLimitMinutes, setTimeLimitMinutes] = useState(60);
	useEffect(() => {
		if (open) {
			setPreset(initialPreset);
			setMaxWorkers(initialPreset === "build" ? 4 : 2);
		}
	}, [open, initialPreset]);

	useEffect(() => {
		if (!open) {
			setSubject("");
			setBody("");
		}
	}, [open]);

	const trimmedBody = body.trim();
	const canSubmit = trimmedBody !== "" && !isStarting;

	async function handleSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (!canSubmit) return;
		const finalSubject = deriveSubject(subject, body);
		await onStart(finalSubject, trimmedBody, { preset, maxWorkers, timeLimitMinutes });
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(value) => {
				if (!isStarting) onOpenChange(value);
			}}
		>
			<DialogContent className="max-h-[90vh] overflow-y-auto">
				<form onSubmit={handleSubmit} className="contents">
					<DialogHeader>
						<DialogTitle>Start a new run</DialogTitle>
						<DialogDescription>
							Describe the outcome you want. Your coordinator will plan the work and assemble a
							team.
						</DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-5">
						<div className="grid grid-cols-2 gap-4">
							<label className="col-span-2 text-sm font-medium">
								Run type
								<select
									aria-label="Run type"
									className="mt-1 block w-full border rounded-md bg-background p-2"
									value={preset}
									disabled={isStarting}
									onChange={(e) => {
										const value = e.target.value as RunSettings["preset"];
										setPreset(value);
										setMaxWorkers(value === "build" ? 4 : 2);
									}}
								>
									<option value="research">Research: gather and compare sources</option>
									<option value="build">Build: implement and verify changes</option>
									<option value="review">Review: inspect and report findings</option>
								</select>
							</label>
							<label className="text-sm font-medium">
								Maximum workers
								<input
									aria-label="Maximum workers"
									className="mt-1 w-full border rounded-md bg-background p-2"
									type="number"
									min={1}
									max={25}
									required
									value={maxWorkers}
									disabled={isStarting}
									onChange={(e) => setMaxWorkers(e.target.valueAsNumber)}
								/>
							</label>
							<label className="text-sm font-medium">
								Time limit (minutes)
								<input
									aria-label="Time limit (minutes)"
									className="mt-1 w-full border rounded-md bg-background p-2"
									type="number"
									min={1}
									max={1440}
									required
									value={timeLimitMinutes}
									disabled={isStarting}
									onChange={(e) => setTimeLimitMinutes(e.target.valueAsNumber)}
								/>
							</label>
							<p className="col-span-2 text-xs text-muted-foreground">
								Leads count toward the worker limit; extra tasks queue and start automatically. The
								run stops at the time limit; pauses do not count. Research and Review use workers
								that cannot edit files.
							</p>
						</div>
						<div className="flex flex-col gap-2">
							<label htmlFor="new-run-subject" className="text-sm font-medium">
								Task name <span className="text-muted-foreground font-normal">(optional)</span>
							</label>
							<input
								id="new-run-subject"
								type="text"
								value={subject}
								onChange={(e) => setSubject(e.target.value)}
								disabled={isStarting}
								placeholder="e.g. Compare hosting options"
								className="border border-border rounded-md px-3 py-2 text-sm bg-background placeholder:text-muted-foreground/70 focus:outline-none focus:ring-2 focus:ring-ring focus:border-transparent disabled:opacity-50 transition-shadow"
							/>
						</div>
						<div className="flex flex-col gap-2">
							<label htmlFor="new-run-body" className="text-sm font-medium">
								What would you like to accomplish?
							</label>
							<textarea
								id="new-run-body"
								value={body}
								onChange={(e) => setBody(e.target.value)}
								disabled={isStarting}
								rows={6}
								required
								placeholder="Describe your goal, any constraints, and what a good result looks like…"
								className="resize-y border border-border rounded-md px-3 py-2 text-sm leading-relaxed bg-background placeholder:text-muted-foreground/70 focus:outline-none focus:ring-2 focus:ring-ring focus:border-transparent disabled:opacity-50 transition-shadow"
							/>
						</div>
						{error !== null && (
							<div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
								{error}
							</div>
						)}
					</div>

					<DialogFooter>
						<Button
							type="button"
							variant="ghost"
							onClick={() => onOpenChange(false)}
							disabled={isStarting}
						>
							Cancel
						</Button>
						<Button type="submit" disabled={!canSubmit}>
							{isStarting ? "Starting…" : "Start run"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
