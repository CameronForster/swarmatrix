import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTempDir } from "../test-helpers.ts";
import {
	attachedStatePath,
	clearAttached,
	clearPendingTurn,
	isAgentAttached,
	readAttached,
	readPendingTurn,
	writeAttached,
	writePendingTurn,
} from "./turn-queue.ts";

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "ov-turn-queue-"));
});

afterEach(async () => {
	await cleanupTempDir(dir);
});

describe("pending first turn", () => {
	test("write → read → clear", () => {
		expect(readPendingTurn(dir, "builder-1")).toBeNull();
		writePendingTurn(dir, "builder-1", '{"type":"user"}\n');
		expect(readPendingTurn(dir, "builder-1")).toBe('{"type":"user"}\n');
		clearPendingTurn(dir, "builder-1");
		expect(readPendingTurn(dir, "builder-1")).toBeNull();
	});

	test("an empty pending file is treated as no pending turn", () => {
		mkdirSync(join(dir, "agents", "builder-1"), { recursive: true });
		writeFileSync(join(dir, "agents", "builder-1", "pending-turn.ndjson"), "");
		expect(readPendingTurn(dir, "builder-1")).toBeNull();
	});
});

describe("attached terminal state", () => {
	test("attached while the terminal process is alive", () => {
		writeAttached(dir, "builder-1", { pid: 777, sessionId: "s", startedAt: "now" });
		expect(isAgentAttached(dir, "builder-1", { isAlive: () => true })).toBe(true);
		expect(readAttached(dir, "builder-1")?.pid).toBe(777);
	});

	test("a closed terminal releases the hold and removes the state file", () => {
		writeAttached(dir, "builder-1", { pid: 777, sessionId: "s", startedAt: "now" });
		expect(isAgentAttached(dir, "builder-1", { isAlive: () => false })).toBe(false);
		expect(existsSync(attachedStatePath(dir, "builder-1"))).toBe(false);
	});

	test("a launch still looking for its process holds for a grace period", () => {
		const startedAt = new Date().toISOString();
		writeAttached(dir, "builder-1", { pid: null, sessionId: "s", startedAt });
		expect(isAgentAttached(dir, "builder-1", { isAlive: () => false })).toBe(true);
		const old = new Date(Date.now() - 120_000).toISOString();
		writeAttached(dir, "builder-1", { pid: null, sessionId: "s", startedAt: old });
		expect(isAgentAttached(dir, "builder-1", { isAlive: () => false })).toBe(false);
	});

	test("clearAttached removes the state", () => {
		writeAttached(dir, "builder-1", { pid: 1, sessionId: "s", startedAt: "now" });
		clearAttached(dir, "builder-1");
		expect(readAttached(dir, "builder-1")).toBeNull();
	});
});
