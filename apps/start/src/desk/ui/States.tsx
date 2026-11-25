import type { ReactNode } from "react";
import { cx } from "./cx";

/**
 * Empty: the lead says it in one sentence over a dotted path ("A blank page.
 * Tell me where we're going."). One optional action, never two.
 */
export function Empty({
	children,
	action,
	className,
}: {
	children: ReactNode;
	action?: ReactNode;
	className?: string;
}) {
	return (
		<div className={cx("dk-empty", className)}>
			<div>
				<svg viewBox="0 0 190 60" aria-hidden="true" focusable="false">
					<path d="M6 30 C 50 4, 90 56, 184 26" />
				</svg>
				{children}
				{action ? <div className="dk-empty__action">{action}</div> : null}
			</div>
		</div>
	);
}

const LINE_WIDTHS = [60, 85, 40, 70, 50];

/**
 * Loading: still lines that fade in after 400 ms. No shimmer: nothing is
 * moving yet, so nothing may look like it is. The words are for assistive
 * tech; the lines are for the eye.
 */
export function Loading({
	lines = 3,
	label = "Loading",
	className,
}: {
	lines?: number;
	label?: string;
	className?: string;
}) {
	const count = Math.max(1, Math.min(lines, 8));
	return (
		<div className={cx("dk-loading", className)} role="status" aria-busy="true">
			<span className="dk-sr">{label}</span>
			{Array.from({ length: count }, (_, i) => (
				<i
					// A fixed list that never reorders.
					// biome-ignore lint/suspicious/noArrayIndexKey: static decoration
					key={i}
					aria-hidden="true"
					style={{ width: `${LINE_WIDTHS[i % LINE_WIDTHS.length]}%` }}
				/>
			))}
		</div>
	);
}

/**
 * An error in the lead's voice: what is missing, plainly, with where the gap
 * is ("no record") and an optional way to try again. It never guesses.
 */
export function ErrorLine({
	children,
	from = "no record",
	action,
	className,
}: {
	children: ReactNode;
	/** The small italic line under it: what the lead did not have. */
	from?: string;
	action?: ReactNode;
	className?: string;
}) {
	return (
		<p className={cx("dk-error", className)} role="alert">
			{children}
			{action}
			<span className="dk-error__from">{from}</span>
		</p>
	);
}
