import { describe, expect, test } from "bun:test";
import type { Run } from "@/lib/api";
import { turnsForRun } from "./run-thread";
import type { ChatTurn } from "./Thread";

const run: Run = {
	id: "selected",
	startedAt: "2026-12-10T01:00:00Z",
	completedAt: "2026-12-10T02:00:00Z",
	status: "completed",
	agentCount: 0,
	coordinatorSessionId: null,
	coordinatorName: null,
};
const turn = (id: string, createdAt: string): ChatTurn => ({
	id,
	createdAt,
	kind: "operator",
	body: "message",
	subject: "test",
	threadId: null,
});
const messages = [
	turn("earlier-run", "2026-12-10T00:59:59Z"),
	turn("start", run.startedAt),
	turn("inside", "2026-12-10T01:30:00Z"),
	turn("end", run.completedAt ?? ""),
	turn("later-run", "2026-12-10T02:00:01Z"),
];

describe("selected run conversation", () => {
	test("excludes messages from previous and subsequent runs", () => {
		expect(turnsForRun(messages, run).map((message) => message.id)).toEqual([
			"start",
			"inside",
			"end",
		]);
	});
	test("keeps new messages for a run still in progress", () => {
		expect(
			turnsForRun(messages, { ...run, completedAt: null }).map((message) => message.id),
		).toEqual(["start", "inside", "end", "later-run"]);
	});
	test("does not expose another conversation while the run loads", () => {
		expect(turnsForRun(messages, undefined)).toEqual([]);
	});
});
