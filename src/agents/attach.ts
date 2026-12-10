/**
 * "Open in terminal": hand an agent's conversation to the operator.
 *
 * On Linux/macOS the escape hatch for live steering is `tmux attach`. Native
 * Windows has no tmux, so the dashboard instead opens a console window running
 * an interactive `claude --resume <session-id>` in the agent's worktree, with
 * the same agent environment (so its guard hooks still apply). The operator
 * can watch the full conversation, type to the agent and give it new
 * instructions. While the window is open `ov serve` holds the agent's mail and
 * queued turns (see turn-queue.ts); when it closes, the next spawn-per-turn
 * turn resumes the same session and sees everything the operator did.
 */

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentError } from "../errors.ts";
import { isWorkerQueued } from "../runs/capacity.ts";
import type { AgentRuntime } from "../runtimes/types.ts";
import type { AgentSession, ResolvedModel } from "../types.ts";
import { IS_WINDOWS, resolveCommand } from "../utils/platform.ts";
import { readWindowsProcesses } from "../utils/windows-process.ts";
import { isPersistentCapability } from "./capabilities.ts";
import { clearAttached, isAgentAttached, writeAttached } from "./turn-queue.ts";

export interface AttachContext {
	overstoryDir: string;
	projectRoot: string;
	runtime: AgentRuntime;
	resolvedModel: ResolvedModel;
	/** Defaults to the real platform. */
	isWindows?: boolean;
	/**
	 * Open a console window running `scriptPath` with `env` added to its
	 * environment (the agent's variables are passed this way, never written to
	 * the script, because provider env can hold credentials).
	 */
	launch?: (scriptPath: string, title: string, env: Record<string, string>) => Promise<void>;
	/** PID of the interactive claude resuming `sessionId`, or null. */
	findInteractivePid?: (sessionId: string) => Promise<number | null>;
	isAlive?: (pid: number) => boolean;
	/** The claude command as argv (an executable, or a runtime plus a script). */
	claudeCommand?: () => string[];
	/** Wait after claiming the agent before confirming no turn started (ms). Default 2500. */
	settleMs?: number;
	sleep?: (ms: number) => Promise<void>;
}

export interface AttachResult {
	scriptPath: string;
	sessionId: string;
}

/** Names and ids that go into the script unquoted must be plain tokens. */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const SAFE_SESSION_ID = /^[A-Za-z0-9-]+$/;
/** Characters that cannot be carried safely inside a double-quoted batch argument. */
const UNSAFE_QUOTED = /["\r\n]/;

/** A value for inside "double quotes" in a .cmd file (`&`, `|`, `^` are literal there). */
function quoted(value: string): string {
	if (UNSAFE_QUOTED.test(value)) {
		throw new AgentError(`Cannot open a terminal for a value containing quotes: ${value}`);
	}
	return `"${value.replace(/%/g, "%%")}"`;
}

/** The .cmd launcher: worktree, banner, then `claude --resume`. No env, no secrets. */
export function buildAttachScript(opts: {
	agentName: string;
	sessionId: string;
	worktreePath: string;
	claudeCommand: string[];
	model?: string;
}): string {
	if (!SAFE_NAME.test(opts.agentName)) {
		throw new AgentError(`Cannot open a terminal for agent name ${JSON.stringify(opts.agentName)}`);
	}
	if (!SAFE_SESSION_ID.test(opts.sessionId)) {
		throw new AgentError(`Unexpected session id ${JSON.stringify(opts.sessionId)}`);
	}
	if (opts.claudeCommand.length === 0) throw new AgentError("Claude Code CLI not found");
	const claude = opts.claudeCommand.map(quoted).join(" ");
	const model = opts.model ? ` --model ${quoted(opts.model)}` : "";
	return [
		"@echo off",
		`title ov ${opts.agentName}`,
		`cd /d ${quoted(opts.worktreePath)} || (echo  The worktree for ${opts.agentName} no longer exists. & exit /b 1)`,
		"echo.",
		`echo  Overstory: you are now driving agent ${opts.agentName}.`,
		"echo  This is its own conversation, resumed. Talk to it as you would in Claude Code.",
		"echo  Its mail is held while this window is open. Type /exit or close the window to hand it back.",
		"echo.",
		`${claude} --resume ${opts.sessionId} --permission-mode bypassPermissions${model}`,
		"",
	].join("\r\n");
}

function readTurnPid(overstoryDir: string, agentName: string): number | null {
	try {
		const value = Number.parseInt(
			readFileSync(join(overstoryDir, "agents", agentName, "turn.pid"), "utf8").trim(),
			10,
		);
		return Number.isSafeInteger(value) && value > 0 ? value : null;
	} catch {
		return null;
	}
}

function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * The cmd.exe argument that opens a new console running `scriptPath`.
 *
 * `start` opens the console (a Windows Terminal window when that is the
 * default terminal). The doubled quotes around the script path matter: for
 * `cmd /k "<path>"` cmd strips the outer quotes and would then split a path
 * containing `&` (an `R&D` folder) into separate commands; `""<path>""` keeps
 * it intact. The title is a validated agent name.
 */
export function buildStartCommand(scriptPath: string, title: string): string {
	if (UNSAFE_QUOTED.test(scriptPath) || !/^[A-Za-z0-9 ._-]+$/.test(title)) {
		throw new AgentError("Cannot build a terminal command for this path or title");
	}
	return `start "${title}" cmd.exe /k ""${scriptPath}""`;
}

async function defaultLaunch(
	scriptPath: string,
	title: string,
	env: Record<string, string>,
): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const child = spawn("cmd.exe", ["/d", "/c", buildStartCommand(scriptPath, title)], {
			detached: true,
			stdio: "ignore",
			windowsVerbatimArguments: true,
			// The new console inherits this environment: agent identity for the
			// guard hooks plus the runtime's provider settings.
			env: { ...process.env, ...env },
		});
		child.on("error", reject);
		child.on("spawn", () => {
			child.unref();
			resolve();
		});
	});
}

async function defaultFindInteractivePid(sessionId: string): Promise<number | null> {
	const rows = await readWindowsProcesses();
	const match = rows.find(
		(row) =>
			row.command.includes(`--resume ${sessionId}`) &&
			/claude/i.test(row.command) &&
			!/(^|\s)-p(\s|$)/.test(row.command),
	);
	return match?.pid ?? null;
}

/**
 * Open an interactive terminal on a spawn-per-turn agent's session. Throws
 * AgentError with an operator-facing message when that is not possible.
 */
export async function openAgentTerminal(
	session: AgentSession,
	ctx: AttachContext,
): Promise<AttachResult> {
	const name = session.agentName;
	if (isWorkerQueued(ctx.overstoryDir, session.id))
		throw new AgentError("This worker is queued for capacity and will start automatically.", {
			agentName: name,
		});
	const isAlive = ctx.isAlive ?? defaultIsAlive;
	if (!(ctx.isWindows ?? IS_WINDOWS)) {
		throw new AgentError("Open in terminal is for native Windows; elsewhere use tmux attach.", {
			agentName: name,
		});
	}
	if (isPersistentCapability(session.capability)) {
		throw new AgentError(
			`${name} is driven by the dashboard chat while it runs; talk to it there.`,
			{ agentName: name },
		);
	}
	const sessionId = session.claudeSessionId ?? null;
	if (!sessionId) {
		throw new AgentError(
			`${name} has not finished starting yet (no conversation to open). Try again in a moment.`,
			{ agentName: name },
		);
	}
	if (isAgentAttached(ctx.overstoryDir, name, { isAlive })) {
		throw new AgentError(`${name} is already open in a terminal.`, { agentName: name });
	}
	const turnBusy = (): boolean => {
		const pid = readTurnPid(ctx.overstoryDir, name);
		return pid !== null && isAlive(pid);
	};
	if (turnBusy()) {
		throw new AgentError(
			`${name} is in the middle of a turn. Open it when the turn ends (its timeline shows a "turn finished" row).`,
			{ agentName: name },
		);
	}

	// Build (and validate) the launcher before claiming anything.
	const script = buildAttachScript({
		agentName: name,
		sessionId,
		worktreePath: session.worktreePath,
		claudeCommand: ctx.claudeCommand ? ctx.claudeCommand() : resolveCommand(["claude"]),
		...(ctx.resolvedModel.isExplicitOverride ? { model: ctx.resolvedModel.model } : {}),
	});
	const env: Record<string, string> = {
		...ctx.runtime.buildEnv(ctx.resolvedModel),
		OVERSTORY_AGENT_NAME: name,
		OVERSTORY_WORKTREE_PATH: session.worktreePath,
		OVERSTORY_TASK_ID: session.taskId,
		OVERSTORY_PROJECT_ROOT: ctx.projectRoot,
	};

	// Claim the agent so the dispatcher holds new turns, then make sure no
	// turn slipped in between the check above and the claim.
	const startedAt = new Date().toISOString();
	writeAttached(ctx.overstoryDir, name, { pid: null, sessionId, startedAt });
	await (ctx.sleep ?? Bun.sleep)(ctx.settleMs ?? 2_500);
	if (turnBusy()) {
		clearAttached(ctx.overstoryDir, name);
		throw new AgentError(`${name} just started a turn. Open it when the turn ends.`, {
			agentName: name,
		});
	}

	const dir = join(ctx.overstoryDir, "agents", name);
	mkdirSync(dir, { recursive: true });
	const scriptPath = join(dir, "attach.cmd");
	writeFileSync(scriptPath, script);

	try {
		await (ctx.launch ?? defaultLaunch)(scriptPath, `ov ${name}`, env);
	} catch (err) {
		clearAttached(ctx.overstoryDir, name);
		throw new AgentError(
			`Could not open a terminal: ${err instanceof Error ? err.message : String(err)}`,
			{
				agentName: name,
			},
		);
	}

	// Find the interactive process in the background so the hold follows the
	// window's lifetime; until found, the hold lasts a grace period.
	const find = ctx.findInteractivePid ?? defaultFindInteractivePid;
	void (async () => {
		for (let i = 0; i < 40; i++) {
			await Bun.sleep(500);
			try {
				const pid = await find(sessionId);
				if (pid !== null) {
					writeAttached(ctx.overstoryDir, name, { pid, sessionId, startedAt });
					return;
				}
			} catch {
				// process listing failed; retry
			}
		}
	})();

	return { scriptPath, sessionId };
}
