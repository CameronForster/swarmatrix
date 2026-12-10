import { AgentError } from "../errors.ts";
import { killWindowsProcessTree, readWindowsProcessInfo } from "../utils/windows-process.ts";
import { clearAttached, readAttached } from "./turn-queue.ts";

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Stop only the interactive process recorded for this exact conversation. */
export async function stopAttachedAgent(
	dir: string,
	name: string,
	deps: {
		readProcess?: typeof readWindowsProcessInfo;
		killTree?: typeof killWindowsProcessTree;
		isAlive?: (pid: number) => boolean;
	} = {},
): Promise<void> {
	const attached = readAttached(dir, name);
	if (!attached) return;
	if (attached.pid === null)
		throw new AgentError(`${name}'s terminal is still opening. Stop will retry.`);
	const info = await (deps.readProcess ?? readWindowsProcessInfo)(attached.pid);
	const isAlive = deps.isAlive ?? isProcessAlive;
	if (info === null) {
		if (isAlive(attached.pid))
			throw new AgentError(`Cannot inspect ${name}'s terminal process. Stop will retry.`);
		clearAttached(dir, name);
		return;
	}
	const escaped = attached.sessionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const resume = new RegExp(`(?:^|\\s)--resume\\s+["']?${escaped}(?:["'](?=\\s|$)|\\s|$)`);
	const started = Date.parse(attached.startedAt);
	const created = info.startedAt?.getTime();
	if (
		!resume.test(info.commandLine) ||
		!/claude/i.test(info.commandLine) ||
		/(^|\s)-p(\s|$)/.test(info.commandLine) ||
		created === undefined ||
		!Number.isFinite(started) ||
		created < started - 5000 ||
		created > started + 60_000
	) {
		throw new AgentError(
			`Cannot verify ${name}'s terminal process. Close that terminal to finish stopping the run.`,
		);
	}
	await (deps.killTree ?? killWindowsProcessTree)(attached.pid);
	if (isAlive(attached.pid))
		throw new AgentError(`${name}'s terminal process is still running. Stop will retry.`);
	clearAttached(dir, name);
}
