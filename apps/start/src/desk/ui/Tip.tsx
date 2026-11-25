import { Tooltip } from "radix-ui";
import type { ReactElement, ReactNode } from "react";

/**
 * The tooltip. Never the native `title` attribute (it clips, is unstyled and is
 * absent on touch and keyboard focus; `tooltipPolicy.test.ts`). A tip ADDS
 * what is not visible, in one line and at most one more sentence; nothing may
 * be reachable only through it, because touch never opens it. It opens after
 * 400 ms of hover or on focus, closes at once and on Escape, and flips at the
 * viewport edge.
 *
 * With no `label` the child is returned untouched, so call sites do not branch.
 */
export function Tip({
	label,
	heading,
	side = "top",
	children,
}: {
	label: ReactNode | undefined;
	/** A small italic first line, e.g. who vouches for a claim. */
	heading?: string;
	side?: "top" | "right" | "bottom" | "left";
	/** One element that takes a ref and focus events (a button, a link, a span). */
	children: ReactElement;
}) {
	if (label === undefined || label === null || label === "") return children;
	return (
		<Tooltip.Provider delayDuration={400} skipDelayDuration={0}>
			<Tooltip.Root>
				<Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
				<Tooltip.Portal>
					<Tooltip.Content
						className="dk-tip"
						side={side}
						sideOffset={6}
						collisionPadding={8}
					>
						{heading ? <b>{heading}</b> : null}
						{label}
					</Tooltip.Content>
				</Tooltip.Portal>
			</Tooltip.Root>
		</Tooltip.Provider>
	);
}
