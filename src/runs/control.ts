import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { AgentError, ValidationError } from "../errors.ts";

export type RunPreset = "research" | "build" | "review";
export interface RunSettings {
	preset: RunPreset;
	maxWorkers: number;
	timeLimitMinutes: number;
}
export interface RunControl extends RunSettings {
	runId: string;
	state: "running" | "paused" | "stopping" | "stopped";
	deadline: number;
	pausedAt: number | null;
	reason: string | null;
	stoppedSessionIds?: string[];
}

export function validateRunSettings(value: unknown): RunSettings {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new ValidationError("Run settings must be an object");
	}
	const input = value as Record<string, unknown>;
	const preset = input.preset ?? "build";
	const maxWorkers = input.maxWorkers ?? 4;
	const timeLimitMinutes = input.timeLimitMinutes ?? 60;
	if (preset !== "research" && preset !== "build" && preset !== "review") {
		throw new ValidationError("Choose Research, Build or Review");
	}
	if (
		typeof maxWorkers !== "number" ||
		!Number.isInteger(maxWorkers) ||
		maxWorkers < 1 ||
		maxWorkers > 25
	) {
		throw new ValidationError("Maximum workers must be a whole number from 1 to 25");
	}
	if (
		typeof timeLimitMinutes !== "number" ||
		!Number.isInteger(timeLimitMinutes) ||
		timeLimitMinutes < 1 ||
		timeLimitMinutes > 1440
	) {
		throw new ValidationError("Time limit must be a whole number from 1 to 1440 minutes");
	}
	return { preset, maxWorkers, timeLimitMinutes };
}

function withDb<T>(dir: string, fn: (db: Database) => T): T {
	mkdirSync(dir, { recursive: true });
	const db = new Database(join(dir, "run-control.db"));
	try {
		db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
		db.exec("CREATE TABLE IF NOT EXISTS controls (run_id TEXT PRIMARY KEY, data TEXT NOT NULL)");
		db.exec(
			"CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, pid INTEGER NOT NULL)",
		);
		return fn(db);
	} finally {
		db.close();
	}
}

function read(db: Database, runId: string): RunControl | null {
	const row = db
		.query<{ data: string }, [string]>("SELECT data FROM controls WHERE run_id = ?")
		.get(runId);
	return row ? (JSON.parse(row.data) as RunControl) : null;
}
function write(db: Database, value: RunControl): void {
	db.query("INSERT OR REPLACE INTO controls VALUES (?, ?)").run(value.runId, JSON.stringify(value));
}

export function getRunControl(dir: string, runId: string | null): RunControl | null {
	if (!runId || !existsSync(join(dir, "run-control.db"))) return null;
	return withDb(dir, (db) => read(db, runId));
}

export function configureRun(
	dir: string,
	runId: string,
	settings: RunSettings,
	now = Date.now(),
): RunControl {
	return withDb(dir, (db) =>
		db
			.transaction(() => {
				const existing = read(db, runId);
				if (existing) return existing;
				const control: RunControl = {
					...validateRunSettings(settings),
					runId,
					state: "running",
					deadline: now + settings.timeLimitMinutes * 60_000,
					pausedAt: null,
					reason: null,
				};
				write(db, control);
				return control;
			})
			.immediate(),
	);
}

export function setRunControl(
	dir: string,
	runId: string,
	action: "pause" | "resume" | "stop" | "settled",
	reason: string | null = null,
	now = Date.now(),
): RunControl {
	return withDb(dir, (db) =>
		db
			.transaction(() => {
				const control = read(db, runId) ?? {
					...validateRunSettings({}),
					runId,
					state: "running" as const,
					deadline: now + 3_600_000,
					pausedAt: null,
					reason: null,
				};
				if (action === "resume") {
					if (control.state === "stopping" || control.state === "stopped")
						throw new AgentError("This run was stopped. Start a new run.");
					if (control.pausedAt !== null) control.deadline += now - control.pausedAt;
					control.pausedAt = null;
					control.state = "running";
				} else if (action === "pause" && control.state === "running") {
					control.state = "paused";
					control.pausedAt = now;
				} else if (action === "stop") {
					control.state = "stopping";
					control.reason = reason ?? "Stopped by operator";
				} else if (action === "settled") control.state = "stopped";
				write(db, control);
				return control;
			})
			.immediate(),
	);
}

export function canDispatchRun(dir: string, runId: string | null, now = Date.now()): boolean {
	const control = getRunControl(dir, runId);
	return control === null || (control.state === "running" && now < control.deadline);
}

export function recordStoppedSession(dir: string, runId: string, sessionId: string): void {
	withDb(dir, (db) =>
		db
			.transaction(() => {
				const control = read(db, runId);
				if (!control) return;
				control.stoppedSessionIds = [...new Set([...(control.stoppedSessionIds ?? []), sessionId])];
				write(db, control);
			})
			.immediate(),
	);
}

export function assertRunDispatchAllowed(dir: string, runId: string | null): void {
	if (!canDispatchRun(dir, runId))
		throw new AgentError(
			"Run is paused, stopped or has reached its time limit. No new work may start.",
		);
}

export function listRunControls(dir: string): RunControl[] {
	if (!existsSync(join(dir, "run-control.db"))) return [];
	return withDb(dir, (db) =>
		db
			.query<{ data: string }, []>("SELECT data FROM controls")
			.all()
			.map((row) => JSON.parse(row.data) as RunControl),
	);
}
