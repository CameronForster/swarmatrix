/**
 * Keeps long-lived headless agents (coordinator, orchestrator, monitor) alive
 * across `ov serve` restarts and crashes.
 *
 * A headless coordinator is one long claude process whose stdin is owned by
 * the `ov serve` process that spawned it. Before this module, restarting the
 * server (or closing its window) left the session row saying "working" with a
 * dead PID and no stdin connection: the dashboard labelled it "running (tmux)",
 * operator mail was stored but never delivered, and `/start` refused because a
 * coordinator was "already running".
 *
 * The supervisor, owned by `ov serve`:
 *   - adopts every persistent process this server spawns: follows its
 *     stream-json log into events.db (stream-tailer) and watches for its exit;
 *   - reconciles sessions with no live connection: kills a leftover process
 *     only after confirming it is a Claude process (PIDs are reused), then
 *     resumes the conversation with `claude --resume <session-id>`; when the
 *     previous turn was cut off mid-way it tells the agent to carry on;
 *   - gives up after 3 resumes in 10 minutes and marks the session `zombie`,
 *     so the dashboard shows it stopped and `/start` works again;
 *   - respects a stop marker written by `ov coordinator stop` / the dashboard,
 *     so a deliberate stop is never "recovered".
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	type StreamTailerHandle,
	type StreamTailerOptions,
	startStreamTailer,
} from "../events/stream-tailer.ts";
import { canDispatchRun } from "../runs/control.ts";
import { getConnection, removeConnection } from "../runtimes/connections.ts";
import type { AgentRuntime, RuntimeConnection } from "../runtimes/types.ts";
import { openSessionStore } from "../sessions/compat.ts";
import type { AgentSession, ResolvedModel } from "../types.ts";
import { IS_WINDOWS } from "../utils/platform.ts";
import { isAgentProcess } from "../utils/process-identity.ts";
import { killWindowsProcessTree } from "../utils/windows-process.ts";
import { type HeadlessProcess, spawnHeadlessAgent } from "../worktree/process.ts";
import { isPersistentCapability } from "./capabilities.ts";
import { encodeUserTurn } from "./headless-prompt.ts";

// === Sidecar + stop marker ===

/** Written next to the agent's identity so a later server can find its log. */
export interface HeadlessSidecar {
	pid: number;
	stdoutLogPath: string;
	startedAt: string;
	profile?: string;
}

function agentStateDir(overstoryDir: string, agentName: string): string {
	return join(overstoryDir, "agents", agentName);
}

export function readHeadlessSidecar(
	overstoryDir: string,
	agentName: string,
): HeadlessSidecar | null {
	try {
		const parsed = JSON.parse(
			readFileSync(join(agentStateDir(overstoryDir, agentName), "headless.json"), "utf8"),
		) as Partial<HeadlessSidecar>;
		if (typeof parsed.pid !== "number" || typeof parsed.stdoutLogPath !== "string") return null;
		return {
			pid: parsed.pid,
			stdoutLogPath: parsed.stdoutLogPath,
			startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
			...(typeof parsed.profile === "string" ? { profile: parsed.profile } : {}),
		};
	} catch {
		return null;
	}
}

function writeHeadlessSidecar(
	overstoryDir: string,
	agentName: string,
	data: HeadlessSidecar,
): void {
	const dir = agentStateDir(overstoryDir, agentName);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "headless.json"), `${JSON.stringify(data, null, 2)}\n`);
}

function stopMarkerPath(overstoryDir: string, agentName: string): string {
	return join(agentStateDir(overstoryDir, agentName), "stop-requested");
}

/** Record that a persistent agent is being stopped on purpose (cross-process). */
export function markPersistentStopRequested(overstoryDir: string, agentName: string): void {
	const dir = agentStateDir(overstoryDir, agentName);
	mkdirSync(dir, { recursive: true });
	writeFileSync(stopMarkerPath(overstoryDir, agentName), new Date().toISOString());
}

export function clearPersistentStopRequested(overstoryDir: string, agentName: string): void {
	rmSync(stopMarkerPath(overstoryDir, agentName), { force: true });
}

function isStopRequested(overstoryDir: string, agentName: string): boolean {
	return existsSync(stopMarkerPath(overstoryDir, agentName));
}

// === Log inspection ===

/** Latest stdout.log for a persistent agent: the sidecar's, else the newest log dir that has one. */
export function findPersistentStdoutLog(overstoryDir: string, agentName: string): string | null {
	const sidecar = readHeadlessSidecar(overstoryDir, agentName);
	if (sidecar !== null && existsSync(sidecar.stdoutLogPath)) return sidecar.stdoutLogPath;
	// Hook-log directories (events.ndjson, no stdout.log) sort after the
	// process's own directory, so pick the newest one that has a stdout.log.
	const logsDir = join(overstoryDir, "logs", agentName);
	try {
		const dirs = readdirSync(logsDir).sort().reverse();
		for (const dir of dirs) {
			const candidate = join(logsDir, dir, "stdout.log");
			if (existsSync(candidate)) return candidate;
		}
	} catch {
		// no logs yet
	}
	return null;
}

function readLogLines(path: string, maxBytes: number): string[] {
	try {
		const raw = readFileSync(path);
		const slice = raw.length > maxBytes ? raw.subarray(raw.length - maxBytes) : raw;
		return slice.toString("utf8").split("\n");
	} catch {
		return [];
	}
}

/** The runtime session id recorded in a stream-json log (most recent one wins). */
export function readSessionIdFromLog(path: string): string | null {
	let found: string | null = null;
	for (const line of readLogLines(path, 4 * 1024 * 1024)) {
		if (!line.includes('"session_id"')) continue;
		try {
			const parsed = JSON.parse(line) as { session_id?: unknown };
			if (typeof parsed.session_id === "string" && parsed.session_id.length > 0) {
				found = parsed.session_id;
			}
		} catch {
			// partial line
		}
	}
	return found;
}

/** True when the log's last turn started but never produced a `result`. */
export function wasTurnInterrupted(path: string): boolean {
	const lines = readLogLines(path, 256 * 1024);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim();
		if (!line) continue;
		try {
			const parsed = JSON.parse(line) as { type?: unknown; subtype?: unknown };
			if (parsed.type === "result") return false;
			if (parsed.type === "assistant" || parsed.type === "user") return true;
			if (parsed.type === "system" && parsed.subtype === "init") return true;
		} catch {
			// partial or foreign line
		}
	}
	return false;
}

// === Spawning ===

export interface PersistentSpawnRequest {
	agentName: string;
	capability: string;
	projectRoot: string;
	overstoryDir: string;
	runtime: AgentRuntime;
	resolvedModel: ResolvedModel;
	profile?: string;
	resumeSessionId?: string | null;
}

export interface PersistentSpawnResult {
	proc: HeadlessProcess;
	logDir: string;
	stdoutLogPath: string;
}

/**
 * Spawn a long-lived headless agent (fresh or `--resume`) with its log files,
 * register its stdin connection, and write the sidecar later servers use to
 * find it. Shared by `ov coordinator start` (headless) and the supervisor.
 */
export async function spawnPersistentHeadless(
	req: PersistentSpawnRequest,
	deps: { spawnHeadless?: typeof spawnHeadlessAgent } = {},
): Promise<PersistentSpawnResult> {
	const { runtime, resolvedModel } = req;
	if (!runtime.buildDirectSpawn) {
		throw new Error(`Runtime ${runtime.id} cannot spawn headless agents`);
	}
	const directEnv: Record<string, string> = {
		...runtime.buildEnv(resolvedModel),
		OVERSTORY_AGENT_NAME: req.agentName,
		OVERSTORY_PROJECT_ROOT: req.projectRoot,
		...(req.profile ? { OVERSTORY_PROFILE: req.profile } : {}),
	};
	const argv = runtime.buildDirectSpawn({
		cwd: req.projectRoot,
		env: directEnv,
		...(resolvedModel.isExplicitOverride ? { model: resolvedModel.model } : {}),
		instructionPath: runtime.instructionPath,
		resumeSessionId: req.resumeSessionId ?? null,
	});

	const logTimestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const logDir = join(req.overstoryDir, "logs", req.agentName, logTimestamp);
	await mkdir(logDir, { recursive: true });
	const stdoutLogPath = join(logDir, "stdout.log");

	const proc = await (deps.spawnHeadless ?? spawnHeadlessAgent)(argv, {
		cwd: req.projectRoot,
		env: { ...(process.env as Record<string, string>), ...directEnv },
		stdoutFile: stdoutLogPath,
		stderrFile: join(logDir, "stderr.log"),
		agentName: req.agentName,
	});

	writeHeadlessSidecar(req.overstoryDir, req.agentName, {
		pid: proc.pid,
		stdoutLogPath,
		startedAt: new Date().toISOString(),
		...(req.profile ? { profile: req.profile } : {}),
	});
	return { proc, logDir, stdoutLogPath };
}

// === Supervisor ===

export interface PersistentSupervisorOptions {
	overstoryDir: string;
	projectRoot: string;
	/** Runtime + model for a capability (from config + manifest). */
	resolveRuntime: (capability: string) => { runtime: AgentRuntime; resolvedModel: ResolvedModel };
	spawn?: (req: PersistentSpawnRequest) => Promise<PersistentSpawnResult>;
	isProcessRunning?: (pid: number) => boolean;
	/** Is `pid` our headless agent? `startedAt` is when it was recorded as started, if known. */
	isAgentProcess?: (pid: number, startedAt: Date | null) => Promise<boolean>;
	killTree?: (pid: number) => Promise<void>;
	startTailer?: (opts: StreamTailerOptions) => StreamTailerHandle;
	getConnection?: (agentName: string) => RuntimeConnection | undefined;
	removeConnection?: (agentName: string) => void;
	now?: () => number;
	log?: (message: string) => void;
	/** Resumes allowed per agent within `restartWindowMs`. Default 3. */
	maxRestarts?: number;
	restartWindowMs?: number;
}

export interface PersistentSupervisor {
	/** Resume or retire persistent sessions that have no live connection. */
	reconcile(): Promise<void>;
	/** Take over a process this server just spawned (start path). */
	adopt(agentName: string, spawned: PersistentSpawnResult, runId: string | null): void;
	/** Stop tailers and this server's agent processes; sessions stay resumable. */
	shutdown(): Promise<void>;
}

function defaultIsRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function defaultKillTree(pid: number): Promise<void> {
	if (IS_WINDOWS) {
		await killWindowsProcessTree(pid);
		return;
	}
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		// already gone
	}
}

function connectionPid(conn: RuntimeConnection | undefined): number | null {
	const pid = (conn as { pid?: unknown } | undefined)?.pid;
	return typeof pid === "number" ? pid : null;
}

const RESUME_NOTE =
	"[overstory] The Overstory server restarted while you were in the middle of a turn, so that turn was cut off. Check where you got to (mail, task tracker, git status) and carry on from there.";

export function createPersistentSupervisor(
	opts: PersistentSupervisorOptions,
): PersistentSupervisor {
	const spawn = opts.spawn ?? ((req: PersistentSpawnRequest) => spawnPersistentHeadless(req));
	const isRunning = opts.isProcessRunning ?? defaultIsRunning;
	const checkAgentProcess =
		opts.isAgentProcess ??
		((pid: number, startedAt: Date | null) => isAgentProcess(pid, { startedBefore: startedAt }));
	const killTree = opts.killTree ?? defaultKillTree;
	const startTailer = opts.startTailer ?? startStreamTailer;
	const getConn = opts.getConnection ?? getConnection;
	const dropConn = opts.removeConnection ?? removeConnection;
	const now = opts.now ?? Date.now;
	const log = opts.log ?? ((message: string) => process.stderr.write(`[supervisor] ${message}\n`));
	const maxRestarts = opts.maxRestarts ?? 3;
	const restartWindowMs = opts.restartWindowMs ?? 10 * 60_000;

	const tailers = new Map<string, StreamTailerHandle>();
	const children = new Map<string, number>();
	const restarts = new Map<string, number[]>();
	let reconciling: Promise<void> | null = null;
	let shuttingDown = false;

	const withStore = <T>(fn: (store: ReturnType<typeof openSessionStore>["store"]) => T): T => {
		const { store } = openSessionStore(opts.overstoryDir);
		try {
			return fn(store);
		} finally {
			store.close();
		}
	};

	const startTailing = (agentName: string, stdoutLogPath: string, runId: string | null): void => {
		const previous = tailers.get(agentName);
		if (previous) void previous.stop();
		let runtime: AgentRuntime;
		try {
			runtime = opts.resolveRuntime(
				withStore((s) => s.getByName(agentName)?.capability ?? "coordinator"),
			).runtime;
		} catch {
			return;
		}
		tailers.set(
			agentName,
			startTailer({
				agentName,
				stdoutLogPath,
				runId,
				eventsDbPath: join(opts.overstoryDir, "events.db"),
				sessionsDbPath: join(opts.overstoryDir, "sessions.db"),
				runtime,
				fromStart: true,
			}),
		);
	};

	const onExit = (agentName: string, pid: number): void => {
		if (shuttingDown || children.get(agentName) !== pid) return;
		children.delete(agentName);
		const tailer = tailers.get(agentName);
		tailers.delete(agentName);
		if (tailer) void tailer.stop();
		if (connectionPid(getConn(agentName)) === pid) dropConn(agentName);
		if (isStopRequested(opts.overstoryDir, agentName)) return;
		log(`${agentName} (PID ${pid}) exited unexpectedly; resuming it`);
		setTimeout(() => void supervisor.reconcile(), 1_000);
	};

	/** Follow a process's log and watch for its exit. */
	const track = (agentName: string, spawned: PersistentSpawnResult, runId: string | null): void => {
		children.set(agentName, spawned.proc.pid);
		startTailing(agentName, spawned.stdoutLogPath, runId);
		const pid = spawned.proc.pid;
		spawned.proc.exited?.then(
			() => onExit(agentName, pid),
			() => onExit(agentName, pid),
		);
	};

	/** A fresh start (not a resume): it gets a full resume budget. */
	const adopt = (agentName: string, spawned: PersistentSpawnResult, runId: string | null): void => {
		restarts.delete(agentName);
		track(agentName, spawned, runId);
	};

	/** True when a Stop arrived or the session ended while we were working on it. */
	const stoppedMeanwhile = (name: string): boolean => {
		if (isStopRequested(opts.overstoryDir, name)) return true;
		const state = withStore((s) => s.getByName(name)?.state);
		return state === undefined || state === "completed" || state === "zombie";
	};

	const recover = async (session: AgentSession): Promise<void> => {
		if (!canDispatchRun(opts.overstoryDir, session.runId)) return;
		const name = session.agentName;
		// The sidecar records when the process behind session.pid was started;
		// a process created later is a PID reuse, never ours.
		const sidecar = readHeadlessSidecar(opts.overstoryDir, name);
		const recordedStart =
			sidecar !== null && sidecar.pid === session.pid && sidecar.startedAt
				? new Date(sidecar.startedAt)
				: null;
		if (
			session.pid !== null &&
			session.pid !== process.pid &&
			isRunning(session.pid) &&
			(await checkAgentProcess(session.pid, recordedStart))
		) {
			// A leftover agent from the previous server: nobody can write to its
			// stdin any more, so replace it with a resumed process.
			try {
				await killTree(session.pid);
			} catch (err) {
				log(`could not stop leftover ${name} process ${session.pid}: ${String(err)}`);
				return;
			}
		}

		const recent = (restarts.get(name) ?? []).filter((t) => now() - t < restartWindowMs);
		if (recent.length >= maxRestarts) {
			withStore((s) => s.updateState(name, "zombie"));
			log(
				`${name} needed ${recent.length} restarts in ${restartWindowMs / 60_000} min; marked zombie`,
			);
			return;
		}

		const logPath = findPersistentStdoutLog(opts.overstoryDir, name);
		const resumeId = session.claudeSessionId ?? (logPath ? readSessionIdFromLog(logPath) : null);
		if (!resumeId) {
			withStore((s) => s.updateState(name, "zombie"));
			log(`${name} has no session to resume; marked zombie`);
			return;
		}
		const interrupted = logPath !== null && wasTurnInterrupted(logPath);
		const profile = sidecar?.profile;

		// The identity check above can take a second or two; honour a Stop
		// clicked in the meantime instead of resurrecting the agent.
		if (stoppedMeanwhile(name)) return;
		if (!canDispatchRun(opts.overstoryDir, session.runId)) return;
		const { runtime, resolvedModel } = opts.resolveRuntime(session.capability);
		const spawned = await spawn({
			agentName: name,
			capability: session.capability,
			projectRoot: opts.projectRoot,
			overstoryDir: opts.overstoryDir,
			runtime,
			resolvedModel,
			resumeSessionId: resumeId,
			...(profile ? { profile } : {}),
		});
		restarts.set(name, [...recent, now()]);
		if (stoppedMeanwhile(name) || !canDispatchRun(opts.overstoryDir, session.runId)) {
			// Stopped while the new process was starting: undo the resume.
			if (connectionPid(getConn(name)) === spawned.proc.pid) dropConn(name);
			await killTree(spawned.proc.pid).catch(() => {});
			return;
		}
		withStore((s) => {
			const fresh = s.getByName(name) ?? session;
			s.upsert({
				...fresh,
				pid: spawned.proc.pid,
				state: "working",
				lastActivity: new Date(now()).toISOString(),
				claudeSessionId: resumeId,
			});
		});
		track(name, spawned, session.runId);
		log(`resumed ${name} (session ${resumeId}, PID ${spawned.proc.pid})`);

		if (interrupted) {
			const conn = getConn(name) as { followUp?: (text: string) => Promise<void> } | undefined;
			try {
				await conn?.followUp?.(encodeUserTurn(RESUME_NOTE));
			} catch {
				// the mail loop still delivers anything queued
			}
		}
	};

	const reconcileOnce = async (): Promise<void> => {
		const sessions = withStore((s) => s.getAll());
		for (const session of sessions) {
			if (shuttingDown) return;
			if (!isPersistentCapability(session.capability)) continue;
			if (session.tmuxSession !== "") continue;
			if (session.state === "completed" || session.state === "zombie") continue;
			if (isStopRequested(opts.overstoryDir, session.agentName)) continue;
			const conn = getConn(session.agentName);
			if (conn !== undefined) {
				if (!tailers.has(session.agentName)) {
					const sidecar = readHeadlessSidecar(opts.overstoryDir, session.agentName);
					if (sidecar !== null && sidecar.pid === connectionPid(conn)) {
						startTailing(session.agentName, sidecar.stdoutLogPath, session.runId);
					}
				}
				continue;
			}
			try {
				await recover(session);
			} catch (err) {
				log(
					`could not resume ${session.agentName}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	};

	const supervisor: PersistentSupervisor = {
		reconcile() {
			if (reconciling) return reconciling;
			reconciling = reconcileOnce().finally(() => {
				reconciling = null;
			});
			return reconciling;
		},
		adopt,
		async shutdown() {
			shuttingDown = true;
			await Promise.all([...tailers.values()].map((t) => t.stop()));
			tailers.clear();
			for (const [name, pid] of children) {
				if (connectionPid(getConn(name)) === pid) dropConn(name);
				try {
					await killTree(pid);
				} catch {
					// already gone
				}
			}
			children.clear();
		},
	};
	return supervisor;
}

// === Active supervisor (one per ov serve process) ===

let active: PersistentSupervisor | null = null;

/** Called by `ov serve`; the headless start path hands new processes to it. */
export function setActivePersistentSupervisor(supervisor: PersistentSupervisor | null): void {
	active = supervisor;
}

export function getActivePersistentSupervisor(): PersistentSupervisor | null {
	return active;
}
