import { describe, expect, test } from "bun:test";
import type { AgentSession, Run } from "../types.ts";
import { nameTakenByActiveJob, resolveReportTo, resolveSpawnRun } from "./report-to.ts";

function session(overrides: Partial<AgentSession>): AgentSession {
	return {
		id: "s-1",
		agentName: "x",
		capability: "builder",
		worktreePath: "/tmp/x",
		branchName: "b",
		taskId: "t-1",
		tmuxSession: "",
		state: "working",
		pid: null,
		parentAgent: null,
		depth: 0,
		runId: null,
		startedAt: "2026-01-01T00:00:00.000Z",
		lastActivity: "2026-01-01T00:00:00.000Z",
		escalationLevel: 0,
		stalledSince: null,
		transcriptPath: null,
		...overrides,
	};
}

function run(id: string, overrides: Partial<Run> = {}): Run {
	return {
		id,
		startedAt: "2026-01-01T00:00:00.000Z",
		completedAt: null,
		agentCount: 0,
		coordinatorSessionId: null,
		coordinatorName: null,
		status: "active",
		title: null,
		endReason: null,
		...overrides,
	};
}

const coordA = session({ agentName: "coord-a", capability: "coordinator", runId: "run-a" });

describe("resolveSpawnRun", () => {
	test("a coordinator slinging without a parent puts the agent in its own run", () => {
		expect(
			resolveSpawnRun({ parentSession: null, slingerSession: coordA, currentRunId: "run-b" }),
		).toEqual({ runId: "run-a", reportTo: "coord-a" });
	});

	test("the parent's run and name win", () => {
		const lead = session({ agentName: "lead-x", capability: "lead", runId: "run-a" });
		expect(
			resolveSpawnRun({ parentSession: lead, slingerSession: lead, currentRunId: "run-b" }),
		).toEqual({ runId: "run-a", reportTo: "lead-x" });
	});

	test("a non-coordinator slinger without a parent falls back to the current run", () => {
		const builder = session({ agentName: "b-1", runId: "run-a" });
		expect(
			resolveSpawnRun({ parentSession: null, slingerSession: builder, currentRunId: "run-b" }),
		).toEqual({ runId: "run-b", reportTo: null });
	});

	test("no slinger session falls back to the current run", () => {
		expect(
			resolveSpawnRun({ parentSession: null, slingerSession: null, currentRunId: null }),
		).toEqual({ runId: null, reportTo: null });
	});

	test("a coordinator without a run falls back to the current run", () => {
		const bare = session({ agentName: "coord-z", capability: "coordinator", runId: null });
		expect(
			resolveSpawnRun({ parentSession: null, slingerSession: bare, currentRunId: "run-b" }),
		).toEqual({ runId: "run-b", reportTo: null });
	});
});

describe("resolveReportTo", () => {
	test("uses the run's coordinator when there is no parent", () => {
		const getRun = () => run("run-a", { coordinatorName: "coord-a" });
		expect(resolveReportTo({ parentAgent: null, runId: "run-a" }, getRun)).toBe("coord-a");
	});

	test("prefers the parent", () => {
		const getRun = () => run("run-a", { coordinatorName: "coord-a" });
		expect(resolveReportTo({ parentAgent: "lead-1", runId: "run-a" }, getRun)).toBe("lead-1");
	});

	test("falls back to the literal coordinator for an unknown run or no run", () => {
		expect(resolveReportTo({ parentAgent: null, runId: "run-x" }, () => null)).toBe("coordinator");
		expect(resolveReportTo({ parentAgent: null, runId: null }, () => null)).toBe("coordinator");
	});
});

describe("nameTakenByActiveJob", () => {
	const finished = session({ agentName: "lead-1", state: "completed", runId: "run-a" });
	const runs: Record<string, Run> = {
		"run-a": run("run-a"),
		"run-done": run("run-done", { status: "completed" }),
	};
	const getRun = (id: string) => runs[id] ?? null;

	test("true for a finished agent of another active run", () => {
		expect(nameTakenByActiveJob(finished, "run-b", getRun)).toBe(true);
	});

	test("false when that run is no longer active", () => {
		expect(nameTakenByActiveJob({ ...finished, runId: "run-done" }, "run-b", getRun)).toBe(false);
	});

	test("false for the same run, no run, or no existing agent", () => {
		expect(nameTakenByActiveJob(finished, "run-a", getRun)).toBe(false);
		expect(nameTakenByActiveJob({ ...finished, runId: null }, "run-b", getRun)).toBe(false);
		expect(nameTakenByActiveJob(null, "run-b", getRun)).toBe(false);
	});
});
