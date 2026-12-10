/**
 * Turns raw events.db rows into a readable agent timeline.
 *
 * Rows come from three writers with different shapes: the shared recorder
 * (stream-json from turn-runner workers and the coordinator's log tailer),
 * older turn-runner rows (results without tool names, content blocks), and
 * the coordinator's hooks (`{summary}` rows from `ov log`). This model pairs
 * each tool call with its result, extracts assistant text instead of dumping
 * JSON, drops hook duplicates once the stream supplies the same calls, and
 * hides status chatter (hook_started / hook_response / thinking_tokens).
 */

import type { StoredEvent } from "@/lib/ws";

export type TimelineItem =
	| { kind: "text"; id: number; at: string; text: string }
	| { kind: "thinking"; id: number; at: string; text: string; tokens: number | null }
	| {
			kind: "tool";
			id: number;
			at: string;
			name: string;
			summary: string;
			input: string | null;
			output: string | null;
			isError: boolean;
			durationMs: number | null;
			pending: boolean;
	  }
	| {
			kind: "result";
			id: number;
			at: string;
			text: string | null;
			isError: boolean;
			durationMs: number | null;
			steps: number | null;
	  }
	| { kind: "turn"; id: number; at: string; label: string }
	| { kind: "mail"; id: number; at: string; label: string }
	| { kind: "error"; id: number; at: string; text: string }
	| { kind: "note"; id: number; at: string; label: string; detail: string | null };

type Data = Record<string, unknown>;

// Timelines are rebuilt on every live frame; parse each row's JSON only once.
const parsedCache = new WeakMap<StoredEvent, Data | null>();

function parseEvent(event: StoredEvent): Data | null {
	if (parsedCache.has(event)) return parsedCache.get(event) ?? null;
	const value = parse(event.data);
	parsedCache.set(event, value);
	return value;
}

function parse(raw: string | null): Data | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as unknown;
		return value !== null && typeof value === "object" ? (value as Data) : null;
	} catch {
		return null;
	}
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The most useful one-line description of a tool call's input. */
export function summarizeToolInput(name: string, input: Data | null): string {
	if (!input) return "";
	const pick = (...keys: string[]): string => {
		for (const key of keys) {
			const value = str(input[key]);
			if (value) return value;
		}
		return "";
	};
	switch (name) {
		case "Bash":
		case "PowerShell":
			// Agents prefix most commands with `cd <their worktree> &&`; the
			// interesting part is what follows.
			return pick("command").replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, "");
		case "Read":
		case "Write":
		case "Edit":
		case "MultiEdit":
		case "NotebookEdit":
			return pick("file_path", "notebook_path", "path");
		case "Grep":
		case "Glob":
			return pick("pattern", "path");
		case "WebFetch":
			return pick("url");
		case "WebSearch":
			return pick("query");
		case "Task":
		case "Agent":
			return pick("description", "prompt");
		default:
			return pick("command", "file_path", "path", "pattern", "description", "query", "url");
	}
}

/** Hook rows store `bash: <command>`; strip the tool prefix the row label already shows. */
function cleanHookSummary(summary: string, name: string): string {
	const prefix = `${name.toLowerCase()}: `;
	return summary.toLowerCase().startsWith(prefix) ? summary.slice(prefix.length) : summary;
}

function flattenContent(content: unknown): string | null {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => {
				if (block && typeof block === "object") {
					const b = block as Data;
					if (b.type === "text" && typeof b.text === "string") return b.text;
					if (b.type === "image") return "[image]";
				}
				return typeof block === "string" ? block : JSON.stringify(block);
			})
			.join("\n");
	}
	return null;
}

function prettyInput(input: Data | null): string | null {
	if (!input || Object.keys(input).length === 0) return null;
	try {
		return JSON.stringify(input, null, 2);
	} catch {
		return null;
	}
}

const isStreamToolStart = (e: StoredEvent, d: Data | null) =>
	e.eventType === "tool_start" && d?.type === "tool_use";
const isHookTool = (e: StoredEvent, d: Data | null) =>
	(e.eventType === "tool_start" || e.eventType === "tool_end") && d !== null && !("type" in d);

export function buildTimeline(events: readonly StoredEvent[]): TimelineItem[] {
	const parsed = events.map((e) => ({ e, d: parseEvent(e) }));
	const streamHasTools = parsed.some(({ e, d }) => isStreamToolStart(e, d));

	const items: TimelineItem[] = [];
	const byCallId = new Map<string, Extract<TimelineItem, { kind: "tool" }>>();
	// Hook rows repeat the call's filtered args on start and end; pair on those
	// (a start blocked by a guard never gets an end, so pairing by order drifts).
	const openHook: Array<{ item: Extract<TimelineItem, { kind: "tool" }>; key: string }> = [];
	let lastText: string | null = null;

	for (const { e, d } of parsed) {
		const base = { id: e.id, at: e.createdAt };

		if (isHookTool(e, d)) {
			if (streamHasTools) continue;
			const name = e.toolName ?? "tool";
			if (e.eventType === "tool_start") {
				const args = parse(e.toolArgs);
				const fromArgs = summarizeToolInput(name, args);
				const item: Extract<TimelineItem, { kind: "tool" }> = {
					kind: "tool",
					...base,
					name,
					summary: fromArgs || cleanHookSummary(str(d?.summary) ?? "", name),
					input: prettyInput(args),
					output: null,
					isError: false,
					durationMs: null,
					pending: true,
				};
				items.push(item);
				openHook.push({ item, key: `${name}::${e.toolArgs ?? ""}` });
			} else {
				const key = `${name}::${e.toolArgs ?? ""}`;
				const summary = summarizeToolInput(name, parse(e.toolArgs));
				let index = openHook.findIndex((open) => open.key === key);
				// Fallback: same tool and same command/path when the args differ in detail.
				if (index < 0 && summary) {
					index = openHook.findIndex(
						(open) => open.item.name === name && open.item.summary === summary,
					);
				}
				const start = index >= 0 ? openHook.splice(index, 1)[0]?.item : undefined;
				if (start) {
					start.pending = false;
					// Stored hook durations predate the UTC fix (off by the local
					// offset), so measure between the two rows instead.
					const elapsed = Date.parse(e.createdAt) - Date.parse(start.at);
					start.durationMs = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
				}
			}
			continue;
		}

		// A turn or session boundary means calls still marked running never
		// reported back (interrupted); stop showing them as in progress.
		if (
			e.eventType === "result" ||
			e.eventType === "session_end" ||
			(e.eventType === "session_start" && !(d?.type === "status" && d.subtype !== "init"))
		) {
			for (const item of items) if (item.kind === "tool") item.pending = false;
			openHook.length = 0;
		}

		switch (e.eventType) {
			case "tool_start": {
				const name = str(d?.name) ?? e.toolName ?? "tool";
				const input = (d?.input && typeof d.input === "object" ? d.input : null) as Data | null;
				const summary =
					summarizeToolInput(name, input ?? parse(e.toolArgs)) ||
					cleanHookSummary(str(d?.summary) ?? "", name);
				const item: Extract<TimelineItem, { kind: "tool" }> = {
					kind: "tool",
					...base,
					name,
					summary,
					input: prettyInput(input),
					output: null,
					isError: false,
					durationMs: null,
					pending: true,
				};
				items.push(item);
				const callId = str(d?.callId);
				if (callId) byCallId.set(callId, item);
				break;
			}
			case "tool_end": {
				const callId = str(d?.toolUseId);
				const start = callId ? byCallId.get(callId) : undefined;
				const output = str(d?.output) ?? flattenContent(d?.content);
				const isError = d?.isError === true || e.level === "error";
				if (start) {
					start.pending = false;
					start.output = output;
					start.isError = isError;
					start.durationMs = e.toolDurationMs;
				} else {
					items.push({
						kind: "tool",
						...base,
						name: e.toolName ?? "tool",
						summary: "",
						input: null,
						output,
						isError,
						durationMs: e.toolDurationMs,
						pending: false,
					});
				}
				break;
			}
			case "progress":
			case "turn_start":
			case "turn_end": {
				if (d?.type === "thinking") {
					items.push({
						kind: "thinking",
						...base,
						text: str(d.text) ?? "",
						tokens: num(d.estimatedTokens),
					});
					break;
				}
				const text = str(d?.text) ?? str(d?.delta) ?? (d === null ? e.data : null);
				if (text?.trim()) {
					items.push({ kind: "text", ...base, text });
					lastText = text.trim();
				}
				break;
			}
			case "result": {
				const text = str(d?.result);
				items.push({
					kind: "result",
					...base,
					text: text && text.trim() !== lastText ? text : null,
					isError: d?.isError === true || e.level === "error",
					durationMs: num(d?.durationMs) ?? e.toolDurationMs,
					steps: num(d?.numTurns),
				});
				lastText = null;
				break;
			}
			case "session_start": {
				if (d?.type === "status" && d.subtype !== "init") break;
				items.push({ kind: "turn", ...base, label: "Turn started" });
				break;
			}
			case "session_end":
				items.push({ kind: "turn", ...base, label: "Session ended" });
				break;
			case "mail_sent":
			case "mail_received": {
				const type = str(d?.type) ?? "mail";
				const peer =
					e.eventType === "mail_sent" ? `→ ${str(d?.to) ?? "?"}` : `← ${str(d?.from) ?? "?"}`;
				items.push({
					kind: "mail",
					...base,
					label: `${type} ${peer}: ${str(d?.subject) ?? ""}`.trim(),
				});
				break;
			}
			case "error":
				items.push({ kind: "error", ...base, text: e.data ?? "error" });
				break;
			default: {
				if (e.level === "error") {
					items.push({ kind: "error", ...base, text: e.data ?? e.eventType });
					break;
				}
				const label = str(d?.type) ?? e.eventType;
				items.push({ kind: "note", ...base, label: label.replace(/_/g, " "), detail: e.data });
			}
		}
	}
	return items;
}

/** One-line description of the newest item (Live grid headers, pending bubble). */
export function describeLatest(items: readonly TimelineItem[]): string | null {
	const last = items.at(-1);
	if (!last) return null;
	switch (last.kind) {
		case "tool":
			return `${last.pending ? "running" : "ran"} ${last.name}${last.summary ? `: ${last.summary}` : ""}`;
		case "text":
			return last.text;
		case "thinking":
			return "thinking…";
		case "result":
			return "turn finished";
		case "turn":
		case "mail":
		case "note":
			return last.label;
		case "error":
			return "error";
	}
}
