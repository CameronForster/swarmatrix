import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isPersistentCapability } from "../agents/capabilities.ts";
import { AgentError } from "../errors.ts";
import type { AgentSession } from "../types.ts";
import { assertRunDispatchAllowed, canDispatchRun, getRunControl } from "./control.ts";

export interface CapacityLimits {
	maxConcurrent: number;
	maxAgentsPerLead: number;
}
interface Worker {
	runId: string | null;
	capability: string;
	parentAgent: string | null;
}
interface QueueRow {
	session_id: string;
	agent_name: string;
	parent_limit: number;
	admitted_at: number | null;
}
interface Reservation extends Worker {
	id: string;
	pid: number;
}
const unlimited: CapacityLimits = { maxConcurrent: Number.POSITIVE_INFINITY, maxAgentsPerLead: 0 };

function withDb<T>(dir: string, fn: (db: Database) => T): T {
	mkdirSync(dir, { recursive: true });
	const db = new Database(join(dir, "capacity.db"));
	try {
		db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
		db.exec(
			"CREATE TABLE IF NOT EXISTS queue (session_id TEXT PRIMARY KEY, agent_name TEXT NOT NULL, parent_limit INTEGER NOT NULL, admitted_at INTEGER)",
		);
		db.exec(
			"CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, pid INTEGER NOT NULL, runId TEXT, capability TEXT NOT NULL, parentAgent TEXT)",
		);
		return fn(db);
	} finally {
		db.close();
	}
}

/** Leads need a specialist slot to finish their assignment. Reject impossible plans early. */
export function assertWorkerAllowed(
	dir: string,
	runId: string,
	capability: string,
	limits: CapacityLimits = unlimited,
): void {
	assertRunDispatchAllowed(dir, runId);
	const control = getRunControl(dir, runId);
	if (control && control.preset !== "build" && !["scout", "reviewer"].includes(capability))
		throw new AgentError(`${control.preset} runs allow read-only scouts and reviewers only`);
	if (capability === "lead" && Math.min(limits.maxConcurrent, control?.maxWorkers ?? Infinity) < 2)
		throw new AgentError(
			"A lead needs at least two worker slots: one for the lead and one for a specialist. Use a direct builder/scout with a one-worker limit, or increase the limit.",
		);
}

function reservations(db: Database): Reservation[] {
	const rows = db.query<Reservation, []>("SELECT * FROM reservations").all();
	return rows.filter((row) => {
		try {
			process.kill(row.pid, 0);
			return true;
		} catch {
			db.query("DELETE FROM reservations WHERE id = ?").run(row.id);
			return false;
		}
	});
}

function reason(
	dir: string,
	worker: Worker,
	occupied: Worker[],
	limits: CapacityLimits,
	parentLimit: number,
): string | null {
	if (occupied.length >= limits.maxConcurrent)
		return `Project worker limit reached (${limits.maxConcurrent})`;
	const runLimit = getRunControl(dir, worker.runId)?.maxWorkers ?? Infinity;
	const inRun = occupied.filter((row) => row.runId === worker.runId);
	if (inRun.length >= runLimit) return `Run worker limit reached (${runLimit})`;
	if (worker.capability === "lead") {
		if (
			occupied.filter((row) => row.capability === "lead").length >=
				Math.floor(limits.maxConcurrent / 2) ||
			inRun.filter((row) => row.capability === "lead").length >= Math.floor(runLimit / 2)
		)
			return "Capacity reserved for builders and other specialists";
	}
	if (
		worker.parentAgent &&
		parentLimit > 0 &&
		occupied.filter((row) => row.parentAgent === worker.parentAgent && row.runId === worker.runId)
			.length >= parentLimit
	)
		return `Parent worker limit reached (${parentLimit})`;
	return null;
}

function occupancy(db: Database, active: AgentSession[]): Worker[] {
	const waiting = new Set(
		db
			.query<{ session_id: string }, []>("SELECT session_id FROM queue WHERE admitted_at IS NULL")
			.all()
			.map((row) => row.session_id),
	);
	return [
		...active.filter((row) => !isPersistentCapability(row.capability) && !waiting.has(row.id)),
		...reservations(db),
	];
}

/** Inline/tmux launches reserve capacity across processes while preparing their worktree. */
export function reserveWorker(
	dir: string,
	runId: string,
	capability: string,
	active: () => AgentSession[],
	limits: CapacityLimits = unlimited,
	parentAgent: string | null = null,
	parentLimit = limits.maxAgentsPerLead,
): () => void {
	const id = crypto.randomUUID();
	withDb(dir, (db) =>
		db
			.transaction(() => {
				assertWorkerAllowed(dir, runId, capability, limits);
				const worker = { runId, capability, parentAgent };
				const blocked = reason(dir, worker, occupancy(db, active()), limits, parentLimit);
				if (blocked)
					throw new AgentError(
						`${blocked}. Run ov serve to queue headless work automatically, or wait for a worker to finish.`,
					);
				db.query("INSERT INTO reservations VALUES (?, ?, ?, ?, ?)").run(
					id,
					process.pid,
					runId,
					capability,
					parentAgent,
				);
			})
			.immediate(),
	);
	return () =>
		withDb(dir, (db) => {
			db.query("DELETE FROM reservations WHERE id = ?").run(id);
		});
}

/** Register before publishing the session row: the dispatcher must never see an unqueued worker. */
export function queueWorker(dir: string, session: AgentSession, parentLimit: number): void {
	withDb(dir, (db) => {
		db.query("INSERT INTO queue VALUES (?, ?, ?, NULL) ON CONFLICT(session_id) DO NOTHING").run(
			session.id,
			session.agentName,
			parentLimit,
		);
	});
}

export function isWorkerQueued(dir: string, sessionId: string): boolean {
	return getWorkerCapacityState(dir, sessionId)?.waitingForCapacity ?? false;
}

export function getWorkerCapacityState(
	dir: string,
	sessionId: string,
): { waitingForCapacity: boolean; admittedAt: number | null } | null {
	if (!existsSync(join(dir, "capacity.db"))) return null;
	return withDb(dir, (db) => {
		const row = db
			.query<QueueRow, [string]>("SELECT * FROM queue WHERE session_id = ?")
			.get(sessionId);
		return row
			? { waitingForCapacity: row.admitted_at === null, admittedAt: row.admitted_at }
			: null;
	});
}

/**
 * Admit the oldest eligible worker, skipping leads whose specialist capacity is reserved.
 * Admission survives server restarts and lasts until the session finishes/stops/fails.
 * All contenders re-read live sessions under the same SQLite write lock.
 */
export function admitQueuedWorker(
	dir: string,
	sessionId: string,
	active: () => AgentSession[],
	limits: CapacityLimits,
): boolean {
	if (!existsSync(join(dir, "capacity.db"))) return true;
	return withDb(dir, (db) =>
		db
			.transaction(() => {
				const row = db
					.query<QueueRow, [string]>("SELECT * FROM queue WHERE session_id = ?")
					.get(sessionId);
				if (!row) return true; // legacy or synchronous launch already owns its capacity
				const sessions = active();
				const session = sessions.find((item) => item.id === sessionId);
				if (!session || !canDispatchRun(dir, session.runId)) return false;
				if (row.admitted_at !== null) return true;
				const occupied = occupancy(db, sessions);
				// A full queue should not sort and scan every waiting task on every poll.
				if (reason(dir, session, occupied, limits, row.parent_limit)) return false;
				const waiting = new Map(
					db
						.query<QueueRow, []>("SELECT * FROM queue WHERE admitted_at IS NULL")
						.all()
						.map((item) => [item.session_id, item]),
				);
				const candidates = sessions
					.filter((item) => waiting.has(item.id))
					.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
				const next = candidates.find(
					(item) =>
						canDispatchRun(dir, item.runId) &&
						!reason(
							dir,
							item,
							occupied,
							limits,
							waiting.get(item.id)?.parent_limit ?? limits.maxAgentsPerLead,
						),
				);
				if (next?.id !== sessionId) return false;
				db.query(
					"UPDATE queue SET admitted_at = ? WHERE session_id = ? AND admitted_at IS NULL",
				).run(Date.now(), sessionId);
				return true;
			})
			.immediate(),
	);
}
