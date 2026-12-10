import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "../types.ts";
import { resolveCaller, resolveCallerRunId } from "./caller.ts";
import { createSessionStore } from "./store.ts";

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "caller-test-"));
	const store = createSessionStore(join(dir, "sessions.db"));
	const session: AgentSession = {
		id: "s-1",
		agentName: "coord-a",
		capability: "coordinator",
		worktreePath: dir,
		branchName: "main",
		taskId: "",
		tmuxSession: "",
		state: "working",
		pid: 1,
		parentAgent: null,
		depth: 0,
		runId: "run-a",
		startedAt: new Date().toISOString(),
		lastActivity: new Date().toISOString(),
		escalationLevel: 0,
		stalledSince: null,
		transcriptPath: null,
	};
	store.upsert(session);
	store.close();
	await Bun.write(join(dir, "current-run.txt"), "run-b\n");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true }).catch(() => {});
});

describe("resolveCaller", () => {
	test("returns null when OVERSTORY_AGENT_NAME is unset or blank", () => {
		expect(resolveCaller(dir, {})).toBeNull();
		expect(resolveCaller(dir, { OVERSTORY_AGENT_NAME: "  " })).toBeNull();
	});

	test("finds the coordinator session", () => {
		const caller = resolveCaller(dir, { OVERSTORY_AGENT_NAME: "coord-a" });
		expect(caller?.name).toBe("coord-a");
		expect(caller?.isCoordinator).toBe(true);
	});

	test("unknown name has no session and is not a coordinator", () => {
		const caller = resolveCaller(dir, { OVERSTORY_AGENT_NAME: "ghost" });
		expect(caller).toEqual({ name: "ghost", session: null, isCoordinator: false });
	});
});

describe("resolveCallerRunId", () => {
	test("prefers the caller's session run over current-run.txt", async () => {
		expect(await resolveCallerRunId(dir, { OVERSTORY_AGENT_NAME: "coord-a" })).toBe("run-a");
	});

	test("falls back to current-run.txt without an env name", async () => {
		expect(await resolveCallerRunId(dir, {})).toBe("run-b");
	});

	test("returns null when nothing is known", async () => {
		await rm(join(dir, "current-run.txt"));
		expect(await resolveCallerRunId(dir, {})).toBeNull();
	});
});
