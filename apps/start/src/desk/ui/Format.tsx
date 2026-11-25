import { formatAbsolute, formatCost, formatRelative } from "../../lib/format";
import { useNow } from "./clock";
import { cx } from "./cx";
import { Tip } from "./Tip";

/**
 * "3h ago", as a `<time>` with the absolute instant in its tip. The words tick
 * from one app-wide clock (`clock.ts`) that sleeps while the tab is hidden.
 * The server renders one instant; the client corrects on hydration.
 */
export function RelativeTime({
	value,
	placeholder = "-",
	className,
}: {
	value: Date | number | string | null | undefined;
	/** Shown when there is no time (a run that has not ended). */
	placeholder?: string;
	className?: string;
}) {
	const now = useNow();
	if (value == null) return <span className={className}>{placeholder}</span>;
	const ts = value instanceof Date ? value.getTime() : Number(new Date(value));
	if (!Number.isFinite(ts))
		return <span className={className}>{placeholder}</span>;
	return (
		<Tip label={formatAbsolute(ts)}>
			<time
				dateTime={new Date(ts).toISOString()}
				className={cx("dk-num", className)}
				suppressHydrationWarning
			>
				{formatRelative(ts, now)}
			</time>
		</Tip>
	);
}

/**
 * Money in lining, tabular figures, so a column of costs lines up and a ticking
 * figure does not shift its row. The exact amount is in the tip only when the
 * display rounded it.
 */
export function Cost({
	usd,
	className,
}: {
	usd: number | null | undefined;
	className?: string;
}) {
	const shown = formatCost(usd);
	const exact = usd == null || `$${usd}` === shown ? undefined : `$${usd}`;
	return (
		<Tip label={exact}>
			<span className={cx("dk-num", className)}>{shown}</span>
		</Tip>
	);
}
