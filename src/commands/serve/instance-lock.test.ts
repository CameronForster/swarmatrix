/**
 * Tests for the one-`ov serve`-per-project lock.
 *
 * Real temp dirs and a real Bun.serve /healthz responder stand in for another
 * server. `isAlive` is injected only to model PIDs that are or are not running
 * without depending on which PIDs exist on the test machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentError } from "../../errors.ts";
import { cleanupTempDir } from "../../test-helpers.ts";
import { acquireServeLock, readLiveServeLock, serveLockPath } from "./instance-lock.ts";

let dir: string;
let other: ReturnType<typeof Bun.serve> | null = null;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "ov-serve-lock-"));
});

afterEach(async () => {
	other?.stop(true);
	other = null;
	await cleanupTempDir(dir);
});

/** Start a stand-in server whose /healthz reports `pid`. */
function fakeServer(pid: number, capacityScheduling = false): number {
	other = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () =>
			Response.json({
				success: true,
				command: "serve",
				data: { status: "ok", pid, capacityScheduling },
			}),
	});
	return other.port ?? 0;
}

function writeLock(pid: number, port: number): void {
	writeFileSync(
		serveLockPath(dir),
		JSON.stringify({ pid, port, host: "127.0.0.1", startedAt: new Date().toISOString() }),
	);
}

describe("acquireServeLock", () => {
	test("writes the lock and release removes it", async () => {
		const lock = await acquireServeLock(dir, { port: 7400, host: "127.0.0.1" }, { pid: 4242 });
		const saved = JSON.parse(readFileSync(serveLockPath(dir), "utf8")) as {
			pid: number;
			port: number;
		};
		expect(saved.pid).toBe(4242);
		expect(saved.port).toBe(7400);
		lock.release();
		expect(existsSync(serveLockPath(dir))).toBe(false);
	});

	test("refuses while another live server holds the project", async () => {
		const port = fakeServer(5151);
		writeLock(5151, port);
		const attempt = acquireServeLock(
			dir,
			{ port: 7401, host: "127.0.0.1" },
			{ pid: 4242, isAlive: (pid) => pid === 5151 },
		);
		await expect(attempt).rejects.toBeInstanceOf(AgentError);
		await expect(attempt).rejects.toThrow(String(port));
	});

	test("takes over a lock whose process is gone", async () => {
		writeLock(5151, 7321);
		const lock = await acquireServeLock(
			dir,
			{ port: 7400, host: "127.0.0.1" },
			{ pid: 4242, isAlive: () => false },
		);
		expect((JSON.parse(readFileSync(serveLockPath(dir), "utf8")) as { pid: number }).pid).toBe(
			4242,
		);
		lock.release();
	});

	test("takes over when the PID now belongs to something that is not this server", async () => {
		const port = fakeServer(9999);
		writeLock(5151, port);
		const lock = await acquireServeLock(
			dir,
			{ port: 7400, host: "127.0.0.1" },
			{ pid: 4242, isAlive: () => true },
		);
		lock.release();
	});

	test("release leaves a lock that another server has since taken", async () => {
		const lock = await acquireServeLock(dir, { port: 7400, host: "127.0.0.1" }, { pid: 4242 });
		writeLock(7777, 7500);
		lock.release();
		expect(existsSync(serveLockPath(dir))).toBe(true);
	});
});

describe("readLiveServeLock", () => {
	test("returns the holder when its server answers for its PID", async () => {
		const port = fakeServer(5151);
		writeLock(5151, port);
		const live = await readLiveServeLock(dir, { isAlive: () => true });
		expect(live?.pid).toBe(5151);
		expect(live?.port).toBe(port);
		expect(live?.capacityScheduling).toBe(false);
	});

	test("negotiates capacity scheduling with an updated server", async () => {
		const port = fakeServer(5151, true);
		writeLock(5151, port);
		expect((await readLiveServeLock(dir, { isAlive: () => true }))?.capacityScheduling).toBe(true);
	});

	test("returns null for a missing or stale lock", async () => {
		expect(await readLiveServeLock(dir)).toBeNull();
		writeLock(5151, 1);
		expect(await readLiveServeLock(dir, { isAlive: () => false })).toBeNull();
	});
});
