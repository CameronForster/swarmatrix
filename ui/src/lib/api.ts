const API_BASE = "/api";

interface ApiEnvelope<T> {
	success: boolean;
	command?: string;
	data?: T;
	error?: string;
	nextCursor?: string | null;
}

async function fetchJson<T>(path: string): Promise<{ data: T; nextCursor: string | null }> {
	const res = await fetch(path);
	const body = (await res.json()) as ApiEnvelope<T>;
	if (!res.ok || body.success !== true || body.data === undefined) {
		throw new Error(body.error ?? `Request failed: ${res.status}`);
	}
	return { data: body.data, nextCursor: body.nextCursor ?? null };
}

export type RunStatus = "active" | "completed" | "failed";
export interface Run {
	id: string;
	title?: string | null;
	endReason?: "finished" | "stopped" | null;
	startedAt: string;
	completedAt: string | null;
	agentCount: number;
	coordinatorSessionId: string | null;
	coordinatorName: string | null;
	status: RunStatus;
}

export type AgentState =
	| "booting"
	| "working"
	| "in_turn"
	| "between_turns"
	| "completed"
	| "stalled"
	| "zombie";
export interface AgentRow {
	displayState?: "queued" | "working" | "waiting" | "blocked" | "done" | "failed" | "stopped";
	turnActive?: boolean;
	pendingFirstTurn?: boolean;
	waitingForCapacity?: boolean;
	attached?: boolean;
	id: string;
	agentName: string;
	capability: string;
	state: AgentState;
	parentAgent: string | null;
	startedAt: string;
	lastActivity: string;
	runId: string | null;
	depth: number;
	taskId: string;
}

export interface RunSettings {
	preset: "research" | "build" | "review";
	maxWorkers: number;
	timeLimitMinutes: number;
}
export interface RunControl extends RunSettings {
	runId: string;
	state: "running" | "paused" | "stopping" | "stopped";
	deadline: number;
	pausedAt: number | null;
	reason: string | null;
}
export interface RunResults {
	run: Run;
	reports: { taskId: string; body: string }[];
	messages: MailMessage[];
	sources: string[];
	touchedFiles: string[];
	checks: { agent: string; command: string; output: string | null; isError: boolean | null }[];
	evidenceLimited: boolean;
	usage: {
		recordedCostUsd: number | null;
		inputTokens: number;
		outputTokens: number;
		partial: boolean;
	};
}
export async function fetchRunControl(id: string): Promise<{ control: RunControl | null }> {
	return (
		await fetchJson<{ control: RunControl | null }>(`/api/runs/${encodeURIComponent(id)}/control`)
	).data;
}
export function postRunControl(
	id: string,
	action: "pause" | "resume" | "stop",
): Promise<{ control: RunControl }> {
	return postJson(`/api/runs/${encodeURIComponent(id)}/control`, { action });
}
export async function fetchRunResults(id: string): Promise<RunResults> {
	return (await fetchJson<RunResults>(`/api/runs/${encodeURIComponent(id)}/results`)).data;
}

export interface TimelineEvent {
	id: number;
	agentName: string;
	createdAt: string;
	eventType: string;
	toolName: string | null;
	payload: unknown;
}

export type MailSemanticType = "status" | "question" | "result" | "error";

export type MailProtocolType =
	| "worker_done"
	| "merge_ready"
	| "merged"
	| "merge_failed"
	| "escalation"
	| "health_check"
	| "dispatch"
	| "assign"
	| "decision_gate";

export type MailMessageType = MailSemanticType | MailProtocolType;

export interface MailMessage {
	id: string;
	from: string;
	to: string;
	subject: string;
	body: string;
	priority: "low" | "normal" | "high" | "urgent";
	type: MailMessageType;
	threadId: string | null;
	payload: string | null;
	read: boolean;
	createdAt: string;
}

export async function fetchRuns(limit = 50): Promise<Run[]> {
	const { data } = await fetchJson<Run[]>(`${API_BASE}/runs?limit=${limit}`);
	return data;
}

export async function fetchRun(id: string): Promise<Run & { agents: AgentRow[] }> {
	const { data } = await fetchJson<Run & { agents: AgentRow[] }>(
		`${API_BASE}/runs/${encodeURIComponent(id)}`,
	);
	return data;
}

export async function fetchAgents(opts?: { runId?: string; limit?: number }): Promise<AgentRow[]> {
	const params = new URLSearchParams();
	if (opts?.runId) params.set("run", opts.runId);
	if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
	const query = params.size > 0 ? `?${params.toString()}` : "";
	const { data } = await fetchJson<AgentRow[]>(`${API_BASE}/agents${query}`);
	return data;
}

export async function fetchAgent(name: string): Promise<AgentRow> {
	const { data } = await fetchJson<AgentRow>(`${API_BASE}/agents/${encodeURIComponent(name)}`);
	return data;
}

export async function fetchEvents(opts?: {
	runId?: string;
	agent?: string;
	since?: string;
	limit?: number;
}): Promise<{ data: TimelineEvent[]; nextCursor: string | null }> {
	const params = new URLSearchParams();
	if (opts?.runId) params.set("run", opts.runId);
	if (opts?.agent) params.set("agent", opts.agent);
	if (opts?.since) params.set("since", opts.since);
	if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
	const query = params.size > 0 ? `?${params.toString()}` : "";
	return fetchJson<TimelineEvent[]>(`${API_BASE}/events${query}`);
}

export async function fetchMail(filters?: {
	unread?: boolean;
	from?: string;
	to?: string;
}): Promise<MailMessage[]> {
	const params = new URLSearchParams();
	if (filters?.unread) params.set("unread", "true");
	if (filters?.from) params.set("from", filters.from);
	if (filters?.to) params.set("to", filters.to);
	const qs = params.toString();
	const { data } = await fetchJson<MailMessage[]>(`${API_BASE}/mail${qs ? `?${qs}` : ""}`);
	return data;
}

export async function fetchMessage(
	id: string,
): Promise<{ message: MailMessage; thread: MailMessage[] }> {
	const { data } = await fetchJson<{ message: MailMessage; thread: MailMessage[] }>(
		`${API_BASE}/mail/${encodeURIComponent(id)}`,
	);
	return data;
}

export async function markRead(id: string): Promise<void> {
	const res = await fetch(`${API_BASE}/mail/${encodeURIComponent(id)}/read`, { method: "POST" });
	const json = (await res.json()) as ApiEnvelope<unknown>;
	if (!res.ok || json.success !== true) {
		throw new Error(json.error ?? "mark read failed");
	}
}

export async function fetchMailAgents(): Promise<string[]> {
	const { data } = await fetchJson<Array<{ agentName: string }>>(`${API_BASE}/agents`);
	const names = data.map((a) => a.agentName);
	return [...new Set(names)].sort();
}

export interface SendMailInput {
	to: string;
	from?: string;
	subject: string;
	body: string;
	type?: string;
	priority?: string;
	payload?: string;
}

export async function sendMail(
	input: SendMailInput,
): Promise<{ messageId?: string; messageIds?: string[] }> {
	const res = await fetch(`${API_BASE}/mail`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	});
	const json = (await res.json()) as ApiEnvelope<{ messageId?: string; messageIds?: string[] }>;
	if (!res.ok || json.success !== true || json.data === undefined) {
		throw new Error(json.error ?? "send mail failed");
	}
	return json.data;
}

export interface ReplyMailInput {
	from?: string;
	body: string;
	type?: string;
	priority?: string;
}

export async function replyMail(id: string, input: ReplyMailInput): Promise<{ messageId: string }> {
	const res = await fetch(`${API_BASE}/mail/${encodeURIComponent(id)}/reply`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	});
	const json = (await res.json()) as ApiEnvelope<{ messageId: string }>;
	if (!res.ok || json.success !== true || json.data === undefined) {
		throw new Error(json.error ?? "reply mail failed");
	}
	return json.data;
}

export async function deleteMail(id: string): Promise<void> {
	const res = await fetch(`${API_BASE}/mail/${encodeURIComponent(id)}`, { method: "DELETE" });
	const json = (await res.json()) as ApiEnvelope<unknown>;
	if (!res.ok || json.success !== true) {
		throw new Error(json.error ?? "delete mail failed");
	}
}

// ── Agent detail + operator controls (Windows audit 2026-12-06) ────────────

export interface AgentDetailRow extends AgentRow {
	worktreePath: string;
	branchName: string;
	claudeSessionId?: string | null;
	/** A spawn-per-turn turn is running right now. */
	turnActive: boolean;
	/** An operator terminal is open on the agent; its mail is held. */
	attached: boolean;
	/** `ov sling` queued the first turn and the server has not run it yet. */
	pendingFirstTurn: boolean;
}

export type MessageDelivery = "chat" | "queued" | "next-turn" | "held";

async function postJson<T>(path: string, body?: unknown): Promise<T> {
	const init: RequestInit = { method: "POST" };
	if (body !== undefined) {
		init.headers = { "Content-Type": "application/json" };
		init.body = JSON.stringify(body);
	}
	const res = await fetch(path, init);
	const json = (await res.json()) as ApiEnvelope<T>;
	if (!res.ok || json.success !== true || json.data === undefined) {
		throw new Error(json.error ?? `Request failed: ${res.status}`);
	}
	return json.data;
}

export async function fetchAgentDetail(name: string): Promise<AgentDetailRow> {
	const { data } = await fetchJson<AgentDetailRow>(
		`${API_BASE}/agents/${encodeURIComponent(name)}`,
	);
	return data;
}

export function postAgentMessage(
	name: string,
	body: string,
	subject?: string,
): Promise<{ messageId: string; delivery: MessageDelivery }> {
	return postJson(`${API_BASE}/agents/${encodeURIComponent(name)}/message`, {
		body,
		...(subject ? { subject } : {}),
	});
}

export function postAgentStop(name: string): Promise<{ stopped: true }> {
	return postJson(`${API_BASE}/agents/${encodeURIComponent(name)}/stop`);
}

export function postAgentTerminal(
	name: string,
): Promise<{ scriptPath: string; sessionId: string }> {
	return postJson(`${API_BASE}/agents/${encodeURIComponent(name)}/terminal`);
}
