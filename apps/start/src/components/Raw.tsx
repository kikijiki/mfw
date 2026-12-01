import { rawParts } from "@mfw/daemon/lead/quote-data";
import type { CSSProperties, ReactNode } from "react";

/**
 * How text someone else wrote is drawn wherever a change is judged. A hidden or
 * reordering character is never obeyed and never dropped: it is written out
 * where it stands and set apart, so the same letters typed into a file do not
 * look like it.
 */

const MARK: CSSProperties = {
	border: "1px solid var(--mfw-warn)",
	borderRadius: "var(--mfw-radius-sm)",
	background: "color-mix(in oklch, var(--mfw-warn) 18%, transparent)",
	color: "var(--mfw-fg)",
	padding: "0 2px",
};

export function Raw({ text }: { text: string }): ReactNode {
	return rawParts(text).map((part, i) =>
		part.hidden ? (
			<span
				// biome-ignore lint/suspicious/noArrayIndexKey: a text's parts never move
				key={i}
				data-testid="hidden-char"
				style={MARK}
			>
				{part.text}
			</span>
		) : (
			part.text
		),
	);
}

/**
 * A line of a file, or a command: drawn left to right in the order it is
 * stored, so that what is read is what is there.
 */
export function Stored({ text }: { text: string }) {
	return (
		<bdo dir="ltr">
			<Raw text={text} />
		</bdo>
	);
}

/**
 * A file's name, always between quotation marks and in stored order. `shown`
 * is a name that already went through the shared sanitizer's `showName` (the
 * host does that for a review; other screens do it where they name a file),
 * so it holds no mark that could close this frame.
 */
export function FileName({ shown }: { shown: string }) {
	return <Stored text={`“${shown}”`} />;
}

/**
 * Prose someone else wrote (a report, a finding, a comment): its own
 * directional run, so it cannot reorder what stands beside it.
 */
export function Said({ text }: { text: string }) {
	return (
		<bdi>
			<Raw text={text} />
		</bdi>
	);
}

/** A block of someone else's prose, framed as a quotation. */
export function Quoted({
	text,
	className,
	style,
}: {
	text: string;
	className?: string;
	style?: CSSProperties;
}) {
	return (
		<blockquote
			dir="auto"
			className={`m-0 min-w-0 border-l-2 pl-2 break-words whitespace-pre-wrap ${className ?? ""}`}
			style={{ borderColor: "var(--mfw-border-strong)", ...style }}
		>
			<Raw text={text} />
		</blockquote>
	);
}
