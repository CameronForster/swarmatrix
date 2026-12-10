/**
 * Shared AgentEvent → events.db recorder.
 *
 * Used by the spawn-per-turn runner (workers) and by the stream tailer that
 * follows long-lived headless agents (the coordinator), so the dashboard sees
 * the same event shapes for every agent:
 *
 *   tool_use          → tool_start  (tool name, filtered args, summary, callId)
 *   tool_result       → tool_end    (tool name + duration paired by callId, output text)
 *   assistant_message → progress    (assistant text)
 *   thinking          → progress    (thinking text when present, token estimate)
 *   result            → result      (turn summary, duration)
 *   status/init       → session_start; other status subtypes (hook_started,
 *                       hook_response, thinking_tokens, ...) are dropped — they
 *                       produced dozens of empty "session_start" rows per agent.
 *   error             → error
 */

import type { AgentEvent } from "../runtimes/types.ts";
import type { EventStore, EventType } from "../types.ts";
import { filterToolArgs } from "./tool-filter.ts";

/** Tool output beyond this many characters is truncated before storage. */
export const MAX_TOOL_OUTPUT_CHARS = 32_000;

export interface AgentEventRecorderContext {
	agentName: string;
	runId: string | null;
	/** Clock for tool durations (test injection). Default `Date.now`. */
	now?: () => number;
}

export interface AgentEventRecorder {
	/** Write one parsed runtime event. Never throws on malformed events. */
	record(event: AgentEvent, sessionId: string | null): void;
}

function toolOutputText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => {
				if (typeof block !== "object" || block === null) return String(block);
				const b = block as Record<string, unknown>;
				if (b.type === "text" && typeof b.text === "string") return b.text;
				if (b.type === "image") return "[image]";
				return JSON.stringify(b);
			})
			.join("\n");
	}
	if (content === undefined || content === null) return "";
	return JSON.stringify(content);
}

function truncate(text: string): string {
	if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
	const dropped = text.length - MAX_TOOL_OUTPUT_CHARS;
	return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}…[truncated ${dropped} chars]`;
}

function safeStringify(value: unknown): string | null {
	try {
		return JSON.stringify(value);
	} catch {
		return null;
	}
}

export function createAgentEventRecorder(
	store: EventStore,
	ctx: AgentEventRecorderContext,
): AgentEventRecorder {
	const now = ctx.now ?? Date.now;
	const openCalls = new Map<string, { name: string | null; startedAt: number }>();

	const insert = (
		sessionId: string | null,
		eventType: EventType,
		fields: {
			toolName?: string | null;
			toolArgs?: string | null;
			toolDurationMs?: number | null;
			level?: "info" | "warn" | "error";
			data: string | null;
		},
	): void => {
		store.insert({
			runId: ctx.runId,
			agentName: ctx.agentName,
			sessionId,
			eventType,
			toolName: fields.toolName ?? null,
			toolArgs: fields.toolArgs ?? null,
			toolDurationMs: fields.toolDurationMs ?? null,
			level: fields.level ?? "info",
			data: fields.data,
		});
	};

	return {
		record(event, sessionId) {
			switch (event.type) {
				case "tool_use": {
					const name = typeof event.name === "string" ? event.name : null;
					const input =
						typeof event.input === "object" && event.input !== null
							? (event.input as Record<string, unknown>)
							: {};
					const filtered = name ? filterToolArgs(name, input) : null;
					const callId = typeof event.callId === "string" ? event.callId : null;
					if (callId !== null) openCalls.set(callId, { name, startedAt: now() });
					insert(sessionId, "tool_start", {
						toolName: name,
						toolArgs: filtered ? JSON.stringify(filtered.args) : null,
						data: safeStringify({
							type: "tool_use",
							callId,
							name,
							input,
							summary: filtered?.summary ?? name ?? "tool",
						}),
					});
					return;
				}
				case "tool_result": {
					const toolUseId = typeof event.toolUseId === "string" ? event.toolUseId : null;
					const open = toolUseId !== null ? openCalls.get(toolUseId) : undefined;
					if (toolUseId !== null) openCalls.delete(toolUseId);
					const isError = event.isError === true;
					insert(sessionId, "tool_end", {
						toolName: open?.name ?? null,
						toolDurationMs: open ? Math.max(0, Math.round(now() - open.startedAt)) : null,
						level: isError ? "error" : "info",
						data: safeStringify({
							type: "tool_result",
							toolUseId,
							isError,
							output: truncate(toolOutputText(event.content)),
						}),
					});
					return;
				}
				case "assistant_message":
				case "thinking":
					insert(sessionId, "progress", { data: safeStringify(event) });
					return;
				case "result":
					insert(sessionId, "result", {
						toolDurationMs:
							typeof event.durationMs === "number" ? Math.round(event.durationMs) : null,
						level: event.isError === true ? "error" : "info",
						data: safeStringify(event),
					});
					return;
				case "status":
					if (event.subtype !== "init") return;
					insert(sessionId, "session_start", { data: safeStringify(event) });
					return;
				case "error":
					insert(sessionId, "error", { level: "error", data: safeStringify(event) });
					return;
				default:
					insert(sessionId, "custom", { data: safeStringify(event) });
			}
		},
	};
}
