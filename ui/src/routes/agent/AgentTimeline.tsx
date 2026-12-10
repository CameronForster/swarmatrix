import { Activity } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";

import { EmptyState } from "@/components/ui/empty-state";
import { LoadingCard } from "@/components/ui/loading-card";
import { useAutoScroll } from "@/lib/use-auto-scroll";
import { useScrollFade } from "@/lib/use-scroll-fade";
import { cn } from "@/lib/utils";
import { TimelineItemView } from "./TimelineItemView";
import { buildTimeline, type TimelineItem } from "./timeline";
import { useAgentEvents } from "./useAgentEvents";

interface AgentTimelineProps {
	agentName: string;
	/** Events to load initially (latest N). */
	limit?: number;
	/** Show at most this many items (Live grid panels). */
	maxItems?: number;
	compact?: boolean;
	className?: string;
	/** Receives the built items, e.g. for a panel header summary. */
	onItems?: (items: TimelineItem[]) => void;
}

/** Live, readable timeline for one agent: snapshot + WebSocket, auto-scrolling. */
export function AgentTimeline({
	agentName,
	limit = 200,
	maxItems,
	compact = false,
	className,
	onItems,
}: AgentTimelineProps) {
	const { events, isLoading, error } = useAgentEvents(agentName, limit);
	const items = useMemo(() => {
		const built = buildTimeline(events);
		return maxItems !== undefined ? built.slice(-maxItems) : built;
	}, [events, maxItems]);
	useEffect(() => {
		onItems?.(items);
	}, [items, onItems]);

	const viewportRef = useRef<HTMLDivElement>(null);
	useAutoScroll(viewportRef, { dependency: items.length });
	useScrollFade(viewportRef);

	return (
		<div ref={viewportRef} className={cn("min-h-0 overflow-auto", className)}>
			<div
				className={cn(
					"flex flex-col",
					compact ? "gap-1.5 p-2" : "gap-2 px-6 py-5 max-w-5xl mx-auto",
				)}
			>
				{isLoading && <LoadingCard label="Loading activity" />}
				{error && <p className="text-sm text-destructive">{error.message}</p>}
				{!isLoading && !error && items.length === 0 && (
					<EmptyState
						icon={Activity}
						title={`No activity from ${agentName} yet`}
						description="Events appear here as soon as the agent starts working."
					/>
				)}
				{items.map((item) => (
					<TimelineItemView key={`${item.kind}-${item.id}`} item={item} compact={compact} />
				))}
			</div>
		</div>
	);
}
