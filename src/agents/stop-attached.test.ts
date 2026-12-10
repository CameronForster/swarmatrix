import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopAttachedAgent } from "./stop-attached.ts";
import { readAttached, writeAttached } from "./turn-queue.ts";

let dir: string;
const startedAt = "2026-12-09T00:00:00.000Z";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ov-stop-attached-"));
	writeAttached(dir, "scout", { pid: 12345, sessionId: "session.1", startedAt });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("stops the matching quoted interactive conversation and clears its hold", async () => {
	let alive = true;
	await stopAttachedAgent(dir, "scout", {
		readProcess: async () => ({
			commandLine: 'claude.exe --resume "session.1" --model sonnet',
			startedAt: new Date(startedAt),
		}),
		isAlive: () => alive,
		killTree: async (pid) => {
			expect(pid).toBe(12345);
			alive = false;
		},
	});
	expect(readAttached(dir, "scout")).toBeNull();
});

test("refuses mismatched conversations, headless processes and reused PIDs", async () => {
	for (const [commandLine, created] of [
		["claude.exe --resume sessionX1", startedAt],
		["claude.exe --resume session.1-extra", startedAt],
		["claude.exe -p --resume session.1", startedAt],
		["claude.exe --resume session.1", "2026-12-09T02:00:00.000Z"],
		["claude.exe --resume session.1", "2026-12-08T23:00:00.000Z"],
	] as const) {
		let killed = false;
		await expect(
			stopAttachedAgent(dir, "scout", {
				readProcess: async () => ({ commandLine, startedAt: new Date(created) }),
				isAlive: () => true,
				killTree: async () => {
					killed = true;
				},
			}),
		).rejects.toThrow("Cannot verify");
		expect(killed).toBe(false);
		expect(readAttached(dir, "scout")).not.toBeNull();
	}
});

test("a failed process query cannot report a live terminal as stopped", async () => {
	await expect(
		stopAttachedAgent(dir, "scout", {
			readProcess: async () => null,
			isAlive: () => true,
		}),
	).rejects.toThrow("Cannot inspect");
	expect(readAttached(dir, "scout")).not.toBeNull();
});

test("an already exited terminal releases its hold", async () => {
	await stopAttachedAgent(dir, "scout", { readProcess: async () => null, isAlive: () => false });
	expect(readAttached(dir, "scout")).toBeNull();
});

test("a process surviving termination remains pending for retry", async () => {
	await expect(
		stopAttachedAgent(dir, "scout", {
			readProcess: async () => ({
				commandLine: "claude.exe --resume session.1",
				startedAt: new Date(startedAt),
			}),
			isAlive: () => true,
			killTree: async () => {},
		}),
	).rejects.toThrow("still running");
	expect(readAttached(dir, "scout")).not.toBeNull();
});

test("a terminal still opening remains pending", async () => {
	writeAttached(dir, "scout", { pid: null, sessionId: "session.1", startedAt });
	await expect(stopAttachedAgent(dir, "scout")).rejects.toThrow("still opening");
	expect(readAttached(dir, "scout")).not.toBeNull();
});
