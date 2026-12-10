/**
 * One `ov serve` per project.
 *
 * `ov serve` delivers agent mail, runs spawn-per-turn turns and owns the
 * headless coordinator's stdin. Two servers on one project would deliver the
 * same mail twice and fight over the coordinator, so the server records itself
 * in `.overstory/serve.json` and a second server refuses to start. The file
 * also tells `ov sling` that a live server can run a new agent's first turn,
 * which lets sling return immediately so workers run in parallel.
 *
 * A lock counts as live only when its PID is running AND the server on its
 * port answers /healthz with that same PID; a crashed server's lock (or a PID
 * Windows has since reused) is taken over.
 */

import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentError } from "../../errors.ts";

export interface ServeLockInfo {
	/** Negotiated from the live server, never trusted from a stale lock file. */
	capacityScheduling?: boolean;
	pid: number;
	port: number;
	host: string;
	startedAt: string;
}

export interface ServeLock {
	readonly info: ServeLockInfo;
	/** Remove the lock file if it still belongs to this server. */
	release(): void;
}

export interface ServeLockDeps {
	/** PID written into the lock. Default `process.pid`. */
	pid?: number;
	/** Process liveness probe. Default: signal 0. */
	isAlive?: (pid: number) => boolean;
	/** /healthz timeout in ms. Default 1500. */
	healthTimeoutMs?: number;
}

export function serveLockPath(overstoryDir: string): string {
	return join(overstoryDir, "serve.json");
}

function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readLockFile(overstoryDir: string): ServeLockInfo | null {
	try {
		const parsed = JSON.parse(
			readFileSync(serveLockPath(overstoryDir), "utf8"),
		) as Partial<ServeLockInfo>;
		if (
			typeof parsed.pid !== "number" ||
			typeof parsed.port !== "number" ||
			typeof parsed.host !== "string"
		) {
			return null;
		}
		return {
			pid: parsed.pid,
			port: parsed.port,
			host: parsed.host,
			startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
		};
	} catch {
		return null;
	}
}

function hostForUrl(host: string): string {
	if (host === "0.0.0.0" || host === "::" || host === "") return "127.0.0.1";
	return host.includes(":") ? `[${host}]` : host;
}

async function serverAnswersAs(
	info: ServeLockInfo,
	timeoutMs: number,
): Promise<{ capacityScheduling: boolean } | null> {
	try {
		const res = await fetch(`http://${hostForUrl(info.host)}:${info.port}/healthz`, {
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return null;
		const body = (await res.json()) as { data?: { pid?: unknown; capacityScheduling?: unknown } };
		return body.data?.pid === info.pid
			? { capacityScheduling: body.data.capacityScheduling === true }
			: null;
	} catch {
		return null;
	}
}

/** Return the lock holder if it is a live `ov serve` for this project, else null. */
export async function readLiveServeLock(
	overstoryDir: string,
	deps: ServeLockDeps = {},
): Promise<ServeLockInfo | null> {
	const info = readLockFile(overstoryDir);
	if (info === null) return null;
	const isAlive = deps.isAlive ?? defaultIsAlive;
	if (!isAlive(info.pid)) return null;
	const capabilities = await serverAnswersAs(info, deps.healthTimeoutMs ?? 1500);
	return capabilities ? { ...info, ...capabilities } : null;
}

/**
 * Claim the project for this server. Throws AgentError when another live
 * server already holds it.
 */
export async function acquireServeLock(
	overstoryDir: string,
	where: { port: number; host: string },
	deps: ServeLockDeps = {},
): Promise<ServeLock> {
	const pid = deps.pid ?? process.pid;
	const holder = await readLiveServeLock(overstoryDir, deps);
	if (holder !== null && holder.pid !== pid) {
		throw new AgentError(
			`Another ov serve (PID ${holder.pid}) is already running for this project at http://${hostForUrl(holder.host)}:${holder.port}. Use that dashboard, or stop it before starting a new one.`,
			{ agentName: "serve" },
		);
	}
	const info: ServeLockInfo = {
		pid,
		port: where.port,
		host: where.host,
		startedAt: new Date().toISOString(),
	};
	writeFileSync(serveLockPath(overstoryDir), `${JSON.stringify(info, null, 2)}\n`);
	return {
		info,
		release() {
			const current = readLockFile(overstoryDir);
			if (current === null || current.pid !== pid) return;
			try {
				unlinkSync(serveLockPath(overstoryDir));
			} catch {
				// already gone
			}
		},
	};
}
