/**
 * Tests for the stream-json log tailer used for long-lived headless agents.
 *
 * Real temp files, real ClaudeRuntime parser, real SQLite. No mocks.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeRuntime } from "../runtimes/claude.ts";
import { createSessionStore } from "../sessions/store.ts";
import { cleanupTempDir } from "../test-helpers.ts";
import type { StoredEvent } from "../types.ts";
import { createEventStore } from "./store.ts";
import { startStreamTailer } from "./stream-tailer.ts";

let dir: string;
let logPath: string;
let eventsDbPath: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "ov-stream-tailer-"));
	logPath = join(dir, "stdout.log");
	eventsDbPath = join(dir, "events.db");
});

afterEach(async () => {
	await cleanupTempDir(dir);
});

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const init = line({ type: "system", subtype: "init", session_id: "sess-42" });
const text = (t: string) =>
	line({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const toolUse = line({
	type: "assistant",
	message: {
		content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "ls" } }],
	},
});
const toolResult = line({
	type: "user",
	message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "a.txt" }] },
});
const result = line({ type: "result", session_id: "sess-42", result: "done", is_error: false });

function readEvents(): StoredEvent[] {
	const store = createEventStore(eventsDbPath);
	try {
		return store.getByAgent("coordinator");
	} finally {
		store.close();
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(20);
	}
	throw new Error("condition not met in time");
}

function start(fromStart: boolean, sessionsDbPath?: string) {
	return startStreamTailer({
		agentName: "coordinator",
		stdoutLogPath: logPath,
		runId: "run-1",
		eventsDbPath,
		sessionsDbPath,
		runtime: new ClaudeRuntime(),
		fromStart,
		pollIntervalMs: 20,
	});
}

describe("startStreamTailer", () => {
	test("records parsed stream-json events as they are appended", async () => {
		writeFileSync(logPath, "");
		const tailer = start(true);
		appendFileSync(logPath, init + text("Looking at the repo.") + toolUse + toolResult + result);
		await waitFor(() => readEvents().some((e) => e.eventType === "result"));
		await tailer.stop();

		const events = readEvents();
		expect(events.map((e) => e.eventType)).toEqual([
			"session_start",
			"progress",
			"tool_start",
			"tool_end",
			"result",
		]);
		expect(events[3]?.toolName).toBe("Bash");
		expect(events.every((e) => e.runId === "run-1")).toBe(true);
		expect(events[1]?.sessionId).toBe("sess-42");
	});

	test("a restarted tailer continues from its cursor without duplicates", async () => {
		writeFileSync(logPath, init + text("first"));
		const first = start(true);
		await waitFor(() => readEvents().length === 2);
		await first.stop();

		appendFileSync(logPath, text("second"));
		const second = start(true);
		await waitFor(() => readEvents().length === 3);
		await Bun.sleep(100);
		await second.stop();

		const texts = readEvents()
			.filter((e) => e.eventType === "progress")
			.map((e) => (JSON.parse(e.data ?? "{}") as { text: string }).text);
		expect(texts).toEqual(["first", "second"]);
	});

	test("without a cursor and fromStart=false, existing content is skipped", async () => {
		writeFileSync(logPath, init + text("old history"));
		const tailer = start(false);
		await Bun.sleep(100);
		appendFileSync(logPath, text("new"));
		await waitFor(() => readEvents().length === 1);
		await tailer.stop();
		const [only] = readEvents();
		expect((JSON.parse(only?.data ?? "{}") as { text: string }).text).toBe("new");
	});

	test("a line split across two writes is recorded once", async () => {
		writeFileSync(logPath, "");
		const tailer = start(true);
		const full = text("split line");
		appendFileSync(logPath, full.slice(0, 20));
		await Bun.sleep(100);
		appendFileSync(logPath, full.slice(20));
		await waitFor(() => readEvents().length === 1);
		await Bun.sleep(100);
		await tailer.stop();
		expect(readEvents()).toHaveLength(1);
	});

	test("persists the observed session id for later resume", async () => {
		const sessionsDbPath = join(dir, "sessions.db");
		const sessions = createSessionStore(sessionsDbPath);
		sessions.upsert({
			id: "s-1",
			agentName: "coordinator",
			capability: "coordinator",
			worktreePath: dir,
			branchName: "main",
			taskId: "",
			tmuxSession: "",
			state: "working",
			pid: null,
			parentAgent: null,
			depth: 0,
			runId: "run-1",
			startedAt: new Date().toISOString(),
			lastActivity: new Date().toISOString(),
			escalationLevel: 0,
			stalledSince: null,
			transcriptPath: null,
		});
		sessions.close();

		writeFileSync(logPath, init);
		const tailer = start(true, sessionsDbPath);
		await waitFor(() => readEvents().length === 1);
		await tailer.stop();

		const check = createSessionStore(sessionsDbPath);
		try {
			expect(check.getByName("coordinator")?.claudeSessionId).toBe("sess-42");
		} finally {
			check.close();
		}
	});
});

test("stopping while a read is in flight does not record lines twice", async () => {
	writeFileSync(logPath, "");
	const tailer = start(true);
	for (let i = 0; i < 40; i++) appendFileSync(logPath, text(`<${i}>`));
	// Stop immediately: the first timer-driven read and stop's own read race.
	await tailer.stop();
	const texts = readEvents()
		.filter((e) => e.eventType === "progress")
		.map((e) => (JSON.parse(e.data ?? "{}") as { text: string }).text)
		.join("");
	for (let i = 0; i < 40; i++) {
		expect(texts.split(`<${i}>`).length - 1).toBe(1);
	}
});
