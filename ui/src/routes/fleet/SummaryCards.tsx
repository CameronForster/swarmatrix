import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface SummaryCardsProps {
	activeCount: number;
	waitingCount: number;
	completedCount: number;
	errorCount: number;
}

export function SummaryCards({
	activeCount,
	waitingCount,
	completedCount,
	errorCount,
}: SummaryCardsProps) {
	return (
		<div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
			<Card className="gap-3 py-5">
				<CardHeader>
					<CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
						Working
					</CardTitle>
				</CardHeader>
				<CardContent>
					<p className="text-3xl font-semibold tabular-nums">{activeCount}</p>
				</CardContent>
			</Card>
			<Card className="gap-3 py-5">
				<CardHeader>
					<CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
						Completed
					</CardTitle>
				</CardHeader>
				<CardContent>
					<p className="text-3xl font-semibold tabular-nums">{completedCount}</p>
				</CardContent>
			</Card>
			<Card className="gap-3 py-5">
				<CardHeader>
					<CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
						Need attention
					</CardTitle>
				</CardHeader>
				<CardContent>
					<p className="text-3xl font-semibold tabular-nums text-destructive">{errorCount}</p>
				</CardContent>
			</Card>
			<Card className="gap-3 py-5">
				<CardHeader>
					<CardTitle className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
						Waiting / queued
					</CardTitle>
				</CardHeader>
				<CardContent>
					<p className="text-3xl font-semibold tabular-nums">{waitingCount}</p>
				</CardContent>
			</Card>
		</div>
	);
}
