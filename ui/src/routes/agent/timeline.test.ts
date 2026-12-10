import { describe, expect, test } from "bun:test";

import type { StoredEvent } from "@/lib/ws";

import { buildTimeline, summarizeToolInput, type TimelineItem } from "./timeline";

let nextId = 1;
function ev(partial: Partial<StoredEvent> & Pick<StoredEvent, "eventType">): StoredEvent {
	return {
		id: nextId++,
		runId: "run-1",
		agentName: "builder-1",
		sessionId: null,
		toolName: null,
		toolArgs: null,
		toolDurationMs: null,
		level: "info",
		data: null,
		createdAt: "2026-12-06T01:00:00.000Z",
		...partial,
	};
}
const json = (v: unknown) => JSON.stringify(v);

function kinds(items: TimelineItem[]): string[] {
	return items.map((i) => i.kind);
}

describe("buildTimeline", () => {
	test("assistant text from the stream renders as plain text, not raw JSON", () => {
		const items = buildTimeline([
			ev({
				eventType: "progress",
				data: json({ type: "assistant_message", text: "Writing the spec now.", usage: {} }),
			}),
		]);
		expect(items).toEqual([
			expect.objectContaining({ kind: "text", text: "Writing the spec now." }),
		]);
	});

	test("live batched deltas still render as text", () => {
		const items = buildTimeline([ev({ eventType: "progress", data: json({ delta: "Hello" }) })]);
		expect(items[0]).toEqual(expect.objectContaining({ kind: "text", text: "Hello" }));
	});

	test("a tool call is paired with its result: command, output, duration", () => {
		const items = buildTimeline([
			ev({
				eventType: "tool_start",
				toolName: "Bash",
				data: json({
					type: "tool_use",
					callId: "c1",
					name: "Bash",
					input: { command: "bun test" },
					summary: "bash: bun test",
				}),
			}),
			ev({
				eventType: "tool_end",
				toolName: "Bash",
				toolDurationMs: 1500,
				data: json({ type: "tool_result", toolUseId: "c1", isError: false, output: "3 pass" }),
			}),
		]);
		expect(items).toHaveLength(1);
		expect(items[0]).toEqual(
			expect.objectContaining({
				kind: "tool",
				name: "Bash",
				summary: "bun test",
				output: "3 pass",
				durationMs: 1500,
				pending: false,
				isError: false,
			}),
		);
	});

	test("older stream results (content blocks, no tool name) still pair by call id", () => {
		const items = buildTimeline([
			ev({
				eventType: "tool_start",
				toolName: "Read",
				toolArgs: json({ file_path: "C:\\x\\spec.md" }),
				data: json({
					type: "tool_use",
					callId: "c9",
					name: "Read",
					input: { file_path: "C:\\x\\spec.md" },
				}),
			}),
			ev({
				eventType: "tool_end",
				data: json({
					type: "tool_result",
					toolUseId: "c9",
					content: [{ type: "text", text: "# Spec" }],
				}),
			}),
		]);
		expect(items[0]).toEqual(
			expect.objectContaining({ kind: "tool", summary: "C:\\x\\spec.md", output: "# Spec" }),
		);
	});

	test("a call without a result yet is pending", () => {
		const items = buildTimeline([
			ev({
				eventType: "tool_start",
				toolName: "Bash",
				data: json({ type: "tool_use", callId: "c2", name: "Bash", input: { command: "sleep 5" } }),
			}),
		]);
		expect(items[0]).toEqual(expect.objectContaining({ kind: "tool", pending: true }));
	});

	test("hook-logged tool rows show their command and pair start with end", () => {
		const items = buildTimeline([
			ev({
				eventType: "tool_start",
				toolName: "Bash",
				toolArgs: json({ command: "ov mail check", description: "check mail" }),
				toolDurationMs: 2000,
				data: json({ summary: "bash: ov mail check" }),
			}),
			ev({
				eventType: "tool_end",
				toolName: "Bash",
				toolArgs: json({ command: "ov mail check" }),
				data: json({ summary: "bash: ov mail check" }),
			}),
		]);
		expect(items).toHaveLength(1);
		expect(items[0]).toEqual(
			expect.objectContaining({ kind: "tool", summary: "ov mail check", pending: false }),
		);
	});

	test("hook duplicates are dropped once the stream supplies the same calls", () => {
		const items = buildTimeline([
			ev({ eventType: "tool_start", toolName: "Bash", data: json({ summary: "bash: ls" }) }),
			ev({
				eventType: "tool_start",
				toolName: "Bash",
				data: json({ type: "tool_use", callId: "c3", name: "Bash", input: { command: "ls" } }),
			}),
			ev({ eventType: "tool_end", toolName: "Bash", data: json({ summary: "bash: ls" }) }),
			ev({
				eventType: "tool_end",
				data: json({ type: "tool_result", toolUseId: "c3", output: "a.txt" }),
			}),
		]);
		expect(kinds(items)).toEqual(["tool"]);
	});

	test("status chatter is hidden; init shows as a turn marker", () => {
		const items = buildTimeline([
			ev({ eventType: "session_start", data: json({ type: "status", subtype: "hook_started" }) }),
			ev({ eventType: "session_start", data: json({ type: "status", subtype: "hook_response" }) }),
			ev({ eventType: "session_start", data: json({ type: "status", subtype: "init" }) }),
		]);
		expect(items).toEqual([expect.objectContaining({ kind: "turn", label: "Turn started" })]);
	});

	test("a result that repeats the last message keeps only the summary line", () => {
		const text = "Task done.";
		const items = buildTimeline([
			ev({ eventType: "progress", data: json({ type: "assistant_message", text }) }),
			ev({
				eventType: "result",
				toolDurationMs: 165317,
				data: json({
					type: "result",
					result: text,
					isError: false,
					durationMs: 165317,
					numTurns: 14,
				}),
			}),
		]);
		expect(kinds(items)).toEqual(["text", "result"]);
		expect(items[1]).toEqual(
			expect.objectContaining({ kind: "result", text: null, durationMs: 165317, steps: 14 }),
		);
	});

	test("thinking markers carry text or a token estimate", () => {
		const items = buildTimeline([
			ev({
				eventType: "progress",
				data: json({ type: "thinking", text: "", estimatedTokens: 636 }),
			}),
		]);
		expect(items[0]).toEqual(expect.objectContaining({ kind: "thinking", text: "", tokens: 636 }));
	});

	test("mail, session end and errors become readable rows", () => {
		const items = buildTimeline([
			ev({
				eventType: "mail_sent",
				data: json({ to: "lead-calc", subject: "Worker done", type: "worker_done" }),
			}),
			ev({ eventType: "session_end", data: json({ transcriptPath: "x.jsonl" }) }),
			ev({
				eventType: "error",
				level: "error",
				data: json({ type: "first_turn_failed", attempts: 3, reason: "exit 1" }),
			}),
		]);
		expect(items[0]).toEqual(
			expect.objectContaining({ kind: "mail", label: "worker_done → lead-calc: Worker done" }),
		);
		expect(items[1]).toEqual(expect.objectContaining({ kind: "turn", label: "Session ended" }));
		expect(items[2]).toEqual(expect.objectContaining({ kind: "error" }));
		expect((items[2] as { text: string }).text).toContain("first_turn_failed");
	});
});

describe("summarizeToolInput", () => {
	test("picks the most useful field per tool", () => {
		expect(summarizeToolInput("Bash", { command: "git status" })).toBe("git status");
		expect(summarizeToolInput("Edit", { file_path: "src/a.ts" })).toBe("src/a.ts");
		expect(summarizeToolInput("Grep", { pattern: "TODO" })).toBe("TODO");
		expect(summarizeToolInput("Task", { description: "explore" })).toBe("explore");
		expect(summarizeToolInput("Mystery", {})).toBe("");
	});
});

describe("timeline fixes from the live check", () => {
	test("hook durations come from the start/end timestamps, not the stored value", () => {
		const items = buildTimeline([
			ev({
				eventType: "tool_start",
				toolName: "Bash",
				toolDurationMs: 36_003_406,
				createdAt: "2026-12-04T02:52:38.685Z",
				data: json({ summary: "bash: ls" }),
			}),
			ev({
				eventType: "tool_end",
				toolName: "Bash",
				createdAt: "2026-12-04T02:52:42.085Z",
				data: json({ summary: "bash: ls" }),
			}),
		]);
		expect(items[0]).toEqual(expect.objectContaining({ kind: "tool", durationMs: 3400 }));
	});

	test("calls still open when the turn or session ends stop spinning", () => {
		const items = buildTimeline([
			ev({ eventType: "tool_start", toolName: "Bash", data: json({ summary: "bash: x" }) }),
			ev({ eventType: "session_end", data: json({ transcriptPath: "t" }) }),
		]);
		expect(items[0]).toEqual(expect.objectContaining({ kind: "tool", pending: false }));
	});

	test("a leading cd into the worktree is trimmed from commands", () => {
		expect(
			summarizeToolInput("Bash", {
				command: "cd C:/AI/ov-smoke/.overstory/worktrees/lead-muldiv && ov mail check",
			}),
		).toBe("ov mail check");
		expect(summarizeToolInput("Bash", { command: 'cd "C:/x y" && ls' })).toBe("ls");
		expect(summarizeToolInput("Bash", { command: "cd src" })).toBe("cd src");
	});
});

test("hook pairing survives a start that never got an end", () => {
	const items = buildTimeline([
		ev({
			eventType: "tool_start",
			toolName: "Bash",
			toolArgs: json({ command: "blocked" }),
			createdAt: "2026-12-04T03:00:00.000Z",
			data: json({ summary: "bash: blocked" }),
		}),
		ev({
			eventType: "tool_start",
			toolName: "Bash",
			toolArgs: json({ command: "sd create" }),
			createdAt: "2026-12-04T03:00:10.000Z",
			data: json({ summary: "bash: sd create" }),
		}),
		ev({
			eventType: "tool_end",
			toolName: "Bash",
			toolArgs: json({ command: "sd create" }),
			createdAt: "2026-12-04T03:00:12.000Z",
			data: json({ summary: "bash: sd create" }),
		}),
	]);
	expect(items[1]).toEqual(
		expect.objectContaining({
			kind: "tool",
			summary: "sd create",
			durationMs: 2000,
			pending: false,
		}),
	);
	expect(items[0]).toEqual(expect.objectContaining({ kind: "tool", pending: true }));
});
