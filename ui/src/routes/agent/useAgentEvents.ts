import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { type Frame, type StoredEvent, useWebSocket, type WsStatus } from "@/lib/ws";

interface EventsEnvelope {
	success: boolean;
	data?: StoredEvent[];
	error?: string;
}

/** The agent's most recent events (oldest first), so a busy agent opens on what it is doing now. */
async function fetchLatestEvents(agentName: string, limit: number): Promise<StoredEvent[]> {
	const params = new URLSearchParams({ agent: agentName, latest: "1", limit: String(limit) });
	const res = await fetch(`/api/events?${params.toString()}`);
	const json = (await res.json()) as EventsEnvelope;
	if (!res.ok || json.success !== true || json.data === undefined) {
		throw new Error(json.error ?? `Failed to fetch events: ${res.status}`);
	}
	return json.data;
}

type BatchedPayload = { batched: true; events: StoredEvent[] };

/** Live frames kept per agent view (older ones fall off; reload shows the latest snapshot). */
const MAX_LIVE_EVENTS = 1500;

function isBatched(payload: StoredEvent | BatchedPayload): payload is BatchedPayload {
	return "batched" in payload && payload.batched === true;
}

function deltaText(event: StoredEvent): string {
	if (!event.data) return "";
	try {
		const parsed = JSON.parse(event.data) as { delta?: unknown };
		if (typeof parsed.delta === "string") return parsed.delta;
	} catch {
		// plain text
	}
	return event.data;
}

export interface AgentEventsResult {
	events: StoredEvent[];
	status: WsStatus;
	isLoading: boolean;
	error: Error | null;
}

/**
 * REST snapshot of the latest `limit` events plus live WebSocket frames for
 * one agent, de-duplicated by id and kept in id order.
 */
export function useAgentEvents(agentName: string | null, limit = 200): AgentEventsResult {
	const query = useQuery({
		queryKey: ["agent-events", agentName, limit],
		queryFn: () => (agentName ? fetchLatestEvents(agentName, limit) : Promise.resolve([])),
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
		enabled: Boolean(agentName),
	});

	const [live, setLive] = useState<StoredEvent[]>([]);
	const batchIdRef = useRef(-1);

	// Reset live events when switching agents.
	useEffect(() => {
		void agentName;
		setLive([]);
		batchIdRef.current = -1;
	}, [agentName]);

	const onMessage = useCallback((frame: Frame) => {
		if (frame.type !== "event") return;
		const { payload } = frame;
		if (isBatched(payload)) {
			const first = payload.events[0];
			if (!first) return;
			const synthetic: StoredEvent = {
				...first,
				id: batchIdRef.current--,
				data: JSON.stringify({ delta: payload.events.map(deltaText).join("") }),
			};
			setLive((prev) => [...prev, synthetic].slice(-MAX_LIVE_EVENTS));
			return;
		}
		setLive((prev) => {
			if (prev.some((e) => e.id === payload.id)) return prev;
			const next = [...prev, payload];
			// A dashboard left open for hours must not grow without bound.
			return next.length > MAX_LIVE_EVENTS ? next.slice(-MAX_LIVE_EVENTS) : next;
		});
	}, []);

	const { status } = useWebSocket<Frame>(
		agentName ? `/ws?agent=${encodeURIComponent(agentName)}` : null,
		{ onMessage },
	);

	// Snapshot first (id order), then live frames in arrival order; frames the
	// snapshot already contains are dropped.
	const events = useMemo(() => {
		const seen = new Set<number>();
		return [...(query.data ?? []), ...live].filter((e) => {
			if (seen.has(e.id)) return false;
			seen.add(e.id);
			return true;
		});
	}, [query.data, live]);

	return {
		events,
		status,
		isLoading: query.isLoading,
		error: query.error instanceof Error ? query.error : null,
	};
}
