// Real SQLite, mail and hook files. Model/process operations are injected to avoid paid calls.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnRunnerTicker } from "../agents/headless-mail-injector.ts";
import { deployHooks } from "../agents/hooks-deployer.ts";
import { readPendingTurn, writePendingTurn } from "../agents/turn-queue.ts";
import type { RunTurnOpts, TurnResult } from "../agents/turn-runner.ts";
import { agentDisplayState } from "../commands/serve/agent-status.ts";
import { enforceRunControls, stopRun } from "../commands/serve/run-actions.ts";
import { collectRunResults, readRunReport } from "../commands/serve/run-results.ts";
import { createAgentEventRecorder } from "../events/agent-event-recorder.ts";
import { createEventStore } from "../events/store.ts";
import { createMailClient } from "../mail/client.ts";
import { createMailStore } from "../mail/store.ts";
import { createRunStore, createSessionStore } from "../sessions/store.ts";
import { cleanupTempDir } from "../test-helpers.ts";
import type { AgentSession } from "../types.ts";
import { reserveWorker } from "./capacity.ts";
import {
	assertRunDispatchAllowed,
	canDispatchRun,
	configureRun,
	getRunControl,
	setRunControl,
	validateRunSettings,
} from "./control.ts";

let root: string;
let dir: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ov-run-controls-"));
	dir = join(root, ".overstory");
	mkdirSync(dir);
});
afterEach(async () => {
	Bun.gc(true);
	await cleanupTempDir(root);
});

function agent(name = "scout-1", runId = "run-1"): AgentSession {
	return {
		id: `s-${name}`,
		agentName: name,
		capability: "scout",
		worktreePath: root,
		branchName: name,
		taskId: `task-${name}`,
		tmuxSession: "",
		state: "between_turns",
		pid: null,
		parentAgent: "coordinator",
		depth: 1,
		runId,
		startedAt: "2026-01-01T00:00:00.000Z",
		lastActivity: "2026-01-01T00:00:00.000Z",
		escalationLevel: 0,
		stalledSince: null,
		transcriptPath: null,
		claudeSessionId: "conversation",
	};
}

test("settings reject invalid limits and modes; legacy runs stay unrestricted", () => {
	expect(validateRunSettings({})).toEqual({ preset: "build", maxWorkers: 4, timeLimitMinutes: 60 });
	for (const value of [
		{ maxWorkers: 0 },
		{ maxWorkers: 1.5 },
		{ timeLimitMinutes: -1 },
		{ preset: "unknown" },
		null,
	])
		expect(() => validateRunSettings(value)).toThrow();
	expect(canDispatchRun(dir, "legacy")).toBe(true);
});

test("pause persists across connections, excludes paused time, and stop cannot resume", () => {
	configureRun(dir, "run-1", validateRunSettings({ timeLimitMinutes: 1 }), 1000);
	setRunControl(dir, "run-1", "pause", null, 2000);
	expect(canDispatchRun(dir, "run-1", 3000)).toBe(false);
	expect(getRunControl(dir, "run-1")?.state).toBe("paused");
	setRunControl(dir, "run-1", "resume", null, 12_000);
	expect(getRunControl(dir, "run-1")?.deadline).toBe(71_000);
	expect(canDispatchRun(dir, "run-1", 70_999)).toBe(true);
	expect(canDispatchRun(dir, "run-1", 71_000)).toBe(false);
	setRunControl(dir, "run-1", "stop");
	expect(() => assertRunDispatchAllowed(dir, "run-1")).toThrow();
	expect(() => setRunControl(dir, "run-1", "resume")).toThrow();
});

test("worker reservations prevent concurrent admission and enforce read-only presets", () => {
	configureRun(dir, "run-1", validateRunSettings({ preset: "research", maxWorkers: 1 }));
	const release = reserveWorker(dir, "run-1", "scout", () => []);
	expect(() => reserveWorker(dir, "run-1", "scout", () => [])).toThrow("worker limit");
	release();
	expect(() => reserveWorker(dir, "run-1", "builder", () => [])).toThrow("read-only");
	expect(() => reserveWorker(dir, "run-1", "scout", () => [agent()])).toThrow("worker limit");
	const releaseAgain = reserveWorker(dir, "run-1", "scout", () => [agent("other", "run-2")]);
	releaseAgain();
});

test("paused dispatch retains both queued first turn and unread mail, then resumes once", async () => {
	configureRun(dir, "run-1", validateRunSettings({}));
	writePendingTurn(dir, "scout-1", "first-turn");
	const mail = createMailStore(join(dir, "mail.db"));
	const id = createMailClient(mail).send({
		from: "operator",
		to: "scout-1",
		subject: "Follow up",
		body: "Continue",
		type: "status",
	});
	let calls = 0;
	const ticker = createTurnRunnerTicker(
		"scout-1",
		(text) => ({ userTurnNdjson: text }) as RunTurnOpts,
		async () => {
			calls++;
			return { exitCode: 0 } as TurnResult;
		},
		join(dir, "mail.db"),
		() => true,
		{ overstoryDir: dir, canDispatch: () => canDispatchRun(dir, "run-1") },
	);
	try {
		setRunControl(dir, "run-1", "pause");
		expect((await ticker.tick()).kind).toBe("held");
		expect(calls).toBe(0);
		expect(readPendingTurn(dir, "scout-1")).toBe("first-turn");
		expect(mail.getById(id)?.read).toBe(false);
		setRunControl(dir, "run-1", "resume");
		expect((await ticker.tick()).kind).toBe("pending-delivered");
		expect((await ticker.tick()).kind).toBe("delivered");
		expect(calls).toBe(2);
		expect(mail.getById(id)?.read).toBe(true);
	} finally {
		ticker.stop();
		mail.close();
	}
});

test("pause during first-turn dispatch preserves the queue without exhausting retries", async () => {
	let allowed = true;
	writePendingTurn(dir, "scout-1", "first-turn");
	const ticker = createTurnRunnerTicker(
		"scout-1",
		(text) => ({ userTurnNdjson: text }) as RunTurnOpts,
		async () => {
			allowed = false;
			throw new Error("Run paused before process spawn");
		},
		join(dir, "mail.db"),
		() => true,
		{ overstoryDir: dir, canDispatch: () => allowed },
	);
	try {
		for (let n = 0; n < 4; n++) {
			allowed = true;
			expect((await ticker.tick()).kind).toBe("held");
		}
		expect(readPendingTurn(dir, "scout-1")).toBe("first-turn");
	} finally {
		ticker.stop();
	}
});

test("stop blocks dispatch before stopping children, preserves reports, and leaves other runs alone", async () => {
	configureRun(dir, "run-1", validateRunSettings({}));
	const sessions = createSessionStore(join(dir, "sessions.db"));
	try {
		for (const row of [agent(), agent("scout-2"), agent("unrelated", "run-2")])
			sessions.upsert(row);
		mkdirSync(join(dir, "specs"));
		writeFileSync(join(dir, "specs", "task-scout-1.md"), "Saved findings");
		writePendingTurn(dir, "scout-1", "queued");
		const names: string[] = [];
		const errors = await stopRun(
			{
				projectRoot: root,
				_stopWorker: async (name) => {
					expect(canDispatchRun(dir, "run-1")).toBe(false);
					names.push(name);
					sessions.updateState(name, "completed");
				},
			},
			"run-1",
		);
		expect(errors).toEqual([]);
		expect(names.sort()).toEqual(["scout-1", "scout-2"]);
		expect(sessions.getByName("unrelated")?.state).toBe("between_turns");
		expect(readPendingTurn(dir, "scout-1")).toBeNull();
		expect(await readRunReport(dir, "task-scout-1")).toBe("Saved findings");
		expect(getRunControl(dir, "run-1")?.state).toBe("stopped");
	} finally {
		sessions.close();
	}
});

test("failed stops remain stopping; deadline enforcement retries after a server restart", async () => {
	configureRun(dir, "run-1", validateRunSettings({ timeLimitMinutes: 1 }), 0);
	const sessions = createSessionStore(join(dir, "sessions.db"));
	sessions.upsert(agent());
	try {
		const errors = await stopRun(
			{
				projectRoot: root,
				_stopWorker: async () => {
					throw Error("process busy");
				},
			},
			"run-1",
			"Time limit reached",
		);
		expect(errors).toHaveLength(1);
		expect(getRunControl(dir, "run-1")?.state).toBe("stopping");
		await enforceRunControls(
			{
				projectRoot: root,
				_stopWorker: async (name) => {
					sessions.updateState(name, "completed");
				},
			},
			61_000,
		);
		expect(getRunControl(dir, "run-1")?.state).toBe("stopped");
		expect(getRunControl(dir, "run-1")?.reason).toBe("Time limit reached");
	} finally {
		sessions.close();
	}
});

test("a finished run keeps its successful outcome after its former deadline", async () => {
	configureRun(dir, "run-1", validateRunSettings({ timeLimitMinutes: 1 }), 0);
	const runs = createRunStore(join(dir, "sessions.db"));
	try {
		runs.createRun({
			id: "run-1",
			startedAt: new Date(0).toISOString(),
			coordinatorSessionId: null,
			coordinatorName: "coordinator",
			status: "active",
		});
		runs.completeRun("run-1", "completed");
		await enforceRunControls({ projectRoot: root }, 120_000);
		expect(runs.getRun("run-1")?.status).toBe("completed");
		expect(getRunControl(dir, "run-1")?.state).toBe("running");
	} finally {
		runs.close();
	}
});

test("status distinguishes queued, genuinely running, waiting, blocked and failed", () => {
	const live = { turnActive: false, attached: false, pendingFirstTurn: false };
	expect(agentDisplayState(agent(), live, undefined)).toBe("waiting");
	expect(agentDisplayState(agent(), { ...live, pendingFirstTurn: true }, undefined)).toBe("queued");
	expect(
		agentDisplayState(agent(), { ...live, pendingFirstTurn: true, turnActive: true }, undefined),
	).toBe("working");
	expect(agentDisplayState({ ...agent(), state: "stalled" }, live, undefined)).toBe("blocked");
	expect(agentDisplayState({ ...agent(), state: "zombie" }, live, undefined)).toBe("failed");
	expect(agentDisplayState({ ...agent(), state: "completed" }, live, undefined, true)).toBe(
		"stopped",
	);
});

test("research reports, citations, edits and actual check output are collected with run isolation", async () => {
	const runs = createRunStore(join(dir, "sessions.db"));
	const mail = createMailStore(join(dir, "mail.db"));
	const events = createEventStore(join(dir, "events.db"));
	try {
		runs.createRun({
			id: "run-1",
			startedAt: "2026-01-01T00:00:00.000Z",
			coordinatorSessionId: null,
			coordinatorName: "coordinator",
			status: "active",
		});
		mkdirSync(join(dir, "specs"));
		writeFileSync(
			join(dir, "specs", "task-scout-1.md"),
			"Findings: https://example.org/source\nLimitation: dynamic content unavailable.",
		);
		createMailClient(mail).send({
			from: "scout-1",
			to: "coordinator",
			subject: "Research complete",
			body: "Report saved",
			type: "worker_done",
		});
		createMailClient(mail).send({
			from: "unrelated",
			to: "operator",
			subject: "Other run",
			body: "Must not leak",
			type: "result",
		});
		const recorder = createAgentEventRecorder(events, { agentName: "scout-1", runId: "run-1" });
		recorder.record(
			{
				timestamp: new Date().toISOString(),
				type: "tool_use",
				callId: "check-1",
				name: "Bash",
				input: { command: "bun test" },
			},
			null,
		);
		recorder.record(
			{
				timestamp: new Date().toISOString(),
				type: "tool_result",
				toolUseId: "check-1",
				content: "3 pass, 0 fail",
				isError: false,
			},
			null,
		);
		recorder.record(
			{
				timestamp: new Date().toISOString(),
				type: "tool_use",
				callId: "edit-1",
				name: "Edit",
				input: { file_path: "src/app.ts" },
			},
			null,
		);
		const run = runs.getRun("run-1");
		if (!run) throw Error("missing run");
		const results = await collectRunResults(root, run, [agent()], mail, events);
		expect(results.reports[0]?.body).toContain("Limitation");
		expect(results.sources).toEqual(["https://example.org/source"]);
		expect(results.messages).toHaveLength(1);
		expect(results.checks[0]?.output).toBe("3 pass, 0 fail");
		expect(results.touchedFiles).toEqual(["src/app.ts"]);
		expect(results.usage.recordedCostUsd).toBeNull();
		expect(await readRunReport(dir, "../config")).toBeNull();
	} finally {
		runs.close();
		mail.close();
		events.close();
	}
});

test("scout fetch compatibility preserves permissions and keeps delegation guards", async () => {
	mkdirSync(join(root, ".claude"));
	writeFileSync(
		join(root, ".claude", "settings.local.json"),
		JSON.stringify({
			permissions: { deny: ["Read(secret)"], allow: ["WebFetch(domain:example.org)"] },
		}),
	);
	await deployHooks(root, "scout-1", "scout", undefined, true);
	const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8"));
	expect(settings.permissions.deny).toContain("Agent(web-fetch)");
	expect(settings.permissions.deny).toContain("Read(secret)");
	expect(settings.permissions.allow).toEqual(["WebFetch(domain:example.org)"]);
	expect(settings.hooks.PreToolUse.some((h: { matcher: string }) => h.matcher === "Task")).toBe(
		true,
	);
});
