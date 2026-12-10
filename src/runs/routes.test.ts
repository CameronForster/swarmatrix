import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerRestApi } from "../commands/serve/rest.ts";
import { _resetHandlers, createServeServer } from "../commands/serve.ts";
import { createEventStore } from "../events/store.ts";
import { createMailStore } from "../mail/store.ts";
import { createRunStore, createSessionStore } from "../sessions/store.ts";
import { cleanupTempDir } from "../test-helpers.ts";
import type { AgentSession } from "../types.ts";
import { canDispatchRun, getRunControl } from "./control.ts";

let root: string;
let server: Awaited<ReturnType<typeof createServeServer>>;
let runs: ReturnType<typeof createRunStore>;
let sessions: ReturnType<typeof createSessionStore>;
let mail: ReturnType<typeof createMailStore>;
let events: ReturnType<typeof createEventStore>;
let starts: number;

function agent(name: string, state: AgentSession["state"], capability = "scout"): AgentSession {
	return {
		id: name,
		agentName: name,
		capability,
		state,
		taskId: `task-${name}`,
		worktreePath: root,
		branchName: name,
		tmuxSession: "",
		pid: null,
		parentAgent: null,
		depth: 1,
		runId: "run-1",
		startedAt: "2026-01-01T00:00:00.000Z",
		lastActivity: "2026-01-01T00:00:00.000Z",
		escalationLevel: 0,
		stalledSince: null,
		transcriptPath: null,
	};
}
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "ov-run-http-"));
	const dir = join(root, ".overstory");
	mkdirSync(dir);
	runs = createRunStore(join(dir, "sessions.db"));
	sessions = createSessionStore(join(dir, "sessions.db"));
	mail = createMailStore(join(dir, "mail.db"));
	events = createEventStore(join(dir, "events.db"));
	starts = 0;
	_resetHandlers();
	registerRestApi({
		_projectRoot: root,
		_runStore: runs,
		_sessionStore: sessions,
		_mailStore: mail,
		_eventStore: events,
		_coordinatorActions: {
			startCoordinatorHeadless: async () => {
				starts++;
				if (runs.getRun("run-1"))
					return { started: false, alreadyRunning: true, pid: null, runId: "run-1" };
				runs.createRun({
					id: "run-1",
					startedAt: "2026-01-01T00:00:00.000Z",
					coordinatorSessionId: null,
					coordinatorName: "coordinator",
					status: "active",
				});
				sessions.upsert(agent("coordinator", "working", "coordinator"));
				return { started: true, alreadyRunning: false, pid: null, runId: "run-1" };
			},
		},
		_agentActionDeps: {
			_isAlive: () => false,
			_stopWorker: async (name) => {
				sessions.updateState(name, "completed");
			},
			_stopCoordinator: async () => {
				sessions.updateState("coordinator", "completed");
				return { stopped: true };
			},
		},
	});
	server = await createServeServer(
		{ port: 0, host: "127.0.0.1" },
		{ _restDeps: false, _resolveUiDistPath: () => join(root, "ui", "dist") },
	);
});
afterEach(async () => {
	server.stop(true);
	runs.close();
	sessions.close();
	mail.close();
	events.close();
	_resetHandlers();
	Bun.gc(true);
	await cleanupTempDir(root);
});
async function request(path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
	return fetch(`http://127.0.0.1:${server.port}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { "Content-Type": "application/json", ...extraHeaders },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

test("HTTP start validates settings before spawn and persists limits without overwriting an existing run", async () => {
	expect((await request("/api/coordinator/start", { maxWorkers: 0 })).status).toBe(400);
	expect(starts).toBe(0);
	expect(
		(
			await request("/api/coordinator/start", {
				preset: "research",
				maxWorkers: 2,
				timeLimitMinutes: 10,
			})
		).status,
	).toBe(200);
	await request("/api/coordinator/start", { preset: "build", maxWorkers: 20 });
	expect(getRunControl(join(root, ".overstory"), "run-1")?.maxWorkers).toBe(2);
	expect(getRunControl(join(root, ".overstory"), "run-1")?.preset).toBe("research");
});

test("HTTP pause/resume/stop changes dispatch, returns accurate status, retains results and rejects cross-site writes", async () => {
	await request("/api/coordinator/start", {});
	sessions.upsert(agent("waiting", "between_turns"));
	sessions.upsert(agent("blocked", "stalled"));
	sessions.upsert(agent("failed", "zombie"));
	sessions.upsert(agent("finished-earlier", "completed"));
	const denied = await request(
		"/api/runs/run-1/control",
		{ action: "stop" },
		{ Origin: "https://other.example" },
	);
	expect(denied.status).toBe(403);
	expect((await request("/api/runs/run-1/control", { action: "pause" })).status).toBe(200);
	expect(canDispatchRun(join(root, ".overstory"), "run-1")).toBe(false);
	const listed = (await (await request("/api/agents?run=run-1")).json()) as {
		data: { agentName: string; displayState: string }[];
	};
	expect(listed.data.find((a) => a.agentName === "blocked")?.displayState).toBe("blocked");
	expect(listed.data.find((a) => a.agentName === "failed")?.displayState).toBe("failed");
	expect(listed.data.find((a) => a.agentName === "waiting")?.displayState).toBe("waiting");
	expect((await request("/api/runs/run-1/control", { action: "resume" })).status).toBe(200);
	expect(canDispatchRun(join(root, ".overstory"), "run-1")).toBe(true);
	expect((await request("/api/runs/run-1/control", { action: "stop" })).status).toBe(200);
	expect(sessions.getByRun("run-1").every((a) => a.state === "completed")).toBe(true);
	const after = (await (await request("/api/agents?run=run-1")).json()) as {
		data: { agentName: string; displayState: string }[];
	};
	expect(after.data.find((a) => a.agentName === "finished-earlier")?.displayState).toBe("done");
	expect(after.data.find((a) => a.agentName === "waiting")?.displayState).toBe("stopped");
	expect((await request("/api/runs/run-1/results")).status).toBe(200);
	expect((await request("/api/runs/run-1/control", { action: "resume" })).status).toBe(409);
	expect((await request("/api/runs/missing/results")).status).toBe(404);
});
