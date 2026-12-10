import { cn } from "@/lib/utils";

interface LogoProps {
	size?: "sm" | "md";
	showWordmark?: boolean;
	className?: string;
}

/** Connected nodes trace an S across a matrix. Keep the favicon in sync. */
export function Logo({ size = "sm", showWordmark = false, className }: LogoProps) {
	const px = size === "sm" ? 32 : 40;
	return (
		<span className={cn("inline-flex items-center gap-2.5 select-none", className)}>
			<svg
				width={px}
				height={px}
				viewBox="0 0 32 32"
				role="img"
				aria-label="Swarmatrix logo"
				className="shrink-0"
				xmlns="http://www.w3.org/2000/svg"
			>
				<rect width="32" height="32" rx="8" fill="#1b5e20" />
				<path
					d="M23 8H9V16H23V24H9"
					fill="none"
					stroke="#f1fff5"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
				<g fill="#f1fff5">
					<circle cx="9" cy="8" r="2.25" />
					<circle cx="9" cy="16" r="2.25" />
					<circle cx="23" cy="16" r="2.25" />
					<circle cx="23" cy="24" r="2.25" />
				</g>
				<g fill="#bef264">
					<circle cx="23" cy="8" r="2.75" />
					<circle cx="16" cy="16" r="2.25" />
					<circle cx="9" cy="24" r="2.75" />
				</g>
			</svg>
			{showWordmark ? (
				<span className="font-semibold text-base tracking-tight text-foreground">swarmatrix</span>
			) : null}
		</span>
	);
}
