/**
 * Tests for the shared AgentEvent → events.db recorder.
 *
 * Uses a real in-memory EventStore (no mocks).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EventStore, StoredEvent } from "../types.ts";
import { createAgentEventRecorder, MAX_TOOL_OUTPUT_CHARS } from "./agent-event-recorder.ts";
import { createEventStore } from "./store.ts";

let store: EventStore;
let clock: number;

beforeEach(() => {
	store = createEventStore(":memory:");
	clock = 1_000_000;
});

afterEach(() => {
	store.close();
});

function recorder() {
	return createAgentEventRecorder(store, {
		agentName: "builder-1",
		runId: "run-1",
		now: () => clock,
	});
}

function all(): StoredEvent[] {
	return store.getByAgent("builder-1");
}

function data(event: StoredEvent | undefined): Record<string, unknown> {
	return JSON.parse(event?.data ?? "{}") as Record<string, unknown>;
}

const ts = "2026-12-06T00:00:00.000Z";

describe("createAgentEventRecorder", () => {
	test("tool_use becomes tool_start with filtered args and a readable summary", () => {
		recorder().record(
			{
				type: "tool_use",
				timestamp: ts,
				callId: "c1",
				name: "Bash",
				input: { command: "bun test", description: "run tests" },
			},
			"sess-1",
		);
		const [event] = all();
		expect(event?.eventType).toBe("tool_start");
		expect(event?.toolName).toBe("Bash");
		expect(event?.sessionId).toBe("sess-1");
		expect(event?.runId).toBe("run-1");
		expect(String(data(event).summary)).toContain("bun test");
		expect(data(event).callId).toBe("c1");
	});

	test("tool_result is paired with its tool_use: name and duration recorded", () => {
		const rec = recorder();
		rec.record({ type: "tool_use", timestamp: ts, callId: "c1", name: "Read", input: {} }, null);
		clock += 1_234;
		rec.record({ type: "tool_result", timestamp: ts, toolUseId: "c1", content: "file body" }, null);
		const end = all()[1];
		expect(end?.eventType).toBe("tool_end");
		expect(end?.toolName).toBe("Read");
		expect(end?.toolDurationMs).toBe(1_234);
		expect(data(end).output).toBe("file body");
		expect(data(end).toolUseId).toBe("c1");
	});

	test("tool_result content blocks are flattened to text", () => {
		recorder().record(
			{
				type: "tool_result",
				timestamp: ts,
				toolUseId: "unknown",
				content: [
					{ type: "text", text: "line one" },
					{ type: "image", source: {} },
					{ type: "text", text: "line two" },
				],
				isError: true,
			},
			null,
		);
		const [end] = all();
		expect(end?.toolName).toBeNull();
		expect(end?.level).toBe("error");
		expect(data(end).output).toBe("line one\n[image]\nline two");
	});

	test("very long tool output is truncated with a marker", () => {
		const long = "x".repeat(MAX_TOOL_OUTPUT_CHARS + 500);
		recorder().record({ type: "tool_result", timestamp: ts, toolUseId: "c", content: long }, null);
		const output = String(data(all()[0]).output);
		expect(output.length).toBeLessThan(MAX_TOOL_OUTPUT_CHARS + 100);
		expect(output.endsWith("…[truncated 500 chars]")).toBe(true);
	});

	test("assistant text and thinking become progress events", () => {
		const rec = recorder();
		rec.record({ type: "assistant_message", timestamp: ts, text: "Writing the spec now." }, null);
		rec.record({ type: "thinking", timestamp: ts, text: "", estimatedTokens: 636 }, null);
		const [text, thinking] = all();
		expect(text?.eventType).toBe("progress");
		expect(data(text).text).toBe("Writing the spec now.");
		expect(thinking?.eventType).toBe("progress");
		expect(data(thinking).type).toBe("thinking");
		expect(data(thinking).estimatedTokens).toBe(636);
	});

	test("only the init status is kept; hook and token chatter is dropped", () => {
		const rec = recorder();
		for (const subtype of ["hook_started", "hook_response", "thinking_tokens", "init"]) {
			rec.record({ type: "status", timestamp: ts, sessionId: "s", subtype }, "s");
		}
		const events = all();
		expect(events).toHaveLength(1);
		expect(events[0]?.eventType).toBe("session_start");
	});

	test("result keeps duration and error level", () => {
		recorder().record(
			{ type: "result", timestamp: ts, result: "done", isError: true, durationMs: 4_200.6 },
			null,
		);
		const [event] = all();
		expect(event?.eventType).toBe("result");
		expect(event?.level).toBe("error");
		expect(event?.toolDurationMs).toBe(4_201);
	});
});
