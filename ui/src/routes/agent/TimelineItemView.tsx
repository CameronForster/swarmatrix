import {
	AlertTriangle,
	Brain,
	CheckCircle2,
	ChevronRight,
	Info,
	Loader2,
	Mail,
	MessageSquareText,
	Wrench,
	XCircle,
} from "lucide-react";
import { useState } from "react";

import { CodeBlock } from "@/components/ui/code-block";
import { cn } from "@/lib/utils";

import type { TimelineItem } from "./timeline";

function formatTime(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString();
}

export function formatDuration(ms: number | null): string | null {
	if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = Math.round(seconds % 60);
	return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function Time({ at }: { at: string }) {
	return (
		<time className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums" dateTime={at}>
			{formatTime(at)}
		</time>
	);
}

function ToolRow({
	item,
	compact,
}: {
	item: Extract<TimelineItem, { kind: "tool" }>;
	compact: boolean;
}) {
	const [open, setOpen] = useState(false);
	const expandable = item.input !== null || item.output !== null;
	const duration = formatDuration(item.durationMs);
	return (
		<div
			className={cn(
				"rounded-md border border-border bg-card/60",
				item.isError && "border-destructive/60",
			)}
		>
			<button
				type="button"
				className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs outline-none focus-visible:ring-ring/50 focus-visible:ring-[3px] rounded-md disabled:cursor-default"
				onClick={() => setOpen((v) => !v)}
				disabled={!expandable}
				aria-expanded={expandable ? open : undefined}
			>
				{expandable ? (
					<ChevronRight
						aria-hidden="true"
						className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
					/>
				) : (
					<span className="size-3.5 shrink-0" />
				)}
				{item.pending ? (
					<Loader2
						aria-label="running"
						className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none text-primary"
					/>
				) : item.isError ? (
					<XCircle aria-label="failed" className="size-3.5 shrink-0 text-destructive" />
				) : (
					<Wrench aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
				)}
				<span className="font-medium shrink-0">{item.name}</span>
				<span className="font-mono text-muted-foreground truncate min-w-0">{item.summary}</span>
				{duration && <span className="shrink-0 text-muted-foreground">{duration}</span>}
				{!compact && <Time at={item.at} />}
			</button>
			{open && (
				<div className="flex flex-col gap-2 px-3 pb-3">
					{item.input && (
						<div>
							<div className="mb-1 text-[11px] uppercase tracking-wide text-muted-foreground">
								Input
							</div>
							<CodeBlock variant="block">{item.input}</CodeBlock>
						</div>
					)}
					{item.output !== null && (
						<div>
							<div className="mb-1 text-[11px] uppercase tracking-wide text-muted-foreground">
								Output
							</div>
							<CodeBlock variant="block">{item.output || "(no output)"}</CodeBlock>
						</div>
					)}
				</div>
			)}
		</div>
	);
}

export function TimelineItemView({
	item,
	compact = false,
}: {
	item: TimelineItem;
	compact?: boolean;
}) {
	switch (item.kind) {
		case "text":
			return (
				<div className="flex gap-2 rounded-md bg-muted/40 px-3 py-2">
					<MessageSquareText aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
					<p className="text-sm leading-relaxed whitespace-pre-wrap break-words min-w-0 flex-1">
						{item.text}
					</p>
					{!compact && <Time at={item.at} />}
				</div>
			);
		case "thinking":
			return (
				<div className="flex items-start gap-2 px-3 py-1 text-xs text-muted-foreground">
					<Brain aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
					<span className="whitespace-pre-wrap break-words min-w-0 flex-1">
						{item.text || (item.tokens !== null ? `Thought (~${item.tokens} tokens)` : "Thought")}
					</span>
					{!compact && <Time at={item.at} />}
				</div>
			);
		case "tool":
			return <ToolRow item={item} compact={compact} />;
		case "result": {
			const parts = [
				item.isError ? "Turn ended with an error" : "Turn finished",
				formatDuration(item.durationMs),
				item.steps !== null ? `${item.steps} steps` : null,
			].filter(Boolean);
			return (
				<div
					className={cn(
						"rounded-md border px-3 py-2",
						item.isError ? "border-destructive/60" : "border-success/40",
					)}
				>
					<div className="flex items-center gap-2 text-xs font-medium">
						{item.isError ? (
							<AlertTriangle aria-hidden="true" className="size-3.5 text-destructive" />
						) : (
							<CheckCircle2 aria-hidden="true" className="size-3.5 text-success" />
						)}
						<span>{parts.join(" · ")}</span>
						{!compact && <Time at={item.at} />}
					</div>
					{item.text && (
						<p className="mt-1.5 text-sm leading-relaxed whitespace-pre-wrap break-words">
							{item.text}
						</p>
					)}
				</div>
			);
		}
		case "turn":
			return (
				<div className="flex items-center gap-2 py-1 text-[11px] uppercase tracking-wide text-muted-foreground">
					<span className="h-px flex-1 bg-border" />
					<span>{item.label}</span>
					{!compact && <span className="normal-case tracking-normal">{formatTime(item.at)}</span>}
					<span className="h-px flex-1 bg-border" />
				</div>
			);
		case "mail":
			return (
				<div className="flex items-center gap-2 px-3 py-1 text-xs">
					<Mail aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
					<span className="truncate min-w-0">{item.label}</span>
					{!compact && <Time at={item.at} />}
				</div>
			);
		case "error":
			return (
				<div className="rounded-md border border-destructive/60 px-3 py-2 text-xs text-destructive">
					<div className="flex items-center gap-2 font-medium">
						<AlertTriangle aria-hidden="true" className="size-3.5" />
						<span>Error</span>
						{!compact && <Time at={item.at} />}
					</div>
					<p className="mt-1 whitespace-pre-wrap break-all font-mono">{item.text}</p>
				</div>
			);
		case "note":
			return (
				<div className="flex items-center gap-2 px-3 py-1 text-xs text-muted-foreground">
					<Info aria-hidden="true" className="size-3.5 shrink-0" />
					<span className="truncate min-w-0">{item.label}</span>
					{!compact && <Time at={item.at} />}
				</div>
			);
	}
}
