/**
 * HTTP-level tests for the dashboard's agent routes and the coordinator's
 * connection state (Windows audit 2026-12-06). Same harness as rest.test.ts:
 * real SQLite stores in a temp project and a real Bun server on port 0.
 * Stopping processes and opening terminals are injected (they act on the
 * developer's machine).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentError } from "../../errors.ts";
import { createEventStore } from "../../events/store.ts";
import { createMailStore, type MailStore } from "../../mail/store.ts";
import { queueWorker } from "../../runs/capacity.ts";
import { createRunStore, createSessionStore, type SessionStore } from "../../sessions/store.ts";
import { cleanupTempDir } from "../../test-helpers.ts";
import type { AgentSession, EventStore, InsertEvent, RunStore } from "../../types.ts";
import { _resetHandlers, createServeServer } from "../serve.ts";
import { registerRestApi } from "./rest.ts";

let tempDir: string;
let runStore: RunStore;
let sessionStore: SessionStore;
let eventStore: EventStore;
let mailStore: MailStore;
let server: ReturnType<typeof Bun.serve> | null = null;
let stopped: string[];

function session(overrides: Partial<AgentSession> = {}): AgentSession {
	return {
		id: `s-${overrides.agentName ?? "builder-1"}`,
		agentName: "builder-1",
		capability: "builder",
		worktreePath: tempDir,
		branchName: "b",
		taskId: "t-1",
		tmuxSession: "",
		state: "between_turns",
		pid: null,
		parentAgent: "lead-1",
		depth: 2,
		runId: "run-1",
		startedAt: new Date().toISOString(),
		lastActivity: new Date().toISOString(),
		escalationLevel: 0,
		stalledSince: null,
		transcriptPath: null,
		claudeSessionId: "sess-1",
		...overrides,
	};
}

function event(i: number): InsertEvent {
	return {
		runId: "run-1",
		agentName: "builder-1",
		sessionId: null,
		eventType: "tool_start",
		toolName: `T${i}`,
		toolArgs: null,
		toolDurationMs: null,
		level: "info",
		data: null,
	};
}

beforeEach(async () => {
	tempDir = mkdtempSync(join(tmpdir(), "ov-agent-routes-"));
	const dir = join(tempDir, ".overstory");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "config.yaml"),
		`project:\n  name: test\n  root: ${tempDir}\n  canonicalBranch: main\n`,
	);
	runStore = createRunStore(join(dir, "sessions.db"));
	sessionStore = createSessionStore(join(dir, "sessions.db"));
	eventStore = createEventStore(join(dir, "events.db"));
	mailStore = createMailStore(join(dir, "mail.db"));
	stopped = [];

	_resetHandlers();
	registerRestApi({
		_projectRoot: tempDir,
		_runStore: runStore,
		_sessionStore: sessionStore,
		_eventStore: eventStore,
		_mailStore: mailStore,
		_coordinatorActionDeps: {
			projectRoot: tempDir,
			_sessionStore: sessionStore,
			_mailStore: mailStore,
		},
		_agentActionDeps: {
			_isAlive: () => false,
			_stopWorker: async (name) => {
				stopped.push(name);
			},
			_openTerminal: async () => {
				throw new AgentError("builder-1 is in the middle of a turn.");
			},
			_resolveRuntime: async () => ({
				runtime: {} as never,
				resolvedModel: { model: "opus" } as never,
			}),
		},
	});
	const origCwd = process.cwd;
	process.cwd = () => tempDir;
	server = await createServeServer(
		{ port: 0, host: "127.0.0.1" },
		{ _restDeps: false, _resolveUiDistPath: (root) => join(root, "ui", "dist") },
	);
	process.cwd = origCwd;
});

afterEach(async () => {
	server?.stop(true);
	server = null;
	runStore.close();
	sessionStore.close();
	eventStore.close();
	mailStore.close();
	_resetHandlers();
	await cleanupTempDir(tempDir);
});

const base = () => `http://127.0.0.1:${server?.port ?? 0}`;

async function call(
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; json: { success: boolean; data?: unknown; error?: string } }> {
	const res = await fetch(`${base()}${path}`, {
		method,
		headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	return { status: res.status, json: (await res.json()) as never };
}

describe("agent routes", () => {
	test("GET /api/events?latest=1 returns the most recent events, oldest first", async () => {
		for (let i = 0; i < 5; i++) eventStore.insert(event(i));
		const { status, json } = await call("GET", "/api/events?agent=builder-1&latest=1&limit=2");
		expect(status).toBe(200);
		expect((json.data as Array<{ toolName: string }>).map((e) => e.toolName)).toEqual(["T3", "T4"]);
	});

	test("GET /api/agents/:name includes live state", async () => {
		sessionStore.upsert(session());
		const { json } = await call("GET", "/api/agents/builder-1");
		expect(json.data).toEqual(
			expect.objectContaining({ turnActive: false, attached: false, pendingFirstTurn: false }),
		);
	});

	test("capacity waits are visible through HTTP and terminal attachment cannot bypass them", async () => {
		const waiting = session({ state: "booting" });
		queueWorker(join(tempDir, ".overstory"), waiting, 5);
		sessionStore.upsert(waiting);
		const detail = await call("GET", "/api/agents/builder-1");
		expect(detail.status).toBe(200);
		expect(detail.json.data).toMatchObject({ waitingForCapacity: true, displayState: "queued" });
		const list = await call("GET", "/api/agents");
		expect(list.status).toBe(200);
		expect(list.json.data).toEqual(
			expect.arrayContaining([expect.objectContaining({ waitingForCapacity: true })]),
		);
		const terminal = await call("POST", "/api/agents/builder-1/terminal");
		expect(terminal.status).toBe(409);
		expect(terminal.json.error).toContain("waiting for capacity");
	});

	test("POST message mails the agent from the operator", async () => {
		sessionStore.upsert(session());
		const { status, json } = await call("POST", "/api/agents/builder-1/message", {
			body: "Use the helper.",
		});
		expect(status).toBe(200);
		expect((json.data as { delivery: string }).delivery).toBe("next-turn");
		expect(mailStore.getUnread("builder-1").map((m) => m.body)).toEqual(["Use the helper."]);
	});

	test("POST stop stops the worker; terminal refusals come back as 409", async () => {
		sessionStore.upsert(session());
		expect((await call("POST", "/api/agents/builder-1/stop")).status).toBe(200);
		expect(stopped).toEqual(["builder-1"]);
		const terminal = await call("POST", "/api/agents/builder-1/terminal");
		expect(terminal.status).toBe(409);
		expect(terminal.json.error).toContain("middle of a turn");
	});

	test("unknown agents are 404 and cross-site writes are 403", async () => {
		expect((await call("POST", "/api/agents/nobody/message", { body: "x" })).status).toBe(404);
		sessionStore.upsert(session());
		const refused = await call("POST", "/api/agents/builder-1/stop", undefined, {
			origin: "https://evil.example",
		});
		expect(refused.status).toBe(403);
		expect(stopped).toEqual([]);
	});
});

describe("coordinator connection state", () => {
	test("a headless coordinator without a live connection reads as reconnecting; sends are queued", async () => {
		sessionStore.upsert(
			session({
				agentName: "coordinator",
				capability: "coordinator",
				state: "working",
				pid: 4242,
				parentAgent: null,
				depth: 0,
			}),
		);
		const state = await call("GET", "/api/coordinator/state");
		expect(state.json.data).toEqual(
			expect.objectContaining({ running: true, mode: "headless", connected: false }),
		);
		const send = await call("POST", "/api/coordinator/send", { subject: "hi", body: "status?" });
		expect(send.status).toBe(200);
		expect((send.json.data as { queued: boolean }).queued).toBe(true);
		expect(mailStore.getUnread("coordinator")).toHaveLength(1);
	});

	test("a tmux coordinator is reported as tmux and connected", async () => {
		sessionStore.upsert(
			session({
				agentName: "coordinator",
				capability: "coordinator",
				state: "working",
				tmuxSession: "ov-coordinator",
				parentAgent: null,
				depth: 0,
			}),
		);
		const state = await call("GET", "/api/coordinator/state");
		expect(state.json.data).toEqual(expect.objectContaining({ mode: "tmux", connected: true }));
	});
});
