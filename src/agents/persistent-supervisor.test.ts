/**
 * Tests for the persistent-agent supervisor.
 *
 * Real temp .overstory dirs and a real sessions.db. Process spawning, killing
 * and identity checks are injected: spawning real claude processes costs money
 * and killing real PIDs is unsafe on a developer machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamTailerOptions } from "../events/stream-tailer.ts";
import { configureRun, setRunControl } from "../runs/control.ts";
import type { AgentRuntime, RuntimeConnection } from "../runtimes/types.ts";
import { createSessionStore } from "../sessions/store.ts";
import { cleanupTempDir } from "../test-helpers.ts";
import type { AgentSession, ResolvedModel } from "../types.ts";
import {
	createPersistentSupervisor,
	markPersistentStopRequested,
	type PersistentSpawnRequest,
	type PersistentSpawnResult,
	readSessionIdFromLog,
	wasTurnInterrupted,
} from "./persistent-supervisor.ts";

let overstoryDir: string;

beforeEach(async () => {
	overstoryDir = await mkdtemp(join(tmpdir(), "ov-supervisor-"));
});

afterEach(async () => {
	await cleanupTempDir(overstoryDir);
});

function session(overrides: Partial<AgentSession> = {}): AgentSession {
	return {
		id: "session-1",
		agentName: "coordinator",
		capability: "coordinator",
		worktreePath: overstoryDir,
		branchName: "main",
		taskId: "",
		tmuxSession: "",
		state: "working",
		pid: 4100,
		parentAgent: null,
		depth: 0,
		runId: "run-1",
		startedAt: new Date().toISOString(),
		lastActivity: new Date().toISOString(),
		escalationLevel: 0,
		stalledSince: null,
		transcriptPath: null,
		claudeSessionId: "sess-prev",
		...overrides,
	};
}

function save(s: AgentSession): void {
	const store = createSessionStore(join(overstoryDir, "sessions.db"));
	try {
		store.upsert(s);
	} finally {
		store.close();
	}
}

function load(name = "coordinator"): AgentSession | null {
	const store = createSessionStore(join(overstoryDir, "sessions.db"));
	try {
		return store.getByName(name);
	} finally {
		store.close();
	}
}

function writeLog(dirName: string, lines: unknown[]): string {
	const dir = join(overstoryDir, "logs", "coordinator", dirName);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "stdout.log");
	writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	return path;
}

interface Harness {
	spawns: PersistentSpawnRequest[];
	kills: number[];
	tailers: StreamTailerOptions[];
	followUps: string[];
	conns: Map<string, RuntimeConnection>;
	exits: Array<() => void>;
	supervisor: ReturnType<typeof createPersistentSupervisor>;
}

function harness(
	overrides: {
		running?: (pid: number) => boolean;
		agent?: (pid: number) => Promise<boolean>;
		maxRestarts?: number;
		onSpawn?: () => void;
	} = {},
): Harness {
	const h = {
		spawns: [] as PersistentSpawnRequest[],
		kills: [] as number[],
		tailers: [] as StreamTailerOptions[],
		followUps: [] as string[],
		conns: new Map<string, RuntimeConnection>(),
		exits: [] as Array<() => void>,
	};
	let nextPid = 5000;
	const runtime = { id: "claude" } as AgentRuntime;
	const supervisor = createPersistentSupervisor({
		overstoryDir,
		projectRoot: overstoryDir,
		resolveRuntime: () => ({ runtime, resolvedModel: { model: "opus" } as ResolvedModel }),
		spawn: async (req): Promise<PersistentSpawnResult> => {
			h.spawns.push(req);
			overrides.onSpawn?.();
			const pid = nextPid++;
			let exit: (code: number) => void = () => {};
			const exited = new Promise<number>((resolve) => {
				exit = resolve;
			});
			h.exits.push(() => exit(1));
			h.conns.set(req.agentName, {
				pid,
				followUp: async (text: string) => {
					h.followUps.push(text);
				},
			} as unknown as RuntimeConnection);
			return {
				proc: { pid, stdin: { write: () => 0 }, stdout: null, exited },
				logDir: join(overstoryDir, "logs", req.agentName, `run-${pid}`),
				stdoutLogPath: join(overstoryDir, "logs", req.agentName, `run-${pid}`, "stdout.log"),
			};
		},
		isProcessRunning: overrides.running ?? (() => false),
		isAgentProcess: overrides.agent ?? (async () => true),
		killTree: async (pid) => {
			h.kills.push(pid);
		},
		startTailer: (opts) => {
			h.tailers.push(opts);
			return { agentName: opts.agentName, logPath: opts.stdoutLogPath, stop: async () => {} };
		},
		getConnection: (name) => h.conns.get(name),
		removeConnection: (name) => {
			h.conns.delete(name);
		},
		log: () => {},
		...(overrides.maxRestarts !== undefined ? { maxRestarts: overrides.maxRestarts } : {}),
	});
	return { ...h, supervisor };
}

describe("persistent supervisor reconcile", () => {
	test("a restarted supervisor holds paused and stopped runs until explicit resume", async () => {
		save(session());
		configureRun(overstoryDir, "run-1", { preset: "build", maxWorkers: 4, timeLimitMinutes: 60 });
		setRunControl(overstoryDir, "run-1", "pause");
		const restarted = harness();
		await restarted.supervisor.reconcile();
		expect(restarted.spawns).toHaveLength(0);
		setRunControl(overstoryDir, "run-1", "resume");
		await restarted.supervisor.reconcile();
		expect(restarted.spawns).toHaveLength(1);
		setRunControl(overstoryDir, "run-1", "stop");
		const stoppedRestart = harness();
		await stoppedRestart.supervisor.reconcile();
		expect(stoppedRestart.spawns).toHaveLength(0);
	});

	test("a run pause during recovery cancels the newly spawned process", async () => {
		save(session());
		configureRun(overstoryDir, "run-1", { preset: "build", maxWorkers: 4, timeLimitMinutes: 60 });
		const h = harness({
			onSpawn: () => {
				setRunControl(overstoryDir, "run-1", "pause");
			},
		});
		await h.supervisor.reconcile();
		expect(h.kills).toEqual([5000]);
		expect(h.conns.has("coordinator")).toBe(false);
	});

	test("resumes an orphaned headless coordinator and replaces a leftover Claude process", async () => {
		save(session());
		const h = harness({ running: (pid) => pid === 4100 });
		await h.supervisor.reconcile();

		expect(h.kills).toEqual([4100]);
		expect(h.spawns).toHaveLength(1);
		expect(h.spawns[0]?.resumeSessionId).toBe("sess-prev");
		const after = load();
		expect(after?.pid).toBe(5000);
		expect(after?.state).toBe("working");
		expect(h.tailers[0]?.fromStart).toBe(true);
		expect(h.tailers[0]?.runId).toBe("run-1");
	});

	test("never kills a reused PID that is not a Claude process", async () => {
		save(session());
		const h = harness({ running: () => true, agent: async () => false });
		await h.supervisor.reconcile();
		expect(h.kills).toEqual([]);
		expect(h.spawns).toHaveLength(1);
	});

	test("recovers the session id from the newest stdout.log when the row has none", async () => {
		save(session({ claudeSessionId: null }));
		writeLog("2026-12-04T02-52-23-044Z", [
			{ type: "system", subtype: "init", session_id: "sess-from-log" },
			{ type: "result", session_id: "sess-from-log" },
		]);
		// A later hook-log directory without stdout.log must not hide it.
		mkdirSync(join(overstoryDir, "logs", "coordinator", "2026-12-04T02-53-53-145Z"), {
			recursive: true,
		});
		const h = harness();
		await h.supervisor.reconcile();
		expect(h.spawns[0]?.resumeSessionId).toBe("sess-from-log");
		expect(h.followUps).toEqual([]);
	});

	test("tells the agent to carry on when its last turn was cut off", async () => {
		save(session({ claudeSessionId: null }));
		writeLog("2026-12-04T02-52-23-044Z", [
			{ type: "system", subtype: "init", session_id: "sess-x" },
			{ type: "assistant", message: { content: [{ type: "text", text: "working" }] } },
		]);
		const h = harness();
		await h.supervisor.reconcile();
		expect(h.followUps).toHaveLength(1);
		expect(h.followUps[0]).toContain("restarted");
	});

	test("marks the session zombie when there is nothing to resume", async () => {
		save(session({ claudeSessionId: null }));
		const h = harness();
		await h.supervisor.reconcile();
		expect(h.spawns).toEqual([]);
		expect(load()?.state).toBe("zombie");
	});

	test("leaves connected, stopped, tmux and worker sessions alone", async () => {
		save(session());
		save(session({ id: "s2", agentName: "monitor", capability: "monitor", tmuxSession: "ov-mon" }));
		save(session({ id: "s3", agentName: "builder-1", capability: "builder" }));
		const h = harness();
		h.conns.set("coordinator", { pid: 4100 } as unknown as RuntimeConnection);
		await h.supervisor.reconcile();
		expect(h.spawns).toEqual([]);

		h.conns.clear();
		markPersistentStopRequested(overstoryDir, "coordinator");
		await h.supervisor.reconcile();
		expect(h.spawns).toEqual([]);
	});

	test("gives up after too many resumes and marks the session zombie", async () => {
		save(session());
		const h = harness({ maxRestarts: 2 });
		for (let i = 0; i < 3; i++) {
			h.conns.clear();
			await h.supervisor.reconcile();
		}
		expect(h.spawns).toHaveLength(2);
		expect(load()?.state).toBe("zombie");
	});

	test("a Stop that lands while the resumed process is starting wins", async () => {
		save(session());
		// The operator clicks Stop while the spawn is in progress.
		const h = harness({ onSpawn: () => markPersistentStopRequested(overstoryDir, "coordinator") });
		await h.supervisor.reconcile();
		expect(h.spawns).toHaveLength(1);
		expect(h.kills).toEqual([5000]);
		expect(load()?.pid).toBe(4100);
		expect(h.conns.has("coordinator")).toBe(false);
	});

	test("a fresh start resets the resume budget", async () => {
		save(session());
		const h = harness({ maxRestarts: 1 });
		await h.supervisor.reconcile();
		expect(h.spawns).toHaveLength(1);
		// The operator starts a new coordinator (start path adopts it).
		h.supervisor.adopt(
			"coordinator",
			{
				proc: { pid: 6000, stdin: { write: () => 0 }, stdout: null },
				logDir: overstoryDir,
				stdoutLogPath: join(overstoryDir, "x.log"),
			},
			"run-1",
		);
		h.conns.clear();
		await h.supervisor.reconcile();
		expect(h.spawns).toHaveLength(2);
		expect(load()?.state).toBe("working");
	});

	test("an adopted process that exits drops its connection and is resumed", async () => {
		save(session());
		const h = harness();
		await h.supervisor.reconcile();
		expect(h.spawns).toHaveLength(1);

		h.exits[0]?.();
		await Bun.sleep(50);
		expect(h.conns.has("coordinator")).toBe(false);
		await Bun.sleep(1_200);
		expect(h.spawns).toHaveLength(2);
		await h.supervisor.shutdown();
		expect(h.kills).toContain(5001);
	});
});

describe("log helpers", () => {
	test("readSessionIdFromLog returns the most recent id", () => {
		const path = writeLog("a", [
			{ type: "system", subtype: "init", session_id: "one" },
			{ type: "system", subtype: "init", session_id: "two" },
		]);
		expect(readSessionIdFromLog(path)).toBe("two");
	});

	test("wasTurnInterrupted is false after a result", () => {
		const done = writeLog("b", [{ type: "assistant" }, { type: "result" }]);
		expect(wasTurnInterrupted(done)).toBe(false);
		const cut = writeLog("c", [{ type: "result" }, { type: "user" }]);
		expect(wasTurnInterrupted(cut)).toBe(true);
	});
});
