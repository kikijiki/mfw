import { Popover } from "radix-ui";
import {
	Fragment,
	type ReactNode,
	type RefObject,
	useEffect,
	useRef,
} from "react";
import { closeWhenResizeStarts } from "../shell/resizing";
import { peekPadding } from "./peekFit";

/** Anything with a rectangle: a plan node's SVG element, or a virtual point. */
export interface Anchorable {
	getBoundingClientRect(): DOMRect;
}

/**
 * A peek: a small paper card anchored to a thing (a node on the plan, a row),
 * with its name, one honest line and two actions. Not modal: Escape or a click
 * outside closes it, and focus returns to what opened it. On a phone it docks
 * to the bottom edge.
 *
 * Give it an `anchor` (a ref to the element or a virtual rectangle) or a
 * `trigger` element, not both.
 */
export function Peek({
	open,
	onOpenChange,
	anchor,
	trigger,
	title,
	status,
	children,
	actions,
	closeLabel = "Close",
	portal = true,
	side = "bottom",
	boundary,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	anchor?: RefObject<Anchorable>;
	trigger?: ReactNode;
	title: string;
	/** The state in words ("working, 38 minutes"). */
	status?: string;
	children?: ReactNode;
	actions?: ReactNode;
	closeLabel?: string;
	portal?: boolean;
	side?: "top" | "right" | "bottom" | "left";
	/** The pane the peek stays inside from side to side; the window when absent. At the bottom it also stops inside the lead's screen that holds the pane; the top is always the window's. */
	boundary?: Element | null;
}) {
	const Wrap = portal ? Popover.Portal : Fragment;
	// Dragging the desk's divider moves what a peek is anchored to: it closes. (A touch drag raises no click, which is what the popover itself waits for.)
	const close = useRef(onOpenChange);
	close.current = onOpenChange;
	useEffect(
		() => closeWhenResizeStarts(open, () => close.current(false)),
		[open],
	);
	const padding = peekPadding(
		boundary?.getBoundingClientRect() ?? null,
		{
			width:
				typeof document === "undefined"
					? 0
					: document.documentElement.clientWidth,
			height:
				typeof document === "undefined"
					? 0
					: document.documentElement.clientHeight,
		},
		boundary?.closest(".dk-screen")?.getBoundingClientRect().bottom ?? null,
	);
	return (
		<Popover.Root open={open} onOpenChange={onOpenChange}>
			{trigger ? <Popover.Trigger asChild>{trigger}</Popover.Trigger> : null}
			{anchor ? <Popover.Anchor virtualRef={anchor} /> : null}
			<Wrap>
				<Popover.Content
					className="dk-peek"
					side={side}
					sideOffset={10}
					collisionPadding={padding}
					aria-label={title}
				>
					{status ? <span className="dk-peek__status">{status}</span> : null}
					<div className="dk-peek__scroll">
						<h4 className="dk-peek__title">{title}</h4>
						{children ? <p className="dk-peek__body">{children}</p> : null}
					</div>
					{actions ? <div className="dk-peek__actions">{actions}</div> : null}
					<Popover.Close className="dk-peek__close">{closeLabel}</Popover.Close>
				</Popover.Content>
			</Wrap>
		</Popover.Root>
	);
}
