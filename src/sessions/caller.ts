/**
 * "Who is calling" helper: resolves the calling agent from OVERSTORY_AGENT_NAME
 * and looks up its session and run. Only reads; never creates sessions.db.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "../types.ts";
import { createSessionStore } from "./store.ts";

export interface CallerContext {
	name: string;
	session: AgentSession | null;
	isCoordinator: boolean;
}

function lookupSession(overstoryDir: string, name: string): AgentSession | null {
	const dbPath = join(overstoryDir, "sessions.db");
	if (!existsSync(dbPath)) return null;
	const store = createSessionStore(dbPath);
	try {
		return store.getByName(name);
	} finally {
		store.close();
	}
}

/** Resolve the calling agent, or null when OVERSTORY_AGENT_NAME is unset or blank. */
export function resolveCaller(
	overstoryDir: string,
	env: Record<string, string | undefined> = process.env,
): CallerContext | null {
	const name = env.OVERSTORY_AGENT_NAME?.trim();
	if (!name) return null;
	const session = lookupSession(overstoryDir, name);
	return { name, session, isCoordinator: session?.capability === "coordinator" };
}

/** The caller's own run ID, else the trimmed contents of current-run.txt, else null. */
export async function resolveCallerRunId(
	overstoryDir: string,
	env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
	const caller = resolveCaller(overstoryDir, env);
	if (caller?.session?.runId) return caller.session.runId;
	const file = Bun.file(join(overstoryDir, "current-run.txt"));
	if (!(await file.exists())) return null;
	const text = (await file.text()).trim();
	return text.length > 0 ? text : null;
}
