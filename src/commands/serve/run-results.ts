import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { MailStore } from "../../mail/store.ts";
import { createMetricsStore } from "../../metrics/store.ts";
import type { AgentSession, EventStore, Run } from "../../types.ts";

export async function readRunReport(dir: string, taskId: string): Promise<string | null> {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(taskId)) return null;
	try {
		const base = await realpath(join(dir, "specs"));
		const file = await realpath(join(base, `${taskId}.md`));
		const rel = relative(base, file);
		if (rel.startsWith("..") || isAbsolute(rel)) return null;
		const info = await stat(file);
		if (!info.isFile() || info.size > 1_000_000) return null;
		return await readFile(file, "utf8");
	} catch {
		return null;
	}
}

export async function collectRunResults(
	projectRoot: string,
	run: Run,
	agents: AgentSession[],
	mail: MailStore,
	events: EventStore,
) {
	const dir = join(projectRoot, ".overstory");
	const names = new Set(agents.map((a) => a.agentName));
	const start = Date.parse(run.startedAt);
	const end = run.completedAt ? Date.parse(run.completedAt) : Number.POSITIVE_INFINITY;
	const messages = mail
		.getAll()
		.filter(
			(m) =>
				names.has(m.from) &&
				Date.parse(m.createdAt) >= start &&
				Date.parse(m.createdAt) <= end &&
				(m.to === "operator" ||
					[
						"worker_done",
						"result",
						"error",
						"question",
						"escalation",
						"merge_ready",
						"merged",
						"merge_failed",
					].includes(m.type)),
		);
	const reports: { taskId: string; body: string }[] = [];
	for (const taskId of new Set(agents.map((a) => a.taskId).filter(Boolean))) {
		const body = await readRunReport(dir, taskId);
		if (body !== null) reports.push({ taskId, body });
	}
	const sourceUrls = new Set<string>();
	for (const body of [...reports.map((r) => r.body), ...messages.map((m) => m.body)]) {
		for (const match of body.matchAll(/https?:\/\/[^\s<>")\]]+/g)) {
			try {
				sourceUrls.add(new URL(match[0].replace(/[.,;]+$/, "")).href);
			} catch {
				/* malformed source */
			}
		}
	}
	let recordedCostUsd: number | null = null;
	let inputTokens = 0;
	let outputTokens = 0;
	if (existsSync(join(dir, "metrics.db"))) {
		const metrics = createMetricsStore(join(dir, "metrics.db"));
		try {
			for (const entry of metrics.getSessionsByRun(run.id)) {
				inputTokens += entry.inputTokens ?? 0;
				outputTokens += entry.outputTokens ?? 0;
				if (entry.estimatedCostUsd !== null)
					recordedCostUsd = (recordedCostUsd ?? 0) + entry.estimatedCostUsd;
			}
		} finally {
			metrics.close();
		}
	}
	// Tool evidence is returned verbatim. A successful shell command is not
	// labelled a passing test unless its output actually says so.
	const evidence = events.getByRun(run.id, { limit: 5000 });
	const changes = new Set<string>();
	const checks: {
		agent: string;
		command: string;
		output: string | null;
		isError: boolean | null;
	}[] = [];
	const calls = new Map<string, (typeof checks)[number]>();
	for (const event of [...evidence].sort((a, b) => a.id - b.id)) {
		let data: Record<string, unknown>;
		try {
			data = JSON.parse(event.data ?? "{}") as Record<string, unknown>;
		} catch {
			continue;
		}
		const input = data.input as Record<string, unknown> | undefined;
		if (data.type === "tool_use" && input) {
			if (
				["Write", "Edit", "MultiEdit"].includes(String(data.name)) &&
				typeof input.file_path === "string"
			)
				changes.add(input.file_path);
			if (
				typeof input.command === "string" &&
				/\b(test|pytest|unittest|typecheck|lint|check)\b/i.test(input.command)
			) {
				const check = {
					agent: event.agentName,
					command: input.command,
					output: null as string | null,
					isError: null as boolean | null,
				};
				checks.push(check);
				calls.set(`${event.agentName}:${String(data.callId)}`, check);
			}
		} else if (data.type === "tool_result") {
			const check = calls.get(`${event.agentName}:${String(data.toolUseId)}`);
			if (check) {
				check.output =
					typeof data.output === "string"
						? data.output
						: typeof data.content === "string"
							? data.content
							: JSON.stringify(data.content ?? null);
				check.isError = data.isError === true;
			}
		}
	}
	return {
		run,
		reports,
		messages,
		sources: [...sourceUrls],
		touchedFiles: [...changes],
		checks,
		evidenceLimited: evidence.length === 5000,
		usage: { recordedCostUsd, inputTokens, outputTokens, partial: true },
	};
}
