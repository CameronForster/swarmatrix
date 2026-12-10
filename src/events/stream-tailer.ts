/**
 * Live tailer for a long-lived headless agent's stream-json stdout log.
 *
 * The headless coordinator (and orchestrator/monitor) runs as one long claude
 * process whose stdout is redirected to `.overstory/logs/<agent>/<ts>/stdout.log`.
 * Nothing read that file while the agent ran, so the dashboard only saw the
 * hook-logged "Bash / Bash OK" rows. This tailer follows the file, feeds it
 * through the runtime's own `parseEvents` (the same parser spawn-per-turn
 * workers use) and records events with the shared recorder, so the coordinator
 * timeline shows its text, thinking markers, tool calls and tool output live.
 *
 * Progress is kept in `<stdoutLogPath>.cursor` (a byte offset that only ever
 * lands on a line boundary), so a restarted `ov serve` continues where it left
 * off instead of duplicating or skipping events.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { AgentEvent, AgentRuntime } from "../runtimes/types.ts";
import { createSessionStore } from "../sessions/store.ts";
import type { EventStore } from "../types.ts";
import { createAgentEventRecorder } from "./agent-event-recorder.ts";
import { createEventStore } from "./store.ts";

export interface StreamTailerOptions {
	agentName: string;
	/** Absolute path of the stream-json stdout log to follow. */
	stdoutLogPath: string;
	runId: string | null;
	eventsDbPath: string;
	/** When set, the observed runtime session id is saved as `claudeSessionId`. */
	sessionsDbPath?: string;
	runtime: Pick<AgentRuntime, "parseEvents">;
	/**
	 * Where to begin when no cursor file exists: `true` reads the whole log (a
	 * process this server just spawned), `false` starts at the current end (a log
	 * from before this server, whose events would get the wrong timestamps).
	 */
	fromStart: boolean;
	/** Poll interval in ms. Default 250. */
	pollIntervalMs?: number;
}

export interface StreamTailerHandle {
	readonly agentName: string;
	readonly logPath: string;
	/** Stop following, flush buffered text and release the database. */
	stop(): Promise<void>;
}

const NEWLINE = 0x0a;

export function cursorPathFor(stdoutLogPath: string): string {
	return `${stdoutLogPath}.cursor`;
}

function readCursor(path: string): number | null {
	try {
		const value = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
		return Number.isSafeInteger(value) && value >= 0 ? value : null;
	} catch {
		return null;
	}
}

function fileSize(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

type ParseWithHook = (
	stream: ReadableStream<Uint8Array>,
	opts?: { onSessionId?: (sid: string) => void },
) => AsyncIterable<AgentEvent>;

export function startStreamTailer(opts: StreamTailerOptions): StreamTailerHandle {
	const { agentName, stdoutLogPath, runId } = opts;
	const pollIntervalMs = opts.pollIntervalMs ?? 250;
	const cursorPath = cursorPathFor(stdoutLogPath);
	const parseEvents = opts.runtime.parseEvents as unknown as ParseWithHook | undefined;

	let offset = readCursor(cursorPath) ?? (opts.fromStart ? 0 : fileSize(stdoutLogPath));
	if (offset > fileSize(stdoutLogPath) && existsSync(stdoutLogPath)) {
		// The log was replaced (shorter than our cursor): start over.
		offset = 0;
	}

	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

	const readOnce = async (): Promise<void> => {
		if (stopped || controllerRef === null) return;
		try {
			const size = fileSize(stdoutLogPath);
			if (size > offset) {
				const bytes = new Uint8Array(
					await Bun.file(stdoutLogPath).slice(offset, size).arrayBuffer(),
				);
				const lastNewline = bytes.lastIndexOf(NEWLINE);
				if (lastNewline >= 0 && !stopped) {
					controllerRef.enqueue(bytes.slice(0, lastNewline + 1));
					offset += lastNewline + 1;
					writeFileSync(cursorPath, String(offset));
				}
			}
		} catch {
			// Transient read errors (file rotated, locked) — retry next poll.
		}
	};

	// One read at a time: two overlapping reads would start from the same
	// offset, record the same lines twice and push the cursor past the end.
	let inflight: Promise<void> | null = null;
	const poll = (): Promise<void> => {
		if (inflight) return inflight;
		inflight = readOnce().finally(() => {
			inflight = null;
		});
		return inflight;
	};
	const schedule = (delayMs: number): void => {
		if (stopped) return;
		timer = setTimeout(() => {
			timer = null;
			void poll().then(() => schedule(pollIntervalMs));
		}, delayMs);
	};

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controllerRef = controller;
			schedule(0);
		},
		cancel() {
			stopped = true;
		},
	});

	let eventStore: EventStore | null = null;
	let consumer: Promise<void> = Promise.resolve();
	if (parseEvents) {
		try {
			eventStore = createEventStore(opts.eventsDbPath);
		} catch {
			eventStore = null;
		}
	}

	if (parseEvents && eventStore) {
		const store = eventStore;
		const recorder = createAgentEventRecorder(store, { agentName, runId });
		let sessionId: string | null = null;
		consumer = (async () => {
			try {
				const events = parseEvents.call(opts.runtime, stream, {
					onSessionId: (sid) => {
						sessionId = sid;
						if (!opts.sessionsDbPath) return;
						try {
							const sessions = createSessionStore(opts.sessionsDbPath);
							try {
								sessions.updateClaudeSessionId(agentName, sid);
							} finally {
								sessions.close();
							}
						} catch {
							// Non-fatal: resume falls back to reading the log.
						}
					},
				});
				for await (const event of events) {
					try {
						recorder.record(event, sessionId);
					} catch {
						// Observability must never stop the tail.
					}
				}
			} catch {
				// Parser failure ends this tailer; the supervisor starts a new one on respawn.
			} finally {
				try {
					store.close();
				} catch {
					// ignore
				}
			}
		})();
	}

	return {
		agentName,
		logPath: stdoutLogPath,
		async stop() {
			if (stopped) {
				await consumer;
				return;
			}
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
			// Let a read in progress finish, then pick up anything written since.
			if (inflight) await inflight;
			await poll();
			stopped = true;
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
			try {
				controllerRef?.close();
			} catch {
				// already closed
			}
			await consumer;
		},
	};
}
