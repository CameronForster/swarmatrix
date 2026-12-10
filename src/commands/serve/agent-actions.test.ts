/**
 * Tests for dashboard per-agent actions. Real temp .overstory (sessions.db,
 * mail.db); stopping processes and opening terminals are injected because they
 * act on the developer's machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPendingTurn, writeAttached, writePendingTurn } from "../../agents/turn-queue.ts";
import { AgentError } from "../../errors.ts";
import { createMailStore } from "../../mail/store.ts";
import type { AgentRuntime } from "../../runtimes/types.ts";
import { createSessionStore } from "../../sessions/store.ts";
import { cleanupTempDir } from "../../test-helpers.ts";
import type { AgentSession, ResolvedModel } from "../../types.ts";
import {
	type AgentActionDeps,
	getAgentLiveState,
	messageAgent,
	openTerminalAction,
	stopAgentAction,
} from "./agent-actions.ts";
import { ConflictError } from "./coordinator-actions.ts";

let root: string;
let overstoryDir: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "ov-agent-actions-"));
	overstoryDir = join(root, ".overstory");
	mkdirSync(overstoryDir, { recursive: true });
});

afterEach(async () => {
	await cleanupTempDir(root);
});

function save(overrides: Partial<AgentSession> = {}): void {
	const store = createSessionStore(join(overstoryDir, "sessions.db"));
	try {
		store.upsert({
			id: `s-${overrides.agentName ?? "builder-1"}`,
			agentName: "builder-1",
			capability: "builder",
			worktreePath: root,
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
		});
	} finally {
		store.close();
	}
}

function deps(extra: Partial<AgentActionDeps> = {}): AgentActionDeps {
	return {
		projectRoot: root,
		_isAlive: () => false,
		_resolveRuntime: async () => ({
			runtime: { id: "claude" } as AgentRuntime,
			resolvedModel: { model: "opus" } as ResolvedModel,
		}),
		...extra,
	};
}

function inbox(name: string): Array<{ from: string; subject: string; body: string }> {
	const mail = createMailStore(join(overstoryDir, "mail.db"));
	try {
		return mail.getUnread(name).map((m) => ({ from: m.from, subject: m.subject, body: m.body }));
	} finally {
		mail.close();
	}
}

describe("messageAgent", () => {
	test("mails a worker from the operator for its next turn", async () => {
		save();
		const result = await messageAgent(deps(), "builder-1", "Use the existing helper.");
		expect(result.delivery).toBe("next-turn");
		expect(inbox("builder-1")).toEqual([
			{ from: "operator", subject: "Message from the operator", body: "Use the existing helper." },
		]);
	});

	test("reports the message as held while a terminal is open", async () => {
		save();
		writeAttached(overstoryDir, "builder-1", {
			pid: null,
			sessionId: "sess-1",
			startedAt: new Date().toISOString(),
		});
		expect((await messageAgent(deps(), "builder-1", "hi")).delivery).toBe("held");
	});

	test("routes the coordinator through the chat path", async () => {
		save({ agentName: "coordinator", capability: "coordinator" });
		const sent: string[] = [];
		const result = await messageAgent(
			deps({
				_sendToCoordinator: async (_d, body) => {
					sent.push(body);
					return { messageId: "m-1", queued: true };
				},
			}),
			"coordinator",
			"status?",
		);
		expect(sent).toEqual(["status?"]);
		expect(result).toEqual({ messageId: "m-1", delivery: "queued" });
	});

	test("refuses finished agents and unknown names", async () => {
		save({ state: "completed" });
		await expect(messageAgent(deps(), "builder-1", "hi")).rejects.toBeInstanceOf(ConflictError);
		await expect(messageAgent(deps(), "nobody", "hi")).rejects.toThrow(/not found/);
	});
});

describe("stopAgentAction", () => {
	test("stops a worker and clears its queued turn and terminal hold", async () => {
		save();
		writePendingTurn(overstoryDir, "builder-1", "TURN\n");
		const stopped: string[] = [];
		await stopAgentAction(
			deps({
				_stopWorker: async (name) => {
					stopped.push(name);
				},
			}),
			"builder-1",
		);
		expect(stopped).toEqual(["builder-1"]);
		expect(readPendingTurn(overstoryDir, "builder-1")).toBeNull();
	});

	test("surfaces stop refusals as conflicts", async () => {
		save();
		const attempt = stopAgentAction(
			deps({
				_stopWorker: async () => {
					throw new AgentError('Agent "builder-1" is already completed.');
				},
			}),
			"builder-1",
		);
		await expect(attempt).rejects.toBeInstanceOf(ConflictError);
	});
});

describe("openTerminalAction and live state", () => {
	test("maps terminal refusals to conflicts", async () => {
		save();
		const attempt = openTerminalAction(
			deps({
				_openTerminal: async () => {
					throw new AgentError("builder-1 is in the middle of a turn.");
				},
			}),
			"builder-1",
		);
		await expect(attempt).rejects.toThrow(/middle of a turn/);
		await expect(attempt).rejects.toBeInstanceOf(ConflictError);
	});

	test("live state reflects turn.pid, terminal hold and queued first turn", async () => {
		save();
		mkdirSync(join(overstoryDir, "agents", "builder-1"), { recursive: true });
		writeFileSync(join(overstoryDir, "agents", "builder-1", "turn.pid"), "4242\n");
		writePendingTurn(overstoryDir, "builder-1", "TURN\n");
		const live = await getAgentLiveState(deps({ _isAlive: (pid) => pid === 4242 }), "builder-1");
		expect(live).toEqual({
			turnActive: true,
			attached: false,
			pendingFirstTurn: true,
			waitingForCapacity: false,
		});
	});
});

describe("long-lived agents other than the coordinator", () => {
	test("messages go to their own inbox, not the coordinator's chat", async () => {
		save({ agentName: "monitor", capability: "monitor", state: "working" });
		let routedToCoordinator = false;
		await messageAgent(
			deps({
				_sendToCoordinator: async () => {
					routedToCoordinator = true;
					return { messageId: "x", queued: false };
				},
			}),
			"monitor",
			"report please",
		);
		expect(routedToCoordinator).toBe(false);
		expect(inbox("monitor")).toHaveLength(1);
	});

	test("stopping one marks the stop as deliberate", async () => {
		save({ agentName: "monitor", capability: "monitor", state: "working" });
		await stopAgentAction(deps({ _stopWorker: async () => {} }), "monitor");
		expect(existsSync(join(overstoryDir, "agents", "monitor", "stop-requested"))).toBe(true);
	});
});
