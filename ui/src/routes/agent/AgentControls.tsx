import { useQueryClient } from "@tanstack/react-query";
import { Send, Square, SquareTerminal } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	type AgentDetailRow,
	type MessageDelivery,
	postAgentMessage,
	postAgentStop,
	postAgentTerminal,
} from "@/lib/api";
import { IS_WINDOWS } from "@/lib/platform";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

const DELIVERY_NOTE: Record<MessageDelivery, string> = {
	chat: "Delivered to the coordinator.",
	queued: "The coordinator is reconnecting; the message is in its inbox.",
	"next-turn":
		"Queued in its inbox. The agent reads it on its next turn (right away if it is idle).",
	held: "A terminal is open on this agent, so the message waits until it is closed.",
};

const FINISHED = new Set(["completed", "zombie"]);

interface AgentControlsProps {
	agent: Pick<AgentDetailRow, "agentName" | "capability" | "state" | "waitingForCapacity">;
	compact?: boolean;
	className?: string;
}

/** Message box, "open in terminal" and stop for one agent. */
export function AgentControls({ agent, compact = false, className }: AgentControlsProps) {
	const queryClient = useQueryClient();
	const [text, setText] = useState("");
	const [busy, setBusy] = useState<"send" | "stop" | "terminal" | null>(null);
	const [confirmStop, setConfirmStop] = useState(false);
	const finished = FINISHED.has(agent.state);
	const isCoordinator = agent.capability === "coordinator";

	useEffect(() => {
		if (!confirmStop) return;
		const id = setTimeout(() => setConfirmStop(false), 4000);
		return () => clearTimeout(id);
	}, [confirmStop]);

	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: ["agent", agent.agentName] });
		void queryClient.invalidateQueries({ queryKey: ["agents"] });
	};

	const send = async (e?: FormEvent) => {
		e?.preventDefault();
		const body = text.trim();
		if (!body || busy) return;
		setBusy("send");
		try {
			const result = await postAgentMessage(agent.agentName, body);
			setText("");
			toast.success(`Sent to ${agent.agentName}`, { description: DELIVERY_NOTE[result.delivery] });
			refresh();
		} catch (err) {
			toast.error("Message not sent", {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setBusy(null);
		}
	};

	const stop = async () => {
		if (!confirmStop) {
			setConfirmStop(true);
			return;
		}
		setConfirmStop(false);
		setBusy("stop");
		try {
			await postAgentStop(agent.agentName);
			toast.success(`Stopped ${agent.agentName}`);
			refresh();
		} catch (err) {
			toast.error("Could not stop", {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setBusy(null);
		}
	};

	const openTerminal = async () => {
		setBusy("terminal");
		try {
			await postAgentTerminal(agent.agentName);
			toast.success(`Opened ${agent.agentName} in a terminal`, {
				description:
					"Its mail is held while the window is open. Type /exit or close the window to hand it back.",
			});
			refresh();
		} catch (err) {
			toast.error("Could not open a terminal", {
				description: err instanceof Error ? err.message : String(err),
			});
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className={cn("flex flex-col gap-2", className)}>
			{agent.waitingForCapacity && (
				<p className="text-xs text-muted-foreground">
					Waiting for a worker slot. This agent starts automatically; messages stay in its inbox.
				</p>
			)}
			<form className="flex items-center gap-2" onSubmit={send}>
				<Input
					className={cn("flex-1 min-w-0", compact && "h-8 py-1 text-xs")}
					placeholder={
						finished
							? `${agent.agentName} has finished`
							: `Message ${agent.agentName}… (Enter to send)`
					}
					aria-label={`Message ${agent.agentName}`}
					value={text}
					disabled={finished || busy === "send"}
					onChange={(e) => setText(e.target.value)}
				/>
				<Button
					type="submit"
					size={compact ? "sm" : "default"}
					disabled={finished || !text.trim() || busy !== null}
				>
					<Send />
					{!compact && "Send"}
				</Button>
			</form>
			{(!finished || (!isCoordinator && IS_WINDOWS)) && (
				<div className="flex flex-wrap items-center gap-2">
					{/* A finished worker can still be opened, e.g. to ask it about its work.
					    Windows only: elsewhere the live escape hatch is tmux attach. */}
					{!isCoordinator && IS_WINDOWS && (
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={busy !== null || agent.waitingForCapacity}
							onClick={() => void openTerminal()}
							title="Open this agent's own conversation in a terminal window on this PC (claude --resume)"
						>
							<SquareTerminal />
							Open in terminal
						</Button>
					)}
					{!finished && (
						<Button
							type="button"
							variant={confirmStop ? "destructive" : "outline"}
							size="sm"
							disabled={busy !== null}
							onClick={() => void stop()}
						>
							<Square />
							{confirmStop ? "Click again to stop" : "Stop"}
						</Button>
					)}
				</div>
			)}
		</div>
	);
}
