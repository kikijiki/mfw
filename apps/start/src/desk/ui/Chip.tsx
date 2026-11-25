import { type ComponentPropsWithoutRef, type ReactNode, useId } from "react";
import { cx } from "./cx";
import { Tip } from "./Tip";

/**
 * The three claim classes (`packages/daemon/src/claims.ts`, `CLAIM_CLASSES`;
 * `Chip.test.tsx` holds the two lists equal). The class comes from the server
 * field of the rendered claim, never from the words.
 */
export const CLAIM_CLASSES = [
	"host-observed",
	"agent-reported",
	"inference",
] as const;
export type ClaimClass = (typeof CLAIM_CLASSES)[number];

/** What each class means, in the lead's words. No status word is among them. */
export const CLAIM_MARK: Record<
	ClaimClass,
	{ label: string; says: string; tip: string }
> = {
	"host-observed": {
		label: "seen",
		says: "I saw this: recorded by the host",
		tip: "Recorded by the host.",
	},
	"agent-reported": {
		label: "told",
		says: "An agent told me",
		tip: "Nothing has confirmed it yet.",
	},
	inference: {
		label: "my read",
		says: "My read",
		tip: "I worked this out; no record says so.",
	},
};

/**
 * A status statement in speech. The text is children, which the caller took
 * from the server's rendered claim (`renderClaim`): this component never makes
 * a word, strong or otherwise. The underline is solid (seen), dashed (told) or
 * dotted (my read), and the class is also said in words: to assistive tech
 * through `aria-describedby` when it can be pointed at, and as hidden text
 * when it cannot.
 */
export function ClaimSpan({
	claim,
	children,
	onSelect,
	hot,
	focusable,
	className,
}: {
	claim: ClaimClass;
	children: ReactNode;
	/** Pointing at the claim (sketch circle, open the evidence). Makes it a button. */
	onSelect?: () => void;
	/** Highlighted because the thing it names is hovered elsewhere. */
	hot?: boolean;
	/**
	 * Reachable by Tab, so the tip (and the class in words) opens on keyboard
	 * focus too. Use it for claims in running speech, which is read by keyboard.
	 */
	focusable?: boolean;
	className?: string;
}) {
	const id = useId();
	const mark = CLAIM_MARK[claim];
	const common = {
		className: cx("dk-claim", className),
		"data-claim": claim,
		"data-hot": hot ? "" : undefined,
	};
	if (onSelect) {
		return (
			<Tip label={mark.tip} heading={mark.says}>
				<button
					type="button"
					{...common}
					aria-describedby={id}
					onClick={onSelect}
				>
					{children}
					<span id={id} hidden>
						{mark.says}
					</span>
				</button>
			</Tip>
		);
	}
	return (
		<Tip label={mark.tip} heading={mark.says}>
			<span {...common} tabIndex={focusable ? 0 : undefined}>
				{children}
				<span className="dk-sr"> ({mark.says})</span>
			</span>
		</Tip>
	);
}

export interface ChipProps
	extends Omit<ComponentPropsWithoutRef<"span">, "onClick"> {
	/** A button when given. */
	onClick?: () => void;
	/**
	 * `about` points at something ("about Retry queue"); `go` is a quick reply
	 * that commits. A claim chip ignores it.
	 */
	kind?: "default" | "about" | "go";
	/** Who vouches for this: the chip renders with the paper look and the class's underline and word. */
	claim?: ClaimClass;
	children: ReactNode;
}

/**
 * A small pill: a quick reply, the "about" pointer, or a claim in a fact list.
 * A claim chip is always paper, even on the screen, and always prints its class
 * in words ("seen", "told", "my read") beside the text.
 */
export function Chip({
	onClick,
	kind = "default",
	claim,
	children,
	className,
	...props
}: ChipProps) {
	const body = claim ? (
		<>
			<span className="dk-chip__label">{CLAIM_MARK[claim].label}</span>
			<span className="dk-chip__text">{children}</span>
		</>
	) : (
		<span className="dk-chip__text">{children}</span>
	);
	if (onClick) {
		return (
			<button
				type="button"
				className={cx("dk-chip", className)}
				data-kind={claim ? undefined : kind}
				data-claim={claim}
				onClick={onClick}
				{...(props as ComponentPropsWithoutRef<"button">)}
			>
				{body}
			</button>
		);
	}
	return (
		<span
			className={cx("dk-chip", className)}
			data-kind={claim ? undefined : kind}
			data-claim={claim}
			{...props}
		>
			{body}
		</span>
	);
}
