import type { Run } from "@/lib/api";
import type { ChatTurn } from "./Thread";

/** Mail has no run ID; keep the conversation inside the selected run's lifetime. */
export function turnsForRun(turns: ChatTurn[], run: Run | undefined): ChatTurn[] {
	if (!run) return [];
	const start = Date.parse(run.startedAt);
	const end = run.completedAt ? Date.parse(run.completedAt) : Number.POSITIVE_INFINITY;
	return turns.filter((turn) => {
		const time = Date.parse(turn.createdAt);
		return time >= start && time <= end;
	});
}
