/**
 * Operator actions on individual agents for the dashboard (agent page, Live grid).
 *
 * Same two-layer pattern as coordinator-actions/mail-actions: thin functions
 * here, HTTP plumbing in rest.ts. Refusals the operator can act on surface as
 * ConflictError (HTTP 409) with a readable message.
 */

import { join } from "node:path";
import { openAgentTerminal } from "../../agents/attach.ts";
import { isPersistentCapability } from "../../agents/capabilities.ts";
import { createManifestLoader, resolveModel } from "../../agents/manifest.ts";
import { markPersistentStopRequested } from "../../agents/persistent-supervisor.ts";
import { stopAttachedAgent } from "../../agents/stop-attached.ts";
import {
	clearAttached,
	clearPendingTurn,
	isAgentAttached,
	readPendingTurn,
} from "../../agents/turn-queue.ts";
import { loadConfig } from "../../config.ts";
import { AgentError } from "../../errors.ts";
import { createMailClient } from "../../mail/client.ts";
import { createMailStore } from "../../mail/store.ts";
import { isWorkerQueued } from "../../runs/capacity.ts";
import { getRuntime } from "../../runtimes/registry.ts";
import type { AgentRuntime } from "../../runtimes/types.ts";
import { openSessionStore } from "../../sessions/compat.ts";
import type { AgentSession, ResolvedModel } from "../../types.ts";
import { stopCommand } from "../stop.ts";
import {
	ConflictError,
	type CoordinatorActionDeps,
	sendToCoordinator,
	stopCoordinator,
} from "./coordinator-actions.ts";

export interface AgentActionDeps {
	_stopAttached?: typeof stopAttachedAgent;
	projectRoot: string;
	/** Test injection. */
	_openTerminal?: typeof openAgentTerminal;
	_stopWorker?: (agentName: string) => Promise<void>;
	_sendToCoordinator?: typeof sendToCoordinator;
	_stopCoordinator?: typeof stopCoordinator;
	_resolveRuntime?: (
		capability: string,
	) => Promise<{ runtime: AgentRuntime; resolvedModel: ResolvedModel }>;
	_isAlive?: (pid: number) => boolean;
}

export interface AgentLiveState {
	/** A spawn-per-turn turn is running right now. */
	turnActive: boolean;
	/** An operator terminal is open on the agent; its mail is held. */
	attached: boolean;
	/** `ov sling` queued the first turn and the server has not run it yet. */
	pendingFirstTurn: boolean;
	/** Prepared work waiting for an admitted worker slot. */
	waitingForCapacity?: boolean;
}

export type MessageDelivery = "chat" | "queued" | "next-turn" | "held";

function overstoryDirOf(deps: AgentActionDeps): string {
	return join(deps.projectRoot, ".overstory");
}

function defaultIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function loadSession(deps: AgentActionDeps, agentName: string): AgentSession {
	const { store } = openSessionStore(overstoryDirOf(deps));
	try {
		const session = store.getByName(agentName);
		if (session === null) throw new AgentError(`Agent not found: ${agentName}`, { agentName });
		return session;
	} finally {
		store.close();
	}
}

async function readTurnPid(overstoryDir: string, agentName: string): Promise<number | null> {
	const file = Bun.file(join(overstoryDir, "agents", agentName, "turn.pid"));
	if (!(await file.exists())) return null;
	const value = Number.parseInt((await file.text()).trim(), 10);
	return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export async function getAgentLiveState(
	deps: AgentActionDeps,
	agentName: string,
	knownSession?: AgentSession,
): Promise<AgentLiveState> {
	const dir = overstoryDirOf(deps);
	const isAlive = deps._isAlive ?? defaultIsAlive;
	const turnPid = await readTurnPid(dir, agentName);
	const session = knownSession ?? loadSession(deps, agentName);
	return {
		turnActive: turnPid !== null && isAlive(turnPid),
		attached: isAgentAttached(dir, agentName, { isAlive }),
		pendingFirstTurn: readPendingTurn(dir, agentName) !== null,
		waitingForCapacity:
			session.state !== "completed" &&
			session.state !== "zombie" &&
			isWorkerQueued(dir, session.id),
	};
}

/** Send the operator's message to an agent. Workers get it on their next turn. */
export async function messageAgent(
	deps: AgentActionDeps,
	agentName: string,
	body: string,
	subject?: string,
): Promise<{ messageId: string; delivery: MessageDelivery }> {
	const session = loadSession(deps, agentName);
	const title = subject?.trim() || "Message from the operator";
	// The coordinator's chat path (other long-lived agents read their own
	// inbox through the persistent mail loop, like any mail below).
	if (agentName === "coordinator" && isPersistentCapability(session.capability)) {
		const coordinatorDeps: CoordinatorActionDeps = { projectRoot: deps.projectRoot };
		const send = deps._sendToCoordinator ?? sendToCoordinator;
		const result = await send(coordinatorDeps, body, { subject: title, from: "operator" });
		return { messageId: result.messageId, delivery: result.queued ? "queued" : "chat" };
	}
	if (session.state === "completed" || session.state === "zombie") {
		throw new ConflictError(
			`${agentName} has ${session.state === "completed" ? "finished" : "stopped"}, so nothing would read the message. Message its parent${session.parentAgent ? ` (${session.parentAgent})` : ""} or sling a new agent.`,
		);
	}
	const live = await getAgentLiveState(deps, agentName, session);
	const mail = createMailStore(join(overstoryDirOf(deps), "mail.db"));
	let messageId: string;
	try {
		messageId = createMailClient(mail).send({
			from: "operator",
			to: agentName,
			subject: title,
			body,
			type: "status",
			priority: "high",
		});
	} finally {
		mail.close();
	}
	return { messageId, delivery: live.attached ? "held" : "next-turn" };
}

/** Stop an agent (workers via `ov stop`, the coordinator via its own stop path). */
export async function stopAgentAction(
	deps: AgentActionDeps,
	agentName: string,
): Promise<{ stopped: true }> {
	const session = loadSession(deps, agentName);
	const stateDir = overstoryDirOf(deps);
	if (isAgentAttached(stateDir, agentName, { isAlive: deps._isAlive ?? defaultIsAlive })) {
		await (deps._stopAttached ?? stopAttachedAgent)(stateDir, agentName);
	}
	if (session.state === "completed") {
		clearPendingTurn(stateDir, agentName);
		return { stopped: true };
	}
	if (isPersistentCapability(session.capability) && agentName === "coordinator") {
		await (deps._stopCoordinator ?? stopCoordinator)({ projectRoot: deps.projectRoot });
		return { stopped: true };
	}
	// Orchestrator/monitor: tell the supervisor this stop is deliberate, or it
	// would resume the agent as soon as its process exits.
	if (isPersistentCapability(session.capability) && session.tmuxSession === "") {
		markPersistentStopRequested(overstoryDirOf(deps), agentName);
	}
	const stopWorker =
		deps._stopWorker ?? ((name: string) => stopCommand(name, { json: false, force: false }));
	try {
		await stopWorker(agentName);
	} catch (err) {
		if (err instanceof AgentError) throw new ConflictError(err.message);
		throw err;
	}
	const dir = overstoryDirOf(deps);
	clearPendingTurn(dir, agentName);
	clearAttached(dir, agentName);
	return { stopped: true };
}

async function defaultResolveRuntime(
	projectRoot: string,
	capability: string,
): Promise<{ runtime: AgentRuntime; resolvedModel: ResolvedModel }> {
	const config = await loadConfig(projectRoot);
	const manifest = await createManifestLoader(
		join(config.project.root, config.agents.manifestPath),
		join(config.project.root, config.agents.baseDir),
	).load();
	return {
		runtime: getRuntime(undefined, config, capability),
		resolvedModel: resolveModel(config, manifest, capability, "opus"),
	};
}

/** Open the agent's conversation in a terminal window on this machine. */
export async function openTerminalAction(
	deps: AgentActionDeps,
	agentName: string,
): Promise<{ scriptPath: string; sessionId: string }> {
	const session = loadSession(deps, agentName);
	if (isWorkerQueued(overstoryDirOf(deps), session.id))
		throw new ConflictError(
			"This worker is waiting for capacity. It will start automatically; a terminal can be opened after it starts.",
		);
	const { runtime, resolvedModel } = await (
		deps._resolveRuntime ?? ((c: string) => defaultResolveRuntime(deps.projectRoot, c))
	)(session.capability);
	try {
		return await (deps._openTerminal ?? openAgentTerminal)(session, {
			overstoryDir: overstoryDirOf(deps),
			projectRoot: deps.projectRoot,
			runtime,
			resolvedModel,
		});
	} catch (err) {
		if (err instanceof AgentError) throw new ConflictError(err.message);
		throw err;
	}
}
