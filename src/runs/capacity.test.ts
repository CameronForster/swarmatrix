import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePendingTurn } from "../agents/turn-queue.ts";
import { runTurn, type TurnResult } from "../agents/turn-runner.ts";
import { getAgentLiveState, openTerminalAction } from "../commands/serve/agent-actions.ts";
import { stopRun } from "../commands/serve/run-actions.ts";
import { installMailInjectors } from "../commands/serve.ts";
import { DEFAULT_CONFIG } from "../config.ts";
import { ClaudeRuntime } from "../runtimes/claude.ts";
import { createRunStore, createSessionStore, type SessionStore } from "../sessions/store.ts";
import { cleanupTempDir } from "../test-helpers.ts";
import type { AgentManifest, AgentSession } from "../types.ts";
import {
	admitQueuedWorker,
	assertWorkerAllowed,
	isWorkerQueued,
	queueWorker,
	reserveWorker,
} from "./capacity.ts";
import { configureRun, setRunControl, validateRunSettings } from "./control.ts";

let root: string;
let dir: string;
let sessions: SessionStore;
let sequence: number;
const limits = { maxConcurrent: 4, maxAgentsPerLead: 5 };
const stoppers: Array<() => void> = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ov-capacity-"));
	dir = join(root, ".overstory");
	mkdirSync(dir);
	sessions = createSessionStore(join(dir, "sessions.db"));
	sequence = 0;
	configureRun(dir, "run", validateRunSettings({ maxWorkers: 4 }));
});
afterEach(async () => {
	for (const stop of stoppers.splice(0)) stop();
	sessions.close();
	Bun.gc(true);
	await cleanupTempDir(root);
});

function enqueue(
	name: string,
	capability = "builder",
	runId = "run",
	parentAgent: string | null = "coordinator",
	parentLimit = 5,
): AgentSession {
	const session: AgentSession = {
		id: `session-${++sequence}-${name}`,
		agentName: name,
		capability,
		runId,
		parentAgent,
		state: "booting",
		taskId: `task-${name}`,
		worktreePath: root,
		branchName: `branch-${name}`,
		tmuxSession: "",
		pid: null,
		depth: capability === "lead" ? 1 : 2,
		startedAt: new Date(sequence * 1000).toISOString(),
		lastActivity: new Date().toISOString(),
		escalationLevel: 0,
		stalledSince: null,
		transcriptPath: null,
	};
	queueWorker(dir, session, parentLimit);
	writePendingTurn(dir, name, "initial assignment");
	sessions.upsert(session);
	return session;
}
const admit = (session: AgentSession, cap = limits) =>
	admitQueuedWorker(dir, session.id, () => sessions.getActive(), cap);

test("reserves specialist capacity and skips a blocked lead at the head of the queue", () => {
	const lead1 = enqueue("lead-1", "lead");
	const lead2 = enqueue("lead-2", "lead");
	const lead3 = enqueue("lead-3", "lead");
	const builder1 = enqueue("builder-1", "builder", "run", "lead-1");
	const builder2 = enqueue("builder-2", "builder", "run", "lead-2");
	const builder3 = enqueue("builder-3", "builder", "run", "lead-1");
	expect(admit(lead1)).toBe(true);
	expect(admit(lead2)).toBe(true);
	expect(admit(lead3)).toBe(false);
	expect(admit(builder1)).toBe(true);
	expect(admit(builder2)).toBe(true);
	expect(admit(builder3)).toBe(false);
	sessions.updateState(builder1.agentName, "completed");
	expect(admit(lead3)).toBe(false);
	expect(admit(builder3)).toBe(true);
	sessions.updateState(lead1.agentName, "completed");
	expect(admit(lead3)).toBe(true);
});

test("uses FIFO among eligible tasks, rather than the order their polling loops run", () => {
	const first = enqueue("first");
	const second = enqueue("second");
	expect(admit(second)).toBe(false);
	expect(admit(first)).toBe(true);
	expect(admit(second)).toBe(true);
});

test("queue admission is idempotent and persists across new database connections", () => {
	const first = enqueue("first");
	expect(isWorkerQueued(dir, first.id)).toBe(true);
	expect(admit(first)).toBe(true);
	sessions.close();
	sessions = createSessionStore(join(dir, "sessions.db"));
	queueWorker(dir, first, 5); // repeated handoff must not reset admission
	expect(isWorkerQueued(dir, first.id)).toBe(false);
	expect(admit(first)).toBe(true);
});

test("project, run and parent limits apply together; completion and failure free slots", () => {
	configureRun(dir, "other", validateRunSettings({ maxWorkers: 1 }));
	const first = enqueue("first", "builder", "run", "lead", 1);
	const sibling = enqueue("sibling", "builder", "run", "lead", 1);
	const other = enqueue("other", "scout", "other");
	const other2 = enqueue("other2", "scout", "other");
	const cap = { maxConcurrent: 2, maxAgentsPerLead: 5 };
	expect(admit(first, cap)).toBe(true);
	expect(admit(sibling, cap)).toBe(false);
	expect(admit(other, cap)).toBe(true);
	expect(admit(other2, cap)).toBe(false);
	sessions.updateState(first.agentName, "zombie");
	expect(admit(sibling, cap)).toBe(true);
	sessions.updateState(other.agentName, "completed");
	expect(admit(other2, cap)).toBe(true);
});

test("paused tasks do not block other runs and resume without another launch request", () => {
	const paused = enqueue("paused");
	const other = enqueue("other", "scout", "legacy");
	setRunControl(dir, "run", "pause");
	expect(admit(paused)).toBe(false);
	expect(admit(other)).toBe(true);
	setRunControl(dir, "run", "resume");
	expect(admit(paused)).toBe(true);
});

test("expired runs cannot admit queued work", () => {
	configureRun(dir, "expired", validateRunSettings({ timeLimitMinutes: 1 }), 0);
	const worker = enqueue("expired", "scout", "expired");
	expect(admit(worker)).toBe(false);
});

test("stopping cancels queued workers and they cannot start after the server restarts", async () => {
	const runs = createRunStore(join(dir, "sessions.db"));
	try {
		runs.createRun({
			id: "run",
			startedAt: new Date().toISOString(),
			coordinatorSessionId: null,
			status: "active",
		});
	} finally {
		runs.close();
	}
	const worker = enqueue("waiting");
	await stopRun(
		{
			projectRoot: root,
			_isAlive: () => false,
			_stopWorker: async (name) => {
				sessions.updateState(name, "completed");
			},
		},
		"run",
	);
	expect(admit(worker)).toBe(false);
	expect(sessions.getByName(worker.agentName)?.state).toBe("completed");
});

test("inline reservations share capacity with queued admission and reserve room below leads", () => {
	const release = reserveWorker(dir, "run", "lead", () => sessions.getActive(), {
		...limits,
		maxConcurrent: 2,
	});
	const lead = enqueue("lead", "lead");
	const builder = enqueue("builder");
	try {
		expect(admit(lead, { ...limits, maxConcurrent: 2 })).toBe(false);
		expect(admit(builder, { ...limits, maxConcurrent: 2 })).toBe(true);
		expect(() =>
			reserveWorker(dir, "run", "builder", () => sessions.getActive(), {
				...limits,
				maxConcurrent: 2,
			}),
		).toThrow("worker limit");
	} finally {
		release();
	}
	expect(admit(lead, { ...limits, maxConcurrent: 2 })).toBe(true);
});

test("a one-slot run rejects a lead with actionable guidance, while direct workers remain valid", () => {
	configureRun(dir, "one", validateRunSettings({ maxWorkers: 1 }));
	expect(() => assertWorkerAllowed(dir, "one", "lead", limits)).toThrow("direct builder/scout");
	expect(() => assertWorkerAllowed(dir, "one", "builder", limits)).not.toThrow();
	configureRun(dir, "research", validateRunSettings({ preset: "research" }));
	expect(() => assertWorkerAllowed(dir, "research", "builder", limits)).toThrow("read-only");
});

test("queue state is visible and neither a terminal nor direct turn bypasses it", async () => {
	const worker = enqueue("waiting");
	expect(
		(await getAgentLiveState({ projectRoot: root, _isAlive: () => false }, worker.agentName))
			.waitingForCapacity,
	).toBe(true);
	await expect(openTerminalAction({ projectRoot: root }, worker.agentName)).rejects.toThrow(
		"waiting for capacity",
	);
	let spawned = false;
	await expect(
		runTurn({
			agentName: worker.agentName,
			capability: worker.capability,
			overstoryDir: dir,
			projectRoot: root,
			worktreePath: root,
			taskId: worker.taskId,
			userTurnNdjson: "task",
			runtime: new ClaudeRuntime(),
			resolvedModel: { model: "sonnet" },
			runId: "run",
			mailDbPath: join(dir, "mail.db"),
			eventsDbPath: join(dir, "events.db"),
			sessionsDbPath: join(dir, "sessions.db"),
			_spawnFn: () => {
				spawned = true;
				throw new Error("Must not launch");
			},
		}),
	).rejects.toThrow("queued for capacity");
	expect(spawned).toBe(false);
});

test("a replacement session does not inherit its old admission", () => {
	const old = enqueue("worker");
	expect(admit(old)).toBe(true);
	sessions.updateState(old.agentName, "completed");
	const replacement = enqueue("worker");
	expect(isWorkerQueued(dir, replacement.id)).toBe(true);
	expect(admit(old)).toBe(false);
	expect(admit(replacement)).toBe(true);
});

const finished: TurnResult = {
	exitCode: 0,
	cleanResult: true,
	newSessionId: null,
	resumeMismatch: false,
	terminalMailObserved: true,
	durationMs: 1,
	initialState: "booting",
	finalState: "completed",
	stallAborted: false,
	terminalMailMissing: false,
};
async function until(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 8000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Dispatcher did not advance the capacity queue");
		await Bun.sleep(25);
	}
}

test("the real server dispatcher starts waiting work automatically, including after restart", async () => {
	configureRun(dir, "two", validateRunSettings({ maxWorkers: 2 }));
	const lead = enqueue("lead", "lead", "two");
	const waitingLead = enqueue("waiting-lead", "lead", "two");
	const first = enqueue("first", "builder", "two", "lead");
	const next = enqueue("next", "builder", "two", "lead");
	const config = structuredClone(DEFAULT_CONFIG);
	config.project.root = root;
	config.agents.maxConcurrent = 2;
	config.runtime = { ...config.runtime, default: "claude", claudeHeadlessByDefault: true };
	const manifest: AgentManifest = { version: "1", agents: {}, capabilityIndex: {} };
	for (const capability of ["lead", "builder"])
		manifest.agents[capability] = {
			file: `${capability}.md`,
			model: "sonnet",
			tools: [],
			capabilities: [],
			canSpawn: capability === "lead",
			constraints: [],
		};
	const calls: string[] = [];
	const dispatch = {
		config,
		manifest,
		_runTurnFn: async (opts: Parameters<typeof runTurn>[0]) => {
			calls.push(opts.agentName);
			sessions.updateState(opts.agentName, "between_turns");
			return { ...finished, finalState: "between_turns" as const };
		},
	};
	const start = () => {
		const stop = installMailInjectors(join(dir, "mail.db"), dir, dispatch);
		stoppers.push(stop);
		return stop;
	};
	const stop = start();
	await until(() => calls.includes(first.agentName));
	expect(calls).toEqual([lead.agentName, first.agentName]);
	expect(isWorkerQueued(dir, waitingLead.id)).toBe(true);
	expect(isWorkerQueued(dir, next.id)).toBe(true);
	stop();
	sessions.updateState(first.agentName, "completed");
	start();
	await until(() => calls.includes(next.agentName));
	expect(calls).toEqual([lead.agentName, first.agentName, next.agentName]);
	sessions.updateState(lead.agentName, "completed");
	await until(() => calls.includes(waitingLead.agentName));
	expect(calls.filter((name) => name === first.agentName)).toHaveLength(1);
	sessions.updateState(next.agentName, "completed");
	const replacement = enqueue(next.agentName, "builder", "two", waitingLead.agentName);
	await until(() => calls.filter((name) => name === next.agentName).length === 2);
	expect(isWorkerQueued(dir, replacement.id)).toBe(false);
}, 20000);
