/**
 * Tests for interrupted-turn recovery at `ov serve` startup.
 * Real temp sessions.db and mail.db; only process liveness is injected.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventStore } from "../events/store.ts";
import { createMailClient } from "../mail/client.ts";
import { createMailStore } from "../mail/store.ts";
import { createRunStore, createSessionStore } from "../sessions/store.ts";
import { cleanupTempDir } from "../test-helpers.ts";
import type { AgentSession } from "../types.ts";
import { readPendingTurn, writePendingTurn } from "./turn-queue.ts";
import {
	abandonFirstTurn,
	createTurnRecoveryWatcher,
	recoverInterruptedTurns,
} from "./turn-recovery.ts";

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "ov-turn-recovery-"));
});

afterEach(async () => {
	await cleanupTempDir(dir);
});

function save(overrides: Partial<AgentSession>): void {
	const store = createSessionStore(join(dir, "sessions.db"));
	try {
		store.upsert({
			id: `s-${overrides.agentName ?? "builder-1"}`,
			agentName: "builder-1",
			capability: "builder",
			worktreePath: dir,
			branchName: "b",
			taskId: "t-1",
			tmuxSession: "",
			state: "in_turn",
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

function state(name: string): string | undefined {
	const store = createSessionStore(join(dir, "sessions.db"));
	try {
		return store.getByName(name)?.state;
	} finally {
		store.close();
	}
}

function unread(name: string): string[] {
	const store = createMailStore(join(dir, "mail.db"));
	try {
		return store.getUnread(name).map((m) => m.subject);
	} finally {
		store.close();
	}
}

function writeTurnPid(name: string, pid: number): void {
	mkdirSync(join(dir, "agents", name), { recursive: true });
	writeFileSync(join(dir, "agents", name, "turn.pid"), `${pid}\n`);
}

describe("recoverInterruptedTurns", () => {
	test("a worker cut off mid-turn is settled and told to continue", () => {
		save({});
		writeTurnPid("builder-1", 999_991);
		const recovered = recoverInterruptedTurns(dir, { isAlive: () => false });
		expect(recovered).toEqual(["builder-1"]);
		expect(state("builder-1")).toBe("between_turns");
		expect(unread("builder-1")).toHaveLength(1);
	});

	test("a turn whose claude process is still running is left alone", () => {
		save({});
		writeTurnPid("builder-1", 4242);
		expect(recoverInterruptedTurns(dir, { isAlive: (pid) => pid === 4242 })).toEqual([]);
		expect(state("builder-1")).toBe("in_turn");
		expect(unread("builder-1")).toEqual([]);
	});

	test("an interrupted queued first turn becomes a continue message, not a repeat", () => {
		save({});
		writePendingTurn(dir, "builder-1", "INITIAL\n");
		recoverInterruptedTurns(dir, { isAlive: () => false });
		expect(readPendingTurn(dir, "builder-1")).toBeNull();
		expect(unread("builder-1")).toHaveLength(1);
	});

	test("a queued first turn that never started is kept for the dispatcher", () => {
		save({ state: "booting", claudeSessionId: null });
		writePendingTurn(dir, "builder-1", "INITIAL\n");
		expect(recoverInterruptedTurns(dir, { isAlive: () => false })).toEqual([]);
		expect(readPendingTurn(dir, "builder-1")).toBe("INITIAL\n");
	});

	test("a worker that already reported done in the cut-off turn is completed, not resumed", () => {
		save({});
		writeTurnPid("builder-1", 999_991);
		// The turn started (turn.pid written) before the worker_done below.
		const turnStart = new Date(Date.now() - 60_000);
		utimesSync(join(dir, "agents", "builder-1", "turn.pid"), turnStart, turnStart);
		const mail = createMailStore(join(dir, "mail.db"));
		try {
			createMailClient(mail).send({
				from: "builder-1",
				to: "lead-1",
				subject: "Worker done",
				body: "done",
				type: "worker_done",
				priority: "normal",
			});
		} finally {
			mail.close();
		}
		expect(recoverInterruptedTurns(dir, { isAlive: () => false })).toEqual([]);
		expect(state("builder-1")).toBe("completed");
		expect(unread("builder-1")).toEqual([]);
	});

	test("an earlier worker_done does not hide new work in the cut-off turn", () => {
		save({});
		const mail = createMailStore(join(dir, "mail.db"));
		try {
			createMailClient(mail).send({
				from: "builder-1",
				to: "lead-1",
				subject: "Worker done (first pass)",
				body: "done",
				type: "worker_done",
				priority: "normal",
			});
		} finally {
			mail.close();
		}
		// A later turn (rework) started after that mail and was cut off.
		writeTurnPid("builder-1", 999_991);
		const later = new Date(Date.now() + 60_000);
		utimesSync(join(dir, "agents", "builder-1", "turn.pid"), later, later);
		expect(recoverInterruptedTurns(dir, { isAlive: () => false })).toEqual(["builder-1"]);
		expect(state("builder-1")).toBe("between_turns");
	});

	test("persistent and idle agents are ignored", () => {
		save({ agentName: "coordinator", capability: "coordinator" });
		save({ agentName: "builder-2", state: "between_turns" });
		expect(recoverInterruptedTurns(dir, { isAlive: () => false })).toEqual([]);
	});
});

describe("abandonFirstTurn", () => {
	test("marks the agent zombie, records an error and tells the parent", () => {
		save({ state: "booting", claudeSessionId: null });
		const store = createSessionStore(join(dir, "sessions.db"));
		const session = store.getByName("builder-1");
		store.close();
		if (!session) throw new Error("missing session");
		abandonFirstTurn(dir, session, 3, new Error("first turn exited with code 1"));
		expect(state("builder-1")).toBe("zombie");
		expect(unread("lead-1")).toEqual(["builder-1 could not start"]);
		const events = createEventStore(join(dir, "events.db"));
		try {
			const [event] = events.getByAgent("builder-1");
			expect(event?.eventType).toBe("error");
			expect(event?.data).toContain("first_turn_failed");
		} finally {
			events.close();
		}
	});
});

describe("abandonFirstTurn without a parent", () => {
	test("mails the coordinator of the agent's run", () => {
		const runs = createRunStore(join(dir, "sessions.db"));
		try {
			runs.createRun({
				id: "run-1",
				startedAt: new Date().toISOString(),
				coordinatorSessionId: null,
				coordinatorName: "coord-a",
				status: "active",
			});
		} finally {
			runs.close();
		}
		save({ state: "booting", claudeSessionId: null, parentAgent: null });
		const store = createSessionStore(join(dir, "sessions.db"));
		const session = store.getByName("builder-1");
		store.close();
		if (!session) throw new Error("missing session");
		abandonFirstTurn(dir, session, 3, new Error("boom"));
		expect(unread("coord-a")).toEqual(["builder-1 could not start"]);
	});
});

describe("turn lock and the periodic watcher", () => {
	test("a turn whose runner still holds the lock is left alone", () => {
		save({});
		expect(
			recoverInterruptedTurns(dir, { isAlive: (pid) => pid === 5555, lockHolder: () => 5555 }),
		).toEqual([]);
		expect(state("builder-1")).toBe("in_turn");
	});

	test("the watcher only recovers after two ticks agree", () => {
		save({});
		const watcher = createTurnRecoveryWatcher(dir, {
			isAlive: () => false,
			lockHolder: () => null,
		});
		expect(watcher.tick()).toEqual([]);
		expect(state("builder-1")).toBe("in_turn");
		expect(watcher.tick()).toEqual(["builder-1"]);
		expect(state("builder-1")).toBe("between_turns");
	});

	test("a turn that settles between ticks is not touched", () => {
		save({});
		const watcher = createTurnRecoveryWatcher(dir, {
			isAlive: () => false,
			lockHolder: () => null,
		});
		watcher.tick();
		save({ state: "between_turns" });
		expect(watcher.tick()).toEqual([]);
		expect(unread("builder-1")).toEqual([]);
	});
});
