import { Select } from "@/components/ui/select";
import type { Run } from "@/lib/api";

import { formatAbsoluteTime } from "./format";

interface RunPickerProps {
	runs: Run[];
	selectedRunId: string | null;
	onSelect: (runId: string) => void;
}

export function RunPicker({ runs, selectedRunId, onSelect }: RunPickerProps) {
	if (runs.length === 0) return null;

	const value = selectedRunId ?? runs[0]?.id ?? "";

	return (
		<div className="run-picker">
			<label htmlFor="run-picker" className="text-sm text-muted-foreground whitespace-nowrap">
				Viewing run
			</label>
			<Select
				id="run-picker"
				className="w-full min-w-0 px-3 py-2 bg-card"
				value={value}
				onChange={(e) => onSelect(e.target.value)}
			>
				{runs.map((run) => (
					<option key={run.id} value={run.id}>
						{run.title || formatAbsoluteTime(run.startedAt)} ·{" "}
						{run.endReason === "stopped" ? "stopped" : run.status}
					</option>
				))}
			</Select>
		</div>
	);
}
