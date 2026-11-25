import { cn } from "~/lib/utils";
import { useNow } from "../desk/ui/clock";
import { formatAbsolute, formatDuration, formatRelative } from "../lib/format";
import { TipTime } from "./ui/tooltip";

export { useNow };

export interface RelativeTimeProps {
	value: Date | number | string | null | undefined;
	className?: string;
	/** Shown instead of nothing when the value is absent. */
	placeholder?: string;
}

export function RelativeTime({
	value,
	className,
	placeholder = "-",
}: RelativeTimeProps) {
	const now = useNow();
	if (value == null) return <span className={className}>{placeholder}</span>;
	const ts = value instanceof Date ? value.getTime() : Number(new Date(value));
	if (!Number.isFinite(ts))
		return <span className={className}>{placeholder}</span>;
	return (
		<TipTime
			dateTime={new Date(ts).toISOString()}
			tip={formatAbsolute(ts)}
			className={cn("whitespace-nowrap", className)}
		>
			{formatRelative(ts, now)}
		</TipTime>
	);
}

/** Elapsed time since a start instant, the "12m" on a live run card. */
export function Elapsed({
	since,
	until,
	className,
}: {
	since: Date | number;
	until?: Date | number | null;
	className?: string;
}) {
	const now = useNow();
	const start = since instanceof Date ? since.getTime() : since;
	const end =
		until == null ? now : until instanceof Date ? until.getTime() : until;
	return (
		<span className={cn("mfw-num whitespace-nowrap", className)}>
			{formatDuration(end - start)}
		</span>
	);
}
